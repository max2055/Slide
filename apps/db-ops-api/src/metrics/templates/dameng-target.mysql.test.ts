/** MAX-738 independent review regression. Formal HTTP routes and real platform
 * transactions; only the driver sessions and fixture hostname lookup are synthetic. */
import { randomBytes, randomUUID } from 'node:crypto';
import { promises as dns } from 'node:dns';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify from 'fastify';
import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActorContextService, signAccessToken } from '../../auth/actor-context.js';
import { createVerifyToken } from '../../auth-middleware.js';
import { databaseService } from '../../database-service.js';
import { dbConnection, encryptData } from '../../db-connection.js';
import { MigrationRunner } from '../../migrations/runner.js';
import { registerHttpSecurity } from '../../security/http-security.js';
import { JobRegistry } from '../../workflows/job-registry.js';
import { MysqlWorkflowStore, WorkerRuntime } from '../../workflows/worker-runtime.js';
import { decodeBindingPayload } from '../bindings/persistence-codec.js';
import { createAssetCollectorAccess } from '../config/access.js';
import { createConfigurationRegistry } from '../config/registry.js';
import { MetricFormalization } from '../rollout/formalization.js';
import { MysqlFormalMetricStore } from '../rollout/formal-store.js';
import { MetricScheduler } from '../scheduler/service.js';
import { MysqlScheduleStore } from '../scheduler/store.js';
import { TemplateBindingService } from './binding-service.js';
import { MySqlTemplateRepository } from './mysql-repository.js';
import { registerMetricTemplateRoutes } from './routes.js';
import { MetricTemplateService } from './service.js';

const driver = vi.hoisted(() => ({
  versions: new Map<string, string>(),
  reads: [] as string[],
  statements: [] as string[],
}));
vi.mock('dmdb', () => ({
  default: {
    async getConnection({ connectString }: { connectString: string }) {
      const address = connectString.split(':')[0];
      const version = driver.versions.get(address);
      if (version === undefined) throw new Error('Unexpected fixture address');
      return {
        version,
        async execute(sql: string) {
          driver.statements.push(sql);
          if (sql === 'SELECT 1 FROM DUAL' || sql === 'SET TRANSACTION READ ONLY') return { rows: [[1]] };
          if (sql !== 'SELECT DATEDIFF(SECOND, START_TIME, SYSDATE) FROM V$INSTANCE') throw new Error('Unexpected fixture read');
          driver.reads.push(address);
          return { rows: [[120]] };
        },
        async close() {},
      };
    },
  },
}));
vi.mock('../../dameng-server-version.js', () => ({
  observeDamengServerVersions() {},
  getDamengServerVersion: (connection: { version: string }) => connection.version,
}));

const port = Number(process.env.METRICS_TEST_MYSQL_PORT);
const host = 'fixture-dameng.max738.invalid';
const first = '192.0.2.7';
const second = '192.0.2.8';
const options = { host, port: 5236, user: 'fixture', password: randomBytes(12).toString('hex'), db_type: 'dameng' };
const rootPath = '/api/metrics/template-bindings/instance/738';

