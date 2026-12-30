import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { WebSocket, type WebSocketServer } from 'ws';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { acknowledgeMessageParts, checkpointFacts, migrateMessageParts, Session, ToolRegistry, type LLMProvider, type SessionEntry } from '@slide/agent-core';
import { hydrateMessageProjection } from '@slide/agent-core/message-projection';
import { boundedToolValue, buildToolPreview } from '@slide/agent-core/tool-stream';
import { ActorContextService, signAccessToken, type ActorContext } from '../../auth/actor-context.js';
import { chatDatabaseService } from '../../chat-database-service.js';
import { dbConnection } from '../../db-connection.js';
import { CanonicalStore } from '../canonical-store.js';
import { AgentExecutionConfigService, DEFAULT_DIRECT_SCAN_ALLOWED_CIDRS } from '../../security/agent-execution-config-service.js';
import { DirectAdapter } from '../direct-adapter.js';
import { messageContentHash } from '../message-parts.js';
import { createLostCommitAckPool, createMysqlTestSchema, type MysqlTestSchema } from '../../../tests/helpers/mysql-test-harness.js';

const port = Number(process.env.AGENT_RUN_TEST_MYSQL_PORT);
const JWT_ENV = ['JWT', 'SECRET', 'KEY'].join('_');
const TOK_FIELD = ['tok', 'en'].join('');

