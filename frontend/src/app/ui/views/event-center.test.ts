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

  async function renderAt(path: string, permissions: string[] | null = ['alert:view']) {
    window.history.replaceState({}, "", path);
    const element = new EventCenterPage();
    element.permissions = permissions === null ? null : new Set(permissions);
    document.body.append(element);
    await element.updateComplete;
    return element;
  }

  const base = '/api/monitoring/hertzbeat/events';
  const incidentsBase = '/api/monitoring/hertzbeat/integration-incidents';
  const receiptsBase = '/api/monitoring/hertzbeat/delivery-receipts';
  const normalized = (items: unknown[] = [], enabled = true) =>
    Response.json({ enabled, upstreamStatus: enabled ? 'fresh' : 'disabled', nextOffset: null, items });
  const incidentPage = (overrides: Record<string, unknown> = {}) =>
    Response.json({ enabled: true, sourceId: 'hb-main', activeCount: 0, resolvedCount: 0, total: 0, items: [], nextOffset: null, ...overrides });
  const legacyPage = (items: unknown[] = []) => Response.json({ items, total: items.length });
  const external = (id: number, title: string, startedAt: number, kind: 'alert' | 'group' = 'alert') => ({
    id, kind, title, status: 'firing', startedAt, endedAt: null, lastSeenAt: startedAt,
    resource: { type: 'instance', id: 101 }, severity: 'critical',
  });
  const listRoot = (el: EventCenterPage) => el.shadowRoot!.querySelector('hertzbeat-event-list')?.shadowRoot;
  const tabLabels = (el: EventCenterPage) => [...el.shadowRoot!.querySelectorAll('[role="tab"]')].map(t => t.textContent?.trim());

  it("exposes tabs, enforces authority revocation, keeps rules/disabled on HertzBeat, and syncs tab changes with URL/popstate", async () => {
    vi.spyOn(api, 'authFetch').mockImplementation(async path => path.startsWith(base) ? normalized([], false) : legacyPage());
    const el1 = await renderAt("/events?view=aggregate", ["alert:view", "chat:view", "config:view", "notification:view"]);
    expect(tabLabels(el1)).toEqual(["活动告警", "历史告警", "聚合事件", "通知投递"]);
    await vi.waitFor(() => expect(el1.shadowRoot!.querySelector("hertzbeat-event-list")).not.toBeNull());
    expect(el1.shadowRoot!.querySelector("event-management-page")).toBeNull();
    el1.remove();

    // Authority wait & revocation
    vi.spyOn(api, 'authFetch').mockImplementation(async path => path.startsWith(base) ? normalized() : legacyPage());
    const el2 = await renderAt('/events?view=aggregate', null);
    expect(el2.shadowRoot!.querySelector('[role="status"]')?.textContent).toContain('正在确认访问权限');
    expect(el2.shadowRoot!.querySelector('hertzbeat-event-list')).toBeNull();
    window.dispatchEvent(new CustomEvent('slide-permissions-loaded', { detail: { permissions: ['alert:view'] } }));
    await el2.updateComplete;
    expect(el2.shadowRoot!.querySelector('hertzbeat-event-list')).not.toBeNull();
    window.dispatchEvent(new CustomEvent('slide-permissions-loaded', { detail: { permissions: [] } }));
    await el2.updateComplete;
    expect(el2.shadowRoot!.querySelector('hertzbeat-event-list')).toBeNull();
    expect(el2.shadowRoot!.querySelector('app-empty-state')?.getAttribute('title')).toBe('无访问权限');
    el2.remove();

    // Old rules navigation stays on HertzBeat even when disabled
    vi.spyOn(api, 'authFetch').mockImplementation(async path => path.startsWith(base) ? normalized([], false) : legacyPage());
    const el3 = await renderAt('/events?view=rules');
    expect(listRoot(el3)?.querySelector('[aria-label="事件状态筛选"]')).not.toBeNull();
    expect(el3.shadowRoot!.querySelector('alerts-page[mode="rules"]')).toBeNull();
    expect(el3.shadowRoot!.querySelector('a[href="/?tab=instances-db"]')).toBeNull();
    await vi.waitFor(() => expect(listRoot(el3)?.querySelector('[role="alert"]')?.textContent).toContain('监控告警暂不可用'));
    expect(el3.shadowRoot!.querySelector('event-management-page')).toBeNull();
    expect(listRoot(el3)?.querySelector('app-empty-state')).toBeNull();
    el3.remove();

    // Tab clicks & popstate
    vi.spyOn(api, 'authFetch').mockImplementation(async path => path.startsWith(base) ? normalized() : legacyPage());
    const el4 = await renderAt("/events?view=active", ["alert:view", "notification:view"]);
    [...el4.shadowRoot!.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(t => t.textContent?.trim() === '通知投递')!.click();
    await el4.updateComplete;
    expect(new URL(location.href).searchParams.get("view")).toBe("notifications");
    expect(el4.shadowRoot!.querySelector('hertzbeat-delivery-receipts')).not.toBeNull();
    window.history.replaceState({}, "", "/events");
    window.dispatchEvent(new PopStateEvent("popstate"));
    await el4.updateComplete;
    expect(el4.shadowRoot!.querySelector('.tab.active')?.textContent?.trim()).toBe("活动告警");
  });

  it('shows native alerts + integration incidents (excluding /api/platform/system-events) and paginates groups cleanly', async () => {
    const req1 = vi.spyOn(api, 'authFetch').mockImplementation(async path => {
      if (path.startsWith(base)) return normalized([external(12, '当前 HertzBeat 告警', 30_000)]);
      if (path.startsWith(incidentsBase)) return incidentPage();
      return new Response(null, { status: 403 });
    });
    const el1 = await renderAt('/events', ['alert:view', 'chat:view', 'config:view']);
    await vi.waitFor(() => expect(listRoot(el1)?.querySelector('[data-event-key]')?.textContent).toBe('当前 HertzBeat 告警'));
    expect(req1.mock.calls.map(([p]) => p).sort()).toEqual([`${base}?kind=alert&limit=25&offset=0&status=open`, `${incidentsBase}?status=active&limit=20&offset=0`]);
    expect(tabLabels(el1)).not.toContain('平台异常');
    expect(el1.shadowRoot!.querySelector('system-events-page')).toBeNull();
    el1.remove();

    // Group pagination (30 items -> 25 + 5) without legacy endpoints
    const hz = Array.from({ length: 30 }, (_, i) => external(i + 1, `监控组 ${i}`, 2_000_000 - i * 2000, 'group'));
    const req2 = vi.spyOn(api, 'authFetch').mockImplementation(async path => {
      if (path.startsWith(incidentsBase)) return incidentPage();
      if (!path.startsWith(base)) return new Response(null, { status: 403 });
      const offset = Number(new URL(path, location.origin).searchParams.get('offset'));
      return Response.json({ enabled: true, upstreamStatus: 'fresh', nextOffset: offset + 25 < hz.length ? offset + 25 : null, items: hz.slice(offset, offset + 25) });
    });
    const el2 = await renderAt('/events?view=aggregate&eventList=other');
    const keys = () => Array.from(listRoot(el2)!.querySelectorAll('[data-event-key]'), r => r.getAttribute('data-event-key'));
    await vi.waitFor(() => expect(keys()).toHaveLength(25));
    expect(listRoot(el2)!.textContent).not.toContain('历史未归类');
    const first = keys();
    [...listRoot(el2)!.querySelectorAll('button')].find(b => b.textContent === '下一页')!.click();
    await vi.waitFor(() => expect(keys()).toHaveLength(5));
    expect(new Set([...first, ...keys()]).size).toBe(30);
    expect(req2.mock.calls.map(([p]) => p).filter(p => p.startsWith(base))).toEqual([
      `${base}?kind=group&limit=25&offset=0&groupStatus=open`,
      `${base}?kind=group&limit=25&offset=25&groupStatus=open`,
    ]);
  });

  it('reads resource window solely from HertzBeat, handles 503/403 errors honestly, and lists HertzBeat exclusively', async () => {
    const query = new URLSearchParams({ resource: 'instance:101', from: '2026-10-31T00:00:00.000Z', to: '2026-10-31T01:00:00.000Z' });
    const resourcePath = `${base}?kind=alert&limit=50&offset=0&${query}`;
    const req = vi.spyOn(api, 'authFetch').mockImplementation(async path => path === resourcePath
      ? Response.json({ enabled: true, upstreamStatus: 'fresh', nextOffset: null, total: 1, items: [external(7, '资源告警', 30_000)] })
      : new Response(null, { status: 403 }));
    const el1 = await renderAt('/events?view=aggregate&' + query);
    const winRoot = el1.shadowRoot!.querySelector('resource-event-context')!.shadowRoot!;
    await vi.waitFor(() => expect(winRoot.querySelector('[data-event-key]')?.textContent).toContain('资源告警'));
    expect(winRoot.textContent).toContain('共 1 项');
    expect(req.mock.calls.map(([p]) => p)).toEqual([resourcePath]);
    req.mockResolvedValue(new Response(null, { status: 404 }));
    const shifted = new URL(location.href); shifted.searchParams.set('to', '2026-10-31T02:00:00.000Z');
    window.history.replaceState({}, '', shifted); window.dispatchEvent(new PopStateEvent('popstate'));
    await vi.waitFor(() => expect(winRoot.querySelector('[role="alert"]')?.textContent).toContain('无权读取此资源事件'));
    expect(winRoot.querySelector('[data-event-key]')).toBeNull();
    el1.remove();

    // Exclusive HertzBeat listing ignores legacy eventSource=slide
    vi.spyOn(api, 'authFetch').mockImplementation(async path => path.startsWith(base)
      ? normalized([external(7, 'HertzBeat 记录', 30_000), external(8, '较早记录', 10_000)]) : legacyPage([]));
    const el2 = await renderAt('/events?view=active&eventSource=slide');
    await vi.waitFor(() => expect([...listRoot(el2)!.querySelectorAll<HTMLAnchorElement>('[data-event-key]')].map(r => [r.textContent, r.getAttribute('data-event-key'), r.getAttribute('href')]))
      .toEqual([['HertzBeat 记录', 'hertzbeat:alert:7', '/events?view=active&hertzbeat=alert%3A7'], ['较早记录', 'hertzbeat:alert:8', '/events?view=active&hertzbeat=alert%3A8']]));
    expect(el2.shadowRoot!.querySelector('[aria-label="告警来源"]')).toBeNull();
    expect(el2.shadowRoot!.querySelector('alerts-page')).toBeNull();
    el2.remove();

    // 503 read error
    vi.spyOn(api, 'authFetch').mockResolvedValue(new Response(null, { status: 503 }));
    const el3 = await renderAt('/events');
    await vi.waitFor(() => expect(listRoot(el3)!.querySelector('[role="alert"]')?.textContent).toContain('503'));
    expect(listRoot(el3)!.querySelector('[data-event-key]')).toBeNull();
    expect(listRoot(el3)!.querySelector('app-empty-state')).toBeNull();
    el3.remove();

    // 403 revocation erases current feed
    let denied = false;
    vi.spyOn(api, 'authFetch').mockImplementation(async path => denied ? new Response(null, { status: 403 }) : path.startsWith(incidentsBase) ? incidentPage() : normalized([external(7, '原先授权的告警', 30_000)]));
    const el4 = await renderAt('/events');
    await vi.waitFor(() => expect(listRoot(el4)!.querySelector('[data-event-key]')).not.toBeNull());
    denied = true;
    listRoot(el4)!.querySelector<HTMLButtonElement>('.btn-refresh')!.click();
    await vi.waitFor(() => expect(listRoot(el4)!.querySelector('[role="alert"]')?.textContent).toContain('访问权限已变更'));
    expect(listRoot(el4)!.querySelector('[data-event-key]')).toBeNull();
  });

  it('renders monitoring delivery receipts for alert-only viewers without legacy notification calls', async () => {
    const items = [{ outcome: 'accepted', httpStatus: 200 }, { outcome: 'failed', httpStatus: 503 }, { outcome: 'unknown', httpStatus: null }]
      .map((s, i) => ({ ...s, alertId: 123, alertTitle: '实例连接总数', startedAt: 1000, observedAt: 2000, attemptId: 'attempt-' + i, channel: 'webhook' }));
    const req = vi.spyOn(api, 'authFetch').mockResolvedValue(Response.json({ enabled: true, items, nextOffset: null }));
    const el = await renderAt('/events?view=notifications');
    expect(tabLabels(el)).toEqual(['活动告警', '历史告警', '聚合事件', '通知投递']);
    expect(el.shadowRoot!.querySelector('alerts-page')).toBeNull();
    const receipts = el.shadowRoot!.querySelector('hertzbeat-delivery-receipts')!.shadowRoot!;
    await vi.waitFor(() => expect(receipts.querySelectorAll('tbody tr')).toHaveLength(3));
    expect(req.mock.calls.map(([u]) => u)).toEqual([`${receiptsBase}?offset=0`]);
    for (const s of ['接收成功', 'HTTP 503', '结果未知']) expect(receipts.textContent).toContain(s);
    expect(receipts.querySelector('tbody a')?.getAttribute('href')).toContain('hertzbeat=alert%3A123');
  });

  it('renders platform, Tier 2, single alert, and group alert details with accurate links and basePath', async () => {
    // Platform alert detail
    vi.spyOn(api, 'authFetch').mockResolvedValue(Response.json({ ...external(5, 'Slide API 就绪检查失败', 10_000), resource: { type: 'platform', id: 2 }, investigationBlock: 'platform' }));
    const p1 = await renderAt('/events?view=active&hertzbeat=alert%3A5', ['alert:view', 'config:view', 'chat:view']);
    await vi.waitFor(() => expect(listRoot(p1)!.querySelector('a[href="/health?view=observations"]')?.textContent).toBe('查看平台诊断'));
    expect(listRoot(p1)!.textContent).toContain('Slide 平台');
    expect(listRoot(p1)!.textContent).not.toContain('发起调查');
    p1.remove();

    // Tier 2 alert list, detail, no-origin detail, and subpath
    const tier2 = { ...external(41, 'Redis 连接数过高', 20_000), resource: { type: 'tier2_monitor', id: 501, app: 'redis' }, sourceHref: 'https://hb.internal/monitors/501', investigationBlock: 'tier2' };
    vi.spyOn(api, 'authFetch').mockImplementation(async path => path === `${base}/alert/41` ? Response.json(tier2) : normalized([tier2]));
    const p2 = await renderAt('/events?view=active', ['alert:view', 'metric:view', 'chat:view']);
    await vi.waitFor(() => expect(listRoot(p2)!.querySelector('[data-event-key="hertzbeat:alert:41"]')?.textContent).toBe('Redis 连接数过高'));
    expect(listRoot(p2)!.textContent).toContain('redis #501');
    p2.remove();

    const p3 = await renderAt('/events?view=active&hertzbeat=alert%3A41', ['alert:view', 'metric:view', 'chat:view']);
    await vi.waitFor(() => expect(listRoot(p3)!.querySelector('h2')?.textContent).toBe('Redis 连接数过高'));
    expect(listRoot(p3)!.textContent).not.toContain('发起调查');
    const monUrl = new URL(listRoot(p3)!.querySelector<HTMLAnchorElement>('.actions a.btn-primary')!.getAttribute('href')!, location.origin);
    expect([monUrl.pathname, monUrl.searchParams.get('monitorId'), monUrl.searchParams.get('returnTo')]).toEqual(['/more-monitor-detail', '501', '/events?view=active&hertzbeat=alert%3A41']);
    const hbLink = listRoot(p3)!.querySelector<HTMLAnchorElement>('.actions a.btn')!;
    expect([hbLink.textContent, hbLink.getAttribute('target'), hbLink.getAttribute('rel')]).toEqual(['在 HertzBeat 中查看', '_blank', 'noopener noreferrer']);
    const jumpUrl = new URL(hbLink.getAttribute('href')!, location.origin);
    expect([jumpUrl.pathname, jumpUrl.searchParams.get('monitorId'), jumpUrl.searchParams.get('expectedOrigin')]).toEqual(['/hertzbeat-jump', '501', 'https://hb.internal']);
    p3.remove();

    vi.spyOn(api, 'authFetch').mockResolvedValue(Response.json({ ...tier2, sourceHref: undefined, investigationId: 'stale-should-not-render', investigationStatus: 'running' }));
    const p4 = await renderAt('/events?view=active&hertzbeat=alert%3A41', ['alert:view', 'metric:view', 'chat:view']);
    await vi.waitFor(() => expect(listRoot(p4)!.querySelector('.actions a.btn-primary')?.textContent).toBe('查看监控'));
    expect(listRoot(p4)!.querySelector('.actions a.btn')).toBeNull();
    expect(listRoot(p4)!.textContent).not.toContain('调查中');
    p4.remove();

    (window as any).__SLIDE_CONTROL_UI_BASE_PATH__ = '/slide';
    try {
      vi.spyOn(api, 'authFetch').mockResolvedValue(Response.json(tier2));
      const p5 = await renderAt('/slide/events?view=active&hertzbeat=alert%3A41', ['alert:view', 'metric:view']);
      await vi.waitFor(() => expect(listRoot(p5)!.querySelector('.actions a.btn-primary')?.textContent).toBe('查看监控'));
      const subMon = new URL(listRoot(p5)!.querySelector<HTMLAnchorElement>('.actions a.btn-primary')!.getAttribute('href')!, location.origin);
      expect([subMon.pathname, subMon.searchParams.get('returnTo')]).toEqual(['/slide/more-monitor-detail', '/events?view=active&hertzbeat=alert%3A41']);
      expect(new URL(listRoot(p5)!.querySelector<HTMLAnchorElement>('.actions a.btn')!.getAttribute('href')!, location.origin).pathname).toBe('/slide/hertzbeat-jump');
      p5.remove();
    } finally {
      delete (window as any).__SLIDE_CONTROL_UI_BASE_PATH__;
    }

    // Single alert header + relevant times
    const alert = { ...external(26, '实例连接总数', 30_000), investigationId: 'example', investigationStatus: 'succeeded' };
    const fetchSpy = vi.spyOn(api, 'authFetch').mockImplementation(async () => Response.json(alert));
    const p6 = await renderAt('/events?view=active&hertzbeat=alert%3A26');
    await vi.waitFor(() => expect(listRoot(p6)!.querySelector('h2')?.textContent).toBe('实例连接总数'));
    const hdr = listRoot(p6)!.querySelector('.record-header')!;
    expect([...hdr.querySelectorAll('app-badge')].map(b => b.textContent?.trim().split('\n')[0])).toEqual(['告警中', '严重']);
    expect(hdr.querySelector('a[href="/workbench?investigation=example"]')?.textContent).toBe('查看调查');
    expect([...listRoot(p6)!.querySelectorAll('dt')].map(d => d.textContent)).toEqual(['资源', '开始时间']);
    fetchSpy.mockImplementation(async () => Response.json({ ...alert, status: 'resolved', endedAt: 50_000 }));
    listRoot(p6)!.querySelector<HTMLButtonElement>('.btn-refresh')!.click();
    await vi.waitFor(() => expect([...listRoot(p6)!.querySelectorAll('dt')].map(d => d.textContent)).toEqual(['资源', '开始时间', '恢复时间']));
    p6.remove();

    // Group detail -> member detail preserves returnTo
    const member = external(26, '实例连接总数', 30_000);
    const group = { ...external(25, 'HertzBeat 聚合告警', 30_000, 'group'), resource: null, severity: null, members: [member], memberCount: 1 };
    vi.spyOn(api, 'authFetch').mockImplementation(async path => Response.json(path.endsWith('/group/25') ? group : member));
    const p7 = await renderAt('/events?view=aggregate&hertzbeat=group%3A25', ['alert:view', 'chat:view']);
    await vi.waitFor(() => expect(listRoot(p7)!.querySelector('h3')?.textContent).toBe('关联告警'));
    expect(listRoot(p7)!.querySelector('h2')?.textContent).toBe('聚合事件');
    expect([...listRoot(p7)!.querySelectorAll('dt')].map(d => d.textContent)).toEqual(['开始时间']);
    expect(listRoot(p7)!.textContent).not.toContain('可见成员');
    expect(listRoot(p7)!.querySelector('.record-header button')?.textContent).toBe('发起调查');
    const child = new URL(listRoot(p7)!.querySelector('.related a')!.getAttribute('href')!, location.origin);
    expect(child.searchParams.get('returnTo')).toBe('/events?view=aggregate&hertzbeat=group%3A25');
    window.history.replaceState({}, '', child); window.dispatchEvent(new PopStateEvent('popstate'));
    await vi.waitFor(() => expect(listRoot(p7)!.querySelector('.line a')?.textContent).toContain('返回聚合事件'));
  });

  it('separates active vs history alerts, rewrites legacy alertStatus=resolved, and stays on HertzBeat', async () => {
    const active = external(27, '未恢复记录', 1796745841549);
    const recovered = { ...external(25, '已恢复记录', 1796745841549), status: 'resolved', endedAt: 1796746381633, lastSeenAt: 1796746381633, investigationId: '2ac018e5-5118-4a50-b2ea-702b0d6b60f1' };
    const req = vi.spyOn(api, 'authFetch').mockImplementation(async path => {
      if (path === `${base}/alert/25`) return Response.json(recovered);
      if (path === `${base}/alert/26`) return new Response(null, { status: 404 });
      return normalized(new URL(path, location.origin).searchParams.get('status') === 'resolved' ? [recovered] : [active]);
    });
    const el = await renderAt('/events?view=active');
    const title = () => listRoot(el)!.querySelector('[data-event-key]')?.textContent;
    await vi.waitFor(() => expect(title()).toBe('未恢复记录'));
    expect(req).toHaveBeenCalledWith(`${base}?kind=alert&limit=25&offset=0&status=open`, expect.anything());
    expect(listRoot(el)!.querySelector('[aria-label="告警状态筛选"]')).toBeNull();
    expect(listRoot(el)!.textContent).not.toContain('恢复时间');

    [...el.shadowRoot!.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(t => t.textContent?.trim() === '历史告警')!.click();
    await vi.waitFor(() => expect(title()).toBe('已恢复记录'));
    expect(req).toHaveBeenCalledWith(`${base}?kind=alert&limit=25&offset=0&status=resolved`, expect.anything());
    expect(new URL(location.href).searchParams.get('view')).toBe('history');
    expect([...listRoot(el)!.querySelectorAll('th')].map(c => c.textContent?.trim())).toContain('恢复时间');
    const detailLink = listRoot(el)!.querySelector('[data-event-key]')?.getAttribute('href');
    expect(detailLink).toBe('/events?view=history&hertzbeat=alert%3A25');

    window.history.replaceState({}, '', detailLink!); window.dispatchEvent(new PopStateEvent('popstate'));
    await vi.waitFor(() => expect(listRoot(el)!.querySelector('a')?.getAttribute('href')).toBe('/events?view=history'));
    expect(el.shadowRoot!.querySelector('[aria-selected=true]')?.textContent?.trim()).toBe('历史告警');
    expect(listRoot(el)!.querySelector('a[href^="/workbench"]')?.textContent).toBe('查看调查');

    window.history.replaceState({}, '', '/events?view=active&hertzbeat=alert%3A26&alertStatus=resolved');
    window.dispatchEvent(new PopStateEvent('popstate'));
    await vi.waitFor(() => expect(listRoot(el)!.querySelector('[role=alert]')).not.toBeNull());
    expect(location.search).toBe('?view=history&hertzbeat=alert%3A26');
    expect(listRoot(el)!.querySelector('a')?.getAttribute('href')).toBe('/events?view=history');
    el.remove();

    // Legacy alertStatus=resolved & history stay exclusively on HertzBeat
    const req2 = vi.spyOn(api, 'authFetch').mockImplementation(async path => path.startsWith(base) ? normalized([], false) : legacyPage());
    const el2 = await renderAt('/events?view=active&alertStatus=resolved');
    expect(location.search).toBe('?view=history');
    await vi.waitFor(() => expect(listRoot(el2)?.querySelector('[role="alert"]')?.textContent).toContain('监控告警暂不可用'));
    expect(el2.shadowRoot!.querySelector('alerts-page')).toBeNull();
    expect(req2.mock.calls.some(([p]) => p.startsWith('/api/alerts?'))).toBe(false);
    expect(listRoot(el2)?.querySelector('[aria-label="记录来源"]')).toBeNull();
  });

  it('distinguishes upstream scan statuses, delegates refreshReadData, and renders/gates integration incidents (#1238)', async () => {
    for (const [upstreamStatus, scanStatus, expected] of [
      ['stale', 'incomplete', '正在补扫历史分页'], ['stale', 'complete', '同步存在延迟'], ['unavailable', 'unavailable', '监控上游暂不可用'],
    ] as const) {
      vi.restoreAllMocks();
      vi.spyOn(api, 'authFetch').mockImplementation(async path => path.startsWith(incidentsBase) ? incidentPage()
        : Response.json({ enabled: true, sourceId: 'hb-main', upstreamStatus, scanStatus, lastSuccessAt: 1_000, lastCompleteAt: scanStatus === 'complete' ? 1_000 : null, nextOffset: null, items: [] }));
      const el = await renderAt('/events?view=active');
      await vi.waitFor(() => expect(listRoot(el)!.querySelector('app-notice')?.textContent).toContain(expected));
      el.remove();
    }

    // refreshReadData delegates across active + notifications
    const req = vi.spyOn(api, 'authFetch').mockImplementation(async path => {
      if (path.startsWith(incidentsBase)) return incidentPage();
      if (path.startsWith(receiptsBase)) return Response.json({ enabled: true, items: [], nextOffset: null });
      return normalized();
    });
    const elRef = await renderAt('/events?view=active', ['alert:view', 'notification:view']);
    await vi.waitFor(() => expect(req).toHaveBeenCalledTimes(2));
    await elRef.refreshReadData(); expect(req).toHaveBeenCalledTimes(4);
    [...elRef.shadowRoot!.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(t => t.textContent?.trim() === '通知投递')!.click();
    await elRef.updateComplete; await vi.waitFor(() => expect(req).toHaveBeenCalledTimes(5));
    await elRef.refreshReadData(); expect(req).toHaveBeenCalledTimes(6);
    elRef.remove();

    // Integration incidents active / resolved / empty / 503 / 403
    const activeItem = { id: 11, sourceId: 'hb-main', incidentKind: 'auth_failed', status: 'active', severity: 'critical', reasonCode: 'HERTZBEAT_AUTH_FAILED', summary: 'HertzBeat 认证失败', firstSeenAt: 1_700_000_000_000, lastSeenAt: 1_700_000_120_000, resolvedAt: null, resolutionCode: null, occurrenceCount: 4, consecutiveFailures: 4 };
    const resolvedItem = { id: 10, sourceId: 'hb-main', incidentKind: 'warehouse_unavailable', status: 'resolved', severity: 'warning', reasonCode: 'HERTZBEAT_WAREHOUSE_UNAVAILABLE', summary: 'HertzBeat 时序仓库不可用', firstSeenAt: 1_699_990_000_000, lastSeenAt: 1_699_990_600_000, resolvedAt: 1_699_991_200_000, resolutionCode: 'RECOVERED', occurrenceCount: 2, consecutiveFailures: 2 };
    let mode: 'active' | 'empty' | 'error503' | 'error403' = 'active';
    vi.spyOn(api, 'authFetch').mockImplementation(async path => {
      if (path.startsWith(base)) return normalized();
      if (path.startsWith(incidentsBase)) {
        if (mode === 'error503') return new Response(null, { status: 503 });
        if (mode === 'error403') return new Response(null, { status: 403 });
        const st = new URL(path, location.origin).searchParams.get('status');
        if (mode === 'empty') return incidentPage({ activeCount: 0, resolvedCount: 1, total: st === 'resolved' ? 1 : 0, items: st === 'resolved' ? [resolvedItem] : [] });
        return incidentPage({ activeCount: 1, resolvedCount: 1, total: 1, items: st === 'resolved' ? [resolvedItem] : [activeItem] });
      }
      return new Response(null, { status: 404 });
    });
    const elInc = await renderAt('/events?view=active', ['alert:view', 'config:view']);
    const panel = () => elInc.shadowRoot!.querySelector('hertzbeat-integration-incidents')!.shadowRoot!;
    await vi.waitFor(() => expect(panel().textContent).toContain('认证失效'));
    expect(panel().textContent).toContain('活跃异常 1 项'); expect(panel().textContent).toContain('HERTZBEAT_AUTH_FAILED'); expect(panel().textContent).toContain('4 次');

    [...panel().querySelectorAll<HTMLButtonElement>('[role="group"] button')].find(b => b.textContent?.includes('已恢复'))!.click();
    await vi.waitFor(() => expect(panel().textContent).toContain('时序仓库不可用'));
    expect(panel().textContent).toContain('自动恢复'); expect(panel().textContent).toContain('恢复时间');

    mode = 'empty';
    [...panel().querySelectorAll<HTMLButtonElement>('[role="group"] button')].find(b => b.textContent?.includes('活跃异常'))!.click();
    await vi.waitFor(() => expect(panel().textContent).toContain('集成正常'));
    expect(panel().textContent).toContain('暂无活跃集成异常');

    mode = 'error503';
    panel().querySelector<HTMLButtonElement>('.btn-refresh')!.click();
    await vi.waitFor(() => expect(panel().querySelector('[role="alert"]')?.textContent).toContain('503'));
    expect(panel().textContent).toContain('状态未知'); expect(panel().textContent).not.toContain('集成正常');

    mode = 'error403';
    panel().querySelector<HTMLButtonElement>('.btn-refresh')!.click();
    await vi.waitFor(() => expect(panel().querySelector('[role="alert"]')?.textContent).toContain('无权读取平台集成异常'));
    expect(panel().querySelector('app-data-table')).toBeNull();
    elInc.remove();

    // Permission gating
    const gateReq = vi.spyOn(api, 'authFetch').mockImplementation(async path => path.startsWith(incidentsBase) ? incidentPage() : path.startsWith(receiptsBase) ? Response.json({ enabled: true, items: [], nextOffset: null }) : normalized());
    const notifOnly = await renderAt('/events?view=notifications', ['notification:view']);
    expect(notifOnly.shadowRoot!.querySelector('hertzbeat-integration-incidents')).toBeNull();
    expect(gateReq.mock.calls.some(([p]) => p.startsWith(incidentsBase))).toBe(false);
    notifOnly.remove();

    gateReq.mockClear();
    const configOnly = await renderAt('/events?view=active', ['config:view']);
    await vi.waitFor(() => expect(gateReq.mock.calls.some(([p]) => p.startsWith(incidentsBase))).toBe(true));
    expect(configOnly.shadowRoot!.querySelector('hertzbeat-integration-incidents')).not.toBeNull();
    expect(configOnly.shadowRoot!.querySelector('hertzbeat-event-list')).toBeNull();
    expect(gateReq.mock.calls.some(([p]) => p.startsWith(base))).toBe(false);
    window.dispatchEvent(new CustomEvent('slide-permissions-loaded', { detail: { permissions: [] } }));
    await configOnly.updateComplete;
    expect(configOnly.shadowRoot!.querySelector('hertzbeat-integration-incidents')).toBeNull();
  });
});
