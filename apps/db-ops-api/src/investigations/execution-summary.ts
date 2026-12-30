import { redactSensitiveText } from '../security/log-redaction.js';
import type { InvestigationResult } from './contracts.js';
import { analyzeModelOutput, isZeroEvidenceClarification, type ModelAnalysisRejectionReason } from './model-analysis.js';

const decode = (v: any) => typeof v === 'string' ? JSON.parse(v) : v;
export const rejectedAnalysisCode = 'INVESTIGATION_ANALYSIS_REJECTED';
export const rejectedAnalysisPrefix = '模型最终输出未通过格式或证据引用校验；未发布判断与假设。';
export interface InvestigationStop { stopReason: string; reasonCode: string; source: 'runtime' | 'tool_receipt' | 'checkpoint' | 'legacy'; }

const REJECTION_REASON_LABELS: Record<ModelAnalysisRejectionReason | 'MISSING_FINAL_CONTENT', string> = {
  OVERSIZED: '输出超过大小限制',
  INVALID_JSON: '输出不是合法 JSON',
  SCHEMA_INVALID: '字段结构或长度不符合输出规范',
  UNKNOWN_TOOL_CALL_ID: '引用了不存在、已过期或未授权的工具证据标识',
  EMPTY_CLAIM_BASIS: '存在未绑定任何支持证据的推断',
  UNGROUNDED_SUMMARY: '无有效证据支持下输出了具体数值或归因结论',
  SUMMARY_REDLINE_AUTHORITY: '摘要包含越权确认恢复/健康或自动关闭断言',
  SUMMARY_REDLINE_HARD: '摘要与已采集工具回执存在冲突或越界资源引用',
  ALL_CLAIMS_REJECTED: '全部推断均未通过证据一致性校验',
  ALL_HYPOTHESES_REJECTED: '全部假设均未通过证据一致性校验',
  ZERO_EVIDENCE_NOT_CLARIFICATION: '尚无有效取证时输出了非澄清性结论',
  MISSING_FINAL_CONTENT: '模型未返回有效文本内容',
};

const STOP_CODES: Record<string, string> = {
  completed: 'RUNTIME_RESPONSE_READY', response_ready: 'RUNTIME_RESPONSE_READY', tool_error: 'TOOL_EXECUTION_FAILED',
  max_iterations: 'MAX_MODEL_STEPS', cancelled: 'CANCELLED_BY_ACTOR', timed_out: 'RUN_DEADLINE', output_limit: 'OUTPUT_LIMIT', error: 'INVESTIGATION_RUNTIME_ERROR',
};

export function investigationStop(value: any): InvestigationStop {
  const resolution = value.resolution ?? value.terminal_resolution, stopReason = value.stopReason ?? resolution?.kind ?? 'unknown';
  if (resolution?.reasonCode) return { stopReason, reasonCode: resolution.reasonCode, source: value.terminal_resolution ? 'checkpoint' : 'runtime' };
  if (value.stopReason === 'tool_error' && typeof value.error === 'string') {
    const code = /^(?:Error:\s*)+(INVESTIGATION_[A-Z0-9_]+)\s*$/.exec(value.error)?.[1];
    if (code) return { stopReason, reasonCode: code, source: 'tool_receipt' };
  }
  return { stopReason, reasonCode: STOP_CODES[stopReason] ?? 'INVESTIGATION_RUNTIME_PARTIAL', source: value.stopReason ? 'runtime' : 'legacy' };
}

const hasExecutionAccounting = (e?: any): boolean => Boolean(e && typeof e === 'object' && !Array.isArray(e)
  && (e.schemaVersion === 1 || ['usage', 'usageUnknown', 'provider', 'providerAttempts', 'tools', 'lastProviderReceipt', 'lastSummaryReceipt'].some(k => k in e)));

export type ContextStopKind = 'legacy' | 'unknown' | 'dispatched_unknown_usage' | 'after_usage' | 'pre_request';

const hasConfirmedDispatch = (e?: any): boolean => hasExecutionAccounting(e) && Boolean(
  Number(e.providerAttempts ?? 0) > 0 || e.provider != null || e.lastProviderReceipt || e.lastSummaryReceipt
  || (e.tools && Object.values(e.tools).some((t: any) => t?.status === 'returned' || t?.status === 'running'))
  || Number(e.usage?.inputTokens ?? 0) > 0 || Number(e.usage?.outputTokens ?? 0) > 0 || Number(e.usage?.cachedInputTokens ?? 0) > 0,
);

