import { createConnection, type RowDataPacket } from 'mysql2/promise';
import { actorContextService } from '../auth/actor-context.js';
import { hasInstanceAccess } from '../auth/require-instance-access.js';
import { hasPermission } from '../auth/require-permission.js';
import { databaseService } from '../database-service.js';
import { instanceDatabaseService } from '../instance-database-service.js';
import { managedMysql84Enabled } from '../monitoring/hertzbeat/managed-bindings.js';
import { instanceAccessLifecycle } from '../resources/instance-access-lifecycle.js';
import { authorizeDatabaseTarget } from '../security/database-target-policy.js';
import type { AnyAgentTool } from '../tools/types.js';
import { databaseMonitoringApp } from '../monitoring/hertzbeat/database-snapshots.js';

const denied = { success: false, errorCode: 'MYSQL_INVESTIGATION_FORBIDDEN', error: '当前调查无权直连此实例' };

const ACTIVE_ROW_LIMIT = 25;
const STATE_BUCKET_LIMIT = 30;
const LOCK_EDGE_LIMIT = 25;
const TRX_LIMIT = 25;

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
}

/**
 * Pure lock-chain analyzer (§7.2):
 * Walks waiting -> blocking edges to deduplicated root blocker transactions
 * (including Sleep holders!), detects cycles, and never invents a single root
 * when multiple roots or cycles exist.
 */
export function summarizeMysqlLockWaitChains(
  edges: readonly MysqlLockWaitEdge[],
  truncated = false,
): MysqlLockChainSummary {
  const waitingTrxIds = new Set(edges.map(e => e.waiting_trx_id).filter(Boolean));
  const blockerByWaiter = new Map<string, string>();
  const blockerInfo = new Map<string, MysqlLockWaitEdge>();
  const dependents = new Map<string, Set<string>>();
  const objectsByBlocker = new Map<string, Set<string>>();

  for (const edge of edges) {
    if (edge.waiting_trx_id && edge.blocking_trx_id) {
      blockerByWaiter.set(edge.waiting_trx_id, edge.blocking_trx_id);
    }
    if (edge.blocking_trx_id && !blockerInfo.has(edge.blocking_trx_id)) {
      blockerInfo.set(edge.blocking_trx_id, edge);
    }
    if (edge.blocking_trx_id && edge.waiting_session_id) {
      const set = dependents.get(edge.blocking_trx_id) ?? new Set<string>();
      set.add(edge.waiting_session_id);
      dependents.set(edge.blocking_trx_id, set);
    }
    if (edge.blocking_trx_id && edge.object_name) {
      const obj = [edge.object_schema, edge.object_name, edge.index_name].filter(Boolean).join('.');
      const objs = objectsByBlocker.get(edge.blocking_trx_id) ?? new Set<string>();
      objs.add(obj);
      objectsByBlocker.set(edge.blocking_trx_id, objs);
    }
  }

  let hasCycle = false;
  const transitiveBlocked = new Map<string, Set<string>>();
  for (const edge of edges) {
    const visited = new Set<string>();
    let current = edge.waiting_trx_id;
    let root: string | null = null;
    while (current) {
      if (visited.has(current)) {
        hasCycle = true;
        break;
      }
      visited.add(current);
      const next = blockerByWaiter.get(current);
      if (!next) {
        root = current;
        break;
      }
      current = next;
    }
    if (root && root !== edge.waiting_trx_id) {
      const set = transitiveBlocked.get(root) ?? new Set<string>();
      if (edge.waiting_session_id) set.add(edge.waiting_session_id);
      transitiveBlocked.set(root, set);
    }
  }

  const rootBlockerIds = [...blockerInfo.keys()].filter(trxId => !waitingTrxIds.has(trxId));
  const root_blockers = rootBlockerIds.map(trxId => {
    const info = blockerInfo.get(trxId)!;
    const direct = dependents.get(trxId) ?? new Set<string>();
    const transitive = transitiveBlocked.get(trxId) ?? new Set<string>();
    const totalBlocked = new Set([...direct, ...transitive]);
    return {
      session_id: info.blocking_session_id,
      trx_id: trxId,
      command: info.blocking_command,
      state: info.blocking_state,
      trx_age_seconds: info.blocking_trx_age_seconds,
      blocked_session_count: totalBlocked.size,
      blocked_objects: [...(objectsByBlocker.get(trxId) ?? [])].sort(),
    };
  }).sort((a, b) => b.blocked_session_count - a.blocked_session_count || a.session_id.localeCompare(b.session_id));

  return {
    edges: [...edges],
    root_blockers,
    has_cycle: hasCycle,
    truncated,
  };
}

