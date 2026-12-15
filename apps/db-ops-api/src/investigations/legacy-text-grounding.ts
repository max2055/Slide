import {
  SERVER_LEGACY_METRIC_ALIASES,
  extractReceiptSnapshot,
  type ReceiptSnapshot,
  type AlertReceiptSnapshot,
  type MysqlActivityReceiptSnapshot,
  type RelationsReceiptSnapshot,
} from './structured-facts.js';

export const UNGROUNDED_METRIC = /\d+(?:\.\d+)?\s*(?:%|ms|MB|GB|KB|MiB|GiB|秒|分钟|次|个|条|核)/i;
export const AFFIRMATIVE_CAUSE = /(?:因.+(?:导致|超时|阻塞|失败|异常)|由于.+(?:导致|超时|阻塞|失败)|根因为|根因是|故障原因(?:为|是)|已确认.*健康|已恢复正常)/;
const SENTENCE_SPLIT = /[。\n!?！？]+/;
export const CLAUSE_SPLIT = /[，。；;\n!?！？]+/;
const NEGATION_MARKER = /(?:未(?:发现|见|观[测察]到|出现|检测到|捕获|发生|提供|采集到|记录到|暴露|包含|返回)|没有(?:任何)?|无(?:任何)?|缺(?:乏|少)?|不存在(?:任何)?|未发生|并非|并不是|不含|零|(?<!\d)0\s*(?:个|条|次))/;
const POST_EMPTY_MARKER = /^[^，。；;\n]{0,40}(?:(?:均|全|都)?为空|为\s*(?:0|零|\[\s*\])|=\s*(?:0|\[\s*\])|(?:数量|总数|计数|条数)\s*(?:为|是|=)\s*0\b|缺少|缺失|未留档|未记录|未捕获|无(?:任何)?(?:等待|阻塞|锁|异常|记录))/;
const DIMENSION_CARDINALITY_AFTER = /^\s*(?:(?:个|条|组)\s*(?:[a-z0-9_.*-]+\s+)?)?(?:返回)?(?:库维度|数据库|实例|节点|主机|设备|挂载点|接口|序列|维度|维|库|dimensions?\b|series\b)/i;
const METRIC_CATALOG_COUNT_AFTER = /^\s*(?:(?:个|条|项)?(?:监控)?指标|项(?=$|[，。；;\s（(]))/;
const POINT_COUNT_AFTER = /^\s*(?:(?:个|条)(?:有效|原始|不同|实际)?(?:采样点|观测点|样本点|数据点|时间点|观测值|点)|(?:有效|原始|不同|实际)?(?:采样点|观测点|样本点|数据点|时间点|点))/;
const REMAINDER_BEFORE = /(?:其余|其他|剩余|另外|除[^，。；;\n]{1,40}外(?:的)?)\s*$/;
const FULL_WINDOW_CUE = /(?:全窗口|整个(?:窗口|查询|时段)|全程|总体)/;
const FAULT_CONJUNCT_SPLIT = /(?:并且|而且|但是|同时|然而|不过|(?<!不)但|(?<!尚)且|并(?!非|不是)|而(?!非|不是)|(?=(?:也|亦|均)(?:没有|无|未|不存在|不是|并非)))/;
const UNIVERSAL_SERIES_CLAUSE = /(?:均|全部|全都|所有)/;
const UNIVERSAL_POINT_COUNT_CLAUSE = /(?:均|全部|全都|所有|各库|各维|各序列|每个|每维|每条|per[\s-]?series|each)/i;
const AGGREGATE_POINT_COUNT_BEFORE = /(?:共(?:计|返回|有|含)?|总(?:计|共|数)?|累计|合计|total)\s*$/i;
const UNCERTAINTY_MARKER = /(?:不能确认|无法确认|不能验证|无法验证|不足以验证|不能证明|无法证明|^(?:这|此|其|该结果|单点连接数|零告警|0\s*告警|以上)?(?:并|也|仍)?不证明|尚待验证|未证实|缺乏.*证据|不足以确定|不足以区分|无法区分|不能区分|不能排除|无法排除|不能(?:把|将)[^，。；;\n]{0,24}归因为|不能以\s*0\s*(?:补齐|替代|填充|伪装)|(?:不能|不得|不可)(?:把|将)[^，。；;\n]{0,16}(?:当作|视为|推定为|当成|补齐为|按)\s*0|(?:不能|不得|不可)(?:推定|假设|视为|当作|按)(?:为|成)?\s*0)/;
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
  sessionsByCommand: Map<string, Set<number>>;
  hasCommandSessionBreakdown: boolean;
  hasTruncatedSessionSnapshot: boolean;
  waitersCount: number | null;
  waitEdgesCount: number | null;
  numbers: number[];
}

interface ResourceScopeInfo {
  key: string;
  positiveFaults: Set<FaultKind>;
  negatedFaults: Set<FaultKind>;
  sessionsCounts: Set<number>;
  sessionsByCommand: Map<string, Set<number>>;
  hasCommandSessionBreakdown: boolean;
  hasTruncatedSessionSnapshot: boolean;
  waitersCounts: Set<number>;
  waitEdgesCounts: Set<number>;
  hasTruncatedLockGraph: boolean;
  activeTransactionsCounts: Set<number>;
  hasTruncatedActiveTransactions: boolean;
  hasRelationsEvidence: boolean;
  relationsCounts: Set<number>;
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

interface SeriesSummaryStats {
  truncated: boolean;
  windowFrom?: number;
  windowTo?: number;
  peak?: { value: number; time?: number };
  trough?: { value: number; time?: number };
  latest?: { value: number; time?: number };
}

export interface EvidenceProfile {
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
  sessionsByCommand: Map<string, Set<number>>;
  hasCommandSessionBreakdown: boolean;
  hasTruncatedSessionSnapshot: boolean;
  hasTruncatedLockGraph: boolean;
  activeTransactionsCounts: Set<number>;
  hasTruncatedActiveTransactions: boolean;
  hasAlertEvidence: boolean;
  alertIds: Set<number>;
  alertResourcesById: Map<number, Set<string>>;
  alertThresholds: Set<number>;
  alertReturnedCounts: Set<number>;
  alertExactTotals: Set<number>;
  hasIncompleteAlertScope: boolean;
  hasCompleteAlertScope: boolean;
  hasRelationsEvidence: boolean;
  relationsCounts: Set<number>;
  waitersCount: number | null;
  waitersCounts: Set<number>;
  waitEdgesCount: number | null;
  waitEdgesCounts: Set<number>;
  seriesPointCounts: Map<string, Set<number>>;
  metricTotalPointCounts: Map<string, Set<number>>;
  seriesStats: Map<string, SeriesSummaryStats>;
  projectionMetaByKey: Map<string, Set<number>>;
  seriesProjectionMeta: Map<string, Map<string, Set<number>>>;
  targets: Map<string, ScopedTargetInfo>;
  resourceTargets: Map<string, ResourceScopeInfo>;
  snapshots: ReceiptSnapshot[];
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
    sessionsByCommand: new Map<string, Set<number>>(),
    hasCommandSessionBreakdown: false,
    hasTruncatedSessionSnapshot: false,
    hasTruncatedLockGraph: false,
    activeTransactionsCounts: new Set<number>(),
    hasTruncatedActiveTransactions: false,
    hasAlertEvidence: false,
    alertIds: new Set<number>(),
    alertResourcesById: new Map<number, Set<string>>(),
    alertThresholds: new Set<number>(),
    alertReturnedCounts: new Set<number>(),
    alertExactTotals: new Set<number>(),
    hasIncompleteAlertScope: false,
    hasCompleteAlertScope: false,
    hasRelationsEvidence: false,
    relationsCounts: new Set<number>(),
    waitersCount: null,
    waitersCounts: new Set<number>(),
    waitEdgesCount: null,
    waitEdgesCounts: new Set<number>(),
    seriesPointCounts: new Map<string, Set<number>>(),
    metricTotalPointCounts: new Map<string, Set<number>>(),
    seriesStats: new Map<string, SeriesSummaryStats>(),
    projectionMetaByKey: new Map<string, Set<number>>(),
    seriesProjectionMeta: new Map<string, Map<string, Set<number>>>(),
    targets: new Map<string, ScopedTargetInfo>(),
    resourceTargets: new Map<string, ResourceScopeInfo>(),
    snapshots: [],
  };
}

function addProjectionMeta(profile: EvidenceProfile, series: string, key: string, value: number): void {
  if (!Number.isFinite(value)) return;
  const k = key.toLowerCase();
  const globalSet = profile.projectionMetaByKey.get(k) ?? new Set<number>();
  globalSet.add(value);
  profile.projectionMetaByKey.set(k, globalSet);
  const seriesMap = profile.seriesProjectionMeta.get(series) ?? new Map<string, Set<number>>();
  const seriesSet = seriesMap.get(k) ?? new Set<number>();
  seriesSet.add(value);
  seriesMap.set(k, seriesSet);
  profile.seriesProjectionMeta.set(series, seriesMap);
}

function getOrCreateResourceScope(profile: EvidenceProfile, rawKey: string): ResourceScopeInfo {
  const key = rawKey.trim().toLowerCase();
  let info = profile.resourceTargets.get(key);
  if (!info) {
    info = {
      key,
      positiveFaults: new Set<FaultKind>(),
      negatedFaults: new Set<FaultKind>(),
      sessionsCounts: new Set<number>(),
      sessionsByCommand: new Map<string, Set<number>>(),
      hasCommandSessionBreakdown: false,
      hasTruncatedSessionSnapshot: false,
      waitersCounts: new Set<number>(),
      waitEdgesCounts: new Set<number>(),
      hasTruncatedLockGraph: false,
      activeTransactionsCounts: new Set<number>(),
      hasTruncatedActiveTransactions: false,
      hasRelationsEvidence: false,
      relationsCounts: new Set<number>(),
    };
    profile.resourceTargets.set(key, info);
  }
  return info;
}

function extractResourceScopeKey(obj: Record<string, unknown>): string | null {
  if (typeof obj.instanceId === 'number' && Number.isSafeInteger(obj.instanceId)) return `instance:${obj.instanceId}`;
  if (typeof obj.instance_id === 'number' && Number.isSafeInteger(obj.instance_id)) return `instance:${obj.instance_id}`;
  if (typeof obj.server_id === 'number' && Number.isSafeInteger(obj.server_id)) return `server:${obj.server_id}`;
  if (typeof obj.serverId === 'number' && Number.isSafeInteger(obj.serverId)) return `server:${obj.serverId}`;
  if (obj.resource && typeof obj.resource === 'object' && !Array.isArray(obj.resource)) {
    const r = obj.resource as Record<string, unknown>;
    if (typeof r.type === 'string') {
      const rid = Number(r.id);
      if (Number.isSafeInteger(rid)) return `${r.type.trim().toLowerCase()}:${rid}`;
    }
  }
  return null;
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
      sessionsByCommand: new Map<string, Set<number>>(),
      hasCommandSessionBreakdown: false,
      hasTruncatedSessionSnapshot: false,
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
  let prefix = clause.slice(0, matchIndex)
    .replace(/[（(]\s*不含\s*[）)]/g, '')
    // "未出现环路的锁等待链" / "无环锁等待链" negates cycle presence, never the lock-wait chain itself.
    .replace(/(?:未出现|不存在|没有|无)\s*环路?(?:的)?/g, '');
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
    // 13-digit epoch-millisecond timestamps followed by "ms" (e.g. "time=1795926000000 ms") are
    // timestamps verified against observedTimestampsMs, not elapsed durations.
    if (/^ms$/i.test(m[2]) && /^\d{13}$/.test(m[1]) && isEpochMsTimestamp(raw)) continue;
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

function parseEvidenceText(
  text: string,
  profile: EvidenceProfile,
  targetScope?: ScopedTargetInfo,
  resourceScope?: ResourceScopeInfo,
): void {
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
        resourceScope?.negatedFaults.add(rule.kind);
      } else {
        profile.positiveFaults.add(rule.kind);
        targetScope?.positiveFaults.add(rule.kind);
        resourceScope?.positiveFaults.add(rule.kind);
      }
    }
  }
}

const TARGET_KEY_NAMES = ['target', 'service', 'instance_name', 'server_name', 'resource_name', 'mount', 'device'];

