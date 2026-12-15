import { approvalPlanBinding } from './operations-actions.ts';
import { sharedFieldStyles } from "../../styles/shared-field-styles.ts";
import { LitElement, html, css, nothing } from "lit";
import { sharedBtnStyles } from "../../styles/shared-btn-styles.ts";
import { sharedSkeletonStyles } from "../../styles/shared-skeleton-styles.js";
import { retryReadWithFocus } from '../controllers/retry-read-focus.js';
import { hasListPermission } from '../components/resource-list-access.js';
import { customElement, state } from "lit/decorators.js";
import "../components/app-dialog.js";
import "../components/app-card.js";
import "../components/app-data-table.js";
import "../components/app-badge.js";
import "../components/app-empty-state.js";
import "../components/app-notice.js";
import { EditorView, lineNumbers } from "@codemirror/view";
import { EditorState } from "@codemirror/state";
import { sql, MySQL, PostgreSQL } from "@codemirror/lang-sql";
import { oneDark } from "@codemirror/theme-one-dark";
import { authFetch } from "../../../api/index.js";

interface ApprovalRequest {
  id: number; instance_id: number; sql_text: string; risk_level: string;
  ai_recommendation: any; status: string; reviewed_by: number | null;
  review_notes: string | null; execution_result: any; created_at: string;
  target_database?: string;
  operation_id?: string | null;
  db_type?: string;
  instance_name?: string;
}

interface AgentApproval {
  id: string;
  tool_name: string;
  requester_id: number;
  args_redacted: unknown;
  resource_json: unknown;
  status: string;
  scope?: 'once' | 'window' | 'session';
  risk_level?: 'low' | 'medium' | 'high';
  used_count?: number;
  max_uses?: number;
  expires_at: string;
  created_at: string;
}

type HistoryItem = { kind: 'sql'; record: ApprovalRequest } | { kind: 'agent'; record: AgentApproval };
type ExecutionState = 'none' | 'success' | 'failed' | 'running' | 'unconfirmed' | 'unknown' | 'conflict';
type BatchReviewExecutionResult = {
  success?: boolean;
  executionState?: string;
  rowCount?: number;
  duration_ms?: number;
  error?: string;
  auditStatus?: 'failed';
  auditError?: string;
  reconciliationRequired?: boolean;
};
type BatchReviewResult = {
  id: number;
  success: boolean;
  error?: string;
  auditStatus?: 'failed';
  auditError?: string;
  execution_result?: BatchReviewExecutionResult | null;
};

const WRITABLE_SQL_DB_TYPES = new Set(['mysql', 'postgresql', 'oracle', 'dameng']);

export function isSqlExecutionEligible(request?: Pick<ApprovalRequest, 'db_type'> | null): boolean {
  const dbType = request?.db_type?.trim().toLowerCase();
  if (!dbType) return true;
  return WRITABLE_SQL_DB_TYPES.has(dbType);
}

function isWriteDisabledPayload(payload: { reasonCode?: unknown; error?: unknown } | null | undefined): boolean {
  if (!payload) return false;
  if (payload.reasonCode === 'SQL_WORKBENCH_WRITE_DISABLED') return true;
  if (typeof payload.error === 'string') {
    return payload.error === 'SQL_WORKBENCH_WRITE_DISABLED'
      || payload.error.startsWith('SQL_WORKBENCH_WRITE_DISABLED:');
  }
  return false;
}

function formatWriteDisabledMessage(detail?: unknown): string {
  const text = typeof detail === 'string' ? detail.trim() : '';
  const hasSpecificDetail = text.length > 0
    && text !== 'SQL_WORKBENCH_WRITE_DISABLED'
    && !text.startsWith('SQL_WORKBENCH_WRITE_DISABLED:');
  const prefix = hasSpecificDetail ? text : '当前实例未开放 SQL 工作台写入权限（写入限制已启用）';
  return `${prefix}。可取消勾选「审批后自动执行」改为仅审批，或联系管理员检查写入配置。`;
}

function formatBatchItemError(error?: string): string {
  if (!error) return '';
  if (error === 'SQL_WORKBENCH_WRITE_DISABLED' || error.startsWith('SQL_WORKBENCH_WRITE_DISABLED:')) {
    return '当前实例未开放 SQL 工作台写入，未执行（可取消自动执行后仅审批）';
  }
  const labels: Record<string, string> = {
    SQL_TARGET_BINDING_REQUIRED: '缺少目标绑定信息，未执行',
    SQL_TARGET_IDENTITY_DRIFT: '目标实例连接或默认库已变更，未执行',
    SQL_TARGET_IDENTITY_UNAVAILABLE: '无法校验目标实例身份，未执行',
    INSTANCE_SCOPE_REVOKED: '当前实例读写或审批权限已失效，未执行',
  };
  return labels[error] ?? error;
}

function batchItemNeedsAttention(item: BatchReviewResult): boolean {
  const execResult = approvalValue(item.execution_result);
  return !item.success
    || item.auditStatus === 'failed'
    || execResult?.auditStatus === 'failed'
    || execResult?.executionState === 'unknown'
    || execResult?.reconciliationRequired === true;
}

export function approvalValue(value: unknown): any {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}

export function approvalDecision(status: string): string {
  if (['approved', 'executed', 'execution_failed', 'executing', 'consumed'].includes(status)) return 'approved';
  return status;
}

// Presentation only: approval and consumption do not prove execution success.
export function approvalExecution(record: { status: string; execution_result?: unknown; used_count?: number }, agent = false): ExecutionState {
  const result = approvalValue(record.execution_result);
  const hasResult = result != null && result !== '';
  if (agent && (record.status === 'consumed' || Number(record.used_count ?? 0) > 0)) return 'unconfirmed';
  if (record.status === 'rejected' || record.status === 'cancelled' || record.status === 'expired') {
    return hasResult ? 'conflict' : 'none';
  }
  if (agent) return record.status === 'pending' ? 'none' : 'unconfirmed';
  // A failed SQL/audit acknowledgement can follow a commit; it is not a known failure.
  if (result?.executionState === 'unknown') {
    return record.status === 'executed' || record.status === 'execution_failed' || result?.success === true ? 'conflict' : 'unknown';
  }
  if (result?.executionState === 'not_started') {
    return record.status === 'executed' || result.success === true ? 'conflict' : 'none';
  }
  if (!hasResult && record.status !== 'executing') return record.status === 'pending' ? 'none' : 'unconfirmed';
  if (result?.success === false || result?.error || record.status === 'execution_failed') {
    return record.status === 'executed' || result?.success === true ? 'conflict' : 'failed';
  }
  if (record.status === 'executing') return result?.success === true ? 'conflict' : 'running';
  if (record.status === 'executed' || result?.success === true) return 'success';
  return 'unconfirmed';
}

const executionLabels: Record<ExecutionState, string> = {
  none: '未执行', success: '执行成功', failed: '执行失败', running: '执行中',
  unconfirmed: '结果待确认', unknown: '结果未知', conflict: '证据冲突',
};
const readableText = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const shortText = (value: string, length = 90) => {
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length > length ? text.slice(0, length) + '…' : text;
};
const evidenceText = (value: unknown): string => typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? '未提供';

export function agentApprovalsLoadError(status: number): string {
  if (status === 401 || status === 403) {
    return 'Agent 审批列表加载失败：当前用户没有审批查看权限';
  }
  if (status === 503) {
    return 'Agent 审批列表加载失败：审批表不可用，请检查数据库迁移';
  }
  return `Agent 审批列表加载失败（HTTP ${status}）`;
}

interface ApprovalEvent {
  id: number;
  request_id: number;
  event_type: 'submitted' | 'ai_reviewed' | 'claimed' | 'approved' | 'rejected' | 'executed' | 'execution_failed' | 'reconciliation_required' | 'notified';
  event_data: any;
  created_by: number | null;
  created_at: string;
}

interface OperationEvent { toState: string; reasonCode: string; metadata?: Record<string, unknown>; createdAt: string; }

