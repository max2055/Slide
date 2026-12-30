import { actorContextService, type ActorContext } from '../../auth/actor-context.js';
import { dbConnection } from '../../db-connection.js';
import type { ResourceRef } from '../../resources/types.js';
import { redactSensitiveText } from '../../security/log-redaction.js';
import type { HertzBeatBinding } from './bindings.js';
import { boundMetricSource, hertzBeatTarget, openBoundMetrics } from './bound-metrics.js';
import type { HertzBeatMetricRange } from './contract.js';
import { HertzBeatReadError } from './direct-reader.js';
import { canReadEvent, countFiringResourceAlerts, eventExecutor, readEventProfiles } from './events-read.js';
import { configuredAlertBindings, readHertzBeatEventStatus } from './events-sync.js';
import { describeHertzBeatMetrics } from './metric-catalog.js';
import { HertzBeatAccessChanged, HertzBeatMonitorError } from './metrics.js';
import { canReadHertzBeatResource, canReadHertzBeatResourceScope, hasHertzBeatResourceGrant } from './resource-access.js';
import { projectMetricSeries, type ProjectionFocus } from './metric-projection.js';
const denied = () => new Error('RESOURCE_FORBIDDEN');
const unavailable = () => new Error('HERTZBEAT_MONITORING_UNAVAILABLE');
const tags = { source: 'hertzbeat' } as const;

const MONITORING_ERROR_EXPLANATIONS: Readonly<Record<string, string>> = Object.freeze({
  HERTZBEAT_NOT_ENABLED: 'HertzBeat 监控集成未启用或未配置',
  HERTZBEAT_CREDENTIALS_UNUSABLE: 'HertzBeat 已启用但已保存凭据不可用，请重新配置认证凭据',
  HERTZBEAT_NOT_BOUND: '该资源未关联监控任务',
  HERTZBEAT_BINDING_UNAVAILABLE: '当前无法确认资源与监控任务的关联',
  HERTZBEAT_MONITOR_NOT_FOUND: 'HertzBeat 中未找到已绑定的监控任务（可能已被删除）',
  HERTZBEAT_MONITOR_MISMATCH: 'Slide 绑定的资源端点或配置与 HertzBeat 远端监控任务不一致',
  HERTZBEAT_HISTORY_KEY_CONFLICT: 'HertzBeat 中存在多个相同实例地址的监控任务，无法唯一确认历史指标归属',
  HERTZBEAT_AUTH_FAILED: 'HertzBeat 认证失败，请核对监控集成凭据或令牌配置',
  HERTZBEAT_ORIGIN_POLICY_DENIED: 'HertzBeat 接入地址被网络访问策略拒绝',
  HERTZBEAT_ORIGIN_DNS_FAILED: 'HertzBeat 接入地址域名解析失败',
  HERTZBEAT_UPSTREAM_HTTP_5XX: 'HertzBeat 上游服务返回 5xx 错误',
  HERTZBEAT_UPSTREAM_HTTP_4XX: 'HertzBeat 上游接口拒绝读取请求（4xx）',
  HERTZBEAT_UPSTREAM_RESPONSE_INVALID: 'HertzBeat 上游返回数据结构异常',
  HERTZBEAT_UPSTREAM_UNAVAILABLE: 'HertzBeat 上游服务暂不可达或请求失败',
  HERTZBEAT_ALERT_SYNC_UNAVAILABLE: '监控告警同步暂不可用',
  RESOURCE_FORBIDDEN: '无权读取此资源的监控证据',
  HERTZBEAT_ACCESS_CHANGED: '监控读取权限已变更',
});

const MESSAGE_ERROR_CODES = new Set([
  'HERTZBEAT_NOT_ENABLED',
  'HERTZBEAT_CREDENTIALS_UNUSABLE',
  'HERTZBEAT_NOT_BOUND',
  'HERTZBEAT_BINDING_UNAVAILABLE',
  'HERTZBEAT_MONITOR_NOT_FOUND',
  'HERTZBEAT_AUTH_FAILED',
  'HERTZBEAT_ALERT_SYNC_UNAVAILABLE',
  'RESOURCE_FORBIDDEN',
  'HERTZBEAT_ACCESS_CHANGED',
]);

