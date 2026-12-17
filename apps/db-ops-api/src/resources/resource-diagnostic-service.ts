import { actorContextService } from '../auth/actor-context.js';
import { hasPermission } from '../auth/require-permission.js';
import { PolicyError } from './policy-primitives.js';
import type { ActorContext } from '../auth/actor-context.js';
import { canReadResource, resourceService } from './resource-service.js';
import type { Observation, ResourceDetail, ResourceRef, ResourceRelation, ResourceType } from './types.js';
import { dbConnection } from '../db-connection.js';
import { instanceDatabaseService } from '../instance-database-service.js';
import { serverDatabaseService } from '../server-database-service.js';
import { networkDeviceDatabaseService } from '../network-devices/network-device-database-service.js';
import { publicInstanceDto, publicNetworkDeviceDto, publicServerDto } from '../security/public-dto.js';

import { readHertzBeatBindings } from '../monitoring/hertzbeat/bindings.js';
import type { ResourceMonitoringOverview } from '../monitoring/hertzbeat/contract.js';
import { managedDatabasesEnabled } from '../monitoring/hertzbeat/managed-bindings.js';
import { HertzBeatAccessChanged } from '../monitoring/hertzbeat/metrics.js';
import type { ResourceOverviewMonitoringReader } from '../monitoring/hertzbeat/monitoring-summary.js';
import { monitoringToolFailure, readInvestigationAlerts, readInvestigationMetrics } from '../monitoring/hertzbeat/investigation-monitoring.js';
import { readHertzBeatConnection } from '../monitoring/hertzbeat/transport.js';
import { hertzBeatRuntime } from '../monitoring/hertzbeat/runtime.js';

export interface PostgresqlHealthEvidence {
  value: Observation[];
  gaps: string[];
}

export interface ResourceDiagnosticDependencies {
  semantic?(ref: ResourceRef, actor: ActorContext): Promise<unknown>;
  postgresqlHealth?(ref: ResourceRef, now: Date): Promise<PostgresqlHealthEvidence>;
  list(actor: ActorContext, options?: { inventoryOnly?: boolean }): Promise<ResourceDetail[]>;
  detail(ref: ResourceRef, actor: ActorContext, options?: { inventoryOnly?: boolean }): Promise<ResourceDetail | null>;
  observations(ref: ResourceRef, actor: ActorContext, options?: { metricIds?: string[]; limit?: number; now?: Date }): Promise<Observation[]>;
  relations(ref: ResourceRef, actor: ActorContext): Promise<ResourceRelation[]>;
  alerts(ref: ResourceRef, actor: ActorContext, limit?: number): Promise<Array<Record<string, unknown>>>;
}

type ObservationReader = ResourceDiagnosticDependencies['observations'];
type OperationalSourceState = 'legacy' | 'semantic' | 'pending';

/** Resource views read only the accepted formal source. */
export function sourceControlledObservations(
  sourceState: (ref: ResourceRef) => Promise<OperationalSourceState>,
  formal: ObservationReader,
): ObservationReader {
  return async (ref,actor,options) => await sourceState(ref) === 'semantic' ? formal(ref,actor,options) : [];
}

export interface ResourceDiagnosticPack {
  semanticMetrics?: unknown;
  monitoring?: Awaited<ReturnType<typeof readInvestigationMetrics>>;
  schemaVersion: 1;
  subject: ResourceRef;
  collectedAt: string;
  resource: ResourceDetail;
  observations: Observation[];
  relations: ResourceRelation[];
  alerts: Array<Record<string, unknown>>;
  relatedEvidence: RelatedResourceEvidence[];
  gaps: Array<{ scope: string; code: string; metricId?: string }>;
  truncated: boolean;
}

export interface RelatedResourceEvidence {
  resource: ResourceDetail;
  monitoring?: Awaited<ReturnType<typeof readInvestigationMetrics>>;
  relations: ResourceRelation[];
  observations: Observation[];
  alerts: Array<Record<string, unknown>>;
  gaps: Array<{ scope: string; code: string; metricId?: string }>;
  /** Deterministic signal score used to order evidence for an Agent. */
  priority: number;
}

export interface ResourceListResult {
  truncated?: boolean;
  unavailableTypes?: ResourceType[];
  items: ResourceDetail[];
  collectedAt: string;
  dataQuality: 'complete' | 'partial' | 'empty';
}

export type ResourceFreshness = 'fresh' | 'stale' | 'missing';

export interface ResourceOverviewItem {
  resource: ResourceRef;
  label: string;
  status: string;
  attributes?: Record<string, unknown>;
  monitoring?: ResourceMonitoringOverview;
  observations?: Observation[];
  alertIds?: string[];
  alertSeverity?: string;
  alertsTruncated?: boolean;
  quality: Observation['quality'] | 'partial';
  freshness: ResourceFreshness;
  observedAt: string | null;
  unresolvedAlerts: number;
  relationCount: number;
  impactScope: ResourceRef[];
  gaps: string[];
}

export interface ResourceOverviewResult {
  unavailableTypes?: ResourceType[];
  truncated?: boolean;
  limit?: number;
  schemaVersion: 1;
  collectedAt: string;
  dataQuality: 'complete' | 'partial' | 'empty';
  summary: {
    total: number;
    byType: Record<ResourceType, number>;
    byStatus: Record<string, number>;
    fresh: number;
    stale: number;
    missing: number;
    unresolvedAlerts: number;
    impactedResources: number;
  };
  items: ResourceOverviewItem[];
}

export interface ResourceMetricAggregate {
  value: number | null;
  resourceCount: number;
  observedAt: string | null;
}

export interface ResourceMetricsSummaryResult {
  schemaVersion: 1;
  collectedAt: string;
  dataQuality: 'complete' | 'partial' | 'empty';
  scopes: Record<ResourceType, { metrics: Record<string, ResourceMetricAggregate> }>;
}

const unknownMonitoring: ResourceMonitoringOverview = {
  task: 'unknown', sample: 'unknown', sampleAt: null, alertCount: null, alertSeverity: null, alertId: null,
};

function overviewImpactScope(relations: ResourceRelation[], ref: ResourceRef, actor: ActorContext): ResourceRef[] {
  const key = (resource: ResourceRef) => `${resource.type}:${resource.id}`;
  const current = key(ref);
  const unique = new Map<string, ResourceRef>();
  for (const relation of relations) {
    const other = key(relation.source) === current ? relation.target : relation.source;
    if (key(other) !== current && canReadResource(actor, other)) unique.set(key(other), other);
  }
  return [...unique.values()].slice(0, 64);
}

const MAX_LIST_ITEMS = 500;
const MAX_OBSERVATIONS = 200;
const MAX_ALERTS = 100;
const MAX_RELATED_RESOURCES = 16;
const MAX_RELATED_OBSERVATIONS = 64;
const MAX_RELATED_ALERTS = 32;
const DEFAULT_PACK_BYTES = 256 * 1024;
const OVERVIEW_CONCURRENCY = 8;
const OBSERVATION_FRESHNESS_MS = 5 * 60_000;
const MYSQL_HEALTH_METRICS = ['db.uptime_seconds', 'mysql.processlist.count'];

