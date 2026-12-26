import { recordVerifiedCredential } from '../../auth/chat-credential.js';
import { afterEach, it, expect, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { setImmediate as nextTick } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { WebSocket } from 'ws';
import { ToolRegistry, type LLMProvider } from '@slide/agent-core';
import { reduceDisplayStream, type DisplayStreamState, type DisplayStreamEvent } from '@slide/agent-core/display-stream';
import { DirectAdapter } from '../direct-adapter.js';
import { createMessageProjection, reduceMessageProjection, type ProjectionFrame } from '@slide/agent-core/message-projection';
import { canonicalStore } from '../canonical-store.js';
import { agentRunService } from '../agent-run-service.js';
import { chatDatabaseService } from '../../chat-database-service.js';
import { ChatForbiddenError } from '../../auth/chat-authorization.js';
import type { ActorContext } from '../../auth/actor-context.js';
import { createDeferred, createTempDirTracker, createTestActor } from '../../../tests/helpers/index.js';

const dirs = createTempDirTracker('display-ws-');
afterEach(() => { dirs.cleanup(); vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const actor: ActorContext = createTestActor({ userId: 81, username: 'fixture', roles: ['admin'], permissions: ['chat:view'], sessionVersion: 1, instanceScopes: {}, requestId: 'display-stream-fixture' });
const verifiedActor = () => recordVerifiedCredential(actor, 'unit-token', Date.now() / 1000 + 3600);
verifiedActor();
const final = { content: 'end', finishReason: 'stop' as const, toolCalls: [], usage: {}, shouldExecuteTools: false, hasToolCalls: false };
const baseProvider = (overrides: Partial<LLMProvider> = {}): LLMProvider => ({ getDefaultModel: () => 'fixture', chat: async () => final, chatStream: async () => final, ...overrides });

function mockBoundaries() {
  vi.stubEnv('AGENT_WS_PORT', '0');
  vi.stubEnv('JWT_SECRET_KEY', 'fixture-only-secret-long-enough-for-tests');
  vi.spyOn(canonicalStore, 'getPage').mockResolvedValue({ messages: [], nextBefore: null });
  vi.spyOn(canonicalStore, 'appendToolFacts').mockResolvedValue(undefined);
  vi.spyOn(canonicalStore, 'saveCheckpoint').mockResolvedValue(undefined);
  vi.spyOn(chatDatabaseService, 'getSessionMetadata').mockResolvedValue(null);
  vi.spyOn(chatDatabaseService, 'authorizeSession').mockResolvedValue({} as any);
  vi.spyOn(chatDatabaseService, 'addMessage').mockResolvedValue(1);
  vi.spyOn(agentRunService, 'pendingCompletions').mockResolvedValue([]);
}

async function peer(port: number, subscriptionId: string) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}`), events: any[] = [], received = new Map<any, number>(), listeners = new Set<() => void>();
  socket.on('message', raw => { const e = JSON.parse(raw.toString()); events.push(e); received.set(e, performance.now()); for (const n of listeners) n(); });
  const wait = (pred: () => boolean) => new Promise<void>((resolve, reject) => {
    const finish = () => { if (!pred()) return; clearTimeout(timer); listeners.delete(finish); resolve(); };
    const timer = setTimeout(() => { listeners.delete(finish); reject(new Error(`WS timeout: ${events.map(e => `${e.type}:${e.error ?? ''}`).slice(-15).join(',')}`)); }, 10_000);
    listeners.add(finish); finish();
  });
  await once(socket, 'open');
  socket.send(JSON.stringify({ type: 'auth', token: 'fixture-token', capabilities: ['parts-stream-v1'] }));
  await wait(() => events.some(e => e.type === 'auth_ok'));
  return { socket, events, received, wait, subscriptionId, watch: (cursor?: unknown) => socket.send(JSON.stringify({ type: 'chat.watch', sessionKey: 'fixture', subscriptionId, cursor })) };
}

async function withAdapter(
  opts: { llmProvider?: LLMProvider; tools?: ToolRegistry; toolsForActor?: () => ToolRegistry; displayStreamLimits?: any; actorContextService?: any },
  fn: (ctx: { adapter: DirectAdapter; server: any; port: number; sockets: WebSocket[] }) => Promise<void>,
) {
  mockBoundaries();
  const adapter = new DirectAdapter({
    workspace: dirs.make(), tools: opts.tools ?? new ToolRegistry(), llmProvider: opts.llmProvider ?? baseProvider(),
    ...(opts.toolsForActor ? { toolsForActor: opts.toolsForActor } : {}),
    ...(opts.displayStreamLimits ? { displayStreamLimits: opts.displayStreamLimits } : {}),
    actorContextService: opts.actorContextService ?? { authenticateAccessToken: vi.fn().mockResolvedValue(verifiedActor()), revalidateActor: vi.fn().mockResolvedValue(verifiedActor()) },
  });
  const sockets: WebSocket[] = [];
  try {
    await adapter.start();
    const server = (adapter as any).wsServer;
    if (!server.address()) await once(server, 'listening');
    await fn({ adapter, server, port: server.address().port, sockets });
  } finally { for (const s of sockets) s.close(); await adapter.dispose(); }
}

function fold(events: DisplayStreamEvent[], subscriptionId: string, previous?: DisplayStreamState) {
  let state: DisplayStreamState = previous ? { ...previous, subscriptionId } : { subscriptionId, recovering: true };
  for (const event of events) if (event.stream && event.stream.runId !== 'cold') state = reduceDisplayStream(state, event).state;
  return state;
}

function measure(events: any[]) {
  let body = 0, total = 0;
  const walk = (v: any, key = '') => {
    if (typeof v === 'string') { if (['delta', 'partText', 'finalContent', 'thinkingContent', 'text', 'content'].includes(key)) body += Buffer.byteLength(JSON.stringify(v)); return; }
    if (v && typeof v === 'object') for (const [k, c] of Object.entries(v)) walk(c, k);
  };
  for (const e of events) { total += Buffer.byteLength(JSON.stringify(e)) + 14; walk(e); }
  return { wsBytes: total, bodyBytes: body, metadataAndFrameBytes: total - body, frames: events.length };
}

it('MAX-128 accepted receipt precedes actual waiting-model phase within 100ms over real WS', async () => {
  const gate = createDeferred<void>();
  const llmProvider = baseProvider({ chatStream: async (_, __, cb) => { await gate.promise; await cb.onContentDelta('end'); return final; } });
  await withAdapter({ llmProvider }, async ({ adapter, port, sockets }) => {
    vi.spyOn(agentRunService, 'findByIdempotencyKey').mockResolvedValue(null);
    vi.spyOn(agentRunService, 'claim').mockResolvedValue({ created: true, run: { id: 'admitted-run', actorId: actor.userId, sessionId: 'fixture', messageId: 'admitted-message', idempotencyKey: 'admitted-key', state: 'running' } });
    vi.spyOn(agentRunService, 'complete').mockImplementation(async (run, event) => ({ ...run, state: 'completed', result: { event } }));
    vi.spyOn(adapter as any, 'extractCompletedMemory').mockResolvedValue(undefined);
    try {
      const live = await peer(port, 'admission'); sockets.push(live.socket); live.watch();
      live.socket.send(JSON.stringify({ type: 'chat.send', sessionKey: 'fixture', message: 'phase', messageId: 'admitted-message', idempotencyKey: 'admitted-key', subscriptionId: 'admission' }));
      await live.wait(() => live.events.some(e => e.snapshot?.phase === 'waiting_model' || e.projection?.operations.some((op: any) => op.type === 'run.status' && op.phase === 'waiting_model')));
      const accepted = live.events.find(e => e.type === 'run.started');
      const waiting = live.events.find(e => e.snapshot?.phase === 'waiting_model' || e.projection?.operations.some((op: any) => op.type === 'run.status' && op.phase === 'waiting_model'));
      const acceptedToActualMs = live.received.get(waiting)! - live.received.get(accepted)!;
      expect(acceptedToActualMs).toBeGreaterThanOrEqual(0); expect(acceptedToActualMs).toBeLessThanOrEqual(100);
      expect(live.events.flatMap(e => e.projection?.operations ?? []).some(op => op.phase === 'generating')).toBe(false);
      if (process.env.MAX128_ACCEPTANCE_METRICS_FILE) writeFileSync(process.env.MAX128_ACCEPTANCE_METRICS_FILE, JSON.stringify({ acceptedToActualMs, clock: 'same Node performance.now at real authenticated WS receipt', storage: 'mocked admission/completion; provider held before first output; no paid model' }, null, 2));
      gate.resolve(); await live.wait(() => live.events.some(e => e.type === 'run.snapshot' && e.run?.state === 'completed'));
    } finally { gate.resolve(); }
  });
}, 15_000);

it('real WS single-track peers, disconnect/refresh, capture suffix and bounded long result preserve projection without tool replay', async () => {
  const toolGate = createDeferred<void>(); let executions = 0, requests = 0;
  const tools = new ToolRegistry();
  tools.register({
    name: 'query', description: 'fixture', parameters: { type: 'object', properties: {} }, readOnly: true, exclusive: false, concurrencySafe: true,
    execute: async (_a, ctx) => { executions++; await ctx?.progressCallback?.({ completed: 1, total: 2 }); await toolGate.promise; return { success: true, rows: ['r'.repeat(300_000)] }; },
  });
  const chunk = 'a'.repeat(100);
  const llmProvider = baseProvider({
    getModelCapabilities: () => ({ version: 'fixture/v1', model: 'fixture', contextWindowTokens: 200_000, maxOutputTokens: 4096, source: 'configuration' }),
    chatStream: async (_m, _t, cb) => {
      if (requests++ === 0) {
        await cb.onThinkingDelta?.('thought');
        for (let i = 0; i < 1000; i++) { await cb.onContentDelta(chunk); await nextTick(); }
        return { ...final, content: chunk.repeat(1000), finishReason: 'tool_calls', shouldExecuteTools: true, hasToolCalls: true, toolCalls: [{ id: 'tool', name: 'query', arguments: {} }] };
      }
      await cb.onContentDelta('end'); return final;
    },
  });
  await withAdapter({ tools, toolsForActor: () => tools, llmProvider }, async ({ adapter, server, port, sockets }) => {
    const published = new Map<number, number>(), serverTimings: Array<{ type: string; queueFromLastOperationMs?: number; sendCallbackMs: number }> = [];
    const publish = (adapter as any).displayStreams.publish.bind((adapter as any).displayStreams);
    vi.spyOn((adapter as any).displayStreams, 'publish').mockImplementation((s: string, f: ProjectionFrame) => { published.set(f.sequence, performance.now()); return publish(s, f); });
    server.on('connection', (socket: any) => {
      const nativeSend = socket.send.bind(socket);
      socket.send = (data: string, cb: (error?: Error) => void) => {
        const e = JSON.parse(String(data)), at = performance.now(), queued = published.get(e.projection?.sequence);
        nativeSend(data, (err?: Error) => { serverTimings.push({ type: e.type, ...(queued !== undefined ? { queueFromLastOperationMs: at - queued } : {}), sendCallbackMs: performance.now() - at }); cb?.(err); });
      };
    });
    try {
      const sender = await peer(port, 'sender'); sockets.push(sender.socket); sender.watch();
      const modern = await peer(port, 'live'); sockets.push(modern.socket); modern.watch();
      const modern2 = await peer(port, 'other'); sockets.push(modern2.socket); modern2.watch();
      await modern2.wait(() => modern2.events.some(e => e.type === 'stream.snapshot'));
      const sendAt = performance.now();
      sender.socket.send(JSON.stringify({ type: 'chat.send', sessionKey: 'fixture', message: 'stream fixture', subscriptionId: 'sender' }));
      await modern.wait(() => executions > 0 && modern.events.some(e => e.projection?.operations.some((o: any) => o.type === 'tool.state' && o.event.phase === 'running')));
      expect(executions).toBe(1);
      const before = fold(modern.events, 'live'), streamRun = before.cursor!.runId;
      expect(before.projection?.parts.some(p => p.part.type === 'tool_call' && p.part.tool?.phase === 'running')).toBe(true);
      modern.socket.close(); await once(modern.socket, 'close');
      const resumed = await peer(port, 'resumed'), refresh = await peer(port, 'refresh');
      sockets.push(resumed.socket, refresh.socket);
      resumed.watch(before.cursor); refresh.watch();
      await refresh.wait(() => refresh.events.some(e => e.type === 'stream.snapshot' && e.stream.runId === streamRun));
      const restored = fold(refresh.events, 'refresh');
      expect(restored.projection?.parts.map(p => p.part.id)).toEqual(before.projection?.parts.map(p => p.part.id));
      expect([restored.projection?.phase, restored.projection?.attempt, restored.projection?.anchorId]).toEqual([before.projection?.phase, before.projection?.attempt, before.projection?.anchorId]);
      toolGate.resolve();
      const term = (p: typeof modern) => p.events.some(e => e.snapshot?.terminal || e.projection?.operations.some((o: any) => o.type === 'run.terminal'));
      await Promise.all([modern2.wait(() => term(modern2)), resumed.wait(() => term(resumed)), refresh.wait(() => term(refresh)), sender.wait(() => term(sender))]);
      const uninterrupted = fold(modern2.events, 'other'), continuation = fold(resumed.events, 'resumed', before), fresh = fold(refresh.events, 'refresh'), senderState = fold(sender.events, 'sender');
      expect(continuation.projection).toEqual(uninterrupted.projection); expect(fresh.projection).toEqual(uninterrupted.projection); expect(senderState.projection).toEqual(uninterrupted.projection);
      expect(fresh.projection?.terminal).toBe('completed'); expect(fresh.projection?.durable).toBeTruthy();
      const phases = modern2.events.flatMap(e => e.projection?.operations ?? []).filter(op => op.type === 'run.status').map(op => op.phase);
      expect(phases).toEqual(expect.arrayContaining(['waiting_model', 'generating', 'tools', 'saving']));
      const sendToFirstPhaseMs = modern2.received.get(modern2.events.find(e => e.projection?.operations.some((op: any) => op.type === 'run.status')))! - sendAt;
      expect(sendToFirstPhaseMs).toBeLessThanOrEqual(100);
      if (process.env.MAX128_SERVER_METRICS_FILE) writeFileSync(process.env.MAX128_SERVER_METRICS_FILE, JSON.stringify({ sendToFirstPhaseMs, phases, timing: 'local WS sender/receiver performance.now for send-to-state; server publish-to-writer/send callback measured in server monotonic clock separately; queue duration starts at last operation in coalesced frame', raw: serverTimings }, null, 2));
      expect(fresh.projection?.parts.filter(p => p.part.type === 'tool_call')).toHaveLength(1);
      expect(executions).toBe(1); expect(requests).toBe(2);
      expect(modern2.events.some(e => e.type === 'text_delta' || e.type === 'complete')).toBe(false);
      expect(sender.events.some(e => e.type === 'text_delta' || e.type === 'complete')).toBe(false);
      expect(uninterrupted.projection?.parts.filter(p => p.part.type === 'text').map(p => 'text' in p.part ? p.part.text : '').join('')).toBe(chunk.repeat(1000) + 'end');
      const newBytes = measure(modern2.events);
      expect(newBytes.bodyBytes).toBeLessThan(700_000);
      process.stdout.write('MAX-127 WS payload fixture ' + JSON.stringify({ fragments: 1000, generatedBodyBytes: 100_000, sample: 'one run/two peers; per-provider-fragment setImmediate', parts: newBytes, capacity: (adapter as any).displayStreams.stats() }) + '\n');
    } finally { toolGate.resolve(); }
  });
}, 30_000);

it('real WS receive fault injection makes Gateway drop duplicates/old subscriptions and recover gaps without chat.send', async () => {
  const { JSDOM } = createRequire(new URL('../../../../../frontend/package.json', import.meta.url))('jsdom');
  const dom = new JSDOM('', { url: 'http://localhost' });
  for (const key of ['window', 'document', 'HTMLElement', 'customElements', 'localStorage', 'location', 'navigator']) vi.stubGlobal(key, dom.window[key]);
  const { DirectGatewayClient, handleDirectAdapterEvent, flushDirectStreamUpdates } = await import(new URL('../../../../../frontend/src/app/ui/direct-gateway.ts', import.meta.url).pathname);
  const { getChatProjection } = await import(new URL('../../../../../frontend/src/app/ui/chat/message-projection.ts', import.meta.url).pathname);
  const gate = createDeferred<void>(); let entered = false;
  const llmProvider = baseProvider({ chatStream: async (_m, _t, c) => { await c.onContentDelta('first'); entered = true; await gate.promise; await c.onContentDelta('second'); return { ...final, content: 'firstsecond' }; } });
  const host: any = { sessionKey: 'fixture', chatRunId: null, chatStream: '', chatThinkingText: '', chatMessageProjection: null, chatMessages: [], chatQueue: [], chatSending: false, settings: { lastActiveSessionKey: '' }, applySettings() {}, refreshSessionsAfterChat: new Set(), client: null };
  const gateway = new DirectGatewayClient({ onEvent: (e: any) => handleDirectAdapterEvent(host, e), onStateChange: () => {} });
  try {
    await withAdapter({ llmProvider }, async ({ port, sockets }) => {
      try {
        const live = await peer(port, 'native'); sockets.push(live.socket);
        Object.assign(gateway as any, { ws: live.socket, authenticated: true });
        (gateway as any).streamSubscriptions.set('fixture', 'native');
        live.watch();
        live.socket.send(JSON.stringify({ type: 'chat.send', sessionKey: 'fixture', message: 'fixture', subscriptionId: 'admission-old' }));
        live.watch();
        await live.wait(() => entered && live.events.some(e => e.projection?.operations.some((o: any) => o.type === 'part.start')));
        const stream = live.events.filter(e => e.stream && e.stream.runId !== 'cold');
        expect(stream.every(e => e.stream.subscriptionId === 'native')).toBe(true);
        for (const e of stream) (gateway as any).dispatchEvent(e);
        flushDirectStreamUpdates(host);
        const runId = stream.at(-1).stream.runId, oldState = getChatProjection(host, runId);
        expect(host.chatStream).toBe('first');
        (gateway as any).dispatchEvent(stream.at(-1)); expect(getChatProjection(host, runId)).toBe(oldState);
        const lost = structuredClone(stream.at(-1)); lost.stream.fromSeq += 2; lost.stream.toSeq += 2;
        lost.projection = { version: 1, runId, attempt: 1, sequence: lost.projection.sequence + 2, operations: [{ type: 'part.append', partId: oldState.parts[0].part.id, text: 'bad' }] };
        const sends: any[] = [], origSend = live.socket.send.bind(live.socket);
        vi.spyOn(live.socket, 'send').mockImplementation(((d: any, ...r: any[]) => { sends.push(JSON.parse(String(d))); return origSend(d, ...r); }) as any);
        (gateway as any).dispatchEvent(lost);
        expect(sends.map(e => e.type)).toEqual(['chat.watch']); expect(getChatProjection(host, runId)).toBe(oldState);
        const subId = sends[0].subscriptionId;
        await live.wait(() => live.events.some(e => e.type === 'stream.snapshot' && e.stream.subscriptionId === subId));
        (gateway as any).dispatchEvent(live.events.find(e => e.type === 'stream.snapshot' && e.stream.subscriptionId === subId));
        (gateway as any).dispatchEvent(lost); expect(host.chatStream).toBe('first');
        gate.resolve();
        await live.wait(() => live.events.some(e => e.projection?.operations.some((o: any) => o.type === 'run.terminal')));
        for (const e of live.events.filter(e => e.type === 'stream.delta' && e.stream.subscriptionId === subId)) (gateway as any).dispatchEvent(e);
        expect(getChatProjection(host, runId).terminal).toBe('completed');
        expect(getChatProjection(host, runId).parts.filter((p: any) => p.part.type === 'text').map((p: any) => p.part.text).join('')).toBe('firstsecond');
        expect(sends.every(e => e.type !== 'chat.send')).toBe(true);
      } finally { gate.resolve(); }
    });
  } finally { gate.resolve(); flushDirectStreamUpdates(host); gateway.disconnect(); dom.window.close(); }
}, 20_000);

it('MAX-454 real WS publishes only reducer-accepted frames and agrees with fresh history snapshots', async () => {
  await withAdapter({}, async ({ adapter, port, sockets }) => {
    const live = await peer(port, 'live'); sockets.push(live.socket); live.watch();
    await live.wait(() => live.events.some(e => e.type === 'stream.snapshot'));
    const hub = (adapter as any).displayStreams;
    hub.start('fixture', 'run', 'turn', () => createMessageProjection('run'));
    const frame: ProjectionFrame = { version: 1, runId: 'run', attempt: 2, sequence: 1, operations: [{ type: 'run.status', phase: 'preparing' }] };
    hub.publish('fixture', frame);
    hub.publish('fixture', { ...frame, attempt: 1, sequence: 2, operations: [{ type: 'run.status', phase: 'saving' }] });
    hub.publish('fixture', { ...frame, sequence: 3, operations: [{ type: 'unknown' }] } as unknown as ProjectionFrame);
    hub.publish('fixture', { ...frame, sequence: 2, operations: [{ type: 'run.status', phase: 'generating' }] });
    await live.wait(() => live.events.some(e => e.projection?.sequence === 2 && e.projection.attempt === 2));
    const fresh = await peer(port, 'fresh'); sockets.push(fresh.socket); fresh.watch();
    await fresh.wait(() => fresh.events.some(e => e.snapshot?.runId === 'run'));
    expect(live.events.filter(e => e.type === 'stream.delta').map(e => e.projection.sequence)).toEqual([2]);
    expect(fold(live.events, 'live').projection).toEqual(fold(fresh.events, 'fresh').projection);
    expect(fresh.events.find(e => e.snapshot?.runId === 'run').stream.toSeq).toBe(1);
  });
}, 15_000);

it('real WS isolates a stalled write callback peer, evicts cache epochs and still delivers normal terminal', async () => {
  await withAdapter({ displayStreamLimits: { maxRuns: 1 } }, async ({ adapter, server, port, sockets }) => {
    const normal = await peer(port, 'normal'), slow = await peer(port, 'slow');
    sockets.push(normal.socket, slow.socket); normal.watch(); slow.watch();
    await Promise.all([normal.wait(() => normal.events.some(e => e.type === 'stream.snapshot')), slow.wait(() => slow.events.some(e => e.type === 'stream.snapshot'))]);
    const srvSock = (p: typeof normal) => [...server.clients].find((ws: any) => ws._socket.remotePort === (p.socket as any)._socket.localPort) as WebSocket;
    (adapter as any).sendSocketEvent(srvSock(normal), { type: 'run.snapshot', sessionKey: 'fixture', run: { id: 'stored', sessionId: 'fixture', messageId: 'stored-message', idempotencyKey: 'stored-key', state: 'completed', result: { event: { type: 'complete', finalContent: 'x'.repeat(2_000_000) } } } });
    await normal.wait(() => normal.events.some(e => e.type === 'run.snapshot'));
    const status = normal.events.find(e => e.type === 'run.snapshot');
    expect(status.run.state).toBe('completed'); expect(status.run.result).toBeUndefined(); expect(Buffer.byteLength(JSON.stringify(status))).toBeLessThan(1024);
    const slowServer = srvSock(slow); vi.spyOn(slowServer, 'send').mockImplementation(() => {});
    const hub = (adapter as any).displayStreams; let state = createMessageProjection('run');
    hub.start('fixture', 'run', 'turn', () => state);
    const pub = (operations: ProjectionFrame['operations']) => { const f: ProjectionFrame = { version: 1, runId: 'run', attempt: 1, sequence: state.sequence + 1, operations }; state = reduceMessageProjection(state, f); hub.publish('fixture', f); };
    pub([{ type: 'part.start', messageId: 'message', part: { id: 'part', type: 'text', text: 'visible', source: 'fact', status: 'partial' } }]);
    await normal.wait(() => normal.events.some(e => e.stream?.runId === 'run'));
    const firstEpoch = normal.events.find(e => e.stream?.runId === 'run').stream.streamEpoch;
    hub.start('other', 'other-run', 'other-turn', () => createMessageProjection('other-run'));
    hub.publish('other', { version: 1, runId: 'other-run', attempt: 0, sequence: 1, operations: [{ type: 'run.status', phase: 'generating' }] });
    pub([{ type: 'run.status', phase: 'tools' }]);
    await normal.wait(() => normal.events.some(e => e.stream?.runId === 'run' && e.stream.streamEpoch !== firstEpoch));
    const closed = once(slow.socket, 'close');
    for (let i = 0; i < 140; i++) { pub([{ type: 'run.status', phase: i % 2 ? 'tools' : 'generating' }]); await nextTick(); }
    expect((await closed)[0]).toBe(4009);
    const pending = (adapter as any).socketWriter.pending.get(slowServer);
    expect(pending.events).toBeLessThanOrEqual(128); expect(pending.bytes).toBeLessThanOrEqual(1024 * 1024);
    pub([{ type: 'run.terminal', outcome: 'failed' }]);
    await normal.wait(() => normal.events.some(e => e.projection?.operations.some((o: any) => o.type === 'run.terminal')));
    expect(normal.socket.readyState).toBe(WebSocket.OPEN);
    expect(hub.stats().runs).toBeLessThanOrEqual(1); expect(hub.stats().bytes).toBeLessThanOrEqual(hub.limits.maxGlobalBytes);
  });
}, 15_000);

it('session auth lease keeps per-token streaming checks O(1) while revalidating authoritative frames on revoke', async () => {
  const revalidateActor = vi.fn().mockResolvedValue(verifiedActor());
  await withAdapter({
    actorContextService: { authenticateAccessToken: vi.fn().mockResolvedValue(verifiedActor()), revalidateActor },
    llmProvider: baseProvider({ chatStream: async (_m, _t, cb) => { for (let i = 0; i < 60; i++) { await cb.onContentDelta(`chunk-${i} `); await nextTick(); } return { ...final, content: Array.from({ length: 60 }, (_, i) => `chunk-${i} `).join('') }; } }),
  }, async ({ port, sockets }) => {
    const authorizeSpy = vi.mocked(chatDatabaseService.authorizeSession);
    const live = await peer(port, 'lease'); sockets.push(live.socket); live.watch();
    await live.wait(() => live.events.some(e => e.type === 'stream.snapshot'));
    revalidateActor.mockClear(); authorizeSpy.mockClear();
    live.socket.send(JSON.stringify({ type: 'chat.send', sessionKey: 'fixture', message: 'lease check', subscriptionId: 'lease' }));
    await live.wait(() => live.events.some(e => e.projection?.operations.some((o: any) => o.type === 'run.terminal')));
    expect(revalidateActor.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(revalidateActor.mock.calls.length).toBeLessThanOrEqual(10);
    expect(authorizeSpy.mock.calls.length).toBeLessThanOrEqual(10);
  });

  let revokeAccess = false;
  await withAdapter({
    llmProvider: baseProvider({ chatStream: async (_m, _t, cb) => { await cb.onContentDelta('first-chunk '); await nextTick(); revokeAccess = true; return { ...final, content: 'first-chunk secret-final-output' }; } }),
  }, async ({ port, sockets }) => {
    vi.spyOn(chatDatabaseService, 'authorizeSession').mockImplementation(async () => { if (revokeAccess) throw new ChatForbiddenError(); return {} as any; });
    const live = await peer(port, 'revoke-check'); sockets.push(live.socket); live.watch();
    await live.wait(() => live.events.some(e => e.type === 'stream.snapshot'));
    live.socket.send(JSON.stringify({ type: 'chat.send', sessionKey: 'fixture', message: 'check revoke', subscriptionId: 'revoke-check' }));
    await new Promise(r => setTimeout(r, 250));
    expect(live.events.some(e => e.type === 'response' && String(e.content ?? '').includes('secret-final-output'))).toBe(false);
    expect(live.events.some(e => e.type === 'message_parts')).toBe(false);
    expect(live.events.some(e => e.projection?.operations?.some((o: any) => o.type === 'run.terminal' || o.type === 'parts.persisted'))).toBe(false);
  });
}, 15_000);

it('marks DisplayStreamAuthority failed on crash and serializes pipelined chat.watch behind in-flight auth', async () => {
  await withAdapter({ llmProvider: baseProvider({ chatStream: async () => { throw new Error('simulated upstream crash'); } }) }, async ({ port, sockets }) => {
    const live = await peer(port, 'live'); sockets.push(live.socket); live.watch();
    await live.wait(() => live.events.some(e => e.type === 'stream.snapshot'));
    live.socket.send(JSON.stringify({ type: 'chat.send', sessionKey: 'fixture', message: 'boom', subscriptionId: 'live' }));
    await live.wait(() => live.events.some(e => e.type === 'error' || e.projection?.operations.some((o: any) => o.type === 'run.terminal')));
    const fresh = await peer(port, 'fresh'); sockets.push(fresh.socket); fresh.watch();
    await fresh.wait(() => fresh.events.some(e => e.type === 'stream.snapshot'));
    const snap = fresh.events.find(e => e.type === 'stream.snapshot');
    expect(snap.recovery?.cold || snap.snapshot?.terminal).toBeTruthy();
  });

  const authGate = createDeferred<void>();
  await withAdapter({
    actorContextService: { authenticateAccessToken: vi.fn(async () => { await authGate.promise; return verifiedActor(); }), revalidateActor: vi.fn().mockResolvedValue(verifiedActor()) },
  }, async ({ port, sockets }) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}`); sockets.push(socket);
    const events: any[] = []; let closedCode: number | null = null;
    socket.on('message', raw => events.push(JSON.parse(raw.toString()))); socket.on('close', code => { closedCode = code; });
    await once(socket, 'open');
    socket.send(JSON.stringify({ type: 'auth', token: 'fixture-token', capabilities: ['parts-stream-v1'] }));
    socket.send(JSON.stringify({ type: 'chat.watch', sessionKey: 'fixture', subscriptionId: 'pipelined' }));
    await nextTick(); authGate.resolve();
    await vi.waitFor(() => {
      if (closedCode !== null) throw new Error(`Socket closed prematurely with ${closedCode}`);
      expect(events.some(e => e.type === 'stream.snapshot' && e.stream?.subscriptionId === 'pipelined')).toBe(true);
    }, { timeout: 5_000 });
    expect(closedCode).toBeNull(); expect(events.some(e => e.type === 'auth_ok')).toBe(true);
  });
}, 15_000);

