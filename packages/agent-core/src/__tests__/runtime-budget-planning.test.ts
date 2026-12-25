import { expect, it, vi } from 'vitest';
import { AgentRunner } from '../runner.js';
import { ToolRegistry } from '../tool-registry.js';
import { ContextManager, sourceHash } from '../runtime/context-manager.js';
import { RecoveryPolicy } from '../runtime/recovery-policy.js';
import type { LLMResponse, Message } from '../types.js';
import { makeProvider, makeReply, makeRunSpec, makeTool, makeToolReply } from './test-helpers.js';

const summary = { goal: ['inspect'], constraints: ['read only'], done: [], pending: ['report'], evidence: [], uncertain: ['missing evidence'] };
const reply = (content = 'Evidence remains incomplete.'): LLMResponse => makeReply(content, { usage: { prompt_tokens: 11, completion_tokens: 7, cached_tokens: 3 } });
const toolReply = () => makeToolReply([{ id: 'read-1', name: 'read', arguments: {} }], { usage: reply().usage });
const hint = (msgs: Message[]) => msgs.find(m => m.source === 'runtime' && String(m.content).startsWith('Execution budget:'))?.content as string;

function fixture(attempts = 0, compact = false) {
  const tools = new ToolRegistry(), execute = vi.fn(async () => 'evidence');
  tools.register(makeTool('read', execute, { description: 'Read evidence' }));
  const rec = new RecoveryPolicy(); rec.state.providerAttempts = attempts;
  const raw: Message[] = [{ role: 'system', content: 'Read only.' }, { role: 'user', content: 'Inspect and report uncertainty.' }];
  if (compact) raw.push({ role: 'assistant', content: 'historical record '.repeat(650) }, { role: 'user', content: 'Report.' });
  const saved: any[] = [], requests: { messages: Message[]; tools: unknown[]; admitted: any }[] = [];
  const spec = makeRunSpec({
    initialMessages: raw, tools, maxIterations: 8, contextWindowTokens: 15000, maxTokens: 500,
    contextPolicy: { watermark: 0.6, summaryMaxTokens: 500 },
    budgetLimits: { maxProviderAttempts: 8, maxToolCalls: 20, maxTotalTokens: 128000, maxNoProgressSteps: 8 },
    resumeCheckpoint: { runtime_state_v1: rec.snapshot() }, checkpointCallback: async c => { saved.push(structuredClone(c)); },
  });
  const provider = makeProvider({
    chat: async (messages, defs) => { requests.push({ messages: structuredClone(messages), tools: defs, admitted: structuredClone(saved.at(-1).runtime_state_v1) }); return reply(); },
    chatStream: async () => reply(JSON.stringify(summary)),
  });
  return { spec, raw, saved, provider, requests, execute };
}

