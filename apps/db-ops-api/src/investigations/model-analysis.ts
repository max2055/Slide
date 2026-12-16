import { tb, type TbInfer } from '../validation/typebox-schema.js';
import { unfenceJson } from '@slide/agent-core';
import type { InvestigationResult } from './contracts.js';
import {
  ProviderStructuredFactSchema,
  StructuredFactSchema,
  diagnoseStructuredFactSchema,
  diagnoseV2NarrativeGuardrails,
  extractReceiptSnapshot,
  tbIntEnum,
  verifyStructuredFact,
  type ReceiptSnapshot,
  type StructuredFact,
} from './structured-facts.js';
import {
  AFFIRMATIVE_CAUSE,
  CLAUSE_SPLIT,
  UNGROUNDED_METRIC,
  buildEvidenceProfile,
  violatesEvidenceGrounding,
  type EvidenceProfile,
} from './legacy-text-grounding.js';

export {
  StructuredFactSchema,
  extractReceiptSnapshot,
  verifyStructuredFact,
  type ReceiptSnapshot,
  type StructuredFact,
};

const text = tb.string().trim().min(1).max(2000);
const refs = tb.array(tb.string().min(1).max(128)).max(20);
const assertionV1 = tb.strictObject({ statement: text, supportingToolCallIds: refs, contradictingToolCallIds: refs });
const assertionV2 = tb.strictObject({
  statement: text,
  supportingToolCallIds: refs,
  contradictingToolCallIds: refs.default([]),
  facts: tb.array(StructuredFactSchema).min(1).max(8),
});

const schemaV1 = tb.strictObject({
  analysisVersion: tb.literal(1),
  summary: text,
  claims: tb.array(assertionV1).max(30),
  hypotheses: tb.array(assertionV1).max(20),
  unresolvedQuestions: tb.array(text).max(30),
  recommendations: tb.array(tb.strictObject({ action: text, priority: tb.enum(['low', 'medium', 'high', 'critical']) })).max(30),
});

const schemaV2 = tb.strictObject({
  analysisVersion: tb.literal(2),
  summary: text,
  claims: tb.array(assertionV2).max(30),
  hypotheses: tb.array(assertionV1).max(20),
  unresolvedQuestions: tb.array(text).max(30),
  recommendations: tb.array(tb.strictObject({ action: text, priority: tb.enum(['low', 'medium', 'high', 'critical']) })).max(30),
});

// Provider planning is a strict subset of the publication contract. Accepts
// analysisVersion 2 (preferred, with structured claim facts) and retains
// analysisVersion 1 compatibility for existing contract tests and replays.
const concise = tb.string().trim().min(1).max(160);
const shortAssertion = assertionV1.extend({ statement: concise, supportingToolCallIds: refs.max(4), contradictingToolCallIds: refs.max(4) });
// A requested per-dimension inventory must fit without merging identities or
// dropping raw values to satisfy a short narrative's four-claim limit.
const detailedAssertion = shortAssertion.extend({
  statement: text.max(800),
  supportingToolCallIds: refs.min(1).max(4),
  contradictingToolCallIds: refs.max(4).optional(),
  facts: tb.array(ProviderStructuredFactSchema).min(1).max(8).optional(),
});
const providerSchema = tb.strictObject({
  analysisVersion: tbIntEnum([1, 2] as const),
  summary: text.max(400),
  claims: tb.array(detailedAssertion).max(16),
  hypotheses: tb.array(shortAssertion).max(2),
  unresolvedQuestions: tb.array(text.max(120)).max(4),
  recommendations: tb.array(tb.strictObject({ action: text.max(120), priority: tb.enum(['low', 'medium', 'high', 'critical']) })).max(3),
});

