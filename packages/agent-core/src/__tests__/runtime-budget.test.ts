import { afterEach, expect, it, vi } from 'vitest';
import { AgentRunner, NoopHook } from '../runner.js';
import { ToolRegistry } from '../tool-registry.js';
import type { AgentRunSpec, LLMProvider, LLMResponse } from '../types.js';
import { RecoveryPolicy } from '../runtime/recovery-policy.js';
import { ContextManager } from '../runtime/context-manager.js';
import { reserveChildBudget } from '../runtime/budget.js';
import { deferred, makeProvider, makeReply, makeRunSpec, makeTool, makeToolReply, StreamingHook } from './test-helpers.js';

const ok = makeReply('Complete.', { usage: { prompt_tokens: 100, completion_tokens: 10, cached_tokens: 80 } });
const call = (n = 0): LLMResponse => makeToolReply([{ id: `t${n}`, name: 'read', arguments: { n } }], { usage: ok.usage });
function spec(extra: Partial<AgentRunSpec> = {}): AgentRunSpec {
  const tools = new ToolRegistry();
  tools.register(makeTool('read', async args => args.n));
  return makeRunSpec({
    initialMessages: [{ role: 'user', content: 'Inspect resources.' }], tools, maxIterations: 200,
    contextWindowTokens: 200_000, maxTokens: 4096,
    budgetLimits: { maxToolCalls: 500, maxProviderAttempts: 600, maxTotalTokens: 1_000_000, maxNoProgressSteps: 12 }, ...extra,
  });
}
const prov = (chat: LLMProvider['chat']) => makeProvider({ chat });

afterEach(() => { vi.useRealTimers(); });

it('handles BigInt/circular/undefined results (#MAX-470), long timed runs, deadlines, and tool/model caps', async () => {
  const cycle: Record<string, unknown> = { value: 2 }; cycle.self = cycle;
  const vals = [1n, cycle, undefined], c1 = spec();
  c1.tools.register(makeTool('read', async a => vals[Number(a.n)]));
  let i1 = 0;
  const r1 = await new AgentRunner(prov(async () => i1 < vals.length ? call(i1++) : ok)).run(c1);
  expect([r1.stopReason, r1.runtimeState!.progressEvidence?.length, r1.messages.filter(m => m.role === 'tool').length]).toEqual(['completed', 3, 3]);
  expect(r1.runtimeState).toMatchObject({ toolCalls: 3, noProgressSteps: 1 });
  expect(() => JSON.stringify(r1)).not.toThrow();

  // 45 steps across 130s without run deadline + explicit deadline persisted across resume
  vi.useFakeTimers();
  let i2 = 0;
  const chat2 = vi.fn(async () => { await new Promise(r => setTimeout(r, 130_000 / 45)); return ++i2 < 45 ? call(i2) : ok; });
  const run2 = new AgentRunner(prov(chat2)).run(spec());
  await vi.advanceTimersByTimeAsync(130_100);
  const r2 = await run2;
  expect([r2.stopReason, r2.usage, vi.getTimerCount()]).toEqual(['completed', { prompt_tokens: 4500, completion_tokens: 450, cached_tokens: 3600 }, 0]);
  expect(r2.runtimeState).toMatchObject({ modelSteps: 45, toolCalls: 44, providerAttempts: 45, unknownRequests: 0, reservedTokens: 0 });

  let aborted = false; const cps: any[] = [];
  const chat3 = vi.fn(async (_m, _t, o) => new Promise<LLMResponse>((_, rej) => o?.signal?.addEventListener('abort', () => { aborted = true; rej(o.signal!.reason); })));
  const run3 = new AgentRunner(prov(chat3)).run(spec({ runTimeoutMs: 5000, checkpointCallback: async c => { cps.push(c); } }));
  await vi.advanceTimersByTimeAsync(5001);
  expect([(await run3).resolution, aborted]).toEqual([expect.objectContaining({ kind: 'timed_out', reasonCode: 'RUN_DEADLINE' }), true]);
  expect([(await new AgentRunner(prov(chat3)).run(spec({ runTimeoutMs: 5000, resumeCheckpoint: cps.at(-1) }))).resolution?.reasonCode, chat3.mock.calls.length]).toEqual(['RUN_DEADLINE', 1]);
  vi.useRealTimers();

  // Over-budget batch rejected atomically; answer-only after last tool; model-step fuse
  const cBatch = spec(); cBatch.budgetLimits!.maxToolCalls = 1;
  const exBatch = vi.spyOn(cBatch.tools, 'execute');
  expect((await new AgentRunner(prov(async () => makeToolReply([...call(1).toolCalls, ...call(2).toolCalls], { usage: ok.usage }))).run(cBatch)).resolution?.reasonCode).toBe('MAX_TOOL_CALLS');
  expect(exBatch).not.toHaveBeenCalled();

  const cLast = spec(); cLast.budgetLimits!.maxToolCalls = 1; const reqs: any[] = [];
  const rLast = await new AgentRunner(prov(async (m, t) => { reqs.push({ m, t }); return reqs.length === 1 ? call() : ok; })).run(cLast);
  expect([rLast.stopReason, reqs[0].t.length, reqs[1].t, rLast.runtimeState?.toolCalls]).toEqual(['completed', 1, [], 1]);
  expect(reqs[1].m.some((m: any) => m.source === 'runtime' && String(m.content).includes('remainingToolCalls=0'))).toBe(true);

  let nStep = 0; const rStep = await new AgentRunner(prov(async () => call(nStep++))).run(spec({ maxIterations: 3 }));
  expect([rStep.resolution?.reasonCode, rStep.runtimeState?.modelSteps, (rStep.finalContent ?? '').includes('Emergency model-step fuse')]).toEqual(['MAX_MODEL_STEPS', 3, true]);
});

