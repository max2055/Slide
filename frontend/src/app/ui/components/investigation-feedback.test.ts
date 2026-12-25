import { afterEach, it, expect, vi } from 'vitest';
import { InvestigationFeedback } from './investigation-feedback.ts';
import { investigationApi, InvestigationApiError } from '../controllers/investigation-api.ts';
import { deferred } from '../../../testing/test-harness.ts';

vi.mock('../controllers/investigation-api.ts', async original => ({ ...await original<object>(), investigationApi: vi.fn() }));
afterEach(() => { document.body.replaceChildren(); vi.mocked(investigationApi).mockReset(); });

const record = {
  id: 'audit', version: 3, investigationId: 'one', actorId: 101, createdAt: '2026-01-01T00:00:00.000Z',
  command: { resultId: 'result-one', resultVersion: 1, expectedVersion: 2, kind: 'rating', rating: 'incorrect', note: '<script>unsafe()</script>' },
  staleResult: false, references: [],
};

const futureIso = () => new Date(Date.now() + 3600_000).toISOString();
const pastIso = () => new Date(Date.now() - 3600_000).toISOString();

function ev(id: string, summary: string, overrides: Record<string, unknown> = {}) {
  return {
    id, investigationId: 'one', requestId: 'q', runId: 'run', source: 'tool:1', summary, resources: [],
    observedFrom: null, observedTo: null, collectedAt: '2026-01-01T00:00:00.000Z',
    contentHash: 'a'.repeat(64), expiresAt: futureIso(), status: 'available' as const,
    ...overrides,
  };
}

async function form() {
  vi.mocked(investigationApi).mockResolvedValueOnce({ items: [], nextBefore: null });
  const view = new InvestigationFeedback();
  Object.assign(view, { investigationId: 'one', resultId: 'result-one', resultVersion: 1, investigationVersion: 2 });
  document.body.append(view);
  await view.updateComplete; await Promise.resolve(); await view.updateComplete;
  const input = view.querySelector('textarea')!;
  input.value = 'sensitive draft'; input.dispatchEvent(new Event('input'));
  await view.updateComplete;
  return view;
}

const lastBody = () => JSON.parse(vi.mocked(investigationApi).mock.calls.at(-1)![1]!.body as string);
const findBtn = (view: HTMLElement, text: string) => [...view.querySelectorAll('button')].find(b => b.textContent?.includes(text)) as HTMLButtonElement;

it.each(['slide-session-expired', 'slide-permissions-loaded'])('%s clears feedback/history/pending and ignores late responses', async event => {
  const view = await form();
  const d = deferred<unknown>();
  vi.mocked(investigationApi).mockImplementationOnce(() => d.promise);
  const saved = vi.fn(); view.addEventListener('investigation-feedback-saved', saved);
  const pending = (view as any).submit();
  window.dispatchEvent(new CustomEvent(event)); d.resolve(record); await pending; await view.updateComplete;
  expect(saved).not.toHaveBeenCalled(); expect(view.textContent).not.toContain('sensitive draft');
  expect(view.querySelector('textarea')).toBeNull(); expect(view.textContent).toContain('重新核验');
});

