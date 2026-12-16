import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { authFetch } from '../../../api/index.ts';
import { approvalPlanBinding, type OperationsActions } from './operations-actions.ts';
vi.mock('../../../api/index.ts',()=>({authFetch:vi.fn()}));
const api=vi.mocked(authFetch);
const hash='a'.repeat(64);
const plan=()=>({id:'p',version:3,contentHash:hash,state:'pending_approval',content:{
  investigationId:'i',resultVersion:2,target:{type:'server',id:501},parameters:{unit:'slide-action-demo.service'},
  author:{kind:'user',id:11},requester:{kind:'user',id:11},validUntil:new Date(Date.now()+600000).toISOString(),
  risk:'medium',impact:'Synthetic',preconditions:[],verifier:{beforeSeconds:120,readinessSeconds:60,observationSeconds:300,intervalSeconds:10,maxExtraRestarts:0},
  rollback:{capability:'none',description:'不可恢复原进程状态'},evidence:[],relations:[],baselines:[],tool:{name:'restart_demo_service'},
}});
const row=(version=3)=>({id:72,status:'pending',kind:'agent',tool_name:'operations_action_plan',args_redacted:{kind:'operations-action-plan-v1',planId:'p',version,contentHash:hash}});
const json=(v:unknown,status=200)=>({ok:status<400,status,json:async()=>v}) as Response;
let view:OperationsActions;
async function flush(){await new Promise(r=>setTimeout(r,0));await view?.updateComplete;}
async function mount(){
  history.replaceState({},'','/operations-actions?plan=p');
  view=document.createElement('operations-actions') as OperationsActions;
  view.permissions=new Set(['approval:view','operations:actions:view','operations:actions:approve']);
  document.body.append(view);await flush();return view.shadowRoot!;
}
beforeEach(()=>{api.mockReset();localStorage.setItem('user',JSON.stringify({id:22}));});
afterEach(()=>{view?.remove();localStorage.clear();history.replaceState({},'','/');});
it('discovers a matching approval even when its feed arrives after the plan',async()=>{
  let release!:(v:Response)=>void;
  api.mockImplementation(url=>String(url).includes('/unified')?new Promise(r=>release=r):Promise.resolve(json({plan:plan()})));
  const root=await mount();release(json({items:[row(2),row()]}));await flush();
  expect((root.querySelector('[aria-label="审批记录号"]') as HTMLInputElement).value).toBe('72');
  const note=root.querySelector('[aria-label="审批备注"]') as HTMLTextAreaElement;note.value='独立核对';note.dispatchEvent(new Event('input'));await flush();
  [...root.querySelectorAll('button')].find(b=>b.textContent==='批准当前版本')!.click();await flush();
  api.mockResolvedValue(json({},503));
  [...root.querySelectorAll('button')].find(b=>b.textContent==='确认批准当前版本')!.click();await flush();
  const review=api.mock.calls.find(([url])=>String(url).endsWith('/review'))!;
  expect(JSON.parse(review[1]!.body as string)).toEqual({expectedVersion:3,approvalId:'72',action:'approve',note:'独立核对'});
  expect(root.textContent).toContain('操作接受结果未知');expect(root.textContent).not.toContain('Synthetic');
  expect(api.mock.calls.filter(([url])=>String(url).endsWith('/review'))).toHaveLength(1);
});
it('does not bind a prior version and author cannot approve even with a matching record',async()=>{
  localStorage.setItem('user',JSON.stringify({id:11}));
  api.mockImplementation(url=>Promise.resolve(json(String(url).includes('/unified')?{items:[row(2)]}:{plan:plan()})));
  const root=await mount();expect((root.querySelector('[aria-label="审批记录号"]') as HTMLInputElement).value).toBe('');
  expect([...root.querySelectorAll('button')].find(b=>b.textContent==='批准当前版本')!.disabled).toBe(true);
  window.dispatchEvent(new Event('slide-session-expired'));await flush();
  expect(root.textContent).not.toContain('Synthetic');expect(root.textContent).not.toContain('计划 p ·');
});
it('only recognizes the formal action-plan approval payload',()=>{
  expect(approvalPlanBinding({...row(),tool_name:'arbitrary_tool'})).toBeNull();
  expect(approvalPlanBinding({...row(),args_redacted:{kind:'other',planId:'p',version:3,contentHash:hash}})).toBeNull();
  expect(approvalPlanBinding(row())).toMatchObject({planId:'p',version:3,approvalId:'72',contentHash:hash});
});

