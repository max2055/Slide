import { hasSlidePermission } from '../app-settings.ts';
import './operations-actions.ts';
import '../components/system-investigation-facts.ts';
import { resourceDetailUrl } from '../components/resource-investigation-links.ts';
import { navigateWorkbenchLink, openWorkbenchRecord, returnToWorkbench } from '../workbench-position.ts';
import { workspaceReturnTo } from '../workbench-routing.ts';
import { html, nothing, type TemplateResult } from 'lit';
import { AsyncDirective, directive } from 'lit/async-directive.js';
import { investigationSubject, recordExcerpt } from './record-summary.ts';
import type { InvestigationMessage } from '../controllers/investigation-api.ts';
import { friendlyResourceName, investigationMessages, investigationRunMessages, resultEvidenceIdsOf, type InvestigationsController } from '../controllers/investigations.ts';
import { tabKeydown } from './workspace-ui.ts';
import type { MessageProjection } from '../../../../../packages/agent-core/src/message-projection.ts';
import { messagePartsRenderRows, messagePartsToolOutputs } from '../chat/message-normalizer.ts';
import { renderMessageGroup } from '../chat/grouped-render.ts';
import { displayTime } from './diagnosis-presentation.ts';
import { apiClient } from '../../../api/index.ts';
import '../components/investigation-context.ts';
import '../components/investigation-feedback.ts';
import '../components/investigation-operation-context.ts';
import '../components/investigation-supplement.ts';
import '../components/investigation-handoff.ts';
import '../components/investigation-workflow.ts';
import { extractInvestigationSourceEvents, extractInvestigationWorkflowEventIds, safeHertzBeatSourceLink, type UnifiedSourceEventRef } from '../components/investigation-source-events.ts';
import type { RetestRecoveryPrefill } from '../components/investigation-workflow.ts';
import type { InvestigationFeedbackPrefill } from '../components/investigation-feedback.ts';

export type InvestigationDetailTab = 'evidence' | 'actions' | 'notes' | 'process';
export type InvestigationContinueMode = 'freeform' | 'gap';

const runPhaseLabels: Record<string, string> = {
  preparing: '准备上下文',
  waiting_model: '等待模型推理',
  generating: '生成分析结论',
  tools: '执行只读取证工具',
  approval: '等待授权确认',
  retrying: '重试恢复中',
  saving: '保存调查结果',
};

const toolFriendlyLabels: Record<string, string> = {
  query_metrics: '查询监控指标',
  read_mysql_activity: '读取 MySQL 会话与锁链',
  list_active_alerts: '查询活跃告警',
  get_resource_observations: '读取资源观测',
  list_resource_relations: '查询资源关系',
  read_database_logs: '读取数据库日志',
  read_host_metrics: '读取主机指标',
  read_sql_explain: '分析 SQL 执行计划',
};

function describeActiveRunProgress(projection?: MessageProjection): string {
  if (!projection) return '';
  const settledToolIds = new Set(
    projection.parts
      .filter(row => row.part.type === 'tool_result')
      .map(row => row.part.type === 'tool_result' ? row.part.toolCallId : ''),
  );
  const toolParts = projection.parts.filter(row => row.part.type === 'tool_call');
  const isFinishedTool = (row: (typeof toolParts)[number]): boolean => {
    if (row.part.type !== 'tool_call') return false;
    const phase = row.part.tool?.phase;
    return phase === 'settled'
      || phase === 'persisted'
      || row.part.status === 'completed'
      || row.part.status === 'failed'
      || row.part.status === 'discarded'
      || Boolean(row.part.durable)
      || settledToolIds.has(row.part.call.id);
  };
  const isActiveTool = (row: (typeof toolParts)[number]): boolean => {
    if (row.part.type !== 'tool_call' || isFinishedTool(row)) return false;
    const phase = row.part.tool?.phase;
    return phase === 'running' || phase === 'queued' || phase === 'planned';
  };
  const activeTool = [...toolParts].reverse().find(isActiveTool);
  const finishedTools = toolParts.filter(isFinishedTool);
  const lastFinishedTool = finishedTools.at(-1);
  const formatTool = (row: (typeof toolParts)[number] | undefined): string => {
    if (!row || row.part.type !== 'tool_call') return '';
    const rawName = row.part.tool?.name || row.part.call.function.name;
    if (!rawName) return '';
    return toolFriendlyLabels[rawName] ? `${toolFriendlyLabels[rawName]}（${rawName}）` : rawName;
  };
  const hydratedWithoutLivePhase = projection.phase === 'preparing' && projection.parts.length > 0 && !activeTool;
  const phaseText = hydratedWithoutLivePhase
    ? '当前阶段：分析进行中（实时阶段未同步）'
    : `当前步骤：${runPhaseLabels[projection.phase] ?? '执行分析'}`;
  const activeToolText = formatTool(activeTool);
  const lastFinishedText = formatTool(lastFinishedTool);
  const completedCount = finishedTools.length;
  const toolSuffix = activeToolText
    ? ` · 当前工具：${activeToolText}${completedCount > 0 ? `（已完成 ${completedCount} 项取证）` : ''}`
    : lastFinishedText
      ? ` · 最近一次取证：${lastFinishedText}（已完成 ${completedCount} 项取证）`
      : completedCount > 0
        ? `（已完成 ${completedCount} 项取证）`
        : '';
  return `${phaseText}${toolSuffix}`;
}

export const executionLabels: Record<string, string> = {
  queued: '排队中', running: '调查中', completed: '已完成', failed: '失败', cancelled: '已取消',
  timed_out: '超时', partial: '部分完成', unknown: '未知',
};
export const lifecycleLabels = { open: '进行中', waiting: '待处理', closed: '已关闭', archived: '已归档' };
const stopLabels: Record<string, string> = {
  INVESTIGATION_TOOL_WINDOW_LIMIT: '时间范围超出工具上限，已保留部分结果。',
  INVESTIGATION_PROVIDER_UNKNOWN: '模型请求回执未知；已停止且不会自动重放。',
  INVESTIGATION_CLARIFICATION_ONLY: '已保留待澄清事项。',
  CONTEXT_UNRECOVERABLE: '执行前上下文预算校验未通过（模型请求未发送，本次未消耗额度）。',
  MAX_TOOL_CALLS: '已达到工具调用上限。', MAX_MODEL_STEPS: '已达到分析步骤上限。',
  RUN_DEADLINE: '已达到单次分析时限。', RECOVERY_LIMIT: '已达到重试次数上限。',
  CANCELLED_BY_ACTOR: '用户已取消分析。', RUNTIME_RESPONSE_READY: '分析已完成。',
};

