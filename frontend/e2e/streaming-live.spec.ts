import { test, expect, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir, cpus, platform, release, totalmem, loadavg } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { ToolRegistry, type LLMProvider } from '../../packages/agent-core/src/index';
import { DirectAdapter } from '../../apps/db-ops-api/src/adapter/direct-adapter';
import { chatDatabaseService } from '../../apps/db-ops-api/src/chat-database-service';
import { dbConnection } from '../../apps/db-ops-api/src/db-connection';
import { canonicalStore } from '../../apps/db-ops-api/src/adapter/canonical-store';
import { registerChatRoutes } from '../../apps/db-ops-api/src/chat-routes';
import { createVerifyToken } from '../../apps/db-ops-api/src/auth-middleware';
import { streamingIdentity } from '../../apps/db-ops-api/tests/streaming-auth-fixture';

test.use({ trace: 'off' });

async function closeStreamingPage(page: Page) {
  if (page.isClosed()) return;
  try {
    await page.evaluate(() => (window as any).live?.gateway.disconnect());
    await page.goto('about:blank');
    await page.unrouteAll({ behavior: 'wait' });
  } finally { await page.close(); }
}

const combinedFailure = (primary: unknown, cleanup: unknown[]) => cleanup.length
  ? new AggregateError([primary, ...cleanup].filter(e => e !== undefined), 'Live stream test or cleanup failed', { cause: primary ?? cleanup[0] }) : primary;