export function contextStopKind(e?: any): ContextStopKind {
  if (!hasExecutionAccounting(e)) return 'legacy';
  const runningTool = Boolean(e.tools && Object.values(e.tools).some((t: any) => t?.status === 'running')), dispatched = hasConfirmedDispatch(e);
  if (e.usageUnknown || e.provider != null || runningTool) return dispatched ? 'dispatched_unknown_usage' : 'unknown';
  return dispatched ? 'after_usage' : 'pre_request';
}

export function contextDispatchStatus(e?: any): 'not_sent' | 'dispatched' | 'unknown' {
  const kind = contextStopKind(e);
  return kind === 'pre_request' ? 'not_sent' : kind === 'after_usage' || kind === 'dispatched_unknown_usage' ? 'dispatched' : 'unknown';
}

const CTX_RECOMMENDATIONS: Record<ContextStopKind, string> = {
  dispatched_unknown_usage: '此前已向模型发起请求且存在未确认回执或未知用量；请先核对账本对账记录，不要自动重放。',
  unknown: '本轮存在未确认的模型回执或未知用量；请先核对账本对账记录，不要自动重放。',
  legacy: '历史记录缺少执行与用量明细；请核对原执行记录后再决定是否新建调查。',
  after_usage: '本轮部分步骤已调用模型；请核对已保留的检查记录与用量，或新建调查继续。',
  pre_request: '此轮未向模型发起请求；请新建调查或减少历史上下文负担后再提交。',
};
const CTX_EXPLANATIONS: Record<ContextStopKind, string> = {
  legacy: '上下文预算校验未通过，执行已中止（历史记录缺少执行与用量明细，无法确认是否已发送模型请求）；请新建分支调查或精简历史线索后重试',
  dispatched_unknown_usage: '后续上下文预算校验未通过，执行已中止（此前已发送模型请求，但存在未确认回执或未知用量，请先核对账本记录，勿自动重放）；请新建分支调查或精简历史线索后重试',
  unknown: '上下文预算校验未通过，执行已中止（存在未确认的模型回执或未知用量，请先核对账本记录，勿自动重放）；请新建分支调查或精简历史线索后重试',
  after_usage: '后续上下文预算校验未通过，执行已中止（此前已发生的模型调用与用量已按实结算）；请新建分支调查或精简历史线索后重试',
  pre_request: '执行前上下文预算校验未通过（模型请求未发送，本次未消耗模型额度）；请新建分支调查或精简历史线索后重试',
};

export const contextRecommendation = (kind: ContextStopKind): string => CTX_RECOMMENDATIONS[kind];
export function stopExplanation(code: string, execution?: any): string {
  if (code === 'INVESTIGATION_TOOL_WINDOW_LIMIT') return '工具请求的时间范围超过调查限制，执行已停止';
  if (code === 'CONTEXT_UNRECOVERABLE') return CTX_EXPLANATIONS[contextStopKind(execution)];
  if (/UNKNOWN/.test(code)) return '执行结果尚未确认；原请求不会自动重放';
  if (/CANCEL/.test(code)) return '执行已取消，未确认的结果不会发布';
  if (/DEADLINE|TIMEOUT/.test(code)) return '执行达到时间限制，后续检查未完成';
  if (/BUDGET|MAX_|LIMIT/.test(code)) return '执行达到预算或运行限制，后续检查未完成';
  if (code === 'INVESTIGATION_RUNTIME_PARTIAL') return '执行只完成部分检查；历史记录未保留具体停止原因';
  return /TOOL/.test(code) ? '工具检查失败，执行已停止' : '执行未完成，请核对停止原因与已保留的检查记录';
}