function formatStopReason(
  result: import('../../../api/generated/public-api.ts').InvestigationResultPage['items'][number] | undefined,
  reconciliation?: import('../controllers/investigation-api.ts').InvestigationRecord['lastRequestReconciliation'],
): string {
  const code = result?.result.execution?.reasonCode;
  if (!code) return '—';
  if (code === 'CONTEXT_UNRECOVERABLE') {
    const summaryText = result?.result.summary ?? '';
    const usageStatus = result?.result.provenance?.usageStatus;
    const dispatchStatus = result?.result.execution?.dispatchStatus;
    const recMatches = Boolean(reconciliation && reconciliation.runId === result?.runId);
    const recUnknown = recMatches && (reconciliation!.usageStatus === 'partial'
      || reconciliation!.resolution === 'outcome_unknown'
      || Boolean(reconciliation!.pendingOperationId));
    const recPositiveTokens = recMatches && Boolean(reconciliation!.knownUsage
      && (reconciliation!.knownUsage.inputTokens + reconciliation!.knownUsage.outputTokens) > 0);
    const hasUnknownUsage = recUnknown || usageStatus === 'partial'
      || summaryText.includes('存在未确认回执或未知用量')
      || summaryText.includes('存在未确认的模型回执或未知用量');
    if (hasUnknownUsage) {
      if (dispatchStatus === 'dispatched' || summaryText.includes('此前已发送模型请求')) {
        return '后续上下文预算校验未通过（此前已发送模型请求，但存在未确认回执或未知用量，请先核对账本）。';
      }
      return '上下文预算校验未通过（存在未确认的模型回执或未知用量，请先核对账本）。';
    }
    if (dispatchStatus === 'dispatched' || recPositiveTokens
      || summaryText.includes('此前已发生的模型调用与用量已按实结算')
      || summaryText.includes('后续上下文预算校验未通过')) {
      return '后续上下文预算校验未通过（此前已发生的模型调用与用量已按实结算）。';
    }
    if (dispatchStatus === 'not_sent') {
      return '执行前上下文预算校验未通过（模型请求未发送，本次未消耗额度）。';
    }
    if (summaryText.includes('历史记录缺少执行与用量明细') || usageStatus === 'unavailable') {
      return '上下文预算校验未通过（缺少执行与用量明细，无法确认是否已发送请求）。';
    }
    return '上下文预算校验未通过（历史结果未记录发送状态，无法确认是否已发送请求）。';
  }
  return stopLabels[code] ?? code;
}

function messageTimestampMs(message: Record<string, unknown>, fallbackIso?: string): number {
  const parts = message.messageParts as { createdAt?: string; legacy?: { timestamp?: unknown; createdAt?: unknown } } | undefined;
  for (const candidate of [message.timestamp, message.createdAt, parts?.createdAt, parts?.legacy?.timestamp, parts?.legacy?.createdAt, fallbackIso]) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) return candidate;
    if (typeof candidate === 'string' && candidate.trim()) {
      const parsed = Date.parse(candidate);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return 0;
}
const problemLabels = { unconfirmed: '未确认', in_progress: '处理中', resolved: '已恢复', not_applicable: '不适用' };
const verificationLabels: Record<string, { label: string; variant: 'ok' | 'info' | 'warn' | 'muted' }> = {
  unverified: { label: '根因待验证', variant: 'warn' },
  supported: { label: '有证据支持 · 待人工验证', variant: 'info' },
  human_confirmed: { label: '人工已确认', variant: 'ok' },
  experimentally_verified: { label: '实验已验证', variant: 'ok' },
};
const priorityMeta: Record<string, { label: string; cls: string }> = {
  critical: { label: '紧急', cls: 'prio-high' },
  high: { label: '高', cls: 'prio-high' },
  medium: { label: '中', cls: 'prio-mid' },
  low: { label: '低', cls: 'prio-low' },
};

function executionBadgeVariant(execution?: string | null): 'ok' | 'danger' | 'warn' | 'info' | 'muted' {
  if (execution === 'completed') return 'ok';
  if (execution === 'failed' || execution === 'timed_out') return 'danger';
  if (execution === 'unknown' || execution === 'partial') return 'warn';
  if (execution === 'running' || execution === 'queued') return 'info';
  return 'muted';
}

interface ProcessMessagesRenderParams {
  investigationId: string;
  runKey: string;
  messages: InvestigationMessage[];
  filteredTools: Set<string>;
  fallbackTimestampIso?: string;
  authToken: string | null;
}

class InvestigationProcessMessagesDirective extends AsyncDirective {
  private investigationId = '';
  private readonly expandedToolMessages = new Set<string>();
  private readonly expandedToolCards = new Set<string>();
  private latestParams: ProcessMessagesRenderParams | null = null;

  private readonly isToolMessageExpanded = (messageId: string): boolean =>
    this.expandedToolMessages.has(messageId);

  private readonly onToggleToolMessageExpanded = (messageId: string): void => {
    if (this.expandedToolMessages.has(messageId)) this.expandedToolMessages.delete(messageId);
    else this.expandedToolMessages.add(messageId);
    this.rerender();
  };

  private readonly isToolExpanded = (toolCardId: string): boolean =>
    this.expandedToolCards.has(toolCardId);

  private readonly onToggleToolExpanded = (toolCardId: string): void => {
    if (this.expandedToolCards.has(toolCardId)) this.expandedToolCards.delete(toolCardId);
    else this.expandedToolCards.add(toolCardId);
    this.rerender();
  };

  private readonly onRequestUpdate = (): void => {
    this.rerender();
  };

  private rerender(): void {
    if (!this.isConnected || !this.latestParams) return;
    this.setValue(this.renderMessages(this.latestParams));
  }

  private renderMessages(params: ProcessMessagesRenderParams): TemplateResult {
    const { runKey, messages, filteredTools, fallbackTimestampIso, authToken } = params;
    return html`
      <div class="investigation-messages" aria-label="调查消息">
        ${messages.length
          ? messages.flatMap((message, i) =>
              (messagePartsRenderRows(message, filteredTools) ?? [{ partId: null, message }]).map((row, rowIndex) => {
                const rowKey = row.partId || message.id || `msg-${runKey}-${i}-${rowIndex}`;
                return renderMessageGroup(
                  {
                    kind: 'group',
                    role: String(row.message.role ?? 'assistant'),
                    key: rowKey,
                    messages: [{ message: row.message, key: rowKey }],
                    timestamp: messageTimestampMs(row.message, fallbackTimestampIso),
                    isStreaming: false,
                  },
                  {
                    showReasoning: false,
                    showToolCalls: true,
                    autoExpandToolCalls: false,
                    isToolMessageExpanded: this.isToolMessageExpanded,
                    onToggleToolMessageExpanded: this.onToggleToolMessageExpanded,
                    isToolExpanded: this.isToolExpanded,
                    onToggleToolExpanded: this.onToggleToolExpanded,
                    onRequestUpdate: this.onRequestUpdate,
                    assistantAttachmentAuthToken: authToken,
                  },
                );
              }),
            )
          : html`<app-empty-state title="暂无过程消息"></app-empty-state>`}
      </div>
    `;
  }

  render(params: ProcessMessagesRenderParams): TemplateResult {
    if (params.investigationId !== this.investigationId) {
      this.investigationId = params.investigationId;
      this.expandedToolMessages.clear();
      this.expandedToolCards.clear();
    }
    this.latestParams = params;
    return this.renderMessages(params);
  }

  protected override disconnected(): void {
    this.expandedToolMessages.clear();
    this.expandedToolCards.clear();
  }
}

const renderInvestigationProcessMessages = directive(InvestigationProcessMessagesDirective);

