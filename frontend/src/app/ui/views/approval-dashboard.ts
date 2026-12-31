import { LitElement, html, css, nothing } from "lit";
import { customElement, state } from "lit/decorators.js";
import { EditorView, lineNumbers } from "@codemirror/view";
import { EditorState } from "@codemirror/state";
import { sql, MySQL, PostgreSQL } from "@codemirror/lang-sql";
import { oneDark } from "@codemirror/theme-one-dark";
import { authFetch } from "../../../api/index.js";
import { sharedFieldStyles } from "../../styles/shared-field-styles.ts";
import { sharedBtnStyles } from "../../styles/shared-btn-styles.ts";
import { sharedSkeletonStyles } from "../../styles/shared-skeleton-styles.js";
import { sharedCenterListStyles, sharedPageTabStyles } from "../../styles/shared-view-styles.ts";
import { retryReadWithFocus } from "../controllers/retry-read-focus.js";
import { hasListPermission } from "../components/resource-list-access.js";
import { formatDate } from "../format-config.js";
import { loadSettings } from "../storage.js";
import "../components/app-dialog.js";
import "../components/app-card.js";
import "../components/app-data-table.js";
import "../components/app-badge.js";
import "../components/app-empty-state.js";
import "../components/app-form-field.js";
import "../components/app-notice.js";

interface ApprovalRequest {
  id: number; instance_id: number; sql_text: string; risk_level: string;
  ai_recommendation: any; status: string; reviewed_by: number | null;
  review_notes: string | null; execution_result: any; created_at: string;
  target_database?: string; operation_id?: string | null; db_type?: string; instance_name?: string;
}
interface AgentApproval {
  id: string; tool_name: string; requester_id: number; args_redacted: unknown; resource_json: unknown;
  status: string; scope?: "once" | "window" | "session"; risk_level?: "low" | "medium" | "high";
  used_count?: number; max_uses?: number; expires_at: string; created_at: string;
}
type HistoryItem = { kind: "sql"; record: ApprovalRequest } | { kind: "agent"; record: AgentApproval };
type ExecutionState = "none" | "success" | "failed" | "running" | "unconfirmed" | "unknown" | "conflict";
type BatchReviewExecutionResult = {
  success?: boolean; executionState?: string; rowCount?: number; duration_ms?: number;
  error?: string; auditStatus?: "failed"; auditError?: string; reconciliationRequired?: boolean;
};
type BatchReviewResult = {
  id: number; success: boolean; error?: string; auditStatus?: "failed"; auditError?: string;
  execution_result?: BatchReviewExecutionResult | null;
};
interface ApprovalEvent {
  id: number; request_id: number; created_by: number | null; created_at: string; event_data: any;
  event_type: "submitted" | "ai_reviewed" | "claimed" | "approved" | "rejected" | "executed" | "execution_failed" | "reconciliation_required" | "notified";
}
interface OperationEvent { toState: string; reasonCode: string; metadata?: Record<string, unknown>; createdAt: string; }

const WRITABLE_SQL_DB_TYPES = new Set(["mysql", "postgresql", "oracle", "dameng"]);
const BATCH_ITEM_ERRORS: Record<string, string> = {
  SQL_TARGET_BINDING_REQUIRED: "缺少目标绑定信息，未执行",
  SQL_TARGET_IDENTITY_DRIFT: "目标实例连接或默认库已变更，未执行",
  SQL_TARGET_IDENTITY_UNAVAILABLE: "无法校验目标实例身份，未执行",
  INSTANCE_SCOPE_REVOKED: "当前实例读写或审批权限已失效，未执行",
};
const executionLabels: Record<ExecutionState, string> = {
  none: "未执行", success: "执行成功", failed: "执行失败", running: "执行中",
  unconfirmed: "结果待确认", unknown: "结果未知", conflict: "证据冲突",
};
const STATUS_LABELS: Record<string, string> = {
  pending: "待审批", approved: "已通过", rejected: "已驳回", execution_failed: "已通过",
  executing: "已通过", executed: "已通过", cancelled: "已取消", consumed: "已执行", expired: "已过期",
};
const EVENT_LABELS: Record<string, string> = {
  submitted: "提交审批", ai_reviewed: "AI 风险评估", claimed: "已认领", approved: "审批通过",
  rejected: "审批驳回", executed: "自动执行SQL", execution_failed: "自动执行失败",
  reconciliation_required: "需人工对账", notified: "通知发送",
};
const EXEC_VARIANTS: Record<ExecutionState, string> = {
  none: "muted", success: "ok", failed: "danger", running: "warn", unconfirmed: "warn", unknown: "warn", conflict: "danger",
};
const RISK_VARIANTS: Record<string, string> = { high: "danger", critical: "danger", medium: "warn", low: "info" };
const RISK_LABELS: Record<string, string> = { critical: "严重", high: "高", medium: "中", low: "低", unknown: "未知" };
const DECISION_VARIANTS: Record<string, string> = { approved: "info", rejected: "danger", cancelled: "muted", expired: "muted" };
const preferencePageSize = () => {
  const { defaultPageSize } = loadSettings();
  return Number.isSafeInteger(defaultPageSize) && defaultPageSize >= 1 && defaultPageSize <= 200 ? defaultPageSize : 25;
};

const readableText = (v: unknown) => typeof v === "string" ? v.trim() : "";
const shortText = (v: string, len = 90) => { const t = v.replace(/\s+/g, " ").trim(); return t.length > len ? `${t.slice(0, len)}…` : t; };
const evidenceText = (v: unknown): string => typeof v === "string" ? v : JSON.stringify(v, null, 2) ?? "未提供";
const aiRecLabel = (v: unknown) => { const rec = approvalValue(v)?.recommendation; return rec === "approve" ? "建议通过" : rec === "reject" ? "建议驳回" : "建议未知"; };

export function isSqlExecutionEligible(request?: Pick<ApprovalRequest, "db_type"> | null): boolean {
  const dbType = request?.db_type?.trim().toLowerCase();
  return !dbType || WRITABLE_SQL_DB_TYPES.has(dbType);
}
function isWriteDisabledPayload(payload: { reasonCode?: unknown; error?: unknown } | null | undefined): boolean {
  return Boolean(payload && (payload.reasonCode === "SQL_WORKBENCH_WRITE_DISABLED"
    || (typeof payload.error === "string" && (payload.error === "SQL_WORKBENCH_WRITE_DISABLED" || payload.error.startsWith("SQL_WORKBENCH_WRITE_DISABLED:")))));
}
function formatWriteDisabledMessage(detail?: unknown): string {
  const text = readableText(detail);
  const prefix = text && text !== "SQL_WORKBENCH_WRITE_DISABLED" && !text.startsWith("SQL_WORKBENCH_WRITE_DISABLED:")
    ? text : "当前实例未开放 SQL 工作台写入权限（写入限制已启用）";
  return `${prefix}。可取消勾选「审批后自动执行」改为仅审批，或联系管理员检查写入配置。`;
}
function formatBatchItemError(error?: string): string {
  if (!error) return "";
  if (error === "SQL_WORKBENCH_WRITE_DISABLED" || error.startsWith("SQL_WORKBENCH_WRITE_DISABLED:")) {
    return "当前实例未开放 SQL 工作台写入，未执行（可取消自动执行后仅审批）";
  }
  return BATCH_ITEM_ERRORS[error] ?? error;
}
function batchItemNeedsAttention(item: BatchReviewResult): boolean {
  const exec = approvalValue(item.execution_result);
  return !item.success || item.auditStatus === "failed" || exec?.auditStatus === "failed"
    || exec?.executionState === "unknown" || exec?.reconciliationRequired === true;
}

export function approvalValue(value: unknown): any {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return value; }
}
export function approvalDecision(status: string): string {
  return ["approved", "executed", "execution_failed", "executing", "consumed"].includes(status) ? "approved" : status;
}
// Presentation only: approval and consumption do not prove execution success.
export function approvalExecution(record: { status: string; execution_result?: unknown; used_count?: number }, agent = false): ExecutionState {
  const result = approvalValue(record.execution_result);
  const hasResult = result != null && result !== "";
  if (agent && (record.status === "consumed" || Number(record.used_count ?? 0) > 0)) return "unconfirmed";
  if (["rejected", "cancelled", "expired"].includes(record.status)) return hasResult ? "conflict" : "none";
  if (agent) return record.status === "pending" ? "none" : "unconfirmed";
  if (result?.executionState === "unknown") {
    return record.status === "executed" || record.status === "execution_failed" || result?.success === true ? "conflict" : "unknown";
  }
  if (result?.executionState === "not_started") return record.status === "executed" || result.success === true ? "conflict" : "none";
  if (!hasResult && record.status !== "executing") return record.status === "pending" ? "none" : "unconfirmed";
  if (result?.success === false || result?.error || record.status === "execution_failed") {
    return record.status === "executed" || result?.success === true ? "conflict" : "failed";
  }
  if (record.status === "executing") return result?.success === true ? "conflict" : "running";
  if (record.status === "executed" || result?.success === true) return "success";
  return "unconfirmed";
}
export function agentApprovalsLoadError(status: number): string {
  if (status === 401 || status === 403) return "Agent 审批列表加载失败：当前用户没有审批查看权限";
  if (status === 503) return "Agent 审批列表加载失败：审批表不可用，请检查数据库迁移";
  return `Agent 审批列表加载失败（HTTP ${status}）`;
}

