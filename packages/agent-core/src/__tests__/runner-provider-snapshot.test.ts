import { expect, it, vi } from 'vitest';
import { AgentRunner } from '../runner.js';
import type { AgentRunSpec, LLMProvider } from '../types.js';
import { deferred, makeReply, makeRunSpec, makeTool, makeToolReply, StreamingHook, SUMMARY_OK } from './test-helpers.js';

const done = (content: string) => makeReply(content, { usage: { prompt_tokens: 10, completion_tokens: 5 } });
const read = makeToolReply([{ id: 'read-1', name: 'read', arguments: {} }], { usage: { prompt_tokens: 10, completion_tokens: 5 } });
const provider = (name: string, window: number, output: number, chat: LLMProvider['chat']): LLMProvider => ({
  getDefaultModel: () => name,
  getModelCapabilities: vi.fn((model?: string) => ({ model: model ?? name, contextWindowTokens: window, preferredOutputTokens: output, maxOutputTokens: output, source: 'configuration' as const, version: name })),
  projectMessages: vi.fn(m => m), chat: vi.fn(chat), chatStream: vi.fn((m, t, _c, o) => chat(m, t, o)),
});
const spec = (runner: AgentRunner, extra: Partial<AgentRunSpec> = {}) =>
  makeRunSpec({ initialMessages: [{ role: 'user', content: 'Inspect resources.' }], model: runner.getDefaultModel(), maxIterations: 5, ...extra });

it.each([{ streaming: false, runTimeoutMs: undefined }, { streaming: true, runTimeoutMs: undefined }, { streaming: false, runTimeoutMs: 10_000 }, { streaming: true, runTimeoutMs: 10_000 }])(
  'pins provider across tool steps and answer-only views (#689): %j', async ({ streaming, runTimeoutMs }) => {
    const entered = deferred(), release = deferred();
    const old = provider('old-model', 16000, 500, async (m, t, o) => {
      expect(o).toMatchObject({ model: 'old-model', maxTokens: 500 });
      if (!m.some(x => x.role === 'tool')) return read;
      expect(t).toEqual([]); return done('old-client');
    });
    const next = provider('new-model', 8000, 250, async (_m, _t, o) => { expect(o).toMatchObject({ model: 'new-model', maxTokens: 250 }); return done('new-client'); });
    const runner = new AgentRunner(old), oldCps: Record<string, unknown>[] = [], newCps: Record<string, unknown>[] = [];
    const cfg = spec(runner, { hook: new StreamingHook(streaming), runTimeoutMs, checkpointCallback: async p => { oldCps.push(p); }, budgetLimits: { maxToolCalls: 1, maxProviderAttempts: 5, maxTotalTokens: 100000, maxNoProgressSteps: 5 } });
    cfg.tools.register(makeTool('read', async () => { entered.resolve(); await release.promise; return 'evidence'; }));
    const live = runner.run(cfg); await entered.promise;
    let fresh;
    try { runner.setProvider(next); fresh = await runner.run(spec(runner, { checkpointCallback: async p => { newCps.push(p); } })); } finally { release.resolve(); }
    const settled = await live;
    expect([fresh?.finalContent, settled.stopReason, settled.finalContent, cfg.contextWindowTokens]).toEqual(['new-client', 'completed', 'old-client', undefined]);
    expect(streaming ? old.chatStream : old.chat).toHaveBeenCalledTimes(2);
    expect([next.chat, next.chatStream].map(fn => (fn as any).mock.calls.length)).toEqual([1, 0]);
    const ctxs = (cps: Record<string, unknown>[]) => cps.filter(p => p.context_config_v1).map(p => p.context_config_v1);
    expect(ctxs(oldCps).length).toBeGreaterThan(0);
    for (const c of ctxs(oldCps)) expect(c).toMatchObject({ contextWindowTokens: 16000, maxTokens: 500, version: 'old-model' });
    expect(ctxs(newCps).length).toBeGreaterThan(0);
    for (const c of ctxs(newCps)) expect(c).toMatchObject({ contextWindowTokens: 8000, maxTokens: 250, version: 'new-model' });
  });

it('pins original provider across reactive compaction, synchronous start capture, and same-model credential reloads', async () => {
  let ordinary = 0, runner!: AgentRunner;
  const next = provider('new-model', 8000, 250, async () => done('wrong-client'));
  const old = provider('old-model', 16000, 500, async (_m, _t, o) => {
    expect(o).toMatchObject({ model: 'old-model', maxTokens: 500 });
    if (++ordinary === 1) { runner.setProvider(next); return { ...done(''), finishReason: 'error', error: 'context window exceeded' }; }
    return done('recovered-with-old-client');
  });
  old.chatStream = vi.fn(async (_m, t, _c, o) => { expect([t, o]).toEqual([[], expect.objectContaining({ model: 'old-model', maxTokens: 500 })]); return done(JSON.stringify(SUMMARY_OK)); });
  runner = new AgentRunner(old);
  const cp = vi.fn(async (_p: Record<string, unknown>) => {});
  const res = await runner.run(spec(runner, { initialMessages: [{ role: 'user', content: 'Inspect resources.' }, { role: 'assistant', content: 'Historical evidence. '.repeat(80) }, { role: 'user', content: 'Report.' }], checkpointCallback: cp }));
  expect([res.stopReason, res.finalContent, res.runtimeState?.providerAttempts]).toEqual(['completed', 'recovered-with-old-client', 3]);
  expect([(old.chat as any).mock.calls.length, (old.chatStream as any).mock.calls.length, (next.chat as any).mock.calls.length, (next.chatStream as any).mock.calls.length, (next.getModelCapabilities as any).mock.calls.length, (next.projectMessages as any).mock.calls.length]).toEqual([2, 1, 0, 0, 0, 0]);
  expect(cp).toHaveBeenCalledWith(expect.objectContaining({ context_summary_v1: expect.any(Object) }));

  // Synchronous capture before async prep
  const old2 = provider('old-model', 16000, 500, async () => done('old-client')), next2 = provider('new-model', 8000, 250, async () => done('new-client'));
  const r2 = new AgentRunner(old2), live2 = r2.run(spec(r2)); r2.setProvider(next2);
  const [f1, f2] = await Promise.all([live2, r2.run(spec(r2))]);
  expect([f1.finalContent, f2.finalContent, (old2.chat as any).mock.calls.length, (next2.chat as any).mock.calls.length]).toEqual(['old-client', 'new-client', 1, 1]);

  // Same-model credential reload
  const next3 = provider('same-model', 16000, 500, async () => done('replacement-client'));
  const old3 = provider('same-model', 16000, 500, async m => m.some(x => x.role === 'tool') ? done('original-client') : read);
  const r3 = new AgentRunner(old3), cfg3 = spec(r3);
  cfg3.tools.register(makeTool('read', async () => { r3.setProvider(next3); return 'evidence'; }));
  expect([(await r3.run(cfg3)).finalContent, (old3.chat as any).mock.calls.length, (next3.chat as any).mock.calls.length, (next3.getModelCapabilities as any).mock.calls.length]).toEqual(['original-client', 2, 0, 0]);
});
