import { tb, type TbInfer } from '../validation/typebox-schema.js';
import { unfenceJson } from '@slide/agent-core';
import type { InvestigationResult } from './contracts.js';

const SERVER_LEGACY_METRIC_ALIASES: Record<string, string> = {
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

const text = tb.string().trim().min(1).max(2000);
const refs = tb.array(tb.string().min(1).max(128)).max(20);
const assertion = tb.strictObject({ statement: text, supportingToolCallIds: refs, contradictingToolCallIds: refs });
const schema = tb.strictObject({ analysisVersion: tb.literal(1), summary: text,
  claims: tb.array(assertion).max(30), hypotheses: tb.array(assertion).max(20),
  unresolvedQuestions: tb.array(text).max(30),
  recommendations: tb.array(tb.strictObject({ action: text, priority: tb.enum(['low', 'medium', 'high', 'critical']) })).max(30),
});

// Provider planning is a strict subset of the publication contract. Existing
// valid persisted analyses remain compatible with the original validator.
const concise = tb.string().trim().min(1).max(160);
const shortAssertion = assertion.extend({ statement: concise, supportingToolCallIds: refs.max(4), contradictingToolCallIds: refs.max(4) });
// A requested per-dimension inventory must fit without merging identities or
// dropping raw values to satisfy a short narrative's four-claim limit.
const detailedAssertion = shortAssertion.extend({ statement: text.max(800), supportingToolCallIds: refs.min(1).max(4) });
const providerSchema = schema.extend({ summary: text.max(400), claims: tb.array(detailedAssertion).max(16),
  hypotheses: tb.array(shortAssertion).max(2), unresolvedQuestions: tb.array(text.max(120)).max(4),
  recommendations: tb.array(tb.strictObject({ action: text.max(120), priority: tb.enum(['low', 'medium', 'high', 'critical']) })).max(3),
});

const MODEL_OUTPUT_POLICY = `
Chinese JSON;8192 incl reasoning/closure. Narrative<=4 short claims/~2000 tokens;inventory one/identity/~5000.
FS full resource/mount/device/fs_type;raw used/size,unit,observed_at,quality/accuracy/coverage/freshness. Pair identity/window/time/unit,never index. Missing/duplicate/mismatch unpaired;null/0/failure/stale/partial/estimated/unsupported/unknown literal;size0 no ratio/health. Gaps:unresolvedQuestions. No proof: claims/hypotheses/recommendations=[];例「证据不足」「请补充时间范围」。
Support THIS run's tool_call_id(even without contextReference)/bound current_execution_evidence;copy numeric thresholds/IDs verbatim;nonempty supportingToolCallIds per claim else unresolvedQuestions. No runtime_*/old/omitted/planning summaries as evidence/authority;hypotheses unverified;unknown never healthy.
Final schema (unknown fields reject analysis): ${JSON.stringify(tb.toJSONSchema(providerSchema))}`;
export const MODEL_ANALYSIS_POLICY = `
First batch: current values before metadata/alerts/relations: query_metrics(one core/returned ID; FS used/size together, same narrow window, no series_index) or get_resource_observations(limit:4). discover is definitions only; follow omitted-page routes.${MODEL_OUTPUT_POLICY}`;
export const MONITORING_ANALYSIS_POLICY = `
Read current values via get_resource_observations or discover the available monitoring IDs with query_metrics before querying one. Use explicit ID, dimension, unit and time in numeric claims. Discovery supplies definitions only. Preserve unsupported, stale and incomplete evidence. Published alert counts cover confirmed, authorized records.${MODEL_OUTPUT_POLICY}`;

const UNGROUNDED_METRIC = /\d+(?:\.\d+)?\s*(?:%|ms|MB|GB|KB|MiB|GiB|秒|分钟|次|个|条|核)/i;
const AFFIRMATIVE_CAUSE = /(?:因.+(?:导致|超时|阻塞|失败|异常)|由于.+(?:导致|超时|阻塞|失败)|根因为|根因是|故障原因(?:为|是)|已确认.*健康|已恢复正常)/;
const SENTENCE_SPLIT = /[。\n!?！？]+/;
const CLAUSE_SPLIT = /[，。；;\n!?！？]+/;
const NEGATION_MARKER = /(?:未(?:发现|见|观[测察]到|出现|检测到|捕获|发生|提供|采集到|记录到|暴露|包含|返回)|没有(?:任何)?|无(?:任何)?|缺(?:乏|少)?|不存在(?:任何)?|未发生|并非|并不是|不含|零|0\s*(?:个|条|次))/;
const POST_EMPTY_MARKER = /^[^，。；;\n]{0,40}(?:(?:均|全|都)?为空|为\s*(?:0|零|\[\s*\])|=\s*(?:0|\[\s*\])|(?:数量|总数|计数|条数)\s*(?:为|是|=)\s*0\b|缺少|缺失|未留档|未记录|未捕获|无(?:任何)?(?:等待|阻塞|锁|异常|记录))/;
const DIMENSION_CARDINALITY_AFTER = /^\s*(?:(?:个|条|组)\s*(?:[a-z0-9_.*-]+\s+)?)?(?:返回)?(?:库维度|数据库|实例|节点|主机|设备|挂载点|接口|序列|维度|维|库)/i;
const METRIC_CATALOG_COUNT_AFTER = /^\s*(?:个|条|项)?(?:监控)?指标/;
const POINT_COUNT_AFTER = /^\s*(?:个|条)?(?:有效|原始)?(?:采样点|观测点|样本点|数据点|点)/;
const REMAINDER_BEFORE = /(?:其余|其他|剩余|另外)\s*$/;
const UNIVERSAL_SERIES_CLAUSE = /(?:均|全部|全都|所有)/;
const UNIVERSAL_POINT_COUNT_CLAUSE = /(?:均|全部|全都|所有|各库|各维|各序列|每个|每维|每条|per[\s-]?series|each)/i;
const AGGREGATE_POINT_COUNT_BEFORE = /(?:共(?:计|返回|有|含)?|总(?:计|共|数)?|累计|合计|total)\s*$/i;
const UNCERTAINTY_MARKER = /(?:未观测|不能确认|无法确认|尚待验证|未证实|缺乏.*证据|不足以确定|不能以\s*0\s*(?:补齐|替代|填充|伪装))/;
const FALSE_FLAG_CLAUSE = /(?:均为\s*false|为\s*false|=\s*false|:\s*false)/i;
const EPOCH_MS_MIN = 946_684_800_000; // 2000-01-01T00:00:00.000Z
const EPOCH_MS_MAX = 4_102_444_800_000; // 2100-01-01T00:00:00.000Z
const TIMESTAMP_FIELD_KEY = /^(?:time|timestamp|observed_at|observedat|startedat|endedat|lastseenat|lastsuccessat|from|to|created_at|updated_at)$/i;

function isEpochMsTimestamp(n: number): boolean {
  return Number.isInteger(n) && n >= EPOCH_MS_MIN && n <= EPOCH_MS_MAX;
}

type FaultKind = 'lock' | 'timeout' | 'oom' | 'disk';
const FAULT_PATTERNS: ReadonlyArray<{ kind: FaultKind; claim: RegExp; evidence: RegExp; keyPattern: RegExp }> = [
  {
    kind: 'lock',
    claim: /(?:行锁|死锁|锁等待|锁冲突|表锁|锁定读|deadlock|lock[_\s-]?wait|ER_LOCK)/i,
    evidence: /(?:行锁|死锁|锁等待|锁冲突|表锁|锁定读|lock[_\s-]?wait|deadlock|wait_chain|mutex|innodb_trx|ER_LOCK)/i,
    keyPattern: /(?:deadlock|lock_wait|row_lock|lock_conflict|lock_waits)/i,
  },
  {
    kind: 'timeout',
    claim: /(?:超时|timeout|timed_out)/i,
    evidence: /(?:超时|timeout|timed_out|ER_LOCK_WAIT_TIMEOUT)/i,
    keyPattern: /(?:timeout|timed_out|timeout_events|timeouts|timeout_count)/i,
  },
  {
    kind: 'oom',
    claim: /(?:内存溢出|内存耗尽|\bOOM\b)/i,
    evidence: /(?:oom|out of memory|内存溢出|内存耗尽)/i,
    keyPattern: /(?:^oom$|oom_killed|out_of_memory)/i,
  },
  {
    kind: 'disk',
    claim: /(?:磁盘已?满|空间耗尽|ENOSPC)/i,
    evidence: /(?:enospc|no space left|磁盘已?满|空间耗尽|used_ratio|filesystem)/i,
    keyPattern: /(?:enospc|disk_full|no_space)/i,
  },
];

const METRIC_DOMAINS: ReadonlyArray<{ kind: string; claim: RegExp; evidence: RegExp }> = [
  { kind: 'cpu', claim: /(?:\bcpu\b|处理器|核(?:心)?(?:使用|利用)率)/i, evidence: /(?:\bcpu\b|processor|load_?avg|user_?pct|sys_?pct|iowait|处理器)/i },
  { kind: 'memory', claim: /(?:内存|\bmem(?:ory)?\b)/i, evidence: /(?:\bmem(?:ory)?\b|ram|swap|rss|heap|buffer_pool|内存)/i },
  { kind: 'disk_io', claim: /(?:\biops\b|磁盘\s*I\/?O|读写延迟)/i, evidence: /(?:\biops\b|disk_?io|read_?ops|write_?ops|await|磁盘\s*I\/?O)/i },
  { kind: 'network', claim: /(?:网络(?:带宽|吞吐|丢包|延迟)|丢包率)/i, evidence: /(?:network|net_?rx|net_?tx|packet|drop|bandwidth|nic|网络|丢包|带宽)/i },
  { kind: 'qps_tps', claim: /\b(?:qps|tps)\b/i, evidence: /\b(?:qps|tps|queries_per_sec|transactions_per_sec)\b/i },
];
const GENERIC_METRIC_PREFIX = /^(?:当前|本次|其中|共|合计|总计|平均|最大|最小|最高|最低|所有|全部|系统|指标|观测|检查|实测|结果|整体|总体|该|此|其|的|为|是|有|已|约|达|达到|约达|存在|出现|观测到|记录到|延迟|耗时|响应时间|会话|会话数|会话总数|已用|使用|占用|发生|捕获|以及|和|与|其余|成对值|根分区|used|size|total|free|avail|available|latency|duration|value|count|bytes|by|\s|[0-9.=:(（)）])+$/i;

const DURATION_REGEX = /(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*(ms|毫秒|seconds?|secs?|s|秒|minutes?|mins?|min|分钟)(?![a-zA-Z0-9_])/gi;
const BYTE_SIZE_REGEX = /(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*(TiB|GiB|MiB|KiB|TB|GB|MB|KB|By|bytes|B)(?![a-zA-Z0-9_])/gi;

function parseNumericToken(token: string): number {
  return Number(token.replace(/,/g, ''));
}

function durationToMs(value: number, unit: string): number {
  const u = unit.toLowerCase();
  if (u === 'ms' || u === '毫秒') return value;
  if (u === 's' || u === 'sec' || u === 'secs' || u === 'second' || u === 'seconds' || u === '秒') return value * 1000;
  return value * 60_000;
}

function byteSizeToBytes(value: number, unit: string): number[] {
  const u = unit.toLowerCase();
  if (u === 'b' || u === 'by' || u === 'bytes') return [value];
  if (u === 'kib') return [value * 1024];
  if (u === 'mib') return [value * 1024 ** 2];
  if (u === 'gib') return [value * 1024 ** 3];
  if (u === 'tib') return [value * 1024 ** 4];
  if (u === 'kb') return [value * 1000, value * 1024];
  if (u === 'mb') return [value * 1000 ** 2, value * 1024 ** 2];
  if (u === 'gb') return [value * 1000 ** 3, value * 1024 ** 3];
  if (u === 'tb') return [value * 1000 ** 4, value * 1024 ** 4];
  return [value];
}

function approxEqual(a: number, b: number, relTolerance = 1e-4): boolean {
  const scale = Math.max(1, Math.abs(a), Math.abs(b));
  return Math.abs(a - b) <= scale * relTolerance;
}

interface ScopedTargetInfo {
  name: string;
  positiveFaults: Set<FaultKind>;
  negatedFaults: Set<FaultKind>;
  durationsMs: number[];
  bytes: number[];
  sessionsCount: number | null;
  waitersCount: number | null;
  waitEdgesCount: number | null;
  numbers: number[];
}

interface ObservedMetric {
  id: string;
  sourceId: string;
  series: string;
  version: string | undefined;
  scopes: ReadonlyMap<string, string>;
  value: number;
  unit: string | undefined;
  time?: number;
}

interface EvidenceProfile {
  hasContent: boolean;
  positiveFaults: Set<FaultKind>;
  negatedFaults: Set<FaultKind>;
  metricDomains: Set<string>;
  observations: ObservedMetric[];
  numbers: Set<number>;
  observedTimestampsMs: Set<number>;
  durationsMs: number[];
  bytes: number[];
  sessionsCount: number | null;
  sessionsCounts: Set<number>;
  waitersCount: number | null;
  waitersCounts: Set<number>;
  waitEdgesCount: number | null;
  waitEdgesCounts: Set<number>;
  seriesPointCounts: Map<string, Set<number>>;
  metricTotalPointCounts: Map<string, Set<number>>;
  targets: Map<string, ScopedTargetInfo>;
}

function createEmptyProfile(): EvidenceProfile {
  return {
    hasContent: false,
    positiveFaults: new Set<FaultKind>(),
    negatedFaults: new Set<FaultKind>(),
    metricDomains: new Set<string>(),
    observations: [],
    numbers: new Set<number>(),
    observedTimestampsMs: new Set<number>(),
    durationsMs: [],
    bytes: [],
    sessionsCount: null,
    sessionsCounts: new Set<number>(),
    waitersCount: null,
    waitersCounts: new Set<number>(),
    waitEdgesCount: null,
    waitEdgesCounts: new Set<number>(),
    seriesPointCounts: new Map<string, Set<number>>(),
    metricTotalPointCounts: new Map<string, Set<number>>(),
    targets: new Map<string, ScopedTargetInfo>(),
  };
}

function addCountToMap(map: Map<string, Set<number>>, key: string, count: number): void {
  if (!Number.isInteger(count) || count <= 0) return;
  let set = map.get(key);
  if (!set) {
    set = new Set<number>();
    map.set(key, set);
  }
  set.add(count);
}

function getOrCreateTarget(profile: EvidenceProfile, rawName: string): ScopedTargetInfo {
  const name = rawName.trim().toLowerCase();
  let info = profile.targets.get(name);
  if (!info) {
    info = {
      name,
      positiveFaults: new Set(),
      negatedFaults: new Set(),
      durationsMs: [],
      bytes: [],
      sessionsCount: null,
      waitersCount: null,
      waitEdgesCount: null,
      numbers: [],
    };
    profile.targets.set(name, info);
  }
  return info;
}

function decodeJsonIfString(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}

function extractRawObject(row: any): unknown {
  const rawSource = row?.raw_document !== undefined ? row.raw_document : row?.raw_json;
  return decodeJsonIfString(rawSource);
}

function isNegatedBefore(clause: string, matchIndex: number, stopAtColon = false): boolean {
  let prefix = clause.slice(0, matchIndex).replace(/[（(]\s*不含\s*[）)]/g, '');
  if (stopAtColon) {
    const colonIdx = prefix.lastIndexOf('：');
    if (colonIdx >= 0) prefix = prefix.slice(colonIdx + 1);
  }
  return NEGATION_MARKER.test(prefix);
}

function extractDurationsFromText(text: string): Array<{ raw: number; ms: number; index: number; end: number }> {
  const results: Array<{ raw: number; ms: number; index: number; end: number }> = [];
  DURATION_REGEX.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = DURATION_REGEX.exec(text)) !== null) {
    const raw = parseNumericToken(m[1]);
    if (Number.isFinite(raw)) {
      results.push({ raw, ms: durationToMs(raw, m[2]), index: m.index, end: m.index + m[0].length });
    }
  }
  return results;
}

function extractByteSizesFromText(text: string): Array<{ raw: number; bytes: number[]; index: number; end: number }> {
  const results: Array<{ raw: number; bytes: number[]; index: number; end: number }> = [];
  BYTE_SIZE_REGEX.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = BYTE_SIZE_REGEX.exec(text)) !== null) {
    const raw = parseNumericToken(m[1]);
    if (Number.isFinite(raw)) {
      results.push({ raw, bytes: byteSizeToBytes(raw, m[2]), index: m.index, end: m.index + m[0].length });
    }
  }
  return results;
}

