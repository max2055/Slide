import { afterEach, describe, expect, it, vi } from 'vitest';
import { render } from 'lit';
import { handleSendChat } from './app-chat.ts';
import { renderChatControls, switchChatSession } from './app-render.helpers.ts';
import { handleDirectAdapterEvent, clearExpiredChatState } from './direct-gateway.ts';
import { loadChatHistory } from './controllers/chat.ts';
import { chatSessionHost } from './chat-session-state.ts';
import { deferred, makeChatHost, renderTpl } from '../../testing/test-harness.ts';

vi.mock('./app-scroll.ts', () => ({ scheduleChatScroll: vi.fn(), resetChatScroll: vi.fn() }));

function host(): any {
  const state: any = makeChatHost({
    sessionKey: 'A', chatSideResultTerminalRuns: new Set(), chatModelCatalog: [], chatModelOverrides: {}, sessionsResult: null,
    resetChatProjection: vi.fn(), resetChatScroll: vi.fn(),
    client: { request: vi.fn().mockResolvedValue({ messages: [] }), watchSession: vi.fn(), cancelChat: vi.fn() },
  });
  state.handleSendChat = (text: string) => handleSendChat(state, text);
  state.onSlashAction = (action: string) => switchChatSession(state, action.slice('switch-session:'.length));
  return state;
}
const settle = () => new Promise(r => setTimeout(r, 25));
afterEach(() => { history.replaceState({}, '', '/'); document.body.replaceChildren(); vi.clearAllMocks(); });