it('handles result switches, version conflict, unknown acceptance retry, authority 401/404, operator 403/readonly, active closure, and stale history pages', async () => {
  // Result version switch erases draft & ignores in-flight
  const v1 = await form(); const d1 = deferred<unknown>();
  vi.mocked(investigationApi).mockImplementationOnce(() => d1.promise).mockResolvedValueOnce({ items: [], nextBefore: null });
  const p1 = (v1 as any).submit(); v1.resultId = 'result-two'; v1.resultVersion = 2; await v1.updateComplete;
  d1.resolve(record); await p1; await v1.updateComplete;
  expect(v1.querySelector('textarea')!.value).toBe(''); expect(v1.textContent).not.toContain('unsafe');
  v1.remove();

  // 409 version conflict preserves draft & retries with refreshed version
  const v2 = await form();
  vi.mocked(investigationApi).mockRejectedValueOnce(new InvestigationApiError(409, 'VERSION_CONFLICT'));
  await (v2 as any).submit(); await v2.updateComplete;
  expect(v2.querySelector('textarea')!.value).toBe('sensitive draft');
  expect(v2.querySelector('[role=alert]')!.textContent).toContain('调查已更新');
  v2.investigationVersion = 4;
  vi.mocked(investigationApi).mockResolvedValueOnce(record); await (v2 as any).submit();
  expect(lastBody().expectedVersion).toBe(4);
  v2.remove();

  // Unknown acceptance freezes controls & retries identical body/key
  const v3 = await form();
  vi.mocked(investigationApi).mockRejectedValueOnce(new InvestigationApiError(503, 'INVESTIGATION_QUEUE_UNAVAILABLE')).mockResolvedValueOnce(record);
  await (v3 as any).submit(); await v3.updateComplete;
  expect(v3.querySelector('textarea')!.disabled).toBe(true); expect(v3.textContent).toContain('核对原提交');
  await (v3 as any).submit(); await v3.updateComplete;
  const calls = vi.mocked(investigationApi).mock.calls.slice(-2); expect(calls[0]).toEqual(calls[1]);
  expect(v3.querySelector('.feedback-history script')).toBeNull(); expect(v3.textContent).toContain('<script>');
  v3.remove();

  // Authority 401/404 erases form
  for (const status of [401, 404]) {
    const v4 = await form();
    vi.mocked(investigationApi).mockRejectedValueOnce(new InvestigationApiError(status, 'INVESTIGATION_NOT_FOUND'));
    await (v4 as any).submit(); await v4.updateComplete; expect(v4.querySelector('textarea')).toBeNull();
    v4.remove();
  }

  // Operator 403 retains draft; readonly blocks submit
  const v5 = await form();
  vi.mocked(investigationApi).mockRejectedValueOnce(new InvestigationApiError(403, 'INVESTIGATION_OPERATION_FORBIDDEN'));
  await (v5 as any).submit(); await v5.updateComplete; expect(v5.querySelector('textarea')!.value).toBe('sensitive draft');
  v5.readonly = true; await v5.updateComplete;
  const before5 = vi.mocked(investigationApi).mock.calls.length; await (v5 as any).submit();
  expect(vi.mocked(investigationApi).mock.calls.length).toBe(before5); expect(v5.querySelector('form')).toBeNull();
  v5.remove();

  // Active execution disables closure & invalid proof blocked client-side
  const v6 = await form(); (v6 as any).kind = 'close'; v6.activeRequest = true; await v6.updateComplete;
  expect(v6.querySelector<HTMLButtonElement>('[type=submit]')!.disabled).toBe(true);
  v6.activeRequest = false; (v6 as any).problemStatus = 'resolved'; await v6.updateComplete;
  const before6 = vi.mocked(investigationApi).mock.calls.length; await (v6 as any).submit(); await v6.updateComplete;
  expect(vi.mocked(investigationApi).mock.calls.length).toBe(before6); expect(v6.querySelector('[role=alert]')!.textContent).toContain('证据 ID');
  v6.remove();

  // Late historical page cannot overwrite accepted feedback
  const v7 = await form(); const d7 = deferred<unknown>();
  vi.mocked(investigationApi).mockImplementationOnce(() => d7.promise).mockResolvedValueOnce(record);
  const loading = (v7 as any).load(); await (v7 as any).submit();
  d7.resolve({ items: [], nextBefore: null }); await loading; await v7.updateComplete;
  expect(v7.querySelectorAll('.feedback-history li')).toHaveLength(1);
});

