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

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const okData = (data: unknown) => json({ code: 0, data });
const mkClient = (request: typeof fetch, origin = 'http://127.0.0.1:1157', tok = 'fixture') =>
  new HertzBeatClient({ origin, auth: { mode: 'token', token: tok }, request });

const ubuntuBinding: HertzBeatBinding = Object.freeze({
  sourceId: 'default', resourceKind: 'server', resourceId: 7, resourceHost: '192.0.2.70', resourcePort: 22,
  app: 'ubuntu', monitorId: 70, monitorRevision: '1970-01-01T00:00:00Z', verifiedFromMs: 1_700_000_000_000,
  historyFromMs: 1_700_000_000_000, monitorHost: '192.0.2.70', monitorPort: 22, monitorInstance: '192.0.2.70:22', managed: true,
});
const mkMysqlBinding = (resourceId: number, monitorId: number, host = '192.0.2.70'): HertzBeatBinding => Object.freeze({
  ...ubuntuBinding, resourceKind: 'instance', resourceId, resourceHost: host, resourcePort: 3306,
  app: 'mysql', monitorId, monitorHost: host, monitorPort: 3306, monitorInstance: `${host}:3306`,
});
const monDetail = (id: number, app: string, name: string, extra: Record<string, unknown> = {}, params: unknown[] = []) =>
  okData({ monitor: { id, app, name, status: 1, intervals: 60, ...extra }, params });

