import { isIP } from 'node:net';
import oracledb from 'oracledb';
import { actorContextService } from '../auth/actor-context.js';
import { hasInstanceAccess } from '../auth/require-instance-access.js';
import { hasPermission } from '../auth/require-permission.js';
import { databaseService } from '../database-service.js';
import { instanceDatabaseService } from '../instance-database-service.js';
import { hertzBeatRuntime } from '../monitoring/hertzbeat/runtime.js';
import {
  canFallbackToOracleJdbcBridge,
  ensureOracleClientReady,
  shouldUseOracleJdbcBridge,
  supportsOracleCallTimeout,
} from '../oracle-client.js';
import {
  isOracle11gThinUnsupportedError,
  openOracleJdbcConnection,
  OracleJdbcBridgeConnection,
} from '../oracle-jdbc-bridge.js';
import { withTimeout } from '../promise-timeout.js';
import { cleanupDeadline, instanceAccessLifecycle } from '../resources/instance-access-lifecycle.js';
import { authorizeDatabaseTarget } from '../security/database-target-policy.js';
import { rejectPlaintextCredentialArgs } from '../tools/credential-guard.js';
import type { AnyAgentTool } from '../tools/types.js';
import { sanitizeDiagnosticText } from './activity-redaction.js';
import {
  handleActivityToolFailure,
  MANAGED_ACTIVITY_TARGET_POLICY_OPTIONS,
} from './activity-tool-support.js';

const denied = {
  success: false,
  errorCode: 'ORACLE_INVESTIGATION_FORBIDDEN',
  error: '当前调查无权直连此 Oracle 实例',
};

const ALLOWED_ARGS = new Set(['instance_id']);
const ACTIVE_ROW_LIMIT = 25;
const STATE_BUCKET_LIMIT = 30;
const TRX_LIMIT = 25;
const LOCK_EDGE_LIMIT = 64;
const CONNECT_TIMEOUT_MS = 3_500;
const QUERY_TIMEOUT_MS = 3_000;
const SERVICE_NAME_PATTERN = /^[A-Za-z0-9._$-]{1,128}$/;
const ORACLE_SQL_ID_PATTERN = /^[0-9a-df-hj-km-np-z]{13}$/;
const WAIT_GRAPH_TRUNCATED_NOTE = 'WAIT_GRAPH_TRUNCATED_COUNTS_AND_CYCLES_MAY_BE_INCOMPLETE';

const ORACLE_LOCK_MODE_MAP: Record<number, string> = {
  0: 'None',
  1: 'Null',
  2: 'Row-S (SS)',
  3: 'Row-X (SX)',
  4: 'Share (S)',
  5: 'S/Row-X (SSX)',
  6: 'Exclusive (X)',
};

export interface OracleActiveSessionRow {
  session_id: number;
  serial_num: number | null;
  schema_name: string | null;
  state: string | null;
  wait_class: string | null;
  wait_event: string | null;
  wait_state: string | null;
  seconds_in_wait: number | null;
  duration_seconds: number | null;
  sql_id: string | null;
  blocking_session_id: number | null;
  blocking_session_status: string | null;
  program: string | null;
  module: string | null;
  action: string | null;
}

export interface OracleSessionStateBucket {
  state: string;
  wait_class: string | null;
  session_count: number;
  max_duration_seconds: number | null;
}

export interface OracleActiveTransactionRow {
  trx_id: string;
  session_id: number | null;
  serial_num: number | null;
  trx_state: string | null;
  trx_started: string | null;
  trx_age_seconds: number | null;
  used_undo_blocks: number | null;
  used_undo_records: number | null;
  session_status: string | null;
  wait_class: string | null;
  wait_event: string | null;
  sql_id: string | null;
  module: string | null;
}

export interface OracleLockWaitEdge {
  waiting_session_id: number;
  waiting_serial_num: number | null;
  waiting_state: string | null;
  waiting_wait_class: string | null;
  waiting_event: string | null;
  waiting_seconds: number | null;
  waiting_sql_id: string | null;
  waiting_module: string | null;
  blocking_session_id: number;
  blocking_serial_num: number | null;
  blocking_state: string | null;
  blocking_wait_class: string | null;
  blocking_event: string | null;
  blocking_duration_seconds: number | null;
  blocking_trx_started: string | null;
  blocking_trx_age_seconds: number | null;
  blocking_sql_id: string | null;
  blocking_module: string | null;
  lock_type: string | null;
  lock_mode: string | null;
}

export interface OracleRootBlocker {
  session_id: number;
  serial_num: number | null;
  state: string | null;
  wait_class: string | null;
  wait_event: string | null;
  duration_seconds: number | null;
  trx_started: string | null;
  trx_age_seconds: number | null;
  sql_id: string | null;
  module: string | null;
  blocked_session_count: number;
  lock_types: string[];
  lock_modes: string[];
}

export interface OracleLockChainSummary {
  edges: OracleLockWaitEdge[];
  root_blockers: OracleRootBlocker[];
  has_cycle: boolean;
  truncated: boolean;
  graph_complete: boolean;
  uncertainty_note?: string;
}

export interface OracleConnectionLike {
  callTimeout?: number;
  execute(
    sql: string,
    bindParams?: unknown[],
    options?: Record<string, unknown>,
  ): Promise<{ rows?: unknown[]; metaData?: Array<{ name?: string }> }>;
  breakExecution?(): Promise<void>;
  break?(): Promise<void>;
  close(): Promise<void>;
}

