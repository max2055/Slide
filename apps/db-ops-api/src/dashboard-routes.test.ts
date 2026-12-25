import { readFileSync } from 'node:fs';
import Fastify, { type FastifyRequest } from 'fastify';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActorAuthenticationError, type ActorContext } from './auth/actor-context.js';
import { getAccessibleInstanceIds, hasInstanceAccess } from './auth/require-instance-access.js';
import { hasPermission } from './auth/require-permission.js';
import { capacityInstanceIds } from './capacity-scope.js';
import { canReadResource } from './resources/resource-service.js';
import { createTestActor } from '../tests/helpers/index.js';

const mockSnapshots = vi.hoisted(() => ({ readDatabaseSnapshot: vi.fn() }));
const mockBoundMetrics = vi.hoisted(() => ({ openBoundMetrics: vi.fn() }));
vi.mock('./monitoring/hertzbeat/database-snapshots.js', async () => ({ ...(await vi.importActual<any>('./monitoring/hertzbeat/database-snapshots.js')), readDatabaseSnapshot: mockSnapshots.readDatabaseSnapshot }));
vi.mock('./monitoring/hertzbeat/bound-metrics.js', () => ({ openBoundMetrics: mockBoundMetrics.openBoundMetrics }));

const serverSource = readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
const apps: ReturnType<typeof Fastify>[] = [];
afterEach(async () => { vi.clearAllMocks(); await Promise.all(apps.splice(0).map(a => a.close())); });