function validateRef(ref: ResourceRef): void {
  if (!ref || !['instance', 'server', 'network_device'].includes(ref.type)
    || !Number.isSafeInteger(ref.id) || ref.id <= 0) throw new Error('RESOURCE_REF_INVALID');
}

function safeJsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function trimPack(pack: ResourceDiagnosticPack, maxBytes: number): ResourceDiagnosticPack {
  if (pack.semanticMetrics && Buffer.byteLength(JSON.stringify(pack.semanticMetrics)) > maxBytes / 2) {
    pack.semanticMetrics = { status: 'unknown', error: 'SEMANTIC_EVIDENCE_LIMIT', next_action: 'query_metrics for a narrower window' };
    pack.gaps.push({ scope: 'observation', code: 'SEMANTIC_EVIDENCE_LIMIT' }); pack.truncated = true;
  }
  if (safeJsonBytes(pack) <= maxBytes) return pack;
  pack.truncated = true;
  pack.gaps.push({ scope: 'diagnostic', code: 'EVIDENCE_PACK_TRUNCATED' });
  while (pack.alerts.length && safeJsonBytes(pack) > maxBytes) pack.alerts.pop();
  while (pack.observations.length && safeJsonBytes(pack) > maxBytes) pack.observations.pop();
  while (pack.relations.length && safeJsonBytes(pack) > maxBytes) pack.relations.pop();
  while (pack.relatedEvidence.length && safeJsonBytes(pack) > maxBytes) pack.relatedEvidence.pop();
  if (safeJsonBytes(pack) <= maxBytes) return pack;
  return {
    schemaVersion: 1,
    subject: pack.subject,
    collectedAt: pack.collectedAt,
    resource: pack.resource,
    observations: [],
    relations: [],
    alerts: [],
    relatedEvidence: [],
    gaps: [{ scope: 'diagnostic', code: 'EVIDENCE_PACK_TRUNCATED' }],
    truncated: true,
  };
}

function activeAlert(alert: Record<string, unknown>): boolean {
  const status = String(alert.status ?? alert.state ?? '').toLowerCase();
  if (alert.source === 'hertzbeat') return status === 'firing';
  return !['resolved', 'closed', 'recovered', 'cleared'].includes(status);
}

function evidencePriority(observations: Observation[], alerts: Array<Record<string, unknown>>): number {
  let score = alerts.filter(activeAlert).length * 100;
  for (const observation of observations) {
    const metric = observation.metricId.toLowerCase();
    if (/(drop|loss|discard|error|down|unreachable)/.test(metric)) score += 80;
    else if (/(cpu|memory|temperature|uptime)/.test(metric)) score += 40;
    else score += 20;
    if (observation.quality === 'degraded' || observation.quality === 'invalid') score += 60;
    else if (observation.quality === 'unknown' || observation.value === null) score += 10;
  }
  return score;
}

function observationGaps(observations: Observation[], scope: string): RelatedResourceEvidence['gaps'] {
  const gaps: RelatedResourceEvidence['gaps'] = [];
  for (const observation of observations) {
    if (observation.quality === 'unknown' || observation.value === null) {
      gaps.push({ scope, code: 'OBSERVATION_UNKNOWN', metricId: observation.metricId });
    } else if (observation.quality === 'degraded' || observation.quality === 'invalid') {
      gaps.push({ scope, code: 'OBSERVATION_DEGRADED', metricId: observation.metricId });
    }
  }
  if (!observations.length) gaps.push({ scope, code: 'OBSERVATIONS_EMPTY' });
  return gaps;
}

async function mapWithConcurrency<T, R>(
  values: readonly T[],
  concurrency: number,
  mapper: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < values.length) {
      const index = nextIndex++;
      results[index] = await mapper(values[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, () => worker()));
  return results;
}

function finiteDateMs(value: Date | null | undefined): number | null {
  if (!(value instanceof Date)) return null;
  const timestamp = value.getTime();
  return Number.isFinite(timestamp) ? timestamp : null;
}

function datedObservation(
  observations: Observation[],
  nowMs: number,
  order: 'oldest' | 'latest',
): { observation?: Observation; expired: boolean } {
  const dated = observations
    .filter((entry) => {
      const observedAtMs = finiteDateMs(entry.observedAt);
      return observedAtMs !== null && observedAtMs <= nowMs;
    })
    .sort((left, right) => finiteDateMs(right.observedAt)! - finiteDateMs(left.observedAt)!);
  const observation = order === 'oldest' ? dated.at(-1) : dated[0];
  if (!observation) return { expired: false };
  if (observation.validUntil === null || observation.validUntil === undefined) return { observation, expired: false };
  const validUntilMs = finiteDateMs(observation.validUntil);
  return { observation, expired: validUntilMs === null || validUntilMs <= nowMs };
}

/**
 * Only current, numeric observations are safe to put in a dashboard
 * aggregate. A null validUntil means the producer did not provide an
 * explicit expiry window; observedAt is still required so the result can be
 * ordered and future-dated samples cannot masquerade as current state.
 */
function isUsableMetricObservation(
  observation: Observation,
  nowMs: number,
): observation is Observation & { value: number; observedAt: Date } {
  if (observation.quality !== 'good' && observation.quality !== 'degraded') return false;
  if (observation.value == null || typeof observation.value !== 'number' || !Number.isFinite(observation.value)) return false;
  const observedAtMs = finiteDateMs(observation.observedAt);
  if (observedAtMs === null || observedAtMs > nowMs) return false;
  if (observation.validUntil !== null && observation.validUntil !== undefined) {
    const validUntilMs = finiteDateMs(observation.validUntil);
    if (validUntilMs === null || validUntilMs <= nowMs) return false;
  }
  return true;
}

export class ResourceDiagnosticService {
  constructor(
    private readonly dependencies: ResourceDiagnosticDependencies,
    private readonly options: { maxBytes?: number; reloadActor?: (actor: ActorContext) => Promise<ActorContext>; useHertzBeat?: () => boolean } = {},
  ) {}

  private async authorize(actor: ActorContext, refs: ResourceRef[] = []) {
    if (!this.options.reloadActor) return actor;
    const live = await this.options.reloadActor(actor);
    if (actor.permissions.some(p => !hasPermission(new Set(live.permissions), p))
      || refs.some(ref => !canReadResource(live, ref))) throw new PolicyError('POLICY_FORBIDDEN', 403);
    return live;
  }

  async listResources(actor: ActorContext): Promise<ResourceListResult> {
    actor = await this.authorize(actor);
    const inventory = await this.dependencies.list(actor) as ResourceDetail[] & { unavailableTypes?: ResourceType[] };
    const items = inventory.slice(0, MAX_LIST_ITEMS);
    await this.authorize(actor, items.map(item => item.resource));
    return {
      items,
      truncated: inventory.length >= MAX_LIST_ITEMS,
      unavailableTypes: inventory.unavailableTypes ?? [],
      collectedAt: new Date().toISOString(),
      dataQuality: inventory.unavailableTypes?.length || inventory.length >= MAX_LIST_ITEMS ? 'partial' : items.length ? 'complete' : 'empty',
    };
  }

