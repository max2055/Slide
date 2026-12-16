import { tb } from '../validation/typebox-schema.js';
import { unfenceJson } from '@slide/agent-core';
import type { InvestigationResult } from './contracts.js';
import {
  AFFIRMATIVE_CAUSE,
  CLAUSE_SPLIT,
  UNGROUNDED_METRIC,
  extractReceiptSnapshot,
  tbIntEnum,
  violatesHardRedlines,
  violatesRedline2Authority,
  type ReceiptSnapshot,
} from './analysis-redlines.js';

export { extractReceiptSnapshot, violatesHardRedlines, violatesRedline2Authority, type ReceiptSnapshot };

const text = tb.string().trim().min(1).max(2000);
const refs = tb.array(tb.string().min(1).max(128)).max(20);
const hypothesisSchema = tb.strictObject({
  statement: text,
  supportingToolCallIds: refs,
  contradictingToolCallIds: refs.default([]),
});
// Accepts clean analysisVersion: 1 and remains backward-compatible with analysisVersion: 2
// (optional permissive facts[]; extra arbitrary claim keys like `complete` are still rejected).
const claimSchema = tb.strictObject({
  statement: text,
  supportingToolCallIds: refs,
  contradictingToolCallIds: refs.default([]),
  facts: tb.array(tb.unknown()).max(16).optional(),
});

const analysisSchema = tb.strictObject({
  analysisVersion: tbIntEnum([1, 2] as const),
  summary: text,
  claims: tb.array(claimSchema).max(30),
  hypotheses: tb.array(hypothesisSchema).max(20),
  unresolvedQuestions: tb.array(text).max(30),
  recommendations: tb.array(tb.strictObject({
    action: text,
    priority: tb.enum(['low', 'medium', 'high', 'critical']),
  })).max(30),
});

// Provider planning subset advertised to the model: concise analysisVersion 1 output
// without forcing 8-kind strictObject facts[] forms, saving 32K context window budget.
const concise = tb.string().trim().min(1).max(160);
const shortAssertion = tb.strictObject({
  statement: concise,
  supportingToolCallIds: refs.max(4),
  contradictingToolCallIds: refs.max(4),
});
const detailedAssertion = tb.strictObject({
  statement: text.max(800),
  supportingToolCallIds: refs.min(1).max(4),
  contradictingToolCallIds: refs.max(4).optional(),
});
const providerSchema = tb.strictObject({
  analysisVersion: tbIntEnum([1, 2] as const),
  summary: text.max(400),
  claims: tb.array(detailedAssertion).max(16),
  hypotheses: tb.array(shortAssertion).max(2),
  unresolvedQuestions: tb.array(text.max(120)).max(4),
  recommendations: tb.array(tb.strictObject({
    action: text.max(120),
    priority: tb.enum(['low', 'medium', 'high', 'critical']),
  })).max(3),
});

const MODEL_OUTPUT_POLICY = `
zh JSON;8192t.<=4 claims/~2000t;inventory 1/id/~5000t.Use analysisVersion:1.
FS:resource/mount/device/fs_type,raw used/size,unit,observed_at,quality/accuracy/coverage/freshness;pair id/win/time/unit;null/0/fail/stale/partial/unknown literal;size0 no ratio/health.
Cite real tool_call_id from this run;nonempty supportingToolCallIds;no unauthorized resources.
Never claim confirmed healthy/recovered/root-cause-resolved/auto-close;never mask firing/partial/truncated/degraded/active-lock/stale as 0 or available(stale may state last value+time+stale).
Gaps->unresolvedQuestions;no proof:empty arrays,例「证据不足」「请补充时间范围」。
Final schema (extra keys reject analysis): ${JSON.stringify(tb.toJSONSchema(providerSchema))}`;

export const MODEL_ANALYSIS_POLICY = `
1st:current values:query_metrics(1 ID;FS used+size,narrow win,no series_index)|get_resource_observations(limit:4);discover=defs;follow omitted pages.${MODEL_OUTPUT_POLICY}`;

export const MONITORING_ANALYSIS_POLICY = `
Read current values via get_resource_observations or discover the available monitoring IDs with query_metrics before querying one. Use explicit ID, dimension, unit and time in numeric claims. Discovery supplies definitions only. Preserve unsupported, stale and incomplete evidence. Published alert counts cover confirmed, authorized records.${MODEL_OUTPUT_POLICY}`;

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

function isClarificationText(textValue: string): boolean {
  const clauses = textValue.split(/[。！？；，,;\n]+/).map(clause => clause.trim()).filter(Boolean);
  return clauses.length > 0 && clauses.every(clause => clarificationClauses.some(pattern => pattern.test(clause)));
}

type ModelAnalysis = Pick<InvestigationResult, 'summary' | 'claims' | 'hypotheses' | 'unresolvedQuestions' | 'recommendations'>;

