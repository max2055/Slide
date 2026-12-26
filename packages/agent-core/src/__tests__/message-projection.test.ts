import { describe, expect, it } from 'vitest';
import * as projection from '../message-projection.js';
import { acknowledgeMessageParts, migrateMessageParts, type MessagePart } from '../message-parts.js';

const text = (id: string, value = ''): MessagePart => ({ id, source: 'fact', type: 'text', text: value, status: 'partial' });
const reasoning = (id: string, value = ''): MessagePart => ({ id, source: 'fact', type: 'reasoning', format: 'reasoning_content', text: value, status: 'partial' });
const durable = { kind: 'checkpoint' as const, reference: 'anchor-1' };
const start = (part: MessagePart) => ({ type: 'part.start' as const, messageId: 'message', part });
const tool = (phase: 'running' | 'settled' | 'persisted', outcome?: 'ok' | 'unknown') => ({
  type: 'tool.state' as const, messageId: 'message', partId: 'call/part',
  event: { toolCallId: 'call', name: 'query', phase, occurredAt: 1, outcome }, ...(phase === 'persisted' ? { durable } : {}),
});
const apply = (state: projection.MessageProjection, operations: projection.ProjectionOperation[], attempt = state.attempt) =>
  projection.reduceMessageProjection(state, { version: 1, runId: 'run', sequence: state.sequence + 1, attempt, operations });

