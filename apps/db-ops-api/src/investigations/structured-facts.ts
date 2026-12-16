import { Type, type TSchema } from '@sinclair/typebox';
import { tb, TbSchema, TypeBoxValidationError, type SafeParseResult, type TbInfer } from '../validation/typebox-schema.js';
import { projectMetricSeries } from '../monitoring/hertzbeat/metric-projection.js';

class TbUnion<T extends readonly [TbSchema<any, any>, ...TbSchema<any, any>[]]> extends TbSchema<T[number]['_output'], T[number]['_input']> {
  constructor(private readonly options: T) { super(); }
  toTypeBox(): TSchema { return Type.Union(this.options.map(o => o.toTypeBox())); }
  _parse(value: unknown, path: Array<string | number>): SafeParseResult<T[number]['_output']> {
    for (const opt of this.options) {
      const res = opt._parse(value, path);
      if (res.success) return res;
    }
    return { success: false, error: new TypeBoxValidationError([{ path, message: 'Value did not match any union variant' }]) };
  }
}

export function tbUnion<T extends readonly [TbSchema<any, any>, ...TbSchema<any, any>[]]>(options: T): TbUnion<T> {
  return new TbUnion(options);
}

class TbIntEnum<T extends readonly [number, ...number[]]> extends TbSchema<T[number], T[number]> {
  constructor(private readonly values: T) { super(); }
  toTypeBox(): TSchema { return Type.Unsafe<T[number]>({ type: 'integer', enum: [...this.values] }); }
  _parse(value: unknown, path: Array<string | number>): SafeParseResult<T[number]> {
    if (typeof value === 'number' && this.values.includes(value)) return { success: true, data: value as T[number] };
    return { success: false, error: new TypeBoxValidationError([{ path, message: `Expected one of ${this.values.join(', ')}` }]) };
  }
}

export function tbIntEnum<T extends readonly [number, ...number[]]>(values: T): TbIntEnum<T> {
  return new TbIntEnum(values);
}

export const SERVER_LEGACY_METRIC_ALIASES: Record<string, string> = {
  cpu_usage: 'linux.cpu.user_system_percent',
  memory_usage: 'linux.memory.used_percent',
  load_1min: 'linux.load.one_minute',
  uptime: 'linux.uptime.seconds',
  memory_used: 'linux.memory.used_bytes',
  memory_total: 'linux.memory.total_bytes',
  load_5min: 'linux.load.five_minutes',
  load_15min: 'linux.load.fifteen_minutes',
  swap_usage: 'linux.swap.used_percent',
  process_count: 'linux.processes.count',
  top_processes_cpu: 'linux.processes.sample_max_cpu_percent',
  top_processes_memory: 'linux.processes.cpu_sample_max_memory_percent',
  filesystem_used_bytes: 'host.filesystem.used_bytes',
  filesystem_size_bytes: 'host.filesystem.size_bytes',
  filesystem_available_bytes: 'linux.filesystem.available_bytes',
  filesystem_inode_usage: 'linux.filesystem.inode_used_percent',
};

export const EPOCH_MS_MIN = 946_684_800_000;
export const EPOCH_MS_MAX = 4_102_444_800_000;

export function isEpochMsTimestamp(n: number): boolean {
  return Number.isInteger(n) && n >= EPOCH_MS_MIN && n <= EPOCH_MS_MAX;
}

export function approxEqual(a: number, b: number, relTolerance = 1e-4): boolean {
  if (a === b) return true;
  return Math.abs(a - b) <= Math.max(Math.abs(a), Math.abs(b), 1) * relTolerance;
}

export function decodeJsonIfString(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}

export function extractRawObject(row: any): unknown {
  if (!row || typeof row !== 'object') return undefined;
  if (row.raw_json !== undefined && row.raw_json !== null) return decodeJsonIfString(row.raw_json);
  if (row.raw_document !== undefined && row.raw_document !== null) return decodeJsonIfString(row.raw_document);
  return undefined;
}

export function normalizeResourceRef(raw: unknown): string | null {
  if (typeof raw === 'string') {
    const m = raw.trim().toLowerCase().match(/^(instance|server|network_device|database_instance|mysql|host|node)\s*[:：#]?\s*(\d+)$/);
    if (!m) return null;
    const kind = m[1] === 'database_instance' || m[1] === 'mysql' ? 'instance' : (m[1] === 'host' || m[1] === 'node' ? 'server' : m[1]);
    return `${kind}:${Number(m[2])}`;
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const o = raw as Record<string, unknown>;
    const type = typeof o.type === 'string' ? o.type.trim().toLowerCase() : (typeof o.resourceType === 'string' ? o.resourceType.trim().toLowerCase() : '');
    const id = Number(o.id ?? o.resourceId);
    if (type && Number.isInteger(id) && id > 0) {
      const kind = type === 'database_instance' || type === 'mysql' ? 'instance' : (type === 'host' || type === 'node' ? 'server' : type);
      return `${kind}:${id}`;
    }
  }
  return null;
}

export function extractResourceScopeKey(obj: Record<string, unknown>): string | null {
  const fromRes = normalizeResourceRef(obj.resource);
  if (fromRes) return fromRes;
  const instId = Number(obj.instanceId ?? obj.instance_id);
  if (Number.isInteger(instId) && instId > 0) return `instance:${instId}`;
  const srvId = Number(obj.serverId ?? obj.server_id);
  if (Number.isInteger(srvId) && srvId > 0) return `server:${srvId}`;
  const netId = Number(obj.networkDeviceId ?? obj.network_device_id);
  if (Number.isInteger(netId) && netId > 0) return `network_device:${netId}`;
  return null;
}

export interface ResourceMention { index: number; end: number; ref: string }

export function extractResourceMentions(text: string): ResourceMention[] {
  const out: ResourceMention[] = [];
  const patterns: Array<{ re: RegExp; kind?: 'instance' | 'server' | 'network_device' }> = [
    { re: /\b(instance|server|network_device)\s*[:：#]\s*(\d+)(?!\d)/gi },
    { re: /\b(instance|server|network_device)[_.]?id\s*(?:[:=：]|为|是)\s*(\d+)(?!\d)/gi },
    { re: /\b(?:resource_?id|resource\.id)\s*(?:[:=：]|为|是)\s*(\d+)(?!\d)/gi, kind: 'instance' },
    { re: /(?:数据库)?(实例|服务器|宿主机|主机|网络设备)\s*(?:#\s*|(?:id|ID|编号)\s*(?:[:=：]|为|是)?\s*)?(\d+)(?!\d)/g },
    { re: /\b(instance|database_instance)\s+(\d+)(?!\d)/gi, kind: 'instance' },
    { re: /\b(server|host|node)\s+(\d+)(?!\d)/gi, kind: 'server' },
  ];
  for (const { re, kind } of patterns) {
    for (const m of text.matchAll(re)) {
      const id = Number(kind ? (m[2] ?? m[1]) : m[2]);
      if (!Number.isInteger(id) || id <= 0) continue;
      let kindPrefix: string;
      if (kind) kindPrefix = kind;
      else {
        const rawKind = m[1].toLowerCase();
        kindPrefix = rawKind === '实例' || rawKind === 'instance' ? 'instance' : (rawKind === '网络设备' || rawKind === 'network_device' ? 'network_device' : 'server');
      }
      const start = m.index ?? 0;
      const end = start + m[0].length;
      out.push({ index: start, end, ref: `${kindPrefix}:${id}` });
      // Support shorthand sibling resource lists like "实例 101、102", "实例 101 和 102", "主机 201、202、203" (W2R2-P1-3).
      let cursor = end;
      while (cursor < text.length) {
        const tail = text.slice(cursor);
        const cont = /^\s*(?:、|和|与|及|以及|,(?!\s*\d{4}-))\s*#?(\d+)(?!\d|\s*(?:条|个|次|%|秒|分钟|小时|天|ms\b|s\b|MB\b|GB\b|GiB\b|MiB\b|KB\b|KiB\b|count\b|[-/:]))/.exec(tail);
        if (!cont) break;
        const nextId = Number(cont[1]);
        if (!Number.isInteger(nextId) || nextId <= 0) break;
        const numOffset = cont[0].lastIndexOf(cont[1]);
        const nextStart = cursor + numOffset;
        const nextEnd = cursor + cont[0].length;
        out.push({ index: nextStart, end: nextEnd, ref: `${kindPrefix}:${nextId}` });
        cursor = nextEnd;
      }
    }
  }
  out.sort((a, b) => a.index - b.index || (b.end - b.index) - (a.end - a.index));
  // Deduplicate overlapping spans (keep longest)
  const deduped: ResourceMention[] = [];
  for (const h of out) {
    if (deduped.some(prev => h.index >= prev.index && h.end <= prev.end)) continue;
    deduped.push(h);
  }
  return deduped;
}

/**
 * Resolve one or MULTIPLE coordinated resource refs governing a slot at `matchIdx` (fixes W2-P1-4).
 * When a clause/sentence coordinates multiple resources (e.g. "实例 101 与主机 201 均无活跃告警"),
 * returns ALL coordinated refs so zero/empty assertions must hold for EVERY resource!
 */
export function resolveScopedResourceRefs(
  clause: string,
  matchIdx: number,
  sentenceResources: readonly ResourceMention[] = [],
  clauseOffsetInSentence = 0,
): { refs: string[]; isConjunction: boolean } {
  const clauseRes = extractResourceMentions(clause);
  const collective = /(?:两台|多台|全部|所有|各(?:台)?|均|都|全都)/.test(clause);
  const inspectList = (list: readonly ResourceMention[], text: string, cutoff: number): { refs: string[]; isConjunction: boolean } => {
    const before = list.filter(m => m.end <= cutoff);
    const pool = before.length > 0 ? before : list;
    const distinct = [...new Set(pool.map(m => m.ref))];
    if (distinct.length <= 1) return { refs: distinct, isConjunction: false };
    // Check if consecutive mentions in `before` (or `pool`) are coordinated via 与/和/及/、 or collective quantifier
    let hasCoord = collective;
    if (!hasCoord && before.length >= 2) {
      for (let i = 1; i < before.length; i++) {
        const between = text.slice(before[i - 1].end, before[i].index);
        if (/^\s*(?:与|和|及|以及|、|,|，)\s*$/.test(between)) { hasCoord = true; break; }
      }
    }
    if (hasCoord) return { refs: distinct, isConjunction: true };
    const nearest = before.at(-1) ?? pool[0];
    return { refs: [nearest.ref], isConjunction: false };
  };
  if (clauseRes.length > 0) return inspectList(clauseRes, clause, matchIdx);
  if (sentenceResources.length > 0) {
    const beforeClause = sentenceResources.filter(m => m.index < clauseOffsetInSentence);
    const pool = beforeClause.length > 0 ? beforeClause : sentenceResources;
    const distinct = [...new Set(pool.map(m => m.ref))];
    if (distinct.length >= 2) return { refs: distinct, isConjunction: true };
    return { refs: distinct, isConjunction: false };
  }
  return { refs: [], isConjunction: collective };
}

export function parseExplicitTimestampMs(raw: unknown): { ms: number; wholeSecond: boolean } | null {
  if (typeof raw === 'number') return isEpochMsTimestamp(raw) ? { ms: raw, wholeSecond: false } : null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d{13}$/.test(trimmed)) {
      const n = Number(trimmed);
      return isEpochMsTimestamp(n) ? { ms: n, wholeSecond: false } : null;
    }
    if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) {
      const ms = Date.parse(trimmed.includes(' ') ? trimmed.replace(' ', 'T') : trimmed);
      if (Number.isFinite(ms) && isEpochMsTimestamp(ms)) return { ms, wholeSecond: !/\.\d+/.test(trimmed) };
    }
  }
  return null;
}

export function timestampMatches(actualMs: number, stated: { ms: number; wholeSecond: boolean }): boolean {
  return actualMs === stated.ms || (stated.wholeSecond && Math.floor(actualMs / 1000) * 1000 === stated.ms);
}

function normalizeMetricId(raw: string): string {
  const key = raw.trim().toLowerCase();
  return SERVER_LEGACY_METRIC_ALIASES[key] ?? key;
}

function normalizeUnitFamily(raw: string): { family: 'percent' | 'bytes' | 'duration' | 'count' | 'other'; factor: number; raw: string } {
  const lower = raw.trim().toLowerCase();
  if (lower === '%' || lower === 'percent' || lower === 'pct') return { family: 'percent', factor: 1, raw: lower };
  if (lower === 'ms' || lower === '毫秒') return { family: 'duration', factor: 1, raw: lower };
  if (/^(?:s|sec|secs|second|seconds|秒)$/.test(lower)) return { family: 'duration', factor: 1000, raw: lower };
  if (/^(?:m|min|mins|minute|minutes|分钟)$/.test(lower)) return { family: 'duration', factor: 60_000, raw: lower };
  if (/^(?:b|by|byte|bytes|字节)$/.test(lower)) return { family: 'bytes', factor: 1, raw: lower };
  const byteMap: Record<string, number> = { kb: 1e3, kib: 1024, mb: 1e6, mib: 1024 ** 2, gb: 1e9, gib: 1024 ** 3, tb: 1e12, tib: 1024 ** 4 };
  if (byteMap[lower]) return { family: 'bytes', factor: byteMap[lower], raw: lower };
  if (/^(?:个|count|条|次|sessions|threads|connections)$/.test(lower)) return { family: 'count', factor: 1, raw: lower };
  return { family: 'other', factor: 1, raw: lower };
}

function unitsAndValuesMatch(actualValue: number, actualUnit: string | undefined, statedValue: number, statedUnit: string | undefined): boolean {
  if (!statedUnit) return approxEqual(actualValue, statedValue);
  // Fail closed when receipt omitted `unit` so models cannot fabricate arbitrary units like 'GB' (W2-P1-1 / V2_7)
  if (!actualUnit) return false;
  const a = normalizeUnitFamily(actualUnit);
  const s = normalizeUnitFamily(statedUnit);
  if (a.raw === s.raw) return approxEqual(actualValue, statedValue);
  if (a.family === 'count' && s.family === 'count') {
    const genericCount = new Set(['个', 'count', 'sessions', 'threads', 'connections']);
    return genericCount.has(a.raw) && genericCount.has(s.raw) && approxEqual(actualValue, statedValue);
  }
  if (a.family !== s.family) return false;
  if (a.family === 'duration') return approxEqual(actualValue * a.factor, statedValue * s.factor);
  if (a.family === 'bytes') {
    const actualBytes = actualValue * a.factor;
    if (approxEqual(actualBytes, statedValue * s.factor, 0.015)) return true;
    const binAlt: Record<string, number> = { kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3, tb: 1024 ** 4 };
    return Boolean(binAlt[s.raw] && approxEqual(actualBytes, statedValue * binAlt[s.raw], 0.015));
  }
  return approxEqual(actualValue, statedValue);
}

// ============================================================================
// Structured Fact Schemas (analysisVersion: 2) — Strict Runtime + Receipt Aliases
// ============================================================================

const refId = tb.string().trim().min(1).max(128);
const shortStr = tb.string().trim().min(1).max(160);
const observationNoteStr = tb.string().trim().min(1).max(500);
const timestampInput = tbUnion([tb.number(), shortStr]);
const alertIdInput = tbUnion([tb.number(), shortStr]);

export const CANONICAL_METRIC_STATS = [
  'peak', 'trough', 'latest', 'point_count', 'series_count',
  'input_points', 'valid_points', 'null_points', 'output_points',
  'max_gap_ms', 'trailing_gap_ms', 'preview_point_count', 'receipt_point_count',
] as const;

export const METRIC_STAT_ALIASES: Record<string, (typeof CANONICAL_METRIC_STATS)[number]> = {
  inputPoints: 'input_points',
  validPoints: 'valid_points',
  nullPoints: 'null_points',
  outputPoints: 'output_points',
  maxGapMs: 'max_gap_ms',
  trailingGapMs: 'trailing_gap_ms',
  previewPointCount: 'preview_point_count',
  receiptPointCount: 'receipt_point_count',
};

export const METRIC_STAT_INPUT_ENUM = [
  ...CANONICAL_METRIC_STATS,
  'inputPoints', 'validPoints', 'nullPoints', 'outputPoints',
  'maxGapMs', 'trailingGapMs', 'previewPointCount', 'receiptPointCount',
] as const;

export const CANONICAL_METRIC_SCOPES = ['series', 'metric_total', 'other_series'] as const;

export const METRIC_SCOPE_ALIASES: Record<string, (typeof CANONICAL_METRIC_SCOPES)[number]> = {
  single: 'series',
  all_series: 'metric_total',
};

export const METRIC_SCOPE_INPUT_ENUM = [
  ...CANONICAL_METRIC_SCOPES,
  'single',
  'all_series',
] as const;

export const MYSQL_SECTION_INPUT_ENUM = ['sessions', 'session_states', 'active_transactions', 'lock_wait_chains'] as const;

export const GAP_TYPES = [
  'missing_metric', 'stale_metric', 'partial_scope', 'truncated',
  'degraded_section', 'empty_window', 'snapshot_window_mismatch', 'catalog_only', 'unsupported',
] as const;

export const FACT_KINDS = [
  'metric_point', 'metric_summary', 'alert_snapshot', 'alert_item',
  'mysql_activity_section', 'relation_set', 'evidence_gap', 'general_observation',
] as const;

const MetricPointFactSchema = tb.strictObject({
  kind: tb.literal('metric_point'),
  toolCallId: refId,
  resource: shortStr.optional(),
  metricId: shortStr,
  dimension: shortStr.nullable().optional(),
  time: timestampInput.optional(),
  value: tb.number().nullable(),
  unit: shortStr.optional(),
});

const MetricSummaryFactSchema = tb.strictObject({
  kind: tb.literal('metric_summary'),
  toolCallId: refId,
  resource: shortStr.optional(),
  metricId: shortStr,
  dimension: shortStr.nullable().optional(),
  stat: tb.enum(METRIC_STAT_INPUT_ENUM),
  value: tb.number(),
  time: timestampInput.optional(),
  from: timestampInput.optional(),
  to: timestampInput.optional(),
  unit: shortStr.optional(),
  truncated: tb.boolean().optional(),
  scope: tb.enum(METRIC_SCOPE_INPUT_ENUM).optional(),
  excludeDimension: shortStr.optional(),
});

const AlertSnapshotFactSchema = tb.strictObject({
  kind: tb.literal('alert_snapshot'),
  toolCallId: refId,
  resource: shortStr.optional(),
  returnedCount: tb.number(),
  exactTotal: tb.number().nullable().optional(),
  partial: tb.boolean().optional(),
  truncated: tb.boolean().optional(),
});

const AlertItemFactSchema = tb.strictObject({
  kind: tb.literal('alert_item'),
  toolCallId: refId,
  alertId: alertIdInput,
  resource: shortStr.optional(),
  status: shortStr.optional(),
  severity: shortStr.optional(),
  threshold: tb.number().optional(),
  startedAt: timestampInput.optional(),
});

const MysqlActivitySectionFactSchema = tb.strictObject({
  kind: tb.literal('mysql_activity_section'),
  toolCallId: refId,
  instanceId: alertIdInput.optional(),
  resource: shortStr.optional(),
  observedAt: timestampInput.optional(),
  section: tb.enum(MYSQL_SECTION_INPUT_ENUM),
  degraded: tb.boolean().optional(),
  truncated: tb.boolean().optional(),
  sessionsTotal: tb.number().optional(),
  sleepCount: tb.number().optional(),
  queryCount: tb.number().optional(),
  activeTransactionsCount: tb.number().optional(),
  waitersCount: tb.number().optional(),
  waitEdgesCount: tb.number().optional(),
  hasCycle: tb.boolean().optional(),
  graphComplete: tb.boolean().optional(),
  rootBlockerSessionId: shortStr.optional(),
});

const RelationSetFactSchema = tb.strictObject({
  kind: tb.literal('relation_set'),
  toolCallId: refId,
  resource: shortStr.optional(),
  count: tb.number(),
  targetResources: tb.array(shortStr).max(20).optional(),
});

const EvidenceGapFactSchema = tb.strictObject({
  kind: tb.literal('evidence_gap'),
  toolCallId: refId,
  resource: shortStr.optional(),
  gapType: tb.enum(GAP_TYPES),
  metricId: shortStr.optional(),
  section: tb.enum(MYSQL_SECTION_INPUT_ENUM).optional(),
});

const GeneralObservationFactSchema = tb.strictObject({
  kind: tb.literal('general_observation'),
  toolCallId: refId,
  resource: shortStr.optional(),
  note: observationNoteStr.optional(),
});

const FACT_SCHEMA_BY_KIND: Record<(typeof FACT_KINDS)[number], TbSchema<any>> = {
  metric_point: MetricPointFactSchema,
  metric_summary: MetricSummaryFactSchema,
  alert_snapshot: AlertSnapshotFactSchema,
  alert_item: AlertItemFactSchema,
  mysql_activity_section: MysqlActivitySectionFactSchema,
  relation_set: RelationSetFactSchema,
  evidence_gap: EvidenceGapFactSchema,
  general_observation: GeneralObservationFactSchema,
};

export function diagnoseStructuredFactSchema(rawFact: unknown): string | null {
  if (!rawFact || typeof rawFact !== 'object' || Array.isArray(rawFact)) {
    return 'must be an object with kind and toolCallId';
  }
  const obj = rawFact as Record<string, unknown>;
  const kind = obj.kind;
  if (typeof kind !== 'string' || !(kind in FACT_SCHEMA_BY_KIND)) {
    return `invalid kind=${JSON.stringify(kind)} (allowed: ${FACT_KINDS.join('|')})`;
  }
  const schema = FACT_SCHEMA_BY_KIND[kind as (typeof FACT_KINDS)[number]];
  const parsed = schema.safeParse(rawFact);
  if (parsed.success) return null;
  return parsed.error.issues
    .slice(0, 3)
    .map(i => `${i.path.length ? `${i.path.join('.')}: ` : ''}${i.message}`)
    .join('; ');
}

export const StructuredFactSchema = tbUnion([
  MetricPointFactSchema,
  MetricSummaryFactSchema,
  AlertSnapshotFactSchema,
  AlertItemFactSchema,
  MysqlActivitySectionFactSchema,
  RelationSetFactSchema,
  EvidenceGapFactSchema,
  GeneralObservationFactSchema,
] as const);

export type StructuredFact = TbInfer<typeof StructuredFactSchema>;

class TbOpenFactStub extends TbSchema<{ kind: (typeof FACT_KINDS)[number]; toolCallId: string } & Record<string, unknown>> {
  toTypeBox(): TSchema {
    return Type.Unsafe({
      type: 'object',
      required: ['kind', 'toolCallId'],
      additionalProperties: true,
      properties: {
        kind: { type: 'string', enum: [...FACT_KINDS] },
        toolCallId: { type: 'string' },
      },
    });
  }
  _parse(
    value: unknown,
    path: Array<string | number>,
  ): SafeParseResult<{ kind: (typeof FACT_KINDS)[number]; toolCallId: string } & Record<string, unknown>> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { success: false, error: new TypeBoxValidationError([{ path, message: 'Expected object' }]) };
    }
    const obj = value as Record<string, unknown>;
    if (typeof obj.kind !== 'string' || !(FACT_KINDS as readonly string[]).includes(obj.kind)) {
      return { success: false, error: new TypeBoxValidationError([{ path: [...path, 'kind'], message: 'Invalid fact kind' }]) };
    }
    if (typeof obj.toolCallId !== 'string' || obj.toolCallId.length < 1 || obj.toolCallId.length > 128) {
      return { success: false, error: new TypeBoxValidationError([{ path: [...path, 'toolCallId'], message: 'Invalid toolCallId' }]) };
    }
    return { success: true, data: obj as { kind: (typeof FACT_KINDS)[number]; toolCallId: string } & Record<string, unknown> };
  }
}

export const ProviderStructuredFactSchema = new TbOpenFactStub();

// ============================================================================
// Single-Receipt Ground Truth Extractor
// ============================================================================

export interface SeriesPointRecord { time?: number; value: number | null }

export interface SeriesReceiptRecord {
  dimension: string | null;
  points: SeriesPointRecord[];
  truncated: boolean;
  windowFrom?: number;
  windowTo?: number;
  projectionSummary?: {
    inputPoints?: number;
    validPoints?: number;
    nullPoints?: number;
    outputPoints?: number;
    maxGapMs?: number;
    leadingGapMs?: number;
    trailingGapMs?: number;
    previewPointCount?: number;
    receiptPointCount?: number;
    peak?: { time?: number; value: number };
    trough?: { time?: number; value: number };
    latest?: { time?: number; value: number };
    truncated?: boolean;
  };
}

export interface MetricReceiptRecord {
  id: string;
  normalizedId: string;
  unit?: string;
  status: string;
  resource: string | null;
  isCatalogOnly: boolean;
  series: SeriesReceiptRecord[];
}

export interface AlertItemRecord {
  id: number | string;
  numericId: number | null;
  resource: string | null;
  status?: string;
  severity?: string;
  thresholds: number[];
  startedAtMs?: number;
  lastSeenAtMs?: number;
}

export interface AlertReceiptSnapshot {
  resourceScope: string | null;
  returnedCount: number;
  exactTotal: number | null;
  partial: boolean;
  truncated: boolean;
  items: AlertItemRecord[];
  itemResourceScopes: Set<string>;
}

export interface MysqlActivityReceiptSnapshot {
  instanceId: number | null;
  resourceKey: string | null;
  observedAtMs: number | null;
  truncated: boolean;
  lockGraphTruncated: boolean;
  sessionsDegraded: boolean;
  sessionsTotal: number | null;
  sleepCount: number | null;
  queryCount: number | null;
  activeTrxDegraded: boolean;
  activeTrxCount: number | null;
  lockGraphDegraded: boolean;
  waitersCount: number | null;
  waitEdgesCount: number | null;
  hasActiveLockWait: boolean;
  hasCycle: boolean | null;
  graphComplete: boolean | null;
  rootBlockerSessionIds: Set<string>;
  degradedSections: Set<'sessions' | 'active_transactions' | 'lock_wait_chains'>;
  observedDurationsMs: number[];
  safeActivityNumbers: number[];
}

export interface RelationsReceiptSnapshot {
  resourceKey: string | null;
  count: number;
  targetResources: Set<string>;
}

export interface HistoricalLockSnapshot {
  instanceId: number | null;
  resourceKey: string | null;
  capturedAtMs: number | null;
  windowFromMs: number | null;
  windowToMs: number | null;
  database: string | null;
  waitingTransactions: number | null;
  waitEdges: number | null;
  rootBlockerSessionId: string | null;
  hasActiveLockWait: boolean;
}

export interface RetestReceiptSnapshot {
  resourceKey: string | null;
  observedAtMs: number | null;
  connections: number | null;
  waitingTransactions: number | null;
  activeAlerts: number | null;
  autoCloseAllowed: boolean | null;
}

export interface ReceiptSnapshot {
  callId: string;
  evidenceId: string;
  primaryResource: string | null;
  resourceKeys: Set<string>;
  status: string | null;
  truncated: boolean;
  partial: boolean;
  metrics: MetricReceiptRecord[];
  catalogNumbers: number[];
  alerts: AlertReceiptSnapshot | null;
  mysqlActivity: MysqlActivityReceiptSnapshot | null;
  relations: RelationsReceiptSnapshot | null;
  historicalLockSnapshot: HistoricalLockSnapshot | null;
  retestReceipt: RetestReceiptSnapshot | null;
  hasStructuredTelemetry: boolean;
  observedTimestampsMs: Set<number>;
  observedDurationsMs: number[];
  observedFaultFlags: Set<'timeout' | 'deadlock' | 'oom'>;
  historicalRootBlockers: Set<string>;
  rawObj: unknown;
}

function extractNumericValue(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const n = Number(raw);
    if (Number.isFinite(n)) return n;
  }
  if (raw && typeof raw === 'object' && 'value' in (raw as Record<string, unknown>)) {
    return extractNumericValue((raw as Record<string, unknown>).value);
  }
  return null;
}

