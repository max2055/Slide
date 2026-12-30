import { unfenceJson } from '@slide/agent-core';
import { tb } from '../validation/typebox-schema.js';
import type { InvestigationResult } from './contracts.js';
import { AFFIRMATIVE_CAUSE, UNGROUNDED_METRIC, extractReceiptSnapshot, tbIntEnum,
  violatesHardRedlines, violatesRedline2Authority, type ReceiptSnapshot } from './analysis-redlines.js';

export { extractReceiptSnapshot, violatesHardRedlines, violatesRedline2Authority, type ReceiptSnapshot };

const text = tb.string().trim().min(1).max(2000);
const refs = tb.array(tb.string().min(1).max(128)).max(20);
const priority = tb.enum(['low', 'medium', 'high', 'critical']);
const version = tbIntEnum([1, 2] as const);

const analysisSchema = tb.strictObject({
  analysisVersion: version, summary: text,
  claims: tb.array(tb.strictObject({ statement: text, supportingToolCallIds: refs, contradictingToolCallIds: refs.default([]), facts: tb.array(tb.unknown()).max(16).optional() })).max(30),
  hypotheses: tb.array(tb.strictObject({ statement: text, supportingToolCallIds: refs, contradictingToolCallIds: refs.default([]) })).max(20),
  unresolvedQuestions: tb.array(text).max(30),
  recommendations: tb.array(tb.strictObject({ action: text, priority })).max(30),
});

const providerSchema = tb.strictObject({
  analysisVersion: version, summary: text.max(400),
  claims: tb.array(tb.strictObject({ statement: text.max(800), supportingToolCallIds: refs.min(1).max(4), contradictingToolCallIds: refs.max(4).optional() })).max(16),
  hypotheses: tb.array(tb.strictObject({ statement: tb.string().trim().min(1).max(160), supportingToolCallIds: refs.max(4), contradictingToolCallIds: refs.max(4) })).max(2),
  unresolvedQuestions: tb.array(text.max(120)).max(4),
  recommendations: tb.array(tb.strictObject({ action: text.max(120), priority })).max(3),
});

const MODEL_OUTPUT_POLICY = `
输出严格中文 JSON（共享 8192 token 预算；常规 <=4 条 claims/~2000t，清点类每项 1 条/~5000t），使用 analysisVersion:1。
面向运维的可读性要求：
1. summary 必须按序号分点（2-3 条短句，如「1. 异常现状：…\\n2. 已确认与排除：…\\n3. 待定位/结论：…」），先说明对象、核心数值与持续时长，再说明已排除项与当前结论，禁止堆砌大段文字。
2. 数值与时间使用可读口径：容量统一用 GiB/MiB 与百分比（如 62.8 / 81.9 GiB，剩余 14.9 GiB，81%）；时间用可读日期时间或相对时长（如持续 23 小时）。禁止在 summary 和 recommendations 中出现 13 位毫秒时间戳或 monitorId、series_index、staleAfterMs、maxGapMs、truncated=false、partial=false 等采集协议字段；仅在真实存在过期、截断或采样缺口时用一句话自然披露（如「CPU/内存指标滞后约 11 分钟，仅作参考」）。
3. recommendations 按优先级给可落地运维动作；若只读工具未覆盖目录/文件级占用或明细，直接给出带具体路径的只读定位命令建议（如 du -xh --max-depth=2 / | sort -hr | head -n 20、lsof +L1）；禁止建议去补采无异常虚拟挂载点（/dev、/run、tmpfs 等）的监控序列。
严格证据与红线约束：
- 文件系统核对须保留 resource/mount/device/fs_type、同窗口/同时间/同单位配对、原始口径及质量/覆盖/新鲜度；保留 null、真 0、失败、过期、部分、未知语义；容量为 0 时不做除法或健康推断。
- 必须引用本调查真实存在的 tool_call_id；每条 claim 的 supportingToolCallIds 不能为空；禁止引用未授权资源。
- 严禁宣称已确认健康、业务已恢复、根因已消除或可自动关闭；严禁将 firing 告警、partial、truncated、降级、活跃锁等待或过期指标掩饰为 0 或正常可用（过期指标仅可陈述末次值、时间及已过期状态）。
- 仅将真正需人工补充的业务问题写入 unresolvedQuestions；零有效证据时 claims/hypotheses/recommendations 置空，只输出简短澄清（如「现有证据不足」「请补充时间范围」）。
Final schema (extra keys reject analysis): ${JSON.stringify(tb.toJSONSchema(providerSchema))}`;

