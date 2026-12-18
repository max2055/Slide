import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'mysql2/promise';
import type { ActorContext } from '../../auth/actor-context.js';
import type { HertzBeatBinding } from './bindings.js';
import { registerHertzBeatMetricRoutes } from './routes.js';
import type { HertzBeatEventOptions } from './events-sync.js';
import { registerHertzBeatMonitoringSummary } from './monitoring-summary.js';

const sourceId = 'verified-fixture';
const viewerOrigin = 'https://viewer.test';
const readOrigin = 'http://reader.test';
const token = 'fixture';
const resourceId = 10;
const time = Date.UTC(2026, 11, 8, 10, 30);
const monitorRevision = '2026-12-08T10:29:00.123456';
const verifiedFromMs = time - 60_000;
const headers = { authorization: 'Bearer test-session' };
const paths = {
  instance: '/api/resources/instance/10/hertzbeat/metrics',
  server: '/api/resources/server/10/hertzbeat/metrics',
  'network-device': '/api/resources/network-device/10/hertzbeat/metrics',
};

const bindings: HertzBeatBinding[] = [
  {
    sourceId, monitorRevision, verifiedFromMs, resourceKind: 'instance', resourceId, app: 'postgresql',
    resourceHost: 'postgres.test', resourcePort: 5432,
    monitorId: 150, monitorHost: 'postgres.internal', monitorPort: 5432, monitorInstance: 'postgres.internal:5432',
    historyFromMs: time - 30 * 60 * 1000,
  },
  {
    sourceId, monitorRevision, verifiedFromMs, resourceKind: 'server', resourceId, app: 'linux',
    resourceHost: 'kylin.test', resourcePort: 22,
    monitorId: 151, monitorHost: 'kylin.internal', monitorPort: 22, monitorInstance: 'kylin.internal:22',
  },
  {
    sourceId, monitorRevision, verifiedFromMs, resourceKind: 'network-device', resourceId, app: 'huawei_switch',
    resourceHost: 'huawei.test', resourcePort: 161,
    monitorId: 152, monitorHost: 'huawei.internal', monitorPort: 161, monitorInstance: 'huawei.internal:161',
  },
];
const appFixtures: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(appFixtures.splice(0).map(app => app.close()));
  vi.unstubAllEnvs();
});

function detail(binding: HertzBeatBinding) {
  return {
    monitor: {
      id: binding.monitorId, app: binding.app, instance: binding.monitorInstance, gmtUpdate: binding.monitorRevision,
      type: 0, scrape: 'static', status: 1, scheduleType: 'interval', intervals: 30,
    },
    params: [
      { field: 'host', paramValue: binding.monitorHost }, { field: 'port', paramValue: String(binding.monitorPort) },
      { field: 'excluded', paramValue: 'do-not-reflect' },
    ],
  };
}

const latest = { operation: 'latest', metricId: 'postgresql.connections.total' };
function latestData() {
  return {
    id: 150, app: 'postgresql', metrics: 'connection', time,
    fields: [{ name: 'active', type: 0, label: false }, { name: 'excluded', type: 1, label: false }],
    valueRows: [{ values: [{ origin: '3' }, { origin: 'do-not-reflect' }] }],
  };
}

