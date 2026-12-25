// MAX-684 contract substitutes: these tests do not exercise server authorization.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../../api/index.ts';
import { activateChatSession, chatSessionHost, denyChatSessions, registerChatSend } from './chat-session-state.ts';
import { ChatAcceptanceTimeoutError, DirectGatewayClient, clearExpiredChatState, handleDirectAdapterEvent, initChatClient } from './direct-gateway.ts';
import { handleSendChat } from './app-chat.ts';
import { loadChatHistory, sendChatMessage } from './controllers/chat.ts';
import { MockWebSocket, makeChatHost } from '../../testing/test-harness.ts';

function host(): any {
  return makeChatHost({
    sessionKey: 'one',
    chatMessages: [{ role: 'assistant', content: 'private history' }],
    chatMessage: 'private draft',
    chatQueue: [{ id: 'queued', text: 'queued', createdAt: 0 }],
    chatSending: true, chatRunId: 'old-run', chatStream: 'private stream', chatStreamStartedAt: 1,
    chatThinkingText: 'private reasoning', chatThinkingComplete: true,
    chatToolMessages: [{ content: 'private tool' }], chatStreamSegments: [{ text: 'private segment' }],
    toolStreamById: new Map([['tool', {}]]), toolStreamOrder: ['tool'],
    chatMessageProjection: { parts: ['private projection'] }, chatSideResult: { text: 'private result' },
    sidebarOpen: true, sidebarContent: 'private detail',
    refreshSessionsAfterChat: new Set(['old-run']), settings: {},
  });
}

function appHost(overrides: Record<string, unknown> = {}): any {
  return makeChatHost({
    connected: false, sessionKey: 'one', chatDraftRevision: 1, chatAccessDenied: false,
    updateComplete: Promise.resolve(true), querySelector: () => null,
    applySettings: vi.fn(), resetToolStream: vi.fn(), resetChatScroll: vi.fn(),
    ...overrides,
  });
}

function expectCleared(state: ReturnType<typeof host>) {
  expect(state).toMatchObject({
    chatMessages: [], chatStream: null, chatRunId: null, chatThinkingText: '',
    chatToolMessages: [], chatStreamSegments: [], chatMessageProjection: null,
    chatSideResult: null, sidebarContent: null, chatQueue: [], chatSending: false, chatLoading: false,
  });
  expect(state.toolStreamById.size).toBe(0);
}

const makePartsSnap = (sessionKey: string, subscriptionId: unknown, text: string) => ({
  type: 'stream.snapshot', sessionKey,
  stream: { version: 1, streamEpoch: 'old', runId: 'old-run', turnId: 'turn', subscriptionId, fromSeq: 1, toSeq: 1 },
  snapshot: {
    version: 1, runId: 'old-run', attempt: 1, sequence: 1, phase: 'generating',
    parts: [{ messageId: 'assistant', part: { id: 'p', type: 'text', text, source: 'fact', status: 'partial' } }],
  },
});

