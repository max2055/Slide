import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdir, writeFile } from 'node:fs/promises';
import Fastify from 'fastify';
import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise';
import { chromium, expect as browserExpect, type Browser } from '@playwright/test';
import { createServer, type ViteDevServer } from '../../../../../frontend/node_modules/vite/dist/node/index.js';
import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import { dbConnection } from '../../db-connection.js';
import { MigrationRunner } from '../../migrations/runner.js';
import type { MigrationPool } from '../../migrations/types.js';
import { MysqlPolicyStore } from '../policy/store.js';
import { PolicyService } from '../policy/service.js';
import { registerMetricPolicyRoutes } from '../policy/routes.js';
import { MysqlMetricStorage } from '../storage.js';
import { admin, pin } from '../policy/test-support.js';
import { createConfigurationRegistry } from './registry.js';
import { MetricConfigurationService } from './service.js';
import { createTrialStore, registerMetricConfigurationRoutes } from './routes.js';
import { configurationReader } from './status-store.js';
import { configurationInventory } from './inventory.js';
import { TemplateBindingService } from '../templates/binding-service.js';
import { registerMetricTemplateRoutes } from '../templates/routes.js';
import { MySqlTemplateRepository } from '../templates/mysql-repository.js';
import { MetricTemplateService } from '../templates/service.js';
import { bindMySql } from '../packages/adapters.js';
import type { TemplatePin } from '../../contracts/metrics/templates.js';
import type { CollectorAccess } from '../scheduler/service.js';