function recordMetricDomainsFromText(clause: string, profile: EvidenceProfile): void {
  for (const domain of METRIC_DOMAINS) {
    const m = domain.evidence.exec(clause);
    if (!m) continue;
    const prefix = clause.slice(0, m.index);
    if (/(?:未采集|无|没有|缺少|未观测|不含)/.test(prefix)) continue;
    profile.metricDomains.add(domain.kind);
  }
}

function parseEvidenceText(text: string, profile: EvidenceProfile, targetScope?: ScopedTargetInfo): void {
  if (!text) return;
  for (const d of extractDurationsFromText(text)) {
    profile.durationsMs.push(d.ms);
    profile.numbers.add(d.raw);
    if (targetScope) {
      targetScope.durationsMs.push(d.ms);
      targetScope.numbers.push(d.raw);
    }
  }
  for (const b of extractByteSizesFromText(text)) {
    profile.bytes.push(...b.bytes);
    profile.numbers.add(b.raw);
    if (targetScope) {
      targetScope.bytes.push(...b.bytes);
      targetScope.numbers.push(b.raw);
    }
  }
  const numMatches = text.match(/\d+(?:\.\d+)?/g);
  if (numMatches) {
    for (const token of numMatches) {
      const n = Number(token);
      if (Number.isFinite(n)) {
        profile.numbers.add(n);
        if (targetScope) targetScope.numbers.push(n);
      }
    }
  }
  for (const clause of text.split(CLAUSE_SPLIT)) {
    const trimmed = clause.trim();
    if (!trimmed || FALSE_FLAG_CLAUSE.test(trimmed)) continue;
    recordMetricDomainsFromText(trimmed, profile);
    for (const rule of FAULT_PATTERNS) {
      const match = rule.evidence.exec(trimmed);
      if (!match) continue;
      if (isNegatedBefore(trimmed, match.index)) {
        profile.negatedFaults.add(rule.kind);
        targetScope?.negatedFaults.add(rule.kind);
      } else {
        profile.positiveFaults.add(rule.kind);
        targetScope?.positiveFaults.add(rule.kind);
      }
    }
  }
}

const TARGET_KEY_NAMES = ['target', 'service', 'instance_name', 'server_name', 'resource_name', 'mount', 'device'];

function extractStructuredNumericValue(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && /^-?\d+(?:\.\d+)?$/.test(raw.trim())) return Number(raw.trim());
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const inner = (raw as Record<string, unknown>).value;
    if (typeof inner === 'number' && Number.isFinite(inner)) return inner;
    if (typeof inner === 'string' && /^-?\d+(?:\.\d+)?$/.test(inner.trim())) return Number(inner.trim());
  }
  return Number.NaN;
}

function recordObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function recordMetricObservations(raw: unknown, profile: EvidenceProfile): void {
  const envelope = recordObject(raw);
  if (!envelope || envelope.success === false) return;
  const payload = recordObject(envelope.data) ?? envelope;
  const parseObsTime = (rawTime: unknown): number | undefined => {
    if (typeof rawTime === 'number' && Number.isFinite(rawTime)) return rawTime;
    if (typeof rawTime === 'string' && rawTime.trim()) {
      const ms = Date.parse(rawTime.trim());
      if (Number.isFinite(ms)) return ms;
    }
    return undefined;
  };
  const buildSeriesKey = (id: string, resource: unknown, dimensions: unknown) => {
    const ref = recordObject(resource);
    const dims = Object.entries(recordObject(dimensions) ?? {})
      .sort(([a], [b]) => a.localeCompare(b));
    const scope = new Map<string, string>();
    if (typeof ref?.type === 'string' && typeof ref.id === 'number') {
      scope.set('resource', `${ref.type}:${ref.id}`);
    }
    for (const [name, label] of dims) {
      if (typeof label === 'string' && label) scope.set(`dimension:${name}`, label);
    }
    return { scope, series: JSON.stringify([id.toLowerCase(), [...scope]]) };
  };
  const add = (
    id: unknown,
    version: unknown,
    resource: unknown,
    dimensions: unknown,
    rawValue: unknown,
    unit: unknown,
    sourceId = id,
    rawTime?: unknown,
  ): string | null => {
    if (typeof id !== 'string' || !id) return null;
    const value = extractStructuredNumericValue(rawValue);
    if (Number.isFinite(value)) recordMetricDomainsFromText(id.replace(/_/g, ' '), profile);
    const { scope, series } = buildSeriesKey(id, resource, dimensions);
    const time = parseObsTime(rawTime);
    if (time !== undefined && isEpochMsTimestamp(time)) {
      profile.observedTimestampsMs.add(time);
    }
    profile.observations.push({
      id: id.toLowerCase(),
      sourceId: typeof sourceId === 'string' ? sourceId.toLowerCase() : id.toLowerCase(),
      series,
      version: typeof version === 'string' ? version : undefined,
      scopes: scope,
      value,
      unit: typeof unit === 'string' ? unit : undefined,
      ...(time !== undefined ? { time } : {}),
    });
    return series;
  };

  // Keep unavailable named series, so their definitions cannot borrow numbers from another metric.
  // Never push epoch-ms timestamps into `profile.numbers` (which uses 1e-4 float tolerance).
  const payloadWindow = recordObject(payload.window);
  if (typeof payloadWindow?.from === 'number' && isEpochMsTimestamp(payloadWindow.from)) {
    profile.observedTimestampsMs.add(payloadWindow.from);
  }
  if (typeof payloadWindow?.to === 'number' && isEpochMsTimestamp(payloadWindow.to)) {
    profile.observedTimestampsMs.add(payloadWindow.to);
  }
  for (const item of Array.isArray(payload.metrics) ? payload.metrics : []) {
    const definition = recordObject(item?.definition);
    if (payload.source === 'hertzbeat' && typeof item?.id === 'string') {
      const dimensionId = item.dimension?.id;
      const readDimensions = (value: unknown) => typeof dimensionId === 'string' && typeof value === 'string' ? { [dimensionId]: value } : undefined;
      const usable = item.status === 'available' || item.status === 'partial';
      const before = profile.observations.length;
      const itemTime = parseObsTime(item.time);
      if (itemTime !== undefined && isEpochMsTimestamp(itemTime)) {
        profile.observedTimestampsMs.add(itemTime);
      }
      for (const row of Array.isArray(item.rows) ? item.rows : []) {
        add(item.id, undefined, payload.resource, readDimensions(row.dimension), usable ? row.value : null, item.unit, item.id, row.time ?? itemTime);
      }
      let totalMetricPoints = 0;
      for (const row of Array.isArray(item.series) ? item.series : []) {
        const pts = Array.isArray(row.points) ? row.points : [];
        const rowDims = readDimensions(row.dimension);
        const { series } = buildSeriesKey(item.id, payload.resource, rowDims);
        const seenTimes = new Set<number>();
        if (pts.length > 0) {
          addCountToMap(profile.seriesPointCounts, series, pts.length);
          totalMetricPoints += pts.length;
        }
        for (const point of pts) {
          const ptTime = parseObsTime(point?.time);
          if (ptTime !== undefined) seenTimes.add(ptTime);
          add(item.id, undefined, payload.resource, rowDims, usable ? point.value : null, item.unit, item.id, point?.time);
        }
        // Index exact observed summary samples (peak / trough / latest) preserved by metric projection
        // so compact model previews that surface [peak, latest] remain strictly grounded per series.
        const summary = recordObject(row.projectionSummary);
        if (summary) {
          let compactUniqueCount = pts.length;
          for (const key of ['peak', 'trough', 'latest'] as const) {
            const sp = recordObject(summary[key]);
            if (!sp) continue;
            const spTime = parseObsTime(sp.time);
            if (spTime !== undefined && seenTimes.has(spTime)) continue;
            if (spTime !== undefined) seenTimes.add(spTime);
            add(item.id, undefined, payload.resource, rowDims, usable ? sp.value : null, item.unit, item.id, sp.time);
            if (key === 'peak' || key === 'latest') compactUniqueCount += 1;
          }
          if (compactUniqueCount > pts.length) {
            addCountToMap(profile.seriesPointCounts, series, compactUniqueCount);
          }
        }
      }
      if (totalMetricPoints > 0) {
        addCountToMap(profile.metricTotalPointCounts, item.id.toLowerCase(), totalMetricPoints);
      }
      if (before === profile.observations.length) add(item.id, undefined, payload.resource, undefined, null, item.unit, item.id, itemTime);
      continue;
    }
    if (!definition) continue;
    const seriesList = Array.isArray(item.series) && item.series.length ? item.series : [{}];
    let totalBuckets = 0;
    for (const row of seriesList) {
      const buckets = Array.isArray(row?.buckets) && row.buckets.length ? row.buckets : [{}];
      const defId = typeof definition.id === 'string' ? definition.id : '';
      if (defId && Array.isArray(row?.buckets) && row.buckets.length > 0) {
        const { series } = buildSeriesKey(defId, payload.resource, row?.dimensions);
        addCountToMap(profile.seriesPointCounts, series, row.buckets.length);
        totalBuckets += row.buckets.length;
      }
      for (const bucket of buckets) {
        add(definition.id, definition.semantic_version, payload.resource, row?.dimensions,
          bucket?.value, bucket?.unit ?? definition.unit, definition.id, bucket?.time ?? bucket?.bucket_start);
      }
    }
    if (typeof definition.id === 'string' && totalBuckets > 0) {
      addCountToMap(profile.metricTotalPointCounts, definition.id.toLowerCase(), totalBuckets);
    }
  }
  for (const row of Array.isArray(payload.observations) ? payload.observations : []) {
    if (typeof row?.metricId !== 'string') continue;
    const resource = row.resource ?? payload.resource;
    // The compatibility DTO returns the requested alias. Use the existing server mapping
    // so its percent observations still agree with the same canonical metric from query_metrics.
    const bareId = row.metricId.replace(/^server_/, '');
    const id = resource?.type === 'server' && Number.isSafeInteger(resource.id)
      ? (bareId.includes('.') ? bareId : (Object.hasOwn(SERVER_LEGACY_METRIC_ALIASES, bareId) ? SERVER_LEGACY_METRIC_ALIASES[bareId] : row.metricId))
      : row.metricId;
    const unit = id.endsWith('_percent') ? '%' : undefined;
    add(id, undefined, resource, row.dimensions, row.value, unit, row.metricId, row.time ?? row.observed_at);
  }
  const serverId = recordObject(envelope.details)?.server_id;
  if (typeof serverId === 'number') {
    for (const rows of [payload.latest, payload.history]) {
      for (const row of Array.isArray(rows) ? rows : []) {
        add(row?.metric_name, undefined, { type: 'server', id: serverId }, row?.dimensions, row?.metric_value, row?.unit);
      }
    }
  }
}

function walkStructuredEvidence(value: unknown, profile: EvidenceProfile, targetScope?: ScopedTargetInfo, depth = 0): void {
  if (depth > 16 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    parseEvidenceText(value, profile, targetScope);
    return;
  }
  if (typeof value === 'number') {
    if (Number.isFinite(value)) {
      profile.numbers.add(value);
      targetScope?.numbers.push(value);
    }
    return;
  }
  if (Array.isArray(value)) {
    profile.numbers.add(value.length);
    for (const item of value) walkStructuredEvidence(item, profile, targetScope, depth + 1);
    return;
  }
  if (typeof value !== 'object') return;
  const obj = value as Record<string, unknown>;
  if (obj.source === 'hertzbeat' && Array.isArray(obj.metrics)) {
    // The samples are indexed separately by metric and dimension. Do not let
    // their values or timestamps ground an unrelated numeric assertion.
    const { metrics: _metrics, ...metadata } = obj;
    walkStructuredEvidence(metadata, profile, targetScope, depth + 1);
    return;
  }
  let localTarget = targetScope;
  if (!localTarget) {
    // Support both flat target keys (e.g. { mount: '/data', used_bytes: ... }) and
    // standard metric series dimensions (e.g. { dimensions: { mount: '/data' }, buckets: [...] }).
    const dimObj = obj.dimensions && typeof obj.dimensions === 'object' && !Array.isArray(obj.dimensions)
      ? obj.dimensions as Record<string, unknown> : null;
    for (const sourceObj of dimObj ? [obj, dimObj] : [obj]) {
      for (const key of TARGET_KEY_NAMES) {
        const candidate = sourceObj[key];
        if (typeof candidate === 'string' && candidate.trim().length >= 1 && Object.keys(obj).length >= 2) {
          localTarget = getOrCreateTarget(profile, candidate);
          break;
        }
      }
      if (localTarget) break;
    }
  }
  const encodedVal = extractStructuredNumericValue(obj.value);
  if (Number.isFinite(encodedVal)) {
    profile.numbers.add(encodedVal);
    localTarget?.numbers.push(encodedVal);
    if (typeof obj.unit === 'string') {
      const unit = obj.unit.trim();
      if (/^(?:ms|毫秒|seconds?|secs?|s|秒|minutes?|mins?|min|分钟)$/i.test(unit)) {
        const ms = durationToMs(encodedVal, unit);
        profile.durationsMs.push(ms);
        localTarget?.durationsMs.push(ms);
      } else if (/^(?:TiB|GiB|MiB|KiB|TB|GB|MB|KB|By|bytes|B)$/i.test(unit)) {
        const byteVals = byteSizeToBytes(encodedVal, unit);
        profile.bytes.push(...byteVals);
        localTarget?.bytes.push(...byteVals);
      }
    }
  }
  for (const [key, val] of Object.entries(obj)) {
    const lowerKey = key.toLowerCase();
    for (const domain of METRIC_DOMAINS) {
      if (domain.evidence.test(lowerKey)) profile.metricDomains.add(domain.kind);
    }
    if (lowerKey === 'status' && (val === 'success' || val === 'ok')) continue;
    if (lowerKey === 'success' && typeof val === 'boolean') continue;
    if (lowerKey === 'summary' && typeof val === 'string') {
      parseEvidenceText(val, profile, localTarget);
      continue;
    }
    if (typeof val === 'boolean') {
      for (const rule of FAULT_PATTERNS) {
        if (!rule.keyPattern.test(lowerKey)) continue;
        if (val) {
          profile.positiveFaults.add(rule.kind);
          localTarget?.positiveFaults.add(rule.kind);
        } else {
          profile.negatedFaults.add(rule.kind);
          localTarget?.negatedFaults.add(rule.kind);
        }
      }
      continue;
    }
    if (typeof val === 'number' && Number.isFinite(val)) {
      if (TIMESTAMP_FIELD_KEY.test(lowerKey) && isEpochMsTimestamp(val)) {
        profile.observedTimestampsMs.add(val);
        continue;
      }
      profile.numbers.add(val);
      localTarget?.numbers.push(val);
      if (/(?:_ms|latency_ms|duration_ms|elapsed_ms)$/i.test(lowerKey)) {
        profile.durationsMs.push(val);
        localTarget?.durationsMs.push(val);
      } else if (/(?:_s|_sec|_seconds|latency_s|duration_s)$/i.test(lowerKey)) {
        profile.durationsMs.push(val * 1000);
        localTarget?.durationsMs.push(val * 1000);
      } else if (/(?:bytes|_bytes|size_bytes|used_bytes)$/i.test(lowerKey)) {
        profile.bytes.push(val);
        localTarget?.bytes.push(val);
      }
      if (/^(?:sessions|session_count|total_sessions)$/.test(lowerKey)) {
        if (localTarget) localTarget.sessionsCount = val;
        else {
          profile.sessionsCount = val;
          profile.sessionsCounts.add(val);
        }
      }
      if (/^(?:waiters|waiting|waiting_count|waiting_transactions|blocked|blocked_requests|blocked_sessions|lock_waiters)$/.test(lowerKey)) {
        if (localTarget) localTarget.waitersCount = val;
        else {
          profile.waitersCount = val;
          profile.waitersCounts.add(val);
        }
        if (val === 0) {
          profile.negatedFaults.add('lock');
          localTarget?.negatedFaults.add('lock');
        } else if (val > 0) {
          profile.positiveFaults.add('lock');
          localTarget?.positiveFaults.add('lock');
        }
      }
      if (/^(?:wait_edges|blocking_edges|lock_wait_edges)$/.test(lowerKey)) {
        if (localTarget) localTarget.waitEdgesCount = val;
        else {
          profile.waitEdgesCount = val;
          profile.waitEdgesCounts.add(val);
        }
        if (val === 0) {
          profile.negatedFaults.add('lock');
          localTarget?.negatedFaults.add('lock');
        } else if (val > 0) {
          profile.positiveFaults.add('lock');
          localTarget?.positiveFaults.add('lock');
        }
      }
      for (const rule of FAULT_PATTERNS) {
        if (!rule.keyPattern.test(lowerKey)) continue;
        if (val === 0) {
          profile.negatedFaults.add(rule.kind);
          localTarget?.negatedFaults.add(rule.kind);
        } else if (val > 0) {
          profile.positiveFaults.add(rule.kind);
          localTarget?.positiveFaults.add(rule.kind);
        }
      }
      continue;
    }
    if (Array.isArray(val)) {
      profile.numbers.add(val.length);
      if (lowerKey === 'session_states') {
        const counts = val
          .map(item => (item && typeof item === 'object' ? Number((item as Record<string, unknown>).session_count) : NaN))
          .filter(n => Number.isFinite(n) && n >= 0);
        if (counts.length > 0) {
          const totalSessions = counts.reduce((sum, n) => sum + n, 0);
          profile.numbers.add(totalSessions);
          profile.sessionsCounts.add(totalSessions);
          for (const c of counts) profile.sessionsCounts.add(c);
        }
      }
      if (/^(?:wait_chains|blocking_chains|lock_wait_chains|wait_edges)$/.test(lowerKey)) {
        if (localTarget) localTarget.waitEdgesCount = val.length;
        else {
          profile.waitEdgesCount = val.length;
          profile.waitEdgesCounts.add(val.length);
        }
        if (val.length > 0) {
          profile.positiveFaults.add('lock');
          localTarget?.positiveFaults.add('lock');
        } else {
          profile.negatedFaults.add('lock');
          localTarget?.negatedFaults.add('lock');
        }
      }
      walkStructuredEvidence(val, profile, localTarget, depth + 1);
      continue;
    }
    if (typeof val === 'string') {
      if (TARGET_KEY_NAMES.includes(lowerKey)) continue;
      if (/^(?:ok|normal|healthy|passed|none)$/i.test(val.trim())) continue;
      if (/ER_LOCK_WAIT_TIMEOUT/i.test(val)) {
        profile.positiveFaults.add('lock');
        profile.positiveFaults.add('timeout');
        localTarget?.positiveFaults.add('lock');
        localTarget?.positiveFaults.add('timeout');
      } else {
        parseEvidenceText(val, profile, localTarget);
      }
      continue;
    }
    if (val && typeof val === 'object') {
      if (lowerKey === 'lock_wait_chains' && Array.isArray((val as Record<string, unknown>).edges)) {
        const edgeCount = ((val as Record<string, unknown>).edges as unknown[]).length;
        if (localTarget) localTarget.waitEdgesCount = edgeCount;
        else {
          profile.waitEdgesCount = edgeCount;
          profile.waitEdgesCounts.add(edgeCount);
        }
        if (edgeCount > 0) {
          profile.positiveFaults.add('lock');
          localTarget?.positiveFaults.add('lock');
        } else {
          profile.negatedFaults.add('lock');
          localTarget?.negatedFaults.add('lock');
        }
      }
      walkStructuredEvidence(val, profile, localTarget, depth + 1);
    }
  }
}

