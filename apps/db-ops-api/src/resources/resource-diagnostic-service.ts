import { actorContextService, type ActorContext } from '../auth/actor-context.js';
import { hasPermission } from '../auth/require-permission.js';
import { PolicyError } from './policy-primitives.js';
import { canReadResource, resourceService } from './resource-service.js';
import type { Observation, ResourceDetail, ResourceRef, ResourceRelation, ResourceType } from './types.js';
import { dbConnection } from '../db-connection.js';
import { instanceDatabaseService } from '../instance-database-service.js';
import { serverDatabaseService } from '../server-database-service.js';
import { networkDeviceDatabaseService } from '../network-devices/network-device-database-service.js';
import { publicInstanceDto, publicNetworkDeviceDto, publicServerDto } from '../security/public-dto.js';
import type { HertzBeatBinding } from '../monitoring/hertzbeat/bindings.js';
import type { ResourceMonitoringOverview } from '../monitoring/hertzbeat/contract.js';
import { HertzBeatAccessChanged } from '../monitoring/hertzbeat/metrics.js';
import type { ResourceOverviewMonitoringReader } from '../monitoring/hertzbeat/monitoring-summary.js';
import { monitoringToolFailure, readInvestigationAlerts, readInvestigationMetrics } from '../monitoring/hertzbeat/investigation-monitoring.js';
import type { HertzBeatConnection } from '../monitoring/hertzbeat/transport.js';
import { hertzBeatRuntime } from '../monitoring/hertzbeat/runtime.js';

export interface PostgresqlHealthEvidence { value: Observation[]; gaps: string[]; }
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
export function sourceControlledObservations(sourceState: (ref: ResourceRef) => Promise<OperationalSourceState>, formal: ObservationReader): ObservationReader {
  return async (ref, actor, options) => await sourceState(ref) === 'semantic' ? formal(ref, actor, options) : [];
}
export interface ResourceDiagnosticPack {
  semanticMetrics?: unknown; monitoring?: Awaited<ReturnType<typeof readInvestigationMetrics>>;
  schemaVersion: 1; subject: ResourceRef; collectedAt: string; resource: ResourceDetail;
  observations: Observation[]; relations: ResourceRelation[]; alerts: Array<Record<string, unknown>>;
  relatedEvidence: RelatedResourceEvidence[]; gaps: Array<{ scope: string; code: string; metricId?: string }>; truncated: boolean;
}
export interface RelatedResourceEvidence {
  resource: ResourceDetail; monitoring?: Awaited<ReturnType<typeof readInvestigationMetrics>>;
  relations: ResourceRelation[]; observations: Observation[]; alerts: Array<Record<string, unknown>>;
  gaps: Array<{ scope: string; code: string; metricId?: string }>; priority: number;
}
export interface ResourceListResult {
  truncated?: boolean; unavailableTypes?: ResourceType[]; items: ResourceDetail[];
  collectedAt: string; dataQuality: 'complete' | 'partial' | 'empty';
}
export type ResourceFreshness = 'fresh' | 'stale' | 'missing';
export interface ResourceOverviewItem {
  resource: ResourceRef; label: string; status: string; attributes?: Record<string, unknown>;
  monitoring?: ResourceMonitoringOverview; observations?: Observation[]; alertIds?: string[];
  alertSeverity?: string; alertsTruncated?: boolean; quality: Observation['quality'] | 'partial';
  freshness: ResourceFreshness; observedAt: string | null; unresolvedAlerts: number;
  relationCount: number; impactScope: ResourceRef[]; gaps: string[];
}
export interface ResourceOverviewResult {
  unavailableTypes?: ResourceType[]; truncated?: boolean; limit?: number;
  schemaVersion: 1; collectedAt: string; dataQuality: 'complete' | 'partial' | 'empty';
  summary: { total: number; byType: Record<ResourceType, number>; byStatus: Record<string, number>; fresh: number; stale: number; missing: number; unresolvedAlerts: number; impactedResources: number };
  items: ResourceOverviewItem[];
}
export interface ResourceMetricAggregate { value: number | null; resourceCount: number; observedAt: string | null; }
export interface ResourceMetricsSummaryResult {
  schemaVersion: 1; collectedAt: string; dataQuality: 'complete' | 'partial' | 'empty';
  scopes: Record<ResourceType, { metrics: Record<string, ResourceMetricAggregate> }>;
}

const unknownMonitoring: ResourceMonitoringOverview = { task: 'unknown', sample: 'unknown', sampleAt: null, alertCount: null, alertSeverity: null, alertId: null };
const refKey = (ref: ResourceRef) => `${ref.type}:${ref.id}`;
const MAX_LIST_ITEMS = 500, MAX_OBSERVATIONS = 200, MAX_ALERTS = 100, MAX_RELATED_RESOURCES = 16;
const MAX_RELATED_OBSERVATIONS = 64, MAX_RELATED_ALERTS = 32, DEFAULT_PACK_BYTES = 256 * 1024;
const OVERVIEW_CONCURRENCY = 8, OBSERVATION_FRESHNESS_MS = 5 * 60_000;
const MYSQL_HEALTH_METRICS = ['db.uptime_seconds', 'mysql.processlist.count'];

function overviewImpactScope(relations: ResourceRelation[], ref: ResourceRef, actor: ActorContext): ResourceRef[] {
  const current = refKey(ref), unique = new Map<string, ResourceRef>();
  for (const r of relations) {
    const other = refKey(r.source) === current ? r.target : r.source;
    if (refKey(other) !== current && canReadResource(actor, other)) unique.set(refKey(other), other);
  }
  return [...unique.values()].slice(0, 64);
}
function validateRef(ref: ResourceRef): void {
  if (!ref || !['instance', 'server', 'network_device'].includes(ref.type) || !Number.isSafeInteger(ref.id) || ref.id <= 0) throw new Error('RESOURCE_REF_INVALID');
}
const safeJsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