const MODEL_OUTPUT_POLICY = `
zh JSON;8192t.<=4 claims/~2000t;inventory 1/id/~5000t.
v2 facts[] MUST set kind,toolCallId+kind fields(opt resource;stale/empty/partial ONLY on receipt flag):
metric_point(metricId,value,time?,dimension?,unit?);metric_summary(metricId,stat:peak|trough|latest|point_count|series_count|input_points|valid_points|null_points|output_points|preview_point_count|receipt_point_count|max_gap_ms|trailing_gap_ms,value,time?,from?,to?,dimension?,scope:series|metric_total|other_series?,excludeDimension?,unit?,truncated?);alert_snapshot(returnedCount,exactTotal?,partial?,truncated?);alert_item(alertId,status?,severity?,threshold?,startedAt?);mysql_activity_section(section:sessions|session_states|active_transactions|lock_wait_chains,instanceId?,observedAt?,degraded?,truncated?,sessionsTotal?,sleepCount?,queryCount?,activeTransactionsCount?,waitersCount?,waitEdgesCount?,hasCycle?,graphComplete?,rootBlockerSessionId?);relation_set(count,targetResources?);evidence_gap(gapType:degraded_section|partial_scope|truncated|stale_metric|empty_window|catalog_only|missing_metric|snapshot_window_mismatch|unsupported,metricId?,section?);general_observation(note?).
FS:resource/mount/device/fs_type,raw used/size,unit,observed_at,quality/accuracy/coverage/freshness;pair id/win/time/unit;null/0/fail/stale/partial/unknown literal;size0 no ratio/health. Gaps->unresolvedQuestions;no proof:empty arrays,例「证据不足」「请补充时间范围」。
Cite tool_call_id;verbatim IDs/thresholds;nonempty supportingToolCallIds;no runtime_*/old/omitted;unknown!=healthy;no unreturned args/idx.
Final schema (facts[] keeps kind fields;other extra keys reject analysis): ${JSON.stringify(tb.toJSONSchema(providerSchema))}`;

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
  const clauses = textValue.split(CLAUSE_SPLIT).map(clause => clause.trim()).filter(Boolean);
  return clauses.length > 0 && clauses.every(clause => clarificationClauses.some(pattern => pattern.test(clause)));
}

type ModelAnalysis = Pick<InvestigationResult, 'summary' | 'claims' | 'hypotheses' | 'unresolvedQuestions' | 'recommendations'>;

export interface ModelAnalysisDiagnosis {
  accepted: boolean;
  analysisVersion: 1 | 2 | null;
  analysis: ModelAnalysis | null;
  issues: string[];
  validToolCallIds: string[];
}

export function isZeroEvidenceClarification(analysis: ModelAnalysis): boolean {
  return analysis.claims.length === 0 && analysis.hypotheses.length === 0 && analysis.recommendations.length === 0
    && [analysis.summary, ...analysis.unresolvedQuestions].every(isClarificationText);
}

function buildBindings(evidence: readonly any[]): {
  bindings: Map<string, string>;
  rowsByCallId: Map<string, any>;
  toolNamesByCallId: Map<string, string>;
} {
  const bindings = new Map<string, string>();
  const rowsByCallId = new Map<string, any>();
  const toolNamesByCallId = new Map<string, string>();
  for (const row of evidence) {
    const metadata = typeof row.metadata_json === 'string' ? JSON.parse(row.metadata_json) : row.metadata_json;
    if (typeof metadata?.source === 'string' && metadata.source.startsWith('tool:')) {
      const callId = metadata.source.slice(5);
      bindings.set(callId, row.id);
      rowsByCallId.set(callId, row);
      if (typeof metadata?.toolName === 'string' && metadata.toolName.trim()) {
        toolNamesByCallId.set(callId, metadata.toolName.trim());
      }
    }
  }
  return { bindings, rowsByCallId, toolNamesByCallId };
}

/** Deterministic, secret-free feedback prompt for bounded 1-retry V2 repair. */
export function buildDeterministicRepairPrompt(
  diagnosis: Pick<ModelAnalysisDiagnosis, 'issues' | 'validToolCallIds'>,
  evidence: readonly any[],
): string {
  const { toolNamesByCallId, bindings } = buildBindings(evidence);
  const validIds = diagnosis.validToolCallIds.length > 0 ? diagnosis.validToolCallIds : [...bindings.keys()];
  const idLines = validIds.slice(0, 20).map(id => {
    const toolName = toolNamesByCallId.get(id);
    return `- ${id}${toolName ? ` (${toolName})` : ''}`;
  });
  const issueLines = diagnosis.issues.slice(0, 8).map((iss, idx) => `${idx + 1}. ${iss}`);
  return [
    '你上一条 analysisVersion=2 输出未通过确定性校验，请仅基于本轮已有工具回执做最小修正并直接输出合法 JSON（不要调用任何工具，不要编造回执外数字/告警/时间戳，不要在正文回显 limit 等请求参数）：',
    '校验失败项：',
    ...issueLines,
    '本轮可用 tool_call_id：',
    ...idLines,
  ].join('\n');
}

/** The model supplies text, never authority or database identities. References
 * resolve exclusively through available evidence from the terminal execution. */
