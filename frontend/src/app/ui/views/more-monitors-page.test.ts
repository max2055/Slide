import { afterEach, describe, expect, it, vi } from 'vitest';
import { jsonResponse } from '../../../testing/test-harness.ts';

const { authFetch } = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));

import { formatTier2CategoryLabel, MoreMonitorsPage } from './more-monitors-page.js';
import './more-monitor-detail-page.js';

const flush = () => new Promise(r => setTimeout(r, 15));
async function mount<T extends HTMLElement & { updateComplete: Promise<unknown> }>(tag: string) {
  const el = document.createElement(tag) as T;
  document.body.appendChild(el);
  await flush();
  await el.updateComplete;
  return el;
}

afterEach(() => {
  document.body.replaceChildren(); authFetch.mockReset(); localStorage.clear(); history.replaceState({}, '', '/');
});

describe('more-monitors-page', () => {
  it('maps HertzBeat categories and shows honest disabled/upstream-failure states', async () => {
    for (const [raw, label] of [
      ['service', '服务探活'], ['cache', '缓存'], ['webserver', 'Web 服务'], ['mid', '中间件'],
      ['cn', '云原生'], ['program', '应用进程'], ['custom', '自定义'], ['other', '其他'], ['bigdata', 'bigdata'],
    ]) expect(formatTier2CategoryLabel(raw)).toBe(label);

    authFetch.mockImplementation(async (u: string) => {
      if (u.startsWith('/api/monitoring/hertzbeat/tier2/summary')) return jsonResponse({ configured: false, total: 0, available: 0, unavailable: 0, paused: 0, categories: [], apps: [] });
      if (u.startsWith('/api/monitoring/hertzbeat/tier2/monitors')) return jsonResponse({ configured: false, items: [], total: 0, page: 0, pageSize: 20, truncated: false });
      return jsonResponse({ configured: false, managedInventory: false });
    });
    const el1 = await mount<MoreMonitorsPage>('more-monitors-page');
    expect(el1.textContent).toContain('HertzBeat 监控集成未启用');
    expect(el1.querySelector('app-data-table')).toBeNull();
    el1.remove();

    authFetch.mockImplementation(async (u: string) => u.includes('/tier2/') ? jsonResponse({ error: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' }, 502) : jsonResponse({ configured: true, uiOrigin: 'http://localhost:1157' }));
    const el2 = await mount<MoreMonitorsPage>('more-monitors-page');
    expect(el2.textContent).toMatch(/无法读取通用监控.*无法连接 HertzBeat 服务/s);
    expect(el2.querySelector('a.tier2-manage-link')).toBeNull();
  });

  it('clears rendered data without refetching on session expiry and permission revocation', async () => {
    localStorage.setItem('permissions', JSON.stringify(['metric:view']));
    authFetch.mockImplementation(async (u: string) => {
      if (u.includes('/tier2/summary')) return jsonResponse({ configured: true, total: 1, available: 1, unavailable: 0, paused: 0, categories: [{ category: 'cache', total: 1, available: 1, unavailable: 0, paused: 0 }], apps: [{ app: 'redis', category: 'cache', total: 1, available: 1, unavailable: 0, paused: 0 }] });
      if (u.includes('/tier2/monitors')) return jsonResponse({ configured: true, items: [{ id: 601, name: 'Sensitive Cache', app: 'redis', category: 'cache', instance: '10.0.0.1:6379', status: 'up', intervals: 60, labels: [], updatedAt: null }], total: 1, page: 0, pageSize: 20, truncated: false });
      return jsonResponse({ configured: true, uiOrigin: 'http://localhost:1157' });
    });
    const el = await mount<MoreMonitorsPage>('more-monitors-page');
    expect(el.textContent).toContain('Sensitive Cache');

    const before = authFetch.mock.calls.length;
    window.dispatchEvent(new Event('slide-session-expired')); await flush(); await el.updateComplete;
    expect(authFetch.mock.calls.length).toBe(before);
    expect(el.textContent).not.toContain('Sensitive Cache');
    expect(el.textContent).toContain('登录会话已失效');
    expect(el.querySelector('a.tier2-manage-link')).toBeNull();

    localStorage.setItem('permissions', JSON.stringify(['network_devices:*']));
    window.dispatchEvent(new CustomEvent('slide-permissions-loaded', { detail: { permissions: ['network_devices:*'] } }));
    await flush(); await el.updateComplete;
    expect(authFetch.mock.calls.length).toBe(before);
    expect(el.textContent).toContain('缺少通用监控查看权限');
  });

  it('renders unified toolbar, category filter, sanitized items, truncation warning, and SSO jump link', async () => {
    const urls: string[] = [];
    authFetch.mockImplementation(async (u: string) => {
      urls.push(u);
      if (u.includes('/tier2/summary')) return jsonResponse({ configured: true, total: 2, available: 1, unavailable: 1, paused: 0, categories: [{ category: 'cache', total: 1, available: 1, unavailable: 0, paused: 0 }, { category: 'service', total: 1, available: 0, unavailable: 1, paused: 0 }], apps: [{ app: 'redis', category: 'cache', total: 1, available: 1, unavailable: 0, paused: 0 }, { app: 'website', category: 'service', total: 1, available: 0, unavailable: 1, paused: 0 }] });
      if (u.includes('/tier2/monitors')) return jsonResponse({ configured: true, items: [{ id: 501, name: 'Redis Cache', app: 'redis', category: 'cache', instance: 'redis://10.0.0.8:6379/0', status: 'up', intervals: 60, labels: [{ key: 'env', value: 'prod' }], updatedAt: '2026-12-20 12:00:00' }], total: 1, page: 0, pageSize: 20, truncated: true });
      if (u === '/api/monitoring/hertzbeat/capabilities') return jsonResponse({ configured: true, managedInventory: true, uiOrigin: 'http://localhost:1157' });
      return jsonResponse({}, 404);
    });
    const el = await mount<MoreMonitorsPage>('more-monitors-page');
    for (const s of ['Redis Cache', '缓存', '服务探活', '2,000 条单次上限']) expect(el.textContent).toContain(s);
    expect(el.textContent).not.toContain('只读浏览 HertzBeat');
    expect([el.querySelector('.tier2-summary-strip'), el.querySelector('a.tier2-manage-link')]).toEqual([null, null]);
    expect(el.querySelector('.resource-toolbar .btn-refresh')).not.toBeNull();
    const headers = [...el.querySelectorAll('th')].map(th => th.textContent?.trim());
    expect(headers).not.toContain('周期'); expect(headers[0]).toBe('序号');

    const jump = el.querySelector<HTMLAnchorElement>('a.tier2-external-link')!;
    expect([jump.getAttribute('href'), jump.getAttribute('target'), jump.getAttribute('rel')])
      .toEqual(['/hertzbeat-jump?monitorId=501&expectedOrigin=http%3A%2F%2Flocalhost%3A1157', '_blank', 'noopener noreferrer']);

    const catSel = el.querySelector<HTMLSelectElement>('select[aria-label="按监控分类筛选"]')!;
    expect(catSel.options[0]?.textContent?.trim()).toBe('分类');
    catSel.value = 'cache'; catSel.dispatchEvent(new Event('change')); await flush();
    expect(urls.some(u => u.includes('/tier2/monitors?') && u.includes('category=cache'))).toBe(true);
  });
});

describe('more-monitor-detail-page', () => {
  it('renders read-only metric groups with SSO chart link, handles 409/404 errors, truncation badge, and session expiry', async () => {
    // Live Tier 2 detail + zero Tier 1 write controls
    history.replaceState({}, '', '/more-monitor-detail?monitorId=777&returnTo=%2Fmore-monitors');
    authFetch.mockImplementation(async (u: string) => {
      if (u.endsWith('/777/metrics')) return jsonResponse({ source: 'hertzbeat', profileVersion: 1, monitor: { id: 777, name: 'Checkout API', app: 'api', category: 'service', instance: 'https://api.internal/health', status: 'up', intervals: 30, labels: [{ key: 'env', value: 'prod' }], updatedAt: '2026-12-20 12:30:00' }, groups: [{ id: 'summary', label: '响应摘要', columns: [{ id: 'response-time', label: '响应时间', unit: 'ms', type: 'number' }] }], catalogRevision: 'a'.repeat(64) });
      if (u.endsWith('/777/metrics/query')) return jsonResponse({ code: 0, data: { operation: 'latest-group', status: 'available', metricId: 'summary', time: 1_700_000_000_000, staleAfterMs: 90_000, rows: [{ dimension: null, values: [24] }] } });
      return jsonResponse({ configured: true, managedInventory: true, uiOrigin: 'http://localhost:1157' });
    });
    const el1 = await mount<any>('more-monitor-detail-page');
    expect(el1.textContent).toContain('Checkout API');
    expect(el1.textContent).toContain('https://api.internal/health');
    expect(el1.querySelector('hertzbeat-metric-groups')).not.toBeNull();
    expect(el1.querySelector<HTMLAnchorElement>('a.tier2-chart-link')?.getAttribute('href')).toBe('/hertzbeat-jump?monitorId=777&expectedOrigin=http%3A%2F%2Flocalhost%3A1157');
    expect(el1.textContent).not.toMatch(/SQL 工作台|SSH 诊断|配置备份|重建监控|删除任务/);
    el1.remove();

    // 409 & 404 guidance
    for (const [id, code, status, expected] of [[10, 'TIER1_USE_TIER1_ROUTE', 409, '属于深度纳管资源（Tier 1）'], [999, 'MONITOR_NOT_FOUND', 404, '监控任务不存在']] as const) {
      history.replaceState({}, '', `/more-monitor-detail?monitorId=${id}`);
      authFetch.mockImplementation(async (u: string) => u.endsWith('/metrics') ? jsonResponse({ error: code }, status) : jsonResponse({ configured: true, uiOrigin: 'http://localhost:1157' }));
      const el = await mount<any>('more-monitor-detail-page');
      expect(el.textContent).toContain(expected);
      expect(el.querySelector('a.tier2-chart-link')).toBeNull();
      el.remove();
    }

    // Truncated badge + session expiry clear
    history.replaceState({}, '', '/more-monitor-detail?monitorId=778');
    authFetch.mockImplementation(async (u: string) => {
      if (u.endsWith('/778/metrics')) return jsonResponse({ source: 'hertzbeat', profileVersion: 1, monitor: { id: 778, name: 'Big Keyspace', app: 'redis', category: 'cache', instance: '10.0.0.2:6379', status: 'up', intervals: 60, labels: [], updatedAt: null }, groups: [{ id: 'keyspace', label: '键空间', columns: [{ id: 'db', label: 'DB', unit: null, type: 'text' }, { id: 'keys', label: 'Keys', unit: null, type: 'number' }] }], catalogRevision: 'b'.repeat(64) });
      if (u.endsWith('/778/metrics/query')) return jsonResponse({ code: 0, data: { operation: 'latest-group', status: 'available', metricId: 'keyspace', time: 1_700_000_000_000, staleAfterMs: 180_000, truncated: true, rows: [{ dimension: 'db0', values: ['db0', 100] }, { dimension: 'db1', values: ['db1', 200] }] } });
      return jsonResponse({ configured: true, uiOrigin: 'http://localhost:1157' });
    });
    const el3 = await mount<any>('more-monitor-detail-page');
    await flush();
    expect(el3.querySelector('hertzbeat-metric-groups')?.shadowRoot?.textContent).toContain('已截断');
    const before = authFetch.mock.calls.length;
    window.dispatchEvent(new Event('slide-session-expired')); await flush(); await el3.updateComplete;
    expect(authFetch.mock.calls.length).toBe(before);
    expect(el3.textContent).not.toContain('Big Keyspace');
    expect([el3.querySelector('hertzbeat-metric-groups'), el3.querySelector('a.tier2-chart-link')]).toEqual([null, null]);
  });
});
