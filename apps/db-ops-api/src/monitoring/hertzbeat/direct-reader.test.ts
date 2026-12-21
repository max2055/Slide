import { describe, expect, it, vi } from 'vitest';
import type { HertzBeatBinding } from './bindings.js';
import { HertzBeatClient } from './client.js';
import {
  APP_DEFINE_CACHE_TTL_MS,
  MONITOR_DETAIL_CACHE_TTL_MS,
  createDirectHertzBeatReader,
  createDirectHertzBeatReaderCache,
  getAppDefineGroups,
  getCachedMonitorDetail,
} from './direct-reader.js';
import { createHertzBeatMetricReader, HertzBeatCatalogChanged } from './metrics.js';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const ubuntuBinding: HertzBeatBinding = Object.freeze({
  sourceId: 'default',
  resourceKind: 'server',
  resourceId: 7,
  resourceHost: '192.0.2.70',
  resourcePort: 22,
  app: 'ubuntu',
  monitorId: 70,
  monitorRevision: '1970-01-01T00:00:00Z',
  verifiedFromMs: 1_700_000_000_000,
  historyFromMs: 1_700_000_000_000,
  monitorHost: '192.0.2.70',
  monitorPort: 22,
  monitorInstance: '192.0.2.70:22',
  managed: true,
});

