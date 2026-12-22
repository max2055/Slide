import type { InvestigationResult } from './contracts.js';
import { isZeroEvidenceClarification, modelAnalysis } from './model-analysis.js';
import { responseHash } from '@slide/agent-core';

const decode = (value: any) => typeof value === 'string' ? JSON.parse(value) : value;
export const rejectedAnalysisCode = 'INVESTIGATION_ANALYSIS_REJECTED';
export const rejectedAnalysisPrefix = '模型最终输出未通过格式或证据引用校验；未发布判断与假设。';
export interface InvestigationStop { stopReason: string; reasonCode: string; source: 'runtime' | 'tool_receipt' | 'checkpoint' | 'legacy'; }
/** Runtime's fatal-tool branch can omit resolution. Only retain machine codes,
 * never arbitrary provider errors, rejected answers or reasoning. */
export function investigationStop(value: any): InvestigationStop {
  const resolution = value.resolution ?? value.terminal_resolution;
  const stopReason = value.stopReason ?? resolution?.kind ?? 'unknown';
  if (resolution?.reasonCode) return { stopReason, reasonCode: resolution.reasonCode, source: value.terminal_resolution ? 'checkpoint' : 'runtime' };
  // Returned tool text does not establish a terminal state. Runtime's actual
  // fatal exception (or the executor's matching thrown-tool receipt) does.
  const errors = value.stopReason === 'tool_error' ? [value.error] : [];
  for (const error of errors) {
    const code = typeof error === 'string' && /^(?:Error:\s*)+(INVESTIGATION_[A-Z0-9_]+)\s*$/.exec(error)?.[1];
    if (code) return { stopReason, reasonCode: code, source: 'tool_receipt' };
  }
  const codes: Record<string, string> = { completed: 'RUNTIME_RESPONSE_READY', response_ready: 'RUNTIME_RESPONSE_READY',
    tool_error: 'TOOL_EXECUTION_FAILED', max_iterations: 'MAX_MODEL_STEPS',
    cancelled: 'CANCELLED_BY_ACTOR', timed_out: 'RUN_DEADLINE', output_limit: 'OUTPUT_LIMIT', error: 'INVESTIGATION_RUNTIME_ERROR' };
  return { stopReason, reasonCode: codes[stopReason] ?? 'INVESTIGATION_RUNTIME_PARTIAL', source: value.stopReason ? 'runtime' : 'legacy' };
}

function hasExecutionAccounting(execution?: any): boolean {
  if (!execution || typeof execution !== 'object' || Array.isArray(execution)) return false;
  return execution.schemaVersion === 1
    || 'usage' in execution
    || 'usageUnknown' in execution
    || 'provider' in execution
    || 'providerAttempts' in execution
    || 'tools' in execution
    || 'lastProviderReceipt' in execution
    || 'lastSummaryReceipt' in execution;
}

export type ContextStopKind = 'legacy' | 'unknown' | 'dispatched_unknown_usage' | 'after_usage' | 'pre_request';

function hasConfirmedDispatch(execution?: any): boolean {
  if (!hasExecutionAccounting(execution)) return false;
  const hasAnyTool = Boolean(execution.tools && Object.values(execution.tools).some((t: any) => t?.status === 'returned' || t?.status === 'running'));
  return Boolean(
    Number(execution.providerAttempts ?? 0) > 0
    || execution.provider != null
    || Boolean(execution.lastProviderReceipt)
    || Boolean(execution.lastSummaryReceipt)
    || hasAnyTool
    || Number(execution.usage?.inputTokens ?? 0) > 0
    || Number(execution.usage?.outputTokens ?? 0) > 0
    || Number(execution.usage?.cachedInputTokens ?? 0) > 0,
  );
}

export function contextStopKind(execution?: any): ContextStopKind {
  if (!hasExecutionAccounting(execution)) return 'legacy';
  const hasRunningTool = Boolean(execution.tools && Object.values(execution.tools).some((t: any) => t?.status === 'running'));
  const dispatched = hasConfirmedDispatch(execution);
  if (execution.usageUnknown || execution.provider != null || hasRunningTool) {
    return dispatched ? 'dispatched_unknown_usage' : 'unknown';
  }
  return dispatched ? 'after_usage' : 'pre_request';
}

