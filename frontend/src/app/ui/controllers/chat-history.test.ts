import { describe, expect, it, vi } from 'vitest';
import { loadChatHistory, type ChatState } from './chat.ts';
import { handleDirectAdapterEvent } from '../direct-gateway.ts';
import { getChatProjection } from '../chat/message-projection.ts';
import { deferred, makeChatHost } from '../../../testing/test-harness.ts';

const mkHost = (request: ReturnType<typeof vi.fn>, overrides: Record<string, unknown> = {}) =>
  makeChatHost({ client: { request }, sessionKey: 'one', ...overrides }) as unknown as ChatState & Record<string, any>;
const streamBase = { version: 1 as const, streamEpoch: 'epoch', runId: 'run', turnId: 'turn', subscriptionId: 'sub', fromSeq: 1, toSeq: 1 };

describe('complete paged chat history', () => {
  it('clears stale notices on explicit refresh and preserves connection/automatic run errors', async () => {
    const emptyHost = mkHost(vi.fn(), { sessionKey: '', lastError: 'old send failure' });
    await loadChatHistory(emptyHost, { clearNotices: true });
    expect(emptyHost.lastError).toBeNull();

    const clearHost = mkHost(vi.fn().mockResolvedValue({ messages: [] }), { lastError: 'old failure', chatRecoveryNotice: 'old recovery', connectionError: 'network interrupted' });
    await loadChatHistory(clearHost, { clearNotices: true });
    expect([clearHost.lastError, clearHost.chatRecoveryNotice, clearHost.connectionError]).toEqual([null, null, 'network interrupted']);

    const autoHost = mkHost(vi.fn().mockResolvedValue({ messages: [] }), { lastError: '余额不足，请充值后重试' });
    await loadChatHistory(autoHost);
    expect(autoHost.lastError).toBe('余额不足，请充值后重试');
  });

  it('failed display snapshot retains the error after asynchronous history reload', async () => {
    const host = mkHost(vi.fn().mockResolvedValue({ messages: [{ role: 'user', content: 'question' }] }), { chatRunId: 'run', chatSending: true });
    handleDirectAdapterEvent(host, {
      type: 'stream.snapshot', sessionKey: 'one', stream: streamBase,
      snapshot: { version: 1, runId: 'run', attempt: 1, sequence: 1, phase: 'generating', parts: [], terminal: 'failed', runState: 'failed', error: '余额不足，请充值后重试' },
    });
    await vi.waitFor(() => expect(host.chatMessages).toHaveLength(1));
    expect([host.lastError, host.chatSending]).toEqual(['余额不足，请充值后重试', false]);
  });

  it('a late history response preserves live snapshot, suffix cursor and cancellation', async () => {
    const gate = deferred<unknown>();
    const history = [
      { role: 'user', content: 'history', runId: 'run' }, { id: 'saved-live', role: 'assistant', content: 'live', runId: 'run' },
      { id: 'saved-tool', role: 'tool', content: 'ok', messageParts: { runId: 'run' } }, { id: 'older', role: 'assistant', content: 'older turn', runId: 'older-run' },
    ];
    const request = vi.fn().mockImplementationOnce(() => gate.promise).mockResolvedValue({ messages: history });
    const host = mkHost(request, { chatRunId: 'run', chatSending: true });
    const pending = loadChatHistory(host);
    handleDirectAdapterEvent(host, {
      type: 'stream.snapshot', sessionKey: 'one', stream: streamBase,
      snapshot: { version: 1, runId: 'run', attempt: 1, sequence: 1, phase: 'generating', parts: [{ messageId: 'm', part: { id: 'text', type: 'text', text: 'live', source: 'fact', status: 'partial' } }] },
    });
    gate.resolve({ messages: history });
    await pending;
    expect(host.chatStream).toBe('live');
    expect(host.chatMessages).toEqual([history[0], history[3]]);
    handleDirectAdapterEvent(host, {
      type: 'stream.delta', sessionKey: 'one', stream: { ...streamBase, fromSeq: 2, toSeq: 2 },
      projection: { version: 1, runId: 'run', attempt: 1, sequence: 2, operations: [{ type: 'run.terminal', outcome: 'cancelled' }] },
    });
    expect([getChatProjection(host, 'run')?.terminal, host.chatRunId, host.chatSending]).toEqual(['cancelled', null, false]);
    await vi.waitFor(() => expect(host.chatMessages).toEqual(history));
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('loads older pages and applies the chronological transcript once', async () => {
    const recent = Array.from({ length: 200 }, (_, i) => ({ role: 'user', id: String(i + 201), content: 'recent' }));
    const older = Array.from({ length: 200 }, (_, i) => ({ role: 'user', id: String(i + 1), content: 'old' }));
    const request = vi.fn().mockResolvedValueOnce({ messages: recent, nextBefore: 201, thinkingLevel: 'low' }).mockResolvedValueOnce({ messages: older, nextBefore: null });
    const host = mkHost(request);
    await loadChatHistory(host);
    expect(host.chatMessages).toEqual([...older, ...recent]);
    expect([host.chatLoading, host.chatThinkingLevel]).toEqual([false, 'low']);
    expect(request).toHaveBeenLastCalledWith('chat.history', { sessionKey: 'one', limit: 200, paged: true, before: 201 });
  });

  it('ignores an old session result arriving during pagination', async () => {
    const gate = deferred<unknown>();
    const request = vi.fn().mockResolvedValueOnce({ messages: [], nextBefore: 10 }).mockImplementationOnce(() => gate.promise);
    const host = mkHost(request);
    const pending = loadChatHistory(host);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    host.sessionKey = 'two'; host.chatMessages = [{ role: 'user', content: 'new session' }];
    gate.resolve({ messages: [{ role: 'user', content: 'stale' }], nextBefore: null });
    await pending;
    expect(host.chatMessages).toEqual([{ role: 'user', content: 'new session' }]);
  });

  it('stops non-advancing cursors and preserves the existing transcript on page failure', async () => {
    const request = vi.fn().mockResolvedValue({ messages: [], nextBefore: 10 });
    const host = mkHost(request, { chatMessages: [{ role: 'user', content: 'existing' }] });
    await loadChatHistory(host);
    expect(request).toHaveBeenCalledTimes(2);
    expect(host.lastError).toContain('did not advance');
    expect([host.chatMessages.length, host.chatLoading]).toEqual([1, false]);
  });
});
