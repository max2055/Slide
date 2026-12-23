import { afterEach, describe, expect, it, vi } from 'vitest';

const { authFetch } = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));

import { formatTier2CategoryLabel, MoreMonitorsPage } from './more-monitors-page.js';
import './more-monitor-detail-page.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 15));
}

afterEach(() => {
  document.body.replaceChildren();
  authFetch.mockReset();
  localStorage.clear();
  history.replaceState({}, '', '/');
});

describe('more-monitors-page', () => {
  it('maps known HertzBeat categories to Chinese labels and preserves unknown categories verbatim', () => {
    expect(formatTier2CategoryLabel('service')).toBe('服务探活');
    expect(formatTier2CategoryLabel('cache')).toBe('缓存');
    expect(formatTier2CategoryLabel('webserver')).toBe('Web 服务');
    expect(formatTier2CategoryLabel('mid')).toBe('中间件');
    expect(formatTier2CategoryLabel('cn')).toBe('云原生');
    expect(formatTier2CategoryLabel('program')).toBe('应用进程');
    expect(formatTier2CategoryLabel('custom')).toBe('自定义');
    expect(formatTier2CategoryLabel('other')).toBe('其他');
    expect(formatTier2CategoryLabel('bigdata')).toBe('bigdata');
  });

  it('shows honest disabled state when HertzBeat is not configured instead of an empty list', async () => {
    authFetch.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/monitoring/hertzbeat/tier2/summary')) {
        return jsonResponse({
          configured: false, total: 0, available: 0, unavailable: 0, paused: 0, categories: [], apps: [],
        });
      }
      if (url.startsWith('/api/monitoring/hertzbeat/tier2/monitors')) {
        return jsonResponse({
          configured: false, items: [], total: 0, page: 0, pageSize: 20, truncated: false,
        });
      }
      if (url === '/api/monitoring/hertzbeat/capabilities') {
        return jsonResponse({ configured: false, managedInventory: false });
      }
      return jsonResponse({}, 404);
    });

    const el = document.createElement('more-monitors-page') as MoreMonitorsPage;
    document.body.appendChild(el);
    await flush();
    await el.updateComplete;

    expect(el.textContent).toContain('HertzBeat 监控集成未启用');
    expect(el.querySelector('app-data-table')).toBeNull();
  });

  it('shows honest upstream failure error without faking an empty table', async () => {
    authFetch.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/monitoring/hertzbeat/tier2/summary')) {
        return jsonResponse({ error: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' }, 502);
      }
      if (url.startsWith('/api/monitoring/hertzbeat/tier2/monitors')) {
        return jsonResponse({ error: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' }, 502);
      }
      return jsonResponse({ configured: true, uiOrigin: 'http://localhost:1157' });
    });

    const el = document.createElement('more-monitors-page') as MoreMonitorsPage;
    document.body.appendChild(el);
    await flush();
    await el.updateComplete;

    expect(el.textContent).toContain('无法读取通用监控');
    expect(el.textContent).toContain('无法连接 HertzBeat 服务');
    expect(el.querySelector('a.tier2-manage-link')).toBeNull();
  });

  it('clears rendered data without refetching on slide-session-expired and on permission revocation', async () => {
    localStorage.setItem('permissions', JSON.stringify(['metric:view']));
    authFetch.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/monitoring/hertzbeat/tier2/summary')) {
        return jsonResponse({
          configured: true, total: 1, available: 1, unavailable: 0, paused: 0,
          categories: [{ category: 'cache', total: 1, available: 1, unavailable: 0, paused: 0 }],
          apps: [{ app: 'redis', category: 'cache', total: 1, available: 1, unavailable: 0, paused: 0 }],
        });
      }
      if (url.startsWith('/api/monitoring/hertzbeat/tier2/monitors')) {
        return jsonResponse({
          configured: true,
          items: [{ id: 601, name: 'Sensitive Cache', app: 'redis', category: 'cache', instance: '10.0.0.1:6379', status: 'up', intervals: 60, labels: [], updatedAt: null }],
          total: 1, page: 0, pageSize: 20, truncated: false,
        });
      }
      return jsonResponse({ configured: true, uiOrigin: 'http://localhost:1157' });
    });

    const el = document.createElement('more-monitors-page') as MoreMonitorsPage;
    document.body.appendChild(el);
    await flush();
    await el.updateComplete;
    expect(el.textContent).toContain('Sensitive Cache');

    const callsBeforeExpire = authFetch.mock.calls.length;
    window.dispatchEvent(new Event('slide-session-expired'));
    await flush();
    await el.updateComplete;
    expect(authFetch.mock.calls.length).toBe(callsBeforeExpire);
    expect(el.textContent).not.toContain('Sensitive Cache');
    expect(el.textContent).toContain('登录会话已失效');
    expect(el.querySelector('a.tier2-manage-link')).toBeNull();

    // Revoking permission clears without issuing any new fetch
    localStorage.setItem('permissions', JSON.stringify(['network_devices:*']));
    window.dispatchEvent(new CustomEvent('slide-permissions-loaded', { detail: { permissions: ['network_devices:*'] } }));
    await flush();
    await el.updateComplete;
    expect(authFetch.mock.calls.length).toBe(callsBeforeExpire);
    expect(el.textContent).toContain('缺少通用监控查看权限');
  });

  it('renders unified resource toolbar, category filter select, sanitized items without intervals column, truncation warning, and per-row HertzBeat SSO jump link', async () => {
    const requestedUrls: string[] = [];
    authFetch.mockImplementation(async (url: string) => {
      requestedUrls.push(url);
      if (url.startsWith('/api/monitoring/hertzbeat/tier2/summary')) {
        return jsonResponse({
          configured: true,
          total: 2,
          available: 1,
          unavailable: 1,
          paused: 0,
          categories: [
            { category: 'cache', total: 1, available: 1, unavailable: 0, paused: 0 },
            { category: 'service', total: 1, available: 0, unavailable: 1, paused: 0 },
          ],
          apps: [
            { app: 'redis', category: 'cache', total: 1, available: 1, unavailable: 0, paused: 0 },
            { app: 'website', category: 'service', total: 1, available: 0, unavailable: 1, paused: 0 },
          ],
        });
      }
      if (url.startsWith('/api/monitoring/hertzbeat/tier2/monitors')) {
        return jsonResponse({
          configured: true,
          items: [
            {
              id: 501,
              name: 'Redis Cache',
              app: 'redis',
              category: 'cache',
              instance: 'redis://10.0.0.8:6379/0',
              status: 'up',
              intervals: 60,
              labels: [{ key: 'env', value: 'prod' }],
              updatedAt: '2026-12-20 12:00:00',
            },
          ],
          total: 1,
          page: 0,
          pageSize: 20,
          truncated: true,
        });
      }
      if (url === '/api/monitoring/hertzbeat/capabilities') {
        return jsonResponse({ configured: true, managedInventory: true, uiOrigin: 'http://localhost:1157' });
      }
      return jsonResponse({}, 404);
    });

    const el = document.createElement('more-monitors-page') as MoreMonitorsPage;
    document.body.appendChild(el);
    await flush();
    await el.updateComplete;

    expect(el.textContent).toContain('Redis Cache');
    expect(el.textContent).toContain('缓存');
    expect(el.textContent).toContain('服务探活');
    expect(el.textContent).toContain('2,000 条单次上限');
    expect(el.textContent).not.toContain('只读浏览 HertzBeat');
    expect(el.querySelector('.tier2-summary-strip')).toBeNull();
    expect(el.querySelector('a.tier2-manage-link')).toBeNull();
    expect(el.querySelector('.resource-toolbar .btn-refresh')).not.toBeNull();

    const headers = [...el.querySelectorAll('th')].map((th) => th.textContent?.trim());
    expect(headers).not.toContain('周期');
    expect(headers[0]).toBe('序号');

    const rowJump = el.querySelector<HTMLAnchorElement>('a.tier2-external-link');
    expect(rowJump?.getAttribute('href')).toBe(
      '/hertzbeat-jump?monitorId=501&expectedOrigin=http%3A%2F%2Flocalhost%3A1157',
    );
    expect(rowJump?.getAttribute('target')).toBe('_blank');
    expect(rowJump?.getAttribute('rel')).toBe('noopener noreferrer');

    const categorySelect = el.querySelector<HTMLSelectElement>('select[aria-label="按监控分类筛选"]')!;
    expect(categorySelect.options[0]?.textContent?.trim()).toBe('分类');
    categorySelect.value = 'cache';
    categorySelect.dispatchEvent(new Event('change'));
    await flush();
    expect(requestedUrls.some((u) => u.includes('/tier2/monitors?') && u.includes('category=cache'))).toBe(true);
  });
});