test('MAX-129 real MySQL → Adapter → WS → Gateway → reducer → UI, refresh and unique completion', async ({ page, browser }) => {
  const require = createRequire(new URL('../../apps/db-ops-api/package.json', import.meta.url));
  const mysql = require('mysql2/promise'), WebSocket = require('ws');
  const schema = `slide_stream_${randomUUID().replaceAll('-', '')}`;
  const connection = await mysql.createConnection({ host: process.env.DB_HOST ?? '127.0.0.1', port: Number(process.env.DB_PORT ?? 3306), user: process.env.DB_USER ?? 'root', password: process.env.DB_PASSWORD });
  const workspace = await mkdtemp(join(tmpdir(), 'slide-stream-live-'));
  let adapter: DirectAdapter | undefined, legacy: any, rest: any, releaseTool: (() => void) | undefined;
  const raw: Record<string, object[]> = { legacy: [], parts: [] }, serverTimings: object[] = [];
  const stages: Array<{ stage: string; start: number; end?: number }> = [], cleanup: Array<{ stage: string; at: number }> = [];
  const environment = { load: loadavg(), cores: cpus().length, platform: platform(), release: release() };
  let startupStart: number | undefined, startupEnd: number | undefined, startupCpu: NodeJS.CpuUsage | undefined;
  let startupLoop: ReturnType<typeof performance.eventLoopUtilization> | undefined, startupUsage: object | undefined;
  let failure: unknown, cleanupFailure: unknown, startupArmed = false, requests = 0, executions = 0;
  const originals: Array<() => void> = [], secrets: string[] = [];
  const redact = (value: string) => secrets.reduce((t, s) => t.replaceAll(s, '[fixture-credential-redacted]'), value);
  const observeCalls = (target: any, methods: string[]) => {
    for (const method of methods) {
      const original = target[method]; originals.push(() => { target[method] = original; });
      target[method] = async function (...args: any[]) {
        const span = startupArmed && startupEnd === undefined ? { stage: method, start: performance.now(), end: undefined as number | undefined } : undefined;
        if (span) stages.push(span);
        try { return await original.apply(this, args); } finally { if (span) span.end = performance.now(); }
      };
    }
  };
  observeCalls(chatDatabaseService as any, ['addMessage', 'updateSessionStats', 'getMessages', 'authorizeSession', 'getSessionMetadata']);
  try {
    await connection.query(`CREATE DATABASE \`${schema}\``);
    Object.assign(process.env, { DB_NAME: schema, AGENT_WS_PORT: '0', AGENT_WS_HOST: '127.0.0.1', JWT_SECRET_KEY: randomUUID() + randomUUID(), ENCRYPTION_KEY: randomUUID(), AGENT_RUN_TIMEOUT_MS: '120000' });
    const init = spawnSync('pnpm', ['--filter', 'slide-api', 'exec', 'tsx', 'init-db.ts'], { cwd: new URL('../..', import.meta.url), env: process.env, encoding: 'utf8', timeout: 120_000 });
    expect(init.status, init.stderr).toBe(0); expect(await dbConnection.initialize()).toBe(true);
    const pool = dbConnection.getPool()!, username = `stream-${randomUUID()}`, password = randomUUID().replaceAll('-', '');
    secrets.push(password);
    const [created] = await pool.execute("INSERT INTO users (username,password_hash,status) VALUES (?, ?, 'active')", [username, await require('bcrypt').hash(password, 10)]) as any;
    const [role] = await pool.execute('INSERT INTO roles(name) VALUES(?)', [username]) as any;
    await pool.execute('INSERT INTO user_roles(user_id,role_id) VALUES(?,?)', [created.insertId, role.insertId]);
    await pool.execute("INSERT INTO role_permissions(role_id,permission_id) SELECT ?,id FROM permissions WHERE code='chat:view'", [role.insertId]);
    const identity = streamingIdentity();
    rest = require('fastify')(); identity.registerLogin(rest);
    await registerChatRoutes(rest, { service: chatDatabaseService, verifyToken: createVerifyToken(identity.secret, identity.actors), handleChatSend: async () => { throw new Error('fixture uses WS admission'); } });
    await rest.listen({ port: 0, host: '127.0.0.1' }); const restPort = rest.server.address().port;
    await page.route(url => url.pathname.startsWith('/api/'), async route => {
      const orig = new URL(route.request().url());
      await route.fulfill({ response: await route.fetch({ url: `http://127.0.0.1:${restPort}${orig.pathname}${orig.search}` }) });
    });
    await page.goto('/e2e/fixtures/streaming-login.html');
    await page.locator('input[autocomplete="username"]').fill(username);
    await page.locator('input[autocomplete="current-password"]').fill(password);
    const login = page.waitForResponse(r => new URL(r.url()).pathname === '/api/auth/login');
    await page.locator('.login-gate__connect').click();
    const loggedIn = await login; expect(loggedIn.status()).toBe(200);
    const token = (await loggedIn.json()).token; secrets.push(token);
    await expect(page.locator('#fixture')).toHaveAttribute('data-authenticated', 'true');
    const { session } = await identity.createSession(token);
    await pool.query('CREATE TABLE fixture_tool_effects (tool_id INT PRIMARY KEY)');
    const tools = new ToolRegistry();
    tools.register({
      name: 'fixture_query', description: 'isolated SELECT fixture', parameters: { type: 'object', properties: { index: { type: 'integer' } }, required: ['index'] }, readOnly: true, concurrencySafe: true, exclusive: false,
      execute: async (args, ctx) => {
        executions++; const index = Number(args.index);
        await pool.execute('INSERT INTO fixture_tool_effects VALUES (?)', [index]);
        const [rows] = await pool.query('SELECT 1 AS result');
        await ctx?.progressCallback?.({ completed: 1, total: 1 });
        if (index === 99) await new Promise<void>(r => { releaseTool = r; });
        return { success: true, rows };
      },
    });
    const chunks = Array.from({ length: 1000 }, (_, i) => `Result ${String(i).padStart(4, '0')}: SELECT ${i}; verified database row.\n`.padEnd(100, ' '));
    const body = chunks.join(''); expect(Buffer.byteLength(body)).toBe(100_000);
    const final = { content: '检查完成。', finishReason: 'stop', toolCalls: [], usage: { prompt_tokens: 1, completion_tokens: 1 }, shouldExecuteTools: false, hasToolCalls: false };
    const provider: LLMProvider = {
      getDefaultModel: () => 'controlled-live', getModelCapabilities: () => ({ version: 'fixture/v1', model: 'controlled-live', contextWindowTokens: 200_000, maxOutputTokens: 64_000, source: 'configuration' }),
      chat: async () => final,
      chatStream: async (_m, _t, c) => {
        const batch = requests++;
        if (batch < 10) {
          if (batch === 0) {
            await c.onThinkingDelta?.('真实 fixture 思考');
            for (const chunk of chunks) { await c.onContentDelta(chunk); await new Promise<void>(r => setImmediate(r)); }
          }
          return { ...final, content: batch === 0 ? body : null, finishReason: 'tool_calls', hasToolCalls: true, shouldExecuteTools: true,
            toolCalls: Array.from({ length: 10 }, (_, i) => ({ id: `call-${batch * 10 + i}`, name: 'fixture_query', arguments: { index: batch * 10 + i } })) };
        }
        await c.onContentDelta(final.content); return final;
      },
    };
    adapter = new DirectAdapter({ workspace, concurrentTools: true, tools, toolsForActor: () => tools, llmProvider: provider, actorContextService: identity.actors });
    observeCalls(canonicalStore, ['getPage', 'saveCheckpoint']);
    observeCalls((adapter as any).contextBuilder, ['buildMessages']);
    observeCalls((adapter as any).sessionManager, ['save']);
    await adapter.start(); const server = (adapter as any).wsServer;
    if (!server.address()) await once(server, 'listening'); const port = server.address().port;
    server.on('connection', (socket: any) => {
      const send = socket.send.bind(socket);
      socket.send = (data: string, callback: (error?: Error) => void) => {
        const ev = JSON.parse(data), at = performance.now();
        if (ev.type === 'stream.delta' || ev.type === 'stream.snapshot') raw.parts.push(ev);
        const phase = ev.snapshot?.phase ?? ev.projection?.operations?.find((op: any) => op.type === 'run.status')?.phase;
        if (ev.type === 'run.started' && startupStart === undefined) { startupStart = at; startupCpu = process.cpuUsage(); startupLoop = performance.eventLoopUtilization(); }
        if (phase === 'waiting_model' && startupStart !== undefined && startupEnd === undefined) {
          startupEnd = at; startupUsage = { cpuMicros: process.cpuUsage(startupCpu), eventLoop: performance.eventLoopUtilization(startupLoop) };
        }
        send(data, (err?: Error) => { serverTimings.push({ type: ev.type, phase, at, sendCallbackMs: performance.now() - at }); callback?.(err); });
      };
    });
    legacy = new WebSocket(`ws://127.0.0.1:${port}`);
    legacy.on('message', (data: Buffer) => { const ev = JSON.parse(data.toString()); raw.legacy.push(ev); if (ev.type === 'auth_ok') legacy.send(JSON.stringify({ type: 'chat.watch', sessionKey: session.session_id })); });
    await once(legacy, 'open'); legacy.send(JSON.stringify({ type: 'auth', token }));
    await expect.poll(() => raw.legacy.some((e: any) => e.type === 'auth_ok')).toBe(true);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Tracing.start', { categories: 'devtools.timeline,v8.execute,blink.user_timing', transferMode: 'ReturnAsStream' });
    const mount = async () => {
      await page.goto('/e2e/fixtures/chat-history.html'); await page.waitForFunction(() => Boolean((window as any).historyFixture));
      await page.evaluate(async ({ port, sessionKey, token }) => {
        const { DirectGatewayClient, handleDirectAdapterEvent } = await import('/src/app/ui/direct-gateway.ts');
        const { getChatProjection } = await import('/src/app/ui/chat/message-projection.ts');
        const f = (window as any).historyFixture;
        f.props.messages = []; f.props.sessionKey = sessionKey; f.props.showToolCalls = true;
        const update = (t: any) => { Object.assign(f.props, { messageProjection: t.chatMessageProjection, runtimePhase: t.chatRuntimePhase, runId: t.chatRunId, messages: t.chatMessages, sending: t.chatSending, stream: t.chatStream }); f.update(); };
        const host: any = new Proxy({ sessionKey, connected: true, chatRunId: null, chatStream: '', chatThinkingText: '', chatToolMessages: [], chatStreamSegments: [],
          toolStreamById: new Map(), toolStreamOrder: [], chatMessages: [], chatQueue: [], chatSending: false, settings: {}, applySettings() {}, refreshSessionsAfterChat: new Set() },
        { set(t, k, v) { Reflect.set(t, k, v); update(t); return true; } });
        (window as any).__apiClient = { getToken: () => token };
        const samples: any[] = [], received: any[] = []; let latestProjection: any;
        const gateway = new DirectGatewayClient({
          url: `ws://127.0.0.1:${port}`, onStateChange: s => { if (s === 'connected') gateway.watchSession(sessionKey); },
          onEvent: event => {
            const at = performance.now(); received.push({ at, event }); handleDirectAdapterEvent(host, event);
            if (event.stream) latestProjection = getChatProjection(host, event.stream.runId);
            queueMicrotask(() => { const applied = performance.now(); requestAnimationFrame(() => requestAnimationFrame(() => {
              const end = performance.now(); samples.push({ type: event.type, at, applyMs: applied - at, paintMs: end - at });
              performance.measure('MAX129 receive-to-paint', { start: at, end });
            })); });
          },
        });
        host.client = gateway; gateway.connect();
        (window as any).live = { gateway, host, received, samples, get projection() { return latestProjection; } };
      }, { port, sessionKey: session.session_id, token });
      await page.waitForFunction(() => (window as any).live.gateway.isConnected());
    };
    await mount(); startupArmed = true;
    await page.evaluate(() => (window as any).live.gateway.request('chat.send', { sessionKey: (window as any).live.host.sessionKey, message: '检查 fixture 数据库状态' }));
    const boundary = await (await page.waitForFunction(() => {
      const received = (window as any).live.received as Array<{ at: number; event: any }>;
      const accepted = received.find(({ event }) => event.type === 'run.started');
      if (!accepted) return null;
      const waiting = received.find(({ at, event }) => at >= accepted.at && (event.snapshot?.phase === 'waiting_model' || event.projection?.operations.some((op: any) => op.type === 'run.status' && op.phase === 'waiting_model')));
      return waiting ? { browserAcceptedAt: accepted.at, browserWaitingAt: waiting.at } : null;
    }, undefined, { timeout: 15_000 })).jsonValue();
    if (!boundary) throw new Error('Missing startup boundary');
    const { browserAcceptedAt, browserWaitingAt } = boundary, acceptedToActualMs = browserWaitingAt - browserAcceptedAt;
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
    await writeFile(test.info().outputPath('MAX-129-startup-boundary.json'), JSON.stringify({
      acceptedToActualMs, browserAcceptedAt, browserWaitingAt, serverFrames: serverTimings.filter((s: any) => s.type === 'run.started' || s.phase === 'waiting_model'), sourceHead: head,
    }, null, 2));
    await expect.poll(() => executions, { timeout: 30_000 }).toBe(100);
    await expect.poll(() => Boolean(releaseTool)).toBe(true);
    await expect(page.locator('.chat-tool-msg-collapse')).toHaveCount(100, { timeout: 15000 });
    const before = await page.evaluate(() => ({ samples: (window as any).live.samples }));
    const uninterrupted = { parts: [...raw.parts], legacy: [...raw.legacy] };
    await page.screenshot({ path: test.info().outputPath('MAX-129-live-tools.png'), fullPage: true });
    await page.evaluate(() => (window as any).live.gateway.disconnect());
    await mount();
    await expect(page.locator('.chat-tool-msg-collapse')).toHaveCount(100, { timeout: 15000 });
    expect(executions).toBe(100); expect(requests).toBe(10);
    await expect.poll(async () => page.evaluate(() => (window as any).live.host.chatMessageProjection?.parts.filter((p: any) => p.part.type === 'text').map((p: any) => p.part.text).join(''))).toBe(body);
    releaseTool();
    await expect.poll(async () => page.evaluate(() => (window as any).live.projection?.terminal), { timeout: 15000 }).toBe('completed');
    const after = await page.evaluate(() => ({ samples: (window as any).live.samples, projection: (window as any).live.projection }));
    expect(after.projection.durable).toBeTruthy();
    const [messages] = await pool.query<any[]>('SELECT content FROM chat_messages WHERE session_id = ? AND role = ?', [session.session_id, 'assistant']);
    expect(messages).toHaveLength(1); expect(messages[0].content).toContain(final.content);
    expect((await pool.query<any[]>('SELECT COUNT(*) AS count FROM fixture_tool_effects'))[0][0].count).toBe(100);
    expect(executions).toBe(100); expect(requests).toBe(11);
    await page.evaluate(() => (window as any).live.gateway.disconnect());
    await mount(); await expect.poll(async () => page.evaluate(() => (window as any).live.projection?.terminal)).toBe('completed');
    await expect(page.locator('.chat-tool-msg-collapse')).toHaveCount(100, { timeout: 15000 });
    expect(executions).toBe(100); expect(requests).toBe(11);
    const metrics = (events: any[]) => {
      let bodyBytes = 0, jsonBytes = 0;
      const text = (v: any, key = '') => { if (typeof v === 'string' && ['delta', 'partText', 'finalContent', 'thinkingContent', 'text', 'content'].includes(key)) bodyBytes += Buffer.byteLength(JSON.stringify(v)); else if (v && typeof v === 'object') for (const [k, val] of Object.entries(v)) text(val, k); };
      for (const ev of events) { jsonBytes += Buffer.byteLength(JSON.stringify(ev)); text(ev); }
      return { bodyBytes, jsonBytes, wsBytesUpperBound: jsonBytes + events.length * 14, metadataAndFrameBytesUpperBound: jsonBytes + events.length * 14 - bodyBytes, frames: events.length };
    };
    const parts = metrics(uninterrupted.parts), old = metrics(uninterrupted.legacy), reduction = 1 - parts.bodyBytes / old.bodyBytes;
    expect(parts.bodyBytes).toBeGreaterThanOrEqual(100_000); expect(reduction).toBeGreaterThanOrEqual(.8);
    expect(acceptedToActualMs).toBeGreaterThanOrEqual(0); expect(acceptedToActualMs).toBeLessThanOrEqual(100);
    const samples = [...before.samples, ...after.samples].filter(s => s.type.startsWith('stream.'));
    const p95 = (vals: number[]) => [...vals].sort((a, b) => a - b)[Math.ceil(vals.length * .95) - 1];
    const paintP95 = p95(samples.map(s => s.paintMs)); expect(paintP95).toBeLessThanOrEqual(100);
    await writeFile(test.info().outputPath('MAX-129-live-metrics.json'), JSON.stringify({
      sourceHead: head, hardware: { cpu: cpus()[0].model, cores: cpus().length, memoryBytes: totalmem(), platform: platform(), release: release() }, browser: browser.version(),
      pid: process.pid, port, schema, cwd: process.cwd(), mode: 'real UI login/JWT/SQL identity, WS/MySQL/Gateway/reducer/renderChat; provider controlled; tools SELECT 1 plus isolated counter',
      fragments: 1000, generatedBytes: 100000, legacy: old, parts, reduction, refreshFrames: raw.parts.length - parts.frames,
      comparisonBoundary: 'same run prefix through 100th tool paused, before first refresh; all original connection subscriptions',
      includingRefresh: { parts: metrics(raw.parts), legacy: metrics(raw.legacy) }, acceptedToActualMs, paintP95, applyP95: p95(samples.map(s => s.applyMs)),
      timing: 'same browser performance.now; 2 rAF conservative paint bound; server callback clock separately',
      executions, requests, assistantMessages: messages.length, durable: after.projection.durable, capacity: (adapter as any).displayStreams.stats(), samples, serverTimings,
    }, null, 2));
    await writeFile(test.info().outputPath('MAX-129-wire.json'), redact(JSON.stringify(raw)));
    const complete = new Promise<any>(r => cdp.once('Tracing.tracingComplete', r)); await cdp.send('Tracing.end'); const { stream } = await complete;
    const trace: Buffer[] = []; for (;;) { const v = await cdp.send('IO.read', { handle: stream }); trace.push(Buffer.from(v.data, v.base64Encoded ? 'base64' : 'utf8')); if (v.eof) break; }
    await cdp.send('IO.close', { handle: stream }); await writeFile(test.info().outputPath('MAX-129-live-trace.json'), redact(Buffer.concat(trace).toString('utf8')));
    await page.evaluate(() => (window as any).live.gateway.disconnect());
  } catch (error) {
    failure = error; cleanup.push({ stage: 'assertion-or-test-failed', at: performance.now() });
    try {
      await writeFile(test.info().outputPath('MAX-129-failure-wire.json'), redact(JSON.stringify(raw)));
      console.log('MAX-129 failure boundary', await page.evaluate(() => { const l = (window as any).live; return { lastError: l?.host.lastError, runId: l?.host.chatRunId, phase: l?.host.chatMessageProjection?.phase, terminal: l?.host.chatMessageProjection?.terminal }; }));
    } catch (diagErr) { cleanupFailure = diagErr; }
    throw error;
  } finally {
    const errors: unknown[] = cleanupFailure === undefined ? [] : [cleanupFailure];
    const step = async (stage: string, task: () => Promise<unknown>) => {
      cleanup.push({ stage: `${stage}-start`, at: performance.now() });
      try { await task(); } catch (err) { errors.push(err); } finally { cleanup.push({ stage: `${stage}-end`, at: performance.now() }); }
    };
    await step('browser-close', () => closeStreamingPage(page)); releaseTool?.();
    await step('legacy-close', async () => { if (legacy && legacy.readyState !== legacy.CLOSED) { const closed = once(legacy, 'close'); legacy.close(); await closed; } });
    await step('adapter-close', async () => { await adapter?.dispose(); });
    await step('rest-close', async () => { await rest?.close(); });
    await step('database-close', () => dbConnection.close());
    await step('schema-drop', () => connection.query(`DROP DATABASE IF EXISTS \`${schema}\``));
    await step('connection-close', () => connection.end());
    await step('workspace-remove', () => rm(workspace, { recursive: true, force: true }));
    for (const restore of originals.reverse()) restore();
    const describeErr = (e: unknown) => e instanceof Error ? { name: e.name, message: e.message } : String(e);
    try {
      await writeFile(test.info().outputPath('MAX-279-startup-diagnostics.json'), JSON.stringify({
        environment, loadAfter: loadavg(), startupStart, startupEnd, startupMs: startupStart !== undefined && startupEnd !== undefined ? startupEnd - startupStart : null,
        startupUsage, stages, executions, requests, cleanup, serverFrames: serverTimings.filter((s: any) => s.type === 'run.started' || s.phase === 'waiting_model'),
        failed: failure !== undefined, primaryFailure: failure === undefined ? undefined : describeErr(failure), cleanupFailed: errors.length > 0, cleanupFailures: errors.map(describeErr),
      }, null, 2));
    } catch (err) { errors.push(err); }
    if (errors.length) throw combinedFailure(failure, errors);
  }
});

