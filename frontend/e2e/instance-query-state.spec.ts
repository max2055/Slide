import { test, expect, type Page } from '@playwright/test';
import Fastify from '../../apps/db-ops-api/node_modules/fastify/fastify.js';
import mysql from '../../apps/db-ops-api/node_modules/mysql2/promise.js';
import { randomUUID } from 'node:crypto';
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
import { desktopViewport, includeLayoutMatrix, scopeBaseline } from './fixtures/browser-scope.ts';

// Uses an explicitly isolated MySQL fixture for platform permissions and a loopback HertzBeat reader for snapshots.
let app: ReturnType<typeof Fastify>, vite: Awaited<ReturnType<typeof createServer>>;
let pool: ReturnType<typeof mysql.createPool>, admin: typeof pool;
let hertzBeatReader: Server;
let url: string, token: string;
const schema = `max163_query_${randomUUID().replaceAll('-', '')}`;
const output = 'test-results/instance-query-acceptance';
const readerToken = randomUUID().replaceAll('-', '');
const sourceId = 'hb-edge-query-qual';
const monitorId = 9910;
const monitorRevision = '2026-12-10T00:00:00Z';
const verifiedFromMs = 1_700_000_000_000;
const catalogRevision = 'a'.repeat(64);
const savedEnv: Record<string, string | undefined> = {};

const workloadRankGroup = {
  name: 'workload_rank',
  label: '高耗时 SQL 排行',
  columns: [
    { name: 'statement_id', label: '语句指纹', type: 1, dimension: true, unit: null, history: false },
    { name: 'calls', label: '调用次数', type: 0, dimension: false, unit: null, history: false },
    { name: 'avg_time_ms', label: '平均耗时', type: 0, dimension: false, unit: 'ms', history: false },
    { name: 'total_time_ms', label: '累计耗时', type: 0, dimension: false, unit: 'ms', history: false },
  ],
};
const sessionSnapshotGroup = {
  name: 'session_snapshot',
  label: '活跃会话快照',
  columns: [
    { name: 'session_id', label: '会话 ID', type: 1, dimension: true, unit: null, history: false },
    { name: 'database_name', label: '数据库', type: 1, dimension: false, unit: null, history: false },
    { name: 'activity_state', label: '状态', type: 1, dimension: false, unit: null, history: false },
    { name: 'wait_kind', label: '等待类型', type: 1, dimension: false, unit: null, history: false },
    { name: 'duration_seconds', label: '持续时间', type: 0, dimension: false, unit: 's', history: false },
  ],
};