function extractDimensionLabel(seriesObj: Record<string, unknown>): string | null {
  if (typeof seriesObj.dimension === 'string' && seriesObj.dimension.trim()) return seriesObj.dimension.trim();
  if (typeof seriesObj.dimensionValue === 'string' && seriesObj.dimensionValue.trim()) return seriesObj.dimensionValue.trim();
  if (seriesObj.dimensions && typeof seriesObj.dimensions === 'object' && !Array.isArray(seriesObj.dimensions)) {
    const entries = Object.entries(seriesObj.dimensions as Record<string, unknown>).filter(([, v]) => typeof v === 'string' && v.trim());
    if (entries.length === 1) return String(entries[0][1]).trim();
    if (entries.length > 1) return entries.map(([k, v]) => `${k}=${String(v).trim()}`).join(',');
  }
  return null;
}

function walkMetadataRecursive(
  node: unknown,
  timestamps: Set<number>,
  faultFlags: Set<'timeout' | 'deadlock' | 'oom'>,
  histBlockers: Set<string>,
  depth = 0,
): void {
  if (depth > 8 || node === null || node === undefined) return;
  if (typeof node === 'number') { if (isEpochMsTimestamp(node)) timestamps.add(node); return; }
  if (typeof node === 'string') {
    const parsed = parseExplicitTimestampMs(node);
    if (parsed) timestamps.add(parsed.ms);
    if (/(?:timed_out|ER_LOCK_WAIT_TIMEOUT)/i.test(node)) faultFlags.add('timeout');
    if (/\bdeadlock\b/i.test(node)) faultFlags.add('deadlock');
    if (/\boom\b|out_of_memory/i.test(node)) faultFlags.add('oom');
    return;
  }
  if (Array.isArray(node)) { for (const item of node) walkMetadataRecursive(item, timestamps, faultFlags, histBlockers, depth + 1); return; }
  if (typeof node === 'object') {
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (k === 'degraded_sections') continue; // Degradation timeout reason is NOT a workload timeout fault
      if (k === 'root_blocker_session_id' && typeof v === 'string' && v.trim()) histBlockers.add(v.trim());
      if (k === 'deadlock' && v === true) faultFlags.add('deadlock');
      if ((k === 'timeout' || k === 'timed_out') && v === true) faultFlags.add('timeout');
      if ((k === 'oom' || k === 'oom_killed') && v === true) faultFlags.add('oom');
      walkMetadataRecursive(v, timestamps, faultFlags, histBlockers, depth + 1);
    }
  }
}

const THRESHOLD_TEXT_RE = /(?:阈值|threshold)\s*(?:为|是|达到|达|约达|超过|低于|高于|设为|设定为|配置为|:|：)?\s*(?:>=|<=|>|<|=|≥|≤)?\s*(-?\d+(?:\.\d+)?)(?!\d|\.\d)/gi;

function extractThresholdsFromString(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(new RegExp(THRESHOLD_TEXT_RE.source, 'gi'))) {
    const n = Number(m[1]);
    if (Number.isFinite(n)) out.push(n);
  }
  return out;
}

function extractPointRecord(rawPoint: unknown): { time?: number; value: number } | undefined {
  if (!rawPoint || typeof rawPoint !== 'object') return undefined;
  const o = rawPoint as Record<string, unknown>;
  const val = extractNumericValue(o.value);
  if (val === null) return undefined;
  const pt = parseExplicitTimestampMs(o.time ?? o.observed_at ?? o.observedAt);
  return { ...(pt ? { time: pt.ms } : {}), value: val };
}

