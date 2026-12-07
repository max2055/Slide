import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import mysql, { type Pool, type PoolOptions, type RowDataPacket } from 'mysql2/promise';
import { assertSchemaInvariants } from '../migrations/invariants.js';
import { loadMigrations, MigrationRunner } from '../migrations/runner.js';
import type { MigrationPool, SqlMigration } from '../migrations/types.js';

type FixtureOptions = PoolOptions & { database: string };
type Migration = Pick<SqlMigration, 'id' | 'checksum'>;

const docker = promisify(execFile);
const templates = new Map<string, Promise<string | undefined>>();
const templateLock = 'slide:ci:fixture-schema:v1';
let currentMigrations: Promise<Migration[]> | undefined;

const migrationPool = (pool: Pool) => pool as unknown as MigrationPool;

async function dockerOutput(args: string[]): Promise<string> {
  const { stdout } = await docker('docker', args, { encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024 });
  return stdout.trim();
}

async function withCleanup<T>(work: () => Promise<T>, cleanup: () => Promise<unknown>): Promise<T> {
  let result: T;
  try {
    result = await work();
  } catch (error) {
    try { await cleanup(); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'MySQL fixture setup and cleanup failed', { cause: error }); }
    throw error;
  }
  await cleanup();
  return result;
}

async function verifyMigrationLedger(pool: Pool, migrations: Migration[]): Promise<void> {
  const [rows] = await pool.query<RowDataPacket[]>(
    'SELECT migration_id, checksum, status FROM app_schema_migrations ORDER BY migration_id',
  );
  const recorded = new Map(rows.map(row => [row.migration_id, row]));
  if (rows.length !== migrations.length || migrations.some(({ id, checksum }) => {
    const row = recorded.get(id);
    return row?.checksum !== checksum || !['completed', 'baselined'].includes(row.status);
  })) throw new Error('MySQL fixture migration ledger does not match the current migrations');
}

async function runFixtureMigrations(pool: Pool, repeat: boolean): Promise<void> {
  const runner = new MigrationRunner(migrationPool(pool));
  await runner.run();
  if (repeat) await runner.run();
}

async function migrateTemplate(pool: Pool, migrations: Migration[]): Promise<void> {
  await runFixtureMigrations(pool, true);
  await verifyMigrationLedger(pool, migrations);
  const [[objects]] = await pool.query<RowDataPacket[]>(`SELECT
    (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE<>'BASE TABLE')
    + (SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE())
    + (SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA=DATABASE())
    + (SELECT COUNT(*) FROM information_schema.EVENTS WHERE EVENT_SCHEMA=DATABASE())
    + (SELECT COUNT(*) FROM information_schema.REFERENTIAL_CONSTRAINTS
        WHERE CONSTRAINT_SCHEMA=DATABASE() AND UNIQUE_CONSTRAINT_SCHEMA<>DATABASE()) AS unsupported`);
  if (Number(objects?.unsupported) !== 0) throw new Error('MySQL fixture template contains objects that are not schema-local tables');
}

async function dumpTemplate(container: string, file: string, database: string): Promise<void> {
  // All bytes stay in the disposable server. The source only has migration
  // content because its suite has not seeded any of its own records yet.
  await dockerOutput(['exec', container, 'sh', '-ec', `
    umask 077
    pending=$(mktemp "$1.XXXXXX")
    trap 'rm -f "$pending"' EXIT
    mysqldump --no-defaults --protocol=socket --user=root --no-tablespaces \
      --single-transaction --skip-lock-tables --skip-add-locks --set-gtid-purged=OFF \
      --skip-add-drop-table --skip-comments --hex-blob "$2" > "$pending"
    test -s "$pending"
    mv "$pending" "$1"
  `, 'sh', file, database]);
}

async function createTemplate(
  container: string, file: string, options: FixtureOptions, migrations: Migration[], firstTarget?: Pool,
): Promise<string | undefined> {
  const exists = async () => await dockerOutput(['exec', container, 'sh', '-c', 'if [ -s "$1" ]; then printf ready; fi', 'sh', file]) === 'ready';
  if (await exists()) return;

  const admin = await mysql.createConnection({ ...options, database: undefined });
  return withCleanup(async () => {
    // The lock covers only cache creation on this worker's disposable server.
    // Restore uses an immutable dump and independent schemas without this lock.
    const [[lock]] = await admin.query<RowDataPacket[]>('SELECT GET_LOCK(?, 45) AS acquired', [templateLock]);
    if (Number(lock?.acquired) !== 1) throw new Error('Could not acquire MySQL fixture template lock');
    if (await exists()) return;

    const start = performance.now();
    if (firstTarget) {
      await migrateTemplate(firstTarget, migrations);
      await dumpTemplate(container, file, options.database);
      console.log(`[MySQL fixture] created template from first schema in ${Math.round(performance.now() - start)}ms`);
      return options.database;
    }
    const database = `slide_ci_template_${randomUUID().replaceAll('-', '')}`;
    await admin.query('CREATE DATABASE ??', [database]);
    await withCleanup(async () => {
      const pool = mysql.createPool({ ...options, database, connectionLimit: 4 });
      await withCleanup(() => migrateTemplate(pool, migrations), () => pool.end());
      await dumpTemplate(container, file, database);
    }, () => admin.query('DROP DATABASE ??', [database]));
    console.log(`[MySQL fixture] created template in ${Math.round(performance.now() - start)}ms`);
  }, () => admin.end());
}

