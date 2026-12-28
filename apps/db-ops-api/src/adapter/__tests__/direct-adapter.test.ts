import { recordVerifiedCredential } from '../../auth/chat-credential.js';
import { actorContextService, type ActorContext } from '../../auth/actor-context.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ToolRegistry, type LLMProvider, type LLMResponse, type LLMCallOptions, type Message, type ToolSchema } from '@slide/agent-core';
import { PlatformUnavailableError } from '../../lifecycle/platform-unavailable.js';
import { DirectAdapter } from '../direct-adapter.js';
import type { ChatEvent } from '../types.js';
import { WebSocket } from 'ws';
import { executeToolWithPolicy } from '../../tools/policy.js';
import type { AnyAgentTool } from '../../tools/types.js';
import { chatDatabaseService } from '../../chat-database-service.js';
import { createActorBoundToolRegistry, createCronToolRegistry, loadPlatformTools } from '../get-agent-engine.js';
import { canonicalStore } from '../canonical-store.js';
import { agentRunService } from '../agent-run-service.js';
import { instanceDatabaseService } from '../../instance-database-service.js';
import { platformLogs } from '../../platform/structured-log-evidence-adapter.js';
import { createDeferred, createMockLlmProvider, createTempDirTracker, createTestActor } from '../../../tests/helpers/index.js';

const dirs = createTempDirTracker('direct-adapter-test-');
const adaptersToCleanup: DirectAdapter[] = [];

beforeEach(() => {
  vi.spyOn(actorContextService, 'revalidateActor').mockImplementation(async a => a);
  vi.spyOn(canonicalStore, 'getPage').mockResolvedValue({ messages: [], nextBefore: null });
  vi.spyOn(canonicalStore, 'appendToolFacts').mockResolvedValue(undefined);
  vi.spyOn(canonicalStore, 'saveCheckpoint').mockResolvedValue(undefined);
});
afterEach(async () => {
  vi.useRealTimers();
  for (const a of adaptersToCleanup.splice(0)) await a.dispose();
  dirs.cleanup();
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs();
});

const mkProvider = (overrides: Parameters<typeof createMockLlmProvider>[0] = {}) => createMockLlmProvider(overrides);
const thinkingProvider = () => mkProvider({
  chatStream: async (_m, _t, cb) => {
    await cb.onThinkingDelta?.('first reason'); await cb.onThinkingDelta?.(' second reason'); await cb.onContentDelta('final answer');
    return { content: 'final answer', finishReason: 'stop', toolCalls: [], usage: { prompt_tokens: 1, completion_tokens: 1 }, shouldExecuteTools: false, hasToolCalls: false };
  },
});
const toolCallProvider = (toolName: string, args: Record<string, unknown>, doneText: string) => {
  let calls = 0;
  const chat = async (): Promise<LLMResponse> => calls++ === 0
    ? { content: null, finishReason: 'tool_calls', toolCalls: [{ id: 'call-1', name: toolName, arguments: args }], usage: {}, shouldExecuteTools: true, hasToolCalls: true }
    : { content: doneText, finishReason: 'stop', toolCalls: [], usage: {}, shouldExecuteTools: false, hasToolCalls: false };
  return mkProvider({ chat, chatStream: chat });
};
const failingProvider = () => {
  const err: LLMResponse = { content: null, finishReason: 'error', toolCalls: [], usage: {}, shouldExecuteTools: false, hasToolCalls: false, errorKind: 'provider_error', error: 'Provider failed' };
  return mkProvider({ chat: async () => err, chatStream: async () => err });
};
const isolatedAdapter = (opts: ConstructorParameters<typeof DirectAdapter>[0]) => {
  const adapter = new DirectAdapter({ workspace: dirs.make(), ...opts });
  adaptersToCleanup.push(adapter);
  return adapter;
};
function createMockAdapter(tools?: ToolRegistry): DirectAdapter {
  const reg = tools || new ToolRegistry();
  if (!reg.has('test_tool')) {
    reg.register({
      name: 'test_tool', description: 'A test tool', parameters: { type: 'object', properties: { input: { type: 'string', description: 'Input parameter' } }, required: ['input'] },
      readOnly: true, concurrencySafe: true, exclusive: false, execute: async p => `Executed with: ${p.input}`,
    });
  }
  return isolatedAdapter({ tools: reg, llmProvider: mkProvider() });
}
const verifiedViewer = (userId: number, username: string, requestId: string): ActorContext => Object.freeze(createTestActor({
  userId, username, roles: Object.freeze(['viewer']), permissions: Object.freeze(['chat:view']), sessionVersion: 1, instanceScopes: Object.freeze({}), requestId,
}));
const authSvcFor = (a: ActorContext) => ({
  authenticateAccessToken: vi.fn().mockResolvedValue(recordVerifiedCredential(a, 'unit-token', Math.floor(Date.now() / 1000) + 3600)),
  revalidateActor: vi.fn().mockResolvedValue(a),
});

async function runWsExchange(port: number, authTok: string, sendPayload: Record<string, unknown>, stopOn: (m: Record<string, unknown>) => boolean, onStop?: () => void) {
  return new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
    const received: Array<Record<string, unknown>> = [], ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const timer = setTimeout(() => { ws.close(); reject(new Error('WebSocket test timed out')); }, 5_000);
    ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token: authTok })));
    ws.on('message', raw => {
      const m = JSON.parse(raw.toString()) as Record<string, unknown>; received.push(m);
      if (m.type === 'auth_ok') ws.send(JSON.stringify(sendPayload));
      if (stopOn(m)) { onStop?.(); clearTimeout(timer); ws.close(); resolve(received); }
    });
    ws.on('error', err => { clearTimeout(timer); reject(err); });
  });
}