describe('one message projection for live, history and recovery', () => {
  it('orders parts, separates persistence, drops invalid/duplicate mutations, and requires storage evidence', () => {
    let s1 = apply(projection.createMessageProjection('run'), [
      start(reasoning('r')), { type: 'part.append', partId: 'r', text: 'inspect' }, { type: 'part.end', partId: 'r' },
      start(text('a')), { type: 'part.append', partId: 'a', text: 'before' }, { type: 'part.end', partId: 'a' }, tool('running'),
      tool('settled', 'ok'), start(text('b')), { type: 'part.replace', partId: 'b', text: 'after' }, { type: 'part.end', partId: 'b' },
    ]);
    expect([s1.parts.map(p => p.part.id), s1.parts.every(p => !p.part.durable)]).toEqual([['r', 'a', 'call/part', 'b'], true]);
    expect(s1.parts.filter(p => p.part.type === 'text').map(p => p.part)).toEqual([
      expect.objectContaining({ text: 'before', status: 'partial', generation: 'ended' }),
      expect.objectContaining({ text: 'after', status: 'partial', generation: 'ended' }),
    ]);
    s1 = apply(s1, [tool('persisted')]);
    expect(s1.parts[2].part).toMatchObject({ status: 'completed', durable, tool: { phase: 'persisted', outcome: 'ok' } });

    let s2 = apply(projection.createMessageProjection('run'), [start(text('a')), { type: 'part.append', partId: 'a', text: 'once' }]);
    const frame = { version: 1 as const, runId: 'run', sequence: 1, attempt: 0, operations: [{ type: 'part.append' as const, partId: 'a', text: 'twice' }] };
    expect(projection.reduceMessageProjection(s2, frame)).toBe(s2);
    expect(projection.reduceMessageProjection(s2, { ...frame, sequence: 99, operations: [{ type: 'part.append', partId: 'a', text: 4 } as any] })).toBe(s2);
    s2 = apply(s2, [{ type: 'part.end', partId: 'a' }]);
    expect(apply(s2, [{ type: 'part.replace', partId: 'a', text: 'late' }, start(text('a', 'duplicate'))]).parts).toEqual(s2.parts);
    s2 = apply(s2, [{ type: 'run.terminal', outcome: 'failed', error: 'storage failed' }]);
    expect([apply(s2, [{ type: 'run.terminal', outcome: 'completed', durable }]) === s2, apply(s2, [start(text('late'))], 2) === s2, s2.terminal]).toEqual([true, true, 'failed']);

    const s3 = projection.createMessageProjection('run');
    expect([apply(s3, [start({ ...text('a'), status: 'completed' })]) === s3, apply(s3, [{ ...tool('persisted'), durable: undefined }]) === s3, apply(s3, [{ type: 'run.terminal', outcome: 'completed' }]) === s3]).toEqual([true, true, true]);
  });

  it('resets atomically, matches live/snapshot/hydrated states, and resists regressive or conflicting events', () => {
    for (const safe of ['', 'safe']) {
      let s = apply(projection.createMessageProjection('run'), [
        start(text('bad', 'invalid')), start(reasoning('r', 'private tail')),
        start({ id: 'input', source: 'fact', status: 'partial', type: 'tool_input', toolCallId: 'unexecuted', text: '{"sql":' }), tool('running'), tool('settled', 'unknown'),
      ]);
      const anchor = { id: 'anchor', parts: safe ? [{ messageId: 'message', part: { ...text('safe', safe), generation: 'ended' as const, durable } }] : [] };
      s = apply(s, [{ type: 'stream.reset', anchor }], 1);
      expect(s.parts.map(p => p.part.id)).toEqual(safe ? ['call/part', 'safe'] : ['call/part']);
      const reset = apply(s, [{ type: 'stream.reset', anchor }], 1);
      expect([reset.parts, reset.parts[0].part]).toEqual([s.parts, expect.objectContaining({ tool: expect.objectContaining({ phase: 'settled', outcome: 'unknown' }) })]);
    }

    let live = apply(projection.createMessageProjection('run'), [start(reasoning('r', 'inspect')), { type: 'part.end', partId: 'r' }, start(text('a', 'answer')), { type: 'part.end', partId: 'a' }, tool('running'), tool('settled', 'ok')]);
    const snap = structuredClone(live), doc = migrateMessageParts({ id: 'message', runId: 'run', role: 'assistant', content: 'answer' }).messageParts;
    doc.parts = live.parts.map(p => p.part);
    const ack = acknowledgeMessageParts({ id: 'message', role: 'assistant', runId: 'run', content: 'answer', messageParts: doc } as any, { status: 'completed', durable }).messageParts;
    const ops: projection.ProjectionOperation[] = [{ type: 'parts.persisted', documents: [ack] }, { type: 'run.terminal', outcome: 'completed', durable }];
    live = apply(live, ops);
    expect([apply(projection.restoreMessageProjection(snap), ops), projection.hydrateMessageProjection('run', [ack]).parts, live.parts.every(p => p.part.status === 'completed' && p.part.durable)]).toEqual([live, live.parts, true]);

    const cDoc = migrateMessageParts({ id: 'm', runId: 'run', role: 'assistant', content: 'committed' }, { status: 'completed', durable }).messageParts;
    const hState = projection.hydrateMessageProjection('run', [cDoc]), hReset = apply(hState, [{ type: 'stream.reset', anchor: { id: 'old', parts: [] } }], 1);
    expect([hReset.parts, apply(hReset, [{ type: 'parts.persisted', documents: [{ ...cDoc, runId: 'other' }] }]) === hReset]).toEqual([hState.parts, true]);

    let multi = apply(projection.createMessageProjection('run'), [tool('settled', 'ok'), { ...tool('settled', 'unknown'), partId: 'second/part', event: { ...tool('settled', 'unknown').event, toolCallId: 'second' } }]);
    for (let i = 0; i < 2; i++) { multi = apply(multi, [{ type: 'stream.reset', anchor: { id: 'empty', parts: [] } }]); expect(multi.parts.map(p => p.part.id)).toEqual(['call/part', 'second/part']); }

    let dup = apply(projection.createMessageProjection('run'), [tool('settled', 'ok'), tool('persisted')]), prior = structuredClone(dup.parts);
    expect(apply(dup, [{ ...tool('persisted'), event: { ...tool('persisted').event, outcome: 'unknown', name: 'different' } }]).parts).toEqual(prior);

    let delayed = apply(projection.createMessageProjection('run'), [tool('running')]);
    const dDoc = migrateMessageParts({ id: 'message', runId: 'run', role: 'assistant', content: '' }).messageParts;
    dDoc.parts = structuredClone(delayed.parts.map(p => p.part));
    const dSaved = acknowledgeMessageParts({ id: 'message', role: 'assistant', runId: 'run', content: '', messageParts: dDoc } as any, { status: 'partial', durable }).messageParts;
    delayed = apply(apply(delayed, [tool('settled', 'unknown')]), [{ type: 'parts.persisted', documents: [dSaved] }]);
    expect(delayed.parts[0].part.tool).toMatchObject({ phase: 'settled', outcome: 'unknown' });

    const withInternal = { ...cDoc, contentHash: 'a'.repeat(64), legacy: { reasoning_content: 'hidden' }, extraInternal: 'drop' } as any;
    const wire = projection.projectionDocuments([withInternal])[0] as Record<string, unknown>;
    expect(['contentHash' in wire, 'legacy' in wire, 'extraInternal' in wire, wire.id]).toEqual([false, false, false, 'm']);
  });
});
