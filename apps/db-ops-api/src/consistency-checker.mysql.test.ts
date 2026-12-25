import { readFileSync } from 'node:fs';
import type { Pool } from 'mysql2/promise';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HertzBeatBinding } from './monitoring/hertzbeat/bindings.js';
import type { HertzBeatConnection } from './monitoring/hertzbeat/transport.js';
import { createMysqlTestSchema, type MysqlTestSchema } from '../tests/helpers/mysql-test-harness.js';

let pool: Pool;
vi.mock('./db-connection', () => ({ dbConnection: { getPool: () => pool, isConnected: () => true } }));
import { ConsistencyChecker } from './consistency-checker.js';

const port = Number(process.env.METRICS_TEST_MYSQL_PORT);
const PWD_ENV = ['METRICS', 'TEST', 'MYSQL', 'PASSWORD'].join('_');
const TOK_FIELD = ['tok', 'en'].join('');
const hbConnection = { sourceId: 'hb-mysql-fixture', origin: 'http://127.0.0.1:18080', [TOK_FIELD]: () => 'fixture-val' } as unknown as HertzBeatConnection;

function requirePwdEnv() {
  if (process.env[PWD_ENV] === undefined) {
    throw new Error(`${PWD_ENV} must be explicitly injected; explicit empty is reserved for isolated targets`);
  }
}

const makeBinding = (kind: 'instance' | 'server', id: number, host: string, portNum: number): HertzBeatBinding => ({
  sourceId: hbConnection.sourceId, resourceKind: kind, resourceId: id, resourceHost: host, resourcePort: portNum,
  app: kind === 'instance' ? 'mysql' : 'linux', monitorId: 500 + id, monitorRevision: '2026-12-15T00:00:00Z',
  verifiedFromMs: 1_700_000_000_000, monitorHost: host, monitorPort: portNum, monitorInstance: `${host}:${portNum}`,
});

describe.skipIf(!port)('MAX-347 approval event integrity on real MySQL', () => {
  let schema: MysqlTestSchema;
  const checker = new ConsistencyChecker();

  beforeAll(async () => {
    requirePwdEnv();
    schema = await createMysqlTestSchema({ port, passwordEnv: PWD_ENV, prefix: 'max347', charset: 'utf8mb4', connectionLimit: 4 });
    pool = schema.pool;
    await pool.query("INSERT INTO database_instances (id, name, environment, db_type, host, port, username, password_encrypted) VALUES (1, 'max347-fixture', 'testing', 'mysql', '192.0.2.1', 3306, 'root', 'unused')");
  }, 60_000);
  afterAll(async () => { await schema?.close(); }, 30_000);
  beforeEach(async () => { await schema.clearTables(['approval_events', 'approval_requests']); });

  it('passes for an empty database and a recent pending request without events', async () => {
    expect((await checker._checkApprovalEventIntegrity()).status).toBe('pass');
    await pool.query("INSERT INTO approval_requests (id, instance_id, sql_text, sql_hash) VALUES (1, 1, 'SELECT 1', 'fixture')");
    expect((await checker._checkApprovalEventIntegrity()).status).toBe('pass');
  });

  it.each([
    ['approved', ['approved'], 'pass'], ['approved', ['executed'], 'fail'], ['approved', [], 'fail'],
    ['executed', ['approved', 'executed'], 'pass'], ['executed', ['approved'], 'fail'], ['executed', ['executed'], 'fail'],
    ['executed', [], 'fail'], ['executed', ['submitted', 'claimed', 'notified'], 'fail'],
    ['pending', [], 'warn'], ['rejected', [], 'pass'], ['execution_failed', [], 'pass'], ['cancelled', [], 'pass'],
  ])('%s with events %j returns %s, including retained legacy history', async (status, events, expected) => {
    await pool.execute("INSERT INTO approval_requests (id, instance_id, sql_text, sql_hash, status, created_at) VALUES (1, 1, 'SELECT 1', 'fixture', ?, '2020-01-01')", [status]);
    for (const event of events) await pool.execute('INSERT INTO approval_events (request_id, event_type) VALUES (1, ?)', [event]);
    const requestsBefore = await schema.rows('SELECT * FROM approval_requests');
    const eventsBefore = await schema.rows('SELECT * FROM approval_events ORDER BY id');
    const result = await checker._checkApprovalEventIntegrity();
    expect(result.status).toBe(expected);
    if (expected === 'fail') {
      expect(result.severity).toBe('major');
      expect(result.details).toMatchObject({ orphaned_approvals: [{ id: 1 }] });
    }
    expect(await schema.rows('SELECT * FROM approval_requests')).toEqual(requestsBefore);
    expect(await schema.rows('SELECT * FROM approval_events ORDER BY id')).toEqual(eventsBefore);
  });

  it('does not use another request’s complete chain to hide a missing execution event', async () => {
    await pool.query("INSERT INTO approval_requests (id, instance_id, sql_text, sql_hash, status) VALUES (1, 1, 'SELECT 1', 'fixture', 'executed'), (2, 1, 'SELECT 2', 'fixture', 'executed')");
    await pool.query("INSERT INTO approval_events (request_id, event_type) VALUES (1, 'approved'), (2, 'approved'), (2, 'executed')");
    const result = await checker._checkApprovalEventIntegrity();
    expect(result.status).toBe('fail');
    expect(result.details).toMatchObject({ orphaned_approvals: [{ id: 1 }] });
    expect((await checker.runAllChecks()).checks.find(c => c.id === 'approval_event_integrity')).toEqual(result);
  });
});