function trimPack(pack: ResourceDiagnosticPack, maxBytes: number): ResourceDiagnosticPack {
  if (pack.semanticMetrics && Buffer.byteLength(JSON.stringify(pack.semanticMetrics)) > maxBytes / 2) {
    pack.semanticMetrics = { status: 'unknown', error: 'SEMANTIC_EVIDENCE_LIMIT', next_action: 'query_metrics for a narrower window' };
    pack.gaps.push({ scope: 'observation', code: 'SEMANTIC_EVIDENCE_LIMIT' });
    pack.truncated = true;
  }
  if (safeJsonBytes(pack) <= maxBytes) return pack;
  pack.truncated = true;
  pack.gaps.push({ scope: 'diagnostic', code: 'EVIDENCE_PACK_TRUNCATED' });
  for (const list of [pack.alerts, pack.observations, pack.relations, pack.relatedEvidence]) {
    while (list.length && safeJsonBytes(pack) > maxBytes) list.pop();
  }
  if (safeJsonBytes(pack) <= maxBytes) return pack;
  return {
    schemaVersion: 1, subject: pack.subject, collectedAt: pack.collectedAt, resource: pack.resource,
    observations: [], relations: [], alerts: [], relatedEvidence: [],
    gaps: [{ scope: 'diagnostic', code: 'EVIDENCE_PACK_TRUNCATED' }], truncated: true,
  };
}

function activeAlert(alert: Record<string, unknown>): boolean {
  const status = String(alert.status ?? alert.state ?? '').toLowerCase();
  return alert.source === 'hertzbeat' ? status === 'firing' : !['resolved', 'closed', 'recovered', 'cleared'].includes(status);
}
function evidencePriority(observations: Observation[], alerts: Array<Record<string, unknown>>): number {
  let score = alerts.filter(activeAlert).length * 100;
  for (const o of observations) {
    const m = o.metricId.toLowerCase();
    score += /(drop|loss|discard|error|down|unreachable)/.test(m) ? 80 : /(cpu|memory|temperature|uptime)/.test(m) ? 40 : 20;
    score += o.quality === 'degraded' || o.quality === 'invalid' ? 60 : o.quality === 'unknown' || o.value === null ? 10 : 0;
  }
  return score;
}
function observationGaps(observations: Observation[], scope: string, includeEmpty = true): RelatedResourceEvidence['gaps'] {
  const gaps: RelatedResourceEvidence['gaps'] = [];
  for (const o of observations) {
    if (o.quality === 'unknown' || o.value === null) gaps.push({ scope, code: 'OBSERVATION_UNKNOWN', metricId: o.metricId });
    else if (o.quality === 'degraded' || o.quality === 'invalid') gaps.push({ scope, code: 'OBSERVATION_DEGRADED', metricId: o.metricId });
  }
  if (includeEmpty && !observations.length) gaps.push({ scope, code: 'OBSERVATIONS_EMPTY' });
  return gaps;
}
async function mapWithConcurrency<T, R>(values: readonly T[], concurrency: number, mapper: (value: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(values.length);
  let nextIndex = 0;
  const worker = async () => { while (nextIndex < values.length) { const i = nextIndex++; results[i] = await mapper(values[i], i); } };
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, worker));
  return results;
}
const finiteDateMs = (v: Date | null | undefined): number | null => v instanceof Date && Number.isFinite(v.getTime()) ? v.getTime() : null;

function datedObservation(observations: Observation[], nowMs: number, order: 'oldest' | 'latest'): { observation?: Observation; expired: boolean } {
  const dated = observations.filter((e) => { const ms = finiteDateMs(e.observedAt); return ms !== null && ms <= nowMs; })
    .sort((a, b) => finiteDateMs(b.observedAt)! - finiteDateMs(a.observedAt)!);
  const observation = order === 'oldest' ? dated.at(-1) : dated[0];
  if (!observation || observation.validUntil == null) return { observation, expired: false };
  const validUntilMs = finiteDateMs(observation.validUntil);
  return { observation, expired: validUntilMs === null || validUntilMs <= nowMs };
}

function isUsableMetricObservation(o: Observation, nowMs: number): o is Observation & { value: number; observedAt: Date } {
  if ((o.quality !== 'good' && o.quality !== 'degraded') || typeof o.value !== 'number' || !Number.isFinite(o.value)) return false;
  const observedAtMs = finiteDateMs(o.observedAt);
  if (observedAtMs === null || observedAtMs > nowMs) return false;
  if (o.validUntil != null) {
    const validUntilMs = finiteDateMs(o.validUntil);
    if (validUntilMs === null || validUntilMs <= nowMs) return false;
  }
  return true;
}

const safeCatch = <T>(p: Promise<T>, fallback: T) => p.then((value) => ({ value, error: false }), () => ({ value: fallback, error: true }));

export class ResourceDiagnosticService {
  constructor(
    private readonly dependencies: ResourceDiagnosticDependencies,
    private readonly options: { maxBytes?: number; reloadActor?: (actor: ActorContext) => Promise<ActorContext>; useHertzBeat?: () => boolean } = {},
  ) {}

  private async authorize(actor: ActorContext, refs: ResourceRef[] = []) {
    if (!this.options.reloadActor) return actor;
    const live = await this.options.reloadActor(actor);
    if (actor.permissions.some((p) => !hasPermission(new Set(live.permissions), p)) || refs.some((ref) => !canReadResource(live, ref))) {
      throw new PolicyError('POLICY_FORBIDDEN', 403);
    }
    return live;
  }