it('binds actionReport, selects authorized evidence window, and renders superseded verification / server error detail', async () => {
  const v1 = await form();
  v1.actionReport = { id: 'report', version: 2, contentHash: 'a'.repeat(64), state: 'passed', validUntil: futureIso(), observedFrom: '2026-01-01T00:00:00.000Z', observedUntil: '2026-01-01T00:05:00.000Z', evidence: [] };
  (v1 as any).kind = 'close'; (v1 as any).problemStatus = 'resolved'; await v1.updateComplete;
  v1.querySelector<HTMLInputElement>('input[type=checkbox]')!.click(); await v1.updateComplete;
  expect(v1.querySelector<HTMLInputElement>('input[aria-label="观察开始时间"]')!.value).toBeTruthy();
  expect(v1.querySelector<HTMLInputElement>('input[aria-label="观察结束时间"]')!.value).toBeTruthy();
  vi.mocked(investigationApi).mockResolvedValueOnce(record); await (v1 as any).submit();
  expect(lastBody().verification).toMatchObject({ actionReport: { id: 'report', version: 2, hash: 'a'.repeat(64) }, evidenceIds: [], from: '2026-01-01T00:00:00.000Z', to: '2026-01-01T00:05:00.000Z' });
  v1.actionReport = { ...v1.actionReport, version: 3, contentHash: 'b'.repeat(64) }; await v1.updateComplete; expect((v1 as any).useActionReport).toBe(false);
  v1.remove();

  const v2 = await form(); (v2 as any).note = ''; (v2 as any).kind = 'recovery';
  v2.evidence = [ev('proof', '正式后续采样', { source: 'observation', observedFrom: '2026-01-01T00:00:00.000Z', observedTo: '2026-01-01T00:05:00.000Z', collectedAt: '2026-01-01T00:05:00.000Z' })];
  await v2.updateComplete;
  const sel = v2.querySelector<HTMLSelectElement>('[aria-label="验证证据"]')!;
  sel.value = 'proof'; sel.dispatchEvent(new Event('change')); await v2.updateComplete;
  vi.mocked(investigationApi).mockResolvedValueOnce(record); await (v2 as any).submit();
  expect(lastBody().verification).toEqual({ method: '人工核对所选观测证据', evidenceIds: ['proof'], from: '2026-01-01T00:00:00.000Z', to: '2026-01-01T00:05:00.000Z' });
  expect(lastBody().note).toContain('人工提交');

  vi.mocked(investigationApi).mockResolvedValueOnce({ items: [{ ...record, staleVerification: true }], nextBefore: null });
  await (v2 as any).load(); await v2.updateComplete;
  expect(v2.textContent).toContain('验证依据已被后续记录取代或失效');
  v2.remove();

  const v3 = await form();
  vi.mocked(investigationApi).mockRejectedValueOnce(new InvestigationApiError(400, 'INVESTIGATION_INPUT_INVALID', '以下故障缺少匹配的成功复测、行动报告或明确核验关联：e-export。'));
  await (v3 as any).submit(); await v3.updateComplete;
  expect(v3.querySelector('[role=alert]')!.textContent).toContain('e-export');
});

it.each(['closed', 'archived'])('refreshes %s feedback on reopen with the same result evidence (#1122)', async lifecycle => {
  const view = await form();
  view.lifecycle = lifecycle; view.resultEvidenceIds = ['same-evidence'];
  const verification = { ...record, command: { ...record.command, kind: 'recovery' }, staleVerification: false };
  vi.mocked(investigationApi).mockResolvedValueOnce({ items: [verification], nextBefore: 3 });
  await (view as any).load(); await view.updateComplete;
  expect(view.querySelector('.feedback-history')!.textContent).toContain('unsafe');
  expect(view.textContent).not.toContain('验证依据已被后续记录取代或失效');

  const d = deferred<unknown>();
  vi.mocked(investigationApi).mockImplementationOnce(() => d.promise).mockResolvedValueOnce({ items: [{ ...verification, staleVerification: true }], nextBefore: null });
  const oldPage = (view as any).load(true);
  view.lifecycle = 'open'; view.resultEvidenceIds = ['same-evidence']; view.investigationVersion++;
  await view.updateComplete; await Promise.resolve(); await view.updateComplete;
  d.resolve({ items: [{ ...verification, id: 'older' }], nextBefore: null });
  await oldPage; await view.updateComplete;

  expect(vi.mocked(investigationApi).mock.calls.at(-1)).toEqual(['/one/feedback']);
  expect(view.querySelectorAll('.feedback-history li')).toHaveLength(1);
  expect(view.textContent).toContain('验证依据已被后续记录取代或失效');
  expect(view.querySelector('textarea')!.value).toBe('sensitive draft');
});

