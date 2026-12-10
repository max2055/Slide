// MAX-684 contract substitutes: these tests do not exercise server authorization.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../../api/index.ts';
import { activateChatSession, chatSessionHost, denyChatSessions, registerChatSend } from './chat-session-state.ts';
import { ChatAcceptanceTimeoutError, DirectGatewayClient, clearExpiredChatState, handleDirectAdapterEvent } from './direct-gateway.ts';
import { loadChatHistory, sendChatMessage } from './controllers/chat.ts';

class Socket {
  static OPEN = 1;
  static instances: Socket[] = [];
  readyState = 1;
  frames: Record<string, unknown>[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number; reason: string; wasClean: boolean }) => void) | null = null;
  constructor() { Socket.instances.push(this); }
  send(raw: string) { this.frames.push(JSON.parse(raw)); }
  receive(frame: object) { this.onmessage?.({ data: JSON.stringify(frame) }); }
  closeWith(code: number, reason = 'contract substitute') { this.readyState = 3; this.onclose?.({ code, reason, wasClean: true }); }
  close() { this.readyState = 3; }
}

function host() {
  return {
    client: null as DirectGatewayClient | null, connected: true, sessionKey: 'one',
    chatMessages: [{ role: 'assistant', content: 'private history' }] as unknown[],
    chatMessage: 'private draft', chatAttachments: [], chatQueue: [{ id: 'queued', text: 'queued', createdAt: 0 }],
    chatLoading: false, chatSending: true, chatThinkingLevel: null,
    chatRunId: 'old-run' as string | null, chatStream: 'private stream' as string | null,
    chatStreamStartedAt: 1, chatThinkingText: 'private reasoning', chatThinkingComplete: true,
    chatToolMessages: [{ content: 'private tool' }], chatStreamSegments: [{ text: 'private segment' }],
    toolStreamById: new Map([['tool', {}]]), toolStreamOrder: ['tool'], toolStreamSyncTimer: null,
    chatMessageProjection: { parts: ['private projection'] }, chatSideResult: { text: 'private result' },
    sidebarOpen: true, sidebarContent: 'private detail', lastError: null as string | null,
    refreshSessionsAfterChat: new Set(['old-run']), settings: {}, applySettings() {},
  };
}

function expectCleared(state: ReturnType<typeof host>) {
  expect(state.chatMessages).toEqual([]);
  expect(state.chatStream).toBeNull();
  expect(state.chatRunId).toBeNull();
  expect(state.chatThinkingText).toBe('');
  expect(state.chatToolMessages).toEqual([]);
  expect(state.chatStreamSegments).toEqual([]);
  expect(state.toolStreamById.size).toBe(0);
  expect(state.chatMessageProjection).toBeNull();
  expect(state.chatSideResult).toBeNull();
  expect(state.sidebarContent).toBeNull();
  expect(state.chatQueue).toEqual([]);
  expect(state.chatSending).toBe(false);
  expect(state.chatLoading).toBe(false);
}

