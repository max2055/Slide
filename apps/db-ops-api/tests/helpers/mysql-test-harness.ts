import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import mysql, { type ConnectionOptions, type Pool, type PoolConnection, type PoolOptions, type RowDataPacket } from 'mysql2/promise';
import { loadMigrations, MigrationRunner, splitSqlStatements } from '../../src/migrations/runner.js';
import type { MigrationPool } from '../../src/migrations/types.js';
import { initializeEfficientMysqlFixtureSchema, initializeMysqlFixtureSchema } from '../../src/testing/mysql-schema-fixture.js';

export const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../sql/migrations');

export interface MysqlTestSchemaOptions {
  port?: number;
  host?: string;
  user?: string;
  password?: string;
  passwordEnv?: string | readonly string[];
  prefix: string;
  database?: string;
  connectionLimit?: number;
  timezone?: string;
  charset?: string;
  collation?: string;
  supportBigNumbers?: boolean;
  bigNumberStrings?: boolean;
  multipleStatements?: boolean;
  setUtcSession?: boolean;
  /** 'none' | 'migrate' | 'migrate-twice' | 'fixture' | 'fixture-verify' | 'efficient' | 'efficient-verify' */
  schemaMode?: 'none' | 'migrate' | 'migrate-twice' | 'fixture' | 'fixture-verify' | 'efficient' | 'efficient-verify';
  /** Start a disposable docker mysql:8.4 container when port is falsy. */
  dockerFallback?: boolean;
  dockerNamePrefix?: string;
}

export interface MysqlTestSchema {
  admin: Pool;
  pool: Pool;
  database: string;
  port: number;
  options: PoolOptions & { database: string };
  rows: <T extends RowDataPacket = RowDataPacket>(sql: string, values?: unknown[]) => Promise<T[]>;
  count: (table: string) => Promise<number>;
  clearTables: (tables: readonly string[]) => Promise<void>;
  tx: <T>(work: (connection: PoolConnection) => Promise<T>, lostAck?: boolean) => Promise<T>;
  close: () => Promise<void>;
}

const SAFE_DB_RE = /^[A-Za-z0-9_]+$/;

export async function createMysqlTestSchema(opts: MysqlTestSchemaOptions): Promise<MysqlTestSchema> {
  let port = opts.port ?? 0;
  let container: string | undefined;
  if (!port && opts.dockerFallback) {
    container = `${opts.dockerNamePrefix ?? 'slide-test'}-${process.pid}-${randomUUID()}`;
    execFileSync('docker', ['run', '--detach', '--rm', '--name', container, '--env', 'MYSQL_ALLOW_EMPTY_PASSWORD=yes', '--publish', '127.0.0.1::3306', 'mysql:8.4'], { stdio: 'pipe' });
    port = Number(execFileSync('docker', ['port', container, '3306/tcp'], { encoding: 'utf8' }).trim().split(':').at(-1));
  }
  const database = opts.database ?? `${opts.prefix}_${process.pid}_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  if (!SAFE_DB_RE.test(database)) throw new Error(`UNSAFE_TEST_SCHEMA:${database}`);
  const envPwd = typeof opts.passwordEnv === 'string'
    ? process.env[opts.passwordEnv]
    : opts.passwordEnv?.map(name => process.env[name]).find(v => v !== undefined);
  const base: PoolOptions = {
    host: opts.host ?? '127.0.0.1',
    port,
    user: opts.user ?? 'root',
    password: container ? '' : (opts.password ?? envPwd ?? ''),
    timezone: opts.timezone ?? 'Z',
    ...(opts.charset ? { charset: opts.charset } : {}),
    ...(opts.supportBigNumbers ? { supportBigNumbers: true } : {}),
    ...(opts.bigNumberStrings ? { bigNumberStrings: true } : {}),
    ...(opts.multipleStatements !== undefined ? { multipleStatements: opts.multipleStatements } : {}),
  };
  const admin = mysql.createPool(base);
  let handle: MysqlTestSchema | undefined;
  let pool: Pool | undefined;
  const close = async () => {
    try {
      await (handle?.pool ?? pool)?.end().catch(() => undefined);
      await admin.query(`DROP DATABASE IF EXISTS \`${database}\``).catch(() => undefined);
      await admin.end().catch(() => undefined);
    } finally {
      if (container) execFileSync('docker', ['stop', '--time', '10', container], { stdio: 'pipe' });
    }
  };
  try {
    if (container) {
      const deadline = Date.now() + 45_000;
      for (;;) {
        try { await admin.query('SELECT 1'); break; } catch (error) {
          if (Date.now() > deadline) throw error;
          await new Promise(r => setTimeout(r, 500));
        }
      }
    }
    const charsetSql = opts.collation ? ` CHARACTER SET ${opts.charset ?? 'utf8mb4'} COLLATE ${opts.collation}` : '';
    await admin.query(`CREATE DATABASE \`${database}\`${charsetSql}`);
    const options: PoolOptions & { database: string } = { ...base, database, connectionLimit: opts.connectionLimit ?? 12 };
    pool = mysql.createPool(options);
    if (opts.setUtcSession) pool.on('connection', c => c.query("SET time_zone = '+00:00'"));
    const mode = opts.schemaMode ?? 'migrate';
    if (mode === 'migrate') await new MigrationRunner(pool as unknown as MigrationPool).run();
    else if (mode === 'migrate-twice') {
      await new MigrationRunner(pool as unknown as MigrationPool).run();
      await new MigrationRunner(pool as unknown as MigrationPool).run();
    } else if (mode === 'fixture' || mode === 'fixture-verify') {
      await initializeMysqlFixtureSchema(pool, options, mode === 'fixture-verify');
    } else if (mode === 'efficient' || mode === 'efficient-verify') {
      await initializeEfficientMysqlFixtureSchema(pool, options, mode === 'efficient-verify');
    }
    const rows = async <T extends RowDataPacket = RowDataPacket>(sql: string, values: unknown[] = []) =>
      (await handle!.pool.query<T[]>(sql, values))[0];
    const count = async (table: string) => Number((await rows(`SELECT COUNT(*) AS n FROM ${table}`))[0].n);
    const clearTables = async (tables: readonly string[]) => {
      for (const table of tables) await handle!.pool.query(`DELETE FROM ${table}`);
    };
    const tx = async <T>(work: (connection: PoolConnection) => Promise<T>, lostAck = false): Promise<T> => {
      const conn = await handle!.pool.getConnection();
      try {
        await conn.beginTransaction();
        const value = await work(conn);
        await conn.commit();
        if (lostAck) throw new Error('LOST_ACK');
        return value;
      } catch (err) {
        await conn.rollback().catch(() => undefined);
        throw err;
      } finally {
        conn.release();
      }
    };
    handle = { admin, pool, database, port, options, rows, count, clearTables, tx, close };
    return handle;
  } catch (error) {
    await close();
    throw error;
  }
}