@customElement("approval-dashboard")
export class ApprovalDashboard extends LitElement {
  static styles = [sharedFieldStyles, sharedBtnStyles, sharedSkeletonStyles, css`
    :host { display: block; padding: var(--space-xl); min-width: 0; color: var(--text); }
    * { box-sizing: border-box; }
    .page-head { display: flex; justify-content: space-between; align-items: start; gap: var(--space-md); margin-bottom: var(--space-xl); }
    h1 { font-size: 24px; margin: 0 0 var(--space-sm); color: var(--text-strong); }
    .caption { color: var(--muted); font-size: 12px; margin: 0; line-height: 1.6; }
    .history-toolbar { display: flex; flex-wrap: wrap; align-items: end; gap: var(--space-md); margin-bottom: var(--space-lg); }
    .history-toolbar label { display: grid; gap: var(--space-xs); font-size: 12px; color: var(--muted); }
    .history-toolbar .search { flex: 1; min-width: 180px; max-width: 380px; }
    .history-toolbar input, .history-toolbar select { width: 100%; min-height: 38px; font: inherit; font-size: 14px; color: var(--text); background: var(--card); border: 1px solid var(--border); border-radius: var(--radius-sm); padding: var(--space-sm) var(--space-md); }
    .history-notice { padding: var(--space-md) var(--space-lg); background: var(--bg-elevated); border-left: 3px solid var(--border-strong); border-radius: var(--radius-sm); font-size: 12px; line-height: 1.7; margin-bottom: var(--space-lg); }
    .history-notice strong { display: block; font-size: 14px; }
    .history-card::part(header), .history-card::part(footer) { display: none; }
    .table-scroll { overflow-x: auto; }
    app-data-table { min-width: 860px; }
    .history-detail { color: var(--accent-text); }
    .history-summary { display: block; max-width: 280px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-size: 14px; line-height: 1.5; font-weight: 500; }
    .history-target { display: block; max-width: 180px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .pagination { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: var(--space-md); padding: var(--space-md) var(--space-lg); border-top: 1px solid var(--border); font-size: 12px; }
    .pagination > div { display: flex; gap: var(--space-sm); align-items: center; }
    .evidence-section { margin: var(--space-lg) 0; min-width: 0; }
    .evidence-section h3 { font-size: 16px; margin: 0 0 var(--space-sm); }
    .evidence-section pre { white-space: pre-wrap; overflow-wrap: anywhere; font-family: var(--mono); font-size: 12px; background: var(--bg-elevated); padding: var(--space-md); border-radius: var(--radius-sm); max-height: 400px; overflow: auto; }
    .evidence-meta { display: flex; gap: var(--space-sm); flex-wrap: wrap; align-items: center; margin-bottom: var(--space-md); }
    .evidence-facts { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: var(--space-sm) var(--space-lg); margin: var(--space-lg) 0; }
    .evidence-facts dt { color: var(--muted); }
    .evidence-facts dd { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
    .pending-preview { max-height: none !important; overflow-wrap: anywhere; }
    .pending-detail { margin-top: var(--space-sm); }
    .meta-value, .timeline-detail { overflow-wrap: anywhere; min-width: 0; }
    .meta-row { gap: var(--space-md); }
    .detail-split > * { min-width: 0; }
    button:focus-visible, input:focus-visible, select:focus-visible, textarea:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    @media (max-width: 850px) { .detail-split { grid-template-columns: minmax(0, 1fr) !important; gap: var(--space-lg) !important; } }
    @media (max-width: 600px) {
      :host { padding: var(--space-md); }
      h1 { font-size: 22px; }
      .history-toolbar label { flex: 1; min-width: 130px; }
      .history-toolbar .search { flex-basis: 100%; max-width: none; }
      .actions, .batch-bar, .card-header { flex-wrap: wrap; }
      .batch-bar { height: auto !important; padding: var(--space-sm) !important; }
      .card-checkbox { min-width: 24px !important; }
    }
    .tabs { display: flex; gap: var(--space-xs); margin-bottom: var(--space-lg); border-bottom: 1px solid var(--border); }
    .tab { padding: var(--space-sm) var(--space-xl); font-size: var(--text-md); cursor: pointer; border: none; background: none; color: var(--muted); border-bottom: 2px solid transparent; }
    .tab.active { color: var(--accent-text); border-bottom-color: var(--accent); }
    .approval-card { margin-bottom: var(--space-md); }
    .approval-card::part(header), .approval-card::part(footer),
    .detail-split app-card::part(footer) { display: none; }
    .approval-card:hover::part(root) { border-color: var(--border-strong); }
    .approval-card.selected::part(root) { background: var(--accent-subtle); border-color: var(--accent); }
    .card-row { display: flex; align-items: flex-start; gap: var(--space-md); cursor: pointer; }
    .card-checkbox { margin-top: var(--space-xs); min-width: 44px; display: flex; align-items: center; justify-content: center; background: var(--secondary); border-radius: var(--radius-sm); }
    .card-checkbox input[type="checkbox"] { width: 16px; height: 16px; cursor: pointer; accent-color: var(--accent); }
    .card-body { overflow-wrap: anywhere; flex: 1; min-width: 0; }
    .card-header { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: var(--space-sm); }
    .sql-preview { font-family: var(--mono); font-size: var(--text-sm); padding: var(--space-sm); background: var(--bg-elevated); border-radius: var(--radius-sm); overflow: hidden; text-overflow: ellipsis; white-space: pre-wrap; max-height: 80px; }
    .actions { display: flex; gap: var(--space-sm); margin-top: var(--space-md); }

    .batch-bar { display: flex; align-items: center; gap: var(--space-md); height: 48px; padding: 0 var(--space-lg); margin-bottom: var(--space-md); background: var(--card); border: 1px solid var(--border); border-radius: var(--radius-md); animation: fade-in 0.2s ease; }
    .batch-bar .count { font-size: var(--text-md); color: var(--text); font-weight: 500; }
    .batch-bar .spacer { flex: 1; }
    .card-exec-checkbox { margin-top: var(--space-sm); padding-top: var(--space-md); border-top: 1px solid var(--border); font-size: var(--text-sm); color: var(--muted); display: flex; align-items: center; gap: var(--space-xs); }
    .card-exec-checkbox input[type="checkbox"] { width: 14px; height: 14px; cursor: pointer; accent-color: var(--accent); }
    .card-exec-checkbox label { cursor: pointer; user-select: none; }
    .exec-result { margin-top: var(--space-sm); font-size: var(--text-sm); padding: var(--space-xs) var(--space-sm); border-radius: var(--radius-sm); }
    .exec-result.success { color: var(--ok); background: var(--ok-subtle); }
    .exec-result.fail { color: var(--danger); background: var(--danger-subtle); }
    .skeleton-block { min-height: 8rem; }
    .ai-badge { font-size: var(--text-xs); padding: var(--space-xs) var(--space-sm); background: var(--bg-elevated); border-radius: var(--radius-sm); color: var(--muted); }
    .loading { padding: var(--space-xl); text-align: center; color: var(--muted); }
    .detail-header { display: flex; align-items: center; gap: var(--space-md); margin-bottom: 20px; }
    .back-link { color: var(--accent-text); cursor: pointer; font-size: var(--text-md); text-decoration: none; }
    .back-link:hover { text-decoration: underline; }
    .detail-title { font-size: var(--text-xl); font-weight: 600; color: var(--text-strong); margin: 0; }

    .error-box { background: var(--danger-subtle); color: var(--danger); padding: var(--space-sm) var(--space-md); border-radius: var(--radius-sm); font-size: var(--text-base); margin-bottom: var(--space-md); }
    .detail-split { display: grid; grid-template-columns: 1fr 360px; gap: 32px; align-items: start; }
    .detail-sql-panel .cm-editor { height: 100%; }
    .detail-sql-panel .cm-scroller { font-family: var(--mono); font-size: var(--text-base); overflow: auto; }
    .detail-sidebar { display: flex; flex-direction: column; gap: var(--space-lg); }
    .meta-row { display: flex; justify-content: space-between; padding: var(--space-sm) 0; font-size: var(--text-base); }
    .meta-label { color: var(--muted); }
    .meta-value { color: var(--text); font-weight: 500; text-align: right; }
    .timeline-list { position: relative; padding-left: 24px; }
    .timeline-list::before { content: ''; position: absolute; left: 11px; top: 0; bottom: 0; width: 2px; background: var(--border); }
    .timeline-node { display: flex; gap: var(--space-md); padding-bottom: 20px; position: relative; animation: fade-in 0.3s ease-out both; }
    .timeline-dot { width: 10px; height: 10px; border-radius: var(--radius-full); flex-shrink: 0; margin-top: var(--space-xs); z-index: 1; }
    .timeline-dot--submitted,
    .timeline-dot--notified { background: var(--accent); }
    .timeline-dot--ai_reviewed { background: var(--warn); }
    .timeline-dot--approved,
    .timeline-dot--executed { background: var(--ok); }
    .timeline-dot--rejected,
    .timeline-dot--execution_failed { background: var(--danger); }
    .timeline-content { min-width: 0; }
    .timeline-event-name { font-size: var(--text-md); font-weight: 500; color: var(--text-strong); }
    .timeline-timestamp { font-size: var(--text-sm); color: var(--muted); margin-top: 2px; }
    .timeline-detail { font-size: var(--text-sm); color: var(--text); margin-top: var(--space-xs); white-space: pre-wrap; }
    .detail-error { padding: var(--space-xl); text-align: center; color: var(--danger); }
    .detail-error button { margin-top: var(--space-md); }
  `];

  @state() private view: "list" | "detail" = "list";
  @state() private requests: ApprovalRequest[] = [];
  @state() private agentApprovals: AgentApproval[] = [];
  @state() private listError: string | null = null;
  @state() private agentApprovalsError: string | null = null;
  @state() private reviewingAgentTools: Set<string> = new Set();
  @state() private filter: "pending" | "processed" = "pending";
  @state() private historyQuery = '';
  @state() private decisionFilter = 'all';
  @state() private executionFilter = 'all';
  @state() private historyPage = 0;
  @state() private selectedAgent: AgentApproval | null = null;
  @state() private evidenceWarning = '';
  private listGeneration = 0;
  private detailGeneration = 0;
  private batchRequest: AbortController | null = null;
  private detailTrigger: HTMLElement | null = null;
  private accessChanged = () => this.clearApprovalReads('权限已变更，请重新读取审批列表。');

  private clearApprovalReads(message: string) {
    this.listGeneration++;
    this.requests = [];
    this.agentApprovals = [];
    this.agentApprovalsError = null;
    this.clearSelection();
    this.resetBatchDialog();
    this.executeAfterApprove = {};
    this.loading = false;
    this.listError = message;
    this.detailTrigger = null;
    void this.backToList();
  }
  private get historyContextKey() {
    try { return `slide.approval-history.v1:${JSON.parse(localStorage.getItem('user') ?? 'null')?.id ?? 'default'}`; }
    catch { return 'slide.approval-history.v1:default'; }
  }
  @state() private selectedIds: Set<number> = new Set();
  @state() private executeAfterApprove: Record<number, boolean> = {};
  @state() private loading: boolean = false;
  @state() private selectedRequest: ApprovalRequest | null = null;
  @state() private linkedApprovalId: number | null = null;
  @state() private batchDialogOpen: boolean = false;
  @state() private batchIds: number[] = [];
  @state() private batchSqlItems: Array<{ id: number; target: string; sqlSummary: string; executeAfterApprove: boolean; executionEligible: boolean }> = [];
  @state() private batchAction: 'approve' | 'reject' = 'approve';
  @state() private batchNote: string = '';
  @state() private batchLoading: boolean = false;
  @state() private batchError: string | null = null;
  @state() private batchResults: BatchReviewResult[] = [];
  @state() private batchUnknown = false;

  @state() private agentBatchDialogOpen = false;
  @state() private agentBatchToolName = '';
  @state() private agentBatchItems: Array<{ id: string; toolName: string; requester: string; target: string; riskLevel: string; scope: string }> = [];
  @state() private agentBatchLoading = false;
  @state() private agentBatchError: string | null = null;
  @state() private agentBatchResults: Array<{ id: string; success: boolean; reasonCode?: string }> = [];
  @state() private agentBatchUnknown = false;

  // --- Detail view state ---
  @state() private events: ApprovalEvent[] = [];
  @state() private detailLoading: boolean = false;
  @state() private detailError: string | null = null;
  @state() private operationDetail: unknown = null;
  @state() private operationEvents: OperationEvent[] = [];
  @state() private operationState: string | null = null;
  @state() private operationRetrying = false;
  @state() private operationRetryError = '';
  @state() private operationRetryUnknown = false;
  @state() private operationRetryEvidenceReady = false;
  @state() private operationRetryReceipt: { approvalId: number; attempt: number } | null = null;

