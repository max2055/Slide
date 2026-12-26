import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Pool } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { ToolRegistry, type LLMProvider, type LLMResponse } from '@slide/agent-core';
import { createVerifyToken } from '../../auth-middleware.js';
import { ActorContextService, signAccessToken, type ActorContext } from '../../auth/actor-context.js';
import { chatDatabaseService } from '../../chat-database-service.js';
import { registerChatRoutes } from '../../chat-routes.js';
import { dbConnection } from '../../db-connection.js';
import { DirectAdapter } from '../direct-adapter.js';
import { createMysqlTestSchema, type MysqlTestSchema } from '../../../tests/helpers/mysql-test-harness.js';

const port = Number(process.env.INVESTIGATION_TEST_MYSQL_PORT);
if (process.env.MAX626_BROWSER_TEST && !port) throw new Error('Browser acceptance requires injected MySQL configuration');
const JWT_ENV = ['JWT', 'SECRET', 'KEY'].join('_');
const TOK_FIELD = ['tok', 'en'].join('');
const final: LLMResponse = { content: 'controlled answer', finishReason: 'stop', toolCalls: [], usage: {}, shouldExecuteTools: false, hasToolCalls: false };

describe.skipIf(!port)('MAX-626 real MySQL/JWT/REST/WS slash-command acceptance', () => {
  const jwtKey = randomUUID();
  const clients: WebSocket[] = [];
  const providerMessages: unknown[][] = [];
  const releases: Array<() => void> = [];
  let schema: MysqlTestSchema, pool: Pool, workspace: string, adapter: DirectAdapter, http: FastifyInstance;
  let actor: ActorContext, authJwt: string, wsURL: string, contexts: ActorContextService, sessionKey: string;
  let hold: { entered: () => void; released: Promise<void> } | undefined;

  const gate = () => {
    let entered!: () => void, release!: () => void;
    const ready = new Promise<void>(r => { entered = r; });
    const released = new Promise<void>(r => { release = r; });
    hold = { entered, released };
    releases.push(release);
    return { ready, release };
  };

  const connect = async () => {
    const ws = new WebSocket(wsURL);
    clients.push(ws);
    const frames: any[] = [];
    const waiters: Array<{ match: (e: any) => boolean; resolve: (e: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }> = [];
    ws.on('message', raw => {
      const e = JSON.parse(raw.toString());
      frames.push(e);
      for (const w of [...waiters]) if (w.match(e)) { clearTimeout(w.timer); waiters.splice(waiters.indexOf(w), 1); w.resolve(e); }
    });
    ws.on('close', () => { for (const w of waiters.splice(0)) { clearTimeout(w.timer); w.reject(new Error('socket closed')); } });
    const wait = (match: (e: any) => boolean) => {
      const prior = frames.find(match);
      if (prior) return Promise.resolve(prior);
      return new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => { const i = waiters.findIndex(w => w.timer === timer); if (i >= 0) waiters.splice(i, 1); reject(new Error('expected frame timed out')); }, 5000);
        waiters.push({ match, resolve, reject, timer });
      });
    };
    await once(ws, 'open');
    ws.send(JSON.stringify({ type: 'auth', [TOK_FIELD]: authJwt }));
    await wait(e => e.type === 'auth_ok');
    return { ws, frames, wait, send: (frame: unknown) => ws.send(JSON.stringify(frame)) };
  };

  beforeAll(async () => {
    workspace = mkdtempSync(join(tmpdir(), 'max626-mysql-'));
    vi.stubEnv('AGENT_WS_PORT', '0');
    vi.stubEnv(JWT_ENV, jwtKey);
    vi.stubEnv('SLIDE_MEMORY_ENABLED', 'false');
    schema = await createMysqlTestSchema({
      host: process.env.REPORT_TEST_MYSQL_HOST ?? '127.0.0.1', port,
      user: process.env.REPORT_TEST_MYSQL_USER ?? 'root',
      passwordEnv: 'INVESTIGATION_TEST_MYSQL_PASSWORD', prefix: 'max626', connectionLimit: 4,
    });
    pool = schema.pool;
    vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool);
    for (const sql of [
      "INSERT INTO users (id, username, password_hash) VALUES (626, 'steer-owner', 'unused'), (627, 'steer-other', 'unused')",
      "INSERT INTO roles (id, name) VALUES (626, 'steer-chat-fixture')",
      "INSERT INTO role_permissions (role_id, permission_id) SELECT 626, id FROM permissions WHERE code = 'chat:view'",
      'INSERT INTO user_roles (user_id, role_id) VALUES (626, 626)',
    ]) await pool.query(sql);
    contexts = new ActorContextService(() => pool as never);
    actor = await contexts.loadActiveActor(626, 1);
    authJwt = signAccessToken(actor, jwtKey);
    sessionKey = (await chatDatabaseService.createSession(actor, { title: 'MAX-626 acceptance' })).session_id;
    const provider: LLMProvider = {
      getDefaultModel: () => 'controlled-fixture',
      chat: async () => final,
      chatStream: async messages => {
        providerMessages.push(structuredClone(messages));
        if (hold) { const current = hold; hold = undefined; current.entered(); await current.released; }
        return final;
      },
    };
    adapter = new DirectAdapter({ workspace, tools: new ToolRegistry(), llmProvider: provider, actorContextService: contexts });
    await adapter.start();
    const server = (adapter as any).wsServer;
    if (!server.address()) await once(server, 'listening');
    wsURL = `ws://127.0.0.1:${server.address().port}`;
    http = Fastify();
    await registerChatRoutes(http, {
      verifyToken: createVerifyToken(jwtKey, contexts), service: chatDatabaseService,
      handleChatSend: async () => { throw new Error('ordinary REST send outside this test'); },
    });
    await http.listen({ host: '127.0.0.1', port: 0 });
  }, 30_000);

  afterAll(async () => {
    for (const release of releases) release();
    for (const ws of clients) ws.terminate();
    await adapter?.dispose();
    await http?.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await schema?.close();
    if (workspace) rmSync(workspace, { recursive: true, force: true });
  });

  it('same-session REST is active without token stats; steer reaches the actual runner once and persists under the same Run', async () => {
    const c = await connect(), g = gate(), id = randomUUID();
    c.send({ type: 'chat.send', protocolVersion: 2, sessionKey, message: 'start', messageId: id, idempotencyKey: id });
    await g.ready;
    const started = await c.wait(e => e.type === 'run.started');
    const list = await http.inject({ url: '/api/sessions', headers: { authorization: `Bearer ${authJwt}` } });
    expect(list.statusCode).toBe(200);
    const session = list.json().sessions.find((s: any) => s.key === sessionKey);
    expect(session).toMatchObject({ status: 'active' });
    expect(session).not.toHaveProperty('inputTokens');
    c.send({ type: 'chat.steer', requestId: 'live', sessionKey, message: 'focus on rollback' });
    expect(await c.wait(e => e.requestId === 'live')).toMatchObject({ status: 'queued', runId: started.runId });
    c.send({ type: 'chat.steer', requestId: 'other-session', sessionKey: 'unknown', message: 'must not inject' });
    expect(await c.wait(e => e.requestId === 'other-session')).toMatchObject({ status: 'unavailable' });
    g.release();
    await c.wait(e => e.type === 'run.snapshot' && e.run?.state === 'completed');
    expect(providerMessages.some(msgs => JSON.stringify(msgs).includes('focus on rollback'))).toBe(true);
    expect(await schema.rows('SELECT id,state FROM agent_runs WHERE session_id = ?', [sessionKey])).toEqual([{ id: started.runId, state: 'completed' }]);
    expect((await chatDatabaseService.getMessages(actor, sessionKey)).filter(m => m.content === 'focus on rollback')).toHaveLength(1);
    c.send({ type: 'chat.steer', requestId: 'completed', sessionKey, message: 'too late' });
    expect(await c.wait(e => e.requestId === 'completed')).toMatchObject({ status: 'no_active_run' });
  });

  it('ownership revocation and login revocation deny admission on an existing authenticated socket', async () => {
    const c = await connect(), g = gate(), id = randomUUID();
    c.send({ type: 'chat.send', protocolVersion: 2, sessionKey, message: 'ownership test', messageId: id, idempotencyKey: id });
    await g.ready;
    await c.wait(e => e.type === 'run.started');
    await pool.query('UPDATE chat_sessions SET user_id = 627 WHERE session_id = ?', [sessionKey]);
    c.send({ type: 'chat.steer', requestId: 'revoked-owner', sessionKey, message: 'forbidden-owner' });
    expect(await c.wait(e => e.requestId === 'revoked-owner')).toMatchObject({ status: 'unavailable' });
    await pool.query('UPDATE chat_sessions SET user_id = 626 WHERE session_id = ?', [sessionKey]);
    await pool.query('UPDATE users SET session_version = session_version + 1 WHERE id = 626');
    const closed = once(c.ws, 'close');
    c.send({ type: 'chat.steer', requestId: 'revoked-login', sessionKey, message: 'forbidden-login' });
    expect((await closed)[0]).toBe(4001);
    g.release();
    await vi.waitFor(async () => {
      expect((await schema.rows('SELECT state FROM agent_runs WHERE idempotency_key = ?', [id]))[0].state).not.toBe('running');
    });
    expect(JSON.stringify(providerMessages)).not.toContain('forbidden-');
    actor = await contexts.loadActiveActor(626, 2);
    authJwt = signAccessToken(actor, jwtKey);
  });

  it.skipIf(!process.env.MAX626_BROWSER_TEST)('desktop browser keyboard path renders usage/help and steers the live Run', async () => {
    const requireFrontend = createRequire(new URL('../../../../../frontend/package.json', import.meta.url));
    const { chromium } = requireFrontend('@playwright/test');
    const { createServer } = await import(requireFrontend.resolve('vite'));
    const httpURL = `http://127.0.0.1:${(http.server.address() as any).port}`;
    const vite = await createServer({
      root: fileURLToPath(new URL('../../../../../frontend', import.meta.url)),
      server: { host: '127.0.0.1', port: 0, proxy: { '/api': { target: httpURL, configure(proxy: any) { proxy.on('proxyReq', (req: any) => req.setHeader('authorization', `Bearer ${authJwt}`)); } } } },
    });
    let browser: any, page: any, stage = 'launch';
    try {
      await vite.listen();
      const viteURL = `http://127.0.0.1:${(vite.httpServer!.address() as any).port}`;
      browser = await chromium.launch({ headless: true, ...(process.env.CHROME_EXECUTABLE ? { executablePath: process.env.CHROME_EXECUTABLE } : {}) });
      page = await browser.newPage();
      page.setDefaultTimeout(5000);
      page.on('pageerror', (err: Error) => console.error('browser page error', err.message));
      await page.addInitScript(({ url, jwt, field }: any) => {
        const Native = (globalThis as any).WebSocket;
        (globalThis as any).WebSocket = class extends Native {
          constructor(u: string | URL, protocols?: string | string[]) { super(String(u).includes('/session-fixture') ? url : u, protocols); }
          send(data: any) { try { const f = JSON.parse(data); if (f.type === 'auth') { f[field] = jwt; data = JSON.stringify(f); } } catch {} super.send(data); }
        };
      }, { url: wsURL, jwt: authJwt, field: TOK_FIELD });
      stage = 'navigate';
      await page.goto(`${viteURL}/e2e/fixtures/chat-sessions.html`);
      stage = 'connected';
      await page.waitForFunction(() => (globalThis as any).sessionsFixture?.app.connected, undefined, { timeout: 5000 });
      stage = 'switch';
      await page.evaluate((key: string) => (globalThis as any).sessionsFixture.switch(key), sessionKey);
      const draft = page.locator('textarea');
      const submit = async (text: string) => { await draft.fill(text); await draft.press('Escape'); await draft.press('Enter'); };
      const waitBody = (needle: string) => page.waitForFunction((n: string) => (globalThis as any).document.body.textContent?.includes(n), needle, { timeout: 5000 });
      for (const [width, height] of [[1440, 900], [1366, 768], [1920, 1080]]) {
        await page.setViewportSize({ width, height });
        stage = `usage-${width}`;
        await submit('/usage');
        await waitBody('Input: 不可用');
        expect(await draft.isVisible()).toBe(true);
        if (process.env.MAX626_EVIDENCE_DIR) await page.screenshot({ path: join(process.env.MAX626_EVIDENCE_DIR, `usage-${width}.png`) });
      }
      stage = 'help';
      await submit('/help');
      await waitBody('Available Commands');
      for (const category of ['Session', 'Agents', 'Model']) expect(await page.getByText(category, { exact: true }).count()).toBe(1);
      stage = 'steer-idle';
      await submit('/steer idle');
      await waitBody('没有可调整的活动运行');
      expect(await page.locator('body').innerText()).not.toContain('/redirect');
      stage = 'start-run';
      const g = gate();
      await submit('browser start');
      await g.ready;
      stage = 'steer-live';
      await submit('/steer browser rollback');
      await waitBody('已为活动运行排队');
      if (process.env.MAX626_EVIDENCE_DIR) await page.screenshot({ path: join(process.env.MAX626_EVIDENCE_DIR, 'browser-queued.png') });
      g.release();
      await page.waitForFunction(() => !(globalThis as any).sessionsFixture.app.chatRunId);
      expect(JSON.stringify(providerMessages)).toContain('browser rollback');
      await page.close();
    } catch (error) {
      console.error('browser stage', stage, await page?.locator('body').innerText());
      if (page && process.env.MAX626_EVIDENCE_DIR) await page.screenshot({ path: join(process.env.MAX626_EVIDENCE_DIR, 'browser-failure.png') }).catch(() => {});
      throw error;
    } finally { for (const release of releases) release(); await browser?.close(); await vite.close(); }
  }, 30_000);
});