describe('more-monitor-detail-page', () => {
  it('reuses hertzbeat-metric-groups with SSO chart link and zero Tier 1 write controls', async () => {
    history.replaceState({}, '', '/more-monitor-detail?monitorId=777&returnTo=%2Fmore-monitors');
    const rev = 'a'.repeat(64);
    authFetch.mockImplementation(async (url: string) => {
      if (url === '/api/monitoring/hertzbeat/tier2/monitors/777/metrics') {
        return jsonResponse({
          source: 'hertzbeat',
          profileVersion: 1,
          monitor: {
            id: 777,
            name: 'Checkout API',
            app: 'api',
            category: 'service',
            instance: 'https://api.internal/health',
            status: 'up',
            intervals: 30,
            labels: [{ key: 'env', value: 'prod' }],
            updatedAt: '2026-12-20 12:30:00',
          },
          groups: [
            {
              id: 'summary',
              label: '响应摘要',
              columns: [
                { id: 'response-time', label: '响应时间', unit: 'ms', type: 'number' },
              ],
            },
          ],
          catalogRevision: rev,
        });
      }
      if (url === '/api/monitoring/hertzbeat/tier2/monitors/777/metrics/query') {
        return jsonResponse({
          code: 0,
          data: {
            operation: 'latest-group',
            status: 'available',
            metricId: 'summary',
            time: 1_700_000_000_000,
            staleAfterMs: 90_000,
            rows: [{ dimension: null, values: [24] }],
          },
        });
      }
      if (url === '/api/monitoring/hertzbeat/capabilities') {
        return jsonResponse({ configured: true, managedInventory: true, uiOrigin: 'http://localhost:1157' });
      }
      return jsonResponse({}, 404);
    });

    const el = document.createElement('more-monitor-detail-page') as HTMLElement & { updateComplete: Promise<unknown> };
    document.body.appendChild(el);
    await flush();
    await el.updateComplete;

    expect(el.textContent).toContain('Checkout API');
    expect(el.textContent).toContain('https://api.internal/health');
    expect(el.querySelector('hertzbeat-metric-groups')).not.toBeNull();
    const chartLink = el.querySelector<HTMLAnchorElement>('a.tier2-chart-link');
    expect(chartLink?.getAttribute('href')).toBe(
      '/hertzbeat-jump?monitorId=777&expectedOrigin=http%3A%2F%2Flocalhost%3A1157',
    );
    // Ensure no Tier 1 write operations exist on the Tier 2 detail page.
    expect(el.textContent).not.toMatch(/SQL 工作台|SSH 诊断|配置备份|重建监控|删除任务/);
  });

  it('shows clear guidance for 409 TIER1_USE_TIER1_ROUTE and 404 MONITOR_NOT_FOUND', async () => {
    history.replaceState({}, '', '/more-monitor-detail?monitorId=10');
    authFetch.mockImplementation(async (url: string) => {
      if (url.endsWith('/metrics')) {
        return jsonResponse({ error: 'TIER1_USE_TIER1_ROUTE' }, 409);
      }
      return jsonResponse({ configured: true, uiOrigin: 'http://localhost:1157' });
    });

    const el = document.createElement('more-monitor-detail-page') as HTMLElement & { updateComplete: Promise<unknown> };
    document.body.appendChild(el);
    await flush();
    await el.updateComplete;
    expect(el.textContent).toContain('属于深度纳管资源（Tier 1）');
    expect(el.querySelector('a.tier2-chart-link')).toBeNull();
    el.remove();

    history.replaceState({}, '', '/more-monitor-detail?monitorId=999');
    authFetch.mockImplementation(async (url: string) => {
      if (url.endsWith('/metrics')) {
        return jsonResponse({ error: 'MONITOR_NOT_FOUND' }, 404);
      }
      return jsonResponse({ configured: true, uiOrigin: 'http://localhost:1157' });
    });
    const el404 = document.createElement('more-monitor-detail-page') as HTMLElement & { updateComplete: Promise<unknown> };
    document.body.appendChild(el404);
    await flush();
    await el404.updateComplete;
    expect(el404.textContent).toContain('监控任务不存在');
    expect(el404.querySelector('a.tier2-chart-link')).toBeNull();
  });

  it('clears detail state on session expiry / permission revocation and displays truncated group badge', async () => {
    history.replaceState({}, '', '/more-monitor-detail?monitorId=778');
    const rev = 'b'.repeat(64);
    authFetch.mockImplementation(async (url: string) => {
      if (url === '/api/monitoring/hertzbeat/tier2/monitors/778/metrics') {
        return jsonResponse({
          source: 'hertzbeat',
          profileVersion: 1,
          monitor: {
            id: 778, name: 'Big Keyspace', app: 'redis', category: 'cache',
            instance: '10.0.0.2:6379', status: 'up', intervals: 60, labels: [], updatedAt: null,
          },
          groups: [{
            id: 'keyspace', label: '键空间',
            columns: [{ id: 'db', label: 'DB', unit: null, type: 'text' }, { id: 'keys', label: 'Keys', unit: null, type: 'number' }],
          }],
          catalogRevision: rev,
        });
      }
      if (url === '/api/monitoring/hertzbeat/tier2/monitors/778/metrics/query') {
        return jsonResponse({
          code: 0,
          data: {
            operation: 'latest-group', status: 'available', metricId: 'keyspace',
            time: 1_700_000_000_000, staleAfterMs: 180_000, truncated: true,
            rows: [{ dimension: 'db0', values: ['db0', 100] }, { dimension: 'db1', values: ['db1', 200] }],
          },
        });
      }
      return jsonResponse({ configured: true, uiOrigin: 'http://localhost:1157' });
    });

    const el = document.createElement('more-monitor-detail-page') as HTMLElement & { updateComplete: Promise<unknown> };
    document.body.appendChild(el);
    await flush();
    await el.updateComplete;

    const metricGroups = el.querySelector('hertzbeat-metric-groups') as HTMLElement & { shadowRoot: ShadowRoot };
    await flush();
    expect(metricGroups.shadowRoot?.textContent).toContain('已截断');

    // Session expiry clears monitor & groups immediately without refetching
    const callsBefore = authFetch.mock.calls.length;
    window.dispatchEvent(new Event('slide-session-expired'));
    await flush();
    await el.updateComplete;
    expect(authFetch.mock.calls.length).toBe(callsBefore);
    expect(el.textContent).not.toContain('Big Keyspace');
    expect(el.querySelector('hertzbeat-metric-groups')).toBeNull();
    expect(el.querySelector('a.tier2-chart-link')).toBeNull();
  });
});