export function contextDispatchStatus(execution?: any): 'not_sent' | 'dispatched' | 'unknown' {
  const kind = contextStopKind(execution);
  if (kind === 'pre_request') return 'not_sent';
  if (kind === 'after_usage' || kind === 'dispatched_unknown_usage') return 'dispatched';
  return 'unknown';
}

export function contextRecommendation(kind: ContextStopKind): string {
  if (kind === 'dispatched_unknown_usage') {
    return '此前已向模型发起请求且存在未确认回执或未知用量；请先核对账本对账记录，不要自动重放。';
  }
  if (kind === 'unknown') {
    return '本轮存在未确认的模型回执或未知用量；请先核对账本对账记录，不要自动重放。';
  }
  if (kind === 'legacy') {
    return '历史记录缺少执行与用量明细；请核对原执行记录后再决定是否新建调查。';
  }
  if (kind === 'after_usage') {
    return '本轮部分步骤已调用模型；请核对已保留的检查记录与用量，或新建调查继续。';
  }
  return '此轮未向模型发起请求；请新建调查或减少历史上下文负担后再提交。';
}

export function stopExplanation(code: string, execution?: any): string {
  if (code === 'INVESTIGATION_TOOL_WINDOW_LIMIT') return '工具请求的时间范围超过调查限制，执行已停止';
  if (code === 'CONTEXT_UNRECOVERABLE') {
    const kind = contextStopKind(execution);
    if (kind === 'legacy') return '上下文预算校验未通过，执行已中止（历史记录缺少执行与用量明细，无法确认是否已发送模型请求）；请新建分支调查或精简历史线索后重试';
    if (kind === 'dispatched_unknown_usage') return '后续上下文预算校验未通过，执行已中止（此前已发送模型请求，但存在未确认回执或未知用量，请先核对账本记录，勿自动重放）；请新建分支调查或精简历史线索后重试';
    if (kind === 'unknown') return '上下文预算校验未通过，执行已中止（存在未确认的模型回执或未知用量，请先核对账本记录，勿自动重放）；请新建分支调查或精简历史线索后重试';
    if (kind === 'after_usage') return '后续上下文预算校验未通过，执行已中止（此前已发生的模型调用与用量已按实结算）；请新建分支调查或精简历史线索后重试';
    return '执行前上下文预算校验未通过（模型请求未发送，本次未消耗模型额度）；请新建分支调查或精简历史线索后重试';
  }
  if (/UNKNOWN/.test(code)) return '执行结果尚未确认；原请求不会自动重放';
  if (/CANCEL/.test(code)) return '执行已取消，未确认的结果不会发布';
  if (/DEADLINE|TIMEOUT/.test(code)) return '执行达到时间限制，后续检查未完成';
  if (/BUDGET|MAX_|LIMIT/.test(code)) return '执行达到预算或运行限制，后续检查未完成';
  if (code === 'INVESTIGATION_RUNTIME_PARTIAL') return '执行只完成部分检查；历史记录未保留具体停止原因';
  if (/TOOL/.test(code)) return '工具检查失败，执行已停止';
  return '执行未完成，请核对停止原因与已保留的检查记录';
}

const SAFE_METRIC_ID_RE = /^[a-z][a-z0-9_.-]{0,127}$/;
const DETAILED_QUERY_METRICS_SUMMARY_RE = /^(?:监控指标|查询指标|查询监控指标)/;
const GENERIC_QUERY_METRICS_SUMMARIES = new Set([
  '已读取监控指标',
  '监控样本缺失、过期或覆盖不完整',
  'query_metrics 执行完成',
]);

function sanitizeMetricId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return SAFE_METRIC_ID_RE.test(trimmed) ? trimmed : null;
}

function formatMetricIdList(ids: readonly string[], maxDisplay: number): string {
  const unique = [...new Set(ids)];
  if (!unique.length) return '';
  if (unique.length <= maxDisplay) return unique.join('、');
  return `${unique.slice(0, maxDisplay).join('、')} 等 ${unique.length} 项`;
}

