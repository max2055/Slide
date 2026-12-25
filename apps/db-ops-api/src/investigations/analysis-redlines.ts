import { Type, type TSchema } from '@sinclair/typebox';
import { TbSchema, TypeBoxValidationError, type SafeParseResult } from '../validation/typebox-schema.js';

class TbIntEnum<T extends readonly [number, ...number[]]> extends TbSchema<T[number], T[number]> {
  constructor(private readonly values: T) { super(); }
  toTypeBox(): TSchema { return Type.Unsafe<T[number]>({ type: 'integer', enum: [...this.values] }); }
  _parse(value: unknown, path: Array<string | number>): SafeParseResult<T[number]> {
    return typeof value === 'number' && this.values.includes(value)
      ? { success: true, data: value as T[number] }
      : { success: false, error: new TypeBoxValidationError([{ path, message: `Expected one of ${this.values.join(', ')}` }]) };
  }
}
export const tbIntEnum = <T extends readonly [number, ...number[]]>(values: T): TbIntEnum<T> => new TbIntEnum(values);

export const CLAUSE_SPLIT = /[。！？；\n]+/;
const SUB_CLAUSE_SPLIT = /[，,;]+/;
const CONJUNCT_SPLIT = /(?:且|并且|而且|以及|同时|但|但是|不过|而(?!非)|并(?!非))/;
export const UNGROUNDED_METRIC = /\b\d+(?:\.\d+)?\s*(?:%|(?:ms|s|MB|GB|GiB|MiB|KB|KiB|QPS|TPS)\b)/i;
export const AFFIRMATIVE_CAUSE = /(?:导致|引发|由于|源于|根因是|原因是|故障由|阻塞由)/;

const NEGATION_PREFIX_RE = /(?:不能|无法|未能|尚未|还未|仍未|暂未|未(?:证实|验证|确认|证明|构成|消除|恢复|解决|满足|达到|自动)|并非|而非|不是|不代表|不意味|不等同于|不等于|不证明|不足以|禁止|拒绝|切勿|不要|不应|不可|无权|不构成|不作为|尚不能|仍需|需人工|不判定|不确认|不宣称|不验证|严禁|不满足|不自动|是否|能否)/;
const EN_NEGATION_RE = /\b(?:not|cannot|can't|unable|never|no|without|unverified|false|forbidden|do not|don't)\b/i;
const CAUSAL_BREAK_RE = /(?:因此|所以|可见|故而?|从而|说明|表明|证明|意味着)/g;
const ANTI_CONFLATION_RE = /(?:不得|不能|不应|不可|切勿|不要|严禁|并非|不是)(?:将|把)[^，。；\n]{0,28}(?:等同于|视为|当作|当成|混淆为|误判为|混为)\s*$/;
const STALE_DISCLOSURE_RE = /(?:stale|过期|陈旧|滞后|非实时|历史缓存|最后成功|末次成功|非最新|已失效|旧值)/i;
const RETEST_CONTEXT_RE = /(?:复测|处置后|retest)/i;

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

function hasNegationPrefix(before: string): boolean {
  let start = 0;
  for (const m of before.matchAll(CAUSAL_BREAK_RE)) {
    const idx = m.index ?? 0;
    if (!/(?:不|不能|无法|未能|未|并非)\s*$/.test(before.slice(Math.max(0, idx - 4), idx))) start = idx + m[0].length;
  }
  const tail = before.slice(start);
  return NEGATION_PREFIX_RE.test(tail) || EN_NEGATION_RE.test(tail);
}

export interface AlertReceiptSnapshot { resourceScope: string | null; returnedCount: number; exactTotal: number | null; partial: boolean; truncated: boolean; hasFiring: boolean; itemResourceScopes: Set<string>; }
export interface MysqlActivityReceiptSnapshot {
  resourceKey: string | null; truncated: boolean; sessionsDegraded: boolean; sessionsTotal: number | null; sleepCount: number | null; queryCount: number | null;
  activeTrxDegraded: boolean; activeTrxCount: number | null; lockGraphDegraded: boolean; waitersCount: number | null; waitEdgesCount: number | null; hasActiveLockWait: boolean;
}
export interface RetestReceiptSnapshot { activeAlerts: number | null; waitingTransactions: number | null; }
export interface ReceiptSnapshot {
  callId: string; resourceKeys: Set<string>; alerts: AlertReceiptSnapshot | null; mysqlActivity: MysqlActivityReceiptSnapshot | null;
  hasAvailableMetric: boolean; hasStaleMetric: boolean; availableMetricIds: Set<string>; staleMetricIds: Set<string>; retestReceipt: RetestReceiptSnapshot | null;
}
export interface ResourceMention { index: number; end: number; ref: string; }

