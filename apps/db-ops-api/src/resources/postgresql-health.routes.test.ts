import Fastify from 'fastify';
import type { Pool } from 'mysql2/promise';
import { afterEach, expect, it, vi } from 'vitest';
import { sample, identify } from '../contracts/metrics/fixtures.js';
import type { CollectionAttempt, Resource } from '../contracts/metrics/index.js';
import {
  decodeBindingPayload, encodeTemplateAppliedPayload, encodeTemplatePendingPayload,
} from '../metrics/bindings/persistence-codec.js';
import { buildTemplateCollectionPlan } from '../metrics/bindings/plan.js';
import { resolveTemplateBinding } from '../metrics/bindings/resolve.js';
import { createConfigurationRegistry } from '../metrics/config/registry.js';
import { registerMetricConfigurationRoutes } from '../metrics/config/routes.js';
import { MetricConfigurationService } from '../metrics/config/service.js';
import { readRecentConfigurationAttempts } from '../metrics/config/status-store.js';
import { FormalObservationService } from '../metrics/consumers/observations.js';
import { MetricConsumerService } from '../metrics/consumers/service.js';
import { MemoryPolicyStore, admin, testResources } from '../metrics/policy/test-support.js';
import { PolicyService } from '../metrics/policy/service.js';
import { seriesHash } from '../metrics/storage.js';
import { InMemoryTemplateRepository } from '../metrics/templates/repository.js';
import { MetricTemplateService } from '../metrics/templates/service.js';
import { readPostgresqlHealth } from './postgresql-health.js';
import {
  ResourceDiagnosticService, sourceControlledObservations, type ResourceOverviewItem, type ResourceOverviewResult,
} from './resource-diagnostic-service.js';
import { registerResourceRoutes } from './resource-routes.js';
import type { Observation, ResourceDetail } from './types.js';

const ref = { type: 'instance', id: 1 } as const;
const uptime = 'db.uptime_seconds';
const clients = 'postgresql.connections.client_total';
const observedAt = '2026-11-25T07:10:14.167Z';
const at = (offset: number) => new Date(Date.parse(observedAt) + offset).toISOString();
const registry = createConfigurationRegistry();
const { id, version, digest } = registry.list().find(entry => entry.package.id === 'postgresql-diagnostics'
  && entry.package.version === '1.2.0')!.package;
const release = { id, version, digest };

afterEach(() => vi.useRealTimers());

