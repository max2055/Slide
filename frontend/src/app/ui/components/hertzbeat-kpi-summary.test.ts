import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupMounted } from '../../../testing/test-harness.ts';

const { authFetch, showToast } = vi.hoisted(() => ({ authFetch: vi.fn(), showToast: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));
vi.mock('./app-toast-container.js', () => ({ showToast }));

import './hertzbeat-kpi-summary.js';
import type { HertzbeatKpiSummary } from './hertzbeat-kpi-summary.js';
import { normalizeDetailTab, safeHttpOrigin } from './hertzbeat-resource-helpers.js';

const REV_A = 'a'.repeat(64);
const REV_B = 'b'.repeat(64);
const jsonRes = (body: unknown, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const groupsRoot = (el: HertzbeatKpiSummary) => el.shadowRoot?.querySelector('hertzbeat-metric-groups')?.shadowRoot ?? null;
const makeHb = (overrides: Record<string, unknown> = {}) => ({
  monitorId: 101, app: 'mysql', syncStatus: 'synced' as const, ownership: 'managed' as const,
  collectionInterval: 60, monitorHost: null, monitorPort: null, lastError: null, ...overrides,
});
const makeProfile = (groups: unknown[], overrides: Record<string, unknown> = {}) => ({
  source: 'hertzbeat', profileVersion: 1, catalogRevision: REV_A,
  monitor: { id: 42, name: 'db-1', intervalSeconds: 60, status: 'up', instance: '10.0.0.1:3306' },
  metrics: [], groups, ...overrides,
});
const latestGroupRes = (metricId: string, rows: unknown[], opts: { status?: string; time?: number | null; staleAfterMs?: number | null } = {}) =>
  jsonRes({ code: 0, data: { operation: 'latest-group', metricId, status: opts.status ?? 'available', time: opts.time ?? Date.now() - 1000, staleAfterMs: opts.staleAfterMs ?? 60_000, rows } });

function mountKpi(props: Partial<HertzbeatKpiSummary> = {}) {
  const el = document.createElement('hertzbeat-kpi-summary') as HertzbeatKpiSummary;
  Object.assign(el, props);
  document.body.append(el);
  return el;
}

describe('hertzbeat-kpi-summary', () => {
  beforeEach(() => { authFetch.mockReset(); showToast.mockReset(); });
  afterEach(() => { cleanupMounted(); document.body.replaceChildren(); });

  it('normalizes legacy detailTab values and rejects unsafe uiOrigin schemes', () => {
    for (const tab of ['live', 'history', 'collection', 'overview', null] as const) expect(normalizeDetailTab(tab)).toBe('metrics');
    expect(normalizeDetailTab('performance')).toBe('performance');
    expect(safeHttpOrigin('http://127.0.0.1:1157/foo?x=1')).toBe('http://127.0.0.1:1157');
    expect(safeHttpOrigin('https://hb.internal')).toBe('https://hb.internal');
    expect(safeHttpOrigin('javascript:alert(1)')).toBeNull();
    expect(safeHttpOrigin('data:text/html,hi')).toBeNull();
    expect(safeHttpOrigin(['http://', 'demo', ':', 'placeholder', '@hb.internal'].join(''))).toBeNull();
  });

  it('renders unbound empty state on 404 without emitting extra capabilities call', async () => {
    authFetch.mockResolvedValueOnce(jsonRes({ error: 'HERTZBEAT_NOT_BOUND' }, 404));
    const el = document.createElement('hertzbeat-kpi-summary') as HertzbeatKpiSummary;
    const bindingEvents: boolean[] = [];
    el.addEventListener('hertzbeat-binding', e => bindingEvents.push((e as CustomEvent<boolean>).detail));
    el.resourceKind = 'instance'; el.resourceId = 7;
    document.body.append(el);
    await vi.waitFor(() => expect(el.shadowRoot?.querySelector('app-empty-state')?.getAttribute('title')).toBe('未关联监控'));
    expect(bindingEvents).toEqual([false]);
    expect(authFetch).toHaveBeenCalledTimes(1);
  });

  it('expands visible groups via latest-group, hides internal/sensitive groups, and rejects unsafe uiOrigin', async () => {
    const now = Date.now() - 10_000;
    const queried: Array<{ metricId: string; operation: string; catalogRevision?: string }> = [];
    const groups = [
      { id: 'status', label: '状态信息', columns: [{ id: 'uptime', label: '运行时间', unit: 's', type: 'number' }, { id: 'threads', label: '连接线程', unit: null, type: 'number' }] },
      { id: 'process-state', label: '进程状态', columns: [{ id: 'state', label: '状态', unit: null, type: 'text' }, { id: 'num', label: '数量', unit: null, type: 'number' }] },
      { id: 'empty-group', label: '空指标组', columns: [{ id: 'hits', label: '命中数', unit: null, type: 'number' }] },
      ...['slow-sql', 'slow-query', 'account-expiry', 'session-snapshot', 'workload-rank', 'database-size'].map(id => ({ id, label: id, columns: [{ id: 'c', label: 'c', unit: null, type: 'text' }] })),
    ];
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/resources/instance/9/hertzbeat/metrics') return jsonRes(makeProfile(groups));
      if (url === '/api/monitoring/hertzbeat/capabilities') return jsonRes({ configured: true, managedInventory: true, uiOrigin: 'javascript:alert(1)' });
      if (url === '/api/resources/instance/9/hertzbeat/metrics/query') {
        const body = JSON.parse(String(init?.body)) as { metricId: string; operation: string; catalogRevision?: string };
        queried.push(body);
        if (body.metricId === 'status') return latestGroupRes('status', [{ dimension: null, values: [3660, 0] }], { time: now, staleAfterMs: 180_000 });
        if (body.metricId === 'process-state') return latestGroupRes('process-state', [{ dimension: 'Sleep', values: ['Sleep', 5] }, { dimension: 'Query', values: ['Query', 2] }], { status: 'stale', time: now - 300_000 });
        return latestGroupRes(body.metricId, [], { status: 'empty', time: null, staleAfterMs: null });
      }
      return jsonRes({}, 500);
    });

    const el = mountKpi({ resourceKind: 'instance', resourceId: 9, canManage: true });
    await vi.waitFor(() => expect(groupsRoot(el)?.querySelector('[data-group-id="status"]')?.textContent).toContain('1 小时 1 分'));
    expect(groupsRoot(el)?.querySelector('[data-group-id="status"] [data-column-id="threads"] .kv-value')?.textContent).toBe('0');
    await vi.waitFor(() => expect(groupsRoot(el)?.querySelector('[data-group-id="process-state"] app-data-table')?.textContent).toContain('Sleep'));
    expect(groupsRoot(el)?.querySelector('[data-group-id="process-state"]')?.textContent).toContain('已过期');
    expect(groupsRoot(el)?.querySelector('[data-group-id="empty-group"]')?.textContent).toContain('未采集');
    expect(groupsRoot(el)?.querySelector('[data-group-id="empty-group"] .group-body')?.textContent).not.toMatch(/\b0\b|100%/);

    for (const hidden of ['slow-sql', 'slow-query', 'account-expiry', 'session-snapshot', 'workload-rank', 'database-size']) {
      expect(groupsRoot(el)?.querySelector(`[data-group-id="${hidden}"]`), hidden).toBeNull();
    }
    expect(queried.map(q => q.metricId).sort()).toEqual(['empty-group', 'process-state', 'status']);
    expect(queried.every(q => q.operation === 'latest-group' && q.catalogRevision === REV_A)).toBe(true);
    expect(el.shadowRoot?.querySelector('.header-meta')?.textContent).toContain('最近采样');
    expect(el.shadowRoot?.querySelector('a[href]')).toBeNull();
  });

  it('packs single metrics only on instance details and restores the full table when a refresh adds rows', async () => {
    const count = { id: 'count', label: '总数', type: 'number', unit: null };
    const groups = [
      { id: 'sessions', label: '会话总数', columns: [count] },
      { id: 'connections', label: '连接数', columns: [count] },
      { id: 'threads', label: '线程信息', columns: [count, { ...count, id: 'running', label: '运行中' }] },
    ];
    let connections = [14];
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/hertzbeat/metrics')) return jsonRes({ source: 'hertzbeat', metrics: [], groups });
      const { metricId } = JSON.parse(String(init?.body));
      const vals = metricId === 'connections' ? connections.map(n => [n]) : metricId === 'threads' ? [[8, 3]] : [[0]];
      return latestGroupRes(metricId, vals.map(values => ({ dimension: null, values })), { status: metricId === 'sessions' ? 'stale' : 'available', time: Date.now() - 60_000 });
    });
    const el = mountKpi({ resourceId: 7 });
    const compactIds = () => Array.from(groupsRoot(el)!.querySelectorAll<HTMLElement>('.group--compact'), g => g.dataset.groupId);
    await vi.waitFor(() => expect(groupsRoot(el)?.querySelectorAll('.kv-value')).toHaveLength(4));
    expect(compactIds()).toEqual(['sessions', 'connections']);
    const sessions = groupsRoot(el)!.querySelector('[data-group-id="sessions"]')!;
    expect(sessions.querySelector('.group-title')?.textContent).toBe('会话总数');
    expect(sessions.querySelector('.kv-label')?.textContent).toBe('总数');
    expect(sessions.querySelector('.kv-value')?.textContent).toBe('0');
    expect(sessions.querySelector('.group-time')?.textContent).toContain('最后采样');
    expect(sessions.textContent).toContain('已过期');

    connections = [9, 5];
    await el.refresh(false);
    await vi.waitFor(() => expect(groupsRoot(el)?.querySelectorAll('[data-group-id="connections"] .table-scroll tbody tr')).toHaveLength(2));
    expect(compactIds()).toEqual(['sessions']);

    for (const kind of ['server', 'network-device'] as const) {
      el.resourceKind = kind;
      await el.updateComplete;
      await vi.waitFor(() => expect(groupsRoot(el)?.querySelectorAll('.kv-value')).toHaveLength(3));
      expect(compactIds()).toEqual([]);
    }
  });

  it('caps catalogChanged (409) refetch at 1 and recovers smoothly when updated catalog succeeds', async () => {
    // Persistent 409 cap
    let pCalls = 0, qCalls = 0;
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/resources/server/3/hertzbeat/metrics') {
        pCalls += 1;
        return jsonRes(makeProfile([{ id: 'cpu', label: 'CPU', columns: [{ id: 'usage', label: '使用率', unit: '%', type: 'number' }] }], { catalogRevision: pCalls === 1 ? REV_A : REV_B }));
      }
      if (url === '/api/resources/server/3/hertzbeat/metrics/query') {
        qCalls += 1;
        return jsonRes({ error: 'HERTZBEAT_CATALOG_CHANGED', revision: JSON.parse(String(init?.body)).catalogRevision }, 409);
      }
      return jsonRes({ configured: false, managedInventory: false });
    });
    const el1 = mountKpi({ resourceKind: 'server', resourceId: 3 });
    await vi.waitFor(() => expect(el1.shadowRoot?.textContent).toContain('监控模板发生变更'));
    await new Promise(r => setTimeout(r, 20));
    expect([pCalls, qCalls]).toEqual([2, 2]);
    el1.remove();

    // Smooth recovery
    let p2 = 0;
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/resources/server/4/hertzbeat/metrics') {
        p2 += 1;
        return jsonRes(makeProfile([{ id: 'cpu', label: p2 === 1 ? 'CPU 旧' : 'CPU 新', columns: [{ id: 'usage', label: '使用率', unit: '%', type: 'number' }] }], { catalogRevision: p2 === 1 ? REV_A : REV_B }));
      }
      if (url === '/api/resources/server/4/hertzbeat/metrics/query') {
        if (JSON.parse(String(init?.body)).catalogRevision === REV_A) return jsonRes({ catalogChanged: true });
        return latestGroupRes('cpu', [{ dimension: null, values: [24.5] }]);
      }
      return jsonRes({ configured: false, managedInventory: false });
    });
    const el2 = mountKpi({ resourceKind: 'server', resourceId: 4 });
    await vi.waitFor(() => expect(groupsRoot(el2)?.querySelector('[data-group-id="cpu"]')?.textContent).toContain('24.5%'));
    expect(groupsRoot(el2)?.querySelector('[data-group-id="cpu"]')?.textContent).toContain('CPU 新');
    expect(p2).toBe(2);
    expect(el2.shadowRoot?.querySelector('[role="alert"]')).toBeNull();
  });

  it('triggers rebuild, handles resource switch with stale sync ignore, defers inactive queries with basePath, and renders empty/down states', async () => {
    // Rebuild & safe external link
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/hertzbeat/metrics')) return jsonRes({}, 404);
      if (url.endsWith('/rebuild') && init?.method === 'POST') return jsonRes({ synced: true, syncStatus: 'synced', monitorId: 99 });
      return jsonRes({});
    });
    const el1 = mountKpi({ resourceKind: 'instance', resourceId: 5, canManage: true, uiOrigin: 'http://localhost:1157', hertzbeat: makeHb({ monitorId: 12, syncStatus: 'remote_missing' }) });
    await vi.waitFor(() => expect(el1.shadowRoot?.textContent).toContain('重建监控'));
    const link1 = el1.shadowRoot?.querySelector<HTMLAnchorElement>('a[href]');
    expect(link1?.getAttribute('href')).toBe('/hertzbeat-jump?monitorId=12&expectedOrigin=http%3A%2F%2Flocalhost%3A1157');
    expect(link1?.getAttribute('title')).toBe('http://localhost:1157/monitors/12');
    expect(link1?.getAttribute('target')).toBe('_blank');
    expect(link1?.getAttribute('rel')).toBe('noopener noreferrer');
    [...el1.shadowRoot!.querySelectorAll('button')].find(b => b.textContent?.includes('重建监控'))!.click();
    await vi.waitFor(() => expect(authFetch).toHaveBeenCalledWith('/api/monitoring/hertzbeat/resources/instance/5/rebuild', expect.objectContaining({ method: 'POST' })));
    el1.remove();

    // Resource switch clears state, ignores stale sync, retries failed capabilities
    let capsAttempts = 0;
    let resolveSyncA!: (v: unknown) => void;
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/monitoring/hertzbeat/capabilities') return ++capsAttempts === 1 ? jsonRes({}, 503) : jsonRes({ configured: true, managedInventory: true, uiOrigin: 'http://127.0.0.1:1157' });
      if (url === '/api/resources/instance/1/hertzbeat/metrics') return jsonRes(makeProfile([{ id: 'thread', label: '线程信息', columns: [{ id: 'connected', label: '连接线程', unit: null, type: 'number' }] }], { monitor: { id: 101, name: 'db-a', intervalSeconds: 60, status: 'up' } }));
      if (url === '/api/resources/instance/2/hertzbeat/metrics') return jsonRes(makeProfile([{ id: 'connection', label: '连接信息', columns: [{ id: 'active', label: '活动连接', unit: null, type: 'number' }] }], { catalogRevision: REV_B, monitor: { id: 202, name: 'db-b', intervalSeconds: 60, status: 'up' } }));
      if (url.endsWith('/hertzbeat/metrics/query')) {
        const { metricId } = JSON.parse(String(init?.body));
        return latestGroupRes(metricId, [{ dimension: null, values: [metricId === 'thread' ? 11 : 22] }]);
      }
      if (url === '/api/monitoring/hertzbeat/resources/instance/1/sync') return new Promise(r => { resolveSyncA = r; });
      return jsonRes({}, 404);
    });
    const el2 = mountKpi({ resourceKind: 'instance', resourceId: 1, canManage: true, hertzbeat: makeHb({ monitorId: 101 }) });
    await vi.waitFor(() => expect(groupsRoot(el2)?.querySelector('[data-group-id="thread"]')?.textContent).toContain('11'));
    expect(el2.shadowRoot?.querySelector('a[href]')).toBeNull();
    [...el2.shadowRoot!.querySelectorAll('button')].find(b => b.textContent?.includes('核对状态'))!.click();
    await vi.waitFor(() => expect(resolveSyncA).toBeTypeOf('function'));

    el2.resourceId = 2; el2.hertzbeat = makeHb({ monitorId: 202, app: 'postgresql' });
    await vi.waitFor(() => expect(groupsRoot(el2)?.querySelector('[data-group-id="connection"]')?.textContent).toContain('22'));
    expect(groupsRoot(el2)?.querySelector('[data-group-id="thread"]')).toBeNull();
    await vi.waitFor(() => expect(el2.shadowRoot?.querySelector('a[href]')?.getAttribute('href')).toBe('/hertzbeat-jump?monitorId=202&expectedOrigin=http%3A%2F%2F127.0.0.1%3A1157'));
    resolveSyncA(jsonRes({ error: 'HERTZBEAT_AUTH_FAILED' }, 502));
    await new Promise(r => setTimeout(r, 10));
    await el2.updateComplete;
    expect(el2.shadowRoot?.querySelector('[role="alert"]')).toBeNull();
    el2.remove();

    // Inactive defers query + basePath native /hertzbeat-jump link
    authFetch.mockClear();
    const win = window as { __SLIDE_CONTROL_UI_BASE_PATH__?: string };
    const prevBase = win.__SLIDE_CONTROL_UI_BASE_PATH__;
    win.__SLIDE_CONTROL_UI_BASE_PATH__ = '/ops';
    authFetch.mockImplementation(async (url: string) => {
      if (url === '/api/resources/instance/2/hertzbeat/metrics') return jsonRes(makeProfile([{ id: 'basic', label: '基础信息', columns: [{ id: 'version', label: '版本', unit: null, type: 'text' }] }], { monitor: { id: 202, name: 'db-b', intervalSeconds: 60, status: 'up' } }));
      if (url.endsWith('/hertzbeat/metrics/query')) return latestGroupRes('basic', [{ dimension: null, values: ['8.4.0'] }]);
      return jsonRes({});
    });
    const openSpy = vi.spyOn(window, 'open');
    try {
      const el3 = mountKpi({ resourceKind: 'instance', resourceId: 2, active: false, uiOrigin: 'http://localhost:1157', hertzbeat: makeHb({ monitorId: 202 }) });
      await vi.waitFor(() => expect(el3.shadowRoot?.querySelector('a[href]')).not.toBeNull());
      expect(authFetch.mock.calls.some(([u]) => String(u).endsWith('/query'))).toBe(false);
      el3.active = true;
      await vi.waitFor(() => expect(groupsRoot(el3)?.querySelector('[data-group-id="basic"]')?.textContent).toContain('8.4.0'));
      const link3 = el3.shadowRoot!.querySelector<HTMLAnchorElement>('a[href]')!;
      expect(link3.getAttribute('href')).toBe('/ops/hertzbeat-jump?monitorId=202&expectedOrigin=http%3A%2F%2Flocalhost%3A1157');
      const evt = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
      link3.dispatchEvent(evt);
      expect(evt.defaultPrevented).toBe(false);
      expect(openSpy).not.toHaveBeenCalled();
      expect(authFetch).not.toHaveBeenCalledWith('/api/monitoring/hertzbeat/sso-session', expect.anything());
      el3.remove();
    } finally {
      openSpy.mockRestore();
      if (prevBase === undefined) delete win.__SLIDE_CONTROL_UI_BASE_PATH__; else win.__SLIDE_CONTROL_UI_BASE_PATH__ = prevBase;
    }

    // Empty groups + sanitized sync error
    authFetch.mockImplementation(async (url: string) => url.endsWith('/hertzbeat/metrics')
      ? jsonRes(makeProfile([], { monitor: { id: 88, name: 'db-empty', intervalSeconds: 60, status: 'down' } }))
      : jsonRes({ configured: false, managedInventory: false }));
    const el4 = mountKpi({ resourceKind: 'instance', resourceId: 8, hertzbeat: makeHb({ monitorId: 88, syncStatus: 'sync_failed', lastError: 'HERTZBEAT_AUTH_FAILED' }) });
    await vi.waitFor(() => expect(groupsRoot(el4)?.querySelector('app-empty-state')).toBeTruthy());
    expect(el4.shadowRoot?.textContent).toContain('目标不可达');
    expect(el4.shadowRoot?.textContent).toContain('HertzBeat 认证失败');
  });

  it('resets values when monitor.id changes during refresh and displays live Cron/custom/interval schedules (#1265)', async () => {
    let monitorId = 101;
    let resolveSecond!: (v: unknown) => void;
    const t1 = Date.now() - 10_000;
    authFetch.mockImplementation(async (url: string) => {
      if (url === '/api/resources/instance/6/hertzbeat/metrics') return jsonRes(makeProfile([{ id: 'status', label: '状态', columns: [{ id: 'threads', label: '连接', unit: null, type: 'number' }] }], { monitor: { id: monitorId, name: `db-${monitorId}`, intervalSeconds: 60, status: 'up' } }));
      if (url === '/api/resources/instance/6/hertzbeat/metrics/query') {
        return monitorId === 101 ? latestGroupRes('status', [{ dimension: null, values: [77] }], { time: t1 }) : new Promise(r => { resolveSecond = r; });
      }
      return jsonRes({ configured: false, managedInventory: false });
    });
    const el = mountKpi({ resourceKind: 'instance', resourceId: 6 });
    await vi.waitFor(() => expect(groupsRoot(el)?.querySelector('[data-group-id="status"]')?.textContent).toContain('77'));
    expect(el.shadowRoot?.querySelector('.header-meta')?.textContent).toContain('最近采样');

    monitorId = 202;
    await el.refresh(true);
    await vi.waitFor(() => expect(resolveSecond).toBeTypeOf('function'));
    await vi.waitFor(() => expect(groupsRoot(el)?.querySelector('[data-group-id="status"] [role="status"]')).toBeTruthy());
    expect(groupsRoot(el)?.querySelector('[data-group-id="status"]')?.textContent).not.toContain('77');
    expect(el.shadowRoot?.querySelector('.header-meta')?.textContent).not.toContain('最近采样');
    resolveSecond(latestGroupRes('status', [{ dimension: null, values: [5] }], { time: t1 + 5000 }));
    await vi.waitFor(() => expect(groupsRoot(el)?.querySelector('[data-group-id="status"]')?.textContent).toContain('5'));
    el.remove();

    // Live Cron / custom / interval schedule display
    const monitors: Record<string, Record<string, unknown>> = {
      '/api/resources/instance/14/hertzbeat/metrics': { id: 501, name: 'cron-ora', intervalSeconds: null, cronExpression: '0 */5 * * * ?', status: 'up', instance: '192.0.2.20:1521' },
      '/api/resources/instance/15/hertzbeat/metrics': { id: 502, name: 'custom-sched', intervalSeconds: null, cronExpression: null, status: 'up', instance: '192.0.2.21:3306' },
      '/api/resources/instance/16/hertzbeat/metrics': { id: 503, name: 'live-interval', intervalSeconds: 300, cronExpression: null, status: 'up', instance: '192.0.2.22:3306' },
    };
    authFetch.mockImplementation(async (url: string) => url in monitors
      ? jsonRes(makeProfile([], { monitor: monitors[url] }))
      : jsonRes({ configured: true, managedInventory: true, uiOrigin: 'http://127.0.0.1:1157' }));

    const el2 = mountKpi({ resourceKind: 'instance', resourceId: 14, uiOrigin: 'http://127.0.0.1:1157', hertzbeat: makeHb({ monitorId: 501, app: 'oracle', ownership: 'adopted' }) });
    await vi.waitFor(() => expect(el2.shadowRoot?.querySelector('.header-meta')?.textContent).toContain('Cron 0 */5 * * * ?'));
    expect(el2.shadowRoot?.querySelector('.header-meta')?.textContent).not.toContain('采集周期 60s');
    expect(el2.shadowRoot?.querySelector('[data-schedule-hint="hertzbeat"]')?.textContent).toContain('在 HertzBeat 中查看完整图表');

    el2.resourceId = 15; el2.hertzbeat = makeHb({ monitorId: 502, ownership: 'adopted' });
    await vi.waitFor(() => expect(el2.shadowRoot?.querySelector('.header-meta')?.textContent).toContain('自定义调度（以 HertzBeat 为准）'));
    expect(el2.shadowRoot?.querySelector('.header-meta')?.textContent).not.toContain('采集周期 60s');

    el2.resourceId = 16; el2.hertzbeat = makeHb({ monitorId: 503, ownership: 'adopted' });
    await vi.waitFor(() => expect(el2.shadowRoot?.querySelector('.header-meta')?.textContent).toContain('采集周期 300s'));
  });

  describe('manual push for unbound syncStatus=none resources (#1267)', () => {
    const unbound = makeHb({ monitorId: null, app: null, syncStatus: 'none', ownership: 'none' });

    it('pushes unbound resource, prevents double-clicks, and transitions to live metrics', async () => {
      let bound = false, syncCalls = 0;
      let resolveSync!: (v: unknown) => void;
      authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url === '/api/monitoring/hertzbeat/capabilities') return jsonRes({ configured: true, managedInventory: true, uiOrigin: 'http://127.0.0.1:1157' });
        if (url === '/api/resources/instance/31/hertzbeat/metrics') return bound ? jsonRes(makeProfile([{ id: 'status', label: '状态信息', columns: [{ id: 'threads', label: '连接线程', unit: null, type: 'number' }] }], { monitor: { id: 601, name: 'pushed-db', intervalSeconds: 60, status: 'up', instance: '192.0.2.31:3306' } })) : jsonRes({ error: 'HERTZBEAT_NOT_BOUND' }, 404);
        if (url === '/api/resources/instance/31/hertzbeat/metrics/query') return latestGroupRes('status', [{ dimension: null, values: [18] }]);
        if (url === '/api/monitoring/hertzbeat/resources/instance/31/sync' && init?.method === 'POST') { syncCalls += 1; return new Promise(r => { resolveSync = r; }); }
        return jsonRes({}, 500);
      });
      const updated: Event[] = [];
      const el = mountKpi({ resourceKind: 'instance', resourceId: 31, canManage: true, hertzbeat: unbound });
      el.addEventListener('hertzbeat-updated', e => updated.push(e));
      await vi.waitFor(() => expect(el.shadowRoot?.querySelector('[data-action="push-hertzbeat"]')?.textContent?.trim()).toBe('推送监控到 HertzBeat'));

      const btn = el.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="push-hertzbeat"]')!;
      btn.click(); await el.updateComplete;
      expect(btn.disabled).toBe(true); expect(btn.textContent?.trim()).toBe('推送中…');
      btn.click(); expect(syncCalls).toBe(1);

      bound = true; resolveSync(jsonRes({ synced: true, syncStatus: 'synced', monitorId: 601 }));
      await vi.waitFor(() => expect(groupsRoot(el)?.querySelector('[data-group-id="status"]')?.textContent).toContain('18'));
      expect(updated).toHaveLength(1);
      expect(showToast).toHaveBeenCalledWith('监控任务已创建，已同步至 HertzBeat', 'success');
      expect(el.shadowRoot?.querySelector('[data-action="push-hertzbeat"]')).toBeNull();
      expect(el.shadowRoot?.querySelector('[data-schedule-hint="hertzbeat"]')?.textContent).toContain('HertzBeat');
    });

    it.each([
      ['CREDENTIAL_REQUIRED_FOR_MONITOR', '缺少可用的监控凭据'],
      ['SSH_KEY_AUTO_MONITOR_UNSUPPORTED', '暂不支持自动推送 SSH 私钥认证'],
      ['ORACLE_DATABASE_REQUIRED', 'Oracle 监控任务缺少数据库标识'],
      ['ORACLE_DATABASE_NAME_REQUIRED', 'Oracle 监控任务缺少数据库标识'],
      ['SNMP_IF_MIB_REQUIRES_V3_AUTHPRIV_SHA_AES', 'snmp_if_mib 模板仅支持 SNMPv3 authPriv'],
      ['HUAWEI_SWITCH_V3_REQUIRES_AUTHPRIV', 'huawei_switch 模板的 SNMPv3 仅支持 authPriv'],
      ['MONITOR_HOST_DENIED', '采集主机覆盖地址被安全策略拒绝'],
      ['HERTZBEAT_DISABLED', 'HertzBeat 集成已禁用'],
    ] as const)('surfaces localized warning toast and inline alert on precondition failure %s', async (warning, expectedText) => {
      authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url === '/api/resources/server/32/hertzbeat/metrics') return jsonRes({ error: 'HERTZBEAT_NOT_BOUND' }, 404);
        if (url === '/api/monitoring/hertzbeat/resources/server/32/sync' && init?.method === 'POST') return jsonRes({ synced: false, syncStatus: 'none', warning });
        return jsonRes({ configured: true, managedInventory: true, uiOrigin: 'http://127.0.0.1:1157' });
      });
      const el = mountKpi({ resourceKind: 'server', resourceId: 32, canManage: true, capabilities: { ok: true, configured: true, managedInventory: true, uiOrigin: 'http://127.0.0.1:1157' }, hertzbeat: unbound });
      await vi.waitFor(() => expect(el.shadowRoot?.querySelector('[data-action="push-hertzbeat"]')).toBeTruthy());
      el.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="push-hertzbeat"]')!.click();
      await vi.waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
      expect(showToast.mock.calls[0][1]).toBe('warning');
      expect(showToast.mock.calls[0][0]).toContain('未能推送监控到 HertzBeat');
      expect(showToast.mock.calls[0][0]).toContain(expectedText);
      await el.updateComplete;
      expect(el.shadowRoot?.querySelector('[role="alert"]')?.textContent).toContain(expectedText);
      expect(el.shadowRoot?.querySelector<HTMLButtonElement>('[data-action="push-hertzbeat"]')?.disabled).toBe(false);
    });

    it('keeps read-only empty state without push button when managedInventory=false or canManage=false', async () => {
      authFetch.mockImplementation(async (url: string) => url.endsWith('/hertzbeat/metrics')
        ? jsonRes({ error: 'HERTZBEAT_NOT_BOUND' }, 404)
        : jsonRes({ configured: false, managedInventory: false, uiOrigin: null }));

      const disabledEl = mountKpi({ resourceKind: 'network-device', resourceId: 33, canManage: true, hertzbeat: unbound });
      await vi.waitFor(() => expect(disabledEl.shadowRoot?.querySelector('app-empty-state')?.getAttribute('title')).toBe('未关联监控'));
      await new Promise(r => setTimeout(r, 10)); await disabledEl.updateComplete;
      expect(disabledEl.shadowRoot?.querySelector('[data-action="push-hertzbeat"]')).toBeNull();
      expect(disabledEl.shadowRoot?.textContent).not.toContain('推送监控到 HertzBeat');
      disabledEl.remove();

      authFetch.mockClear();
      const readonlyEl = mountKpi({ resourceKind: 'instance', resourceId: 34, canManage: false, capabilities: { ok: true, configured: true, managedInventory: true, uiOrigin: 'http://127.0.0.1:1157' }, hertzbeat: unbound });
      await vi.waitFor(() => expect(readonlyEl.shadowRoot?.querySelector('app-empty-state')?.getAttribute('title')).toBe('未关联监控'));
      expect(readonlyEl.shadowRoot?.querySelector('[data-action="push-hertzbeat"]')).toBeNull();
      expect(authFetch).toHaveBeenCalledTimes(1);
    });
  });
});