it('frames actions as read-only historical records without rendering retired demo draft creation',async()=>{
  history.replaceState({},'','/operations-actions?sourceInvestigation=source-one&resultVersion=4&targetId=501');
  api.mockImplementation(url=>Promise.resolve(json(String(url).includes('/api/investigations/')?{id:'source-one',title:'来源调查',resources:[{type:'server',id:501}],latestResult:{id:'result',version:4,result:{summary:'夹具结果'}}}:String(url).includes('/plans?')?{items:[],authorizedCounts:{total:0},nextCursor:null}:{plan:plan()})));
  view=document.createElement('operations-actions') as OperationsActions;
  view.permissions=new Set(['operations:actions:view','operations:actions:propose','chat:view','instance:query']);
  document.body.append(view);await flush();
  const root=view.shadowRoot!;
  expect(root.textContent).toContain('历史行动记录（只读核验）');
  expect(root.textContent).toContain('restart_demo_service');
  expect(root.querySelector('a[href="/workbench?investigation=source-one"]')).not.toBeNull();
  expect(root.querySelector('a[href="/sql-console"]')).not.toBeNull();
  expect(root.querySelector('[aria-label="草案目标服务器"]')).toBeNull();
  expect(root.querySelector('[aria-label="草案预计影响"]')).toBeNull();
  expect([...root.querySelectorAll('button')].some(b=>b.textContent?.includes('创建可信来源草案'))).toBe(false);
  expect(api.mock.calls.some(([url])=>String(url).endsWith('/actions/drafts'))).toBe(false);
});
it('clears source investigation filter context after live authority withdrawal',async()=>{
 history.replaceState({},'','/operations-actions?sourceInvestigation=source-one&resultVersion=4&targetId=501');
 api.mockImplementation(url=>Promise.resolve(json(String(url).includes('/api/investigations/')?{id:'source-one',title:'来源调查',resources:[{type:'server',id:501}],latestResult:{id:'r5',version:5,result:{summary:'新结果'}}}:{items:[],authorizedCounts:{total:0}})));
 view=document.createElement('operations-actions') as OperationsActions;view.permissions=new Set(['operations:actions:view','operations:actions:propose','chat:view']);document.body.append(view);await flush();
 const root=view.shadowRoot!;
 expect(root.textContent).toContain('来源调查：来源调查');
 expect(api.mock.calls.some(([url])=>String(url).endsWith('/actions/drafts'))).toBe(false);
 window.dispatchEvent(new Event('slide-session-expired'));await flush();
 expect(root.textContent).not.toContain('来源调查：来源调查');
});
it('permits explicit independent approval with an optional note and server-bound approval ID',async()=>{
 api.mockImplementation(url=>Promise.resolve(json(String(url).includes('/unified')?{items:[row()]}:{plan:plan()})));
 const root=await mount();
 const approve=[...root.querySelectorAll('button')].find(b=>b.textContent==='批准当前版本')!;
 expect(approve.disabled).toBe(false);approve.click();await flush();
 api.mockResolvedValue(json({},503));[...root.querySelectorAll('button')].find(b=>b.textContent==='确认批准当前版本')!.click();await flush();
 const call=api.mock.calls.find(([url])=>String(url).endsWith('/review'))!;
 expect(JSON.parse(call[1]!.body as string)).toEqual({expectedVersion:3,approvalId:'72',action:'approve',note:''});
});
it('stale reminder plan bindings expose current-record confirmation and never render approval controls',async()=>{
 history.replaceState({},'','/operations-actions?plan=p&attentionPlanVersion=2&attentionPlanHash=old&returnTo=/investigations');
 api.mockImplementation(url=>Promise.resolve(json(String(url).includes('/unified')?{items:[row()]}:{plan:plan()})));
 view=document.createElement('operations-actions') as OperationsActions;view.permissions=new Set(['operations:actions:view','operations:actions:approve']);document.body.append(view);await flush();
 const root=view.shadowRoot!;expect(root.textContent).toContain('提醒引用的计划版本已变化');expect([...root.querySelectorAll('button')].some(b=>b.textContent==='批准当前版本')).toBe(false);
 expect(root.querySelector('a[href="/workbench?workspaceTab=actions&plan=p"]')).not.toBeNull();expect(api.mock.calls.every(([,init])=>!init?.method)).toBe(true);
});
it.each(['//evil.invalid','/workbench?investigation=restricted'])('explains an invalid or unauthorized return target %s and offers the authorized list',async returnTo=>{
  api.mockImplementation(url=>Promise.resolve(json(String(url).includes('/unified') || String(url).includes('/plans?') ? {items:[]} : {plan:plan()})));
  await mount();
  history.replaceState({},'',`/workbench?workspaceTab=actions&plan=p&returnTo=${encodeURIComponent(returnTo)}`);
  view.requestUpdate();await flush();
  expect(view.shadowRoot!.textContent).toContain('来源位置无效或当前无权访问');
  expect(view.shadowRoot!.querySelector('a[href="/workbench?workspaceTab=actions"]')).not.toBeNull();
  expect(view.shadowRoot!.querySelector('a[href="//evil.invalid"]')).toBeNull();
});