const MONITOR_LEVEL_FAILURE_REASONS = new Set([
  'HERTZBEAT_AUTH_FAILED',
  'HERTZBEAT_MONITOR_NOT_FOUND',
  'HERTZBEAT_MONITOR_MISMATCH',
  'HERTZBEAT_HISTORY_KEY_CONFLICT',
  'HERTZBEAT_ORIGIN_POLICY_DENIED',
  'HERTZBEAT_ORIGIN_DNS_FAILED',
]);

export function classifyMonitoringError(error: unknown): string | null {
  if (error instanceof HertzBeatReadError) {
    if (error.failureKind === 'auth_failed') return 'HERTZBEAT_AUTH_FAILED';
    return Object.hasOwn(MONITORING_ERROR_EXPLANATIONS, error.reasonCode)
      ? error.reasonCode
      : 'HERTZBEAT_UPSTREAM_UNAVAILABLE';
  }
  if (error instanceof HertzBeatMonitorError) {
    return Object.hasOwn(MONITORING_ERROR_EXPLANATIONS, error.reasonCode)
      ? error.reasonCode
      : 'HERTZBEAT_UPSTREAM_UNAVAILABLE';
  }
  if (error instanceof Error) {
    if (MESSAGE_ERROR_CODES.has(error.message)) return error.message;
    if (error.message === 'HERTZBEAT_RESPONSE_INVALID') return 'HERTZBEAT_UPSTREAM_RESPONSE_INVALID';
  }
  return null;
}

type Window = { from: number; to: number };
type Selection = {
  ids?: string[];
  window?: Window;
  range?: HertzBeatMetricRange;
  seriesIndex?: number;
  dimensionValue?: string;
  limit?: number;
  focus?: ProjectionFocus;
  threshold?: number;
  preserveRaw?: boolean;
  signal?: AbortSignal;
};

const investigationAccess = { allowService: true } as const;
const MAX_AVAILABLE_DIMENSIONS_SAMPLE = 16;
const REALTIME_HIGH_WATER_SORT_LIMIT = 256;

function matchesDimensionValue(dimension: string | null | undefined, target: string): boolean {
  if (typeof dimension !== 'string' || !dimension) return false;
  if (dimension === target) return true;
  return dimension.split(',').some(segment => {
    const eq = segment.indexOf('=');
    return eq > 0 && segment.slice(eq + 1).trim() === target;
  });
}

function collectAvailableDimensions<T extends { dimension?: string | null }>(items: readonly T[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (typeof item.dimension !== 'string' || !item.dimension) continue;
    const cleaned = redactSensitiveText(item.dimension.replace(/[\u0000-\u001F\u007F]+/g, '').trim()).slice(0, 128);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= MAX_AVAILABLE_DIMENSIONS_SAMPLE) break;
  }
  return out;
}

function selectSeries<T extends { dimension?: string | null }>(
  items: readonly T[],
  seriesIndex: number | undefined,
  dimensionValue: string | undefined,
) {
  if (seriesIndex !== undefined) {
    const sliced = items.slice(seriesIndex, seriesIndex + 1);
    if (!sliced.length && items.length) throw new Error('SERIES_INDEX_UNAVAILABLE');
    return { sliced, unmatchedDimension: false, meta: { totalSeries: items.length, seriesIndex } };
  }
  if (dimensionValue !== undefined) {
    const exact = items.filter(item => item.dimension === dimensionValue);
    const matched = exact.length ? exact : items.filter(item => matchesDimensionValue(item.dimension, dimensionValue));
    const unmatchedDimension = items.length > 0 && matched.length === 0;
    return {
      sliced: matched,
      unmatchedDimension,
      meta: {
        totalSeries: items.length,
        dimensionValue,
        ...(unmatchedDimension ? { availableDimensions: collectAvailableDimensions(items) } : {}),
      },
    };
  }
  return { sliced: [...items], unmatchedDimension: false, meta: {} };
}