  async listResources(actor: ActorContext): Promise<ResourceListResult> {
    actor = await this.authorize(actor);
    const inventory = await this.dependencies.list(actor) as ResourceDetail[] & { unavailableTypes?: ResourceType[] };
    const items = inventory.slice(0, MAX_LIST_ITEMS);
    await this.authorize(actor, items.map((i) => i.resource));
    return {
      items, truncated: inventory.length >= MAX_LIST_ITEMS, unavailableTypes: inventory.unavailableTypes ?? [],
      collectedAt: new Date().toISOString(),
      dataQuality: inventory.unavailableTypes?.length || inventory.length >= MAX_LIST_ITEMS ? 'partial' : items.length ? 'complete' : 'empty',
    };
  }

  private async buildOverviewItem(resource: ResourceDetail, actor: ActorContext, now: Date): Promise<ResourceOverviewItem> {
    const gaps: string[] = [];
    const mysql = resource.resource.type === 'instance' && resource.attributes.dbType === 'mysql';
    const postgresql = resource.resource.type === 'instance' && resource.attributes.dbType === 'postgresql';
    const alertReadable = hasPermission(new Set(actor.permissions), 'alert:view');
    const readObs = (metricIds?: string[]) => safeCatch(this.dependencies.observations(resource.resource, actor, metricIds ? { limit: metricIds.length, metricIds, now } : { limit: 32 }), [] as Observation[]);
    const [compatibility, mysqlHealth, postgresqlHealth, alertResult, relationResult] = await Promise.all([
      readObs(),
      mysql ? readObs(MYSQL_HEALTH_METRICS) : null,
      postgresql && this.dependencies.postgresqlHealth
        ? this.dependencies.postgresqlHealth(resource.resource, now).then((e) => ({ ...e, error: false }), () => ({ value: [] as Observation[], gaps: [] as string[], error: true }))
        : null,
      alertReadable ? safeCatch(this.dependencies.alerts(resource.resource, actor, MAX_ALERTS), [] as Array<Record<string, unknown>>) : Promise.resolve({ value: [] as Array<Record<string, unknown>>, error: false }),
      safeCatch(this.dependencies.relations(resource.resource, actor), [] as ResourceRelation[]),
    ]);

    const engineHealth = mysqlHealth ?? postgresqlHealth, observationResult = engineHealth ?? compatibility;
    if (postgresqlHealth) gaps.push(...postgresqlHealth.gaps);
    if (observationResult.error) gaps.push('OBSERVATIONS_UNAVAILABLE');
    if (engineHealth && compatibility.error) gaps.push('COMPATIBILITY_OBSERVATIONS_UNAVAILABLE');
    if (!alertReadable) gaps.push('ALERTS_FORBIDDEN');
    else if (alertResult.error) gaps.push('ALERTS_UNAVAILABLE');
    if (relationResult.error) gaps.push('RELATIONS_UNAVAILABLE');

    const indicators = mysql ? observationResult.value.filter((e) => MYSQL_HEALTH_METRICS.includes(e.metricId)) : observationResult.value;
    const { observation: observed, expired } = datedObservation(indicators, now.getTime(), engineHealth ? 'oldest' : 'latest');
    let observedAt = observed?.observedAt?.toISOString() ?? null;
    const formalStale = mysql && indicators.some((e) => e.reason === 'stale_observation');
    const postgresqlExpired = postgresqlHealth && indicators.some((e) => e.validUntil && e.validUntil <= now);
    let freshness: ResourceFreshness = !observed ? 'missing'
      : !expired && !formalStale && !postgresqlExpired && (postgresqlHealth || now.getTime() - observed.observedAt!.getTime() <= OBSERVATION_FRESHNESS_MS) ? 'fresh' : 'stale';
    let semanticSupplemented = false;
    if (!postgresqlHealth && freshness === 'missing' && !observationResult.error && this.dependencies.semantic) {
      const semantic = await this.dependencies.semantic(resource.resource, actor).catch(() => null) as { metrics?: Array<{ series?: Array<{ buckets?: Array<{ observed_at?: string | null; value?: unknown }> }> }> } | null;
      const latestMs = (semantic?.metrics ?? []).flatMap((m) => m.series ?? []).flatMap((s) => s.buckets ?? [])
        .filter((b) => b.value != null).map((b) => typeof b.observed_at === 'string' ? Date.parse(b.observed_at) : NaN)
        .filter((ms) => Number.isFinite(ms) && ms <= now.getTime()).sort((a, b) => b - a)[0];
      if (latestMs !== undefined) {
        observedAt = new Date(latestMs).toISOString();
        freshness = now.getTime() - latestMs <= OBSERVATION_FRESHNESS_MS ? 'fresh' : 'stale';
        semanticSupplemented = true;
      }
    }
    if (freshness === 'missing') gaps.push('OBSERVATIONS_EMPTY');
    else if (freshness === 'stale') gaps.push(expired || postgresqlExpired ? 'OBSERVATIONS_EXPIRED' : 'OBSERVATIONS_STALE');
    if (postgresqlHealth && observed && indicators.some((e) => e.reason === 'missing_observation')) gaps.push('OBSERVATIONS_INCOMPLETE');
    const futureObservation = indicators.some((e) => { const ms = finiteDateMs(e.observedAt); return ms !== null && ms > now.getTime(); });
    if (futureObservation) gaps.push('OBSERVATIONS_FUTURE');
    const completeMysqlHealth = !mysql || MYSQL_HEALTH_METRICS.every((id) => indicators.some((e) => e.metricId === id && e.value !== null && Number.isFinite(e.value) && e.value >= 0));
    const quality = semanticSupplemented ? 'partial' as const
      : !indicators.length ? 'unknown' as const
        : indicators.some((e) => e.quality === 'invalid' || e.quality === 'degraded') ? 'degraded' as const
          : !completeMysqlHealth || postgresqlHealth?.gaps.includes('CORE_METRICS_NOT_COVERED') || indicators.some((e) => e.quality === 'unknown' || e.value === null) ? 'partial' as const : 'good' as const;
    const activeAlerts = [...new Map([...alertResult.value].reverse().filter(activeAlert).map((a, i) => [String(a.id ?? `${refKey(resource.resource)}:unknown:${i}`), a])).values()];
    const unresolvedAlerts = activeAlerts.length;
    if (alertResult.value.length >= MAX_ALERTS) gaps.push('ALERTS_TRUNCATED');
    if (observationResult.value.length >= 32) gaps.push('OBSERVATIONS_TRUNCATED');
    const severityOrder = ['p0', 'critical', 'error', 'warning', 'warn', 'info'];
    const alertSeverity = activeAlerts.map((a) => String(a.level ?? a.severity ?? 'info').toLowerCase())
      .sort((a, b) => (severityOrder.indexOf(a) < 0 ? 9 : severityOrder.indexOf(a)) - (severityOrder.indexOf(b) < 0 ? 9 : severityOrder.indexOf(b)))[0];
    const bindingState = typeof resource.attributes.bindingState === 'string' ? resource.attributes.bindingState : null;
    const bindingUnavailable = bindingState === 'unknown';
    if (bindingUnavailable) gaps.push('BINDING_STATE_UNAVAILABLE');
    const blocked = bindingUnavailable || resource.attributes.templateBound === false || bindingState === 'unbound' || bindingState === 'stopped'
      || (resource.resource.type === 'instance' && ['inactive', 'paused', 'disabled', 'pending_credentials'].includes(resource.status))
      || resource.attributes.collectionEnabled === false;
    const hasAlert = alertReadable && !alertResult.error && unresolvedAlerts > 0;
    const allUsable = indicators.length > 0 && indicators.every((e) => isUsableMetricObservation(e, now.getTime()));
    const status: 'healthy' | 'warning' | 'critical' | 'unknown' = blocked ? 'unknown'
      : hasAlert && ['p0', 'critical', 'error'].includes(alertSeverity ?? '') ? 'critical'
        : hasAlert && ['warning', 'warn'].includes(alertSeverity ?? '') ? 'warning'
          : !observationResult.error && !postgresqlHealth?.gaps.length && alertReadable && !alertResult.error
            && alertResult.value.length < MAX_ALERTS && freshness === 'fresh' && quality === 'good' && !futureObservation && allUsable
            ? 'healthy' : 'unknown';

    return {
      resource: resource.resource, label: resource.label, status, attributes: resource.attributes,
      observations: [...(engineHealth?.value ?? []), ...compatibility.value].slice(0, 32),
      alertIds: activeAlerts.map((a, i) => String(a.id ?? `${refKey(resource.resource)}:unknown:${i}`)),
      alertSeverity, alertsTruncated: alertResult.value.length >= MAX_ALERTS, quality, freshness, observedAt,
      unresolvedAlerts, relationCount: relationResult.value.length,
      impactScope: overviewImpactScope(relationResult.value, resource.resource, actor), gaps,
    };
  }

