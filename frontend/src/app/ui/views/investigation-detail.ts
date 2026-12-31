import { hasSlidePermission } from '../app-settings.ts';
import '../components/system-investigation-facts.ts';
import { resourceDetailUrl } from '../components/resource-investigation-links.ts';
import { openWorkbenchRecord, returnToWorkbench } from '../workbench-position.ts';
import { workspaceReturnTo } from '../workbench-routing.ts';
import { html, nothing, type TemplateResult } from 'lit';
import { AsyncDirective, directive } from 'lit/async-directive.js';
import { investigationSubject, isSummaryTruncated, parseSummaryPoints, recordExcerpt, type SummaryPoint } from './record-summary.ts';
import type { InvestigationEvidence, InvestigationMessage, InvestigationRecord } from '../controllers/investigation-api.ts';
import type { InvestigationResultPage, InvestigationRequest } from '../../../api/generated/public-api.ts';
import { friendlyResourceName, investigationMessages, investigationRunMessages, resultEvidenceIdsOf, type InvestigationsController } from '../controllers/investigations.ts';
import { tabKeydown } from './workspace-ui.ts';
import type { MessageProjection } from '../../../../../packages/agent-core/src/message-projection.ts';
import { messagePartsRenderRows, messagePartsToolOutputs } from '../chat/message-normalizer.ts';
import { renderMessageGroup } from '../chat/grouped-render.ts';
import { displayTime } from './diagnosis-presentation.ts';
import { apiClient } from '../../../api/index.ts';
import { showToast } from '../components/app-toast-container.ts';
import { metricDisplayName } from '../components/metric-display.js';
import '../components/investigation-context.ts';
import '../components/investigation-feedback.ts';
import '../components/investigation-supplement.ts';
import '../components/investigation-handoff.ts';
import '../components/investigation-workflow.ts';
import { extractInvestigationSourceEvents, extractInvestigationWorkflowEventIds, safeHertzBeatSourceLink, type UnifiedSourceEventRef } from '../components/investigation-source-events.ts';
import type { RetestRecoveryPrefill } from '../components/investigation-workflow.ts';
import type { InvestigationFeedbackPrefill } from '../components/investigation-feedback.ts';

export type InvestigationDetailTab = 'evidence' | 'actions' | 'notes' | 'process';
export type InvestigationContinueMode = 'freeform' | 'gap';

const runPhaseLabels: Record<string, string> = {
  preparing: '准备上下文', waiting_model: '等待模型推理', generating: '生成分析结论',
  tools: '执行只读取证工具', approval: '等待授权确认', retrying: '重试恢复中', saving: '保存调查结果',
};
const toolFriendlyLabels: Record<string, string> = {
  query_metrics: '查询监控指标', read_mysql_activity: '读取 MySQL 会话与锁链', list_active_alerts: '查询活跃告警',
  get_resource_observations: '读取资源观测', get_resource_relations: '查询资源关系', list_resource_relations: '查询资源关系',
  get_instance_summary: '读取资源基本信息', read_database_logs: '读取数据库日志',
  read_host_metrics: '读取主机指标', read_sql_explain: '分析 SQL 执行计划', read_linux_diagnostics: '读取 Linux 现场快照',
  read_postgres_activity: '读取 PostgreSQL 会话与锁链', read_oracle_activity: '读取 Oracle 会话与锁链',
  read_dameng_activity: '读取达梦会话与锁链', read_network_device_status: '读取网络设备状态',
};
export const executionLabels: Record<string, string> = {
  queued: '排队中', running: '调查中', completed: '已完成', failed: '失败', cancelled: '已取消',
  timed_out: '超时', partial: '部分完成', unknown: '回执未知',
};
export const lifecycleLabels = { open: '进行中', waiting: '待处理', closed: '已关闭', archived: '已归档' };
const stopLabels: Record<string, string> = {
  INVESTIGATION_TOOL_WINDOW_LIMIT: '时间范围超出工具上限，已保留部分结果。',
  INVESTIGATION_TOOL_ROW_LIMIT: '返回行数超出工具上限，已保留部分结果。',
  INVESTIGATION_TOOL_INPUT_LIMIT: '工具输入超出上限，已保留部分结果。',
  INVESTIGATION_PROVIDER_UNKNOWN: '模型请求回执未知；已停止且不会自动重放。',
  INVESTIGATION_ANALYSIS_REJECTED: '模型输出未通过格式或证据引用校验，未发布结论。',
  INVESTIGATION_CLARIFICATION_ONLY: '已保留待澄清事项。',
  CONTEXT_UNRECOVERABLE: '执行前上下文预算校验未通过（模型请求未发送，本次未消耗额度）。',
  MAX_TOOL_CALLS: '已达到工具调用上限，已保留部分结果。',
  MAX_MODEL_STEPS: '已达到分析步骤上限，已保留部分结果。',
  MAX_PROVIDER_ATTEMPTS: '已达到模型调用次数上限，已保留部分结果。',
  MAX_INPUT_TOKENS: '已达到输入令牌预算上限，已保留部分结果。',
  MAX_OUTPUT_TOKENS: '已达到输出令牌预算上限，已保留部分结果。',
  MAX_TOTAL_TOKENS: '已达到令牌预算上限，已保留部分结果。',
  BUDGET_EXCEEDED: '已达到执行预算上限，已保留部分结果。',
  RUN_DEADLINE: '已达到单次分析时限，已保留部分结果。',
  RECOVERY_LIMIT: '已达到重试次数上限，已保留部分结果。',
  CANCELLED_BY_ACTOR: '用户已取消分析。',
  RUNTIME_RESPONSE_READY: '分析已完成。',
};
const rejectionReasonLabels: Record<string, string> = {
  OVERSIZED: '输出超过大小限制',
  INVALID_JSON: '输出不是合法 JSON',
  SCHEMA_INVALID: '字段结构或长度不符合规范',
  UNKNOWN_TOOL_CALL_ID: '引用了无效或无权限的工具证据标识',
  EMPTY_CLAIM_BASIS: '存在未绑定支持证据的推断',
  UNGROUNDED_SUMMARY: '无有效证据支持下输出了具体数值或归因',
  SUMMARY_REDLINE_AUTHORITY: '摘要越权断言恢复/健康或自动关闭',
  SUMMARY_REDLINE_HARD: '摘要与工具回执冲突或越界引用资源',
  ALL_CLAIMS_REJECTED: '全部推断未通过证据一致性校验',
  ALL_HYPOTHESES_REJECTED: '全部假设未通过证据一致性校验',
  ZERO_EVIDENCE_NOT_CLARIFICATION: '零证据状态下输出了非澄清性结论',
  MISSING_FINAL_CONTENT: '模型未返回有效文本内容',
};
// COMPAT(PR1-historical-fallback-rows): 历史库表在 PR 1 前将系统免责声明与校验失败说明写入 unresolvedQuestions；
// 新版本后端已清空兜底缺口，前端过滤存量固定套话以防历史记录继续误导点击「去补充缺口线索」，待存量数据归档后可移除。
const LEGACY_SYSTEM_GAPS = new Set([
  '以上仅表示工具检查与返回内容；观测范围、缺失或过期的证据仍需核对。',
  '没有可引用的有效检查证据，不能判断资源健康、根因或恢复。',
  '模型分析未发布：最终输出格式、字段限制或本次有效证据引用不符合要求；原始回执已保留，不自动修复或重放。',
  '本次未完成后续分析；执行部分完成与业务问题未解决分别记录。',
]);
const verificationLabels: Record<string, { label: string; variant: 'ok' | 'info' | 'warn' | 'muted' }> = {
  unverified: { label: '根因待验证', variant: 'warn' },
  supported: { label: '有证据支持 · 待人工验证', variant: 'info' },
  human_confirmed: { label: '人工已确认', variant: 'ok' },
  experimentally_verified: { label: '实验已验证', variant: 'ok' },
};
const priorityMeta: Record<string, { label: string; cls: string }> = {
  critical: { label: '紧急', cls: 'prio-high' }, high: { label: '高', cls: 'prio-high' },
  medium: { label: '中', cls: 'prio-mid' }, low: { label: '低', cls: 'prio-low' },
};
const historicalStatusLabels: Record<string, string> = {
  available: '已取样', observed: '已取样', partial: '覆盖不完整', empty: '窗口无样本',
  unsupported: '当前来源无法回查该窗口', unavailable: '回查失败',
};

const READONLY_CMD_HEAD = /^(?:sudo\s+)?(?:du|df|lsof|ls|stat|find|journalctl|systemctl\s+status|ps|top|free|uptime|vmstat|iostat|iotop|ss|netstat|dmesg|tail|head|cat|wc|lsblk|mount|findmnt|show\s+|select\s+|explain\s+|describe\s+|desc\s+)/i;
const UNSAFE_CMD_PATTERN = /(?:&&|\|\||;|[<>]|`|\$\(|\b(?:rm|mv|cp|kill|pkill|killall|chmod|chown|truncate|dd|mkfs|shutdown|reboot|systemctl\s+(?:restart|stop|start|reload)|delete|update|drop|alter|insert)\b)/i;

export function extractReadonlyCommand(action: string): string | null {
  const re = /`([^`\n]{6,220})`/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(action)) !== null) {
    const candidate = match[1].trim();
    if (READONLY_CMD_HEAD.test(candidate) && !UNSAFE_CMD_PATTERN.test(candidate)) return candidate;
  }
  return null;
}

