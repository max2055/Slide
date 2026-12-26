import { expect, it } from 'vitest';
import { handleDirectAdapterEvent } from '../direct-gateway.ts';
import { getChatProjection, hydrateChatProjections } from './message-projection.ts';
import { migrateMessageParts } from '../../../../../packages/agent-core/src/message-parts.ts';

function host() {
  return {
    sessionKey: 'session', chatRunId: 'run', chatStream: '', chatStreamStartedAt: 1,
    chatThinkingText: '', chatThinkingComplete: false, chatMessageProjection: null,
    chatMessages: [], chatQueue: [], chatSending: false, lastError: null,
  };
}

const streamMeta = (seq: number) => ({ version: 1 as const, streamEpoch: 'epoch', runId: 'run', turnId: 'turn', subscriptionId: 'sub', fromSeq: seq, toSeq: seq });

it('consumes display stream frames once and atomically resets speculative state while retaining tool settlement', () => {
  const state = host();
  const part = { id: 'text', type: 'text', text: 'before', source: 'fact', status: 'partial' };
  handleDirectAdapterEvent(state, {
    type: 'stream.snapshot', sessionKey: 'session', stream: streamMeta(0),
    snapshot: { version: 1, runId: 'run', attempt: 1, sequence: 0, phase: 'generating', parts: [] },
  } as any);
  const delta = (seq: number, sequence: number, operations: unknown[]) => handleDirectAdapterEvent(state, {
    type: 'stream.delta', sessionKey: 'session', stream: streamMeta(seq),
    projection: { version: 1, runId: 'run', attempt: 1, sequence, operations },
  } as any);
  delta(1, 1, [
    { type: 'part.start', messageId: 'm', part },
    { type: 'tool.state', messageId: 'm', partId: 'call-part', event: { toolCallId: 'call', name: 'query', phase: 'settled', outcome: 'ok', occurredAt: 2, preview: { kind: 'text', text: 'ok', truncated: false } } },
    { type: 'part.start', messageId: 'm', part: { id: 'reasoning', type: 'reasoning', text: 'invalid', format: 'reasoning_content', source: 'fact', status: 'partial' } },
  ]);
  expect(getChatProjection(state)?.parts.filter(p => p.part.type === 'tool_call')).toHaveLength(1);
  expect(getChatProjection(state)?.parts.filter(p => p.part.type === 'text')).toHaveLength(1);

  delta(2, 2, [{ type: 'stream.reset', anchor: { id: 'empty', parts: [] } }]);
  expect(state.chatStream).toBe('');
  expect(state.chatThinkingText).toBe('');
  expect(getChatProjection(state)?.parts.map(p => p.part.id)).toEqual(['call-part']);

  delta(2, 2, [{ type: 'part.start', messageId: 'm', part: { ...part, id: 'duplicate' } }]);
  expect(getChatProjection(state)?.parts.map(p => p.part.id)).toEqual(['call-part']);
});

it('history hydration replaces the session projection and blocks stale prior-session frames', () => {
  const state = host();
  const doc = migrateMessageParts({ id: 'fact', runId: 'run', role: 'assistant', content: 'saved' }, { status: 'completed', durable: { kind: 'mysql', reference: 'fact' } }).messageParts;
  doc.runTerminal = 'completed';
  hydrateChatProjections(state, [{ id: 'fact', role: 'assistant', messageParts: doc }]);
  expect(getChatProjection(state, 'run')?.parts[0].part).toMatchObject({ type: 'text', text: 'saved', status: 'completed' });
  handleDirectAdapterEvent(state, {
    type: 'stream.delta', sessionKey: 'session', stream: streamMeta(9),
    projection: { version: 1, runId: 'run', sequence: 9, attempt: 1, operations: [{ type: 'part.start', messageId: 'late', part: { id: 'late', type: 'text', text: 'invalid', source: 'fact', status: 'partial' } }] },
  } as any);
  expect(getChatProjection(state, 'run')?.parts).toHaveLength(1);
  state.sessionKey = 'other';
  handleDirectAdapterEvent(state, {
    type: 'stream.delta', sessionKey: 'session', stream: streamMeta(10),
    projection: { version: 1, runId: 'run', sequence: 10, attempt: 1, operations: [] },
  } as any);
  expect(getChatProjection(state, 'run')).toBeUndefined();
});