it.each([
  ['MAX_PROVIDER_ATTEMPTS', { maxProviderAttempts: 2 }, 2],
  ['MAX_TOOL_CALLS', { maxToolCalls: 2 }, 3],
  ['NO_PROGRESS', { maxNoProgressSteps: 2 }, 3],
] as const)('enforces %s while model text and tool heartbeat keep arriving', async (reason, limits, requests) => {
  const chat = vi.fn(async () => ({ ...call(), content: 'Working on it.' }));
  const config = spec({ loopGuardThreshold: 100 }); config.budgetLimits = { ...config.budgetLimits!, ...limits };
  expect([(await new AgentRunner(prov(chat)).run(config)).resolution?.reasonCode, chat.mock.calls.length]).toEqual([reason, requests]);
});

it('tracks token reservations, cached subset, real usage cap, semantic progress, injections, and recovery limits', async () => {
  // Unknown reservations preserved across restart
  const chatUnk = vi.fn(async () => ({ ...call(), usage: {} }));
  const r1 = await new AgentRunner(prov(chatUnk)).run(spec({ maxIterations: 2 }));
  expect(r1.runtimeState).toMatchObject({ reservedTokens: 400000, unknownRequests: 2 });
  const c2 = spec({ resumeCheckpoint: { runtime_state_v1: r1.runtimeState } }); c2.budgetLimits!.maxTotalTokens = 500_000;
  expect([(await new AgentRunner(prov(chatUnk)).run(c2)).resolution?.reasonCode, chatUnk.mock.calls.length]).toEqual(['TOKEN_BUDGET', 2]);

  // Cached tokens subset & real usage overflow check
  const c3 = spec(); c3.budgetLimits!.maxTotalTokens = 200000;
  expect((await new AgentRunner(prov(async () => ({ ...ok, usage: { prompt_tokens: 199904, completion_tokens: 96, cached_tokens: 199904 } }))).run(c3)).stopReason).toBe('completed');
  const rOver = await new AgentRunner(prov(async () => ({ ...ok, usage: { prompt_tokens: 1_000_001, completion_tokens: 1 } }))).run(spec());
  expect(rOver.resolution?.reasonCode).toBe('TOKEN_BUDGET');
  expect(rOver.messages).not.toContainEqual(expect.objectContaining({ content: ok.content, role: 'assistant' }));

  // Timestamp/request-id churn is not progress; distinct continuations & user injections ARE progress; restart unverified evidence isn't
  let idChurn = 0; const cChurn = spec({ loopGuardThreshold: 100 }); cChurn.budgetLimits!.maxNoProgressSteps = 2;
  cChurn.tools.register(makeTool('read', async () => ({ status: 'unchanged', timestamp: `2026-09-29T00:00:0${idChurn}Z`, 'request-id': `request-${idChurn++}` })));
  const chatChurn = vi.fn(async () => call());
  expect([(await new AgentRunner(prov(chatChurn)).run(cChurn)).resolution?.reasonCode, chatChurn.mock.calls.length]).toEqual(['NO_PROGRESS', 3]);

  const cont = [{ ...ok, content: 'First substantive section.', finishReason: 'length' as const }, { ...ok, content: 'Second distinct section.', finishReason: 'length' as const }, { ...ok, content: 'Final conclusion.' }];
  const cCont = spec(); cCont.budgetLimits!.maxNoProgressSteps = 2;
  const rCont = await new AgentRunner(prov(async () => cont.shift()!)).run(cCont);
  expect([rCont.stopReason, (rCont.finalContent ?? '').includes('Final conclusion.'), JSON.stringify(rCont.runtimeState).includes('First substantive section')]).toEqual(['completed', true, false]);
  expect(rCont.runtimeState?.progressKeyId).toMatch(/^[a-f0-9-]{36}$/);

  let inj = 0; const cInj = spec({ injectionCallback: async () => inj++ === 0 ? [{ role: 'user', content: 'Also include the rollback state.' }] : [] });
  cInj.budgetLimits!.maxNoProgressSteps = 1; const chatInj = vi.fn(async () => ok);
  const rInj = await new AgentRunner(prov(chatInj)).run(cInj);
  expect([rInj.stopReason, rInj.hadInjections, chatInj.mock.calls.length]).toEqual(['completed', true, 2]);

  const recUnv = new RecoveryPolicy(); Object.assign(recUnv.state, { modelSteps: 1, providerAttempts: 1, noProgressSteps: 1, progressKeyId: '00000000-0000-0000-0000-000000000000', progressEvidence: ['a'.repeat(64)] });
  const cUnv = spec({ resumeCheckpoint: { runtime_state_v1: recUnv.snapshot() } }); cUnv.budgetLimits!.maxNoProgressSteps = 2;
  const chatUnv = vi.fn(async () => call());
  const rUnv = await new AgentRunner(prov(chatUnv)).run(cUnv);
  expect([rUnv.resolution?.reasonCode, chatUnv.mock.calls.length, rUnv.runtimeState?.noProgressSteps]).toEqual(['NO_PROGRESS', 1, 2]);

  // Mixed restored recovery categories stay finite
  const recLim = new RecoveryPolicy(); recLim.state.modelSteps = 1; recLim.state.providerAttempts = 1;
  for (const k of ['empty', 'empty', 'continuation', 'continuation', 'continuation', 'stream', 'stream', 'repetition'] as const) recLim.consume(k);
  expect((await new AgentRunner(prov(async () => ({ ...ok, content: '' }))).run(spec({ resumeCheckpoint: { runtime_state_v1: recLim.snapshot() } }))).resolution?.reasonCode).toBe('RECOVERY_LIMIT');
});