type SnapshotMode = 'empty' | 'populated' | 'stale' | 'unavailable';
let topSqlMode: SnapshotMode = 'empty';
let sessionMode: SnapshotMode = 'empty';
const sampleDigest = 'a'.repeat(64);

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
  await pool.query("INSERT INTO database_instances (id,name,db_type,host,port,username,password_encrypted,status,lifecycle_state) VALUES (991,'MAX-163 隔离 MySQL','mysql','fixture.invalid',3306,'fixture','unused','active','available')");
  await pool.query("INSERT INTO instance_permissions (user_id,instance_id,access_level) VALUES (991,991,'read-only')");

  const monitorDetail = {
    monitor: {
      id: monitorId, app: 'mysql', instance: 'fixture.invalid:3306', status: 1,
      scheduleType: 'interval', intervals: 30, gmtCreate: monitorRevision, gmtUpdate: monitorRevision,
      jobId: 1001 * 4096, scrape: 'static', type: 0,
    },
    params: [
      { field: 'host', paramValue: 'fixture.invalid' },
      { field: 'port', paramValue: '3306' },
    ],
  };

  hertzBeatReader = createHttpServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/read' || req.headers.authorization !== `Bearer ${readerToken}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'UNAUTHORIZED' }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        sourceId?: string; operation?: string; args?: { monitorId?: number; group?: string };
      };
      if (body.sourceId !== sourceId) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'SOURCE_MISMATCH' }));
        return;
      }
      const now = Date.now();
      let data: unknown;
      if (body.operation === 'monitor') {
        data = monitorDetail;
      } else if (body.operation === 'displayCatalog') {
        data = {
          catalogRevision,
          monitor: monitorDetail.monitor,
          summary: { id: monitorId, name: 'fixture-mysql-monitor', intervalSeconds: 30, status: 'up' },
          data: [workloadRankGroup, sessionSnapshotGroup],
        };
      } else if (body.operation === 'latestGroup') {
        if (body.args?.group === 'workload-rank') {
          const time = topSqlMode === 'stale' ? now - 600_000 : now - 1_000;
          const rows = topSqlMode === 'populated'
            ? [{ dimension: sampleDigest, values: [sampleDigest, 12, 42.5, 510] }]
            : topSqlMode === 'unavailable'
              ? [{ dimension: 'unavailable', values: ['unavailable', 0, 0, 0] }]
              : [{ dimension: 'none', values: ['none', 0, 0, 0] }];
          data = {
            catalogRevision,
            monitor: monitorDetail.monitor,
            data: { group: workloadRankGroup, sample: { id: monitorId, app: 'mysql', metrics: 'workload_rank', time, rows } },
          };
        } else if (body.args?.group === 'session-snapshot') {
          const time = sessionMode === 'stale' ? now - 600_000 : now - 1_000;
          const rows = sessionMode === 'populated'
            ? [{ dimension: '4201', values: ['4201', 'orders_db', 'active', 'wait/io/table/sql/handler', 3.4] }]
            : sessionMode === 'unavailable'
              ? [{ dimension: 'unavailable', values: ['unavailable', '', '', '', 0] }]
              : [{ dimension: 'none', values: ['none', '', '', '', 0] }];
          data = {
            catalogRevision,
            monitor: monitorDetail.monitor,
            data: { group: sessionSnapshotGroup, sample: { id: monitorId, app: 'mysql', metrics: 'session_snapshot', time, rows } },
          };
        }
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data }));
    });
  });
  const readerPort = await new Promise<number>((resolvePort, rejectPort) => {
    hertzBeatReader.once('error', rejectPort);
    hertzBeatReader.listen(0, '127.0.0.1', () => resolvePort((hertzBeatReader.address() as any).port));
  });

  const envUpdates = {
    SLIDE_HERTZBEAT_SOURCE_ID: sourceId,
    SLIDE_HERTZBEAT_READ_ORIGIN: `http://127.0.0.1:${readerPort}`,
    SLIDE_HERTZBEAT_READ_TOKEN: readerToken,
    SLIDE_HERTZBEAT_BINDINGS: JSON.stringify([{
      sourceId,
      resourceKind: 'instance',
      resourceId: 991,
      resourceHost: 'fixture.invalid',
      resourcePort: 3306,
      app: 'mysql',
      monitorId,
      monitorHost: 'fixture.invalid',
      monitorPort: 3306,
      monitorInstance: 'fixture.invalid:3306',
      monitorRevision,
      verifiedFromMs,
    }]),
  };
  for (const [key, value] of Object.entries(envUpdates)) {
    savedEnv[key] = process.env[key];
    process.env[key] = value;
  }

  const contexts = new ActorContextService(() => pool as any), secret = randomUUID();
  token = signAccessToken(await contexts.loadActiveActor(991), secret);
  app = Fastify(); const verify = createVerifyToken(secret, contexts);
  await registerInstanceQueryRoutes(app, verify);
  app.get('/api/database/instances/:id', { preHandler: [verify, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, async () => {
    const [rows] = await pool.query('SELECT id,name,db_type,host,port,status FROM database_instances WHERE id=991'); return (rows as any[])[0];
  });
  app.get('/api/resources/:kind/:id/hertzbeat/metrics', async (_request, reply) => reply.code(404).send({ error: 'HERTZBEAT_NOT_BOUND' }));
  app.post('/api/resources/:kind/hertzbeat/monitoring-summary', async () => ({
    items: [{ id: 991, source: 'hertzbeat', task: 'up', sample: 'fresh', sampleAt: Date.now() - 1000, alert: 'clear' }],
  }));
  app.get('/api/ai/analysis/history', { preHandler: verify }, async () => ({ records: [] }));
  app.get('/api/resources/instance/:id/investigations', { preHandler: verify }, async () => ({ items: [] }));
  app.setNotFoundHandler(async (_request, reply) => reply.send({ items: [], records: [] }));
  const apiUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  vite = await createServer({ root: resolve('.'), configFile: resolve('vite.config.js'), server: { host: '127.0.0.1', port: 0, strictPort: false, proxy: { '/api': { target: apiUrl }, '/__slide': { target: apiUrl } } } });
  await vite.listen(); url = `http://127.0.0.1:${(vite.httpServer!.address() as any).port}`;
  await mkdir(output, { recursive: true });
});
test.afterAll(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await vite?.close();
  await app?.close();
  await new Promise<void>(done => hertzBeatReader ? hertzBeatReader.close(() => done()) : done());
  await dbConnection.close().catch(() => undefined);
  await pool?.end();
  if (admin) { await admin.query(`DROP DATABASE IF EXISTS ${schema}`); await admin.end(); }
});
async function open(page: Page, theme = 'light', width = 1280) {
  await page.setViewportSize({ width, height: 900 });
  await page.addInitScript(({ token, theme }) => { localStorage.setItem('token', token); localStorage.setItem('query-test-theme', theme); }, { token, theme });
  await page.goto(`${url}/e2e/fixtures/instance-query.html?id=991`);
  await page.evaluate(theme => { document.documentElement.dataset.themeMode = theme; }, theme);
  const view = page.locator('instance-detail-page');
  await expect(view).toContainText('MAX-163 隔离 MySQL');
  return view;
}
async function capture(page: Page, name: string) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: `${output}/${name}.png`, fullPage: true, animations: 'disabled' });
}

