import { actorContextService, type ActorContext } from '../../auth/actor-context.js';
import { dbConnection } from '../../db-connection.js';
import type { ResourceRef } from '../../resources/types.js';
import type { HertzBeatBinding } from './bindings.js';
import { boundMetricSource, hertzBeatTarget, openBoundMetrics } from './bound-metrics.js';
import type { HertzBeatMetricRange } from './contract.js';
import { canReadEvent, countFiringResourceAlerts, eventExecutor, readEventProfiles } from './events-read.js';
import { configuredRules, readHertzBeatEventStatus } from './events-sync.js';
import { describeHertzBeatMetrics } from './metric-catalog.js';
import { HertzBeatAccessChanged } from './metrics.js';
import { canReadHertzBeatResource, canReadHertzBeatResourceScope, hasHertzBeatResourceGrant } from './resource-access.js';
import { projectMetricSeries, type ProjectionFocus } from './metric-projection.js';
const denied = () => new Error('RESOURCE_FORBIDDEN');
const unavailable = () => new Error('HERTZBEAT_MONITORING_UNAVAILABLE');
const tags = { source: 'hertzbeat' } as const;

type Window = { from: number; to: number };
type Selection = {
  ids?: string[];
  window?: Window;
  range?: HertzBeatMetricRange;
  seriesIndex?: number;
  limit?: number;
  focus?: ProjectionFocus;
  threshold?: number;
  preserveRaw?: boolean;
  signal?: AbortSignal;
};

const investigationAccess = { allowService: true } as const;

export async function discoverInvestigationMetrics(actor: ActorContext, resource: ResourceRef, signal?: AbortSignal) {
  const { binding, reauthorize, reader } = await openBoundMetrics(resource, actor, signal, investigationAccess);
  await reader.assertBoundMonitor(binding);
  if (!await reauthorize()) throw denied();
  return describeHertzBeatMetrics(binding.app, binding.historyFromMs !== undefined);
}