export function extractReceiptSnapshot(callId: string, row: any): ReceiptSnapshot {
  const rawObj = extractRawObject(row);
  const data = rawObj && typeof rawObj === 'object' && 'data' in (rawObj as Record<string, unknown>)
    && (rawObj as Record<string, unknown>).data && typeof (rawObj as Record<string, unknown>).data === 'object'
    ? ((rawObj as Record<string, unknown>).data as Record<string, unknown>)
    : (rawObj && typeof rawObj === 'object' ? (rawObj as Record<string, unknown>) : null);

  const observedTimestampsMs = new Set<number>();
  const observedFaultFlags = new Set<'timeout' | 'deadlock' | 'oom'>();
  const historicalRootBlockers = new Set<string>();
  const observedDurationsMs: number[] = [];
  if (rawObj) walkMetadataRecursive(rawObj, observedTimestampsMs, observedFaultFlags, historicalRootBlockers);
  const rowMeta = row?.metadata_json !== undefined ? decodeJsonIfString(row.metadata_json) : null;
  if (rowMeta && typeof rowMeta === 'object' && !Array.isArray(rowMeta)) {
    const colMs = parseExplicitTimestampMs((rowMeta as Record<string, unknown>).collectedAt)?.ms;
    if (colMs !== undefined) observedTimestampsMs.add(colMs);
  }

  const resourceKeys = new Set<string>();
  const primaryResource = data ? extractResourceScopeKey(data) : null;
  if (primaryResource) resourceKeys.add(primaryResource);

  const topStatus = data && typeof data.status === 'string'
    ? data.status.toLowerCase()
    : (rawObj && typeof (rawObj as Record<string, unknown>).status === 'string' ? String((rawObj as Record<string, unknown>).status).toLowerCase() : null);
  const topTruncated = Boolean(data?.truncated === true);
  const topPartial = Boolean(data?.partial === true || topStatus === 'partial');

  // 1. Metrics & Catalog Definitions (including query_metrics mode='discover' data.definitions / data.discovery)
  const metrics: MetricReceiptRecord[] = [];
  const catalogNumbers: number[] = [];
  const windowObj = data?.window && typeof data.window === 'object' ? (data.window as Record<string, unknown>) : null;
  const windowFrom = parseExplicitTimestampMs(windowObj?.from)?.ms;
  const windowTo = parseExplicitTimestampMs(windowObj?.to)?.ms;
  if (windowFrom !== undefined && windowTo !== undefined && windowTo > windowFrom) {
    observedDurationsMs.push(windowTo - windowFrom);
  }

  if (data && Array.isArray(data.metrics)) {
    for (const rawMetric of data.metrics) {
      if (!rawMetric || typeof rawMetric !== 'object') continue;
      const m = rawMetric as Record<string, unknown>;
      const def = m.definition && typeof m.definition === 'object' ? (m.definition as Record<string, unknown>) : null;
      const idRaw = typeof m.id === 'string' ? m.id : (typeof def?.id === 'string' ? def.id : (typeof m.metricId === 'string' ? m.metricId : ''));
      if (!idRaw) continue;
      const unitRaw = typeof m.unit === 'string' ? m.unit : (typeof def?.unit === 'string' ? def.unit : undefined);
      const statusRaw = typeof m.status === 'string' ? m.status.toLowerCase() : (typeof m.state === 'string' ? m.state.toLowerCase() : (topStatus ?? 'available'));
      const metricResource = extractResourceScopeKey(m) ?? primaryResource;
      if (metricResource) resourceKeys.add(metricResource);

      const seriesList: SeriesReceiptRecord[] = [];
      let hasDataSamples = false;

      if (Array.isArray(m.series)) {
        for (const rawSeries of m.series) {
          if (!rawSeries || typeof rawSeries !== 'object') continue;
          const s = rawSeries as Record<string, unknown>;
          const dim = extractDimensionLabel(s);
          const pts: SeriesPointRecord[] = [];
          const rawPoints = Array.isArray(s.points) ? s.points : (Array.isArray(s.buckets) ? s.buckets : []);
          for (const rawPt of rawPoints) {
            if (!rawPt || typeof rawPt !== 'object') continue;
            const pt = rawPt as Record<string, unknown>;
            const t = parseExplicitTimestampMs(pt.time ?? pt.observed_at ?? pt.observedAt)?.ms;
            const v = pt.value === null ? null : extractNumericValue(pt.value);
            if (v !== null || pt.value === null) { pts.push({ ...(t !== undefined ? { time: t } : {}), value: v }); hasDataSamples = true; }
          }
          const rawProj = s.projectionSummary && typeof s.projectionSummary === 'object' ? (s.projectionSummary as Record<string, unknown>) : null;
          const seriesTruncated = Boolean(s.truncated === true || rawProj?.truncated === true || topTruncated);
          let previewPointCount = typeof s.previewPointCount === 'number' ? s.previewPointCount : (typeof rawProj?.previewPointCount === 'number' ? rawProj.previewPointCount : undefined);
          let receiptPointCount = typeof s.receiptPointCount === 'number' ? s.receiptPointCount : (typeof rawProj?.receiptPointCount === 'number' ? rawProj.receiptPointCount : undefined);
          if (previewPointCount === undefined && pts.length > 8) {
            const preview = projectMetricSeries([{ points: pts.map(p => ({ time: p.time ?? 0, value: p.value })) }], { maxTotalPoints: 8, focus: 'balanced' }).series[0];
            previewPointCount = preview?.points.length ?? Math.min(8, pts.length);
            if (receiptPointCount === undefined) receiptPointCount = pts.length;
          }
          const projectionSummary = (rawProj || previewPointCount !== undefined || receiptPointCount !== undefined) ? {
            ...(typeof rawProj?.inputPoints === 'number' ? { inputPoints: rawProj.inputPoints } : {}),
            ...(typeof rawProj?.validPoints === 'number' ? { validPoints: rawProj.validPoints } : {}),
            ...(typeof rawProj?.nullPoints === 'number' ? { nullPoints: rawProj.nullPoints } : {}),
            ...(typeof rawProj?.outputPoints === 'number' ? { outputPoints: rawProj.outputPoints } : {}),
            ...(typeof rawProj?.maxGapMs === 'number' ? { maxGapMs: rawProj.maxGapMs } : {}),
            ...(typeof rawProj?.leadingGapMs === 'number' ? { leadingGapMs: rawProj.leadingGapMs } : {}),
            ...(typeof rawProj?.trailingGapMs === 'number' ? { trailingGapMs: rawProj.trailingGapMs } : {}),
            ...(previewPointCount !== undefined ? { previewPointCount } : {}),
            ...(receiptPointCount !== undefined ? { receiptPointCount } : {}),
            ...(extractPointRecord(rawProj?.peak) ? { peak: extractPointRecord(rawProj?.peak) } : {}),
            ...(extractPointRecord(rawProj?.trough) ? { trough: extractPointRecord(rawProj?.trough) } : {}),
            ...(extractPointRecord(rawProj?.latest) ? { latest: extractPointRecord(rawProj?.latest) } : {}),
            ...(typeof rawProj?.truncated === 'boolean' ? { truncated: rawProj.truncated } : {}),
          } : undefined;
          seriesList.push({ dimension: dim, points: pts, truncated: seriesTruncated, windowFrom, windowTo, projectionSummary });
        }
      }
      if (Array.isArray(m.rows)) {
        const metricTime = parseExplicitTimestampMs(m.time ?? m.observedAt ?? m.observed_at)?.ms;
        for (const rawRow of m.rows) {
          if (!rawRow || typeof rawRow !== 'object') continue;
          const rr = rawRow as Record<string, unknown>;
          const dim = extractDimensionLabel(rr);
          const rowTime = parseExplicitTimestampMs(rr.time ?? rr.observed_at ?? rr.observedAt)?.ms ?? metricTime;
          const v = rr.value === null ? null : extractNumericValue(rr.value);
          if (v !== null || rr.value === null) {
            hasDataSamples = true;
            const existing = seriesList.find(s => s.dimension === dim);
            if (existing) existing.points.push({ ...(rowTime !== undefined ? { time: rowTime } : {}), value: v });
            else seriesList.push({ dimension: dim, points: [{ ...(rowTime !== undefined ? { time: rowTime } : {}), value: v }], truncated: topTruncated, windowFrom, windowTo });
          }
        }
      }
      if (seriesList.length === 0 && 'value' in m) {
        const t = parseExplicitTimestampMs(m.time ?? m.observedAt ?? m.observed_at)?.ms;
        const v = m.value === null ? null : extractNumericValue(m.value);
        if (v !== null || m.value === null) {
          hasDataSamples = true;
          seriesList.push({ dimension: extractDimensionLabel(m), points: [{ ...(t !== undefined ? { time: t } : {}), value: v }], truncated: topTruncated, windowFrom, windowTo });
        }
      }
      metrics.push({
        id: idRaw, normalizedId: normalizeMetricId(idRaw), unit: unitRaw, status: statusRaw, resource: metricResource,
        isCatalogOnly: !hasDataSamples && !Array.isArray(m.series) && !Array.isArray(m.rows) && !('value' in m),
        series: seriesList,
      });
    }
  }

  if (data && Array.isArray(data.observations)) {
    for (const rawObs of data.observations) {
      if (!rawObs || typeof rawObs !== 'object') continue;
      const o = rawObs as Record<string, unknown>;
      const idRaw = typeof o.metricId === 'string' ? o.metricId : (typeof o.id === 'string' ? o.id : '');
      if (!idRaw) continue;
      const obsRes = extractResourceScopeKey(o) ?? primaryResource;
      if (obsRes) resourceKeys.add(obsRes);
      const t = parseExplicitTimestampMs(o.time ?? o.observedAt ?? o.observed_at)?.ms;
      const v = o.value === null ? null : extractNumericValue(o.value);
      metrics.push({
        id: idRaw, normalizedId: normalizeMetricId(idRaw), unit: typeof o.unit === 'string' ? o.unit : undefined,
        status: typeof o.status === 'string' ? o.status.toLowerCase() : 'available', resource: obsRes, isCatalogOnly: false,
        series: [{ dimension: extractDimensionLabel(o), points: [{ ...(t !== undefined ? { time: t } : {}), value: v }], truncated: topTruncated }],
      });
    }
  }

  // Formal query_metrics(mode='discover') returns data.definitions + data.discovery (W2R2-P1-4)
  if (data && Array.isArray(data.definitions)) {
    for (const rawDef of data.definitions) {
      if (!rawDef || typeof rawDef !== 'object') continue;
      const d = rawDef as Record<string, unknown>;
      const idRaw = typeof d.id === 'string' ? d.id : (typeof d.metricId === 'string' ? d.metricId : '');
      if (!idRaw) continue;
      metrics.push({
        id: idRaw,
        normalizedId: normalizeMetricId(idRaw),
        unit: typeof d.unit === 'string' ? d.unit : undefined,
        status: 'catalog',
        resource: primaryResource,
        isCatalogOnly: true,
        series: [],
      });
    }
    catalogNumbers.push(data.definitions.length);
  }
  if (data && data.discovery && typeof data.discovery === 'object' && !Array.isArray(data.discovery)) {
    const disc = data.discovery as Record<string, unknown>;
    for (const k of ['total', 'offset', 'limit']) {
      const v = extractNumericValue(disc[k]);
      if (v !== null) catalogNumbers.push(v);
    }
  }
  // Top-level get_resource_observations data.rows (when NOT a MySQL activity payload)
  const looksLikeActivity = Boolean(data && (Array.isArray(data.session_states) || 'lock_wait_chains' in data || Array.isArray(data.active_transactions)));
  if (data && !looksLikeActivity && Array.isArray(data.rows)) {
    for (const rawObs of data.rows) {
      if (!rawObs || typeof rawObs !== 'object') continue;
      const o = rawObs as Record<string, unknown>;
      const idRaw = typeof o.metricId === 'string' ? o.metricId : (typeof o.id === 'string' ? o.id : '');
      if (!idRaw || !('value' in o)) continue;
      const obsRes = extractResourceScopeKey(o) ?? primaryResource;
      if (obsRes) resourceKeys.add(obsRes);
      const t = parseExplicitTimestampMs(o.time ?? o.observedAt ?? o.observed_at)?.ms;
      const v = o.value === null ? null : extractNumericValue(o.value);
      metrics.push({
        id: idRaw, normalizedId: normalizeMetricId(idRaw), unit: typeof o.unit === 'string' ? o.unit : undefined,
        status: typeof o.status === 'string' ? o.status.toLowerCase() : 'available', resource: obsRes, isCatalogOnly: false,
        series: [{ dimension: extractDimensionLabel(o), points: [{ ...(t !== undefined ? { time: t } : {}), value: v }], truncated: topTruncated }],
      });
    }
  }

  // 2. Alerts
  let alerts: AlertReceiptSnapshot | null = null;
  if (data && Array.isArray(data.alerts)) {
    const items: AlertItemRecord[] = [];
    const itemResourceScopes = new Set<string>();
    for (const rawAlert of data.alerts) {
      if (!rawAlert || typeof rawAlert !== 'object') continue;
      const a = rawAlert as Record<string, unknown>;
      const rawId = a.id ?? a.alert_id ?? a.alertId;
      if (rawId === undefined || rawId === null) continue;
      const numericId = typeof rawId === 'number' && Number.isSafeInteger(rawId)
        ? rawId : (typeof rawId === 'string' && /^\d+$/.test(rawId.trim()) ? Number(rawId.trim()) : null);
      const res = extractResourceScopeKey(a) ?? primaryResource;
      if (res) { resourceKeys.add(res); itemResourceScopes.add(res); }
      const thresholds: number[] = [];
      for (const tk of ['threshold', 'threshold_value', 'thresholdValue']) {
        const tv = extractNumericValue(a[tk]);
        if (tv !== null) thresholds.push(tv);
      }
      for (const sk of ['summary', 'description', 'message', 'condition', 'expression', 'expr']) {
        if (typeof a[sk] === 'string') thresholds.push(...extractThresholdsFromString(a[sk] as string));
      }
      items.push({
        id: numericId ?? String(rawId), numericId, resource: res,
        status: typeof a.status === 'string' ? a.status.toLowerCase() : undefined,
        severity: typeof a.severity === 'string' ? a.severity.toLowerCase() : (typeof a.level === 'string' ? a.level.toLowerCase() : undefined),
        thresholds: [...new Set(thresholds)],
        startedAtMs: parseExplicitTimestampMs(a.startedAt ?? a.created_at ?? a.createdAt)?.ms,
        lastSeenAtMs: parseExplicitTimestampMs(a.lastSeenAt ?? a.updated_at)?.ms,
      });
    }
    const partial = Boolean(data.partial === true);
    const truncated = Boolean(data.truncated === true);
    const exactTotal = !partial && !truncated && typeof data.total === 'number' && Number.isSafeInteger(data.total)
      ? data.total : (!partial && !truncated && data.total === undefined ? items.length : null);
    alerts = { resourceScope: primaryResource, returnedCount: items.length, exactTotal, partial, truncated, items, itemResourceScopes };
  }

  // 3. MySQL Activity
  let mysqlActivity: MysqlActivityReceiptSnapshot | null = null;
  if (data && (Array.isArray(data.session_states) || 'lock_wait_chains' in data || Array.isArray(data.active_transactions))) {
    const instIdNum = Number(data.instanceId ?? data.instance_id);
    const instanceId = Number.isInteger(instIdNum) && instIdNum > 0
      ? instIdNum : (primaryResource?.startsWith('instance:') ? Number(primaryResource.slice(9)) : null);
    const resKey = instanceId !== null ? `instance:${instanceId}` : primaryResource;
    if (resKey) resourceKeys.add(resKey);

    const observedAtMs = parseExplicitTimestampMs(data.observedAt ?? data.observed_at)?.ms ?? null;
    const degradedSections = new Set<'sessions' | 'active_transactions' | 'lock_wait_chains'>();
    if (Array.isArray(data.degraded_sections)) {
      for (const d of data.degraded_sections) {
        const sec = (typeof d === 'string' ? d : (d && typeof d === 'object' ? String((d as Record<string, unknown>).section ?? '') : '')).toLowerCase();
        if (sec.includes('session')) degradedSections.add('sessions');
        if (sec.includes('transaction') || sec.includes('trx')) degradedSections.add('active_transactions');
        if (sec.includes('lock') || sec.includes('wait')) degradedSections.add('lock_wait_chains');
      }
    }

    const actDurationsMs: number[] = [];
    const safeActivityNumbers: number[] = [];
    const sessionsDegraded = degradedSections.has('sessions') || topTruncated;
    let sessionsTotal: number | null = null, sleepCount: number | null = null, queryCount: number | null = null;
    if (Array.isArray(data.session_states) && !sessionsDegraded) {
      let total = 0, sleep = 0, query = 0;
      safeActivityNumbers.push(data.session_states.length);
      for (const s of data.session_states) {
        if (!s || typeof s !== 'object') continue;
        const so = s as Record<string, unknown>;
        const cnt = extractNumericValue(so.session_count ?? so.count) ?? 0;
        const cmd = String(so.command ?? so.state ?? '').trim().toLowerCase();
        total += cnt;
        if (cmd === 'sleep') sleep += cnt;
        else if (cmd === 'query') query += cnt;
        const dur = extractNumericValue(so.max_duration_seconds);
        if (dur !== null) { actDurationsMs.push(dur * 1000); safeActivityNumbers.push(dur); }
      }
      sessionsTotal = total; sleepCount = sleep; queryCount = query;
    }

    const activeTrxDegraded = degradedSections.has('active_transactions') || topTruncated;
    const activeTrxCount = Array.isArray(data.active_transactions) && !activeTrxDegraded ? data.active_transactions.length : null;
    if (Array.isArray(data.active_transactions) && !activeTrxDegraded) {
      for (const tx of data.active_transactions) {
        if (!tx || typeof tx !== 'object') continue;
        const to = tx as Record<string, unknown>;
        for (const k of ['trx_age_seconds', 'rows_locked', 'rows_modified', 'tables_in_use', 'tables_locked']) {
          const v = extractNumericValue(to[k]);
          if (v !== null) { safeActivityNumbers.push(v); if (k === 'trx_age_seconds') actDurationsMs.push(v * 1000); }
        }
      }
    }
    if (Array.isArray(data.rows)) {
      for (const r of data.rows) {
        if (!r || typeof r !== 'object') continue;
        const d = extractNumericValue((r as Record<string, unknown>).duration_seconds);
        if (d !== null) { actDurationsMs.push(d * 1000); safeActivityNumbers.push(d); }
      }
    }

    const lwc = data.lock_wait_chains && typeof data.lock_wait_chains === 'object' ? (data.lock_wait_chains as Record<string, unknown>) : null;
    const lockGraphDegraded = degradedSections.has('lock_wait_chains') || lwc === null || Boolean(lwc.truncated === true || lwc.graph_complete === false) || topTruncated;
    let waitersCount: number | null = null, waitEdgesCount: number | null = null, hasActiveLockWait = false;
    const rootBlockerSessionIds = new Set<string>();
    if (lwc) {
      if (Array.isArray(lwc.root_blockers)) {
        for (const rb of lwc.root_blockers) {
          if (!rb || typeof rb !== 'object') continue;
          const rbo = rb as Record<string, unknown>;
          if (typeof rbo.session_id === 'string' && rbo.session_id.trim()) rootBlockerSessionIds.add(rbo.session_id.trim());
          if (typeof rbo.trx_id === 'string' && rbo.trx_id.trim()) rootBlockerSessionIds.add(rbo.trx_id.trim());
          const bc = extractNumericValue(rbo.blocked_session_count);
          if (bc !== null) safeActivityNumbers.push(bc);
        }
      }
      if (Array.isArray(lwc.edges)) {
        if (lwc.edges.length > 0) hasActiveLockWait = true;
        if (!lockGraphDegraded) {
          waitEdgesCount = lwc.edges.length;
          const distinctWaiters = new Set<string>();
          const perWaiterEdgeCount = new Map<string, number>();
          for (const e of lwc.edges) {
            if (!e || typeof e !== 'object') continue;
            const eo = e as Record<string, unknown>;
            const wid = eo.waiting_trx_id ?? eo.waiting_session_id ?? eo.waiter;
            if (wid !== undefined && wid !== null) {
              const ws = String(wid);
              distinctWaiters.add(ws);
              perWaiterEdgeCount.set(ws, (perWaiterEdgeCount.get(ws) ?? 0) + 1);
            }
          }
          waitersCount = distinctWaiters.size;
          for (const cnt of perWaiterEdgeCount.values()) safeActivityNumbers.push(cnt);
        }
      }
    }
    if (Array.isArray(data.active_transactions)) {
      for (const tx of data.active_transactions) {
        if (tx && typeof tx === 'object' && String((tx as Record<string, unknown>).trx_state ?? '').toUpperCase().includes('LOCK WAIT')) hasActiveLockWait = true;
      }
    }
    observedDurationsMs.push(...actDurationsMs);
    mysqlActivity = {
      instanceId, resourceKey: resKey, observedAtMs, truncated: topTruncated,
      lockGraphTruncated: Boolean(lwc?.truncated === true || topTruncated),
      sessionsDegraded, sessionsTotal, sleepCount, queryCount,
      activeTrxDegraded, activeTrxCount, lockGraphDegraded, waitersCount, waitEdgesCount, hasActiveLockWait,
      hasCycle: typeof lwc?.has_cycle === 'boolean' ? lwc.has_cycle : null,
      graphComplete: typeof lwc?.graph_complete === 'boolean' ? lwc.graph_complete : null,
      rootBlockerSessionIds, degradedSections, observedDurationsMs: actDurationsMs, safeActivityNumbers,
    };
  }

  // 4. Relations
  let relations: RelationsReceiptSnapshot | null = null;
  if (data && Array.isArray(data.relations)) {
    const targetResources = new Set<string>();
    for (const rel of data.relations) {
      if (!rel || typeof rel !== 'object') continue;
      const r = rel as Record<string, unknown>;
      const t = normalizeResourceRef(r.target) ?? (typeof r.targetType === 'string' && Number.isInteger(Number(r.targetId)) ? normalizeResourceRef({ type: r.targetType, id: Number(r.targetId) }) : null);
      if (t) targetResources.add(t);
    }
    for (const tr of targetResources) resourceKeys.add(tr);
    relations = { resourceKey: primaryResource, count: data.relations.length, targetResources };
  }

  // 5. Historical Lock Snapshot & Separate Retest Receipt (D2 get_resource_observations / hertzBeatSnapshot — W2R2-P1-4)
  const hbSnap = data?.hertzBeatSnapshot && typeof data.hertzBeatSnapshot === 'object' && !Array.isArray(data.hertzBeatSnapshot)
    ? (data.hertzBeatSnapshot as Record<string, unknown>)
    : null;
  const rawHistSnap = (data?.authorizedHistoricalSnapshot && typeof data.authorizedHistoricalSnapshot === 'object'
    ? data.authorizedHistoricalSnapshot
    : (hbSnap?.authorizedHistoricalSnapshot && typeof hbSnap.authorizedHistoricalSnapshot === 'object'
      ? hbSnap.authorizedHistoricalSnapshot
      : null)) as Record<string, unknown> | null;
  let historicalLockSnapshot: HistoricalLockSnapshot | null = null;
  if (rawHistSnap) {
    const capturedAtMs = parseExplicitTimestampMs(rawHistSnap.capturedAt ?? rawHistSnap.captured_at)?.ms ?? null;
    const incWin = rawHistSnap.incidentWindow && typeof rawHistSnap.incidentWindow === 'object' ? (rawHistSnap.incidentWindow as Record<string, unknown>) : null;
    const hFrom = parseExplicitTimestampMs(incWin?.from)?.ms ?? null;
    const hTo = parseExplicitTimestampMs(incWin?.to)?.ms ?? null;
    if (hFrom !== null && hTo !== null && hTo > hFrom) observedDurationsMs.push(hTo - hFrom);
    const waitingTransactions = extractNumericValue(rawHistSnap.waiting_transactions ?? rawHistSnap.waitingTransactions);
    const waitEdges = extractNumericValue(rawHistSnap.wait_edges ?? rawHistSnap.waitEdges);
    const rb = typeof rawHistSnap.root_blocker_session_id === 'string' && rawHistSnap.root_blocker_session_id.trim()
      ? rawHistSnap.root_blocker_session_id.trim() : null;
    if (rb) historicalRootBlockers.add(rb);
    const histResourceKey = extractResourceScopeKey(rawHistSnap) ?? primaryResource;
    const histInstRaw = Number(rawHistSnap.instanceId ?? rawHistSnap.instance_id);
    const histInstanceId = Number.isInteger(histInstRaw) && histInstRaw > 0
      ? histInstRaw
      : (histResourceKey?.startsWith('instance:') ? Number(histResourceKey.slice(9)) : null);
    historicalLockSnapshot = {
      instanceId: histInstanceId,
      resourceKey: histResourceKey,
      capturedAtMs,
      windowFromMs: hFrom,
      windowToMs: hTo,
      database: typeof rawHistSnap.database === 'string' ? rawHistSnap.database.trim() : null,
      waitingTransactions,
      waitEdges,
      rootBlockerSessionId: rb,
      hasActiveLockWait: Boolean((waitingTransactions !== null && waitingTransactions > 0) || (waitEdges !== null && waitEdges > 0) || String(rawHistSnap.trx_state ?? '').toUpperCase().includes('LOCK WAIT')),
    };
  }
  const rawRetest = (data?.separateRetestReceipt && typeof data.separateRetestReceipt === 'object'
    ? data.separateRetestReceipt
    : (hbSnap?.separateRetestReceipt && typeof hbSnap.separateRetestReceipt === 'object'
      ? hbSnap.separateRetestReceipt
      : null)) as Record<string, unknown> | null;
  let retestReceipt: RetestReceiptSnapshot | null = null;
  if (rawRetest) {
    retestReceipt = {
      resourceKey: extractResourceScopeKey(rawRetest) ?? primaryResource,
      observedAtMs: parseExplicitTimestampMs(rawRetest.retestObservedAt ?? rawRetest.observedAt)?.ms ?? null,
      connections: extractNumericValue(rawRetest.connections),
      waitingTransactions: extractNumericValue(rawRetest.waiting_transactions ?? rawRetest.waitingTransactions),
      activeAlerts: extractNumericValue(rawRetest.active_alerts ?? rawRetest.activeAlerts),
      autoCloseAllowed: typeof rawRetest.autoCloseAllowed === 'boolean' ? rawRetest.autoCloseAllowed : null,
    };
  }

  return {
    callId, evidenceId: String(row?.id ?? ''), primaryResource, resourceKeys,
    status: topStatus, truncated: topTruncated, partial: topPartial,
    metrics, catalogNumbers, alerts, mysqlActivity, relations,
    historicalLockSnapshot, retestReceipt,
    hasStructuredTelemetry: metrics.length > 0 || alerts !== null || mysqlActivity !== null || relations !== null,
    observedTimestampsMs, observedDurationsMs, observedFaultFlags, historicalRootBlockers, rawObj,
  };
}

