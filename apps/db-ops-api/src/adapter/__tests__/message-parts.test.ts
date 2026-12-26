import { expect, it } from 'vitest';
import { messageContentHash, persistedMessageParts, recordMessageParts } from '../message-parts.js';
import { createMessageProjection, projectionDocuments, projectionMessageParts, reduceMessageProjection } from '@slide/agent-core/message-projection';
import type { PartStatus, SessionEntry } from '@slide/agent-core';

it.each<PartStatus>(['partial', 'completed', 'failed', 'discarded'])('MAX-471 preserves validated %s history without writing or changing part boundaries', status => {
  const entry = persistedMessageParts({ id: 'history', role: 'assistant', content: 'stored text' } as SessionEntry, 'mysql', status);
  const row = { message_id: entry.id!, role: entry.role, content: entry.content as string, metadata: { messageParts: entry.messageParts, stopReason: 'completed' } };
  const before = structuredClone(row);
  expect(recordMessageParts({ ...row, metadata: { messageParts: entry.messageParts } }).messageParts).toEqual(entry.messageParts);
  expect(recordMessageParts(row).messageParts).toEqual(entry.messageParts);
  expect(recordMessageParts({ ...row, metadata: JSON.stringify(row.metadata) }).messageParts).toEqual(entry.messageParts);
  expect(row).toEqual(before);
});

it.each([['cancelled', 'partial'], ['timed_out', 'partial'], ['failed', 'failed'], ['discarded', 'discarded'], [undefined, 'completed']])('MAX-471 derives missing status from %s', (stopReason, status) => {
  const row = { message_id: 'legacy', role: 'assistant' as const, content: 'old text', metadata: { stopReason } };
  expect(recordMessageParts(row).messageParts).toMatchObject({ status, contentHash: messageContentHash('old text'), parts: [{ type: 'text', text: 'old text' }] });
});

it('MAX-471 validates documents before trusting status and retains old text for malformed documents', () => {
  const entry = persistedMessageParts({ id: 'history', role: 'assistant', content: 'stored text' } as SessionEntry, 'mysql', 'partial');
  const doc = { ...entry.messageParts!, parts: [{ id: 'bad', type: 'text', text: 42 }] };
  expect(recordMessageParts({ message_id: 'history', role: 'assistant', content: 'stored text', metadata: { messageParts: doc } }).messageParts)
    .toMatchObject({ status: 'completed', contentHash: messageContentHash('stored text'), parts: [{ type: 'text', text: 'stored text' }] });

  const missingHash = structuredClone(entry.messageParts!);
  delete missingHash.contentHash;
  expect(recordMessageParts({ message_id: 'history', role: 'assistant', content: 'stored text', metadata: { messageParts: missingHash } }).messageParts)
    .toMatchObject({ status: 'completed', contentHash: messageContentHash('stored text'), parts: [{ type: 'text', text: 'stored text' }] });

  const mismatchedHash = { ...entry.messageParts!, contentHash: '0'.repeat(64) };
  expect(recordMessageParts({ message_id: 'history', role: 'assistant', content: 'stored text', metadata: { messageParts: mismatchedHash } }).messageParts)
    .toMatchObject({ status: 'completed', contentHash: messageContentHash('stored text'), parts: [{ type: 'text', text: 'stored text' }] });

  expect(recordMessageParts({ message_id: 'history', role: 'assistant', content: 'tampered text', metadata: { messageParts: entry.messageParts } }).messageParts)
    .toMatchObject({ status: 'completed', contentHash: messageContentHash('tampered text'), parts: [{ type: 'text', text: 'tampered text' }] });
});

it('reconstructs exact tool_result content after double displayPart projection on large redacted/edge-case JSON payloads', () => {
  const cases = [
    { app: 'mysql', yaml: `${'a: 1\n'.repeat(120)}password: synthetic-pass\nprivateKey: key\n${'b: 2\n'.repeat(600)}` },
    { label: 'password:', pad: 'x'.repeat(5000) },
  ];
  for (const [idx, payload] of cases.entries()) {
    const raw = JSON.stringify(payload);
    const id = `cp_tool_${idx}`;
    const initial = persistedMessageParts({ id, runId: 'run-1', turnId: 'turn-1', role: 'tool', tool_call_id: `call-${idx}`, name: 'slide_get_hertzbeat_template', content: raw } as SessionEntry, 'checkpoint', 'completed');
    const docs = projectionDocuments([initial.messageParts!]);
    const state = reduceMessageProjection(createMessageProjection('run-1'), { version: 1, runId: 'run-1', attempt: 1, sequence: 1, operations: [{ type: 'parts.persisted', documents: docs }] });
    const entryMeta = { id, runId: 'run-1', turnId: 'turn-1', role: 'tool' as const, tool_call_id: `call-${idx}`, name: 'slide_get_hertzbeat_template', content: raw, source: 'fact' as const };
    const projectedDoc = projectionMessageParts(state, id, entryMeta);
    const rePersisted = persistedMessageParts({ ...entryMeta, messageParts: projectedDoc }, 'checkpoint', 'completed');
    expect(rePersisted.messageParts?.parts[0]).toMatchObject({ type: 'tool_result', content: raw });
  }
});