test('real JWT -> live permissions -> production routes -> HertzBeat snapshots: empty, populated, session, stale, unavailable, revoke', async ({ page }, info) => {
  topSqlMode = 'empty';
  sessionMode = 'empty';
  const requests: Array<{ method: string; path: string }> = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (/^\/api\/database\/instances\/991(?:\/|$)/.test(path)) requests.push({ method: request.method(), path });
  });
  const view = await open(page);
  await view.evaluate((el: any) => { el.autoRefresh = false; el.stopAutoRefresh(); });
  const snapshot = () => page.evaluate(() => ({ url: location.href, length: history.length, key: navigation.currentEntry?.key }));
  const reselect = async (kind: 'topsql' | 'sessions', label: RegExp, result: string) => {
    const before = await snapshot();
    const start = requests.length;
    const path = `/api/database/instances/991/${kind}`;
    const tab = view.getByRole('button', { name: label });
    await expect(tab).toHaveAttribute('aria-pressed', 'true');
    const response = page.waitForResponse(value => new URL(value.url()).pathname === path);
    await tab.click();
    const res = await response;
    expect(res.status()).toBe(200);
    expect(res.headers()['x-slide-query-source']).toBe('monitoring-mysql');
    await expect(view).toContainText(result);
    const reads = requests.slice(start);
    expect(reads).toEqual([{ method: 'GET', path }]);
    const after = await snapshot();
    expect(after).toEqual(before);
    return { kind, status: res.status(), reads, before, after };
  };

  await view.getByRole('tab', { name: 'SQL 与会话', exact: true }).focus(); await page.keyboard.press('Enter');
  await expect(view).toContainText('高耗时 SQL 排行');
  await expect(view).toContainText('此次采样无语句统计');
  await expect(view).not.toContainText('数据库运行良好');
  await capture(page, 'hertzbeat-mysql-empty-1280-light');

  topSqlMode = 'populated';
  await view.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(view.locator('tbody')).toContainText(sampleDigest);
  await expect(view.locator('tbody')).toContainText('510.00 ms');
  await capture(page, 'hertzbeat-mysql-slow-query');
  const slowQueryReselect = await reselect('topsql', /^慢 SQL/, sampleDigest);

  sessionMode = 'populated';
  await view.getByRole('button', { name: '会话', exact: true }).click();
  await expect(view).toContainText('活跃会话快照');
  await expect(view.locator('tbody')).toContainText('4201');
  await expect(view.locator('tbody')).toContainText('orders_db');
  await expect(view.locator('tbody')).toContainText('活跃');
  await capture(page, 'hertzbeat-mysql-active-session');
  const sessionReselect = await reselect('sessions', /^会话/, '活跃会话快照');

  topSqlMode = 'stale';
  const staleRes = page.waitForResponse(r => r.url().endsWith('/api/database/instances/991/topsql') && r.status() === 503);
  await view.getByRole('button', { name: /^慢 SQL/ }).click();
  expect(await (await staleRes).json()).toEqual({ error: 'SOURCE_STALE' });
  await expect(view.getByRole('status')).toContainText('慢查询采集时间已过期');
  await expect(view.locator('tbody')).toHaveCount(0);
  await capture(page, 'hertzbeat-mysql-stale');

  topSqlMode = 'unavailable';
  const unavailableRes = page.waitForResponse(r => r.url().endsWith('/api/database/instances/991/topsql') && r.status() === 503);
  await view.getByRole('button', { name: /^慢 SQL/ }).click();
  expect(await (await unavailableRes).json()).toEqual({ error: 'SOURCE_UNAVAILABLE' });
  await expect(view.getByRole('status')).toContainText('慢查询统计来源未就绪');
  await expect(view.locator('tbody')).toHaveCount(0);
  await capture(page, 'hertzbeat-mysql-unavailable');

  topSqlMode = 'populated';
  await pool.query('DELETE FROM instance_permissions WHERE user_id=991');
  try {
    const denied = page.waitForResponse(r => r.url().endsWith('/api/database/instances/991/topsql') && r.status() === 403);
    // Refreshing the tab goes through the live JWT authorization check.
    await view.getByRole('button', { name: /^慢 SQL/ }).click(); await denied;
    await expect(view.getByRole('alert')).toContainText('无权'); await expect(view.locator('tbody')).toHaveCount(0);
    await capture(page, 'real-permission-revoked');
  } finally { await pool.query("INSERT INTO instance_permissions (user_id,instance_id,access_level) VALUES (991,991,'read-only')"); }
  await info.attach('query-reselect', { contentType: 'application/json', body: JSON.stringify([slowQueryReselect, sessionReselect]) });
});

