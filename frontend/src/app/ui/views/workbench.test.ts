import { afterEach, expect, it, vi } from 'vitest';
import { authFetch } from '../../../api/index.ts';
import { WorkbenchPage } from './workbench.ts';
vi.mock('../../../api/index.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../api/index.ts')>();
  return {
    ...actual,
    authFetch: vi.fn(async()=>({ok:true,status:200,json:async()=>({items:[],partial:false,nextCursor:null})})),
  };
});
afterEach(()=>{ document.body.replaceChildren();vi.mocked(authFetch).mockClear();history.replaceState({},'','/'); });
async function mount(path:string, permissions:string[]) {
  history.replaceState({},'',path);
  const page=new WorkbenchPage();page.permissions=new Set(permissions);document.body.append(page);
  await page.updateComplete;await new Promise(r=>setTimeout(r,0));return page;
}
it('action-only role enters without fetching investigation content or writing',async()=>{
  const page=await mount('/workbench',['operations:actions:view']);
  expect(page.querySelector('operations-actions')).not.toBeNull();
  expect(page.querySelector('investigations-page')).toBeNull();
  expect(vi.mocked(authFetch).mock.calls.every(([url,opts])=>!String(url).startsWith('/api/investigations')&&(!opts?.method||opts.method==='GET'))).toBe(true);
});
it('investigation-only role cannot mount actions from a deep link',async()=>{
  const page=await mount('/workbench?workspaceTab=actions&plan=secret',['chat:view']);
  expect(page.querySelector('operations-actions')).toBeNull();
  expect(page.textContent).toContain('无访问权限');expect(authFetch).not.toHaveBeenCalled();
});
it('revocation unmounts action records, retains disabled labelled controls',async()=>{
  const page=await mount('/workbench?workspaceTab=actions',['operations:actions:view']);
  window.dispatchEvent(new CustomEvent('slide-permissions-loaded',{detail:{permissions:[]}}));await page.updateComplete;
  expect(page.querySelector('operations-actions')).toBeNull();
  expect([...page.querySelectorAll('nav button')].every(b=>(b as HTMLButtonElement).disabled)).toBe(true);
  expect(page.querySelector('nav')?.getAttribute('aria-label')).toBe('工作台页签');
});
for (const delivery of ['event', 'property']) it(`selects actions when initial permissions arrive by ${delivery}`,async()=>{
  const page=await mount('/workbench',[]);
  if(delivery==='event') window.dispatchEvent(new CustomEvent('slide-permissions-loaded',{detail:{permissions:['operations:actions:view']}}));
  else page.permissions=new Set(['operations:actions:view']);
  await page.updateComplete;
  expect(page.querySelector('operations-actions')).not.toBeNull();
  expect(new URL(location.href).searchParams.get('workspaceTab')).toBe('actions');
});
for (const query of ['investigation=exact&version=7', 'entry=exact', 'workspaceTab=investigations']) it(`retains explicit investigation context ${query} on async permissions`,async()=>{
  const page=await mount(`/workbench?${query}`,[]);
  page.permissions=new Set(['operations:actions:view']);await page.updateComplete;
  expect(page.querySelector('operations-actions')).toBeNull();
  expect(location.search).toBe(`?${query}`);
  expect(page.textContent).toContain('无访问权限');
});
it('retains a manually selected home tab after authority changes',async()=>{
  const page=await mount('/workbench',['chat:view','operations:actions:view']);
  page.querySelector<HTMLButtonElement>('nav button')!.click();
  page.permissions=new Set(['operations:actions:view']);await page.updateComplete;
  expect(page.querySelector('operations-actions')).toBeNull();
  expect(location.search).toBe('');expect(page.textContent).toContain('无访问权限');
});

it('separates the summary homepage from the full investigation list',async()=>{
 const page=await mount('/workbench',['chat:view']);
 expect(page.querySelector('investigation-attention')).not.toBeNull();
 expect(page.querySelector('investigations-page')).toBeNull();
 const list=[...page.querySelectorAll<HTMLButtonElement>('nav [role="tab"]')].find(b=>b.textContent==='调查')!;
 list.click();await page.updateComplete;
 expect(page.querySelector('investigation-attention')).toBeNull();
 expect(page.querySelector('investigations-page')).not.toBeNull();
 expect(location.search).toBe('?workspaceTab=investigations');
});