// ============================================================================
// Deterministic O(1) Single-Receipt Structured Fact Verifier
// ============================================================================

function findMatchingMetrics(receipt: ReceiptSnapshot, metricId: string, resource?: string): MetricReceiptRecord[] {
  const wantedId = normalizeMetricId(metricId);
  const wantedRes = resource ? normalizeResourceRef(resource) : null;
  if (resource && !wantedRes) return [];
  return receipt.metrics.filter(m => {
    if (m.normalizedId !== wantedId && m.id.toLowerCase() !== metricId.trim().toLowerCase()) return false;
    if (wantedRes && m.resource && m.resource !== wantedRes) return false;
    if (wantedRes && !m.resource && receipt.primaryResource && receipt.primaryResource !== wantedRes) return false;
    return true;
  });
}

function findMatchingSeries(metric: MetricReceiptRecord, dimension?: string | null): SeriesReceiptRecord[] {
  if (dimension === undefined) return metric.series;
  if (dimension === null) return metric.series.filter(s => s.dimension === null);
  return metric.series.filter(s => s.dimension === dimension.trim());
}

function canonicalStat(stat: (typeof METRIC_STAT_INPUT_ENUM)[number]): (typeof CANONICAL_METRIC_STATS)[number] {
  return METRIC_STAT_ALIASES[stat] ?? (stat as (typeof CANONICAL_METRIC_STATS)[number]);
}

function isCountOrGapStat(stat: (typeof CANONICAL_METRIC_STATS)[number]): boolean {
  return stat !== 'peak' && stat !== 'trough' && stat !== 'latest';
}

function computeSeriesStat(
  series: SeriesReceiptRecord,
  stat: (typeof CANONICAL_METRIC_STATS)[number],
  range?: { fromMs: number; toMs: number },
): { ok: true; value: number; validTimes?: number[] } | { ok: false } {
  const proj = series.projectionSummary;
  const projFieldMap: Partial<Record<(typeof CANONICAL_METRIC_STATS)[number], number | undefined>> = {
    input_points: proj?.inputPoints, valid_points: proj?.validPoints, null_points: proj?.nullPoints,
    output_points: proj?.outputPoints, max_gap_ms: proj?.maxGapMs, trailing_gap_ms: proj?.trailingGapMs,
    preview_point_count: proj?.previewPointCount, receipt_point_count: proj?.receiptPointCount ?? series.points.length,
  };
  if (stat in projFieldMap) {
    const v = projFieldMap[stat];
    return v !== undefined ? { ok: true, value: v } : { ok: false };
  }
  const validPts = series.points.filter((p): p is { time?: number; value: number } => p.value !== null && Number.isFinite(p.value));
  if (range) {
    if (series.truncated) {
      if (stat === 'peak' && proj?.peak?.time !== undefined && proj.peak.time >= range.fromMs && proj.peak.time <= range.toMs) {
        return { ok: true, value: proj.peak.value, validTimes: [proj.peak.time] };
      }
      return { ok: false };
    }
    const inRange = validPts.filter(p => p.time !== undefined && p.time >= range.fromMs && p.time <= range.toMs);
    if (stat === 'point_count') return { ok: true, value: inRange.length };
    if (inRange.length === 0) return { ok: false };
    if (stat === 'peak') {
      const mx = Math.max(...inRange.map(p => p.value));
      return { ok: true, value: mx, validTimes: inRange.filter(p => approxEqual(p.value, mx)).map(p => p.time!) };
    }
    if (stat === 'trough') {
      const mn = Math.min(...inRange.map(p => p.value));
      return { ok: true, value: mn, validTimes: inRange.filter(p => approxEqual(p.value, mn)).map(p => p.time!) };
    }
    const latest = inRange.reduce((b, p) => (p.time! >= b.time! ? p : b), inRange[0]);
    return { ok: true, value: latest.value, validTimes: latest.time !== undefined ? [latest.time] : undefined };
  }
  if (stat === 'point_count') return series.truncated ? { ok: false } : { ok: true, value: series.points.length };
  if (stat === 'peak') {
    if (proj?.peak) return { ok: true, value: proj.peak.value, validTimes: proj.peak.time !== undefined ? [proj.peak.time] : undefined };
    if (validPts.length === 0) return { ok: false };
    const mx = Math.max(...validPts.map(p => p.value));
    return { ok: true, value: mx, validTimes: validPts.filter(p => approxEqual(p.value, mx) && p.time !== undefined).map(p => p.time!) };
  }
  if (stat === 'trough') {
    if (proj?.trough) return { ok: true, value: proj.trough.value, validTimes: proj.trough.time !== undefined ? [proj.trough.time] : undefined };
    if (validPts.length === 0) return { ok: false };
    const mn = Math.min(...validPts.map(p => p.value));
    return { ok: true, value: mn, validTimes: validPts.filter(p => approxEqual(p.value, mn) && p.time !== undefined).map(p => p.time!) };
  }
  if (stat === 'latest') {
    if (proj?.latest) return { ok: true, value: proj.latest.value, validTimes: proj.latest.time !== undefined ? [proj.latest.time] : undefined };
    if (validPts.length === 0) return { ok: false };
    const timed = validPts.filter(p => p.time !== undefined);
    const latest = timed.length > 0 ? timed.reduce((b, p) => (p.time! >= b.time! ? p : b), timed[0]) : validPts[validPts.length - 1];
    return { ok: true, value: latest.value, validTimes: latest.time !== undefined ? [latest.time] : undefined };
  }
  return { ok: false };
}

function seriesHasUncoveredWindowGap(series: SeriesReceiptRecord): boolean {
  if (series.points.length === 0) return true;
  if ((series.projectionSummary?.leadingGapMs ?? 0) > 0 || (series.projectionSummary?.trailingGapMs ?? 0) > 0) {
    return true;
  }
  if (series.windowFrom !== undefined && series.windowTo !== undefined && series.windowTo > series.windowFrom) {
    const times = series.points
      .map(p => p.time)
      .filter((t): t is number => t !== undefined && Number.isFinite(t))
      .sort((a, b) => a - b);
    if (times.length === 0) return true;
    let minStep = 60_000;
    if (times.length >= 2) {
      let best = Number.POSITIVE_INFINITY;
      for (let i = 1; i < times.length; i++) {
        const diff = times[i] - times[i - 1];
        if (diff > 0 && diff < best) best = diff;
      }
      if (Number.isFinite(best)) minStep = best;
    }
    if (times[0] - series.windowFrom > minStep || series.windowTo - times[times.length - 1] > minStep) {
      return true;
    }
  }
  return false;
}

