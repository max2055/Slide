import { randomBytes } from 'node:crypto';
import Fastify from 'fastify';
import mysql, { type Pool } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { actorContextService, signAccessToken } from '../auth/actor-context.js';
import { createVerifyToken } from '../auth-middleware.js';
import { identify, sample } from '../contracts/metrics/fixtures.js';
import type { CollectionAttempt } from '../contracts/metrics/index.js';
import { dbConnection } from '../db-connection.js';
import { decodeBindingPayload, encodeTemplateAppliedPayload, encodeTemplatePendingPayload } from '../metrics/bindings/persistence-codec.js';
import { configurationInventory } from '../metrics/config/inventory.js';
import { createConfigurationRegistry } from '../metrics/config/registry.js';
import { registerMetricConfigurationRoutes } from '../metrics/config/routes.js';
import type { MetricConfigurationService } from '../metrics/config/service.js';
import { RolloutControl } from '../metrics/rollout/control.js';
import { MysqlMetricStorage } from '../metrics/storage.js';
import { MySqlTemplateRepository } from '../metrics/templates/mysql-repository.js';
import { MigrationRunner } from '../migrations/runner.js';
import type { MigrationPool } from '../migrations/types.js';
import type { ResourceOverviewItem, ResourceOverviewResult } from './resource-diagnostic-service.js';
import { clients, publishPostgresqlHealthFixture, registeredPostgresqlRelease, uptime } from './postgresql-health.test-support.js';
import { registerResourceRoutes } from './resource-routes.js';

const port = Number(process.env.METRICS_TEST_MYSQL_PORT);
const ref = { type: 'instance', id: 1 } as const;
const readerId = 73901;