it('recomputes budget suffix after compaction, accounts for delegated allowances, refuses final-answer tool breaches, and protects envelopes', async () => {
  const f1 = fixture(2, true), b1 = structuredClone(f1.raw);
  const r1 = await new AgentRunner(f1.provider).run(f1.spec);
  expect([r1.stopReason, f1.saved.at(-1).context_state_v1.successfulCompacts, f1.requests[0].admitted.providerAttempts]).toEqual(['completed', 1, 4]);
  expect(hint(f1.requests[0].messages)).toMatch(/remainingProviderAttempts=5.*remainingTotalTokens=127982|remainingTotalTokens=127982.*remainingProviderAttempts=5/);
  const rec1 = f1.saved.at(-1).context_summary_v1;
  expect([f1.raw, rec1.sourceHash, JSON.stringify(r1.messages).includes('Execution budget:')]).toEqual([b1, sourceHash(b1.slice(0, rec1.sourceEnd)), false]);

  // Refuses & persists tool batch breaching final-answer request
  const f2 = fixture(7); f2.provider.chat = async () => toolReply();
  const r2 = await new AgentRunner(f2.provider).run(f2.spec);
  expect([f2.execute.mock.calls.length, r2.resolution]).toEqual([0, expect.objectContaining({ kind: 'partial', reasonCode: 'MAX_PROVIDER_ATTEMPTS' })]);
  expect(f2.saved.at(-1)).toMatchObject({ phase: 'rejected_tool_batch', pendingToolCalls: [], completedToolResults: [], rejectedToolCalls: [{ id: 'read-1' }] });
  expect(r2.runtimeState).toMatchObject({ providerAttempts: 8, toolCalls: 0, unknownRequests: 0, reservedTokens: 0 });

  // Delegated allowances + subsequent summary consumption
  const f3 = fixture(4, true), st3 = new RecoveryPolicy(f3.spec.resumeCheckpoint!.runtime_state_v1);
  st3.state.delegated = { modelSteps: 1, providerAttempts: 2, toolCalls: 3, tokens: 1000 };
  f3.spec.resumeCheckpoint = { runtime_state_v1: st3.snapshot() };
  expect([(await new AgentRunner(f3.provider).run(f3.spec)).stopReason, f3.requests[0].tools]).toEqual(['completed', []]);
  for (const s of ['remainingProviderAttempts=1', 'remainingToolCalls=17', 'remainingTotalTokens=126982']) expect(hint(f3.requests[0].messages)).toContain(s);

  // Hook growth after suffix recompute & narrower final envelope
  const f4 = fixture(2, true); f4.spec.hook.beforeIteration = async ctx => { ctx.messages.push({ role: 'user', content: 'x'.repeat(30000) }); };
  const r4 = await new AgentRunner(f4.provider).run(f4.spec);
  expect([r4.resolution?.reasonCode, f4.requests.length, Boolean(f4.saved.at(-1).context_summary_v1)]).toEqual(['CONTEXT_UNRECOVERABLE', 0, true]);
  expect(() => new ContextManager(f4.spec).assertFits(f4.raw)).not.toThrow();

  const f5 = fixture(7, true); f5.spec.budgetLimits!.maxTotalTokens = 14000;
  f5.spec.hook.beforeIteration = async ctx => { ctx.messages.push({ role: 'user', content: 'late input'.repeat(10) }); };
  const r5 = await new AgentRunner(f5.provider).run(f5.spec);
  const res5 = r5.runtimeState!.reservedTokens;
  expect([f5.requests.length, r5.resolution?.reasonCode, r5.runtimeState!.unknownRequests, res5 > 0 && res5 <= 14000]).toEqual([0, 'CONTEXT_UNRECOVERABLE', 1, true]);
  const r5b = await new AgentRunner(f5.provider).run({ ...f5.spec, resumeCheckpoint: { runtime_state_v1: r5.runtimeState } });
  expect([f5.requests.length, r5b.runtimeState?.reservedTokens]).toEqual([0, res5]);

  // Unsettled reservation & unknown final-answer usage cannot be spent again
  const f6 = fixture(7), rec6 = new RecoveryPolicy(f6.spec.resumeCheckpoint!.runtime_state_v1);
  rec6.state.unknownRequests = 1; rec6.state.reservedTokens = 127999; f6.spec.resumeCheckpoint = { runtime_state_v1: rec6.snapshot() };
  const r6 = await new AgentRunner(f6.provider).run(f6.spec);
  expect([f6.requests.length, r6.resolution?.reasonCode]).toEqual([0, 'TOKEN_BUDGET']);
  expect(r6.runtimeState).toMatchObject({ providerAttempts: 7, unknownRequests: 1, reservedTokens: 127999 });

  const f7 = fixture(7), chat7 = vi.fn(async () => ({ ...toolReply(), usage: {} })); f7.provider.chat = chat7;
  const r7a = await new AgentRunner(f7.provider).run(f7.spec);
  expect([r7a.resolution?.reasonCode, f7.execute.mock.calls.length]).toEqual(['MAX_PROVIDER_ATTEMPTS', 0]);
  expect(r7a.runtimeState).toMatchObject({ providerAttempts: 8, unknownRequests: 1, reservedTokens: 15000 });
  const r7b = await new AgentRunner(f7.provider).run({ ...f7.spec, resumeCheckpoint: { runtime_state_v1: r7a.runtimeState } });
  expect([r7b.resolution?.reasonCode, chat7.mock.calls.length, r7b.runtimeState?.reservedTokens]).toEqual(['MAX_PROVIDER_ATTEMPTS', 1, 15000]);

  // Preserves complete admissible answer before optional watermark compaction / unaffordable compaction / oversized tool schema
  for (const [att, maxTok] of [[7, 128000], [4, 14000]] as const) {
    const f = fixture(att, true), sums = vi.fn(async () => reply(JSON.stringify(summary)));
    f.spec.budgetLimits!.maxTotalTokens = maxTok; f.provider.chatStream = sums;
    const r = await new AgentRunner(f.provider).run(f.spec);
    expect([r.stopReason, sums.mock.calls.length, f.requests.length, f.requests[0].tools]).toEqual(['completed', 0, 1, []]);
    expect(hint(f.requests[0].messages)).toContain('Give the final answer');
  }
  const fTool = fixture(4); fTool.raw[1].content = 'protected request '.repeat(350); fTool.spec.budgetLimits!.maxTotalTokens = 14000;
  fTool.spec.tools.register(makeTool('large_read', fTool.execute, { description: 'schema detail '.repeat(650) }));
  const rTool = await new AgentRunner(fTool.provider).run(fTool.spec);
  expect([rTool.stopReason, fTool.execute.mock.calls.length, fTool.requests.length, fTool.requests[0].tools]).toEqual(['completed', 0, 1, []]);
  expect(fTool.requests[0].messages.some(m => m.content === fTool.raw[1].content)).toBe(true);
});