it('renders investigation list subjects and outcome states from the authorized list payload', async () => {
  const base = { lifecycle: 'open', createdAt: '2026-11-20T00:00:00Z', updatedAt: '2026-11-20T01:00:00Z', resources: [{ type: 'server', id: 9, role: 'primary' }] };
  const items = [
    { ...base, id: 'active', title: '检查磁盘', activeRequestId: 'request', context: { entry: { sourceEventIds: [22899] } },
      latestOutcome: { summary: '历史观测显示使用量回落。', gaps: ['当前采集样本缺失'] } },
    { ...base, id: 'failed', title: '检查服务', derivedRunState: 'failed', latestOutcome: null },
    { ...base, id: 'missing', title: '检查连接', latestOutcome: null },
  ];
  await vi.mocked(authFetch).withImplementation(async () => ({
    ok: true, status: 200, json: async () => ({ items, authorizedCounts: { total: items.length }, nextCursor: null }),
  }) as Response, async () => {
    const page = await mount('/workbench?workspaceTab=investigations', ['chat:view', 'alert:view']);
    const list = page.querySelector('investigations-page') as HTMLElement & { updateComplete: Promise<boolean> };
    const row = (id: string) => list.querySelector(`[data-investigation="${id}"]`)?.closest('tr');
    await vi.waitFor(() => expect(row('active')).toBeTruthy());
    expect(row('active')?.cells[0].textContent).toContain('事件 #22899');
    expect(row('active')?.cells[0].textContent).toContain('服务器 #9');
    expect(row('active')?.cells[1].textContent).toMatch(/创建.+更新/s);
    expect(row('active')?.cells[2].textContent).toContain('调查中');
    expect(row('active')?.cells[3].textContent).toContain('来自上次已保存结果');
    expect(row('active')?.cells[3].textContent).toContain('当前采集样本缺失');
    expect(row('active')?.textContent).not.toContain('历史观测显示使用量回落。');
    expect(row('failed')?.cells[2].textContent).toContain('失败');
    expect(row('missing')?.cells[2].textContent).toContain('执行状态未提供');
    expect(row('missing')?.cells[3].textContent).toContain('暂无已保存结果');
    expect(vi.mocked(authFetch).mock.calls.map(([url]) => String(url))).toEqual(['/api/investigations?limit=20']);
    page.permissions = new Set(['chat:view']);
    await vi.waitFor(() => {
      expect(row('active')?.cells[0].textContent).toContain('服务器 #9');
      expect(row('active')?.cells[0].textContent).not.toContain('#22899');
    });
  });
});

