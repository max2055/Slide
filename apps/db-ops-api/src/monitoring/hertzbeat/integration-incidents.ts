import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { HertzBeatResult } from './client.js';
import { HertzBeatReadError } from './direct-reader.js';
import {
  hertzBeatIntegrationIncidentKinds, hertzBeatIntegrationResolutionCodes,
  type HertzBeatIntegrationIncidentItem, type HertzBeatIntegrationIncidentKind, type HertzBeatIntegrationIncidentSeverity,
  type HertzBeatIntegrationIncidentStatus, type HertzBeatIntegrationIncidentStatusFilter, type HertzBeatIntegrationResolutionCode,
} from './events-contract.js';
import { eventPollIntervalMs } from './events-source.js';

export interface IncidentQueryExecutor { execute(sql: string, values?: any[]): Promise<any>; }
export interface HertzBeatSyncObservationSnapshot {
  upstreamStatus: 'fresh' | 'stale' | 'unavailable'; lastSuccessAt: number | null; lastCompleteAt: number | null;
  scanStatus: 'complete' | 'incomplete' | 'unavailable'; lastCheckedAt: number | null; observedAt: number;
}
export interface SyncLaneOutcome { lane: 'alert' | 'group'; ok: boolean; error?: unknown; }
export interface SyncTickIncidentInput {
  sourceId: string; sourceKey?: string; observedAt: number; lanes: readonly SyncLaneOutcome[];
  observation: HertzBeatSyncObservationSnapshot; probeWarehouse?: (signal?: AbortSignal) => Promise<HertzBeatResult<{ available: boolean }>>; signal?: AbortSignal;
}
export type HertzBeatLifecycleState = { kind: 'active'; sourceId: string; sourceKey?: string } | { kind: 'disabled' } | { kind: 'unusable'; sourceId: string };
export interface HertzBeatIntegrationIncidentTrackerOptions {
  upstreamFailureThreshold?: number; authFailureThreshold?: number; syncStaleThresholdMs?: number;
  syncCompleteStaleMs?: number; syncIncompleteGraceMs?: number; warehouseProbeIntervalMs?: number;
}
export interface HertzBeatIntegrationIncidentTracker {
  reconcileLifecycle(pool: IncidentQueryExecutor, state: HertzBeatLifecycleState, observedAt: number): Promise<void>;
  recordSyncTick(pool: IncidentQueryExecutor, input: SyncTickIncidentInput): Promise<void>;
  reset(): void;
}

export const HERTZBEAT_INCIDENT_REASON_CODES = [
  'HERTZBEAT_AUTH_FAILED', 'HERTZBEAT_CREDENTIALS_UNUSABLE', 'HERTZBEAT_UPSTREAM_HTTP_5XX', 'HERTZBEAT_UPSTREAM_HTTP_4XX',
  'HERTZBEAT_ORIGIN_POLICY_DENIED', 'HERTZBEAT_ORIGIN_DNS_FAILED', 'HERTZBEAT_UPSTREAM_RESPONSE_INVALID',
  'HERTZBEAT_UPSTREAM_UNAVAILABLE', 'HERTZBEAT_SYNC_STALE', 'HERTZBEAT_SYNC_INCOMPLETE', 'HERTZBEAT_WAREHOUSE_UNAVAILABLE',
] as const;
export type HertzBeatIncidentReasonCode = typeof HERTZBEAT_INCIDENT_REASON_CODES[number];

