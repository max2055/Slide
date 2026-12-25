import { expect, test, type Page } from '@playwright/test';
import Fastify from '../../apps/db-ops-api/node_modules/fastify/fastify.js';
import mysql from '../../apps/db-ops-api/node_modules/mysql2/promise.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer as createHttpServer, type Server } from 'node:http';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createServer } from 'vite';
import { dbConnection } from '../../apps/db-ops-api/src/db-connection.js';
import { registerInstanceQueryRoutes } from '../../apps/db-ops-api/src/instance-query-routes.js';
import { ActorContextService, signAccessToken } from '../../apps/db-ops-api/src/auth/actor-context.js';
import { createVerifyToken } from '../../apps/db-ops-api/src/auth-middleware.js';
import { requirePermission } from '../../apps/db-ops-api/src/auth/require-permission.js';
import { requireInstanceAccess } from '../../apps/db-ops-api/src/auth/require-instance-access.js';
import { MigrationRunner } from '../../apps/db-ops-api/src/migrations/runner.js';
import { hertzBeatConfigService } from '../../apps/db-ops-api/src/monitoring/hertzbeat/config-service.js';
import { hertzBeatRuntime } from '../../apps/db-ops-api/src/monitoring/hertzbeat/runtime.js';
import { desktopViewport, includeLayoutMatrix, scopeBaseline } from './fixtures/browser-scope.ts';
import { createDeferred, expectNoOverflow } from './fixtures/app-fixture.ts';

let app: ReturnType<typeof Fastify>, vite: Awaited<ReturnType<typeof createServer>>;
let pool: ReturnType<typeof mysql.createPool>, admin: typeof pool, hertzBeatReader: Server;
let url: string, token: string;
const schema = `max163_query_${randomUUID().replaceAll('-', '')}`, output = 'test-results/instance-query-acceptance';
const readerToken = randomUUID().replaceAll('-', ''), monitorId = 9910, monitorRevision = '2026-12-10T00:00:00Z';
const savedEnv: Record<string, string | undefined> = {}, ENC_ENV = ['ENCRYPTION', 'KEY'].join('_');
const sampleDigest = 'a'.repeat(64);
type SnapshotMode = 'empty' | 'populated' | 'stale' | 'unavailable';
let topSqlMode: SnapshotMode = 'empty', sessionMode: SnapshotMode = 'empty';

const workloadFields = [
  { name: 'statement_id', type: 1, label: true, unit: null }, { name: 'calls', type: 0, label: false, unit: null },
  { name: 'avg_time_ms', type: 0, label: false, unit: 'ms' }, { name: 'total_time_ms', type: 0, label: false, unit: 'ms' },
];
const sessionFields = [
  { name: 'session_id', type: 1, label: true, unit: null }, { name: 'database_name', type: 1, label: false, unit: null },
  { name: 'activity_state', type: 1, label: false, unit: null }, { name: 'wait_kind', type: 1, label: false, unit: null },
  { name: 'duration_seconds', type: 0, label: false, unit: 's' },
];

