import { readFileSync } from 'node:fs';
import Fastify, { type FastifyRequest } from 'fastify';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActorAuthenticationError, type ActorContext } from './auth/actor-context.js';
import { getAccessibleInstanceIds, hasInstanceAccess } from './auth/require-instance-access.js';
import { hasPermission } from './auth/require-permission.js';
import { analysisAccessSql } from './analysis/analysis-access.js';
import { capacityInstanceIds } from './capacity-scope.js';
import { canReadResource } from './resources/resource-service.js';

const mockSnapshots = vi.hoisted(() => ({
  readDatabaseSnapshot: vi.fn(),
}));
const mockBoundMetrics = vi.hoisted(() => ({
  openBoundMetrics: vi.fn(),
}));

vi.mock('./monitoring/hertzbeat/database-snapshots.js', async () => {
  const actual = await vi.importActual<typeof import('./monitoring/hertzbeat/database-snapshots.js')>('./monitoring/hertzbeat/database-snapshots.js');
  return {
    ...actual,
    readDatabaseSnapshot: mockSnapshots.readDatabaseSnapshot,
  };
});

vi.mock('./monitoring/hertzbeat/bound-metrics.js', () => ({
  openBoundMetrics: mockBoundMetrics.openBoundMetrics,
}));

const serverSource = readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
const apps: ReturnType<typeof Fastify>[] = [];

afterEach(async () => {
  vi.clearAllMocks();
  await Promise.all(apps.splice(0).map(app => app.close()));
});

function extractRoute(start: string): string {
  const offset = serverSource.indexOf(start);
  const end = serverSource.indexOf('\n  });', offset + start.length);
  if (offset < 0 || end < 0) throw new Error(`Missing route block: ${start}`);
  return serverSource.slice(offset, serverSource.indexOf('\n', end + 1));
}

function registerDashboardRoutes(options: {
  actor: ActorContext;
  execute: ReturnType<typeof vi.fn>;
  connection?: { sourceId: string; origin: string; token: () => string };
}) {
  const app = Fastify();
  apps.push(app);
  const verifyToken = async (request: FastifyRequest) => {
    Object.assign(request, { user: options.actor });
  };
  const blocks = [
    extractRoute("  fastify.get('/api/dashboard/capacity-trend'"),
    extractRoute("  fastify.get('/api/dashboard/ai-stats'"),
  ].join('\n').replace(/await import\(/g, 'await __dynamicImport(');

  const { outputText } = ts.transpileModule(blocks, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  });

  const __dynamicImport = async (specifier: string) => {
    if (specifier === './src/monitoring/hertzbeat/database-snapshots.js') {
      return import('./monitoring/hertzbeat/database-snapshots.js');
    }
    if (specifier === './src/monitoring/hertzbeat/bound-metrics.js') {
      return import('./monitoring/hertzbeat/bound-metrics.js');
    }
    throw new Error(`Unexpected dynamic import: ${specifier}`);
  };

  const bindings = {
    fastify: app,
    verifyToken,
    getAccessibleInstanceIds,
    hasInstanceAccess,
    capacityInstanceIds,
    dbConnection: { getPool: () => ({ execute: options.execute }) },
    readHertzBeatConnection: () => options.connection,
    hertzBeatRuntime: { resolve: async () => options.connection ? { mode: 'legacy', ...options.connection } : null },
    ActorAuthenticationError,
    analysisAccessSql,
    hasPermission,
    canReadResource,
    __dynamicImport,
  };

  new Function(...Object.keys(bindings), outputText)(...Object.values(bindings));
  return app;
}

const fullAdmin: ActorContext = {
  userId: 1,
  username: 'admin',
  roles: ['admin'],
  permissions: ['*'],
  sessionVersion: 1,
  instanceScopes: {},
  requestId: 'dash-test',
};

