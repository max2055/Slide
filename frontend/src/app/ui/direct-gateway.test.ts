import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SERVICE_RECOVERED_EVENT } from '../../api/service-recovery.js';
import { registerChatSend } from './chat-session-state.ts';
import * as directGateway from './direct-gateway.ts';
import { ChatAcceptanceTimeoutError, DirectGatewayClient } from './direct-gateway.ts';
import type { AdapterChatEvent, AdapterSessionCreatedEvent, ConnectionState } from './direct-gateway.ts';
import { installMockWebSocket, makeChatHost, type MockWebSocket } from '../../testing/test-harness.ts';

function ackLastChat(socket: MockWebSocket): void {
  const frame = socket.frames.at(-1);
  socket.receive({ type: 'run.started', runId: 'server-run', sessionKey: String(frame?.sessionKey ?? 'server-session'), messageId: frame?.messageId });
}

const makeStreamSnapshot = (sessionKey: string, runId: string, subscriptionId: unknown, opts: {
  epoch?: string; seq?: number; phase?: string; terminal?: string; extra?: Record<string, unknown>;
} = {}) => ({
  type: 'stream.snapshot', sessionKey,
  stream: { version: 1, streamEpoch: opts.epoch ?? 'epoch', runId, turnId: 'turn', subscriptionId, fromSeq: opts.seq ?? 1, toSeq: opts.seq ?? 1 },
  snapshot: {
    version: 1, runId, attempt: 1, sequence: opts.seq ?? 1, phase: opts.phase ?? 'generating', parts: [],
    ...(opts.terminal ? { terminal: opts.terminal, runState: opts.terminal } : {}),
    ...(opts.terminal === 'completed' ? { durable: { kind: 'mysql', reference: 'saved' } } : {}),
  },
  ...opts.extra,
});