it('enforces stream/idle timeouts, tool timeouts, child delegation reservations, and bounded request envelopes', async () => {
  // Stream idle vs wall-clock
  vi.useFakeTimers();
  for (const act of ['silent', 'heartbeat', 'content'] as const) {
    let ticker: ReturnType<typeof setInterval> | undefined;
    const mock = makeProvider({ chat: async () => ok, chatStream: async (_m, _t, cb, o) => new Promise((_, rej) => {
      if (act === 'heartbeat') ticker = setInterval(() => cb.onActivity?.(), 20);
      if (act === 'content') ticker = setInterval(() => { void cb.onContentDelta('real output'); }, 20);
      o?.signal?.addEventListener('abort', () => { clearInterval(ticker); rej(o.signal!.reason); });
    }) });
    const run = new AgentRunner(mock).run(spec({ hook: new StreamingHook(), llmTimeoutS: 0.1, streamIdleTimeoutS: 0.05 }));
    await vi.advanceTimersByTimeAsync(110);
    expect((await run).resolution?.reasonCode).toBe(act === 'content' ? 'MODEL_REQUEST_TIMEOUT' : 'MODEL_IDLE_TIMEOUT');
  }

  // Tool timeout retains settlement, blocks later tools, ignores late success + stricter tool timeout wins + abort guard
  const dTool = deferred<unknown>(); let aborted = false, settled = false;
  const cT1 = spec({ toolTimeoutMs: 50, onToolExecution: p => { p.then(() => { settled = true; }, () => { settled = true; }); } });
  cT1.tools.register(makeTool('read', async (_a, ctx) => { ctx?.signal?.addEventListener('abort', () => { aborted = true; }); return dTool.promise; }));
  const ex1 = vi.spyOn(cT1.tools, 'execute');
  const runT1 = new AgentRunner(prov(async () => makeToolReply([...call(1).toolCalls, ...call(2).toolCalls]))).run(cT1);
  await vi.advanceTimersByTimeAsync(51); const rT1 = await runT1;
  expect([rT1.resolution?.kind, rT1.resolution?.reasonCode, aborted, settled, ex1.mock.calls.length]).toEqual(['timed_out', 'TOOL_TIMEOUT', true, false, 1]);
  dTool.resolve('late success'); await vi.advanceTimersByTimeAsync(0);
  expect([settled, JSON.stringify(rT1.messages).includes('late success'), vi.getTimerCount()]).toEqual([true, false, 0]);

  const ctrl2 = new AbortController(), cT2 = spec({ signal: ctrl2.signal, toolTimeoutMs: 100, onToolExecution: () => {} });
  const ex2 = vi.fn(async (_a, ctx) => new Promise((_, rej) => ctx.signal.addEventListener('abort', () => rej(ctx.signal.reason))));
  cT2.tools.register(makeTool('read', ex2, { timeoutMs: 10 }));
  const runT2 = new AgentRunner(prov(async () => makeToolReply([...call(1).toolCalls, ...call(2).toolCalls]))).run(cT2);
  await vi.advanceTimersByTimeAsync(11);
  expect([(await runT2).resolution?.reasonCode, ex2.mock.calls.length]).toEqual(['TOOL_TIMEOUT', 1]);
  ctrl2.abort();
  expect([(await new AgentRunner(prov(async () => call())).run(cT2)).stopReason, ex2.mock.calls.length]).toEqual(['cancelled', 1]);

  // Tool timeout during child admission blocks spawning after persistence returns
  const dChild = deferred(); let saved = false, children = 0, sChild = false;
  const cChild = spec({ toolTimeoutMs: 20, onToolExecution: p => { p.then(() => { sChild = true; }, () => { sChild = true; }); }, checkpointCallback: async p => { if ((p.runtime_state_v1 as any).delegated && !saved) { saved = true; await dChild.promise; } } });
  cChild.tools.register(makeTool('read', async () => { await reserveChildBudget({ maxIterations: 25, budgetLimits: cChild.budgetLimits }); children++; return 'spawned'; }));
  const runChild = new AgentRunner(prov(async () => call())).run(cChild);
  await vi.advanceTimersByTimeAsync(21); expect([(await runChild).resolution?.reasonCode, sChild]).toEqual(['TOOL_TIMEOUT', false]);
  dChild.resolve(); await vi.advanceTimersByTimeAsync(0); expect([sChild, children]).toEqual([true, 0]);
  vi.useRealTimers();

  // Concurrent child reservations durable & distinct from measured usage
  const cps: any[] = [], allocs: any[] = [];
  const cDel = spec({ checkpointCallback: async c => { cps.push(structuredClone(c)); } });
  cDel.tools.register(makeTool('read', async () => {
    const one = async () => { const a = await reserveChildBudget({ maxIterations: 25, budgetLimits: cDel.budgetLimits }); allocs.push(a); return 'ok'; };
    await Promise.all([one(), one()]);
    expect(cps.at(-1).runtime_state_v1.delegated.tokens).toBeGreaterThan(0);
    return 'allocated';
  }));
  let cCalls = 0; const rDel = await new AgentRunner(prov(async () => ++cCalls === 1 ? call() : ok)).run(cDel);
  expect([rDel.stopReason, allocs[0].budgetLimits.maxTotalTokens + allocs[1].budgetLimits.maxTotalTokens < 1_000_000 - 110, rDel.runtimeState?.delegated?.tokens, rDel.usage.prompt_tokens])
    .toEqual(['completed', true, allocs.reduce((s, a) => s + a.budgetLimits.maxTotalTokens, 0), 200]);
  expect(new RecoveryPolicy(rDel.runtimeState).snapshot().delegated).toEqual(rDel.runtimeState?.delegated);

  // Remaining-allowance bounded output + unknown reservation retention + bounded request reservation
  const recB = new RecoveryPolicy(); Object.assign(recB.state, { modelSteps: 3, providerAttempts: 6, toolCalls: 6, usage: { prompt_tokens: 15335, completion_tokens: 2674, cached_tokens: 4736 } });
  let adm: any;
  const cB = spec({ initialMessages: [{ role: 'user', content: 'x'.repeat(10000) }], tools: new ToolRegistry(), contextWindowTokens: 16000, maxIterations: 8, resumeCheckpoint: { runtime_state_v1: recB.snapshot() }, checkpointCallback: async c => { adm = c.runtime_state_v1; } });
  cB.budgetLimits!.maxTotalTokens = 32000;
  const chatB = vi.fn(async (m, _t, o) => {
    const inp = new ContextManager(cB).tokens(m);
    expect([o!.maxTokens! > 0, o!.maxTokens! < 4096, inp + o!.maxTokens! <= 32000 - 18009]).toEqual([true, true, true]);
    expect(adm).toMatchObject({ reservedTokens: 32000 - 18009, unknownRequests: 1, providerAttempts: 7 });
    return ok;
  });
  const rB = await new AgentRunner(prov(chatB)).run(cB);
  expect([chatB.mock.calls.length, rB.stopReason, cB.maxTokens, cB.budgetLimits!.maxTotalTokens]).toEqual([1, 'completed', 4096, 32000]);
  expect(rB.runtimeState).toMatchObject({ reservedTokens: 0, unknownRequests: 0 });

  const recU = new RecoveryPolicy(); recU.state.usage = { prompt_tokens: 18009, completion_tokens: 0 };
  const cU = spec({ initialMessages: [{ role: 'user', content: 'x'.repeat(10000) }], tools: new ToolRegistry(), contextWindowTokens: 16000, resumeCheckpoint: { runtime_state_v1: recU.snapshot() } });
  cU.budgetLimits!.maxTotalTokens = 32000; const chatU = vi.fn(async () => ({ ...ok, usage: {} }));
  const u1 = await new AgentRunner(prov(chatU)).run(cU);
  expect(u1.runtimeState).toMatchObject({ reservedTokens: 13991, unknownRequests: 1 });
  const u2 = await new AgentRunner(prov(chatU)).run({ ...cU, resumeCheckpoint: { runtime_state_v1: u1.runtimeState } });
  expect([u2.resolution?.reasonCode, chatU.mock.calls.length]).toEqual(['TOKEN_BUDGET', 1]);
  expect(u2.runtimeState).toMatchObject({ reservedTokens: 13991, unknownRequests: 1 });

  let admL: any;
  const cL = spec({ initialMessages: [{ role: 'user', content: 'x'.repeat(1000) }], tools: new ToolRegistry(), contextWindowTokens: 105120, contextBlockLimit: 100000, checkpointCallback: async c => { admL = c.runtime_state_v1; } });
  cL.budgetLimits!.maxTotalTokens = 1000000;
  const chatL = vi.fn(async (m, _t, o) => {
    const inp = new ContextManager(cL).tokens(m);
    expect([o!.maxTokens, admL.reservedTokens, admL.reservedTokens < 105120]).toEqual([4096, inp + 4096, true]);
    return ok;
  });
  const rL = await new AgentRunner(prov(chatL)).run(cL);
  expect([rL.stopReason, chatL.mock.calls.length, rL.runtimeState?.reservedTokens, rL.runtimeState?.unknownRequests]).toEqual(['completed', 1, 0, 0]);
});