it('an accepted pre-reopen feedback response cannot replace the current feedback read (#1122)', async () => {
  const view = await form();
  view.lifecycle = 'closed'; view.resultEvidenceIds = ['same-evidence']; await view.updateComplete;
  const post = deferred<unknown>(), history = deferred<unknown>();
  vi.mocked(investigationApi).mockReturnValueOnce(post.promise).mockReturnValueOnce(history.promise);
  const pending = (view as any).submit();
  view.lifecycle = 'open'; view.resultEvidenceIds = ['same-evidence']; view.investigationVersion = 4;
  await view.updateComplete;

  post.resolve(record); await pending; await view.updateComplete;
  expect(view.investigationVersion).toBe(4);
  expect(view.querySelector('textarea')!.value).toBe('');
  expect(view.querySelectorAll('.feedback-history li')).toHaveLength(0);
  expect(view.textContent).toContain('正在加载人工记录');

  history.resolve({ items: [record, { ...record, id: 'verified', staleVerification: true, command: { ...record.command, kind: 'recovery' } }], nextBefore: null });
  await history.promise; await view.updateComplete;
  expect(view.querySelectorAll('.feedback-history li')).toHaveLength(2);
  expect(view.textContent).toContain('验证依据已被后续记录取代或失效');
});

it('renders persisted faultVerifications and builds single- and multi-fault linkage payloads', async () => {
  // Persisted provenance
  const v0 = await form();
  const ver = {
    method: '复做锁定操作', from: '2026-01-01T00:00:00.000Z', to: '2026-01-01T00:05:00.000Z', evidenceIds: ['proof-a'],
    faultVerifications: [{ faultEvidenceIds: ['fail-text', 'fail-struct'], proofEvidenceIds: ['proof-a'], basis: '同一 A:1 锁故障双回执' }],
    verifiedBy: 101, verifiedAt: '2026-01-01T00:05:01.000Z', status: 'human_confirmed' as const,
  };
  vi.mocked(investigationApi).mockResolvedValueOnce({ items: [{ ...record, command: { resultId: 'result-one', resultVersion: 1, expectedVersion: 2, note: '核验 A:1', kind: 'recovery', verification: { method: ver.method, from: ver.from, to: ver.to, evidenceIds: ver.evidenceIds, faultVerifications: ver.faultVerifications } }, verification: ver }], nextBefore: null });
  await (v0 as any).load(); await v0.updateComplete;
  for (const s of ['fail-text, fail-struct', 'proof-a', '同一 A:1 锁故障双回执']) expect(v0.textContent).toContain(s);
  v0.remove();

  // Multiple failures linked to single proof with required basis
  const v1 = await form();
  v1.evidence = [
    ev('e-text', '原生驱动锁错误'),
    ev('e-struct', '结构化锁失败', { observedFrom: '2026-01-01T00:00:00.000Z', observedTo: '2026-01-01T00:01:00.000Z' }),
    ev('e-ok', '解锁后复测 committed/settled', { observedFrom: '2026-01-01T00:02:00.000Z', observedTo: '2026-01-01T00:05:00.000Z' }),
  ];
  v1.resultEvidenceIds = ['e-text', 'e-struct']; (v1 as any).kind = 'recovery'; await v1.updateComplete;
  const sel = v1.querySelector<HTMLSelectElement>('[aria-label="验证证据"]')!;
  sel.value = 'e-ok'; sel.dispatchEvent(new Event('change')); await v1.updateComplete;
  findBtn(v1, '添加故障关联').click(); await v1.updateComplete;
  expect(v1.querySelector('[aria-label="原失败证据 e-text"]')).not.toBeNull();
  expect(v1.querySelector('[aria-label="原失败证据 e-struct"]')).not.toBeNull();
  expect(v1.querySelector('[aria-label="原失败证据 e-ok"]')).toBeNull();

  v1.querySelector<HTMLInputElement>('[aria-label="原失败证据 e-text"]')!.click();
  v1.querySelector<HTMLInputElement>('[aria-label="原失败证据 e-struct"]')!.click();
  await v1.updateComplete;
  const before = vi.mocked(investigationApi).mock.calls.length;
  await (v1 as any).submit(); await v1.updateComplete;
  expect(vi.mocked(investigationApi).mock.calls.length).toBe(before);
  expect(v1.querySelector('[role=alert]')!.textContent).toContain('关联依据');

  const basis = v1.querySelector<HTMLInputElement>('[aria-label="故障关联依据 #1"]')!;
  basis.value = '同一 A:1 锁故障双回执'; basis.dispatchEvent(new Event('input')); await v1.updateComplete;
  vi.mocked(investigationApi).mockResolvedValueOnce({ ...record, verification: { ...ver, evidenceIds: ['e-ok'], faultVerifications: [{ faultEvidenceIds: ['e-text', 'e-struct'], proofEvidenceIds: ['e-ok'], basis: '同一 A:1 锁故障双回执' }] } });
  await (v1 as any).submit(); await v1.updateComplete;
  expect(lastBody().verification.evidenceIds).toEqual(['e-ok']);
  expect(lastBody().verification.faultVerifications).toEqual([{ faultEvidenceIds: ['e-text', 'e-struct'], proofEvidenceIds: ['e-ok'], basis: '同一 A:1 锁故障双回执' }]);
  expect(v1.textContent).toContain('e-text, e-struct');
  v1.remove();

  // Multi-fault linkage unions per-fault proofs
  const v2 = await form();
  v2.evidence = [
    ev('f1', 'A 失败'), ev('f2', 'B 失败'),
    ev('ok1', 'A 恢复', { observedFrom: '2026-01-01T00:02:00.000Z', observedTo: '2026-01-01T00:05:00.000Z' }),
    ev('ok2', 'B 恢复', { observedFrom: '2026-01-01T00:02:00.000Z', observedTo: '2026-01-01T00:05:00.000Z' }),
  ];
  v2.resultEvidenceIds = ['f1', 'f2']; (v2 as any).kind = 'close'; (v2 as any).problemStatus = 'resolved'; await v2.updateComplete;
  findBtn(v2, '添加故障关联').click(); findBtn(v2, '添加故障关联').click(); await v2.updateComplete;
  const groups = v2.querySelectorAll('[data-fault-link-index]');
  groups[0].querySelector<HTMLInputElement>('[aria-label="原失败证据 f1"]')!.click();
  groups[0].querySelector<HTMLInputElement>('[aria-label="复测证据 ok1"]')!.click();
  groups[1].querySelector<HTMLInputElement>('[aria-label="原失败证据 f2"]')!.click();
  groups[1].querySelector<HTMLInputElement>('[aria-label="复测证据 ok2"]')!.click();
  await v2.updateComplete;
  vi.mocked(investigationApi).mockResolvedValueOnce(record); await (v2 as any).submit();
  expect(lastBody().verification.evidenceIds.sort()).toEqual(['ok1', 'ok2']);
  expect(lastBody().verification.faultVerifications).toEqual([{ faultEvidenceIds: ['f1'], proofEvidenceIds: ['ok1'] }, { faultEvidenceIds: ['f2'], proofEvidenceIds: ['ok2'] }]);
});