export function diagnoseModelAnalysis(content: string, evidence: readonly any[]): ModelAnalysisDiagnosis {
  const { bindings } = buildBindings(evidence);
  const validToolCallIds = [...bindings.keys()];
  const fail = (version: 1 | 2 | null, issues: string[]): ModelAnalysisDiagnosis => ({
    accepted: false,
    analysisVersion: version,
    analysis: null,
    issues: issues.slice(0, 8),
    validToolCallIds,
  });

  if (Buffer.byteLength(content) > 128_000) return fail(null, ['OUTPUT_TOO_LARGE: exceeds 128000 bytes']);
  let input: unknown;
  try { input = JSON.parse(unfenceJson(content)); } catch { return fail(null, ['INVALID_JSON: final output must be valid JSON']); }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return fail(null, ['INVALID_ROOT_TYPE: root JSON value must be an object']);
  }

  const version = (input as Record<string, unknown>).analysisVersion;
  if (version === 2) {
    return verifyAnalysisV2(input, evidence, validToolCallIds);
  }
  if (version === 1) {
    const v1 = verifyAnalysisV1(input, evidence);
    return v1
      ? { accepted: true, analysisVersion: 1, analysis: v1, issues: [], validToolCallIds }
      : fail(1, ['V1_ANALYSIS_REJECTED']);
  }
  return fail(null, [`UNSUPPORTED_ANALYSIS_VERSION: ${JSON.stringify(version)}`]);
}

export function modelAnalysis(content: string, evidence: readonly any[]): ModelAnalysis | null {
  return diagnoseModelAnalysis(content, evidence).analysis;
}

function pushIssue(issues: string[], msg: string): void {
  if (issues.length < 8 && !issues.includes(msg)) issues.push(msg);
}

