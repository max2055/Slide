import { afterEach, it, expect, vi } from 'vitest';
import { InvestigationFeedback } from './investigation-feedback.ts';
import { investigationApi, InvestigationApiError } from '../controllers/investigation-api.ts';
vi.mock('../controllers/investigation-api.ts', async original => ({ ...await original<object>(), investigationApi: vi.fn() }));
afterEach(() => { document.body.replaceChildren(); vi.mocked(investigationApi).mockReset(); });
const record = { id: 'audit', version: 3, investigationId: 'one', actorId: 101, createdAt: '2026-01-01T00:00:00.000Z',
  command: { resultId: 'result-one', resultVersion: 1, expectedVersion: 2, kind: 'rating', rating: 'incorrect', note: '<script>unsafe()</script>' }, staleResult: false, references: [] };
async function form() {
  vi.mocked(investigationApi).mockResolvedValueOnce({ items: [], nextBefore: null });
  const view = new InvestigationFeedback();
  view.investigationId = 'one'; view.resultId = 'result-one'; view.resultVersion = 1; view.investigationVersion = 2;
  document.body.append(view); await view.updateComplete; await Promise.resolve(); await view.updateComplete;
  const input = view.querySelector('textarea')!; input.value = 'sensitive draft'; input.dispatchEvent(new Event('input')); await view.updateComplete;
  return view;
}
it.each(['slide-session-expired', 'slide-permissions-loaded'])('%s clears feedback/history/pending and ignores late responses', async event => {
  const view = await form(); let release!: (value: unknown) => void;
  vi.mocked(investigationApi).mockImplementationOnce(() => new Promise(resolve => release = resolve));
  const saved = vi.fn(); view.addEventListener('investigation-feedback-saved', saved);
  const pending = (view as any).submit();
  window.dispatchEvent(new CustomEvent(event)); release(record); await pending; await view.updateComplete;
  expect(saved).not.toHaveBeenCalled(); expect(view.textContent).not.toContain('sensitive draft');
  expect(view.querySelector('textarea')).toBeNull(); expect(view.textContent).toContain('重新核验');
});
it('result version changes erase prior sensitive drafts and ignore in-flight writes', async () => {
  const view = await form(); let release!: (value: unknown) => void;
  vi.mocked(investigationApi).mockImplementationOnce(() => new Promise(resolve => release = resolve));
  vi.mocked(investigationApi).mockResolvedValueOnce({ items: [], nextBefore: null });
  const pending = (view as any).submit(); view.resultId = 'result-two'; view.resultVersion = 2; await view.updateComplete;
  release(record); await pending; await view.updateComplete;
  expect(view.querySelector('textarea')!.value).toBe(''); expect(view.textContent).not.toContain('unsafe');
});
it('explicit version conflict preserves draft and uses refreshed investigation version on correction', async () => {
  const view = await form();
  vi.mocked(investigationApi).mockRejectedValueOnce(new InvestigationApiError(409, 'VERSION_CONFLICT'));
  await (view as any).submit(); await view.updateComplete;
  expect(view.querySelector('textarea')!.value).toBe('sensitive draft'); expect(view.querySelector('[role=alert]')!.textContent).toContain('调查已更新');
  view.investigationVersion = 4;
  vi.mocked(investigationApi).mockResolvedValueOnce(record); await (view as any).submit();
  expect(JSON.parse(vi.mocked(investigationApi).mock.calls.at(-1)![1]!.body as string).expectedVersion).toBe(4);
});
it('unknown acceptance freezes controls and retries identical body/key', async () => {
  const view = await form();
  vi.mocked(investigationApi).mockRejectedValueOnce(new InvestigationApiError(503, 'INVESTIGATION_QUEUE_UNAVAILABLE'));
  vi.mocked(investigationApi).mockResolvedValueOnce(record);
  await (view as any).submit(); await view.updateComplete;
  expect(view.querySelector('textarea')!.disabled).toBe(true); expect(view.textContent).toContain('核对原提交');
  await (view as any).submit(); await view.updateComplete;
  const calls = vi.mocked(investigationApi).mock.calls.slice(-2); expect(calls[0]).toEqual(calls[1]);
  expect(view.querySelector('.feedback-history script')).toBeNull(); expect(view.textContent).toContain('<script>');
});
it.each([401,404])('authority HTTP %s erases form and history', async status => {
  const view = await form(); vi.mocked(investigationApi).mockRejectedValueOnce(new InvestigationApiError(status, 'INVESTIGATION_NOT_FOUND'));
  await (view as any).submit(); await view.updateComplete; expect(view.querySelector('textarea')).toBeNull();
});
it('operator-only rejection retains readable draft; read-only UI cannot submit', async () => {
  const view = await form(); vi.mocked(investigationApi).mockRejectedValueOnce(new InvestigationApiError(403, 'INVESTIGATION_OPERATION_FORBIDDEN'));
  await (view as any).submit(); await view.updateComplete; expect(view.querySelector('textarea')!.value).toBe('sensitive draft');
  view.readonly = true; await view.updateComplete;
  const before = vi.mocked(investigationApi).mock.calls.length; await (view as any).submit();
  expect(vi.mocked(investigationApi).mock.calls.length).toBe(before); expect(view.querySelector('form')).toBeNull();
});
it('active execution disables closure and invalid proof is rejected before HTTP', async () => {
  const view = await form(); (view as any).kind = 'close'; view.activeRequest = true; await view.updateComplete;
  expect(view.querySelector<HTMLButtonElement>('[type=submit]')!.disabled).toBe(true);
  view.activeRequest = false; (view as any).problemStatus = 'resolved'; await view.updateComplete;
  const before = vi.mocked(investigationApi).mock.calls.length; await (view as any).submit(); await view.updateComplete;
  expect(vi.mocked(investigationApi).mock.calls.length).toBe(before); expect(view.querySelector('[role=alert]')!.textContent).toContain('证据 ID');
});
it('a late historical page cannot overwrite newly accepted feedback', async () => {
  const view = await form(); let release!: (value: unknown) => void;
  vi.mocked(investigationApi).mockImplementationOnce(() => new Promise(resolve => release = resolve));
  const loading = (view as any).load();
  vi.mocked(investigationApi).mockResolvedValueOnce(record);
  await (view as any).submit();
  release({ items: [], nextBefore: null }); await loading; await view.updateComplete;
  expect(view.querySelectorAll('.feedback-history li')).toHaveLength(1);
});