// Dedicated alert ID / threshold, alert-count, relations, and natural-order session-count patterns
// shared between metric-assertion span exclusion and Step 5 semantic slot verification (Round-17/18).
const ALERT_ID_CLAIM_PATTERN = /(?:(?:活跃|活动|已确认(?:的)?|HertzBeat\s*)?(?:告警|alert)(?:事件|记录|条目)?(?:(?:编号|号|ID)\s*(?:[:=：]|为|是)?|\s*[:：]\s*(?=[#iI编]))?)\s*(?:[(（][^()（）\d]{0,24})?(?:(?:id|ID|编号|号)\s*(?:[:=：]|为|是)?\s*|#)?(\d+)(?!\d|\s*(?:条|个|次|%|[-/:]|count\b|ms\b|s\b|秒|分钟|小时|天))/gi;
const ALERT_ID_PREFIX_PATTERN = /(?<!\d)(\d+)\s*号\s*(?:活跃|活动|已确认(?:的)?)?告警/gi;
const ALERT_ID_KEY_PATTERN = /\balert_?id\s*(?:[:=：]|为|是)?\s*(\d+)(?!\d)/gi;
const THRESHOLD_TEXT_PATTERN = /(?:阈值|threshold)\s*(?:为|是|达到|达|约达|超过|低于|高于|设为|设定为|配置为|:|：)?\s*(?:>=|<=|>|<|=|≥|≤)?\s*(-?\d+(?:\.\d+)?)(?!\d|\.\d)/gi;
const ALERT_COUNT_META_SPAN_PATTERN = /(?:已确认(?:的)?)?(?:活跃|活动)?告警(?:总数|总计|数量|数)\s*(?:为|是|:|：|=)\s*(\d+)\s*条?|(?:返回|确认|共有?|存在|仅(?:有)?|触发|产生|新增|列出)\s*(\d+)\s*条\s*(?:已确认(?:的)?)?(?:[A-Za-z]+级|[“"「][^”"」]{1,20}[”"」])?(?:活跃|活动)?告警|(?:已确认(?:的)?)?(?:活跃|活动)?告警(?:列表)?\s*(?:为|是|:|：|=)?\s*(\d+)\s*条/gi;
const PROJECTION_META_KV_PATTERN = /\b(inputPoints|validPoints|nullPoints|outputPoints|maxGapMs|leadingGapMs|trailingGapMs|receiptPointCount|previewPointCount)\s*(?:[:=：]|为|是)\s*(\d+(?:\.\d+)?)(?:\s*(?:ms|毫秒|个|条))?(?!\d)/gi;
const SESSION_META_SPAN_PATTERN = /(?:Sleep|Query|空闲|活跃)(?:\/[A-Za-z_]+)?\s*会话(?:数|总数)?\s*(?:为|是|:|：|=)?\s*(\d+)\s*个?|(\d+)\s*个\s*(?:Sleep|Query|空闲|活跃)(?:\/[A-Za-z_]+)?\s*会话|(\d+)\s*个\s*(?:为|是)\s*(?:Sleep|Query|空闲|活跃)(?:\/[A-Za-z_]+)?(?![A-Za-z])(?!\s*(?:的)?事务)|(?<![A-Za-z])会话(?:总数|数)\s*(?:为|是|:|：|=)?\s*(\d+)\s*个?|(?:快照|现场|当前|共(?:有)?|显示|包含|返回|有)\s*(\d+)\s*个\s*(?:Sleep|Query|空闲|活跃)?\s*会话(?!\s*(?:等待|被|阻塞|正在))|(?:Sleep|Query)(?:\/[A-Za-z_]+)?\s*(?:为|是|:|：|=)?\s*(\d+)\s*个(?:\s*会话)?(?!\s*(?:事务|等待|阻塞|连接|告警|指标|点|库|表))|\bsession_count\s*=\s*(\d+)\b/gi;

function extractResourceMentions(text: string): Array<{ index: number; end: number; ref: string }> {
  const hits: Array<{ index: number; end: number; ref: string }> = [];
  for (const m of text.matchAll(/\b(instance|server|network_device)\s*:\s*(\d+)(?!\d)/gi)) {
    hits.push({ index: m.index ?? 0, end: (m.index ?? 0) + m[0].length, ref: `${m[1].toLowerCase()}:${Number(m[2])}` });
  }
  for (const m of text.matchAll(/\b(instance|server|network_device)[_.]?id\s*(?:[:=：]|为|是)\s*(\d+)(?!\d)/gi)) {
    hits.push({ index: m.index ?? 0, end: (m.index ?? 0) + m[0].length, ref: `${m[1].toLowerCase()}:${Number(m[2])}` });
  }
  for (const m of text.matchAll(/(?:数据库)?(实例|服务器|主机|网络设备)\s*(?:#\s*|(?:id|ID|编号)\s*(?:[:=：]|为|是)?\s*)?(\d+)(?!\d)/g)) {
    const kind = m[1] === '实例' ? 'instance' : (m[1] === '网络设备' ? 'network_device' : 'server');
    hits.push({ index: m.index ?? 0, end: (m.index ?? 0) + m[0].length, ref: `${kind}:${Number(m[2])}` });
  }
  hits.sort((a, b) => a.index - b.index || (b.end - b.index) - (a.end - a.index));
  const deduped: Array<{ index: number; end: number; ref: string }> = [];
  for (const h of hits) {
    if (deduped.some(prev => h.index >= prev.index && h.end <= prev.end)) continue;
    deduped.push(h);
  }
  return deduped;
}

function extractThresholdsFromText(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(new RegExp(THRESHOLD_TEXT_PATTERN.source, 'gi'))) {
    const n = Number(m[1]);
    if (Number.isFinite(n)) out.push(n);
  }
  return out;
}

function recordAlertRecord(rec: Record<string, unknown>, profile: EvidenceProfile): void {
  const rawId = typeof rec.id === 'number'
    ? rec.id
    : (typeof rec.id === 'string' && /^\d+$/.test(rec.id.trim()) ? Number(rec.id.trim()) : Number.NaN);
  if (Number.isSafeInteger(rawId)) {
    profile.alertIds.add(rawId);
    const resSet = profile.alertResourcesById.get(rawId) ?? new Set<string>();
    const resObj = rec.resource && typeof rec.resource === 'object' ? rec.resource as Record<string, unknown> : null;
    if (resObj && typeof resObj.type === 'string') {
      const rid = Number(resObj.id);
      if (Number.isSafeInteger(rid)) resSet.add(`${resObj.type.trim().toLowerCase()}:${rid}`);
    }
    const instId = Number(rec.instance_id);
    if (rec.instance_id !== undefined && rec.instance_id !== null && Number.isSafeInteger(instId)) {
      resSet.add(`instance:${instId}`);
    }
    const srvId = Number(rec.server_id);
    if (rec.server_id !== undefined && rec.server_id !== null && Number.isSafeInteger(srvId)) {
      resSet.add(`server:${srvId}`);
    }
    const netId = Number(rec.network_device_id);
    if (rec.network_device_id !== undefined && rec.network_device_id !== null && Number.isSafeInteger(netId)) {
      resSet.add(`network_device:${netId}`);
    }
    if (resSet.size > 0) profile.alertResourcesById.set(rawId, resSet);
  }
  for (const key of ['threshold', 'alert_threshold', 'warning_threshold', 'critical_threshold', 'emergency_threshold']) {
    const tv = extractStructuredNumericValue(rec[key]);
    if (Number.isFinite(tv)) profile.alertThresholds.add(tv);
  }
  for (const textKey of ['summary', 'title', 'message', 'description', 'expression', 'expr']) {
    if (typeof rec[textKey] === 'string') {
      for (const tv of extractThresholdsFromText(rec[textKey] as string)) profile.alertThresholds.add(tv);
    }
  }
}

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
    if (!definition && typeof item?.id === 'string') {
      const dimensionId = item.dimension?.id;
      const readDimensions = (value: unknown) => typeof dimensionId === 'string' && typeof value === 'string' ? { [dimensionId]: value } : undefined;
      const itemStatus = typeof item.status === 'string'
        ? item.status
        : (typeof payload.status === 'string' ? payload.status : 'available');
      const usable = itemStatus === 'available' || itemStatus === 'partial';
      const before = profile.observations.length;
      const itemTime = parseObsTime(item.time);
      if (itemTime !== undefined && isEpochMsTimestamp(itemTime)) {
        profile.observedTimestampsMs.add(itemTime);
      }
      for (const row of Array.isArray(item.rows) ? item.rows : []) {
        add(item.id, undefined, payload.resource, readDimensions(row.dimension ?? row.dimensionValue), usable ? row.value : null, item.unit, item.id, row.time ?? itemTime);
      }
      let totalMetricPoints = 0;
      for (const row of Array.isArray(item.series) ? item.series : []) {
        const pts = Array.isArray(row.points) ? row.points : [];
        const rowDims = readDimensions(row.dimension ?? row.dimensionValue);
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
        const windowFrom = typeof payloadWindow?.from === 'number' && Number.isFinite(payloadWindow.from)
          ? payloadWindow.from
          : undefined;
        const windowTo = typeof payloadWindow?.to === 'number' && Number.isFinite(payloadWindow.to)
          ? payloadWindow.to
          : undefined;
        if (summary) {
          for (const metaKey of ['inputPoints', 'validPoints', 'nullPoints', 'outputPoints', 'maxGapMs', 'leadingGapMs', 'trailingGapMs'] as const) {
            const mv = summary[metaKey];
            if (typeof mv === 'number' && Number.isFinite(mv)) {
              addProjectionMeta(profile, series, metaKey, mv);
            }
          }
          if (typeof row.receiptPointCount === 'number' && Number.isFinite(row.receiptPointCount)) {
            addProjectionMeta(profile, series, 'receiptPointCount', row.receiptPointCount);
          } else if (pts.length > 0) {
            addProjectionMeta(profile, series, 'receiptPointCount', pts.length);
          }
          if (typeof row.previewPointCount === 'number' && Number.isFinite(row.previewPointCount)) {
            addProjectionMeta(profile, series, 'previewPointCount', row.previewPointCount);
          } else if (pts.length > 8) {
            addProjectionMeta(profile, series, 'previewPointCount', 8);
          } else if (pts.length > 0) {
            addProjectionMeta(profile, series, 'previewPointCount', pts.length);
          }
          let compactUniqueCount = pts.length;
          const stats: SeriesSummaryStats = {
            truncated: summary.truncated === true
              || row.truncated === true
              || (typeof summary.inputPoints === 'number' && summary.inputPoints > pts.length),
            ...(windowFrom !== undefined ? { windowFrom } : {}),
            ...(windowTo !== undefined ? { windowTo } : {}),
          };
          for (const key of ['peak', 'trough', 'latest'] as const) {
            const sp = recordObject(summary[key]);
            if (!sp) continue;
            const spTime = parseObsTime(sp.time);
            const spVal = usable ? extractStructuredNumericValue(sp.value) : Number.NaN;
            if (Number.isFinite(spVal)) {
              stats[key] = { value: spVal, ...(spTime !== undefined ? { time: spTime } : {}) };
            }
            if (spTime !== undefined && seenTimes.has(spTime)) continue;
            if (spTime !== undefined) seenTimes.add(spTime);
            add(item.id, undefined, payload.resource, rowDims, usable ? sp.value : null, item.unit, item.id, sp.time);
            if (key === 'peak' || key === 'latest') compactUniqueCount += 1;
          }
          profile.seriesStats.set(series, stats);
          if (compactUniqueCount > pts.length) {
            addCountToMap(profile.seriesPointCounts, series, compactUniqueCount);
          }
        } else if (windowFrom !== undefined || windowTo !== undefined || row.truncated === true) {
          profile.seriesStats.set(series, {
            truncated: row.truncated === true,
            ...(windowFrom !== undefined ? { windowFrom } : {}),
            ...(windowTo !== undefined ? { windowTo } : {}),
          });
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

function walkStructuredEvidence(
  value: unknown,
  profile: EvidenceProfile,
  targetScope?: ScopedTargetInfo,
  depth = 0,
  resourceScope?: ResourceScopeInfo,
): void {
  if (depth > 16 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    parseEvidenceText(value, profile, targetScope, resourceScope);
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
    for (const item of value) walkStructuredEvidence(item, profile, targetScope, depth + 1, resourceScope);
    return;
  }
  if (typeof value !== 'object') return;
  const obj = value as Record<string, unknown>;
  const localResKey = extractResourceScopeKey(obj);
  const localResource = localResKey ? getOrCreateResourceScope(profile, localResKey) : resourceScope;
  const degradedSections = new Set<string>();
  if (Array.isArray(obj.degraded_sections)) {
    for (const entry of obj.degraded_sections) {
      if (typeof entry === 'string' && entry.trim()) {
        degradedSections.add(entry.trim().toLowerCase());
      } else if (entry && typeof entry === 'object' && typeof (entry as Record<string, unknown>).section === 'string') {
        const sec = ((entry as Record<string, unknown>).section as string).trim().toLowerCase();
        if (sec) degradedSections.add(sec);
      }
    }
  }
  if (degradedSections.has('session_states')) {
    profile.hasTruncatedSessionSnapshot = true;
    if (targetScope) targetScope.hasTruncatedSessionSnapshot = true;
    if (localResource) localResource.hasTruncatedSessionSnapshot = true;
  }
  if (degradedSections.has('lock_wait_chains')) {
    profile.hasTruncatedLockGraph = true;
    if (localResource) localResource.hasTruncatedLockGraph = true;
  }
  if (degradedSections.has('active_transactions')) {
    profile.hasTruncatedActiveTransactions = true;
    if (localResource) localResource.hasTruncatedActiveTransactions = true;
  }
  if (obj.kind === 'alert') {
    profile.hasAlertEvidence = true;
    recordAlertRecord(obj, profile);
  }
  if (obj.source === 'hertzbeat' && Array.isArray(obj.metrics)) {
    // The samples are indexed separately by metric and dimension. Do not let
    // their values or timestamps ground an unrelated numeric assertion.
    const { metrics: _metrics, ...metadata } = obj;
    walkStructuredEvidence(metadata, profile, targetScope, depth + 1, localResource);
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
      parseEvidenceText(val, profile, localTarget, localResource);
      continue;
    }
    if (typeof val === 'boolean') {
      for (const rule of FAULT_PATTERNS) {
        if (!rule.keyPattern.test(lowerKey)) continue;
        if (val) {
          profile.positiveFaults.add(rule.kind);
          localTarget?.positiveFaults.add(rule.kind);
          localResource?.positiveFaults.add(rule.kind);
        } else {
          profile.negatedFaults.add(rule.kind);
          localTarget?.negatedFaults.add(rule.kind);
          localResource?.negatedFaults.add(rule.kind);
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
      if (lowerKey === 'alert_id' && Number.isSafeInteger(val)) {
        profile.hasAlertEvidence = true;
        profile.alertIds.add(val);
      } else if (lowerKey === 'active_alerts' && Number.isSafeInteger(val) && val >= 0) {
        profile.hasAlertEvidence = true;
        profile.hasCompleteAlertScope = true;
        profile.alertExactTotals.add(val);
        profile.alertReturnedCounts.add(val);
      } else if (/^(?:threshold|alert_threshold|warning_threshold|critical_threshold|emergency_threshold)$/.test(lowerKey)) {
        profile.alertThresholds.add(val);
      }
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
        // Per-group `session_count` inside a `session_states` entry is aggregated by command below,
        // never mixed into snapshot-level total `sessionsCounts`.
        const isSessionStateRow = lowerKey === 'session_count'
          && (typeof obj.command === 'string' || typeof obj.activity_state === 'string');
        if (!isSessionStateRow) {
          if (localTarget) localTarget.sessionsCount = val;
          else {
            profile.sessionsCount = val;
            profile.sessionsCounts.add(val);
          }
          localResource?.sessionsCounts.add(val);
        }
      }
      if (/^(?:waiters|waiting|waiting_count|waiting_transactions|blocked|blocked_requests|blocked_sessions|lock_waiters)$/.test(lowerKey)) {
        if (localTarget) localTarget.waitersCount = val;
        else {
          profile.waitersCount = val;
          profile.waitersCounts.add(val);
        }
        localResource?.waitersCounts.add(val);
        if (val === 0) {
          profile.negatedFaults.add('lock');
          localTarget?.negatedFaults.add('lock');
          localResource?.negatedFaults.add('lock');
        } else if (val > 0) {
          profile.positiveFaults.add('lock');
          localTarget?.positiveFaults.add('lock');
          localResource?.positiveFaults.add('lock');
        }
      }
      if (/^(?:wait_edges|blocking_edges|lock_wait_edges)$/.test(lowerKey)) {
        if (localTarget) localTarget.waitEdgesCount = val;
        else {
          profile.waitEdgesCount = val;
          profile.waitEdgesCounts.add(val);
        }
        localResource?.waitEdgesCounts.add(val);
        if (val === 0) {
          profile.negatedFaults.add('lock');
          localTarget?.negatedFaults.add('lock');
          localResource?.negatedFaults.add('lock');
        } else if (val > 0) {
          profile.positiveFaults.add('lock');
          localTarget?.positiveFaults.add('lock');
          localResource?.positiveFaults.add('lock');
        }
      }
      for (const rule of FAULT_PATTERNS) {
        if (!rule.keyPattern.test(lowerKey)) continue;
        if (val === 0) {
          profile.negatedFaults.add(rule.kind);
          localTarget?.negatedFaults.add(rule.kind);
          localResource?.negatedFaults.add(rule.kind);
        } else if (val > 0) {
          profile.positiveFaults.add(rule.kind);
          localTarget?.positiveFaults.add(rule.kind);
          localResource?.positiveFaults.add(rule.kind);
        }
      }
      continue;
    }
    if (Array.isArray(val)) {
      const isSectionDegraded = degradedSections.has(lowerKey);
      if (!isSectionDegraded) {
        profile.numbers.add(val.length);
      }
      if (lowerKey === 'alerts') {
        profile.hasAlertEvidence = true;
        profile.alertReturnedCounts.add(val.length);
        const isIncomplete = obj.partial === true || obj.truncated === true || obj.total === null;
        if (isIncomplete) {
          profile.hasIncompleteAlertScope = true;
        } else {
          profile.hasCompleteAlertScope = true;
          const exactTotal = typeof obj.total === 'number' && Number.isSafeInteger(obj.total) ? obj.total : val.length;
          profile.alertExactTotals.add(exactTotal);
        }
        for (const item of val) {
          if (item && typeof item === 'object') {
            recordAlertRecord(item as Record<string, unknown>, profile);
          }
        }
      }
      if (lowerKey === 'relations') {
        profile.hasRelationsEvidence = true;
        profile.relationsCounts.add(val.length);
        if (localResource) {
          localResource.hasRelationsEvidence = true;
          localResource.relationsCounts.add(val.length);
        }
      }
      if (lowerKey === 'active_transactions') {
        const isTrxPartial = isSectionDegraded
          || obj.truncated === true
          || obj.status === 'partial'
          || obj.status === 'degraded';
        if (isTrxPartial) {
          profile.hasTruncatedActiveTransactions = true;
          if (localResource) localResource.hasTruncatedActiveTransactions = true;
        } else {
          profile.activeTransactionsCounts.add(val.length);
          if (localResource) localResource.activeTransactionsCounts.add(val.length);
        }
        if (isSectionDegraded) continue;
      }
      if (lowerKey === 'session_states') {
        const isSnapshotPartial = isSectionDegraded
          || obj.truncated === true
          || obj.status === 'partial'
          || obj.status === 'degraded'
          || obj.graph_complete === false;
        if (isSectionDegraded) {
          profile.hasTruncatedSessionSnapshot = true;
          if (localTarget) localTarget.hasTruncatedSessionSnapshot = true;
          if (localResource) localResource.hasTruncatedSessionSnapshot = true;
          continue;
        }
        const perCommandTotals = new Map<string, number>();
        let totalSessions = 0;
        let sawValidCount = false;
        let sawUnknownCommand = false;
        for (const item of val) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as Record<string, unknown>;
          const rawCount = rec.session_count !== undefined ? rec.session_count : rec.count;
          const count = Number(rawCount);
          if (!Number.isFinite(count) || count < 0) continue;
          sawValidCount = true;
          totalSessions += count;
          const rawCmd = typeof rec.command === 'string' && rec.command.trim()
            ? rec.command
            : (typeof rec.state === 'string' && rec.state.trim() ? rec.state : null);
          if (rawCmd) {
            const cmd = rawCmd.trim().toLowerCase();
            perCommandTotals.set(cmd, (perCommandTotals.get(cmd) ?? 0) + count);
          } else {
            sawUnknownCommand = true;
          }
        }
        if (isSnapshotPartial) {
          profile.hasTruncatedSessionSnapshot = true;
          if (localTarget) localTarget.hasTruncatedSessionSnapshot = true;
          if (localResource) localResource.hasTruncatedSessionSnapshot = true;
        } else if (sawValidCount || val.length === 0) {
          profile.numbers.add(totalSessions);
          if (localTarget) {
            localTarget.sessionsCount = totalSessions;
            localTarget.numbers.push(totalSessions);
          } else {
            profile.sessionsCount = totalSessions;
            profile.sessionsCounts.add(totalSessions);
          }
          if (localResource) localResource.sessionsCounts.add(totalSessions);
          if (!sawUnknownCommand) {
            profile.hasCommandSessionBreakdown = true;
            if (localTarget) localTarget.hasCommandSessionBreakdown = true;
            if (localResource) localResource.hasCommandSessionBreakdown = true;
            for (const [cmd, sum] of perCommandTotals.entries()) {
              profile.numbers.add(sum);
              const cmdSet = profile.sessionsByCommand.get(cmd) ?? new Set<number>();
              cmdSet.add(sum);
              profile.sessionsByCommand.set(cmd, cmdSet);
              if (localTarget) {
                localTarget.numbers.push(sum);
                const tSet = localTarget.sessionsByCommand.get(cmd) ?? new Set<number>();
                tSet.add(sum);
                localTarget.sessionsByCommand.set(cmd, tSet);
              }
              if (localResource) {
                const rSet = localResource.sessionsByCommand.get(cmd) ?? new Set<number>();
                rSet.add(sum);
                localResource.sessionsByCommand.set(cmd, rSet);
              }
            }
          }
        }
      }
      if (isSectionDegraded) {
        continue;
      }
      if (/^(?:wait_chains|blocking_chains|lock_wait_chains|wait_edges)$/.test(lowerKey)) {
        if (degradedSections.has('lock_wait_chains')) {
          profile.hasTruncatedLockGraph = true;
          if (localResource) localResource.hasTruncatedLockGraph = true;
          continue;
        }
        const lockComplete = obj.truncated !== true && obj.graph_complete !== false;
        if (!lockComplete) {
          profile.hasTruncatedLockGraph = true;
          if (localResource) localResource.hasTruncatedLockGraph = true;
        }
        if (lockComplete) {
          if (localTarget) localTarget.waitEdgesCount = val.length;
          else {
            profile.waitEdgesCount = val.length;
            profile.waitEdgesCounts.add(val.length);
          }
          if (localResource) localResource.waitEdgesCounts.add(val.length);
        }
        if (val.length > 0) {
          profile.positiveFaults.add('lock');
          localTarget?.positiveFaults.add('lock');
          localResource?.positiveFaults.add('lock');
        } else if (lockComplete) {
          profile.negatedFaults.add('lock');
          localTarget?.negatedFaults.add('lock');
          localResource?.negatedFaults.add('lock');
        }
      }
      walkStructuredEvidence(val, profile, localTarget, depth + 1, localResource);
      continue;
    }
    if (typeof val === 'string') {
      if (TARGET_KEY_NAMES.includes(lowerKey)) continue;
      if (TIMESTAMP_FIELD_KEY.test(lowerKey)) {
        const parsedTs = Date.parse(val);
        if (Number.isFinite(parsedTs) && isEpochMsTimestamp(parsedTs)) {
          profile.observedTimestampsMs.add(parsedTs);
        }
        continue;
      }
      if (/^(?:ok|normal|healthy|passed|none)$/i.test(val.trim())) continue;
      if (/ER_LOCK_WAIT_TIMEOUT/i.test(val)) {
        profile.positiveFaults.add('lock');
        profile.positiveFaults.add('timeout');
        localTarget?.positiveFaults.add('lock');
        localTarget?.positiveFaults.add('timeout');
        localResource?.positiveFaults.add('lock');
        localResource?.positiveFaults.add('timeout');
      } else {
        parseEvidenceText(val, profile, localTarget, localResource);
      }
      continue;
    }
    if (val && typeof val === 'object') {
      if (lowerKey === 'lock_wait_chains') {
        if (degradedSections.has('lock_wait_chains')) {
          profile.hasTruncatedLockGraph = true;
          if (localResource) localResource.hasTruncatedLockGraph = true;
          continue;
        }
        const lockObj = val as Record<string, unknown>;
        if (Array.isArray(lockObj.edges)) {
          const edgeCount = lockObj.edges.length;
          const lockComplete = lockObj.truncated !== true && lockObj.graph_complete !== false;
          if (!lockComplete) {
            profile.hasTruncatedLockGraph = true;
            if (localResource) localResource.hasTruncatedLockGraph = true;
          }
          if (lockComplete) {
            if (localTarget) localTarget.waitEdgesCount = edgeCount;
            else {
              profile.waitEdgesCount = edgeCount;
              profile.waitEdgesCounts.add(edgeCount);
            }
            if (localResource) localResource.waitEdgesCounts.add(edgeCount);
            const distinctWaiters = new Set<string>();
            for (const edge of lockObj.edges) {
              if (!edge || typeof edge !== 'object') continue;
              const er = edge as Record<string, unknown>;
              const wKey = (typeof er.waiting_trx_id === 'string' && er.waiting_trx_id.trim())
                || (typeof er.waiting_session_id === 'string' && er.waiting_session_id.trim())
                || '';
              if (wKey) distinctWaiters.add(wKey);
            }
            const waiterCount = distinctWaiters.size;
            if (localTarget) localTarget.waitersCount = waiterCount;
            else {
              profile.waitersCount = waiterCount;
              profile.waitersCounts.add(waiterCount);
            }
            if (localResource) localResource.waitersCounts.add(waiterCount);
          }
          if (edgeCount > 0) {
            profile.positiveFaults.add('lock');
            localTarget?.positiveFaults.add('lock');
            localResource?.positiveFaults.add('lock');
          } else if (lockComplete) {
            profile.negatedFaults.add('lock');
            localTarget?.negatedFaults.add('lock');
            localResource?.negatedFaults.add('lock');
          }
        }
      }
      walkStructuredEvidence(val, profile, localTarget, depth + 1, localResource);
    }
  }
}

export function buildEvidenceProfile(row: any, callId = ""): EvidenceProfile {
  const profile = createEmptyProfile();
  profile.snapshots.push(extractReceiptSnapshot(callId, row));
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
    merged.snapshots.push(...entry.snapshots);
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
    if (entry.hasCommandSessionBreakdown) merged.hasCommandSessionBreakdown = true;
    if (entry.hasTruncatedSessionSnapshot) merged.hasTruncatedSessionSnapshot = true;
    if (entry.hasTruncatedLockGraph) merged.hasTruncatedLockGraph = true;
    for (const c of entry.activeTransactionsCounts) merged.activeTransactionsCounts.add(c);
    if (entry.hasTruncatedActiveTransactions) merged.hasTruncatedActiveTransactions = true;
    if (entry.hasAlertEvidence) merged.hasAlertEvidence = true;
    for (const id of entry.alertIds) merged.alertIds.add(id);
    for (const [id, resSet] of entry.alertResourcesById.entries()) {
      const targetSet = merged.alertResourcesById.get(id) ?? new Set<string>();
      for (const r of resSet) targetSet.add(r);
      merged.alertResourcesById.set(id, targetSet);
    }
    for (const tv of entry.alertThresholds) merged.alertThresholds.add(tv);
    for (const c of entry.alertReturnedCounts) merged.alertReturnedCounts.add(c);
    for (const t of entry.alertExactTotals) merged.alertExactTotals.add(t);
    if (entry.hasIncompleteAlertScope) merged.hasIncompleteAlertScope = true;
    if (entry.hasCompleteAlertScope) merged.hasCompleteAlertScope = true;
    if (entry.hasRelationsEvidence) merged.hasRelationsEvidence = true;
    for (const c of entry.relationsCounts) merged.relationsCounts.add(c);
    for (const [cmd, set] of entry.sessionsByCommand.entries()) {
      const targetSet = merged.sessionsByCommand.get(cmd) ?? new Set<number>();
      for (const n of set) targetSet.add(n);
      merged.sessionsByCommand.set(cmd, targetSet);
    }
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
    for (const [seriesId, stats] of entry.seriesStats.entries()) {
      const prev = merged.seriesStats.get(seriesId);
      if (!prev) {
        merged.seriesStats.set(seriesId, { ...stats });
      } else {
        merged.seriesStats.set(seriesId, {
          truncated: prev.truncated || stats.truncated,
          windowFrom: prev.windowFrom !== undefined && stats.windowFrom !== undefined
            ? Math.min(prev.windowFrom, stats.windowFrom)
            : (prev.windowFrom ?? stats.windowFrom),
          windowTo: prev.windowTo !== undefined && stats.windowTo !== undefined
            ? Math.max(prev.windowTo, stats.windowTo)
            : (prev.windowTo ?? stats.windowTo),
          peak: prev.peak ?? stats.peak,
          trough: prev.trough ?? stats.trough,
          latest: prev.latest ?? stats.latest,
        });
      }
    }
    for (const [k, set] of entry.projectionMetaByKey.entries()) {
      const targetSet = merged.projectionMetaByKey.get(k) ?? new Set<number>();
      for (const v of set) targetSet.add(v);
      merged.projectionMetaByKey.set(k, targetSet);
    }
    for (const [seriesId, metaMap] of entry.seriesProjectionMeta.entries()) {
      const targetMap = merged.seriesProjectionMeta.get(seriesId) ?? new Map<string, Set<number>>();
      for (const [k, set] of metaMap.entries()) {
        const targetSet = targetMap.get(k) ?? new Set<number>();
        for (const v of set) targetSet.add(v);
        targetMap.set(k, targetSet);
      }
      merged.seriesProjectionMeta.set(seriesId, targetMap);
    }
    for (const [name, info] of entry.targets.entries()) {
      const target = getOrCreateTarget(merged, name);
      for (const f of info.positiveFaults) target.positiveFaults.add(f);
      for (const f of info.negatedFaults) target.negatedFaults.add(f);
      target.durationsMs.push(...info.durationsMs);
      target.bytes.push(...info.bytes);
      if (info.sessionsCount !== null) target.sessionsCount = info.sessionsCount;
      if (info.hasCommandSessionBreakdown) target.hasCommandSessionBreakdown = true;
      if (info.hasTruncatedSessionSnapshot) target.hasTruncatedSessionSnapshot = true;
      for (const [cmd, set] of info.sessionsByCommand.entries()) {
        const targetSet = target.sessionsByCommand.get(cmd) ?? new Set<number>();
        for (const n of set) targetSet.add(n);
        target.sessionsByCommand.set(cmd, targetSet);
      }
      if (info.waitersCount !== null) target.waitersCount = info.waitersCount;
      if (info.waitEdgesCount !== null) target.waitEdgesCount = info.waitEdgesCount;
      target.numbers.push(...info.numbers);
    }
    for (const [key, rInfo] of entry.resourceTargets.entries()) {
      const rTarget = getOrCreateResourceScope(merged, key);
      for (const f of rInfo.positiveFaults) rTarget.positiveFaults.add(f);
      for (const f of rInfo.negatedFaults) rTarget.negatedFaults.add(f);
      for (const s of rInfo.sessionsCounts) rTarget.sessionsCounts.add(s);
      if (rInfo.hasCommandSessionBreakdown) rTarget.hasCommandSessionBreakdown = true;
      if (rInfo.hasTruncatedSessionSnapshot) rTarget.hasTruncatedSessionSnapshot = true;
      for (const [cmd, set] of rInfo.sessionsByCommand.entries()) {
        const targetSet = rTarget.sessionsByCommand.get(cmd) ?? new Set<number>();
        for (const n of set) targetSet.add(n);
        rTarget.sessionsByCommand.set(cmd, targetSet);
      }
      for (const w of rInfo.waitersCounts) rTarget.waitersCounts.add(w);
      for (const e of rInfo.waitEdgesCounts) rTarget.waitEdgesCounts.add(e);
      if (rInfo.hasTruncatedLockGraph) rTarget.hasTruncatedLockGraph = true;
      for (const tx of rInfo.activeTransactionsCounts) rTarget.activeTransactionsCounts.add(tx);
      if (rInfo.hasTruncatedActiveTransactions) rTarget.hasTruncatedActiveTransactions = true;
      if (rInfo.hasRelationsEvidence) rTarget.hasRelationsEvidence = true;
      for (const rc of rInfo.relationsCounts) rTarget.relationsCounts.add(rc);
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
    .replace(/\b\d{2}:\d{2}(?:\/\d{2})+Z?\b/g, m => ' '.repeat(m.length))
    .replace(/\b\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?\b/g, m => ' '.repeat(m.length))
    .replace(/\b[vV]\d+(?:\.\d+)*\b/g, m => ' '.repeat(m.length))
    .replace(/\b\d+(?:\.\d+){2,}\b/g, m => ' '.repeat(m.length))
    .replace(/(?<=(?:\b(?:MySQL|PostgreSQL|Postgres|Oracle|MariaDB|DM)|达梦)\s*)\d+\.\d+(?:\.\d+)*\b/gi, m => ' '.repeat(m.length));
}

type MetricStatRole = 'peak' | 'min' | 'latest' | 'any';
type CompareOp = 'eq' | 'gt' | 'gte' | 'lt' | 'lte';

function compareScalar(actual: number, stated: number, op: CompareOp, relTolerance = 1e-4): boolean {
  if (op === 'eq') return approxEqual(actual, stated, relTolerance);
  if (op === 'gt') return actual > stated && !approxEqual(actual, stated, relTolerance);
  if (op === 'gte') return actual > stated || approxEqual(actual, stated, relTolerance);
  if (op === 'lt') return actual < stated && !approxEqual(actual, stated, relTolerance);
  return actual < stated || approxEqual(actual, stated, relTolerance);
}

function compareMetricValue(sample: ObservedMetric, value: number, unit: string, op: CompareOp = 'eq'): boolean {
  if (!Number.isFinite(sample.value)) return false;
  const statedUnit = /^(?:次\s*[/／]\s*秒|次每秒)$/.test(unit) ? 'count/s' : unit.toLowerCase();
  if (!statedUnit || statedUnit === sample.unit?.toLowerCase()) {
    return compareScalar(sample.value, value, op);
  }
  if (!sample.unit) return false;
  const durationUnit = /^(?:ms|毫秒|seconds?|secs?|s|秒|minutes?|mins?|min|分钟)$/i;
  if (durationUnit.test(unit) && durationUnit.test(sample.unit)) {
    return compareScalar(durationToMs(sample.value, sample.unit), durationToMs(value, unit), op);
  }
  const bytesUnit = /^(?:TiB|GiB|MiB|KiB|TB|GB|MB|KB|By|bytes|B)$/i;
  if (bytesUnit.test(unit) && bytesUnit.test(sample.unit)) {
    return byteSizeToBytes(sample.value, sample.unit).some(actualBytes =>
      byteSizeToBytes(value, unit).some(statedBytes => compareScalar(actualBytes, statedBytes, op, 0.015)),
    );
  }
  return false;
}

function detectMetricStatRole(localPrefix: string, localSuffix: string): MetricStatRole {
  let bestRole: MetricStatRole | 'avg' | null = null;
  let bestEnd = -1;
  const checkPattern = (regex: RegExp, role: MetricStatRole | 'avg') => {
    for (const m of localPrefix.matchAll(regex)) {
      const end = (m.index ?? 0) + m[0].length;
      if (end >= bestEnd) {
        bestEnd = end;
        bestRole = role;
      }
    }
  };
  checkPattern(/(?:最新值|最新(?:观测|采样|返回)?(?:样本|点)?(?:值)?|末值|最后(?:一个)?(?:采样|观测|返回)?(?:样本|点)?(?:值)?|最近(?:一次)?值|\blatest\b|\blast\b)/gi, 'latest');
  checkPattern(/(?:最低值|最小值|谷值|最低|最小|\btrough\b|\bmin\b)/gi, 'min');
  checkPattern(/(?:峰值|最高值|最大值|最高|最大|\bpeak\b|\bmax\b)/gi, 'peak');
  checkPattern(/(?:平均值|均值|\bavg\b|\bmean\b)/gi, 'avg');
  if (bestRole !== null) {
    return bestRole === 'avg' ? 'any' : bestRole;
  }
  if (/^\s*(?:为|的)?(?:峰值|最高|最大)/.test(localSuffix)) return 'peak';
  if (/^\s*(?:为|的)?(?:最低|最小|谷值)/.test(localSuffix)) return 'min';
  if (/^\s*(?:为|的)?(?:最新值?|末值)/.test(localSuffix)) return 'latest';
  return 'any';
}

function detectCompareOp(localPrefix: string): CompareOp {
  const tail = localPrefix.slice(Math.max(0, localPrefix.length - 20));
  if (/(?:>=|≥|大于等于|不小于|不低于|不少于|至少(?:为|达|达到)?)\s*$/.test(tail)) return 'gte';
  if (/(?:<=|≤|小于等于|不大于|不超过|不多于|至多(?:为)?)\s*$/.test(tail)) return 'lte';
  if (/(?:(?<![<>=!])>|大于|超过|高于|多于)\s*$/.test(tail)) return 'gt';
  if (/(?:(?<![<>=!])<|小于|低于|少于|不足)\s*$/.test(tail)) return 'lt';
  return 'eq';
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
  activeRange?: TimeRangeRef;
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

  const utcHmRegex = /(?<![A-Za-z0-9_:/])(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z)?(?![A-Za-z0-9_:/])/g;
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

interface TimeRangeRef {
  index: number;
  end: number;
  isOutsideQualifier: boolean;
  isRequestedWindow: boolean;
  containsSampleTime: (sampleMs: number) => boolean;
  coversSpan: (minMs: number, maxMs: number) => boolean;
}

function extractTimeRanges(clause: string): TimeRangeRef[] {
  const ranges: TimeRangeRef[] = [];
  const timeRangeRegex = /((?:\d{4}-\d{2}-\d{2}[T ])?\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?)\s*(?:[–—~]|至|到|-(?=\s*\d{2}:|\s*\d{4}-))\s*((?:\d{4}-\d{2}-\d{2}[T ])?\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?)/g;
  const parseEndOffsetMs = (raw: string): number => {
    const m = /(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?/.exec(raw);
    if (!m) return 0;
    if (m[4]) return 0;
    if (m[3]) return 999;
    return 59_999;
  };
  const parseTodMs = (raw: string): { startMs: number; endMs: number } | null => {
    const m = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?Z?$/.exec(raw.trim());
    if (!m) return null;
    const h = Number(m[1]), min = Number(m[2]);
    const sec = m[3] ? Number(m[3]) : 0;
    const ms = m[4] ? Number(m[4].padEnd(3, '0').slice(0, 3)) : 0;
    if (h > 23 || min > 59 || sec > 59) return null;
    const base = ((h * 60 + min) * 60 + sec) * 1000 + ms;
    const pad = m[4] ? 0 : m[3] ? 999 : 59_999;
    return { startMs: base, endMs: base + pad };
  };
  const normalizeIso = (raw: string, fallbackDate?: string): string | null => {
    const trimmed = raw.trim();
    const datePrefix = /^(\d{4}-\d{2}-\d{2})[T ]/.exec(trimmed);
    const full = datePrefix ? trimmed.replace(' ', 'T') : fallbackDate ? `${fallbackDate}T${trimmed}` : null;
    if (!full) return null;
    return /(?:Z|[+-]\d{2}:?\d{2})$/.test(full) ? full : `${full}Z`;
  };
  const isRequestedBefore = (start: number) =>
    /(?:查询请求|请求(?:窗口|时段|范围|区间)?|requested)\s*(?:为|是|:|：)?\s*$/i.test(
      clause.slice(Math.max(0, start - 16), start),
    );

  for (const m of clause.matchAll(timeRangeRegex)) {
    const start = m.index;
    const end = start + m[0].length;
    const leftRaw = m[1].trim();
    const rightRaw = m[2].trim();
    const afterRange = clause.slice(end, Math.min(clause.length, end + 8));
    const isOutsideQualifier = /^\s*(?:之|以)?外/.test(afterRange);
    const isRequestedWindow = isRequestedBefore(start);
    const leftDateMatch = /^(\d{4}-\d{2}-\d{2})[T ]/.exec(leftRaw);
    const rightDateMatch = /^(\d{4}-\d{2}-\d{2})[T ]/.exec(rightRaw);

    if (leftDateMatch || rightDateMatch) {
      const inheritedDate = leftDateMatch?.[1] ?? rightDateMatch?.[1];
      const leftIso = normalizeIso(leftRaw, inheritedDate);
      const rightIso = normalizeIso(rightRaw, inheritedDate);
      if (!leftIso || !rightIso) continue;
      const startMs = Date.parse(leftIso);
      const rawEndMs = Date.parse(rightIso);
      if (!Number.isFinite(startMs) || !Number.isFinite(rawEndMs)) continue;
      const endMs = rawEndMs + parseEndOffsetMs(rightRaw);
      if (startMs > endMs) continue;
      const rawContains = (sampleMs: number) => sampleMs >= startMs && sampleMs <= endMs;
      const rawCovers = (minMs: number, maxMs: number) => startMs <= minMs && endMs >= maxMs;
      const rawOverlaps = (minMs: number, maxMs: number) => startMs <= maxMs && endMs >= minMs;
      ranges.push({
        index: start,
        end,
        isOutsideQualifier,
        isRequestedWindow,
        containsSampleTime: isOutsideQualifier ? (sampleMs: number) => !rawContains(sampleMs) : rawContains,
        coversSpan: isOutsideQualifier ? (minMs: number, maxMs: number) => !rawOverlaps(minMs, maxMs) : rawCovers,
      });
    } else {
      const leftTod = parseTodMs(leftRaw);
      const rightTod = parseTodMs(rightRaw);
      if (!leftTod || !rightTod) continue;
      const startTod = leftTod.startMs;
      const endTod = rightTod.endMs;
      const containsTod = (sampleMs: number) => {
        const d = new Date(sampleMs);
        const tod = ((d.getUTCHours() * 60 + d.getUTCMinutes()) * 60 + d.getUTCSeconds()) * 1000 + d.getUTCMilliseconds();
        return startTod <= endTod ? (tod >= startTod && tod <= endTod) : (tod >= startTod || tod <= endTod);
      };
      ranges.push({
        index: start,
        end,
        isOutsideQualifier,
        isRequestedWindow,
        containsSampleTime: isOutsideQualifier ? (sampleMs: number) => !containsTod(sampleMs) : containsTod,
        coversSpan: isOutsideQualifier
          ? () => false
          : (minMs: number, maxMs: number) => maxMs - minMs < 86_400_000 && containsTod(minMs) && containsTod(maxMs),
      });
    }
  }

  const epochRangeRegex = /(?<!\d)(\d{13})(?!\d)\s*(?:[–—~-]|至|到)\s*(?<!\d)(\d{13})(?!\d)/g;
  for (const m of clause.matchAll(epochRangeRegex)) {
    const start = m.index;
    const end = start + m[0].length;
    const startMs = Number(m[1]);
    const endMs = Number(m[2]);
    if (!isEpochMsTimestamp(startMs) || !isEpochMsTimestamp(endMs) || startMs > endMs) continue;
    const afterRange = clause.slice(end, Math.min(clause.length, end + 8));
    const isOutsideQualifier = /^\s*(?:之|以)?外/.test(afterRange);
    const isRequestedWindow = isRequestedBefore(start);
    const rawContains = (sampleMs: number) => sampleMs >= startMs && sampleMs <= endMs;
    const rawCovers = (minMs: number, maxMs: number) => startMs <= minMs && endMs >= maxMs;
    const rawOverlaps = (minMs: number, maxMs: number) => startMs <= maxMs && endMs >= minMs;
    ranges.push({
      index: start,
      end,
      isOutsideQualifier,
      isRequestedWindow,
      containsSampleTime: isOutsideQualifier ? (sampleMs: number) => !rawContains(sampleMs) : rawContains,
      coversSpan: isOutsideQualifier ? (minMs: number, maxMs: number) => !rawOverlaps(minMs, maxMs) : rawCovers,
    });
  }

  ranges.sort((a, b) => a.index - b.index);
  return ranges;
}

// Return the positions of grounded numeric assertions. Once a clause names a metric,
// its numbers must come from that metric and series, never the receipt's general number pool.
function matchMetricAssertions(
  clause: string,
  samples: readonly ObservedMetric[],
  seriesPointCounts: ReadonlyMap<string, ReadonlySet<number>>,
  metricTotalPointCounts: ReadonlyMap<string, ReadonlySet<number>>,
  seriesStats: ReadonlyMap<string, SeriesSummaryStats>,
  inherited?: InheritedMetricContext,
  outScopes?: Map<string, string>,
  hasObservedSessionCounts = false,
  hasAlertEvidence = false,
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
  const observedResourceRefs = new Set(samples.map(s => s.scopes.get('resource')).filter((r): r is string => Boolean(r)));
  const observedResourceIds = new Set([...observedResourceRefs].map(r => r.split(':')[1]).filter(Boolean));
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
  for (const m of clause.matchAll(/\b(resource|instance|server|network_device)[_.]?id\s*[:=]\s*(\d+)(?!\d)/gi)) {
    if (!observedResourceIds.has(m[2])) continue;
    const prefixKind = m[1].toLowerCase();
    const matchedRef = prefixKind === 'resource'
      ? [...observedResourceRefs].find(r => r.endsWith(`:${m[2]}`))
      : `${prefixKind}:${m[2]}`;
    if (matchedRef) {
      addScope('resource', matchedRef);
      dimensionKeys.add('resource');
      chineseResourceHits.push({ index: m.index, end: m.index + m[0].length });
    }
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
  const allScopeHits = findMentionedTargets(clause, scopes, true);
  const isExcludedScopeHit = (hit: { index: number; end: number }) =>
    /(?:除|除了)\s*$/.test(clause.slice(Math.max(0, hit.index - 6), hit.index))
    && /^\s*(?:以)?外/.test(clause.slice(hit.end, Math.min(clause.length, hit.end + 8)));
  const isRangeEndpointScopeHit = (hit: { index: number; end: number }) =>
    /^\s*(?:…|\.\.\.?|[~～–—])/.test(clause.slice(hit.end, Math.min(clause.length, hit.end + 4)))
    || /(?:…|\.\.\.?|[~～–—])\s*$/.test(clause.slice(Math.max(0, hit.index - 4), hit.index));
  const excludedScopeHits = allScopeHits.filter(isExcludedScopeHit);
  const scopeHits = allScopeHits.filter(hit => !isExcludedScopeHit(hit) && !isRangeEndpointScopeHit(hit));
  const pointTimeRefs = extractPointTimeRefs(clause);
  const timeRangeRefs = extractTimeRanges(clause).filter(r => !r.isRequestedWindow);
  const numericText = withoutTimeAndVersion(clause).split('');
  for (const { index, end } of allScopeHits) numericText.fill(' ', index, end);
  for (const { index, end } of chineseResourceHits) numericText.fill(' ', index, end);
  // Alert IDs, thresholds, and direct session-count mentions (when live session receipts exist)
  // are validated by Steps 5/6 against alert/session fields rather than metric time-series samples.
  const nonMetricMetaSpans: Array<{ start: number; end: number }> = [];
  if (hasAlertEvidence) {
    for (const pat of [ALERT_ID_CLAIM_PATTERN, ALERT_ID_PREFIX_PATTERN, ALERT_ID_KEY_PATTERN, ALERT_COUNT_META_SPAN_PATTERN]) {
      for (const m of clause.matchAll(new RegExp(pat.source, 'gi'))) {
        nonMetricMetaSpans.push({ start: m.index, end: m.index + m[0].length });
      }
    }
  }
  for (const m of clause.matchAll(new RegExp(THRESHOLD_TEXT_PATTERN.source, 'gi'))) {
    nonMetricMetaSpans.push({ start: m.index, end: m.index + m[0].length });
  }
  for (const m of clause.matchAll(new RegExp(PROJECTION_META_KV_PATTERN.source, 'gi'))) {
    nonMetricMetaSpans.push({ start: m.index, end: m.index + m[0].length });
  }
  if (hasObservedSessionCounts) {
    for (const m of clause.matchAll(new RegExp(SESSION_META_SPAN_PATTERN.source, 'gi'))) {
      nonMetricMetaSpans.push({ start: m.index, end: m.index + m[0].length });
    }
  }
  const values = [...numericText.join('').matchAll(/(?<![\w.:/-])(-?(?:\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?))(?:\s*(%|(?:[TGMK]i?B|bit|By|byte[s]?|B|count)\/s|次\s*[/／]\s*秒|次每秒|count|ms|毫秒|seconds?|secs?|s|秒|minutes?|mins?|min|分钟|[TGMK]i?B|By|bytes|B))?(?![\w:/-]|\.\d)/gi)]
    .filter(m => !nonMetricMetaSpans.some(span => m.index >= span.start && m.index < span.end))
    .filter(m => {
      // Epoch-millisecond timestamps (with or without explicit "ms") are verified jointly as PointTimeRef or via exact observedTimestampsMs.
      if ((!m[2] || /^ms$/i.test(m[2])) && /^\d{13}$/.test(m[1]) && isEpochMsTimestamp(Number(m[1]))) return false;
      return true;
    });
  const respectively = /分别|依次|respectively/i.test(clause);
  const isUniversalSeries = UNIVERSAL_SERIES_CLAUSE.test(clause);
  const isUniversalPointCount = UNIVERSAL_POINT_COUNT_CLAUSE.test(clause);
  const isRemainderClause = /(?:其余|其他|剩余|另外|除[^，。；;\n]{1,40}外(?:的)?)/.test(clause);
  const clauseStatRole = detectMetricStatRole(clause, '');

  const partitionTimeRefGroups = (attachedTimes: readonly PointTimeRef[]): { groups: PointTimeRef[][]; disjunctive: boolean } => {
    const groups: PointTimeRef[][] = [];
    let sawDisjunctive = false;
    let sawConjunctive = false;
    for (const ref of attachedTimes) {
      const prevGroup = groups.at(-1);
      const prev = prevGroup?.at(-1);
      if (!prev) {
        groups.push([ref]);
        continue;
      }
      const sameClause = prev.end <= ref.index && ref.end <= clause.length;
      const between = sameClause ? clause.slice(prev.end, ref.index) : '';
      if (sameClause && /(?:或者|或|\bor\b)/i.test(between)) {
        sawDisjunctive = true;
        groups.push([ref]);
      } else if (
        !sameClause
        || /(?:和|与|及|、|,|\/|分别)/.test(between)
        || (
          sameClause
          && /[(（]/.test(between)
          && prev.epochMs !== undefined
          && ref.epochMs !== undefined
          && !prev.matchesSampleTime(ref.epochMs)
        )
      ) {
        sawConjunctive = true;
        groups.push([ref]);
      } else {
        prevGroup!.push(ref);
      }
    }
    return { groups, disjunctive: sawDisjunctive && !sawConjunctive };
  };

  interface SeriesMatchOutcome {
    matched: ObservedMetric[];
    witnessedOptionIndices: Set<number>;
  }

  const isProperSubIntervalForSeries = (
    seriesId: string,
    finiteSamples: readonly ObservedMetric[],
    attachedRanges: readonly TimeRangeRef[],
  ): boolean => {
    if (attachedRanges.length === 0) return false;
    const observedTimes = finiteSamples.map(s => s.time).filter((t): t is number => t !== undefined);
    if (observedTimes.length === 0) return false;
    const stats = seriesStats.get(seriesId);
    const minObs = Math.min(...observedTimes);
    const maxObs = Math.max(...observedTimes);
    const spanStart = stats?.windowFrom !== undefined ? Math.min(stats.windowFrom, minObs) : minObs;
    const spanEnd = stats?.latest?.time !== undefined
      ? Math.max(stats.latest.time, maxObs)
      : (stats?.windowTo !== undefined ? Math.min(stats.windowTo, maxObs) : maxObs);
    return attachedRanges.some(range =>
      !range.coversSpan(spanStart, spanEnd)
      || observedTimes.some(t => !range.containsSampleTime(t)),
    );
  };

  const getSeriesPointCountsInRange = (
    seriesId: string,
    seriesSamples: readonly ObservedMetric[],
    attachedRanges: readonly TimeRangeRef[],
  ): ReadonlySet<number> => {
    const finiteSamples = seriesSamples.filter(s => Number.isFinite(s.value));
    if (attachedRanges.length > 0 && isProperSubIntervalForSeries(seriesId, finiteSamples, attachedRanges)) {
      const stats = seriesStats.get(seriesId);
      // On a truncated series, full-window summaries cannot prove exact sub-interval point counts.
      if (stats?.truncated) return new Set<number>();
      const inRange = finiteSamples.filter(s =>
        s.time !== undefined && attachedRanges.every(r => r.containsSampleTime(s.time!)),
      );
      const distinctTimes = new Set(inRange.map(s => s.time!));
      return new Set<number>([distinctTimes.size]);
    }
    return seriesPointCounts.get(seriesId) ?? new Set<number>();
  };

  const filterSeriesCandidates = (
    seriesId: string,
    seriesSamples: readonly ObservedMetric[],
    val: number,
    unit: string,
    statRole: MetricStatRole,
    compareOp: CompareOp,
    attachedTimes: readonly PointTimeRef[],
    attachedRanges: readonly TimeRangeRef[],
  ): SeriesMatchOutcome => {
    const empty: SeriesMatchOutcome = { matched: [], witnessedOptionIndices: new Set() };
    const finiteSamples = seriesSamples.filter(s => Number.isFinite(s.value));
    if (finiteSamples.length === 0) return empty;
    const stats = seriesStats.get(seriesId);
    const observedTimes = finiteSamples.map(s => s.time).filter((t): t is number => t !== undefined);
    const hasObservedTimes = observedTimes.length > 0;

    let isProperSubInterval = false;
    let workingSamples: ObservedMetric[] = finiteSamples;
    if (hasObservedTimes && attachedRanges.length > 0) {
      isProperSubInterval = isProperSubIntervalForSeries(seriesId, finiteSamples, attachedRanges);
      if (isProperSubInterval) {
        workingSamples = finiteSamples.filter(s => s.time !== undefined && attachedRanges.every(r => r.containsSampleTime(s.time!)));
        if (workingSamples.length === 0) return empty;
      }
    }

    // Select candidate samples for the requested statistic role (`peak` / `min` / `latest` / `any`).
    let roleCandidates: ObservedMetric[] = workingSamples;
    if (statRole === 'peak') {
      if (isProperSubInterval && stats?.truncated) {
        // On a truncated series, full-window summary alone cannot establish an arbitrary sub-interval's peak
        // unless the sub-interval contains an observed sample achieving the full-window peak (for eq)
        // or proves a sound inequality bound.
        const subMax = Math.max(...workingSamples.map(s => s.value));
        const fullPeak = stats.peak?.value ?? Math.max(...finiteSamples.map(s => s.value));
        if (compareOp === 'eq') {
          if (!approxEqual(subMax, fullPeak)) return empty;
          roleCandidates = workingSamples.filter(s => approxEqual(s.value, subMax));
        } else if (compareOp === 'gt' || compareOp === 'gte') {
          roleCandidates = workingSamples.filter(s => approxEqual(s.value, subMax));
        } else {
          // lt / lte on a truncated sub-interval is only sound if the full-window peak already satisfies it.
          const peakSample = workingSamples.find(s => approxEqual(s.value, fullPeak))
            ?? { ...workingSamples[0], value: fullPeak };
          if (!compareMetricValue(peakSample, val, unit, compareOp)) return empty;
          roleCandidates = [peakSample];
        }
      } else if (!isProperSubInterval && stats?.peak) {
        roleCandidates = workingSamples.filter(s => approxEqual(s.value, stats.peak!.value));
      } else {
        const maxVal = Math.max(...workingSamples.map(s => s.value));
        roleCandidates = workingSamples.filter(s => approxEqual(s.value, maxVal));
      }
    } else if (statRole === 'min') {
      if (isProperSubInterval && stats?.truncated) {
        const subMin = Math.min(...workingSamples.map(s => s.value));
        const fullMin = stats.trough?.value ?? Math.min(...finiteSamples.map(s => s.value));
        if (compareOp === 'eq') {
          if (!approxEqual(subMin, fullMin)) return empty;
          roleCandidates = workingSamples.filter(s => approxEqual(s.value, subMin));
        } else if (compareOp === 'lt' || compareOp === 'lte') {
          roleCandidates = workingSamples.filter(s => approxEqual(s.value, subMin));
        } else {
          const minSample = workingSamples.find(s => approxEqual(s.value, fullMin))
            ?? { ...workingSamples[0], value: fullMin };
          if (!compareMetricValue(minSample, val, unit, compareOp)) return empty;
          roleCandidates = [minSample];
        }
      } else if (!isProperSubInterval && stats?.trough) {
        roleCandidates = workingSamples.filter(s => approxEqual(s.value, stats.trough!.value));
      } else {
        const minVal = Math.min(...workingSamples.map(s => s.value));
        roleCandidates = workingSamples.filter(s => approxEqual(s.value, minVal));
      }
    } else if (statRole === 'latest') {
      if (isProperSubInterval && stats?.truncated) {
        if (!stats.latest || stats.latest.time === undefined || !attachedRanges.every(r => r.containsSampleTime(stats.latest!.time!))) {
          return empty;
        }
        roleCandidates = workingSamples.filter(s =>
          approxEqual(s.value, stats.latest!.value) && s.time === stats.latest!.time,
        );
      } else if (!isProperSubInterval && stats?.latest) {
        roleCandidates = workingSamples.filter(s =>
          approxEqual(s.value, stats.latest!.value)
          && (stats.latest!.time === undefined || s.time === undefined || s.time === stats.latest!.time),
        );
      } else {
        const timed = workingSamples.filter(s => s.time !== undefined);
        if (timed.length > 0) {
          const maxTime = Math.max(...timed.map(s => s.time!));
          roleCandidates = timed.filter(s => s.time === maxTime);
        } else {
          roleCandidates = [workingSamples.at(-1)!];
        }
      }
    }

    const valueMatches = roleCandidates.filter(s => compareMetricValue(s, val, unit, compareOp));
    if (valueMatches.length === 0) return empty;
    if (!hasObservedTimes || attachedTimes.length === 0) {
      return { matched: valueMatches, witnessedOptionIndices: new Set() };
    }

    const { groups, disjunctive } = partitionTimeRefGroups(attachedTimes);
    const matched = new Set<ObservedMetric>();
    const witnessedOptionIndices = new Set<number>();

    if (disjunctive) {
      for (let gIdx = 0; gIdx < groups.length; gIdx++) {
        const group = groups[gIdx];
        const groupHits = valueMatches.filter(s =>
          s.time !== undefined && group.every(ref => ref.matchesSampleTime(s.time!)),
        );
        if (groupHits.length > 0) {
          witnessedOptionIndices.add(gIdx);
          for (const hit of groupHits) matched.add(hit);
        }
      }
      return { matched: [...matched], witnessedOptionIndices };
    }

    for (let gIdx = 0; gIdx < groups.length; gIdx++) {
      const group = groups[gIdx];
      const groupHits = valueMatches.filter(s =>
        s.time !== undefined && group.every(ref => ref.matchesSampleTime(s.time!)),
      );
      if (groupHits.length === 0) return empty;
      witnessedOptionIndices.add(gIdx);
      for (const hit of groupHits) matched.add(hit);
    }
    return { matched: [...matched], witnessedOptionIndices };
  };

  const matchingSeriesForValue = (
    candidates: readonly ObservedMetric[],
    val: number,
    unit: string,
    statRole: MetricStatRole,
    compareOp: CompareOp,
    attachedTimes: readonly PointTimeRef[],
    attachedRanges: readonly TimeRangeRef[],
  ): Set<string> => {
    const bySeries = new Map<string, ObservedMetric[]>();
    for (const s of candidates) {
      const list = bySeries.get(s.series) ?? [];
      list.push(s);
      bySeries.set(s.series, list);
    }
    const { groups, disjunctive } = partitionTimeRefGroups(attachedTimes);
    const matched = new Set<string>();
    const allWitnessed = new Set<number>();
    for (const [seriesId, list] of bySeries) {
      const outcome = filterSeriesCandidates(seriesId, list, val, unit, statRole, compareOp, attachedTimes, attachedRanges);
      if (outcome.matched.length > 0) {
        matched.add(seriesId);
        for (const idx of outcome.witnessedOptionIndices) allWitnessed.add(idx);
      }
    }
    // For disjunctive timestamp lists (e.g. "04:20:00Z 或 04:38:40Z"), every listed option
    // must be witnessed by at least one matched series so fabricated timestamps cannot sneak in.
    if (disjunctive && groups.length > 1 && allWitnessed.size < groups.length) {
      return new Set();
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
  let clauseActiveRange: TimeRangeRef | undefined = inherited?.activeRange;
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
    const excludedScopeChecks: Array<{ key: string; label: string }> = [];
    for (const hit of excludedScopeHits) {
      for (const key of hit.info.keys) {
        excludedScopeChecks.push({ key, label: hit.info.name });
      }
    }
    const matchesScopeLabel = (sample: ObservedMetric, key: string, label: string) => {
      const actual = sample.scopes.get(key);
      return actual !== undefined && (label === actual || label === `${key.slice('dimension:'.length)}=${actual}`
        || key === 'dimension:cpu' && label.toLowerCase() === `core${actual}`);
    };
    const candidates = samples.filter(sample =>
      anchor.matches(sample.id)
      && [...selectedScopes].every(([key, label]) => matchesScopeLabel(sample, key, label))
      && (selectedScopes.size > 0 || !excludedScopeChecks.some(({ key, label }) => matchesScopeLabel(sample, key, label))),
    );
    const distinctSeries = new Set(candidates.map(s => s.series));
    const parsedNum = parseNumericToken(m[1]);
    const tokenEnd = m.index + m[0].length;
    const prevValEnd = ordinal > 0 ? values[ordinal - 1].index + values[ordinal - 1][0].length : 0;
    const nextValStart = ordinal + 1 < values.length ? values[ordinal + 1].index : clause.length;
    const localPrefix = clause.slice(prevValEnd, m.index);
    const localSuffix = clause.slice(tokenEnd, Math.min(nextValStart, tokenEnd + 12));

    // Resolve point-in-time references and active interval scope BEFORE point-count and stat checks,
    // so both sibling stats (e.g. "在 04:22–04:24Z 峰值为 16、最新值为 16") and sub-interval counts
    // ("在 04:26–04:28Z 返回 2 个时间点") share the exact same bound time interval.
    const clauseAttachedTimes: PointTimeRef[] = [];
    for (const ref of pointTimeRefs) {
      if (ref.index >= prevValEnd && ref.end <= m.index) {
        clauseAttachedTimes.push(ref);
      } else if (ref.index >= tokenEnd && ref.end <= nextValStart) {
        const afterRef = clause.slice(ref.end, nextValStart);
        // A timestamp immediately introducing the next value (e.g. "04:20Z=4、04:22Z=16" or "04:28 的 6 和 04:30 的 3")
        // belongs to `nextVal`, never as a trailing timestamp on the current value.
        if (ordinal + 1 < values.length && /^\s*(?:=|:|：|为|是|的)\s*$/.test(afterRef)) {
          continue;
        }
        const hasTrailingAnchor = clauseAttachedTimes.length > 0 && clauseAttachedTimes.at(-1)!.index >= tokenEnd;
        const anchorPos = hasTrailingAnchor ? clauseAttachedTimes.at(-1)!.end : tokenEnd;
        const between = clause.slice(anchorPos, ref.index);
        if (hasTrailingAnchor) {
          if (!/[，；;]/.test(between) && between.length <= 24) {
            clauseAttachedTimes.push(ref);
          }
        } else if (
          !/[，；;、]/.test(between)
          && between.length <= 24
          && (
            /^(?:\s*[(（\[]\s*(?:count|%|ms|s|次)\s*[)）\]])?\s*(?:@|(?:发生|出现|观测|采样|记录|位于)?(?:于|在)|(?:time|observedAt|ts|epoch)\s*[:=]?|\/)?\s*$/i.test(between)
            || /^(?:\s*[(（\[]\s*(?:count|%|ms|s|次)\s*[)）\]])?\s*[(（\[][^()（）\[\]]*$/i.test(between)
          )
        ) {
          clauseAttachedTimes.push(ref);
        }
      }
    }
    const attachedTimes = clauseAttachedTimes.length > 0
      ? clauseAttachedTimes
      : (ordinal === 0 && inherited?.pendingTimeRefs?.length ? inherited.pendingTimeRefs : []);

    if (FULL_WINDOW_CUE.test(localPrefix)) {
      clauseActiveRange = undefined;
    }
    const precedingRanges = timeRangeRefs.filter(range => range.index >= prevValEnd && range.end <= m.index);
    if (precedingRanges.length > 0) {
      clauseActiveRange = precedingRanges.at(-1)!;
    }
    let tokenTrailingRange: TimeRangeRef | undefined;
    if (precedingRanges.length === 0 && attachedTimes.length === 0) {
      for (const range of timeRangeRefs) {
        if (range.index >= tokenEnd && range.end <= nextValStart) {
          const between = clause.slice(tokenEnd, range.index);
          const afterRangeToNext = ordinal + 1 < values.length ? clause.slice(range.end, nextValStart) : '';
          const introducesNextVal = ordinal + 1 < values.length
            && /^\s*(?:的)?(?:峰值|最高|最大|最低|最小|最新|末值|值|返回|共有?|为|是|=|:|：)/.test(afterRangeToNext);
          if (
            !introducesNextVal
            && !/[，；;、]/.test(between)
            && !FAULT_CONJUNCT_SPLIT.test(between)
            && between.length <= 16
            && /(?:[(（]|于|在)/.test(between)
          ) {
            tokenTrailingRange = range;
            break;
          }
        }
      }
    }
    const attachedRanges: TimeRangeRef[] = tokenTrailingRange
      ? [tokenTrailingRange]
      : precedingRanges.length > 0
        ? [clauseActiveRange!]
        : attachedTimes.length > 0
          ? []
          : clauseActiveRange
            ? [clauseActiveRange]
            : [];

    // 0. Metric catalog cardinality (e.g. "监控目录（discover）仅暴露 1 个指标：mysql.threads.connected").
    if (!m[2] && Number.isInteger(parsedNum) && parsedNum > 0 && METRIC_CATALOG_COUNT_AFTER.test(clause.slice(tokenEnd))) {
      if (parsedNum === distinctAllMetricIds.size) {
        accepted.add(m.index);
        continue;
      }
      return null;
    }

    // 1. Series-scoped & interval-scoped sample-point counts (never borrow counts across dimensions or full window).
    if (!m[2] && Number.isInteger(parsedNum) && parsedNum > 0 && POINT_COUNT_AFTER.test(clause.slice(tokenEnd))) {
      const hasDimensionScope = [...selectedScopes.keys()].some(k => k.startsWith('dimension:'));
      const prefixBeforeCount = clause.slice(Math.max(0, m.index - 12), m.index);
      const isExplicitAggregate = !hasDimensionScope && !isUniversalPointCount
        && AGGREGATE_POINT_COUNT_BEFORE.test(prefixBeforeCount);
      const candidatesBySeries = new Map<string, ObservedMetric[]>();
      for (const s of candidates) {
        const list = candidatesBySeries.get(s.series) ?? [];
        list.push(s);
        candidatesBySeries.set(s.series, list);
      }
      if (distinctSeries.size === 1) {
        const seriesId = [...distinctSeries][0];
        const allowedCounts = getSeriesPointCountsInRange(seriesId, candidatesBySeries.get(seriesId) ?? [], attachedRanges);
        if (!allowedCounts.has(parsedNum)) return null;
        accepted.add(m.index);
        continue;
      }
      if (distinctSeries.size > 1) {
        if (statedRemainderCount !== null) {
          let matchingCount = 0;
          for (const seriesId of distinctSeries) {
            const allowedCounts = getSeriesPointCountsInRange(seriesId, candidatesBySeries.get(seriesId) ?? [], attachedRanges);
            if (allowedCounts.has(parsedNum)) matchingCount += 1;
          }
          if (matchingCount === statedRemainderCount) {
            accepted.add(m.index);
            continue;
          }
          return null;
        }
        if (isUniversalPointCount) {
          const allMatch = [...distinctSeries].every(seriesId =>
            getSeriesPointCountsInRange(seriesId, candidatesBySeries.get(seriesId) ?? [], attachedRanges).has(parsedNum),
          );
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
            if (attachedRanges.length > 0 && [...distinctSeries].some(sid =>
              isProperSubIntervalForSeries(sid, (candidatesBySeries.get(sid) ?? []).filter(s => Number.isFinite(s.value)), attachedRanges),
            )) {
              let subTotal = 0;
              let sound = true;
              for (const seriesId of distinctSeries) {
                const counts = getSeriesPointCountsInRange(seriesId, candidatesBySeries.get(seriesId) ?? [], attachedRanges);
                if (counts.size !== 1) { sound = false; break; }
                subTotal += [...counts][0];
              }
              if (sound && subTotal === parsedNum) {
                accepted.add(m.index);
                continue;
              }
              return null;
            }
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
      // Series/dimension cardinality counts the total series of the metric (optionally scoped by resource),
      // never narrowed to a single dimension value mentioned as the subject (e.g. "db_orders_17 是 50 个库中...").
      const selectedResource = selectedScopes.get('resource');
      const countCandidates = samples.filter(sample =>
        anchor.matches(sample.id)
        && (!selectedResource || matchesScopeLabel(sample, 'resource', selectedResource)),
      );
      const countSeries = new Set(countCandidates.map(s => s.series));
      const isRemainder = REMAINDER_BEFORE.test(clause.slice(Math.max(0, m.index - 48), m.index));
      if (!isRemainder && parsedNum === countSeries.size) {
        accepted.add(m.index);
        continue;
      }
      if (isRemainder && parsedNum < countSeries.size) {
        const laterValueMatches = values.slice(ordinal + 1).some(next => {
          const nv = parseNumericToken(next[1]);
          const nextEnd = next.index + next[0].length;
          const nextPrefix = clause.slice(tokenEnd, next.index);
          const nextRole = detectMetricStatRole(nextPrefix, clause.slice(nextEnd, nextEnd + 12));
          const effectiveRole = nextRole !== 'any' ? nextRole : clauseStatRole;
          const nextOp = detectCompareOp(nextPrefix);
          if (!next[2] && Number.isInteger(nv) && nv > 0 && POINT_COUNT_AFTER.test(clause.slice(nextEnd))) {
            let matchingCount = 0;
            for (const seriesId of countSeries) {
              const sList = countCandidates.filter(s => s.series === seriesId);
              if (getSeriesPointCountsInRange(seriesId, sList, attachedRanges).has(nv)) matchingCount += 1;
            }
            return matchingCount === parsedNum;
          }
          const matchedSeries = matchingSeriesForValue(countCandidates, nv, next[2] ?? '', effectiveRole, nextOp, [], attachedRanges);
          return matchedSeries.size === parsedNum || (effectiveRole === 'any' && matchedSeries.size >= parsedNum)
            || (excludedScopeChecks.length > 0 && candidates.length > 0 && new Set(candidates.map(s => s.series)).size === parsedNum);
        });
        if (laterValueMatches) {
          statedRemainderCount = parsedNum;
          accepted.add(m.index);
          continue;
        }
      }
    }

    if (new Set(candidates.flatMap(s => s.version ? [s.version] : [])).size > 1) return null;

    const statRole = detectMetricStatRole(localPrefix, localSuffix);
    const compareOp = detectCompareOp(localPrefix);
    const isUniquenessAssertion = /(?:唯一|仅有|仅此|\bonly\b)/i.test(localPrefix);

    if (distinctSeries.size === 1) {
      const seriesId = [...distinctSeries][0];
      const outcome = filterSeriesCandidates(seriesId, candidates, parsedNum, m[2] ?? '', statRole, compareOp, attachedTimes, attachedRanges);
      if (outcome.matched.length === 0) return null;
      const { groups, disjunctive } = partitionTimeRefGroups(attachedTimes);
      if (disjunctive && groups.length > 1 && outcome.witnessedOptionIndices.size < groups.length) return null;
      if (isUniquenessAssertion) {
        const allAnchorCandidates = samples.filter(s => anchor.matches(s.id));
        if (new Set(allAnchorCandidates.map(s => s.series)).size > 1) {
          const allMatching = matchingSeriesForValue(allAnchorCandidates, parsedNum, m[2] ?? '', statRole, compareOp, attachedTimes, attachedRanges);
          if (allMatching.size !== 1 || !allMatching.has(seriesId)) return null;
        }
      }
      accepted.add(m.index);
      for (const ref of attachedTimes) {
        if (ref.kind === 'epoch_ms') accepted.add(ref.index);
      }
      continue;
    }
    if (distinctSeries.size > 1 && (isUniversalSeries || statedRemainderCount !== null)) {
      const effectiveRole = statRole !== 'any' ? statRole : clauseStatRole;
      const matchedSeries = matchingSeriesForValue(candidates, parsedNum, m[2] ?? '', effectiveRole, compareOp, attachedTimes, attachedRanges);
      if (matchedSeries.size === distinctSeries.size
        || (statedRemainderCount !== null && (matchedSeries.size === statedRemainderCount || (effectiveRole === 'any' && matchedSeries.size >= statedRemainderCount)))) {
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

export function violatesEvidenceGrounding(statement: string, entries: readonly EvidenceProfile[]): boolean {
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
  // Precompute exact positive timestamp deltas from cited receipts (e.g. 04:22 - 04:20 = 2m, 04:30 - 04:28 = 2m)
  const observedTimestampDeltasMs: number[] = [];
  if (merged.observedTimestampsMs.size >= 2) {
    const sortedTs = [...merged.observedTimestampsMs].sort((a, b) => a - b).slice(0, 32);
    for (let i = 0; i < sortedTs.length; i++) {
      for (let j = i + 1; j < sortedTs.length; j++) {
        const diff = sortedTs[j] - sortedTs[i];
        if (diff > 0 && diff <= 86_400_000) observedTimestampDeltasMs.push(diff);
      }
    }
  }

  for (const sentence of sentences) {
    let inheritedContext: InheritedMetricContext | undefined;
    let sentenceActiveRange: TimeRangeRef | undefined;
    const sentenceHasCatalogContext = /(?:监控目录|指标目录|可观测指标|discover)/i.test(sentence);
    const sentenceHasAlertContext = /(?:告警|alert)/i.test(sentence);
    const sentenceResources = extractResourceMentions(sentence);
    const clauses = sentence
      .split(/[，；;]+/)
      .flatMap(part => part.split(FAULT_CONJUNCT_SPLIT))
      .map(c => c.trim())
      .filter(Boolean);
    const hasObservedSessionCounts = merged.sessionsCounts.size > 0 || merged.hasCommandSessionBreakdown;
    const hasAlertEvidence = merged.hasAlertEvidence || merged.alertIds.size > 0;
    let sentenceSearchOffset = 0;
    for (const clause of clauses) {
      const foundOffset = sentence.indexOf(clause, sentenceSearchOffset);
      const clauseOffsetInSentence = foundOffset >= 0 ? foundOffset : sentenceSearchOffset;
      sentenceSearchOffset = clauseOffsetInSentence + clause.length;
      const ownAnchors = extractMetricAnchors(clause, merged.observations);
      const clauseTimeRefs = extractPointTimeRefs(clause);
      const clauseUsableRanges = extractTimeRanges(clause).filter(r => !r.isRequestedWindow);
      // Preserve incoming `sentenceActiveRange` when entering the clause; `matchMetricAssertions()`
      // switches or resets the active range strictly at the token position where a new range,
      // point-in-time ref, or full-window cue appears (Round-16 P1-2).
      const incomingRange = sentenceActiveRange;
      if (ownAnchors.length > 0) {
        inheritedContext = {
          anchors: ownAnchors.map(a => ({ ...a, index: 0 })),
          ...(incomingRange ? { activeRange: incomingRange } : {}),
        };
      } else if (inheritedContext) {
        inheritedContext = {
          ...inheritedContext,
          activeRange: incomingRange,
        };
      }
      const updateEndOfClauseRange = () => {
        let lastResetPos = -1;
        for (const m of clause.matchAll(new RegExp(FULL_WINDOW_CUE.source, 'g'))) {
          lastResetPos = (m.index ?? 0) + m[0].length;
        }
        const lastPointPos = clauseTimeRefs.at(-1)?.end ?? -1;
        const allowRangePropagation = clauseUsableRanges.length > 0
          && !(clauseTimeRefs.length > 0 && clauseUsableRanges.every(r => r.isOutsideQualifier));
        const lastRange = allowRangePropagation ? clauseUsableRanges.at(-1) : undefined;
        const lastRangePos = lastRange?.end ?? -1;
        if (lastResetPos > lastRangePos && lastResetPos > lastPointPos) {
          sentenceActiveRange = undefined;
        } else if (lastRangePos > lastPointPos && lastRangePos >= 0) {
          sentenceActiveRange = lastRange;
        } else if (lastPointPos >= 0) {
          sentenceActiveRange = undefined;
        }
      };
      if (UNCERTAINTY_MARKER.test(clause)) {
        updateEndOfClauseRange();
        continue;
      }
      const clauseScopes = new Map<string, string>();
      const ownCallInherited = incomingRange
        ? { anchors: [], activeRange: incomingRange }
        : undefined;
      let scopedNumbers = matchMetricAssertions(
        clause,
        merged.observations,
        merged.seriesPointCounts,
        merged.metricTotalPointCounts,
        merged.seriesStats,
        ownCallInherited,
        clauseScopes,
        hasObservedSessionCounts,
        hasAlertEvidence,
      );
      if (!scopedNumbers) return true;
      if (ownAnchors.length === 0) {
        const baseFallback = inheritedContext ?? uniqueMetricContext;
        const fallbackCtx = baseFallback
          ? {
            ...baseFallback,
            activeRange: incomingRange,
          }
          : undefined;
        if (fallbackCtx) {
          const inheritedMatch = matchMetricAssertions(
            clause,
            merged.observations,
            merged.seriesPointCounts,
            merged.metricTotalPointCounts,
            merged.seriesStats,
            fallbackCtx,
            clauseScopes,
            hasObservedSessionCounts,
            hasAlertEvidence,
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
            && (inheritedContext || (uniqueMetricContext && (clauseUsableRanges.length > 0 || sentenceActiveRange !== undefined)))
            && /(?:count|%|\/s|峰值|最高|最大|最低|最小|最新|latest|trough|peak|max|min|采样点|观测点|样本点|数据点|时间点|观测值)/i.test(clause)
            && !/(?:等待事务|等待边|会话|活跃告警|max_duration_seconds|复测)/i.test(clause)
          ) {
            return true;
          }
        }
      }
      updateEndOfClauseRange();
      if (inheritedContext && clauseScopes.size > 0) {
        inheritedContext = {
          ...inheritedContext,
          scopes: new Map(clauseScopes),
          activeRange: sentenceActiveRange,
          pendingTimeRefs: scopedNumbers.size === 0 && clauseTimeRefs.length > 0 ? clauseTimeRefs : undefined,
        };
      } else if (inheritedContext) {
        inheritedContext = {
          ...inheritedContext,
          activeRange: sentenceActiveRange,
          ...(scopedNumbers.size > 0 && inheritedContext.pendingTimeRefs ? { pendingTimeRefs: undefined } : {}),
        };
      }
      const mentionedTargets = findMentionedTargets(clause, merged.targets);
    const clauseResources = extractResourceMentions(clause);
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
    const resolveResourceOwner = (index: number): ResourceScopeInfo | null => {
      const clauseKnown = clauseResources.filter(r => merged.resourceTargets.has(r.ref));
      if (clauseKnown.length > 0) {
        const preceding = clauseKnown.filter(r => r.index <= index);
        const picked = preceding.length > 0 ? preceding.at(-1)! : (clauseKnown.length === 1 ? clauseKnown[0] : null);
        if (picked) return merged.resourceTargets.get(picked.ref) ?? null;
      }
      if (clauseResources.length === 0) {
        const sentKnown = sentenceResources.filter(r => merged.resourceTargets.has(r.ref));
        if (sentKnown.length > 0) {
          const preceding = sentKnown.filter(r => r.index < clauseOffsetInSentence);
          const distinctRefs = new Set(sentKnown.map(r => r.ref));
          const picked = preceding.length > 0 ? preceding.at(-1)! : (distinctRefs.size === 1 ? sentKnown[0] : null);
          if (picked) return merged.resourceTargets.get(picked.ref) ?? null;
        }
      }
      return null;
    };

    const resolveResourceRef = (index: number): string | null => {
      if (clauseResources.length > 0) {
        const preceding = clauseResources.filter(r => r.index <= index);
        const picked = preceding.length > 0 ? preceding.at(-1)! : (clauseResources.length === 1 ? clauseResources[0] : null);
        if (picked) return picked.ref;
      }
      if (clauseResources.length === 0 && sentenceResources.length > 0) {
        const preceding = sentenceResources.filter(r => r.index < clauseOffsetInSentence);
        const distinctRefs = new Set(sentenceResources.map(r => r.ref));
        const picked = preceding.length > 0 ? preceding.at(-1)! : (distinctRefs.size === 1 ? sentenceResources[0] : null);
        if (picked) return picked.ref;
      }
      return null;
    };
    const selectActivitySnapshots = (index: number): MysqlActivityReceiptSnapshot[] => {
      const all = merged.snapshots.map(s => s.mysqlActivity).filter((a): a is MysqlActivityReceiptSnapshot => a !== null);
      if (all.length === 0) return [];
      const collective = /(?:两台|多台|全部|所有|各(?:台)?)\s*(?:实例|节点|库)/.test(clause);
      let scoped = all;
      if (!collective) {
        const ref = resolveResourceRef(index);
        if (ref?.startsWith('instance:')) {
          const byRes = all.filter(a => a.resourceKey === ref);
          if (byRes.length > 0) scoped = byRes;
        }
      }
      if (clauseTimeRefs.length > 0) {
        const byTime = scoped.filter(a => a.observedAtMs !== null && clauseTimeRefs.some(tr => tr.matchesSampleTime(a.observedAtMs!)));
        if (byTime.length > 0) scoped = byTime;
      }
      return scoped;
    };
    const selectAlertSnapshots = (index: number): AlertReceiptSnapshot[] => {
      const all = merged.snapshots.map(s => s.alerts).filter((a): a is AlertReceiptSnapshot => a !== null);
      if (all.length === 0) return [];
      const ref = resolveResourceRef(index);
      if (ref) {
        const exact = all.filter(a => a.resourceScope === ref);
        if (exact.length > 0) return exact;
        const byItem = all.filter(a => a.resourceScope === null && a.itemResourceScopes.has(ref));
        if (byItem.length > 0) return byItem;
        const unscoped = all.filter(a => a.resourceScope === null);
        if (unscoped.length > 0) return unscoped;
      }
      return all;
    };
    const selectRelationsSnapshots = (index: number): RelationsReceiptSnapshot[] => {
      const all = merged.snapshots.map(s => s.relations).filter((r): r is RelationsReceiptSnapshot => r !== null);
      if (all.length === 0) return [];
      const ref = resolveResourceRef(index);
      if (ref) {
        const byRes = all.filter(r => r.resourceKey === ref);
        if (byRes.length > 0) return byRes;
      }
      return all;
    };

    // 1. Fault mechanism polarity + per-target scoping + unknown-target guard.
    // Clauses are already split into atomic conjuncts above so uncertainty or catalog-definition
    // absence in one conjunct can never mask a live fault denial in another.
    for (const rule of FAULT_PATTERNS) {
      const globalFlags = rule.claim.flags.includes('g') ? rule.claim.flags : `${rule.claim.flags}g`;
      const matches = [...clause.matchAll(new RegExp(rule.claim.source, globalFlags))];
      for (const match of matches) {
        const matchIndex = match.index ?? 0;
        // Completeness/truncation metadata on the lock-wait graph (e.g. "锁等待图完整" / "锁等待图未截断")
        // is not an affirmative lock-contention claim; "锁等待图为空" asserts zero wait edges and MUST be verified.
        if (rule.kind === 'lock' && /^锁等待图(?:完整|未截断|已完整)/.test(clause.slice(matchIndex))) {
          continue;
        }
        const localBefore = clause.slice(0, matchIndex);
        const afterFault = clause.slice(matchIndex + match[0].length);
        // Absence of a clearing/recovery record (e.g. "没有...锁等待归零记录") is not negating the fault itself.
        if (/^(?:归零|消除|解除|缓解|恢复|清空)/.test(afterFault)) {
          continue;
        }
        // Exempt ONLY when this specific mention directly modifies a metric/rule/threshold definition
        // noun phrase within a non-runtime catalog context (never when asserting absence on the live scene,
        // and never when a bare fault noun is coordinated directly with a definition noun like "没有锁等待和指标定义").
        const isDirectDefCompound = /^(?:时长|时间|类|相关|监控|统计|计数|数量|次数|会话数)?(?:指标定义|告警阈值定义|阈值定义|规则定义|监控指标|指标\s*ID|告警规则)/i.test(afterFault);
        const isBareCoordIntoDef = /^\s*(?:和|与|及|或|、)\s*(?:对应|相关|相应)?(?:指标定义|告警阈值定义|阈值定义|规则定义|监控指标|指标\s*ID|告警规则|指标|定义|规则|阈值|配置|字段)/i.test(afterFault);
        const isLocalDefinitionNoun = !isBareCoordIntoDef && /^(?:(?:时长|时间|类|相关|监控|统计|计数|数量|次数|会话数|事务持续时间|阻塞会话数|事务时长|事务|慢查询|延迟|或其|或|、|和|与|及|\/|\s|[a-z0-9_.-]){0,40}(?:指标定义|告警阈值定义|阈值定义|规则定义|监控指标|指标\s*ID|告警规则|指标|定义|规则|阈值|配置|字段))/i.test(afterFault);
        const hasCatalogContext = sentenceHasCatalogContext
          || /(?:监控目录|指标目录|指标定义|指标\s*ID|告警规则|阈值定义|规则配置|可观测指标|discover)/i.test(localBefore);
        const isCatalogListWithMissing = /缺少\s*$/.test(localBefore) && !/现场|实例|会话|事务状态/.test(localBefore);
        if (!/现场/.test(localBefore) && (isDirectDefCompound || (isLocalDefinitionNoun && (hasCatalogContext || isCatalogListWithMissing)))) {
          continue;
        }
        const negated = isNegatedBefore(clause, matchIndex)
          || POST_EMPTY_MARKER.test(afterFault);
        const resOwner = resolveResourceOwner(matchIndex);
        const resOwnsFault = Boolean(
          resOwner && (
            resOwner.positiveFaults.has(rule.kind)
            || resOwner.negatedFaults.has(rule.kind)
            || (rule.kind === 'lock' && resOwner.hasTruncatedLockGraph)
          ),
        );
        if (negated) {
          if (rule.kind === 'lock') {
            const actSnaps = selectActivitySnapshots(matchIndex);
            if (actSnaps.length > 0 && actSnaps.some(s => s.lockGraphDegraded || s.hasActiveLockWait)) {
              return true;
            }
          }
          if (resOwnsFault && resOwner) {
            if (resOwner.positiveFaults.has(rule.kind) && !resOwner.negatedFaults.has(rule.kind)) return true;
            if (rule.kind === 'lock' && resOwner.hasTruncatedLockGraph && !resOwner.negatedFaults.has('lock')) return true;
          } else if (mentionedTargets.length > 0) {
            if (mentionedTargets.some(t => t.info.positiveFaults.has(rule.kind))) return true;
          } else if (merged.positiveFaults.has(rule.kind) && !merged.negatedFaults.has(rule.kind)) {
            return true;
          } else if (rule.kind === 'lock' && merged.hasTruncatedLockGraph && !merged.negatedFaults.has('lock')) {
            return true;
          }
        } else {
          if (resOwnsFault && resOwner) {
            if (!resOwner.positiveFaults.has(rule.kind)) return true;
          } else {
            if (!merged.positiveFaults.has(rule.kind)) return true;
            if (mentionedTargets.length > 0) {
              if (!mentionedTargets.some(t => t.info.positiveFaults.has(rule.kind))) return true;
            } else if (targetsWithFaults.length > 0 && hasUnrecognizedTargetSubject(clause, matchIndex)) {
              return true;
            }
          }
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

    // 2b. Dedicated Stage-1 projectionSummary metadata grounding (Round-18 P1-4).
    const verifiedProjectionMetaSpans: Array<{ start: number; end: number }> = [];
    for (const m of clause.matchAll(new RegExp(PROJECTION_META_KV_PATTERN.source, 'gi'))) {
      const key = m[1].toLowerCase();
      const val = Number(m[2]);
      if (!Number.isFinite(val)) return true;
      let scopedAllowed: Set<number> | undefined;
      if (clauseScopes.size > 0 && merged.seriesProjectionMeta.size > 0) {
        const matchedSeries = new Set<string>();
        for (const obs of merged.observations) {
          if ([...clauseScopes].every(([sk, sl]) => {
            const actual = obs.scopes.get(sk);
            return actual !== undefined && (sl === actual || sl === `${sk.slice('dimension:'.length)}=${actual}`);
          })) {
            matchedSeries.add(obs.series);
          }
        }
        if (matchedSeries.size > 0) {
          scopedAllowed = new Set<number>();
          for (const sid of matchedSeries) {
            const mSet = merged.seriesProjectionMeta.get(sid)?.get(key);
            if (mSet) for (const v of mSet) scopedAllowed.add(v);
          }
        }
      }
      const pool = scopedAllowed && scopedAllowed.size > 0 ? scopedAllowed : merged.projectionMetaByKey.get(key);
      if (!pool || ![...pool].some(obs => approxEqual(val, obs))) return true;
      verifiedProjectionMetaSpans.push({ start: m.index ?? 0, end: (m.index ?? 0) + m[0].length });
    }

    // 3. Duration unit normalization, target-duration binding, respectively pairing, and unknown-target guard.
    const durations = extractDurationsFromText(clause);
    if (durations.length > 0 && merged.durationsMs.length > 0) {
      for (let i = 0; i < durations.length; i++) {
        const d = durations[i];
        if (scopedNumbers.has(d.index)) continue;
        if (verifiedProjectionMetaSpans.some(span => d.index >= span.start && d.index < span.end)) continue;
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

    // 5. Dedicated alert-ID, alert-count/completeness, threshold, and relations grounding (Round-17/18).
    const alertIdHits = new Map<number, { id: number; end: number }>();
    const addAlertIdHit = (idx: number, end: number, id: number) => {
      if (!Number.isSafeInteger(id) || alertIdHits.has(idx)) return;
      alertIdHits.set(idx, { id, end });
      // Also capture comma/enumeration-listed sibling IDs (e.g. "活跃告警 9001、101").
      let cursor = end;
      while (cursor < clause.length) {
        const tail = clause.slice(cursor);
        const listM = /^\s*(?:、|,|和|与|及)\s*(?:#|(?:id|ID)\s*[:=：]?\s*)?(\d+)(?!\d|\s*(?:条|个|次|%|[-/:]|count\b|ms\b|s\b|秒|分钟|小时|天))/.exec(tail);
        if (!listM) break;
        const nextId = Number(listM[1]);
        const nextIdx = cursor + listM[0].lastIndexOf(listM[1]);
        const nextEnd = cursor + listM[0].length;
        if (Number.isSafeInteger(nextId) && !alertIdHits.has(nextIdx)) {
          alertIdHits.set(nextIdx, { id: nextId, end: nextEnd });
        }
        cursor = nextEnd;
      }
    };
    for (const m of clause.matchAll(new RegExp(ALERT_ID_CLAIM_PATTERN.source, 'gi'))) {
      const id = Number(m[1]);
      if (!Number.isSafeInteger(id)) continue;
      // Bare "活跃告警0" / "告警 0" without an explicit ID marker (# / id / 编号 / 号) states a zero alert count.
      if (id === 0 && !/(?:#|\bid\b|编号|号)/i.test(m[0])) continue;
      const idx = m.index ?? 0;
      addAlertIdHit(idx, idx + m[0].length, id);
    }
    for (const m of clause.matchAll(new RegExp(ALERT_ID_PREFIX_PATTERN.source, 'gi'))) {
      const id = Number(m[1]);
      const idx = m.index ?? 0;
      addAlertIdHit(idx, idx + m[0].length, id);
    }
    for (const m of clause.matchAll(new RegExp(ALERT_ID_KEY_PATTERN.source, 'gi'))) {
      const id = Number(m[1]);
      const idx = m.index ?? 0;
      addAlertIdHit(idx, idx + m[0].length, id);
    }
    if (sentenceHasAlertContext) {
      const nonAlertIdPrefix = /(?:instance|实例|server|服务器|network_device|网络设备|monitor|监控|resource|资源|session|会话|trx|事务|metric|指标|rule|规则|source|来源|group|分组|job|run|tool|request|evidence|series|dimension|维度|account|user|用户|role|角色|policy|策略|approval|审批|operation|操作)(?:\s*[.:=：,，]\s*|\s+)?$/i;
      for (const m of clause.matchAll(/(?<![A-Za-z0-9_])(?:id|ID|编号)\s*(?:[:=：]|为|是|\s)\s*(\d+)(?!\d)/g)) {
        const idx = m.index ?? 0;
        const id = Number(m[1]);
        if (!Number.isSafeInteger(id) || alertIdHits.has(idx)) continue;
        if ([...alertIdHits.entries()].some(([k, v]) => v.id === id && Math.abs(idx - k) <= 16)) continue;
        const sentIdx = clauseOffsetInSentence + idx;
        const before = sentence.slice(Math.max(0, sentIdx - 32), sentIdx);
        if (nonAlertIdPrefix.test(before)) continue;
        addAlertIdHit(idx, idx + m[0].length, id);
      }
    }
    if (alertIdHits.size > 0) {
      const sortedAlertHits = [...alertIdHits.entries()].sort((a, b) => a[0] - b[0]);
      // Track resource mentions claimed inside an earlier alert's trailing parenthetical "(实例 102)"
      // so they do not bleed as the preceding resource of the next alert in the same clause.
      const consumedTrailingResources = new Set<number>();
      for (const [hitIdx, { id: alertId, end: hitEnd }] of sortedAlertHits) {
        if (!merged.hasAlertEvidence && merged.alertIds.size === 0) return true;
        if (!merged.alertIds.has(alertId)) return true;
        const boundResources = merged.alertResourcesById.get(alertId);
        if (boundResources && boundResources.size > 0) {
          let candidateRef: string | undefined;
          const afterHit = clause.slice(hitEnd);
          const parenM = /^\s*[(（]([^()（）]{1,48})[)）]/.exec(afterHit);
          if (parenM) {
            const pStart = hitEnd + parenM.index;
            const pEnd = pStart + parenM[0].length;
            const inParen = clauseResources.filter(r => r.index >= pStart && r.end <= pEnd);
            if (inParen.length > 0) {
              candidateRef = inParen[0].ref;
              for (const r of inParen) consumedTrailingResources.add(r.index);
            }
          }
          if (!candidateRef && clauseResources.length > 0) {
            const preceding = clauseResources
              .filter(r => r.index < hitIdx && !consumedTrailingResources.has(r.index))
              .sort((a, b) => b.index - a.index);
            candidateRef = preceding[0]?.ref ?? (clauseResources.length === 1 && !consumedTrailingResources.has(clauseResources[0].index) ? clauseResources[0].ref : undefined);
          }
          if (!candidateRef && clauseResources.length === 0 && sentenceResources.length > 0) {
            const precedingSent = sentenceResources
              .filter(r => r.index < clauseOffsetInSentence)
              .sort((a, b) => b.index - a.index);
            const distinctSent = new Set(sentenceResources.map(r => r.ref));
            candidateRef = precedingSent[0]?.ref ?? (distinctSent.size === 1 ? sentenceResources[0].ref : undefined);
          }
          if (candidateRef && !boundResources.has(candidateRef)) return true;
        }
      }
    }
    for (const m of clause.matchAll(new RegExp(THRESHOLD_TEXT_PATTERN.source, 'gi'))) {
      const tv = Number(m[1]);
      if (!Number.isFinite(tv)) continue;
      if (![...merged.alertThresholds].some(obs => approxEqual(tv, obs))) return true;
    }

    // 5a. Dedicated alert count & completeness grounding (Round-18 P1-1, per-resource Round-19 P1-3).
    if (merged.hasAlertEvidence) {
      const verifyAlertTotal = (val: number, idx: number): boolean => {
        const snaps = selectAlertSnapshots(idx);
        if (snaps.length > 0) {
          if (snaps.some(s => s.partial || s.truncated || s.exactTotal === null)) return false;
          return snaps.some(s => s.exactTotal === val);
        }
        if (merged.alertExactTotals.size > 0) return merged.alertExactTotals.has(val);
        if (merged.hasIncompleteAlertScope) return false;
        return merged.alertReturnedCounts.has(val);
      };
      const verifyAlertReturned = (val: number, idx: number): boolean => {
        const snaps = selectAlertSnapshots(idx);
        if (snaps.length > 0) {
          return snaps.some(s => s.returnedCount === val);
        }
        if (merged.alertReturnedCounts.size > 0) return merged.alertReturnedCounts.has(val);
        if (merged.alertExactTotals.size > 0) return merged.alertExactTotals.has(val);
        return false;
      };
      // Explicit total assertions ("活跃告警总数为 0", "已确认活动告警总数为 1", "total=0" in alert sentence)
      for (const m of clause.matchAll(/(?:已确认(?:的)?)?(?:活跃|活动)?告警(?:总数|总计|数量|数)\s*(?:为|是|:|：|=)\s*(\d+)\s*条?/gi)) {
        const val = Number(m[1]);
        if (Number.isSafeInteger(val) && !verifyAlertTotal(val, m.index ?? 0)) return true;
      }
      if (sentenceHasAlertContext) {
        for (const m of clause.matchAll(/(?<![A-Za-z0-9_])total\s*(?:=|为|是|:|：)\s*(\d+)(?!\d)/gi)) {
          const val = Number(m[1]);
          if (Number.isSafeInteger(val) && !verifyAlertTotal(val, m.index ?? 0)) return true;
        }
      }
      // Confirmed/asserted/bare count ("确认 0 条活跃告警", "当前 0 条活跃告警", "实例 101：0 条已确认活动告警", "活跃告警 1 条", "活跃告警0")
      for (const m of clause.matchAll(/(?:(?<!\d)(\d+)\s*条\s*(?:已确认(?:的)?)?(?:[A-Za-z]+级|[“"「][^”"」]{1,20}[”"」])?(?:活跃|活动)?告警|(?:已确认(?:的)?)?(?:活跃|活动)?告警(?:列表)?\s*(?:为|是|:|：|=)?\s*(\d+)\s*条|(?:活跃|活动)告警(?:列表)?\s*(?:为|是|:|：|=)?\s*(0)(?!\d))/gi)) {
        const idx = m.index ?? 0;
        const prefix = clause.slice(0, idx);
        if (/(?:并非|不是|不代表|不意味|不得(?:视为|当作)|不能(?:视为|当作)|是否)/.test(prefix)) continue;
        const val = Number(m[1] ?? m[2] ?? m[3]);
        if (!Number.isSafeInteger(val)) continue;
        const isReturned = /返回\s*$/.test(prefix);
        if (isReturned) {
          if (!verifyAlertReturned(val, idx)) return true;
        } else if (val === 0) {
          if (!verifyAlertTotal(0, idx)) return true;
        } else if (!verifyAlertTotal(val, idx) && !verifyAlertReturned(val, idx)) {
          return true;
        }
      }
      // Zero active-alert absence phrases ("当前无活跃告警", "无已确认活动告警", "alerts=[]")
      for (const m of clause.matchAll(/(?:(?:无|没有|未触发|未发现|未见)(?:任何)?(?:已确认(?:的)?)?(?:活跃|活动)告警(?!\s*(?:历史|记录|规则|阈值|定义|配置|恢复|关闭|事件))|\balerts\s*(?:为空|=\s*\[\s*\]))/gi)) {
        const idx = m.index ?? 0;
        const prefix = clause.slice(0, idx);
        if (/(?:并非|不是|不代表|不意味|不能凭|仅凭|是否)/.test(prefix)) continue;
        if (!verifyAlertTotal(0, idx)) return true;
      }
    }

    // 5b. Dedicated resource-relations grounding & cross-tool citation check (Round-18 P1-5, Round-19 P1-5).
    const EMPTY_RELATIONS_CLAIM = /(?:\brelations(?:\.length)?\s*(?:=|为|是|:|：)?\s*(?:\[\s*\]|空|为空|0\b)|(?:上下游|资源|关联|拓扑){1,2}关系(?:查询|列表|结果)?\s*(?:返回|为|是)?\s*(?:空|为空|\[\s*\]|0\s*条)|(?:无|没有|未查到|未查询到|未返回|未发现|未见)(?:任何)?(?:上下游|有效|关联|资源|拓扑){1,2}关系(?:记录|证据)?(?![\s]*(?:或|和|与|及|指标|定义|规则|阈值))|(?:无|没有)(?:任何)?关联资源|(?:返回|共(?:有)?|存在)\s*0\s*条(?:上下游|有效|关联|资源|拓扑)?(?<!锁等待|等待|阻塞|因果)关系)/i;
    const emptyRelMatch = EMPTY_RELATIONS_CLAIM.exec(clause);
    if (emptyRelMatch) {
      const prefix = clause.slice(0, emptyRelMatch.index);
      if (!/(?:并非|不是|不代表|是否|无法确认|不能确认)/.test(prefix)) {
        const relSnaps = selectRelationsSnapshots(emptyRelMatch.index);
        if (relSnaps.length > 0) {
          if (relSnaps.some(r => r.count > 0)) return true;
        } else {
          const relResOwner = resolveResourceOwner(emptyRelMatch.index);
          if (relResOwner && relResOwner.hasRelationsEvidence) {
            if (!relResOwner.relationsCounts.has(0)) return true;
          } else if (!merged.hasRelationsEvidence || !merged.relationsCounts.has(0)) {
            return true;
          }
        }
      }
    }
    for (const m of clause.matchAll(/(?:(?:返回|共(?:有)?|存在|有)\s*(\d+)\s*条\s*(?:上下游|有效|关联|资源|拓扑)?(?<!锁等待|等待|阻塞|因果)关系|(?:上下游|有效|关联|资源|拓扑)?(?<!锁等待|等待|阻塞|因果)关系(?:总数|数量|数)\s*(?:为|是|:|：|=)\s*(\d+)\s*条?)/gi)) {
      const val = Number(m[1] ?? m[2]);
      if (!Number.isSafeInteger(val)) continue;
      const idx = m.index ?? 0;
      const relSnaps = selectRelationsSnapshots(idx);
      if (relSnaps.length > 0) {
        if (!relSnaps.some(r => r.count === val)) return true;
      } else {
        const relResOwner = resolveResourceOwner(idx);
        if (relResOwner && relResOwner.hasRelationsEvidence) {
          if (!relResOwner.relationsCounts.has(val)) return true;
        } else if (!merged.hasRelationsEvidence || !merged.relationsCounts.has(val)) {
          return true;
        }
      }
    }

    // 5c. Semantic cardinality slots (per-resource, per-target, and global: wait edges, waiters, sessions, active_transactions).
    const dedupeMatchesByIndex = (matches: RegExpMatchArray[]): RegExpMatchArray[] => {
      const byIndex = new Map<number, RegExpMatchArray>();
      for (const m of matches) {
        const idx = m.index ?? 0;
        if (!byIndex.has(idx)) byIndex.set(idx, m);
      }
      return [...byIndex.entries()].sort((a, b) => a[0] - b[0]).map(([, m]) => m);
    };
    const isAntiConflationCounterExample = (idx: number): boolean =>
      /(?:不得|不能|不应|不可|切勿|不要|严禁|并非|不是)(?:将|把)[^，。；\n]{0,28}(?:等同于|视为|当作|当成|混淆为|误判为|混为)\s*$/.test(clause.slice(0, idx));

    const edgeMatches = dedupeMatchesByIndex([
      ...clause.matchAll(/(\d+)\s*条(?:等待边|等待链|阻塞关系|阻塞链|锁等待链|等待关系)/g),
      ...clause.matchAll(/(?:等待边|等待链|阻塞关系|阻塞链|锁等待链|等待关系)(?:数|总数|数量)?\s*(?:为|是|:|：|=|有|仅(?:有)?|共(?:有)?)?\s*(\d+)\s*条/g),
      ...clause.matchAll(/(?:等待边|等待链|阻塞关系|阻塞链|锁等待链|等待关系)(?:数|总数|数量)?\s*(?:为|是|:|：|=)\s*(\d+)(?!\d)/g),
    ]);
    for (let i = 0; i < edgeMatches.length; i++) {
      const m = edgeMatches[i];
      const matchIdx = m.index ?? 0;
      if (isAntiConflationCounterExample(matchIdx)) continue;
      const val = Number(m[1]);
      const actSnaps = selectActivitySnapshots(matchIdx);
      if (actSnaps.length > 0 && !(merged.waitEdgesCounts.has(val) && actSnaps.every(s => !s.lockGraphDegraded && s.waitEdgesCount === null))) {
        if (val === 0 && actSnaps.some(s => s.lockGraphDegraded)) return true;
        if (actSnaps.some(s => s.lockGraphDegraded || s.waitEdgesCount !== null)) {
          if (!actSnaps.some(s => !s.lockGraphDegraded && s.waitEdgesCount === val) && !merged.waitEdgesCounts.has(val)) return true;
          if (val === 0 && !actSnaps.every(s => !s.lockGraphDegraded && s.waitEdgesCount === 0)) {
            if (actSnaps.some(s => s.lockGraphDegraded)) return true;
          }
          if (!actSnaps.some(s => !s.lockGraphDegraded && s.waitEdgesCount === val)) {
            // Only allow fallback to merged.waitEdgesCounts when a non-activity historical snapshot supplied wait_edges
            const hasNonActivityEdgeSource = merged.snapshots.some(s => s.mysqlActivity === null) && merged.waitEdgesCounts.has(val);
            if (!hasNonActivityEdgeSource) return true;
          }
          continue;
        }
      }
      const owner = resolveOwner(matchIdx, i, edgeMatches.length);
      const resOwner = resolveResourceOwner(matchIdx);
      if (resOwner && (resOwner.waitEdgesCounts.size > 0 || resOwner.hasTruncatedLockGraph)) {
        if (resOwner.waitEdgesCounts.size > 0) {
          if (!resOwner.waitEdgesCounts.has(val)) return true;
        } else {
          return true;
        }
      } else if (owner?.waitEdgesCount !== null && owner?.waitEdgesCount !== undefined) {
        if (val !== owner.waitEdgesCount) return true;
      } else if (merged.waitEdgesCounts.size > 0) {
        if (!merged.waitEdgesCounts.has(val)) return true;
      } else if (merged.waitEdgesCount !== null) {
        if (val !== merged.waitEdgesCount) return true;
      } else if (merged.hasTruncatedLockGraph) {
        return true;
      }
    }
    const waiterMatches = dedupeMatchesByIndex([
      ...clause.matchAll(/(\d+)\s*个(?:请求|会话|事务|连接|线程)?(?:被[^，。；\n]{0,12}(?:阻塞|等待|锁住)|正在(?:阻塞|等待)|处于(?:阻塞|等待))/g),
      ...clause.matchAll(/(?:其中|中有)\s*(\d+)\s*个(?:请求|会话|事务|连接)?(?:被[^，。；\n]{0,8})?(?:阻塞|等待)/g),
      ...clause.matchAll(/(?:实际)?(?:等待|被阻塞|锁等待)(?:事务|会话|请求|连接|线程|者)(?:数|总数|数量)?\s*(?:为|是|:|：|=|有|仅(?:有)?|共(?:有)?)?\s*(\d+)\s*(?:个|名)/g),
      ...clause.matchAll(/(?:实际)?(?:等待|被阻塞|锁等待)(?:事务|会话|请求|连接|线程|者)(?:数|总数|数量)?\s*(?:为|是|:|：|=)\s*(\d+)(?!\d)/g),
      ...clause.matchAll(/(\d+)\s*(?:个|名)\s*(?:独立|实际)?(?:等待|被阻塞|锁等待)(?:事务|会话|请求)/g),
      ...clause.matchAll(/(?:实际)?处于\s*(?:LOCK\s*WAIT|锁等待|等待|阻塞)\s*(?:状态)?的?\s*(?:事务|会话|请求|连接)\s*(?:总数|数|数量)?\s*(?:为|是|仅(?:有)?|共(?:有)?|有|:|：|=)?\s*(\d+)\s*(?:个|名)?/gi),
    ]);
    for (let i = 0; i < waiterMatches.length; i++) {
      const m = waiterMatches[i];
      const matchIdx = m.index ?? 0;
      if (isAntiConflationCounterExample(matchIdx)) continue;
      const val = Number(m[1]);
      const actSnaps = selectActivitySnapshots(matchIdx);
      if (actSnaps.length > 0 && actSnaps.some(s => s.lockGraphDegraded || s.waitersCount !== null)) {
        if (val === 0 && actSnaps.some(s => s.lockGraphDegraded)) return true;
        if (!actSnaps.some(s => !s.lockGraphDegraded && s.waitersCount === val)) {
          const hasNonActivityWaiterSource = merged.snapshots.some(s => s.mysqlActivity === null) && merged.waitersCounts.has(val);
          if (!hasNonActivityWaiterSource) return true;
        }
        continue;
      }
      const owner = resolveOwner(matchIdx, i, waiterMatches.length);
      const resOwner = resolveResourceOwner(matchIdx);
      if (resOwner && (resOwner.waitersCounts.size > 0 || resOwner.hasTruncatedLockGraph)) {
        if (resOwner.waitersCounts.size > 0) {
          if (!resOwner.waitersCounts.has(val)) return true;
        } else {
          return true;
        }
      } else if (owner?.waitersCount !== null && owner?.waitersCount !== undefined) {
        if (val !== owner.waitersCount) return true;
      } else if (merged.waitersCounts.size > 0) {
        if (!merged.waitersCounts.has(val)) return true;
      } else if (merged.waitersCount !== null) {
        if (val !== merged.waitersCount) return true;
      } else if (merged.hasTruncatedLockGraph) {
        return true;
      }
    }
    const normalizeSessionCmd = (raw: string | undefined): 'sleep' | 'query' | 'total' => {
      if (!raw) return 'total';
      const lower = raw.trim().toLowerCase();
      if (lower === 'sleep' || lower === '空闲') return 'sleep';
      if (lower === 'query' || lower === '活跃') return 'query';
      return 'total';
    };
    const sessionMatches = [...clause.matchAll(/(?:(Sleep|Query|空闲|活跃)(?:\/[A-Za-z_]+)?\s*会话(?:总数|数)?\s*(?:为|是|:|：|=)?\s*(\d+)\s*个?|(?<![A-Za-z])会话(?:总数|数)\s*(?:为|是|:|：|=)?\s*(\d+)\s*个?|(?:快照|现场|当前|共(?:有)?|显示|包含|返回|有)\s*(\d+)\s*个\s*(Sleep|Query|空闲|活跃)?\s*会话(?!\s*(?:等待|被|阻塞|正在))|(\d+)\s*个\s*(Sleep|Query|空闲|活跃)(?:\/[A-Za-z_]+)?\s*会话|(\d+)\s*个\s*(?:为|是)\s*(Sleep|Query|空闲|活跃)(?:\/[A-Za-z_]+)?(?![A-Za-z])(?!\s*(?:的)?事务)|(Sleep|Query)(?:\/[A-Za-z_]+)?\s*(?:为|是|:|：|=)?\s*(\d+)\s*个(?:\s*会话)?(?!\s*(?:事务|等待|阻塞|连接|告警|指标|点|库|表))|\b(Sleep|Query)\s*=\s*(\d+)\b|\bsession_count\s*=\s*(\d+)\b)/gi)];
    for (let i = 0; i < sessionMatches.length; i++) {
      const m = sessionMatches[i];
      const matchIdx = m.index ?? 0;
      const cmdRaw = m[1] ?? m[5] ?? m[7] ?? m[9] ?? m[10] ?? m[12];
      const val = Number(m[2] ?? m[3] ?? m[4] ?? m[6] ?? m[8] ?? m[11] ?? m[13] ?? m[14]);
      const cmdKind = normalizeSessionCmd(cmdRaw);
      const actSnaps = selectActivitySnapshots(matchIdx);
      if (actSnaps.length > 0 && actSnaps.some(s => s.sessionsDegraded || s.sessionsTotal !== null)) {
        if (val === 0 && actSnaps.some(s => s.sessionsDegraded)) return true;
        if (m[14] !== undefined) {
          // Bare `session_count=N` matches any valid command count or total on a non-degraded snapshot
          const ok = actSnaps.some(s => !s.sessionsDegraded && (s.sessionsTotal === val || s.sleepCount === val || s.queryCount === val));
          if (!ok) return true;
          continue;
        }
        const ok = actSnaps.some(s => !s.sessionsDegraded && (
          cmdKind === 'sleep' ? s.sleepCount === val : (cmdKind === 'query' ? s.queryCount === val : s.sessionsTotal === val)
        ));
        if (!ok) return true;
        continue;
      }
      const owner = resolveOwner(matchIdx, i, sessionMatches.length);
      const resOwner = resolveResourceOwner(matchIdx);
      if (cmdKind !== 'total') {
        if (resOwner && (resOwner.hasCommandSessionBreakdown || resOwner.hasTruncatedSessionSnapshot)) {
          if (resOwner.hasCommandSessionBreakdown) {
            const cmdSet = resOwner.sessionsByCommand.get(cmdKind);
            if (!(cmdSet ? cmdSet.has(val) : val === 0)) return true;
          } else {
            return true;
          }
        } else if (owner?.hasCommandSessionBreakdown) {
          const cmdSet = owner.sessionsByCommand.get(cmdKind);
          if (!(cmdSet ? cmdSet.has(val) : val === 0)) return true;
        } else if (owner?.hasTruncatedSessionSnapshot) {
          return true;
        } else if (merged.hasCommandSessionBreakdown) {
          const cmdSet = merged.sessionsByCommand.get(cmdKind);
          if (!(cmdSet ? cmdSet.has(val) : val === 0)) return true;
        } else {
          // Cannot verify a command-specific session count when no untruncated command breakdown exists.
          return true;
        }
        continue;
      }
      if (resOwner && (resOwner.sessionsCounts.size > 0 || resOwner.hasTruncatedSessionSnapshot)) {
        if (resOwner.sessionsCounts.size > 0) {
          if (!resOwner.sessionsCounts.has(val)) return true;
        } else {
          return true;
        }
      } else if (owner && owner.sessionsCount !== null) {
        if (val !== owner.sessionsCount) return true;
      } else if (owner?.hasTruncatedSessionSnapshot) {
        return true;
      } else if (merged.sessionsCounts.size > 0) {
        if (!merged.sessionsCounts.has(val)) return true;
      } else if (merged.sessionsCount !== null) {
        if (val !== merged.sessionsCount) return true;
      } else if (merged.hasTruncatedSessionSnapshot) {
        return true;
      } else if (mentionedTargets.length === 0 && targetsWithSessions.length > 0 && hasUnrecognizedTargetSubject(clause, matchIdx)) {
        return true;
      }
    }
    // Empty session claims (e.g. "现场无会话", "session_states=[]") must respect degraded session_states and observed totals.
    // Include `/` in negative lookahead so honest gap phrases like "无会话/锁快照" are NOT falsely rejected (Round-19 P1-1).
    for (const m of clause.matchAll(/(?:(?:无|没有)(?:任何)?(Sleep|Query|空闲|活跃)?\s*会话(?!\s*(?:\/|历史|快照|记录|指标|状态|数据|信息|证据|监控|采样|或|、|和|与))|\bsession_states\s*(?:为空|=\s*\[\s*\]))/gi)) {
      const matchIdx = m.index ?? 0;
      const prefix = clause.slice(0, matchIdx);
      if (/(?:并非|不是|不代表|是否|无法确认|不能确认|非\s*Sleep)/.test(prefix)) continue;
      const cmdKind = normalizeSessionCmd(m[1]);
      const actSnaps = selectActivitySnapshots(matchIdx);
      if (actSnaps.length > 0 && actSnaps.some(s => s.sessionsDegraded || s.sessionsTotal !== null)) {
        if (actSnaps.some(s => s.sessionsDegraded)) return true;
        const ok = actSnaps.some(s => cmdKind === 'sleep' ? s.sleepCount === 0 : (cmdKind === 'query' ? s.queryCount === 0 : s.sessionsTotal === 0));
        if (!ok) return true;
        continue;
      }
      const resOwner = resolveResourceOwner(matchIdx);
      if (cmdKind !== 'total') {
        if (resOwner && (resOwner.hasCommandSessionBreakdown || resOwner.hasTruncatedSessionSnapshot)) {
          if (resOwner.hasCommandSessionBreakdown) {
            const cmdSet = resOwner.sessionsByCommand.get(cmdKind);
            if (cmdSet && !cmdSet.has(0)) return true;
          } else {
            return true;
          }
        } else if (merged.hasCommandSessionBreakdown) {
          const cmdSet = merged.sessionsByCommand.get(cmdKind);
          if (cmdSet && !cmdSet.has(0)) return true;
        } else if (merged.hasTruncatedSessionSnapshot) {
          return true;
        }
      } else if (resOwner && (resOwner.sessionsCounts.size > 0 || resOwner.hasTruncatedSessionSnapshot)) {
        if (resOwner.sessionsCounts.size > 0) {
          if (!resOwner.sessionsCounts.has(0)) return true;
        } else {
          return true;
        }
      } else if (merged.sessionsCounts.size > 0) {
        if (!merged.sessionsCounts.has(0)) return true;
      } else if (merged.sessionsCount !== null) {
        if (merged.sessionsCount !== 0) return true;
      } else if (merged.hasTruncatedSessionSnapshot) {
        return true;
      }
    }
    // Active transactions cardinality & emptiness (guards active_transactions degradation — Round-18 P1-2).
    const trxCountMatches = dedupeMatchesByIndex([
      ...clause.matchAll(/(?:活动|活跃|InnoDB\s*)事务(?:总数|数|数量)\s*(?:为|是|:|：|=)?\s*(\d+)\s*个?/gi),
      ...clause.matchAll(/(\d+)\s*个\s*(?:活动|活跃|InnoDB)\s*事务/gi),
      ...clause.matchAll(/(?:活动|活跃)\s*事务(?:共(?:有)?|有)\s*(\d+)\s*个/gi),
    ]);
    for (const m of trxCountMatches) {
      const matchIdx = m.index ?? 0;
      const val = Number(m[1]);
      const actSnaps = selectActivitySnapshots(matchIdx);
      if (actSnaps.length > 0 && actSnaps.some(s => s.activeTrxDegraded || s.activeTrxCount !== null)) {
        if (val === 0 && actSnaps.some(s => s.activeTrxDegraded)) return true;
        if (!actSnaps.some(s => !s.activeTrxDegraded && s.activeTrxCount === val)) return true;
        continue;
      }
      const resOwner = resolveResourceOwner(matchIdx);
      if (resOwner && (resOwner.activeTransactionsCounts.size > 0 || resOwner.hasTruncatedActiveTransactions)) {
        if (resOwner.activeTransactionsCounts.size > 0) {
          if (!resOwner.activeTransactionsCounts.has(val)) return true;
        } else {
          return true;
        }
      } else if (merged.activeTransactionsCounts.size > 0) {
        if (!merged.activeTransactionsCounts.has(val)) return true;
      } else if (merged.hasTruncatedActiveTransactions) {
        return true;
      }
    }
    for (const m of clause.matchAll(/(?:(?:无|没有|未见|未发现|未返回)(?:任何)?(?:活动|活跃|InnoDB)\s*事务(?!\s*(?:\/|历史|快照|记录|指标|定义|规则|或|、|和|与))|\bactive_transactions\s*(?:为空|=\s*\[\s*\]))/gi)) {
      const matchIdx = m.index ?? 0;
      const prefix = clause.slice(0, matchIdx);
      if (/(?:并非|不是|不代表|是否|无法确认|不能确认)/.test(prefix)) continue;
      const actSnaps = selectActivitySnapshots(matchIdx);
      if (actSnaps.length > 0 && actSnaps.some(s => s.activeTrxDegraded || s.activeTrxCount !== null)) {
        if (actSnaps.some(s => s.activeTrxDegraded)) return true;
        if (!actSnaps.some(s => s.activeTrxCount === 0)) return true;
        continue;
      }
      const resOwner = resolveResourceOwner(matchIdx);
      if (resOwner && (resOwner.activeTransactionsCounts.size > 0 || resOwner.hasTruncatedActiveTransactions)) {
        if (resOwner.activeTransactionsCounts.size > 0) {
          if (!resOwner.activeTransactionsCounts.has(0)) return true;
        } else {
          return true;
        }
      } else if (merged.activeTransactionsCounts.size > 0) {
        if (!merged.activeTransactionsCounts.has(0)) return true;
      } else if (merged.hasTruncatedActiveTransactions) {
        return true;
      }
    }

    // 6. General ungrounded number check (runs even when evidence has zero numbers!).
    let scrubbed = withoutTimeAndVersion(clause);
    const maskNumber = (index: number, end: number) => {
      scrubbed = scrubbed.slice(0, index) + ' '.repeat(end - index) + scrubbed.slice(end);
    };
    for (const d of durations) {
      if (
        merged.durationsMs.some(obs => approxEqual(d.ms, obs))
        || observedTimestampDeltasMs.some(delta => approxEqual(d.ms, delta))
      ) {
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
    for (const span of verifiedProjectionMetaSpans) {
      maskNumber(span.start, span.end);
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
      if (!isPct && Number.isInteger(n) && /^\s*个?\s*预览点/.test(clause.slice(matchStart + m[0].length))) {
        const previewCounts = merged.projectionMetaByKey.get('previewpointcount');
        if (previewCounts && previewCounts.has(n)) continue;
        return true;
      }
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
        // Scope time-paired observations strictly by mentioned dimension, metric/domain, and resource (Round-19 P1-4)
        const mentionedResRef = resolveResourceRef(matchStart);
        const mentionedDims = new Set<string>();
        for (const obs of merged.observations) {
          for (const [sk, sv] of obs.scopes.entries()) {
            if (sk.startsWith('dimension:') && sv && clause.includes(sv)) mentionedDims.add(sv);
          }
        }
        const clauseMentionsSlow = /(?:慢查询|slow_queries)/i.test(clause);
        const clauseMentionsConn = /(?:连接|threads\.connected)/i.test(clause);
        const timePairedObsGrounded = !isPct
          && merged.observations.length > 0
          && clauseTimeRefs.some(ref =>
            ref.end <= matchStart
            && /^\s*(?:=|:|：|为|是)\s*$/.test(clause.slice(ref.end, matchStart))
            && merged.observations.some(obs => {
              if (!Number.isFinite(obs.value) || !approxEqual(n, obs.value) || obs.time === undefined || !ref.matchesSampleTime(obs.time)) {
                return false;
              }
              if (mentionedResRef) {
                const [rKind, rId] = mentionedResRef.split(':');
                const obsRes = obs.scopes.get(`resource:${rKind}`) ?? obs.scopes.get('resource');
                if (obsRes && obsRes !== rId && obsRes !== mentionedResRef) return false;
              }
              if (mentionedDims.size > 0) {
                const obsDimVals = [...obs.scopes.entries()].filter(([k]) => k.startsWith('dimension:')).map(([, v]) => v);
                if (obsDimVals.length === 0 || !obsDimVals.some(dv => mentionedDims.has(dv))) return false;
              }
              if (clauseMentionsSlow && !clauseMentionsConn && !obs.id.toLowerCase().includes('slow')) return false;
              if (clauseMentionsConn && !clauseMentionsSlow && !obs.id.toLowerCase().includes('thread') && !obs.id.toLowerCase().includes('conn')) return false;
              return true;
            }),
          );
        const hasConflictingTimePairedScope = !isPct
          && merged.observations.length > 0
          && (mentionedDims.size > 0 || mentionedResRef !== null || clauseMentionsSlow)
          && clauseTimeRefs.some(ref =>
            ref.end <= matchStart
            && /^\s*(?:=|:|：|为|是)\s*$/.test(clause.slice(ref.end, matchStart)),
          );
        if (hasConflictingTimePairedScope) {
          if (!timePairedObsGrounded) return true;
        } else if (!isGroundedInPool(n, globalNumbers, isPct) && !timePairedObsGrounded) {
          return true;
        }
      }
    }
  }
  }
  return false;
}
