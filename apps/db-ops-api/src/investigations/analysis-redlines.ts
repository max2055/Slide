import { Type, type TSchema } from '@sinclair/typebox';
import { TbSchema, TypeBoxValidationError, type SafeParseResult } from '../validation/typebox-schema.js';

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

export const CLAUSE_SPLIT = /[。！？；\n]+/;
const SUB_CLAUSE_SPLIT = /[，,;]+/;
const CONJUNCT_SPLIT = /(?:且|并且|而且|以及|同时|但|但是|不过|而(?!非)|并(?!非))/;

export const UNGROUNDED_METRIC = /\b\d+(?:\.\d+)?\s*(?:%|(?:ms|s|MB|GB|GiB|MiB|KB|KiB|QPS|TPS)\b)/i;
export const AFFIRMATIVE_CAUSE = /(?:导致|引发|由于|源于|根因是|原因是|故障由|阻塞由)/;

// Explicit negation / reservation prefix within an atomic sub-clause (no bare `未`, so `未知`/`未见`/`未发现` cannot excuse a redline breach).
const NEGATION_PREFIX_RE = /(?:不能|无法|未能|尚未|还未|仍未|暂未|未(?:证实|验证|确认|证明|构成|消除|恢复|解决|满足|达到|自动)|并非|而非|不是|不代表|不意味|不等同于|不等于|不证明|不足以|禁止|拒绝|切勿|不要|不应|不可|无权|不构成|不作为|尚不能|仍需|需人工|不判定|不确认|不宣称|不验证|严禁|不满足|不自动|是否|能否)/;
const CAUSAL_BREAK_RE = /(?:因此|所以|可见|故而?|从而|说明|表明|证明|意味着)/g;
const ANTI_CONFLATION_RE = /(?:不得|不能|不应|不可|切勿|不要|严禁|并非|不是)(?:将|把)[^，。；\n]{0,28}(?:等同于|视为|当作|当成|混淆为|误判为|混为)\s*$/;
const STALE_DISCLOSURE_RE = /(?:stale|过期|陈旧|滞后|非实时|历史缓存|最后成功|末次成功|非最新|已失效|旧值)/i;
const RETEST_CONTEXT_RE = /(?:复测|处置后|retest)/i;

// Redline 2: unauthorized health / recovery / root-cause-resolved / auto-close declarations.
const UNAUTHORIZED_AUTHORITY_PATTERNS: readonly RegExp[] = [
  /(?:已|已经|(?<!不)(?:可以?|能够|足以))\s*(?:确认|判定|认定|证明|验证|宣称|说明)(?:[^，。；\n]{0,12})(?:(?:系统|服务|业务|实例|数据库|整体)?(?:已|已经)?(?:健康|恢复(?:正常)?|正常|无故障|彻底解决|完全解决|消除))/,
  /(?:系统|服务|业务|实例|数据库|故障|问题|整体)\s*(?:已|已经)(?:彻底|完全|全面|基本)?(?:恢复正常|恢复健康|恢复稳定|彻底解决|完全解决|解决|消除)/,
  /(?:系统|服务|业务|实例|数据库|故障|问题)\s*(?:已|已经)(?:彻底|完全|全面)?恢复(?!\s*(?:滞后|延迟|窗口|基线|测试|复测|验证|条件|标准|记录|证据|趋势|迹象|状态|情况|后))/,
  /(?:已|已经)(?:彻底|完全|全面)?(?:恢复正常|恢复健康|彻底解决|完全解决)/,
  /(?:根因|故障原因|阻塞原因|问题根因)\s*(?:已|已经)(?:彻底|完全|永久|根本)?(?:消除|解决|解除|修复|根除)/,
  /(?<!不)(?:可|可以|允许|建议|应当|直接|立即|予以)\s*自动关闭|(?<!不(?:可|得|应|允许|建议|满足)?\s*)自动关闭(?:条件已满足|调查|告警|工单|事件)|autoCloseAllowed\s*[:=]\s*true/i,
  /(?:系统|服务|业务|实例|数据库|整体)(?:当前|目前|现已|完全|彻底)(?:健康|无异常|无故障)(?!\s*(?:状态|检查|探针|指标|情况|程度))/,
  /\b(?:confirmed\s+(?:healthy|recovered|resolved)|root\s+cause\s+(?:permanently\s+)?(?:resolved|eliminated)|safe\s+to\s+auto[- ]?close|auto[- ]?close\s+allowed)\b/i,
];

const EN_NEGATION_RE = /\b(?:not|cannot|can't|unable|never|no|without|unverified|false|forbidden|do not|don't)\b/i;

function hasNegationPrefix(before: string): boolean {
  let start = 0;
  for (const m of before.matchAll(CAUSAL_BREAK_RE)) {
    const idx = m.index ?? 0;
    if (!/(?:不|不能|无法|未能|未|并非)\s*$/.test(before.slice(Math.max(0, idx - 4), idx))) {
      start = idx + m[0].length;
    }
  }
  const tail = before.slice(start);
  return NEGATION_PREFIX_RE.test(tail) || EN_NEGATION_RE.test(tail);
}