describe('MAX-134 independent conversations', () => {
  it.each([false, true])('keeps an accessible new button before refresh when busy=%s', async busy => {
    const state = host(); state.chatSending = busy; state.chatRunId = busy ? 'run-A' : null; state.chatMessage = 'A draft';
    const box = renderTpl(renderChatControls(state));
    const btn = box.querySelector('button')!;
    expect([btn.getAttribute('aria-label'), btn.disabled, btn.type]).toEqual(['新建对话', false, 'button']);
    expect(btn.title).toContain('当前任务继续运行');
    btn.click(); await settle();
    expect([state.sessionKey, state.chatSending, state.chatRunId, state.chatMessage, state.client.cancelChat.mock.calls.length]).toEqual(['', false, null, '', 0]);
    switchChatSession(state, 'A');
    expect([state.chatMessage, state.chatRunId]).toEqual(['A draft', busy ? 'run-A' : null]);
    render(null, box);
  });

  it('separates drafts/queues/streams/notices, routes late unallocated admissions, and isolates errors/history/expiry', async () => {
    // Draft, queue, stream & recovery notice separation
    const s1 = host(); s1.chatRunId = 'run-A'; s1.chatMessage = 'A draft'; s1.chatAttachments = [{ id: 'image-A' }];
    s1.chatQueue = [{ id: 'queued-A', text: 'A follow-up' }]; s1.chatRecoveryNotice = 'A recovery';
    handleDirectAdapterEvent(s1, {
      type: 'stream.snapshot', sessionKey: 'A',
      stream: { version: 1, streamEpoch: 'epoch-A', runId: 'run-A', turnId: 'turn-A', subscriptionId: 'sub-A', fromSeq: 1, toSeq: 1 },
      snapshot: {
        version: 1, runId: 'run-A', attempt: 1, sequence: 1, phase: 'generating',
        parts: [
          { messageId: 'm-A', part: { id: 'r-A', type: 'reasoning', text: 'A thinking', format: 'reasoning_content', source: 'fact', status: 'partial', generation: 'open' } },
          { messageId: 'm-A', part: { id: 't-A', type: 'text', text: 'A still running', source: 'fact', status: 'partial', generation: 'open' } },
        ],
      },
    } as any);
    await handleSendChat(s1, '/new'); s1.chatMessage = 'B draft'; await settle();
    expect([s1.chatMessage, s1.chatStream, s1.chatMessageProjection, s1.chatQueue, s1.chatRecoveryNotice]).toEqual(['B draft', null, null, [], null]);
    handleDirectAdapterEvent(s1, { type: 'run.started', sessionKey: 'A', runId: 'run-A', messageId: 'old' });
    expect(s1.sessionKey).toBe('');
    switchChatSession(s1, 'A');
    const aThinking = (s1.chatMessageProjection as any)?.parts?.filter((p: any) => p.part.type === 'reasoning').map((p: any) => p.part.text).join('');
    expect([s1.chatMessage, s1.chatAttachments, s1.chatQueue[0].text, aThinking, s1.chatStream, s1.chatRecoveryNotice])
      .toEqual(['A draft', [{ id: 'image-A' }], 'A follow-up', 'A thinking', 'A still running', null]);

    // Late admission of unallocated A does not steal independently admitted B
    const s2 = host(); switchChatSession(s2, '');
    const sends: { params: any; resolve: () => void }[] = [];
    s2.client.request.mockImplementation((m: string, params: any) => m === 'chat.send' ? new Promise<void>(r => sends.push({ params, resolve: r })) : Promise.resolve({ messages: [] }));
    s2.chatMessage = 'question A'; const sendA = handleSendChat(s2);
    await handleSendChat(s2, '/new'); s2.chatMessage = 'question B'; const sendB = handleSendChat(s2);
    expect(sends.map(s => s.params.sessionKey)).toEqual(['', '']);
    expect(sends[0].params.idempotencyKey).not.toBe(sends[1].params.idempotencyKey);
    for (const [i, key] of [[0, 'allocated-A'], [1, 'allocated-B']] as const) {
      const mid = sends[i].params.idempotencyKey;
      handleDirectAdapterEvent(s2, { type: 'session.created', sessionKey: key, messageId: mid });
      handleDirectAdapterEvent(s2, { type: 'run.started', sessionKey: key, runId: `run-${i}`, messageId: mid });
      if (i === 0) expect(s2.sessionKey).toBe('');
      sends[i].resolve();
    }
    await Promise.all([sendA, sendB]);
    expect([s2.sessionKey, s2.chatRunId, s2.chatSending, s2.chatMessages.length]).toEqual(['allocated-B', 'run-1', false, 1]);
    expect(JSON.stringify(s2.chatMessages)).toContain('question B'); expect(JSON.stringify(s2.chatMessages)).not.toContain('question A');
    handleDirectAdapterEvent(s2, { type: 'run.snapshot', sessionKey: 'allocated-A', run: { id: 'run-0', sessionId: 'allocated-A', messageId: sends[0].params.idempotencyKey, idempotencyKey: sends[0].params.idempotencyKey, state: 'running' } });
    expect([s2.sessionKey, new URL(location.href).searchParams.get('session')]).toEqual(['allocated-B', 'allocated-B']);
    switchChatSession(s2, 'allocated-A');
    expect([s2.chatRunId, JSON.stringify(s2.chatMessages).includes('question A'), s2.client.cancelChat.mock.calls.length]).toEqual(['run-0', true, 0]);

    // Old send failure & late history stay in A; delayed ack of prior run ignored; foreign recovery ignored & expiry clears cache
    const s3 = host(); const dSend = deferred<void>(), dHist = deferred<unknown>();
    s3.client.request.mockImplementation((m: string) => m === 'chat.send' ? dSend.promise : dHist.promise);
    s3.chatMessage = 'A unsent'; const pSend = handleSendChat(s3), pRead = loadChatHistory(s3);
    s3.connected = false; await handleSendChat(s3, '/new'); s3.chatMessage = 'B draft';
    dSend.reject(new Error('A send failed')); dHist.resolve({ messages: [{ role: 'user', content: 'A history' }] });
    await Promise.all([pSend, pRead]);
    expect([s3.sessionKey, s3.chatMessage, s3.lastError, s3.chatMessages, s3.chatSending]).toEqual(['', 'B draft', null, [], false]);
    switchChatSession(s3, 'A');
    expect([s3.lastError, s3.chatMessage, s3.chatMessages]).toEqual(['A send failed', 'A unsent', [{ role: 'user', content: 'A history' }]]);

    s3.chatRunId = 'current-run';
    handleDirectAdapterEvent(s3, { type: 'run.started', runId: 'old-run', sessionKey: 'A', messageId: 'old-send' });
    handleDirectAdapterEvent(s3, { type: 'run.snapshot', sessionKey: 'A', run: { id: 'old-run', sessionId: 'A', messageId: 'old-send', idempotencyKey: 'old-send', state: 'completed' } });
    expect(s3.chatRunId).toBe('current-run');

    const s4 = host(); s4.chatMessage = 'private A draft'; switchChatSession(s4, 'B');
    handleDirectAdapterEvent(s4, { type: 'stream.snapshot', sessionKey: 'A', stream: { version: 1, streamEpoch: 'epoch', runId: 'run-A', turnId: 'turn', subscriptionId: 'sub', fromSeq: 1, toSeq: 1 }, snapshot: { version: 1, runId: 'run-A', attempt: 1, sequence: 1, phase: 'generating', parts: [] }, recovery: { cold: true } } as any);
    expect([s4.chatRecoveryNotice, s4.sessionKey]).toEqual([null, 'B']);
    const old = chatSessionHost(s4); clearExpiredChatState(s4); old.chatMessage = 'late private B draft';
    switchChatSession(s4, 'A');
    expect([s4.chatMessage, s4.chatRecoveryNotice]).toEqual(['', null]);
    await settle();
  });
});