export function renderInvestigationDetail(controller: InvestigationsController, options: {
  permissions?: Set<string> | null;
  resourceNames?: Record<string, string>;
  draft: string;
  onDraft: (value: string) => void;
  onContinue: () => void;
  onEvidence: () => void;
  detailTab?: InvestigationDetailTab;
  onDetailTab?: (tab: InvestigationDetailTab) => void;
  continueMode?: InvestigationContinueMode;
  onContinueMode?: (mode: InvestigationContinueMode) => void;
  onOpenHandoff?: () => void;
  onOpenCaseTools?: () => void;
  selectedResultVersion?: number | null;
  onSelectResultVersion?: (version: number | null) => void;
  selectedEvidenceId?: string;
  onSelectEvidence?: (id: string) => void;
  selectedGapIndex?: number;
  onJumpToGap?: (index: number) => void;
  onRequestClose?: () => void;
  feedbackPrefill?: InvestigationFeedbackPrefill | null;
  onPrefillRecoveryClose?: (prefill: RetestRecoveryPrefill) => void;
  entryStartBlockedNotice?: string;
  onDismissEntryStartBlockedNotice?: () => void;
  sourceEvidence?: TemplateResult;
  contextPanel?: unknown;
}) {
  const detail = controller.detail;
  if (controller.detailLoading) return html`<p role="status">正在加载调查…</p>`;
  if (!detail) return html`<app-empty-state title=${controller.forbidden ? '无访问权限' : '选择一个调查'} description="从列表打开已有调查或新建调查。"></app-empty-state>`;

  const active = !!detail.activeRequestId;
  const currentRun = detail.activeRequestId ? controller.snapshot?.runs.find(r => r.requestId === detail.activeRequestId) : undefined;
  const activeProjection = currentRun ? controller.snapshot?.projection.runs[currentRun.runId] : undefined;
  const activeProgressText = active ? describeActiveRunProgress(activeProjection) : '';
  const execution = currentRun ? currentRun.resolution === 'outcome_unknown' ? 'unknown' : currentRun.state : detail.derivedRunState;
  const messages = investigationMessages(controller.snapshot, controller.history);
  const sortedResults = [...controller.results.items].sort((a, b) => b.version - a.version);
  const latestResult = sortedResults[0];
  const rawResultVersion = new URL(location.href).searchParams.get('resultVersion');
  const urlRequestedVersion = rawResultVersion && /^[1-9]\d*$/.test(rawResultVersion) ? Number(rawResultVersion) : null;
  const requestedResultVersion = options.selectedResultVersion != null ? options.selectedResultVersion : urlRequestedVersion;
  const result = requestedResultVersion !== null
    ? controller.results.items.find(item => item.version === requestedResultVersion)
    : latestResult;
  const requestedVersionMissing = requestedResultVersion !== null && !result && !controller.detailLoading;
  const isHistorical = Boolean(result && latestResult && result.version !== latestResult.version);
  const hertzBeatEventLink = safeHertzBeatSourceLink(detail);
  const returnTo = workspaceReturnTo(new URL(location.href).searchParams.get('returnTo'))
    || workspaceReturnTo(detail.context?.entry?.returnTo)
    || hertzBeatEventLink
    || '/workbench?workspaceTab=investigations';
  const latestVersionHref = (() => {
    if (!isHistorical && !requestedVersionMissing) return null;
    if (!latestResult) return null;
    const url = new URL(location.href);
    url.searchParams.set('resultVersion', String(latestResult.version));
    return url.pathname + url.search;
  })();
  const origin = workspaceReturnTo(location.pathname + location.search);
  const sourceEvents = extractInvestigationSourceEvents(detail, { permissions: options.permissions ?? null, origin });
  const workflowEventIds = extractInvestigationWorkflowEventIds(detail);
  const renderEventLink = (ref: UnifiedSourceEventRef, cssClass = '') => html`<a class=${cssClass} data-workbench-key=${ref.workbenchKey} href=${ref.href}
    @click=${(e: MouseEvent) => openWorkbenchRecord(e, ref.href, ref.workbenchKey)}>${ref.linkLabel}</a>`;

  const dbInstances = (detail.resources ?? []).filter(ref => ref.type === 'instance');
  const primaryDbInstance = dbInstances.find(ref => ref.role === 'primary') ?? dbInstances[0];
  const canOpenSql = hasSlidePermission(options.permissions ?? null, 'instance:query');
  const sqlConsoleHref = (instanceId: number) => {
    const params = new URLSearchParams({
      instanceId: String(instanceId),
      returnTo: `/workbench?investigation=${encodeURIComponent(detail.id)}`,
    });
    return `/sql-console?${params}`;
  };

  const clarificationOnly = result?.result.execution?.reasonCode === 'INVESTIGATION_CLARIFICATION_ONLY';
  const summary = result?.result.summary || '';
  const summaryPreview = summary ? recordExcerpt(summary, 280) : '';
  const gaps = (result?.result.unresolvedQuestions ?? []).filter(q => q.trim());
  const gap = gaps[0];
  const priorities = ['critical', 'high', 'medium', 'low'];
  const recommendations = [...(result?.result.recommendations ?? [])].sort((a, b) =>
    priorities.indexOf(a.priority) - priorities.indexOf(b.priority));
  const firstRecommendation = recommendations[0]?.action;
  const recoveryVerified = detail.problemStatus === 'resolved';
  const lifecycleEnded = detail.lifecycle === 'closed' || detail.lifecycle === 'archived';
  const recommendation = active ? '分析进行中，等待结果产出。'
    : detail.lifecycle === 'archived'
      ? (recoveryVerified
        ? '该调查已归档，已取得恢复验证回执，可在「处置与复测」回溯复测依据。'
        : '该调查已归档，未取得恢复验证依据，仅保留只读记录供回溯。')
    : detail.lifecycle === 'closed'
      ? (recoveryVerified
        ? '已取得恢复验证回执并关闭调查，可在「处置与复测」回溯复测依据。'
        : '该调查已关闭，但尚未取得复测或恢复验证依据。')
    : recoveryVerified
      ? '已取得恢复验证回执，可在「处置与复测」核对复测依据后关闭调查。'
    : firstRecommendation && Array.from(firstRecommendation.trim()).length <= 120 ? firstRecommendation
    : clarificationOnly || gap ? '补充关键线索后重新分析，再决定后续处置。'
    : primaryDbInstance && canOpenSql ? '核对事实证据后，可前往 SQL 工作台执行受控处置并回填复测验证。'
    : '核对事实证据，按需开展人工处置并记录复测验证。';

  const canViewActions = hasSlidePermission(options.permissions ?? null, 'operations:actions:view');
  const activeTab: InvestigationDetailTab = options.detailTab ?? 'evidence';
  const setTab = (tab: InvestigationDetailTab) => options.onDetailTab?.(tab);

  const evidenceList = controller.evidence ?? [];
  const availEvidenceCount = evidenceList.filter(e => e.status === 'available').length;
  const expiredEvidenceCount = evidenceList.filter(e => e.status === 'expired').length;
  const facts = result?.result.facts ?? [];
  const factsCount = facts.length;
  const hypotheses = result?.result.hypotheses ?? [];
  const claims = result?.result.claims ?? [];
  const roundsCount = controller.results.items.length || (messages.length ? 1 : 0);
  const verifyMeta = verificationLabels[result?.result.rootCauseVerification?.status ?? 'unverified'] ?? verificationLabels.unverified;
  const canSupplement = !active && detail.lifecycle !== 'closed' && detail.lifecycle !== 'archived';
  const jumpToGap = (index: number) => {
    if (options.onJumpToGap) options.onJumpToGap(index);
    else setTab('notes');
  };
  const renderEvidenceRefs = (ids: string[]) => {
    if (!ids.length) return nothing;
    return html`<div class="inv-cite-row">${ids.map(id => {
      const idx = evidenceList.findIndex(e => e.id === id);
      if (idx === -1) return html`<span class="inv-cite-missing">引用暂不可查看</span>`;
      const isActive = options.selectedEvidenceId === id;
      return html`<button type="button" class="inv-cite-pill ${isActive ? 'active' : ''}" @click=${() => options.onSelectEvidence?.(id)}>证据 ${idx + 1}</button>`;
    })}</div>`;
  };
  const renderStancedEvidenceRefs = (supportingIds?: string[], contradictingIds?: string[]) => {
    const entries: Array<{ id: string; stance: 'support' | 'refute' }> = [
      ...(supportingIds ?? []).map(id => ({ id, stance: 'support' as const })),
      ...(contradictingIds ?? []).map(id => ({ id, stance: 'refute' as const })),
    ];
    if (!entries.length) return nothing;
    return html`<div class="inv-cite-row">${entries.map(({ id, stance }) => {
      const stanceLabel = stance === 'support' ? '支持' : '反证';
      const idx = evidenceList.findIndex(e => e.id === id);
      if (idx === -1) return html`<span class="inv-cite-missing">${stanceLabel} · 引用暂不可查看</span>`;
      const isActive = options.selectedEvidenceId === id;
      return html`<button type="button" class="inv-cite-pill inv-cite-pill--${stance} ${isActive ? 'active' : ''}" @click=${() => options.onSelectEvidence?.(id)}>${stanceLabel} · 证据 ${idx + 1}</button>`;
    })}</div>`;
  };

  // Progress steps: keep three independent facts distinct — current round execution,
  // cause confirmation, and recovery verification. Historical rounds never check off
  // an aborted, partial, or empty current turn.
  const analysisRejected = Boolean(result && (result.result.execution?.reasonCode === 'INVESTIGATION_ANALYSIS_REJECTED'
    || result.result.summary?.startsWith('模型最终输出未通过')));
  const currentRoundState = isHistorical && result?.result.execution ? result.result.execution.state : execution;
  const currentRoundComplete = Boolean(result && result.result.execution?.state === 'completed' && !analysisRejected);
  const currentRoundHasEvidence = factsCount > 0 || claims.length > 0;
  const verifyStatus = result?.result.rootCauseVerification?.status;
  const causeVerified = verifyStatus === 'human_confirmed' || verifyStatus === 'experimentally_verified';
  const step1Done = !clarificationOnly && (evidenceList.length > 0 || (currentRoundComplete && currentRoundHasEvidence));
  const step2Done = Boolean(
    result
    && currentRoundComplete
    && !clarificationOnly
    && (currentRoundHasEvidence || causeVerified),
  );
  const step3Active = step2Done && !lifecycleEnded && !recoveryVerified;
  const step4Done = recoveryVerified;
  const executionFactLabel = active ? '取证中'
    : currentRoundState === 'completed' ? (clarificationOnly ? '待补证' : '已生成')
    : currentRoundState === 'partial' ? '部分完成'
    : currentRoundState === 'cancelled' || currentRoundState === 'failed' ? '已中断'
    : currentRoundState === 'unknown' ? '回执未知'
    : '未开始';
  const causeFactLabel = !result || analysisRejected || clarificationOnly || !currentRoundComplete ? '原因待证'
    : causeVerified ? '已核实'
    : claims.some(c => (c.contradictingEvidenceIds?.length ?? 0) > 0) ? '证据冲突'
    : verifyStatus === 'supported' || (claims.length > 0 && factsCount > 0) ? '证据支持'
    : '原因待证';
  const latestRetest = detail.latestRetest && !detail.latestRetest.stale ? detail.latestRetest : null;
  const recoveryFactLabel = recoveryVerified ? '复测通过'
    : detail.problemStatus === 'not_applicable' ? '不适用'
    : latestRetest?.conclusion === 'not_improved' ? '复测未改善'
    : latestRetest?.conclusion === 'insufficient_evidence' ? '复测证据不足'
    : latestRetest?.conclusion === 'recovered' ? '观测已恢复（待人工确认）'
    : detail.problemStatus === 'in_progress' ? '处理中（未复测）'
    : '未复测';
  const step4Label = recoveryVerified
    ? (detail.lifecycle === 'closed'
      ? '④ 已验证恢复并关闭 ✓'
      : detail.lifecycle === 'archived'
        ? '④ 已验证恢复（已归档）✓'
        : '④ 已验证恢复（待关闭）✓')
    : detail.lifecycle === 'archived'
      ? '④ 已归档（未验证恢复）'
      : detail.lifecycle === 'closed'
        ? '④ 已关闭（未验证恢复）'
        : '④ 恢复验证';
  const nextTagLabel = active ? '分析进行中'
    : detail.lifecycle === 'archived'
      ? (recoveryVerified ? '已归档（已验证恢复）' : '已归档（未验证恢复）')
    : detail.lifecycle === 'closed'
      ? (recoveryVerified ? '已验证恢复并关闭' : '已关闭（未验证恢复）')
    : execution === 'unknown' ? '回执未知 · 待对账'
    : !result && !detail.legacyAnalysis ? '待开始分析'
    : recoveryVerified ? '已验证恢复（待关闭）'
    : clarificationOnly || gap ? '需先补齐缺口'
    : '可进入处置';
  const nextTagWarn = !active && (
    execution === 'unknown'
    || (lifecycleEnded && !recoveryVerified)
    || (!lifecycleEnded && !recoveryVerified && (clarificationOnly || Boolean(gap)))
  );
  const reconciliation = detail.lastRequestReconciliation;
  const canViewGovernanceUsage = hasSlidePermission(options.permissions ?? null, 'ai:view')
    && hasSlidePermission(options.permissions ?? null, 'config:manage');
  const activeExecution = active && (execution === 'running' || execution === 'queued' || !execution);
  const unknownBlocker = execution === 'unknown'
    || (!activeExecution && reconciliation?.resolution === 'outcome_unknown');
  const showReconciliationBanner = unknownBlocker
    || (!activeExecution && Boolean(reconciliation && reconciliation.usageStatus !== 'available'));

  const displayExecution = isHistorical && result?.result.execution ? result.result.execution.state : execution;
  const displayClarification = clarificationOnly && displayExecution === 'completed';

  return html`
    <!-- Zone 1: Top Context Bar & Decision Hero -->
    <app-card class="investigation-decision" .compact=${true}>
      <div class="inv-hero-top">
        <div class="inv-hero-identity">
          <a class="inv-back-btn" @click=${(e: MouseEvent) => returnToWorkbench(e, returnTo)} href=${returnTo} title="返回来源页面" aria-label="返回来源页面">←</a>
          <div style="min-width:0;">
            <div class="inv-title-row">
              <h2 class="investigation-detail-title" tabindex="-1">${investigationSubject(detail.title, detail.context?.entry)}</h2>
              <span class="inv-state-chip"><span class="inv-state-label">本轮</span><app-badge variant=${displayClarification ? 'warn' : executionBadgeVariant(displayExecution)}>${displayClarification ? '待补充线索' : displayExecution ? executionLabels[displayExecution] ?? '未知' : '未开始'}</app-badge></span>
              <span class="inv-state-chip"><span class="inv-state-label">调查</span><app-badge variant="muted">${lifecycleLabels[detail.lifecycle]}</app-badge></span>
              ${detail.problemStatus !== 'not_applicable' ? html`<span class="inv-state-chip"><span class="inv-state-label">问题</span><app-badge variant=${detail.problemStatus === 'resolved' ? 'ok' : 'warn'}>${problemLabels[detail.problemStatus]}</app-badge></span>` : nothing}
            </div>
            <div class="inv-meta">
              <span>${detail.profileId === 'system' ? '平台调查' : '资源调查'}</span>
              ${(detail.resources ?? []).map(ref => html`<span>·</span><a href=${resourceDetailUrl(ref.type, ref.id)} title=${`${ref.type}:${ref.id}`}>${friendlyResourceName(ref, options.resourceNames)}</a>`)}
              ${sourceEvents.map(ref => html`<span>·</span>${renderEventLink(ref)}`)}
              ${detail.createdAt ? html`<span>·</span><span>创建于 ${displayTime(detail.createdAt)}</span>` : nothing}
            </div>
          </div>
        </div>

        <div class="inv-hero-actions">
          ${sortedResults.length > 0 && result ? html`
            <label class="inv-version-picker">
              <span>结果版本</span>
              <select aria-label="结果版本" @change=${(e: Event) => {
                const v = Number((e.target as HTMLSelectElement).value);
                if (Number.isSafeInteger(v) && v > 0) options.onSelectResultVersion?.(v);
              }}>
                ${sortedResults.map(row => html`<option value=${String(row.version)} .selected=${row.version === result.version}>V${row.version}${row.version === latestResult?.version ? '（最新）' : '（历史）'} · ${displayTime(row.result.createdAt)}</option>`)}
              </select>
            </label>
          ` : nothing}
          ${controller.results.nextBefore ? html`<button class="btn btn-sm" type="button" @click=${() => void controller.loadResults()}>更早版本</button>` : nothing}
          <button aria-busy=${String(controller.busy)} class="btn btn-refresh" ?disabled=${controller.busy} @click=${() => void controller.select(detail.id, requestedResultVersion)}>刷新</button>
          ${!active && !result && !detail.legacyAnalysis && !lifecycleEnded ? html`<button class="btn-primary btn-sm"
            ?disabled=${unknownBlocker || controller.busy || controller.operationForbidden || controller.acceptanceUnknown || controller.continuationUnavailable || !controller.online}
            @click=${() => void controller.continue(detail.goal)}>开始分析</button>` : nothing}
          ${active ? html`<button class="btn btn-sm" ?disabled=${controller.busy || controller.operationForbidden || controller.cancelRequested || !controller.online}
            @click=${() => void controller.cancel()}>${controller.cancelRequested ? '取消中…' : '取消分析'}</button>` : nothing}
          ${lifecycleEnded && !active && !controller.operationForbidden && controller.online ? html`<button class="btn btn-sm" type="button" ?disabled=${controller.busy}
            @click=${() => void controller.reopen()}>重新打开调查</button>` : nothing}
          ${primaryDbInstance && !lifecycleEnded && !active && canOpenSql ? html`<a class="btn-primary btn-sm" href=${sqlConsoleHref(primaryDbInstance.id)}>前往 SQL 工作台处置</a>` : nothing}
          ${options.onOpenHandoff ? html`<button class="btn-ghost btn-sm" type="button" @click=${options.onOpenHandoff}>交接草案</button>` : nothing}
          ${options.onOpenCaseTools ? html`<button class="btn-ghost btn-sm" type="button" @click=${options.onOpenCaseTools}>案例与关联</button>` : nothing}
          ${!lifecycleEnded && !detail.legacyAnalysis && !controller.operationForbidden ? html`<button class="btn btn-sm" type="button"
            ?disabled=${active || controller.busy || !controller.online}
            title=${active ? '分析进行中，请等待结束或取消分析后再关闭调查' : !controller.online ? '连接中断，暂不可关闭调查' : '关闭当前调查'}
            @click=${() => options.onRequestClose?.()}>关闭调查</button>` : nothing}
        </div>
      </div>

      ${options.entryStartBlockedNotice ? html`
        <div class="inv-banner inv-banner--warn" role="status">
          <span>${options.entryStartBlockedNotice}</span>
          ${options.onDismissEntryStartBlockedNotice ? html`<button type="button" class="inv-banner-link" @click=${options.onDismissEntryStartBlockedNotice}>知道了</button>` : nothing}
        </div>
      ` : nothing}

      ${isHistorical && latestResult ? html`
        <div class="inv-banner inv-banner--warn" role="status">
          <span>当前查看历史版本（第 ${result!.version} 版），结论与核验事实已同步切换至该版本快照。</span>
          ${options.onSelectResultVersion
            ? html`<button type="button" class="inv-banner-link" @click=${() => options.onSelectResultVersion?.(latestResult.version)}>切换到最新版（V${latestResult.version}）→</button>`
            : latestVersionHref ? html`<a class="inv-banner-link" href=${latestVersionHref}>切换到最新版</a>` : nothing}
        </div>
      ` : nothing}

      ${showReconciliationBanner ? html`
        <div class="inv-banner inv-banner--warn" role="status">
          <span>
            ${unknownBlocker
              ? '上一次模型请求回执状态未知，系统已锁定继续提交（不会自动重放以免重复扣费）。'
              : '最近一次请求的用量回执处于部分/未完全确认状态。'}
            ${reconciliation ? html` requestId: <code>${reconciliation.requestId}</code>` : nothing}
            ${reconciliation?.pendingOperationId ? html` · 待决操作: <code>${reconciliation.pendingOperationId}</code>` : nothing}
            ${reconciliation?.knownUsage ? html` · 已知小计（输入 ${reconciliation.knownUsage.inputTokens} / 输出 ${reconciliation.knownUsage.outputTokens}）` : nothing}
          </span>
          ${reconciliation && canViewGovernanceUsage
            ? html`<a class="inv-banner-link" href=${`/settings/ai/usage?requestId=${encodeURIComponent(reconciliation.requestId)}`}>前往用量对账 →</a>`
            : nothing}
        </div>
      ` : nothing}

      ${active ? html`
        <div class="inv-banner inv-banner--info" role="status" aria-label="运行中进度">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;">
            <span class="inv-pulse-dot" aria-hidden="true"></span>
            <span>${activeProgressText || (result ? (clarificationOnly ? '新一轮分析执行中，以下保留上一版澄清事项。' : '新一轮分析执行中，以下保留上一版结论供对照。') : '分析进行中，正在收集指标与只读工具证据…')}</span>
            ${activeProgressText && result ? html`<span class="muted">（以下保留上一版结论供对照）</span>` : nothing}
            ${controller.cancelRequested ? html`<span class="muted">已发送取消请求，等待收尾…</span>` : nothing}
          </div>
          <button type="button" class="inv-banner-link" @click=${() => setTab('process')}>查看过程 →</button>
        </div>
      ` : nothing}

      ${detail.hertzBeatSource ? html`
        <details class="investigation-full-result" aria-label="告警触发证据">
          <summary>告警触发证据</summary>
          <p>冻结时间 ${new Date(detail.hertzBeatSource.capturedAt).toLocaleString()}。
            <a href=${hertzBeatEventLink ?? '/events'}>查看源告警当前状态</a>
          </p>
          <ul>
            ${detail.hertzBeatSource.members.map(member => html`<li>
              告警 #${member.eventId}${member.historical ? html` · ${member.historical.metricId} ·
              ${new Date(member.historical.startMs).toLocaleString()} 至 ${new Date(member.historical.endMs).toLocaleString()} ·
              ${{ available: '已取样', observed: '已取样', partial: '覆盖不完整', empty: '窗口无样本',
                unsupported: '当前来源无法回查该窗口', unavailable: '回查失败' }[member.historical.status] ?? '待核对'}
              ${member.historical.series ? html`（${member.historical.series.reduce((sum, series) => sum + series.points.length, 0)} 个样本）` : nothing}
              ${member.historical.samplesExpired ? ' · 原始样本已过期' : member.historical.samplesOmitted ? ' · 原始样本超出保留容量' : nothing}` : nothing}
            </li>`)}
          </ul>
        </details>
      ` : nothing}
      <div class="inv-conclusion" aria-label="本次调查结果">
        <div class="inv-conclusion-main">
          <div class="inv-conclusion-head">
            <span class="inv-section-label">${requestedResultVersion !== null ? `指定结果（第 ${requestedResultVersion} 版）` : clarificationOnly ? '待补充线索' : '根因结论'}</span>
            ${result ? html`<app-badge variant=${verifyMeta.variant}>${verifyMeta.label}</app-badge>` : nothing}
          </div>

          ${requestedVersionMissing ? html`
            <p role="alert" class="inv-alert-text">
              ${controller.results.nextBefore
                ? `尚未在已加载列表中找到第 ${requestedResultVersion} 版结果，可加载更早版本继续查找，或确认查看权限。`
                : `未找到第 ${requestedResultVersion} 版结果，或当前无权查看。`}
            </p>
            <div class="investigation-next-actions">
              ${controller.results.nextBefore ? html`<button class="btn btn-sm" type="button" @click=${() => void controller.loadResults()}>加载更早版本</button>` : nothing}
              <a class="btn btn-sm" @click=${(e: MouseEvent) => returnToWorkbench(e, returnTo)} href=${returnTo}>返回来源页面</a>
              ${latestVersionHref ? html`<a class="btn btn-sm" href=${latestVersionHref}>查看最新版（第 ${latestResult!.version} 版）</a>` : nothing}
            </div>
          ` : result ? html`
            ${isHistorical && latestVersionHref && !options.onSelectResultVersion ? html`<p role="status" class="muted" style="margin:0 0 6px;">当前查看历史版本（第 ${result.version} 版），<a href=${latestVersionHref}>切换到最新版</a>。</p>` : nothing}
            ${active ? html`<span class="sr-only">新一轮分析执行中</span>` : nothing}
            <p class="investigation-result-summary">${summaryPreview || '暂无结论摘要'}</p>
            ${summaryPreview !== summary ? html`<details class="investigation-full-result"><summary>展开完整结论</summary><p class="investigation-result-summary">${summary}</p></details>` : nothing}
            <div class="inv-chips">
              <button type="button" class="inv-stat-chip" @click=${() => setTab('evidence')}><span class="inv-dot inv-dot--accent"></span>本版引用 ${factsCount} 条事实</button>
              ${gap ? html`<button type="button" class="inv-stat-chip inv-stat-chip--warn" @click=${() => jumpToGap(0)}><span class="inv-dot inv-dot--warn"></span>缺口：${recordExcerpt(gap, 72)}</button>` : nothing}
              ${evidenceList.length > 0 ? html`<span class="inv-stat-chip inv-stat-chip--muted">调查累计 ${evidenceList.length} 条证据（${availEvidenceCount} 可用 · ${expiredEvidenceCount} 原文已过期）</span>` : nothing}
              ${result.result.execution?.reasonCode && result.result.execution.reasonCode !== 'RUNTIME_RESPONSE_READY'
                ? html`<app-badge variant="muted">${formatStopReason(result, reconciliation)}</app-badge>` : nothing}
            </div>
          ` : html`
            <p role="status" class="muted" style="margin:4px 0 0;">${active ? '正在收集指标与日志证据…'
              : detail.legacyAnalysis ? '历史记录仅保留自由文本摘要，可在下方展开查看。'
              : detail.lifecycle === 'archived' ? '调查已归档，未生成分析结果。'
              : detail.lifecycle === 'closed' ? '调查已关闭，未生成分析结果。'
              : execution === 'cancelled' ? '分析已取消，未生成结果。' : '尚未生成分析结果，点击右上角「开始分析」。'}</p>
          `}
        </div>

        <aside class="inv-next-box" aria-label="建议下一步">
          <div class="inv-next-head">
            <span class="inv-next-label">建议下一步</span>
            <span class="inv-next-tag ${nextTagWarn ? 'warn' : ''}">${nextTagLabel}</span>
          </div>
          <div class="inv-next-text">${recommendation}</div>
          <div class="investigation-next-actions">
            ${recoveryVerified && canViewActions
              ? html`<button class="btn btn-sm" type="button" @click=${() => setTab('actions')}>查看恢复验证回执</button>`
              : gap && canSupplement
                ? html`<button class="btn btn-sm inv-next-btn" type="button" @click=${() => jumpToGap(0)}>去补充缺口线索</button>`
                : !primaryDbInstance && !canViewActions
                  ? html`<button class="btn btn-sm" type="button" @click=${options.onEvidence}>查看完整证据</button>`
                  : nothing}
            ${primaryDbInstance && !lifecycleEnded && !active && !recoveryVerified && canOpenSql
              ? html`<a class="btn btn-sm inv-next-btn" href=${sqlConsoleHref(primaryDbInstance.id)}>前往 SQL 工作台处置</a>`
              : nothing}
            ${sourceEvents[0] ? renderEventLink(sourceEvents[0], 'btn-ghost btn-sm') : nothing}
          </div>
          <div class="inv-progress" aria-label="调查闭环进度">
            <span class=${step1Done ? 'done' : ''}>① 证据采集${step1Done ? ' ✓' : ''}</span>
            <span class="sep">→</span>
            <span class=${step2Done ? 'done' : ''}>② 形成结论${step2Done ? ' ✓' : ''}</span>
            <span class="sep">→</span>
            <span class=${step4Done ? 'done' : step3Active ? 'current' : ''}>③ 核实/处置</span>
            <span class="sep">→</span>
            <span class=${step4Done ? 'done' : ''}>${step4Label}</span>
          </div>
          <div class="inv-chips" aria-label="调查三态事实" style="margin-top:6px;">
            <span class="inv-stat-chip inv-stat-chip--muted">本轮执行：${executionFactLabel}</span>
            <span class="inv-stat-chip inv-stat-chip--muted">原因判断：${causeFactLabel}</span>
            <span class="inv-stat-chip inv-stat-chip--muted">恢复验证：${recoveryFactLabel}</span>
          </div>
        </aside>
      </div>
    </app-card>

    <!-- Zone 2: Unified 4-Tab Workspace -->
    <app-card class="inv-workspace-card" .compact=${true}>
      <div class="inv-tabs-bar">
        <div class="inv-tabs" role="tablist" aria-label="调查内容分组" @keydown=${tabKeydown}>
          <button role="tab" type="button" aria-selected=${String(activeTab === 'evidence')} tabindex=${activeTab === 'evidence' ? 0 : -1} class="inv-tab ${activeTab === 'evidence' ? 'active' : ''}" @click=${() => setTab('evidence')}>
            结论与证据${evidenceList.length || factsCount ? html`<span class="inv-tab-count">${evidenceList.length || factsCount}</span>` : nothing}
          </button>
          <button role="tab" type="button" aria-selected=${String(activeTab === 'actions')} tabindex=${activeTab === 'actions' ? 0 : -1} class="inv-tab ${activeTab === 'actions' ? 'active' : ''}" @click=${() => setTab('actions')}>
            处置与复测
          </button>
          <button role="tab" type="button" aria-selected=${String(activeTab === 'notes')} tabindex=${activeTab === 'notes' ? 0 : -1} class="inv-tab ${activeTab === 'notes' ? 'active' : ''}" @click=${() => setTab('notes')}>
            补充与协作${gaps.length ? html`<span class="inv-tab-count warn">${gaps.length}</span>` : nothing}
          </button>
          <button role="tab" type="button" aria-selected=${String(activeTab === 'process')} tabindex=${activeTab === 'process' ? 0 : -1} class="inv-tab ${activeTab === 'process' ? 'active' : ''}" @click=${() => setTab('process')}>
            执行过程<span class="inv-tab-count">${roundsCount} 轮</span>
          </button>
        </div>
        ${activeTab === 'evidence' && evidenceList.length > 0 ? html`
          <span class="inv-tabs-hint">点击任意「证据 N」即可在右侧定位并展开对应检查记录</span>
        ` : nothing}
      </div>

      <div class="inv-tab-panel">
        ${activeTab === 'evidence' ? html`
          <div class="inv-split-grid">
            <!-- Left 7 cols: Deduplicated Analysis Stream -->
            <div class="inv-analysis-col">
              ${gaps.length ? html`
                <section class="inv-gaps-box" aria-label="待核实缺口">
                  <div class="inv-gaps-head">
                    <h3>▲ 待核实缺口（${gaps.length}）</h3>
                    <span>工具关联不等于根因已验证</span>
                  </div>
                  <ul class="inv-gaps-list">
                    ${gaps.map((q, idx) => html`
                      <li>
                        <span>${q}</span>
                        ${canSupplement ? html`<button type="button" class="inv-gap-action" @click=${() => jumpToGap(idx)}>立即补充 →</button>` : nothing}
                      </li>
                    `)}
                  </ul>
                </section>
              ` : nothing}

              ${facts.length ? html`
                <section class="inv-block" aria-label="核验事实">
                  <div class="inv-block-head">
                    <h3>核验事实（${facts.length}）</h3>
                    <span class="muted">每条事实均绑定原始只读采集证据</span>
                  </div>
                  <ol class="inv-facts-cards">
                    ${facts.map((fact, idx) => html`
                      <li>
                        <span class="inv-fact-idx">${idx + 1}</span>
                        <div class="inv-fact-body">
                          <p>${fact.statement}</p>
                          ${renderEvidenceRefs(fact.evidenceIds ?? [])}
                        </div>
                      </li>
                    `)}
                  </ol>
                </section>
              ` : nothing}

              ${(hypotheses.length || claims.length || recommendations.length > 0) ? html`
                <div class="inv-subgrid">
                  ${hypotheses.length || claims.length ? html`
                    <section class="inv-subpanel">
                      <h3>假设与推断</h3>
                      <div class="inv-subitems">
                        ${hypotheses.map(h => html`
                          <div class="inv-subitem">
                            <div class="inv-subitem-top">
                              <app-badge variant=${h.status === 'supported' ? 'ok' : h.status === 'refuted' ? 'danger' : 'muted'}>
                                ${{ supported: '有证据支持', refuted: '已反驳', unknown: '待验证' }[h.status]}
                              </app-badge>
                              ${renderStancedEvidenceRefs(h.supportingEvidenceIds, h.contradictingEvidenceIds)}
                            </div>
                            <p>${h.statement}</p>
                          </div>
                        `)}
                        ${claims.map(c => html`
                          <div class="inv-subitem">
                            <div class="inv-subitem-top">
                              <app-badge variant=${c.kind === 'fact' ? 'info' : 'muted'}>${c.kind === 'fact' ? '事实' : '推断'}</app-badge>
                              ${renderStancedEvidenceRefs(c.supportingEvidenceIds, c.contradictingEvidenceIds)}
                            </div>
                            <p>${c.statement}</p>
                          </div>
                        `)}
                      </div>
                    </section>
                  ` : nothing}

                  ${recommendations.length > 0 ? html`
                    <section class="inv-subpanel">
                      <h3>处置建议（按优先级）</h3>
                      <ul class="inv-rec-list">
                        ${recommendations.map(rec => {
                          const p = priorityMeta[rec.priority] ?? { label: '常规', cls: 'prio-low' };
                          return html`<li><span class="inv-prio ${p.cls}">${p.label}</span><span>${rec.action}</span></li>`;
                        })}
                      </ul>
                    </section>
                  ` : nothing}
                </div>
              ` : nothing}

              ${detail.legacyAnalysis ? html`<details open class="inv-context-fold"><summary>历史分析原文（#${detail.legacyAnalysis.analysisId}）</summary>
                <pre class="legacy-analysis-result" style="white-space:pre-wrap;overflow-wrap:anywhere">${detail.legacyAnalysis.view.summary}</pre></details>` : nothing}

              ${detail.profileId === 'system' ? html`<system-investigation-facts .investigationId=${detail.id} .version=${detail.version}
                .disabled=${active || controller.busy || controller.operationForbidden || !controller.online || detail.lifecycle === 'closed' || detail.lifecycle === 'archived'}
                @platform-verification-saved=${() => void controller.select(detail.id)}></system-investigation-facts>` : nothing}

              ${options.sourceEvidence ? html`<details class="investigation-source inv-context-fold"><summary>原始事件与授权上下文</summary><div class="inv-fold-body">${options.sourceEvidence}</div></details>` : nothing}

              <details class="inv-context-fold" aria-label="调查目标">
                <summary>调查目标</summary>
                <div class="inv-fold-body"><p style="margin:0;white-space:pre-wrap;overflow-wrap:anywhere">${detail.goal}</p></div>
              </details>
            </div>

            <!-- Right 5 cols: Embedded Redesigned Evidence Index -->
            <div class="inv-evidence-col">
              ${options.contextPanel ?? nothing}
            </div>
          </div>
        ` : activeTab === 'actions' ? (() => {
          const actionsListHref = `/workbench?workspaceTab=actions&sourceInvestigation=${encodeURIComponent(detail.id)}`;
          return html`
          <div class="inv-two-col">
            <div class="inv-tab-stack">
              ${dbInstances.length > 0 ? html`<app-card aria-label="SQL 工作台处置">
                <span slot="header">数据库受控处置（SQL 工作台）</span>
                <p class="muted" style="margin:0 0 10px;">数据库排查与受控变更统一经由 SQL 工作台执行与审批。完成后返回本页，在下方「后续观测与处置后复测」绑定已提交的 SQL 操作号并核验恢复。</p>
                ${canOpenSql ? html`<div class="investigation-next-actions">
                  ${dbInstances.map(ref => html`<a class=${ref === primaryDbInstance ? 'btn-primary btn-sm' : 'btn btn-sm'} href=${sqlConsoleHref(ref.id)} title=${`${ref.type}:${ref.id}`}>
                    ${dbInstances.length === 1 ? '前往 SQL 工作台处置' : `前往 SQL 工作台处置（${friendlyResourceName(ref, options.resourceNames)}${ref.role === 'primary' ? ' · 主对象' : ''}）`}
                  </a>`)}
                </div>` : html`<p class="muted" style="margin:0;">当前账号无 SQL 查询/执行权限（需要 instance:query）。</p>`}
              </app-card>` : nothing}
              <investigation-workflow .investigationId=${detail.id} .version=${detail.version} .eventIds=${workflowEventIds} .originUntil=${detail.context?.to ?? ''} .resourceNames=${options.resourceNames ?? {}} .active=${active} .readonly=${controller.operationForbidden || !controller.online || controller.acceptanceUnknown || ['closed', 'archived'].includes(detail.lifecycle)} @investigation-workflow-saved=${() => void controller.refreshAfterWorkflow()} @investigation-retest-confirm-close=${(e: CustomEvent<RetestRecoveryPrefill>) => options.onPrefillRecoveryClose?.(e.detail)}></investigation-workflow>
            </div>
            <div class="inv-tab-stack">
              ${canViewActions ? html`<app-card aria-label="历史行动记录">
                <span slot="header">历史行动记录（只读）</span>
                <a slot="header" class="btn-ghost btn-sm" href=${actionsListHref} @click=${(e: MouseEvent) => navigateWorkbenchLink(e, actionsListHref)}>查看历史行动记录</a>
                <investigation-action-list .investigationId=${detail.id}></investigation-action-list>
              </app-card>` : html`<app-card><span slot="header">历史行动记录（只读）</span><p class="muted" style="margin:0;">当前账号无历史行动记录查看权限。</p></app-card>`}
            </div>
          </div>`;
        })() : activeTab === 'notes' ? (() => {
          const canStructuredGap = Boolean(result && !detail.legacyAnalysis && gaps.length > 0);
          const mode: InvestigationContinueMode = canStructuredGap && options.continueMode === 'gap' ? 'gap' : 'freeform';
          return html`
          <div class="inv-two-col">
            <div class="inv-tab-stack">
              <app-card class="inv-continue-card">
                <span slot="header">继续排查</span>
                ${canStructuredGap ? html`
                  <div class="inv-mode-switch" role="group" aria-label="继续排查方式">
                    <button type="button" class=${mode === 'freeform' ? 'btn btn-sm active' : 'btn-ghost btn-sm'} aria-pressed=${String(mode === 'freeform')} @click=${() => options.onContinueMode?.('freeform')}>自由追问</button>
                    <button type="button" class=${mode === 'gap' ? 'btn btn-sm active' : 'btn-ghost btn-sm'} aria-pressed=${String(mode === 'gap')} @click=${() => options.onContinueMode?.('gap')}>针对缺口补充（${gaps.length}）</button>
                  </div>
                ` : nothing}
                ${mode === 'gap' && result ? html`
                  <investigation-supplement
                    .embedded=${true}
                    .investigationId=${detail.id}
                    .resultId=${result.id}
                    .resultVersion=${result.version}
                    .gaps=${result.result.unresolvedQuestions}
                    .selectedGapIndex=${options.selectedGapIndex}
                    .disabled=${active || unknownBlocker || controller.continuationUnavailable || controller.busy || controller.operationForbidden || controller.acceptanceUnknown || !controller.online || detail.lifecycle === 'archived' || detail.lifecycle === 'closed'}
                    .submit=${(message: string, supplement: NonNullable<import('../../../api/generated/public-api.ts').InvestigationRequest['supplement']>) => controller.continue(message, supplement)}
                  ></investigation-supplement>
                ` : html`
                  <div class="inv-continue-box">
                    <app-form-field label="补充新现象或追问方向" hint=${active ? '当前分析结束后可提交补充问题。' : '系统将保留历史结果与证据，并基于新线索启动新一轮分析。'}>
                      <textarea aria-label="继续调查" rows="3" maxlength="2000" placeholder="输入新的排查线索、变更单号或追问方向…" .value=${options.draft}
                        @input=${(e: Event) => options.onDraft((e.target as HTMLTextAreaElement).value)}></textarea>
                    </app-form-field>
                    <div class="inv-continue-actions">
                      <button class="btn-primary btn-sm" ?disabled=${active || unknownBlocker || controller.continuationUnavailable || controller.busy || controller.operationForbidden || controller.acceptanceUnknown || !controller.online || !options.draft.trim() || detail.lifecycle === 'archived' || detail.lifecycle === 'closed'}
                        @click=${options.onContinue}>${execution === 'partial' ? '从部分结果继续' : '提交新一轮分析'}</button>
                      ${unknownBlocker ? html`<span class="muted" role="status">存在未决模型请求回执${reconciliation?.requestId ? ` (${reconciliation.requestId})` : ''}，需先核对账本后才可继续。</span>` : nothing}
                    </div>
                  </div>
                `}
              </app-card>
            </div>
            <div class="inv-tab-stack">
              <investigation-feedback .evidence=${controller.evidence} .resultEvidenceIds=${resultEvidenceIdsOf(result?.result)} .investigationId=${detail.id} .resultId=${result?.id ?? ''}
                .resultVersion=${result?.version ?? 0} .investigationVersion=${detail.version} .lifecycle=${detail.lifecycle}
                .prefill=${options.feedbackPrefill ?? null}
                .onReopen=${() => void controller.reopen()}
                .activeRequest=${active} .readonly=${controller.operationForbidden || !controller.online}
                @investigation-feedback-saved=${() => { void controller.refreshFacts(); void controller.loadList(); }}></investigation-feedback>
            </div>
          </div>`;
        })() : html`
          <div class="inv-tab-stack" aria-label="执行过程与技术详情">
            <dl class="inv-tech-dl">
              <div><dt>会话标识</dt><dd>${detail.sessionId}</dd></div>
              ${result ? html`
                <div><dt>分析标识</dt><dd>${result.runId}</dd></div>
                <div><dt>停止原因</dt><dd>${formatStopReason(result, reconciliation)}</dd></div>
                <div><dt>模型配置</dt><dd>${result.result.provenance.modelVersion === 'unavailable' ? '—' : result.result.provenance.modelVersion}</dd></div>
                <div><dt>提示词版本</dt><dd>${result.result.provenance.promptVersion === 'unavailable' ? '—' : result.result.provenance.promptVersion}</dd></div>
                <div><dt>用量记录</dt><dd>${({ available: '可用', unavailable: '不可用', partial: '部分可用' })[result.result.provenance.usageStatus] ?? '—'}</dd></div>
              ` : nothing}
            </dl>
            ${!requestedVersionMissing && controller.historyBefore ? html`<div><button class="btn btn-sm" @click=${() => void controller.loadHistory()}>加载更早消息</button></div>` : nothing}
            ${(() => {
              if (requestedVersionMissing) return nothing;
              const filteredMessages = result?.runId ? investigationRunMessages(messages, result.runId) : messages;
              const missingScopedRun = result?.runId && !filteredMessages.length;
              const filteredTools = messagePartsToolOutputs(filteredMessages);
              const scopedNote = result?.runId && filteredMessages.length && filteredMessages.length !== messages.length
                ? html`<p class="muted" style="margin:0;">当前仅展示结果 V${result.version}（Run ${result.runId}）对应的 ${filteredMessages.length} 条执行记录（共 ${messages.length} 条会话历史）。</p>`
                : nothing;
              return html`
                ${scopedNote}
                ${missingScopedRun ? html`<app-empty-state title=${`尚未加载第 ${result!.version} 版过程消息`} description=${controller.historyBefore ? `已加载的会话消息中没有此执行轮次的记录，点击「加载更早消息」以定位 Run ${result!.runId}。` : `未在已保留的会话历史中找到 Run ${result!.runId} 的执行消息。`}></app-empty-state>` : renderInvestigationProcessMessages({
                  investigationId: detail.id,
                  runKey: result?.runId ?? 'all',
                  messages: filteredMessages,
                  filteredTools,
                  fallbackTimestampIso: result?.result.createdAt ?? detail.createdAt,
                  authToken: apiClient.getToken(),
                })}
              `;
            })()}
          </div>
        `}
      </div>
    </app-card>`;
}