  private async buildOverviewItem(resource: ResourceDetail, actor: ActorContext, now: Date): Promise<ResourceOverviewItem> {
    const gaps: string[] = [];
    const mysql = resource.resource.type === 'instance' && resource.attributes.dbType === 'mysql';
    const postgresql = resource.resource.type === 'instance' && resource.attributes.dbType === 'postgresql';
    const alertReadable = hasPermission(new Set(actor.permissions), 'alert:view');
    const readObservations = (metricIds?: string[]) => this.dependencies.observations(resource.resource, actor,
      metricIds ? { limit: metricIds.length, metricIds, now } : { limit: 32 })
        .then((value) => ({ value, error: false }))
        .catch(() => ({ value: [] as Observation[], error: true }));
    const [compatibility, mysqlHealth, postgresqlHealth, alertResult, relationResult] = await Promise.all([
      readObservations(),
      mysql ? readObservations(MYSQL_HEALTH_METRICS) : null,
      postgresql && this.dependencies.postgresqlHealth
        ? this.dependencies.postgresqlHealth(resource.resource, now)
            .then(evidence => ({ ...evidence, error: false }))
            .catch(() => ({ value: [] as Observation[], gaps: [] as string[], error: true }))
        : null,
      alertReadable
        ? this.dependencies.alerts(resource.resource, actor, MAX_ALERTS)
            .then((value) => ({ value, error: false }))
            .catch(() => ({ value: [] as Array<Record<string, unknown>>, error: true }))
        : Promise.resolve({ value: [] as Array<Record<string, unknown>>, error: false }),
      this.dependencies.relations(resource.resource, actor)
        .then((value) => ({ value, error: false }))
        .catch(() => ({ value: [] as ResourceRelation[], error: true })),
    ]);

    const engineHealth = mysqlHealth ?? postgresqlHealth;
    const observationResult = engineHealth ?? compatibility;
    if (postgresqlHealth) gaps.push(...postgresqlHealth.gaps);
    if (observationResult.error) gaps.push('OBSERVATIONS_UNAVAILABLE');
    if (engineHealth && compatibility.error) gaps.push('COMPATIBILITY_OBSERVATIONS_UNAVAILABLE');
    if (!alertReadable) gaps.push('ALERTS_FORBIDDEN');
    else if (alertResult.error) gaps.push('ALERTS_UNAVAILABLE');
    if (relationResult.error) gaps.push('RELATIONS_UNAVAILABLE');

    const indicators = mysql
      ? observationResult.value.filter(entry => MYSQL_HEALTH_METRICS.includes(entry.metricId))
      : observationResult.value;
    // The oldest required sample governs how long a healthy conclusion remains current.
    const { observation: observed, expired } = datedObservation(indicators, now.getTime(), engineHealth ? 'oldest' : 'latest');
    let observedAt = observed?.observedAt?.toISOString() ?? null;
    const formalStale = mysql && indicators.some(entry => entry.reason === 'stale_observation');
    const postgresqlExpired = postgresqlHealth && indicators.some(entry => entry.validUntil && entry.validUntil <= now);
    let freshness: ResourceFreshness = !observed
      ? 'missing'
      : !expired && !formalStale && !postgresqlExpired
          && (postgresqlHealth || now.getTime() - observed.observedAt!.getTime() <= OBSERVATION_FRESHNESS_MS)
        ? 'fresh'
        : 'stale';
    let semanticSupplemented = false;
    if (!postgresqlHealth && freshness === 'missing' && !observationResult.error && this.dependencies.semantic) {
      const semantic = await this.dependencies.semantic(resource.resource, actor).catch(() => null) as {
        metrics?: Array<{ series?: Array<{ buckets?: Array<{ observed_at?: string | null; freshness?: string; value?: unknown }> }> }>;
      } | null;
      const latestSemanticMs = (semantic?.metrics ?? [])
        .flatMap(metric => metric.series ?? [])
        .flatMap(series => series.buckets ?? [])
        .filter(bucket => bucket.value !== null && bucket.value !== undefined)
        .map(bucket => typeof bucket.observed_at === 'string' ? Date.parse(bucket.observed_at) : NaN)
        .filter(ms => Number.isFinite(ms) && ms <= now.getTime())
        .sort((a, b) => b - a)[0];
      if (latestSemanticMs !== undefined) {
        observedAt = new Date(latestSemanticMs).toISOString();
        freshness = now.getTime() - latestSemanticMs <= OBSERVATION_FRESHNESS_MS ? 'fresh' : 'stale';
        semanticSupplemented = true;
      }
    }
    if (freshness === 'missing') gaps.push('OBSERVATIONS_EMPTY');
    else if (freshness === 'stale') gaps.push(expired || postgresqlExpired ? 'OBSERVATIONS_EXPIRED' : 'OBSERVATIONS_STALE');
    if (postgresqlHealth && observed && indicators.some(entry => entry.reason === 'missing_observation')) {
      gaps.push('OBSERVATIONS_INCOMPLETE');
    }
    const futureObservation = indicators.some((entry) => {
      const observedAtMs = finiteDateMs(entry.observedAt);
      return observedAtMs !== null && observedAtMs > now.getTime();
    });
    if (futureObservation) gaps.push('OBSERVATIONS_FUTURE');
    const completeMysqlHealth = !mysql || MYSQL_HEALTH_METRICS.every(id => indicators.some(entry =>
      entry.metricId === id && entry.value !== null && Number.isFinite(entry.value) && entry.value >= 0));

    const quality = semanticSupplemented
      ? 'partial' as const
      : indicators.length === 0
        ? 'unknown' as const
        : indicators.some((entry) => entry.quality === 'invalid' || entry.quality === 'degraded')
          ? 'degraded' as const
          : !completeMysqlHealth || postgresqlHealth?.gaps.includes('CORE_METRICS_NOT_COVERED')
              || indicators.some((entry) => entry.quality === 'unknown' || entry.value === null)
            ? 'partial' as const
            : 'good' as const;
    const activeAlerts = [...new Map([...alertResult.value].reverse().filter(activeAlert).map((alert, index) => [String(alert.id ?? `${resource.resource.type}:${resource.resource.id}:unknown:${index}`), alert])).values()];
    const unresolvedAlerts = activeAlerts.length;
    if (alertResult.value.length >= MAX_ALERTS) gaps.push('ALERTS_TRUNCATED');
    if (observationResult.value.length >= 32) gaps.push('OBSERVATIONS_TRUNCATED');
    const severityOrder = ['p0', 'critical', 'error', 'warning', 'warn', 'info'];
    const alertSeverity = activeAlerts.map(alert => String(alert.level ?? alert.severity ?? 'info').toLowerCase()).sort((a, b) => (severityOrder.indexOf(a) < 0 ? 9 : severityOrder.indexOf(a)) - (severityOrder.indexOf(b) < 0 ? 9 : severityOrder.indexOf(b)))[0];
    const bindingState = typeof resource.attributes.bindingState === 'string' ? resource.attributes.bindingState : null;
    const bindingUnavailable = bindingState === 'unknown';
    if (bindingUnavailable) gaps.push('BINDING_STATE_UNAVAILABLE');
    const unboundOrStopped = resource.attributes.templateBound === false
      || bindingState === 'unbound'
      || bindingState === 'stopped';
    const pausedOrDisabled = (resource.resource.type === 'instance'
      && ['inactive', 'paused', 'disabled', 'pending_credentials'].includes(resource.status))
      || resource.attributes.collectionEnabled === false;
    const hasCriticalAlert = alertReadable && !alertResult.error && unresolvedAlerts > 0
      && (alertSeverity === 'p0' || alertSeverity === 'critical' || alertSeverity === 'error');
    const hasWarningAlert = alertReadable && !alertResult.error && unresolvedAlerts > 0
      && (alertSeverity === 'warning' || alertSeverity === 'warn');
    const allIndicatorsUsable = indicators.length > 0
      && indicators.every(entry => isUsableMetricObservation(entry, now.getTime()));

    // Unified 4-state Zabbix-aligned observation health model across all resource types:
    // Gate: unbound template, stopped/paused collection, or unreadable binding state -> unknown (待确认).
    // Active monitoring: critical (严重告警) > warning (警告) > healthy (正常) > unknown (待确认).
    // Never derive health from legacy inventory fields like servers.status or lastCheckAt.
    let status: 'healthy' | 'warning' | 'critical' | 'unknown' = 'unknown';
    if (unboundOrStopped || pausedOrDisabled || bindingUnavailable) {
      status = 'unknown';
    } else if (hasCriticalAlert) {
      status = 'critical';
    } else if (hasWarningAlert) {
      status = 'warning';
    } else if (
      !observationResult.error
      && !postgresqlHealth?.gaps.length
      && alertReadable
      && !alertResult.error
      && alertResult.value.length < MAX_ALERTS
      && freshness === 'fresh'
      && quality === 'good'
      && !futureObservation
      && allIndicatorsUsable
    ) {
      status = 'healthy';
    }
    const impactScope = overviewImpactScope(relationResult.value, resource.resource, actor);

    return {
      resource: resource.resource,
      label: resource.label,
      status,
      attributes: resource.attributes,
      observations: [...(engineHealth?.value ?? []), ...compatibility.value].slice(0, 32),
      alertIds: activeAlerts.map((alert, index) => String(alert.id ?? `${resource.resource.type}:${resource.resource.id}:unknown:${index}`)),
      alertSeverity,
      alertsTruncated: alertResult.value.length >= MAX_ALERTS,
      quality,
      freshness,
      observedAt,
      unresolvedAlerts,
      relationCount: relationResult.value.length,
      impactScope,
      gaps,
    } satisfies ResourceOverviewItem;
  }