export async function applyMigrationFiles(pool: Pool, files: readonly string[]): Promise<void> {
  for (const file of files) {
    const sql = await readFile(join(MIGRATIONS_DIR, file.endsWith('.sql') ? file : `${file}.sql`), 'utf8');
    for (const stmt of splitSqlStatements(sql)) await pool.query(stmt);
  }
}

export async function applyBaselineTables(pool: Pool, tables: readonly string[]): Promise<void> {
  const allowed = new Set(tables);
  const baseline = await readFile(join(MIGRATIONS_DIR, '000_schema_baseline.sql'), 'utf8');
  for (const sql of splitSqlStatements(baseline)) {
    const name = sql.match(/CREATE TABLE IF NOT EXISTS `([^`]+)`/i)?.[1];
    if (name && allowed.has(name)) await pool.query(sql);
  }
}

export async function withPreMigrationUpgrade<T>(
  admin: Pool | mysql.Connection,
  options: PoolOptions,
  prefix: string,
  filter: (migrationId: string) => boolean,
  run: (ctx: { pool: Pool; priorDir: string; database: string }) => Promise<T>,
  collation?: string,
): Promise<T> {
  const priorDir = await mkdtemp(join(tmpdir(), `${prefix}-mig-`));
  const database = `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 14)}`;
  let upgradePool: Pool | undefined;
  try {
    for (const m of (await loadMigrations(MIGRATIONS_DIR)).filter(row => filter(row.id))) {
      await symlink(join(MIGRATIONS_DIR, m.id), join(priorDir, m.id));
    }
    const suffix = collation ? ` CHARACTER SET utf8mb4 COLLATE ${collation}` : '';
    await admin.query(`CREATE DATABASE \`${database}\`${suffix}`);
    upgradePool = mysql.createPool({ ...options, database });
    return await run({ pool: upgradePool, priorDir, database });
  } finally {
    await upgradePool?.end().catch(() => undefined);
    await admin.query(`DROP DATABASE IF EXISTS \`${database}\``).catch(() => undefined);
    await rm(priorDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export function createLostCommitAckPool(base: Pool, errorMessage = 'LOST_ACK', onceOnly = true): Pool {
  let armed = true;
  return new Proxy(base, {
    get(target, key) {
      if (key !== 'getConnection') {
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return async () => {
        const conn = await target.getConnection();
        return new Proxy(conn, {
          get(c, k) {
            if (k === 'commit') {
              return async () => {
                await c.commit();
                if (armed) {
                  if (onceOnly) armed = false;
                  throw new Error(errorMessage);
                }
              };
            }
            const v = Reflect.get(c, k);
            return typeof v === 'function' ? v.bind(c) : v;
          },
        });
      };
    },
  });
}

export async function eventually(check: () => boolean | Promise<boolean>, timeoutMs = 5000, stepMs = 15): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('EVENTUALLY_TIMEOUT');
    await new Promise(r => setTimeout(r, stepMs));
  }
}

export function requireMysql3308Env(prefix: string, env: Record<string, string | undefined> = process.env, extra?: { connectTimeout?: number }): ConnectionOptions {
  const host = env[`${prefix}_MYSQL_HOST`];
  const portText = env[`${prefix}_MYSQL_PORT`];
  const user = env[`${prefix}_MYSQL_USER`];
  const pwd = env[`${prefix}_MYSQL_PASSWORD`];
  const port = Number(portText);
  if (host !== '127.0.0.1' || portText !== '3308' || !Number.isInteger(port) || !user || pwd === undefined) {
    throw new Error(`${prefix}_MYSQL_ACCEPTANCE=1 requires ${prefix}_MYSQL_HOST=127.0.0.1, ${prefix}_MYSQL_PORT=3308, ${prefix}_MYSQL_USER, and ${prefix}_MYSQL_PASSWORD`);
  }
  return { host, port, user, password: pwd, ...extra };
}

export function databaseInstancesTableDdl(withOccupancyColumns = true): string {
  const occupancy = withOccupancyColumns
    ? `physical_database_key VARCHAR(100) AS (IFNULL(database_name, '')) VIRTUAL,
  physical_occupancy_slot TINYINT UNSIGNED AS (IF(lifecycle_state = 'deleted', NULL, 0)) VIRTUAL,
  PRIMARY KEY (id),
  UNIQUE KEY idx_name_environment (name, environment),
  UNIQUE KEY uk_instance_physical_occupancy (host, port, physical_database_key, physical_occupancy_slot)`
    : `PRIMARY KEY (id),
  UNIQUE KEY idx_name_environment (name, environment)`;
  return `CREATE TABLE database_instances (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  name VARCHAR(100) NOT NULL,
  environment ENUM('development', 'staging', 'production', 'testing') NOT NULL DEFAULT 'development',
  db_type ENUM('mysql', 'postgresql', 'oracle', 'dameng', 'mongodb', 'redis', 'elasticsearch') NOT NULL DEFAULT 'mysql',
  host VARCHAR(255) NOT NULL,
  port INT NOT NULL,
  username VARCHAR(100) NOT NULL,
  password_encrypted VARCHAR(255) NOT NULL,
  database_name VARCHAR(100) DEFAULT NULL,
  db_version VARCHAR(50) DEFAULT NULL,
  data_size_gb DECIMAL(10,2) DEFAULT NULL,
  connection_string VARCHAR(500) DEFAULT NULL,
  max_connections INT DEFAULT 100,
  connection_timeout_ms INT DEFAULT 30000,
  status ENUM('active', 'inactive', 'error') NOT NULL DEFAULT 'active',
  lifecycle_state ENUM('available', 'deleting', 'deleted') NOT NULL DEFAULT 'available',
  removal_requested_at DATETIME(6) NULL,
  removed_at DATETIME(6) NULL,
  removal_reasons JSON NULL,
  health_score INT DEFAULT 100,
  health_status ENUM('healthy', 'warning', 'critical', 'unknown') DEFAULT 'unknown',
  last_health_check_at DATETIME DEFAULT NULL,
  tags JSON DEFAULT NULL,
  description TEXT DEFAULT NULL,
  created_by INT UNSIGNED DEFAULT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  ${occupancy}
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;
}

export interface OwnedAcceptanceCleanupHandles {
  restoreMocks?: () => void;
  observer?: { end: () => Promise<void> } | null;
  pool?: { end: () => Promise<void> } | null;
  releaseLock?: () => Promise<void>;
  root?: { query: (sql: string, values?: unknown[]) => Promise<[Array<{ user?: string; host?: string }>, unknown]>; end: () => Promise<void> } | null;
  userCreated: boolean;
  loginUser: string;
  owned?: { drop: () => Promise<void> } | null;
}

export async function releaseOwnedAcceptanceHandles(
  label: string,
  userPattern: RegExp,
  handles: OwnedAcceptanceCleanupHandles,
  priorError?: unknown,
): Promise<void> {
  const errors: unknown[] = [];
  const dropUser = async () => {
    if (!handles.userCreated) return;
    if (!handles.root) throw new Error('refusing to drop a MySQL account without the connection that created it');
    const [accounts] = await handles.root.query('SELECT user, host FROM mysql.user WHERE user = ?', [handles.loginUser]);
    if (accounts.length !== 1 || accounts[0]?.host !== '%' || !userPattern.test(handles.loginUser)) {
      throw new Error('refusing to drop a MySQL account this run does not uniquely own');
    }
    await handles.root.query(`DROP USER '${handles.loginUser}'@'%'`);
  };
  const steps: Array<() => Promise<void>> = [
    async () => { handles.restoreMocks?.(); },
    async () => { await handles.observer?.end(); },
    async () => { await handles.pool?.end(); },
    dropUser,
    async () => { await handles.owned?.drop(); },
    ...(handles.releaseLock ? [async () => { await handles.releaseLock!(); }] : []),
    async () => { await handles.root?.end(); },
  ];
  for (const step of steps) {
    try { await step(); } catch (err) { errors.push(err); }
  }
  if (!errors.length) { if (priorError !== undefined) throw priorError; return; }
  const failure = new AggregateError(
    priorError === undefined ? errors : [priorError, ...errors],
    priorError === undefined ? `${label} cleanup failed` : `${label} cleanup failed; the first error is retained`,
  );
  if (priorError !== undefined) failure.cause = priorError;
  throw failure;
}