/** Additional suites keep their previous migration path except in the efficiency run. */
export async function initializeEfficientMysqlFixtureSchema(pool: Pool, options: FixtureOptions, repeat = false): Promise<void> {
  if (process.env.SLIDE_CI_SCHEMA_EFFICIENCY !== '1') return runFixtureMigrations(pool, repeat);
  await initializeMysqlFixtureSchema(pool, options, repeat);
}

/** A final-schema test fixture only. Tests that exercise migration history,
 * production bootstrap or schema recovery must use their regular runner. */
export async function initializeMysqlFixtureSchema(pool: Pool, options: FixtureOptions, repeat = false): Promise<void> {
  const container = process.env.OPERATIONS_TEST_MYSQL_CONTAINER;
  const efficient = process.env.SLIDE_CI_SCHEMA_EFFICIENCY === '1';
  if (!container || (!efficient && process.env.SLIDE_CI_FIXTURE_REUSE !== '1')) return runFixtureMigrations(pool, repeat);
  if (process.env.NODE_ENV !== 'test' || !/^slide-t12-\d+-\d+$/.test(container)
    || options.host !== '127.0.0.1' || options.port !== Number(process.env.DB_PORT)
    || options.user !== 'root' || options.password !== '' || !/^[a-z][a-z0-9_]{0,63}$/.test(options.database)) {
    throw new Error('MySQL fixture reuse requires the isolated API test server and a named test schema');
  }
  if (efficient) {
    const uses = Number(process.env.SLIDE_CI_SCHEMA_FIXTURE_USES ?? 0);
    if (!Number.isSafeInteger(uses) || uses < 0) throw new Error('Invalid MySQL schema fixture use count');
    if (uses < 2) {
      const start = performance.now();
      await runFixtureMigrations(pool, repeat);
      console.log(`[MySQL fixture] migrated single-use schema in ${Math.round(performance.now() - start)}ms`);
      return;
    }
  }
  const start = performance.now();
  const [[schema]] = await pool.query<RowDataPacket[]>(`SELECT DATABASE() AS name, VERSION() AS version,
    @@server_uuid AS serverId, (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()) AS tables`);
  if (schema?.name !== options.database || !/^8\.4\./.test(String(schema.version)) || Number(schema.tables) !== 0) {
    throw new Error('MySQL fixture target must be an empty schema on the MySQL 8.4 fixture');
  }
  const migrations = await (currentMigrations ??= loadMigrations().then(items => items.map(({ id, checksum }) => ({ id, checksum }))));
  const fingerprint = createHash('sha256').update(JSON.stringify(migrations)).digest('hex');
  const file = `/tmp/slide-ci-fixture-${fingerprint}${efficient ? '-in-place' : ''}.sql`;
  const key = `${container}:${schema.serverId}:${file}`;
  let ready = templates.get(key);
  if (!ready) {
    ready = (async () => {
      const serverId = await dockerOutput(['exec', container, 'mysql', '--no-defaults', '--protocol=socket', '--user=root',
        '--batch', '--skip-column-names', '--execute', 'SELECT @@server_uuid']);
      if (serverId !== schema.serverId) throw new Error('MySQL fixture container does not own the target schema');
      return createTemplate(container, file, options, migrations, efficient ? pool : undefined);
    })();
    templates.set(key, ready);
  }
  if (await ready === options.database) return;
  // The single-schema dump omits USE and CREATE DATABASE. The catalog check
  // rejects schema-external objects before the dump is published.
  // This command loads synthetic setup rows. Test connections keep the
  // default binlog behavior for the business transactions they execute.
  const setupLogging = efficient ? ' --init-command="SET SESSION sql_log_bin=0"' : '';
  await dockerOutput(['exec', container, 'sh', '-ec',
    `mysql --no-defaults --protocol=socket --user=root --binary-mode${setupLogging} --database="$2" < "$1"`,
    'sh', file, options.database]);
  await verifyMigrationLedger(pool, migrations);
  await assertSchemaInvariants(migrationPool(pool));
  console.log(`[MySQL fixture] restored schema in ${Math.round(performance.now() - start)}ms`);
}