export interface OracleDriverLike {
  thin: boolean;
  oracleClientVersion: number;
  OUT_FORMAT_OBJECT: number;
  getConnection(config: {
    user: string;
    password: string;
    connectString: string;
    connectTimeout?: number;
  }): Promise<OracleConnectionLike>;
}

export interface OracleActivityToolDependencies {
  driver?: OracleDriverLike;
  ensureClientReady?: () => void;
  queryTimeoutMs?: number;
  cleanupGraceMs?: number;
}

function toFiniteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(num) ? num : null;
}

function toPositiveSid(value: unknown): number | null {
  const num = toFiniteNumber(value);
  return num !== null && Number.isSafeInteger(num) && num > 0 ? num : null;
}

function toIsoOrNull(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
  }
  return null;
}

function normalizeSqlId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return ORACLE_SQL_ID_PATTERN.test(trimmed) ? trimmed : null;
}

export function sanitizeOracleMetadata(raw: unknown, maxLen = 64): string | null {
  return sanitizeDiagnosticText(raw, maxLen);
}

export function mapOracleLockMode(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      return ORACLE_LOCK_MODE_MAP[Number(trimmed)] ?? null;
    }
    return sanitizeOracleMetadata(trimmed, 32);
  }
  const num = toFiniteNumber(value);
  if (num !== null && Number.isInteger(num) && Object.prototype.hasOwnProperty.call(ORACLE_LOCK_MODE_MAP, num)) {
    return ORACLE_LOCK_MODE_MAP[num]!;
  }
  return null;
}

/**
 * Validates host, port, and Oracle service name strictly before interpolating
 * into a TNS connect descriptor to eliminate TNS syntax/descriptor injection.
 */
export function buildOracleInvestigationConnectString(
  host: string,
  port: number,
  serviceName: string | null | undefined,
): string {
  const cleanHost = typeof host === 'string' ? host.trim() : '';
  const validHost = Boolean(cleanHost) && (isIP(cleanHost) !== 0 || /^[A-Za-z0-9.-]{1,253}$/.test(cleanHost));
  if (!validHost) {
    throw Object.assign(new Error('ORACLE_TARGET_INVALID'), { code: 'ORACLE_TARGET_INVALID' });
  }
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw Object.assign(new Error('ORACLE_TARGET_INVALID'), { code: 'ORACLE_TARGET_INVALID' });
  }
  const resolvedService = typeof serviceName === 'string' && serviceName.trim()
    ? serviceName.trim()
    : 'ORCL';
  if (!SERVICE_NAME_PATTERN.test(resolvedService)) {
    throw Object.assign(new Error('ORACLE_SERVICE_NAME_INVALID'), { code: 'ORACLE_SERVICE_NAME_INVALID' });
  }
  // Include TNS CONNECT_TIMEOUT / TRANSPORT_CONNECT_TIMEOUT so Thick mode also enforces native connect bounds.
  return `(DESCRIPTION=(CONNECT_TIMEOUT=3)(TRANSPORT_CONNECT_TIMEOUT=3)(ADDRESS=(PROTOCOL=TCP)(HOST=${cleanHost})(PORT=${port}))(CONNECT_DATA=(SERVICE_NAME=${resolvedService})))`;
}

function sanitizeOracleErrorReason(err: unknown): string {
  if (err && typeof err === 'object') {
    const rec = err as { errorNum?: unknown; code?: unknown; message?: unknown };
    if (typeof rec.errorNum === 'number' && Number.isInteger(rec.errorNum) && rec.errorNum > 0) {
      return `ORA-${String(rec.errorNum).padStart(5, '0')}`;
    }
    if (typeof rec.code === 'string' && /^(?:ORA-\d{5}|DPI-\d{4}|NJS-\d{3}|[A-Z][A-Z0-9_]{2,48})$/.test(rec.code.trim())) {
      return rec.code.trim();
    }
  }
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const oraMatch = /\b(ORA-\d{5}|DPI-\d{4}|NJS-\d{3})\b/i.exec(msg);
  if (oraMatch) return oraMatch[1]!.toUpperCase();
  if (/timed out|timeout/i.test(msg)) return 'QUERY_TIMEOUT';
  return 'QUERY_UNAVAILABLE';
}

function normalizeRows(
  result: { rows?: unknown[]; metaData?: Array<{ name?: string }> } | undefined,
): Array<Record<string, unknown>> {
  const rows = result?.rows;
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const metaNames = Array.isArray(result?.metaData)
    ? result.metaData.map((col, idx) => (typeof col?.name === 'string' && col.name ? col.name.toLowerCase() : `col_${idx}`))
    : [];
  const out: Array<Record<string, unknown>> = [];
  for (const row of rows) {
    if (Array.isArray(row)) {
      const obj: Record<string, unknown> = {};
      for (let i = 0; i < row.length; i++) {
        obj[metaNames[i] ?? `col_${i}`] = row[i];
      }
      out.push(obj);
    } else if (row && typeof row === 'object') {
      const obj: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(row as Record<string, unknown>)) {
        obj[k.toLowerCase()] = v;
      }
      out.push(obj);
    }
  }
  return out;
}

function compareNullableString(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a.localeCompare(b);
}

function compareNullableNumberDesc(a: number | null, b: number | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return b - a;
}

function mergeNullableString(current: string | null, candidate: string | null): string | null {
  if (current === null) return candidate;
  if (candidate === null) return current;
  return candidate.localeCompare(current) < 0 ? candidate : current;
}

function mergeMaxNumber(current: number | null, candidate: number | null): number | null {
  if (current === null) return candidate;
  if (candidate === null) return current;
  return Math.max(current, candidate);
}

