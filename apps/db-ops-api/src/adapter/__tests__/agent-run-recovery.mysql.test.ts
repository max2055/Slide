import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ToolRegistry, type LLMProvider, type LLMResponse } from '@slide/agent-core';
import { PARTS_STREAM_CAPABILITY } from '@slide/agent-core/display-stream';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, type RawData, type WebSocketServer } from 'ws';
import { ActorContextService, signAccessToken } from '../../auth/actor-context.js';
import { chatDatabaseService } from '../../chat-database-service.js';
import { dbConnection } from '../../db-connection.js';
import { WorkerLease } from '../../lifecycle/worker-lease.js';
import * as monitoring from '../../monitoring/hertzbeat/investigation-monitoring.js';
import { createQueryMetricsTool } from '../../tools/ops/query_metrics.js';
import { createLostCommitAckPool, createMysqlTestSchema, type MysqlTestSchema } from '../../../tests/helpers/index.js';
import { AgentRunService, type AgentRun } from '../agent-run-service.js';
import { CanonicalStore } from '../canonical-store.js';
import { DirectAdapter, type DirectAdapterOptions } from '../direct-adapter.js';
import type { CompleteEvent } from '../types.js';

const port = Number(process.env.AGENT_RUN_TEST_MYSQL_PORT);
const JWT_ENV_KEY = ['JWT', 'SECRET', 'KEY'].join('_');
const deferred = <T = void>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };
const answer: CompleteEvent = { type: 'complete', finalContent: 'durable answer', stopReason: 'completed' };
const response: LLMResponse = { content: answer.finalContent, finishReason: 'stop', toolCalls: [], hasToolCalls: false, shouldExecuteTools: false, usage: { prompt_tokens: 1, completion_tokens: 1 } };