async function fixture(options: {
  age?: number; clientAge?: number; uptimeInterval?: number; selected?: readonly string[]; missing?: 'all' | 'client'; pending?: boolean;
  clientRevision?: number; attempt?: 'failed' | 'partial' | 'cancelled'; attemptRevision?: number;
  alerts?: 'forbidden' | 'unavailable' | 'warning' | 'critical'; stopped?: boolean;
} = {}) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(at(options.age ?? 1_000)));
  const resource: ResourceDetail = { resource: ref, label: 'PostgreSQL', status: 'active',
    attributes: { dbType: 'postgresql', bindingState: options.stopped ? 'stopped' : 'bound', templateBound: !options.stopped } };
  const inventory: Resource = { ...ref, id: String(ref.id), attributes: {
    'db.engine': { value: 'postgresql', observed_at: at(-2_000), source: 'fixture' },
    'db.version': { value: '16.16', observed_at: at(-2_000), source: 'fixture' },
  } };
  const repository = new InMemoryTemplateRepository();
  const templates = new MetricTemplateService(repository, registry, { now: () => at(-1000) });
  const template = await templates.create(admin, { name: 'PostgreSQL health fixture' });
  const selected = options.selected ?? [uptime, clients];
  const items = await Promise.all(selected.map(metricId => templates.selectMetric(admin, template.template_id, {
    package: release, metric: { id: metricId, semantic_version: '1.0.0' },
  })));
  const draft = (await repository.getDraft(template.template_id))!;
  const updated = await templates.updateDraft(admin, template.template_id, {
    expected_draft_revision: draft.revision, aggregate: { ...draft.aggregate,
      items: items.map(({ item }) => ({ item_id: item.item_id, version: item.version,
        ...(item.canonical_metric.id === uptime && options.uptimeInterval ? { interval_ms: options.uptimeInterval } : {}),
      })).sort((a, b) => a.item_id.localeCompare(b.item_id)),
    },
  });
  const published = await templates.publish(admin, template.template_id, {
    expected_revision: template.revision, expected_draft_revision: updated.revision,
  });
  const binding = { resource: ref, revision: 1, package: null, group_id: null,
    overrides: {},
    template_pins: [{ template_id: template.template_id, version: published.version, content_hash: published.content_hash }] };
  const resolution = await resolveTemplateBinding({ ...binding, revision: 0 }, {
    resource: inventory, group: null, at: at(-1_000),
    capabilities: items.map(({ item }) => ({ resource_id: '1', metric: item.canonical_metric,
      method: 'sql', status: 'supported', evaluated_at: at(-2_000), valid_until: at(600_000),
      basis: [{ kind: 'permission', evidence: 'fixed_read_succeeded' }],
    })),
  }, repository, registry);
  if (resolution.kind !== 'template_resolution') throw new Error('Expected a template resolution');
  const plan = buildTemplateCollectionPlan(resolution);
  const bindings = plan.releases.flatMap(entry => entry.steps.flatMap(step => step.items.map(item => ({
    metric: item.canonical_metric, source: { kind: 'collector' as const, collector_id: step.collector_id },
    capability: item.capability, enabled: true, release: entry.release, interval_ms: item.interval_ms,
  }))));
  const points = bindings.filter(({ metric }) => options.missing !== 'all' && !(options.missing === 'client' && metric.id === clients))
    .map(({ metric, source }) => {
      const time = metric.id === clients && options.clientAge !== undefined ? at((options.age ?? 1_000) - options.clientAge) : observedAt;
      const point = sample(uptime);
      return identify({
        ...point, resource_id: String(ref.id), metric, observed_at: time, collected_at: time, stored_at: time,
        unit: metric.id === uptime ? 's' : 'count',
        value: metric.id === uptime ? { encoding: 'float64', value: 3600 } : { encoding: 'uint64', value: '3' },
        source: { binding_id: 'instance:1', metric_binding_id: metric.id, collector_id: source.collector_id, attempt_id: 'attempt-1' },
        versions: { ...point.versions, package_id: release.id, package_version: release.version,
          config_revision: metric.id === clients ? options.clientRevision ?? 1 : 1 },
      });
    });
  const attempts: CollectionAttempt[] = [{
    id: 'attempt-1', resource_id: '1', binding_id: 'instance:1', collector_id: bindings[0].source.collector_id,
    config_revision: 1, started_at: observedAt, ended_at: observedAt, status: 'succeeded',
    error: null, observation_ids: points.map(point => point.id),
  }];
  if (options.attempt) attempts.push({
    ...attempts[0], id: 'attempt-2', started_at: at(100), ended_at: at(200), config_revision: options.attemptRevision ?? 1,
    status: options.attempt, error: options.attempt === 'cancelled' ? 'cancelled' : 'timeout', observation_ids: [],
  });

  const pending = decodeBindingPayload(encodeTemplatePendingPayload({
    binding, base_revision: 0, target_revision: 1, plan, resolution_identity: plan.identity,
    decided_at: observedAt, operation_key: 'fixture-apply', published_at: observedAt,
    applied_revision: null, previous_resolution_identity: null, previous_effective: null,
  }));
  if (pending.kind !== 'template_pending') throw new Error('Expected a pending template');
  const applied = decodeBindingPayload(encodeTemplateAppliedPayload(pending, {
    at: observedAt, sample_ids: ['application-sample'], attempt_ids: ['attempt-1'],
  }));
  if (applied.kind !== 'template_pending') throw new Error('Expected an applied template');
  const payload = options.pending ? encodeTemplatePendingPayload({
    binding: { ...binding, revision: 2 }, base_revision: 1, target_revision: 2, plan: { ...plan, revision: 1 },
    resolution_identity: plan.identity, decided_at: at(100), operation_key: 'fixture-pending',
    published_at: at(100), applied_revision: 1, previous_resolution_identity: applied.application.resolution_identity,
    previous_effective: applied.effective,
  }) : applied.payload;

  const pool = { execute: async (sql: string, params: unknown[]) => {
    if (sql.includes('FROM metric_policy_bindings') && !sql.includes('FROM metric_publications')) return [[{ payload }]];
    if (sql.includes('FROM metric_attempts')) return [attempts.map(attempt => ({ payload: attempt }))];
    if (sql.includes('FROM metric_publications')) {
      const [hash, , , revision, to] = params;
      return [points.filter(point => seriesHash(point) === hash && point.versions.config_revision === revision
        && point.observed_at.replace('T', ' ').slice(0, 23) <= String(to)).map(point => ({ payload: point }))];
    }
    throw new Error('Unexpected storage call in health fixture');
  } } as unknown as Pool;
  const policy = new PolicyService(new MemoryPolicyStore(), registry, testResources);
  const consumer = new MetricConsumerService(policy, registry, {
    queryWindow: async series => points.filter(point => seriesHash(series) === seriesHash(point)),
    dimensions: async () => [{}], inventory: async () => inventory, attempts: async () => attempts,
  }, undefined, { read: async () => ({ revision: 1, settings: plan.settings, releases: [release], items: bindings }) });
  const observationService = new FormalObservationService(consumer);
  const diagnostic = new ResourceDiagnosticService({
    list: async () => [resource], detail: async () => resource, relations: async () => [],
    alerts: async () => {
      if (options.alerts === 'unavailable') throw new Error('fixture: alert store unavailable');
      return options.alerts === 'warning' || options.alerts === 'critical'
        ? [{ id: 1, level: options.alerts, status: 'active' }] : [];
    },
    semantic: (resource, actor) => consumer.query(actor, { resource, view: 'core' }),
    postgresqlHealth: (resource, now) => readPostgresqlHealth(pool, resource, now),
    observations: sourceControlledObservations(async () => 'semantic', async (resource, actor, options) => {
      const ids = options?.metricIds ?? ['cpu_usage', 'memory_usage', 'disk_usage', 'connections', 'qps', 'tps', 'slow_queries'];
      return Promise.all(ids.map(metricId => observationService.latest(actor, resource, metricId, { validForMs: 300_000, now: options?.now })));
    }),
  });
  const config = new MetricConfigurationService(policy, registry, {
    reserve: async () => null, attempts: resource => readRecentConfigurationAttempts(pool, resource),
  }, { resolve: async () => { throw new Error('unexpected collection'); } }, {
    inventory: async () => inventory,
    template: async () => ({ revision: options.pending ? 2 : 1, published_at: observedAt,
      application: { status: options.pending ? 'pending' : 'applied', applied_revision: 1 },
      settings: plan.settings, enabled_overridden: false,
      metrics: bindings.map(({ metric }) => ({ metric, enabled: true, decision: 'collect', capability: 'supported' })),
    }),
    evidence: async () => ({ global_enabled: true, asset_enabled: true, in_flight: false, formal: {
      state: options.missing === 'all' ? 'pending' : 'available', generation: null,
      last_observed_at: points.reduce<string | null>((latest, point) => latest && latest > point.observed_at ? latest : point.observed_at, null),
    } }),
  });
  const actor = options.alerts === 'forbidden' ? { ...admin, permissions: ['instance:view', 'metric:view'],
    instanceScopes: { 1: 'read-only' as const } } : admin;
  const app = Fastify();
  await registerResourceRoutes(app, async request => { (request as { user?: unknown }).user = actor; }, diagnostic);
  await registerMetricConfigurationRoutes(app, async request => { (request as { user?: unknown }).user = actor; }, config);
  const base = await app.listen({ host: '127.0.0.1', port: 0 });
  const read = async <Response>(path: string): Promise<Response> => {
    const response = await fetch(base + path);
    const body = await response.json();
    expect(response.status, path + JSON.stringify(body)).toBe(200);
    return body as Response;
  };
  const status = () => read<Awaited<ReturnType<MetricConfigurationService['status']>>>('/api/metrics/config/resources/instance/1/status');
  const overview = async () => {
    const detail = (await read<{ item: ResourceOverviewItem }>('/api/resources/instance/1/overview')).item;
    expect((await read<ResourceOverviewResult>('/api/resources/overview')).items[0]).toEqual(detail);
    return detail;
  };
  return { read, status, overview, close: () => app.close() };
}

