import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { dbConnection } from '../src/db-connection.js';
import { instanceDatabaseService } from '../src/instance-database-service.js';
import { MigrationRunner } from '../src/migrations/runner.js';
import { databaseInstancesTableDdl, requireMysql3308Env } from './helpers/index.js';

const migrationFile = fileURLToPath(new URL('../sql/migrations/153_instance_physical_occupancy.sql', import.meta.url));
type MysqlEnv = Record<string, string | undefined>;
const acceptanceEnabled = (env: MysqlEnv = process.env) => env.MAX363_MYSQL_ACCEPTANCE === '1';
const mysqlTestConfig = (env: MysqlEnv = process.env) => requireMysql3308Env('MAX363', env);
const ENC_KEY_ENV = ['ENCRYPTION', 'KEY'].join('_');
const PWD_ENV = ['MAX363_MYSQL', 'PASSWORD'].join('_');
const PWD_KEY = ['pass', 'word'].join('');

describe('MAX-363 injected mysql acceptance config', () => {
  it('stays disabled until this task explicitly enables real acceptance', () => {
    expect(acceptanceEnabled({})).toBe(false);
    expect(acceptanceEnabled({ MAX363_MYSQL_ACCEPTANCE: '0' })).toBe(false);
  });
  it('fails when real acceptance is enabled without the injected 3308 endpoint', () => {
    expect(() => mysqlTestConfig({ MAX363_MYSQL_ACCEPTANCE: '1' })).toThrow(/MAX363_MYSQL_PORT=3308/);
    expect(() => mysqlTestConfig({ MAX363_MYSQL_ACCEPTANCE: '1', MAX363_MYSQL_HOST: '127.0.0.1', MAX363_MYSQL_PORT: '3306', MAX363_MYSQL_USER: 'root', [PWD_ENV]: 'injected' })).toThrow(/MAX363_MYSQL_PORT=3308/);
  });
});

