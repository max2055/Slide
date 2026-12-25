import { expect, test, type Page } from '@playwright/test';
import Fastify from '../../apps/db-ops-api/node_modules/fastify/fastify.js';
import mysql from '../../apps/db-ops-api/node_modules/mysql2/promise.js';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createServer } from 'vite';
import { MigrationRunner } from '../../apps/db-ops-api/src/migrations/runner.js';
import { ActorContextService, signAccessToken } from '../../apps/db-ops-api/src/auth/actor-context.js';
import { createVerifyToken } from '../../apps/db-ops-api/src/auth-middleware.js';
import { requirePermission } from '../../apps/db-ops-api/src/auth/require-permission.js';
import { requireInstanceAccess } from '../../apps/db-ops-api/src/auth/require-instance-access.js';
import { createDeferred, expectNoOverflow } from './fixtures/app-fixture.ts';

let app: ReturnType<typeof Fastify>, vite: Awaited<ReturnType<typeof createServer>>;
let admin: ReturnType<typeof mysql.createPool>, pool: typeof admin;
let url: string, token: string;
const schema = `max165_time_${randomUUID().replaceAll('-', '')}`, output = 'test-results/detail-observation';
const sampledAt = new Date(Math.floor(Date.now() / 1000) * 1000 - 1000).toISOString();
const evaluatedAt = new Date(Date.parse(sampledAt) + 600_000).toISOString();
const serviceClock = () => new Date(Date.parse(evaluatedAt) + 60_000).toISOString();
let summaryMode: 'stale' | 'fresh' | 'empty' | 'unbound' = 'stale', summarySampleAt: number | null = Date.parse(sampledAt);

test.beforeAll(async () => {
  if (!process.env.MAX163_TEST_MYSQL_PORT) throw new Error('MAX163_TEST_MYSQL_PORT must point to an isolated fixture');
  const options = { host: '127.0.0.1', port: Number(process.env.MAX163_TEST_MYSQL_PORT), user: 'root', password: process.env.MAX163_TEST_MYSQL_PASSWORD ?? '' };
  admin = mysql.createPool(options); await admin.query(`CREATE DATABASE ${schema}`);
  pool = mysql.createPool({ ...options, database: schema }); await new MigrationRunner(pool as any).run();
  await pool.query("INSERT INTO users (id,username,password_hash) VALUES (992,'max165-browser','no-login')");
  await pool.query("INSERT INTO user_roles (user_id,role_id) SELECT 992,id FROM roles WHERE name='admin'");
  await pool.query("INSERT INTO database_instances (id,name,db_type,host,port,username,password_encrypted,status) VALUES (992,'MAX-165 隔离 MySQL','mysql','fixture.invalid',3306,'fixture','unused','active')");
  await pool.query("INSERT INTO servers (id,host,port,label,os_type,credential_type,credential_encrypted,status) VALUES (992,'max165-host.invalid',22,'MAX-165 受控主机观测','Linux','password','unused','online')");
  const contexts = new ActorContextService(() => pool as any), secret = randomUUID();
  token = signAccessToken(await contexts.loadActiveActor(992), secret);
  app = Fastify(); const verify = createVerifyToken(secret, contexts);
  app.get('/api/database/instances/:id', { preHandler: [verify, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, async () => (await pool.query('SELECT id,name,db_type,host,port,status FROM database_instances WHERE id=992'))[0][0]);
  app.get('/api/servers/:id', { preHandler: [verify, requirePermission('servers:view')] }, async () => (await pool.query('SELECT id,host,label,status,os_type,port FROM servers WHERE id=992'))[0][0]);
  app.get('/api/servers/:id/instances', { preHandler: verify }, async () => ({ instances: [] }));
  app.get('/api/resources/:kind/:id/hertzbeat/metrics', { preHandler: [verify] }, async (_r, reply) => reply.code(404).send({ error: 'HERTZBEAT_NOT_BOUND' }));
  app.post('/api/resources/:kind/hertzbeat/monitoring-summary', { preHandler: [verify] }, async () =>
    summaryMode === 'unbound' ? { items: [{ id: 992, source: 'none' }] } : { items: [{ id: 992, source: 'hertzbeat', task: 'up', sample: summaryMode, sampleAt: summaryMode === 'empty' ? null : summarySampleAt, alert: 'clear' }] });
  app.setNotFoundHandler(async (_r, reply) => reply.send({ items: [], records: [] }));
  const api = await app.listen({ host: '127.0.0.1', port: 0 });
  vite = await createServer({ root: resolve('.'), configFile: resolve('vite.config.js'), server: { host: '127.0.0.1', port: 0, strictPort: false, proxy: { '/api': { target: api }, '/__slide': { target: api } } } });
  await vite.listen(); url = `http://127.0.0.1:${(vite.httpServer!.address() as any).port}`;
  await mkdir(output, { recursive: true });
});
test.afterAll(async () => {
  await vite?.close(); await app?.close(); await pool?.end();
  if (admin) { await admin.query(`DROP DATABASE IF EXISTS ${schema}`); await admin.end(); }
});
async function capture(page: Page, name: string) {
  await expectNoOverflow(page); await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: `${output}/${name}.png`, animations: 'disabled' });
}