export async function readInvestigationMetrics(actor: ActorContext, resource: ResourceRef, selection: Selection = {}) {
  const { binding, reauthorize, reader } = await openBoundMetrics(resource, actor, selection.signal, investigationAccess);
  const definitions = describeHertzBeatMetrics(binding.app, binding.historyFromMs !== undefined);
  const requested = selection.ids ? [...new Set(selection.ids)] : definitions.map(definition => definition.id);
  const selected = requested.slice(0, 8);
  const maxAllowedLimit = selection.preserveRaw ? 10_000 : 100;
  const rowLimit = Math.min(maxAllowedLimit, Math.max(1, selection.limit ?? (selection.window || selection.range ? 60 : 20)));
  let rowsLeft = rowLimit;
  let truncated = selected.length < requested.length;
  const metrics = [];
  for (const [index, id] of selected.entries()) {
    selection.signal?.throwIfAborted();
    const definition = definitions.find(definition => definition.id === id);
    if (!definition) {
      metrics.push({ id, status: 'unsupported', reason: 'HERTZBEAT_METRIC_UNAVAILABLE' });
      continue;
    }
    if (rowsLeft === 0) { truncated = true; break; }
    try {
      if (selection.window || selection.range) {
        const window = selection.window;
        const from = window && Math.max(window.from, binding.historyFromMs ?? 0);
        const clipped = window !== undefined && window.from !== from;
        const result = window
          ? await reader.evidence(binding, id, from!, window.to, reauthorize)
          : await reader.query(binding, { operation: 'history', metricId: id, range: selection.range! }, reauthorize);
        if (!result || !('series' in result)) {
          metrics.push({ ...definition, status: 'unsupported', reason: 'HERTZBEAT_HISTORY_UNAVAILABLE' });
          continue;
        }
        const totalSeries = result.series.length;
        const series = selection.seriesIndex === undefined ? result.series : result.series.slice(selection.seriesIndex, selection.seriesIndex + 1);
        if (!series.length && totalSeries && selection.seriesIndex !== undefined) throw new Error('SERIES_INDEX_UNAVAILABLE');
        const budget = Math.max(1, Math.floor(rowsLeft / (selected.length - index)));
        const rawTotalPoints = series.reduce((sum, entry) => sum + entry.points.length, 0);
        let projected: Array<{ dimension?: string | null; points: Array<{ time: number; value: number | null }>; [key: string]: unknown }>;
        let omittedSeriesCount = 0;
        if (selection.preserveRaw && rawTotalPoints <= budget) {
          // Exact raw preservation for baseline aggregation: bypass lossy projection
          // completely when the raw series fits inside the requested point budget.
          projected = series.map(entry => ({
            ...entry,
            points: entry.points,
          }));
          rowsLeft -= rawTotalPoints;
        } else {
          const projectedResult = projectMetricSeries(series, {
            maxTotalPoints: budget,
            focus: selection.focus ?? 'balanced',
            threshold: selection.threshold,
            window: window ? { from: from!, to: window.to } : undefined,
          });
          rowsLeft -= projectedResult.totalOutputPoints;
          if (projectedResult.truncated) truncated = true;
          omittedSeriesCount = projectedResult.omittedSeriesCount;
          projected = projectedResult.series;
        }
        const hasSamples = projected.some(entry => entry.points.some(point => point.value !== null));
        const sampleStatus = result.status === 'available' ? !hasSamples ? 'empty' : clipped ? 'partial' : 'available' : result.status;
        const partial = sampleStatus === 'partial' && clipped;
        metrics.push({ ...definition, status: sampleStatus, series: projected,
          ...(omittedSeriesCount > 0 ? { omittedSeriesCount } : {}),
          ...('coverage' in result ? { coverage: partial ? 'partial' : result.coverage } : {}),
          ...(partial ? { reason: 'HERTZBEAT_WINDOW_CLIPPED_TO_BINDING' } : 'reason' in result ? { reason: result.reason } : {}),
          ...(selection.seriesIndex !== undefined ? { totalSeries, seriesIndex: selection.seriesIndex } : {}) });
      } else {
        const result = await reader.query(binding, { operation: 'latest', metricId: id }, reauthorize);
        if (!result || result.operation !== 'latest') throw unavailable();
        const totalSeries = result.rows.length;
        const candidates = selection.seriesIndex === undefined ? result.rows : result.rows.slice(selection.seriesIndex, selection.seriesIndex + 1);
        if (!candidates.length && totalSeries && selection.seriesIndex !== undefined) throw new Error('SERIES_INDEX_UNAVAILABLE');
        const rows = candidates.slice(0, rowsLeft);
        rowsLeft -= rows.length;
        if (rows.length < candidates.length) truncated = true;
        const status = result.status === 'available' && !rows.some(row => row.value !== null) ? 'empty' : result.status;
        metrics.push({ ...definition, status, time: result.time, staleAfterMs: result.staleAfterMs, rows,
          ...(selection.seriesIndex !== undefined ? { totalSeries, seriesIndex: selection.seriesIndex } : {}) });
      }
    } catch (error) {
      if (error instanceof HertzBeatAccessChanged || selection.signal?.aborted) throw error;
      const reason = error instanceof Error && error.message === 'SERIES_INDEX_UNAVAILABLE'
        ? error.message : 'HERTZBEAT_SAMPLE_UNAVAILABLE';
      metrics.push({ ...definition, status: 'unknown', reason });
    }
  }
  if (!await reauthorize()) throw denied();
  const status = !truncated && metrics.every(metric => metric.status === 'available') ? 'available'
    : metrics.every(metric => metric.status === 'empty') ? 'empty' : 'partial';
  return { ...tags, resource, monitorId: binding.monitorId, monitorRevision: binding.monitorRevision,
    status, truncated, metrics, ...(selection.window ? { window: selection.window } : {}),
    ...(selection.range ? { range: selection.range } : {}) };
}