const port = Number(process.env.METRICS_TEST_MYSQL_PORT);
describe.skipIf(!port)('configuration real HTTP / MySQL / browser', () => {
  const database = `max74_${process.pid}`;
  let root: Pool, pool: Pool, target: Pool, app: ReturnType<typeof Fastify>, vite: ViteDevServer, browser: Browser;
  let base: string, web: string;
  let remoteHasRows = true;
  let poolSpy: ReturnType<typeof vi.spyOn>;
  const registry = createConfigurationRegistry();
  const templateName = 'MySQL 指标配置验收';
  let templatePin: TemplatePin;
  const bindingPath = 'template-bindings/instance/1';
  const configurationPath = 'config/resources/instance/1';
  const settingsPath = '/settings/monitoring/metrics';
  const savedBindingPath = 'template-bindings/instance/2';
  const savedConfigurationPath = 'config/resources/instance/2';
  const targetRows = [{ Variable_name: 'Uptime', Value: '1000' }, { Variable_name: 'Queries', Value: '9007199254740993' }];
  const accessedTargets: number[] = [];
  const candidate = () => ({ expected_revision: 0, template_pins: [templatePin], group_id: 'fixture', overrides: {} });

  async function publishFixtureTemplate() {
    const repository = new MySqlTemplateRepository(pool);
    const templates = new MetricTemplateService(repository, registry);
    const template = await templates.create(admin, { name: templateName });
    const items = [];
    for (const id of ['db.uptime_seconds', 'mysql.queries.total']) {
      const { item } = await templates.selectMetric(admin, template.template_id,
        { package: pin, metric: { id, semantic_version: '1.0.0' } });
      items.push({ item_id: item.item_id, version: item.version });
    }
    const draft = (await repository.getDraft(template.template_id))!;
    const updated = await templates.updateDraft(admin, template.template_id, {
      expected_draft_revision: draft.revision,
      aggregate: { ...draft.aggregate, items: items.sort((a, b) => a.item_id.localeCompare(b.item_id)) },
    });
    const version = await templates.publish(admin, template.template_id, {
      expected_draft_revision: updated.revision, expected_revision: template.revision,
    });
    const current = (await repository.getTemplate(template.template_id))!;
    await templates.setCurrent(admin, template.template_id, { version: version.version, expected_revision: current.revision });
    return { template_id: template.template_id, version: version.version, content_hash: version.content_hash };
  }

  const auth = async (request: any) => { request.user = request.headers.authorization === 'Bearer readonly'
    ? { ...admin, permissions: ['metric:view', 'instance:view'], instanceScopes: { 1: 'read-only' } } : admin; };
  beforeAll(async () => {
    root = mysql.createPool({ host: '127.0.0.1', port, user: 'root', password: '' });
    await root.query(`CREATE DATABASE ${database}`);
    pool = mysql.createPool({ host: '127.0.0.1', port, user: 'root', password: '', database, connectionLimit: 12 });
    await new MigrationRunner(pool as unknown as MigrationPool).run();
    // Production readers use the disposable platform schema, including asset switches,
    // persisted attempts, source checks and publications. No scheduler or formal sample is seeded.
    poolSpy = vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool);
    vi.stubEnv('METRICS_COLLECTION_ENABLED', 'true');
    // The second resource uses the disposable MySQL server as a collection target.
    target = mysql.createPool({ host: '127.0.0.1', port, user: 'root', password: '', connectionLimit: 2 });
    const [[{ version }]] = await target.query<RowDataPacket[]>('SELECT VERSION() AS version');
    expect(version).toMatch(/^8\.4\./);
    await pool.execute(`INSERT INTO database_instances(id,name,host,port,username,password_encrypted,db_type,db_version,status)
      VALUES(1,'isolated flow target','flow.fixture.invalid',1,'fixture','','mysql','8.4','active'),
        (2,'disposable MySQL target','127.0.0.1',?,'root','','mysql',?,'active')`, [port, version]);
    const policy = new PolicyService(new MysqlPolicyStore(() => pool), registry, { exists: async ref => ref.id === 1 || ref.id === 2, inventory: configurationInventory });
    const access: CollectorAccess = { resolve: async ref => {
      accessedTargets.push(ref.id);
      return {
        resource: await configurationInventory(ref), credential_ref: 'credential:isolated-target',
        evidence: { counter: { bits: '64', start_at: new Date(Date.now() - 1000_000).toISOString() } },
        // The browser exercises a controlled uint64 and failure; instance 2
        // runs the real read-only MySQL collector on the disposable target.
        resolve: async () => ref.id === 2 ? bindMySql(target)
          : { method: 'sql', pool: { query: async () => [remoteHasRows ? targetRows : [], []] } },
      };
    } };
    const service = new MetricConfigurationService(policy, registry, createTrialStore(() => pool, registry), access,
      configurationReader(() => pool));
    templatePin = await publishFixtureTemplate();
    app = Fastify();
    await registerMetricPolicyRoutes(app, auth, policy, async actor => actor);
    await registerMetricConfigurationRoutes(app, auth, service);
    await registerMetricTemplateRoutes(app, auth, new TemplateBindingService({
      pool: () => pool, registry, access, reload: async actor => actor,
    }));
    base = await app.listen({ host: '127.0.0.1', port: 0 });
    const settingsFixture = {
      name: 'metric-settings-fixture',
      configureServer(server: ViteDevServer) {
        server.middlewares.use((request, _response, next) => {
          // Keep the fixture and its test permissions on product URL reloads.
          if (request.method === 'GET' && request.url?.split('?', 1)[0] === settingsPath) {
            request.url = '/e2e/fixtures/metrics-config.html?mode=settings';
          }
          next();
        });
      },
    };
    vite = await createServer({
      configFile: false, root: fileURLToPath(new URL('../../../../../frontend', import.meta.url)),
      server: { host: '127.0.0.1', port: 0, proxy: { '/api': base }, watch: null, hmr: false }, logLevel: 'error',
      plugins: [settingsFixture],
    });
    await vite.listen(); const address = vite.httpServer!.address() as { port: number }; web = `http://127.0.0.1:${address.port}`;
    browser = await chromium.launch({ headless: true });
  }, 120000);
  afterAll(async () => {
    await browser?.close(); await vite?.close(); await app?.close(); await target?.end(); await pool?.end();
    poolSpy?.mockRestore(); vi.unstubAllEnvs();
    if (root) { await root.query(`DROP DATABASE IF EXISTS ${database}`); await root.end(); }
  });
  const post = (path: string, body: unknown) => fetch(`${base}/api/metrics/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  async function okJson(response: Response) {
    expect(response.status, await response.clone().text()).toBe(200);
    return response.json();
  }
  const read = async (path: string) => okJson(await fetch(`${base}/api/metrics/${path}`));
  const postOk = async (path: string, body: unknown) => okJson(await post(path, body));
  async function expectNoFormalRows() {
    for (const table of ['metric_observations', 'metric_attempts', 'metric_publications', 'alerts', 'alert_events', 'notification_records']) {
      const [rows] = await pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM ${table}`);
      expect(Number(rows[0].n), table).toBe(0);
    }
  }
  it('reads real configuration evidence and recommendations before first binding', async () => {
    const response = await fetch(`${base}/api/metrics/config/resources/instance/1/status`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      binding: { state: 'unbound', application: 'unbound', published_revision: null, applied_revision: null },
      effective_enabled: { global_enabled: true, asset_enabled: true, enabled: false },
      collection: { state: 'disabled', last_success_at: null },
      formal_visibility: { state: 'unbound', source: 'none', last_observed_at: null, generation: null },
    });
    const recommendations = await fetch(`${base}/api/metrics/config/resources/instance/1/recommendations`);
    expect(recommendations.status).toBe(200);
    const { packages } = await recommendations.json() as any;
    expect(packages.some((p: any) => p.recommended && p.compatibility === 'compatible')).toBe(true);
  });
  it('saves a pinned disabled binding independently and requires a fresh MySQL trial to enable it', async () => {
    const saved = { ...candidate(), group_id: null, overrides: { enabled: 'disable' } };
    expect(await read(savedBindingPath)).toMatchObject({ source: 'unbound', revision: null });
    expect(await postOk(`${savedBindingPath}/preview`, saved)).toMatchObject({ executable: false, settings: { enabled: false } });
    const savedReceipt = 'api-config-disabled-trial';
    expect(await postOk(`${savedBindingPath}/trial`, { ...saved, receipt_id: savedReceipt }))
      .toMatchObject({ persisted: false, decision: 'disabled', receipt_id: savedReceipt, samples: [], attempts: [] });
    expect(await postOk(`${savedBindingPath}/apply`, { ...saved, receipt_id: savedReceipt, caller_key: 'api-config-disabled' }))
      .toMatchObject({ kind: 'committed', revision: 1 });
    const savedBinding = await read(savedBindingPath);
    expect(savedBinding).toMatchObject({
      source: 'template', revision: 1, template_pins: [templatePin], configuration: { overrides: { enabled: 'disable' } },
      application: { status: 'pending', applied_revision: null }, pending: { plan: { settings: { enabled: false } } },
    });
    expect(await read(`${savedConfigurationPath}/status`)).toMatchObject({
      binding: { state: 'bound', application: 'pending', published_revision: 1, applied_revision: null },
      effective_enabled: { global_enabled: true, asset_enabled: true, policy_enabled: false, enabled: false, source: 'resource' },
      collection: { state: 'disabled' },
    });
    expect(accessedTargets).toEqual([]);
    await expectNoFormalRows();

    const catalog = await (await fetch(`${base}/api/metrics/config/catalog`)).json() as any;
    expect(catalog.packages.length).toBeGreaterThan(4);
    expect((await post('policy/groups/fixture/publish', { expected_revision: 0, overrides: { interval_ms: { mode: 'set', value: 30000 } } })).status).toBe(200);
    const intent = candidate();
    const probe = await post(`${bindingPath}/probe`, intent);
    expect(probe.status, await probe.text()).toBe(200);
    const preview = await (await post(`${bindingPath}/preview`, intent)).json() as any;
    expect(preview).toMatchObject({ executable: true, settings: { interval_ms: 30000 } });
    const receipt_id = 'api-config-trial';
    expect(await postOk(`${bindingPath}/trial`, { ...intent, receipt_id })).toMatchObject({ persisted: false, receipt_id,
      samples: expect.arrayContaining([expect.objectContaining({ value: expect.anything(), quality: { status: 'good', reason: 'none' } })]),
    });
    await expectNoFormalRows();
    const results = await Promise.all(['api-config-first', 'api-config-second'].map(caller_key =>
      post(`${bindingPath}/apply`, { ...intent, receipt_id, caller_key })));
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    const binding = await (await fetch(`${base}/api/metrics/${bindingPath}`)).json() as any;
    expect(binding).toMatchObject({ template_pins: [templatePin], application: { status: 'pending', applied_revision: null } });
    const status = await (await fetch(`${base}/api/metrics/config/resources/instance/1/status`)).json() as any;
    expect(status).toMatchObject({
      binding: { state: 'bound', application: 'pending', published_revision: 1, applied_revision: null },
      effective_enabled: { enabled: true, global_enabled: true, asset_enabled: true, policy_enabled: true },
      collection: { state: 'pending', last_success_at: null, in_flight: false },
      formal_visibility: { state: 'pending', source: 'none', last_observed_at: null, generation: null, freshness: 'unknown' },
    });
    expect(status.coverage).toEqual(expect.arrayContaining([
      expect.objectContaining({ metric: { id: 'db.uptime_seconds', semantic_version: '1.0.0' }, state: 'covered' }),
    ]));
    expect(status.blockers).toEqual(expect.arrayContaining(['APPLICATION_PENDING', 'AWAITING_SAMPLE']));
    expect(await read(savedBindingPath)).toEqual(savedBinding);
    expect(await read(`${savedConfigurationPath}/status`)).toMatchObject({
      effective_enabled: { policy_enabled: false, enabled: false }, collection: { state: 'disabled' },
    });
    expect(new Set(accessedTargets)).toEqual(new Set([1]));
    await expectNoFormalRows();

    const enabled = { ...saved, expected_revision: 1, overrides: { enabled: 'enable' } };
    expect(await postOk(`${savedBindingPath}/preview`, enabled)).toMatchObject({ executable: false });
    const receipt = 'api-config-enable-saved';
    const beforeProbe = await post(`${savedBindingPath}/trial`, { ...enabled, receipt_id: receipt });
    expect(beforeProbe.status).toBe(422);
    expect(await beforeProbe.json()).toMatchObject({ error: 'TEMPLATE_BINDING_NOT_EXECUTABLE' });
    const disabledOnlyReceipt = 'api-config-disabled-at-current-revision';
    expect(await postOk(`${savedBindingPath}/trial`, { ...saved, expected_revision: 1, receipt_id: disabledOnlyReceipt }))
      .toMatchObject({ decision: 'disabled', receipt_id: disabledOnlyReceipt });
    expect(accessedTargets).not.toContain(2);

    await postOk(`${savedBindingPath}/probe`, enabled);
    expect(await postOk(`${savedBindingPath}/preview`, enabled)).toMatchObject({ executable: true });
    const reused = await post(`${savedBindingPath}/apply`, { ...enabled, receipt_id: disabledOnlyReceipt, caller_key: 'api-config-reuse-disabled' });
    expect(reused.status).toBe(422);
    expect(await reused.json()).toMatchObject({ error: 'TRANSACTION_RECEIPT_MISMATCH' });
    expect(await read(savedBindingPath)).toEqual(savedBinding);
    const freshTrial = await postOk(`${savedBindingPath}/trial`, { ...enabled, receipt_id: receipt });
    expect(freshTrial).toMatchObject({
      persisted: false, decision: 'attempted', receipt_id: receipt,
      samples: expect.arrayContaining(['db.uptime_seconds', 'mysql.queries.total'].map(id =>
        expect.objectContaining({ metric: { id, semantic_version: '1.0.0' }, value: expect.anything(),
          quality: { status: 'good', reason: 'none' } }))),
    });
    expect(freshTrial).toHaveProperty('samples.length', 2);
    expect(await postOk(`${savedBindingPath}/apply`, { ...enabled, receipt_id: receipt, caller_key: receipt }))
      .toMatchObject({ kind: 'committed', revision: 2 });
    expect(await read(savedBindingPath)).toMatchObject({ revision: 2, template_pins: [templatePin],
      configuration: { overrides: { enabled: 'enable' } }, pending: { plan: { settings: { enabled: true } } },
    });
    expect(await read(bindingPath)).toEqual(binding);

    const stop = { ...saved, expected_revision: 2, template_pins: [] };
    const stopReceipt = 'api-config-remove-pins';
    const accessCount = accessedTargets.length;
    expect(await postOk(`${savedBindingPath}/trial`, { ...stop, receipt_id: stopReceipt }))
      .toMatchObject({ decision: 'unsupported', receipt_id: stopReceipt, samples: [], attempts: [] });
    expect(await postOk(`${savedBindingPath}/apply`, { ...stop, receipt_id: stopReceipt, caller_key: stopReceipt }))
      .toMatchObject({ kind: 'committed', revision: 3 });
    expect(await read(savedBindingPath)).toMatchObject({ revision: 3, template_pins: [],
      application: { status: 'applied', applied_revision: 3 }, pending: { plan: { settings: { enabled: false } } },
    });
    expect(accessedTargets).toHaveLength(accessCount);
    await expectNoFormalRows();
  });
  it('reads persisted recent attempts only for the authorized resource, bounded to 20', async () => {
    const storage = new MysqlMetricStorage(pool);
    for (let i = 0; i < 23; i++) await storage.writeAttempt({ id: `formal:${i}`, resource_id: '1', binding_id: 'instance:1',
      collector_id: 'mysql-status', config_revision: 1, started_at: new Date().toISOString(), ended_at: new Date().toISOString(),
      status: 'failed', error: 'timeout', observation_ids: [] });
    await storage.writeAttempt({ id: 'other-resource', resource_id: '2', binding_id: 'instance:2', collector_id: 'private-collector',
      config_revision: 1, started_at: new Date().toISOString(), ended_at: new Date().toISOString(), status: 'failed', error: 'permission_denied', observation_ids: [] });
    const response = await fetch(`${base}/api/metrics/config/resources/instance/1/attempts`, { headers: { Authorization: 'Bearer readonly' } });
    expect(response.status).toBe(200);
    const attempts = await response.json() as any[];
    expect(attempts).toHaveLength(20);
    expect(attempts.every(a => a.binding_id === 'instance:1' && a.error === 'timeout')).toBe(true);
    expect(JSON.stringify(attempts)).not.toContain('private-collector');
    const denied = await fetch(`${base}/api/metrics/config/resources/instance/2/attempts`, { headers: { Authorization: 'Bearer readonly' } });
    expect(denied.status).toBe(403);
    for (const operation of ['status', 'recommendations']) {
      expect((await fetch(`${base}/api/metrics/config/resources/instance/2/${operation}`, { headers: { Authorization: 'Bearer readonly' } })).status).toBe(403);
    }
    const readonly = await fetch(`${base}/api/metrics/${bindingPath}/trial`, { method: 'POST',
      headers: { Authorization: 'Bearer readonly', 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...candidate(), expected_revision: 1, receipt_id: 'readonly-trial' }) });
    expect(readonly.status).toBe(403);
    expect((await post(`${configurationPath}/activate`, {})).status).toBe(404);
  });

  it('saves selected templates without enabling from the browser', async () => {
    await pool.query("DELETE FROM metric_policy_bindings WHERE resource_key = 'instance:1'");
    const accessCount = accessedTargets.length;
    const page = await browser.newPage();
    try {
      const principal = Buffer.from(JSON.stringify({ userId: admin.userId })).toString('base64url');
      await page.addInitScript(`localStorage.setItem('token', 'fixture.${principal}.fixture')`);
      await page.goto(`${web}/e2e/fixtures/metrics-config.html`);
      const selected = page.getByRole('checkbox', { name: `选择模板 ${templateName}` });
      await selected.check();
      await page.getByRole('checkbox', { name: '启用此资源采集', exact: true }).uncheck();
      expect(await pageAction(page, '检查配置', 'preview')).toMatchObject({ executable: false, settings: { enabled: false } });
      expect(await pageAction(page, '核对停用配置', 'trial')).toMatchObject({ decision: 'disabled', samples: [], attempts: [] });
      expect(await pageAction(page, '保存但不启用', 'apply')).toMatchObject({ kind: 'committed', revision: 1 });
      await browserExpect(page.getByText('采集已停用', { exact: true })).toBeVisible();
      await browserExpect(selected).toBeChecked();
      await page.getByRole('button', { name: '查看采集运行', exact: true }).click();
      const run = page.locator('app-dialog[title="采集运行"]');
      await browserExpect(run.getByRole('button', { name: '立即采集', exact: true })).toBeDisabled();
      expect(accessedTargets).toHaveLength(accessCount);
    } finally { await page.close(); }
  });

  it('checks, trials and applies a fixed template in desktop and compact viewports', async () => {
    const artifacts = join(process.env.METRIC_TEST_ARTIFACT_DIR ?? tmpdir(), 'slide-metric-config-ui-evidence');
    await mkdir(artifacts, { recursive: true });
    for (const width of [1440, 375]) {
      await pool.query("DELETE FROM metric_policy_bindings WHERE resource_key = 'instance:1'");
      // Store an existing policy and resource override through the same API as a disabled binding.
      const overrides = { timeout_ms: { mode: 'set', value: 4000 } };
      const saved = { ...candidate(), overrides: { ...overrides, enabled: 'disable' } };
      const receipt_id = `fixture-browser-disabled-${width}`;
      expect(await postOk(`${bindingPath}/trial`, { ...saved, receipt_id }))
        .toMatchObject({ decision: 'disabled', samples: [], attempts: [] });
      expect(await postOk(`${bindingPath}/apply`, { ...saved, receipt_id, caller_key: receipt_id }))
        .toMatchObject({ kind: 'committed', revision: 1 });
      const page = await browser.newPage({ viewport: { width, height: 1000 } });
      try {
        const principal = Buffer.from(JSON.stringify({ userId: admin.userId })).toString('base64url');
        await page.addInitScript(`localStorage.setItem('token', 'fixture.${principal}.fixture')`);
        await page.goto(`${web}/e2e/fixtures/metrics-config.html`);
        await browserExpect(page.getByRole('checkbox', { name: `选择模板 ${templateName}` })).toBeChecked();
        await page.getByRole('checkbox', { name: '启用此资源采集', exact: true }).check();
        const preview = await pageAction(page, '检查配置', 'preview');
        expect(preview).toMatchObject({ executable: true, settings: { interval_ms: 30000, timeout_ms: 4000 } });
        const trial = await pageAction(page, '试采', 'trial');
        expect(trial).toMatchObject({ trial: true, persisted: false, decision: 'attempted' });
        expect(trial.items).toHaveLength(2);
        expect(trial.items.every((item: any) => item.phases.read && item.phases.transform && item.phases.unit)).toBe(true);
        expect(trial.samples).toEqual(expect.arrayContaining([
          expect.objectContaining({ metric: { id: 'db.uptime_seconds', semantic_version: '1.0.0' } }),
          expect.objectContaining({ metric: { id: 'mysql.queries.total', semantic_version: '1.0.0' },
            value: { encoding: 'uint64', value: '9007199254740993' }, quality: { status: 'good', reason: 'none' } }),
        ]));
        await page.getByRole('button', { name: '查看试采结果', exact: true }).click();
        const trialResult = page.locator('template-trial-result-dialog');
        await browserExpect(trialResult.getByRole('dialog', { name: '试采结果', exact: true })).toBeVisible();
        await browserExpect(trialResult.getByRole('cell', { name: '9,007,199,254,740,993', exact: true })).toBeVisible();
        await trialResult.getByRole('button', { name: '关闭', exact: true }).click();
        await writeFile(join(artifacts, `trial-${width}.json`), JSON.stringify(trial, null, 2));
        expect(await pageAction(page, '应用并启用', 'apply')).toMatchObject({ kind: 'committed', revision: 2 });
        expect(await read(bindingPath)).toMatchObject({
          revision: 2, template_pins: [templatePin], configuration: { group_id: 'fixture', overrides: { ...overrides, enabled: 'enable' } },
        });
        await browserExpect(page.getByText('配置已提交', { exact: true })).toBeVisible();
        await browserExpect(page.getByText('配置已发布，等待应用', { exact: true })).toBeVisible();
        await browserExpect(page.getByText('首次正式样本', { exact: true })).toHaveCount(0);
        expect(await page.locator('body').innerText()).not.toContain('credential:isolated-target');
        const layout = await page.evaluate<{
          document: number; viewport: number; track: string | null; catalog?: number; catalogContent?: number;
        }>(`(() => {
          const stack = document.querySelector('metric-configuration')?.shadowRoot?.querySelector('.configuration-stack');
          const catalog = stack?.querySelector('.scroll[aria-label="模板列表"]');
          return { document: document.documentElement.scrollWidth, viewport: innerWidth,
            track: stack ? getComputedStyle(stack).gridTemplateColumns : null,
            catalog: catalog?.clientWidth, catalogContent: catalog?.scrollWidth };
        })()`);
        expect(layout.document, JSON.stringify(layout)).toBeLessThanOrEqual(layout.viewport);
        if (width === 375) expect(layout.catalogContent, JSON.stringify(layout)).toBeGreaterThan(layout.catalog!);
        await page.screenshot({ path: join(artifacts, `${width}.png`), fullPage: true });
      } finally { await page.close(); }
    }
    for (const table of ['metric_observations', 'metric_publications']) {
      const [rows] = await pool.query<any[]>(`SELECT COUNT(*) AS n FROM ${table}`);
      expect(Number(rows[0].n)).toBe(0);
    }

    const reader = await browser.newPage();
    try {
      await reader.addInitScript("localStorage.setItem('token', 'readonly')");
      await reader.goto(`${web}/e2e/fixtures/metrics-config.html`);
      await browserExpect(reader.getByText('只读：未获得此资源的管理权限。')).toBeVisible();
      await browserExpect(reader.getByRole('checkbox', { name: `选择模板 ${templateName}` })).toBeDisabled();
      await browserExpect(reader.getByRole('button', { name: '检查配置', exact: true })).toBeDisabled();
    } finally { await reader.close(); }

    const settings = await browser.newPage();
    try {
      await settings.goto(`${web}${settingsPath}?view=packages`);
      await browserExpect(settings.locator('metric-settings')).toBeVisible();
      await browserExpect(settings.locator('metric-settings').getByText('监控配置由监控系统管理')).toBeVisible();
      await browserExpect(settings.locator('template-library')).toHaveCount(0);
      await browserExpect(settings.locator('template-governance')).toHaveCount(0);
    } finally { await settings.close(); }
  }, 60000);

  async function pageAction(page: import('@playwright/test').Page, name: string, action: string) {
    const button = page.getByRole('button', { name, exact: true });
    await browserExpect(button, `The ${action} button must be ready`).toBeEnabled();
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url().endsWith(`/${bindingPath}/${action}`) && r.request().method() === 'POST', { timeout: 8_000 }),
      button.click({ timeout: 8_000 }),
    ]);
    expect(response.status(), await response.text()).toBe(200);
    return response.json();
  }

  it('keeps application disabled when template trial returns no valid samples', async () => {
    // Start with a bound resource and fresh capability evidence for this case.
    // The desktop acceptance case above may be run separately.
    await pool.query("DELETE FROM metric_policy_bindings WHERE resource_key = 'instance:1'");
    const intent = { ...candidate(), group_id: null };
    await postOk(`${bindingPath}/probe`, intent);
    const receipt_id = 'invalid-samples-fixture';
    await postOk(`${bindingPath}/trial`, { ...intent, receipt_id });
    expect(await postOk(`${bindingPath}/apply`, { ...intent, receipt_id, caller_key: 'invalid-samples-fixture' }))
      .toMatchObject({ kind: 'committed', revision: 1 });

    const bindingBefore = await read(bindingPath);
    const page = await browser.newPage();
    try {
      const principal = Buffer.from(JSON.stringify({ userId: admin.userId })).toString('base64url');
      await page.addInitScript(`localStorage.setItem('token', 'fixture.${principal}.fixture')`);
      await page.goto(`${web}/e2e/fixtures/metrics-config.html`, { waitUntil: 'domcontentloaded', timeout: 8_000 });
      await browserExpect(page.getByRole('checkbox', { name: `选择模板 ${templateName}` })).toBeChecked();
      await pageAction(page, '检查配置', 'preview');
      const complete = await pageAction(page, '试采', 'trial');
      expect(complete.samples).toHaveLength(2);
      await browserExpect(page.getByText('试采通过', { exact: false })).toBeVisible();
      await browserExpect(page.getByRole('button', { name: '应用并启用', exact: true })).toBeEnabled();
      remoteHasRows = false;
      await page.getByRole('button', { name: '查看检查结果', exact: true }).click();
      await pageAction(page, '重新检查配置', 'preview');
      const invalid = await pageAction(page, '开始试采', 'trial');
      expect(invalid.samples.some((sample: any) => sample.value !== null && sample.quality.status === 'good')).toBe(false);
      expect(invalid.receipt_id).toBe('');
      await browserExpect(page.getByText('试采未通过，请查看原因后重试', { exact: true })).toBeVisible();
      await browserExpect(page.getByRole('button', { name: '应用并启用', exact: true })).toHaveCount(0);
      expect(await read(bindingPath)).toEqual(bindingBefore);
    } finally { remoteHasRows = true; await page.close(); }
  }, 30000);
});
