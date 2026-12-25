import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToolRegistry } from '@slide/agent-core';
import type { ActorContext } from '../../auth/actor-context.js';
import { recordVerifiedCredential } from '../../auth/chat-credential.js';
import { ChatExecution, guardedChatTools, withChatExecution } from '../../auth/chat-execution.js';
import { HertzBeatClient } from '../../monitoring/hertzbeat/client.js';
import { createDirectHertzBeatReaderCache } from '../../monitoring/hertzbeat/direct-reader.js';
import { HertzBeatTier2Service, type Tier2RuntimeSource } from '../../monitoring/hertzbeat/tier2-service.js';
import { createTestActor } from '../../../tests/helpers/index.js';
import { normalizeToolResult, type AnyAgentTool, type PolicyDecision } from '../types.js';
import { createQueryTier2MonitorTool, type Tier2ToolService } from './query_tier2_monitor.js';

const NOW_MS = 1_700_604_800_000;
const okData = (data: unknown) => new Response(JSON.stringify({ code: 0, data }), { status: 200, headers: { 'content-type': 'application/json' } });
const mkActor = (overrides: Partial<ActorContext> = {}): ActorContext => Object.freeze(createTestActor({
  userId: 10, username: 'ops-user', roles: ['viewer'], permissions: ['metric:view'], requestId: 'tier2-tool-test', ...overrides,
}));
const mkStubSvc = (overrides: Partial<Tier2ToolService> = {}): Tier2ToolService => ({
  getSummary: vi.fn(), listMonitors: vi.fn(), inspectMonitorGroupsForTool: vi.fn(),
  queryMonitorRealtimeGroupForTool: vi.fn(), queryMonitorHistoryGroupForTool: vi.fn(), ...overrides,
});
function createRuntime(request: typeof fetch): Tier2RuntimeSource {
  const client = new HertzBeatClient({ origin: 'http://127.0.0.1:1157', auth: { mode: 'token', token: 'fixture-token' }, request });
  const readCache = createDirectHertzBeatReaderCache();
  return {
    resolve: async () => ({
      mode: 'db', sourceId: 'hb-tier2-tool', allowedMonitorHosts: [], client, readCache,
      reader: { read: async () => { throw new Error('unused'); } },
      createReader: () => ({ read: async () => { throw new Error('unused'); } }),
      bindings: async () => [],
    }),
  };
}

async function runInChat(tool: AnyAgentTool, args: Record<string, unknown>, actor: ActorContext, charLimit?: number) {
  const verified = recordVerifiedCredential(actor, 'fixture', Date.now() / 1000 + 60);
  const scope = new ChatExecution(verified, 'tier2-chat-session', 'tier2-chat-run', async () => undefined);
  const registry = new ToolRegistry();
  const policyDecision: PolicyDecision = { allow: true, reasonCode: 'ALLOW', actor: { userId: verified.userId, username: verified.username, roles: verified.roles }, tool: tool.name, resource: { type: 'none' }, requestId: verified.requestId };
  registry.register({
    name: tool.name, description: tool.description, parameters: tool.parameters, readOnly: true, concurrencySafe: true, exclusive: false,
    execute: async (params) => ({ ...normalizeToolResult(await tool.handler(params, { actor: verified, policyDecision }), tool.name), policyDecision }),
  });
  try { return await withChatExecution(scope, () => guardedChatTools(registry, charLimit).execute(tool.name, args)); } finally { scope.release(); }
}