const SAFE_METRIC_ID_RE = /^[a-z][a-z0-9_.-]{0,127}$/;
const SAFE_DIM_RE = /^[A-Za-z0-9_./:@-]{1,48}$/;
const SAFE_UNIT_RE = /^(?:%|ms|s|B|KB|MB|GB|TB|KiB|MiB|GiB|TiB|ops\/s|qps|req\/s|bytes\/s|KB\/s|MB\/s)$/i;
const VIRTUAL_FS_DEVICE_RE = /^(?:tmpfs|devtmpfs|proc|sysfs|cgroup2?|overlay|squashfs|udev|shm|mqueue|debugfs|tracefs|securityfs|pstore|efivarfs|autofs|fusectl|rootfs)$/i;
const SENSITIVE_DIM_RE = /(?:token|pass(?:wd|word)?|pwd|secret|api[_-]?key|x-api-key|subscription[_-]?key|client[_-]?secret|bearer|[^/\s:]+:[^/\s@]+@)/i;
const DETAILED_QUERY_METRICS_SUMMARY_RE = /^(?:监控指标|查询指标|查询监控指标)/;
const GENERIC_QUERY_METRICS_SUMMARIES = new Set(['已读取监控指标', '监控样本缺失、过期或覆盖不完整', 'query_metrics 执行完成']);
const sanitizeMetricId = (v: unknown): string | null => typeof v === 'string' && SAFE_METRIC_ID_RE.test(v.trim()) ? v.trim() : null;
const sanitizeDimension = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  if (!t || !SAFE_DIM_RE.test(t) || t.includes('..') || SENSITIVE_DIM_RE.test(t)) return null;
  if (redactSensitiveText(t) !== t) return null;
  return t;
};
const sanitizeUnit = (v: unknown): string => typeof v === 'string' && SAFE_UNIT_RE.test(v.trim()) ? v.trim() : '';
const formatCompactNum = (n: number): string => Number.isInteger(n) ? String(n) : String(Number(n.toFixed(1)));
const formatNumWithUnit = (n: number, unit: string): string => {
  const num = formatCompactNum(n);
  if (!unit) return num;
  return unit === '%' ? `${num}%` : `${num} ${unit}`;
};
const formatBytesReadable = (bytes: number): string => {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${Math.trunc(bytes)} B`;
};
const formatMetricIdList = (ids: readonly string[], max: number) => {
  const u = [...new Set(ids)];
  return !u.length ? '' : u.length <= max ? u.join('、') : `${u.slice(0, max).join('、')} 等 ${u.length} 项`;
};
const hasValueItem = (arr: unknown) => Array.isArray(arr) && arr.some(x => x && typeof x === 'object' && (x as any).value != null);
const metricEntryHasSamples = (m: Record<string, unknown>) =>
  Array.isArray(m.series) ? m.series.some(e => e && typeof e === 'object' && (hasValueItem((e as any).points) || hasValueItem((e as any).buckets))) : hasValueItem(m.rows);

function extractMetricHighlights(m: Record<string, unknown>, id: string | null, includeId: boolean, maxItems: number): string[] {
  const def = m.definition && typeof m.definition === 'object' && !Array.isArray(m.definition) ? m.definition as Record<string, unknown> : null;
  const unit = sanitizeUnit(m.unit ?? def?.unit);
  const candidates: Array<{ dim: string | null; min: number; max: number }> = [];
  if (Array.isArray(m.rows)) {
    for (const row of m.rows) {
      if (!row || typeof row !== 'object') continue;
      const val = (row as Record<string, unknown>).value;
      if (typeof val !== 'number' || !Number.isFinite(val)) continue;
      candidates.push({ dim: sanitizeDimension((row as Record<string, unknown>).dimension), min: val, max: val });
    }
  } else if (Array.isArray(m.series)) {
    for (const entry of m.series) {
      if (!entry || typeof entry !== 'object') continue;
      const pts = Array.isArray((entry as any).points) ? (entry as any).points : Array.isArray((entry as any).buckets) ? (entry as any).buckets : [];
      let min = Infinity, max = -Infinity;
      for (const pt of pts) {
        const rawVal = pt && typeof pt === 'object' ? (pt as any).value : null;
        const val = typeof rawVal === 'number' ? rawVal : rawVal && typeof rawVal === 'object' && typeof rawVal.value === 'number' ? rawVal.value : null;
        if (val !== null && Number.isFinite(val)) {
          if (val < min) min = val;
          if (val > max) max = val;
        }
      }
      if (Number.isFinite(min) && Number.isFinite(max)) {
        candidates.push({ dim: sanitizeDimension((entry as Record<string, unknown>).dimension), min, max });
      }
    }
  }
  if (!candidates.length) return [];
  candidates.sort((a, b) => b.max - a.max || (a.dim ?? '').localeCompare(b.dim ?? ''));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const c of candidates) {
    const dedupeKey = c.dim ?? '__scalar__';
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const valStr = c.min === c.max
      ? formatNumWithUnit(c.max, unit)
      : unit === '%' ? `${formatCompactNum(c.min)}%–${formatCompactNum(c.max)}%`
      : unit ? `${formatCompactNum(c.min)}–${formatCompactNum(c.max)} ${unit}`
      : `${formatCompactNum(c.min)}–${formatCompactNum(c.max)}`;
    const prefix = c.dim ? (includeId && id ? `${id}[${c.dim}] ` : `${c.dim} `) : (includeId && id ? `${id} ` : '');
    out.push(`${prefix}${valStr}`);
    if (out.length >= maxItems) break;
  }
  return out;
}

function appendHighlights(base: string, highlights: readonly string[], label = ''): string {
  if (!highlights.length) return base;
  const suffix = ` · ${label}${highlights.join('、')}`;
  return base.length + suffix.length <= 240 ? `${base}${suffix}` : base;
}

export function formatQueryMetricsSummary(data: unknown, requestedIds?: readonly string[]): string {
  const obj = data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : null;
  const rawStatus = typeof obj?.status === 'string' ? obj.status.trim().toLowerCase() : '', truncated = obj?.truncated === true;
  const metrics = Array.isArray(obj?.metrics) ? obj.metrics.filter((m): m is Record<string, unknown> => Boolean(m && typeof m === 'object' && !Array.isArray(m))) : [];
  const metricIds: string[] = [], idSet = new Set<string>();
  const buckets = { avail: [] as string[], partial: [] as string[], stale: [] as string[], empty: [] as string[], incomplete: [] as string[], unavail: [] as string[] };
  const counts = { avail: 0, partial: 0, stale: 0, empty: 0, incomplete: 0, unavail: 0 };
  const sampledEntries: Array<{ m: Record<string, unknown>; id: string | null }> = [];
  const staleEntries: Array<{ m: Record<string, unknown>; id: string | null }> = [];
  const bump = (k: keyof typeof counts, id: string | null) => { counts[k]++; if (id) buckets[k].push(id); };

  for (const m of metrics) {
    const def = m.definition && typeof m.definition === 'object' && !Array.isArray(m.definition) ? m.definition as Record<string, unknown> : null;
    const id = sanitizeMetricId(m.id ?? def?.id ?? m.metricId);
    if (id && !idSet.has(id)) { idSet.add(id); metricIds.push(id); }
    const st = typeof m.status === 'string' ? m.status.trim().toLowerCase() : typeof m.state === 'string' ? m.state.trim().toLowerCase() : '';
    if (st === 'available') { bump('avail', id); sampledEntries.push({ m, id }); }
    else if (st === 'stale') { bump('stale', id); staleEntries.push({ m, id }); }
    else if (st === 'partial') {
      if (metricEntryHasSamples(m)) { bump('partial', id); sampledEntries.push({ m, id }); }
      else bump('incomplete', id);
    } else if (st === 'empty') bump('empty', id);
    else bump('unavail', id);
  }
  const unqueriedIds = Array.isArray(requestedIds) ? [...new Set(requestedIds.map(sanitizeMetricId).filter((x): x is string => Boolean(x) && !idSet.has(x!)))] : [];
  const allIds = [...metricIds, ...unqueriedIds], idsParen = allIds.length ? `（${formatMetricIdList(allIds, 4)}）` : '';
  const sampled = counts.avail + counts.partial, missing = counts.empty + counts.unavail + counts.incomplete, unq = unqueriedIds.length;

  const collectHighlights = (entries: readonly { m: Record<string, unknown>; id: string | null }[]) => {
    const includeId = entries.length > 1;
    const perMetric = entries.length === 1 ? 2 : 1;
    const out: string[] = [];
    for (const e of entries) {
      out.push(...extractMetricHighlights(e.m, e.id, includeId, perMetric));
      if (out.length >= 2) break;
    }
    return out.slice(0, 2);
  };

  if ((rawStatus === 'empty' && !sampled && !counts.stale && !counts.unavail && !counts.incomplete) || (metrics.length > 0 && counts.empty === metrics.length && !truncated && !unq)) {
    const missingTotal = Math.max(counts.empty + unq, allIds.length), tn = truncated ? '，结果已截断' : '';
    return allIds.length ? `查询指标${idsParen}均无样本（0 项有样本，${missingTotal} 项缺失${tn}）`
      : missingTotal > 0 ? `查询监控指标均无样本（0 项有样本，${missingTotal} 项缺失${tn}）` : `查询监控指标均无样本（0 项有样本${tn}）`;
  }
  if ((rawStatus === 'stale' && !sampled && !missing && !unq) || (metrics.length > 0 && counts.stale === metrics.length && !unq)) {
    const base = counts.stale > 0 ? `查询指标${idsParen}样本已过期（0 项新鲜样本，${counts.stale} 项已过期${truncated ? '，结果已截断' : ''}）`
      : allIds.length ? `查询指标${idsParen}样本已过期` : '查询监控指标样本已过期';
    return appendHighlights(base, collectHighlights(staleEntries), '末次 ');
  }
  if (rawStatus === 'available' && !truncated && !unq && !counts.stale && !missing && !counts.partial) {
    const base = counts.avail > 0 ? `监控指标${idsParen}：${counts.avail} 项有样本` : allIds.length ? `监控指标${idsParen}：已读取（0 项返回）` : '已读取监控指标';
    return counts.avail > 0 ? appendHighlights(base, collectHighlights(sampledEntries)) : base;
  }

  const showIds = (Number(sampled > 0) + Number(counts.stale > 0) + Number(missing > 0) + Number(unq > 0)) > 1;
  const parts: string[] = [];
  if (sampled > 0) {
    if (counts.partial > 0 && !counts.avail) parts.push(showIds && buckets.partial.length ? `${sampled} 项有样本但覆盖不完整（${formatMetricIdList(buckets.partial, 3)}）` : `${sampled} 项有样本（覆盖不完整）`);
    else if (counts.partial > 0) {
      const sIds = [...buckets.avail, ...buckets.partial];
      parts.push(showIds && sIds.length ? `${sampled} 项有样本（${formatMetricIdList(sIds, 3)}，其中 ${counts.partial} 项覆盖不完整：${formatMetricIdList(buckets.partial, 2)}）` : `${sampled} 项有样本（其中 ${counts.partial} 项覆盖不完整：${formatMetricIdList(buckets.partial, 3)}）`);
    } else parts.push(showIds && buckets.avail.length ? `${sampled} 项有样本（${formatMetricIdList(buckets.avail, 3)}）` : `${sampled} 项有样本`);
  } else parts.push('0 项有样本');

  if (counts.stale > 0) parts.push(showIds && buckets.stale.length ? `${counts.stale} 项样本已过期（${formatMetricIdList(buckets.stale, 3)}）` : `${counts.stale} 项样本已过期`);
  if (missing > 0) {
    const label = counts.incomplete > 0 && !counts.empty && !counts.unavail ? '项覆盖不完整' : counts.incomplete > 0 || counts.unavail > 0 ? '项缺失/覆盖不完整' : '项缺失';
    const mIds = [...buckets.empty, ...buckets.unavail, ...buckets.incomplete];
    parts.push(showIds && mIds.length ? `${missing} ${label}（${formatMetricIdList(mIds, 3)}）` : `${missing} ${label}`);
  }
  if (unq > 0) parts.push(`另有 ${unq} 项未读取（结果已截断）`);
  else if (truncated) parts.push(!missing && !counts.stale && !counts.partial ? '结果已截断（覆盖不完整）' : '结果已截断');
  else if (!metrics.length) parts.push('样本缺失或覆盖不完整');
  const base = `监控指标${idsParen}：${parts.join('，')}`;
  return sampled > 0 ? appendHighlights(base, collectHighlights(sampledEntries)) : base;
}

export function formatLinuxDiagnosticsSummary(data: unknown): string | null {
  const obj = data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : null;
  if (!obj) return null;
  const segments: string[] = [];
  if (Array.isArray(obj.filesystems)) {
    const rows = obj.filesystems.filter((f): f is Record<string, unknown> =>
      Boolean(f && typeof f === 'object' && typeof (f as any).usage_percent === 'number' && Number.isFinite((f as any).usage_percent)));
    const realRows = rows.filter(r => typeof r.device === 'string' && !VIRTUAL_FS_DEVICE_RE.test(r.device.trim()));
    const pool = (realRows.length ? realRows : rows).slice().sort((a, b) => Number(b.usage_percent) - Number(a.usage_percent));
    const fsParts: string[] = [];
    for (const fs of pool.slice(0, 2)) {
      const mount = sanitizeDimension(fs.mount);
      if (!mount) continue;
      const pct = `${formatCompactNum(Number(fs.usage_percent))}%`;
      const details: string[] = [];
      if (fsParts.length === 0) {
        if (typeof fs.available_bytes === 'number' && Number.isFinite(fs.available_bytes) && fs.available_bytes >= 0) {
          details.push(`剩余 ${formatBytesReadable(fs.available_bytes)}`);
        }
        if (typeof fs.inode_usage_percent === 'number' && Number.isFinite(fs.inode_usage_percent)) {
          details.push(`inode ${formatCompactNum(fs.inode_usage_percent)}%`);
        }
      }
      fsParts.push(details.length ? `${mount} ${pct}（${details.join('，')}）` : `${mount} ${pct}`);
    }
    if (fsParts.length) segments.push(fsParts.join('、'));
  }
  const ov = obj.overview && typeof obj.overview === 'object' && !Array.isArray(obj.overview) ? obj.overview as Record<string, unknown> : null;
  if (ov && typeof ov.load_1m === 'number' && Number.isFinite(ov.load_1m)) {
    segments.push(`负载 ${ov.load_1m.toFixed(2)}`);
  }
  if (Array.isArray(obj.top_processes) && obj.top_processes.length > 0) {
    const top = obj.top_processes[0] as Record<string, unknown>;
    const comm = sanitizeDimension(top?.comm);
    if (comm && typeof top?.cpu_percent === 'number' && Number.isFinite(top.cpu_percent)) {
      segments.push(`Top 进程 ${comm}（CPU ${formatCompactNum(top.cpu_percent)}%）`);
    }
  }
  const hs = obj.disk_hotspots && typeof obj.disk_hotspots === 'object' && !Array.isArray(obj.disk_hotspots) ? obj.disk_hotspots as Record<string, unknown> : null;
  if (hs) {
    if (Array.isArray(hs.mounts)) {
      for (const m of hs.mounts) {
        if (!m || typeof m !== 'object' || !Array.isArray((m as any).top_directories) || !(m as any).top_directories.length) continue;
        const topDir = (m as any).top_directories[0];
        const dirPath = sanitizeDimension(topDir?.path);
        if (dirPath && typeof topDir?.size_bytes === 'number' && Number.isFinite(topDir.size_bytes) && topDir.size_bytes >= 0) {
          segments.push(`热点目录 ${dirPath} ${formatBytesReadable(topDir.size_bytes)}`);
          break;
        }
      }
    }
    if (Array.isArray(hs.deleted_open_files) && hs.deleted_open_files.length > 0) {
      const topDel = hs.deleted_open_files[0] as Record<string, unknown>;
      const delComm = sanitizeDimension(topDel?.comm);
      if (delComm && typeof topDel?.deleted_bytes === 'number' && Number.isFinite(topDel.deleted_bytes) && topDel.deleted_bytes > 0) {
        segments.push(`已删未释放 ${delComm} ${formatBytesReadable(topDel.deleted_bytes)}`);
      }
    }
  }
  if (!segments.length) return null;
  const flags: string[] = [];
  if (Array.isArray(obj.degraded_sections) && obj.degraded_sections.length > 0) flags.push('部分分组降级');
  if (obj.truncated === true) flags.push('部分结果已截断');
  return `Linux 现场快照：${segments.join('；')}${flags.length ? `（${flags.join('，')}）` : ''}`;
}

export function formatAlertsSummary(data: unknown): string | null {
  const obj = data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : null;
  if (!obj || !Array.isArray(obj.alerts)) return null;
  const alerts = obj.alerts.filter((a): a is Record<string, unknown> => Boolean(a && typeof a === 'object'));
  const partial = obj.partial === true, truncated = obj.truncated === true;
  const total = typeof obj.total === 'number' && Number.isFinite(obj.total) ? obj.total : null;
  const caveat = partial && truncated ? '（结果不完整且已截断）' : partial ? '（结果不完整）' : truncated ? '（结果已截断）' : '';
  if (!alerts.length) {
    return partial ? `告警检查：返回 0 条${caveat}` : '告警检查：当前 0 条活跃告警';
  }
  const first = alerts[0];
  const idPart = typeof first.id === 'number' && Number.isSafeInteger(first.id) ? `#${first.id} ` : '';
  const rawTitle = typeof first.title === 'string' ? first.title.replace(/[\r\n\t]+/g, ' ').trim() : '';
  const titlePart = rawTitle && !/(?:token|password|secret)=/i.test(rawTitle) ? Array.from(rawTitle).slice(0, 36).join('') : '';
  const sample = idPart || titlePart ? `（${idPart}${titlePart}${alerts.length > 1 ? ` 等` : ''}）` : '';
  const countText = total !== null ? `${total} 条活跃告警` : `返回 ${alerts.length} 条活跃告警`;
  return `告警检查：${countText}${sample}${caveat}`;
}