it('uses the actual report binding with visible local observation times and clears confirmation when report changes',async()=>{
  const view=await form();view.actionReport={id:'report',version:2,contentHash:'a'.repeat(64),state:'passed',validUntil:new Date(Date.now()+60000).toISOString(),observedFrom:'2026-01-01T00:00:00.000Z',observedUntil:'2026-01-01T00:05:00.000Z',evidence:[]};
  (view as any).kind='close';(view as any).problemStatus='resolved';await view.updateComplete;
  const check=view.querySelector<HTMLInputElement>('input[type=checkbox]')!;check.click();await view.updateComplete;
  expect(view.querySelector<HTMLInputElement>('input[aria-label="观察开始时间"]')!.value).toBeTruthy();
  expect(view.querySelector<HTMLInputElement>('input[aria-label="观察结束时间"]')!.value).toBeTruthy();
  vi.mocked(investigationApi).mockResolvedValueOnce(record);await (view as any).submit();
  const command=JSON.parse(vi.mocked(investigationApi).mock.calls.at(-1)![1]!.body as string);
  expect(command.verification).toMatchObject({actionReport:{id:'report',version:2,hash:'a'.repeat(64)},evidenceIds:[],from:'2026-01-01T00:00:00.000Z',to:'2026-01-01T00:05:00.000Z'});
  view.actionReport={...view.actionReport,version:3,contentHash:'b'.repeat(64)};await view.updateComplete;expect((view as any).useActionReport).toBe(false);
});
it('selects authorized evidence and its actual window without typing IDs, method or note',async()=>{
  const view=await form();(view as any).note='';(view as any).kind='recovery';
  view.evidence=[{id:'proof',investigationId:'one',requestId:'q',runId:'run',source:'observation',summary:'正式后续采样',resources:[],observedFrom:'2026-01-01T00:00:00.000Z',observedTo:'2026-01-01T00:05:00.000Z',collectedAt:'2026-01-01T00:05:00.000Z',contentHash:'a'.repeat(64),expiresAt:new Date(Date.now()+60000).toISOString(),status:'available'}];
  await view.updateComplete;const select=view.querySelector<HTMLSelectElement>('[aria-label="验证证据"]')!;
  select.value='proof';select.dispatchEvent(new Event('change'));await view.updateComplete;
  vi.mocked(investigationApi).mockResolvedValueOnce(record);await (view as any).submit();
  const command=JSON.parse(vi.mocked(investigationApi).mock.calls.at(-1)![1]!.body as string);
  expect(command.verification).toEqual({method:'人工核对所选观测证据',evidenceIds:['proof'],from:'2026-01-01T00:00:00.000Z',to:'2026-01-01T00:05:00.000Z'});
  expect(command.note).toContain('人工提交');
});
it('labels superseded human verification as history instead of current recovery proof',async()=>{
  const view=await form();
  vi.mocked(investigationApi).mockResolvedValueOnce({items:[{...record,staleVerification:true}],nextBefore:null});
  await (view as any).load();await view.updateComplete;
  expect(view.textContent).toContain('验证依据已被后续记录取代或失效');
});
it.each(['closed', 'archived'])('refreshes %s feedback on reopen with the same result evidence (#1122)', async lifecycle => {
  const view = await form();
  view.lifecycle = lifecycle;
  view.resultEvidenceIds = ['same-evidence'];
  const verification = { ...record, command: { ...record.command, kind: 'recovery' }, staleVerification: false };
  vi.mocked(investigationApi).mockResolvedValueOnce({ items: [verification], nextBefore: 3 });
  await (view as any).load();
  await view.updateComplete;
  expect(view.querySelector('.feedback-history')!.textContent).toContain('unsafe');
  expect(view.textContent).not.toContain('验证依据已被后续记录取代或失效');

  let releaseOldPage!: (value: unknown) => void;
  vi.mocked(investigationApi).mockImplementationOnce(() => new Promise(resolve => releaseOldPage = resolve));
  const oldPage = (view as any).load(true);
  vi.mocked(investigationApi).mockResolvedValueOnce({
    items: [{ ...verification, staleVerification: true }], nextBefore: null,
  });
  view.lifecycle = 'open';
  view.resultEvidenceIds = ['same-evidence'];
  view.investigationVersion++;
  await view.updateComplete;
  await Promise.resolve();
  await view.updateComplete;
  releaseOldPage({ items: [{ ...verification, id: 'older' }], nextBefore: null });
  await oldPage;
  await view.updateComplete;

  expect(vi.mocked(investigationApi).mock.calls.at(-1)).toEqual(['/one/feedback']);
  expect(view.querySelectorAll('.feedback-history li')).toHaveLength(1);
  expect(view.textContent).toContain('验证依据已被后续记录取代或失效');
  expect(view.querySelector('textarea')!.value).toBe('sensitive draft');
});
it('an accepted pre-reopen feedback response cannot replace the current feedback read (#1122)', async () => {
  const view = await form();
  view.lifecycle = 'closed';
  view.resultEvidenceIds = ['same-evidence'];
  await view.updateComplete;

  let releasePost!: (value: unknown) => void;
  let releaseHistory!: (value: unknown) => void;
  const post = new Promise(resolve => releasePost = resolve);
  const history = new Promise(resolve => releaseHistory = resolve);
  vi.mocked(investigationApi).mockReturnValueOnce(post).mockReturnValueOnce(history);
  const pending = (view as any).submit();
  view.lifecycle = 'open';
  view.resultEvidenceIds = ['same-evidence'];
  view.investigationVersion = 4;
  await view.updateComplete;

  releasePost(record);
  await pending;
  await view.updateComplete;
  expect(view.investigationVersion).toBe(4);
  expect(view.querySelector('textarea')!.value).toBe('');
  expect(view.querySelectorAll('.feedback-history li')).toHaveLength(0);
  expect(view.textContent).toContain('正在加载人工记录');

  releaseHistory({ items: [record, { ...record, id: 'verified', staleVerification: true,
    command: { ...record.command, kind: 'recovery' } }], nextBefore: null });
  await history;
  await view.updateComplete;
  expect(view.querySelectorAll('.feedback-history li')).toHaveLength(2);
  expect(view.textContent).toContain('验证依据已被后续记录取代或失效');
});
it('renders persisted faultVerifications provenance in feedback history safely',async()=>{
  const view=await form();
  const ver={method:'复做锁定操作',from:'2026-01-01T00:00:00.000Z',to:'2026-01-01T00:05:00.000Z',evidenceIds:['proof-a'],
    faultVerifications:[{faultEvidenceIds:['fail-text','fail-struct'],proofEvidenceIds:['proof-a'],basis:'同一 A:1 锁故障双回执'}],
    verifiedBy:101,verifiedAt:'2026-01-01T00:05:01.000Z',status:'human_confirmed' as const};
  vi.mocked(investigationApi).mockResolvedValueOnce({items:[{...record,command:{resultId:'result-one',resultVersion:1,expectedVersion:2,note:'核验 A:1',kind:'recovery',verification:{method:ver.method,from:ver.from,to:ver.to,evidenceIds:ver.evidenceIds,faultVerifications:ver.faultVerifications}},verification:ver}],nextBefore:null});
  await (view as any).load();await view.updateComplete;
  expect(view.textContent).toContain('fail-text, fail-struct');
  expect(view.textContent).toContain('proof-a');
  expect(view.textContent).toContain('同一 A:1 锁故障双回执');
});
it('builds faultVerifications linking multiple original failures to a recovery proof with basis from the workbench form', async () => {
  const view = await form();
  const future = new Date(Date.now() + 3600_000).toISOString();
  view.evidence = [
    { id: 'e-text', investigationId: 'one', requestId: 'q', runId: 'run', source: 'tool:1', summary: '原生驱动锁错误', resources: [], observedFrom: null, observedTo: null, collectedAt: '2026-01-01T00:00:00.000Z', contentHash: 'a'.repeat(64), expiresAt: future, status: 'available' },
    { id: 'e-struct', investigationId: 'one', requestId: 'q', runId: 'run', source: 'tool:2', summary: '结构化锁失败', resources: [], observedFrom: '2026-01-01T00:00:00.000Z', observedTo: '2026-01-01T00:01:00.000Z', collectedAt: '2026-01-01T00:01:00.000Z', contentHash: 'b'.repeat(64), expiresAt: future, status: 'available' },
    { id: 'e-ok', investigationId: 'one', requestId: 'q', runId: 'run', source: 'tool:3', summary: '解锁后复测 committed/settled', resources: [], observedFrom: '2026-01-01T00:02:00.000Z', observedTo: '2026-01-01T00:05:00.000Z', collectedAt: '2026-01-01T00:05:00.000Z', contentHash: 'c'.repeat(64), expiresAt: future, status: 'available' },
  ];
  view.resultEvidenceIds = ['e-text', 'e-struct'];
  (view as any).kind = 'recovery';
  await view.updateComplete;
  const select = view.querySelector<HTMLSelectElement>('[aria-label="验证证据"]')!;
  select.value = 'e-ok';
  select.dispatchEvent(new Event('change'));
  await view.updateComplete;
  const addBtn = [...view.querySelectorAll('button')].find(b => b.textContent?.includes('添加故障关联'))!;
  addBtn.click();
  await view.updateComplete;
  // Result-referenced failure candidates only (e-ok excluded)
  expect(view.querySelector('[aria-label="原失败证据 e-text"]')).not.toBeNull();
  expect(view.querySelector('[aria-label="原失败证据 e-struct"]')).not.toBeNull();
  expect(view.querySelector('[aria-label="原失败证据 e-ok"]')).toBeNull();
  // Missing basis when multiple failures selected is blocked client-side before HTTP
  view.querySelector<HTMLInputElement>('[aria-label="原失败证据 e-text"]')!.click();
  view.querySelector<HTMLInputElement>('[aria-label="原失败证据 e-struct"]')!.click();
  await view.updateComplete;
  const callsBeforeInvalid = vi.mocked(investigationApi).mock.calls.length;
  await (view as any).submit();
  await view.updateComplete;
  expect(vi.mocked(investigationApi).mock.calls.length).toBe(callsBeforeInvalid);
  expect(view.querySelector('[role=alert]')!.textContent).toContain('关联依据');
  // Fill basis and submit
  const basisInput = view.querySelector<HTMLInputElement>('[aria-label="故障关联依据 #1"]')!;
  basisInput.value = '同一 A:1 锁故障双回执';
  basisInput.dispatchEvent(new Event('input'));
  await view.updateComplete;
  vi.mocked(investigationApi).mockResolvedValueOnce({
    ...record,
    verification: { method: '人工核对所选观测证据', from: '2026-01-01T00:02:00.000Z', to: '2026-01-01T00:05:00.000Z', evidenceIds: ['e-ok'], faultVerifications: [{ faultEvidenceIds: ['e-text', 'e-struct'], proofEvidenceIds: ['e-ok'], basis: '同一 A:1 锁故障双回执' }], verifiedBy: 101, verifiedAt: '2026-01-01T00:05:01.000Z', status: 'human_confirmed' },
  });
  await (view as any).submit();
  await view.updateComplete;
  const submittedBody = JSON.parse(vi.mocked(investigationApi).mock.calls.at(-1)![1]!.body as string);
  expect(submittedBody.verification.evidenceIds).toEqual(['e-ok']);
  expect(submittedBody.verification.faultVerifications).toEqual([
    { faultEvidenceIds: ['e-text', 'e-struct'], proofEvidenceIds: ['e-ok'], basis: '同一 A:1 锁故障双回执' },
  ]);
  expect(view.textContent).toContain('e-text, e-struct');
});
it('supports multi-fault linkage and unions per-fault proofs into verification.evidenceIds', async () => {
  const view = await form();
  const future = new Date(Date.now() + 3600_000).toISOString();
  view.evidence = [
    { id: 'f1', investigationId: 'one', requestId: 'q', runId: 'run', source: 'tool:1', summary: 'A 失败', resources: [], observedFrom: null, observedTo: null, collectedAt: '2026-01-01T00:00:00.000Z', contentHash: 'a'.repeat(64), expiresAt: future, status: 'available' },
    { id: 'f2', investigationId: 'one', requestId: 'q', runId: 'run', source: 'tool:2', summary: 'B 失败', resources: [], observedFrom: null, observedTo: null, collectedAt: '2026-01-01T00:00:00.000Z', contentHash: 'b'.repeat(64), expiresAt: future, status: 'available' },
    { id: 'ok1', investigationId: 'one', requestId: 'q', runId: 'run', source: 'tool:3', summary: 'A 恢复', resources: [], observedFrom: '2026-01-01T00:02:00.000Z', observedTo: '2026-01-01T00:05:00.000Z', collectedAt: '2026-01-01T00:05:00.000Z', contentHash: 'c'.repeat(64), expiresAt: future, status: 'available' },
    { id: 'ok2', investigationId: 'one', requestId: 'q', runId: 'run', source: 'tool:4', summary: 'B 恢复', resources: [], observedFrom: '2026-01-01T00:02:00.000Z', observedTo: '2026-01-01T00:05:00.000Z', collectedAt: '2026-01-01T00:05:00.000Z', contentHash: 'd'.repeat(64), expiresAt: future, status: 'available' },
  ];
  view.resultEvidenceIds = ['f1', 'f2'];
  (view as any).kind = 'close';
  (view as any).problemStatus = 'resolved';
  await view.updateComplete;
  const addBtn = [...view.querySelectorAll('button')].find(b => b.textContent?.includes('添加故障关联'))!;
  addBtn.click();
  addBtn.click();
  await view.updateComplete;
  const groups = view.querySelectorAll('[data-fault-link-index]');
  groups[0].querySelector<HTMLInputElement>('[aria-label="原失败证据 f1"]')!.click();
  groups[0].querySelector<HTMLInputElement>('[aria-label="复测证据 ok1"]')!.click();
  groups[1].querySelector<HTMLInputElement>('[aria-label="原失败证据 f2"]')!.click();
  groups[1].querySelector<HTMLInputElement>('[aria-label="复测证据 ok2"]')!.click();
  await view.updateComplete;
  vi.mocked(investigationApi).mockResolvedValueOnce(record);
  await (view as any).submit();
  const body = JSON.parse(vi.mocked(investigationApi).mock.calls.at(-1)![1]!.body as string);
  expect(body.verification.evidenceIds.sort()).toEqual(['ok1', 'ok2']);
  expect(body.verification.faultVerifications).toEqual([
    { faultEvidenceIds: ['f1'], proofEvidenceIds: ['ok1'] },
    { faultEvidenceIds: ['f2'], proofEvidenceIds: ['ok2'] },
  ]);
});
it('displays server INVESTIGATION_INPUT_INVALID detail naming missing fault verification', async () => {
  const view = await form();
  vi.mocked(investigationApi).mockRejectedValueOnce(
    new InvestigationApiError(400, 'INVESTIGATION_INPUT_INVALID', '以下故障缺少匹配的成功复测、行动报告或明确核验关联：e-export。'),
  );
  await (view as any).submit();
  await view.updateComplete;
  expect(view.querySelector('[role=alert]')!.textContent).toContain('e-export');
});
it('excludes expired evidence from proof selection while keeping authorized failure options intact', async () => {
  const view = await form();
  const future = new Date(Date.now() + 3600_000).toISOString();
  const past = new Date(Date.now() - 3600_000).toISOString();
  view.evidence = [
    { id: 'f-expired', investigationId: 'one', requestId: 'q', runId: 'run', source: 'tool:1', summary: '已过期失败', resources: [], observedFrom: null, observedTo: null, collectedAt: '2026-01-01T00:00:00.000Z', contentHash: 'a'.repeat(64), expiresAt: past, status: 'expired', failureReceipt: true },
    { id: 'p-valid', investigationId: 'one', requestId: 'q', runId: 'run', source: 'tool:2', summary: '有效复测', resources: [], observedFrom: '2026-01-01T00:02:00.000Z', observedTo: '2026-01-01T00:05:00.000Z', collectedAt: '2026-01-01T00:05:00.000Z', contentHash: 'b'.repeat(64), expiresAt: future, status: 'available' },
  ];
  view.resultEvidenceIds = ['f-expired'];
  (view as any).kind = 'recovery';
  await view.updateComplete;
  const addBtn = [...view.querySelectorAll('button')].find(b => b.textContent?.includes('添加故障关联'))!;
  addBtn.click();
  await view.updateComplete;
  expect(view.querySelector('[aria-label="验证证据"] option[value="f-expired"]')).toBeNull();
  expect(view.querySelector('[aria-label="复测证据 f-expired"]')).toBeNull();
  expect(view.querySelector('[aria-label="复测证据 p-valid"]')).not.toBeNull();
});
it('R11-3: updates auto window when swapping P-other -> P-A with disjoint P-B, clears on last removal, and warns/syncs on manual override', async () => {
  const view = await form();
  const future = new Date(Date.now() + 3600_000).toISOString();
  view.evidence = [
    { id: 'fa', investigationId: 'one', requestId: 'q', runId: 'run', source: 'tool:1', summary: 'A 失败', resources: [], observedFrom: null, observedTo: null, collectedAt: '2026-01-01T00:00:00.000Z', contentHash: 'a'.repeat(64), expiresAt: future, status: 'available' },
    { id: 'fb', investigationId: 'one', requestId: 'q', runId: 'run', source: 'tool:2', summary: 'B 失败', resources: [], observedFrom: null, observedTo: null, collectedAt: '2026-01-01T00:00:00.000Z', contentHash: 'b'.repeat(64), expiresAt: future, status: 'available' },
    { id: 'p-other', investigationId: 'one', requestId: 'q', runId: 'run', source: 'tool:3', summary: 'P-other 更早时段', resources: [], observedFrom: '2026-01-01T00:01:00.000Z', observedTo: '2026-01-01T00:02:00.000Z', collectedAt: '2026-01-01T00:02:00.000Z', contentHash: 'c'.repeat(64), expiresAt: future, status: 'available' },
    { id: 'p-a', investigationId: 'one', requestId: 'q', runId: 'run', source: 'tool:4', summary: 'P-A 正确复测', resources: [], observedFrom: '2026-01-01T00:04:00.000Z', observedTo: '2026-01-01T00:05:00.000Z', collectedAt: '2026-01-01T00:05:00.000Z', contentHash: 'd'.repeat(64), expiresAt: future, status: 'available' },
    { id: 'p-b', investigationId: 'one', requestId: 'q', runId: 'run', source: 'tool:5', summary: 'P-B 正确复测', resources: [], observedFrom: '2026-01-01T00:06:00.000Z', observedTo: '2026-01-01T00:07:00.000Z', collectedAt: '2026-01-01T00:07:00.000Z', contentHash: 'e'.repeat(64), expiresAt: future, status: 'available' },
  ];
  view.resultEvidenceIds = ['fa', 'fb'];
  (view as any).kind = 'close';
  (view as any).problemStatus = 'resolved';
  await view.updateComplete;
  const addBtn = [...view.querySelectorAll('button')].find(b => b.textContent?.includes('添加故障关联'))!;
  addBtn.click();
  addBtn.click();
  await view.updateComplete;
  const groups = view.querySelectorAll('[data-fault-link-index]');
  groups[0].querySelector<HTMLInputElement>('[aria-label="原失败证据 fa"]')!.click();
  groups[0].querySelector<HTMLInputElement>('[aria-label="复测证据 p-other"]')!.click();
  await view.updateComplete;
  expect((view as any).from).toBe('2026-01-01T00:01:00.000Z');
  expect((view as any).to).toBe('2026-01-01T00:02:00.000Z');

  // Swap P-other -> P-A in group 1 and add disjoint P-B in group 2 -> window must move off P-other!
  groups[0].querySelector<HTMLInputElement>('[aria-label="复测证据 p-other"]')!.click();
  groups[0].querySelector<HTMLInputElement>('[aria-label="复测证据 p-a"]')!.click();
  groups[1].querySelector<HTMLInputElement>('[aria-label="原失败证据 fb"]')!.click();
  groups[1].querySelector<HTMLInputElement>('[aria-label="复测证据 p-b"]')!.click();
  await view.updateComplete;
  expect((view as any).from).toBe('2026-01-01T00:04:00.000Z');
  expect((view as any).to).toBe('2026-01-01T00:05:00.000Z');

  // Manual edit preserved across proof removal + shows mismatch warning + one-click sync recovers
  const fromInput = view.querySelector<HTMLInputElement>('input[aria-label="观察开始时间"]')!;
  fromInput.value = '2026-01-01T00:01:00.000';
  fromInput.dispatchEvent(new Event('input'));
  await view.updateComplete;
  expect(view.querySelector('[role=status]')?.textContent).toContain('未被所选复测证据的观测时段覆盖');
  // 400 error retains manual selection & inputs
  vi.mocked(investigationApi).mockRejectedValueOnce(new InvestigationApiError(400, 'INVESTIGATION_INPUT_INVALID', '时间窗口不匹配'));
  await (view as any).submit();
  await view.updateComplete;
  expect((view as any).faultLinks).toHaveLength(2);
  expect(view.querySelector('[role=alert]')?.textContent).toContain('时间窗口不匹配');
  // Sync button restores exact window from current proofs and clears manual lock
  const syncBtn = [...view.querySelectorAll('button')].find(b => b.textContent?.includes('同步所选证据窗口'))!;
  syncBtn.click();
  await view.updateComplete;
  expect((view as any).from).toBe('2026-01-01T00:04:00.000Z');
  expect((view as any).to).toBe('2026-01-01T00:05:00.000Z');

  // Removing all fault links clears auto window
  while (true) {
    const rmBtn = [...view.querySelectorAll('button')].find(b => b.textContent?.trim() === '移除');
    if (!rmBtn) break;
    rmBtn.click();
    await view.updateComplete;
  }
  expect((view as any).from).toBe('');
  expect((view as any).to).toBe('');
});
it('R11-4: lists zero fault candidates when current result has no evidence references and clears drafts across result switches', async () => {
  const view = await form();
  const future = new Date(Date.now() + 3600_000).toISOString();
  view.evidence = Array.from({ length: 5 }, (_, idx) => ({
    id: `hist-${idx + 1}`,
    investigationId: 'one',
    requestId: 'q',
    runId: 'run',
    source: 'tool:1',
    summary: `V1 历史条目 #${idx + 1}`,
    resources: [],
    observedFrom: null,
    observedTo: null,
    collectedAt: '2026-01-01T00:00:00.000Z',
    contentHash: 'a'.repeat(64),
    expiresAt: future,
    status: 'available' as const,
  }));
  // Switch to V2 with zero evidence references
  vi.mocked(investigationApi).mockResolvedValueOnce({ items: [], nextBefore: null });
  view.resultId = 'result-two';
  view.resultVersion = 2;
  view.resultEvidenceIds = [];
  await view.updateComplete;
  await Promise.resolve();
  (view as any).kind = 'recovery';
  await view.updateComplete;

  expect(view.textContent).toContain('当前结果没有可关联的原失败证据');
  const addBtn = [...view.querySelectorAll('button')].find(b => b.textContent?.includes('添加故障关联')) as HTMLButtonElement;
  expect(addBtn.disabled).toBe(true);
  expect(view.querySelector('[aria-label="原失败证据 hist-1"]')).toBeNull();
  expect(view.querySelector('[aria-label^="原失败证据 ID"]')).toBeNull();

  // Switching to V3 with referenced failure allows linkage, then switching back to unreferenced V4 clears draft
  vi.mocked(investigationApi).mockResolvedValueOnce({ items: [], nextBefore: null });
  view.resultId = 'result-three';
  view.resultVersion = 3;
  view.resultEvidenceIds = ['hist-1'];
  await view.updateComplete;
  await Promise.resolve();
  (view as any).kind = 'recovery';
  await view.updateComplete;
  const addBtnV3 = [...view.querySelectorAll('button')].find(b => b.textContent?.includes('添加故障关联')) as HTMLButtonElement;
  expect(addBtnV3.disabled).toBe(false);
  addBtnV3.click();
  await view.updateComplete;
  expect(view.querySelector('[aria-label="原失败证据 hist-1"]')).not.toBeNull();

  vi.mocked(investigationApi).mockResolvedValueOnce({ items: [], nextBefore: null });
  view.resultId = 'result-four';
  view.resultVersion = 4;
  view.resultEvidenceIds = [];
  await view.updateComplete;
  await Promise.resolve();
  (view as any).kind = 'recovery';
  await view.updateComplete;
  expect(view.querySelectorAll('[data-fault-link-index]')).toHaveLength(0);
  expect(view.textContent).toContain('当前结果没有可关联的原失败证据');

  // Unconfirmed closure remains valid on unreferenced V4
  (view as any).kind = 'close';
  (view as any).problemStatus = 'unconfirmed';
  await view.updateComplete;
  vi.mocked(investigationApi).mockResolvedValueOnce(record);
  await (view as any).submit();
  const body = JSON.parse(vi.mocked(investigationApi).mock.calls.at(-1)![1]!.body as string);
  expect(body).toMatchObject({ kind: 'close', lifecycle: 'closed', problemStatus: 'unconfirmed' });
});
it('R12-3: switching top evidence select preserves manual W-manual window, warns on mismatch, and syncs on request', async () => {
  const view = await form();
  const future = new Date(Date.now() + 3600_000).toISOString();
  view.evidence = [
    { id: 'f-text', investigationId: 'one', requestId: 'q', runId: 'run', source: 'tool:1', summary: '原文失败', resources: [], observedFrom: null, observedTo: null, collectedAt: '2026-01-01T00:00:00.000Z', contentHash: 'a'.repeat(64), expiresAt: future, status: 'available', failureReceipt: true },
    { id: 'f-struct', investigationId: 'one', requestId: 'q', runId: 'run', source: 'tool:2', summary: '结构化失败', resources: [], observedFrom: null, observedTo: null, collectedAt: '2026-01-01T00:00:00.000Z', contentHash: 'b'.repeat(64), expiresAt: future, status: 'available', failureReceipt: true },
    { id: 'p1', investigationId: 'one', requestId: 'q', runId: 'run', source: 'tool:3', summary: 'P1 较早复测', resources: [], observedFrom: '2026-01-01T00:01:00.000Z', observedTo: '2026-01-01T00:05:00.000Z', collectedAt: '2026-01-01T00:05:00.000Z', contentHash: 'c'.repeat(64), expiresAt: future, status: 'available', failureReceipt: false },
    { id: 'p2', investigationId: 'one', requestId: 'q', runId: 'run', source: 'tool:4', summary: 'P2 较晚复测', resources: [], observedFrom: '2026-01-01T00:10:00.000Z', observedTo: '2026-01-01T00:15:00.000Z', collectedAt: '2026-01-01T00:15:00.000Z', contentHash: 'd'.repeat(64), expiresAt: future, status: 'available', failureReceipt: false },
  ];
  view.resultEvidenceIds = ['f-text', 'f-struct'];
  (view as any).kind = 'recovery';
  await view.updateComplete;

  const topSelect = view.querySelector<HTMLSelectElement>('[aria-label="验证证据"]')!;
  topSelect.value = 'p1';
  topSelect.dispatchEvent(new Event('change'));
  await view.updateComplete;
  expect((view as any).from).toBe('2026-01-01T00:01:00.000Z');
  expect((view as any).to).toBe('2026-01-01T00:05:00.000Z');

  // Manually narrow both from & to inside P1 (W-manual)
  const fromInput = view.querySelector<HTMLInputElement>('input[aria-label="观察开始时间"]')!;
  const toInput = view.querySelector<HTMLInputElement>('input[aria-label="观察结束时间"]')!;
  const wFrom = '2026-01-01T00:02:00.000Z';
  const wTo = '2026-01-01T00:03:00.000Z';
  const localFmt = (isoStr: string) => {
    const d = new Date(isoStr);
    return new Date(+d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 23);
  };
  fromInput.value = localFmt(wFrom);
  fromInput.dispatchEvent(new Event('input'));
  toInput.value = localFmt(wTo);
  toInput.dispatchEvent(new Event('input'));
  await view.updateComplete;

  // Switch top dropdown directly from P1 -> disjoint P2: W-manual MUST stay intact & mismatch warning must appear!
  topSelect.value = 'p2';
  topSelect.dispatchEvent(new Event('change'));
  await view.updateComplete;
  expect(new Date((view as any).from).toISOString()).toBe(wFrom);
  expect(new Date((view as any).to).toISOString()).toBe(wTo);
  expect(view.querySelector('[role=status]')?.textContent).toContain('未被所选复测证据的观测时段覆盖');

  // Submitting before syncing keeps W-manual on the outgoing request & preserves form on 400
  vi.mocked(investigationApi).mockRejectedValueOnce(new InvestigationApiError(400, 'INVESTIGATION_INPUT_INVALID', '观测窗口越界'));
  await (view as any).submit();
  await view.updateComplete;
  const firstSent = JSON.parse(vi.mocked(investigationApi).mock.calls.at(-1)![1]!.body as string);
  expect(firstSent.verification.evidenceIds).toEqual(['p2']);
  expect(firstSent.verification.from).toBe(wFrom);
  expect(firstSent.verification.to).toBe(wTo);
  expect(view.querySelector('[role=alert]')?.textContent).toContain('观测窗口越界');

  // Click explicit sync button -> updates cleanly to P2 window
  const syncBtn = [...view.querySelectorAll('button')].find(b => b.textContent?.includes('同步所选证据窗口'))!;
  syncBtn.click();
  await view.updateComplete;
  expect((view as any).from).toBe('2026-01-01T00:10:00.000Z');
  expect((view as any).to).toBe('2026-01-01T00:15:00.000Z');
  expect(view.querySelector('[role=status]')).toBeNull();
});
it('R12-4: excludes successful receipts referenced by current result from fault candidates and keeps empty link groups on parent re-render', async () => {
  const view = await form();
  const future = new Date(Date.now() + 3600_000).toISOString();
  view.evidence = [
    { id: 'e-text', investigationId: 'one', requestId: 'q', runId: 'run', source: 'tool:1', summary: 'A 原文失败', resources: [], observedFrom: null, observedTo: null, collectedAt: '2026-01-01T00:00:00.000Z', contentHash: 'a'.repeat(64), expiresAt: future, status: 'available', failureReceipt: true },
    { id: 'e-struct', investigationId: 'one', requestId: 'q', runId: 'run', source: 'tool:2', summary: 'A 结构化失败', resources: [], observedFrom: null, observedTo: null, collectedAt: '2026-01-01T00:00:00.000Z', contentHash: 'b'.repeat(64), expiresAt: future, status: 'available', failureReceipt: true },
    { id: 'p-other', investigationId: 'one', requestId: 'q', runId: 'run', source: 'tool:3', summary: '另一行已成功回执 settled', resources: [], observedFrom: '2026-01-01T00:01:00.000Z', observedTo: '2026-01-01T00:02:00.000Z', collectedAt: '2026-01-01T00:02:00.000Z', contentHash: 'c'.repeat(64), expiresAt: future, status: 'available', failureReceipt: false },
    { id: 'p-a', investigationId: 'one', requestId: 'q', runId: 'run', source: 'tool:4', summary: 'P-A 成功复测', resources: [], observedFrom: '2026-01-01T00:03:00.000Z', observedTo: '2026-01-01T00:04:00.000Z', collectedAt: '2026-01-01T00:04:00.000Z', contentHash: 'd'.repeat(64), expiresAt: future, status: 'available', failureReceipt: false },
  ];
  view.resultEvidenceIds = ['e-text', 'e-struct', 'p-other'];
  (view as any).kind = 'recovery';
  await view.updateComplete;

  const addBtn = [...view.querySelectorAll('button')].find(b => b.textContent?.includes('添加故障关联'))!;
  addBtn.click();
  await view.updateComplete;
  expect(view.querySelectorAll('[data-fault-link-index]')).toHaveLength(1);

  // Parent re-render passing a new array with the exact same IDs must NOT wipe the empty link group!
  view.resultEvidenceIds = ['e-text', 'e-struct', 'p-other'];
  await view.updateComplete;
  expect(view.querySelectorAll('[data-fault-link-index]')).toHaveLength(1);

  // p-other must be excluded from original-failure checkboxes while remaining in proof candidates
  expect(view.querySelector('[aria-label="原失败证据 e-text"]')).not.toBeNull();
  expect(view.querySelector('[aria-label="原失败证据 e-struct"]')).not.toBeNull();
  expect(view.querySelector('[aria-label="原失败证据 p-other"]')).toBeNull();
  expect(view.querySelector('[aria-label="复测证据 p-other"]')).not.toBeNull();
  expect(view.querySelector('[aria-label="复测证据 p-a"]')).not.toBeNull();
});
it('R13-3: expired successful receipt S-C and unclassified expired items stay excluded from both fault and proof menus', async () => {
  const view = await form();
  const future = new Date(Date.now() + 3600_000).toISOString();
  const past = new Date(Date.now() - 3600_000).toISOString();
  const makeBase = () => [
    { id: 'f-text', investigationId: 'one', requestId: 'q', runId: 'run', source: 'tool:1', summary: 'A 原文失败', resources: [], observedFrom: null, observedTo: null, collectedAt: '2026-01-01T00:00:00.000Z', contentHash: 'a'.repeat(64), expiresAt: future, status: 'available' as const, failureReceipt: true },
    { id: 'f-struct', investigationId: 'one', requestId: 'q', runId: 'run', source: 'tool:2', summary: 'A 结构化失败', resources: [], observedFrom: null, observedTo: null, collectedAt: '2026-01-01T00:00:00.000Z', contentHash: 'b'.repeat(64), expiresAt: future, status: 'available' as const, failureReceipt: true },
    { id: 'p-a', investigationId: 'one', requestId: 'q', runId: 'run', source: 'tool:4', summary: 'P-A 有效复测', resources: [], observedFrom: '2026-01-01T00:03:00.000Z', observedTo: '2026-01-01T00:04:00.000Z', collectedAt: '2026-01-01T00:04:00.000Z', contentHash: 'd'.repeat(64), expiresAt: future, status: 'available' as const, failureReceipt: false },
  ];

  // Before S-C expiry: excluded from original failures, available in proofs
  view.evidence = [
    ...makeBase(),
    { id: 's-c', investigationId: 'one', requestId: 'q', runId: 'run', source: 'tool:3', summary: 'C 成功回执 settled', resources: [], observedFrom: '2026-01-01T00:01:00.000Z', observedTo: '2026-01-01T00:02:00.000Z', collectedAt: '2026-01-01T00:02:00.000Z', contentHash: 'c'.repeat(64), expiresAt: future, status: 'available', failureReceipt: false },
  ];
  view.resultEvidenceIds = ['f-text', 'f-struct', 's-c'];
  (view as any).kind = 'recovery';
  await view.updateComplete;
  const addBtn = [...view.querySelectorAll('button')].find(b => b.textContent?.includes('添加故障关联'))!;
  addBtn.click();
  await view.updateComplete;
  expect(view.querySelector('[aria-label="原失败证据 s-c"]')).toBeNull();
  expect(view.querySelector('[aria-label="复测证据 s-c"]')).not.toBeNull();

  // After S-C expires (retained failureReceipt: false AND unclassified expired fallback): excluded from BOTH menus
  view.evidence = [
    ...makeBase(),
    { id: 's-c', investigationId: 'one', requestId: 'q', runId: 'run', source: 'tool:3', summary: 'C 成功回执已过期', resources: [], observedFrom: '2026-01-01T00:01:00.000Z', observedTo: '2026-01-01T00:02:00.000Z', collectedAt: '2026-01-01T00:02:00.000Z', contentHash: 'c'.repeat(64), expiresAt: past, status: 'expired', failureReceipt: false },
    { id: 's-c-unclassified', investigationId: 'one', requestId: 'q', runId: 'run', source: 'tool:5', summary: '历史缺分类已过期回执', resources: [], observedFrom: '2026-01-01T00:01:00.000Z', observedTo: '2026-01-01T00:02:00.000Z', collectedAt: '2026-01-01T00:02:00.000Z', contentHash: 'e'.repeat(64), expiresAt: past, status: 'expired' },
  ];
  view.resultEvidenceIds = ['f-text', 'f-struct', 's-c', 's-c-unclassified'];
  await view.updateComplete;
  expect(view.querySelector('[aria-label="原失败证据 s-c"]')).toBeNull();
  expect(view.querySelector('[aria-label="复测证据 s-c"]')).toBeNull();
  expect(view.querySelector('[aria-label="原失败证据 s-c-unclassified"]')).toBeNull();
  expect(view.querySelector('[aria-label="复测证据 s-c-unclassified"]')).toBeNull();
  expect(view.querySelector('[aria-label="原失败证据 f-text"]')).not.toBeNull();
  expect(view.querySelector('[aria-label="原失败证据 f-struct"]')).not.toBeNull();
  expect(view.querySelector('[aria-label="复测证据 p-a"]')).not.toBeNull();
});

