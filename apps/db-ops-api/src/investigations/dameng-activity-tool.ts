import { isIP } from 'node:net';
import dmdb from 'dmdb';
import { withTimeout } from '../promise-timeout.js';
import { cleanupDeadline, instanceAccessLifecycle } from '../resources/instance-access-lifecycle.js';
import type { AnyAgentTool } from '../tools/types.js';
import { sanitizeDiagnosticText } from './activity-redaction.js';
import {
  ACTIVITY_LIMITS,
  analyzeLockWaitGraph,
  compareNullableNumberDesc,
  compareNullableString,
  isDefaultDirectInvestigationAllowed,
  mergeMaxNumber,
  mergeNullableString,
  normalizeColumnRows,
  runDegradedSection,
  runDirectActivityTool,
  sliceBounded,
  toFiniteNumber,
  toIdString,
  toLowerStringOrNull,
  type DegradedSection,
} from './activity-tool-runtime.js';

const denied = {
  success: false as const,
  errorCode: 'DAMENG_INVESTIGATION_FORBIDDEN',
  error: '当前调查无权直连此达梦实例',
};

const CONNECT_TIMEOUT_MS = 3_500;
const QUERY_TIMEOUT_MS = 3_000;
const CLEANUP_GRACE_MS = 1_500;

export interface DamengActiveSessionRow {
  session_id: string;
  trx_id: string | null;
  schema_name: string | null;
  state: string | null;
  duration_seconds: number | null;
  app_name: string | null;
  client_host: string | null;
}

export interface DamengSessionStateBucket {
  state: string;
  session_count: number;
  max_duration_seconds: number | null;
}

export interface DamengActiveTransactionRow {
  trx_id: string;
  session_id: string | null;
  trx_state: string | null;
  isolation_level: string | null;
  read_only: boolean | null;
  waiting: boolean;
  insert_count: number | null;
  update_count: number | null;
  delete_count: number | null;
  session_status: string | null;
  schema_name: string | null;
  app_name: string | null;
  session_age_seconds: number | null;
}

export interface DamengLockWaitEdge {
  waiting_trx_id: string;
  waiting_session_id: string | null;
  waiting_state: string | null;
  waiting_schema: string | null;
  waiting_app_name: string | null;
  wait_time_ms: number | null;
  blocking_trx_id: string;
  blocking_session_id: string | null;
  blocking_state: string | null;
  blocking_schema: string | null;
  blocking_app_name: string | null;
  blocking_trx_status: string | null;
  blocking_session_age_seconds: number | null;
  lock_type: string | null;
  lock_mode: string | null;
}

export interface DamengRootBlocker {
  trx_id: string;
  session_id: string | null;
  state: string | null;
  schema_name: string | null;
  app_name: string | null;
  trx_status: string | null;
  session_age_seconds: number | null;
  blocked_session_count: number;
  lock_types: string[];
  lock_modes: string[];
}

export interface DamengLockChainSummary {
  edges: DamengLockWaitEdge[];
  root_blockers: DamengRootBlocker[];
  has_cycle: boolean;
  truncated: boolean;
  graph_complete: boolean;
  uncertainty_note?: string;
}

export interface DamengConnectionLike {
  execute(
    sql: string,
    bindParams?: unknown[],
    options?: Record<string, unknown>,
  ): Promise<{ rows?: unknown[]; metaData?: Array<{ name?: string }> }>;
  close(): Promise<void>;
  socket?: { destroy?: () => void };
}

export interface DamengDriverLike {
  OUT_FORMAT_OBJECT: number;
  getConnection(config: {
    user: string;
    password: string;
    connectString: string;
    schema?: string;
    autoCommit?: boolean;
    connectTimeout?: number;
    sessionTimeout?: number;
    socketTimeout?: number;
    loginEncrypt?: boolean;
  }): Promise<DamengConnectionLike>;
}

export interface DamengActivityToolDependencies {
  driver?: DamengDriverLike;
  queryTimeoutMs?: number;
  cleanupGraceMs?: number;
}

function toNullableBool(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  const num = toFiniteNumber(value);
  if (num !== null) return num !== 0;
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'true' || lower === 'y' || lower === 'yes') return true;
    if (lower === 'false' || lower === 'n' || lower === 'no') return false;
  }
  return null;
}

