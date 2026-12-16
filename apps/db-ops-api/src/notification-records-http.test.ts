import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import jwt from 'jsonwebtoken';
import mysql from 'mysql2/promise';
import { transpileModule } from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createVerifyToken } from './auth-middleware.js';
import { actorContextService, type ActorContext } from './auth/actor-context.js';
import { requirePermission } from './auth/require-permission.js';
import { dbConnection } from './db-connection.js';
import { notificationDatabaseService } from './notification-database-service.js';
import { loadMigrations, MigrationRunner } from './migrations/runner.js';
import * as boundMetrics from './monitoring/hertzbeat/bound-metrics.js';
import * as eventsSync from './monitoring/hertzbeat/events-sync.js';
import { checkEntryEvents } from './investigations/entry-routes.js';

const secret = 'max-595-isolated-test-secret';
const actor: ActorContext = { userId: 595, username: 'records-reader', roles: [],
  permissions: ['notification:view'], sessionVersion: 1, instanceScopes: { 1: 'read-only' }, requestId: 'max-595' };
const source = readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
const route = source.slice(source.indexOf("  fastify.get('/api/notification/records',"),
  source.indexOf("  fastify.get('/api/notification/dead-letters',"));

function appForRecords() {
  const app = Fastify();
  const deps = { fastify: app, verifyToken: createVerifyToken(secret), requirePermission, notificationDatabaseService };
  new Function(...Object.keys(deps), transpileModule(route, {}).outputText)(...Object.values(deps));
  return app;
}

function authenticate() {
  // JWT verification, permission middleware and resource filtering are real;
  // only the live account snapshot is controlled by this fixture.
  return vi.spyOn(actorContextService, 'loadActiveActor').mockResolvedValue(actor);
}

const headers = { authorization: `Bearer ${jwt.sign({ userId: 595, sessionVersion: 1 }, secret)}` };
afterEach(() => vi.restoreAllMocks());