@customElement("approval-dashboard")
export class ApprovalDashboard extends LitElement {
  static styles = [sharedFieldStyles, sharedBtnStyles, sharedSkeletonStyles, sharedPageTabStyles, sharedCenterListStyles, css`
    * { box-sizing: border-box; }
    .caption { color: var(--muted); font-size: var(--text-sm); margin: 0; line-height: 1.6; }
    .history-notice { padding: var(--space-md) var(--space-lg); background: var(--bg-elevated); border-left: 3px solid var(--border-strong); border-radius: var(--radius-sm); font-size: var(--text-sm); line-height: 1.7; margin-bottom: var(--space-lg); }
    .history-notice strong { display: block; font-size: var(--text-md); }
    .approval-card::part(header), .approval-card::part(footer), .detail-split app-card::part(footer) { display: none; }
    .center-table-scroll app-data-table { min-width: 56rem; }
    .history-summary-cell { display: flex; align-items: center; gap: var(--space-sm); min-width: 0; }
    .history-summary { display: block; max-width: 280px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-size: var(--text-base); line-height: 1.5; font-weight: 500; color: var(--text-strong); }
    .history-summary.mono { font-family: var(--font-mono); font-size: var(--text-xs); }
    .kind-tag { flex-shrink: 0; display: inline-flex; align-items: center; padding: 1px 6px; border-radius: 4px; font-size: var(--text-xs); font-weight: 600; font-family: var(--font-mono); background: var(--bg-muted); color: var(--muted-strong); border: 1px solid var(--border); }
    .history-target { display: block; max-width: 180px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--muted-strong); }
    .evidence-section { margin: var(--space-lg) 0; min-width: 0; }
    .evidence-section h3 { font-size: var(--text-lg); margin: 0 0 var(--space-sm); }
    .evidence-section pre { white-space: pre-wrap; overflow-wrap: anywhere; font-family: var(--mono); font-size: var(--text-sm); background: var(--bg-elevated); padding: var(--space-md); border-radius: var(--radius-sm); max-height: 400px; overflow: auto; }
    .evidence-meta { display: flex; gap: var(--space-sm); flex-wrap: wrap; align-items: center; margin-bottom: var(--space-md); }
    .evidence-facts { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: var(--space-sm) var(--space-lg); margin: var(--space-lg) 0; }
    .evidence-facts dt { color: var(--muted); }
    .evidence-facts dd { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
    .pending-preview { max-height: none !important; overflow-wrap: anywhere; }
    .pending-detail { margin-top: var(--space-sm); color: var(--accent-text); }
    .meta-value, .timeline-detail { overflow-wrap: anywhere; min-width: 0; }
    .detail-split > * { min-width: 0; }
    button:focus-visible, input:focus-visible, select:focus-visible, textarea:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    @media (max-width: 850px) { .detail-split { grid-template-columns: minmax(0, 1fr) !important; gap: var(--space-lg) !important; } }
    @media (max-width: 600px) {
      .actions, .batch-bar, .card-header { flex-wrap: wrap; }
      .batch-bar { height: auto !important; padding: var(--space-sm) !important; }
      .card-checkbox { min-width: 24px !important; }
    }
    .approval-card { margin-bottom: var(--space-md); }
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
    .meta-row { display: flex; justify-content: space-between; gap: var(--space-md); padding: var(--space-sm) 0; font-size: var(--text-base); }
    .meta-label { color: var(--muted); }
    .meta-value { color: var(--text); font-weight: 500; text-align: right; }
    .timeline-list { position: relative; padding-left: 24px; }
    .timeline-list::before { content: ""; position: absolute; left: 11px; top: 0; bottom: 0; width: 2px; background: var(--border); }
    .timeline-node { display: flex; gap: var(--space-md); padding-bottom: 20px; position: relative; animation: fade-in 0.3s ease-out both; }
    .timeline-dot { width: 10px; height: 10px; border-radius: var(--radius-full); flex-shrink: 0; margin-top: var(--space-xs); z-index: 1; }
    .timeline-dot--submitted, .timeline-dot--notified { background: var(--accent); }
    .timeline-dot--ai_reviewed { background: var(--warn); }
    .timeline-dot--approved, .timeline-dot--executed { background: var(--ok); }
    .timeline-dot--rejected, .timeline-dot--execution_failed { background: var(--danger); }
    .timeline-content { min-width: 0; }
    .timeline-event-name { font-size: var(--text-md); font-weight: 500; color: var(--text-strong); }
    .timeline-timestamp { font-size: var(--text-sm); color: var(--muted); margin-top: 2px; }
    .timeline-detail { font-size: var(--text-sm); color: var(--text); margin-top: var(--space-xs); white-space: pre-wrap; }
    .detail-error { padding: var(--space-xl); text-align: center; color: var(--danger); }
    .detail-error button { margin-top: var(--space-md); }
    .batch-list { margin: 0 0 var(--space-md) 0; padding-left: 18px; max-height: 220px; overflow: auto; font-size: var(--text-sm); color: var(--text); display: flex; flex-direction: column; gap: var(--space-xs); }
    .batch-note { width: 100%; min-height: 80px; padding: var(--space-sm) var(--space-md); border: 1px solid var(--border); border-radius: var(--radius-sm); font-size: var(--text-md); color: var(--text); resize: vertical; font-family: inherit; }
  `];

  @state() private view: "list" | "detail" = "list";
  @state() private requests: ApprovalRequest[] = [];
  @state() private agentApprovals: AgentApproval[] = [];
  @state() private listError: string | null = null;
  @state() private agentApprovalsError: string | null = null;
  @state() private reviewingAgentTools = new Set<string>();
  @state() private filter: "pending" | "processed" = "pending";
  @state() private historyQuery = "";
  @state() private decisionFilter = "all";
  @state() private executionFilter = "all";
  @state() private historyPage = 0;
  @state() private selectedAgent: AgentApproval | null = null;
  @state() private evidenceWarning = "";
  @state() private selectedIds = new Set<number>();
  @state() private executeAfterApprove: Record<number, boolean> = {};
  @state() private loading = false;
  @state() private selectedRequest: ApprovalRequest | null = null;
  @state() private linkedApprovalId: number | null = null;
  @state() private batchDialogOpen = false;
  @state() private batchIds: number[] = [];
  @state() private batchSqlItems: Array<{ id: number; target: string; sqlSummary: string; executeAfterApprove: boolean; executionEligible: boolean }> = [];
  @state() private batchAction: "approve" | "reject" = "approve";
  @state() private batchNote = "";
  @state() private batchLoading = false;
  @state() private batchError: string | null = null;
  @state() private batchResults: BatchReviewResult[] = [];
  @state() private batchUnknown = false;
  @state() private agentBatchDialogOpen = false;
  @state() private agentBatchToolName = "";
  @state() private agentBatchItems: Array<{ id: string; toolName: string; requester: string; target: string; riskLevel: string; scope: string }> = [];
  @state() private agentBatchLoading = false;
  @state() private agentBatchError: string | null = null;
  @state() private agentBatchResults: Array<{ id: string; success: boolean; reasonCode?: string }> = [];
  @state() private agentBatchUnknown = false;
  @state() private events: ApprovalEvent[] = [];
  @state() private detailLoading = false;
  @state() private detailError: string | null = null;
  @state() private operationDetail: unknown = null;
  @state() private operationEvents: OperationEvent[] = [];
  @state() private operationState: string | null = null;
  @state() private operationRetrying = false;
  @state() private operationRetryError = "";
  @state() private operationRetryUnknown = false;
  @state() private operationRetryEvidenceReady = false;
  @state() private operationRetryReceipt: { approvalId: number; attempt: number } | null = null;

  private listGeneration = 0;
  private detailGeneration = 0;
  private historyPageSize = preferencePageSize();
  private batchRequest: AbortController | null = null;
  private detailTrigger: HTMLElement | null = null;
  private _codeMirrorView: EditorView | null = null;
  private _codeMirrorContainer: HTMLElement | null = null;
  private restoredActionPosition = false;
  private restoredLinkedApproval = false;
  private accessChanged = () => this.clearApprovalReads("权限已变更，请重新读取审批列表。");
  private readonly settingsApplied = () => {
    const next = preferencePageSize();
    if (this.historyPageSize !== next) {
      this.historyPageSize = next;
      this.historyPage = Math.min(this.historyPage, Math.max(0, Math.ceil(this.historyItems().length / this.historyPageSize) - 1));
    }
    this.requestUpdate();
  };
  private readonly popStateHandler = () => {
    if (!location.pathname.endsWith("/approval")) return;
    const requested = new URL(location.href).searchParams.get("view");
    const next: "pending" | "processed" = requested === "processed" ? "processed" : "pending";
    if (next !== this.filter) {
      this.resetBatchDialog();
      this.resetAgentBatchDialog();
      this.filter = next;
      this.selectedIds = new Set();
      this.saveHistoryContext();
      void this.loadRequests();
    }
  };

  private get historyContextKey() {
    try { return `slide.approval-history.v1:${JSON.parse(localStorage.getItem("user") ?? "null")?.id ?? "default"}`; }
    catch { return "slide.approval-history.v1:default"; }
  }

  private clearApprovalReads(message: string) {
    this.listGeneration++;
    this.requests = [];
    this.agentApprovals = [];
    this.agentApprovalsError = null;
    this.selectedIds = new Set();
    this.resetBatchDialog();
    this.executeAfterApprove = {};
    this.loading = false;
    this.listError = message;
    this.detailTrigger = null;
    void this.backToList();
  }