for (const kind of ['instance', 'server'] as const) for (const [width, height] of [[1366, 768], [1440, 900]] as const) {
  test(`${kind} observation and read states ${width}×${height}`, async ({ page }) => {
    summaryMode = 'stale'; summarySampleAt = Date.parse(sampledAt);
    const errors: string[] = []; page.on('pageerror', (e) => errors.push(e.message));
    await page.clock.install({ time: Date.parse(evaluatedAt) }); await page.setViewportSize({ width, height });
    await page.addInitScript((tok) => localStorage.setItem('token', tok), token);
    await page.goto(`${url}/e2e/fixtures/detail-observation.html?kind=${kind}&tab=${kind === 'server' ? 'server-detail' : 'instance-detail'}&id=992`);
    const view = page.locator(kind === 'server' ? 'server-detail' : 'instance-detail-page');
    if (kind === 'instance') await view.evaluate((el: any) => { el.autoRefresh = false; el.stopAutoRefresh(); });
    await expect(view.getByRole('tab', { name: '监控数据', exact: true })).toBeVisible();
    await expect(view.getByRole('tab', { name: '指标与趋势', exact: true })).toHaveCount(0);
    const summary = view.locator('hertzbeat-kpi-summary'), refresh = view.locator('.rd-actions').getByRole('button', { name: '刷新', exact: true }), header = view.locator('.rd-header');
    await expect(summary).toBeVisible(); await expect(view.locator('resource-metric-browser')).toHaveCount(0);
    const evidence = (s: string) => capture(page, `${kind}-${s}-${width}`);
    await expect(header).toContainText('待检查'); await expect(header).toContainText('已过期');
    await expect(refresh).toHaveAttribute('title', /详情读取时间：.+/); await evidence('stale');

    const firstRead = await refresh.getAttribute('title');
    await page.clock.fastForward(2000); await refresh.focus(); await page.keyboard.press('Enter');
    await expect(refresh).not.toHaveAttribute('title', firstRead!); await expect(refresh).toBeEnabled();
    await expect(header).toContainText('待检查'); await expect(header).toContainText('已过期'); await evidence('refreshed-still-stale');

    const successfulRead = await refresh.getAttribute('title'), path = kind === 'instance' ? '**/api/database/instances/992' : '**/api/servers/992';
    const gate = createDeferred();
    await page.route(path, async (r) => { await gate.promise; await r.fulfill({ status: 500, body: '{}' }); });
    await page.clock.fastForward(2000); await refresh.click(); await expect(refresh).toBeDisabled();
    await expect(refresh).toHaveAttribute('title', successfulRead!); await evidence('loading');
    gate.resolve(); await expect(view.locator('.rd-actions').getByRole('alert')).toContainText('详情读取失败');
    await expect(refresh).toBeEnabled(); await expect(refresh).toHaveAttribute('title', successfulRead!);
    await expect(header).toContainText('待检查'); await expect(header).toContainText('已过期'); await evidence('detail-failed');
    await page.unroute(path);

    const freshAt = new Date(Date.parse(evaluatedAt) - 1000).toISOString();
    summaryMode = 'fresh'; summarySampleAt = Date.parse(freshAt); await refresh.click();
    await expect(refresh).toBeEnabled(); await expect(header).toContainText('采集正常');
    await expect(header).toContainText('最近有效样本'); await expect(header).not.toContainText('已过期'); await evidence('fresh');

    summaryMode = 'empty'; summarySampleAt = null; await refresh.click();
    await expect(refresh).toBeEnabled(); await expect(header).toContainText('待检查'); await expect(header).not.toContainText('最近有效样本'); await evidence('empty');

    await page.route(path, (r) => r.fulfill({ status: 403, body: '{}' })); await refresh.click();
    await expect(view).toContainText('无权读取'); await expect(summary).toHaveCount(0); await evidence('detail-forbidden');
    expect(errors).toEqual([]);
    await writeFile(`${output}/${kind}-${width}-fields.json`, JSON.stringify({ kind, width, height, sampledAt, evaluatedAt: serviceClock(), browserClockAt: evaluatedAt, freshAt, firstRead, successfulRead, source: 'HertzBeat monitoring summary & viewer contract; JWT -> live SQL actor -> resource detail' }, null, 2));
  });
}
