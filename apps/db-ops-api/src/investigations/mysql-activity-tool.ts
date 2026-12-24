import { createConnection, type RowDataPacket } from 'mysql2/promise';
import { databaseService } from '../database-service.js';
import { databaseMonitoringApp } from '../monitoring/hertzbeat/database-snapshots.js';
import type { AnyAgentTool } from '../tools/types.js';
import {
  ACTIVITY_LIMITS,
  analyzeLockWaitGraph,
  isHertzBeatDbEnabled,
  runDegradedSection,
  runDirectActivityTool,
  sliceBounded,
  type DegradedSection,
} from './activity-tool-runtime.js';
import { sanitizeMysqlErrorReason } from './activity-tool-support.js';

const denied = { success: false as const, errorCode: 'MYSQL_INVESTIGATION_FORBIDDEN', error: '当前调查无权直连此实例' };

export interface MysqlLockWaitEdge {
  waiting_session_id: string;
  waiting_trx_id: string;
  waiting_state: string | null;
  blocking_session_id: string;
  blocking_trx_id: string;
  blocking_command: string | null;
  blocking_state: string | null;
  blocking_trx_started: string | null;
  blocking_trx_age_seconds: number | null;
  object_schema: string | null;
  object_name: string | null;
  index_name: string | null;
  lock_type: string | null;
  lock_mode: string | null;
}

export interface MysqlLockChainSummary {
  edges: MysqlLockWaitEdge[];
  root_blockers: Array<{
    session_id: string;
    trx_id: string;
    command: string | null;
    state: string | null;
    trx_age_seconds: number | null;
    blocked_session_count: number;
    blocked_objects: string[];
  }>;
  has_cycle: boolean;
  truncated: boolean;
  graph_complete: boolean;
  uncertainty_note?: string;
}

interface MysqlBlockerMeta {
  info: MysqlLockWaitEdge;
  objects: Set<string>;
}

/**
 * Pure order-independent lock-chain analyzer (§7.2):
 * Builds a deduplicated multi-edge directed wait graph (waiting -> blocking),
 * detects cycles deterministically via 3-color DFS over sorted node IDs,
 * computes exact distinct blocked sessions per root via reverse BFS, and
 * surfaces explicit uncertainty when the wait-edge query was truncated.
 */
export function summarizeMysqlLockWaitChains(
  edges: readonly MysqlLockWaitEdge[],
  truncated = false,
): MysqlLockChainSummary {
  const addObject = (set: Set<string>, edge: MysqlLockWaitEdge) => {
    if (edge.object_name) {
      set.add([edge.object_schema, edge.object_name, edge.index_name].filter(Boolean).join('.'));
    }
  };
  return analyzeLockWaitGraph<string, MysqlLockWaitEdge, MysqlBlockerMeta, MysqlLockChainSummary['root_blockers'][number]>({
    edges,
    truncated,
    compareId: (a, b) => (a < b ? -1 : a > b ? 1 : 0),
    getWaiterId: (edge) => edge.waiting_trx_id || null,
    getBlockerId: (edge) => edge.blocking_trx_id || null,
    initBlocker: (_id, edge) => {
      const objects = new Set<string>();
      addObject(objects, edge);
      return { info: edge, objects };
    },
    mergeBlocker: (existing, edge) => {
      addObject(existing.objects, edge);
    },
    recordWaiterSession: (wTrx, edge, map) => {
      if (edge.waiting_session_id && !map.has(wTrx)) map.set(wTrx, edge.waiting_session_id);
    },
    getBlockedKey: (wTrx, map) => map.get(wTrx) ?? wTrx,
    buildRootBlocker: (trxId, meta, blockedCount) => ({
      session_id: meta.info.blocking_session_id,
      trx_id: trxId,
      command: meta.info.blocking_command,
      state: meta.info.blocking_state,
      trx_age_seconds: meta.info.blocking_trx_age_seconds,
      blocked_session_count: blockedCount,
      blocked_objects: [...meta.objects].sort(),
    }),
    compareRootBlocker: (a, b) => b.blocked_session_count - a.blocked_session_count || a.session_id.localeCompare(b.session_id),
  });
}