  private async buildMonitoringOverviewItem(resource: ResourceDetail, actor: ActorContext,
    monitoring: ResourceMonitoringOverview = unknownMonitoring): Promise<ResourceOverviewItem> {
    const gaps: string[] = [];
    const relations = await this.dependencies.relations(resource.resource, actor).catch(() => {
      gaps.push('RELATIONS_UNAVAILABLE');
      return [];
    });
    if (monitoring.task === 'unbound') gaps.push('MONITORING_UNBOUND');
    else {
      if (monitoring.task === 'unknown') gaps.push('MONITORING_TASK_UNKNOWN');
      if (monitoring.sample === 'unknown') gaps.push('MONITORING_SAMPLE_UNKNOWN');
      if (monitoring.alertCount === null || monitoring.alertsPartial) gaps.push('MONITORING_ALERTS_UNCONFIRMED');
    }
    const alerts = monitoring.alertCount ?? 0;
    const critical = monitoring.alertSeverity === 'emergency' || monitoring.alertSeverity === 'critical';
    const confirmedClear = monitoring.alertCount === 0 && !monitoring.alertsPartial;
    const freshness = monitoring.sample === 'fresh' || monitoring.sample === 'stale' ? monitoring.sample : 'missing';
    return {
      resource: resource.resource, label: resource.label, attributes: resource.attributes, monitoring,
      status: alerts > 0 && critical ? 'critical' : alerts > 0 && monitoring.alertSeverity === 'warning' ? 'warning'
        : monitoring.task === 'up' && freshness === 'fresh' && confirmedClear ? 'healthy' : 'unknown',
      quality: freshness === 'missing' ? 'unknown' : 'good',
      freshness, observedAt: monitoring.sampleAt === null ? null : new Date(monitoring.sampleAt).toISOString(),
      unresolvedAlerts: alerts, relationCount: relations.length,
      impactScope: overviewImpactScope(relations, resource.resource, actor), gaps,
    };
  }

  async overviewItem(actor: ActorContext, ref: ResourceRef, now = new Date(), readMonitoring?: ResourceOverviewMonitoringReader):
  Promise<{ schemaVersion: 1; collectedAt: string; item: ResourceOverviewItem }> {
    validateRef(ref);
    actor = await this.authorize(actor, [ref]);
    if (!canReadResource(actor, ref)) throw new Error('RESOURCE_FORBIDDEN');
    const detail = await (readMonitoring
      ? this.dependencies.detail(ref, actor, { inventoryOnly: true })
      : this.dependencies.detail(ref, actor));
    if (!detail) throw new Error('RESOURCE_NOT_FOUND');
    const monitoring = readMonitoring && await readMonitoring(actor, [ref]).catch(() => new Map<string, ResourceMonitoringOverview>());
    const item = monitoring
      ? await this.buildMonitoringOverviewItem(detail, actor, monitoring.get(`${ref.type}:${ref.id}`))
      : await this.buildOverviewItem(detail, actor, now);
    await this.authorize(actor, [ref, ...item.impactScope]);
    return { schemaVersion: 1, collectedAt: now.toISOString(), item };
  }

  /**
   * Build one bounded, permission-filtered snapshot for the operations
   * dashboard. Every secondary lookup is best-effort: a missing observation,
   * alert query, or relation query becomes an explicit gap instead of making
   * the resource appear healthy or hiding the rest of the inventory.
   */
  async overview(actor: ActorContext, now = new Date(), readMonitoring?: ResourceOverviewMonitoringReader): Promise<ResourceOverviewResult> {
    actor = await this.authorize(actor);
    const inventory = await (readMonitoring ? this.dependencies.list(actor, { inventoryOnly: true }) : this.dependencies.list(actor)) as
      ResourceDetail[] & { unavailableTypes?: ResourceType[] };
    const resources = [...new Map(inventory.filter(item => canReadResource(actor, item.resource)).map(item => [`${item.resource.type}:${item.resource.id}`, item])).values()].slice(0, MAX_LIST_ITEMS);
    const monitoring = readMonitoring && await readMonitoring(actor, resources.map(item => item.resource))
      .catch(() => new Map<string, ResourceMonitoringOverview>());
    const items = await mapWithConcurrency(resources, OVERVIEW_CONCURRENCY, resource => monitoring
      ? this.buildMonitoringOverviewItem(resource, actor, monitoring.get(`${resource.resource.type}:${resource.resource.id}`))
      : this.buildOverviewItem(resource, actor, now));

    const byType: Record<ResourceType, number> = { instance: 0, server: 0, network_device: 0 };
    const byStatus: Record<string, number> = {};
    for (const item of items) {
      byType[item.resource.type] += 1;
      byStatus[item.status] = (byStatus[item.status] ?? 0) + 1;
    }
    await this.authorize(actor, [...items.map(item => item.resource), ...items.flatMap(item => item.impactScope)]);
    const unresolvedAlerts = monitoring
      ? items.reduce((total, item) => total + item.unresolvedAlerts, 0)
      : new Set(items.flatMap(item => item.alertIds)).size;
    const impactedResources = new Set(items.flatMap((item) => item.impactScope.map((ref) => `${ref.type}:${ref.id}`))).size;
    const hasGaps = items.some((item) => item.gaps.length > 0);
    return {
      schemaVersion: 1,
      collectedAt: now.toISOString(),
      dataQuality: inventory.unavailableTypes?.length || hasGaps || inventory.length >= MAX_LIST_ITEMS ? 'partial' : items.length === 0 ? 'empty' : 'complete',
      unavailableTypes: inventory.unavailableTypes ?? [],
      truncated: inventory.length >= MAX_LIST_ITEMS,
      limit: MAX_LIST_ITEMS,
      summary: {
        total: items.length,
        byType,
        byStatus,
        fresh: items.filter((item) => item.freshness === 'fresh').length,
        stale: items.filter((item) => item.freshness === 'stale').length,
        missing: items.filter((item) => item.freshness === 'missing').length,
        unresolvedAlerts,
        impactedResources,
      },
      items,
    };
  }

