import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type preHandlerHookHandler } from 'fastify';
import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { createServer, type ViteDevServer } from '../../../../../frontend/node_modules/vite/dist/node/index.js';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { ActorContext } from '../../auth/actor-context.js';
import { validateObservation, type NormalizedObservation } from '../../contracts/metrics/index.js';
import { identify, sample } from '../../contracts/metrics/fixtures.js';
import { StudyWindowSchema } from '../../contracts/metrics/study.js';
import { effectiveIntervals, MaintenanceIntervals } from '../../maintenance-intervals.js';
import { registerMaintenanceRoutes } from '../../maintenance-routes.js';
import { createQueryMetricsTool } from '../../tools/ops/query_metrics.js';
import { registerMetricConfigurationRoutes } from '../config/routes.js';
import { createConfigurationRegistry } from '../config/registry.js';
import { MetricConfigurationService } from '../config/service.js';
import { stable } from '../packages/model.js';
import { metricKey, refKey, type Ref } from '../policy/model.js';
import { PolicyService } from '../policy/service.js';
import { admin, capabilities, MemoryPolicyStore, pin, testResources } from '../policy/test-support.js';
import { DEFAULT_TREND_RETENTION_MS } from '../retention.js';
import { registerMetricConsumerRoutes } from './routes.js';
import { MetricConsumerService, type ConsumerStore } from './service.js';
import { createMetricStudyService } from './study-routes.js';
import { STUDY_ROW_BUDGET } from './study.js';

const resource = { type: 'instance', id: 1 } as const;
const from = '2026-09-18T00:01:00.000Z';
const to = '2026-09-18T00:02:00.000Z';
const queryPath = '/api/metrics/query';
const maintenancePath = '/api/maintenance-windows/intervals/instance/1';
const replicationMetric = 'mysql.replication.behind_source_seconds';
const channel = 'fixture-primary';
const maintenanceName = '指标发布验收维护';
const [maintenanceInterval] = effectiveIntervals([{
  id: 'fixture-maintenance', revision: 1, name: maintenanceName, reason: '验证维护区间',
  resources: [resource], starts_at: from, ends_at: '2026-09-18T00:01:30.000Z',
  timezone: 'Asia/Shanghai', cancelled_at: null, changed_at: from, actor_id: admin.userId,
}]);

