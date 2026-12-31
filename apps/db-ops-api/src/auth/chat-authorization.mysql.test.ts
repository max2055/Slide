import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpenAIProvider, ToolRegistry, type LLMProvider } from '@slide/agent-core';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Pool } from 'mysql2/promise';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { AgentRunService } from '../adapter/agent-run-service.js';
import { DirectAdapter } from '../adapter/direct-adapter.js';
import * as engines from '../adapter/get-agent-engine.js';
import { createVerifyToken } from '../auth-middleware.js';
import { chatDatabaseService } from '../chat-database-service.js';
import { handleChatSend } from '../chat-handler.js';
import { registerChatRoutes } from '../chat-routes.js';
import { CronAuthorityService } from '../cron/cron-authority.js';
import { dbConnection } from '../db-connection.js';
import { InvestigationAuthorization } from '../investigations/authorization.js';
import { PlatformUnavailableError } from '../lifecycle/platform-unavailable.js';
import { MigrationRunner } from '../migrations/runner.js';
import { createMysqlTestSchema, withPreMigrationUpgrade, type MysqlTestSchema } from '../../tests/helpers/index.js';
import { ActorContextService, signAccessToken, type ActorContext } from './actor-context.js';
import { chatCredential } from './chat-credential.js';
import { ChatExecution, guardedChatProvider, withChatExecution } from './chat-execution.js';

const port = Number(process.env.MAX684_MYSQL_PORT);
if (process.env.MAX684_ACCEPTANCE === '1' && !port) throw new Error('MAX684_MYSQL_PORT is required for explicit acceptance');
const JWT_ENV_KEY = ['JWT', 'SECRET', 'KEY'].join('_');
const API_KEY_FIELD = ['api', 'Key'].join('');
const observed: Array<{ id: string; status: string }> = [];

