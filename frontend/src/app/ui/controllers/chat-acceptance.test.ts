import { describe, expect, it, vi } from 'vitest';
import { dismissUnconfirmedChat, retryUnconfirmedChat, sendChatMessage, type ChatState } from './chat.ts';
import { ChatAcceptanceTimeoutError, handleDirectAdapterEvent } from '../direct-gateway.ts';
import { deferred, makeChatHost } from '../../../testing/test-harness.ts';

const state = (request: ReturnType<typeof vi.fn>): ChatState =>
  makeChatHost({ client: { request } as any, sessionKey: '' }) as unknown as ChatState;

describe('unconfirmed chat UI', () => {
  it.each(['', 'caption'])('deduplicates retries by image content as well as text (%j) (#716)', async text => {
    const retry = vi.fn().mockResolvedValue(undefined);
    const request = vi.fn().mockRejectedValueOnce(new ChatAcceptanceTimeoutError('image-1', retry, () => '')).mockResolvedValue(undefined);
    const host = state(request);
    const img = { id: 'first', dataUrl: 'data:image/png;base64,YQ==', mimeType: 'image/png' };
    await sendChatMessage(host, text, [img]);
    await sendChatMessage(host, text, [{ ...img, id: 'new-preview-id' }]);
    expect([host.chatMessages.length, retry.mock.calls.length]).toEqual([1, 1]);
    host.chatRunId = null;
    await sendChatMessage(host, text, [{ ...img, dataUrl: 'data:image/png;base64,Yg==' }]);
    expect([host.chatMessages.length, request.mock.calls.length]).toEqual([2, 2]);
  });

  it('handles send rejection, unconfirmed retry/re-expiry, late acceptance, and cross-session isolation', async () => {
    // Ordinary send rejection keeps user question without fabricating answer
    const h1 = state(vi.fn().mockRejectedValue(new Error('检查 API Key')));
    await sendChatMessage(h1, 'question');
    expect([h1.chatMessages.length, h1.lastError, h1.chatSending]).toEqual([1, '检查 API Key', false]);
    expect(h1.chatMessages[0]).toMatchObject({ role: 'user' });

    // Ordinary send failure & timeout expiry cannot overwrite another session
    for (const makeErr of [() => new Error('old error'), () => new ChatAcceptanceTimeoutError('message-1', vi.fn(), () => 'first')]) {
      const d = deferred<void>();
      const h = state(vi.fn().mockImplementation(() => d.promise));
      h.sessionKey = 'first';
      const pend = sendChatMessage(h, 'old question');
      Object.assign(h, { sessionKey: 'other', chatRunId: 'other-run', chatSending: true, chatStream: 'new stream', chatMessages: [], lastError: null });
      d.reject(makeErr()); await pend;
      expect([h.lastError, h.chatRunId, h.chatSending, h.chatStream, h.chatMessages]).toEqual([null, 'other-run', true, 'new stream', []]);
    }

    // Retry reuses original operation, re-releases waiting state on second timeout, and never crosses sessions
    const retry = vi.fn().mockResolvedValueOnce(undefined);
    const req = vi.fn().mockRejectedValueOnce(new ChatAcceptanceTimeoutError('message-1', retry, () => '')).mockResolvedValue(undefined);
    const h2 = state(req);
    await sendChatMessage(h2, 'hello');
    expect([h2.chatSending, h2.chatRunId, h2.chatReceiptNotice?.includes('发送结果尚未确认')]).toEqual([false, null, true]);
    await sendChatMessage(h2, 'hello');
    expect([retry.mock.calls.length, req.mock.calls.length, h2.chatMessages.length]).toEqual([1, 1, 1]);

    const retryExp = vi.fn(); const expErr = new ChatAcceptanceTimeoutError('message-1', retryExp, () => '');
    retryExp.mockRejectedValue(expErr);
    const h3 = state(vi.fn().mockRejectedValue(expErr));
    await sendChatMessage(h3, 'hello'); await sendChatMessage(h3, 'hello');
    expect([retryExp.mock.calls.length, h3.chatSending, h3.chatRunId, h3.chatReceiptNotice?.includes('发送结果尚未确认')]).toEqual([1, false, null, true]);

    const retryOther = vi.fn();
    const reqOther = vi.fn().mockRejectedValueOnce(new ChatAcceptanceTimeoutError('message-1', retryOther, () => 'first')).mockResolvedValue(undefined);
    const h4 = state(reqOther); h4.sessionKey = 'first';
    await sendChatMessage(h4, 'hello'); h4.sessionKey = 'other'; await sendChatMessage(h4, 'hello');
    expect([retryOther.mock.calls.length, reqOther.mock.calls.length]).toEqual([0, 2]);

    // Adopts late acceptance on same session, ignores after switching sessions
    const h5 = state(vi.fn().mockRejectedValue(new ChatAcceptanceTimeoutError('message-1', vi.fn(), () => 'assigned')));
    await sendChatMessage(h5, 'hello');
    handleDirectAdapterEvent(h5 as any, { type: 'run.started', messageId: 'message-1', sessionKey: 'assigned', runId: 'server-run' });
    expect([h5.lastError, h5.chatReceiptNotice, h5.sessionKey, h5.chatRunId]).toEqual([null, null, 'assigned', 'server-run']);

    const h6 = state(vi.fn().mockRejectedValue(new ChatAcceptanceTimeoutError('message-1', vi.fn(), () => 'assigned')));
    await sendChatMessage(h6, 'hello'); h6.sessionKey = 'other';
    handleDirectAdapterEvent(h6 as any, { type: 'session.created', messageId: 'message-1', sessionKey: 'assigned' });
    handleDirectAdapterEvent(h6 as any, { type: 'run.started', messageId: 'message-1', sessionKey: 'assigned', runId: 'old-run' });
    expect([h6.sessionKey, h6.chatRunId]).toEqual(['other', null]);
  });

  it('supports direct banner retry (even after draft edits) and explicit dismiss', async () => {
    const retry = vi.fn().mockResolvedValueOnce(undefined);
    const hRetry = state(vi.fn().mockRejectedValueOnce(new ChatAcceptanceTimeoutError('message-1', retry, () => '')));
    await sendChatMessage(hRetry, 'hello');
    hRetry.chatMessage = 'edited draft text';
    expect(hRetry.chatReceiptNotice).toContain('发送结果尚未确认');
    const res = await retryUnconfirmedChat(hRetry);
    expect([Boolean(res?.runId), retry.mock.calls.length, hRetry.chatReceiptNotice]).toEqual([true, 1, null]);

    const hDismiss = state(vi.fn().mockRejectedValueOnce(new ChatAcceptanceTimeoutError('message-2', vi.fn(), () => '')));
    await sendChatMessage(hDismiss, 'hello');
    expect(hDismiss.chatReceiptNotice).toContain('发送结果尚未确认');
    dismissUnconfirmedChat(hDismiss);
    expect(hDismiss.chatReceiptNotice).toBeNull();
  });
});
