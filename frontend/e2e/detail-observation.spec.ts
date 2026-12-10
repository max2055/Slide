import { test, expect, type Page } from '@playwright/test';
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
import { createConfigurationRegistry } from '../../apps/db-ops-api/src/metrics/config/registry.js';
import { builtinReleases, canonicalDefinitions } from '../../apps/db-ops-api/src/metrics/packages/builtins.js';
import { PolicyService } from '../../apps/db-ops-api/src/metrics/policy/service.js';
import { MysqlPolicyStore } from '../../apps/db-ops-api/src/metrics/policy/store.js';
import { MysqlMetricStorage } from '../../apps/db-ops-api/src/metrics/storage.js';
import { MysqlFormalMetricStore } from '../../apps/db-ops-api/src/metrics/rollout/formal-store.js';
import { RolloutControl } from '../../apps/db-ops-api/src/metrics/rollout/control.js';
import { MetricConsumerService } from '../../apps/db-ops-api/src/metrics/consumers/service.js';
import { registerMetricConsumerRoutes } from '../../apps/db-ops-api/src/metrics/consumers/routes.js';
import { identify, sample } from '../../apps/db-ops-api/src/contracts/metrics/fixtures.js';
import type { NormalizedObservation } from '../../apps/db-ops-api/src/contracts/metrics/index.js';

// Only an explicitly isolated MySQL fixture: no shared bindings, scheduler, SSH or model calls.
let app: ReturnType<typeof Fastify>, vite: Awaited<ReturnType<typeof createServer>>;
let admin: ReturnType<typeof mysql.createPool>, pool: typeof admin;
let url: string, token: string, control: RolloutControl;
const schema = `max165_time_${randomUUID().replaceAll('-', '')}`;
const output = 'test-results/detail-observation';
const sampledAt = new Date(Math.floor(Date.now() / 1000) * 1000 - 1000).toISOString();
// Controlled evaluation clock ages persisted evidence without waiting or recollecting it.
const evaluatedAt = new Date(Date.parse(sampledAt) + 600_000).toISOString();
const serviceClock = () => new Date(Date.parse(evaluatedAt) + 60_000).toISOString();
const releases = builtinReleases();
const releaseFor = (kind: string) => releases.find(r => r.package.id === (kind === 'instance' ? 'mysql-basic' : 'linux-host'))!;
const definitionFor = (kind: string) => canonicalDefinitions.find(d => d.id === (kind === 'instance' ? 'db.uptime_seconds' : 'host.filesystem.used_bytes'))!;
let uptime = 0;

