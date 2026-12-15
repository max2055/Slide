import { Type, type TSchema } from '@sinclair/typebox';
import { tb, TbSchema, TypeBoxValidationError, type SafeParseResult, type TbInfer } from '../validation/typebox-schema.js';
import { projectMetricSeries } from '../monitoring/hertzbeat/metric-projection.js';

class TbUnion<T extends readonly [TbSchema<any, any>, ...TbSchema<any, any>[]]> extends TbSchema<T[number]['_output'], T[number]['_input']> {
  constructor(private readonly options: T) { super(); }
  toTypeBox(): TSchema {
    return Type.Union(this.options.map(o => o.toTypeBox()));
  }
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

export const EPOCH_MS_MIN = 946_684_800_000; // 2000-01-01T00:00:00.000Z
export const EPOCH_MS_MAX = 4_102_444_800_000; // 2100-01-01T00:00:00.000Z

export function isEpochMsTimestamp(n: number): boolean {
  return Number.isInteger(n) && n >= EPOCH_MS_MIN && n <= EPOCH_MS_MAX;
}

export function approxEqual(a: number, b: number, relTolerance = 1e-4): boolean {
  if (a === b) return true;
  const scale = Math.max(Math.abs(a), Math.abs(b), 1);
  return Math.abs(a - b) <= scale * relTolerance;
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
    const trimmed = raw.trim().toLowerCase();
    const m = trimmed.match(/^(instance|server|network_device|database_instance|mysql|host|node)\s*[:：#]?\s*(\d+)$/);
    if (!m) return null;
    const kind = m[1] === 'database_instance' || m[1] === 'mysql'
      ? 'instance'
      : (m[1] === 'host' || m[1] === 'node' ? 'server' : m[1]);
    return `${kind}:${Number(m[2])}`;
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const type = typeof obj.type === 'string'
      ? obj.type.trim().toLowerCase()
      : (typeof obj.resourceType === 'string' ? obj.resourceType.trim().toLowerCase() : '');
    const id = Number(obj.id ?? obj.resourceId);
    if (type && Number.isInteger(id) && id > 0) {
      const kind = type === 'database_instance' || type === 'mysql'
        ? 'instance'
        : (type === 'host' || type === 'node' ? 'server' : type);
      return `${kind}:${id}`;
    }
  }
  return null;
}

export function extractResourceScopeKey(obj: Record<string, unknown>): string | null {
  const fromResource = normalizeResourceRef(obj.resource);
  if (fromResource) return fromResource;
  const instId = Number(obj.instanceId ?? obj.instance_id);
  if (Number.isInteger(instId) && instId > 0) return `instance:${instId}`;
  const srvId = Number(obj.serverId ?? obj.server_id);
  if (Number.isInteger(srvId) && srvId > 0) return `server:${srvId}`;
  const netId = Number(obj.networkDeviceId ?? obj.network_device_id);
  if (Number.isInteger(netId) && netId > 0) return `network_device:${netId}`;
  return null;
}

export function extractResourceMentions(text: string): Array<{ index: number; end: number; ref: string }> {
  const out: Array<{ index: number; end: number; ref: string }> = [];
  const patterns: Array<{ re: RegExp; kind: 'instance' | 'server' | 'network_device' }> = [
    { re: /\b(?:instance|database_instance)\s*[:：#]?\s*(\d+)\b/gi, kind: 'instance' },
    { re: /\b(?:instance_?id|resource_?id|resource\.id)\s*(?:[:=：]|为|是)\s*(\d+)\b/gi, kind: 'instance' },
    { re: /(?:实例|数据库实例)\s*[#:]?\s*(\d+)(?!\d)/g, kind: 'instance' },
    { re: /\b(?:server|host|node)\s*[:：#]?\s*(\d+)\b/gi, kind: 'server' },
    { re: /\bserver_?id\s*(?:[:=：]|为|是)\s*(\d+)\b/gi, kind: 'server' },
    { re: /(?:服务器|主机|宿主机)\s*[#:]?\s*(\d+)(?!\d)/g, kind: 'server' },
    { re: /\bnetwork_device\s*[:：#]?\s*(\d+)\b/gi, kind: 'network_device' },
    { re: /(?:网络设备)\s*[#:]?\s*(\d+)(?!\d)/g, kind: 'network_device' },
  ];
  for (const { re, kind } of patterns) {
    for (const m of text.matchAll(re)) {
      const id = Number(m[1]);
      if (Number.isInteger(id) && id > 0) {
        out.push({ index: m.index ?? 0, end: (m.index ?? 0) + m[0].length, ref: `${kind}:${id}` });
      }
    }
  }
  return out.sort((a, b) => a.index - b.index);
}

/**
 * Parse an explicit timestamp (epoch ms integer OR full ISO-8601 UTC/offset string).
 * Returns `{ ms, wholeSecond }` where `wholeSecond` is true when an ISO string omits fractional ms.
 */
export function parseExplicitTimestampMs(raw: unknown): { ms: number; wholeSecond: boolean } | null {
  if (typeof raw === 'number') {
    if (isEpochMsTimestamp(raw)) return { ms: raw, wholeSecond: false };
    return null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d{13}$/.test(trimmed)) {
      const n = Number(trimmed);
      return isEpochMsTimestamp(n) ? { ms: n, wholeSecond: false } : null;
    }
    if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) {
      const normalized = trimmed.includes(' ') ? trimmed.replace(' ', 'T') : trimmed;
      const ms = Date.parse(normalized);
      if (Number.isFinite(ms) && isEpochMsTimestamp(ms)) {
        return { ms, wholeSecond: !/\.\d+/.test(trimmed) };
      }
    }
  }
  return null;
}

export function timestampMatches(actualMs: number, stated: { ms: number; wholeSecond: boolean }): boolean {
  if (actualMs === stated.ms) return true;
  if (stated.wholeSecond && Math.floor(actualMs / 1000) * 1000 === stated.ms) return true;
  return false;
}

function normalizeMetricId(raw: string): string {
  const key = raw.trim().toLowerCase();
  return SERVER_LEGACY_METRIC_ALIASES[key] ?? key;
}

function normalizeUnitFamily(raw: string): { family: 'percent' | 'bytes' | 'duration' | 'count' | 'other'; factor: number; raw: string } {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (lower === '%' || lower === 'percent' || lower === 'pct') return { family: 'percent', factor: 1, raw: lower };
  if (lower === 'ms' || lower === '毫秒') return { family: 'duration', factor: 1, raw: lower };
  if (lower === 's' || lower === 'sec' || lower === 'secs' || lower === 'second' || lower === 'seconds' || lower === '秒') return { family: 'duration', factor: 1000, raw: lower };
  if (lower === 'm' || lower === 'min' || lower === 'mins' || lower === 'minute' || lower === 'minutes' || lower === '分钟') return { family: 'duration', factor: 60_000, raw: lower };
  if (lower === 'b' || lower === 'by' || lower === 'byte' || lower === 'bytes' || lower === '字节') return { family: 'bytes', factor: 1, raw: lower };
  if (lower === 'kb') return { family: 'bytes', factor: 1e3, raw: lower };
  if (lower === 'kib') return { family: 'bytes', factor: 1024, raw: lower };
  if (lower === 'mb') return { family: 'bytes', factor: 1e6, raw: lower };
  if (lower === 'mib') return { family: 'bytes', factor: 1024 ** 2, raw: lower };
  if (lower === 'gb') return { family: 'bytes', factor: 1e9, raw: lower };
  if (lower === 'gib') return { family: 'bytes', factor: 1024 ** 3, raw: lower };
  if (lower === 'tb') return { family: 'bytes', factor: 1e12, raw: lower };
  if (lower === 'tib') return { family: 'bytes', factor: 1024 ** 4, raw: lower };
  if (lower === '个' || lower === 'count' || lower === '条' || lower === '次' || lower === 'sessions' || lower === 'threads' || lower === 'connections') {
    return { family: 'count', factor: 1, raw: lower };
  }
  return { family: 'other', factor: 1, raw: lower };
}

function unitsAndValuesMatch(actualValue: number, actualUnit: string | undefined, statedValue: number, statedUnit: string | undefined): boolean {
  if (!statedUnit || !actualUnit) {
    if (statedUnit && !actualUnit) {
      // Allow count-like label only if actual had no unit? Keep strict if actual unit was absent and stated unit is incompatible.
      return approxEqual(actualValue, statedValue);
    }
    return approxEqual(actualValue, statedValue);
  }
  const a = normalizeUnitFamily(actualUnit);
  const s = normalizeUnitFamily(statedUnit);
  if (a.raw === s.raw) return approxEqual(actualValue, statedValue);
  if (a.family === 'count' && s.family === 'count') {
    // Allow Chinese '个' <-> 'count' equivalence ONLY when both are generic count units; forbid '个' vs '次' mismatch
    const genericCount = new Set(['个', 'count', 'sessions', 'threads', 'connections']);
    if (genericCount.has(a.raw) && genericCount.has(s.raw)) return approxEqual(actualValue, statedValue);
    return false;
  }
  if (a.family !== s.family) return false;
  if (a.family === 'duration') {
    return approxEqual(actualValue * a.factor, statedValue * s.factor);
  }
  if (a.family === 'bytes') {
    const actualBytes = actualValue * a.factor;
    const statedBytes = statedValue * s.factor;
    if (approxEqual(actualBytes, statedBytes, 0.015)) return true;
    // Allow binary/decimal GB/GiB rounding only if exact factor matches
    const altFactors: Record<string, number> = { kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3, tb: 1024 ** 4 };
    if (altFactors[s.raw] && approxEqual(actualBytes, statedValue * altFactors[s.raw], 0.015)) return true;
    return false;
  }
  return approxEqual(actualValue, statedValue);
}

// ============================================================================
// Structured Fact Schemas (analysisVersion: 2)
// ============================================================================

const refId = tb.string().trim().min(1).max(128);
const shortStr = tb.string().trim().min(1).max(160);
const timestampInput = tbUnion([tb.number(), shortStr]);
const alertIdInput = tbUnion([tb.number(), shortStr]);

export const METRIC_STAT_KINDS = [
  'peak',
  'trough',
  'latest',
  'point_count',
  'series_count',
  'input_points',
  'valid_points',
  'null_points',
  'output_points',
  'max_gap_ms',
  'trailing_gap_ms',
  'preview_point_count',
  'receipt_point_count',
] as const;

export const MYSQL_SECTION_KINDS = ['sessions', 'active_transactions', 'lock_wait_chains'] as const;

export const GAP_TYPES = [
  'missing_metric',
  'stale_metric',
  'partial_scope',
  'truncated',
  'degraded_section',
  'empty_window',
  'snapshot_window_mismatch',
  'catalog_only',
  'unsupported',
] as const;

export const FACT_KINDS = [
  'metric_point',
  'metric_summary',
  'alert_snapshot',
  'alert_item',
  'mysql_activity_section',
  'relation_set',
  'evidence_gap',
  'general_observation',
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
  stat: tb.enum(METRIC_STAT_KINDS),
  value: tb.number(),
  time: timestampInput.optional(),
  from: timestampInput.optional(),
  to: timestampInput.optional(),
  unit: shortStr.optional(),
  truncated: tb.boolean().optional(),
  scope: tb.enum(['series', 'metric_total', 'other_series'] as const).optional(),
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
  instanceId: tb.number().optional(),
  resource: shortStr.optional(),
  observedAt: timestampInput.optional(),
  section: tb.enum(MYSQL_SECTION_KINDS),
  degraded: tb.boolean().optional(),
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
  section: tb.enum(MYSQL_SECTION_KINDS).optional(),
});

const GeneralObservationFactSchema = tb.strictObject({
  kind: tb.literal('general_observation'),
  toolCallId: refId,
  resource: shortStr.optional(),
});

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

/**
 * Ultra-compact JSON-Schema representation embedded into MODEL_OUTPUT_POLICY so
 * the 32K context-window prompt budget stays intact (~3.4 KB total policy),
 * while runtime `StructuredFactSchema` enforces strict per-kind field validation
 * with `additionalProperties: false` on every `analysisVersion: 2` fact.
 */
export const ProviderStructuredFactSchema = tb.object({
  kind: tb.enum(FACT_KINDS),
  toolCallId: tb.string().min(1).max(128),
});

// ============================================================================
// Single-Receipt Ground Truth Extractor (No Lossy Cross-Receipt Merging!)
// ============================================================================

export interface SeriesPointRecord {
  time?: number;
  value: number | null;
}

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
}

export interface RelationsReceiptSnapshot {
  resourceKey: string | null;
  count: number;
  targetResources: Set<string>;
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
  alerts: AlertReceiptSnapshot | null;
  mysqlActivity: MysqlActivityReceiptSnapshot | null;
  relations: RelationsReceiptSnapshot | null;
  hasStructuredTelemetry: boolean;
  observedTimestampsMs: Set<number>;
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
  if (typeof seriesObj.dimension === 'string' && seriesObj.dimension.trim().length > 0) {
    return seriesObj.dimension.trim();
  }
  if (typeof seriesObj.dimensionValue === 'string' && seriesObj.dimensionValue.trim().length > 0) {
    return seriesObj.dimensionValue.trim();
  }
  if (seriesObj.dimensions && typeof seriesObj.dimensions === 'object' && !Array.isArray(seriesObj.dimensions)) {
    const entries = Object.entries(seriesObj.dimensions as Record<string, unknown>)
      .filter(([, v]) => typeof v === 'string' && v.trim().length > 0);
    if (entries.length === 1) return String(entries[0][1]).trim();
    if (entries.length > 1) return entries.map(([k, v]) => `${k}=${String(v).trim()}`).join(',');
  }
  return null;
}

function extractTimestampsRecursive(node: unknown, out: Set<number>, depth = 0): void {
  if (depth > 8 || node === null || node === undefined) return;
  if (typeof node === 'number') {
    if (isEpochMsTimestamp(node)) out.add(node);
    return;
  }
  if (typeof node === 'string') {
    const parsed = parseExplicitTimestampMs(node);
    if (parsed) out.add(parsed.ms);
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) extractTimestampsRecursive(item, out, depth + 1);
    return;
  }
  if (typeof node === 'object') {
    for (const val of Object.values(node as Record<string, unknown>)) {
      extractTimestampsRecursive(val, out, depth + 1);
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
  const obj = rawPoint as Record<string, unknown>;
  const val = extractNumericValue(obj.value);
  if (val === null) return undefined;
  const parsedTime = parseExplicitTimestampMs(obj.time ?? obj.observed_at ?? obj.observedAt);
  return { ...(parsedTime ? { time: parsedTime.ms } : {}), value: val };
}

export function extractReceiptSnapshot(callId: string, row: any): ReceiptSnapshot {
  const rawObj = extractRawObject(row);
  const data = rawObj && typeof rawObj === 'object' && 'data' in (rawObj as Record<string, unknown>)
    && (rawObj as Record<string, unknown>).data && typeof (rawObj as Record<string, unknown>).data === 'object'
    ? ((rawObj as Record<string, unknown>).data as Record<string, unknown>)
    : (rawObj && typeof rawObj === 'object' ? (rawObj as Record<string, unknown>) : null);

  const observedTimestampsMs = new Set<number>();
  if (rawObj) extractTimestampsRecursive(rawObj, observedTimestampsMs);

  const resourceKeys = new Set<string>();
  const primaryResource = data ? extractResourceScopeKey(data) : null;
  if (primaryResource) resourceKeys.add(primaryResource);

  const topStatus = data && typeof data.status === 'string'
    ? data.status.toLowerCase()
    : (rawObj && typeof (rawObj as Record<string, unknown>).status === 'string'
      ? String((rawObj as Record<string, unknown>).status).toLowerCase()
      : null);
  const topTruncated = Boolean(data?.truncated === true);
  const topPartial = Boolean(data?.partial === true || topStatus === 'partial');

  // 1. Extract Metrics (query_metrics / get_resource_observations / get_server_metrics)
  const metrics: MetricReceiptRecord[] = [];
  const windowObj = data?.window && typeof data.window === 'object' ? (data.window as Record<string, unknown>) : null;
  const windowFrom = parseExplicitTimestampMs(windowObj?.from)?.ms;
  const windowTo = parseExplicitTimestampMs(windowObj?.to)?.ms;

  if (data && Array.isArray(data.metrics)) {
    for (const rawMetric of data.metrics) {
      if (!rawMetric || typeof rawMetric !== 'object') continue;
      const m = rawMetric as Record<string, unknown>;
      const def = m.definition && typeof m.definition === 'object' ? (m.definition as Record<string, unknown>) : null;
      const idRaw = typeof m.id === 'string'
        ? m.id
        : (typeof def?.id === 'string' ? def.id : (typeof m.metricId === 'string' ? m.metricId : ''));
      if (!idRaw) continue;
      const unitRaw = typeof m.unit === 'string'
        ? m.unit
        : (typeof def?.unit === 'string' ? def.unit : undefined);
      const statusRaw = typeof m.status === 'string'
        ? m.status.toLowerCase()
        : (typeof m.state === 'string' ? m.state.toLowerCase() : (topStatus ?? 'available'));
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
            if (v !== null || pt.value === null) {
              pts.push({ ...(t !== undefined ? { time: t } : {}), value: v });
              hasDataSamples = true;
            }
          }
          const rawProj = s.projectionSummary && typeof s.projectionSummary === 'object'
            ? (s.projectionSummary as Record<string, unknown>)
            : null;
          const seriesTruncated = Boolean(
            s.truncated === true || rawProj?.truncated === true || topTruncated,
          );
          let previewPointCount = typeof s.previewPointCount === 'number'
            ? s.previewPointCount
            : (typeof rawProj?.previewPointCount === 'number' ? rawProj.previewPointCount : undefined);
          let receiptPointCount = typeof s.receiptPointCount === 'number'
            ? s.receiptPointCount
            : (typeof rawProj?.receiptPointCount === 'number' ? rawProj.receiptPointCount : undefined);

          // Mirror executor.ts Stage-2 preview projection count deterministically when raw receipt has >8 points
          if (previewPointCount === undefined && pts.length > 8) {
            const validTyped = pts.map(p => ({ time: p.time ?? 0, value: p.value }));
            const preview = projectMetricSeries([{ points: validTyped }], { maxTotalPoints: 8, focus: 'balanced' }).series[0];
            previewPointCount = preview?.points.length ?? Math.min(8, pts.length);
            if (receiptPointCount === undefined) receiptPointCount = pts.length;
          }

          const projectionSummary = (rawProj || previewPointCount !== undefined || receiptPointCount !== undefined)
            ? {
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
              }
            : undefined;

          seriesList.push({
            dimension: dim,
            points: pts,
            truncated: seriesTruncated,
            windowFrom,
            windowTo,
            projectionSummary,
          });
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
            if (existing) {
              existing.points.push({ ...(rowTime !== undefined ? { time: rowTime } : {}), value: v });
            } else {
              seriesList.push({
                dimension: dim,
                points: [{ ...(rowTime !== undefined ? { time: rowTime } : {}), value: v }],
                truncated: topTruncated,
                windowFrom,
                windowTo,
              });
            }
          }
        }
      }

      // Single realtime value on metric object directly (`{ id, time, value }`)
      if (seriesList.length === 0 && ('value' in m)) {
        const t = parseExplicitTimestampMs(m.time ?? m.observedAt ?? m.observed_at)?.ms;
        const v = m.value === null ? null : extractNumericValue(m.value);
        if (v !== null || m.value === null) {
          hasDataSamples = true;
          seriesList.push({
            dimension: extractDimensionLabel(m),
            points: [{ ...(t !== undefined ? { time: t } : {}), value: v }],
            truncated: topTruncated,
            windowFrom,
            windowTo,
          });
        }
      }

      const isCatalogOnly = !hasDataSamples && !Array.isArray(m.series) && !Array.isArray(m.rows) && !('value' in m);
      metrics.push({
        id: idRaw,
        normalizedId: normalizeMetricId(idRaw),
        unit: unitRaw,
        status: statusRaw,
        resource: metricResource,
        isCatalogOnly,
        series: seriesList,
      });
    }
  }

  // Legacy observations array (`{ observations: [{ resource, metricId, value, time }] }`)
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
      const unitRaw = typeof o.unit === 'string' ? o.unit : undefined;
      metrics.push({
        id: idRaw,
        normalizedId: normalizeMetricId(idRaw),
        unit: unitRaw,
        status: typeof o.status === 'string' ? o.status.toLowerCase() : 'available',
        resource: obsRes,
        isCatalogOnly: false,
        series: [{
          dimension: extractDimensionLabel(o),
          points: [{ ...(t !== undefined ? { time: t } : {}), value: v }],
          truncated: topTruncated,
        }],
      });
    }
  }

  // 2. Extract Alerts (list_active_alerts / get_server_alerts)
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
        ? rawId
        : (typeof rawId === 'string' && /^\d+$/.test(rawId.trim()) ? Number(rawId.trim()) : null);
      const res = extractResourceScopeKey(a) ?? primaryResource;
      if (res) {
        resourceKeys.add(res);
        itemResourceScopes.add(res);
      }
      const thresholds: number[] = [];
      for (const tk of ['threshold', 'threshold_value', 'thresholdValue']) {
        const tv = extractNumericValue(a[tk]);
        if (tv !== null) thresholds.push(tv);
      }
      for (const sk of ['summary', 'description', 'message', 'condition', 'expression', 'expr']) {
        if (typeof a[sk] === 'string') thresholds.push(...extractThresholdsFromString(a[sk] as string));
      }
      const startedAtMs = parseExplicitTimestampMs(a.startedAt ?? a.created_at ?? a.createdAt)?.ms;
      const lastSeenAtMs = parseExplicitTimestampMs(a.lastSeenAt ?? a.updated_at)?.ms;
      items.push({
        id: numericId ?? String(rawId),
        numericId,
        resource: res,
        status: typeof a.status === 'string' ? a.status.toLowerCase() : undefined,
        severity: typeof a.severity === 'string'
          ? a.severity.toLowerCase()
          : (typeof a.level === 'string' ? a.level.toLowerCase() : undefined),
        thresholds: [...new Set(thresholds)],
        startedAtMs,
        lastSeenAtMs,
      });
    }
    const partial = Boolean(data.partial === true);
    const truncated = Boolean(data.truncated === true);
    const exactTotal = !partial && !truncated && typeof data.total === 'number' && Number.isSafeInteger(data.total)
      ? data.total
      : (!partial && !truncated && data.total === undefined ? items.length : null);
    alerts = {
      resourceScope: primaryResource,
      returnedCount: items.length,
      exactTotal,
      partial,
      truncated,
      items,
      itemResourceScopes,
    };
  }

  // 3. Extract MySQL Live Activity Snapshot (read_mysql_activity)
  let mysqlActivity: MysqlActivityReceiptSnapshot | null = null;
  if (data && (Array.isArray(data.session_states) || 'lock_wait_chains' in data || Array.isArray(data.active_transactions))) {
    const instIdNum = Number(data.instanceId ?? data.instance_id);
    const instanceId = Number.isInteger(instIdNum) && instIdNum > 0
      ? instIdNum
      : (primaryResource?.startsWith('instance:') ? Number(primaryResource.slice(9)) : null);
    const resKey = instanceId !== null ? `instance:${instanceId}` : primaryResource;
    if (resKey) resourceKeys.add(resKey);

    const observedAtMs = parseExplicitTimestampMs(data.observedAt ?? data.observed_at)?.ms ?? null;
    const degradedSections = new Set<'sessions' | 'active_transactions' | 'lock_wait_chains'>();
    if (Array.isArray(data.degraded_sections)) {
      for (const d of data.degraded_sections) {
        const sec = typeof d === 'string' ? d : (d && typeof d === 'object' ? String((d as Record<string, unknown>).section ?? '') : '');
        const lower = sec.toLowerCase();
        if (lower.includes('session')) degradedSections.add('sessions');
        if (lower.includes('transaction') || lower.includes('trx')) degradedSections.add('active_transactions');
        if (lower.includes('lock') || lower.includes('wait')) degradedSections.add('lock_wait_chains');
      }
    }

    const sessionsDegraded = degradedSections.has('sessions') || topTruncated;
    let sessionsTotal: number | null = null;
    let sleepCount: number | null = null;
    let queryCount: number | null = null;
    if (Array.isArray(data.session_states) && !sessionsDegraded) {
      let total = 0;
      let sleep = 0;
      let query = 0;
      for (const s of data.session_states) {
        if (!s || typeof s !== 'object') continue;
        const so = s as Record<string, unknown>;
        const cnt = extractNumericValue(so.session_count ?? so.count) ?? 0;
        const cmd = String(so.command ?? so.state ?? '').trim().toLowerCase();
        total += cnt;
        if (cmd === 'sleep') sleep += cnt;
        else if (cmd === 'query') query += cnt;
      }
      sessionsTotal = total;
      sleepCount = sleep;
      queryCount = query;
    }

    const activeTrxDegraded = degradedSections.has('active_transactions') || topTruncated;
    const activeTrxCount = Array.isArray(data.active_transactions) && !activeTrxDegraded
      ? data.active_transactions.length
      : null;

    const lwc = data.lock_wait_chains && typeof data.lock_wait_chains === 'object'
      ? (data.lock_wait_chains as Record<string, unknown>)
      : null;
    const lwcTruncated = Boolean(lwc?.truncated === true || lwc?.graph_complete === false);
    const lockGraphDegraded = degradedSections.has('lock_wait_chains') || lwc === null || lwcTruncated || topTruncated;
    let waitersCount: number | null = null;
    let waitEdgesCount: number | null = null;
    let hasActiveLockWait = false;
    const rootBlockerSessionIds = new Set<string>();
    if (lwc) {
      if (Array.isArray(lwc.root_blockers)) {
        for (const rb of lwc.root_blockers) {
          if (rb && typeof rb === 'object' && typeof (rb as Record<string, unknown>).session_id === 'string') {
            rootBlockerSessionIds.add(String((rb as Record<string, unknown>).session_id));
          }
        }
      }
      if (Array.isArray(lwc.edges)) {
        if (lwc.edges.length > 0) hasActiveLockWait = true;
        if (!lockGraphDegraded) {
          waitEdgesCount = lwc.edges.length;
          const distinctWaiters = new Set<string>();
          for (const e of lwc.edges) {
            if (!e || typeof e !== 'object') continue;
            const eo = e as Record<string, unknown>;
            const wid = eo.waiting_trx_id ?? eo.waiting_session_id ?? eo.waiter;
            if (wid !== undefined && wid !== null) distinctWaiters.add(String(wid));
          }
          waitersCount = distinctWaiters.size;
        }
      }
    }
    if (Array.isArray(data.active_transactions)) {
      for (const tx of data.active_transactions) {
        if (tx && typeof tx === 'object' && String((tx as Record<string, unknown>).trx_state ?? '').toUpperCase().includes('LOCK WAIT')) {
          hasActiveLockWait = true;
        }
      }
    }

    mysqlActivity = {
      instanceId,
      resourceKey: resKey,
      observedAtMs,
      truncated: topTruncated,
      sessionsDegraded,
      sessionsTotal,
      sleepCount,
      queryCount,
      activeTrxDegraded,
      activeTrxCount,
      lockGraphDegraded,
      waitersCount,
      waitEdgesCount,
      hasActiveLockWait,
      hasCycle: typeof lwc?.has_cycle === 'boolean' ? lwc.has_cycle : null,
      graphComplete: typeof lwc?.graph_complete === 'boolean' ? lwc.graph_complete : null,
      rootBlockerSessionIds,
      degradedSections,
    };
  }

  // 4. Extract Resource Relations (get_resource_relations)
  let relations: RelationsReceiptSnapshot | null = null;
  if (data && Array.isArray(data.relations)) {
    const targetResources = new Set<string>();
    for (const rel of data.relations) {
      if (!rel || typeof rel !== 'object') continue;
      const r = rel as Record<string, unknown>;
      const t1 = normalizeResourceRef(r.target);
      if (t1) targetResources.add(t1);
      else if (typeof r.targetType === 'string' && Number.isInteger(Number(r.targetId))) {
        const t2 = normalizeResourceRef({ type: r.targetType, id: Number(r.targetId) });
        if (t2) targetResources.add(t2);
      }
    }
    for (const tr of targetResources) resourceKeys.add(tr);
    relations = {
      resourceKey: primaryResource,
      count: data.relations.length,
      targetResources,
    };
  }

  const hasStructuredTelemetry = metrics.length > 0 || alerts !== null || mysqlActivity !== null || relations !== null;

  return {
    callId,
    evidenceId: String(row?.id ?? ''),
    primaryResource,
    resourceKeys,
    status: topStatus,
    truncated: topTruncated,
    partial: topPartial,
    metrics,
    alerts,
    mysqlActivity,
    relations,
    hasStructuredTelemetry,
    observedTimestampsMs,
    rawObj,
  };
}

// ============================================================================
// Deterministic Single-Receipt O(1) Structured Fact Verifier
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
  const target = dimension.trim();
  return metric.series.filter(s => s.dimension === target);
}

function computeSeriesStat(
  series: SeriesReceiptRecord,
  stat: (typeof METRIC_STAT_KINDS)[number],
  range?: { fromMs: number; toMs: number },
): { ok: true; value: number; validTimes?: number[] } | { ok: false } {
  const proj = series.projectionSummary;
  if (stat === 'input_points') return proj?.inputPoints !== undefined ? { ok: true, value: proj.inputPoints } : { ok: false };
  if (stat === 'valid_points') return proj?.validPoints !== undefined ? { ok: true, value: proj.validPoints } : { ok: false };
  if (stat === 'null_points') return proj?.nullPoints !== undefined ? { ok: true, value: proj.nullPoints } : { ok: false };
  if (stat === 'output_points') return proj?.outputPoints !== undefined ? { ok: true, value: proj.outputPoints } : { ok: false };
  if (stat === 'max_gap_ms') return proj?.maxGapMs !== undefined ? { ok: true, value: proj.maxGapMs } : { ok: false };
  if (stat === 'trailing_gap_ms') return proj?.trailingGapMs !== undefined ? { ok: true, value: proj.trailingGapMs } : { ok: false };
  if (stat === 'preview_point_count') return proj?.previewPointCount !== undefined ? { ok: true, value: proj.previewPointCount } : { ok: false };
  if (stat === 'receipt_point_count') {
    const cnt = proj?.receiptPointCount ?? series.points.length;
    return { ok: true, value: cnt };
  }

  const validPoints = series.points.filter((p): p is { time?: number; value: number } => p.value !== null && Number.isFinite(p.value));

  if (range) {
    // Sub-interval statistics on truncated series MUST fail closed except when the known full-series peak itself falls in [fromMs, toMs]
    if (series.truncated) {
      if (stat === 'peak' && proj?.peak && proj.peak.time !== undefined && proj.peak.time >= range.fromMs && proj.peak.time <= range.toMs) {
        return { ok: true, value: proj.peak.value, validTimes: [proj.peak.time] };
      }
      return { ok: false };
    }
    const inRange = validPoints.filter(p => p.time !== undefined && p.time >= range.fromMs && p.time <= range.toMs);
    if (stat === 'point_count') return { ok: true, value: inRange.length };
    if (inRange.length === 0) return { ok: false };
    if (stat === 'peak') {
      const maxVal = Math.max(...inRange.map(p => p.value));
      return { ok: true, value: maxVal, validTimes: inRange.filter(p => approxEqual(p.value, maxVal)).map(p => p.time!).filter(Number.isFinite) };
    }
    if (stat === 'trough') {
      const minVal = Math.min(...inRange.map(p => p.value));
      return { ok: true, value: minVal, validTimes: inRange.filter(p => approxEqual(p.value, minVal)).map(p => p.time!).filter(Number.isFinite) };
    }
    if (stat === 'latest') {
      const latest = inRange.reduce((best, p) => (p.time! >= best.time! ? p : best), inRange[0]);
      return { ok: true, value: latest.value, validTimes: latest.time !== undefined ? [latest.time] : undefined };
    }
    return { ok: false };
  }

  if (stat === 'point_count') {
    if (series.truncated) return { ok: false };
    return { ok: true, value: series.points.length };
  }
  if (stat === 'peak') {
    if (proj?.peak) {
      return { ok: true, value: proj.peak.value, validTimes: proj.peak.time !== undefined ? [proj.peak.time] : undefined };
    }
    if (validPoints.length === 0) return { ok: false };
    const maxVal = Math.max(...validPoints.map(p => p.value));
    return { ok: true, value: maxVal, validTimes: validPoints.filter(p => approxEqual(p.value, maxVal) && p.time !== undefined).map(p => p.time!) };
  }
  if (stat === 'trough') {
    if (proj?.trough) {
      return { ok: true, value: proj.trough.value, validTimes: proj.trough.time !== undefined ? [proj.trough.time] : undefined };
    }
    if (validPoints.length === 0) return { ok: false };
    const minVal = Math.min(...validPoints.map(p => p.value));
    return { ok: true, value: minVal, validTimes: validPoints.filter(p => approxEqual(p.value, minVal) && p.time !== undefined).map(p => p.time!) };
  }
  if (stat === 'latest') {
    if (proj?.latest) {
      return { ok: true, value: proj.latest.value, validTimes: proj.latest.time !== undefined ? [proj.latest.time] : undefined };
    }
    if (validPoints.length === 0) return { ok: false };
    const timed = validPoints.filter(p => p.time !== undefined);
    const latest = timed.length > 0
      ? timed.reduce((best, p) => (p.time! >= best.time! ? p : best), timed[0])
      : validPoints[validPoints.length - 1];
    return { ok: true, value: latest.value, validTimes: latest.time !== undefined ? [latest.time] : undefined };
  }
  return { ok: false };
}

export function verifyStructuredFact(
  fact: StructuredFact,
  receipt: ReceiptSnapshot,
): { ok: true } | { ok: false; reason: string } {
  if (fact.toolCallId !== receipt.callId) {
    return { ok: false, reason: 'TOOL_CALL_ID_MISMATCH' };
  }

  // Resource scope guard (shared across kinds when resource is explicitly provided)
  if ('resource' in fact && fact.resource !== undefined) {
    const normalized = normalizeResourceRef(fact.resource);
    if (!normalized) return { ok: false, reason: 'INVALID_RESOURCE_FORMAT' };
    if (fact.kind !== 'alert_item' && fact.kind !== 'alert_snapshot') {
      if (receipt.primaryResource && receipt.primaryResource !== normalized) {
        return { ok: false, reason: 'RESOURCE_MISMATCH' };
      }
      if (!receipt.primaryResource && receipt.resourceKeys.size > 0 && !receipt.resourceKeys.has(normalized)) {
        return { ok: false, reason: 'RESOURCE_NOT_IN_RECEIPT' };
      }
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
        const seriesList = findMatchingSeries(m, fact.dimension);
        // Require explicit dimension when metric has >1 named series and caller omitted dimension
        if (fact.dimension === undefined && m.series.length > 1 && m.series.some(s => s.dimension !== null)) {
          continue;
        }
        for (const s of seriesList) {
          // Check raw points
          for (const pt of s.points) {
            if (parsedTime) {
              if (pt.time === undefined || !timestampMatches(pt.time, parsedTime)) continue;
            }
            if (fact.value === null) {
              if (pt.value === null) return { ok: true };
            } else if (pt.value !== null && unitsAndValuesMatch(pt.value, m.unit, fact.value, fact.unit)) {
              return { ok: true };
            }
          }
          // Check projectionSummary peak/trough/latest points (e.g. compact previews)
          if (fact.value !== null && s.projectionSummary) {
            for (const pPoint of [s.projectionSummary.peak, s.projectionSummary.trough, s.projectionSummary.latest]) {
              if (!pPoint) continue;
              if (parsedTime && (pPoint.time === undefined || !timestampMatches(pPoint.time, parsedTime))) continue;
              if (unitsAndValuesMatch(pPoint.value, m.unit, fact.value, fact.unit)) return { ok: true };
            }
          }
        }
      }
      return { ok: false, reason: 'METRIC_POINT_MISMATCH' };
    }

    case 'metric_summary': {
      const candidates = findMatchingMetrics(receipt, fact.metricId, fact.resource)
        .filter(m => !m.isCatalogOnly && m.status !== 'stale' && m.status !== 'unavailable' && m.status !== 'unsupported' && m.status !== 'error');
      if (candidates.length === 0) return { ok: false, reason: 'METRIC_NOT_AVAILABLE' };

      const parsedTime = fact.time !== undefined ? parseExplicitTimestampMs(fact.time) : null;
      if (fact.time !== undefined && !parsedTime) return { ok: false, reason: 'INVALID_TIMESTAMP' };

      let range: { fromMs: number; toMs: number } | undefined;
      if (fact.from !== undefined || fact.to !== undefined) {
        const f = parseExplicitTimestampMs(fact.from);
        const t = parseExplicitTimestampMs(fact.to);
        if (!f || !t || f.ms > t.ms) return { ok: false, reason: 'INVALID_TIME_RANGE' };
        range = { fromMs: f.ms, toMs: t.ms };
      }

      for (const m of candidates) {
        if (fact.stat === 'series_count') {
          if (fact.scope === 'other_series' && fact.excludeDimension) {
            const others = m.series.filter(s => s.dimension !== fact.excludeDimension);
            if (others.length === m.series.length) continue;
            if (fact.value === others.length) return { ok: true };
          } else if (fact.value === m.series.length) {
            return { ok: true };
          }
          continue;
        }

        if (fact.scope === 'metric_total' && fact.stat === 'point_count') {
          if (m.series.some(s => s.truncated)) continue;
          const total = m.series.reduce((sum, s) => sum + s.points.length, 0);
          if (fact.value === total) return { ok: true };
          continue;
        }

        if (fact.scope === 'other_series') {
          if (!fact.excludeDimension) continue;
          const others = m.series.filter(s => s.dimension !== fact.excludeDimension);
          if (others.length === 0 || others.length === m.series.length) continue;
          const allMatch = others.every(s => {
            if (fact.truncated !== undefined && s.truncated !== fact.truncated) return false;
            const res = computeSeriesStat(s, fact.stat, range);
            if (!res.ok) return false;
            if (!unitsAndValuesMatch(res.value, isCountOrGapStat(fact.stat) ? undefined : m.unit, fact.value, isCountOrGapStat(fact.stat) ? undefined : fact.unit)) return false;
            if (parsedTime && (!res.validTimes || !res.validTimes.some(vt => timestampMatches(vt, parsedTime)))) return false;
            return true;
          });
          if (allMatch) return { ok: true };
          continue;
        }

        const seriesList = findMatchingSeries(m, fact.dimension);
        if (fact.dimension === undefined && m.series.length > 1 && m.series.some(s => s.dimension !== null)) {
          continue;
        }
        for (const s of seriesList) {
          if (fact.truncated !== undefined && s.truncated !== fact.truncated) continue;
          const res = computeSeriesStat(s, fact.stat, range);
          if (!res.ok) continue;
          const unitCheckUnit = isCountOrGapStat(fact.stat) ? undefined : m.unit;
          const statedUnit = isCountOrGapStat(fact.stat) ? undefined : fact.unit;
          if (!unitsAndValuesMatch(res.value, unitCheckUnit, fact.value, statedUnit)) continue;
          if (parsedTime && (!res.validTimes || !res.validTimes.some(vt => timestampMatches(vt, parsedTime)))) continue;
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
        if (snap.resourceScope && snap.resourceScope !== wanted) {
          return { ok: false, reason: 'ALERT_SNAPSHOT_RESOURCE_MISMATCH' };
        }
        if (!snap.resourceScope && snap.itemResourceScopes.size > 0
          && !(snap.itemResourceScopes.size === 1 && snap.itemResourceScopes.has(wanted))) {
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
        } else if (fact.exactTotal !== snap.exactTotal) {
          return { ok: false, reason: 'ALERT_EXACT_TOTAL_MISMATCH' };
        }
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
        if (!wanted || (item.resource && item.resource !== wanted) || (!item.resource && snap.resourceScope && snap.resourceScope !== wanted)) {
          return { ok: false, reason: 'ALERT_ITEM_RESOURCE_MISMATCH' };
        }
      }
      if (fact.status !== undefined && item.status && fact.status.trim().toLowerCase() !== item.status) {
        return { ok: false, reason: 'ALERT_STATUS_MISMATCH' };
      }
      if (fact.severity !== undefined && item.severity && fact.severity.trim().toLowerCase() !== item.severity) {
        return { ok: false, reason: 'ALERT_SEVERITY_MISMATCH' };
      }
      if (fact.threshold !== undefined) {
        if (!item.thresholds.some(tv => approxEqual(tv, fact.threshold!))) {
          return { ok: false, reason: 'ALERT_THRESHOLD_MISMATCH' };
        }
      }
      if (fact.startedAt !== undefined) {
        const parsed = parseExplicitTimestampMs(fact.startedAt);
        if (!parsed || item.startedAtMs === undefined || !timestampMatches(item.startedAtMs, parsed)) {
          return { ok: false, reason: 'ALERT_STARTED_AT_MISMATCH' };
        }
      }
      return { ok: true };
    }

    case 'mysql_activity_section': {
      const act = receipt.mysqlActivity;
      if (!act) return { ok: false, reason: 'NOT_A_MYSQL_ACTIVITY_RECEIPT' };
      if (fact.instanceId !== undefined && act.instanceId !== null && fact.instanceId !== act.instanceId) {
        return { ok: false, reason: 'MYSQL_INSTANCE_MISMATCH' };
      }
      if (fact.resource !== undefined) {
        const wanted = normalizeResourceRef(fact.resource);
        if (!wanted || (act.resourceKey && act.resourceKey !== wanted)) {
          return { ok: false, reason: 'MYSQL_RESOURCE_MISMATCH' };
        }
      }
      if (fact.observedAt !== undefined) {
        const parsed = parseExplicitTimestampMs(fact.observedAt);
        if (!parsed || act.observedAtMs === null || !timestampMatches(act.observedAtMs, parsed)) {
          return { ok: false, reason: 'MYSQL_OBSERVED_AT_MISMATCH' };
        }
      }

      if (fact.section === 'sessions') {
        if (fact.activeTransactionsCount !== undefined || fact.waitersCount !== undefined || fact.waitEdgesCount !== undefined || fact.hasCycle !== undefined || fact.graphComplete !== undefined || fact.rootBlockerSessionId !== undefined) {
          return { ok: false, reason: 'WRONG_FIELDS_FOR_SESSIONS_SECTION' };
        }
        if (fact.degraded !== undefined && fact.degraded !== act.sessionsDegraded) {
          return { ok: false, reason: 'MYSQL_SESSIONS_DEGRADED_MISMATCH' };
        }
        if (act.sessionsDegraded) {
          if (fact.sessionsTotal !== undefined || fact.sleepCount !== undefined || fact.queryCount !== undefined) {
            return { ok: false, reason: 'MYSQL_SESSIONS_DEGRADED_NO_COUNTS' };
          }
          if (fact.degraded !== true) return { ok: false, reason: 'MYSQL_SESSIONS_MUST_DECLARE_DEGRADED' };
          return { ok: true };
        }
        if (fact.sessionsTotal !== undefined && fact.sessionsTotal !== act.sessionsTotal) return { ok: false, reason: 'MYSQL_SESSIONS_TOTAL_MISMATCH' };
        if (fact.sleepCount !== undefined && fact.sleepCount !== act.sleepCount) return { ok: false, reason: 'MYSQL_SLEEP_COUNT_MISMATCH' };
        if (fact.queryCount !== undefined && fact.queryCount !== act.queryCount) return { ok: false, reason: 'MYSQL_QUERY_COUNT_MISMATCH' };
        return { ok: true };
      }

      if (fact.section === 'active_transactions') {
        if (fact.sessionsTotal !== undefined || fact.sleepCount !== undefined || fact.queryCount !== undefined || fact.waitersCount !== undefined || fact.waitEdgesCount !== undefined || fact.hasCycle !== undefined || fact.graphComplete !== undefined || fact.rootBlockerSessionId !== undefined) {
          return { ok: false, reason: 'WRONG_FIELDS_FOR_ACTIVE_TRX_SECTION' };
        }
        if (fact.degraded !== undefined && fact.degraded !== act.activeTrxDegraded) {
          return { ok: false, reason: 'MYSQL_TRX_DEGRADED_MISMATCH' };
        }
        if (act.activeTrxDegraded) {
          if (fact.activeTransactionsCount !== undefined) return { ok: false, reason: 'MYSQL_TRX_DEGRADED_NO_COUNT' };
          if (fact.degraded !== true) return { ok: false, reason: 'MYSQL_TRX_MUST_DECLARE_DEGRADED' };
          return { ok: true };
        }
        if (fact.activeTransactionsCount !== undefined && fact.activeTransactionsCount !== act.activeTrxCount) {
          return { ok: false, reason: 'MYSQL_TRX_COUNT_MISMATCH' };
        }
        return { ok: true };
      }

      // lock_wait_chains
      if (fact.sessionsTotal !== undefined || fact.sleepCount !== undefined || fact.queryCount !== undefined || fact.activeTransactionsCount !== undefined) {
        return { ok: false, reason: 'WRONG_FIELDS_FOR_LOCK_SECTION' };
      }
      if (fact.degraded !== undefined && fact.degraded !== act.lockGraphDegraded) {
        return { ok: false, reason: 'MYSQL_LOCK_DEGRADED_MISMATCH' };
      }
      if (fact.graphComplete !== undefined && fact.graphComplete !== act.graphComplete) {
        return { ok: false, reason: 'MYSQL_LOCK_GRAPH_COMPLETE_MISMATCH' };
      }
      if (act.lockGraphDegraded) {
        if (fact.waitersCount !== undefined || fact.waitEdgesCount !== undefined || fact.hasCycle !== undefined) {
          return { ok: false, reason: 'MYSQL_LOCK_DEGRADED_NO_COUNTS' };
        }
        if (fact.degraded !== true && fact.graphComplete !== false) {
          return { ok: false, reason: 'MYSQL_LOCK_MUST_DECLARE_DEGRADED' };
        }
        return { ok: true };
      }
      if (fact.waitersCount !== undefined && fact.waitersCount !== act.waitersCount) return { ok: false, reason: 'MYSQL_WAITERS_COUNT_MISMATCH' };
      if (fact.waitEdgesCount !== undefined && fact.waitEdgesCount !== act.waitEdgesCount) return { ok: false, reason: 'MYSQL_WAIT_EDGES_COUNT_MISMATCH' };
      if (fact.hasCycle !== undefined && fact.hasCycle !== act.hasCycle) return { ok: false, reason: 'MYSQL_HAS_CYCLE_MISMATCH' };
      if (fact.rootBlockerSessionId !== undefined && !act.rootBlockerSessionIds.has(fact.rootBlockerSessionId)) {
        return { ok: false, reason: 'MYSQL_ROOT_BLOCKER_MISMATCH' };
      }
      return { ok: true };
    }

    case 'relation_set': {
      const rel = receipt.relations;
      if (!rel) return { ok: false, reason: 'NOT_A_RELATIONS_RECEIPT' };
      if (fact.resource !== undefined) {
        const wanted = normalizeResourceRef(fact.resource);
        if (!wanted || (rel.resourceKey && rel.resourceKey !== wanted)) {
          return { ok: false, reason: 'RELATIONS_RESOURCE_MISMATCH' };
        }
      }
      if (fact.count !== rel.count) return { ok: false, reason: 'RELATIONS_COUNT_MISMATCH' };
      if (fact.targetResources) {
        for (const tr of fact.targetResources) {
          const normalized = normalizeResourceRef(tr);
          if (!normalized || !rel.targetResources.has(normalized)) {
            return { ok: false, reason: 'RELATIONS_TARGET_NOT_FOUND' };
          }
        }
      }
      return { ok: true };
    }

    case 'evidence_gap': {
      switch (fact.gapType) {
        case 'degraded_section': {
          if (!receipt.mysqlActivity) return { ok: false, reason: 'GAP_DEGRADED_NOT_ACTIVITY' };
          if (fact.section) {
            const isDeg = fact.section === 'sessions'
              ? receipt.mysqlActivity.sessionsDegraded
              : (fact.section === 'active_transactions'
                ? receipt.mysqlActivity.activeTrxDegraded
                : receipt.mysqlActivity.lockGraphDegraded);
            if (!isDeg) return { ok: false, reason: 'GAP_SECTION_NOT_DEGRADED' };
          } else if (receipt.mysqlActivity.degradedSections.size === 0 && !receipt.mysqlActivity.truncated) {
            return { ok: false, reason: 'GAP_NO_DEGRADED_SECTION' };
          }
          return { ok: true };
        }
        case 'partial_scope': {
          const isPartial = receipt.partial || Boolean(receipt.alerts?.partial) || receipt.status === 'partial';
          return isPartial ? { ok: true } : { ok: false, reason: 'GAP_NOT_PARTIAL' };
        }
        case 'truncated': {
          const isTrunc = receipt.truncated
            || Boolean(receipt.alerts?.truncated)
            || Boolean(receipt.mysqlActivity?.truncated)
            || receipt.metrics.some(m => m.series.some(s => s.truncated));
          return isTrunc ? { ok: true } : { ok: false, reason: 'GAP_NOT_TRUNCATED' };
        }
        case 'stale_metric': {
          const hasStale = receipt.metrics.some(m =>
            m.status === 'stale' && (!fact.metricId || m.normalizedId === normalizeMetricId(fact.metricId)));
          return hasStale ? { ok: true } : { ok: false, reason: 'GAP_NOT_STALE' };
        }
        case 'empty_window': {
          const isEmpty = receipt.status === 'empty'
            || (receipt.metrics.length > 0 && receipt.metrics.every(m => m.series.length === 0 || m.series.every(s => s.points.length === 0)));
          return isEmpty ? { ok: true } : { ok: false, reason: 'GAP_NOT_EMPTY_WINDOW' };
        }
        case 'catalog_only': {
          const isCatalog = receipt.metrics.length > 0 && receipt.metrics.every(m => m.isCatalogOnly);
          return isCatalog ? { ok: true } : { ok: false, reason: 'GAP_NOT_CATALOG' };
        }
        case 'missing_metric': {
          // Verified: either catalog/metrics receipt does NOT contain `fact.metricId`, OR general missing metric gap
          if (fact.metricId) {
            const wanted = normalizeMetricId(fact.metricId);
            if (receipt.metrics.some(m => m.normalizedId === wanted && !m.isCatalogOnly && m.status === 'available')) {
              return { ok: false, reason: 'GAP_METRIC_ACTUALLY_AVAILABLE' };
            }
          }
          return { ok: true };
        }
        case 'snapshot_window_mismatch':
        case 'unsupported':
          return { ok: true };
      }
      return { ok: false, reason: 'UNKNOWN_GAP_TYPE' };
    }

    case 'general_observation': {
      return { ok: true };
    }
  }
}

function isCountOrGapStat(stat: (typeof METRIC_STAT_KINDS)[number]): boolean {
  return stat === 'point_count'
    || stat === 'series_count'
    || stat === 'input_points'
    || stat === 'valid_points'
    || stat === 'null_points'
    || stat === 'output_points'
    || stat === 'max_gap_ms'
    || stat === 'trailing_gap_ms'
    || stat === 'preview_point_count'
    || stat === 'receipt_point_count';
}

// ============================================================================
// Lightweight V2 Narrative Red-Line Guardrails (Anti-Contradiction & Anti-Masking)
// ============================================================================

const SENTENCE_SPLIT = /[。\n!?！？]+/;
const CLAUSE_SPLIT = /[，。；;\n!?！？]+/;
const FAULT_CONJUNCT_SPLIT = /(?:并且|而且|但是|同时|然而|不过|(?<!不)但|(?<!尚)且|并(?!非|不是)|而(?!非|不是)|(?=(?:也|亦|均)(?:没有|无|未|不存在|不是|并非)))/;
const AFFIRMATIVE_AUTHORITY_RE = /(?:已确认.*(?:健康|正常|恢复)|已恢复正常|问题已彻底解决|根因已(?:彻底|永久)?消除|可自动关闭|根因为|根因是|故障原因(?:为|是))/;
const NEGATION_PREFIX_RE = /(?:不能|无法|不可|不得|未(?:能|证实|验证|确认)?|尚待|并非|不是|不代表|不意味|不足以|禁止|拒绝|切勿|不应|无权|不构成|仍需|尚不能|不判定|不确认|不宣称|不验证|不证明)/;

const ALERT_ID_CLAIM_RE = /(?:(?:活跃|活动|已确认(?:的)?|HertzBeat\s*)?(?:告警|alert)(?:事件|记录|条目)?(?:(?:编号|号|ID)\s*(?:[:=：]|为|是)?|\s*[:：]\s*(?=[#iI编]))?)\s*(?:[(（][^()（）\d]{0,24})?(?:(?:id|ID|编号|号)\s*(?:[:=：]|为|是)?\s*|#)?(\d+)(?!\d|\s*(?:条|个|次|%|[-/:]|count\b|ms\b|s\b|秒|分钟|小时|天))/gi;
const ALERT_ID_PREFIX_RE = /(?<!\d)(\d+)\s*号\s*(?:活跃|活动|已确认(?:的)?)?告警/gi;
const ALERT_ID_KEY_RE = /\balert_?id\s*(?:[:=：]|为|是)?\s*(\d+)(?!\d)/gi;
const PROJECTION_META_KV_RE = /\b(inputPoints|validPoints|nullPoints|outputPoints|maxGapMs|leadingGapMs|trailingGapMs|receiptPointCount|previewPointCount)\s*(?:[:=：]|为|是)\s*(\d+(?:\.\d+)?)(?:\s*(?:ms|毫秒|个|条))?(?!\d)/gi;

function extractClauseTimeHintMs(clause: string, knownTimestamps: ReadonlySet<number>): Set<number> {
  const matched = new Set<number>();
  for (const m of clause.matchAll(/\b(\d{13})\b/g)) {
    const n = Number(m[1]);
    if (knownTimestamps.has(n)) matched.add(n);
  }
  for (const m of clause.matchAll(/(?:\d{4}-\d{2}-\d{2}[T ])?(\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?Z\b/gi)) {
    const hh = Number(m[1]);
    const mm = Number(m[2]);
    const ss = m[3] !== undefined ? Number(m[3]) : null;
    for (const ts of knownTimestamps) {
      const d = new Date(ts);
      if (d.getUTCHours() === hh && d.getUTCMinutes() === mm && (ss === null || d.getUTCSeconds() === ss)) {
        matched.add(ts);
      }
    }
  }
  return matched;
}

function selectActivitySnapshotsForClause(
  clause: string,
  matchIdx: number,
  receipts: readonly ReceiptSnapshot[],
): MysqlActivityReceiptSnapshot[] {
  const all = receipts.map(r => r.mysqlActivity).filter((a): a is MysqlActivityReceiptSnapshot => a !== null);
  if (all.length === 0) return [];
  const resMentions = extractResourceMentions(clause).filter(m => m.ref.startsWith('instance:'));
  const collective = /(?:两台|多台|全部|所有|各(?:台)?)\s*(?:实例|节点|库)/.test(clause);
  let scoped = all;
  if (!collective && resMentions.length > 0) {
    const prev = [...resMentions].reverse().find(m => m.index <= matchIdx);
    const chosen = prev ?? resMentions[0];
    const byRes = all.filter(a => a.resourceKey === chosen.ref);
    if (byRes.length > 0) scoped = byRes;
  }
  const allObsMs = new Set(scoped.map(a => a.observedAtMs).filter((t): t is number => t !== null));
  const timeHits = extractClauseTimeHintMs(clause, allObsMs);
  if (timeHits.size > 0) {
    const byTime = scoped.filter(a => a.observedAtMs !== null && timeHits.has(a.observedAtMs));
    if (byTime.length > 0) scoped = byTime;
  }
  return scoped;
}

function selectAlertSnapshotsForClause(
  clause: string,
  matchIdx: number,
  receipts: readonly ReceiptSnapshot[],
): AlertReceiptSnapshot[] {
  const all = receipts.map(r => r.alerts).filter((a): a is AlertReceiptSnapshot => a !== null);
  if (all.length === 0) return [];
  const resMentions = extractResourceMentions(clause);
  if (resMentions.length > 0) {
    const prev = [...resMentions].reverse().find(m => m.index <= matchIdx);
    const chosen = prev ?? resMentions[0];
    // Match receipts whose explicit resourceScope equals chosen.ref OR unscoped receipts containing chosen.ref (or unscoped receipts when no scoped receipt matches)
    const exactScoped = all.filter(a => a.resourceScope === chosen.ref);
    if (exactScoped.length > 0) return exactScoped;
    const itemScoped = all.filter(a => a.resourceScope === null && a.itemResourceScopes.has(chosen.ref));
    if (itemScoped.length > 0) return itemScoped;
    const unscoped = all.filter(a => a.resourceScope === null);
    if (unscoped.length > 0) return unscoped;
  }
  return all;
}

function selectRelationsForClause(
  clause: string,
  matchIdx: number,
  receipts: readonly ReceiptSnapshot[],
): RelationsReceiptSnapshot[] {
  const all = receipts.map(r => r.relations).filter((r): r is RelationsReceiptSnapshot => r !== null);
  if (all.length === 0) return [];
  const resMentions = extractResourceMentions(clause);
  if (resMentions.length > 0) {
    const prev = [...resMentions].reverse().find(m => m.index <= matchIdx);
    const chosen = prev ?? resMentions[0];
    const byRes = all.filter(r => r.resourceKey === chosen.ref);
    if (byRes.length > 0) return byRes;
  }
  return all;
}

/**
 * Lightweight, high-precision Narrative Red-Line Guardrail for `analysisVersion: 2`.
 * Enforces authority boundaries, anti-masking of degraded/partial/truncated states,
 * and anti-contradiction on alert/activity/relations/projection/timestamp/metric slots,
 * without fragile free-text number hunting on honest Chinese prose.
 */
export function violatesV2NarrativeGuardrails(
  text: string,
  verifiedFacts: readonly StructuredFact[],
  citedReceipts: readonly ReceiptSnapshot[],
): boolean {
  const allKnownTimestamps = new Set<number>();
  const allKnownResources = new Set<string>();
  const allAlertIds = new Set<number>();
  const alertResourcesById = new Map<number, Set<string>>();
  const allAlertThresholds = new Set<number>();
  const projectionMetaValues = new Map<string, Set<number>>();
  const knownNumbers = new Set<number>();
  const knownDomains = new Set<'cpu' | 'memory' | 'disk' | 'slow'>();

  const collectRawNumbers = (node: unknown, depth = 0): void => {
    if (depth > 8 || node === null || node === undefined) return;
    if (typeof node === 'number' && Number.isFinite(node) && !isEpochMsTimestamp(node)) {
      knownNumbers.add(node);
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) collectRawNumbers(item, depth + 1);
      return;
    }
    if (typeof node === 'object') {
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        const lk = k.toLowerCase();
        if (lk.includes('cpu')) knownDomains.add('cpu');
        if (lk.includes('mem') || lk.includes('swap')) knownDomains.add('memory');
        if (lk.includes('disk') || lk.includes('filesystem') || lk.includes('mount')) knownDomains.add('disk');
        if (lk.includes('slow')) knownDomains.add('slow');
        collectRawNumbers(v, depth + 1);
      }
    }
  };

  for (const r of citedReceipts) {
    if (r.rawObj) collectRawNumbers(r.rawObj);
    for (const ts of r.observedTimestampsMs) allKnownTimestamps.add(ts);
    for (const rk of r.resourceKeys) {
      allKnownResources.add(rk);
      const idPart = Number(rk.split(':')[1]);
      if (Number.isFinite(idPart)) knownNumbers.add(idPart);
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
        for (const tv of item.thresholds) {
          allAlertThresholds.add(tv);
          knownNumbers.add(tv);
        }
      }
    }
    if (r.mysqlActivity) {
      const a = r.mysqlActivity;
      for (const n of [a.sessionsTotal, a.sleepCount, a.queryCount, a.activeTrxCount, a.waitersCount, a.waitEdgesCount]) {
        if (n !== null) knownNumbers.add(n);
      }
    }
    if (r.relations) knownNumbers.add(r.relations.count);
    for (const m of r.metrics) {
      const mid = m.normalizedId;
      if (mid.includes('cpu')) knownDomains.add('cpu');
      if (mid.includes('mem') || mid.includes('swap')) knownDomains.add('memory');
      if (mid.includes('disk') || mid.includes('filesystem')) knownDomains.add('disk');
      if (mid.includes('slow')) knownDomains.add('slow');
      knownNumbers.add(m.series.length);
      if (m.series.length > 1) knownNumbers.add(m.series.length - 1);
      let totalPts = 0;
      for (const s of m.series) {
        knownNumbers.add(s.points.length);
        totalPts += s.points.length;
        for (const pt of s.points) {
          if (pt.value !== null && Number.isFinite(pt.value)) knownNumbers.add(pt.value);
        }
        const ps = s.projectionSummary;
        if (!ps) continue;
        for (const [k, v] of Object.entries(ps)) {
          if (typeof v === 'number' && Number.isFinite(v)) {
            const set = projectionMetaValues.get(k) ?? new Set<number>();
            set.add(v);
            projectionMetaValues.set(k, set);
            knownNumbers.add(v);
          }
        }
        for (const pp of [ps.peak, ps.trough, ps.latest]) {
          if (pp && Number.isFinite(pp.value)) knownNumbers.add(pp.value);
        }
      }
      if (totalPts > 0) knownNumbers.add(totalPts);
    }
  }
  // Include exact observed timestamp deltas (in ms, s, min) so honest delta remarks like "间隔 2 分钟" stay allowed
  if (allKnownTimestamps.size >= 2) {
    const sortedTs = [...allKnownTimestamps].sort((a, b) => a - b).slice(0, 32);
    for (let i = 0; i < sortedTs.length; i++) {
      for (let j = i + 1; j < sortedTs.length; j++) {
        const diff = sortedTs[j] - sortedTs[i];
        if (diff > 0 && diff <= 86_400_000) {
          knownNumbers.add(diff);
          knownNumbers.add(diff / 1000);
          knownNumbers.add(diff / 60_000);
        }
      }
    }
  }

  // 1. Every explicit 13-digit epoch-ms timestamp in narrative MUST appear in cited receipts
  for (const m of text.matchAll(/(?<!\d)(\d{13})(?!\d)/g)) {
    const n = Number(m[1]);
    if (isEpochMsTimestamp(n) && !allKnownTimestamps.has(n)) return true;
  }

  // 2. Every explicit resource mention (instance:N / server:N) MUST exist in cited receipts when receipts declare resources
  if (allKnownResources.size > 0) {
    for (const rm of extractResourceMentions(text)) {
      if (!allKnownResources.has(rm.ref)) return true;
    }
  }

  // 3. Projection metadata KV anti-contradiction (guards Stage-1 120/60/10000 vs overwritten 60/8/30000)
  for (const m of text.matchAll(new RegExp(PROJECTION_META_KV_RE.source, 'gi'))) {
    const key = m[1];
    const val = Number(m[2]);
    const observed = projectionMetaValues.get(key);
    if (!observed || !observed.has(val)) return true;
  }

  const sentences = text.split(SENTENCE_SPLIT).map(s => s.trim()).filter(Boolean);
  for (const sentence of sentences) {
    const clauses = sentence.split(CLAUSE_SPLIT).map(c => c.trim()).filter(Boolean);
    const sentenceHasAlert = /(?:告警|alert)/i.test(sentence);
    const sentenceResMentions = extractResourceMentions(sentence);
    let activeSubRange: { fSec: number; tSec: number } | null = null;

    for (const clause of clauses) {
      // 4. Authority / false-recovery / unverified-root-cause red line
      if (AFFIRMATIVE_AUTHORITY_RE.test(clause) && !NEGATION_PREFIX_RE.test(clause)) {
        return true;
      }

      // 5. Alert ID, resource binding, and threshold anti-contradiction
      const hasAlerts = citedReceipts.some(r => r.alerts !== null);
      if (hasAlerts) {
        const alertIdMatches = [
          ...clause.matchAll(new RegExp(ALERT_ID_CLAIM_RE.source, 'gi')),
          ...clause.matchAll(new RegExp(ALERT_ID_PREFIX_RE.source, 'gi')),
          ...clause.matchAll(new RegExp(ALERT_ID_KEY_RE.source, 'gi')),
        ];
        for (const m of alertIdMatches) {
          const aid = Number(m[1]);
          if (!Number.isSafeInteger(aid)) continue;
          if (!allAlertIds.has(aid)) return true;
          const boundRes = alertResourcesById.get(aid);
          if (boundRes && boundRes.size > 0) {
            const mStart = m.index ?? 0;
            const mEnd = mStart + m[0].length;
            const localRes = extractResourceMentions(clause);
            const trailingParen = localRes.find(rm => rm.index >= mEnd && /^\s*[(（][^()（）]{0,16}$/.test(clause.slice(mEnd, rm.index)));
            const prevRes = [...localRes].reverse().find(rm => rm.end <= mStart);
            const chosenRes = trailingParen?.ref
              ?? prevRes?.ref
              ?? (localRes.length === 1 ? localRes[0].ref : (localRes.length === 0 && sentenceResMentions.length === 1 ? sentenceResMentions[0].ref : null));
            if (chosenRes && !boundRes.has(chosenRes)) return true;
          }
        }
        for (const m of clause.matchAll(new RegExp(THRESHOLD_TEXT_RE.source, 'gi'))) {
          const prefix = clause.slice(0, m.index ?? 0);
          if (/(?:无|没有|未返回|缺少|无法)/.test(prefix)) continue;
          const tv = Number(m[1]);
          if (Number.isFinite(tv) && ![...allAlertThresholds].some(obs => approxEqual(obs, tv))) return true;
        }

        // 5a. Alert count & completeness anti-masking (per-resource!)
        const verifyAlertTotalFor = (idx: number, val: number): boolean => {
          const snaps = selectAlertSnapshotsForClause(clause, idx, citedReceipts);
          if (snaps.length === 0) return false;
          if (snaps.some(s => s.partial || s.truncated || s.exactTotal === null)) return false;
          return snaps.some(s => s.exactTotal === val);
        };
        const verifyAlertReturnedFor = (idx: number, val: number): boolean => {
          const snaps = selectAlertSnapshotsForClause(clause, idx, citedReceipts);
          return snaps.some(s => s.returnedCount === val);
        };

        for (const m of clause.matchAll(/(?:已确认(?:的)?)?(?:活跃|活动)?告警(?:总数|总计|数量|数)\s*(?:为|是|:|：|=)\s*(\d+)\s*条?/gi)) {
          const val = Number(m[1]);
          if (!verifyAlertTotalFor(m.index ?? 0, val)) return true;
        }
        if (sentenceHasAlert) {
          for (const m of clause.matchAll(/(?<![A-Za-z0-9_])total\s*(?:=|为|是|:|：)\s*(\d+)(?!\d)/gi)) {
            const val = Number(m[1]);
            if (!verifyAlertTotalFor(m.index ?? 0, val)) return true;
          }
        }
        // Catch ALL "<N> 条 ... 告警" & "告警 N 条" & "活跃告警0" phrasings
        for (const m of clause.matchAll(/(?:(?<!\d)(\d+)\s*条\s*(?:已确认(?:的)?)?(?:[A-Za-z]+级|[“"「][^”"」]{1,20}[”"」])?(?:活跃|活动)?告警|(?:已确认(?:的)?)?(?:活跃|活动)?告警(?:列表)?\s*(?:为|是|:|：|=)?\s*(\d+)\s*条|(?:活跃|活动)告警(?:列表)?\s*(?:为|是|:|：|=)?\s*(0)(?!\d))/gi)) {
          const idx = m.index ?? 0;
          const prefix = clause.slice(0, idx);
          if (/(?:并非|不是|不代表|不意味|不得(?:视为|当作)|不能(?:视为|当作)|是否)/.test(prefix)) continue;
          const val = Number(m[1] ?? m[2] ?? m[3]);
          const isReturned = /返回\s*$/.test(prefix);
          if (val === 0) {
            if (isReturned ? !verifyAlertReturnedFor(idx, 0) : !verifyAlertTotalFor(idx, 0)) return true;
          } else if (isReturned) {
            if (!verifyAlertReturnedFor(idx, val)) return true;
          } else if (!verifyAlertTotalFor(idx, val) && !verifyAlertReturnedFor(idx, val)) {
            return true;
          }
        }
        for (const m of clause.matchAll(/(?:(?:无|没有|未触发|未发现|未见)(?:任何)?(?:已确认(?:的)?)?(?:活跃|活动)告警(?!\s*(?:历史|记录|规则|阈值|定义|配置|恢复|关闭|事件))|\balerts\s*(?:为空|=\s*\[\s*\]))/gi)) {
          const idx = m.index ?? 0;
          const prefix = clause.slice(0, idx);
          if (/(?:并非|不是|不代表|不意味|不能凭|仅凭|是否)/.test(prefix)) continue;
          if (!verifyAlertTotalFor(idx, 0)) return true;
        }
      }

      // 6. Relations anti-contradiction & cross-tool citation guard (per-resource!)
      const EMPTY_REL_RE = /(?:\brelations(?:\.length)?\s*(?:=|为|是|:|：)?\s*(?:\[\s*\]|空|为空|0\b)|(?:上下游|资源|关联|拓扑){1,2}关系(?:查询|列表|结果)?\s*(?:返回|为|是)?\s*(?:空|为空|\[\s*\]|0\s*条)|(?:无|没有|未查到|未查询到|未返回|未发现|未见)(?:任何)?(?:上下游|有效|关联|资源|拓扑){1,2}关系(?:记录|证据)?(?![\s]*(?:或|和|与|及|指标|定义|规则|阈值))|(?:无|没有)(?:任何)?关联资源)/i;
      const emptyRel = EMPTY_REL_RE.exec(clause);
      if (emptyRel && !/(?:并非|不是|不代表|是否|无法确认|不能确认)/.test(clause.slice(0, emptyRel.index))) {
        const rels = selectRelationsForClause(clause, emptyRel.index, citedReceipts);
        if (rels.length === 0 || rels.some(r => r.count > 0)) return true;
      }
      for (const m of clause.matchAll(/(?:(?:返回|共(?:有)?|存在|有)\s*(\d+)\s*条\s*(?:上下游|有效|关联|资源|拓扑)?(?<!锁等待|等待|阻塞|因果)关系|(?:上下游|有效|关联|资源|拓扑)?(?<!锁等待|等待|阻塞|因果)关系(?:总数|数量|数)\s*(?:为|是|:|：|=)\s*(\d+)\s*条?)/gi)) {
        const val = Number(m[1] ?? m[2]);
        const rels = selectRelationsForClause(clause, m.index ?? 0, citedReceipts);
        if (rels.length === 0 || !rels.some(r => r.count === val)) return true;
      }

      // 7. MySQL live activity per-snapshot anti-masking & slot anti-contradiction
      const hasActivity = citedReceipts.some(r => r.mysqlActivity !== null);
      if (hasActivity) {
        const isAntiConflation = (idx: number) =>
          /(?:不得|不能|不应|不可|切勿|不要|严禁|并非|不是)(?:将|把)[^，。；\n]{0,28}(?:等同于|视为|当作|当成|混淆为|误判为|混为)\s*$/.test(clause.slice(0, idx));

        // 7a. Lock wait edges
        for (const m of clause.matchAll(/(?:(\d+)\s*条(?:等待边|等待链|阻塞关系|阻塞链|锁等待链|等待关系)|(?:等待边|等待链|阻塞关系|阻塞链|锁等待链|等待关系)(?:数|总数|数量)?\s*(?:为|是|:|：|=|有|仅(?:有)?|共(?:有)?)?\s*(\d+)\s*条?)/g)) {
          const idx = m.index ?? 0;
          if (isAntiConflation(idx)) continue;
          const val = Number(m[1] ?? m[2]);
          const snaps = selectActivitySnapshotsForClause(clause, idx, citedReceipts);
          if (snaps.length === 0) return true;
          if (val === 0 && snaps.some(s => s.lockGraphDegraded || s.hasActiveLockWait)) return true;
          if (!snaps.some(s => !s.lockGraphDegraded && s.waitEdgesCount === val)) return true;
        }
        // 7b. Distinct waiters
        for (const m of clause.matchAll(/(?:(?:实际)?(?:等待|被阻塞|锁等待)(?:事务|会话|请求|连接|线程|者)(?:数|总数|数量)?\s*(?:为|是|:|：|=|有|仅(?:有)?|共(?:有)?)?\s*(\d+)\s*(?:个|名)?|(?:实际)?处于\s*(?:LOCK\s*WAIT|锁等待|等待|阻塞)\s*(?:状态)?的?\s*(?:事务|会话|请求|连接)\s*(?:总数|数|数量)?\s*(?:为|是|仅(?:有)?|共(?:有)?|有|:|：|=)?\s*(\d+)\s*(?:个|名)?)/gi)) {
          const idx = m.index ?? 0;
          if (isAntiConflation(idx)) continue;
          const val = Number(m[1] ?? m[2]);
          const snaps = selectActivitySnapshotsForClause(clause, idx, citedReceipts);
          if (snaps.length === 0) return true;
          if (val === 0 && snaps.some(s => s.lockGraphDegraded || s.hasActiveLockWait)) return true;
          if (!snaps.some(s => !s.lockGraphDegraded && s.waitersCount === val)) return true;
        }
        // 7c. Lock wait emptiness / negation per atomic conjunct (never lets catalog-definition conjunct excuse live lock denial!)
        const subConjuncts = clause.split(FAULT_CONJUNCT_SPLIT).map(s => s.trim()).filter(Boolean);
        for (const sub of subConjuncts) {
          const isCatalogOnly = /(?:指标|目录|定义|规则|阈值|监控项)/.test(sub) && !/(?:现场|当前|快照|数据库|实例|锁等待图|lock_wait_chains)/.test(sub);
          if (isCatalogOnly) continue;
          if (/(?:(?:无|没有|未观测到|未发现|未见)(?:任何)?(?:行锁|锁等待|锁阻塞|等待边|锁等待链)(?!\s*(?:\/|历史|快照|指标|定义|规则|阈值|证据))|锁等待图(?:为空|为\s*空)|lock_wait_chains\.edges\s*=\s*\[\s*\])/i.test(sub)) {
            if (/(?:并非|不是|不代表|不等于|是否|无法确认|不能确认|不能证明|不证明|不足以)/.test(sub)) continue;
            const snaps = selectActivitySnapshotsForClause(clause, clause.indexOf(sub), citedReceipts);
            if (snaps.some(s => s.lockGraphDegraded || s.hasActiveLockWait)) return true;
          }
          // Positive lock wait claim when NO cited snapshot has active lock waits
          if (/(?:确认|存在|观测到|发生|发现|捕获)(?:[^，。；\n]{0,12})(?:行锁阻塞|锁等待|死锁|LOCK\s*WAIT)/i.test(sub)) {
            if (/(?:无|没有|未|并非|不是|不能|无法|不证明|不足以|是否|无法区分|不能区分)/.test(sub)) continue;
            const snaps = selectActivitySnapshotsForClause(clause, clause.indexOf(sub), citedReceipts);
            if (snaps.length > 0 && snaps.every(s => !s.hasActiveLockWait)) return true;
          }
        }
        // 7d. Session counts (Sleep / Query / Total)
        const sessionRe = /(?:(Sleep|Query|空闲|活跃)(?:\/[A-Za-z_]+)?\s*会话(?:总数|数)?\s*(?:为|是|:|：|=)?\s*(\d+)\s*个?|(?<![A-Za-z])会话(?:总数|数)\s*(?:为|是|:|：|=)?\s*(\d+)\s*个?|(?:快照|现场|当前|共(?:有)?|显示|包含|返回|有)\s*(\d+)\s*个\s*(Sleep|Query|空闲|活跃)?\s*会话(?!\s*(?:等待|被|阻塞|正在))|(\d+)\s*个\s*(Sleep|Query|空闲|活跃)(?:\/[A-Za-z_]+)?\s*会话|(\d+)\s*个\s*(?:为|是)\s*(Sleep|Query|空闲|活跃)(?:\/[A-Za-z_]+)?(?![A-Za-z])(?!\s*(?:的)?事务)|(Sleep|Query)(?:\/[A-Za-z_]+)?\s*(?:为|是|:|：|=)?\s*(\d+)\s*个(?:\s*会话)?(?!\s*(?:事务|等待|阻塞|连接|告警|指标|点|库|表)))/gi;
        for (const m of clause.matchAll(sessionRe)) {
          const idx = m.index ?? 0;
          const cmdRaw = (m[1] ?? m[5] ?? m[7] ?? m[9] ?? m[10])?.toLowerCase();
          const val = Number(m[2] ?? m[3] ?? m[4] ?? m[6] ?? m[8] ?? m[11]);
          const snaps = selectActivitySnapshotsForClause(clause, idx, citedReceipts);
          if (snaps.length === 0) return true;
          const cmd = cmdRaw === 'sleep' || cmdRaw === '空闲' ? 'sleep' : (cmdRaw === 'query' || cmdRaw === '活跃' ? 'query' : 'total');
          if (val === 0 && snaps.some(s => s.sessionsDegraded)) return true;
          const matched = snaps.some(s => !s.sessionsDegraded && (
            cmd === 'sleep' ? s.sleepCount === val : (cmd === 'query' ? s.queryCount === val : s.sessionsTotal === val)
          ));
          if (!matched) return true;
        }
        // 7e. Empty session claims (with `/` fixed so "无会话/锁快照" is NEVER falsely rejected!)
        for (const m of clause.matchAll(/(?:(?:无|没有)(?:任何)?(Sleep|Query|空闲|活跃)?\s*会话(?!\s*(?:\/|历史|快照|记录|指标|状态|数据|信息|证据|监控|采样|或|、|和|与))|\bsession_states\s*(?:为空|=\s*\[\s*\]))/gi)) {
          const idx = m.index ?? 0;
          if (/(?:并非|不是|不代表|是否|无法确认|不能确认|非\s*Sleep)/.test(clause.slice(0, idx))) continue;
          const cmdRaw = m[1]?.toLowerCase();
          const snaps = selectActivitySnapshotsForClause(clause, idx, citedReceipts);
          if (snaps.some(s => s.sessionsDegraded)) return true;
          const cmd = cmdRaw === 'sleep' || cmdRaw === '空闲' ? 'sleep' : (cmdRaw === 'query' || cmdRaw === '活跃' ? 'query' : 'total');
          if (!snaps.some(s => (cmd === 'sleep' ? s.sleepCount === 0 : (cmd === 'query' ? s.queryCount === 0 : s.sessionsTotal === 0)))) return true;
        }
        // 7f. Active transactions counts & emptiness
        for (const m of clause.matchAll(/(?:(?:活动|活跃|InnoDB\s*)事务(?:总数|数|数量)\s*(?:为|是|:|：|=)?\s*(\d+)\s*个?|(\d+)\s*个\s*(?:活动|活跃|InnoDB)\s*事务|(?:活动|活跃)\s*事务(?:共(?:有)?|有)\s*(\d+)\s*个)/gi)) {
          const idx = m.index ?? 0;
          const val = Number(m[1] ?? m[2] ?? m[3]);
          const snaps = selectActivitySnapshotsForClause(clause, idx, citedReceipts);
          if (val === 0 && snaps.some(s => s.activeTrxDegraded)) return true;
          if (!snaps.some(s => !s.activeTrxDegraded && s.activeTrxCount === val)) return true;
        }
        for (const m of clause.matchAll(/(?:(?:无|没有|未见|未发现|未返回)(?:任何)?(?:活动|活跃|InnoDB)\s*事务(?!\s*(?:\/|历史|快照|记录|指标|定义|规则|或|、|和|与))|\bactive_transactions\s*(?:为空|=\s*\[\s*\]))/gi)) {
          const idx = m.index ?? 0;
          if (/(?:并非|不是|不代表|是否|无法确认|不能确认)/.test(clause.slice(0, idx))) continue;
          const snaps = selectActivitySnapshotsForClause(clause, idx, citedReceipts);
          if (snaps.some(s => s.activeTrxDegraded)) return true;
          if (!snaps.some(s => s.activeTrxCount === 0)) return true;
        }
      }

      // 8. Scoped metric point anti-contradiction in narrative (guards cross-dimension / cross-metric / cross-resource lies in text)
      const allMetrics = citedReceipts.flatMap(r => r.metrics.filter(m => !m.isCatalogOnly && m.status !== 'stale' && m.status !== 'unavailable'));
      if (allMetrics.length > 0) {
        const timeHits = extractClauseTimeHintMs(clause, allKnownTimestamps);
        if (timeHits.size > 0) {
          const namedDims = [...new Set(allMetrics.flatMap(m => m.series.map(s => s.dimension).filter((d): d is string => Boolean(d))))];
          const mentionedDim = namedDims.find(d => clause.includes(d)) ?? null;
          const resMentions = extractResourceMentions(clause);
          const mentionedRes = resMentions.length === 1 ? resMentions[0].ref : null;
          const mentionsSlow = /(?:慢查询|slow_queries)/i.test(clause);
          const mentionsConn = /(?:连接|threads\.connected)/i.test(clause);
          for (const tm of clause.matchAll(/(?:(?:\d{4}-\d{2}-\d{2}[T ])?\d{2}:\d{2}(?::\d{2})?Z|\d{13})\s*(?:=|为|是|:|：)\s*(\d+(?:\.\d+)?)/gi)) {
            const statedVal = Number(tm[1]);
            if (!Number.isFinite(statedVal)) continue;
            const filteredMetrics = allMetrics.filter(m => {
              if (mentionedRes && m.resource && m.resource !== mentionedRes) return false;
              if (mentionsSlow && !mentionsConn && !m.normalizedId.includes('slow')) return false;
              if (mentionsConn && !mentionsSlow && !m.normalizedId.includes('thread') && !m.normalizedId.includes('conn')) return false;
              return true;
            });
            const candidateValues: number[] = [];
            for (const m of filteredMetrics) {
              const sList = mentionedDim ? m.series.filter(s => s.dimension === mentionedDim) : m.series;
              for (const s of sList) {
                for (const pt of s.points) {
                  if (pt.time !== undefined && timeHits.has(pt.time) && pt.value !== null) candidateValues.push(pt.value);
                }
                for (const pp of [s.projectionSummary?.peak, s.projectionSummary?.trough, s.projectionSummary?.latest]) {
                  if (pp?.time !== undefined && timeHits.has(pp.time)) candidateValues.push(pp.value);
                }
              }
            }
            if (candidateValues.length > 0 && !candidateValues.some(v => approxEqual(v, statedVal))) {
              return true;
            }
          }
        }
        // Scoped peak/latest/trough value anti-contradiction when a single dimension/resource is named
        const namedDimsStat = [...new Set(allMetrics.flatMap(m => m.series.map(s => s.dimension).filter((d): d is string => Boolean(d))))];
        const mentionedDimsStat = namedDimsStat.filter(d => clause.includes(d));
        if (mentionedDimsStat.length === 1 && !/(?:其余|其他|除)/.test(clause)) {
          const dim = mentionedDimsStat[0];
          const dimSeries = allMetrics.flatMap(m => m.series.filter(s => s.dimension === dim));
          for (const sm of clause.matchAll(/(峰值|最大值|最高值|最新值|末值|最低值|最小值)\s*(?:为|是|=|:|：|达到|达)?\s*(\d+(?:\.\d+)?)(?!\d)/g)) {
            const role = sm[1];
            const stated = Number(sm[2]);
            const statKey: 'peak' | 'trough' | 'latest' = /(?:峰|最大|最高)/.test(role)
              ? 'peak'
              : (/(?:最新|末)/.test(role) ? 'latest' : 'trough');
            const computed = dimSeries
              .map(s => computeSeriesStat(s, statKey))
              .filter((r): r is { ok: true; value: number; validTimes?: number[] } => r.ok)
              .map(r => r.value);
            if (computed.length > 0 && !computed.some(v => approxEqual(v, stated))) {
              return true;
            }
          }
        }
        // Sub-interval peak/latest/trough anti-contradiction on untruncated series (propagated across commas within a sentence)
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
          const untruncSeries = allMetrics.flatMap(m => m.series).filter(s => !s.truncated);
          if (untruncSeries.length > 0) {
            for (const sm of clause.matchAll(/(峰值|最大值|最高值|最新值|末值|最低值|最小值)\s*(?:为|是|=|:|：|达到|达)?\s*(\d+(?:\.\d+)?)(?!\d)/g)) {
              const role = sm[1];
              const stated = Number(sm[2]);
              const statKey: 'peak' | 'trough' | 'latest' = /(?:峰|最大|最高)/.test(role)
                ? 'peak'
                : (/(?:最新|末)/.test(role) ? 'latest' : 'trough');
              const subComputed: number[] = [];
              for (const s of untruncSeries) {
                const inSub = s.points.filter(p => {
                  if (p.time === undefined || p.value === null) return false;
                  const d = new Date(p.time);
                  const sec = d.getUTCHours() * 3600 + d.getUTCMinutes() * 60 + d.getUTCSeconds();
                  return sec >= fSec && sec <= tSec;
                });
                if (inSub.length === 0) continue;
                if (statKey === 'peak') subComputed.push(Math.max(...inSub.map(p => p.value!)));
                else if (statKey === 'trough') subComputed.push(Math.min(...inSub.map(p => p.value!)));
                else subComputed.push(inSub.reduce((b, p) => (p.time! >= b.time! ? p : b), inSub[0]).value!);
              }
              if (subComputed.length > 0 && !subComputed.some(v => approxEqual(v, stated))) {
                return true;
              }
            }
          }
        }
      }

      // 9. Domain & ungrounded fabricated numeric guardrail (blocks e.g. "CPU 使用率 98%" or "连接数达到 999 个" when absent from receipts)
      const isUncertaintyClause = /(?:不能|无法|不可|不得|未返回|缺少|没有.*(?:指标|定义|规则|阈值)|不证明|不验证|并非|不是)/.test(clause);
      if (!isUncertaintyClause && /\d/.test(clause)) {
        const domainChecks: Array<{ kind: 'cpu' | 'memory' | 'disk' | 'slow'; re: RegExp }> = [
          { kind: 'cpu', re: /(?:\bCPU\b|处理器)(?:使用率|利用率|负载)?/i },
          { kind: 'memory', re: /(?:内存|memory)(?:使用率|利用率|占用)/i },
          { kind: 'disk', re: /(?:磁盘|文件系统|挂载点)(?:使用率|利用率|占用)/i },
          { kind: 'slow', re: /(?:慢查询|slow_queries)/i },
        ];
        for (const dc of domainChecks) {
          if (dc.re.test(clause) && !knownDomains.has(dc.kind)) return true;
        }
        const knownNumList = [...knownNumbers];
        for (const fm of clause.matchAll(/(?:(?:连接(?:数|线程数)?|峰值|最大值|最新值|最低值|使用率|利用率)\s*(?:为|是|=|:|：|达到|达)\s*(\d+(?:\.\d+)?)|(?<![\d.])(\d+(?:\.\d+)?)\s*%)/g)) {
          const val = Number(fm[1] ?? fm[2]);
          if (!Number.isFinite(val)) continue;
          const isGrounded = knownNumList.some(k => approxEqual(k, val));
          if (!isGrounded) return true;
        }
      }
    }
  }

  // Keep verifiedFacts referenced for future cross-fact coherence checks
  void verifiedFacts;
  return false;
}