  async getObservations(actor: ActorContext, ref: ResourceRef, options: { metricIds?: string[]; limit?: number } = {}): Promise<Observation[]> {
    actor = await this.authorize(actor, [ref]);
    validateRef(ref);
    if (!canReadResource(actor, ref)) throw new Error('RESOURCE_FORBIDDEN');
    if (options.limit !== undefined && !Number.isSafeInteger(options.limit)) throw new Error('OBSERVATION_LIMIT_INVALID');
    const metricIds = options.metricIds?.filter((id) => /^[a-z][a-z0-9_.-]{0,127}$/.test(id)).slice(0, 32);
    if (options.metricIds && metricIds?.length !== options.metricIds.length) throw new Error('METRIC_ID_INVALID');
    const result = (await this.dependencies.observations(ref, actor, {
      metricIds,
      limit: Math.min(Math.max(options.limit ?? MAX_OBSERVATIONS, 1), MAX_OBSERVATIONS),
    })).slice(0, MAX_OBSERVATIONS);
    await this.authorize(actor, [ref]);
    return result;
  }

  async metricsSummary(actor: ActorContext, now = new Date()): Promise<ResourceMetricsSummaryResult> {
    actor = await this.authorize(actor);
    const resources = (await this.dependencies.list(actor)).slice(0, MAX_LIST_ITEMS);
    const metricIdsByType: Record<ResourceType, string[]> = {
      instance: ['cpu_usage', 'memory_usage', 'disk_usage', 'connections', 'qps'],
      server: ['cpu_usage', 'memory_usage', 'disk_usage', 'load_1min'],
      network_device: ['device_reachability', 'device_cpu_percent', 'device_memory_percent', 'device_temperature_celsius'],
    };
    const metricAliasesByType: Record<ResourceType, Record<string, string>> = {
      instance: {
        'mysql.threads.connected': 'connections',
        'postgresql.connections.total': 'connections',
        'oracle.sessions.total': 'connections',
      },
      server: {
        'linux.cpu.usage': 'cpu_usage',
        'linux.memory.usage': 'memory_usage',
        'linux.disk.usage-by-mount': 'disk_usage',
      },
      network_device: {},
    };
    const scopes = {
      instance: { metrics: {} as Record<string, ResourceMetricAggregate> },
      server: { metrics: {} as Record<string, ResourceMetricAggregate> },
      network_device: { metrics: {} as Record<string, ResourceMetricAggregate> },
    } satisfies ResourceMetricsSummaryResult['scopes'];
    for (const type of Object.keys(scopes) as ResourceType[]) {
      for (const metricId of metricIdsByType[type]) {
        scopes[type].metrics[metricId] = { value: null, resourceCount: 0, observedAt: null };
      }
    }

    type ResourceMetricSnapshot = {
      resource: ResourceDetail;
      latestByMetric: Map<string, Observation>;
      failed: boolean;
      hasQualityGap: boolean;
    };
    const nowMs = now.getTime();
    let hadFailure = false;
    let hadMissing = false;

    // Keep inventory fan-out bounded. Resolve each resource independently,
    // then aggregate in inventory order so equal timestamps are deterministic.
    const snapshots = await mapWithConcurrency(resources, OVERVIEW_CONCURRENCY, async (resource): Promise<ResourceMetricSnapshot> => {
      try {
        const result = await this.dependencies.observations(resource.resource, actor, { limit: 64 });
        if (!Array.isArray(result)) return { resource, latestByMetric: new Map(), failed: true, hasQualityGap: true };
        const allowed = new Set(metricIdsByType[resource.resource.type]);
        const aliases = metricAliasesByType[resource.resource.type];
        const latestByMetric = new Map<string, Observation>();
        let hasQualityGap = false;
        for (const observation of result) {
          if (!observation) continue;
          const summaryMetricId = allowed.has(observation.metricId)
            ? observation.metricId
            : aliases[observation.metricId];
          if (!summaryMetricId || !allowed.has(summaryMetricId)) continue;
          if (!isUsableMetricObservation(observation, nowMs)) {
            hasQualityGap = true;
            continue;
          }
          if (observation.quality === 'degraded') hasQualityGap = true;
          const previous = latestByMetric.get(summaryMetricId);
          const observedAtMs = observation.observedAt.getTime();
          if (
            !previous
            || observedAtMs > previous.observedAt!.getTime()
            || (observedAtMs === previous.observedAt!.getTime()
              && summaryMetricId === 'disk_usage'
              && previous.value !== null
              && observation.value > previous.value)
          ) {
            latestByMetric.set(summaryMetricId, observation);
          }
        }
        return { resource, latestByMetric, failed: false, hasQualityGap };
      } catch {
        return { resource, latestByMetric: new Map(), failed: true, hasQualityGap: true };
      }
    });

    for (const snapshot of snapshots) {
      const type = snapshot.resource.resource.type;
      if (snapshot.failed) {
        hadFailure = true;
        hadMissing = true;
        continue;
      }
      if (snapshot.hasQualityGap) hadMissing = true;
      for (const metricId of metricIdsByType[type]) {
        const observation = snapshot.latestByMetric.get(metricId);
        if (!observation) {
          hadMissing = true;
          continue;
        }
        const current = scopes[type].metrics[metricId];
        const observedAtMs = observation.observedAt!.getTime();
        const observedAt = observation.observedAt!.toISOString();

        // Reachability is a state signal. Averaging 0 and 1 across devices
        // would produce a percentage that does not describe any actual state.
        if (metricId === 'device_reachability') {
          const currentObservedAtMs = current.observedAt ? Date.parse(current.observedAt) : null;
          if (current.resourceCount === 0 || currentObservedAtMs === null || observedAtMs > currentObservedAtMs) {
            current.value = observation.value;
            current.observedAt = observedAt;
          }
          current.resourceCount += 1;
          continue;
        }

        const isCountMetric = metricId === 'connections' || metricId === 'qps';
        if (current.resourceCount === 0 || current.value === null) {
          current.value = observation.value;
        } else {
          current.value = isCountMetric
            ? current.value + observation.value
            : ((current.value * current.resourceCount) + observation.value) / (current.resourceCount + 1);
        }
        current.resourceCount += 1;
        if (!current.observedAt || observedAtMs > Date.parse(current.observedAt)) current.observedAt = observedAt;
      }
    }
    await this.authorize(actor, resources.map(item => item.resource));
    const hasValues = Object.values(scopes).some((scope) => Object.values(scope.metrics).some((metric) => metric.resourceCount > 0));
    return {
      schemaVersion: 1,
      collectedAt: now.toISOString(),
      dataQuality: !resources.length ? 'empty' : !hasValues || hadFailure || hadMissing ? 'partial' : 'complete',
      scopes,
    };
  }

