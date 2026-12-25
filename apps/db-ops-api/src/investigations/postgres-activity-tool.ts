import { Client } from 'pg';
import { databaseService } from '../database-service.js';
import { databaseMonitoringApp } from '../monitoring/hertzbeat/database-snapshots.js';
import type { AnyAgentTool } from '../tools/types.js';
import { sanitizeDiagnosticText } from './activity-redaction.js';
import {
  ACTIVITY_LIMITS, analyzeLockWaitGraph, compareNullableNumberDesc, compareNullableString,
  isHertzBeatDbEnabled, mergeEarliestIso, mergeMaxNumber, mergeNullableString,
  runDegradedSection, runDirectActivityTool, sliceBounded, strOrNull, toFiniteNumber,
  toIsoOrNull, toPositiveInt, type DegradedSection,
} from './activity-tool-runtime.js';

const denied = { success: false as const, errorCode: 'POSTGRES_INVESTIGATION_FORBIDDEN', error: '当前调查无权直连此实例' };
const LEGACY_ACTIVE_ROW_LIMIT = 50, APPLICATION_NAME_MAX_LEN = 64;

export interface PostgresActiveSessionRow {
  pid: number; database_name: string | null; state: string | null; wait_event_type: string | null;
  wait_event: string | null; duration_seconds: number | null; xact_age_seconds?: number | null; application_name?: string | null;
}
export interface PostgresSessionStateBucket {
  state: string; wait_event_type: string | null; session_count: number; max_state_age_seconds: number | null; max_xact_age_seconds: number | null;
}
export interface PostgresLockWaitEdge {
  waiting_pid: number; waiting_state: string | null; waiting_wait_event_type: string | null; waiting_wait_event: string | null;
  waiting_xact_age_seconds: number | null; waiting_query_age_seconds: number | null; waiting_application_name: string | null;
  blocking_pid: number; blocking_state: string | null; blocking_wait_event_type: string | null; blocking_wait_event: string | null;
  blocking_xact_started: string | null; blocking_xact_age_seconds: number | null; blocking_query_age_seconds: number | null;
  blocking_application_name: string | null; lock_type: string | null; lock_mode: string | null;
}
export interface PostgresRootBlocker {
  pid: number; state: string | null; wait_event_type: string | null; wait_event: string | null;
  xact_started: string | null; xact_age_seconds: number | null; query_age_seconds: number | null;
  application_name: string | null; blocked_session_count: number; lock_types: string[]; lock_modes: string[];
}
export interface PostgresLockChainSummary {
  edges: PostgresLockWaitEdge[]; root_blockers: PostgresRootBlocker[];
  has_cycle: boolean; truncated: boolean; graph_complete: boolean; uncertainty_note?: string;
}

const sanitizePgErrorReason = (err: unknown): string => {
  const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
  return typeof code === 'string' && /^[A-Z0-9_]{2,32}$/.test(code) ? code : 'QUERY_UNAVAILABLE';
};
export const sanitizePostgresApplicationName = (raw: unknown): string | null => sanitizeDiagnosticText(raw, APPLICATION_NAME_MAX_LEN);

const mapPgEdge = (r: Record<string, unknown>): PostgresLockWaitEdge => ({
  waiting_pid: Number(r.waiting_pid), waiting_state: strOrNull(r.waiting_state),
  waiting_wait_event_type: strOrNull(r.waiting_wait_event_type), waiting_wait_event: strOrNull(r.waiting_wait_event),
  waiting_xact_age_seconds: toFiniteNumber(r.waiting_xact_age_seconds), waiting_query_age_seconds: toFiniteNumber(r.waiting_query_age_seconds),
  waiting_application_name: sanitizePostgresApplicationName(r.waiting_application_name),
  blocking_pid: Number(r.blocking_pid), blocking_state: strOrNull(r.blocking_state),
  blocking_wait_event_type: strOrNull(r.blocking_wait_event_type), blocking_wait_event: strOrNull(r.blocking_wait_event),
  blocking_xact_started: toIsoOrNull(r.blocking_xact_started), blocking_xact_age_seconds: toFiniteNumber(r.blocking_xact_age_seconds),
  blocking_query_age_seconds: toFiniteNumber(r.blocking_query_age_seconds), blocking_application_name: sanitizePostgresApplicationName(r.blocking_application_name),
  lock_type: strOrNull(r.lock_type), lock_mode: strOrNull(r.lock_mode),
});