test.beforeAll(async () => {
  if (!process.env.MAX163_TEST_MYSQL_PORT) throw new Error('MAX163_TEST_MYSQL_PORT must point to an isolated fixture');
  const options = { host: '127.0.0.1', port: Number(process.env.MAX163_TEST_MYSQL_PORT), user: 'root', password: process.env.MAX163_TEST_MYSQL_PASSWORD ?? '' };
  admin = mysql.createPool(options); await admin.query(`CREATE DATABASE ${schema}`);
  pool = mysql.createPool({ ...options, database: schema }); await new MigrationRunner(pool as any).run();
  await pool.query("INSERT INTO users (id,username,password_hash) VALUES (992,'max165-browser','no-login')");
  await pool.query("INSERT INTO user_roles (user_id,role_id) SELECT 992,id FROM roles WHERE name='admin'");
  await pool.query("INSERT INTO database_instances (id,name,db_type,host,port,username,password_encrypted,status) VALUES (992,'MAX-165 隔离 MySQL','mysql','fixture.invalid',3306,'fixture','unused','active')");
  await pool.query("INSERT INTO servers (id,host,port,label,os_type,credential_type,credential_encrypted,status) VALUES (992,'max165-host.invalid',22,'MAX-165 受控主机观测','Linux','password','unused','online')");
  const [status] = await pool.query("SHOW GLOBAL STATUS LIKE 'Uptime'"); uptime = Number((status as any[])[0].Value);
  const contexts = new ActorContextService(() => pool as any), secret = randomUUID();
  const actor = await contexts.loadActiveActor(992); token = signAccessToken(actor, secret);
  const registry = createConfigurationRegistry(), store = new MysqlMetricStorage(pool as any);
  const policies = new MysqlPolicyStore(() => pool as any);
  const resources = {
    exists: async () => true,
    inventory: (ref: { type: string; id: number }) => store.inventory(ref.type as any, String(ref.id)),
  };
  const policy = new PolicyService(policies, registry, resources, () => evaluatedAt);
  for (const kind of ['instance', 'server'] as const) {
    const attributes = kind === 'instance' ? { 'db.engine': 'mysql', 'db.version': '8.4' } : { 'os.family': 'linux' };
    await store.writeInventory({ type: kind, id: '992', attributes: Object.fromEntries(Object.entries(attributes).map(([key, value]) => [key, { value, observed_at: sampledAt, source: 'isolated-fixture' }])) });
    const release = releaseFor(kind), { id, version, digest } = release.package;
    await policy.changeBinding(actor, { type: kind, id: 992 }, { expected_revision: 0, package: { id, version, digest }, overrides: { max_rows: { mode: 'set', value: 1 } } }, true);
    const capabilities = release.package.collectors.flatMap(c => c.mappings.map(m => ({ resource_id: '992', metric: m.metric, method: c.method, status: 'supported' as const,
      basis: [{ kind: 'permission' as const, evidence: 'isolated-fixture' }], evaluated_at: sampledAt, valid_until: new Date(Date.parse(evaluatedAt) + 3600000).toISOString() })));
    await policies.reportCapabilities({ type: kind, id: 992 }, 1, capabilities, null);
  }
  control = new RolloutControl(pool as any, undefined, () => new Date(serviceClock()));
  const formal = new MysqlFormalMetricStore(pool as any);
  const service = new MetricConsumerService(policy, registry, {
    queryWindow: (...args) => formal.queryWindow(...args),
    latestObservations: (...args) => formal.latestObservations(...args),
    readObservationPage: (...args) => formal.readObservationPage(...args),
    inventory: (...args) => formal.inventory(...args),
    dimensions: (...args) => formal.dimensions(...args),
    attempts: async () => [],
  }, serviceClock);
  app = Fastify(); const verify = createVerifyToken(secret, contexts);
  await registerMetricConsumerRoutes(app, verify, service);
  app.get('/api/database/instances/:id', { preHandler: [verify, requirePermission('instance:view'), requireInstanceAccess('read-only')] }, async () => (await pool.query('SELECT id,name,db_type,host,port,status FROM database_instances WHERE id=992'))[0][0]);
  app.get('/api/servers/:id', { preHandler: [verify, requirePermission('servers:view')] }, async () => (await pool.query('SELECT id,host,label,status,os_type,port FROM servers WHERE id=992'))[0][0]);
  app.get('/api/servers/:id/instances', { preHandler: verify }, async () => ({ instances: [] }));
  app.get('/api/resources/:kind/:id/hertzbeat/metrics', async (_request, reply) => reply.code(404).send({ error: 'HERTZBEAT_NOT_BOUND' }));
  app.post('/api/resources/:kind/hertzbeat/monitoring-summary', async () => ({ items: [{ id: 992, source: 'slide' }] }));
  app.setNotFoundHandler(async (_request, reply) => reply.send({ items: [], records: [] }));
  const api = await app.listen({ host: '127.0.0.1', port: 0 });
  vite = await createServer({ root: resolve('.'), configFile: resolve('vite.config.js'), server: { host: '127.0.0.1', port: 0, strictPort: false, proxy: { '/api': { target: api }, '/__slide': { target: api } } } });
  await vite.listen(); url = `http://127.0.0.1:${(vite.httpServer!.address() as any).port}`;
  await mkdir(output, { recursive: true });
});
test.afterAll(async () => {
  await vite?.close(); await app?.close(); await pool?.end();
  if (admin) { await admin.query(`DROP DATABASE IF EXISTS ${schema}`); await admin.end(); }
});
async function seed(kind: 'instance' | 'server', at: string, reset = false, overrides: Partial<NormalizedObservation> = {}) {
  if (reset) {
    await pool.query('DELETE FROM metric_publications'); await pool.query('DELETE FROM metric_observations'); await pool.query('DELETE FROM metric_rollout');
  }
  const definition = definitionFor(kind), { id, version, digest } = releaseFor(kind).package;
  const observation = identify({ ...sample(definition.id), resource_id: '992', observed_at: at, collected_at: at, stored_at: null,
    ...(kind === 'instance' ? { value: { encoding: 'float64' as const, value: uptime } } : {}),
    versions: { ...sample(definition.id).versions, package_id: id, package_version: version },
    ...overrides,
  });
  const ticket = { source: 'semantic', generation: 1, revision: 1 };
  if (reset) { await control.initialize(observation, { source: 'semantic', read: 'semantic', package: { id, version, digest }, revision: 1 }); await control.applied(observation, ticket); }
  await control.publish(observation, definition, ticket);
  return observation;
}
async function capture(page: Page, name: string) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: `${output}/${name}.png`, animations: 'disabled' });
  const observed = page.locator('resource-metric-browser time:visible').first();
  if (await observed.count()) {
    await observed.locator('xpath=ancestor::tr').screenshot({ path: `${output}/${name}-observed.png`, animations: 'disabled' });
  }
}
for (const kind of ['instance', 'server'] as const) for (const [width, height] of [[1366, 768], [1440, 900]] as const) test(`${kind} observation and read states ${width}×${height}`, async ({ page }) => {
  await seed(kind, sampledAt, true);
  const errors: string[] = []; page.on('pageerror', e => errors.push(e.message));
  await page.clock.install({ time: Date.parse(evaluatedAt) });
  await page.setViewportSize({ width, height });
  await page.addInitScript(token => localStorage.setItem('token', token), token);
  await page.goto(`${url}/e2e/fixtures/detail-observation.html?kind=${kind}&tab=${kind === 'server' ? 'server-detail' : 'instance-detail'}&id=992`);
  const view = page.locator(kind === 'server' ? 'server-detail' : 'instance-detail-page');
  if (kind === 'instance') await view.evaluate((el: any) => { el.autoRefresh = false; el.stopAutoRefresh(); });
  await view.getByRole('tab', { name: '指标与趋势', exact: true }).click();
  const metrics = view.locator('resource-metric-browser');
  const refresh = view.locator('.rd-actions').getByRole('button', { name: '刷新', exact: true });
  const metricId = definitionFor(kind).id;
  const metricName = kind === 'instance' ? '数据库运行时长' : '文件系统已用空间';
  await metrics.getByRole('searchbox', { name: '搜索指标' }).fill(metricId);
  const metricRow = metrics.getByRole('row').filter({ has: page.getByText(metricName, { exact: true }) });
  const time = metricRow.locator('time');
  const evidence = (state: string) => capture(page, `${kind}-${state}-${width}`);
  await expect(time).toHaveAttribute('datetime', sampledAt);
  await expect(metricRow).toContainText('旧值'); await expect(refresh).toHaveAttribute('title', /详情读取时间：.+/);
  await evidence('stale');
  const firstRead = await refresh.getAttribute('title');
  await page.clock.fastForward(2000);
  await refresh.focus(); await page.keyboard.press('Enter');
  await expect(refresh).not.toHaveAttribute('title', firstRead!); await expect(refresh).toBeEnabled();
  await expect(time).toHaveAttribute('datetime', sampledAt); await expect(metricRow).toContainText('旧值');
  await evidence('refreshed-still-stale');
  const successfulRead = await refresh.getAttribute('title');
  const path = kind === 'instance' ? '**/api/database/instances/992' : '**/api/servers/992';
  let release!: () => void;
  await page.route(path, async route => { await new Promise<void>(resolve => release = resolve); await route.fulfill({ status: 500, body: '{}' }); });
  await page.clock.fastForward(2000); await refresh.click(); await expect(refresh).toBeDisabled();
  await expect(refresh).toHaveAttribute('title', successfulRead!); await evidence('loading');
  release(); await expect(view.locator('.rd-actions').getByRole('alert')).toContainText('详情读取失败'); await expect(refresh).toBeEnabled();
  await expect(refresh).toHaveAttribute('title', successfulRead!); await expect(time).toHaveAttribute('datetime', sampledAt);
  await evidence('detail-failed');
  await page.unroute(path);
  // New accepted evidence changes observed_at and freshness together; server values are controlled, not SSH acceptance.
  const freshAt = new Date(Date.parse(evaluatedAt) - 1000).toISOString(); await seed(kind, freshAt);
  const latest = page.waitForResponse(response => response.url().endsWith('/api/metrics/latest') && response.ok());
  await refresh.click();
  const result: Awaited<ReturnType<MetricConsumerService['latest']>> = await (await latest).json();
  expect(result.metrics.find(metric => metric.definition.id === metricId)?.series).toEqual([
    expect.objectContaining({ observed_at: freshAt, freshness: 'fresh' }),
  ]);
  await expect(refresh).toBeEnabled(); await expect(time).toHaveAttribute('datetime', freshAt);
  await expect(metricRow).not.toContainText(/旧值|时效待确认/); await evidence('fresh');
  await pool.query('DELETE FROM metric_publications');
  await refresh.click(); await expect(refresh).toBeEnabled(); await expect(time).toHaveCount(0);
  await expect(metricRow).toContainText('暂无采样'); await evidence('unknown');
  await page.route('**/api/metrics/latest', route => route.fulfill({ status: 403, body: '{}' }));
  await metrics.getByRole('button', { name: '刷新', exact: true }).click(); await expect(metrics.getByRole('alert')).toContainText('权限');
  await expect(metricRow).toHaveCount(0); await expect(metrics.locator('time')).toHaveCount(0);
  await evidence('metrics-forbidden');
  await page.unroute('**/api/metrics/latest');
  await page.route(path, route => route.fulfill({ status: 403, body: '{}' }));
  await refresh.click(); await expect(view).toContainText('无权读取'); await expect(metrics).toHaveCount(0);
  await evidence('detail-forbidden');
  expect(errors).toEqual([]);
  await writeFile(`${output}/${kind}-${width}-fields.json`, JSON.stringify({ kind, width, height, sampledAt, evaluatedAt: serviceClock(), browserClockAt: evaluatedAt, freshAt, firstRead, successfulRead,
    source: kind === 'instance' ? 'live isolated MySQL SHOW GLOBAL STATUS Uptime; controlled evaluation clock' : 'controlled filesystem normalized observation; no SSH',
    path: 'JWT -> live SQL actor -> production latest-metric consumer -> MySQL policy + formal publication store -> resource metric browser',
  }, null, 2));
});