function metricEntryHasSamples(metric: Record<string, unknown>): boolean {
  if (Array.isArray(metric.series)) {
    return metric.series.some((entry) => {
      if (!entry || typeof entry !== 'object') return false;
      const rec = entry as Record<string, unknown>;
      if (Array.isArray(rec.points)) {
        return rec.points.some(point => point && typeof point === 'object'
          && (point as Record<string, unknown>).value !== null
          && (point as Record<string, unknown>).value !== undefined);
      }
      if (Array.isArray(rec.buckets)) {
        return rec.buckets.some(bucket => bucket && typeof bucket === 'object'
          && (bucket as Record<string, unknown>).value !== null
          && (bucket as Record<string, unknown>).value !== undefined);
      }
      return false;
    });
  }
  if (Array.isArray(metric.rows)) {
    return metric.rows.some(row => row && typeof row === 'object'
      && (row as Record<string, unknown>).value !== null
      && (row as Record<string, unknown>).value !== undefined);
  }
  return false;
}

/**
 * Build a concise, strictly sanitized summary for `query_metrics` metric-read results.
 * Only validated metric IDs (`SAFE_METRIC_ID_RE`) and integer counts enter the output.
 */
export function formatQueryMetricsSummary(data: unknown, requestedIds?: readonly string[]): string {
  const obj = data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
  const rawStatus = typeof obj?.status === 'string' ? obj.status.trim().toLowerCase() : '';
  const truncated = obj?.truncated === true;
  const metrics = Array.isArray(obj?.metrics)
    ? obj.metrics.filter((m): m is Record<string, unknown> => Boolean(m && typeof m === 'object' && !Array.isArray(m)))
    : [];

  const metricIds: string[] = [];
  const metricIdSet = new Set<string>();
  const availableIds: string[] = [];
  const partialSampledIds: string[] = [];
  const staleIds: string[] = [];
  const emptyIds: string[] = [];
  const incompleteIds: string[] = [];
  const unavailableIds: string[] = [];

  let availableCount = 0;
  let partialSampledCount = 0;
  let staleCount = 0;
  let emptyCount = 0;
  let incompleteCount = 0;
  let unavailableCount = 0;

  for (const metric of metrics) {
    const def = metric.definition && typeof metric.definition === 'object' && !Array.isArray(metric.definition)
      ? (metric.definition as Record<string, unknown>)
      : null;
    const id = sanitizeMetricId(metric.id ?? def?.id ?? metric.metricId);
    if (id && !metricIdSet.has(id)) {
      metricIdSet.add(id);
      metricIds.push(id);
    }
    const st = typeof metric.status === 'string'
      ? metric.status.trim().toLowerCase()
      : (typeof metric.state === 'string' ? metric.state.trim().toLowerCase() : '');

    if (st === 'available') {
      availableCount++;
      if (id) availableIds.push(id);
    } else if (st === 'stale') {
      staleCount++;
      if (id) staleIds.push(id);
    } else if (st === 'partial') {
      if (metricEntryHasSamples(metric)) {
        partialSampledCount++;
        if (id) partialSampledIds.push(id);
      } else {
        incompleteCount++;
        if (id) incompleteIds.push(id);
      }
    } else if (st === 'empty') {
      emptyCount++;
      if (id) emptyIds.push(id);
    } else {
      unavailableCount++;
      if (id) unavailableIds.push(id);
    }
  }

  const unqueriedIds: string[] = [];
  if (Array.isArray(requestedIds)) {
    const seenRequested = new Set<string>();
    for (const rawId of requestedIds) {
      const id = sanitizeMetricId(rawId);
      if (!id || seenRequested.has(id)) continue;
      seenRequested.add(id);
      if (!metricIdSet.has(id)) unqueriedIds.push(id);
    }
  }

  const allHeaderIds = [...metricIds, ...unqueriedIds];
  const idsParen = allHeaderIds.length > 0 ? `（${formatMetricIdList(allHeaderIds, 4)}）` : '';
  const totalMetrics = metrics.length;
  const sampledCount = availableCount + partialSampledCount;
  const sampledIds = [...availableIds, ...partialSampledIds];
  const missingCount = emptyCount + unavailableCount + incompleteCount;
  const missingIds = [...emptyIds, ...unavailableIds, ...incompleteIds];
  const unqueriedCount = unqueriedIds.length;

  if ((rawStatus === 'empty' && sampledCount === 0 && staleCount === 0 && unavailableCount === 0 && incompleteCount === 0)
    || (totalMetrics > 0 && emptyCount === totalMetrics && !truncated && unqueriedCount === 0)) {
    const missingTotal = Math.max(emptyCount + unqueriedCount, allHeaderIds.length);
    const truncNote = truncated ? '，结果已截断' : '';
    if (allHeaderIds.length > 0) {
      return `查询指标${idsParen}均无样本（0 项有样本，${missingTotal} 项缺失${truncNote}）`;
    }
    if (missingTotal > 0) {
      return `查询监控指标均无样本（0 项有样本，${missingTotal} 项缺失${truncNote}）`;
    }
    return `查询监控指标均无样本（0 项有样本${truncNote}）`;
  }

  if ((rawStatus === 'stale' && sampledCount === 0 && missingCount === 0 && unqueriedCount === 0)
    || (totalMetrics > 0 && staleCount === totalMetrics && unqueriedCount === 0)) {
    const truncNote = truncated ? '，结果已截断' : '';
    if (staleCount > 0) {
      return `查询指标${idsParen}样本已过期（0 项新鲜样本，${staleCount} 项已过期${truncNote}）`;
    }
    return allHeaderIds.length > 0
      ? `查询指标${idsParen}样本已过期`
      : '查询监控指标样本已过期';
  }

  if (rawStatus === 'available' && !truncated && unqueriedCount === 0 && staleCount === 0 && missingCount === 0 && partialSampledCount === 0) {
    if (availableCount > 0) return `监控指标${idsParen}：${availableCount} 项有样本`;
    return allHeaderIds.length > 0 ? `监控指标${idsParen}：已读取（0 项返回）` : '已读取监控指标';
  }

  const bucketCount = Number(sampledCount > 0) + Number(staleCount > 0) + Number(missingCount > 0) + Number(unqueriedCount > 0);
  const showPerBucketIds = bucketCount > 1;
  const parts: string[] = [];

  if (sampledCount > 0) {
    if (partialSampledCount > 0 && availableCount === 0) {
      parts.push(showPerBucketIds && partialSampledIds.length > 0
        ? `${sampledCount} 项有样本但覆盖不完整（${formatMetricIdList(partialSampledIds, 3)}）`
        : `${sampledCount} 项有样本（覆盖不完整）`);
    } else if (partialSampledCount > 0 && availableCount > 0) {
      parts.push(showPerBucketIds && sampledIds.length > 0
        ? `${sampledCount} 项有样本（${formatMetricIdList(sampledIds, 3)}，其中 ${partialSampledCount} 项覆盖不完整：${formatMetricIdList(partialSampledIds, 2)}）`
        : `${sampledCount} 项有样本（其中 ${partialSampledCount} 项覆盖不完整：${formatMetricIdList(partialSampledIds, 3)}）`);
    } else {
      parts.push(showPerBucketIds && availableIds.length > 0
        ? `${sampledCount} 项有样本（${formatMetricIdList(availableIds, 3)}）`
        : `${sampledCount} 项有样本`);
    }
  } else {
    parts.push('0 项有样本');
  }

  if (staleCount > 0) {
    parts.push(showPerBucketIds && staleIds.length > 0
      ? `${staleCount} 项样本已过期（${formatMetricIdList(staleIds, 3)}）`
      : `${staleCount} 项样本已过期`);
  }

  if (missingCount > 0) {
    const missingLabel = incompleteCount > 0 && emptyCount === 0 && unavailableCount === 0
      ? '项覆盖不完整'
      : (incompleteCount > 0 || unavailableCount > 0 ? '项缺失/覆盖不完整' : '项缺失');
    parts.push(showPerBucketIds && missingIds.length > 0
      ? `${missingCount} ${missingLabel}（${formatMetricIdList(missingIds, 3)}）`
      : `${missingCount} ${missingLabel}`);
  }

  if (unqueriedCount > 0) {
    parts.push(`另有 ${unqueriedCount} 项未读取（结果已截断）`);
  } else if (truncated) {
    parts.push(missingCount === 0 && staleCount === 0 && partialSampledCount === 0 ? '结果已截断（覆盖不完整）' : '结果已截断');
  } else if (totalMetrics === 0 && unqueriedCount === 0) {
    parts.push('样本缺失或覆盖不完整');
  }

  return `监控指标${idsParen}：${parts.join('，')}`;
}

