import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentRunner } from '../runner.js';
import type { LLMCallOptions } from '../types.js';
import { deferred, makeProvider, makeReply, makeRunSpec, StreamingHook } from './test-helpers.js';

const response = makeReply('done');
const spec = () => makeRunSpec({ initialMessages: [], maxIterations: 1, maxToolResultChars: 100, llmTimeoutS: 1 });
afterEach(() => { vi.useRealTimers(); });

describe('runner request resources', () => {
  it('observes finalization retry settlement, cleans timers on success/failure/timeout, and handles streaming/non-streaming cancellation', async () => {
    vi.useFakeTimers();
    const g1 = deferred(); let calls = 0, settled1 = false; const reqs: Promise<unknown>[] = [];
    const r1 = new AgentRunner(makeProvider({ chat: async () => ++calls < 3 ? makeReply('') : (await g1.promise, response) })).run({ ...spec(), maxIterations: 4, onProviderRequest: p => { reqs.push(p); } });
    await vi.advanceTimersByTimeAsync(1001);
    expect([(await r1).stopReason, reqs.length]).toEqual(['timed_out', 3]);
    void reqs[2].then(() => { settled1 = true; }); await Promise.resolve(); expect(settled1).toBe(false);
    g1.resolve(); await reqs[2]; expect([settled1, vi.getTimerCount()]).toEqual([true, 0]);

    for (const mode of ['success', 'failure'] as const) {
      await new AgentRunner(makeProvider({ chat: vi.fn(async () => { if (mode === 'failure') throw new Error('request failed'); return response; }) })).run(spec());
      expect(vi.getTimerCount()).toBe(0);
    }

    let sigTo: AbortSignal | undefined;
    const pTo = new AgentRunner(makeProvider({ chat: vi.fn((_m, _t, o?: LLMCallOptions) => { sigTo = o?.signal; return new Promise<any>(() => {}); }) })).run(spec());
    await vi.advanceTimersByTimeAsync(1001);
    expect([(await pTo).stopReason, sigTo?.aborted, vi.getTimerCount()]).toEqual(['timed_out', true, 0]);

    for (const streaming of [false, true]) {
      const c1 = new AbortController(); let sigC: AbortSignal | undefined;
      const hang = (_m: any, _t: any, o?: LLMCallOptions) => { sigC = o?.signal; return new Promise<any>(() => {}); };
      const pC = new AgentRunner(makeProvider({ chat: hang, chatStream: (m, t, _cb, o) => hang(m, t, o) })).run({ ...spec(), signal: c1.signal, hook: new StreamingHook(streaming) });
      await vi.advanceTimersByTimeAsync(0); c1.abort();
      expect([(await pC).stopReason, sigC?.aborted, vi.getTimerCount()]).toEqual(['cancelled', true, 0]);

      const g2 = deferred(), c2 = new AbortController(); let settled2 = false;
      const obs = vi.fn((req: Promise<unknown>) => { void req.then(() => { settled2 = true; }); });
      const pS = new AgentRunner(makeProvider({ chat: async () => { await g2.promise; return response; } })).run({ ...spec(), hook: new StreamingHook(streaming), signal: c2.signal, onProviderRequest: obs });
      await vi.advanceTimersByTimeAsync(0); c2.abort();
      expect([(await pS).stopReason, obs.mock.calls.length, settled2]).toEqual(['cancelled', 1, false]);
      g2.resolve(); await vi.advanceTimersByTimeAsync(0);
      expect([settled2, vi.getTimerCount()]).toEqual([true, 0]);
    }
  });
});
