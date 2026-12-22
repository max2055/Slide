import { Client } from 'pg';
import { redactJsonSensitiveValues } from '@slide/agent-core/tool-stream';
import { actorContextService } from '../auth/actor-context.js';
import { hasInstanceAccess } from '../auth/require-instance-access.js';
import { hasPermission } from '../auth/require-permission.js';
import { databaseService } from '../database-service.js';
import { instanceDatabaseService } from '../instance-database-service.js';
import { databaseMonitoringApp } from '../monitoring/hertzbeat/database-snapshots.js';
import { hertzBeatRuntime } from '../monitoring/hertzbeat/runtime.js';
import { instanceAccessLifecycle } from '../resources/instance-access-lifecycle.js';
import { authorizeDatabaseTarget } from '../security/database-target-policy.js';
import { redactSensitiveText } from '../security/log-redaction.js';
import type { AnyAgentTool } from '../tools/types.js';

const denied = { success: false, errorCode: 'POSTGRES_INVESTIGATION_FORBIDDEN', error: '当前调查无权直连此实例' };

const LEGACY_ACTIVE_ROW_LIMIT = 50;
const EXTENDED_ACTIVE_ROW_LIMIT = 25;
const STATE_BUCKET_LIMIT = 30;
const LOCK_EDGE_LIMIT = 64;
const APPLICATION_NAME_MAX_LEN = 64;
const WAIT_GRAPH_TRUNCATED_NOTE = 'WAIT_GRAPH_TRUNCATED_COUNTS_AND_CYCLES_MAY_BE_INCOMPLETE';

