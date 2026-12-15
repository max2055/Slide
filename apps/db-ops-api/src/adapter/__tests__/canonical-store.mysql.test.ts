import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise';
import { WebSocket, type WebSocketServer } from 'ws';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolRegistry, Session, checkpointFacts, migrateMessageParts, acknowledgeMessageParts, type SessionEntry, type LLMProvider } from '@slide/agent-core';
import { hydrateMessageProjection } from '@slide/agent-core/message-projection';
import { buildToolPreview, boundedToolValue } from '@slide/agent-core/tool-stream';
import { initializeMysqlFixtureSchema } from '../../testing/mysql-schema-fixture.js';
import { ActorContextService, signAccessToken, type ActorContext } from '../../auth/actor-context.js';
import { dbConnection } from '../../db-connection.js';
import { chatDatabaseService } from '../../chat-database-service.js';
import { CanonicalStore } from '../canonical-store.js';
import { DirectAdapter } from '../direct-adapter.js';
import { persistedMessageParts } from '../message-parts.js';
import { legacySessionJsonlPath, stableCheckpointHash } from '../legacy-state-migration.js';
import { runLegacyStateMaintenanceMigration } from '../legacy-state-migration-runner.js';

const port = Number(process.env.AGENT_RUN_TEST_MYSQL_PORT);
// Opt-in matches existing SQL qualifications; only a run with a real port is evidence.
describe.skipIf(!port)('T05-A canonical fact integrity with production MySQL', () => {
  const database = `canonical_integrity_${process.pid}_${randomUUID().replaceAll('-', '')}`;
  let admin: Pool, pool: Pool, store: CanonicalStore, actor: ActorContext, other: ActorContext;
  const cachedChat = chatDatabaseService as unknown as { pool: Pool | null };
  const priorChatPool = cachedChat.pool;
  beforeAll(async () => {
    const options = { host: '127.0.0.1', port, user: 'root', password: process.env.AGENT_RUN_TEST_MYSQL_PASSWORD ?? '', timezone: 'Z' };
    admin = mysql.createPool(options);
    await admin.query(`CREATE DATABASE ${database}`);
    pool = mysql.createPool({ ...options, database, connectionLimit: 10 });
    await initializeMysqlFixtureSchema(pool, { ...options, database });
    await pool.query("INSERT INTO users (id, username, password_hash) VALUES (7, 'fact-owner', 'not-a-login'), (8, 'other-owner', 'not-a-login')");
    await pool.query("INSERT INTO roles (name) VALUES ('chat-fixture')");
    await pool.query("INSERT INTO role_permissions (role_id, permission_id) SELECT r.id, p.id FROM roles r CROSS JOIN permissions p WHERE r.name = 'chat-fixture' AND p.code = 'chat:view'");
    await pool.query("INSERT INTO user_roles (user_id, role_id) SELECT u.id, r.id FROM users u CROSS JOIN roles r WHERE u.id IN (7, 8) AND r.name = 'chat-fixture'");
    const contexts = new ActorContextService(() => pool as never);
    const secret = randomUUID();
    actor = await contexts.authenticateAccessToken(signAccessToken(await contexts.loadActiveActor(7, 1), secret), secret);
    other = await contexts.authenticateAccessToken(signAccessToken(await contexts.loadActiveActor(8, 1), secret), secret);
    store = new CanonicalStore(() => pool as never);
  }, 60_000);
  beforeEach(async () => {
    vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool); cachedChat.pool = pool;
    for (const table of ['chat_session_shares', 'agent_canonical_facts', 'chat_messages', 'agent_runs', 'chat_sessions']) await pool.query(`DELETE FROM ${table}`);
    await pool.query("INSERT INTO chat_sessions (session_id, user_id, title) VALUES ('owned', 7, 'Owned'), ('other', 8, 'Other')");
    await chatDatabaseService.addMessage(actor, 'owned', { messageId: 'turn', role: 'user', content: 'inspect' });
    await chatDatabaseService.addMessage(actor, 'owned', { messageId: 'turn-2', role: 'user', content: 'second' });
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); cachedChat.pool = priorChatPool; });
  afterAll(async () => { await pool?.end(); if (admin) { await admin.query(`DROP DATABASE IF EXISTS ${database}`); await admin.end(); } });

  it('revoked chat permission rejects reads and writes without changing canonical facts', async () => {
    const before = await pool.query('SELECT * FROM chat_messages ORDER BY id');
    const facts = await rows();
    await pool.query('DELETE FROM user_roles WHERE user_id = 7');
    try {
      await expect(chatDatabaseService.getMessages(actor, 'owned')).rejects.toMatchObject({ code: 'CHAT_FORBIDDEN' });
      await expect(chatDatabaseService.addMessage(actor, 'owned', { messageId: 'denied', role: 'user', content: 'denied' }))
        .rejects.toMatchObject({ code: 'CHAT_FORBIDDEN' });
      expect(await pool.query('SELECT * FROM chat_messages ORDER BY id')).toEqual(before);
      expect(await rows()).toEqual(facts);
    } finally {
      await pool.query("INSERT INTO user_roles (user_id, role_id) SELECT 7, id FROM roles WHERE name = 'chat-fixture'");
    }
  });

  function intent(): SessionEntry {
    return migrateMessageParts({ id: 'intent', role: 'assistant', content: null, source: 'fact', runId: 'run', turnId: 'turn',
      metadata: { trace: { origin: 'fixture', tags: ['one', 'two'] } }, timestamp: '2026-10-12T00:00:00.000Z',
      tool_calls: [{ id: 'call', type: 'function', function: { name: 'read', arguments: '{}' } }] }, { status: 'partial' });
  }
  const result = (): SessionEntry => ({ id: 'result', role: 'tool', content: 'durable result', name: 'read', tool_call_id: 'call', source: 'fact', runId: 'run', turnId: 'turn' });
  const append = (entries: SessionEntry[], cp: Record<string, unknown> = { marker: 'before' }) => store.appendToolFacts(actor, 'owned', 'turn', entries, 1, cp);
  async function rows() { return (await pool.query<RowDataPacket[]>('SELECT * FROM agent_canonical_facts ORDER BY id'))[0]; }
  async function snapshot() { return { facts: await rows(), checkpoint: (await chatDatabaseService.getSessionMetadata(actor, 'owned'))?.canonicalRuntimeCheckpoint }; }
  async function rejectUnchanged(entries: SessionEntry[]) {
    const before = await snapshot();
    await expect(append(entries, { marker: 'after' })).rejects.toThrow('CANONICAL_ID_CONFLICT');
    expect(await snapshot()).toEqual(before);
  }

  it('round-trips a multi-megabyte UTF-8 fact and rejects a fact beyond 16 MiB atomically', async () => {
    const content = '"测'.repeat(1_000_000);
    await append([intent(), { ...result(), content }], { marker: 'settled' });
    const [[size]] = await pool.query<RowDataPacket[]>(
      "SELECT OCTET_LENGTH(entry_json) AS bytes FROM agent_canonical_facts WHERE message_id = 'result'");
    expect(size.bytes).toBeGreaterThan(8 * 1024 * 1024);
    expect((await store.getPage(actor, 'owned')).messages.find(fact => fact.id === 'result')?.content === content).toBe(true);
    const oversized = { ...result(), id: 'oversized', content: '"测'.repeat(1_300_000) };
    await expect(append([oversized], { marker: 'too-large' })).rejects.toThrow('CANONICAL_CAPACITY_EXCEEDED');
    const [[counts]] = await pool.query<RowDataPacket[]>('SELECT COUNT(*) AS facts FROM agent_canonical_facts');
    expect(counts.facts).toBe(2);
    expect((await chatDatabaseService.getSessionMetadata(actor, 'owned'))?.canonicalRuntimeCheckpoint).toEqual({ marker: 'settled' });
  }, 30_000);

  it('rejects checkpoints beyond 16 MiB atomically in appendToolFacts and saveCheckpoint', async () => {
    await append([intent()], { marker: 'settled' });
    const oversizedCheckpoint = {
      phase: 'tools_completed',
      completedToolResults: Array.from({ length: 4 }, (_, index) => ({
        role: 'tool', tool_call_id: `call-${index}`, name: 'query_metrics', content: 'x'.repeat(4_500_000),
      })),
    };
    await expect(append([result()], oversizedCheckpoint)).rejects.toThrow('CANONICAL_CAPACITY_EXCEEDED');
    const [[counts]] = await pool.query<RowDataPacket[]>('SELECT COUNT(*) AS facts FROM agent_canonical_facts');
    expect(counts.facts).toBe(1);
    expect((await chatDatabaseService.getSessionMetadata(actor, 'owned'))?.canonicalRuntimeCheckpoint).toEqual({ marker: 'settled' });
    await expect(store.saveCheckpoint(actor, 'owned', oversizedCheckpoint)).rejects.toThrow('CANONICAL_CAPACITY_EXCEEDED');
    expect((await chatDatabaseService.getSessionMetadata(actor, 'owned'))?.canonicalRuntimeCheckpoint).toEqual({ marker: 'settled' });
  }, 30_000);

  it('replays the entire payload concurrently without duplicate facts or new page identities', async () => {
    const entries = [intent(), result()]; await append(entries);
    const before = await rows();
    await Promise.all(Array.from({ length: 12 }, () => append(structuredClone(entries))));
    expect(await rows()).toEqual(before);
  });
  it('ignores JSON object member order but preserves array order', async () => {
    const entry = intent(); await append([entry]);
    const reordered = { ...entry, metadata: { trace: { tags: ['one', 'two'], origin: 'fixture' } } };
    await append([reordered]);
    reordered.metadata.trace.tags.reverse(); await rejectUnchanged([reordered]);
  });
  it.each(['metadata', 'timestamp', 'name', 'unknown-field', 'parts-text', 'parts-added', 'parts-legacy', 'parts-attempt', 'parts-request', 'parts-terminal', 'parts-tool'])('rejects same-ID %s changes atomically', async field => {
    const entry = intent(); await append([entry]); const changed = structuredClone(entry);
    if (field === 'metadata') changed.metadata = { trace: 'changed' };
    if (field === 'timestamp') changed.timestamp = '2026-10-12T00:01:00.000Z';
    if (field === 'name') changed.name = 'renamed';
    if (field === 'unknown-field') changed.extension = { changed: true };
    if (field === 'parts-text') changed.messageParts!.parts[0] = { ...changed.messageParts!.parts[0], type: 'text', text: 'different' };
    if (field === 'parts-added') changed.messageParts!.parts.push({ id: 'extra', type: 'text', text: 'different', status: 'partial', source: 'fact' });
    if (field === 'parts-legacy') changed.messageParts!.legacy.extension = 'different';
    if (field === 'parts-attempt') changed.messageParts!.attempt = 2;
    if (field === 'parts-request') changed.messageParts!.sourceRequestId = 'different';
    if (field === 'parts-terminal') changed.messageParts!.runTerminal = 'failed';
    if (field === 'parts-tool') changed.messageParts!.parts[0].tool = { toolCallId: 'call', name: 'read', phase: 'running', occurredAt: 1 };
    // Insert a new result before the conflict: both it and the checkpoint must roll back.
    await rejectUnchanged([result(), changed]);
  });
  it('promotes only partial to completed, preserving every other fact field and cursor', async () => {
    await append([intent()]); const prior = (await rows())[0];
    await append([intent(), result()], { marker: 'settled' });
    const settled = (await store.getPage(actor, 'owned')).messages.find(m => m.id === 'intent')!;
    expect(settled.messageParts!.status).toBe('completed');
    expect(settled.messageParts!.parts.every(p => p.status === 'completed')).toBe(true);
    expect(settled.metadata).toEqual(intent().metadata);
    expect((await rows())[0]).toMatchObject({ id: prior.id, turn_sequence: prior.turn_sequence, ordinal: prior.ordinal });
    await append([intent(), result()]);
    expect(await rows()).toHaveLength(2);
  });
  it('cannot modify immutable metadata even during an otherwise legal status promotion', async () => {
    await append([intent()]); const changed = intent(); changed.metadata = { changed: true };
    await rejectUnchanged([result(), changed]);
  });
  it('rejects completed to partial instead of reopening a durable fact', async () => {
    await append([intent(), result()]); await rejectUnchanged([intent()]);
  });
  it.each(['failed', 'discarded'] as const)('rejects a supplied %s terminal instead of silently converting it', async status => {
    const entry = intent(); await append([entry]); entry.messageParts!.status = status;
    await rejectUnchanged([entry]);
  });
  it('does not accept a same-ID replay under a different persisted turn', async () => {
    const entry = intent(); await append([entry]); const before = await snapshot();
    await expect(store.appendToolFacts(actor, 'owned', 'turn-2', [entry], 1, { marker: 'after' })).rejects.toThrow('CANONICAL_ID_CONFLICT');
    expect(await snapshot()).toEqual(before);
  });
  it.each(['document-durable', 'part-durable', 'part-terminal'])('rejects %s conflicts before storage normalization can erase them', async field => {
    const entry = intent(); await append([entry]);
    if (field === 'document-durable') entry.messageParts!.durable = { kind: 'mysql', reference: 'other' };
    if (field === 'part-durable') entry.messageParts!.parts[0].durable = { kind: 'checkpoint', reference: 'other' };
    if (field === 'part-terminal') entry.messageParts!.parts[0].status = 'failed';
    await rejectUnchanged([entry]);
  });
  it('persists planned to settled to persisted lifecycle data even with unchanged document status', async () => {
    const entry = intent();
    entry.messageParts!.parts[0].tool = { toolCallId: 'call', name: 'read', phase: 'planned', occurredAt: 1, args: {} };
    await append([entry]);
    const settled = structuredClone(entry);
    Object.assign(settled.messageParts!.parts[0].tool!, { phase: 'settled', occurredAt: 3, startedAt: 2, settledAt: 3, outcome: 'ok',
      preview: { kind: 'text', text: 'durable result', truncated: false } });
    // The result is not yet in this batch, so lifecycle changes must persist
    // without relying on a document-status UPDATE trigger.
    await append([settled]);
    expect((await store.getPage(actor, 'owned')).messages.find(m => m.id === 'intent')?.messageParts?.parts[0].tool).toEqual(settled.messageParts!.parts[0].tool);
    await append([settled, result()]);
    const persisted = structuredClone(settled);
    Object.assign(persisted.messageParts!.parts[0].tool!, { phase: 'persisted', occurredAt: 4, persistedAt: 4 });
    await append([persisted, result()]);
    expect((await store.getPage(actor, 'owned')).messages.find(m => m.id === 'intent')?.messageParts?.parts[0].tool).toEqual(persisted.messageParts!.parts[0].tool);
    await append([persisted, result()]);
    expect(await rows()).toHaveLength(2);
    const wrong = structuredClone(persisted); wrong.messageParts!.parts[0].tool!.preview!.text = 'replacement';
    await rejectUnchanged([wrong, result()]);
    await rejectUnchanged([settled, result()]);
  });
  it('serializes the legacy checkpoint result turn before its first commit, then accepts its equivalent projection', async () => {
    const fallback = checkpointFacts({ canonical_run_id: 'run', completedToolResults: [result()] }, 'run')[0];
    // Reproduce the actual DirectAdapter binding after checkpointFacts migration.
    fallback.messageParts!.turnId = 'run'; fallback.messageParts!.legacy.turnId = 'run'; fallback.turnId = 'turn';
    await append([intent(), fallback]);
    const persisted = (await store.getPage(actor, 'owned')).messages.find(m => m.id === 'result')!;
    expect(persisted.messageParts).toMatchObject({ turnId: 'turn', projectionMessageId: 'result', legacy: { turnId: 'turn' },
      parts: [{ sourceMessageId: 'result', generation: 'ended' }] });
    await append([intent(), persisted]);
    const conflict = structuredClone(persisted); conflict.messageParts!.legacy.metadata = { different: true };
    await rejectUnchanged([intent(), conflict]);
    const wrong = structuredClone(persisted); wrong.messageParts!.turnId = 'wrong';
    await rejectUnchanged([intent(), wrong]);
  });
  it('accepts pre-upgrade checkpoint defaults without rewriting committed legacy JSON', async () => {
    const fallback = migrateMessageParts(result(), { status: 'partial' });
    fallback.messageParts.turnId = 'run'; fallback.messageParts.legacy.turnId = 'run';
    const legacy = acknowledgeMessageParts(fallback, { status: 'completed', durable: { kind: 'checkpoint', reference: 'result' } });
    const [turns] = await pool.query<RowDataPacket[]>("SELECT id FROM chat_messages WHERE message_id = 'turn'");
    await pool.query('INSERT INTO agent_canonical_facts (session_id, message_id, turn_sequence, ordinal, entry_json) VALUES (?, ?, ?, ?, ?)',
      ['owned', 'result', turns[0].id, 10002, JSON.stringify(legacy)]);
    const before = await rows(); await append([fallback]); expect(await rows()).toEqual(before);
    const page = await store.getPage(actor, 'owned');
    expect(page.messages.find(m => m.id === 'result')?.messageParts?.legacy.turnId).toBe('turn');
    const changed = structuredClone(fallback); changed.metadata = { changed: true }; await rejectUnchanged([changed]);
  });
  it('never normalizes an arbitrary legacy turn mismatch away', async () => {
    const fallback = migrateMessageParts(result(), { status: 'partial' }); await append([fallback]);
    fallback.messageParts.legacy.turnId = 'wrong'; await rejectUnchanged([fallback]);
  });
  it('retains generating boundary identity when the projection reconstructs the document from its parts', async () => {
    const entry = migrateMessageParts({ ...intent(), messageParts: undefined }, { status: 'partial', attempt: 1, sourceRequestId: 'provider-request' });
    await append([entry, result()]);
    const reconstructed = (await store.getPage(actor, 'owned')).messages.find(m => m.id === 'intent')!;
    delete reconstructed.messageParts!.attempt; delete reconstructed.messageParts!.sourceRequestId;
    const before = await rows(); await append([reconstructed, result()]); expect(await rows()).toEqual(before);
    const wrong = structuredClone(reconstructed); wrong.messageParts!.parts[0].sourceRequestId = 'wrong';
    await rejectUnchanged([wrong, result()]);
  });
  it('replays a crash anchor lacking only the storage-owned persistence acknowledgement timestamp', async () => {
    const entry = intent(); entry.messageParts!.parts[0].tool = { toolCallId: 'call', name: 'read', phase: 'persisted', occurredAt: 3,
      startedAt: 1, settledAt: 2, persistedAt: 4, outcome: 'ok' };
    await append([entry, result()]); const before = await rows();
    const anchor = structuredClone(entry); delete anchor.messageParts!.parts[0].tool!.persistedAt;
    await append([anchor, result()]); expect(await rows()).toEqual(before);
    const conflict = structuredClone(anchor); conflict.metadata = { changed: true }; await rejectUnchanged([conflict, result()]);
    const wrong = structuredClone(entry); wrong.messageParts!.parts[0].tool!.persistedAt = 5; await rejectUnchanged([wrong, result()]);
  });
  it.each([{ success: true, rows: [{ result: 1 }] }, { text: 'x'.repeat(10_000) }])('reconstructs exact tool Parts from a proven display preview without changing the raw fact', async output => {
    const fact = result(); fact.content = JSON.stringify(output, null, 2);
    await append([fact]); const before = await rows();
    const projected = (await store.getPage(actor, 'owned')).messages.find(m => m.id === 'result')!;
    const part = projected.messageParts!.parts[0];
    if (part.type !== 'tool_result') throw new Error('TOOL_RESULT_EXPECTED');
    part.content = buildToolPreview(output, 'call').text;
    await append([projected]); expect(await rows()).toEqual(before);
    expect((await store.getPage(actor, 'owned')).messages.find(m => m.id === 'result')?.messageParts?.parts[0]).toMatchObject({ content: fact.content });
    part.content = 'arbitrary replacement'; await rejectUnchanged([projected]);
  });
  it('reconstructs the other display transform: bounded tool call arguments, while rejecting arbitrary argument replacement', async () => {
    const args = { sql: 'SELECT '.repeat(1000), token: 'fixture-value' };
    const entry = intent(); entry.tool_calls![0].function.arguments = JSON.stringify(args);
    delete entry.messageParts; const fact = migrateMessageParts(entry, { status: 'partial' });
    await append([fact]); const before = await rows();
    const projected = (await store.getPage(actor, 'owned')).messages.find(m => m.id === 'intent')!;
    const part = projected.messageParts!.parts[0];
    if (part.type !== 'tool_call') throw new Error('TOOL_CALL_EXPECTED');
    part.call.function.arguments = JSON.stringify(boundedToolValue(args));
    await append([projected]); expect(await rows()).toEqual(before);
    part.call.function.arguments = '{"sql":"arbitrary replacement"}'; await rejectUnchanged([projected]);
  });
  it('rejects wrong actor, session and ordinary read share append while preserving read access', async () => {
    await append([intent()]); const before = await snapshot();
    await expect(store.appendToolFacts(other, 'owned', 'turn', [result()], 1)).rejects.toThrow('Chat session not found');
    await expect(store.appendToolFacts(actor, 'other', 'turn', [result()], 1)).rejects.toThrow('Chat session not found');
    await chatDatabaseService.grantSessionShare(actor, 'owned', other.userId, 'read');
    expect((await store.getPage(other, 'owned')).messages.some(m => m.id === 'intent')).toBe(true);
    await expect(store.appendToolFacts(other, 'owned', 'turn', [result()], 1)).rejects.toThrow('Chat session not found');
    expect(await snapshot()).toEqual(before);
  });
  it('replays after actual COMMIT acknowledgement loss and rebuilds identical history/projection from SQL', async () => {
    const lostAck = new CanonicalStore(() => ({ query: pool.query.bind(pool), getConnection: async () => {
      const connection = await pool.getConnection();
      return { query: connection.query.bind(connection), beginTransaction: () => connection.beginTransaction(),
        commit: async () => { await connection.commit(); throw new Error('COMMIT_ACK_LOST'); },
        rollback: () => connection.rollback(), release: () => connection.release() };
    } }) as never);
    const entries = [intent(), result()];
    await expect(lostAck.appendToolFacts(actor, 'owned', 'turn', entries, 1, { marker: 'committed' })).rejects.toThrow('COMMIT_ACK_LOST');
    const before = await snapshot(); await append(entries, { marker: 'committed' }); expect(await snapshot()).toEqual(before);
    const page = await store.getPage(actor, 'owned'); const cold = await new CanonicalStore(() => pool as never).getPage(actor, 'owned');
    const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
    expect(hash(cold)).toBe(hash(page));
    const session = new Session('owned'); session.appendFacts(cold.messages); session.appendFacts(cold.messages);
    expect(session.messages).toHaveLength(cold.messages.length);
    expect(hash(hydrateMessageProjection('run', cold.messages.map(m => m.messageParts!)))).toBe(hash(hydrateMessageProjection('run', page.messages.map(m => m.messageParts!))));
  });

  it.each([0, 100_000])('real JWT/WS %i-byte tool checkpoints settle and a cold adapter resumes SQL facts without duplicate execution', async bodyBytes => {
    vi.stubEnv('AGENT_WS_HOST', '127.0.0.1'); vi.stubEnv('AGENT_WS_PORT', '0'); vi.stubEnv('SLIDE_MEMORY_PIPELINE_ENABLED', 'false');
    const secret = randomUUID(); vi.stubEnv('JWT_SECRET_KEY', secret);
    const contexts = new ActorContextService(() => pool as never);
    const workspace = await mkdtemp(join(tmpdir(), 't05-a-runtime-'));
    let toolCalls = 0, requests = 0; const observed: unknown[][] = [];
    const tools = new ToolRegistry();
    tools.register({ name: 'read', description: 'Read fixture', parameters: { type: 'object', properties: {} }, readOnly: true, concurrencySafe: true, exclusive: false, execute: async () => { toolCalls++; return { success: true, rows: [{ result: 1 }] }; } });
    const provider: LLMProvider = { getDefaultModel: () => 'controlled-fixture',
      getModelCapabilities: () => ({ model: 'controlled-fixture', contextWindowTokens: 200_000, preferredOutputTokens: 4096, source: 'configuration', version: 't05-a/v1' }),
      chat: async () => { throw new Error('NON_STREAMING_NOT_EXPECTED'); },
      chatStream: async (messages, _tools, callbacks) => {
        observed.push(messages); requests++;
        if (requests <= 2) {
          if (bodyBytes && requests === 1) await callbacks.onContentDelta?.('x'.repeat(bodyBytes));
          return { content: bodyBytes && requests === 1 ? 'x'.repeat(bodyBytes) : null, finishReason: 'tool_calls', toolCalls: ['runtime-call-1', 'runtime-call-2'].map(id => ({ id: `${requests}-${id}`, name: 'read', arguments: {} })), hasToolCalls: true, shouldExecuteTools: true, usage: {} };
        }
        await callbacks.onContentDelta?.('answer');
        return { content: 'answer', finishReason: 'stop', toolCalls: [], hasToolCalls: false, shouldExecuteTools: false, usage: {} };
      } };
    const adapters: DirectAdapter[] = []; const clients: WebSocket[] = [];
    const pending = new Set<Promise<void>>();
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const adapter = new DirectAdapter({ llmProvider: provider, tools, toolsForActor: () => tools, actorContextService: contexts, workspace });
        adapters.push(adapter); await adapter.start();
        const server = (adapter as unknown as { wsServer: WebSocketServer }).wsServer;
        if (!server.address()) await new Promise<void>(resolve => server.once('listening', resolve));
        const address = server.address(); if (typeof address === 'string') throw new Error('TCP_EXPECTED');
        const client = new WebSocket(`ws://127.0.0.1:${address.port}`); clients.push(client);
        const events: any[] = []; client.on('message', data => events.push(JSON.parse(data.toString())));
        await new Promise<void>((resolve, reject) => { client.once('open', resolve); client.once('error', reject); });
        const socket = [...server.clients][0]; const original = socket.listeners('message')[0] as (raw: unknown) => Promise<void>;
        socket.removeListener('message', original); socket.on('message', raw => {
          const handler = original.call(socket, raw); pending.add(handler); void handler.finally(() => pending.delete(handler));
        });
        client.send(JSON.stringify({ type: 'auth', token: signAccessToken(actor, secret) }));
        await vi.waitFor(() => expect(events.some(e => e.type === 'auth_ok')).toBe(true));
        client.send(JSON.stringify({ type: 'chat.send', sessionKey: 'owned', idempotencyKey: `runtime-${attempt}`, messageId: `request-${attempt}`, message: 'inspect' }));
        await vi.waitFor(() => expect(events.some(e => e.type === 'complete' || e.type === 'error')).toBe(true), { timeout: 10_000 });
        await Promise.all(pending);
        expect(events.find(e => e.type === 'error')).toBeUndefined();
        expect(events.find(e => e.type === 'complete')).toMatchObject({ finalContent: 'answer' });
        client.close(); await adapter.dispose(); adapters.pop();
      }
      expect(toolCalls).toBe(4); expect(await rows()).toHaveLength(6);
      expect(observed.at(-1)?.some((m: any) => m.role === 'tool' && m.content === JSON.stringify({ success: true, rows: [{ result: 1 }] }, null, 2))).toBe(true);
      const page = await store.getPage(actor, 'owned');
      expect(page.messages.filter(m => m.role === 'tool')).toHaveLength(4);
      expect(page.messages.find(m => m.role === 'tool')?.messageParts?.status).toBe('completed');
    } finally {
      clients.forEach(client => client.terminate()); await Promise.all(pending);
      await Promise.all(adapters.map(adapter => adapter.dispose())); await rm(workspace, { recursive: true, force: true });
    }
  }, 30_000);

  it('preserves active/newer checkpoints on repeat migration, rolls back atomically on checkpoint failure, maps db:<uid>:<sid> caches, and preserves cross-day timestamps (Round-13 P1-1/P1-2/P2-1)', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'slide-r13-legacy-'));
    try {
      // --- 1. P1-1c: Atomic rollback on checkpoint write failure, then clean retry ---
      const atomicWs = join(workspace, 'atomic');
      const taskKey = 'task-stopped-r13';
      const taskFile = legacySessionJsonlPath(atomicWs, taskKey);
      await mkdir(dirname(taskFile), { recursive: true });
      const legacyCp = {
        phase: 'response_ready',
        runtime_request_key: 'legacy-req-1',
        pendingToolCalls: [],
        completedToolResults: [],
      };
      await writeFile(
        taskFile,
        [
          JSON.stringify({ id: 'legacy_u1', role: 'user', content: 'What happened during backup?', timestamp: '2025-04-14T20:20:21.000Z' }),
          JSON.stringify({ _type: 'session', __meta__: true, sessionKey: taskKey, metadata: { runtime_checkpoint: legacyCp }, canonical_version: 1 }),
        ].join('\n') + '\n',
        'utf8',
      );

      await pool.query(
        `CREATE TRIGGER r13_simulate_cp_fault BEFORE UPDATE ON chat_sessions FOR EACH ROW
         BEGIN
           IF NEW.session_id = 'task-stopped-r13' AND JSON_EXTRACT(NEW.metadata, '$.canonicalRuntimeCheckpoint') IS NOT NULL THEN
             SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'R13_INJECTED_CHECKPOINT_FAULT';
           END IF;
         END`,
      );
      try {
        await expect(runLegacyStateMaintenanceMigration({
          workspace: atomicWs,
          pool,
          skipMemory: true,
          markMigrated: true,
          createMissingSessions: true,
          ownerUserId: 7,
        })).rejects.toThrow(/R13_INJECTED_CHECKPOINT_FAULT/);
      } finally {
        await pool.query('DROP TRIGGER IF EXISTS r13_simulate_cp_fault');
      }

      // Atomic rollback left 0 session rows, 0 message rows, and no migrated marker
      const [sessAfterFail] = await pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM chat_sessions WHERE session_id = ?', [taskKey]);
      const [msgAfterFail] = await pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM chat_messages WHERE session_id = ?', [taskKey]);
      expect(Number(sessAfterFail[0].n)).toBe(0);
      expect(Number(msgAfterFail[0].n)).toBe(0);
      expect(await stat(`${taskFile}.migrated.json`).then(() => true, () => false)).toBe(false);

      // Clean retry commits session + message + checkpoint atomically
      const firstRun = await runLegacyStateMaintenanceMigration({
        workspace: atomicWs,
        pool,
        skipMemory: true,
        markMigrated: true,
        createMissingSessions: true,
        ownerUserId: 7,
      });
      expect(firstRun.verified).toBe(true);
      expect(firstRun.sessions[0]?.result).toMatchObject({
        found: true,
        targetSessionId: taskKey,
        checkpointMigrated: true,
        checkpointDisposition: 'migrated',
        verified: true,
      });

      // --- 2. P1-1a: Active awaiting_tools run is preserved on repeat CLI run ---
      const activeRunId = randomUUID();
      await pool.query(
        `INSERT INTO agent_runs (id, actor_id, session_id, message_id, idempotency_key, state, expires_at)
         VALUES (?, 7, ?, ?, ?, 'running', DATE_ADD(NOW(), INTERVAL 1 HOUR))`,
        [activeRunId, taskKey, `run_${activeRunId}_user`, `idem-${activeRunId}`],
      );
      const livePendingCp = {
        phase: 'awaiting_tools',
        canonical_run_id: activeRunId,
        runtime_request_key: createHash('sha256').update(`idem-${activeRunId}`).digest('hex'),
        pendingToolCalls: [{ id: 'tc-live-1', type: 'function', function: { name: 'inspect_readonly', arguments: '{}' } }],
        completedToolResults: [],
      };
      await store.saveCheckpoint(actor, taskKey, livePendingCp);

      const repeatActive = await runLegacyStateMaintenanceMigration({
        workspace: atomicWs,
        pool,
        skipMemory: true,
        markMigrated: true,
      });
      expect(repeatActive.verified).toBe(true);
      expect(repeatActive.sessions[0]?.result).toMatchObject({
        skipped: true,
        skipReason: 'already_imported_target_run_active',
        checkpointDisposition: 'preserved_existing',
        checkpointMigrated: false,
        verified: true,
      });
      const cpAfterRepeatActive = (await chatDatabaseService.getSessionMetadata(actor, taskKey, 'append'))?.canonicalRuntimeCheckpoint as Record<string, unknown>;
      expect(stableCheckpointHash(cpAfterRepeatActive)).toBe(stableCheckpointHash(livePendingCp));
      expect(cpAfterRepeatActive.phase).toBe('awaiting_tools');
      expect((cpAfterRepeatActive.pendingToolCalls as unknown[]).length).toBe(1);

      // --- 3. P1-1b: Newer completed run checkpoint preserved on unchanged repeat, conflict fails closed on modified source ---
      await pool.query("UPDATE agent_runs SET state = 'completed', finished_at = NOW() WHERE id = ?", [activeRunId]);
      const newerCompletedCp = {
        phase: 'response_ready',
        canonical_run_id: activeRunId,
        runtime_request_key: createHash('sha256').update(`idem-${activeRunId}`).digest('hex'),
        pendingToolCalls: [],
        completedToolResults: [],
      };
      await store.saveCheckpoint(actor, taskKey, newerCompletedCp);

      const repeatCompleted = await runLegacyStateMaintenanceMigration({
        workspace: atomicWs,
        pool,
        skipMemory: true,
        markMigrated: true,
      });
      expect(repeatCompleted.verified).toBe(true);
      expect(repeatCompleted.sessions[0]?.result).toMatchObject({
        skipped: true,
        skipReason: 'already_imported_target_checkpoint_advanced',
        checkpointDisposition: 'preserved_existing',
        verified: true,
      });
      const cpAfterRepeatCompleted = (await chatDatabaseService.getSessionMetadata(actor, taskKey, 'append'))?.canonicalRuntimeCheckpoint as Record<string, unknown>;
      expect(stableCheckpointHash(cpAfterRepeatCompleted)).toBe(stableCheckpointHash(newerCompletedCp));

      // Mutating the legacy source checkpoint causes a hash mismatch and MUST fail closed without overwriting MySQL
      const mutatedLegacyCp = { ...legacyCp, runtime_request_key: 'legacy-req-mutated' };
      await writeFile(
        taskFile,
        [
          JSON.stringify({ id: 'legacy_u1', role: 'user', content: 'What happened during backup?', timestamp: '2025-04-14T20:20:21.000Z' }),
          JSON.stringify({ _type: 'session', __meta__: true, sessionKey: taskKey, metadata: { runtime_checkpoint: mutatedLegacyCp }, canonical_version: 1 }),
        ].join('\n') + '\n',
        'utf8',
      );
      await expect(runLegacyStateMaintenanceMigration({
        workspace: atomicWs,
        pool,
        skipMemory: true,
        markMigrated: true,
      })).rejects.toThrow(/LEGACY_SESSION_CHECKPOINT_CONFLICT/);
      const cpAfterConflict = (await chatDatabaseService.getSessionMetadata(actor, taskKey, 'append'))?.canonicalRuntimeCheckpoint as Record<string, unknown>;
      expect(stableCheckpointHash(cpAfterConflict)).toBe(stableCheckpointHash(newerCompletedCp));

      // --- 4. P1-2: Legacy actor cache `db:<userId>:<sessionId>` discovery, logical key lookup, owner & authority guards ---
      const actorWs = join(workspace, 'actor-cache');
      const actorCacheKey = 'db:7:owned';
      const actorCacheFile = legacySessionJsonlPath(actorWs, actorCacheKey);
      await mkdir(dirname(actorCacheFile), { recursive: true });
      const ownedCompletedRunId = randomUUID();
      await pool.query(
        `INSERT INTO agent_runs (id, actor_id, session_id, message_id, idempotency_key, state, finished_at, expires_at)
         VALUES (?, 7, 'owned', 'turn', ?, 'completed', NOW(), DATE_ADD(NOW(), INTERVAL 1 HOUR))`,
        [ownedCompletedRunId, `idem-${ownedCompletedRunId}`],
      );
      await chatDatabaseService.addMessage(actor, 'owned', { messageId: `run_${ownedCompletedRunId}_assistant`, role: 'assistant', content: 'authoritative answer' });
      const ownedAuthoritativeCp = {
        phase: 'response_ready',
        canonical_run_id: ownedCompletedRunId,
        runtime_request_key: createHash('sha256').update(`idem-${ownedCompletedRunId}`).digest('hex'),
        pendingToolCalls: [],
      };
      await store.saveCheckpoint(actor, 'owned', ownedAuthoritativeCp);
      // Old DirectAdapter wrote only the cached user turn + old checkpoint under `db:7:owned`
      await writeFile(
        actorCacheFile,
        [
          JSON.stringify({ id: 'turn', role: 'user', content: 'inspect', timestamp: '2025-04-14T20:20:21.000Z' }),
          JSON.stringify({ _type: 'session', __meta__: true, sessionKey: actorCacheKey, metadata: { runtime_checkpoint: legacyCp }, canonical_version: 1 }),
        ].join('\n') + '\n',
        'utf8',
      );

      // (a) Auto-discovery resolves `db:7:owned` -> logical `owned`, audits skip, preserves authoritative MySQL checkpoint & rows
      const autoActor = await runLegacyStateMaintenanceMigration({
        workspace: actorWs,
        pool,
        skipMemory: true,
        markMigrated: true,
      });
      expect(autoActor.verified).toBe(true);
      expect(autoActor.sessions[0]?.result).toMatchObject({
        found: true,
        sourceKey: actorCacheKey,
        targetSessionId: 'owned',
        ownerUserId: 7,
        skipped: true,
        skipReason: 'actor_cache_already_persisted',
        checkpointDisposition: 'preserved_existing',
        verified: true,
      });
      expect(await stat(`${actorCacheFile}.migrated.json`).then(() => true, () => false)).toBe(true);
      const ownedPageAfter = await store.getPage(actor, 'owned');
      expect(ownedPageAfter.messages.map(m => m.content)).toEqual(['inspect', 'second', 'authoritative answer']);
      const ownedCpAfter = (await chatDatabaseService.getSessionMetadata(actor, 'owned', 'append'))?.canonicalRuntimeCheckpoint as Record<string, unknown>;
      expect(stableCheckpointHash(ownedCpAfter)).toBe(stableCheckpointHash(ownedAuthoritativeCp));

      // (b) Explicit logical `--session-key owned` resolves to `db:7:owned` rather than silent found=false
      const logicalActor = await runLegacyStateMaintenanceMigration({
        workspace: actorWs,
        pool,
        skipMemory: true,
        markMigrated: true,
        sessionKeys: ['owned'],
      });
      expect(logicalActor.verified).toBe(true);
      expect(logicalActor.sessions[0]?.result).toMatchObject({
        found: true,
        sourceKey: actorCacheKey,
        targetSessionId: 'owned',
        skipped: true,
        verified: true,
      });

      // (c) Auto-discovery with `--create-missing-sessions --owner-user-id 7` also succeeds with zero conflict
      const createFlagActor = await runLegacyStateMaintenanceMigration({
        workspace: actorWs,
        pool,
        skipMemory: true,
        markMigrated: true,
        createMissingSessions: true,
        ownerUserId: 7,
      });
      expect(createFlagActor.verified).toBe(true);

      // (d) Wrong owner (`db:8:owned`), unpersisted cache message, and orphan actor cache all fail closed
      const wrongOwnerWs = join(workspace, 'wrong-owner');
      const wrongOwnerFile = legacySessionJsonlPath(wrongOwnerWs, 'db:8:owned');
      await mkdir(dirname(wrongOwnerFile), { recursive: true });
      await writeFile(
        wrongOwnerFile,
        [
          JSON.stringify({ id: 'turn', role: 'user', content: 'inspect' }),
          JSON.stringify({ _type: 'session', __meta__: true, sessionKey: 'db:8:owned', metadata: {}, canonical_version: 1 }),
        ].join('\n') + '\n',
        'utf8',
      );
      await expect(runLegacyStateMaintenanceMigration({ workspace: wrongOwnerWs, pool, skipMemory: true }))
        .rejects.toThrow(/LEGACY_SESSION_OWNER_MISMATCH/);

      const unpersistedWs = join(workspace, 'unpersisted-actor');
      const unpersistedFile = legacySessionJsonlPath(unpersistedWs, 'db:7:owned');
      await mkdir(dirname(unpersistedFile), { recursive: true });
      await writeFile(
        unpersistedFile,
        [
          JSON.stringify({ id: 'turn', role: 'user', content: 'inspect' }),
          JSON.stringify({ id: 'uncommitted_msg', role: 'assistant', content: 'never committed to mysql' }),
          JSON.stringify({ _type: 'session', __meta__: true, sessionKey: 'db:7:owned', metadata: {}, canonical_version: 1 }),
        ].join('\n') + '\n',
        'utf8',
      );
      await expect(runLegacyStateMaintenanceMigration({ workspace: unpersistedWs, pool, skipMemory: true }))
        .rejects.toThrow(/LEGACY_ACTOR_CACHE_UNPERSISTED_MESSAGES/);

      const orphanWs = join(workspace, 'orphan-actor');
      const orphanFile = legacySessionJsonlPath(orphanWs, 'db:7:missing-session');
      await mkdir(dirname(orphanFile), { recursive: true });
      await writeFile(
        orphanFile,
        [
          JSON.stringify({ id: 'orphan_m1', role: 'user', content: 'orphan' }),
          JSON.stringify({ _type: 'session', __meta__: true, sessionKey: 'db:7:missing-session', metadata: {}, canonical_version: 1 }),
        ].join('\n') + '\n',
        'utf8',
      );
      await expect(runLegacyStateMaintenanceMigration({
        workspace: orphanWs,
        pool,
        skipMemory: true,
        createMissingSessions: true,
        ownerUserId: 7,
      })).rejects.toThrow(/LEGACY_ACTOR_SESSION_ORPHAN/);

      // --- 5. P2-1: Cross-day message timestamps, last_message_at, ordering, and missing/invalid timestamp warnings ---
      const timeWs = join(workspace, 'timestamps');
      const timeKey = 'plain-cross-day-r13';
      const timeFile = legacySessionJsonlPath(timeWs, timeKey);
      await mkdir(dirname(timeFile), { recursive: true });
      await writeFile(
        timeFile,
        [
          JSON.stringify({ id: 'day1_user', role: 'user', content: 'What is the reporting schedule?', timestamp: '2025-04-14T20:20:21.000Z' }),
          JSON.stringify({ id: 'day2_asst', role: 'assistant', content: 'Every Friday.', timestamp: '2025-04-15T07:12:26.000Z' }),
          JSON.stringify({ id: 'missing_ts', role: 'user', content: 'Follow-up without time' }),
          JSON.stringify({ id: 'bad_ts', role: 'assistant', content: 'Bad time format', timestamp: 'invalid-date-value' }),
          JSON.stringify({ _type: 'session', __meta__: true, sessionKey: timeKey, metadata: {}, canonical_version: 1 }),
        ].join('\n') + '\n',
        'utf8',
      );

      const timeRes = await runLegacyStateMaintenanceMigration({
        workspace: timeWs,
        pool,
        skipMemory: true,
        markMigrated: true,
        createMissingSessions: true,
        ownerUserId: 7,
      });
      expect(timeRes.verified).toBe(true);
      expect(timeRes.sessions[0]?.result.warnings).toEqual([
        'LEGACY_MESSAGE_TIMESTAMP_MISSING:missing_ts',
        'LEGACY_MESSAGE_TIMESTAMP_INVALID:bad_ts',
      ]);

      // Remove legacy directory completely and read back purely from MySQL
      await rm(join(timeWs, '.slide'), { recursive: true, force: true });
      const timePage = await store.getPage(actor, timeKey);
      expect(timePage.messages.slice(0, 2).map(m => ({ id: m.id, timestamp: m.timestamp }))).toEqual([
        { id: 'day1_user', timestamp: '2025-04-14T20:20:21.000Z' },
        { id: 'day2_asst', timestamp: '2025-04-15T07:12:26.000Z' },
      ]);

      // Verify clean cross-day session last_message_at without fallback rows
      const cleanTimeWs = join(workspace, 'timestamps-clean');
      const cleanTimeKey = 'plain-cross-day-clean-r13';
      const cleanTimeFile = legacySessionJsonlPath(cleanTimeWs, cleanTimeKey);
      await mkdir(dirname(cleanTimeFile), { recursive: true });
      await writeFile(
        cleanTimeFile,
        [
          JSON.stringify({ id: 'clean_day1', role: 'user', content: 'Day 1', timestamp: '2025-04-14T20:20:21.000Z' }),
          JSON.stringify({ id: 'clean_day2', role: 'assistant', content: 'Day 2', timestamp: '2025-04-15T07:12:26.000Z' }),
          JSON.stringify({ _type: 'session', __meta__: true, sessionKey: cleanTimeKey, metadata: {}, canonical_version: 1 }),
        ].join('\n') + '\n',
        'utf8',
      );
      const cleanTimeRes = await runLegacyStateMaintenanceMigration({
        workspace: cleanTimeWs,
        pool,
        skipMemory: true,
        markMigrated: true,
        createMissingSessions: true,
        ownerUserId: 7,
      });
      expect(cleanTimeRes.verified).toBe(true);
      expect(cleanTimeRes.sessions[0]?.result.warnings).toBeUndefined();
      const [sessMetaRows] = await pool.query<RowDataPacket[]>(
        "SELECT DATE_FORMAT(last_message_at, '%Y-%m-%d %H:%i:%s') AS last_fmt, message_count FROM chat_sessions WHERE session_id = ?",
        [cleanTimeKey],
      );
      expect(sessMetaRows[0]).toMatchObject({ last_fmt: '2025-04-15 07:12:26', message_count: 2 });

      // --- 6. Round-14 P1-1: Actor-owned sessions with single/two-turn tool facts reconcile across all 3 CLI paths ---
      const toolActorWs = join(workspace, 'actor-tool-facts');
      const toolSessionId = 'owned-tools-r14';
      const toolActorKey = `db:${actor.userId}:${toolSessionId}`;
      const toolActorFile = legacySessionJsonlPath(toolActorWs, toolActorKey);
      await mkdir(dirname(toolActorFile), { recursive: true });
      await pool.query(
        'INSERT INTO chat_sessions (session_id, user_id, title) VALUES (?, ?, ?)',
        [toolSessionId, actor.userId, 'Actor With Tools'],
      );
      const run1 = randomUUID();
      const turn1Id = `run_${run1}_user`;
      await chatDatabaseService.addMessage(actor, toolSessionId, { messageId: turn1Id, role: 'user', content: 'turn 1 read' });
      const fact1AsstId = 'model_turn1_r14';
      const fact1ToolId = 'cp_turn1_tool_r14';
      const fact1Asst = {
        id: fact1AsstId,
        role: 'assistant' as const,
        content: '',
        source: 'fact' as const,
        runId: run1,
        turnId: turn1Id,
        tool_calls: [{ id: 'call_t1', type: 'function' as const, function: { name: 'inspect_ro', arguments: '{"k":1}' } }],
        messageParts: {
          version: 1 as const,
          id: fact1AsstId,
          role: 'assistant' as const,
          source: 'fact' as const,
          runId: run1,
          turnId: turn1Id,
          status: 'completed' as const,
          durable: { kind: 'checkpoint' as const, reference: fact1AsstId },
          parts: [{
            id: `${fact1AsstId}/part/0`,
            type: 'tool_call' as const,
            source: 'fact' as const,
            status: 'completed' as const,
            durable: { kind: 'checkpoint' as const, reference: fact1AsstId },
            call: { id: 'call_t1', type: 'function' as const, function: { name: 'inspect_ro', arguments: '{"k":1}' } },
            tool: {
              callId: 'call_t1',
              name: 'inspect_ro',
              phase: 'persisted' as const,
              outcome: 'ok' as const,
              occurredAt: 1797291062100,
              startedAt: 1797291062095,
              settledAt: 1797291062100,
              persistedAt: 1797291062105,
              preview: { kind: 'json' as const, text: '{"v":1}', truncated: false },
            },
          }],
          legacy: {
            role: 'assistant' as const,
            content: '',
            tool_calls: [{ id: 'call_t1', type: 'function' as const, function: { name: 'inspect_ro', arguments: '{"k":1}' } }],
            turnId: turn1Id,
          },
        },
      };
      const fact1Tool = {
        id: fact1ToolId,
        role: 'tool' as const,
        tool_call_id: 'call_t1',
        name: 'inspect_ro',
        content: '{"v":1}',
        source: 'fact' as const,
        runId: run1,
        turnId: turn1Id,
      };
      await store.appendToolFacts(actor, toolSessionId, turn1Id, [fact1Asst as any, fact1Tool as any], 0);
      await chatDatabaseService.addMessage(actor, toolSessionId, { messageId: `run_${run1}_assistant`, role: 'assistant', content: 'turn 1 answer' });

      const run2 = randomUUID();
      const turn2Id = `run_${run2}_user`;
      await chatDatabaseService.addMessage(actor, toolSessionId, { messageId: turn2Id, role: 'user', content: 'turn 2 read' });
      const fact2AsstId = 'model_turn2_r14';
      const fact2ToolId = 'cp_turn2_tool_r14';
      const fact2AsstPersisted = {
        id: fact2AsstId,
        role: 'assistant' as const,
        content: '',
        source: 'fact' as const,
        runId: run2,
        turnId: turn2Id,
        tool_calls: [{ id: 'call_t2', type: 'function' as const, function: { name: 'inspect_ro', arguments: '{"k":2}' } }],
        messageParts: {
          version: 1 as const,
          id: fact2AsstId,
          role: 'assistant' as const,
          source: 'fact' as const,
          runId: run2,
          turnId: turn2Id,
          status: 'completed' as const,
          durable: { kind: 'checkpoint' as const, reference: fact2AsstId },
          parts: [{
            id: `${fact2AsstId}/part/0`,
            type: 'tool_call' as const,
            source: 'fact' as const,
            status: 'completed' as const,
            durable: { kind: 'checkpoint' as const, reference: fact2AsstId },
            call: { id: 'call_t2', type: 'function' as const, function: { name: 'inspect_ro', arguments: '{"k":2}' } },
            tool: {
              callId: 'call_t2',
              name: 'inspect_ro',
              phase: 'persisted' as const,
              outcome: 'ok' as const,
              occurredAt: 1797291063005,
              startedAt: 1797291063004,
              settledAt: 1797291063005,
              persistedAt: 1797291063011,
              preview: { kind: 'json' as const, text: '{"v":2}', truncated: false },
            },
          }],
          legacy: {
            role: 'assistant' as const,
            content: '',
            tool_calls: [{ id: 'call_t2', type: 'function' as const, function: { name: 'inspect_ro', arguments: '{"k":2}' } }],
            turnId: turn2Id,
          },
        },
      };
      const fact2ToolPersisted = {
        id: fact2ToolId,
        role: 'tool' as const,
        tool_call_id: 'call_t2',
        name: 'inspect_ro',
        content: '{"v":2}',
        source: 'fact' as const,
        runId: run2,
        turnId: turn2Id,
      };
      await store.appendToolFacts(actor, toolSessionId, turn2Id, [fact2AsstPersisted as any, fact2ToolPersisted as any], 1);
      await chatDatabaseService.addMessage(actor, toolSessionId, { messageId: `run_${run2}_assistant`, role: 'assistant', content: 'turn 2 answer' });
      const actorToolCp = { phase: 'final_response', canonical_run_id: run2, pendingToolCalls: [] };
      await store.saveCheckpoint(actor, toolSessionId, actorToolCp);

      // Build the exact legacy JSONL cache shape written by old SessionManager via persistedMessageParts(..., 'jsonl'):
      // durable.kind='jsonl', final turn assistant tool phase='planned', final turn tool result messageParts.turnId=run2.
      const jsonlFact1Asst = persistedMessageParts(structuredClone(fact1Asst) as any, 'jsonl', 'completed') as any;
      const jsonlFact1Tool = persistedMessageParts(
        { ...structuredClone(fact1Tool), messageParts: persistedMessageParts(structuredClone(fact1Tool) as any, 'checkpoint', 'completed').messageParts } as any,
        'jsonl',
        'completed',
      ) as any;
      const jsonlFact2AsstRaw = structuredClone(fact2AsstPersisted) as any;
      jsonlFact2AsstRaw.messageParts.parts[0].tool = {
        callId: 'call_t2',
        name: 'inspect_ro',
        phase: 'planned',
        occurredAt: 1797291062996,
      };
      const jsonlFact2Asst = persistedMessageParts(jsonlFact2AsstRaw, 'jsonl', 'completed') as any;
      const jsonlFact2Tool = persistedMessageParts(structuredClone(fact2ToolPersisted) as any, 'jsonl', 'completed') as any;
      jsonlFact2Tool.messageParts.turnId = run2;
      jsonlFact2Tool.messageParts.legacy.turnId = run2;
      delete jsonlFact2Tool.messageParts.projectionMessageId;
      delete jsonlFact2Tool.messageParts.parts[0].sourceMessageId;
      delete jsonlFact2Tool.messageParts.parts[0].generation;

      await writeFile(
        toolActorFile,
        [
          JSON.stringify({ id: turn1Id, role: 'user', content: 'turn 1 read' }),
          JSON.stringify(jsonlFact1Asst),
          JSON.stringify(jsonlFact1Tool),
          JSON.stringify({ id: `run_${run1}_assistant`, role: 'assistant', content: 'turn 1 answer' }),
          JSON.stringify({ id: turn2Id, role: 'user', content: 'turn 2 read' }),
          JSON.stringify(jsonlFact2Asst),
          JSON.stringify(jsonlFact2Tool),
          JSON.stringify({ _type: 'session', __meta__: true, sessionKey: toolActorKey, metadata: { runtime_checkpoint: actorToolCp }, canonical_version: 1 }),
        ].join('\n') + '\n',
        'utf8',
      );

      const [factsBeforeRows] = await pool.query<RowDataPacket[]>(
        'SELECT message_id, entry_json FROM agent_canonical_facts WHERE session_id = ? ORDER BY ordinal ASC',
        [toolSessionId],
      );
      expect(factsBeforeRows).toHaveLength(4);

      for (const runOpts of [
        { workspace: toolActorWs, pool, skipMemory: true, markMigrated: true },
        { workspace: toolActorWs, pool, skipMemory: true, markMigrated: true, sessionKeys: [toolSessionId] },
        { workspace: toolActorWs, pool, skipMemory: true, markMigrated: true, createMissingSessions: true, ownerUserId: actor.userId },
      ]) {
        const res = await runLegacyStateMaintenanceMigration(runOpts);
        expect(res.verified).toBe(true);
        expect(res.sessions[0]?.result).toMatchObject({
          found: true,
          sourceKey: toolActorKey,
          targetSessionId: toolSessionId,
          skipped: true,
          verified: true,
        });
      }
      const [factsAfterRows] = await pool.query<RowDataPacket[]>(
        'SELECT message_id, entry_json FROM agent_canonical_facts WHERE session_id = ? ORDER BY ordinal ASC',
        [toolSessionId],
      );
      expect(factsAfterRows).toEqual(factsBeforeRows);

      // Tampering with tool arguments inside the actor cache still fails closed
      const tamperedToolWs = join(workspace, 'actor-tool-tampered');
      const tamperedToolFile = legacySessionJsonlPath(tamperedToolWs, toolActorKey);
      await mkdir(dirname(tamperedToolFile), { recursive: true });
      const tamperedAsst = structuredClone(jsonlFact2Asst);
      tamperedAsst.tool_calls[0].function.arguments = '{"k":999}';
      tamperedAsst.messageParts.legacy.tool_calls[0].function.arguments = '{"k":999}';
      tamperedAsst.messageParts.parts[0].call.function.arguments = '{"k":999}';
      await writeFile(
        tamperedToolFile,
        [
          JSON.stringify({ id: turn2Id, role: 'user', content: 'turn 2 read' }),
          JSON.stringify(tamperedAsst),
          JSON.stringify({ _type: 'session', __meta__: true, sessionKey: toolActorKey, metadata: {}, canonical_version: 1 }),
        ].join('\n') + '\n',
        'utf8',
      );
      await expect(runLegacyStateMaintenanceMigration({ workspace: tamperedToolWs, pool, skipMemory: true }))
        .rejects.toThrow(`LEGACY_SESSION_FACT_CONFLICT:${fact2AsstId}`);

      // --- 7. Round-14 P2-2: Detect and repair wrong timestamps from prior-CLI migrated rows ---
      const priorCliWs = join(workspace, 'prior-cli-clock-drift');
      const priorCliKey = 'plain-prior-cli-r14';
      const priorCliFile = legacySessionJsonlPath(priorCliWs, priorCliKey);
      await mkdir(dirname(priorCliFile), { recursive: true });
      await writeFile(
        priorCliFile,
        [
          JSON.stringify({ id: 'p22_m1', role: 'user', content: 'Day 1 prompt', timestamp: '2025-04-14T20:20:21.000Z' }),
          JSON.stringify({ id: 'p22_m2', role: 'assistant', content: 'Day 2 answer', timestamp: '2025-04-15T07:12:26.000Z' }),
          JSON.stringify({ _type: 'session', __meta__: true, sessionKey: priorCliKey, metadata: {}, canonical_version: 1 }),
        ].join('\n') + '\n',
        'utf8',
      );
      // Seed DB state exactly as older `cc0afea67` CLI left it: wrong import-time `created_at` + `.migrated.json` marker
      await pool.query(
        'INSERT INTO chat_sessions (session_id, user_id, title) VALUES (?, ?, ?)',
        [priorCliKey, actor.userId, 'Prior CLI Session'],
      );
      await pool.query(
        `INSERT INTO chat_messages (session_id, message_id, role, content, metadata, created_at)
         VALUES (?, 'p22_m1', 'user', 'Day 1 prompt', JSON_OBJECT('legacyMigrated', true), '2026-12-14 23:39:11'),
                (?, 'p22_m2', 'assistant', 'Day 2 answer', JSON_OBJECT('legacyMigrated', true), '2026-12-14 23:39:11')`,
        [priorCliKey, priorCliKey],
      );
      await pool.query(
        "UPDATE chat_sessions SET message_count = 2, last_message_at = '2026-12-14 23:39:11' WHERE session_id = ?",
        [priorCliKey],
      );
      await writeFile(`${priorCliFile}.migrated.json`, JSON.stringify({ sessionKey: priorCliKey, verified: true }), 'utf8');

      // First run on updated CLI repairs both message timestamps and session last_message_at (never silently skips)
      const repairedRes = await runLegacyStateMaintenanceMigration({
        workspace: priorCliWs,
        pool,
        skipMemory: true,
        markMigrated: true,
      });
      expect(repairedRes.verified).toBe(true);
      expect(repairedRes.sessions[0]?.result).toMatchObject({
        skipped: false,
        verified: true,
        warnings: ['LEGACY_MESSAGE_TIMESTAMPS_REPAIRED:count=2'],
      });
      const [repairedRows] = await pool.query<RowDataPacket[]>(
        "SELECT message_id, DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s') AS fmt FROM chat_messages WHERE session_id = ? ORDER BY id ASC",
        [priorCliKey],
      );
      expect(repairedRows).toEqual([
        { message_id: 'p22_m1', fmt: '2025-04-14 20:20:21' },
        { message_id: 'p22_m2', fmt: '2025-04-15 07:12:26' },
      ]);
      const [repairedSession] = await pool.query<RowDataPacket[]>(
        "SELECT DATE_FORMAT(last_message_at, '%Y-%m-%d %H:%i:%s') AS last_fmt FROM chat_sessions WHERE session_id = ?",
        [priorCliKey],
      );
      expect(repairedSession[0]?.last_fmt).toBe('2025-04-15 07:12:26');

      // Second run confirms exact dates and skips cleanly with zero warnings
      const repeatAfterRepair = await runLegacyStateMaintenanceMigration({
        workspace: priorCliWs,
        pool,
        skipMemory: true,
        markMigrated: true,
      });
      expect(repeatAfterRepair.verified).toBe(true);
      expect(repeatAfterRepair.sessions[0]?.result).toMatchObject({
        skipped: true,
        verified: true,
      });
      expect(repeatAfterRepair.sessions[0]?.result.warnings).toBeUndefined();

      // If an active run is holding the session, drifted timestamps are NOT silently marked verified=true
      await pool.query("UPDATE chat_messages SET created_at = '2026-12-14 23:39:11' WHERE session_id = ?", [priorCliKey]);
      await pool.query(
        `INSERT INTO agent_runs (id, session_id, actor_id, message_id, idempotency_key, state, expires_at)
         VALUES ('run_active_p22', ?, ?, 'p22_m1', 'idem_active_p22', 'running', DATE_ADD(NOW(), INTERVAL 1 HOUR))`,
        [priorCliKey, actor.userId],
      );
      const activeRunDrift = await runLegacyStateMaintenanceMigration({
        workspace: priorCliWs,
        pool,
        skipMemory: true,
        markMigrated: false,
      });
      expect(activeRunDrift.verified).toBe(false);
      expect(activeRunDrift.sessions[0]?.result.verified).toBe(false);
      expect(activeRunDrift.sessions[0]?.result.warnings).toContain('LEGACY_MESSAGE_TIMESTAMP_MISMATCH_DEFERRED_ACTIVE_RUN:count=2');
      await pool.query("DELETE FROM agent_runs WHERE id = 'run_active_p22'");
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  }, 30_000);
});
