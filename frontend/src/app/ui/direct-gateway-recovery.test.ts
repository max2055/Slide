import { markChatRecoveryInterruption, dismissChatRecoveryNotice } from './chat/recovery-notice.ts';
import { activateChatSession, chatSessionHost } from './chat-session-state.ts';
import { describe, expect, it, vi } from 'vitest';
import { handleDirectAdapterEvent } from './direct-gateway.ts';
import { loadChatHistory, sendChatMessage } from './controllers/chat.ts';
import { createMessageProjection } from '../../../../packages/agent-core/src/message-projection.ts';
import type { DisplayStreamEvent } from '../../../../packages/agent-core/src/display-stream.ts';
import { makeChatHost } from '../../testing/test-harness.ts';

const host = (): any => makeChatHost({
  sessionKey: 'one', chatRecoveryNotice: null,
  client: { request: vi.fn().mockResolvedValue({ messages: [{ role: 'assistant', content: 'saved history' }] }) },
});
const snap = (cold = false, truncated = false, extraStream: Record<string, unknown> = {}): DisplayStreamEvent => {
  const runId = (extraStream.runId as string) ?? (cold ? 'cold' : 'run');
  return {
    type: 'stream.snapshot', sessionKey: 'one',
    stream: { version: 1, runId, turnId: runId, streamEpoch: 'epoch', subscriptionId: 'sub', fromSeq: 0, toSeq: 0, ...extraStream },
    snapshot: createMessageProjection(runId),
    recovery: { cold, truncated, omittedParts: 0, detailRef: { sessionKey: 'one', runId, kind: 'authorized-history' } },
  };
};