describe.skipIf(!port)('MAX-738 Dameng endpoint identity through formal template routes', () => {
  const database = `max738_dameng_${randomBytes(8).toString('hex')}`;
  let root: Pool, pool: Pool, app: ReturnType<typeof Fastify>, token: string;
  let url: string;
  let pin: { template_id: string; version: number; content_hash: string };
  let selectedAddress = first;
  let afterDecision: (() => Promise<void>) | undefined;
  const registry = createConfigurationRegistry();

  async function connect(address: string, version = '8.1.3.62') {
    driver.versions.set(address, version);
    selectedAddress = address;
    expect(await databaseService.addConnection(738, 'MAX-738 fixture', options)).toBe(true);
  }

  async function call(route: string, fields: Record<string, unknown> = {}) {
    const response = await fetch(url + rootPath + '/' + route, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expected_revision: 0, template_pins: [pin], overrides: { enabled: 'enable' }, ...fields }),
    });
    return { status: response.status, data: await response.json() as Record<string, unknown> };
  }

  const savedEvidence = async () => (await pool.query<RowDataPacket[]>(
    'SELECT evidence_key,payload FROM metric_capability_evidence ORDER BY evidence_key'))[0];
  const savedReceipts = async () => (await pool.query<RowDataPacket[]>(
    'SELECT receipt_id FROM metric_policy_trial_receipts ORDER BY receipt_id'))[0].map(row => String(row.receipt_id));

  beforeAll(async () => {
    vi.stubEnv('ENCRYPTION_KEY', randomBytes(32).toString('hex'));
    const local = { host: '127.0.0.1', port, user: 'root', password: process.env.METRICS_TEST_MYSQL_PASSWORD ?? '' };
    root = mysql.createPool(local);
    await root.query(`CREATE DATABASE ${database}`);
    pool = mysql.createPool({ ...local, database, timezone: 'Z' });
    await new MigrationRunner(pool).run();
    vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool);
    await pool.execute("INSERT INTO users(id,username,password_hash) VALUES (738,'max738-admin','no-login')");
    await pool.execute("INSERT INTO user_roles(user_id,role_id) SELECT 738,id FROM roles WHERE name='admin'");
    await pool.execute(`INSERT INTO database_instances
      (id,name,db_type,host,port,username,password_encrypted,status,lifecycle_state)
      VALUES (738,'MAX-738 fixture','dameng',?,?,?,?,'active','available')`,
    [host, options.port, options.user, encryptData(options.password)]);
    const contexts = new ActorContextService(() => pool as never);
    const admin = await contexts.loadActiveActor(738);
    const secret = randomUUID();
    token = signAccessToken(admin, secret);

    const repository = new MySqlTemplateRepository(pool);
    const templates = new MetricTemplateService(repository, registry);
    const template = await templates.create(admin, { name: 'MAX-738 target identity' });
    const release = registry.list().map(entry => entry.package)
      .find(entry => entry.id === 'dameng-diagnostics' && entry.version === '1.2.0')!;
    const selected = await templates.selectMetric(admin, template.template_id, {
      package: { id: release.id, version: release.version, digest: release.digest },
      metric: { id: 'db.uptime_seconds', semantic_version: '1.0.0' },
    });
    const draft = (await repository.getDraft(template.template_id))!;
    await repository.updateDraft(template.template_id, draft.revision, {
      aggregate: { ...draft.aggregate, items: [{ item_id: selected.item.item_id, version: selected.item.version }] },
      updated_by: admin.userId, updated_at: new Date().toISOString(),
    });
    const updated = (await repository.getDraft(template.template_id))!;
    const published = await templates.publish(admin, template.template_id, {
      expected_draft_revision: updated.revision, expected_revision: template.revision,
    });
    const record = (await repository.getTemplate(template.template_id))!;
    await repository.updateTemplate(template.template_id, record.revision, { status: 'active', updated_at: new Date().toISOString() });
    const pinned = (await repository.getVersion(template.template_id, published.version))!;
    pin = { template_id: template.template_id, version: published.version, content_hash: pinned.content_hash };

    const access = createAssetCollectorAccess();
    const binding = new TemplateBindingService({
      pool: () => pool, registry,
      access: { resolve: async (...args) => {
        await afterDecision?.();
        return access.resolve(...args);
      } },
      reload: actor => contexts.revalidateActor(actor),
      reloadOn: (actor, executor) => contexts.revalidateActorOn(executor, actor),
    });
    app = Fastify();
    await registerHttpSecurity(app, { NODE_ENV: 'test' });
    await registerMetricTemplateRoutes(app, createVerifyToken(secret, contexts), binding);
    url = await app.listen({ host: '127.0.0.1', port: 0 });

    const lookup = dns.lookup;
    vi.spyOn(dns, 'lookup').mockImplementation(((name, lookupOptions) => name === host
      ? Promise.resolve([{ address: selectedAddress, family: 4 }])
      : lookup(name, lookupOptions)) as typeof dns.lookup);
  }, 120_000);

  beforeEach(async () => {
    await pool.query('DELETE FROM metric_capability_evidence');
    await pool.query('DELETE FROM metric_policy_trial_receipts');
    await pool.query('DELETE FROM metric_policy_bindings');
    await pool.query('UPDATE database_instances SET db_version = NULL WHERE id = 738');
    await connect(first);
    driver.reads.length = 0;
    driver.statements.length = 0;
  }, 30_000);

  afterEach(() => { afterDecision = undefined; });
  afterAll(async () => {
    try {
      await app?.close();
      await databaseService.removeConnection(738);
      await pool?.end();
      if (root) await root.query(`DROP DATABASE ${database}`);
    } finally {
      await root?.end();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  });

  it.each(['probe', 'trial'] as const)('rejects an in-request reconnect on /%s without samples, evidence or receipt', async route => {
    if (route === 'trial') expect((await call('probe')).status).toBe(200);
    const beforeEvidence = await savedEvidence();
    const beforeReceipts = await savedReceipts();
    driver.reads.length = 0;
    afterDecision = () => connect(second, '8.1.3.63');
    const result = await call(route, route === 'trial' ? { receipt_id: 'stale-trial' } : {});
    expect(result).toEqual({ status: 409, data: { error: 'TRANSACTION_DEPENDENCY_CHANGED' } });
    expect(driver.reads).toEqual([]);
    expect(await savedEvidence()).toEqual(beforeEvidence);
    expect(await savedReceipts()).toEqual(beforeReceipts);
  });

  it('publishes the first scheduled sample using the verified handshake when stored metadata differs', async () => {
    await pool.query("UPDATE database_instances SET db_version = '7.0' WHERE id = 738");
    expect((await call('probe')).status).toBe(200);
    expect(await call('trial', { receipt_id: 'verified-version' })).toMatchObject({
      status: 200, data: { receipt_id: 'verified-version', samples: [{ quality: { status: 'good' } }] },
    });
    expect(await call('apply', { receipt_id: 'verified-version', caller_key: 'verified-apply' }))
      .toMatchObject({ status: 200, data: { revision: 1 } });
    const formalization = new MetricFormalization(pool, registry);
    const scheduler = new MetricScheduler(new MysqlScheduleStore(pool, registry, 'production'), registry,
      createAssetCollectorAccess(true), Date.now, undefined, formalization);
    const jobs = new JobRegistry();
    scheduler.register(jobs);
    const worker = new WorkerRuntime(new MysqlWorkflowStore(() => pool as never), 'max738-dameng', 30);
    if (await scheduler.tick() === 0) {
      const [[schedule]] = await pool.query<RowDataPacket[]>('SELECT next_due_ms FROM metric_schedule WHERE resource_key = ?', ['instance:738']);
      await delay(Math.max(0, Number(schedule.next_due_ms) - Date.now()) + 25);
      expect(await scheduler.tick()).toBe(1);
    }
    // The queue compares a millisecond enqueue time against SQL NOW().
    // Wait for the first eligible claim without replaying a failed attempt.
    let outcome: Awaited<ReturnType<WorkerRuntime['runOnce']>> = 'idle';
    for (let index = 0; outcome === 'idle' && index < 20; index++) {
      outcome = await worker.runOnce((job, context) => jobs.execute(job, context));
      if (outcome === 'idle') await delay(100);
    }
    expect(outcome).toBe('completed');
    const [written] = await pool.query<RowDataPacket[]>(`SELECT id FROM metric_observations
      WHERE stage = 'normalized' AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.resource_id')) = '738'`);
    expect(written).toHaveLength(1);
    const ref = { type: 'instance' as const, id: 738 };
    await formalization.reconcile(ref, 1);
    const [sample] = await new MysqlFormalMetricStore(pool).latestObservations(ref, new Date().toISOString());
    expect(sample).toMatchObject({ metric: { id: 'db.uptime_seconds' }, unit: 's',
      id: written[0].id, quality: { status: 'good' }, versions: { config_revision: 1 } });
    expect(sample.value).not.toBeNull();
    expect(driver.reads).toEqual([first, first, first]);
  }, 20_000);

  it('refuses an unverifiable handshake despite a supported saved version', async () => {
    await pool.query("UPDATE database_instances SET db_version = '8.1.3.62' WHERE id = 738");
    await connect(first, '');
    expect(await call('preview')).toMatchObject({ status: 200, data: { executable: false } });
    expect(await call('probe')).toEqual({ status: 422, data: { error: 'TEMPLATE_BINDING_PROBE_FAILED' } });
    await expect(createAssetCollectorAccess(true).resolve({ type: 'instance', id: 738 })).rejects.toThrow('connection_error');
    expect(driver.reads).toEqual([]);
  });

  it.each([
    { path: 'remove all pins', keepPin: false, disconnect: false, decision: 'unsupported' },
    { path: 'save pinned configuration', keepPin: true, disconnect: true, decision: 'disabled' },
  ])('can $path with a disabled receipt and no target SQL', async ({ keepPin, disconnect, decision }) => {
    const scenario = keepPin ? 'disable-pinned' : 'disable-unpin';
    const initialReceipt = `${scenario}-initial`;
    expect((await call('probe')).status).toBe(200);
    expect((await call('trial', { receipt_id: initialReceipt })).status).toBe(200);
    expect(await call('apply', { receipt_id: initialReceipt, caller_key: initialReceipt }))
      .toMatchObject({ status: 200, data: { revision: 1 } });
    const beforeEvidence = await savedEvidence();
    driver.statements.length = 0;

    const disabled = { expected_revision: 1, template_pins: keepPin ? [pin] : [], overrides: { enabled: 'disable' } };
    expect(await call('preview', disabled)).toMatchObject({
      status: 200, data: { revision: 1, executable: false, settings: { enabled: false } },
    });
    expect(await call('trial', { ...disabled, receipt_id: scenario })).toMatchObject({
      status: 200, data: { decision, receipt_id: scenario, samples: [], attempts: [] },
    });
    expect(driver.statements).toEqual([]);
    if (disconnect) {
      await databaseService.removeConnection(738);
      await pool.execute('UPDATE database_instances SET host = ? WHERE id = 738', ['changed-dameng.max738.invalid']);
      expect(await call('apply', { ...disabled, receipt_id: scenario, caller_key: `${scenario}-changed-config` }))
        .toEqual({ status: 422, data: { error: 'TRANSACTION_RECEIPT_MISMATCH' } });
      await pool.execute('UPDATE database_instances SET host = ? WHERE id = 738', [host]);
    }
    expect(await call('apply', { ...disabled, receipt_id: scenario, caller_key: scenario }))
      .toMatchObject({ status: 200, data: { revision: 2 } });

    const [[row]] = await pool.query<RowDataPacket[]>(
      'SELECT payload FROM metric_policy_bindings WHERE resource_key = ?', ['instance:738']);
    expect(decodeBindingPayload(row.payload)).toMatchObject({
      kind: 'template_pending',
      binding: { revision: 2, template_pins: disabled.template_pins, overrides: disabled.overrides },
      pending: { plan: { settings: { enabled: false } } },
    });
    expect(driver.statements).toEqual([]);
    expect(await savedEvidence()).toEqual(beforeEvidence);
  });

  it('requires a fresh probe at a new address reporting the same version and rejects the old receipt', async () => {
    expect((await call('preview')).data.executable).toBe(false);
    expect((await call('probe')).status).toBe(200);
    const stable = await call('trial', { receipt_id: 'first-endpoint' });
    expect(stable.status).toBe(200);
    expect(stable.data).toMatchObject({
      receipt_id: 'first-endpoint',
      samples: [{ metric: { id: 'db.uptime_seconds' }, unit: 's', quality: { status: 'good' } }],
    });
    await connect(second);
    driver.reads.length = 0;
    expect((await call('preview')).data.executable).toBe(false);
    expect(await call('trial', { receipt_id: 'stale-evidence' })).toEqual({
      status: 422, data: { error: 'TEMPLATE_BINDING_NOT_EXECUTABLE' },
    });
    expect(driver.reads).toEqual([]);
    expect(await savedReceipts()).toEqual(['first-endpoint']);
    expect((await call('probe')).status).toBe(200);
    expect(await savedEvidence()).toHaveLength(2);
    const oldReceipt = await call('apply', { receipt_id: 'first-endpoint', caller_key: 'stale-apply' });
    expect(oldReceipt).toEqual({ status: 422, data: { error: 'TRANSACTION_RECEIPT_MISMATCH' } });
    expect((await pool.query<RowDataPacket[]>('SELECT resource_key FROM metric_policy_bindings'))[0]).toEqual([]);
    const fresh = await call('trial', { receipt_id: 'second-endpoint' });
    expect(fresh.status).toBe(200);
    expect(fresh.data.receipt_id).toBe('second-endpoint');
    expect(driver.reads).toEqual([second, second]);
    const applied = await call('apply', { receipt_id: 'second-endpoint', caller_key: 'current-apply' });
    expect(applied).toMatchObject({ status: 200, data: { revision: 1 } });

    await connect(first);
    expect((await call('preview', { expected_revision: 1 })).data.executable).toBe(false);
    expect((await call('probe', { expected_revision: 1 })).status).toBe(200);
    expect((await call('preview', { expected_revision: 1 })).data.executable).toBe(true);
  });
});
