import { afterEach, expect, it, vi } from 'vitest';
import { AgentRuntime } from '../runtime/agent-runtime.js';
import { ModelStep } from '../runtime/model-step.js';
import { RecoveryPolicy } from '../runtime/recovery-policy.js';
import { AgentRunner } from '../runner.js';
import type { AgentHookContext, AgentRunSpec, LLMProvider } from '../types.js';
import { makeProvider, makeReply, makeRunSpec, StreamingHook } from './test-helpers.js';

const maxDelay = 2_147_483_647;
const response = makeReply('Done.');
function fixture(extra: Partial<AgentRunSpec> = {}) {
  const chat = vi.fn<LLMProvider['chat']>(async () => response);
  const provider = makeProvider({ chat, chatStream: (m, t, _c, o) => chat(m, t, o) });
  const spec = makeRunSpec({ initialMessages: [], maxIterations: 1, ...extra });
  const context: AgentHookContext = { iteration: 0, messages: [], response: null, usage: {}, toolCalls: [], toolResults: [], toolEvents: [], streamedContent: false, streamedReasoning: false, finalContent: null, stopReason: null, error: null };
  return { chat, provider, spec, request: () => new ModelStep(provider).request(spec, [], spec.hook, context) };
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it('validates runTimeoutMs & restored deadlines (#453), arms bounded timers, and preserves expired deadlines', async () => {
  for (const runTimeoutMs of [maxDelay + 1, 3_000_000_000, Number.MAX_SAFE_INTEGER, Infinity, NaN, 0, -1, 1.5]) {
    const f = fixture({ runTimeoutMs });
    await expect(new AgentRuntime(() => f.provider, { runTool: vi.fn() }).run(f.spec)).rejects.toMatchObject({ code: 'INVALID_POLICY' });
    expect(f.chat).not.toHaveBeenCalled();
  }
  const rem = new RecoveryPolicy().snapshot(); rem.deadlineAt = Date.now() + 3_000_000_000;
  const fRem = fixture({ resumeCheckpoint: { runtime_state_v1: rem } });
  await expect(new AgentRuntime(() => fRem.provider, { runTool: vi.fn() }).run(fRem.spec)).rejects.toMatchObject({ code: 'INVALID_POLICY' });
  expect(fRem.chat).not.toHaveBeenCalled();
  expect((await new AgentRunner(fixture().provider).run(fixture({ runTimeoutMs: 1000, resumeCheckpoint: { runtime_state_v1: rem } }).spec)).stopReason).toBe('completed');

  const native = globalThis.setTimeout, armed: number[] = [];
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((...args: Parameters<typeof setTimeout>) => {
    const timer = native(...args); armed.push((timer as unknown as { _idleTimeout: number })._idleTimeout); return timer;
  }) as typeof setTimeout);
  expect((await new AgentRunner(fixture().provider).run(fixture({ runTimeoutMs: maxDelay }).spec)).stopReason).toBe('completed');
  expect([armed.some(d => d > maxDelay - 1000), armed.every(d => d > 1 && d <= maxDelay)]).toEqual([true, true]);
  vi.restoreAllMocks();

  vi.useFakeTimers();
  expect([(await new AgentRunner(fixture().provider).run(fixture({ runTimeoutMs: maxDelay }).spec)).stopReason, vi.getTimerCount()]).toEqual(['completed', 0]);
  const fExp = fixture({ runTimeoutMs: 100, llmTimeoutS: 1 }); fExp.chat.mockImplementation(() => new Promise(() => {}));
  const pExp = new AgentRunner(fExp.provider).run(fExp.spec);
  await vi.advanceTimersByTimeAsync(101);
  const first = await pExp;
  const next = await new AgentRunner(fExp.provider).run({ ...fExp.spec, resumeCheckpoint: { runtime_state_v1: first.runtimeState } });
  expect([first.resolution?.reasonCode, next.resolution?.reasonCode, fExp.chat.mock.calls.length, vi.getTimerCount()]).toEqual(['RUN_DEADLINE', 'RUN_DEADLINE', 1, 0]);
});

it('validates SLIDE_LLM_TIMEOUT_S and caller llmTimeoutS (#690), including default 300s timer and streaming guard', async () => {
  for (const val of ['abc', '', ' ', '300seconds', 'Infinity', 'NaN', '0', '-1', '1e309', '2147483.648']) {
    vi.stubEnv('SLIDE_LLM_TIMEOUT_S', val); const f = fixture();
    await expect(f.request()).rejects.toMatchObject({ code: 'INVALID_POLICY' }); expect(f.chat).not.toHaveBeenCalled();
  }
  vi.unstubAllEnvs();
  for (const llmTimeoutS of [NaN, Infinity, 0, -1, maxDelay / 1000 + 0.001]) {
    const f = fixture({ llmTimeoutS });
    await expect(f.request()).rejects.toMatchObject({ code: 'INVALID_POLICY' }); expect(f.chat).not.toHaveBeenCalled();
  }
  for (const val of ['0.05', '3e2', '2147483.647']) {
    vi.stubEnv('SLIDE_LLM_TIMEOUT_S', val); const f = fixture(); await f.request();
    expect(f.chat.mock.calls[0]?.[2]).toMatchObject({ timeoutS: Number(val) });
  }
  vi.stubEnv('SLIDE_LLM_TIMEOUT_S', 'abc');
  const fPrec = fixture({ llmTimeoutS: 0.1 }); await fPrec.request();
  expect(fPrec.chat.mock.calls[0]?.[2]).toMatchObject({ timeoutS: 0.1 });

  vi.useFakeTimers();
  for (const streaming of [false, true]) {
    const f = fixture({ hook: new StreamingHook(streaming) });
    await expect(f.request()).rejects.toMatchObject({ code: 'INVALID_POLICY' });
    expect([f.chat.mock.calls.length, vi.getTimerCount()]).toEqual([0, 0]);
  }
  vi.stubEnv('SLIDE_LLM_TIMEOUT_S', undefined);
  const f300 = fixture(); f300.chat.mockImplementation(() => new Promise(() => {}));
  const chk = expect(f300.request()).rejects.toMatchObject({ code: 'MODEL_REQUEST_TIMEOUT' });
  await vi.advanceTimersByTimeAsync(299_999); expect([f300.chat.mock.calls.length, vi.getTimerCount()]).toEqual([1, 1]);
  await vi.advanceTimersByTimeAsync(1); await chk; expect(vi.getTimerCount()).toBe(0);
});
