import { describe, expect, it, vi } from 'vitest';
import { StreamingCoordinator } from '../runtime/streaming-coordinator.js';
import { ModelStep } from '../runtime/model-step.js';
import { NoopHook } from '../runner.js';
import { OpenAIProvider } from '../openai-provider.js';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AgentHookContext, LLMProvider } from '../types.js';
import { deferred, FIXTURE_OPENAI_AUTH, makeProvider, makeReply, makeRunSpec } from './test-helpers.js';

const tick = () => new Promise<void>(r => setImmediate(r));
const response = makeReply('ab');
const fixture = (provider: LLMProvider, hook = new NoopHook()) => ({
  step: new ModelStep(provider),
  spec: makeRunSpec({ initialMessages: [], maxIterations: 1, hook, llmTimeoutS: 1 }),
  context: {
    iteration: 0, messages: [], response: null, usage: {}, toolCalls: [], toolResults: [], toolEvents: [],
    streamedContent: false, streamedReasoning: false, finalContent: null, stopReason: null, error: null,
  } as AgentHookContext,
});

describe('bounded streaming admission and ordered drain', () => {
  it.each([{ maxPendingEvents: 2, maxPendingBytes: 100 }, { maxPendingEvents: 100, maxPendingBytes: 8 }])(
    'includes active writes in both limits: %j', async limits => {
      const gate = deferred(), seen: string[] = [];
      const q = new StreamingCoordinator<string>(async v => { await gate.promise; seen.push(v); }, { ...limits, size: v => Buffer.byteLength(v), consumerTimeoutMs: 1000 });
      await q.enqueue('中文'); await q.enqueue('ab');
      let advanced = false; const third = q.enqueue('cd').then(() => { advanced = true; });
      await tick(); expect(advanced).toBe(false);
      expect(q.metrics.pendingEvents).toBeLessThanOrEqual(limits.maxPendingEvents);
      expect(q.metrics.pendingBytes).toBeLessThanOrEqual(limits.maxPendingBytes);
      gate.resolve(); await third; await q.drain();
      expect([seen, q.metrics.pendingBytes]).toEqual([['中文', 'ab', 'cd'], 0]);
    });

  it('merges adjacent raw text only, rejects oversized events, and surfaces consumer errors/timeouts', async () => {
    type Ev = { type: string; text: string };
    const gate = deferred(), seen: Ev[] = [];
    const q = new StreamingCoordinator<Ev>(async e => { await gate.promise; seen.push(e); }, {
      size: e => Buffer.byteLength(e.text) + 16,
      merge: (a, b) => a.type === 'text' && b.type === 'text' ? { type: 'text', text: a.text + b.text } : undefined,
    });
    for (const text of ['active', 'b', 'c', 'reasoning', 'tool', 'rejection', 'terminal']) {
      await q.enqueue({ type: ['active', 'b', 'c'].includes(text) ? 'text' : text, text });
    }
    let drained = false; const drain = q.drain().then(() => { drained = true; });
    await tick(); expect(drained).toBe(false);
    gate.resolve(); await drain;
    expect(seen.map(e => e.text)).toEqual(['active', 'bc', 'reasoning', 'tool', 'rejection', 'terminal']);

    const write = vi.fn();
    const qBig = new StreamingCoordinator<string>(write, { size: s => Buffer.byteLength(s), maxPendingBytes: 5 });
    await expect(qBig.enqueue('中文')).rejects.toMatchObject({ code: 'STREAM_EVENT_TOO_LARGE' });
    await expect(qBig.drain()).rejects.toMatchObject({ code: 'STREAM_EVENT_TOO_LARGE' });
    expect([write.mock.calls.length, qBig.metrics.pendingBytes]).toEqual([0, 0]);

    const gFail = deferred(), failed = vi.fn();
    const qFail = new StreamingCoordinator<string>(async () => { await gFail.promise; throw new Error('consumer failed'); }, { size: s => s.length, maxPendingEvents: 1, onError: failed });
    await qFail.enqueue('a'); const blk = qFail.enqueue('b');
    const chk = expect(blk).rejects.toMatchObject({ code: 'STREAM_CONSUMER_FAILED' });
    gFail.resolve(); await chk;
    await expect(qFail.drain()).rejects.toMatchObject({ code: 'STREAM_CONSUMER_FAILED' });
    expect([failed.mock.calls.length, qFail.metrics.pendingEvents]).toEqual([1, 0]);

    let active = 0;
    const qTo = new StreamingCoordinator<string>(async (_, sig) => {
      active++; try { await new Promise<void>(r => sig.addEventListener('abort', () => r(), { once: true })); } finally { active--; }
    }, { size: s => s.length, consumerTimeoutMs: 20 });
    await qTo.enqueue('a');
    await expect(qTo.drain()).rejects.toMatchObject({ code: 'STREAM_CONSUMER_TIMEOUT' });
    await tick(); expect([active, qTo.metrics.pendingEvents]).toEqual([0, 0]);
  });
});

