import { afterEach, describe, expect, it, vi } from "vitest";
import * as api from '../../../api/index.js';
import "./event-center.js";
import { EventCenterPage } from './event-center.js';

describe("event center navigation", () => {
  afterEach(() => {
    document.body.replaceChildren();
    window.history.replaceState({}, "", "/");
    vi.restoreAllMocks();
  });

  async function renderAt(path: string, permissions = ['alert:view']) {
    window.history.replaceState({}, "", path);
    const element = new EventCenterPage();
    element.permissions = new Set(permissions);
    document.body.append(element);
    await element.updateComplete;
    return element;
  }

  const base = '/api/monitoring/hertzbeat/events';
  const incidentsBase = '/api/monitoring/hertzbeat/integration-incidents';
  const normalized = (items: unknown[] = [], enabled = true) =>
    Response.json({ enabled, upstreamStatus: enabled ? 'fresh' : 'disabled', nextOffset: null, items });
  const incidentPage = (overrides: Record<string, unknown> = {}) =>
    Response.json({
      enabled: true,
      sourceId: 'hb-main',
      activeCount: 0,
      resolvedCount: 0,
      total: 0,
      items: [],
      nextOffset: null,
      ...overrides,
    });
  const legacyPage = (items: unknown[] = []) => Response.json({ items, total: items.length });
  const external = (id: number, title: string, startedAt: number, kind: 'alert' | 'group' = 'alert') => ({
    id, kind, title, status: 'firing', startedAt, endedAt: null, lastSeenAt: startedAt,
    resource: { type: 'instance', id: 101 }, severity: 'critical',
  });
  const legacy = (id: number, title: string, startedAt: number) => ({
    id, title, created_at: new Date(startedAt).toISOString(), status: 'open', severity: 'p0',
  });

  it("exposes alert and delivery views and restores the requested view", async () => {
    vi.spyOn(api, 'authFetch').mockImplementation(async path => path.startsWith(base) ? normalized([], false) : legacyPage());
    const element = await renderAt("/events?view=aggregate", ["alert:view", "chat:view", "config:view", "notification:view"]);
    const root = element.shadowRoot!;

    expect([...root.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent?.trim())).toEqual([
      "活动告警", "历史告警", "聚合事件", "通知投递",
    ]);
    await vi.waitFor(() => expect(root.querySelector("hertzbeat-event-list")).not.toBeNull());
    expect(root.querySelector("event-management-page")).toBeNull();
  });
  it('waits for aggregate authority and unmounts facts on revocation', async () => {
    vi.spyOn(api, 'authFetch').mockImplementation(async path => path.startsWith(base) ? normalized() : legacyPage());
    const element = await renderAt('/events?view=aggregate');
    element.permissions = null; await element.updateComplete;
    expect(element.shadowRoot!.querySelector('[role="status"]')?.textContent).toContain('正在确认访问权限');
    expect(element.shadowRoot!.querySelector('hertzbeat-event-list')).toBeNull();
    window.dispatchEvent(new CustomEvent('slide-permissions-loaded', {detail:{permissions:['alert:view']}})); await element.updateComplete;
    expect(element.shadowRoot!.querySelector('hertzbeat-event-list')).not.toBeNull();
    window.dispatchEvent(new CustomEvent('slide-permissions-loaded', {detail:{permissions:[]}})); await element.updateComplete;
    expect(element.shadowRoot!.querySelector('hertzbeat-event-list')).toBeNull();
    expect(element.shadowRoot!.querySelector('app-empty-state')?.getAttribute('title')).toBe('无访问权限');
  });

  it("keeps old rules navigation on the event center without a rule editor", async()=>{
    vi.spyOn(api, 'authFetch').mockImplementation(async path => path.startsWith(base) ? normalized() : legacyPage());
    const element=await renderAt('/events?view=rules');
    expect(element.shadowRoot!.querySelector('hertzbeat-event-list')?.shadowRoot?.querySelector('[aria-label="事件状态筛选"]')).not.toBeNull();
    expect(element.shadowRoot!.querySelector('alerts-page[mode="rules"]')).toBeNull();
    expect(element.shadowRoot!.querySelector('a[href="/?tab=instances-db"]')).toBeNull();
  });

  it('shows native alerts and keeps internal records out of the event center', async () => {
    const request = vi.spyOn(api, 'authFetch').mockImplementation(async path => {
      if (path.startsWith(base)) return normalized([external(12, '当前 HertzBeat 告警', 30_000)]);
      if (path.startsWith(incidentsBase)) return incidentPage();
      if (path === '/api/platform/system-events') return Response.json({ items: [], truncated: false });
      return new Response(null, { status: 403 });
    });
    const element = await renderAt('/events', ['alert:view', 'chat:view', 'config:view']);
    const root = element.shadowRoot!;
    await vi.waitFor(() => expect(root.querySelector('hertzbeat-event-list')?.shadowRoot
      ?.querySelector('[data-event-key]')?.textContent).toBe('当前 HertzBeat 告警'));
    // Issue #1238: Event Center reads authorized HertzBeat integration incidents alongside alerts,
    // while keeping legacy /api/platform/system-events out of the Event Center.
    expect(request.mock.calls.map(([path]) => path).sort()).toEqual([
      `${base}?kind=alert&limit=25&offset=0&status=open`,
      `${incidentsBase}?status=active&limit=20&offset=0`,
    ]);
    expect([...root.querySelectorAll('[role="tab"]')].map(tab => tab.textContent?.trim())).not.toContain('平台异常');
    expect(root.querySelector('system-events-page')).toBeNull();
  });

  it('loads HertzBeat aggregate groups immediately and follows the cursor', async () => {
    const request = vi.spyOn(api, 'authFetch').mockImplementation(async path => {
      if (path.startsWith(incidentsBase)) return incidentPage();
      if (!path.startsWith(base)) return new Response(null, { status: 403 });
      const offset = new URL(path, location.origin).searchParams.get('offset');
      return Response.json({ enabled: true, upstreamStatus: 'fresh', nextOffset: offset === '0' ? 25 : null,
        items: [external(offset === '0' ? 7 : 8, offset === '0' ? '首页事件' : '第二页事件', 30_000, 'group')] });
    });
    const element = await renderAt('/events?view=aggregate&eventList=other');
    const root = element.shadowRoot!;
    const list = () => root.querySelector('hertzbeat-event-list')?.shadowRoot;
    await vi.waitFor(() => expect(list()?.querySelector('[data-event-key]')?.textContent).toBe('首页事件'));
    expect(list()?.textContent).not.toContain('历史未归类');
    [...list()!.querySelectorAll('button')].find(button => button.textContent === '下一页')!.click();
    await vi.waitFor(() => expect(list()?.querySelector('[data-event-key]')?.textContent).toBe('第二页事件'));
    expect(request.mock.calls.map(([path]) => path).filter(path => path.startsWith(base))).toEqual([
      `${base}?kind=group&limit=25&offset=0&groupStatus=open`,
      `${base}?kind=group&limit=25&offset=25&groupStatus=open`,
    ]);
  });

  it('reads the resource window solely from HertzBeat and clears rows on denial', async () => {
    const query = new URLSearchParams({ resource: 'instance:101', from: '2026-10-31T00:00:00.000Z', to: '2026-10-31T01:00:00.000Z' });
    const resourcePath = `${base}?kind=alert&limit=50&offset=0&${query}`;
    const request = vi.spyOn(api, 'authFetch').mockImplementation(async path => path === resourcePath
      ? Response.json({ enabled: true, upstreamStatus: 'fresh', nextOffset: null, total: 1, items: [external(7, '资源告警', 30_000)] })
      : new Response(null, { status: 403 }));
    const element = await renderAt('/events?view=aggregate&' + query);
    const windowRoot = element.shadowRoot!.querySelector('resource-event-context')!.shadowRoot!;
    await vi.waitFor(() => expect(windowRoot.querySelector('[data-event-key]')?.textContent).toContain('资源告警'));
    expect(windowRoot.textContent).toContain('共 1 项');
    expect(request.mock.calls.map(([path]) => path)).toEqual([resourcePath]);
    request.mockResolvedValue(new Response(null, { status: 404 }));
    const shifted = new URL(location.href);
    shifted.searchParams.set('to', '2026-10-31T02:00:00.000Z');
    window.history.replaceState({}, '', shifted);
    window.dispatchEvent(new PopStateEvent('popstate'));
    await vi.waitFor(() => expect(windowRoot.querySelector('[role="alert"]')?.textContent).toContain('无权读取此资源事件'));
    expect(windowRoot.querySelector('[data-event-key]')).toBeNull();
    expect(request.mock.calls.every(([path]) => path.startsWith(base))).toBe(true);
  });

  it('keeps the event center on HertzBeat when it is temporarily disabled', async () => {
    vi.spyOn(api, 'authFetch').mockImplementation(async path => path.startsWith(base) ? normalized([], false) : legacyPage());
    const element = await renderAt('/events?view=rules');
    const list = element.shadowRoot!.querySelector('hertzbeat-event-list')!;
    await vi.waitFor(() => expect(list.shadowRoot?.querySelector('[role="alert"]')?.textContent).toContain('监控告警暂不可用'));
    expect(element.shadowRoot?.querySelector('event-management-page')).toBeNull();
    expect(list.shadowRoot?.querySelector('app-empty-state')).toBeNull();
  });
  it("writes tab changes to the URL and responds to popstate", async () => {
    vi.spyOn(api, 'authFetch').mockImplementation(async path => path.startsWith(base) ? normalized() : legacyPage());
    const element = await renderAt("/events?view=active", ["alert:view", "notification:view"]);
    const tabs = element.shadowRoot!.querySelectorAll<HTMLButtonElement>('[role="tab"]');

    [...tabs].find(tab => tab.textContent?.trim() === '通知投递')!.click();
    await element.updateComplete;
    expect(new URL(window.location.href).searchParams.get("view")).toBe("notifications");
    expect(element.shadowRoot!.querySelector('hertzbeat-delivery-receipts')).not.toBeNull();

    window.history.replaceState({}, "", "/events");
    window.dispatchEvent(new PopStateEvent("popstate"));
    await element.updateComplete;
    expect(element.shadowRoot!.querySelector('.tab.active')?.textContent?.trim()).toBe("活动告警");
  });

  it('shows monitoring delivery receipts without fetching legacy notification endpoints for an alert-only viewer', async () => {
    const request = vi.spyOn(api, 'authFetch').mockResolvedValue(Response.json({ enabled: true, items: [], nextOffset: null }));
    const element = await renderAt('/events?view=notifications');
    expect([...element.shadowRoot!.querySelectorAll('[role="tab"]')].map(tab => tab.textContent?.trim())).toEqual(['活动告警', '历史告警', '聚合事件', '通知投递']);
    expect(element.shadowRoot!.querySelector('hertzbeat-delivery-receipts')).not.toBeNull();
    expect(element.shadowRoot!.querySelector('alerts-page')).toBeNull();
    expect(request.mock.calls.some(([url]) => url.startsWith('/api/notification/'))).toBe(false);
  });

  it('shows channel outcomes with links to the exact occurrence for a resource alert viewer', async () => {
    const items = [
      { outcome: 'accepted', httpStatus: 200 }, { outcome: 'failed', httpStatus: 503 }, { outcome: 'unknown', httpStatus: null },
    ].map((signal, index) => ({
      ...signal, alertId: 123, alertTitle: '实例连接总数', startedAt: 1000, observedAt: 2000,
      attemptId: 'attempt-' + index, channel: 'webhook',
    }));
    const request = vi.spyOn(api, 'authFetch').mockResolvedValue(Response.json({ enabled: true, items, nextOffset: null }));
    const element = await renderAt('/events?view=notifications');
    const root = element.shadowRoot!;
    const receipts = root.querySelector('hertzbeat-delivery-receipts')?.shadowRoot;
    await vi.waitFor(() => expect(receipts?.querySelectorAll('tbody tr')).toHaveLength(3));
    expect(root.querySelector('alerts-page')).toBeNull();
    expect(request.mock.calls.map(([url]) => url)).toEqual(['/api/monitoring/hertzbeat/delivery-receipts?offset=0']);
    expect(receipts?.textContent).toContain('接收成功');
    expect(receipts?.textContent).toContain('HTTP 503');
    expect(receipts?.textContent).toContain('结果未知');
    expect(receipts?.querySelector('tbody a')?.getAttribute('href')).toContain('hertzbeat=alert%3A123');
  });

  it('lists HertzBeat alerts exclusively without mounting legacy Slide alert views', async () => {
    vi.spyOn(api, 'authFetch').mockImplementation(async path => path.startsWith(base)
      ? normalized([external(7, 'HertzBeat 记录', 30_000), external(8, '较早记录', 10_000)])
      : legacyPage([]));
    const element = await renderAt('/events?view=active&eventSource=slide');
    const list = element.shadowRoot!.querySelector('hertzbeat-event-list')!.shadowRoot!;
    await vi.waitFor(() => expect([...list.querySelectorAll<HTMLAnchorElement>('[data-event-key]')]
      .map(row => [row.textContent, row.getAttribute('data-event-key'), row.getAttribute('href')])).toEqual([
      ['HertzBeat 记录', 'hertzbeat:alert:7', '/events?view=active&hertzbeat=alert%3A7'],
      ['较早记录', 'hertzbeat:alert:8', '/events?view=active&hertzbeat=alert%3A8'],
    ]));
    expect(element.shadowRoot!.querySelector('[aria-label="告警来源"]')).toBeNull();
    expect(element.shadowRoot!.querySelector('alerts-page')).toBeNull();
    expect(element.shadowRoot!.querySelector('event-management-page')).toBeNull();
  });

  it('paginates HertzBeat groups without fetching legacy Slide event pages', async () => {
    const time = 2_000_000;
    const hz = Array.from({ length: 30 }, (_, i) => external(i + 1, `监控组 ${i}`, time - i * 2000, 'group'));
    const request = vi.spyOn(api, 'authFetch').mockImplementation(async path => {
      if (path.startsWith(incidentsBase)) return incidentPage();
      const query = new URL(path, location.origin).searchParams;
      const offset = Number(query.get('offset'));
      const slice = hz.slice(offset, offset + 25);
      return Response.json({ enabled: true, upstreamStatus: 'fresh', nextOffset: offset + 25 < hz.length ? offset + 25 : null, items: slice });
    });
    const page = await renderAt('/events?view=aggregate');
    const list = page.shadowRoot!.querySelector('hertzbeat-event-list')!.shadowRoot!;
    const keys = () => Array.from(list.querySelectorAll('[data-event-key]'), row => row.getAttribute('data-event-key'));
    await vi.waitFor(() => expect(keys()).toHaveLength(25));
    const first = keys();
    [...list.querySelectorAll('button')].find(button => button.textContent === '下一页')!.click();
    await vi.waitFor(() => expect(keys()).toHaveLength(5));
    expect(new Set([...first, ...keys()]).size).toBe(30);
    expect(request.mock.calls.map(([path]) => path).filter(path => !path.startsWith(incidentsBase))).toEqual([
      `${base}?kind=group&limit=25&offset=0&groupStatus=open`,
      `${base}?kind=group&limit=25&offset=25&groupStatus=open`,
    ]);
  });

  it('shows a read error when HertzBeat event sync returns 503 without falling back to legacy alerts', async () => {
    vi.spyOn(api, 'authFetch').mockResolvedValue(new Response(null, { status: 503 }));
    const page = await renderAt('/events');
    const list = page.shadowRoot!.querySelector('hertzbeat-event-list')!.shadowRoot!;
    await vi.waitFor(() => expect(list.querySelector('[role="alert"]')?.textContent).toContain('503'));
    expect(list.querySelector('[data-event-key]')).toBeNull();
    expect(list.querySelector('app-empty-state')).toBeNull();
  });

  it('erases the current feed when an authorization check fails', async () => {
    let denied = false;
    vi.spyOn(api, 'authFetch').mockImplementation(async (path) => {
      if (denied) return new Response(null, { status: 403 });
      if (path.startsWith(incidentsBase)) return incidentPage();
      return normalized([external(7, '原先授权的告警', 30_000)]);
    });
    const page = await renderAt('/events');
    const list = page.shadowRoot!.querySelector('hertzbeat-event-list')!.shadowRoot!;
    await vi.waitFor(() => expect(list.querySelector('[data-event-key]')).not.toBeNull());
    denied = true;
    list.querySelector<HTMLButtonElement>('.btn-refresh')!.click();
    await vi.waitFor(() => expect(list.querySelector('[role="alert"]')?.textContent).toContain('访问权限已变更'));
    expect(list.querySelector('[data-event-key]')).toBeNull();
  });

  it('opens platform diagnostics from a platform alert detail', async () => {
    vi.spyOn(api, 'authFetch').mockResolvedValue(Response.json({
      ...external(5, 'Slide API 就绪检查失败', 10_000),
      resource: { type: 'platform', id: 2 }, investigationBlock: 'platform',
    }));
    const page = await renderAt('/events?view=active&hertzbeat=alert%3A5');
    page.permissions = new Set(['alert:view', 'config:view', 'chat:view']);
    const detail = page.shadowRoot!.querySelector('hertzbeat-event-list')!.shadowRoot!;
    await vi.waitFor(() => expect(detail.querySelector('a[href="/health?view=observations"]')?.textContent).toBe('查看平台诊断'));
    expect(detail.textContent).toContain('Slide 平台');
    expect(detail.textContent).not.toContain('发起调查');
  });

  it('renders Tier 2 alerts with monitor detail and HertzBeat SSO jump links while hiding investigation launch', async () => {
    const tier2Alert = {
      ...external(41, 'Redis 连接数过高', 20_000),
      resource: { type: 'tier2_monitor', id: 501, app: 'redis' },
      sourceHref: 'https://hb.internal/monitors/501',
      investigationBlock: 'tier2',
    };
    vi.spyOn(api, 'authFetch').mockImplementation(async (path) => {
      if (path === `${base}/alert/41`) return Response.json(tier2Alert);
      return normalized([tier2Alert]);
    });

    // List row shows sanitized Tier 2 resource label
    const listPage = await renderAt('/events?view=active', ['alert:view', 'metric:view', 'chat:view']);
    const listRoot = listPage.shadowRoot!.querySelector('hertzbeat-event-list')!.shadowRoot!;
    await vi.waitFor(() => expect(listRoot.querySelector('[data-event-key="hertzbeat:alert:41"]')?.textContent).toBe('Redis 连接数过高'));
    expect(listRoot.textContent).toContain('redis #501');

    // Detail view hides 「发起调查」 and renders 「查看监控」 + 「在 HertzBeat 中查看」
    document.body.replaceChildren();
    const detailPage = await renderAt('/events?view=active&hertzbeat=alert%3A41', ['alert:view', 'metric:view', 'chat:view']);
    const detailRoot = detailPage.shadowRoot!.querySelector('hertzbeat-event-list')!.shadowRoot!;
    await vi.waitFor(() => expect(detailRoot.querySelector('h2')?.textContent).toBe('Redis 连接数过高'));
    expect(detailRoot.textContent).not.toContain('发起调查');
    const monitorLink = detailRoot.querySelector<HTMLAnchorElement>('.actions a.btn-primary');
    expect(monitorLink?.textContent).toBe('查看监控');
    const monitorUrl = new URL(monitorLink!.getAttribute('href')!, location.origin);
    expect(monitorUrl.pathname).toBe('/more-monitor-detail');
    expect(monitorUrl.searchParams.get('monitorId')).toBe('501');
    expect(monitorUrl.searchParams.get('returnTo')).toBe('/events?view=active&hertzbeat=alert%3A41');

    const hbJumpLink = detailRoot.querySelector<HTMLAnchorElement>('.actions a.btn');
    expect(hbJumpLink?.textContent).toBe('在 HertzBeat 中查看');
    expect(hbJumpLink?.getAttribute('target')).toBe('_blank');
    expect(hbJumpLink?.getAttribute('rel')).toBe('noopener noreferrer');
    const jumpUrl = new URL(hbJumpLink!.getAttribute('href')!, location.origin);
    expect(jumpUrl.pathname).toBe('/hertzbeat-jump');
    expect(jumpUrl.searchParams.get('monitorId')).toBe('501');
    expect(jumpUrl.searchParams.get('expectedOrigin')).toBe('https://hb.internal');

    // When sourceHref is omitted, external jump link is omitted while 「查看监控」 remains
    document.body.replaceChildren();
    vi.spyOn(api, 'authFetch').mockResolvedValue(Response.json({
      ...tier2Alert,
      sourceHref: undefined,
      investigationId: 'stale-should-not-render',
      investigationStatus: 'running',
    }));
    const noOriginPage = await renderAt('/events?view=active&hertzbeat=alert%3A41', ['alert:view', 'metric:view', 'chat:view']);
    const noOriginRoot = noOriginPage.shadowRoot!.querySelector('hertzbeat-event-list')!.shadowRoot!;
    await vi.waitFor(() => expect(noOriginRoot.querySelector('.actions a.btn-primary')?.textContent).toBe('查看监控'));
    expect(noOriginRoot.querySelector('.actions a.btn')).toBeNull();
    expect(noOriginRoot.textContent).not.toContain('调查中');

    // Subpath deployment preserves basePath on monitor link and strips basePath in returnTo
    document.body.replaceChildren();
    (window as unknown as { __SLIDE_CONTROL_UI_BASE_PATH__?: string }).__SLIDE_CONTROL_UI_BASE_PATH__ = '/slide';
    try {
      vi.spyOn(api, 'authFetch').mockResolvedValue(Response.json(tier2Alert));
      const subpathPage = await renderAt('/slide/events?view=active&hertzbeat=alert%3A41', ['alert:view', 'metric:view']);
      const subpathRoot = subpathPage.shadowRoot!.querySelector('hertzbeat-event-list')!.shadowRoot!;
      await vi.waitFor(() => expect(subpathRoot.querySelector('.actions a.btn-primary')?.textContent).toBe('查看监控'));
      const subMonitorUrl = new URL(subpathRoot.querySelector<HTMLAnchorElement>('.actions a.btn-primary')!.getAttribute('href')!, location.origin);
      expect(subMonitorUrl.pathname).toBe('/slide/more-monitor-detail');
      expect(subMonitorUrl.searchParams.get('returnTo')).toBe('/events?view=active&hertzbeat=alert%3A41');
      const subJumpUrl = new URL(subpathRoot.querySelector<HTMLAnchorElement>('.actions a.btn')!.getAttribute('href')!, location.origin);
      expect(subJumpUrl.pathname).toBe('/slide/hertzbeat-jump');
    } finally {
      delete (window as unknown as { __SLIDE_CONTROL_UI_BASE_PATH__?: string }).__SLIDE_CONTROL_UI_BASE_PATH__;
    }
  });

  it('puts alert state and investigation beside the title and only shows relevant times', async () => {
    const alert = { ...external(26, '实例连接总数', 30_000), investigationId: 'example', investigationStatus: 'succeeded' };
    const fetch = vi.spyOn(api, 'authFetch').mockImplementation(async () => Response.json(alert));
    const page = await renderAt('/events?view=active&hertzbeat=alert%3A26');
    const root = page.shadowRoot!.querySelector('hertzbeat-event-list')!.shadowRoot!;
    await vi.waitFor(() => expect(root.querySelector('h2')?.textContent).toBe('实例连接总数'));
    const header = root.querySelector('.record-header')!;
    expect([...header.querySelectorAll('app-badge')].map(badge => badge.textContent?.trim().split('\n')[0])).toEqual(['告警中', '严重']);
    expect(header.querySelector('a[href="/workbench?investigation=example"]')?.textContent).toBe('查看调查');
    expect([...root.querySelectorAll('dt')].map(item => item.textContent)).toEqual(['资源', '开始时间']);
    fetch.mockImplementation(async () => Response.json({ ...alert, status: 'resolved', endedAt: 50_000 }));
    root.querySelector<HTMLButtonElement>('.btn-refresh')!.click();
    await vi.waitFor(() => expect([...root.querySelectorAll('dt')].map(item => item.textContent)).toEqual(['资源', '开始时间', '恢复时间']));
  });

  it('lists linked alerts and preserves a return to their group without rendering empty facts', async () => {
    const member = external(26, '实例连接总数', 30_000);
    const group = { ...external(25, 'HertzBeat 聚合告警', 30_000, 'group'), resource: null, severity: null, members: [member], memberCount: 1 };
    vi.spyOn(api, 'authFetch').mockImplementation(async path => Response.json(path.endsWith('/group/25') ? group : member));
    const page = await renderAt('/events?view=aggregate&hertzbeat=group%3A25', ['alert:view', 'chat:view']);
    const root = () => page.shadowRoot!.querySelector('hertzbeat-event-list')!.shadowRoot!;
    await vi.waitFor(() => expect(root().querySelector('h3')?.textContent).toBe('关联告警'));
    expect(root().querySelector('h2')?.textContent).toBe('聚合事件');
    expect([...root().querySelectorAll('dt')].map(item => item.textContent)).toEqual(['开始时间']);
    expect(root().textContent).not.toContain('可见成员');
    expect(root().querySelector('.record-header button')?.textContent).toBe('发起调查');
    const child = new URL(root().querySelector('.related a')!.getAttribute('href')!, location.origin);
    expect(child.searchParams.get('returnTo')).toBe('/events?view=aggregate&hertzbeat=group%3A25');
    window.history.replaceState({}, '', child);
    window.dispatchEvent(new PopStateEvent('popstate'));
    await vi.waitFor(() => expect(root().querySelector('.line a')?.textContent).toContain('返回聚合事件'));
  });

  it('separates unresolved and recovered alerts and returns from detail to the history list', async () => {
    const active = external(27, '未恢复记录', 1796745841549);
    const recovered = { ...external(25, '已恢复记录', 1796745841549), status: 'resolved',
      endedAt: 1796746381633, lastSeenAt: 1796746381633, investigationId: '2ac018e5-5118-4a50-b2ea-702b0d6b60f1' };
    const request = vi.spyOn(api, 'authFetch').mockImplementation(async path => {
      if (path === `${base}/alert/25`) return Response.json(recovered);
      if (path === `${base}/alert/26`) return new Response(null, { status: 404 });
      const resolved = new URL(path, location.origin).searchParams.get('status') === 'resolved';
      return normalized(resolved ? [recovered] : [active]);
    });
    const element = await renderAt('/events?view=active');
    const root = element.shadowRoot!;
    const list = () => root.querySelector('hertzbeat-event-list')!.shadowRoot!;
    const pathFor = (status: string) => `${base}?kind=alert&limit=25&offset=0&status=${status}`;
    const title = () => list().querySelector('[data-event-key]')?.textContent;
    await vi.waitFor(() => expect(title()).toBe('未恢复记录'));
    expect(request).toHaveBeenCalledWith(pathFor('open'), expect.anything());
    expect(list().querySelector('[aria-label="告警状态筛选"]')).toBeNull();
    expect(list().textContent).not.toContain('恢复时间');

    [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(tab => tab.textContent?.trim() === '历史告警')!.click();
    await vi.waitFor(() => expect(title()).toBe('已恢复记录'));
    expect(request).toHaveBeenCalledWith(pathFor('resolved'), expect.anything());
    expect(new URL(location.href).searchParams.get('view')).toBe('history');
    expect(list().querySelector('.feed-card')).not.toBeNull();
    expect([...list().querySelectorAll('th')].map(column => column.textContent?.trim())).toContain('恢复时间');
    const detailLink = list().querySelector('[data-event-key]')?.getAttribute('href');
    expect(detailLink).toBe('/events?view=history&hertzbeat=alert%3A25');

    window.history.replaceState({}, '', detailLink!);
    window.dispatchEvent(new PopStateEvent('popstate'));
    await vi.waitFor(() => expect(list().querySelector('a')?.getAttribute('href')).toBe('/events?view=history'));
    expect(root.querySelector('[aria-selected=true]')?.textContent?.trim()).toBe('历史告警');
    expect(request).toHaveBeenCalledWith(`${base}/alert/25`, expect.anything());
    expect(list().querySelector('a[href^="/workbench"]')?.textContent).toBe('查看调查');

    window.history.replaceState({}, '', '/events?view=active&hertzbeat=alert%3A26&alertStatus=resolved');
    window.dispatchEvent(new PopStateEvent('popstate'));
    await vi.waitFor(() => expect(list().querySelector('[role=alert]')).not.toBeNull());
    expect(location.search).toBe('?view=history&hertzbeat=alert%3A26');
    expect(list().querySelector('a')?.getAttribute('href')).toBe('/events?view=history');
  });

  it('rewrites legacy alertStatus=resolved URLs to view=history on HertzBeat without falling back to /api/alerts', async () => {
    const request = vi.spyOn(api, 'authFetch').mockImplementation(async path =>
      path.startsWith(base) ? normalized([], false) : legacyPage());
    const element = await renderAt('/events?view=active&alertStatus=resolved');
    const root = element.shadowRoot!;
    expect(location.search).toBe('?view=history');
    const list = root.querySelector('hertzbeat-event-list')!;
    await vi.waitFor(() => expect(list.shadowRoot?.querySelector('[role="alert"]')?.textContent).toContain('监控告警暂不可用'));
    expect(root.querySelector('alerts-page')).toBeNull();
    expect(request.mock.calls.some(([path]) => path.startsWith('/api/alerts?'))).toBe(false);
  });

  it('keeps history on HertzBeat by default while supporting explicit read-only archive inspection', async () => {
    const legacyEvent = {
      id: 77,
      title: '旧聚合归档事件',
      status: 'open',
      severity: 'critical',
      instance_id: 101,
      instance_name: 'prod-mysql',
      alert_count: 1,
      created_at: new Date(1_500_000).toISOString(),
      alerts: [],
    };
    const legacyAlert = {
      ...legacy(100, '旧单条归档告警', 2_000_000),
      severity: 'critical',
      alert_type: 'performance',
      message: 'archived alert body',
    };
    const request = vi.spyOn(api, 'authFetch').mockImplementation(async path => {
      if (path.startsWith(base)) return normalized([external(25, '当前监控已恢复告警', 3_000_000)]);
      if (path === '/api/alerts/events/77') return Response.json(legacyEvent);
      if (path === '/api/alerts/events/77/investigation') return Response.json({ investigation: null });
      if (path.startsWith('/api/alerts?alert_id=100')) return Response.json({ items: [legacyAlert], total: 1 });
      return new Response(null, { status: 404 });
    });

    const element = await renderAt('/events?view=history');
    const list = () => element.shadowRoot!.querySelector('hertzbeat-event-list')!.shadowRoot!;
    await vi.waitFor(() => expect(list().querySelector('[data-event-key]')?.textContent).toBe('当前监控已恢复告警'));
    expect(request.mock.calls.some(([path]) => path.startsWith('/api/alerts?'))).toBe(false);
    expect(list().querySelector('[aria-label="记录来源"]')).not.toBeNull();

    document.body.replaceChildren();
    const eventPage = await renderAt('/events?view=aggregate&eventId=77', ['alert:view', 'alert:manage', 'chat:view']);
    const em = eventPage.shadowRoot!.querySelector<any>('event-management-page')!;
    expect(em.archived).toBe(true);
    await vi.waitFor(() => {
      const rec = em.shadowRoot!.querySelector('event-investigation-record');
      expect(rec?.shadowRoot?.textContent).toContain('旧聚合归档事件');
    });
    expect(em.shadowRoot!.querySelector('h3.record-title')).toBeNull();
    expect(em.shadowRoot!.textContent).toContain('历史归档记录（只读）');
    expect(em.shadowRoot!.querySelector('textarea')).toBeNull();

    document.body.replaceChildren();
    const alertPage = await renderAt('/events?view=history&eventSource=archive&alertId=100', ['alert:view', 'alert:manage', 'chat:view']);
    const ap = alertPage.shadowRoot!.querySelector<any>('alerts-page[mode="detail"]')!;
    expect(ap.archived).toBe(true);
    await vi.waitFor(() => expect(ap.shadowRoot!.textContent).toContain('旧单条归档告警'));
    expect(ap.shadowRoot!.textContent).toContain('历史归档记录（只读）');
    expect(ap.shadowRoot!.textContent).not.toContain('开始 AI 分析');
  });

  it('distinguishes incomplete pagination backfill, stale sync, and unavailable upstream (P1 #11)', async () => {
    const cases = [
      { upstreamStatus: 'stale', scanStatus: 'incomplete', expected: '正在补扫历史分页' },
      { upstreamStatus: 'stale', scanStatus: 'complete', expected: '同步存在延迟' },
      { upstreamStatus: 'unavailable', scanStatus: 'unavailable', expected: '监控上游暂不可用' },
    ] as const;
    for (const c of cases) {
      vi.restoreAllMocks();
      vi.spyOn(api, 'authFetch').mockImplementation(async (path) => {
        if (path.startsWith(incidentsBase)) return incidentPage();
        return Response.json({
          enabled: true,
          sourceId: 'hb-main',
          upstreamStatus: c.upstreamStatus,
          scanStatus: c.scanStatus,
          lastSuccessAt: 1_000,
          lastCompleteAt: c.scanStatus === 'complete' ? 1_000 : null,
          nextOffset: null,
          items: [],
        });
      });
      const element = await renderAt('/events?view=active');
      const listRoot = element.shadowRoot!.querySelector('hertzbeat-event-list')!.shadowRoot!;
      await vi.waitFor(() => expect(listRoot.querySelector('app-notice')?.textContent).toContain(c.expected));
      element.remove();
    }
  });

  it('delegates refreshReadData to the active HertzBeat list, integration incidents, and delivery receipts views', async () => {
    const request = vi.spyOn(api, 'authFetch').mockImplementation(async path => {
      if (path.startsWith(incidentsBase)) return incidentPage();
      if (path.startsWith('/api/monitoring/hertzbeat/delivery-receipts')) {
        return Response.json({ enabled: true, items: [], nextOffset: null });
      }
      return normalized();
    });
    const element = await renderAt('/events?view=active', ['alert:view', 'notification:view']);
    // Issue #1238: active view loads both integration incidents and alerts on mount, and refreshes both.
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    await element.refreshReadData();
    expect(request).toHaveBeenCalledTimes(4);

    const tabs = element.shadowRoot!.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    [...tabs].find(tab => tab.textContent?.trim() === '通知投递')!.click();
    await element.updateComplete;
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(5));
    await element.refreshReadData();
    expect(request).toHaveBeenCalledTimes(6);
  });

  it('renders active, resolved, empty, and error states in the HertzBeat integration incidents panel (#1238)', async () => {
    const activeItem = {
      id: 11,
      sourceId: 'hb-main',
      incidentKind: 'auth_failed',
      status: 'active',
      severity: 'critical',
      reasonCode: 'HERTZBEAT_AUTH_FAILED',
      summary: 'HertzBeat 认证失败，请核对监控集成凭据或令牌配置。',
      firstSeenAt: 1_700_000_000_000,
      lastSeenAt: 1_700_000_120_000,
      resolvedAt: null,
      resolutionCode: null,
      occurrenceCount: 4,
      consecutiveFailures: 4,
    };
    const resolvedItem = {
      id: 10,
      sourceId: 'hb-main',
      incidentKind: 'warehouse_unavailable',
      status: 'resolved',
      severity: 'warning',
      reasonCode: 'HERTZBEAT_WAREHOUSE_UNAVAILABLE',
      summary: 'HertzBeat 时序仓库状态不可用，历史指标查询可能受影响。',
      firstSeenAt: 1_699_990_000_000,
      lastSeenAt: 1_699_990_600_000,
      resolvedAt: 1_699_991_200_000,
      resolutionCode: 'RECOVERED',
      occurrenceCount: 2,
      consecutiveFailures: 2,
    };
    let mode: 'active' | 'empty' | 'error503' | 'error403' = 'active';
    vi.spyOn(api, 'authFetch').mockImplementation(async (path) => {
      if (path.startsWith(base)) return normalized();
      if (path.startsWith(incidentsBase)) {
        if (mode === 'error503') return new Response(null, { status: 503 });
        if (mode === 'error403') return new Response(null, { status: 403 });
        const status = new URL(path, location.origin).searchParams.get('status');
        if (mode === 'empty') {
          return incidentPage({ activeCount: 0, resolvedCount: 1, total: status === 'resolved' ? 1 : 0, items: status === 'resolved' ? [resolvedItem] : [] });
        }
        return incidentPage({
          activeCount: 1,
          resolvedCount: 1,
          total: 1,
          items: status === 'resolved' ? [resolvedItem] : [activeItem],
        });
      }
      return new Response(null, { status: 404 });
    });

    const element = await renderAt('/events?view=active', ['alert:view', 'config:view']);
    const panel = () => element.shadowRoot!.querySelector('hertzbeat-integration-incidents')!.shadowRoot!;

    // 1. Active incident state
    await vi.waitFor(() => expect(panel().textContent).toContain('认证失效'));
    expect(panel().textContent).toContain('活跃异常 1 项');
    expect(panel().textContent).toContain('HERTZBEAT_AUTH_FAILED');
    expect(panel().textContent).toContain('4 次');

    // 2. Switch to resolved incidents tab
    const resolvedBtn = [...panel().querySelectorAll<HTMLButtonElement>('[role="group"] button')]
      .find((b) => b.textContent?.includes('已恢复'))!;
    resolvedBtn.click();
    await vi.waitFor(() => expect(panel().textContent).toContain('时序仓库不可用'));
    expect(panel().textContent).toContain('自动恢复');
    expect(panel().textContent).toContain('恢复时间');

    // 3. Switch back to active with empty state
    mode = 'empty';
    const activeBtn = [...panel().querySelectorAll<HTMLButtonElement>('[role="group"] button')]
      .find((b) => b.textContent?.includes('活跃异常'))!;
    activeBtn.click();
    await vi.waitFor(() => expect(panel().textContent).toContain('集成正常'));
    expect(panel().textContent).toContain('暂无活跃集成异常');

    // 4. Honest 503 failure state (never claims healthy or empty)
    mode = 'error503';
    panel().querySelector<HTMLButtonElement>('.btn-refresh')!.click();
    await vi.waitFor(() => expect(panel().querySelector('[role="alert"]')?.textContent).toContain('503'));
    expect(panel().textContent).toContain('状态未知');
    expect(panel().textContent).not.toContain('集成正常');

    // 5. 403 revocation clears visible data
    mode = 'error403';
    panel().querySelector<HTMLButtonElement>('.btn-refresh')!.click();
    await vi.waitFor(() => expect(panel().querySelector('[role="alert"]')?.textContent).toContain('无权读取平台集成异常'));
    expect(panel().querySelector('app-data-table')).toBeNull();
  });

  it('enforces permission gating for integration incidents (denies notification-only, allows config-only without alert fetch)', async () => {
    const request = vi.spyOn(api, 'authFetch').mockImplementation(async (path) => {
      if (path.startsWith(incidentsBase)) return incidentPage();
      if (path.startsWith('/api/monitoring/hertzbeat/delivery-receipts')) {
        return Response.json({ enabled: true, items: [], nextOffset: null });
      }
      return normalized();
    });

    // notification:view only -> does NOT mount incidents panel and sends ZERO incident requests
    const notifOnly = await renderAt('/events?view=notifications', ['notification:view']);
    expect(notifOnly.shadowRoot!.querySelector('hertzbeat-integration-incidents')).toBeNull();
    expect(request.mock.calls.some(([path]) => path.startsWith(incidentsBase))).toBe(false);
    notifOnly.remove();

    // config:view only -> mounts incidents panel and does NOT send unauthorized events requests
    request.mockClear();
    const configOnly = await renderAt('/events?view=active', ['config:view']);
    await vi.waitFor(() => expect(request.mock.calls.some(([path]) => path.startsWith(incidentsBase))).toBe(true));
    expect(configOnly.shadowRoot!.querySelector('hertzbeat-integration-incidents')).not.toBeNull();
    expect(configOnly.shadowRoot!.querySelector('hertzbeat-event-list')).toBeNull();
    expect(request.mock.calls.some(([path]) => path.startsWith(base))).toBe(false);

    // Revoking permissions unmounts the incidents panel immediately
    window.dispatchEvent(new CustomEvent('slide-permissions-loaded', { detail: { permissions: [] } }));
    await configOnly.updateComplete;
    expect(configOnly.shadowRoot!.querySelector('hertzbeat-integration-incidents')).toBeNull();
  });
});