it('renders /workbench On-Duty Home with expanded attention, live HertzBeat alerts, zero legacy alert 404s, and quick-launch flow', async () => {
  const now = Date.now();
  const hbItems = [{
    id: 42,
    kind: 'alert',
    status: 'firing',
    severity: 'critical',
    title: 'MySQL 主库锁等待飙升',
    resource: { type: 'instance', id: 7 },
    startedAt: now - 300_000,
    endedAt: null,
    lastSeenAt: now,
  }];
  const hbInvestigationId = '11111111-1111-4111-8111-111111111142';
  await vi.mocked(authFetch).withImplementation(async (url, init) => {
    const text = String(url);
    if (text.startsWith('/api/monitoring/hertzbeat/events/alert/42/investigation') && init?.method === 'POST') {
      return { ok: true, status: 202, json: async () => ({ investigationId: hbInvestigationId }) } as Response;
    }
    if (text.startsWith('/api/monitoring/hertzbeat/events?')) {
      return {
        ok: true, status: 200,
        json: async () => ({ enabled: true, upstreamStatus: 'fresh', lastSuccessAt: now, items: hbItems, total: 1, nextOffset: null }),
      } as Response;
    }
    if (text.startsWith(`/api/investigations/${hbInvestigationId}`) && !text.includes('/results') && !text.includes('/evidence') && !text.includes('/history')) {
      return {
        ok: true, status: 200,
        json: async () => ({
          id: hbInvestigationId, title: 'MySQL 主库锁等待飙升', goal: '排查锁等待',
          version: 1, lifecycle: 'open', problemStatus: 'unconfirmed',
          resources: [{ type: 'instance', id: 7, role: 'primary' }],
          createdAt: '2026-12-15T10:00:00.000Z', updatedAt: '2026-12-15T10:05:00.000Z',
        }),
      } as Response;
    }
    if (text.startsWith('/api/investigations/attention')) {
      return { ok: true, status: 200, json: async () => ({ items: [], partial: false, nextCursor: null }) } as Response;
    }
    return { ok: true, status: 200, json: async () => ({ items: [], partial: false, nextCursor: null }) } as Response;
  }, async () => {
    const page = await mount('/workbench', ['chat:view', 'alert:view', 'instance:query']);
    expect(page.querySelector('h1')?.textContent).toContain('待处理');
    // Expanded by default (not hidden inside collapsed <details>)
    const attention = page.querySelector('investigation-attention');
    expect(attention).not.toBeNull();
    expect(attention?.closest('details')).toBeNull();
    expect(page.querySelector('workbench-event-queue')).toBeNull();
    expect(page.querySelector('workbench-active-alerts')).not.toBeNull();
    expect(page.querySelector('a[href="/events?view=active"]')).not.toBeNull();
    expect(page.querySelector('a[href="/sql-console"]')).not.toBeNull();

    // Primary CTA opens canonical <investigation-create>
    const createBtn = [...page.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('新建调查'))!;
    expect(createBtn).toBeTruthy();
    createBtn.click();
    await page.updateComplete;
    expect((page.querySelector('investigation-create') as any)?.open).toBe(true);

    // Wait for HertzBeat active alerts to render
    const alertsEl = page.querySelector('workbench-active-alerts')!;
    const alertsRoot = alertsEl.shadowRoot!;
    await vi.waitFor(() => expect(alertsRoot.textContent).toContain('MySQL 主库锁等待飙升'));
    const viewEventHref = [...alertsRoot.querySelectorAll('a')].find(a => a.textContent?.trim() === '查看事件')?.getAttribute('href');
    expect(viewEventHref).toMatch(/^\/events\?view=active&hertzbeat=alert(?:%3A|:)42/);

    // Zero calls to retired legacy alert endpoints
    const urls = vi.mocked(authFetch).mock.calls.map(([u]) => String(u));
    expect(urls.some(u => u.includes('/api/alerts/events'))).toBe(false);
    expect(urls.some(u => u.includes('/api/metrics/template-events'))).toBe(false);
    expect(urls.some(u => u.includes('/api/monitoring/hertzbeat/events?kind=alert&limit=6&offset=0&status=open'))).toBe(true);

    // One-click 发起调查 launches investigation and navigates to /workbench?investigation=<uuid>
    const launchBtn = [...alertsRoot.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === '发起调查')!;
    launchBtn.click();
    await vi.waitFor(() => expect(new URL(location.href).searchParams.get('investigation')).toBe(hbInvestigationId));
    expect(page.querySelector('investigations-page')).not.toBeNull();

    // Sidebar reset (push clean /workbench + popstate) returns to On-Duty Home without firing a stray list GET
    vi.mocked(authFetch).mockClear();
    history.pushState({}, '', '/workbench');
    window.dispatchEvent(new PopStateEvent('popstate'));
    await page.updateComplete;
    expect(page.querySelector('investigation-attention')).not.toBeNull();
    expect(page.querySelector('investigations-page')).toBeNull();
    expect(vi.mocked(authFetch).mock.calls.some(([u]) => String(u).startsWith('/api/investigations?'))).toBe(false);
  });
});

it('omits HertzBeat active alerts widget when user lacks alert:view', async () => {
  const page = await mount('/workbench', ['chat:view']);
  expect(page.querySelector('workbench-active-alerts')).toBeNull();
  const urls = vi.mocked(authFetch).mock.calls.map(([u]) => String(u));
  expect(urls.some(u => u.includes('/api/monitoring/hertzbeat/events'))).toBe(false);
});