it('R11-3 & R12-3: manages auto/manual observation windows, mismatch warnings, and explicit sync across fault links and top select', async () => {
  const v1 = await form();
  v1.evidence = [
    ev('fa', 'A 失败'), ev('fb', 'B 失败'),
    ev('p-other', 'P-other', { observedFrom: '2026-01-01T00:01:00.000Z', observedTo: '2026-01-01T00:02:00.000Z' }),
    ev('p-a', 'P-A', { observedFrom: '2026-01-01T00:04:00.000Z', observedTo: '2026-01-01T00:05:00.000Z' }),
    ev('p-b', 'P-B', { observedFrom: '2026-01-01T00:06:00.000Z', observedTo: '2026-01-01T00:07:00.000Z' }),
  ];
  v1.resultEvidenceIds = ['fa', 'fb']; (v1 as any).kind = 'close'; (v1 as any).problemStatus = 'resolved'; await v1.updateComplete;
  findBtn(v1, '添加故障关联').click(); findBtn(v1, '添加故障关联').click(); await v1.updateComplete;
  const groups = v1.querySelectorAll('[data-fault-link-index]');
  groups[0].querySelector<HTMLInputElement>('[aria-label="原失败证据 fa"]')!.click();
  groups[0].querySelector<HTMLInputElement>('[aria-label="复测证据 p-other"]')!.click();
  await v1.updateComplete;
  expect([(v1 as any).from, (v1 as any).to]).toEqual(['2026-01-01T00:01:00.000Z', '2026-01-01T00:02:00.000Z']);

  groups[0].querySelector<HTMLInputElement>('[aria-label="复测证据 p-other"]')!.click();
  groups[0].querySelector<HTMLInputElement>('[aria-label="复测证据 p-a"]')!.click();
  groups[1].querySelector<HTMLInputElement>('[aria-label="原失败证据 fb"]')!.click();
  groups[1].querySelector<HTMLInputElement>('[aria-label="复测证据 p-b"]')!.click();
  await v1.updateComplete;
  expect([(v1 as any).from, (v1 as any).to]).toEqual(['2026-01-01T00:04:00.000Z', '2026-01-01T00:05:00.000Z']);

  const fromInput = v1.querySelector<HTMLInputElement>('input[aria-label="观察开始时间"]')!;
  fromInput.value = '2026-01-01T00:01:00.000'; fromInput.dispatchEvent(new Event('input')); await v1.updateComplete;
  expect(v1.querySelector('[role=status]')?.textContent).toContain('未被所选复测证据的观测时段覆盖');
  vi.mocked(investigationApi).mockRejectedValueOnce(new InvestigationApiError(400, 'INVESTIGATION_INPUT_INVALID', '时间窗口不匹配'));
  await (v1 as any).submit(); await v1.updateComplete;
  expect((v1 as any).faultLinks).toHaveLength(2);
  expect(v1.querySelector('[role=alert]')?.textContent).toContain('时间窗口不匹配');
  findBtn(v1, '同步所选证据窗口').click(); await v1.updateComplete;
  expect([(v1 as any).from, (v1 as any).to]).toEqual(['2026-01-01T00:04:00.000Z', '2026-01-01T00:05:00.000Z']);

  for (let rm = [...v1.querySelectorAll('button')].find(b => b.textContent?.trim() === '移除'); rm; rm = [...v1.querySelectorAll('button')].find(b => b.textContent?.trim() === '移除')) {
    rm.click(); await v1.updateComplete;
  }
  expect([(v1 as any).from, (v1 as any).to]).toEqual(['', '']);
  v1.remove();

  // R12-3: top select preserves manual window, warns, submits manual window, and syncs
  const v2 = await form();
  v2.evidence = [
    ev('f-text', '原文失败', { failureReceipt: true }), ev('f-struct', '结构化失败', { failureReceipt: true }),
    ev('p1', 'P1', { observedFrom: '2026-01-01T00:01:00.000Z', observedTo: '2026-01-01T00:05:00.000Z', collectedAt: '2026-01-01T00:05:00.000Z', failureReceipt: false }),
    ev('p2', 'P2', { observedFrom: '2026-01-01T00:10:00.000Z', observedTo: '2026-01-01T00:15:00.000Z', collectedAt: '2026-01-01T00:15:00.000Z', failureReceipt: false }),
  ];
  v2.resultEvidenceIds = ['f-text', 'f-struct']; (v2 as any).kind = 'recovery'; await v2.updateComplete;
  const topSel = v2.querySelector<HTMLSelectElement>('[aria-label="验证证据"]')!;
  topSel.value = 'p1'; topSel.dispatchEvent(new Event('change')); await v2.updateComplete;
  expect([(v2 as any).from, (v2 as any).to]).toEqual(['2026-01-01T00:01:00.000Z', '2026-01-01T00:05:00.000Z']);

  const localFmt = (iso: string) => { const d = new Date(iso); return new Date(+d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 23); };
  const wFrom = '2026-01-01T00:02:00.000Z', wTo = '2026-01-01T00:03:00.000Z';
  const fi = v2.querySelector<HTMLInputElement>('input[aria-label="观察开始时间"]')!; fi.value = localFmt(wFrom); fi.dispatchEvent(new Event('input'));
  const ti = v2.querySelector<HTMLInputElement>('input[aria-label="观察结束时间"]')!; ti.value = localFmt(wTo); ti.dispatchEvent(new Event('input'));
  await v2.updateComplete;

  topSel.value = 'p2'; topSel.dispatchEvent(new Event('change')); await v2.updateComplete;
  expect([new Date((v2 as any).from).toISOString(), new Date((v2 as any).to).toISOString()]).toEqual([wFrom, wTo]);
  expect(v2.querySelector('[role=status]')?.textContent).toContain('未被所选复测证据的观测时段覆盖');

  vi.mocked(investigationApi).mockRejectedValueOnce(new InvestigationApiError(400, 'INVESTIGATION_INPUT_INVALID', '观测窗口越界'));
  await (v2 as any).submit(); await v2.updateComplete;
  expect(lastBody().verification).toMatchObject({ evidenceIds: ['p2'], from: wFrom, to: wTo });
  expect(v2.querySelector('[role=alert]')?.textContent).toContain('观测窗口越界');

  findBtn(v2, '同步所选证据窗口').click(); await v2.updateComplete;
  expect([(v2 as any).from, (v2 as any).to]).toEqual(['2026-01-01T00:10:00.000Z', '2026-01-01T00:15:00.000Z']);
  expect(v2.querySelector('[role=status]')).toBeNull();
});

