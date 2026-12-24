import { Client } from 'pg';
import { databaseService } from '../database-service.js';
import { databaseMonitoringApp } from '../monitoring/hertzbeat/database-snapshots.js';
import type { AnyAgentTool } from '../tools/types.js';
import { sanitizeDiagnosticText } from './activity-redaction.js';
import {
  ACTIVITY_LIMITS,
  analyzeLockWaitGraph,
  compareNullableNumberDesc,
  compareNullableString,
  isHertzBeatDbEnabled,
  mergeEarliestIso,
  mergeMaxNumber,
  mergeNullableString,
  runDegradedSection,
  runDirectActivityTool,
  sliceBounded,
  toFiniteNumber,
  toIsoOrNull,
  toPositiveInt,
  type DegradedSection,
} from './activity-tool-runtime.js';

const denied = { success: false as const, errorCode: 'POSTGRES_INVESTIGATION_FORBIDDEN', error: '当前调查无权直连此实例' };

const LEGACY_ACTIVE_ROW_LIMIT = 50;
const APPLICATION_NAME_MAX_LEN = 64;

export interface PostgresActiveSessionRow {
  pid: number;
  database_name: string | null;
  state: string | null;
  wait_event_type: string | null;
  wait_event: string | null;
  duration_seconds: number | null;
  xact_age_seconds?: number | null;
  application_name?: string | null;
}

export interface PostgresSessionStateBucket {
  state: string;
  wait_event_type: string | null;
  session_count: number;
  max_state_age_seconds: number | null;
  max_xact_age_seconds: number | null;
}

export interface PostgresLockWaitEdge {
  waiting_pid: number;
  waiting_state: string | null;
  waiting_wait_event_type: string | null;
  waiting_wait_event: string | null;
  waiting_xact_age_seconds: number | null;
  waiting_query_age_seconds: number | null;
  waiting_application_name: string | null;
  blocking_pid: number;
  blocking_state: string | null;
  blocking_wait_event_type: string | null;
  blocking_wait_event: string | null;
  blocking_xact_started: string | null;
  blocking_xact_age_seconds: number | null;
  blocking_query_age_seconds: number | null;
  blocking_application_name: string | null;
  lock_type: string | null;
  lock_mode: string | null;
}

export interface PostgresRootBlocker {
  pid: number;
  state: string | null;
  wait_event_type: string | null;
  wait_event: string | null;
  xact_started: string | null;
  xact_age_seconds: number | null;
  query_age_seconds: number | null;
  application_name: string | null;
  blocked_session_count: number;
  lock_types: string[];
  lock_modes: string[];
}

export interface PostgresLockChainSummary {
  edges: PostgresLockWaitEdge[];
  root_blockers: PostgresRootBlocker[];
  has_cycle: boolean;
  truncated: boolean;
  graph_complete: boolean;
  uncertainty_note?: string;
}

function sanitizePgErrorReason(err: unknown): string {
  const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
  if (typeof code === 'string' && /^[A-Z0-9_]{2,32}$/.test(code)) return code;
  return 'QUERY_UNAVAILABLE';
}

export function sanitizePostgresApplicationName(raw: unknown): string | null {
  return sanitizeDiagnosticText(raw, APPLICATION_NAME_MAX_LEN);
}

interface PostgresBlockerMeta {
  state: string | null;
  wait_event_type: string | null;
  wait_event: string | null;
  xact_started: string | null;
  xact_age_seconds: number | null;
  query_age_seconds: number | null;
  application_name: string | null;
  lockTypes: Set<string>;
  lockModes: Set<string>;
}

/**
 * Pure, order-independent PostgreSQL lock-wait chain analyzer:
 * - Canonicalizes and deduplicates waiting_pid -> blocking_pid edges
 * - Detects cycles deterministically via 3-color DFS over ascending numeric PIDs
 * - Computes exact distinct blocked sessions per root blocker via reverse BFS
 */
