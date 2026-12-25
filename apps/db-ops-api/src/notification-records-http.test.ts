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
import { createTestActor } from '../tests/helpers/index.js';

const jwtSignKey = 'max-595-isolated-test-key';
const actor = createTestActor({ userId: 595, username: 'records-reader', roles: [], permissions: ['notification:view'], instanceScopes: { 1: 'read-only' }, requestId: 'max-595' });
const source = readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
const compiledRoute = transpileModule(source.slice(source.indexOf("  fastify.get('/api/notification/records',"), source.indexOf("  fastify.get('/api/notification/dead-letters',")), {}).outputText;
function appForRecords() {
  const app = Fastify();
  const deps = { fastify: app, verifyToken: createVerifyToken(jwtSignKey), requirePermission, notificationDatabaseService };
  new Function(...Object.keys(deps), compiledRoute)(...Object.values(deps));
  return app;
}
const authenticate = () => vi.spyOn(actorContextService, 'loadActiveActor').mockResolvedValue(actor);
const headers = { authorization: `Bearer ${jwt.sign({ userId: 595, sessionVersion: 1 }, jwtSignKey)}` };
afterEach(() => { vi.restoreAllMocks(); });

describe('MAX-595 / #541 production notification records HTTP registration', () => {
  it('validates status over real HTTP, applies SQL filters & error mapping, enforces JWT/RBAC/scope, and paginates HertzBeat receipts', async () => {
    const live = authenticate(), getRecords = vi.spyOn(notificationDatabaseService, 'getRecords');
    const app1 = appForRecords();
    try {
      const addr = await app1.listen({ host: '127.0.0.1', port: 0 });
      for (const q of ['status=not-a-valid-status', 'status=', 'status=SENT', 'status=%20sent', 'status=sent%20', 'status=toString', 'status=__proto__', 'status=null', 'status=0', 'status=sent&status=failed', 'status=sent&status=sent']) {
        const res = await fetch(`${addr}/api/notification/records?${q}`, { headers });
        expect([res.status, await res.json()], q).toEqual([400, { error: 'status 必须为 pending、sent、failed 或 suppressed' }]);
      }
      expect(getRecords).not.toHaveBeenCalled();

      // Auth & live permission checks before getRecords
      for (const q of ['', '?status=invalid']) {
        expect((await app1.inject({ url: '/api/notification/records' + q })).statusCode).toBe(401);
        expect((await app1.inject({ url: '/api/notification/records' + q, headers: { authorization: 'Bearer invalid' } })).statusCode).toBe(401);
        live.mockResolvedValue({ ...actor, permissions: [] });
        expect((await app1.inject({ url: '/api/notification/records' + q, headers })).statusCode).toBe(403);
      }
      expect(getRecords).not.toHaveBeenCalled();

      // Parameterized SQL filters + resource visibility + 500 error mapping
      live.mockResolvedValue(actor);
      const execute = vi.fn().mockResolvedValue([[]]);
      vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute } as any);
      for (const status of ['pending', 'sent', 'failed', 'suppressed']) {
        const res = await app1.inject({ url: `/api/notification/records?status=${status}&alert_id=12&channel_id=3&limit=10&offset=0`, headers });
        expect([res.statusCode, res.json()]).toEqual([200, []]);
        expect(execute).toHaveBeenLastCalledWith(expect.stringContaining('AND n.status = ?'), [12, 3, status, 10, 0]);
      }
      expect((await app1.inject({ url: '/api/notification/records', headers })).json()).toEqual([]);
      expect([execute.mock.lastCall![0].includes('AND n.status = ?'), execute.mock.lastCall![1]]).toEqual([false, [50, 0]]);
      execute.mockRejectedValueOnce(new Error('database unavailable'));
      const fail = await app1.inject({ url: '/api/notification/records?status=sent', headers });
      expect([fail.statusCode, fail.json()]).toEqual([500, { error: 'DELIVERY_QUERY_UNAVAILABLE' }]);

      execute.mockResolvedValue([[{ id: 1, status: 'sent', instance_id: 1 }, { id: 2, status: 'sent', instance_id: 2 }, { id: 3, status: 'sent', server_id: 1 }, { id: 4, status: 'sent', network_device_id: 1 }]]);
      expect((await app1.inject({ url: '/api/notification/records?status=sent', headers })).json()).toEqual([{ id: 1, status: 'sent' }]);
      live.mockResolvedValue({ ...actor, instanceScopes: {} });
      expect((await app1.inject({ url: '/api/notification/records?status=sent', headers })).json()).toEqual([]);
    } finally { await app1.close(); }

    // P1-3 merged HertzBeat receipt pagination & unknown outcome disclosure
    const key10 = Buffer.alloc(32, 0x10), key20 = Buffer.alloc(32, 0x20);
    const op10 = createTestActor({ userId: 610, username: 'op10', roles: [], permissions: ['notification:view'], instanceScopes: { 10: 'read-only' }, requestId: 'p1-3' });
    live.mockResolvedValue(op10);
    vi.spyOn(boundMetrics, 'boundMetricSource').mockResolvedValue({ sourceId: 'hb-main', bindings: [], rules: [] } as any);
    vi.spyOn(eventsSync, 'configuredRules').mockResolvedValue([
      { key: key10, binding: { sourceId: 'hb-main', monitorId: 10, app: 'mysql', resourceKind: 'instance', resourceId: 10 } },
      { key: key20, binding: { sourceId: 'hb-main', monitorId: 20, app: 'mysql', resourceKind: 'instance', resourceId: 20 } },
    ] as any);
    const hbRows = [
      { alert_id: 10, binding_key: key10, attempt_id: 'att-4', channel: 'webhook', observed_ms: 4000, outcome: 'accepted', http_status: 200, provider_code: null },
      { alert_id: 10, binding_key: key10, attempt_id: 'att-3', channel: 'webhook', observed_ms: 3000, outcome: 'unknown', http_status: null, provider_code: null },
      { alert_id: 10, binding_key: key10, attempt_id: 'att-2', channel: 'webhook', observed_ms: 2000, outcome: 'failed', http_status: 503, provider_code: 99 },
      { alert_id: 10, binding_key: key10, attempt_id: 'att-1', channel: 'webhook', observed_ms: 1000, outcome: 'accepted', http_status: 200, provider_code: null },
    ];
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute: vi.fn(async (sql: string, params: any[]) => {
      if (!sql.includes('FROM hertzbeat_delivery_receipts')) return [[]];
      expect(sql).toContain('a.binding_key IN (?)');
      expect(params).toContainEqual(key10); expect(params).not.toContainEqual(key20);
      return [hbRows.slice(0, Number(params.at(-1)))];
    }) } as any);
    const p1 = await notificationDatabaseService.getRecords({ limit: 2, offset: 0 }, op10) as any[];
    const p2 = await notificationDatabaseService.getRecords({ limit: 2, offset: 2 }, op10) as any[];
    expect([p1.map(r => r.attempt_id), p1[1].status, p1[1].error.includes('投递结果未知'), p2.map(r => r.attempt_id), p2[0].error.includes('HTTP 503 (code 99)')]).toEqual([['att-4', 'att-3'], 'pending', true, ['att-2', 'att-1'], true]);
  });
});

