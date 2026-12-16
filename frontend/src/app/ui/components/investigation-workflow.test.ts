import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {InvestigationWorkflowView,type WorkflowPage} from './investigation-workflow.ts';
import {investigationApi,InvestigationApiError} from '../controllers/investigation-api.ts';
vi.mock('../controllers/investigation-api.ts',async original=>({...await original<object>(),investigationApi:vi.fn()}));
const api=vi.mocked(investigationApi);
const page=():WorkflowPage=>({investigationId:'one',version:2,scopeVersion:'scope',resources:[{type:'instance',id:1,role:'primary'}],suggestions:[{relationId:'10',version:1,hash:'a'.repeat(64),resource:{type:'server',id:2},origin:'manual',state:'suggested',relationType:'runs_on',observedAt:'2026-11-01T00:00:00.000Z',validUntil:null}],partial:false,receipts:[],nextBefore:null});
let view:InvestigationWorkflowView;
const flush=async()=>{await new Promise(r=>setTimeout(r,0));await view.updateComplete;};
const check=(name:string)=>(view.shadowRoot!.querySelector(`[aria-label="${name}"]`) as HTMLInputElement).click();
const button=(name:string)=>[...view.shadowRoot!.querySelectorAll('button')].find(b=>b.textContent===name)!;
async function mount(){view=new InvestigationWorkflowView();view.investigationId='one';view.version=2;view.eventIds=[8];document.body.append(view);await flush();}
beforeEach(()=>{api.mockReset();api.mockResolvedValue(page());localStorage.setItem('user','{"id":1}');sessionStorage.clear();});
afterEach(()=>{view?.remove();localStorage.clear();sessionStorage.clear();});
it('requires an explicit sourced selection and confirmation; same-value parent renders keep one accepted command',async()=>{
 await mount();expect(api.mock.calls.every(c=>!c[1]?.method)).toBe(true);
 expect(button('保存确认的范围').disabled).toBe(true);check('纳入关联对象 server:2');await flush();check('确认关联范围变化');await flush();
 let resolve!:(v:any)=>void;api.mockImplementation((_,init)=>init?.method==='POST'?new Promise(r=>resolve=r):Promise.resolve(page()));
 const accepted=vi.fn();view.addEventListener('investigation-workflow-saved',accepted);button('保存确认的范围').click();await flush();view.version=3;view.eventIds=[8];await flush();
 resolve({id:'receipt',version:3});await flush();await flush();
 const posts=api.mock.calls.filter(c=>c[1]?.method==='POST');expect(posts).toHaveLength(1);
 expect(JSON.parse(posts[0][1]!.body as string)).toEqual({expectedVersion:2,confirmed:true,add:[{relationId:'10',version:1,hash:'a'.repeat(64)}],remove:[]});expect(accepted).toHaveBeenCalledTimes(1);
});
it('unknown acceptance survives refresh and reconciles the original body/key despite a newer displayed version',async()=>{
 await mount();check('纳入关联对象 server:2');await flush();check('确认关联范围变化');await flush();
 api.mockRejectedValueOnce(new InvestigationApiError(503,'INVESTIGATION_QUEUE_UNAVAILABLE'));button('保存确认的范围').click();await flush();
 const first=api.mock.calls.find(c=>c[1]?.method==='POST')!;expect(button('核对原范围提交').disabled).toBe(false);
 view.remove();await mount();view.version=4;await flush();api.mockResolvedValue(page());button('核对原范围提交').click();await flush();
 const posts=api.mock.calls.filter(c=>c[1]?.method==='POST');expect(posts).toHaveLength(2);expect(posts[1]).toEqual(first);
});
it('withdrawal erases source, unknown command and late responses',async()=>{
 await mount();check('纳入关联对象 server:2');await flush();check('确认关联范围变化');await flush();
 let resolve!:(v:any)=>void;api.mockImplementationOnce(()=>new Promise(r=>resolve=r));button('保存确认的范围').click();await flush();
 window.dispatchEvent(new Event('slide-session-expired'));resolve({id:'late'});await flush();
 expect(view.shadowRoot!.textContent).not.toContain('纳入下一调查范围');expect(sessionStorage.length).toBe(0);expect(button('刷新范围与复测记录').disabled).toBe(false);
 api.mockResolvedValue(page());button('刷新范围与复测记录').click();await flush();expect(view.shadowRoot!.textContent).toContain('纳入下一调查范围');expect(button('保存确认的范围').disabled).toBe(true);
});
it('a changed relation version requires reviewing the new source instead of silently rebinding confirmation',async()=>{
 await mount();check('纳入关联对象 server:2');await flush();check('确认关联范围变化');await flush();
 api.mockResolvedValue({...page(),suggestions:[{...page().suggestions[0],version:2,hash:'b'.repeat(64)}]});button('刷新范围与复测记录').click();await flush();
 expect(button('保存确认的范围').disabled).toBe(true);expect((view.shadowRoot!.querySelector('[aria-label="纳入关联对象 server:2"]') as HTMLInputElement).checked).toBe(false);
});
it('wires optional authorized SQL disposal and operator criterion on instance retest while keeping observation-only mode (Round-5 P1 #4)', async () => {
 const candidate = {
  operationId: 'op-sql-disposal-1',
  approvalRequestId: 88,
  instanceId: 1,
  targetDatabase: 'review_a',
  expectedTargetDatabase: 'review_a',
  targetMatches: true,
  authorizationSource: 'policy_low_risk',
  riskLevel: 'low',
  completedAt: '2026-12-14T00:10:00.250Z',
  actorId: '1',
 };
 const receiptWithDisposal = {
  id: 'rcpt-1',
  kind: 'retest',
  version: 3,
  scopeVersion: 'scope',
  conclusion: 'recovered',
  from: '2026-12-14T00:11:00.000Z',
  to: '2026-12-14T00:12:00.000Z',
  createdAt: '2026-12-14T00:12:05.000Z',
  observations: [{ time: 1, value: 12 }, { time: 2, value: 11 }],
  disposalOperationId: candidate.operationId,
  recoveryCriterion: { operator: 'lte', threshold: 100, source: 'operator_confirmed', confirmedBy: 1 },
  evidenceId: 'ev-123',
  verificationLayers: {
   disposalLinkage: { kind: 'sql_operation', status: 'linked' },
   metricObservation: { status: 'satisfied', sampleCount: 2 },
   businessVerification: { kind: 'sql_operation', status: 'unverified' },
  },
 };
 api.mockResolvedValue({ ...page(), disposalCandidates: [candidate], receipts: [] });
 await mount();

 // Select disposal operation -> criterion inputs unlock and basis card renders
 const selectDisposal = view.shadowRoot!.querySelector('[aria-label="选择已授权 SQL 处置操作"]') as HTMLSelectElement;
 selectDisposal.value = candidate.operationId;
 selectDisposal.dispatchEvent(new Event('change'));
 await flush();
 expect(view.shadowRoot!.textContent).toContain('审批单 #88');
 expect(view.shadowRoot!.textContent).toContain('review_a');

 // Without operator criterion, submit remains disabled even if checkbox is ticked
 check('确认处置后复测窗口与判据'); await flush();
 expect(button('按处置与判据复测').disabled).toBe(true);

 // Provide operator criterion -> submit enables and posts disposalOperationId + recoveryCriterion
 const opSelect = view.shadowRoot!.querySelector('[aria-label="恢复判据比较符"]') as HTMLSelectElement;
 opSelect.value = 'lte';
 opSelect.dispatchEvent(new Event('change'));
 const thresholdInput = view.shadowRoot!.querySelector('[aria-label="恢复判据阈值"]') as HTMLInputElement;
 thresholdInput.value = '100';
 thresholdInput.dispatchEvent(new Event('input'));
 await flush();
 check('确认处置后复测窗口与判据'); await flush();
 expect(button('按处置与判据复测').disabled).toBe(false);

 api.mockImplementation(async (_path, init) => {
  if (init?.method === 'POST') return receiptWithDisposal;
  return { ...page(), version: 3, disposalCandidates: [candidate], receipts: [receiptWithDisposal] };
 });
 button('按处置与判据复测').click();
 await flush();
 await flush();

 const posts = api.mock.calls.filter(c => c[1]?.method === 'POST');
 expect(posts).toHaveLength(1);
 expect(posts[0][0]).toBe('/one/retest');
 expect(JSON.parse(String(posts[0][1]?.body))).toMatchObject({
  expectedVersion: 2,
  eventId: 8,
  confirmed: true,
  disposalOperationId: candidate.operationId,
  recoveryCriterion: { operator: 'lte', threshold: 100 },
 });
 // Receipt displays disposal ref, criterion provenance, separate linkage vs business verification, and evidenceId
 expect(view.shadowRoot!.textContent).toContain(candidate.operationId);
 expect(view.shadowRoot!.textContent).toContain('<= 100');
 expect(view.shadowRoot!.textContent).toContain('已核对处置');
 expect(view.shadowRoot!.textContent).toContain('待独立业务复核');
 expect(view.shadowRoot!.textContent).toContain('ev-123');
});