it('displays unified HertzBeat source events in the investigation list and hides them without alert:view', async () => {
  const items = [{
    id: 'hb-list-1', title: 'HertzBeat 告警调查', lifecycle: 'open',
    createdAt: '2026-12-15T00:00:00Z', updatedAt: '2026-12-15T01:00:00Z',
    resources: [{ type: 'instance', id: 7, role: 'primary' }],
    hertzBeatSource: { eventId: 'alert:42', returnTo: '/events?view=active&hertzbeat=alert:42', members: [{ id: 'alert:42', title: '连接池耗尽' }] },
    latestOutcome: null,
  }];
  await vi.mocked(authFetch).withImplementation(async () => ({
    ok: true, status: 200, json: async () => ({ items, authorizedCounts: { total: 1 }, nextCursor: null }),
  }) as Response, async () => {
    const page = await mount('/workbench?workspaceTab=investigations', ['chat:view', 'alert:view']);
    const list = page.querySelector('investigations-page') as HTMLElement & { updateComplete: Promise<boolean> };
    const row = () => list.querySelector('[data-investigation="hb-list-1"]')?.closest('tr');
    await vi.waitFor(() => expect(row()).toBeTruthy());
    expect(row()?.cells[0].textContent).toContain('告警 #42');
    page.permissions = new Set(['chat:view']);
    await vi.waitFor(() => expect(row()?.cells[0].textContent).not.toContain('告警 #42'));
  });
});

const badgeText = (el: Element | null) =>
  el ? [...el.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent).join('').trim() : '';

it('workbench-active-alerts renders 待核对 badge instead of 0 when upstream is unavailable/stale with empty items', async () => {
  await vi.mocked(authFetch).withImplementation(async (url) => {
    if (String(url).startsWith('/api/monitoring/hertzbeat/events?')) {
      return {
        ok: true, status: 200,
        json: async () => ({ enabled: true, upstreamStatus: 'unavailable', lastSuccessAt: null, items: [], total: 0, nextOffset: null }),
      } as Response;
    }
    return { ok: true, status: 200, json: async () => ({ items: [], partial: false, nextCursor: null }) } as Response;
  }, async () => {
    const page = await mount('/workbench', ['chat:view', 'alert:view']);
    const alertsRoot = page.querySelector('workbench-active-alerts')!.shadowRoot!;
    await vi.waitFor(() => expect(badgeText(alertsRoot.querySelector('.alerts-title app-badge'))).toBe('待核对'));
    expect(alertsRoot.querySelector('app-empty-state')?.getAttribute('title')).toBe('实时告警状态待核对');
  });
});

it('workbench-active-alerts shows total or 6+ when more than 6 active alerts exist and marks stale snapshot on refresh error', async () => {
  const now = Date.parse('2026-12-16T00:00:00.000Z');
  const sixItems = Array.from({ length: 6 }, (_, i) => ({
    id: i + 1,
    kind: 'alert',
    status: 'firing',
    severity: 'warning',
    title: `活跃告警 #${i + 1}`,
    resource: { type: 'instance', id: 7 },
    startedAt: now - 60_000,
    endedAt: null,
    lastSeenAt: now,
  }));
  let calls = 0;
  await vi.mocked(authFetch).withImplementation(async (url) => {
    if (String(url).startsWith('/api/monitoring/hertzbeat/events?')) {
      calls++;
      if (calls === 1) {
        return {
          ok: true, status: 200,
          json: async () => ({ enabled: true, upstreamStatus: 'fresh', lastSuccessAt: now, items: sixItems, total: 12, nextOffset: 6 }),
        } as Response;
      }
      if (calls === 2) {
        return {
          ok: true, status: 200,
          json: async () => ({ enabled: true, upstreamStatus: 'fresh', lastSuccessAt: now, items: sixItems, total: null, nextOffset: 6 }),
        } as Response;
      }
      return { ok: false, status: 503, json: async () => ({ error: 'UPSTREAM_ERROR' }) } as Response;
    }
    return { ok: true, status: 200, json: async () => ({ items: [], partial: false, nextCursor: null }) } as Response;
  }, async () => {
    const page = await mount('/workbench', ['chat:view', 'alert:view']);
    const alertsRoot = page.querySelector('workbench-active-alerts')!.shadowRoot!;
    await vi.waitFor(() => expect(badgeText(alertsRoot.querySelector('.alerts-title app-badge'))).toBe('12'));

    // Second refresh has total=null + nextOffset=6 -> renders 6+
    alertsRoot.querySelector<HTMLButtonElement>('button.btn-refresh')!.click();
    await vi.waitFor(() => expect(badgeText(alertsRoot.querySelector('.alerts-title app-badge'))).toBe('6+'));

    // Third refresh fails -> retains prior rows with explicit expired-snapshot warning and timestamp
    alertsRoot.querySelector<HTMLButtonElement>('button.btn-refresh')!.click();
    await vi.waitFor(() => expect(alertsRoot.textContent).toContain('以下为最后成功采集的过期快照'));
    expect(alertsRoot.textContent).toContain('不能代表当前实际告警状态');
    expect(alertsRoot.textContent).toContain('活跃告警 #1');
  });
});