export function verifyStructuredFact(
  fact: StructuredFact,
  receipt: ReceiptSnapshot,
): { ok: true } | { ok: false; reason: string } {
  if (fact.toolCallId !== receipt.callId) return { ok: false, reason: 'TOOL_CALL_ID_MISMATCH' };

  if ('resource' in fact && fact.resource !== undefined) {
    const normalized = normalizeResourceRef(fact.resource);
    if (!normalized) return { ok: false, reason: 'INVALID_RESOURCE_FORMAT' };
    if (fact.kind !== 'alert_item' && fact.kind !== 'alert_snapshot') {
      if (receipt.primaryResource && receipt.primaryResource !== normalized) return { ok: false, reason: 'RESOURCE_MISMATCH' };
      if (!receipt.primaryResource && receipt.resourceKeys.size > 0 && !receipt.resourceKeys.has(normalized)) return { ok: false, reason: 'RESOURCE_NOT_IN_RECEIPT' };
    }
  }

  switch (fact.kind) {
    case 'metric_point': {
      const candidates = findMatchingMetrics(receipt, fact.metricId, fact.resource)
        .filter(m => !m.isCatalogOnly && m.status !== 'stale' && m.status !== 'unavailable' && m.status !== 'unsupported' && m.status !== 'error');
      if (candidates.length === 0) return { ok: false, reason: 'METRIC_NOT_AVAILABLE' };
      const parsedTime = fact.time !== undefined ? parseExplicitTimestampMs(fact.time) : null;
      if (fact.time !== undefined && !parsedTime) return { ok: false, reason: 'INVALID_TIMESTAMP' };
      for (const m of candidates) {
        if (fact.dimension === undefined && m.series.length > 1 && m.series.some(s => s.dimension !== null)) continue;
        for (const s of findMatchingSeries(m, fact.dimension)) {
          for (const pt of s.points) {
            if (parsedTime && (pt.time === undefined || !timestampMatches(pt.time, parsedTime))) continue;
            if (fact.value === null ? pt.value === null : (pt.value !== null && unitsAndValuesMatch(pt.value, m.unit, fact.value, fact.unit))) return { ok: true };
          }
          if (fact.value !== null && s.projectionSummary) {
            for (const pp of [s.projectionSummary.peak, s.projectionSummary.trough, s.projectionSummary.latest]) {
              if (!pp) continue;
              if (parsedTime && (pp.time === undefined || !timestampMatches(pp.time, parsedTime))) continue;
              if (unitsAndValuesMatch(pp.value, m.unit, fact.value, fact.unit)) return { ok: true };
            }
          }
        }
      }
      return { ok: false, reason: 'METRIC_POINT_MISMATCH' };
    }

    case 'metric_summary': {
      const stat = canonicalStat(fact.stat);
      const scope = fact.scope ? (METRIC_SCOPE_ALIASES[fact.scope] ?? fact.scope) : 'series';
      const candidates = findMatchingMetrics(receipt, fact.metricId, fact.resource)
        .filter(m => !m.isCatalogOnly && m.status !== 'stale' && m.status !== 'unavailable' && m.status !== 'unsupported' && m.status !== 'error');
      if (candidates.length === 0) return { ok: false, reason: 'METRIC_NOT_AVAILABLE' };
      const parsedTime = fact.time !== undefined ? parseExplicitTimestampMs(fact.time) : null;
      if (fact.time !== undefined && !parsedTime) return { ok: false, reason: 'INVALID_TIMESTAMP' };
      let range: { fromMs: number; toMs: number } | undefined;
      if (fact.from !== undefined || fact.to !== undefined) {
        const f = parseExplicitTimestampMs(fact.from), t = parseExplicitTimestampMs(fact.to);
        if (!f || !t || f.ms > t.ms) return { ok: false, reason: 'INVALID_TIME_RANGE' };
        range = { fromMs: f.ms, toMs: t.ms };
      }
      for (const m of candidates) {
        if (stat === 'series_count') {
          if (scope === 'other_series' && fact.excludeDimension) {
            const others = m.series.filter(s => s.dimension !== fact.excludeDimension);
            if (others.length < m.series.length && fact.value === others.length) return { ok: true };
          } else if (fact.value === m.series.length) return { ok: true };
          continue;
        }
        if (scope === 'metric_total' && stat === 'point_count') {
          if (!m.series.some(s => s.truncated) && fact.value === m.series.reduce((sum, s) => sum + s.points.length, 0)) return { ok: true };
          continue;
        }
        if (scope === 'other_series') {
          if (!fact.excludeDimension) continue;
          const others = m.series.filter(s => s.dimension !== fact.excludeDimension);
          if (others.length === 0 || others.length === m.series.length) continue;
          const allMatch = others.every(s => {
            if (fact.truncated !== undefined && s.truncated !== fact.truncated) return false;
            const res = computeSeriesStat(s, stat, range);
            if (!res.ok) return false;
            if (!unitsAndValuesMatch(res.value, isCountOrGapStat(stat) ? undefined : m.unit, fact.value, isCountOrGapStat(stat) ? undefined : fact.unit)) return false;
            return !parsedTime || Boolean(res.validTimes?.some(vt => timestampMatches(vt, parsedTime)));
          });
          if (allMatch) return { ok: true };
          continue;
        }
        if (fact.dimension === undefined && m.series.length > 1 && m.series.some(s => s.dimension !== null)) continue;
        for (const s of findMatchingSeries(m, fact.dimension)) {
          if (fact.truncated !== undefined && s.truncated !== fact.truncated) continue;
          const res = computeSeriesStat(s, stat, range);
          if (!res.ok) continue;
          if (!unitsAndValuesMatch(res.value, isCountOrGapStat(stat) ? undefined : m.unit, fact.value, isCountOrGapStat(stat) ? undefined : fact.unit)) continue;
          if (parsedTime && !res.validTimes?.some(vt => timestampMatches(vt, parsedTime))) continue;
          return { ok: true };
        }
      }
      return { ok: false, reason: 'METRIC_SUMMARY_MISMATCH' };
    }

    case 'alert_snapshot': {
      const snap = receipt.alerts;
      if (!snap) return { ok: false, reason: 'NOT_AN_ALERT_RECEIPT' };
      if (fact.resource !== undefined) {
        const wanted = normalizeResourceRef(fact.resource);
        if (!wanted) return { ok: false, reason: 'INVALID_RESOURCE' };
        if (snap.resourceScope && snap.resourceScope !== wanted) return { ok: false, reason: 'ALERT_SNAPSHOT_RESOURCE_MISMATCH' };
        if (!snap.resourceScope && snap.itemResourceScopes.size > 0 && !(snap.itemResourceScopes.size === 1 && snap.itemResourceScopes.has(wanted))) {
          return { ok: false, reason: 'ALERT_SNAPSHOT_SCOPE_MISMATCH' };
        }
      }
      if (fact.returnedCount !== snap.returnedCount) return { ok: false, reason: 'ALERT_RETURNED_COUNT_MISMATCH' };
      if (snap.partial && fact.partial !== true) return { ok: false, reason: 'ALERT_PARTIAL_MUST_BE_DECLARED' };
      if (snap.truncated && fact.truncated !== true) return { ok: false, reason: 'ALERT_TRUNCATED_MUST_BE_DECLARED' };
      if (fact.partial !== undefined && fact.partial !== snap.partial) return { ok: false, reason: 'ALERT_PARTIAL_MISMATCH' };
      if (fact.truncated !== undefined && fact.truncated !== snap.truncated) return { ok: false, reason: 'ALERT_TRUNCATED_MISMATCH' };
      if (fact.exactTotal !== undefined) {
        if (snap.partial || snap.truncated || snap.exactTotal === null) {
          if (fact.exactTotal !== null) return { ok: false, reason: 'ALERT_INCOMPLETE_CANNOT_ASSERT_TOTAL' };
        } else if (fact.exactTotal !== snap.exactTotal) return { ok: false, reason: 'ALERT_EXACT_TOTAL_MISMATCH' };
      }
      return { ok: true };
    }

    case 'alert_item': {
      const snap = receipt.alerts;
      if (!snap) return { ok: false, reason: 'NOT_AN_ALERT_RECEIPT' };
      const wantedIdStr = String(fact.alertId);
      const item = snap.items.find(i => String(i.id) === wantedIdStr || (i.numericId !== null && i.numericId === Number(fact.alertId)));
      if (!item) return { ok: false, reason: 'ALERT_ID_NOT_FOUND' };
      if (fact.resource !== undefined) {
        const wanted = normalizeResourceRef(fact.resource);
        const actualRes = item.resource ?? snap.resourceScope;
        if (!wanted || !actualRes || actualRes !== wanted) return { ok: false, reason: 'ALERT_ITEM_RESOURCE_MISMATCH' };
      }
      if (fact.status !== undefined && (!item.status || fact.status.trim().toLowerCase() !== item.status)) return { ok: false, reason: 'ALERT_STATUS_MISMATCH' };
      if (fact.severity !== undefined && (!item.severity || fact.severity.trim().toLowerCase() !== item.severity)) return { ok: false, reason: 'ALERT_SEVERITY_MISMATCH' };
      if (fact.threshold !== undefined && !item.thresholds.some(tv => approxEqual(tv, fact.threshold!))) return { ok: false, reason: 'ALERT_THRESHOLD_MISMATCH' };
      if (fact.startedAt !== undefined) {
        const parsed = parseExplicitTimestampMs(fact.startedAt);
        if (!parsed || item.startedAtMs === undefined || !timestampMatches(item.startedAtMs, parsed)) return { ok: false, reason: 'ALERT_STARTED_AT_MISMATCH' };
      }
      return { ok: true };
    }

    case 'mysql_activity_section': {
      const act = receipt.mysqlActivity;
      if (!act) {
        const hist = receipt.historicalLockSnapshot;
        if (!hist || fact.section !== 'lock_wait_chains') {
          return { ok: false, reason: 'NOT_A_MYSQL_ACTIVITY_RECEIPT' };
        }
        if (fact.sessionsTotal !== undefined || fact.sleepCount !== undefined || fact.queryCount !== undefined || fact.activeTransactionsCount !== undefined) {
          return { ok: false, reason: 'WRONG_FIELDS_FOR_LOCK_SECTION' };
        }
        if (fact.hasCycle !== undefined) return { ok: false, reason: 'HISTORICAL_LOCK_NO_CYCLE_FIELD' };
        if (fact.graphComplete !== undefined) return { ok: false, reason: 'HISTORICAL_LOCK_NO_GRAPH_COMPLETE_FIELD' };
        if (fact.degraded !== undefined) return { ok: false, reason: 'HISTORICAL_LOCK_NO_DEGRADED_FIELD' };
        if (fact.truncated !== undefined) return { ok: false, reason: 'HISTORICAL_LOCK_NO_TRUNCATED_FIELD' };
        if (fact.instanceId !== undefined) {
          const parsedInstanceId = typeof fact.instanceId === 'number'
            ? fact.instanceId
            : (/^\d+$/.test(fact.instanceId.trim()) ? Number(fact.instanceId.trim()) : Number.NaN);
          if (!Number.isSafeInteger(parsedInstanceId) || hist.instanceId === null || parsedInstanceId !== hist.instanceId) {
            return { ok: false, reason: 'MYSQL_INSTANCE_MISMATCH' };
          }
        }
        if (fact.resource !== undefined) {
          const wanted = normalizeResourceRef(fact.resource);
          if (!wanted || !hist.resourceKey || hist.resourceKey !== wanted) return { ok: false, reason: 'MYSQL_RESOURCE_MISMATCH' };
        }
        if (fact.observedAt !== undefined) {
          const parsed = parseExplicitTimestampMs(fact.observedAt);
          if (!parsed || hist.capturedAtMs === null || !timestampMatches(hist.capturedAtMs, parsed)) return { ok: false, reason: 'MYSQL_OBSERVED_AT_MISMATCH' };
        }
        if (fact.waitersCount !== undefined && (hist.waitingTransactions === null || fact.waitersCount !== hist.waitingTransactions)) {
          return { ok: false, reason: 'MYSQL_WAITERS_COUNT_MISMATCH' };
        }
        if (fact.waitEdgesCount !== undefined && (hist.waitEdges === null || fact.waitEdgesCount !== hist.waitEdges)) {
          return { ok: false, reason: 'MYSQL_WAIT_EDGES_COUNT_MISMATCH' };
        }
        if (fact.rootBlockerSessionId !== undefined && (!hist.rootBlockerSessionId || fact.rootBlockerSessionId !== hist.rootBlockerSessionId)) {
          return { ok: false, reason: 'MYSQL_ROOT_BLOCKER_MISMATCH' };
        }
        if (
          fact.waitersCount === undefined
          && fact.waitEdgesCount === undefined
          && fact.rootBlockerSessionId === undefined
          && fact.observedAt === undefined
        ) {
          return { ok: false, reason: 'HISTORICAL_LOCK_NEEDS_FIELD' };
        }
        return { ok: true };
      }
      if (fact.instanceId !== undefined) {
        const parsedInstanceId = typeof fact.instanceId === 'number'
          ? fact.instanceId
          : (/^\d+$/.test(fact.instanceId.trim()) ? Number(fact.instanceId.trim()) : Number.NaN);
        if (!Number.isSafeInteger(parsedInstanceId) || act.instanceId === null || parsedInstanceId !== act.instanceId) {
          return { ok: false, reason: 'MYSQL_INSTANCE_MISMATCH' };
        }
      }
      if (fact.resource !== undefined) {
        const wanted = normalizeResourceRef(fact.resource);
        if (!wanted || !act.resourceKey || act.resourceKey !== wanted) return { ok: false, reason: 'MYSQL_RESOURCE_MISMATCH' };
      }
      if (fact.observedAt !== undefined) {
        const parsed = parseExplicitTimestampMs(fact.observedAt);
        if (!parsed || act.observedAtMs === null || !timestampMatches(act.observedAtMs, parsed)) return { ok: false, reason: 'MYSQL_OBSERVED_AT_MISMATCH' };
      }
      const section = fact.section === 'session_states' ? 'sessions' : fact.section;
      if (section === 'sessions') {
        if (fact.activeTransactionsCount !== undefined || fact.waitersCount !== undefined || fact.waitEdgesCount !== undefined || fact.hasCycle !== undefined || fact.graphComplete !== undefined || fact.rootBlockerSessionId !== undefined) {
          return { ok: false, reason: 'WRONG_FIELDS_FOR_SESSIONS_SECTION' };
        }
        if (fact.truncated !== undefined && fact.truncated !== act.truncated) return { ok: false, reason: 'MYSQL_ACTIVITY_TRUNCATED_MISMATCH' };
        if (fact.degraded !== undefined && fact.degraded !== act.sessionsDegraded) return { ok: false, reason: 'MYSQL_SESSIONS_DEGRADED_MISMATCH' };
        if (act.sessionsDegraded) {
          if (fact.sessionsTotal !== undefined || fact.sleepCount !== undefined || fact.queryCount !== undefined) return { ok: false, reason: 'MYSQL_SESSIONS_DEGRADED_NO_COUNTS' };
          return fact.degraded === true ? { ok: true } : { ok: false, reason: 'MYSQL_SESSIONS_MUST_DECLARE_DEGRADED' };
        }
        if (fact.sessionsTotal !== undefined && fact.sessionsTotal !== act.sessionsTotal) return { ok: false, reason: 'MYSQL_SESSIONS_TOTAL_MISMATCH' };
        if (fact.sleepCount !== undefined && fact.sleepCount !== act.sleepCount) return { ok: false, reason: 'MYSQL_SLEEP_COUNT_MISMATCH' };
        if (fact.queryCount !== undefined && fact.queryCount !== act.queryCount) return { ok: false, reason: 'MYSQL_QUERY_COUNT_MISMATCH' };
        return { ok: true };
      }
      if (section === 'active_transactions') {
        if (fact.sessionsTotal !== undefined || fact.sleepCount !== undefined || fact.queryCount !== undefined || fact.waitersCount !== undefined || fact.waitEdgesCount !== undefined || fact.hasCycle !== undefined || fact.graphComplete !== undefined || fact.rootBlockerSessionId !== undefined) {
          return { ok: false, reason: 'WRONG_FIELDS_FOR_ACTIVE_TRX_SECTION' };
        }
        if (fact.truncated !== undefined && fact.truncated !== act.truncated) return { ok: false, reason: 'MYSQL_ACTIVITY_TRUNCATED_MISMATCH' };
        if (fact.degraded !== undefined && fact.degraded !== act.activeTrxDegraded) return { ok: false, reason: 'MYSQL_TRX_DEGRADED_MISMATCH' };
        if (act.activeTrxDegraded) {
          if (fact.activeTransactionsCount !== undefined) return { ok: false, reason: 'MYSQL_TRX_DEGRADED_NO_COUNT' };
          return fact.degraded === true ? { ok: true } : { ok: false, reason: 'MYSQL_TRX_MUST_DECLARE_DEGRADED' };
        }
        if (fact.activeTransactionsCount !== undefined && fact.activeTransactionsCount !== act.activeTrxCount) return { ok: false, reason: 'MYSQL_TRX_COUNT_MISMATCH' };
        return { ok: true };
      }
      if (fact.sessionsTotal !== undefined || fact.sleepCount !== undefined || fact.queryCount !== undefined || fact.activeTransactionsCount !== undefined) {
        return { ok: false, reason: 'WRONG_FIELDS_FOR_LOCK_SECTION' };
      }
      if (fact.truncated !== undefined && fact.truncated !== act.lockGraphTruncated) return { ok: false, reason: 'MYSQL_LOCK_TRUNCATED_MISMATCH' };
      if (fact.degraded !== undefined && fact.degraded !== act.lockGraphDegraded) return { ok: false, reason: 'MYSQL_LOCK_DEGRADED_MISMATCH' };
      if (fact.graphComplete !== undefined && fact.graphComplete !== act.graphComplete) return { ok: false, reason: 'MYSQL_LOCK_GRAPH_COMPLETE_MISMATCH' };
      if (act.lockGraphDegraded) {
        if (fact.waitersCount !== undefined || fact.waitEdgesCount !== undefined || fact.hasCycle !== undefined) return { ok: false, reason: 'MYSQL_LOCK_DEGRADED_NO_COUNTS' };
        return (fact.degraded === true || fact.graphComplete === false) ? { ok: true } : { ok: false, reason: 'MYSQL_LOCK_MUST_DECLARE_DEGRADED' };
      }
      if (fact.waitersCount !== undefined && fact.waitersCount !== act.waitersCount) return { ok: false, reason: 'MYSQL_WAITERS_COUNT_MISMATCH' };
      if (fact.waitEdgesCount !== undefined && fact.waitEdgesCount !== act.waitEdgesCount) return { ok: false, reason: 'MYSQL_WAIT_EDGES_COUNT_MISMATCH' };
      if (fact.hasCycle !== undefined && fact.hasCycle !== act.hasCycle) return { ok: false, reason: 'MYSQL_HAS_CYCLE_MISMATCH' };
      if (fact.rootBlockerSessionId !== undefined && !act.rootBlockerSessionIds.has(fact.rootBlockerSessionId)) return { ok: false, reason: 'MYSQL_ROOT_BLOCKER_MISMATCH' };
      return { ok: true };
    }

    case 'relation_set': {
      const rel = receipt.relations;
      if (!rel) return { ok: false, reason: 'NOT_A_RELATIONS_RECEIPT' };
      if (fact.resource !== undefined) {
        const wanted = normalizeResourceRef(fact.resource);
        if (!wanted || (rel.resourceKey && rel.resourceKey !== wanted)) return { ok: false, reason: 'RELATIONS_RESOURCE_MISMATCH' };
      }
      if (fact.count !== rel.count) return { ok: false, reason: 'RELATIONS_COUNT_MISMATCH' };
      if (fact.targetResources) {
        for (const tr of fact.targetResources) {
          const normalized = normalizeResourceRef(tr);
          if (!normalized || !rel.targetResources.has(normalized)) return { ok: false, reason: 'RELATIONS_TARGET_NOT_FOUND' };
        }
      }
      return { ok: true };
    }

    case 'evidence_gap': {
      switch (fact.gapType) {
        case 'degraded_section': {
          if (!receipt.mysqlActivity) return { ok: false, reason: 'GAP_DEGRADED_NOT_ACTIVITY' };
          if (fact.section) {
            const sec = fact.section === 'session_states' ? 'sessions' : fact.section;
            const isDeg = sec === 'sessions' ? receipt.mysqlActivity.sessionsDegraded : (sec === 'active_transactions' ? receipt.mysqlActivity.activeTrxDegraded : receipt.mysqlActivity.lockGraphDegraded);
            return isDeg ? { ok: true } : { ok: false, reason: 'GAP_SECTION_NOT_DEGRADED' };
          }
          return (receipt.mysqlActivity.degradedSections.size > 0 || receipt.mysqlActivity.truncated) ? { ok: true } : { ok: false, reason: 'GAP_NO_DEGRADED_SECTION' };
        }
        case 'partial_scope':
          return (
            receipt.partial
            || Boolean(receipt.alerts?.partial)
            || receipt.status === 'partial'
            || receipt.historicalLockSnapshot !== null
            || receipt.metrics.some(m => m.status === 'partial')
            || (receipt.metrics.length > 0 && receipt.metrics.every(m => m.isCatalogOnly))
            || (receipt.mysqlActivity !== null && (
              receipt.mysqlActivity.degradedSections.size > 0
              || receipt.mysqlActivity.truncated
              || receipt.mysqlActivity.lockGraphTruncated
            ))
          )
            ? { ok: true }
            : { ok: false, reason: 'GAP_NOT_PARTIAL' };
        case 'truncated':
          return (
            receipt.truncated
            || Boolean(receipt.alerts?.truncated)
            || Boolean(receipt.mysqlActivity?.truncated)
            || Boolean(receipt.mysqlActivity?.lockGraphTruncated)
            || receipt.metrics.some(m => m.series.some(s => s.truncated))
          )
            ? { ok: true } : { ok: false, reason: 'GAP_NOT_TRUNCATED' };
        case 'stale_metric':
          return receipt.metrics.some(m => m.status === 'stale' && (!fact.metricId || m.normalizedId === normalizeMetricId(fact.metricId)))
            ? { ok: true } : { ok: false, reason: 'GAP_NOT_STALE' };
        case 'empty_window': {
          if (receipt.status === 'empty') return { ok: true };
          const targetMetrics = fact.metricId
            ? findMatchingMetrics(receipt, fact.metricId, fact.resource)
            : receipt.metrics;
          if (targetMetrics.length === 0) return { ok: false, reason: 'GAP_NOT_EMPTY_WINDOW' };
          const hasEmptyOrUncovered = targetMetrics.some(m =>
            !m.isCatalogOnly && (m.series.length === 0 || m.series.some(seriesHasUncoveredWindowGap)),
          );
          return hasEmptyOrUncovered ? { ok: true } : { ok: false, reason: 'GAP_NOT_EMPTY_WINDOW' };
        }
        case 'catalog_only':
          return (receipt.metrics.length > 0 && receipt.metrics.every(m => m.isCatalogOnly)) ? { ok: true } : { ok: false, reason: 'GAP_NOT_CATALOG' };
        case 'missing_metric':
          if (fact.metricId) {
            if (receipt.metrics.some(m => m.normalizedId === normalizeMetricId(fact.metricId!) && !m.isCatalogOnly && m.status === 'available')) {
              return { ok: false, reason: 'GAP_METRIC_ACTUALLY_AVAILABLE' };
            }
            return { ok: true };
          }
          return (!receipt.hasStructuredTelemetry || receipt.metrics.length === 0 || receipt.metrics.every(m => m.isCatalogOnly || m.status !== 'available'))
            ? { ok: true }
            : { ok: false, reason: 'GAP_MISSING_METRIC_NEEDS_ID_OR_CATALOG' };
        case 'snapshot_window_mismatch':
          return (receipt.mysqlActivity !== null || receipt.observedTimestampsMs.size > 0)
            ? { ok: true }
            : { ok: false, reason: 'GAP_NO_SNAPSHOT_TIMESTAMP' };
        case 'unsupported':
          return (
            receipt.status === 'unsupported'
            || receipt.status === 'unavailable'
            || receipt.status === 'error'
            || !receipt.hasStructuredTelemetry
            || receipt.metrics.some(m => m.status === 'unsupported' || m.status === 'unavailable' || m.status === 'error')
            || (receipt.metrics.length > 0 && receipt.metrics.every(m => m.isCatalogOnly))
          )
            ? { ok: true }
            : { ok: false, reason: 'GAP_RECEIPT_IS_SUPPORTED' };
      }
      return { ok: false, reason: 'UNKNOWN_GAP_TYPE' };
    }

    case 'general_observation':
      return { ok: true };
  }
}

// ============================================================================
// Shared Per-Snapshot Selectors (Multi-Resource Conjunction-Aware — V1 & V2)
// ============================================================================