describe('MAX-595 / #541 production notification records HTTP registration', () => {
  it('rejects malformed status through a real socket before querying the service', async () => {
    authenticate();
    const getRecords = vi.spyOn(notificationDatabaseService, 'getRecords');
    const app = appForRecords();
    try {
      const address = await app.listen({ host: '127.0.0.1', port: 0 });
      for (const query of ['status=not-a-valid-status', 'status=', 'status=SENT', 'status=%20sent',
        'status=sent%20', 'status=toString', 'status=__proto__', 'status=null', 'status=0',
        'status=sent&status=failed', 'status=sent&status=sent']) {
        const response = await fetch(`${address}/api/notification/records?${query}`, { headers });
        expect(response.status, query).toBe(400);
        expect(await response.json()).toEqual({ error: 'status 必须为 pending、sent、failed 或 suppressed' });
      }
      expect(getRecords).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it('keeps the four parameterized SQL filters, empty results and other filters', async () => {
    authenticate();
    const execute = vi.fn().mockResolvedValue([[]]);
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute } as any);
    const app = appForRecords();
    try {
      for (const status of ['pending', 'sent', 'failed', 'suppressed']) {
        const response = await app.inject({ url: `/api/notification/records?status=${status}&alert_id=12&channel_id=3&limit=10&offset=0`, headers });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual([]);
        expect(execute).toHaveBeenLastCalledWith(expect.stringContaining('AND n.status = ?'), [12, 3, status, 10, 0]);
      }
      expect((await app.inject({ url: '/api/notification/records', headers })).json()).toEqual([]);
      expect(execute.mock.lastCall![0]).not.toContain('AND n.status = ?');
      expect(execute.mock.lastCall![1]).toEqual([50, 0]);
      execute.mockRejectedValueOnce(new Error('database unavailable'));
      const failure = await app.inject({ url: '/api/notification/records?status=sent', headers });
      expect(failure.statusCode).toBe(500);
      expect(failure.json()).toEqual({ error: 'DELIVERY_QUERY_UNAVAILABLE' });
    } finally { await app.close(); }
  });

  it('retains JWT authentication, live permission changes and resource visibility', async () => {
    const live = authenticate();
    const getRecords = vi.spyOn(notificationDatabaseService, 'getRecords');
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute: vi.fn().mockResolvedValue([[
      { id: 1, status: 'sent', instance_id: 1 }, { id: 2, status: 'sent', instance_id: 2 },
      { id: 3, status: 'sent', server_id: 1 }, { id: 4, status: 'sent', network_device_id: 1 },
    ]]) } as any);
    const app = appForRecords();
    try {
      for (const query of ['', '?status=invalid']) {
        expect((await app.inject({ url: '/api/notification/records' + query })).statusCode).toBe(401);
        expect((await app.inject({ url: '/api/notification/records' + query, headers: { authorization: 'Bearer invalid' } })).statusCode).toBe(401);
        live.mockResolvedValue({ ...actor, permissions: [] });
        expect((await app.inject({ url: '/api/notification/records' + query, headers })).statusCode).toBe(403);
      }
      expect(getRecords).not.toHaveBeenCalled();
      live.mockResolvedValue(actor);
      expect((await app.inject({ url: '/api/notification/records?status=sent', headers })).json()).toEqual([{ id: 1, status: 'sent' }]);
      live.mockResolvedValue({ ...actor, instanceScopes: {} });
      expect((await app.inject({ url: '/api/notification/records?status=sent', headers })).json()).toEqual([]);
    } finally { await app.close(); }
  });

  it('paginates merged HertzBeat receipts cleanly, prevents unauthorized starvation, and discloses unknown outcome (P1-3)', async () => {
    const key10 = Buffer.alloc(32, 0x10);
    const key20 = Buffer.alloc(32, 0x20);
    const op10: ActorContext = {
      userId: 610, username: 'op10', roles: [], permissions: ['notification:view'],
      sessionVersion: 1, instanceScopes: { 10: 'read-only' }, requestId: 'p1-3',
    };
    const live = vi.spyOn(actorContextService, 'loadActiveActor').mockResolvedValue(op10);
    vi.spyOn(boundMetrics, 'boundMetricSource').mockResolvedValue({ sourceId: 'hb-main', bindings: [], rules: [] } as any);
    vi.spyOn(eventsSync, 'configuredRules').mockResolvedValue([
      { key: key10, binding: { sourceId: 'hb-main', monitorId: 10, app: 'mysql', resourceKind: 'instance', resourceId: 10 } },
      { key: key20, binding: { sourceId: 'hb-main', monitorId: 20, app: 'mysql', resourceKind: 'instance', resourceId: 20 } },
    ] as any);

    const allHbRows = [
      { alert_id: 10, binding_key: key10, attempt_id: 'att-4', channel: 'webhook', observed_ms: 4000, outcome: 'accepted', http_status: 200, provider_code: null },
      { alert_id: 10, binding_key: key10, attempt_id: 'att-3', channel: 'webhook', observed_ms: 3000, outcome: 'unknown', http_status: null, provider_code: null },
      { alert_id: 10, binding_key: key10, attempt_id: 'att-2', channel: 'webhook', observed_ms: 2000, outcome: 'failed', http_status: 503, provider_code: 99 },
      { alert_id: 10, binding_key: key10, attempt_id: 'att-1', channel: 'webhook', observed_ms: 1000, outcome: 'accepted', http_status: 200, provider_code: null },
    ];
    const execute = vi.fn().mockImplementation(async (sql: string, params: any[]) => {
      if (sql.includes('FROM hertzbeat_delivery_receipts')) {
        // Must filter only authorized binding_key (key10) so unauthorized inst:20 never starves op10
        expect(sql).toContain('a.binding_key IN (?)');
        expect(params).toContainEqual(key10);
        expect(params).not.toContainEqual(key20);
        const lim = Number(params.at(-1));
        return [allHbRows.slice(0, lim)];
      }
      return [[]];
    });
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute } as any);

    const page1 = await notificationDatabaseService.getRecords({ limit: 2, offset: 0 }, op10) as any[];
    expect(page1.map(r => r.attempt_id)).toEqual(['att-4', 'att-3']);
    // Unknown delivery outcome must not masquerade as clean pending (error must be non-empty)
    expect(page1[1].status).toBe('pending');
    expect(page1[1].error).toContain('投递结果未知');

    const page2 = await notificationDatabaseService.getRecords({ limit: 2, offset: 2 }, op10) as any[];
    expect(page2.map(r => r.attempt_id)).toEqual(['att-2', 'att-1']);
    expect(page2[0].error).toContain('HTTP 503 (code 99)');
    expect(live).toHaveBeenCalled();
  });
});