  async getRelations(actor: ActorContext, ref: ResourceRef): Promise<ResourceRelation[]> {
    actor = await this.authorize(actor, [ref]);
    validateRef(ref);
    if (!canReadResource(actor, ref)) throw new Error('RESOURCE_FORBIDDEN');
    const result = (await this.dependencies.relations(ref, actor)).slice(0, 128);
    await this.authorize(actor, [ref]);
    return result;
  }

  async diagnose(actor: ActorContext, ref: ResourceRef): Promise<ResourceDiagnosticPack> {
    actor = await this.authorize(actor, [ref]);
    validateRef(ref);
    if (!canReadResource(actor, ref)) throw new Error('RESOURCE_FORBIDDEN');
    const collectedAt = new Date().toISOString();
    const useHertzBeat = this.options.useHertzBeat?.() === true;
    const readDetail = async (target: ResourceRef) => {
      const detail = await this.dependencies.detail(target, actor, useHertzBeat ? { inventoryOnly: true } : undefined);
      if (!detail || !useHertzBeat) return detail;
      const { healthStatus, lastCheckAt, collectionEnabled, ...attributes } = detail.attributes;
      return { ...detail, status: 'unknown', attributes };
    };
    const resource = await readDetail(ref);
    if (!resource) throw new Error('RESOURCE_NOT_FOUND');
    const alertReadable = hasPermission(new Set(actor.permissions), 'alert:view');
    const readObservations = async (target: ResourceRef, limit: number) => {
      if (!useHertzBeat) return { rows: await this.dependencies.observations(target, actor, { limit }), issue: null, monitoring: undefined };
      try {
        const data = await readInvestigationMetrics(actor, target, { limit });
        const rows = mapInvestigationMetricsToObservations(target, data);
        return { rows, issue: data.status === 'available' ? null : 'HERTZBEAT_SAMPLES_PARTIAL', monitoring: data };
      } catch (error) { return { rows: [], issue: monitoringToolFailure(error).errorCode, monitoring: undefined }; }
    };
    const readAlerts = async (target: ResourceRef, limit: number) => {
      if (!alertReadable) return { rows: [], issue: 'ALERTS_FORBIDDEN' };
      if (!useHertzBeat) return { rows: await this.dependencies.alerts(target, actor, limit), issue: null };
      try {
        const data = await readInvestigationAlerts(actor, { resource: target, limit });
        return { rows: data.alerts, issue: data.truncated || data.partial ? 'HERTZBEAT_ALERTS_PARTIAL' : null };
      } catch (error) { return { rows: [], issue: monitoringToolFailure(error).errorCode }; }
    };
    const [observations, relations, alerts] = await Promise.all([
      readObservations(ref, MAX_OBSERVATIONS),
      this.dependencies.relations(ref, actor),
      readAlerts(ref, MAX_ALERTS),
    ]);
    const relatedRefs = relations
      .map((relation) => relation.source.type === ref.type && relation.source.id === ref.id ? relation.target : relation.source)
      .filter((candidate) => candidate.type !== ref.type || candidate.id !== ref.id)
      .filter((candidate, index, all) => all.findIndex((item) => item.type === candidate.type && item.id === candidate.id) === index)
      .slice(0, MAX_RELATED_RESOURCES);
    const relatedItems = await mapWithConcurrency(relatedRefs, 4, async (relatedRef) => {
      // Relationship visibility is never a substitute for target visibility.
      if (!canReadResource(actor, relatedRef)) return null;
      const relatedRelations = relations.filter((relation) =>
        (relation.source.type === relatedRef.type && relation.source.id === relatedRef.id)
        || (relation.target.type === relatedRef.type && relation.target.id === relatedRef.id));
      try {
        const relatedResource = await readDetail(relatedRef);
        if (!relatedResource) return null;
        const [relatedObservations, relatedAlerts] = await Promise.all([
          readObservations(relatedRef, MAX_RELATED_OBSERVATIONS),
          readAlerts(relatedRef, MAX_RELATED_ALERTS),
        ]);
        return {
          resource: relatedResource,
          relations: relatedRelations,
          observations: relatedObservations.rows.slice(0, MAX_RELATED_OBSERVATIONS),
          ...(relatedObservations.monitoring ? { monitoring: relatedObservations.monitoring } : {}),
          alerts: relatedAlerts.rows.slice(0, MAX_RELATED_ALERTS),
          gaps: [...observationGaps(relatedObservations.rows, 'related_observation'),
            ...[relatedObservations.issue, useHertzBeat ? relatedAlerts.issue : null].filter(Boolean)
              .map(code => ({ scope: 'related_observation' as const, code: code! }))],
          priority: evidencePriority(relatedObservations.rows, relatedAlerts.rows),
        } satisfies RelatedResourceEvidence;
      } catch {
        return {
          resource: { resource: relatedRef, label: `${relatedRef.type}-${relatedRef.id}`, status: 'unknown', attributes: {} },
          relations: relatedRelations,
          observations: [],
          alerts: [],
          gaps: [{ scope: 'related_resource', code: 'RELATED_EVIDENCE_UNAVAILABLE' }],
          priority: 0,
        } satisfies RelatedResourceEvidence;
      }
    });
    const relatedEvidence = relatedItems
      .filter((item): item is RelatedResourceEvidence => item !== null)
      .sort((left, right) => right.priority - left.priority
        || `${left.resource.resource.type}:${left.resource.resource.id}`.localeCompare(`${right.resource.resource.type}:${right.resource.resource.id}`));
    const gaps: ResourceDiagnosticPack['gaps'] = [];
    for (const observation of observations.rows) {
      if (observation.quality === 'unknown' || observation.value === null) {
        gaps.push({ scope: 'observation', code: 'OBSERVATION_UNKNOWN', metricId: observation.metricId });
      } else if (observation.quality === 'degraded' || observation.quality === 'invalid') {
        gaps.push({ scope: 'observation', code: 'OBSERVATION_DEGRADED', metricId: observation.metricId });
      }
    }
    if (observations.issue || !observations.rows.length) gaps.push({ scope: 'observation', code: observations.issue ?? 'OBSERVATIONS_EMPTY' });
    if (!relations.length) gaps.push({ scope: 'relation', code: 'RELATIONS_EMPTY' });
    if (alerts.issue || !alerts.rows.length) gaps.push({ scope: 'alert', code: alerts.issue ?? 'ALERTS_EMPTY' });
    let semanticMetrics: unknown;
    if (!useHertzBeat && this.dependencies.semantic) {
      try { semanticMetrics = await this.dependencies.semantic(ref, actor); }
      catch { semanticMetrics = { status: 'unknown', error: 'METRIC_QUERY_UNAVAILABLE' }; gaps.push({ scope: 'observation', code: 'SEMANTIC_METRICS_UNAVAILABLE' }); }
    }
    await this.authorize(actor, [ref, ...relatedEvidence.map(e => e.resource.resource)]);
    return trimPack({
      semanticMetrics,
      schemaVersion: 1,
      subject: ref,
      collectedAt,
      resource,
      observations: observations.rows.slice(0, MAX_OBSERVATIONS),
      ...(observations.monitoring ? { monitoring: observations.monitoring } : {}),
      relations: relations.slice(0, 128),
      alerts: alerts.rows.slice(0, MAX_ALERTS),
      relatedEvidence,
      gaps,
      truncated: false,
    }, this.options.maxBytes ?? DEFAULT_PACK_BYTES);
  }
}