function buildEvidenceProfile(row: any): EvidenceProfile {
  const profile = createEmptyProfile();
  const metadata = decodeJsonIfString(row?.metadata_json) as Record<string, unknown> | null;
  const rawObj = extractRawObject(row);
  if (rawObj !== undefined && rawObj !== null) {
    profile.hasContent = true;
    walkStructuredEvidence(rawObj, profile);
    recordMetricObservations(rawObj, profile);
  }
  if (typeof metadata?.summary === 'string' && metadata.summary.trim().length > 0) {
    profile.hasContent = true;
    const rawHasStructuredTargets = profile.targets.size > 0;
    if (!rawHasStructuredTargets) {
      parseEvidenceText(metadata.summary, profile);
    } else {
      const nums = metadata.summary.match(/\d+(?:\.\d+)?/g);
      if (nums) for (const token of nums) profile.numbers.add(Number(token));
    }
  }
  return profile;
}

function mergeProfiles(entries: readonly EvidenceProfile[]): EvidenceProfile {
  const merged = createEmptyProfile();
  for (const entry of entries) {
    if (entry.hasContent) merged.hasContent = true;
    for (const f of entry.positiveFaults) merged.positiveFaults.add(f);
    for (const f of entry.negatedFaults) merged.negatedFaults.add(f);
    for (const d of entry.metricDomains) merged.metricDomains.add(d);
    merged.observations.push(...entry.observations);
    for (const n of entry.numbers) merged.numbers.add(n);
    for (const ts of entry.observedTimestampsMs) merged.observedTimestampsMs.add(ts);
    merged.durationsMs.push(...entry.durationsMs);
    merged.bytes.push(...entry.bytes);
    if (entry.sessionsCount !== null) {
      merged.sessionsCount = entry.sessionsCount;
      merged.sessionsCounts.add(entry.sessionsCount);
    }
    for (const s of entry.sessionsCounts) merged.sessionsCounts.add(s);
    if (entry.waitersCount !== null) {
      merged.waitersCount = entry.waitersCount;
      merged.waitersCounts.add(entry.waitersCount);
    }
    for (const w of entry.waitersCounts) merged.waitersCounts.add(w);
    if (entry.waitEdgesCount !== null) {
      merged.waitEdgesCount = entry.waitEdgesCount;
      merged.waitEdgesCounts.add(entry.waitEdgesCount);
    }
    for (const e of entry.waitEdgesCounts) merged.waitEdgesCounts.add(e);
    for (const [seriesId, counts] of entry.seriesPointCounts.entries()) {
      for (const c of counts) addCountToMap(merged.seriesPointCounts, seriesId, c);
    }
    for (const [metricId, counts] of entry.metricTotalPointCounts.entries()) {
      for (const c of counts) addCountToMap(merged.metricTotalPointCounts, metricId, c);
    }
    for (const [name, info] of entry.targets.entries()) {
      const target = getOrCreateTarget(merged, name);
      for (const f of info.positiveFaults) target.positiveFaults.add(f);
      for (const f of info.negatedFaults) target.negatedFaults.add(f);
      target.durationsMs.push(...info.durationsMs);
      target.bytes.push(...info.bytes);
      if (info.sessionsCount !== null) target.sessionsCount = info.sessionsCount;
      if (info.waitersCount !== null) target.waitersCount = info.waitersCount;
      if (info.waitEdgesCount !== null) target.waitEdgesCount = info.waitEdgesCount;
      target.numbers.push(...info.numbers);
    }
  }
  return merged;
}

function findMentionedTargets<T extends { name: string }>(clause: string, targets: ReadonlyMap<string, T>, exactCase = false): Array<{ info: T; index: number; end: number }> {
  const searchable = exactCase ? clause : clause.toLowerCase();
  const candidates: Array<{ info: T; index: number; end: number }> = [];
  // Match longer target names first so `/boot/efi` wins over `/boot` and `/`, and never match `/` inside paths or fractions.
  const ordered = [...targets.values()].sort((a, b) => b.name.length - a.name.length);
  for (const info of ordered) {
    if (info.name === '/') {
      const m = /(?:^|[\s=根(（])(\/)(?=$|[\s,，。；;:（(）)])/.exec(searchable);
      if (m) {
        const idx = m.index + m[0].indexOf('/');
        candidates.push({ info, index: idx, end: idx + 1 });
      }
      continue;
    }
    let from = 0;
    while (from < searchable.length) {
      const idx = searchable.indexOf(info.name, from);
      if (idx < 0) break;
      const end = idx + info.name.length;
      const isPathLike = info.name.startsWith('/') || /^[a-z0-9._/-]+$/i.test(info.name);
      const leftOk = !isPathLike || idx === 0 || !/[a-z0-9_/-]/i.test(searchable[idx - 1]);
      const rightOk = !isPathLike || end === searchable.length || !/[a-z0-9_/-]/i.test(searchable[end]);
      if (leftOk && rightOk) {
        candidates.push({ info, index: idx, end });
        break;
      }
      from = idx + 1;
    }
  }
  candidates.sort((a, b) => a.index - b.index || (b.end - b.index) - (a.end - a.index));
  const deduped: Array<{ info: T; index: number; end: number }> = [];
  for (const hit of candidates) {
    if (deduped.some(prev => hit.index >= prev.index && hit.end <= prev.end)) continue;
    deduped.push(hit);
  }
  return deduped;
}

function hasUnrecognizedTargetSubject(clause: string, metricIndex: number): boolean {
  const prefix = clause.slice(0, metricIndex).trim();
  if (!prefix) return false;
  return !GENERIC_METRIC_PREFIX.test(prefix);
}

function isGroundedInPool(n: number, pool: readonly number[], isPercent: boolean): boolean {
  // Never allow relative tolerance (1e-4 ≈ 49.9h) on epoch-millisecond timestamps.
  const requireExact = !isPercent && isEpochMsTimestamp(n);
  for (const observed of pool) {
    if (requireExact ? n === observed : approxEqual(n, observed)) return true;
  }
  if (isPercent && pool.length >= 2) {
    const values = pool.filter(v => v > 0);
    for (const a of values) {
      for (const b of values) {
        // Only allow part-to-whole ratios (0 < a <= b) within the same pool.
        if (b > 0 && a <= b && Math.abs((a / b) * 100 - n) <= 0.5) return true;
      }
    }
  }
  return false;
}

function withoutTimeAndVersion(text: string): string {
  return text
    .replace(/\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?)?(?:[–—-]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?)?/g, m => ' '.repeat(m.length))
    .replace(/\b\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?\b/g, m => ' '.repeat(m.length))
    .replace(/\b[vV]\d+(?:\.\d+)*\b/g, m => ' '.repeat(m.length))
    .replace(/\b\d+(?:\.\d+){2,}\b/g, m => ' '.repeat(m.length));
}

function matchesMetricValue(sample: ObservedMetric, value: number, unit: string): boolean {
  if (!Number.isFinite(sample.value)) return false;
  const statedUnit = /^(?:次\s*[/／]\s*秒|次每秒)$/.test(unit) ? 'count/s' : unit.toLowerCase();
  if (!statedUnit || statedUnit === sample.unit?.toLowerCase()) return approxEqual(value, sample.value);
  if (!sample.unit) return false;
  const durationUnit = /^(?:ms|毫秒|seconds?|secs?|s|秒|minutes?|mins?|min|分钟)$/i;
  if (durationUnit.test(unit) && durationUnit.test(sample.unit)) {
    return approxEqual(durationToMs(value, unit), durationToMs(sample.value, sample.unit));
  }
  const bytesUnit = /^(?:TiB|GiB|MiB|KiB|TB|GB|MB|KB|By|bytes|B)$/i;
  if (bytesUnit.test(unit) && bytesUnit.test(sample.unit)) {
    return byteSizeToBytes(value, unit).some(a => byteSizeToBytes(sample.value, sample.unit!).some(b => approxEqual(a, b, 0.015)));
  }
  return false;
}