function sortRealtimeDimensionalRows<T extends { dimension?: string | null; value: string | number | null }>(rows: readonly T[]): T[] {
  if (rows.length <= 1 || rows.length > REALTIME_HIGH_WATER_SORT_LIMIT) return [...rows];
  if (!rows.some(r => typeof r.dimension === 'string' && r.dimension.length > 0)) return [...rows];
  return rows
    .map((row, idx) => ({ row, idx }))
    .sort((a, b) => {
      const aFinite = typeof a.row.value === 'number' && Number.isFinite(a.row.value);
      const bFinite = typeof b.row.value === 'number' && Number.isFinite(b.row.value);
      if (aFinite && bFinite) return (b.row.value as number) - (a.row.value as number) || a.idx - b.idx;
      if (aFinite !== bFinite) return aFinite ? -1 : 1;
      return a.idx - b.idx;
    })
    .map(entry => entry.row);
}

export async function discoverInvestigationMetrics(actor: ActorContext, resource: ResourceRef, signal?: AbortSignal) {
  const { binding, reauthorize, reader } = await openBoundMetrics(resource, actor, signal, investigationAccess);
  await reader.assertBoundMonitor(binding);
  if (!await reauthorize()) throw denied();
  return describeHertzBeatMetrics(binding.app, binding.historyFromMs !== undefined);
}