export const readMysqlActivityTool: AnyAgentTool = {
  name: 'read_mysql_activity',
  description: '在 MySQL 调查中读取此刻的现场诊断快照：活动会话、全量会话状态分布（含 Sleep 持锁者）、InnoDB 活动事务与 data_lock_waits 锁等待链及根阻塞者。仅返回脱敏诊断字段。',
  group: 'db_ops',
  parameters: {
    type: 'object',
    properties: { instance_id: { type: 'integer', minimum: 1, description: 'Slide MySQL 实例 ID' } },
    required: ['instance_id'],
  },
  async handler(args, context) {
    const id = args.instance_id;
    const actor = context?.actor;
    const directInvestigationAllowed = managedMysql84Enabled() || databaseService.isOnDemandMode();
    if (!directInvestigationAllowed || !context?.sessionId || !context.investigationId || !context.policyDecision?.allow || !actor
      || actor.principalKind === 'service' || typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return denied;
    if (!actor.resourceBoundary?.instanceIds.includes(id)) return denied;
    const permitted = (current: typeof actor) => hasPermission(new Set(current.permissions), 'instance:query')
      && hasInstanceAccess(current, id, 'read-only');
    if (!permitted(actor)) return denied;

    const verifyTargetApp = async (dbType: string): Promise<boolean> => {
      if (dbType !== 'mysql') return false;
      if (managedMysql84Enabled()) {
        const app = await databaseMonitoringApp(id, undefined, true);
        if (app === 'mysql') return true;
        if (!databaseService.isOnDemandMode()) return false;
      }
      return true;
    };

    try {
      return await instanceAccessLifecycle.track(id, async () => {
        context.signal?.throwIfAborted();
        const live = await actorContextService.revalidateActor(actor, actor.requestId);
        if (!permitted(live)) return denied;
        const instance = await instanceDatabaseService.getPublicConnectionMetadata(id);
        if (!instance || !await verifyTargetApp(instance.db_type)) return denied;
        const password = await instanceDatabaseService.getInstancePassword(id);
        if (!password) return { success: false, errorCode: 'INVESTIGATION_CREDENTIAL_UNAVAILABLE', error: '尚未配置独立调查凭据' };
        const target = await authorizeDatabaseTarget({ host: instance.host, port: instance.port, dbType: instance.db_type });
        await instanceAccessLifecycle.assertAvailable(id);
        const current = await instanceDatabaseService.getPublicConnectionMetadata(id);
        if (!current || !await verifyTargetApp(current.db_type) || current.host !== instance.host || current.port !== instance.port
          || current.database_name !== instance.database_name || current.username !== instance.username
          || !permitted(await actorContextService.revalidateActor(actor, actor.requestId))) return denied;
        const client = await createConnection({
          host: target.address, port: target.port, database: instance.database_name || undefined,
          user: instance.username, password, connectTimeout: 3000,
          connectAttributes: { program_name: 'slide_agent_investigation' },
        });
        const cancel = () => client.destroy();
        context.signal?.addEventListener('abort', cancel, { once: true });
        try {
          context.signal?.throwIfAborted();
          await client.query({ sql: 'START TRANSACTION READ ONLY', timeout: 3500 });

          // 1. Active running sessions (bounded, preserves original row shape + command)
          const [activeRows] = await client.query<RowDataPacket[]>({ sql: `SELECT CAST(t.PROCESSLIST_ID AS CHAR) AS session_id,
            t.PROCESSLIST_DB AS database_name, t.PROCESSLIST_COMMAND AS command,
            t.PROCESSLIST_STATE AS activity_state,
            w.EVENT_NAME AS wait_kind, t.PROCESSLIST_TIME AS duration_seconds
            FROM performance_schema.threads t
            LEFT JOIN performance_schema.events_waits_current w ON w.THREAD_ID = t.THREAD_ID AND w.END_EVENT_ID IS NULL
            WHERE t.TYPE = 'FOREGROUND' AND (DATABASE() IS NULL OR t.PROCESSLIST_DB = DATABASE())
              AND t.PROCESSLIST_ID <> CONNECTION_ID() AND t.PROCESSLIST_COMMAND IN ('Query', 'Execute')
            ORDER BY duration_seconds DESC, t.PROCESSLIST_ID LIMIT ${ACTIVE_ROW_LIMIT + 1}`, timeout: 3500 });
          const activeTruncated = activeRows.length > ACTIVE_ROW_LIMIT;
          const rows = activeTruncated ? activeRows.slice(0, ACTIVE_ROW_LIMIT) : activeRows;

          const degradedSections: Array<{ section: string; reason: string }> = [];

          // 2. Full foreground session state distribution (captures Sleep holders & lock waits)
          let sessionStates: RowDataPacket[] = [];
          let sessionStatesTruncated = false;
          try {
            const [stateRows] = await client.query<RowDataPacket[]>({ sql: `SELECT
              COALESCE(t.PROCESSLIST_COMMAND, 'UNKNOWN') AS command,
              COALESCE(t.PROCESSLIST_STATE, 'NONE') AS activity_state,
              COUNT(*) AS session_count,
              MAX(t.PROCESSLIST_TIME) AS max_duration_seconds
              FROM performance_schema.threads t
              WHERE t.TYPE = 'FOREGROUND' AND (DATABASE() IS NULL OR t.PROCESSLIST_DB = DATABASE())
                AND t.PROCESSLIST_ID <> CONNECTION_ID()
              GROUP BY t.PROCESSLIST_COMMAND, t.PROCESSLIST_STATE
              ORDER BY session_count DESC, max_duration_seconds DESC
              LIMIT ${STATE_BUCKET_LIMIT + 1}`, timeout: 3500 });
            sessionStatesTruncated = stateRows.length > STATE_BUCKET_LIMIT;
            sessionStates = sessionStatesTruncated ? stateRows.slice(0, STATE_BUCKET_LIMIT) : stateRows;
          } catch (err: any) {
            degradedSections.push({ section: 'session_states', reason: err?.code || 'QUERY_UNAVAILABLE' });
          }

          // 3. Active InnoDB transactions (sanitized metadata only — never raw SQL literals)
          let activeTransactions: RowDataPacket[] = [];
          let trxTruncated = false;
          try {
            const [trxRows] = await client.query<RowDataPacket[]>({ sql: `SELECT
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
              ORDER BY trx.trx_started ASC, trx.trx_id
              LIMIT ${TRX_LIMIT + 1}`, timeout: 3500 });
            trxTruncated = trxRows.length > TRX_LIMIT;
            activeTransactions = trxTruncated ? trxRows.slice(0, TRX_LIMIT) : trxRows;
          } catch (err: any) {
            degradedSections.push({ section: 'active_transactions', reason: err?.code || 'QUERY_UNAVAILABLE' });
          }

          // 4. Lock wait chains (performance_schema.data_lock_waits + data_locks + innodb_trx)
          let lockChains: MysqlLockChainSummary | null = null;
          try {
            const [waitRows] = await client.query<RowDataPacket[]>({ sql: `SELECT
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
              LIMIT ${LOCK_EDGE_LIMIT + 1}`, timeout: 3500 });
            const lockTruncated = waitRows.length > LOCK_EDGE_LIMIT;
            const edges: MysqlLockWaitEdge[] = (lockTruncated ? waitRows.slice(0, LOCK_EDGE_LIMIT) : waitRows).map(r => ({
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
            lockChains = summarizeMysqlLockWaitChains(edges, lockTruncated);
          } catch (err: any) {
            degradedSections.push({ section: 'lock_wait_chains', reason: err?.code || 'QUERY_UNAVAILABLE' });
          }

          const observedAt = new Date().toISOString();
          context.signal?.throwIfAborted();
          await instanceAccessLifecycle.assertAvailable(id);
          if (!await verifyTargetApp(instance.db_type)
            || !permitted(await actorContextService.revalidateActor(actor, actor.requestId))) return denied;
          return {
            success: true,
            data: {
              instanceId: id,
              source: 'database_direct',
              observedAt,
              rows,
              session_states: sessionStates,
              active_transactions: activeTransactions,
              lock_wait_chains: lockChains,
              truncated: activeTruncated || sessionStatesTruncated || trxTruncated || Boolean(lockChains?.truncated),
              ...(degradedSections.length ? { degraded_sections: degradedSections } : {}),
            },
          };
        } finally {
          context.signal?.removeEventListener('abort', cancel);
          client.destroy();
        }
      });
    } catch {
      return { success: false, errorCode: 'MYSQL_INVESTIGATION_UNAVAILABLE', error: '现场会话读取失败或调查权限已变化' };
    }
  },
};