it.each(['no-input-room', 'unsettled-usage', 'hook-growth'] as const)('remaining-budget admission fails closed for %s', async mode => {
  const rec = new RecoveryPolicy();
  rec.state.usage = { prompt_tokens: mode === 'no-input-room' ? 23000 : 18009, completion_tokens: 0 };
  if (mode === 'unsettled-usage') { rec.state.unknownRequests = 1; rec.state.reservedTokens = 1; rec.state.providerAttempts = 1; }
  const hook = new NoopHook();
  if (mode === 'hook-growth') hook.beforeIteration = async ctx => { ctx.messages.push({ role: 'user', content: 'extra '.repeat(20) }); };
  const c = spec({ initialMessages: [{ role: 'user', content: 'x'.repeat(10000) }], tools: new ToolRegistry(), hook, contextWindowTokens: 16000, resumeCheckpoint: { runtime_state_v1: rec.snapshot() } });
  c.budgetLimits!.maxTotalTokens = 32000; const chat = vi.fn(async () => ok);
  const res = await new AgentRunner(prov(chat)).run(c);
  expect([chat.mock.calls.length, res.resolution?.reasonCode]).toEqual([0, mode === 'hook-growth' ? 'CONTEXT_UNRECOVERABLE' : 'TOKEN_BUDGET']);
});