function hasResourceView(actor: ActorContext, type: 'server' | 'network_device'): boolean {
  const permission = type === 'server' ? 'servers:view' : 'network_devices:view';
  const resource = permission.slice(0, permission.indexOf(':'));
  return actor.permissions.includes('*')
    || actor.permissions.includes(permission)
    || actor.permissions.includes(`${resource}:*`);
}

/** Query a type only when its view permission intersects at least one allowed id.
 * A fixed id is not a proxy for the boundary: omitting id 1 must not hide id 2.
 * Invalid ids never grant a read, so they do not open the inventory query. */
function shouldQueryResourceType(actor: ActorContext, type: 'server' | 'network_device'): boolean {
  if (!hasResourceView(actor, type)) return false;
  if (!actor.resourceBoundary) return true;
  const ids = type === 'server' ? actor.resourceBoundary.serverIds : actor.resourceBoundary.networkDeviceIds;
  return ids.some((id) => Number.isInteger(id) && id > 0);
}

export type BindingState = 'bound' | 'unbound' | 'stopped' | 'unknown';

function normalizeDimensionKey(id: string): string {
  const normalized = id
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9_]/g, '_')
    .toLowerCase()
    .slice(0, 64);
  return /^[a-z][a-z0-9_]{0,63}$/.test(normalized) ? normalized : 'dimension';
}

export function mapInvestigationMetricsToObservations(
  target: ResourceRef,
  data: Awaited<ReturnType<typeof readInvestigationMetrics>>,
): Observation[] {
  const rows: Observation[] = [];
  for (const metric of data.metrics) {
    if ('valueType' in metric && metric.valueType !== 'number') continue;
    if ('rows' in metric && Array.isArray(metric.rows)) {
      const observedAt = typeof metric.time === 'number' && Number.isFinite(metric.time) ? new Date(metric.time) : null;
      const validUntil = observedAt && typeof metric.staleAfterMs === 'number' && Number.isFinite(metric.staleAfterMs)
        ? new Date(observedAt.getTime() + metric.staleAfterMs)
        : null;
      for (const row of metric.rows) {
        const value = typeof row.value === 'number' && Number.isFinite(row.value) ? row.value : null;
        const quality: Observation['quality'] = value === null
          ? 'unknown'
          : metric.status === 'available'
            ? 'good'
            : metric.status === 'stale'
              ? 'degraded'
              : 'unknown';
        const reason = metric.status === 'stale'
          ? 'stale_observation'
          : 'reason' in metric && typeof metric.reason === 'string'
            ? metric.reason
            : undefined;
        const dimensions = metric.dimension && typeof row.dimension === 'string'
          && row.dimension.length > 0 && row.dimension.length <= 256
          ? { [normalizeDimensionKey(metric.dimension.id)]: row.dimension }
          : undefined;
        rows.push({
          resource: target,
          metricId: metric.id,
          ...(dimensions ? { dimensions } : {}),
          value,
          observedAt,
          validUntil,
          quality,
          source: data.source,
          ...(reason ? { reason } : {}),
        });
      }
    } else if (metric.status === 'unknown') {
      rows.push({
        resource: target,
        metricId: metric.id,
        value: null,
        observedAt: null,
        validUntil: null,
        quality: 'unknown',
        source: data.source,
        reason: 'reason' in metric && typeof metric.reason === 'string' ? metric.reason : 'HERTZBEAT_SAMPLE_UNAVAILABLE',
      });
    }
  }
  return rows;
}

export async function readHertzBeatBindingStates(
  refs: ResourceRef[],
  deps: {
    readConnection?: typeof readHertzBeatConnection;
    readStaticBindings?: typeof readHertzBeatBindings;
    managedEnabled?: typeof managedDatabasesEnabled;
    getPool?: typeof dbConnection.getPool;
  } = {},
): Promise<Map<string, BindingState> | null> {
  if (!refs.length) return new Map();
  let sourceId: string;
  let dbMode = false;
  if (deps.readConnection) {
    const connection = deps.readConnection();
    if (!connection) return null;
    sourceId = connection.sourceId;
  } else {
    const runtime = await hertzBeatRuntime.resolve();
    if (!runtime) return null;
    sourceId = runtime.sourceId;
    dbMode = runtime.mode === 'db';
  }

  const keys = [...new Set(refs.map(ref => `${ref.type}:${ref.id}`))];
  const map = new Map<string, BindingState>();
  for (const key of keys) map.set(key, 'unbound');

  if (dbMode) {
    const pool = (deps.getPool ?? (() => dbConnection.getPool()))();
    if (!pool) return null;
    const queries: Array<{ type: ResourceType; table: string; ids: number[] }> = [
      { type: 'instance', table: 'database_instances', ids: [...new Set(refs.filter(r => r.type === 'instance').map(r => r.id))] },
      { type: 'server', table: 'servers', ids: [...new Set(refs.filter(r => r.type === 'server').map(r => r.id))] },
      { type: 'network_device', table: 'network_devices', ids: [...new Set(refs.filter(r => r.type === 'network_device').map(r => r.id))] },
    ];
    try {
      for (const q of queries) {
        if (!q.ids.length) continue;
        const placeholders = q.ids.map(() => '?').join(',');
        const [rows] = await pool.execute<any[]>(
          `SELECT id, hertzbeat_sync_status, hertzbeat_monitor_id FROM ${q.table} WHERE id IN (${placeholders})`,
          q.ids,
        );
        for (const row of rows) {
          const key = `${q.type}:${Number(row.id)}`;
          if (!map.has(key)) continue;
          const status = row.hertzbeat_sync_status;
          const hasId = row.hertzbeat_monitor_id != null;
          if (status === 'synced' && hasId) map.set(key, 'bound');
          else if (status === 'remote_missing') map.set(key, 'stopped');
          else if (status === 'sync_failed' || (status === 'synced' && !hasId)) map.set(key, 'unknown');
          else map.set(key, 'unbound');
        }
      }
      return map;
    } catch {
      return null;
    }
  }

  const staticBindings = (deps.readStaticBindings ?? readHertzBeatBindings)()
    .filter(binding => binding.sourceId === sourceId);
  for (const binding of staticBindings) {
    const type: ResourceType = binding.resourceKind === 'network-device' ? 'network_device' : binding.resourceKind;
    const key = `${type}:${binding.resourceId}`;
    if (map.has(key)) map.set(key, 'bound');
  }

  const instanceIds = [...new Set(refs.filter(ref => ref.type === 'instance').map(ref => ref.id))];
  if (instanceIds.length > 0 && (deps.managedEnabled ?? managedDatabasesEnabled)()) {
    const pool = (deps.getPool ?? (() => dbConnection.getPool()))();
    if (!pool) return null;
    try {
      const placeholders = instanceIds.map(() => '?').join(',');
      const [rows] = await pool.execute<any[]>(
        `SELECT instance_id, state, binding FROM hertzbeat_managed_monitors WHERE source_id = ? AND instance_id IN (${placeholders})`,
        [sourceId, ...instanceIds],
      );
      for (const row of rows) {
        const key = `instance:${Number(row.instance_id)}`;
        if (!map.has(key)) continue;
        if (row.state === 'active' && row.binding) map.set(key, 'bound');
        else if (row.state === 'retiring' || row.state === 'retired') map.set(key, 'stopped');
        else if (row.state === 'active' && !row.binding) map.set(key, 'unknown');
        else map.set(key, 'unbound');
      }
    } catch {
      return null;
    }
  }
  return map;
}