const REASON_SUMMARIES: Readonly<Record<HertzBeatIncidentReasonCode, string>> = Object.freeze({
  HERTZBEAT_AUTH_FAILED: 'HertzBeat 认证失败，请核对监控集成凭据或令牌配置。',
  HERTZBEAT_CREDENTIALS_UNUSABLE: 'HertzBeat 已启用但已保存凭据不可用，请重新配置认证凭据。',
  HERTZBEAT_UPSTREAM_HTTP_5XX: 'HertzBeat 上游服务持续返回服务端错误，告警同步读取失败。',
  HERTZBEAT_UPSTREAM_HTTP_4XX: 'HertzBeat 上游接口拒绝读取请求，告警同步持续失败。',
  HERTZBEAT_ORIGIN_POLICY_DENIED: 'HertzBeat 接入地址被网络访问策略拒绝，无法建立读取连接。',
  HERTZBEAT_ORIGIN_DNS_FAILED: 'HertzBeat 接入地址域名解析失败，无法建立读取连接。',
  HERTZBEAT_UPSTREAM_RESPONSE_INVALID: 'HertzBeat 上游返回数据结构异常，告警同步持续失败。',
  HERTZBEAT_UPSTREAM_UNAVAILABLE: 'HertzBeat 读取入口持续不可用，告警同步连续失败。',
  HERTZBEAT_SYNC_STALE: 'HertzBeat 告警同步已滞后，未能按周期完成最新数据拉取。',
  HERTZBEAT_SYNC_INCOMPLETE: 'HertzBeat 告警分页扫描长期未完成完整覆盖，部分告警状态待核对。',
  HERTZBEAT_WAREHOUSE_UNAVAILABLE: 'HertzBeat 时序仓库状态不可用，历史指标查询可能受影响。',
});
const ALLOWED_REASON_CODES_BY_KIND: Readonly<Record<HertzBeatIntegrationIncidentKind, readonly HertzBeatIncidentReasonCode[]>> = Object.freeze({
  auth_failed: ['HERTZBEAT_AUTH_FAILED', 'HERTZBEAT_CREDENTIALS_UNUSABLE'],
  upstream_unavailable: ['HERTZBEAT_UPSTREAM_UNAVAILABLE', 'HERTZBEAT_UPSTREAM_HTTP_5XX', 'HERTZBEAT_UPSTREAM_HTTP_4XX', 'HERTZBEAT_ORIGIN_POLICY_DENIED', 'HERTZBEAT_ORIGIN_DNS_FAILED', 'HERTZBEAT_UPSTREAM_RESPONSE_INVALID'],
  sync_stale: ['HERTZBEAT_SYNC_STALE'],
  sync_incomplete: ['HERTZBEAT_SYNC_INCOMPLETE'],
  warehouse_unavailable: ['HERTZBEAT_WAREHOUSE_UNAVAILABLE'],
});
const SEVERITY_BY_KIND: Readonly<Record<HertzBeatIntegrationIncidentKind, HertzBeatIntegrationIncidentSeverity>> = Object.freeze({
  auth_failed: 'critical', upstream_unavailable: 'critical', sync_stale: 'warning', sync_incomplete: 'warning', warehouse_unavailable: 'warning',
});
const INCIDENT_KIND_SET = new Set<string>(hertzBeatIntegrationIncidentKinds);
const RESOLUTION_CODE_SET = new Set<string>(hertzBeatIntegrationResolutionCodes);
const SAFE_SOURCE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u;
const MAX_UINT32 = 4_294_967_295;

export const DEFAULT_UPSTREAM_FAILURE_THRESHOLD = 3;
export const DEFAULT_AUTH_FAILURE_THRESHOLD = 1;
export const DEFAULT_SYNC_STALE_THRESHOLD_MS = eventPollIntervalMs * 4;
export const DEFAULT_SYNC_COMPLETE_STALE_MS = 30 * 60_000;
export const DEFAULT_SYNC_INCOMPLETE_GRACE_MS = 10 * 60_000;
export const DEFAULT_WAREHOUSE_PROBE_INTERVAL_MS = 120_000;

export const isValidIncidentSourceId = (sourceId: unknown): sourceId is string => typeof sourceId === 'string' && SAFE_SOURCE_ID_RE.test(sourceId);
export const sanitizeIncidentReasonCode = (kind: HertzBeatIntegrationIncidentKind, rawCode?: unknown): HertzBeatIncidentReasonCode => {
  const allowed = ALLOWED_REASON_CODES_BY_KIND[kind];
  return typeof rawCode === 'string' && (allowed as readonly string[]).includes(rawCode) ? rawCode as HertzBeatIncidentReasonCode : allowed[0];
};
export const incidentSummaryForCode = (reasonCode: HertzBeatIncidentReasonCode): string => REASON_SUMMARIES[reasonCode];
export const incidentSeverityForKind = (kind: HertzBeatIntegrationIncidentKind): HertzBeatIntegrationIncidentSeverity => SEVERITY_BY_KIND[kind];
export const sanitizeResolutionCode = (raw: unknown): HertzBeatIntegrationResolutionCode | null =>
  typeof raw === 'string' && RESOLUTION_CODE_SET.has(raw) ? raw as HertzBeatIntegrationResolutionCode : null;