export async function readInvestigationAlerts(actor: ActorContext, options: {
  resource?: ResourceRef; activeOnly?: boolean; severity?: 'emergency' | 'critical' | 'error' | 'warning' | 'info'; since?: number; limit: number;
}) {
  if (!canReadEvent(actor, 'alert:view', investigationAccess)) throw denied();
  const target = options.resource && hertzBeatTarget(options.resource);
  if (target && !hasHertzBeatResourceGrant(actor, target, investigationAccess)) throw denied();
  const config = await boundMetricSource();
  const pool = dbConnection.getPool();
  if (!pool) throw unavailable();
  const now = Date.now();
  const status = await readHertzBeatEventStatus(pool, config.sourceId, now);
  const rules = await configuredRules({ ...config, pool: () => pool });
  const connection = await pool.getConnection();
  try {
    await connection.execute('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    await connection.beginTransaction();
    const executor = eventExecutor(connection);
    const live = await actorContextService.revalidateActorOn(executor, actor, actor.requestId);
    if (!canReadEvent(live, 'alert:view', investigationAccess)
      || target && !await canReadHertzBeatResourceScope(live, target, executor, investigationAccess)) throw denied();
    const binding = target && config.bindings.find(binding =>
      binding.resourceKind === target.resourceKind && binding.resourceId === target.resourceId);
    if (target && !binding) throw new Error('HERTZBEAT_NOT_BOUND');
    if (binding && !await canReadHertzBeatResource(live, binding, executor, investigationAccess)) throw new Error('HERTZBEAT_BINDING_UNAVAILABLE');
    if (!target && live.resourceBoundary?.instanceIds.length && !config.bindings.some(binding => binding.resourceKind === 'instance'
      && hasHertzBeatResourceGrant(actor, binding, investigationAccess) && hasHertzBeatResourceGrant(live, binding, investigationAccess))) throw new Error('HERTZBEAT_NOT_BOUND');
    if (status.upstreamStatus !== 'fresh') throw new Error('HERTZBEAT_ALERT_SYNC_UNAVAILABLE');
    const visible = new Map<number, HertzBeatBinding>();
    const allowed = [];
    let partial = !target && (live.resourceBoundary?.instanceIds.some(id => !config.bindings.some(binding =>
      binding.resourceKind === 'instance' && binding.resourceId === id && hasHertzBeatResourceGrant(live, binding, investigationAccess))) ?? false);
    for (const rule of rules) {
      const bound = rule.binding;
      if (bound.resourceKind === 'platform' || (target ? bound.monitorId !== binding?.monitorId : bound.resourceKind !== 'instance')
        || !hasHertzBeatResourceGrant(actor, bound, investigationAccess) || !hasHertzBeatResourceGrant(live, bound, investigationAccess)) continue;
      if (!visible.has(bound.monitorId)) {
        if (!await canReadHertzBeatResource(live, bound, executor, investigationAccess)) { partial = true; continue; }
        visible.set(bound.monitorId, bound);
      }
      allowed.push(rule);
    }
    const profiles = await readEventProfiles(executor, config.sourceId, 'alert', allowed, rules, now, true, {
      offset: 0, limit: options.limit + 1, status: options.activeOnly ? 'open' : undefined,
      confirmedFiring: options.activeOnly, startedSince: options.since,
      severity: options.severity === 'error' ? 'emergency' : options.severity,
    });
    if (options.activeOnly) {
      const counts = await countFiringResourceAlerts(executor, config.sourceId, allowed, now);
      partial ||= [...counts.values()].some(row => row.alertsPartial === true);
    }
    partial ||= profiles.some(({ item }) => item.status === 'unknown' || item.status === 'pending');
    const current = await actorContextService.revalidateActorOn(executor, actor, actor.requestId);
    if (!canReadEvent(current, 'alert:view', investigationAccess)
      || target && !hasHertzBeatResourceGrant(current, target, investigationAccess)
      || [...visible.values()].some(binding => !hasHertzBeatResourceGrant(current, binding, investigationAccess))) throw denied();
    const more = profiles.length > options.limit;
    const alerts = profiles.slice(0, options.limit).map(({ item }) => ({
      ...tags, id: item.id, resource: item.resource, title: item.title, status: item.status,
      severity: item.severity, level: item.severity, startedAt: item.startedAt, endedAt: item.endedAt, lastSeenAt: item.lastSeenAt,
      created_at: new Date(item.startedAt).toISOString(),
      ...(item.resource?.type === 'instance' ? { instance_id: item.resource.id } : {}),
    }));
    await connection.commit();
    return { ...tags, alerts, total: more || partial ? null : alerts.length, partial, truncated: more, lastSuccessAt: status.lastSuccessAt };
  } catch (error) {
    await connection.rollback().catch(() => undefined);
    throw error;
  } finally {
    connection.release();
  }
}

export function monitoringToolFailure(error: unknown) {
  const code = error instanceof Error ? error.message : '';
  const explanations: Record<string, string> = {
    HERTZBEAT_NOT_BOUND: '该资源未关联监控任务',
    HERTZBEAT_BINDING_UNAVAILABLE: '当前无法确认资源与监控任务的关联',
    HERTZBEAT_ALERT_SYNC_UNAVAILABLE: '监控告警同步暂不可用',
    RESOURCE_FORBIDDEN: '无权读取此资源的监控证据',
    HERTZBEAT_ACCESS_CHANGED: '监控读取权限已变更',
  };
  return { success: false, status: 'error' as const, errorCode: Object.hasOwn(explanations, code) ? code : 'HERTZBEAT_MONITORING_UNAVAILABLE',
    error: Object.hasOwn(explanations, code) ? explanations[code] : '监控证据暂不可用' };
}