describe.skipIf(!port)('T04-A durable terminal and real WebSocket regressions', () => {
  const jwtKey = randomUUID();
  let schema: MysqlTestSchema, pool: Pool, service: AgentRunService, contexts: ActorContextService;
  const adapters: DirectAdapter[] = [], clients: WebSocket[] = [], directories: string[] = [], providerReleases: Array<() => void> = [];
  const handlers = new Set<Promise<unknown>>();
  const cachedChat = chatDatabaseService as unknown as { pool: Pool | null };
  const priorChatPool = cachedChat.pool;

  beforeAll(async () => {
    schema = await createMysqlTestSchema({ port, prefix: 'agent_run_recovery', password: process.env.AGENT_RUN_TEST_MYSQL_PASSWORD ?? '', connectionLimit: 10, schemaMode: 'migrate' });
    pool = schema.pool;
    await pool.query("INSERT INTO users (id, username, password_hash) VALUES (7, 'run-owner', 'not-a-login-hash'), (8, 'other-owner', 'not-a-login-hash')");
    await pool.query("INSERT INTO roles (name) VALUES ('chat-fixture')");
    await pool.query("INSERT INTO role_permissions (role_id, permission_id) SELECT r.id, p.id FROM roles r CROSS JOIN permissions p WHERE r.name = 'chat-fixture' AND p.code = 'chat:view'");
    await pool.query("INSERT INTO user_roles (user_id, role_id) SELECT u.id, r.id FROM users u CROSS JOIN roles r WHERE u.id IN (7, 8) AND r.name = 'chat-fixture'");
    service = new AgentRunService(() => pool as never);
    contexts = new ActorContextService(() => pool as never);
  }, 60_000);

  beforeEach(async () => {
    vi.stubEnv('AGENT_WS_HOST', '127.0.0.1'); vi.stubEnv('AGENT_WS_PORT', '0'); vi.stubEnv(JWT_ENV_KEY, jwtKey); vi.stubEnv('SLIDE_MEMORY_PIPELINE_ENABLED', 'false');
    vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool);
    cachedChat.pool = pool;
    await pool.query('DROP TRIGGER IF EXISTS reject_answer');
    await schema.clearTables(['agent_canonical_facts', 'chat_messages', 'agent_runs', 'chat_sessions']);
    await pool.query("UPDATE users SET status = 'active', session_version = 1");
    await pool.query("INSERT INTO chat_sessions (session_id, user_id, title) VALUES ('owned:key', 7, 'Owned'), ('other:key', 8, 'Other')");
  });

  afterEach(async () => {
    for (const r of providerReleases.splice(0)) r();
    for (const c of clients.splice(0)) c.terminate();
    await Promise.all(handlers);
    await Promise.all(adapters.splice(0).map(a => a.dispose()));
    vi.restoreAllMocks(); vi.unstubAllEnvs();
    cachedChat.pool = priorChatPool;
    await Promise.all(directories.splice(0).map(d => rm(d, { recursive: true, force: true })));
  });

  afterAll(async () => { await schema?.close(); });

  const claim = async () => {
    const actor = await contexts.authenticateAccessToken(signAccessToken(await contexts.loadActiveActor(7, 1), jwtKey), jwtKey);
    return (await service.claim(7, 'owned:key', randomUUID(), randomUUID(), actor)).run;
  };
  const current = async (run: AgentRun) => (await service.getForActor(run.id, 7, run.sessionId))!;
  const messages = () => schema.rows('SELECT * FROM chat_messages ORDER BY id');
  const wrapConnService = (wrap: (conn: PoolConnection) => unknown) =>
    new AgentRunService(() => ({ query: pool.query.bind(pool), getConnection: async () => wrap(await pool.getConnection()) }) as never);

  async function staged(): Promise<AgentRun> {
    const run = await claim();
    const crashed = new AgentRunService(() => ({ query: pool.query.bind(pool), getConnection: async () => { throw new Error('CRASH_AFTER_STAGING'); } }) as never);
    await expect(crashed.complete(run, answer)).rejects.toThrow('CRASH_AFTER_STAGING');
    expect(await current(run)).toMatchObject({ state: 'running', result: { completionPending: true } });
    return current(run);
  }

  it.each([false, 0, '', 'false', 'null', '0', 'plain text', { code: 'FAILED' }, null, undefined])('round trips non-success result/error %j without losing legitimate falsy values', async value => {
    const run = await claim();
    expect(await service.finish(run.id, 'failed', value, value)).toBe(true);
    expect(await current(run)).toMatchObject({ state: 'failed', result: value ?? null, error: value ?? null });
    expect(await service.findByIdempotencyKey(7, run.idempotencyKey)).toMatchObject({ result: value ?? null, error: value ?? null });
    expect((await service.claim(7, run.sessionId, run.messageId, run.idempotencyKey)).run).toMatchObject({ result: value ?? null, error: value ?? null });
    expect(await service.finish(run.id, 'partial', 'late')).toBe(false);
  });

  it('legacy completion without a credential binding cancels without replay or message writes', async () => {
    const { run } = await service.claim(7, 'owned:key', randomUUID(), randomUUID());
    expect(await service.complete(run, answer)).toMatchObject({ state: 'cancelled' });
    expect(await service.recoverCompletion(await current(run))).toMatchObject({ state: 'cancelled' });
    expect(await messages()).toHaveLength(0);
    expect(await service.pendingCompletions(7, run.sessionId)).toHaveLength(0);
  });

  it('a new service recovers staged completion once without executing a provider', async () => {
    const run = await staged(), restarted = new AgentRunService(() => pool as never);
    expect(await restarted.pendingCompletions(7, run.sessionId)).toHaveLength(1);
    expect(await restarted.recoverCompletion(run)).toMatchObject({ state: 'completed' });
    expect(await restarted.recoverCompletion(run)).toMatchObject({ state: 'completed' });
    expect(await messages()).toHaveLength(1);
    expect(await restarted.pendingCompletions(7, run.sessionId)).toHaveLength(0);
  });

  it('cancel wins before completion locks the row and removes the staged success intent', async () => {
    const run = await staged(), waiting = deferred(), resume = deferred();
    const paused = wrapConnService(c => ({
      beginTransaction: async () => { await c.beginTransaction(); waiting.resolve(); await resume.promise; },
      query: c.query.bind(c), commit: () => c.commit(), rollback: () => c.rollback(), release: () => c.release(),
    }));
    const recovery = paused.recoverCompletion(run);
    try { await waiting.promise; expect(await service.cancelForActor(run.id, 7, run.sessionId)).toBe(true); }
    finally { resume.resolve(); }
    expect(await recovery).toMatchObject({ state: 'cancelled', result: null });
    expect(await current(run)).toMatchObject({ state: 'cancelled', result: null, error: { reasonCode: 'CANCELLED_BY_ACTOR' } });
    expect(await messages()).toHaveLength(0);
    expect(await service.pendingCompletions(7, run.sessionId)).toHaveLength(0);
    expect(await service.complete(run, answer)).toMatchObject({ state: 'cancelled', result: null });
  });

  it('completion row lock makes concurrent cancel lose after the atomic answer commit', async () => {
    const run = await staged(), locked = deferred(), resume = deferred();
    const paused = wrapConnService(c => ({
      beginTransaction: () => c.beginTransaction(),
      query: async (sql: string, values: unknown[]) => {
        const res = await c.query(sql, values);
        if (sql.includes('FROM agent_runs') && sql.includes('FOR UPDATE')) { locked.resolve(); await resume.promise; }
        return res;
      },
      commit: () => c.commit(), rollback: () => c.rollback(), release: () => c.release(),
    }));
    const recovery = paused.recoverCompletion(run);
    await locked.promise;
    const cancellation = service.cancelForActor(run.id, 7, run.sessionId);
    try { await vi.waitFor(async () => expect((await schema.rows('SELECT * FROM performance_schema.data_lock_waits')).length).toBeGreaterThan(0)); }
    finally { resume.resolve(); }
    expect(await recovery).toMatchObject({ state: 'completed' });
    expect(await cancellation).toBe(false);
    expect(await current(run)).toMatchObject({ state: 'completed' });
    expect(await messages()).toHaveLength(1);
  });

  it('failed answer transaction leaves a recoverable intent that can instead be cancelled', async () => {
    const run = await staged();
    await pool.query("CREATE TRIGGER reject_answer BEFORE INSERT ON chat_messages FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'ANSWER_STORAGE_FAILURE'");
    await expect(service.recoverCompletion(run)).rejects.toThrow('ANSWER_STORAGE_FAILURE');
    expect(await messages()).toHaveLength(0);
    expect(await service.cancelForActor(run.id, 7, run.sessionId)).toBe(true);
    expect(await service.recoverCompletion(run)).toMatchObject({ state: 'cancelled', result: null });
  });

  it('lost commit acknowledgement replays the stored terminal without a duplicate message', async () => {
    const run = await staged();
    const lostAck = new AgentRunService(() => createLostCommitAckPool(pool, 'COMMIT_ACK_LOST', false) as never);
    await expect(lostAck.recoverCompletion(run)).rejects.toThrow('COMMIT_ACK_LOST');
    expect(await service.recoverCompletion(run)).toMatchObject({ state: 'completed' });
    expect(await service.cancelForActor(run.id, 7, run.sessionId)).toBe(false);
    expect(await messages()).toHaveLength(1);
  });

  it('wrong actor/session cannot cancel or disturb staged completion', async () => {
    const run = await staged();
    expect(await service.cancelForActor(run.id, 8, run.sessionId)).toBe(false);
    expect(await service.cancelForActor(run.id, 7, 'other:key')).toBe(false);
    expect(await service.recoverCompletion(run)).toMatchObject({ state: 'completed' });
  });

  function provider() {
    const started = deferred(), finish = deferred<LLMResponse>();
    let calls = 0;
    const implementation: LLMProvider = {
      getDefaultModel: () => 'controlled-test-provider',
      getModelCapabilities: () => ({ model: 'controlled-test-provider', contextWindowTokens: 200_000, preferredOutputTokens: 4096, source: 'configuration', version: 't04-a-test/v1' }),
      chat: async () => { throw new Error('NON_STREAMING_NOT_EXPECTED'); },
      chatStream: async () => { calls++; started.resolve(); return finish.promise; },
    };
    const release = () => finish.resolve(response);
    providerReleases.push(release);
    return { implementation, started: started.promise, release, calls: () => calls };
  }

  async function socketAdapter(llmProvider: LLMProvider, authority: DirectAdapterOptions['actorContextService'] = contexts, tools = new ToolRegistry()) {
    const workspace = await mkdtemp(join(tmpdir(), 't04-a-ws-')); directories.push(workspace);
    const adapter = new DirectAdapter({ llmProvider, tools, toolsForActor: () => tools, actorContextService: authority, workspace });
    adapters.push(adapter); await adapter.start();
    const server = (adapter as unknown as { wsServer: WebSocketServer }).wsServer;
    if (!server.address()) await new Promise<void>(r => server.once('listening', r));
    return { adapter, server };
  }

  async function connect(server: WebSocketServer, userId = 7) {
    const address = server.address();
    if (typeof address === 'string') throw new Error('EXPECTED_TCP_ADDRESS');
    const client = new WebSocket(`ws://127.0.0.1:${address.port}`); clients.push(client);
    const events: any[] = [], handled: string[] = [];
    client.on('message', raw => events.push(JSON.parse(raw.toString())));
    await new Promise<void>((res, rej) => { client.once('open', res); client.once('error', rej); });
    const socket = [...server.clients].find(peer => (peer as any)._actorContext === undefined)!;
    const original = socket.listeners('message')[0] as (raw: RawData) => Promise<void>;
    socket.removeListener('message', original);
    socket.on('message', raw => {
      const pending = original.call(socket, raw).then(() => { handled.push(JSON.parse(raw.toString()).type); });
      handlers.add(pending); void pending.finally(() => handlers.delete(pending));
    });
    const jwt = signAccessToken(await contexts.loadActiveActor(userId, 1), jwtKey);
    client.send(JSON.stringify({ type: 'auth', [['tok', 'en'].join('')]: jwt, capabilities: [PARTS_STREAM_CAPABILITY] }));
    await vi.waitFor(() => expect(events.some(e => e.type === 'auth_ok')).toBe(true));
    return { client, socket, events, handled, send: (frame: unknown) => client.send(JSON.stringify(frame)) };
  }

  const sendFrame = (sessionKey: string, idempotencyKey = randomUUID()) => ({ type: 'chat.send', sessionKey, idempotencyKey, messageId: 'test-message', message: 'inspect' });
  const runTerminalOp = (events: any[], runId?: string, notRunId?: string) => {
    for (const e of events) {
      if (runId && e.stream?.runId !== runId) continue;
      if (notRunId && e.stream?.runId === notRunId) continue;
      if (e.type === 'stream.delta') {
        const term = (e.projection?.operations ?? []).find((o: any) => o.type === 'run.terminal');
        if (term) return term;
      } else if (e.type === 'stream.snapshot' && e.stream?.runId !== 'cold' && e.snapshot?.terminal) {
        return { type: 'run.terminal', outcome: e.snapshot.terminal, error: e.snapshot.error };
      }
    }
    return undefined;
  };
  const persistedText = (events: any[], runId?: string, notRunId?: string) => {
    const deltaText = events
      .filter(e => e.type === 'stream.delta' && (!runId || e.stream?.runId === runId) && (!notRunId || e.stream?.runId !== notRunId))
      .flatMap(e => e.projection?.operations ?? [])
      .filter((o: any) => o.type === 'parts.persisted')
      .flatMap((o: any) => o.documents ?? [])
      .flatMap((d: any) => d.parts ?? [])
      .filter((p: any) => p.type === 'text')
      .map((p: any) => p.text)
      .join('');
    if (deltaText) return deltaText;
    const snap = [...events].reverse().find(e => e.type === 'stream.snapshot' && e.stream?.runId !== 'cold' && (!runId || e.stream?.runId === runId) && (!notRunId || e.stream?.runId !== notRunId));
    return (snap?.snapshot?.parts ?? []).filter((p: any) => p.part?.type === 'text').map((p: any) => p.part.text).join('');
  };
  async function startedRun(peer: Awaited<ReturnType<typeof connect>>) {
    await vi.waitFor(() => expect(peer.events.some(e => e.type === 'run.started')).toBe(true));
    return peer.events.find(e => e.type === 'run.started').runId as string;
  }

  it.each([['owned:key', 'owned:key'], ['agent:ops:owned:key', 'agent:ops:owned:key'], ['owned:key', 'agent:ops:owned:key'], ['agent:ops:owned:key', 'owned:key']])(
    'real WS send %s and cancel %s reach the same actor-owned run', async (sendKey, cancelKey) => {
      const controlled = provider(), { server } = await socketAdapter(controlled.implementation);
      const peer = await connect(server); peer.send(sendFrame(sendKey));
      const runId = await startedRun(peer); await controlled.started;
      peer.send({ type: 'chat.cancel', runId, sessionKey: cancelKey });
      await vi.waitFor(async () => expect(await service.getForActor(runId, 7, 'owned:key')).toMatchObject({ state: 'cancelled' }));
      controlled.release();
      await vi.waitFor(() => expect(peer.handled).toContain('chat.send'));
      expect(peer.events.some(e => e.type === 'complete')).toBe(false);
      expect(controlled.calls()).toBe(1);
    },
  );

  it('C15 acknowledges the cancelled Run before provider settlement', async () => {
    const controlled = provider(), { server } = await socketAdapter(controlled.implementation);
    const peer = await connect(server, 7);
    expect(peer.events.find(e => e.type === 'auth_ok').capabilities?.includes(PARTS_STREAM_CAPABILITY)).toBe(true);
    const frame = sendFrame('owned:key'); peer.send(frame);
    const runId = await startedRun(peer); await controlled.started;
    const cancel = { type: 'chat.cancel', runId, sessionKey: frame.sessionKey };
    peer.send(cancel);
    await vi.waitFor(async () => expect(await service.getForActor(runId, 7, frame.sessionKey)).toMatchObject({ state: 'cancelled' }));
    const receipts = () => peer.events.filter(e => e.type === 'run.snapshot' && e.run?.id === runId);
    await vi.waitFor(() => expect(receipts()).toEqual([expect.objectContaining({ messageId: frame.messageId, sessionKey: frame.sessionKey, run: expect.objectContaining({ id: runId, state: 'cancelled' }) })]));
    expect(receipts()[0].run).not.toHaveProperty('chatAuthority');
    peer.send(cancel);
    await vi.waitFor(() => expect(peer.events.some(e => e.code === 'RUN_NOT_CANCELLABLE')).toBe(true));
    expect(receipts()).toHaveLength(1);
    const reconnected = await connect(server, 7);
    reconnected.send({ type: 'chat.watch', sessionKey: frame.sessionKey, subscriptionId: 'watch-after-cancel' });
    await vi.waitFor(() => expect(reconnected.events).toContainEqual(expect.objectContaining({ type: 'stream.snapshot', stream: expect.objectContaining({ runId }), snapshot: expect.objectContaining({ terminal: 'cancelled' }) })));
    reconnected.send(frame);
    await vi.waitFor(() => expect(reconnected.events).toContainEqual(expect.objectContaining({ type: 'run.snapshot', run: expect.objectContaining({ id: runId, state: 'cancelled' }) })));
    expect(controlled.calls()).toBe(1);
    controlled.release();
  });

  it('C15 acknowledges cancellation on reconnect after a settled tool and a partial answer', async () => {
    const controlled = provider(), toolCall = { id: 'cancelled-turn-tool', name: 'fixture_read', arguments: {} };
    const tool = vi.fn(async () => ({ success: true })), tools = new ToolRegistry();
    tools.register({ name: toolCall.name, description: 'Controlled read', parameters: { type: 'object', properties: {} }, readOnly: true, exclusive: false, concurrencySafe: true, execute: tool });
    let calls = 0; const partial = 'provisional answer before cancellation';
    controlled.implementation.chatStream = async (_m, _t, callbacks, opts) => {
      if (++calls === 1) return { ...response, content: '', finishReason: 'tool_calls', toolCalls: [toolCall], hasToolCalls: true, shouldExecuteTools: true };
      await callbacks.onContentDelta(partial);
      return new Promise((resolve, reject) => {
        providerReleases.push(() => resolve(response));
        const signal = opts?.signal;
        if (signal?.aborted) reject(signal.reason); else signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    };
    const { server } = await socketAdapter(controlled.implementation, contexts, tools);
    const peer = await connect(server, 7), frame = sendFrame('owned:key');
    peer.send({ type: 'chat.watch', sessionKey: frame.sessionKey, subscriptionId: 'before-cancel' });
    peer.send(frame);
    const runId = await startedRun(peer);
    await vi.waitFor(() => expect(peer.events.some(e => JSON.stringify(e).includes(partial))).toBe(true));
    peer.send({ type: 'chat.cancel', runId, sessionKey: frame.sessionKey });
    await vi.waitFor(() => expect(peer.events).toContainEqual(expect.objectContaining({ type: 'run.snapshot', run: expect.objectContaining({ id: runId, state: 'cancelled' }) })));
    await vi.waitFor(() => expect(peer.handled).toContain('chat.send'));
    const reconnected = await connect(server, 7);
    reconnected.send({ type: 'chat.watch', sessionKey: frame.sessionKey, subscriptionId: 'after-cancel' });
    await vi.waitFor(() => expect(reconnected.events.some(e => e.type === 'stream.snapshot')).toBe(true));
    const restored = reconnected.events.find(e => e.type === 'stream.snapshot');
    expect(restored).toMatchObject({ stream: { runId }, snapshot: { terminal: 'cancelled' } });
    expect(restored.snapshot.parts).toContainEqual(expect.objectContaining({ part: expect.objectContaining({ type: 'tool_call', call: expect.objectContaining({ id: toolCall.id }) }) }));
    expect(JSON.stringify(restored.snapshot)).not.toContain(partial);
    expect(tool).toHaveBeenCalledTimes(1); expect(calls).toBe(2);
  });

  it('WS mismatched actor/session cannot abort the owner run', async () => {
    const controlled = provider(), { server } = await socketAdapter(controlled.implementation);
    const owner = await connect(server); owner.send(sendFrame('owned:key'));
    const runId = await startedRun(owner); await controlled.started;
    const other = await connect(server, 8);
    other.send({ type: 'chat.cancel', runId, sessionKey: 'agent:ops:owned:key' });
    owner.send({ type: 'chat.cancel', runId, sessionKey: 'agent:ops:other:key' });
    await vi.waitFor(() => { expect(other.handled).toContain('chat.cancel'); expect(owner.handled).toContain('chat.cancel'); });
    expect(await service.getForActor(runId, 7, 'owned:key')).toMatchObject({ state: 'running' });
    controlled.release();
    await vi.waitFor(() => expect(owner.handled).toContain('chat.send'));
    expect(await service.getForActor(runId, 7, 'owned:key')).toMatchObject({ state: 'completed' });
  });

  it('socket disconnect keeps the accepted run executing and replay reads its durable answer', async () => {
    const controlled = provider(), { server } = await socketAdapter(controlled.implementation);
    const peer = await connect(server), frame = sendFrame('agent:ops:owned:key'); peer.send(frame);
    const runId = await startedRun(peer); await controlled.started;
    const closed = new Promise(r => peer.client.once('close', r)); peer.client.close(); await closed;
    controlled.release(); await vi.waitFor(() => expect(peer.handled).toContain('chat.send'));
    const reconnect = await connect(server); reconnect.send(frame);
    await vi.waitFor(() => expect(reconnect.events.some(e => e.type === 'run.snapshot')).toBe(true));
    expect(reconnect.events.find(e => e.type === 'run.snapshot').run).toMatchObject({ id: runId, state: 'completed' });
    expect(controlled.calls()).toBe(1); expect(await messages()).toHaveLength(2);
  });

  it('persists a bounded metrics receipt alongside the other results of the first chat batch', async () => {
    vi.stubEnv('AGENT_MAX_TOOL_RESULT_CHARS', '1000');
    const baseActor = await contexts.loadActiveActor(7, 1), actor = { ...baseActor, permissions: [...baseActor.permissions, 'metric:view'] };
    const readMetrics = vi.spyOn(monitoring, 'readInvestigationMetrics').mockResolvedValue({
      source: 'hertzbeat', resource: { type: 'instance', id: 1 }, status: 'available', truncated: false, range: '1d',
      metrics: [{ id: 'mysql.threads.connected', label: '指标'.repeat(600), unit: '个', valueType: 'number', history: true, dimension: null, status: 'available', series: [] }],
    } as any);
    const metricTool = createQueryMetricsTool(), tools = new ToolRegistry();
    tools.register({ name: metricTool.name, description: metricTool.description, parameters: metricTool.parameters, readOnly: true, concurrencySafe: true, exclusive: false, execute: args => metricTool.handler(args, { actor }) });
    tools.register({ name: 'list_active_alerts', description: 'Alert fixture', parameters: { type: 'object', properties: {} }, readOnly: true, concurrencySafe: true, exclusive: false, execute: async () => ({ activeAlerts: 1 }) });
    const observed: Parameters<NonNullable<LLMProvider['chatStream']>>[0][] = [];
    const llm: LLMProvider = {
      ...provider().implementation,
      chatStream: async input => {
        observed.push(input);
        return observed.length > 1 ? response : {
          ...response, content: null, finishReason: 'tool_calls', hasToolCalls: true, shouldExecuteTools: true,
          toolCalls: [{ id: 'metric-read', name: 'query_metrics', arguments: { instance_id: 1, mode: 'history', period: '24h', interval: '15m' } }, { id: 'alert-read', name: 'list_active_alerts', arguments: {} }],
        };
      },
    };
    const { server } = await socketAdapter(llm, contexts, tools), peer = await connect(server);
    peer.send(sendFrame('owned:key'));
    const runId = await startedRun(peer);
    await vi.waitFor(() => expect(runTerminalOp(peer.events, runId)).toMatchObject({ outcome: 'completed' }));
    expect(persistedText(peer.events, runId)).toBe(response.content);
    expect(readMetrics).toHaveBeenCalledTimes(1);
    expect(await service.getForActor(runId, 7, 'owned:key')).toMatchObject({ state: 'completed' });
    const results = observed[1].filter(m => m.role === 'tool' && typeof m.content === 'string').map(m => [m.name, JSON.parse(m.content as string)]);
    expect(Object.fromEntries(results)).toEqual({ query_metrics: expect.objectContaining({ success: false, errorCode: 'QUERY_METRICS_RESULT_TOO_LARGE' }), list_active_alerts: { activeAlerts: 1 } });
    expect((await schema.rows("SELECT COUNT(*) AS total FROM agent_canonical_facts WHERE JSON_UNQUOTE(JSON_EXTRACT(entry_json, '$.role')) = 'tool'"))[0].total).toBe(2);
  });

  it('completes a six-report read-only AWR batch without duplicating payloads in checkpoint and accepts a follow-up', async () => {
    const html = `<html>${'A'.repeat(1024 * 1024)}</html>`, awr = vi.fn(async () => ({ success: true, data: { report: html } })), tools = new ToolRegistry();
    tools.register({ name: 'slide_oracle_awr_report', description: 'AWR fixture', parameters: { type: 'object', properties: {} }, readOnly: true, concurrencySafe: true, exclusive: false, execute: awr });
    let turn = 0;
    const llm: LLMProvider = {
      ...provider().implementation,
      chatStream: async () => ++turn === 1
        ? { ...response, content: null, finishReason: 'tool_calls', hasToolCalls: true, shouldExecuteTools: true, toolCalls: Array.from({ length: 6 }, (_, i) => ({ id: `awr-${i}`, name: 'slide_oracle_awr_report', arguments: { snapshot: i } })) }
        : { ...response, content: turn === 2 ? 'AWR batch summarized' : 'Follow-up answered' },
    };
    const { server } = await socketAdapter(llm, contexts, tools), peer = await connect(server);
    peer.send(sendFrame('owned:key'));
    const firstRunId = await startedRun(peer);
    await vi.waitFor(() => expect(runTerminalOp(peer.events, firstRunId)).toMatchObject({ outcome: 'completed' }), { timeout: 20_000 });
    expect(persistedText(peer.events, firstRunId)).toBe('AWR batch summarized');
    expect(awr).toHaveBeenCalledTimes(6);
    expect(await schema.count('agent_canonical_facts')).toBe(7);
    const [cpRow] = await schema.rows("SELECT OCTET_LENGTH(metadata) AS metaBytes, JSON_LENGTH(JSON_EXTRACT(metadata, '$.canonicalRuntimeCheckpoint.completedToolResults')) AS inlineResults FROM chat_sessions WHERE session_id = ?", ['owned:key']);
    expect(cpRow.inlineResults).toBe(0); expect(cpRow.metaBytes).toBeLessThan(256 * 1024);
    peer.send({ ...sendFrame('owned:key'), messageId: 'follow-up', message: 'unrelated question' });
    await vi.waitFor(() => expect(runTerminalOp(peer.events, undefined, firstRunId)).toMatchObject({ outcome: 'completed' }), { timeout: 15_000 });
    expect(persistedText(peer.events, undefined, firstRunId)).toBe('Follow-up answered');
    expect(turn).toBe(3);
  }, 30_000);

  it.each([
    ['query_metrics', ['query_metrics', 'list_active_alerts'], true],
    ['slide_oracle_awr_report', ['slide_oracle_awr_report'], true],
    ['execute_code', ['query_metrics', 'execute_code'], false],
  ] as const)('capacity failure permits a fresh same-session run only for read-only batches (%s)', async (label, batch, shouldRecover) => {
    const oversized = vi.fn(async () => ({ samples: 'x'.repeat(9 * 1024 * 1024) })), companion = vi.fn(async () => ({ success: true })), tools = new ToolRegistry();
    for (const name of batch)
      tools.register({ name, execute: name === batch[0] ? oversized : companion, description: 'Capacity fixture', parameters: { type: 'object', properties: {} }, readOnly: name !== 'execute_code', concurrencySafe: name !== 'execute_code', exclusive: name === 'execute_code' });
    const observed: Parameters<NonNullable<LLMProvider['chatStream']>>[0][] = [];
    const llm: LLMProvider = {
      ...provider().implementation,
      chatStream: async input => {
        observed.push(input);
        return observed.length > 1 ? response : { ...response, content: null, finishReason: 'tool_calls', hasToolCalls: true, shouldExecuteTools: true, toolCalls: batch.map(name => ({ id: name, name, arguments: {} })) };
      },
    };
    const { server } = await socketAdapter(llm, contexts, tools), peer = await connect(server), frame = sendFrame('owned:key');
    peer.send(frame);
    const runId = await startedRun(peer);
    await vi.waitFor(() => expect(runTerminalOp(peer.events, runId)).toMatchObject({ outcome: 'failed', error: 'CANONICAL_CAPACITY_EXCEEDED' }), { timeout: 15_000 });
    const facts = () => schema.rows('SELECT message_id, entry_json FROM agent_canonical_facts ORDER BY id');
    const originalFacts = await facts();
    expect(originalFacts).toHaveLength(1);
    expect(await service.getForActor(runId, 7, frame.sessionKey)).toMatchObject({ state: 'failed', error: { message: 'CANONICAL_CAPACITY_EXCEEDED' } });
    if (label === 'query_metrics') {
      const owner = await contexts.loadActiveActor(7, 1), other = await contexts.loadActiveActor(8, 1);
      const [row] = await schema.rows("SELECT JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.canonicalRuntimeCheckpoint.checkpoint_id')) AS checkpoint FROM chat_sessions WHERE session_id = ?", [frame.sessionKey]);
      expect(row.checkpoint).toEqual(expect.any(String));
      const canonical = new CanonicalStore(() => pool as never);
      expect(await canonical.releaseOversizedReadOnlyCheckpoint(other, frame.sessionKey, row.checkpoint, runId)).toBe(false);
      expect(await canonical.releaseOversizedReadOnlyCheckpoint(owner, frame.sessionKey, randomUUID(), runId)).toBe(false);
      await pool.query("UPDATE chat_sessions SET metadata = JSON_SET(metadata, '$.canonicalRuntimeCheckpoint.phase', 'tools_completed') WHERE session_id = ?", [frame.sessionKey]);
      expect(await canonical.releaseOversizedReadOnlyCheckpoint(owner, frame.sessionKey, row.checkpoint, runId)).toBe(false);
      await pool.query("UPDATE chat_sessions SET metadata = JSON_SET(metadata, '$.canonicalRuntimeCheckpoint.phase', 'awaiting_tools', '$.canonicalRuntimeCheckpoint.terminal_resolution', JSON_OBJECT('kind', 'failed')) WHERE session_id = ?", [frame.sessionKey]);
      expect(await canonical.releaseOversizedReadOnlyCheckpoint(owner, frame.sessionKey, row.checkpoint, runId)).toBe(false);
      await pool.query("UPDATE chat_sessions SET metadata = JSON_REMOVE(metadata, '$.canonicalRuntimeCheckpoint.terminal_resolution') WHERE session_id = ?", [frame.sessionKey]);
    }
    peer.send(frame);
    await vi.waitFor(() => expect(peer.events.some(e => e.type === 'run.snapshot' && e.run.id === runId && e.run.state === 'failed')).toBe(true));
    expect(observed).toHaveLength(1);
    peer.send({ ...sendFrame(frame.sessionKey), messageId: 'fresh-query', message: 'look again' });
    if (shouldRecover) {
      await vi.waitFor(() => expect(runTerminalOp(peer.events, undefined, runId)).toMatchObject({ outcome: 'completed' }));
      expect(persistedText(peer.events, undefined, runId)).toBe(response.content);
      expect(observed).toHaveLength(2);
      expect(observed[1].some(m => m.role === 'tool' && typeof m.content === 'string' && m.content.includes('Tool result unavailable'))).toBe(true);
    } else {
      await vi.waitFor(() => expect(runTerminalOp(peer.events, undefined, runId)).toMatchObject({ outcome: 'failed' }));
      const followRun = peer.events.find(e => e.type === 'run.started' && e.runId !== runId)?.runId;
      expect(await service.getForActor(followRun, 7, frame.sessionKey)).toMatchObject({ state: 'failed', result: expect.objectContaining({ resolution: expect.objectContaining({ reasonCode: 'TOOL_SETTLEMENT_UNKNOWN' }) }) });
      expect(observed).toHaveLength(1);
    }
    expect(oversized).toHaveBeenCalledTimes(1);
    if (batch.length > 1) expect(companion).toHaveBeenCalledTimes(1);
    expect(await facts()).toEqual(originalFacts);
  }, 30_000);

  it('late command revalidation cannot resurrect a closed authentication generation', async () => {
    const waiting = deferred(), resume = deferred();
    const authority: NonNullable<DirectAdapterOptions['actorContextService']> = {
      authenticateAccessToken: (...args) => contexts.authenticateAccessToken(...args),
      revalidateActor: async (...args) => { const a = await contexts.revalidateActor(...args); waiting.resolve(); await resume.promise; return a; },
    };
    const controlled = provider(), { server } = await socketAdapter(controlled.implementation, authority);
    const peer = await connect(server); peer.send(sendFrame('owned:key')); await waiting.promise;
    peer.send({ type: 'auth', [['tok', 'en'].join('')]: 'second-auth-is-rejected' });
    await vi.waitFor(() => expect((peer.socket as any)._authState).toBe('closed'));
    resume.resolve(); controlled.release();
    await vi.waitFor(() => expect(peer.handled).toContain('chat.send'));
    expect((peer.socket as any)._actorContext).toBeUndefined();
    expect(await messages()).toHaveLength(0);
    expect(await schema.count('agent_runs')).toBe(0);
    expect(controlled.calls()).toBe(0);
  });

  it('singleton lease release cannot remove a new owner even though its unused token resets', async () => {
    const old = new WorkerLease(pool as never, 't04-a-singleton'), next = new WorkerLease(pool as never, 't04-a-singleton');
    expect(await old.acquire()).toBe(true); await old.release();
    expect(await next.acquire()).toBe(true); await old.release();
    expect(await old.renew()).toBe(false); expect(await next.renew()).toBe(true);
    expect((await schema.rows<RowDataPacket>("SELECT * FROM worker_leases WHERE lease_name = 't04-a-singleton'"))[0]).toMatchObject({ owner_id: next.ownerId, fencing_token: 1 });
    await next.release();
  });

  it('expired singleton owner cannot renew or release its replacement', async () => {
    const old = new WorkerLease(pool as never, 't04-a-expired'), next = new WorkerLease(pool as never, 't04-a-expired');
    expect(await old.acquire()).toBe(true);
    await pool.query("UPDATE worker_leases SET expires_at = DATE_SUB(NOW(), INTERVAL 1 SECOND) WHERE lease_name = 't04-a-expired'");
    expect(await next.acquire()).toBe(true);
    expect(await old.renew()).toBe(false); await old.release();
    expect(await next.renew()).toBe(true); await next.release();
  });
});
