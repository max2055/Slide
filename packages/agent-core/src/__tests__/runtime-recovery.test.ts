import { expect, it, vi } from 'vitest';
import { AgentRunner } from '../runner.js';
import type { AgentRunSpec, LLMResponse, Message } from '../types.js';
import { makeProvider, makeReply, makeRunSpec } from './test-helpers.js';

const resp = (c: string, finishReason = 'stop') => makeReply(c, { finishReason, usage: { prompt_tokens: 2, completion_tokens: 3 } });
async function run(responses: LLMResponse[], overrides: Partial<AgentRunSpec> = {}) {
  const requests: Message[][] = [];
  const provider = makeProvider({ model: 'fixture', chatStream: async () => { throw new Error('not streaming'); }, chat: async m => { requests.push(structuredClone(m)); return responses[Math.min(requests.length - 1, responses.length - 1)]; } });
  const result = await new AgentRunner(provider).run(makeRunSpec({ initialMessages: [{ role: 'user', content: '输出完整报告' }], model: 'fixture', maxIterations: 20, ...overrides }));
  return { result, requests };
}

it('handles length continuations, overlap merge, empty remedy, step exhaustion, usage reservations, and nonrecoverable statuses', async () => {
  const rLen = await run(['甲', '乙', '丙', '丁'].map(s => resp(s, 'length')));
  expect([rLen.requests.length, rLen.result.finalContent, rLen.result.resolution]).toEqual([4, '甲乙丙丁', expect.objectContaining({ kind: 'partial', reasonCode: 'OUTPUT_LIMIT' })]);

  const rMerge = await run([resp('第一段。第二', 'length'), resp('第二段。')]);
  expect([rMerge.result.finalContent, rMerge.result.messages.filter(m => m.role === 'assistant').map(m => m.content), JSON.stringify(rMerge.result.messages).includes('[System:')]).toEqual(['第一段。第二段。', ['第一段。第二段。'], false]);

  const rEmp = await run([resp(''), resp(''), resp('前半', 'length'), resp('后半')]);
  expect([rEmp.result.stopReason, rEmp.result.finalContent, rEmp.result.messages.at(-1)?.content]).toEqual(['completed', '前半后半', '前半后半']);

  const rStep = await run([resp('prefix', 'length')], { maxIterations: 1 });
  expect([rStep.result.stopReason, rStep.result.finalContent, rStep.result.messages.at(-1)?.content]).toEqual(['max_iterations', 'prefix', 'prefix']);

  const rUsg = await run([{ ...resp(''), usage: {} }, { ...resp('完成'), usage: { prompt_tokens: 10, completion_tokens: 2, cached_tokens: 8 } }]);
  expect(rUsg.result.runtimeState).toMatchObject({ unknownRequests: 1, reservedTokens: 8192, usage: { prompt_tokens: 10, completion_tokens: 2, cached_tokens: 8 } });

  for (const providerStatus of [401, 403, 400, 402]) {
    const rSt = await run([{ ...resp('', 'error'), error: 'provider rejected', providerStatus }]);
    expect([rSt.requests.length, rSt.result.stopReason, rSt.result.runtimeError?.providerStatus]).toEqual([1, 'error', providerStatus]);
  }
});

it('shares cumulative recovery caps across restart/categories and enforces checkpoint cancellation and safety boundaries', async () => {
  let cp: Record<string, unknown> | undefined;
  const bad = '正在分析数据库状态……\n'.repeat(20);
  const first = await run([resp(''), resp(bad)], { maxIterations: 2, checkpointCallback: async p => { cp = JSON.parse(JSON.stringify(p)); } });
  expect(first.result.runtimeState?.total).toBe(2);
  const second = await run([resp('甲', 'length'), resp('乙', 'length'), resp('丙', 'length')], { resumeCheckpoint: cp, recoveryLimits: { total: 4 } });
  expect([second.requests.length, second.result.stopReason !== 'completed']).toEqual([3, true]);
  expect(second.result.runtimeState).toMatchObject({ total: 4, counts: { empty: 1, repetition: 1, continuation: 2 }, providerAttempts: 5 });

  vi.useFakeTimers();
  try {
    const pAll = run([resp(bad), resp(''), resp('甲', 'length'), resp(bad), resp(''), resp('乙', 'length'), resp('丙', 'length'), { ...resp('', 'error'), error: 'busy', providerStatus: 503 }, resp('')], { checkpointCallback: async () => {} });
    await vi.runAllTimersAsync();
    const all = await pAll;
    expect([all.requests.length, all.result.resolution?.reasonCode]).toEqual([9, 'RECOVERY_LIMIT']);
    expect(all.result.runtimeState).toMatchObject({ total: 8, counts: { empty: 2, repetition: 2, continuation: 3, stream: 1 } });
  } finally { vi.useRealTimers(); }

  await expect(run([resp('bad')], { resumeCheckpoint: { runtime_state_v1: { schemaVersion: 99 } } })).rejects.toThrow('checkpoint');
  const rPend = await run([resp('bad')], { resumeCheckpoint: { pending_tool_calls: [{ id: 'write' }] } });
  expect([rPend.requests.length, rPend.result.resolution?.reasonCode]).toEqual([0, 'TOOL_SETTLEMENT_UNKNOWN']);

  for (const [respTxt, pred] of [
    ['', (p: any) => p.runtime_state_v1?.total === 1],
    ['完成', (p: any) => p.phase === 'final_response'],
    ['done', (p: any) => Boolean(p.terminal_resolution)],
  ] as const) {
    const ctrl = new AbortController();
    const r = await run([resp(respTxt)], { signal: ctrl.signal, checkpointCallback: async p => { if (pred(p)) ctrl.abort(); } });
    expect([r.requests.length, r.result.stopReason, r.result.messages.some(m => m.content === 'done')]).toEqual([1, 'cancelled', false]);
  }
});
