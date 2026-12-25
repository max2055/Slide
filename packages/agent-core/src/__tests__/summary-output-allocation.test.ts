import { expect, it } from 'vitest';
import { OpenAIProvider } from '../openai-provider.js';
import { autoCompact } from '../runtime/auto-compact.js';
import { ContextManager } from '../runtime/context-manager.js';
import { RecoveryPolicy } from '../runtime/recovery-policy.js';
import { RapidRefill } from '../runtime/rapid-refill.js';
import type { Message } from '../types.js';
import { FIXTURE_OPENAI_AUTH, makeRunSpec } from './test-helpers.js';

function fixture(maxTokens = 4096, summaryMaxTokens = 10240) {
  const raw: Message[] = [
    { id: 'policy', role: 'system', content: 'Read only.' }, { id: 'goal', role: 'user', content: 'inspect db-42' },
    { id: 'history', role: 'assistant', content: 'observations '.repeat(1000) }, { id: 'latest', role: 'user', content: 'report evidence' },
  ];
  const provider = new OpenAIProvider({ ...FIXTURE_OPENAI_AUTH, model: 'gpt-4.1' });
  const summary = { goal: ['inspect db-42'], constraints: ['read only'], done: [], pending: ['verify'], evidence: ['record '.repeat(1400)], uncertain: ['unknown; no replay'] };
  const bodies: any[] = [], options: any[] = [];
  let finish = 'stop', incomplete = false, lost = false;
  const orig = provider.chatStream.bind(provider);
  provider.chatStream = async (m, t, c, o) => { options.push(o?.maxTokens); return orig(m, t, c, o); };
  (provider as any).client.chat.completions.create = async (body: any) => {
    bodies.push(structuredClone(body));
    if (lost) throw new Error('synthetic lost response');
    return (async function* () {
      const content = JSON.stringify(summary);
      yield { choices: [{ delta: { content: incomplete ? content.slice(0, -1) : content }, finish_reason: null }] };
      yield { choices: [{ delta: {}, finish_reason: finish }], usage: { prompt_tokens: 5000, completion_tokens: 3000, prompt_tokens_details: { cached_tokens: 0 } } };
    })();
  };
  const spec = makeRunSpec({ initialMessages: raw, model: 'gpt-4.1', maxIterations: 6, maxToolResultChars: 128000, contextWindowTokens: 65536, maxTokens, checkpointCallback: async () => {}, contextPolicy: { summaryMaxTokens } });
  const recovery = new RecoveryPolicy(), receipts: any[] = [], reservations: number[] = [];
  const manager = new ContextManager(spec, provider);
  const run = () => autoCompact(manager, raw, provider, recovery, new RapidRefill(), async (record, _st, receipt) => {
    reservations.push(recovery.state.reservedTokens); if (receipt) receipts.push({ record, receipt });
  });
  return { spec, provider, raw, manager, recovery, receipts, reservations, bodies, options, summary, run, setFinish: (v: string) => { finish = v; }, truncate: () => { incomplete = true; }, loseResponse: () => { lost = true; } };
}

it.each([4096, 8192])('reserves and sends a separate 10240-token summary with ordinary output %s', async ordinary => {
  const f = fixture(ordinary); await f.run();
  expect([f.bodies.length, f.bodies[0].max_tokens, f.options, f.spec.maxTokens, f.receipts[0].receipt.status]).toEqual([1, 10240, [10240], ordinary, 'accepted']);
  expect([f.bodies[0].messages[0].content.includes('10240 output tokens'), f.manager.summary?.summary, f.reservations.includes(65536)]).toEqual([true, f.summary, true]);
  expect(f.recovery.state).toMatchObject({ reservedTokens: 0, unknownRequests: 0, usage: { completion_tokens: 3000 } });
  const restored = new ContextManager(f.spec, f.provider); restored.summary = structuredClone(f.manager.summary);
  restored.assertFits(restored.project(f.raw)); expect(restored.project(f.raw)).toEqual(f.manager.project(f.raw));
});