describe('DirectGateway recovery notices', () => {
  it('enforces severity preservation (#711), dismissal/re-interruption rules, full replay, epoch scoping, and hidden-session isolation', async () => {
    // Lost-tail severity preserved across truncated/full/later epochs until dismissed
    const s1 = host(); s1.chatRunId = 'run'; markChatRecoveryInterruption(s1);
    handleDirectAdapterEvent(s1, snap(true, true));
    const warn = s1.chatRecoveryNotice;
    handleDirectAdapterEvent(s1, snap(false, true)); expect(s1.chatRecoveryNotice).toBe(warn);
    handleDirectAdapterEvent(s1, snap());
    handleDirectAdapterEvent(s1, snap(false, true, { streamEpoch: 'later' })); expect(s1.chatRecoveryNotice).toBe(warn);
    dismissChatRecoveryNotice(s1);
    handleDirectAdapterEvent(s1, snap(false, true)); expect(s1.chatRecoveryNotice).toContain('完整已保存内容');

    // Next run shows bounded preview
    const s2 = host(); s2.chatRunId = 'run'; markChatRecoveryInterruption(s2);
    handleDirectAdapterEvent(s2, snap(true, true));
    s2.chatRunId = 'next-run'; handleDirectAdapterEvent(s2, snap(false, true, { runId: 'next-run' }));
    expect(s2.chatRecoveryNotice).toContain('完整已保存内容');

    // Cold after interruption warns once, survives hydration, stays dismissed across snapshots, re-warns on distinct interruption
    const s3 = host(); s3.chatRunId = 'run'; markChatRecoveryInterruption(s3);
    handleDirectAdapterEvent(s3, snap(true, true)); expect(s3.chatRecoveryNotice).toContain('未保存的流尾部可能丢失');
    await loadChatHistory(s3); expect(s3.chatRecoveryNotice).toContain('未保存的流尾部可能丢失');
    dismissChatRecoveryNotice(s3);
    handleDirectAdapterEvent(s3, snap(true, true, { streamEpoch: 'new-cold' })); expect(s3.chatRecoveryNotice).toBeNull();
    markChatRecoveryInterruption(s3); handleDirectAdapterEvent(s3, snap(true, true));
    expect(s3.chatRecoveryNotice).toContain('未保存的流尾部可能丢失');

    // Idle disconnect / full replay silent; dismissed truncated re-triggers on new epoch; hidden session isolated
    const s4 = host(); markChatRecoveryInterruption(s4); s4.chatRunId = 'run';
    handleDirectAdapterEvent(s4, snap(true, true)); expect(s4.chatRecoveryNotice).toBeNull();

    const s5 = host(); s5.chatRunId = 'run'; markChatRecoveryInterruption(s5);
    handleDirectAdapterEvent(s5, snap()); expect(s5.chatRecoveryNotice).toBeNull();
    handleDirectAdapterEvent(s5, snap(true, true)); expect(s5.chatRecoveryNotice).toBeNull();

    const s6 = host(); handleDirectAdapterEvent(s6, snap(false, true)); dismissChatRecoveryNotice(s6);
    handleDirectAdapterEvent(s6, snap(false, true)); expect(s6.chatRecoveryNotice).toBeNull();
    handleDirectAdapterEvent(s6, snap(false, true, { streamEpoch: 'new', subscriptionId: 'next' }));
    expect(s6.chatRecoveryNotice).toContain('完整已保存内容');

    const s7 = host(); s7.chatRunId = 'run'; const a = chatSessionHost(s7); markChatRecoveryInterruption(a);
    activateChatSession(s7, 'two'); handleDirectAdapterEvent(s7, snap(true, true));
    expect([s7.chatRecoveryNotice, a.chatRecoveryNotice]).toEqual([null, expect.stringContaining('未保存的流尾部可能丢失')]);
  });

  it('hydrates history silently on cold/complete streams, preserves/clears truncated notices, and clears stale live streams on cold recovery', async () => {
    const s1 = host(); handleDirectAdapterEvent(s1, snap(true, true));
    await vi.waitFor(() => expect(s1.chatLoading).toBe(false));
    expect([s1.chatMessages, s1.chatRecoveryNotice]).toEqual([[{ role: 'assistant', content: 'saved history' }], null]);

    const s2 = host(); handleDirectAdapterEvent(s2, snap(false, true));
    const w = s2.chatRecoveryNotice; expect(w).toContain('完整已保存内容');
    await loadChatHistory(s2); expect(s2.chatRecoveryNotice).toBe(w);
    await loadChatHistory(s2, { clearNotices: true });
    handleDirectAdapterEvent(s2, snap(false, true, { subscriptionId: 'rewatch' })); expect(s2.chatRecoveryNotice).toBeNull();

    const s3 = host(); handleDirectAdapterEvent(s3, snap(false, true));
    await sendChatMessage(s3, 'next'); handleDirectAdapterEvent(s3, snap(false, true)); expect(s3.chatRecoveryNotice).toBeNull();

    const s4 = host(); handleDirectAdapterEvent(s4, snap());
    handleDirectAdapterEvent(s4, { type: 'stream.delta', sessionKey: 'one', stream: { ...snap().stream, fromSeq: 1, toSeq: 1 }, projection: { version: 1, runId: 'run', sequence: 1, attempt: 0, operations: [{ type: 'run.status', phase: 'generating' }] } });
    expect(s4.chatRecoveryNotice).toBeNull();

    const s5 = host(); s5.chatSending = true; s5.chatRunId = 'run';
    const live = snap(false, false);
    live.snapshot = { ...createMessageProjection('run'), phase: 'generating', parts: [{ messageId: 'm1', part: { id: 'p1', type: 'text', text: 'partial live text', source: 'fact', status: 'partial' } }] };
    handleDirectAdapterEvent(s5, live); expect(s5.chatStream).toBe('partial live text');
    handleDirectAdapterEvent(s5, snap(true, false));
    await vi.waitFor(() => expect(s5.chatLoading).toBe(false));
    expect([s5.chatSending, s5.chatStream, s5.chatMessages]).toEqual([false, null, [{ role: 'assistant', content: 'saved history' }]]);
  });

  it('clears bounded-preview notice and hydrates full history when a truncated run completes, while ignoring already-completed truncated snapshots', async () => {
    const s1 = host();
    handleDirectAdapterEvent(s1, snap(false, true));
    expect(s1.chatRecoveryNotice).toContain('完整已保存内容');
    // Intermediate delta must not lose truncated tracking before terminal completion
    handleDirectAdapterEvent(s1, {
      type: 'stream.delta', sessionKey: 'one',
      stream: { ...snap().stream, fromSeq: 1, toSeq: 1 },
      projection: { version: 1, runId: 'run', sequence: 1, attempt: 0, operations: [{ type: 'run.status', phase: 'generating' }] },
    });
    expect(s1.chatRecoveryNotice).toContain('完整已保存内容');
    handleDirectAdapterEvent(s1, {
      type: 'stream.delta', sessionKey: 'one',
      stream: { ...snap().stream, fromSeq: 2, toSeq: 2 },
      projection: { version: 1, runId: 'run', sequence: 2, attempt: 0, operations: [{ type: 'run.terminal', outcome: 'completed', durable: { kind: 'checkpoint', reference: 'msg-1' } }] },
    });
    expect(s1.chatRecoveryNotice).toBeNull();
    await vi.waitFor(() => expect(s1.client.request).toHaveBeenCalledWith('chat.history', expect.objectContaining({ sessionKey: 'one' })));

    // Returning to an already-completed truncated snapshot silently hydrates history without a stale banner
    const s2 = host();
    const completedSnap = snap(false, true);
    completedSnap.snapshot = { ...completedSnap.snapshot!, phase: 'saving', runState: 'completed', terminal: 'completed', durable: { kind: 'checkpoint', reference: 'msg-1' } };
    handleDirectAdapterEvent(s2, completedSnap);
    expect(s2.chatRecoveryNotice).toBeNull();
    await vi.waitFor(() => expect(s2.client.request).toHaveBeenCalledWith('chat.history', expect.objectContaining({ sessionKey: 'one' })));

    // Cold lost-tail warning is still preserved even if a completed snapshot arrives for the same interrupted run
    const s3 = host(); s3.chatRunId = 'run'; markChatRecoveryInterruption(s3);
    handleDirectAdapterEvent(s3, snap(true, true));
    expect(s3.chatRecoveryNotice).toContain('未保存的流尾部可能丢失');
    handleDirectAdapterEvent(s3, completedSnap);
    expect(s3.chatRecoveryNotice).toContain('未保存的流尾部可能丢失');
  });
});