interface PgBlockerMeta {
  state: string | null; wait_event_type: string | null; wait_event: string | null; xact_started: string | null;
  xact_age_seconds: number | null; query_age_seconds: number | null; application_name: string | null;
  lockTypes: Set<string>; lockModes: Set<string>;
}

export function summarizePostgresLockWaitChains(edges: readonly PostgresLockWaitEdge[], truncated = false): PostgresLockChainSummary {
  const validEdges = edges
    .filter(e => toPositiveInt(e.waiting_pid) !== null && toPositiveInt(e.blocking_pid) !== null)
    .map(e => mapPgEdge(e as unknown as Record<string, unknown>))
    .sort((a, b) => a.waiting_pid - b.waiting_pid || a.blocking_pid - b.blocking_pid
      || compareNullableString(a.lock_type, b.lock_type) || compareNullableString(a.lock_mode, b.lock_mode)
      || compareNullableString(a.blocking_state, b.blocking_state) || compareNullableString(a.blocking_wait_event_type, b.blocking_wait_event_type)
      || compareNullableString(a.blocking_wait_event, b.blocking_wait_event) || compareNullableString(a.waiting_state, b.waiting_state)
      || compareNullableString(a.waiting_wait_event_type, b.waiting_wait_event_type) || compareNullableString(a.waiting_wait_event, b.waiting_wait_event)
      || compareNullableNumberDesc(a.blocking_xact_age_seconds, b.blocking_xact_age_seconds) || compareNullableNumberDesc(a.blocking_query_age_seconds, b.blocking_query_age_seconds)
      || compareNullableNumberDesc(a.waiting_xact_age_seconds, b.waiting_xact_age_seconds) || compareNullableNumberDesc(a.waiting_query_age_seconds, b.waiting_query_age_seconds)
      || compareNullableString(a.blocking_xact_started, b.blocking_xact_started) || compareNullableString(a.blocking_application_name, b.blocking_application_name)
      || compareNullableString(a.waiting_application_name, b.waiting_application_name));

  return analyzeLockWaitGraph<number, PostgresLockWaitEdge, PgBlockerMeta, PostgresRootBlocker>({
    edges: validEdges, truncated, compareId: (a, b) => a - b,
    getWaiterId: e => e.waiting_pid, getBlockerId: e => e.blocking_pid,
    initBlocker: (_pid, e) => ({
      state: e.blocking_state, wait_event_type: e.blocking_wait_event_type, wait_event: e.blocking_wait_event,
      xact_started: e.blocking_xact_started, xact_age_seconds: e.blocking_xact_age_seconds,
      query_age_seconds: e.blocking_query_age_seconds, application_name: e.blocking_application_name,
      lockTypes: new Set(e.lock_type ? [e.lock_type] : []), lockModes: new Set(e.lock_mode ? [e.lock_mode] : []),
    }),
    mergeBlocker: (ex, e) => {
      ex.state = mergeNullableString(ex.state, e.blocking_state);
      ex.wait_event_type = mergeNullableString(ex.wait_event_type, e.blocking_wait_event_type);
      ex.wait_event = mergeNullableString(ex.wait_event, e.blocking_wait_event);
      ex.xact_started = mergeEarliestIso(ex.xact_started, e.blocking_xact_started);
      ex.xact_age_seconds = mergeMaxNumber(ex.xact_age_seconds, e.blocking_xact_age_seconds);
      ex.query_age_seconds = mergeMaxNumber(ex.query_age_seconds, e.blocking_query_age_seconds);
      ex.application_name = mergeNullableString(ex.application_name, e.blocking_application_name);
      if (e.lock_type) ex.lockTypes.add(e.lock_type);
      if (e.lock_mode) ex.lockModes.add(e.lock_mode);
    },
    buildRootBlocker: (pid, m, blockedCount) => ({
      pid, state: m.state, wait_event_type: m.wait_event_type, wait_event: m.wait_event,
      xact_started: m.xact_started, xact_age_seconds: m.xact_age_seconds, query_age_seconds: m.query_age_seconds,
      application_name: m.application_name, blocked_session_count: blockedCount,
      lock_types: [...m.lockTypes].sort(), lock_modes: [...m.lockModes].sort(),
    }),
    compareRootBlocker: (a, b) => b.blocked_session_count - a.blocked_session_count || a.pid - b.pid,
  });
}