export function summarizePostgresLockWaitChains(
  edges: readonly PostgresLockWaitEdge[],
  truncated = false,
): PostgresLockChainSummary {
  const strOrNull = (v: unknown) => (typeof v === 'string' ? v : null);
  const validEdges = edges
    .filter((edge) => toPositiveInt(edge.waiting_pid) !== null && toPositiveInt(edge.blocking_pid) !== null)
    .map((edge) => ({
      waiting_pid: Number(edge.waiting_pid),
      waiting_state: strOrNull(edge.waiting_state),
      waiting_wait_event_type: strOrNull(edge.waiting_wait_event_type),
      waiting_wait_event: strOrNull(edge.waiting_wait_event),
      waiting_xact_age_seconds: toFiniteNumber(edge.waiting_xact_age_seconds),
      waiting_query_age_seconds: toFiniteNumber(edge.waiting_query_age_seconds),
      waiting_application_name: sanitizePostgresApplicationName(edge.waiting_application_name),
      blocking_pid: Number(edge.blocking_pid),
      blocking_state: strOrNull(edge.blocking_state),
      blocking_wait_event_type: strOrNull(edge.blocking_wait_event_type),
      blocking_wait_event: strOrNull(edge.blocking_wait_event),
      blocking_xact_started: toIsoOrNull(edge.blocking_xact_started),
      blocking_xact_age_seconds: toFiniteNumber(edge.blocking_xact_age_seconds),
      blocking_query_age_seconds: toFiniteNumber(edge.blocking_query_age_seconds),
      blocking_application_name: sanitizePostgresApplicationName(edge.blocking_application_name),
      lock_type: strOrNull(edge.lock_type),
      lock_mode: strOrNull(edge.lock_mode),
    }))
    .sort((a, b) =>
      a.waiting_pid - b.waiting_pid
      || a.blocking_pid - b.blocking_pid
      || compareNullableString(a.lock_type, b.lock_type)
      || compareNullableString(a.lock_mode, b.lock_mode)
      || compareNullableString(a.blocking_state, b.blocking_state)
      || compareNullableString(a.blocking_wait_event_type, b.blocking_wait_event_type)
      || compareNullableString(a.blocking_wait_event, b.blocking_wait_event)
      || compareNullableString(a.waiting_state, b.waiting_state)
      || compareNullableString(a.waiting_wait_event_type, b.waiting_wait_event_type)
      || compareNullableString(a.waiting_wait_event, b.waiting_wait_event)
      || compareNullableNumberDesc(a.blocking_xact_age_seconds, b.blocking_xact_age_seconds)
      || compareNullableNumberDesc(a.blocking_query_age_seconds, b.blocking_query_age_seconds)
      || compareNullableNumberDesc(a.waiting_xact_age_seconds, b.waiting_xact_age_seconds)
      || compareNullableNumberDesc(a.waiting_query_age_seconds, b.waiting_query_age_seconds)
      || compareNullableString(a.blocking_xact_started, b.blocking_xact_started)
      || compareNullableString(a.blocking_application_name, b.blocking_application_name)
      || compareNullableString(a.waiting_application_name, b.waiting_application_name));

  return analyzeLockWaitGraph<number, PostgresLockWaitEdge, PostgresBlockerMeta, PostgresRootBlocker>({
    edges: validEdges,
    truncated,
    compareId: (a, b) => a - b,
    getWaiterId: (edge) => edge.waiting_pid,
    getBlockerId: (edge) => edge.blocking_pid,
    initBlocker: (_pid, edge) => ({
      state: edge.blocking_state,
      wait_event_type: edge.blocking_wait_event_type,
      wait_event: edge.blocking_wait_event,
      xact_started: edge.blocking_xact_started,
      xact_age_seconds: edge.blocking_xact_age_seconds,
      query_age_seconds: edge.blocking_query_age_seconds,
      application_name: edge.blocking_application_name,
      lockTypes: new Set(edge.lock_type ? [edge.lock_type] : []),
      lockModes: new Set(edge.lock_mode ? [edge.lock_mode] : []),
    }),
    mergeBlocker: (existing, edge) => {
      existing.state = mergeNullableString(existing.state, edge.blocking_state);
      existing.wait_event_type = mergeNullableString(existing.wait_event_type, edge.blocking_wait_event_type);
      existing.wait_event = mergeNullableString(existing.wait_event, edge.blocking_wait_event);
      existing.xact_started = mergeEarliestIso(existing.xact_started, edge.blocking_xact_started);
      existing.xact_age_seconds = mergeMaxNumber(existing.xact_age_seconds, edge.blocking_xact_age_seconds);
      existing.query_age_seconds = mergeMaxNumber(existing.query_age_seconds, edge.blocking_query_age_seconds);
      existing.application_name = mergeNullableString(existing.application_name, edge.blocking_application_name);
      if (edge.lock_type) existing.lockTypes.add(edge.lock_type);
      if (edge.lock_mode) existing.lockModes.add(edge.lock_mode);
    },
    buildRootBlocker: (pid, meta, blockedCount) => ({
      pid,
      state: meta.state,
      wait_event_type: meta.wait_event_type,
      wait_event: meta.wait_event,
      xact_started: meta.xact_started,
      xact_age_seconds: meta.xact_age_seconds,
      query_age_seconds: meta.query_age_seconds,
      application_name: meta.application_name,
      blocked_session_count: blockedCount,
      lock_types: [...meta.lockTypes].sort(),
      lock_modes: [...meta.lockModes].sort(),
    }),
    compareRootBlocker: (a, b) => b.blocked_session_count - a.blocked_session_count || a.pid - b.pid,
  });
}

