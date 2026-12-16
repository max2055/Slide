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
 const list=[...page.querySelectorAll<HTMLButtonElement>('nav button')].find(b=>b.textContent==='调查列表')!;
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
    const list = page.querySelector('investigations-page')!;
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
    expect(page.querySelector('h1')?.textContent).toContain('运维工作台');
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
    const list = page.querySelector('investigations-page')!;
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