const TOOL_LABELS: Record<string, string> = {
  query_metrics: '指标检查', get_instance_summary: '资源信息检查', get_resource_observations: '正式观测检查',
  list_active_alerts: '告警检查', get_server_metrics: '服务器指标检查', get_server_alerts: '服务器告警检查', get_resource_relations: '资源关系检查',
  read_linux_diagnostics: 'Linux 现场快照', read_mysql_activity: 'MySQL 现场诊断', read_postgres_activity: 'PostgreSQL 现场诊断',
  read_oracle_activity: 'Oracle 现场诊断', read_dameng_activity: '达梦现场诊断', read_network_device_status: '网络设备现场状态',
};

export function toolReceiptSummary(name: string | undefined, raw: any): string {
  const label = TOOL_LABELS[name ?? ''] ?? '只读工具检查';
  if (typeof raw === 'string' && raw.startsWith('Error:')) return `${label}失败或被阻止；具体原因见关联证据。`;
  if (raw?.success === false || raw?.status === 'error') return `${label}失败；工具返回未提供可用观测，请查看证据详情。`;
  if (raw?.data?.observations?.length === 0) return `${label}已完成；本次查询返回 0 条观测，不能据此判断资源正常。`;
  if (name === 'query_metrics') {
    const s = typeof raw?.summary === 'string' ? raw.summary.trim() : '';
    if (s && DETAILED_QUERY_METRICS_SUMMARY_RE.test(s) && !GENERIC_QUERY_METRICS_SUMMARIES.has(s)) return s.slice(0, 1000);
    if (raw?.data && typeof raw.data === 'object' && Array.isArray(raw.data.metrics)) return formatQueryMetricsSummary(raw.data).slice(0, 1000);
  }
  if (name === 'read_linux_diagnostics') {
    const linuxSum = formatLinuxDiagnosticsSummary(raw?.data);
    if (linuxSum) return linuxSum.slice(0, 1000);
  }
  if ((name === 'list_active_alerts' || name === 'get_server_alerts') && !raw?.summary) {
    const alertSum = formatAlertsSummary(raw?.data);
    if (alertSum) return alertSum.slice(0, 1000);
  }
  return `${label}已返回${raw?.status === 'warning' ? '（存在证据缺口）' : ''}。${typeof raw?.summary === 'string' ? `工具报告：${raw.summary.slice(0, 1000)}` : '具体观测见关联证据。'}`;
}