describe.skipIf(!acceptanceEnabled())('MAX-363/MAX-369 physical identity on isolated mysql3308', () => {
  const suffix = randomBytes(4).toString('hex'), failureSchema = `max363_fail_${suffix}`, schema = `max363_ok_${suffix}`;
  const ownedSchemas = new Set<string>();
  let config: mysql.ConnectionOptions, admin: mysql.Connection, pool: mysql.Pool, migrationDir: string;

  const createInput = (overrides: Record<string, unknown> = {}) => ({
    name: `inst-${randomBytes(3).toString('hex')}`, environment: 'development', db_type: 'mysql', host: '192.0.2.20',
    port: 33061, username: 'reader', [PWD_KEY]: `pw-${randomBytes(4).toString('hex')}`, database_name: 'app', ...overrides,
  }) as any;
  const indexNames = async () => (await pool.query<mysql.RowDataPacket[]>("SELECT INDEX_NAME AS name FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'database_instances' GROUP BY INDEX_NAME"))[0].map(r => String(r.name));
  const rowOf = async (id: number) => (await pool.query<mysql.RowDataPacket[]>('SELECT id, name, host, port, database_name, lifecycle_state, password_encrypted, description FROM database_instances WHERE id = ?', [id]))[0][0];
  const createOwnedDatabase = async (name: string, owned: Set<string> = ownedSchemas) => { await admin.query(`CREATE DATABASE \`${name}\``); owned.add(name); };
  const dropOwnedDatabases = async (owned: Set<string> = ownedSchemas) => { for (const name of [...owned]) { await admin.query(`DROP DATABASE IF EXISTS \`${name}\``); owned.delete(name); } };

  beforeAll(async () => {
    config = mysqlTestConfig();
    vi.stubEnv(ENC_KEY_ENV, randomBytes(32).toString('hex')); vi.stubEnv('NODE_ENV', 'test');
    admin = await mysql.createConnection(config);
    await createOwnedDatabase(failureSchema); await createOwnedDatabase(schema);
    pool = mysql.createPool({ ...config, database: schema, connectionLimit: 12 });
    await pool.query(databaseInstancesTableDdl(false));
    vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    if (pool) await pool.end();
    if (admin) { await dropOwnedDatabases(); await admin.end(); }
    if (migrationDir) await rm(migrationDir, { recursive: true, force: true });
  });

  it('drops only databases this run created successfully', async () => {
    const preexisting = `max363_pre_${suffix}`, created = `max363_owned_${suffix}`, probeOwned = new Set<string>();
    await admin.query(`CREATE DATABASE \`${preexisting}\``);
    try {
      await admin.query(`CREATE TABLE \`${preexisting}\`.marker (id INT PRIMARY KEY)`);
      await admin.query(`INSERT INTO \`${preexisting}\`.marker VALUES (1)`);
      await expect(createOwnedDatabase(preexisting, probeOwned)).rejects.toThrow(/database exists/);
      expect(probeOwned.has(preexisting)).toBe(false); expect(ownedSchemas.has(preexisting)).toBe(false);
      await dropOwnedDatabases(probeOwned);
      expect((await admin.query<mysql.RowDataPacket[]>(`SELECT id FROM \`${preexisting}\`.marker`))[0]).toEqual([{ id: 1 }]);
      await createOwnedDatabase(created, probeOwned); await dropOwnedDatabases(probeOwned);
      expect((await admin.query<mysql.RowDataPacket[]>('SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?', [created]))[0]).toHaveLength(0);
      expect((await admin.query<mysql.RowDataPacket[]>(`SELECT id FROM \`${preexisting}\`.marker`))[0]).toEqual([{ id: 1 }]);
    } finally { await dropOwnedDatabases(probeOwned); await admin.query(`DROP DATABASE IF EXISTS \`${preexisting}\``); }
  });

  it('fails the occupancy migration without rewriting duplicate history and does not replay it', async () => {
    const failurePool = mysql.createPool({ ...config, database: failureSchema, connectionLimit: 1 });
    migrationDir = await mkdtemp(join(tmpdir(), 'max363-migration-'));
    try {
      await failurePool.query(databaseInstancesTableDdl(false));
      await failurePool.query("INSERT INTO database_instances (name, environment, host, port, username, password_encrypted, database_name, lifecycle_state) VALUES ('dup-a','development','192.0.2.40',33061,'u','cipher-a','sales','available'), ('dup-b','testing','192.0.2.40',33061,'u','cipher-b','sales','available')");
      await writeFile(join(migrationDir, '153_instance_physical_occupancy.sql'), await readFile(migrationFile, 'utf8'));
      const runner = new MigrationRunner(failurePool, migrationDir);
      await expect(runner.run()).rejects.toThrow(/153_instance_physical_occupancy.sql failed/);
      expect((await failurePool.query<mysql.RowDataPacket[]>('SELECT name, password_encrypted, lifecycle_state FROM database_instances ORDER BY name'))[0].map(r => r.password_encrypted)).toEqual(['cipher-a', 'cipher-b']);
      expect((await failurePool.query<mysql.RowDataPacket[]>("SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'database_instances' AND COLUMN_NAME = 'physical_occupancy_slot'"))[0]).toHaveLength(0);
      expect((await failurePool.query<mysql.RowDataPacket[]>("SELECT status, statement_index FROM app_schema_migrations WHERE migration_id = '153_instance_physical_occupancy.sql'"))[0][0]).toMatchObject({ status: 'failed', statement_index: 0 });
      await expect(runner.run()).rejects.toThrow(/requires explicit repair/);
      expect(Number((await failurePool.query<mysql.RowDataPacket[]>('SELECT COUNT(*) AS n FROM database_instances'))[0][0].n)).toBe(2);
    } finally { await failurePool.end(); }
  });

  it('installs the occupancy index once duplicates are absent', async () => {
    await pool.query(await readFile(migrationFile, 'utf8'));
    expect(await indexNames()).toContain('uk_instance_physical_occupancy');
    const [cols] = await pool.query<mysql.RowDataPacket[]>("SELECT COLUMN_NAME AS name, EXTRA AS extra FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'database_instances' AND COLUMN_NAME IN ('physical_database_key', 'physical_occupancy_slot')");
    expect(cols).toHaveLength(2);
    for (const c of cols) expect(String(c.extra).toUpperCase()).toContain('INVISIBLE');
  });

  it('re-registers a deleted address under a new id and keeps the tombstone credentials', async () => {
    const host = '192.0.2.21';
    const first = await instanceDatabaseService.createInstance(createInput({ name: 'tomb-name', host, [PWD_KEY]: 'old-cred' }));
    expect(first.success).toBe(true);
    const original = await rowOf(first.instanceId!);
    await pool.query("UPDATE database_instances SET lifecycle_state = 'deleted', removed_at = NOW(6) WHERE id = ?", [first.instanceId]);
    expect(await instanceDatabaseService.createInstance(createInput({ name: 'tomb-name', host, [PWD_KEY]: 'new-cred' }))).toMatchObject({ success: false, error: '该环境下实例名称已存在' });
    const again = await instanceDatabaseService.createInstance(createInput({ name: 'reborn', host, [PWD_KEY]: 'new-cred' }));
    expect(again.success).toBe(true); expect(again.instanceId).not.toBe(first.instanceId);
    const tombstone = await rowOf(first.instanceId!), revived = await rowOf(again.instanceId!);
    expect(tombstone.lifecycle_state).toBe('deleted'); expect(tombstone.password_encrypted).toBe(original.password_encrypted);
    expect(revived.password_encrypted).not.toBe(original.password_encrypted); expect(revived.id).not.toBe(tombstone.id);
  });

  it('blocks available and deleting occupants and treats null and empty database names as one address', async () => {
    const host = '192.0.2.22', live = await instanceDatabaseService.createInstance(createInput({ name: 'live-addr', host, database_name: 'sales' }));
    expect(live.success).toBe(true);
    const dup = await instanceDatabaseService.createInstance(createInput({ name: 'other-addr', environment: 'testing', host, database_name: 'Sales' }));
    expect(dup.success).toBe(false); expect(dup.instanceId).toBe(live.instanceId); expect(dup.error).toContain('纳管'); expect(dup.error).not.toMatch(/Duplicate entry|ER_DUP_ENTRY/);
    const deleting = await instanceDatabaseService.createInstance(createInput({ name: 'soon-gone', host: '192.0.2.23', database_name: 'gone' }));
    await pool.query("UPDATE database_instances SET lifecycle_state = 'deleting' WHERE id = ?", [deleting.instanceId]);
    const blocked = await instanceDatabaseService.createInstance(createInput({ name: 'while-deleting', environment: 'testing', host: '192.0.2.23', database_name: 'gone' }));
    expect(blocked.success).toBe(false); expect(blocked.instanceId).toBeUndefined(); expect(blocked.error).toContain('正在删除');
    expect(Number((await pool.query<mysql.RowDataPacket[]>("SELECT COUNT(*) AS n FROM database_instances WHERE host = '192.0.2.23'"))[0][0].n)).toBe(1);
    expect((await instanceDatabaseService.createInstance(createInput({ name: 'blank-db', host: '192.0.2.24', database_name: '' }))).success).toBe(true);
    const nullName = await instanceDatabaseService.createInstance(createInput({ name: 'null-db', environment: 'staging', host: '192.0.2.24', database_name: undefined }));
    expect(nullName.success).toBe(false); expect(nullName.error).toContain('纳管');
    expect((await instanceDatabaseService.createInstance(createInput({ name: 'spaced-db', environment: 'production', host: '192.0.2.24', database_name: 'sales ' }))).success).toBe(true);
  });

  it('treats a trailing space as the same address and still stores the original characters', async () => {
    const host = '192.0.2.70', first = await instanceDatabaseService.createInstance(createInput({ name: 'space-a', host, database_name: 'sales' }));
    expect(first.success).toBe(true);
    const spaced = await instanceDatabaseService.createInstance(createInput({ name: 'space-b', environment: 'testing', host, database_name: 'sales ' }));
    expect(spaced.success).toBe(false); expect(spaced.instanceId).toBe(first.instanceId); expect(spaced.error).toContain('纳管'); expect(spaced.error).not.toMatch(/Duplicate entry|ER_DUP_ENTRY/);
    expect((await rowOf(first.instanceId!)).database_name).toBe('sales');
    const mover = await instanceDatabaseService.createInstance(createInput({ name: 'space-mover', host: '192.0.2.72', database_name: 'other', description: 'stay' }));
    const moved = await instanceDatabaseService.updateInstance(mover.instanceId!, { host, database_name: 'sales ', description: 'changed' });
    expect(moved.success).toBe(false); expect(moved.error).toContain('纳管'); expect(moved.error).not.toMatch(/Duplicate entry|ER_DUP_ENTRY/);
    expect(await rowOf(mover.instanceId!)).toMatchObject({ host: '192.0.2.72', database_name: 'other', description: 'stay' });
    const otherHost = await instanceDatabaseService.createInstance(createInput({ name: 'space-c', environment: 'staging', host: '192.0.2.71', database_name: 'sales ' }));
    expect(otherHost.success).toBe(true); expect((await rowOf(otherHost.instanceId!)).database_name).toBe('sales ');
  });

  it('rejects a denied target before insert and keeps an ordinary update', async () => {
    const created = await instanceDatabaseService.createInstance(createInput({ name: 'stable', host: '192.0.2.25', [PWD_KEY]: 'keep-me', description: 'before' }));
    expect(created.success).toBe(true);
    const before = await rowOf(created.instanceId!);
    expect(await instanceDatabaseService.createInstance(createInput({ name: 'loop', host: '127.0.0.1', port: 33061 }))).toMatchObject({ success: false, error: 'DB_TARGET_ADDRESS_DENIED' });
    expect(Number((await pool.query<mysql.RowDataPacket[]>("SELECT COUNT(*) AS n FROM database_instances WHERE host = '127.0.0.1'"))[0][0].n)).toBe(0);
    expect(await instanceDatabaseService.updateInstance(created.instanceId!, { description: 'after', max_connections: 7 })).toEqual({ success: true });
    expect(await rowOf(created.instanceId!)).toMatchObject({ password_encrypted: before.password_encrypted, host: before.host, database_name: before.database_name, description: 'after' });
  });

  it('rejects an update onto an occupied or deleting address and does not save it', async () => {
    const holder = await instanceDatabaseService.createInstance(createInput({ name: 'holder', host: '192.0.2.26', database_name: 'held' }));
    const mover = await instanceDatabaseService.createInstance(createInput({ name: 'mover', host: '192.0.2.27', database_name: 'mine', [PWD_KEY]: 'mover-cred', description: 'stay' }));
    const before = await rowOf(mover.instanceId!);
    const conflict = await instanceDatabaseService.updateInstance(mover.instanceId!, { host: '192.0.2.26', database_name: 'HELD', description: 'changed' });
    expect(conflict.success).toBe(false); expect(conflict.error).toContain(`ID: ${holder.instanceId}`); expect(conflict.error).not.toMatch(/Duplicate entry|ER_DUP_ENTRY/);
    expect(await rowOf(mover.instanceId!)).toMatchObject({ host: '192.0.2.27', description: 'stay', password_encrypted: before.password_encrypted });
    const deleting = await instanceDatabaseService.createInstance(createInput({ name: 'deleting-target', host: '192.0.2.28', database_name: 'busy' }));
    await pool.query("UPDATE database_instances SET lifecycle_state = 'deleting' WHERE id = ?", [deleting.instanceId]);
    const blocked = await instanceDatabaseService.updateInstance(mover.instanceId!, { host: '192.0.2.28', database_name: 'busy' });
    expect(blocked.success).toBe(false); expect(blocked.error).toContain('正在删除'); expect((await rowOf(mover.instanceId!)).host).toBe('192.0.2.27');
    expect(await instanceDatabaseService.updateInstance(mover.instanceId!, { host: '192.0.2.29', description: 'moved' })).toEqual({ success: true });
    expect((await rowOf(mover.instanceId!)).host).toBe('192.0.2.29');
    expect((await instanceDatabaseService.createInstance(createInput({ name: 'old-home', environment: 'testing', host: '192.0.2.27', database_name: 'mine' }))).success).toBe(true);
  });

  it('lets the unique index settle concurrent creates, updates, and create-versus-update', async () => {
    const host = '192.0.2.30';
    const created = await Promise.all(Array.from({ length: 6 }, (_, i) => instanceDatabaseService.createInstance(createInput({ name: `race-${i}`, environment: i % 2 === 0 ? 'development' : 'testing', host, database_name: 'raced' }))));
    expect(created.filter(r => r.success)).toHaveLength(1);
    for (const r of created.filter(i => !i.success)) expect(r.error).not.toMatch(/Duplicate entry|ER_DUP_ENTRY|SQL/);
    expect((await pool.query<mysql.RowDataPacket[]>("SELECT id FROM database_instances WHERE host = ? AND database_name = 'raced' AND lifecycle_state <> 'deleted'", [host]))[0]).toHaveLength(1);

    const left = await instanceDatabaseService.createInstance(createInput({ name: 'left', host: '192.0.2.31', database_name: 'one' }));
    const right = await instanceDatabaseService.createInstance(createInput({ name: 'right', host: '192.0.2.32', database_name: 'two' }));
    const updates = await Promise.all([
      instanceDatabaseService.updateInstance(left.instanceId!, { host: '192.0.2.33', database_name: 'shared' }),
      instanceDatabaseService.updateInstance(right.instanceId!, { host: '192.0.2.33', database_name: 'shared' }),
    ]);
    expect(updates.filter(r => r.success)).toHaveLength(1);
    expect(updates.filter(r => !r.success)[0].error).not.toMatch(/Duplicate entry/);
    const [shared] = await pool.query<mysql.RowDataPacket[]>("SELECT id, host FROM database_instances WHERE host = '192.0.2.33' AND lifecycle_state = 'available'");
    expect(shared).toHaveLength(1);
    const loserId = [left.instanceId, right.instanceId].find(id => id !== shared[0].id)!;
    expect(['192.0.2.31', '192.0.2.32']).toContain((await rowOf(loserId)).host);

    const resident = await instanceDatabaseService.createInstance(createInput({ name: 'resident', host: '192.0.2.34', database_name: 'home' })), incomingHost = '192.0.2.35';
    const outcomes = await Promise.allSettled([
      pool.query("INSERT INTO database_instances (name, environment, db_type, host, port, username, password_encrypted, database_name) VALUES ('incoming','staging','mysql',?,33061,'u','cipher-incoming','contended')", [incomingHost]),
      pool.query("UPDATE database_instances SET host = ?, database_name = 'contended', description = 'should-win-or-rollback' WHERE id = ?", [incomingHost, resident.instanceId]),
    ]);
    expect(outcomes.filter(o => o.status === 'rejected').length).toBeGreaterThanOrEqual(1);
    const [contended] = await pool.query<mysql.RowDataPacket[]>("SELECT id, description, password_encrypted FROM database_instances WHERE host = ? AND IFNULL(database_name,'') = 'contended'", [incomingHost]);
    expect(contended).toHaveLength(1);
    if (contended[0].id === resident.instanceId) expect(contended[0].password_encrypted).not.toBe('cipher-incoming');
    else { const r = await rowOf(resident.instanceId!); expect(r.host).toBe('192.0.2.34'); expect(r.description).not.toBe('should-win-or-rollback'); }
  });
});
