import { describe, expect, it, vi } from 'vitest';
import { flushChatQueueForEvent, handleSendChat, type ChatHost } from './app-chat.ts';
import { activateChatSession } from './chat-session-state.ts';
import { ChatAcceptanceTimeoutError, handleDirectAdapterEvent } from './direct-gateway.ts';
import { deferred, makeChatHost } from '../../testing/test-harness.ts';

const host = (request = vi.fn().mockResolvedValue({ sessions: [] })) => makeChatHost({
  client: { request, cancelChat: vi.fn(() => true) }, sessionKey: 'main',
  chatModelCatalog: [], chatModelOverrides: {}, applySettings: vi.fn(), updateComplete: Promise.resolve(),
}) as unknown as ChatHost;

describe('MAX-627 chat input', () => {
  it.each(['stop', 'wait', 'exit', 'abort', 'esc', 'STOP', 'Wait'])('sends %s as ordinary text (#708)', async word => {
    const s = host(); s.chatMessage = word; await handleSendChat(s);
    expect(s.client!.request).toHaveBeenCalledWith('chat.send', expect.objectContaining({ message: word }));
    expect([s.chatMessages.length, (s.client!.cancelChat as any).mock.calls.length]).toEqual([1, 0]);
  });

  it('queues plain stop, honors /STOP, preserves failed /usage & queued recovery, isolates sessions, and guards /steer (#708/#410)', async () => {
    const s1 = host(); s1.chatRunId = 'running'; s1.chatMessage = 'stop'; await handleSendChat(s1);
    expect([s1.chatQueue, (s1.client!.cancelChat as any).mock.calls.length]).toEqual([[expect.objectContaining({ text: 'stop' })], 0]);
    s1.chatMessage = '/STOP'; await handleSendChat(s1);
    expect(s1.client!.cancelChat).toHaveBeenCalledExactlyOnceWith('running', 'main');

    // Failed /usage retains draft & retries cleanly; override restores draft; failed queued /usage retained
    const req2 = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ sessions: [] });
    const s2 = host(req2); s2.chatMessage = ' /usage '; await handleSendChat(s2);
    expect([s2.chatMessage, s2.lastError?.includes('可重试')]).toEqual([' /usage ', true]);
    expect(s2.chatMessages).toMatchObject([{ content: expect.stringContaining('Failed to get usage') }]);
    await handleSendChat(s2); expect([s2.chatMessage, req2.mock.calls.length]).toEqual(['', 2]);

    s2.chatMessage = '保留草稿'; await handleSendChat(s2, '/usage', { restoreDraft: true });
    expect(s2.chatMessage).toBe('保留草稿');

    const s3 = host(vi.fn().mockRejectedValue(new Error('offline')));
    s3.chatMessage = '/usage'; s3.chatRunId = 'running'; await handleSendChat(s3);
    s3.chatRunId = null; await flushChatQueueForEvent(s3);
    expect(s3.chatQueue).toMatchObject([{ localCommandName: 'usage' }]);

    // Rejects local-command attachments (idle & busy)
    for (const busy of [false, true]) {
      const s = host(); const imgs = [{ id: 'image', mimeType: 'image/png', dataUrl: 'data:image/png;base64,YQ==' }];
      s.chatMessage = '/usage'; s.chatRunId = busy ? 'run' : null; s.chatAttachments = imgs;
      await handleSendChat(s);
      expect([s.chatMessage, s.chatAttachments, s.chatQueue, (s.client!.request as any).mock.calls.length]).toEqual(['/usage', imgs, [], 0]);
      expect(s.lastError).toContain('不支持附件');
    }

    // Preserves edits made while /usage is pending & avoids cross-session injection
    for (const ok of [false, true]) {
      const d = deferred<unknown>(); const s = host(vi.fn(() => d.promise));
      s.chatMessage = '/usage'; const p = handleSendChat(s);
      s.chatMessage = '新的输入'; s.chatAttachments = [{ id: 'new', mimeType: 'image/png', dataUrl: 'new' }];
      if (ok) d.resolve({ sessions: [] }); else d.reject(new Error('offline'));
      await p; expect([s.chatMessage, s.chatAttachments[0].id]).toEqual(['新的输入', 'new']);
    }
    const dCross = deferred<unknown>(); const s4 = host(vi.fn(() => dCross.promise));
    s4.chatMessage = '/usage'; const pCross = handleSendChat(s4);
    activateChatSession(s4, 'other'); s4.chatMessage = 'other draft';
    dCross.reject(new Error('offline')); await pCross;
    expect([s4.chatMessage, s4.chatMessages]).toEqual(['other draft', []]);

    // /steer failure marked unknown & never auto-replayed
    const reqSteer = vi.fn().mockRejectedValue(new Error('connection lost'));
    const s5 = host(reqSteer); s5.chatMessage = '/steer hello'; await handleSendChat(s5);
    expect([s5.lastError?.includes('结果未知'), s5.chatMessage]).toEqual([true, '/steer hello']);
    await flushChatQueueForEvent(s5);
    expect(reqSteer).toHaveBeenCalledExactlyOnceWith('chat.steer', { sessionKey: 'main', message: 'hello' });
  });

  it.each(['', '下一条草稿'])('MAX-723 queue never replays unknown acceptance and preserves draft %j', async newerDraft => {
    const retry = vi.fn();
    const request = vi.fn().mockRejectedValue(new ChatAcceptanceTimeoutError('queued-message', retry, () => 'main'));
    const s = host(request); s.chatRunId = 'running'; s.chatMessage = '已排队的运维消息';
    await handleSendChat(s); s.chatRunId = null; s.chatMessage = newerDraft;
    await flushChatQueueForEvent(s);
    expect(s.chatMessage).toBe(newerDraft || '已排队的运维消息');
    if (newerDraft) expect(s.chatQueue).toMatchObject([{ unconfirmedMessageId: 'queued-message' }]);
    await flushChatQueueForEvent(s);
    expect([request.mock.calls.length, retry.mock.calls.length]).toEqual([1, 0]);
    handleDirectAdapterEvent(s as unknown as Record<string, unknown>, { type: 'run.started', runId: 'accepted-run', sessionKey: 'main', messageId: 'queued-message' });
    expect([s.chatQueue, s.chatMessage, s.lastError]).toEqual([[], newerDraft, null]);
  });
});