  private _codeMirrorView: EditorView | null = null;
  private _codeMirrorContainer: HTMLElement | null = null;

  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener('slide-permissions-loaded', this.accessChanged);
    window.addEventListener('slide-session-expired', this.accessChanged);
    try {
      const context = JSON.parse(sessionStorage.getItem(this.historyContextKey) ?? 'null');
      if (context) {
        this.filter = context.filter === 'processed' ? 'processed' : 'pending';
        this.historyQuery = typeof context.query === 'string' ? context.query : '';
        this.decisionFilter = typeof context.decision === 'string' ? context.decision : 'all';
        this.executionFilter = typeof context.execution === 'string' ? context.execution : 'all';
        this.historyPage = Number.isSafeInteger(context.page) && context.page > 0 ? context.page : 0;
      }
    } catch { /* Unavailable storage does not block approval reads. */ }
    this.loadRequests();
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    window.removeEventListener('slide-permissions-loaded', this.accessChanged);
    window.removeEventListener('slide-session-expired', this.accessChanged);
    this.listGeneration++;
    this.detailGeneration++;
    this._destroyCodeMirror();
    if (this.batchDialogOpen) this.resetBatchDialog();
    if (this.agentBatchDialogOpen) this.resetAgentBatchDialog();
  }

  private async loadRequests() {
    const generation = ++this.listGeneration;
    this.loading = true;
    this.listError = null;
    this.agentApprovalsError = null;
    try {
      const endpoint = `/api/approval/unified?status=${this.filter}`;
      const res = await authFetch(endpoint);
      if (generation !== this.listGeneration) return;
      if (res.ok) {
        const payload = await res.json() as { items?: Array<ApprovalRequest & { kind?: 'sql' | 'agent' }> };
        if (generation !== this.listGeneration) return;
        if (!Array.isArray(payload?.items)) throw new Error('审批列表响应无效');
        const items = payload.items;
        this.requests = items.filter((item) => item.kind !== 'agent') as ApprovalRequest[];
        this.agentApprovals = items.filter((item) => item.kind === 'agent') as unknown as AgentApproval[];
        if (this.filter === 'pending') {
          this.executeAfterApprove = Object.fromEntries(this.requests.map((r) => [r.id, false]));
        }
      } else {
        if (res.status === 401 || res.status === 403) {
          this.clearApprovalReads(agentApprovalsLoadError(res.status));
          return;
        }
        this.requests = [];
        this.agentApprovals = [];
        this.listError = agentApprovalsLoadError(res.status);
      }
    } catch {
      if (generation !== this.listGeneration) return;
      this.requests = [];
      this.agentApprovals = [];
      this.listError = '审批列表加载失败，请重试';
    }
    this.loading = false;
    if (!this.listError) {
      this.historyPage = Math.min(this.historyPage, Math.max(0, Math.ceil(this.historyItems().length / 6) - 1));
    }
    this.saveHistoryContext();
  }

  private saveHistoryContext() {
    try { sessionStorage.setItem(this.historyContextKey, JSON.stringify({ filter: this.filter, query: this.historyQuery, decision: this.decisionFilter, execution: this.executionFilter, page: this.historyPage })); } catch { /* Optional navigation context. */ }
  }

  private switchFilter(filter: 'pending' | 'processed') {
    this.resetBatchDialog();
    this.resetAgentBatchDialog();
    this.filter = filter;
    this.clearSelection();
    this.saveHistoryContext();
    this.loadRequests();
  }

  private async reviewAgentApproval(id: string, action: 'approve' | 'reject', scope?: 'once' | 'window' | 'session') {
    try {
      const response = await authFetch(`/api/agent/approvals/${encodeURIComponent(id)}/review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, ...(scope ? { scope } : {}) }),
      });
      if (!response.ok) throw new Error('review failed');
      await this.loadRequests();
    } catch {
      this.agentApprovalsError = 'Agent 审批处理失败，请重试或刷新核对结果';
    }
  }

  private openAgentBatchDialog(toolName: string) {
    const items = this.agentApprovals
      .filter((approval) => approval.status === 'pending' && approval.tool_name === toolName)
      .map((approval) => ({
        id: String(approval.id),
        toolName: approval.tool_name,
        requester: approval.requester_id != null ? String(approval.requester_id) : '未提供',
        target: this.historyTarget({ kind: 'agent', record: approval }),
        riskLevel: approval.risk_level || '未提供',
        scope: approval.scope || 'once',
      }));
    if (items.length === 0) return;
    this.resetAgentBatchDialog();
    this.agentBatchToolName = toolName;
    this.agentBatchItems = items;
    this.agentBatchDialogOpen = true;
    document.addEventListener('keydown', this._handleEscapeKey);
  }

  private closeAgentBatchDialog() {
    if (this.agentBatchLoading) return;
    const reconcile = this.agentBatchUnknown || this.agentBatchResults.length > 0;
    this.resetAgentBatchDialog();
    if (reconcile) void this.loadRequests();
  }

  private resetAgentBatchDialog() {
    this.agentBatchLoading = false;
    this.agentBatchDialogOpen = false;
    this.agentBatchToolName = '';
    this.agentBatchItems = [];
    this.agentBatchError = null;
    this.agentBatchResults = [];
    this.agentBatchUnknown = false;
    if (!this.batchDialogOpen) {
      document.removeEventListener('keydown', this._handleEscapeKey);
    }
  }

  private async confirmAgentBatchReview() {
    if (!this.agentBatchDialogOpen || this.agentBatchLoading || this.agentBatchResults.length || this.agentBatchUnknown) return;
    const toolName = this.agentBatchToolName;
    const approvalIds = this.agentBatchItems.map((item) => item.id);
    if (!toolName || approvalIds.length === 0) return;
    this.agentBatchLoading = true;
    this.agentBatchError = null;
    this.reviewingAgentTools = new Set(this.reviewingAgentTools).add(toolName);
    this.agentApprovalsError = null;
    try {
      const response = await authFetch('/api/agent/approvals/batch-review', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ toolName, action: 'approve', scope: 'once', approvalIds }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        if (response.status === 409) {
          const results = Array.isArray(data?.results)
            ? data.results
            : approvalIds.map((id) => ({ id, success: false, reasonCode: data?.reasonCode || 'AGENT_APPROVAL_NOT_PENDING' }));
          this.agentBatchResults = results;
          void this.loadRequests();
          return;
        }
        if ([400, 401, 403, 404, 429].includes(response.status)) {
          this.agentBatchError = data?.error || data?.reasonCode || `批量审批失败（HTTP ${response.status}）`;
          return;
        }
        this.agentBatchUnknown = true;
        return;
      }
      const reviewedIds = new Set<string>(Array.isArray(data?.approvalIds) ? data.approvalIds.map(String) : []);
      this.agentBatchResults = Array.isArray(data?.results)
        ? data.results
        : approvalIds.map((id) => reviewedIds.has(id)
          ? { id, success: true }
          : { id, success: false, reasonCode: 'AGENT_APPROVAL_NOT_PENDING' });
      void this.loadRequests();
    } catch {
      this.agentBatchUnknown = true;
    } finally {
      this.agentBatchLoading = false;
      const reviewing = new Set(this.reviewingAgentTools);
      reviewing.delete(toolName);
      this.reviewingAgentTools = reviewing;
    }
  }

  // --- Sub-view switching ---
  private openDetail(request: ApprovalRequest, trigger?: HTMLElement) {
    this.detailTrigger = trigger ?? null;
    this.evidenceWarning = '';
    this.operationState = null;
    this.operationDetail = null;
    this.operationEvents = [];
    this.selectedRequest = request;
    this.view = "detail";
    this._loadDetail(request.id);
  }

  private openAgentDetail(record: AgentApproval, trigger: HTMLElement) {
    this.detailTrigger = trigger;
    this.selectedAgent = record;
  }

  private async backToList() {
    const generation = ++this.detailGeneration;
    const trigger = this.detailTrigger;
    this.detailTrigger = null;
    this.selectedAgent = null;
    this.linkedApprovalId = null;
    const url = new URL(location.href);
    if (url.searchParams.has('auditApproval')) {
      url.searchParams.delete('auditApproval');
      history.replaceState(history.state, '', url);
    }
    this._destroyCodeMirror();
    this.events = [];
    this.operationEvents = [];
    this.operationState = null;
    this.operationDetail = null;
    this.detailError = null;
    this.evidenceWarning = '';
    this.detailLoading = false;
    this.view = "list";
    this.selectedRequest = null;
    await this.updateComplete;
    if (generation !== this.detailGeneration) return;
    if (trigger?.isConnected) trigger.focus();
    else if (trigger && this.filter === 'pending') this.shadowRoot?.querySelector<HTMLButtonElement>(`[data-request-id="${trigger.dataset.requestId}"]`)?.focus();
  }

  private async readApprovalDetail(path: string, generation: number): Promise<Response> {
    const response = await authFetch(path);
    if (generation === this.detailGeneration && (response.status === 401 || response.status === 403)) {
      this.clearApprovalReads('当前会话无权查看审批，请重新读取审批列表。');
    }
    return response;
  }

  private async _loadDetail(requestId: number) {
    const generation = ++this.detailGeneration;
    this.detailLoading = true;
    this.detailError = null;
    this.evidenceWarning = '';
    this.events = [];
    this.operationDetail = null;
    this.operationEvents = [];
    this.operationState = null;
    this.operationRetrying = false;
    this.operationRetryError = '';
    this.operationRetryUnknown = false;
    this.operationRetryEvidenceReady = false;
    this.operationRetryReceipt = null;
    this._destroyCodeMirror();
    try {
      const [detailRes, eventsRes] = await Promise.all([
        this.readApprovalDetail(`/api/approval/${requestId}`, generation),
        this.readApprovalDetail(`/api/approval/${requestId}/events`, generation),
      ]);
      if (generation !== this.detailGeneration) return;
      if (!detailRes.ok) {
        this.detailError = detailRes.status === 404 ? '当前会话无法查看此审批' : '加载失败，请重试';
        this.detailLoading = false;
        return;
      }
      const detail = await detailRes.json() as ApprovalRequest;
      const events = eventsRes.ok ? await eventsRes.json() as ApprovalEvent[] : null;
      if (generation !== this.detailGeneration) return;
      this.selectedRequest = detail;
      this.events = Array.isArray(events) ? events : [];
      if (!Array.isArray(events)) this.evidenceWarning = '审批事件读取失败，当前详情的证据不完整';
      if (detail.operation_id) {
        const [operationRes, operationEventsRes] = await Promise.all([
          authFetch(`/api/operations/${detail.operation_id}`),
          authFetch(`/api/operations/${detail.operation_id}/events`),
        ]);
        const operation = operationRes.ok ? await operationRes.json() : null;
        const operationEvents = operationEventsRes.ok ? (await operationEventsRes.json()).events : null;
        if (generation !== this.detailGeneration) return;
        this.operationRetryEvidenceReady = !!operation && Array.isArray(operationEvents);
        if (!this.operationRetryEvidenceReady) this.evidenceWarning = 'Operation 证据读取失败，不能据此推断执行状态';
        this.operationDetail = operation;
        this.operationState = operation?.state ?? null;
        this.operationEvents = Array.isArray(operationEvents) ? operationEvents : [];
        const retry = this.operationEvents.find(event => event.reasonCode === 'RETRY_CREATED')?.metadata;
        if (typeof retry?.retryApprovalId === 'number' && typeof retry.retryAttempt === 'number') {
          this.operationRetryReceipt = { approvalId: retry.retryApprovalId, attempt: retry.retryAttempt };
        }
      }
      if (generation !== this.detailGeneration) return;
      this.detailLoading = false;
      // Mount CodeMirror in next microtask to ensure DOM is rendered
      await this.updateComplete;
      if (generation === this.detailGeneration && this.filter === 'pending') this._mountCodeMirror(`cm-container-${requestId}`, detail.sql_text, (detail as any).db_type || 'mysql');
    } catch {
      if (generation !== this.detailGeneration) return;
      this.detailError = '加载失败，请重试';
      this.detailLoading = false;
    }
  }

  // --- Helper methods for detail view ---
  private _statusLabel(status: string): string {
    const labels: Record<string, string> = {
      'pending': '待审批', 'approved': '已通过', 'rejected': '已驳回',
      'execution_failed': '已通过', 'executing': '已通过', 'executed': '已通过', 'cancelled': '已取消', 'consumed': '已执行', 'expired': '已过期',
    };
    return labels[status] || status;
  }

  private _eventLabel(type: string): string {
    const labels: Record<string, string> = {
      'submitted': '提交审批', 'ai_reviewed': 'AI 风险评估', 'claimed': '已认领', 'approved': '审批通过',
      'rejected': '审批驳回', 'executed': '自动执行SQL', 'execution_failed': '自动执行失败',
      'reconciliation_required': '需人工对账', 'notified': '通知发送',
    };
    return labels[type] || type;
  }

  private _eventDetail(ev: ApprovalEvent): string {
    const d = ev.event_data;
    if (!d) return '';
    switch (ev.event_type) {
      case 'executed': return `影响 ${d.rows ?? d.rowsAffected ?? '?'} 行 · 耗时 ${d.duration ?? '?'}ms`;
      case 'execution_failed': return `错误: ${d.error ?? '未知错误'}`;
      case 'ai_reviewed': return d.risk_level ? `风险等级: ${d.risk_level}` : '';
      case 'rejected': return d.notes ? `备注: ${d.notes}` : '';
      default: return '';
    }
  }

  private async _cancelOperation() {
    const operationId = this.selectedRequest?.operation_id;
    if (!operationId || !this.selectedRequest) return;
    const response = await authFetch(`/api/operations/${operationId}/cancel`, { method: 'POST' });
    if (!response.ok) {
      this.detailError = '当前状态不允许取消';
      return;
    }
    await this._loadDetail(this.selectedRequest.id);
  }

  private async _retryOperation() {
    const request = this.selectedRequest;
    if (!request?.operation_id || this.operationRetrying || this.operationRetryUnknown || this.operationRetryReceipt || !this.canRetryOperation(request)) return;
    const generation = this.detailGeneration;
    this.operationRetrying = true;
    this.operationRetryError = '';
    try {
      const response = await authFetch(`/api/operations/${request.operation_id}/retry`, { method: 'POST' });
      if (generation !== this.detailGeneration) return;
      if (response.status === 403 || response.status === 404 || response.status === 409) {
        this.operationRetryError = '当前状态或权限不允许创建重试审批。';
        return;
      }
      if (!response.ok) throw new Error('RETRY_OUTCOME_UNKNOWN');
      const { operation } = await response.json();
      if (generation !== this.detailGeneration) return;
      if (!Number.isSafeInteger(operation?.approvalId) || operation.approvalId <= 0 || !Number.isSafeInteger(operation.attempt) || operation.attempt < 2) {
        throw new Error('RETRY_RECEIPT_INVALID');
      }
      this.operationRetryReceipt = { approvalId: operation.approvalId, attempt: operation.attempt };
    } catch {
      if (generation === this.detailGeneration) {
        this.operationRetryUnknown = true;
        this.operationRetryError = '重试审批回执待确认。重新打开本记录可核对原尝试。';
      }
    } finally {
      if (generation === this.detailGeneration) this.operationRetrying = false;
    }
  }

  private canRetryOperation(request: ApprovalRequest) {
    return this.operationRetryEvidenceReady && !!request.operation_id && this.operationState === 'failed' && request.status === 'execution_failed'
      && approvalValue(request.execution_result)?.executionState === 'rolled_back';
  }

  private renderOperationRetry(request: ApprovalRequest) {
    if (!this.canRetryOperation(request)) return nothing;
    const receipt = this.operationRetryReceipt;
    return html`<div class="actions">
      ${receipt ? html`<p role="status">已创建审批 #${receipt.approvalId} · 第 ${receipt.attempt} 次尝试。请在待审批列表查看。</p>`
        : !this.operationRetryUnknown ? html`<button class="btn-primary" ?disabled=${this.operationRetrying} @click=${this._retryOperation}>创建重试尝试</button>` : nothing}
      ${this.operationRetryError ? html`<p role="alert">${this.operationRetryError}</p>` : nothing}
    </div>`;
  }

  // --- CodeMirror mount/destroy ---
  private _mountCodeMirror(containerId: string, sqlText: string, dbType: string = 'mysql') {
    this._destroyCodeMirror();
    const container = this.shadowRoot?.getElementById(containerId);
    if (!container) return;
    this._codeMirrorContainer = container as HTMLElement;
    const dialect = dbType === 'postgresql' ? PostgreSQL : MySQL;
    const view = new EditorView({
      state: EditorState.create({
        doc: sqlText,
        extensions: [
          lineNumbers(),
          sql({ dialect }),
          oneDark,
          EditorView.editable.of(false),
          EditorView.theme({
            "&": { height: "100%" },
            ".cm-scroller": { fontFamily: "var(--mono)", fontSize: "13px", overflow: "auto" },
          }),
        ],
      }),
      parent: this._codeMirrorContainer,
    });
    this._codeMirrorView = view;
  }

  private _destroyCodeMirror() {
    if (this._codeMirrorView) {
      this._codeMirrorView.destroy();
      this._codeMirrorView = null;
    }
    this._codeMirrorContainer = null;
  }

  // --- Multi-select ---
  private _toggleSelect(id: number) {
    const next = new Set(this.selectedIds);
    if (next.has(id)) next.delete(id); else next.add(id);
    this.selectedIds = next;
  }

  private _isAllSelected(): boolean {
    const pendingItems = this.requests.filter(r => r.status === 'pending');
    return pendingItems.length > 0 && pendingItems.every(r => this.selectedIds.has(r.id));
  }

  private _toggleSelectAll() {
    if (this._isAllSelected()) {
      this.selectedIds = new Set();
    } else {
      this.selectedIds = new Set(this.requests.filter(r => r.status === 'pending').map(r => r.id));
    }
  }

  private clearSelection() {
    this.selectedIds = new Set();
  }

  // --- Batch dialog ---
  private _handleEscapeKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      if (this.agentBatchDialogOpen) this.closeAgentBatchDialog();
      else if (this.batchDialogOpen) this._closeBatchDialog();
    }
  };

  private _openBatchDialog(ids: number[], action: 'approve' | 'reject', forceExecute = false) {
    this.resetBatchDialog();
    const requestMap = new Map(this.requests.map((r) => [r.id, r]));
    this.batchIds = [...ids];
    this.batchSqlItems = ids.map((id) => {
      const req = requestMap.get(id);
      const sqlLine = (req?.sql_text || '').replace(/\s+/g, ' ').trim();
      const executionEligible = isSqlExecutionEligible(req);
      return {
        id,
        target: req ? this.historyTarget({ kind: 'sql', record: req }) : `审批 #${id}`,
        sqlSummary: sqlLine.length > 80 ? `${sqlLine.slice(0, 80)}…` : (sqlLine || '未提供 SQL'),
        executionEligible,
        executeAfterApprove: action === 'approve' && executionEligible
          ? (forceExecute ? true : Boolean(this.executeAfterApprove[id]))
          : false,
      };
    });
    this.batchAction = action;
    this.batchNote = '';
    this.batchDialogOpen = true;
    // Add Escape key handler per UI-SPEC requirement (checker fix)
    document.addEventListener('keydown', this._handleEscapeKey);
  }

  private _toggleBatchItemExecute(id: number) {
    if (this.batchLoading || this.batchAction !== 'approve') return;
    this.batchSqlItems = this.batchSqlItems.map((item) => (
      item.id === id && item.executionEligible
        ? { ...item, executeAfterApprove: !item.executeAfterApprove }
        : item
    ));
    this.batchError = null;
  }

  private _closeBatchDialog() {
    if (this.batchLoading) return;
    const reconcile = this.batchUnknown;
    this.resetBatchDialog();
    if (reconcile) void this.loadRequests();
  }

  private resetBatchDialog() {
    this.batchRequest?.abort();
    this.batchRequest = null;
    this.batchLoading = false;
    this.batchDialogOpen = false;
    this.batchIds = [];
    this.batchSqlItems = [];
    this.batchError = null;
    this.batchResults = [];
    this.batchUnknown = false;
    if (!this.agentBatchDialogOpen) {
      document.removeEventListener('keydown', this._handleEscapeKey);
    }
  }

  private async _confirmBatch() {
    if (!this.batchDialogOpen || this.batchLoading || this.batchResults.length || this.batchUnknown) return;
    const request = new AbortController();
    this.batchRequest = request;
    this.batchLoading = true;
    this.batchError = null;
    try {
      const executeIds = this.batchSqlItems.length === this.batchIds.length
        ? this.batchSqlItems.filter((item) => item.executionEligible && item.executeAfterApprove).map((item) => item.id)
        : this.batchIds.filter((id) => Boolean(this.executeAfterApprove[id]));
      const body = {
        ids: this.batchIds,
        action: this.batchAction,
        notes: this.batchNote || undefined,
        ...(this.batchAction === 'approve' && { execute_ids: executeIds }),
      };
      const res = await authFetch('/api/approval/batch-review', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: request.signal,
      });
      if (this.batchRequest !== request) return;
      const data = await res.json();
      if (this.batchRequest !== request) return;
      if (!res.ok) {
        // These rejections happen before the approval handler can dispatch an item.
        if (![400, 401, 403, 404, 409, 429].includes(res.status)) throw new Error('APPROVAL_BATCH_OUTCOME_UNKNOWN');
        this.batchError = isWriteDisabledPayload(data)
          ? formatWriteDisabledMessage(data?.error)
          : (data?.error || data?.reasonCode || '操作失败，请重试');
        return;
      }
      const results: BatchReviewResult[] | undefined = Array.isArray(data) ? data : data?.results;
      if (!Array.isArray(results) || results.length !== body.ids.length
        || !body.ids.every(id => results.some(item => item?.id === id && typeof item.success === 'boolean'))) {
        throw new Error('APPROVAL_BATCH_RESULT_INVALID');
      }
      this.clearSelection();
      if (results.some(batchItemNeedsAttention)) this.batchResults = results;
      else this.resetBatchDialog();
      void this.loadRequests();
    } catch {
      if (this.batchRequest === request) {
        this.batchUnknown = true;
        this.clearSelection();
      }
    } finally {
      if (this.batchRequest === request) {
        this.batchRequest = null;
        this.batchLoading = false;
      }
    }
  }

  // --- Execution result display ---
  private _renderExecResult(r: ApprovalRequest) {
    const state = approvalExecution(r);
    return html`<div class="exec-result ${state === 'success' ? 'success' : 'fail'}">${executionLabels[state]}</div>`;
  }

  private _riskBadge(level: string) {
    const variantMap: Record<string, string> = {
      high: "danger",
      critical: "danger",
      medium: "warn",
      low: "info",
    };
    return html`<app-badge variant=${variantMap[level] || "muted"}>${level?.toUpperCase()}</app-badge>`;
  }

  override render() {
    if (this.filter === "pending" && this.view === "detail" && this.selectedRequest) {
      return this.renderDetail();
    }
    return this.renderList();
  }

  private renderList() {
    const agentItems = this.agentApprovals;
    const sqlItems = this.requests;
    const pendingAgentToolCounts = new Map<string, number>();
    const firstPendingAgentApproval = new Map<string, string>();
    for (const approval of agentItems) {
      if (approval.status === 'pending') {
        pendingAgentToolCounts.set(approval.tool_name, (pendingAgentToolCounts.get(approval.tool_name) ?? 0) + 1);
        if (!firstPendingAgentApproval.has(approval.tool_name)) {
          firstPendingAgentApproval.set(approval.tool_name, String(approval.id));
        }
      }
    }
    const selectedIdList = Array.from(this.selectedIds);
    const eligibleSelectedCount = selectedIdList.filter((id) => isSqlExecutionEligible(sqlItems.find((item) => item.id === id))).length;
    return html`
      <div class="page-head"><div><h1>${this.filter === 'processed' ? '审批历史' : '待审批'}</h1><p class="caption">${this.filter === 'processed' ? '先看目标、风险与结果，完整 SQL、分析和错误按需查看。' : '核对 SQL、目标资源与风险后，再决定是否批准及执行。'}</p></div><button aria-busy=${String(this.loading)} class="btn btn-refresh" ?disabled=${this.loading} @click=${this.loadRequests}>刷新</button></div>
      <div class="tabs" aria-label="审批分类">
        <button class="tab ${this.filter === 'pending' ? 'active' : ''}" aria-pressed=${this.filter === 'pending'} @click=${() => this.switchFilter('pending')}>待审批</button>
        <button class="tab ${this.filter === 'processed' ? 'active' : ''}" aria-pressed=${this.filter === 'processed'} @click=${() => this.switchFilter('processed')}>审批历史</button>
      </div>
      <section data-read-results aria-label=${this.filter === 'processed' ? '审批历史结果' : '待审批结果'}
        aria-busy=${String(this.loading)} tabindex="-1">
      ${this.listError ? html`<app-notice severity="error">
        <div role="alert">${this.listError}</div>
        <button type="button" class="btn btn-refresh" data-read-retry
          @click=${(event: Event) => retryReadWithFocus(this, event, () => this.loadRequests())}>重试</button>
      </app-notice>` : nothing}
      ${this.agentApprovalsError ? html`<app-notice severity="error" role="alert">${this.agentApprovalsError}</app-notice>` : nothing}
      ${this.filter === 'processed' ? this.renderHistory()
        : this.loading ? html`<div class="skeleton skeleton-block" role="status" aria-label="正在加载待审批请求"></div>`
        : this.listError || this.agentApprovalsError ? nothing : html`
        ${agentItems.map((approval) => html`
          <app-card class="approval-card">
            <div class="card-header"><div><app-badge variant="info">Agent</app-badge> <strong>${approval.tool_name}</strong>${this.actionLink(approval)}</div><span class="ai-badge">#${approval.id}</span></div>
            <p class="caption">申请人 ${approval.requester_id ?? '未提供'} · 目标 ${this.historyTarget({ kind: 'agent', record: approval })}</p>
            <button type="button" class="btn-ghost pending-detail" aria-label=${`查看完整证据：Agent #${approval.id} ${approval.tool_name}`}
              @click=${(event: Event) => this.openAgentDetail(approval, event.currentTarget as HTMLElement)}>查看完整证据</button>
            ${approvalValue(approval.args_redacted) == null || approval.args_redacted === ''
              ? html`<p class="caption">未提供脱敏参数</p>`
              : html`<div class="sql-preview pending-preview">${evidenceText(approvalValue(approval.args_redacted))}</div>`}
            <div style="margin-top:var(--space-sm);font-size:var(--text-sm);color:var(--muted)">状态：${this._statusLabel(approval.status)}</div>
            ${approval.status === 'pending' ? html`
            <div class="actions">
              <span class="ai-badge">风险：${approval.risk_level || '未提供'} / ${approval.scope || '未提供范围'}</span>
              <button class="btn-primary btn-success" @click=${() => this.reviewAgentApproval(approval.id, 'approve', approval.risk_level === 'high' ? 'once' : approval.scope || 'window')}>通过</button>
              ${approval.risk_level !== 'high' ? html`<button class="btn" @click=${() => this.reviewAgentApproval(approval.id, 'approve', 'window')}>允许 5 分钟</button>` : nothing}
              ${(pendingAgentToolCounts.get(approval.tool_name) ?? 0) > 1
                && firstPendingAgentApproval.get(approval.tool_name) === String(approval.id) ? html`
                <button
                  class="btn agent-batch-approve"
                  aria-busy=${this.reviewingAgentTools.has(approval.tool_name)}
                  .disabled=${this.reviewingAgentTools.has(approval.tool_name)}
                  @click=${() => this.openAgentBatchDialog(approval.tool_name)}
                >同工具全部通过 (${pendingAgentToolCounts.get(approval.tool_name)})</button>
              ` : nothing}
              <button class="btn-danger-outline" @click=${() => this.reviewAgentApproval(approval.id, 'reject')}>驳回</button>
            </div>
            ` : nothing}
          </app-card>
        `)}

      ${this.filter === 'pending' && this.selectedIds.size > 0 ? html`
        <div class="batch-bar">
          <span class="count">已选择 <strong>${this.selectedIds.size}</strong> 项</span>
          <div class="spacer"></div>
          <button class="btn-primary btn-success" @click=${() => this._openBatchDialog(selectedIdList, 'approve', false)}>
            通过 (${this.selectedIds.size})
          </button>
          ${eligibleSelectedCount > 0 ? html`
            <button class="btn" @click=${() => this._openBatchDialog(selectedIdList, 'approve', true)}>
              通过并执行 (${eligibleSelectedCount})
            </button>
          ` : nothing}
          <button class="btn-danger-outline" @click=${() => this._openBatchDialog(selectedIdList, 'reject')}>
            驳回 (${this.selectedIds.size})
          </button>
        </div>
      ` : ''}

      ${sqlItems.map(r => html`
        <app-card class="approval-card ${this.selectedIds.has(r.id) ? 'selected' : ''}">
          <div class="card-row" @click=${() => this.openDetail(r)}>
            ${this.filter === 'pending' ? html`
              <div class="card-checkbox" @click=${(e: Event) => e.stopPropagation()}>
                <input type="checkbox" aria-label=${`选择审批 ${r.id}`} .checked=${this.selectedIds.has(r.id)} @change=${() => this._toggleSelect(r.id)}>
              </div>
            ` : ''}
            <div class="card-body">
              <div class="card-header">
                <div>
                  <app-badge variant="info">SQL</app-badge> ${this._riskBadge(r.risk_level)}
                  <span style="margin-left:var(--space-sm);font-size:var(--text-sm);color:var(--muted)">#${r.id} · ${new Date(r.created_at).toLocaleString("zh-CN")}</span>
                  <span class="caption">目标：${this.historyTarget({ kind: 'sql', record: r })}</span>
                </div>
                ${r.ai_recommendation ? html`
                  <span class="ai-badge">AI: ${approvalValue(r.ai_recommendation)?.recommendation === 'approve' ? '建议通过' : approvalValue(r.ai_recommendation)?.recommendation === 'reject' ? '建议驳回' : '建议未知'}</span>
                ` : ''}
              </div>
              <button data-request-id=${r.id} class="btn-ghost pending-detail" @click=${(e: Event) => { e.stopPropagation(); this.openDetail(r, e.currentTarget as HTMLElement); }}>查看完整证据</button>
              <div class="sql-preview pending-preview" @click=${(e: Event) => e.stopPropagation()}>${r.sql_text}</div>
              ${approvalValue(r.ai_recommendation)?.reasoning ? html`
                <div style="margin-top:var(--space-sm);font-size:var(--text-sm);color:var(--muted);">${approvalValue(r.ai_recommendation).reasoning}</div>
              ` : ''}
              ${r.status === 'approved' ? html`
                ${r.execution_result ? this._renderExecResult(r) : html`<div style="margin-top:var(--space-sm);font-size:var(--text-sm);color:var(--ok);">✓ 已通过 ${r.review_notes ? '— ' + r.review_notes : ''}</div>`}
              ` : ''}
              ${r.status === 'executed' ? this._renderExecResult(r) : ''}
              ${r.status === 'rejected' ? html`
                <div style="margin-top:var(--space-sm);font-size:var(--text-sm);color:var(--danger);">✗ 已驳回 ${r.review_notes ? '— ' + r.review_notes : ''}</div>
              ` : ''}
            </div>
          </div>

          ${r.status === 'pending' ? (() => {
            const eligible = isSqlExecutionEligible(r);
            const execChecked = eligible && Boolean(this.executeAfterApprove[r.id]);
            return html`
            <div class="card-exec-checkbox" @click=${(e: Event) => e.stopPropagation()}>
              <input type="checkbox" id="exec-${r.id}" .checked=${execChecked} ?disabled=${!eligible}
                @change=${() => { this.executeAfterApprove = { ...this.executeAfterApprove, [r.id]: !execChecked }; }}>
              <label for="exec-${r.id}">审批后自动执行</label>
              ${!eligible ? html`<span style="color:var(--muted);font-size:var(--text-xs);">（当前数据库类型不支持工作台写入，仅可审批或驳回）</span>` : nothing}
            </div>
            <div class="actions" @click=${(e: Event) => e.stopPropagation()}>
              <button class="btn-primary btn-success" @click=${() => this._openBatchDialog([r.id], 'approve')}>${execChecked ? '通过并执行' : '通过'}</button>
              <button class="btn-danger-outline" @click=${() => this._openBatchDialog([r.id], 'reject')}>驳回</button>
            </div>
          `;
          })() : ''}
        </app-card>
      `)}
      ${agentItems.length === 0 && sqlItems.length === 0 ? html`<app-empty-state title="暂无待审批请求"></app-empty-state>` : nothing}
      `}
      ${this.renderEvidenceDialog()}
      ${this._renderBatchDialog()}
      ${this._renderAgentBatchDialog()}
      </section>
    `;
  }

  private historyItems(): HistoryItem[] {
    const query = this.historyQuery.trim().toLocaleLowerCase();
    return [
      ...this.requests.map(record => ({ kind: 'sql' as const, record })),
      ...this.agentApprovals.map(record => ({ kind: 'agent' as const, record })),
    ].sort((a, b) => String(b.record.created_at).localeCompare(String(a.record.created_at)) || `${a.kind}:${a.record.id}`.localeCompare(`${b.kind}:${b.record.id}`, undefined, { numeric: true }))
      .filter(item => (this.decisionFilter === 'all' || approvalDecision(item.record.status) === this.decisionFilter)
        && (this.executionFilter === 'all' || approvalExecution(item.record, item.kind === 'agent') === this.executionFilter)
        && (!query || `${this.historySummary(item)} ${this.historyTarget(item)}`.toLocaleLowerCase().includes(query)));
  }

  private historySummary(item: HistoryItem): string {
    return item.kind === 'sql' ? shortText(item.record.sql_text) || 'SQL 审批' : shortText(item.record.tool_name);
  }

  private historyTarget(item: HistoryItem): string {
    if (item.kind === 'sql') return `${(item.record as ApprovalRequest & { instance_name?: string }).instance_name || `实例 #${item.record.instance_id}`} / ${item.record.target_database || '默认数据库'}`;
    const resource = approvalValue(item.record.resource_json);
    const id = resource?.id ?? resource?.instanceId ?? resource?.serverId ?? resource?.networkDeviceId;
    return shortText(resource?.name || resource?.label || (resource?.type ? `${resource.type}${id != null ? ` #${id}` : ''}` : '未提供目标资源'));
  }

  private sqlEvidenceExecution(record: ApprovalRequest): ExecutionState {
    const state = approvalExecution(record);
    if (state !== 'unconfirmed' || record.status !== 'approved' || approvalValue(record.execution_result) != null) return state;
    const events = this.events.filter(event => event?.request_id === record.id);
    const executionEvidence = events.some(event =>
      ['executed', 'execution_failed', 'reconciliation_required'].includes(event.event_type)
      || (['approved', 'claimed'].includes(event.event_type) && approvalValue(event.event_data)?.execute_after_approve === true));
    if (executionEvidence) return state;
    return events.some(event => event.event_type === 'approved' && event.created_by === record.reviewed_by
      && approvalValue(event.event_data)?.execute_after_approve === false) ? 'none' : state;
  }

  private executionBadge(item: HistoryItem, state = approvalExecution(item.record, item.kind === 'agent')) {
    const variants: Record<ExecutionState, string> = {
      none: 'muted', success: 'ok', failed: 'danger', running: 'warn', unconfirmed: 'warn', unknown: 'warn', conflict: 'danger',
    };
    return html`<app-badge variant=${variants[state]}>${executionLabels[state]}</app-badge>`;
  }

  private changeHistoryFilter(field: 'historyQuery' | 'decisionFilter' | 'executionFilter', value: string) {
    this[field] = value;
    this.historyPage = 0;
    this.saveHistoryContext();
  }

  private restoredActionPosition = false;
  private restoredLinkedApproval = false;
  protected updated() {
    if (!this.isConnected || this.loading) return;
    const parameters = new URL(location.href).searchParams;
    const linked = parameters.get('auditApproval');
    if (!this.restoredLinkedApproval && !this.listError && linked && /^[1-9]\d*$/.test(linked) && Number.isSafeInteger(Number(linked))) {
      this.restoredLinkedApproval = true;
      this.linkedApprovalId = Number(linked);
      this.detailTrigger = this.renderRoot.querySelector(`[data-sql-approval-id="${linked}"]`);
      this.selectedRequest = this.requests.find(request => request.id === this.linkedApprovalId) ?? null;
      this.view = 'detail';
      if (this.filter !== 'processed') {
        this.filter = 'processed';
        this.saveHistoryContext();
        void this.loadRequests();
      }
      void this._loadDetail(this.linkedApprovalId);
      return;
    }
    if (this.restoredActionPosition) return;
    const id=parameters.get('focusApproval');
    if(!id || !/^[1-9]\d{0,19}$/.test(id)) return;
    // The approval card renders its slot after the dashboard's update.
    requestAnimationFrame(() => {
      if (!this.isConnected || this.loading || this.restoredActionPosition
        || new URL(location.href).searchParams.get('focusApproval') !== id) return;
      const link = this.renderRoot.querySelector<HTMLElement>(`#action-approval-${id}`);
      if (!link) return;
      this.restoredActionPosition = true;
      link.scrollIntoView({block:'center'});
      link.focus({preventScroll:true});
    });
  }

  private relatedAuditLink(record: ApprovalRequest) {
    if (!record.operation_id || !Number.isSafeInteger(record.instance_id) || record.instance_id <= 0
      || !hasListPermission('audit:view')) return nothing;
    const query = new URLSearchParams({
      view: 'system', resource: `instance:${record.instance_id}`, approvalRequestId: String(record.id), operationId: record.operation_id,
    });
    return html`<a class="btn" href=${`/audit?${query}`} @click=${() => {
      const origin = new URL(location.href);
      origin.searchParams.set('auditApproval', String(record.id));
      history.replaceState(history.state, '', origin);
      this.saveHistoryContext();
    }}>查看关联审计</a>`;
  }

  private actionLink(record: AgentApproval) {
    const binding = approvalPlanBinding(record);
    if (!binding) return nothing;
    const q = new URLSearchParams({workspaceTab:'actions', plan:binding.planId, attentionPlanVersion:String(binding.version), attentionPlanHash:binding.contentHash, attentionApproval:binding.approvalId, returnTo:`/approval?focusApproval=${encodeURIComponent(record.id)}`});
    return html`<a class="btn" id=${`action-approval-${record.id}`} href=${`/workbench?${q}`} @click=${() => this.saveHistoryContext()}>核对原行动计划</a>`;
  }

  private renderHistory() {
    const items = this.historyItems();
    const pages = Math.max(1, Math.ceil(items.length / 6));
    const rows = items.slice(this.historyPage * 6, this.historyPage * 6 + 6).map(item => ({
      summary: html`<span class="history-summary">${this.historySummary(item)}</span><span class="caption">${item.kind === 'sql' ? 'SQL' : 'Agent'} · ${new Date(item.record.created_at).toLocaleString('zh-CN')}</span>`,
      target: html`<span class="history-target" title=${this.historyTarget(item)}>${this.historyTarget(item)}</span>`,
      risk: this._riskBadge(item.record.risk_level || 'unknown'),
      decision: html`<app-badge variant="muted">${this._statusLabel(approvalDecision(item.record.status))}</app-badge>`,
      execution: this.executionBadge(item),
      detail: html`${item.kind === 'agent' ? this.actionLink(item.record) : nothing}<button class="btn-ghost history-detail" data-sql-approval-id=${item.kind === 'sql' ? String(item.record.id) : nothing} aria-label=${`查看证据：${this.historySummary(item)}`} @click=${(event: Event) => {
        if (item.kind === 'sql') this.openDetail(item.record, event.currentTarget as HTMLElement);
        else this.openAgentDetail(item.record, event.currentTarget as HTMLElement);
      }}>查看证据</button>`,
    }));
    return html`
      <div class="history-toolbar">
        <label class="search">查找摘要或目标<input type="search" placeholder="查找 SQL、工具或资源" .value=${this.historyQuery} @input=${(e: Event) => this.changeHistoryFilter('historyQuery', (e.target as HTMLInputElement).value)}></label>
        <label>审批结果<select .value=${this.decisionFilter} @change=${(e: Event) => this.changeHistoryFilter('decisionFilter', (e.target as HTMLSelectElement).value)}>
          <option value="all">全部审批结果</option><option value="approved">已通过</option><option value="rejected">已驳回</option><option value="cancelled">已取消</option><option value="expired">已过期</option>
        </select></label>
        <label>执行结果<select @change=${(e: Event) => this.changeHistoryFilter('executionFilter', (e.target as HTMLSelectElement).value)}>
          <option value="all" .selected=${this.executionFilter === 'all'}>全部执行结果</option>${Object.entries(executionLabels).map(([value, label]) => html`<option value=${value} .selected=${this.executionFilter === value}>${label}</option>`)}
        </select></label>
      </div>
      <p class="history-notice">仅筛选本次已读取记录：SQL 与 Agent 各最多 100 条，不代表全部历史。</p>
      ${this.listError ? nothing : html`<app-card class="history-card" .compact=${true}>
        <div class="table-scroll" role="region" aria-label="审批历史，可横向滚动" tabindex="0"><app-data-table .columns=${[
          { key: 'summary', label: '建议摘要' }, { key: 'target', label: '目标资源' }, { key: 'risk', label: '风险' },
          { key: 'decision', label: '审批' }, { key: 'execution', label: '执行' }, { key: 'detail', label: '详情' },
        ]} .rows=${rows} .loading=${this.loading} .dense=${true} .striped=${false}
          emptyMessage=${this.requests.length || this.agentApprovals.length ? "没有符合条件的审批记录" : "暂无已审批记录"}></app-data-table></div>
        <div class="pagination" aria-live="polite"><span>${this.loading ? '正在读取历史…' : `已读取 ${this.requests.length + this.agentApprovals.length} 条 · 筛选后 ${items.length} 条 · 每页 6 条`}</span><div>
          <button class="btn" ?disabled=${this.loading || this.historyPage === 0} @click=${() => { this.historyPage--; this.saveHistoryContext(); }}>上一页</button>
          <span>第 ${this.historyPage + 1} / ${pages} 页</span><button class="btn" ?disabled=${this.loading || this.historyPage + 1 >= pages} @click=${() => { this.historyPage++; this.saveHistoryContext(); }}>下一页</button>
        </div></div>
      </app-card>`}
    `;
  }

  private evidenceSection(title: string, value: unknown) {
    return html`<section class="evidence-section"><h3>${title}</h3><pre>${evidenceText(value)}</pre></section>`;
  }

  private renderSqlEvidenceFacts(record: ApprovalRequest) {
    const result = approvalValue(record.execution_result);
    const recommendation = approvalValue(record.ai_recommendation);
    const receiptFacts = [
      Number.isFinite(result?.rowCount) ? `影响 ${result.rowCount} 行` : '',
      Number.isFinite(result?.duration_ms) ? `耗时 ${result.duration_ms} ms` : '',
    ].filter(Boolean).join(' · ');
    const error = readableText(result?.error);
    return html`<dl class="evidence-facts">
      <dt>审批备注</dt><dd>${readableText(record.review_notes) || '未填写'}</dd>
      <dt>AI 理由</dt><dd>${readableText(recommendation?.reasoning) || '未提供理由'}</dd>
      ${receiptFacts ? html`<dt>执行回执</dt><dd>${receiptFacts}</dd>` : nothing}
      ${error ? html`<dt>执行说明</dt><dd>${error}</dd>` : nothing}
    </dl>`;
  }

  private renderEvidenceDialog() {
    const record = this.selectedAgent ?? this.selectedRequest;
    const approvalId = this.selectedRequest?.id ?? this.linkedApprovalId;
    if (!record && approvalId === null) return nothing;
    const item: HistoryItem | null = this.selectedAgent ? { kind: 'agent', record: this.selectedAgent }
      : this.selectedRequest ? { kind: 'sql', record: this.selectedRequest } : null;
    const state = item?.kind === 'sql' ? this.sqlEvidenceExecution(item.record) : undefined;
    return html`<app-dialog .open=${true} size="xl" title="审批与执行详情" @app-dialog-close=${this.backToList}>
      ${this.detailLoading ? html`<p role="status">正在读取完整证据…</p>` : this.detailError ? html`<div role="alert" class="error-box">${this.detailError}</div><button class="btn" @click=${() => approvalId !== null && this._loadDetail(approvalId)}>重试</button>` : record && item ? html`
        <p><strong>${this.historyTarget(item)}</strong> <span class="caption">· ${new Date(record.created_at).toLocaleString('zh-CN')}</span></p>
        <div class="evidence-meta"><span>审批</span><app-badge variant="muted">${this._statusLabel(approvalDecision(record.status))}</app-badge><span>执行</span>${this.executionBadge(item, state)}${this._riskBadge(record.risk_level || 'unknown')}</div>
        ${item.kind === 'sql' && approvalValue(item.record.execution_result)?.executionState === 'unknown'
          ? html`<p class="history-notice" role="status">后端执行结果未知：SQL 可能已提交。请勿重试；先核对持久化执行意图与目标数据库，完成对账。</p>` : nothing}
        ${item.kind === 'sql' && approvalValue(item.record.execution_result)?.executionState !== 'unknown'
          && (approvalValue(item.record.execution_result)?.auditStatus === 'failed' || approvalValue(item.record.execution_result)?.reconciliationRequired)
          ? html`<p class="history-notice" role="status">审计写入或状态回写异常：已提交的结果已保留，请勿重复执行；请核对审批事件与审计记录完成对账。${readableText(approvalValue(item.record.execution_result)?.auditError) ? `（${readableText(approvalValue(item.record.execution_result)?.auditError)}）` : ''}</p>` : nothing}
        ${this.evidenceWarning ? html`<p class="history-notice" role="status">${this.evidenceWarning}</p>` : nothing}
        ${item.kind === 'sql' ? html`
          ${this.renderSqlEvidenceFacts(item.record)}
          ${this.relatedAuditLink(item.record)}
          ${this.renderOperationRetry(item.record)}
          ${this.evidenceSection('完整 SQL', item.record.sql_text)}
          <details><summary>原始审批与事件证据</summary>
            ${this.evidenceSection('完整 AI 分析', item.record.ai_recommendation)}
            ${this.evidenceSection('完整执行结果 / 错误', item.record.execution_result)}
            ${this.evidenceSection('审批原值', item.record)}${this.evidenceSection('审批事件', this.events)}
            ${item.record.operation_id ? this.evidenceSection('Operation 证据', { operation: this.operationDetail, events: this.operationEvents }) : nothing}
          </details>
        ` : html`
          <dl class="evidence-facts">
            <dt>审批记录</dt><dd>Agent #${item.record.id}</dd>
            <dt>工具</dt><dd>${item.record.tool_name}</dd>
            <dt>申请人</dt><dd>${item.record.requester_id ?? '未提供'}</dd>
            <dt>授权使用次数</dt><dd>${item.record.used_count ?? '未提供'}</dd>
            <dt>关联 Operation</dt><dd>未提供</dd>
          </dl>
          ${this.filter === 'pending'
            ? this.evidenceSection('脱敏参数', approvalValue(item.record.args_redacted) || '未提供脱敏参数')
            : nothing}
          ${this.filter === 'processed' ? html`
          <details><summary>原始审批证据</summary>${this.evidenceSection('审批原值（参数已脱敏）', item.record)}</details>
          ` : nothing}
        `}
      ` : nothing}
      <button slot="footer" class="btn" @click=${this.backToList}>关闭</button>
    </app-dialog>`;
  }

  private renderDetail() {
    const r = this.selectedRequest;
    if (!r) return this.renderList();
    return html`
      <div class="detail-header">
        <button class="btn-ghost back-link" @click=${this.backToList}>← 返回列表</button>
        <h2 class="detail-title">审批详情</h2>
      </div>

      ${this.detailLoading ? html`<div class="loading">加载中...</div>` :
      this.detailError ? html`
        <div class="detail-error">
          <div>${this.detailError}</div>
          <button class="btn" @click=${() => this._loadDetail(r.id)}>重试</button>
        </div>
      ` :
      html`
        ${this.evidenceWarning ? html`<div class="history-notice" role="status">${this.evidenceWarning}</div>` : nothing}
        <div class="detail-split">
          <app-card class="detail-sql-panel" compact>
            <div id="cm-container-${r.id}" style="height:100%;min-height:300px;"></div>
          </app-card>
          <div class="detail-sidebar">
            <app-card>
              <span slot="header">基本信息</span>
              <div class="meta-row"><span class="meta-label">实例名称</span><span class="meta-value">${(r as any).instance_name || String(r.instance_id)}</span></div>
              <div class="meta-row"><span class="meta-label">目标数据库</span><span class="meta-value">${(r as any).target_database || '默认数据库'}</span></div>
              <div class="meta-row"><span class="meta-label">提交人</span><span class="meta-value">${(r as any).submitted_by || '-'}</span></div>
              <div class="meta-row"><span class="meta-label">提交时间</span><span class="meta-value">${new Date(r.created_at).toLocaleString("zh-CN")}</span></div>
              <div class="meta-row"><span class="meta-label">风险等级</span><span class="meta-value">${this._riskBadge(r.risk_level)}</span></div>
              <div class="meta-row"><span class="meta-label">当前状态</span><span class="meta-value">${this._statusLabel(r.status)}</span></div>
              ${r.operation_id ? html`<div class="meta-row"><span class="meta-label">Operation</span><span class="meta-value">${this.operationState ?? '加载中'}</span></div>` : ''}
              ${r.operation_id && ['queued', 'waiting_approval', 'claimed'].includes(this.operationState ?? '') ? html`<div class="actions"><button class="btn-danger-outline" @click=${this._cancelOperation}>取消 Operation</button></div>` : ''}
              ${this.renderOperationRetry(r)}
              ${r.ai_recommendation ? html`
                <div class="meta-row"><span class="meta-label">AI 分析</span><span class="meta-value"><span class="ai-badge">AI: ${approvalValue(r.ai_recommendation)?.recommendation === 'approve' ? '建议通过' : approvalValue(r.ai_recommendation)?.recommendation === 'reject' ? '建议驳回' : '建议未知'}</span></span></div>
                ${approvalValue(r.ai_recommendation)?.reasoning ? html`<div class="meta-row"><span class="meta-label">AI 理由</span><span class="meta-value" style="font-size:var(--text-sm);color:var(--muted);">${approvalValue(r.ai_recommendation)?.reasoning}</span></div>` : ''}
              ` : ''}
            </app-card>
            ${r.operation_id ? html`<app-card>
              <span slot="header">Operation 时间线</span>
              <div class="timeline-list">
                ${this.operationEvents.map((ev, i) => html`<div class="timeline-node" style="animation-delay:${i * 50}ms"><div class="timeline-dot timeline-dot--${ev.toState}"></div><div class="timeline-content"><div class="timeline-event-name">${ev.reasonCode}</div><div class="timeline-timestamp">${new Date(ev.createdAt).toLocaleString("zh-CN")}</div></div></div>`)}
              </div>
            </app-card>` : ''}
            <app-card>
              <span slot="header">审批历程</span>
              <div class="timeline-list">
                ${this.events.length === 0 ? html`<div style="color:var(--muted);font-size:13px;padding:var(--space-sm) 0;">暂无事件记录</div>` :
                this.events.map((ev, i) => html`
                  <div class="timeline-node" style="animation-delay:${i * 50}ms">
                    <div class="timeline-dot timeline-dot--${ev.event_type}"></div>
                    <div class="timeline-content">
                      <div class="timeline-event-name">${this._eventLabel(ev.event_type)}</div>
                      <div class="timeline-timestamp">${new Date(ev.created_at).toLocaleString("zh-CN")}</div>
                      ${ev.event_data ? html`<div class="timeline-detail" @click=${(e: Event) => e.stopPropagation()}>${this._eventDetail(ev)}</div>` : ''}
                    </div>
                  </div>
                `)}
              </div>
            </app-card>
          </div>
        </div>
      `}
    `;
  }

  private _renderBatchDialog() {
    if (!this.batchDialogOpen) return nothing;
    if (this.batchUnknown) return html`
      <app-dialog .open=${true} .closeOnOverlay=${false} size="md" title="审批结果待确认" @app-dialog-close=${this._closeBatchDialog}>
        <p role="alert">审批结果待确认。关闭后将重新读取待审批列表，请核对原请求的状态。</p>
        <button slot="footer" class="btn" @click=${this._closeBatchDialog}>关闭并重新读取</button>
      </app-dialog>
    `;
    if (this.batchResults.length) return html`
      <app-dialog .open=${true} .closeOnOverlay=${false} size="md" title="批量审批结果" @app-dialog-close=${this._closeBatchDialog}>
        <div role="status">
          <ul>${this.batchResults.map((item) => {
            const execResult = approvalValue(item.execution_result);
            const isUnknown = execResult?.executionState === 'unknown';
            const auditFailed = item.auditStatus === 'failed' || execResult?.auditStatus === 'failed' || (!isUnknown && execResult?.reconciliationRequired === true);
            const auditDetail = readableText(item.auditError ?? execResult?.auditError);
            const errorDetail = formatBatchItemError(item.error ?? (typeof execResult?.error === 'string' ? execResult.error : undefined));
            const summary = isUnknown
              ? `执行结果未知（SQL 可能已提交，请勿重试，请核对目标库与持久化意图）${errorDetail ? ` · ${errorDetail}` : ''}`
              : auditFailed
                ? `${item.success ? '已完成（审计写入失败，需人工对账，请勿重试）' : '未完成（审计写入失败，需人工对账）'}${auditDetail ? ` · ${auditDetail}` : ''}${!item.success && errorDetail ? ` · ${errorDetail}` : ''}`
                : item.success
                  ? `已完成${Number.isFinite(execResult?.rowCount) ? ` · 影响 ${execResult.rowCount} 行` : ''}`
                  : `未完成${errorDetail ? ` · ${errorDetail}` : ''}`;
            return html`<li>#${item.id} · ${summary}</li>`;
          })}</ul>
        </div>
        <button slot="footer" class="btn" @click=${this._closeBatchDialog}>关闭</button>
      </app-dialog>
    `;
    const totalCount = this.batchIds.length;
    const executeCount = this.batchAction === 'approve'
      ? this.batchSqlItems.filter((item) => item.executionEligible && item.executeAfterApprove).length
      : 0;
    const approveOnlyCount = this.batchAction === 'approve' ? totalCount - executeCount : 0;
    const dialogTitle = this.batchAction === 'reject'
      ? (totalCount === 1 ? '确认驳回' : '批量驳回')
      : (totalCount === 1
        ? (executeCount === 1 ? '确认通过并执行' : '确认通过（仅审批）')
        : (executeCount === 0 ? '批量通过（仅审批）' : executeCount === totalCount ? '批量通过并执行' : '批量通过'));
    const confirmLabel = this.batchAction === 'reject'
      ? '确认驳回'
      : executeCount === 0
        ? '确认通过（仅审批）'
        : executeCount === totalCount
          ? '确认通过并执行'
          : `确认通过（含 ${executeCount} 项执行）`;
    return html`
      <app-dialog .open=${true} .closable=${!this.batchLoading} .closeOnOverlay=${false} size="md" title=${dialogTitle} @app-dialog-close=${this._closeBatchDialog}>
        <div style="margin-bottom:var(--space-sm);font-size:var(--text-md);color:var(--text);">
          ${this.batchAction === 'approve'
            ? html`共 <strong>${totalCount}</strong> 项 SQL 申请：仅审批 <strong>${approveOnlyCount}</strong> 项，审批并执行 <strong>${executeCount}</strong> 项。`
            : html`确认驳回以下 <strong>${totalCount}</strong> 项 SQL 申请？`}
        </div>
        ${this.batchSqlItems.length > 0 ? html`
          <ul style="margin:0 0 var(--space-md) 0;padding-left:18px;max-height:200px;overflow:auto;font-size:var(--text-sm);color:var(--text);display:flex;flex-direction:column;gap:var(--space-xs);">
            ${this.batchSqlItems.map((item) => html`
              <li>
                <strong>#${item.id}</strong> · ${item.target} ·
                <span>${this.batchAction === 'reject' ? '驳回' : (item.executeAfterApprove ? '审批并执行' : '仅审批不执行')}</span>
                ${this.batchAction === 'approve' ? html`
                  <label style="margin-left:var(--space-sm);font-size:var(--text-xs);color:var(--muted);display:inline-flex;align-items:center;gap:4px;cursor:${item.executionEligible ? 'pointer' : 'not-allowed'};">
                    <input type="checkbox" aria-label=${`审批 #${item.id} 后自动执行`}
                      .checked=${item.executionEligible && item.executeAfterApprove}
                      ?disabled=${this.batchLoading || !item.executionEligible}
                      @change=${() => this._toggleBatchItemExecute(item.id)}>
                    ${item.executionEligible ? '审批后自动执行' : '不支持工作台写入'}
                  </label>
                ` : nothing}
                <div style="color:var(--muted);font-family:var(--mono);font-size:var(--text-xs);margin-top:2px;">${item.sqlSummary}</div>
              </li>
            `)}
          </ul>
        ` : nothing}
        ${this.batchError ? html`<div class="error-box" role="alert">${this.batchError}</div>` : ''}
        <textarea aria-label="审批备注" style="width:100%;min-height:80px;padding:var(--space-sm) var(--space-md);border:1px solid var(--border);border-radius:var(--radius-sm);font-size:var(--text-md);color:var(--text);resize:vertical;box-sizing:border-box;font-family:inherit;"
          placeholder="审批备注（可选）" .value=${this.batchNote}
          @input=${(e: Event) => { this.batchNote = (e.target as HTMLTextAreaElement).value; }}></textarea>
        <div slot="footer">
          <button class="btn" @click=${this._closeBatchDialog} ?disabled=${this.batchLoading}>取消</button>
          <button class="btn-primary ${this.batchAction === 'approve' ? 'btn-success' : 'btn-danger'}"
            aria-busy=${this.batchLoading}
            @click=${this._confirmBatch} ?disabled=${this.batchLoading}>
            ${this.batchLoading ? '处理中...' : confirmLabel}
          </button>
        </div>
      </app-dialog>
    `;
  }

  private _renderAgentBatchDialog() {
    if (!this.agentBatchDialogOpen) return nothing;
    if (this.agentBatchUnknown) return html`
      <app-dialog .open=${true} .closeOnOverlay=${false} size="md" title="Agent 批量审批结果待确认" @app-dialog-close=${this.closeAgentBatchDialog}>
        <p role="alert">回执未送达，无法确认批次是否已提交。请勿重复盲目提交，关闭后将重新读取待审批列表，请逐项核对以下原批次申请：</p>
        <ul style="margin:var(--space-sm) 0;padding-left:18px;font-size:var(--text-sm);color:var(--text);">
          ${this.agentBatchItems.map((item) => html`<li>#${item.id} · ${item.toolName} · ${item.target}</li>`)}
        </ul>
        <button slot="footer" class="btn" @click=${this.closeAgentBatchDialog}>关闭并重新读取</button>
      </app-dialog>
    `;
    if (this.agentBatchResults.length) {
      const succeeded = this.agentBatchResults.filter((item) => item.success).length;
      const failed = this.agentBatchResults.length - succeeded;
      return html`
        <app-dialog .open=${true} .closeOnOverlay=${false} size="md" title="Agent 批量审批结果" @app-dialog-close=${this.closeAgentBatchDialog}>
          <div role="status">
            <p style="margin:0 0 var(--space-sm) 0;">工具 <strong>${this.agentBatchToolName}</strong>：已通过 ${succeeded} 项${failed > 0 ? `，未通过 ${failed} 项` : ''}。</p>
            <ul style="margin:0;padding-left:18px;font-size:var(--text-sm);display:flex;flex-direction:column;gap:var(--space-xs);">
              ${this.agentBatchResults.map((item) => html`
                <li>#${item.id} · ${item.success ? '已通过' : '未处理'}${!item.success && item.reasonCode ? `（${item.reasonCode === 'AGENT_APPROVAL_NOT_PENDING' ? '已不再处于待审批状态或已过期' : item.reasonCode}）` : ''}</li>
              `)}
            </ul>
          </div>
          <button slot="footer" class="btn" @click=${this.closeAgentBatchDialog}>关闭</button>
        </app-dialog>
      `;
    }
    return html`
      <app-dialog .open=${true} .closable=${!this.agentBatchLoading} .closeOnOverlay=${false} size="md" title="确认批量通过 Agent 申请" @app-dialog-close=${this.closeAgentBatchDialog}>
        <div style="margin-bottom:var(--space-sm);font-size:var(--text-md);color:var(--text);">
          将仅对以下 <strong>${this.agentBatchItems.length}</strong> 项 <strong>${this.agentBatchToolName}</strong> 待审批申请执行一次性通过（审批期间新增的同类申请不会被包含）：
        </div>
        <ul style="margin:0 0 var(--space-md) 0;padding-left:18px;max-height:220px;overflow:auto;font-size:var(--text-sm);color:var(--text);display:flex;flex-direction:column;gap:var(--space-xs);">
          ${this.agentBatchItems.map((item) => html`
            <li><strong>#${item.id}</strong> · 目标 ${item.target} · 申请人 ${item.requester} · 风险 ${item.riskLevel}</li>
          `)}
        </ul>
        ${this.agentBatchError ? html`<div class="error-box" role="alert">${this.agentBatchError}</div>` : nothing}
        <div slot="footer">
          <button class="btn" @click=${this.closeAgentBatchDialog} ?disabled=${this.agentBatchLoading}>取消</button>
          <button class="btn-primary btn-success agent-batch-confirm" aria-busy=${this.agentBatchLoading}
            @click=${this.confirmAgentBatchReview} ?disabled=${this.agentBatchLoading}>
            ${this.agentBatchLoading ? '处理中...' : `确认通过这 ${this.agentBatchItems.length} 项`}
          </button>
        </div>
      </app-dialog>
    `;
  }
}
