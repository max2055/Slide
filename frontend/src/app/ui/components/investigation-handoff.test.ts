import {authFetch} from '../../../api/index.ts';
vi.mock('../../../api/index.ts',()=>({authFetch:vi.fn()}));
import {afterEach,expect,it,vi} from 'vitest';
import {handoffText, InvestigationHandoff} from './investigation-handoff.ts';
import './investigation-handoff.ts';
afterEach(()=>{document.body.replaceChildren();vi.clearAllMocks();});
const detail:any={id:'investigation',title:'服务调查',goal:'原绝对窗口的调查',version:8,lifecycle:'open',problemStatus:'unconfirmed',resources:[{type:'server',id:12}]};
const result:any={id:'result',version:3,runId:'run',result:{createdAt:'2026-01-01T00:00:00Z',summary:'<script>未验证</script>',facts:[{statement:'响应失败',evidenceIds:['proof']}],claims:[{contradictingEvidenceIds:['counter']}],unresolvedQuestions:['缺后续观测'],recommendations:[{action:'读取后续观测'}]}};
it('projects versioned facts, evidence, counterevidence and missing data without claiming recovery',()=>{
 const text=handoffText(detail,result);expect(text).toContain('结果 V3');expect(text).toContain('proof');expect(text).toContain('counter');expect(text).toContain('缺后续观测');expect(text).toContain('不作恢复证明');
 expect(handoffText(detail)).toContain('暂无已保存结果');
});
it('retains a completed clarification as a gap and names only an older conclusion as valid (#1122)', async () => {
  const clarification = { ...result, result: { ...result.result, summary: '现有证据不足。',
    facts: [], claims: [], hypotheses: [], recommendations: [], unresolvedQuestions: ['请补充告警发生时间。'],
    execution: { state: 'completed', reasonCode: 'INVESTIGATION_CLARIFICATION_ONLY' } } };
  const prior = { ...result, id: 'prior', version: 2, result: { ...result.result,
    summary: '上轮发现响应失败', execution: { state: 'completed', reasonCode: 'RUNTIME_RESPONSE_READY' } } };
  const view = new InvestigationHandoff();
  view.detail = detail; view.result = clarification; view.results = [prior, clarification];
  document.body.append(view);
  await view.updateComplete;
  const draft = view.shadowRoot!.querySelector('pre')!;
  expect(draft.textContent).toContain('待澄清事项：现有证据不足。');
  expect(draft.textContent).toContain('请补充告警发生时间。');
  expect(draft.textContent).toContain('最近一条有效结论见 V2：上轮发现响应失败');
  expect(draft.textContent).not.toContain('当前判断（原结果）：现有证据不足。');
  view.result = prior;
  await view.updateComplete;
  expect(draft.textContent).not.toContain('最新有效结论另有 V3');
});
it('renders untrusted summary as text and clears the projection when parent access is withdrawn',async()=>{
 const view=new InvestigationHandoff();view.detail=detail;view.result=result;document.body.append(view);await view.updateComplete;
 expect(view.shadowRoot!.querySelector('script')).toBeNull();expect(view.shadowRoot!.textContent).toContain('<script>');
 view.detail=undefined;view.result=undefined;await view.updateComplete;expect(view.shadowRoot!.textContent).not.toContain('响应失败');
});

it('reads action and feedback originals only on explicit request and marks partial/old records in the copied projection',async()=>{
 const api=vi.mocked(authFetch);api.mockImplementation(async url=>({ok:true,status:200,json:async()=>String(url).includes('/workflow')?{receipts:[{id:'measure',kind:'retest',version:4,createdAt:'2026-01-01',conclusion:'insufficient_evidence',gaps:['缺观测']}],nextBefore:null}:String(url).includes('/operations/')?{items:[{id:'plan',version:2,state:'pending_approval',content:{resultVersion:1},executions:[]}],nextCursor:'next'}:{items:[{id:'feedback',createdAt:'2026-01-01',command:{kind:'rating',resultVersion:1,note:'人工待核实'},staleResult:true}],nextBefore:null}} as Response));
 const view=new InvestigationHandoff();view.detail=detail;view.result=result;document.body.append(view);await view.updateComplete;
 expect(api).not.toHaveBeenCalled();await (view as any).readReferences();await view.updateComplete;
 expect(api).toHaveBeenCalledTimes(3);expect(api.mock.calls.every(([,init])=>!init?.method)).toBe(true);
 expect(view.shadowRoot!.textContent).toContain('旧结果计划');expect(view.shadowRoot!.textContent).toContain('存在未展开');
 expect(view.shadowRoot!.textContent).toContain('人工待核实');expect(view.shadowRoot!.querySelector('a')!.getAttribute('href')).toBe('/workbench?workspaceTab=actions&plan=plan');
});

