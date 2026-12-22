import { isIP } from 'node:net';
import dmdb from 'dmdb';
import { actorContextService } from '../auth/actor-context.js';
import { hasInstanceAccess } from '../auth/require-instance-access.js';
import { hasPermission } from '../auth/require-permission.js';
import { databaseService } from '../database-service.js';
import { instanceDatabaseService } from '../instance-database-service.js';
import { hertzBeatRuntime } from '../monitoring/hertzbeat/runtime.js';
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
  errorCode: 'DAMENG_INVESTIGATION_FORBIDDEN',
  error: '当前调查无权直连此达梦实例',
};

const ALLOWED_ARGS = new Set(['instance_id']);
const ACTIVE_ROW_LIMIT = 25;
const STATE_BUCKET_LIMIT = 30;
const TRX_LIMIT = 25;
const LOCK_EDGE_LIMIT = 64;
const CONNECT_TIMEOUT_MS = 3_500;
const QUERY_TIMEOUT_MS = 3_000;
const CLEANUP_GRACE_MS = 1_500;
const WAIT_GRAPH_TRUNCATED_NOTE = 'WAIT_GRAPH_TRUNCATED_COUNTS_AND_CYCLES_MAY_BE_INCOMPLETE';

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

function toFiniteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(num) ? num : null;
}

function toIdString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const str = String(value).trim();
  return /^[0-9A-Za-z._-]{1,48}$/.test(str) && str !== '0' ? str : null;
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
 * dmdb@1.0.x parses connectString via lastIndexOf(':') and passes the host directly
 * to net.createConnection without stripping IPv6 brackets, so IPv6 hosts MUST NOT be wrapped in [...].
 */
export function buildDamengInvestigationConnectString(host: string, port: number): string {
  const cleanHost = typeof host === 'string' ? host.trim() : '';
  const ipVersion = isIP(cleanHost);
  const validHost = Boolean(cleanHost) && (ipVersion !== 0 || VALID_HOSTNAME_RE.test(cleanHost));
  if (!validHost) {
    throw Object.assign(new Error('DAMENG_TARGET_INVALID'), { code: 'DAMENG_TARGET_INVALID' });
  }
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw Object.assign(new Error('DAMENG_TARGET_INVALID'), { code: 'DAMENG_TARGET_INVALID' });
  }
  return `${cleanHost}:${port}`;
}