function mergeEarliestIso(current: string | null, candidate: string | null): string | null {
  if (current === null) return candidate;
  if (candidate === null) return current;
  return Date.parse(candidate) < Date.parse(current) ? candidate : current;
}

interface OracleBlockerMetadata {
  session_id: number;
  serial_num: number | null;
  state: string | null;
  wait_class: string | null;
  wait_event: string | null;
  duration_seconds: number | null;
  trx_started: string | null;
  trx_age_seconds: number | null;
  sql_id: string | null;
  module: string | null;
}

/**
 * Pure, order-independent Oracle lock-wait chain analyzer:
 * - Canonicalizes and deduplicates waiting_session_id -> blocking_session_id edges
 * - Detects cycles deterministically via iterative 3-color DFS over ascending numeric SIDs
 * - Computes exact distinct blocked sessions per root blocker via reverse BFS
 * - Surfaces explicit uncertainty when wait-edge collection was truncated
 */
export function summarizeOracleLockWaitChains(
  edges: readonly OracleLockWaitEdge[],
  truncated = false,
): OracleLockChainSummary {
  const validEdges = edges
    .filter(edge => toPositiveSid(edge.waiting_session_id) !== null && toPositiveSid(edge.blocking_session_id) !== null)
    .map(edge => ({
      waiting_session_id: Number(edge.waiting_session_id),
      waiting_serial_num: toFiniteNumber(edge.waiting_serial_num),
      waiting_state: typeof edge.waiting_state === 'string' && edge.waiting_state ? edge.waiting_state.toLowerCase() : null,
      waiting_wait_class: sanitizeOracleMetadata(edge.waiting_wait_class, 64),
      waiting_event: sanitizeOracleMetadata(edge.waiting_event, 64),
      waiting_seconds: toFiniteNumber(edge.waiting_seconds),
      waiting_sql_id: normalizeSqlId(edge.waiting_sql_id),
      waiting_module: sanitizeOracleMetadata(edge.waiting_module, 64),
      blocking_session_id: Number(edge.blocking_session_id),
      blocking_serial_num: toFiniteNumber(edge.blocking_serial_num),
      blocking_state: typeof edge.blocking_state === 'string' && edge.blocking_state ? edge.blocking_state.toLowerCase() : null,
      blocking_wait_class: sanitizeOracleMetadata(edge.blocking_wait_class, 64),
      blocking_event: sanitizeOracleMetadata(edge.blocking_event, 64),
      blocking_duration_seconds: toFiniteNumber(edge.blocking_duration_seconds),
      blocking_trx_started: toIsoOrNull(edge.blocking_trx_started),
      blocking_trx_age_seconds: toFiniteNumber(edge.blocking_trx_age_seconds),
      blocking_sql_id: normalizeSqlId(edge.blocking_sql_id),
      blocking_module: sanitizeOracleMetadata(edge.blocking_module, 64),
      lock_type: sanitizeOracleMetadata(edge.lock_type, 32),
      lock_mode: mapOracleLockMode(edge.lock_mode),
    }))
    .sort((a, b) =>
      a.waiting_session_id - b.waiting_session_id
      || a.blocking_session_id - b.blocking_session_id
      || compareNullableNumberDesc(a.blocking_serial_num, b.blocking_serial_num)
      || compareNullableNumberDesc(a.waiting_serial_num, b.waiting_serial_num)
      || compareNullableString(a.lock_type, b.lock_type)
      || compareNullableString(a.lock_mode, b.lock_mode)
      || compareNullableString(a.blocking_state, b.blocking_state)
      || compareNullableString(a.blocking_wait_class, b.blocking_wait_class)
      || compareNullableString(a.blocking_event, b.blocking_event)
      || compareNullableString(a.waiting_state, b.waiting_state)
      || compareNullableString(a.waiting_wait_class, b.waiting_wait_class)
      || compareNullableString(a.waiting_event, b.waiting_event)
      || compareNullableNumberDesc(a.blocking_trx_age_seconds, b.blocking_trx_age_seconds)
      || compareNullableNumberDesc(a.blocking_duration_seconds, b.blocking_duration_seconds)
      || compareNullableNumberDesc(a.waiting_seconds, b.waiting_seconds)
      || compareNullableString(a.blocking_trx_started, b.blocking_trx_started)
      || compareNullableString(a.blocking_sql_id, b.blocking_sql_id)
      || compareNullableString(a.blocking_module, b.blocking_module)
      || compareNullableString(a.waiting_sql_id, b.waiting_sql_id)
      || compareNullableString(a.waiting_module, b.waiting_module));

  const dedupedEdges: OracleLockWaitEdge[] = [];
  const edgeKeys = new Set<string>();
  const blockersByWaiter = new Map<number, Set<number>>();
  const waitersByBlocker = new Map<number, Set<number>>();
  const blockerInfo = new Map<number, OracleBlockerMetadata>();
  const lockTypesByBlocker = new Map<number, Set<string>>();
  const lockModesByBlocker = new Map<number, Set<string>>();
  const allNodes = new Set<number>();

  for (const edge of validEdges) {
    const wSid = edge.waiting_session_id;
    const bSid = edge.blocking_session_id;
    const pairKey = `${wSid}->${bSid}`;
    if (!edgeKeys.has(pairKey)) {
      edgeKeys.add(pairKey);
      dedupedEdges.push(edge);
    }
    allNodes.add(wSid);
    allNodes.add(bSid);

    const bSet = blockersByWaiter.get(wSid) ?? new Set<number>();
    bSet.add(bSid);
    blockersByWaiter.set(wSid, bSet);

    const wSet = waitersByBlocker.get(bSid) ?? new Set<number>();
    wSet.add(wSid);
    waitersByBlocker.set(bSid, wSet);

    const existing = blockerInfo.get(bSid);
    if (!existing) {
      blockerInfo.set(bSid, {
        session_id: bSid,
        serial_num: edge.blocking_serial_num,
        state: edge.blocking_state,
        wait_class: edge.blocking_wait_class,
        wait_event: edge.blocking_event,
        duration_seconds: edge.blocking_duration_seconds,
        trx_started: edge.blocking_trx_started,
        trx_age_seconds: edge.blocking_trx_age_seconds,
        sql_id: edge.blocking_sql_id,
        module: edge.blocking_module,
      });
    } else {
      existing.serial_num = existing.serial_num ?? edge.blocking_serial_num;
      existing.state = mergeNullableString(existing.state, edge.blocking_state);
      existing.wait_class = mergeNullableString(existing.wait_class, edge.blocking_wait_class);
      existing.wait_event = mergeNullableString(existing.wait_event, edge.blocking_event);
      existing.duration_seconds = mergeMaxNumber(existing.duration_seconds, edge.blocking_duration_seconds);
      existing.trx_started = mergeEarliestIso(existing.trx_started, edge.blocking_trx_started);
      existing.trx_age_seconds = mergeMaxNumber(existing.trx_age_seconds, edge.blocking_trx_age_seconds);
      existing.sql_id = mergeNullableString(existing.sql_id, edge.blocking_sql_id);
      existing.module = mergeNullableString(existing.module, edge.blocking_module);
    }

    if (edge.lock_type) {
      const types = lockTypesByBlocker.get(bSid) ?? new Set<string>();
      types.add(edge.lock_type);
      lockTypesByBlocker.set(bSid, types);
    }
    if (edge.lock_mode) {
      const modes = lockModesByBlocker.get(bSid) ?? new Set<string>();
      modes.add(edge.lock_mode);
      lockModesByBlocker.set(bSid, modes);
    }
  }

  // Deterministic iterative 3-color DFS over ascending numeric SIDs
  const color = new Map<number, 0 | 1 | 2>();
  let hasCycle = false;
  const sortedNodes = [...allNodes].sort((a, b) => a - b);
  for (const start of sortedNodes) {
    if ((color.get(start) ?? 0) !== 0) continue;
    const stack: Array<{ node: number; nexts: number[]; index: number }> = [
      { node: start, nexts: [...(blockersByWaiter.get(start) ?? [])].sort((a, b) => a - b), index: 0 },
    ];
    color.set(start, 1);
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      if (frame.index >= frame.nexts.length) {
        color.set(frame.node, 2);
        stack.pop();
        continue;
      }
      const next = frame.nexts[frame.index++]!;
      const nextColor = color.get(next) ?? 0;
      if (nextColor === 1) {
        hasCycle = true;
      } else if (nextColor === 0) {
        color.set(next, 1);
        stack.push({ node: next, nexts: [...(blockersByWaiter.get(next) ?? [])].sort((a, b) => a - b), index: 0 });
      }
    }
  }

  const rootBlockerSids = [...blockerInfo.keys()]
    .filter(sid => !(blockersByWaiter.get(sid)?.size))
    .sort((a, b) => a - b);

  const root_blockers: OracleRootBlocker[] = rootBlockerSids
    .map(sid => {
      const info = blockerInfo.get(sid)!;
      const visitedWaiters = new Set<number>();
      const queue: number[] = [...(waitersByBlocker.get(sid) ?? [])];
      while (queue.length > 0) {
        const wSid = queue.shift()!;
        if (visitedWaiters.has(wSid) || wSid === sid) continue;
        visitedWaiters.add(wSid);
        for (const upstream of waitersByBlocker.get(wSid) ?? []) {
          if (!visitedWaiters.has(upstream)) queue.push(upstream);
        }
      }
      return {
        session_id: sid,
        serial_num: info.serial_num,
        state: info.state,
        wait_class: info.wait_class,
        wait_event: info.wait_event,
        duration_seconds: info.duration_seconds,
        trx_started: info.trx_started,
        trx_age_seconds: info.trx_age_seconds,
        sql_id: info.sql_id,
        module: info.module,
        blocked_session_count: visitedWaiters.size,
        lock_types: [...(lockTypesByBlocker.get(sid) ?? [])].sort(),
        lock_modes: [...(lockModesByBlocker.get(sid) ?? [])].sort(),
      };
    })
    .sort((a, b) => b.blocked_session_count - a.blocked_session_count || a.session_id - b.session_id);

  return {
    edges: dedupedEdges,
    root_blockers,
    has_cycle: hasCycle,
    truncated,
    graph_complete: !truncated,
    ...(truncated ? { uncertainty_note: WAIT_GRAPH_TRUNCATED_NOTE } : {}),
  };
}