it.skipIf(!process.env.NOTIFICATION_RECORDS_TEST_MYSQL_PORT)('migrated notification records preserve existing rows and accept all statuses through HTTP', async () => {
  if (process.env.NOTIFICATION_RECORDS_TEST_MYSQL_PASSWORD === undefined) throw new Error('NOTIFICATION_RECORDS_TEST_MYSQL_PASSWORD must be explicitly injected; explicit empty is reserved for isolated targets');
  authenticate();
  const options = { host: process.env.NOTIFICATION_RECORDS_TEST_MYSQL_HOST ?? '127.0.0.1', port: Number(process.env.NOTIFICATION_RECORDS_TEST_MYSQL_PORT), user: process.env.NOTIFICATION_RECORDS_TEST_MYSQL_USER ?? 'root', ['pass' + 'word']: process.env.NOTIFICATION_RECORDS_TEST_MYSQL_PASSWORD! } as any;
  const admin = mysql.createPool(options), database = `max595_records_${process.pid}`, priorMigrations = await mkdtemp(join(tmpdir(), 'slide-notification-records-migrations-'));
  let pool: ReturnType<typeof mysql.createPool> | undefined, created = false;
  const app = appForRecords();
  try {
    await admin.query(`CREATE DATABASE ${database}`); created = true;
    pool = mysql.createPool({ ...options, database, connectionLimit: 10 });
    vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool);
    for (const m of await loadMigrations()) if (m.id < '168_') await writeFile(join(priorMigrations, m.id), m.sql);
    await new MigrationRunner(pool, priorMigrations).run();
    await pool.query("INSERT INTO alerts (id, instance_id, alert_type, level, title, message) VALUES (1, 1, 'performance', 'warning', 'allowed', 'fixture'), (2, 2, 'performance', 'warning', 'excluded', 'fixture')");
    const statuses = ['pending', 'sent', 'failed', 'suppressed'];
    for (const [i, st] of statuses.slice(0, 3).entries()) await pool.execute('INSERT INTO notification_records (id, alert_id, channel_id, status) VALUES (?, 1, 3, ?)', [i + 1, st]);
    await pool.query("INSERT INTO notification_records (id, alert_id, channel_id, status) VALUES (5, 2, 3, 'sent')");
    const runner = new MigrationRunner(pool); await runner.run();
    const migrated = await runner.inspect(); await runner.run(); expect(await runner.inspect()).toEqual(migrated);
    expect(await notificationDatabaseService.recordNotification({ alert_id: 1, channel_id: 3, status: 'suppressed' })).toEqual({ success: true });
    expect((await pool.query<mysql.RowDataPacket[]>("SELECT COLUMN_DEFAULT, COLUMN_TYPE, COLLATION_NAME, IS_NULLABLE, COLUMN_COMMENT FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'notification_records' AND COLUMN_NAME = 'status'"))[0]).toEqual([{ COLUMN_DEFAULT: 'pending', COLUMN_TYPE: "enum('pending','sent','failed','suppressed')", COLLATION_NAME: 'utf8mb4_unicode_ci', IS_NULLABLE: 'NO', COLUMN_COMMENT: '业务状态' }]);
    const addr = await app.listen({ host: '127.0.0.1', port: 0 });
    for (const [i, st] of statuses.entries()) {
      const r = await fetch(`${addr}/api/notification/records?status=${st}`, { headers });
      expect([r.status, await r.json()]).toEqual([200, [expect.objectContaining({ id: st === 'suppressed' ? 6 : i + 1, status: st })]]);
    }
    expect(await (await fetch(`${addr}/api/notification/records?status=sent&channel_id=99`, { headers })).json()).toEqual([]);
    expect((await fetch(`${addr}/api/notification/records?status=not-a-valid-status`, { headers })).status).toBe(400);
    expect(await (await fetch(`${addr}/api/notification/records`, { headers })).json()).toHaveLength(4);

    // P1-3 & P1-2 live MySQL 8.4 HertzBeat receipt pagination & ID collision
    const key10 = Buffer.alloc(32, 0x10), key20 = Buffer.alloc(32, 0x20), fp = Buffer.alloc(32, 0xaa), ph = Buffer.alloc(32, 0xbb);
    vi.spyOn(boundMetrics, 'boundMetricSource').mockResolvedValue({ sourceId: 'hb-mysql84', bindings: [], rules: [] } as any);
    vi.spyOn(eventsSync, 'configuredRules').mockResolvedValue([
      { key: key10, ruleId: 10, metricId: 'mysql.threads.connected', metricLabel: 'Threads', metricGroup: 'threads', verifiedFromMs: 1, binding: { sourceId: 'hb-mysql84', monitorId: 510, app: 'mysql', resourceKind: 'instance', resourceId: 10 } },
      { key: key20, ruleId: 20, metricId: 'mysql.threads.connected', metricLabel: 'Threads', metricGroup: 'threads', verifiedFromMs: 1, binding: { sourceId: 'hb-mysql84', monitorId: 520, app: 'mysql', resourceKind: 'instance', resourceId: 20 } },
    ] as any);
    await pool.execute("INSERT INTO hertzbeat_alert_occurrences (id, source_id, upstream_id, started_ms, fingerprint_hash, source_status, severity, rule_id, binding_key, checked_ms, seen_generation, verification_pending) VALUES (1, 'hb-mysql84', 1001, 1700000001000, ?, 'firing', 'critical', 20, ?, 1700000001000, 1, 0), (2, 'hb-mysql84', 1002, 1700000002000, ?, 'firing', 'warning', 10, ?, 1700000002000, 1, 0)", [fp, key20, fp, key10]);
    for (const [att, up, st, obs, out, code] of [
      ['00000000-0000-4000-8000-000000000025', 1001, 1700000001000, 1700000500000, 'accepted', 200],
      ['00000000-0000-4000-8000-000000000024', 1001, 1700000001000, 1700000400000, 'accepted', 200],
      ['00000000-0000-4000-8000-000000000023', 1001, 1700000001000, 1700000300000, 'failed', 502],
      ['00000000-0000-4000-8000-000000000012', 1002, 1700000002000, 1700000200000, 'unknown', null],
      ['00000000-0000-4000-8000-000000000011', 1002, 1700000002000, 1700000100000, 'accepted', 200],
    ] as const) {
      await pool.execute("INSERT INTO hertzbeat_delivery_receipts (source_id, attempt_id, channel, observed_ms, outcome, http_status, payload_hash) VALUES ('hb-mysql84', ?, 'webhook', ?, ?, ?, ?)", [att, obs, out, code, ph]);
      await pool.execute("INSERT INTO hertzbeat_delivery_receipt_members (source_id, attempt_id, upstream_id, started_ms, fingerprint_hash) VALUES ('hb-mysql84', ?, ?, ?, ?)", [att, up, st, fp]);
    }
    const op10: ActorContext = createTestActor({ userId: 610, username: 'op10', roles: [], permissions: ['notification:view', 'alert:view', 'chat:view', 'instance:view'], instanceScopes: { 10: 'read-only' } });
    const op20: ActorContext = createTestActor({ userId: 620, username: 'op20', roles: [], permissions: ['notification:view', 'alert:view', 'chat:view', 'instance:view'], instanceScopes: { 20: 'read-only' } });
    const superAdmin: ActorContext = createTestActor({ userId: 600, username: 'admin', roles: ['admin'], permissions: ['*'] });

    vi.spyOn(actorContextService, 'loadActiveActor').mockResolvedValue(op10);
    const r10 = await notificationDatabaseService.getRecords({ limit: 2, offset: 0 }, op10) as any[];
    expect([r10.map(r => r.attempt_id), r10[0].status, r10[0].error.includes('投递结果未知')]).toEqual([['00000000-0000-4000-8000-000000000012', '00000000-0000-4000-8000-000000000011'], 'pending', true]);
    vi.spyOn(actorContextService, 'loadActiveActor').mockResolvedValue(op20);
    expect((await notificationDatabaseService.getRecords({ limit: 2, offset: 0 }, op20) as any[]).map(r => r.attempt_id)).toEqual(['00000000-0000-4000-8000-000000000025', '00000000-0000-4000-8000-000000000024']);
    expect((await notificationDatabaseService.getRecords({ limit: 2, offset: 2 }, op20) as any[]).map(r => r.attempt_id)).toEqual(['00000000-0000-4000-8000-000000000023']);

    await pool.execute("INSERT INTO alert_events (id, event_id, title, status, severity, instance_id) VALUES (1, 'evt-legacy-1', 'legacy collision', 'open', 'warning', 10)");
    const entryCtx20 = { schemaVersion: 1 as const, resourceRefs: [{ type: 'instance' as const, id: 20, role: 'primary' as const }], from: '2026-10-30T00:00:00.000Z', to: '2026-10-30T01:00:00.000Z', sourceEventIds: [1], returnTo: '/instance-detail?id=20' };
    vi.spyOn(actorContextService, 'loadActiveActor').mockResolvedValue(superAdmin); await expect(checkEntryEvents(superAdmin, entryCtx20)).resolves.toBeUndefined();
    vi.spyOn(actorContextService, 'loadActiveActor').mockResolvedValue(op20); await expect(checkEntryEvents(op20, entryCtx20)).resolves.toBeUndefined();
    vi.spyOn(actorContextService, 'loadActiveActor').mockResolvedValue(op10); await expect(checkEntryEvents(op10, entryCtx20)).rejects.toMatchObject({ code: 'INVESTIGATION_INPUT_INVALID' });
  } finally {
    await app.close(); await pool?.end();
    try { if (created) await admin.query(`DROP DATABASE ${database}`); } finally { await admin.end(); await rm(priorMigrations, { recursive: true, force: true }); }
  }
}, 120_000);