interface MetricAnchor {
  index: number;
  matches: (id: string) => boolean;
}

function extractMetricAnchors(clause: string, samples: readonly ObservedMetric[]): MetricAnchor[] {
  if (!samples.length) return [];
  const ids = new Map(samples.flatMap(s => [[s.id, s.id], [s.sourceId, s.id]]));
  const namespaces = new Set(samples.filter(s => s.id.includes('.')).map(s => s.id.split('.')[0]));
  const named = [...clause.toLowerCase().matchAll(/[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)*/g)]
    .filter(m => {
      const [namespace, ...parts] = m[0].split('.');
      return ids.has(m[0]) || parts.length > 0 && (namespaces.has(namespace) || parts.length >= 2 && m[0].includes('_'));
    });
  const anchors: MetricAnchor[] = named.map(m => ({ index: m.index, matches: (id: string) => id === (ids.get(m[0]) ?? m[0]) }));
  const cpuTime = /\bsteal\b|窃取/.test(clause.toLowerCase()) ? /steal/i
    : /\biowait\b|I\/?O\s*等待/i.test(clause) ? /iowait/i : null;
  for (const domain of METRIC_DOMAINS) {
    for (const m of clause.matchAll(new RegExp(domain.claim, 'gi'))) {
      if (named.some(n => n.index <= m.index && m.index < n.index + n[0].length)) continue;
      anchors.push({ index: m.index, matches: id => {
        if (domain.kind === 'cpu') {
          return (cpuTime ?? /^(?:cpu_usage|linux\.cpu\.usage|.*\.cpu\.(?:user_system_percent|usage_percent|utilization_percent))$/i).test(id);
        }
        return domain.evidence.test(id) || domain.evidence.test(id.replace(/_/g, ' '));
      } });
    }
  }
  anchors.sort((a, b) => a.index - b.index);
  return anchors;
}

interface InheritedMetricContext {
  anchors: MetricAnchor[];
  scopes?: Map<string, string>;
  pendingTimeRefs?: PointTimeRef[];
}

interface PointTimeRef {
  index: number;
  end: number;
  kind: 'iso' | 'utc_hm' | 'epoch_ms' | 'date_only';
  epochMs?: number;
  matchesSampleTime: (sampleMs: number) => boolean;
}

