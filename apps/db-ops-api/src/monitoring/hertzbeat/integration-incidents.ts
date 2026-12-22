import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { HertzBeatResult } from './client.js';
import { HertzBeatReadError } from './direct-reader.js';
import {
  hertzBeatIntegrationIncidentKinds,
  hertzBeatIntegrationResolutionCodes,
  type HertzBeatIntegrationIncidentItem,
  type HertzBeatIntegrationIncidentKind,
  type HertzBeatIntegrationIncidentSeverity,
  type HertzBeatIntegrationIncidentStatus,
  type HertzBeatIntegrationIncidentStatusFilter,
  type HertzBeatIntegrationResolutionCode,
} from './events-contract.js';
import { eventPollIntervalMs } from './events-source.js';

export interface IncidentQueryExecutor {
  execute(sql: string, values?: any[]): Promise<any>;
}

export interface HertzBeatSyncObservationSnapshot {
  upstreamStatus: 'fresh' | 'stale' | 'unavailable';
  lastSuccessAt: number | null;
  lastCompleteAt: number | null;
  scanStatus: 'complete' | 'incomplete' | 'unavailable';
  lastCheckedAt: number | null;
  observedAt: number;
}

export interface SyncLaneOutcome {
  lane: 'alert' | 'group';
  ok: boolean;
  error?: unknown;
}

export interface SyncTickIncidentInput {
  sourceId: string;
  sourceKey?: string;
  observedAt: number;
  lanes: readonly SyncLaneOutcome[];
  observation: HertzBeatSyncObservationSnapshot;
  probeWarehouse?: (signal?: AbortSignal) => Promise<HertzBeatResult<{ available: boolean }>>;
  signal?: AbortSignal;
}

export type HertzBeatLifecycleState =
  | { kind: 'active'; sourceId: string; sourceKey?: string }
  | { kind: 'disabled' }
  | { kind: 'unusable'; sourceId: string };

export interface HertzBeatIntegrationIncidentTrackerOptions {
  /** Consecutive failing sync ticks before opening `upstream_unavailable` (default 3). */
  upstreamFailureThreshold?: number;
  /** Consecutive failing auth ticks before opening `auth_failed` (default 1). */
  authFailureThreshold?: number;
  /** Max allowed age since last successful sync before opening `sync_stale` (default 4 * poll interval = 2m). */
  syncStaleThresholdMs?: number;
  /** Max allowed age since last full scan before opening `sync_incomplete` (default 30m). */
  syncCompleteStaleMs?: number;
  /** Grace period when no complete scan has ever finished yet (default 10m). */
  syncIncompleteGraceMs?: number;
  /** Minimum interval between low-frequency `/api/warehouse/storage/status` probes (default 2m). */
  warehouseProbeIntervalMs?: number;
}

export const HERTZBEAT_INCIDENT_REASON_CODES = [
  'HERTZBEAT_AUTH_FAILED',
  'HERTZBEAT_CREDENTIALS_UNUSABLE',
  'HERTZBEAT_UPSTREAM_HTTP_5XX',
  'HERTZBEAT_UPSTREAM_HTTP_4XX',
  'HERTZBEAT_ORIGIN_POLICY_DENIED',
  'HERTZBEAT_ORIGIN_DNS_FAILED',
  'HERTZBEAT_UPSTREAM_RESPONSE_INVALID',
  'HERTZBEAT_UPSTREAM_UNAVAILABLE',
  'HERTZBEAT_SYNC_STALE',
  'HERTZBEAT_SYNC_INCOMPLETE',
  'HERTZBEAT_WAREHOUSE_UNAVAILABLE',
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
  upstream_unavailable: [
    'HERTZBEAT_UPSTREAM_UNAVAILABLE',
    'HERTZBEAT_UPSTREAM_HTTP_5XX',
    'HERTZBEAT_UPSTREAM_HTTP_4XX',
    'HERTZBEAT_ORIGIN_POLICY_DENIED',
    'HERTZBEAT_ORIGIN_DNS_FAILED',
    'HERTZBEAT_UPSTREAM_RESPONSE_INVALID',
  ],
  sync_stale: ['HERTZBEAT_SYNC_STALE'],
  sync_incomplete: ['HERTZBEAT_SYNC_INCOMPLETE'],
  warehouse_unavailable: ['HERTZBEAT_WAREHOUSE_UNAVAILABLE'],
});

