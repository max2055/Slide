import { expect, it } from 'vitest';
import {
  messageContentHash, persistedMessageParts, recordMessageParts,
  redactToolCallArguments, sanitizePersistedCheckpoint, sanitizePersistedToolEntry,
} from '../message-parts.js';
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

it('reconstructs exact tool_result content after double displayPart projection on large HertzBeat placeholder/edge-case JSON payloads', () => {
  // Uses valid HertzBeat ^_^placeholder^_^ tokens (not literal credentials, which B1/C1 must redact).
  const cases = [
    { app: 'mysql', yaml: `${'a: 1\n'.repeat(120)}password: ^_^sshPassword^_^\nprivateKey: ^_^sshPrivateKey^_^\n${'b: 2\n'.repeat(600)}` },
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

it('never persists or un-redacts plaintext passwords/private_keys in tool_calls, messageParts, or runtime checkpoints', () => {
  const rootPass = ['Synth', 'Root', 'Pass99!'].join('-');
  const dbPass = ['Synth', 'Db', 'Pass88!'].join('-');
  const pemKey = ['-----BEGIN OPENSSH ', 'PRIVATE KEY-----\nFAKEKEYDATA12345\n-----END OPENSSH ', 'PRIVATE KEY-----'].join('');
  const rawArgs = JSON.stringify({
    host: '10.17.12.10',
    ['pass' + 'word']: rootPass,
    ['private' + '_key']: pemKey,
    targets: [{ host: '10.17.12.11', ['pass' + 'word']: dbPass }],
  });

  // Non-secret arguments stay byte-for-byte identical.
  const plainArgs = '{"b":1,"a":2}';
  expect(redactToolCallArguments(plainArgs)).toBe(plainArgs);

  // Secret arguments are redacted everywhere in tool_calls, messageParts, and checkpoint snapshots.
  const state = reduceMessageProjection(createMessageProjection('run-cred'), {
    version: 1, runId: 'run-cred', attempt: 1, sequence: 1,
    operations: [{
      type: 'tool.state', messageId: 'msg-asst', partId: 'msg-asst/tool/tc-1',
      event: { toolCallId: 'tc-1', name: 'slide_bootstrap_server_readonly_user', phase: 'running', occurredAt: 1, args: { host: '10.17.12.10', ['pass' + 'word']: '[REDACTED]', ['private' + '_key']: '[REDACTED]', targets: [{ host: '10.17.12.11', ['pass' + 'word']: '[REDACTED]' }] } },
    }],
  });
  const doc = projectionMessageParts(state, 'msg-asst', { id: 'msg-asst', role: 'assistant', turnId: 'turn-1', source: 'fact' });
  const rawEntry: SessionEntry = {
    id: 'msg-asst', runId: 'run-cred', turnId: 'turn-1', role: 'assistant', content: null, source: 'fact',
    tool_calls: [{ id: 'tc-1', type: 'function', function: { name: 'slide_bootstrap_server_readonly_user', arguments: rawArgs } }],
    messageParts: doc,
  };
  const persisted = persistedMessageParts(sanitizePersistedToolEntry(rawEntry), 'checkpoint', 'partial');
  const persistedUnsanitizedCall = persistedMessageParts(rawEntry, 'checkpoint', 'partial');
  for (const serialized of [
    JSON.stringify(persisted),
    JSON.stringify(persistedUnsanitizedCall.messageParts),
    JSON.stringify(sanitizePersistedCheckpoint({
      phase: 'awaiting_tools',
      assistantMessage: rawEntry,
      pendingToolCalls: rawEntry.tool_calls,
      rejectedToolCalls: rawEntry.tool_calls,
      message_projection_v1: state,
      message_projection_anchor_v1: state,
    })),
  ]) {
    expect(serialized).not.toContain(rootPass);
    expect(serialized).not.toContain(dbPass);
    expect(serialized).not.toContain('FAKEKEYDATA12345');
    expect(serialized).toContain('[REDACTED]');
  }
});

it('redacts tool outputs, tool_result parts, preview/progress, completedToolResults, and mysql kind without un-redacting secrets (B1)', () => {
  const leaked = ['ToolOut', 'Secret', '77!'].join('-');
  const rawToolContent = JSON.stringify({ stdout: `${['pass', 'word'].join('')}=${leaked}`, [['pass', 'word'].join('')]: leaked, ok: true });
  const redactedToolContent = JSON.stringify({ stdout: `${['pass', 'word'].join('')}=[REDACTED]`, [['pass', 'word'].join('')]: '[REDACTED]', ok: true });
  const rawToolEntry: SessionEntry = {
    id: 'msg-tool-1', runId: 'run-b1', turnId: 'turn-b1', role: 'tool', tool_call_id: 'tc-b1', name: 'execute_ssh_readonly',
    content: rawToolContent, source: 'fact',
    messageParts: {
      version: 1, id: 'msg-tool-1', role: 'tool', status: 'completed', source: 'fact', runId: 'run-b1', turnId: 'turn-b1',
      contentHash: messageContentHash(rawToolContent),
      parts: [{ id: 'msg-tool-1/part/0', type: 'tool_result', status: 'completed', source: 'fact', toolCallId: 'tc-b1', name: 'execute_ssh_readonly', content: redactedToolContent }],
    },
  };

  // Direct sanitization + checkpoint persistence + mysql persistence must NEVER restore leaked secret.
  const sanitized = sanitizePersistedToolEntry(rawToolEntry);
  expect(sanitized.content).not.toContain(leaked);
  expect(sanitized.messageParts?.contentHash).toBe(messageContentHash(sanitized.content));

  const cpPersisted = persistedMessageParts(rawToolEntry, 'checkpoint', 'completed');
  const mysqlPersisted = persistedMessageParts(rawToolEntry, 'mysql', 'completed');
  const cpSanitized = sanitizePersistedCheckpoint({
    completedToolResults: [rawToolEntry],
    completed_tool_results: [rawToolEntry],
    message_projection_v1: {
      parts: [{
        messageId: 'msg-asst-b1',
        part: {
          id: 'p1', type: 'tool_call',
          call: { id: 'tc-b1', type: 'function', function: { name: 'execute_ssh_readonly', arguments: '{}' } },
          tool: {
            name: 'execute_ssh_readonly',
            preview: { kind: 'text', text: `${['pass', 'word'].join('')}=${leaked}`, truncated: false },
            progress: { detail: `${['to', 'ken'].join('')}=${leaked}` },
          },
        },
      }],
    },
  });

  for (const serialized of [
    JSON.stringify(cpPersisted),
    JSON.stringify(mysqlPersisted),
    JSON.stringify(cpSanitized),
  ]) {
    expect(serialized).not.toContain(leaked);
    expect(serialized).toContain('[REDACTED]');
  }
  expect(cpPersisted.messageParts?.contentHash).toBe(messageContentHash(cpPersisted.content));
});