it('MAX-683: action-only detail presents missing conclusions and separate outcomes without reading investigations',async()=>{
  api.mockImplementation(url=>Promise.resolve(json(String(url).includes('/unified')?{items:[row()]}:{plan:plan()})));
  const root=await mount();
  expect(root.querySelector('.plan-title')?.textContent).toContain('历史演练动作（已停用）');
  expect(root.querySelector('.plan-title')?.textContent).toContain('服务器 #501');
  expect(root.textContent).toContain('未提供绑定结果的结论摘要');
  expect(root.textContent).toContain('具体调查建议未提供');
  expect(root.querySelector('[aria-label="行动结果状态"]')?.textContent).toContain('业务恢复');
  expect(root.querySelector('[aria-label="行动结果状态"]')?.textContent).toContain('当前版本尚未执行（未产生恢复验证）');
  expect(api.mock.calls.some(([url])=>String(url).includes('/api/investigations'))).toBe(false);
  expect(root.querySelector('a[href*="investigation="]')).toBeNull();
  const conditions=root.getElementById('plan-conditions')!; conditions.scrollIntoView=vi.fn();
  [...root.querySelectorAll('button')].find(b=>b.textContent==='审阅行动条件')!.click();
  expect(root.activeElement).toBe(conditions);
});

it('shows the submitted impact, approval role and current-version verification in the action list', async () => {
  history.replaceState({}, '', '/workbench?workspaceTab=actions');
  const approval = { ...plan(), targetName: '演练服务器' };
  const verified = { ...plan(), id: 'verified', state: 'approved', verificationState: 'inconclusive',
    executions: [{ id: 'prior', planVersion: 2, state: 'outcome_unknown' }, { id: 'current', planVersion: 3, state: 'succeeded' }] };
  const historyOnly = { ...plan(), id: 'historical', state: 'approved', verificationState: 'failed',
    executions: [{ id: 'prior', planVersion: 2, state: 'failed' }] };
  const items = [approval, verified, historyOnly];
  api.mockResolvedValue(json({ items, authorizedCounts: { total: items.length }, nextCursor: null }));
  view = document.createElement('operations-actions') as OperationsActions;
  view.permissions = new Set(['operations:actions:view']);
  document.body.append(view);
  await flush();
  const root = view.shadowRoot!;
  const row = (id: string) => root.querySelector(`[data-plan="${id}"]`)!.closest('tr')!;
  expect(row('p').cells[0].textContent).toContain('历史演练动作（已停用）');
  expect(row('p').cells[0].textContent).toContain('演练服务器');
  expect(row('p').cells[1].textContent).toContain('独立审批人');
  expect(row('p').cells[1].textContent).toContain('提交者 用户 #11');
  expect(row('p').cells[3].textContent).toContain('Synthetic');
  expect(row('p').cells[4].textContent).toContain('查看审批条件');
  expect(row('verified').cells[2].textContent).toContain('执行成功');
  expect(row('verified').cells[2].textContent).toContain('证据不足，无法确认恢复');
  expect(row('verified').cells[3].textContent).toContain('恢复观察 300 秒');
  expect(row('historical').cells[2].textContent).toContain('当前版本暂无执行记录');
  expect(row('historical').cells[2].textContent).not.toContain('验证未通过');
  expect(root.querySelector('a[href*="investigation="]')).toBeNull();
  expect(api.mock.calls.map(([url]) => String(url))).toEqual(['/api/operations/actions/plans?limit=20']);
});