it('auto-prefills recovery close fields from Tab-2 recovered retest receipt without manual UUID typing', async () => {
  vi.mocked(investigationApi).mockResolvedValueOnce({ items: [], nextBefore: null });
  const future = new Date(Date.now() + 3600_000).toISOString();
  const view = new InvestigationFeedback();
  view.investigationId = 'one';
  view.resultId = 'result-one';
  view.resultVersion = 1;
  view.investigationVersion = 5;
  view.evidence = [
    { id: 'ev-retest-1', investigationId: 'one', requestId: 'q', runId: 'run', source: 'retest', summary: '复测恢复采样', resources: [], observedFrom: '2026-12-15T01:00:00.000Z', observedTo: '2026-12-15T01:05:00.000Z', collectedAt: '2026-12-15T01:05:00.000Z', contentHash: 'a'.repeat(64), expiresAt: future, status: 'available' },
  ];
  view.prefill = {
    token: 1,
    kind: 'close',
    problemStatus: 'resolved',
    evidenceId: 'ev-retest-1',
    from: '2026-12-15T01:00:00.000Z',
    to: '2026-12-15T01:05:00.000Z',
    disposalOperationId: 'op-sql-77',
  };
  document.body.append(view);
  await view.updateComplete;
  await Promise.resolve();
  await view.updateComplete;

  expect((view as any).kind).toBe('close');
  expect((view as any).problemStatus).toBe('resolved');
  expect(view.querySelector<HTMLSelectElement>('[aria-label="验证证据"]')?.value).toBe('ev-retest-1');
  expect(view.querySelector<HTMLInputElement>('[aria-label="验证方法"]')?.value).toContain('op-sql-77');
  expect(view.querySelector('textarea')?.value).toContain('ev-retest-1');

  vi.mocked(investigationApi).mockResolvedValueOnce(record);
  await (view as any).submit();
  const body = JSON.parse(vi.mocked(investigationApi).mock.calls.at(-1)![1]!.body as string);
  expect(body).toMatchObject({
    kind: 'close',
    problemStatus: 'resolved',
    expectedVersion: 5,
    verification: {
      evidenceIds: ['ev-retest-1'],
      from: '2026-12-15T01:00:00.000Z',
      to: '2026-12-15T01:05:00.000Z',
    },
  });
});