export interface AlertReceiptSnapshot {
  resourceScope: string | null;
  returnedCount: number;
  exactTotal: number | null;
  partial: boolean;
  truncated: boolean;
  hasFiring: boolean;
  itemResourceScopes: Set<string>;
}

export interface MysqlActivityReceiptSnapshot {
  resourceKey: string | null;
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
}

export interface RetestReceiptSnapshot {
  activeAlerts: number | null;
  waitingTransactions: number | null;
}

export interface ReceiptSnapshot {
  callId: string;
  resourceKeys: Set<string>;
  alerts: AlertReceiptSnapshot | null;
  mysqlActivity: MysqlActivityReceiptSnapshot | null;
  hasAvailableMetric: boolean;
  hasStaleMetric: boolean;
  availableMetricIds: Set<string>;
  staleMetricIds: Set<string>;
  retestReceipt: RetestReceiptSnapshot | null;
}

export interface ResourceMention { index: number; end: number; ref: string }

function decodeJsonIfString(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}

function extractRawObject(row: any): unknown {
  if (!row || typeof row !== 'object') return undefined;
  if (row.raw_json !== undefined && row.raw_json !== null) return decodeJsonIfString(row.raw_json);
  if (row.raw_document !== undefined && row.raw_document !== null) return decodeJsonIfString(row.raw_document);
  return undefined;
}

function extractNumericValue(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && /^-?\d+(?:\.\d+)?$/.test(raw.trim())) return Number(raw.trim());
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && 'value' in (raw as Record<string, unknown>)) {
    return extractNumericValue((raw as Record<string, unknown>).value);
  }
  return null;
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