describe('Dashboard API routes (/api/dashboard/ai-stats)', () => {
  it('counts formal investigations alongside read-only ai_analysis and preserves backward-compatible shape', async () => {
    const execute = vi.fn()
      // 1. ai_analysis
      .mockResolvedValueOnce([[
        { cnt: 2, analysis_type: 'fault_diagnosis' },
        { cnt: 2, analysis_type: null },
      ]])
      // 2. investigations candidates
      .mockResolvedValueOnce([[
        { id: 'inv-1', profile_id: 'ops', lifecycle: 'open', problem_status: 'in_progress', external_source: null, scope_revision: 0 },
        { id: 'inv-2', profile_id: 'system', lifecycle: 'closed', problem_status: 'resolved', external_source: 'hertzbeat', scope_revision: 0 },
      ]])
      // 3. investigation_resources
      .mockResolvedValueOnce([[
        { investigation_id: 'inv-1', resource_type: 'instance', resource_id: 10 },
      ]]);

    const app = registerDashboardRoutes({ actor: fullAdmin, execute });
    const res = await app.inject('/api/dashboard/ai-stats');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({
      today_total: 4,
      legacy_analysis_today_total: 2,
      breakdown: {
        fault_diagnosis: 2,
        investigation_ops: 1,
        investigation_system: 1,
      },
      investigations: {
        today_total: 2,
        by_profile: { ops: 1, system: 1 },
        by_lifecycle: { open: 1, closed: 1 },
        by_problem_status: { in_progress: 1, resolved: 1 },
      },
    });
    expect(body.last_updated).toEqual(expect.any(String));
    // Must exclude legacy bridge rows so bridged analyses are never double-counted
    expect(execute.mock.calls[1][0]).toContain('investigation_legacy_analysis_links');
  });

  it('keeps legacy-only breakdown clean when no formal investigations exist today', async () => {
    const execute = vi.fn()
      .mockResolvedValueOnce([[
        { cnt: 3, analysis_type: 'fault_diagnosis' },
        { cnt: 3, analysis_type: null },
      ]])
      .mockResolvedValueOnce([[]]);

    const app = registerDashboardRoutes({ actor: fullAdmin, execute });
    const res = await app.inject('/api/dashboard/ai-stats');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      today_total: 3,
      legacy_analysis_today_total: 3,
      breakdown: { fault_diagnosis: 3 },
      investigations: { today_total: 0, by_profile: {}, by_lifecycle: {}, by_problem_status: {} },
    });
  });

  it('enforces chat:view, config:view, alert:view, and resource/scope ACLs on formal investigations', async () => {
    const scopedActor: ActorContext = {
      userId: 7,
      username: 'scoped',
      roles: [],
      permissions: ['ai:view', 'chat:view', 'instance:view'],
      sessionVersion: 1,
      instanceScopes: { 10: 'read-only' },
      requestId: 'dash-scoped',
    };

    const execute = vi.fn()
      // 1. ai_analysis
      .mockResolvedValueOnce([[{ cnt: 0, analysis_type: null }]])
      // 2. investigations candidates:
      //    inv-ok: allowed instance 10
      //    inv-denied-res: forbidden instance 11
      //    inv-denied-scope: allowed instance 10, but historical scope_revision includes forbidden instance 12
      //    inv-system: denied (no config:view)
      //    inv-hb: denied (no alert:view)
      .mockResolvedValueOnce([[
        { id: 'inv-ok', profile_id: 'ops', lifecycle: 'open', problem_status: 'unconfirmed', external_source: null, scope_revision: 0 },
        { id: 'inv-denied-res', profile_id: 'ops', lifecycle: 'open', problem_status: 'unconfirmed', external_source: null, scope_revision: 0 },
        { id: 'inv-denied-scope', profile_id: 'ops', lifecycle: 'open', problem_status: 'unconfirmed', external_source: null, scope_revision: 1 },
        { id: 'inv-system', profile_id: 'system', lifecycle: 'open', problem_status: 'unconfirmed', external_source: null, scope_revision: 0 },
        { id: 'inv-hb', profile_id: 'ops', lifecycle: 'open', problem_status: 'unconfirmed', external_source: 'hertzbeat', scope_revision: 0 },
      ]])
      // 3. investigation_resources
      .mockResolvedValueOnce([[
        { investigation_id: 'inv-ok', resource_type: 'instance', resource_id: 10 },
        { investigation_id: 'inv-denied-res', resource_type: 'instance', resource_id: 11 },
        { investigation_id: 'inv-denied-scope', resource_type: 'instance', resource_id: 10 },
      ]])
      // 4. investigation_scope_resources
      .mockResolvedValueOnce([[
        { investigation_id: 'inv-denied-scope', resource_type: 'instance', resource_id: 12 },
      ]]);

    const app = registerDashboardRoutes({ actor: scopedActor, execute });
    const res = await app.inject('/api/dashboard/ai-stats');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      today_total: 1,
      breakdown: { investigation_ops: 1 },
      investigations: { today_total: 1, by_profile: { ops: 1 } },
    });
  });

  it('skips formal investigations entirely when actor lacks chat:view', async () => {
    const noChatActor: ActorContext = {
      userId: 9, username: 'viewer', roles: [], permissions: ['ai:view', 'servers:view'],
      sessionVersion: 1, instanceScopes: {}, requestId: 'no-chat',
    };
    const execute = vi.fn().mockResolvedValueOnce([[{ cnt: 1, analysis_type: 'fault_diagnosis' }, { cnt: 1, analysis_type: null }]]);
    const app = registerDashboardRoutes({ actor: noChatActor, execute });
    const res = await app.inject('/api/dashboard/ai-stats');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ today_total: 1, breakdown: { fault_diagnosis: 1 }, investigations: { today_total: 0 } });
    expect(execute).toHaveBeenCalledTimes(1);
  });
});

