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

export function isZeroEvidenceClarification(analysis: ModelAnalysis): boolean {
  return !analysis.claims.length && !analysis.hypotheses.length && !analysis.recommendations.length
    && [analysis.summary, ...analysis.unresolvedQuestions].every(isClarificationText);
}

export function modelAnalysis(content: string, evidence: readonly any[]): ModelAnalysis | null {
  let input: unknown;
  if (Buffer.byteLength(content) > 128_000) return null;
  try { input = JSON.parse(unfenceJson(content)); } catch { return null; }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const parsed = analysisSchema.safeParse(input);
  if (!parsed.success) return null;
  const value = parsed.data;
  const bindings = new Map<string, string>(), rowsByCallId = new Map<string, any>();
  for (const row of evidence) {
    const meta = typeof row.metadata_json === 'string' ? JSON.parse(row.metadata_json) : row.metadata_json;
    if (typeof meta?.source === 'string' && meta.source.startsWith('tool:')) {
      const callId = meta.source.slice(5);
      bindings.set(callId, row.id); rowsByCallId.set(callId, row);
    }
  }
  if ([...value.claims, ...value.hypotheses].some(a => [...a.supportingToolCallIds, ...a.contradictingToolCallIds].some(id => !bindings.has(id)))) return null;
  if (value.claims.some(c => !c.supportingToolCallIds.length || (Array.isArray(c.facts) && c.facts.some(f =>
    f && typeof f === 'object' && typeof (f as Record<string, unknown>).toolCallId === 'string' && !bindings.has((f as Record<string, unknown>).toolCallId as string))))) return null;
  if (!value.claims.length && !value.hypotheses.length && (UNGROUNDED_METRIC.test(value.summary) || AFFIRMATIVE_CAUSE.test(value.summary))) return null;

  const snapshots: ReceiptSnapshot[] = [...bindings.keys()].map(id => extractReceiptSnapshot(id, rowsByCallId.get(id)));
  if (evidence.length ? violatesHardRedlines(value.summary, snapshots) : violatesRedline2Authority(value.summary)) return null;

  const keptClaims = evidence.length ? value.claims.filter(c => !violatesHardRedlines(c.statement, snapshots)) : value.claims;
  if (value.claims.length && !keptClaims.length) return null;
  const keptHypotheses = evidence.length ? value.hypotheses.filter(h => !violatesHardRedlines(h.statement, snapshots)) : value.hypotheses;
  if (!value.claims.length && value.hypotheses.length && !keptHypotheses.length) return null;
  const refsOf = (a: { statement: string; supportingToolCallIds: string[]; contradictingToolCallIds: string[] }) => ({
    statement: a.statement,
    supportingEvidenceIds: [...new Set(a.supportingToolCallIds.map(id => bindings.get(id)!))],
    contradictingEvidenceIds: [...new Set(a.contradictingToolCallIds.map(id => bindings.get(id)!))],
  });
  return {
    summary: value.summary,
    claims: keptClaims.map(a => ({ ...refsOf(a), kind: 'inference' })),
    hypotheses: keptHypotheses.map(a => ({ ...refsOf(a), status: 'unknown' })),
    unresolvedQuestions: value.unresolvedQuestions,
    recommendations: value.recommendations.filter(r => !violatesRedline2Authority(r.action)),
  };
}