describe('query_tier2_monitor tool', () => {
  afterEach(() => vi.restoreAllMocks());

  it('enforces authentication, OR permissions, and rejects service and resource-bounded actors', async () => {
    const stubService = mkStubSvc({
      getSummary: vi.fn(async () => ({
        configured: true, total: 1, available: 1, unavailable: 0, paused: 0,
        categories: [{ category: 'cache', total: 1, available: 1, unavailable: 0, paused: 0 }],
        apps: [{ app: 'redis', category: 'cache', total: 1, available: 1, unavailable: 0, paused: 0 }],
      })),
    });
    const tool = createQueryTier2MonitorTool(stubService);

    expect(await tool.handler({ mode: 'summary' })).toMatchObject({ success: false, errorCode: 'AUTH_REQUIRED' });
    for (const denied of [
      mkActor({ permissions: ['alert:view', 'network_devices:view'] }),
      mkActor({ principalKind: 'service', roles: ['admin'], permissions: ['admin:*'] }),
      mkActor({ permissions: ['metric:view'], resourceBoundary: { instanceIds: [1], serverIds: [], networkDeviceIds: [] } }),
    ]) expect(await tool.handler({ mode: 'summary' }, { actor: denied })).toMatchObject({ success: false, errorCode: 'FORBIDDEN' });
    expect(stubService.getSummary).not.toHaveBeenCalled();

    for (const permissions of [['metric:view'], ['config:view'], ['admin:*']]) {
      expect(await tool.handler({ mode: 'summary' }, { actor: mkActor({ permissions }) })).toMatchObject({ success: true, data: { source: 'hertzbeat', total: 1 } });
    }
    expect(stubService.getSummary).toHaveBeenCalledTimes(3);
  });

  it('validates arguments, rejects Tier 1 apps, and reports HERTZBEAT_NOT_ENABLED', async () => {
    const tool = createQueryTier2MonitorTool(new HertzBeatTier2Service({ resolve: async () => null }, () => NOW_MS));
    const actor = mkActor();
    for (const [args, errorCode] of [
      [{ mode: 'summary' }, 'HERTZBEAT_NOT_ENABLED'],
      [{ mode: 'list', app: 'mysql' }, 'TIER1_USE_QUERY_METRICS'],
      [{ mode: 'list', app: 'ubuntu' }, 'TIER1_USE_QUERY_METRICS'],
      [{ mode: 'list', category: '../etc' }, 'INVALID_ARGUMENTS'],
      [{ mode: 'list', keyword: 'bad\nctrl' }, 'INVALID_ARGUMENTS'],
      [{ mode: 'groups' }, 'INVALID_ARGUMENTS'],
      [{ mode: 'metrics', monitorId: 501 }, 'INVALID_ARGUMENTS'],
      [{ mode: 'metrics', monitorId: 501, metricGroup: 'stats', kind: 'history' }, 'INVALID_ARGUMENTS'],
      [{ mode: 'metrics', monitorId: 501, metricGroup: 'stats', kind: 'history', fields: ['a', 'b', 'c', 'd', 'e'] }, 'INVALID_ARGUMENTS'],
      [{ mode: 'summary', extraField: true }, 'INVALID_ARGUMENTS'],
    ] as const) {
      expect(await tool.handler(args, { actor })).toMatchObject({ success: false, errorCode });
    }
  });

  it('executes summary, list, groups, realtime metrics, and history metrics end-to-end without leaking params or raw instance', async () => {
    const rawSecret = ['sup', 'erS3cr', 'etVal'].join('');
    const rawInstance = ['https://', 'probe', ':', rawSecret, '@api.internal:8443/health?auth=', rawSecret].join('');
    const textCellSecret = ['connect ', 'https://', 'ops', ':', rawSecret, '@cache.internal:6379/?', 'token', '=', rawSecret].join('');
    const longNote = 'x'.repeat(400);
    let peerMode: 'unique' | 'ambiguous' | 'blank' = 'unique';
    const historyCalls: string[] = [];

    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/summary') {
        return okData({ apps: [{ app: 'mysql', category: 'db', size: 3, availableSize: 3, unAvailableSize: 0, unManageSize: 0 }, { app: 'redis', category: 'cache', size: 2, availableSize: 2, unAvailableSize: 0, unManageSize: 0 }, { app: 'website', category: 'service', size: 1, availableSize: 0, unAvailableSize: 1, unManageSize: 0 }] });
      }
      if (url.pathname === '/api/monitors') {
        if (url.searchParams.get('app') === 'redis' && peerMode === 'ambiguous') {
          return okData({ content: [{ id: 501, app: 'redis', name: 'cache-primary', instance: rawInstance, status: 1 }, { id: 509, app: 'redis', name: 'cache-dup', instance: rawInstance, status: 1 }], last: true, totalElements: 2 });
        }
        const allRows = [
          { id: 10, app: 'mysql', name: 'tier1-db', instance: '10.0.0.10:3306', status: 1 },
          { id: 501, app: 'redis', name: 'cache-primary', instance: rawInstance, status: 1, intervals: 60, labels: { env: 'prod', [['api', 'key'].join('_')]: rawSecret } },
          { id: 502, app: 'website', name: 'portal-check', instance: 'https://portal.internal', status: 2, intervals: 30 },
        ];
        const filterApp = url.searchParams.get('app');
        const content = filterApp ? allRows.filter((r) => r.app === filterApp) : allRows;
        return okData({ content, last: true, totalElements: content.length });
      }
      if (url.pathname === '/api/monitor/10') return okData({ monitor: { id: 10, app: 'mysql', name: 'tier1-db', instance: '10.0.0.10:3306', status: 1, intervals: 60 }, params: [{ field: 'password', paramValue: rawSecret }] });
      if (url.pathname === '/api/monitor/503') return okData({ monitor: { id: 503, app: 'redis', name: 'cache-blank-instance', instance: '   ', status: 1, intervals: 60 }, params: [] });
      if (url.pathname === '/api/monitor/501') {
        return okData({
          monitor: { id: 501, app: 'redis', name: 'cache-primary', instance: rawInstance, status: 1, intervals: 60, labels: { env: 'prod', [['auth', 'token'].join('_')]: rawSecret } },
          params: [{ field: 'host', paramValue: '10.0.0.51' }, { field: 'password', paramValue: rawSecret }],
        });
      }
      if (url.pathname === '/api/apps/redis/define') {
        return okData({
          app: 'redis', category: 'cache',
          metrics: [
            {
              name: 'stats', priority: 0, visible: true, i18n: { 'zh-CN': '统计指标' },
              fields: [
                { field: 'node', type: 1, label: true, i18n: { 'zh-CN': '节点' } },
                { field: 'connected_clients', type: 0, label: false, unit: 'count', i18n: { 'zh-CN': '连接数' } },
                { field: 'used_memory_ratio', type: 0, label: false, unit: '%', i18n: { 'zh-CN': '内存占比' } },
                { field: 'note', type: 1, label: false, i18n: { 'zh-CN': '说明' } },
                { field: 'auth_secret', type: 1, label: false },
              ],
            },
            { name: 'hidden_internal', priority: 1, visible: false, fields: [{ field: 'secret_val', type: 1, label: false }] },
          ],
        });
      }
      if (url.pathname === '/api/monitor/501/metrics/stats') {
        return okData({
          id: 501, app: 'redis', metrics: 'stats', time: NOW_MS - 5_000,
          fields: [{ name: 'node', type: 1, label: true }, { name: 'connected_clients', type: 0, label: false, unit: 'count' }, { name: 'used_memory_ratio', type: 0, label: false, unit: '%' }, { name: 'note', type: 1, label: false }],
          valueRows: [
            { labels: { node: 'primary' }, values: [{ origin: 'primary' }, { origin: '42' }, { origin: '61.5%' }, { origin: textCellSecret }] },
            { labels: { node: 'replica' }, values: [{ origin: 'replica' }, { origin: '18' }, { origin: '50%' }, { origin: longNote }] },
          ],
        });
      }
      if (url.pathname === `/api/monitor/${encodeURIComponent(rawInstance)}/metric/redis.stats.connected_clients`) {
        historyCalls.push(`${url.searchParams.get('history')}:${url.searchParams.get('interval')}`);
        const interval = url.searchParams.get('interval') === 'true';
        return okData({
          instance: rawInstance, app: 'redis', metrics: 'stats', field: { name: 'connected_clients', type: 0 },
          values: { '{"node":"primary"}': [interval ? { time: NOW_MS - 3_600_000, mean: '40', min: '35', max: '48' } : { time: NOW_MS - 60_000, origin: '42' }] },
        });
      }
      return new Response('not found', { status: 404 });
    });

    const tool = createQueryTier2MonitorTool(new HertzBeatTier2Service(createRuntime(mockFetch), () => NOW_MS));
    const actor = mkActor();

    expect(await tool.handler({ mode: 'summary', limit: 1, offset: 0 }, { actor })).toMatchObject({
      success: true, data: { total: 3, total_apps: 2, next_offset: 1, apps: [{ app: 'redis', category: 'cache', total: 2 }] },
    });

    expect(await tool.handler({ mode: 'list', keyword: rawSecret }, { actor })).toMatchObject({ success: true, data: { total: 0, items: [] } });
    const listRes = await tool.handler({ mode: 'list', keyword: 'cache-primary' }, { actor });
    expect(listRes).toMatchObject({ success: true, data: { total: 1, items: [{ id: 501, app: 'redis', name: 'cache-primary', instance: 'https://api.internal:8443/health' }] } });
    expect(JSON.stringify(listRes)).not.toContain(rawSecret);

    expect(await tool.handler({ mode: 'groups', monitorId: 10 }, { actor })).toMatchObject({ success: false, errorCode: 'TIER1_USE_QUERY_METRICS' });
    const groupsRes = await tool.handler({ mode: 'groups', monitorId: 501 }, { actor });
    expect(groupsRes).toMatchObject({ success: true, data: { total: 1, groups: [{ id: 'stats', name: 'stats', fieldCount: 4, metricNames: ['node', 'connected_clients', 'used_memory_ratio', 'note'] }] } });
    for (const hidden of [rawSecret, 'hidden_internal', 'params']) expect(JSON.stringify(groupsRes)).not.toContain(hidden);

    expect(await tool.handler({ mode: 'metrics', monitorId: 501, metricGroup: 'hidden_internal' }, { actor })).toMatchObject({ success: false, errorCode: 'HERTZBEAT_METRIC_UNAVAILABLE' });

    const realtimeRes = await tool.handler({ mode: 'metrics', monitorId: 501, metricGroup: 'stats', kind: 'realtime', fields: ['connected_clients', 'note'] }, { actor });
    expect(realtimeRes).toMatchObject({ success: true, data: { kind: 'realtime', status: 'available', totalRows: 2, columns: [{ name: 'connected_clients', type: 'number' }, { name: 'note', type: 'text' }] } });
    const realtimeData = realtimeRes.data as { rows: Array<{ values: unknown[] }> };
    expect(realtimeData.rows[0].values[0]).toBe(42);
    expect(String(realtimeData.rows[1].values[1]).length).toBe(256);
    expect(JSON.stringify(realtimeRes)).not.toContain(rawSecret);

    expect(await tool.handler({ mode: 'metrics', monitorId: 501, metricGroup: 'stats', kind: 'history', fields: ['note'] }, { actor })).toMatchObject({ success: false, errorCode: 'INVALID_ARGUMENTS' });

    const hist1h = await tool.handler({ mode: 'metrics', monitorId: 501, metricGroup: 'stats', kind: 'history', fields: ['connected_clients'], period: '1h' }, { actor });
    expect(hist1h).toMatchObject({ success: true, data: { kind: 'history', period: '1h', metrics: [{ name: 'connected_clients', status: 'available', series: [{ dimension: 'primary', points: [{ time: NOW_MS - 60_000, value: 42 }] }] }] } });
    expect(JSON.stringify(hist1h)).not.toContain(rawSecret);

    expect(await tool.handler({ mode: 'metrics', monitorId: 501, metricGroup: 'stats', kind: 'history', fields: ['connected_clients'], period: '7d' }, { actor })).toMatchObject({
      success: true, data: { period: '7d', metrics: [{ series: [{ points: [{ time: NOW_MS - 3_600_000, value: 40, min: 35, max: 48 }] }] }] },
    });
    expect(historyCalls).toEqual(['1h:false', '1W:true']);

    peerMode = 'ambiguous';
    expect(await tool.handler({ mode: 'metrics', monitorId: 501, metricGroup: 'stats', kind: 'history', fields: ['connected_clients'] }, { actor })).toMatchObject({ success: false, errorCode: 'TIER2_HISTORY_KEY_AMBIGUOUS' });
    expect(await tool.handler({ mode: 'metrics', monitorId: 503, metricGroup: 'stats', kind: 'history', fields: ['connected_clients'] }, { actor })).toMatchObject({ success: false, errorCode: 'TIER2_HISTORY_UNAVAILABLE' });
  });

  it('downsamples oversized history in chat mode via representativePoints and rejects unshrinkable payloads with TIER2_MONITOR_RESULT_TOO_LARGE', async () => {
    const basePoints = Array.from({ length: 180 }, (_, idx) => ({
      time: NOW_MS - (180 - idx) * 60_000, value: idx === 40 ? 95 : idx === 90 ? 5 : 50, min: idx === 20 ? 1 : 45, max: idx === 60 ? 99 : 55,
    }));
    const tool = createQueryTier2MonitorTool(mkStubSvc({
      queryMonitorHistoryGroupForTool: vi.fn(async () => ({
        monitor: { id: 501, app: 'redis', category: 'cache', name: 'cache-primary', instance: '10.0.0.51:6379', status: 'up' as const, intervals: 60, labels: [], updatedAt: '2026-12-21 12:00:00' },
        group: { id: 'stats', name: 'stats', label: '统计指标', priority: 0, visible: true, columns: [] },
        period: '7d' as const,
        metrics: [{ id: 'connected-clients', name: 'connected_clients', label: '连接数', unit: 'count', status: 'available' as const, series: Array.from({ length: 4 }, (_, s) => ({ dimension: `shard-${s}`, points: basePoints })) }],
      })),
    }));
    const actor = mkActor();
    const args = { mode: 'metrics', monitorId: 501, metricGroup: 'stats', kind: 'history', fields: ['connected_clients'], period: '7d' };

    const downsampled = await runInChat(tool, args, actor) as any;
    expect(downsampled).toMatchObject({ success: true, status: 'warning', data: { projection: { kind: 'representative_points' } } });
    expect(Buffer.byteLength(JSON.stringify(downsampled, null, 2), 'utf8')).toBeLessThanOrEqual(16 * 1024);

    const withExtremesLen = JSON.stringify(downsampled, null, 2).length;
    const compact = await runInChat(tool, args, actor, withExtremesLen - 200) as any;
    expect(compact.success).toBe(true);
    expect(compact.data.projection).toMatchObject({ kind: 'representative_points', point_extremes: 'omitted' });
    expect(JSON.stringify(compact, null, 2).length).toBeLessThanOrEqual(withExtremesLen - 200);

    expect(await runInChat(tool, args, actor, 600)).toMatchObject({ success: false, status: 'error', errorCode: 'TIER2_MONITOR_RESULT_TOO_LARGE' });
  });

  it('paginates mode=list accurately for unaligned offsets beyond 50', async () => {
    const monitors = Array.from({ length: 85 }, (_, idx) => ({ id: 1000 + idx, app: 'redis', name: `redis-node-${idx}`, instance: `10.0.1.${idx}:6379`, status: 1, intervals: 60 }));
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/summary') return okData({ apps: [{ app: 'redis', category: 'cache', size: 85, availableSize: 85, unAvailableSize: 0, unManageSize: 0 }] });
      if (url.pathname === '/api/monitors') {
        const [pageIndex, pageSize] = [Number(url.searchParams.get('pageIndex') ?? '0'), Number(url.searchParams.get('pageSize') ?? '100')];
        return okData({ content: monitors.slice(pageIndex * pageSize, (pageIndex + 1) * pageSize), last: (pageIndex + 1) * pageSize >= monitors.length, totalElements: monitors.length });
      }
      return new Response('not found', { status: 404 });
    });
    const res = await createQueryTier2MonitorTool(new HertzBeatTier2Service(createRuntime(mockFetch), () => NOW_MS)).handler({ mode: 'list', app: 'redis', offset: 60, limit: 25 }, { actor: mkActor() });
    expect(res).toMatchObject({ success: true, data: { total: 85, next_offset: null } });
    const items = (res.data as { items: Array<{ id: number }> }).items;
    expect(items).toHaveLength(25);
    expect([items[0].id, items[24].id]).toEqual([1024, 1000]);
  });

  it('isolates platform probe website monitors from Tier 2 summary, list, groups, and metrics while keeping ordinary website monitors readable', async () => {
    const platformEnv: NodeJS.ProcessEnv = {
      SLIDE_HERTZBEAT_PLATFORM_ALERTS: JSON.stringify([{ probe: 'readiness', monitorId: 9011, ruleId: 9012, verifiedFromMs: 1, https: true, monitorHost: 'slide.internal', monitorPort: 443, monitorInstance: 'slide.internal:443', monitorRevision: '2026-01-01T00:00:00Z' }]),
    };
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/summary') return okData({ apps: [{ app: 'website', category: 'service', size: 2, availableSize: 2, unAvailableSize: 0, unManageSize: 0 }, { app: 'redis', category: 'cache', size: 1, availableSize: 1, unAvailableSize: 0, unManageSize: 0 }] });
      if (url.pathname === '/api/monitors') {
        const allRows = [
          { id: 9011, app: 'website', name: 'slide-readiness', instance: 'slide.internal:443', status: 1, intervals: 30 },
          { id: 502, app: 'website', name: 'public-portal', instance: 'https://portal.internal', status: 1, intervals: 60 },
          { id: 501, app: 'redis', name: 'cache-1', instance: '10.0.0.51:6379', status: 1, intervals: 60 },
        ];
        const filterApp = url.searchParams.get('app');
        const content = filterApp ? allRows.filter((r) => r.app === filterApp) : allRows;
        return okData({ content, last: true, totalElements: content.length });
      }
      if (url.pathname === '/api/monitor/502') return okData({ monitor: { id: 502, app: 'website', name: 'public-portal', instance: 'https://portal.internal', status: 1, intervals: 60 }, params: [] });
      if (url.pathname === '/api/apps/website/define') return okData({ app: 'website', category: 'service', metrics: [{ name: 'summary', priority: 0, fields: [{ field: 'responseTime', type: 0 }] }] });
      return new Response('not found', { status: 404 });
    });

    const tool = createQueryTier2MonitorTool(new HertzBeatTier2Service(createRuntime(mockFetch), () => NOW_MS, platformEnv));
    const metricOnlyActor = mkActor({ permissions: ['metric:view'] });

    expect(await tool.handler({ mode: 'summary' }, { actor: metricOnlyActor })).toMatchObject({
      success: true, data: { total: 2, apps: expect.arrayContaining([expect.objectContaining({ app: 'website', total: 1 }), expect.objectContaining({ app: 'redis', total: 1 })]) },
    });
    expect(await tool.handler({ mode: 'list', app: 'website' }, { actor: metricOnlyActor })).toMatchObject({ success: true, data: { total: 1, items: [{ id: 502, app: 'website' }] } });
    expect(await tool.handler({ mode: 'groups', monitorId: 9011 }, { actor: metricOnlyActor })).toMatchObject({ success: false, errorCode: 'MONITOR_NOT_FOUND' });
    expect(mockFetch.mock.calls.some(([input]) => String(input).includes('/api/monitor/9011'))).toBe(false);
    expect(await tool.handler({ mode: 'groups', monitorId: 502 }, { actor: metricOnlyActor })).toMatchObject({ success: true, data: { monitor: { id: 502, app: 'website' } } });

    const badEnvTool = createQueryTier2MonitorTool(new HertzBeatTier2Service(createRuntime(mockFetch), () => NOW_MS, { SLIDE_HERTZBEAT_PLATFORM_ALERTS: '{not-valid-json' }));
    expect(await badEnvTool.handler({ mode: 'summary' }, { actor: metricOnlyActor })).toMatchObject({ success: false, errorCode: 'HERTZBEAT_UNAVAILABLE' });
  });

  it('hardens history exclusivity against partial pages, case collisions, dot-dot instances, stale pagination, and abort signals', async () => {
    let scenario: 'partial-page-collision' | 'dot-dot' | 'malformed-peer' | 'ctrl-long' | 'ctrl-short' = 'partial-page-collision';
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/monitor/701') {
        const instanceVal = scenario === 'dot-dot' ? '..' : scenario === 'ctrl-long' ? 'bad\nval' : scenario === 'ctrl-short' ? 'a\nb' : 'API.Internal:6379';
        return okData({ monitor: { id: 701, app: 'redis', name: 'cache-a', instance: instanceVal, status: 1, intervals: 60 }, params: [] });
      }
      if (url.pathname === '/api/apps/redis/define') return okData({ app: 'redis', category: 'cache', metrics: [{ name: 'stats', priority: 0, fields: [{ field: 'clients', type: 0 }] }] });
      if (url.pathname === '/api/monitors') {
        if (scenario === 'malformed-peer') return okData({ content: [null], last: true, totalElements: 1 });
        return Number(url.searchParams.get('pageIndex') ?? '0') === 0
          ? okData({ content: [{ id: 701, app: 'redis', instance: 'API.Internal:6379', status: 1 }], last: false, totalElements: 2 })
          : okData({ content: [{ id: 702, app: 'redis', instance: 'api.internal:6379', status: 1 }], last: true, totalElements: 2 });
      }
      return new Response('not found', { status: 404 });
    });

    const tool = createQueryTier2MonitorTool(new HertzBeatTier2Service(createRuntime(mockFetch), () => NOW_MS));
    const actor = mkActor();
    const histArgs = { mode: 'metrics', monitorId: 701, metricGroup: 'stats', kind: 'history', fields: ['clients'] };

    expect(await tool.handler(histArgs, { actor })).toMatchObject({ success: false, errorCode: 'TIER2_HISTORY_KEY_AMBIGUOUS' });
    scenario = 'malformed-peer';
    expect(await tool.handler(histArgs, { actor })).toMatchObject({ success: false, errorCode: 'HERTZBEAT_UNAVAILABLE' });
    for (const sc of ['dot-dot', 'ctrl-long', 'ctrl-short'] as const) {
      scenario = sc;
      expect(await createQueryTier2MonitorTool(new HertzBeatTier2Service(createRuntime(mockFetch), () => NOW_MS)).handler(histArgs, { actor }))
        .toMatchObject({ success: false, errorCode: 'TIER2_HISTORY_UNAVAILABLE' });
    }

    const controller = new AbortController();
    controller.abort();
    expect(await tool.handler({ mode: 'summary' }, { actor, signal: controller.signal })).toMatchObject({ success: false, errorCode: 'TOOL_EXECUTION_CANCELLED' });

    const staleListService = mkStubSvc({ listMonitors: vi.fn(async () => ({ configured: true, items: [], total: 25_000, page: 0, pageSize: 20, truncated: false })) });
    expect(await createQueryTier2MonitorTool(staleListService).handler({ mode: 'list', offset: 100, limit: 20 }, { actor })).toMatchObject({ success: true, data: { next_offset: null } });
  });
});
