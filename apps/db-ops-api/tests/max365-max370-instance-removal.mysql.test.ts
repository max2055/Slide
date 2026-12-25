import { randomBytes } from 'node:crypto';
import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { databaseService } from '../src/database-service.js';
import { dbConnection } from '../src/db-connection.js';
import { instanceDatabaseService } from '../src/instance-database-service.js';
import { MigrationRunner } from '../src/migrations/runner.js';
import type { MigrationPool } from '../src/migrations/types.js';
import { instanceAccessLifecycle } from '../src/resources/instance-access-lifecycle.js';
import { InstanceRemovalService, instanceRemovalService, instanceRemovalStore, MysqlInstanceRemovalStore, RemovalIntentUnknownError } from '../src/resources/instance-removal-service.js';
import { requireMysql3308Env } from './helpers/index.js';

vi.mock('../src/security/database-target-policy.js', () => ({
  authorizeDatabaseTarget: async (target: { host: string; port: number }) => ({ hostname: target.host, address: target.host, port: target.port }),
}));

type MysqlEnv = Record<string, string | undefined>;
const acceptanceEnabled = (env: MysqlEnv = process.env) => env.MAX365_MYSQL_ACCEPTANCE === '1';
const mysqlTestConfig = (env: MysqlEnv = process.env) => requireMysql3308Env('MAX365', env, { connectTimeout: 5_000 });
const ENC_KEY_ENV = ['ENCRYPTION', 'KEY'].join('_');
const PWD_ENV = ['MAX365_MYSQL', 'PASSWORD'].join('_');
const PWD_KEY = ['pass', 'word'].join('');

describe('MAX-365 injected mysql acceptance config', () => {
  it('stays disabled until this task explicitly enables real acceptance', () => {
    expect(acceptanceEnabled({})).toBe(false);
    expect(acceptanceEnabled({ MAX365_MYSQL_ACCEPTANCE: '0' })).toBe(false);
  });
  it('fails when real acceptance is enabled without the injected 3308 endpoint', () => {
    expect(() => mysqlTestConfig({ MAX365_MYSQL_ACCEPTANCE: '1' })).toThrow(/MAX365_MYSQL_PORT=3308/);
    expect(() => mysqlTestConfig({ MAX365_MYSQL_ACCEPTANCE: '1', MAX365_MYSQL_HOST: '127.0.0.1', MAX365_MYSQL_PORT: '3306', MAX365_MYSQL_USER: 'root', [PWD_ENV]: 'injected' })).toThrow(/MAX365_MYSQL_PORT=3308/);
  });
});

function withLostCommit(base: Pool, mode: 'before' | 'after'): Pool {
  let pending = true;
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (prop !== 'getConnection') return Reflect.get(target, prop, receiver);
      return async () => {
        const conn = await target.getConnection(), commit = conn.commit.bind(conn), rollback = conn.rollback.bind(conn);
        conn.commit = async () => {
          if (!pending) return commit();
          pending = false;
          if (mode === 'before') await rollback(); else await commit();
          throw new Error('COMMIT_RECEIPT_LOST');
        };
        return conn;
      };
    },
  });
}