describe('MAX-684 denied chat state and credential recovery', () => {
  const clients: DirectGatewayClient[] = [];
  function connected(state = host(), parts = false) {
    const changes = vi.fn();
    const client = new DirectGatewayClient({ onEvent: event => handleDirectAdapterEvent(state, event), onStateChange: changes });
    clients.push(client); state.client = client;
    client.connect();
    const socket = Socket.instances.at(-1)!;
    socket.onopen?.();
    socket.receive({ type: 'auth_ok', capabilities: parts ? ['parts-stream-v1'] : [] });
    return { state, client, socket, changes };
  }
  beforeEach(() => {
    vi.useFakeTimers(); vi.spyOn(Math, 'random').mockReturnValue(1);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('WebSocket', Socket); Socket.instances = [];
    localStorage.clear(); sessionStorage.clear(); apiClient.setToken('credential-A');
    (window as any).__apiClient = apiClient;
  });
  afterEach(() => {
    for (const client of clients.splice(0)) client.disconnect();
    vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
    delete (window as any).__apiClient;
  });

  // MF-I2: a missing association must never select the visible B by default.
  it.each([false, true])('MF-I2: ignores unlocated denial in client and reducer (parts=%s)', parts => {
    const { state, socket } = connected(host(), parts);
    chatSessionHost(state); activateChatSession(state, 'two');
    state.chatMessages = [{ content: 'authorized B' }]; state.chatMessage = 'B draft';
    for (const association of [{}, { sessionKey: '   ' }, { sessionKey: 'unknown' }, { messageId: 'unknown' }, { runId: 'unknown' }]) {
      for (const type of ['error', 'protocol.error'] as const) {
        socket.receive({ type, code: 'CHAT_SESSION_NOT_FOUND', error: 'missing', ...association });
        handleDirectAdapterEvent(state, { type, code: 'CHAT_SESSION_NOT_FOUND', error: 'missing', ...association });
      }
    }
    expect(state.chatMessages).toEqual([{ content: 'authorized B' }]);
    expect(state.chatMessage).toBe('B draft');
  });

  it.each([
    [false, 'key'], [false, 'message'], [false, 'run'],
    [true, 'key'], [true, 'message'], [true, 'run'],
  ] as const)('MF-I2: hidden A denial (parts=%s, association=%s) preserves B', async (parts, correlation) => {
    const { state, socket, client } = connected(host(), parts);
    const pendingA = client.sendChat('one', 'A', { idempotencyKey: 'message-A' }).catch(error => error);
    // Bind both the UI receiver and the transport run mapping.
    registerChatSend(state, 'message-A');
    socket.receive({ type: 'run.started', sessionKey: 'one', runId: 'old-run', messageId: 'other' });
    client.watchSession('one');
    const subscriptionId = socket.frames.at(-1)!.subscriptionId;
    let finishHistory!: (value: Response) => void;
    vi.spyOn(apiClient, 'fetchResponseWithAuth').mockImplementation(() => new Promise(resolve => { finishHistory = resolve; }));
    const historyA = loadChatHistory(state);
    const steerA = client.request('chat.steer', { sessionKey: 'one', message: 'adjust A' }).catch(error => error);
    const oldA = chatSessionHost(state);
    activateChatSession(state, 'two'); state.chatMessages = [{ content: 'authorized B' }]; state.chatMessage = 'B draft';
    state.refreshSessionsAfterChat.add('run-B'); client.watchSession('two');
    const pendingB = client.sendChat('two', 'B', { idempotencyKey: 'message-B' }).catch(error => error);
    const steerB = client.request('chat.steer', { sessionKey: 'two', message: 'adjust B' }).catch(error => error);
    const steerBFrame = socket.frames.at(-1)!;
    socket.receive({ type: 'error', code: 'CHAT_SESSION_NOT_FOUND', error: 'missing',
      ...(correlation === 'key' ? { sessionKey: 'one' } : correlation === 'message' ? { messageId: 'message-A' } : { runId: 'old-run' }) });
    expect(state.chatMessages).toEqual([{ content: 'authorized B' }]); expect(state.chatMessage).toBe('B draft');
    expect(state.refreshSessionsAfterChat.has('run-B')).toBe(true);
    expect(state.refreshSessionsAfterChat.has('old-run')).toBe(false);
    oldA.chatMessages = [{ content: 'late A' }];
    finishHistory(Response.json({ messages: [{ content: 'late A history' }] }));
    await historyA;
    socket.receive({ type: 'stream.snapshot', sessionKey: 'one',
      stream: { version: 1, streamEpoch: 'old', runId: 'old-run', turnId: 'turn', subscriptionId, fromSeq: 1, toSeq: 1 },
      snapshot: { version: 1, runId: 'old-run', attempt: 1, sequence: 1, phase: 'generating',
        parts: [{ messageId: 'assistant', part: { id: 'late', type: 'text', text: 'late A replay', source: 'fact', status: 'partial' } }] } });
    socket.receive({ type: 'complete', sessionKey: 'one', runId: 'old-run', finalContent: 'late A' });
    socket.receive({ type: 'run.started', sessionKey: 'two', runId: 'run-B', messageId: 'message-B' });
    socket.receive({ type: 'steer.result', requestId: steerBFrame.requestId, status: 'queued', runId: 'run-B' });
    await vi.advanceTimersByTimeAsync(100);
    await expect(pendingB).resolves.toBeUndefined();
    expect(await pendingA).toBeInstanceOf(Error);
    expect(await steerA).toBeInstanceOf(Error);
    expect(await steerB).toMatchObject({ runId: 'run-B' });
    expect(state.chatMessages).toEqual([{ content: 'authorized B' }]); expect(state.chatMessage).toBe('B draft');
    expect((client as any).watchedSessions.has('two')).toBe(true);
    activateChatSession(state, 'one'); expectCleared(state);
  });

  it('MF-I2: associates a new-session denial by message without denying another empty view', async () => {
    const { state, socket, client } = connected();
    chatSessionHost(state); activateChatSession(state, '');
    registerChatSend(state, 'new-A');
    const pendingA = client.sendChat(undefined, 'A', { idempotencyKey: 'new-A' }).catch(error => error);
    activateChatSession(state, ''); state.chatMessage = 'new B draft';
    socket.receive({ type: 'error', code: 'CHAT_SESSION_NOT_FOUND', error: 'missing', messageId: 'new-A' });
    expect(await pendingA).toBeInstanceOf(Error);
    expect(state.chatMessage).toBe('new B draft');
    const pendingB = client.sendChat(undefined, 'B', { idempotencyKey: 'new-B' }).catch(error => error);
    socket.receive({ type: 'run.started', sessionKey: 'allocated-B', runId: 'run-B', messageId: 'new-B' });
    await expect(pendingB).resolves.toBeUndefined();
  });

  it('MF-I2: reducer uses a known run even when the visible view has no run', () => {
    const state = host();
    chatSessionHost(state); activateChatSession(state, 'two'); state.chatMessage = 'B draft';
    handleDirectAdapterEvent(state, { type: 'error', code: 'CHAT_SESSION_NOT_FOUND', error: 'missing', runId: 'old-run' });
    expect(state.chatMessage).toBe('B draft');
    activateChatSession(state, 'one'); expectCleared(state);
  });

  it('MF-I2: explicit requested key takes precedence over a conflicting message identity', () => {
    const { state, socket } = connected();
    chatSessionHost(state); activateChatSession(state, 'two');
    state.chatMessage = 'B draft'; registerChatSend(state, 'message-B');
    socket.receive({ type: 'error', code: 'CHAT_SESSION_NOT_FOUND', error: 'missing', sessionKey: ' one ', messageId: 'message-B' });
    expect(state.chatMessage).toBe('B draft');
    activateChatSession(state, 'one'); expectCleared(state);
  });

  it('MF-I2: a delayed hidden HTTP history denial retains its request receiver', async () => {
    const { state, client } = connected();
    let finishHistory!: (value: Response) => void;
    vi.spyOn(apiClient, 'fetchResponseWithAuth').mockImplementation(() => new Promise(resolve => { finishHistory = resolve; }));
    const oldA = chatSessionHost(state);
    const historyA = loadChatHistory(state);
    activateChatSession(state, 'two'); state.chatMessages = [{ content: 'authorized B' }]; state.chatMessage = 'B draft';
    client.watchSession('two');
    finishHistory(Response.json({ code: 'CHAT_SESSION_NOT_FOUND', error: 'missing' }, { status: 404 }));
    await historyA;
    expect(state.chatMessages).toEqual([{ content: 'authorized B' }]); expect(state.chatMessage).toBe('B draft');
    expect((client as any).watchedSessions.has('two')).toBe(true);
    oldA.chatMessages = [{ content: 'late A' }];
    activateChatSession(state, 'one'); expectCleared(state);
  });

  it.each([403, 404, 401])('clears HTTP %s history denial and retains structured status/code', async status => {
    const { state, client } = connected();
    const code = status === 403 ? 'CHAT_FORBIDDEN' : 'CHAT_SESSION_NOT_FOUND';
    vi.spyOn(apiClient, 'fetchResponseWithAuth').mockImplementation(async () => Response.json({ error: 'denied', code }, { status }));
    await expect(client.request('chat.history', { sessionKey: 'one' })).rejects.toMatchObject({ status, code });
    await loadChatHistory(state);
    expectCleared(state);
    expect(state.lastError).toContain(status === 401 ? '登录已失效' : status === 403 ? '无权使用聊天' : '不可见');
  });

  it.each(['CHAT_FORBIDDEN', 'CHAT_SESSION_NOT_FOUND'])('blocks delayed history, stream and admission after WS %s', async code => {
    const { state, socket } = connected();
    let complete!: (value: Response) => void;
    vi.spyOn(apiClient, 'fetchResponseWithAuth').mockImplementation(() => new Promise(resolve => { complete = resolve; }));
    const pending = loadChatHistory(state);
    handleDirectAdapterEvent(state, { type: 'text_delta', sessionKey: 'one', runId: 'old-run', delta: 'late stream' });
    socket.receive({ type: 'error', code, error: 'denied', sessionKey: 'one' });
    expectCleared(state);
    complete(Response.json({ messages: [{ content: 'late history' }] }));
    await pending;
    socket.receive({ type: 'run.started', sessionKey: 'one', runId: 'old-run' });
    socket.receive({ type: 'complete', sessionKey: 'one', runId: 'old-run', finalContent: 'late completion' });
    await vi.advanceTimersByTimeAsync(100);
    expectCleared(state);
    await sendChatMessage(state, 'blocked send');
    expect(socket.frames.some(frame => frame.type === 'chat.send')).toBe(false);
  });

  it('a global denial clears hidden sessions; a 404 preserves unrelated views', () => {
    const { state, socket } = connected();
    const hidden = chatSessionHost(state);
    activateChatSession(state, 'two'); state.chatMessages = [{ content: 'other view' }];
    socket.receive({ type: 'error', code: 'CHAT_SESSION_NOT_FOUND', error: 'missing', sessionKey: 'one' });
    expect(state.chatMessages).toEqual([{ content: 'other view' }]);
    activateChatSession(state, 'one'); expectCleared(state);
    hidden.chatMessages = [{ content: 'late hidden write' }];
    expect(state.chatMessages).toEqual([]);
    activateChatSession(state, 'two');
    socket.receive({ type: 'error', code: 'CHAT_FORBIDDEN', error: 'denied', sessionKey: 'one' });
    expectCleared(state);
    activateChatSession(state, 'one'); expectCleared(state);
    activateChatSession(state, '');
    expect(state.lastError).toBe('无权使用聊天，请联系管理员。');
    expectCleared(state);
  });

  it('rejects the matching pending send on 404 while preserving another acknowledgement', async () => {
    const { state, client, socket } = connected();
    const first = client.sendChat('one', 'first', { idempotencyKey: 'first' }).catch(error => error);
    const second = client.sendChat('two', 'second', { idempotencyKey: 'second' });
    socket.receive({ type: 'error', code: 'CHAT_SESSION_NOT_FOUND', error: 'missing', sessionKey: 'one', messageId: 'first' });
    expect(await first).toMatchObject({ code: 'CHAT_SESSION_NOT_FOUND' });
    socket.receive({ type: 'run.started', sessionKey: 'two', messageId: 'second', runId: 'second-run' });
    await expect(second).resolves.toBeUndefined(); expectCleared(state);
  });

  it('rejects all pending sends and an unknown steer on chat revocation but keeps cancel available', async () => {
    const { client, socket } = connected();
    const sent = client.sendChat(undefined, 'new session').catch(error => error);
    const steer = client.request('chat.steer', { sessionKey: 'one', message: 'adjust' }).catch(error => error);
    socket.receive({ type: 'error', code: 'CHAT_FORBIDDEN', error: 'denied' });
    expect(await sent).toMatchObject({ code: 'CHAT_FORBIDDEN' });
    expect(await steer).toMatchObject({ message: expect.stringContaining('未自动重试') });
    await expect(client.request('chat.steer', { sessionKey: 'one', message: 'new adjustment' })).rejects.toThrow('指令未发送');
    expect(client.cancelChat('old-run', 'one')).toBe(true);
    expect(socket.frames.at(-1)).toMatchObject({ type: 'chat.cancel' });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(socket.frames.filter(frame => frame.type === 'chat.send')).toHaveLength(1);
  });

  it('ignores a delayed send resolution after denial, including its queued follow-up', async () => {
    const state = host();
    let accept!: () => void;
    state.client = { request: vi.fn(() => new Promise<void>(resolve => { accept = resolve; })) } as any;
    const sending = sendChatMessage(state, 'pending question');
    handleDirectAdapterEvent(state, { type: 'error', code: 'CHAT_FORBIDDEN', error: 'denied' });
    accept();
    expect(await sending).toBeNull(); expectCleared(state);
  });

  it('a rejected older history page clears the previously visible transcript without publishing partial pages', async () => {
    const { state } = connected();
    vi.spyOn(apiClient, 'fetchResponseWithAuth')
      .mockResolvedValueOnce(Response.json({ messages: [{ content: 'partial private page' }], nextBefore: 20 }))
      .mockResolvedValueOnce(Response.json({ code: 'CHAT_SESSION_NOT_FOUND' }, { status: 404 }));
    await loadChatHistory(state); expectCleared(state);
  });

  it('replaces parts subscriptions after reauthorization and drops the revoked stream cursor', async () => {
    const { state, client, socket } = connected(host(), true);
    client.watchSession('one');
    const subscriptionId = socket.frames.at(-1)!.subscriptionId;
    const stream = { version: 1, streamEpoch: 'old', runId: 'old-run', turnId: 'turn', subscriptionId, fromSeq: 1, toSeq: 1 };
    const snapshot = { type: 'stream.snapshot', sessionKey: 'one', stream,
      snapshot: { version: 1, runId: 'old-run', attempt: 1, sequence: 1, phase: 'generating',
        parts: [{ messageId: 'assistant', part: { id: 'private', type: 'text', text: 'private parts', source: 'fact', status: 'partial' } }] } };
    socket.receive(snapshot);
    expect(state.chatStream).toBe('private parts');
    socket.receive({ type: 'error', code: 'CHAT_FORBIDDEN', error: 'denied' });
    expectCleared(state);
    vi.spyOn(apiClient, 'fetchResponseWithAuth').mockResolvedValue(Response.json({ messages: [] }));
    await loadChatHistory(state);
    const watch = socket.frames.at(-1)!;
    expect(watch.type).toBe('chat.watch'); expect(watch.subscriptionId).not.toBe(subscriptionId);
    expect(watch.cursor).toBeUndefined();
    socket.receive(snapshot); await vi.advanceTimersByTimeAsync(100); expectCleared(state);
  });

  it.each(['CHAT_FORBIDDEN', 'CHAT_SESSION_NOT_FOUND'])('invalidates explicit retry identities after %s', async code => {
    const { client, socket } = connected();
    const result = client.sendChat('one', 'unknown', { idempotencyKey: 'unknown' }).catch(error => error);
    await vi.advanceTimersByTimeAsync(60_000);
    const error = await result as ChatAcceptanceTimeoutError;
    socket.receive({ type: 'error', code, error: 'denied', sessionKey: 'one' });
    await expect(error.retry()).rejects.toThrow('重试资格已失效');
    expect(socket.frames.filter(frame => frame.type === 'chat.send')).toHaveLength(1);
  });

  it('only fresh authorized history restores observation and never revives the denied run', async () => {
    const { state, client, socket } = connected();
    client.watchSession('one');
    socket.receive({ type: 'run.started', sessionKey: 'one', runId: 'old-run' });
    socket.receive({ type: 'error', code: 'CHAT_FORBIDDEN', error: 'denied' });
    client.watchSession('one');
    expect(socket.frames.filter(frame => frame.type === 'chat.watch')).toHaveLength(1);
    vi.spyOn(apiClient, 'fetchResponseWithAuth').mockResolvedValue(Response.json({ messages: [{ role: 'assistant', content: 'authorized saved history' }] }));
    await loadChatHistory(state);
    expect(state.chatMessages).toEqual([{ role: 'assistant', content: 'authorized saved history' }]);
    expect(state.chatRunId).toBeNull();
    expect(socket.frames.filter(frame => frame.type === 'chat.watch')).toHaveLength(2);
    socket.receive({ type: 'run.started', sessionKey: 'one', runId: 'old-run' });
    expect(state.chatRunId).toBeNull();
    expect(socket.frames.some(frame => frame.type === 'chat.send')).toBe(false);
  });

  it('preserves existing content on HTTP 503 and reports a recoverable error', async () => {
    const { state } = connected();
    vi.spyOn(apiClient, 'fetchResponseWithAuth').mockResolvedValue(Response.json({ error: 'unavailable' }, { status: 503 }));
    await loadChatHistory(state);
    expect(state.chatMessages).toEqual([{ role: 'assistant', content: 'private history' }]);
    expect(state.chatStream).toBe('private stream');
    expect(state.lastError).toContain('503'); expect(state.chatLoading).toBe(false);
  });

  it('1013 ends pending acknowledgement, preserves display and reconnects with observation only', async () => {
    const { state, client, socket, changes } = connected();
    client.watchSession('one');
    const result = client.sendChat('one', 'unknown').catch(error => error);
    socket.closeWith(1013);
    expect(await result).toBeInstanceOf(ChatAcceptanceTimeoutError);
    expect(changes).toHaveBeenLastCalledWith('service_unavailable');
    expect(localStorage.getItem('token')).toBe('credential-A');
    expect(state.chatStream).toBe('private stream');
    await vi.advanceTimersByTimeAsync(1_000);
    const next = Socket.instances.at(-1)!; next.onopen?.(); next.receive({ type: 'auth_ok' });
    expect(next.frames).toContainEqual({ type: 'chat.watch', sessionKey: 'one' });
    expect(next.frames.some(frame => frame.type === 'chat.send' || frame.type === 'chat.steer')).toBe(false);
  });

  it('4001 clears expired visible/hidden content and blocks old sockets, reads and retry closures', async () => {
    const { state, client, socket, changes } = connected();
    const result = client.sendChat('one', 'unknown').catch(error => error);
    await vi.advanceTimersByTimeAsync(60_000);
    const retry = await result as ChatAcceptanceTimeoutError;
    const old = chatSessionHost(state);
    activateChatSession(state, 'two'); state.chatMessages = [{ content: 'hidden private' }];
    socket.closeWith(4001); clearExpiredChatState(state);
    expectCleared(state);
    expect(changes).toHaveBeenLastCalledWith('auth_failed');
    old.chatMessages = [{ content: 'late private' }];
    activateChatSession(state, 'one'); expectCleared(state);
    socket.receive({ type: 'text_delta', delta: 'late' });
    await expect(retry.retry()).rejects.toThrow('重试资格已失效');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(Socket.instances).toHaveLength(1); expectCleared(state);
  });

  it('new credentials require a new connection and cannot replay old unknown sends', async () => {
    const { client, socket } = connected();
    const result = client.sendChat('one', 'unknown').catch(error => error);
    await vi.advanceTimersByTimeAsync(60_000);
    const retry = await result as ChatAcceptanceTimeoutError;
    apiClient.setToken('credential-B');
    await expect(retry.retry()).rejects.toThrow('重试资格已失效');
    await expect(client.sendChat('one', 'new')).rejects.toThrow('建立新连接');
    socket.closeWith(1013);
    await vi.advanceTimersByTimeAsync(1_000);
    const next = Socket.instances.at(-1)!; next.onopen?.(); next.receive({ type: 'auth_ok' });
    expect(next.frames.filter(frame => frame.type === 'chat.send')).toHaveLength(0);
  });

  it('does not rebind an in-flight A send when credentials change immediately before a transient close', async () => {
    const { client, socket } = connected();
    const result = client.sendChat('one', 'unknown').catch(error => error);
    apiClient.setToken('credential-B'); socket.closeWith(1013);
    const error = await result as ChatAcceptanceTimeoutError;
    await vi.advanceTimersByTimeAsync(1_000);
    const next = Socket.instances.at(-1)!; next.onopen?.(); next.receive({ type: 'auth_ok' });
    await expect(error.retry()).rejects.toThrow('重试资格已失效');
    expect(next.frames.some(frame => frame.type === 'chat.send')).toBe(false);
  });

  it('expiry of socket credential A preserves fresh credential B and restores observation without execution', async () => {
    const { client, socket, changes } = connected();
    client.watchSession('one');
    const result = client.sendChat('one', 'unknown').catch(error => error);
    apiClient.setToken('credential-B'); socket.closeWith(4001);
    expect(await result).toBeInstanceOf(Error);
    expect(changes).toHaveBeenLastCalledWith('credentials_changed');
    expect(localStorage.getItem('token')).toBe('credential-B');
    await vi.advanceTimersByTimeAsync(1_000);
    const next = Socket.instances.at(-1)!; next.onopen?.(); next.receive({ type: 'auth_ok' });
    expect(next.frames).toContainEqual(expect.objectContaining({ type: 'auth', token: 'credential-B' }));
    expect(next.frames).toContainEqual({ type: 'chat.watch', sessionKey: 'one' });
    expect(next.frames.some(frame => frame.type === 'chat.send')).toBe(false);
  });

  it('waits for an authenticated HTTP refresh after scheduled access expiry without issuing a background refresh', async () => {
    apiClient.setRefreshToken('refresh-A');
    const execute = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ token: 'credential-B', refreshToken: 'refresh-B' }))
      .mockResolvedValueOnce(Response.json([]));
    vi.stubGlobal('fetch', execute);
    const { client, socket, changes } = connected();
    client.watchSession('one');
    const pending = client.sendChat('one', 'unconfirmed').catch(error => error);

    socket.closeWith(4001, 'Access credential expired');
    expect(await pending).toBeInstanceOf(Error);
    expect(changes).toHaveBeenLastCalledWith('access_expired');
    expect(localStorage.getItem('refreshToken')).toBe('refresh-A');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(execute).not.toHaveBeenCalled();
    expect(Socket.instances).toHaveLength(1);

    expect((await apiClient.fetchResponseWithAuth('/api/auth/permissions')).status).toBe(200);
    expect(localStorage.getItem('refreshToken')).toBe('refresh-B');
    const next = Socket.instances.at(-1)!;
    expect(next).not.toBe(socket);
    next.onopen?.(); next.receive({ type: 'auth_ok' });
    expect(next.frames).toContainEqual(expect.objectContaining({ type: 'auth', token: 'credential-B' }));
    expect(next.frames).toContainEqual({ type: 'chat.watch', sessionKey: 'one' });
    expect(next.frames.some(frame => frame.type === 'chat.send')).toBe(false);
  });

  it('restores the expired socket after another tab rotates the shared credentials', () => {
    apiClient.setRefreshToken('refresh-A');
    const { socket, changes } = connected();
    socket.closeWith(4001, 'Access credential expired');
    localStorage.setItem('token', 'credential-B');
    localStorage.setItem('refreshToken', 'refresh-B');
    window.dispatchEvent(new StorageEvent('storage', { key: 'refreshToken', newValue: 'refresh-B' }));

    const next = Socket.instances.at(-1)!;
    expect(next).not.toBe(socket);
    next.onopen?.(); next.receive({ type: 'auth_ok' });
    expect(next.frames).toContainEqual(expect.objectContaining({ type: 'auth', token: 'credential-B' }));
    expect(changes).toHaveBeenLastCalledWith('connected');
  });

  it('auto-refreshes and reconnects seamlessly on access expiry when the user was recently active on a visible tab', async () => {
    apiClient.setRefreshToken('refresh-A');
    const execute = vi.fn().mockResolvedValueOnce(
      Response.json({ token: 'credential-B', refreshToken: 'refresh-B' }),
    );
    vi.stubGlobal('fetch', execute);
    const { client, socket, changes } = connected();
    client.watchSession('one');
    // Simulate real user interaction on a visible page before expiry.
    window.dispatchEvent(new Event('keydown'));
    const pending = client.sendChat('one', 'unconfirmed').catch(error => error);

    socket.closeWith(4001, 'Access credential expired');
    expect(await pending).toBeInstanceOf(Error);
    await vi.waitFor(() => expect(Socket.instances).toHaveLength(2));
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0][0]).toContain('/auth/refresh');
    expect(localStorage.getItem('refreshToken')).toBe('refresh-B');

    const next = Socket.instances.at(-1)!;
    expect(next).not.toBe(socket);
    next.onopen?.();
    next.receive({ type: 'auth_ok' });
    expect(next.frames).toContainEqual(expect.objectContaining({ type: 'auth', token: 'credential-B' }));
    expect(next.frames).toContainEqual({ type: 'chat.watch', sessionKey: 'one' });
    expect(next.frames.some(frame => frame.type === 'chat.send')).toBe(false);
    expect(changes).toHaveBeenLastCalledWith('connected');
    client.disconnect();
  });

  it('does not auto-refresh when the user has been idle past the active window or the tab is hidden', async () => {
    apiClient.setRefreshToken('refresh-A');
    const execute = vi.fn();
    vi.stubGlobal('fetch', execute);
    const { client, socket, changes } = connected();
    window.dispatchEvent(new Event('pointerdown'));
    // Move clock past the 10-minute active interaction window without ticking unrelated timers.
    vi.setSystemTime(Date.now() + 11 * 60_000);

    socket.closeWith(4001, 'Access credential expired');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(changes).toHaveBeenLastCalledWith('access_expired');
    expect(execute.mock.calls.filter(([url]) => String(url).includes('/auth/refresh'))).toHaveLength(0);
    expect(Socket.instances).toHaveLength(1);
    client.disconnect();
  });

  it('recovers from access_expired on explicit reconnect() or send-triggered ensureConnectedAfterAccessExpiry()', async () => {
    apiClient.setRefreshToken('refresh-A');
    const execute = vi.fn().mockResolvedValueOnce(
      Response.json({ token: 'credential-B', refreshToken: 'refresh-B' }),
    );
    vi.stubGlobal('fetch', execute);
    const { client, socket, changes } = connected();
    client.watchSession('one');
    socket.closeWith(4001, 'Access credential expired');
    expect(changes).toHaveBeenLastCalledWith('access_expired');
    expect(client.isAwaitingAccessRefresh()).toBe(true);

    // User triggers send while access_expired: refreshes once and waits for auth_ok.
    const reconnectPromise = client.ensureConnectedAfterAccessExpiry();
    await vi.waitFor(() => expect(Socket.instances).toHaveLength(2));
    expect(execute).toHaveBeenCalledTimes(1);
    const next = Socket.instances.at(-1)!;
    next.onopen?.();
    next.receive({ type: 'auth_ok' });
    expect(await reconnectPromise).toBe(true);
    expect(client.isConnected()).toBe(true);
    expect(client.isAwaitingAccessRefresh()).toBe(false);
    expect(changes).toHaveBeenLastCalledWith('connected');
    client.disconnect();
  });

  it('B-2: prevents tight auto-refresh loops on unauthenticated 4001 expiry and resolves concurrent waiters immediately on refresh failure', async () => {
    apiClient.setRefreshToken('refresh-A');
    const execute = vi.fn().mockRejectedValue(new Error('network offline'));
    vi.stubGlobal('fetch', execute);
    const { client, socket, changes } = connected();
    // Simulate a second unauthenticated close after an active refresh failed:
    socket.closeWith(4001, 'Access credential expired');
    expect(changes).toHaveBeenLastCalledWith('access_expired');

    // Two concurrent callers awaiting refresh failure must BOTH resolve false immediately (not 8s timeout).
    const first = client.ensureConnectedAfterAccessExpiry();
    const second = client.ensureConnectedAfterAccessExpiry();
    expect(await Promise.all([first, second])).toEqual([false, false]);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(changes).toHaveBeenLastCalledWith('access_expired');
    client.disconnect();
  });

  it('B-2: handleSendChat from access_expired preserves typed draft, waits for authorized history, and sends on refreshed socket', async () => {
    const { initChatClient } = await import('./direct-gateway.ts');
    const { handleSendChat } = await import('./app-chat.ts');
    localStorage.setItem('token', 'credential-A');
    localStorage.setItem('permissions', '["chat:view"]');
    apiClient.setRefreshToken('refresh-A');

    const execute = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/auth/refresh')) {
        return Response.json({ token: 'credential-B', refreshToken: 'refresh-B' });
      }
      if (url.includes('/chat/history')) {
        return Response.json({ messages: [], nextBefore: null });
      }
      if (url.includes('/agents')) return Response.json({ agents: [], defaultId: 'main' });
      if (url.includes('/sessions')) return Response.json({ ok: true, sessions: [], defaults: {} });
      return Response.json({});
    });
    vi.stubGlobal('fetch', execute);

    const host: Record<string, unknown> = {
      client: null,
      connected: false,
      sessionKey: 'one',
      basePath: '',
      hello: null,
      chatAvatarUrl: null,
      chatMessages: [{ role: 'assistant', content: 'old private message' }],
      chatToolMessages: [],
      chatStream: null,
      chatStreamStartedAt: null,
      chatMessage: '我刚打好的一段草稿',
      chatAttachments: [],
      chatDraftRevision: 1,
      chatQueue: [],
      chatRunId: null,
      chatSending: false,
      chatThinkingText: '',
      chatThinkingComplete: false,
      chatAccessDenied: false,
      lastError: null,
      connectionError: null,
      settings: { lastActiveSessionKey: '' },
      updateComplete: Promise.resolve(true),
      querySelector: () => null,
      refreshSessionsAfterChat: new Set<string>(),
      applySettings: vi.fn(),
      resetToolStream: vi.fn(),
      resetChatScroll: vi.fn(),
    };

    initChatClient(host);
    await vi.waitFor(() => expect(Socket.instances.length).toBeGreaterThanOrEqual(1));
    const initialSocket = Socket.instances.at(-1)!;
    initialSocket.onopen?.();
    initialSocket.receive({ type: 'auth_ok' });
    expect(host.connected).toBe(true);

    // Idle expiry clears server transcript but preserves the user's unsent draft.
    initialSocket.closeWith(4001, 'Access credential expired');
    expect(host.connected).toBe(false);
    expect(host.chatMessages).toEqual([]);
    expect(host.chatMessage).toBe('我刚打好的一段草稿');
    expect(host.chatAccessDenied).toBe(true);

    // User clicks Send / presses Enter while in access_expired.
    const sendPromise = handleSendChat(host as any);
    await vi.waitFor(() => expect(Socket.instances.length).toBeGreaterThanOrEqual(2));
    const refreshedSocket = Socket.instances.at(-1)!;
    refreshedSocket.onopen?.();
    refreshedSocket.receive({ type: 'auth_ok' });

    await vi.waitFor(() =>
      expect(refreshedSocket.frames).toContainEqual(
        expect.objectContaining({ type: 'chat.send', sessionKey: 'one', message: '我刚打好的一段草稿' }),
      ),
    );
    const sendFrame = refreshedSocket.frames.find((f) => f.type === 'chat.send')!;
    refreshedSocket.receive({ type: 'run.started', sessionKey: 'one', runId: 'run-new', messageId: sendFrame.messageId });
    await sendPromise;
    expect(host.chatAccessDenied).toBe(false);
    (host.client as any).disconnect();
  });

  it('B-2b: empty new conversation (sessionKey === "") recovers from access_expired when /api/sessions authorizes, without watching ""', async () => {
    const { initChatClient } = await import('./direct-gateway.ts');
    const { handleSendChat } = await import('./app-chat.ts');
    localStorage.setItem('token', 'credential-A');
    localStorage.setItem('permissions', '["chat:view"]');
    apiClient.setRefreshToken('refresh-A');

    const execute = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/auth/refresh')) {
        return Response.json({ token: 'credential-B', refreshToken: 'refresh-B' });
      }
      if (url.includes('/agents')) return Response.json({ agents: [], defaultId: 'main' });
      if (url.includes('/sessions')) return Response.json({ ok: true, sessions: [], defaults: {} });
      return Response.json({});
    });
    vi.stubGlobal('fetch', execute);

    const host: Record<string, unknown> = {
      client: null,
      connected: false,
      sessionKey: '',
      basePath: '',
      hello: null,
      chatAvatarUrl: null,
      chatMessages: [],
      chatToolMessages: [],
      chatStream: null,
      chatStreamStartedAt: null,
      chatMessage: '新对话里的第一条消息',
      chatAttachments: [],
      chatDraftRevision: 1,
      chatQueue: [],
      chatRunId: null,
      chatSending: false,
      chatThinkingText: '',
      chatThinkingComplete: false,
      chatAccessDenied: false,
      lastError: null,
      connectionError: null,
      settings: { lastActiveSessionKey: '' },
      updateComplete: Promise.resolve(true),
      querySelector: () => null,
      refreshSessionsAfterChat: new Set<string>(),
      applySettings: vi.fn(),
      resetToolStream: vi.fn(),
      resetChatScroll: vi.fn(),
    };

    initChatClient(host);
    await vi.waitFor(() => expect(Socket.instances.length).toBeGreaterThanOrEqual(1));
    const initialSocket = Socket.instances.at(-1)!;
    initialSocket.onopen?.();
    initialSocket.receive({ type: 'auth_ok' });

    initialSocket.closeWith(4001, 'Access credential expired');
    expect(host.chatAccessDenied).toBe(true);
    expect(host.chatMessage).toBe('新对话里的第一条消息');

    const sendPromise = handleSendChat(host as any);
    await vi.waitFor(() => expect(Socket.instances.length).toBeGreaterThanOrEqual(2));
    const refreshedSocket = Socket.instances.at(-1)!;
    refreshedSocket.onopen?.();
    refreshedSocket.receive({ type: 'auth_ok' });

    await vi.waitFor(() =>
      expect(refreshedSocket.frames).toContainEqual(
        expect.objectContaining({ type: 'chat.send', message: '新对话里的第一条消息' }),
      ),
    );
    expect(refreshedSocket.frames.some((f) => f.type === 'chat.watch' && f.sessionKey === '')).toBe(false);
    const sendFrame = refreshedSocket.frames.find((f) => f.type === 'chat.send')!;
    refreshedSocket.receive({ type: 'session.created', sessionKey: 'new-sess-1', messageId: sendFrame.messageId });
    refreshedSocket.receive({ type: 'run.started', sessionKey: 'new-sess-1', runId: 'run-new-1', messageId: sendFrame.messageId });
    await sendPromise;
    expect(host.chatAccessDenied).toBe(false);
    expect(host.lastError).toBeNull();
    (host.client as any).disconnect();
  });

  it('B-2b: empty new conversation stays denied and does not send when /api/sessions returns 403 CHAT_FORBIDDEN', async () => {
    const { initChatClient } = await import('./direct-gateway.ts');
    const { handleSendChat } = await import('./app-chat.ts');
    localStorage.setItem('token', 'credential-A');
    localStorage.setItem('permissions', '["chat:view"]');
    apiClient.setRefreshToken('refresh-A');

    const execute = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/auth/refresh')) {
        return Response.json({ token: 'credential-B', refreshToken: 'refresh-B' });
      }
      if (url.includes('/agents')) return Response.json({ agents: [], defaultId: 'main' });
      if (url.includes('/sessions')) {
        return new Response(JSON.stringify({ code: 'CHAT_FORBIDDEN', error: 'Forbidden' }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        });
      }
      return Response.json({});
    });
    vi.stubGlobal('fetch', execute);

    const host: Record<string, unknown> = {
      client: null,
      connected: false,
      sessionKey: '',
      basePath: '',
      hello: null,
      chatAvatarUrl: null,
      chatMessages: [],
      chatToolMessages: [],
      chatStream: null,
      chatStreamStartedAt: null,
      chatMessage: '不应发出的消息',
      chatAttachments: [],
      chatDraftRevision: 1,
      chatQueue: [],
      chatRunId: null,
      chatSending: false,
      chatThinkingText: '',
      chatThinkingComplete: false,
      chatAccessDenied: false,
      lastError: null,
      connectionError: null,
      settings: { lastActiveSessionKey: '' },
      updateComplete: Promise.resolve(true),
      querySelector: () => null,
      refreshSessionsAfterChat: new Set<string>(),
      applySettings: vi.fn(),
      resetToolStream: vi.fn(),
      resetChatScroll: vi.fn(),
    };

    initChatClient(host);
    await vi.waitFor(() => expect(Socket.instances.length).toBeGreaterThanOrEqual(1));
    const initialSocket = Socket.instances.at(-1)!;
    initialSocket.onopen?.();
    initialSocket.receive({ type: 'auth_ok' });

    initialSocket.closeWith(4001, 'Access credential expired');
    expect(host.chatAccessDenied).toBe(true);

    const sendPromise = handleSendChat(host as any);
    await vi.waitFor(() => expect(Socket.instances.length).toBeGreaterThanOrEqual(2));
    const refreshedSocket = Socket.instances.at(-1)!;
    refreshedSocket.onopen?.();
    refreshedSocket.receive({ type: 'auth_ok' });
    await sendPromise;

    expect(host.chatAccessDenied).toBe(true);
    expect(host.lastError).toBe('无权使用聊天，请联系管理员。');
    expect(refreshedSocket.frames.some((f) => f.type === 'chat.send')).toBe(false);
    (host.client as any).disconnect();
  });

  it('B-2b: handleSendChat pressed immediately after auth_ok (connected=true, chatAccessDenied=true) verifies access and sends', async () => {
    const { initChatClient } = await import('./direct-gateway.ts');
    const { handleSendChat } = await import('./app-chat.ts');
    localStorage.setItem('token', 'credential-A');
    localStorage.setItem('permissions', '["chat:view"]');
    apiClient.setRefreshToken('refresh-A');

    const execute = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/chat/history')) {
        return Response.json({ messages: [], nextBefore: null });
      }
      if (url.includes('/agents')) return Response.json({ agents: [], defaultId: 'main' });
      if (url.includes('/sessions')) return Response.json({ ok: true, sessions: [], defaults: {} });
      return Response.json({});
    });
    vi.stubGlobal('fetch', execute);

    const host: Record<string, unknown> = {
      client: null,
      connected: false,
      sessionKey: 'one',
      basePath: '',
      hello: null,
      chatAvatarUrl: null,
      chatMessages: [],
      chatToolMessages: [],
      chatStream: null,
      chatStreamStartedAt: null,
      chatMessage: '刚重连完成立刻回车',
      chatAttachments: [],
      chatDraftRevision: 1,
      chatQueue: [],
      chatRunId: null,
      chatSending: false,
      chatThinkingText: '',
      chatThinkingComplete: false,
      chatAccessDenied: false,
      lastError: null,
      connectionError: null,
      settings: { lastActiveSessionKey: '' },
      updateComplete: Promise.resolve(true),
      querySelector: () => null,
      refreshSessionsAfterChat: new Set<string>(),
      applySettings: vi.fn(),
      resetToolStream: vi.fn(),
      resetChatScroll: vi.fn(),
    };

    initChatClient(host);
    await vi.waitFor(() => expect(Socket.instances.length).toBeGreaterThanOrEqual(1));
    const socket = Socket.instances.at(-1)!;
    socket.onopen?.();
    socket.receive({ type: 'auth_ok' });

    // Simulate the post-auth_ok window before loadState() reaches loadChatHistory.
    denyChatSessions(host, '连接凭证已更新，正在刷新。', true, { preserveDraft: true });
    expect(host.connected).toBe(true);
    expect(host.chatAccessDenied).toBe(true);

    const sendPromise = handleSendChat(host as any);
    await vi.waitFor(() =>
      expect(socket.frames).toContainEqual(
        expect.objectContaining({ type: 'chat.send', sessionKey: 'one', message: '刚重连完成立刻回车' }),
      ),
    );
    const sendFrame = socket.frames.find((f) => f.type === 'chat.send')!;
    socket.receive({ type: 'run.started', sessionKey: 'one', runId: 'run-post-auth', messageId: sendFrame.messageId });
    await sendPromise;
    expect(host.chatAccessDenied).toBe(false);
    (host.client as any).disconnect();
  });
});