describe('ModelStep reader/writer lifecycle', () => {
  it('publishes waiting/generating phases, advances reader before slow hooks, and decodes real OpenAI SSE streams', async () => {
    const g1 = deferred(), e1 = deferred(), phases: string[] = [];
    const p1 = makeProvider({ chat: async () => response, chatStream: async (_, __, cb) => {
      e1.resolve(); await g1.promise; await cb.onThinkingDelta?.('actual reasoning'); await cb.onContentDelta('a'); return response;
    } });
    const h1 = Object.assign(new NoopHook(), { wantsStreaming: () => true });
    const f1 = fixture(p1, h1); f1.spec.onRuntimePhase = ph => { phases.push(ph); };
    const r1 = f1.step.request(f1.spec, [], h1, f1.context);
    await e1.promise; expect(phases).toEqual(['waiting_model']);
    g1.resolve(); await r1; expect(phases).toEqual(['waiting_model', 'generating']);

    const g2 = deferred(), rd2 = deferred(), s2: string[] = [];
    const p2 = makeProvider({ chat: async () => response, chatStream: async (_, __, cb) => {
      await cb.onContentDelta('a'); await cb.onThinkingDelta?.('r'); await cb.onContentDelta('b'); rd2.resolve(); return response;
    } });
    const h2 = Object.assign(new NoopHook(), { wantsStreaming: () => true, onStream: async (_: AgentHookContext, t: string) => { await g2.promise; s2.push(t); }, emitReasoning: async (t: string | null) => { s2.push(t!); } });
    const f2 = fixture(p2, h2); let ret2 = false;
    const r2 = f2.step.request(f2.spec, [], h2, f2.context).then(r => { ret2 = true; return r; });
    await rd2.promise; expect([ret2, s2]).toEqual([false, []]);
    g2.resolve(); await r2; expect(s2).toEqual(['a', 'r', 'b']);

    const server = createServer((_, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const chunk of [
        { delta: { reasoning_content: '推理' } }, { delta: { content: '答' } },
        { delta: { tool_calls: [{ index: 0, id: 'tool-one', function: { name: 'read', arguments: '{"x":' } }] } },
        { delta: { content: '案', tool_calls: [{ index: 0, function: { arguments: '1}' } }] } },
        { delta: {}, finish_reason: 'tool_calls' },
      ]) { const ev = `data: ${JSON.stringify({ id: 'fixture', choices: [chunk] })}\n\n`; res.write(ev.slice(0, 7)); res.write(ev.slice(7)); }
      res.end('data: [DONE]\n\n');
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const g3 = deferred(), rd3 = deferred(), s3: string[] = [];
    const h3 = Object.assign(new NoopHook(), { wantsStreaming: () => true, emitReasoning: async (t: string | null) => { await g3.promise; s3.push(t!); }, onStream: async (_: AgentHookContext, t: string) => { s3.push(t); } });
    const p3 = new OpenAIProvider({ ...FIXTURE_OPENAI_AUTH, baseURL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1` });
    const f3 = fixture(p3, h3); f3.spec.onProviderRequest = req => { void req.then(() => rd3.resolve(), () => rd3.resolve()); };
    try {
      let ret3 = false;
      const req = f3.step.request(f3.spec, [], h3, f3.context).then(v => { ret3 = true; return v; });
      await rd3.promise; expect([ret3, s3]).toEqual([false, []]);
      g3.resolve();
      expect(await req).toMatchObject({ content: '答案', reasoningContent: '推理', finishReason: 'tool_calls', toolCalls: [{ id: 'tool-one', name: 'read', arguments: { x: 1 } }], shouldExecuteTools: true });
      expect(s3).toEqual(['推理', '答', '案']);
    } finally { g3.resolve(); server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); }
  });

  it.each(['stop', 'request', 'idle', 'consumer', 'failure'] as const)('converges at high water on %s', async mode => {
    let writers = 0, ended = false, sig: AbortSignal | undefined; const first = deferred();
    const provider = makeProvider({ chat: async () => response, chatStream: async (_, __, cb, o) => {
      sig = o?.signal; try { for (let i = 0; i < 100; i++) await cb.onThinkingDelta?.('x'); return response; } finally { ended = true; }
    } });
    const ctrl = new AbortController();
    const hook = Object.assign(new NoopHook(), { wantsStreaming: () => true, emitReasoning: async (_: string | null, s?: AbortSignal) => {
      writers++; first.resolve();
      try { if (mode === 'failure') throw new Error('write rejected'); await new Promise<void>(r => s!.addEventListener('abort', () => r(), { once: true })); } finally { writers--; }
    } });
    const f = fixture(provider, hook); f.spec.signal = ctrl.signal;
    f.spec.streamingLimits = { maxPendingEvents: 1, maxPendingBytes: 100, consumerTimeoutMs: mode === 'consumer' ? 20 : 1000 };
    if (mode === 'request') f.spec.llmTimeoutS = 0.02;
    if (mode === 'idle') f.spec.streamIdleTimeoutS = 0.02;
    const expected = { stop: 'USER_CANCELLED', request: 'MODEL_REQUEST_TIMEOUT', idle: 'MODEL_IDLE_TIMEOUT', consumer: 'STREAM_CONSUMER_TIMEOUT', failure: 'STREAM_CONSUMER_FAILED' }[mode];
    const chk = expect(f.step.request(f.spec, [], hook, f.context)).rejects.toMatchObject({ code: expected });
    await first.promise; if (mode === 'stop') ctrl.abort(); await chk;
    await tick(); expect([writers, ended, sig?.aborted]).toEqual([0, true, true]);
  });
});