it('scopes user supplements to selected version and loads human feedback automatically on default copy', async () => {
  const api = vi.mocked(authFetch);
  api.mockImplementation(async url => ({
    ok: true, status: 200,
    json: async () => String(url).includes('/workflow')
      ? { receipts: [], nextBefore: null }
      : String(url).includes('/operations/')
        ? { items: [], nextCursor: null }
        : { items: [{ id: 'fb-1', createdAt: '2026-01-02', command: { kind: 'handling', resultVersion: 2, note: 'MARK-HUMAN-7' }, staleResult: false }], nextBefore: null },
  } as Response));
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

  const v1: any = { ...result, id: 'res-1', version: 1, runId: 'run-1' };
  const v2: any = { ...result, id: 'res-2', version: 2, runId: 'run-2' };
  const view = new InvestigationHandoff();
  view.detail = detail;
  view.result = v1;
  view.results = [v2, v1];
  view.historyMessages = [
    { role: 'user', runId: 'run-1', content: '核实当前结果中的缺口：V1补充 MARK-SUPPLEMENT-1' },
    { role: 'user', runId: 'run-2', content: '核实当前结果中的缺口：V2补充 MARK-SUPPLEMENT-22' },
  ];
  document.body.append(view);
  await view.updateComplete;
  expect(api).not.toHaveBeenCalled();

  await (view as any).copy();
  expect(api).toHaveBeenCalledTimes(3);
  expect(writeText).toHaveBeenCalledTimes(1);
  const copied = (writeText.mock.calls[0] as unknown as [string])[0];
  expect(copied).toContain('MARK-HUMAN-7');
  expect(copied).toContain('MARK-SUPPLEMENT-1');
  expect(copied).toContain('来源 V1');
  expect(copied).not.toContain('MARK-SUPPLEMENT-22');
});

it('aborts clipboard write when switching result version while default copy is in flight (defaultCopy_switch)', async () => {
  const api = vi.mocked(authFetch);
  let resolveFeedback!: (res: Response) => void;
  api.mockImplementation(async url => {
    if (String(url).includes('/feedback')) {
      return new Promise<Response>(resolve => { resolveFeedback = resolve; });
    }
    return {
      ok: true, status: 200,
      json: async () => String(url).includes('/workflow') ? { receipts: [], nextBefore: null } : { items: [], nextCursor: null },
    } as Response;
  });
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

  const v1: any = { ...result, id: 'res-1', version: 1, runId: 'run-1' };
  const v2: any = { ...result, id: 'res-2', version: 2, runId: 'run-2' };
  const view = new InvestigationHandoff();
  view.detail = detail;
  view.result = v1;
  view.results = [v2, v1];
  document.body.append(view);
  await view.updateComplete;

  const copyPromise = (view as any).copy();
  // Switch to V2 before V1's references finish loading.
  view.result = v2;
  await view.updateComplete;
  resolveFeedback({
    ok: true, status: 200,
    json: async () => ({ items: [{ id: 'fb-1', createdAt: '2026-01-02', command: { kind: 'handling', resultVersion: 1, note: 'MARK-HUMAN-7' }, staleResult: false }], nextBefore: null }),
  } as Response);
  await copyPromise;

  expect(writeText).not.toHaveBeenCalled();
});

it('deduplicates concurrent default copy clicks and avoids premature incomplete clipboard write (defaultCopy_double)', async () => {
  const api = vi.mocked(authFetch);
  let resolveFeedback!: (res: Response) => void;
  api.mockImplementation(async url => {
    if (String(url).includes('/feedback')) {
      return new Promise<Response>(resolve => { resolveFeedback = resolve; });
    }
    return {
      ok: true, status: 200,
      json: async () => String(url).includes('/workflow') ? { receipts: [], nextBefore: null } : { items: [], nextCursor: null },
    } as Response;
  });
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

  const view = new InvestigationHandoff();
  view.detail = detail;
  view.result = result;
  document.body.append(view);
  await view.updateComplete;

  const first = (view as any).copy();
  await view.updateComplete;
  const copyBtn = view.shadowRoot!.querySelector('.handoff-footer button') as HTMLButtonElement;
  expect(copyBtn).not.toBeNull();
  expect(copyBtn.disabled).toBe(true);
  const second = (view as any).copy();

  resolveFeedback({
    ok: true, status: 200,
    json: async () => ({ items: [{ id: 'fb-1', createdAt: '2026-01-02', command: { kind: 'handling', resultVersion: 3, note: 'MARK-HUMAN-7' }, staleResult: false }], nextBefore: null }),
  } as Response);
  await Promise.all([first, second]);

  expect(api).toHaveBeenCalledTimes(3);
  expect(writeText).toHaveBeenCalledTimes(1);
  expect((writeText.mock.calls[0] as unknown as [string])[0]).toContain('MARK-HUMAN-7');
});

