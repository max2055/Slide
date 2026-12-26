import { afterEach, expect, it, vi } from 'vitest';
import { acknowledgeMessageParts, compatibleMessageParts, migrateMessageParts, projectProviderMessages, readMessageParts } from '../message-parts.js';
import { InMemorySessionStore, Session } from '../session.js';
import { checkpointFacts } from '../runtime/checkpoint.js';
import type { Message } from '../types.js';

afterEach(() => { vi.restoreAllMocks(); });
const call = { id: 'call', type: 'function' as const, function: { name: 'read', arguments: '{"sql":"SELECT 1"}' } };
const legacy: Message[] = [
  { id: 'policy', role: 'system', content: 'policy <think>literal</think>' }, { id: 'user', role: 'user', content: '' },
  { id: 'assistant', runId: 'run', turnId: 'user', role: 'assistant', content: '<think>中文 reasoning</think>\n answer', reasoning_content: 'required',
    thinking_blocks: [{ type: 'thinking', thinking: 'signed', signature: 'opaque' }, { type: 'redacted_thinking', data: 'opaque' }], tool_calls: [call] },
  { id: 'result', role: 'tool', content: 'result', tool_call_id: 'call', name: 'read' }, { id: 'null', role: 'assistant', content: null },
];
const image: Message = { id: 'image', role: 'user', content: [{ type: 'text', text: 'inspect ' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' }, _meta: { bytes: 5, tokens: 4096 } }, { type: 'text', text: ' exactly' }] };

it('roundtrips legacy messages, preserves links/signatures/version errors, and validates checkpoint/durable boundaries', () => {
  for (const m of legacy) {
    const doc = migrateMessageParts(m);
    expect([migrateMessageParts(doc), doc.messageParts.parts.map(p => p.id), 'legacy' in doc.messageParts]).toEqual([doc, migrateMessageParts(m).messageParts.parts.map(p => p.id), false]);
  }
  const aDoc = migrateMessageParts(legacy[2]).messageParts;
  expect([aDoc.parts.map(p => p.type), aDoc.parts.at(-1), migrateMessageParts(legacy[3]).messageParts.parts[0]]).toEqual([
    ['reasoning', 'text', 'reasoning', 'reasoning', 'reasoning', 'tool_call'], expect.objectContaining({ call }), expect.objectContaining({ type: 'tool_result', toolCallId: call.id }),
  ]);

  const future = { ...legacy[2], messageParts: { version: 99, raw: 'future-data' } } as unknown as Message;
  expect(() => migrateMessageParts(future)).toThrow('UNSUPPORTED_MESSAGE_PARTS_VERSION');
  expect([compatibleMessageParts(future), compatibleMessageParts({ ...legacy[2], thinking_blocks: {} as any })]).toEqual([future, { ...legacy[2], thinking_blocks: {} }]);

  expect(() => migrateMessageParts(legacy[0], { status: 'completed' })).toThrow('INVALID_PART_BOUNDARY');
  const partDoc = migrateMessageParts(legacy[2], { status: 'partial', attempt: 2, sourceRequestId: 'request' });
  for (const status of ['failed', 'discarded', 'completed'] as const) {
    const ack = acknowledgeMessageParts(partDoc, { status, durable: { kind: 'checkpoint', reference: 'cp' } });
    expect([ack.messageParts.parts.every(p => p.status === status && p.attempt === 2), ack.messageParts.parts.map(p => p.id)]).toEqual([true, partDoc.messageParts.parts.map(p => p.id)]);
  }
  const cp = { assistantMessage: { ...legacy[2], id: undefined }, completedToolResults: [legacy[3]], iteration: 2, stream_state_v1: { attempt: 2, sourceRequestId: 'req' } };
  const facts = checkpointFacts(cp, 'run');
  expect([facts[0].messageParts, checkpointFacts(cp, 'run')]).toEqual([expect.objectContaining({ status: 'partial', attempt: 2, sourceRequestId: 'req' }), facts]);
  const sCp = new Session('cp'); sCp.appendFacts(facts); sCp.appendFacts(facts); expect(sCp.messages).toHaveLength(2);

  const rt = migrateMessageParts({ id: 'runtime', source: 'runtime', role: 'user', content: 'notice' });
  const sNot = new Session('notice'); sNot.appendFacts([rt]);
  expect([rt.messageParts.parts[0].type, sNot.messages.length]).toEqual(['runtime_notice', 0]);
});

it('projects reasoning, images, files, and compacted text within policy and budget constraints', () => {
  const msgs = [legacy[2], legacy[1], legacy[2], legacy[3]];
  const proj = projectProviderMessages(msgs, { supportsVision: false, reasoning: 'tool-turn' });
  expect([proj[0].reasoning_content, proj[2].thinking_blocks, proj[2].reasoning_content, String(proj[2].content).includes('<think>')]).toEqual([undefined, legacy[2].thinking_blocks, 'required', false]);
  expect([projectProviderMessages(msgs, { supportsVision: false, reasoning: 'omit' }).every(m => !m.thinking_blocks && !m.reasoning_content), msgs[0].thinking_blocks]).toEqual([true, legacy[2].thinking_blocks]);

  const migImg = migrateMessageParts(image), hash = JSON.stringify(migImg);
  expect([projectProviderMessages([migImg], { supportsVision: true, reasoning: 'omit', budget: { maxBytes: 5, maxTokens: 4096 } })[0].content, JSON.stringify(migImg)]).toEqual([image.content, hash]);

  for (const [policy, input, err] of [
    [{ supportsVision: false, reasoning: 'omit' }, image, 'ATTACHMENT_UNSUPPORTED'],
    [{ supportsVision: true, reasoning: 'omit', budget: { maxBytes: 4, maxTokens: 4096 } }, image, 'ATTACHMENT_BUDGET_EXCEEDED'],
    [{ supportsVision: true, reasoning: 'omit', budget: { maxBytes: 5, maxTokens: 4095 } }, image, 'ATTACHMENT_BUDGET_EXCEEDED'],
    [{ supportsVision: true, reasoning: 'omit' }, { id: 'file', role: 'user', content: '', attachments: [{ kind: 'file', reference: 'source-file', bytes: 3 }] }, 'ATTACHMENT_UNSUPPORTED'],
    [{ supportsVision: true, reasoning: 'omit' }, { id: 'file', role: 'user', content: 'text', attachments: [{ kind: 'file', reference: 'expired', available: false, bytes: 3 }] }, 'ATTACHMENT_SOURCE_UNAVAILABLE'],
  ] as const) {
    const m = migrateMessageParts(input as unknown as Message), before = JSON.stringify(m);
    expect(() => projectProviderMessages([m], policy)).toThrow(err);
    expect(JSON.stringify(m)).toBe(before);
  }
  expect(() => projectProviderMessages([image, { ...image, id: 'image2' }], { supportsVision: true, reasoning: 'omit', budget: { maxBytes: 5, maxTokens: 8192 } })).toThrow('ATTACHMENT_BUDGET_EXCEEDED');
  expect(projectProviderMessages([{ id: 'file', role: 'user', content: 'text', attachments: [{ kind: 'file', reference: 'source-file', bytes: 3, text: 'abc' }] }], { supportsVision: false, reasoning: 'omit' })[0].content).toBe('textabc');

  const orig = migrateMessageParts(legacy[2]);
  expect(projectProviderMessages([{ ...orig, source: 'derived', content: 'compact' }], { supportsVision: false, reasoning: 'omit' })[0].content).toBe('compact');
  expect(String(projectProviderMessages([{ ...orig, source: 'derived' }], { supportsVision: false, reasoning: 'omit' })[0].content)).not.toContain('<think>');

  const validDoc = { ...orig.messageParts, contentHash: 'a'.repeat(64) };
  expect(readMessageParts(validDoc).contentHash).toBe('a'.repeat(64));
  for (const bad of ['', 'A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), `${'a'.repeat(64)}\n`, null, 123]) {
    expect(() => readMessageParts({ ...orig.messageParts, contentHash: bad })).toThrow('INVALID_MESSAGE_PARTS');
  }
});

it('commits snapshots atomically, preserves failure/cancelled status, and keeps tool intent partial until settled', async () => {
  const mgr = new InMemorySessionStore({ maxCanonicalMessages: 2 }), s = mgr.getOrCreate('history');
  s.addMessage('user', 'old'); await mgr.save(s); const old = mgr.exportSnapshot('history');
  s.addMessage('assistant', 'candidate'); s.addMessage('user', 'overflow');
  await expect(mgr.save(s)).rejects.toThrow('CANONICAL_CAPACITY_EXCEEDED');
  expect([s.messages.at(-1)?.messageParts?.status, mgr.exportSnapshot('history')]).toEqual(['partial', old]);
  s.messages.pop(); await mgr.save(s); mgr.invalidate('history');
  const loaded = mgr.getOrCreate('history');
  expect([loaded.messages, loaded.messages.at(-1)?.messageParts?.status, loaded.messages.at(-1)?.content]).toEqual([s.messages, 'completed', 'candidate']);

  const unl = new InMemorySessionStore(), s2 = unl.getOrCreate('status-check');
  s2.addMessage('assistant', 'cancelled-prefix', { metadata: { stopReason: 'cancelled' } }); await unl.save(s2);
  expect(s2.messages.at(-1)?.messageParts?.status).toBe('partial');
  s2.addMessage('assistant', 'failed-prefix', { metadata: { stopReason: 'error' } }); await unl.save(s2);
  expect(s2.messages.at(-1)?.messageParts?.status).toBe('failed');

  const s3 = unl.getOrCreate('intent');
  s3.addMessage('user', 'read'); s3.addMessage('assistant', null, { tool_calls: [call] });
  await unl.save(s3); expect(s3.messages[1].messageParts?.status).toBe('partial');
  unl.invalidate('intent'); expect(unl.getOrCreate('intent').messages[1].messageParts?.status).toBe('partial');
  s3.addMessage('tool', 'settled', { tool_call_id: call.id });
  await unl.save(s3); expect(s3.messages[1].messageParts?.status).toBe('completed');
});