it.each([false, true])('uses last ordinary attempt for answer (compact=%s) and stops when zero remain', async compact => {
  const f1 = fixture(compact ? 6 : 7, compact);
  const r1 = await new AgentRunner(f1.provider).run(f1.spec);
  expect([r1.stopReason, f1.requests.length, f1.requests[0].tools]).toEqual(['completed', 1, []]);
  expect(hint(f1.requests[0].messages)).toMatch(/remainingProviderAttempts=1.*Give the final answer|Give the final answer.*remainingProviderAttempts=1/);
  expect(r1.runtimeState).toMatchObject({ providerAttempts: 8, toolCalls: 0, unknownRequests: 0, reservedTokens: 0 });

  const f2 = fixture(compact ? 7 : 8, compact);
  if (compact) f2.raw[2].reasoning_content = 'protected reasoning '.repeat(250);
  const r2 = await new AgentRunner(f2.provider).run(f2.spec);
  expect([f2.requests.length, f2.execute.mock.calls.length, r2.resolution?.reasonCode, r2.runtimeState?.providerAttempts]).toEqual([0, 0, 'MAX_PROVIDER_ATTEMPTS', 8]);
});

it.each([0, 1])('does not dispatch unaffordable complete request with %s tokens left', async tokens => {
  const f = fixture(7, true); f.spec.budgetLimits!.maxTotalTokens = 14000;
  const rec = new RecoveryPolicy(f.spec.resumeCheckpoint!.runtime_state_v1); rec.state.usage = { prompt_tokens: 14000 - tokens, completion_tokens: 0 };
  f.spec.resumeCheckpoint = { runtime_state_v1: rec.snapshot() };
  f.provider.chatStream = vi.fn(async () => reply(JSON.stringify(summary)));
  const r = await new AgentRunner(f.provider).run(f.spec);
  expect([r.resolution?.reasonCode, f.requests.length, (f.provider.chatStream as any).mock.calls.length]).toEqual(['TOKEN_BUDGET', 0, 0]);
  expect(r.runtimeState).toMatchObject({ providerAttempts: 7, unknownRequests: 0, reservedTokens: 0 });
});

it.each([14000, 14999, 15000, 15499])('protects complete answer at settled balance %s across request-window boundary', async balance => {
  const f = fixture(4); f.raw[1].content = 'protected request '.repeat(470);
  const st = new RecoveryPolicy(f.spec.resumeCheckpoint!.runtime_state_v1);
  st.state.usage = { prompt_tokens: 128000 - balance - 1000, completion_tokens: 0 };
  st.state.delegated = { tokens: 1000, modelSteps: 0, providerAttempts: 0, toolCalls: 0 };
  f.spec.resumeCheckpoint = { runtime_state_v1: st.snapshot() };
  const r = await new AgentRunner(f.provider).run(f.spec);
  expect([r.stopReason, f.requests.length, f.requests[0].tools, f.requests[0].admitted.reservedTokens <= balance, r.runtimeState?.delegated?.tokens]).toEqual(['completed', 1, [], true, 1000]);
  expect(hint(f.requests[0].messages)).toContain('remainingTotalTokens=' + balance);
});

it.each([14000, 14999, 15000, 15500, 19000])('keeps affordable reads with %s settled tokens', async balance => {
  const f = fixture(4); f.spec.budgetLimits!.maxTotalTokens = balance;
  const r = await new AgentRunner(f.provider).run(f.spec);
  expect([r.stopReason, f.requests.length, f.requests[0].tools.length, hint(f.requests[0].messages).includes('Give the final answer')]).toEqual(['completed', 1, 1, false]);
});

it.each(['unknown', 'inflight'])('never narrows unsettled %s envelope to buy below-window answer', async kind => {
  const f = fixture(4), st = new RecoveryPolicy(f.spec.resumeCheckpoint!.runtime_state_v1);
  st.state.unknownRequests = kind === 'unknown' ? 1 : 0; st.state.reservedTokens = kind === 'inflight' ? 1000 : 0;
  st.state.usage = { prompt_tokens: 128000 - 14000 - st.state.reservedTokens, completion_tokens: 0 };
  f.spec.resumeCheckpoint = { runtime_state_v1: st.snapshot() };
  const r = await new AgentRunner(f.provider).run(f.spec);
  expect([f.requests.length, r.resolution?.reasonCode, r.runtimeState?.reservedTokens, r.runtimeState?.unknownRequests]).toEqual([0, 'TOKEN_BUDGET', st.state.reservedTokens, st.state.unknownRequests]);
});