export function createReadOracleActivityTool(deps: OracleActivityToolDependencies = {}): AnyAgentTool {
  const driver: OracleDriverLike = deps.driver ?? (oracledb as unknown as OracleDriverLike);
  const ensureClient = deps.ensureClientReady ?? (() => ensureOracleClientReady());
  const queryTimeoutMs = deps.queryTimeoutMs ?? QUERY_TIMEOUT_MS;
  const cleanupGraceMs = deps.cleanupGraceMs ?? 1_500;

  return {
    name: 'read_oracle_activity',
    description: '在 Oracle（兼容 11g）调查中读取此刻的只读现场诊断快照：活动用户会话、会话状态分布（含 INACTIVE 持锁会话）、活动事务（V$TRANSACTION）与基于 V$SESSION/V$LOCK 的锁等待链及根阻塞者。仅返回脱敏诊断字段与 SQL_ID，不含原始 SQL 文本。',
    group: 'db_ops',
    parameters: {
      type: 'object',
      properties: {
        instance_id: { type: 'integer', minimum: 1, description: 'Slide Oracle 实例 ID' },
      },
      required: ['instance_id'],
    },
    readOnly: true,
    async handler(args, context) {
      const credentialViolation = rejectPlaintextCredentialArgs(args, {
        allowCredentialRef: false,
        message: '禁止向 Oracle 现场调查工具传递凭据或敏感参数',
      });
      if (credentialViolation) return credentialViolation;
      if (Object.keys(args).some(key => !ALLOWED_ARGS.has(key))) return denied;

      const id = args.instance_id;
      const actor = context?.actor;
      if (
        !context?.sessionId
        || !context.investigationId
        || context.policyDecision?.allow !== true
        || !actor
        || actor.principalKind === 'service'
        || typeof id !== 'number'
        || !Number.isSafeInteger(id)
        || id <= 0
      ) return denied;

      const hbDbEnabled = hertzBeatRuntime.isCachedDbEnabled()
        || await hertzBeatRuntime.resolve().then(r => r?.mode === 'db', () => false);
      if (!hbDbEnabled && !databaseService.isOnDemandMode()) return denied;
      if (!actor.resourceBoundary?.instanceIds.includes(id)) return denied;

      const permitted = (current: typeof actor) => current.principalKind !== 'service'
        && hasPermission(new Set(current.permissions), 'instance:query')
        && hasInstanceAccess(current, id, 'read-only')
        && (!current.resourceBoundary || current.resourceBoundary.instanceIds.includes(id));
      if (!permitted(actor)) return denied;

      try {
        return await instanceAccessLifecycle.track(id, async () => {
          context.signal?.throwIfAborted();
          const live = await actorContextService.revalidateActor(actor, actor.requestId);
          if (!permitted(live)) return denied;

          const instance = await instanceDatabaseService.getPublicConnectionMetadata(id);
          if (!instance || instance.db_type !== 'oracle') return denied;

          const password = await instanceDatabaseService.getInstancePassword(id);
          if (!password) {
            return {
              success: false,
              errorCode: 'INVESTIGATION_CREDENTIAL_UNAVAILABLE',
              error: '尚未配置独立调查凭据',
            };
          }

          const target = await authorizeDatabaseTarget(
            {
              host: instance.host,
              port: instance.port,
              dbType: instance.db_type,
            },
            MANAGED_ACTIVITY_TARGET_POLICY_OPTIONS,
          );
          await instanceAccessLifecycle.assertAvailable(id);

          const current = await instanceDatabaseService.getPublicConnectionMetadata(id);
          if (
            !current
            || current.db_type !== 'oracle'
            || current.host !== instance.host
            || current.port !== instance.port
            || current.database_name !== instance.database_name
            || current.username !== instance.username
            || !permitted(await actorContextService.revalidateActor(actor, actor.requestId))
          ) return denied;

          let connectString: string;
          try {
            connectString = buildOracleInvestigationConnectString(target.address, target.port, instance.database_name);
          } catch (err) {
            const code = sanitizeOracleErrorReason(err);
            return {
              success: false,
              errorCode: code === 'ORACLE_SERVICE_NAME_INVALID' ? 'ORACLE_SERVICE_NAME_INVALID' : 'ORACLE_TARGET_INVALID',
              error: 'Oracle 服务名或目标地址不符合安全校验规则',
            };
          }

          ensureClient();

          let connection: OracleConnectionLike | null = null;
          let releaseTemp: (() => Promise<void>) | null = null;
          context.signal?.throwIfAborted();
          const openConnection = async (): Promise<OracleConnectionLike> => {
            if (!deps.driver && shouldUseOracleJdbcBridge()) {
              return openOracleJdbcConnection({
                user: instance.username,
                password,
                connectString,
                connectTimeoutMs: 3_000,
              }) as unknown as OracleConnectionLike;
            }
            try {
              return await driver.getConnection({
                user: instance.username,
                password,
                connectString,
                connectTimeout: 3,
              });
            } catch (err) {
              if (!deps.driver && isOracle11gThinUnsupportedError(err) && canFallbackToOracleJdbcBridge()) {
                return openOracleJdbcConnection({
                  user: instance.username,
                  password,
                  connectString,
                  connectTimeoutMs: 3_000,
                }) as unknown as OracleConnectionLike;
              }
              throw err;
            }
          };
          connection = await withTimeout(
            openConnection(),
            CONNECT_TIMEOUT_MS,
            'ORACLE_CONNECT_TIMEOUT',
            (lateConn) => {
              const cleanup = instanceAccessLifecycle.ownTemporary(id, () => lateConn.close().catch(() => undefined));
              void instanceAccessLifecycle.track(id, cleanup).catch(() => undefined);
            },
          );

          let activeExecuteSettled = true;
          let activeExecuteFinished: Promise<void> = Promise.resolve();
          let connectionTimedOut = false;
          let connectionClosed = false;

          const breakOracleExecution = () => {
            const breakFn = connection?.breakExecution ?? connection?.break;
            if (!breakFn || !connection) return Promise.resolve();
            return Promise.resolve().then(() => breakFn.call(connection)).catch(() => undefined);
          };

          // Ordered Oracle teardown (break -> wait in-flight execute -> close) prevents
          // node-oracledb's per-connection serialized close() lock from deadlocking when
          // a query exceeds QUERY_TIMEOUT_MS or instance deletion drains temporary handles.
          releaseTemp = instanceAccessLifecycle.ownTemporary(id, async () => {
            if (!activeExecuteSettled) {
              await breakOracleExecution();
              await activeExecuteFinished;
            }
            if (connection && !connectionClosed) {
              connectionClosed = true;
              await connection.close().catch(() => undefined);
            }
          });
          if (connection instanceof OracleJdbcBridgeConnection || supportsOracleCallTimeout(driver)) {
            connection.callTimeout = queryTimeoutMs;
          }

          const cancel = () => {
            connectionTimedOut = true;
            void breakOracleExecution().finally(() => {
              void releaseTemp?.().catch(() => undefined);
            });
          };
          context.signal?.addEventListener('abort', cancel, { once: true });

          const executeBound = async (
            sql: string,
            options?: Record<string, unknown>,
            timeoutMessage = 'ORACLE_QUERY_TIMEOUT',
          ) => {
            context.signal?.throwIfAborted();
            if (connectionTimedOut) {
              throw Object.assign(new Error(timeoutMessage), { code: 'QUERY_TIMEOUT' });
            }
            const queryPromise = options ? connection!.execute(sql, [], options) : connection!.execute(sql);
            activeExecuteSettled = false;
            activeExecuteFinished = queryPromise.then(
              () => { activeExecuteSettled = true; },
              () => { activeExecuteSettled = true; },
            );
            try {
              return await withTimeout(queryPromise, queryTimeoutMs, timeoutMessage);
            } catch (err) {
              if (!activeExecuteSettled || (err instanceof Error && err.message === timeoutMessage)) {
                connectionTimedOut = true;
                void breakOracleExecution();
              }
              throw err;
            }
          };

          const executeQuery = (sql: string, maxRows: number) =>
            executeBound(sql, { outFormat: driver.OUT_FORMAT_OBJECT, maxRows }, 'ORACLE_QUERY_TIMEOUT');

          try {
            context.signal?.throwIfAborted();
            await executeBound('SET TRANSACTION READ ONLY', undefined, 'ORACLE_READONLY_TX_TIMEOUT');

            // 1. Active user sessions (Oracle 11g ROWNUM syntax, zero SQL_TEXT)
            const activeResult = await executeQuery(
              `SELECT * FROM (
                SELECT s.SID AS "session_id",
                       s.SERIAL# AS "serial_num",
                       s.SCHEMANAME AS "schema_name",
                       LOWER(COALESCE(s.STATUS, 'unknown')) AS "state",
                       CASE WHEN s.WAIT_CLASS = 'Idle' THEN NULL ELSE s.WAIT_CLASS END AS "wait_class",
                       s.EVENT AS "wait_event",
                       s.STATE AS "wait_state",
                       s.SECONDS_IN_WAIT AS "seconds_in_wait",
                       s.LAST_CALL_ET AS "duration_seconds",
                       s.SQL_ID AS "sql_id",
                       s.BLOCKING_SESSION AS "blocking_session_id",
                       s.BLOCKING_SESSION_STATUS AS "blocking_session_status",
                       s.PROGRAM AS "program",
                       s.MODULE AS "module",
                       s.ACTION AS "action"
                  FROM V$SESSION s
                 WHERE s.TYPE = 'USER'
                   AND s.STATUS = 'ACTIVE'
                   AND s.SID <> TO_NUMBER(SYS_CONTEXT('USERENV', 'SID'))
                 ORDER BY s.LAST_CALL_ET DESC NULLS LAST, s.SID ASC
              ) WHERE ROWNUM <= ${ACTIVE_ROW_LIMIT + 1}`,
              ACTIVE_ROW_LIMIT + 1,
            );
            const rawActive = normalizeRows(activeResult);
            const activeTruncated = rawActive.length > ACTIVE_ROW_LIMIT;
            const rows: OracleActiveSessionRow[] = (activeTruncated ? rawActive.slice(0, ACTIVE_ROW_LIMIT) : rawActive)
              .filter(r => toPositiveSid(r.session_id) !== null)
              .map(r => ({
                session_id: Number(r.session_id),
                serial_num: toFiniteNumber(r.serial_num),
                schema_name: sanitizeOracleMetadata(r.schema_name, 64),
                state: typeof r.state === 'string' && r.state ? r.state.toLowerCase() : null,
                wait_class: sanitizeOracleMetadata(r.wait_class, 64),
                wait_event: sanitizeOracleMetadata(r.wait_event, 64),
                wait_state: sanitizeOracleMetadata(r.wait_state, 32),
                seconds_in_wait: toFiniteNumber(r.seconds_in_wait),
                duration_seconds: toFiniteNumber(r.duration_seconds),
                sql_id: normalizeSqlId(r.sql_id),
                blocking_session_id: toPositiveSid(r.blocking_session_id),
                blocking_session_status: sanitizeOracleMetadata(r.blocking_session_status, 32),
                program: sanitizeOracleMetadata(r.program, 64),
                module: sanitizeOracleMetadata(r.module, 64),
                action: sanitizeOracleMetadata(r.action, 64),
              }));

            const degradedSections: Array<{ section: string; reason: string }> = [];

            // 2. Session state distribution (captures INACTIVE lock holders)
            let sessionStates: OracleSessionStateBucket[] = [];
            let sessionStatesTruncated = false;
            try {
              const stateResult = await executeQuery(
                `SELECT * FROM (
                  SELECT LOWER(COALESCE(s.STATUS, 'unknown')) AS "state",
                         CASE WHEN s.WAIT_CLASS = 'Idle' THEN NULL ELSE s.WAIT_CLASS END AS "wait_class",
                         COUNT(*) AS "session_count",
                         MAX(s.LAST_CALL_ET) AS "max_duration_seconds"
                    FROM V$SESSION s
                   WHERE s.TYPE = 'USER'
                     AND s.SID <> TO_NUMBER(SYS_CONTEXT('USERENV', 'SID'))
                   GROUP BY LOWER(COALESCE(s.STATUS, 'unknown')),
                            CASE WHEN s.WAIT_CLASS = 'Idle' THEN NULL ELSE s.WAIT_CLASS END
                   ORDER BY COUNT(*) DESC, MAX(s.LAST_CALL_ET) DESC NULLS LAST, "state" ASC
                ) WHERE ROWNUM <= ${STATE_BUCKET_LIMIT + 1}`,
                STATE_BUCKET_LIMIT + 1,
              );
              const rawStates = normalizeRows(stateResult);
              sessionStatesTruncated = rawStates.length > STATE_BUCKET_LIMIT;
              sessionStates = (sessionStatesTruncated ? rawStates.slice(0, STATE_BUCKET_LIMIT) : rawStates).map(r => ({
                state: typeof r.state === 'string' && r.state ? r.state.toLowerCase() : 'unknown',
                wait_class: sanitizeOracleMetadata(r.wait_class, 64),
                session_count: toFiniteNumber(r.session_count) ?? 0,
                max_duration_seconds: toFiniteNumber(r.max_duration_seconds),
              }));
            } catch (err) {
              context.signal?.throwIfAborted();
              degradedSections.push({ section: 'session_states', reason: sanitizeOracleErrorReason(err) });
            }

            // 3. Active transactions via V$TRANSACTION (zero SQL_TEXT)
            let activeTransactions: OracleActiveTransactionRow[] = [];
            let trxTruncated = false;
            try {
              const trxResult = await executeQuery(
                `SELECT * FROM (
                  SELECT t.XIDUSN || '.' || t.XIDSLOT || '.' || t.XIDSQN AS "trx_id",
                         s.SID AS "session_id",
                         s.SERIAL# AS "serial_num",
                         t.STATUS AS "trx_state",
                         t.START_DATE AS "trx_started",
                         ROUND((SYSDATE - t.START_DATE) * 86400) AS "trx_age_seconds",
                         t.USED_UBLK AS "used_undo_blocks",
                         t.USED_UREC AS "used_undo_records",
                         LOWER(COALESCE(s.STATUS, 'unknown')) AS "session_status",
                         CASE WHEN s.WAIT_CLASS = 'Idle' THEN NULL ELSE s.WAIT_CLASS END AS "wait_class",
                         s.EVENT AS "wait_event",
                         s.SQL_ID AS "sql_id",
                         s.MODULE AS "module"
                    FROM V$TRANSACTION t
                    LEFT JOIN V$SESSION s ON s.TADDR = t.ADDR
                   WHERE s.SID IS NULL OR s.SID <> TO_NUMBER(SYS_CONTEXT('USERENV', 'SID'))
                   ORDER BY t.START_DATE ASC NULLS LAST, t.XIDUSN, t.XIDSLOT, t.XIDSQN
                ) WHERE ROWNUM <= ${TRX_LIMIT + 1}`,
                TRX_LIMIT + 1,
              );
              const rawTrx = normalizeRows(trxResult);
              trxTruncated = rawTrx.length > TRX_LIMIT;
              activeTransactions = (trxTruncated ? rawTrx.slice(0, TRX_LIMIT) : rawTrx).map(r => ({
                trx_id: sanitizeOracleMetadata(String(r.trx_id ?? ''), 48) ?? 'unknown',
                session_id: toPositiveSid(r.session_id),
                serial_num: toFiniteNumber(r.serial_num),
                trx_state: sanitizeOracleMetadata(r.trx_state, 32),
                trx_started: toIsoOrNull(r.trx_started),
                trx_age_seconds: toFiniteNumber(r.trx_age_seconds),
                used_undo_blocks: toFiniteNumber(r.used_undo_blocks),
                used_undo_records: toFiniteNumber(r.used_undo_records),
                session_status: typeof r.session_status === 'string' && r.session_status ? r.session_status.toLowerCase() : null,
                wait_class: sanitizeOracleMetadata(r.wait_class, 64),
                wait_event: sanitizeOracleMetadata(r.wait_event, 64),
                sql_id: normalizeSqlId(r.sql_id),
                module: sanitizeOracleMetadata(r.module, 64),
              }));
            } catch (err) {
              context.signal?.throwIfAborted();
              degradedSections.push({ section: 'active_transactions', reason: sanitizeOracleErrorReason(err) });
            }

            // 4. Lock wait chains via V$SESSION.BLOCKING_SESSION + V$LOCK + V$TRANSACTION
            let lockChains: OracleLockChainSummary | null = null;
            try {
              const waitResult = await executeQuery(
                `SELECT * FROM (
                  SELECT w.SID AS "waiting_session_id",
                         w.SERIAL# AS "waiting_serial_num",
                         LOWER(COALESCE(w.STATUS, 'unknown')) AS "waiting_state",
                         CASE WHEN w.WAIT_CLASS = 'Idle' THEN NULL ELSE w.WAIT_CLASS END AS "waiting_wait_class",
                         w.EVENT AS "waiting_event",
                         w.SECONDS_IN_WAIT AS "waiting_seconds",
                         w.SQL_ID AS "waiting_sql_id",
                         w.MODULE AS "waiting_module",
                         b.SID AS "blocking_session_id",
                         b.SERIAL# AS "blocking_serial_num",
                         LOWER(COALESCE(b.STATUS, 'unknown')) AS "blocking_state",
                         CASE WHEN b.WAIT_CLASS = 'Idle' THEN NULL ELSE b.WAIT_CLASS END AS "blocking_wait_class",
                         b.EVENT AS "blocking_event",
                         b.LAST_CALL_ET AS "blocking_duration_seconds",
                         bt.START_DATE AS "blocking_trx_started",
                         CASE WHEN bt.START_DATE IS NOT NULL THEN ROUND((SYSDATE - bt.START_DATE) * 86400) END AS "blocking_trx_age_seconds",
                         b.SQL_ID AS "blocking_sql_id",
                         b.MODULE AS "blocking_module",
                         wl.LOCK_TYPE AS "lock_type",
                         wl.REQUEST_MODE AS "request_mode"
                    FROM V$SESSION w
                    JOIN V$SESSION b ON b.SID = w.BLOCKING_SESSION
                    LEFT JOIN V$TRANSACTION bt ON bt.ADDR = b.TADDR
                    LEFT JOIN (
                      SELECT SID, MIN(TYPE) AS LOCK_TYPE, MAX(REQUEST) AS REQUEST_MODE
                        FROM V$LOCK
                       WHERE REQUEST > 0
                       GROUP BY SID
                    ) wl ON wl.SID = w.SID
                   WHERE w.TYPE = 'USER'
                     AND w.BLOCKING_SESSION IS NOT NULL
                     AND w.BLOCKING_SESSION_STATUS = 'VALID'
                     AND (w.BLOCKING_INSTANCE IS NULL OR w.BLOCKING_INSTANCE = TO_NUMBER(SYS_CONTEXT('USERENV', 'INSTANCE')))
                     AND w.SID <> TO_NUMBER(SYS_CONTEXT('USERENV', 'SID'))
                   ORDER BY w.SECONDS_IN_WAIT DESC NULLS LAST, w.SID ASC, b.SID ASC
                ) WHERE ROWNUM <= ${LOCK_EDGE_LIMIT + 1}`,
                LOCK_EDGE_LIMIT + 1,
              );
              const rawWaits = normalizeRows(waitResult);
              const lockTruncated = rawWaits.length > LOCK_EDGE_LIMIT;
              const edges: OracleLockWaitEdge[] = (lockTruncated ? rawWaits.slice(0, LOCK_EDGE_LIMIT) : rawWaits)
                .filter(r => toPositiveSid(r.waiting_session_id) !== null && toPositiveSid(r.blocking_session_id) !== null)
                .map(r => ({
                  waiting_session_id: Number(r.waiting_session_id),
                  waiting_serial_num: toFiniteNumber(r.waiting_serial_num),
                  waiting_state: typeof r.waiting_state === 'string' && r.waiting_state ? r.waiting_state.toLowerCase() : null,
                  waiting_wait_class: sanitizeOracleMetadata(r.waiting_wait_class, 64),
                  waiting_event: sanitizeOracleMetadata(r.waiting_event, 64),
                  waiting_seconds: toFiniteNumber(r.waiting_seconds),
                  waiting_sql_id: normalizeSqlId(r.waiting_sql_id),
                  waiting_module: sanitizeOracleMetadata(r.waiting_module, 64),
                  blocking_session_id: Number(r.blocking_session_id),
                  blocking_serial_num: toFiniteNumber(r.blocking_serial_num),
                  blocking_state: typeof r.blocking_state === 'string' && r.blocking_state ? r.blocking_state.toLowerCase() : null,
                  blocking_wait_class: sanitizeOracleMetadata(r.blocking_wait_class, 64),
                  blocking_event: sanitizeOracleMetadata(r.blocking_event, 64),
                  blocking_duration_seconds: toFiniteNumber(r.blocking_duration_seconds),
                  blocking_trx_started: toIsoOrNull(r.blocking_trx_started),
                  blocking_trx_age_seconds: toFiniteNumber(r.blocking_trx_age_seconds),
                  blocking_sql_id: normalizeSqlId(r.blocking_sql_id),
                  blocking_module: sanitizeOracleMetadata(r.blocking_module, 64),
                  lock_type: sanitizeOracleMetadata(r.lock_type, 32),
                  lock_mode: mapOracleLockMode(r.request_mode),
                }));
              lockChains = summarizeOracleLockWaitChains(edges, lockTruncated);
            } catch (err) {
              context.signal?.throwIfAborted();
              degradedSections.push({ section: 'lock_wait_chains', reason: sanitizeOracleErrorReason(err) });
            }

            const observedAt = new Date().toISOString();
            context.signal?.throwIfAborted();
            await instanceAccessLifecycle.assertAvailable(id);
            if (!permitted(await actorContextService.revalidateActor(actor, actor.requestId))) return denied;

            return {
              success: true,
              data: {
                instanceId: id,
                engine: 'oracle',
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
            if (connectionTimedOut || !activeExecuteSettled) {
              // Detach tracked cleanup if OCI execute() is still unwinding so the caller
              // stays strictly bounded instead of deadlocking behind node-oracledb's close lock.
              const cleanup = instanceAccessLifecycle.track(id, () => releaseTemp!()).catch(() => undefined);
              await cleanupDeadline(cleanup, cleanupGraceMs).catch(() => undefined);
            } else {
              await releaseTemp().catch(() => undefined);
            }
          }
        });
      } catch (err) {
        return handleActivityToolFailure(err, {
          toolName: 'read_oracle_activity',
          dbType: 'oracle',
          instanceId: id,
          investigationId: context.investigationId,
          signal: context.signal,
        });
      }
    },
  };
}

export const readOracleActivityTool: AnyAgentTool = createReadOracleActivityTool();
