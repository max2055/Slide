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
Support THIS run's tool_call_id(even without contextReference)/bound current_execution_evidence;nonempty supportingToolCallIds per claim else unresolvedQuestions. No runtime_*/old/omitted/planning summaries as evidence/authority;hypotheses unverified;unknown never healthy.
Final schema (unknown fields reject analysis): ${JSON.stringify(tb.toJSONSchema(providerSchema))}`;
export const MODEL_ANALYSIS_POLICY = `
First batch: current values before metadata/alerts/relations: query_metrics(one core/returned ID; FS used/size together, same narrow window, no series_index) or get_resource_observations(limit:4). discover is definitions only; follow omitted-page routes.${MODEL_OUTPUT_POLICY}`;
export const MONITORING_ANALYSIS_POLICY = `
Read current values via get_resource_observations or discover the available monitoring IDs with query_metrics before querying one. Use explicit ID, dimension, unit and time in numeric claims. Discovery supplies definitions only. Preserve unsupported, stale and incomplete evidence. Published alert counts cover confirmed, authorized records.${MODEL_OUTPUT_POLICY}`;

const UNGROUNDED_METRIC = /\d+(?:\.\d+)?\s*(?:%|ms|MB|GB|KB|MiB|GiB|秒|分钟|次|个|条|核)/i;
const AFFIRMATIVE_CAUSE = /(?:因.+(?:导致|超时|阻塞|失败|异常)|由于.+(?:导致|超时|阻塞|失败)|根因为|根因是|故障原因(?:为|是)|已确认.*健康|已恢复正常)/;
const CLAUSE_SPLIT = /[，。；;\n!?！？]+/;
const NEGATION_MARKER = /(?:未(?:发现|见|观测到|出现|检测到|捕获|发生)|没有(?:任何)?|无(?:任何)?|不存在(?:任何)?|未发生|并非|并不是|不含|零|0\s*(?:个|条|次))/;
const UNCERTAINTY_MARKER = /(?:未观测|不能确认|无法确认|尚待验证|未证实|缺乏.*证据|不足以确定)/;
const FALSE_FLAG_CLAUSE = /(?:均为\s*false|为\s*false|=\s*false|:\s*false)/i;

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
}

interface EvidenceProfile {
  hasContent: boolean;
  positiveFaults: Set<FaultKind>;
  negatedFaults: Set<FaultKind>;
  metricDomains: Set<string>;
  observations: ObservedMetric[];
  numbers: Set<number>;
  durationsMs: number[];
  bytes: number[];
  sessionsCount: number | null;
  waitersCount: number | null;
  waitEdgesCount: number | null;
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
    durationsMs: [],
    bytes: [],
    sessionsCount: null,
    waitersCount: null,
    waitEdgesCount: null,
    targets: new Map<string, ScopedTargetInfo>(),
  };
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

function isNegatedBefore(clause: string, matchIndex: number): boolean {
  const prefix = clause.slice(0, matchIndex);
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
  const add = (id: unknown, version: unknown, resource: unknown, dimensions: unknown, rawValue: unknown, unit: unknown, sourceId = id) => {
    if (typeof id !== 'string' || !id) return;
    const value = extractStructuredNumericValue(rawValue);
    if (Number.isFinite(value)) recordMetricDomainsFromText(id.replace(/_/g, ' '), profile);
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
    profile.observations.push({
      id: id.toLowerCase(),
      sourceId: typeof sourceId === 'string' ? sourceId.toLowerCase() : id.toLowerCase(),
      series: JSON.stringify([id.toLowerCase(), [...scope]]),
      version: typeof version === 'string' ? version : undefined,
      scopes: scope,
      value,
      unit: typeof unit === 'string' ? unit : undefined,
    });
  };

  // Keep unavailable named series, so their definitions cannot borrow numbers from another metric.
  for (const item of Array.isArray(payload.metrics) ? payload.metrics : []) {
    const definition = recordObject(item?.definition);
    if (payload.source === 'hertzbeat' && typeof item?.id === 'string') {
      const dimensionId = item.dimension?.id;
      const readDimensions = (value: unknown) => typeof dimensionId === 'string' && typeof value === 'string' ? { [dimensionId]: value } : undefined;
      const usable = item.status === 'available' || item.status === 'partial';
      const before = profile.observations.length;
      for (const row of Array.isArray(item.rows) ? item.rows : []) {
        add(item.id, undefined, payload.resource, readDimensions(row.dimension), usable ? row.value : null, item.unit);
      }
      for (const row of Array.isArray(item.series) ? item.series : []) for (const point of Array.isArray(row.points) ? row.points : []) {
        add(item.id, undefined, payload.resource, readDimensions(row.dimension), usable ? point.value : null, item.unit);
      }
      if (before === profile.observations.length) add(item.id, undefined, payload.resource, undefined, null, item.unit);
      continue;
    }
    if (!definition) continue;
    const series = Array.isArray(item.series) && item.series.length ? item.series : [{}];
    for (const row of series) {
      const buckets = Array.isArray(row?.buckets) && row.buckets.length ? row.buckets : [{}];
      for (const bucket of buckets) {
        add(definition.id, definition.semantic_version, payload.resource, row?.dimensions,
          bucket?.value, bucket?.unit ?? definition.unit);
      }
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
    add(id, undefined, resource, row.dimensions, row.value, unit, row.metricId);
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
        else profile.sessionsCount = val;
      }
      if (/^(?:waiters|waiting|waiting_count|blocked|blocked_requests|blocked_sessions|lock_waiters)$/.test(lowerKey)) {
        if (localTarget) localTarget.waitersCount = val;
        else profile.waitersCount = val;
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
        else profile.waitEdgesCount = val;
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
      if (/^(?:wait_chains|blocking_chains|lock_wait_chains|wait_edges)$/.test(lowerKey)) {
        if (localTarget) localTarget.waitEdgesCount = val.length;
        else profile.waitEdgesCount = val.length;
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
    merged.durationsMs.push(...entry.durationsMs);
    merged.bytes.push(...entry.bytes);
    if (entry.sessionsCount !== null) merged.sessionsCount = entry.sessionsCount;
    if (entry.waitersCount !== null) merged.waitersCount = entry.waitersCount;
    if (entry.waitEdgesCount !== null) merged.waitEdgesCount = entry.waitEdgesCount;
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
  for (const observed of pool) {
    if (approxEqual(n, observed)) return true;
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
    .replace(/\b[vV]\d+(?:\.\d+)*\b/g, m => ' '.repeat(m.length));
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

// Return the positions of grounded numeric assertions. Once a clause names a metric,
// its numbers must come from that metric and series, never the receipt's general number pool.
function matchMetricAssertions(clause: string, samples: readonly ObservedMetric[]): Set<number> | null {
  const accepted = new Set<number>();
  if (!samples.length) return accepted;
  const ids = new Map(samples.flatMap(s => [[s.id, s.id], [s.sourceId, s.id]]));
  const namespaces = new Set(samples.filter(s => s.id.includes('.')).map(s => s.id.split('.')[0]));
  const named = [...clause.toLowerCase().matchAll(/[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)*/g)]
    .filter(m => {
      const [namespace, ...parts] = m[0].split('.');
      return ids.has(m[0]) || parts.length > 0 && (namespaces.has(namespace) || parts.length >= 2 && m[0].includes('_'));
    });
  const anchors = named.map(m => ({ index: m.index, matches: (id: string) => id === (ids.get(m[0]) ?? m[0]) }));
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
  if (!anchors.length) return accepted;
  anchors.sort((a, b) => a.index - b.index);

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
  const numericText = withoutTimeAndVersion(clause).split('');
  for (const { index, end } of scopeHits) numericText.fill(' ', index, end);
  const values = [...numericText.join('').matchAll(/(?<![\w.:/-])(-?(?:\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?))(?:\s*(%|(?:[TGMK]i?B|bit|By|byte[s]?|B|count)\/s|次\s*[/／]\s*秒|次每秒|count|ms|毫秒|seconds?|secs?|s|秒|minutes?|mins?|min|分钟|[TGMK]i?B|By|bytes|B))?(?![\w:/-]|\.\d)/gi)];
  const respectively = /分别|依次|respectively/i.test(clause);
  for (const [ordinal, m] of values.entries()) {
    const anchor = respectively && anchors.length === values.length ? anchors[ordinal]
      : anchors.findLast(a => a.index <= m.index) ?? anchors[0];
    if (isNegatedBefore(clause, anchor.index)) continue;
    const selectedScopes = new Map<string, string>();
    for (const key of dimensionKeys) {
      const hits = scopeHits.filter(hit => hit.info.keys.has(key));
      const hit = respectively && hits.length === values.length ? hits[ordinal]
        : hits.findLast(h => h.index <= m.index) ?? (hits.length === 1 ? hits[0] : undefined);
      if (hit) selectedScopes.set(key, hit.info.name);
    }
    const candidates = samples.filter(sample => anchor.matches(sample.id) && [...selectedScopes].every(([key, label]) => {
      const actual = sample.scopes.get(key);
      return actual !== undefined && (label === actual || label === `${key.slice('dimension:'.length)}=${actual}`
        || key === 'dimension:cpu' && label.toLowerCase() === `core${actual}`);
    }));
    if (new Set(candidates.map(s => s.series)).size !== 1
      || new Set(candidates.flatMap(s => s.version ? [s.version] : [])).size > 1
      || !candidates.some(s => matchesMetricValue(s, parseNumericToken(m[1]), m[2] ?? ''))) return null;
    accepted.add(m.index);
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
  const clauses = statement.split(CLAUSE_SPLIT).map(c => c.trim()).filter(Boolean);

  for (const clause of clauses) {
    if (UNCERTAINTY_MARKER.test(clause)) continue;
    const scopedNumbers = matchMetricAssertions(clause, merged.observations);
    if (!scopedNumbers) return true;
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
      const negated = isNegatedBefore(clause, match.index);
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
      const owner = resolveOwner(m.index ?? 0, i, edgeMatches.length);
      const expected = owner?.waitEdgesCount ?? merged.waitEdgesCount;
      if (expected !== null && Number(m[1]) !== expected) return true;
    }
    const waiterMatches = [
      ...clause.matchAll(/(\d+)\s*个(?:请求|会话|事务|连接|线程)?(?:被[^，。；\n]{0,12}(?:阻塞|等待|锁住)|正在(?:阻塞|等待)|处于(?:阻塞|等待))/g),
      ...clause.matchAll(/(?:其中|中有)\s*(\d+)\s*个(?:请求|会话|事务|连接)?(?:被[^，。；\n]{0,8})?(?:阻塞|等待)/g),
    ];
    for (let i = 0; i < waiterMatches.length; i++) {
      const m = waiterMatches[i];
      const owner = resolveOwner(m.index ?? 0, i, waiterMatches.length);
      const expected = owner?.waitersCount ?? merged.waitersCount;
      if (expected !== null && Number(m[1]) !== expected) return true;
    }
    const sessionMatches = [...clause.matchAll(/(?:会话(?:总数|数)?(?:为|是)\s*(\d+)|共\s*(\d+)\s*个会话|(\d+)\s*个会话中|有\s*(\d+)\s*个会话)/g)];
    for (let i = 0; i < sessionMatches.length; i++) {
      const m = sessionMatches[i];
      const val = Number(m[1] ?? m[2] ?? m[3] ?? m[4]);
      const owner = resolveOwner(m.index ?? 0, i, sessionMatches.length);
      if (owner && owner.sessionsCount !== null) {
        if (val !== owner.sessionsCount) return true;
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
    for (let i = 0; i < remainingNums.length; i++) {
      const m = remainingNums[i];
      const n = parseNumericToken(m[1]);
      const isPct = m[2] === '%';
      if (!Number.isFinite(n)) continue;
      // Ignore numeric path segments such as `/run/user/991` that appear inside a path token.
      const matchStart = m.index ?? 0;
      if (scopedNumbers.has(matchStart) || scopedNumbers.has(matchStart - 1) && scrubbed[matchStart - 1] === '-') continue;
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