describe('Dashboard API routes (/api/dashboard/capacity-trend)', () => {
  const hbConnection = { sourceId: 'hb-main', origin: 'http://127.0.0.1:18080', token: () => 'tok' };

  it('returns truthful unavailable state without faking 0 GB or querying capacity_history when HertzBeat is unconfigured', async () => {
    const execute = vi.fn().mockResolvedValueOnce([[{ id: 1 }, { id: 2 }]]);
    const app = registerDashboardRoutes({ actor: fullAdmin, execute, connection: undefined });
    const res = await app.inject('/api/dashboard/capacity-trend?hours=24');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      source: 'hertzbeat',
      status: 'unavailable',
      available: false,
      reason: 'HERTZBEAT_NOT_CONFIGURED',
      current_total_gb: null,
      sampled_instance_count: 0,
      expected_instance_count: 2,
      trend: [],
    });
    const allSql = execute.mock.calls.map(([sql]) => String(sql)).join('\n');
    expect(allSql).not.toContain('capacity_history');
    expect(allSql).not.toContain('data_size_gb');
  });

  it('aggregates HertzBeat live snapshots and historical capacity series across MySQL and Oracle instances', async () => {
    const now = Date.now();
    const hour1 = now - 2 * 3_600_000;
    const hour2 = now - 3_600_000;
    const execute = vi.fn();

    mockSnapshots.readDatabaseSnapshot.mockImplementation(async (id: number) => {
      if (id === 1) {
        return {
          app: 'mysql',
          observedAt: hour2,
          rows: [{ 'size-bytes': 2 * 1024 ** 3 }],
          dimensions: [null],
          group: {
            id: 'database-size', label: '容量',
            columns: [{ id: 'size-bytes', label: '大小', unit: 'B', type: 'number', historyMetricId: 'hb.mysql.size' }],
          },
        };
      }
      return {
        app: 'oracle',
        observedAt: hour2,
        rows: [
          { 'file-id': '1', 'tablespace-name': 'USERS', bytes: 1024 },
          { 'file-id': '2', 'tablespace-name': 'DATA', bytes: 2048 },
        ],
        dimensions: ['1', '2'],
        group: {
          id: 'tablespace', label: '表空间',
          columns: [
            { id: 'file-id', label: '文件ID', unit: null, type: 'text' },
            { id: 'tablespace-name', label: '表空间名', unit: null, type: 'text' },
            { id: 'bytes', label: '字节数', unit: 'MB', type: 'number', historyMetricId: 'hb.oracle.bytes' },
          ],
        },
      };
    });

    mockBoundMetrics.openBoundMetrics.mockImplementation(async (ref: { id: number }) => ({
      binding: { historyFromMs: now - 7 * 24 * 3_600_000 },
      reauthorize: async () => true,
      reader: {
        query: async () => ref.id === 1
          ? {
            operation: 'history', status: 'available', metricId: 'hb.mysql.size',
            series: [{ dimension: null, points: [{ time: hour1, value: 1.5 * 1024 ** 3 }, { time: hour2, value: 2 * 1024 ** 3 }] }],
          }
          : {
            operation: 'history', status: 'available', metricId: 'hb.oracle.bytes',
            series: [
              { dimension: '1', points: [{ time: hour1, value: 1024 }, { time: hour2, value: 1024 }] },
              { dimension: '2', points: [{ time: hour1, value: 1024 }, { time: hour2, value: 2048 }] },
            ],
          },
      },
    }));

    const app = registerDashboardRoutes({ actor: fullAdmin, execute, connection: hbConnection });
    const res = await app.inject('/api/dashboard/capacity-trend?instance_ids=1,2&hours=24');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.source).toBe('hertzbeat');
    expect(body.status).toBe('available');
    expect(body.available).toBe(true);
    expect(body.current_total_gb).toBeCloseTo(5, 6);
    expect(body.sampled_instance_count).toBe(2);
    expect(body.expected_instance_count).toBe(2);
    expect(body.trend).toHaveLength(2);
    expect(body.trend[0].total_size_gb).toBeCloseTo(3.5, 6);
    expect(body.trend[0].instance_count).toBe(2);
    expect(body.trend[1].total_size_gb).toBeCloseTo(5, 6);
    expect(body.trend[1].instance_count).toBe(2);
  });

  it('falls back to live HertzBeat snapshot with partial status when history is unavailable, and returns unavailable on SOURCE_NOT_BOUND', async () => {
    const now = Date.now();
    const execute = vi.fn();

    mockSnapshots.readDatabaseSnapshot.mockResolvedValueOnce({
      app: 'postgresql',
      observedAt: now - 30_000,
      rows: [{ 'size-bytes': 1.25 * 1024 ** 3 }],
      dimensions: [null],
      group: {
        id: 'database-size', label: '容量',
        columns: [{ id: 'size-bytes', label: '大小', unit: 'B', type: 'number' }],
      },
    });

    const app = registerDashboardRoutes({ actor: fullAdmin, execute, connection: hbConnection });
    const partial = await app.inject('/api/dashboard/capacity-trend?instance_id=1&hours=24');
    expect(partial.statusCode).toBe(200);
    expect(partial.json()).toMatchObject({
      source: 'hertzbeat',
      status: 'partial',
      available: true,
      reason: 'HERTZBEAT_HISTORY_UNAVAILABLE',
      sampled_instance_count: 1,
      expected_instance_count: 1,
    });
    expect(partial.json().current_total_gb).toBeCloseTo(1.25, 6);
    expect(partial.json().trend).toHaveLength(1);

    mockSnapshots.readDatabaseSnapshot.mockRejectedValueOnce(new Error('SOURCE_NOT_BOUND'));
    const unbound = await app.inject('/api/dashboard/capacity-trend?instance_id=2&hours=24');
    expect(unbound.statusCode).toBe(200);
    expect(unbound.json()).toEqual({
      source: 'hertzbeat',
      status: 'unavailable',
      available: false,
      reason: 'SOURCE_NOT_BOUND',
      current_total_gb: null,
      sampled_instance_count: 0,
      expected_instance_count: 1,
      trend: [],
    });
  });

  it('enforces scope validation and instance authorization', async () => {
    const scopedActor: ActorContext = {
      userId: 5, username: 'reader', roles: [], permissions: ['instance:view'],
      sessionVersion: 1, instanceScopes: { 1: 'read-only' }, requestId: 'cap-scope',
    };
    const app = registerDashboardRoutes({ actor: scopedActor, execute: vi.fn(), connection: hbConnection });
    expect((await app.inject('/api/dashboard/capacity-trend?instance_id=2')).statusCode).toBe(403);
    expect((await app.inject('/api/dashboard/capacity-trend?instance_ids=')).statusCode).toBe(400);
    expect((await app.inject('/api/dashboard/capacity-trend?instance_id=1&instance_ids=1')).statusCode).toBe(400);
    expect((await app.inject('/api/dashboard/capacity-trend?start_date=2026-05-10&end_date=2026-05-01')).statusCode).toBe(400);
  });
});