it('R11-4, R12-4, R13-3: filters fault vs proof candidates across expired, unreferenced, and successful receipts', async () => {
  // Expired evidence excluded from proof selection
  const v0 = await form();
  v0.evidence = [ev('f-expired', '已过期失败', { expiresAt: pastIso(), status: 'expired', failureReceipt: true }), ev('p-valid', '有效复测', { observedFrom: '2026-01-01T00:02:00.000Z', observedTo: '2026-01-01T00:05:00.000Z' })];
  v0.resultEvidenceIds = ['f-expired']; (v0 as any).kind = 'recovery'; await v0.updateComplete;
  findBtn(v0, '添加故障关联').click(); await v0.updateComplete;
  expect(v0.querySelector('[aria-label="验证证据"] option[value="f-expired"]')).toBeNull();
  expect(v0.querySelector('[aria-label="复测证据 f-expired"]')).toBeNull();
  expect(v0.querySelector('[aria-label="复测证据 p-valid"]')).not.toBeNull();
  v0.remove();

  // R11-4: zero fault candidates on unreferenced result & clears drafts on result switch
  const v1 = await form();
  v1.evidence = Array.from({ length: 5 }, (_, i) => ev(`hist-${i + 1}`, `V1 #${i + 1}`));
  const switchRes = async (id: string, ver: number, ids: string[]) => {
    vi.mocked(investigationApi).mockResolvedValueOnce({ items: [], nextBefore: null });
    Object.assign(v1, { resultId: id, resultVersion: ver, resultEvidenceIds: ids });
    await v1.updateComplete; await Promise.resolve(); (v1 as any).kind = 'recovery'; await v1.updateComplete;
  };
  await switchRes('result-two', 2, []);
  expect(v1.textContent).toContain('当前结果没有可关联的原失败证据');
  expect(findBtn(v1, '添加故障关联').disabled).toBe(true);
  expect(v1.querySelector('[aria-label="原失败证据 hist-1"]')).toBeNull();

  await switchRes('result-three', 3, ['hist-1']);
  expect(findBtn(v1, '添加故障关联').disabled).toBe(false);
  findBtn(v1, '添加故障关联').click(); await v1.updateComplete;
  expect(v1.querySelector('[aria-label="原失败证据 hist-1"]')).not.toBeNull();

  await switchRes('result-four', 4, []);
  expect(v1.querySelectorAll('[data-fault-link-index]')).toHaveLength(0);
  (v1 as any).kind = 'close'; (v1 as any).problemStatus = 'unconfirmed'; await v1.updateComplete;
  vi.mocked(investigationApi).mockResolvedValueOnce(record); await (v1 as any).submit();
  expect(lastBody()).toMatchObject({ kind: 'close', lifecycle: 'closed', problemStatus: 'unconfirmed' });
  v1.remove();

  // R12-4 & R13-3: successful receipts excluded from fault candidates, empty group kept on parent rerender, expired items excluded from both
  const v2 = await form();
  const baseEv = [
    ev('f-text', 'A 原文失败', { failureReceipt: true }),
    ev('f-struct', 'A 结构化失败', { failureReceipt: true }),
    ev('p-a', 'P-A 有效复测', { observedFrom: '2026-01-01T00:03:00.000Z', observedTo: '2026-01-01T00:04:00.000Z', failureReceipt: false }),
  ];
  v2.evidence = [...baseEv, ev('s-c', 'C 成功回执 settled', { observedFrom: '2026-01-01T00:01:00.000Z', observedTo: '2026-01-01T00:02:00.000Z', failureReceipt: false })];
  v2.resultEvidenceIds = ['f-text', 'f-struct', 's-c']; (v2 as any).kind = 'recovery'; await v2.updateComplete;
  findBtn(v2, '添加故障关联').click(); await v2.updateComplete;
  v2.resultEvidenceIds = ['f-text', 'f-struct', 's-c']; await v2.updateComplete;
  expect(v2.querySelectorAll('[data-fault-link-index]')).toHaveLength(1);
  expect(v2.querySelector('[aria-label="原失败证据 s-c"]')).toBeNull();
  expect(v2.querySelector('[aria-label="复测证据 s-c"]')).not.toBeNull();

  v2.evidence = [
    ...baseEv,
    ev('s-c', 'C 成功回执已过期', { expiresAt: pastIso(), status: 'expired', failureReceipt: false }),
    ev('s-c-unclassified', '历史缺分类已过期回执', { expiresAt: pastIso(), status: 'expired' }),
  ];
  v2.resultEvidenceIds = ['f-text', 'f-struct', 's-c', 's-c-unclassified']; await v2.updateComplete;
  for (const id of ['s-c', 's-c-unclassified']) {
    expect(v2.querySelector(`[aria-label="原失败证据 ${id}"]`)).toBeNull();
    expect(v2.querySelector(`[aria-label="复测证据 ${id}"]`)).toBeNull();
  }
  expect(v2.querySelector('[aria-label="原失败证据 f-text"]')).not.toBeNull();
  expect(v2.querySelector('[aria-label="复测证据 p-a"]')).not.toBeNull();
});

