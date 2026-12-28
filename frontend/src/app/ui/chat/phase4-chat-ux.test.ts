import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'lit';
import {
  DirectGatewayClient,
  HEARTBEAT_CAPABILITY,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_PONG_TIMEOUT_MS,
} from '../direct-gateway.ts';
import { CHAT_SESSIONS_ACTIVE_MINUTES, MAX_CHAT_MESSAGE_CHARS, handleSendChat, removeQueuedMessage } from '../app-chat.ts';
import { sendChatMessage, type ChatState } from '../controllers/chat.ts';
import { persistChatQueue, restoreChatQueue, clearPersistedChatQueues } from './queue-storage.ts';
import { appendChatFiles, mapErrorMessage, renderChat, type ChatProps } from '../views/chat.ts';
import { SLASH_COMMANDS } from './slash-commands.ts';
import { resolveActiveChatModelSupportsVision } from '../app-render.helpers.ts';
import * as toast from '../components/app-toast-container.ts';
import { fakeJwt, installMockWebSocket, makeChatHost } from '../../../testing/test-harness.ts';

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.replaceChildren();
  clearPersistedChatQueues();
  localStorage.clear();
  sessionStorage.clear();
});

describe('Phase 4 WS heartbeat, vision attachments, queue persistence, and chat UX', () => {
  it('negotiates heartbeat-v1, sends periodic ping/pong, probes on online, and closes stale half-open sockets on pong timeout', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    localStorage.setItem('token', 'test-token-1234567890');
    const socket = installMockWebSocket();
    const onStateChange = vi.fn();
    const client = new DirectGatewayClient({ onEvent: vi.fn(), onStateChange });
    client.connect();
    socket.onopen?.(new Event('open'));

    // Auth frame advertises heartbeat-v1
    expect(socket.frames[0]).toEqual(expect.objectContaining({
      type: 'auth',
      capabilities: expect.arrayContaining([HEARTBEAT_CAPABILITY]),
    }));

    socket.receive({ type: 'auth_ok', capabilities: ['parts-stream-v1', HEARTBEAT_CAPABILITY] });

    // Periodic ping at HEARTBEAT_INTERVAL_MS, answered by pong keeps socket alive
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
    const firstPing = socket.frames.filter(f => f.type === 'ping');
    expect(firstPing).toHaveLength(1);
    socket.receive({ type: 'pong', ts: firstPing[0].ts });
    await vi.advanceTimersByTimeAsync(HEARTBEAT_PONG_TIMEOUT_MS + 1000);
    expect(client.isConnected()).toBe(true);

    // Next ping fires at 2 * HEARTBEAT_INTERVAL_MS; omitting pong triggers terminateStaleSocket -> network_interrupted
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS - (HEARTBEAT_PONG_TIMEOUT_MS + 1000));
    expect(socket.frames.filter(f => f.type === 'ping')).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(HEARTBEAT_PONG_TIMEOUT_MS);
    expect(client.isConnected()).toBe(false);
    expect(onStateChange).toHaveBeenCalledWith('network_interrupted');
    client.disconnect();
  });

  it('uploads image attachments via HTTP POST /api/chat/attachments and sends compact attachmentId refs over WS v2', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ attachmentId: 'att_abc123456789', mimeType: 'image/png', bytes: 4, tokens: 1600, filename: 'shot.png', expiresAt: Date.now() + 60_000 }), { status: 201 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const socket = installMockWebSocket();
    const client = new DirectGatewayClient({ onEvent: vi.fn(), onStateChange: vi.fn() });
    client.connect();
    socket.receive({ type: 'auth_ok' });

    const host = makeChatHost({ client, sessionKey: 'sess-1' }) as unknown as ChatState;
    const sendPromise = sendChatMessage(host, '看看这张图', [{
      id: 'local-1',
      mimeType: 'image/png',
      dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      filename: 'shot.png',
    }]);

    await vi.waitFor(() => {
      expect(socket.frames.some(f => f.type === 'chat.send')).toBe(true);
    });
    const chatFrame = socket.frames.find(f => f.type === 'chat.send')!;
    expect(fetchMock).toHaveBeenCalledWith('/api/chat/attachments', expect.objectContaining({ method: 'POST' }));
    expect(chatFrame.attachments).toEqual([{ attachmentId: 'att_abc123456789', mimeType: 'image/png', filename: 'shot.png' }]);

    socket.receive({ type: 'run.started', runId: 'run-1', sessionKey: 'sess-1', messageId: chatFrame.messageId });
    await sendPromise;
    client.disconnect();
  });

  it('gates attachment upload and UI button when active model does not support vision', () => {
    const notify = vi.spyOn(toast, 'showToast').mockImplementation(() => {});
    const onAttachmentsChange = vi.fn();
    appendChatFiles([new File(['png'], 'x.png', { type: 'image/png' })], {
      attachments: [],
      onAttachmentsChange,
      supportsVision: false,
    });
    expect(onAttachmentsChange).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('不支持图片输入'), 'warning');

    // Oversized (> 5MB) and unsupported MIME rejected with Chinese warning
    const bigFile = new File([new Uint8Array(6 * 1024 * 1024)], 'huge.png', { type: 'image/png' });
    appendChatFiles([bigFile, new File(['svg'], 'bad.svg', { type: 'image/svg+xml' })], {
      attachments: [],
      onAttachmentsChange,
      supportsVision: true,
    });
    expect(onAttachmentsChange).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('5 MB'), 'warning');
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('PNG、JPEG、WebP、GIF'), 'warning');

    // Catalog vision resolution
    const supports = resolveActiveChatModelSupportsVision({
      sessionKey: '',
      sessionsResult: { sessions: [], defaults: { modelProvider: 'deepseek', model: 'deepseek-chat', contextTokens: 128000, supportsVision: false } },
      chatModelCatalog: [{ id: 'gpt-4o', name: 'GPT-4o', provider: 'openai', supportsVision: true }],
      chatModelOverrides: { '': { value: 'openai/gpt-4o' } },
    } as any);
    expect(supports).toBe(true);
    const textOnly = resolveActiveChatModelSupportsVision({
      sessionKey: '',
      sessionsResult: { sessions: [], defaults: { modelProvider: 'deepseek', model: 'deepseek-chat', contextTokens: 128000, supportsVision: false } },
      chatModelCatalog: [],
      chatModelOverrides: {},
    } as any);
    expect(textOnly).toBe(false);
  });

  it('removes session activeMinutes cutoff, retires /restart, adds /stop, enforces 32k char limit, and persists text queue', async () => {
    expect(CHAT_SESSIONS_ACTIVE_MINUTES).toBe(0);
    expect(SLASH_COMMANDS.some(c => c.name === 'restart')).toBe(false);
    expect(SLASH_COMMANDS.some(c => c.name === 'stop')).toBe(true);

    // 32k char limit guard
    const host = makeChatHost({
      client: { request: vi.fn() },
      sessionKey: 'sess-limit',
      chatMessage: 'a'.repeat(MAX_CHAT_MESSAGE_CHARS + 1),
    }) as any;
    const outcome = await handleSendChat(host);
    expect(outcome).toBe('failed');
    expect(host.lastError).toContain('32,000');

    // Queue persistence fails closed without auth token, survives JWT refresh via sub/userId claim, and isolates users
    expect(restoreChatQueue('sess-persist')).toEqual([]);
    persistChatQueue('sess-persist', [{ id: 'q0', text: 'anon blocked', createdAt: 99 }]);
    expect(restoreChatQueue('sess-persist')).toEqual([]);

    const jwt1 = `${fakeJwt({ userId: 7 })}1`;
    const jwt2 = `${fakeJwt({ userId: 7 })}2`;
    localStorage.setItem('token', jwt1);
    persistChatQueue('sess-persist', [
      { id: 'q1', text: '继续巡检 10.17.104.0/24', createdAt: 100 },
      { id: 'q2', text: 'with image', createdAt: 101, attachments: [{ id: 'a1', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AA==' }] },
      { id: 'q3', text: 'unconfirmed', createdAt: 102, unconfirmedMessageId: 'msg-1' },
    ]);
    // Refreshing JWT for same userId preserves queued messages
    localStorage.setItem('token', jwt2);
    expect(restoreChatQueue('sess-persist')).toEqual([
      { id: 'q1', text: '继续巡检 10.17.104.0/24', createdAt: 100 },
    ]);
    // Another user cannot see user 7's queued messages
    localStorage.setItem('token', fakeJwt({ userId: 8 }));
    expect(restoreChatQueue('sess-persist')).toEqual([]);
    localStorage.setItem('token', jwt2);
    removeQueuedMessage({ sessionKey: 'sess-persist', chatQueue: [{ id: 'q1', text: 'x', createdAt: 100 }] } as any, 'q1');
    expect(restoreChatQueue('sess-persist')).toEqual([]);
  });

  it('maps all internal runtime and attachment error codes to clear Chinese notices and renders character counter', () => {
    expect(mapErrorMessage('OUTPUT_LIMIT')).toContain('输出达到长度上限');
    expect(mapErrorMessage('MODEL_REPETITION_LOOP')).toContain('重复循环');
    expect(mapErrorMessage('RECOVERY_LIMIT')).toContain('最大自动恢复次数');
    expect(mapErrorMessage('CONTEXT_RAPID_REFILL')).toContain('反复触及容量上限');
    expect(mapErrorMessage('CONTEXT_UNRECOVERABLE')).toContain('无法自动压缩');
    expect(mapErrorMessage('MESSAGE_TOO_LARGE')).toContain('32,000');
    expect(mapErrorMessage('ATTACHMENT_UNSUPPORTED')).toContain('不支持图片输入');
    expect(mapErrorMessage('Agent run ended: max_iterations')).toContain('最大执行步数');
    expect(mapErrorMessage('[No response — task may have completed.]')).toContain('未返回文本回复');

    const root = document.createElement('div');
    document.body.append(root);
    const noop = () => {};
    render(renderChat({
      sessionKey: 's1', onSessionKeyChange: noop, thinkingLevel: null, showThinking: false, showToolCalls: true,
      loading: false, sending: false, messages: [], stream: null, streamStartedAt: null,
      draft: 'x'.repeat(25_000), queue: [], connected: true, canSend: true, disabledReason: null,
      error: null, lastError: null, sessions: null, focusMode: false, assistantName: 'Slide', assistantAvatar: null,
      supportsVision: false, onRefresh: noop, onToggleFocusMode: noop, onDraftChange: noop, onSend: noop,
      onQueueRemove: noop, onNewSession: noop,
    } as ChatProps), root);
    expect(root.querySelector('.agent-chat__char-count')?.textContent).toContain('25,000 / 32,000');
    const paperclip = root.querySelector<HTMLButtonElement>('button[aria-label="当前模型不支持图片输入"]');
    expect(paperclip?.disabled).toBe(true);
  });
});