function fixture(sourceOverride = sourceId, eventOptions?: HertzBeatEventOptions) {
  const app = Fastify();
  appFixtures.push(app);
  const grant = { valid: true, available: true, scoped: true, permissions: ['instance:view', 'servers:view', 'network_devices:view'] };
  const connection = { sourceId: sourceOverride, viewerOrigin, origin: readOrigin, token: () => token };
  const catalogRevision = 'a'.repeat(64);
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, options) => {
    const { operation, args } = JSON.parse(String(options?.body));
    const binding = bindings.find(binding => binding.monitorId === args?.monitorId) ?? bindings[0];
    const column = (name: string) => ({
      name, label: name, type: 0, dimension: false, unit: null, history: binding.historyFromMs !== undefined,
    });
    const group = (name: string, field: string) => ({ name, label: name, columns: [column(field)] });
    const connection = group('connection', 'active');
    const display = (data: unknown) => ({ catalogRevision, monitor: detail(binding).monitor, data });
    const groups = {
      postgresql: [connection, group('slow_sql', 'calls')],
      linux: [group('top_cpu_process', 'cpu_usage')],
      huawei_switch: [group('interfaces', 'in_errors')],
    };
    const dataByOperation: Record<string, unknown> = {
      monitor: detail(binding),
      monitorsByApp: [{ id: binding.monitorId, app: binding.app, instance: binding.monitorInstance }],
      latest: latestData(),
      displayCatalog: {
        ...display(groups[binding.app as keyof typeof groups]),
        summary: {
          id: binding.monitorId, name: 'fixture-monitor', intervalSeconds: binding === bindings[0] ? null : 30, status: 'up',
          ...(binding === bindings[0] ? {
            instance: binding.monitorInstance, labels: [{ name: 'environment', value: 'pilot' }],
            cronExpression: '0/30 * * * * ?', annotations: [{ name: 'summary', value: '任务说明' }],
            description: '数据库连接巡检\n采集节点 A', createdAt: '2026-12-07 09:12:31', updatedAt: '2026-12-08 10:00:00',
          } : {}),
        },
      },
      latestGroup: display(args?.group !== 'connection' ? null : {
        group: connection, sample: { ...latestData(), rows: [{ dimension: null, values: [3], ignored: 'do-not-reflect' }] },
      }),
      historyColumn: display(args?.metricId !== 'native.connection.active' ? null : {
        group: connection, column: 'active', sample: {
          instance: binding.monitorInstance, app: binding.app, metrics: 'connection',
          field: { name: 'active', type: 0 },
          series: [{ dimension: null, points: [{ time, value: 3.5, min: 2, max: 5, hidden: 'do-not-reflect' }] }],
        },
      }),
    };
    return Response.json({ data: args?.catalogRevision && args.catalogRevision !== catalogRevision
      ? { catalogChanged: true } : dataByOperation[operation] });
  });
  const readOverview = registerHertzBeatMetricRoutes(app, async (request, reply) => {
    if (request.headers.authorization !== headers.authorization || !grant.valid) {
      await reply.code(401).send({ error: 'UNAUTHORIZED' });
      return;
    }
    const actor: ActorContext = {
      userId: 1, username: 'fixture-operator', sessionVersion: 1, roles: ['operator'], permissions: grant.permissions,
      requestId: request.id, instanceScopes: grant.scoped ? { [resourceId]: 'read-only' } : {},
    };
    Object.assign(request, { user: actor });
  }, { connection, bindings, request: fetch, available: async () => grant.available, now: () => time + 1, eventOptions });
  return { app, grant, fetch, readOverview, catalogRevision, query: (payload: object = latest, url = paths.instance + '/query') =>
    app.inject({ method: 'POST', url, headers, payload }) };
}