async function readBindingStates(refs: ResourceRef[]): Promise<Map<string, BindingState> | null> {
  return readHertzBeatBindingStates(refs);
}

function attachBindingState(detail: ResourceDetail, states: Map<string, BindingState> | null): ResourceDetail {
  if (!states) {
    return {
      ...detail,
      attributes: {
        ...detail.attributes,
        bindingState: 'unknown',
        templateBound: null,
      },
    };
  }
  const key = `${detail.resource.type}:${detail.resource.id}`;
  const bindingState = states.get(key) ?? 'unbound';
  return {
    ...detail,
    attributes: {
      ...detail.attributes,
      bindingState,
      templateBound: bindingState === 'bound',
    },
  };
}

async function defaultList(actor: ActorContext, options?: { inventoryOnly?: boolean }): Promise<ResourceDetail[]> {
  const unavailableTypes: ResourceType[] = [];
  const failed = (type: ResourceType) => { unavailableTypes.push(type); return []; };
  const [instances, servers, devices] = await Promise.all([
    actor.permissions.includes('*') || actor.permissions.includes('instance:*') || Object.keys(actor.instanceScopes).length ? instanceDatabaseService.getManagedInstances().catch(() => failed('instance')) : Promise.resolve([]),
    shouldQueryResourceType(actor, 'server') ? serverDatabaseService.getAllServers({ strict: true }).catch(() => failed('server')) : Promise.resolve([]),
    shouldQueryResourceType(actor, 'network_device') ? networkDeviceDatabaseService.getAllDevices().catch(() => failed('network_device')) : Promise.resolve([]),
  ]);
  const result: ResourceDetail[] = [];
  for (const instance of instances) {
    const ref = { type: 'instance' as const, id: Number(instance.id) };
    if (!canReadResource(actor, ref)) continue;
    const dto = publicInstanceDto(instance as unknown as Record<string, unknown>) as Record<string, any>;
    result.push({ resource: ref, label: String(dto.name ?? `instance-${ref.id}`), status: String(dto.status ?? 'unknown'), attributes: {
      dbType: dto.db_type ?? null, environment: dto.environment ?? null, host: dto.host ?? null,
      port: dto.port == null ? null : Number(dto.port), healthStatus: dto.health_status ?? 'unknown',
    } });
  }
  for (const server of servers) {
    const ref = { type: 'server' as const, id: Number(server.id) };
    if (!canReadResource(actor, ref)) continue;
    const dto = publicServerDto(server as unknown as Record<string, unknown>) as Record<string, any>;
    result.push({ resource: ref, label: String(dto.label ?? dto.host ?? `server-${ref.id}`), status: String(dto.status ?? 'unknown'), attributes: {
      host: dto.host ?? null, port: dto.port == null ? null : Number(dto.port), osType: dto.os_type ?? null,
      lastCheckAt: dto.last_check_at ? new Date(dto.last_check_at).toISOString() : null,
      collectionEnabled: Boolean(dto.collection_enabled),
    } });
  }
  for (const device of devices) {
    const ref = { type: 'network_device' as const, id: Number(device.id) };
    if (!canReadResource(actor, ref)) continue;
    const dto = publicNetworkDeviceDto(device as unknown as Record<string, unknown>) as Record<string, any>;
    result.push({ resource: ref, label: String(dto.label ?? dto.name ?? dto.host ?? `network-device-${ref.id}`), status: String(dto.status ?? 'unknown'), attributes: {
      host: dto.host ?? null, site: dto.site ?? null, vendor: dto.vendor ?? null, model: dto.model ?? null,
      lastCheckAt: dto.last_check_at ? new Date(dto.last_check_at).toISOString() : null,
      collectionEnabled: Boolean(dto.collection_enabled),
    } });
  }
  if (options?.inventoryOnly) return Object.assign(result, { unavailableTypes });
  const bindingStates = await readBindingStates(result.map(item => item.resource));
  const enriched = result.map(item => attachBindingState(item, bindingStates));
  return Object.assign(enriched, { unavailableTypes });
}

export async function defaultHertzBeatObservations(
  ref: ResourceRef,
  actor: ActorContext,
  options: { metricIds?: string[]; limit?: number; now?: Date } = {},
  reader: typeof readInvestigationMetrics = readInvestigationMetrics,
): Promise<Observation[]> {
  try {
    const data = await reader(actor, ref, {
      ...(options.metricIds?.length ? { ids: options.metricIds } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
    });
    const mapped = mapInvestigationMetricsToObservations(ref, data);
    return options.limit !== undefined ? mapped.slice(0, options.limit) : mapped;
  } catch (error) {
    if (error instanceof HertzBeatAccessChanged) throw new Error('RESOURCE_FORBIDDEN');
    if (error instanceof Error && error.message === 'HERTZBEAT_NOT_BOUND') return [];
    throw error;
  }
}

async function defaultAlerts(ref: ResourceRef, actor: ActorContext, limit = MAX_ALERTS): Promise<Array<Record<string, unknown>>> {
  try {
    const data = await readInvestigationAlerts(actor, { resource: ref, limit });
    return data.alerts as unknown as Array<Record<string, unknown>>;
  } catch (error) {
    if (error instanceof Error && error.message === 'HERTZBEAT_NOT_BOUND') return [];
    throw error;
  }
}

export const resourceDiagnosticService = new ResourceDiagnosticService({
  list: defaultList,
  detail: async (ref, actor, options) => {
    const detail = await resourceService.detail(actor, ref);
    if (!detail || options?.inventoryOnly) return detail;
    const bindingStates = await readBindingStates([ref]);
    return attachBindingState(detail, bindingStates);
  },
  observations: (ref, actor, options) => defaultHertzBeatObservations(ref, actor, options),
  relations: async (ref, actor) => resourceService.currentRelations(actor, ref),
  alerts: defaultAlerts,
}, { reloadActor: actor => actorContextService.revalidateActor(actor, actor.requestId), useHertzBeat: () => true });