  override connectedCallback() {
    super.connectedCallback();
    this.historyPageSize = preferencePageSize();
    window.addEventListener("slide-settings-applied", this.settingsApplied);
    window.addEventListener("slide-permissions-loaded", this.accessChanged);
    window.addEventListener("slide-session-expired", this.accessChanged);
    window.addEventListener("popstate", this.popStateHandler);
    try {
      const ctx = JSON.parse(sessionStorage.getItem(this.historyContextKey) ?? "null");
      if (ctx) {
        this.filter = ctx.filter === "processed" ? "processed" : "pending";
        this.historyQuery = typeof ctx.query === "string" ? ctx.query : "";
        this.decisionFilter = typeof ctx.decision === "string" ? ctx.decision : "all";
        this.executionFilter = typeof ctx.execution === "string" ? ctx.execution : "all";
        this.historyPage = Number.isSafeInteger(ctx.page) && ctx.page > 0 ? ctx.page : 0;
      }
    } catch { /* Unavailable storage does not block approval reads. */ }
    const requestedView = new URL(location.href).searchParams.get("view");
    if (requestedView === "pending" || requestedView === "processed") this.filter = requestedView;
    this.loadRequests();
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    window.removeEventListener("slide-settings-applied", this.settingsApplied);
    window.removeEventListener("slide-permissions-loaded", this.accessChanged);
    window.removeEventListener("slide-session-expired", this.accessChanged);
    window.removeEventListener("popstate", this.popStateHandler);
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
      const res = await authFetch(`/api/approval/unified?status=${this.filter}`);
      if (generation !== this.listGeneration) return;
      if (res.ok) {
        const payload = await res.json() as { items?: Array<ApprovalRequest & { kind?: "sql" | "agent" }> };
        if (generation !== this.listGeneration) return;
        if (!Array.isArray(payload?.items)) throw new Error("审批列表响应无效");
        this.requests = payload.items.filter((i) => i.kind !== "agent") as ApprovalRequest[];
        this.agentApprovals = payload.items.filter((i) => i.kind === "agent") as unknown as AgentApproval[];
        if (this.filter === "pending") this.executeAfterApprove = Object.fromEntries(this.requests.map((r) => [r.id, false]));
      } else {
        if (res.status === 401 || res.status === 403) { this.clearApprovalReads(agentApprovalsLoadError(res.status)); return; }
        this.requests = [];
        this.agentApprovals = [];
        this.listError = agentApprovalsLoadError(res.status);
      }
    } catch {
      if (generation !== this.listGeneration) return;
      this.requests = [];
      this.agentApprovals = [];
      this.listError = "审批列表加载失败，请重试";
    }
    this.loading = false;
    if (!this.listError) this.historyPage = Math.min(this.historyPage, Math.max(0, Math.ceil(this.historyItems().length / this.historyPageSize) - 1));
    this.saveHistoryContext();
  }

  private saveHistoryContext() {
    try { sessionStorage.setItem(this.historyContextKey, JSON.stringify({ filter: this.filter, query: this.historyQuery, decision: this.decisionFilter, execution: this.executionFilter, page: this.historyPage })); } catch { /* optional */ }
  }

  private switchFilter(filter: "pending" | "processed") {
    const changed = filter !== this.filter;
    this.resetBatchDialog();
    this.resetAgentBatchDialog();
    this.filter = filter;
    this.selectedIds = new Set();
    this.saveHistoryContext();
    if (changed && location.pathname.endsWith("/approval")) {
      const url = new URL(location.href);
      url.searchParams.set("view", filter);
      history.pushState({}, "", url);
    }
    this.loadRequests();
  }

  private async reviewAgentApproval(id: string, action: "approve" | "reject", scope?: "once" | "window" | "session") {
    try {
      const res = await authFetch(`/api/agent/approvals/${encodeURIComponent(id)}/review`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, ...(scope ? { scope } : {}) }),
      });
      if (!res.ok) throw new Error("review failed");
      await this.loadRequests();
    } catch {
      this.agentApprovalsError = "Agent 审批处理失败，请重试或刷新核对结果";
    }
  }

  private openAgentBatchDialog(toolName: string) {
    const items = this.agentApprovals.filter((a) => a.status === "pending" && a.tool_name === toolName).map((a) => ({
      id: String(a.id), toolName: a.tool_name, requester: a.requester_id != null ? String(a.requester_id) : "未提供",
      target: this.historyTarget({ kind: "agent", record: a }), riskLevel: a.risk_level || "未提供", scope: a.scope || "once",
    }));
    if (!items.length) return;
    this.resetAgentBatchDialog();
    this.agentBatchToolName = toolName;
    this.agentBatchItems = items;
    this.agentBatchDialogOpen = true;
    document.addEventListener("keydown", this._handleEscapeKey);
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
    this.agentBatchToolName = "";
    this.agentBatchItems = [];
    this.agentBatchError = null;
    this.agentBatchResults = [];
    this.agentBatchUnknown = false;
    if (!this.batchDialogOpen) document.removeEventListener("keydown", this._handleEscapeKey);
  }

  private async confirmAgentBatchReview() {
    if (!this.agentBatchDialogOpen || this.agentBatchLoading || this.agentBatchResults.length || this.agentBatchUnknown) return;
    const toolName = this.agentBatchToolName;
    const approvalIds = this.agentBatchItems.map((i) => i.id);
    if (!toolName || !approvalIds.length) return;
    this.agentBatchLoading = true;
    this.agentBatchError = null;
    this.reviewingAgentTools = new Set(this.reviewingAgentTools).add(toolName);
    this.agentApprovalsError = null;
    try {
      const res = await authFetch("/api/agent/approvals/batch-review", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ toolName, action: "approve", scope: "once", approvalIds }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        if (res.status === 409) {
          this.agentBatchResults = Array.isArray(data?.results) ? data.results : approvalIds.map((id) => ({ id, success: false, reasonCode: data?.reasonCode || "AGENT_APPROVAL_NOT_PENDING" }));
          void this.loadRequests();
          return;
        }
        if ([400, 401, 403, 404, 429].includes(res.status)) {
          this.agentBatchError = data?.error || data?.reasonCode || `批量审批失败（HTTP ${res.status}）`;
          return;
        }
        this.agentBatchUnknown = true;
        return;
      }
      const reviewedIds = new Set<string>(Array.isArray(data?.approvalIds) ? data.approvalIds.map(String) : []);
      this.agentBatchResults = Array.isArray(data?.results)
        ? data.results
        : approvalIds.map((id) => (reviewedIds.has(id) ? { id, success: true } : { id, success: false, reasonCode: "AGENT_APPROVAL_NOT_PENDING" }));
      void this.loadRequests();
    } catch {
      this.agentBatchUnknown = true;
    } finally {
      this.agentBatchLoading = false;
      const next = new Set(this.reviewingAgentTools);
      next.delete(toolName);
      this.reviewingAgentTools = next;
    }
  }

  private openDetail(request: ApprovalRequest, trigger?: HTMLElement) {
    this.detailTrigger = trigger ?? null;
    this.evidenceWarning = "";
    this.operationState = null;
    this.operationDetail = null;
    this.operationEvents = [];
    this.selectedRequest = request;
    this.view = "detail";
    this._loadDetail(request.id);
  }

  private async backToList() {
    const generation = ++this.detailGeneration;
    const trigger = this.detailTrigger;
    this.detailTrigger = null;
    this.selectedAgent = null;
    this.linkedApprovalId = null;
    const url = new URL(location.href);
    if (url.searchParams.has("auditApproval")) { url.searchParams.delete("auditApproval"); history.replaceState(history.state, "", url); }
    this._destroyCodeMirror();
    this.events = [];
    this.operationEvents = [];
    this.operationState = null;
    this.operationDetail = null;
    this.detailError = null;
    this.evidenceWarning = "";
    this.detailLoading = false;
    this.view = "list";
    this.selectedRequest = null;
    await this.updateComplete;
    if (generation !== this.detailGeneration) return;
    if (trigger?.isConnected) trigger.focus();
    else if (trigger && this.filter === "pending") this.shadowRoot?.querySelector<HTMLButtonElement>(`[data-request-id="${trigger.dataset.requestId}"]`)?.focus();
  }

  private async readApprovalDetail(path: string, generation: number): Promise<Response> {
    const res = await authFetch(path);
    if (generation === this.detailGeneration && (res.status === 401 || res.status === 403)) {
      this.clearApprovalReads("当前会话无权查看审批，请重新读取审批列表。");
    }
    return res;
  }

  private async _loadDetail(requestId: number) {
    const generation = ++this.detailGeneration;
    this.detailLoading = true;
    this.detailError = null;
    this.evidenceWarning = "";
    this.events = [];
    this.operationDetail = null;
    this.operationEvents = [];
    this.operationState = null;
    this.operationRetrying = false;
    this.operationRetryError = "";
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
        this.detailError = detailRes.status === 404 ? "当前会话无法查看此审批" : "加载失败，请重试";
        this.detailLoading = false;
        return;
      }
      const detail = await detailRes.json() as ApprovalRequest;
      const events = eventsRes.ok ? await eventsRes.json() as ApprovalEvent[] : null;
      if (generation !== this.detailGeneration) return;
      this.selectedRequest = detail;
      this.events = Array.isArray(events) ? events : [];
      if (!Array.isArray(events)) this.evidenceWarning = "审批事件读取失败，当前详情的证据不完整";
      if (detail.operation_id) {
        const [opRes, opEvRes] = await Promise.all([authFetch(`/api/operations/${detail.operation_id}`), authFetch(`/api/operations/${detail.operation_id}/events`)]);
        const operation = opRes.ok ? await opRes.json() : null;
        const opEvents = opEvRes.ok ? (await opEvRes.json()).events : null;
        if (generation !== this.detailGeneration) return;
        this.operationRetryEvidenceReady = Boolean(operation && Array.isArray(opEvents));
        if (!this.operationRetryEvidenceReady) this.evidenceWarning = "Operation 证据读取失败，不能据此推断执行状态";
        this.operationDetail = operation;
        this.operationState = operation?.state ?? null;
        this.operationEvents = Array.isArray(opEvents) ? opEvents : [];
        const retry = this.operationEvents.find((e) => e.reasonCode === "RETRY_CREATED")?.metadata;
        if (typeof retry?.retryApprovalId === "number" && typeof retry.retryAttempt === "number") {
          this.operationRetryReceipt = { approvalId: retry.retryApprovalId, attempt: retry.retryAttempt };
        }
      }
      if (generation !== this.detailGeneration) return;
      this.detailLoading = false;
      await this.updateComplete;
      if (generation === this.detailGeneration && this.filter === "pending") this._mountCodeMirror(`cm-container-${requestId}`, detail.sql_text, detail.db_type || "mysql");
    } catch {
      if (generation !== this.detailGeneration) return;
      this.detailError = "加载失败，请重试";
      this.detailLoading = false;
    }
  }

  private _statusLabel(status: string): string { return STATUS_LABELS[status] || status; }
  private _eventDetail(ev: ApprovalEvent): string {
    const d = ev.event_data;
    if (!d) return "";
    if (ev.event_type === "executed") return `影响 ${d.rows ?? d.rowsAffected ?? "?"} 行 · 耗时 ${d.duration ?? "?"}ms`;
    if (ev.event_type === "execution_failed") return `错误: ${d.error ?? "未知错误"}`;
    if (ev.event_type === "ai_reviewed") return d.risk_level ? `风险等级: ${d.risk_level}` : "";
    if (ev.event_type === "rejected") return d.notes ? `备注: ${d.notes}` : "";
    return "";
  }

  private async _cancelOperation() {
    const opId = this.selectedRequest?.operation_id;
    if (!opId || !this.selectedRequest) return;
    const res = await authFetch(`/api/operations/${opId}/cancel`, { method: "POST" });
    if (!res.ok) { this.detailError = "当前状态不允许取消"; return; }
    await this._loadDetail(this.selectedRequest.id);
  }

  private async _retryOperation() {
    const req = this.selectedRequest;
    if (!req?.operation_id || this.operationRetrying || this.operationRetryUnknown || this.operationRetryReceipt || !this.canRetryOperation(req)) return;
    const generation = this.detailGeneration;
    this.operationRetrying = true;
    this.operationRetryError = "";
    try {
      const res = await authFetch(`/api/operations/${req.operation_id}/retry`, { method: "POST" });
      if (generation !== this.detailGeneration) return;
      if ([403, 404, 409].includes(res.status)) { this.operationRetryError = "当前状态或权限不允许创建重试审批。"; return; }
      if (!res.ok) throw new Error("RETRY_OUTCOME_UNKNOWN");
      const { operation } = await res.json();
      if (generation !== this.detailGeneration) return;
      if (!Number.isSafeInteger(operation?.approvalId) || operation.approvalId <= 0 || !Number.isSafeInteger(operation.attempt) || operation.attempt < 2) {
        throw new Error("RETRY_RECEIPT_INVALID");
      }
      this.operationRetryReceipt = { approvalId: operation.approvalId, attempt: operation.attempt };
    } catch {
      if (generation === this.detailGeneration) {
        this.operationRetryUnknown = true;
        this.operationRetryError = "重试审批回执待确认。重新打开本记录可核对原尝试。";
      }
    } finally {
      if (generation === this.detailGeneration) this.operationRetrying = false;
    }
  }

  private canRetryOperation(req: ApprovalRequest) {
    return this.operationRetryEvidenceReady && Boolean(req.operation_id) && this.operationState === "failed"
      && req.status === "execution_failed" && approvalValue(req.execution_result)?.executionState === "rolled_back";
  }

  private renderOperationRetry(req: ApprovalRequest) {
    if (!this.canRetryOperation(req)) return nothing;
    const receipt = this.operationRetryReceipt;
    return html`<div class="actions">
      ${receipt ? html`<p role="status">已创建审批 #${receipt.approvalId} · 第 ${receipt.attempt} 次尝试。请在待审批列表查看。</p>`
        : !this.operationRetryUnknown ? html`<button class="btn-primary" ?disabled=${this.operationRetrying} @click=${this._retryOperation}>创建重试尝试</button>` : nothing}
      ${this.operationRetryError ? html`<p role="alert">${this.operationRetryError}</p>` : nothing}
    </div>`;
  }

  private _mountCodeMirror(containerId: string, sqlText: string, dbType = "mysql") {
    this._destroyCodeMirror();
    const container = this.shadowRoot?.getElementById(containerId);
    if (!container) return;
    this._codeMirrorContainer = container;
    this._codeMirrorView = new EditorView({
      state: EditorState.create({
        doc: sqlText,
        extensions: [
          lineNumbers(), sql({ dialect: dbType === "postgresql" ? PostgreSQL : MySQL }), oneDark,
          EditorView.editable.of(false),
          EditorView.theme({ "&": { height: "100%" }, ".cm-scroller": { fontFamily: "var(--mono)", fontSize: "13px", overflow: "auto" } }),
        ],
      }),
      parent: this._codeMirrorContainer,
    });
  }

  private _destroyCodeMirror() {
    this._codeMirrorView?.destroy();
    this._codeMirrorView = null;
    this._codeMirrorContainer = null;
  }

  private _toggleSelect(id: number) {
    const next = new Set(this.selectedIds);
    if (next.has(id)) next.delete(id); else next.add(id);
    this.selectedIds = next;
  }

  private _handleEscapeKey = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    if (this.agentBatchDialogOpen) this.closeAgentBatchDialog();
    else if (this.batchDialogOpen) this._closeBatchDialog();
  };

  private _openBatchDialog(ids: number[], action: "approve" | "reject", forceExecute = false) {
    this.resetBatchDialog();
    const requestMap = new Map(this.requests.map((r) => [r.id, r]));
    this.batchIds = [...ids];
    this.batchSqlItems = ids.map((id) => {
      const req = requestMap.get(id);
      const sqlLine = (req?.sql_text || "").replace(/\s+/g, " ").trim();
      const executionEligible = isSqlExecutionEligible(req);
      return {
        id, target: req ? this.historyTarget({ kind: "sql", record: req }) : `审批 #${id}`,
        sqlSummary: sqlLine.length > 80 ? `${sqlLine.slice(0, 80)}…` : (sqlLine || "未提供 SQL"),
        executionEligible,
        executeAfterApprove: action === "approve" && executionEligible ? (forceExecute || Boolean(this.executeAfterApprove[id])) : false,
      };
    });
    this.batchAction = action;
    this.batchNote = "";
    this.batchDialogOpen = true;
    document.addEventListener("keydown", this._handleEscapeKey);
  }

  private _toggleBatchItemExecute(id: number) {
    if (this.batchLoading || this.batchAction !== "approve") return;
    this.batchSqlItems = this.batchSqlItems.map((i) => (i.id === id && i.executionEligible ? { ...i, executeAfterApprove: !i.executeAfterApprove } : i));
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
    if (!this.agentBatchDialogOpen) document.removeEventListener("keydown", this._handleEscapeKey);
  }

  private async _confirmBatch() {
    if (!this.batchDialogOpen || this.batchLoading || this.batchResults.length || this.batchUnknown) return;
    const request = new AbortController();
    this.batchRequest = request;
    this.batchLoading = true;
    this.batchError = null;
    try {
      const executeIds = this.batchSqlItems.length === this.batchIds.length
        ? this.batchSqlItems.filter((i) => i.executionEligible && i.executeAfterApprove).map((i) => i.id)
        : this.batchIds.filter((id) => Boolean(this.executeAfterApprove[id]));
      const body = {
        ids: this.batchIds, action: this.batchAction, notes: this.batchNote || undefined,
        ...(this.batchAction === "approve" && { execute_ids: executeIds }),
      };
      const res = await authFetch("/api/approval/batch-review", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: request.signal,
      });
      if (this.batchRequest !== request) return;
      const data = await res.json();
      if (this.batchRequest !== request) return;
      if (!res.ok) {
        if (![400, 401, 403, 404, 409, 429].includes(res.status)) throw new Error("APPROVAL_BATCH_OUTCOME_UNKNOWN");
        this.batchError = isWriteDisabledPayload(data) ? formatWriteDisabledMessage(data?.error) : (data?.error || data?.reasonCode || "操作失败，请重试");
        return;
      }
      const results: BatchReviewResult[] | undefined = Array.isArray(data) ? data : data?.results;
      if (!Array.isArray(results) || results.length !== body.ids.length
        || !body.ids.every((id) => results.some((i) => i?.id === id && typeof i.success === "boolean"))) {
        throw new Error("APPROVAL_BATCH_RESULT_INVALID");
      }
      this.selectedIds = new Set();
      if (results.some(batchItemNeedsAttention)) this.batchResults = results;
      else this.resetBatchDialog();
      void this.loadRequests();
    } catch {
      if (this.batchRequest === request) { this.batchUnknown = true; this.selectedIds = new Set(); }
    } finally {
      if (this.batchRequest === request) { this.batchRequest = null; this.batchLoading = false; }
    }
  }

  private _renderExecResult(r: ApprovalRequest) {
    const state = approvalExecution(r);
    return html`<div class="exec-result ${state === "success" ? "success" : "fail"}">${executionLabels[state]}</div>`;
  }
  private _riskBadge(level: string) {
    const key = level?.trim().toLowerCase() || "unknown";
    return html`<app-badge variant=${RISK_VARIANTS[key] || "muted"}>${RISK_LABELS[key] || level?.toUpperCase() || "未知"}</app-badge>`;
  }
  private renderTime(value?: string) {
    const d = value ? new Date(value) : null;
    return !d || Number.isNaN(d.getTime()) ? "-" : html`<time class="center-time" datetime=${d.toISOString()} title=${d.toISOString()}>${formatDate(d)}</time>`;
  }
  private resetHistoryFilters() {
    this.historyQuery = "";
    this.decisionFilter = "all";
    this.executionFilter = "all";
    this.historyPage = 0;
    this.saveHistoryContext();
  }

  override render() {
    return this.filter === "pending" && this.view === "detail" && this.selectedRequest ? this.renderDetail() : this.renderList();
  }

  private renderList() {
    const pendingToolCounts = new Map<string, number>();
    const firstPendingAgent = new Map<string, string>();
    for (const a of this.agentApprovals) {
      if (a.status !== "pending") continue;
      pendingToolCounts.set(a.tool_name, (pendingToolCounts.get(a.tool_name) ?? 0) + 1);
      if (!firstPendingAgent.has(a.tool_name)) firstPendingAgent.set(a.tool_name, String(a.id));
    }
    const selectedIdList = [...this.selectedIds];
    const eligibleSelectedCount = selectedIdList.filter((id) => isSqlExecutionEligible(this.requests.find((i) => i.id === id))).length;
    return html`
      <div class="center-tabs-row">
        <div class="tabs" role="tablist" aria-label="审批分类">
          ${([["pending", "待审批"], ["processed", "审批历史"]] as const).map(([key, label]) => html`
            <button type="button" role="tab" class="tab ${this.filter === key ? "active" : ""}" aria-selected=${this.filter === key} @click=${() => this.switchFilter(key)}>${label}</button>
          `)}
        </div>
        <button type="button" aria-busy=${String(this.loading)} class="btn btn-refresh" title="刷新" aria-label="刷新" ?disabled=${this.loading} @click=${this.loadRequests}>刷新</button>
      </div>
      <div class="center-caption-bar">
        <p class="center-caption">${this.filter === "processed" ? "先看目标、风险与结果，完整 SQL、分析和错误按需查看。" : "核对 SQL、目标资源与风险后，再决定是否批准及执行。"}</p>
      </div>
      <section data-read-results aria-label=${this.filter === "processed" ? "审批历史结果" : "待审批结果"} aria-busy=${String(this.loading)} tabindex="-1">
        ${this.filter === "pending" && this.listError ? html`<app-notice severity="error"><div class="center-error-row"><div role="alert">${this.listError}</div><button type="button" class="btn btn-sm btn-refresh" data-read-retry @click=${(e: Event) => retryReadWithFocus(this, e, () => this.loadRequests())}>重试</button></div></app-notice>` : nothing}
        ${this.agentApprovalsError ? html`<app-notice severity="error" role="alert">${this.agentApprovalsError}</app-notice>` : nothing}
        ${this.filter === "processed" ? this.renderHistory()
          : this.loading ? html`<div class="skeleton skeleton-block" role="status" aria-label="正在加载待审批请求"></div>`
          : this.listError || this.agentApprovalsError ? nothing : html`
            ${this.agentApprovals.map((a) => html`
              <app-card class="approval-card">
                <div class="card-header"><div><app-badge variant="info">Agent</app-badge> <strong>${a.tool_name}</strong></div><span class="ai-badge">#${a.id}</span></div>
                <p class="caption">申请人 ${a.requester_id ?? "未提供"} · 目标 ${this.historyTarget({ kind: "agent", record: a })}</p>
                <button type="button" class="btn-ghost pending-detail" aria-label=${`查看完整证据：Agent #${a.id} ${a.tool_name}`} @click=${(e: Event) => { this.detailTrigger = e.currentTarget as HTMLElement; this.selectedAgent = a; }}>查看完整证据</button>
                ${approvalValue(a.args_redacted) == null || a.args_redacted === ""
                  ? html`<p class="caption">未提供脱敏参数</p>`
                  : html`<div class="sql-preview pending-preview">${evidenceText(approvalValue(a.args_redacted))}</div>`}
                <div style="margin-top:var(--space-sm);font-size:var(--text-sm);color:var(--muted)">状态：${this._statusLabel(a.status)}</div>
                ${a.status === "pending" ? html`<div class="actions">
                  <span class="ai-badge">风险：${a.risk_level ? (RISK_LABELS[a.risk_level.toLowerCase()] || a.risk_level) : "未提供"} / ${a.scope || "未提供范围"}</span>
                  <button class="btn-primary btn-success" @click=${() => this.reviewAgentApproval(a.id, "approve", a.risk_level === "high" ? "once" : a.scope || "window")}>通过</button>
                  ${a.risk_level !== "high" ? html`<button class="btn" @click=${() => this.reviewAgentApproval(a.id, "approve", "window")}>允许 5 分钟</button>` : nothing}
                  ${(pendingToolCounts.get(a.tool_name) ?? 0) > 1 && firstPendingAgent.get(a.tool_name) === String(a.id) ? html`
                    <button class="btn agent-batch-approve" aria-busy=${this.reviewingAgentTools.has(a.tool_name)} .disabled=${this.reviewingAgentTools.has(a.tool_name)} @click=${() => this.openAgentBatchDialog(a.tool_name)}>同工具全部通过 (${pendingToolCounts.get(a.tool_name)})</button>` : nothing}
                  <button class="btn-danger-outline" @click=${() => this.reviewAgentApproval(a.id, "reject")}>驳回</button>
                </div>` : nothing}
              </app-card>
            `)}
            ${this.selectedIds.size > 0 ? html`
              <div class="batch-bar">
                <span class="count">已选择 <strong>${this.selectedIds.size}</strong> 项</span><div class="spacer"></div>
                <button class="btn-primary btn-success" @click=${() => this._openBatchDialog(selectedIdList, "approve", false)}>通过 (${this.selectedIds.size})</button>
                ${eligibleSelectedCount > 0 ? html`<button class="btn" @click=${() => this._openBatchDialog(selectedIdList, "approve", true)}>通过并执行 (${eligibleSelectedCount})</button>` : nothing}
                <button class="btn-danger-outline" @click=${() => this._openBatchDialog(selectedIdList, "reject")}>驳回 (${this.selectedIds.size})</button>
              </div>` : nothing}
            ${this.requests.map((r) => {
              const eligible = isSqlExecutionEligible(r);
              const execChecked = eligible && Boolean(this.executeAfterApprove[r.id]);
              return html`
                <app-card class="approval-card ${this.selectedIds.has(r.id) ? "selected" : ""}">
                  <div class="card-row" @click=${() => this.openDetail(r)}>
                    <div class="card-checkbox" @click=${(e: Event) => e.stopPropagation()}>
                      <input type="checkbox" aria-label=${`选择审批 ${r.id}`} .checked=${this.selectedIds.has(r.id)} @change=${() => this._toggleSelect(r.id)}>
                    </div>
                    <div class="card-body">
                      <div class="card-header">
                        <div>
                          <app-badge variant="info">SQL</app-badge> ${this._riskBadge(r.risk_level)}
                          <span style="margin-left:var(--space-sm);font-size:var(--text-sm);color:var(--muted)">#${r.id} · ${this.renderTime(r.created_at)}</span>
                          <span class="caption">目标：${this.historyTarget({ kind: "sql", record: r })}</span>
                        </div>
                        ${r.ai_recommendation ? html`<span class="ai-badge">AI: ${aiRecLabel(r.ai_recommendation)}</span>` : nothing}
                      </div>
                      <button data-request-id=${r.id} class="btn-ghost pending-detail" @click=${(e: Event) => { e.stopPropagation(); this.openDetail(r, e.currentTarget as HTMLElement); }}>查看完整证据</button>
                      <div class="sql-preview pending-preview" @click=${(e: Event) => e.stopPropagation()}>${r.sql_text}</div>
                      ${approvalValue(r.ai_recommendation)?.reasoning ? html`<div style="margin-top:var(--space-sm);font-size:var(--text-sm);color:var(--muted);">${approvalValue(r.ai_recommendation).reasoning}</div>` : nothing}
                      ${r.status === "approved" ? (r.execution_result ? this._renderExecResult(r) : html`<div style="margin-top:var(--space-sm);font-size:var(--text-sm);color:var(--ok);">✓ 已通过 ${r.review_notes ? `— ${r.review_notes}` : ""}</div>`) : nothing}
                      ${r.status === "executed" ? this._renderExecResult(r) : nothing}
                      ${r.status === "rejected" ? html`<div style="margin-top:var(--space-sm);font-size:var(--text-sm);color:var(--danger);">✗ 已驳回 ${r.review_notes ? `— ${r.review_notes}` : ""}</div>` : nothing}
                    </div>
                  </div>
                  ${r.status === "pending" ? html`
                    <div class="card-exec-checkbox" @click=${(e: Event) => e.stopPropagation()}>
                      <input type="checkbox" id="exec-${r.id}" .checked=${execChecked} ?disabled=${!eligible}
                        @change=${() => { this.executeAfterApprove = { ...this.executeAfterApprove, [r.id]: !execChecked }; }}>
                      <label for="exec-${r.id}">审批后自动执行</label>
                      ${!eligible ? html`<span style="color:var(--muted);font-size:var(--text-xs);">（当前数据库类型不支持工作台写入，仅可审批或驳回）</span>` : nothing}
                    </div>
                    <div class="actions" @click=${(e: Event) => e.stopPropagation()}>
                      <button class="btn-primary btn-success" @click=${() => this._openBatchDialog([r.id], "approve")}>${execChecked ? "通过并执行" : "通过"}</button>
                      <button class="btn-danger-outline" @click=${() => this._openBatchDialog([r.id], "reject")}>驳回</button>
                    </div>` : nothing}
                </app-card>`;
            })}
            ${!this.agentApprovals.length && !this.requests.length ? html`<app-empty-state title="暂无待审批请求"></app-empty-state>` : nothing}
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
      ...this.requests.map((record) => ({ kind: "sql" as const, record })),
      ...this.agentApprovals.map((record) => ({ kind: "agent" as const, record })),
    ]
      .sort((a, b) => String(b.record.created_at).localeCompare(String(a.record.created_at)) || `${a.kind}:${a.record.id}`.localeCompare(`${b.kind}:${b.record.id}`, undefined, { numeric: true }))
      .filter((item) => (this.decisionFilter === "all" || approvalDecision(item.record.status) === this.decisionFilter)
        && (this.executionFilter === "all" || approvalExecution(item.record, item.kind === "agent") === this.executionFilter)
        && (!query || `${this.historySummary(item)} ${this.historyTarget(item)}`.toLocaleLowerCase().includes(query)));
  }

  private historySummary(item: HistoryItem): string {
    return item.kind === "sql" ? shortText(item.record.sql_text) || "SQL 审批" : shortText(item.record.tool_name);
  }

  private historyTarget(item: HistoryItem): string {
    if (item.kind === "sql") return `${item.record.instance_name || `实例 #${item.record.instance_id}`} / ${item.record.target_database || "默认数据库"}`;
    const resource = approvalValue(item.record.resource_json);
    const id = resource?.id ?? resource?.instanceId ?? resource?.serverId ?? resource?.networkDeviceId;
    return shortText(resource?.name || resource?.label || (resource?.type ? `${resource.type}${id != null ? ` #${id}` : ""}` : "未提供目标资源"));
  }

  private sqlEvidenceExecution(record: ApprovalRequest): ExecutionState {
    const state = approvalExecution(record);
    if (state !== "unconfirmed" || record.status !== "approved" || approvalValue(record.execution_result) != null) return state;
    const events = this.events.filter((e) => e?.request_id === record.id);
    if (events.some((e) => ["executed", "execution_failed", "reconciliation_required"].includes(e.event_type)
      || (["approved", "claimed"].includes(e.event_type) && approvalValue(e.event_data)?.execute_after_approve === true))) return state;
    return events.some((e) => e.event_type === "approved" && e.created_by === record.reviewed_by && approvalValue(e.event_data)?.execute_after_approve === false) ? "none" : state;
  }

  private executionBadge(item: HistoryItem, state = approvalExecution(item.record, item.kind === "agent")) {
    return html`<app-badge variant=${EXEC_VARIANTS[state]}>${executionLabels[state]}</app-badge>`;
  }

  private changeHistoryFilter(field: "historyQuery" | "decisionFilter" | "executionFilter", value: string) {
    this[field] = value;
    this.historyPage = 0;
    this.saveHistoryContext();
  }

  protected updated() {
    if (!this.isConnected || this.loading) return;
    const params = new URL(location.href).searchParams;
    const linked = params.get("auditApproval");
    if (!this.restoredLinkedApproval && !this.listError && linked && /^[1-9]\d*$/.test(linked) && Number.isSafeInteger(Number(linked))) {
      this.restoredLinkedApproval = true;
      this.linkedApprovalId = Number(linked);
      this.detailTrigger = this.renderRoot.querySelector(`[data-sql-approval-id="${linked}"]`);
      this.selectedRequest = this.requests.find((r) => r.id === this.linkedApprovalId) ?? null;
      this.view = "detail";
      if (this.filter !== "processed") { this.filter = "processed"; this.saveHistoryContext(); void this.loadRequests(); }
      void this._loadDetail(this.linkedApprovalId);
      return;
    }
    if (this.restoredActionPosition) return;
    const id = params.get("focusApproval");
    if (!id || !/^[1-9]\d{0,19}$/.test(id)) return;
    requestAnimationFrame(() => {
      if (!this.isConnected || this.loading || this.restoredActionPosition || new URL(location.href).searchParams.get("focusApproval") !== id) return;
      const link = this.renderRoot.querySelector<HTMLElement>(`#action-approval-${id}`);
      if (!link) return;
      this.restoredActionPosition = true;
      link.scrollIntoView({ block: "center" });
      link.focus({ preventScroll: true });
    });
  }

  private relatedAuditLink(record: ApprovalRequest) {
    if (!record.operation_id || !Number.isSafeInteger(record.instance_id) || record.instance_id <= 0 || !hasListPermission("audit:view")) return nothing;
    const query = new URLSearchParams({ view: "system", resource: `instance:${record.instance_id}`, approvalRequestId: String(record.id), operationId: record.operation_id });
    return html`<a class="btn" href=${`/audit?${query}`} @click=${() => {
      const origin = new URL(location.href);
      origin.searchParams.set("auditApproval", String(record.id));
      history.replaceState(history.state, "", origin);
      this.saveHistoryContext();
    }}>查看关联审计</a>`;
  }

  private renderHistory() {
    const items = this.historyItems();
    const pageSize = this.historyPageSize;
    const pages = Math.max(1, Math.ceil(items.length / pageSize));
    const hasFilter = Boolean(this.historyQuery.trim() || this.decisionFilter !== "all" || this.executionFilter !== "all");
    const rows = items.slice(this.historyPage * pageSize, this.historyPage * pageSize + pageSize).map((item) => {
      const decision = approvalDecision(item.record.status);
      return {
        createdAt: this.renderTime(item.record.created_at),
        summary: html`<div class="history-summary-cell"><span class="history-summary ${item.kind === "sql" ? "mono" : ""}" title=${this.historySummary(item)}>${this.historySummary(item)}</span><span class="kind-tag">${item.kind === "sql" ? "SQL" : "Agent"}</span></div>`,
        target: html`<span class="history-target" title=${this.historyTarget(item)}>${this.historyTarget(item)}</span>`,
        risk: this._riskBadge(item.record.risk_level || "unknown"),
        decision: html`<app-badge variant=${DECISION_VARIANTS[decision] || "muted"}>${this._statusLabel(decision)}</app-badge>`,
        execution: this.executionBadge(item),
        detail: html`<button type="button" class="btn-ghost center-detail-btn history-detail" data-sql-approval-id=${item.kind === "sql" ? String(item.record.id) : nothing} aria-label=${`查看证据：${this.historySummary(item)}`} @click=${(e: Event) => {
          if (item.kind === "sql") this.openDetail(item.record, e.currentTarget as HTMLElement);
          else { this.detailTrigger = e.currentTarget as HTMLElement; this.selectedAgent = item.record; }
        }}>查看证据</button>`,
      };
    });
    return html`
      <app-card class="center-card history-card" .compact=${true}>
        <div class="center-filters history-toolbar"><div class="center-filter-grid">
          <app-form-field class="filter-field--search" label="查找摘要或目标"><input type="search" placeholder="查找 SQL、工具或资源" .value=${this.historyQuery} @input=${(e: Event) => this.changeHistoryFilter("historyQuery", (e.target as HTMLInputElement).value)}></app-form-field>
          <app-form-field class="filter-field--select" label="审批结果"><select .value=${this.decisionFilter} @change=${(e: Event) => this.changeHistoryFilter("decisionFilter", (e.target as HTMLSelectElement).value)}>
            <option value="all">不限</option><option value="approved">已通过</option><option value="rejected">已驳回</option><option value="cancelled">已取消</option><option value="expired">已过期</option>
          </select></app-form-field>
          <app-form-field class="filter-field--select" label="执行结果"><select .value=${this.executionFilter} @change=${(e: Event) => this.changeHistoryFilter("executionFilter", (e.target as HTMLSelectElement).value)}>
            <option value="all" .selected=${this.executionFilter === "all"}>不限</option>${Object.entries(executionLabels).map(([v, l]) => html`<option value=${v} .selected=${this.executionFilter === v}>${l}</option>`)}
          </select></app-form-field>
          <div class="center-filter-actions">
            <button type="button" class="btn" ?disabled=${!hasFilter} @click=${this.resetHistoryFilters}>重置</button>
          </div>
        </div></div>
        <p class="center-notice-strip">仅筛选本次已读取记录：SQL 与 Agent 各最多 100 条，不代表全部历史。</p>
        ${this.listError ? html`<div class="center-error-wrap"><app-notice severity="error"><div class="center-error-row"><div role="alert">${this.listError}</div><button type="button" class="btn btn-sm btn-refresh" data-read-retry @click=${(e: Event) => retryReadWithFocus(this, e, () => this.loadRequests())}>重试</button></div></app-notice></div>` : html`
          <div class="center-table-scroll" role="region" aria-label="审批历史，可横向滚动" tabindex="0"><app-data-table .columns=${[
            { key: "createdAt", label: "提交时间", width: "164px" }, { key: "summary", label: "建议摘要" }, { key: "target", label: "目标资源", width: "180px" },
            { key: "risk", label: "风险", width: "84px" }, { key: "decision", label: "审批", width: "96px" },
            { key: "execution", label: "执行", width: "112px" }, { key: "detail", label: "详情", width: "96px", textAlign: "right" },
          ]} .rows=${rows} .loading=${this.loading} .dense=${true} .striped=${true}
            emptyMessage=${this.requests.length || this.agentApprovals.length ? "没有符合条件的审批记录" : "暂无已审批记录"}></app-data-table></div>
          <div class="center-pagination pagination" aria-live="polite">
            <span class="center-pagination-info" role="status">${this.loading ? "正在读取历史…" : `已读取 ${this.requests.length + this.agentApprovals.length} 条 · 筛选后 ${items.length} 条 · 每页 ${pageSize} 条`}</span>
            <div class="center-pagination-controls">
              <button class="btn btn-sm" type="button" ?disabled=${this.loading || this.historyPage === 0} @click=${() => { this.historyPage--; this.saveHistoryContext(); }}>上一页</button>
              <span class="center-pagination-page">第 ${this.historyPage + 1} / ${pages} 页</span>
              <button class="btn btn-sm" type="button" ?disabled=${this.loading || this.historyPage + 1 >= pages} @click=${() => { this.historyPage++; this.saveHistoryContext(); }}>下一页</button>
            </div>
          </div>
        `}
      </app-card>
    `;
  }

  private evidenceSection(title: string, value: unknown) {
    return html`<section class="evidence-section"><h3>${title}</h3><pre>${evidenceText(value)}</pre></section>`;
  }

  private renderEvidenceDialog() {
    const record = this.selectedAgent ?? this.selectedRequest;
    const approvalId = this.selectedRequest?.id ?? this.linkedApprovalId;
    if (!record && approvalId === null) return nothing;
    const item: HistoryItem | null = this.selectedAgent ? { kind: "agent", record: this.selectedAgent } : this.selectedRequest ? { kind: "sql", record: this.selectedRequest } : null;
    const state = item?.kind === "sql" ? this.sqlEvidenceExecution(item.record) : undefined;
    const execVal = item?.kind === "sql" ? approvalValue(item.record.execution_result) : null;
    const recVal = item?.kind === "sql" ? approvalValue(item.record.ai_recommendation) : null;
    const receiptFacts = [Number.isFinite(execVal?.rowCount) ? `影响 ${execVal.rowCount} 行` : "", Number.isFinite(execVal?.duration_ms) ? `耗时 ${execVal.duration_ms} ms` : ""].filter(Boolean).join(" · ");
    const execError = readableText(execVal?.error);
    return html`<app-dialog .open=${true} size="xl" title="审批与执行详情" @app-dialog-close=${this.backToList}>
      ${this.detailLoading ? html`<p role="status">正在读取完整证据…</p>` : this.detailError ? html`<div role="alert" class="error-box">${this.detailError}</div><button class="btn" @click=${() => approvalId !== null && this._loadDetail(approvalId)}>重试</button>` : record && item ? html`
        <p><strong>${this.historyTarget(item)}</strong> <span class="caption">· ${this.renderTime(record.created_at)}</span></p>
        <div class="evidence-meta"><span>审批</span><app-badge variant=${DECISION_VARIANTS[approvalDecision(record.status)] || "muted"}>${this._statusLabel(approvalDecision(record.status))}</app-badge><span>执行</span>${this.executionBadge(item, state)}${this._riskBadge(record.risk_level || "unknown")}</div>
        ${item.kind === "sql" && execVal?.executionState === "unknown" ? html`<p class="history-notice" role="status">后端执行结果未知：SQL 可能已提交。请勿重试；先核对持久化执行意图与目标数据库，完成对账。</p>` : nothing}
        ${item.kind === "sql" && execVal?.executionState !== "unknown" && (execVal?.auditStatus === "failed" || execVal?.reconciliationRequired)
          ? html`<p class="history-notice" role="status">审计写入或状态回写异常：已提交的结果已保留，请勿重复执行；请核对审批事件与审计记录完成对账。${readableText(execVal?.auditError) ? `（${readableText(execVal?.auditError)}）` : ""}</p>` : nothing}
        ${this.evidenceWarning ? html`<p class="history-notice" role="status">${this.evidenceWarning}</p>` : nothing}
        ${item.kind === "sql" ? html`
          <dl class="evidence-facts">
            <dt>审批备注</dt><dd>${readableText(item.record.review_notes) || "未填写"}</dd>
            <dt>AI 理由</dt><dd>${readableText(recVal?.reasoning) || "未提供理由"}</dd>
            ${receiptFacts ? html`<dt>执行回执</dt><dd>${receiptFacts}</dd>` : nothing}
            ${execError ? html`<dt>执行说明</dt><dd>${execError}</dd>` : nothing}
          </dl>
          ${this.relatedAuditLink(item.record)}
          ${this.renderOperationRetry(item.record)}
          ${this.evidenceSection("完整 SQL", item.record.sql_text)}
          <details><summary>原始审批与事件证据</summary>
            ${this.evidenceSection("完整 AI 分析", item.record.ai_recommendation)}
            ${this.evidenceSection("完整执行结果 / 错误", item.record.execution_result)}
            ${this.evidenceSection("审批原值", item.record)}${this.evidenceSection("审批事件", this.events)}
            ${item.record.operation_id ? this.evidenceSection("Operation 证据", { operation: this.operationDetail, events: this.operationEvents }) : nothing}
          </details>
        ` : html`
          <dl class="evidence-facts">
            <dt>审批记录</dt><dd>Agent #${item.record.id}</dd><dt>工具</dt><dd>${item.record.tool_name}</dd>
            <dt>申请人</dt><dd>${item.record.requester_id ?? "未提供"}</dd><dt>授权使用次数</dt><dd>${item.record.used_count ?? "未提供"}</dd>
            <dt>关联 Operation</dt><dd>未提供</dd>
          </dl>
          ${this.filter === "pending" ? this.evidenceSection("脱敏参数", approvalValue(item.record.args_redacted) || "未提供脱敏参数") : nothing}
          ${this.filter === "processed" ? html`<details><summary>原始审批证据</summary>${this.evidenceSection("审批原值（参数已脱敏）", item.record)}</details>` : nothing}
        `}
      ` : nothing}
      <button slot="footer" class="btn" @click=${this.backToList}>关闭</button>
    </app-dialog>`;
  }

  private renderDetail() {
    const r = this.selectedRequest;
    if (!r) return this.renderList();
    return html`
      <div class="detail-header"><button class="btn-ghost back-link" @click=${this.backToList}>← 返回列表</button><h2 class="detail-title">审批详情</h2></div>
      ${this.detailLoading ? html`<div class="loading">加载中...</div>`
        : this.detailError ? html`<div class="detail-error"><div>${this.detailError}</div><button class="btn" @click=${() => this._loadDetail(r.id)}>重试</button></div>` : html`
        ${this.evidenceWarning ? html`<div class="history-notice" role="status">${this.evidenceWarning}</div>` : nothing}
        <div class="detail-split">
          <app-card class="detail-sql-panel" compact><div id="cm-container-${r.id}" style="height:100%;min-height:300px;"></div></app-card>
          <div class="detail-sidebar">
            <app-card>
              <span slot="header">基本信息</span>
              <div class="meta-row"><span class="meta-label">实例名称</span><span class="meta-value">${r.instance_name || String(r.instance_id)}</span></div>
              <div class="meta-row"><span class="meta-label">目标数据库</span><span class="meta-value">${r.target_database || "默认数据库"}</span></div>
              <div class="meta-row"><span class="meta-label">提交人</span><span class="meta-value">${(r as any).submitted_by || "-"}</span></div>
              <div class="meta-row"><span class="meta-label">提交时间</span><span class="meta-value">${new Date(r.created_at).toLocaleString("zh-CN")}</span></div>
              <div class="meta-row"><span class="meta-label">风险等级</span><span class="meta-value">${this._riskBadge(r.risk_level)}</span></div>
              <div class="meta-row"><span class="meta-label">当前状态</span><span class="meta-value">${this._statusLabel(r.status)}</span></div>
              ${r.operation_id ? html`<div class="meta-row"><span class="meta-label">Operation</span><span class="meta-value">${this.operationState ?? "加载中"}</span></div>` : nothing}
              ${r.operation_id && ["queued", "waiting_approval", "claimed"].includes(this.operationState ?? "") ? html`<div class="actions"><button class="btn-danger-outline" @click=${this._cancelOperation}>取消 Operation</button></div>` : nothing}
              ${this.renderOperationRetry(r)}
              ${r.ai_recommendation ? html`
                <div class="meta-row"><span class="meta-label">AI 分析</span><span class="meta-value"><span class="ai-badge">AI: ${aiRecLabel(r.ai_recommendation)}</span></span></div>
                ${approvalValue(r.ai_recommendation)?.reasoning ? html`<div class="meta-row"><span class="meta-label">AI 理由</span><span class="meta-value" style="font-size:var(--text-sm);color:var(--muted);">${approvalValue(r.ai_recommendation)?.reasoning}</span></div>` : nothing}
              ` : nothing}
            </app-card>
            ${r.operation_id ? html`<app-card><span slot="header">Operation 时间线</span><div class="timeline-list">
              ${this.operationEvents.map((ev, i) => html`<div class="timeline-node" style="animation-delay:${i * 50}ms"><div class="timeline-dot timeline-dot--${ev.toState}"></div><div class="timeline-content"><div class="timeline-event-name">${ev.reasonCode}</div><div class="timeline-timestamp">${new Date(ev.createdAt).toLocaleString("zh-CN")}</div></div></div>`)}
            </div></app-card>` : nothing}
            <app-card><span slot="header">审批历程</span><div class="timeline-list">
              ${!this.events.length ? html`<div style="color:var(--muted);font-size:13px;padding:var(--space-sm) 0;">暂无事件记录</div>` : this.events.map((ev, i) => html`
                <div class="timeline-node" style="animation-delay:${i * 50}ms">
                  <div class="timeline-dot timeline-dot--${ev.event_type}"></div>
                  <div class="timeline-content">
                    <div class="timeline-event-name">${EVENT_LABELS[ev.event_type] || ev.event_type}</div>
                    <div class="timeline-timestamp">${new Date(ev.created_at).toLocaleString("zh-CN")}</div>
                    ${ev.event_data ? html`<div class="timeline-detail" @click=${(e: Event) => e.stopPropagation()}>${this._eventDetail(ev)}</div>` : nothing}
                  </div>
                </div>`)}
            </div></app-card>
          </div>
        </div>
      `}
    `;
  }

  private _renderBatchDialog() {
    if (!this.batchDialogOpen) return nothing;
    if (this.batchUnknown) {
      return html`<app-dialog .open=${true} .closeOnOverlay=${false} size="md" title="审批结果待确认" @app-dialog-close=${this._closeBatchDialog}>
        <p role="alert">审批结果待确认。关闭后将重新读取待审批列表，请核对原请求的状态。</p>
        <button slot="footer" class="btn" @click=${this._closeBatchDialog}>关闭并重新读取</button>
      </app-dialog>`;
    }
    if (this.batchResults.length) {
      return html`<app-dialog .open=${true} .closeOnOverlay=${false} size="md" title="批量审批结果" @app-dialog-close=${this._closeBatchDialog}>
        <div role="status"><ul>${this.batchResults.map((item) => {
          const exec = approvalValue(item.execution_result);
          const isUnknown = exec?.executionState === "unknown";
          const auditFailed = item.auditStatus === "failed" || exec?.auditStatus === "failed" || (!isUnknown && exec?.reconciliationRequired === true);
          const auditDetail = readableText(item.auditError ?? exec?.auditError);
          const errDetail = formatBatchItemError(item.error ?? (typeof exec?.error === "string" ? exec.error : undefined));
          const summary = isUnknown ? `执行结果未知（SQL 可能已提交，请勿重试，请核对目标库与持久化意图）${errDetail ? ` · ${errDetail}` : ""}`
            : auditFailed ? `${item.success ? "已完成（审计写入失败，需人工对账，请勿重试）" : "未完成（审计写入失败，需人工对账）"}${auditDetail ? ` · ${auditDetail}` : ""}${!item.success && errDetail ? ` · ${errDetail}` : ""}`
            : item.success ? `已完成${Number.isFinite(exec?.rowCount) ? ` · 影响 ${exec.rowCount} 行` : ""}`
            : `未完成${errDetail ? ` · ${errDetail}` : ""}`;
          return html`<li>#${item.id} · ${summary}</li>`;
        })}</ul></div>
        <button slot="footer" class="btn" @click=${this._closeBatchDialog}>关闭</button>
      </app-dialog>`;
    }
    const total = this.batchIds.length;
    const execCount = this.batchAction === "approve" ? this.batchSqlItems.filter((i) => i.executionEligible && i.executeAfterApprove).length : 0;
    const title = this.batchAction === "reject" ? (total === 1 ? "确认驳回" : "批量驳回")
      : total === 1 ? (execCount === 1 ? "确认通过并执行" : "确认通过（仅审批）")
      : execCount === 0 ? "批量通过（仅审批）" : execCount === total ? "批量通过并执行" : "批量通过";
    const confirmLabel = this.batchAction === "reject" ? "确认驳回" : execCount === 0 ? "确认通过（仅审批）" : execCount === total ? "确认通过并执行" : `确认通过（含 ${execCount} 项执行）`;
    return html`<app-dialog .open=${true} .closable=${!this.batchLoading} .closeOnOverlay=${false} size="md" title=${title} @app-dialog-close=${this._closeBatchDialog}>
      <div style="margin-bottom:var(--space-sm);font-size:var(--text-md);color:var(--text);">
        ${this.batchAction === "approve" ? html`共 <strong>${total}</strong> 项 SQL 申请：仅审批 <strong>${total - execCount}</strong> 项，审批并执行 <strong>${execCount}</strong> 项。` : html`确认驳回以下 <strong>${total}</strong> 项 SQL 申请？`}
      </div>
      ${this.batchSqlItems.length ? html`<ul class="batch-list">${this.batchSqlItems.map((item) => html`
        <li>
          <strong>#${item.id}</strong> · ${item.target} · <span>${this.batchAction === "reject" ? "驳回" : item.executeAfterApprove ? "审批并执行" : "仅审批不执行"}</span>
          ${this.batchAction === "approve" ? html`<label style="margin-left:var(--space-sm);font-size:var(--text-xs);color:var(--muted);display:inline-flex;align-items:center;gap:4px;cursor:${item.executionEligible ? "pointer" : "not-allowed"};">
            <input type="checkbox" aria-label=${`审批 #${item.id} 后自动执行`} .checked=${item.executionEligible && item.executeAfterApprove} ?disabled=${this.batchLoading || !item.executionEligible} @change=${() => this._toggleBatchItemExecute(item.id)}>
            ${item.executionEligible ? "审批后自动执行" : "不支持工作台写入"}
          </label>` : nothing}
          <div style="color:var(--muted);font-family:var(--mono);font-size:var(--text-xs);margin-top:2px;">${item.sqlSummary}</div>
        </li>`)}</ul>` : nothing}
      ${this.batchError ? html`<div class="error-box" role="alert">${this.batchError}</div>` : nothing}
      <textarea aria-label="审批备注" class="batch-note" placeholder="审批备注（可选）" .value=${this.batchNote} @input=${(e: Event) => { this.batchNote = (e.target as HTMLTextAreaElement).value; }}></textarea>
      <div slot="footer">
        <button class="btn" @click=${this._closeBatchDialog} ?disabled=${this.batchLoading}>取消</button>
        <button class="btn-primary ${this.batchAction === "approve" ? "btn-success" : "btn-danger"}" aria-busy=${this.batchLoading} @click=${this._confirmBatch} ?disabled=${this.batchLoading}>${this.batchLoading ? "处理中..." : confirmLabel}</button>
      </div>
    </app-dialog>`;
  }

  private _renderAgentBatchDialog() {
    if (!this.agentBatchDialogOpen) return nothing;
    if (this.agentBatchUnknown) {
      return html`<app-dialog .open=${true} .closeOnOverlay=${false} size="md" title="Agent 批量审批结果待确认" @app-dialog-close=${this.closeAgentBatchDialog}>
        <p role="alert">回执未送达，无法确认批次是否已提交。请勿重复盲目提交，关闭后将重新读取待审批列表，请逐项核对以下原批次申请：</p>
        <ul class="batch-list">${this.agentBatchItems.map((i) => html`<li>#${i.id} · ${i.toolName} · ${i.target}</li>`)}</ul>
        <button slot="footer" class="btn" @click=${this.closeAgentBatchDialog}>关闭并重新读取</button>
      </app-dialog>`;
    }
    if (this.agentBatchResults.length) {
      const ok = this.agentBatchResults.filter((i) => i.success).length;
      const fail = this.agentBatchResults.length - ok;
      return html`<app-dialog .open=${true} .closeOnOverlay=${false} size="md" title="Agent 批量审批结果" @app-dialog-close=${this.closeAgentBatchDialog}>
        <div role="status">
          <p style="margin:0 0 var(--space-sm) 0;">工具 <strong>${this.agentBatchToolName}</strong>：已通过 ${ok} 项${fail > 0 ? `，未通过 ${fail} 项` : ""}。</p>
          <ul class="batch-list">${this.agentBatchResults.map((i) => html`<li>#${i.id} · ${i.success ? "已通过" : "未处理"}${!i.success && i.reasonCode ? `（${i.reasonCode === "AGENT_APPROVAL_NOT_PENDING" ? "已不再处于待审批状态或已过期" : i.reasonCode}）` : ""}</li>`)}</ul>
        </div>
        <button slot="footer" class="btn" @click=${this.closeAgentBatchDialog}>关闭</button>
      </app-dialog>`;
    }
    return html`<app-dialog .open=${true} .closable=${!this.agentBatchLoading} .closeOnOverlay=${false} size="md" title="确认批量通过 Agent 申请" @app-dialog-close=${this.closeAgentBatchDialog}>
      <div style="margin-bottom:var(--space-sm);font-size:var(--text-md);color:var(--text);">将仅对以下 <strong>${this.agentBatchItems.length}</strong> 项 <strong>${this.agentBatchToolName}</strong> 待审批申请执行一次性通过（审批期间新增的同类申请不会被包含）：</div>
      <ul class="batch-list">${this.agentBatchItems.map((i) => html`<li><strong>#${i.id}</strong> · 目标 ${i.target} · 申请人 ${i.requester} · 风险 ${i.riskLevel}</li>`)}</ul>
      ${this.agentBatchError ? html`<div class="error-box" role="alert">${this.agentBatchError}</div>` : nothing}
      <div slot="footer">
        <button class="btn" @click=${this.closeAgentBatchDialog} ?disabled=${this.agentBatchLoading}>取消</button>
        <button class="btn-primary btn-success agent-batch-confirm" aria-busy=${this.agentBatchLoading} @click=${this.confirmAgentBatchReview} ?disabled=${this.agentBatchLoading}>${this.agentBatchLoading ? "处理中..." : `确认通过这 ${this.agentBatchItems.length} 项`}</button>
      </div>
    </app-dialog>`;
  }
}