test('MAX-719 reads exact old observation evidence outside the chart window', async ({ page }) => {
  const oldAt = new Date(Date.parse(evaluatedAt) - 2 * 3_600_000).toISOString();
  const definition = definitionFor('server');
  const fixture = sample(definition.id);
  const exactValue = { encoding: 'uint64' as const, value: '9007199254746993' };
  const old = await seed('server', oldAt, true, {
    value: exactValue, source: { ...fixture.source, attempt_id: 'same-time-original' },
  });
  await page.clock.install({ time: Date.parse(evaluatedAt) });
  await page.addInitScript(token => localStorage.setItem('token', token), token);
  await page.goto(`${url}/e2e/fixtures/detail-observation.html?kind=server&tab=server-detail&id=992`);
  const latestResponse = page.waitForResponse(r => r.url().endsWith('/api/metrics/latest') && r.ok());
  await page.locator('server-detail').getByRole('tab', { name: '指标与趋势', exact: true }).click();
  const latest = await (await latestResponse).json();
  expect(latest.metrics.find((metric: any) => metric.definition.id === definition.id).series[0])
    .toMatchObject({ observation_id: old.id, observed_at: oldAt, dimensions: old.dimensions, value: exactValue, freshness: 'stale' });

  const sameTime = await seed('server', oldAt, false, {
    value: exactValue, source: { ...fixture.source, attempt_id: 'same-time-other' },
  });
  expect(sameTime.id).not.toBe(old.id);
  const observations = '**/api/metrics/observations';
  const metrics = page.locator('resource-metric-browser');
  const openMetric = () => metrics.getByRole('button', { name: /^图形 · 文件系统已用空间/ }).click();
  await openMetric();
  const defaultRead = page.waitForResponse(r => r.url().endsWith('/api/metrics/observations') && r.ok());
  await metrics.getByRole('button', { name: '原始值', exact: true }).click();
  expect((await (await defaultRead).json()).observations).toEqual([]);
  const evidence = metrics.locator('.metric-evidence');
  await page.route(observations, route => route.fulfill({ status: 503, json: {} }));
  await evidence.getByText('原始值与来源', { exact: true }).click();
  await expect(evidence.getByRole('alert')).toContainText('采样来源服务暂不可用（503）');
  await page.unroute(observations);
  const exactRead = page.waitForResponse(r => r.url().endsWith('/api/metrics/observations') && r.ok());
  await evidence.getByRole('button', { name: '重试', exact: true }).click();
  const response = await exactRead;
  expect(response.request().postDataJSON()).toMatchObject({
    resource: { type: 'server', id: 992 }, metric: old.metric, dimensions: old.dimensions,
    from: oldAt, to: new Date(Date.parse(oldAt) + 1).toISOString(),
  });
  expect((await response.json()).observations.map((point: any) => point.id)).toEqual([old.id, sameTime.id].sort());
  await evidence.getByText('原始 JSON', { exact: true }).click();
  await expect(evidence.locator('pre')).toBeVisible();
  await expect(evidence.locator('pre')).toContainText('same-time-original');
  expect(JSON.parse((await evidence.locator('pre').textContent())!)).toMatchObject({
    metric: definition.id, semantic_version: definition.semantic_version, dimensions: old.dimensions,
    observation_id: old.id, observed_at: oldAt, unit: old.unit, value: exactValue,
    sources: [{ id: old.id, source: old.source, versions: old.versions }],
  });
  await expect(evidence.locator('pre')).not.toContainText('same-time-other');

  await metrics.getByRole('button', { name: '返回指标列表' }).click();
  await openMetric();
  await pool.query('DELETE FROM metric_publications WHERE observation_id=?', [old.id]);
  await evidence.getByText('原始值与来源', { exact: true }).click();
  await expect(evidence.getByRole('status')).toContainText('此正式观测的来源不可读');
  await expect(evidence.locator('pre')).not.toContainText(/sources|same-time-other/);
  await expect(evidence.locator('pre')).toContainText(old.id);
});