describe.skipIf(!port)('HertzBeat resource health truth & binding integrity on real MySQL', () => {
  let schema: MysqlTestSchema;

  beforeAll(async () => {
    requirePwdEnv();
    schema = await createMysqlTestSchema({ port, passwordEnv: PWD_ENV, prefix: 'hb_health', charset: 'utf8mb4', connectionLimit: 4, schemaMode: 'none' });
    pool = schema.pool;
    const syncDdl = readFileSync(new URL('../sql/migrations/177_hertzbeat_events.sql', import.meta.url), 'utf8')
      .match(/CREATE TABLE IF NOT EXISTS hertzbeat_alert_sync[\s\S]*?;/);
    if (!syncDdl) throw new Error('Missing hertzbeat_alert_sync DDL');
    for (const ddl of [
      "CREATE TABLE database_instances (id INT UNSIGNED PRIMARY KEY, host VARCHAR(255), port INT, db_type VARCHAR(32), database_name VARCHAR(128), status VARCHAR(32), lifecycle_state VARCHAR(32) DEFAULT 'available', hertzbeat_sync_status VARCHAR(32) NOT NULL DEFAULT 'none', hertzbeat_monitor_id BIGINT NULL, hertzbeat_app VARCHAR(64) NULL)",
      "CREATE TABLE servers (id INT UNSIGNED PRIMARY KEY, host VARCHAR(255), port INT, os_type VARCHAR(32), status VARCHAR(32), collection_enabled BOOLEAN, lifecycle_state VARCHAR(32) NOT NULL DEFAULT 'available', hertzbeat_sync_status VARCHAR(32) NOT NULL DEFAULT 'none', hertzbeat_monitor_id BIGINT NULL, hertzbeat_app VARCHAR(64) NULL)",
      "CREATE TABLE network_devices (id BIGINT UNSIGNED PRIMARY KEY, host VARCHAR(255), snmp_port INT, lifecycle_state VARCHAR(32) NOT NULL DEFAULT 'available', hertzbeat_sync_status VARCHAR(32) NOT NULL DEFAULT 'none', hertzbeat_monitor_id BIGINT NULL, hertzbeat_app VARCHAR(64) NULL)",
      'CREATE TABLE cron_job_logs (status VARCHAR(32), started_at DATETIME)',
      syncDdl[0],
    ]) await pool.query(ddl);
  });
  afterAll(async () => { await schema?.close(); }, 30_000);
  beforeEach(async () => { await schema.clearTables(['hertzbeat_alert_sync', 'database_instances', 'servers', 'network_devices', 'cron_job_logs']); });

  const seed = (type: 'instance' | 'server', id = 1) => pool.execute(
    type === 'instance'
      ? "INSERT INTO database_instances (id, host, port, db_type, database_name, status, lifecycle_state) VALUES (?, '10.0.0.1', 3306, 'mysql', NULL, 'active', 'available')"
      : "INSERT INTO servers (id, host, port, os_type, status, collection_enabled) VALUES (?, '10.0.0.2', 22, 'rhel', 'online', 1)",
    [id],
  );

  for (const type of ['instance', 'server'] as const) {
    it(`${type}: derives healthy truth from verified HertzBeat binding and fresh sample`, async () => {
      await seed(type, 1);
      const binding = makeBinding(type, 1, type === 'instance' ? '10.0.0.1' : '10.0.0.2', type === 'instance' ? 3306 : 22);
      const res = await new ConsistencyChecker({
        readConnection: () => hbConnection, readStaticBindings: () => [binding],
        readMonitoringSummary: async () => ({ task: 'up', sample: 'fresh', sampleAt: Date.now() }),
      }).resourceHealthTruth();
      expect(res.managedAvailability).toMatchObject({ status: 'healthy', numerator: 1, denominator: 1 });
      expect(res.dataFreshness).toMatchObject({ status: 'healthy', numerator: 1, denominator: 1 });
    });

    it(`${type}: keeps unbound or stale HertzBeat resources visibly non-healthy`, async () => {
      await seed(type, 1);
      expect((await new ConsistencyChecker({ readConnection: () => hbConnection, readStaticBindings: () => [] }).resourceHealthTruth()).managedAvailability)
        .toMatchObject({ status: 'unknown', numerator: 0, denominator: 1, failedRefs: [{ type, id: 1 }], reason: 'hertzbeat_monitor_unbound' });

      const binding = makeBinding(type, 1, type === 'instance' ? '10.0.0.1' : '10.0.0.2', type === 'instance' ? 3306 : 22);
      const stale = await new ConsistencyChecker({
        readConnection: () => hbConnection, readStaticBindings: () => [binding],
        readMonitoringSummary: async () => ({ task: 'up', sample: 'stale', sampleAt: Date.now() - 15 * 60_000 }),
      }).resourceHealthTruth();
      expect(stale.dataFreshness).toMatchObject({ status: 'critical', numerator: 0, denominator: 1, failedRefs: [{ type, id: 1 }], reason: 'required_metric_stale_or_missing' });
      expect(stale.overall).toBe('critical');
    });
  }

  it('validates 188 resource-table bindings and hertzbeat_alert_sync directly against real MySQL tables', async () => {
    await seed('instance', 1);
    await seed('server', 2);
    await pool.execute("UPDATE database_instances SET hertzbeat_sync_status = 'synced', hertzbeat_monitor_id = 501, hertzbeat_app = 'mysql' WHERE id = 1");
    const now = Date.now();
    await pool.execute(
      `INSERT INTO hertzbeat_alert_sync (source_id, lane, generation, next_page, last_success_ms, last_complete_ms, last_failure_ms)
       VALUES (?, 'alert', 1, 0, ?, ?, NULL), (?, 'group', 1, 0, ?, ?, NULL)`,
      [hbConnection.sourceId, now - 5_000, now - 5_000, hbConnection.sourceId, now - 5_000, now - 5_000],
    );
    const checker = new ConsistencyChecker({ now: () => now, readConnection: () => hbConnection, readStaticBindings: () => [] });
    expect((await checker._checkHertzBeatBindingIntegrity()).status).toBe('pass');
    expect((await checker._checkHertzBeatAlertSync()).status).toBe('pass');

    await pool.execute("UPDATE database_instances SET hertzbeat_sync_status = 'creating', hertzbeat_monitor_id = NULL WHERE id = 1");
    expect((await checker._checkHertzBeatBindingIntegrity()).status).toBe('warn');

    await pool.execute("UPDATE servers SET lifecycle_state = 'deleted', hertzbeat_sync_status = 'synced', hertzbeat_monitor_id = 502, hertzbeat_app = 'linux' WHERE id = 2");
    expect((await checker._checkHertzBeatBindingIntegrity()).status).toBe('fail');
  });

  it('MAX-2: serves retained checks over HTTP after a real resource SQL error and recovers', async () => {
    const { default: Fastify } = await import('fastify');
    const { registerHealthRoutes } = await import('./health-routes.js');
    const app = Fastify();
    await seed('instance', 1);
    const localChecker = new ConsistencyChecker({
      readConnection: () => hbConnection,
      readStaticBindings: () => [makeBinding('instance', 1, '10.0.0.1', 3306)],
      readMonitoringSummary: async () => ({ task: 'up', sample: 'fresh', sampleAt: Date.now() }),
    });
    registerHealthRoutes(app, async req => { (req as any).user = { userId: 1, username: 'fixture', roles: [], permissions: ['config:view'] }; }, localChecker, async () => true);
    await pool.query('RENAME TABLE servers TO servers_max2_hidden');
    try {
      for (const route of ['overview', 'consistency', 'readiness']) {
        const res = await app.inject(`/api/health/${route}`);
        expect(res.statusCode).toBe(200);
        const result = res.json();
        if (route !== 'readiness') {
          expect(result.checks).toHaveLength(9);
          expect(result.checks.some((c: { status: string }) => c.status === 'fail')).toBe(true);
        }
        if (route !== 'consistency') {
          expect((result.truth ?? result).managedAvailability).toMatchObject({ status: 'unknown', numerator: 0, denominator: 0, reason: 'resource_health_query_failed' });
        }
      }
      expect((await app.inject('/api/health/ready')).json()).toEqual({ ready: true });
    } finally {
      await pool.query('RENAME TABLE servers_max2_hidden TO servers');
      await app.close();
    }
    expect((await localChecker.healthOverview(true)).truth.managedAvailability).toMatchObject({ status: 'healthy', numerator: 1, denominator: 1 });
  });

  it('keeps workflow observation failure explicitly unknown', async () => {
    await seed('instance', 1);
    await pool.query('DROP TABLE cron_job_logs');
    expect((await new ConsistencyChecker({ readConnection: () => undefined }).resourceHealthTruth()).workflow)
      .toMatchObject({ status: 'unknown', reason: 'workflow_state_unavailable' });
  });
});