it('restores the action state filter after returning from the plan', async () => {
  const fixture = plan();
  api.mockImplementation(url => Promise.resolve(json(String(url).includes('/plans?')
    ? { items: [fixture], authorizedCounts: { total: 1 }, nextCursor: null }
    : { plan: fixture })));
  history.replaceState({}, '', '/workbench?workspaceTab=actions&actionState=pending_approval');
  view = document.createElement('operations-actions') as OperationsActions;
  view.permissions = new Set(['operations:actions:view']);
  document.body.append(view);
  await flush();
  const root = view.shadowRoot!;
  root.querySelector<HTMLButtonElement>('[data-plan="p"]')!.click();
  await flush();
  expect(root.querySelector('.plan-title')).not.toBeNull();

  history.back();
  await vi.waitFor(() => expect(root.querySelector<HTMLSelectElement>('[aria-label="计划状态筛选"]')?.value).toBe('pending_approval'));
  expect(new URL(location.href).searchParams.get('actionState')).toBe('pending_approval');
  expect(api.mock.calls.filter(([url]) => String(url).includes('state=pending_approval'))).toHaveLength(2);
});

it.each([
  ['passed', '已通过恢复观测（人工确认见来源调查）'],
  ['failed', '验证未通过'],
  ['inconclusive', '证据不足，无法确认恢复'],
  ['observing', '恢复观察中'],
])('reflects actual verificationState %s in the business recovery strip instead of hardcoded 未知', async (verificationState, expectedText) => {
  const verifiedPlan = {
    ...plan(),
    state: 'approved',
    verificationState,
    executions: [{ id: 'exec-1', planVersion: 3, state: 'succeeded', startedAt: '2026-06-01T00:00:00Z' }],
  };
  api.mockImplementation(url => Promise.resolve(json(String(url).includes('/unified') ? { items: [] } : { plan: verifiedPlan })));
  const root = await mount();
  const strip = root.querySelector('[aria-label="行动结果状态"]')?.textContent ?? '';
  expect(strip).toContain('业务恢复');
  expect(strip).toContain(expectedText);
  expect(strip).not.toContain('未知');
});

it('merges executions and verificationState from /actions/plans?planId and selects newest DESC execution', async () => {
  const bareDetail = { ...plan(), state: 'approved' };
  const listEnriched = {
    ...bareDetail,
    verificationState: null,
    // Backend returns executions ORDER BY created_at DESC (index 0 is newest).
    executions: [
      { id: 'exec-newest', planVersion: 3, state: 'outcome_unknown', startedAt: '2026-06-02T00:00:00Z' },
      { id: 'exec-older', planVersion: 3, state: 'succeeded', startedAt: '2026-06-01T00:00:00Z' },
    ],
  };
  api.mockImplementation((url) => {
    const u = String(url);
    if (u.includes('/unified')) return Promise.resolve(json({ items: [] }));
    if (u.includes('/actions/plans?planId=p')) return Promise.resolve(json({ items: [listEnriched], authorizedCounts: { total: 1 }, nextCursor: null }));
    return Promise.resolve(json({ plan: bareDetail }));
  });
  const root = await mount();
  await vi.waitFor(() => {
    const strip = root.querySelector('[aria-label="行动结果状态"]')?.textContent ?? '';
    expect(strip).toContain('原执行结果未知，请先核对原回执');
  });
  const strip = root.querySelector('[aria-label="行动结果状态"]')?.textContent ?? '';
  expect(strip).not.toContain('当前版本尚未执行');
  expect(strip).toContain('执行结果未知');
});

it('merges execution list verificationState when opened via focusedExecution context', async () => {
  history.replaceState({}, '', '/operations-actions?plan=p&attentionExecution=exec-1');
  const bareContextPlan = { ...plan(), state: 'approved' };
  const listEnriched = {
    ...bareContextPlan,
    verificationState: 'failed',
    executions: [{ id: 'exec-1', planVersion: 3, state: 'succeeded', startedAt: '2026-06-02T00:00:00Z' }],
  };
  api.mockImplementation((url) => {
    const u = String(url);
    if (u.includes('/actions/execution-context/exec-1')) return Promise.resolve(json({ plan: bareContextPlan }));
    if (u.includes('/actions/plans?planId=p')) return Promise.resolve(json({ items: [listEnriched], authorizedCounts: { total: 1 }, nextCursor: null }));
    return Promise.resolve(json({ items: [] }));
  });
  view = document.createElement('operations-actions') as OperationsActions;
  view.permissions = new Set(['operations:actions:view']);
  document.body.append(view);
  await flush();
  const root = view.shadowRoot!;
  await vi.waitFor(() => {
    const strip = root.querySelector('[aria-label="行动结果状态"]')?.textContent ?? '';
    expect(strip).toContain('验证未通过，未确认恢复');
  });
  expect(root.querySelector('[aria-label="行动结果状态"]')?.textContent).not.toContain('当前版本尚未执行');
});