it('retries failed reference read on a subsequent default copy click (defaultCopy_retry)', async () => {
  const api = vi.mocked(authFetch);
  let feedbackCalls = 0;
  api.mockImplementation(async url => {
    if (String(url).includes('/feedback')) {
      feedbackCalls += 1;
      if (feedbackCalls === 1) {
        return { ok: false, status: 503, json: async () => ({ error: 'UNAVAILABLE' }) } as Response;
      }
      return {
        ok: true, status: 200,
        json: async () => ({ items: [{ id: 'fb-1', createdAt: '2026-01-02', command: { kind: 'handling', resultVersion: 3, note: 'MARK-HUMAN-7' }, staleResult: false }], nextBefore: null }),
      } as Response;
    }
    return {
      ok: true, status: 200,
      json: async () => String(url).includes('/workflow') ? { receipts: [], nextBefore: null } : { items: [], nextCursor: null },
    } as Response;
  });
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

  const view = new InvestigationHandoff();
  view.detail = detail;
  view.result = result;
  document.body.append(view);
  await view.updateComplete;

  await (view as any).copy();
  expect(writeText).toHaveBeenCalledTimes(1);
  expect((writeText.mock.calls[0] as unknown as [string])[0]).not.toContain('MARK-HUMAN-7');

  await (view as any).copy();
  expect(feedbackCalls).toBe(2);
  expect(writeText).toHaveBeenCalledTimes(2);
  expect((writeText.mock.calls[1] as unknown as [string])[0]).toContain('MARK-HUMAN-7');
});

it('reconciles stale pre-request prose in handoffText when execution.dispatchStatus is dispatched', () => {
  const staleDispatched: any = {
    id: 'res-r4', version: 1, runId: 'run-r4',
    result: {
      createdAt: '2026-12-01T00:00:00Z',
      summary: '执行前上下文预算校验未通过（模型请求未发送，本次未消耗模型额度）；请新建分支调查或精简历史线索后重试。',
      facts: [], claims: [], hypotheses: [], unresolvedQuestions: [],
      recommendations: [{ action: '此轮未向模型发起请求；请新建调查或减少历史上下文负担后再提交。', priority: 'medium' }],
      execution: { state: 'partial', stopReason: 'error', reasonCode: 'CONTEXT_UNRECOVERABLE', source: 'runtime', dispatchStatus: 'dispatched' },
    },
  };
  const text = handoffText(detail, staleDispatched);
  expect(text).toContain('此前已发生的模型调用与用量已按实结算');
  expect(text).not.toContain('模型请求未发送');
  expect(text).not.toContain('此轮未向模型发起请求');

  const staleMissingExec: any = {
    ...staleDispatched,
    result: {
      ...staleDispatched.result,
      execution: { ...staleDispatched.result.execution, dispatchStatus: 'unknown' },
      provenance: { usageStatus: 'unavailable' },
    },
  };
  const missingText = handoffText(detail, staleMissingExec);
  expect(missingText).toContain('无法确认是否已发送模型请求');
  expect(missingText).not.toContain('模型请求未发送');
});

it('includes unified HertzBeat and legacy source events plus safe returnTo in handoffText', () => {
  const withSources: any = {
    ...detail,
    sourceEventIds: [901],
    context: { hertzbeatEventIds: ['alert:77'] },
    hertzBeatSource: {
      eventId: 'alert:42',
      returnTo: '/events?view=active&hertzbeat=alert:42',
      members: [{ id: 'alert:42', title: '连接数异常' }],
    },
  };
  const text = handoffText(withSources, result);
  expect(text).toContain('告警 #42');
  expect(text).toContain('告警 #77');
  expect(text).toContain('#901');
  expect(text).toContain('/events?view=active&hertzbeat=alert:42');
});

it('skips action-plan API and avoids generic 404 alert when canViewActions is false (#1162)', async () => {
  const api = vi.mocked(authFetch);
  api.mockImplementation(async url => {
    if (String(url).includes('/operations/actions/plans')) {
      return { ok: false, status: 404, json: async () => ({ error: 'OPERATIONS_NOT_FOUND' }) } as Response;
    }
    return {
      ok: true, status: 200,
      json: async () => String(url).includes('/workflow')
        ? { receipts: [], nextBefore: null }
        : { items: [{ id: 'fb-1', createdAt: '2026-01-02', command: { kind: 'handling', resultVersion: 3, note: '已复核复测结果' }, staleResult: false }], nextBefore: null },
    } as Response;
  });

  const view = new InvestigationHandoff();
  view.detail = detail;
  view.result = result;
  view.embedded = true;
  view.autoLoad = true;
  view.canViewActions = false;
  document.body.append(view);
  await view.updateComplete;
  await vi.waitFor(() => expect(view.shadowRoot!.querySelector('pre')?.textContent).toContain('已复核复测结果'));

  expect(api.mock.calls.some(call => String(call[0]).includes('/operations/actions/plans'))).toBe(false);
  expect(view.shadowRoot!.textContent).toContain('当前账号无历史行动查看权限');
  expect(view.shadowRoot!.textContent).not.toContain('记录不可访问');
  expect(view.shadowRoot!.querySelector('pre')?.textContent).toContain('当前账号无历史行动查看权限');
});