function extractPointTimeRefs(clause: string): PointTimeRef[] {
  const refs: PointTimeRef[] = [];
  const rangeSpans: Array<{ start: number; end: number }> = [];
  const timeRangeRegex = /(?:\d{4}-\d{2}-\d{2}[T ])?\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?\s*(?:[–—~]|至|到|-(?=\s*\d{2}:|\s*\d{4}-))\s*(?:\d{4}-\d{2}-\d{2}[T ])?\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?/g;
  for (const m of clause.matchAll(timeRangeRegex)) {
    rangeSpans.push({ start: m.index, end: m.index + m[0].length });
  }
  const epochRangeRegex = /(?<!\d)\d{13}(?!\d)\s*(?:[–—~-]|至|到)\s*(?<!\d)\d{13}(?!\d)/g;
  for (const m of clause.matchAll(epochRangeRegex)) {
    rangeSpans.push({ start: m.index, end: m.index + m[0].length });
  }
  const inRange = (start: number, end: number) =>
    rangeSpans.some(span => start >= span.start && end <= span.end);

  const isoSpans: Array<{ start: number; end: number }> = [];
  const isoRegex = /(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:?\d{2})/g;
  for (const m of clause.matchAll(isoRegex)) {
    const start = m.index;
    const end = start + m[0].length;
    isoSpans.push({ start, end });
    if (inRange(start, end)) continue;
    const parsedMs = Date.parse(m[0].replace(' ', 'T'));
    if (!Number.isFinite(parsedMs)) continue;
    const hasSeconds = Boolean(m[4]);
    const hasMillis = Boolean(m[5]);
    refs.push({
      index: start,
      end,
      kind: 'iso',
      epochMs: parsedMs,
      matchesSampleTime: (sampleMs: number) => {
        if (hasMillis) return sampleMs === parsedMs;
        if (hasSeconds) return Math.floor(sampleMs / 1000) === Math.floor(parsedMs / 1000);
        return Math.floor(sampleMs / 60_000) === Math.floor(parsedMs / 60_000);
      },
    });
  }

  const utcHmRegex = /\b(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?Z\b/g;
  for (const m of clause.matchAll(utcHmRegex)) {
    const start = m.index;
    const end = start + m[0].length;
    if (inRange(start, end) || isoSpans.some(span => start >= span.start && end <= span.end)) continue;
    const hour = Number(m[1]);
    const minute = Number(m[2]);
    const hasSeconds = Boolean(m[3]);
    const second = hasSeconds ? Number(m[3]) : 0;
    const hasMillis = Boolean(m[4]);
    const millis = hasMillis ? Number(m[4].padEnd(3, '0').slice(0, 3)) : 0;
    if (hour > 23 || minute > 59 || second > 59) continue;
    refs.push({
      index: start,
      end,
      kind: 'utc_hm',
      matchesSampleTime: (sampleMs: number) => {
        const d = new Date(sampleMs);
        if (d.getUTCHours() !== hour || d.getUTCMinutes() !== minute) return false;
        if (hasSeconds && d.getUTCSeconds() !== second) return false;
        if (hasMillis && d.getUTCMilliseconds() !== millis) return false;
        return true;
      },
    });
  }

  const epochRegex = /(?<!\d)(\d{13})(?!\d)/g;
  for (const m of clause.matchAll(epochRegex)) {
    const start = m.index;
    const end = start + m[0].length;
    if (inRange(start, end)) continue;
    const epochMs = Number(m[1]);
    if (!isEpochMsTimestamp(epochMs)) continue;
    refs.push({
      index: start,
      end,
      kind: 'epoch_ms',
      epochMs,
      matchesSampleTime: (sampleMs: number) => sampleMs === epochMs,
    });
  }

  const dateOnlyRegex = /\b(\d{4}-\d{2}-\d{2})\b/g;
  for (const m of clause.matchAll(dateOnlyRegex)) {
    const start = m.index;
    const end = start + m[0].length;
    if (inRange(start, end) || isoSpans.some(span => start >= span.start && end <= span.end)) continue;
    const datePrefix = m[1];
    refs.push({
      index: start,
      end,
      kind: 'date_only',
      matchesSampleTime: (sampleMs: number) => new Date(sampleMs).toISOString().startsWith(datePrefix),
    });
  }

  refs.sort((a, b) => a.index - b.index);
  return refs;
}

// Return the positions of grounded numeric assertions. Once a clause names a metric,
// its numbers must come from that metric and series, never the receipt's general number pool.
function matchMetricAssertions(
  clause: string,
  samples: readonly ObservedMetric[],
  seriesPointCounts: ReadonlyMap<string, ReadonlySet<number>>,
  metricTotalPointCounts: ReadonlyMap<string, ReadonlySet<number>>,
  inherited?: InheritedMetricContext,
  outScopes?: Map<string, string>,
): Set<number> | null {
  const accepted = new Set<number>();
  if (!samples.length) return accepted;
  const ownAnchors = extractMetricAnchors(clause, samples);
  const anchors = ownAnchors.length ? ownAnchors : (inherited?.anchors ? [...inherited.anchors] : []);
  if (!anchors.length) return accepted;

  const scopes = new Map<string, { name: string; keys: Set<string> }>();
  const addScope = (key: string, name: string) => {
    if (!scopes.has(name)) scopes.set(name, { name, keys: new Set() });
    scopes.get(name)!.keys.add(key);
  };
  for (const sample of samples) {
    for (const [key, name] of sample.scopes) {
      if (key !== 'resource') addScope(key, `${key.slice('dimension:'.length)}=${name}`);
      if (!/^\d+$/.test(name)) addScope(key, name);
    }
  }
  // Explicit resource references and key=value dimensions cannot silently select another scope.
  const dimensionKeys = new Set(samples.flatMap(s => [...s.scopes.keys()]));
  for (const m of clause.matchAll(/\b(?:instance|server|network_device):\d+\b/g)) {
    addScope('resource', m[0]);
    dimensionKeys.add('resource');
  }
  const chineseResourceHits: Array<{ index: number; end: number }> = [];
  for (const m of clause.matchAll(/(?:数据库实例|实例|服务器|主机|网络设备|交换机)\s*#?(\d+)/g)) {
    const label = m[0];
    const kind = label.startsWith('服务器') || label.startsWith('主机') ? 'server'
      : label.startsWith('网络设备') || label.startsWith('交换机') ? 'network_device' : 'instance';
    const ref = `${kind}:${m[1]}`;
    addScope('resource', ref);
    dimensionKeys.add('resource');
    chineseResourceHits.push({ index: m.index, end: m.index + m[0].length });
  }
  for (const m of clause.matchAll(/\b([a-z][\w-]*)=([\w./:-]+)/g)) {
    const key = `dimension:${m[1]}`;
    if (dimensionKeys.has(key)) addScope(key, m[0]);
  }
  const mount = 'dimension:mount', device = 'dimension:device';
  if (dimensionKeys.has(mount) || dimensionKeys.has(device)) {
    for (const m of clause.matchAll(/(?:^|[\s=(（`])\/(?:[^\s，。；,;)）`]+)/g)) {
      const path = m[0].slice(m[0].indexOf('/'));
      if (!scopes.has(path)) {
        const key = path.startsWith('/dev/') && dimensionKeys.has(device) ? device : mount;
        addScope(key, path);
        dimensionKeys.add(key);
      }
    }
  }
  for (const m of clause.matchAll(/\bcore\d+(?![\w.-])/gi)) {
    addScope('dimension:cpu', m[0]);
    dimensionKeys.add('dimension:cpu');
  }
  const scopeHits = findMentionedTargets(clause, scopes, true);
  const pointTimeRefs = extractPointTimeRefs(clause);
  const numericText = withoutTimeAndVersion(clause).split('');
  for (const { index, end } of scopeHits) numericText.fill(' ', index, end);
  for (const { index, end } of chineseResourceHits) numericText.fill(' ', index, end);
  // Alert IDs and threshold specifications in a metric clause are alert metadata
  // (validated by Step 6 against globalNumbers), not time-series sample values.
  const alertMetaSpans: Array<{ start: number; end: number }> = [];
  for (const m of clause.matchAll(/(?:活跃)?告警\s*#?(\d+)|(?:阈值|threshold)\s*(?:为|是|:|：)?\s*(?:>=|<=|>|<|=)?\s*(-?\d+(?:\.\d+)?)/gi)) {
    alertMetaSpans.push({ start: m.index, end: m.index + m[0].length });
  }
  const values = [...numericText.join('').matchAll(/(?<![\w.:/-])(-?(?:\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?))(?:\s*(%|(?:[TGMK]i?B|bit|By|byte[s]?|B|count)\/s|次\s*[/／]\s*秒|次每秒|count|ms|毫秒|seconds?|secs?|s|秒|minutes?|mins?|min|分钟|[TGMK]i?B|By|bytes|B))?(?![\w:/-]|\.\d)/gi)]
    .filter(m => !alertMetaSpans.some(span => m.index >= span.start && m.index < span.end))
    .filter(m => {
      // Epoch-millisecond timestamps are verified jointly as PointTimeRef or via exact observedTimestampsMs.
      if (!m[2] && /^\d{13}$/.test(m[1]) && isEpochMsTimestamp(Number(m[1]))) return false;
      return true;
    });
  const respectively = /分别|依次|respectively/i.test(clause);
  const isUniversalSeries = UNIVERSAL_SERIES_CLAUSE.test(clause);
  const isUniversalPointCount = UNIVERSAL_POINT_COUNT_CLAUSE.test(clause);
  const isRemainderClause = /(?:其余|其他|剩余|另外)/.test(clause);
  const isPeakClause = /(?:峰值|最高|最大|peak|max)/i.test(clause);

  const filterSeriesCandidates = (
    seriesSamples: readonly ObservedMetric[],
    val: number,
    unit: string,
    requirePeak: boolean,
    attachedTimes: readonly PointTimeRef[],
  ): ObservedMetric[] => {
    const finiteSamples = seriesSamples.filter(s => Number.isFinite(s.value));
    if (finiteSamples.length === 0) return [];
    let maxVal = -Infinity;
    if (requirePeak) {
      for (const s of finiteSamples) if (s.value > maxVal) maxVal = s.value;
    }
    const valueMatches = finiteSamples.filter(s =>
      matchesMetricValue(s, val, unit) && (!requirePeak || approxEqual(s.value, maxVal)),
    );
    if (valueMatches.length === 0) return [];
    const hasObservedTimes = finiteSamples.some(s => s.time !== undefined);
    if (!hasObservedTimes || attachedTimes.length === 0) return valueMatches;

    // Partition attached time refs into moment groups:
    // - Conjunction-separated refs (e.g. "04:33:00Z 和 04:35:00Z 均为 4" or "分别对应 04:33:00Z、04:35:00Z")
    //   represent distinct moments that must EACH match a sample in `valueMatches`.
    // - Adjacent non-conjunction refs (e.g. "2026-11-30T04:25:00Z ...（epoch ms 1796012700000）")
    //   describe the SAME moment and must jointly match the SAME sample in `valueMatches`.
    const groups: PointTimeRef[][] = [];
    for (const ref of attachedTimes) {
      const prevGroup = groups.at(-1);
      const prev = prevGroup?.at(-1);
      if (!prev) {
        groups.push([ref]);
        continue;
      }
      const sameClause = prev.end <= ref.index && ref.end <= clause.length;
      const between = sameClause ? clause.slice(prev.end, ref.index) : '';
      const isSeparateMoment = !sameClause || /(?:和|与|及|、|,|分别)/.test(between);
      if (isSeparateMoment) {
        groups.push([ref]);
      } else {
        prevGroup!.push(ref);
      }
    }

    const matched = new Set<ObservedMetric>();
    for (const group of groups) {
      const groupHits = valueMatches.filter(s =>
        s.time !== undefined && group.every(ref => ref.matchesSampleTime(s.time!)),
      );
      if (groupHits.length === 0) return [];
      for (const hit of groupHits) matched.add(hit);
    }
    return [...matched];
  };

  const matchingSeriesForValue = (
    candidates: readonly ObservedMetric[],
    val: number,
    unit: string,
    requirePeak: boolean,
    attachedTimes: readonly PointTimeRef[],
  ): Set<string> => {
    const bySeries = new Map<string, ObservedMetric[]>();
    for (const s of candidates) {
      const list = bySeries.get(s.series) ?? [];
      list.push(s);
      bySeries.set(s.series, list);
    }
    const matched = new Set<string>();
    for (const [seriesId, list] of bySeries) {
      if (filterSeriesCandidates(list, val, unit, requirePeak, attachedTimes).length > 0) {
        matched.add(seriesId);
      }
    }
    return matched;
  };

  const distinctAllMetricIds = new Set(samples.map(s => s.id));
  if (values.length === 0 && scopeHits.length > 0 && outScopes) {
    for (const key of dimensionKeys) {
      const hits = scopeHits.filter(hit => hit.info.keys.has(key));
      if (hits.length === 1) outScopes.set(key, hits[0].info.name);
    }
  }
  let statedRemainderCount: number | null = null;
  for (const [ordinal, m] of values.entries()) {
    const anchor = respectively && anchors.length === values.length ? anchors[ordinal]
      : anchors.findLast(a => a.index <= m.index) ?? anchors[0];
    if (ownAnchors.length > 0 && isNegatedBefore(clause, anchor.index, true)) continue;
    const selectedScopes = new Map<string, string>();
    for (const key of dimensionKeys) {
      const hits = scopeHits.filter(hit => hit.info.keys.has(key));
      const hit = respectively && hits.length === values.length ? hits[ordinal]
        : hits.findLast(h => h.index <= m.index) ?? (hits.length === 1 ? hits[0] : undefined);
      if (hit) selectedScopes.set(key, hit.info.name);
    }
    if (selectedScopes.size > 0 && outScopes) {
      for (const [k, v] of selectedScopes) outScopes.set(k, v);
    }
    if (selectedScopes.size === 0 && !isRemainderClause && !isUniversalSeries && inherited?.scopes?.size) {
      for (const [k, v] of inherited.scopes) selectedScopes.set(k, v);
    }
    const candidates = samples.filter(sample => anchor.matches(sample.id) && [...selectedScopes].every(([key, label]) => {
      const actual = sample.scopes.get(key);
      return actual !== undefined && (label === actual || label === `${key.slice('dimension:'.length)}=${actual}`
        || key === 'dimension:cpu' && label.toLowerCase() === `core${actual}`);
    }));
    const distinctSeries = new Set(candidates.map(s => s.series));
    const parsedNum = parseNumericToken(m[1]);
    const tokenEnd = m.index + m[0].length;
    const prevValEnd = ordinal > 0 ? values[ordinal - 1].index + values[ordinal - 1][0].length : 0;
    const nextValStart = ordinal + 1 < values.length ? values[ordinal + 1].index : clause.length;

    // 0. Metric catalog cardinality (e.g. "监控目录（discover）仅暴露 1 个指标：mysql.threads.connected").
    if (!m[2] && Number.isInteger(parsedNum) && parsedNum > 0 && METRIC_CATALOG_COUNT_AFTER.test(clause.slice(tokenEnd))) {
      if (parsedNum === distinctAllMetricIds.size) {
        accepted.add(m.index);
        continue;
      }
      return null;
    }

    // 1. Series-scoped sample-point counts (never borrow counts across dimensions).
    if (!m[2] && Number.isInteger(parsedNum) && parsedNum > 0 && POINT_COUNT_AFTER.test(clause.slice(tokenEnd))) {
      const hasDimensionScope = [...selectedScopes.keys()].some(k => k.startsWith('dimension:'));
      const prefixBeforeCount = clause.slice(Math.max(0, m.index - 12), m.index);
      const isExplicitAggregate = !hasDimensionScope && !isUniversalPointCount
        && AGGREGATE_POINT_COUNT_BEFORE.test(prefixBeforeCount);
      if (distinctSeries.size === 1) {
        const seriesId = [...distinctSeries][0];
        if (!seriesPointCounts.get(seriesId)?.has(parsedNum)) return null;
        accepted.add(m.index);
        continue;
      }
      if (distinctSeries.size > 1) {
        if (statedRemainderCount !== null) {
          let matchingCount = 0;
          for (const seriesId of distinctSeries) {
            if (seriesPointCounts.get(seriesId)?.has(parsedNum)) matchingCount += 1;
          }
          if (matchingCount === statedRemainderCount) {
            accepted.add(m.index);
            continue;
          }
          return null;
        }
        if (isUniversalPointCount) {
          const allMatch = [...distinctSeries].every(seriesId => seriesPointCounts.get(seriesId)?.has(parsedNum));
          if (allMatch) {
            accepted.add(m.index);
            continue;
          }
          return null;
        }
        if (isExplicitAggregate) {
          const matchedMetricIds = new Set(candidates.map(s => s.id));
          if (matchedMetricIds.size === 1) {
            const metricId = [...matchedMetricIds][0];
            if (metricTotalPointCounts.get(metricId)?.has(parsedNum)) {
              accepted.add(m.index);
              continue;
            }
          }
          return null;
        }
      }
      return null;
    }

    // 2. Grounded dimension/series cardinality counts (e.g. "返回50个库维度", "其余49个返回维度峰值均为4").
    if (!m[2] && Number.isInteger(parsedNum) && parsedNum > 0 && DIMENSION_CARDINALITY_AFTER.test(clause.slice(tokenEnd))) {
      const hasPrecedingScope = scopeHits.some(hit => hit.index <= m.index);
      const countCandidates = hasPrecedingScope ? candidates : samples.filter(sample => anchor.matches(sample.id));
      const countSeries = new Set(countCandidates.map(s => s.series));
      const isRemainder = REMAINDER_BEFORE.test(clause.slice(Math.max(0, m.index - 8), m.index));
      if (!isRemainder && parsedNum === countSeries.size) {
        accepted.add(m.index);
        continue;
      }
      if (isRemainder && parsedNum < countSeries.size) {
        const laterValueMatches = values.slice(ordinal + 1).some(next => {
          const nv = parseNumericToken(next[1]);
          const nextEnd = next.index + next[0].length;
          if (!next[2] && Number.isInteger(nv) && nv > 0 && POINT_COUNT_AFTER.test(clause.slice(nextEnd))) {
            let matchingCount = 0;
            for (const seriesId of countSeries) {
              if (seriesPointCounts.get(seriesId)?.has(nv)) matchingCount += 1;
            }
            return matchingCount === parsedNum;
          }
          const matchedSeries = matchingSeriesForValue(countCandidates, nv, next[2] ?? '', isPeakClause, []);
          return matchedSeries.size === parsedNum || (!isPeakClause && matchedSeries.size >= parsedNum);
        });
        if (laterValueMatches) {
          statedRemainderCount = parsedNum;
          accepted.add(m.index);
          continue;
        }
      }
    }

    if (new Set(candidates.flatMap(s => s.version ? [s.version] : [])).size > 1) return null;

    // 3. Collect explicit point-in-time references bound to this metric value assertion.
    const clauseAttachedTimes = pointTimeRefs.filter(ref => {
      if (ref.index >= prevValEnd && ref.end <= m.index) return true;
      if (ref.index >= tokenEnd && ref.end <= nextValStart) {
        const between = clause.slice(tokenEnd, ref.index);
        // Attach trailing parenthetical/labeled timestamps such as "峰值 16（epoch ms 1795926300000）".
        if (!/[，；;、]/.test(between) && between.length <= 24) return true;
      }
      return false;
    });
    const attachedTimes = clauseAttachedTimes.length > 0
      ? clauseAttachedTimes
      : (ordinal === 0 && inherited?.pendingTimeRefs?.length ? inherited.pendingTimeRefs : []);

    const localPrefix = clause.slice(prevValEnd, m.index);
    const localSuffix = clause.slice(tokenEnd, Math.min(nextValStart, tokenEnd + 12));
    const localIsMinOrAvg = /(?:最低|最小|平均|均值|min|avg)/i.test(localPrefix);
    const localIsPeak = !localIsMinOrAvg && (
      /(?:峰值|最高|最大|peak|max)/i.test(localPrefix)
      || /^\s*(?:为|的)?(?:峰值|最高|最大)/.test(localSuffix)
    );

    if (distinctSeries.size === 1) {
      const matched = filterSeriesCandidates(candidates, parsedNum, m[2] ?? '', localIsPeak, attachedTimes);
      if (matched.length === 0) return null;
      accepted.add(m.index);
      for (const ref of attachedTimes) {
        if (ref.kind === 'epoch_ms') accepted.add(ref.index);
      }
      continue;
    }
    if (distinctSeries.size > 1 && (isUniversalSeries || statedRemainderCount !== null)) {
      const matchedSeries = matchingSeriesForValue(candidates, parsedNum, m[2] ?? '', localIsPeak || isPeakClause, attachedTimes);
      if (matchedSeries.size === distinctSeries.size
        || (statedRemainderCount !== null && (matchedSeries.size === statedRemainderCount || (!(localIsPeak || isPeakClause) && matchedSeries.size >= statedRemainderCount)))) {
        accepted.add(m.index);
        for (const ref of attachedTimes) {
          if (ref.kind === 'epoch_ms') accepted.add(ref.index);
        }
        continue;
      }
    }
    return null;
  }
  return accepted;
}

function violatesEvidenceGrounding(statement: string, entries: readonly EvidenceProfile[]): boolean {
  if (!entries.length) return false;
  const merged = mergeProfiles(entries);
  // Offline contract callers that supply only evidence reference IDs (no raw payload and no summary text)
  // have no observable payload to contradict; preserve pure schema/reference validation compatibility.
  if (!merged.hasContent) return false;
  const allTargets = [...merged.targets.values()];
  const targetsWithDurations = allTargets.filter(t => t.durationsMs.length > 0);
  const targetsWithBytes = allTargets.filter(t => t.bytes.length > 0);
  const targetsWithSessions = allTargets.filter(t => t.sessionsCount !== null);
  const targetsWithFaults = allTargets.filter(t => t.positiveFaults.size > 0);
  const distinctObservedMetricIds = [...new Set(merged.observations.map(o => o.id))];
  const uniqueMetricContext: InheritedMetricContext | undefined = distinctObservedMetricIds.length === 1
    ? { anchors: [{ index: 0, matches: (id: string) => id === distinctObservedMetricIds[0] }] }
    : undefined;
  const sentences = statement.split(SENTENCE_SPLIT).map(s => s.trim()).filter(Boolean);

  for (const sentence of sentences) {
    let inheritedContext: InheritedMetricContext | undefined;
    const clauses = sentence.split(/[，；;]+/).map(c => c.trim()).filter(Boolean);
    for (const clause of clauses) {
      const ownAnchors = extractMetricAnchors(clause, merged.observations);
      if (ownAnchors.length > 0) {
        inheritedContext = { anchors: ownAnchors.map(a => ({ ...a, index: 0 })) };
      }
      if (UNCERTAINTY_MARKER.test(clause)) continue;
      const clauseScopes = new Map<string, string>();
      const clauseTimeRefs = extractPointTimeRefs(clause);
      let scopedNumbers = matchMetricAssertions(
        clause,
        merged.observations,
        merged.seriesPointCounts,
        merged.metricTotalPointCounts,
        undefined,
        clauseScopes,
      );
      if (!scopedNumbers) return true;
      if (ownAnchors.length === 0) {
        const fallbackCtx = inheritedContext ?? uniqueMetricContext;
        if (fallbackCtx) {
          const inheritedMatch = matchMetricAssertions(
            clause,
            merged.observations,
            merged.seriesPointCounts,
            merged.metricTotalPointCounts,
            fallbackCtx,
            clauseScopes,
          );
          if (inheritedMatch && inheritedMatch.size > 0) {
            scopedNumbers = inheritedMatch;
            if (!inheritedContext && clauseScopes.size > 0) {
              inheritedContext = { ...fallbackCtx, scopes: new Map(clauseScopes) };
            }
          } else if (inheritedMatch && inheritedMatch.size === 0 && clauseScopes.size > 0) {
            // Timestamp/scope-only setup clause (e.g. "db_orders_17的后一个返回点为04:39:50Z，值4 count")
            inheritedContext = {
              ...(inheritedContext ?? fallbackCtx),
              scopes: new Map(clauseScopes),
              pendingTimeRefs: clauseTimeRefs.length > 0 ? clauseTimeRefs : undefined,
            };
          } else if (
            inheritedMatch === null
            && inheritedContext
            && /(?:count|%|\/s|峰值|最高|最大|采样点|观测点|样本点|数据点)/i.test(clause)
            && !/(?:等待事务|等待边|会话|活跃告警|max_duration_seconds|复测)/i.test(clause)
          ) {
            return true;
          }
        }
      }
      if (inheritedContext && clauseScopes.size > 0) {
        inheritedContext = {
          ...inheritedContext,
          scopes: new Map(clauseScopes),
          pendingTimeRefs: scopedNumbers.size === 0 && clauseTimeRefs.length > 0 ? clauseTimeRefs : undefined,
        };
      } else if (inheritedContext && scopedNumbers.size > 0 && inheritedContext.pendingTimeRefs) {
        inheritedContext = { ...inheritedContext, pendingTimeRefs: undefined };
      }
      const mentionedTargets = findMentionedTargets(clause, merged.targets);
    const isRespectively = /(?:分别|依次|respectively)/i.test(clause);
    const resolveOwner = (index: number, ordinal: number, totalValues: number): ScopedTargetInfo | null => {
      if (mentionedTargets.length === 0) return null;
      if (isRespectively && mentionedTargets.length >= 2 && totalValues === mentionedTargets.length) {
        return mentionedTargets[ordinal].info;
      }
      const preceding = mentionedTargets.filter(t => t.index <= index);
      if (preceding.length > 0) return preceding.at(-1)!.info;
      return mentionedTargets.length === 1 ? mentionedTargets[0].info : null;
    };

    // 1. Fault mechanism polarity + per-target scoping + unknown-target guard.
    for (const rule of FAULT_PATTERNS) {
      const match = rule.claim.exec(clause);
      if (!match) continue;
      // Metadata description of lock-wait graph completeness (e.g. "锁等待图完整且未截断")
      // is not an affirmative lock-contention fault claim.
      if (rule.kind === 'lock' && /^锁等待图(?:完整|未截断|已完整|为空|无)/.test(clause.slice(match.index))) {
        continue;
      }
      // Absence of a clearing/recovery record (e.g. "没有...锁等待归零记录") is not negating the fault itself.
      const afterFault = clause.slice(match.index + match[0].length);
      if (/^(?:归零|消除|解除|缓解|恢复|清空)/.test(afterFault)) {
        continue;
      }
      const negated = isNegatedBefore(clause, match.index)
        || POST_EMPTY_MARKER.test(afterFault);
      if (negated) {
        if (mentionedTargets.length > 0) {
          if (mentionedTargets.some(t => t.info.positiveFaults.has(rule.kind))) return true;
        } else if (merged.positiveFaults.has(rule.kind) && !merged.negatedFaults.has(rule.kind)) {
          return true;
        }
      } else {
        if (!merged.positiveFaults.has(rule.kind)) return true;
        if (mentionedTargets.length > 0) {
          if (!mentionedTargets.some(t => t.info.positiveFaults.has(rule.kind))) return true;
        } else if (targetsWithFaults.length > 0 && hasUnrecognizedTargetSubject(clause, match.index)) {
          return true;
        }
      }
    }

    // 2. Metric-domain grounding when the clause asserts numeric metrics (e.g., CPU % when only sessions were collected).
    const hasNumericAssertion = /\d/.test(clause);
    if (hasNumericAssertion) {
      for (const domain of METRIC_DOMAINS) {
        const m = domain.claim.exec(clause);
        if (!m) continue;
        if (isNegatedBefore(clause, m.index)) continue;
        if (!merged.metricDomains.has(domain.kind)) return true;
      }
    }

    // 3. Duration unit normalization, target-duration binding, respectively pairing, and unknown-target guard.
    const durations = extractDurationsFromText(clause);
    if (durations.length > 0 && merged.durationsMs.length > 0) {
      for (let i = 0; i < durations.length; i++) {
        const d = durations[i];
        if (scopedNumbers.has(d.index)) continue;
        if (!merged.durationsMs.some(obs => approxEqual(d.ms, obs))) return true;
        const owner = resolveOwner(d.index, i, durations.length);
        if (owner && owner.durationsMs.length > 0) {
          if (!owner.durationsMs.some(obs => approxEqual(d.ms, obs))) return true;
        } else if (mentionedTargets.length === 0 && targetsWithDurations.length > 0 && hasUnrecognizedTargetSubject(clause, durations[0].index)) {
          return true;
        }
      }
    }

    // 4. Byte-size unit normalization, per-target binding, respectively pairing, and unknown-target guard.
    const byteSizes = extractByteSizesFromText(clause);
    if (byteSizes.length > 0 && merged.bytes.length > 0) {
      for (let i = 0; i < byteSizes.length; i++) {
        const b = byteSizes[i];
        if (scopedNumbers.has(b.index)) continue;
        if (!b.bytes.some(cand => merged.bytes.some(obs => approxEqual(cand, obs, 0.015)))) return true;
        const owner = resolveOwner(b.index, i, byteSizes.length);
        if (owner && owner.bytes.length > 0) {
          if (!b.bytes.some(cand => owner.bytes.some(obs => approxEqual(cand, obs, 0.015)))) return true;
        } else if (mentionedTargets.length === 0 && targetsWithBytes.length > 0 && hasUnrecognizedTargetSubject(clause, byteSizes[0].index)) {
          return true;
        }
      }
    }

    // 5. Semantic cardinality slots (per-target and global: wait edges, waiters, sessions).
    const edgeMatches = [...clause.matchAll(/(\d+)\s*条(?:等待边|等待链|阻塞关系|阻塞链|锁等待链|等待关系)/g)];
    for (let i = 0; i < edgeMatches.length; i++) {
      const m = edgeMatches[i];
      const val = Number(m[1]);
      const owner = resolveOwner(m.index ?? 0, i, edgeMatches.length);
      if (owner?.waitEdgesCount !== null && owner?.waitEdgesCount !== undefined) {
        if (val !== owner.waitEdgesCount) return true;
      } else if (merged.waitEdgesCounts.size > 0) {
        if (!merged.waitEdgesCounts.has(val)) return true;
      } else if (merged.waitEdgesCount !== null && val !== merged.waitEdgesCount) {
        return true;
      }
    }
    const waiterMatches = [
      ...clause.matchAll(/(\d+)\s*个(?:请求|会话|事务|连接|线程)?(?:被[^，。；\n]{0,12}(?:阻塞|等待|锁住)|正在(?:阻塞|等待)|处于(?:阻塞|等待))/g),
      ...clause.matchAll(/(?:其中|中有)\s*(\d+)\s*个(?:请求|会话|事务|连接)?(?:被[^，。；\n]{0,8})?(?:阻塞|等待)/g),
    ];
    for (let i = 0; i < waiterMatches.length; i++) {
      const m = waiterMatches[i];
      const val = Number(m[1]);
      const owner = resolveOwner(m.index ?? 0, i, waiterMatches.length);
      if (owner?.waitersCount !== null && owner?.waitersCount !== undefined) {
        if (val !== owner.waitersCount) return true;
      } else if (merged.waitersCounts.size > 0) {
        if (!merged.waitersCounts.has(val)) return true;
      } else if (merged.waitersCount !== null && val !== merged.waitersCount) {
        return true;
      }
    }
    const sessionMatches = [...clause.matchAll(/(?:会话(?:总数|数)?(?:为|是)\s*(\d+)|共(?:有)?\s*(\d+)\s*个会话|(\d+)\s*个会话中|有\s*(\d+)\s*个会话)/g)];
    for (let i = 0; i < sessionMatches.length; i++) {
      const m = sessionMatches[i];
      const val = Number(m[1] ?? m[2] ?? m[3] ?? m[4]);
      const owner = resolveOwner(m.index ?? 0, i, sessionMatches.length);
      if (owner && owner.sessionsCount !== null) {
        if (val !== owner.sessionsCount) return true;
      } else if (merged.sessionsCounts.size > 0) {
        if (!merged.sessionsCounts.has(val)) return true;
      } else if (merged.sessionsCount !== null) {
        if (val !== merged.sessionsCount) return true;
      } else if (mentionedTargets.length === 0 && targetsWithSessions.length > 0 && hasUnrecognizedTargetSubject(clause, m.index ?? 0)) {
        return true;
      }
    }

    // 6. General ungrounded number check (runs even when evidence has zero numbers!).
    let scrubbed = withoutTimeAndVersion(clause);
    const maskNumber = (index: number, end: number) => {
      scrubbed = scrubbed.slice(0, index) + ' '.repeat(end - index) + scrubbed.slice(end);
    };
    for (const d of durations) {
      if (merged.durationsMs.some(obs => approxEqual(d.ms, obs))) {
        maskNumber(d.index, d.end);
      }
    }
    for (const b of byteSizes) {
      const bytesMatch = merged.bytes.length > 0
        && b.bytes.some(cand => merged.bytes.some(obs => approxEqual(cand, obs, 0.015)));
      const rawBytesMatch = b.bytes.some(cand => [...merged.numbers].some(obs => approxEqual(cand, obs, 0.015)));
      if (bytesMatch || rawBytesMatch) {
        maskNumber(b.index, b.end);
      }
    }
    const remainingNums = [...scrubbed.matchAll(/(?<![a-zA-Z0-9_:-])(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*(%?)(?![a-zA-Z0-9_-])/g)];
    const globalNumbers = [...merged.numbers];
    const observedSeriesCounts = new Set<number>();
    if (merged.observations.length > 0) {
      const seriesByMetric = new Map<string, Set<string>>();
      for (const obs of merged.observations) {
        const set = seriesByMetric.get(obs.id) ?? new Set<string>();
        set.add(obs.series);
        seriesByMetric.set(obs.id, set);
      }
      for (const set of seriesByMetric.values()) {
        if (set.size > 1) observedSeriesCounts.add(set.size);
      }
    }
    for (let i = 0; i < remainingNums.length; i++) {
      const m = remainingNums[i];
      const n = parseNumericToken(m[1]);
      const isPct = m[2] === '%';
      if (!Number.isFinite(n)) continue;
      // Ignore numeric path segments such as `/run/user/991` that appear inside a path token.
      const matchStart = m.index ?? 0;
      if (scopedNumbers.has(matchStart) || scopedNumbers.has(matchStart - 1) && scrubbed[matchStart - 1] === '-') continue;
      if (!isPct && Number.isInteger(n) && observedSeriesCounts.has(n)
        && DIMENSION_CARDINALITY_AFTER.test(clause.slice(matchStart + m[0].length))) continue;
      if (!isPct && merged.observations.length > 0
        && POINT_COUNT_AFTER.test(clause.slice(matchStart + m[0].length))) return true;
      if (!isPct && isEpochMsTimestamp(n)) {
        if (!merged.observedTimestampsMs.has(n)) return true;
        continue;
      }
      const beforeChar = matchStart > 0 ? scrubbed[matchStart - 1] : '';
      if (beforeChar === '/' && matchStart >= 2 && /[a-zA-Z_-]/.test(scrubbed[matchStart - 2])) continue;
      const owner = resolveOwner(matchStart, i, remainingNums.length);
      if (owner && owner.numbers.length > 0) {
        if (!isGroundedInPool(n, owner.numbers, isPct)) return true;
      } else {
        if (!isGroundedInPool(n, globalNumbers, isPct)) return true;
      }
    }
  }
  }
  return false;
}

// With no evidence there is no authority for free text, even in a question.
// Accept only recognized information requests and statements of uncertainty.
const clarificationField = `(?:${[
  '调查对象', '目标(?:资源|实例|服务器|网络设备)', '(?:相关)?(?:实例|服务器|网络设备|服务)名称', '资源范围', '影响范围',
  '异常现象', '故障现象', '复现步骤', '报错信息', '告警(?:发生时间|时间|详情|记录)', '(?:异常|故障)?发生时间',
  '时间范围', '时间窗(?:口)?', '观测时段', '错误日志', '日志片段', '监控指标', '观测记录', '采集状态',
  '变更记录', '调查目标', '调查线索', '网络来源', '可信接口生命周期',
].join('|')})`;
const clarificationConnector = '(?:、|和|与|及|以及|或)';
const clarificationFields = `${clarificationField}(?:${clarificationConnector}${clarificationField})*`;
const unknownAspect = '(?:(?:资源)?健康(?:状态)?|资源状态|故障原因|根因|(?:业务)?恢复(?:情况)?|结论)';
const clarificationClauses = [
  /^(?:(?:现有|当前|本次|目前)?(?:证据|数据|信息)不足|(?:当前|本次|目前)?(?:尚无|暂无|没有|缺少|未获得)(?:可引用的)?(?:有效|可用)?(?:检查|观测)?证据)$/,
  new RegExp(`^(?:(?:暂时?|尚)?(?:不能|无法)|不足以)(?:判断|确认|验证|确定)(?:${unknownAspect}(?:${clarificationConnector}${unknownAspect})*)?$`),
  new RegExp(`^(?:请(?:先)?|能否|可否|需要|仍需|还需|尚需)(?:补充|提供|确认|明确|说明)${clarificationFields}$`),
  new RegExp(`^(?:目前|当前)?(?:尚缺|缺少|缺失|尚未明确)${clarificationFields}$`),
  new RegExp(`^${clarificationField}(?:尚未|未)(?:核验|确认|明确)$`),
  new RegExp(`^(?:请问)?${clarificationField}(?:是什么|是什么时候|有哪些|何时发生)$`),
];

function isClarificationText(text: string): boolean {
  const clauses = text.split(CLAUSE_SPLIT).map(clause => clause.trim()).filter(Boolean);
  return clauses.length > 0 && clauses.every(clause => clarificationClauses.some(pattern => pattern.test(clause)));
}

type ModelAnalysis = Pick<InvestigationResult, 'summary' | 'claims' | 'hypotheses' | 'unresolvedQuestions' | 'recommendations'>;

export function isZeroEvidenceClarification(analysis: ModelAnalysis): boolean {
  return analysis.claims.length === 0 && analysis.hypotheses.length === 0 && analysis.recommendations.length === 0
    && [analysis.summary, ...analysis.unresolvedQuestions].every(isClarificationText);
}

/** The model supplies text, never authority or database identities. References
 * resolve exclusively through available evidence from the terminal execution. */
export function modelAnalysis(content: string, evidence: readonly any[]): ModelAnalysis | null {
  let input: unknown;
  if (Buffer.byteLength(content) > 128_000) return null;
  try { input = JSON.parse(unfenceJson(content)); } catch { return null; }
  const parsed = schema.safeParse(input);
  if (!parsed.success) return null;
  const value = parsed.data;
  const bindings = new Map<string, string>();
  const evidenceEntries = new Map<string, EvidenceProfile>();
  for (const row of evidence) {
    const metadata = typeof row.metadata_json === 'string' ? JSON.parse(row.metadata_json) : row.metadata_json;
    if (typeof metadata?.source === 'string' && metadata.source.startsWith('tool:')) {
      const callId = metadata.source.slice(5);
      bindings.set(callId, row.id);
      evidenceEntries.set(callId, buildEvidenceProfile(row));
    }
  }
  if ([...value.claims, ...value.hypotheses].some(a => [...a.supportingToolCallIds, ...a.contradictingToolCallIds].some(id => !bindings.has(id)))) return null;
  // A claim needs an observed basis even though it remains an inference.
  if (value.claims.some(a => !a.supportingToolCallIds.length)) return null;
  if (value.claims.length === 0 && value.hypotheses.length === 0
    && (UNGROUNDED_METRIC.test(value.summary) || AFFIRMATIVE_CAUSE.test(value.summary))) return null;
  for (const claim of value.claims) {
    const supported = claim.supportingToolCallIds
      .map(id => evidenceEntries.get(id))
      .filter((e): e is EvidenceProfile => Boolean(e));
    if (violatesEvidenceGrounding(claim.statement, supported)) return null;
  }
  const allSupported = value.claims.length > 0
    ? [...new Set(value.claims.flatMap(c => c.supportingToolCallIds))]
      .map(id => evidenceEntries.get(id))
      .filter((e): e is EvidenceProfile => Boolean(e))
    : [...evidenceEntries.values()];
  if (evidence.length > 0 && violatesEvidenceGrounding(value.summary, allSupported)) return null;
  const references = (a: TbInfer<typeof assertion>) => ({ statement: a.statement,
    supportingEvidenceIds: [...new Set(a.supportingToolCallIds.map(id => bindings.get(id)!))],
    contradictingEvidenceIds: [...new Set(a.contradictingToolCallIds.map(id => bindings.get(id)!))] });
  return { summary: value.summary, claims: value.claims.map(a => ({ ...references(a), kind: 'inference' })),
    hypotheses: value.hypotheses.map(a => ({ ...references(a), status: 'unknown' })),
    unresolvedQuestions: value.unresolvedQuestions, recommendations: value.recommendations };
}