it('handles explicit smaller allocations, narrower remaining budgets, and lost/truncated/rejected summary responses', async () => {
  const fSm = fixture(4096, 6000); await fSm.run(); expect(fSm.bodies[0].max_tokens).toBe(6000);

  const fNar = fixture(); fNar.spec.budgetLimits = { maxTotalTokens: 30000, maxProviderAttempts: 6, maxToolCalls: 8, maxNoProgressSteps: 6 };
  await fNar.run();
  expect([fNar.bodies.length, fNar.bodies[0].max_tokens, fNar.reservations.some(n => n > 10240 && n <= 30000), Boolean(fNar.manager.summary)]).toEqual([1, 10240, true, true]);
  expect(fNar.recovery.state).toMatchObject({ providerAttempts: 1, unknownRequests: 0, reservedTokens: 0 });

  for (const kind of ['output', 'window', 'unknown', 'fallback', 'budget'] as const) {
    const f = fixture(), orig = f.provider.getModelCapabilities.bind(f.provider);
    if (kind === 'output') f.provider.getModelCapabilities = m => ({ ...orig(m)!, maxOutputTokens: 8192 });
    if (kind === 'unknown') f.provider.getModelCapabilities = () => undefined;
    if (kind === 'fallback') f.provider.getModelCapabilities = m => ({ ...orig(m)!, source: 'conservative-fallback' });
    if (kind === 'window') f.spec.contextWindowTokens = 12000;
    if (kind === 'budget') f.spec.budgetLimits = { maxTotalTokens: 10240, maxProviderAttempts: 6, maxToolCalls: 8, maxNoProgressSteps: 6 };
    await expect(f.run()).rejects.toBeDefined();
    expect([f.bodies.length, f.recovery.state.providerAttempts, f.recovery.state.unknownRequests, f.manager.summary]).toEqual([0, 0, 0, undefined]);
  }

  const fLost = fixture(); fLost.loseResponse(); await expect(fLost.run()).rejects.toBeDefined();
  expect([fLost.bodies.length, fLost.bodies[0].max_tokens, fLost.recovery.state.reservedTokens, fLost.recovery.state.unknownRequests, fLost.manager.summary]).toEqual([1, 10240, 65536, 1, undefined]);
  expect(fLost.receipts[0].receipt).toMatchObject({ status: 'rejected', reason: 'provider' });

  for (const kind of ['length', 'invalid-json'] as const) {
    const f = fixture(); if (kind === 'length') f.setFinish('length'); else f.truncate();
    await expect(f.run()).rejects.toMatchObject({ code: 'SUMMARY_INVALID' });
    expect([f.bodies.length, f.bodies[0].max_tokens, f.receipts[0].receipt.status, f.manager.summary, f.recovery.state.unknownRequests]).toEqual([1, 10240, 'rejected', undefined, 0]);
  }

  for (const kind of ['unknown', 'inflight', 'delegated', 'lost'] as const) {
    const f = fixture(); f.spec.budgetLimits = { maxTotalTokens: 30000, maxProviderAttempts: 6, maxToolCalls: 8, maxNoProgressSteps: 6 };
    if (kind === 'unknown') { f.recovery.state.unknownRequests = 1; f.recovery.state.reservedTokens = 100; }
    if (kind === 'inflight') f.recovery.state.reservedTokens = 100;
    if (kind === 'delegated') f.recovery.state.delegated = { modelSteps: 1, providerAttempts: 1, toolCalls: 1, tokens: 25000 };
    if (kind === 'lost') f.loseResponse();
    const before = structuredClone(f.recovery.state);
    await expect(f.run()).rejects.toBeDefined();
    if (kind === 'lost') {
      const reserved = f.recovery.state.reservedTokens;
      expect([f.bodies.length, f.recovery.state.unknownRequests, reserved > 10240]).toEqual([1, 1, true]);
      await expect(f.run()).rejects.toBeDefined();
      expect([f.bodies.length, f.recovery.state.reservedTokens]).toEqual([1, reserved]);
    } else expect([f.bodies.length, f.recovery.state]).toEqual([0, before]);
  }
});