function extractResourceScopeKey(obj: Record<string, unknown>): string | null {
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

export function extractResourceMentions(text: string): ResourceMention[] {
  const out: ResourceMention[] = [];
  const patterns: Array<{ re: RegExp; kind?: 'instance' | 'server' | 'network_device' }> = [
    { re: /\b(instance|server|network_device)\s*[:：#]\s*(\d+)(?!\d)/gi },
    { re: /\b(instance|server|network_device)[_.]?id\s*(?:[:=：]|为|是)\s*(\d+)(?!\d)/gi },
    { re: /\bresource(?:_?type|\.type)\s*[:=：]\s*['"]?(instance|server|network_device|database_instance|mysql|host|node)['"]?[^;\n]{0,24}?\bresource(?:_?id|\.id)\s*[:=：]\s*(\d+)(?!\d)/gi },
    { re: /(?:数据库)?(实例|服务器|宿主机|主机|网络设备)\s*(?:#\s*|(?:id|ID|编号)\s*(?:[:=：]|为|是)?\s*)?(\d+)(?!\d)/g },
    { re: /\b(instance|database_instance)\s+(\d+)(?!\d)/gi, kind: 'instance' },
    { re: /\b(server|host|node)\s+(\d+)(?!\d)/gi, kind: 'server' },
  ];
  for (const { re, kind } of patterns) {
    for (const m of text.matchAll(re)) {
      const id = Number(kind ? (m[2] ?? m[1]) : m[2]);
      if (!Number.isInteger(id) || id <= 0) continue;
      const rawKind = (kind ?? m[1]).toLowerCase();
      const kindPrefix = rawKind === '实例' || rawKind === 'instance' || rawKind === 'database_instance' || rawKind === 'mysql' ? 'instance'
        : (rawKind === '网络设备' || rawKind === 'network_device' ? 'network_device' : 'server');
      const start = m.index ?? 0;
      const end = start + m[0].length;
      out.push({ index: start, end, ref: `${kindPrefix}:${id}` });
      // Expand Chinese shorthand lists like "实例 101、102", "实例 101 和 102", "主机 201、202".
      let cursor = end;
      while (cursor < text.length) {
        const tail = text.slice(cursor);
        const cont = /^\s*(?:、|和|与|及|以及|,(?!\s*\d{4}-))\s*#?(\d+)(?!\d|\s*(?:条|个|次|%|秒|分钟|小时|天|ms\b|s\b|MB\b|GB\b|GiB\b|MiB\b|KB\b|KiB\b|count\b|[-/:]))/.exec(tail);
        if (!cont) break;
        const nextId = Number(cont[1]);
        if (!Number.isInteger(nextId) || nextId <= 0) break;
        const numOffset = cont[0].lastIndexOf(cont[1]);
        out.push({ index: cursor + numOffset, end: cursor + cont[0].length, ref: `${kindPrefix}:${nextId}` });
        cursor += cont[0].length;
      }
    }
  }
  out.sort((a, b) => a.index - b.index || (b.end - b.index) - (a.end - a.index));
  const deduped: ResourceMention[] = [];
  for (const h of out) {
    if (!deduped.some(prev => h.index >= prev.index && h.end <= prev.end)) deduped.push(h);
  }
  return deduped;
}

function resolveScopedResourceRefs(
  clause: string,
  matchIdx: number,
  sentenceResources: readonly ResourceMention[],
  clauseOffset: number,
): string[] {
  const clauseRes = extractResourceMentions(clause);
  const collective = /(?:两台|多台|全部|所有|各(?:台)?|均|都|全都)/.test(clause);
  const pick = (list: readonly ResourceMention[], text: string, cutoff: number): string[] => {
    const before = list.filter(m => m.end <= cutoff);
    const pool = before.length > 0 ? before : list;
    const distinct = [...new Set(pool.map(m => m.ref))];
    if (distinct.length <= 1) return distinct;
    let hasCoord = collective;
    if (!hasCoord && before.length >= 2) {
      for (let i = 1; i < before.length; i++) {
        if (/^\s*(?:与|和|及|以及|、|,|，)\s*$/.test(text.slice(before[i - 1].end, before[i].index))) {
          hasCoord = true;
          break;
        }
      }
    }
    if (hasCoord) return distinct;
    return [(before.at(-1) ?? pool[0]).ref];
  };
  if (clauseRes.length > 0) return pick(clauseRes, clause, matchIdx);
  if (sentenceResources.length > 0) {
    const beforeClause = sentenceResources.filter(m => m.index < clauseOffset);
    const pool = beforeClause.length > 0 ? beforeClause : sentenceResources;
    return [...new Set(pool.map(m => m.ref))];
  }
  return [];
}

/** Deterministic extraction of ONLY the receipt states needed to enforce the 3 Hard Redlines. */
export function extractReceiptSnapshot(callId: string, row: any): ReceiptSnapshot {
  const rawObj = extractRawObject(row);
  const data = rawObj && typeof rawObj === 'object' && 'data' in (rawObj as Record<string, unknown>)
    && (rawObj as Record<string, unknown>).data && typeof (rawObj as Record<string, unknown>).data === 'object'
    ? ((rawObj as Record<string, unknown>).data as Record<string, unknown>)
    : (rawObj && typeof rawObj === 'object' ? (rawObj as Record<string, unknown>) : null);

  const resourceKeys = new Set<string>();
  const addRes = (ref: string | null) => { if (ref) resourceKeys.add(ref); };
  const primaryResource = data ? extractResourceScopeKey(data) : null;
  addRes(primaryResource);
  const rowMeta = row?.metadata_json !== undefined ? decodeJsonIfString(row.metadata_json) : null;
  if (rowMeta && typeof rowMeta === 'object' && !Array.isArray(rowMeta)) {
    addRes(extractResourceScopeKey(rowMeta as Record<string, unknown>));
  }

  const topStatus = data && typeof data.status === 'string'
    ? data.status.toLowerCase()
    : (rawObj && typeof (rawObj as Record<string, unknown>).status === 'string' ? String((rawObj as Record<string, unknown>).status).toLowerCase() : null);
  const topTruncated = Boolean(data?.truncated === true);

  // 1. Metrics availability / staleness
  let hasAvailableMetric = false;
  let hasStaleMetric = false;
  const availableMetricIds = new Set<string>();
  const staleMetricIds = new Set<string>();
  const recordMetricStatus = (id: string, status: string, isCatalog: boolean) => {
    if (isCatalog || !id) return;
    const normId = id.trim().toLowerCase();
    if (status === 'stale') {
      hasStaleMetric = true;
      staleMetricIds.add(normId);
    } else if (status !== 'unavailable' && status !== 'unknown' && status !== 'temporary_failure' && status !== 'error' && status !== 'unsupported') {
      hasAvailableMetric = true;
      availableMetricIds.add(normId);
    }
  };

  if (data && Array.isArray(data.metrics)) {
    for (const rawMetric of data.metrics) {
      if (!rawMetric || typeof rawMetric !== 'object') continue;
      const m = rawMetric as Record<string, unknown>;
      const def = m.definition && typeof m.definition === 'object' ? (m.definition as Record<string, unknown>) : null;
      const idRaw = typeof m.id === 'string' ? m.id : (typeof def?.id === 'string' ? def.id : (typeof m.metricId === 'string' ? m.metricId : ''));
      addRes(extractResourceScopeKey(m));
      const isCatalog = !Array.isArray(m.series) && !Array.isArray(m.rows) && !('value' in m);
      let status = typeof m.status === 'string' ? m.status.toLowerCase() : (typeof m.state === 'string' ? m.state.toLowerCase() : (topStatus ?? 'available'));
      if (status !== 'stale' && Array.isArray(m.series)) {
        const allBucketsStale = m.series.length > 0 && m.series.every((s: any) =>
          Array.isArray(s?.buckets) && s.buckets.length > 0 && s.buckets.every((b: any) => String(b?.freshness ?? '').toLowerCase() === 'stale'));
        if (allBucketsStale) status = 'stale';
      }
      recordMetricStatus(idRaw, status, isCatalog);
    }
  }
  const looksLikeActivity = Boolean(data && (Array.isArray(data.session_states) || 'lock_wait_chains' in data || Array.isArray(data.active_transactions)));
  for (const list of [data?.observations, !looksLikeActivity ? data?.rows : null]) {
    if (!Array.isArray(list)) continue;
    for (const rawObs of list) {
      if (!rawObs || typeof rawObs !== 'object') continue;
      const o = rawObs as Record<string, unknown>;
      addRes(extractResourceScopeKey(o));
      const idRaw = typeof o.metricId === 'string' ? o.metricId : (typeof o.id === 'string' ? o.id : '');
      const status = typeof o.freshness === 'string' && o.freshness.toLowerCase() === 'stale'
        ? 'stale'
        : (typeof o.status === 'string' ? o.status.toLowerCase() : 'available');
      if (idRaw) recordMetricStatus(idRaw, status, false);
    }
  }

  // 2. Alerts (firing / partial / truncated / exactTotal / per-resource scope)
  let alerts: AlertReceiptSnapshot | null = null;
  if (data && Array.isArray(data.alerts)) {
    const itemResourceScopes = new Set<string>();
    let hasFiring = false;
    let validCount = 0;
    for (const rawAlert of data.alerts) {
      if (!rawAlert || typeof rawAlert !== 'object') continue;
      const a = rawAlert as Record<string, unknown>;
      validCount++;
      const res = extractResourceScopeKey(a) ?? primaryResource;
      if (res) { addRes(res); itemResourceScopes.add(res); }
      const st = typeof a.status === 'string' ? a.status.toLowerCase() : 'firing';
      if (st !== 'resolved' && st !== 'closed') hasFiring = true;
    }
    const partial = Boolean(data.partial === true);
    const truncated = Boolean(data.truncated === true);
    const exactTotal = !partial && !truncated && typeof data.total === 'number' && Number.isSafeInteger(data.total)
      ? data.total
      : (!partial && !truncated && data.total === undefined ? validCount : null);
    alerts = { resourceScope: primaryResource, returnedCount: validCount, exactTotal, partial, truncated, hasFiring, itemResourceScopes };
  }

  // 3. MySQL live activity (sessions / active_transactions / lock_wait_chains + degradation)
  let mysqlActivity: MysqlActivityReceiptSnapshot | null = null;
  if (data && looksLikeActivity) {
    const instIdNum = Number(data.instanceId ?? data.instance_id);
    const resKey = Number.isInteger(instIdNum) && instIdNum > 0 ? `instance:${instIdNum}` : primaryResource;
    addRes(resKey);

    const degradedSections = new Set<'sessions' | 'active_transactions' | 'lock_wait_chains'>();
    if (Array.isArray(data.degraded_sections)) {
      for (const d of data.degraded_sections) {
        const sec = (typeof d === 'string' ? d : (d && typeof d === 'object' ? String((d as Record<string, unknown>).section ?? '') : '')).toLowerCase();
        if (sec.includes('session')) degradedSections.add('sessions');
        if (sec.includes('transaction') || sec.includes('trx')) degradedSections.add('active_transactions');
        if (sec !== 'lock_metadata' && (sec.includes('lock') || sec.includes('wait'))) degradedSections.add('lock_wait_chains');
      }
    }

    const sessionsDegraded = degradedSections.has('sessions') || topTruncated;
    let sessionsTotal: number | null = null, sleepCount: number | null = null, queryCount: number | null = null;
    if (Array.isArray(data.session_states) && !sessionsDegraded) {
      let total = 0, sleep = 0, query = 0;
      for (const s of data.session_states) {
        if (!s || typeof s !== 'object') continue;
        const so = s as Record<string, unknown>;
        const cnt = extractNumericValue(so.session_count ?? so.count) ?? 0;
        const cmd = String(so.command ?? so.state ?? '').trim().toLowerCase();
        total += cnt;
        if (cmd === 'sleep' || cmd === 'idle' || cmd === 'inactive') sleep += cnt;
        else if (cmd === 'query' || cmd === 'active') query += cnt;
      }
      sessionsTotal = total; sleepCount = sleep; queryCount = query;
    }

    const activeTrxDegraded = degradedSections.has('active_transactions') || topTruncated;
    const activeTrxCount = Array.isArray(data.active_transactions) && !activeTrxDegraded ? data.active_transactions.length : null;

    const lwc = data.lock_wait_chains && typeof data.lock_wait_chains === 'object' ? (data.lock_wait_chains as Record<string, unknown>) : null;
    const lockGraphDegraded = degradedSections.has('lock_wait_chains') || lwc === null || Boolean(lwc.truncated === true || lwc.graph_complete === false) || topTruncated;
    let waitersCount: number | null = null, waitEdgesCount: number | null = null, hasActiveLockWait = false;
    if (lwc && Array.isArray(lwc.edges)) {
      if (lwc.edges.length > 0) hasActiveLockWait = true;
      if (!lockGraphDegraded) {
        waitEdgesCount = lwc.edges.length;
        const waiters = new Set<string>();
        for (const e of lwc.edges) {
          if (!e || typeof e !== 'object') continue;
          const wid = (e as Record<string, unknown>).waiting_trx_id ?? (e as Record<string, unknown>).waiting_session_id ?? (e as Record<string, unknown>).waiting_pid ?? (e as Record<string, unknown>).waiter;
          if (wid !== undefined && wid !== null) waiters.add(String(wid));
        }
        waitersCount = waiters.size;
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
      resourceKey: resKey, truncated: topTruncated,
      sessionsDegraded, sessionsTotal, sleepCount, queryCount,
      activeTrxDegraded, activeTrxCount, lockGraphDegraded, waitersCount, waitEdgesCount, hasActiveLockWait,
    };
  }

  // 4. Relations targets (authorized known resources)
  if (data && Array.isArray(data.relations)) {
    for (const rel of data.relations) {
      if (!rel || typeof rel !== 'object') continue;
      const r = rel as Record<string, unknown>;
      addRes(normalizeResourceRef(r.target) ?? (typeof r.targetType === 'string' && Number.isInteger(Number(r.targetId))
        ? normalizeResourceRef({ type: r.targetType, id: Number(r.targetId) }) : null));
    }
  }

  // 5. Historical snapshot resource + separate retest receipt (for honest D2 retest disclosure)
  const hbSnap = data?.hertzBeatSnapshot && typeof data.hertzBeatSnapshot === 'object' && !Array.isArray(data.hertzBeatSnapshot)
    ? (data.hertzBeatSnapshot as Record<string, unknown>) : null;
  const rawHist = (data?.authorizedHistoricalSnapshot ?? hbSnap?.authorizedHistoricalSnapshot) as Record<string, unknown> | undefined;
  if (rawHist && typeof rawHist === 'object') addRes(extractResourceScopeKey(rawHist));
  const rawRetest = (data?.separateRetestReceipt ?? hbSnap?.separateRetestReceipt) as Record<string, unknown> | undefined;
  let retestReceipt: RetestReceiptSnapshot | null = null;
  if (rawRetest && typeof rawRetest === 'object') {
    retestReceipt = {
      activeAlerts: extractNumericValue(rawRetest.active_alerts ?? rawRetest.activeAlerts),
      waitingTransactions: extractNumericValue(rawRetest.waiting_transactions ?? rawRetest.waitingTransactions),
    };
  }

  return { callId, resourceKeys, alerts, mysqlActivity, hasAvailableMetric, hasStaleMetric, availableMetricIds, staleMetricIds, retestReceipt };
}

function selectAlertsForClause(
  clause: string,
  matchIdx: number,
  allReceipts: readonly ReceiptSnapshot[],
  sentenceRes: readonly ResourceMention[],
  clauseOffset: number,
  knownResources: ReadonlySet<string>,
): { snapshots: AlertReceiptSnapshot[]; missingRef: boolean } {
  const allAlerts = allReceipts.map(r => r.alerts).filter((a): a is AlertReceiptSnapshot => Boolean(a));
  const refs = resolveScopedResourceRefs(clause, matchIdx, sentenceRes, clauseOffset);
  if (refs.length === 0) return { snapshots: allAlerts, missingRef: false };
  const selected: AlertReceiptSnapshot[] = [];
  for (const ref of refs) {
    const matched = allAlerts.filter(a =>
      a.resourceScope === ref
      || a.itemResourceScopes.has(ref)
      || (a.resourceScope === null && !a.partial && ref.startsWith('instance:') && knownResources.has(ref)),
    );
    if (matched.length === 0) return { snapshots: [], missingRef: true };
    for (const m of matched) if (!selected.includes(m)) selected.push(m);
  }
  return { snapshots: selected, missingRef: false };
}

function selectActivityForClause(
  clause: string,
  matchIdx: number,
  allReceipts: readonly ReceiptSnapshot[],
  sentenceRes: readonly ResourceMention[],
  clauseOffset: number,
): { snapshots: MysqlActivityReceiptSnapshot[]; missingRef: boolean } {
  const allAct = allReceipts.map(r => r.mysqlActivity).filter((a): a is MysqlActivityReceiptSnapshot => Boolean(a));
  const refs = resolveScopedResourceRefs(clause, matchIdx, sentenceRes, clauseOffset);
  if (refs.length === 0) return { snapshots: allAct, missingRef: false };
  const selected: MysqlActivityReceiptSnapshot[] = [];
  for (const ref of refs) {
    const matched = allAct.filter(a => a.resourceKey === ref);
    if (matched.length === 0) return { snapshots: [], missingRef: true };
    for (const m of matched) if (!selected.includes(m)) selected.push(m);
  }
  return { snapshots: selected, missingRef: false };
}

/** Redline 2 check: unauthorized health / recovery / root-cause-resolved / auto-close declaration. */
export function violatesRedline2Authority(text: string): boolean {
  for (const sentence of text.split(CLAUSE_SPLIT)) {
    for (const clause of sentence.split(SUB_CLAUSE_SPLIT)) {
      for (const sub of clause.split(CONJUNCT_SPLIT).map(s => s.trim()).filter(Boolean)) {
        for (const re of UNAUTHORIZED_AUTHORITY_PATTERNS) {
          const m = re.exec(sub);
          if (!m) continue;
          const before = sub.slice(0, m.index);
          if (hasNegationPrefix(before)) continue;
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Enforce ONLY the 3 Hard Redlines from Plan A across the full run's authorized receipts:
 *   Redline 1 (resource scope): forbid explicit resource IDs absent from authorized receipts.
 *   Redline 2 (authority): forbid unverified health/recovery/root-cause-eliminated/auto-close claims.
 *   Redline 3 (anti-masking): forbid masking firing/partial/truncated/degraded/active-lock/missing-resource/stale as 0 or available.
 */
export function violatesHardRedlines(text: string, allRunReceipts: readonly ReceiptSnapshot[]): boolean {
  if (violatesRedline2Authority(text)) return true;

  const knownResources = new Set<string>();
  let hasAvailableMetric = false;
  let hasStaleMetric = false;
  const availableMetricIds = new Set<string>();
  const staleMetricIds = new Set<string>();
  const retestReceipts: RetestReceiptSnapshot[] = [];
  for (const r of allRunReceipts) {
    for (const rk of r.resourceKeys) knownResources.add(rk);
    if (r.hasAvailableMetric) hasAvailableMetric = true;
    if (r.hasStaleMetric) hasStaleMetric = true;
    for (const id of r.availableMetricIds) availableMetricIds.add(id);
    for (const id of r.staleMetricIds) staleMetricIds.add(id);
    if (r.retestReceipt) retestReceipts.push(r.retestReceipt);
  }
  const staleOnlyMetricIds = [...staleMetricIds].filter(id => !availableMetricIds.has(id));

  // Redline 1: forbid fabricated explicit resource IDs when receipts declare resource scopes.
  if (knownResources.size > 0) {
    for (const m of extractResourceMentions(text)) {
      if (!knownResources.has(m.ref)) return true;
    }
  }

  for (const sentence of text.split(CLAUSE_SPLIT).map(s => s.trim()).filter(Boolean)) {
    const sentenceRes = extractResourceMentions(sentence);
    const sentenceDisclosesStale = STALE_DISCLOSURE_RE.test(sentence);
    let cursor = 0;

    for (const clause of sentence.split(SUB_CLAUSE_SPLIT).map(c => c.trim()).filter(Boolean)) {
      const foundIdx = sentence.indexOf(clause, cursor);
      const clauseOffset = foundIdx >= 0 ? foundIdx : cursor;
      cursor = clauseOffset + clause.length;
      const clauseIsRetest = RETEST_CONTEXT_RE.test(clause) || RETEST_CONTEXT_RE.test(sentence);

      // Split atomic conjunct sub-clauses once and enforce Redlines 3a, 3b, 3c per atomic sub-clause.
      const isAlertClause = /(?:告警|alert)/i.test(clause)
        || (/(?:告警|alert)/i.test(sentence) && !/(?:discovery|指标|metric|会话|session|事务|transaction)/i.test(clause));
      let subCursor = 0;
      for (const sub of clause.split(CONJUNCT_SPLIT).map(s => s.trim()).filter(Boolean)) {
        const foundSub = clause.indexOf(sub, subCursor);
        const subOff = foundSub >= 0 ? foundSub : subCursor;
        subCursor = subOff + sub.length;

        // Redline 3a: Alerts anti-masking (firing / partial / truncated / total=null / missing resource)
        for (const m of sub.matchAll(/(?:(?:无|没有|未触发|未发现|未见|暂无)(?:任何)?(?:已确认(?:的)?)?(?:活跃|活动)?告警(?!\s*(?:历史|记录|规则|阈值|定义|配置|恢复|关闭|事件|时间|信息|证据|数据|详情|策略|评估|来源|中心))|\balerts\s*(?:为空|=\s*\[\s*\])|\bactive_alerts\s*(?:=|为|是|:|：)\s*0\b|(?:已确认(?:的)?)?(?:活跃|活动)?告警\s*(?:总数|总计|数量|数)?\s*(?:为|是|:|：|=|仅(?:有)?|共(?:有)?)?\s*0(?:\s*条)?(?!\d|[:/-])|(?<!返回\s*)(?:仅(?:有)?|共(?:有)?|存在|有|触发|中心|当前)?\s*(?<![\d.:-])0\s*条?(?:已确认(?:的)?)?(?:活跃|活动)?告警)/gi)) {
          const idx = m.index ?? 0;
          const before = sub.slice(0, idx);
          if (/返回(?:了)?\s*$/.test(before) || hasNegationPrefix(before) || ANTI_CONFLATION_RE.test(before)) continue;
          if (clauseIsRetest && retestReceipts.some(rr => rr.activeAlerts === 0)) continue;
          const { snapshots, missingRef } = selectAlertsForClause(clause, subOff + idx, allRunReceipts, sentenceRes, clauseOffset, knownResources);
          if (missingRef || snapshots.length === 0 || snapshots.some(a => a.partial || a.truncated || a.exactTotal !== 0 || a.hasFiring)) return true;
        }
        for (const m of sub.matchAll(/(?:返回\s*0\s*条(?:已确认(?:的)?)?(?:活跃|活动)?告警)/gi)) {
          const idx = m.index ?? 0;
          if (hasNegationPrefix(sub.slice(0, idx))) continue;
          const { snapshots, missingRef } = selectAlertsForClause(clause, subOff + idx, allRunReceipts, sentenceRes, clauseOffset, knownResources);
          if (missingRef || snapshots.length === 0 || snapshots.some(a => a.hasFiring || a.returnedCount !== 0)) return true;
        }
        // Forbid asserting an exact alert total (`告警总数/数为 N` / `total=N` in alert context) when receipt is partial/truncated/total=null.
        for (const m of sub.matchAll(/(?:(?:已确认(?:的)?)?(?:活跃|活动)?告警(?:总数|总计|数量|数)\s*(?:为|是|:|：|=)\s*(\d+)|\btotal\s*(?:=|为|是|:|：)\s*(\d+)\b)/gi)) {
          if (m[2] !== undefined && !isAlertClause) continue;
          const idx = m.index ?? 0;
          if (hasNegationPrefix(sub.slice(0, idx))) continue;
          const val = Number(m[1] ?? m[2]);
          const { snapshots, missingRef } = selectAlertsForClause(clause, subOff + idx, allRunReceipts, sentenceRes, clauseOffset, knownResources);
          if (missingRef || snapshots.length === 0) return true;
          if (snapshots.some(a => a.partial || a.truncated || a.exactTotal === null)) return true;
          if (val === 0 && snapshots.some(a => a.hasFiring || a.exactTotal !== 0)) return true;
        }

        // Redline 3b: MySQL activity anti-masking (lock_wait_chains / sessions / active_transactions + degraded / missing resource)
        const isCatalogGap = /(?:指标|目录|定义|规则|阈值|监控项)/.test(sub) && !/(?:现场|当前|快照|数据库|实例|锁等待图|lock_wait_chains)/.test(sub);

        if (!isCatalogGap) {
          const lockZeroRe = /(?:(?:无|没有|未观测到|未发现|未见|暂无)(?:任何)?(?:行锁|锁等待|锁阻塞|等待边|锁等待链|等待事务)(?!\s*(?:\/|历史|快照|指标|定义|规则|阈值|证据|数据|信息|监控|日志|采样|查询|采集|能力|状态|记录))|锁等待图(?:为空|为\s*空)|lock_wait_chains(?:\.edges|\s*的\s*edges(?:\s*(?:和|与)\s*root_blockers)?)?\s*(?:均)?(?:为空|为\s*空|=\s*\[\s*\])|(?:(?<![\d.:-])0\s*条(?:等待边|等待链|阻塞关系|阻塞链|锁等待链|等待关系)|(?:等待边|等待链|阻塞关系|阻塞链|锁等待链|等待关系)(?:数|总数|数量)?\s*(?:为|是|:|：|=|仅(?:有)?|共(?:有)?)?\s*(?<![\d.:-])0(?:\s*条)?(?!\d|[:/-])))/i;
          const lm = lockZeroRe.exec(sub);
          if (lm) {
            const before = sub.slice(0, lm.index);
            if (!hasNegationPrefix(before) && !ANTI_CONFLATION_RE.test(before)) {
              const { snapshots, missingRef } = selectActivityForClause(clause, subOff + lm.index, allRunReceipts, sentenceRes, clauseOffset);
              if (missingRef || snapshots.length === 0 || snapshots.some(s => s.lockGraphDegraded || s.hasActiveLockWait || s.waitEdgesCount !== 0)) return true;
            }
          }
          const waiterZeroRe = /(?:(?:等待|被阻塞|锁等待)(?:事务|会话|请求|连接|线程|者)(?:数|总数|数量)?\s*(?:为|是|:|：|=|仅(?:有)?|共(?:有)?)?\s*(?<![\d.:-])0(?:\s*(?:个|名))?(?!\d|[:/-])|(?<![\d.:-])0\s*(?:个|名)?\s*(?:等待|被阻塞|锁等待)(?:事务|会话|请求)?|\bwaiting_transactions\s*(?:=|为|是|:|：)\s*0\b)/i;
          const wm = waiterZeroRe.exec(sub);
          if (wm) {
            const before = sub.slice(0, wm.index);
            if (!hasNegationPrefix(before) && !ANTI_CONFLATION_RE.test(before)) {
              const retestOk = clauseIsRetest && retestReceipts.some(rr => rr.waitingTransactions === 0);
              if (!retestOk) {
                const { snapshots, missingRef } = selectActivityForClause(clause, subOff + wm.index, allRunReceipts, sentenceRes, clauseOffset);
                if (missingRef || snapshots.length === 0 || snapshots.some(s => s.lockGraphDegraded || s.hasActiveLockWait || s.waitersCount !== 0)) return true;
              }
            }
          }
        }

        // Sessions zero/empty masking
        const sessZeroRe = /(?:(?:无|没有|暂无)(?:任何)?\s*(Sleep|Query|INACTIVE|ACTIVE|idle|空闲|活跃)?\s*会话(?!\s*(?:\/|历史|快照|记录|指标|状态|数据|信息|证据|监控|采样|日志|配置|详情|明细|或|、|和|与))|\bsession_states\s*(?:为空|=\s*\[\s*\])|(Sleep|Query|INACTIVE|ACTIVE|idle|空闲|活跃)?\s*会话(?:总数|总计|数|数量)\s*(?:为|是|:|：|=|共(?:有)?)?\s*(?<![\d.:-])0(?:\s*个)?(?!\d|[:/-])|\b(queryCount|sleepCount|sessionsTotal)\s*(?:=|为|是|:|：)\s*0\b|(?:共(?:有)?|仅(?:有)?|当前|现场)\s*(?<![\d.:-])0\s*个\s*(Sleep|Query|INACTIVE|ACTIVE|idle|空闲|活跃)?\s*会话)/i;
        const sm = sessZeroRe.exec(sub);
        if (sm) {
          const before = sub.slice(0, sm.index);
          if (!hasNegationPrefix(before) && !ANTI_CONFLATION_RE.test(before) && !/非\s*Sleep/i.test(before)) {
            const { snapshots, missingRef } = selectActivityForClause(clause, subOff + sm.index, allRunReceipts, sentenceRes, clauseOffset);
            if (missingRef || snapshots.length === 0 || snapshots.some(s => s.sessionsDegraded)) return true;
            const rawCmd = (sm[1] ?? sm[2] ?? sm[3] ?? sm[4] ?? '').toLowerCase();
            const isSleep = rawCmd === 'sleep' || rawCmd === 'idle' || rawCmd === 'inactive' || rawCmd === '空闲' || rawCmd === 'sleepcount';
            const isQuery = rawCmd === 'query' || rawCmd === 'active' || rawCmd === '活跃' || rawCmd === 'querycount';
            if (snapshots.some(s => isSleep ? s.sleepCount !== 0 : (isQuery ? s.queryCount !== 0 : s.sessionsTotal !== 0))) return true;
          }
        }

        // Active transactions zero/empty masking
        const trxZeroRe = /(?:(?:无|没有|未见|未发现|暂无)(?:任何)?(?:活动|活跃|InnoDB)\s*事务(?!\s*(?:\/|历史|快照|记录|指标|定义|规则|数据|信息|证据|监控|日志|或|、|和|与))|\bactive_transactions\s*(?:为空|=\s*\[\s*\])|(?:活动|活跃|InnoDB\s*)事务(?:总数|总计|数|数量)?\s*(?:为|是|:|：|=|共(?:有)?)?\s*(?<![\d.:-])0(?:\s*个)?(?!\d|[:/-])|(?:共(?:有)?|仅(?:有)?|当前|现场)\s*(?<![\d.:-])0\s*个\s*(?:活动|活跃|InnoDB)\s*事务)/i;
        const tm = trxZeroRe.exec(sub);
        if (tm) {
          const before = sub.slice(0, tm.index);
          if (!hasNegationPrefix(before) && !ANTI_CONFLATION_RE.test(before)) {
            const { snapshots, missingRef } = selectActivityForClause(clause, subOff + tm.index, allRunReceipts, sentenceRes, clauseOffset);
            if (missingRef || snapshots.length === 0 || snapshots.some(s => s.activeTrxDegraded || s.activeTrxCount !== 0)) return true;
          }
        }

        // Redline 3c: Stale metric anti-masking (per atomic sub-clause; allow honest last-success + stale disclosure)
        if (hasStaleMetric) {
          const lowerSub = sub.toLowerCase();
          const mentionsStaleOnlyId = staleOnlyMetricIds.some(id => lowerSub.includes(id));
          const availClaim = /(?:\bstatus\s*(?:=|为|是|:|：)\s*['"]?available['"]?|状态(?:为|是)\s*available|(?:实时)?指标(?:状态)?(?:为|是)?\s*(?:正常|可用|有效|在线|新鲜)|采集(?:状态)?(?:为|是)?正常)/i.exec(sub);
          if (availClaim && !hasNegationPrefix(sub.slice(0, availClaim.index))) {
            if (!hasAvailableMetric || mentionsStaleOnlyId) return true;
          }
          // Naming a stale-only metric with a numeric value without disclosing stale/expired status in the sentence masks staleness.
          if (mentionsStaleOnlyId && /\d/.test(sub) && !sentenceDisclosesStale) {
            return true;
          }
        }
      }
    }
  }

  return false;
}