const DM_ISOLATION_NAMES: Readonly<Record<number, string>> = {
  0: 'READ UNCOMMITTED',
  1: 'READ COMMITTED',
  2: 'REPEATABLE READ',
  3: 'SERIALIZABLE',
};

export function mapDamengIsolationLevel(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const numeric = toFiniteNumber(raw);
  if (numeric !== null && Number.isInteger(numeric) && Object.prototype.hasOwnProperty.call(DM_ISOLATION_NAMES, numeric)) {
    return DM_ISOLATION_NAMES[numeric]!;
  }
  if (numeric !== null) return String(numeric);
  return sanitizeDamengMetadata(raw, 32);
}

export function isDamengTrxWaiting(rawWaiting: unknown, rawStatus: string | null): boolean {
  if (rawStatus && /LOCK[\s_]?WAIT/i.test(rawStatus)) return true;
  if (typeof rawWaiting === 'boolean') return rawWaiting;
  const num = toFiniteNumber(rawWaiting);
  if (num !== null) return num !== 0;
  if (typeof rawWaiting === 'string') {
    const trimmed = rawWaiting.trim();
    if (!trimmed) return false;
    const lower = trimmed.toLowerCase();
    if (lower === 'true' || lower === 'y' || lower === 'yes') return true;
    if (lower === 'false' || lower === 'n' || lower === 'no') return false;
    // DM8 V$TRX.WAITING can be a non-zero hex lock pointer address (with or without 0x prefix).
    if (/^(?:0x)?[0-9a-f]{1,32}$/i.test(trimmed)) {
      return /[1-9a-f]/i.test(trimmed.replace(/^0x/i, ''));
    }
  }
  return false;
}

export function sanitizeDamengMetadata(raw: unknown, maxLen = 64): string | null {
  return sanitizeDiagnosticText(raw, maxLen);
}