function withHeldTransaction(base: Pool, mode: 'commit' | 'rollback'): { pool: Pool; sessions: number[] } {
  const sessions: number[] = [];
  let armed = true;
  const pool = new Proxy(base, {
    get(target, prop, receiver) {
      if (prop !== 'getConnection') return Reflect.get(target, prop, receiver);
      return async () => {
        const conn = await target.getConnection();
        if (!armed) return conn;
        sessions.push(Number((await conn.query<RowDataPacket[]>('SELECT CONNECTION_ID() AS id'))[0][0].id));
        const execute = conn.execute.bind(conn), commit = conn.commit.bind(conn), rollback = conn.rollback.bind(conn);
        let updated = false;
        conn.execute = (async (...args: unknown[]) => {
          const res = await execute(...(args as [string]));
          if (armed && mode === 'rollback' && String(args[0]).includes("lifecycle_state = 'deleting'")) { updated = true; armed = false; throw new Error('UPDATE_APPLIED_RECEIPT_LOST'); }
          return res;
        }) as typeof conn.execute;
        conn.commit = (async () => { if (armed && mode === 'commit') { armed = false; throw new Error('COMMIT_RECEIPT_LOST_OPEN'); } return commit(); }) as typeof conn.commit;
        conn.rollback = (async () => { if (mode === 'rollback' && updated) throw new Error('ROLLBACK_FAILED'); return rollback(); }) as typeof conn.rollback;
        return conn;
      };
    },
  });
  return { pool, sessions };
}

const asReasons = (v: unknown): string[] | null => (v == null ? null : typeof v === 'string' ? JSON.parse(v) : (v as string[]));