it.skipIf(!process.env.NOTIFICATION_RECORDS_TEST_MYSQL_PORT)('migrated notification records preserve existing rows and accept all statuses through HTTP', async () => {
  if (process.env.NOTIFICATION_RECORDS_TEST_MYSQL_PASSWORD === undefined) throw new Error('NOTIFICATION_RECORDS_TEST_MYSQL_PASSWORD must be explicitly injected; explicit empty is reserved for isolated targets');
  authenticate();
  const options = { host: process.env.NOTIFICATION_RECORDS_TEST_MYSQL_HOST ?? '127.0.0.1',
    port: Number(process.env.NOTIFICATION_RECORDS_TEST_MYSQL_PORT), user: process.env.NOTIFICATION_RECORDS_TEST_MYSQL_USER ?? 'root',
    password: process.env.NOTIFICATION_RECORDS_TEST_MYSQL_PASSWORD! };
  const admin = mysql.createPool(options);
  const database = `max595_records_${process.pid}`;
  const priorMigrations = await mkdtemp(join(tmpdir(), 'slide-notification-records-migrations-'));
  let pool: ReturnType<typeof mysql.createPool> | undefined;
  let created = false;
  const app = appForRecords();
  try {
    await admin.query(`CREATE DATABASE ${database}`);
    created = true;
    pool = mysql.createPool({ ...options, database, connectionLimit: 10 });
    vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool);
    for (const migration of await loadMigrations()) {
      if (migration.id < '168_') await writeFile(join(priorMigrations, migration.id), migration.sql);
    }
    await new MigrationRunner(pool, priorMigrations).run();
    await pool.query(`INSERT INTO alerts (id, instance_id, alert_type, level, title, message)
      VALUES (1, 1, 'performance', 'warning', 'allowed', 'fixture'), (2, 2, 'performance', 'warning', 'excluded', 'fixture')`);
    const statuses = ['pending', 'sent', 'failed', 'suppressed'];
    for (const [i, status] of statuses.slice(0, 3).entries()) {
      await pool.execute('INSERT INTO notification_records (id, alert_id, channel_id, status) VALUES (?, 1, 3, ?)', [i + 1, status]);
    }
    await pool.query("INSERT INTO notification_records (id, alert_id, channel_id, status) VALUES (5, 2, 3, 'sent')");
    const runner = new MigrationRunner(pool);
    await runner.run();
    const migrated = await runner.inspect();
    await runner.run();
    expect(await runner.inspect()).toEqual(migrated);
    expect(await notificationDatabaseService.recordNotification({ alert_id: 1, channel_id: 3, status: 'suppressed' })).toEqual({ success: true });
    const [column] = await pool.query<mysql.RowDataPacket[]>(`SELECT COLUMN_DEFAULT, COLUMN_TYPE, COLLATION_NAME, IS_NULLABLE, COLUMN_COMMENT
      FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'notification_records' AND COLUMN_NAME = 'status'`);
    expect(column).toEqual([{ COLUMN_DEFAULT: 'pending', COLUMN_TYPE: "enum('pending','sent','failed','suppressed')",
      COLLATION_NAME: 'utf8mb4_unicode_ci', IS_NULLABLE: 'NO', COLUMN_COMMENT: '业务状态' }]);
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    for (const [i, status] of statuses.entries()) {
      const response = await fetch(`${address}/api/notification/records?status=${status}`, { headers });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject([{ id: status === 'suppressed' ? 6 : i + 1, status }]);
    }
    const empty = await fetch(`${address}/api/notification/records?status=sent&channel_id=99`, { headers });
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual([]);
    const invalid = await fetch(`${address}/api/notification/records?status=not-a-valid-status`, { headers });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toHaveProperty('error');
    const all = await fetch(`${address}/api/notification/records`, { headers });
    expect(all.status).toBe(200);
    expect(await all.json()).toHaveLength(4);

    // P1-3 & P1-2 real MySQL 8.4 verification: HertzBeat delivery receipt pagination, cross-resource isolation, unknown outcome, and entry-routes ID collision
    const key10 = Buffer.alloc(32, 0x10);
    const key20 = Buffer.alloc(32, 0x20);
    const fp = Buffer.alloc(32, 0xaa);
    const payloadHash = Buffer.alloc(32, 0xbb);
    vi.spyOn(boundMetrics, 'boundMetricSource').mockResolvedValue({ sourceId: 'hb-mysql84', bindings: [], rules: [] } as any);
    vi.spyOn(eventsSync, 'configuredRules').mockResolvedValue([
      { key: key10, ruleId: 10, metricId: 'mysql.threads.connected', metricLabel: 'Threads', metricGroup: 'threads', verifiedFromMs: 1,
        binding: { sourceId: 'hb-mysql84', monitorId: 510, app: 'mysql', resourceKind: 'instance', resourceId: 10 } },
      { key: key20, ruleId: 20, metricId: 'mysql.threads.connected', metricLabel: 'Threads', metricGroup: 'threads', verifiedFromMs: 1,
        binding: { sourceId: 'hb-mysql84', monitorId: 520, app: 'mysql', resourceKind: 'instance', resourceId: 20 } },
    ] as any);

    await pool.execute(
      `INSERT INTO hertzbeat_alert_occurrences
        (id, source_id, upstream_id, started_ms, fingerprint_hash, source_status, severity, rule_id, binding_key, checked_ms, seen_generation, verification_pending)
       VALUES
        (1, 'hb-mysql84', 1001, 1700000001000, ?, 'firing', 'critical', 20, ?, 1700000001000, 1, 0),
        (2, 'hb-mysql84', 1002, 1700000002000, ?, 'firing', 'warning', 10, ?, 1700000002000, 1, 0)`,
      [fp, key20, fp, key10],
    );
    // Insert 3 newer receipts for inst:20 and 2 older receipts for inst:10 (including outcome='unknown')
    const receipts = [
      { attempt: '00000000-0000-4000-8000-000000000025', upstream: 1001, started: 1700000001000, observed: 1700000500000, outcome: 'accepted', status: 200 },
      { attempt: '00000000-0000-4000-8000-000000000024', upstream: 1001, started: 1700000001000, observed: 1700000400000, outcome: 'accepted', status: 200 },
      { attempt: '00000000-0000-4000-8000-000000000023', upstream: 1001, started: 1700000001000, observed: 1700000300000, outcome: 'failed', status: 502 },
      { attempt: '00000000-0000-4000-8000-000000000012', upstream: 1002, started: 1700000002000, observed: 1700000200000, outcome: 'unknown', status: null },
      { attempt: '00000000-0000-4000-8000-000000000011', upstream: 1002, started: 1700000002000, observed: 1700000100000, outcome: 'accepted', status: 200 },
    ];
    for (const r of receipts) {
      await pool.execute(
        `INSERT INTO hertzbeat_delivery_receipts (source_id, attempt_id, channel, observed_ms, outcome, http_status, payload_hash)
         VALUES ('hb-mysql84', ?, 'webhook', ?, ?, ?, ?)`,
        [r.attempt, r.observed, r.outcome, r.status, payloadHash],
      );
      await pool.execute(
        `INSERT INTO hertzbeat_delivery_receipt_members (source_id, attempt_id, upstream_id, started_ms, fingerprint_hash)
         VALUES ('hb-mysql84', ?, ?, ?, ?)`,
        [r.attempt, r.upstream, r.started, fp],
      );
    }

    const op10: ActorContext = {
      userId: 610, username: 'op10', roles: [], permissions: ['notification:view', 'alert:view', 'chat:view', 'instance:view'],
      sessionVersion: 1, instanceScopes: { 10: 'read-only' }, requestId: 'mysql84-op10',
    };
    const op20: ActorContext = {
      userId: 620, username: 'op20', roles: [], permissions: ['notification:view', 'alert:view', 'chat:view', 'instance:view'],
      sessionVersion: 1, instanceScopes: { 20: 'read-only' }, requestId: 'mysql84-op20',
    };
    const superAdmin: ActorContext = {
      userId: 600, username: 'admin', roles: ['admin'], permissions: ['*'],
      sessionVersion: 1, instanceScopes: {}, requestId: 'mysql84-admin',
    };

    // Restricted op10 must NOT be starved by 3 newer inst:20 receipts
    vi.spyOn(actorContextService, 'loadActiveActor').mockResolvedValue(op10);
    const op10Rows = await notificationDatabaseService.getRecords({ limit: 2, offset: 0 }, op10) as any[];
    expect(op10Rows.map(r => r.attempt_id)).toEqual([
      '00000000-0000-4000-8000-000000000012',
      '00000000-0000-4000-8000-000000000011',
    ]);
    expect(op10Rows[0].status).toBe('pending');
    expect(op10Rows[0].error).toContain('投递结果未知');

    // Op20 pagination: offset=0 vs offset=2 returns disjoint pages
    vi.spyOn(actorContextService, 'loadActiveActor').mockResolvedValue(op20);
    const op20Page1 = await notificationDatabaseService.getRecords({ limit: 2, offset: 0 }, op20) as any[];
    const op20Page2 = await notificationDatabaseService.getRecords({ limit: 2, offset: 2 }, op20) as any[];
    expect(op20Page1.map(r => r.attempt_id)).toEqual([
      '00000000-0000-4000-8000-000000000025',
      '00000000-0000-4000-8000-000000000024',
    ]);
    expect(op20Page2.map(r => r.attempt_id)).toEqual([
      '00000000-0000-4000-8000-000000000023',
    ]);

    // P1-2 real MySQL 8.4 ID collision: legacy alert_events(id=1, inst=10) collides with hertzbeat_alert_occurrences(id=1, inst=20)
    await pool.execute(
      `INSERT INTO alert_events (id, event_id, title, status, severity, instance_id)
       VALUES (1, 'evt-legacy-1', 'legacy collision', 'open', 'warning', 10)`,
    );
    const entryCtx20 = {
      schemaVersion: 1 as const,
      resourceRefs: [{ type: 'instance' as const, id: 20, role: 'primary' as const }],
      from: '2026-10-30T00:00:00.000Z',
      to: '2026-10-30T01:00:00.000Z',
      sourceEventIds: [1],
      returnTo: '/instance-detail?id=20',
    };
    vi.spyOn(actorContextService, 'loadActiveActor').mockResolvedValue(superAdmin);
    await expect(checkEntryEvents(superAdmin, entryCtx20)).resolves.toBeUndefined();
    vi.spyOn(actorContextService, 'loadActiveActor').mockResolvedValue(op20);
    await expect(checkEntryEvents(op20, entryCtx20)).resolves.toBeUndefined();
    vi.spyOn(actorContextService, 'loadActiveActor').mockResolvedValue(op10);
    await expect(checkEntryEvents(op10, entryCtx20)).rejects.toMatchObject({ code: 'INVESTIGATION_INPUT_INVALID' });
  } finally {
    await app.close();
    await pool?.end();
    try { if (created) await admin.query(`DROP DATABASE ${database}`); }
    finally { await admin.end(); await rm(priorMigrations, { recursive: true, force: true }); }
  }
}, 120_000);