  private async buildMonitoringOverviewItem(resource: ResourceDetail, actor: ActorContext, monitoring: ResourceMonitoringOverview = unknownMonitoring): Promise<ResourceOverviewItem> {
    const gaps: string[] = [];
    const relations = await this.dependencies.relations(resource.resource, actor).catch(() => { gaps.push('RELATIONS_UNAVAILABLE'); return []; });
    if (monitoring.task === 'unbound') gaps.push('MONITORING_UNBOUND');
    else {
      if (monitoring.task === 'unknown') gaps.push('MONITORING_TASK_UNKNOWN');
      if (monitoring.sample === 'unknown') gaps.push('MONITORING_SAMPLE_UNKNOWN');
      if (monitoring.alertCount === null || monitoring.alertsPartial) gaps.push('MONITORING_ALERTS_UNCONFIRMED');
    }
    const alerts = monitoring.alertCount ?? 0, freshness = monitoring.sample === 'fresh' || monitoring.sample === 'stale' ? monitoring.sample : 'missing';
    return {
      resource: resource.resource, label: resource.label, attributes: resource.attributes, monitoring,
      status: alerts > 0 && (monitoring.alertSeverity === 'emergency' || monitoring.alertSeverity === 'critical') ? 'critical'
        : alerts > 0 && monitoring.alertSeverity === 'warning' ? 'warning'
          : monitoring.task === 'up' && freshness === 'fresh' && monitoring.alertCount === 0 && !monitoring.alertsPartial ? 'healthy' : 'unknown',
      quality: freshness === 'missing' ? 'unknown' : 'good', freshness,
      observedAt: monitoring.sampleAt === null ? null : new Date(monitoring.sampleAt).toISOString(),
      unresolvedAlerts: alerts, relationCount: relations.length,
      impactScope: overviewImpactScope(relations, resource.resource, actor), gaps,
    };
  }

