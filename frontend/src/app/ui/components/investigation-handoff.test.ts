import { authFetch } from '../../../api/index.ts';
vi.mock('../../../api/index.ts', () => ({ authFetch: vi.fn() }));
import { afterEach, expect, it, vi } from 'vitest';
import { handoffText, InvestigationHandoff } from './investigation-handoff.ts';
import { deferred, jsonResponse } from '../../../testing/test-harness.ts';

afterEach(() => { document.body.replaceChildren(); vi.clearAllMocks(); });

const detail: any = { id: 'investigation', title: '服务调查', goal: '原绝对窗口的调查', version: 8, lifecycle: 'open', problemStatus: 'unconfirmed', resources: [{ type: 'server', id: 12 }] };
const result: any = {
  id: 'result', version: 3, runId: 'run',
  result: { createdAt: '2026-01-01T00:00:00Z', summary: '<script>未验证</script>', facts: [{ statement: '响应失败', evidenceIds: ['proof'] }], claims: [{ contradictingEvidenceIds: ['counter'] }], unresolvedQuestions: ['缺后续观测'], recommendations: [{ action: '读取后续观测' }] },
};
const fbRes = (version = 3, note = 'MARK-HUMAN-7') => jsonResponse({ items: [{ id: 'fb-1', createdAt: '2026-01-02', command: { kind: 'handling', resultVersion: version, note }, staleResult: false }], nextBefore: null });
const setClipboard = () => { const writeText = vi.fn(async () => {}); Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true }); return writeText; };

it('projects versioned facts, stale dispatch reconciliation, unified sources, clarification fallback, and safe XSS withdrawal', async () => {
  const txt = handoffText(detail, result);
  for (const s of ['结果 V3', 'proof', 'counter', '缺后续观测', '不作恢复证明']) expect(txt).toContain(s);
  expect(handoffText(detail)).toContain('暂无已保存结果');

  // Reconciles stale pre-request prose for dispatched / unknown dispatchStatus
  const stale: any = {
    id: 'res-r4', version: 1, runId: 'run-r4',
    result: {
      createdAt: '2026-12-01T00:00:00Z', summary: '执行前上下文预算校验未通过（模型请求未发送，本次未消耗模型额度）；请新建分支调查或精简历史线索后重试。',
      facts: [], claims: [], hypotheses: [], unresolvedQuestions: [],
      recommendations: [{ action: '此轮未向模型发起请求；请新建调查或减少历史上下文负担后再提交。', priority: 'medium' }],
      execution: { state: 'partial', stopReason: 'error', reasonCode: 'CONTEXT_UNRECOVERABLE', source: 'runtime', dispatchStatus: 'dispatched' },
    },
  };
  const tDisp = handoffText(detail, stale);
  expect(tDisp).toContain('此前已发生的模型调用与用量已按实结算');
  expect(tDisp).not.toMatch(/模型请求未发送|此轮未向模型发起请求/);
  const tUnk = handoffText(detail, { ...stale, result: { ...stale.result, execution: { ...stale.result.execution, dispatchStatus: 'unknown' }, provenance: { usageStatus: 'unavailable' } } });
  expect(tUnk).toContain('无法确认是否已发送模型请求'); expect(tUnk).not.toContain('模型请求未发送');

  // Unified HertzBeat & legacy sources + returnTo
  const tSrc = handoffText({ ...detail, sourceEventIds: [901], context: { hertzbeatEventIds: ['alert:77'] }, hertzBeatSource: { eventId: 'alert:42', returnTo: '/events?view=active&hertzbeat=alert:42', members: [{ id: 'alert:42', title: '连接数异常' }] } }, result);
  for (const s of ['告警 #42', '告警 #77', '#901', '/events?view=active&hertzbeat=alert:42']) expect(tSrc).toContain(s);

  // Clarification keeps prior valid conclusion (#1122) + XSS text escaping & withdrawal
  const clarification = { ...result, result: { ...result.result, summary: '现有证据不足。', facts: [], claims: [], hypotheses: [], recommendations: [], unresolvedQuestions: ['请补充告警发生时间。'], execution: { state: 'completed', reasonCode: 'INVESTIGATION_CLARIFICATION_ONLY' } } };
  const prior = { ...result, id: 'prior', version: 2, result: { ...result.result, summary: '上轮发现响应失败', execution: { state: 'completed', reasonCode: 'RUNTIME_RESPONSE_READY' } } };
  const view = new InvestigationHandoff();
  Object.assign(view, { detail, result: clarification, results: [prior, clarification] });
  document.body.append(view); await view.updateComplete;
  const draft = view.shadowRoot!.querySelector('pre')!;
  for (const s of ['待澄清事项：现有证据不足。', '请补充告警发生时间。', '最近一条有效结论见 V2：上轮发现响应失败']) expect(draft.textContent).toContain(s);
  expect(draft.textContent).not.toContain('当前判断（原结果）：现有证据不足。');
  view.result = prior; await view.updateComplete;
  expect(draft.textContent).not.toContain('最新有效结论另有 V3');

  view.result = result; await view.updateComplete;
  expect(view.shadowRoot!.querySelector('script')).toBeNull();
  expect(view.shadowRoot!.textContent).toContain('<script>');
  view.detail = undefined; view.result = undefined; await view.updateComplete;
  expect(view.shadowRoot!.textContent).not.toContain('响应失败');
});