describe('createDirectHertzBeatReader', () => {
  it('returns 64-hex catalogRevision and stamps boolean history on displayCatalog for ubuntu', async () => {
    const mockFetch = vi.fn<typeof fetch>(async (input) => new URL(String(input)).pathname === '/api/monitor/70'
      ? monDetail(70, 'ubuntu', 'web-node', { instance: '192.0.2.70:22', scheduleType: 'interval', gmtCreate: '2026-12-01T01:02:03Z', gmtUpdate: '2026-12-02T04:05:06Z' },
        [{ field: 'host', paramValue: '192.0.2.70' }, { field: 'port', paramValue: '22' }, { field: 'password', paramValue: '******' }])
      : new Response('nope', { status: 404 }));
    const reader = createDirectHertzBeatReader({ client: mkClient(mockFetch), sourceId: 'default', bindings: () => [ubuntuBinding] });

    const cat = await reader.read('displayCatalog', { monitorId: 70 }) as { catalogRevision: string; summary: Record<string, unknown>; data: Array<{ name: string; columns: Array<{ type: number; history: boolean }> }> };
    expect(cat.catalogRevision).toMatch(/^[0-9a-f]{64}$/u);
    expect(cat.summary).toMatchObject({ id: 70, status: 'up', createdAt: '2026-12-01 01:02:03', updatedAt: '2026-12-02 04:05:06' });
    expect(cat.data.length).toBeGreaterThan(0);
    for (const g of cat.data) for (const c of g.columns) expect(c.history).toBe(c.type === 0);
  });

  it('leniently projects latestGroup by fields[].name and returns null when sample.time < verifiedFromMs', async () => {
    let sampleTime = 1_700_000_050_000;
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/api/monitor/70') return monDetail(70, 'ubuntu', 'web-node', { instance: '192.0.2.70:22' });
      if (pathname === '/api/monitor/70/metrics/cpu') {
        return okData({
          id: 70, app: 'ubuntu', metrics: 'cpu', time: sampleTime,
          fields: [{ name: 'usage', type: 0, label: false, unit: '%' }, { name: 'extra_v2_field', type: 0, label: false, unit: 'count' }],
          valueRows: [{ labels: {}, values: [{ origin: '42.5%' }, { origin: '99' }] }],
        });
      }
      return new Response('nope', { status: 404 });
    });
    const reader = createDirectHertzBeatReader({ client: mkClient(mockFetch), sourceId: 'default', bindings: () => [ubuntuBinding] });

    const fresh = await reader.read('latestGroup', { monitorId: 70, group: 'cpu', approvedOnly: true }) as { data: { group: { columns: Array<{ name: string }> }; sample: { rows: Array<{ values: unknown[] }> } | null } };
    const usageIdx = fresh.data.group.columns.findIndex((c) => c.name === 'usage');
    expect(usageIdx).toBeGreaterThanOrEqual(0);
    expect(fresh.data.sample?.rows[0].values[usageIdx]).toBe(42.5);

    sampleTime = ubuntuBinding.verifiedFromMs - 1;
    expect(((await reader.read('latestGroup', { monitorId: 70, group: 'cpu', approvedOnly: true })) as { data: { sample: unknown } }).data.sample).toBeNull();
  });

  it('invokes onMonitorNotFound only on explicit not_found and never on 503', async () => {
    let mode: 'not_found' | '503' = '503';
    const mockFetch = vi.fn<typeof fetch>(async () => (mode === '503' ? new Response('down', { status: 503 }) : json({ code: 3, data: null })));
    const onNotFound = vi.fn();
    const reader = createDirectHertzBeatReader({ client: mkClient(mockFetch), sourceId: 'default', bindings: () => [ubuntuBinding], onMonitorNotFound: onNotFound });

    await expect(reader.read('monitor', { monitorId: 70 })).rejects.toThrow('HERTZBEAT_READ_UNAVAILABLE');
    expect(onNotFound).not.toHaveBeenCalled();

    mode = 'not_found';
    await expect(reader.read('monitor', { monitorId: 70 })).rejects.toThrow('HERTZBEAT_MONITOR_NOT_FOUND');
    expect(onNotFound).toHaveBeenCalledWith(70);
  });

  it('uses ssh protocol when validating ubuntu.availability alertRule', async () => {
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/api/alert/define/5') return okData({ id: 5, type: 'realtime_metric', expr: 'equals(__app__,"ubuntu") && equals(__metrics__,"basic") && equals(__instance__,"70") && equals(__available__,"down")' });
      if (pathname === '/api/apps/ubuntu/define') return okData({ app: 'ubuntu', metrics: [{ name: 'basic', priority: 0, protocol: 'ssh' }] });
      return new Response('nope', { status: 404 });
    });
    const reader = createDirectHertzBeatReader({
      client: mkClient(mockFetch), sourceId: 'default', bindings: () => [ubuntuBinding], allowMappedAlerts: true,
    });
    await expect(reader.read('alertRule', { ruleId: 5 })).resolves.toEqual({
      id: 5, ruleType: 'realtime_metric', monitorId: 70, app: 'ubuntu', group: 'basic', metricId: 'ubuntu.availability',
    });
  });

  it('loads dynamic define with zh-CN/English fallback, priority sorting, visible/hidden/sensitive filtering, and 60s cache', async () => {
    let nowMs = 1_700_000_000_000;
    let defineCalls = 0;
    let version = 1;
    const mysqlBinding = mkMysqlBinding(12, 120);
    const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/api/monitor/120') return monDetail(120, 'mysql', 'orders-db', { instance: '192.0.2.70:3306' });
      if (pathname === '/api/apps/mysql/define') {
        defineCalls += 1;
        expect(new Headers(init?.headers).get('accept-language')).toBe('zh-CN');
        return okData({
          app: 'mysql',
          metrics: [
            { name: 'status', priority: 2, visible: true, i18n: { 'zh-CN': version === 1 ? '运行状态' : '状态总览', 'en-US': 'Status' }, fields: [{ field: 'uptime', type: 0, label: false, unit: 's', i18n: { 'zh-CN': '运行时长' } }, { field: 'command', type: 1, label: false, i18n: { 'zh-CN': '命令' } }] },
            { name: 'basic', priority: 0, i18n: { 'en-US': 'Basic Info' }, fields: [{ field: 'version', type: 1, label: true, i18n: { 'zh-CN': '   ', 'en-US': 'Version' } }, { field: 'max_connections', type: 0, label: false, unit: '' }] },
            { name: 'cache', priority: 1, visible: false, i18n: { 'zh-CN': '缓存（隐藏）' }, fields: [{ field: 'cache_hits', type: 0, label: false }] },
            { name: 'slow_sql', priority: 3, visible: true, fields: [{ field: 'calls', type: 0, label: false }, { field: 'sql_text', type: 1, label: false }] },
            { name: 'slow_query', priority: 4, visible: true, fields: [{ field: 'sql_id', type: 1, label: false }] },
            { name: 'account_expiry', priority: 5, visible: true, fields: [{ field: 'days_left', type: 0, label: false }] },
            { name: 'session_snapshot', priority: 92, fields: [{ field: 'session_id', type: 1, label: true }] },
            { name: 'workload_rank', priority: 93, fields: [{ field: 'statement_id', type: 1, label: true }] },
            { name: 'database_size', priority: 90, i18n: { 'zh-CN': '库表大小' }, fields: [{ field: 'size_bytes', type: 0, label: false, unit: 'B', i18n: { 'zh-CN': '字节数' } }] },
          ],
        });
      }
      return new Response('nope', { status: 404 });
    });

    const cache = createDirectHertzBeatReaderCache();
    const reader = createDirectHertzBeatReader({ client: mkClient(mockFetch), sourceId: 'default', bindings: () => [mysqlBinding], now: () => nowMs, cache });

    const first = await reader.read('displayCatalog', { monitorId: 120 }) as { catalogRevision: string; data: Array<{ name: string; label: string; columns: Array<Record<string, unknown>> }> };
    expect(first.catalogRevision).toMatch(/^[0-9a-f]{64}$/u);
    expect(first.data.map((g) => g.name)).toEqual(['basic', 'status', 'database_size']);
    expect(first.data[0]).toMatchObject({ name: 'basic', label: 'Basic Info', columns: [{ name: 'version', label: 'Version', unit: null, dimension: true }, { name: 'max_connections', label: '最大连接数', unit: null, dimension: false }] });
    expect(first.data[1]).toMatchObject({ name: 'status', label: '运行状态', columns: [{ name: 'uptime', label: '运行时长', unit: 's' }] });
    for (const hidden of ['slow-sql', 'slow-query', 'account-expiry', 'session-snapshot', 'workload-rank', 'cache']) {
      expect(((await reader.read('latestGroup', { monitorId: 120, group: hidden })) as { data: unknown }).data, hidden).toBeNull();
    }
    expect(defineCalls).toBe(1);

    version = 2;
    nowMs += APP_DEFINE_CACHE_TTL_MS - 1_000;
    expect(((await reader.read('displayCatalog', { monitorId: 120 })) as { catalogRevision: string }).catalogRevision).toBe(first.catalogRevision);
    expect(defineCalls).toBe(1);

    nowMs += 2_000;
    const updated = await reader.read('displayCatalog', { monitorId: 120 }) as { catalogRevision: string; data: Array<{ label: string }> };
    expect(defineCalls).toBe(2);
    expect(updated.catalogRevision).not.toBe(first.catalogRevision);
    expect(updated.data[1].label).toBe('状态总览');
    expect(await reader.read('latestGroup', { monitorId: 120, group: 'status', catalogRevision: first.catalogRevision })).toEqual({ catalogChanged: true });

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
      const { pathname } = new URL(String(input));
      if (pathname === '/api/monitor/70') {
        detailCalls += 1;
        await new Promise((r) => setTimeout(r, 10));
        if (detailStatus !== 200) return new Response('err', { status: detailStatus });
        return monDetail(70, 'ubuntu', 'web-node', { instance: '192.0.2.70:22' }, [{ field: 'host', paramValue: '192.0.2.70' }, { field: 'port', paramValue: '22' }]);
      }
      if (pathname === '/api/apps/ubuntu/define') { defineCalls += 1; return new Response('unavailable', { status: 503 }); }
      const match = /^\/api\/monitor\/70\/metrics\/([^/]+)$/u.exec(pathname);
      if (match) return okData({ id: 70, app: 'ubuntu', metrics: match[1], time: 1_700_000_050_000, fields: [], valueRows: [] });
      return new Response('nope', { status: 404 });
    });

    const reader = createDirectHertzBeatReader({ client: mkClient(mockFetch), sourceId: 'default', bindings: () => [ubuntuBinding], now: () => nowMs });
    await Promise.all(['basic', 'cpu', 'memory', 'disk', 'interface', 'disk-free'].map((group) => reader.read('latestGroup', { monitorId: 70, group })));
    expect(detailCalls).toBe(1);
    expect(defineCalls).toBe(1);

    nowMs += MONITOR_DETAIL_CACHE_TTL_MS - 500;
    await reader.read('latestGroup', { monitorId: 70, group: 'cpu' });
    expect(detailCalls).toBe(1);
    expect(defineCalls).toBe(2);

    await reader.read('monitor', { monitorId: 70 });
    expect(detailCalls).toBe(2);

    nowMs += 1_000;
    detailStatus = 503;
    await expect(reader.read('latestGroup', { monitorId: 70, group: 'cpu' })).rejects.toThrow('HERTZBEAT_READ_UNAVAILABLE');
    detailStatus = 200;
    await reader.read('latestGroup', { monitorId: 70, group: 'cpu' });
    expect(detailCalls).toBe(4);
  });

  it('keeps approvedOnly internal reads (snapshots/reports) on static contract both when define succeeds and fails', async () => {
    const mysqlBinding = mkMysqlBinding(21, 210);
    let defineMode: 'ok' | 'fail' = 'ok';
    let defineCalls = 0;
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/api/monitor/210') return monDetail(210, 'mysql', 'db', { instance: '192.0.2.70:3306' });
      if (pathname === '/api/apps/mysql/define') {
        defineCalls += 1;
        return defineMode === 'fail' ? new Response('down', { status: 500 }) : okData({ app: 'mysql', metrics: [{ name: 'status', priority: 0, fields: [{ field: 'uptime', type: 0, label: false, unit: 's' }] }] });
      }
      if (pathname === '/api/monitor/210/metrics/session_snapshot') {
        return okData({
          id: 210, app: 'mysql', metrics: 'session_snapshot', time: 1_700_000_010_000,
          fields: [{ name: 'session_id', type: 1, label: true }, { name: 'database_name', type: 1, label: false }, { name: 'activity_state', type: 1, label: false }, { name: 'wait_kind', type: 1, label: false }, { name: 'duration_seconds', type: 0, label: false, unit: 's' }],
          valueRows: [{ labels: { session_id: '42' }, values: [{ origin: '42' }, { origin: 'app' }, { origin: 'active' }, { origin: '' }, { origin: '3.5' }] }],
        });
      }
      if (pathname === '/api/monitor/210/metrics/database_size') {
        return okData({ id: 210, app: 'mysql', metrics: 'database_size', time: 1_700_000_010_000, fields: [{ name: 'size_bytes', type: 0, label: false, unit: 'B' }], valueRows: [{ labels: {}, values: [{ origin: '1048576' }] }] });
      }
      return new Response('nope', { status: 404 });
    });

    for (const mode of ['ok', 'fail'] as const) {
      defineMode = mode;
      defineCalls = 0;
      const direct = createDirectHertzBeatReader({ client: mkClient(mockFetch), sourceId: 'default', bindings: () => [mysqlBinding], now: () => 1_700_000_020_000 });
      const metricReader = createHertzBeatMetricReader(direct, () => 1_700_000_020_000);

      const profile = await metricReader.catalog(mysqlBinding, async () => true, { approvedOnly: true });
      expect(profile.groups.some((g) => g.id === 'session-snapshot')).toBe(true);
      expect(profile.groups.some((g) => g.id === 'workload-rank')).toBe(true);
      expect(await metricReader.query(mysqlBinding, { operation: 'latest-group', metricId: 'session-snapshot', catalogRevision: profile.catalogRevision }, async () => true, { approvedOnly: true }))
        .toMatchObject({ operation: 'latest-group', status: 'available', rows: [{ dimension: '42', values: ['42', 'app', 'active', '', 3.5] }] });
      expect(await metricReader.query(mysqlBinding, { operation: 'latest-group', metricId: 'database-size', catalogRevision: profile.catalogRevision }, async () => true, { approvedOnly: true }))
        .toMatchObject({ operation: 'latest-group', status: 'available', rows: [{ dimension: null, values: [1048576] }] });
      expect(defineCalls).toBe(0);
    }
  });

  it('enforces ALLOWED_HERTZBEAT_APPS at the direct-reader boundary while reusable helpers accept Tier 2 safe apps', async () => {
    const cache = createDirectHertzBeatReaderCache();
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/api/monitor/300') return monDetail(300, 'redis', 'cache');
      if (pathname === '/api/apps/redis/define') return okData({ app: 'redis', metrics: [{ name: 'server', priority: 0, fields: [{ field: 'redis_version', type: 1, label: false }] }] });
      return new Response('nope', { status: 404 });
    });
    const client = mkClient(mockFetch);
    const badBinding = { ...ubuntuBinding, monitorId: 300, app: 'redis' as HertzBeatBinding['app'] };
    const reader = createDirectHertzBeatReader({ client, sourceId: 'default', bindings: () => [badBinding], cache });

    await expect(reader.read('displayCatalog', { monitorId: 300 })).rejects.toThrow('HERTZBEAT_READ_UNAVAILABLE');
    expect(mockFetch.mock.calls.some(([input]) => String(input).includes('/api/apps/redis/define'))).toBe(false);

    expect(await getAppDefineGroups(client, 'redis', { cache })).toMatchObject({ kind: 'found', data: [{ name: 'server', priority: 0, visible: true }] });
    expect((await getCachedMonitorDetail(client, 300, { cache })).kind).toBe('found');
    expect(mockFetch.mock.calls.filter(([input]) => String(input).includes('/api/monitor/300'))).toHaveLength(1);
  });

  it('falls back to static catalog on malformed define or app mismatch, honors all-hidden define, and drops in-flight results across cache.clear()', async () => {
    let definePayload: unknown = { app: 'other', metrics: [{ name: 'basic', fields: [{ field: 'x', type: 0 }] }] };
    let holdFirst = false;
    let releaseFirst!: () => void;
    let defineCalls = 0;
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/api/monitor/70') return monDetail(70, 'ubuntu', 'node');
      if (pathname === '/api/apps/ubuntu/define') {
        defineCalls += 1;
        const payload = definePayload;
        if (holdFirst && defineCalls === 4) await new Promise<void>((r) => { releaseFirst = r; });
        return okData(payload);
      }
      return new Response('nope', { status: 404 });
    });
    const cache = createDirectHertzBeatReaderCache();
    const reader = createDirectHertzBeatReader({ client: mkClient(mockFetch), sourceId: 'default', bindings: () => [ubuntuBinding], cache });
    const readNames = async () => ((await reader.read('displayCatalog', { monitorId: 70 })) as { data: Array<{ name: string }> }).data.map((g) => g.name);

    expect(await readNames()).toContain('cpu');
    definePayload = { app: 'ubuntu', metrics: [] };
    expect(await readNames()).toContain('cpu');
    definePayload = { app: 'ubuntu', metrics: [{ name: 'cpu', visible: false, fields: [{ field: 'usage', type: 0 }] }] };
    expect(await readNames()).toEqual([]);

    cache.clear();
    holdFirst = true;
    definePayload = { app: 'ubuntu', metrics: [{ name: 'old_group', fields: [{ field: 'v', type: 0 }] }] };
    const inFlight = readNames();
    await vi.waitFor(() => expect(releaseFirst).toBeTypeOf('function'));
    cache.clear();
    definePayload = { app: 'ubuntu', metrics: [{ name: 'new_group', fields: [{ field: 'v', type: 0 }] }] };
    const fresh = await readNames();
    releaseFirst();
    await inFlight;
    expect(fresh).toEqual(['new_group']);
    expect(await readNames()).toEqual(['new_group']);
  });

  it('partitions shared DirectHertzBeatReaderCache entries by HertzBeatClient instance and filters sensitive field variants', async () => {
    let [callsA, callsB] = [0, 0];
    const mkFetch = (tag: 'a' | 'b', bump: () => void) => vi.fn<typeof fetch>(async (input) => {
      bump();
      const { pathname } = new URL(String(input));
      if (pathname === '/api/monitor/99') return monDetail(99, 'mysql', `mon-${tag}`, { intervals: tag === 'a' ? 30 : 90 }, [{ field: 'community', paramValue: `cred-${tag}` }]);
      if (pathname === '/api/apps/mysql/define') {
        return okData({
          app: 'mysql',
          metrics: [{
            name: 'basic', priority: 0, i18n: { 'zh-CN': `basic-${tag}` },
            fields: ['version', 'command_line', 'full_command', 'process_command', 'sql_fulltext', 'digest_text'].map((field) => ({ field, type: 1, label: false })),
          }],
        });
      }
      return new Response('nope', { status: 404 });
    });

    const sharedCache = createDirectHertzBeatReaderCache();
    const clientA = mkClient(mkFetch('a', () => { callsA += 1; }), 'http://127.0.0.1:1157', 'a');
    const clientB = mkClient(mkFetch('b', () => { callsB += 1; }), 'http://127.0.0.1:1158', 'b');

    const [defA, defB, detA, detB] = await Promise.all([
      getAppDefineGroups(clientA, 'mysql', { cache: sharedCache }), getAppDefineGroups(clientB, 'mysql', { cache: sharedCache }),
      getCachedMonitorDetail(clientA, 99, { cache: sharedCache }), getCachedMonitorDetail(clientB, 99, { cache: sharedCache }),
    ]);
    expect(defA.kind === 'found' && defA.data[0].label).toBe('basic-a');
    expect(defB.kind === 'found' && defB.data[0].label).toBe('basic-b');
    expect(defA.kind === 'found' && defA.data[0].columns.map((c) => c.name)).toEqual(['version']);
    expect(detA.kind === 'found' && detA.data.params[0].paramValue).toBe('cred-a');
    expect(detB.kind === 'found' && detB.data.params[0].paramValue).toBe('cred-b');
    expect([callsA, callsB]).toEqual([2, 2]);

    const [repA, repB] = await Promise.all([getCachedMonitorDetail(clientA, 99, { cache: sharedCache }), getCachedMonitorDetail(clientB, 99, { cache: sharedCache })]);
    expect(repA.kind === 'found' && repA.data.monitor.intervals).toBe(30);
    expect(repB.kind === 'found' && repB.data.monitor.intervals).toBe(90);
    expect([callsA, callsB]).toEqual([2, 2]);

    sharedCache.clear();
    await Promise.all([getAppDefineGroups(clientA, 'mysql', { cache: sharedCache }), getAppDefineGroups(clientB, 'mysql', { cache: sharedCache })]);
    expect([callsA, callsB]).toEqual([3, 3]);
  });

  it('supports core 1w history with dynamic catalogRevision while keeping native catalogRevision guards and approvedOnly forwarding', async () => {
    const mysqlBinding = mkMysqlBinding(12, 212, '192.0.2.12');
    const nowMs = 1_700_604_800_000;
    const sampleTime = nowMs - 60_000;
    let defineCalls = 0;
    const encInst = encodeURIComponent('192.0.2.12:3306');
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/api/monitor/212') return monDetail(212, 'mysql', 'db');
      if (pathname === '/api/apps/mysql/define') {
        defineCalls += 1;
        return okData({ app: 'mysql', metrics: [{ name: 'status', priority: 1, i18n: { 'zh-CN': '动态状态组' }, fields: [{ field: 'threads_connected', type: 0, label: false, i18n: { 'zh-CN': '动态连接线程数' } }] }] });
      }
      if (pathname === `/api/monitor/${encInst}/metric/mysql.status.threads_connected`) {
        return okData({ instance: '192.0.2.12:3306', app: 'mysql', metrics: 'status', field: { name: 'threads_connected', type: 0 }, values: { '{}': [{ time: sampleTime, origin: '4', mean: '4', min: '2', max: '6' }] } });
      }
      if (pathname === `/api/monitor/${encInst}/metric/mysql.database_size.size_bytes`) {
        return okData({ instance: '192.0.2.12:3306', app: 'mysql', metrics: 'database_size', field: { name: 'size_bytes', type: 0 }, values: { '{}': [{ time: sampleTime, origin: '1024', mean: '1024', min: '1024', max: '1024' }] } });
      }
      return new Response('nope', { status: 404 });
    });

    const direct = createDirectHertzBeatReader({ client: mkClient(mockFetch), sourceId: 'default', bindings: () => [mysqlBinding], now: () => nowMs });
    const metricReader = createHertzBeatMetricReader(direct, () => nowMs);

    const dynamicProfile = await metricReader.catalog(mysqlBinding, async () => true);
    const approvedProfile = await metricReader.catalog(mysqlBinding, async () => true, { approvedOnly: true });
    expect(dynamicProfile.catalogRevision).not.toBe(approvedProfile.catalogRevision);

    expect(await metricReader.query(mysqlBinding, { operation: 'history', metricId: 'mysql.threads.connected', range: '1w', catalogRevision: dynamicProfile.catalogRevision }, async () => true))
      .toMatchObject({ operation: 'history', metricId: 'mysql.threads.connected', status: 'available', series: [{ dimension: null, points: [{ time: sampleTime, value: 4, min: 2, max: 6 }] }] });

    await expect(metricReader.query(mysqlBinding, { operation: 'history', metricId: 'native.status.threads-connected', range: '1w', catalogRevision: approvedProfile.catalogRevision }, async () => true))
      .rejects.toThrow(HertzBeatCatalogChanged);

    const callsBeforeApproved = defineCalls;
    expect(await metricReader.query(mysqlBinding, { operation: 'history', metricId: 'native.database-size.size-bytes', range: '1w', catalogRevision: approvedProfile.catalogRevision }, async () => true, { approvedOnly: true }))
      .toMatchObject({ operation: 'history', metricId: 'native.database-size.size-bytes', status: 'available', series: [{ dimension: null, points: [{ time: sampleTime, value: 1024, min: 1024, max: 1024 }] }] });
    expect(defineCalls).toBe(callsBeforeApproved);
  });

  it('emits non-app-name sentinel !invalid for malformed __app__ and slide_owner alert labels while keeping valid values', async () => {
    const mockFetch = vi.fn<typeof fetch>(async (input) => new URL(String(input)).pathname === '/api/alerts'
      ? okData({
        content: [
          { id: 1, fingerprint: 'f1', status: 'firing', startAt: 1_700_000_000_000, labels: { __monitor_id__: '501', __app__: true, slide_owner: true } },
          { id: 2, fingerprint: 'f2', status: 'firing', startAt: 1_700_000_000_000, labels: { __monitor_id__: '502', __app__: 'mysql\n', slide_owner: 'bad\nowner' } },
          { id: 3, fingerprint: 'f3', status: 'firing', startAt: 1_700_000_000_000, labels: { __monitor_id__: '503', __app__: 'redis', slide_owner: '64c83720-1f8d-4465-8586-9305253315ee' } },
        ],
        last: true, totalElements: 3, number: 0, size: 100,
      })
      : new Response('nope', { status: 404 }));
    const reader = createDirectHertzBeatReader({ client: mkClient(mockFetch), sourceId: 'default', bindings: () => [ubuntuBinding] });
    const page = await reader.read('alerts', { page: 0, pageSize: 100 }) as { content: Array<{ labels: Record<string, string> }> };
    expect(page.content.map((row) => row.labels.__app__)).toEqual(['!invalid', '!invalid', 'redis']);
    expect(page.content.map((row) => row.labels.slide_owner)).toEqual(['!invalid', '!invalid', '64c83720-1f8d-4465-8586-9305253315ee']);
  });

  it('verifies global realtime_metric, periodic_metric (PromQL), and rejects identity label spoofing in alertRule reads', async () => {
    const rules = new Map<number, Record<string, unknown>>([
      [47, { id: 47, type: 'realtime_metric', expr: 'equals(__app__,"centos") && equals(__metrics__,"disk_free") && usage > 80 && equals(mounted,"/")', labels: { rule_code: 'CTO-DISK-W', severity: 'warning' } }],
      [29, { id: 29, type: 'realtime_metric', expr: '__app__ == "linux" && __metrics__ == "memory" && usage > 80', labels: { severity: 'warning' } }],
      [30, { id: 30, type: 'realtime_metric', expr: 'equals(__app__,"mysql") && equals(__metrics__,"status") && equals(__instance__,"101") && threads_connected > 200', labels: {} }],
      [31, { id: 31, type: 'realtime_metric', expr: 'equals(__app__,"centos") && equals(__metrics__,"disk_free") && equals(mounted,"/usage") && available < 10', labels: {} }],
      [51, { id: 51, type: 'periodic_metric', expr: '# benign comment\nlinux_disk_free_usage{alias="root"} > 80', labels: { severity: 'warning' } }],
      [60, { id: 60, type: 'realtime_metric', expr: 'equals(__app__,"linux") && usage > 80', labels: { slide_owner: 'spoofed-uuid' } }],
      [61, { id: 61, type: 'realtime_metric', expr: 'equals(__app__,"linux") && usage > 80', labels: [{ name: 'instance', value: '10.0.0.1:22' }] }],
      [62, { id: 62, type: 'periodic_metric', expr: 'label_replace(up, "slide_owner", "victim-uuid", "", "")', labels: {} }],
      [63, { id: 63, type: 'realtime_metric', expr: 'equals(__app__,"linux") && (__labels__.slide_owner = "victim")', labels: {} }],
      [64, { id: 64, type: 'periodic_metric', expr: 'label_join(up, "instance", "10.0.0.1:3306", "_a", "_b")', labels: {} }],
      [65, { id: 65, type: 'periodic_metric', expr: 'label_replace # sneaky comment\n (up, "slide\\x5fowner", "victim", "", "")', labels: {} }],
      [66, { id: 66, type: 'periodic_metric', expr: 'label_del(up, "slide_owner")', labels: {} }],
      [67, { id: 67, type: 'periodic_metric', expr: 'label_set(up, "instance", "10.0.0.1:22")', labels: {} }],
      [68, { id: 68, type: 'periodic_metric', expr: 'vector(1) > 0', labels: {} }],
      [69, { id: 69, type: 'periodic_metric', expr: 'alias(up, "spoofed")', labels: {} }],
    ]);
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const m = /^\/api\/alert\/define\/(\d+)$/u.exec(new URL(String(input)).pathname);
      if (m && rules.has(Number(m[1]))) return okData(rules.get(Number(m[1])));
      if (new URL(String(input)).pathname === '/api/alerts') {
        return okData({
          content: [{ id: 9, fingerprint: 'f9', status: 'firing', startAt: 1_700_000_000_000, labels: { __SOURCE__: 'external', slide_owner: 'leak' } }],
          last: true, totalElements: 1, number: 0, size: 100,
        });
      }
      return new Response('nope', { status: 404 });
    });
    const reader = createDirectHertzBeatReader({ client: mkClient(mockFetch), sourceId: 'default', bindings: () => [ubuntuBinding], allowMappedAlerts: true });

    expect(await reader.read('alertRule', { ruleId: 47 })).toEqual({
      id: 47, ruleType: 'realtime_metric', app: 'centos', monitorId: null, group: 'disk_free', metricId: 'linux.disk.usage-by-mount',
    });
    expect(await reader.read('alertRule', { ruleId: 29 })).toEqual({
      id: 29, ruleType: 'realtime_metric', app: 'linux', monitorId: null, group: 'memory', metricId: 'linux.memory.usage',
    });
    expect(await reader.read('alertRule', { ruleId: 30 })).toEqual({
      id: 30, ruleType: 'realtime_metric', app: 'mysql', monitorId: 101, group: 'status', metricId: 'mysql.threads.connected',
    });
    expect(await reader.read('alertRule', { ruleId: 31 })).toEqual({
      id: 31, ruleType: 'realtime_metric', app: 'centos', monitorId: null, group: 'disk_free', metricId: null,
    });
    expect(await reader.read('alertRule', { ruleId: 51 })).toEqual({
      id: 51, ruleType: 'periodic_metric', app: null, monitorId: null, group: null, metricId: null,
    });
    for (const badId of [60, 61, 62, 63, 64, 65, 66, 67, 68, 69]) {
      await expect(reader.read('alertRule', { ruleId: badId }), `rule ${badId}`).rejects.toThrow('HERTZBEAT_READ_UNAVAILABLE');
    }
    const extPage = await reader.read('alerts', { page: 0, pageSize: 100 }) as { content: Array<{ labels: Record<string, string> }> };
    expect(extPage.content[0].labels).toEqual({});
  });

  it('redacts monitor card name when it embeds binding ownerKey or its 12-char prefix', async () => {
    const ownerUuid = '64c83720-1f8d-4465-8586-9305253315ee';
    const ownedBinding = { ...ubuntuBinding, ownerKey: ownerUuid };
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/api/monitor/70') return monDetail(70, 'ubuntu', 'slide-srv-64c83720-1f8');
      if (pathname === '/api/apps/ubuntu/define') return okData({ app: 'ubuntu', metrics: [{ name: 'cpu', fields: [{ field: 'usage', type: 0 }] }] });
      return new Response('nope', { status: 404 });
    });
    const reader = createDirectHertzBeatReader({ client: mkClient(mockFetch), sourceId: 'default', bindings: () => [ownedBinding] });
    const res = await reader.read('displayCatalog', { monitorId: 70 }) as { summary: { name: string | null } };
    expect(res.summary.name).toBeNull();
  });
});