function verifyAnalysisV2(
  input: unknown,
  evidence: readonly any[],
  validToolCallIds: string[],
): ModelAnalysisDiagnosis {
  const issues: string[] = [];
  const { bindings, rowsByCallId } = buildBindings(evidence);
  const snapshotsByCallId = new Map<string, ReceiptSnapshot>();
  const getSnapshot = (callId: string): ReceiptSnapshot => {
    let snap = snapshotsByCallId.get(callId);
    if (!snap) {
      snap = extractReceiptSnapshot(callId, rowsByCallId.get(callId));
      snapshotsByCallId.set(callId, snap);
    }
    return snap;
  };
  const legacyProfileCache = new Map<string, EvidenceProfile>();
  const getLegacyProfile = (callId: string): EvidenceProfile => {
    let prof = legacyProfileCache.get(callId);
    if (!prof) {
      prof = buildEvidenceProfile(rowsByCallId.get(callId), callId);
      legacyProfileCache.set(callId, prof);
    }
    return prof;
  };

  const parsed = schemaV2.safeParse(input);
  if (!parsed.success) {
    const rawClaims = Array.isArray((input as any)?.claims) ? ((input as any).claims as any[]) : [];
    for (const iss of parsed.error.issues) {
      const p = iss.path;
      if (p[0] === 'claims' && typeof p[1] === 'number' && p[2] === 'facts' && typeof p[3] === 'number') {
        const rawFact = rawClaims[p[1]]?.facts?.[p[3]];
        const detail = diagnoseStructuredFactSchema(rawFact) ?? iss.message;
        pushIssue(issues, `claims[${p[1]}].facts[${p[3]}] SCHEMA_ERROR: ${detail}`);
      } else {
        pushIssue(issues, `${p.length ? p.join('.') : 'root'} SCHEMA_ERROR: ${iss.message}`);
      }
    }
    // Also surface any deterministic fact verification / narrative issues on otherwise valid facts
    // so a single bounded repair retry can fix all issues at once.
    for (let ci = 0; ci < rawClaims.length && issues.length < 8; ci++) {
      const rawClaim = rawClaims[ci];
      if (!rawClaim || typeof rawClaim !== 'object') continue;
      const supIds: string[] = Array.isArray(rawClaim.supportingToolCallIds)
        ? rawClaim.supportingToolCallIds.filter((x: unknown): x is string => typeof x === 'string')
        : [];
      for (const id of supIds) {
        if (!bindings.has(id)) pushIssue(issues, `claims[${ci}].supportingToolCallIds UNKNOWN_TOOL_CALL_ID(${id})`);
      }
      const rawFacts = Array.isArray(rawClaim.facts) ? rawClaim.facts : [];
      const validFacts: StructuredFact[] = [];
      for (let fi = 0; fi < rawFacts.length && issues.length < 8; fi++) {
        const sp = StructuredFactSchema.safeParse(rawFacts[fi]);
        if (!sp.success) continue;
        if (!supIds.includes(sp.data.toolCallId)) {
          pushIssue(issues, `claims[${ci}].facts[${fi}] TOOL_CALL_ID_NOT_IN_CLAIM(${sp.data.toolCallId})`);
          continue;
        }
        if (!bindings.has(sp.data.toolCallId)) {
          pushIssue(issues, `claims[${ci}].facts[${fi}] UNKNOWN_TOOL_CALL_ID(${sp.data.toolCallId})`);
          continue;
        }
        const verdict = verifyStructuredFact(sp.data, getSnapshot(sp.data.toolCallId));
        if (verdict.ok === false) {
          pushIssue(issues, `claims[${ci}].facts[${fi}] ${verdict.reason}`);
        } else {
          validFacts.push(sp.data);
        }
      }
      if (typeof rawClaim.statement === 'string' && supIds.length > 0 && supIds.every(id => bindings.has(id))) {
        const snaps = supIds.map(id => getSnapshot(id));
        const narErr = diagnoseV2NarrativeGuardrails(rawClaim.statement, validFacts, snaps);
        if (narErr) pushIssue(issues, `claims[${ci}].statement ${narErr}`);
      }
    }
    return {
      accepted: false,
      analysisVersion: 2,
      analysis: null,
      issues: issues.length > 0 ? issues : ['SCHEMA_V2_INVALID'],
      validToolCallIds,
    };
  }

  const value = parsed.data;
  for (let ci = 0; ci < value.claims.length; ci++) {
    const a = value.claims[ci];
    if (!a.supportingToolCallIds.length) {
      pushIssue(issues, `claims[${ci}].supportingToolCallIds EMPTY_SUPPORTING_TOOL_CALL_IDS`);
    }
    for (const id of [...a.supportingToolCallIds, ...a.contradictingToolCallIds]) {
      if (!bindings.has(id)) pushIssue(issues, `claims[${ci}] UNKNOWN_TOOL_CALL_ID(${id})`);
    }
  }
  for (let hi = 0; hi < value.hypotheses.length; hi++) {
    const a = value.hypotheses[hi];
    for (const id of [...a.supportingToolCallIds, ...a.contradictingToolCallIds]) {
      if (!bindings.has(id)) pushIssue(issues, `hypotheses[${hi}] UNKNOWN_TOOL_CALL_ID(${id})`);
    }
  }
  if (value.claims.length === 0 && value.hypotheses.length === 0
    && (UNGROUNDED_METRIC.test(value.summary) || AFFIRMATIVE_CAUSE.test(value.summary))) {
    pushIssue(issues, 'summary UNGROUNDED_METRIC_OR_CAUSE_WITHOUT_CLAIMS');
  }

  const allVerifiedFacts: StructuredFact[] = [];
  for (let ci = 0; ci < value.claims.length; ci++) {
    const claim = value.claims[ci];
    const claimCallIds = new Set(claim.supportingToolCallIds);
    const allClaimRefsKnown = claim.supportingToolCallIds.every(id => bindings.has(id));
    const claimSnapshots = allClaimRefsKnown ? claim.supportingToolCallIds.map(id => getSnapshot(id)) : [];
    let onlyGeneralOnTelemetry = true;

    for (let fi = 0; fi < claim.facts.length; fi++) {
      const fact = claim.facts[fi];
      // Every structured fact MUST bind to a single authorized toolCallId listed in this claim's supportingToolCallIds.
      if (!claimCallIds.has(fact.toolCallId)) {
        pushIssue(issues, `claims[${ci}].facts[${fi}] TOOL_CALL_ID_NOT_IN_CLAIM(${fact.toolCallId})`);
        continue;
      }
      if (!bindings.has(fact.toolCallId)) {
        pushIssue(issues, `claims[${ci}].facts[${fi}] UNKNOWN_TOOL_CALL_ID(${fact.toolCallId})`);
        continue;
      }
      const receipt = getSnapshot(fact.toolCallId);
      const verdict = verifyStructuredFact(fact, receipt);
      if (verdict.ok === false) {
        pushIssue(issues, `claims[${ci}].facts[${fi}] ${verdict.reason}`);
        continue;
      }
      if (fact.kind !== 'general_observation' || !receipt.hasStructuredTelemetry) {
        onlyGeneralOnTelemetry = false;
      }
      allVerifiedFacts.push(fact);
    }

    if (allClaimRefsKnown && claimSnapshots.length > 0) {
      // Lightweight high-precision red-line guardrail on narrative statement (anti-contradiction & anti-masking)
      const narErr = diagnoseV2NarrativeGuardrails(claim.statement, claim.facts, claimSnapshots);
      if (narErr) {
        pushIssue(issues, `claims[${ci}].statement ${narErr}`);
      }

      // Anti-cheat guard: if a claim only attached `general_observation` to a structured telemetry receipt
      // (metrics/alerts/mysql_activity/relations), fall back to full strict grounding against that receipt.
      if (onlyGeneralOnTelemetry && claimSnapshots.some(s => s.hasStructuredTelemetry)) {
        const legacyEntries = claim.supportingToolCallIds.map(id => getLegacyProfile(id));
        if (violatesEvidenceGrounding(claim.statement, legacyEntries)) {
          pushIssue(issues, `claims[${ci}].statement GENERAL_OBSERVATION_ONLY_ON_TELEMETRY_FAILED_GROUNDING`);
        }
      }
    }
  }

  const allCitedIds = value.claims.length > 0
    ? [...new Set(value.claims.flatMap(c => c.supportingToolCallIds))].filter(id => bindings.has(id))
    : [...bindings.keys()];
  if (evidence.length > 0 && allCitedIds.length > 0) {
    const allSnapshots = allCitedIds.map(id => getSnapshot(id));
    const sumErr = diagnoseV2NarrativeGuardrails(value.summary, allVerifiedFacts, allSnapshots);
    if (sumErr) {
      pushIssue(issues, `summary ${sumErr}`);
    }
  }

  if (issues.length > 0) {
    return {
      accepted: false,
      analysisVersion: 2,
      analysis: null,
      issues,
      validToolCallIds,
    };
  }

  const references = (a: { statement: string; supportingToolCallIds: string[]; contradictingToolCallIds: string[] }) => ({
    statement: a.statement,
    supportingEvidenceIds: [...new Set(a.supportingToolCallIds.map(id => bindings.get(id)!))],
    contradictingEvidenceIds: [...new Set(a.contradictingToolCallIds.map(id => bindings.get(id)!))],
  });
  return {
    accepted: true,
    analysisVersion: 2,
    analysis: {
      summary: value.summary,
      claims: value.claims.map(a => ({ ...references(a), kind: 'inference' })),
      hypotheses: value.hypotheses.map(a => ({ ...references(a), status: 'unknown' })),
      unresolvedQuestions: value.unresolvedQuestions,
      recommendations: value.recommendations,
    },
    issues: [],
    validToolCallIds,
  };
}