export function classifySyncLaneError(error: unknown): { kind: 'auth_failed' | 'upstream_unavailable'; reasonCode: HertzBeatIncidentReasonCode } {
  if (error instanceof HertzBeatReadError) {
    return error.failureKind === 'auth_failed'
      ? { kind: 'auth_failed', reasonCode: 'HERTZBEAT_AUTH_FAILED' }
      : { kind: 'upstream_unavailable', reasonCode: sanitizeIncidentReasonCode('upstream_unavailable', error.reasonCode) };
  }
  if (error instanceof Error) {
    if (error.message === 'HERTZBEAT_AUTH_FAILED') return { kind: 'auth_failed', reasonCode: 'HERTZBEAT_AUTH_FAILED' };
    if (error.message === 'HERTZBEAT_EVENT_PAGE_INVALID' || error.message === 'HERTZBEAT_RESPONSE_INVALID') {
      return { kind: 'upstream_unavailable', reasonCode: 'HERTZBEAT_UPSTREAM_RESPONSE_INVALID' };
    }
  }
  return { kind: 'upstream_unavailable', reasonCode: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' };
}

function normalizePositiveEpochMs(value: number): number {
  const rounded = Math.trunc(value);
  if (!Number.isSafeInteger(rounded) || rounded <= 0) throw new Error('HERTZBEAT_INCIDENT_TIMESTAMP_INVALID');
  return rounded;
}
const clampPositiveCounter = (v: number | undefined): number => v === undefined || !Number.isFinite(v) ? 1 : Math.min(MAX_UINT32, Math.max(1, Math.trunc(v)));

export async function recordActiveIntegrationIncident(executor: IncidentQueryExecutor, params: {
  sourceId: string; kind: HertzBeatIntegrationIncidentKind; reasonCode?: string; observedAt: number; consecutiveFailures?: number;
}): Promise<void> {
  if (!isValidIncidentSourceId(params.sourceId)) throw new Error('HERTZBEAT_INCIDENT_SOURCE_INVALID');
  const observedAt = normalizePositiveEpochMs(params.observedAt);
  const reasonCode = sanitizeIncidentReasonCode(params.kind, params.reasonCode);
  await executor.execute(
    `INSERT INTO hertzbeat_integration_incidents (source_id, incident_kind, status, severity, reason_code, summary, first_seen_ms, last_seen_ms, resolved_ms, resolution_code, occurrence_count, consecutive_failures)
     VALUES (?, ?, 'active', ?, ?, ?, ?, ?, NULL, NULL, 1, ?) AS incoming
     ON DUPLICATE KEY UPDATE
       severity = incoming.severity, reason_code = incoming.reason_code, summary = incoming.summary,
       last_seen_ms = GREATEST(hertzbeat_integration_incidents.last_seen_ms, incoming.last_seen_ms),
       occurrence_count = LEAST(hertzbeat_integration_incidents.occurrence_count + 1, ${MAX_UINT32}),
       consecutive_failures = LEAST(GREATEST(hertzbeat_integration_incidents.consecutive_failures + 1, incoming.consecutive_failures), ${MAX_UINT32})`,
    [params.sourceId, params.kind, incidentSeverityForKind(params.kind), reasonCode, incidentSummaryForCode(reasonCode), observedAt, observedAt, clampPositiveCounter(params.consecutiveFailures)],
  );
}

export async function hasActiveIntegrationIncident(executor: IncidentQueryExecutor, sourceId: string, kind: HertzBeatIntegrationIncidentKind): Promise<boolean> {
  if (!isValidIncidentSourceId(sourceId)) return false;
  const [rows] = await executor.execute(`SELECT 1 AS found FROM hertzbeat_integration_incidents WHERE source_id = ? AND incident_kind = ? AND status = 'active' LIMIT 1`, [sourceId, kind]) as [RowDataPacket[], unknown];
  return Array.isArray(rows) && rows.length > 0;
}

async function resolveWhere(executor: IncidentQueryExecutor, resolutionSql: string, whereSql: string, params: unknown[]): Promise<number> {
  const [result] = await executor.execute(
    `UPDATE hertzbeat_integration_incidents SET status = 'resolved', resolved_ms = GREATEST(last_seen_ms, ?), resolution_code = ${resolutionSql} WHERE ${whereSql}`,
    params,
  ) as [ResultSetHeader, unknown];
  return Number(result?.affectedRows ?? 0);
}

export const resolveIntegrationIncident = (executor: IncidentQueryExecutor, sourceId: string, kind: HertzBeatIntegrationIncidentKind, resolvedAt: number, resolutionCode: HertzBeatIntegrationResolutionCode = 'RECOVERED'): Promise<number> =>
  !isValidIncidentSourceId(sourceId) ? Promise.resolve(0)
    : resolveWhere(executor, '?', "source_id = ? AND incident_kind = ? AND status = 'active'", [normalizePositiveEpochMs(resolvedAt), sanitizeResolutionCode(resolutionCode) ?? 'RECOVERED', sourceId, kind]);

export const convergeActiveIncidentsForDisabled = (executor: IncidentQueryExecutor, resolvedAt: number): Promise<number> =>
  resolveWhere(executor, "'INTEGRATION_DISABLED'", "status = 'active'", [normalizePositiveEpochMs(resolvedAt)]);

export const convergeActiveIncidentsForSourceSwitch = (executor: IncidentQueryExecutor, activeSourceId: string, resolvedAt: number): Promise<number> =>
  !isValidIncidentSourceId(activeSourceId) ? Promise.resolve(0)
    : resolveWhere(executor, "'SOURCE_CHANGED'", "status = 'active' AND source_id <> ?", [normalizePositiveEpochMs(resolvedAt), activeSourceId]);

interface IncidentRow extends RowDataPacket {
  id: number | string; source_id: string; incident_kind: string; status: string; severity: string; reason_code: string;
  summary: string; first_seen_ms: number | string; last_seen_ms: number | string; resolved_ms: number | string | null;
  resolution_code: string | null; occurrence_count: number | string; consecutive_failures: number | string;
}

function projectIncidentRow(row: IncidentRow): HertzBeatIntegrationIncidentItem | null {
  const id = Number(row.id), firstSeenAt = Number(row.first_seen_ms), lastSeenAt = Number(row.last_seen_ms);
  const resolvedAt = row.resolved_ms == null ? null : Number(row.resolved_ms);
  if (!Number.isSafeInteger(id) || id <= 0 || !isValidIncidentSourceId(row.source_id) || !INCIDENT_KIND_SET.has(row.incident_kind)
    || (row.status !== 'active' && row.status !== 'resolved') || !Number.isSafeInteger(firstSeenAt) || firstSeenAt <= 0
    || !Number.isSafeInteger(lastSeenAt) || lastSeenAt <= 0 || (resolvedAt !== null && (!Number.isSafeInteger(resolvedAt) || resolvedAt <= 0))) return null;
  const incidentKind = row.incident_kind as HertzBeatIntegrationIncidentKind, status = row.status as HertzBeatIntegrationIncidentStatus;
  const reasonCode = sanitizeIncidentReasonCode(incidentKind, row.reason_code);
  return {
    id, sourceId: row.source_id, incidentKind, status,
    severity: row.severity === 'critical' || row.severity === 'warning' ? row.severity : incidentSeverityForKind(incidentKind),
    reasonCode, summary: incidentSummaryForCode(reasonCode), firstSeenAt, lastSeenAt,
    resolvedAt: status === 'resolved' ? resolvedAt : null,
    resolutionCode: status === 'resolved' ? sanitizeResolutionCode(row.resolution_code) : null,
    occurrenceCount: clampPositiveCounter(Number(row.occurrence_count)),
    consecutiveFailures: clampPositiveCounter(Number(row.consecutive_failures)),
  };
}

export async function listIntegrationIncidents(executor: IncidentQueryExecutor, options: {
  status: HertzBeatIntegrationIncidentStatusFilter; limit: number; offset: number;
}): Promise<{ activeCount: number; resolvedCount: number; total: number; items: HertzBeatIntegrationIncidentItem[]; nextOffset: number | null }> {
  const [countsRows] = await executor.execute(
    `SELECT COALESCE(SUM(status = 'active'), 0) AS active_count, COALESCE(SUM(status = 'resolved'), 0) AS resolved_count FROM hertzbeat_integration_incidents`,
  ) as [Array<{ active_count: number | string | null; resolved_count: number | string | null }>, unknown];
  const activeCount = Math.max(0, Number(countsRows?.[0]?.active_count ?? 0));
  const resolvedCount = Math.max(0, Number(countsRows?.[0]?.resolved_count ?? 0));
  const total = options.status === 'active' ? activeCount : options.status === 'resolved' ? resolvedCount : activeCount + resolvedCount;
  const whereClause = options.status === 'all' ? '' : 'WHERE status = ?';
  const orderClause = options.status === 'active'
    ? "ORDER BY CASE severity WHEN 'critical' THEN 0 ELSE 1 END, last_seen_ms DESC, id DESC"
    : options.status === 'resolved' ? 'ORDER BY resolved_ms DESC, last_seen_ms DESC, id DESC' : "ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, last_seen_ms DESC, id DESC";
  const [rows] = await executor.execute(
    `SELECT id, source_id, incident_kind, status, severity, reason_code, summary, first_seen_ms, last_seen_ms, resolved_ms, resolution_code, occurrence_count, consecutive_failures
       FROM hertzbeat_integration_incidents ${whereClause} ${orderClause} LIMIT ? OFFSET ?`,
    options.status === 'all' ? [options.limit + 1, options.offset] : [options.status, options.limit + 1, options.offset],
  ) as [IncidentRow[], unknown];
  const rawRows = Array.isArray(rows) ? rows : [];
  const items = rawRows.slice(0, options.limit).map(projectIncidentRow).filter((item): item is HertzBeatIntegrationIncidentItem => item !== null);
  return { activeCount, resolvedCount, total, items, nextOffset: rawRows.length > options.limit && options.offset + options.limit <= 100_000 ? options.offset + options.limit : null };
}

export function createHertzBeatIntegrationIncidentTracker(options: HertzBeatIntegrationIncidentTrackerOptions = {}): HertzBeatIntegrationIncidentTracker {
  const upstreamFailureThreshold = Math.max(1, Math.trunc(options.upstreamFailureThreshold ?? DEFAULT_UPSTREAM_FAILURE_THRESHOLD));
  const authFailureThreshold = Math.max(1, Math.trunc(options.authFailureThreshold ?? DEFAULT_AUTH_FAILURE_THRESHOLD));
  const syncStaleThresholdMs = Math.max(1_000, Math.trunc(options.syncStaleThresholdMs ?? DEFAULT_SYNC_STALE_THRESHOLD_MS));
  const syncCompleteStaleMs = Math.max(1_000, Math.trunc(options.syncCompleteStaleMs ?? DEFAULT_SYNC_COMPLETE_STALE_MS));
  const syncIncompleteGraceMs = Math.max(0, Math.trunc(options.syncIncompleteGraceMs ?? DEFAULT_SYNC_INCOMPLETE_GRACE_MS));
  const warehouseProbeIntervalMs = Math.max(0, Math.trunc(options.warehouseProbeIntervalMs ?? DEFAULT_WAREHOUSE_PROBE_INTERVAL_MS));

  let activeSourceKey: string | null = null, convergedSourceId: string | null = null;
  let upstreamFailures = 0, authFailures = 0, syncStaleCount = 0, syncIncompleteCount = 0, warehouseFailures = 0;
  let incompleteSinceMs: number | null = null, lastWarehouseProbeAt: number | null = null;

  const resetStreaks = () => { upstreamFailures = authFailures = syncStaleCount = syncIncompleteCount = warehouseFailures = 0; incompleteSinceMs = lastWarehouseProbeAt = null; };
  const recordIfReached = async (pool: IncidentQueryExecutor, sourceId: string, kind: HertzBeatIntegrationIncidentKind, reasonCode: string, observedAt: number, count: number, threshold = 1) => {
    if (count >= threshold || await hasActiveIntegrationIncident(pool, sourceId, kind)) {
      await recordActiveIntegrationIncident(pool, { sourceId, kind, reasonCode, observedAt, consecutiveFailures: count });
    }
  };

  async function reconcileLifecycle(pool: IncidentQueryExecutor, state: HertzBeatLifecycleState, observedAt: number): Promise<void> {
    if (state.kind === 'disabled') { activeSourceKey = convergedSourceId = null; resetStreaks(); await convergeActiveIncidentsForDisabled(pool, observedAt); return; }
    if (!isValidIncidentSourceId(state.sourceId)) return;
    const nextKey = state.kind === 'unusable' ? `unusable:${state.sourceId}` : (state.sourceKey ?? state.sourceId);
    if (activeSourceKey !== nextKey) { activeSourceKey = nextKey; resetStreaks(); }
    if (convergedSourceId !== state.sourceId) { await convergeActiveIncidentsForSourceSwitch(pool, state.sourceId, observedAt); convergedSourceId = state.sourceId; }
    if (state.kind === 'unusable') {
      await recordActiveIntegrationIncident(pool, { sourceId: state.sourceId, kind: 'auth_failed', reasonCode: 'HERTZBEAT_CREDENTIALS_UNUSABLE', observedAt, consecutiveFailures: ++authFailures });
    }
  }

  async function recordSyncTick(pool: IncidentQueryExecutor, input: SyncTickIncidentInput): Promise<void> {
    const { sourceId, sourceKey, observedAt, lanes, observation, probeWarehouse, signal } = input;
    signal?.throwIfAborted();
    await reconcileLifecycle(pool, { kind: 'active', sourceId, sourceKey }, observedAt);

    const failedLanes = lanes.filter((l) => !l.ok), classified = failedLanes.map((l) => classifySyncLaneError(l.error));
    const authFailure = classified.find((e) => e.kind === 'auth_failed'), upstreamFailure = classified.find((e) => e.kind === 'upstream_unavailable');

    if (authFailure) await recordIfReached(pool, sourceId, 'auth_failed', authFailure.reasonCode, observedAt, ++authFailures, authFailureThreshold);
    else if (lanes.some((l) => l.ok)) { authFailures = 0; await resolveIntegrationIncident(pool, sourceId, 'auth_failed', observedAt, 'RECOVERED'); }

    if (upstreamFailure) await recordIfReached(pool, sourceId, 'upstream_unavailable', upstreamFailure.reasonCode, observedAt, ++upstreamFailures, upstreamFailureThreshold);
    else if (lanes.length > 0 && !failedLanes.length) { upstreamFailures = 0; await resolveIntegrationIncident(pool, sourceId, 'upstream_unavailable', observedAt, 'RECOVERED'); }

    const lagMs = observation.lastSuccessAt === null ? null : observedAt - observation.lastSuccessAt;
    if (lagMs !== null && lagMs > syncStaleThresholdMs) {
      await recordActiveIntegrationIncident(pool, { sourceId, kind: 'sync_stale', reasonCode: 'HERTZBEAT_SYNC_STALE', observedAt, consecutiveFailures: ++syncStaleCount });
    } else if (lagMs !== null && lagMs <= syncStaleThresholdMs && observation.upstreamStatus !== 'unavailable') {
      syncStaleCount = 0; await resolveIntegrationIncident(pool, sourceId, 'sync_stale', observedAt, 'RECOVERED');
    }

    if (observation.scanStatus === 'complete') {
      incompleteSinceMs = null; syncIncompleteCount = 0;
      await resolveIntegrationIncident(pool, sourceId, 'sync_incomplete', observedAt, 'RECOVERED');
    } else if (observation.scanStatus === 'incomplete') {
      const shouldRecord = observation.lastCompleteAt !== null
        ? observedAt - observation.lastCompleteAt > syncCompleteStaleMs
        : ((incompleteSinceMs ??= observedAt), observedAt - incompleteSinceMs >= syncIncompleteGraceMs || await hasActiveIntegrationIncident(pool, sourceId, 'sync_incomplete'));
      if (shouldRecord) await recordActiveIntegrationIncident(pool, { sourceId, kind: 'sync_incomplete', reasonCode: 'HERTZBEAT_SYNC_INCOMPLETE', observedAt, consecutiveFailures: ++syncIncompleteCount });
    }

    if (probeWarehouse && !authFailure && !upstreamFailure && (lastWarehouseProbeAt === null || observedAt - lastWarehouseProbeAt >= warehouseProbeIntervalMs)) {
      signal?.throwIfAborted();
      lastWarehouseProbeAt = observedAt;
      const res = await probeWarehouse(signal).catch((): HertzBeatResult<{ available: boolean }> => ({ kind: 'upstream_unavailable', reason: 'REQUEST_FAILED' }));
      signal?.throwIfAborted();
      if (res.kind === 'found') {
        if (!res.data.available) await recordActiveIntegrationIncident(pool, { sourceId, kind: 'warehouse_unavailable', reasonCode: 'HERTZBEAT_WAREHOUSE_UNAVAILABLE', observedAt, consecutiveFailures: ++warehouseFailures });
        else { warehouseFailures = 0; await resolveIntegrationIncident(pool, sourceId, 'warehouse_unavailable', observedAt, 'RECOVERED'); }
      } else if (res.kind === 'auth_failed') {
        await recordIfReached(pool, sourceId, 'auth_failed', 'HERTZBEAT_AUTH_FAILED', observedAt, ++authFailures, authFailureThreshold);
      }
    }
  }

  return { reconcileLifecycle, recordSyncTick, reset() { activeSourceKey = convergedSourceId = null; resetStreaks(); } };
}
