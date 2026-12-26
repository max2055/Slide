import { expect, it, vi, afterEach } from 'vitest';
import { handleDirectAdapterEvent } from './direct-gateway.ts';
import { getChatProjection, resetChatProjection } from './chat/message-projection.ts';
import { messagePartsRenderRows } from './chat/message-normalizer.ts';
import { extractToolCards, toolLifecycleLabel } from './chat/tool-cards.ts';
import baseline from '../../../../tests/fixtures/tool-stream-baseline.json' with { type: 'json' };

const host = () => ({
  chatRunId: 'run', sessionKey: 'session', chatStream: '', chatStreamStartedAt: null,
  chatMessages: [], chatQueue: [], chatSending: true, lastError: null, chatThinkingText: '',
  chatMessageProjection: null as any,
  settings: { lastActiveSessionKey: '' }, applySettings() {}, refreshSessionsAfterChat: new Set(),
});
const meta = (seq: number) => ({ version: 1 as const, streamEpoch: 'epoch', runId: 'run', turnId: 'turn', subscriptionId: 'sub', fromSeq: seq, toSeq: seq });
afterEach(() => { vi.useRealTimers(); });

it('approval denial stays visible as unexecuted even after its result is saved', () => {
  const card = {
    kind: 'result' as const, name: 'mysql_query', phase: 'persisted' as const, outcome: 'error' as const,
    outputText: JSON.stringify({ success: false, errorCode: 'APPROVAL_REQUIRED', data: { approvalId: 'actual-request' } }),
  };
  expect(toolLifecycleLabel(card)).toBe('等待审批 · 尚未执行');
  expect(toolLifecycleLabel({ ...card, outputText: 'ordinary failure' })).toBe('执行失败');
  expect(toolLifecycleLabel({ ...card, outcome: 'unknown', outputText: 'uncertain' })).toContain('待确认');
});

it('display stream preserves separate same-name tool cards and text -> tools -> text ordering', () => {
  const state = host();
  let seq = 0;
  handleDirectAdapterEvent(state, {
    type: 'stream.snapshot', sessionKey: 'session', stream: meta(0),
    snapshot: { version: 1, runId: 'run', attempt: 1, sequence: 0, phase: 'generating', parts: [] },
  } as any);
  const delta = (operations: unknown[]) => handleDirectAdapterEvent(state, {
    type: 'stream.delta', sessionKey: 'session', stream: meta(++seq),
    projection: { version: 1, runId: 'run', attempt: 1, sequence: seq, operations },
  } as any);

  delta([{ type: 'part.start', messageId: 'm1', part: { id: 'text:0', type: 'text', text: 'before', source: 'fact', status: 'partial' } }]);
  delta([{ type: 'tool.state', messageId: 'm1', partId: 'tool:slow', event: { toolCallId: 'slow', name: 'query', phase: 'planned', occurredAt: 1, args: {} } }]);
  delta([{ type: 'tool.state', messageId: 'm1', partId: 'tool:slow', event: { toolCallId: 'slow', name: 'query', phase: 'queued', occurredAt: 2 } }]);
  const toolPart = (id: string) => getChatProjection(state, 'run')?.parts.find(p => p.part.type === 'tool_call' && p.part.call.id === id)?.part as any;
  expect(toolPart('slow').tool.startedAt).toBeUndefined();

  delta([{ type: 'tool.state', messageId: 'm1', partId: 'tool:slow', event: { toolCallId: 'slow', name: 'query', phase: 'running', occurredAt: 3, startedAt: 3, args: {} } }]);
  delta([{ type: 'tool.state', messageId: 'm1', partId: 'tool:fast', event: { toolCallId: 'fast', name: 'query', phase: 'running', occurredAt: 4, startedAt: 4, args: {} } }]);
  delta([{ type: 'tool.state', messageId: 'm1', partId: 'tool:fast', event: { toolCallId: 'fast', name: 'query', phase: 'settled', outcome: 'ok', occurredAt: 5, preview: { kind: 'text', text: 'ok', truncated: false } } }]);
  expect(toolPart('slow').tool.phase).toBe('running');
  expect(toolPart('fast').tool.phase).toBe('settled');

  delta([{ type: 'tool.state', messageId: 'm1', partId: 'tool:slow', event: { toolCallId: 'slow', name: 'query', phase: 'settled', outcome: 'unknown', occurredAt: 6, preview: { kind: 'text', text: 'unsettled', truncated: false } } }]);
  delta([{ type: 'tool.state', messageId: 'm1', partId: 'tool:fast', event: { toolCallId: 'fast', name: 'query', phase: 'persisted', occurredAt: 8 }, durable: { kind: 'checkpoint', reference: 'cp-1' } }]);
  delta([{ type: 'part.start', messageId: 'm2', part: { id: 'text:1', type: 'text', text: 'after', source: 'fact', status: 'partial' } }]);
  // Late overwrite on already-settled unknown tool & late progress on settled tool are rejected without altering projection
  const settledParts = structuredClone(getChatProjection(state, 'run')?.parts);
  delta([{ type: 'tool.state', messageId: 'm1', partId: 'tool:slow', event: { toolCallId: 'slow', name: 'query', phase: 'settled', outcome: 'ok', occurredAt: 9, preview: { kind: 'text', text: 'late', truncated: false } } }]);
  expect(getChatProjection(state, 'run')?.parts).toEqual(settledParts);

  const projection = getChatProjection(state, 'run')!;
  expect(projection.parts.map(p => p.part.id)).toEqual(['text:0', 'tool:slow', 'tool:fast', 'text:1']);
  expect(state.chatStream).toBe('after');
  expect(toolPart('slow').tool.outcome).toBe('unknown');
  expect(toolPart('slow').tool.preview.text).toBe('unsettled');

  const rows = messagePartsRenderRows({
    id: 'm1', role: 'assistant',
    messageParts: { version: 1, id: 'm1', role: 'assistant', runId: 'run', source: 'fact', status: 'partial', parts: [toolPart('slow')], legacy: { id: 'm1', role: 'assistant', content: '' } },
  })!;
  const card = extractToolCards(rows[0].message)[0];
  expect(toolLifecycleLabel(card)).toContain('结算未知');
  expect(toolLifecycleLabel(card)).toContain('3 ms');
});