export const MONITORING_ANALYSIS_POLICY = `
读取当前观测优先使用 get_resource_observations，或先用 query_metrics(mode=discover) 发现可用指标 ID 后再查询。数值型结论须给出明确对象、维度、单位与可读时间；discover 仅返回定义不含样本。诚实保留不支持、已过期与覆盖不完整的证据；已发布告警计数仅覆盖确认且已授权记录。${MODEL_OUTPUT_POLICY}`;

const clarificationField = `(?:${[
  '调查对象', '目标(?:资源|实例|服务器|网络设备)', '(?:相关)?(?:实例|服务器|网络设备|服务)名称', '资源范围', '影响范围',
  '异常现象', '故障现象', '复现步骤', '报错信息', '告警(?:发生时间|时间|详情|记录)', '(?:异常|故障)?发生时间',
  '时间范围', '时间窗(?:口)?', '观测时段', '错误日志', '日志片段', '监控指标', '观测记录', '采集状态',
  '变更记录', '调查目标', '调查线索', '网络来源', '可信接口生命周期',
].join('|')})`;
const conn = '(?:、|和|与|及|以及|或)';
const fields = `${clarificationField}(?:${conn}${clarificationField})*`;
const unknownAspect = '(?:(?:资源)?健康(?:状态)?|资源状态|故障原因|根因|(?:业务)?恢复(?:情况)?|结论)';
const clarificationClauses = [
  /^(?:(?:现有|当前|本次|目前)?(?:证据|数据|信息)不足|(?:当前|本次|目前)?(?:尚无|暂无|没有|缺少|未获得)(?:可引用的)?(?:有效|可用)?(?:检查|观测)?证据)$/,
  new RegExp(`^(?:(?:暂时?|尚)?(?:不能|无法)|不足以)(?:判断|确认|验证|确定)(?:${unknownAspect}(?:${conn}${unknownAspect})*)?$`),
  new RegExp(`^(?:请(?:先)?|能否|可否|需要|仍需|还需|尚需)(?:补充|提供|确认|明确|说明)${fields}$`),
  new RegExp(`^(?:目前|当前)?(?:尚缺|缺少|缺失|尚未明确)${fields}$`),
  new RegExp(`^${clarificationField}(?:尚未|未)(?:核验|确认|明确)$`),
  new RegExp(`^(?:请问)?${clarificationField}(?:是什么|是什么时候|有哪些|何时发生)$`),
];

const isClarificationText = (s: string) => {
  const clauses = s.split(/[。！？；，,;\n]+/).map(c => c.trim()).filter(Boolean);
  return clauses.length > 0 && clauses.every(c => clarificationClauses.some(p => p.test(c)));
};

type ModelAnalysis = Pick<InvestigationResult, 'summary' | 'claims' | 'hypotheses' | 'unresolvedQuestions' | 'recommendations'>;

export type ModelAnalysisRejectionReason =
  | 'OVERSIZED' | 'INVALID_JSON' | 'SCHEMA_INVALID' | 'UNKNOWN_TOOL_CALL_ID' | 'EMPTY_CLAIM_BASIS'
  | 'UNGROUNDED_SUMMARY' | 'SUMMARY_REDLINE_AUTHORITY' | 'SUMMARY_REDLINE_HARD'
  | 'ALL_CLAIMS_REJECTED' | 'ALL_HYPOTHESES_REJECTED' | 'ZERO_EVIDENCE_NOT_CLARIFICATION';

export type ModelAnalysisOutcome =
  | { ok: true; analysis: ModelAnalysis }
  | { ok: false; reason: ModelAnalysisRejectionReason; detail: string; invalidToolCallIds?: string[]; validToolCallIds?: string[] };

export const REPAIRABLE_REJECTION_REASONS: ReadonlySet<ModelAnalysisRejectionReason> = new Set([
  'INVALID_JSON', 'SCHEMA_INVALID', 'UNKNOWN_TOOL_CALL_ID', 'EMPTY_CLAIM_BASIS',
]);