it('emits investigation-retest-confirm-close with exact evidenceId and window from a recovered retest receipt', async () => {
  const recoveredReceipt = {
    id: 'rcpt-rec-1',
    kind: 'retest' as const,
    version: 3,
    scopeVersion: 'scope',
    conclusion: 'recovered' as const,
    from: '2026-12-15T01:00:00.000Z',
    to: '2026-12-15T01:05:00.000Z',
    createdAt: '2026-12-15T01:05:10.000Z',
    observations: [{ time: 1, value: 8 }],
    disposalOperationId: 'op-sql-9',
    evidenceId: 'ev-rec-999',
  };
  api.mockResolvedValue({ ...page(), version: 3, receipts: [recoveredReceipt] });
  await mount();
  const captured = vi.fn();
  view.addEventListener('investigation-retest-confirm-close', captured);

  const cta = button('基于本次复测确认恢复并关闭');
  expect(cta).toBeTruthy();
  cta.click();
  expect(captured).toHaveBeenCalledTimes(1);
  expect((captured.mock.calls[0][0] as CustomEvent).detail).toEqual({
    receiptId: 'rcpt-rec-1',
    evidenceId: 'ev-rec-999',
    from: '2026-12-15T01:00:00.000Z',
    to: '2026-12-15T01:05:00.000Z',
    disposalOperationId: 'op-sql-9',
  });
});