export interface MysqlActivityToolOptions {
  profileVersion?: 4 | 5;
  connect?: typeof createConnection;
}

export function createReadMysqlActivityTool(options: MysqlActivityToolOptions = {}): AnyAgentTool {
  const profileVersion = options.profileVersion ?? 4;
  const connect = options.connect ?? createConnection;
  const extendedDiagnostics = profileVersion >= 5;
  return {
    name: 'read_mysql_activity',
    description: extendedDiagnostics
      ? '在 MySQL 调查中读取此刻的现场诊断快照：活动会话、全量会话状态分布（含 Sleep 持锁者）、InnoDB 活动事务与 data_lock_waits 锁等待链及根阻塞者。仅返回脱敏诊断字段。'
      : '在受管 MySQL 调查中读取当前活动会话摘要（不含原始 SQL 文本，v4 兼容边界）。',
    group: 'db_ops',
    parameters: {
      type: 'object',
      properties: { instance_id: { type: 'integer', minimum: 1, description: 'Slide MySQL 实例 ID' } },
      required: ['instance_id'],
    },
    readOnly: true,
    async handler(args, context) {
      let hbDbEnabled = false;
      const verifyTarget = async (id: number, dbType: string): Promise<boolean> => {
        if (dbType !== 'mysql') return false;
        if (!extendedDiagnostics) return (await databaseMonitoringApp(id, undefined, true)) === 'mysql';
        if (hbDbEnabled) {
          const app = await databaseMonitoringApp(id, undefined, true);
          if (app === 'mysql') return true;
          if (!databaseService.isOnDemandMode()) return false;
        }
        return true;
      };

      return runDirectActivityTool({
        toolName: 'read_mysql_activity',
        dbType: 'mysql',
        denied,
        args,
        context,
        isDirectAllowed: async () => {
          if (!extendedDiagnostics) return false;
          hbDbEnabled = await isHertzBeatDbEnabled();
          return hbDbEnabled || databaseService.isOnDemandMode();
        },
        verifyTarget,
        verifyTargetAfterQuery: true,
        execute: async ({ id, instance, password, target, signal, revalidateAfterQuery }) => {
          const client = await connect({
            host: target.address,
            port: target.port,
            database: instance.database_name || undefined,
            user: instance.username,
            password,
            connectTimeout: 3000,
            connectAttributes: { program_name: 'slide_agent_investigation' },
          });
          const cancel = () => client.destroy();
          signal?.addEventListener('abort', cancel, { once: true });
          try {
            signal?.throwIfAborted();
            await client.query({ sql: 'START TRANSACTION READ ONLY', timeout: 3500 });

            // 1. Active running sessions (bounded, preserves original v4 row shape + current DB scope)
            const [activeRows] = await client.query<RowDataPacket[]>({
              sql: `SELECT CAST(t.PROCESSLIST_ID AS CHAR) AS session_id,
              t.PROCESSLIST_DB AS database_name, t.PROCESSLIST_COMMAND AS command,
              t.PROCESSLIST_STATE AS activity_state,
              w.EVENT_NAME AS wait_kind, t.PROCESSLIST_TIME AS duration_seconds
              FROM performance_schema.threads t
              LEFT JOIN performance_schema.events_waits_current w ON w.THREAD_ID = t.THREAD_ID AND w.END_EVENT_ID IS NULL
              WHERE t.TYPE = 'FOREGROUND' AND (DATABASE() IS NULL OR t.PROCESSLIST_DB = DATABASE())
                AND t.PROCESSLIST_ID <> CONNECTION_ID() AND t.PROCESSLIST_COMMAND IN ('Query', 'Execute')
              ORDER BY duration_seconds DESC, t.PROCESSLIST_ID LIMIT ${ACTIVITY_LIMITS.active + 1}`,
              timeout: 3500,
            });
            const { items: rows, truncated: activeTruncated } = sliceBounded(activeRows, ACTIVITY_LIMITS.active);

            if (!extendedDiagnostics) {
              const observedAt = new Date().toISOString();
              if (!await revalidateAfterQuery()) return denied;
              return {
                success: true,
                data: { instanceId: id, source: 'database_direct', observedAt, rows, truncated: activeTruncated },
              };
            }

            const degradedSections: DegradedSection[] = [];

            // 2. Full foreground session state distribution (captures Sleep holders & lock waits)
            const stateSection = await runDegradedSection(
              'session_states',
              signal,
              degradedSections,
              sanitizeMysqlErrorReason,
              async () => {
                const [stateRows] = await client.query<RowDataPacket[]>({
                  sql: `SELECT
                COALESCE(t.PROCESSLIST_COMMAND, 'UNKNOWN') AS command,
                COALESCE(t.PROCESSLIST_STATE, 'NONE') AS activity_state,
                COUNT(*) AS session_count,
                MAX(t.PROCESSLIST_TIME) AS max_duration_seconds
                FROM performance_schema.threads t
                WHERE t.TYPE = 'FOREGROUND' AND (DATABASE() IS NULL OR t.PROCESSLIST_DB = DATABASE())
                  AND t.PROCESSLIST_ID <> CONNECTION_ID()
                GROUP BY t.PROCESSLIST_COMMAND, t.PROCESSLIST_STATE
                ORDER BY session_count DESC, max_duration_seconds DESC
                LIMIT ${ACTIVITY_LIMITS.stateBucket + 1}`,
                  timeout: 3500,
                });
                return sliceBounded(stateRows, ACTIVITY_LIMITS.stateBucket);
              },
              { items: [] as RowDataPacket[], truncated: false },
            );

            // 3. Active InnoDB transactions (scoped to current DB when set; sanitized metadata only)
            const trxSection = await runDegradedSection(
              'active_transactions',
              signal,
              degradedSections,
              sanitizeMysqlErrorReason,
              async () => {
                const [trxRows] = await client.query<RowDataPacket[]>({
                  sql: `SELECT
                CAST(trx.trx_id AS CHAR) AS trx_id,
                CAST(trx.trx_mysql_thread_id AS CHAR) AS session_id,
                trx.trx_state AS trx_state,
                trx.trx_started AS trx_started,
                TIMESTAMPDIFF(SECOND, trx.trx_started, NOW()) AS trx_age_seconds,
                trx.trx_rows_locked AS rows_locked,
                trx.trx_rows_modified AS rows_modified,
                trx.trx_tables_in_use AS tables_in_use,
                trx.trx_tables_locked AS tables_locked,
                t.PROCESSLIST_COMMAND AS command,
                t.PROCESSLIST_STATE AS activity_state
                FROM information_schema.innodb_trx trx
                LEFT JOIN performance_schema.threads t ON t.PROCESSLIST_ID = trx.trx_mysql_thread_id
                WHERE trx.trx_mysql_thread_id <> CONNECTION_ID()
                  AND (DATABASE() IS NULL OR t.PROCESSLIST_DB = DATABASE())
                ORDER BY trx.trx_started ASC, trx.trx_id
                LIMIT ${ACTIVITY_LIMITS.trx + 1}`,
                  timeout: 3500,
                });
                return sliceBounded(trxRows, ACTIVITY_LIMITS.trx);
              },
              { items: [] as RowDataPacket[], truncated: false },
            );

            // 4. Lock wait chains (scoped to current DB when set; up to 64 edges)
            const lockChains = await runDegradedSection<MysqlLockChainSummary | null>(
              'lock_wait_chains',
              signal,
              degradedSections,
              sanitizeMysqlErrorReason,
              async () => {
                const [waitRows] = await client.query<RowDataPacket[]>({
                  sql: `SELECT
                CAST(rt.PROCESSLIST_ID AS CHAR) AS waiting_session_id,
                CAST(w.REQUESTING_ENGINE_TRANSACTION_ID AS CHAR) AS waiting_trx_id,
                rt.PROCESSLIST_STATE AS waiting_state,
                CAST(bt.PROCESSLIST_ID AS CHAR) AS blocking_session_id,
                CAST(w.BLOCKING_ENGINE_TRANSACTION_ID AS CHAR) AS blocking_trx_id,
                bt.PROCESSLIST_COMMAND AS blocking_command,
                bt.PROCESSLIST_STATE AS blocking_state,
                btrx.trx_started AS blocking_trx_started,
                TIMESTAMPDIFF(SECOND, btrx.trx_started, NOW()) AS blocking_trx_age_seconds,
                rl.OBJECT_SCHEMA AS object_schema,
                rl.OBJECT_NAME AS object_name,
                rl.INDEX_NAME AS index_name,
                rl.LOCK_TYPE AS lock_type,
                rl.LOCK_MODE AS lock_mode
                FROM performance_schema.data_lock_waits w
                LEFT JOIN performance_schema.threads rt ON rt.THREAD_ID = w.REQUESTING_THREAD_ID
                LEFT JOIN performance_schema.threads bt ON bt.THREAD_ID = w.BLOCKING_THREAD_ID
                LEFT JOIN performance_schema.data_locks rl ON rl.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID
                LEFT JOIN information_schema.innodb_trx btrx ON btrx.trx_id = w.BLOCKING_ENGINE_TRANSACTION_ID
                WHERE (DATABASE() IS NULL OR rl.OBJECT_SCHEMA = DATABASE() OR rt.PROCESSLIST_DB = DATABASE() OR bt.PROCESSLIST_DB = DATABASE())
                LIMIT ${ACTIVITY_LIMITS.lockEdge + 1}`,
                  timeout: 3500,
                });
                const { items: rawEdges, truncated: lockTruncated } = sliceBounded(waitRows, ACTIVITY_LIMITS.lockEdge);
                const edges: MysqlLockWaitEdge[] = rawEdges.map((r) => ({
                  waiting_session_id: String(r.waiting_session_id ?? ''),
                  waiting_trx_id: String(r.waiting_trx_id ?? ''),
                  waiting_state: r.waiting_state ?? null,
                  blocking_session_id: String(r.blocking_session_id ?? ''),
                  blocking_trx_id: String(r.blocking_trx_id ?? ''),
                  blocking_command: r.blocking_command ?? null,
                  blocking_state: r.blocking_state ?? null,
                  blocking_trx_started: r.blocking_trx_started ? new Date(r.blocking_trx_started).toISOString() : null,
                  blocking_trx_age_seconds: r.blocking_trx_age_seconds == null ? null : Number(r.blocking_trx_age_seconds),
                  object_schema: r.object_schema ?? null,
                  object_name: r.object_name ?? null,
                  index_name: r.index_name ?? null,
                  lock_type: r.lock_type ?? null,
                  lock_mode: r.lock_mode ?? null,
                }));
                return summarizeMysqlLockWaitChains(edges, lockTruncated);
              },
              null,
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
                active_transactions: trxSection.items,
                lock_wait_chains: lockChains,
                truncated: activeTruncated || stateSection.truncated || trxSection.truncated || Boolean(lockChains?.truncated),
                ...(degradedSections.length ? { degraded_sections: degradedSections } : {}),
              },
            };
          } finally {
            signal?.removeEventListener('abort', cancel);
            client.destroy();
          }
        },
      });
    },
  };
}

export const readMysqlActivityTool: AnyAgentTool = createReadMysqlActivityTool({ profileVersion: 4 });