it('fresh chat.send emits no cold snapshot before first stream frame and preserves preparing UI state', async () => {
  const { JSDOM } = createRequire(new URL('../../../../../frontend/package.json', import.meta.url))('jsdom');
  const dom = new JSDOM('', { url: 'http://localhost' });
  for (const key of ['window', 'document', 'HTMLElement', 'customElements', 'localStorage', 'location', 'navigator']) vi.stubGlobal(key, dom.window[key]);
  const { DirectGatewayClient, handleDirectAdapterEvent, flushDirectStreamUpdates } = await import(new URL('../../../../../frontend/src/app/ui/direct-gateway.ts', import.meta.url).pathname);
  const addMessageGate = createDeferred<void>(), providerGate = createDeferred<void>();
  const llmProvider = baseProvider({ chatStream: async (_m, _t, cb) => { await providerGate.promise; await cb.onContentDelta('fresh answer'); return { ...final, content: 'fresh answer' }; } });
  const requestSpy = vi.fn().mockResolvedValue({ messages: [] });
  const host: any = {
    sessionKey: 'fixture', chatRunId: 'admitted-msg', chatStream: '', chatStreamStartedAt: 100, chatThinkingText: '',
    chatMessageProjection: null, chatRuntimePhase: null, chatMessages: [{ role: 'user', content: 'hello' }],
    chatQueue: [], chatSending: true, settings: { lastActiveSessionKey: '' }, applySettings() {},
    refreshSessionsAfterChat: new Set(), client: { request: requestSpy }, connected: true,
  };
  const gateway = new DirectGatewayClient({ onEvent: (e: any) => handleDirectAdapterEvent(host, e), onStateChange: () => {} });
  try {
    await withAdapter({ llmProvider }, async ({ adapter, port, sockets }) => {
      vi.spyOn(agentRunService, 'findByIdempotencyKey').mockResolvedValue(null);
      vi.spyOn(agentRunService, 'claim').mockResolvedValue({ created: true, run: { id: 'fresh-run', actorId: actor.userId, sessionId: 'fixture', messageId: 'admitted-msg', idempotencyKey: 'fresh-key', state: 'running' } });
      vi.spyOn(agentRunService, 'complete').mockImplementation(async (run, event) => ({
        ...run, state: 'completed',
        result: { event: { ...event, projection: event.projection ? { ...event.projection, operations: [...event.projection.operations, { type: 'run.terminal', outcome: 'completed', durable: { kind: 'mysql', reference: `run_${run.id}_assistant` } }] } : undefined } },
      }));
      vi.spyOn(adapter as any, 'extractCompletedMemory').mockResolvedValue(undefined);
      vi.spyOn(chatDatabaseService, 'addMessage').mockImplementation(async () => { await addMessageGate.promise; return 1; });
      try {
        const live = await peer(port, 'fresh-sub'); sockets.push(live.socket);
        Object.assign(gateway as any, { ws: live.socket, authenticated: true });
        (gateway as any).streamSubscriptions.set('fixture', 'fresh-sub');
        live.socket.on('message', raw => (gateway as any).dispatchEvent(JSON.parse(raw.toString())));
        live.socket.send(JSON.stringify({ type: 'chat.send', sessionKey: 'fixture', message: 'hello', messageId: 'admitted-msg', idempotencyKey: 'fresh-key', subscriptionId: 'fresh-sub' }));
        await live.wait(() => live.events.some(e => e.type === 'run.started'));
        await nextTick();
        expect(live.events.some(e => e.type === 'stream.snapshot' && e.recovery?.cold)).toBe(false);
        expect(host.chatRuntimePhase).toBe('preparing');
        expect(host.chatStream).toBe('');
        expect(host.chatStreamStartedAt).toBe(100);
        expect(host.chatMessages).toHaveLength(1);
        expect(requestSpy).not.toHaveBeenCalled();
        addMessageGate.resolve();
        await live.wait(() => live.events.some(e => e.type === 'stream.snapshot' && e.stream?.runId === 'fresh-run'));
        expect(live.events.some(e => e.type === 'stream.snapshot' && e.recovery?.cold)).toBe(false);
        providerGate.resolve();
        await live.wait(() => live.events.some(e => e.type === 'run.snapshot' && e.run?.state === 'completed'));
      } finally { addMessageGate.resolve(); providerGate.resolve(); }
    });
  } finally { addMessageGate.resolve(); providerGate.resolve(); flushDirectStreamUpdates(host); gateway.disconnect(); dom.window.close(); }
}, 15_000);

it('rejects authorized chat.watch with missing, empty, non-string, or oversized subscriptionId as PROTOCOL_INVALID', async () => {
  await withAdapter({}, async ({ port, sockets }) => {
    const live = await peer(port, 'valid-sub'); sockets.push(live.socket);
    const badPayloads: Array<Record<string, unknown>> = [
      { type: 'chat.watch', sessionKey: 'fixture' },
      { type: 'chat.watch', sessionKey: 'fixture', subscriptionId: '' },
      { type: 'chat.watch', sessionKey: 'fixture', subscriptionId: 123 },
      { type: 'chat.watch', sessionKey: 'fixture', subscriptionId: 'x'.repeat(513) },
    ];
    for (const [index, payload] of badPayloads.entries()) {
      live.socket.send(JSON.stringify(payload));
      await live.wait(() => live.events.filter(e => e.type === 'protocol.error' && e.code === 'PROTOCOL_INVALID').length === index + 1);
    }
    expect(live.events.some(e => e.code === 'STREAM_SUBSCRIPTION_LIMIT')).toBe(false);
  });
}, 15_000);