test.beforeAll(async () => {
  if (!process.env.MAX163_TEST_MYSQL_PORT) throw new Error('MAX163_TEST_MYSQL_PORT must point to an isolated MySQL fixture');
  const options = { host: '127.0.0.1', port: Number(process.env.MAX163_TEST_MYSQL_PORT), user: 'root', password: process.env.MAX163_TEST_MYSQL_PASSWORD ?? '' };
  admin = mysql.createPool(options); await admin.query(`CREATE DATABASE ${schema}`);
  pool = mysql.createPool({ ...options, database: schema }); await new MigrationRunner(pool as any).run();
  await dbConnection.initialize({ ...options, database: schema });
  await pool.query("INSERT INTO users (id,username,password_hash) VALUES (991,'max163-readonly','no-login')");
  await pool.query("INSERT INTO roles (id,name) VALUES (991,'max163-readonly')");
  await pool.query("INSERT INTO role_permissions (role_id,permission_id) SELECT 991,id FROM permissions WHERE code='instance:view'");
  await pool.query('INSERT INTO user_roles (user_id,role_id) VALUES (991,991)');
  await pool.query("INSERT INTO database_instances (id,name,db_type,host,port,username,password_encrypted,status,lifecycle_state,hertzbeat_monitor_id,hertzbeat_app,hertzbeat_sync_status,hertzbeat_bound_at_ms) VALUES (991,'MAX-163 隔离 MySQL','mysql','fixture.invalid',3306,'fixture','unused','active','available',?,'mysql','synced',?)", [monitorId, 1_700_000_000_000]);
  await pool.query("INSERT INTO instance_permissions (user_id,instance_id,access_level) VALUES (991,991,'read-only')");

  const monitorDetail = {
    monitor: { id: monitorId, app: 'mysql', name: 'fixture-mysql-monitor', instance: 'fixture.invalid:3306', status: 1, scheduleType: 'interval', intervals: 30, gmtCreate: monitorRevision, gmtUpdate: monitorRevision, jobId: 1001 * 4096, scrape: 'static', type: 0 },
    params: [{ field: 'host', paramValue: 'fixture.invalid' }, { field: 'port', paramValue: '3306' }],
  };
  hertzBeatReader = createHttpServer((req, res) => {
    const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method !== 'GET' || req.headers.authorization !== `Bearer ${readerToken}`) return json(401, { code: 401, msg: 'UNAUTHORIZED' });
    const now = Date.now(), pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (pathname === `/api/monitor/${monitorId}`) return json(200, { code: 0, msg: 'success', data: monitorDetail });
    const mkMetric = (metrics: string, mode: SnapshotMode, fields: typeof workloadFields, labelKey: string, populatedRow: { dimension: string; values: unknown[] }, emptyVals: unknown[]) => {
      const row = mode === 'populated' ? populatedRow : { dimension: mode === 'unavailable' ? 'unavailable' : 'none', values: [mode === 'unavailable' ? 'unavailable' : 'none', ...emptyVals] };
      return json(200, { code: 0, msg: 'success', data: { id: monitorId, app: 'mysql', metrics, time: mode === 'stale' ? now - 600_000 : now - 1_000, fields, valueRows: [{ labels: { [labelKey]: row.dimension }, values: row.values.map((v) => ({ origin: String(v) })) }] } });
    };
    if (pathname === `/api/monitor/${monitorId}/metrics/workload_rank`) return mkMetric('workload_rank', topSqlMode, workloadFields, 'statement_id', { dimension: sampleDigest, values: [sampleDigest, 12, 42.5, 510] }, [0, 0, 0]);
    if (pathname === `/api/monitor/${monitorId}/metrics/session_snapshot`) return mkMetric('session_snapshot', sessionMode, sessionFields, 'session_id', { dimension: '4201', values: ['4201', 'orders_db', 'active', 'wait/io/table/sql/handler', 3.4] }, ['', '', '', 0]);
    return json(404, { code: 3, msg: 'NOT_FOUND' });
  });
  const readerPort = await new Promise<number>((res, rej) => { hertzBeatReader.once('error', rej); hertzBeatReader.listen(0, '127.0.0.1', () => res((hertzBeatReader.address() as any).port)); });

  savedEnv[ENC_ENV] = process.env[ENC_ENV];
  if (!process.env[ENC_ENV]) process.env[ENC_ENV] = randomBytes(32).toString('base64');
  await hertzBeatConfigService.save({ enabled: true, sourceId: 'hb-edge-query-qual', apiOrigin: `http://127.0.0.1:${readerPort}`, authMode: 'token', token: readerToken }, 991);

  const contexts = new ActorContextService(() => pool as any), secret = randomUUID();
  token = signAccessToken(await contexts.loadActiveActor(991), secret);
  app = Fastify(); const verify = createVerifyToken(secret, contexts);
  await registerInstanceQueryRoutes(app, verify);
  app.get('/api/database/instances/:id', { preHandler: [verify, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, async () => ((await pool.query('SELECT id,name,db_type,host,port,status FROM database_instances WHERE id=991'))[0] as any[])[0]);
  app.get('/api/resources/:kind/:id/hertzbeat/metrics', async (_r, reply) => reply.code(404).send({ error: 'HERTZBEAT_NOT_BOUND' }));
  app.post('/api/resources/:kind/hertzbeat/monitoring-summary', async () => ({ items: [{ id: 991, source: 'hertzbeat', task: 'up', sample: 'fresh', sampleAt: Date.now() - 1000, alert: 'clear' }] }));
  app.get('/api/resources/instance/:id/investigations', { preHandler: verify }, async () => ({ items: [] }));
  app.setNotFoundHandler(async (_r, reply) => reply.send({ items: [], records: [] }));
  const apiUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  vite = await createServer({ root: resolve('.'), configFile: resolve('vite.config.js'), server: { host: '127.0.0.1', port: 0, strictPort: false, proxy: { '/api': { target: apiUrl }, '/__slide': { target: apiUrl } } } });
  await vite.listen(); url = `http://127.0.0.1:${(vite.httpServer!.address() as any).port}`;
  await mkdir(output, { recursive: true });
});

test.afterAll(async () => {
  hertzBeatConfigService.invalidate(); hertzBeatRuntime.invalidate();
  for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await vite?.close(); await app?.close();
  await new Promise<void>((done) => hertzBeatReader ? hertzBeatReader.close(() => done()) : done());
  await dbConnection.close().catch(() => undefined); await pool?.end();
  if (admin) { await admin.query(`DROP DATABASE IF EXISTS ${schema}`); await admin.end(); }
});

async function open(page: Page, theme = 'light', width = 1280) {
  await page.setViewportSize({ width, height: 900 });
  await page.addInitScript(({ tok, t }) => { localStorage.setItem('token', tok); localStorage.setItem('query-test-theme', t); }, { tok: token, t: theme });
  await page.goto(`${url}/e2e/fixtures/instance-query.html?id=991`);
  await page.evaluate((t) => { document.documentElement.dataset.themeMode = t; }, theme);
  const view = page.locator('instance-detail-page');
  await expect(view).toContainText('MAX-163 隔离 MySQL');
  return view;
}
async function capture(page: Page, name: string) {
  await expectNoOverflow(page);
  await page.screenshot({ path: `${output}/${name}.png`, fullPage: true, animations: 'disabled' });
}

test('real JWT -> live permissions -> production routes -> HertzBeat snapshots: empty, populated, session, stale, unavailable, revoke', async ({ page }, info) => {
  topSqlMode = 'empty'; sessionMode = 'empty';
  const requests: Array<{ method: string; path: string }> = [];
  page.on('request', (req) => { const p = new URL(req.url()).pathname; if (/^\/api\/database\/instances\/991(?:\/|$)/.test(p)) requests.push({ method: req.method(), path: p }); });
  const view = await open(page);
  await view.evaluate((el: any) => { el.autoRefresh = false; el.stopAutoRefresh(); });
  const snapshot = () => page.evaluate(() => ({ url: location.href, length: history.length, key: navigation.currentEntry?.key }));
  const reselect = async (kind: 'topsql' | 'sessions', label: RegExp, result: string) => {
    const before = await snapshot(), start = requests.length, path = `/api/database/instances/991/${kind}`, tab = view.getByRole('button', { name: label });
    await expect(tab).toHaveAttribute('aria-pressed', 'true');
    const response = page.waitForResponse((v) => new URL(v.url()).pathname === path);
    await tab.click();
    const res = await response; expect(res.status()).toBe(200); expect(res.headers()['x-slide-query-source']).toBe('monitoring-mysql');
    await expect(view).toContainText(result);
    const reads = requests.slice(start); expect(reads).toEqual([{ method: 'GET', path }]);
    const after = await snapshot(); expect(after).toEqual(before);
    return { kind, status: res.status(), reads, before, after };
  };

  await view.getByRole('tab', { name: 'SQL 与会话', exact: true }).focus(); await page.keyboard.press('Enter');
  await expect(view).toContainText('高耗时 SQL 排行'); await expect(view).toContainText('此次采样无语句统计'); await expect(view).not.toContainText('数据库运行良好');
  await capture(page, 'hertzbeat-mysql-empty-1280-light');

  topSqlMode = 'populated'; await view.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(view.locator('tbody')).toContainText(sampleDigest); await expect(view.locator('tbody')).toContainText('510.00 ms');
  await capture(page, 'hertzbeat-mysql-slow-query');
  const slowQueryReselect = await reselect('topsql', /^慢 SQL/, sampleDigest);

  sessionMode = 'populated'; await view.getByRole('button', { name: '会话', exact: true }).click();
  await expect(view).toContainText('活跃会话快照'); await expect(view.locator('tbody')).toContainText('4201');
  await expect(view.locator('tbody')).toContainText('orders_db'); await expect(view.locator('tbody')).toContainText('活跃');
  await capture(page, 'hertzbeat-mysql-active-session');
  const sessionReselect = await reselect('sessions', /^会话/, '活跃会话快照');

  for (const [nextMode, errCode, msg, shot] of [
    ['stale', 'SOURCE_STALE', '慢查询采集时间已过期', 'hertzbeat-mysql-stale'],
    ['unavailable', 'SOURCE_UNAVAILABLE', '慢查询统计来源未就绪', 'hertzbeat-mysql-unavailable'],
  ] as const) {
    topSqlMode = nextMode;
    const res = page.waitForResponse((r) => r.url().endsWith('/api/database/instances/991/topsql') && r.status() === 503);
    await view.getByRole('button', { name: /^慢 SQL/ }).click();
    expect(await (await res).json()).toEqual({ error: errCode });
    await expect(view.getByRole('status')).toContainText(msg); await expect(view.locator('tbody')).toHaveCount(0);
    await capture(page, shot);
  }

  topSqlMode = 'populated';
  await pool.query('DELETE FROM instance_permissions WHERE user_id=991');
  try {
    const denied = page.waitForResponse((r) => r.url().endsWith('/api/database/instances/991/topsql') && r.status() === 403);
    await view.getByRole('button', { name: /^慢 SQL/ }).click(); await denied;
    await expect(view.getByRole('alert')).toContainText('无权'); await expect(view.locator('tbody')).toHaveCount(0);
    await capture(page, 'real-permission-revoked');
  } finally { await pool.query("INSERT INTO instance_permissions (user_id,instance_id,access_level) VALUES (991,991,'read-only')"); }
  await info.attach('query-reselect', { contentType: 'application/json', body: JSON.stringify([slowQueryReselect, sessionReselect]) });
});

const queryLayouts = [...(scopeBaseline ? [] : [[desktopViewport.width, 'light'] as const]), ...(includeLayoutMatrix ? [[1280, 'dark'], [390, 'light']] as const : [])];
for (const kind of ['topsql', 'sessions'] as const) for (const [width, theme] of queryLayouts) {
  test(`controlled ${kind} states and keyboard ${width} ${theme}`, async ({ page }) => {
    const errors: string[] = []; page.on('pageerror', (e) => errors.push(e.message));
    let mode = 'loading'; const gate = createDeferred();
    await page.clock.install();
    await page.route(`**/api/database/instances/991/${kind}`, async (route) => {
      if (mode === 'loading') await gate.promise;
      if (mode === 'network') return route.abort('failed');
      const responses: Record<string, { status: number; json: unknown }> = {
        failed: { status: 500, json: { error: 'UPSTREAM_ERROR' } }, forbidden: { status: 403, json: { error: 'FORBIDDEN' } },
        unavailable: { status: 404, json: { code: 'SLIDE_DIAGNOSIS_CONNECTION_UNAVAILABLE' } }, 'source-unavailable': { status: 503, json: { error: 'SOURCE_UNAVAILABLE' } },
        'source-forbidden': { status: 424, json: { error: 'SOURCE_PERMISSION_DENIED' } }, malformed: { status: 200, json: {} },
      };
      await route.fulfill(responses[mode] ?? { status: 200, json: [] });
    });
    const view = await open(page, theme, width);
    await view.getByRole('tab', { name: 'SQL 与会话', exact: true }).focus(); await page.keyboard.press('Enter');
    const tab = view.getByRole('button', { name: kind === 'topsql' ? '慢 SQL' : '会话', exact: true });
    if (kind === 'sessions') { await tab.focus(); await page.keyboard.press('Enter'); }
    await expect(view).toContainText(kind === 'topsql' ? '加载慢查询数据' : '加载会话数据'); await capture(page, `controlled-${kind}-loading-${width}-${theme}`);
    mode = 'empty'; gate.resolve(); await expect(view).toContainText('本次查询未返回'); await capture(page, `controlled-${kind}-empty-${width}-${theme}`);
    for (const [next, expected] of [['failed', '读取失败'], ['forbidden', '无权读取'], ['unavailable', 'Slide 诊断连接未建立'], ['source-unavailable', '统计来源未就绪'], ['source-forbidden', '数据库账号无权读取'], ['malformed', '读取失败'], ['network', '读取失败']]) {
      mode = next; await tab.click(); await expect(view).toContainText(expected); await expect(view.locator('tbody')).toHaveCount(0);
      await capture(page, `controlled-${kind}-${next}-${width}-${theme}`);
    }
    mode = 'empty'; await tab.click(); await expect(view).toContainText('本次查询未返回');
    await view.evaluate((el: any) => { el.autoRefresh = false; el.stopAutoRefresh(); });
    await page.clock.fastForward(61_000);
    await expect(view).toContainText('数据已过期'); await capture(page, `controlled-${kind}-expired-${width}-${theme}`);
    expect(errors).toEqual([]);
  });
}