export function extractClauseTimeHintMs(clause: string, knownTimestamps: ReadonlySet<number>): Set<number> {
  const matched = new Set<number>();
  for (const m of clause.matchAll(/\b(\d{13})\b/g)) {
    const n = Number(m[1]);
    if (knownTimestamps.has(n)) matched.add(n);
  }
  for (const m of clause.matchAll(/(?:\d{4}-\d{2}-\d{2}[T ])?(\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?Z\b/gi)) {
    const hh = Number(m[1]), mm = Number(m[2]), ss = m[3] !== undefined ? Number(m[3]) : null;
    for (const ts of knownTimestamps) {
      const d = new Date(ts);
      if (d.getUTCHours() === hh && d.getUTCMinutes() === mm && (ss === null || d.getUTCSeconds() === ss)) matched.add(ts);
    }
  }
  return matched;
}

export function selectActivitySnapshotsForClause(
  clause: string,
  matchIdx: number,
  receipts: readonly ReceiptSnapshot[],
  sentenceResources: readonly ResourceMention[] = [],
  clauseOffsetInSentence = 0,
): { snapshots: MysqlActivityReceiptSnapshot[]; requireAll: boolean; missingRef: boolean } {
  const all = receipts.map(r => r.mysqlActivity).filter((a): a is MysqlActivityReceiptSnapshot => a !== null);
  if (all.length === 0) return { snapshots: [], requireAll: false, missingRef: false };
  const { refs, isConjunction } = resolveScopedResourceRefs(clause, matchIdx, sentenceResources, clauseOffsetInSentence);
  const instRefs = refs.filter(r => r.startsWith('instance:'));
  const collective = /(?:两台|多台|全部|所有|各(?:台)?)\s*(?:实例|节点|库)/.test(clause);
  let scoped = all;
  if (!collective && instRefs.length > 0) {
    const picked = new Set<MysqlActivityReceiptSnapshot>();
    for (const ref of instRefs) {
      const byRes = all.filter(a => a.resourceKey === ref);
      if (byRes.length > 0) { byRes.forEach(a => picked.add(a)); continue; }
      const unscoped = all.filter(a => a.resourceKey === null);
      if (unscoped.length > 0) { unscoped.forEach(a => picked.add(a)); continue; }
      // Deny by default: mentioned instance has NO MySQL activity receipt covering it (W2R2-P1-3)
      return { snapshots: [], requireAll: true, missingRef: true };
    }
    scoped = [...picked];
  }
  const allObsMs = new Set(scoped.map(a => a.observedAtMs).filter((t): t is number => t !== null));
  const timeHits = extractClauseTimeHintMs(clause, allObsMs);
  if (timeHits.size > 0) {
    const byTime = scoped.filter(a => a.observedAtMs !== null && timeHits.has(a.observedAtMs));
    if (byTime.length > 0) scoped = byTime;
  }
  return { snapshots: scoped, requireAll: collective || isConjunction || instRefs.length > 1, missingRef: false };
}

export function selectAlertSnapshotsForClause(
  clause: string,
  matchIdx: number,
  receipts: readonly ReceiptSnapshot[],
  sentenceResources: readonly ResourceMention[] = [],
  clauseOffsetInSentence = 0,
): { snapshots: AlertReceiptSnapshot[]; requireAll: boolean; missingRef: boolean } {
  const all = receipts.map(r => r.alerts).filter((a): a is AlertReceiptSnapshot => a !== null);
  if (all.length === 0) return { snapshots: [], requireAll: false, missingRef: false };
  const { refs, isConjunction } = resolveScopedResourceRefs(clause, matchIdx, sentenceResources, clauseOffsetInSentence);
  if (refs.length > 0) {
    const picked = new Set<AlertReceiptSnapshot>();
    for (const ref of refs) {
      const exact = all.filter(a => a.resourceScope === ref);
      if (exact.length > 0) { exact.forEach(a => picked.add(a)); continue; }
      const byItem = all.filter(a => a.resourceScope === null && a.itemResourceScopes.has(ref));
      if (byItem.length > 0) { byItem.forEach(a => picked.add(a)); continue; }
      const unscoped = all.filter(a => a.resourceScope === null);
      if (unscoped.length > 0) { unscoped.forEach(a => picked.add(a)); continue; }
      // Deny by default: mentioned resource has NO alert receipt covering it (W2R2-P1-3)
      return { snapshots: [], requireAll: true, missingRef: true };
    }
    if (picked.size > 0) return { snapshots: [...picked], requireAll: isConjunction || refs.length > 1, missingRef: false };
  }
  return { snapshots: all, requireAll: isConjunction, missingRef: false };
}

export function selectRelationsForClause(
  clause: string,
  matchIdx: number,
  receipts: readonly ReceiptSnapshot[],
  sentenceResources: readonly ResourceMention[] = [],
  clauseOffsetInSentence = 0,
): { snapshots: RelationsReceiptSnapshot[]; requireAll: boolean; missingRef: boolean } {
  const all = receipts.map(r => r.relations).filter((r): r is RelationsReceiptSnapshot => r !== null);
  if (all.length === 0) return { snapshots: [], requireAll: false, missingRef: false };
  const { refs, isConjunction } = resolveScopedResourceRefs(clause, matchIdx, sentenceResources, clauseOffsetInSentence);
  if (refs.length > 0) {
    const picked = new Set<RelationsReceiptSnapshot>();
    for (const ref of refs) {
      const byRes = all.filter(r => r.resourceKey === ref);
      if (byRes.length > 0) { byRes.forEach(r => picked.add(r)); continue; }
      if (!isConjunction && refs.length === 1) {
        const byTarget = all.filter(r => r.targetResources.has(ref));
        if (byTarget.length > 0) { byTarget.forEach(r => picked.add(r)); continue; }
      }
      const unscoped = all.filter(r => r.resourceKey === null);
      if (unscoped.length > 0) { unscoped.forEach(r => picked.add(r)); continue; }
      // Deny by default: mentioned resource has NO relations receipt covering it (W2R2-P1-3)
      return { snapshots: [], requireAll: true, missingRef: true };
    }
    if (picked.size > 0) return { snapshots: [...picked], requireAll: isConjunction || refs.length > 1, missingRef: false };
  }
  return { snapshots: all, requireAll: isConjunction, missingRef: false };
}

// ============================================================================
// Fact-Anchored V2 Narrative Red-Line Guardrail (Closes W2-P1-1 / P1-3 / P1-4)
// ============================================================================

const SENTENCE_SPLIT = /[。\n!?！？]+/;
const CLAUSE_SPLIT = /[，。；;\n!?！？]+/;
const FAULT_CONJUNCT_SPLIT = /(?:并且|而且|但是|同时|然而|不过|(?<!不)但|(?<!尚)且|并(?!非|不是)|而(?!非|不是)|(?=(?:也|亦|均)(?:没有|无|未|不存在|不是|并非)))/;
// Evidenced root-cause phrases ("根因为", "故障原因为") are ALLOWED in V2 when backed by verified facts (W2-P1-3).
const UNVERIFIED_RECOVERY_AUTHORITY_RE = /(?:已确认.*(?:健康|正常|恢复)|已恢复正常|问题已彻底解决|根因已(?:彻底|永久)?消除|可自动关闭)/;
const NEGATION_PREFIX_RE = /(?:不能|无法|不可|不得|未(?:能|证实|验证|确认)?|尚待|并非|不是|不代表|不意味|不等同于?|不等于|不足以|禁止|拒绝|切勿|不应|无权|不构成|仍需|尚不能|不判定|不确认|不宣称|不验证|不证明)/;

const ALERT_ID_CLAIM_RE = /(?:(?:活跃|活动|已确认(?:的)?|HertzBeat\s*)?(?:告警|alert)(?:事件|记录|条目)?(?:(?:编号|号|ID)\s*(?:[:=：]|为|是)?|\s*[:：]\s*(?=[#iI编]))?)\s*(?:(?:[(（][^()（）\d]{0,24}(?:(?:id|ID|编号|号)\s*(?:[:=：]|为|是)?\s*|#)|[(（]\s*)|(?:(?:id|ID|编号|号)\s*(?:[:=：]|为|是)?\s*|#)?)(?<!\d)(\d+)(?!\d|\s*(?:条|个|次|%|[-/:]|count\b|ms\b|s\b|秒|分钟|小时|天))/gi;
const ALERT_ID_PREFIX_RE = /(?<!\d)(\d+)\s*号\s*(?:活跃|活动|已确认(?:的)?)?告警/gi;
const ALERT_ID_KEY_RE = /\balert_?id\s*(?:[:=：]|为|是)?\s*(\d+)(?!\d)/gi;
const PROJECTION_META_KV_RE = /\b(inputPoints|validPoints|nullPoints|outputPoints|maxGapMs|leadingGapMs|trailingGapMs|receiptPointCount|previewPointCount)\s*(?:[:=：]|为|是)\s*(\d+(?:\.\d+)?)(?:\s*(?:ms|毫秒|个|条))?(?!\d)/gi;
const DURATION_SPAN_RE = /(\d+(?:\.\d+)?)\s*(ms|毫秒|seconds?|secs?|s|秒|minutes?|mins?|min|分钟)(?![a-zA-Z0-9_])/gi;
const BYTE_SPAN_RE = /(\d+(?:\.\d+)?)\s*(TiB|GiB|MiB|KiB|TB|GB|MB|KB|By|bytes|B)(?![a-zA-Z0-9_])/gi;

function byteTokenToBytes(val: number, unit: string): number[] {
  const u = unit.toLowerCase();
  if (u === 'b' || u === 'by' || u === 'bytes') return [val];
  if (u === 'kib') return [val * 1024];
  if (u === 'mib') return [val * 1024 ** 2];
  if (u === 'gib') return [val * 1024 ** 3];
  if (u === 'tib') return [val * 1024 ** 4];
  if (u === 'kb') return [val * 1000, val * 1024];
  if (u === 'mb') return [val * 1000 ** 2, val * 1024 ** 2];
  if (u === 'gb') return [val * 1000 ** 3, val * 1024 ** 3];
  if (u === 'tb') return [val * 1000 ** 4, val * 1024 ** 4];
  return [val];
}

function durationTokenToMs(val: number, unit: string): number {
  const u = unit.toLowerCase();
  if (u === 'ms' || u === '毫秒') return val;
  if (u.startsWith('min') || u === '分钟') return val * 60_000;
  return val * 1000;
}

export function diagnoseV2NarrativeGuardrails(
  text: string,
  verifiedFacts: readonly StructuredFact[],
  citedReceipts: readonly ReceiptSnapshot[],
): string | null {
  const allKnownTimestamps = new Set<number>();
  const allKnownResources = new Set<string>();
  const allAlertIds = new Set<number>();
  const alertResourcesById = new Map<number, Set<string>>();
  const allAlertThresholds = new Set<number>();
  const projectionMetaValues = new Map<string, Set<number>>();
  const knownNumbers = new Set<number>();
  const staleMetricNumbers = new Set<number>();
  const observedDurationsMs: number[] = [];
  const observedBytes: number[] = [];
  const observedPointCounts = new Set<number>();
  const observedFaultFlags = new Set<'timeout' | 'deadlock' | 'oom'>();
  const knownRootBlockers = new Set<string>();
  const knownDomains = new Set<'cpu' | 'memory' | 'disk' | 'slow' | 'qps' | 'latency'>();
  const dimAllowedValues = new Map<string, Set<number>>();
  const historicalLockSnapshots: HistoricalLockSnapshot[] = [];
  const retestReceipts: RetestReceiptSnapshot[] = [];
  let hasAvailableMetric = false;
  let hasStaleMetric = false;

  const addDimVal = (dim: string, val: number) => {
    const s = dimAllowedValues.get(dim) ?? new Set<number>();
    s.add(val);
    dimAllowedValues.set(dim, s);
  };

  for (const r of citedReceipts) {
    for (const ts of r.observedTimestampsMs) allKnownTimestamps.add(ts);
    for (const rk of r.resourceKeys) allKnownResources.add(rk);
    for (const d of r.observedDurationsMs) observedDurationsMs.push(d);
    for (const f of r.observedFaultFlags) observedFaultFlags.add(f);
    for (const b of r.historicalRootBlockers) knownRootBlockers.add(b);
    for (const cn of r.catalogNumbers) knownNumbers.add(cn);

    if (r.historicalLockSnapshot) {
      const h = r.historicalLockSnapshot;
      historicalLockSnapshots.push(h);
      if (h.waitingTransactions !== null) knownNumbers.add(h.waitingTransactions);
      if (h.waitEdges !== null) knownNumbers.add(h.waitEdges);
      if (h.rootBlockerSessionId) knownRootBlockers.add(h.rootBlockerSessionId);
    }
    if (r.retestReceipt) {
      const rr = r.retestReceipt;
      retestReceipts.push(rr);
      if (rr.connections !== null) knownNumbers.add(rr.connections);
      if (rr.waitingTransactions !== null) knownNumbers.add(rr.waitingTransactions);
      if (rr.activeAlerts !== null) knownNumbers.add(rr.activeAlerts);
    }

    if (r.alerts) {
      knownNumbers.add(r.alerts.returnedCount);
      if (r.alerts.exactTotal !== null) knownNumbers.add(r.alerts.exactTotal);
      for (const item of r.alerts.items) {
        if (item.numericId !== null) {
          allAlertIds.add(item.numericId);
          knownNumbers.add(item.numericId);
          if (item.resource) {
            const set = alertResourcesById.get(item.numericId) ?? new Set<string>();
            set.add(item.resource);
            alertResourcesById.set(item.numericId, set);
          }
        }
        for (const tv of item.thresholds) { allAlertThresholds.add(tv); knownNumbers.add(tv); }
      }
    }
    if (r.mysqlActivity) {
      const a = r.mysqlActivity;
      for (const b of a.rootBlockerSessionIds) knownRootBlockers.add(b);
      for (const n of [a.sessionsTotal, a.sleepCount, a.queryCount, a.activeTrxCount, a.waitersCount, a.waitEdgesCount, ...a.safeActivityNumbers]) {
        if (n !== null && Number.isFinite(n)) knownNumbers.add(n);
      }
    }
    if (r.relations) knownNumbers.add(r.relations.count);

    for (const m of r.metrics) {
      const mid = m.normalizedId;
      if (mid.includes('cpu')) knownDomains.add('cpu');
      if (mid.includes('mem') || mid.includes('swap')) knownDomains.add('memory');
      if (mid.includes('disk') || mid.includes('filesystem')) knownDomains.add('disk');
      if (mid.includes('slow')) knownDomains.add('slow');
      if (mid.includes('qps') || mid.includes('queries_per_sec')) knownDomains.add('qps');
      if (mid.includes('latency') || mid.includes('duration')) knownDomains.add('latency');
      if (m.status === 'stale') {
        hasStaleMetric = true;
        // Keep stale last-success values isolated from `knownNumbers` so they are ONLY accepted
        // in sentences that explicitly disclose staleness/expiration (AGENTS.md §8 — W2R2-P1-4).
        for (const s of m.series) {
          for (const pt of s.points) {
            if (pt.value !== null && Number.isFinite(pt.value)) staleMetricNumbers.add(pt.value);
          }
        }
        continue;
      }
      if (m.isCatalogOnly || m.status === 'unavailable' || m.status === 'unsupported' || m.status === 'error') {
        knownNumbers.add(r.metrics.length);
        continue;
      }
      hasAvailableMetric = true;
      const mUnitFam = m.unit ? normalizeUnitFamily(m.unit) : null;
      knownNumbers.add(m.series.length);
      if (m.series.length > 1) knownNumbers.add(m.series.length - 1);
      let totalPts = 0;
      for (const s of m.series) {
        if (s.windowFrom !== undefined && s.windowTo !== undefined && s.windowTo > s.windowFrom) {
          observedDurationsMs.push(s.windowTo - s.windowFrom);
        }
        if (!s.truncated) { knownNumbers.add(s.points.length); observedPointCounts.add(s.points.length); }
        totalPts += s.points.length;
        for (const pt of s.points) {
          if (pt.value !== null && Number.isFinite(pt.value)) {
            knownNumbers.add(pt.value);
            if (mUnitFam?.family === 'bytes') observedBytes.push(pt.value * mUnitFam.factor);
            if (mUnitFam?.family === 'duration') observedDurationsMs.push(pt.value * mUnitFam.factor);
            if (s.dimension) addDimVal(s.dimension, pt.value);
          }
        }
        const ps = s.projectionSummary;
        if (!ps) continue;
        for (const [k, v] of Object.entries(ps)) {
          if (typeof v === 'number' && Number.isFinite(v)) {
            const set = projectionMetaValues.get(k) ?? new Set<number>();
            set.add(v);
            projectionMetaValues.set(k, set);
            knownNumbers.add(v);
            if (k === 'inputPoints' || k === 'validPoints' || k === 'outputPoints' || k === 'receiptPointCount' || k === 'previewPointCount') {
              observedPointCounts.add(v);
            }
            if ((k === 'maxGapMs' || k === 'leadingGapMs' || k === 'trailingGapMs') && v > 0) {
              observedDurationsMs.push(v);
            }
          }
        }
        for (const pp of [ps.peak, ps.trough, ps.latest]) {
          if (pp && Number.isFinite(pp.value)) {
            knownNumbers.add(pp.value);
            if (mUnitFam?.family === 'bytes') observedBytes.push(pp.value * mUnitFam.factor);
            if (mUnitFam?.family === 'duration') observedDurationsMs.push(pp.value * mUnitFam.factor);
            if (s.dimension) addDimVal(s.dimension, pp.value);
          }
        }
      }
      if (totalPts > 0 && m.series.every(s => !s.truncated)) { knownNumbers.add(totalPts); observedPointCounts.add(totalPts); }
    }
  }

  // Bind verifiedFacts directly into allowed value/dimension/point-count pools (no more `void verifiedFacts`!)
  for (const f of verifiedFacts) {
    if (f.kind === 'metric_point' && f.value !== null) {
      knownNumbers.add(f.value);
      if (f.dimension) addDimVal(f.dimension, f.value);
    } else if (f.kind === 'metric_summary') {
      knownNumbers.add(f.value);
      const st = canonicalStat(f.stat);
      if (st === 'point_count' || st === 'input_points' || st === 'valid_points' || st === 'output_points' || st === 'receipt_point_count' || st === 'preview_point_count') {
        observedPointCounts.add(f.value);
      }
      if ((st === 'max_gap_ms' || st === 'trailing_gap_ms') && f.value > 0) {
        observedDurationsMs.push(f.value);
      }
      if (f.dimension && !isCountOrGapStat(st)) addDimVal(f.dimension, f.value);
    } else if (f.kind === 'alert_snapshot') {
      knownNumbers.add(f.returnedCount);
      if (typeof f.exactTotal === 'number') knownNumbers.add(f.exactTotal);
    } else if (f.kind === 'relation_set') {
      knownNumbers.add(f.count);
    }
  }

  // Exact positive timestamp deltas -> observedDurationsMs (grounds adjacent steps AND full span without truncating tail! — W2R2-P1-4)
  if (allKnownTimestamps.size >= 2) {
    const allSortedTs = [...allKnownTimestamps].sort((a, b) => a - b);
    const fullSpan = allSortedTs[allSortedTs.length - 1] - allSortedTs[0];
    if (fullSpan > 0 && fullSpan <= 86_400_000) observedDurationsMs.push(fullSpan);
    for (let i = 1; i < allSortedTs.length; i++) {
      const step = allSortedTs[i] - allSortedTs[i - 1];
      if (step > 0 && step <= 86_400_000) observedDurationsMs.push(step);
    }
    const sampledTs = allSortedTs.length <= 32
      ? allSortedTs
      : [...allSortedTs.slice(0, 16), ...allSortedTs.slice(-16)];
    for (let i = 0; i < sampledTs.length; i++) {
      for (let j = i + 1; j < sampledTs.length; j++) {
        const diff = sampledTs[j] - sampledTs[i];
        if (diff > 0 && diff <= 86_400_000) observedDurationsMs.push(diff);
      }
    }
  }

  // 1. Every explicit 13-digit epoch-ms timestamp MUST appear in cited receipts
  for (const m of text.matchAll(/(?<!\d)(\d{13})(?!\d)/g)) {
    const n = Number(m[1]);
    if (isEpochMsTimestamp(n) && !allKnownTimestamps.has(n)) return `UNGROUNDED_TIMESTAMP(${m[1]})`;
  }

  // 2. Every explicit resource mention MUST exist in cited receipts when receipts declare resources
  if (allKnownResources.size > 0) {
    for (const rm of extractResourceMentions(text)) {
      if (!allKnownResources.has(rm.ref)) return `UNGROUNDED_RESOURCE(${rm.ref})`;
    }
  }

  // 3. Projection metadata KV anti-contradiction
  const verifiedProjSpans: Array<{ start: number; end: number }> = [];
  for (const m of text.matchAll(new RegExp(PROJECTION_META_KV_RE.source, 'gi'))) {
    const observed = projectionMetaValues.get(m[1]);
    if (!observed || !observed.has(Number(m[2]))) return `PROJECTION_META_MISMATCH(${m[1]}=${m[2]})`;
    verifiedProjSpans.push({ start: m.index ?? 0, end: (m.index ?? 0) + m[0].length });
  }
  void verifiedProjSpans;

  const sentences = text.split(SENTENCE_SPLIT).map(s => s.trim()).filter(Boolean);
  for (const sentence of sentences) {
    const clauses = sentence.split(CLAUSE_SPLIT).map(c => c.trim()).filter(Boolean);
    const sentenceHasAlert = /(?:告警|alert)/i.test(sentence);
    const sentenceResMentions = extractResourceMentions(sentence);
    let activeSubRange: { fSec: number; tSec: number } | null = null;
    let sentenceOffset = 0;

    for (const clause of clauses) {
      const foundOffset = sentence.indexOf(clause, sentenceOffset);
      const clauseOffset = foundOffset >= 0 ? foundOffset : sentenceOffset;
      sentenceOffset = clauseOffset + clause.length;

      // 4. Unverified health / recovery / auto-close authority red line
      if (UNVERIFIED_RECOVERY_AUTHORITY_RE.test(clause) && !NEGATION_PREFIX_RE.test(clause)) return 'UNVERIFIED_RECOVERY_AUTHORITY';

      const verifiedSlotSpans: Array<{ start: number; end: number }> = [];
      const markVerifiedSpan = (m: RegExpMatchArray) => {
        const start = m.index ?? 0;
        verifiedSlotSpans.push({ start, end: start + m[0].length });
      };

      // 4b. Stale metric anti-masking (forbid claiming status=available / 实时指标正常 when only stale metrics exist — W2-P1-1 V2_5)
      if (hasStaleMetric && !hasAvailableMetric && !NEGATION_PREFIX_RE.test(clause)) {
        if (/(?:\bstatus\s*=\s*available\b|(?:实时)?指标(?:正常|可用))/i.test(clause)) return 'STALE_METRIC_MASKED_AS_AVAILABLE';
      }

      // 5. ALWAYS verify Alert IDs, thresholds, and alert counts/zero-alert claims (NEVER skip when no alert receipt was cited! — W2-P1-1 V2_4 & W2-P1-4)
      const alertIdMatches = [
        ...clause.matchAll(new RegExp(ALERT_ID_CLAIM_RE.source, 'gi')),
        ...clause.matchAll(new RegExp(ALERT_ID_PREFIX_RE.source, 'gi')),
        ...clause.matchAll(new RegExp(ALERT_ID_KEY_RE.source, 'gi')),
      ];
      for (const m of alertIdMatches) {
        const aid = Number(m[1]);
        if (aid === 0 && !/(?:id|编号|号|#)/i.test(m[0])) continue;
        if (!Number.isSafeInteger(aid) || !allAlertIds.has(aid)) return `ALERT_ID_NOT_IN_CITED_RECEIPTS(alertId=${m[1]})`;
        const boundRes = alertResourcesById.get(aid);
        if (boundRes && boundRes.size > 0) {
          const mStart = m.index ?? 0, mEnd = mStart + m[0].length;
          const localRes = extractResourceMentions(clause);
          const trailingParen = localRes.find(rm => rm.index >= mEnd && /^\s*[(（][^()（）]{0,16}$/.test(clause.slice(mEnd, rm.index)));
          const prevRes = [...localRes].reverse().find(rm => rm.end <= mStart);
          const chosen = trailingParen?.ref ?? prevRes?.ref ?? (localRes.length === 1 ? localRes[0].ref : (localRes.length === 0 && sentenceResMentions.length === 1 ? sentenceResMentions[0].ref : null));
          if (chosen && !boundRes.has(chosen)) return `ALERT_RESOURCE_MISMATCH(alertId=${aid},resource=${chosen})`;
        }
        markVerifiedSpan(m);
      }
      for (const m of clause.matchAll(new RegExp(THRESHOLD_TEXT_RE.source, 'gi'))) {
        if (/(?:无|没有|未返回|缺少|无法)/.test(clause.slice(0, m.index ?? 0))) continue;
        const tv = Number(m[1]);
        if (Number.isFinite(tv) && ![...allAlertThresholds].some(obs => approxEqual(obs, tv))) return `ALERT_THRESHOLD_NOT_IN_CITED_RECEIPTS(threshold=${m[1]})`;
        markVerifiedSpan(m);
      }

      const sentenceDisclosesStale = /(?:\bstale\b|过期|陈旧|滞后|非实时|历史缓存|最后(?:成功|采样)值)/i.test(sentence)
        && !/(?:\bstatus\s*=\s*available\b|(?:实时)?指标(?:正常|可用))/i.test(sentence);
      const clauseHasRetestContext = /(?:复测|retest)/i.test(clause)
        || (/(?:复测|retest)/i.test(sentence) && retestReceipts.some(rr =>
          rr.observedAtMs !== null && extractClauseTimeHintMs(clause, new Set([rr.observedAtMs])).size > 0,
        ));

      const verifyAlertTotalFor = (idx: number, val: number): boolean => {
        const { snapshots, requireAll, missingRef } = selectAlertSnapshotsForClause(clause, idx, citedReceipts, sentenceResMentions, clauseOffset);
        if (missingRef) return false;
        if (snapshots.length === 0) {
          if (clauseHasRetestContext && retestReceipts.some(rr => rr.activeAlerts === val)) return true;
          return false;
        }
        if (snapshots.some(s => s.partial || s.truncated || s.exactTotal === null)) return false;
        return (requireAll || val === 0) ? snapshots.every(s => s.exactTotal === val) : snapshots.some(s => s.exactTotal === val);
      };
      const verifyAlertReturnedFor = (idx: number, val: number): boolean => {
        const { snapshots, requireAll, missingRef } = selectAlertSnapshotsForClause(clause, idx, citedReceipts, sentenceResMentions, clauseOffset);
        if (missingRef) return false;
        if (snapshots.length === 0) {
          if (clauseHasRetestContext && retestReceipts.some(rr => rr.activeAlerts === val)) return true;
          return false;
        }
        return requireAll ? snapshots.every(s => s.returnedCount === val) : snapshots.some(s => s.returnedCount === val);
      };
      for (const m of clause.matchAll(/(?:已确认(?:的)?)?(?:活跃|活动)?告警(?:总数|总计|数量|数)\s*(?:为|是|:|：|=)\s*(\d+)\s*条?/gi)) {
        if (!verifyAlertTotalFor(m.index ?? 0, Number(m[1]))) return `ALERT_TOTAL_MISMATCH(${m[0]})`;
        markVerifiedSpan(m);
      }
      if (sentenceHasAlert) {
        for (const m of clause.matchAll(/(?<![A-Za-z0-9_])total\s*(?:=|为|是|:|：)\s*(\d+)(?!\d)/gi)) {
          if (!verifyAlertTotalFor(m.index ?? 0, Number(m[1]))) return `ALERT_TOTAL_MISMATCH(${m[0]})`;
          markVerifiedSpan(m);
        }
      }
      for (const m of clause.matchAll(/(?:(?<!\d)(\d+)\s*条\s*(?:已确认(?:的)?)?(?:[A-Za-z]+级|[“"「][^”"」]{1,20}[”"」])?(?:活跃|活动)?告警|(?:已确认(?:的)?)?(?:活跃|活动)?告警(?:列表)?\s*(?:为|是|:|：|=)?\s*(\d+)\s*条|(?:活跃|活动)告警(?:列表)?\s*(?:为|是|:|：|=)?\s*(0)(?!\d))/gi)) {
        const idx = m.index ?? 0;
        const prefix = clause.slice(0, idx);
        if (/(?:并非|不是|不代表|不意味|不得(?:视为|当作)|不能(?:视为|当作)|是否|不能凭|仅凭)/.test(prefix)) continue;
        const val = Number(m[1] ?? m[2] ?? m[3]);
        const isRet = /返回\s*$/.test(prefix);
        if (val === 0) { if (isRet ? !verifyAlertReturnedFor(idx, 0) : !verifyAlertTotalFor(idx, 0)) return `ALERT_COUNT_MISMATCH(${m[0]})`; }
        else if (isRet ? !verifyAlertReturnedFor(idx, val) : (!verifyAlertTotalFor(idx, val) && !verifyAlertReturnedFor(idx, val))) return `ALERT_COUNT_MISMATCH(${m[0]})`;
        markVerifiedSpan(m);
      }
      for (const m of clause.matchAll(/(?:(?:无|没有|未触发|未发现|未见)(?:任何)?(?:已确认(?:的)?)?(?:活跃|活动)告警(?!\s*(?:历史|记录|规则|阈值|定义|配置|恢复|关闭|事件))|\balerts\s*(?:为空|=\s*\[\s*\]))/gi)) {
        const idx = m.index ?? 0;
        if (/(?:并非|不是|不代表|不意味|不能凭|仅凭|是否|无法确认|不能确认)/.test(clause.slice(0, idx))) continue;
        if (!verifyAlertTotalFor(idx, 0)) return `EMPTY_ALERTS_NOT_VERIFIED(${m[0]})`;
      }

      // 6. Relations anti-contradiction (conjunction-aware)
      const EMPTY_REL_RE = /(?:\brelations(?:\.length)?\s*(?:=|为|是|:|：)?\s*(?:\[\s*\]|空|为空|0\b)|(?:上下游|资源|关联|拓扑){1,2}关系(?:查询|列表|结果)?\s*(?:返回|为|是)?\s*(?:空|为空|\[\s*\]|0\s*条)|(?:无|没有|未查到|未查询到|未返回|未发现|未见)(?:任何)?(?:上下游|有效|关联|资源|拓扑){1,2}关系(?:记录|证据)?(?![\s]*(?:或|和|与|及|指标|定义|规则|阈值))|(?:无|没有)(?:任何)?关联资源)/i;
      const emptyRel = EMPTY_REL_RE.exec(clause);
      if (emptyRel && !/(?:并非|不是|不代表|是否|无法确认|不能确认)/.test(clause.slice(0, emptyRel.index))) {
        const { snapshots } = selectRelationsForClause(clause, emptyRel.index, citedReceipts, sentenceResMentions, clauseOffset);
        if (snapshots.length === 0 || snapshots.some(r => r.count > 0)) return `EMPTY_RELATIONS_NOT_IN_CITED_RECEIPTS(${emptyRel[0]})`;
        markVerifiedSpan(emptyRel);
      }
      for (const m of clause.matchAll(/(?:(?:返回|共(?:有)?|存在|有)\s*(\d+)\s*条\s*(?:上下游|有效|关联|资源|拓扑)?(?<!锁等待|等待|阻塞|因果)关系|(?:上下游|有效|关联|资源|拓扑)?(?<!锁等待|等待|阻塞|因果)关系(?:总数|数量|数)\s*(?:为|是|:|：|=)\s*(\d+)\s*条?)/gi)) {
        const val = Number(m[1] ?? m[2]);
        const { snapshots, requireAll } = selectRelationsForClause(clause, m.index ?? 0, citedReceipts, sentenceResMentions, clauseOffset);
        if (snapshots.length === 0 || (requireAll ? !snapshots.every(r => r.count === val) : !snapshots.some(r => r.count === val))) return `RELATIONS_COUNT_MISMATCH(${m[0]})`;
        markVerifiedSpan(m);
      }

      // 7. ALWAYS verify MySQL live activity anti-masking, root-blocker & slot anti-contradiction
      // (NEVER skip when no mysql_activity receipt was cited — blocks uncited lock/session/root-blocker lies!)
      {
        const isAntiConflation = (idx: number) => /(?:不得|不能|不应|不可|切勿|不要|严禁|并非|不是)(?:将|把)[^，。；\n]{0,28}(?:等同于|视为|当作|当成|混淆为|误判为|混为)\s*$/.test(clause.slice(0, idx));
        const hasHistoricalLockMatch = (kind: 'edges' | 'waiters' | 'active', val?: number): boolean => {
          if (historicalLockSnapshots.length === 0) return false;
          if (kind === 'active') return historicalLockSnapshots.some(h => h.hasActiveLockWait);
          if (kind === 'edges') return val !== undefined && val > 0 && historicalLockSnapshots.some(h => h.waitEdges === val);
          return val !== undefined && val > 0 && historicalLockSnapshots.some(h => h.waitingTransactions === val);
        };
        // Root blocker fabrication guard (W2-P1-1 V2_6 + W2R2-P1-4 skip Sleep/Query modifiers & field-name labels)
        const rbMatch = /(?:根阻塞者|root_blocker(?:_session_id)?)\s*(?:为|是|:|：|=)?\s*(?:(?:Sleep|Query|RUNNING|IDLE|空闲|活跃)\s+)?(?:(?:session_id|trx_id|session|会话|事务)\s*(?:为|是|:|：|=)?\s*)*([a-zA-Z][a-zA-Z0-9_-]{1,31})/i.exec(clause);
        if (rbMatch && !/^(?:session_id|trx_id)$/i.test(rbMatch[1]) && !/(?:无|没有|为空|未返回|未见|并非|不是)/.test(clause.slice(0, rbMatch.index))) {
          const { snapshots, missingRef } = selectActivitySnapshotsForClause(clause, rbMatch.index, citedReceipts, sentenceResMentions, clauseOffset);
          if (missingRef) return `MYSQL_ROOT_BLOCKER_MISSING_RECEIPT(${rbMatch[1]})`;
          if ((snapshots.length === 0 || snapshots.every(s => !s.hasActiveLockWait)) && !hasHistoricalLockMatch('active') && knownRootBlockers.size === 0) return `MYSQL_ROOT_BLOCKER_UNOBSERVED(${rbMatch[1]})`;
          if (knownRootBlockers.size > 0 && !knownRootBlockers.has(rbMatch[1])) return `MYSQL_ROOT_BLOCKER_MISMATCH(${rbMatch[1]})`;
        }
        for (const m of clause.matchAll(/(?:(\d+)\s*条(?:等待边|等待链|阻塞关系|阻塞链|锁等待链|等待关系)|(?:等待边|等待链|阻塞关系|阻塞链|锁等待链|等待关系)(?:数|总数|数量)?\s*(?:为|是|:|：|=|有|仅(?:有)?|共(?:有)?)?\s*(\d+)\s*条?)/g)) {
          const idx = m.index ?? 0;
          if (isAntiConflation(idx)) continue;
          const val = Number(m[1] ?? m[2]);
          const { snapshots, requireAll, missingRef } = selectActivitySnapshotsForClause(clause, idx, citedReceipts, sentenceResMentions, clauseOffset);
          if (missingRef) return `MYSQL_WAIT_EDGES_MISSING_RECEIPT(${m[0]})`;
          const liveOk = snapshots.length > 0
            && !(val === 0 && snapshots.some(s => s.lockGraphDegraded || s.hasActiveLockWait))
            && (requireAll ? snapshots.every(s => !s.lockGraphDegraded && s.waitEdgesCount === val) : snapshots.some(s => !s.lockGraphDegraded && s.waitEdgesCount === val));
          if (!liveOk && !hasHistoricalLockMatch('edges', val)) return `MYSQL_WAIT_EDGES_MISMATCH(${m[0]})`;
          markVerifiedSpan(m);
        }
        for (const m of clause.matchAll(/(?:(?:实际)?(?:等待|被阻塞|锁等待)(?:事务|会话|请求|连接|线程|者)(?:数|总数|数量)?\s*(?:为|是|:|：|=|有|仅(?:有)?|共(?:有)?)?\s*(\d+)\s*(?:个|名)?|(?:实际)?处于\s*(?:LOCK\s*WAIT|锁等待|等待|阻塞)\s*(?:状态)?的?\s*(?:事务|会话|请求|连接)\s*(?:总数|数|数量)?\s*(?:为|是|仅(?:有)?|共(?:有)?|有|:|：|=)?\s*(\d+)\s*(?:个|名)?|(\d+)\s*(?:个|名)\s*(?:独立|实际)?(?:等待|被阻塞|锁等待)(?:事务|会话|请求))/gi)) {
          const idx = m.index ?? 0;
          if (isAntiConflation(idx)) continue;
          const val = Number(m[1] ?? m[2] ?? m[3]);
          const { snapshots, requireAll, missingRef } = selectActivitySnapshotsForClause(clause, idx, citedReceipts, sentenceResMentions, clauseOffset);
          if (missingRef) return `MYSQL_WAITERS_MISSING_RECEIPT(${m[0]})`;
          const liveOk = snapshots.length > 0
            && !(val === 0 && snapshots.some(s => s.lockGraphDegraded || s.hasActiveLockWait))
            && (requireAll ? snapshots.every(s => !s.lockGraphDegraded && s.waitersCount === val) : snapshots.some(s => !s.lockGraphDegraded && s.waitersCount === val));
          const retestOk = clauseHasRetestContext && retestReceipts.some(rr => rr.waitingTransactions === val);
          if (!liveOk && !hasHistoricalLockMatch('waiters', val) && !retestOk) return `MYSQL_WAITERS_MISMATCH(${m[0]})`;
          markVerifiedSpan(m);
        }
        for (const sub of clause.split(FAULT_CONJUNCT_SPLIT).map(s => s.trim()).filter(Boolean)) {
          if (/(?:指标|目录|定义|规则|阈值|监控项)/.test(sub) && !/(?:现场|当前|快照|数据库|实例|锁等待图|lock_wait_chains)/.test(sub)) continue;
          if (/(?:(?:无|没有|未观测到|未发现|未见)(?:任何)?(?:行锁|锁等待|锁阻塞|等待边|锁等待链)(?!\s*(?:\/|历史|快照|指标|定义|规则|阈值|证据))|锁等待图(?:为空|为\s*空)|lock_wait_chains\.edges\s*=\s*\[\s*\])/i.test(sub)) {
            if (/(?:并非|不是|不代表|不等于|是否|无法确认|不能确认|不能证明|不证明|不足以)/.test(sub)) continue;
            const { snapshots, missingRef } = selectActivitySnapshotsForClause(clause, clause.indexOf(sub), citedReceipts, sentenceResMentions, clauseOffset);
            if (missingRef || snapshots.length === 0 || snapshots.some(s => s.lockGraphDegraded || s.hasActiveLockWait)) return `MYSQL_NO_LOCK_WAIT_CONTRADICTED(${sub.slice(0, 40)})`;
          }
          if (/(?:确认|存在|观测到|发生|发现|捕获)(?:[^，。；\n]{0,12})(?:行锁阻塞|锁等待|死锁|LOCK\s*WAIT)/i.test(sub)) {
            if (/(?:无|没有|未|并非|不是|不能|无法|不证明|不足以|是否|无法区分|不能区分)/.test(sub)) continue;
            const { snapshots, missingRef } = selectActivitySnapshotsForClause(clause, clause.indexOf(sub), citedReceipts, sentenceResMentions, clauseOffset);
            if (missingRef) return `MYSQL_LOCK_WAIT_MISSING_RECEIPT(${sub.slice(0, 40)})`;
            const liveHasLock = snapshots.length > 0 && snapshots.some(s => s.hasActiveLockWait);
            if (!liveHasLock && !hasHistoricalLockMatch('active')) return `MYSQL_LOCK_WAIT_UNOBSERVED(${sub.slice(0, 40)})`;
          }
        }
        const sessionRe = /(?:(Sleep|Query|空闲|活跃)(?:\/[A-Za-z_]+)?\s*会话(?:总数|数)?\s*(?:为|是|:|：|=)?\s*(\d+)\s*个?|(?<![A-Za-z])会话(?:总数|数)\s*(?:为|是|:|：|=)?\s*(\d+)\s*个?|(?:快照|现场|当前|共(?:有)?|显示|包含|返回|有)\s*(\d+)\s*个\s*(Sleep|Query|空闲|活跃)?\s*会话(?!\s*(?:等待|被|阻塞|正在))|(\d+)\s*个\s*(Sleep|Query|空闲|活跃)(?:\/[A-Za-z_]+)?\s*会话|(\d+)\s*个\s*(?:为|是)\s*(Sleep|Query|空闲|活跃)(?:\/[A-Za-z_]+)?(?![A-Za-z])(?!\s*(?:的)?事务)|(Sleep|Query)(?:\/[A-Za-z_]+)?\s*(?:为|是|:|：|=)?\s*(\d+)\s*个(?:\s*会话)?(?!\s*(?:事务|等待|阻塞|连接|告警|指标|点|库|表)))/gi;
        for (const m of clause.matchAll(sessionRe)) {
          const idx = m.index ?? 0;
          const cmdRaw = (m[1] ?? m[5] ?? m[7] ?? m[9] ?? m[10])?.toLowerCase();
          const val = Number(m[2] ?? m[3] ?? m[4] ?? m[6] ?? m[8] ?? m[11]);
          const { snapshots, requireAll, missingRef } = selectActivitySnapshotsForClause(clause, idx, citedReceipts, sentenceResMentions, clauseOffset);
          if (missingRef || snapshots.length === 0) return `MYSQL_SESSION_COUNT_MISSING_RECEIPT(${m[0]})`;
          const cmd = cmdRaw === 'sleep' || cmdRaw === '空闲' ? 'sleep' : (cmdRaw === 'query' || cmdRaw === '活跃' ? 'query' : 'total');
          if (val === 0 && snapshots.some(s => s.sessionsDegraded)) return `MYSQL_SESSION_DEGRADED_ZERO(${m[0]})`;
          const matchesSnap = (s: MysqlActivityReceiptSnapshot) => !s.sessionsDegraded && (cmd === 'sleep' ? s.sleepCount === val : (cmd === 'query' ? s.queryCount === val : s.sessionsTotal === val));
          if (requireAll ? !snapshots.every(matchesSnap) : !snapshots.some(matchesSnap)) return `MYSQL_SESSION_COUNT_MISMATCH(${m[0]})`;
          markVerifiedSpan(m);
        }
        for (const m of clause.matchAll(/(?:(?:无|没有)(?:任何)?(Sleep|Query|空闲|活跃)?\s*会话(?!\s*(?:\/|历史|快照|记录|指标|状态|数据|信息|证据|监控|采样|或|、|和|与))|\bsession_states\s*(?:为空|=\s*\[\s*\]))/gi)) {
          const idx = m.index ?? 0;
          if (/(?:并非|不是|不代表|是否|无法确认|不能确认|非\s*Sleep)/.test(clause.slice(0, idx))) continue;
          const cmdRaw = m[1]?.toLowerCase();
          const { snapshots, missingRef } = selectActivitySnapshotsForClause(clause, idx, citedReceipts, sentenceResMentions, clauseOffset);
          if (missingRef || snapshots.length === 0 || snapshots.some(s => s.sessionsDegraded)) return `MYSQL_EMPTY_SESSIONS_NOT_VERIFIED(${m[0]})`;
          const cmd = cmdRaw === 'sleep' || cmdRaw === '空闲' ? 'sleep' : (cmdRaw === 'query' || cmdRaw === '活跃' ? 'query' : 'total');
          if (!snapshots.every(s => (cmd === 'sleep' ? s.sleepCount === 0 : (cmd === 'query' ? s.queryCount === 0 : s.sessionsTotal === 0)))) return `MYSQL_EMPTY_SESSIONS_CONTRADICTED(${m[0]})`;
        }
        for (const m of clause.matchAll(/(?:(?:活动|活跃|InnoDB\s*)事务(?:总数|数|数量)\s*(?:为|是|:|：|=)?\s*(\d+)\s*个?|(\d+)\s*个\s*(?:活动|活跃|InnoDB)\s*事务|(?:活动|活跃)\s*事务(?:共(?:有)?|有)\s*(\d+)\s*个)/gi)) {
          const idx = m.index ?? 0, val = Number(m[1] ?? m[2] ?? m[3]);
          const { snapshots, requireAll, missingRef } = selectActivitySnapshotsForClause(clause, idx, citedReceipts, sentenceResMentions, clauseOffset);
          if (missingRef || snapshots.length === 0) return `MYSQL_ACTIVE_TRX_MISSING_RECEIPT(${m[0]})`;
          if (val === 0 && snapshots.some(s => s.activeTrxDegraded)) return `MYSQL_ACTIVE_TRX_DEGRADED_ZERO(${m[0]})`;
          if (requireAll ? !snapshots.every(s => !s.activeTrxDegraded && s.activeTrxCount === val) : !snapshots.some(s => !s.activeTrxDegraded && s.activeTrxCount === val)) return `MYSQL_ACTIVE_TRX_MISMATCH(${m[0]})`;
          markVerifiedSpan(m);
        }
        for (const m of clause.matchAll(/(?:(?:无|没有|未见|未发现|未返回)(?:任何)?(?:活动|活跃|InnoDB)\s*事务(?!\s*(?:\/|历史|快照|记录|指标|定义|规则|或|、|和|与))|\bactive_transactions\s*(?:为空|=\s*\[\s*\]))/gi)) {
          const idx = m.index ?? 0;
          if (/(?:并非|不是|不代表|是否|无法确认|不能确认)/.test(clause.slice(0, idx))) continue;
          const { snapshots, missingRef } = selectActivitySnapshotsForClause(clause, idx, citedReceipts, sentenceResMentions, clauseOffset);
          if (missingRef || snapshots.length === 0 || snapshots.some(s => s.activeTrxDegraded) || !snapshots.every(s => s.activeTrxCount === 0)) return `MYSQL_EMPTY_ACTIVE_TRX_NOT_VERIFIED(${m[0]})`;
        }
      }

      // 8. Scoped metric point & sub-interval anti-contradiction
      const allMetrics = citedReceipts.flatMap(r => r.metrics.filter(m => !m.isCatalogOnly && m.status !== 'stale' && m.status !== 'unavailable'));
      if (allMetrics.length > 0) {
        const rangeMatch = clause.match(/(?:(?:\d{4}-\d{2}-\d{2}[T ])?(\d{2}):(\d{2})(?::(\d{2}))?Z?)\s*(?:[–—~-]|至|到)\s*(?:(?:\d{4}-\d{2}-\d{2}[T ])?(\d{2}):(\d{2})(?::(\d{2}))?Z)/i);
        if (rangeMatch && !/(?:请求|窗口)/.test(clause.slice(0, rangeMatch.index ?? 0))) {
          const fSec = Number(rangeMatch[1]) * 3600 + Number(rangeMatch[2]) * 60 + Number(rangeMatch[3] ?? 0);
          const tSec = Number(rangeMatch[4]) * 3600 + Number(rangeMatch[5]) * 60 + Number(rangeMatch[6] ?? 59);
          activeSubRange = fSec <= tSec ? { fSec, tSec } : null;
        } else if (/(?:全窗口|全程|整个窗口|总体)/.test(clause)) {
          activeSubRange = null;
        }
        if (activeSubRange) {
          const { fSec, tSec } = activeSubRange;
          const untrunc = allMetrics.flatMap(m => m.series).filter(s => !s.truncated);
          if (untrunc.length > 0) {
            for (const sm of clause.matchAll(/(峰值|最大值|最高值|最新值|末值|最低值|最小值)\s*(?:为|是|=|:|：|达到|达)?\s*(\d+(?:\.\d+)?)(?!\d)/g)) {
              const stated = Number(sm[2]);
              const statKey: 'peak' | 'trough' | 'latest' = /(?:峰|最大|最高)/.test(sm[1]) ? 'peak' : (/(?:最新|末)/.test(sm[1]) ? 'latest' : 'trough');
              const subVals: number[] = [];
              for (const s of untrunc) {
                const inSub = s.points.filter(p => {
                  if (p.time === undefined || p.value === null) return false;
                  const d = new Date(p.time);
                  const sec = d.getUTCHours() * 3600 + d.getUTCMinutes() * 60 + d.getUTCSeconds();
                  return sec >= fSec && sec <= tSec;
                });
                if (inSub.length === 0) continue;
                subVals.push(statKey === 'peak' ? Math.max(...inSub.map(p => p.value!)) : (statKey === 'trough' ? Math.min(...inSub.map(p => p.value!)) : inSub.reduce((b, p) => (p.time! >= b.time! ? p : b), inSub[0]).value!));
              }
              if (subVals.length > 0 && !subVals.some(v => approxEqual(v, stated))) return `METRIC_SUBRANGE_MISMATCH(${sm[0]})`;
            }
          }
        }
      }

      // 9. Universal V2 Number, Duration, Byte, Domain, Fault & Fact-Anchored Dimension Grounding
      // Runs on EVERY atomic conjunct sub-clause — NEVER skips whole clause on uncertainty words (fixes W2R2-P1-2)!
      {
        const doms: Array<{ kind: 'cpu' | 'memory' | 'disk' | 'slow' | 'qps' | 'latency'; re: RegExp }> = [
          { kind: 'cpu', re: /(?:\bCPU\b|处理器)(?:使用率|利用率|负载)?/i },
          { kind: 'memory', re: /(?:内存|memory)(?:使用率|利用率|占用)/i },
          { kind: 'disk', re: /(?:磁盘|文件系统|挂载点)(?:使用率|利用率|占用|剩余)/i },
          { kind: 'slow', re: /(?:慢查询|slow_queries)/i },
          { kind: 'qps', re: /\bQPS\b|\bTPS\b/i },
          { kind: 'latency', re: /(?:响应延迟|查询延迟|语句延迟|latency)/i },
        ];
        const atomicSubs = clause.split(FAULT_CONJUNCT_SPLIT).map(s => s.trim()).filter(Boolean);
        let subCursor = 0;
        const knownNumList = [...knownNumbers];
        const staleNumList = [...staleMetricNumbers];

        for (const sub of atomicSubs) {
          const foundSub = clause.indexOf(sub, subCursor);
          const subOffset = foundSub >= 0 ? foundSub : subCursor;
          subCursor = subOffset + sub.length;

          // 9a. Unobserved fault keywords ("320 个订单超时", "发生死锁", "OOM") — local negation only
          const checkFault = (re: RegExp, kind: 'timeout' | 'deadlock' | 'oom'): boolean => {
            const fm = re.exec(sub);
            if (!fm) return false;
            const localBefore = sub.slice(0, fm.index);
            if (NEGATION_PREFIX_RE.test(localBefore) || /(?:无|没有|未|是否)/.test(localBefore)) return false;
            return !observedFaultFlags.has(kind);
          };
          if (checkFault(/(?:订单|请求|连接|查询|SQL|事务)?超时(?!\s*(?:指标|定义|规则|阈值|降级))|\btimed_out\b/i, 'timeout')) return 'UNOBSERVED_FAULT(timeout)';
          if (checkFault(/(?:死锁|\bdeadlock\b)(?!\s*(?:指标|定义|规则|阈值))/i, 'deadlock')) return 'UNOBSERVED_FAULT(deadlock)';
          if (checkFault(/(?:内存溢出|内存耗尽|\bOOM\b)/i, 'oom')) return 'UNOBSERVED_FAULT(oom)';

          // 9b. Unobserved metric domains when sub-clause contains numbers — local negation/catalog only
          if (/\d/.test(sub)) {
            for (const d of doms) {
              const dm = d.re.exec(sub);
              if (!dm) continue;
              const beforeDom = sub.slice(0, dm.index);
              const afterDom = sub.slice(dm.index, dm.index + dm[0].length + 12);
              if (/(?:无|没有|未采集|未返回|未提供|未观测|未发现|缺少|不含)/.test(beforeDom)) continue;
              if (/(?:指标|定义|规则|阈值|类指标)/.test(afterDom)) continue;
              if (!knownDomains.has(d.kind)) return `UNOBSERVED_METRIC_DOMAIN(${d.kind})`;
            }
          }

          // 9c. Scrub non-metric numeric spans (timestamps, 2- & 3-segment versions, resource mentions, verified slot spans, anti-zero warnings, projection KVs)
          let scrubbed = sub
            .replace(/(?<!\d)\d{13}(?!\d)/g, m => ' '.repeat(m.length))
            .replace(/\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?/g, m => ' '.repeat(m.length))
            .replace(/(?<!\d)\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?Z?(?!\d)/g, m => ' '.repeat(m.length))
            .replace(/\b\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?\b/g, m => ' '.repeat(m.length))
            .replace(/\b(?:MySQL|MariaDB|PostgreSQL|Postgres|PG|Oracle|Redis|MongoDB|Linux|Ubuntu|Debian|CentOS|RHEL|Node\.?js|Lit|Fastify|HertzBeat|Slide|HTTP|TLS|SQL|v)\s*\/?\s*\d+\.\d+(?:\.\d+)?(?:[-+][a-zA-Z0-9.-]+)?\b/gi, m => ' '.repeat(m.length))
            .replace(/(?:不得|不可|不能)(?:把|将)?[^，。；\n]{0,16}(?:视为|当作|推定为|当成|补齐为|按)\s*0/g, m => ' '.repeat(m.length))
            .replace(/(?:未|不|勿|没有)(?:用|以|按)\s*0\s*(?:填充|补齐|补全|替代|代替|充当|表示)/g, m => ' '.repeat(m.length))
            .replace(/(?:null|空值|缺失)不是\s*0|0\s*不是失败/gi, m => ' '.repeat(m.length))
            .replace(/(?:不得|不能)(?:将|把)[^，。；\n]{0,28}(?:等同于|视为|当作)\s*\d+/g, m => ' '.repeat(m.length))
            .replace(new RegExp(PROJECTION_META_KV_RE.source, 'gi'), m => ' '.repeat(m.length));
          const maskSpan = (start: number, end: number) => {
            const s0 = Math.max(0, start), e0 = Math.min(scrubbed.length, end);
            if (e0 > s0) scrubbed = scrubbed.slice(0, s0) + ' '.repeat(e0 - s0) + scrubbed.slice(e0);
          };
          for (const sp of verifiedSlotSpans) {
            maskSpan(sp.start - subOffset, sp.end - subOffset);
          }
          for (const rm of extractResourceMentions(scrubbed)) maskSpan(rm.index, rm.end);
          // Check & mask duration tokens (`45 分钟`, `4500ms`, `999 秒`, `2 分钟`, `10 秒`, `20 分钟`)
          for (const dm of [...scrubbed.matchAll(new RegExp(DURATION_SPAN_RE.source, 'gi'))]) {
            const ms = durationTokenToMs(Number(dm[1]), dm[2]);
            if (!observedDurationsMs.some(obs => approxEqual(obs, ms))) return `UNGROUNDED_DURATION(${dm[0]})`;
            maskSpan(dm.index ?? 0, (dm.index ?? 0) + dm[0].length);
          }
          // Check & mask byte-size tokens (`1 GiB`, `512 MB`, `2 GiB`)
          for (const bm of [...scrubbed.matchAll(new RegExp(BYTE_SPAN_RE.source, 'gi'))]) {
            const cands = byteTokenToBytes(Number(bm[1]), bm[2]);
            if (observedBytes.length === 0 || !cands.some(c => observedBytes.some(obs => approxEqual(obs, c, 0.015)))) return `UNGROUNDED_BYTES(${bm[0]})`;
            maskSpan(bm.index ?? 0, (bm.index ?? 0) + bm[0].length);
          }
          // Fact-anchored single-dimension check (scoped per atomic sub-clause, also respects clause-level dim when sub has none)
          const subDims = [...dimAllowedValues.keys()].filter(d => sub.includes(d));
          const mentionedDims = subDims.length > 0 ? subDims : [...dimAllowedValues.keys()].filter(d => clause.includes(d));
          const singleDimPool = (mentionedDims.length === 1 && !/(?:其余|其他|除)/.test(sub) && !/(?:其余|其他|除)/.test(clause))
            ? [...(dimAllowedValues.get(mentionedDims[0]) ?? [])]
            : null;
          for (const nm of scrubbed.matchAll(/(?<![a-zA-Z0-9_./:-])(\d+(?:\.\d+)?)(?![a-zA-Z0-9_.-])/g)) {
            const n = Number(nm[1]);
            if (!Number.isFinite(n)) continue;
            const pos = nm.index ?? 0;
            const after = sub.slice(pos + nm[0].length);
            if (/^\s*个?\s*预览点/.test(after)) {
              const pv = projectionMetaValues.get('previewPointCount');
              if (!pv || !pv.has(n)) return `UNGROUNDED_PREVIEW_POINT_COUNT(${nm[1]})`;
              continue;
            }
            if (/^\s*(?:个|条)?(?:有效|原始|不同|实际)?(?:采样点|观测点|样本点|数据点|时间点|点)/.test(after)) {
              if (!observedPointCounts.has(n)) return `UNGROUNDED_POINT_COUNT(${nm[1]})`;
              continue;
            }
            const isSeriesCount = /^\s*(?:个|条|组)?\s*(?:返回)?\s*(?:库维度|数据库|database\s*维度|序列|维度|维|库|series\b|dimensions?\b)/i.test(after);
            if (singleDimPool && singleDimPool.length > 0 && !isSeriesCount) {
              if (!singleDimPool.some(v => approxEqual(v, n))) return `CROSS_DIMENSION_VALUE_MISMATCH(dim=${mentionedDims[0]},val=${nm[1]})`;
              continue;
            }
            if (knownNumList.some(k => approxEqual(k, n))) continue;
            if (sentenceDisclosesStale && staleNumList.some(sv => approxEqual(sv, n))) continue;
            const snippet = sub.slice(Math.max(0, pos - 14), Math.min(sub.length, pos + nm[0].length + 14));
            return `UNGROUNDED_NUMBER(${nm[1]} in "${snippet}")`;
          }
        }
      }
    }
  }
  return null;
}

export function violatesV2NarrativeGuardrails(
  text: string,
  verifiedFacts: readonly StructuredFact[],
  citedReceipts: readonly ReceiptSnapshot[],
): boolean {
  return diagnoseV2NarrativeGuardrails(text, verifiedFacts, citedReceipts) !== null;
}
