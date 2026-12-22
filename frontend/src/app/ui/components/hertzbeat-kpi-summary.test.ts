import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { authFetch, showToast } = vi.hoisted(() => ({ authFetch: vi.fn(), showToast: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));
vi.mock('./app-toast-container.js', () => ({ showToast }));

import './hertzbeat-kpi-summary.js';
import type { HertzbeatKpiSummary } from './hertzbeat-kpi-summary.js';
import { normalizeDetailTab, safeHttpOrigin } from './hertzbeat-resource-helpers.js';

const REV_A = 'a'.repeat(64);
const REV_B = 'b'.repeat(64);

const jsonRes = (body: unknown, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

function groupsRoot(el: HertzbeatKpiSummary): ShadowRoot | null {
  return el.shadowRoot?.querySelector('hertzbeat-metric-groups')?.shadowRoot ?? null;
}

describe('hertzbeat-kpi-summary', () => {
  beforeEach(() => {
    authFetch.mockReset();
    showToast.mockReset();
  });
  afterEach(() => {
    document.body.replaceChildren();
  });

  it('normalizes legacy detailTab values and rejects unsafe uiOrigin schemes', () => {
    expect(normalizeDetailTab('live')).toBe('metrics');
    expect(normalizeDetailTab('history')).toBe('metrics');
    expect(normalizeDetailTab('collection')).toBe('metrics');
    expect(normalizeDetailTab('overview')).toBe('metrics');
    expect(normalizeDetailTab(null)).toBe('metrics');
    expect(normalizeDetailTab('performance')).toBe('performance');

    expect(safeHttpOrigin('http://127.0.0.1:1157/foo?x=1')).toBe('http://127.0.0.1:1157');
    expect(safeHttpOrigin('https://hb.internal')).toBe('https://hb.internal');
    expect(safeHttpOrigin('javascript:alert(1)')).toBeNull();
    expect(safeHttpOrigin('data:text/html,hi')).toBeNull();
    const withUserInfo = ['http://', 'demo', ':', 'placeholder', '@hb.internal'].join('');
    expect(safeHttpOrigin(withUserInfo)).toBeNull();
  });

  it('renders unbound empty state on 404 without emitting extra capabilities call', async () => {
    authFetch.mockResolvedValueOnce(jsonRes({ error: 'HERTZBEAT_NOT_BOUND' }, 404));
    const el = document.createElement('hertzbeat-kpi-summary') as HertzbeatKpiSummary;
    const bindingEvents: boolean[] = [];
    el.addEventListener('hertzbeat-binding', (e) => bindingEvents.push((e as CustomEvent<boolean>).detail));
    el.resourceKind = 'instance';
    el.resourceId = 7;
    document.body.append(el);

    await vi.waitFor(() => expect(el.shadowRoot?.querySelector('app-empty-state')?.getAttribute('title')).toBe('未关联监控'));
    expect(bindingEvents).toEqual([false]);
    expect(authFetch).toHaveBeenCalledTimes(1);
  });

  it('expands visible groups via latest-group, hides internal/sensitive groups including slow-sql and account-expiry, and rejects unsafe uiOrigin', async () => {
    const now = Date.now() - 10_000;
    const queriedGroups: Array<{ metricId: string; operation: string; catalogRevision?: string }> = [];
    const groups = [
      { id: 'status', label: '状态信息', columns: [{ id: 'uptime', label: '运行时间', unit: 's', type: 'number' }, { id: 'threads', label: '连接线程', unit: null, type: 'number' }] },
      { id: 'process-state', label: '进程状态', columns: [{ id: 'state', label: '状态', unit: null, type: 'text' }, { id: 'num', label: '数量', unit: null, type: 'number' }] },
      { id: 'empty-group', label: '空指标组', columns: [{ id: 'hits', label: '命中数', unit: null, type: 'number' }] },
      { id: 'slow-sql', label: '慢查询', columns: [{ id: 'calls', label: '调用次数', unit: null, type: 'number' }] },
      { id: 'slow-query', label: 'Oracle慢查询', columns: [{ id: 'sql-id', label: 'ID', unit: null, type: 'text' }] },
      { id: 'account-expiry', label: '账号有效期', columns: [{ id: 'days-left', label: '剩余天数', unit: null, type: 'number' }] },
      { id: 'session-snapshot', label: '活跃会话快照', columns: [{ id: 'session-id', label: '会话ID', unit: null, type: 'text' }] },
      { id: 'workload-rank', label: '高耗时SQL排行', columns: [{ id: 'statement-id', label: '指纹', unit: null, type: 'text' }] },
      { id: 'database-size', label: '数据库大小', columns: [{ id: 'size-bytes', label: '大小', unit: 'B', type: 'number' }] },
    ];
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/resources/instance/9/hertzbeat/metrics') {
        return jsonRes({
          source: 'hertzbeat',
          profileVersion: 1,
          catalogRevision: REV_A,
          monitor: { id: 42, name: 'orders-db', intervalSeconds: 60, status: 'up', instance: '10.0.0.1:3306' },
          metrics: [],
          groups,
        });
      }
      if (url === '/api/monitoring/hertzbeat/capabilities') {
        return jsonRes({ configured: true, managedInventory: true, uiOrigin: 'javascript:alert(1)' });
      }
      if (url === '/api/resources/instance/9/hertzbeat/metrics/query') {
        const body = JSON.parse(String(init?.body)) as { metricId: string; operation: string; catalogRevision?: string };
        queriedGroups.push(body);
        if (body.metricId === 'status') {
          return jsonRes({ code: 0, data: { operation: 'latest-group', metricId: 'status', status: 'available', time: now, staleAfterMs: 180_000, rows: [{ dimension: null, values: [3660, 0] }] } });
        }
        if (body.metricId === 'process-state') {
          return jsonRes({
            code: 0,
            data: {
              operation: 'latest-group', metricId: 'process-state', status: 'stale', time: now - 300_000, staleAfterMs: 60_000,
              rows: [{ dimension: 'Sleep', values: ['Sleep', 5] }, { dimension: 'Query', values: ['Query', 2] }],
            },
          });
        }
        return jsonRes({ code: 0, data: { operation: 'latest-group', metricId: body.metricId, status: 'empty', time: null, staleAfterMs: null, rows: [] } });
      }
      return jsonRes({}, 500);
    });

    const el = document.createElement('hertzbeat-kpi-summary') as HertzbeatKpiSummary;
    el.resourceKind = 'instance';
    el.resourceId = 9;
    el.canManage = true;
    document.body.append(el);

    await vi.waitFor(() => expect(groupsRoot(el)?.querySelector('[data-group-id="status"]')?.textContent).toContain('1 小时 1 分'));
    expect(groupsRoot(el)?.querySelector('[data-group-id="status"] [data-column-id="threads"] .kv-value')?.textContent).toBe('0');
    await vi.waitFor(() => expect(groupsRoot(el)?.querySelector('[data-group-id="process-state"] app-data-table')?.textContent).toContain('Sleep'));
    expect(groupsRoot(el)?.querySelector('[data-group-id="process-state"]')?.textContent).toContain('已过期');
    expect(groupsRoot(el)?.querySelector('[data-group-id="empty-group"]')?.textContent).toContain('未采集');
    expect(groupsRoot(el)?.querySelector('[data-group-id="empty-group"] .group-body')?.textContent).not.toMatch(/\b0\b|100%/);

    // Hidden internal/sensitive groups are neither rendered nor queried.
    for (const hidden of ['slow-sql', 'slow-query', 'account-expiry', 'session-snapshot', 'workload-rank', 'database-size']) {
      expect(groupsRoot(el)?.querySelector(`[data-group-id="${hidden}"]`), hidden).toBeNull();
    }
    expect(queriedGroups.map((q) => q.metricId).sort()).toEqual(['empty-group', 'process-state', 'status']);
    expect(queriedGroups.every((q) => q.operation === 'latest-group' && q.catalogRevision === REV_A)).toBe(true);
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
    const time = Date.now() - 60_000;
    let connections = [14];
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/hertzbeat/metrics')) return jsonRes({ source: 'hertzbeat', metrics: [], groups });
      const { metricId, operation } = JSON.parse(String(init?.body));
      const values = metricId === 'connections' ? connections.map(n => [n]) : metricId === 'threads' ? [[8, 3]] : [[0]];
      return jsonRes({ code: 0, data: {
        operation, metricId, status: metricId === 'sessions' ? 'stale' : 'available', time,
        rows: values.map(values => ({ dimension: null, values })),
      } });
    });
    const el = document.createElement('hertzbeat-kpi-summary') as HertzbeatKpiSummary;
    el.resourceId = 7;
    document.body.append(el);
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

    el.resourceKind = 'server';
    await el.updateComplete;
    await vi.waitFor(() => expect(groupsRoot(el)?.querySelectorAll('.kv-value')).toHaveLength(3));
    expect(compactIds()).toEqual([]);

    el.resourceKind = 'network-device';
    await el.updateComplete;
    await vi.waitFor(() => expect(groupsRoot(el)?.querySelectorAll('.kv-value')).toHaveLength(3));
    expect(compactIds()).toEqual([]);
  });

  it('refetches profile at most once on catalogChanged (409) to prevent infinite loops', async () => {
    let profileCalls = 0;
    let queryCalls = 0;
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/resources/server/3/hertzbeat/metrics') {
        profileCalls += 1;
        return jsonRes({
          source: 'hertzbeat',
          profileVersion: 1,
          catalogRevision: profileCalls === 1 ? REV_A : REV_B,
          monitor: { id: 30, name: 'host-3', intervalSeconds: 60, status: 'up' },
          metrics: [],
          groups: [{ id: 'cpu', label: 'CPU', columns: [{ id: 'usage', label: '使用率', unit: '%', type: 'number' }] }],
        });
      }
      if (url === '/api/resources/server/3/hertzbeat/metrics/query') {
        queryCalls += 1;
        const body = JSON.parse(String(init?.body)) as { catalogRevision?: string };
        // Always reply 409 HERTZBEAT_CATALOG_CHANGED to verify retry cap of 1.
        return jsonRes({ error: 'HERTZBEAT_CATALOG_CHANGED', revision: body.catalogRevision }, 409);
      }
      return jsonRes({ configured: false, managedInventory: false });
    });

    const el = document.createElement('hertzbeat-kpi-summary') as HertzbeatKpiSummary;
    el.resourceKind = 'server';
    el.resourceId = 3;
    document.body.append(el);

    await vi.waitFor(() => expect(el.shadowRoot?.textContent).toContain('监控模板发生变更'));
    await new Promise((r) => setTimeout(r, 20));
    expect(profileCalls).toBe(2);
    expect(queryCalls).toBe(2);
  });

  it('recovers smoothly when the single catalogChanged refetch returns an updated catalog', async () => {
    let profileCalls = 0;
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/resources/server/4/hertzbeat/metrics') {
        profileCalls += 1;
        return jsonRes({
          source: 'hertzbeat',
          profileVersion: 1,
          catalogRevision: profileCalls === 1 ? REV_A : REV_B,
          monitor: { id: 40, name: 'host-4', intervalSeconds: 60, status: 'up' },
          metrics: [],
          groups: [{ id: 'cpu', label: profileCalls === 1 ? 'CPU 旧' : 'CPU 新', columns: [{ id: 'usage', label: '使用率', unit: '%', type: 'number' }] }],
        });
      }
      if (url === '/api/resources/server/4/hertzbeat/metrics/query') {
        const body = JSON.parse(String(init?.body)) as { catalogRevision?: string };
        if (body.catalogRevision === REV_A) {
          return jsonRes({ catalogChanged: true }, 200);
        }
        return jsonRes({ code: 0, data: { operation: 'latest-group', metricId: 'cpu', status: 'available', time: Date.now() - 500, staleAfterMs: 60_000, rows: [{ dimension: null, values: [24.5] }] } });
      }
      return jsonRes({ configured: false, managedInventory: false });
    });

    const el = document.createElement('hertzbeat-kpi-summary') as HertzbeatKpiSummary;
    el.resourceKind = 'server';
    el.resourceId = 4;
    document.body.append(el);

    await vi.waitFor(() => expect(groupsRoot(el)?.querySelector('[data-group-id="cpu"]')?.textContent).toContain('24.5%'));
    expect(groupsRoot(el)?.querySelector('[data-group-id="cpu"]')?.textContent).toContain('CPU 新');
    expect(profileCalls).toBe(2);
    expect(el.shadowRoot?.querySelector('[role="alert"]')).toBeNull();
  });

  it('triggers sync and rebuild actions and renders safe external monitor link', async () => {
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/hertzbeat/metrics')) return jsonRes({}, 404);
      if (url.endsWith('/rebuild') && init?.method === 'POST') return jsonRes({ synced: true, syncStatus: 'synced', monitorId: 99 });
      return jsonRes({}, 200);
    });
    const el = document.createElement('hertzbeat-kpi-summary') as HertzbeatKpiSummary;
    el.resourceKind = 'instance';
    el.resourceId = 5;
    el.canManage = true;
    el.uiOrigin = 'http://localhost:1157';
    el.hertzbeat = { monitorId: 12, app: 'mysql', syncStatus: 'remote_missing', ownership: 'managed', collectionInterval: 60, monitorHost: null, monitorPort: null, lastError: null };
    document.body.append(el);

    await vi.waitFor(() => expect(el.shadowRoot?.textContent).toContain('重建监控'));
    const link = el.shadowRoot?.querySelector<HTMLAnchorElement>('a[href]');
    expect(link?.getAttribute('href')).toBe('/hertzbeat-jump?monitorId=12&expectedOrigin=http%3A%2F%2Flocalhost%3A1157');
    expect(link?.getAttribute('title')).toBe('http://localhost:1157/monitors/12');
    expect(link?.getAttribute('target')).toBe('_blank');
    expect(link?.getAttribute('rel')).toBe('noopener noreferrer');

    const rebuildBtn = [...el.shadowRoot!.querySelectorAll('button')].find((b) => b.textContent?.includes('重建监控'))!;
    rebuildBtn.click();
    await vi.waitFor(() => expect(authFetch).toHaveBeenCalledWith('/api/monitoring/hertzbeat/resources/instance/5/rebuild', expect.objectContaining({ method: 'POST' })));
  });

  it('clears state on resource switch, ignores stale action, and retries failed capabilities', async () => {
    let capsAttempts = 0;
    let resolveSyncA!: (v: unknown) => void;
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/monitoring/hertzbeat/capabilities') {
        capsAttempts += 1;
        return capsAttempts === 1 ? jsonRes({}, 503) : jsonRes({ configured: true, managedInventory: true, uiOrigin: 'http://127.0.0.1:1157' });
      }
      if (url === '/api/resources/instance/1/hertzbeat/metrics') {
        return jsonRes({
          source: 'hertzbeat',
          profileVersion: 1,
          catalogRevision: REV_A,
          monitor: { id: 101, name: 'db-a', intervalSeconds: 60, status: 'up' },
          metrics: [],
          groups: [{ id: 'thread', label: '线程信息', columns: [{ id: 'connected', label: '连接线程', unit: null, type: 'number' }] }],
        });
      }
      if (url === '/api/resources/instance/2/hertzbeat/metrics') {
        return jsonRes({
          source: 'hertzbeat',
          profileVersion: 1,
          catalogRevision: REV_B,
          monitor: { id: 202, name: 'db-b', intervalSeconds: 60, status: 'up' },
          metrics: [],
          groups: [{ id: 'connection', label: '连接信息', columns: [{ id: 'active', label: '活动连接', unit: null, type: 'number' }] }],
        });
      }
      if (url.endsWith('/hertzbeat/metrics/query')) {
        const body = JSON.parse(String(init?.body)) as { metricId: string };
        return jsonRes({ code: 0, data: { operation: 'latest-group', metricId: body.metricId, status: 'available', time: Date.now() - 1000, staleAfterMs: 60_000, rows: [{ dimension: null, values: [body.metricId === 'thread' ? 11 : 22] }] } });
      }
      if (url === '/api/monitoring/hertzbeat/resources/instance/1/sync') {
        return new Promise((resolve) => { resolveSyncA = resolve; });
      }
      return jsonRes({}, 404);
    });

    const el = document.createElement('hertzbeat-kpi-summary') as HertzbeatKpiSummary;
    el.resourceKind = 'instance';
    el.resourceId = 1;
    el.canManage = true;
    el.hertzbeat = { monitorId: 101, app: 'mysql', syncStatus: 'synced', ownership: 'managed', collectionInterval: 60, monitorHost: null, monitorPort: null, lastError: null };
    document.body.append(el);

    await vi.waitFor(() => expect(groupsRoot(el)?.querySelector('[data-group-id="thread"]')?.textContent).toContain('11'));
    expect(el.shadowRoot?.querySelector('a[href]')).toBeNull();

    const syncBtn = [...el.shadowRoot!.querySelectorAll('button')].find((b) => b.textContent?.includes('核对状态'))!;
    syncBtn.click();
    await vi.waitFor(() => expect(resolveSyncA).toBeTypeOf('function'));

    el.resourceId = 2;
    el.hertzbeat = { monitorId: 202, app: 'postgresql', syncStatus: 'synced', ownership: 'managed', collectionInterval: 60, monitorHost: null, monitorPort: null, lastError: null };
    await vi.waitFor(() => expect(groupsRoot(el)?.querySelector('[data-group-id="connection"]')?.textContent).toContain('22'));
    expect(groupsRoot(el)?.querySelector('[data-group-id="thread"]')).toBeNull();
    await vi.waitFor(() => expect(el.shadowRoot?.querySelector('a[href]')?.getAttribute('href')).toBe('/hertzbeat-jump?monitorId=202&expectedOrigin=http%3A%2F%2F127.0.0.1%3A1157'));

    resolveSyncA(jsonRes({ error: 'HERTZBEAT_AUTH_FAILED' }, 502));
    await new Promise((r) => setTimeout(r, 10));
    await el.updateComplete;
    expect(el.shadowRoot?.querySelector('[role="alert"]')).toBeNull();
  });

  it('defers group queries while inactive and preserves native /hertzbeat-jump link with basePath', async () => {
    const win = window as { __SLIDE_CONTROL_UI_BASE_PATH__?: string };
    const prevBase = win.__SLIDE_CONTROL_UI_BASE_PATH__;
    win.__SLIDE_CONTROL_UI_BASE_PATH__ = '/ops';
    authFetch.mockImplementation(async (url: string) => {
      if (url === '/api/resources/instance/2/hertzbeat/metrics') {
        return jsonRes({
          source: 'hertzbeat',
          profileVersion: 1,
          catalogRevision: REV_A,
          monitor: { id: 202, name: 'db-b', intervalSeconds: 60, status: 'up' },
          metrics: [],
          groups: [{ id: 'basic', label: '基础信息', columns: [{ id: 'version', label: '版本', unit: null, type: 'text' }] }],
        });
      }
      if (url.endsWith('/hertzbeat/metrics/query')) {
        return jsonRes({ code: 0, data: { operation: 'latest-group', metricId: 'basic', status: 'available', time: Date.now() - 500, staleAfterMs: 60_000, rows: [{ dimension: null, values: ['8.4.0'] }] } });
      }
      return jsonRes({}, 200);
    });

    const openSpy = vi.spyOn(window, 'open');
    try {
      const el = document.createElement('hertzbeat-kpi-summary') as HertzbeatKpiSummary;
      el.resourceKind = 'instance';
      el.resourceId = 2;
      el.active = false;
      el.uiOrigin = 'http://localhost:1157';
      el.hertzbeat = { monitorId: 202, app: 'mysql', syncStatus: 'synced', ownership: 'managed', collectionInterval: 60, monitorHost: null, monitorPort: null, lastError: null };
      document.body.append(el);
      await vi.waitFor(() => expect(el.shadowRoot?.querySelector('a[href]')).not.toBeNull());
      expect(authFetch.mock.calls.some(([url]) => String(url).endsWith('/query'))).toBe(false);

      el.active = true;
      await vi.waitFor(() => expect(groupsRoot(el)?.querySelector('[data-group-id="basic"]')?.textContent).toContain('8.4.0'));

      const link = el.shadowRoot!.querySelector<HTMLAnchorElement>('a[href]')!;
      expect(link.getAttribute('href')).toBe('/ops/hertzbeat-jump?monitorId=202&expectedOrigin=http%3A%2F%2Flocalhost%3A1157');
      expect(link.getAttribute('title')).toBe('http://localhost:1157/monitors/202');
      expect(link.getAttribute('target')).toBe('_blank');
      expect(link.getAttribute('rel')).toBe('noopener noreferrer');

      const clickEvt = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
      link.dispatchEvent(clickEvt);
      expect(clickEvt.defaultPrevented).toBe(false);
      expect(openSpy).not.toHaveBeenCalled();
      expect(authFetch).not.toHaveBeenCalledWith('/api/monitoring/hertzbeat/sso-session', expect.anything());
    } finally {
      openSpy.mockRestore();
      if (prevBase === undefined) delete win.__SLIDE_CONTROL_UI_BASE_PATH__;
      else win.__SLIDE_CONTROL_UI_BASE_PATH__ = prevBase;
    }
  });

  it('shows honest empty state and sanitized sync error when no visible groups exist', async () => {
    authFetch.mockImplementation(async (url: string) => {
      if (url === '/api/resources/instance/8/hertzbeat/metrics') {
        return jsonRes({
          source: 'hertzbeat',
          profileVersion: 1,
          catalogRevision: REV_A,
          monitor: { id: 88, name: 'db-empty', intervalSeconds: 60, status: 'down' },
          metrics: [],
          groups: [],
        });
      }
      return jsonRes({ configured: false, managedInventory: false });
    });
    const el = document.createElement('hertzbeat-kpi-summary') as HertzbeatKpiSummary;
    el.resourceKind = 'instance';
    el.resourceId = 8;
    el.hertzbeat = { monitorId: 88, app: 'mysql', syncStatus: 'sync_failed', ownership: 'managed', collectionInterval: 60, monitorHost: null, monitorPort: null, lastError: 'HERTZBEAT_AUTH_FAILED' };
    document.body.append(el);

    await vi.waitFor(() => expect(groupsRoot(el)?.querySelector('app-empty-state')).toBeTruthy());
    expect(el.shadowRoot?.textContent).toContain('目标不可达');
    expect(el.shadowRoot?.textContent).toContain('HertzBeat 认证失败');
  });

  it('resets displayed metric values and sample time during refresh when monitor.id changes for the same resourceId', async () => {
    let monitorId = 101;
    let resolveSecondQuery!: (v: unknown) => void;
    const t1 = Date.now() - 10_000;
    authFetch.mockImplementation(async (url: string) => {
      if (url === '/api/resources/instance/6/hertzbeat/metrics') {
        return jsonRes({
          source: 'hertzbeat',
          profileVersion: 1,
          catalogRevision: REV_A,
          monitor: { id: monitorId, name: `db-${monitorId}`, intervalSeconds: 60, status: 'up' },
          metrics: [],
          groups: [{ id: 'status', label: '状态', columns: [{ id: 'threads', label: '连接', unit: null, type: 'number' }] }],
        });
      }
      if (url === '/api/resources/instance/6/hertzbeat/metrics/query') {
        if (monitorId === 101) {
          return jsonRes({ code: 0, data: { operation: 'latest-group', metricId: 'status', status: 'available', time: t1, staleAfterMs: 60_000, rows: [{ dimension: null, values: [77] }] } });
        }
        return new Promise((resolve) => { resolveSecondQuery = resolve; });
      }
      return jsonRes({ configured: false, managedInventory: false });
    });

    const el = document.createElement('hertzbeat-kpi-summary') as HertzbeatKpiSummary;
    el.resourceKind = 'instance';
    el.resourceId = 6;
    document.body.append(el);
    await vi.waitFor(() => expect(groupsRoot(el)?.querySelector('[data-group-id="status"]')?.textContent).toContain('77'));
    expect(el.shadowRoot?.querySelector('.header-meta')?.textContent).toContain('最近采样');

    // Simulate monitor rebuild (same resourceId, same catalogRevision, new monitor.id) during soft refresh.
    monitorId = 202;
    await el.refresh(true);
    await vi.waitFor(() => expect(resolveSecondQuery).toBeTypeOf('function'));
    await vi.waitFor(() => expect(groupsRoot(el)?.querySelector('[data-group-id="status"] [role="status"]')).toBeTruthy());
    expect(groupsRoot(el)?.querySelector('[data-group-id="status"]')?.textContent).not.toContain('77');
    expect(el.shadowRoot?.querySelector('.header-meta')?.textContent).not.toContain('最近采样');

    resolveSecondQuery(jsonRes({ code: 0, data: { operation: 'latest-group', metricId: 'status', status: 'available', time: t1 + 5000, staleAfterMs: 60_000, rows: [{ dimension: null, values: [5] }] } }));
    await vi.waitFor(() => expect(groupsRoot(el)?.querySelector('[data-group-id="status"]')?.textContent).toContain('5'));
  });

  it('displays live Cron schedule and HertzBeat schedule ownership guidance without falling back to stale local collectionInterval (#1265)', async () => {
    authFetch.mockImplementation(async (url: string) => {
      if (url === '/api/resources/instance/14/hertzbeat/metrics') {
        return jsonRes({
          source: 'hertzbeat',
          profileVersion: 1,
          catalogRevision: REV_A,
          monitor: { id: 501, name: 'cron-ora', intervalSeconds: null, cronExpression: '0 */5 * * * ?', status: 'up', instance: '192.0.2.20:1521' },
          metrics: [],
          groups: [],
        });
      }
      if (url === '/api/resources/instance/15/hertzbeat/metrics') {
        return jsonRes({
          source: 'hertzbeat',
          profileVersion: 1,
          catalogRevision: REV_A,
          monitor: { id: 502, name: 'custom-sched', intervalSeconds: null, cronExpression: null, status: 'up', instance: '192.0.2.21:3306' },
          metrics: [],
          groups: [],
        });
      }
      if (url === '/api/resources/instance/16/hertzbeat/metrics') {
        return jsonRes({
          source: 'hertzbeat',
          profileVersion: 1,
          catalogRevision: REV_A,
          monitor: { id: 503, name: 'live-interval', intervalSeconds: 300, cronExpression: null, status: 'up', instance: '192.0.2.22:3306' },
          metrics: [],
          groups: [],
        });
      }
      return jsonRes({ configured: true, managedInventory: true, uiOrigin: 'http://127.0.0.1:1157' });
    });

    const el = document.createElement('hertzbeat-kpi-summary') as HertzbeatKpiSummary;
    el.resourceKind = 'instance';
    el.resourceId = 14;
    el.uiOrigin = 'http://127.0.0.1:1157';
    el.hertzbeat = { monitorId: 501, app: 'oracle', syncStatus: 'synced', ownership: 'adopted', collectionInterval: 60, monitorHost: null, monitorPort: null, lastError: null };
    document.body.append(el);

    await vi.waitFor(() => expect(el.shadowRoot?.querySelector('.header-meta')?.textContent).toContain('Cron 0 */5 * * * ?'));
    expect(el.shadowRoot?.querySelector('.header-meta')?.textContent).not.toContain('采集周期 60s');
    expect(el.shadowRoot?.querySelector('[data-schedule-hint="hertzbeat"]')?.textContent).toContain('HertzBeat');
    expect(el.shadowRoot?.querySelector('[data-schedule-hint="hertzbeat"]')?.textContent).toContain('在 HertzBeat 中查看完整图表');

    el.resourceId = 15;
    el.hertzbeat = { monitorId: 502, app: 'mysql', syncStatus: 'synced', ownership: 'adopted', collectionInterval: 60, monitorHost: null, monitorPort: null, lastError: null };
    await vi.waitFor(() => expect(el.shadowRoot?.querySelector('.header-meta')?.textContent).toContain('自定义调度（以 HertzBeat 为准）'));
    expect(el.shadowRoot?.querySelector('.header-meta')?.textContent).not.toContain('采集周期 60s');

    el.resourceId = 16;
    el.hertzbeat = { monitorId: 503, app: 'mysql', syncStatus: 'synced', ownership: 'adopted', collectionInterval: 60, monitorHost: null, monitorPort: null, lastError: null };
    await vi.waitFor(() => expect(el.shadowRoot?.querySelector('.header-meta')?.textContent).toContain('采集周期 300s'));
  });

  describe('manual push for unbound syncStatus=none resources (#1267)', () => {
    const unboundSummary = {
      monitorId: null,
      app: null,
      syncStatus: 'none' as const,
      ownership: 'none' as const,
      collectionInterval: 60,
      monitorHost: null,
      monitorPort: null,
      lastError: null,
    };

    it('renders "推送监控到 HertzBeat" when managedInventory=true and canManage=true, prevents double-clicks, and smoothly transitions to live metrics on success', async () => {
      let bound = false;
      let syncCalls = 0;
      let resolveSync!: (v: unknown) => void;
      authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url === '/api/monitoring/hertzbeat/capabilities') {
          return jsonRes({ configured: true, managedInventory: true, uiOrigin: 'http://127.0.0.1:1157' });
        }
        if (url === '/api/resources/instance/31/hertzbeat/metrics') {
          if (!bound) return jsonRes({ error: 'HERTZBEAT_NOT_BOUND' }, 404);
          return jsonRes({
            source: 'hertzbeat',
            profileVersion: 1,
            catalogRevision: REV_A,
            monitor: { id: 601, name: 'pushed-db', intervalSeconds: 60, status: 'up', instance: '192.0.2.31:3306' },
            metrics: [],
            groups: [{ id: 'status', label: '状态信息', columns: [{ id: 'threads', label: '连接线程', unit: null, type: 'number' }] }],
          });
        }
        if (url === '/api/resources/instance/31/hertzbeat/metrics/query') {
          return jsonRes({ code: 0, data: { operation: 'latest-group', metricId: 'status', status: 'available', time: Date.now() - 1000, staleAfterMs: 60_000, rows: [{ dimension: null, values: [18] }] } });
        }
        if (url === '/api/monitoring/hertzbeat/resources/instance/31/sync' && init?.method === 'POST') {
          syncCalls += 1;
          return new Promise((resolve) => { resolveSync = resolve; });
        }
        return jsonRes({}, 500);
      });

      const updatedEvents: Event[] = [];
      const el = document.createElement('hertzbeat-kpi-summary') as HertzbeatKpiSummary;
      el.resourceKind = 'instance';
      el.resourceId = 31;
      el.canManage = true;
      el.hertzbeat = unboundSummary;
      el.addEventListener('hertzbeat-updated', (e) => updatedEvents.push(e));
      document.body.append(el);

      await vi.waitFor(() => expect(el.shadowRoot?.querySelector('[data-action="push-hertzbeat"]')?.textContent?.trim()).toBe('推送监控到 HertzBeat'));

      const pushBtn = el.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="push-hertzbeat"]')!;
      pushBtn.click();
      await el.updateComplete;
      expect(pushBtn.disabled).toBe(true);
      expect(pushBtn.textContent?.trim()).toBe('推送中…');
      // Double-click while in flight must not emit a second POST
      pushBtn.click();
      expect(syncCalls).toBe(1);

      bound = true;
      resolveSync(jsonRes({ synced: true, syncStatus: 'synced', monitorId: 601 }));

      await vi.waitFor(() => expect(groupsRoot(el)?.querySelector('[data-group-id="status"]')?.textContent).toContain('18'));
      expect(updatedEvents).toHaveLength(1);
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
    ] as const)('surfaces localized warning toast and inline alert on precondition failure %s', async (warningCode, expectedText) => {
      authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url === '/api/resources/server/32/hertzbeat/metrics') return jsonRes({ error: 'HERTZBEAT_NOT_BOUND' }, 404);
        if (url === '/api/monitoring/hertzbeat/resources/server/32/sync' && init?.method === 'POST') {
          return jsonRes({ synced: false, syncStatus: 'none', warning: warningCode });
        }
        return jsonRes({ configured: true, managedInventory: true, uiOrigin: 'http://127.0.0.1:1157' });
      });

      const el = document.createElement('hertzbeat-kpi-summary') as HertzbeatKpiSummary;
      el.resourceKind = 'server';
      el.resourceId = 32;
      el.canManage = true;
      el.capabilities = { ok: true, configured: true, managedInventory: true, uiOrigin: 'http://127.0.0.1:1157' };
      el.hertzbeat = unboundSummary;
      document.body.append(el);

      await vi.waitFor(() => expect(el.shadowRoot?.querySelector('[data-action="push-hertzbeat"]')).toBeTruthy());
      el.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="push-hertzbeat"]')!.click();

      await vi.waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
      const [message, type] = showToast.mock.calls[0];
      expect(type).toBe('warning');
      expect(message).toContain('未能推送监控到 HertzBeat');
      expect(message).toContain(expectedText);
      await el.updateComplete;
      expect(el.shadowRoot?.querySelector('[role="alert"]')?.textContent).toContain(expectedText);
      expect(el.shadowRoot?.querySelector<HTMLButtonElement>('[data-action="push-hertzbeat"]')?.disabled).toBe(false);
    });

    it('keeps read-only empty state without push button when managedInventory=false or canManage=false', async () => {
      authFetch.mockImplementation(async (url: string) => {
        if (url.endsWith('/hertzbeat/metrics')) return jsonRes({ error: 'HERTZBEAT_NOT_BOUND' }, 404);
        if (url === '/api/monitoring/hertzbeat/capabilities') {
          return jsonRes({ configured: false, managedInventory: false, uiOrigin: null });
        }
        return jsonRes({}, 500);
      });

      // Case 1: canManage=true, managedInventory=false
      const disabledEl = document.createElement('hertzbeat-kpi-summary') as HertzbeatKpiSummary;
      disabledEl.resourceKind = 'network-device';
      disabledEl.resourceId = 33;
      disabledEl.canManage = true;
      disabledEl.hertzbeat = unboundSummary;
      document.body.append(disabledEl);
      await vi.waitFor(() => expect(disabledEl.shadowRoot?.querySelector('app-empty-state')?.getAttribute('title')).toBe('未关联监控'));
      await new Promise((r) => setTimeout(r, 10));
      await disabledEl.updateComplete;
      expect(disabledEl.shadowRoot?.querySelector('[data-action="push-hertzbeat"]')).toBeNull();
      expect(disabledEl.shadowRoot?.textContent).not.toContain('推送监控到 HertzBeat');
      disabledEl.remove();

      // Case 2: canManage=false even if capabilities.managedInventory=true
      authFetch.mockClear();
      const readonlyEl = document.createElement('hertzbeat-kpi-summary') as HertzbeatKpiSummary;
      readonlyEl.resourceKind = 'instance';
      readonlyEl.resourceId = 34;
      readonlyEl.canManage = false;
      readonlyEl.capabilities = { ok: true, configured: true, managedInventory: true, uiOrigin: 'http://127.0.0.1:1157' };
      readonlyEl.hertzbeat = unboundSummary;
      document.body.append(readonlyEl);
      await vi.waitFor(() => expect(readonlyEl.shadowRoot?.querySelector('app-empty-state')?.getAttribute('title')).toBe('未关联监控'));
      expect(readonlyEl.shadowRoot?.querySelector('[data-action="push-hertzbeat"]')).toBeNull();
      expect(authFetch).toHaveBeenCalledTimes(1);
    });
  });
});