const URL_TOKEN_RE = /(?:jdbc:[a-z0-9+.-]+:(?:[a-z0-9+.-]+:)?(?:\/\/)?|[a-z][a-z0-9+.-]*:\/\/)[^\s"'<>]+/gi;
const JDBC_USERINFO_RE = /(jdbc:[a-z0-9+.-]+:(?:[a-z0-9+.-]+:)?)(?!\/\/)([^\s:@][^?\s#]*\/[^?\s#]*|[^\s:@][^?\s#]*:[^?\s#]+)@/gi;
const BARE_USERINFO_RE = /(?:^|(?<=[\s=,(]))(?!(?:https?|jdbc|redis|rediss|mongodb(?:\+srv)?|amqp|amqps|postgres|postgresql|mysql|ftp|ftps|ssh|tcp|udp|ws|wss):)(?:[^\s/@=,("']*):(?:[^\s/,)"']*)@(?=[a-zA-Z0-9[])/gi;
const RELATIVE_PATH_QUERY_RE = /(\/[^\s"'<>?#]*)\?[^\s"'<>#]+/g;
const BEARER_AUTH_RE = /\bBearer\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&"'}\]`]+)/gi;
const BASIC_AUTH_RE = /\bBasic\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[A-Za-z0-9+/=._-]{4,})/gi;
const BARE_JWT_RE = /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]{4,})?\b/g;
const COMPACT_SENSITIVE_KEY_RE = /password|passwd|passphrase|credential|secret|token|apikey|accesskey|privatekey|secretkey|clientsecret|subscriptionkey|subscription|authorization|cookie|community|webhook|connectionstring|connstr|bearer|sessionid|sessionkey|signature/i;
const SENSITIVE_KEY_TOKENS = new Set(['pwd', 'pass', 'jwt', 'dsn', 'auth', 'sig', 'cert', 'bearer', 'salt', 'hash']);
const BENIGN_KEY_SUFFIX_TOKENS = new Set(['name', 'count', 'size', 'space', 'type', 'ttl', 'hits', 'misses', 'evicted', 'expired']);
const QUOTED_JSON_KV_RE = /(["'])([a-zA-Z0-9_.:-]{1,64})\1(\s*:\s*)("(?:\\.|[^"\\])*"|"(?:\\.|[^"\\])*$|'(?:\\.|[^'\\])*'|'(?:\\.|[^'\\])*'$|\[REDACTED\]|[^\s,}\]]+)/g;
const KV_PAIR_RE = /(^|[\s,&({;?[])([a-zA-Z0-9_.:-]{1,64})(\s*(?:[=:]|%3[dDaA])\s*)((?:(?:Bearer|Basic)\s+)?(?:"(?:\\.|[^"\\])*"|"(?:\\.|[^"\\])*$|'(?:\\.|[^'\\])*'|'(?:\\.|[^'\\])*'$|\[REDACTED\]|[^\s&#;,\]}"']+))/gi;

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

function toFiniteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(num) ? num : null;
}

function toPositivePid(value: unknown): number | null {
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

function sanitizePgErrorReason(err: unknown): string {
  const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
  if (typeof code === 'string' && /^[A-Z0-9_]{2,32}$/.test(code)) return code;
  return 'QUERY_UNAVAILABLE';
}

function stripControlChars(value: string): string {
  let out = '';
  let inControl = false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      if (!inControl) {
        out += ' ';
        inControl = true;
      }
    } else {
      out += value[i];
      inControl = false;
    }
  }
  return out.trim();
}

function isSensitiveApplicationKey(rawKey: string): boolean {
  const compact = rawKey.replace(/[_.:-]/g, '').toLowerCase();
  if (!compact) return false;
  if (COMPACT_SENSITIVE_KEY_RE.test(compact)) return true;
  const tokens = rawKey
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (tokens.some((tok) => SENSITIVE_KEY_TOKENS.has(tok))) return true;
  if (!tokens.includes('key')) return false;
  return !(tokens.length > 1 && BENIGN_KEY_SUFFIX_TOKENS.has(tokens[tokens.length - 1]!));
}

const SENSITIVE_KEY_MATCHER = { test: (key: string) => isSensitiveApplicationKey(key) } as unknown as RegExp;

function sanitizeUrlToken(token: string): string {
  const schemeEnd = token.indexOf('://');
  if (schemeEnd >= 0) {
    const scheme = token.slice(0, schemeEnd + 3);
    const rest = token.slice(schemeEnd + 3);
    const slashIdx = rest.indexOf('/');
    const authority = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
    const pathAndTail = slashIdx >= 0 ? rest.slice(slashIdx) : '';
    const lastAt = authority.lastIndexOf('@');
    let cleanAuthority = authority;
    if (lastAt >= 0) {
      const beforeAt = authority.slice(0, lastAt);
      const queryIdx = beforeAt.indexOf('?');
      const colonIdx = beforeAt.indexOf(':');
      if (queryIdx >= 0 && (colonIdx < 0 || queryIdx < colonIdx)) {
        cleanAuthority = authority.slice(0, queryIdx);
      } else {
        cleanAuthority = `[REDACTED]@${authority.slice(lastAt + 1)}`;
      }
    }
    const combined = `${scheme}${cleanAuthority}${pathAndTail}`;
    const cutIdx = combined.search(/[?#;]/);
    return cutIdx >= 0 ? combined.slice(0, cutIdx) : combined;
  }
  const cleaned = token.replace(JDBC_USERINFO_RE, '$1[REDACTED]@');
  const cutIdx = cleaned.search(/[?#;]/);
  return cutIdx >= 0 ? cleaned.slice(0, cutIdx) : cleaned;
}

function redactSemicolonSegments(text: string): string {
  if (!text.includes(';') || !text.includes('=')) return text;
  return text
    .split(';')
    .map((segment) => {
      const match = /^(\s*)([a-zA-Z0-9_.:-]{1,64})(\s*=\s*)(.+)$/.exec(segment);
      if (!match) return segment;
      const [, leading, key, sep, value] = match;
      if (!isSensitiveApplicationKey(key!)) return segment;
      if (value!.trim() === '[REDACTED]') return segment;
      return `${leading}${key}${sep}[REDACTED]`;
    })
    .join(';');
}

export function sanitizePostgresApplicationName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let text = stripControlChars(raw);
  if (!text) return null;

  // 1. Scrub URL/JDBC/bare userinfo (greedy across `@` in password) and strip `?query`/`#fragment`/`;attr` tails
  text = text.replace(URL_TOKEN_RE, (token) => sanitizeUrlToken(token));
  text = text.replace(JDBC_USERINFO_RE, '$1[REDACTED]@');
  text = text.replace(BARE_USERINFO_RE, '[REDACTED]@');
  text = text.replace(RELATIVE_PATH_QUERY_RE, '$1');

  // 2. Scrub Bearer/Basic auth schemes and bare JWTs BEFORE generic KV redaction so scheme prefixes cannot mask tokens
  text = text.replace(BEARER_AUTH_RE, '[REDACTED]');
  text = text.replace(BASIC_AUTH_RE, '[REDACTED]');
  text = text.replace(BARE_JWT_RE, '[REDACTED]');

  // 3. Scrub JSON key-values (full and embedded/truncated) and semicolon-delimited connection string attributes
  text = redactJsonSensitiveValues(text, SENSITIVE_KEY_MATCHER);
  text = text.replace(QUOTED_JSON_KV_RE, (full, quote: string, key: string, sep: string, val: string) => {
    if (!isSensitiveApplicationKey(key)) return full;
    if (val === '[REDACTED]' || val === '"[REDACTED]"' || val === "'[REDACTED]'") return full;
    if (val.startsWith('"')) return `${quote}${key}${quote}${sep}"[REDACTED]"`;
    if (val.startsWith("'")) return `${quote}${key}${quote}${sep}'[REDACTED]'`;
    return `${quote}${key}${quote}${sep}[REDACTED]`;
  });
  text = redactSemicolonSegments(text);

  // 4. Scrub sensitive key-value pairs (including quoted values with spaces, percent-encoded `=`/`:`, and optional auth prefixes)
  text = text.replace(KV_PAIR_RE, (full, prefix: string, key: string, sep: string, val: string) => {
    if (!isSensitiveApplicationKey(key)) return full;
    if (val === '[REDACTED]' || val === '"[REDACTED]"' || val === "'[REDACTED]'") return full;
    if (val.startsWith('"')) return `${prefix}${key}${sep}"[REDACTED]"`;
    if (val.startsWith("'")) return `${prefix}${key}${sep}'[REDACTED]'`;
    return `${prefix}${key}${sep}[REDACTED]`;
  });

  // 5. Final defense-in-depth text redaction before truncation
  const redacted = redactSensitiveText(text).trim();
  if (!redacted) return null;
  return redacted.length > APPLICATION_NAME_MAX_LEN
    ? `${redacted.slice(0, APPLICATION_NAME_MAX_LEN - 3)}...`
    : redacted;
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

interface BlockerMetadata {
  pid: number;
  state: string | null;
  wait_event_type: string | null;
  wait_event: string | null;
  xact_started: string | null;
  xact_age_seconds: number | null;
  query_age_seconds: number | null;
  application_name: string | null;
}

/**
 * Pure, order-independent PostgreSQL lock-wait chain analyzer:
 * - Canonicalizes and deduplicates waiting_pid -> blocking_pid edges
 * - Detects cycles deterministically via 3-color DFS over ascending numeric PIDs
 * - Computes exact distinct blocked sessions per root blocker (not waiting on any PID)
 *   via reverse BFS, preserving state (e.g. `idle in transaction`), wait events, and ages
 * - Surfaces explicit uncertainty when wait-edge collection was truncated
 */
export function summarizePostgresLockWaitChains(
  edges: readonly PostgresLockWaitEdge[],
  truncated = false,
): PostgresLockChainSummary {
  const validEdges = edges
    .filter(edge => toPositivePid(edge.waiting_pid) !== null && toPositivePid(edge.blocking_pid) !== null)
    .map(edge => ({
      waiting_pid: Number(edge.waiting_pid),
      waiting_state: typeof edge.waiting_state === 'string' ? edge.waiting_state : null,
      waiting_wait_event_type: typeof edge.waiting_wait_event_type === 'string' ? edge.waiting_wait_event_type : null,
      waiting_wait_event: typeof edge.waiting_wait_event === 'string' ? edge.waiting_wait_event : null,
      waiting_xact_age_seconds: toFiniteNumber(edge.waiting_xact_age_seconds),
      waiting_query_age_seconds: toFiniteNumber(edge.waiting_query_age_seconds),
      waiting_application_name: sanitizePostgresApplicationName(edge.waiting_application_name),
      blocking_pid: Number(edge.blocking_pid),
      blocking_state: typeof edge.blocking_state === 'string' ? edge.blocking_state : null,
      blocking_wait_event_type: typeof edge.blocking_wait_event_type === 'string' ? edge.blocking_wait_event_type : null,
      blocking_wait_event: typeof edge.blocking_wait_event === 'string' ? edge.blocking_wait_event : null,
      blocking_xact_started: toIsoOrNull(edge.blocking_xact_started),
      blocking_xact_age_seconds: toFiniteNumber(edge.blocking_xact_age_seconds),
      blocking_query_age_seconds: toFiniteNumber(edge.blocking_query_age_seconds),
      blocking_application_name: sanitizePostgresApplicationName(edge.blocking_application_name),
      lock_type: typeof edge.lock_type === 'string' ? edge.lock_type : null,
      lock_mode: typeof edge.lock_mode === 'string' ? edge.lock_mode : null,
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

  const dedupedEdges: PostgresLockWaitEdge[] = [];
  const edgeKeys = new Set<string>();
  const blockersByWaiter = new Map<number, Set<number>>();
  const waitersByBlocker = new Map<number, Set<number>>();
  const blockerInfo = new Map<number, BlockerMetadata>();
  const lockTypesByBlocker = new Map<number, Set<string>>();
  const lockModesByBlocker = new Map<number, Set<string>>();
  const allNodes = new Set<number>();

  for (const edge of validEdges) {
    const wPid = edge.waiting_pid;
    const bPid = edge.blocking_pid;
    const pairKey = `${wPid}->${bPid}`;
    if (!edgeKeys.has(pairKey)) {
      edgeKeys.add(pairKey);
      dedupedEdges.push(edge);
    }
    allNodes.add(wPid);
    allNodes.add(bPid);

    const bSet = blockersByWaiter.get(wPid) ?? new Set<number>();
    bSet.add(bPid);
    blockersByWaiter.set(wPid, bSet);

    const wSet = waitersByBlocker.get(bPid) ?? new Set<number>();
    wSet.add(wPid);
    waitersByBlocker.set(bPid, wSet);

    const existing = blockerInfo.get(bPid);
    if (!existing) {
      blockerInfo.set(bPid, {
        pid: bPid,
        state: edge.blocking_state,
        wait_event_type: edge.blocking_wait_event_type,
        wait_event: edge.blocking_wait_event,
        xact_started: edge.blocking_xact_started,
        xact_age_seconds: edge.blocking_xact_age_seconds,
        query_age_seconds: edge.blocking_query_age_seconds,
        application_name: edge.blocking_application_name,
      });
    } else {
      existing.state = mergeNullableString(existing.state, edge.blocking_state);
      existing.wait_event_type = mergeNullableString(existing.wait_event_type, edge.blocking_wait_event_type);
      existing.wait_event = mergeNullableString(existing.wait_event, edge.blocking_wait_event);
      existing.xact_started = mergeEarliestIso(existing.xact_started, edge.blocking_xact_started);
      existing.xact_age_seconds = mergeMaxNumber(existing.xact_age_seconds, edge.blocking_xact_age_seconds);
      existing.query_age_seconds = mergeMaxNumber(existing.query_age_seconds, edge.blocking_query_age_seconds);
      existing.application_name = mergeNullableString(existing.application_name, edge.blocking_application_name);
    }

    if (edge.lock_type) {
      const types = lockTypesByBlocker.get(bPid) ?? new Set<string>();
      types.add(edge.lock_type);
      lockTypesByBlocker.set(bPid, types);
    }
    if (edge.lock_mode) {
      const modes = lockModesByBlocker.get(bPid) ?? new Set<string>();
      modes.add(edge.lock_mode);
      lockModesByBlocker.set(bPid, modes);
    }
  }

  // Deterministic iterative 3-color DFS over ascending numeric PIDs (0=unvisited, 1=visiting, 2=visited)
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

  // Root blockers are blocking PIDs that are not themselves waiting on any other PID.
  const rootBlockerPids = [...blockerInfo.keys()]
    .filter(pid => !(blockersByWaiter.get(pid)?.size))
    .sort((a, b) => a - b);

  const root_blockers: PostgresRootBlocker[] = rootBlockerPids
    .map(pid => {
      const info = blockerInfo.get(pid)!;
      const visitedWaiters = new Set<number>();
      const queue: number[] = [...(waitersByBlocker.get(pid) ?? [])];
      while (queue.length > 0) {
        const wPid = queue.shift()!;
        if (visitedWaiters.has(wPid) || wPid === pid) continue;
        visitedWaiters.add(wPid);
        for (const upstream of waitersByBlocker.get(wPid) ?? []) {
          if (!visitedWaiters.has(upstream)) queue.push(upstream);
        }
      }
      return {
        pid,
        state: info.state,
        wait_event_type: info.wait_event_type,
        wait_event: info.wait_event,
        xact_started: info.xact_started,
        xact_age_seconds: info.xact_age_seconds,
        query_age_seconds: info.query_age_seconds,
        application_name: info.application_name,
        blocked_session_count: visitedWaiters.size,
        lock_types: [...(lockTypesByBlocker.get(pid) ?? [])].sort(),
        lock_modes: [...(lockModesByBlocker.get(pid) ?? [])].sort(),
      };
    })
    .sort((a, b) => b.blocked_session_count - a.blocked_session_count || a.pid - b.pid);

  return {
    edges: dedupedEdges,
    root_blockers,
    has_cycle: hasCycle,
    truncated,
    graph_complete: !truncated,
    ...(truncated ? { uncertainty_note: WAIT_GRAPH_TRUNCATED_NOTE } : {}),
  };
}

export function createReadPostgresActivityTool(options: { profileVersion?: 3 | 5 } = {}): AnyAgentTool {
  const profileVersion = options.profileVersion ?? 3;
  const extendedDiagnostics = profileVersion >= 5;
  const activeRowLimit = extendedDiagnostics ? EXTENDED_ACTIVE_ROW_LIMIT : LEGACY_ACTIVE_ROW_LIMIT;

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
    async handler(args, context) {
      const id = args.instance_id;
      const actor = context?.actor;
      if (!context?.sessionId || !context.investigationId || context.policyDecision?.allow !== true || !actor
        || actor.principalKind === 'service' || typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return denied;
      const hbDbEnabled = hertzBeatRuntime.isCachedDbEnabled()
        || await hertzBeatRuntime.resolve().then(r => r?.mode === 'db', () => false);
      const pgAllowed = hbDbEnabled
        || (extendedDiagnostics && databaseService.isOnDemandMode())
        || await databaseMonitoringApp(id, undefined, true).then(app => app === 'postgresql', () => false);
      if (!pgAllowed) return denied;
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
          if (!instance || instance.db_type !== 'postgresql') return denied;
          const password = await instanceDatabaseService.getInstancePassword(id);
          if (!password) return { success: false, errorCode: 'INVESTIGATION_CREDENTIAL_UNAVAILABLE', error: '尚未配置独立调查凭据' };
          const target = await authorizeDatabaseTarget({ host: instance.host, port: instance.port, dbType: instance.db_type });
          await instanceAccessLifecycle.assertAvailable(id);
          const current = await instanceDatabaseService.getPublicConnectionMetadata(id);
          if (!current || current.db_type !== 'postgresql' || current.host !== instance.host || current.port !== instance.port
            || current.database_name !== instance.database_name || current.username !== instance.username
            || !permitted(await actorContextService.revalidateActor(actor, actor.requestId))) return denied;
          const client = new Client({
            host: target.address, port: target.port, database: instance.database_name || 'postgres',
            user: instance.username, password, connectionTimeoutMillis: 3000, query_timeout: 4000,
            statement_timeout: 3500, application_name: 'slide_agent_investigation',
          });
          const cancel = () => { void client.end().catch(() => undefined); };
          context.signal?.addEventListener('abort', cancel, { once: true });
          try {
            context.signal?.throwIfAborted();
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
            const activeTruncated = rawActiveRows.length > activeRowLimit;
            const rows: PostgresActiveSessionRow[] = (activeTruncated ? rawActiveRows.slice(0, activeRowLimit) : rawActiveRows)
              .map((r: Record<string, unknown>) => ({
                pid: Number(r.pid),
                database_name: typeof r.database_name === 'string' ? r.database_name : null,
                state: typeof r.state === 'string' ? r.state : null,
                wait_event_type: typeof r.wait_event_type === 'string' ? r.wait_event_type : null,
                wait_event: typeof r.wait_event === 'string' ? r.wait_event : null,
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
              context.signal?.throwIfAborted();
              await instanceAccessLifecycle.assertAvailable(id);
              if (!permitted(await actorContextService.revalidateActor(actor, actor.requestId))) return denied;
              return {
                success: true,
                data: {
                  instanceId: id,
                  source: 'database_direct',
                  observedAt,
                  rows,
                  truncated: activeTruncated,
                },
              };
            }

            const degradedSections: Array<{ section: string; reason: string }> = [];

            // 2. Session state distribution (captures idle in transaction & aborted holders)
            let sessionStates: PostgresSessionStateBucket[] = [];
            let sessionStatesTruncated = false;
            try {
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
                LIMIT ${STATE_BUCKET_LIMIT + 1}`);
              await client.query('RELEASE SAVEPOINT sp_session_states');
              sessionStatesTruncated = stateRows.length > STATE_BUCKET_LIMIT;
              sessionStates = (sessionStatesTruncated ? stateRows.slice(0, STATE_BUCKET_LIMIT) : stateRows)
                .map((r: Record<string, unknown>) => ({
                  state: typeof r.state === 'string' && r.state ? r.state : 'unknown',
                  wait_event_type: typeof r.wait_event_type === 'string' ? r.wait_event_type : null,
                  session_count: toFiniteNumber(r.session_count) ?? 0,
                  max_state_age_seconds: toFiniteNumber(r.max_state_age_seconds),
                  max_xact_age_seconds: toFiniteNumber(r.max_xact_age_seconds),
                }));
            } catch (err: unknown) {
              context.signal?.throwIfAborted();
              await client.query('ROLLBACK TO SAVEPOINT sp_session_states').catch(() => undefined);
              degradedSections.push({ section: 'session_states', reason: sanitizePgErrorReason(err) });
            }

            // 3. Lock wait chains via pg_blocking_pids(w.pid) + bounded pg_locks metadata (zero SQL text)
            let lockChains: PostgresLockChainSummary | null = null;
            try {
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
                LIMIT ${LOCK_EDGE_LIMIT + 1}`);
              await client.query('RELEASE SAVEPOINT sp_lock_wait_chains');
              const lockTruncated = waitRows.length > LOCK_EDGE_LIMIT;
              const edges: PostgresLockWaitEdge[] = (lockTruncated ? waitRows.slice(0, LOCK_EDGE_LIMIT) : waitRows)
                .map((r: Record<string, unknown>) => ({
                  waiting_pid: Number(r.waiting_pid),
                  waiting_state: typeof r.waiting_state === 'string' ? r.waiting_state : null,
                  waiting_wait_event_type: typeof r.waiting_wait_event_type === 'string' ? r.waiting_wait_event_type : null,
                  waiting_wait_event: typeof r.waiting_wait_event === 'string' ? r.waiting_wait_event : null,
                  waiting_xact_age_seconds: toFiniteNumber(r.waiting_xact_age_seconds),
                  waiting_query_age_seconds: toFiniteNumber(r.waiting_query_age_seconds),
                  waiting_application_name: sanitizePostgresApplicationName(r.waiting_application_name),
                  blocking_pid: Number(r.blocking_pid),
                  blocking_state: typeof r.blocking_state === 'string' ? r.blocking_state : null,
                  blocking_wait_event_type: typeof r.blocking_wait_event_type === 'string' ? r.blocking_wait_event_type : null,
                  blocking_wait_event: typeof r.blocking_wait_event === 'string' ? r.blocking_wait_event : null,
                  blocking_xact_started: toIsoOrNull(r.blocking_xact_started),
                  blocking_xact_age_seconds: toFiniteNumber(r.blocking_xact_age_seconds),
                  blocking_query_age_seconds: toFiniteNumber(r.blocking_query_age_seconds),
                  blocking_application_name: sanitizePostgresApplicationName(r.blocking_application_name),
                  lock_type: typeof r.lock_type === 'string' ? r.lock_type : null,
                  lock_mode: typeof r.lock_mode === 'string' ? r.lock_mode : null,
                }));
              lockChains = summarizePostgresLockWaitChains(edges, lockTruncated);
            } catch (err: unknown) {
              context.signal?.throwIfAborted();
              await client.query('ROLLBACK TO SAVEPOINT sp_lock_wait_chains').catch(() => undefined);
              degradedSections.push({ section: 'lock_wait_chains', reason: sanitizePgErrorReason(err) });
            }

            const observedAt = new Date().toISOString();
            context.signal?.throwIfAborted();
            await instanceAccessLifecycle.assertAvailable(id);
            if (!permitted(await actorContextService.revalidateActor(actor, actor.requestId))) return denied;
            return {
              success: true,
              data: {
                instanceId: id,
                source: 'database_direct',
                observedAt,
                rows,
                session_states: sessionStates,
                lock_wait_chains: lockChains,
                truncated: activeTruncated || sessionStatesTruncated || Boolean(lockChains?.truncated),
                ...(degradedSections.length ? { degraded_sections: degradedSections } : {}),
              },
            };
          } finally {
            context.signal?.removeEventListener('abort', cancel);
            await client.end().catch(() => undefined);
          }
        });
      } catch {
        return { success: false, errorCode: 'POSTGRES_INVESTIGATION_UNAVAILABLE', error: '现场会话读取失败或调查权限已变化' };
      }
    },
  };
}

export const readPostgresActivityTool: AnyAgentTool = createReadPostgresActivityTool({ profileVersion: 3 });