export function isZeroEvidenceClarification(analysis: ModelAnalysis): boolean {
  return analysis.claims.length === 0 && analysis.hypotheses.length === 0 && analysis.recommendations.length === 0
    && [analysis.summary, ...analysis.unresolvedQuestions].every(isClarificationText);
}

function buildBindings(evidence: readonly any[]): {
  bindings: Map<string, string>;
  rowsByCallId: Map<string, any>;
} {
  const bindings = new Map<string, string>();
  const rowsByCallId = new Map<string, any>();
  for (const row of evidence) {
    const metadata = typeof row.metadata_json === 'string' ? JSON.parse(row.metadata_json) : row.metadata_json;
    if (typeof metadata?.source === 'string' && metadata.source.startsWith('tool:')) {
      const callId = metadata.source.slice(5);
      bindings.set(callId, row.id);
      rowsByCallId.set(callId, row);
    }
  }
  return { bindings, rowsByCallId };
}

/**
 * The model supplies advisory inferences, never authority or database identities.
 * Enforces the 3 Hard Redlines (authentic authorized bindings, no unauthorized recovery/auto-close,
 * no masking degraded/incomplete/active-fault/stale receipts) without single-flaw whole-document destruction.
 */
export function modelAnalysis(content: string, evidence: readonly any[]): ModelAnalysis | null {
  let input: unknown;
  if (Buffer.byteLength(content) > 128_000) return null;
  try { input = JSON.parse(unfenceJson(content)); } catch { return null; }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;

  const parsed = analysisSchema.safeParse(input);
  if (!parsed.success) return null;
  const value = parsed.data;
  const { bindings, rowsByCallId } = buildBindings(evidence);

  // Redline 1 (whole-doc reject): every cited toolCallId MUST exist in this run's authorized receipts.
  if ([...value.claims, ...value.hypotheses].some(a =>
    [...a.supportingToolCallIds, ...a.contradictingToolCallIds].some(id => !bindings.has(id)),
  )) {
    return null;
  }
  // For backward-compatible V2 facts[], any object carrying toolCallId must also bind to this run.
  if (value.claims.some(c => Array.isArray(c.facts) && c.facts.some(f =>
    f && typeof f === 'object' && typeof (f as Record<string, unknown>).toolCallId === 'string'
    && !bindings.has((f as Record<string, unknown>).toolCallId as string),
  ))) {
    return null;
  }
  if (value.claims.some(a => !a.supportingToolCallIds.length)) return null;

  // Zero-evidence guard: reject ungrounded metric/causal summaries when no claims/hypotheses exist.
  if (value.claims.length === 0 && value.hypotheses.length === 0
    && (UNGROUNDED_METRIC.test(value.summary) || AFFIRMATIVE_CAUSE.test(value.summary))) {
    return null;
  }

  const allRunSnapshots: ReceiptSnapshot[] = [...bindings.keys()].map(id =>
    extractReceiptSnapshot(id, rowsByCallId.get(id)),
  );

  // Whole-doc reject if `summary` violates Redline 2 (authority) or (with evidence) Redlines 1-resource / 3.
  if (evidence.length > 0) {
    if (violatesHardRedlines(value.summary, allRunSnapshots)) return null;
  } else if (violatesRedline2Authority(value.summary)) {
    return null;
  }

  // Cancel "single minor flaw destroys entire response":
  // Evaluate each claim against ALL authorized run receipts; strip an individual offending claim
  // while preserving valid claims, hypotheses and recommendations (rejecting whole doc only if
  // every claim in a non-empty claims[] failed hard redlines).
  const keptClaims = evidence.length > 0
    ? value.claims.filter(c => !violatesHardRedlines(c.statement, allRunSnapshots))
    : value.claims;
  if (value.claims.length > 0 && keptClaims.length === 0) return null;

  const keptHypotheses = evidence.length > 0
    ? value.hypotheses.filter(h => !violatesHardRedlines(h.statement, allRunSnapshots))
    : value.hypotheses;
  if (value.claims.length === 0 && value.hypotheses.length > 0 && keptHypotheses.length === 0) return null;
  const keptRecommendations = value.recommendations.filter(r => !violatesRedline2Authority(r.action));

  const references = (a: { statement: string; supportingToolCallIds: string[]; contradictingToolCallIds: string[] }) => ({
    statement: a.statement,
    supportingEvidenceIds: [...new Set(a.supportingToolCallIds.map(id => bindings.get(id)!))],
    contradictingEvidenceIds: [...new Set(a.contradictingToolCallIds.map(id => bindings.get(id)!))],
  });

  return {
    summary: value.summary,
    claims: keptClaims.map(a => ({ ...references(a), kind: 'inference' })),
    hypotheses: keptHypotheses.map(a => ({ ...references(a), status: 'unknown' })),
    unresolvedQuestions: value.unresolvedQuestions,
    recommendations: keptRecommendations,
  };
}