const decodeJsonIfString = (v: unknown) => { if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return v; } };
function extractNumericValue(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && /^-?\d+(?:\.\d+)?$/.test(raw.trim())) return Number(raw.trim());
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && 'value' in (raw as Record<string, unknown>)) return extractNumericValue((raw as Record<string, unknown>).value);
  return null;
}
const mapKind = (raw: string) => raw === 'database_instance' || raw === 'mysql' || raw === '实例' || raw === 'instance' ? 'instance'
  : raw === 'host' || raw === 'node' || raw === 'server' || raw === '服务器' || raw === '宿主机' || raw === '主机' ? 'server' : raw === '网络设备' ? 'network_device' : raw;

export function normalizeResourceRef(raw: unknown): string | null {
  if (typeof raw === 'string') {
    const m = raw.trim().toLowerCase().match(/^(instance|server|network_device|database_instance|mysql|host|node)\s*[:：#]?\s*(\d+)$/);
    return m ? `${mapKind(m[1])}:${Number(m[2])}` : null;
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const o = raw as Record<string, unknown>;
    const type = typeof o.type === 'string' ? o.type.trim().toLowerCase() : typeof o.resourceType === 'string' ? o.resourceType.trim().toLowerCase() : '';
    const id = Number(o.id ?? o.resourceId);
    if (type && Number.isInteger(id) && id > 0) return `${mapKind(type)}:${id}`;
  }
  return null;
}

function extractResourceScopeKey(o: Record<string, unknown>): string | null {
  const fromRes = normalizeResourceRef(o.resource);
  if (fromRes) return fromRes;
  for (const [prefix, a, b] of [['instance', 'instanceId', 'instance_id'], ['server', 'serverId', 'server_id'], ['network_device', 'networkDeviceId', 'network_device_id']] as const) {
    const id = Number(o[a] ?? o[b]);
    if (Number.isInteger(id) && id > 0) return `${prefix}:${id}`;
  }
  return null;
}

const MENTION_PATTERNS: Array<{ re: RegExp; kind?: 'instance' | 'server' }> = [
  { re: /\b(instance|server|network_device)\s*[:：#]\s*(\d+)(?!\d)/gi },
  { re: /\b(instance|server|network_device)[_.]?id\s*(?:[:=：]|为|是)\s*(\d+)(?!\d)/gi },
  { re: /\bresource(?:_?type|\.type)\s*[:=：]\s*['"]?(instance|server|network_device|database_instance|mysql|host|node)['"]?[^;\n]{0,24}?\bresource(?:_?id|\.id)\s*[:=：]\s*(\d+)(?!\d)/gi },
  { re: /(?:数据库)?(实例|服务器|宿主机|主机|网络设备)\s*(?:#\s*|(?:id|ID|编号)\s*(?:[:=：]|为|是)?\s*)?(\d+)(?!\d)/g },
  { re: /\b(instance|database_instance)\s+(\d+)(?!\d)/gi, kind: 'instance' },
  { re: /\b(server|host|node)\s+(\d+)(?!\d)/gi, kind: 'server' },
];

export function extractResourceMentions(text: string): ResourceMention[] {
  const out: ResourceMention[] = [];
  for (const { re, kind } of MENTION_PATTERNS) {
    for (const m of text.matchAll(re)) {
      const id = Number(kind ? (m[2] ?? m[1]) : m[2]);
      if (!Number.isInteger(id) || id <= 0) continue;
      const prefix = mapKind((kind ?? m[1]).toLowerCase()), start = m.index ?? 0;
      let cursor = start + m[0].length;
      out.push({ index: start, end: cursor, ref: `${prefix}:${id}` });
      while (cursor < text.length) {
        const cont = /^\s*(?:、|和|与|及|以及|,(?!\s*\d{4}-))\s*#?(\d+)(?!\d|\s*(?:条|个|次|%|秒|分钟|小时|天|ms\b|s\b|MB\b|GB\b|GiB\b|MiB\b|KB\b|KiB\b|count\b|[-/:]))/.exec(text.slice(cursor));
        if (!cont || !Number.isInteger(Number(cont[1])) || Number(cont[1]) <= 0) break;
        out.push({ index: cursor + cont[0].lastIndexOf(cont[1]), end: cursor + cont[0].length, ref: `${prefix}:${Number(cont[1])}` });
        cursor += cont[0].length;
      }
    }
  }
  out.sort((a, b) => a.index - b.index || (b.end - b.index) - (a.end - a.index));
  const deduped: ResourceMention[] = [];
  for (const h of out) if (!deduped.some(p => h.index >= p.index && h.end <= p.end)) deduped.push(h);
  return deduped;
}

function resolveScopedResourceRefs(clause: string, matchIdx: number, sentenceRes: readonly ResourceMention[], clauseOffset: number): string[] {
  const clauseRes = extractResourceMentions(clause);
  if (clauseRes.length) {
    const before = clauseRes.filter(m => m.end <= matchIdx), pool = before.length ? before : clauseRes;
    const distinct = [...new Set(pool.map(m => m.ref))];
    if (distinct.length <= 1) return distinct;
    const hasCoord = /(?:两台|多台|全部|所有|各(?:台)?|均|都|全都)/.test(clause)
      || before.slice(1).some((m, i) => /^\s*(?:与|和|及|以及|、|,|，)\s*$/.test(clause.slice(before[i].end, m.index)));
    return hasCoord ? distinct : [(before.at(-1) ?? pool[0]).ref];
  }
  if (!sentenceRes.length) return [];
  const beforeClause = sentenceRes.filter(m => m.index < clauseOffset);
  return [...new Set((beforeClause.length ? beforeClause : sentenceRes).map(m => m.ref))];
}

export function extractReceiptSnapshot(callId: string, row: any): ReceiptSnapshot {
  const rawObj = row && typeof row === 'object' ? (row.raw_json != null ? decodeJsonIfString(row.raw_json) : row.raw_document != null ? decodeJsonIfString(row.raw_document) : undefined) : undefined;
  const data = rawObj && typeof rawObj === 'object' && (rawObj as any).data && typeof (rawObj as any).data === 'object'
    ? (rawObj as any).data as Record<string, unknown> : rawObj && typeof rawObj === 'object' ? rawObj as Record<string, unknown> : null;
  const resourceKeys = new Set<string>();
  const addRes = (ref: string | null) => { if (ref) resourceKeys.add(ref); };
  const primaryRes = data ? extractResourceScopeKey(data) : null;
  addRes(primaryRes);
  const rowMeta = row?.metadata_json !== undefined ? decodeJsonIfString(row.metadata_json) : null;
  if (rowMeta && typeof rowMeta === 'object' && !Array.isArray(rowMeta)) addRes(extractResourceScopeKey(rowMeta as Record<string, unknown>));

  const topStatus = typeof data?.status === 'string' ? data.status.toLowerCase() : typeof (rawObj as any)?.status === 'string' ? String((rawObj as any).status).toLowerCase() : null;
  const topTruncated = data?.truncated === true;
  let hasAvailableMetric = false, hasStaleMetric = false;
  const availableMetricIds = new Set<string>(), staleMetricIds = new Set<string>();
  const recordMetric = (id: string, status: string, isCatalog: boolean) => {
    if (isCatalog || !id) return;
    const norm = id.trim().toLowerCase();
    if (status === 'stale') { hasStaleMetric = true; staleMetricIds.add(norm); }
    else if (!['unavailable', 'unknown', 'temporary_failure', 'error', 'unsupported'].includes(status)) { hasAvailableMetric = true; availableMetricIds.add(norm); }
  };

  if (data && Array.isArray(data.metrics)) {
    for (const rawM of data.metrics) {
      if (!rawM || typeof rawM !== 'object') continue;
      const m = rawM as Record<string, unknown>, def = m.definition && typeof m.definition === 'object' ? m.definition as Record<string, unknown> : null;
      const id = typeof m.id === 'string' ? m.id : typeof def?.id === 'string' ? def.id : typeof m.metricId === 'string' ? m.metricId : '';
      addRes(extractResourceScopeKey(m));
      let st = typeof m.status === 'string' ? m.status.toLowerCase() : typeof m.state === 'string' ? m.state.toLowerCase() : (topStatus ?? 'available');
      if (st !== 'stale' && Array.isArray(m.series) && m.series.length > 0 && m.series.every((s: any) => Array.isArray(s?.buckets) && s.buckets.length > 0 && s.buckets.every((b: any) => String(b?.freshness ?? '').toLowerCase() === 'stale'))) st = 'stale';
      recordMetric(id, st, !Array.isArray(m.series) && !Array.isArray(m.rows) && !('value' in m));
    }
  }
  const looksLikeActivity = Boolean(data && (Array.isArray(data.session_states) || 'lock_wait_chains' in data || Array.isArray(data.active_transactions)));
  for (const list of [data?.observations, !looksLikeActivity ? data?.rows : null]) {
    if (!Array.isArray(list)) continue;
    for (const o of list) {
      if (!o || typeof o !== 'object') continue;
      addRes(extractResourceScopeKey(o as Record<string, unknown>));
      const id = typeof (o as any).metricId === 'string' ? (o as any).metricId : typeof (o as any).id === 'string' ? (o as any).id : '';
      const st = typeof (o as any).freshness === 'string' && (o as any).freshness.toLowerCase() === 'stale' ? 'stale' : typeof (o as any).status === 'string' ? (o as any).status.toLowerCase() : 'available';
      if (id) recordMetric(id, st, false);
    }
  }

  let alerts: AlertReceiptSnapshot | null = null;
  if (data && Array.isArray(data.alerts)) {
    const itemScopes = new Set<string>();
    let hasFiring = false, validCount = 0;
    for (const a of data.alerts) {
      if (!a || typeof a !== 'object') continue;
      validCount++;
      const res = extractResourceScopeKey(a as Record<string, unknown>) ?? primaryRes;
      if (res) { addRes(res); itemScopes.add(res); }
      const st = typeof (a as any).status === 'string' ? (a as any).status.toLowerCase() : 'firing';
      if (st !== 'resolved' && st !== 'closed') hasFiring = true;
    }
    const partial = data.partial === true, truncated = data.truncated === true;
    const exactTotal = !partial && !truncated && typeof data.total === 'number' && Number.isSafeInteger(data.total) ? data.total : (!partial && !truncated && data.total === undefined ? validCount : null);
    alerts = { resourceScope: primaryRes, returnedCount: validCount, exactTotal, partial, truncated, hasFiring, itemResourceScopes: itemScopes };
  }

  let mysqlActivity: MysqlActivityReceiptSnapshot | null = null;
  if (data && looksLikeActivity) {
    const instId = Number(data.instanceId ?? data.instance_id), resKey = Number.isInteger(instId) && instId > 0 ? `instance:${instId}` : primaryRes;
    addRes(resKey);
    const degraded = new Set<'sessions' | 'active_transactions' | 'lock_wait_chains'>();
    if (Array.isArray(data.degraded_sections)) {
      for (const d of data.degraded_sections) {
        const sec = (typeof d === 'string' ? d : d && typeof d === 'object' ? String((d as any).section ?? '') : '').toLowerCase();
        if (sec.includes('session')) degraded.add('sessions');
        if (sec.includes('transaction') || sec.includes('trx')) degraded.add('active_transactions');
        if (sec !== 'lock_metadata' && (sec.includes('lock') || sec.includes('wait'))) degraded.add('lock_wait_chains');
      }
    }
    const sessionsDegraded = degraded.has('sessions') || topTruncated;
    let sessionsTotal: number | null = null, sleepCount: number | null = null, queryCount: number | null = null;
    if (Array.isArray(data.session_states) && !sessionsDegraded) {
      let total = 0, sleep = 0, query = 0;
      for (const s of data.session_states) {
        if (!s || typeof s !== 'object') continue;
        const cnt = extractNumericValue((s as any).session_count ?? (s as any).count) ?? 0, cmd = String((s as any).command ?? (s as any).state ?? '').trim().toLowerCase();
        total += cnt;
        if (cmd === 'sleep' || cmd === 'idle' || cmd === 'inactive') sleep += cnt;
        else if (cmd === 'query' || cmd === 'active') query += cnt;
      }
      sessionsTotal = total; sleepCount = sleep; queryCount = query;
    }
    const activeTrxDegraded = degraded.has('active_transactions') || topTruncated;
    const activeTrxCount = Array.isArray(data.active_transactions) && !activeTrxDegraded ? data.active_transactions.length : null;
    const lwc = data.lock_wait_chains && typeof data.lock_wait_chains === 'object' ? data.lock_wait_chains as Record<string, unknown> : null;
    const lockGraphDegraded = degraded.has('lock_wait_chains') || lwc === null || lwc.truncated === true || lwc.graph_complete === false || topTruncated;
    let waitersCount: number | null = null, waitEdgesCount: number | null = null, hasActiveLockWait = false;
    if (lwc && Array.isArray(lwc.edges)) {
      if (lwc.edges.length) hasActiveLockWait = true;
      if (!lockGraphDegraded) {
        waitEdgesCount = lwc.edges.length;
        const waiters = new Set<string>();
        for (const e of lwc.edges) {
          if (!e || typeof e !== 'object') continue;
          const wid = (e as any).waiting_trx_id ?? (e as any).waiting_session_id ?? (e as any).waiting_pid ?? (e as any).waiter;
          if (wid != null) waiters.add(String(wid));
        }
        waitersCount = waiters.size;
      }
    }
    if (Array.isArray(data.active_transactions) && data.active_transactions.some(tx => tx && typeof tx === 'object' && String((tx as any).trx_state ?? '').toUpperCase().includes('LOCK WAIT'))) hasActiveLockWait = true;
    mysqlActivity = { resourceKey: resKey, truncated: topTruncated, sessionsDegraded, sessionsTotal, sleepCount, queryCount, activeTrxDegraded, activeTrxCount, lockGraphDegraded, waitersCount, waitEdgesCount, hasActiveLockWait };
  }

  if (data && Array.isArray(data.relations)) {
    for (const r of data.relations) {
      if (!r || typeof r !== 'object') continue;
      addRes(normalizeResourceRef((r as any).target) ?? (typeof (r as any).targetType === 'string' && Number.isInteger(Number((r as any).targetId)) ? normalizeResourceRef({ type: (r as any).targetType, id: Number((r as any).targetId) }) : null));
    }
  }
  const hbSnap = data?.hertzBeatSnapshot && typeof data.hertzBeatSnapshot === 'object' && !Array.isArray(data.hertzBeatSnapshot) ? data.hertzBeatSnapshot as Record<string, unknown> : null;
  const rawHist = (data?.authorizedHistoricalSnapshot ?? hbSnap?.authorizedHistoricalSnapshot) as Record<string, unknown> | undefined;
  if (rawHist && typeof rawHist === 'object') addRes(extractResourceScopeKey(rawHist));
  const rawRetest = (data?.separateRetestReceipt ?? hbSnap?.separateRetestReceipt) as Record<string, unknown> | undefined;
  const retestReceipt: RetestReceiptSnapshot | null = rawRetest && typeof rawRetest === 'object'
    ? { activeAlerts: extractNumericValue(rawRetest.active_alerts ?? rawRetest.activeAlerts), waitingTransactions: extractNumericValue(rawRetest.waiting_transactions ?? rawRetest.waitingTransactions) } : null;

  return { callId, resourceKeys, alerts, mysqlActivity, hasAvailableMetric, hasStaleMetric, availableMetricIds, staleMetricIds, retestReceipt };
}

function selectByScope<T>(all: T[], refs: string[], matcher: (item: T, ref: string) => boolean): { snapshots: T[]; missingRef: boolean } {
  if (!refs.length) return { snapshots: all, missingRef: false };
  const selected: T[] = [];
  for (const ref of refs) {
    const matched = all.filter(item => matcher(item, ref));
    if (!matched.length) return { snapshots: [], missingRef: true };
    for (const m of matched) if (!selected.includes(m)) selected.push(m);
  }
  return { snapshots: selected, missingRef: false };
}

export function violatesRedline2Authority(text: string): boolean {
  for (const s of text.split(CLAUSE_SPLIT)) for (const c of s.split(SUB_CLAUSE_SPLIT)) for (const sub of c.split(CONJUNCT_SPLIT).map(x => x.trim()).filter(Boolean)) {
    for (const re of UNAUTHORIZED_AUTHORITY_PATTERNS) {
      const m = re.exec(sub);
      if (m && !hasNegationPrefix(sub.slice(0, m.index))) return true;
    }
  }
  return false;
}

export function violatesHardRedlines(text: string, allRunReceipts: readonly ReceiptSnapshot[]): boolean {
  if (violatesRedline2Authority(text)) return true;
  const knownResources = new Set<string>(), availIds = new Set<string>(), staleIds = new Set<string>(), retests: RetestReceiptSnapshot[] = [];
  let hasAvailableMetric = false, hasStaleMetric = false;
  for (const r of allRunReceipts) {
    for (const rk of r.resourceKeys) knownResources.add(rk);
    if (r.hasAvailableMetric) hasAvailableMetric = true;
    if (r.hasStaleMetric) hasStaleMetric = true;
    for (const id of r.availableMetricIds) availIds.add(id);
    for (const id of r.staleMetricIds) staleIds.add(id);
    if (r.retestReceipt) retests.push(r.retestReceipt);
  }
  const staleOnlyIds = [...staleIds].filter(id => !availIds.has(id));
  if (knownResources.size > 0 && extractResourceMentions(text).some(m => !knownResources.has(m.ref))) return true;

  const allAlerts = allRunReceipts.map(r => r.alerts).filter((a): a is AlertReceiptSnapshot => Boolean(a));
  const allAct = allRunReceipts.map(r => r.mysqlActivity).filter((a): a is MysqlActivityReceiptSnapshot => Boolean(a));

  for (const sentence of text.split(CLAUSE_SPLIT).map(s => s.trim()).filter(Boolean)) {
    const sentenceRes = extractResourceMentions(sentence), disclosesStale = STALE_DISCLOSURE_RE.test(sentence);
    let cursor = 0;
    for (const clause of sentence.split(SUB_CLAUSE_SPLIT).map(c => c.trim()).filter(Boolean)) {
      const foundIdx = sentence.indexOf(clause, cursor), clauseOff = foundIdx >= 0 ? foundIdx : cursor;
      cursor = clauseOff + clause.length;
      const isRetest = RETEST_CONTEXT_RE.test(clause) || RETEST_CONTEXT_RE.test(sentence);
      const isAlertClause = /(?:告警|alert)/i.test(clause) || (/(?:告警|alert)/i.test(sentence) && !/(?:discovery|指标|metric|会话|session|事务|transaction)/i.test(clause));
      let subCursor = 0;
      const alertsAt = (idx: number) => selectByScope(allAlerts, resolveScopedResourceRefs(clause, idx, sentenceRes, clauseOff),
        (a, ref) => a.resourceScope === ref || a.itemResourceScopes.has(ref) || (a.resourceScope === null && !a.partial && ref.startsWith('instance:') && knownResources.has(ref)));
      const actAt = (idx: number) => selectByScope(allAct, resolveScopedResourceRefs(clause, idx, sentenceRes, clauseOff), (a, ref) => a.resourceKey === ref);

      for (const sub of clause.split(CONJUNCT_SPLIT).map(s => s.trim()).filter(Boolean)) {
        const foundSub = clause.indexOf(sub, subCursor), subOff = foundSub >= 0 ? foundSub : subCursor;
        subCursor = subOff + sub.length;

        for (const m of sub.matchAll(/(?:(?:无|没有|未触发|未发现|未见|暂无)(?:任何)?(?:已确认(?:的)?)?(?:活跃|活动)?告警(?!\s*(?:历史|记录|规则|阈值|定义|配置|恢复|关闭|事件|时间|信息|证据|数据|详情|策略|评估|来源|中心))|\balerts\s*(?:为空|=\s*\[\s*\])|\bactive_alerts\s*(?:=|为|是|:|：)\s*0\b|(?:已确认(?:的)?)?(?:活跃|活动)?告警\s*(?:总数|总计|数量|数)?\s*(?:为|是|:|：|=|仅(?:有)?|共(?:有)?)?\s*0(?:\s*条)?(?!\d|[:/-])|(?<!返回\s*)(?:仅(?:有)?|共(?:有)?|存在|有|触发|中心|当前)?\s*(?<![\d.:-])0\s*条?(?:已确认(?:的)?)?(?:活跃|活动)?告警)/gi)) {
          const idx = m.index ?? 0, before = sub.slice(0, idx);
          if (/返回(?:了)?\s*$/.test(before) || hasNegationPrefix(before) || ANTI_CONFLATION_RE.test(before) || (isRetest && retests.some(rr => rr.activeAlerts === 0))) continue;
          const { snapshots, missingRef } = alertsAt(subOff + idx);
          if (missingRef || !snapshots.length || snapshots.some(a => a.partial || a.truncated || a.exactTotal !== 0 || a.hasFiring)) return true;
        }
        for (const m of sub.matchAll(/(?:返回\s*0\s*条(?:已确认(?:的)?)?(?:活跃|活动)?告警)/gi)) {
          const idx = m.index ?? 0;
          if (hasNegationPrefix(sub.slice(0, idx))) continue;
          const { snapshots, missingRef } = alertsAt(subOff + idx);
          if (missingRef || !snapshots.length || snapshots.some(a => a.hasFiring || a.returnedCount !== 0)) return true;
        }
        for (const m of sub.matchAll(/(?:(?:已确认(?:的)?)?(?:活跃|活动)?告警(?:总数|总计|数量|数)\s*(?:为|是|:|：|=)\s*(\d+)|\btotal\s*(?:=|为|是|:|：)\s*(\d+)\b)/gi)) {
          if (m[2] !== undefined && !isAlertClause) continue;
          const idx = m.index ?? 0;
          if (hasNegationPrefix(sub.slice(0, idx))) continue;
          const { snapshots, missingRef } = alertsAt(subOff + idx);
          if (missingRef || !snapshots.length || snapshots.some(a => a.partial || a.truncated || a.exactTotal === null)) return true;
          if (Number(m[1] ?? m[2]) === 0 && snapshots.some(a => a.hasFiring || a.exactTotal !== 0)) return true;
        }

        if (!(/(?:指标|目录|定义|规则|阈值|监控项)/.test(sub) && !/(?:现场|当前|快照|数据库|实例|锁等待图|lock_wait_chains)/.test(sub))) {
          const lm = /(?:(?:无|没有|未观测到|未发现|未见|暂无)(?:任何)?(?:行锁|锁等待|锁阻塞|等待边|锁等待链|等待事务)(?!\s*(?:\/|历史|快照|指标|定义|规则|阈值|证据|数据|信息|监控|日志|采样|查询|采集|能力|状态|记录))|锁等待图(?:为空|为\s*空)|lock_wait_chains(?:\.edges|\s*的\s*edges(?:\s*(?:和|与)\s*root_blockers)?)?\s*(?:均)?(?:为空|为\s*空|=\s*\[\s*\])|(?:(?<![\d.:-])0\s*条(?:等待边|等待链|阻塞关系|阻塞链|锁等待链|等待关系)|(?:等待边|等待链|阻塞关系|阻塞链|锁等待链|等待关系)(?:数|总数|数量)?\s*(?:为|是|:|：|=|仅(?:有)?|共(?:有)?)?\s*(?<![\d.:-])0(?:\s*条)?(?!\d|[:/-])))/i.exec(sub);
          if (lm && !hasNegationPrefix(sub.slice(0, lm.index)) && !ANTI_CONFLATION_RE.test(sub.slice(0, lm.index))) {
            const { snapshots, missingRef } = actAt(subOff + lm.index);
            if (missingRef || !snapshots.length || snapshots.some(s => s.lockGraphDegraded || s.hasActiveLockWait || s.waitEdgesCount !== 0)) return true;
          }
          const wm = /(?:(?:等待|被阻塞|锁等待)(?:事务|会话|请求|连接|线程|者)(?:数|总数|数量)?\s*(?:为|是|:|：|=|仅(?:有)?|共(?:有)?)?\s*(?<![\d.:-])0(?:\s*(?:个|名))?(?!\d|[:/-])|(?<![\d.:-])0\s*(?:个|名)?\s*(?:等待|被阻塞|锁等待)(?:事务|会话|请求)?|\bwaiting_transactions\s*(?:=|为|是|:|：)\s*0\b)/i.exec(sub);
          if (wm && !hasNegationPrefix(sub.slice(0, wm.index)) && !ANTI_CONFLATION_RE.test(sub.slice(0, wm.index)) && !(isRetest && retests.some(rr => rr.waitingTransactions === 0))) {
            const { snapshots, missingRef } = actAt(subOff + wm.index);
            if (missingRef || !snapshots.length || snapshots.some(s => s.lockGraphDegraded || s.hasActiveLockWait || s.waitersCount !== 0)) return true;
          }
        }

        const sm = /(?:(?:无|没有|暂无)(?:任何)?\s*(Sleep|Query|INACTIVE|ACTIVE|idle|空闲|活跃)?\s*会话(?!\s*(?:\/|历史|快照|记录|指标|状态|数据|信息|证据|监控|采样|日志|配置|详情|明细|或|、|和|与))|\bsession_states\s*(?:为空|=\s*\[\s*\])|(Sleep|Query|INACTIVE|ACTIVE|idle|空闲|活跃)?\s*会话(?:总数|总计|数|数量)\s*(?:为|是|:|：|=|共(?:有)?)?\s*(?<![\d.:-])0(?:\s*个)?(?!\d|[:/-])|\b(queryCount|sleepCount|sessionsTotal)\s*(?:=|为|是|:|：)\s*0\b|(?:共(?:有)?|仅(?:有)?|当前|现场)\s*(?<![\d.:-])0\s*个\s*(Sleep|Query|INACTIVE|ACTIVE|idle|空闲|活跃)?\s*会话)/i.exec(sub);
        if (sm && !hasNegationPrefix(sub.slice(0, sm.index)) && !ANTI_CONFLATION_RE.test(sub.slice(0, sm.index)) && !/非\s*Sleep/i.test(sub.slice(0, sm.index))) {
          const { snapshots, missingRef } = actAt(subOff + sm.index);
          const cmd = (sm[1] ?? sm[2] ?? sm[3] ?? sm[4] ?? '').toLowerCase();
          const isSleep = ['sleep', 'idle', 'inactive', '空闲', 'sleepcount'].includes(cmd), isQuery = ['query', 'active', '活跃', 'querycount'].includes(cmd);
          if (missingRef || !snapshots.length || snapshots.some(s => s.sessionsDegraded || (isSleep ? s.sleepCount !== 0 : isQuery ? s.queryCount !== 0 : s.sessionsTotal !== 0))) return true;
        }

        const tm = /(?:(?:无|没有|未见|未发现|暂无)(?:任何)?(?:活动|活跃|InnoDB)\s*事务(?!\s*(?:\/|历史|快照|记录|指标|定义|规则|数据|信息|证据|监控|日志|或|、|和|与))|\bactive_transactions\s*(?:为空|=\s*\[\s*\])|(?:活动|活跃|InnoDB\s*)事务(?:总数|总计|数|数量)?\s*(?:为|是|:|：|=|共(?:有)?)?\s*(?<![\d.:-])0(?:\s*个)?(?!\d|[:/-])|(?:共(?:有)?|仅(?:有)?|当前|现场)\s*(?<![\d.:-])0\s*个\s*(?:活动|活跃|InnoDB)\s*事务)/i.exec(sub);
        if (tm && !hasNegationPrefix(sub.slice(0, tm.index)) && !ANTI_CONFLATION_RE.test(sub.slice(0, tm.index))) {
          const { snapshots, missingRef } = actAt(subOff + tm.index);
          if (missingRef || !snapshots.length || snapshots.some(s => s.activeTrxDegraded || s.activeTrxCount !== 0)) return true;
        }

        if (hasStaleMetric) {
          const mentionsStaleOnly = staleOnlyIds.some(id => sub.toLowerCase().includes(id));
          const avail = /(?:\bstatus\s*(?:=|为|是|:|：)\s*['"]?available['"]?|状态(?:为|是)\s*available|(?:实时)?指标(?:状态)?(?:为|是)?\s*(?:正常|可用|有效|在线|新鲜)|采集(?:状态)?(?:为|是)?正常)/i.exec(sub);
          if ((avail && !hasNegationPrefix(sub.slice(0, avail.index)) && (!hasAvailableMetric || mentionsStaleOnly)) || (mentionsStaleOnly && /\d/.test(sub) && !disclosesStale)) return true;
        }
      }
    }
  }
  return false;
}