async function copyReadonlyCommand(cmd: string) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(cmd);
      showToast('已复制只读排查命令。', 'success');
      return;
    }
  } catch { /* fall through */ }
  showToast('当前环境不支持自动复制，请手动选择命令复制。', 'warning');
}

function humanizeFactStatement(statement: string): string {
  const m = /^(?:监控指标|查询指标)（([a-z][a-z0-9_.-]+)）：(.+)$/.exec(statement.trim());
  if (!m) return statement;
  const friendly = metricDisplayName(m[1]);
  return friendly !== m[1] ? `${friendly}：${m[2]}` : statement;
}

function extractOutputSha256(summary: string): string | null {
  const m = /SHA256[:：]\s*([0-9a-f]{16,64})/i.exec(summary);
  return m ? m[1] : null;
}

interface HighlightKpi {
  label: string;
  value: string;
  sub: string;
  tone?: 'warn' | 'ok';
}

function extractHighlightKpis(
  evidenceList: InvestigationEvidence[],
  facts: Array<{ statement: string }>,
): HighlightKpi[] {
  const kpis: HighlightKpi[] = [];
  const seen = new Set<string>();
  const push = (item: HighlightKpi) => {
    if (seen.has(item.label) || kpis.length >= 4) return;
    seen.add(item.label);
    kpis.push(item);
  };
  const texts = [
    ...evidenceList.filter(e => e.status === 'available').map(e => e.summary ?? ''),
    ...facts.map(f => f.statement ?? ''),
    ...evidenceList.filter(e => e.status !== 'available').map(e => e.summary ?? ''),
  ].filter(Boolean);

  for (const text of texts) {
    if (text.includes('Linux 现场快照')) {
      const mountMatch = /(\/[^\s%，、（）]*)\s+(\d+(?:\.\d+)?)%（(?:剩余\s+([^，）]+))?(?:，?inode\s+(\d+(?:\.\d+)?)%)?）/.exec(text);
      if (mountMatch) {
        const [, mount, pctStr, avail, inodeStr] = mountMatch;
        const pct = Number(pctStr);
        push({
          label: `${mount === '/' ? '根分区 /' : `挂载点 ${mount}`} 使用率`,
          value: `${pctStr}%`,
          sub: avail ? `剩余 ${avail}` : 'SSH 现场快照',
          tone: pct >= 80 ? 'warn' : undefined,
        });
        if (inodeStr) {
          const inode = Number(inodeStr);
          push({
            label: `${mount === '/' ? '根分区' : mount} Inode`,
            value: `${inodeStr}%`,
            sub: inode < 80 ? '未见耗尽' : '需关注',
            tone: inode < 80 ? 'ok' : 'warn',
          });
        }
      }
      const loadMatch = /负载\s+(\d+(?:\.\d+)?)/.exec(text);
      const procMatch = /Top\s*进程\s+([A-Za-z0-9._-]+)（CPU\s+(\d+(?:\.\d+)?)%）/.exec(text);
      if (procMatch) {
        push({
          label: loadMatch ? 'Top 进程 / 负载' : 'Top 进程',
          value: procMatch[1],
          sub: loadMatch ? `CPU ${procMatch[2]}% · 负载 ${loadMatch[1]}` : `CPU ${procMatch[2]}%`,
        });
      } else if (loadMatch) {
        push({ label: '主机负载（1m）', value: loadMatch[1], sub: 'SSH 现场快照' });
      }
    }
    const alertMatch = /活跃告警[：:]\s*(\d+)\s*条\s*firing（(#\d+[^）]*)）/.exec(text);
    if (alertMatch) {
      push({ label: '活跃告警', value: `${alertMatch[1]} 条 firing`, sub: alertMatch[2], tone: 'warn' });
    }
    const metricMount = /linux\.disk\.usage-by-mount[^·]*·\s*(\/[^\s%，、]*)\s+(\d+(?:\.\d+)?)%/.exec(text);
    if (metricMount) {
      const [, mount, pctStr] = metricMount;
      push({
        label: `${mount === '/' ? '根分区 /' : `挂载点 ${mount}`} 使用率`,
        value: `${pctStr}%`,
        sub: '监控实时采样',
        tone: Number(pctStr) >= 80 ? 'warn' : undefined,
      });
    }
  }
  return kpis.length >= 2 ? kpis : [];
}

function dedupeFacts(facts: Array<{ statement: string; evidenceIds?: string[] }>): Array<{ statement: string; evidenceIds: string[]; count: number }> {
  const map = new Map<string, { statement: string; evidenceIds: string[]; count: number }>();
  for (const fact of facts) {
    const statement = humanizeFactStatement(fact.statement);
    const existing = map.get(statement);
    if (existing) {
      existing.count += 1;
      for (const id of fact.evidenceIds ?? []) {
        if (!existing.evidenceIds.includes(id)) existing.evidenceIds.push(id);
      }
    } else {
      map.set(statement, { statement, evidenceIds: [...(fact.evidenceIds ?? [])], count: 1 });
    }
  }
  return [...map.values()];
}

function describeActiveRunProgress(projection?: MessageProjection): string {
  if (!projection) return '';
  const settledIds = new Set(projection.parts.flatMap(r => r.part.type === 'tool_result' ? [r.part.toolCallId] : []));
  const toolParts = projection.parts.filter(r => r.part.type === 'tool_call');
  const isDone = (r: (typeof toolParts)[number]) => r.part.type === 'tool_call' && (
    ['settled', 'persisted'].includes(r.part.tool?.phase ?? '')
    || ['completed', 'failed', 'discarded'].includes(r.part.status ?? '')
    || Boolean(r.part.durable) || settledIds.has(r.part.call.id));
  const activeTool = [...toolParts].reverse().find(r => r.part.type === 'tool_call' && !isDone(r) && ['running', 'queued', 'planned'].includes(r.part.tool?.phase ?? ''));
  const finished = toolParts.filter(isDone);
  const formatTool = (r?: (typeof toolParts)[number]) => {
    const raw = r?.part.type === 'tool_call' ? (r.part.tool?.name || r.part.call.function.name) : '';
    return raw ? (toolFriendlyLabels[raw] ? `${toolFriendlyLabels[raw]}（${raw}）` : raw) : '';
  };
  const phaseText = activeTool
    ? '当前步骤：执行只读取证工具'
    : projection.phase === 'preparing' && projection.parts.length > 0
      ? '当前步骤：整理取证结果，继续分析'
      : `当前步骤：${runPhaseLabels[projection.phase] ?? '执行分析'}`;
  const activeText = formatTool(activeTool), lastText = formatTool(finished.at(-1)), count = finished.length;
  const suffix = activeText ? ` · 当前工具：${activeText}${count ? `（已完成 ${count} 项取证）` : ''}`
    : lastText ? ` · 最近一次取证：${lastText}（已完成 ${count} 项取证）`
    : count ? `（已完成 ${count} 项取证）` : '';
  return `${phaseText}${suffix}`;
}

function formatStopReason(
  result: InvestigationResultPage['items'][number] | undefined,
  reconciliation?: InvestigationRecord['lastRequestReconciliation'],
): string {
  const code = result?.result.execution?.reasonCode;
  if (!code) return '—';
  if (code !== 'CONTEXT_UNRECOVERABLE') return stopLabels[code] ?? code;
  const summaryText = result?.result.summary ?? '';
  const usageStatus = result?.result.provenance?.usageStatus;
  const dispatchStatus = result?.result.execution?.dispatchStatus;
  const recMatches = Boolean(reconciliation && reconciliation.runId === result?.runId);
  const recUnknown = recMatches && (reconciliation!.usageStatus === 'partial' || reconciliation!.resolution === 'outcome_unknown' || Boolean(reconciliation!.pendingOperationId));
  const recTokens = recMatches && Boolean(reconciliation!.knownUsage && (reconciliation!.knownUsage.inputTokens + reconciliation!.knownUsage.outputTokens) > 0);
  if (recUnknown || usageStatus === 'partial' || summaryText.includes('存在未确认回执或未知用量') || summaryText.includes('存在未确认的模型回执或未知用量')) {
    return dispatchStatus === 'dispatched' || summaryText.includes('此前已发送模型请求')
      ? '后续上下文预算校验未通过（此前已发送模型请求，但存在未确认回执或未知用量，请先核对账本）。'
      : '上下文预算校验未通过（存在未确认的模型回执或未知用量，请先核对账本）。';
  }
  if (dispatchStatus === 'dispatched' || recTokens || summaryText.includes('此前已发生的模型调用与用量已按实结算') || summaryText.includes('后续上下文预算校验未通过')) {
    return '后续上下文预算校验未通过（此前已发生的模型调用与用量已按实结算）。';
  }
  if (dispatchStatus === 'not_sent') return '执行前上下文预算校验未通过（模型请求未发送，本次未消耗额度）。';
  if (summaryText.includes('历史记录缺少执行与用量明细') || usageStatus === 'unavailable') {
    return '上下文预算校验未通过（缺少执行与用量明细，无法确认是否已发送请求）。';
  }
  return '上下文预算校验未通过（历史结果未记录发送状态，无法确认是否已发送请求）。';
}

function messageTimestampMs(message: Record<string, unknown>, fallbackIso?: string): number {
  const parts = message.messageParts as { createdAt?: string } | undefined;
  for (const candidate of [message.timestamp, message.createdAt, parts?.createdAt, fallbackIso]) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) return candidate;
    if (typeof candidate === 'string' && candidate.trim()) {
      const parsed = Date.parse(candidate);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return 0;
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

  private toggle(set: Set<string>, id: string) {
    if (set.has(id)) set.delete(id); else set.add(id);
    this.rerender();
  }
  private readonly isToolMessageExpanded = (id: string) => this.expandedToolMessages.has(id);
  private readonly onToggleToolMessageExpanded = (id: string) => this.toggle(this.expandedToolMessages, id);
  private readonly isToolExpanded = (id: string) => this.expandedToolCards.has(id);
  private readonly onToggleToolExpanded = (id: string) => this.toggle(this.expandedToolCards, id);
  private readonly onRequestUpdate = () => this.rerender();

  private rerender() {
    if (this.isConnected && this.latestParams) this.setValue(this.renderMessages(this.latestParams));
  }

  private renderMessages({ runKey, messages, filteredTools, fallbackTimestampIso, authToken }: ProcessMessagesRenderParams): TemplateResult {
    return html`<div class="investigation-messages" aria-label="调查消息">
      ${messages.length ? messages.flatMap((message, i) =>
        (messagePartsRenderRows(message, filteredTools) ?? [{ partId: null, message }]).map((row, rowIndex) => {
          const rowKey = row.partId || message.id || `msg-${runKey}-${i}-${rowIndex}`;
          return renderMessageGroup(
            { kind: 'group', role: String(row.message.role ?? 'assistant'), key: rowKey, messages: [{ message: row.message, key: rowKey }], timestamp: messageTimestampMs(row.message, fallbackTimestampIso), isStreaming: false },
            { showReasoning: false, showToolCalls: true, autoExpandToolCalls: false, isToolMessageExpanded: this.isToolMessageExpanded, onToggleToolMessageExpanded: this.onToggleToolMessageExpanded, isToolExpanded: this.isToolExpanded, onToggleToolExpanded: this.onToggleToolExpanded, onRequestUpdate: this.onRequestUpdate, assistantAttachmentAuthToken: authToken },
          );
        }),
      ) : html`<app-empty-state title="暂无过程消息"></app-empty-state>`}
    </div>`;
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

  protected override disconnected() {
    this.expandedToolMessages.clear();
    this.expandedToolCards.clear();
  }
}

const renderInvestigationProcessMessages = directive(InvestigationProcessMessagesDirective);

function closeParentMenu(e: Event) {
  (e.currentTarget as HTMLElement | null)?.closest('details')?.removeAttribute('open');
}

function renderSummaryList(points: SummaryPoint[]) {
  if (!points.length) return html`<p class="investigation-result-summary">暂无结论摘要</p>`;
  if (points.length === 1 && !points[0].lead) {
    return html`<p class="investigation-result-summary">${points[0].text}</p>`;
  }
  return html`<ol class="inv-summary-list investigation-result-summary">${points.map((pt, idx) => html`
    <li class="inv-summary-item">
      <span class="inv-summary-num" aria-hidden="true">${idx + 1}</span>
      <span class="inv-summary-text">${pt.lead ? html`<strong>${pt.lead}：</strong>` : nothing}${pt.text}</span>
    </li>
  `)}</ol>`;
}

export function renderInvestigationDetail(controller: InvestigationsController, options: {
  permissions?: Set<string> | null;
  resourceNames?: Record<string, string>;
  draft: string;
  onDraft: (value: string) => void;
  onContinue: () => void;
  onQuickContinue?: (prompt: string) => void;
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
}) {
  const detail = controller.detail;
  if (controller.detailLoading) return html`<p role="status">正在加载调查…</p>`;
  if (!detail) return html`<app-empty-state title=${controller.forbidden ? '无访问权限' : '选择一个调查'} description="从列表打开已有调查或新建调查。"></app-empty-state>`;

  const active = !!detail.activeRequestId;
  const currentRun = detail.activeRequestId ? controller.snapshot?.runs.find(r => r.requestId === detail.activeRequestId) : undefined;
  const activeProgressText = active ? describeActiveRunProgress(currentRun ? controller.snapshot?.projection.runs[currentRun.runId] : undefined) : '';
  const execution = currentRun ? currentRun.resolution === 'outcome_unknown' ? 'unknown' : currentRun.state : detail.derivedRunState;
  const messages = investigationMessages(controller.snapshot, controller.history);
  const sortedResults = [...controller.results.items].sort((a, b) => b.version - a.version);
  const latestResult = sortedResults[0];
  const rawResultVersion = new URL(location.href).searchParams.get('resultVersion');
  const requestedResultVersion = options.selectedResultVersion != null
    ? options.selectedResultVersion : (rawResultVersion && /^[1-9]\d*$/.test(rawResultVersion) ? Number(rawResultVersion) : null);
  const result = requestedResultVersion !== null ? controller.results.items.find(item => item.version === requestedResultVersion) : latestResult;
  const requestedVersionMissing = requestedResultVersion !== null && !result && !controller.detailLoading;
  const isHistorical = Boolean(result && latestResult && result.version !== latestResult.version);
  const hertzBeatEventLink = safeHertzBeatSourceLink(detail);
  const returnTo = workspaceReturnTo(new URL(location.href).searchParams.get('returnTo'))
    || workspaceReturnTo(detail.context?.entry?.returnTo) || hertzBeatEventLink || '/workbench?workspaceTab=investigations';
  const latestVersionHref = (isHistorical || requestedVersionMissing) && latestResult
    ? (() => { const u = new URL(location.href); u.searchParams.set('resultVersion', String(latestResult.version)); return u.pathname + u.search; })() : null;
  const sourceEvents = extractInvestigationSourceEvents(detail, { permissions: options.permissions ?? null, origin: workspaceReturnTo(location.pathname + location.search) });
  const workflowEventIds = extractInvestigationWorkflowEventIds(detail);
  const renderEventLink = (ref: UnifiedSourceEventRef, cssClass = '') => html`<a class=${cssClass} data-workbench-key=${ref.workbenchKey} href=${ref.href}
    @click=${(e: MouseEvent) => openWorkbenchRecord(e, ref.href, ref.workbenchKey)}>${ref.linkLabel}</a>`;

  const dbInstances = (detail.resources ?? []).filter(ref => ref.type === 'instance');
  const primaryDbInstance = dbInstances.find(ref => ref.role === 'primary') ?? dbInstances[0];
  const canOpenSql = hasSlidePermission(options.permissions ?? null, 'instance:query');
  const sqlConsoleHref = (instanceId: number) => `/sql-console?${new URLSearchParams({ instanceId: String(instanceId), returnTo: `/workbench?investigation=${encodeURIComponent(detail.id)}` })}`;

  const clarificationOnly = result?.result.execution?.reasonCode === 'INVESTIGATION_CLARIFICATION_ONLY';
  const summary = result?.result.summary || '';
  const outputSha256 = summary ? extractOutputSha256(summary) : null;
  const gapEntries = (result?.result.unresolvedQuestions ?? [])
    .map((text, index) => ({ text, index }))
    .filter(g => g.text.trim() && !LEGACY_SYSTEM_GAPS.has(g.text.trim()));
  const gaps = gapEntries.map(g => g.text);
  const gapIndices = gapEntries.map(g => g.index);
  const gap = gaps[0];
  const firstGapIndex = gapEntries[0]?.index ?? 0;
  const priorities = ['critical', 'high', 'medium', 'low'];
  const recommendations = [...(result?.result.recommendations ?? [])].sort((a, b) => priorities.indexOf(a.priority) - priorities.indexOf(b.priority));
  const firstRec = recommendations[0]?.action;
  const firstReadonlyCmd = recommendations.map(r => extractReadonlyCommand(r.action)).find(Boolean) ?? null;
  const recoveryVerified = detail.problemStatus === 'resolved';
  const lifecycleEnded = detail.lifecycle === 'closed' || detail.lifecycle === 'archived';

  const activeTab: InvestigationDetailTab = options.detailTab ?? 'evidence';
  const setTab = (tab: InvestigationDetailTab) => options.onDetailTab?.(tab);
  const evidenceList = controller.evidence ?? [];
  const facts = result?.result.facts ?? [], hypotheses = result?.result.hypotheses ?? [], claims = result?.result.claims ?? [];
  const dedupedFacts = dedupeFacts(facts);
  const roundsCount = controller.results.items.length || (messages.length ? 1 : 0);
  const verifyMeta = verificationLabels[result?.result.rootCauseVerification?.status ?? 'unverified'] ?? verificationLabels.unverified;
  const canSupplement = !active && !lifecycleEnded;
  const jumpToGap = (index: number) => (options.onJumpToGap ? options.onJumpToGap(index) : setTab('notes'));

  const renderCitePills = (entries: Array<{ id: string; stance?: 'support' | 'refute' }>) => !entries.length ? nothing : html`<div class="inv-cite-row">${entries.map(({ id, stance }) => {
    const prefix = stance ? `${stance === 'support' ? '支持' : '反证'} · ` : '';
    const idx = evidenceList.findIndex(e => e.id === id);
    if (idx === -1) return html`<span class="inv-cite-missing">${prefix}引用暂不可查看</span>`;
    return html`<button type="button" class="inv-cite-pill ${stance ? `inv-cite-pill--${stance}` : ''} ${options.selectedEvidenceId === id ? 'active' : ''}"
      @click=${() => options.onSelectEvidence?.(id)}>${prefix}证据 ${idx + 1}</button>`;
  })}</div>`;
  const renderStancedRefs = (supportingIds?: string[], contradictingIds?: string[]) => renderCitePills([
    ...(supportingIds ?? []).map(id => ({ id, stance: 'support' as const })),
    ...(contradictingIds ?? []).map(id => ({ id, stance: 'refute' as const })),
  ]);

  const analysisRejected = Boolean(result && (result.result.execution?.reasonCode === 'INVESTIGATION_ANALYSIS_REJECTED' || result.result.summary?.startsWith('模型最终输出未通过')));
  const currentRoundState = isHistorical && result?.result.execution ? result.result.execution.state : execution;
  const currentRoundComplete = Boolean(result && result.result.execution?.state === 'completed' && !analysisRejected);
  const currentRoundHasEvidence = facts.length > 0 || claims.length > 0;
  const verifyStatus = result?.result.rootCauseVerification?.status;
  const causeVerified = verifyStatus === 'human_confirmed' || verifyStatus === 'experimentally_verified';
  const reconciliation = detail.lastRequestReconciliation;
  const canViewGovernanceUsage = hasSlidePermission(options.permissions ?? null, 'ai:view') && hasSlidePermission(options.permissions ?? null, 'config:manage');
  const activeExecution = active && (execution === 'running' || execution === 'queued' || !execution);
  const unknownBlocker = execution === 'unknown' || (!activeExecution && reconciliation?.resolution === 'outcome_unknown');
  const showReconciliationBanner = unknownBlocker || (!activeExecution && Boolean(reconciliation && reconciliation.usageStatus !== 'available'));
  const displayExecution = isHistorical && result?.result.execution ? result.result.execution.state : execution;
  const displayClarification = clarificationOnly && displayExecution === 'completed';

  const continueDisabled = active || unknownBlocker || controller.continuationUnavailable || controller.busy || controller.operationForbidden || controller.acceptanceUnknown || !controller.online || lifecycleEnded;
  const continueDisabledReason = !continueDisabled ? ''
    : lifecycleEnded ? '当前调查已关闭或归档；如需继续排查，请先点击右上角「重新打开调查」。'
    : active ? '当前分析正在执行中，请等待本轮结束或取消后再提交。'
    : unknownBlocker ? `存在未决模型请求回执${reconciliation?.requestId ? `（${reconciliation.requestId}）` : ''}，需先核对用量账本后才可继续。`
    : controller.operationForbidden ? '当前账号仅有只读权限，无权发起新一轮分析。'
    : !controller.online ? '实时连接已断开，请检查网络或点击「立即刷新」恢复同步后再继续。'
    : controller.acceptanceUnknown ? '上一条请求的受理状态尚未确认，请先刷新核对后再继续。'
    : controller.continuationUnavailable ? '部分完成结果的实时快照尚未与最新版本同步，请点击「立即刷新」同步后再继续。'
    : '正在提交或刷新调查数据，请稍候…';
  const canRefreshToUnlock = continueDisabled && !active && !controller.busy && !lifecycleEnded && !controller.operationForbidden && !unknownBlocker;

  // Title-row conditional single badge: routine progression lives in the full-width 4-stage stepper below;
  // show at most 1 badge next to the title ONLY for active / clarification / abnormal stop / lifecycle-ended states.
  const titleBadge: { label: string; variant: 'ok' | 'info' | 'warn' | 'danger' | 'muted' } | null = active
    ? { label: displayExecution === 'queued' ? '排队中' : '调查中', variant: 'info' }
    : lifecycleEnded ? { label: lifecycleLabels[detail.lifecycle], variant: 'muted' }
    : unknownBlocker || displayExecution === 'unknown' ? { label: '回执未知', variant: 'warn' }
    : displayExecution === 'failed' ? { label: '失败', variant: 'danger' }
    : displayExecution === 'timed_out' ? { label: '超时', variant: 'danger' }
    : displayExecution === 'cancelled' ? { label: '已取消', variant: 'warn' }
    : displayClarification ? { label: '待补充线索', variant: 'warn' }
    : null;

  // 4-stage closure stepper (full-width band below header)
  const step1Done = !clarificationOnly && (evidenceList.length > 0 || (currentRoundComplete && currentRoundHasEvidence));
  const step2Done = Boolean(result && currentRoundComplete && !clarificationOnly && (currentRoundHasEvidence || causeVerified));
  const step3Active = step2Done && !lifecycleEnded && !recoveryVerified;
  const latestRetest = detail.latestRetest && !detail.latestRetest.stale ? detail.latestRetest : null;

  type StepTone = 'done' | 'current' | 'warn' | 'pending';
  const step1: { tone: StepTone; label: string; icon: string; onClick: () => void } = active && !step1Done
    ? { tone: 'current', label: '证据采集中', icon: '1', onClick: () => setTab('process') }
    : step1Done
      ? { tone: 'done', label: '证据采集', icon: '✓', onClick: () => (evidenceList.length > 0 ? options.onEvidence() : setTab('evidence')) }
      : displayClarification
        ? { tone: 'warn', label: '待补充线索', icon: '!', onClick: () => setTab('notes') }
        : (currentRoundState === 'failed' || currentRoundState === 'timed_out' || currentRoundState === 'cancelled' || unknownBlocker)
          ? { tone: 'warn', label: `证据采集（${executionLabels[currentRoundState ?? 'unknown'] ?? '中断'}）`, icon: '!', onClick: () => setTab('process') }
          : { tone: 'pending', label: '证据采集', icon: '1', onClick: () => setTab('evidence') };

  const step2: { tone: StepTone; label: string; icon: string; onClick: () => void } = step2Done
    ? { tone: 'done', label: '形成结论', icon: '✓', onClick: () => setTab('evidence') }
    : active && step1Done
      ? { tone: 'current', label: '生成结论中', icon: '2', onClick: () => setTab('process') }
      : analysisRejected
        ? { tone: 'warn', label: '形成结论（未发布）', icon: '!', onClick: () => setTab('process') }
        : currentRoundState === 'partial'
          ? { tone: 'warn', label: '形成结论（部分）', icon: '!', onClick: () => setTab('process') }
          : currentRoundState === 'cancelled'
            ? { tone: 'warn', label: '形成结论（已取消）', icon: '!', onClick: () => setTab('process') }
            : (currentRoundState === 'failed' || currentRoundState === 'timed_out')
              ? { tone: 'warn', label: `形成结论（${executionLabels[currentRoundState]}）`, icon: '!', onClick: () => setTab('process') }
              : unknownBlocker
                ? { tone: 'warn', label: '形成结论（回执未知）', icon: '!', onClick: () => setTab('process') }
                : { tone: 'pending', label: '形成结论', icon: '2', onClick: () => setTab('evidence') };

  const step3: { tone: StepTone; label: string; icon: string; onClick: () => void } = recoveryVerified
    ? { tone: 'done', label: '核实/处置', icon: '✓', onClick: () => setTab('actions') }
    : detail.problemStatus === 'in_progress'
      ? { tone: 'current', label: '处置中', icon: '3', onClick: () => setTab('actions') }
      : step3Active
        ? { tone: 'current', label: '核实/处置', icon: '3', onClick: () => setTab('actions') }
        : { tone: 'pending', label: '核实/处置', icon: '3', onClick: () => setTab('actions') };

  const step4: { tone: StepTone; label: string; icon: string; onClick: () => void } = recoveryVerified
    ? { tone: 'done', label: detail.lifecycle === 'closed' ? '已验证恢复并关闭' : detail.lifecycle === 'archived' ? '已验证恢复（已归档）' : '已验证恢复（待关闭）', icon: '✓', onClick: () => setTab('actions') }
    : detail.problemStatus === 'not_applicable'
      ? { tone: 'pending', label: '恢复验证（不适用）', icon: '4', onClick: () => setTab('actions') }
      : latestRetest?.conclusion === 'not_improved'
        ? { tone: 'warn', label: '复测未改善', icon: '!', onClick: () => setTab('actions') }
        : latestRetest?.conclusion === 'insufficient_evidence'
          ? { tone: 'warn', label: '复测证据不足', icon: '!', onClick: () => setTab('actions') }
          : latestRetest?.conclusion === 'recovered'
            ? { tone: 'current', label: '观测已恢复（待人工确认）', icon: '4', onClick: () => setTab('actions') }
            : detail.lifecycle === 'archived'
              ? { tone: 'warn', label: '已归档（未验证恢复）', icon: '!', onClick: () => setTab('actions') }
              : detail.lifecycle === 'closed'
                ? { tone: 'warn', label: '已关闭（未验证恢复）', icon: '!', onClick: () => setTab('actions') }
                : { tone: 'pending', label: '恢复验证', icon: '4', onClick: () => setTab('actions') };

  const steps = [step1, step2, step3, step4];

  // Inline status alert banner inside conclusion card (human-readable Chinese, zero SHA256 / English codes)
  const stopReasonText = formatStopReason(result, reconciliation);
  const humanStopReason = stopReasonText && !/^[A-Z0-9_]+$/.test(stopReasonText) && stopReasonText !== '—'
    ? stopReasonText
    : '本轮执行达到预算或运行限制，已安全停止并保留部分结果。';
  const inlineAlert: { text: string; actionLabel: string; tone: 'warn' | 'muted' } | null = !result || active ? null
    : analysisRejected
      ? { text: '本轮模型总结未通过格式或证据引用校验，系统已拦截未发布以防幻觉；已保留全部只读检查记录（技术原因与原始哈希已归档至「执行过程」）。', actionLabel: '查看拒发详情 →', tone: 'warn' }
      : currentRoundState === 'partial'
        ? { text: `${humanStopReason} 已保留 ${facts.length || evidenceList.length} 项有效只读检查，可直接基于已有证据继续完成结论。`, actionLabel: '查看执行过程 →', tone: 'warn' }
        : currentRoundState === 'cancelled'
          ? { text: '本轮分析已由人工取消，未确认的中间输出不会发布；已采集的只读证据继续保留。', actionLabel: '查看执行过程 →', tone: 'muted' }
          : (currentRoundState === 'failed' || currentRoundState === 'timed_out')
            ? { text: `${humanStopReason} 已保留此前落盘的只读检查记录。`, actionLabel: '查看执行过程 →', tone: 'warn' }
            : null;

  // Ordered numbered summary points
  const summaryTruncated = !analysisRejected && isSummaryTruncated(summary, 520);
  const summaryPoints: SummaryPoint[] = !result ? []
    : analysisRejected ? [
      { lead: '拦截说明', text: '本轮模型输出未通过结构化或证据引用校验，已阻止发布以防幻觉；原始回执与校验原因已保留在「执行过程」。' },
      ...(dedupedFacts.length > 0
        ? [{ lead: '已保留事实', text: dedupedFacts.slice(0, 2).map(f => f.statement).join('；') + (dedupedFacts.length > 2 ? `（其余 ${dedupedFacts.length - 2} 项见下方核验事实）` : '') }]
        : evidenceList.length > 0 ? [{ lead: '已保留证据', text: `调查累计保留 ${evidenceList.length} 条只读检查记录，点击「查看证据」可查阅详情。` }] : []),
      { lead: '处理建议', text: '无需填报“缺口补充”；点击右侧「重新生成结论」即可直接复用已有证据重新整理结论。' },
    ]
    : parseSummaryPoints(summaryTruncated ? recordExcerpt(summary, 520) : summary.replace(/\s*原始输出\s*SHA256[:：]\s*[0-9a-f]{16,64}[。.]?/gi, ''));

  const highlightKpis = result && !requestedVersionMissing ? extractHighlightKpis(evidenceList, facts) : [];

  const nextTagLabel = active ? '分析进行中'
    : detail.lifecycle === 'archived' ? (recoveryVerified ? '已归档（已验证恢复）' : '已归档（未验证恢复）')
    : detail.lifecycle === 'closed' ? (recoveryVerified ? '已验证恢复并关闭' : '已关闭（未验证恢复）')
    : unknownBlocker ? '回执未知 · 待对账'
    : !result && !detail.legacyAnalysis ? '待开始分析'
    : recoveryVerified ? '已验证恢复（待关闭）'
    : analysisRejected ? '系统校验拦截'
    : currentRoundState === 'partial' ? '待完成总结'
    : clarificationOnly || gap ? '需先补齐缺口'
    : firstReadonlyCmd ? '可现场定位' : '可进入处置';
  const nextTagWarn = !active && (unknownBlocker || analysisRejected || currentRoundState === 'partial' || (lifecycleEnded && !recoveryVerified) || (!lifecycleEnded && !recoveryVerified && (clarificationOnly || Boolean(gap))));

  const recommendation = active ? '分析进行中，等待结果产出。'
    : detail.lifecycle === 'archived'
      ? (recoveryVerified ? '该调查已归档，已取得恢复验证回执，可在「处置与复测」回溯复测依据。' : '该调查已归档，未取得恢复验证依据，仅保留只读记录供回溯。')
    : detail.lifecycle === 'closed'
      ? (recoveryVerified ? '已取得恢复验证回执并关闭调查，可在「处置与复测」回溯复测依据。' : '该调查已关闭，但尚未取得复测或恢复验证依据。')
    : recoveryVerified ? '已取得恢复验证回执，可在「处置与复测」核对复测依据后关闭调查。'
    : analysisRejected ? '无需填报“缺口补充”；点击下方按钮可直接复用已保留的只读证据重新生成合规结论。'
    : currentRoundState === 'partial' ? '无需重新采集或填报缺口；点击下方按钮即可基于已保留的只读检查记录继续完成总结。'
    : firstRec && Array.from(firstRec.trim()).length <= 120 ? firstRec
    : clarificationOnly || gap ? '补充关键现场线索后重新分析，再决定后续处置。'
    : primaryDbInstance && canOpenSql ? '核对事实证据后，可前往 SQL 工作台执行受控处置并回填复测验证。'
    : '核对事实证据，按需开展人工处置并记录复测验证。';

  const quickContinue = (prompt: string) => {
    if (options.onQuickContinue) options.onQuickContinue(prompt);
    else void controller.continue(prompt);
  };

  const showVersionPicker = (sortedResults.length > 1 || isHistorical || requestedVersionMissing) && sortedResults.length > 0 && Boolean(result);
  const showMoreMenu = Boolean(options.onOpenHandoff || options.onOpenCaseTools);
  const conclusionHeading = requestedResultVersion !== null
    ? `指定结果（第 ${requestedResultVersion} 版）`
    : clarificationOnly ? '待补充线索'
    : analysisRejected ? `已核验事实速览（V${result!.version} · 结论未发布）`
    : currentRoundState === 'partial' && result ? `阶段性采集摘要（V${result.version}）`
    : result ? `当前结论（V${result.version}）` : '当前结论';

  const tabs: Array<{ id: InvestigationDetailTab; label: string; count?: string; warn?: boolean }> = [
    { id: 'evidence', label: '结论与排查' },
    { id: 'actions', label: '处置与复测' },
    { id: 'notes', label: '补充与协作', count: gaps.length ? String(gaps.length) : undefined, warn: Boolean(gaps.length) },
    { id: 'process', label: '执行过程', count: `${roundsCount} 轮` },
  ];

  const hasConflictingClaims = claims.some(c => (c.contradictingEvidenceIds?.length ?? 0) > 0);
  const hasClaimsOrHypotheses = claims.length > 0 || hypotheses.length > 0;
  const nextBoxShowsSqlPrimary = Boolean(
    !recoveryVerified
    && !(analysisRejected && !active && !lifecycleEnded)
    && !(currentRoundState === 'partial' && !active && !lifecycleEnded)
    && !(displayClarification && gap && canSupplement)
    && primaryDbInstance && !lifecycleEnded && !active && canOpenSql,
  );

  return html`
    <app-card class="investigation-decision" .compact=${true}>
      <div class="inv-hero-top">
        <div class="inv-hero-identity">
          <a class="inv-back-btn" @click=${(e: MouseEvent) => returnToWorkbench(e, returnTo)} href=${returnTo} title="返回来源页面" aria-label="返回来源页面">←</a>
          <div style="min-width:0;">
            <div class="inv-title-row">
              <h2 class="investigation-detail-title" tabindex="-1">${investigationSubject(detail.title, detail.context?.entry)}</h2>
              ${titleBadge ? html`<app-badge variant=${titleBadge.variant}>${titleBadge.label}</app-badge>` : nothing}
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
          ${showVersionPicker ? html`<label class="inv-version-picker"><span>结果版本</span><select aria-label="结果版本" @change=${(e: Event) => {
            const v = Number((e.target as HTMLSelectElement).value);
            if (Number.isSafeInteger(v) && v > 0) options.onSelectResultVersion?.(v);
          }}>${sortedResults.map(row => html`<option value=${String(row.version)} .selected=${row.version === result!.version}>V${row.version}${row.version === latestResult?.version ? '（最新）' : '（历史）'} · ${displayTime(row.result.createdAt)}</option>`)}</select></label>` : nothing}
          ${controller.results.nextBefore ? html`<button class="btn btn-sm" type="button" @click=${() => void controller.loadResults()}>更早版本</button>` : nothing}
          <button aria-busy=${String(controller.busy)} class="btn btn-refresh" ?disabled=${controller.busy} @click=${() => void controller.select(detail.id, requestedResultVersion)}>刷新</button>
          ${!active && !result && !detail.legacyAnalysis && !lifecycleEnded ? html`<button class="btn-primary btn-sm" ?disabled=${continueDisabled} @click=${() => void controller.continue(detail.goal)}>开始分析</button>` : nothing}
          ${active ? html`<button class="btn btn-sm" ?disabled=${controller.busy || controller.operationForbidden || controller.cancelRequested || !controller.online} @click=${() => void controller.cancel()}>${controller.cancelRequested ? '取消中…' : '取消分析'}</button>` : nothing}
          ${lifecycleEnded && !active && !controller.operationForbidden && controller.online ? html`<button class="btn btn-sm" type="button" ?disabled=${controller.busy} @click=${() => void controller.reopen()}>重新打开调查</button>` : nothing}
          ${primaryDbInstance && !lifecycleEnded && !active && canOpenSql && !nextBoxShowsSqlPrimary ? html`<a class="btn btn-sm" href=${sqlConsoleHref(primaryDbInstance.id)}>前往 SQL 工作台处置</a>` : nothing}
          ${!lifecycleEnded && !detail.legacyAnalysis && !controller.operationForbidden ? html`<button class="btn btn-sm" type="button" ?disabled=${active || controller.busy || !controller.online}
            title=${active ? '分析进行中，请等待结束或取消分析后再关闭调查' : !controller.online ? '连接中断，暂不可关闭调查' : '关闭当前调查'}
            @click=${() => options.onRequestClose?.()}>关闭调查</button>` : nothing}
          ${showMoreMenu ? html`<details class="inv-more-menu">
            <summary class="btn-ghost btn-sm inv-more-trigger" aria-label="更多操作">更多 ▾</summary>
            <div class="inv-more-popover">
              ${options.onOpenHandoff ? html`<button type="button" class="inv-more-item" @click=${(e: Event) => { closeParentMenu(e); options.onOpenHandoff?.(); }}>交接草案</button>` : nothing}
              ${options.onOpenCaseTools ? html`<button type="button" class="inv-more-item" @click=${(e: Event) => { closeParentMenu(e); options.onOpenCaseTools?.(); }}>案例与关联</button>` : nothing}
              <button type="button" class="inv-more-item" @click=${(e: Event) => { closeParentMenu(e); setTab('process'); }}>技术审计与执行过程</button>
            </div>
          </details>` : nothing}
        </div>
      </div>

      ${options.entryStartBlockedNotice ? html`<div class="inv-banner inv-banner--warn" role="status"><span>${options.entryStartBlockedNotice}</span>${options.onDismissEntryStartBlockedNotice ? html`<button type="button" class="inv-banner-link" @click=${options.onDismissEntryStartBlockedNotice}>知道了</button>` : nothing}</div>` : nothing}
      ${isHistorical && latestResult ? html`<div class="inv-banner inv-banner--warn" role="status"><span>当前查看历史版本（第 ${result!.version} 版），结论与核验事实已同步切换至该版本快照。</span>${options.onSelectResultVersion
        ? html`<button type="button" class="inv-banner-link" @click=${() => options.onSelectResultVersion?.(latestResult.version)}>切换到最新版（V${latestResult.version}）→</button>`
        : latestVersionHref ? html`<a class="inv-banner-link" href=${latestVersionHref}>切换到最新版</a>` : nothing}</div>` : nothing}
      ${showReconciliationBanner ? html`<div class="inv-banner inv-banner--warn" role="status"><span>
        ${unknownBlocker ? '上一次模型请求回执状态未知，系统已锁定继续提交（不会自动重放以免重复扣费）。' : '最近一次请求的用量回执处于部分/未完全确认状态。'}
        ${reconciliation ? html` requestId: <code>${reconciliation.requestId}</code>` : nothing}
        ${reconciliation?.pendingOperationId ? html` · 待决操作: <code>${reconciliation.pendingOperationId}</code>` : nothing}
        ${reconciliation?.knownUsage ? html` · 已知小计（输入 ${reconciliation.knownUsage.inputTokens} / 输出 ${reconciliation.knownUsage.outputTokens}）` : nothing}
      </span>${reconciliation && canViewGovernanceUsage ? html`<a class="inv-banner-link" href=${`/settings/ai/investigation?view=usage&requestId=${encodeURIComponent(reconciliation.requestId)}`}>前往用量对账 →</a>` : nothing}</div>` : nothing}
      ${active ? html`<div class="inv-banner inv-banner--info" role="status" aria-label="运行中进度">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;">
          <span class="inv-pulse-dot" aria-hidden="true"></span>
          <span>${activeProgressText || (result ? (clarificationOnly ? '新一轮分析执行中，以下保留上一版澄清事项。' : '新一轮分析执行中，以下保留上一版结论供对照。') : '分析进行中，正在收集指标与只读工具证据…')}</span>
          ${activeProgressText && result ? html`<span class="muted">（以下保留上一版结论供对照）</span>` : nothing}
          ${controller.cancelRequested ? html`<span class="muted">已发送取消请求，等待收尾…</span>` : nothing}
        </div>
        <button type="button" class="inv-banner-link" @click=${() => setTab('process')}>查看过程 →</button>
      </div>` : nothing}

      <div class="inv-progress" aria-label="调查闭环进度">
        ${steps.map((step, i) => html`
          ${i > 0 ? html`<span class="inv-step-line ${steps[i - 1].tone === 'done' ? 'done' : ''}" aria-hidden="true"></span>` : nothing}
          <button type="button" class="inv-step inv-step--${step.tone}" @click=${step.onClick}>
            <span class="inv-step-icon" aria-hidden="true">${step.icon}</span>
            <span class="inv-step-label">${step.label}</span>
          </button>
        `)}
      </div>

      ${detail.hertzBeatSource ? html`<details class="investigation-full-result inv-source-fold" aria-label="告警触发证据"><summary>告警触发证据</summary>
        <p>冻结时间 ${new Date(detail.hertzBeatSource.capturedAt).toLocaleString()}。<a href=${hertzBeatEventLink ?? '/events'}>查看源告警当前状态</a></p>
        <ul>${detail.hertzBeatSource.members.map(m => html`<li>告警 #${m.eventId}${m.historical ? html` · ${m.historical.metricId} · ${new Date(m.historical.startMs).toLocaleString()} 至 ${new Date(m.historical.endMs).toLocaleString()} · ${historicalStatusLabels[m.historical.status] ?? '待核对'}${m.historical.series ? html`（${m.historical.series.reduce((sum, s) => sum + s.points.length, 0)} 个样本）` : nothing}${m.historical.samplesExpired ? ' · 原始样本已过期' : m.historical.samplesOmitted ? ' · 原始样本超出保留容量' : nothing}` : nothing}</li>`)}</ul>
      </details>` : nothing}

      <div class="inv-conclusion" aria-label="本次调查结果">
        <div class="inv-conclusion-main">
          ${inlineAlert ? html`<div class="inv-inline-alert inv-inline-alert--${inlineAlert.tone}" role="status">
            <span>${inlineAlert.text}</span>
            <button type="button" class="inv-banner-link" @click=${() => setTab('process')}>${inlineAlert.actionLabel}</button>
          </div>` : nothing}
          <div class="inv-conclusion-head">
            <div class="inv-conclusion-title-group">
              <span class="inv-section-label">${conclusionHeading}</span>
              ${result ? html`<app-badge variant=${verifyMeta.variant}>${verifyMeta.label}</app-badge>` : nothing}
              ${result && hasConflictingClaims ? html`<app-badge variant="warn">证据冲突</app-badge>` : nothing}
            </div>
            ${result ? html`<span class="inv-conclusion-meta">${evidenceList.length > 0 ? `基于 ${evidenceList.length} 条只读证据` : facts.length > 0 ? `本版引用 ${facts.length} 条事实` : ''}${result.result.createdAt ? `${evidenceList.length > 0 || facts.length > 0 ? ' · ' : ''}更新于 ${displayTime(result.result.createdAt)}` : ''}</span>` : nothing}
          </div>
          ${requestedVersionMissing ? html`
            <p role="alert" class="inv-alert-text">${controller.results.nextBefore ? `尚未在已加载列表中找到第 ${requestedResultVersion} 版结果，可加载更早版本继续查找，或确认查看权限。` : `未找到第 ${requestedResultVersion} 版结果，或当前无权查看。`}</p>
            <div class="investigation-next-actions">
              ${controller.results.nextBefore ? html`<button class="btn btn-sm" type="button" @click=${() => void controller.loadResults()}>加载更早版本</button>` : nothing}
              <a class="btn btn-sm" @click=${(e: MouseEvent) => returnToWorkbench(e, returnTo)} href=${returnTo}>返回来源页面</a>
              ${latestVersionHref ? html`<a class="btn btn-sm" href=${latestVersionHref}>查看最新版（第 ${latestResult!.version} 版）</a>` : nothing}
            </div>
          ` : result ? html`
            ${isHistorical && latestVersionHref && !options.onSelectResultVersion ? html`<p role="status" class="muted" style="margin:0 0 6px;">当前查看历史版本（第 ${result.version} 版），<a href=${latestVersionHref}>切换到最新版</a>。</p>` : nothing}
            ${active ? html`<span class="sr-only">新一轮分析执行中</span>` : nothing}
            ${renderSummaryList(summaryPoints)}
            ${summaryTruncated ? html`<details class="investigation-full-result"><summary>展开完整结论</summary><p class="investigation-result-summary">${summary}</p></details>` : nothing}
            ${highlightKpis.length > 0 ? html`<div class="inv-kpi-strip" aria-label="关键指标速览">
              ${highlightKpis.map(kpi => html`<div class="inv-kpi-tile">
                <div class="inv-kpi-label">${kpi.label}</div>
                <div class="inv-kpi-val-row">
                  <span class="inv-kpi-value ${kpi.tone ? `inv-kpi-value--${kpi.tone}` : ''}">${kpi.value}</span>
                  <span class="inv-kpi-sub">${kpi.sub}</span>
                </div>
              </div>`)}
            </div>` : nothing}
          ` : html`<p role="status" class="muted" style="margin:4px 0 0;">${active ? '正在收集指标与日志证据…'
            : detail.legacyAnalysis ? '历史记录仅保留自由文本摘要，可在下方展开查看。'
            : detail.lifecycle === 'archived' ? '调查已归档，未生成分析结果。'
            : detail.lifecycle === 'closed' ? '调查已关闭，未生成分析结果。'
            : execution === 'cancelled' ? '分析已取消，未生成结果。' : '尚未生成分析结果，点击右上角「开始分析」。'}</p>`}
        </div>
        <aside class="inv-next-box" aria-label="建议下一步">
          <div class="inv-next-body">
            <div class="inv-next-head"><span class="inv-next-label">建议下一步</span><span class="inv-next-tag ${nextTagWarn ? 'warn' : ''}">${nextTagLabel}</span></div>
            <div class="inv-next-text">${recommendation}</div>
          </div>
          <div class="investigation-next-actions">
            ${recoveryVerified ? html`<button class="btn-primary btn-sm" type="button" @click=${() => setTab('actions')}>查看恢复验证回执</button>`
              : analysisRejected && !active && !lifecycleEnded ? html`
                <button class="btn-primary btn-sm" type="button" ?disabled=${continueDisabled} @click=${() => quickContinue('请严格基于当前调查已保留的有效只读证据，重新整理并输出合规的运维分析结论与可执行建议。')}>重新生成结论</button>
                <button class="btn btn-sm" type="button" @click=${() => setTab('process')}>查看拒发原因</button>`
              : currentRoundState === 'partial' && !active && !lifecycleEnded ? html`
                <button class="btn-primary btn-sm" type="button" ?disabled=${continueDisabled} @click=${() => quickContinue('请基于已保留的只读检查证据继续完成综合分析，输出清晰的运维结论与处置建议。')}>继续完成分析</button>
                <button class="btn btn-sm" type="button" @click=${() => setTab('process')}>查看执行过程</button>`
              : displayClarification && gap && canSupplement ? html`<button class="btn-primary btn-sm inv-next-btn" type="button" @click=${() => jumpToGap(firstGapIndex)}>去补充缺口线索</button>`
              : primaryDbInstance && !lifecycleEnded && !active && canOpenSql ? html`
                <a class="btn-primary btn-sm" href=${sqlConsoleHref(primaryDbInstance.id)}>前往 SQL 工作台处置</a>
                ${gap && canSupplement ? html`<button class="btn btn-sm inv-next-btn" type="button" @click=${() => jumpToGap(firstGapIndex)}>去补充缺口线索</button>` : nothing}`
              : firstReadonlyCmd && !active && !lifecycleEnded ? html`
                <button class="btn-primary btn-sm" type="button" @click=${() => void copyReadonlyCommand(firstReadonlyCmd)}>复制首选排查命令</button>
                <button class="btn btn-sm" type="button" @click=${() => setTab('actions')}>去处置与复测</button>`
              : gap && canSupplement ? html`<button class="btn-primary btn-sm inv-next-btn" type="button" @click=${() => jumpToGap(firstGapIndex)}>去补充缺口线索</button>`
              : result && !active && !lifecycleEnded ? html`<button class="btn btn-sm" type="button" @click=${() => setTab('actions')}>去处置与复测</button>`
              : nothing}
            ${sourceEvents[0] ? renderEventLink(sourceEvents[0], 'btn-ghost btn-sm') : nothing}
          </div>
        </aside>
      </div>
    </app-card>

    <app-card class="inv-workspace-card" .compact=${true}>
      <div class="inv-tabs-bar">
        <div class="inv-tabs" role="tablist" aria-label="调查内容分组" @keydown=${tabKeydown}>
          ${tabs.map(t => html`<button role="tab" type="button" aria-selected=${String(activeTab === t.id)} tabindex=${activeTab === t.id ? 0 : -1}
            class="inv-tab ${activeTab === t.id ? 'active' : ''}" @click=${() => setTab(t.id)}>${t.label}${t.count ? html`<span class="inv-tab-count ${t.warn ? 'warn' : ''}">${t.count}</span>` : nothing}</button>`)}
        </div>
        <div class="inv-tabs-right">
          ${activeTab === 'evidence' && evidenceList.length > 0 ? html`<span class="inv-tabs-hint">点击任意「证据 N」定位原始采集记录</span>` : nothing}
          ${evidenceList.length > 0 || controller.results.items.length > 0 ? html`<button type="button" class="btn btn-sm inv-evidence-trigger" @click=${options.onEvidence}>查看证据${evidenceList.length > 0 ? `（${evidenceList.length}）` : ''}</button>` : nothing}
        </div>
      </div>

      <div class="inv-tab-panel">
        ${activeTab === 'evidence' ? html`
          <div class="inv-analysis-col">
            ${recommendations.length ? html`<section class="inv-block" aria-label="排查与处置建议">
              <div class="inv-block-head"><h3>排查与处置建议</h3><span class="muted">按优先级排列 · 仅提供只读定位与人工处置参考</span></div>
              <ul class="inv-rec-cards">${recommendations.map(rec => {
                const p = priorityMeta[rec.priority] ?? { label: '常规', cls: 'prio-low' };
                const cmd = extractReadonlyCommand(rec.action);
                return html`<li class="inv-rec-card">
                  <div class="inv-rec-top">
                    <span class="inv-prio ${p.cls}">${p.label}</span>
                    <span class="inv-rec-action">${rec.action}</span>
                  </div>
                  ${cmd ? html`<div class="inv-cmd-bar">
                    <code class="inv-cmd-code">${cmd}</code>
                    <button type="button" class="inv-cmd-copy" @click=${() => void copyReadonlyCommand(cmd)}>复制命令</button>
                  </div>` : nothing}
                </li>`;
              })}</ul>
            </section>` : nothing}

            ${hasClaimsOrHypotheses ? html`<section class="inv-block" aria-label="关键发现与依据">
              <div class="inv-block-head"><h3>关键发现与依据</h3><span class="muted">点击「证据 N」滑出右侧原始采集记录</span></div>
              <ol class="inv-facts-cards">
                ${claims.map((c, idx) => html`<li>
                  <span class="inv-fact-idx">${idx + 1}</span>
                  <div class="inv-fact-body">
                    <div class="inv-finding-top">
                      <app-badge variant=${c.kind === 'fact' ? 'info' : 'muted'}>${c.kind === 'fact' ? '事实' : '推断'}</app-badge>
                      ${renderStancedRefs(c.supportingEvidenceIds, c.contradictingEvidenceIds)}
                    </div>
                    <p>${c.statement}</p>
                  </div>
                </li>`)}
                ${hypotheses.map((h, idx) => html`<li>
                  <span class="inv-fact-idx">${claims.length + idx + 1}</span>
                  <div class="inv-fact-body">
                    <div class="inv-finding-top">
                      <app-badge variant=${h.status === 'supported' ? 'ok' : h.status === 'refuted' ? 'danger' : 'muted'}>${{ supported: '有证据支持', refuted: '已反驳', unknown: '待验证' }[h.status]}</app-badge>
                      ${renderStancedRefs(h.supportingEvidenceIds, h.contradictingEvidenceIds)}
                    </div>
                    <p>${h.statement}</p>
                  </div>
                </li>`)}
              </ol>
            </section>` : dedupedFacts.length ? html`<section class="inv-block" aria-label="关键发现与依据">
              <div class="inv-block-head"><h3>${analysisRejected || currentRoundState === 'partial' ? '已保留检查记录' : '关键发现与依据'}（${dedupedFacts.length}）</h3><span class="muted">每条记录均绑定原始只读采集证据</span></div>
              <ol class="inv-facts-cards">${dedupedFacts.map((fact, idx) => html`<li>
                <span class="inv-fact-idx">${idx + 1}</span>
                <div class="inv-fact-body">
                  <p>${fact.statement}${fact.count > 1 ? html` <span class="inv-repeat-badge">已归并 ${fact.count} 次同类采样</span>` : nothing}</p>
                  ${renderCitePills(fact.evidenceIds.map(id => ({ id })))}
                </div>
              </li>`)}</ol>
            </section>` : nothing}

            ${hasClaimsOrHypotheses && dedupedFacts.length ? html`<details class="inv-context-fold" aria-label="原始核验事实明细">
              <summary>原始核验事实明细（${dedupedFacts.length}）</summary>
              <div class="inv-fold-body">
                <ol class="inv-facts-cards">${dedupedFacts.map((fact, idx) => html`<li>
                  <span class="inv-fact-idx">${idx + 1}</span>
                  <div class="inv-fact-body">
                    <p>${fact.statement}${fact.count > 1 ? html` <span class="inv-repeat-badge">已归并 ${fact.count} 次</span>` : nothing}</p>
                    ${renderCitePills(fact.evidenceIds.map(id => ({ id })))}
                  </div>
                </li>`)}</ol>
              </div>
            </details>` : nothing}

            ${gaps.length ? html`<section class="inv-gaps-box" aria-label="待核实缺口">
              <div class="inv-gaps-head"><h3>▲ 待现场核实（${gaps.length}）</h3><span>工具关联不等于根因已验证</span></div>
              <ul class="inv-gaps-list">${gapEntries.map((g) => html`<li><span>${g.text}</span>${canSupplement ? html`<button type="button" class="inv-gap-action" @click=${() => jumpToGap(g.index)}>立即补充 →</button>` : nothing}</li>`)}</ul>
            </section>` : nothing}

            ${!lifecycleEnded && !detail.legacyAnalysis ? html`<section class="inv-quick-followup" aria-label="补充现场线索或继续追问">
              <div class="inv-quick-head">
                <span class="inv-quick-title">补充现场线索或继续追问</span>
                <span class="muted">${evidenceList.length > 0 ? `保留已有 ${evidenceList.length} 条有效证据，直接发起新一轮综合分析` : '补充现象或追问方向，发起新一轮分析'}</span>
              </div>
              ${continueDisabled && continueDisabledReason ? html`<div class="inv-banner inv-banner--warn inv-quick-banner" role="status">
                <span>当前暂不可提交：${continueDisabledReason}</span>
                ${canRefreshToUnlock ? html`<button type="button" class="inv-banner-link" @click=${() => void controller.select(detail.id, requestedResultVersion)}>立即刷新 →</button>` : nothing}
              </div>` : nothing}
              <div class="inv-quick-row">
                <input type="text" aria-label="快捷追问" maxlength="2000" placeholder="补充现场排查现象、变更单号或进一步追问方向…"
                  .value=${options.draft}
                  @input=${(e: Event) => options.onDraft((e.target as HTMLInputElement).value)}
                  @keydown=${(e: KeyboardEvent) => { if (e.key === 'Enter' && !e.isComposing && !continueDisabled && options.draft.trim()) { e.preventDefault(); options.onContinue(); } }} />
                <button type="button" class="btn-primary btn-sm" ?disabled=${continueDisabled || !options.draft.trim()} @click=${options.onContinue}>${execution === 'partial' ? '从部分结果继续' : '继续分析'}</button>
              </div>
            </section>` : nothing}

            ${detail.legacyAnalysis ? html`<details open class="inv-context-fold"><summary>历史分析原文（#${detail.legacyAnalysis.analysisId}）</summary><pre class="legacy-analysis-result" style="white-space:pre-wrap;overflow-wrap:anywhere">${detail.legacyAnalysis.view.summary}</pre></details>` : nothing}
            ${detail.profileId === 'system' ? html`<system-investigation-facts .investigationId=${detail.id} .version=${detail.version} .disabled=${active || controller.busy || controller.operationForbidden || !controller.online || lifecycleEnded} @platform-verification-saved=${() => void controller.select(detail.id)}></system-investigation-facts>` : nothing}
            ${options.sourceEvidence ? html`<details class="investigation-source inv-context-fold"><summary>原始事件与授权上下文</summary><div class="inv-fold-body">${options.sourceEvidence}</div></details>` : nothing}
            <details class="inv-context-fold" aria-label="调查目标"><summary>调查目标</summary><div class="inv-fold-body"><p style="margin:0;white-space:pre-wrap;overflow-wrap:anywhere">${detail.goal}</p></div></details>
          </div>
        ` : activeTab === 'actions' ? html`
          <div class="inv-tab-stack">
            ${dbInstances.length > 0 ? html`<app-card aria-label="SQL 工作台处置"><span slot="header">数据库受控处置（SQL 工作台）</span>
              <p class="muted" style="margin:0 0 10px;">数据库排查与受控变更统一经由 SQL 工作台执行与审批。完成后返回本页，在下方「后续观测与处置后复测」绑定已提交的 SQL 操作号并核验恢复。</p>
              ${canOpenSql ? html`<div class="investigation-next-actions">${dbInstances.map(ref => html`<a class=${ref === primaryDbInstance ? 'btn-primary btn-sm' : 'btn btn-sm'} href=${sqlConsoleHref(ref.id)} title=${`${ref.type}:${ref.id}`}>${dbInstances.length === 1 ? '前往 SQL 工作台处置' : `前往 SQL 工作台处置（${friendlyResourceName(ref, options.resourceNames)}${ref.role === 'primary' ? ' · 主对象' : ''}）`}</a>`)}</div>`
                : html`<p class="muted" style="margin:0;">当前账号无 SQL 查询/执行权限（需要 instance:query）。</p>`}
            </app-card>` : nothing}
            <investigation-workflow .investigationId=${detail.id} .version=${detail.version} .eventIds=${workflowEventIds} .originUntil=${detail.context?.to ?? ''} .resourceNames=${options.resourceNames ?? {}} .active=${active} .readonly=${controller.operationForbidden || !controller.online || controller.acceptanceUnknown || lifecycleEnded} @investigation-workflow-saved=${() => void controller.refreshAfterWorkflow()} @investigation-retest-confirm-close=${(e: CustomEvent<RetestRecoveryPrefill>) => options.onPrefillRecoveryClose?.(e.detail)}></investigation-workflow>
          </div>
        ` : activeTab === 'notes' ? (() => {
          const canStructuredGap = Boolean(result && !detail.legacyAnalysis && gaps.length > 0);
          const mode: InvestigationContinueMode = canStructuredGap && options.continueMode === 'gap' ? 'gap' : 'freeform';
          return html`<div class="inv-two-col">
            <div class="inv-tab-stack"><app-card class="inv-continue-card"><span slot="header">继续排查</span>
              ${canStructuredGap ? html`<div class="inv-mode-switch" role="group" aria-label="继续排查方式">
                <button type="button" class=${mode === 'freeform' ? 'btn btn-sm active' : 'btn-ghost btn-sm'} aria-pressed=${String(mode === 'freeform')} @click=${() => options.onContinueMode?.('freeform')}>自由追问</button>
                <button type="button" class=${mode === 'gap' ? 'btn btn-sm active' : 'btn-ghost btn-sm'} aria-pressed=${String(mode === 'gap')} @click=${() => options.onContinueMode?.('gap')}>针对缺口补充（${gaps.length}）</button>
              </div>` : nothing}
              ${continueDisabled && continueDisabledReason ? html`<div class="inv-banner inv-banner--warn" role="status" style="margin-bottom:10px;">
                <span>当前暂不可提交：${continueDisabledReason}</span>
                ${canRefreshToUnlock ? html`<button type="button" class="inv-banner-link" @click=${() => void controller.select(detail.id, requestedResultVersion)}>立即刷新 →</button>` : nothing}
              </div>` : nothing}
              ${mode === 'gap' && result ? html`<investigation-supplement .embedded=${true} .investigationId=${detail.id} .resultId=${result.id} .resultVersion=${result.version}
                .gaps=${gaps} .gapIndices=${gapIndices} .selectedGapIndex=${options.selectedGapIndex} .disabled=${continueDisabled}
                .submit=${(message: string, supplement: NonNullable<InvestigationRequest['supplement']>) => controller.continue(message, supplement)}></investigation-supplement>`
              : html`<div class="inv-continue-box">
                <app-form-field label="补充新现象或追问方向" hint=${active ? '当前分析结束后可提交补充问题。' : '系统将保留历史结果与证据，并基于新线索启动新一轮分析。'}>
                  <textarea aria-label="继续调查" rows="3" maxlength="2000" placeholder="输入新的排查线索、变更单号或追问方向…" .value=${options.draft} @input=${(e: Event) => options.onDraft((e.target as HTMLTextAreaElement).value)}></textarea>
                </app-form-field>
                <div class="inv-continue-actions">
                  <button class="btn-primary btn-sm" ?disabled=${continueDisabled || !options.draft.trim()} @click=${options.onContinue}>${execution === 'partial' ? '从部分结果继续' : '提交新一轮分析'}</button>
                </div>
              </div>`}
            </app-card></div>
            <div class="inv-tab-stack"><investigation-feedback .evidence=${controller.evidence} .resultEvidenceIds=${resultEvidenceIdsOf(result?.result)} .investigationId=${detail.id} .resultId=${result?.id ?? ''}
              .resultVersion=${result?.version ?? 0} .investigationVersion=${detail.version} .lifecycle=${detail.lifecycle} .prefill=${options.feedbackPrefill ?? null}
              .onReopen=${() => void controller.reopen()} .activeRequest=${active} .readonly=${controller.operationForbidden || !controller.online}
              @investigation-feedback-saved=${() => { void controller.refreshFacts(); void controller.loadList(); }}></investigation-feedback></div>
          </div>`;
        })() : html`
          <div class="inv-tab-stack" aria-label="执行过程与技术详情">
            <dl class="inv-tech-dl">
              <div><dt>会话标识</dt><dd>${detail.sessionId}</dd></div>
              ${result ? html`
                <div><dt>分析标识</dt><dd>${result.runId}</dd></div>
                <div><dt>停止原因</dt><dd>${formatStopReason(result, reconciliation)}</dd></div>
                ${result.result.execution?.rejectionReason ? html`<div><dt>校验拒发原因</dt><dd>${rejectionReasonLabels[result.result.execution.rejectionReason] ?? result.result.execution.rejectionReason}（<code>${result.result.execution.rejectionReason}</code>）</dd></div>` : nothing}
                ${outputSha256 ? html`<div><dt>原始输出哈希</dt><dd><code>sha256:${outputSha256}</code></dd></div>` : nothing}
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
              return html`
                ${result?.runId && filteredMessages.length && filteredMessages.length !== messages.length ? html`<p class="muted" style="margin:0;">当前仅展示结果 V${result.version}（Run ${result.runId}）对应的 ${filteredMessages.length} 条执行记录（共 ${messages.length} 条会话历史）。</p>` : nothing}
                ${missingScopedRun ? html`<app-empty-state title=${`尚未加载第 ${result!.version} 版过程消息`} description=${controller.historyBefore ? `已加载的会话消息中没有此执行轮次的记录，点击「加载更早消息」以定位 Run ${result!.runId}。` : `未在已保留的会话历史中找到 Run ${result!.runId} 的执行消息。`}></app-empty-state>`
                  : renderInvestigationProcessMessages({ investigationId: detail.id, runKey: result?.runId ?? 'all', messages: filteredMessages, filteredTools: messagePartsToolOutputs(filteredMessages), fallbackTimestampIso: result?.result.createdAt ?? detail.createdAt, authToken: apiClient.getToken() })}
              `;
            })()}
          </div>
        `}
      </div>
    </app-card>`;
}