describe('createDirectHertzBeatReader', () => {
  it('returns 64-hex catalogRevision and stamps boolean history on displayCatalog for ubuntu', async () => {
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/monitor/70') {
        return json({
          code: 0,
          data: {
            monitor: {
              id: 70, app: 'ubuntu', name: 'web-node', instance: '192.0.2.70:22',
              intervals: 60, status: 1, scheduleType: 'interval',
              gmtCreate: '2026-12-01T01:02:03Z', gmtUpdate: '2026-12-02T04:05:06Z',
            },
            params: [
              { field: 'host', paramValue: '192.0.2.70' },
              { field: 'port', paramValue: '22' },
              { field: 'password', paramValue: '******' },
            ],
          },
        });
      }
      return new Response('nope', { status: 404 });
    });
    const client = new HertzBeatClient({ origin: 'http://127.0.0.1:1157', auth: { mode: 'token', token: 'fixture' }, request: mockFetch });
    const reader = createDirectHertzBeatReader({ client, sourceId: 'default', bindings: () => [ubuntuBinding] });

    const cat = await reader.read('displayCatalog', { monitorId: 70 }) as {
      catalogRevision: string;
      summary: { id: number; status: string; createdAt: string; updatedAt: string };
      data: Array<{ name: string; columns: Array<{ type: number; history: boolean }> }>;
    };
    expect(cat.catalogRevision).toMatch(/^[0-9a-f]{64}$/u);
    expect(cat.summary).toMatchObject({ id: 70, status: 'up', createdAt: '2026-12-01 01:02:03', updatedAt: '2026-12-02 04:05:06' });
    expect(cat.data.length).toBeGreaterThan(0);
    for (const g of cat.data) {
      for (const c of g.columns) {
        expect(c.history).toBe(c.type === 0);
      }
    }
  });

  it('leniently projects latestGroup by fields[].name and returns null when sample.time < verifiedFromMs', async () => {
    let sampleTime = 1_700_000_050_000;
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/monitor/70') {
        return json({
          code: 0,
          data: { monitor: { id: 70, app: 'ubuntu', name: 'web-node', instance: '192.0.2.70:22', status: 1, intervals: 60 }, params: [] },
        });
      }
      if (url.pathname === '/api/monitor/70/metrics/cpu') {
        return json({
          code: 0,
          data: {
            id: 70, app: 'ubuntu', metrics: 'cpu', time: sampleTime,
            fields: [
              { name: 'usage', type: 0, label: false, unit: '%' },
              { name: 'extra_v2_field', type: 0, label: false, unit: 'count' },
            ],
            valueRows: [{ labels: {}, values: [{ origin: '42.5%' }, { origin: '99' }] }],
          },
        });
      }
      return new Response('nope', { status: 404 });
    });
    const client = new HertzBeatClient({ origin: 'http://127.0.0.1:1157', auth: { mode: 'token', token: 'fixture' }, request: mockFetch });
    const reader = createDirectHertzBeatReader({ client, sourceId: 'default', bindings: () => [ubuntuBinding] });

    const fresh = await reader.read('latestGroup', { monitorId: 70, group: 'cpu', approvedOnly: true }) as {
      data: { group: { columns: Array<{ name: string }> }; sample: { rows: Array<{ values: unknown[] }> } | null };
    };
    const usageIdx = fresh.data.group.columns.findIndex((c) => c.name === 'usage');
    expect(usageIdx).toBeGreaterThanOrEqual(0);
    expect(fresh.data.sample?.rows[0].values[usageIdx]).toBe(42.5);

    sampleTime = ubuntuBinding.verifiedFromMs - 1;
    const preAnchor = await reader.read('latestGroup', { monitorId: 70, group: 'cpu', approvedOnly: true }) as {
      data: { sample: unknown };
    };
    expect(preAnchor.data.sample).toBeNull();
  });

  it('invokes onMonitorNotFound only on explicit not_found and never on 503', async () => {
    let mode: 'not_found' | '503' = '503';
    const mockFetch = vi.fn<typeof fetch>(async () =>
      mode === '503' ? new Response('down', { status: 503 }) : json({ code: 3, data: null }),
    );
    const onNotFound = vi.fn();
    const client = new HertzBeatClient({ origin: 'http://127.0.0.1:1157', auth: { mode: 'token', token: 'fixture' }, request: mockFetch });
    const reader = createDirectHertzBeatReader({
      client, sourceId: 'default', bindings: () => [ubuntuBinding], onMonitorNotFound: onNotFound,
    });

    await expect(reader.read('monitor', { monitorId: 70 })).rejects.toThrow('HERTZBEAT_READ_UNAVAILABLE');
    expect(onNotFound).not.toHaveBeenCalled();

    mode = 'not_found';
    await expect(reader.read('monitor', { monitorId: 70 })).rejects.toThrow('HERTZBEAT_MONITOR_NOT_FOUND');
    expect(onNotFound).toHaveBeenCalledWith(70);
  });

  it('uses ssh protocol when validating ubuntu.availability alertRule', async () => {
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/alert/define/5') {
        return json({
          code: 0,
          data: {
            id: 5, type: 'realtime_metric',
            expr: 'equals(__app__,"ubuntu") && equals(__metrics__,"basic") && equals(__instance__,"70") && equals(__available__,"down")',
          },
        });
      }
      if (url.pathname === '/api/apps/ubuntu/define') {
        return json({
          code: 0,
          data: { app: 'ubuntu', metrics: [{ name: 'basic', priority: 0, protocol: 'ssh' }] },
        });
      }
      return new Response('nope', { status: 404 });
    });
    const client = new HertzBeatClient({ origin: 'http://127.0.0.1:1157', auth: { mode: 'token', token: 'fixture' }, request: mockFetch });
    const reader = createDirectHertzBeatReader({
      client,
      sourceId: 'default',
      bindings: () => [ubuntuBinding],
      allowMappedAlerts: true,
      env: {
        SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS: JSON.stringify([
          { ruleId: 5, monitorId: 70, metricId: 'ubuntu.availability', verifiedFromMs: 1_700_000_000_000 },
        ]),
      },
    });
    await expect(reader.read('alertRule', { ruleId: 5 })).resolves.toEqual({
      id: 5, monitorId: 70, app: 'ubuntu', group: 'basic',
    });
  });

  it('loads dynamic define with zh-CN/English fallback, priority sorting, visible/hidden/sensitive filtering, and 60s cache', async () => {
    let nowMs = 1_700_000_000_000;
    let defineCalls = 0;
    let version = 1;
    const mysqlBinding: HertzBeatBinding = {
      ...ubuntuBinding,
      resourceKind: 'instance',
      resourceId: 12,
      resourcePort: 3306,
      app: 'mysql',
      monitorId: 120,
      monitorPort: 3306,
      monitorInstance: '192.0.2.70:3306',
    };
    const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/monitor/120') {
        return json({
          code: 0,
          data: { monitor: { id: 120, app: 'mysql', name: 'orders-db', instance: '192.0.2.70:3306', status: 1, intervals: 60 }, params: [] },
        });
      }
      if (url.pathname === '/api/apps/mysql/define') {
        defineCalls += 1;
        expect(new Headers(init?.headers).get('accept-language')).toBe('zh-CN');
        return json({
          code: 0,
          data: {
            app: 'mysql',
            metrics: [
              {
                name: 'status',
                priority: 2,
                visible: true,
                i18n: { 'zh-CN': version === 1 ? '运行状态' : '状态总览', 'en-US': 'Status' },
                fields: [
                  { field: 'uptime', type: 0, label: false, unit: 's', i18n: { 'zh-CN': '运行时长' } },
                  { field: 'command', type: 1, label: false, i18n: { 'zh-CN': '命令' } },
                ],
              },
              {
                name: 'basic',
                priority: 0,
                // omitted visible defaults to true
                i18n: { 'en-US': 'Basic Info' },
                fields: [
                  { field: 'version', type: 1, label: true, i18n: { 'zh-CN': '   ', 'en-US': 'Version' } },
                  { field: 'max_connections', type: 0, label: false, unit: '' },
                ],
              },
              {
                name: 'cache',
                priority: 1,
                visible: false,
                i18n: { 'zh-CN': '缓存（隐藏）' },
                fields: [{ field: 'cache_hits', type: 0, label: false }],
              },
              {
                name: 'slow_sql',
                priority: 3,
                visible: true,
                fields: [
                  { field: 'calls', type: 0, label: false },
                  { field: 'sql_text', type: 1, label: false },
                ],
              },
              {
                name: 'slow_query',
                priority: 4,
                visible: true,
                fields: [{ field: 'sql_id', type: 1, label: false }],
              },
              {
                name: 'account_expiry',
                priority: 5,
                visible: true,
                fields: [{ field: 'days_left', type: 0, label: false }],
              },
              {
                name: 'session_snapshot',
                priority: 92,
                fields: [{ field: 'session_id', type: 1, label: true }],
              },
              {
                name: 'workload_rank',
                priority: 93,
                fields: [{ field: 'statement_id', type: 1, label: true }],
              },
              {
                name: 'database_size',
                priority: 90,
                i18n: { 'zh-CN': '库表大小' },
                fields: [{ field: 'size_bytes', type: 0, label: false, unit: 'B', i18n: { 'zh-CN': '字节数' } }],
              },
            ],
          },
        });
      }
      return new Response('nope', { status: 404 });
    });

    const cache = createDirectHertzBeatReaderCache();
    const client = new HertzBeatClient({ origin: 'http://127.0.0.1:1157', auth: { mode: 'token', token: 'fixture' }, request: mockFetch });
    const reader = createDirectHertzBeatReader({ client, sourceId: 'default', bindings: () => [mysqlBinding], now: () => nowMs, cache });

    const first = await reader.read('displayCatalog', { monitorId: 120 }) as {
      catalogRevision: string;
      data: Array<{ name: string; label: string; columns: Array<{ name: string; label: string; unit: string | null; dimension: boolean }> }>;
    };
    expect(first.catalogRevision).toMatch(/^[0-9a-f]{64}$/u);
    expect(first.data.map((g) => g.name)).toEqual(['basic', 'status', 'database_size']);
    expect(first.data[0]).toMatchObject({
      name: 'basic',
      label: 'Basic Info',
      columns: [
        { name: 'version', label: 'Version', unit: null, dimension: true },
        { name: 'max_connections', label: '最大连接数', unit: null, dimension: false },
      ],
    });
    expect(first.data[1]).toMatchObject({
      name: 'status',
      label: '运行状态',
      columns: [{ name: 'uptime', label: '运行时长', unit: 's' }],
    });
    // Hidden/sensitive groups cannot be queried via public (non-approvedOnly) latestGroup.
    for (const hidden of ['slow-sql', 'slow-query', 'account-expiry', 'session-snapshot', 'workload-rank', 'cache']) {
      const hiddenRes = await reader.read('latestGroup', { monitorId: 120, group: hidden }) as { data: unknown };
      expect(hiddenRes.data, hidden).toBeNull();
    }
    expect(defineCalls).toBe(1);

    // Within 60s TTL, revision stays cached and deterministic even if upstream changes.
    version = 2;
    nowMs += APP_DEFINE_CACHE_TTL_MS - 1_000;
    const cached = await reader.read('displayCatalog', { monitorId: 120 }) as { catalogRevision: string };
    expect(cached.catalogRevision).toBe(first.catalogRevision);
    expect(defineCalls).toBe(1);

    // After 60s TTL expires, fresh define changes catalogRevision and invalidates the old one.
    nowMs += 2_000;
    const updated = await reader.read('displayCatalog', { monitorId: 120 }) as { catalogRevision: string; data: Array<{ label: string }> };
    expect(defineCalls).toBe(2);
    expect(updated.catalogRevision).not.toBe(first.catalogRevision);
    expect(updated.data[1].label).toBe('状态总览');

    const staleQuery = await reader.read('latestGroup', { monitorId: 120, group: 'status', catalogRevision: first.catalogRevision });
    expect(staleQuery).toEqual({ catalogChanged: true });

    // Clearing the cache immediately forces a new define fetch.
    cache.clear();
    await reader.read('displayCatalog', { monitorId: 120 });
    expect(defineCalls).toBe(3);
  });

  it('deduplicates concurrent and within-TTL fetchMonitorDetail calls while keeping monitor reads fresh and failures uncached', async () => {
    let nowMs = 1_700_000_000_000;
    let detailCalls = 0;
    let defineCalls = 0;
    let detailStatus = 200;
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/monitor/70') {
        detailCalls += 1;
        await new Promise((r) => setTimeout(r, 10));
        if (detailStatus !== 200) return new Response('err', { status: detailStatus });
        return json({
          code: 0,
          data: {
            monitor: { id: 70, app: 'ubuntu', name: 'web-node', instance: '192.0.2.70:22', status: 1, intervals: 60 },
            params: [{ field: 'host', paramValue: '192.0.2.70' }, { field: 'port', paramValue: '22' }],
          },
        });
      }
      if (url.pathname === '/api/apps/ubuntu/define') {
        defineCalls += 1;
        return new Response('unavailable', { status: 503 });
      }
      const match = /^\/api\/monitor\/70\/metrics\/([^/]+)$/u.exec(url.pathname);
      if (match) {
        return json({
          code: 0,
          data: { id: 70, app: 'ubuntu', metrics: match[1], time: 1_700_000_050_000, fields: [], valueRows: [] },
        });
      }
      return new Response('nope', { status: 404 });
    });

    const client = new HertzBeatClient({ origin: 'http://127.0.0.1:1157', auth: { mode: 'token', token: 'fixture' }, request: mockFetch });
    const reader = createDirectHertzBeatReader({ client, sourceId: 'default', bindings: () => [ubuntuBinding], now: () => nowMs });

    // Expanding 6 groups concurrently triggers at most 1 monitor detail fetch and 1 define fetch.
    const groups = ['basic', 'cpu', 'memory', 'disk', 'interface', 'disk-free'];
    await Promise.all(groups.map((group) => reader.read('latestGroup', { monitorId: 70, group })));
    expect(detailCalls).toBe(1);
    expect(defineCalls).toBe(1);

    // Within TTL (3s), sequential display reads reuse cached detail. Failed define is NOT cached.
    nowMs += MONITOR_DETAIL_CACHE_TTL_MS - 500;
    await reader.read('latestGroup', { monitorId: 70, group: 'cpu' });
    expect(detailCalls).toBe(1);
    expect(defineCalls).toBe(2);

    // Direct `monitor` operation bypasses the display cache for fresh target verification.
    await reader.read('monitor', { monitorId: 70 });
    expect(detailCalls).toBe(2);

    // After TTL expires, detail is fetched again; failed detail responses are never cached.
    nowMs += 1_000;
    detailStatus = 503;
    await expect(reader.read('latestGroup', { monitorId: 70, group: 'cpu' })).rejects.toThrow('HERTZBEAT_READ_UNAVAILABLE');
    detailStatus = 200;
    await reader.read('latestGroup', { monitorId: 70, group: 'cpu' });
    expect(detailCalls).toBe(4);
  });

  it('keeps approvedOnly internal reads (snapshots/reports) on static contract both when define succeeds and fails', async () => {
    const mysqlBinding: HertzBeatBinding = {
      ...ubuntuBinding,
      resourceKind: 'instance',
      resourceId: 21,
      resourcePort: 3306,
      app: 'mysql',
      monitorId: 210,
      monitorPort: 3306,
      monitorInstance: '192.0.2.70:3306',
    };
    let defineMode: 'ok' | 'fail' = 'ok';
    let defineCalls = 0;
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/monitor/210') {
        return json({
          code: 0,
          data: { monitor: { id: 210, app: 'mysql', name: 'db', instance: '192.0.2.70:3306', status: 1, intervals: 60 }, params: [] },
        });
      }
      if (url.pathname === '/api/apps/mysql/define') {
        defineCalls += 1;
        if (defineMode === 'fail') return new Response('down', { status: 500 });
        return json({
          code: 0,
          data: {
            app: 'mysql',
            metrics: [
              { name: 'status', priority: 0, fields: [{ field: 'uptime', type: 0, label: false, unit: 's' }] },
            ],
          },
        });
      }
      if (url.pathname === '/api/monitor/210/metrics/session_snapshot') {
        return json({
          code: 0,
          data: {
            id: 210, app: 'mysql', metrics: 'session_snapshot', time: 1_700_000_010_000,
            fields: [
              { name: 'session_id', type: 1, label: true },
              { name: 'database_name', type: 1, label: false },
              { name: 'activity_state', type: 1, label: false },
              { name: 'wait_kind', type: 1, label: false },
              { name: 'duration_seconds', type: 0, label: false, unit: 's' },
            ],
            valueRows: [{ labels: { session_id: '42' }, values: [{ origin: '42' }, { origin: 'app' }, { origin: 'active' }, { origin: '' }, { origin: '3.5' }] }],
          },
        });
      }
      if (url.pathname === '/api/monitor/210/metrics/database_size') {
        return json({
          code: 0,
          data: {
            id: 210, app: 'mysql', metrics: 'database_size', time: 1_700_000_010_000,
            fields: [{ name: 'size_bytes', type: 0, label: false, unit: 'B' }],
            valueRows: [{ labels: {}, values: [{ origin: '1048576' }] }],
          },
        });
      }
      return new Response('nope', { status: 404 });
    });

    for (const mode of ['ok', 'fail'] as const) {
      defineMode = mode;
      defineCalls = 0;
      const client = new HertzBeatClient({ origin: 'http://127.0.0.1:1157', auth: { mode: 'token', token: 'fixture' }, request: mockFetch });
      const direct = createDirectHertzBeatReader({ client, sourceId: 'default', bindings: () => [mysqlBinding], now: () => 1_700_000_020_000 });
      const metricReader = createHertzBeatMetricReader(direct, () => 1_700_000_020_000);

      // approvedOnly catalog + latest-group matches database-snapshots.ts and report-monitoring.ts flow without hitting /define.
      const profile = await metricReader.catalog(mysqlBinding, async () => true, { approvedOnly: true });
      expect(profile.groups.some((g) => g.id === 'session-snapshot')).toBe(true);
      expect(profile.groups.some((g) => g.id === 'workload-rank')).toBe(true);
      const sessionSample = await metricReader.query(
        mysqlBinding,
        { operation: 'latest-group', metricId: 'session-snapshot', catalogRevision: profile.catalogRevision },
        async () => true,
        { approvedOnly: true },
      );
      expect(sessionSample).toMatchObject({ operation: 'latest-group', status: 'available', rows: [{ dimension: '42', values: ['42', 'app', 'active', '', 3.5] }] });
      const sizeSample = await metricReader.query(
        mysqlBinding,
        { operation: 'latest-group', metricId: 'database-size', catalogRevision: profile.catalogRevision },
        async () => true,
        { approvedOnly: true },
      );
      expect(sizeSample).toMatchObject({ operation: 'latest-group', status: 'available', rows: [{ dimension: null, values: [1048576] }] });
      expect(defineCalls).toBe(0);
    }
  });

  it('enforces ALLOWED_HERTZBEAT_APPS at the direct-reader boundary while reusable helpers accept Tier 2 safe apps', async () => {
    const cache = createDirectHertzBeatReaderCache();
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/monitor/300') {
        return json({ code: 0, data: { monitor: { id: 300, app: 'redis', name: 'cache', status: 1, intervals: 60 }, params: [] } });
      }
      if (url.pathname === '/api/apps/redis/define') {
        return json({
          code: 0,
          data: { app: 'redis', metrics: [{ name: 'server', priority: 0, fields: [{ field: 'redis_version', type: 1, label: false }] }] },
        });
      }
      return new Response('nope', { status: 404 });
    });
    const client = new HertzBeatClient({ origin: 'http://127.0.0.1:1157', auth: { mode: 'token', token: 'fixture' }, request: mockFetch });
    const badBinding = { ...ubuntuBinding, monitorId: 300, app: 'redis' as HertzBeatBinding['app'] };
    const reader = createDirectHertzBeatReader({ client, sourceId: 'default', bindings: () => [badBinding], cache });

    await expect(reader.read('displayCatalog', { monitorId: 300 })).rejects.toThrow('HERTZBEAT_READ_UNAVAILABLE');
    expect(mockFetch.mock.calls.some(([input]) => String(input).includes('/api/apps/redis/define'))).toBe(false);

    // Reusable helpers accept Tier 2 safe app names and share monitor detail caching.
    const tier2Define = await getAppDefineGroups(client, 'redis', { cache });
    expect(tier2Define).toMatchObject({ kind: 'found', data: [{ name: 'server', priority: 0, visible: true }] });
    const detailRes = await getCachedMonitorDetail(client, 300, { cache });
    expect(detailRes.kind).toBe('found');
    expect(mockFetch.mock.calls.filter(([input]) => String(input).includes('/api/monitor/300'))).toHaveLength(1);
  });

  it('falls back to static catalog on malformed define or app mismatch, honors all-hidden define, and drops in-flight results across cache.clear()', async () => {
    let definePayload: unknown = { app: 'other', metrics: [{ name: 'basic', fields: [{ field: 'x', type: 0 }] }] };
    let holdFirst = false;
    let releaseFirst!: () => void;
    let defineCalls = 0;
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/monitor/70') {
        return json({ code: 0, data: { monitor: { id: 70, app: 'ubuntu', name: 'node', status: 1, intervals: 60 }, params: [] } });
      }
      if (url.pathname === '/api/apps/ubuntu/define') {
        defineCalls += 1;
        const payload = definePayload;
        if (holdFirst && defineCalls === 4) {
          await new Promise<void>((r) => { releaseFirst = r; });
        }
        return json({ code: 0, data: payload });
      }
      return new Response('nope', { status: 404 });
    });
    const cache = createDirectHertzBeatReaderCache();
    const client = new HertzBeatClient({ origin: 'http://127.0.0.1:1157', auth: { mode: 'token', token: 'fixture' }, request: mockFetch });
    const reader = createDirectHertzBeatReader({ client, sourceId: 'default', bindings: () => [ubuntuBinding], cache });

    // App mismatch -> falls back to static linux catalog (non-empty) and does not cache invalid define.
    const mismatch = await reader.read('displayCatalog', { monitorId: 70 }) as { data: Array<{ name: string }> };
    expect(mismatch.data.some((g) => g.name === 'cpu')).toBe(true);

    // Empty metrics array -> falls back to static catalog.
    definePayload = { app: 'ubuntu', metrics: [] };
    const emptyMetrics = await reader.read('displayCatalog', { monitorId: 70 }) as { data: Array<{ name: string }> };
    expect(emptyMetrics.data.some((g) => g.name === 'cpu')).toBe(true);

    // Valid define where all groups are visible: false -> returns [] instead of stale static catalog.
    definePayload = { app: 'ubuntu', metrics: [{ name: 'cpu', visible: false, fields: [{ field: 'usage', type: 0 }] }] };
    const allHidden = await reader.read('displayCatalog', { monitorId: 70 }) as { data: unknown[] };
    expect(allHidden.data).toEqual([]);

    // Clearing cache while a fetch is in-flight prevents the stale response from poisoning the cache.
    cache.clear();
    holdFirst = true;
    definePayload = { app: 'ubuntu', metrics: [{ name: 'old_group', fields: [{ field: 'v', type: 0 }] }] };
    const inFlight = reader.read('displayCatalog', { monitorId: 70 }) as Promise<{ data: Array<{ name: string }> }>;
    await vi.waitFor(() => expect(releaseFirst).toBeTypeOf('function'));
    cache.clear();
    definePayload = { app: 'ubuntu', metrics: [{ name: 'new_group', fields: [{ field: 'v', type: 0 }] }] };
    const fresh = await reader.read('displayCatalog', { monitorId: 70 }) as { data: Array<{ name: string }> };
    releaseFirst();
    await inFlight;
    const after = await reader.read('displayCatalog', { monitorId: 70 }) as { data: Array<{ name: string }> };
    expect(fresh.data.map((g) => g.name)).toEqual(['new_group']);
    expect(after.data.map((g) => g.name)).toEqual(['new_group']);
  });

  it('partitions shared DirectHertzBeatReaderCache entries by HertzBeatClient instance and filters sensitive field variants', async () => {
    let callsA = 0;
    let callsB = 0;
    const makeFetch = (tag: 'a' | 'b', bump: () => void) => vi.fn<typeof fetch>(async (input) => {
      bump();
      const { pathname } = new URL(String(input));
      if (pathname === '/api/monitor/99') {
        return json({
          code: 0,
          data: {
            monitor: { id: 99, app: 'mysql', name: `mon-${tag}`, status: 1, intervals: tag === 'a' ? 30 : 90 },
            params: [{ field: 'community', paramValue: `cred-${tag}` }],
          },
        });
      }
      if (pathname === '/api/apps/mysql/define') {
        return json({
          code: 0,
          data: {
            app: 'mysql',
            metrics: [{
              name: 'basic',
              priority: 0,
              i18n: { 'zh-CN': `basic-${tag}` },
              fields: [
                { field: 'version', type: 1, label: false },
                { field: 'command_line', type: 1, label: false },
                { field: 'full_command', type: 1, label: false },
                { field: 'process_command', type: 1, label: false },
                { field: 'sql_fulltext', type: 1, label: false },
                { field: 'digest_text', type: 1, label: false },
              ],
            }],
          },
        });
      }
      return new Response('nope', { status: 404 });
    });

    const sharedCache = createDirectHertzBeatReaderCache();
    const clientA = new HertzBeatClient({ origin: 'http://127.0.0.1:1157', auth: { mode: 'token', token: 'a' }, request: makeFetch('a', () => { callsA += 1; }) });
    const clientB = new HertzBeatClient({ origin: 'http://127.0.0.1:1158', auth: { mode: 'token', token: 'b' }, request: makeFetch('b', () => { callsB += 1; }) });

    const [defA, defB, detA, detB] = await Promise.all([
      getAppDefineGroups(clientA, 'mysql', { cache: sharedCache }),
      getAppDefineGroups(clientB, 'mysql', { cache: sharedCache }),
      getCachedMonitorDetail(clientA, 99, { cache: sharedCache }),
      getCachedMonitorDetail(clientB, 99, { cache: sharedCache }),
    ]);

    expect(defA.kind === 'found' && defA.data[0].label).toBe('basic-a');
    expect(defB.kind === 'found' && defB.data[0].label).toBe('basic-b');
    expect(defA.kind === 'found' && defA.data[0].columns.map((c) => c.name)).toEqual(['version']);
    expect(detA.kind === 'found' && detA.data.params[0].paramValue).toBe('cred-a');
    expect(detB.kind === 'found' && detB.data.params[0].paramValue).toBe('cred-b');
    expect(callsA).toBe(2);
    expect(callsB).toBe(2);

    // Repeat reads stay cached per client without cross-talk.
    const repeatA = await getCachedMonitorDetail(clientA, 99, { cache: sharedCache });
    const repeatB = await getCachedMonitorDetail(clientB, 99, { cache: sharedCache });
    expect(repeatA.kind === 'found' && repeatA.data.monitor.intervals).toBe(30);
    expect(repeatB.kind === 'found' && repeatB.data.monitor.intervals).toBe(90);
    expect(callsA).toBe(2);
    expect(callsB).toBe(2);

    // Clearing the shared cache invalidates every client bucket.
    sharedCache.clear();
    await getAppDefineGroups(clientA, 'mysql', { cache: sharedCache });
    await getAppDefineGroups(clientB, 'mysql', { cache: sharedCache });
    expect(callsA).toBe(3);
    expect(callsB).toBe(3);
  });

  it('supports core 1w history with dynamic catalogRevision while keeping native catalogRevision guards and approvedOnly forwarding', async () => {
    const mysqlBinding: HertzBeatBinding = Object.freeze({
      sourceId: 'default',
      resourceKind: 'instance',
      resourceId: 12,
      resourceHost: '192.0.2.12',
      resourcePort: 3306,
      app: 'mysql',
      monitorId: 212,
      monitorRevision: '1970-01-01T00:00:00Z',
      verifiedFromMs: 1_700_000_000_000,
      historyFromMs: 1_700_000_000_000,
      monitorHost: '192.0.2.12',
      monitorPort: 3306,
      monitorInstance: '192.0.2.12:3306',
      managed: true,
    });

    const nowMs = 1_700_604_800_000;
    const sampleTime = nowMs - 60_000;
    let defineCalls = 0;
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/monitor/212') {
        return json({ code: 0, data: { monitor: { id: 212, app: 'mysql', name: 'db', status: 1, intervals: 60 }, params: [] } });
      }
      if (url.pathname === '/api/apps/mysql/define') {
        defineCalls += 1;
        return json({
          code: 0,
          data: {
            app: 'mysql',
            metrics: [
              {
                name: 'status',
                priority: 1,
                i18n: { 'zh-CN': '动态状态组' },
                fields: [{ field: 'threads_connected', type: 0, label: false, i18n: { 'zh-CN': '动态连接线程数' } }],
              },
            ],
          },
        });
      }
      if (url.pathname === `/api/monitor/${encodeURIComponent('192.0.2.12:3306')}/metric/mysql.status.threads_connected`) {
        return json({
          code: 0,
          data: {
            instance: '192.0.2.12:3306',
            app: 'mysql',
            metrics: 'status',
            field: { name: 'threads_connected', type: 0 },
            values: { '{}': [{ time: sampleTime, origin: '4', mean: '4', min: '2', max: '6' }] },
          },
        });
      }
      if (url.pathname === `/api/monitor/${encodeURIComponent('192.0.2.12:3306')}/metric/mysql.database_size.size_bytes`) {
        return json({
          code: 0,
          data: {
            instance: '192.0.2.12:3306',
            app: 'mysql',
            metrics: 'database_size',
            field: { name: 'size_bytes', type: 0 },
            values: { '{}': [{ time: sampleTime, origin: '1024', mean: '1024', min: '1024', max: '1024' }] },
          },
        });
      }
      return new Response('nope', { status: 404 });
    });

    const client = new HertzBeatClient({ origin: 'http://127.0.0.1:1157', auth: { mode: 'token', token: 'fixture' }, request: mockFetch });
    const direct = createDirectHertzBeatReader({ client, sourceId: 'default', bindings: () => [mysqlBinding], now: () => nowMs });
    const metricReader = createHertzBeatMetricReader(direct, () => nowMs);

    // 1. Dynamic profile produces a dynamic catalogRevision distinct from static approvedOnly revision.
    const dynamicProfile = await metricReader.catalog(mysqlBinding, async () => true);
    const approvedProfile = await metricReader.catalog(mysqlBinding, async () => true, { approvedOnly: true });
    expect(dynamicProfile.catalogRevision).not.toBe(approvedProfile.catalogRevision);

    // 2. Core metric 1w rollup succeeds even when caller passes dynamicProfile.catalogRevision.
    const core1w = await metricReader.query(
      mysqlBinding,
      { operation: 'history', metricId: 'mysql.threads.connected', range: '1w', catalogRevision: dynamicProfile.catalogRevision },
      async () => true,
    );
    expect(core1w).toMatchObject({
      operation: 'history',
      metricId: 'mysql.threads.connected',
      status: 'available',
      series: [{ dimension: null, points: [{ time: sampleTime, value: 4, min: 2, max: 6 }] }],
    });

    // 3. Dynamic native.* history still enforces catalogRevision mismatch (throws HertzBeatCatalogChanged).
    await expect(metricReader.query(
      mysqlBinding,
      { operation: 'history', metricId: 'native.status.threads-connected', range: '1w', catalogRevision: approvedProfile.catalogRevision },
      async () => true,
    )).rejects.toThrow(HertzBeatCatalogChanged);

    // 4. Internal approvedOnly native.* history forwards approvedOnly without invoking /define again.
    const callsBeforeApproved = defineCalls;
    const approvedHistory = await metricReader.query(
      mysqlBinding,
      { operation: 'history', metricId: 'native.database-size.size-bytes', range: '1w', catalogRevision: approvedProfile.catalogRevision },
      async () => true,
      { approvedOnly: true },
    );
    expect(approvedHistory).toMatchObject({
      operation: 'history',
      metricId: 'native.database-size.size-bytes',
      status: 'available',
      series: [{ dimension: null, points: [{ time: sampleTime, value: 1024, min: 1024, max: 1024 }] }],
    });
    expect(defineCalls).toBe(callsBeforeApproved);
  });

  it('emits non-app-name sentinel !invalid for malformed __app__ alert labels while keeping valid __app__', async () => {
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/api/alerts') {
        return json({
          code: 0,
          data: {
            content: [
              { id: 1, fingerprint: 'f1', status: 'firing', startAt: 1_700_000_000_000, labels: { __monitor_id__: '501', __app__: true } },
              { id: 2, fingerprint: 'f2', status: 'firing', startAt: 1_700_000_000_000, labels: { __monitor_id__: '502', __app__: 'mysql\n' } },
              { id: 3, fingerprint: 'f3', status: 'firing', startAt: 1_700_000_000_000, labels: { __monitor_id__: '503', __app__: 'redis' } },
            ],
            last: true,
            totalElements: 3,
            number: 0,
            size: 100,
          },
        });
      }
      return new Response('nope', { status: 404 });
    });
    const client = new HertzBeatClient({ origin: 'http://127.0.0.1:1157', auth: { mode: 'token', token: 'fixture' }, request: mockFetch });
    const reader = createDirectHertzBeatReader({ client, sourceId: 'default', bindings: () => [ubuntuBinding] });
    const page = await reader.read('alerts', { page: 0, pageSize: 100 }) as { content: Array<{ labels: Record<string, string> }> };
    expect(page.content.map((row) => row.labels.__app__)).toEqual(['!invalid', '!invalid', 'redis']);
  });
});