describe('MAX-684 denied chat state and credential recovery', () => {
  const clients: DirectGatewayClient[] = [];
  function connected(state = host(), parts = false) {
    const changes = vi.fn();
    const client = new DirectGatewayClient({ onEvent: e => handleDirectAdapterEvent(state, e), onStateChange: changes });
    clients.push(client); state.client = client;
    client.connect();
    const socket = MockWebSocket.instances.at(-1)!;
    socket.onopen?.(new Event('open'));
    socket.receive({ type: 'auth_ok', capabilities: parts ? ['parts-stream-v1'] : [] });
    return { state, client, socket, changes };
  }

  async function initAppSocket(h: Record<string, unknown>) {
    initChatClient(h);
    await vi.waitFor(() => expect(MockWebSocket.instances.length).toBeGreaterThanOrEqual(1));
    const sock = MockWebSocket.instances.at(-1)!;
    sock.onopen?.(new Event('open'));
    sock.receive({ type: 'auth_ok' });
    return sock;
  }

  beforeEach(() => {
    vi.useFakeTimers(); vi.spyOn(Math, 'random').mockReturnValue(1);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('WebSocket', MockWebSocket); MockWebSocket.instances = [];
    localStorage.clear(); sessionStorage.clear(); apiClient.setToken('credential-A');
    (window as any).__apiClient = apiClient;
  });
  afterEach(() => {
    for (const client of clients.splice(0)) client.disconnect();
    vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
    delete (window as any).__apiClient;
  });

  it.each([false, true])('MF-I2: ignores unlocated denial in client and reducer (parts=%s)', parts => {
    const { state, socket } = connected(host(), parts);
    chatSessionHost(state); activateChatSession(state, 'two');
    state.chatMessages = [{ content: 'authorized B' }]; state.chatMessage = 'B draft';
    for (const assoc of [{}, { sessionKey: '   ' }, { sessionKey: 'unknown' }, { messageId: 'unknown' }, { runId: 'unknown' }]) {
      for (const type of ['error', 'protocol.error'] as const) {
        socket.receive({ type, code: 'CHAT_SESSION_NOT_FOUND', error: 'missing', ...assoc });
        handleDirectAdapterEvent(state, { type, code: 'CHAT_SESSION_NOT_FOUND', error: 'missing', ...assoc });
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
    const pendingA = client.sendChat('one', 'A', { idempotencyKey: 'message-A' }).catch(e => e);
    registerChatSend(state, 'message-A');
    socket.receive({ type: 'run.started', sessionKey: 'one', runId: 'old-run', messageId: 'other' });
    client.watchSession('one');
    const subId = socket.frames.at(-1)!.subscriptionId;
    let finishHistory!: (v: Response) => void;
    vi.spyOn(apiClient, 'fetchResponseWithAuth').mockImplementation(() => new Promise(r => { finishHistory = r; }));
    const historyA = loadChatHistory(state);
    const steerA = client.request('chat.steer', { sessionKey: 'one', message: 'adjust A' }).catch(e => e);
    const oldA = chatSessionHost(state);
    activateChatSession(state, 'two'); state.chatMessages = [{ content: 'authorized B' }]; state.chatMessage = 'B draft';
    state.refreshSessionsAfterChat.add('run-B'); client.watchSession('two');
    const pendingB = client.sendChat('two', 'B', { idempotencyKey: 'message-B' }).catch(e => e);
    const steerB = client.request('chat.steer', { sessionKey: 'two', message: 'adjust B' }).catch(e => e);
    const steerBFrame = socket.frames.at(-1)!;
    socket.receive({
      type: 'error', code: 'CHAT_SESSION_NOT_FOUND', error: 'missing',
      ...(correlation === 'key' ? { sessionKey: 'one' } : correlation === 'message' ? { messageId: 'message-A' } : { runId: 'old-run' }),
    });
    expect(state.chatMessages).toEqual([{ content: 'authorized B' }]); expect(state.chatMessage).toBe('B draft');
    expect(state.refreshSessionsAfterChat.has('run-B')).toBe(true);
    expect(state.refreshSessionsAfterChat.has('old-run')).toBe(false);
    oldA.chatMessages = [{ content: 'late A' }];
    finishHistory(Response.json({ messages: [{ content: 'late A history' }] }));
    await historyA;
    socket.receive(makePartsSnap('one', subId, 'late A replay'));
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

  it('MF-I2: associates new-session, run, key-precedence, and delayed HTTP history denials accurately', async () => {
    // New-session denial by message
    const c1 = connected();
    chatSessionHost(c1.state); activateChatSession(c1.state, '');
    registerChatSend(c1.state, 'new-A');
    const pendingA = c1.client.sendChat(undefined, 'A', { idempotencyKey: 'new-A' }).catch(e => e);
    activateChatSession(c1.state, ''); c1.state.chatMessage = 'new B draft';
    c1.socket.receive({ type: 'error', code: 'CHAT_SESSION_NOT_FOUND', error: 'missing', messageId: 'new-A' });
    expect(await pendingA).toBeInstanceOf(Error);
    expect(c1.state.chatMessage).toBe('new B draft');
    const pendingB = c1.client.sendChat(undefined, 'B', { idempotencyKey: 'new-B' }).catch(e => e);
    c1.socket.receive({ type: 'run.started', sessionKey: 'allocated-B', runId: 'run-B', messageId: 'new-B' });
    await expect(pendingB).resolves.toBeUndefined();

    // Known run in hidden session
    const s2 = host();
    chatSessionHost(s2); activateChatSession(s2, 'two'); s2.chatMessage = 'B draft';
    handleDirectAdapterEvent(s2, { type: 'error', code: 'CHAT_SESSION_NOT_FOUND', error: 'missing', runId: 'old-run' });
    expect(s2.chatMessage).toBe('B draft');
    activateChatSession(s2, 'one'); expectCleared(s2);

    // Explicit requested key takes precedence over conflicting messageId
    const c3 = connected();
    chatSessionHost(c3.state); activateChatSession(c3.state, 'two');
    c3.state.chatMessage = 'B draft'; registerChatSend(c3.state, 'message-B');
    c3.socket.receive({ type: 'error', code: 'CHAT_SESSION_NOT_FOUND', error: 'missing', sessionKey: ' one ', messageId: 'message-B' });
    expect(c3.state.chatMessage).toBe('B draft');
    activateChatSession(c3.state, 'one'); expectCleared(c3.state);

    // Delayed hidden HTTP history denial retains its request receiver
    const c4 = connected();
    let finish!: (v: Response) => void;
    vi.spyOn(apiClient, 'fetchResponseWithAuth').mockImplementation(() => new Promise(r => { finish = r; }));
    const oldA = chatSessionHost(c4.state);
    const historyA = loadChatHistory(c4.state);
    activateChatSession(c4.state, 'two'); c4.state.chatMessages = [{ content: 'authorized B' }]; c4.state.chatMessage = 'B draft';
    c4.client.watchSession('two');
    finish(Response.json({ code: 'CHAT_SESSION_NOT_FOUND', error: 'missing' }, { status: 404 }));
    await historyA;
    expect(c4.state.chatMessages).toEqual([{ content: 'authorized B' }]); expect(c4.state.chatMessage).toBe('B draft');
    expect((c4.client as any).watchedSessions.has('two')).toBe(true);
    oldA.chatMessages = [{ content: 'late A' }];
    activateChatSession(c4.state, 'one'); expectCleared(c4.state);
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

  it.each(['CHAT_FORBIDDEN', 'CHAT_SESSION_NOT_FOUND'])('blocks delayed history/stream/admission and invalidates retry after WS %s', async code => {
    const { state, socket } = connected();
    let complete!: (v: Response) => void;
    vi.spyOn(apiClient, 'fetchResponseWithAuth').mockImplementation(() => new Promise(r => { complete = r; }));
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
    expect(socket.frames.some(f => f.type === 'chat.send')).toBe(false);

    // Explicit retry identity invalidated
    const c2 = connected();
    const res = c2.client.sendChat('one', 'unknown', { idempotencyKey: 'unknown' }).catch(e => e);
    await vi.advanceTimersByTimeAsync(60_000);
    const err = await res as ChatAcceptanceTimeoutError;
    c2.socket.receive({ type: 'error', code, error: 'denied', sessionKey: 'one' });
    await expect(err.retry()).rejects.toThrow('重试资格已失效');
    expect(c2.socket.frames.filter(f => f.type === 'chat.send')).toHaveLength(1);
  });

  it('handles global vs 404 denial scopes, pending send/steer revocation, partial history rejection, parts cursor reset, and fresh history recovery', async () => {
    // Global denial clears hidden sessions; 404 preserves unrelated views
    const c1 = connected();
    const hidden = chatSessionHost(c1.state);
    activateChatSession(c1.state, 'two'); c1.state.chatMessages = [{ content: 'other view' }];
    c1.socket.receive({ type: 'error', code: 'CHAT_SESSION_NOT_FOUND', error: 'missing', sessionKey: 'one' });
    expect(c1.state.chatMessages).toEqual([{ content: 'other view' }]);
    activateChatSession(c1.state, 'one'); expectCleared(c1.state);
    hidden.chatMessages = [{ content: 'late hidden write' }]; expect(c1.state.chatMessages).toEqual([]);
    activateChatSession(c1.state, 'two');
    c1.socket.receive({ type: 'error', code: 'CHAT_FORBIDDEN', error: 'denied', sessionKey: 'one' });
    expectCleared(c1.state);
    activateChatSession(c1.state, 'one'); expectCleared(c1.state);
    activateChatSession(c1.state, '');
    expect(c1.state.lastError).toBe('无权使用聊天，请联系管理员。'); expectCleared(c1.state);

    // 404 rejects matching pending send only
    const c2 = connected();
    const first = c2.client.sendChat('one', 'first', { idempotencyKey: 'first' }).catch(e => e);
    const second = c2.client.sendChat('two', 'second', { idempotencyKey: 'second' });
    c2.socket.receive({ type: 'error', code: 'CHAT_SESSION_NOT_FOUND', error: 'missing', sessionKey: 'one', messageId: 'first' });
    expect(await first).toMatchObject({ code: 'CHAT_SESSION_NOT_FOUND' });
    c2.socket.receive({ type: 'run.started', sessionKey: 'two', messageId: 'second', runId: 'second-run' });
    await expect(second).resolves.toBeUndefined(); expectCleared(c2.state);

    // Revocation rejects sends & steers but keeps cancel available
    const c3 = connected();
    const sent = c3.client.sendChat(undefined, 'new session').catch(e => e);
    const steer = c3.client.request('chat.steer', { sessionKey: 'one', message: 'adjust' }).catch(e => e);
    c3.socket.receive({ type: 'error', code: 'CHAT_FORBIDDEN', error: 'denied' });
    expect(await sent).toMatchObject({ code: 'CHAT_FORBIDDEN' });
    expect(await steer).toMatchObject({ message: expect.stringContaining('未自动重试') });
    await expect(c3.client.request('chat.steer', { sessionKey: 'one', message: 'new adjustment' })).rejects.toThrow('指令未发送');
    expect(c3.client.cancelChat('old-run', 'one')).toBe(true);
    expect(c3.socket.frames.at(-1)).toMatchObject({ type: 'chat.cancel' });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(c3.socket.frames.filter(f => f.type === 'chat.send')).toHaveLength(1);

    // Delayed send resolution after denial ignored
    const s4 = host();
    let accept!: () => void;
    s4.client = { request: vi.fn(() => new Promise<void>(r => { accept = r; })) } as any;
    const sending = sendChatMessage(s4, 'pending question');
    handleDirectAdapterEvent(s4, { type: 'error', code: 'CHAT_FORBIDDEN', error: 'denied' });
    accept();
    expect(await sending).toBeNull(); expectCleared(s4);

    // Rejected older history page clears transcript without partial publish
    const c5 = connected();
    vi.spyOn(apiClient, 'fetchResponseWithAuth')
      .mockResolvedValueOnce(Response.json({ messages: [{ content: 'partial private page' }], nextBefore: 20 }))
      .mockResolvedValueOnce(Response.json({ code: 'CHAT_SESSION_NOT_FOUND' }, { status: 404 }));
    await loadChatHistory(c5.state); expectCleared(c5.state);

    // Parts subscription replaced after reauth and revoked cursor dropped
    const c6 = connected(host(), true);
    c6.client.watchSession('one');
    const subId = c6.socket.frames.at(-1)!.subscriptionId;
    const snap = makePartsSnap('one', subId, 'private parts');
    c6.socket.receive(snap);
    expect(c6.state.chatStream).toBe('private parts');
    c6.socket.receive({ type: 'error', code: 'CHAT_FORBIDDEN', error: 'denied' });
    expectCleared(c6.state);
    vi.spyOn(apiClient, 'fetchResponseWithAuth').mockResolvedValue(Response.json({ messages: [] }));
    await loadChatHistory(c6.state);
    const watch = c6.socket.frames.at(-1)!;
    expect(watch.type).toBe('chat.watch'); expect(watch.subscriptionId).not.toBe(subId); expect(watch.cursor).toBeUndefined();
    c6.socket.receive(snap); await vi.advanceTimersByTimeAsync(100); expectCleared(c6.state);

    // Fresh authorized history restores observation without reviving denied run
    const c7 = connected();
    c7.client.watchSession('one');
    c7.socket.receive({ type: 'run.started', sessionKey: 'one', runId: 'old-run' });
    c7.socket.receive({ type: 'error', code: 'CHAT_FORBIDDEN', error: 'denied' });
    c7.client.watchSession('one');
    expect(c7.socket.frames.filter(f => f.type === 'chat.watch')).toHaveLength(1);
    vi.spyOn(apiClient, 'fetchResponseWithAuth').mockResolvedValue(Response.json({ messages: [{ role: 'assistant', content: 'authorized saved history' }] }));
    await loadChatHistory(c7.state);
    expect(c7.state.chatMessages).toEqual([{ role: 'assistant', content: 'authorized saved history' }]);
    expect(c7.state.chatRunId).toBeNull();
    expect(c7.socket.frames.filter(f => f.type === 'chat.watch')).toHaveLength(2);
    c7.socket.receive({ type: 'run.started', sessionKey: 'one', runId: 'old-run' });
    expect(c7.state.chatRunId).toBeNull();
    expect(c7.socket.frames.some(f => f.type === 'chat.send')).toBe(false);
  });

  it('preserves display on 503/1013, clears on 4001, and isolates credentials across rotation and transient close', async () => {
    // HTTP 503 preserves existing content
    const c0 = connected();
    vi.spyOn(apiClient, 'fetchResponseWithAuth').mockResolvedValue(Response.json({ error: 'unavailable' }, { status: 503 }));
    await loadChatHistory(c0.state);
    expect(c0.state.chatMessages).toEqual([{ role: 'assistant', content: 'private history' }]);
    expect(c0.state.chatStream).toBe('private stream');
    expect(c0.state.lastError).toContain('503'); expect(c0.state.chatLoading).toBe(false);

    // 1013 ends pending ack, preserves display, reconnects observing only
    const c1 = connected();
    c1.client.watchSession('one');
    const r1 = c1.client.sendChat('one', 'unknown').catch(e => e);
    c1.socket.closeWith(1013);
    expect(await r1).toBeInstanceOf(ChatAcceptanceTimeoutError);
    expect(c1.changes).toHaveBeenLastCalledWith('service_unavailable');
    expect(localStorage.getItem('token')).toBe('credential-A');
    expect(c1.state.chatStream).toBe('private stream');
    await vi.advanceTimersByTimeAsync(1_000);
    const next1 = MockWebSocket.instances.at(-1)!; next1.onopen?.(new Event('open')); next1.receive({ type: 'auth_ok' });
    expect(next1.frames).toContainEqual({ type: 'chat.watch', sessionKey: 'one' });
    expect(next1.frames.some(f => f.type === 'chat.send' || f.type === 'chat.steer')).toBe(false);

    // 4001 clears visible/hidden content and blocks old sockets & retry closures
    MockWebSocket.instances = [];
    const c2 = connected();
    const r2 = c2.client.sendChat('one', 'unknown').catch(e => e);
    await vi.advanceTimersByTimeAsync(60_000);
    const retry2 = await r2 as ChatAcceptanceTimeoutError;
    const old2 = chatSessionHost(c2.state);
    activateChatSession(c2.state, 'two'); c2.state.chatMessages = [{ content: 'hidden private' }];
    c2.socket.closeWith(4001); clearExpiredChatState(c2.state);
    expectCleared(c2.state); expect(c2.changes).toHaveBeenLastCalledWith('auth_failed');
    old2.chatMessages = [{ content: 'late private' }];
    activateChatSession(c2.state, 'one'); expectCleared(c2.state);
    c2.socket.receive({ type: 'text_delta', delta: 'late' });
    await expect(retry2.retry()).rejects.toThrow('重试资格已失效');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(MockWebSocket.instances).toHaveLength(1); expectCleared(c2.state);

    // New credentials require new connection & invalidate old retries
    apiClient.setToken('credential-A');
    const c3 = connected();
    const r3 = c3.client.sendChat('one', 'unknown').catch(e => e);
    await vi.advanceTimersByTimeAsync(60_000);
    const retry3 = await r3 as ChatAcceptanceTimeoutError;
    apiClient.setToken('credential-B');
    await expect(retry3.retry()).rejects.toThrow('重试资格已失效');
    await expect(c3.client.sendChat('one', 'new')).rejects.toThrow('建立新连接');
    c3.socket.closeWith(1013);
    await vi.advanceTimersByTimeAsync(1_000);
    const next3 = MockWebSocket.instances.at(-1)!; next3.onopen?.(new Event('open')); next3.receive({ type: 'auth_ok' });
    expect(next3.frames.filter(f => f.type === 'chat.send')).toHaveLength(0);

    // Credential change before transient close does not rebind in-flight send
    apiClient.setToken('credential-A');
    const c4 = connected();
    const r4 = c4.client.sendChat('one', 'unknown').catch(e => e);
    apiClient.setToken('credential-B'); c4.socket.closeWith(1013);
    const err4 = await r4 as ChatAcceptanceTimeoutError;
    await vi.advanceTimersByTimeAsync(1_000);
    const next4 = MockWebSocket.instances.at(-1)!; next4.onopen?.(new Event('open')); next4.receive({ type: 'auth_ok' });
    await expect(err4.retry()).rejects.toThrow('重试资格已失效');
    expect(next4.frames.some(f => f.type === 'chat.send')).toBe(false);

    // Expiry of socket credential A preserves fresh credential B
    apiClient.setToken('credential-A');
    const c5 = connected();
    c5.client.watchSession('one');
    const r5 = c5.client.sendChat('one', 'unknown').catch(e => e);
    apiClient.setToken('credential-B'); c5.socket.closeWith(4001);
    expect(await r5).toBeInstanceOf(Error);
    expect(c5.changes).toHaveBeenLastCalledWith('credentials_changed');
    expect(localStorage.getItem('token')).toBe('credential-B');
    await vi.advanceTimersByTimeAsync(1_000);
    const next5 = MockWebSocket.instances.at(-1)!; next5.onopen?.(new Event('open')); next5.receive({ type: 'auth_ok' });
    expect(next5.frames).toContainEqual(expect.objectContaining({ type: 'auth', token: 'credential-B' }));
    expect(next5.frames).toContainEqual({ type: 'chat.watch', sessionKey: 'one' });
    expect(next5.frames.some(f => f.type === 'chat.send')).toBe(false);
  });

  it('handles access_expired refresh flows: HTTP-driven, cross-tab storage, active-user auto-refresh, idle skip, explicit ensure, and concurrent failure', async () => {
    // 1. Waits for HTTP refresh without background refresh
    apiClient.setRefreshToken('refresh-A');
    const exec1 = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ token: 'credential-B', refreshToken: 'refresh-B' }))
      .mockResolvedValueOnce(Response.json([]));
    vi.stubGlobal('fetch', exec1);
    const c1 = connected();
    c1.client.watchSession('one');
    const p1 = c1.client.sendChat('one', 'unconfirmed').catch(e => e);
    c1.socket.closeWith(4001, 'Access credential expired');
    expect(await p1).toBeInstanceOf(Error);
    expect(c1.changes).toHaveBeenLastCalledWith('access_expired');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(exec1).not.toHaveBeenCalled();
    expect(MockWebSocket.instances).toHaveLength(1);

    expect((await apiClient.fetchResponseWithAuth('/api/auth/permissions')).status).toBe(200);
    expect(localStorage.getItem('refreshToken')).toBe('refresh-B');
    const next1 = MockWebSocket.instances.at(-1)!;
    expect(next1).not.toBe(c1.socket);
    next1.onopen?.(new Event('open')); next1.receive({ type: 'auth_ok' });
    expect(next1.frames).toContainEqual(expect.objectContaining({ type: 'auth', token: 'credential-B' }));
    expect(next1.frames).toContainEqual({ type: 'chat.watch', sessionKey: 'one' });
    expect(next1.frames.some(f => f.type === 'chat.send')).toBe(false);
    c1.client.disconnect();

    // 2. Cross-tab credential rotation restores expired socket
    MockWebSocket.instances = []; apiClient.setToken('credential-A'); apiClient.setRefreshToken('refresh-A');
    const c2 = connected();
    c2.socket.closeWith(4001, 'Access credential expired');
    localStorage.setItem('token', 'credential-B'); localStorage.setItem('refreshToken', 'refresh-B');
    window.dispatchEvent(new StorageEvent('storage', { key: 'refreshToken', newValue: 'refresh-B' }));
    const next2 = MockWebSocket.instances.at(-1)!;
    expect(next2).not.toBe(c2.socket);
    next2.onopen?.(new Event('open')); next2.receive({ type: 'auth_ok' });
    expect(next2.frames).toContainEqual(expect.objectContaining({ type: 'auth', token: 'credential-B' }));
    expect(c2.changes).toHaveBeenLastCalledWith('connected');
    c2.client.disconnect();

    // 3. Auto-refresh on recently active visible tab
    MockWebSocket.instances = []; apiClient.setToken('credential-A'); apiClient.setRefreshToken('refresh-A');
    const exec3 = vi.fn().mockResolvedValueOnce(Response.json({ token: 'credential-B', refreshToken: 'refresh-B' }));
    vi.stubGlobal('fetch', exec3);
    const c3 = connected();
    c3.client.watchSession('one');
    window.dispatchEvent(new Event('keydown'));
    const p3 = c3.client.sendChat('one', 'unconfirmed').catch(e => e);
    c3.socket.closeWith(4001, 'Access credential expired');
    expect(await p3).toBeInstanceOf(Error);
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(2));
    expect(exec3).toHaveBeenCalledTimes(1);
    expect(exec3.mock.calls[0][0]).toContain('/auth/refresh');
    const next3 = MockWebSocket.instances.at(-1)!;
    next3.onopen?.(new Event('open')); next3.receive({ type: 'auth_ok' });
    expect(next3.frames).toContainEqual(expect.objectContaining({ type: 'auth', token: 'credential-B' }));
    expect(next3.frames).toContainEqual({ type: 'chat.watch', sessionKey: 'one' });
    expect(next3.frames.some(f => f.type === 'chat.send')).toBe(false);
    expect(c3.changes).toHaveBeenLastCalledWith('connected');
    c3.client.disconnect();

    // 4. Idle user skips auto-refresh
    MockWebSocket.instances = []; apiClient.setToken('credential-A'); apiClient.setRefreshToken('refresh-A');
    const exec4 = vi.fn(); vi.stubGlobal('fetch', exec4);
    const c4 = connected();
    window.dispatchEvent(new Event('pointerdown'));
    vi.setSystemTime(Date.now() + 11 * 60_000);
    c4.socket.closeWith(4001, 'Access credential expired');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(c4.changes).toHaveBeenLastCalledWith('access_expired');
    expect(exec4.mock.calls.filter(([u]) => String(u).includes('/auth/refresh'))).toHaveLength(0);
    expect(MockWebSocket.instances).toHaveLength(1);
    c4.client.disconnect();

    // 5. Explicit ensureConnectedAfterAccessExpiry recovers once
    MockWebSocket.instances = []; apiClient.setToken('credential-A'); apiClient.setRefreshToken('refresh-A');
    const exec5 = vi.fn().mockResolvedValueOnce(Response.json({ token: 'credential-B', refreshToken: 'refresh-B' }));
    vi.stubGlobal('fetch', exec5);
    const c5 = connected();
    c5.client.watchSession('one');
    c5.socket.closeWith(4001, 'Access credential expired');
    expect(c5.client.isAwaitingAccessRefresh()).toBe(true);
    const rec5 = c5.client.ensureConnectedAfterAccessExpiry();
    await vi.waitFor(() => expect(MockWebSocket.instances).toHaveLength(2));
    const next5 = MockWebSocket.instances.at(-1)!; next5.onopen?.(new Event('open')); next5.receive({ type: 'auth_ok' });
    expect(await rec5).toBe(true);
    expect(c5.client.isConnected()).toBe(true); expect(c5.client.isAwaitingAccessRefresh()).toBe(false);
    c5.client.disconnect();

    // 6. B-2: concurrent waiters resolve false immediately on refresh failure
    MockWebSocket.instances = []; apiClient.setToken('credential-A'); apiClient.setRefreshToken('refresh-A');
    const exec6 = vi.fn().mockRejectedValue(new Error('network offline'));
    vi.stubGlobal('fetch', exec6);
    const c6 = connected();
    c6.socket.closeWith(4001, 'Access credential expired');
    expect(await Promise.all([c6.client.ensureConnectedAfterAccessExpiry(), c6.client.ensureConnectedAfterAccessExpiry()])).toEqual([false, false]);
    expect(exec6).toHaveBeenCalledTimes(1);
    expect(c6.changes).toHaveBeenLastCalledWith('access_expired');
    c6.client.disconnect();
  });

  it.each([
    { name: 'existing session preserves draft and sends after refresh', sessionKey: 'one', draft: '我刚打好的一段草稿', sessionsStatus: 200 },
    { name: 'empty new session recovers without watching ""', sessionKey: '', draft: '新对话里的第一条消息', sessionsStatus: 200 },
    { name: 'empty new session stays denied on 403 CHAT_FORBIDDEN', sessionKey: '', draft: '不应发出的消息', sessionsStatus: 403 },
  ])('B-2/B-2b: $name', async ({ sessionKey, draft, sessionsStatus }) => {
    localStorage.setItem('token', 'credential-A');
    localStorage.setItem('permissions', '["chat:view"]');
    apiClient.setRefreshToken('refresh-A');
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.includes('/auth/refresh')) return Response.json({ token: 'credential-B', refreshToken: 'refresh-B' });
      if (u.includes('/chat/history')) return Response.json({ messages: [], nextBefore: null });
      if (u.includes('/agents')) return Response.json({ agents: [], defaultId: 'main' });
      if (u.includes('/sessions')) {
        return sessionsStatus === 403
          ? Response.json({ code: 'CHAT_FORBIDDEN', error: 'Forbidden' }, { status: 403 })
          : Response.json({ ok: true, sessions: [], defaults: {} });
      }
      return Response.json({});
    }));

    const h = appHost({ sessionKey, chatMessage: draft, chatMessages: sessionKey ? [{ role: 'assistant', content: 'old private message' }] : [] });
    const initial = await initAppSocket(h);
    initial.closeWith(4001, 'Access credential expired');
    expect(h.chatAccessDenied).toBe(true);
    expect(h.chatMessage).toBe(draft);
    expect(h.chatMessages).toEqual([]);

    const sendPromise = handleSendChat(h as any);
    await vi.waitFor(() => expect(MockWebSocket.instances.length).toBeGreaterThanOrEqual(2));
    const refreshed = MockWebSocket.instances.at(-1)!;
    refreshed.onopen?.(new Event('open')); refreshed.receive({ type: 'auth_ok' });

    if (sessionsStatus === 403) {
      await sendPromise;
      expect(h.chatAccessDenied).toBe(true);
      expect(h.lastError).toBe('无权使用聊天，请联系管理员。');
      expect(refreshed.frames.some(f => f.type === 'chat.send')).toBe(false);
    } else {
      await vi.waitFor(() => expect(refreshed.frames).toContainEqual(expect.objectContaining({ type: 'chat.send', message: draft })));
      if (!sessionKey) expect(refreshed.frames.some(f => f.type === 'chat.watch' && f.sessionKey === '')).toBe(false);
      const sendFrame = refreshed.frames.find(f => f.type === 'chat.send')!;
      const targetKey = sessionKey || 'new-sess-1';
      if (!sessionKey) refreshed.receive({ type: 'session.created', sessionKey: targetKey, messageId: sendFrame.messageId });
      refreshed.receive({ type: 'run.started', sessionKey: targetKey, runId: 'run-new', messageId: sendFrame.messageId });
      await sendPromise;
      expect(h.chatAccessDenied).toBe(false);
      expect(h.lastError).toBeNull();
    }
    (h.client as any).disconnect();
  });

  it('B-2b: handleSendChat pressed immediately after auth_ok (connected=true, chatAccessDenied=true) verifies access and sends', async () => {
    localStorage.setItem('token', 'credential-A');
    localStorage.setItem('permissions', '["chat:view"]');
    apiClient.setRefreshToken('refresh-A');
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.includes('/chat/history')) return Response.json({ messages: [], nextBefore: null });
      if (u.includes('/agents')) return Response.json({ agents: [], defaultId: 'main' });
      if (u.includes('/sessions')) return Response.json({ ok: true, sessions: [], defaults: {} });
      return Response.json({});
    }));

    const h = appHost({ chatMessage: '刚重连完成立刻回车' });
    const socket = await initAppSocket(h);
    denyChatSessions(h, '连接凭证已更新，正在刷新。', true, { preserveDraft: true });
    expect(h.connected).toBe(true); expect(h.chatAccessDenied).toBe(true);

    const sendPromise = handleSendChat(h as any);
    await vi.waitFor(() => expect(socket.frames).toContainEqual(expect.objectContaining({ type: 'chat.send', sessionKey: 'one', message: '刚重连完成立刻回车' })));
    const sendFrame = socket.frames.find(f => f.type === 'chat.send')!;
    socket.receive({ type: 'run.started', sessionKey: 'one', runId: 'run-post-auth', messageId: sendFrame.messageId });
    await sendPromise;
    expect(h.chatAccessDenied).toBe(false);
    (h.client as any).disconnect();
  });
});