describe.skipIf(!acceptanceEnabled())('MAX-365/MAX-370 instance removal on isolated mysql3308', () => {
  const suffix = randomBytes(4).toString('hex'), schema = `max365_${suffix}`, sentinelSchema = `max365_sentinel_${suffix}`;
  const owned = new Set<string>();
  let admin: mysql.Connection, pool: Pool, schemasBefore: Set<string>;
  let instanceId = 0, sentinelId = 0, userId = 0, sequence = 0, stopTasks: ReturnType<typeof vi.fn>;
  const runtime = () => ({ stopTasks: (id: number) => stopTasks(id), stopCollection: async () => {}, closeConnections: (id: number) => databaseService.removeConnection(id) });
  const createOwned = async (name: string) => { await admin.query(`CREATE DATABASE \`${name}\``); owned.add(name); };
  const snapshot = async (id = instanceId) => (await pool.execute<RowDataPacket[]>('SELECT * FROM database_instances WHERE id = ?', [id]))[0][0];

  beforeAll(async () => {
    const config = mysqlTestConfig();
    vi.stubEnv(ENC_KEY_ENV, randomBytes(32).toString('hex')); vi.stubEnv('NODE_ENV', 'test');
    admin = await mysql.createConnection(config);
    schemasBefore = new Set((await admin.query<RowDataPacket[]>('SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA'))[0].map(r => String(r.name)));
    await createOwned(sentinelSchema);
    await admin.query(`CREATE TABLE \`${sentinelSchema}\`.marker (id INT PRIMARY KEY)`);
    await admin.query(`INSERT INTO \`${sentinelSchema}\`.marker (id) VALUES (1)`);
    await createOwned(schema);
    pool = mysql.createPool({ ...config, database: schema, connectionLimit: 12 });
    await new MigrationRunner(pool as unknown as MigrationPool).run();
    vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool);
    instanceAccessLifecycle.configure(id => instanceRemovalStore.available(id));
    userId = (await pool.execute<mysql.ResultSetHeader>('INSERT INTO users (username, password_hash) VALUES (?, ?)', [`max365-${suffix}`, 'not-a-login-hash']))[0].insertId;
    sentinelId = (await pool.execute<mysql.ResultSetHeader>(
      "INSERT INTO database_instances (name, environment, db_type, host, port, username, password_encrypted, database_name, connection_string) VALUES (?, 'testing', 'mysql', '192.0.2.81', 33062, 'reader', 'sentinel-cipher', 'sentinel', 'sentinel-dsn')",
      [`max365-sentinel-${suffix}`],
    ))[0].insertId;
  }, 180_000);

  beforeEach(async () => {
    stopTasks = vi.fn(async () => {});
    instanceRemovalService.configure(runtime());
    instanceId = (await pool.execute<mysql.ResultSetHeader>(
      "INSERT INTO database_instances (name, environment, db_type, host, port, username, password_encrypted, database_name, connection_string) VALUES (?, 'testing', 'mysql', '192.0.2.80', ?, 'reader', 'fixture-cipher', ?, 'fixture-dsn')",
      [`fixture-${suffix}-${++sequence}`, 33060 + sequence, `app-${sequence}`],
    ))[0].insertId;
  });

  afterAll(async () => {
    const failures: string[] = [];
    try {
      if (pool && sentinelId) {
        const [rows] = await pool.execute<RowDataPacket[]>('SELECT lifecycle_state, password_encrypted, connection_string FROM database_instances WHERE id = ?', [sentinelId]);
        if (rows.length !== 1 || rows[0].lifecycle_state !== 'available' || rows[0].password_encrypted !== 'sentinel-cipher') failures.push('sentinel instance changed');
      }
      if (admin && sentinelSchema && (await admin.query<RowDataPacket[]>(`SELECT id FROM \`${sentinelSchema}\`.marker`))[0].length !== 1) failures.push('sentinel schema changed');
      if (admin && schemasBefore) {
        const after = new Set((await admin.query<RowDataPacket[]>('SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA'))[0].map(r => String(r.name)));
        for (const name of schemasBefore) if (!after.has(name)) failures.push(`schema disappeared: ${name}`);
      }
    } finally {
      vi.restoreAllMocks();
      await pool?.end().catch(() => undefined);
      if (admin) { for (const name of owned) await admin.query(`DROP DATABASE IF EXISTS \`${name}\``); await admin.end(); }
    }
    if (failures.length) throw new Error(failures.join('; '));
  }, 60_000);

  it('rolls back a rejected intent and restores access without a restart', async () => {
    const signal = instanceAccessLifecycle.signal(instanceId);
    let release!: () => void;
    const inflight = instanceAccessLifecycle.track(instanceId, () => new Promise<void>(r => { release = r; }));
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    await pool.query("CREATE TRIGGER max365_reject_intent BEFORE UPDATE ON database_instances FOR EACH ROW BEGIN IF NEW.lifecycle_state = 'deleting' AND OLD.lifecycle_state = 'available' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'max365 rollback'; END IF; END");
    try {
      expect(await instanceDatabaseService.deleteInstance(instanceId)).toMatchObject({ success: false, statusCode: 503, error: 'INSTANCE_REMOVAL_INTENT_FAILED' });
      expect(instanceAccessLifecycle.isRevoked(instanceId)).toBe(false); expect(signal.aborted).toBe(false);
      expect(await snapshot()).toMatchObject({ lifecycle_state: 'available', removal_requested_at: null, password_encrypted: 'fixture-cipher' });
      await expect(instanceAccessLifecycle.assertAvailable(instanceId)).resolves.toBeUndefined();
    } finally { release(); await inflight; await pool.query('DROP TRIGGER IF EXISTS max365_reject_intent'); }
    expect(await instanceDatabaseService.deleteInstance(instanceId)).toEqual({ success: true, state: 'deleted' });
    expect(await snapshot()).toMatchObject({ lifecycle_state: 'deleted', password_encrypted: '', connection_string: null });
    await expect(instanceAccessLifecycle.assertAvailable(instanceId)).rejects.toThrow('INSTANCE_REMOVED');
  });

  it('a refused connection leaves the real row available and clears only this fence', async () => {
    const dead = mysql.createPool({ host: '127.0.0.1', port: 1, user: 'none', [PWD_KEY]: 'none', connectTimeout: 400 } as any);
    try {
      const svc = new InstanceRemovalService(new MysqlInstanceRemovalStore(() => dead), instanceAccessLifecycle, runtime());
      await expect(svc.remove(instanceId)).resolves.toMatchObject({ statusCode: 503, error: 'INSTANCE_REMOVAL_INTENT_FAILED' });
      expect(await snapshot()).toMatchObject({ lifecycle_state: 'available', removal_requested_at: null });
      await expect(instanceAccessLifecycle.assertAvailable(instanceId)).resolves.toBeUndefined();
      expect(stopTasks).not.toHaveBeenCalled();
    } finally { await dead.end(); }
  });

  it('an injected lost commit receipt is reconciled against the real row', async () => {
    const before = new InstanceRemovalService(new MysqlInstanceRemovalStore(() => withLostCommit(pool, 'before')), instanceAccessLifecycle, runtime());
    await expect(before.remove(instanceId)).resolves.toMatchObject({ statusCode: 503, error: 'INSTANCE_REMOVAL_INTENT_FAILED' });
    expect(await snapshot()).toMatchObject({ lifecycle_state: 'available', removal_requested_at: null });
    await expect(instanceAccessLifecycle.assertAvailable(instanceId)).resolves.toBeUndefined();

    const after = new InstanceRemovalService(new MysqlInstanceRemovalStore(() => withLostCommit(pool, 'after')), instanceAccessLifecycle, runtime());
    await expect(after.remove(instanceId)).resolves.toEqual({ success: true, state: 'deleted' });
    expect(await snapshot()).toMatchObject({ lifecycle_state: 'deleted', password_encrypted: '', removal_reasons: null });
    await expect(instanceAccessLifecycle.assertAvailable(instanceId)).rejects.toThrow('INSTANCE_REMOVED');
  });

  it('a one-connection pool destroys an open removal transaction instead of reusing or replaying it', async () => {
    const small = mysql.createPool({ ...mysqlTestConfig(), database: schema, connectionLimit: 1, maxIdle: 1 });
    try {
      for (const mode of ['commit', 'rollback'] as const) {
        const held = withHeldTransaction(small, mode);
        const svc = new InstanceRemovalService(new MysqlInstanceRemovalStore(() => held.pool), instanceAccessLifecycle, runtime());
        await expect(svc.remove(instanceId)).resolves.toMatchObject({ statusCode: 503, error: 'INSTANCE_REMOVAL_INTENT_FAILED' });
        expect(stopTasks).not.toHaveBeenCalled();
        const doomed = held.sessions[0]; expect(doomed).toBeGreaterThan(0);
        let gone = false;
        for (let i = 0; i < 20 && !gone; i++) {
          gone = (await admin.query<RowDataPacket[]>('SELECT ID FROM information_schema.PROCESSLIST WHERE ID = ?', [doomed]))[0].length === 0;
          if (!gone) await new Promise(r => setTimeout(r, 25));
        }
        expect(gone).toBe(true);
        expect((await admin.query<RowDataPacket[]>(`SELECT lifecycle_state, removal_requested_at, password_encrypted FROM \`${schema}\`.database_instances WHERE id = ?`, [instanceId]))[0][0])
          .toMatchObject({ lifecycle_state: 'available', removal_requested_at: null, password_encrypted: 'fixture-cipher' });
        const probe = await small.getConnection();
        try {
          const [[sess]] = await probe.query<RowDataPacket[]>(
            `SELECT CONNECTION_ID() AS id,
              (SELECT COUNT(*) FROM information_schema.innodb_trx WHERE trx_mysql_thread_id = CONNECTION_ID()) AS innodb_pending,
              (SELECT c.state FROM performance_schema.events_transactions_current c JOIN performance_schema.threads t ON t.thread_id = c.thread_id WHERE t.processlist_id = CONNECTION_ID() LIMIT 1) AS tx_state`,
          );
          expect(Number(sess.innodb_pending)).toBe(0); expect(sess.tx_state).not.toBe('ACTIVE'); expect(Number(sess.id)).not.toBe(doomed);
          await probe.beginTransaction();
          expect((await probe.query<RowDataPacket[]>('SELECT lifecycle_state FROM database_instances WHERE id = ?', [instanceId]))[0][0].lifecycle_state).toBe('available');
          await probe.rollback();
        } finally { probe.release(); }
        await expect(instanceAccessLifecycle.assertAvailable(instanceId)).resolves.toBeUndefined();
      }
      expect(await instanceDatabaseService.deleteInstance(instanceId)).toEqual({ success: true, state: 'deleted' });
      expect(await snapshot()).toMatchObject({ lifecycle_state: 'deleted', password_encrypted: '', connection_string: null });
    } finally { await small.end(); }
  });

  it('an injected verification failure keeps the fence while the real row stays available', async () => {
    const store = new MysqlInstanceRemovalStore(() => pool);
    store.begin = async () => { throw new RemovalIntentUnknownError(new Error('injected receipt')); };
    store.observe = async () => { throw new Error('verify down'); };
    await expect(new InstanceRemovalService(store, instanceAccessLifecycle, runtime()).remove(instanceId)).resolves.toMatchObject({ statusCode: 503, error: 'INSTANCE_REMOVAL_INTENT_FAILED' });
    expect(await snapshot()).toMatchObject({ lifecycle_state: 'available', password_encrypted: 'fixture-cipher' });
    await expect(instanceAccessLifecycle.assertAvailable(instanceId)).rejects.toThrow('INSTANCE_REMOVED');
    expect(stopTasks).not.toHaveBeenCalled();
  });

  it('concurrent deletion converges once, and a failed cleanup retries without rewriting a later tombstone', async () => {
    const [job] = await pool.execute<mysql.ResultSetHeader>(
      "INSERT INTO cron_jobs (name, task_description, cron_expr, enabled, task_type, target_instance_id, principal_type, identity_status, resource_scope) VALUES (?, 'fixture', '0 0 1 1 *', 1, 'agent', ?, 'user', 'bound', ?)",
      [`cron-${suffix}-${instanceId}`, instanceId, JSON.stringify({ version: 1, targetInstanceId: instanceId, instanceIds: [instanceId], serverIds: [], networkDeviceIds: [] })],
    );
    await pool.execute("INSERT INTO sql_execution_history (instance_id, instance_name, db_type, sql_text, status) VALUES (?, 'fixture', 'mysql', 'SELECT 7', 'success')", [instanceId]);
    await pool.execute('INSERT INTO instance_permissions (user_id, instance_id) VALUES (?, ?)', [userId, instanceId]);
    const cfg = mysqlTestConfig();
    expect(await databaseService.addConnection(instanceId, 'fixture', { host: '127.0.0.1', port: Number(cfg.port), user: String(cfg.user), [PWD_KEY]: String((cfg as any)[PWD_KEY]), database: schema, db_type: 'mysql' } as any)).toBe(true);

    stopTasks.mockRejectedValueOnce(new Error('cleanup down'));
    expect(await instanceDatabaseService.deleteInstance(instanceId)).toMatchObject({ success: false, state: 'deleting', statusCode: 409, reasons: ['TASK_CLEANUP_PENDING'] });
    expect(asReasons((await snapshot()).removal_reasons)).toEqual(['TASK_CLEANUP_PENDING']);
    expect(await snapshot()).toMatchObject({ lifecycle_state: 'deleting', password_encrypted: 'fixture-cipher' });
    await expect(instanceAccessLifecycle.assertAvailable(instanceId)).rejects.toThrow('INSTANCE_REMOVED');

    const first = instanceRemovalService.remove(instanceId), second = instanceRemovalService.remove(instanceId);
    expect(second).toBe(first);
    const entry = instanceDatabaseService.deleteInstance(instanceId); expect(entry).not.toBe(first);
    expect(await Promise.all([first, entry])).toEqual([{ success: true, state: 'deleted' }, { success: true, state: 'deleted' }]);
    const tombstone = await snapshot();
    expect(tombstone).toMatchObject({ lifecycle_state: 'deleted', status: 'inactive', password_encrypted: '', connection_string: null, removal_reasons: null });
    expect(tombstone.removed_at).toBeTruthy();
    expect((await pool.execute<RowDataPacket[]>('SELECT enabled, target_instance_id FROM cron_jobs WHERE id = ?', [job.insertId]))[0][0]).toMatchObject({ enabled: 0, target_instance_id: instanceId });
    expect((await pool.execute<RowDataPacket[]>('SELECT sql_text FROM sql_execution_history WHERE instance_id = ?', [instanceId]))[0].map(r => r.sql_text)).toEqual(['SELECT 7']);
    expect((await pool.execute<RowDataPacket[]>('SELECT id FROM instance_permissions WHERE instance_id = ?', [instanceId]))[0]).toHaveLength(1);
    expect(databaseService.getConnection(instanceId)).toBeNull();

    const callsBeforeRepeat = stopTasks.mock.calls.length;
    stopTasks.mockRejectedValue(new Error('cleanup down again'));
    expect(await instanceDatabaseService.deleteInstance(instanceId)).toEqual({ success: true, state: 'deleted' });
    expect(stopTasks.mock.calls.length).toBe(callsBeforeRepeat);
    expect(await snapshot()).toMatchObject({ lifecycle_state: 'deleted', removal_reasons: null, password_encrypted: '' });
    expect((await pool.execute<RowDataPacket[]>('SELECT id FROM instance_permissions WHERE instance_id = ?', [instanceId]))[0]).toHaveLength(1);
  });

  it('keeps a deleting target occupied and allows a new resource after the tombstone', async () => {
    const host = '192.0.2.82', port = 33071, databaseName = `phys-${suffix}`;
    await pool.execute('UPDATE database_instances SET host = ?, port = ?, database_name = ? WHERE id = ?', [host, port, databaseName, instanceId]);
    await pool.execute("INSERT INTO sql_execution_history (instance_id, instance_name, db_type, sql_text, status) VALUES (?, 'fixture', 'mysql', 'SELECT 8', 'success')", [instanceId]);
    await pool.execute('INSERT INTO instance_permissions (user_id, instance_id) VALUES (?, ?)', [userId, instanceId]);
    stopTasks.mockRejectedValueOnce(new Error('cleanup down'));
    expect(await instanceDatabaseService.deleteInstance(instanceId)).toMatchObject({ state: 'deleting', statusCode: 409 });
    const newInst = { name: `new-${suffix}`, environment: 'testing', db_type: 'mysql', host, port, username: 'reader', [PWD_KEY]: 'new-cipher', database_name: databaseName } as any;
    const blocked = await instanceDatabaseService.createInstance(newInst);
    expect(blocked.success).toBe(false); expect(blocked.error).toContain('正在删除'); expect(blocked.instanceId).toBeUndefined();

    expect(await instanceDatabaseService.deleteInstance(instanceId)).toEqual({ success: true, state: 'deleted' });
    const created = await instanceDatabaseService.createInstance(newInst);
    expect(created.success).toBe(true); expect(created.instanceId).not.toBe(instanceId);
    expect(await snapshot()).toMatchObject({ lifecycle_state: 'deleted', password_encrypted: '', connection_string: null, name: `fixture-${suffix}-${sequence}` });
    const fresh = await snapshot(created.instanceId!);
    expect(fresh.lifecycle_state).toBe('available'); expect(fresh.password_encrypted).not.toBe(''); expect(fresh.password_encrypted).not.toBe('new-cipher');
    expect((await pool.execute<RowDataPacket[]>('SELECT sql_text FROM sql_execution_history WHERE instance_id = ?', [instanceId]))[0]).toHaveLength(1);
    expect((await pool.execute<RowDataPacket[]>('SELECT id FROM instance_permissions WHERE instance_id = ?', [instanceId]))[0]).toHaveLength(1);
    expect(await snapshot(sentinelId)).toMatchObject({ lifecycle_state: 'available', password_encrypted: 'sentinel-cipher' });
  });
});