export function toolReceiptSummary(name: string | undefined, raw: any): string {
  const labels: Record<string, string> = { query_metrics: '指标检查', get_instance_summary: '资源信息检查',
    get_resource_observations: '正式观测检查', list_active_alerts: '告警检查', get_server_metrics: '服务器指标检查',
    get_server_alerts: '服务器告警检查', get_resource_relations: '资源关系检查' };
  const label = labels[name ?? ''] ?? '只读工具检查';
  // A tool result can be a nonfatal guard/returned error. Only the Run's
  // terminal receipt can say that execution stopped.
  if (typeof raw === 'string' && raw.startsWith('Error:')) return `${label}失败或被阻止；具体原因见关联证据。`;
  if (raw?.success === false || raw?.status === 'error') return `${label}失败；工具返回未提供可用观测，请查看证据详情。`;
  if (raw?.data?.observations?.length === 0) return `${label}已完成；本次查询返回 0 条观测，不能据此判断资源正常。`;
  if (name === 'query_metrics') {
    const rawSummary = typeof raw?.summary === 'string' ? raw.summary.trim() : '';
    if (rawSummary && DETAILED_QUERY_METRICS_SUMMARY_RE.test(rawSummary) && !GENERIC_QUERY_METRICS_SUMMARIES.has(rawSummary)) {
      return rawSummary.slice(0, 1000);
    }
    if (raw?.data && typeof raw.data === 'object' && Array.isArray(raw.data.metrics)) {
      return formatQueryMetricsSummary(raw.data).slice(0, 1000);
    }
  }
  return `${label}已返回${raw?.status === 'warning' ? '（存在证据缺口）' : ''}。${typeof raw?.summary === 'string' ? `工具报告：${raw.summary.slice(0, 1000)}` : '具体观测见关联证据。'}`;
}

