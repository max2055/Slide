import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { InMemorySessionStore, ToolRegistry, RuntimeError, type LLMProvider, type LLMResponse, type Message, type StreamCallbacks } from '@slide/agent-core';
import { createDeferred, createTempDirTracker } from '../../../tests/helpers/index.js';
import { DirectAdapter } from '../direct-adapter.js';
import { ChatResponse } from '../chat-response.js';
import type { ChatEvent } from '../types.js';

const bad = '正在分析数据库状态……\n'.repeat(20);
const tempDirs = createTempDirTracker('candidate-');
afterEach(() => { vi.restoreAllMocks(); tempDirs.cleanup(); });

function provider(outputs: string[]) {
  const contexts: Message[][] = [], callbacks: StreamCallbacks[] = [];
  const value: LLMProvider = {
    getDefaultModel: () => 'fixture',
    getModelCapabilities: (model) => ({ model: model ?? 'fixture', contextWindowTokens: 200_000, preferredOutputTokens: 4096, source: 'configuration', version: 'test-fixture/v1' }),
    chat: async () => { throw new Error('unexpected non-streaming request'); },
    chatStream: async (messages, _tools, stream): Promise<LLMResponse> => {
      contexts.push(structuredClone(messages)); callbacks.push(stream);
      const content = outputs[Math.min(contexts.length - 1, outputs.length - 1)];
      await stream.onContentDelta(content);
      return { content, finishReason: 'stop', toolCalls: [], hasToolCalls: false, shouldExecuteTools: false, usage: {} };
    },
  };
  return { value, contexts, callbacks };
}

const mkAdapter = (llmProvider: LLMProvider, sessionManager?: InMemorySessionStore) =>
  new DirectAdapter({ ...(sessionManager ? { sessionManager } : { workspace: tempDirs.make() }), tools: new ToolRegistry(), llmProvider });

it.each(['complete', 'cancelled', 'error'] as const)('explicit empty %s overrides provisional text', (type) => {
  const response = new ChatResponse();
  response.observe({ type: 'text_delta', delta: bad });
  response.observe({ type, finalContent: '', error: 'failed' } as ChatEvent);
  expect(response.message()).toBeNull();
  response.observe({ type: 'text_delta', delta: bad });
  expect(response.message({ finalContent: '', stopReason: 'error' })).toBeNull();
});

it('retracts rejected attempts, excludes them from memory/file/next context, and ignores late deltas', async () => {
  const sessions = new InMemorySessionStore(), mock = provider([bad, '连接正常。']);
  const adapter = mkAdapter(mock.value, sessions);
  const events: ChatEvent[] = [];
  expect((await adapter.chat('test', '诊断数据库', (e) => { events.push(e); })).stopReason).toBe('completed');
  expect(events).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'text_delta', delta: '' })]));
  expect(events.map((e) => e.sequence)).toEqual(events.map((_, i) => i + 1));
  expect(events.filter((e) => e.type === 'text_delta').map((e) => e.attempt)).toEqual([1, 1, 2]);
  const count = events.length;
  await mock.callbacks[0].onContentDelta(bad);
  expect(events).toHaveLength(count);
  expect(JSON.stringify(sessions.getOrCreate('test').getHistory(120))).not.toContain('正在分析');
  sessions.invalidate('test');
  const hydrated = sessions.getOrCreate('test');
  expect(JSON.stringify(hydrated.getHistory(120))).not.toContain('正在分析');
  const complete = events.find((e) => e.type === 'complete');
  expect(complete?.messageParts).toMatchObject({ runTerminal: 'completed', durable: { kind: 'checkpoint' } });
  const { createMessageProjection, reduceMessageProjection, hydrateMessageProjection } = await import('@slide/agent-core/message-projection');
  const runId = complete!.projection!.runId;
  const live = events.reduce((s, e) => reduceMessageProjection(s, e.projection), createMessageProjection(runId));
  const history = hydrateMessageProjection(runId, hydrated.messages.map((m) => m.messageParts!));
  expect([live.terminal, history.terminal]).toEqual(['completed', 'completed']);
  expect(history.parts).toEqual(live.parts);
  await adapter.chat('test', '再次检查', () => {});
  expect(JSON.stringify(mock.contexts)).not.toContain('正在分析');
});