it('allows direct lifecycle close without a result via PATCH while rejecting resolved without a result', async () => {
  vi.mocked(investigationApi).mockResolvedValueOnce({ items: [], nextBefore: null });
  const view = new InvestigationFeedback();
  view.investigationId = 'no-result-inv';
  view.resultId = '';
  view.resultVersion = 0;
  view.investigationVersion = 3;
  document.body.append(view);
  await view.updateComplete;
  await Promise.resolve();
  await view.updateComplete;

  (view as any).kind = 'close';
  (view as any).problemStatus = 'resolved';
  await view.updateComplete;
  const callsBefore = vi.mocked(investigationApi).mock.calls.length;
  await (view as any).submit();
  await view.updateComplete;
  expect(vi.mocked(investigationApi).mock.calls.length).toBe(callsBefore);
  expect(view.querySelector('[role=alert]')?.textContent).toContain('尚无已保存分析结果');

  (view as any).problemStatus = 'unconfirmed';
  await view.updateComplete;
  vi.mocked(investigationApi).mockResolvedValueOnce({ id: 'no-result-inv', version: 4, lifecycle: 'closed' });
  await (view as any).submit();
  const lastCall = vi.mocked(investigationApi).mock.calls.at(-1)!;
  expect(lastCall[0]).toBe('/no-result-inv');
  expect(lastCall[1]?.method).toBe('PATCH');
  expect(JSON.parse(String(lastCall[1]?.body))).toEqual({ expectedVersion: 3, lifecycle: 'closed' });
});