it('MAX-739 reads both registered metrics and confirms healthy PostgreSQL on both overviews', async () => {
  const api = await fixture();
  try {
    const result = await api.read<{ observations: Observation[] }>(`/api/resources/instance/1/observations?metricIds=${uptime},${clients},connections`);
    expect(result.observations).toEqual([
      expect.objectContaining({ metricId: uptime, value: 3600, quality: 'good' }),
      expect.objectContaining({ metricId: clients, value: 3, quality: 'good' }),
      expect.objectContaining({ metricId: 'connections', value: null, reason: 'missing_observation' }),
    ]);
    expect((await api.status()).collection.state).toBe('succeeded');
    expect(await api.overview()).toMatchObject({ status: 'healthy', freshness: 'fresh', quality: 'good', gaps: [] });
  } finally {
    await api.close();
  }
});

it.each([
  { name: 'a template with only the uptime core item', options: { selected: [uptime] }, health: ['healthy', 'fresh', 'good'], gaps: [] },
  { name: 'a template without any core item', options: { selected: ['postgresql.connections.idle'] },
    health: ['unknown', 'missing', 'unknown'], gaps: ['CORE_METRICS_NOT_COVERED', 'OBSERVATIONS_EMPTY'] },
  { name: 'a template with connections but without uptime', options: { selected: [clients] },
    health: ['unknown', 'fresh', 'partial'], gaps: ['CORE_METRICS_NOT_COVERED'] },
  { name: 'all samples missing', options: { missing: 'all' }, health: ['unknown', 'missing', 'partial'], gaps: ['OBSERVATIONS_EMPTY'], blocker: 'AWAITING_SAMPLE' },
  { name: 'one core sample missing', options: { missing: 'client' }, health: ['unknown', 'fresh', 'partial'], gaps: ['OBSERVATIONS_INCOMPLETE'] },
  { name: 'the client sample belongs to another revision', options: { clientRevision: 2 }, health: ['unknown', 'fresh', 'partial'], gaps: ['OBSERVATIONS_INCOMPLETE'] },
  { name: 'both core samples past the template lifetime', options: { age: 121_000 }, health: ['unknown', 'stale', 'partial'], gaps: ['OBSERVATIONS_EXPIRED'], blocker: 'STALE_SAMPLE' },
  { name: 'only one core sample past the template lifetime', options: { clientAge: 121_000 }, health: ['unknown', 'stale', 'partial'], gaps: ['OBSERVATIONS_EXPIRED'] },
  { name: 'a younger sample expires before the older sample with its own cadence',
    options: { age: 200_000, uptimeInterval: 180_000, clientAge: 121_000 },
    health: ['unknown', 'stale', 'partial'], gaps: ['OBSERVATIONS_EXPIRED'] },
  { name: 'uptime remains valid past five minutes with a longer item cadence',
    options: { selected: [uptime], age: 320_000, uptimeInterval: 180_000 }, health: ['healthy', 'fresh', 'good'], gaps: [] },
  { name: 'a newer pending revision has a failed attempt', options: { pending: true, attempt: 'failed', attemptRevision: 2 },
    health: ['healthy', 'fresh', 'good'], gaps: [], blocker: 'APPLICATION_PENDING' },
  { name: 'the latest attempt on the applied revision failed', options: { attempt: 'failed' }, health: ['unknown', 'fresh', 'good'], gaps: ['COLLECTION_FAILED'], blocker: 'COLLECTION_FAILED' },
  { name: 'the latest attempt on the applied revision is partial', options: { attempt: 'partial' }, health: ['unknown', 'fresh', 'good'], gaps: ['COLLECTION_FAILED'], blocker: 'COLLECTION_FAILED' },
  { name: 'the latest attempt on the applied revision was cancelled', options: { attempt: 'cancelled' }, health: ['unknown', 'fresh', 'good'], gaps: ['COLLECTION_FAILED'], blocker: 'COLLECTION_FAILED' },
  { name: 'alerts are forbidden', options: { alerts: 'forbidden' }, health: ['unknown', 'fresh', 'good'], gaps: ['ALERTS_FORBIDDEN'] },
  { name: 'alerts are unavailable', options: { alerts: 'unavailable' }, health: ['unknown', 'fresh', 'good'], gaps: ['ALERTS_UNAVAILABLE'] },
  { name: 'a warning takes precedence over missing evidence', options: { alerts: 'warning', missing: 'all' }, health: ['warning', 'missing', 'partial'], gaps: ['OBSERVATIONS_EMPTY'] },
  { name: 'a critical alert takes precedence over collection failure', options: { alerts: 'critical', attempt: 'failed' },
    health: ['critical', 'fresh', 'good'], gaps: ['COLLECTION_FAILED'] },
  { name: 'stopped monitoring takes precedence over a critical alert', options: { alerts: 'critical', stopped: true },
    health: ['unknown', 'fresh', 'good'], gaps: [] },
] as const)('returns consistent PostgreSQL health for $name', async ({ options, health, gaps, ...scenario }) => {
  const api = await fixture(options);
  try {
    const [status, freshness, quality] = health;
    expect(await api.overview()).toMatchObject({ status, freshness, quality, gaps });
    if ('blocker' in scenario) expect((await api.status()).blockers).toContain(scenario.blocker);
  } finally {
    await api.close();
  }
});