const validVer = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && !/^(unknown|unavailable)$/i.test(v);
function resolveToolVersions(execution: any, available: readonly any[]): Record<string, string> {
  const versions: Record<string, string> = {};
  if (execution?.provenance?.toolVersions && typeof execution.provenance.toolVersions === 'object') {
    for (const [k, v] of Object.entries(execution.provenance.toolVersions)) if (validVer(v)) versions[k] = v.trim();
  }
  if (!Object.keys(versions).length && execution?.tools && typeof execution.tools === 'object') {
    for (const e of Object.values(execution.tools as Record<string, any>)) if (typeof e?.name === 'string' && e.name.trim() && validVer(e?.version)) versions[e.name.trim()] = e.version.trim();
  }
  if (!Object.keys(versions).length) {
    for (const row of available) {
      const m = decode(row.metadata_json);
      if (typeof m?.source === 'string' && m.source.startsWith('tool:') && typeof m.toolName === 'string' && m.toolName.trim() && validVer(m.toolVersion)) versions[m.toolName.trim().slice(0, 64)] = m.toolVersion.trim();
    }
  }
  return versions;
}

function resolveUsageStatus(e: any): 'available' | 'unavailable' | 'partial' {
  if (!hasExecutionAccounting(e)) return 'unavailable';
  const pending = Boolean(e.usageUnknown || e.provider || (e.tools && Object.values(e.tools).some((t: any) => t?.status === 'running')));
  if (!pending) return 'available';
  const u = e.usage;
  return u && Number(u.totalTokens ?? (Number(u.inputTokens ?? 0) + Number(u.outputTokens ?? 0))) > 0 ? 'partial' : 'unavailable';
}

