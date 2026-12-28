import { expect, it } from 'vitest';
import { OpenAIProvider } from '../openai-provider.js';
import { autoCompact } from '../runtime/auto-compact.js';
import { ContextManager } from '../runtime/context-manager.js';
import { RecoveryPolicy } from '../runtime/recovery-policy.js';
import { RapidRefill } from '../runtime/rapid-refill.js';
import { AgentRunner } from '../runner.js';
import type { Message } from '../types.js';
import { FIXTURE_OPENAI_AUTH, makeRunSpec } from './test-helpers.js';

const summary = { goal: ['inspect db-42'], constraints: ['read only'], done: [], pending: ['verify'], evidence: ['e-1'], uncertain: [] };

function fixture(summaryMaxTokens?: number, { maxOutputTokens = 8192, maxTokens = 4096, history = 'observations '.repeat(1000) }: { maxOutputTokens?: number; maxTokens?: number; history?: string } = {}) {
  const raw: Message[] = [
    { id: 'policy', role: 'system', content: 'Read only.' }, { id: 'goal', role: 'user', content: 'inspect db-42' },
    { id: 'history', role: 'assistant', content: history }, { id: 'latest', role: 'user', content: 'report evidence' },
  ];
  const provider = new OpenAIProvider({ ...FIXTURE_OPENAI_AUTH, model: 'chat-model', baseURL: 'https://llm.invalid/v1' });
  provider.getModelCapabilities = () => ({ model: 'chat-model', contextWindowTokens: 32768, maxOutputTokens, preferredOutputTokens: 4096, source: 'configuration', version: 'fixture' });
  const bodies: any[] = [], options: Array<number | undefined> = [];
  const orig = provider.chatStream.bind(provider);
  provider.chatStream = async (m, t, c, o) => { options.push(o?.maxTokens); return orig(m, t, c, o); };
  (provider as any).client.chat.completions.create = async (body: any) => {
    bodies.push(structuredClone(body));
    const content = String(body.messages?.[0]?.content).startsWith('Summarize historical data') ? JSON.stringify(summary) : 'Final report.';
    if (!body.stream) return { id: 'fixture', choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: 4000, completion_tokens: 120 } };
    return (async function* () {
      yield { choices: [{ delta: { content }, finish_reason: null }] };
      yield { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 4000, completion_tokens: 120, prompt_tokens_details: { cached_tokens: 0 } } };
    })();
  };
  const spec = makeRunSpec({ initialMessages: raw, model: 'chat-model', maxIterations: 6, maxToolResultChars: 128000, maxTokens, checkpointCallback: async () => {}, ...(summaryMaxTokens === undefined ? {} : { contextPolicy: { summaryMaxTokens } }) });
  const recovery = new RecoveryPolicy(), receipts: any[] = [], manager = new ContextManager(spec, provider);
  const run = () => autoCompact(manager, raw, provider, recovery, new RapidRefill(), async (record, _st, receipt) => { if (receipt) receipts.push({ record, receipt }); });
  return { spec, provider, manager, recovery, receipts, bodies, options, run };
}

it('resolves default and explicit summary allocations during compaction and rejects oversized limits before dispatch', async () => {
  const f1 = fixture(); await f1.run();
  expect([f1.bodies.length, f1.bodies[0].max_tokens, f1.options, f1.bodies[0].messages[0].content.includes('2048 output tokens'), f1.manager.summary?.summary, f1.receipts[0].receipt.status, f1.spec.maxTokens]).toEqual([1, 2048, [2048], true, summary, 'accepted', 4096]);
  expect(f1.recovery.state).toMatchObject({ providerAttempts: 1, unknownRequests: 0, reservedTokens: 0, usage: { completion_tokens: 120 } });

  const f2 = fixture(undefined, { maxOutputTokens: 1024, maxTokens: 1024 }); await f2.run();
  expect([f2.bodies.length, f2.bodies[0].max_tokens, Boolean(f2.manager.summary)]).toEqual([1, 1024, true]);

  const f3 = fixture(10240), err3 = await f3.run().catch(v => v);
  expect([err3, String(err3.message).includes('8192'), f3.bodies.length, f3.options.length, f3.receipts.length, f3.manager.summary]).toEqual([expect.objectContaining({ code: 'CONTEXT_UNRECOVERABLE' }), true, 0, 0, 0, undefined]);
  expect(f3.recovery.state).toMatchObject({ providerAttempts: 0, unknownRequests: 0, reservedTokens: 0 });

  for (const alloc of [1024, 6000, 8192]) {
    const f = fixture(alloc); await f.run();
    expect([f.bodies.length, f.bodies[0].max_tokens, f.bodies[0].messages[0].content.includes(`${alloc} output tokens`)]).toEqual([1, alloc, true]);
  }
});

