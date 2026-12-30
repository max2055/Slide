import { afterEach, expect, it, vi } from 'vitest';
import { authFetch } from '../../../api/index.ts';
import { WorkbenchPage } from './workbench.ts';

vi.mock('../../../api/index.ts', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../api/index.ts')>(),
  authFetch: vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ items: [], partial: false, nextCursor: null }) })),
}));

const okRes = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const badgeText = (el: Element | null) =>
  el ? [...el.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent).join('').trim() : '';

afterEach(() => { document.body.replaceChildren(); vi.mocked(authFetch).mockClear(); history.replaceState({}, '', '/'); });

async function mount(path: string, permissions: string[]) {
  history.replaceState({}, '', path);
  const page = new WorkbenchPage();
  page.permissions = new Set(permissions);
  document.body.append(page);
  await page.updateComplete;
  await new Promise(r => setTimeout(r, 0));
  return page;
}

it('enforces permission revocation, retains explicit query without chat:view, separates homepage vs list, and omits alerts without alert:view', async () => {
  const p1 = await mount('/workbench', ['chat:view']);
  expect(p1.querySelector('investigation-attention')).not.toBeNull();
  expect(p1.querySelector('investigations-page')).toBeNull();
  expect(p1.querySelector('workbench-active-alerts')).toBeNull();
  expect(vi.mocked(authFetch).mock.calls.some(([u]) => String(u).includes('/api/monitoring/hertzbeat/events'))).toBe(false);

  [...p1.querySelectorAll<HTMLButtonElement>('nav [role="tab"]')].find(b => b.textContent === '调查')!.click();
  await p1.updateComplete;
  expect([p1.querySelector('investigation-attention'), p1.querySelector('investigations-page') !== null, location.search]).toEqual([null, true, '?workspaceTab=investigations']);

  window.dispatchEvent(new CustomEvent('slide-permissions-loaded', { detail: { permissions: [] } }));
  await p1.updateComplete;
  expect(p1.querySelector('investigation-attention')).toBeNull();
  expect(p1.querySelector('investigations-page')).toBeNull();
  expect([...p1.querySelectorAll('nav button')].every(b => (b as HTMLButtonElement).disabled)).toBe(true);
  expect(p1.querySelector('nav')?.getAttribute('aria-label')).toBe('工作台页签');
  p1.remove();

  for (const query of ['investigation=exact&version=7', 'entry=exact', 'workspaceTab=investigations']) {
    const p = await mount(`/workbench?${query}`, []);
    expect(p.querySelector('investigations-page')).toBeNull();
    expect(location.search).toBe(`?${query}`);
    expect(p.textContent).toContain('无访问权限');
    p.remove();
  }
});

