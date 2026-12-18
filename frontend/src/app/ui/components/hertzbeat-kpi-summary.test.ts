import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { authFetch, showToast } = vi.hoisted(() => ({ authFetch: vi.fn(), showToast: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));
vi.mock('./app-toast-container.js', () => ({ showToast }));

import './hertzbeat-kpi-summary.js';
import type { HertzbeatKpiSummary } from './hertzbeat-kpi-summary.js';
import { normalizeDetailTab, safeHttpOrigin } from './hertzbeat-resource-helpers.js';

const jsonRes = (body: unknown, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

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

  it('renders all metric families honestly without fabricating 0 or 100% for missing/empty/unknown', async () => {
    const now = Date.now() - 10_000;
    const metrics = [
      { id: 'linux.cpu.usage', label: 'CPU 使用率', unit: '%', valueType: 'number', dimension: null, history: true },
      { id: 'linux.memory.usage', label: '内存使用率', unit: '%', valueType: 'number', dimension: null, history: true },
      { id: 'linux.disk.usage-by-mount', label: '按挂载点使用率', unit: '%', valueType: 'number', dimension: { id: 'mounted', label: '挂载点' }, history: true },
      { id: 'dm.instance.state', label: '实例状态', unit: null, valueType: 'state', dimension: null, history: false },
      { id: 'snmp.huawei.interface-oper-state', label: '接口当前状态', unit: null, valueType: 'state', dimension: { id: 'descr', label: '接口' }, history: false },
      { id: 'postgresql.connections.by-database', label: '按库连接数', unit: '个', valueType: 'number', dimension: { id: 'db_name', label: '数据库' }, history: true },
      { id: 'mysql.threads.connected', label: '当前连接线程数', unit: '个', valueType: 'number', dimension: null, history: true },
    ];
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/hertzbeat/metrics')) {
        return jsonRes({
          source: 'hertzbeat',
          profileVersion: 1,
          monitor: { id: 42, name: 'node-1', intervalSeconds: 60, status: 'up', instance: '10.0.0.1:22' },
          metrics,
        });
      }
      if (url === '/api/monitoring/hertzbeat/capabilities') {
        return jsonRes({ configured: true, managedInventory: true, uiOrigin: 'javascript:alert(1)' });
      }
      if (url.endsWith('/hertzbeat/metrics/query')) {
        const body = JSON.parse(String(init?.body)) as { metricId: string };
        switch (body.metricId) {
          case 'linux.cpu.usage':
            return jsonRes({ code: 0, data: { operation: 'latest', metricId: body.metricId, status: 'available', time: now, staleAfterMs: 180000, rows: [{ dimension: null, value: 37.5 }] } });
          case 'linux.memory.usage':
            return jsonRes({ code: 0, data: { operation: 'latest', metricId: body.metricId, status: 'empty', time: null, staleAfterMs: null, rows: [] } });
          case 'linux.disk.usage-by-mount':
            return jsonRes({ code: 0, data: { operation: 'latest', metricId: body.metricId, status: 'stale', time: now - 300_000, staleAfterMs: 60_000, rows: [{ dimension: '/', value: 42 }, { dimension: '/data', value: 85.2 }] } });
          case 'dm.instance.state':
            return jsonRes({ code: 0, data: { operation: 'latest', metricId: body.metricId, status: 'available', time: now, staleAfterMs: null, rows: [{ dimension: null, value: 'OPEN' }] } });
          case 'snmp.huawei.interface-oper-state':
            return jsonRes({ code: 0, data: { operation: 'latest', metricId: body.metricId, status: 'available', time: now, staleAfterMs: null, rows: [{ dimension: 'GE0/0/1', value: 'up' }, { dimension: 'GE0/0/2', value: 'down' }] } });
          case 'postgresql.connections.by-database':
            return jsonRes({ code: 0, data: { operation: 'latest', metricId: body.metricId, status: 'available', time: now, staleAfterMs: null, rows: [{ dimension: 'app', value: 5 }, { dimension: 'postgres', value: 2 }] } });
          case 'mysql.threads.connected':
            return jsonRes({ code: 0, data: { operation: 'latest', metricId: body.metricId, status: 'available', time: now, staleAfterMs: null, rows: [{ dimension: null, value: null }] } });
        }
      }
      return jsonRes({}, 500);
    });

    const el = document.createElement('hertzbeat-kpi-summary') as HertzbeatKpiSummary;
    el.resourceKind = 'server';
    el.resourceId = 9;
    el.canManage = true;
    document.body.append(el);

    await vi.waitFor(() => expect(el.shadowRoot?.querySelector('[data-metric-id="linux.cpu.usage"]')?.textContent).toContain('37.5'));
    const tile = (id: string) => el.shadowRoot?.querySelector(`[data-metric-id="${id}"]`)?.textContent ?? '';
    const tileVal = (id: string) => el.shadowRoot?.querySelector(`[data-metric-id="${id}"] .kpi-value`)?.textContent?.trim() ?? '';
    expect(tile('linux.memory.usage')).toContain('未采集');
    expect(tileVal('linux.memory.usage')).not.toMatch(/\b0\b|100%/);
    expect(tile('linux.disk.usage-by-mount')).toContain('85.2');
    expect(tile('linux.disk.usage-by-mount')).toContain('已过期');
    expect(tile('dm.instance.state')).toContain('OPEN');
    expect(tile('snmp.huawei.interface-oper-state')).toContain('1 / 2');
    expect(tile('snmp.huawei.interface-oper-state')).toContain('1 断开');
    expect(tile('postgresql.connections.by-database')).toContain('7');
    expect(tile('postgresql.connections.by-database')).toContain('app');
    expect(tileVal('mysql.threads.connected')).toBe('未知');
    // Unsafe javascript: uiOrigin must not produce a link
    expect(el.shadowRoot?.querySelector('a[href]')).toBeNull();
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
    expect(link?.getAttribute('href')).toBe('http://localhost:1157/monitors/12');
    expect(link?.getAttribute('rel')).toBe('noopener noreferrer');

    const rebuildBtn = [...el.shadowRoot!.querySelectorAll('button')].find((b) => b.textContent?.includes('重建监控'))!;
    rebuildBtn.click();
    await vi.waitFor(() => expect(authFetch).toHaveBeenCalledWith('/api/monitoring/hertzbeat/resources/instance/5/rebuild', expect.objectContaining({ method: 'POST' })));
  });

  it('filters out native.* display-catalog metrics, clears state on resource switch, ignores stale action, and retries failed capabilities', async () => {
    let capsAttempts = 0;
    let resolveSyncA!: (v: unknown) => void;
    const queriedIds: string[] = [];
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/monitoring/hertzbeat/capabilities') {
        capsAttempts++;
        return capsAttempts === 1 ? jsonRes({}, 503) : jsonRes({ configured: true, managedInventory: true, uiOrigin: 'http://127.0.0.1:1157' });
      }
      if (url === '/api/resources/instance/1/hertzbeat/metrics') {
        return jsonRes({
          source: 'hertzbeat',
          profileVersion: 1,
          monitor: { id: 101, name: 'db-a', intervalSeconds: 60, status: 'up' },
          metrics: [
            { id: 'mysql.threads.connected', label: '连接线程', unit: '个', valueType: 'number', dimension: null, history: true },
            { id: 'native.status.uptime', label: '原生uptime', unit: 's', valueType: 'number', dimension: null, history: true },
            { id: 'native.innodb.reads', label: '原生reads', unit: '次', valueType: 'number', dimension: null, history: true },
          ],
        });
      }
      if (url === '/api/resources/instance/2/hertzbeat/metrics') {
        return jsonRes({
          source: 'hertzbeat',
          profileVersion: 1,
          monitor: { id: 202, name: 'db-b', intervalSeconds: 60, status: 'up' },
          metrics: [{ id: 'postgresql.connections.total', label: '连接总数', unit: '个', valueType: 'number', dimension: null, history: true }],
        });
      }
      if (url.endsWith('/hertzbeat/metrics/query')) {
        const body = JSON.parse(String(init?.body)) as { metricId: string };
        queriedIds.push(body.metricId);
        return jsonRes({ code: 0, data: { operation: 'latest', metricId: body.metricId, status: 'available', time: Date.now() - 1000, staleAfterMs: 60000, rows: [{ dimension: null, value: body.metricId.startsWith('mysql') ? 11 : 22 }] } });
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

    await vi.waitFor(() => expect(el.shadowRoot?.querySelector('[data-metric-id="mysql.threads.connected"]')?.textContent).toContain('11'));
    expect(queriedIds).toEqual(['mysql.threads.connected']);
    expect(el.shadowRoot?.querySelector('[data-metric-id^="native."]')).toBeNull();
    // Capabilities failed with 503 on first attempt, so no link yet
    expect(el.shadowRoot?.querySelector('a[href]')).toBeNull();

    // Start sync on resource 1, then immediately switch to resource 2
    const syncBtn = [...el.shadowRoot!.querySelectorAll('button')].find((b) => b.textContent?.includes('核对状态'))!;
    syncBtn.click();
    await vi.waitFor(() => expect(resolveSyncA).toBeTypeOf('function'));

    el.resourceId = 2;
    el.hertzbeat = { monitorId: 202, app: 'postgresql', syncStatus: 'synced', ownership: 'managed', collectionInterval: 60, monitorHost: null, monitorPort: null, lastError: null };
    await vi.waitFor(() => expect(el.shadowRoot?.querySelector('[data-metric-id="postgresql.connections.total"]')?.textContent).toContain('22'));
    // Old MySQL tile must be gone, and capabilities retry on attempt 2 must render link for 202
    expect(el.shadowRoot?.querySelector('[data-metric-id="mysql.threads.connected"]')).toBeNull();
    await vi.waitFor(() => expect(el.shadowRoot?.querySelector('a[href]')?.getAttribute('href')).toBe('http://127.0.0.1:1157/monitors/202'));

    // Resolve stale sync from resource 1 with an error; must NOT pollute resource 2
    resolveSyncA(jsonRes({ error: 'HERTZBEAT_AUTH_FAILED' }, 502));
    await new Promise((r) => setTimeout(r, 10));
    await el.updateComplete;
    expect(el.shadowRoot?.querySelector('[role="alert"]')).toBeNull();
  });

  it('opens slide-sso.html with origin-bound fragment tokens and guards fallback and popup lifecycle', async () => {
    let ssoCalls = 0;
    let ssoHandler: () => Promise<ReturnType<typeof jsonRes>> = async () => jsonRes({
      token: 'tok-abc',
      refreshToken: 'ref-xyz',
      uiOrigin: 'http://localhost:1157',
      user: { name: 'admin', role: '["admin"]' },
    });
    authFetch.mockImplementation(async (url: string) => {
      if (url === '/api/monitoring/hertzbeat/capabilities') {
        return jsonRes({ configured: true, managedInventory: true, uiOrigin: 'http://localhost:1157' });
      }
      if (url === '/api/resources/instance/2/hertzbeat/metrics') {
        return jsonRes({ source: 'hertzbeat', profileVersion: 1, monitor: { id: 202, name: 'db-b', intervalSeconds: 60, status: 'up' }, metrics: [] });
      }
      if (url === '/api/monitoring/hertzbeat/sso-session') {
        ssoCalls += 1;
        return ssoHandler();
      }
      return jsonRes({}, 200);
    });

    const el = document.createElement('hertzbeat-kpi-summary') as HTMLElement & Record<string, unknown>;
    el.resourceKind = 'instance';
    el.resourceId = 2;
    el.uiOrigin = 'http://localhost:1157';
    el.hertzbeat = { monitorId: 202, app: 'mysql', syncStatus: 'synced', ownership: 'managed', collectionInterval: 60, monitorHost: null, monitorPort: null, lastError: null };
    document.body.append(el);
    await vi.waitFor(() => expect(el.shadowRoot?.querySelector('a[href]')?.getAttribute('href')).toBe('http://localhost:1157/monitors/202'));

    const link = el.shadowRoot!.querySelector<HTMLAnchorElement>('a[href]')!;
    const replace = vi.fn();
    const close = vi.fn();
    const popup = { closed: false, opener: window as unknown, location: { replace }, close };
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
    try {
      link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
      await vi.waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
      expect(popup.opener).toBeNull();
      const ssoUrl = new URL(replace.mock.calls[0][0]);
      expect(ssoUrl.origin).toBe('http://localhost:1157');
      expect(ssoUrl.pathname).toBe('/slide-sso.html');
      expect(ssoUrl.searchParams.get('next')).toBe('/monitors/202');
      const hash = new URLSearchParams(ssoUrl.hash.slice(1));
      expect(hash.get('t')).toBe('tok-abc');
      expect(hash.get('r')).toBe('ref-xyz');
      expect(JSON.parse(hash.get('u')!)).toEqual({ name: 'admin', role: '["admin"]' });

      // 409 falls back to direct monitor URL
      ssoHandler = async () => jsonRes({ error: 'HERTZBEAT_SSO_BRIDGE_UNAVAILABLE' }, 409);
      link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
      await vi.waitFor(() => expect(replace).toHaveBeenCalledTimes(2));
      expect(replace.mock.calls[1][0]).toBe('http://localhost:1157/monitors/202');

      // Mismatched uiOrigin (e.g. HertzBeat rotated while tab stayed open) falls back without #t=
      ssoHandler = async () => jsonRes({ token: 'tok-new', uiOrigin: 'http://hb-new:1157', user: { name: 'admin' } });
      link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
      await vi.waitFor(() => expect(replace).toHaveBeenCalledTimes(3));
      expect(replace.mock.calls[2][0]).toBe('http://localhost:1157/monitors/202');
      expect(replace.mock.calls[2][0]).not.toContain('#t=');

      // Missing uiOrigin also falls back without #t=
      ssoHandler = async () => jsonRes({ token: 'tok-no-origin', user: { name: 'admin' } });
      link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
      await vi.waitFor(() => expect(replace).toHaveBeenCalledTimes(4));
      expect(replace.mock.calls[3][0]).toBe('http://localhost:1157/monitors/202');

      // Blocked popup (window.open returns null) neither calls preventDefault nor mints a JWT
      const callsBeforeBlocked = ssoCalls;
      openSpy.mockReturnValueOnce(null);
      const blockedEvt = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
      link.dispatchEvent(blockedEvt);
      expect(blockedEvt.defaultPrevented).toBe(false);
      await new Promise((r) => setTimeout(r, 10));
      expect(ssoCalls).toBe(callsBeforeBlocked);

      // Re-entrancy guard ignores double-click while in flight; closing popup mid-fetch does not reopen
      let releaseFetch!: (res: ReturnType<typeof jsonRes>) => void;
      ssoHandler = () => new Promise<ReturnType<typeof jsonRes>>((resolve) => { releaseFetch = resolve; });
      const callsBeforeDouble = ssoCalls;
      const opensBeforeDouble = openSpy.mock.calls.length;
      const firstEvt = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
      const secondEvt = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
      link.dispatchEvent(firstEvt);
      link.dispatchEvent(secondEvt);
      expect(firstEvt.defaultPrevented).toBe(true);
      expect(secondEvt.defaultPrevented).toBe(true);
      expect(ssoCalls).toBe(callsBeforeDouble + 1);
      expect(openSpy.mock.calls.length).toBe(opensBeforeDouble + 1);
      popup.closed = true;
      releaseFetch(jsonRes({ token: 'tok-late', uiOrigin: 'http://localhost:1157' }));
      await new Promise((r) => setTimeout(r, 10));
      expect(replace).toHaveBeenCalledTimes(4);
      expect(openSpy.mock.calls.length).toBe(opensBeforeDouble + 1);

      // Cross-context replace failure is caught and closes the popup (after guard cleared)
      popup.closed = false;
      replace.mockImplementationOnce(() => { throw new Error('cross-context'); });
      ssoHandler = async () => jsonRes({ token: 'tok-err', uiOrigin: 'http://localhost:1157' });
      link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
      await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    } finally {
      openSpy.mockRestore();
    }
  });
});