it('applies default and explicit summary limits across full AgentRunner runs (long, short, and resumed)', async () => {
  const fLong = fixture(undefined, { history: 'historical record '.repeat(1500) }), savedLong: any[] = [];
  const rLong = await new AgentRunner(fLong.provider).run({ ...fLong.spec, checkpointCallback: async c => { savedLong.push(structuredClone(c)); } });
  expect([rLong.stopReason, fLong.bodies.map(b => b.max_tokens), JSON.stringify(fLong.bodies[1].messages).includes('report evidence'), savedLong.find(c => c.context_summary_v1)?.context_summary_v1?.summary]).toEqual(['completed', [2048, 4096], true, summary]);
  expect(rLong.runtimeState).toMatchObject({ providerAttempts: 2, unknownRequests: 0, reservedTokens: 0 });

  const fBad = fixture(10240, { history: 'short history' }), savedBad: any[] = [];
  const errBad = await new AgentRunner(fBad.provider).run({ ...fBad.spec, checkpointCallback: async c => { savedBad.push(structuredClone(c)); } }).catch(v => v);
  expect([errBad, String(errBad.message).includes('8192'), fBad.bodies.length, fBad.options.length, savedBad.length]).toEqual([expect.objectContaining({ code: 'CONTEXT_UNRECOVERABLE' }), true, 0, 0, 0]);

  const fRes = fixture(10240, { history: 'short history' });
  const rtState = { schemaVersion: 1, modelSteps: 0, providerAttempts: 0, toolCalls: 0, total: 0, unknownRequests: 0, reservedTokens: 0, counts: { empty: 0, continuation: 0, stream: 0, repetition: 0, context: 0 }, usage: {} };
  expect(await new AgentRunner(fRes.provider).run({ ...fRes.spec, resumeCheckpoint: { runtime_state_v1: rtState } }).catch(v => v)).toMatchObject({ code: 'CONTEXT_UNRECOVERABLE' });
  expect(fRes.bodies).toHaveLength(0);

  const fDef = fixture(undefined, { history: 'short history' });
  const rDef = await new AgentRunner(fDef.provider).run(fDef.spec);
  expect([rDef.stopReason, fDef.bodies.length, fDef.bodies[0].max_tokens]).toEqual(['completed', 1, 4096]);
  expect(rDef.runtimeState).toMatchObject({ providerAttempts: 1, unknownRequests: 0, reservedTokens: 0 });

  const fOk = fixture(10240, { history: 'short history', maxOutputTokens: 16384 });
  expect([(await new AgentRunner(fOk.provider).run(fOk.spec)).stopReason, fOk.bodies.length, fOk.bodies[0].max_tokens]).toEqual(['completed', 1, 4096]);
});

it('disables reasoning during compaction for DeepSeek models and caps effort/widens budget for non-disableable reasoning models', async () => {
  // DeepSeek-V4.1-Flash running at high effort must still disable thinking during internal compaction
  const fDs = fixture();
  fDs.spec.reasoningEffort = 'high';
  fDs.provider.getModelCapabilities = () => ({
    model: 'chat-model', contextWindowTokens: 32768, maxOutputTokens: 393216, preferredOutputTokens: 4096,
    reasoning: { protocol: 'deepseek_thinking', levels: ['none', 'low', 'high', 'max'], defaultLevel: 'low' },
    source: 'configuration', version: 'fixture',
  });
  await fDs.run();
  expect(fDs.bodies[0]).toMatchObject({ max_tokens: 2048, reasoning_effort: 'none', thinking: { type: 'disabled' } });

  // OpenAI o4-mini without a disable level falls back to low effort and widens default summary budget to 4096
  const fOai = fixture();
  fOai.spec.reasoningEffort = 'high';
  fOai.provider.getModelCapabilities = () => ({
    model: 'chat-model', contextWindowTokens: 32768, maxOutputTokens: 100000, preferredOutputTokens: 4096,
    reasoning: { protocol: 'openai_effort', levels: ['low', 'medium', 'high'], defaultLevel: 'low' },
    source: 'configuration', version: 'fixture',
  });
  await fOai.run();
  expect(fOai.bodies[0]).toMatchObject({ max_tokens: 4096, reasoning_effort: 'low' });
});