const queryLayouts = [
  ...(scopeBaseline ? [] : [[desktopViewport.width, 'light'] as const]),
  ...(includeLayoutMatrix ? [[1280, 'dark'], [390, 'light']] as const : []),
];
for (const kind of ['topsql', 'sessions'] as const) for (const [width, theme] of queryLayouts) test(`controlled ${kind} states and keyboard ${width} ${theme}`, async ({ page }) => {
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  let mode = 'loading', release!: () => void;
  await page.clock.install();
  await page.route(`**/api/database/instances/991/${kind}`, async route => {
    if (mode === 'loading') await new Promise<void>(resolve => release = resolve);
    if (mode === 'network') return route.abort('failed');
    const responses: Record<string, { status: number; json: unknown }> = {
      failed: { status: 500, json: { error: 'UPSTREAM_ERROR' } },
      forbidden: { status: 403, json: { error: 'FORBIDDEN' } },
      unavailable: { status: 404, json: { code: 'SLIDE_DIAGNOSIS_CONNECTION_UNAVAILABLE' } },
      'source-unavailable': { status: 503, json: { error: 'SOURCE_UNAVAILABLE' } },
      'source-forbidden': { status: 424, json: { error: 'SOURCE_PERMISSION_DENIED' } },
      malformed: { status: 200, json: {} },
    };
    await route.fulfill(responses[mode] ?? { status: 200, json: [] });
  });
  const view = await open(page, theme, width);
  await view.getByRole('tab', { name: 'SQL 与会话', exact: true }).focus();
  await page.keyboard.press('Enter');
  const tab = view.getByRole('button', { name: kind === 'topsql' ? '慢 SQL' : '会话', exact: true });
  if (kind === 'sessions') { await tab.focus(); await page.keyboard.press('Enter'); }
  await expect(view).toContainText(kind === 'topsql' ? '加载慢查询数据' : '加载会话数据'); await capture(page, `controlled-${kind}-loading-${width}-${theme}`);
  mode = 'empty'; release(); await expect(view).toContainText('本次查询未返回'); await capture(page, `controlled-${kind}-empty-${width}-${theme}`);
  for (const [next, expected] of [
    ['failed', '读取失败'], ['forbidden', '无权读取'], ['unavailable', 'Slide 诊断连接未建立'],
    ['source-unavailable', '统计来源未就绪'], ['source-forbidden', '数据库账号无权读取'],
    ['malformed', '读取失败'], ['network', '读取失败'],
  ]) {
    mode = next; await tab.click(); await expect(view).toContainText(expected); await expect(view.locator('tbody')).toHaveCount(0);
    await capture(page, `controlled-${kind}-${next}-${width}-${theme}`);
  }
  mode = 'empty'; await tab.click(); await expect(view).toContainText('本次查询未返回');
  await view.evaluate((el: any) => { el.autoRefresh = false; el.stopAutoRefresh(); });
  await page.clock.fastForward(61_000);
  await expect(view).toContainText('数据已过期'); await capture(page, `controlled-${kind}-expired-${width}-${theme}`);
  expect(errors).toEqual([]);
});