function sanitizeDamengErrorReason(err: unknown): string {
  if (err && typeof err === 'object') {
    const rec = err as { errCode?: unknown; errorNum?: unknown; code?: unknown };
    if (typeof rec.errCode === 'number' && Number.isInteger(rec.errCode)) {
      return `DM_${Math.abs(rec.errCode)}`;
    }
    if (typeof rec.errorNum === 'number' && Number.isInteger(rec.errorNum)) {
      return `DM_${Math.abs(rec.errorNum)}`;
    }
    if (typeof rec.code === 'string' && /^[A-Z][A-Z0-9_]{2,48}$/.test(rec.code.trim())) {
      return rec.code.trim();
    }
  }
  const msg = err instanceof Error ? err.message : String(err ?? '');
  if (/timed out|timeout/i.test(msg)) return 'QUERY_TIMEOUT';
  if (/权限|privilege|permission|denied/i.test(msg)) return 'PRIVILEGE_DENIED';
  if (/无效的表或视图|invalid table or view/i.test(msg)) return 'VIEW_UNAVAILABLE';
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

interface DamengBlockerMetadata {
  trx_id: string;
  session_id: string | null;
  state: string | null;
  schema_name: string | null;
  app_name: string | null;
  trx_status: string | null;
  session_age_seconds: number | null;
}

/**
 * Pure, order-independent Dameng DM8 lock-wait chain analyzer over V$TRXWAIT (ID -> WAIT_FOR_ID):
 * - Canonicalizes and deduplicates waiting_trx_id -> blocking_trx_id edges
 * - Detects cycles deterministically via iterative 3-color DFS over sorted transaction IDs
 * - Computes exact distinct blocked sessions per root blocker via reverse BFS
 * - Surfaces explicit uncertainty when wait-edge collection was truncated
 */
export function summarizeDamengLockWaitChains(
  edges: readonly DamengLockWaitEdge[],
  truncated = false,
): DamengLockChainSummary {
  const validEdges = edges
    .filter(edge => toIdString(edge.waiting_trx_id) !== null && toIdString(edge.blocking_trx_id) !== null)
    .map(edge => ({
      waiting_trx_id: toIdString(edge.waiting_trx_id)!,
      waiting_session_id: toIdString(edge.waiting_session_id),
      waiting_state: typeof edge.waiting_state === 'string' && edge.waiting_state ? edge.waiting_state.toLowerCase() : null,
      waiting_schema: sanitizeDamengMetadata(edge.waiting_schema, 64),
      waiting_app_name: sanitizeDamengMetadata(edge.waiting_app_name, 64),
      wait_time_ms: toFiniteNumber(edge.wait_time_ms),
      blocking_trx_id: toIdString(edge.blocking_trx_id)!,
      blocking_session_id: toIdString(edge.blocking_session_id),
      blocking_state: typeof edge.blocking_state === 'string' && edge.blocking_state ? edge.blocking_state.toLowerCase() : null,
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

  const dedupedEdges: DamengLockWaitEdge[] = [];
  const edgeKeys = new Set<string>();
  const blockersByWaiter = new Map<string, Set<string>>();
  const waitersByBlocker = new Map<string, Set<string>>();
  const waiterSessionByTrx = new Map<string, string>();
  const blockerInfo = new Map<string, DamengBlockerMetadata>();
  const lockTypesByBlocker = new Map<string, Set<string>>();
  const lockModesByBlocker = new Map<string, Set<string>>();
  const allNodes = new Set<string>();

  for (const edge of validEdges) {
    const wTrx = edge.waiting_trx_id;
    const bTrx = edge.blocking_trx_id;
    const pairKey = `${wTrx}->${bTrx}`;
    if (!edgeKeys.has(pairKey)) {
      edgeKeys.add(pairKey);
      dedupedEdges.push(edge);
    }
    allNodes.add(wTrx);
    allNodes.add(bTrx);

    const bSet = blockersByWaiter.get(wTrx) ?? new Set<string>();
    bSet.add(bTrx);
    blockersByWaiter.set(wTrx, bSet);

    const wSet = waitersByBlocker.get(bTrx) ?? new Set<string>();
    wSet.add(wTrx);
    waitersByBlocker.set(bTrx, wSet);

    if (edge.waiting_session_id && !waiterSessionByTrx.has(wTrx)) {
      waiterSessionByTrx.set(wTrx, edge.waiting_session_id);
    }

    const existing = blockerInfo.get(bTrx);
    if (!existing) {
      blockerInfo.set(bTrx, {
        trx_id: bTrx,
        session_id: edge.blocking_session_id,
        state: edge.blocking_state,
        schema_name: edge.blocking_schema,
        app_name: edge.blocking_app_name,
        trx_status: edge.blocking_trx_status,
        session_age_seconds: edge.blocking_session_age_seconds,
      });
    } else {
      existing.session_id = mergeNullableString(existing.session_id, edge.blocking_session_id);
      existing.state = mergeNullableString(existing.state, edge.blocking_state);
      existing.schema_name = mergeNullableString(existing.schema_name, edge.blocking_schema);
      existing.app_name = mergeNullableString(existing.app_name, edge.blocking_app_name);
      existing.trx_status = mergeNullableString(existing.trx_status, edge.blocking_trx_status);
      existing.session_age_seconds = mergeMaxNumber(existing.session_age_seconds, edge.blocking_session_age_seconds);
    }

    if (edge.lock_type) {
      const types = lockTypesByBlocker.get(bTrx) ?? new Set<string>();
      types.add(edge.lock_type);
      lockTypesByBlocker.set(bTrx, types);
    }
    if (edge.lock_mode) {
      const modes = lockModesByBlocker.get(bTrx) ?? new Set<string>();
      modes.add(edge.lock_mode);
      lockModesByBlocker.set(bTrx, modes);
    }
  }

  // Deterministic iterative 3-color DFS over sorted transaction IDs
  const color = new Map<string, 0 | 1 | 2>();
  let hasCycle = false;
  const sortedNodes = [...allNodes].sort();
  for (const start of sortedNodes) {
    if ((color.get(start) ?? 0) !== 0) continue;
    const stack: Array<{ node: string; nexts: string[]; index: number }> = [
      { node: start, nexts: [...(blockersByWaiter.get(start) ?? [])].sort(), index: 0 },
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
        stack.push({ node: next, nexts: [...(blockersByWaiter.get(next) ?? [])].sort(), index: 0 });
      }
    }
  }

  const rootBlockerTrxs = [...blockerInfo.keys()]
    .filter(trxId => !(blockersByWaiter.get(trxId)?.size))
    .sort();

  const root_blockers: DamengRootBlocker[] = rootBlockerTrxs
    .map(trxId => {
      const info = blockerInfo.get(trxId)!;
      const visitedWaiters = new Set<string>();
      const blockedSessions = new Set<string>();
      const queue: string[] = [...(waitersByBlocker.get(trxId) ?? [])];
      while (queue.length > 0) {
        const wTrx = queue.shift()!;
        if (visitedWaiters.has(wTrx) || wTrx === trxId) continue;
        visitedWaiters.add(wTrx);
        const sid = waiterSessionByTrx.get(wTrx);
        blockedSessions.add(sid ? `sess:${sid}` : `trx:${wTrx}`);
        for (const upstream of waitersByBlocker.get(wTrx) ?? []) {
          if (!visitedWaiters.has(upstream)) queue.push(upstream);
        }
      }
      return {
        trx_id: trxId,
        session_id: info.session_id,
        state: info.state,
        schema_name: info.schema_name,
        app_name: info.app_name,
        trx_status: info.trx_status,
        session_age_seconds: info.session_age_seconds,
        blocked_session_count: blockedSessions.size,
        lock_types: [...(lockTypesByBlocker.get(trxId) ?? [])].sort(),
        lock_modes: [...(lockModesByBlocker.get(trxId) ?? [])].sort(),
      };
    })
    .sort((a, b) => b.blocked_session_count - a.blocked_session_count || a.trx_id.localeCompare(b.trx_id));

  return {
    edges: dedupedEdges,
    root_blockers,
    has_cycle: hasCycle,
    truncated,
    graph_complete: !truncated,
    ...(truncated ? { uncertainty_note: WAIT_GRAPH_TRUNCATED_NOTE } : {}),
  };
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
      properties: {
        instance_id: { type: 'integer', minimum: 1, description: 'Slide 达梦 DM8 实例 ID' },
      },
      required: ['instance_id'],
    },
    readOnly: true,
    async handler(args, context) {
      if (!args || typeof args !== 'object' || Array.isArray(args)) return denied;
      const credentialViolation = rejectPlaintextCredentialArgs(args, {
        allowCredentialRef: false,
        message: '禁止向达梦现场调查工具传递凭据或敏感参数',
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
          if (!instance || instance.db_type !== 'dameng') return denied;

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
            || current.db_type !== 'dameng'
            || current.host !== instance.host
            || current.port !== instance.port
            || current.database_name !== instance.database_name
            || current.username !== instance.username
            || !permitted(await actorContextService.revalidateActor(actor, actor.requestId))
          ) return denied;

          let connectString: string;
          try {
            connectString = buildDamengInvestigationConnectString(target.address, target.port);
          } catch {
            return {
              success: false,
              errorCode: 'DAMENG_TARGET_INVALID',
              error: '达梦目标地址不符合安全校验规则',
            };
          }

          context.signal?.throwIfAborted();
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
              // dmdb's do_close() queues an implicit rollback() behind any in-flight execute() in its
              // Access FIFO queue; if the query is still hung or aborted, destroy the socket first so
              // close() unwinds immediately instead of deadlocking teardown.
              if (!activeExecuteSettled || connectionTimedOut) {
                try {
                  connection.socket?.destroy?.();
                } catch {
                  // Ignore socket destroy errors; close() runs best-effort below.
                }
              }
              await connection.close().catch(() => undefined);
            }
          });

          const cancel = () => {
            connectionTimedOut = true;
            void releaseTemp().catch(() => undefined);
          };
          context.signal?.addEventListener('abort', cancel, { once: true });

          const executeBound = async (
            sql: string,
            options?: Record<string, unknown>,
            timeoutMessage = 'DAMENG_QUERY_TIMEOUT',
          ) => {
            context.signal?.throwIfAborted();
            if (connectionTimedOut) {
              throw Object.assign(new Error(timeoutMessage), { code: 'QUERY_TIMEOUT' });
            }
            const execOptions: Record<string, unknown> = { ...(options ?? {}), autoCommit: false };
            const queryPromise = connection.execute(sql, [], execOptions);
            activeExecuteSettled = false;
            activeExecuteFinished = queryPromise.then(
              () => { activeExecuteSettled = true; },
              () => { activeExecuteSettled = true; },
            );
            const signal = context.signal;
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
              if (signal && onAbort) {
                signal.removeEventListener('abort', onAbort);
              }
            }
          };

          const executeQuery = (sql: string, maxRows: number) =>
            executeBound(sql, { outFormat: driver.OUT_FORMAT_OBJECT, maxRows }, 'DAMENG_QUERY_TIMEOUT');

          try {
            context.signal?.throwIfAborted();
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
                LIMIT ${ACTIVE_ROW_LIMIT + 1}`,
              ACTIVE_ROW_LIMIT + 1,
            );
            const rawActive = normalizeRows(activeResult);
            const activeTruncated = rawActive.length > ACTIVE_ROW_LIMIT;
            const rows: DamengActiveSessionRow[] = (activeTruncated ? rawActive.slice(0, ACTIVE_ROW_LIMIT) : rawActive)
              .filter(r => toIdString(r.session_id) !== null)
              .map(r => ({
                session_id: toIdString(r.session_id)!,
                trx_id: toIdString(r.trx_id),
                schema_name: sanitizeDamengMetadata(r.schema_name, 64),
                state: typeof r.state === 'string' && r.state ? r.state.toLowerCase() : null,
                duration_seconds: toFiniteNumber(r.duration_seconds),
                app_name: sanitizeDamengMetadata(r.app_name, 64),
                client_host: sanitizeDamengMetadata(r.client_host, 64),
              }));

            const degradedSections: Array<{ section: string; reason: string }> = [];

            // 2. Session state distribution (captures IDLE lock holders)
            let sessionStates: DamengSessionStateBucket[] = [];
            let sessionStatesTruncated = false;
            try {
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
                  LIMIT ${STATE_BUCKET_LIMIT + 1}`,
                STATE_BUCKET_LIMIT + 1,
              );
              const rawStates = normalizeRows(stateResult);
              sessionStatesTruncated = rawStates.length > STATE_BUCKET_LIMIT;
              sessionStates = (sessionStatesTruncated ? rawStates.slice(0, STATE_BUCKET_LIMIT) : rawStates).map(r => ({
                state: typeof r.state === 'string' && r.state ? r.state.toLowerCase() : 'unknown',
                session_count: toFiniteNumber(r.session_count) ?? 0,
                max_duration_seconds: toFiniteNumber(r.max_duration_seconds),
              }));
            } catch (err) {
              context.signal?.throwIfAborted();
              degradedSections.push({ section: 'session_states', reason: sanitizeDamengErrorReason(err) });
            }

            // 3. Active transactions via V$TRX (zero SQL_TEXT)
            let activeTransactions: DamengActiveTransactionRow[] = [];
            let trxTruncated = false;
            try {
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
                  LIMIT ${TRX_LIMIT + 1}`,
                TRX_LIMIT + 1,
              );
              const rawTrx = normalizeRows(trxResult);
              trxTruncated = rawTrx.length > TRX_LIMIT;
              activeTransactions = (trxTruncated ? rawTrx.slice(0, TRX_LIMIT) : rawTrx).map(r => {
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
                  session_status: typeof r.session_status === 'string' && r.session_status ? r.session_status.toLowerCase() : null,
                  schema_name: sanitizeDamengMetadata(r.schema_name, 64),
                  app_name: sanitizeDamengMetadata(r.app_name, 64),
                  session_age_seconds: toFiniteNumber(r.session_age_seconds),
                };
              });
            } catch (err) {
              context.signal?.throwIfAborted();
              degradedSections.push({ section: 'active_transactions', reason: sanitizeDamengErrorReason(err) });
            }

            // 4. Lock wait chains via V$TRXWAIT + V$SESSIONS + V$TRX + optional V$LOCK metadata
            let lockChains: DamengLockChainSummary | null = null;
            try {
              let waitResult;
              try {
                waitResult = await executeQuery(
                  `SELECT CAST(w.ID AS VARCHAR(32)) AS "waiting_trx_id",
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
                               ELSE 0 END AS "blocking_session_age_seconds",
                          wl.LOCK_TYPE AS "lock_type",
                          wl.LOCK_MODE AS "lock_mode"
                     FROM V$TRXWAIT w
                     LEFT JOIN V$SESSIONS ws ON ws.TRX_ID = w.ID
                     LEFT JOIN V$SESSIONS bs ON bs.TRX_ID = w.WAIT_FOR_ID
                     LEFT JOIN V$TRX bt ON bt.ID = w.WAIT_FOR_ID
                     LEFT JOIN (
                       SELECT TRX_ID, MIN(LTYPE) AS LOCK_TYPE, MIN(LMODE) AS LOCK_MODE
                         FROM V$LOCK
                        WHERE BLOCKED = 1
                        GROUP BY TRX_ID
                     ) wl ON wl.TRX_ID = w.ID
                     LEFT JOIN (SELECT LAST_RECV_TIME AS now_ts FROM V$SESSIONS WHERE SESS_ID = SESSID()) cur ON 1 = 1
                    WHERE (ws.SESS_ID IS NULL OR ws.SESS_ID <> SESSID())
                    ORDER BY w.WAIT_TIME DESC NULLS LAST, w.ID ASC, w.WAIT_FOR_ID ASC
                    LIMIT ${LOCK_EDGE_LIMIT + 1}`,
                  LOCK_EDGE_LIMIT + 1,
                );
              } catch (lockJoinErr) {
                context.signal?.throwIfAborted();
                if (connectionTimedOut) throw lockJoinErr;
                // Fallback without V$LOCK if the monitoring account has V$TRXWAIT/V$SESSIONS/V$TRX only
                waitResult = await executeQuery(
                  `SELECT CAST(w.ID AS VARCHAR(32)) AS "waiting_trx_id",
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
                               ELSE 0 END AS "blocking_session_age_seconds"
                     FROM V$TRXWAIT w
                     LEFT JOIN V$SESSIONS ws ON ws.TRX_ID = w.ID
                     LEFT JOIN V$SESSIONS bs ON bs.TRX_ID = w.WAIT_FOR_ID
                     LEFT JOIN V$TRX bt ON bt.ID = w.WAIT_FOR_ID
                     LEFT JOIN (SELECT LAST_RECV_TIME AS now_ts FROM V$SESSIONS WHERE SESS_ID = SESSID()) cur ON 1 = 1
                    WHERE (ws.SESS_ID IS NULL OR ws.SESS_ID <> SESSID())
                    ORDER BY w.WAIT_TIME DESC NULLS LAST, w.ID ASC, w.WAIT_FOR_ID ASC
                    LIMIT ${LOCK_EDGE_LIMIT + 1}`,
                  LOCK_EDGE_LIMIT + 1,
                );
                degradedSections.push({ section: 'lock_metadata', reason: sanitizeDamengErrorReason(lockJoinErr) });
              }
              const rawWaits = normalizeRows(waitResult);
              const lockTruncated = rawWaits.length > LOCK_EDGE_LIMIT;
              const edges: DamengLockWaitEdge[] = (lockTruncated ? rawWaits.slice(0, LOCK_EDGE_LIMIT) : rawWaits)
                .filter(r => toIdString(r.waiting_trx_id) !== null && toIdString(r.blocking_trx_id) !== null)
                .map(r => ({
                  waiting_trx_id: toIdString(r.waiting_trx_id)!,
                  waiting_session_id: toIdString(r.waiting_session_id),
                  waiting_state: typeof r.waiting_state === 'string' && r.waiting_state ? r.waiting_state.toLowerCase() : null,
                  waiting_schema: sanitizeDamengMetadata(r.waiting_schema, 64),
                  waiting_app_name: sanitizeDamengMetadata(r.waiting_app_name, 64),
                  wait_time_ms: toFiniteNumber(r.wait_time_ms),
                  blocking_trx_id: toIdString(r.blocking_trx_id)!,
                  blocking_session_id: toIdString(r.blocking_session_id),
                  blocking_state: typeof r.blocking_state === 'string' && r.blocking_state ? r.blocking_state.toLowerCase() : null,
                  blocking_schema: sanitizeDamengMetadata(r.blocking_schema, 64),
                  blocking_app_name: sanitizeDamengMetadata(r.blocking_app_name, 64),
                  blocking_trx_status: sanitizeDamengMetadata(r.blocking_trx_status, 32),
                  blocking_session_age_seconds: toFiniteNumber(r.blocking_session_age_seconds),
                  lock_type: sanitizeDamengMetadata(r.lock_type, 32),
                  lock_mode: sanitizeDamengMetadata(r.lock_mode, 32),
                }));
              lockChains = summarizeDamengLockWaitChains(edges, lockTruncated);
            } catch (err) {
              context.signal?.throwIfAborted();
              degradedSections.push({ section: 'lock_wait_chains', reason: sanitizeDamengErrorReason(err) });
            }

            const observedAt = new Date().toISOString();
            context.signal?.throwIfAborted();
            await instanceAccessLifecycle.assertAvailable(id);
            if (!permitted(await actorContextService.revalidateActor(actor, actor.requestId))) return denied;

            return {
              success: true,
              data: {
                instanceId: id,
                engine: 'dameng',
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
              const cleanup = instanceAccessLifecycle.track(id, () => releaseTemp()).catch(() => undefined);
              await cleanupDeadline(cleanup, cleanupGraceMs).catch(() => undefined);
            } else {
              await releaseTemp().catch(() => undefined);
            }
          }
        });
      } catch (err) {
        return handleActivityToolFailure(err, {
          toolName: 'read_dameng_activity',
          dbType: 'dameng',
          instanceId: id,
          investigationId: context.investigationId,
          signal: context.signal,
        });
      }
    },
  };
}

export const readDamengActivityTool: AnyAgentTool = createReadDamengActivityTool();