it('auto-prefills recovery close from Tab-2 retest and supports no-result PATCH close', async () => {
  vi.mocked(investigationApi).mockResolvedValueOnce({ items: [], nextBefore: null });
  const v1 = new InvestigationFeedback();
  Object.assign(v1, {
    investigationId: 'one', resultId: 'result-one', resultVersion: 1, investigationVersion: 5,
    evidence: [ev('ev-retest-1', '复测恢复采样', { source: 'retest', observedFrom: '2026-12-15T01:00:00.000Z', observedTo: '2026-12-15T01:05:00.000Z' })],
    prefill: { token: 1, kind: 'close', problemStatus: 'resolved', evidenceId: 'ev-retest-1', from: '2026-12-15T01:00:00.000Z', to: '2026-12-15T01:05:00.000Z', disposalOperationId: 'op-sql-77' },
  });
  document.body.append(v1); await v1.updateComplete; await Promise.resolve(); await v1.updateComplete;
  expect([(v1 as any).kind, (v1 as any).problemStatus]).toEqual(['close', 'resolved']);
  expect(v1.querySelector<HTMLSelectElement>('[aria-label="验证证据"]')?.value).toBe('ev-retest-1');
  expect(v1.querySelector<HTMLInputElement>('[aria-label="验证方法"]')?.value).toContain('op-sql-77');
  expect(v1.querySelector('textarea')?.value).toContain('ev-retest-1');
  vi.mocked(investigationApi).mockResolvedValueOnce(record); await (v1 as any).submit();
  expect(lastBody()).toMatchObject({ kind: 'close', problemStatus: 'resolved', expectedVersion: 5, verification: { evidenceIds: ['ev-retest-1'], from: '2026-12-15T01:00:00.000Z', to: '2026-12-15T01:05:00.000Z' } });
  v1.remove();

  // Direct PATCH close without result
  vi.mocked(investigationApi).mockResolvedValueOnce({ items: [], nextBefore: null });
  const v2 = new InvestigationFeedback();
  Object.assign(v2, { investigationId: 'no-result-inv', resultId: '', resultVersion: 0, investigationVersion: 3 });
  document.body.append(v2); await v2.updateComplete; await Promise.resolve(); await v2.updateComplete;
  (v2 as any).kind = 'close'; (v2 as any).problemStatus = 'resolved'; await v2.updateComplete;
  const before = vi.mocked(investigationApi).mock.calls.length;
  await (v2 as any).submit(); await v2.updateComplete;
  expect(vi.mocked(investigationApi).mock.calls.length).toBe(before);
  expect(v2.querySelector('[role=alert]')?.textContent).toContain('尚无已保存分析结果');

  (v2 as any).problemStatus = 'unconfirmed'; await v2.updateComplete;
  vi.mocked(investigationApi).mockResolvedValueOnce({ id: 'no-result-inv', version: 4, lifecycle: 'closed' });
  await (v2 as any).submit();
  const lastCall = vi.mocked(investigationApi).mock.calls.at(-1)!;
  expect(lastCall[0]).toBe('/no-result-inv');
  expect(lastCall[1]?.method).toBe('PATCH');
  expect(JSON.parse(String(lastCall[1]?.body))).toEqual({ expectedVersion: 3, lifecycle: 'closed' });
});