export function createReadPostgresActivityTool(options: { profileVersion?: 3 | 5 } = {}): AnyAgentTool {
  const ext = (options.profileVersion ?? 3) >= 5, activeRowLimit = ext ? ACTIVITY_LIMITS.active : LEGACY_ACTIVE_ROW_LIMIT;
  return {
    name: 'read_postgres_activity',
    description: ext
      ? '在 PostgreSQL 调查中读取此刻的现场诊断快照：活动会话、会话状态分布（含 idle in transaction 持锁者）与基于 pg_blocking_pids 的锁等待链及根阻塞者。仅返回脱敏诊断字段，不含原始 SQL 文本。'
      : '在 PostgreSQL 调查中读取此刻的活动会话。使用实例的独立调查账号，返回状态、等待类型和持续时间。',
    group: 'db_ops',
    parameters: { type: 'object', properties: { instance_id: { type: 'integer', minimum: 1, description: 'Slide PostgreSQL 实例 ID' } }, required: ['instance_id'] },
    readOnly: true,
    handler(args, context) {
      return runDirectActivityTool({
        toolName: 'read_postgres_activity', dbType: 'postgresql', denied, args, context,
        isDirectAllowed: async id => (await isHertzBeatDbEnabled()) || (ext && databaseService.isOnDemandMode())
          || await databaseMonitoringApp(id, undefined, true).then(app => app === 'postgresql', () => false),
        verifyTarget: async (_id, dbType) => dbType === 'postgresql',
        execute: async ({ id, instance, password, target, signal, revalidateAfterQuery }) => {
          const client = new Client({
            host: target.address, port: target.port, database: instance.database_name || 'postgres',
            user: instance.username, password, connectionTimeoutMillis: 3000, query_timeout: 4000, statement_timeout: 3500,
            application_name: 'slide_agent_investigation',
          });
          const cancel = () => { void client.end().catch(() => undefined); };
          signal?.addEventListener('abort', cancel, { once: true });
          const runSavepoint = <T>(sec: string, degraded: DegradedSection[], sql: string, map: (rows: Record<string, unknown>[]) => T, fallback: T) =>
            runDegradedSection(sec, signal, degraded, sanitizePgErrorReason, async () => {
              await client.query(`SAVEPOINT sp_${sec}`);
              const { rows } = await client.query(sql);
              await client.query(`RELEASE SAVEPOINT sp_${sec}`);
              return map(rows as Record<string, unknown>[]);
            }, fallback, () => client.query(`ROLLBACK TO SAVEPOINT sp_${sec}`).then(() => undefined, () => undefined));
          try {
            signal?.throwIfAborted();
            await client.connect();
            await client.query('BEGIN READ ONLY');
            const activeSql = ext
              ? `SELECT pid, datname AS database_name, state, wait_event_type, wait_event,
                  EXTRACT(EPOCH FROM (clock_timestamp() - query_start))::float8 AS duration_seconds,
                  EXTRACT(EPOCH FROM (clock_timestamp() - xact_start))::float8 AS xact_age_seconds, application_name
                FROM pg_catalog.pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND state = 'active'
                ORDER BY query_start NULLS LAST, pid LIMIT ${activeRowLimit + 1}`
              : `SELECT pid, datname AS database_name, state, wait_event_type, wait_event,
                  EXTRACT(EPOCH FROM (clock_timestamp() - query_start))::float8 AS duration_seconds
                FROM pg_catalog.pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND state = 'active'
                ORDER BY query_start LIMIT ${activeRowLimit + 1}`;
            const { items: rawActive, truncated: activeTrunc } = sliceBounded((await client.query(activeSql)).rows as Record<string, unknown>[], activeRowLimit);
            const rows: PostgresActiveSessionRow[] = rawActive.map(r => ({
              pid: Number(r.pid), database_name: strOrNull(r.database_name), state: strOrNull(r.state),
              wait_event_type: strOrNull(r.wait_event_type), wait_event: strOrNull(r.wait_event), duration_seconds: toFiniteNumber(r.duration_seconds),
              ...(ext ? { xact_age_seconds: toFiniteNumber(r.xact_age_seconds), application_name: sanitizePostgresApplicationName(r.application_name) } : {}),
            }));
            if (!ext) {
              const observedAt = new Date().toISOString();
              return await revalidateAfterQuery() ? { success: true, data: { instanceId: id, source: 'database_direct', observedAt, rows, truncated: activeTrunc } } : denied;
            }
            const degraded: DegradedSection[] = [];
            const stateSection = await runSavepoint('session_states', degraded,
              `SELECT COALESCE(state, 'unknown') AS state, wait_event_type, COUNT(*)::int AS session_count,
                MAX(EXTRACT(EPOCH FROM (clock_timestamp() - COALESCE(state_change, query_start, backend_start))))::float8 AS max_state_age_seconds,
                MAX(CASE WHEN xact_start IS NOT NULL THEN EXTRACT(EPOCH FROM (clock_timestamp() - xact_start))::float8 END) AS max_xact_age_seconds
                FROM pg_catalog.pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()
                GROUP BY COALESCE(state, 'unknown'), wait_event_type ORDER BY session_count DESC, max_xact_age_seconds DESC NULLS LAST, state ASC
                LIMIT ${ACTIVITY_LIMITS.stateBucket + 1}`,
              rs => {
                const { items, truncated } = sliceBounded(rs, ACTIVITY_LIMITS.stateBucket);
                return {
                  truncated,
                  items: items.map((r): PostgresSessionStateBucket => ({
                    state: typeof r.state === 'string' && r.state ? r.state : 'unknown', wait_event_type: strOrNull(r.wait_event_type),
                    session_count: toFiniteNumber(r.session_count) ?? 0, max_state_age_seconds: toFiniteNumber(r.max_state_age_seconds),
                    max_xact_age_seconds: toFiniteNumber(r.max_xact_age_seconds),
                  })),
                };
              }, { items: [] as PostgresSessionStateBucket[], truncated: false });

            const lockChains = await runSavepoint<PostgresLockChainSummary | null>('lock_wait_chains', degraded,
              `SELECT w.pid AS waiting_pid, w.state AS waiting_state, w.wait_event_type AS waiting_wait_event_type, w.wait_event AS waiting_wait_event,
                EXTRACT(EPOCH FROM (clock_timestamp() - w.xact_start))::float8 AS waiting_xact_age_seconds,
                EXTRACT(EPOCH FROM (clock_timestamp() - w.query_start))::float8 AS waiting_query_age_seconds, w.application_name AS waiting_application_name,
                bp.blocking_pid AS blocking_pid, b.state AS blocking_state, b.wait_event_type AS blocking_wait_event_type, b.wait_event AS blocking_wait_event,
                b.xact_start AS blocking_xact_started, EXTRACT(EPOCH FROM (clock_timestamp() - b.xact_start))::float8 AS blocking_xact_age_seconds,
                EXTRACT(EPOCH FROM (clock_timestamp() - b.query_start))::float8 AS blocking_query_age_seconds,
                CASE WHEN b.datname = current_database() THEN b.application_name ELSE NULL END AS blocking_application_name,
                wl.lock_type AS lock_type, wl.lock_mode AS lock_mode
                FROM pg_catalog.pg_stat_activity w CROSS JOIN LATERAL unnest(pg_catalog.pg_blocking_pids(w.pid)) AS bp(blocking_pid)
                LEFT JOIN pg_catalog.pg_stat_activity b ON b.pid = bp.blocking_pid
                LEFT JOIN LATERAL (SELECT l.locktype AS lock_type, l.mode AS lock_mode FROM pg_catalog.pg_locks l WHERE l.pid = w.pid AND NOT l.granted ORDER BY l.locktype, l.mode LIMIT 1) wl ON TRUE
                WHERE w.datname = current_database() AND w.pid <> pg_backend_pid() AND COALESCE(w.state, '') <> 'idle'
                ORDER BY blocking_xact_age_seconds DESC NULLS LAST, w.pid ASC, bp.blocking_pid ASC LIMIT ${ACTIVITY_LIMITS.lockEdge + 1}`,
              rs => {
                const { items, truncated } = sliceBounded(rs, ACTIVITY_LIMITS.lockEdge);
                return summarizePostgresLockWaitChains(items.map(mapPgEdge), truncated);
              }, null);

            const observedAt = new Date().toISOString();
            if (!await revalidateAfterQuery()) return denied;
            return {
              success: true,
              data: {
                instanceId: id, source: 'database_direct', observedAt, rows,
                session_states: stateSection.items, lock_wait_chains: lockChains,
                truncated: activeTrunc || stateSection.truncated || Boolean(lockChains?.truncated),
                ...(degraded.length ? { degraded_sections: degraded } : {}),
              },
            };
          } finally { signal?.removeEventListener('abort', cancel); await client.end().catch(() => undefined); }
        },
      });
    },
  };
}

export const readPostgresActivityTool: AnyAgentTool = createReadPostgresActivityTool({ profileVersion: 3 });