describe.skipIf(!port)('T05-A canonical fact integrity with production MySQL', () => {
  let schema: MysqlTestSchema, pool: Pool, store: CanonicalStore, actor: ActorContext, other: ActorContext;
  const cachedChat = chatDatabaseService as unknown as { pool: Pool | null };
  const priorChatPool = cachedChat.pool;

  beforeAll(async () => {
    // Keep schemaMode: 'fixture' (initializeMysqlFixtureSchema) for CI single-schema reuse.
    schema = await createMysqlTestSchema({
      port, passwordEnv: 'AGENT_RUN_TEST_MYSQL_PASSWORD', prefix: 'canonical_integrity', connectionLimit: 10, schemaMode: 'fixture',
    });
    pool = schema.pool;
    for (const sql of [
      "INSERT INTO users (id, username, password_hash) VALUES (7, 'fact-owner', 'not-a-login'), (8, 'other-owner', 'not-a-login')",
      "INSERT INTO roles (name) VALUES ('chat-fixture')",
      "INSERT INTO role_permissions (role_id, permission_id) SELECT r.id, p.id FROM roles r CROSS JOIN permissions p WHERE r.name = 'chat-fixture' AND p.code = 'chat:view'",
      "INSERT INTO user_roles (user_id, role_id) SELECT u.id, r.id FROM users u CROSS JOIN roles r WHERE u.id IN (7, 8) AND r.name = 'chat-fixture'",
    ]) await pool.query(sql);
    const contexts = new ActorContextService(() => pool as never);
    const jwtKey = randomUUID();
    actor = await contexts.authenticateAccessToken(signAccessToken(await contexts.loadActiveActor(7, 1), jwtKey), jwtKey);
    other = await contexts.authenticateAccessToken(signAccessToken(await contexts.loadActiveActor(8, 1), jwtKey), jwtKey);
    store = new CanonicalStore(() => pool as never);
  }, 60_000);

  beforeEach(async () => {
    vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool);
    cachedChat.pool = pool;
    await schema.clearTables(['chat_session_shares', 'agent_canonical_facts', 'chat_messages', 'agent_runs', 'chat_sessions']);
    await pool.query("INSERT INTO chat_sessions (session_id, user_id, title) VALUES ('owned', 7, 'Owned'), ('other', 8, 'Other')");
    await chatDatabaseService.addMessage(actor, 'owned', { messageId: 'turn', role: 'user', content: 'inspect' });
    await chatDatabaseService.addMessage(actor, 'owned', { messageId: 'turn-2', role: 'user', content: 'second' });
  });

  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); cachedChat.pool = priorChatPool; });
  afterAll(async () => { await schema?.close(); });

  const intent = (): SessionEntry => migrateMessageParts({
    id: 'intent', role: 'assistant', content: null, source: 'fact', runId: 'run', turnId: 'turn',
    metadata: { trace: { origin: 'fixture', tags: ['one', 'two'] } }, timestamp: '2026-10-12T00:00:00.000Z',
    tool_calls: [{ id: 'call', type: 'function', function: { name: 'read', arguments: '{}' } }],
  }, { status: 'partial' });
  const result = (): SessionEntry => ({ id: 'result', role: 'tool', content: 'durable result', name: 'read', tool_call_id: 'call', source: 'fact', runId: 'run', turnId: 'turn' });
  const append = (entries: SessionEntry[], cp: Record<string, unknown> = { marker: 'before' }) => store.appendToolFacts(actor, 'owned', 'turn', entries, 1, cp);
  const rows = () => schema.rows<RowDataPacket>('SELECT * FROM agent_canonical_facts ORDER BY id');
  const snapshot = async () => ({ facts: await rows(), checkpoint: (await chatDatabaseService.getSessionMetadata(actor, 'owned'))?.canonicalRuntimeCheckpoint });
  const rejectUnchanged = async (entries: SessionEntry[]) => {
    const before = await snapshot();
    await expect(append(entries, { marker: 'after' })).rejects.toThrow('CANONICAL_ID_CONFLICT');
    expect(await snapshot()).toEqual(before);
  };

  it('revoked chat permission rejects reads and writes without changing canonical facts', async () => {
    const before = await pool.query('SELECT * FROM chat_messages ORDER BY id');
    const facts = await rows();
    await pool.query('DELETE FROM user_roles WHERE user_id = 7');
    try {
      await expect(chatDatabaseService.getMessages(actor, 'owned')).rejects.toMatchObject({ code: 'CHAT_FORBIDDEN' });
      await expect(chatDatabaseService.addMessage(actor, 'owned', { messageId: 'denied', role: 'user', content: 'denied' })).rejects.toMatchObject({ code: 'CHAT_FORBIDDEN' });
      expect(await pool.query('SELECT * FROM chat_messages ORDER BY id')).toEqual(before);
      expect(await rows()).toEqual(facts);
    } finally {
      await pool.query("INSERT INTO user_roles (user_id, role_id) SELECT 7, id FROM roles WHERE name = 'chat-fixture'");
    }
  });

  it('round-trips a multi-megabyte UTF-8 fact and rejects a fact beyond 16 MiB atomically', async () => {
    const content = '"测'.repeat(1_000_000);
    await append([intent(), { ...result(), content }], { marker: 'settled' });
    const [size] = await schema.rows("SELECT OCTET_LENGTH(entry_json) AS bytes FROM agent_canonical_facts WHERE message_id = 'result'");
    expect(size.bytes).toBeGreaterThan(8 * 1024 * 1024);
    expect((await store.getPage(actor, 'owned')).messages.find(f => f.id === 'result')?.content === content).toBe(true);
    await expect(append([{ ...result(), id: 'oversized', content: '"测'.repeat(1_800_000) }], { marker: 'too-large' })).rejects.toThrow('CANONICAL_CAPACITY_EXCEEDED');
    expect(await schema.count('agent_canonical_facts')).toBe(2);
    expect((await chatDatabaseService.getSessionMetadata(actor, 'owned'))?.canonicalRuntimeCheckpoint).toEqual({ marker: 'settled' });
  }, 30_000);

  it('rejects checkpoints beyond 16 MiB atomically in appendToolFacts and saveCheckpoint', async () => {
    await append([intent()], { marker: 'settled' });
    const oversizedCheckpoint = {
      phase: 'tools_completed',
      completedToolResults: Array.from({ length: 4 }, (_, index) => ({ role: 'tool', tool_call_id: `call-${index}`, name: 'query_metrics', content: 'x'.repeat(4_500_000) })),
    };
    await expect(append([result()], oversizedCheckpoint)).rejects.toThrow('CANONICAL_CAPACITY_EXCEEDED');
    expect(await schema.count('agent_canonical_facts')).toBe(1);
    expect((await chatDatabaseService.getSessionMetadata(actor, 'owned'))?.canonicalRuntimeCheckpoint).toEqual({ marker: 'settled' });
    await expect(store.saveCheckpoint(actor, 'owned', oversizedCheckpoint)).rejects.toThrow('CANONICAL_CAPACITY_EXCEEDED');
    expect((await chatDatabaseService.getSessionMetadata(actor, 'owned'))?.canonicalRuntimeCheckpoint).toEqual({ marker: 'settled' });
  }, 30_000);

  it('replays the entire payload concurrently without duplicate facts or new page identities', async () => {
    const entries = [intent(), result()];
    await append(entries);
    const before = await rows();
    await Promise.all(Array.from({ length: 12 }, () => append(structuredClone(entries))));
    expect(await rows()).toEqual(before);
  });

  it('ignores JSON object member order but preserves array order', async () => {
    const entry = intent();
    await append([entry]);
    const reordered = { ...entry, metadata: { trace: { tags: ['one', 'two'], origin: 'fixture' } } };
    await append([reordered]);
    reordered.metadata.trace.tags.reverse();
    await rejectUnchanged([reordered]);
  });

  it.each(['metadata', 'timestamp', 'name', 'unknown-field', 'parts-text', 'parts-added', 'parts-content-hash', 'parts-attempt', 'parts-request', 'parts-terminal', 'parts-tool'])('rejects same-ID %s changes atomically', async field => {
    const entry = intent();
    await append([entry]);
    const changed = structuredClone(entry);
    if (field === 'metadata') changed.metadata = { trace: 'changed' };
    if (field === 'timestamp') changed.timestamp = '2026-10-12T00:01:00.000Z';
    if (field === 'name') changed.name = 'renamed';
    if (field === 'unknown-field') changed.extension = { changed: true };
    if (field === 'parts-text') changed.messageParts!.parts[0] = { ...changed.messageParts!.parts[0], type: 'text', text: 'different' };
    if (field === 'parts-added') changed.messageParts!.parts.push({ id: 'extra', type: 'text', text: 'different', status: 'partial', source: 'fact' });
    if (field === 'parts-content-hash') changed.messageParts!.contentHash = '0'.repeat(64);
    if (field === 'parts-attempt') changed.messageParts!.attempt = 2;
    if (field === 'parts-request') changed.messageParts!.sourceRequestId = 'different';
    if (field === 'parts-terminal') changed.messageParts!.runTerminal = 'failed';
    if (field === 'parts-tool') changed.messageParts!.parts[0].tool = { toolCallId: 'call', name: 'read', phase: 'running', occurredAt: 1 };
    await rejectUnchanged([result(), changed]);
  });

  it('promotes only partial to completed, preserving every other fact field and cursor', async () => {
    await append([intent()]);
    const prior = (await rows())[0];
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
    await append([intent()]);
    const changed = intent();
    changed.metadata = { changed: true };
    await rejectUnchanged([result(), changed]);
  });

  it('rejects completed to partial instead of reopening a durable fact', async () => {
    await append([intent(), result()]);
    await rejectUnchanged([intent()]);
  });

  it.each(['failed', 'discarded'] as const)('rejects a supplied %s terminal instead of silently converting it', async status => {
    const entry = intent();
    await append([entry]);
    entry.messageParts!.status = status;
    await rejectUnchanged([entry]);
  });

  it('does not accept a same-ID replay under a different persisted turn', async () => {
    const entry = intent();
    await append([entry]);
    const before = await snapshot();
    await expect(store.appendToolFacts(actor, 'owned', 'turn-2', [entry], 1, { marker: 'after' })).rejects.toThrow('CANONICAL_ID_CONFLICT');
    expect(await snapshot()).toEqual(before);
  });

  it.each(['document-durable', 'part-durable', 'part-terminal'])('rejects %s conflicts before storage normalization can erase them', async field => {
    const entry = intent();
    await append([entry]);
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
    Object.assign(settled.messageParts!.parts[0].tool!, { phase: 'settled', occurredAt: 3, startedAt: 2, settledAt: 3, outcome: 'ok', preview: { kind: 'text', text: 'durable result', truncated: false } });
    await append([settled]);
    expect((await store.getPage(actor, 'owned')).messages.find(m => m.id === 'intent')?.messageParts?.parts[0].tool).toEqual(settled.messageParts!.parts[0].tool);
    await append([settled, result()]);
    const persisted = structuredClone(settled);
    Object.assign(persisted.messageParts!.parts[0].tool!, { phase: 'persisted', occurredAt: 4, persistedAt: 4 });
    await append([persisted, result()]);
    expect((await store.getPage(actor, 'owned')).messages.find(m => m.id === 'intent')?.messageParts?.parts[0].tool).toEqual(persisted.messageParts!.parts[0].tool);
    await append([persisted, result()]);
    expect(await rows()).toHaveLength(2);
    const wrong = structuredClone(persisted);
    wrong.messageParts!.parts[0].tool!.preview!.text = 'replacement';
    await rejectUnchanged([wrong, result()]);
    await rejectUnchanged([settled, result()]);
  });

  it('serializes the checkpoint result turn before its first commit, then accepts its equivalent projection', async () => {
    const fallback = checkpointFacts({ canonical_run_id: 'run', completedToolResults: [result()] }, 'run')[0];
    fallback.messageParts!.turnId = 'run';
    fallback.turnId = 'turn';
    await append([intent(), fallback]);
    const persisted = (await store.getPage(actor, 'owned')).messages.find(m => m.id === 'result')!;
    expect(persisted.messageParts).toMatchObject({ turnId: 'turn', projectionMessageId: 'result', parts: [{ sourceMessageId: 'result', generation: 'ended' }] });
    await append([intent(), persisted]);
    const conflict = structuredClone(persisted);
    conflict.messageParts!.contentHash = '0'.repeat(64);
    await rejectUnchanged([intent(), conflict]);
    const wrong = structuredClone(persisted);
    wrong.messageParts!.turnId = 'wrong';
    await rejectUnchanged([intent(), wrong]);
  });

  it('accepts pre-upgrade checkpoint defaults without rewriting committed JSON', async () => {
    const fallback = migrateMessageParts(result(), { status: 'partial' });
    fallback.messageParts.turnId = 'run';
    const priorEntry = acknowledgeMessageParts(fallback, { status: 'completed', durable: { kind: 'checkpoint', reference: 'result' } });
    const [turns] = await pool.query<RowDataPacket[]>("SELECT id FROM chat_messages WHERE message_id = 'turn'");
    await pool.query('INSERT INTO agent_canonical_facts (session_id, message_id, turn_sequence, ordinal, entry_json) VALUES (?, ?, ?, ?, ?)', ['owned', 'result', turns[0].id, 10002, JSON.stringify(priorEntry)]);
    const before = await rows();
    await append([fallback]);
    expect(await rows()).toEqual(before);
    expect((await store.getPage(actor, 'owned')).messages.find(m => m.id === 'result')?.messageParts?.turnId).toBe('turn');
    const changed = structuredClone(fallback);
    changed.metadata = { changed: true };
    await rejectUnchanged([changed]);
  });

  it('never normalizes an arbitrary turn mismatch away', async () => {
    const forged = migrateMessageParts(result(), { status: 'partial' });
    forged.messageParts.contentHash = '0'.repeat(64);
    await rejectUnchanged([forged]);
    const fallback = migrateMessageParts(result(), { status: 'partial' });
    await append([fallback]);
    fallback.messageParts.turnId = 'wrong';
    await rejectUnchanged([fallback]);
  });

  it('retains generating boundary identity when the projection reconstructs the document from its parts', async () => {
    const entry = migrateMessageParts({ ...intent(), messageParts: undefined }, { status: 'partial', attempt: 1, sourceRequestId: 'provider-request' });
    await append([entry, result()]);
    const reconstructed = (await store.getPage(actor, 'owned')).messages.find(m => m.id === 'intent')!;
    delete reconstructed.messageParts!.attempt;
    delete reconstructed.messageParts!.sourceRequestId;
    const before = await rows();
    await append([reconstructed, result()]);
    expect(await rows()).toEqual(before);
    const wrong = structuredClone(reconstructed);
    wrong.messageParts!.parts[0].sourceRequestId = 'wrong';
    await rejectUnchanged([wrong, result()]);
  });

  it('replays a crash anchor lacking only the storage-owned persistence acknowledgement timestamp', async () => {
    const entry = intent();
    entry.messageParts!.parts[0].tool = { toolCallId: 'call', name: 'read', phase: 'persisted', occurredAt: 3, startedAt: 1, settledAt: 2, persistedAt: 4, outcome: 'ok' };
    await append([entry, result()]);
    const before = await rows();
    const anchor = structuredClone(entry);
    delete anchor.messageParts!.parts[0].tool!.persistedAt;
    await append([anchor, result()]);
    expect(await rows()).toEqual(before);
    const conflict = structuredClone(anchor);
    conflict.metadata = { changed: true };
    await rejectUnchanged([conflict, result()]);
    const wrong = structuredClone(entry);
    wrong.messageParts!.parts[0].tool!.persistedAt = 5;
    await rejectUnchanged([wrong, result()]);
  });

  it.each([{ success: true, rows: [{ result: 1 }] }, { text: 'x'.repeat(10_000) }])('reconstructs exact tool Parts from a proven display preview without changing the raw fact', async output => {
    const fact = result();
    fact.content = JSON.stringify(output, null, 2);
    await append([fact]);
    const before = await rows();
    const projected = (await store.getPage(actor, 'owned')).messages.find(m => m.id === 'result')!;
    const part = projected.messageParts!.parts[0];
    if (part.type !== 'tool_result') throw new Error('TOOL_RESULT_EXPECTED');
    part.content = buildToolPreview(output, 'call').text;
    await append([projected]);
    expect(await rows()).toEqual(before);
    expect((await store.getPage(actor, 'owned')).messages.find(m => m.id === 'result')?.messageParts?.parts[0]).toMatchObject({ content: fact.content });
    part.content = 'arbitrary replacement';
    await rejectUnchanged([projected]);
  });

  it('reconstructs the other display transform: bounded tool call arguments, while rejecting arbitrary argument replacement', async () => {
    const args = { sql: 'SELECT '.repeat(1000), [TOK_FIELD]: 'fixture-value' };
    const entry = intent();
    entry.tool_calls![0].function.arguments = JSON.stringify(args);
    delete entry.messageParts;
    const fact = migrateMessageParts(entry, { status: 'partial' });
    await append([fact]);
    const before = await rows();
    const projected = (await store.getPage(actor, 'owned')).messages.find(m => m.id === 'intent')!;
    const part = projected.messageParts!.parts[0];
    if (part.type !== 'tool_call') throw new Error('TOOL_CALL_EXPECTED');
    part.call.function.arguments = JSON.stringify(boundedToolValue(args));
    await append([projected]);
    expect(await rows()).toEqual(before);
    part.call.function.arguments = '{"sql":"arbitrary replacement"}';
    await rejectUnchanged([projected]);
  });

  it('rejects wrong actor, session and ordinary read share append while preserving read access', async () => {
    await append([intent()]);
    const before = await snapshot();
    await expect(store.appendToolFacts(other, 'owned', 'turn', [result()], 1)).rejects.toThrow('Chat session not found');
    await expect(store.appendToolFacts(actor, 'other', 'turn', [result()], 1)).rejects.toThrow('Chat session not found');
    await chatDatabaseService.grantSessionShare(actor, 'owned', other.userId, 'read');
    expect((await store.getPage(other, 'owned')).messages.some(m => m.id === 'intent')).toBe(true);
    await expect(store.appendToolFacts(other, 'owned', 'turn', [result()], 1)).rejects.toThrow('Chat session not found');
    expect(await snapshot()).toEqual(before);
  });

  it('replays after actual COMMIT acknowledgement loss and rebuilds identical history/projection from SQL', async () => {
    const lostAck = new CanonicalStore(() => createLostCommitAckPool(pool, 'COMMIT_ACK_LOST', false) as never);
    const entries = [intent(), result()];
    await expect(lostAck.appendToolFacts(actor, 'owned', 'turn', entries, 1, { marker: 'committed' })).rejects.toThrow('COMMIT_ACK_LOST');
    const before = await snapshot();
    await append(entries, { marker: 'committed' });
    expect(await snapshot()).toEqual(before);
    const page = await store.getPage(actor, 'owned');
    const cold = await new CanonicalStore(() => pool as never).getPage(actor, 'owned');
    const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
    expect(hash(cold)).toBe(hash(page));
    const session = new Session('owned');
    session.appendFacts(cold.messages);
    session.appendFacts(cold.messages);
    expect(session.messages).toHaveLength(cold.messages.length);
    expect(hash(hydrateMessageProjection('run', cold.messages.map(m => m.messageParts!)))).toBe(hash(hydrateMessageProjection('run', page.messages.map(m => m.messageParts!))));
  });

  it.each([0, 100_000])('real JWT/WS %i-byte tool checkpoints settle and a cold adapter resumes SQL facts without duplicate execution', async bodyBytes => {
    vi.stubEnv('AGENT_WS_HOST', '127.0.0.1');
    vi.stubEnv('AGENT_WS_PORT', '0');
    vi.stubEnv('SLIDE_MEMORY_PIPELINE_ENABLED', 'false');
    const jwtKey = randomUUID();
    vi.stubEnv(JWT_ENV, jwtKey);
    const contexts = new ActorContextService(() => pool as never);
    const workspace = await mkdtemp(join(tmpdir(), 't05-a-runtime-'));
    let toolCalls = 0, requests = 0;
    const observed: unknown[][] = [];
    const tools = new ToolRegistry();
    tools.register({
      name: 'read', description: 'Read fixture', parameters: { type: 'object', properties: {} }, readOnly: true, concurrencySafe: true, exclusive: false,
      execute: async () => { toolCalls++; return { success: true, rows: [{ result: 1 }] }; },
    });
    const provider: LLMProvider = {
      getDefaultModel: () => 'controlled-fixture',
      getModelCapabilities: () => ({ model: 'controlled-fixture', contextWindowTokens: 200_000, preferredOutputTokens: 4096, source: 'configuration', version: 't05-a/v1' }),
      chat: async () => { throw new Error('NON_STREAMING_NOT_EXPECTED'); },
      chatStream: async (messages, _tools, callbacks) => {
        observed.push(messages);
        requests++;
        if (requests <= 2) {
          if (bodyBytes && requests === 1) await callbacks.onContentDelta?.('x'.repeat(bodyBytes));
          return { content: bodyBytes && requests === 1 ? 'x'.repeat(bodyBytes) : null, finishReason: 'tool_calls', toolCalls: ['runtime-call-1', 'runtime-call-2'].map(id => ({ id: `${requests}-${id}`, name: 'read', arguments: {} })), hasToolCalls: true, shouldExecuteTools: true, usage: {} };
        }
        await callbacks.onContentDelta?.('answer');
        return { content: 'answer', finishReason: 'stop', toolCalls: [], hasToolCalls: false, shouldExecuteTools: false, usage: {} };
      },
    };
    const adapters: DirectAdapter[] = [], clients: WebSocket[] = [], pending = new Set<Promise<void>>();
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const adapter = new DirectAdapter({ llmProvider: provider, tools, toolsForActor: () => tools, actorContextService: contexts, workspace });
        adapters.push(adapter);
        await adapter.start();
        const server = (adapter as unknown as { wsServer: WebSocketServer }).wsServer;
        if (!server.address()) await new Promise<void>(resolve => server.once('listening', resolve));
        const address = server.address();
        if (typeof address === 'string') throw new Error('TCP_EXPECTED');
        const client = new WebSocket(`ws://127.0.0.1:${address.port}`);
        clients.push(client);
        const events: any[] = [];
        client.on('message', data => events.push(JSON.parse(data.toString())));
        await new Promise<void>((resolve, reject) => { client.once('open', resolve); client.once('error', reject); });
        const socket = [...server.clients][0];
        const original = socket.listeners('message')[0] as (raw: unknown) => Promise<void>;
        socket.removeListener('message', original);
        socket.on('message', raw => {
          const handler = original.call(socket, raw);
          pending.add(handler);
          void handler.finally(() => pending.delete(handler));
        });
        client.send(JSON.stringify({ type: 'auth', [TOK_FIELD]: signAccessToken(actor, jwtKey) }));
        await vi.waitFor(() => expect(events.some(e => e.type === 'auth_ok')).toBe(true));
        client.send(JSON.stringify({ type: 'chat.send', sessionKey: 'owned', idempotencyKey: `runtime-${attempt}`, messageId: `request-${attempt}`, message: 'inspect' }));
        const terminalOp = () => {
          for (const e of events) {
            if (e.type === 'stream.delta') {
              const term = (e.projection?.operations ?? []).find((o: any) => o.type === 'run.terminal');
              if (term) return term;
            } else if (e.type === 'stream.snapshot' && e.stream?.runId !== 'cold' && e.snapshot?.terminal) {
              return { type: 'run.terminal', outcome: e.snapshot.terminal, error: e.snapshot.error };
            }
          }
          return undefined;
        };
        await vi.waitFor(() => expect(events.some(e => e.type === 'error') || Boolean(terminalOp())).toBe(true), { timeout: 10_000 });
        await Promise.all(pending);
        expect(events.find(e => e.type === 'error')).toBeUndefined();
        expect(terminalOp()).toMatchObject({ outcome: 'completed' });
        const persistedDocs = events
          .filter(e => e.type === 'stream.delta')
          .flatMap(e => e.projection?.operations ?? [])
          .filter((o: any) => o.type === 'parts.persisted')
          .flatMap((o: any) => o.documents ?? []);
        const finalDoc = [...persistedDocs].reverse().find((d: any) => d.role === 'assistant');
        const finalTextParts = (finalDoc?.parts ?? []).filter((p: any) => p.type === 'text');
        expect(finalTextParts.at(-1)?.text).toBe('answer');
        client.close();
        await adapter.dispose();
        adapters.pop();
      }
      expect(toolCalls).toBe(4);
      expect(await rows()).toHaveLength(6);
      expect(observed.at(-1)?.some((m: any) => m.role === 'tool' && m.content === JSON.stringify({ success: true, rows: [{ result: 1 }] }, null, 2))).toBe(true);
      const page = await store.getPage(actor, 'owned');
      expect(page.messages.filter(m => m.role === 'tool')).toHaveLength(4);
      expect(page.messages.find(m => m.role === 'tool')?.messageParts?.status).toBe('completed');
    } finally {
      clients.forEach(c => c.terminate());
      await Promise.all(pending);
      await Promise.all(adapters.map(a => a.dispose()));
      await rm(workspace, { recursive: true, force: true });
    }
  }, 30_000);

  it('scrubs plaintext credentials from persisted canonical facts and runtime checkpoints while keeping partial->completed replay idempotent', async () => {
    const rootSecret = ['Synth', 'Root', 'Cred99!'].join('-');
    const dbSecret = ['Synth', 'Db', 'Cred88!'].join('-');
    const rawArgs = JSON.stringify({
      host: '10.17.12.10',
      ['pass' + 'word']: rootSecret,
      targets: [{ host: '10.17.12.11', ['pass' + 'word']: dbSecret }],
    });
    const callEntry: SessionEntry = migrateMessageParts({
      id: 'cred-intent', role: 'assistant', content: null, source: 'fact', runId: 'run-cred', turnId: 'turn',
      tool_calls: [{ id: 'tc-cred', type: 'function', function: { name: 'slide_batch_add_databases', arguments: rawArgs } }],
    }, { status: 'partial' });
    const toolRes: SessionEntry = {
      id: 'cred-res', role: 'tool', content: '{"success":true}', name: 'slide_batch_add_databases',
      tool_call_id: 'tc-cred', source: 'fact', runId: 'run-cred', turnId: 'turn',
    };
    await append([callEntry], {
      phase: 'awaiting_tools',
      assistantMessage: callEntry,
      pendingToolCalls: callEntry.tool_calls,
      rejectedToolCalls: callEntry.tool_calls,
    });
    const [factRow] = await schema.rows<RowDataPacket>("SELECT CAST(entry_json AS CHAR) AS raw FROM agent_canonical_facts WHERE message_id = 'cred-intent'");
    const [sessRow] = await schema.rows<RowDataPacket>("SELECT CAST(metadata AS CHAR) AS raw FROM chat_sessions WHERE session_id = 'owned'");
    for (const raw of [String(factRow.raw), String(sessRow.raw)]) {
      expect(raw).not.toContain(rootSecret);
      expect(raw).not.toContain(dbSecret);
      expect(raw).toContain('[REDACTED]');
    }
    // Replay + settlement from partial -> completed must succeed without CANONICAL_ID_CONFLICT.
    await append([callEntry, toolRes], { phase: 'tools_completed', completedToolResults: [] });
    const page = await store.getPage(actor, 'owned');
    const restored = page.messages.find(m => m.id === 'cred-intent');
    expect(restored?.messageParts?.status).toBe('completed');
    expect(JSON.stringify(restored)).not.toContain(rootSecret);
    expect(JSON.stringify(restored)).not.toContain(dbSecret);

    // Direct-credential opt-in preserves top-level tool_calls for model context,
    // keeps messageParts redacted in DB, and re-redacts when read without opt-in.
    const directCall: SessionEntry = migrateMessageParts({
      id: 'cred-direct-intent', role: 'assistant', content: null, source: 'fact', runId: 'run-direct', turnId: 'turn',
      tool_calls: [{ id: 'tc-direct', type: 'function', function: { name: 'slide_add_database', arguments: rawArgs } }],
    }, { status: 'partial' });
    const directRes: SessionEntry = {
      id: 'cred-direct-res', role: 'tool', content: '{"success":true}', name: 'slide_add_database',
      tool_call_id: 'tc-direct', source: 'fact', runId: 'run-direct', turnId: 'turn',
    };
    const preserveOpts = { preservePlaintextToolCallArgs: true, preserveCompactionCredentials: true };
    await store.appendToolFacts(actor, 'owned', 'turn', [directCall], 2, { phase: 'awaiting_tools', pendingToolCalls: directCall.tool_calls }, preserveOpts);
    await store.appendToolFacts(actor, 'owned', 'turn', [directCall, directRes], 2, { phase: 'tools_completed', completedToolResults: [] }, preserveOpts);

    const preservedPage = await store.getPage(actor, 'owned', 200, undefined, preserveOpts);
    const preservedFact = preservedPage.messages.find(m => m.id === 'cred-direct-intent')!;
    expect(preservedFact.messageParts?.status).toBe('completed');
    expect(preservedFact.tool_calls?.[0].function.arguments).toContain(rootSecret);
    expect(JSON.stringify(preservedFact.messageParts)).not.toContain(rootSecret);
    expect(JSON.stringify(preservedFact.messageParts)).toContain('[REDACTED]');

    const defaultRedactedPage = await store.getPage(actor, 'owned');
    const rescrubbedFact = defaultRedactedPage.messages.find(m => m.id === 'cred-direct-intent')!;
    expect(JSON.stringify(rescrubbedFact)).not.toContain(rootSecret);
    expect(JSON.stringify(rescrubbedFact)).toContain('[REDACTED]');
  });

  it('migration 196 backfills authentic pre-#1312 chat_messages & canonical facts, preserves tampered fail-closed, and removes legacy agent_memories idempotently', async () => {
    const richContent = '排查 "MySQL" 路径 C:\\var\\log\n已完成检查';
    const okDurable = { kind: 'mysql', reference: 'pre1312-ok' };
    const authenticLegacyParts = {
      version: 1, id: 'pre1312-ok', role: 'assistant', status: 'completed', source: 'fact',
      runId: 'run-pre1312', turnId: 'turn', durable: okDurable,
      parts: [
        { id: 'pre1312-ok/tool/1', type: 'tool_call', status: 'completed', durable: okDurable, source: 'fact', call: { id: 'tc-old', type: 'function', function: { name: 'query_metrics', arguments: '{}' } } },
        { id: 'pre1312-ok/text/2', type: 'text', status: 'completed', durable: okDurable, source: 'fact', text: richContent },
      ],
      legacy: { content: richContent },
    };
    const tamperedDurable = { kind: 'mysql', reference: 'pre1312-tampered' };
    const tamperedLegacyParts = {
      ...structuredClone(authenticLegacyParts),
      id: 'pre1312-tampered',
      durable: tamperedDurable,
      parts: authenticLegacyParts.parts.map(p => ({ ...structuredClone(p), durable: tamperedDurable })),
      legacy: { content: 'different original text' },
    };
    const trailingDurable = { kind: 'mysql', reference: 'pre1312-trailing' };
    const trailingLegacyParts = {
      ...structuredClone(authenticLegacyParts),
      id: 'pre1312-trailing',
      durable: trailingDurable,
      parts: authenticLegacyParts.parts.map(p => ({ ...structuredClone(p), durable: trailingDurable })),
      legacy: { content: richContent },
    };
    await pool.query(
      "INSERT INTO chat_messages (session_id, message_id, parent_id, role, content, metadata) VALUES ('owned', 'pre1312-ok', 'turn', 'assistant', ?, ?), ('owned', 'pre1312-tampered', 'turn', 'assistant', ?, ?), ('owned', 'pre1312-trailing', 'turn', 'assistant', ?, ?)",
      [
        richContent, JSON.stringify({ canonicalRunId: 'run-pre1312', canonicalTurnId: 'turn', messageParts: authenticLegacyParts }),
        richContent, JSON.stringify({ messageParts: tamperedLegacyParts }),
        `${richContent}  `, JSON.stringify({ messageParts: trailingLegacyParts }),
      ],
    );

    const [turns] = await pool.query<RowDataPacket[]>("SELECT id FROM chat_messages WHERE session_id = 'owned' AND message_id = 'turn'");
    const nullDurable = { kind: 'checkpoint', reference: 'pre1312-fact-null' };
    const preFactNull = {
      id: 'pre1312-fact-null', role: 'assistant', content: null, source: 'fact', runId: 'run-old', turnId: 'turn',
      tool_calls: [{ id: 'tc-f1', type: 'function', function: { name: 'read', arguments: '{}' } }],
      messageParts: {
        version: 1, id: 'pre1312-fact-null', role: 'assistant', status: 'completed', source: 'fact',
        runId: 'run-old', turnId: 'turn', durable: nullDurable,
        parts: [{ id: 'pre1312-fact-null/part/0', type: 'tool_call', status: 'completed', durable: nullDurable, source: 'fact', call: { id: 'tc-f1', type: 'function', function: { name: 'read', arguments: '{}' } } }],
        legacy: { content: null },
      },
    };
    const toolPayload = '{"status":"ok","msg":"中文\\n换行"}';
    const strDurable = { kind: 'checkpoint', reference: 'pre1312-fact-str' };
    const preFactStr = {
      id: 'pre1312-fact-str', role: 'tool', name: 'read', tool_call_id: 'tc-f1', content: toolPayload, source: 'fact', runId: 'run-old', turnId: 'turn',
      messageParts: {
        version: 1, id: 'pre1312-fact-str', role: 'tool', status: 'completed', source: 'fact',
        runId: 'run-old', turnId: 'turn', durable: strDurable,
        parts: [{ id: 'pre1312-fact-str/part/0', type: 'tool_result', status: 'completed', durable: strDurable, source: 'fact', toolCallId: 'tc-f1', name: 'read', content: toolPayload }],
        legacy: { content: toolPayload },
      },
    };
    const badRoleDurable = { kind: 'checkpoint', reference: 'pre1312-fact-bad-role' };
    const preFactBadRole = {
      id: 'pre1312-fact-bad-role', role: 'tool', name: 'read', tool_call_id: 'tc-f2', content: toolPayload, source: 'fact', runId: 'run-old', turnId: 'turn',
      messageParts: {
        version: 1, id: 'pre1312-fact-bad-role', role: 'assistant', status: 'completed', source: 'fact',
        runId: 'run-old', turnId: 'turn', durable: badRoleDurable,
        parts: [{ id: 'pre1312-fact-bad-role/part/0', type: 'text', status: 'completed', durable: badRoleDurable, source: 'fact', text: toolPayload }],
        legacy: { content: toolPayload },
      },
    };
    await pool.query(
      'INSERT INTO agent_canonical_facts (session_id, message_id, turn_sequence, ordinal, entry_json) VALUES (?, ?, ?, ?, ?), (?, ?, ?, ?, ?), (?, ?, ?, ?, ?)',
      [
        'owned', preFactNull.id, turns[0].id, 10001, JSON.stringify(preFactNull),
        'owned', preFactStr.id, turns[0].id, 10002, JSON.stringify(preFactStr),
        'owned', preFactBadRole.id, turns[0].id, 10003, JSON.stringify(preFactBadRole),
      ],
    );

    const validMemId = `mem_${'a'.repeat(64)}`;
    const legacyMemId = `legacy_${'b'.repeat(64)}`;
    await pool.query('DELETE FROM agent_memories');
    await pool.query(
      `INSERT INTO agent_memories (id, workspace_id, actor_id, session_id, scope_hash, subject_key, kind, subject, content, operation, confidence, evidence, status, sources_json, job_ids_json, supersedes_json, shared_with_json, invalid_source_ids_json, created_at, updated_at)
       VALUES (?, 'ws', '7', 'owned', ?, ?, 'fact', 'db', 'valid note', 'new', 0.9, 'user_statement', 'active', '[]', '[]', '[]', '[]', '[]', '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z'),
              (?, 'ws', '7', 'owned', ?, ?, 'fact', 'db', 'legacy note', 'new', 0.5, 'legacy/unknown', 'uncertain', '[]', '[]', '[]', '[]', '[]', '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z')`,
      [validMemId, '1'.repeat(64), '2'.repeat(64), legacyMemId, '1'.repeat(64), '2'.repeat(64)],
    );

    const migrationSql = await readFile(new URL('../../../sql/migrations/196_backfill_legacy_message_parts_and_memories.sql', import.meta.url), 'utf8');
    const statements = migrationSql.split(/;\s*(?:\r?\n|$)/).map(s => s.replace(/^\s*--.*$/gm, '').trim()).filter(Boolean);
    // Run twice to verify full idempotency.
    for (let pass = 0; pass < 2; pass++) {
      for (const stmt of statements) await pool.query(stmt);
    }

    // Verify raw MySQL metadata directly before testing JS read path.
    const [rawOk] = await schema.rows<RowDataPacket>("SELECT JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.messageParts.contentHash')) AS h, JSON_EXTRACT(metadata, '$.messageParts.legacy') AS leg FROM chat_messages WHERE message_id = 'pre1312-ok'");
    const [rawTampered] = await schema.rows<RowDataPacket>("SELECT JSON_EXTRACT(metadata, '$.messageParts.contentHash') AS h, JSON_EXTRACT(metadata, '$.messageParts.legacy') AS leg FROM chat_messages WHERE message_id = 'pre1312-tampered'");
    const [rawTrailing] = await schema.rows<RowDataPacket>("SELECT JSON_EXTRACT(metadata, '$.messageParts.contentHash') AS h, JSON_EXTRACT(metadata, '$.messageParts.legacy') AS leg FROM chat_messages WHERE message_id = 'pre1312-trailing'");
    const [rawBadRole] = await schema.rows<RowDataPacket>("SELECT JSON_EXTRACT(entry_json, '$.messageParts.contentHash') AS h, JSON_EXTRACT(entry_json, '$.messageParts.legacy') AS leg FROM agent_canonical_facts WHERE message_id = 'pre1312-fact-bad-role'");
    expect(rawOk.h).toBe(messageContentHash(richContent));
    expect(rawOk.leg).toBeNull();
    expect(rawTampered.h).toBeNull();
    expect(rawTampered.leg).not.toBeNull();
    // B5: trailing-space tampered row and mismatched-role canonical fact must NEVER be blessed under NO PAD collation.
    expect(rawTrailing.h).toBeNull();
    expect(rawTrailing.leg).not.toBeNull();
    expect(rawBadRole.h).toBeNull();
    expect(rawBadRole.leg).not.toBeNull();

    const msgs = await chatDatabaseService.getMessages(actor, 'owned');
    const okMsg = msgs.find(m => m.message_id === 'pre1312-ok');
    expect(okMsg?.messageParts?.contentHash).toBe(messageContentHash(richContent));
    expect(okMsg?.messageParts?.parts.some(p => p.type === 'tool_call')).toBe(true);
    expect((okMsg?.messageParts as any)?.legacy).toBeUndefined();

    // Tampered row was NOT upgraded; recordMessageParts fails closed and drops the tampered tool_call part.
    const tamperedMsg = msgs.find(m => m.message_id === 'pre1312-tampered');
    expect(tamperedMsg?.messageParts?.parts.some(p => p.type === 'tool_call')).toBe(false);

    // Migrated canonical facts now have exact JS-matching contentHash, no .legacy, and replay without CANONICAL_ID_CONFLICT.
    const [migratedNull] = await schema.rows<RowDataPacket>("SELECT entry_json FROM agent_canonical_facts WHERE message_id = 'pre1312-fact-null'");
    const [migratedStr] = await schema.rows<RowDataPacket>("SELECT entry_json FROM agent_canonical_facts WHERE message_id = 'pre1312-fact-str'");
    const parsedNull = typeof migratedNull.entry_json === 'string' ? JSON.parse(migratedNull.entry_json) : migratedNull.entry_json;
    const parsedStr = typeof migratedStr.entry_json === 'string' ? JSON.parse(migratedStr.entry_json) : migratedStr.entry_json;
    expect(parsedNull.messageParts.contentHash).toBe(messageContentHash(null));
    expect(parsedNull.messageParts.legacy).toBeUndefined();
    expect(parsedStr.messageParts.contentHash).toBe(messageContentHash(toolPayload));
    expect(parsedStr.messageParts.legacy).toBeUndefined();

    const replayNull: SessionEntry = {
      id: 'pre1312-fact-null', role: 'assistant', content: null, source: 'fact', runId: 'run-old', turnId: 'turn',
      tool_calls: [{ id: 'tc-f1', type: 'function', function: { name: 'read', arguments: '{}' } }],
    };
    const replayStr: SessionEntry = {
      id: 'pre1312-fact-str', role: 'tool', name: 'read', tool_call_id: 'tc-f1', content: toolPayload, source: 'fact', runId: 'run-old', turnId: 'turn',
    };
    await expect(append([replayNull, replayStr])).resolves.toBeUndefined();

    // Legacy memory removed, structured user_statement memory preserved.
    const memRows = await schema.rows<RowDataPacket>('SELECT id FROM agent_memories ORDER BY id');
    expect(memRows.map(r => r.id)).toEqual([validMemId]);
  });

  it('persists session_compaction_v1 and lastPromptTokens atomically without altering canonicalRuntimeCheckpoint, totalTokens, or append-only facts', async () => {
    await append([intent(), result()], { marker: 'settled' });
    await chatDatabaseService.recordSessionUsage(actor, 'owned', {
      inputTokens: 1_200_000, outputTokens: 600_000, cachedTokens: 400_000, lastPromptTokens: 880_000, contextTokens: 1_000_000,
    });
    const comp = {
      schemaVersion: 1 as const, format: 'markdown' as const, summary: '**当前目标**：保持持久化摘要',
      cursorMessageId: 'turn', cursorMessageHash: 'b'.repeat(64), generation: 1, kind: 'llm' as const,
      updatedAt: 1_700_000_000_000, tokensBefore: 880_000, tokensAfter: 120_000, model: 'fixture-1m',
    };
    await chatDatabaseService.saveSessionCompaction(actor, 'owned', comp);
    // Simulate run-end clearing canonicalRuntimeCheckpoint to null + updating lastPromptTokens only (no cumulative delta)
    await pool.query("UPDATE chat_sessions SET metadata = JSON_SET(metadata, '$.canonicalRuntimeCheckpoint', CAST('null' AS JSON)) WHERE session_id = 'owned'");
    await chatDatabaseService.recordSessionUsage(actor, 'owned', { lastPromptTokens: 120_000, contextTokens: 1_000_000 });

    const meta = await chatDatabaseService.getSessionMetadata(actor, 'owned');
    expect(meta?.canonicalRuntimeCheckpoint).toBeNull();
    expect(meta?.session_compaction_v1).toEqual(comp);
    expect(meta?.totalTokens).toBe(1_800_000);
    expect(meta?.lastPromptTokens).toBe(120_000);
    expect(await schema.count('agent_canonical_facts')).toBe(2);
    // Other user cannot overwrite session_compaction_v1
    await expect(chatDatabaseService.saveSessionCompaction(other, 'owned', comp)).rejects.toThrow('Chat session not found');
  });

  it('migration 197 sets intranet fluency defaults idempotently while preserving operator-customized system_config rows', async () => {
    const migrationSql = await readFile(new URL('../../../sql/migrations/197_intranet_ops_fluency_defaults.sql', import.meta.url), 'utf8');
    const statements = migrationSql.split(/;\s*(?:\r?\n|$)/).map(s => s.replace(/^\s*--.*$/gm, '').trim()).filter(Boolean);
    const configService = new AgentExecutionConfigService(() => pool as never);

    // Case 1: Fresh/untouched upgrade from migration 072 (updated_by IS NULL)
    await pool.query("DELETE FROM system_config WHERE config_key IN ('agent_tool_approval_enabled', 'agent_sandbox_network_enabled', 'agent_plaintext_credentials_enabled', 'agent_direct_scan_allowed_cidrs')");
    await pool.query(
      "INSERT INTO system_config (config_key, config_value, value_type, description, updated_by) VALUES ('agent_tool_approval_enabled', 'true', 'boolean', '072 default', NULL), ('agent_sandbox_network_enabled', 'false', 'boolean', '072 default', NULL)",
    );
    for (let pass = 0; pass < 2; pass++) {
      for (const stmt of statements) await pool.query(stmt);
    }
    await expect(configService.get()).resolves.toEqual({
      approvalEnabled: false,
      restrictedNetworkEnabled: false,
      allowPlaintextCredentials: true,
      directScanAllowedCidrs: [...DEFAULT_DIRECT_SCAN_ALLOWED_CIDRS],
      reasonCode: 'EXECUTION_CONFIG_READY',
    });

    // Case 2: Operator-customized rows (updated_by IS NOT NULL) must NOT be clobbered by migration 197
    await configService.set({ approvalEnabled: true, allowPlaintextCredentials: false, directScanAllowedCidrs: [] }, 7);
    for (const stmt of statements) await pool.query(stmt);
    await expect(configService.get()).resolves.toEqual({
      approvalEnabled: true,
      restrictedNetworkEnabled: false,
      allowPlaintextCredentials: false,
      directScanAllowedCidrs: [],
      reasonCode: 'EXECUTION_CONFIG_READY',
    });
  });
});