test('MAX-626 drains browser API routes before closing REST and preserves the primary failure', async ({ page }) => {
  const rest = createRequire(new URL('../../apps/db-ops-api/package.json', import.meta.url))('fastify')();
  let arrived!: () => void, release!: () => void;
  const pending = new Promise<void>(r => { arrived = r; }), gate = new Promise<void>(r => { release = r; });
  rest.get('/api/health/ready', async () => { arrived(); await gate; return { ready: true }; });
  await rest.listen({ host: '127.0.0.1', port: 0 });
  const failures: unknown[] = [];
  await page.route('**/api/**', async route => {
    try { await route.fulfill({ response: await route.fetch({ url: `http://127.0.0.1:${rest.server.address().port}/api/health/ready` }) }); } catch (err) { failures.push(err); }
  });
  try {
    await page.route('**/lifecycle-client', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>lifecycle</title>' }));
    await page.goto('/lifecycle-client'); await page.evaluate(() => { void fetch('/api/health/ready'); }); await pending;
    const closing = closeStreamingPage(page); release(); await closing; await rest.close();
    expect(failures).toEqual([]);
    const primary = new Error('original 100ms boundary assertion'), cleanup = new Error('cleanup failure');
    expect(combinedFailure(primary, [])).toBe(primary);
    const both = combinedFailure(primary, [cleanup]) as AggregateError;
    expect(both.cause).toBe(primary); expect(both.errors).toEqual([primary, cleanup]);
  } finally { release(); await page.close(); await rest.close(); }
});