export function createReadPostgresActivityTool(options: { profileVersion?: 3 | 5 } = {}): AnyAgentTool {
  const profileVersion = options.profileVersion ?? 3;
  const extendedDiagnostics = profileVersion >= 5;
  const activeRowLimit = extendedDiagnostics ? ACTIVITY_LIMITS.active : LEGACY_ACTIVE_ROW_LIMIT;

  return {
    name: 'read_postgres_activity',
    description: extendedDiagnostics
      ? '在 PostgreSQL 调查中读取此刻的现场诊断快照：活动会话、会话状态分布（含 idle in transaction 持锁者）与基于 pg_blocking_pids 的锁等待链及根阻塞者。仅返回脱敏诊断字段，不含原始 SQL 文本。'
      : '在 PostgreSQL 调查中读取此刻的活动会话。使用实例的独立调查账号，返回状态、等待类型和持续时间。',
    group: 'db_ops',
    parameters: {
      type: 'object',
      properties: { instance_id: { type: 'integer', minimum: 1, description: 'Slide PostgreSQL 实例 ID' } },
      required: ['instance_id'],
    },
    readOnly: true,
    handler(args, context) {
      return runDirectActivityTool({
        toolName: 'read_postgres_activity',
        dbType: 'postgresql',
        denied,
        args,
        context,
        isDirectAllowed: async (id) =>
          (await isHertzBeatDbEnabled())
          || (extendedDiagnostics && databaseService.isOnDemandMode())
          || await databaseMonitoringApp(id, undefined, true).then((app) => app === 'postgresql', () => false),
        verifyTarget: async (_id, dbType) => dbType === 'postgresql',
        execute: async ({ id, instance, password, target, signal, revalidateAfterQuery }) => {
          const client = new Client({
            host: target.address,
            port: target.port,
            database: instance.database_name || 'postgres',
            user: instance.username,
            password,
            connectionTimeoutMillis: 3000,
            query_timeout: 4000,
            statement_timeout: 3500,
            application_name: 'slide_agent_investigation',
          });
          const cancel = () => { void client.end().catch(() => undefined); };
          signal?.addEventListener('abort', cancel, { once: true });
          const strOrNull = (v: unknown) => (typeof v === 'string' ? v : null);

          try {
            signal?.throwIfAborted();
            await client.connect();
            await client.query('BEGIN READ ONLY');

            // 1. Active running sessions (bounded, zero raw SQL text)
            const activeSql = extendedDiagnostics
              ? `SELECT pid, datname AS database_name, state, wait_event_type, wait_event,
                  EXTRACT(EPOCH FROM (clock_timestamp() - query_start))::float8 AS duration_seconds,
                  EXTRACT(EPOCH FROM (clock_timestamp() - xact_start))::float8 AS xact_age_seconds,
                  application_name
                FROM pg_catalog.pg_stat_activity
                WHERE datname = current_database()
                  AND pid <> pg_backend_pid() AND state = 'active'
                ORDER BY query_start NULLS LAST, pid
                LIMIT ${activeRowLimit + 1}`
              : `SELECT pid, datname AS database_name, state, wait_event_type, wait_event,
                  EXTRACT(EPOCH FROM (clock_timestamp() - query_start))::float8 AS duration_seconds
                FROM pg_catalog.pg_stat_activity
                WHERE datname = current_database()
                  AND pid <> pg_backend_pid() AND state = 'active'
                ORDER BY query_start
                LIMIT ${activeRowLimit + 1}`;
            const { rows: rawActiveRows } = await client.query(activeSql);
            const { items: activeItems, truncated: activeTruncated } = sliceBounded(rawActiveRows, activeRowLimit);
            const rows: PostgresActiveSessionRow[] = activeItems.map((r: Record<string, unknown>) => ({
              pid: Number(r.pid),
              database_name: strOrNull(r.database_name),
              state: strOrNull(r.state),
              wait_event_type: strOrNull(r.wait_event_type),
              wait_event: strOrNull(r.wait_event),
              duration_seconds: toFiniteNumber(r.duration_seconds),
              ...(extendedDiagnostics
                ? {
                    xact_age_seconds: toFiniteNumber(r.xact_age_seconds),
                    application_name: sanitizePostgresApplicationName(r.application_name),
                  }
                : {}),
            }));

            // Strict v3 compatibility boundary: no extended state/lock queries on v3 requests.
            if (!extendedDiagnostics) {
              const observedAt = new Date().toISOString();
              if (!await revalidateAfterQuery()) return denied;
              return {
                success: true,
                data: { instanceId: id, source: 'database_direct', observedAt, rows, truncated: activeTruncated },
              };
            }

            const degradedSections: DegradedSection[] = [];

            // 2. Session state distribution (captures idle in transaction & aborted holders)
            const stateSection = await runDegradedSection(
              'session_states',
              signal,
              degradedSections,
              sanitizePgErrorReason,
              async () => {
                await client.query('SAVEPOINT sp_session_states');
                const { rows: stateRows } = await client.query(`SELECT
                COALESCE(state, 'unknown') AS state,
                wait_event_type,
                COUNT(*)::int AS session_count,
                MAX(EXTRACT(EPOCH FROM (clock_timestamp() - COALESCE(state_change, query_start, backend_start))))::float8 AS max_state_age_seconds,
                MAX(CASE WHEN xact_start IS NOT NULL THEN EXTRACT(EPOCH FROM (clock_timestamp() - xact_start))::float8 END) AS max_xact_age_seconds
                FROM pg_catalog.pg_stat_activity
                WHERE datname = current_database()
                  AND pid <> pg_backend_pid()
                GROUP BY COALESCE(state, 'unknown'), wait_event_type
                ORDER BY session_count DESC, max_xact_age_seconds DESC NULLS LAST, state ASC
                LIMIT ${ACTIVITY_LIMITS.stateBucket + 1}`);
                await client.query('RELEASE SAVEPOINT sp_session_states');
                const { items, truncated } = sliceBounded(stateRows, ACTIVITY_LIMITS.stateBucket);
                return {
                  truncated,
                  items: items.map((r: Record<string, unknown>): PostgresSessionStateBucket => ({
                    state: typeof r.state === 'string' && r.state ? r.state : 'unknown',
                    wait_event_type: strOrNull(r.wait_event_type),
                    session_count: toFiniteNumber(r.session_count) ?? 0,
                    max_state_age_seconds: toFiniteNumber(r.max_state_age_seconds),
                    max_xact_age_seconds: toFiniteNumber(r.max_xact_age_seconds),
                  })),
                };
              },
              { items: [] as PostgresSessionStateBucket[], truncated: false },
              () => client.query('ROLLBACK TO SAVEPOINT sp_session_states').then(() => undefined, () => undefined),
            );

            // 3. Lock wait chains via pg_blocking_pids(w.pid) + bounded pg_locks metadata (zero SQL text)
            const lockChains = await runDegradedSection<PostgresLockChainSummary | null>(
              'lock_wait_chains',
              signal,
              degradedSections,
              sanitizePgErrorReason,
              async () => {
                await client.query('SAVEPOINT sp_lock_wait_chains');
                const { rows: waitRows } = await client.query(`SELECT
                w.pid AS waiting_pid,
                w.state AS waiting_state,
                w.wait_event_type AS waiting_wait_event_type,
                w.wait_event AS waiting_wait_event,
                EXTRACT(EPOCH FROM (clock_timestamp() - w.xact_start))::float8 AS waiting_xact_age_seconds,
                EXTRACT(EPOCH FROM (clock_timestamp() - w.query_start))::float8 AS waiting_query_age_seconds,
                w.application_name AS waiting_application_name,
                bp.blocking_pid AS blocking_pid,
                b.state AS blocking_state,
                b.wait_event_type AS blocking_wait_event_type,
                b.wait_event AS blocking_wait_event,
                b.xact_start AS blocking_xact_started,
                EXTRACT(EPOCH FROM (clock_timestamp() - b.xact_start))::float8 AS blocking_xact_age_seconds,
                EXTRACT(EPOCH FROM (clock_timestamp() - b.query_start))::float8 AS blocking_query_age_seconds,
                CASE WHEN b.datname = current_database() THEN b.application_name ELSE NULL END AS blocking_application_name,
                wl.lock_type AS lock_type,
                wl.lock_mode AS lock_mode
                FROM pg_catalog.pg_stat_activity w
                CROSS JOIN LATERAL unnest(pg_catalog.pg_blocking_pids(w.pid)) AS bp(blocking_pid)
                LEFT JOIN pg_catalog.pg_stat_activity b ON b.pid = bp.blocking_pid
                LEFT JOIN LATERAL (
                  SELECT l.locktype AS lock_type, l.mode AS lock_mode
                  FROM pg_catalog.pg_locks l
                  WHERE l.pid = w.pid AND NOT l.granted
                  ORDER BY l.locktype, l.mode
                  LIMIT 1
                ) wl ON TRUE
                WHERE w.datname = current_database()
                  AND w.pid <> pg_backend_pid()
                  AND COALESCE(w.state, '') <> 'idle'
                ORDER BY blocking_xact_age_seconds DESC NULLS LAST, w.pid ASC, bp.blocking_pid ASC
                LIMIT ${ACTIVITY_LIMITS.lockEdge + 1}`);
                await client.query('RELEASE SAVEPOINT sp_lock_wait_chains');
                const { items, truncated } = sliceBounded(waitRows, ACTIVITY_LIMITS.lockEdge);
                const edges: PostgresLockWaitEdge[] = items.map((r: Record<string, unknown>) => ({
                  waiting_pid: Number(r.waiting_pid),
                  waiting_state: strOrNull(r.waiting_state),
                  waiting_wait_event_type: strOrNull(r.waiting_wait_event_type),
                  waiting_wait_event: strOrNull(r.waiting_wait_event),
                  waiting_xact_age_seconds: toFiniteNumber(r.waiting_xact_age_seconds),
                  waiting_query_age_seconds: toFiniteNumber(r.waiting_query_age_seconds),
                  waiting_application_name: sanitizePostgresApplicationName(r.waiting_application_name),
                  blocking_pid: Number(r.blocking_pid),
                  blocking_state: strOrNull(r.blocking_state),
                  blocking_wait_event_type: strOrNull(r.blocking_wait_event_type),
                  blocking_wait_event: strOrNull(r.blocking_wait_event),
                  blocking_xact_started: toIsoOrNull(r.blocking_xact_started),
                  blocking_xact_age_seconds: toFiniteNumber(r.blocking_xact_age_seconds),
                  blocking_query_age_seconds: toFiniteNumber(r.blocking_query_age_seconds),
                  blocking_application_name: sanitizePostgresApplicationName(r.blocking_application_name),
                  lock_type: strOrNull(r.lock_type),
                  lock_mode: strOrNull(r.lock_mode),
                }));
                return summarizePostgresLockWaitChains(edges, truncated);
              },
              null,
              () => client.query('ROLLBACK TO SAVEPOINT sp_lock_wait_chains').then(() => undefined, () => undefined),
            );

            const observedAt = new Date().toISOString();
            if (!await revalidateAfterQuery()) return denied;
            return {
              success: true,
              data: {
                instanceId: id,
                source: 'database_direct',
                observedAt,
                rows,
                session_states: stateSection.items,
                lock_wait_chains: lockChains,
                truncated: activeTruncated || stateSection.truncated || Boolean(lockChains?.truncated),
                ...(degradedSections.length ? { degraded_sections: degradedSections } : {}),
              },
            };
          } finally {
            signal?.removeEventListener('abort', cancel);
            await client.end().catch(() => undefined);
          }
        },
      });
    },
  };
}

export const readPostgresActivityTool: AnyAgentTool = createReadPostgresActivityTool({ profileVersion: 3 });