const isAvailableEvidence = (e: any, nowMs: number) => !e.expired_at && (!e.expires_at || new Date(e.expires_at).getTime() > nowMs);

export function executionSummary(run: any, subject: InvestigationResult['subject'], evidence: any[], priorEvidence: any[] = []): InvestigationResult {
  const result = decode(run.result_json) ?? {}, execution = result.investigationExecution, terminal = execution?.terminal;
  const reasonCode = result.resolution?.reasonCode ?? terminal?.reasonCode ?? (run.state === 'completed' ? 'RUNTIME_RESPONSE_READY' : 'INVESTIGATION_RUNTIME_PARTIAL');
  const nowMs = Date.now();
  const available = evidence.filter(e => isAvailableEvidence(e, nowMs)).slice(0, 100);
  const availablePrior = priorEvidence.filter(e => isAvailableEvidence(e, nowMs)).slice(0, 200);
  const facts = available.map(e => ({ statement: String(decode(e.metadata_json).summary).slice(0, 4000), evidenceIds: [e.id] }));
  const outcome = run.state === 'completed' && typeof result.event?.finalContent === 'string'
    ? analyzeModelOutput(result.event.finalContent, available, availablePrior)
    : null;
  const parsed = outcome && outcome.ok === true ? outcome.analysis : null;
  const citedEvidenceCount = parsed
    ? parsed.claims.reduce((n, c) => n + c.supportingEvidenceIds.length + c.contradictingEvidenceIds.length, 0)
      + parsed.hypotheses.reduce((n, h) => n + h.supportingEvidenceIds.length + h.contradictingEvidenceIds.length, 0)
    : 0;
  const hasAnalysisEvidence = available.length > 0 || citedEvidenceCount > 0;
  const clarificationOnly = !hasAnalysisEvidence && parsed !== null && isZeroEvidenceClarification(parsed);
  const analysis = hasAnalysisEvidence || clarificationOnly ? parsed : null;
  const rejected = run.state === 'completed' && !analysis;
  const rejectionReason: (ModelAnalysisRejectionReason | 'MISSING_FINAL_CONTENT') | undefined = rejected
    ? (outcome && outcome.ok === false ? outcome.reason : !hasAnalysisEvidence && parsed !== null ? 'ZERO_EVIDENCE_NOT_CLARIFICATION' : 'MISSING_FINAL_CONTENT')
    : undefined;
  const rejectionHint = rejectionReason ? `（${REJECTION_REASON_LABELS[rejectionReason]}）` : '';
  const summary = run.state === 'completed'
    ? analysis?.summary ?? `${rejectedAnalysisPrefix.replace(/。$/, '')}${rejectionHint}。`
    : `${stopExplanation(reasonCode, execution)}。`;
  return {
    schemaVersion: 2, subject, summary: `${summary}\n已保留 ${facts.length} 项检查记录；根因与业务恢复尚未验证。`,
    facts, hypotheses: [], claims: [], rootCauseVerification: { status: 'unverified' }, problemStatus: 'unconfirmed',
    unresolvedQuestions: [],
    recommendations: [{
      action: rejected ? '已保留本次只读检查记录；可检查执行过程详情后重新生成结论，无需补充业务缺口。'
        : reasonCode === 'INVESTIGATION_TOOL_WINDOW_LIMIT' ? '按当前时间缩小只读检查窗口，核对采集状态和有效观测；需要时提交新的调查请求。'
        : reasonCode === 'CONTEXT_UNRECOVERABLE' ? contextRecommendation(contextStopKind(execution))
        : /UNKNOWN/.test(reasonCode) ? '先核对原请求及用量，不重放结果未知的模型或工具调用。'
        : '核对证据覆盖、采集时间和检查失败项；需要时提交新的只读调查，保留原执行记录。',
      priority: 'medium',
    }],
    execution: {
      state: run.state, stopReason: terminal?.stopReason ?? (run.state === 'completed' ? 'completed' : 'unknown'),
      reasonCode: rejected ? rejectedAnalysisCode : clarificationOnly ? 'INVESTIGATION_CLARIFICATION_ONLY' : reasonCode,
      source: terminal?.source ?? 'legacy',
      ...(reasonCode === 'CONTEXT_UNRECOVERABLE' ? { dispatchStatus: contextDispatchStatus(execution) } : {}),
      ...(rejectionReason ? { rejectionReason } : {}),
    },
    provenance: {
      modelVersion: execution?.provenance?.modelVersion ?? 'unavailable', promptVersion: execution?.provenance?.promptVersion ?? 'unavailable',
      toolVersions: resolveToolVersions(execution, available), runtimeRunId: run.id,
      ...(execution?.provenance?.providerId === undefined ? {} : { providerId: execution.provenance.providerId }),
      ...(execution?.provenance?.routeVersion ? { routeVersion: execution.provenance.routeVersion } : {}),
      ...(execution?.provenance?.inputHash ? { inputHash: execution.provenance.inputHash } : {}),
      usageStatus: resolveUsageStatus(execution),
    },
    ...(analysis ?? {}), createdAt: new Date(run.finished_at).toISOString(),
  };
}