function verifyAnalysisV1(input: unknown, evidence: readonly any[]): ModelAnalysis | null {
  const parsed = schemaV1.safeParse(input);
  if (!parsed.success) return null;
  const value = parsed.data;
  const { bindings, rowsByCallId } = buildBindings(evidence);
  const evidenceEntries = new Map<string, EvidenceProfile>();
  for (const [callId, row] of rowsByCallId.entries()) {
    evidenceEntries.set(callId, buildEvidenceProfile(row, callId));
  }
  if ([...value.claims, ...value.hypotheses].some(a =>
    [...a.supportingToolCallIds, ...a.contradictingToolCallIds].some(id => !bindings.has(id)),
  )) {
    return null;
  }
  // A claim needs an observed basis even though it remains an inference.
  if (value.claims.some(a => !a.supportingToolCallIds.length)) return null;
  if (value.claims.length === 0 && value.hypotheses.length === 0
    && (UNGROUNDED_METRIC.test(value.summary) || AFFIRMATIVE_CAUSE.test(value.summary))) {
    return null;
  }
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
  const references = (a: TbInfer<typeof assertionV1>) => ({
    statement: a.statement,
    supportingEvidenceIds: [...new Set(a.supportingToolCallIds.map(id => bindings.get(id)!))],
    contradictingEvidenceIds: [...new Set(a.contradictingToolCallIds.map(id => bindings.get(id)!))],
  });
  return {
    summary: value.summary,
    claims: value.claims.map(a => ({ ...references(a), kind: 'inference' })),
    hypotheses: value.hypotheses.map(a => ({ ...references(a), status: 'unknown' })),
    unresolvedQuestions: value.unresolvedQuestions,
    recommendations: value.recommendations,
  };
}