it('supports keyboard tab switching, preserves list filter context across tabs, isolates ?entry= mode, and filters conclusion/execution state (#1162)', async () => {
  const items = [
    {
      id: 'done-1', title: '连接数突增', lifecycle: 'open', problemStatus: 'resolved', derivedRunState: 'completed',
      createdAt: '2026-12-16T00:00:00Z', updatedAt: '2026-12-16T01:00:00Z',
      resources: [{ type: 'instance', id: 10, role: 'primary' }],
      latestOutcome: { resultId: 'r1', resultVersion: 1, summary: '慢查询堆积导致连接池耗尽。', gaps: [] },
    },
    {
      id: 'run-2', title: '锁等待排查', lifecycle: 'open', problemStatus: 'unconfirmed', activeRequestId: 'req-2',
      createdAt: '2026-12-16T00:10:00Z', updatedAt: '2026-12-16T01:10:00Z',
      resources: [{ type: 'instance', id: 11, role: 'primary' }],
      latestOutcome: null,
    },
  ];
  await vi.mocked(authFetch).withImplementation(async (url) => {
    if (String(url).startsWith('/api/investigations?')) {
      return { ok: true, status: 200, json: async () => ({ items, authorizedCounts: { total: 2 }, nextCursor: null }) } as Response;
    }
    return { ok: true, status: 200, json: async () => ({ items: [], partial: false, nextCursor: null }) } as Response;
  }, async () => {
    const page = await mount('/workbench', ['chat:view']);
    const nav = page.querySelector<HTMLElement>('nav[role="tablist"]')!;
    const tabs = [...nav.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    expect(tabs.map(t => t.textContent?.trim())).toEqual(['待处理', '调查', '行动记录']);
    expect(tabs[2].disabled).toBe(true);
    // ArrowRight from 待处理 -> 调查; another ArrowRight skips disabled 行动记录 and wraps back to 待处理
    tabs[0].focus();
    tabs[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await page.updateComplete;
    expect(tabs[1].getAttribute('aria-selected')).toBe('true');
    tabs[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await page.updateComplete;
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
    tabs[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await page.updateComplete;
    expect(tabs[1].getAttribute('aria-selected')).toBe('true');

    const list = page.querySelector('investigations-page') as HTMLElement & { updateComplete: Promise<boolean> };
    await vi.waitFor(() => expect(list.querySelector('[data-investigation="done-1"]')).toBeTruthy());
    // Conclusion summary visible for completed investigation without gaps
    expect(list.querySelector('[data-investigation="done-1"]')?.closest('tr')?.textContent).toContain('慢查询堆积导致连接池耗尽');
    // Execution state filter narrows loaded items without mutating backend API allowlist
    const execSelect = list.querySelector<HTMLSelectElement>('select[aria-label="执行态筛选"]')!;
    execSelect.value = 'completed';
    execSelect.dispatchEvent(new Event('change'));
    await list.updateComplete;
    expect(list.querySelector('[data-investigation="done-1"]')).toBeTruthy();
    expect(list.querySelector('[data-investigation="run-2"]')).toBeNull();
    expect(new URL(location.href).searchParams.get('exec')).toBe('completed');

    // Switch to 待处理 and back to 调查 -> filter URL context preserved
    tabs[0].click();
    await page.updateComplete;
    tabs[1].click();
    await page.updateComplete;
    expect(new URL(location.href).searchParams.get('exec')).toBe('completed');
  });

  // ?entry= isolated confirmation mode hides history list
  const entry = {
    schemaVersion: 1,
    resourceRefs: [{ type: 'instance', id: 7, role: 'primary' }],
    from: '2026-12-16T00:00:00.000Z',
    to: '2026-12-16T01:00:00.000Z',
    sourceEventIds: [],
    returnTo: '/instance-detail?id=7',
  };
  const entryPage = await mount(`/workbench?entry=${encodeURIComponent(JSON.stringify(entry))}`, ['chat:view']);
  const invPage = entryPage.querySelector('investigations-page')!;
  expect(invPage.querySelector('investigation-entry')).not.toBeNull();
  expect(invPage.querySelector('.workspace-entry-only')).not.toBeNull();
  expect(invPage.querySelector('.investigation-list-table')).toBeNull();
});

it('keeps fail-closed clearing on WS disconnect and restores reading tab/scroll only after authorized reconnect (#1162 P2-9)', async () => {
  const listeners = new Map<string, (event: Record<string, unknown>) => void>();
  const fakeClient = {
    observeInvestigation: vi.fn((id: string, cb: (event: Record<string, unknown>) => void) => {
      listeners.set(id, cb);
      return () => { listeners.delete(id); };
    }),
    refreshInvestigation: vi.fn(),
  } as any;
  const invId = '22222222-2222-4222-8222-222222222222';
  const detailPayload = {
    id: invId, sessionId: 'sess-p29', title: '敏感生产库故障', goal: '排查锁等待',
    profileId: 'ops', version: 2, lifecycle: 'open', problemStatus: 'unconfirmed',
    activeRequestId: null, resources: [{ type: 'instance', id: 7, role: 'primary' }],
    owner: { kind: 'user', id: 1 }, canOperate: true, derivedRunState: 'completed',
    createdAt: '2026-12-16T00:00:00.000Z', updatedAt: '2026-12-16T00:10:00.000Z',
  };
  const scrollToSpy = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  await vi.mocked(authFetch).withImplementation(async (url) => {
    const s = String(url);
    if (s === `/api/investigations/${invId}`) return { ok: true, status: 200, json: async () => detailPayload } as Response;
    if (s === `/api/investigations/${invId}/facts`) return { ok: true, status: 200, json: async () => ({ documents: [], nextBefore: null }) } as Response;
    if (s === `/api/investigations/${invId}/results`) return { ok: true, status: 200, json: async () => ({ items: [], nextBefore: null }) } as Response;
    return { ok: true, status: 200, json: async () => ({ items: [], authorizedCounts: { total: 0 }, nextCursor: null }) } as Response;
  }, async () => {
    history.replaceState({}, '', `/workbench?investigation=${invId}`);
    const page = new WorkbenchPage();
    page.permissions = new Set(['chat:view']);
    page.client = fakeClient;
    document.body.append(page);
    await page.updateComplete;
    const invPage = page.querySelector('investigations-page') as any;
    await vi.waitFor(() => expect(invPage.textContent).toContain('敏感生产库故障'));
    // Switch to Tab 4 (执行过程)
    const processTab = [...invPage.querySelectorAll('[role="tab"]')].find((t: Element) => t.textContent?.includes('执行过程')) as HTMLButtonElement;
    processTab.click();
    await invPage.updateComplete;
    expect(invPage.detailTab).toBe('process');

    // Simulate transient WS disconnect -> sensitive content MUST vanish immediately (fail-closed)
    listeners.get(invId)!({ type: 'investigation.disconnected', revoked: false });
    await invPage.updateComplete;
    expect(invPage.controller.detail).toBeNull();
    expect(invPage.textContent).not.toContain('敏感生产库故障');
    expect(invPage.textContent).toContain('连接中断，内容已隐藏');

    // Simulate authorized reconnect snapshot -> content returns and reading tab ('process') is restored
    listeners.get(invId)!({
      type: 'investigation.snapshot', investigationId: invId, watermark: 1,
      documents: [], metadata: { version: 2, lifecycle: 'open', problemStatus: 'unconfirmed' },
      runs: [], projection: { runs: {}, documents: [] }, evidenceIds: [], truncated: false, nextBefore: null,
    });
    await vi.waitFor(() => expect(invPage.textContent).toContain('敏感生产库故障'));
    expect(invPage.detailTab).toBe('process');
    await vi.waitFor(() => expect(scrollToSpy).toHaveBeenCalled());

    // Simulate revoked disconnect -> bookmark discarded and never restored
    listeners.get(invId)!({ type: 'investigation.disconnected', revoked: true });
    await invPage.updateComplete;
    expect(invPage.controller.forbidden).toBe(true);
    expect(invPage.reconnectBookmark).toBeNull();
  });
  scrollToSpy.mockRestore();
});