const SEVERITY_BY_KIND: Readonly<Record<HertzBeatIntegrationIncidentKind, HertzBeatIntegrationIncidentSeverity>> = Object.freeze({
  auth_failed: 'critical',
  upstream_unavailable: 'critical',
  sync_stale: 'warning',
  sync_incomplete: 'warning',
  warehouse_unavailable: 'warning',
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

export function isValidIncidentSourceId(sourceId: unknown): sourceId is string {
  return typeof sourceId === 'string' && SAFE_SOURCE_ID_RE.test(sourceId);
}

export function sanitizeIncidentReasonCode(
  kind: HertzBeatIntegrationIncidentKind,
  rawCode?: unknown,
): HertzBeatIncidentReasonCode {
  const allowed = ALLOWED_REASON_CODES_BY_KIND[kind];
  if (typeof rawCode === 'string' && (allowed as readonly string[]).includes(rawCode)) {
    return rawCode as HertzBeatIncidentReasonCode;
  }
  return allowed[0];
}

export function incidentSummaryForCode(reasonCode: HertzBeatIncidentReasonCode): string {
  return REASON_SUMMARIES[reasonCode];
}

export function incidentSeverityForKind(kind: HertzBeatIntegrationIncidentKind): HertzBeatIntegrationIncidentSeverity {
  return SEVERITY_BY_KIND[kind];
}

export function sanitizeResolutionCode(raw: unknown): HertzBeatIntegrationResolutionCode | null {
  if (typeof raw === 'string' && RESOLUTION_CODE_SET.has(raw)) {
    return raw as HertzBeatIntegrationResolutionCode;
  }
  return null;
}

export function classifySyncLaneError(error: unknown): {
  kind: 'auth_failed' | 'upstream_unavailable';
  reasonCode: HertzBeatIncidentReasonCode;
} {
  if (error instanceof HertzBeatReadError) {
    if (error.failureKind === 'auth_failed') {
      return { kind: 'auth_failed', reasonCode: 'HERTZBEAT_AUTH_FAILED' };
    }
    return {
      kind: 'upstream_unavailable',
      reasonCode: sanitizeIncidentReasonCode('upstream_unavailable', error.reasonCode),
    };
  }
  if (error instanceof Error) {
    if (error.message === 'HERTZBEAT_AUTH_FAILED') {
      return { kind: 'auth_failed', reasonCode: 'HERTZBEAT_AUTH_FAILED' };
    }
    if (error.message === 'HERTZBEAT_EVENT_PAGE_INVALID' || error.message === 'HERTZBEAT_RESPONSE_INVALID') {
      return { kind: 'upstream_unavailable', reasonCode: 'HERTZBEAT_UPSTREAM_RESPONSE_INVALID' };
    }
  }
  return { kind: 'upstream_unavailable', reasonCode: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' };
}

function normalizePositiveEpochMs(value: number): number {
  const rounded = Math.trunc(value);
  if (!Number.isSafeInteger(rounded) || rounded <= 0) {
    throw new Error('HERTZBEAT_INCIDENT_TIMESTAMP_INVALID');
  }
  return rounded;
}

function clampPositiveCounter(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 1;
  return Math.min(MAX_UINT32, Math.max(1, Math.trunc(value)));
}

export async function recordActiveIntegrationIncident(
  executor: IncidentQueryExecutor,
  params: {
    sourceId: string;
    kind: HertzBeatIntegrationIncidentKind;
    reasonCode?: string;
    observedAt: number;
    consecutiveFailures?: number;
  },
): Promise<void> {
  if (!isValidIncidentSourceId(params.sourceId)) {
    throw new Error('HERTZBEAT_INCIDENT_SOURCE_INVALID');
  }
  const observedAt = normalizePositiveEpochMs(params.observedAt);
  const reasonCode = sanitizeIncidentReasonCode(params.kind, params.reasonCode);
  const summary = incidentSummaryForCode(reasonCode);
  const severity = incidentSeverityForKind(params.kind);
  const consecutiveFailures = clampPositiveCounter(params.consecutiveFailures);

  await executor.execute(
    `INSERT INTO hertzbeat_integration_incidents (
       source_id, incident_kind, status, severity, reason_code, summary,
       first_seen_ms, last_seen_ms, resolved_ms, resolution_code,
       occurrence_count, consecutive_failures
     ) VALUES (?, ?, 'active', ?, ?, ?, ?, ?, NULL, NULL, 1, ?) AS incoming
     ON DUPLICATE KEY UPDATE
       severity = incoming.severity,
       reason_code = incoming.reason_code,
       summary = incoming.summary,
       last_seen_ms = GREATEST(hertzbeat_integration_incidents.last_seen_ms, incoming.last_seen_ms),
       occurrence_count = LEAST(hertzbeat_integration_incidents.occurrence_count + 1, ${MAX_UINT32}),
       consecutive_failures = LEAST(GREATEST(hertzbeat_integration_incidents.consecutive_failures + 1, incoming.consecutive_failures), ${MAX_UINT32})`,
    [
      params.sourceId,
      params.kind,
      severity,
      reasonCode,
      summary,
      observedAt,
      observedAt,
      consecutiveFailures,
    ],
  );
}

export async function hasActiveIntegrationIncident(
  executor: IncidentQueryExecutor,
  sourceId: string,
  kind: HertzBeatIntegrationIncidentKind,
): Promise<boolean> {
  if (!isValidIncidentSourceId(sourceId)) return false;
  const [rows] = await executor.execute(
    `SELECT 1 AS found FROM hertzbeat_integration_incidents
      WHERE source_id = ? AND incident_kind = ? AND status = 'active' LIMIT 1`,
    [sourceId, kind],
  ) as [RowDataPacket[], unknown];
  return Array.isArray(rows) && rows.length > 0;
}

export async function resolveIntegrationIncident(
  executor: IncidentQueryExecutor,
  sourceId: string,
  kind: HertzBeatIntegrationIncidentKind,
  resolvedAt: number,
  resolutionCode: HertzBeatIntegrationResolutionCode = 'RECOVERED',
): Promise<number> {
  if (!isValidIncidentSourceId(sourceId)) return 0;
  const ts = normalizePositiveEpochMs(resolvedAt);
  const safeResolution = sanitizeResolutionCode(resolutionCode) ?? 'RECOVERED';
  const [result] = await executor.execute(
    `UPDATE hertzbeat_integration_incidents
        SET status = 'resolved',
            resolved_ms = GREATEST(last_seen_ms, ?),
            resolution_code = ?
      WHERE source_id = ? AND incident_kind = ? AND status = 'active'`,
    [ts, safeResolution, sourceId, kind],
  ) as [ResultSetHeader, unknown];
  return Number(result?.affectedRows ?? 0);
}

export async function convergeActiveIncidentsForDisabled(
  executor: IncidentQueryExecutor,
  resolvedAt: number,
): Promise<number> {
  const ts = normalizePositiveEpochMs(resolvedAt);
  const [result] = await executor.execute(
    `UPDATE hertzbeat_integration_incidents
        SET status = 'resolved',
            resolved_ms = GREATEST(last_seen_ms, ?),
            resolution_code = 'INTEGRATION_DISABLED'
      WHERE status = 'active'`,
    [ts],
  ) as [ResultSetHeader, unknown];
  return Number(result?.affectedRows ?? 0);
}

export async function convergeActiveIncidentsForSourceSwitch(
  executor: IncidentQueryExecutor,
  activeSourceId: string,
  resolvedAt: number,
): Promise<number> {
  if (!isValidIncidentSourceId(activeSourceId)) return 0;
  const ts = normalizePositiveEpochMs(resolvedAt);
  const [result] = await executor.execute(
    `UPDATE hertzbeat_integration_incidents
        SET status = 'resolved',
            resolved_ms = GREATEST(last_seen_ms, ?),
            resolution_code = 'SOURCE_CHANGED'
      WHERE status = 'active' AND source_id <> ?`,
    [ts, activeSourceId],
  ) as [ResultSetHeader, unknown];
  return Number(result?.affectedRows ?? 0);
}

interface IncidentRow extends RowDataPacket {
  id: number | string;
  source_id: string;
  incident_kind: string;
  status: string;
  severity: string;
  reason_code: string;
  summary: string;
  first_seen_ms: number | string;
  last_seen_ms: number | string;
  resolved_ms: number | string | null;
  resolution_code: string | null;
  occurrence_count: number | string;
  consecutive_failures: number | string;
}

interface IncidentCountsRow extends RowDataPacket {
  active_count: number | string | null;
  resolved_count: number | string | null;
}

function projectIncidentRow(row: IncidentRow): HertzBeatIntegrationIncidentItem | null {
  const id = Number(row.id);
  const firstSeenAt = Number(row.first_seen_ms);
  const lastSeenAt = Number(row.last_seen_ms);
  const resolvedAt = row.resolved_ms === null || row.resolved_ms === undefined ? null : Number(row.resolved_ms);
  const occurrenceCount = Number(row.occurrence_count);
  const consecutiveFailures = Number(row.consecutive_failures);
  if (
    !Number.isSafeInteger(id) || id <= 0
    || !isValidIncidentSourceId(row.source_id)
    || !INCIDENT_KIND_SET.has(row.incident_kind)
    || (row.status !== 'active' && row.status !== 'resolved')
    || !Number.isSafeInteger(firstSeenAt) || firstSeenAt <= 0
    || !Number.isSafeInteger(lastSeenAt) || lastSeenAt <= 0
    || (resolvedAt !== null && (!Number.isSafeInteger(resolvedAt) || resolvedAt <= 0))
  ) {
    return null;
  }
  const incidentKind = row.incident_kind as HertzBeatIntegrationIncidentKind;
  const status = row.status as HertzBeatIntegrationIncidentStatus;
  // Re-enforce closed allowlist on read so unexpected DB text can never leak raw secrets/payloads.
  const reasonCode = sanitizeIncidentReasonCode(incidentKind, row.reason_code);
  const summary = incidentSummaryForCode(reasonCode);
  const severity = row.severity === 'critical' || row.severity === 'warning'
    ? row.severity
    : incidentSeverityForKind(incidentKind);
  return {
    id,
    sourceId: row.source_id,
    incidentKind,
    status,
    severity,
    reasonCode,
    summary,
    firstSeenAt,
    lastSeenAt,
    resolvedAt: status === 'resolved' ? resolvedAt : null,
    resolutionCode: status === 'resolved' ? sanitizeResolutionCode(row.resolution_code) : null,
    occurrenceCount: clampPositiveCounter(occurrenceCount),
    consecutiveFailures: clampPositiveCounter(consecutiveFailures),
  };
}

export async function listIntegrationIncidents(
  executor: IncidentQueryExecutor,
  options: {
    status: HertzBeatIntegrationIncidentStatusFilter;
    limit: number;
    offset: number;
  },
): Promise<{
  activeCount: number;
  resolvedCount: number;
  total: number;
  items: HertzBeatIntegrationIncidentItem[];
  nextOffset: number | null;
}> {
  const [countsRows] = await executor.execute(
    `SELECT
       COALESCE(SUM(status = 'active'), 0) AS active_count,
       COALESCE(SUM(status = 'resolved'), 0) AS resolved_count
     FROM hertzbeat_integration_incidents`,
  ) as [IncidentCountsRow[], unknown];
  const countsRow = Array.isArray(countsRows) ? countsRows[0] : undefined;
  const activeCount = Math.max(0, Number(countsRow?.active_count ?? 0));
  const resolvedCount = Math.max(0, Number(countsRow?.resolved_count ?? 0));
  const total = options.status === 'active'
    ? activeCount
    : options.status === 'resolved'
      ? resolvedCount
      : activeCount + resolvedCount;

  const whereClause = options.status === 'all' ? '' : 'WHERE status = ?';
  const orderClause = options.status === 'active'
    ? "ORDER BY CASE severity WHEN 'critical' THEN 0 ELSE 1 END, last_seen_ms DESC, id DESC"
    : options.status === 'resolved'
      ? 'ORDER BY resolved_ms DESC, last_seen_ms DESC, id DESC'
      : "ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, last_seen_ms DESC, id DESC";
  const queryParams: unknown[] = options.status === 'all'
    ? [options.limit + 1, options.offset]
    : [options.status, options.limit + 1, options.offset];

  const [rows] = await executor.execute(
    `SELECT id, source_id, incident_kind, status, severity, reason_code, summary,
            first_seen_ms, last_seen_ms, resolved_ms, resolution_code,
            occurrence_count, consecutive_failures
       FROM hertzbeat_integration_incidents
       ${whereClause}
       ${orderClause}
      LIMIT ? OFFSET ?`,
    queryParams,
  ) as [IncidentRow[], unknown];
  const rawRows = Array.isArray(rows) ? rows : [];
  const hasMore = rawRows.length > options.limit;
  const items = rawRows
    .slice(0, options.limit)
    .map(projectIncidentRow)
    .filter((item): item is HertzBeatIntegrationIncidentItem => item !== null);
  const nextOffset = hasMore && options.offset + options.limit <= 100_000
    ? options.offset + options.limit
    : null;

  return { activeCount, resolvedCount, total, items, nextOffset };
}

export interface HertzBeatIntegrationIncidentTracker {
  reconcileLifecycle(pool: IncidentQueryExecutor, state: HertzBeatLifecycleState, observedAt: number): Promise<void>;
  recordSyncTick(pool: IncidentQueryExecutor, input: SyncTickIncidentInput): Promise<void>;
  reset(): void;
}

export function createHertzBeatIntegrationIncidentTracker(
  options: HertzBeatIntegrationIncidentTrackerOptions = {},
): HertzBeatIntegrationIncidentTracker {
  const upstreamFailureThreshold = Math.max(1, Math.trunc(options.upstreamFailureThreshold ?? DEFAULT_UPSTREAM_FAILURE_THRESHOLD));
  const authFailureThreshold = Math.max(1, Math.trunc(options.authFailureThreshold ?? DEFAULT_AUTH_FAILURE_THRESHOLD));
  const syncStaleThresholdMs = Math.max(1_000, Math.trunc(options.syncStaleThresholdMs ?? DEFAULT_SYNC_STALE_THRESHOLD_MS));
  const syncCompleteStaleMs = Math.max(1_000, Math.trunc(options.syncCompleteStaleMs ?? DEFAULT_SYNC_COMPLETE_STALE_MS));
  const syncIncompleteGraceMs = Math.max(0, Math.trunc(options.syncIncompleteGraceMs ?? DEFAULT_SYNC_INCOMPLETE_GRACE_MS));
  const warehouseProbeIntervalMs = Math.max(0, Math.trunc(options.warehouseProbeIntervalMs ?? DEFAULT_WAREHOUSE_PROBE_INTERVAL_MS));

  let activeSourceKey: string | null = null;
  let convergedSourceId: string | null = null;
  let upstreamFailures = 0;
  let authFailures = 0;
  let syncStaleCount = 0;
  let syncIncompleteCount = 0;
  let warehouseFailures = 0;
  let incompleteSinceMs: number | null = null;
  let lastWarehouseProbeAt: number | null = null;

  function resetStreaks() {
    upstreamFailures = 0;
    authFailures = 0;
    syncStaleCount = 0;
    syncIncompleteCount = 0;
    warehouseFailures = 0;
    incompleteSinceMs = null;
    lastWarehouseProbeAt = null;
  }

  async function reconcileLifecycle(
    pool: IncidentQueryExecutor,
    state: HertzBeatLifecycleState,
    observedAt: number,
  ): Promise<void> {
    if (state.kind === 'disabled') {
      activeSourceKey = null;
      convergedSourceId = null;
      resetStreaks();
      await convergeActiveIncidentsForDisabled(pool, observedAt);
      return;
    }

    if (state.kind === 'unusable') {
      if (!isValidIncidentSourceId(state.sourceId)) return;
      if (activeSourceKey !== `unusable:${state.sourceId}`) {
        activeSourceKey = `unusable:${state.sourceId}`;
        resetStreaks();
      }
      if (convergedSourceId !== state.sourceId) {
        await convergeActiveIncidentsForSourceSwitch(pool, state.sourceId, observedAt);
        convergedSourceId = state.sourceId;
      }
      authFailures += 1;
      await recordActiveIntegrationIncident(pool, {
        sourceId: state.sourceId,
        kind: 'auth_failed',
        reasonCode: 'HERTZBEAT_CREDENTIALS_UNUSABLE',
        observedAt,
        consecutiveFailures: authFailures,
      });
      return;
    }

    if (!isValidIncidentSourceId(state.sourceId)) return;
    const nextKey = state.sourceKey ?? state.sourceId;
    if (activeSourceKey !== nextKey) {
      activeSourceKey = nextKey;
      resetStreaks();
    }
    if (convergedSourceId !== state.sourceId) {
      await convergeActiveIncidentsForSourceSwitch(pool, state.sourceId, observedAt);
      convergedSourceId = state.sourceId;
    }
  }

  async function recordSyncTick(pool: IncidentQueryExecutor, input: SyncTickIncidentInput): Promise<void> {
    const { sourceId, sourceKey, observedAt, lanes, observation, probeWarehouse, signal } = input;
    signal?.throwIfAborted();
    await reconcileLifecycle(pool, { kind: 'active', sourceId, sourceKey }, observedAt);

    const failedLanes = lanes.filter((lane) => !lane.ok);
    const classified = failedLanes.map((lane) => classifySyncLaneError(lane.error));
    const authFailure = classified.find((entry) => entry.kind === 'auth_failed');
    const upstreamFailure = classified.find((entry) => entry.kind === 'upstream_unavailable');
    const anyLaneSucceeded = lanes.some((lane) => lane.ok);
    const allLanesSucceeded = lanes.length > 0 && failedLanes.length === 0;

    // 1. Auth failures
    if (authFailure) {
      authFailures += 1;
      if (authFailures >= authFailureThreshold || await hasActiveIntegrationIncident(pool, sourceId, 'auth_failed')) {
        await recordActiveIntegrationIncident(pool, {
          sourceId,
          kind: 'auth_failed',
          reasonCode: authFailure.reasonCode,
          observedAt,
          consecutiveFailures: authFailures,
        });
      }
    } else if (anyLaneSucceeded) {
      authFailures = 0;
      await resolveIntegrationIncident(pool, sourceId, 'auth_failed', observedAt, 'RECOVERED');
    }

    // 2. Upstream read entry unavailability (debounced to suppress single transient blips)
    if (upstreamFailure) {
      upstreamFailures += 1;
      if (
        upstreamFailures >= upstreamFailureThreshold
        || await hasActiveIntegrationIncident(pool, sourceId, 'upstream_unavailable')
      ) {
        await recordActiveIntegrationIncident(pool, {
          sourceId,
          kind: 'upstream_unavailable',
          reasonCode: upstreamFailure.reasonCode,
          observedAt,
          consecutiveFailures: upstreamFailures,
        });
      }
    } else if (allLanesSucceeded) {
      upstreamFailures = 0;
      await resolveIntegrationIncident(pool, sourceId, 'upstream_unavailable', observedAt, 'RECOVERED');
    }

    // 3. Sync stale observation
    const lastSuccessLagMs = observation.lastSuccessAt === null ? null : observedAt - observation.lastSuccessAt;
    const isSyncStale = lastSuccessLagMs !== null && lastSuccessLagMs > syncStaleThresholdMs;
    const isSyncFresh = lastSuccessLagMs !== null
      && lastSuccessLagMs <= syncStaleThresholdMs
      && observation.upstreamStatus !== 'unavailable';
    if (isSyncStale) {
      syncStaleCount += 1;
      await recordActiveIntegrationIncident(pool, {
        sourceId,
        kind: 'sync_stale',
        reasonCode: 'HERTZBEAT_SYNC_STALE',
        observedAt,
        consecutiveFailures: syncStaleCount,
      });
    } else if (isSyncFresh) {
      syncStaleCount = 0;
      await resolveIntegrationIncident(pool, sourceId, 'sync_stale', observedAt, 'RECOVERED');
    }

    // 4. Sync incomplete scan coverage
    if (observation.scanStatus === 'complete') {
      incompleteSinceMs = null;
      syncIncompleteCount = 0;
      await resolveIntegrationIncident(pool, sourceId, 'sync_incomplete', observedAt, 'RECOVERED');
    } else if (observation.scanStatus === 'incomplete') {
      let shouldRecordIncomplete = false;
      if (observation.lastCompleteAt !== null) {
        shouldRecordIncomplete = observedAt - observation.lastCompleteAt > syncCompleteStaleMs;
      } else {
        if (incompleteSinceMs === null) incompleteSinceMs = observedAt;
        shouldRecordIncomplete = observedAt - incompleteSinceMs >= syncIncompleteGraceMs
          || await hasActiveIntegrationIncident(pool, sourceId, 'sync_incomplete');
      }
      if (shouldRecordIncomplete) {
        syncIncompleteCount += 1;
        await recordActiveIntegrationIncident(pool, {
          sourceId,
          kind: 'sync_incomplete',
          reasonCode: 'HERTZBEAT_SYNC_INCOMPLETE',
          observedAt,
          consecutiveFailures: syncIncompleteCount,
        });
      }
    }

    // 5. Controlled low-frequency warehouse storage probe (skipped while auth/upstream is failing)
    if (
      probeWarehouse
      && !authFailure
      && !upstreamFailure
      && (lastWarehouseProbeAt === null || observedAt - lastWarehouseProbeAt >= warehouseProbeIntervalMs)
    ) {
      signal?.throwIfAborted();
      lastWarehouseProbeAt = observedAt;
      const warehouseResult = await probeWarehouse(signal).catch(
        (): HertzBeatResult<{ available: boolean }> => ({ kind: 'upstream_unavailable', reason: 'REQUEST_FAILED' }),
      );
      signal?.throwIfAborted();
      if (warehouseResult.kind === 'found') {
        if (warehouseResult.data.available === false) {
          warehouseFailures += 1;
          await recordActiveIntegrationIncident(pool, {
            sourceId,
            kind: 'warehouse_unavailable',
            reasonCode: 'HERTZBEAT_WAREHOUSE_UNAVAILABLE',
            observedAt,
            consecutiveFailures: warehouseFailures,
          });
        } else {
          warehouseFailures = 0;
          await resolveIntegrationIncident(pool, sourceId, 'warehouse_unavailable', observedAt, 'RECOVERED');
        }
      } else if (warehouseResult.kind === 'auth_failed') {
        authFailures += 1;
        if (authFailures >= authFailureThreshold || await hasActiveIntegrationIncident(pool, sourceId, 'auth_failed')) {
          await recordActiveIntegrationIncident(pool, {
            sourceId,
            kind: 'auth_failed',
            reasonCode: 'HERTZBEAT_AUTH_FAILED',
            observedAt,
            consecutiveFailures: authFailures,
          });
        }
      }
    }
  }

  return {
    reconcileLifecycle,
    recordSyncTick,
    reset() {
      activeSourceKey = null;
      convergedSourceId = null;
      resetStreaks();
    },
  };
}
