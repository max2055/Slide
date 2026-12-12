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
  const normalized = (items: unknown[] = [], enabled = true) =>
    Response.json({ enabled, upstreamStatus: enabled ? 'fresh' : 'disabled', nextOffset: null, items });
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
      if (path === '/api/platform/system-events') return Response.json({ items: [], truncated: false });
      return new Response(null, { status: 403 });
    });
    const element = await renderAt('/events', ['alert:view', 'chat:view', 'config:view']);
    const root = element.shadowRoot!;
    await vi.waitFor(() => expect(root.querySelector('hertzbeat-event-list')?.shadowRoot
      ?.querySelector('[data-event-key]')?.textContent).toBe('当前 HertzBeat 告警'));
    expect(request.mock.calls.map(([path]) => path)).toEqual([`${base}?kind=alert&limit=25&offset=0&status=open`]);
    expect([...root.querySelectorAll('[role="tab"]')].map(tab => tab.textContent?.trim())).not.toContain('平台异常');
    expect(root.querySelector('system-events-page')).toBeNull();
  });

  it('loads HertzBeat aggregate groups immediately and follows the cursor', async () => {
    const request = vi.spyOn(api, 'authFetch').mockImplementation(async path => {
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
    expect(request.mock.calls.map(([path]) => path)).toEqual([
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
    expect(element.shadowRoot!.querySelector('alerts-page[mode="notifications"]')).not.toBeNull();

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

  it('lists HertzBeat alerts and still allows reading archived Slide alert detail by direct link', async () => {
    const slide = { ...legacy(7, '过渡期 Slide 记录', 20_000), status: 'acknowledged' };
    vi.spyOn(api, 'authFetch').mockImplementation(async path => path.startsWith(base)
      ? normalized([external(7, 'HertzBeat 记录', 30_000), external(8, '较早记录', 10_000)])
      : legacyPage([slide]));
    const element = await renderAt('/events?view=active&eventSource=slide');
    const list = element.shadowRoot!.querySelector('hertzbeat-event-list')!.shadowRoot!;
    await vi.waitFor(() => expect([...list.querySelectorAll<HTMLAnchorElement>('[data-event-key]')]
      .map(row => [row.textContent, row.getAttribute('data-event-key'), row.getAttribute('href')])).toEqual([
      ['HertzBeat 记录', 'hertzbeat:alert:7', '/events?view=active&hertzbeat=alert%3A7'],
      ['较早记录', 'hertzbeat:alert:8', '/events?view=active&hertzbeat=alert%3A8'],
    ]));
    expect(element.shadowRoot!.querySelector('[aria-label="告警来源"]')).toBeNull();
    window.history.replaceState({}, '', '/events?view=active&alertId=7');
    window.dispatchEvent(new PopStateEvent('popstate'));
    await vi.waitFor(() => expect(element.shadowRoot!.querySelector('alerts-page[mode="detail"]')?.shadowRoot
      ?.querySelector('alert-detail-modal')?.shadowRoot?.textContent).toContain(slide.title));
    expect(element.shadowRoot!.querySelector('hertzbeat-event-list')).toBeNull();
  });

  it('paginates HertzBeat groups without fetching legacy Slide event pages', async () => {
    const time = 2_000_000;
    const hz = Array.from({ length: 30 }, (_, i) => external(i + 1, `监控组 ${i}`, time - i * 2000, 'group'));
    const request = vi.spyOn(api, 'authFetch').mockImplementation(async path => {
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
    expect(request.mock.calls.map(([path]) => path)).toEqual([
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
    const request = vi.spyOn(api, 'authFetch').mockResolvedValue(normalized([external(7, '原先授权的告警', 30_000)]));
    const page = await renderAt('/events');
    const list = page.shadowRoot!.querySelector('hertzbeat-event-list')!.shadowRoot!;
    await vi.waitFor(() => expect(list.querySelector('[data-event-key]')).not.toBeNull());
    request.mockResolvedValue(new Response(null, { status: 403 }));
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

  it('lets operators browse read-only legacy Slide alerts in the history archive and return from detail', async () => {
    const archived = Array.from({ length: 27 }, (_, i) => ({
      ...legacy(100 + i, `归档旧告警 #${i + 1}`, 2_000_000 - i * 1000),
      status: i === 0 ? 'acknowledged' : 'resolved',
      resolved_at: i === 0 ? null : new Date(2_005_000).toISOString(),
    }));
    const request = vi.spyOn(api, 'authFetch').mockImplementation(async path => {
      if (path.startsWith(base)) return normalized([external(25, '当前监控已恢复告警', 3_000_000)]);
      if (path.startsWith('/api/alerts?')) {
        const query = new URL(path, location.origin).searchParams;
        if (query.has('alert_id')) {
          const hit = archived.find(item => String(item.id) === query.get('alert_id'));
          return Response.json({ items: hit ? [hit] : [], total: hit ? 1 : 0 });
        }
        const offset = Number(query.get('offset') ?? '0');
        const limit = Number(query.get('limit') ?? '25');
        return Response.json({ items: archived.slice(offset, offset + limit), total: archived.length });
      }
      return new Response(null, { status: 404 });
    });

    const element = await renderAt('/events?view=history');
    const list = () => element.shadowRoot!.querySelector('hertzbeat-event-list')!.shadowRoot!;
    await vi.waitFor(() => expect(list().querySelector('[data-event-key]')?.textContent).toBe('当前监控已恢复告警'));
    expect(request.mock.calls.some(([path]) => path.startsWith('/api/alerts?'))).toBe(false);

    const sourceGroup = list().querySelector('[aria-label="记录来源"]')!;
    [...sourceGroup.querySelectorAll('button')].find(btn => btn.textContent?.trim() === '历史归档')!.click();
    await vi.waitFor(() => expect(list().querySelectorAll('[data-event-key]')).toHaveLength(25));
    expect(new URL(location.href).searchParams.get('eventSource')).toBe('archive');
    expect(list().textContent).toContain('迁移前的 Slide 历史归档记录（只读）');
    const firstLink = list().querySelector<HTMLAnchorElement>('[data-event-key="slide:alert:100"]')!;
    expect(firstLink.getAttribute('href')).toBe('/events?view=history&alertId=100&eventSource=archive');

    [...list().querySelectorAll('button')].find(btn => btn.textContent?.trim() === '下一页')!.click();
    await vi.waitFor(() => expect(list().querySelectorAll('[data-event-key]')).toHaveLength(2));
    expect(request).toHaveBeenCalledWith('/api/alerts?limit=25&offset=0', expect.anything());
    expect(request).toHaveBeenCalledWith('/api/alerts?limit=25&offset=25', expect.anything());

    window.history.replaceState({}, '', firstLink.getAttribute('href')!);
    window.dispatchEvent(new PopStateEvent('popstate'));
    await element.updateComplete;
    const detailPage = element.shadowRoot!.querySelector<any>('alerts-page[mode="detail"]')!;
    expect(detailPage).not.toBeNull();
    expect(detailPage.listHref).toBe('/events?view=history&eventSource=archive');
  });

  it('lets operators browse legacy Slide aggregate events including uncategorized archive records and handles 403', async () => {
    const request = vi.spyOn(api, 'authFetch').mockImplementation(async path => {
      if (path.startsWith(base)) return normalized([external(9, '当前聚合组', 4_000_000, 'group')]);
      if (path.startsWith('/api/alerts/events?')) {
        const status = new URL(path, location.origin).searchParams.get('status');
        if (status === 'other') {
          return legacyPage([{ ...legacy(88, '旧未归类聚合事件', 1_000_000), status: 'reviewed' }]);
        }
        return legacyPage([legacy(77, '旧聚合事件', 1_500_000)]);
      }
      return new Response(null, { status: 403 });
    });

    const element = await renderAt('/events?view=aggregate');
    const list = () => element.shadowRoot!.querySelector('hertzbeat-event-list')!.shadowRoot!;
    await vi.waitFor(() => expect(list().querySelector('[data-event-key]')?.textContent).toBe('当前聚合组'));

    const archiveBtn = [...list().querySelectorAll('[aria-label="记录来源"] button')]
      .find(btn => btn.textContent?.trim() === '历史归档') as HTMLButtonElement;
    archiveBtn.click();
    await vi.waitFor(() => expect(list().querySelector('[data-event-key="slide:group:77"]')?.textContent).toBe('旧聚合事件'));
    expect(new URL(location.href).searchParams.get('eventSource')).toBe('archive');

    const otherBtn = [...list().querySelectorAll('[aria-label="事件状态筛选"] button')]
      .find(btn => btn.textContent?.trim() === '历史未归类') as HTMLButtonElement;
    otherBtn.click();
    await vi.waitFor(() => expect(list().querySelector('[data-event-key="slide:group:88"]')?.textContent).toBe('旧未归类聚合事件'));
    expect(new URL(location.href).searchParams.get('eventSource')).toBe('archive');
    expect(new URL(location.href).searchParams.get('eventList')).toBe('other');
    const href = list().querySelector<HTMLAnchorElement>('[data-event-key="slide:group:88"]')!.getAttribute('href')!;
    const detailUrl = new URL(href, location.origin);
    expect(detailUrl.searchParams.get('eventId')).toBe('88');
    expect(detailUrl.searchParams.get('returnTo')).toBe('/events?view=aggregate&eventSource=archive&eventList=other');

    request.mockResolvedValue(new Response(null, { status: 403 }));
    list().querySelector<HTMLButtonElement>('.btn-refresh')!.click();
    await vi.waitFor(() => expect(list().querySelector('[role="alert"]')?.textContent).toContain('无权读取历史归档'));
    expect(list().querySelector('[data-event-key]')).toBeNull();
    expect(list().querySelector('app-empty-state')).toBeNull();
  });

  it('opens archived Slide aggregate events and alerts in read-only mode even via deep links', async () => {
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
    vi.spyOn(api, 'authFetch').mockImplementation(async path => {
      if (path === '/api/alerts/events/77') return Response.json(legacyEvent);
      if (path === '/api/alerts/events/77/logs') return Response.json([]);
      if (path === '/api/alerts/events/77/investigation') return Response.json({ investigation: null });
      if (path.startsWith('/api/metrics/template-events/')) return new Response(null, { status: 404 });
      if (path.startsWith('/api/alerts?alert_id=100')) return Response.json({ items: [legacyAlert], total: 1 });
      if (path.startsWith('/api/ai/analysis/alert/100')) return Response.json([]);
      return new Response(null, { status: 404 });
    });

    const eventPage = await renderAt('/events?view=aggregate&eventId=77', ['alert:view', 'alert:manage', 'chat:view']);
    const em = eventPage.shadowRoot!.querySelector<any>('event-management-page')!;
    expect(em.archived).toBe(true);
    await vi.waitFor(() => expect(em.shadowRoot!.textContent).toContain('旧聚合归档事件'));
    expect(em.shadowRoot!.textContent).toContain('历史归档记录（只读）');
    const emButtons = [...em.shadowRoot!.querySelectorAll('button')].map(btn => btn.textContent?.trim() ?? '');
    for (const forbidden of ['接手处理', 'AI 根因分析', '添加复盘', '标记解决', '人工确认恢复', '关闭事件', '添加备注']) {
      expect(emButtons.some(label => label.includes(forbidden)), `unexpected button ${forbidden}`).toBe(false);
    }
    expect(em.shadowRoot!.querySelector('textarea')).toBeNull();

    document.body.replaceChildren();
    const alertPage = await renderAt('/events?view=history&alertId=100', ['alert:view', 'alert:manage', 'chat:view']);
    const ap = alertPage.shadowRoot!.querySelector<any>('alerts-page[mode="detail"]')!;
    expect(ap.archived).toBe(true);
    await vi.waitFor(() => expect(ap.shadowRoot!.querySelector('alert-detail-modal')?.shadowRoot?.textContent).toContain('旧单条归档告警'));
    const modalText = ap.shadowRoot!.querySelector('alert-detail-modal')!.shadowRoot!.textContent ?? '';
    expect(modalText).toContain('历史归档记录（只读）');
    expect(modalText).not.toContain('开始 AI 分析');
  });
});