describe('109-04: DirectGatewayClient', () => {
  let onEvent: ReturnType<typeof vi.fn<(event: AdapterChatEvent) => void>>;
  let onStateChange: ReturnType<typeof vi.fn<(state: ConnectionState) => void>>;

  const setup = (opts: { auth?: boolean; caps?: string[]; clientOpts?: Record<string, unknown> } = {}) => {
    const socket = installMockWebSocket();
    const client = new DirectGatewayClient({ onEvent, onStateChange, ...opts.clientOpts });
    client.connect();
    if (opts.auth !== false) socket.receive({ type: 'auth_ok', ...(opts.caps ? { capabilities: opts.caps } : {}) });
    return { socket, client };
  };

  beforeEach(() => {
    onEvent = vi.fn<(event: AdapterChatEvent) => void>();
    onStateChange = vi.fn<(state: ConnectionState) => void>();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('constructs with defaults or custom URL, exposes API methods, and computes default TLS URL', () => {
    const client = new DirectGatewayClient({ onEvent, onStateChange });
    expect(client).toBeInstanceOf(DirectGatewayClient);
    expect(new DirectGatewayClient({ url: 'ws://localhost:9999', onEvent, onStateChange })).toBeInstanceOf(DirectGatewayClient);
    vi.stubGlobal('location', { protocol: 'https:', host: 'slide.example.com' });
    expect(directGateway.defaultAdapterUrl()).toBe('wss://slide.example.com/agent-ws');
    for (const m of ['connect', 'disconnect', 'sendChat', 'requestHistory', 'isConnected'] as const) expect(typeof client[m]).toBe('function');
    expect(client.isConnected()).toBe(false);
    expect(() => client.requestHistory('test-session')).not.toThrow();
    expect(() => client.disconnect()).not.toThrow();
    expect(onStateChange).toHaveBeenCalledWith('disconnected');
  });

  it('rejects sendChat and chat.send when no WebSocket is available', async () => {
    const client = new DirectGatewayClient({ onEvent, onStateChange });
    await expect(client.sendChat('test-session', 'hello world')).rejects.toThrow('消息尚未发送');
    await expect(client.request('chat.send', { sessionKey: 'session-1', message: 'hello' })).rejects.toThrow('消息尚未发送');
  });

  it('handles chat.history transport failures, blank sessionKey, cursor pagination, and REST error bodies', async () => {
    const client = new DirectGatewayClient({ onEvent, onStateChange });

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network down')));
    await expect(client.request('chat.history', { sessionKey: 'session-1' })).rejects.toThrow('network down');

    const blankFetch = vi.fn();
    vi.stubGlobal('fetch', blankFetch);
    await expect(client.request('chat.history', { sessionKey: '   ' })).resolves.toEqual({ messages: [] });
    expect(blankFetch).not.toHaveBeenCalled();

    const pagedFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ messages: [{ id: 'm-1', role: 'user', content: 'hello' }], nextBefore: 17, thinkingLevel: 'low' }), { status: 200 }));
    vi.stubGlobal('fetch', pagedFetch);
    await expect(client.request('chat.history', { sessionKey: 'agent:main:session-1', paged: true, before: 30, limit: 200 }))
      .resolves.toMatchObject({ messages: [{ id: 'm-1' }], nextBefore: 17, thinkingLevel: 'low' });
    expect(String(pagedFetch.mock.calls[0][0])).toContain('sessionKey=session-1&limit=200&paged=true&before=30');

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: 'sessionKey parameter is required' }), { status: 400, statusText: 'Bad Request' })));
    await expect(client.request('chat.history', { sessionKey: 'session-1' })).rejects.toThrow(/sessionKey parameter is required/);
  });

  it('transitions connecting -> connected only after auth_ok and ignores repeated connect/reconnect', async () => {
    const { socket, client } = setup({ auth: false });
    expect(onStateChange).toHaveBeenCalledWith('connecting');
    await Promise.resolve();
    expect(onStateChange).not.toHaveBeenCalledWith('connected');
    expect(client.isConnected()).toBe(false);

    socket.receive({ type: 'auth_ok' });
    expect(onStateChange).toHaveBeenCalledWith('connected');
    expect(client.isConnected()).toBe(true);
    client.connect();
    client.reconnect();
    expect(onStateChange.mock.calls.filter(([s]) => s === 'connecting')).toHaveLength(1);
    client.disconnect();
  });

  it.each([false, true])('bounds reconnects even when each socket opens (auth=%s)', async (authenticate) => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(1);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { socket, client } = setup({ auth: false });
    const connectingCount = () => onStateChange.mock.calls.filter(([s]) => s === 'connecting').length;
    for (let attempt = 0; attempt <= directGateway.MAX_RECONNECT_ATTEMPTS; attempt++) {
      socket.onopen?.(new Event('open'));
      if (authenticate) socket.receive({ type: 'auth_ok' });
      socket.closeWith(1006, '', false);
      if (attempt === directGateway.MAX_RECONNECT_ATTEMPTS) break;
      const delay = Math.min(1000 * 2 ** attempt, 30_000);
      const before = connectingCount();
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(connectingCount()).toBe(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(connectingCount()).toBe(before + 1);
    }
    expect(onStateChange).toHaveBeenLastCalledWith('exhausted');
    const calls = onStateChange.mock.calls.length;
    await vi.advanceTimersByTimeAsync(300_000);
    expect(onStateChange).toHaveBeenCalledTimes(calls);
    window.dispatchEvent(new CustomEvent(SERVICE_RECOVERED_EVENT));
    expect(onStateChange).toHaveBeenLastCalledWith('connecting');
    client.disconnect();
    const afterDisconnect = onStateChange.mock.calls.length;
    window.dispatchEvent(new CustomEvent(SERVICE_RECOVERED_EVENT));
    expect(onStateChange).toHaveBeenCalledTimes(afterDisconnect);
  });

  it.each([false, true])('resets backoff after 30 seconds only if authenticated (auth=%s)', async (authenticate) => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(1);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { socket, client } = setup({ auth: false });
    socket.closeWith(1006, '');
    await vi.advanceTimersByTimeAsync(1000);
    socket.onopen?.(new Event('open'));
    if (authenticate) socket.receive({ type: 'auth_ok' });
    await vi.advanceTimersByTimeAsync(30_000);
    socket.closeWith(1006, '');
    await vi.advanceTimersByTimeAsync(1000);
    expect(onStateChange).toHaveBeenLastCalledWith(authenticate ? 'connecting' : 'network_interrupted');
    client.disconnect();
  });

  it('MAX-684: sends once, reports unknown acceptance on timeout or disconnect without replaying, and ignores duplicate auth_ok', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(1);
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    // Timeout without replay
    const { socket: s1, client: c1 } = setup();
    const res1 = c1.sendChat('session-1', 'hello').catch((e: Error) => e.message);
    const orig = s1.frames.at(-1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s1.frames.filter(f => f.type === 'chat.send')).toEqual([orig]);
    expect(await res1).toContain('发送结果尚未确认');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s1.frames.filter(f => f.type === 'chat.send')).toHaveLength(1);
    c1.disconnect();

    // Disconnect cancels scheduled reconnect & ignores late socket events
    const { socket: s2, client: c2 } = setup({ auth: false });
    s2.closeWith(1006, '');
    c2.disconnect();
    s2.receive({ type: 'auth_ok' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onStateChange).toHaveBeenLastCalledWith('disconnected');

    // Duplicate auth_ok does not replay
    const { socket: s3, client: c3 } = setup();
    const req3 = c3.sendChat('session-1', 'hello');
    s3.receive({ type: 'auth_ok' });
    expect(s3.frames.filter(f => f.type === 'chat.send')).toHaveLength(1);
    ackLastChat(s3);
    await req3;
    c3.disconnect();

    // Disconnect ends pending confirmation without replay at reconnect
    const { socket: s4, client: c4 } = setup();
    const res4 = c4.sendChat('session-1', 'hello').catch((e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(30_000);
    s4.closeWith(1006, '');
    await vi.advanceTimersByTimeAsync(1000);
    s4.receive({ type: 'auth_ok' });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(await res4).toContain('发送结果尚未确认');
    expect(s4.frames.filter(f => f.type === 'chat.send')).toHaveLength(0);
    c4.disconnect();
  });

  it('AdapterChatEvent types and protocol v2 frames (new session, idempotency, attachments, queueing)', async () => {
    const all: AdapterChatEvent[] = [
      { type: 'session.created', sessionKey: 'server-session' },
      { type: 'run.started', runId: 'run-1', sessionKey: 'server-session' },
      makeStreamSnapshot('server-session', 'run-1', 'sub-1') as AdapterChatEvent,
      { type: 'protocol.error', code: 'PROTOCOL_INVALID' },
      { type: 'error', error: 'fail' },
    ];
    expect(all).toHaveLength(5);

    const { socket, client } = setup();
    const sent1 = client.request('chat.send', { sessionKey: '', message: 'hello' });
    ackLastChat(socket);
    await sent1;
    expect(socket.frames.at(-1)).toEqual(expect.objectContaining({
      type: 'chat.send', protocolVersion: 2, message: 'hello', messageId: expect.any(String), idempotencyKey: expect.any(String),
    }));

    const attachments = [{ type: 'image', mimeType: 'image/png', content: 'AA==' }];
    const sent2 = client.request('chat.send', { sessionKey: 'session-1', message: 'inspect image', idempotencyKey: '1234567890abcdef', attachments });
    ackLastChat(socket);
    await sent2;
    expect(socket.frames.at(-1)).toEqual(expect.objectContaining({ type: 'chat.send', idempotencyKey: '1234567890abcdef', attachments }));
    client.disconnect();

    // Keeps queued messages across reconnect until auth succeeds
    const { socket: qs, client: qc } = setup({ auth: false });
    const queued = qc.sendChat('session-1', 'queued');
    expect(qs.frames.some(f => f.type === 'chat.send')).toBe(false);
    qc.connect();
    expect(qs.frames.some(f => f.type === 'chat.send')).toBe(false);
    qs.receive({ type: 'auth_ok' });
    ackLastChat(qs);
    await queued;
    expect(qs.frames.at(-1)).toEqual(expect.objectContaining({ type: 'chat.send', message: 'queued' }));
    qc.disconnect();
  });

  it('rejects pending/unacknowledged chat on 4001 and treats 4008 before auth as unsent', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    // Pending during auth -> 4001
    const { socket: s1, client: c1 } = setup({ auth: false });
    const req1 = c1.request('chat.send', { sessionKey: 'session-1', message: 'queued' });
    let settled = false;
    void req1.then(() => { settled = true; }, () => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    s1.closeWith(4001, 'Unauthorized');
    await expect(req1).rejects.toThrow('登录已失效，请重新登录。');
    expect(s1.frames.some(f => f.type === 'chat.send')).toBe(false);
    expect(onStateChange).toHaveBeenCalledWith('auth_failed');

    // Unacknowledged after auth -> 4001
    const { socket: s2, client: c2 } = setup();
    const req2 = c2.request('chat.send', { sessionKey: 'session-1', message: 'hello' });
    s2.closeWith(4001, 'Unauthorized', true);
    await expect(req2).rejects.toThrow('登录已失效，请重新登录。');

    // 4008 before auth -> unsent, no send on reconnect
    const { socket: s3, client: c3 } = setup({ auth: false });
    const res3 = c3.sendChat('session-1', 'unsent').catch(e => e);
    s3.closeWith(4008, 'controlled rate limit', true);
    const err3 = await res3;
    expect(err3).not.toBeInstanceOf(ChatAcceptanceTimeoutError);
    expect(err3.message).toContain('消息尚未发送');
    expect(onStateChange).toHaveBeenCalledWith('rate_limited');
    await vi.advanceTimersByTimeAsync(1_000);
    s3.receive({ type: 'auth_ok' });
    expect(s3.frames.filter(f => f.type === 'chat.send')).toEqual([]);
    c3.disconnect();
  });

  it.each([
    [1006, 'network lost', 'network_interrupted'],
    [1012, 'service restart', 'service_restarting'],
    [1013, 'authorization unavailable', 'service_unavailable'],
  ] as const)('ends unknown acceptance and only observes after close code %s', async (code, reason, state) => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(1);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { socket, client } = setup();
    const result = client.sendChat(undefined, 'first message').catch(e => e);
    const original = socket.frames.at(-1)!;
    socket.receive({ type: 'session.created', sessionKey: 'server-session', messageId: original.messageId });
    socket.closeWith(code, reason, false);
    expect(onStateChange).toHaveBeenCalledWith(state);
    expect(await result).toBeInstanceOf(ChatAcceptanceTimeoutError);
    await vi.advanceTimersByTimeAsync(1_000);
    socket.receive({ type: 'auth_ok' });
    expect(socket.frames).toContainEqual(expect.objectContaining({ type: 'chat.watch', sessionKey: 'server-session', subscriptionId: expect.any(String) }));
    expect(socket.frames.some(f => f.type === 'chat.send')).toBe(false);
    const snapshot = { type: 'run.snapshot', messageId: original.messageId, run: { id: 'existing-run', sessionId: 'server-session', messageId: original.messageId, idempotencyKey: original.idempotencyKey, state: 'cancelled' } };
    socket.receive(snapshot);
    expect(onEvent).toHaveBeenCalledWith(snapshot);
    client.disconnect();
  });

  it('treats duplicate snapshot as durable acceptance and enforces deadlines/retries/timeouts', async () => {
    vi.useFakeTimers();

    // Duplicate snapshot = durable acceptance
    const { socket: s0, client: c0 } = setup();
    const r0 = c0.request('chat.send', { sessionKey: 'session-1', message: 'duplicate' });
    const f0 = s0.frames.at(-1);
    const snap = { type: 'run.snapshot', messageId: f0?.messageId, run: { id: 'existing-run', sessionId: 'session-1', state: 'running', messageId: f0?.messageId, idempotencyKey: f0?.idempotencyKey } };
    s0.receive(snap);
    await expect(r0).resolves.toBeUndefined();
    expect(onEvent).toHaveBeenCalledWith(snap);
    c0.disconnect();

    // Bounds acceptance from enqueue (auth=false & true)
    for (const authenticated of [false, true]) {
      const { socket, client } = setup({ auth: authenticated });
      const res = client.sendChat('one', 'hello').catch(e => e);
      await vi.advanceTimersByTimeAsync(60_000);
      const err = await res;
      expect(err instanceof ChatAcceptanceTimeoutError).toBe(authenticated);
      expect(err.message).toContain(authenticated ? '发送结果尚未确认' : '消息尚未发送');
      const count = socket.frames.length;
      socket.receive({ type: 'auth_ok' });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(socket.frames).toHaveLength(count);
      client.disconnect();
    }

    // Disconnect crossing deadline does not replay
    const { socket: sd, client: cd } = setup({ clientOpts: { chatAcceptTimeoutMs: 20_000 } });
    const rd = cd.sendChat('one', 'hello').catch(e => e);
    await vi.advanceTimersByTimeAsync(14_000);
    sd.closeWith(1006, 'lost');
    await vi.advanceTimersByTimeAsync(6_000);
    expect(await rd).toBeInstanceOf(ChatAcceptanceTimeoutError);
    sd.receive({ type: 'auth_ok' });
    expect(sd.frames.filter(f => f.type === 'chat.send')).toHaveLength(0);
    cd.disconnect();

    // Deadline checked before replay even when background timers didn't fire
    const { socket: sb, client: cb } = setup({ auth: false, clientOpts: { chatAcceptTimeoutMs: 100 } });
    const rb = cb.sendChat('one', 'hello').catch(e => e);
    vi.setSystemTime(Date.now() + 101);
    sb.receive({ type: 'auth_ok' });
    expect((await rb).message).toContain('消息尚未发送');
    expect(sb.frames).toHaveLength(0);
    cb.disconnect();

    // Retries original identity + attachments with late assigned session
    const { socket: sr, client: cr } = setup({ clientOpts: { chatAcceptTimeoutMs: 100 } });
    const attachments = [{ type: 'image', content: 'AA==' }];
    const rr = cr.sendChat(undefined, 'hello', { attachments }).catch(e => e);
    const orig = sr.frames.at(-1)!;
    await vi.advanceTimersByTimeAsync(100);
    const errR = await rr as ChatAcceptanceTimeoutError;
    sr.receive({ type: 'session.created', messageId: orig.messageId, sessionKey: 'assigned' });
    expect(errR.getSessionKey()).toBe('assigned');
    const retried = errR.retry();
    expect(sr.frames.at(-1)).toEqual({ ...orig, sessionKey: 'assigned' });
    ackLastChat(sr);
    await retried;
    await vi.advanceTimersByTimeAsync(1000);
    expect(sr.frames.filter(f => f.type === 'chat.send')).toHaveLength(2);
    cr.disconnect();
  });

  it.each(['run.started', 'run.snapshot'])('accepts late %s without sending again', async (type) => {
    vi.useFakeTimers();
    const { socket, client } = setup({ clientOpts: { chatAcceptTimeoutMs: 100 } });
    const res = client.sendChat('one', 'hello').catch(e => e);
    const orig = socket.frames.at(-1)!;
    await vi.advanceTimersByTimeAsync(100);
    const err = await res as ChatAcceptanceTimeoutError;
    socket.receive({ type, messageId: orig.messageId, runId: 'run', sessionKey: 'one', run: { id: 'run', sessionId: 'one', state: 'running' } });
    const retry = err.retry();
    expect(socket.frames.filter(f => f.type === 'chat.send')).toHaveLength(1);
    await retry;
    client.disconnect();
  });

  it.each([0, -1, NaN, Infinity, 2_147_483_648])('rejects invalid acceptance timeout %s', (timeout) => {
    expect(() => new DirectGatewayClient({ onEvent, onStateChange, chatAcceptTimeoutMs: timeout })).toThrow(RangeError);
  });

  it('forwards control events and drops retired legacy bare stream frames', () => {
    const { socket } = setup({ auth: false });
    const created: AdapterSessionCreatedEvent = { type: 'session.created', sessionKey: 'server-session' };
    const started = { type: 'run.started', runId: 'run-1', sessionKey: 'session-1' };
    socket.receive(created);
    socket.receive(started);
    socket.receive({ type: 'text_delta', runId: 'run-1', sessionKey: 'session-1', delta: 'retired' });
    socket.receive({ type: 'cancelled', runId: 'run-1', sessionKey: 'session-1' });
    expect(onEvent).toHaveBeenCalledTimes(2);
    expect(onEvent).toHaveBeenCalledWith(created);
    expect(onEvent).toHaveBeenCalledWith(started);
  });

  it('handles display-stream thinking/answer deltas, coalescing, reset isolation, empty retraction, and expired cleanup', async () => {
    const wait = () => new Promise(r => setTimeout(r, 40));
    const delta = (sessionKey: string, runId: string, seq: number, attempt: number, sequence: number, operations: unknown[]) => ({
      type: 'stream.delta', sessionKey,
      stream: { version: 1 as const, streamEpoch: 'epoch', runId, turnId: 'turn', subscriptionId: 'sub', fromSeq: seq, toSeq: seq },
      projection: { version: 1 as const, runId, attempt, sequence, operations },
    });

    // Thinking + answer ordering
    const h1 = makeChatHost({ chatRunId: 'run-1', chatStream: '', chatSending: true });
    directGateway.handleDirectAdapterEvent(h1, makeStreamSnapshot('session-1', 'run-1', 'sub', { seq: 0 }) as any);
    directGateway.handleDirectAdapterEvent(h1, delta('session-1', 'run-1', 1, 1, 1, [{ type: 'part.start', messageId: 'm1', part: { id: 'r1', type: 'reasoning', text: 'inspect ', format: 'reasoning_content', source: 'fact', status: 'partial', generation: 'open' } }]) as any);
    directGateway.handleDirectAdapterEvent(h1, delta('session-1', 'run-1', 2, 1, 2, [{ type: 'part.append', partId: 'r1', text: 'the target' }]) as any);
    directGateway.handleDirectAdapterEvent(h1, delta('session-1', 'run-1', 3, 1, 3, [{ type: 'part.end', partId: 'r1' }, { type: 'part.start', messageId: 'm1', part: { id: 't1', type: 'text', text: 'Done.', source: 'fact', status: 'partial', generation: 'open' } }]) as any);
    await wait();
    expect(h1).toMatchObject({ chatStream: 'Done.', chatMessages: [] });
    expect((h1.chatMessageProjection as any)?.parts?.find((p: any) => p.part.type === 'reasoning')?.part).toMatchObject({ text: 'inspect the target', generation: 'ended' });

    // Reset + late attempt & post-final isolation
    const h2 = makeChatHost({ chatRunId: 'run-1', chatStream: '', chatSending: true });
    const durable = { kind: 'checkpoint', reference: 'cp-1' };
    const anchorParts = [
      { messageId: 'm0', part: { id: 'r0', type: 'reasoning', text: 'durable reasoning', format: 'reasoning_content', source: 'fact', status: 'completed', durable, generation: 'ended' } },
      { messageId: 'm0', part: { id: 't0', type: 'text', text: 'durable prefix', source: 'fact', status: 'completed', durable, generation: 'ended' } },
    ];
    directGateway.handleDirectAdapterEvent(h2, makeStreamSnapshot('session-1', 'run-1', 'sub', { seq: 0 }) as any);
    directGateway.handleDirectAdapterEvent(h2, delta('session-1', 'run-1', 1, 1, 1, [{ type: 'part.start', messageId: 'm1', part: { id: 'r1', type: 'reasoning', text: 'discarded thinking', format: 'reasoning_content', source: 'fact', status: 'partial', generation: 'open' } }]) as any);
    directGateway.handleDirectAdapterEvent(h2, delta('session-1', 'run-1', 2, 1, 2, [{ type: 'part.start', messageId: 'm1', part: { id: 't1', type: 'text', text: 'discarded text', source: 'fact', status: 'partial', generation: 'open' } }]) as any);
    directGateway.handleDirectAdapterEvent(h2, delta('session-1', 'run-1', 3, 2, 3, [{ type: 'stream.reset', anchor: { id: 'a1', parts: anchorParts } }]) as any);
    directGateway.handleDirectAdapterEvent(h2, delta('session-1', 'run-1', 4, 2, 4, [{ type: 'part.start', messageId: 'm2', part: { id: 'r2', type: 'reasoning', text: ' fresh thinking', format: 'reasoning_content', source: 'fact', status: 'partial', generation: 'open' } }]) as any);
    directGateway.handleDirectAdapterEvent(h2, delta('session-1', 'run-1', 5, 2, 5, [{ type: 'part.start', messageId: 'm2', part: { id: 't2', type: 'text', text: ' fresh answer', source: 'fact', status: 'partial', generation: 'open' } }]) as any);
    // Duplicate seq is ignored without altering projection
    directGateway.handleDirectAdapterEvent(h2, delta('session-1', 'run-1', 5, 1, 99, [{ type: 'part.start', messageId: 'm1', part: { id: 'r-late', type: 'reasoning', text: 'late thinking', format: 'reasoning_content', source: 'fact', status: 'partial', generation: 'open' } }]) as any);
    await wait();
    expect((h2.chatMessageProjection as any)?.parts?.filter((p: any) => p.part.type === 'reasoning').map((p: any) => p.part.text).join('')).toBe('durable reasoning fresh thinking');
    expect(h2.chatStream).toBe('durable prefix fresh answer');
    directGateway.handleDirectAdapterEvent(h2, delta('session-1', 'run-1', 6, 2, 6, [{ type: 'run.terminal', outcome: 'completed', durable: { kind: 'mysql', reference: 'saved' } }]) as any);
    directGateway.handleDirectAdapterEvent(h2, delta('session-1', 'run-1', 7, 2, 7, [{ type: 'part.append', partId: 't2', text: 'late final mutation' }]) as any);
    await wait();
    expect(JSON.stringify(h2.chatMessages)).not.toContain('discarded');
    expect(JSON.stringify(h2.chatMessages)).not.toContain('late final mutation');
    expect(h2.chatStream).toBeNull();

    // Coalescing rapid part.append deltas
    const h3 = makeChatHost({ chatRunId: 'run-1', chatStream: '', chatSending: true });
    directGateway.handleDirectAdapterEvent(h3, makeStreamSnapshot('session-1', 'run-1', 'sub', { seq: 0 }) as any);
    directGateway.handleDirectAdapterEvent(h3, delta('session-1', 'run-1', 1, 1, 1, [{ type: 'part.start', messageId: 'm1', part: { id: 't1', type: 'text', text: '第一段', source: 'fact', status: 'partial', generation: 'open' } }]) as any);
    directGateway.handleDirectAdapterEvent(h3, delta('session-1', 'run-1', 2, 1, 2, [{ type: 'part.append', partId: 't1', text: '第二段' }]) as any);
    directGateway.handleDirectAdapterEvent(h3, delta('session-1', 'run-1', 3, 1, 3, [{ type: 'part.append', partId: 't1', text: '第三段' }]) as any);
    expect(h3.chatStream).toBe('第一段');
    await wait();
    expect(h3.chatStream).toBe('第一段第二段第三段');

    // Empty retraction survives queued flush + terminal events
    for (const outcome of ['completed', 'cancelled', 'failed'] as const) {
      const h4 = makeChatHost({ chatRunId: 'run-1', chatStream: 'bad rendered text', chatSending: true });
      directGateway.handleDirectAdapterEvent(h4, makeStreamSnapshot('session-1', 'run-1', 'sub', { seq: 0 }) as any);
      directGateway.handleDirectAdapterEvent(h4, delta('session-1', 'run-1', 1, 1, 1, [{ type: 'part.start', messageId: 'm1', part: { id: 't1', type: 'text', text: 'bad', source: 'fact', status: 'partial', generation: 'open' } }]) as any);
      directGateway.handleDirectAdapterEvent(h4, delta('session-1', 'run-1', 2, 1, 2, [{ type: 'part.append', partId: 't1', text: ' queued text' }]) as any);
      directGateway.handleDirectAdapterEvent(h4, delta('session-1', 'run-1', 3, 1, 3, [{ type: 'stream.reset', anchor: { id: 'empty', parts: [] } }]) as any);
      await wait();
      expect(h4.chatStream).toBe('');
      directGateway.handleDirectAdapterEvent(h4, delta('session-1', 'run-1', 4, 1, 4, [{
        type: 'run.terminal', outcome,
        ...(outcome === 'completed' ? { durable: { kind: 'mysql', reference: 'saved' } } : {}),
        ...(outcome === 'failed' ? { error: 'MODEL_REPETITION_LOOP' } : {}),
      }]) as any);
      await wait();
      expect(JSON.stringify(h4.chatMessages)).not.toContain('bad');
      expect(h4.chatStream).toBeNull();
    }

    // Expired session clears pending stream updates
    const h5 = makeChatHost({ chatRunId: 'run-1', chatLoading: true, chatSending: true, chatStream: '', chatStreamStartedAt: Date.now(), chatQueue: [{ id: 'queued' }], refreshSessionsAfterChat: new Set(['run-1']) });
    directGateway.handleDirectAdapterEvent(h5, makeStreamSnapshot('session-1', 'run-1', 'sub', { seq: 0 }) as any);
    directGateway.handleDirectAdapterEvent(h5, delta('session-1', 'run-1', 1, 1, 1, [{ type: 'part.start', messageId: 'm1', part: { id: 't1', type: 'text', text: 'stale', source: 'fact', status: 'partial', generation: 'open' } }]) as any);
    directGateway.handleDirectAdapterEvent(h5, delta('session-1', 'run-1', 2, 1, 2, [{ type: 'part.append', partId: 't1', text: ' tail' }]) as any);
    directGateway.clearExpiredChatState(h5);
    await wait();
    expect(h5).toMatchObject({ chatStream: null, chatRunId: null, chatLoading: false, chatSending: false, chatMessageProjection: null });
  });

  it.each(['completed', 'cancelled', 'failed'] as const)('parts %s closes Stop and active-run state synchronously', outcome => {
    vi.useFakeTimers();
    const host = makeChatHost({ chatRunId: 'run-1', chatSending: true, chatStream: 'partial' });
    directGateway.handleDirectAdapterEvent(host, makeStreamSnapshot('session-1', 'run-1', 'sub', { terminal: outcome }) as any);
    expect(host.chatRunId).toBeNull();
    expect(host.chatSending).toBe(false);
    expect(host.chatStream).toBeNull();
    vi.clearAllTimers();
  });

  it('keeps chatMessageProjection null when a queued follow-up run starts synchronously on terminal completion', () => {
    const request = vi.fn().mockReturnValue(new Promise(() => {}));
    const host = makeChatHost({
      chatRunId: 'run-1', chatSending: true, chatStream: 'answer',
      chatQueue: [{ id: 'q-1', text: 'next queued question', createdAt: 1 }],
      client: { request, watchSession: vi.fn(), cancelChat: vi.fn() },
    });
    directGateway.handleDirectAdapterEvent(host, makeStreamSnapshot('session-1', 'run-1', 'sub', { terminal: 'completed' }) as any);
    expect(request).toHaveBeenCalledWith('chat.send', expect.objectContaining({ message: 'next queued question' }));
    expect(host.chatRunId).not.toBeNull();
    expect(host.chatRunId).not.toBe('run-1');
    expect(host.chatMessageProjection).toBeNull();
    expect(host.chatStream).toBe('');
  });

  it('adopts server session key without resetting active run, isolates per-session failures, and manages parts-stream subscriptions', async () => {
    vi.useFakeTimers();

    // Adopt server session key
    const { socket: s1, client: c1 } = setup();
    const applySettings = vi.fn();
    const host = {
      sessionKey: '', chatRunId: 'run-1', chatStream: 'partial answer',
      settings: { sessionKey: '', lastActiveSessionKey: '' },
      applySettings(next: Record<string, unknown>) { applySettings(next); this.settings = next as typeof this.settings; },
    };
    registerChatSend(host, 'allocation-1');
    directGateway.handleDirectAdapterEvent(host, { type: 'session.created', sessionKey: 'server-session', messageId: 'allocation-1' });
    const followUp = c1.request('chat.send', { sessionKey: host.sessionKey, message: 'follow-up' });
    ackLastChat(s1);
    await followUp;
    expect(host).toMatchObject({ sessionKey: 'server-session', chatRunId: 'run-1', chatStream: 'partial answer' });
    expect(applySettings).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: 'server-session', lastActiveSessionKey: 'server-session' }));
    expect(s1.frames.at(-1)).toEqual(expect.objectContaining({ type: 'chat.send', protocolVersion: 2, sessionKey: 'server-session', message: 'follow-up' }));
    c1.disconnect();

    // Isolate failure to affected session
    const { socket: s2, client: c2 } = setup();
    const first = c2.sendChat('A', 'question A', { idempotencyKey: 'message-A' });
    const rejected = expect(first).rejects.toThrow('A failed');
    const second = c2.sendChat('B', 'question B', { idempotencyKey: 'message-B' });
    s2.receive({ type: 'error', sessionKey: 'A', runId: 'run-A', error: 'A failed' });
    await rejected;
    s2.receive({ type: 'run.started', sessionKey: 'B', runId: 'run-B', messageId: 'message-B' });
    await expect(second).resolves.toBeUndefined();
    c2.disconnect();

    // Restore both session subscriptions and distinct cursors after reconnect
    const { socket: s3, client: c3 } = setup({ caps: ['parts-stream-v1'] });
    for (const key of ['A', 'B']) {
      c3.watchSession(key);
      s3.receive(makeStreamSnapshot(key, `run-${key}`, s3.frames.at(-1)!.subscriptionId, { epoch: `epoch-${key}` }));
    }
    s3.closeWith(1006, 'network');
    await vi.advanceTimersByTimeAsync(1500);
    s3.receive({ type: 'auth_ok', capabilities: ['parts-stream-v1'] });
    const watches = s3.frames.filter(f => f.type === 'chat.watch');
    expect(watches.map(f => f.sessionKey)).toEqual(['A', 'B']);
    for (const f of watches) expect(f.cursor).toMatchObject({ runId: `run-${f.sessionKey}`, toSeq: 1 });
    expect(watches[0].subscriptionId).not.toBe(watches[1].subscriptionId);
    c3.disconnect();
  });

  it('handles cold history epochs, live epoch recovery, newer recovery watches, and replayed admissions', async () => {
    // Cold history references don't trigger recovery
    onEvent.mockClear();
    const { socket: s1, client: c1 } = setup({ caps: ['parts-stream-v1'] });
    c1.watchSession('A');
    const sub1 = s1.frames.at(-1)!.subscriptionId;
    const cold = (epoch: string) => makeStreamSnapshot('A', 'cold', sub1, {
      epoch, seq: 0, phase: 'preparing',
      extra: { recovery: { cold: true, truncated: false, omittedParts: 0, detailRef: { kind: 'authorized-history', sessionKey: 'A', runId: 'cold' } } },
    });
    for (const e of ['initial-watch', 'admission', 'message-saved']) s1.receive(cold(e));
    const waiting = makeStreamSnapshot('A', 'run-A', sub1, { epoch: 'run-epoch', seq: 0, phase: 'waiting_model' });
    waiting.snapshot.sequence = 1;
    s1.receive(waiting);
    expect(onEvent).toHaveBeenLastCalledWith(waiting);
    expect(onEvent).toHaveBeenCalledTimes(4);
    expect(s1.frames.filter(f => f.type === 'chat.watch')).toHaveLength(1);
    c1.disconnect();

    // Live execution epoch change triggers recovery watch
    onEvent.mockClear();
    const { socket: s2, client: c2 } = setup({ caps: ['parts-stream-v1'] });
    c2.watchSession('A');
    const sub2 = s2.frames.at(-1)!.subscriptionId;
    const liveSnap = (epoch: string) => {
      const m = makeStreamSnapshot('A', 'run-A', sub2, { epoch, seq: 0, phase: 'waiting_model' });
      m.snapshot.sequence = 1;
      return m;
    };
    s2.receive(liveSnap('initial-epoch'));
    s2.receive(liveSnap('replacement-epoch'));
    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(s2.frames.filter(f => f.type === 'chat.watch')).toHaveLength(2);
    expect(s2.frames.at(-1)!.subscriptionId).not.toBe(sub2);
    c2.disconnect();

    // Newer recovery watch survives older send admission
    const { socket: s3, client: c3 } = setup({ caps: ['parts-stream-v1'] });
    c3.watchSession('A');
    const pending3 = c3.sendChat('A', 'question', { idempotencyKey: 'send-A' });
    const sendFrame = s3.frames.at(-1)!;
    c3.watchSession('A');
    const sub3 = s3.frames.at(-1)!.subscriptionId;
    expect(sub3).not.toBe(sendFrame.subscriptionId);
    s3.receive({ type: 'run.started', sessionKey: 'A', runId: 'run-A', messageId: 'send-A' });
    await pending3;
    s3.receive(makeStreamSnapshot('A', 'run-A', sub3));
    expect(onEvent).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'stream.snapshot', sessionKey: 'A' }));
    c3.disconnect();

    // Replayed admission binds to its own subscription when session.created was lost
    const { socket: s4, client: c4 } = setup({ caps: ['parts-stream-v1'] });
    const pA = c4.sendChat(undefined, 'A', { idempotencyKey: 'send-A' });
    const frameA = s4.frames.at(-1)!;
    const pB = c4.sendChat(undefined, 'B', { idempotencyKey: 'send-B' });
    const frameB = s4.frames.at(-1)!;
    expect(frameA.subscriptionId).not.toBe(frameB.subscriptionId);
    s4.receive({ type: 'run.snapshot', sessionKey: 'A', messageId: 'send-A', run: { id: 'run-A', sessionId: 'A', messageId: 'send-A', idempotencyKey: 'send-A', state: 'running' } });
    await pA;
    s4.receive(makeStreamSnapshot('A', 'run-A', frameA.subscriptionId));
    expect(onEvent).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'stream.snapshot', sessionKey: 'A' }));
    s4.receive({ type: 'run.started', sessionKey: 'B', runId: 'run-B', messageId: 'send-B' });
    await pB;
    c4.disconnect();
  });
});