function extractRoute(start: string) {
  const offset = serverSource.indexOf(start), end = serverSource.indexOf('\n  });', offset + start.length);
  if (offset < 0 || end < 0) throw new Error(`Missing route block: ${start}`);
  return serverSource.slice(offset, serverSource.indexOf('\n', end + 1));
}
const compiledRoutes = ts.transpileModule(
  [extractRoute("  fastify.get('/api/dashboard/capacity-trend'"), extractRoute("  fastify.get('/api/dashboard/ai-stats'")].join('\n').replace(/await import\(/g, 'await __dynamicImport('),
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText;

function registerDashboardRoutes(options: { actor: ActorContext; execute: ReturnType<typeof vi.fn>; connection?: { sourceId: string; origin: string; token: () => string } }) {
  const app = Fastify(); apps.push(app);
  const __dynamicImport = async (s: string) => s === './src/monitoring/hertzbeat/database-snapshots.js' ? import('./monitoring/hertzbeat/database-snapshots.js') : import('./monitoring/hertzbeat/bound-metrics.js');
  const bindings = {
    fastify: app, verifyToken: async (req: FastifyRequest) => { Object.assign(req, { user: options.actor }); },
    getAccessibleInstanceIds, hasInstanceAccess, capacityInstanceIds, ActorAuthenticationError, hasPermission, canReadResource, __dynamicImport,
    dbConnection: { getPool: () => ({ execute: options.execute }) },
    readHertzBeatConnection: () => options.connection,
    hertzBeatRuntime: { resolve: async () => options.connection ? { mode: 'legacy', ...options.connection } : null },
  };
  new Function(...Object.keys(bindings), compiledRoutes)(...Object.values(bindings));
  return app;
}

const fullAdmin = createTestActor({ userId: 1, username: 'admin', roles: ['admin'], permissions: ['*'], requestId: 'dash-test' });

describe('Dashboard API routes', () => {
  it('/api/dashboard/ai-stats counts formal investigations, handles empty state, and enforces ACLs & chat:view', async () => {
    const exec1 = vi.fn()
      .mockResolvedValueOnce([[{ id: 'inv-1', profile_id: 'ops', lifecycle: 'open', problem_status: 'in_progress', external_source: null, scope_revision: 0 }, { id: 'inv-2', profile_id: 'system', lifecycle: 'closed', problem_status: 'resolved', external_source: 'hertzbeat', scope_revision: 0 }]])
      .mockResolvedValueOnce([[{ investigation_id: 'inv-1', resource_type: 'instance', resource_id: 10 }]]);
    const r1 = await registerDashboardRoutes({ actor: fullAdmin, execute: exec1 }).inject('/api/dashboard/ai-stats');
    expect([r1.statusCode, typeof r1.json().last_updated]).toEqual([200, 'string']);
    expect(r1.json()).toMatchObject({ today_total: 2, legacy_analysis_today_total: 0, breakdown: { investigation_ops: 1, investigation_system: 1 }, investigations: { today_total: 2, by_profile: { ops: 1, system: 1 }, by_lifecycle: { open: 1, closed: 1 }, by_problem_status: { in_progress: 1, resolved: 1 } } });

    const rEmpty = await registerDashboardRoutes({ actor: fullAdmin, execute: vi.fn().mockResolvedValueOnce([[]]) }).inject('/api/dashboard/ai-stats');
    expect(rEmpty.json()).toMatchObject({ today_total: 0, legacy_analysis_today_total: 0, breakdown: {}, investigations: { today_total: 0, by_profile: {}, by_lifecycle: {}, by_problem_status: {} } });

    const scoped = createTestActor({ userId: 7, username: 'scoped', roles: [], permissions: ['ai:view', 'chat:view', 'instance:view'], instanceScopes: { 10: 'read-only' } });
    const execScoped = vi.fn()
      .mockResolvedValueOnce([[
        { id: 'inv-ok', profile_id: 'ops', lifecycle: 'open', problem_status: 'unconfirmed', external_source: null, scope_revision: 0 },
        { id: 'inv-denied-res', profile_id: 'ops', lifecycle: 'open', problem_status: 'unconfirmed', external_source: null, scope_revision: 0 },
        { id: 'inv-denied-scope', profile_id: 'ops', lifecycle: 'open', problem_status: 'unconfirmed', external_source: null, scope_revision: 1 },
        { id: 'inv-system', profile_id: 'system', lifecycle: 'open', problem_status: 'unconfirmed', external_source: null, scope_revision: 0 },
        { id: 'inv-hb', profile_id: 'ops', lifecycle: 'open', problem_status: 'unconfirmed', external_source: 'hertzbeat', scope_revision: 0 },
      ]])
      .mockResolvedValueOnce([[{ investigation_id: 'inv-ok', resource_type: 'instance', resource_id: 10 }, { investigation_id: 'inv-denied-res', resource_type: 'instance', resource_id: 11 }, { investigation_id: 'inv-denied-scope', resource_type: 'instance', resource_id: 10 }]])
      .mockResolvedValueOnce([[{ investigation_id: 'inv-denied-scope', resource_type: 'instance', resource_id: 12 }]]);
    expect((await registerDashboardRoutes({ actor: scoped, execute: execScoped }).inject('/api/dashboard/ai-stats')).json()).toMatchObject({ today_total: 1, breakdown: { investigation_ops: 1 }, investigations: { today_total: 1, by_profile: { ops: 1 } } });

    const execNoChat = vi.fn();
    const rNoChat = await registerDashboardRoutes({ actor: createTestActor({ userId: 9, roles: [], permissions: ['ai:view', 'servers:view'] }), execute: execNoChat }).inject('/api/dashboard/ai-stats');
    expect([rNoChat.statusCode, rNoChat.json().today_total, execNoChat.mock.calls.length]).toEqual([200, 0, 0]);
  });

  it('/api/dashboard/capacity-trend handles unconfigured HertzBeat, MySQL/Oracle aggregation, partial fallback, unbound errors, and scope validation', async () => {
    const hb = { sourceId: 'hb-main', origin: 'http://127.0.0.1:18080', token: () => 'tok' };
    const execUnc = vi.fn().mockResolvedValueOnce([[{ id: 1 }, { id: 2 }]]);
    const rUnc = await registerDashboardRoutes({ actor: fullAdmin, execute: execUnc }).inject('/api/dashboard/capacity-trend?hours=24');
    expect(rUnc.json()).toEqual({ source: 'hertzbeat', status: 'unavailable', available: false, reason: 'HERTZBEAT_NOT_CONFIGURED', current_total_gb: null, sampled_instance_count: 0, expected_instance_count: 2, trend: [] });
    expect(execUnc.mock.calls.map(([s]) => String(s)).join('\n')).not.toMatch(/capacity_history|data_size_gb/);

    const now = Date.now(), h1 = now - 2 * 3_600_000, h2 = now - 3_600_000;
    mockSnapshots.readDatabaseSnapshot.mockImplementation(async (id: number) => id === 1
      ? { app: 'mysql', observedAt: h2, rows: [{ 'size-bytes': 2 * 1024 ** 3 }], dimensions: [null], group: { id: 'database-size', label: '容量', columns: [{ id: 'size-bytes', label: '大小', unit: 'B', type: 'number', historyMetricId: 'hb.mysql.size' }] } }
      : { app: 'oracle', observedAt: h2, rows: [{ 'file-id': '1', 'tablespace-name': 'USERS', bytes: 1024 }, { 'file-id': '2', 'tablespace-name': 'DATA', bytes: 2048 }], dimensions: ['1', '2'], group: { id: 'tablespace', label: '表空间', columns: [{ id: 'file-id', label: '文件ID', unit: null, type: 'text' }, { id: 'tablespace-name', label: '表空间名', unit: null, type: 'text' }, { id: 'bytes', label: '字节数', unit: 'MB', type: 'number', historyMetricId: 'hb.oracle.bytes' }] } });
    mockBoundMetrics.openBoundMetrics.mockImplementation(async (ref: { id: number }) => ({
      binding: { historyFromMs: now - 7 * 86_400_000 }, reauthorize: async () => true,
      reader: { query: async () => ref.id === 1
        ? { operation: 'history', status: 'available', metricId: 'hb.mysql.size', series: [{ dimension: null, points: [{ time: h1, value: 1.5 * 1024 ** 3 }, { time: h2, value: 2 * 1024 ** 3 }] }] }
        : { operation: 'history', status: 'available', metricId: 'hb.oracle.bytes', series: [{ dimension: '1', points: [{ time: h1, value: 1024 }, { time: h2, value: 1024 }] }, { dimension: '2', points: [{ time: h1, value: 1024 }, { time: h2, value: 2048 }] }] } },
    }));
    const app = registerDashboardRoutes({ actor: fullAdmin, execute: vi.fn(), connection: hb });
    const agg = (await app.inject('/api/dashboard/capacity-trend?instance_ids=1,2&hours=24')).json();
    expect(agg).toMatchObject({ source: 'hertzbeat', status: 'available', available: true, sampled_instance_count: 2, expected_instance_count: 2 });
    expect([agg.current_total_gb, agg.trend.length, agg.trend[0].total_size_gb, agg.trend[1].total_size_gb, agg.trend[0].instance_count]).toEqual([5, 2, 3.5, 5, 2]);

    mockSnapshots.readDatabaseSnapshot.mockResolvedValueOnce({ app: 'postgresql', observedAt: now - 30_000, rows: [{ 'size-bytes': 1.25 * 1024 ** 3 }], dimensions: [null], group: { id: 'database-size', label: '容量', columns: [{ id: 'size-bytes', label: '大小', unit: 'B', type: 'number' }] } });
    const partial = (await app.inject('/api/dashboard/capacity-trend?instance_id=1&hours=24')).json();
    expect(partial).toMatchObject({ source: 'hertzbeat', status: 'partial', available: true, reason: 'HERTZBEAT_HISTORY_UNAVAILABLE', sampled_instance_count: 1, expected_instance_count: 1 });
    expect([partial.current_total_gb, partial.trend.length]).toEqual([1.25, 1]);

    mockSnapshots.readDatabaseSnapshot.mockRejectedValueOnce(new Error('SOURCE_NOT_BOUND'));
    expect((await app.inject('/api/dashboard/capacity-trend?instance_id=2&hours=24')).json()).toEqual({ source: 'hertzbeat', status: 'unavailable', available: false, reason: 'SOURCE_NOT_BOUND', current_total_gb: null, sampled_instance_count: 0, expected_instance_count: 1, trend: [] });

    const scopedApp = registerDashboardRoutes({ actor: createTestActor({ userId: 5, roles: [], permissions: ['instance:view'], instanceScopes: { 1: 'read-only' } }), execute: vi.fn(), connection: hb });
    for (const [q, status] of [['?instance_id=2', 403], ['?instance_ids=', 400], ['?instance_id=1&instance_ids=1', 400], ['?start_date=2026-05-10&end_date=2026-05-01', 400]] as const) {
      expect((await scopedApp.inject(`/api/dashboard/capacity-trend${q}`)).statusCode, q).toBe(status);
    }
  });
});