it('renders investigation list subjects, HertzBeat sources, and outcome states with alert:view gating', async () => {
  const base = { lifecycle: 'open', createdAt: '2026-11-20T00:00:00Z', updatedAt: '2026-11-20T01:00:00Z', resources: [{ type: 'server', id: 9, role: 'primary' }] };
  const items = [
    { ...base, id: 'active', title: '检查磁盘', activeRequestId: 'request', context: { entry: { sourceEventIds: [22899] } }, latestOutcome: { summary: '历史观测显示使用量回落。', gaps: ['当前采集样本缺失'] } },
    { ...base, id: 'failed', title: '检查服务', derivedRunState: 'failed', latestOutcome: null },
    { ...base, id: 'missing', title: '检查连接', latestOutcome: null },
    { ...base, id: 'hb-list-1', title: 'HertzBeat 告警调查', resources: [{ type: 'instance', id: 7, role: 'primary' }], hertzBeatSource: { eventId: 'alert:42', returnTo: '/events?view=active&hertzbeat=alert:42', members: [{ id: 'alert:42', title: '连接池耗尽' }] }, latestOutcome: null },
  ];
  await vi.mocked(authFetch).withImplementation(async () => okRes({ items, authorizedCounts: { total: items.length }, nextCursor: null }), async () => {
    const page = await mount('/workbench?workspaceTab=investigations', ['chat:view', 'alert:view']);
    const list = page.querySelector('investigations-page') as HTMLElement;
    const row = (id: string) => list.querySelector(`[data-investigation="${id}"]`)?.closest('tr');
    await vi.waitFor(() => expect(row('active')).toBeTruthy());
    expect(list.querySelector('h1')?.textContent).toContain('调查档案与闭环总览');
    expect(row('active')?.cells[0].textContent).toMatch(/事件 #22899.*服务器 #9|服务器 #9.*事件 #22899/s);
    expect(row('active')?.cells[1].textContent).toContain('调查中');
    expect(row('active')?.cells[2].textContent).toMatch(/当前采集样本缺失.*来自上次已保存结果/s);
    expect(row('active')?.cells[3].textContent).toMatch(/更新.*创建/s);
    expect(row('active')?.textContent).not.toContain('历史观测显示使用量回落。');
    expect(row('failed')?.cells[1].textContent).toContain('失败');
    expect(row('missing')?.cells[1].textContent).toContain('执行状态未提供');
    expect(row('missing')?.cells[2].textContent).toContain('暂无已保存结果');
    expect(row('hb-list-1')?.cells[0].textContent).toContain('告警 #42');
    expect(vi.mocked(authFetch).mock.calls.map(([u]) => String(u))).toEqual(['/api/investigations?limit=20']);

    // Top status stat-as-filter chips & orthogonal asset-type filter pills
    const runningChip = [...list.querySelectorAll<HTMLButtonElement>('.inv-kpi-chip')].find(b => b.textContent?.includes('调查中'))!;
    runningChip.click();
    await (list as any).updateComplete;
    expect(row('active')).toBeTruthy();
    expect(row('failed')).toBeFalsy();
    runningChip.click(); // toggle back to all
    await (list as any).updateComplete;
    expect(row('failed')).toBeTruthy();

    const dbPill = [...list.querySelectorAll<HTMLButtonElement>('.workspace-asset-pill')].find(b => b.textContent?.includes('数据库'))!;
    dbPill.click();
    await (list as any).updateComplete;
    expect(row('hb-list-1')).toBeTruthy();
    expect(row('active')).toBeFalsy();
    [...list.querySelectorAll<HTMLButtonElement>('.workspace-asset-pill')].find(b => b.textContent?.includes('全部资产'))!.click();
    await (list as any).updateComplete;
    expect(row('active')).toBeTruthy();

    page.permissions = new Set(['chat:view']);
    await vi.waitFor(() => {
      expect(row('active')?.cells[0].textContent).toContain('服务器 #9');
      expect(row('active')?.cells[0].textContent).not.toContain('#22899');
      expect(row('hb-list-1')?.cells[0].textContent).not.toContain('告警 #42');
    });
  });
});

it('renders /workbench On-Duty Home with live HertzBeat alerts, 12h pulse, stat-as-filter, quick-launch flow, badge states, and stale snapshots', async () => {
  const now = Date.parse('2026-12-16T00:00:00.000Z');
  const hbId = '11111111-1111-4111-8111-111111111142';
  const alertItem = (id: number, title: string, severity: 'critical' | 'warning' = 'critical') => ({
    id, kind: 'alert', status: 'firing', severity, title, resource: { type: 'instance', id: 7 }, resourceName: 'mysql-prod-7',
    startedAt: now - 300_000, endedAt: null, lastSeenAt: now,
  });
  const samplePulse = { buckets: [0, 0, 1, 1, 2, 2, 3, 3, 3, 3, 2, 2], peak: 3, trend: 'steady', criticalCount: 1, warningCount: 1, openTotal: 2 };

  await vi.mocked(authFetch).withImplementation(async (url, init) => {
    const s = String(url);
    if (s.startsWith('/api/monitoring/hertzbeat/events/alert/42/investigation') && init?.method === 'POST') return okRes({ investigationId: hbId }, 202);
    if (s.startsWith('/api/monitoring/hertzbeat/events?')) return okRes({
      enabled: true, upstreamStatus: 'fresh', lastSuccessAt: now,
      items: [alertItem(42, 'MySQL 主库锁等待飙升', 'critical'), alertItem(43, 'MySQL 慢查询告警', 'warning')],
      total: 2, nextOffset: null, pulse12h: samplePulse,
    });
    if (s === `/api/investigations/${hbId}`) return okRes({ id: hbId, title: 'MySQL 主库锁等待飙升', goal: '排查锁等待', version: 1, lifecycle: 'open', problemStatus: 'unconfirmed', resources: [{ type: 'instance', id: 7, role: 'primary' }], createdAt: '2026-12-15T10:00:00.000Z', updatedAt: '2026-12-15T10:05:00.000Z' });
    return okRes({ items: [], partial: false, nextCursor: null });
  }, async () => {
    const page = await mount('/workbench', ['chat:view', 'alert:view', 'instance:query']);
    expect(page.querySelector('h1')?.textContent).toContain('AI 值班态势');
    expect(page.querySelector('investigation-attention')?.closest('details')).toBeNull();
    expect(page.querySelector('workbench-event-queue')).toBeNull();
    expect(page.querySelector('a[href="/sql-console"]')).toBeNull();

    [...page.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('新建调查'))!.click();
    await page.updateComplete; expect((page.querySelector('investigation-create') as any)?.open).toBe(true);

    const alertsRoot = page.querySelector('workbench-active-alerts')!.shadowRoot!;
    await vi.waitFor(() => expect(alertsRoot.textContent).toContain('MySQL 主库锁等待飙升'));
    expect(alertsRoot.textContent).toContain('mysql-prod-7');
    expect(alertsRoot.querySelector('a.alert-title-link')?.getAttribute('href')).toMatch(/^\/events\?view=active&hertzbeat=alert(?:%3A|:)42/);
    expect(alertsRoot.querySelector('a[href="/events?view=active"]')).not.toBeNull();

    // 12h pulse island renders centered with peak & trend
    await vi.waitFor(() => expect(page.querySelector('.wb-pulse-island')).not.toBeNull());
    expect(page.querySelector('.wb-pulse-island')?.textContent).toContain('12h 峰值');
    expect(page.querySelector('.wb-pulse-island')?.textContent).toContain('3');
    expect(page.querySelector('.wb-pulse-island')?.textContent).toContain('稳态');
    const pulseRects = [...page.querySelectorAll('.wb-pulse-bars rect')];
    expect(pulseRects.length).toBe(12);
    expect(pulseRects.every(r => r.namespaceURI === 'http://www.w3.org/2000/svg')).toBe(true);

    // Top severity chip filters right card, clicking again clears
    const critChip = [...page.querySelectorAll<HTMLButtonElement>('.wb-kpi-chip')].find(b => b.textContent?.includes('严重告警'))!;
    critChip.click();
    await page.updateComplete;
    await vi.waitFor(() => expect(alertsRoot.textContent).not.toContain('MySQL 慢查询告警'));
    expect(alertsRoot.textContent).toContain('MySQL 主库锁等待飙升');
    critChip.click();
    await page.updateComplete;
    await vi.waitFor(() => expect(alertsRoot.textContent).toContain('MySQL 慢查询告警'));

    const urls = vi.mocked(authFetch).mock.calls.map(([u]) => String(u));
    expect(urls.some(u => u.includes('/api/alerts/events') || u.includes('/api/metrics/template-events'))).toBe(false);
    expect(urls.some(u => u.includes('/api/monitoring/hertzbeat/events?kind=alert&limit=6&offset=0&status=open'))).toBe(true);

    [...alertsRoot.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === '发起调查')!.click();
    await vi.waitFor(() => expect(new URL(location.href).searchParams.get('investigation')).toBe(hbId));
    expect(page.querySelector('investigations-page')).not.toBeNull();

    vi.mocked(authFetch).mockClear();
    history.pushState({}, '', '/workbench'); window.dispatchEvent(new PopStateEvent('popstate'));
    await page.updateComplete;
    expect(page.querySelector('investigation-attention')).not.toBeNull();
    expect(page.querySelector('investigations-page')).toBeNull();
    expect(vi.mocked(authFetch).mock.calls.some(([u]) => String(u).startsWith('/api/investigations?'))).toBe(false);
    page.remove();
  });

  // Unavailable -> 待核对 & no fake pulse, total -> 12, total=null -> 6+, 503 -> expired snapshot warning
  const six = Array.from({ length: 6 }, (_, i) => alertItem(i + 1, `活跃告警 #${i + 1}`));
  let calls = 0;
  await vi.mocked(authFetch).withImplementation(async (url) => {
    if (!String(url).startsWith('/api/monitoring/hertzbeat/events?')) return okRes({ items: [], partial: false, nextCursor: null });
    calls += 1;
    if (calls === 1) return okRes({ enabled: true, upstreamStatus: 'unavailable', lastSuccessAt: null, items: [], total: 0, nextOffset: null });
    if (calls === 2) return okRes({ enabled: true, upstreamStatus: 'fresh', lastSuccessAt: now, items: six, total: 12, nextOffset: 6 });
    if (calls === 3) return okRes({ enabled: true, upstreamStatus: 'fresh', lastSuccessAt: now, items: six, total: null, nextOffset: 6 });
    return okRes({ error: 'UPSTREAM_ERROR' }, 503);
  }, async () => {
    const page = await mount('/workbench', ['chat:view', 'alert:view']);
    const alertsRoot = page.querySelector('workbench-active-alerts')!.shadowRoot!;
    await vi.waitFor(() => expect(badgeText(alertsRoot.querySelector('.alerts-title app-badge'))).toBe('待核对'));
    expect(page.querySelector('.wb-pulse-island')).toBeNull();
    expect(alertsRoot.querySelector('app-empty-state')?.getAttribute('title')).toBe('实时告警状态待核对');

    alertsRoot.querySelector<HTMLButtonElement>('button.btn-refresh')!.click();
    await vi.waitFor(() => expect(badgeText(alertsRoot.querySelector('.alerts-title app-badge'))).toBe('12'));

    alertsRoot.querySelector<HTMLButtonElement>('button.btn-refresh')!.click();
    await vi.waitFor(() => expect(badgeText(alertsRoot.querySelector('.alerts-title app-badge'))).toBe('6+'));

    alertsRoot.querySelector<HTMLButtonElement>('button.btn-refresh')!.click();
    await vi.waitFor(() => expect(alertsRoot.textContent).toContain('以下为最后成功采集的过期快照'));
    expect(alertsRoot.textContent).toContain('不能代表当前实际告警状态');
    expect(alertsRoot.textContent).toContain('活跃告警 #1');
  });
});

it('supports keyboard tab switching, filter preservation, ?entry= isolation, and fail-closed WS reconnect (#1162)', async () => {
  const items = [
    { id: 'done-1', title: '连接数突增', lifecycle: 'open', problemStatus: 'resolved', derivedRunState: 'completed', createdAt: '2026-12-16T00:00:00Z', updatedAt: '2026-12-16T01:00:00Z', resources: [{ type: 'instance', id: 10, role: 'primary' }], latestOutcome: { resultId: 'r1', resultVersion: 1, summary: '慢查询堆积导致连接池耗尽。', gaps: [] } },
    { id: 'run-2', title: '锁等待排查', lifecycle: 'open', problemStatus: 'unconfirmed', activeRequestId: 'req-2', createdAt: '2026-12-16T00:10:00Z', updatedAt: '2026-12-16T01:10:00Z', resources: [{ type: 'instance', id: 11, role: 'primary' }], latestOutcome: null },
  ];
  await vi.mocked(authFetch).withImplementation(async (u) => String(u).startsWith('/api/investigations?') ? okRes({ items, authorizedCounts: { total: 2 }, nextCursor: null }) : okRes({ items: [], partial: false, nextCursor: null }), async () => {
    const page = await mount('/workbench', ['chat:view']);
    const tabs = [...page.querySelectorAll<HTMLButtonElement>('nav[role="tablist"] [role="tab"]')];
    expect(tabs.map(t => t.textContent?.trim())).toEqual(['待处理', '调查']);
    tabs[0].focus();
    tabs[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); await page.updateComplete;
    expect(tabs[1].getAttribute('aria-selected')).toBe('true');
    tabs[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); await page.updateComplete;
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
    tabs[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); await page.updateComplete;
    expect(tabs[1].getAttribute('aria-selected')).toBe('true');

    const list = page.querySelector('investigations-page') as HTMLElement & { updateComplete: Promise<boolean> };
    await vi.waitFor(() => expect(list.querySelector('[data-investigation="done-1"]')).toBeTruthy());
    expect(list.querySelector('[data-investigation="done-1"]')?.closest('tr')?.textContent).toContain('慢查询堆积导致连接池耗尽');
    const execSel = list.querySelector<HTMLSelectElement>('select[aria-label="执行态筛选"]')!;
    execSel.value = 'completed'; execSel.dispatchEvent(new Event('change')); await list.updateComplete;
    expect(list.querySelector('[data-investigation="done-1"]')).toBeTruthy();
    expect(list.querySelector('[data-investigation="run-2"]')).toBeNull();
    expect(new URL(location.href).searchParams.get('exec')).toBe('completed');
    tabs[0].click(); await page.updateComplete; tabs[1].click(); await page.updateComplete;
    expect(new URL(location.href).searchParams.get('exec')).toBe('completed');
    page.remove();
  });

  // ?entry= isolated confirmation mode
  const entry = { schemaVersion: 1, resourceRefs: [{ type: 'instance', id: 7, role: 'primary' }], from: '2026-12-16T00:00:00.000Z', to: '2026-12-16T01:00:00.000Z', sourceEventIds: [], returnTo: '/instance-detail?id=7' };
  const entryPage = await mount(`/workbench?entry=${encodeURIComponent(JSON.stringify(entry))}`, ['chat:view']);
  const invEntry = entryPage.querySelector('investigations-page')!;
  expect(invEntry.querySelector('investigation-entry')).not.toBeNull();
  expect(invEntry.querySelector('.workspace-entry-only')).not.toBeNull();
  expect(invEntry.querySelector('.investigation-list-table')).toBeNull();
  entryPage.remove();

  // Fail-closed WS disconnect & reconnect reading-tab restore (P2-9)
  const listeners = new Map<string, (e: Record<string, unknown>) => void>();
  const fakeClient = { observeInvestigation: vi.fn((id: string, cb: (e: Record<string, unknown>) => void) => { listeners.set(id, cb); return () => { listeners.delete(id); }; }), refreshInvestigation: vi.fn() } as any;
  const invId = '22222222-2222-4222-8222-222222222222';
  const scrollToSpy = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  await vi.mocked(authFetch).withImplementation(async (u) => {
    const s = String(u);
    if (s === `/api/investigations/${invId}`) return okRes({ id: invId, sessionId: 'sess-p29', title: '敏感生产库故障', goal: '排查锁等待', profileId: 'ops', version: 2, lifecycle: 'open', problemStatus: 'unconfirmed', activeRequestId: null, resources: [{ type: 'instance', id: 7, role: 'primary' }], owner: { kind: 'user', id: 1 }, canOperate: true, derivedRunState: 'completed', createdAt: '2026-12-16T00:00:00.000Z', updatedAt: '2026-12-16T00:10:00.000Z' });
    if (s.endsWith('/facts')) return okRes({ documents: [], nextBefore: null });
    if (s.endsWith('/results')) return okRes({ items: [], nextBefore: null });
    return okRes({ items: [], authorizedCounts: { total: 0 }, nextCursor: null });
  }, async () => {
    history.replaceState({}, '', `/workbench?investigation=${invId}`);
    const page = new WorkbenchPage(); page.permissions = new Set(['chat:view']); page.client = fakeClient;
    document.body.append(page); await page.updateComplete;
    const invPage = page.querySelector('investigations-page') as any;
    await vi.waitFor(() => expect(invPage.textContent).toContain('敏感生产库故障'));
    ([...invPage.querySelectorAll('[role="tab"]')].find((t: Element) => t.textContent?.includes('执行过程')) as HTMLButtonElement).click();
    await invPage.updateComplete; expect(invPage.detailTab).toBe('process');

    listeners.get(invId)!({ type: 'investigation.disconnected', revoked: false }); await invPage.updateComplete;
    expect(invPage.controller.detail).toBeNull();
    expect(invPage.textContent).not.toContain('敏感生产库故障');
    expect(invPage.textContent).toContain('连接中断，内容已隐藏');

    listeners.get(invId)!({ type: 'investigation.snapshot', investigationId: invId, watermark: 1, documents: [], metadata: { version: 2, lifecycle: 'open', problemStatus: 'unconfirmed' }, runs: [], projection: { runs: {}, documents: [] }, evidenceIds: [], truncated: false, nextBefore: null });
    await vi.waitFor(() => expect(invPage.textContent).toContain('敏感生产库故障'));
    expect(invPage.detailTab).toBe('process');
    await vi.waitFor(() => expect(scrollToSpy).toHaveBeenCalled());

    listeners.get(invId)!({ type: 'investigation.disconnected', revoked: true }); await invPage.updateComplete;
    expect([invPage.controller.forbidden, invPage.reconnectBookmark]).toEqual([true, null]);
  });
  scrollToSpy.mockRestore();
});