  async overviewItem(actor: ActorContext, ref: ResourceRef, now = new Date(), readMonitoring?: ResourceOverviewMonitoringReader):
  Promise<{ schemaVersion: 1; collectedAt: string; item: ResourceOverviewItem }> {
    validateRef(ref);
    actor = await this.authorize(actor, [ref]);
    if (!canReadResource(actor, ref)) throw new Error('RESOURCE_FORBIDDEN');
    const detail = await this.dependencies.detail(ref, actor, readMonitoring ? { inventoryOnly: true } : undefined);
    if (!detail) throw new Error('RESOURCE_NOT_FOUND');
    const monitoring = readMonitoring && await readMonitoring(actor, [ref]).catch(() => new Map<string, ResourceMonitoringOverview>());
    const item = monitoring ? await this.buildMonitoringOverviewItem(detail, actor, monitoring.get(refKey(ref))) : await this.buildOverviewItem(detail, actor, now);
    await this.authorize(actor, [ref, ...item.impactScope]);
    return { schemaVersion: 1, collectedAt: now.toISOString(), item };
  }

  async overview(actor: ActorContext, now = new Date(), readMonitoring?: ResourceOverviewMonitoringReader): Promise<ResourceOverviewResult> {
    actor = await this.authorize(actor);
    const inventory = await this.dependencies.list(actor, readMonitoring ? { inventoryOnly: true } : undefined) as ResourceDetail[] & { unavailableTypes?: ResourceType[] };
    const resources = [...new Map(inventory.filter((i) => canReadResource(actor, i.resource)).map((i) => [refKey(i.resource), i])).values()].slice(0, MAX_LIST_ITEMS);
    const monitoring = readMonitoring && await readMonitoring(actor, resources.map((i) => i.resource)).catch(() => new Map<string, ResourceMonitoringOverview>());
    const items = await mapWithConcurrency(resources, OVERVIEW_CONCURRENCY, (r) => monitoring ? this.buildMonitoringOverviewItem(r, actor, monitoring.get(refKey(r.resource))) : this.buildOverviewItem(r, actor, now));

    const byType: Record<ResourceType, number> = { instance: 0, server: 0, network_device: 0 }, byStatus: Record<string, number> = {};
    for (const item of items) { byType[item.resource.type] += 1; byStatus[item.status] = (byStatus[item.status] ?? 0) + 1; }
    await this.authorize(actor, [...items.map((i) => i.resource), ...items.flatMap((i) => i.impactScope)]);
    const unresolvedAlerts = monitoring ? items.reduce((t, i) => t + i.unresolvedAlerts, 0) : new Set(items.flatMap((i) => i.alertIds)).size;
    return {
      schemaVersion: 1, collectedAt: now.toISOString(),
      dataQuality: inventory.unavailableTypes?.length || items.some((i) => i.gaps.length > 0) || inventory.length >= MAX_LIST_ITEMS ? 'partial' : items.length === 0 ? 'empty' : 'complete',
      unavailableTypes: inventory.unavailableTypes ?? [], truncated: inventory.length >= MAX_LIST_ITEMS, limit: MAX_LIST_ITEMS,
      summary: {
        total: items.length, byType, byStatus,
        fresh: items.filter((i) => i.freshness === 'fresh').length,
        stale: items.filter((i) => i.freshness === 'stale').length,
        missing: items.filter((i) => i.freshness === 'missing').length,
        unresolvedAlerts, impactedResources: new Set(items.flatMap((i) => i.impactScope.map(refKey))).size,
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
    const result = (await this.dependencies.observations(ref, actor, { metricIds, limit: Math.min(Math.max(options.limit ?? MAX_OBSERVATIONS, 1), MAX_OBSERVATIONS) })).slice(0, MAX_OBSERVATIONS);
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
    const aliasesByType: Record<ResourceType, Record<string, string>> = {
      instance: { 'mysql.threads.connected': 'connections', 'postgresql.connections.total': 'connections', 'oracle.sessions.total': 'connections' },
      server: { 'linux.cpu.usage': 'cpu_usage', 'linux.memory.usage': 'memory_usage', 'linux.disk.usage-by-mount': 'disk_usage' },
      network_device: {},
    };
    const scopes = Object.fromEntries((['instance', 'server', 'network_device'] as const).map((t) => [
      t, { metrics: Object.fromEntries(metricIdsByType[t].map((id) => [id, { value: null, resourceCount: 0, observedAt: null }])) },
    ])) as ResourceMetricsSummaryResult['scopes'];

    const nowMs = now.getTime();
    let hadFailure = false, hadMissing = false;
    const snapshots = await mapWithConcurrency(resources, OVERVIEW_CONCURRENCY, async (resource) => {
      try {
        const result = await this.dependencies.observations(resource.resource, actor, { limit: 64 });
        if (!Array.isArray(result)) return { resource, latestByMetric: new Map<string, Observation>(), failed: true, hasQualityGap: true };
        const allowed = new Set(metricIdsByType[resource.resource.type]), aliases = aliasesByType[resource.resource.type];
        const latestByMetric = new Map<string, Observation>();
        let hasQualityGap = false;
        for (const o of result) {
          if (!o) continue;
          const id = allowed.has(o.metricId) ? o.metricId : aliases[o.metricId];
          if (!id || !allowed.has(id)) continue;
          if (!isUsableMetricObservation(o, nowMs)) { hasQualityGap = true; continue; }
          if (o.quality === 'degraded') hasQualityGap = true;
          const prev = latestByMetric.get(id), ms = o.observedAt.getTime();
          if (!prev || ms > prev.observedAt!.getTime() || (ms === prev.observedAt!.getTime() && id === 'disk_usage' && prev.value !== null && o.value > prev.value)) {
            latestByMetric.set(id, o);
          }
        }
        return { resource, latestByMetric, failed: false, hasQualityGap };
      } catch { return { resource, latestByMetric: new Map<string, Observation>(), failed: true, hasQualityGap: true }; }
    });

    for (const snap of snapshots) {
      const type = snap.resource.resource.type;
      if (snap.failed) { hadFailure = hadMissing = true; continue; }
      if (snap.hasQualityGap) hadMissing = true;
      for (const metricId of metricIdsByType[type]) {
        const o = snap.latestByMetric.get(metricId);
        if (!o) { hadMissing = true; continue; }
        const cur = scopes[type].metrics[metricId], ms = o.observedAt!.getTime(), iso = o.observedAt!.toISOString();
        if (metricId === 'device_reachability') {
          const curMs = cur.observedAt ? Date.parse(cur.observedAt) : null;
          if (cur.resourceCount === 0 || curMs === null || ms > curMs) { cur.value = o.value; cur.observedAt = iso; }
          cur.resourceCount += 1;
          continue;
        }
        cur.value = cur.resourceCount === 0 || cur.value === null ? o.value
          : (metricId === 'connections' || metricId === 'qps') ? cur.value + o.value
            : ((cur.value * cur.resourceCount) + o.value) / (cur.resourceCount + 1);
        cur.resourceCount += 1;
        if (!cur.observedAt || ms > Date.parse(cur.observedAt)) cur.observedAt = iso;
      }
    }
    await this.authorize(actor, resources.map((i) => i.resource));
    const hasValues = Object.values(scopes).some((s) => Object.values(s.metrics).some((m) => m.resourceCount > 0));
    return { schemaVersion: 1, collectedAt: now.toISOString(), dataQuality: !resources.length ? 'empty' : !hasValues || hadFailure || hadMissing ? 'partial' : 'complete', scopes };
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
    const collectedAt = new Date().toISOString(), useHertzBeat = this.options.useHertzBeat?.() === true;
    const readDetail = async (target: ResourceRef) => {
      const detail = await this.dependencies.detail(target, actor, useHertzBeat ? { inventoryOnly: true } : undefined);
      if (!detail || !useHertzBeat) return detail;
      const { healthStatus: _h, lastCheckAt: _l, collectionEnabled: _c, ...attributes } = detail.attributes;
      return { ...detail, status: 'unknown', attributes };
    };
    const resource = await readDetail(ref);
    if (!resource) throw new Error('RESOURCE_NOT_FOUND');
    const alertReadable = hasPermission(new Set(actor.permissions), 'alert:view');
    const readObservations = async (target: ResourceRef, limit: number) => {
      if (!useHertzBeat) return { rows: await this.dependencies.observations(target, actor, { limit }), issue: null, monitoring: undefined };
      try {
        const data = await readInvestigationMetrics(actor, target, { limit });
        return { rows: mapInvestigationMetricsToObservations(target, data), issue: data.status === 'available' ? null : 'HERTZBEAT_SAMPLES_PARTIAL', monitoring: data };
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
    const [observations, relations, alerts] = await Promise.all([readObservations(ref, MAX_OBSERVATIONS), this.dependencies.relations(ref, actor), readAlerts(ref, MAX_ALERTS)]);
    const seen = new Set<string>([refKey(ref)]);
    const relatedRefs = relations.map((r) => refKey(r.source) === refKey(ref) ? r.target : r.source)
      .filter((c) => { const k = refKey(c); if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, MAX_RELATED_RESOURCES);
    const relatedItems = await mapWithConcurrency(relatedRefs, 4, async (relatedRef) => {
      if (!canReadResource(actor, relatedRef)) return null;
      const relatedRelations = relations.filter((r) => refKey(r.source) === refKey(relatedRef) || refKey(r.target) === refKey(relatedRef));
      try {
        const relatedResource = await readDetail(relatedRef);
        if (!relatedResource) return null;
        const [relObs, relAlerts] = await Promise.all([readObservations(relatedRef, MAX_RELATED_OBSERVATIONS), readAlerts(relatedRef, MAX_RELATED_ALERTS)]);
        return {
          resource: relatedResource, relations: relatedRelations, observations: relObs.rows.slice(0, MAX_RELATED_OBSERVATIONS),
          ...(relObs.monitoring ? { monitoring: relObs.monitoring } : {}), alerts: relAlerts.rows.slice(0, MAX_RELATED_ALERTS),
          gaps: [...observationGaps(relObs.rows, 'related_observation'), ...[relObs.issue, useHertzBeat ? relAlerts.issue : null].filter(Boolean).map((code) => ({ scope: 'related_observation' as const, code: code! }))],
          priority: evidencePriority(relObs.rows, relAlerts.rows),
        } satisfies RelatedResourceEvidence;
      } catch {
        return {
          resource: { resource: relatedRef, label: `${relatedRef.type}-${relatedRef.id}`, status: 'unknown', attributes: {} },
          relations: relatedRelations, observations: [], alerts: [],
          gaps: [{ scope: 'related_resource', code: 'RELATED_EVIDENCE_UNAVAILABLE' }], priority: 0,
        } satisfies RelatedResourceEvidence;
      }
    });
    const relatedEvidence = relatedItems.filter((i): i is RelatedResourceEvidence => i !== null)
      .sort((a, b) => b.priority - a.priority || refKey(a.resource.resource).localeCompare(refKey(b.resource.resource)));
    const gaps: ResourceDiagnosticPack['gaps'] = observationGaps(observations.rows, 'observation', false);
    if (observations.issue || !observations.rows.length) gaps.push({ scope: 'observation', code: observations.issue ?? 'OBSERVATIONS_EMPTY' });
    if (!relations.length) gaps.push({ scope: 'relation', code: 'RELATIONS_EMPTY' });
    if (alerts.issue || !alerts.rows.length) gaps.push({ scope: 'alert', code: alerts.issue ?? 'ALERTS_EMPTY' });
    let semanticMetrics: unknown;
    if (!useHertzBeat && this.dependencies.semantic) {
      try { semanticMetrics = await this.dependencies.semantic(ref, actor); }
      catch { semanticMetrics = { status: 'unknown', error: 'METRIC_QUERY_UNAVAILABLE' }; gaps.push({ scope: 'observation', code: 'SEMANTIC_METRICS_UNAVAILABLE' }); }
    }
    await this.authorize(actor, [ref, ...relatedEvidence.map((e) => e.resource.resource)]);
    return trimPack({
      semanticMetrics, schemaVersion: 1, subject: ref, collectedAt, resource,
      observations: observations.rows.slice(0, MAX_OBSERVATIONS), ...(observations.monitoring ? { monitoring: observations.monitoring } : {}),
      relations: relations.slice(0, 128), alerts: alerts.rows.slice(0, MAX_ALERTS), relatedEvidence, gaps, truncated: false,
    }, this.options.maxBytes ?? DEFAULT_PACK_BYTES);
  }
}

function shouldQueryResourceType(actor: ActorContext, type: 'server' | 'network_device'): boolean {
  const perm = type === 'server' ? 'servers:view' : 'network_devices:view', prefix = perm.slice(0, perm.indexOf(':'));
  if (!actor.permissions.includes('*') && !actor.permissions.includes(perm) && !actor.permissions.includes(`${prefix}:*`)) return false;
  if (!actor.resourceBoundary) return true;
  const ids = type === 'server' ? actor.resourceBoundary.serverIds : actor.resourceBoundary.networkDeviceIds;
  return ids.some((id) => Number.isInteger(id) && id > 0);
}

export type BindingState = 'bound' | 'unbound' | 'stopped' | 'unknown';
function normalizeDimensionKey(id: string): string {
  const normalized = id.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^a-zA-Z0-9_]/g, '_').toLowerCase().slice(0, 64);
  return /^[a-z][a-z0-9_]{0,63}$/.test(normalized) ? normalized : 'dimension';
}

export function mapInvestigationMetricsToObservations(target: ResourceRef, data: Awaited<ReturnType<typeof readInvestigationMetrics>>): Observation[] {
  const rows: Observation[] = [];
  for (const metric of data.metrics) {
    if ('valueType' in metric && metric.valueType !== 'number') continue;
    if ('rows' in metric && Array.isArray(metric.rows)) {
      const observedAt = typeof metric.time === 'number' && Number.isFinite(metric.time) ? new Date(metric.time) : null;
      const validUntil = observedAt && typeof metric.staleAfterMs === 'number' && Number.isFinite(metric.staleAfterMs) ? new Date(observedAt.getTime() + metric.staleAfterMs) : null;
      const reason = metric.status === 'stale' ? 'stale_observation' : 'reason' in metric && typeof metric.reason === 'string' ? metric.reason : undefined;
      for (const row of metric.rows) {
        const value = typeof row.value === 'number' && Number.isFinite(row.value) ? row.value : null;
        const quality: Observation['quality'] = value === null ? 'unknown' : metric.status === 'available' ? 'good' : metric.status === 'stale' ? 'degraded' : 'unknown';
        const dimensions = metric.dimension && typeof row.dimension === 'string' && row.dimension.length > 0 && row.dimension.length <= 256
          ? { [normalizeDimensionKey(metric.dimension.id)]: row.dimension } : undefined;
        rows.push({ resource: target, metricId: metric.id, ...(dimensions ? { dimensions } : {}), value, observedAt, validUntil, quality, source: data.source, ...(reason ? { reason } : {}) });
      }
    } else if (metric.status === 'unknown') {
      rows.push({ resource: target, metricId: metric.id, value: null, observedAt: null, validUntil: null, quality: 'unknown', source: data.source, reason: 'reason' in metric && typeof metric.reason === 'string' ? metric.reason : 'HERTZBEAT_SAMPLE_UNAVAILABLE' });
    }
  }
  return rows;
}

export async function readHertzBeatBindingStates(refs: ResourceRef[], deps: {
  readConnection?: () => HertzBeatConnection | undefined; readStaticBindings?: () => readonly HertzBeatBinding[]; getPool?: typeof dbConnection.getPool;
} = {}): Promise<Map<string, BindingState> | null> {
  if (!refs.length) return new Map();
  let sourceId: string, dbMode = false;
  if (deps.readConnection) {
    const conn = deps.readConnection();
    if (!conn) return null;
    sourceId = conn.sourceId;
    dbMode = !deps.readStaticBindings;
  } else {
    const rt = await hertzBeatRuntime.resolve();
    if (!rt) return null;
    sourceId = rt.sourceId;
    dbMode = true;
  }
  const map = new Map<string, BindingState>([...new Set(refs.map(refKey))].map((k) => [k, 'unbound']));
  if (dbMode) {
    const pool = (deps.getPool ?? (() => dbConnection.getPool()))();
    if (!pool) return null;
    try {
      for (const [type, table] of [['instance', 'database_instances'], ['server', 'servers'], ['network_device', 'network_devices']] as const) {
        const ids = [...new Set(refs.filter((r) => r.type === type).map((r) => r.id))];
        if (!ids.length) continue;
        const [rows] = await pool.execute<any[]>(`SELECT id, hertzbeat_sync_status, hertzbeat_monitor_id FROM ${table} WHERE id IN (${ids.map(() => '?').join(',')}) AND lifecycle_state <> 'deleted'`, ids);
        for (const row of rows) {
          const key = `${type}:${Number(row.id)}`;
          if (!map.has(key)) continue;
          const st = row.hertzbeat_sync_status, hasId = row.hertzbeat_monitor_id != null;
          map.set(key, st === 'synced' && hasId ? 'bound' : st === 'remote_missing' ? 'stopped' : st === 'sync_failed' || (st === 'synced' && !hasId) ? 'unknown' : 'unbound');
        }
      }
      return map;
    } catch { return null; }
  }
  for (const b of (deps.readStaticBindings ?? (() => []))().filter((x) => x.sourceId === sourceId)) {
    const key = `${b.resourceKind === 'network-device' ? 'network_device' : b.resourceKind}:${b.resourceId}`;
    if (map.has(key)) map.set(key, 'bound');
  }
  return map;
}

function attachBindingState(detail: ResourceDetail, states: Map<string, BindingState> | null): ResourceDetail {
  const bindingState = states ? (states.get(refKey(detail.resource)) ?? 'unbound') : 'unknown';
  return { ...detail, attributes: { ...detail.attributes, bindingState, templateBound: states ? bindingState === 'bound' : null } };
}

async function defaultList(actor: ActorContext, options?: { inventoryOnly?: boolean }): Promise<ResourceDetail[]> {
  const unavailableTypes: ResourceType[] = [];
  const failed = (t: ResourceType) => { unavailableTypes.push(t); return []; };
  const [instances, servers, devices] = await Promise.all([
    actor.permissions.includes('*') || actor.permissions.includes('instance:*') || Object.keys(actor.instanceScopes).length ? instanceDatabaseService.getManagedInstances().catch(() => failed('instance')) : Promise.resolve([]),
    shouldQueryResourceType(actor, 'server') ? serverDatabaseService.getAllServers({ strict: true }).catch(() => failed('server')) : Promise.resolve([]),
    shouldQueryResourceType(actor, 'network_device') ? networkDeviceDatabaseService.getAllDevices().catch(() => failed('network_device')) : Promise.resolve([]),
  ]);
  const result: ResourceDetail[] = [];
  const push = (type: ResourceType, rows: any[], toDto: (r: any) => any, labelOf: (d: any, id: number) => string, attrsOf: (d: any) => ResourceDetail['attributes']) => {
    for (const row of rows) {
      const ref = { type, id: Number(row.id) };
      if (!canReadResource(actor, ref)) continue;
      const dto = toDto(row);
      result.push({ resource: ref, label: labelOf(dto, ref.id), status: String(dto.status ?? 'unknown'), attributes: attrsOf(dto) });
    }
  };
  push('instance', instances, publicInstanceDto, (d, id) => String(d.name ?? `instance-${id}`), (d) => ({
    dbType: d.db_type ?? null, environment: d.environment ?? null, host: d.host ?? null, port: d.port == null ? null : Number(d.port), healthStatus: d.health_status ?? 'unknown',
  }));
  push('server', servers, publicServerDto, (d, id) => String(d.label ?? d.host ?? `server-${id}`), (d) => ({
    host: d.host ?? null, port: d.port == null ? null : Number(d.port), osType: d.os_type ?? null,
    lastCheckAt: d.last_check_at ? new Date(d.last_check_at).toISOString() : null, collectionEnabled: Boolean(d.collection_enabled),
  }));
  push('network_device', devices, publicNetworkDeviceDto, (d, id) => String(d.label ?? d.name ?? d.host ?? `network-device-${id}`), (d) => ({
    host: d.host ?? null, site: d.site ?? null, vendor: d.vendor ?? null, model: d.model ?? null,
    lastCheckAt: d.last_check_at ? new Date(d.last_check_at).toISOString() : null, collectionEnabled: Boolean(d.collection_enabled),
  }));
  if (options?.inventoryOnly) return Object.assign(result, { unavailableTypes });
  const states = await readHertzBeatBindingStates(result.map((i) => i.resource));
  return Object.assign(result.map((i) => attachBindingState(i, states)), { unavailableTypes });
}

export async function defaultHertzBeatObservations(ref: ResourceRef, actor: ActorContext, options: { metricIds?: string[]; limit?: number; now?: Date } = {}, reader: typeof readInvestigationMetrics = readInvestigationMetrics): Promise<Observation[]> {
  try {
    const data = await reader(actor, ref, { ...(options.metricIds?.length ? { ids: options.metricIds } : {}), ...(options.limit !== undefined ? { limit: options.limit } : {}) });
    const mapped = mapInvestigationMetricsToObservations(ref, data);
    return options.limit !== undefined ? mapped.slice(0, options.limit) : mapped;
  } catch (error) {
    if (error instanceof HertzBeatAccessChanged) throw new Error('RESOURCE_FORBIDDEN');
    if (error instanceof Error && error.message === 'HERTZBEAT_NOT_BOUND') return [];
    throw error;
  }
}

async function defaultAlerts(ref: ResourceRef, actor: ActorContext, limit = MAX_ALERTS): Promise<Array<Record<string, unknown>>> {
  try { return (await readInvestigationAlerts(actor, { resource: ref, limit })).alerts as unknown as Array<Record<string, unknown>>; }
  catch (error) { if (error instanceof Error && error.message === 'HERTZBEAT_NOT_BOUND') return []; throw error; }
}

export const resourceDiagnosticService = new ResourceDiagnosticService({
  list: defaultList,
  detail: async (ref, actor, options) => {
    const detail = await resourceService.detail(actor, ref);
    return !detail || options?.inventoryOnly ? detail : attachBindingState(detail, await readHertzBeatBindingStates([ref]));
  },
  observations: (ref, actor, options) => defaultHertzBeatObservations(ref, actor, options),
  relations: async (ref, actor) => resourceService.currentRelations(actor, ref),
  alerts: defaultAlerts,
}, { reloadActor: (actor) => actorContextService.revalidateActor(actor, actor.requestId), useHertzBeat: () => true });