describe.skipIf(!port)('MAX-739 health and configuration status over MySQL and HTTP', () => {
  const database = `max739_health_${process.pid}_${randomBytes(4).toString('hex')}`;
  let root: Pool, pool: Pool, app: ReturnType<typeof Fastify>;
  let poolSpy: ReturnType<typeof vi.spyOn>;
  let databaseCreated = false;
  let base: string, token: string;

  beforeAll(async () => {
    const options = { host: '127.0.0.1', port, user: 'root', password: process.env.METRICS_TEST_MYSQL_PASSWORD ?? '', timezone: 'Z' };
    root = mysql.createPool(options);
    await root.query(`CREATE DATABASE \`${database}\``);
    databaseCreated = true;
    pool = mysql.createPool({ ...options, database });
    await new MigrationRunner(pool as unknown as MigrationPool).run();
    poolSpy = vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool);
    vi.stubEnv('METRICS_COLLECTION_ENABLED', 'true');
    await pool.execute(`INSERT INTO database_instances
      (id, name, environment, db_type, db_version, host, port, username, password_encrypted, database_name, status, lifecycle_state)
      VALUES (1, 'MAX-739 PostgreSQL fixture', 'development', 'postgresql', '16.16',
        '127.0.0.1', 1, 'fixture', '', 'fixture', 'active', 'available')`);
    await pool.execute("INSERT INTO users (id, username, password_hash) VALUES (?, 'max739-reader', 'disabled-test-login')", [readerId]);
    await pool.execute("INSERT INTO roles (id, name) VALUES (?, 'max739-reader')", [readerId]);
    await pool.execute('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)', [readerId, readerId]);
    await pool.execute("INSERT INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE code IN ('instance:view', 'metric:view', 'alert:view')", [readerId]);
    await pool.execute("INSERT INTO instance_permissions (user_id, instance_id, access_level) VALUES (?, 1, 'read-only')", [readerId]);
    const secret = randomBytes(32).toString('hex');
    token = signAccessToken(await actorContextService.loadActiveActor(readerId), secret);
    const authorize = createVerifyToken(secret, actorContextService);
    app = Fastify();
    await registerResourceRoutes(app, authorize);
    await registerMetricConfigurationRoutes(app, authorize);
    base = await app.listen({ host: '127.0.0.1', port: 0 });
  }, 120_000);

  afterAll(async () => {
    try {
      await app?.close();
      await pool?.end();
      if (databaseCreated) await root.query(`DROP DATABASE \`${database}\``);
    } finally {
      poolSpy?.mockRestore();
      vi.unstubAllEnvs();
      await root?.end();
    }
  });

  async function read<Response>(route: string): Promise<Response> {
    const response = await fetch(base + route, { headers: { authorization: `Bearer ${token}` } });
    const body = await response.json();
    expect(response.status, route + JSON.stringify(body)).toBe(200);
    return body as Response;
  }

  it('keeps the applied failure and most recent success behind the pending revision and same-revision failures', async () => {
    const registry = createConfigurationRegistry();
    const release = registeredPostgresqlRelease(registry, 'diagnostics');
    const metrics = [uptime, clients];
    const inventory = await configurationInventory(ref);
    const observedAt = Date.now() - 20_000;
    const at = (offset: number) => new Date(observedAt + offset).toISOString();
    for (const attribute of Object.values(inventory.attributes)) attribute.observed_at = at(-200);
    const { binding, plan } = await publishPostgresqlHealthFixture(
      new MySqlTemplateRepository(pool), registry, release, inventory, metrics, at(-100),
    );
    const revision = 1;
    const catalog = registry.catalog(release);
    const ticket = { source: 'semantic', generation: 1, revision };
    const control = new RolloutControl(pool);
    const attemptId = 'max739-applied-success';
    const sampleIds = [];
    for (const id of metrics) {
      const definition = catalog.find(metric => metric.id === id)!;
      const point = sample(uptime);
      const observation = identify({ ...point, resource_id: '1',
        metric: { id, semantic_version: definition.semantic_version }, unit: definition.unit,
        observed_at: at(0), collected_at: at(0), stored_at: at(0),
        value: id === uptime ? { encoding: 'float64', value: 3600 } : { encoding: 'uint64', value: '3' },
        versions: { ...point.versions, package_id: release.id, package_version: release.version, config_revision: revision },
        source: { ...point.source, binding_id: 'instance:1', attempt_id: attemptId },
      });
      await control.initialize(observation, { source: 'semantic', read: 'semantic', revision, package: release });
      await control.applied(observation, ticket);
      await control.publish(observation, definition, ticket);
      sampleIds.push(observation.id);
    }
    const publishedAt = at(-100);
    const pending = decodeBindingPayload(encodeTemplatePendingPayload({
      binding, base_revision: 0, target_revision: revision, plan, resolution_identity: plan.identity, decided_at: publishedAt,
      operation_key: 'max739-apply', published_at: publishedAt, applied_revision: null,
      previous_resolution_identity: null, previous_effective: null,
    }));
    if (pending.kind !== 'template_pending') throw new Error('Expected the first template publication');
    const applied = decodeBindingPayload(encodeTemplateAppliedPayload(pending, {
      at: at(10), sample_ids: sampleIds, attempt_ids: [attemptId],
    }));
    if (applied.kind !== 'template_pending') throw new Error('Expected the applied template');
    const next = encodeTemplatePendingPayload({
      binding: { ...binding, revision: 2 }, base_revision: revision, target_revision: 2,
      plan: { ...plan, revision }, resolution_identity: plan.identity,
      decided_at: at(150), operation_key: 'max739-pending', published_at: at(150), applied_revision: revision,
      previous_resolution_identity: applied.application.resolution_identity, previous_effective: applied.effective,
    });
    await pool.execute("INSERT INTO metric_policy_bindings (resource_key, payload, capabilities) VALUES ('instance:1', ?, JSON_ARRAY())", [next]);

    const saveAttempt = async (id: string, config_revision: number, offset: number, status: 'failed' | 'succeeded') => {
      const attempt: CollectionAttempt = { id, resource_id: '1', binding_id: 'instance:1', collector_id: 'uptime',
        config_revision, status, started_at: at(offset), ended_at: at(offset + 10),
        error: status === 'failed' ? 'timeout' : null,
        observation_ids: status === 'succeeded' && config_revision === revision ? sampleIds : [] };
      await new MysqlMetricStorage(pool, () => new Date(at(offset + 10))).writeAttempt(attempt);
      return attempt;
    };
    const success = await saveAttempt(attemptId, revision, 0, 'succeeded');
    const failure = await saveAttempt('max739-applied-failure', revision, 100, 'failed');
    for (let n = 0; n < 20; n++) await saveAttempt(`max739-pending-${n}`, 2, 200 + n, 'succeeded');

    const configPath = '/api/metrics/config/resources/instance/1';
    const assertHealth = async (lastAttempt: CollectionAttempt) => {
      const config = await read<Awaited<ReturnType<MetricConfigurationService['status']>>>(`${configPath}/status`);
      const detail = (await read<{ item: ResourceOverviewItem }>('/api/resources/instance/1/overview')).item;
      const list = (await read<ResourceOverviewResult>('/api/resources/overview')).items[0];
      expect.soft(config.binding).toMatchObject({ published_revision: 2, applied_revision: revision, application: 'pending' });
      expect.soft(config.collection).toMatchObject({
        state: 'failed', last_attempt_at: lastAttempt.started_at, last_success_at: success.ended_at,
      });
      expect.soft(config.blockers).toEqual(expect.arrayContaining(['APPLICATION_PENDING', 'COLLECTION_FAILED']));
      for (const item of [detail, list]) {
        expect.soft(item).toMatchObject({ status: 'unknown', freshness: 'fresh', quality: 'good', gaps: ['COLLECTION_FAILED'] });
        expect.soft(item.observations).toEqual(expect.arrayContaining(
          metrics.map(metricId => expect.objectContaining({ metricId, value: expect.any(Number), quality: 'good' })),
        ));
      }
    };
    const history = await read<CollectionAttempt[]>(`${configPath}/attempts`);
    expect(history.map(attempt => attempt.config_revision)).toEqual(Array(20).fill(2));
    await assertHealth(failure);

    let latestFailure = failure;
    for (let n = 0; n < 20; n++) latestFailure = await saveAttempt(`max739-applied-${n}`, revision, 300 + n, 'failed');
    await assertHealth(latestFailure);
  });
});