function resolveToolVersions(execution: any, available: readonly any[]): Record<string, string> {
  const versions: Record<string, string> = {};
  const recorded = execution?.provenance?.toolVersions;
  if (recorded && typeof recorded === 'object') {
    for (const [name, version] of Object.entries(recorded)) {
      if (typeof version === 'string' && version.trim() && !/^(unknown|unavailable)$/i.test(version)) {
        versions[name] = version.trim();
      }
    }
  }
  if (!Object.keys(versions).length && execution?.tools && typeof execution.tools === 'object') {
    for (const entry of Object.values(execution.tools as Record<string, any>)) {
      if (typeof entry?.name === 'string' && entry.name.trim()
        && typeof entry?.version === 'string' && entry.version.trim()
        && !/^(unknown|unavailable)$/i.test(entry.version)) {
        versions[entry.name.trim()] = entry.version.trim();
      }
    }
  }
  if (!Object.keys(versions).length && available.length > 0) {
    for (const row of available) {
      const meta = decode(row.metadata_json);
      const src = typeof meta?.source === 'string' ? meta.source : '';
      if (src.startsWith('tool:') && typeof meta?.toolName === 'string' && meta.toolName.trim()
        && typeof meta?.toolVersion === 'string' && meta.toolVersion.trim()
        && !/^(unknown|unavailable)$/i.test(meta.toolVersion)) {
        versions[meta.toolName.trim().slice(0, 64)] = meta.toolVersion.trim();
      }
    }
  }
  return versions;
}

function resolveUsageStatus(execution: any): 'available' | 'unavailable' | 'partial' {
  if (!hasExecutionAccounting(execution)) return 'unavailable';
  const hasRunningTool = Boolean(execution.tools && Object.values(execution.tools).some((t: any) => t?.status === 'running'));
  const pendingOrUnknown = Boolean(execution.usageUnknown || execution.provider || hasRunningTool);
  if (!pendingOrUnknown) return 'available';
  const usage = execution.usage;
  const hasKnownSubtotal = usage && Number(usage.totalTokens ?? (Number(usage.inputTokens ?? 0) + Number(usage.outputTokens ?? 0))) > 0;
  return hasKnownSubtotal ? 'partial' : 'unavailable';
}

/** Deterministic receipt summary; tool reports are attributed observations,
 * never model-generated root causes. Expired evidence cannot become new facts. */