it('exhaustion emits one error; invoke never broadcasts completed for a rejected candidate', async () => {
  const mock1 = provider([bad]);
  const response = new ChatResponse(), events: ChatEvent[] = [];
  const res1 = await mkAdapter(mock1.value).chat('rejection-test', '诊断数据库', (e) => { response.observe(e); events.push(e); });
  expect(res1).toMatchObject({ finalContent: '', stopReason: 'error', resolution: { reasonCode: 'MODEL_REPETITION_LOOP' } });
  expect(events.filter((e) => ['complete', 'error', 'cancelled'].includes(e.type))).toHaveLength(1);
  expect(response.message(res1)).toBeNull();

  const mock2 = provider([bad]);
  mock2.value.chat = async () => ({ content: bad, reasoningContent: 'private analysis', finishReason: 'stop', toolCalls: [], usage: {}, shouldExecuteTools: false, hasToolCalls: false });
  const adapter2 = mkAdapter(mock2.value), sent: string[] = [];
  (adapter2 as any).sessionSubscribers.set('invoke-failure', new Set([Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0, send: (m: string, cb: () => void) => { sent.push(m); cb(); } })]));
  const res2 = await adapter2.invoke('invoke-failure', '诊断数据库');
  expect(res2).toMatchObject({ stopReason: 'error', resolution: { reasonCode: 'MODEL_REPETITION_LOOP' } });
  expect(sent.map((m) => JSON.parse(m).type)).toEqual(['error']);
  expect(JSON.stringify([res2, sent])).not.toContain('正在分析');
});

it.each(['cancel', 'callback-error', 'save-error'] as const)('cannot restore a rejected body after %s', async (failure) => {
  const sessions = new InMemorySessionStore(), ctrl = new AbortController(), response = new ChatResponse();
  if (failure === 'save-error') vi.spyOn(sessions, 'save').mockRejectedValue(new Error('storage unavailable'));
  const run = mkAdapter(provider([bad]).value, sessions).chat('failure', '诊断数据库', (e) => {
    response.observe(e);
    if (e.type === 'text_delta' && e.delta === '') {
      if (failure === 'cancel') ctrl.abort();
      if (failure === 'callback-error') throw new Error('event delivery failed');
    }
  }, undefined, ctrl.signal);
  if (failure === 'cancel') expect((await run).stopReason).toBe('cancelled');
  else await expect(run).rejects.toThrow();
  expect(response.message()).toBeNull();
  expect(JSON.stringify(sessions.getOrCreate('failure').getHistory(120))).not.toContain('正在分析');
});

it.each(['USER_CANCELLED', 'RUN_DEADLINE'] as const)('async retraction %s preserves counters and terminal marker', async (code) => {
  const sessions = new InMemorySessionStore(), ctrl = new AbortController();
  const result = await mkAdapter(provider([bad]).value, sessions).chat('async-stop', '诊断数据库', async (e) => {
    if (e.type === 'text_delta' && e.delta === '') { ctrl.abort(new RuntimeError(code, 'stop')); await Promise.resolve(); }
  }, undefined, ctrl.signal);
  const kind = code === 'RUN_DEADLINE' ? 'timed_out' : 'cancelled';
  expect(result.stopReason).toBe(kind);
  const cp = sessions.getOrCreate('async-stop').metadata.runtime_checkpoint!;
  expect(cp.terminal_resolution).toMatchObject({ kind, reasonCode: code });
  expect(cp.stream_state_v1).toMatchObject({ discardedBytes: Buffer.byteLength(bad) });
  expect(cp.runtime_state_v1).toMatchObject({ modelSteps: 1, providerAttempts: 1, unknownRequests: 1 });
  expect(JSON.stringify(sessions.getOrCreate('async-stop').getHistory(120))).not.toContain('正在分析');
});

it.each(['rejection', 'thinking-only', 'partial-tool'] as const)('isolates discarded reasoning and text after %s', async (failure) => {
  const sessions = new InMemorySessionStore(), mock = provider([bad, 'fresh answer']), partialDisplayed = createDeferred<void>();
  const orig = mock.value.chatStream;
  mock.value.chatStream = async (messages, tools, stream, options) => {
    const first = mock.contexts.length === 0;
    await stream.onThinkingDelta?.(first ? 'discarded thinking' : 'valid thinking');
    if (first && failure !== 'rejection') {
      mock.contexts.push(structuredClone(messages)); mock.callbacks.push(stream);
      if (failure === 'partial-tool') {
        await stream.onContentDelta('discarded text');
        await stream.onToolCallDelta?.({ id: 'provider-partial', index: 0, function: { name: 'query', arguments: '{"sql":' } } as any);
        await partialDisplayed.promise;
      }
      throw Object.assign(new Error('stream interrupted'), { code: 'ECONNRESET' });
    }
    return orig(messages, tools, stream, options);
  };
  const events: ChatEvent[] = [], response = new ChatResponse();
  const result = await mkAdapter(mock.value, sessions).chat('isolation', '诊断数据库', (e) => {
    events.push(e); response.observe(e);
    if (e.projection?.operations.some((op) => op.type === 'part.start' && op.part.type === 'tool_input')) partialDisplayed.resolve();
  });
  expect(result).toMatchObject({ stopReason: 'completed', thinkingContent: 'valid thinking' });
  if (failure === 'partial-tool') {
    expect(events.some((e) => e.projection?.operations.some((op) => op.type === 'part.start' && op.part.type === 'tool_input'))).toBe(true);
    expect(events.some((e) => e.type === 'tool_start')).toBe(false);
    const terminal = events.at(-1)!;
    expect(terminal.type).toBe('complete');
    expect(terminal.type === 'complete' && terminal.messageParts?.parts.some((p) => p.type === 'tool_input')).toBe(false);
  }
  expect(JSON.stringify([result, response.message(result), sessions.getOrCreate('isolation').getCanonicalPage().messages, mock.contexts])).not.toContain('discarded');
  const count = events.length;
  await mock.callbacks[0].onThinkingDelta?.('late thinking');
  await mock.callbacks[0].onContentDelta('late text');
  expect(events).toHaveLength(count);
});