const VALID_HOSTNAME_RE = /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)*[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

/**
 * Validates pinned host and port strictly before building a dmdb connectString.
 * dmdb@1.0.x parses connectString via lastIndexOf(':') without stripping IPv6 brackets.
 */
export function buildDamengInvestigationConnectString(host: string, port: number): string {
  const cleanHost = typeof host === 'string' ? host.trim() : '';
  const validHost = Boolean(cleanHost) && (isIP(cleanHost) !== 0 || VALID_HOSTNAME_RE.test(cleanHost));
  if (!validHost || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw Object.assign(new Error('DAMENG_TARGET_INVALID'), { code: 'DAMENG_TARGET_INVALID' });
  }
  return `${cleanHost}:${port}`;
}

function sanitizeDamengErrorReason(err: unknown): string {
  if (err && typeof err === 'object') {
    const rec = err as { errCode?: unknown; errorNum?: unknown; code?: unknown };
    if (typeof rec.errCode === 'number' && Number.isInteger(rec.errCode)) return `DM_${Math.abs(rec.errCode)}`;
    if (typeof rec.errorNum === 'number' && Number.isInteger(rec.errorNum)) return `DM_${Math.abs(rec.errorNum)}`;
    if (typeof rec.code === 'string' && /^[A-Z][A-Z0-9_]{2,48}$/.test(rec.code.trim())) return rec.code.trim();
  }
  const msg = err instanceof Error ? err.message : String(err ?? '');
  if (/timed out|timeout/i.test(msg)) return 'QUERY_TIMEOUT';
  if (/权限|privilege|permission|denied/i.test(msg)) return 'PRIVILEGE_DENIED';
  if (/无效的表或视图|invalid table or view/i.test(msg)) return 'VIEW_UNAVAILABLE';
  return 'QUERY_UNAVAILABLE';
}

interface DamengBlockerMeta {
  session_id: string | null;
  state: string | null;
  schema_name: string | null;
  app_name: string | null;
  trx_status: string | null;
  session_age_seconds: number | null;
  lockTypes: Set<string>;
  lockModes: Set<string>;
}

/**
 * Pure, order-independent Dameng DM8 lock-wait chain analyzer over V$TRXWAIT (ID -> WAIT_FOR_ID):
 * - Canonicalizes and deduplicates waiting_trx_id -> blocking_trx_id edges
 * - Detects cycles deterministically via iterative 3-color DFS over sorted transaction IDs
 * - Computes exact distinct blocked sessions per root blocker via reverse BFS
 */
export function summarizeDamengLockWaitChains(
  edges: readonly DamengLockWaitEdge[],
  truncated = false,
): DamengLockChainSummary {
  const validEdges = edges
    .filter((edge) => toIdString(edge.waiting_trx_id) !== null && toIdString(edge.blocking_trx_id) !== null)
    .map((edge) => ({
      waiting_trx_id: toIdString(edge.waiting_trx_id)!,
      waiting_session_id: toIdString(edge.waiting_session_id),
      waiting_state: toLowerStringOrNull(edge.waiting_state),
      waiting_schema: sanitizeDamengMetadata(edge.waiting_schema, 64),
      waiting_app_name: sanitizeDamengMetadata(edge.waiting_app_name, 64),
      wait_time_ms: toFiniteNumber(edge.wait_time_ms),
      blocking_trx_id: toIdString(edge.blocking_trx_id)!,
      blocking_session_id: toIdString(edge.blocking_session_id),
      blocking_state: toLowerStringOrNull(edge.blocking_state),
      blocking_schema: sanitizeDamengMetadata(edge.blocking_schema, 64),
      blocking_app_name: sanitizeDamengMetadata(edge.blocking_app_name, 64),
      blocking_trx_status: sanitizeDamengMetadata(edge.blocking_trx_status, 32),
      blocking_session_age_seconds: toFiniteNumber(edge.blocking_session_age_seconds),
      lock_type: sanitizeDamengMetadata(edge.lock_type, 32),
      lock_mode: sanitizeDamengMetadata(edge.lock_mode, 32),
    }))
    .sort((a, b) =>
      a.waiting_trx_id.localeCompare(b.waiting_trx_id)
      || a.blocking_trx_id.localeCompare(b.blocking_trx_id)
      || compareNullableString(a.waiting_session_id, b.waiting_session_id)
      || compareNullableString(a.blocking_session_id, b.blocking_session_id)
      || compareNullableString(a.lock_type, b.lock_type)
      || compareNullableString(a.lock_mode, b.lock_mode)
      || compareNullableString(a.blocking_state, b.blocking_state)
      || compareNullableString(a.blocking_trx_status, b.blocking_trx_status)
      || compareNullableString(a.waiting_state, b.waiting_state)
      || compareNullableNumberDesc(a.wait_time_ms, b.wait_time_ms)
      || compareNullableNumberDesc(a.blocking_session_age_seconds, b.blocking_session_age_seconds)
      || compareNullableString(a.blocking_schema, b.blocking_schema)
      || compareNullableString(a.blocking_app_name, b.blocking_app_name)
      || compareNullableString(a.waiting_schema, b.waiting_schema)
      || compareNullableString(a.waiting_app_name, b.waiting_app_name));

  return analyzeLockWaitGraph<string, DamengLockWaitEdge, DamengBlockerMeta, DamengRootBlocker>({
    edges: validEdges,
    truncated,
    compareId: (a, b) => (a < b ? -1 : a > b ? 1 : 0),
    getWaiterId: (edge) => edge.waiting_trx_id,
    getBlockerId: (edge) => edge.blocking_trx_id,
    initBlocker: (_trxId, edge) => ({
      session_id: edge.blocking_session_id,
      state: edge.blocking_state,
      schema_name: edge.blocking_schema,
      app_name: edge.blocking_app_name,
      trx_status: edge.blocking_trx_status,
      session_age_seconds: edge.blocking_session_age_seconds,
      lockTypes: new Set(edge.lock_type ? [edge.lock_type] : []),
      lockModes: new Set(edge.lock_mode ? [edge.lock_mode] : []),
    }),
    mergeBlocker: (existing, edge) => {
      existing.session_id = mergeNullableString(existing.session_id, edge.blocking_session_id);
      existing.state = mergeNullableString(existing.state, edge.blocking_state);
      existing.schema_name = mergeNullableString(existing.schema_name, edge.blocking_schema);
      existing.app_name = mergeNullableString(existing.app_name, edge.blocking_app_name);
      existing.trx_status = mergeNullableString(existing.trx_status, edge.blocking_trx_status);
      existing.session_age_seconds = mergeMaxNumber(existing.session_age_seconds, edge.blocking_session_age_seconds);
      if (edge.lock_type) existing.lockTypes.add(edge.lock_type);
      if (edge.lock_mode) existing.lockModes.add(edge.lock_mode);
    },
    recordWaiterSession: (wTrx, edge, map) => {
      if (edge.waiting_session_id && !map.has(wTrx)) map.set(wTrx, edge.waiting_session_id);
    },
    getBlockedKey: (wTrx, map) => {
      const sid = map.get(wTrx);
      return sid ? `sess:${sid}` : `trx:${wTrx}`;
    },
    buildRootBlocker: (trxId, meta, blockedCount) => ({
      trx_id: trxId,
      session_id: meta.session_id,
      state: meta.state,
      schema_name: meta.schema_name,
      app_name: meta.app_name,
      trx_status: meta.trx_status,
      session_age_seconds: meta.session_age_seconds,
      blocked_session_count: blockedCount,
      lock_types: [...meta.lockTypes].sort(),
      lock_modes: [...meta.lockModes].sort(),
    }),
    compareRootBlocker: (a, b) => b.blocked_session_count - a.blocked_session_count || a.trx_id.localeCompare(b.trx_id),
  });
}

function buildDamengLockWaitSql(includeLockJoin: boolean): string {
  return `SELECT CAST(w.ID AS VARCHAR(32)) AS "waiting_trx_id",
          CAST(ws.SESS_ID AS VARCHAR(32)) AS "waiting_session_id",
          LOWER(COALESCE(ws.STATE, 'unknown')) AS "waiting_state",
          ws.CURR_SCH AS "waiting_schema",
          ws.APPNAME AS "waiting_app_name",
          w.WAIT_TIME AS "wait_time_ms",
          CAST(w.WAIT_FOR_ID AS VARCHAR(32)) AS "blocking_trx_id",
          CAST(bs.SESS_ID AS VARCHAR(32)) AS "blocking_session_id",
          LOWER(COALESCE(bs.STATE, 'unknown')) AS "blocking_state",
          bs.CURR_SCH AS "blocking_schema",
          bs.APPNAME AS "blocking_app_name",
          bt.STATUS AS "blocking_trx_status",
          CASE WHEN COALESCE(bs.LAST_RECV_TIME, bs.CREATE_TIME) IS NULL THEN NULL
               WHEN DATEDIFF(SECOND, COALESCE(bs.LAST_RECV_TIME, bs.CREATE_TIME), COALESCE(cur.now_ts, SYSDATE)) > 0
               THEN DATEDIFF(SECOND, COALESCE(bs.LAST_RECV_TIME, bs.CREATE_TIME), COALESCE(cur.now_ts, SYSDATE))
               ELSE 0 END AS "blocking_session_age_seconds"${includeLockJoin ? `,
          wl.LOCK_TYPE AS "lock_type",
          wl.LOCK_MODE AS "lock_mode"` : ''}
     FROM V$TRXWAIT w
     LEFT JOIN V$SESSIONS ws ON ws.TRX_ID = w.ID
     LEFT JOIN V$SESSIONS bs ON bs.TRX_ID = w.WAIT_FOR_ID
     LEFT JOIN V$TRX bt ON bt.ID = w.WAIT_FOR_ID${includeLockJoin ? `
     LEFT JOIN (
       SELECT TRX_ID, MIN(LTYPE) AS LOCK_TYPE, MIN(LMODE) AS LOCK_MODE
         FROM V$LOCK
        WHERE BLOCKED = 1
        GROUP BY TRX_ID
     ) wl ON wl.TRX_ID = w.ID` : ''}
     LEFT JOIN (SELECT LAST_RECV_TIME AS now_ts FROM V$SESSIONS WHERE SESS_ID = SESSID()) cur ON 1 = 1
    WHERE (ws.SESS_ID IS NULL OR ws.SESS_ID <> SESSID())
    ORDER BY w.WAIT_TIME DESC NULLS LAST, w.ID ASC, w.WAIT_FOR_ID ASC
    LIMIT ${ACTIVITY_LIMITS.lockEdge + 1}`;
}

export function createReadDamengActivityTool(deps: DamengActivityToolDependencies = {}): AnyAgentTool {
  const driver: DamengDriverLike = deps.driver ?? (dmdb as unknown as DamengDriverLike);
  const queryTimeoutMs = deps.queryTimeoutMs ?? QUERY_TIMEOUT_MS;
  const cleanupGraceMs = deps.cleanupGraceMs ?? CLEANUP_GRACE_MS;

  return {
    name: 'read_dameng_activity',
    description: '在达梦 DM8 调查中读取此刻的只读现场诊断快照：活动会话（V$SESSIONS）、全量会话状态分布（含 IDLE 持锁事务）、活动事务（V$TRX）与基于 V$TRXWAIT/V$LOCK 的锁等待链及根阻塞者。仅返回脱敏诊断字段，不含原始 SQL 文本。',
    group: 'db_ops',
    parameters: {
      type: 'object',
      properties: { instance_id: { type: 'integer', minimum: 1, description: 'Slide 达梦 DM8 实例 ID' } },
      required: ['instance_id'],
    },
    readOnly: true,
    handler(args, context) {
      return runDirectActivityTool({
        toolName: 'read_dameng_activity',
        dbType: 'dameng',
        denied,
        args,
        context,
        credentialGuardMessage: '禁止向达梦现场调查工具传递凭据或敏感参数',
        rejectExtraArgs: true,
        isDirectAllowed: isDefaultDirectInvestigationAllowed,
        verifyTarget: async (_id, dbType) => dbType === 'dameng',
        execute: async ({ id, instance, password, target, signal, revalidateAfterQuery }) => {
          let connectString: string;
          try {
            connectString = buildDamengInvestigationConnectString(target.address, target.port);
          } catch {
            return { success: false, errorCode: 'DAMENG_TARGET_INVALID', error: '达梦目标地址不符合安全校验规则' };
          }

          signal?.throwIfAborted();
          const serverSessionTimeoutSec = Math.max(1, Math.ceil(queryTimeoutMs / 1000));
          const connection = await withTimeout(
            driver.getConnection({
              user: instance.username,
              password,
              connectString,
              autoCommit: false,
              connectTimeout: 3_000,
              sessionTimeout: serverSessionTimeoutSec,
              socketTimeout: 4_000,
              loginEncrypt: false,
            }),
            CONNECT_TIMEOUT_MS,
            'DAMENG_CONNECT_TIMEOUT',
            (lateConn) => {
              const cleanup = instanceAccessLifecycle.ownTemporary(id, async () => {
                lateConn.socket?.destroy?.();
                await lateConn.close().catch(() => undefined);
              });
              void instanceAccessLifecycle.track(id, cleanup).catch(() => undefined);
            },
          );

          let activeExecuteSettled = true;
          let activeExecuteFinished: Promise<void> = Promise.resolve();
          let connectionTimedOut = false;
          let connectionClosed = false;

          const releaseTemp = instanceAccessLifecycle.ownTemporary(id, async () => {
            if (!activeExecuteSettled && !connectionTimedOut) {
              await cleanupDeadline(activeExecuteFinished, Math.min(Math.floor(cleanupGraceMs / 4), 100)).catch(() => undefined);
            }
            if (!connectionClosed) {
              connectionClosed = true;
              // dmdb's do_close() queues an implicit rollback() behind any in-flight execute();
              // destroy the socket first when hung/aborted so close() unwinds immediately.
              if (!activeExecuteSettled || connectionTimedOut) {
                try { connection.socket?.destroy?.(); } catch { /* ignore */ }
              }
              await connection.close().catch(() => undefined);
            }
          });

          const cancel = () => {
            connectionTimedOut = true;
            void releaseTemp().catch(() => undefined);
          };
          signal?.addEventListener('abort', cancel, { once: true });

          const executeBound = async (
            sql: string,
            options?: Record<string, unknown>,
            timeoutMessage = 'DAMENG_QUERY_TIMEOUT',
          ) => {
            signal?.throwIfAborted();
            if (connectionTimedOut) {
              throw Object.assign(new Error(timeoutMessage), { code: 'QUERY_TIMEOUT' });
            }
            const queryPromise = connection.execute(sql, [], { ...(options ?? {}), autoCommit: false });
            activeExecuteSettled = false;
            activeExecuteFinished = queryPromise.then(
              () => { activeExecuteSettled = true; },
              () => { activeExecuteSettled = true; },
            );
            let onAbort: (() => void) | undefined;
            const raced = signal
              ? Promise.race([
                  queryPromise,
                  new Promise<never>((_, reject) => {
                    onAbort = () => reject(signal.reason ?? new Error('ABORTED'));
                    if (signal.aborted) {
                      onAbort();
                      return;
                    }
                    signal.addEventListener('abort', onAbort, { once: true });
                  }),
                ])
              : queryPromise;
            try {
              return await withTimeout(raced, queryTimeoutMs, timeoutMessage);
            } catch (err) {
              if (!activeExecuteSettled || (err instanceof Error && err.message === timeoutMessage) || signal?.aborted) {
                connectionTimedOut = true;
              }
              throw err;
            } finally {
              if (signal && onAbort) signal.removeEventListener('abort', onAbort);
            }
          };

          const executeQuery = (sql: string, maxRows: number) =>
            executeBound(sql, { outFormat: driver.OUT_FORMAT_OBJECT, maxRows }, 'DAMENG_QUERY_TIMEOUT');

          try {
            signal?.throwIfAborted();
            await executeBound('SET TRANSACTION READ ONLY', undefined, 'DAMENG_READONLY_TX_TIMEOUT');

            // 1. Active sessions via V$SESSIONS (zero SQL_TEXT, independent of V$TRXWAIT privilege)
            const activeResult = await executeQuery(
              `SELECT CAST(s.SESS_ID AS VARCHAR(32)) AS "session_id",
                      CAST(s.TRX_ID AS VARCHAR(32)) AS "trx_id",
                      s.CURR_SCH AS "schema_name",
                      LOWER(COALESCE(s.STATE, 'unknown')) AS "state",
                      s.APPNAME AS "app_name",
                      s.CLNT_HOST AS "client_host",
                      CASE WHEN DATEDIFF(SECOND, COALESCE(s.LAST_RECV_TIME, s.CREATE_TIME), COALESCE(cur.now_ts, SYSDATE)) > 0
                           THEN DATEDIFF(SECOND, COALESCE(s.LAST_RECV_TIME, s.CREATE_TIME), COALESCE(cur.now_ts, SYSDATE))
                           ELSE 0 END AS "duration_seconds"
                 FROM V$SESSIONS s
                 LEFT JOIN (SELECT LAST_RECV_TIME AS now_ts FROM V$SESSIONS WHERE SESS_ID = SESSID()) cur ON 1 = 1
                WHERE s.STATE = 'ACTIVE'
                  AND s.SESS_ID <> SESSID()
                ORDER BY "duration_seconds" DESC, s.SESS_ID ASC
                LIMIT ${ACTIVITY_LIMITS.active + 1}`,
              ACTIVITY_LIMITS.active + 1,
            );
            const { items: rawActive, truncated: activeTruncated } = sliceBounded(normalizeColumnRows(activeResult), ACTIVITY_LIMITS.active);
            const rows: DamengActiveSessionRow[] = rawActive
              .filter((r) => toIdString(r.session_id) !== null)
              .map((r) => ({
                session_id: toIdString(r.session_id)!,
                trx_id: toIdString(r.trx_id),
                schema_name: sanitizeDamengMetadata(r.schema_name, 64),
                state: toLowerStringOrNull(r.state),
                duration_seconds: toFiniteNumber(r.duration_seconds),
                app_name: sanitizeDamengMetadata(r.app_name, 64),
                client_host: sanitizeDamengMetadata(r.client_host, 64),
              }));

            const degradedSections: DegradedSection[] = [];

            // 2. Session state distribution (captures IDLE lock holders)
            const stateSection = await runDegradedSection(
              'session_states',
              signal,
              degradedSections,
              sanitizeDamengErrorReason,
              async () => {
                const stateResult = await executeQuery(
                  `SELECT LOWER(COALESCE(s.STATE, 'unknown')) AS "state",
                        COUNT(*) AS "session_count",
                        MAX(CASE WHEN DATEDIFF(SECOND, COALESCE(s.LAST_RECV_TIME, s.CREATE_TIME), COALESCE(cur.now_ts, SYSDATE)) > 0
                                 THEN DATEDIFF(SECOND, COALESCE(s.LAST_RECV_TIME, s.CREATE_TIME), COALESCE(cur.now_ts, SYSDATE))
                                 ELSE 0 END) AS "max_duration_seconds"
                   FROM V$SESSIONS s
                   LEFT JOIN (SELECT LAST_RECV_TIME AS now_ts FROM V$SESSIONS WHERE SESS_ID = SESSID()) cur ON 1 = 1
                  WHERE s.SESS_ID <> SESSID()
                  GROUP BY LOWER(COALESCE(s.STATE, 'unknown'))
                  ORDER BY COUNT(*) DESC, "max_duration_seconds" DESC, "state" ASC
                  LIMIT ${ACTIVITY_LIMITS.stateBucket + 1}`,
                  ACTIVITY_LIMITS.stateBucket + 1,
                );
                const { items, truncated } = sliceBounded(normalizeColumnRows(stateResult), ACTIVITY_LIMITS.stateBucket);
                return {
                  truncated,
                  items: items.map((r): DamengSessionStateBucket => ({
                    state: toLowerStringOrNull(r.state) ?? 'unknown',
                    session_count: toFiniteNumber(r.session_count) ?? 0,
                    max_duration_seconds: toFiniteNumber(r.max_duration_seconds),
                  })),
                };
              },
              { items: [] as DamengSessionStateBucket[], truncated: false },
            );

            // 3. Active transactions via V$TRX (zero SQL_TEXT)
            const trxSection = await runDegradedSection(
              'active_transactions',
              signal,
              degradedSections,
              sanitizeDamengErrorReason,
              async () => {
                const trxResult = await executeQuery(
                  `SELECT CAST(t.ID AS VARCHAR(32)) AS "trx_id",
                        CAST(t.SESS_ID AS VARCHAR(32)) AS "session_id",
                        t.STATUS AS "trx_state",
                        t.ISOLATION AS "isolation_level",
                        t.READ_ONLY AS "read_only",
                        t.WAITING AS "waiting",
                        t.INS_CNT AS "insert_count",
                        t.UPD_CNT AS "update_count",
                        t.DEL_CNT AS "delete_count",
                        LOWER(COALESCE(s.STATE, 'unknown')) AS "session_status",
                        s.CURR_SCH AS "schema_name",
                        s.APPNAME AS "app_name",
                        CASE WHEN COALESCE(s.LAST_RECV_TIME, s.CREATE_TIME) IS NULL THEN NULL
                             WHEN DATEDIFF(SECOND, COALESCE(s.LAST_RECV_TIME, s.CREATE_TIME), COALESCE(cur.now_ts, SYSDATE)) > 0
                             THEN DATEDIFF(SECOND, COALESCE(s.LAST_RECV_TIME, s.CREATE_TIME), COALESCE(cur.now_ts, SYSDATE))
                             ELSE 0 END AS "session_age_seconds"
                   FROM V$TRX t
                   LEFT JOIN V$SESSIONS s ON s.SESS_ID = t.SESS_ID
                   LEFT JOIN (SELECT LAST_RECV_TIME AS now_ts FROM V$SESSIONS WHERE SESS_ID = SESSID()) cur ON 1 = 1
                  WHERE UPPER(COALESCE(t.STATUS, '')) IN ('ACTIVE', 'LOCK WAIT', 'LOCK_WAIT', 'ROLLING', 'ROLLING_SUSPEND')
                    AND (t.SESS_ID IS NULL OR t.SESS_ID <> SESSID())
                  ORDER BY CASE WHEN UPPER(COALESCE(t.STATUS, '')) LIKE 'LOCK%WAIT%'
                                  OR (t.WAITING IS NOT NULL AND CAST(t.WAITING AS VARCHAR(32)) NOT IN ('0', '0x0', '0x00000000', ''))
                                THEN 1 ELSE 0 END DESC,
                           "session_age_seconds" DESC NULLS LAST,
                           t.ID ASC
                  LIMIT ${ACTIVITY_LIMITS.trx + 1}`,
                  ACTIVITY_LIMITS.trx + 1,
                );
                const { items, truncated } = sliceBounded(normalizeColumnRows(trxResult), ACTIVITY_LIMITS.trx);
                return {
                  truncated,
                  items: items.map((r): DamengActiveTransactionRow => {
                    const rawState = sanitizeDamengMetadata(r.trx_state, 32);
                    const waiting = isDamengTrxWaiting(r.waiting, rawState);
                    return {
                      trx_id: toIdString(r.trx_id) ?? 'unknown',
                      session_id: toIdString(r.session_id),
                      trx_state: waiting ? 'LOCK WAIT' : rawState,
                      isolation_level: mapDamengIsolationLevel(r.isolation_level),
                      read_only: toNullableBool(r.read_only),
                      waiting,
                      insert_count: toFiniteNumber(r.insert_count),
                      update_count: toFiniteNumber(r.update_count),
                      delete_count: toFiniteNumber(r.delete_count),
                      session_status: toLowerStringOrNull(r.session_status),
                      schema_name: sanitizeDamengMetadata(r.schema_name, 64),
                      app_name: sanitizeDamengMetadata(r.app_name, 64),
                      session_age_seconds: toFiniteNumber(r.session_age_seconds),
                    };
                  }),
                };
              },
              { items: [] as DamengActiveTransactionRow[], truncated: false },
            );

            // 4. Lock wait chains via V$TRXWAIT + V$SESSIONS + V$TRX + optional V$LOCK metadata
            const lockChains = await runDegradedSection<DamengLockChainSummary | null>(
              'lock_wait_chains',
              signal,
              degradedSections,
              sanitizeDamengErrorReason,
              async () => {
                let waitResult;
                try {
                  waitResult = await executeQuery(buildDamengLockWaitSql(true), ACTIVITY_LIMITS.lockEdge + 1);
                } catch (lockJoinErr) {
                  signal?.throwIfAborted();
                  if (connectionTimedOut) throw lockJoinErr;
                  waitResult = await executeQuery(buildDamengLockWaitSql(false), ACTIVITY_LIMITS.lockEdge + 1);
                  degradedSections.push({ section: 'lock_metadata', reason: sanitizeDamengErrorReason(lockJoinErr) });
                }
                const { items, truncated } = sliceBounded(normalizeColumnRows(waitResult), ACTIVITY_LIMITS.lockEdge);
                const edges: DamengLockWaitEdge[] = items
                  .filter((r) => toIdString(r.waiting_trx_id) !== null && toIdString(r.blocking_trx_id) !== null)
                  .map((r) => ({
                    waiting_trx_id: toIdString(r.waiting_trx_id)!,
                    waiting_session_id: toIdString(r.waiting_session_id),
                    waiting_state: toLowerStringOrNull(r.waiting_state),
                    waiting_schema: sanitizeDamengMetadata(r.waiting_schema, 64),
                    waiting_app_name: sanitizeDamengMetadata(r.waiting_app_name, 64),
                    wait_time_ms: toFiniteNumber(r.wait_time_ms),
                    blocking_trx_id: toIdString(r.blocking_trx_id)!,
                    blocking_session_id: toIdString(r.blocking_session_id),
                    blocking_state: toLowerStringOrNull(r.blocking_state),
                    blocking_schema: sanitizeDamengMetadata(r.blocking_schema, 64),
                    blocking_app_name: sanitizeDamengMetadata(r.blocking_app_name, 64),
                    blocking_trx_status: sanitizeDamengMetadata(r.blocking_trx_status, 32),
                    blocking_session_age_seconds: toFiniteNumber(r.blocking_session_age_seconds),
                    lock_type: sanitizeDamengMetadata(r.lock_type, 32),
                    lock_mode: sanitizeDamengMetadata(r.lock_mode, 32),
                  }));
                return summarizeDamengLockWaitChains(edges, truncated);
              },
              null,
            );

            const observedAt = new Date().toISOString();
            if (!await revalidateAfterQuery()) return denied;
            return {
              success: true,
              data: {
                instanceId: id,
                engine: 'dameng',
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
            if (connectionTimedOut || !activeExecuteSettled) {
              const cleanup = instanceAccessLifecycle.track(id, () => releaseTemp()).catch(() => undefined);
              await cleanupDeadline(cleanup, cleanupGraceMs).catch(() => undefined);
            } else {
              await releaseTemp().catch(() => undefined);
            }
          }
        },
      });
    },
  };
}

export const readDamengActivityTool: AnyAgentTool = createReadDamengActivityTool();
