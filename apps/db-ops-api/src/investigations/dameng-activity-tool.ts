import { isIP } from 'node:net';
import dmdb from 'dmdb';
import { withTimeout } from '../promise-timeout.js';
import { cleanupDeadline, instanceAccessLifecycle } from '../resources/instance-access-lifecycle.js';
import type { AnyAgentTool } from '../tools/types.js';
import { sanitizeDiagnosticText } from './activity-redaction.js';
import {
  ACTIVITY_LIMITS, analyzeLockWaitGraph, compareNullableNumberDesc, compareNullableString,
  isDefaultDirectInvestigationAllowed, mergeMaxNumber, mergeNullableString, normalizeColumnRows,
  raceWithAbort, runDegradedSection, runDirectActivityTool, sliceBounded, toFiniteNumber,
  toIdString, toLowerStringOrNull, type DegradedSection,
} from './activity-tool-runtime.js';

const denied = { success: false as const, errorCode: 'DAMENG_INVESTIGATION_FORBIDDEN', error: '当前调查无权直连此达梦实例' };
const CONNECT_TIMEOUT_MS = 3_500, QUERY_TIMEOUT_MS = 3_000, CLEANUP_GRACE_MS = 1_500;
const DM_ISOLATION_NAMES: Readonly<Record<number, string>> = { 0: 'READ UNCOMMITTED', 1: 'READ COMMITTED', 2: 'REPEATABLE READ', 3: 'SERIALIZABLE' };
const VALID_HOSTNAME_RE = /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)*[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const dmAgeExpr = (alias: string, nullable = false) =>
  `CASE ${nullable ? `WHEN COALESCE(${alias}.LAST_RECV_TIME, ${alias}.CREATE_TIME) IS NULL THEN NULL ` : ''}WHEN DATEDIFF(SECOND, COALESCE(${alias}.LAST_RECV_TIME, ${alias}.CREATE_TIME), COALESCE(cur.now_ts, SYSDATE)) > 0 THEN DATEDIFF(SECOND, COALESCE(${alias}.LAST_RECV_TIME, ${alias}.CREATE_TIME), COALESCE(cur.now_ts, SYSDATE)) ELSE 0 END`;
const DM_CUR_JOIN = 'LEFT JOIN (SELECT LAST_RECV_TIME AS now_ts FROM V$SESSIONS WHERE SESS_ID = SESSID()) cur ON 1 = 1';

export interface DamengActiveSessionRow {
  session_id: string; trx_id: string | null; schema_name: string | null; state: string | null;
  duration_seconds: number | null; app_name: string | null; client_host: string | null;
}
export interface DamengSessionStateBucket { state: string; session_count: number; max_duration_seconds: number | null; }
export interface DamengActiveTransactionRow {
  trx_id: string; session_id: string | null; trx_state: string | null; isolation_level: string | null;
  read_only: boolean | null; waiting: boolean; insert_count: number | null; update_count: number | null;
  delete_count: number | null; session_status: string | null; schema_name: string | null;
  app_name: string | null; session_age_seconds: number | null;
}
export interface DamengLockWaitEdge {
  waiting_trx_id: string; waiting_session_id: string | null; waiting_state: string | null; waiting_schema: string | null;
  waiting_app_name: string | null; wait_time_ms: number | null; blocking_trx_id: string; blocking_session_id: string | null;
  blocking_state: string | null; blocking_schema: string | null; blocking_app_name: string | null;
  blocking_trx_status: string | null; blocking_session_age_seconds: number | null; lock_type: string | null; lock_mode: string | null;
}
export interface DamengRootBlocker {
  trx_id: string; session_id: string | null; state: string | null; schema_name: string | null; app_name: string | null;
  trx_status: string | null; session_age_seconds: number | null; blocked_session_count: number; lock_types: string[]; lock_modes: string[];
}
export interface DamengLockChainSummary {
  edges: DamengLockWaitEdge[]; root_blockers: DamengRootBlocker[];
  has_cycle: boolean; truncated: boolean; graph_complete: boolean; uncertainty_note?: string;
}
export interface DamengConnectionLike {
  execute(sql: string, bindParams?: unknown[], options?: Record<string, unknown>): Promise<{ rows?: unknown[]; metaData?: Array<{ name?: string }> }>;
  close(): Promise<void>; socket?: { destroy?: () => void };
}
export interface DamengDriverLike {
  OUT_FORMAT_OBJECT: number;
  getConnection(config: {
    user: string; password: string; connectString: string; schema?: string; autoCommit?: boolean;
    connectTimeout?: number; sessionTimeout?: number; socketTimeout?: number; loginEncrypt?: boolean;
  }): Promise<DamengConnectionLike>;
}
export interface DamengActivityToolDependencies { driver?: DamengDriverLike; queryTimeoutMs?: number; cleanupGraceMs?: number; }

function toNullableBool(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  const num = toFiniteNumber(value);
  if (num !== null) return num !== 0;
  if (typeof value === 'string') {
    const l = value.trim().toLowerCase();
    if (l === 'true' || l === 'y' || l === 'yes') return true;
    if (l === 'false' || l === 'n' || l === 'no') return false;
  }
  return null;
}
export const sanitizeDamengMetadata = (raw: unknown, maxLen = 64): string | null => sanitizeDiagnosticText(raw, maxLen);

export function mapDamengIsolationLevel(raw: unknown): string | null {
  if (raw == null || raw === '') return null;
  const num = toFiniteNumber(raw);
  if (num !== null && Number.isInteger(num) && Object.prototype.hasOwnProperty.call(DM_ISOLATION_NAMES, num)) return DM_ISOLATION_NAMES[num]!;
  return num !== null ? String(num) : sanitizeDamengMetadata(raw, 32);
}

export function isDamengTrxWaiting(rawWaiting: unknown, rawStatus: string | null): boolean {
  if (rawStatus && /LOCK[\s_]?WAIT/i.test(rawStatus)) return true;
  if (typeof rawWaiting === 'boolean') return rawWaiting;
  const num = toFiniteNumber(rawWaiting);
  if (num !== null) return num !== 0;
  if (typeof rawWaiting === 'string') {
    const t = rawWaiting.trim(), l = t.toLowerCase();
    if (!t || l === 'false' || l === 'n' || l === 'no') return false;
    if (l === 'true' || l === 'y' || l === 'yes') return true;
    if (/^(?:0x)?[0-9a-f]{1,32}$/i.test(t)) return /[1-9a-f]/i.test(t.replace(/^0x/i, ''));
  }
  return false;
}

export function buildDamengInvestigationConnectString(host: string, port: number): string {
  const cleanHost = typeof host === 'string' ? host.trim() : '';
  if (!cleanHost || (isIP(cleanHost) === 0 && !VALID_HOSTNAME_RE.test(cleanHost)) || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw Object.assign(new Error('DAMENG_TARGET_INVALID'), { code: 'DAMENG_TARGET_INVALID' });
  }
  return `${cleanHost}:${port}`;
}

function sanitizeDamengErrorReason(err: unknown): string {
  if (err && typeof err === 'object') {
    const r = err as { errCode?: unknown; errorNum?: unknown; code?: unknown };
    if (typeof r.errCode === 'number' && Number.isInteger(r.errCode)) return `DM_${Math.abs(r.errCode)}`;
    if (typeof r.errorNum === 'number' && Number.isInteger(r.errorNum)) return `DM_${Math.abs(r.errorNum)}`;
    if (typeof r.code === 'string' && /^[A-Z][A-Z0-9_]{2,48}$/.test(r.code.trim())) return r.code.trim();
  }
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /timed out|timeout/i.test(msg) ? 'QUERY_TIMEOUT'
    : /权限|privilege|permission|denied/i.test(msg) ? 'PRIVILEGE_DENIED'
      : /无效的表或视图|invalid table or view/i.test(msg) ? 'VIEW_UNAVAILABLE' : 'QUERY_UNAVAILABLE';
}

const mapDamengEdge = (r: Record<string, unknown>): DamengLockWaitEdge => ({
  waiting_trx_id: toIdString(r.waiting_trx_id)!, waiting_session_id: toIdString(r.waiting_session_id),
  waiting_state: toLowerStringOrNull(r.waiting_state), waiting_schema: sanitizeDamengMetadata(r.waiting_schema, 64),
  waiting_app_name: sanitizeDamengMetadata(r.waiting_app_name, 64), wait_time_ms: toFiniteNumber(r.wait_time_ms),
  blocking_trx_id: toIdString(r.blocking_trx_id)!, blocking_session_id: toIdString(r.blocking_session_id),
  blocking_state: toLowerStringOrNull(r.blocking_state), blocking_schema: sanitizeDamengMetadata(r.blocking_schema, 64),
  blocking_app_name: sanitizeDamengMetadata(r.blocking_app_name, 64), blocking_trx_status: sanitizeDamengMetadata(r.blocking_trx_status, 32),
  blocking_session_age_seconds: toFiniteNumber(r.blocking_session_age_seconds),
  lock_type: sanitizeDamengMetadata(r.lock_type, 32), lock_mode: sanitizeDamengMetadata(r.lock_mode, 32),
});

interface DamengBlockerMeta {
  session_id: string | null; state: string | null; schema_name: string | null; app_name: string | null;
  trx_status: string | null; session_age_seconds: number | null; lockTypes: Set<string>; lockModes: Set<string>;
}

export function summarizeDamengLockWaitChains(edges: readonly DamengLockWaitEdge[], truncated = false): DamengLockChainSummary {
  const validEdges = edges
    .filter(e => toIdString(e.waiting_trx_id) !== null && toIdString(e.blocking_trx_id) !== null)
    .map(e => mapDamengEdge(e as unknown as Record<string, unknown>))
    .sort((a, b) => a.waiting_trx_id.localeCompare(b.waiting_trx_id) || a.blocking_trx_id.localeCompare(b.blocking_trx_id)
      || compareNullableString(a.waiting_session_id, b.waiting_session_id) || compareNullableString(a.blocking_session_id, b.blocking_session_id)
      || compareNullableString(a.lock_type, b.lock_type) || compareNullableString(a.lock_mode, b.lock_mode)
      || compareNullableString(a.blocking_state, b.blocking_state) || compareNullableString(a.blocking_trx_status, b.blocking_trx_status)
      || compareNullableString(a.waiting_state, b.waiting_state) || compareNullableNumberDesc(a.wait_time_ms, b.wait_time_ms)
      || compareNullableNumberDesc(a.blocking_session_age_seconds, b.blocking_session_age_seconds)
      || compareNullableString(a.blocking_schema, b.blocking_schema) || compareNullableString(a.blocking_app_name, b.blocking_app_name)
      || compareNullableString(a.waiting_schema, b.waiting_schema) || compareNullableString(a.waiting_app_name, b.waiting_app_name));

  return analyzeLockWaitGraph<string, DamengLockWaitEdge, DamengBlockerMeta, DamengRootBlocker>({
    edges: validEdges, truncated, compareId: (a, b) => (a < b ? -1 : a > b ? 1 : 0),
    getWaiterId: e => e.waiting_trx_id, getBlockerId: e => e.blocking_trx_id,
    initBlocker: (_id, e) => ({
      session_id: e.blocking_session_id, state: e.blocking_state, schema_name: e.blocking_schema, app_name: e.blocking_app_name,
      trx_status: e.blocking_trx_status, session_age_seconds: e.blocking_session_age_seconds,
      lockTypes: new Set(e.lock_type ? [e.lock_type] : []), lockModes: new Set(e.lock_mode ? [e.lock_mode] : []),
    }),
    mergeBlocker: (ex, e) => {
      ex.session_id = mergeNullableString(ex.session_id, e.blocking_session_id);
      ex.state = mergeNullableString(ex.state, e.blocking_state);
      ex.schema_name = mergeNullableString(ex.schema_name, e.blocking_schema);
      ex.app_name = mergeNullableString(ex.app_name, e.blocking_app_name);
      ex.trx_status = mergeNullableString(ex.trx_status, e.blocking_trx_status);
      ex.session_age_seconds = mergeMaxNumber(ex.session_age_seconds, e.blocking_session_age_seconds);
      if (e.lock_type) ex.lockTypes.add(e.lock_type);
      if (e.lock_mode) ex.lockModes.add(e.lock_mode);
    },
    recordWaiterSession: (wTrx, e, map) => { if (e.waiting_session_id && !map.has(wTrx)) map.set(wTrx, e.waiting_session_id); },
    getBlockedKey: (wTrx, map) => { const sid = map.get(wTrx); return sid ? `sess:${sid}` : `trx:${wTrx}`; },
    buildRootBlocker: (trxId, m, blockedCount) => ({
      trx_id: trxId, session_id: m.session_id, state: m.state, schema_name: m.schema_name, app_name: m.app_name,
      trx_status: m.trx_status, session_age_seconds: m.session_age_seconds, blocked_session_count: blockedCount,
      lock_types: [...m.lockTypes].sort(), lock_modes: [...m.lockModes].sort(),
    }),
    compareRootBlocker: (a, b) => b.blocked_session_count - a.blocked_session_count || a.trx_id.localeCompare(b.trx_id),
  });
}

const buildDamengLockWaitSql = (includeLockJoin: boolean) => `SELECT CAST(w.ID AS VARCHAR(32)) AS "waiting_trx_id",
  CAST(ws.SESS_ID AS VARCHAR(32)) AS "waiting_session_id", LOWER(COALESCE(ws.STATE, 'unknown')) AS "waiting_state",
  ws.CURR_SCH AS "waiting_schema", ws.APPNAME AS "waiting_app_name", w.WAIT_TIME AS "wait_time_ms",
  CAST(w.WAIT_FOR_ID AS VARCHAR(32)) AS "blocking_trx_id", CAST(bs.SESS_ID AS VARCHAR(32)) AS "blocking_session_id",
  LOWER(COALESCE(bs.STATE, 'unknown')) AS "blocking_state", bs.CURR_SCH AS "blocking_schema", bs.APPNAME AS "blocking_app_name",
  bt.STATUS AS "blocking_trx_status", ${dmAgeExpr('bs', true)} AS "blocking_session_age_seconds"${includeLockJoin ? ', wl.LOCK_TYPE AS "lock_type", wl.LOCK_MODE AS "lock_mode"' : ''}
  FROM V$TRXWAIT w LEFT JOIN V$SESSIONS ws ON ws.TRX_ID = w.ID LEFT JOIN V$SESSIONS bs ON bs.TRX_ID = w.WAIT_FOR_ID LEFT JOIN V$TRX bt ON bt.ID = w.WAIT_FOR_ID${includeLockJoin ? ' LEFT JOIN (SELECT TRX_ID, MIN(LTYPE) AS LOCK_TYPE, MIN(LMODE) AS LOCK_MODE FROM V$LOCK WHERE BLOCKED = 1 GROUP BY TRX_ID) wl ON wl.TRX_ID = w.ID' : ''} ${DM_CUR_JOIN}
  WHERE (ws.SESS_ID IS NULL OR ws.SESS_ID <> SESSID()) ORDER BY w.WAIT_TIME DESC NULLS LAST, w.ID ASC, w.WAIT_FOR_ID ASC LIMIT ${ACTIVITY_LIMITS.lockEdge + 1}`;

export function createReadDamengActivityTool(deps: DamengActivityToolDependencies = {}): AnyAgentTool {
  const driver: DamengDriverLike = deps.driver ?? (dmdb as unknown as DamengDriverLike);
  const queryTimeoutMs = deps.queryTimeoutMs ?? QUERY_TIMEOUT_MS, cleanupGraceMs = deps.cleanupGraceMs ?? CLEANUP_GRACE_MS;
  return {
    name: 'read_dameng_activity',
    description: '在达梦 DM8 调查中读取此刻的只读现场诊断快照：活动会话（V$SESSIONS）、全量会话状态分布（含 IDLE 持锁事务）、活动事务（V$TRX）与基于 V$TRXWAIT/V$LOCK 的锁等待链及根阻塞者。仅返回脱敏诊断字段，不含原始 SQL 文本。',
    group: 'db_ops',
    parameters: { type: 'object', properties: { instance_id: { type: 'integer', minimum: 1, description: 'Slide 达梦 DM8 实例 ID' } }, required: ['instance_id'] },
    readOnly: true,
    handler(args, context) {
      return runDirectActivityTool({
        toolName: 'read_dameng_activity', dbType: 'dameng', denied, args, context,
        credentialGuardMessage: '禁止向达梦现场调查工具传递凭据或敏感参数', rejectExtraArgs: true,
        isDirectAllowed: isDefaultDirectInvestigationAllowed, verifyTarget: async (_id, dbType) => dbType === 'dameng',
        execute: async ({ id, instance, password, target, signal, revalidateAfterQuery }) => {
          let connectString: string;
          try { connectString = buildDamengInvestigationConnectString(target.address, target.port); }
          catch { return { success: false, errorCode: 'DAMENG_TARGET_INVALID', error: '达梦目标地址不符合安全校验规则' }; }
          signal?.throwIfAborted();
          const connection = await withTimeout(
            driver.getConnection({
              user: instance.username, password, connectString, autoCommit: false,
              connectTimeout: 3_000, sessionTimeout: Math.max(1, Math.ceil(queryTimeoutMs / 1000)), socketTimeout: 4_000, loginEncrypt: false,
            }), CONNECT_TIMEOUT_MS, 'DAMENG_CONNECT_TIMEOUT', lateConn => {
              const cleanup = instanceAccessLifecycle.ownTemporary(id, async () => { lateConn.socket?.destroy?.(); await lateConn.close().catch(() => undefined); });
              void instanceAccessLifecycle.track(id, cleanup).catch(() => undefined);
            });

          let activeExecuteSettled = true, activeExecuteFinished: Promise<void> = Promise.resolve(), connectionTimedOut = false, connectionClosed = false;
          const releaseTemp = instanceAccessLifecycle.ownTemporary(id, async () => {
            if (!activeExecuteSettled && !connectionTimedOut) await cleanupDeadline(activeExecuteFinished, Math.min(Math.floor(cleanupGraceMs / 4), 100)).catch(() => undefined);
            if (!connectionClosed) {
              connectionClosed = true;
              if (!activeExecuteSettled || connectionTimedOut) { try { connection.socket?.destroy?.(); } catch { /* ignore */ } }
              await connection.close().catch(() => undefined);
            }
          });
          const cancel = () => { connectionTimedOut = true; void releaseTemp().catch(() => undefined); };
          signal?.addEventListener('abort', cancel, { once: true });

          const executeBound = async (sql: string, options?: Record<string, unknown>, timeoutMessage = 'DAMENG_QUERY_TIMEOUT') => {
            signal?.throwIfAborted();
            if (connectionTimedOut) throw Object.assign(new Error(timeoutMessage), { code: 'QUERY_TIMEOUT' });
            const p = connection.execute(sql, [], { ...(options ?? {}), autoCommit: false });
            activeExecuteSettled = false;
            activeExecuteFinished = p.then(() => { activeExecuteSettled = true; }, () => { activeExecuteSettled = true; });
            try { return await withTimeout(raceWithAbort(p, signal, 'ABORTED'), queryTimeoutMs, timeoutMessage); }
            catch (err) {
              if (!activeExecuteSettled || (err instanceof Error && err.message === timeoutMessage) || signal?.aborted) connectionTimedOut = true;
              throw err;
            }
          };
          const executeQuery = (sql: string, maxRows: number) => executeBound(sql, { outFormat: driver.OUT_FORMAT_OBJECT, maxRows });
          try {
            signal?.throwIfAborted();
            await executeBound('SET TRANSACTION READ ONLY', undefined, 'DAMENG_READONLY_TX_TIMEOUT');
            const activeRes = await executeQuery(
              `SELECT CAST(s.SESS_ID AS VARCHAR(32)) AS "session_id", CAST(s.TRX_ID AS VARCHAR(32)) AS "trx_id", s.CURR_SCH AS "schema_name",
                LOWER(COALESCE(s.STATE, 'unknown')) AS "state", s.APPNAME AS "app_name", s.CLNT_HOST AS "client_host", ${dmAgeExpr('s')} AS "duration_seconds"
                FROM V$SESSIONS s ${DM_CUR_JOIN} WHERE s.STATE = 'ACTIVE' AND s.SESS_ID <> SESSID()
                ORDER BY "duration_seconds" DESC, s.SESS_ID ASC LIMIT ${ACTIVITY_LIMITS.active + 1}`, ACTIVITY_LIMITS.active + 1);
            const { items: rawActive, truncated: activeTrunc } = sliceBounded(normalizeColumnRows(activeRes), ACTIVITY_LIMITS.active);
            const rows: DamengActiveSessionRow[] = rawActive.filter(r => toIdString(r.session_id) !== null).map(r => ({
              session_id: toIdString(r.session_id)!, trx_id: toIdString(r.trx_id), schema_name: sanitizeDamengMetadata(r.schema_name, 64),
              state: toLowerStringOrNull(r.state), duration_seconds: toFiniteNumber(r.duration_seconds),
              app_name: sanitizeDamengMetadata(r.app_name, 64), client_host: sanitizeDamengMetadata(r.client_host, 64),
            }));

            const degraded: DegradedSection[] = [];
            const stateSection = await runDegradedSection('session_states', signal, degraded, sanitizeDamengErrorReason, async () => {
              const res = await executeQuery(
                `SELECT LOWER(COALESCE(s.STATE, 'unknown')) AS "state", COUNT(*) AS "session_count", MAX(${dmAgeExpr('s')}) AS "max_duration_seconds"
                  FROM V$SESSIONS s ${DM_CUR_JOIN} WHERE s.SESS_ID <> SESSID() GROUP BY LOWER(COALESCE(s.STATE, 'unknown'))
                  ORDER BY COUNT(*) DESC, "max_duration_seconds" DESC, "state" ASC LIMIT ${ACTIVITY_LIMITS.stateBucket + 1}`, ACTIVITY_LIMITS.stateBucket + 1);
              const { items, truncated } = sliceBounded(normalizeColumnRows(res), ACTIVITY_LIMITS.stateBucket);
              return { truncated, items: items.map((r): DamengSessionStateBucket => ({ state: toLowerStringOrNull(r.state) ?? 'unknown', session_count: toFiniteNumber(r.session_count) ?? 0, max_duration_seconds: toFiniteNumber(r.max_duration_seconds) })) };
            }, { items: [] as DamengSessionStateBucket[], truncated: false });

            const trxSection = await runDegradedSection('active_transactions', signal, degraded, sanitizeDamengErrorReason, async () => {
              const res = await executeQuery(
                `SELECT CAST(t.ID AS VARCHAR(32)) AS "trx_id", CAST(t.SESS_ID AS VARCHAR(32)) AS "session_id", t.STATUS AS "trx_state",
                  t.ISOLATION AS "isolation_level", t.READ_ONLY AS "read_only", t.WAITING AS "waiting",
                  t.INS_CNT AS "insert_count", t.UPD_CNT AS "update_count", t.DEL_CNT AS "delete_count",
                  LOWER(COALESCE(s.STATE, 'unknown')) AS "session_status", s.CURR_SCH AS "schema_name", s.APPNAME AS "app_name",
                  ${dmAgeExpr('s', true)} AS "session_age_seconds"
                  FROM V$TRX t LEFT JOIN V$SESSIONS s ON s.SESS_ID = t.SESS_ID ${DM_CUR_JOIN}
                  WHERE UPPER(COALESCE(t.STATUS, '')) IN ('ACTIVE', 'LOCK WAIT', 'LOCK_WAIT', 'ROLLING', 'ROLLING_SUSPEND') AND (t.SESS_ID IS NULL OR t.SESS_ID <> SESSID())
                  ORDER BY CASE WHEN UPPER(COALESCE(t.STATUS, '')) LIKE 'LOCK%WAIT%' OR (t.WAITING IS NOT NULL AND CAST(t.WAITING AS VARCHAR(32)) NOT IN ('0', '0x0', '0x00000000', '')) THEN 1 ELSE 0 END DESC, "session_age_seconds" DESC NULLS LAST, t.ID ASC
                  LIMIT ${ACTIVITY_LIMITS.trx + 1}`, ACTIVITY_LIMITS.trx + 1);
              const { items, truncated } = sliceBounded(normalizeColumnRows(res), ACTIVITY_LIMITS.trx);
              return { truncated, items: items.map((r): DamengActiveTransactionRow => {
                const rawState = sanitizeDamengMetadata(r.trx_state, 32), waiting = isDamengTrxWaiting(r.waiting, rawState);
                return {
                  trx_id: toIdString(r.trx_id) ?? 'unknown', session_id: toIdString(r.session_id), trx_state: waiting ? 'LOCK WAIT' : rawState,
                  isolation_level: mapDamengIsolationLevel(r.isolation_level), read_only: toNullableBool(r.read_only), waiting,
                  insert_count: toFiniteNumber(r.insert_count), update_count: toFiniteNumber(r.update_count), delete_count: toFiniteNumber(r.delete_count),
                  session_status: toLowerStringOrNull(r.session_status), schema_name: sanitizeDamengMetadata(r.schema_name, 64),
                  app_name: sanitizeDamengMetadata(r.app_name, 64), session_age_seconds: toFiniteNumber(r.session_age_seconds),
                };
              }) };
            }, { items: [] as DamengActiveTransactionRow[], truncated: false });

            const lockChains = await runDegradedSection<DamengLockChainSummary | null>('lock_wait_chains', signal, degraded, sanitizeDamengErrorReason, async () => {
              let waitResult;
              try { waitResult = await executeQuery(buildDamengLockWaitSql(true), ACTIVITY_LIMITS.lockEdge + 1); }
              catch (err) {
                signal?.throwIfAborted();
                if (connectionTimedOut) throw err;
                waitResult = await executeQuery(buildDamengLockWaitSql(false), ACTIVITY_LIMITS.lockEdge + 1);
                degraded.push({ section: 'lock_metadata', reason: sanitizeDamengErrorReason(err) });
              }
              const { items, truncated } = sliceBounded(normalizeColumnRows(waitResult), ACTIVITY_LIMITS.lockEdge);
              return summarizeDamengLockWaitChains(items.filter(r => toIdString(r.waiting_trx_id) !== null && toIdString(r.blocking_trx_id) !== null).map(mapDamengEdge), truncated);
            }, null);

            const observedAt = new Date().toISOString();
            if (!await revalidateAfterQuery()) return denied;
            return {
              success: true,
              data: {
                instanceId: id, engine: 'dameng', source: 'database_direct', observedAt, rows,
                session_states: stateSection.items, active_transactions: trxSection.items, lock_wait_chains: lockChains,
                truncated: activeTrunc || stateSection.truncated || trxSection.truncated || Boolean(lockChains?.truncated),
                ...(degraded.length ? { degraded_sections: degraded } : {}),
              },
            };
          } finally {
            signal?.removeEventListener('abort', cancel);
            if (connectionTimedOut || !activeExecuteSettled) await cleanupDeadline(instanceAccessLifecycle.track(id, () => releaseTemp()).catch(() => undefined), cleanupGraceMs).catch(() => undefined);
            else await releaseTemp().catch(() => undefined);
          }
        },
      });
    },
  };
}

export const readDamengActivityTool: AnyAgentTool = createReadDamengActivityTool();