describe('HertzBeat resource metric API', () => {
  it('returns only the authorized monitor summary and per-resource metric profile', async () => {
    const { app, fetch, catalogRevision } = fixture();
    const requests = await Promise.all(Object.values(paths).map(url => app.inject({ url, headers })));
    const order = [
      ['postgresql.connections.by-database', 'postgresql.connections.total', 'postgresql.connections.by-state'],
      ['linux.disk.usage-by-mount', 'linux.cpu.usage', 'linux.memory.usage'],
      ['snmp.huawei.response-time', 'snmp.huawei.interface-oper-state'],
    ];
    for (let index = 0; index < requests.length; index++) {
      const response = requests[index];
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('private, no-store');
      const { monitor: summary, ...profile } = response.json();
      expect(JSON.stringify(profile)).not.toContain('postgres.internal');
      expect(response.body).not.toMatch(/do-not-reflect|paramValue/u);
      expect(response.json()).toMatchObject({
        source: 'hertzbeat', profileVersion: 1, viewerOrigin, catalogRevision,
      });
      expect(summary).toEqual({
        id: bindings[index].monitorId, name: 'fixture-monitor', intervalSeconds: index === 0 ? null : 30, status: 'up',
        ...(index === 0 ? {
          instance: bindings[index].monitorInstance, labels: [{ name: 'environment', value: 'pilot' }],
          cronExpression: '0/30 * * * * ?', annotations: [{ name: 'summary', value: '任务说明' }],
          description: '数据库连接巡检\n采集节点 A', createdAt: '2026-12-07 09:12:31', updatedAt: '2026-12-08 10:00:00',
        } : {}),
      });
      const metrics = response.json().metrics as Array<{ id: string; history: boolean }>;
      expect(metrics.filter(metric => !metric.id.startsWith('native.')).map(metric => metric.id)).toEqual(order[index]);
      expect(metrics.some(metric => metric.id.startsWith('native.'))).toBe(true);
      expect(response.json().metrics.every((metric: { history: boolean }) => metric.history === (index === 0))).toBe(true);
    }
    expect(requests[0].json().groups.find((group: { id: string }) => group.id === 'slow-sql').columns)
      .toEqual(expect.arrayContaining([expect.objectContaining({ id: 'calls', historyMetricId: 'native.slow-sql.calls' })]));
    expect(requests[0].body).not.toContain('sql-text');
    expect(requests[1].json().groups.find((group: { id: string }) => group.id === 'top-cpu-process').columns)
      .toEqual(expect.arrayContaining([expect.objectContaining({ id: 'cpu-usage', type: 'number' })]));
    expect(requests[1].body).not.toContain('"command"');
    expect(fetch.mock.calls.map(([, options]) => JSON.parse(String(options?.body)))).toEqual(expect.arrayContaining(
      bindings.map(binding => ({ sourceId, operation: 'displayCatalog', args: { monitorId: binding.monitorId } })),
    ));
  });

  it('denies missing sessions, wrong installations, missing endpoints and revoked per-kind grants', async () => {
    const { app, grant, fetch, query } = fixture();
    const wrongSource = fixture('other-installation');
    expect((await app.inject({ url: paths.instance })).statusCode).toBe(401);
    expect((await wrongSource.app.inject({ url: paths.instance, headers })).statusCode).toBe(404);
    grant.available = false;
    expect((await query()).statusCode).toBe(404);
    grant.available = true;
    grant.scoped = false;
    expect((await query()).statusCode).toBe(403);
    grant.permissions = ['instance:view'];
    expect((await app.inject({ url: paths.server, headers })).statusCode).toBe(403);
    expect((await app.inject({ url: paths['network-device'], headers })).statusCode).toBe(403);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('withholds the summary if resource access is revoked during the catalog read', async () => {
    const { app, grant, fetch, catalogRevision } = fixture();
    fetch.mockImplementationOnce(async () => {
      grant.scoped = false;
      return Response.json({
        data: { catalogRevision, monitor: detail(bindings[0]).monitor, data: [], summary: { instance: bindings[0].monitorInstance } },
      });
    });

    const response = await app.inject({ url: paths.instance, headers });
    expect(response.statusCode).toBe(403);
    expect(response.body).not.toContain(bindings[0].monitorInstance);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('rejects endpoint, app, time-range or raw upstream field overrides before transport', async () => {
    const { query, fetch } = fixture();
    for (const payload of [
      { ...latest, monitorId: 151 }, { ...latest, metricId: 'linux.cpu.usage' },
      { ...latest, metricId: '../credentials' },
      { ...latest, field: 'active' }, { ...latest, operation: 'history', range: '1h&interval=true' },
      { operation: 'latest-group', metricId: '../top-cpu-process' },
      { operation: 'history', metricId: 'native.slow-sql.sql-text', range: '1w', catalogRevision: 'bad' },
    ]) expect((await query(payload)).statusCode).toBe(400);
    expect((await query(latest, paths.instance + '/query?app=postgresql')).statusCode).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects display reads using a previous catalog and unknown fields with scoped reader arguments', async () => {
    const { query, fetch } = fixture();
    const result = await query({ operation: 'latest-group', metricId: 'connection', catalogRevision: 'b'.repeat(64) });
    expect(result.statusCode).toBe(409);
    expect(result.json()).toEqual({ error: 'HERTZBEAT_CATALOG_CHANGED' });
    const history = await query({ operation: 'history', metricId: 'native.slow-sql.sql-text', range: '1w' });
    expect(history.statusCode).toBe(400);
    expect(fetch.mock.calls.map(([, options]) => JSON.parse(String(options?.body)))).toEqual([
      { sourceId, operation: 'latestGroup', args: { monitorId: 150, group: 'connection', catalogRevision: 'b'.repeat(64) } },
      { sourceId, operation: 'historyColumn', args: { monitorId: 150, metricId: 'native.slow-sql.sql-text', range: '1w' } },
    ]);
  });

  it('serves native groups as typed, ordered rows for the authorized resource', async () => {
    const { query, fetch } = fixture();
    const response = await query({ operation: 'latest-group', metricId: 'connection' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      code: 0,
      data: {
        operation: 'latest-group', metricId: 'connection', status: 'available', time, staleAfterMs: 90000,
        rows: [{ dimension: null, values: [3] }],
      },
    });
    expect(fetch.mock.calls.map(([, options]) => JSON.parse(String(options?.body)))).toContainEqual({
      operation: 'latestGroup', sourceId, args: { monitorId: 150, group: 'connection' },
    });
  });

  it('serves native warehouse aggregates without accepting arbitrary upstream query parameters', async () => {
    const { query, fetch } = fixture();
    const response = await query({ operation: 'history', metricId: 'native.connection.active', range: '1w' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      code: 0, data: {
        operation: 'history', metricId: 'native.connection.active', status: 'available',
        series: [{ dimension: null, points: [{ time, value: 3.5, min: 2, max: 5 }] }],
      },
    });
    expect(fetch.mock.calls.map(([, options]) => JSON.parse(String(options?.body)))).toContainEqual({
      operation: 'historyColumn', sourceId, args: { monitorId: 150, metricId: 'native.connection.active', range: '1w' },
    });
  });

  it('serializes only approved data and sends server-owned arguments to the restricted reader', async () => {
    const { query, fetch } = fixture();
    const response = await query();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      code: 0,
      data: {
        operation: 'latest', metricId: latest.metricId, status: 'available', time, staleAfterMs: 90000,
        rows: [{ dimension: null, value: 3 }],
      },
    });
    expect(response.body).not.toContain('do-not-reflect');
    expect(fetch.mock.calls.map(([url, options]) => {
      expect(String(url)).toBe(readOrigin + '/v1/read');
      expect(options).toMatchObject({ method: 'POST', redirect: 'error', headers: { authorization: 'Bearer ' + token } });
      return JSON.parse(String(options?.body));
    })).toEqual([
      { operation: 'monitor', sourceId, args: { monitorId: 150 } },
      { operation: 'latest', sourceId, args: { monitorId: 150, group: 'connection' } },
      { operation: 'monitor', sourceId, args: { monitorId: 150 } },
    ]);
  });

  it.each([[403, { scoped: false }], [401, { valid: false }], [404, { available: false }]] as const)(
    'discards a pending response when live access changes (%s)', async (status, update) => {
      const { query, fetch, grant } = fixture();
      fetch.mockResolvedValueOnce(Response.json({ data: detail(bindings[0]) })).mockImplementationOnce(async () => {
        Object.assign(grant, update);
        return Response.json({ data: latestData() });
      });
      const response = await query();
      expect(response.statusCode).toBe(status);
      expect(response.json()).not.toHaveProperty('data');
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );
});

it('keeps the v2 route closed to invalid bindings even when the legacy pilot is configured', async () => {
  const app = Fastify();
  appFixtures.push(app);
  vi.stubEnv('SLIDE_HERTZBEAT_PILOT_INSTANCE_ID', '10');
  vi.stubEnv('SLIDE_HERTZBEAT_PILOT_MONITOR_ID', '150');
  vi.stubEnv('SLIDE_HERTZBEAT_PILOT_RESOURCE_ENDPOINT', 'postgres.test:5432');
  vi.stubEnv('SLIDE_HERTZBEAT_PILOT_MONITOR_INSTANCE', 'postgres.internal:5432');
  vi.stubEnv('SLIDE_HERTZBEAT_PILOT_BASE_URL', 'http://pilot.test');
  vi.stubEnv('SLIDE_HERTZBEAT_PILOT_VIEWER_ORIGIN', viewerOrigin);
  vi.stubEnv('SLIDE_HERTZBEAT_PILOT_ADMIN_PASSWORD', 'fixture');
  vi.stubEnv('SLIDE_HERTZBEAT_SOURCE_ID', sourceId);
  vi.stubEnv('SLIDE_HERTZBEAT_VIEWER_ORIGIN', viewerOrigin);
  vi.stubEnv('SLIDE_HERTZBEAT_READ_ORIGIN', readOrigin);
  vi.stubEnv('SLIDE_HERTZBEAT_READ_TOKEN', token);
  vi.stubEnv('SLIDE_HERTZBEAT_BINDINGS', JSON.stringify([{ ...bindings[0], monitorRevision: undefined }]));
  registerHertzBeatMetricRoutes(app, async () => {});
  expect((await app.inject({ url: paths.instance })).statusCode).toBe(404);
});

const summaryPath = '/api/resources/instance/hertzbeat/monitoring-summary';
describe('HertzBeat monitoring summary', () => {
  it('batches IDs, reuses snapshots and filters grants before returning cached evidence', async () => {
    const { app, fetch, grant } = fixture();
    const request = () => app.inject({ method: 'POST', url: summaryPath, headers, payload: { ids: [resourceId, 99] } });
    const initial = await request();
    expect(initial.statusCode).toBe(200);
    expect(initial.headers['cache-control']).toBe('private, no-store');
    expect(initial.json()).toEqual({ items: [{ id: resourceId, source: 'hertzbeat', task: 'up', sample: 'fresh', sampleAt: time, alert: 'unknown' }] });
    const upstreamReads = fetch.mock.calls.length;
    expect(upstreamReads).toBeLessThanOrEqual(5);
    expect((await request()).json()).toEqual(initial.json());
    expect(fetch).toHaveBeenCalledTimes(upstreamReads);
    grant.scoped = false;
    expect((await request()).json()).toEqual({ items: [] });
    expect(fetch).toHaveBeenCalledTimes(upstreamReads);
  });

  it.each([
    ['paused', 0, 'empty', null],
    ['down', 2, 'empty', null],
    ['up', 1, 'empty', null],
    ['up', 1, 'unknown', 'failed'],
    ['up', 1, 'stale', time - 59_000],
  ])('reports task=%s and independent sample=%s', async (task, upstreamStatus, sample, latestTime) => {
    const { app, fetch } = fixture();
    fetch.mockImplementation(async (_url, options) => {
      const { operation, args } = JSON.parse(String(options?.body));
      if (operation === 'monitor') {
        const upstream = detail(bindings[0]);
        upstream.monitor.status = upstreamStatus;
        upstream.monitor.intervals = 10;
        return Response.json({ data: upstream });
      }
      if (latestTime === 'failed') return Response.json({}, { status: 503 });
      return Response.json({ data: args.group === 'connection' && latestTime !== null ? { ...latestData(), time: latestTime } : null });
    });
    const response = await app.inject({ method: 'POST', url: summaryPath, headers, payload: { ids: [resourceId] } });
    expect(response.json()).toEqual({ items: [{ id: resourceId, source: 'hertzbeat', task, sample,
      sampleAt: typeof latestTime === 'number' ? latestTime : null, alert: 'unknown' }] });
  });

  it('uses the verified edited-job catalog and requires a metric value beyond a dimension label', async () => {
    const { app, fetch } = fixture();
    const activeAt = time - 30_000;
    const jobId = (activeAt - 1622476800000) * 4096;
    const updatedAt = '2026-12-08T10:29:45.123456';
    const upstream = detail(bindings[0]);
    const group = { name: 'new_metrics', label: 'New metrics', columns: [
      { name: 'database', label: 'Database', type: 1, dimension: true, history: false, unit: null },
      { name: 'count', label: 'Count', type: 0, dimension: false, history: false, unit: null },
    ] };
    fetch.mockImplementation(async (_url, options) => {
      const { operation } = JSON.parse(String(options?.body));
      if (operation === 'monitor') return Response.json({ data: { ...upstream, monitor: { ...upstream.monitor, jobId, gmtUpdate: updatedAt } } });
      const data = operation === 'displayCatalog' ? [group] : {
        group, sample: { id: bindings[0].monitorId, app: bindings[0].app, metrics: group.name, time,
          rows: [{ dimension: 'database-name', values: ['database-name', null] }] },
      };
      return Response.json({ data: { data, catalogRevision: 'd'.repeat(64), monitor: { jobId, updatedAt } } });
    });
    const response = await app.inject({ method: 'POST', url: summaryPath, headers, payload: { ids: [resourceId] } });
    expect(response.json()).toEqual({ items: [{ id: resourceId, source: 'hertzbeat', task: 'up', sample: 'empty', sampleAt: null, alert: 'unknown' }] });
  });

  it('removes in-flight evidence when the resource grant changes and rejects oversized batches', async () => {
    const { app, fetch, grant } = fixture();
    const request = (ids: number[]) => app.inject({ method: 'POST', url: summaryPath, headers, payload: { ids } });
    expect((await request(Array.from({ length: 21 }, (_, index) => index + 1))).statusCode).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockImplementation(async () => {
      grant.scoped = false;
      return Response.json({ data: detail(bindings[0]) });
    });
    expect((await request([resourceId])).json()).toEqual({ items: [] });
    expect(fetch).toHaveBeenCalled();
  });

  it('exposes only the presence of a resource-scoped current alert to actors with alert permissions', async () => {
    const key = Buffer.alloc(32, 6);
    const execute = vi.fn(async (sql: string, args: unknown[]) => {
      if (sql.includes('hertzbeat_alert_sync')) return [[
        { last_success_ms: time, last_failure_ms: null, last_complete_ms: time },
        { last_success_ms: time, last_failure_ms: null, last_complete_ms: time },
      ]];
      expect(args.slice(2)).toEqual([sourceId, key]);
      return [[{ binding_key: key, firing_count: '1', open_count: 1, firing_id: 30, severity_rank: 2 }]];
    });
    const { app, grant } = fixture(sourceId, {
      sourceId, bindings, pool: () => ({ execute }) as unknown as Pool, reader: { read: vi.fn() },
      rules: [{ key, ruleId: 19, binding: bindings[0], metricId: 'postgresql.connections.total',
        metricLabel: 'private-alert-label', metricGroup: 'connection', verifiedFromMs }],
    });
    const request = () => app.inject({ method: 'POST', url: summaryPath, headers, payload: { ids: [resourceId] } });
    expect((await request()).json().items[0].alert).toBe('unknown');
    expect(execute).not.toHaveBeenCalled();
    grant.permissions.push('alert:view');
    const authorized = await request();
    expect(authorized.json().items[0].alert).toBe('firing');
    expect(authorized.body).not.toContain('private-alert-label');
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('marks resources without a HertzBeat binding as unassociated', async () => {
    const { app, fetch } = fixture(sourceId);
    const reply = await app.inject({ method: 'POST', url: '/api/resources/server/hertzbeat/monitoring-summary', headers, payload: { ids: [99] } });
    expect(reply.json()).toEqual({ items: [{ id: 99, source: 'none' }] });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('distinguishes an unassociated resource from a configured HertzBeat source that cannot be read', async () => {
    const { app, fetch } = fixture('different-source');
    const unbound = await app.inject({ method: 'POST', url: '/api/resources/server/hertzbeat/monitoring-summary', headers, payload: { ids: [resourceId, 99] } });
    expect(unbound.json()).toEqual({ items: [
      { id: resourceId, source: 'hertzbeat', task: 'unknown', sample: 'unknown', sampleAt: null, alert: 'unknown' },
      { id: 99, source: 'none' },
    ] });
    expect(fetch).not.toHaveBeenCalled();
  });
});

it('aggregates confirmed individual occurrences once, retaining unmapped and pending states', async () => {
  const [first, second] = [Buffer.alloc(32, 6), Buffer.alloc(32, 7)];
  const { app, fetch, grant, readOverview } = fixture(sourceId, {
    sourceId, bindings,
    reader: { read: vi.fn() },
    rules: [first, second].map((key, index) => ({ key, ruleId: 19 + index, binding: bindings[0],
      metricId: 'postgresql.connections.total', metricLabel: 'fixture', metricGroup: 'connection', verifiedFromMs })),
    pool: () => ({ execute }) as unknown as Pool,
  });
  const execute = vi.fn(async (sql: string, args: unknown[]) => {
    if (sql.includes('hertzbeat_alert_sync')) return [[
      { last_success_ms: time, last_failure_ms: null, last_complete_ms: time },
      { last_success_ms: time, last_failure_ms: null, last_complete_ms: time },
    ]];
    expect(args.slice(2)).toEqual([sourceId, first, second]);
    expect(sql).toContain('a.ended_ms IS NULL');
    expect(sql).toContain("a.source_status = 'firing'");
    expect(sql).not.toContain('hertzbeat_alert_groups');
    return [[
      { binding_key: first, firing_count: '1', open_count: 2, firing_id: 814, severity_rank: 2 },
      { binding_key: second, firing_count: '1', open_count: 1, firing_id: 815, severity_rank: 1 },
    ]];
  });
  const actor: ActorContext = { userId: 1, username: 'fixture', permissions: ['instance:view', 'servers:view', 'alert:view'],
    roles: [], sessionVersion: 1, requestId: 'fixture', instanceScopes: { [resourceId]: 'read-only', 31: 'read-only' } };
  const refs = [{ type: 'instance', id: resourceId }, { type: 'instance', id: 31 }, { type: 'server', id: resourceId }] as const;
  const evidence = await readOverview(actor, refs);
  expect(evidence.get('instance:10')).toEqual({ task: 'up', sample: 'fresh', sampleAt: time, alertCount: 2,
    alertId: null, alertSeverity: 'critical', alertsPartial: true });
  expect(evidence.get('instance:31')).toEqual({ task: 'unbound', sample: 'empty', sampleAt: null,
    alertCount: 0, alertSeverity: null, alertId: null });
  expect(evidence.get('server:10')?.alertCount).toBe(0);
  expect(execute).toHaveBeenCalledTimes(2);
  execute.mockClear();
  expect((await readOverview(actor, [refs[2]])).get('server:10')?.alertCount).toBe(0);
  expect(execute).toHaveBeenCalledTimes(1);
  grant.available = false;
  expect((await readOverview(actor, [refs[2]])).get('server:10')?.alertCount).toBeNull();
  grant.available = true;
  grant.permissions.push('alert:view');
  const list = await app.inject({ method: 'POST', url: summaryPath, headers, payload: { ids: [resourceId] } });
  expect(list.json()).toEqual({ items: [{ id: resourceId, source: 'hertzbeat', task: 'up', sample: 'fresh',
    sampleAt: time, alert: 'firing' }] });
  grant.permissions.pop();
  const noAlertAccess = await app.inject({ method: 'POST', url: summaryPath, headers, payload: { ids: [resourceId] } });
  expect(noAlertAccess.json().items[0].alert).toBe('unknown');

  const before = fetch.mock.calls.length;
  execute.mockClear();
  const withoutAlerts = await readOverview({ ...actor, permissions: ['instance:view', 'servers:view'] }, refs);
  expect(withoutAlerts.get('instance:10')?.alertCount).toBeNull();
  expect(execute).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledTimes(before);
  expect((await app.inject({ method: 'POST', url: summaryPath, headers, payload: { ids: [31] } })).json()).toEqual({ items: [] });

  execute.mockResolvedValueOnce([[
    { last_success_ms: time - 86_400_000, last_failure_ms: null, last_complete_ms: time - 86_400_000 },
    { last_success_ms: time - 86_400_000, last_failure_ms: null, last_complete_ms: time - 86_400_000 },
  ]]);
  const stale = await readOverview(actor, refs);
  expect(stale.get('instance:10')?.alertCount).toBeNull();
  expect(stale.get('instance:31')?.alertCount).toBeNull();
  expect(stale.get('server:10')?.alertCount).toBeNull();
  expect(execute).toHaveBeenCalledTimes(1);
});

it('shares the four upstream read slots across concurrent overview requests', async () => {
  const app = Fastify();
  appFixtures.push(app);
  const localBindings = Array.from({ length: 6 }, (_, index): HertzBeatBinding => ({
    ...bindings[1], resourceId: index + 1, monitorId: 901 + index, monitorInstance: `fixture-${index}.internal`,
  }));
  let inFlight = 0;
  let peak = 0;
  const readSnapshot = vi.fn(async () => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise(resolve => setTimeout(resolve, 5));
    inFlight--;
    return { task: 'up', sample: 'fresh', sampleAt: time } as const;
  });
  const read = registerHertzBeatMonitoringSummary(app, async () => {}, {
    bindings: localBindings, available: async () => true, now: () => time + 1, sourceId, readSnapshot,
  });
  const actor: ActorContext = { userId: 1, username: 'fixture', permissions: ['servers:view'],
    roles: [], sessionVersion: 1, requestId: 'fixture', instanceScopes: {} };
  const refs = localBindings.map(binding => ({ type: 'server', id: binding.resourceId } as const));
  const [first, second] = await Promise.all([read(actor, refs.slice(0, 4)), read(actor, refs.slice(4))]);
  expect(peak).toBe(4);
  expect(readSnapshot).toHaveBeenCalledTimes(6);
  expect([...first.values(), ...second.values()].map(item => item.sample)).toEqual(Array(6).fill('fresh'));
});

it('preserves metric snapshots and degrades alert counts to unknown when alert rule bindings reject', async () => {
  const app = Fastify();
  appFixtures.push(app);
  const readSnapshot = vi.fn(async () => ({ task: 'up', sample: 'fresh', sampleAt: time } as const));
  const pool = {
    execute: vi.fn(async () => [[], []]),
  } as unknown as Pool;
  const read = registerHertzBeatMonitoringSummary(app, async () => {}, {
    bindings: [bindings[1]],
    available: async () => true,
    now: () => time + 1,
    sourceId,
    readSnapshot,
    eventOptions: {
      sourceId,
      bindings: [bindings[1]],
      reader: { read: vi.fn() },
      pool: () => pool,
      env: { SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS: '{malformed-json' },
    },
  });
  const actor: ActorContext = {
    userId: 1, username: 'fixture', permissions: ['servers:view', 'alert:view'],
    roles: [], sessionVersion: 1, requestId: 'fixture', instanceScopes: {},
  };
  const overview = await read(actor, [
    { type: 'server', id: bindings[1].resourceId },
    { type: 'server', id: 999 },
  ]);
  expect(overview.get(`server:${bindings[1].resourceId}`)).toEqual({
    task: 'up', sample: 'fresh', sampleAt: time, alertCount: null, alertSeverity: null, alertId: null,
  });
  expect(overview.get('server:999')).toEqual({
    task: 'unbound', sample: 'empty', sampleAt: null, alertCount: null, alertSeverity: null, alertId: null,
  });
});

it('preserves metric snapshots without querying alert sync when configuredRules() DB lookup rejects', async () => {
  const app = Fastify();
  appFixtures.push(app);
  const readSnapshot = vi.fn(async () => ({ task: 'up', sample: 'fresh', sampleAt: time } as const));
  const execute = vi.fn()
    .mockRejectedValueOnce(new Error('system_config unavailable'))
    .mockResolvedValue([[
      { last_success_ms: time, last_failure_ms: null, last_complete_ms: time },
      { last_success_ms: time, last_failure_ms: null, last_complete_ms: time },
    ]]);
  const pool = { execute } as unknown as Pool;
  const read = registerHertzBeatMonitoringSummary(app, async () => {}, {
    bindings: [bindings[1]],
    available: async () => true,
    now: () => time + 1,
    sourceId,
    readSnapshot,
    eventOptions: {
      sourceId,
      bindings: [bindings[1]],
      reader: { read: vi.fn() },
      pool: () => pool,
    },
  });
  const actor: ActorContext = {
    userId: 1, username: 'fixture', permissions: ['servers:view', 'alert:view'],
    roles: [], sessionVersion: 1, requestId: 'fixture', instanceScopes: {},
  };
  const overview = await read(actor, [
    { type: 'server', id: bindings[1].resourceId },
    { type: 'server', id: 999 },
  ]);
  expect(execute).toHaveBeenCalledTimes(1);
  expect(String(execute.mock.calls[0]?.[0])).toContain('system_config');
  expect(readSnapshot).toHaveBeenCalledTimes(1);
  expect(overview.get(`server:${bindings[1].resourceId}`)).toEqual({
    task: 'up', sample: 'fresh', sampleAt: time, alertCount: null, alertSeverity: null, alertId: null,
  });
  expect(overview.get('server:999')).toEqual({
    task: 'unbound', sample: 'empty', sampleAt: null, alertCount: null, alertSeverity: null, alertId: null,
  });
});