it('handles persistence failure with Stop, failed finalization, continuation anchor cancel, and terminal checkpoint stop', async () => {
  const s1 = new InMemorySessionStore(), c1 = new AbortController(), e1: ChatEvent[] = [];
  vi.spyOn(s1, 'save').mockImplementationOnce(async () => { c1.abort(); throw new Error('storage failed'); });
  await expect(mkAdapter(provider(['safe']).value, s1).chat('storage-stop', '诊断数据库', (e) => { e1.push(e); }, undefined, c1.signal)).rejects.toThrow('storage failed');
  expect(e1.map((e) => e.type)).toEqual(['error']);

  const s2 = new InMemorySessionStore(), realSave2 = s2.save.bind(s2), e2: ChatEvent[] = [];
  vi.spyOn(s2, 'save').mockImplementation(async (s) => { if (s.messages.some((m) => m.role === 'assistant' && !m.tool_calls)) throw new Error('finalization failed'); await realSave2(s); });
  const a2 = mkAdapter(provider(['uncommitted candidate']).value, s2);
  await expect(a2.chat('finalization', 'diagnose', (e) => { e2.push(e); })).rejects.toThrow('finalization failed');
  expect(e2.at(-1)).toMatchObject({ type: 'error', finalContent: '' });
  expect(s2.getOrCreate('finalization').messages.filter((m) => m.role === 'assistant')).toEqual([]);
  s2.invalidate('finalization');
  const restored = s2.getOrCreate('finalization');
  (a2 as any).runner._restoreRuntimeCheckpoint(restored);
  expect(restored.messages.filter((m) => m.role === 'assistant')).toEqual([]);

  const s3 = new InMemorySessionStore(), c3 = new AbortController(), e3: ChatEvent[] = [];
  let reqs = 0;
  const contProv: LLMProvider = {
    ...provider([]).value,
    chatStream: async (_m, _t, c) => {
      const first = ++reqs === 1, text = first ? 'durable prefix' : 'discarded suffix';
      await c.onThinkingDelta?.(first ? 'durable reasoning' : 'discarded reasoning');
      await c.onContentDelta(text);
      return { content: text, finishReason: first ? 'length' : 'stop', toolCalls: [], usage: {}, hasToolCalls: false, shouldExecuteTools: false };
    },
  };
  const realSave3 = s3.save.bind(s3);
  vi.spyOn(s3, 'save').mockImplementation(async (s) => { await realSave3(s); if (s.metadata.runtime_checkpoint?.phase === 'final_response') c3.abort(); });
  const r3 = await mkAdapter(contProv, s3).chat('continuation', 'diagnose', (e) => { e3.push(e); }, undefined, c3.signal);
  expect(r3).toMatchObject({ stopReason: 'cancelled', finalContent: 'durable prefix', thinkingContent: 'durable reasoning' });
  expect(JSON.stringify(s3.getOrCreate('continuation').messages)).not.toContain('discarded');
  const cp3 = s3.getOrCreate('continuation').metadata.runtime_checkpoint!;
  expect(cp3.stream_state_v1).toMatchObject({ anchor: { text: 'durable prefix', reasoning: 'durable reasoning' } });
  expect(cp3.assistantMessage).toBeUndefined();
  expect(e3.at(-1)?.type).toBe('cancelled');

  const s4 = new InMemorySessionStore(), c4 = new AbortController(), mock4 = provider(['candidate']), orig4 = mock4.value.chatStream;
  mock4.value.chatStream = async (m, t, c, o) => { await c.onThinkingDelta?.('discarded reasoning'); return orig4(m, t, c, o); };
  const realSave4 = s4.save.bind(s4);
  vi.spyOn(s4, 'save').mockImplementation(async (s) => { await realSave4(s); if ((s.metadata.runtime_checkpoint?.terminal_resolution as any)?.kind === 'response_ready') c4.abort(); });
  const r4 = await mkAdapter(mock4.value, s4).chat('terminal-stop', 'diagnose', () => {}, undefined, c4.signal);
  expect(r4).toMatchObject({ stopReason: 'cancelled', finalContent: '' });
  expect(r4.thinkingContent).toBeUndefined();
  const cp4 = s4.getOrCreate('terminal-stop').metadata.runtime_checkpoint!;
  expect(cp4.terminal_resolution).toMatchObject({ kind: 'cancelled' });
  expect(cp4.assistantMessage).toBeUndefined();
  expect(JSON.stringify(s4.getOrCreate('terminal-stop').messages)).not.toContain('discarded');
});