describe.skipIf(!port)('MAX-684 real SQL/JWT/HTTP/WS; controlled model endpoint', () => {
  const jwtKey = randomUUID();
  let schema: MysqlTestSchema, pool: Pool, app: FastifyInstance, endpoint: Server, workspace: string, adapter: DirectAdapter;
  let actors: ActorContextService, provider: LLMProvider, runs: AgentRunService;
  let session: string, other: string, modelCalls = 0, toolCalls = 0, hold = false;
  const releases: Array<() => void> = [], clients: WebSocket[] = [], scopes: ChatExecution[] = [];
  const oldPool = (chatDatabaseService as any).pool;

  const authJwt = async (id = 68401, seconds = 60) => signAccessToken(await actors.loadActiveActor(id), jwtKey, seconds);
  const actor = async (id = 68401, seconds = 60) => actors.authenticateAccessToken(await authJwt(id, seconds), jwtKey);
  const scope = (a: ActorContext, key = session, signal?: AbortSignal) => {
    const s = new ChatExecution(a, key, randomUUID(), () => chatDatabaseService.authorizeSession(a, key, 'append'), signal);
    scopes.push(s); return s;
  };
  const revoke = (id = 68401, code = 'chat:view') => pool.query('DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE rp.role_id=? AND p.code=?', [id, code]);
  const grant = (id = 68401, code = 'chat:view') => pool.query('INSERT IGNORE INTO role_permissions(role_id,permission_id) SELECT ?,id FROM permissions WHERE code=?', [id, code]);
  const call = async (path: string, method = 'GET', body?: unknown, jwt?: string) => {
    const res = await fetch(String(app.listeningOrigin) + path, {
      method, headers: { ...(jwt ? { authorization: `Bearer ${jwt}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.text() };
  };
  const wsPeer = (userId: number) => [...(adapter as any).wsServer.clients].find((ws: any) => ws._actorContext?.userId === userId) as WebSocket;
  async function client(jwt: string) {
    const socket = new WebSocket(`ws://127.0.0.1:${(adapter as any).wsServer.address().port}`);
    clients.push(socket);
    const events: any[] = [];
    socket.on('message', d => events.push(JSON.parse(d.toString())));
    await new Promise<void>((res, rej) => { socket.once('open', res); socket.once('error', rej); });
    socket.send(JSON.stringify({ type: 'auth', token: jwt, capabilities: ['parts-stream-v1'] }));
    await vi.waitFor(() => expect(events.some(e => e.type === 'auth_ok')).toBe(true));
    return { socket, events };
  }
  async function caseDone(id: string, work: () => Promise<void>) {
    try { await work(); observed.push({ id, status: 'passed' }); }
    catch (err) { observed.push({ id, status: 'failed' }); throw err; }
  }
  async function withFrontendDom<T>(work: (dom: any) => Promise<T>, patchFetch = false): Promise<T> {
    const { JSDOM } = createRequire(new URL('../../../../frontend/package.json', import.meta.url))('jsdom');
    const dom = new JSDOM('', { url: String(app.listeningOrigin) });
    const nativeFetch = globalThis.fetch;
    for (const k of ['window', 'document', 'HTMLElement', 'customElements', 'localStorage', 'sessionStorage', 'location', 'navigator', 'CustomEvent']) vi.stubGlobal(k, dom.window[k]);
    vi.stubGlobal('WebSocket', WebSocket);
    if (patchFetch) vi.stubGlobal('fetch', (inp: any, opts?: any) => nativeFetch(typeof inp === 'string' ? new URL(inp, String(app.listeningOrigin)) : inp, opts));
    try { return await work(dom); }
    finally { vi.unstubAllGlobals(); dom.window.close(); }
  }

  beforeAll(async () => {
    if (port === 3306) throw new Error('Use isolated test SQL, never platform 3306');
    schema = await createMysqlTestSchema({
      host: process.env.MAX684_MYSQL_HOST ?? '127.0.0.1', port,
      user: process.env.MAX684_MYSQL_USER ?? 'root', password: process.env.MAX684_MYSQL_PASSWORD ?? '',
      prefix: 'max684', connectionLimit: 8, schemaMode: 'none',
    });
    pool = schema.pool;
    await withPreMigrationUpgrade(schema.admin, schema.options, 'max684_mig', id => id !== '160_chat_execution_authority.sql', async ({ priorDir }) => {
      await new MigrationRunner(pool, priorDir).run();
    });
    await new MigrationRunner(pool).run();
    await new MigrationRunner(pool).run();
    const cols = await schema.rows("SELECT COLUMN_NAME, COLUMN_COMMENT FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='agent_runs' AND COLUMN_NAME LIKE 'chat_%'");
    expect(cols).toHaveLength(3);
    expect(cols.every(c => c.COLUMN_COMMENT.length > 0)).toBe(true);
    await withPreMigrationUpgrade(schema.admin, schema.options, 'max684_fresh', () => false, async ({ pool: fresh }) => {
      await new MigrationRunner(fresh).run();
    });
    actors = new ActorContextService(() => pool as never);
    runs = new AgentRunService(() => pool as never);
    vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool);
    (chatDatabaseService as any).pool = pool;
    await pool.query("INSERT IGNORE INTO permissions(code,name,resource,action) VALUES('ai:manage','fixture AI business permission','ai','manage')");
    for (const id of [68401, 68402]) {
      await pool.query("INSERT INTO users(id,username,password_hash) VALUES(?,?,'test-not-login')", [id, `max684-${id}`]);
      await pool.query('INSERT INTO roles(id,name) VALUES(?,?)', [id, `max684-${id}`]);
      await pool.query('INSERT INTO user_roles(user_id,role_id) VALUES(?,?)', [id, id]);
      for (const code of ['chat:view', 'ai:manage', 'cron:manage']) await grant(id, code);
    }
    endpoint = createServer(async (req, res) => {
      if (req.url === '/tool') { toolCalls++; res.end('{}'); return; }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      modelCalls++;
      if (hold) await new Promise<void>(r => releases.push(r));
      const content = 'CONTROLLED_MODEL_PRIVATE';
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const chunk of [{ delta: { content }, finish_reason: null }, { delta: {}, finish_reason: 'stop' }])
          res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', choices: [{ index: 0, ...chunk }] })}\n\n`);
        res.end('data: [DONE]\n\n');
      } else {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
      }
    });
    await new Promise<void>(r => endpoint.listen(0, '127.0.0.1', r));
    provider = new OpenAIProvider({ [API_KEY_FIELD]: 'controlled-local-fixture', baseURL: `http://127.0.0.1:${(endpoint.address() as any).port}/v1`, model: 'fixture' } as any);
    workspace = await mkdtemp(join(tmpdir(), 'max684-'));
    vi.stubEnv('AGENT_WS_HOST', '127.0.0.1'); vi.stubEnv('AGENT_WS_PORT', '0'); vi.stubEnv(JWT_ENV_KEY, jwtKey); vi.stubEnv('SLIDE_MEMORY_PIPELINE_ENABLED', 'false');
    adapter = new DirectAdapter({ tools: new ToolRegistry(), toolsForActor: () => new ToolRegistry(), llmProvider: provider, workspace, actorContextService: actors });
    await adapter.start();
    app = Fastify();
    vi.spyOn(engines, 'getAgentEngine').mockResolvedValue(adapter);
    await registerChatRoutes(app, { verifyToken: createVerifyToken(jwtKey, actors), service: chatDatabaseService, getGreeting: () => 'fixture greeting', handleChatSend });
    await app.listen({ host: '127.0.0.1', port: 0 });
  }, 60000);

  beforeEach(async () => {
    hold = false;
    await pool.query("UPDATE users SET status='active',session_version=1 WHERE id IN (68401,68402)");
    for (const id of [68401, 68402]) for (const code of ['chat:view', 'ai:manage', 'cron:manage']) await grant(id, code);
    session = (await chatDatabaseService.createSession(await actor())).session_id;
    other = (await chatDatabaseService.createSession(await actor(68402))).session_id;
    await chatDatabaseService.addMessage(await actor(), session, { messageId: randomUUID(), role: 'user', content: 'PRIVATE_OWNER_HISTORY' });
  });

  afterEach(async () => {
    hold = false; for (const r of releases.splice(0)) r();
    for (const s of scopes.splice(0)) { s.controller.abort(new Error('fixture cleanup')); s.release(); }
    for (const ws of clients.splice(0)) ws.terminate();
  });

  afterAll(async () => {
    hold = false; for (const r of releases.splice(0)) r();
    for (const ws of clients) ws.terminate();
    await app?.close(); await adapter?.dispose();
    await new Promise<void>(r => (endpoint ? endpoint.close(() => r()) : r()));
    (chatDatabaseService as any).pool = oldPool; vi.restoreAllMocks(); vi.unstubAllEnvs();
    await schema?.close();
    if (workspace) await rm(workspace, { recursive: true, force: true });
    if (process.env.MAX684_EVIDENCE) await writeFile(process.env.MAX684_EVIDENCE, JSON.stringify({
      observed, modelCalls, toolCalls,
      modelBoundary: 'real local OpenAI-compatible HTTP endpoint, controlled output; no paid provider',
      serviceBoundary: 'real Fastify routes/DirectAdapter runner, real WS, real MySQL migrations and JWT', schemaDropped: true,
    }, null, 2));
  });

  it.each(['revocation', 'expiry', 'query failure'])('Legacy rejects queued frames on %s before sending', async change => {
    const jwt = await authJwt(68401, change === 'expiry' ? 2 : 60);
    const live = await client(jwt), peer = wsPeer(68401), closed: number[] = [];
    live.socket.on('close', code => closed.push(code));
    let resolve!: () => void;
    const promise = new Promise<void>(d => { resolve = d; });
    const revalidate = actors.revalidateActor.bind(actors);
    const finalCheck = vi.spyOn(actors, 'revalidateActor').mockImplementationOnce(async a => { await promise; return revalidate(a); });
    const rawExecute = pool.execute.bind(pool), execute = vi.spyOn(pool, 'execute');
    try {
      for (const sequence of [1, 2]) expect((adapter as any).sendSocketEvent(peer, { type: 'text_delta', sessionKey: session, sequence, delta: 'QUEUED_LEGACY_PRIVATE' })).toBe(true);
      const drained = (adapter as any).socketWriter.authorizationTail(peer);
      await vi.waitFor(() => expect(finalCheck).toHaveBeenCalledTimes(1));
      if (change === 'revocation') await revoke();
      else if (change === 'expiry') await vi.waitFor(() => expect(closed).toEqual([4001]), { timeout: 3000 });
      else execute.mockImplementation(((sql: string, ...args: any[]) =>
        sql.includes('FROM users u') ? Promise.reject(Object.assign(new Error('fixture SQL failure'), { code: 'ECONNRESET' })) : (rawExecute as any)(sql, ...args)) as typeof pool.execute);
      resolve();
      await drained;
      if (change === 'revocation') await vi.waitFor(() => expect(live.events.some(e => e.code === 'CHAT_FORBIDDEN')).toBe(true));
      if (change === 'query failure') await vi.waitFor(() => expect(closed).toEqual([1013]));
      expect(live.events.some(e => e.type === 'text_delta')).toBe(false);
    } finally { resolve(); finalCheck.mockRestore(); execute.mockRestore(); }
  });

  it.each(['watch', 'history', 'replay'])('MF-I2 real %s denial isolates hidden A from active B', async entry => {
    const a = await actor(), b = await actor(68402);
    const hidden = (await chatDatabaseService.createSession(b)).session_id;
    const previousRun = (await runs.claim(b.userId, hidden, randomUUID(), randomUUID(), b)).run;
    await pool.query('UPDATE chat_sessions SET user_id=? WHERE session_id=?', [a.userId, hidden]);
    await chatDatabaseService.grantSessionShare(a, hidden, b.userId, 'read');
    const jwt = await authJwt(68402);
    expect((await call(`/api/chat/history?sessionKey=${hidden}`, 'GET', undefined, jwt)).status).toBe(200);
    await pool.query('DELETE FROM chat_session_shares WHERE session_id=?', [hidden]);
    await withFrontendDom(async dom => {
      const { DirectGatewayClient, handleDirectAdapterEvent } = await import(new URL('../../../../frontend/src/app/ui/direct-gateway.ts', import.meta.url).href);
      const { activateChatSession, chatSessionHost } = await import(new URL('../../../../frontend/src/app/ui/chat-session-state.ts', import.meta.url).href);
      const state: any = {
        sessionKey: hidden, chatMessages: [{ content: 'MF_I2_HIDDEN_PRIVATE' }], chatMessage: 'A draft', chatAttachments: [], chatQueue: [],
        chatLoading: false, chatSending: false, chatRunId: null, chatStream: null, chatStreamStartedAt: null,
        chatMessageProjection: null,
        refreshSessionsAfterChat: new Set(), settings: {}, applySettings() {},
      };
      const retiredA = chatSessionHost(state); activateChatSession(state, other);
      const preservedB = [{ content: 'MF_I2_AUTHORIZED_B' }]; state.chatMessages = preservedB; state.chatMessage = 'B draft';
      const frames: any[] = [], changes: string[] = [];
      const gateway = new DirectGatewayClient({
        url: `ws://127.0.0.1:${(adapter as any).wsServer.address().port}`, chatAcceptTimeoutMs: 5000,
        onEvent: (ev: any) => { frames.push(ev); handleDirectAdapterEvent(state, ev); }, onStateChange: (c: string) => changes.push(c),
      });
      (dom.window as any).__apiClient = { getToken: () => jwt }; state.client = gateway;
      const sendEvent = (adapter as any).sendSocketEvent.bind(adapter);
      const lost = vi.spyOn(adapter as any, 'sendSocketEvent').mockImplementation((ws: any, ev: any) => ev.type === 'run.started' ? true : sendEvent(ws, ev));
      const send = vi.spyOn(WebSocket.prototype, 'send');
      const count = modelCalls, tools = toolCalls;
      let settledB = false;
      try {
        gateway.connect(); await vi.waitFor(() => expect(changes).toContain('connected'));
        gateway.watchSession(other); hold = true;
        const ack = gateway.sendChat(other, 'B pending receipt').then(() => { settledB = true; }, () => { settledB = true; });
        await vi.waitFor(() => expect(modelCalls).toBe(count + 1));
        const pendingB = [...(gateway as any).pendingChatAcknowledgements.keys()]; expect(pendingB).toHaveLength(1);
        const messageId = entry === 'replay' ? previousRun.messageId : randomUUID();
        const req: any = { type: entry === 'replay' ? 'chat.send' : `chat.${entry}`, sessionKey: ` agent:main:${hidden} `, messageId, runId: previousRun.id };
        if (entry === 'replay') Object.assign(req, { message: 'must not replay', idempotencyKey: previousRun.idempotencyKey });
        (gateway as any).ws.send(JSON.stringify(req));
        await vi.waitFor(() => expect(frames.some(e => e.code === 'CHAT_SESSION_NOT_FOUND')).toBe(true));
        expect(frames.find(e => e.code === 'CHAT_SESSION_NOT_FOUND')).toMatchObject({ sessionKey: hidden, messageId, runId: previousRun.id });
        expect(state.chatMessages).toBe(preservedB); expect(state.chatMessage).toBe('B draft');
        expect(state.chatAccessDenied).not.toBe(true); expect(settledB).toBe(false);
        expect([...(gateway as any).pendingChatAcknowledgements.keys()]).toEqual(pendingB);
        expect((adapter as any).sessionSubscribers.get(other)?.has(wsPeer(b.userId))).toBe(true);
        (gateway as any).dispatchEvent({ type: 'error', code: 'CHAT_SESSION_NOT_FOUND' });
        (gateway as any).dispatchEvent({ type: 'error', code: 'CHAT_SESSION_NOT_FOUND', runId: 'unknown-run' });
        expect(state.chatMessages).toBe(preservedB); expect(state.chatMessage).toBe('B draft');
        expect([...(gateway as any).pendingChatAcknowledgements.keys()]).toEqual(pendingB);
        (gateway as any).dispatchEvent({
          type: 'stream.snapshot', sessionKey: hidden,
          stream: { version: 1, streamEpoch: 'late', runId: 'late-a', turnId: 'turn', subscriptionId: (gateway as any).streamSubscriptions.get(hidden) ?? 'sub-a', fromSeq: 1, toSeq: 1 },
          snapshot: { version: 1, runId: 'late-a', attempt: 1, sequence: 1, phase: 'generating', parts: [{ messageId: 'm-a', part: { id: 'p-a', type: 'text', text: 'MF_I2_LATE_A', source: 'fact', status: 'partial' } }] },
        });
        retiredA.chatMessages = [{ content: 'MF_I2_LATE_RECEIVER' }];
        expect(state.chatMessages).toBe(preservedB);
        activateChatSession(state, hidden); expect(state.chatMessages).toEqual([]); expect(state.chatAccessDenied).toBe(true);
        activateChatSession(state, other); expect(state.chatMessages).toBe(preservedB); expect(state.chatMessage).toBe('B draft');
        expect([modelCalls, toolCalls]).toEqual([count + 1, tools]);
        const sends = send.mock.calls.map(([raw]) => { try { return JSON.parse(String(raw)); } catch { return {}; } }).filter(f => f.type === 'chat.send');
        expect(sends.filter(f => f.message === 'B pending receipt')).toHaveLength(1);
        await revoke(b.userId);
        (gateway as any).ws.send(JSON.stringify({ type: 'chat.watch', sessionKey: other }));
        await vi.waitFor(() => expect(frames.some(e => e.code === 'CHAT_FORBIDDEN')).toBe(true));
        expect(state.chatMessages).toEqual([]); expect(state.chatAccessDenied).toBe(true);
        await ack; expect(settledB).toBe(true);
        expect([modelCalls, toolCalls]).toEqual([count + 1, tools]);
        gateway.disconnect(); await ack;
        observed.push({ id: `MF-I2-real-dual-view-${entry}`, status: 'passed' });
      } finally { gateway.disconnect(); lost.mockRestore(); send.mockRestore(); hold = false; for (const r of releases.splice(0)) r(); }
    });
  }, 12000);

  it.each(['watch', 'replay'].flatMap(entry =>
    ['expired', 'unbound', 'version'].flatMap(binding => ['acquire', 'begin'].map(fault => ({ entry, binding, fault })))))(
    'MF-I1 $entry $binding recovery-$fault keeps staged SQL private', async ({ entry, binding, fault }) => {
      const a = await actor(68401, binding === 'expired' ? 1 : 60);
      const run = (await runs.claim(a.userId, session, randomUUID(), randomUUID(), a)).run;
      const interrupted = new AgentRunService(() => ({ query: pool.query.bind(pool), getConnection: async () => { throw new Error('staging interruption'); } }) as never);
      await expect(interrupted.complete(run, { type: 'complete', finalContent: 'MF_I1_STAGED_PRIVATE', stopReason: 'completed' })).rejects.toThrow('staging interruption');
      if (binding === 'expired') await new Promise(r => setTimeout(r, Math.max(0, run.chatAuthority!.expiresAt - Date.now() + 20)));
      if (binding === 'unbound') await pool.query('UPDATE agent_runs SET chat_session_version=NULL,chat_credential_ref=NULL,chat_credential_expires_ms=NULL WHERE id=?', [run.id]);
      if (binding === 'version') await pool.query('UPDATE users SET session_version=2 WHERE id=68401');
      const live = await client(await authJwt()), count = modelCalls, tools = toolCalls;
      const getConn = pool.getConnection.bind(pool);
      const failure = vi.spyOn(pool, 'getConnection').mockImplementationOnce(async () => {
        if (fault === 'acquire') throw new Error('MF-I1 recovery acquisition fault');
        const conn = await getConn();
        const begin = vi.spyOn(conn, 'beginTransaction').mockRejectedValueOnce(new Error('MF-I1 recovery transaction fault'));
        const release = conn.release.bind(conn);
        vi.spyOn(conn, 'release').mockImplementationOnce(() => { begin.mockRestore(); release(); });
        return conn;
      });
      try {
        live.socket.send(JSON.stringify(entry === 'watch'
          ? { type: 'chat.watch', sessionKey: session, subscriptionId: randomUUID() }
          : { type: 'chat.send', sessionKey: session, message: 'must not reexecute', messageId: run.messageId, idempotencyKey: run.idempotencyKey }));
        await vi.waitFor(() => expect(live.events.some(e => e.code === 'COMPLETION_STORAGE_FAILED')).toBe(true));
        expect(live.events.some(e => JSON.stringify(e).includes('MF_I1_STAGED_PRIVATE'))).toBe(false);
        const snap = live.events.find(e => e.type === 'run.snapshot');
        expect(snap.run.result).toEqual({ completionPending: true });
        expect(snap.run.chatAuthority).toBeUndefined();
        const runRows = await schema.rows('SELECT result_json,state FROM agent_runs WHERE id=?', [run.id]);
        expect(JSON.stringify(runRows)).toContain('MF_I1_STAGED_PRIVATE'); expect(runRows[0].state).toBe('running');
        expect([modelCalls, toolCalls]).toEqual([count, tools]);
      } finally { failure.mockRestore(); }
      live.socket.send(JSON.stringify({ type: 'chat.watch', sessionKey: session, subscriptionId: randomUUID() }));
      await vi.waitFor(() => expect(live.events.some(e => e.type === 'run.snapshot' && e.run.state === 'cancelled')).toBe(true));
      expect(await schema.rows("SELECT id FROM chat_messages WHERE session_id=? AND role='assistant'", [session])).toHaveLength(0);
      expect(live.events.some(e => JSON.stringify(e).includes('MF_I1_STAGED_PRIVATE'))).toBe(false);
      expect([modelCalls, toolCalls]).toEqual([count, tools]);
      observed.push({ id: `MF-I1-${entry}-parts-${binding}-${fault}`, status: 'passed' });
    });

  it.each(['identity', 'acl-share', 'owner', 'linked-investigation'])('MF-I3 %s SQL failure stays temporary at admission and output', async stage => {
    const a = await actor(), b = await actor(68402);
    await chatDatabaseService.grantSessionShare(a, session, b.userId, 'read');
    const jwt = await authJwt(68402), live = await client(jwt), count = modelCalls, tools = toolCalls;
    const closed: number[] = []; live.socket.on('close', c => closed.push(c));
    const rawQuery = pool.query.bind(pool), rawExecute = pool.execute.bind(pool);
    let hits = 0, identitySuccess = 0;
    const matches = (sql: string, values: any[]) => stage === 'identity' ? /FROM users u/.test(sql) && values?.[0] === 68402
      : stage === 'acl-share' ? /SELECT cs\.\* FROM chat_sessions cs/.test(sql)
      : stage === 'owner' ? /FROM users u/.test(sql) && values?.[0] === 68401
      : /SELECT id FROM investigations WHERE session_id/.test(sql);
    const intercept = (raw: any) => async (sql: any, values: any, ...rest: any[]) => {
      if (matches(String(sql), values)) { hits++; throw Object.assign(new Error('MF-I3 targeted SQL connection reset'), { code: 'ECONNRESET' }); }
      const result = await raw(sql, values, ...rest);
      if (/FROM users u/.test(String(sql)) && values?.[0] === 68402) identitySuccess++;
      return result;
    };
    const withFault = async (fn: () => Promise<void>) => {
      const qf = vi.spyOn(pool, 'query').mockImplementation(intercept(rawQuery) as any);
      const ef = vi.spyOn(pool, 'execute').mockImplementation(intercept(rawExecute) as any);
      try { await fn(); } finally { qf.mockRestore(); ef.mockRestore(); }
    };
    await withFault(async () => {
      const http = await call(`/api/chat/history?sessionKey=${session}`, 'GET', undefined, jwt);
      expect(http.status).toBe(503); expect(http.body).not.toContain('PRIVATE_OWNER_HISTORY');
      live.socket.send(JSON.stringify({ type: 'chat.watch', sessionKey: session }));
      await vi.waitFor(() => expect(closed).toEqual([1013]));
      expect(live.events.some(e => ['CHAT_SESSION_NOT_FOUND', 'CHAT_FORBIDDEN'].includes(e.code))).toBe(false);
    });
    const output = await client(jwt), outputClosed: number[] = [];
    output.socket.on('close', c => outputClosed.push(c));
    output.socket.send(JSON.stringify({ type: 'chat.watch', sessionKey: session, subscriptionId: randomUUID() }));
    await vi.waitFor(() => expect((adapter as any).sessionSubscribers.get(session)?.size).toBe(1));
    await withFault(async () => {
      (adapter as any).sendSocketEvent(wsPeer(b.userId), { type: 'complete', sessionKey: session, finalContent: 'MF_I3_OUTBOUND_PRIVATE' });
      await vi.waitFor(() => expect(outputClosed).toEqual([1013]));
      expect(JSON.stringify(output.events)).not.toContain('MF_I3_OUTBOUND_PRIVATE');
      expect(output.events.some(e => ['CHAT_SESSION_NOT_FOUND', 'CHAT_FORBIDDEN'].includes(e.code))).toBe(false);
    });
    const recovered = await client(jwt);
    recovered.socket.send(JSON.stringify({ type: 'chat.watch', sessionKey: session, subscriptionId: randomUUID() }));
    await vi.waitFor(() => expect((adapter as any).sessionSubscribers.get(session)?.size).toBe(1));
    expect((await call(`/api/chat/history?sessionKey=${session}`, 'GET', undefined, jwt)).status).toBe(200);
    expect([modelCalls, toolCalls]).toEqual([count, tools]);
    expect(hits).toBeGreaterThan(0);
    if (stage !== 'identity') expect(identitySuccess).toBeGreaterThan(0);
    await pool.query('DELETE FROM chat_session_shares WHERE session_id=?', [session]);
    expect((await call(`/api/chat/history?sessionKey=${session}`, 'GET', undefined, jwt)).status).toBe(404);
    observed.push({ id: `MF-I3-${stage}`, status: 'passed' });
  });

  it.each(['history', 'send', 'replay'])('MF-I3 ACL SQL failure in %s closes 1013 without permanent denial or execution', async entry => {
    const a = await actor(), jwt = await authJwt(), live = await client(jwt);
    const previous = (await runs.claim(a.userId, session, randomUUID(), randomUUID(), a)).run;
    const codes: number[] = []; live.socket.on('close', c => codes.push(c));
    const raw = pool.query.bind(pool), count = modelCalls, tools = toolCalls;
    const failure = vi.spyOn(pool, 'query').mockImplementation((async (sql: any, ...args: any[]) => {
      if (/SELECT cs\.\* FROM chat_sessions cs/.test(String(sql))) throw Object.assign(new Error('MF-I3 command ACL connection reset'), { code: 'ECONNRESET' });
      return (raw as any)(sql, ...args);
    }) as any);
    try {
      live.socket.send(JSON.stringify({
        type: entry === 'history' ? 'chat.history' : 'chat.send', sessionKey: session, message: 'not admitted',
        messageId: entry === 'replay' ? previous.messageId : randomUUID(),
        idempotencyKey: entry === 'replay' ? previous.idempotencyKey : randomUUID(),
      }));
      await vi.waitFor(() => expect(codes).toEqual([1013]));
      expect(live.events.some(e => ['CHAT_FORBIDDEN', 'CHAT_SESSION_NOT_FOUND'].includes(e.code))).toBe(false);
      expect(live.events.some(e => e.type === 'run.started' || e.finalContent)).toBe(false);
      expect([modelCalls, toolCalls]).toEqual([count, tools]);
    } finally { failure.mockRestore(); }
    observed.push({ id: `MF-I3-ACL-${entry}`, status: 'passed' });
  });

  it('MF-I3 HTTP final authority read failure replaces already loaded history with 503', async () => {
    const jwt = await authJwt(), raw = pool.query.bind(pool); let aclReads = 0;
    const failure = vi.spyOn(pool, 'query').mockImplementation((async (sql: any, ...args: any[]) => {
      if (/SELECT cs\.\* FROM chat_sessions cs/.test(String(sql)) && ++aclReads === 3)
        throw Object.assign(new Error('MF-I3 final HTTP authority read reset'), { code: 'ECONNRESET' });
      return (raw as any)(sql, ...args);
    }) as any);
    try {
      const result = await call(`/api/chat/history?sessionKey=${session}`, 'GET', undefined, jwt);
      expect(aclReads).toBe(3); expect(result.status).toBe(503); expect(result.body).not.toContain('PRIVATE_OWNER_HISTORY');
    } finally { failure.mockRestore(); }
    observed.push({ id: 'MF-I3-HTTP-outbound', status: 'passed' });
  });

  it('MF-I3 unknown ACL exceptions remain internal errors, never a permanent not-found or unavailable label', async () => {
    const jwt = await authJwt(), live = await client(jwt), raw = pool.query.bind(pool);
    const fault = vi.spyOn(pool, 'query').mockImplementation((async (sql: any, ...args: any[]) => {
      if (/SELECT cs\.\* FROM chat_sessions cs/.test(String(sql))) throw new TypeError('MF-I3 unknown query bug');
      return (raw as any)(sql, ...args);
    }) as any);
    try {
      expect((await call(`/api/chat/history?sessionKey=${session}`, 'GET', undefined, jwt)).status).toBe(500);
      live.socket.send(JSON.stringify({ type: 'chat.watch', sessionKey: session, messageId: 'unknown-error' }));
      await vi.waitFor(() => expect(live.events.some(e => e.type === 'error')).toBe(true));
      expect(live.events.some(e => ['CHAT_SESSION_NOT_FOUND', 'CHAT_FORBIDDEN', 'PLATFORM_UNAVAILABLE'].includes(e.code))).toBe(false);
      expect(live.socket.readyState).toBe(WebSocket.OPEN);
    } finally { fault.mockRestore(); }
    observed.push({ id: 'MF-I3-unknown-not-reclassified', status: 'passed' });
  });

  it('HTTP/WS complete rejection matrix: no authority creates no run/session/model request', async () => {
    const jwt = await authJwt(); await revoke(); const before = modelCalls;
    const routes: Array<[string, string, unknown?]> = [
      ['/api/chat/greeting', 'GET'], [`/api/chat/history?sessionKey=${session}`, 'GET'], ['/api/sessions', 'GET'],
      ['/api/chat/send', 'POST', { message: 'new' }], ['/api/chat/send', 'POST', { sessionKey: session, message: 'own' }],
      [`/api/sessions/${session}`, 'PATCH', { model: 'x' }], [`/api/sessions/${session}`, 'DELETE'], [`/api/sessions/${session}/cap`, 'POST', { maxMessages: 1 }],
    ];
    for (const [path, method, body] of routes) { const r = await call(path, method, body, jwt); expect(r.status).toBe(403); expect(r.body).not.toContain('PRIVATE_OWNER_HISTORY'); }
    const ws = await client(jwt);
    for (const type of ['chat.send', 'chat.steer', 'chat.history', 'chat.watch', 'memory.list', 'memory.retry', 'memory.export', 'memory.import', 'memory.delete', 'memory.share'])
      ws.socket.send(JSON.stringify({ type, sessionKey: session, message: 'denied' }));
    await vi.waitFor(() => expect(ws.events.filter(e => e.code === 'CHAT_FORBIDDEN').length).toBe(10));
    expect(modelCalls).toBe(before);
    expect((await call(`/api/chat/history?sessionKey=${session}`)).status).toBe(401);
    await grant();
    expect((await call(`/api/chat/history?sessionKey=${other}`, 'GET', undefined, jwt)).status).toBe(404);
    await chatDatabaseService.grantSessionShare(await actor(68402), other, 68401, 'read');
    expect((await call(`/api/chat/history?sessionKey=${other}`, 'GET', undefined, jwt)).status).toBe(200);
    expect((await call('/api/chat/send', 'POST', { sessionKey: other, message: 'read-only share' }, jwt)).status).toBe(404);
    const live = await client(await authJwt()), messageId = randomUUID(), idempotencyKey = randomUUID();
    live.socket.send(JSON.stringify({ type: 'chat.send', sessionKey: session, message: 'real WS controlled response', messageId, idempotencyKey }));
    await vi.waitFor(() => expect(live.events.some(e => e.type === 'run.snapshot' && e.run?.state === 'completed')).toBe(true), { timeout: 3000 });
    const stored = await runs.findByIdempotencyKey(68401, idempotencyKey);
    expect(stored?.state).toBe('completed'); expect(JSON.stringify(live.events)).not.toContain('credentialRef'); expect(stored?.chatAuthority?.credentialRef).toHaveLength(64);
    const bound = (await chatDatabaseService.createSession(await actor())).session_id;
    const boundInvId = randomUUID();
    await pool.query("INSERT INTO investigations(id,title,goal,profile_id,profile_version,session_id,owner_kind,owner_id,scope_version) VALUES(?,'fixture','fixture','ops',1,?,'user',68401,?)", [boundInvId, bound, 'a'.repeat(64)]);
    // Authorized owner receives 409 CHAT_SESSION_INVESTIGATION_READONLY instead of false 404 while still blocked from bypassing investigation executor
    const boundSend = await call('/api/chat/send', 'POST', { sessionKey: bound, message: 'cannot bypass investigation executor' }, await authJwt());
    expect(boundSend.status).toBe(409);
    expect(JSON.parse(boundSend.body)).toMatchObject({ code: 'CHAT_SESSION_INVESTIGATION_READONLY', investigationId: boundInvId });
    await revoke();
    expect((await call(`/api/chat/history?sessionKey=${bound}`, 'GET', undefined, jwt)).status).toBe(403);
    observed.push({ id: 'HTTP-WS-rejection-matrix', status: 'passed' });
  });

  it('staged answer recovery checks original authority and preserves reconciliation facts', async () => {
    const a = await actor(), run = (await runs.claim(a.userId, session, randomUUID(), randomUUID(), a)).run;
    const failedCommit = new AgentRunService(() => ({ query: pool.query.bind(pool), getConnection: async () => { throw new Error('fixture-staging-crash'); } }) as never);
    await expect(failedCommit.complete(run, { type: 'complete', finalContent: 'STAGED_PRIVATE', stopReason: 'completed' })).rejects.toThrow('fixture-staging-crash');
    const count = modelCalls; await revoke();
    expect((await runs.recoverCompletion((await runs.getForActor(run.id, a.userId, session))!)).state).toBe('cancelled');
    expect(JSON.stringify((await schema.rows('SELECT result_json FROM agent_runs WHERE id=?', [run.id]))[0])).toContain('STAGED_PRIVATE');
    expect(await schema.rows("SELECT id FROM chat_messages WHERE session_id=? AND role='assistant'", [session])).toHaveLength(0);
    expect(modelCalls).toBe(count);
    observed.push({ id: 'completion-recovery-original-authority', status: 'passed' });
  });

  it('integrated frontend uses real HTTP/WS denial, clears late content and reconnects without execution replay', async () => {
    await withFrontendDom(async dom => {
      const { apiClient } = await import(new URL('../../../../frontend/src/api/index.ts', import.meta.url).href);
      const { DirectGatewayClient, handleDirectAdapterEvent, clearExpiredChatState } = await import(new URL('../../../../frontend/src/app/ui/direct-gateway.ts', import.meta.url).href);
      const { loadChatHistory } = await import(new URL('../../../../frontend/src/app/ui/controllers/chat.ts', import.meta.url).href);
      const state: any = {
        client: null, connected: false, sessionKey: session, chatMessages: [], chatMessage: '', chatAttachments: [], chatLoading: false, chatSending: false,
        chatThinkingLevel: null, chatRunId: null, chatStream: null, chatStreamStartedAt: null,
        chatMessageProjection: null, chatQueue: [], lastError: null,
        settings: {}, applySettings() {}, refreshSessionsAfterChat: new Set(),
      };
      const changes: string[] = [], sent = vi.spyOn(WebSocket.prototype, 'send');
      const wsUrl = `ws://127.0.0.1:${(adapter as any).wsServer.address().port}`;
      const gateway = new DirectGatewayClient({
        url: wsUrl, chatAcceptTimeoutMs: 500,
        onEvent: (ev: any) => handleDirectAdapterEvent(state, ev),
        onStateChange: (c: string) => { changes.push(c); state.connected = c === 'connected'; if (c === 'auth_failed') clearExpiredChatState(state); },
      });
      const frames = () => sent.mock.calls.map(([raw]) => { try { return JSON.parse(String(raw)); } catch { return {}; } }).filter(f => f.type === 'chat.send').length;
      state.client = gateway; apiClient.setToken(await authJwt()); (dom.window as any).__apiClient = apiClient;
      try {
        gateway.connect(); await vi.waitFor(() => expect(state.connected).toBe(true));
        await loadChatHistory(state); expect(JSON.stringify(state.chatMessages)).toContain('PRIVATE_OWNER_HISTORY');
        state.chatStream = 'stale private stream'; state.chatMessageProjection = { runId: 'stale', parts: [] };
        await revoke();
        await expect(gateway.sendChat(session, 'must be refused before model')).rejects.toThrow();
        await vi.waitFor(() => expect(state.chatMessages).toEqual([]));
        expect(state.chatStream).toBeNull(); expect(state.chatMessageProjection).toBeNull();
        wsPeer(68401).send(JSON.stringify({
          type: 'stream.snapshot', sessionKey: session,
          stream: { version: 1, streamEpoch: 'late', runId: 'retired', turnId: 'turn', subscriptionId: (gateway as any).streamSubscriptions.get(session) ?? 'sub-retired', fromSeq: 1, toSeq: 1 },
          snapshot: { version: 1, runId: 'retired', attempt: 1, sequence: 1, phase: 'saving', terminal: 'completed', runState: 'completed', durable: { kind: 'mysql', reference: 'late' }, parts: [{ messageId: 'm-late', part: { id: 'p-late', type: 'text', text: 'FAULT_INJECTED_LATE_PRIVATE', source: 'fact', status: 'completed', durable: { kind: 'mysql', reference: 'late' } } }] },
        }));
        await new Promise(r => setTimeout(r, 30)); expect(JSON.stringify(state.chatMessages)).not.toContain('FAULT_INJECTED_LATE_PRIVATE');
        await grant(); await loadChatHistory(state); expect(JSON.stringify(state.chatMessages)).toContain('PRIVATE_OWNER_HISTORY');
        const originalMessages = state.chatMessages;
        const outage = vi.spyOn(actors, 'authenticateAccessToken').mockRejectedValueOnce(new PlatformUnavailableError());
        await loadChatHistory(state); expect(state.chatMessages).toBe(originalMessages); outage.mockRestore();
        const sendEvent = (adapter as any).sendSocketEvent.bind(adapter);
        const lostReceipt = vi.spyOn(adapter as any, 'sendSocketEvent').mockImplementation((ws: any, ev: any) => ev.type === 'run.started' ? true : sendEvent(ws, ev));
        const startFrames = frames(), startCalls = modelCalls; hold = true;
        const ack = gateway.sendChat(session, 'unknown receipt, never replay').then(() => null, (err: Error) => err);
        await vi.waitFor(() => expect(modelCalls).toBe(startCalls + 1));
        const failOnce = vi.spyOn(actors, 'revalidateActor').mockRejectedValueOnce(new PlatformUnavailableError());
        gateway.watchSession(session);
        await vi.waitFor(() => expect(changes).toContain('service_unavailable'));
        failOnce.mockRestore();
        await vi.waitFor(() => expect(changes.filter(c => c === 'connected').length).toBeGreaterThan(1), { timeout: 2500 });
        expect([frames(), modelCalls]).toEqual([startFrames + 1, startCalls + 1]);
        expect(await ack).toBeInstanceOf(Error);
        lostReceipt.mockRestore(); hold = false; for (const r of releases.splice(0)) r();
        gateway.disconnect();
        const a = await authJwt(68401, 1), b = await authJwt(68401, 60); apiClient.setToken(a);
        const secondChanges: string[] = [];
        const renewed = new DirectGatewayClient({ url: wsUrl, onEvent: () => {}, onStateChange: (c: string) => secondChanges.push(c) });
        try {
          renewed.connect(); await vi.waitFor(() => expect(secondChanges).toContain('connected'));
          apiClient.setToken(b);
          await vi.waitFor(() => expect(secondChanges).toContain('credentials_changed'), { timeout: 1800 });
          await vi.waitFor(() => expect(secondChanges.filter(c => c === 'connected').length).toBe(2), { timeout: 2500 });
          expect(apiClient.getToken()).toBe(b); expect(secondChanges).not.toContain('auth_failed');
        } finally { renewed.disconnect(); }
        observed.push({ id: 'integrated-frontend-real-authority', status: 'passed' });
      } finally { gateway.disconnect(); sent.mockRestore(); hold = false; for (const r of releases.splice(0)) r(); }
    }, true);
  }, 12000);

  it('MF2-A-B: expiration of A leaves independent fresh B usable', () => caseDone('MF2-A-B', async () => {
    const a = scope(await actor(68401, 1)), b = scope(await actor());
    await vi.waitFor(() => expect(a.controller.signal.aborted).toBe(true), { timeout: 1800 });
    await expect(b.check()).resolves.toBeUndefined();
    await expect(withChatExecution(b, () => guardedChatProvider(provider).chat([], []))).resolves.toMatchObject({ content: 'CONTROLLED_MODEL_PRIVATE' });
  }));

  it('MF2-version: v+1 works while old version is rejected', () => caseDone('MF2-version', async () => {
    const old = scope(await actor()); await pool.query('UPDATE users SET session_version=2 WHERE id=68401');
    const fresh = scope(await actor()); await expect(old.check()).rejects.toThrow(); await expect(fresh.check()).resolves.toBeUndefined();
  }));

  it('MF2-http-send: HTTP send crossing exp returns 401 without body', () => caseDone('MF2-http-send', async () => {
    hold = true; const pending = call('/api/chat/send', 'POST', { sessionKey: session, message: 'held' }, await authJwt(68401, 1));
    await vi.waitFor(() => expect(releases.length).toBe(1));
    await new Promise(r => setTimeout(r, 1100)); hold = false; releases.shift()!();
    const res = await pending; expect(res.status).toBe(401); expect(res.body).not.toContain('CONTROLLED_MODEL_PRIVATE');
  }));

  it('MF2-http-history: slow HTTP history checks exp before serialization', () => caseDone('MF2-http-history', async () => {
    const orig = chatDatabaseService.getMessages.bind(chatDatabaseService);
    const spy = vi.spyOn(chatDatabaseService, 'getMessages').mockImplementation(async (...args) => { const d = await orig(...args); await new Promise(r => setTimeout(r, 1100)); return d; });
    try { const res = await call(`/api/chat/history?sessionKey=${session}`, 'GET', undefined, await authJwt(68401, 1)); expect(res.status).toBe(401); expect(res.body).not.toContain('PRIVATE_OWNER_HISTORY'); }
    finally { spy.mockRestore(); }
  }));

  it('MF2-observer: observer expiry leaves owner scope active', () => caseDone('MF2-observer', async () => {
    const owner = scope(await actor()); await chatDatabaseService.grantSessionShare(await actor(), session, 68402, 'read');
    const watcher = await client(await authJwt(68402, 1)); watcher.socket.send(JSON.stringify({ type: 'chat.watch', sessionKey: session, subscriptionId: randomUUID() }));
    await vi.waitFor(() => expect(watcher.socket.readyState).toBe(WebSocket.CLOSED), { timeout: 1800 });
    await expect(owner.check()).resolves.toBeUndefined();
  }));

  it('MF2-reconnect: fresh observer never rebinds durable execution', () => caseDone('MF2-reconnect', async () => {
    const a = await actor(68401, 1), run = (await runs.claim(a.userId, session, randomUUID(), randomUUID(), a)).run;
    const before = run.chatAuthority, observer = await client(await authJwt());
    observer.socket.send(JSON.stringify({ type: 'chat.watch', sessionKey: session, subscriptionId: randomUUID() }));
    await vi.waitFor(() => expect((adapter as any).sessionSubscribers.get(session)?.size).toBe(1));
    expect((await runs.getForActor(run.id, a.userId, session))?.chatAuthority).toEqual(before);
    expect(before?.expiresAt).toBe(chatCredential(a)?.expiresAt);
    await new Promise(r => setTimeout(r, Math.max(0, before!.expiresAt - Date.now() + 10)));
    expect((await runs.recoverCompletion((await runs.getForActor(run.id, a.userId, session))!)).state).toBe('cancelled');
    expect(observer.socket.readyState).toBe(WebSocket.OPEN);
  }));

  it('MF3-cron: chat loss preserves business delegation; business loss/disable rejects', () => caseDone('MF3-cron', async () => {
    const job = { id: 68401, principal_type: 'user', identity_status: 'bound', owner_user_id: 68401, task_type: 'agent', target_instance_id: null, resource_scope: { version: 1, instanceIds: [], serverIds: [], networkDeviceIds: [], targetInstanceId: null } } as any;
    await revoke(); await expect(new CronAuthorityService().authorize(job)).resolves.toHaveProperty('actor');
    await revoke(68401, 'cron:manage'); await expect(new CronAuthorityService().authorize(job)).rejects.toThrow('CRON_OWNER_PERMISSION_REVOKED');
    await pool.query("UPDATE users SET status='inactive' WHERE id=68401"); await expect(new CronAuthorityService().authorize(job)).rejects.toThrow('CRON_OWNER_UNAVAILABLE');
  }));

  it('MF3-service: investigation remains under its separate authorization', () => caseDone('MF3-service', async () => {
    await pool.query("INSERT INTO users(id,username,password_hash) VALUES(68403,'slide-investigation-fixture','!slide-investigation-no-login!')");
    await pool.query("INSERT INTO roles(id,name) VALUES(68403,'max684-service')");
    await pool.query('INSERT INTO user_roles(user_id,role_id) VALUES(68403,68403)');
    await grant(68403);
    const conn = { execute: (sql: string, values?: unknown[]) => pool.execute(sql, values as any) };
    const service = { ...(await actors.loadInvestigationActorFrom(conn, 68403, 'service', 1)), resourceBoundary: { instanceIds: [], serverIds: [], networkDeviceIds: [] } };
    const inv = { id: randomUUID(), sessionId: session, owner: { kind: 'service', id: 68403 }, profileId: 'ops', profileVersion: 1, resources: [], scopeVersion: 'a'.repeat(64) } as any;
    const authority = new InvestigationAuthorization(actors);
    await revoke(); await pool.query("UPDATE users SET status='inactive' WHERE id=68401");
    await expect(authority.authorize(conn, service, inv, 'read')).resolves.toBeDefined();
    await revoke(68403);
    await expect(authority.authorize(conn, service, inv, 'read')).rejects.toThrow();
  }));

  it('recipient share withdrawal removes only that observation, preserving another authorized session', async () => {
    const a = await actor(), b = await actor(68402), second = (await chatDatabaseService.createSession(a)).session_id;
    await chatDatabaseService.grantSessionShare(a, session, b.userId, 'read');
    await chatDatabaseService.grantSessionShare(a, second, b.userId, 'read');
    const watcher = await client(await authJwt(68402));
    for (const key of [session, second]) watcher.socket.send(JSON.stringify({ type: 'chat.watch', sessionKey: key, subscriptionId: randomUUID() }));
    await vi.waitFor(() => expect((adapter as any).sessionSubscribers.get(second)?.size).toBe(1));
    await pool.query('DELETE FROM chat_session_shares WHERE session_id=? AND recipient_user_id=?', [session, b.userId]);
    const peer = wsPeer(b.userId);
    (adapter as any).sendSocketEvent(peer, { type: 'complete', sessionKey: session, finalContent: 'WITHDRAWN_PRIVATE' });
    (adapter as any).sendSocketEvent(peer, { type: 'complete', sessionKey: second, finalContent: 'STILL_AUTHORIZED' });
    await vi.waitFor(() => expect(watcher.events.some(e => e.finalContent === 'STILL_AUTHORIZED')).toBe(true));
    expect(watcher.events.some(e => e.finalContent === 'WITHDRAWN_PRIVATE')).toBe(false);
    expect((adapter as any).sessionSubscribers.get(second)?.has(peer)).toBe(true);
    observed.push({ id: 'share-withdrawal-observation-isolation', status: 'passed' });
  });

  it('D3-owner: suspension retains share and restoration restores new reads', () => caseDone('D3-owner', async () => {
    await chatDatabaseService.grantSessionShare(await actor(), session, 68402, 'read');
    const jwt = await authJwt(68402);
    for (const change of ['chat', 'disabled']) {
      if (change === 'chat') await revoke(); else await pool.query("UPDATE users SET status='inactive' WHERE id=68401");
      const d = await call(`/api/chat/history?sessionKey=${session}`, 'GET', undefined, jwt);
      expect(d.status).toBe(404); expect(d.body).not.toContain('PRIVATE_OWNER_HISTORY');
      expect((await call('/api/sessions', 'GET', undefined, jwt)).body).not.toContain(session);
      await grant(); await pool.query("UPDATE users SET status='active' WHERE id=68401");
      expect((await call(`/api/chat/history?sessionKey=${session}`, 'GET', undefined, jwt)).status).toBe(200);
    }
    expect(await schema.rows('SELECT id FROM chat_session_shares WHERE session_id=?', [session])).toHaveLength(1);
  }));

  it('D3-token: owner credential expiry/version does not revoke sharing', () => caseDone('D3-token', async () => {
    await chatDatabaseService.grantSessionShare(await actor(), session, 68402, 'read');
    await pool.query('UPDATE users SET session_version=2 WHERE id=68401');
    expect((await call(`/api/chat/history?sessionKey=${session}`, 'GET', undefined, await authJwt(68402))).status).toBe(200);
    const legacy = (await runs.claim(68401, session, randomUUID(), randomUUID())).run;
    expect((await runs.complete(legacy, { type: 'complete', finalContent: 'UNBOUND_STAGED_PRIVATE', stopReason: 'completed' })).state).toBe('cancelled');
  }));

  it('#1188 getSessions batches large-metadata sessions across pages with deterministic id DESC order and constant SQL count', () => caseDone('1188-batched-get-sessions', async () => {
    const b = await actor(68402), tiedAt = '2099-01-01 00:00:00', bigPayload = 'x'.repeat(20_000), expectedVisible: string[] = [];
    for (let i = 0; i < 5; i++) {
      const sid = randomUUID();
      await pool.query('INSERT INTO chat_sessions (session_id, user_id, title, message_count, last_message_at, created_at, metadata) VALUES (?, 68402, ?, 0, ?, ?, ?)', [sid, `own-${i}`, tiedAt, tiedAt, JSON.stringify({ pad: bigPayload, idx: i })]);
      expectedVisible.unshift(sid);
    }
    for (let i = 0; i < 45; i++) {
      const sid = randomUUID();
      await pool.query('INSERT INTO chat_sessions (session_id, user_id, title, message_count, last_message_at, created_at, metadata) VALUES (?, 68401, ?, 0, ?, ?, ?)', [sid, `shared-${i}`, tiedAt, tiedAt, JSON.stringify({ pad: bigPayload, idx: i })]);
      await pool.query("INSERT INTO chat_session_shares (session_id, granted_by, recipient_user_id, permission) VALUES (?, 68401, 68402, 'read')", [sid]);
    }
    await pool.query("UPDATE users SET status='inactive' WHERE id=68401");
    const querySpy = vi.spyOn(pool, 'query');
    try {
      const listed = await chatDatabaseService.getSessions(b, 4);
      expect(listed).toHaveLength(4);
      expect(listed.map(r => r.session_id)).toEqual(expectedVisible.slice(0, 4));
      expect(querySpy.mock.calls.length).toBeLessThanOrEqual(12);
    } finally { querySpy.mockRestore(); await pool.query("UPDATE users SET status='active' WHERE id=68401"); }
  }));
});