it('retired legacy raw adapter frames and malformed display events are ignored without poisoning projection', () => {
  const state = host();
  for (const event of baseline.adapterEvents) handleDirectAdapterEvent(state, event as any);
  expect(getChatProjection(state, 'run')).toBeUndefined();
  handleDirectAdapterEvent(state, {
    type: 'stream.snapshot', sessionKey: 'session', stream: meta(1),
    snapshot: { version: 1, runId: 'run', attempt: 1, sequence: 1, phase: 'tools', parts: [
      { messageId: 'm1', part: { id: 'tool:valid', type: 'tool_call', source: 'fact', status: 'partial', call: { id: 'valid', type: 'function', function: { name: 'query', arguments: '{}' } },
        tool: { toolCallId: 'valid', name: 'query', phase: 'settled', outcome: 'ok', occurredAt: 2, preview: { kind: 'text', text: 'ok', truncated: false } } } },
    ] },
  } as any);
  expect(getChatProjection(state, 'run')?.parts.map(p => p.part.id)).toEqual(['tool:valid']);
});

it('terminal stream rejects late tool updates and resetChatProjection clears visible projection', () => {
  const state = host();
  handleDirectAdapterEvent(state, {
    type: 'stream.snapshot', sessionKey: 'session', stream: meta(1),
    snapshot: { version: 1, runId: 'run', attempt: 1, sequence: 1, phase: 'saving', terminal: 'failed', runState: 'failed', error: 'stopped', parts: [] },
  } as any);
  handleDirectAdapterEvent(state, {
    type: 'stream.delta', sessionKey: 'session', stream: meta(2),
    projection: { version: 1, runId: 'run', attempt: 1, sequence: 2, operations: [
      { type: 'tool.state', messageId: 'm1', partId: 'tool:late', event: { toolCallId: 'late', name: 'query', phase: 'settled', outcome: 'ok', occurredAt: 2 } },
    ] },
  } as any);
  expect(getChatProjection(state, 'run')?.parts).toEqual([]);
  resetChatProjection(state);
  expect(state.chatMessageProjection).toBeNull();
});