describe.skipIf(process.env.METRICS_BROWSER !== '1')('#1045 metrics rollout / Chromium and actual HTTP', () => {
  let app: ReturnType<typeof Fastify>, vite: ViteDevServer, browser: Browser;
  let base: string, web: string, service: MetricConsumerService, artifacts: string;
  let actor: ActorContext = admin;
  let failed = false;

  beforeAll(async () => {
    const registry = createConfigurationRegistry();
    const store = new MemoryPolicyStore();
    const policy = new PolicyService(store, registry, testResources, () => to);
    await policy.changeBinding(admin, resource, { expected_revision: 0, package: pin }, true);
    store.caps.set(refKey(resource), capabilities());

    const uptime = identify({
      ...sample('db.uptime_seconds'), resource_id: String(resource.id), observed_at: from, collected_at: from, stored_at: from,
    });
    const replication = identify<NormalizedObservation>({
      ...uptime,
      metric: { id: replicationMetric, semantic_version: '1.0.0' },
      dimensions: { channel },
      value: { encoding: 'float64', value: 7 },
      source: { ...uptime.source, metric_binding_id: 'fixture-replication-channel' },
      lineage: [{ id: 'raw-fixture-replication-channel', stage: 'raw' }],
    });
    const replicationDefinition = registry.list().flatMap(release => release.extensions)
      .find(definition => metricKey(definition) === metricKey(replication.metric))!;
    validateObservation(replication, replicationDefinition);

    const points = [uptime, replication];
    const pointsInWindow = (ref: Ref, start: string, end: string) => points.filter(point =>
      point.resource_type === ref.type && point.resource_id === String(ref.id)
      && Date.parse(point.observed_at) >= Date.parse(start) && Date.parse(point.observed_at) < Date.parse(end));
    const dimensions: ConsumerStore['dimensions'] = async (ref, definition, start, end) =>
      pointsInWindow(ref, start, end).filter(point => metricKey(point.metric) === metricKey(definition)).map(point => point.dimensions);
    const attempts = async () => [];
    service = new MetricConsumerService(policy, registry, {
      queryWindow: async (series, start, end) => {
        if (failed) throw new Error('fixture unavailable');
        return pointsInWindow({ type: series.resource_type, id: Number(series.resource_id) }, start, end)
          .filter(point => metricKey(point.metric) === metricKey(series.metric) && stable(point.dimensions) === stable(series.dimensions));
      },
      historyMetrics: async (ref, start, end) => pointsInWindow(ref, start, end).map(point => point.metric),
      inventory: async (type, id) => testResources.inventory({ type, id: Number(id) }),
      dimensions, historyDimensions: dimensions, attempts,
    }, () => to);

    const maintenance = new MaintenanceIntervals(() => { throw new Error('unexpected maintenance database access'); });
    vi.spyOn(maintenance, 'history').mockImplementation(async (reader, ref, start, end) => {
      await policy.assertAccess(reader, ref, false);
      const overlaps = refKey(ref) === refKey(resource) && Date.parse(start) < Date.parse(maintenanceInterval.effective_to)
        && Date.parse(end) > Date.parse(maintenanceInterval.effective_from);
      return { resource: ref, from: start, to: end,
        intervals: overlaps ? [{ ...maintenanceInterval, resources: [ref] }] : [], event_links: [] };
    });
    const configuration = new MetricConfigurationService(policy, registry, { reserve: async () => null, attempts }, {
      resolve: async () => { throw new Error('unexpected collector access'); },
    }, {
      inventory: testResources.inventory,
      evidence: async () => ({
        asset_enabled: true, global_enabled: true, in_flight: false,
        formal: { state: 'available', last_observed_at: uptime.observed_at, generation: 1 },
      }),
    });
    const study = createMetricStudyService(registry);
    vi.spyOn(study, 'catalog').mockImplementation(async (reader, input) => {
      const { resource: ref, ...window } = StudyWindowSchema.parse(input);
      await policy.assertAccess(reader, ref, false);
      return {
        resource: ref, window, metrics: [], snapshots: [],
        aggregation: { mode: 'durable_exact_hierarchy', tiers: ['5m', '1h', '1d'], max_rows: STUDY_ROW_BUDGET, max_days: 366,
          retention_ms: DEFAULT_TREND_RETENTION_MS },
        raw_max_days: 31,
      };
    });

    const verify: preHandlerHookHandler = async request => {
      (request as typeof request & { user: ActorContext }).user = actor;
    };
    app = Fastify();
    await registerMetricConsumerRoutes(app, verify, service, study);
    await registerMaintenanceRoutes(app, verify, maintenance);
    await registerMetricConfigurationRoutes(app, verify, configuration);
    base = await app.listen({ host: '127.0.0.1', port: 0 });
    vite = await createServer({
      configFile: false, envFile: false, root: fileURLToPath(new URL('../../../../../frontend', import.meta.url)),
      server: { host: '127.0.0.1', port: 0, proxy: { '/api': base } }, logLevel: 'error',
    });
    await vite.listen();
    web = `http://127.0.0.1:${(vite.httpServer!.address() as { port: number }).port}`;
    browser = await chromium.launch({ headless: true });
    artifacts = process.env.METRIC_TEST_ARTIFACT_DIR
      ? join(process.env.METRIC_TEST_ARTIFACT_DIR, 'slide-metric-consumers-evidence')
      : await mkdtemp(join(tmpdir(), 'slide-metric-consumers-evidence-'));
    await mkdir(artifacts, { recursive: true });
  }, 120000);

  afterAll(async () => {
    const errors: unknown[] = [];
    for (const service of [browser, vite, app]) {
      try { await service?.close(); }
      catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'Metrics browser fixture cleanup failed');
  });

  it('keeps the live API and Agent metric reducer aligned', async () => {
    const response = await fetch(`${base}${queryPath}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ resource, from, to }),
    });
    expect(response.status).toBe(200);
    const api = await response.json() as Awaited<ReturnType<MetricConsumerService['query']>>;
    const agent = await createQueryMetricsTool(service).handler({ instance_id: resource.id, from, to }, { actor: admin });
    expect(agent.success).toBe(true);
    expect(agent.data).toHaveProperty('metrics', api.metrics);
  });

  it.each([
    { width: 1440, height: 900 },
    { width: 1366, height: 768 },
    { width: 1920, height: 1080 },
  ])('$width×$height shows metric quality, retains cards on 503 and clears protected data on 403', async viewport => {
    actor = admin;
    failed = false;
    const page = await browser.newPage({ viewport, locale: 'zh-CN', timezoneId: 'Asia/Shanghai' });
    onTestFinished(() => page.close());
    const screenshot = (state: string) => page.screenshot({
      path: join(artifacts, `${viewport.width}x${viewport.height}-${state}.png`), fullPage: true,
    });
    // Mount the production component; the browser reads the registered Fastify routes.
    await page.clock.setFixedTime(new Date(to));
    await page.goto(`${web}/src/app/ui/components/semantic-metrics.ts`);
    await page.addScriptTag({ type: 'module', content: 'import "/src/app/styles.css";' });
    await page.addScriptTag({ type: 'module', url: `${web}/src/app/ui/components/semantic-metrics.ts` });
    await page.waitForFunction(() => !!(globalThis as any).customElements.get('semantic-metrics'));
    const [query, maintenance] = await Promise.all([
      page.waitForResponse(`**${queryPath}`),
      page.waitForResponse(response => new URL(response.url()).pathname === maintenancePath),
      page.evaluate(({ from, to, id }) => {
        const { document } = globalThis as any;
        const component = document.createElement('semantic-metrics');
        Object.assign(component, { resourceId: id, from, to });
        document.body.replaceChildren(component);
      }, { from, to, id: resource.id }),
    ]);
    expect(query.status()).toBe(200);
    expect(query.request().postDataJSON()).toMatchObject({ resource, from, to, view: 'all', history: true });
    const result = await query.json() as Awaited<ReturnType<MetricConsumerService['query']>>;
    expect(result.metrics.find(metric => metric.definition.id === replicationMetric)?.series).toMatchObject([{
      dimensions: { channel }, buckets: [{ value: { encoding: 'float64', value: 7 }, coverage: 1, quality: { status: 'good' } }],
    }]);
    expect(maintenance.status()).toBe(200);
    expect(await maintenance.json()).toMatchObject({ resource, from, to, intervals: [maintenanceInterval], event_links: [] });

    const metrics = page.locator('semantic-metrics');
    const readings = metrics.getByRole('region', { name: '窗口内最近可用值' });
    const uptimeCard = readings.locator('.latest-value').filter({ hasText: '数据库运行时长' });
    const replicaCard = readings.locator('.latest-value').filter({ hasText: `channel=${channel}` });
    const alert = metrics.getByRole('alert');
    const maintenanceHistory = metrics.getByRole('region', { name: '维护历史' });
    await browserExpect(uptimeCard.getByText('1 小时', { exact: true })).toBeVisible();
    await browserExpect(uptimeCard).not.toContainText('旧值，不代表当前健康。');
    await browserExpect(replicaCard.getByText('7 秒', { exact: true })).toBeVisible();
    await browserExpect(replicaCard.getByText('良好', { exact: true })).toBeVisible();
    await browserExpect(maintenanceHistory.getByText(maintenanceName, { exact: true })).toBeVisible();
    await browserExpect(metrics.getByRole('heading', { name: '资源采集情况' })).toBeVisible();
    await browserExpect(alert).toHaveCount(0);
    await screenshot('normal');

    failed = true;
    const [unavailable] = await Promise.all([
      page.waitForResponse(`**${queryPath}`),
      metrics.getByRole('button', { name: '刷新标准指标' }).click(),
    ]);
    expect(unavailable.status()).toBe(503);
    await browserExpect(alert).toContainText('指标查询服务暂不可用（503）');
    await browserExpect(alert).toContainText('保留同窗口');
    await browserExpect(uptimeCard.getByText('1 小时', { exact: true })).toBeVisible();
    await browserExpect(uptimeCard).toContainText('旧值，不代表当前健康。');
    await browserExpect(replicaCard.getByText('7 秒', { exact: true })).toBeVisible();
    await screenshot('retained');

    failed = false;
    actor = { ...admin, permissions: ['instance:view'], instanceScopes: {} };
    const [forbidden] = await Promise.all([
      page.waitForResponse(`**${queryPath}`),
      metrics.getByRole('button', { name: '重试主图指标' }).click(),
    ]);
    expect(forbidden.status()).toBe(403);
    await browserExpect(alert).toContainText('没有此资源的查看权限');
    await browserExpect(readings).toHaveCount(0);
    await browserExpect(metrics.getByRole('group', { name: '所选指标操作' })).toHaveCount(0);
    await browserExpect(maintenanceHistory.getByText(maintenanceName, { exact: true })).toHaveCount(0);
    await screenshot('forbidden');
  }, 60000);
});