export function shouldAttemptAnalysisRepair(content: string, failure: Extract<ModelAnalysisOutcome, { ok: false }>): boolean {
  if (!REPAIRABLE_REJECTION_REASONS.has(failure.reason)) return false;
  if (failure.reason !== 'INVALID_JSON') return true;
  const trimmed = content.trim();
  return trimmed.startsWith('{') || trimmed.startsWith('[') || /```json\b/i.test(trimmed)
    || trimmed.includes('"analysisVersion"') || trimmed.includes('"summary"');
}

export function buildAnalysisRepairPrompt(failure: Extract<ModelAnalysisOutcome, { ok: false }>): string {
  const validList = failure.validToolCallIds?.length
    ? `\n本调查当前可用的有效 tool_call_id：${failure.validToolCallIds.slice(-30).join(', ')}。`
    : '';
  const invalidList = failure.invalidToolCallIds?.length
    ? `\n无效的 tool_call_id：${failure.invalidToolCallIds.slice(0, 10).join(', ')}。`
    : '';
  return `[Runtime 格式修复请求] 你上一次的最终输出未通过结构化校验（原因：${failure.reason}；详情：${failure.detail}）。${invalidList}${validList}
请仅输出修正后的纯 JSON（严格匹配既有 schema，不要包含多余字段、Markdown 围栏外解释文字，也不要调用任何工具），并确保每条 claim 均引用上方真实存在的有效 tool_call_id。`;
}

export function isZeroEvidenceClarification(analysis: ModelAnalysis): boolean {
  return !analysis.claims.length && !analysis.hypotheses.length && !analysis.recommendations.length
    && [analysis.summary, ...analysis.unresolvedQuestions].every(isClarificationText);
}

function supersedePriorSnapshot(prior: ReceiptSnapshot, currentSnapshots: readonly ReceiptSnapshot[]): ReceiptSnapshot {
  const freshAlertScopes = new Set<string>();
  let hasFreshGlobalAlerts = false;
  const freshMysqlKeys = new Set<string>();
  const freshAvailMetricIds = new Set<string>();
  for (const cur of currentSnapshots) {
    if (cur.alerts && !cur.alerts.partial && !cur.alerts.truncated) {
      if (cur.alerts.resourceScope) freshAlertScopes.add(cur.alerts.resourceScope);
      else hasFreshGlobalAlerts = true;
      for (const s of cur.alerts.itemResourceScopes) freshAlertScopes.add(s);
    }
    if (cur.mysqlActivity && !cur.mysqlActivity.truncated && !cur.mysqlActivity.sessionsDegraded && !cur.mysqlActivity.activeTrxDegraded && !cur.mysqlActivity.lockGraphDegraded && cur.mysqlActivity.resourceKey) {
      freshMysqlKeys.add(cur.mysqlActivity.resourceKey);
    }
    for (const id of cur.availableMetricIds) freshAvailMetricIds.add(id);
  }
  const alertsSuperseded = Boolean(prior.alerts && (
    hasFreshGlobalAlerts
    || (prior.alerts.resourceScope && freshAlertScopes.has(prior.alerts.resourceScope))
    || (prior.alerts.itemResourceScopes.size > 0 && [...prior.alerts.itemResourceScopes].every(s => freshAlertScopes.has(s)))
  ));
  const mysqlSuperseded = Boolean(prior.mysqlActivity?.resourceKey && freshMysqlKeys.has(prior.mysqlActivity.resourceKey));
  const remainingStaleIds = new Set([...prior.staleMetricIds].filter(id => !freshAvailMetricIds.has(id)));
  return {
    ...prior,
    alerts: alertsSuperseded ? null : prior.alerts,
    mysqlActivity: mysqlSuperseded ? null : prior.mysqlActivity,
    staleMetricIds: remainingStaleIds,
    hasStaleMetric: remainingStaleIds.size > 0,
  };
}

export function analyzeModelOutput(content: string, currentEvidence: readonly any[], priorEvidence: readonly any[] = []): ModelAnalysisOutcome {
  let input: unknown;
  if (Buffer.byteLength(content) > 128_000) return { ok: false, reason: 'OVERSIZED', detail: 'output exceeds 128KB' };
  try { input = JSON.parse(unfenceJson(content)); } catch { return { ok: false, reason: 'INVALID_JSON', detail: 'JSON parse failed' }; }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, reason: 'INVALID_JSON', detail: 'top-level JSON must be an object' };
  const parsed = analysisSchema.safeParse(input);
  if (!parsed.success) return { ok: false, reason: 'SCHEMA_INVALID', detail: parsed.error.message.slice(0, 300) };
  const value = parsed.data;
  if (violatesRedline2Authority(value.summary)) {
    return { ok: false, reason: 'SUMMARY_REDLINE_AUTHORITY', detail: 'summary asserts unauthorized recovery/health/auto-close' };
  }

  const snapshotByEvId = new Map<string, ReceiptSnapshot>();
  const indexPool = (rows: readonly any[]) => {
    const map = new Map<string, string>();
    const ambiguous = new Set<string>();
    const snapshots: ReceiptSnapshot[] = [];
    for (const row of rows) {
      const meta = typeof row.metadata_json === 'string' ? JSON.parse(row.metadata_json) : row.metadata_json;
      if (typeof meta?.source === 'string' && meta.source.startsWith('tool:')) {
        const callId = meta.source.slice(5);
        const snap = extractReceiptSnapshot(callId, row);
        snapshotByEvId.set(row.id, snap);
        snapshots.push(snap);
        if (ambiguous.has(callId)) continue;
        if (map.has(callId)) { map.delete(callId); ambiguous.add(callId); }
        else map.set(callId, row.id);
      }
    }
    return { map, ambiguous, snapshots };
  };

  const priorIdx = indexPool(priorEvidence);
  const currentIdx = indexPool(currentEvidence);
  const bindings = new Map<string, string>();
  for (const [callId, evId] of priorIdx.map) bindings.set(callId, evId);
  // Deterministic precedence: non-ambiguous current-run call IDs supersede prior-run IDs; ambiguous current IDs never fall back to prior
  for (const callId of currentIdx.ambiguous) bindings.delete(callId);
  for (const [callId, evId] of currentIdx.map) bindings.set(callId, evId);

  const validToolCallIds = [...bindings.keys()];
  const invalidIds = new Set<string>();
  for (const a of [...value.claims, ...value.hypotheses]) {
    for (const id of [...a.supportingToolCallIds, ...a.contradictingToolCallIds]) if (!bindings.has(id)) invalidIds.add(id);
  }
  for (const c of value.claims) {
    if (Array.isArray(c.facts)) {
      for (const f of c.facts) {
        if (f && typeof f === 'object' && typeof (f as Record<string, unknown>).toolCallId === 'string') {
          const id = (f as Record<string, unknown>).toolCallId as string;
          if (!bindings.has(id)) invalidIds.add(id);
        }
      }
    }
  }
  if (invalidIds.size) {
    return { ok: false, reason: 'UNKNOWN_TOOL_CALL_ID', detail: 'referenced tool_call_id not found or ambiguous in authorized investigation evidence', invalidToolCallIds: [...invalidIds], validToolCallIds };
  }
  if (value.claims.some(c => !c.supportingToolCallIds.length)) {
    return { ok: false, reason: 'EMPTY_CLAIM_BASIS', detail: 'each claim must cite at least one supportingToolCallIds entry', validToolCallIds };
  }
  if (!value.claims.length && !value.hypotheses.length && (UNGROUNDED_METRIC.test(value.summary) || AFFIRMATIVE_CAUSE.test(value.summary))) {
    return { ok: false, reason: 'UNGROUNDED_SUMMARY', detail: 'summary contains numeric or causal claim without evidence-backed claims/hypotheses' };
  }

  const hasAnyEvidence = currentEvidence.length > 0 || priorEvidence.length > 0;
  const currentEvIdSet = new Set(currentEvidence.map(r => r.id));
  const citedEvIds = new Set<string>();
  for (const a of [...value.claims, ...value.hypotheses]) {
    for (const id of [...a.supportingToolCallIds, ...a.contradictingToolCallIds]) {
      const evId = bindings.get(id);
      if (evId) citedEvIds.add(evId);
    }
  }
  const citedPriorSnapshots = [...citedEvIds]
    .filter(evId => !currentEvIdSet.has(evId))
    .map(evId => snapshotByEvId.get(evId))
    .filter((s): s is ReceiptSnapshot => Boolean(s));
  const summarySnapshots: ReceiptSnapshot[] = [
    ...currentIdx.snapshots,
    ...citedPriorSnapshots.map(p => supersedePriorSnapshot(p, currentIdx.snapshots)),
  ];
  // If no claims/hypotheses cited prior evidence and current run had no evidence, keep all authorized prior resource keys in scope
  const effectiveSummaryPool = summarySnapshots.length ? summarySnapshots : priorIdx.snapshots;

  if (hasAnyEvidence && violatesHardRedlines(value.summary, effectiveSummaryPool)) {
    return { ok: false, reason: 'SUMMARY_REDLINE_HARD', detail: 'summary violates hard evidence consistency or resource scope redline' };
  }

  const itemSnapshots = (a: { supportingToolCallIds: string[]; contradictingToolCallIds: string[] }): ReceiptSnapshot[] => {
    const cited = [...new Set([...a.supportingToolCallIds, ...a.contradictingToolCallIds])]
      .map(id => bindings.get(id))
      .filter((evId): evId is string => Boolean(evId))
      .map(evId => snapshotByEvId.get(evId))
      .filter((s): s is ReceiptSnapshot => Boolean(s));
    const hasCitedPrior = cited.some(s => !currentIdx.snapshots.includes(s));
    const hasCitedCurrent = cited.some(s => currentIdx.snapshots.includes(s));
    // When a claim cites ONLY current-run receipts, check it against current-run receipts (never poisoned by superseded prior faults).
    // When a claim cites prior receipts, check it strictly against its cited receipts + current-run receipts so citing a stale/firing prior receipt cannot mask it.
    if (!hasCitedPrior) return currentIdx.snapshots.length ? currentIdx.snapshots : cited;
    if (!hasCitedCurrent) return [...cited, ...currentIdx.snapshots.map(s => ({ ...s, alerts: null, mysqlActivity: null, hasAvailableMetric: false, availableMetricIds: new Set<string>(), hasStaleMetric: false, staleMetricIds: new Set<string>() }))];
    return [...cited, ...currentIdx.snapshots];
  };

  const keptClaims = hasAnyEvidence ? value.claims.filter(c => !violatesHardRedlines(c.statement, itemSnapshots(c))) : value.claims;
  if (value.claims.length && !keptClaims.length) return { ok: false, reason: 'ALL_CLAIMS_REJECTED', detail: 'all claims violated hard consistency/authority redlines' };
  const keptHypotheses = hasAnyEvidence ? value.hypotheses.filter(h => !violatesHardRedlines(h.statement, itemSnapshots(h))) : value.hypotheses;
  if (!value.claims.length && value.hypotheses.length && !keptHypotheses.length) return { ok: false, reason: 'ALL_HYPOTHESES_REJECTED', detail: 'all hypotheses violated hard consistency/authority redlines' };
  const refsOf = (a: { statement: string; supportingToolCallIds: string[]; contradictingToolCallIds: string[] }) => ({
    statement: a.statement,
    supportingEvidenceIds: [...new Set(a.supportingToolCallIds.map(id => bindings.get(id)!))],
    contradictingEvidenceIds: [...new Set(a.contradictingToolCallIds.map(id => bindings.get(id)!))],
  });
  return {
    ok: true,
    analysis: {
      summary: value.summary,
      claims: keptClaims.map(a => ({ ...refsOf(a), kind: 'inference' })),
      hypotheses: keptHypotheses.map(a => ({ ...refsOf(a), status: 'unknown' })),
      unresolvedQuestions: value.unresolvedQuestions,
      recommendations: value.recommendations.filter(r => !violatesRedline2Authority(r.action)),
    },
  };
}

export function modelAnalysis(content: string, currentEvidence: readonly any[], priorEvidence: readonly any[] = []): ModelAnalysis | null {
  const res = analyzeModelOutput(content, currentEvidence, priorEvidence);
  return res.ok ? res.analysis : null;
}