export async function readInvestigationMetrics(actor: ActorContext, resource: ResourceRef, selection: Selection = {}) {
  const { binding, reauthorize, reader } = await openBoundMetrics(resource, actor, selection.signal, investigationAccess);
  const definitions = describeHertzBeatMetrics(binding.app, binding.historyFromMs !== undefined);
  const requested = selection.ids ? [...new Set(selection.ids)] : definitions.map(d => d.id);
  const selected = requested.slice(0, 8);
  let rowsLeft = Math.min(selection.preserveRaw ? 10_000 : 100, Math.max(1, selection.limit ?? (selection.window || selection.range ? 60 : 20)));
  let truncated = selected.length < requested.length;
  const metrics = [];
  let monitorFailureReason: string | null = null;
  for (const [index, id] of selected.entries()) {
    selection.signal?.throwIfAborted();
    const definition = definitions.find(d => d.id === id);
    if (!definition) { metrics.push({ id, status: 'unsupported', reason: 'HERTZBEAT_METRIC_UNAVAILABLE' }); continue; }
    if (rowsLeft === 0) { truncated = true; break; }
    if (monitorFailureReason && (!(selection.window || selection.range) || definition.history)) {
      metrics.push({ ...definition, status: 'unknown', reason: monitorFailureReason });
      continue;
    }
    try {
      if (selection.window || selection.range) {
        const win = selection.window;
        const from = win && Math.max(win.from, binding.historyFromMs ?? 0);
        const clipped = win !== undefined && win.from !== from;
        const result = win
          ? await reader.evidence(binding, id, from!, win.to, reauthorize)
          : await reader.query(binding, { operation: 'history', metricId: id, range: selection.range! }, reauthorize);
        if (!result || !('series' in result)) {
          metrics.push({ ...definition, status: 'unsupported', reason: 'HERTZBEAT_HISTORY_UNAVAILABLE' });
          continue;
        }
        const { sliced: series, unmatchedDimension, meta } = selectSeries(result.series, selection.seriesIndex, selection.dimensionValue);
        if (unmatchedDimension) {
          metrics.push({ ...definition, status: 'empty', reason: 'DIMENSION_VALUE_NOT_FOUND', series: [], ...meta });
          continue;
        }
        const budget = Math.max(1, Math.floor(rowsLeft / (selected.length - index)));
        const rawTotalPoints = series.reduce((sum, entry) => sum + entry.points.length, 0);
        let projected: Array<{ dimension?: string | null; points: Array<{ time: number; value: number | null }>; [key: string]: unknown }>;
        let omittedSeriesCount = 0;
        if (selection.preserveRaw && rawTotalPoints <= budget) {
          projected = series.map(entry => ({ ...entry, points: entry.points }));
          rowsLeft -= rawTotalPoints;
        } else {
          const proj = projectMetricSeries(series, {
            maxTotalPoints: budget, focus: selection.focus ?? 'balanced',
            threshold: selection.threshold, window: win ? { from: from!, to: win.to } : undefined,
          });
          rowsLeft -= proj.totalOutputPoints;
          if (proj.truncated) truncated = true;
          omittedSeriesCount = proj.omittedSeriesCount;
          projected = proj.series;
        }
        const hasSamples = projected.some(e => e.points.some(p => p.value !== null));
        const sampleStatus = result.status === 'available' ? !hasSamples ? 'empty' : clipped ? 'partial' : 'available' : result.status;
        const partial = sampleStatus === 'partial' && clipped;
        metrics.push({
          ...definition, status: sampleStatus, series: projected, ...meta,
          ...(omittedSeriesCount > 0 ? { omittedSeriesCount } : {}),
          ...('coverage' in result ? { coverage: partial ? 'partial' : result.coverage } : {}),
          ...(partial ? { reason: 'HERTZBEAT_WINDOW_CLIPPED_TO_BINDING' } : 'reason' in result ? { reason: result.reason } : {}),
        });
      } else {
        const result = await reader.query(binding, { operation: 'latest', metricId: id }, reauthorize);
        if (!result || result.operation !== 'latest') throw unavailable();
        const { sliced: picked, unmatchedDimension, meta } = selectSeries(result.rows, selection.seriesIndex, selection.dimensionValue);
        if (unmatchedDimension) {
          metrics.push({ ...definition, status: 'empty', reason: 'DIMENSION_VALUE_NOT_FOUND', time: result.time, staleAfterMs: result.staleAfterMs, rows: [], ...meta });
          continue;
        }
        const candidates = selection.seriesIndex === undefined && selection.dimensionValue === undefined
          ? sortRealtimeDimensionalRows(picked)
          : picked;
        const rows = candidates.slice(0, rowsLeft);
        rowsLeft -= rows.length;
        if (rows.length < candidates.length) truncated = true;
        const status = result.status === 'available' && !rows.some(r => r.value !== null) ? 'empty' : result.status;
        metrics.push({ ...definition, status, time: result.time, staleAfterMs: result.staleAfterMs, rows, ...meta });
      }
    } catch (error) {
      if (error instanceof HertzBeatAccessChanged || selection.signal?.aborted) throw error;
      const reason = error instanceof Error && error.message === 'SERIES_INDEX_UNAVAILABLE'
        ? error.message
        : (classifyMonitoringError(error) ?? 'HERTZBEAT_SAMPLE_UNAVAILABLE');
      if (MONITOR_LEVEL_FAILURE_REASONS.has(reason)) monitorFailureReason = reason;
      metrics.push({ ...definition, status: 'unknown', reason });
    }
  }
  if (!await reauthorize()) throw denied();
  const status = !truncated && metrics.every(m => m.status === 'available') ? 'available'
    : metrics.every(m => m.status === 'empty') ? 'empty' : 'partial';
  return {
    ...tags, resource, monitorId: binding.monitorId, monitorRevision: binding.monitorRevision, status, truncated, metrics,
    ...(selection.window ? { window: selection.window } : {}),
    ...(selection.range ? { range: selection.range } : {}),
  };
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
  const configured = configuredAlertBindings({ sourceId: config.sourceId, bindings: config.bindings });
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
    for (const entry of configured) {
      if (entry.kind === 'platform') continue;
      const bound = entry.binding;
      if ((target ? bound.monitorId !== binding?.monitorId : bound.resourceKind !== 'instance')
        || !hasHertzBeatResourceGrant(actor, bound, investigationAccess) || !hasHertzBeatResourceGrant(live, bound, investigationAccess)) continue;
      if (!visible.has(bound.monitorId)) {
        if (!await canReadHertzBeatResource(live, bound, executor, investigationAccess)) { partial = true; continue; }
        visible.set(bound.monitorId, bound);
      }
      allowed.push(entry);
    }
    const profiles = await readEventProfiles(executor, config.sourceId, 'alert', allowed, configured, now, true, {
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
  const code = classifyMonitoringError(error);
  return {
    success: false,
    status: 'error' as const,
    errorCode: code ?? 'HERTZBEAT_MONITORING_UNAVAILABLE',
    error: code ? MONITORING_ERROR_EXPLANATIONS[code] : '监控证据暂不可用',
  };
}