it('hides both recovery banner and per-receipt confirm-close button when a newer retest is not_improved', async () => {
  const newerNotImproved = {
    id: 'rcpt-new-fail',
    kind: 'retest' as const,
    version: 4,
    scopeVersion: 'scope',
    conclusion: 'not_improved' as const,
    from: '2026-12-15T02:00:00.000Z',
    to: '2026-12-15T02:05:00.000Z',
    createdAt: '2026-12-15T02:05:10.000Z',
    observations: [{ time: 1, value: 95 }],
  };
  const olderRecovered = {
    id: 'rcpt-old-rec',
    kind: 'retest' as const,
    version: 3,
    scopeVersion: 'scope',
    conclusion: 'recovered' as const,
    from: '2026-12-15T01:00:00.000Z',
    to: '2026-12-15T01:05:00.000Z',
    createdAt: '2026-12-15T01:05:10.000Z',
    observations: [{ time: 1, value: 8 }],
    disposalOperationId: 'op-sql-9',
    evidenceId: 'ev-old-999',
  };
  api.mockResolvedValue({ ...page(), version: 4, receipts: [newerNotImproved, olderRecovered] });
  await mount();
  expect(view.shadowRoot!.textContent).not.toContain('最新复测回执已观测到恢复');
  expect(button('基于本次复测确认恢复并关闭')).toBeUndefined();
});

it('hides recovery confirm-close banner and button when recovered receipt scopeVersion is stale', async () => {
  const staleScopeRecovered = {
    id: 'rcpt-stale-scope',
    kind: 'retest' as const,
    version: 3,
    scopeVersion: 'scope-old',
    conclusion: 'recovered' as const,
    from: '2026-12-15T01:00:00.000Z',
    to: '2026-12-15T01:05:00.000Z',
    createdAt: '2026-12-15T01:05:10.000Z',
    observations: [{ time: 1, value: 8 }],
    disposalOperationId: 'op-sql-9',
    evidenceId: 'ev-stale-scope',
  };
  api.mockResolvedValue({ ...page(), version: 4, scopeVersion: 'scope-current', receipts: [staleScopeRecovered] });
  await mount();
  expect(view.shadowRoot!.textContent).not.toContain('最新复测回执已观测到恢复');
  expect(button('基于本次复测确认恢复并关闭')).toBeUndefined();
});