it('lazy-reads references on demand, scopes supplements on copy, and handles switch/double/retry races', async () => {
  const api = vi.mocked(authFetch);
  api.mockImplementation(async u => jsonResponse(String(u).includes('/workflow')
    ? { receipts: [{ id: 'measure', kind: 'retest', version: 4, createdAt: '2026-01-01', conclusion: 'insufficient_evidence', gaps: ['缺观测'] }], nextBefore: null }
    : { items: [{ id: 'feedback', createdAt: '2026-01-01', command: { kind: 'rating', resultVersion: 1, note: '人工待核实' }, staleResult: true, staleVerification: true }], nextBefore: null }));
  const v0 = new InvestigationHandoff(); Object.assign(v0, { detail, result });
  document.body.append(v0); await v0.updateComplete;
  expect(api).not.toHaveBeenCalled();
  await (v0 as any).readReferences(); await v0.updateComplete;
  expect([api.mock.calls.length, api.mock.calls.every(([, i]) => !i?.method)]).toEqual([2, true]);
  expect(v0.shadowRoot!.textContent).toMatch(/缺观测.*人工待核实.*已失效|人工待核实.*已失效/s);
  v0.remove(); api.mockReset();

  // Scoped supplements & auto feedback load on default copy
  const v1: any = { ...result, id: 'res-1', version: 1, runId: 'run-1' };
  const v2: any = { ...result, id: 'res-2', version: 2, runId: 'run-2' };
  api.mockImplementation(async u => String(u).includes('/workflow') ? jsonResponse({ receipts: [], nextBefore: null }) : String(u).includes('/operations/') ? jsonResponse({ items: [], nextCursor: null }) : fbRes(2));
  const w1 = setClipboard();
  const c1 = new InvestigationHandoff();
  Object.assign(c1, { detail, result: v1, results: [v2, v1], historyMessages: [{ role: 'user', runId: 'run-1', content: '核实当前结果中的缺口：V1补充 MARK-SUPPLEMENT-1' }, { role: 'user', runId: 'run-2', content: '核实当前结果中的缺口：V2补充 MARK-SUPPLEMENT-22' }] });
  document.body.append(c1); await c1.updateComplete; expect(api).not.toHaveBeenCalled();
  await (c1 as any).copy();
  expect([api.mock.calls.length, w1.mock.calls.length]).toEqual([2, 1]);
  const copied1 = (w1.mock.calls[0] as unknown as [string])[0];
  expect(copied1).toContain('MARK-HUMAN-7'); expect(copied1).toContain('MARK-SUPPLEMENT-1'); expect(copied1).toContain('来源 V1');
  expect(copied1).not.toContain('MARK-SUPPLEMENT-22');
  c1.remove(); api.mockReset();

  // Version switch aborts clipboard write (defaultCopy_switch)
  const dSw = deferred<Response>();
  api.mockImplementation(async u => String(u).includes('/feedback') ? dSw.promise : jsonResponse(String(u).includes('/workflow') ? { receipts: [], nextBefore: null } : { items: [], nextCursor: null }));
  const w2 = setClipboard();
  const c2 = new InvestigationHandoff(); Object.assign(c2, { detail, result: v1, results: [v2, v1] });
  document.body.append(c2); await c2.updateComplete;
  const pSw = (c2 as any).copy(); c2.result = v2; await c2.updateComplete;
  dSw.resolve(fbRes(1)); await pSw;
  expect(w2).not.toHaveBeenCalled();
  c2.remove(); api.mockReset();

  // Deduplicates concurrent copy clicks (defaultCopy_double)
  const dDbl = deferred<Response>();
  api.mockImplementation(async u => String(u).includes('/feedback') ? dDbl.promise : jsonResponse(String(u).includes('/workflow') ? { receipts: [], nextBefore: null } : { items: [], nextCursor: null }));
  const w3 = setClipboard();
  const c3 = new InvestigationHandoff(); Object.assign(c3, { detail, result });
  document.body.append(c3); await c3.updateComplete;
  const first = (c3 as any).copy(); await c3.updateComplete;
  expect((c3.shadowRoot!.querySelector('.handoff-footer button') as HTMLButtonElement).disabled).toBe(true);
  const second = (c3 as any).copy();
  dDbl.resolve(fbRes(3)); await Promise.all([first, second]);
  expect([api.mock.calls.length, w3.mock.calls.length]).toEqual([2, 1]);
  expect((w3.mock.calls[0] as unknown as [string])[0]).toContain('MARK-HUMAN-7');
  c3.remove(); api.mockReset();

  // Retries failed reference read on next copy click (defaultCopy_retry)
  let fbCalls = 0;
  api.mockImplementation(async u => String(u).includes('/feedback')
    ? (++fbCalls === 1 ? jsonResponse({ error: 'UNAVAILABLE' }, 503) : fbRes(3))
    : jsonResponse(String(u).includes('/workflow') ? { receipts: [], nextBefore: null } : { items: [], nextCursor: null }));
  const w4 = setClipboard();
  const c4 = new InvestigationHandoff(); Object.assign(c4, { detail, result });
  document.body.append(c4); await c4.updateComplete;
  await (c4 as any).copy(); expect((w4.mock.calls[0] as unknown as [string])[0]).not.toContain('MARK-HUMAN-7');
  await (c4 as any).copy();
  expect([fbCalls, w4.mock.calls.length]).toEqual([2, 2]);
  expect((w4.mock.calls[1] as unknown as [string])[0]).toContain('MARK-HUMAN-7');
});