export function executionSummary(run: any, subject: InvestigationResult['subject'], evidence: any[]): InvestigationResult {
  const result = decode(run.result_json) ?? {}, execution = result.investigationExecution;
  const terminal = execution?.terminal;
  const reasonCode = result.resolution?.reasonCode ?? terminal?.reasonCode ?? (run.state === 'completed' ? 'RUNTIME_RESPONSE_READY' : 'INVESTIGATION_RUNTIME_PARTIAL');
  const available = evidence.filter(e => !e.expired_at && (!e.expires_at || new Date(e.expires_at).getTime() > Date.now())).slice(0, 100);
  const facts = available.map(e => ({ statement: String(decode(e.metadata_json).summary).slice(0, 4000), evidenceIds: [e.id] }));
  const parsedAnalysis = run.state === 'completed' && typeof result.event?.finalContent === 'string'
    ? modelAnalysis(result.event.finalContent, available) : null;
  // A structurally valid response can only be published without receipts as a clarification.
  const clarificationOnly = available.length === 0 && parsedAnalysis !== null && isZeroEvidenceClarification(parsedAnalysis);
  const analysis = available.length > 0 || clarificationOnly ? parsedAnalysis : null;
  // Never display a rejected candidate as a published analysis. The original
  // terminal event remains immutable; its hash makes this rejection auditable.
  const rejected = run.state === 'completed' && !analysis;
  const ctxStopKind = reasonCode === 'CONTEXT_UNRECOVERABLE' ? contextStopKind(execution) : null;
  const summary = run.state === 'completed'
    ? analysis?.summary ?? `${rejectedAnalysisPrefix}原始输出 SHA256：${responseHash(result.event?.finalContent ?? null)}。`
    : `${stopExplanation(reasonCode, execution)}。`;
  return {
    schemaVersion: 2, subject,
    summary: `${summary}\n已保留 ${facts.length} 项检查记录；根因与业务恢复尚未验证。`,
    facts, hypotheses: [], claims: [], rootCauseVerification: { status: 'unverified' }, problemStatus: 'unconfirmed',
    unresolvedQuestions: [facts.length ? '以上仅表示工具检查与返回内容；观测范围、缺失或过期的证据仍需核对。' : '没有可引用的有效检查证据，不能判断资源健康、根因或恢复。',
      ...(rejected ? ['模型分析未发布：最终输出格式、字段限制或本次有效证据引用不符合要求；原始回执已保留，不自动修复或重放。'] : []),
      ...(run.state === 'completed' ? [] : ['本次未完成后续分析；执行部分完成与业务问题未解决分别记录。'])],
    recommendations: [{ action: reasonCode === 'INVESTIGATION_TOOL_WINDOW_LIMIT'
      ? '按当前时间缩小只读检查窗口，核对采集状态和有效观测；需要时提交新的调查请求。'
      : reasonCode === 'CONTEXT_UNRECOVERABLE'
        ? contextRecommendation(ctxStopKind!)
      : /UNKNOWN/.test(reasonCode) ? '先核对原请求及用量，不重放结果未知的模型或工具调用。'
      : '核对证据覆盖、采集时间和检查失败项；需要时提交新的只读调查，保留原执行记录。', priority: 'medium' }],
    execution: { state: run.state, stopReason: terminal?.stopReason ?? (run.state === 'completed' ? 'completed' : 'unknown'),
      reasonCode: rejected ? rejectedAnalysisCode : clarificationOnly ? 'INVESTIGATION_CLARIFICATION_ONLY' : reasonCode, source: terminal?.source ?? 'legacy',
      ...(reasonCode === 'CONTEXT_UNRECOVERABLE' ? { dispatchStatus: contextDispatchStatus(execution) } : {}) },
    provenance: { modelVersion: execution?.provenance?.modelVersion ?? 'unavailable',
      promptVersion: execution?.provenance?.promptVersion ?? 'unavailable',
      toolVersions: resolveToolVersions(execution, available), runtimeRunId: run.id,
      ...(execution?.provenance?.providerId === undefined ? {} : { providerId: execution.provenance.providerId }),
      ...(execution?.provenance?.routeVersion ? { routeVersion: execution.provenance.routeVersion } : {}),
      ...(execution?.provenance?.inputHash ? { inputHash: execution.provenance.inputHash } : {}),
      usageStatus: resolveUsageStatus(execution) },
    ...(analysis ?? {}),
    createdAt: new Date(run.finished_at).toISOString(),
  };
}