describe('DirectAdapter', () => {
  it('carries ordered projection, serializes same-session chat runs, and instantiates cleanly', async () => {
    const adapter = createMockAdapter(), events: ChatEvent[] = [];
    expect(adapter.listTools()).toHaveLength(1);
    expect(isolatedAdapter({ tools: new ToolRegistry(), llmProvider: mkProvider() }).listTools()).toHaveLength(0);
    await adapter.chat('projection-session', 'hello', e => { events.push(e); });
    expect((events.find(e => e.type === 'text_delta') as any).projection?.operations).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'part.start' })]));
    const complete = events.find(e => e.type === 'complete') as any;
    expect(complete.messageParts?.parts).toEqual(expect.arrayContaining([expect.objectContaining({ generation: 'ended' })]));
    expect(complete.messageParts?.parts.every((p: any) => p.status !== 'completed' || p.durable)).toBe(true);

    const a2 = createMockAdapter(), order: string[] = [], gate = createDeferred<void>(); let call = 0;
    (a2 as any).runChat = async (_s: string, msg: string) => { call++; order.push(`start:${msg}`); if (call === 1) await gate.promise; order.push(`end:${msg}`); return { finalContent: msg, usage: {}, stopReason: 'completed' }; };
    const first = a2.chat('same-session', 'first', () => {}); await Promise.resolve();
    const second = a2.chat('same-session', 'second', () => {}); await Promise.resolve();
    expect(order).toEqual(['start:first']); gate.resolve(); await Promise.all([first, second]);
    expect(order).toEqual(['start:first', 'end:first', 'start:second', 'end:second']);
  });

  describe('WS ingress regressions', () => {
    const clients: WebSocket[] = [];
    afterEach(() => { for (const c of clients.splice(0)) c.terminate(); });

    async function connect(authenticateAccessToken = vi.fn().mockResolvedValue(recordVerifiedCredential(createTestActor({ userId: 1, username: 'fixture', permissions: ['chat:view'], roles: [], sessionVersion: 1, instanceScopes: {}, requestId: 'fixture' }), 'fixture-token', Math.floor(Date.now() / 1000) + 3600))) {
      vi.stubEnv('AGENT_WS_PORT', '0'); vi.stubEnv('AGENT_WS_AUTH_TIMEOUT_MS', '1000'); vi.stubEnv('JWT_SECRET_KEY', 'test-secret-for-ws-ingress');
      const adapter = isolatedAdapter({ tools: new ToolRegistry(), llmProvider: mkProvider(), actorContextService: { authenticateAccessToken, revalidateActor: vi.fn().mockImplementation(async a => a) } });
      expect(adapter.isWebSocketListening()).toBe(false);
      await adapter.start();
      const server = (adapter as any).wsServer;
      if (!server.address()) await new Promise<void>(r => server.once('listening', r));
      expect(adapter.isWebSocketListening()).toBe(true);
      const client = new WebSocket(`ws://127.0.0.1:${server.address().port}`); clients.push(client);
      await new Promise<void>((res, rej) => { client.once('open', res); client.once('error', rej); });
      const socket = [...server.clients][0] as WebSocket;
      const handle = (val: unknown) => Promise.resolve(socket.listeners('message')[0].call(socket, Buffer.from(JSON.stringify(val))));
      return { adapter, client, socket, handle, authenticateAccessToken };
    }

    it('MAX-684 resource revocation clears investigation views without expiring login', async () => {
      const { adapter, socket, handle } = await connect();
      await handle({ type: 'auth', token: 'test-token' });
      const watches = (adapter as any).investigationWatches; let peer: any;
      vi.spyOn(watches, 'watch').mockImplementation(async v => { peer = v; });
      const unwatch = vi.spyOn(watches, 'unwatch'), send = vi.spyOn(socket, 'send'), close = vi.spyOn(socket, 'close');
      await handle({ type: 'investigation.watch', id: '11111111-1111-4111-8111-111111111111' });
      expect(peer).toBeDefined(); peer.close('authority_revoked'); expect(unwatch).toHaveBeenCalledWith(peer);
      await vi.waitFor(() => expect(send).toHaveBeenCalledWith(JSON.stringify({ type: 'investigation.error', code: 'INVESTIGATION_NOT_FOUND' }), expect.any(Function)));
      expect(close).not.toHaveBeenCalled(); expect((socket as any)._authState).toBe('authenticated');
      send.mockClear(); await handle({ type: 'unknown' }); await vi.waitFor(() => expect(send).toHaveBeenCalled());
      peer.close('observation_unavailable'); expect(close).toHaveBeenCalledWith(1011, 'Investigation observation unavailable');
    });

    it.each([null, [], 'text', 1, true, {}, { type: 42 }])('rejects invalid message envelopes: %j', async val => {
      const { socket, handle, authenticateAccessToken } = await connect(), send = vi.spyOn(socket, 'send');
      await expect(handle(val)).resolves.toBeUndefined();
      expect(send).toHaveBeenCalledWith(JSON.stringify({ type: 'error', error: 'Invalid message envelope' }), expect.any(Function));
      expect(authenticateAccessToken).not.toHaveBeenCalled();
      await handle({ type: 'auth', token: 'test-token' });
      expect(send).toHaveBeenCalledWith(JSON.stringify({ type: 'auth_ok', capabilities: ['parts-stream-v1'] }), expect.any(Function));
    });

    it('contains handler failures to one connection and correlates protocol errors with endpoints', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {}), logSpy = vi.spyOn(console, 'log').mockImplementation(() => {}), record = vi.spyOn(platformLogs, 'record');
      const { socket, handle } = await connect();
      await handle({ type: 'auth', token: 'test-token' });
      vi.spyOn(socket, 'send').mockImplementationOnce(() => { throw new Error('private-token-in-error'); });
      const terminate = vi.spyOn(socket, 'terminate');
      await expect(handle({ type: 'unknown' })).resolves.toBeUndefined();
      expect(terminate).toHaveBeenCalled();
      expect(record).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'stream.delivery_failed', errorCode: 'WS_WRITE_FAILED' }));
      expect(JSON.stringify(errSpy.mock.calls)).not.toContain('private-token-in-error');

      const { adapter, client } = await connect();
      const opened = record.mock.calls.filter(([e]) => e.eventType === 'connection.opened').at(-1)![0];
      const healthy = new WebSocket(`ws://127.0.0.1:${(adapter as any).wsServer.address().port}`); clients.push(healthy);
      await new Promise<void>((res, rej) => { healthy.once('open', res); healthy.once('error', rej); });
      healthy.send(JSON.stringify({ type: 'auth', token: 'healthy-token' }));
      await expect(new Promise<Record<string, unknown>>((res, rej) => {
        const t = setTimeout(() => rej(new Error('timeout')), 2_000);
        healthy.once('message', raw => { clearTimeout(t); res(JSON.parse(raw.toString())); });
      })).resolves.toEqual({ type: 'auth_ok', capabilities: ['parts-stream-v1'] });
      const closed = new Promise<number>(r => client.once('close', r));
      (client as any)._socket.write(Buffer.from([0x16, 0x03, 0x01, 0x00, 0x00]));
      expect(await closed).toBe(1002); expect(healthy.readyState).toBe(WebSocket.OPEN);
      expect(record).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'connection.error', correlationId: opened.correlationId, errorCode: 'WS_ERR_UNEXPECTED_RSV_2_3' }));
      const connected = JSON.parse(logSpy.mock.calls.filter(([l]) => l === '[DirectAdapter] WS client connected').map(([, p]) => String(p)).find(p => p.includes(opened.correlationId!))!);
      expect(connected).toMatchObject({ connectionId: opened.correlationId, remotePort: expect.any(Number), localPort: expect.any(Number) });
      expect(errSpy).toHaveBeenCalledWith('[DirectAdapter] WS error:', expect.stringContaining(opened.correlationId!));
    });

    it.each(['failed', 'closed'])('deduplicates delayed writes through real WS ingress (%s, #303)', async outcome => {
      const { socket, client, handle } = await connect();
      await handle({ type: 'auth', token: 'test-token' });
      const record = vi.spyOn(platformLogs, 'record'), callbacks: Array<(error?: Error) => void> = [];
      vi.spyOn(socket, 'send').mockImplementation((_d, cb: any) => { callbacks.push(cb); });
      const terminate = vi.spyOn(socket, 'terminate');
      for (let i = 0; i < 3; i++) client.send(JSON.stringify({ type: 'unknown' }));
      await vi.waitFor(() => expect(callbacks).toHaveLength(3));
      if (outcome === 'closed') { const closed = new Promise<void>(r => socket.once('close', () => r())); client.close(1000); await closed; }
      callbacks.forEach(cb => cb(new Error('private-disconnect-detail')));
      const failures = record.mock.calls.filter(([e]) => e.eventType === 'stream.delivery_failed');
      expect(failures).toHaveLength(outcome === 'failed' ? 1 : 0);
      expect(terminate).toHaveBeenCalledTimes(outcome === 'failed' ? 1 : 0);
      if (outcome === 'failed') expect(failures[0][0]).toMatchObject({ errorCode: 'WS_WRITE_FAILED' });
      expect(JSON.stringify(failures)).not.toContain('private-disconnect-detail');
    });

    it.each(['unauthenticated', 'authenticating'])('expires %s connections and ignores late auth results', async state => {
      const d = createDeferred<any>();
      const { socket, handle } = await connect(vi.fn(() => d.promise));
      const send = vi.spyOn(socket, 'send'), close = vi.spyOn(socket, 'close');
      const pending = state === 'authenticating' ? handle({ type: 'auth', token: 'test-token' }) : undefined;
      await vi.waitFor(() => expect(close).toHaveBeenCalledWith(4001, 'Authentication timeout'), { timeout: 2000 });
      if (pending) { d.resolve({ userId: 1 }); await pending; }
      expect(send).not.toHaveBeenCalledWith(JSON.stringify({ type: 'auth_ok' }));
    });

    it('keeps authenticated connections open after auth deadline', async () => {
      const { socket, handle } = await connect();
      await handle({ type: 'auth', token: 'test-token' });
      await new Promise(r => setTimeout(r, 1100));
      expect(socket.readyState).toBe(WebSocket.OPEN);
    });
  });

  describe('start()', () => {
    it('starts idempotently, records bounded WS lifecycle evidence, and closes with 1012 on dispose', async () => {
      const record = vi.spyOn(platformLogs, 'record'), warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.stubEnv('AGENT_WS_PORT', '28992');
      const adapter = createMockAdapter();
      await adapter.start(); await expect(adapter.start()).resolves.toBeUndefined();
      const ws = new WebSocket('ws://127.0.0.1:28992');
      await new Promise<void>(r => ws.once('open', r));
      ws.close(1000, 'private-client-message');
      await new Promise<void>(r => ws.once('close', () => r()));
      await vi.waitFor(() => expect(record).toHaveBeenCalledWith(expect.objectContaining({ component: 'ws', eventType: 'connection.closed' })));
      expect(record).toHaveBeenCalledWith(expect.objectContaining({ component: 'ws', eventType: 'connection.opened' }));
      expect(JSON.stringify(record.mock.calls)).not.toContain('private-client-message');

      const ws2 = new WebSocket('ws://127.0.0.1:28992');
      await new Promise<void>((res, rej) => { ws2.once('open', res); ws2.once('error', rej); });
      const closed = new Promise<{ code: number; reason: string }>(r => ws2.once('close', (code, reason) => r({ code, reason: reason.toString() })));
      await adapter.dispose();
      await expect(closed).resolves.toEqual({ code: 1012, reason: 'Service restart' });
      await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('[DirectAdapter] WebSocket closed', expect.stringContaining('"code":1012')));
    }, 10_000);

    it.each([[new Error('Session revoked'), 4001, 'Unauthorized'], [new PlatformUnavailableError(), 1013, 'Service unavailable']])(
      'closes WS authentication failures with right retry semantics (%s)',
      async (failure, code, reason) => {
        vi.stubEnv('AGENT_WS_PORT', '28995'); vi.stubEnv('JWT_SECRET_KEY', 'test-websocket-secret-that-is-long-enough');
        const auth = vi.fn().mockRejectedValue(failure);
        const adapter = isolatedAdapter({ tools: new ToolRegistry(), llmProvider: mkProvider(), actorContextService: { authenticateAccessToken: auth, revalidateActor: vi.fn() } });
        await adapter.start();
        const close = await new Promise<{ code: number; reason: string }>((res, rej) => {
          const ws = new WebSocket('ws://127.0.0.1:28995'), t = setTimeout(() => rej(new Error('timeout')), 5_000);
          ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token: 'revoked-token' })));
          ws.on('close', (c, r) => { clearTimeout(t); res({ code: c, reason: r.toString() }); });
          ws.on('error', e => { clearTimeout(t); rej(e); });
        });
        expect(auth).toHaveBeenCalledWith('revoked-token', 'test-websocket-secret-that-is-long-enough', expect.any(String));
        expect(close).toEqual({ code, reason });
      },
      10_000,
    );

    it('denies sensitive catalog tools and persists provider failures over authenticated WS', async () => {
      vi.stubEnv('AGENT_WS_PORT', '28993'); vi.stubEnv('JWT_SECRET_KEY', 'test-websocket-secret-that-is-long-enough');
      const viewer = verifiedViewer(73, 'ws-catalog-viewer', 'ws-catalog-policy-test');
      vi.spyOn(chatDatabaseService, 'getSessionMetadata').mockResolvedValue(null);
      vi.spyOn(chatDatabaseService, 'authorizeSession').mockResolvedValue({} as any);
      vi.spyOn(chatDatabaseService, 'createSession').mockResolvedValue({ session_id: 'ws-catalog-policy-session' } as any);
      vi.spyOn(chatDatabaseService, 'addMessage').mockResolvedValue(1);
      const decrypted = vi.spyOn(instanceDatabaseService, 'getInstanceWithDecryptedPassword');
      const platformTools = await loadPlatformTools(), actorTools = createActorBoundToolRegistry(viewer);
      expect(actorTools.get('get_instance_connection')).toBeUndefined();
      const a1 = isolatedAdapter({ tools: platformTools, toolsForActor: () => actorTools, llmProvider: toolCallProvider('get_instance_connection', { instance_id: 999_999 }, 'Catalog policy was evaluated.'), actorContextService: authSvcFor(viewer) });
      await a1.start();
      const isTerminal = (m: Record<string, unknown>) =>
        (m.type === 'stream.delta' && Array.isArray((m.projection as any)?.operations) && (m.projection as any).operations.some((o: any) => o.type === 'run.terminal'))
        || (m.type === 'stream.snapshot' && Boolean((m.snapshot as any)?.terminal));
      const events1 = await runWsExchange(28993, 'viewer-token', { type: 'chat.send', message: 'show the connection' }, isTerminal);
      const ops1 = events1.flatMap(e => (e.projection as any)?.operations ?? []);
      expect(events1).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'auth_ok', capabilities: ['parts-stream-v1'] })]));
      expect(ops1).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: 'tool.state', event: expect.objectContaining({ name: 'get_instance_connection', phase: 'running' }) }),
        expect.objectContaining({ type: 'tool.state', event: expect.objectContaining({ name: 'get_instance_connection', phase: 'settled', outcome: 'error' }) }),
        expect.objectContaining({ type: 'run.terminal', outcome: 'completed' }),
      ]));
      expect(decrypted).not.toHaveBeenCalled();

      vi.stubEnv('AGENT_WS_PORT', '28994');
      const failActor = verifiedViewer(74, 'ws-failure-user', 'ws-provider-failure-test');
      vi.spyOn(agentRunService, 'findByIdempotencyKey').mockResolvedValue(null);
      vi.spyOn(agentRunService, 'claim').mockResolvedValue({ created: true, run: { id: 'provider-failure-run', actorId: failActor.userId, sessionId: 'ws-catalog-policy-session', messageId: 'failure-message', idempotencyKey: 'failure-key', state: 'running' } });
      const finish = vi.spyOn(agentRunService, 'finish').mockResolvedValue(true);
      const a2 = isolatedAdapter({ tools: new ToolRegistry(), llmProvider: failingProvider(), actorContextService: authSvcFor(failActor) });
      await a2.start();
      const events2 = await runWsExchange(28994, 'failure-token', { type: 'chat.send', message: 'trigger provider failure', messageId: 'failure-message', idempotencyKey: 'failure-key' }, isTerminal);
      const ops2 = events2.flatMap(e => (e.projection as any)?.operations ?? []);
      expect(ops2).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'run.terminal', outcome: 'failed' })]));
      expect(ops2.some((o: any) => o.type === 'run.terminal' && o.outcome === 'completed')).toBe(false);
      expect(finish).toHaveBeenCalledWith('provider-failure-run', 'failed', expect.objectContaining({ stopReason: 'error', resolution: expect.objectContaining({ reasonCode: 'PROVIDER_ERROR' }) }));
    }, 10_000);

    it.each(['error', 'timed_out', 'completed'])('discards provisional output before delivering WS terminal %s', async stopReason => {
      vi.stubEnv('AGENT_WS_PORT', '28994'); vi.stubEnv('JWT_SECRET_KEY', 'test-websocket-secret-that-is-long-enough');
      const failActor = verifiedViewer(74, 'ws-failure-user', 'ws-provider-failure-test');
      vi.spyOn(chatDatabaseService, 'getSessionMetadata').mockResolvedValue(null);
      vi.spyOn(chatDatabaseService, 'authorizeSession').mockResolvedValue({} as any);
      vi.spyOn(chatDatabaseService, 'createSession').mockResolvedValue({ session_id: 'ws-provider-failure-session' } as any);
      const addMessage = vi.spyOn(chatDatabaseService, 'addMessage').mockResolvedValue(1);
      vi.spyOn(agentRunService, 'findByIdempotencyKey').mockResolvedValue(null);
      vi.spyOn(agentRunService, 'claim').mockResolvedValue({ created: true, run: { id: 'provider-failure-run', actorId: failActor.userId, sessionId: 'ws-provider-failure-session', messageId: 'failure-message', idempotencyKey: 'failure-key', state: 'running' } });
      let terminalPersisted = false, persistedAtDelivery = false;
      const finishStarted = createDeferred<void>(), finishAllowed = createDeferred<void>();
      const finish = vi.spyOn(agentRunService, 'finish').mockImplementation(async () => { finishStarted.resolve(); await finishAllowed.promise; terminalPersisted = true; return true; });
      const complete = vi.spyOn(agentRunService, 'complete').mockImplementation(async (run, event) => ({
        ...run, state: 'completed',
        result: {
          event: {
            ...event, messageSequence: 1,
            ...(event.projection ? {
              projection: {
                ...event.projection,
                operations: [...event.projection.operations, { type: 'run.terminal' as const, outcome: 'completed' as const, durable: { kind: 'mysql' as const, reference: `run_${run.id}_assistant` } }],
              },
            } : {}),
          },
        },
      }));
      const provider = mkProvider({
        chatStream: async (_m, _t, cb, opts) => {
          await cb.onContentDelta('partial answer');
          if (stopReason === 'timed_out') await new Promise<void>(r => opts?.signal?.addEventListener('abort', () => r(), { once: true }));
          if (stopReason !== 'completed') throw new Error('provider interrupted');
          return { content: 'final answer', finishReason: 'stop', toolCalls: [], usage: {}, shouldExecuteTools: false, hasToolCalls: false };
        },
      });
      const adapter = isolatedAdapter({ tools: new ToolRegistry(), llmProvider: provider, actorContextService: authSvcFor(failActor) });
      const send = vi.spyOn((adapter as any).socketWriter, 'send');
      if (stopReason === 'timed_out') (adapter as any).policies.chat = { ...(adapter as any).policies.chat, runTimeoutMs: 100 };
      const isTerminal = (m: Record<string, unknown>) =>
        (m.type === 'stream.delta' && Array.isArray((m.projection as any)?.operations) && (m.projection as any).operations.some((o: any) => o.type === 'run.terminal'))
        || (m.type === 'stream.snapshot' && Boolean((m.snapshot as any)?.terminal));
      try {
        await adapter.start();
        const eventsPromise = runWsExchange(28994, 'failure-token', { type: 'chat.send', message: 'trigger', messageId: 'failure-message', idempotencyKey: 'failure-key' }, isTerminal, () => { persistedAtDelivery = terminalPersisted; });
        if (stopReason !== 'completed') {
          await Promise.race([finishStarted.promise, eventsPromise]);
          expect(finish).toHaveBeenCalledTimes(1);
          expect(send.mock.calls.some(c => isTerminal(JSON.parse(String(c[1]))))).toBe(false);
          finishAllowed.resolve();
        }
        const events = await eventsPromise;
        if (stopReason === 'completed') {
          expect(addMessage).toHaveBeenCalledTimes(1); expect(complete).toHaveBeenCalledWith(expect.objectContaining({ id: 'provider-failure-run' }), expect.objectContaining({ type: 'complete', finalContent: 'final answer' })); expect(finish).not.toHaveBeenCalled();
        } else {
          expect(persistedAtDelivery).toBe(true); expect(complete).not.toHaveBeenCalled(); expect(addMessage).toHaveBeenCalledTimes(1);
          expect(JSON.stringify(addMessage.mock.calls)).not.toContain('partial answer');
          expect(finish).toHaveBeenCalledWith('provider-failure-run', stopReason === 'error' ? 'failed' : stopReason, expect.objectContaining({ stopReason, resolution: expect.objectContaining({ reasonCode: stopReason === 'timed_out' ? 'RUN_DEADLINE' : 'PROVIDER_ERROR' }) }));
        }
        const terminalOp = ((events.at(-1)?.projection as any)?.operations ?? []).find((o: any) => o.type === 'run.terminal');
        expect(terminalOp).toMatchObject({ type: 'run.terminal', outcome: stopReason === 'error' ? 'failed' : stopReason });
      } finally { finishAllowed.resolve(); }
    }, 10_000);
  });

  describe('chat()', () => {
    it('awaits async consumers, handles consumer/terminal rejections, cancellation, and keeps thinking separate', async () => {
      const a1 = isolatedAdapter({ tools: new ToolRegistry(), llmProvider: thinkingProvider() }), ev1: ChatEvent[] = [];
      await a1.chat('async-consumer', 'Hello', async e => { await new Promise<void>(r => setTimeout(r, 2)); ev1.push(e); });
      expect(ev1.map(e => e.sequence)).toEqual(ev1.map((_, i) => i + 1));
      expect(ev1.every(e => e.attempt === 1)).toBe(true);
      expect(ev1.filter(e => e.type !== 'message_parts').map(e => e.type)).toEqual(['thinking_delta', 'thinking_delta', 'thinking_end', 'text_delta', 'complete']);
      expect(ev1.find(e => e.type === 'text_delta')).toMatchObject({ delta: 'final answer' });
      expect(ev1.filter(e => e.type === 'thinking_delta').map(({ type, delta }) => ({ type, delta }))).toEqual([{ type: 'thinking_delta', delta: 'first reason' }, { type: 'thinking_delta', delta: ' second reason' }]);

      const a2 = isolatedAdapter({ tools: new ToolRegistry(), llmProvider: mkProvider() }), ev2: ChatEvent[] = [];
      const r2 = await a2.chat('reject-consumer', 'Hello', async e => { ev2.push(e); if (e.type === 'text_delta') throw new Error('writer rejected'); });
      expect(r2.stopReason).toBe('error'); expect(r2.resolution?.reasonCode).toBe('STREAM_CONSUMER_FAILED');
      expect(ev2.filter(e => e.type === 'error')).toHaveLength(1); expect(ev2.some(e => e.type === 'complete')).toBe(false);

      let terminals = 0;
      await expect(a2.chat('reject-terminal', 'Hello', async e => { if (e.type === 'complete') { terminals++; throw new Error('terminal rejected'); } })).rejects.toThrow('terminal rejected');
      expect(terminals).toBe(1);

      const ctrl = new AbortController(), ev3: ChatEvent[] = []; let persisted = false;
      const a3 = isolatedAdapter({ tools: new ToolRegistry(), llmProvider: mkProvider({ chatStream: async (_m, _t, cb) => { await cb.onContentDelta('partial answer'); ctrl.abort(); throw new Error('aborted'); } }) });
      const r3 = await a3.chat('partial-cancel', 'hello', async e => { ev3.push(e); if (e.type === 'cancelled') { await new Promise(r => setTimeout(r, 10)); persisted = true; } }, undefined, ctrl.signal);
      expect(r3).toMatchObject({ finalContent: '', stopReason: 'cancelled' });
      expect(ev3.at(-1)).toMatchObject({ type: 'cancelled', finalContent: '', stopReason: 'cancelled' }); expect(persisted).toBe(true);
    });

    it('emits usage/complete, passes user message once, and enforces actor tool policies', async () => {
      const a1 = createMockAdapter(), ev1: ChatEvent[] = [];
      const r1 = await a1.chat('test-session-chat', 'Hello', e => ev1.push(e));
      expect(ev1.length).toBeGreaterThanOrEqual(1); expect(ev1.at(-1)?.type).toBe('complete');
      expect(r1.finalContent).toBeTruthy(); expect(r1.usage!.prompt_tokens).toBeGreaterThan(0);

      let seenMessages: Message[] = [];
      const a2 = isolatedAdapter({ tools: new ToolRegistry(), llmProvider: mkProvider({ chatStream: async (m, _t, cb) => { seenMessages = m; await cb.onContentDelta('single'); return { content: 'single', finishReason: 'stop', toolCalls: [], usage: { prompt_tokens: 1, completion_tokens: 1 }, shouldExecuteTools: false, hasToolCalls: false }; } }) });
      const question = `single-context-${Date.now()}-${Math.random()}`;
      await a2.chat(`test-session-${question}`, question, () => {});
      expect(seenMessages.filter(m => m.role === 'user' && m.source !== 'runtime')).toHaveLength(1);
      expect(seenMessages.filter(m => m.source === 'runtime' && String(m.content).startsWith('Current Time:'))).toHaveLength(1);

      vi.spyOn(chatDatabaseService, 'getSessionMetadata').mockResolvedValue(null);
      vi.spyOn(chatDatabaseService, 'authorizeSession').mockResolvedValue({} as any);
      vi.spyOn(chatDatabaseService, 'addMessage').mockResolvedValue(1);
      const handler = vi.fn().mockResolvedValue({ success: true, data: 'must not execute' });
      const dangerousTool: AnyAgentTool = { name: 'dangerous_tool', description: 'owner-only', parameters: { type: 'object', properties: {} }, ownerOnly: true, requiresApproval: true, handler };
      const viewer = verifiedViewer(71, 'viewer', 'adapter-policy-test');
      const a3 = isolatedAdapter({
        tools: new ToolRegistry(), llmProvider: toolCallProvider('dangerous_tool', {}, 'done'),
        toolsForActor: a => { const reg = new ToolRegistry(); reg.register({ name: dangerousTool.name, description: dangerousTool.description, parameters: dangerousTool.parameters as ToolSchema['parameters'], readOnly: false, concurrencySafe: false, exclusive: false, execute: async p => { const { decision, result } = await executeToolWithPolicy(a, dangerousTool, p); return { ...result, policyDecision: decision }; } }); return reg; },
      });
      const ev3: ChatEvent[] = [];
      await a3.chat('adapter-policy-session', 'run', e => ev3.push(e), recordVerifiedCredential(viewer, 'unit-token', Math.floor(Date.now() / 1000) + 3600));
      expect(handler).not.toHaveBeenCalled(); expect(ev3.some(e => e.type === 'tool_error')).toBe(true);

      const platformTools = await loadPlatformTools(); expect(platformTools.has('get_instance_connection')).toBe(true);
      const actorTools = createActorBoundToolRegistry(viewer); expect(actorTools.get('get_instance_connection')).toBeUndefined();
      const a4 = isolatedAdapter({ tools: platformTools, toolsForActor: () => actorTools, llmProvider: toolCallProvider('get_instance_connection', { instance_id: 999_999 }, 'done') });
      const ev4: ChatEvent[] = [];
      await a4.chat('catalog-policy-session', 'show', e => ev4.push(e), recordVerifiedCredential(viewer, 'unit-token', Math.floor(Date.now() / 1000) + 3600));
      expect(ev4.find(e => e.type === 'tool_error')).toMatchObject({ toolName: 'get_instance_connection', error: expect.any(String) });
    });
  });

  describe('invoke(), registries, capabilities, and checkpoint/session lifecycle', () => {
    it('isolates scene providers, handles invoke options/errors/empty-tools, and verifies listTools/capabilities', async () => {
      const sql = mkProvider({ defaultModel: 'sql-model' }), fault = mkProvider({ defaultModel: 'fault-model' }), chat = mkProvider({ defaultModel: 'chat-model' });
      const sqlCall = vi.spyOn(sql, 'chat'), faultCall = vi.spyOn(fault, 'chat'), chatCall = vi.spyOn(chat, 'chatStream');
      const resolve = vi.fn(async (p?: string) => p === 'sql_analysis' ? sql : p === 'fault_diagnosis' ? fault : chat);
      const a1 = isolatedAdapter({ tools: new ToolRegistry(), llmProvider: failingProvider(), providerForPurpose: resolve });
      const results = await Promise.all([a1.invoke('scene-sql', 'SQL', undefined, { purpose: 'sql_analysis' }), a1.invoke('scene-fault', 'Fault', undefined, { purpose: 'fault_diagnosis' }), a1.chat('scene-chat', 'Hello', () => {})]);
      expect(results.every(r => r.stopReason === 'completed')).toBe(true);
      expect([sqlCall.mock.calls[0][2]?.model, faultCall.mock.calls[0][2]?.model, chatCall.mock.calls[0][3]?.model]).toEqual(['sql-model', 'fault-model', 'chat-model']);
      await a1.chat('scene-chat', 'Again', () => {});
      expect(resolve.mock.calls.filter(([p]) => p === 'chat')).toHaveLength(2);

      const mock = createMockAdapter();
      expect((await mock.invoke('s-1', 'Analyze')).content).toBeTruthy();
      expect((await mock.invoke('s-2', 'Analyze', 'Custom prompt')).content).toBeTruthy();
      expect(await isolatedAdapter({ tools: new ToolRegistry(), llmProvider: failingProvider() }).invoke('s-fail', 'Analyze')).toMatchObject({ stopReason: 'error', error: 'Provider failed' });

      let seenTools: ToolSchema[] = [];
      await isolatedAdapter({ tools: new ToolRegistry(), llmProvider: mkProvider({ chat: async (m, t, o) => { seenTools = t; return mkProvider().chat(m, t, o); } }) }).invoke('s-no-tools', 'Analyze');
      expect(seenTools).toEqual([]);

      const tools = mock.listTools();
      expect(tools.map(t => t.name)).toContain('test_tool');
      for (const t of tools) { expect(t.name).toBeDefined(); expect(t.description).toBeDefined(); expect(t.parameters.type).toBe('object'); expect(t.parameters.properties).toBeDefined(); }
      expect(mock.capabilities()).toMatchObject({ streaming: true, toolCalling: true, maxContextTokens: 200_000, supportsCustomSystemPrompt: true, features: { files: { state: 'unsupported' }, sessions: { state: 'supported' } } });
    });

    it.each(['cancel', 'deadline'])('aborts non-cooperative background provider on %s', async mode => {
      vi.useFakeTimers(); vi.stubEnv('AGENT_RUN_TIMEOUT_MS', '5000');
      let observed: AbortSignal | undefined; const ready = createDeferred<void>();
      const pendingCall = (_m: Message[], _t: ToolSchema[], opts?: LLMCallOptions): Promise<LLMResponse> => { observed = opts?.signal; ready.resolve(); return new Promise(() => {}); };
      const adapter = new DirectAdapter({ workspace: dirs.make(), tools: new ToolRegistry(), llmProvider: { getDefaultModel: () => 'test', chat: pendingCall, chatStream: (m, t, _c, o) => pendingCall(m, t, o) } });
      const ctrl = new AbortController();
      try {
        const pending = adapter.invoke(`lifecycle-${mode}`, 'Analyze', undefined, { signal: ctrl.signal });
        await ready.promise;
        if (mode === 'cancel') ctrl.abort(new Error('operator cancelled')); else await vi.advanceTimersByTimeAsync(5001);
        expect(await pending).toMatchObject({ stopReason: mode === 'cancel' ? 'cancelled' : 'timed_out', error: mode === 'cancel' ? 'operator cancelled' : 'ANALYSIS_TIMED_OUT' });
        expect(observed?.aborted).toBe(true); expect(vi.getTimerCount()).toBe(0);
      } finally { vi.useRealTimers(); }
    });

    it('keeps raw platform registry non-executable and limits Cron to read tools + completion', async () => {
      const reg = await loadPlatformTools();
      expect(await reg.execute('list_database_instances', {})).toContain('ACTOR_CONTEXT_REQUIRED');
      expect(reg.toolNames).not.toContain('slide_complete_analysis'); expect(reg.toolNames).not.toContain('spawn_subagent'); expect(reg.toolNames).toContain('slide_add_network_device');

      const cronActor = createTestActor({ userId: 7, username: 'cron-owner', roles: ['operator'], permissions: ['instance:view', 'metric:view', 'alert:view'], instanceScopes: { 1: 'read-only' }, requestId: 'cron-fixture' });
      const cronReg = await createCronToolRegistry({ actor: cronActor, refreshActor: async () => cronActor });
      expect(cronReg.toolNames).toEqual(expect.arrayContaining(['slide_complete_cron', 'list_database_instances']));
      for (const blocked of ['slide_add_database', 'slide_add_network_device', 'slide_update_db_config', 'get_instance_connection', 'spawn_subagent', 'execute_code']) expect(cronReg.toolNames).not.toContain(blocked);
    });

    it('restores checkpoint evidence, locks cancelled noncooperative session, and releases one-shot snapshots', async () => {
      let seen: Message[] = [];
      const a1 = isolatedAdapter({ tools: new ToolRegistry(), llmProvider: mkProvider({ chatStream: async (m, _t, cb) => { seen = m; await cb.onContentDelta('ok'); return { content: 'ok', finishReason: 'stop', toolCalls: [], usage: {}, shouldExecuteTools: false, hasToolCalls: false }; } }) });
      const sess = (a1 as any).sessionManager.getOrCreate('restore-before-context');
      sess.metadata.runtime_checkpoint = { assistantMessage: { role: 'assistant', content: 'restored evidence' }, completedToolResults: [], pendingToolCalls: [], runtime_state_v1: { schemaVersion: 1, modelSteps: 2, providerAttempts: 2, toolCalls: 0, total: 2, counts: { empty: 2, repetition: 0, continuation: 0, stream: 0, context: 0 }, unknownRequests: 0, reservedTokens: 0, usage: {} } };
      const save = vi.spyOn((a1 as any).sessionManager, 'save').mockResolvedValue(undefined);
      await a1.chat('restore-before-context', 'continue', () => {});
      expect(seen.some(m => m.content === 'restored evidence')).toBe(true); expect(save).toHaveBeenCalled(); expect(sess.metadata.runtime_checkpoint).toBeUndefined();

      const p2 = mkProvider(), ready = createDeferred<void>(), done = createDeferred<LLMResponse>();
      const chatStream = vi.spyOn(p2, 'chatStream').mockImplementationOnce(async () => { ready.resolve(); return done.promise; });
      const a2 = isolatedAdapter({ tools: new ToolRegistry(), llmProvider: p2 });
      vi.spyOn((a2 as any).sessionManager, 'save').mockResolvedValue(undefined);
      const ctrl = new AbortController(), first = a2.chat('pending-provider', 'one', () => {}, undefined, ctrl.signal);
      await ready.promise; ctrl.abort(); expect((await first).stopReason).toBe('cancelled');
      const second = a2.chat('pending-provider', 'two', () => {}); await Promise.resolve(); expect(chatStream).toHaveBeenCalledTimes(1);
      done.resolve(await p2.chat([], [])); await second; expect(chatStream).toHaveBeenCalledTimes(2);

      const a3 = isolatedAdapter({ tools: new ToolRegistry(), llmProvider: mkProvider() }), mgr = (a3 as any).sessionManager;
      expect((await a3.invoke('sql-audit-round8-completed', 'audit SELECT 1', undefined, { purpose: 'sql_audit' })).stopReason).toBe('completed');
      expect(mgr.exportSnapshot('sql-audit-round8-completed')).toBeNull();
      await a3.chat('interactive-round8-retained', 'hello', () => {});
      expect(mgr.exportSnapshot('interactive-round8-retained')).not.toBeNull();
    });

    it('negotiates heartbeat-v1 capability and enforces authentication on ping/pong frames', async () => {
      vi.stubEnv('AGENT_WS_PORT', '28996'); vi.stubEnv('JWT_SECRET_KEY', 'test-websocket-secret-that-is-long-enough');
      const viewer = verifiedViewer(75, 'ws-heartbeat-viewer', 'ws-heartbeat-test');
      const adapter = isolatedAdapter({ tools: new ToolRegistry(), llmProvider: mkProvider(), actorContextService: authSvcFor(viewer) });
      await adapter.start();

      // Unauthenticated ping is rejected with 4002 (never replies pong)
      const unauthClose = await new Promise<{ code: number; reason: string; gotPong: boolean }>((res, rej) => {
        const ws = new WebSocket('ws://127.0.0.1:28996'), t = setTimeout(() => rej(new Error('timeout')), 5_000);
        let gotPong = false;
        ws.on('open', () => ws.send(JSON.stringify({ type: 'ping', ts: 123 })));
        ws.on('message', raw => { if (JSON.parse(raw.toString()).type === 'pong') gotPong = true; });
        ws.on('close', (c, r) => { clearTimeout(t); res({ code: c, reason: r.toString(), gotPong }); });
        ws.on('error', e => { clearTimeout(t); rej(e); });
      });
      expect(unauthClose).toEqual({ code: 4002, reason: 'Authenticate first', gotPong: false });

      // Authenticated client requesting heartbeat-v1 receives capability and pong echoes ts
      const hbResult = await new Promise<{ authOk: Record<string, unknown>; pong: Record<string, unknown> }>((res, rej) => {
        const ws = new WebSocket('ws://127.0.0.1:28996'), t = setTimeout(() => rej(new Error('timeout')), 5_000);
        let authOk: Record<string, unknown> | undefined;
        ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token: 'hb-token', capabilities: ['parts-stream-v1', 'heartbeat-v1'] })));
        ws.on('message', raw => {
          const m = JSON.parse(raw.toString());
          if (m.type === 'auth_ok') { authOk = m; ws.send(JSON.stringify({ type: 'ping', ts: 424242 })); }
          else if (m.type === 'pong') { clearTimeout(t); ws.close(); res({ authOk: authOk!, pong: m }); }
        });
        ws.on('error', e => { clearTimeout(t); rej(e); });
      });
      expect(hbResult.authOk).toEqual({ type: 'auth_ok', capabilities: ['parts-stream-v1', 'heartbeat-v1'] });
      expect(hbResult.pong).toEqual({ type: 'pong', ts: 424242 });

      // Idempotent WS v2 retry recovers existing run.snapshot even when ephemeral attachmentId is no longer in memory
      vi.spyOn(agentRunService, 'findByIdempotencyKey').mockResolvedValueOnce({
        id: 'existing-att-run', actorId: viewer.userId, sessionId: 'att-replay-sess',
        messageId: 'att-msg-1', idempotencyKey: 'att-idem-key-123456', state: 'running',
      } as any);
      vi.spyOn(agentRunService, 'recoverCompletion').mockImplementationOnce(async r => r);
      vi.spyOn(chatDatabaseService, 'authorizeSession').mockResolvedValue({} as any);
      const replaySnap = await new Promise<Record<string, unknown>>((res, rej) => {
        const ws = new WebSocket('ws://127.0.0.1:28996'), t = setTimeout(() => rej(new Error('timeout')), 5_000);
        ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token: 'hb-token', capabilities: ['parts-stream-v1'] })));
        ws.on('message', raw => {
          const m = JSON.parse(raw.toString());
          if (m.type === 'auth_ok') {
            ws.send(JSON.stringify({
              type: 'chat.send', protocolVersion: 2, sessionKey: 'att-replay-sess',
              messageId: 'att-msg-1', idempotencyKey: 'att-idem-key-123456', message: 'inspect',
              attachments: [{ attachmentId: 'att_expired123456789' }],
            }));
          } else if (m.type === 'run.snapshot' || m.type === 'error') {
            clearTimeout(t); ws.close(); res(m);
          }
        });
        ws.on('error', e => { clearTimeout(t); rej(e); });
      });
      expect(replaySnap).toMatchObject({ type: 'run.snapshot', sessionKey: 'att-replay-sess', run: { id: 'existing-att-run' } });
    }, 10_000);
  });
});
