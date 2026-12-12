import { CronRunTracker } from "../controllers/cron-run-tracker.js";
import { sharedFieldStyles } from "../../styles/shared-field-styles.ts";
import { sharedSkeletonStyles } from "../../styles/shared-skeleton-styles.js";
import { retryReadWithFocus } from '../controllers/retry-read-focus.js';
/**
 * Cron 任务管理页面
 * 管理定时采集和分析任务的启用/停用、表达式编辑、手动触发和运行日志查看
 */
import { LitElement, html, css, nothing } from "lit";
import { readCachedPermissions } from "../permissions.js";
import { hasSlidePermission } from "../app-settings.js";
import { sharedBtnStyles } from '../../styles/shared-btn-styles.ts';
import { customElement, state } from "lit/decorators.js";
import "../components/app-dialog.js";
import "../components/app-card.js";
import "../components/app-badge.js";
import "../components/app-toggle.js";
import "../components/app-empty-state.js";
import "../components/app-notice.js";
import { authFetch } from "../../../api/index.js";
import { showToast } from "../components/app-toast-container.js";
import "../components/script-editor.js";

interface CronJobConfig {
  id: number;
  name: string;
  task_description: string;
  cron_expr: string;
  enabled: boolean;
  timezone: string;
  description: string | null;
  last_run_at: string | null;
  next_run_at: string | null;
  last_result: string | null;
  timeout_seconds: number;
  task_type?: "script" | "agent";
  script_id?: number | null;
  script_binding?: {
    content?: string;
    scriptId?: number;
    targetInstanceId?: number | null;
    targetDatabase?: string;
  } | string | null;
  target_instance_id?: number | null;
  target_database?: string | null;
  retired?: boolean;
  retired_reason?: string | null;
}

interface CronJobLog {
  id: number;
  run_id?: string | null;
  job_id: number;
  started_at: string;
  finished_at: string | null;
  status: string;
  result_summary: string | null;
  result: string | null;
  structured_result: Record<string, unknown> | null;
  error_message: string | null;
  duration_ms: number | null;
  stop_reason: string | null;
  error_trace: string | null;
  tools_used: string[] | null;
  tool_events: any[] | null;
  usage: Record<string, number> | null;
  execution_authority?: { triggered_by?: number | null } | null;
}

interface CronCancellationReceipt {
  runId: string;
  triggeredBy: number | null;
  startedAt: string | null;
  runnerFinishedAt: string | null;
  errorCode: string | null;
}

interface CronScript {
  id: number;
  name: string;
  description: string | null;
  script_type: string;
  content: string;
  target_db_type: string;
}

const CRON_PRESETS = [
  { label: "每分钟", value: "* * * * *" },
  { label: "每5分钟", value: "*/5 * * * *" },
  { label: "每小时", value: "0 * * * *" },
  { label: "每天（午夜）", value: "0 0 * * *" },
  { label: "每天（08:00）", value: "0 8 * * *" },
];

function extractBoundScriptContent(binding: CronJobConfig["script_binding"]): string | null {
  if (!binding) return null;
  try {
    const parsed = typeof binding === "string" ? JSON.parse(binding) : binding;
    return typeof parsed?.content === "string" ? parsed.content : null;
  } catch {
    return null;
  }
}

function formatRelativeTime(isoStr: string | null): string {
  if (!isoStr) return "—";
  const now = Date.now();
  const date = new Date(isoStr).getTime();
  const diffMs = date - now;
  const absDiff = Math.abs(diffMs);
  const seconds = Math.floor(absDiff / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (diffMs > 0) {
    if (days > 0) return `${days} 天后`;
    if (hours > 0) return `${hours} 小时后`;
    if (minutes > 0) return `${minutes} 分钟后`;
    return `${seconds} 秒后`;
  }
  if (days > 0) return `${days} 天前`;
  if (hours > 0) return `${hours} 小时前`;
  if (minutes > 0) return `${minutes} 分钟前`;
  return `${seconds} 秒前`;
}

function formatDuration(start: string, end: string | null): string {
  if (!end) return "运行中";
  const diffMs = new Date(end).getTime() - new Date(start).getTime();
  const seconds = Math.floor(diffMs / 1000);
  if (seconds >= 60) {
    const m = Math.floor(seconds / 60);
    return `${m}m ${seconds % 60}s`;
  }
  return `${seconds}s`;
}

function formatDateTime(isoStr: string): string {
  const d = new Date(isoStr);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

const DEFAULT_CRON_TIMEZONE = "Asia/Shanghai";
const COMMON_CRON_TIMEZONES = [
  "Asia/Shanghai",
  "UTC",
  "Asia/Tokyo",
  "Asia/Singapore",
  "Europe/London",
  "America/New_York",
  "America/Los_Angeles",
];

function effectiveTimezone(timezone?: string | null): string {
  return typeof timezone === "string" && timezone.trim() ? timezone.trim() : DEFAULT_CRON_TIMEZONE;
}

function formatCronSummary(expr: string, timezone?: string | null): string {
  const tz = effectiveTimezone(timezone);
  const parts = expr.trim().split(/\s+/);
  if (parts.length === 5) {
    const [min, hour, dom, mon, dow] = parts;
    const pad = (v: string) => v.padStart(2, "0");
    if (/^\d+$/.test(min) && /^\d+$/.test(hour) && dom === "*" && mon === "*" && dow === "*") {
      return `每天 ${pad(hour)}:${pad(min)} ${tz}`;
    }
    if (min === "0" && hour === "*" && dom === "*" && mon === "*" && dow === "*") {
      return `每小时整点 ${tz}`;
    }
    if (/^\*\/(\d+)$/.test(min) && hour === "*" && dom === "*" && mon === "*" && dow === "*") {
      return `每 ${min.slice(2)} 分钟 ${tz}`;
    }
    if (/^\d+$/.test(min) && /^\d+$/.test(hour) && dom === "*" && mon === "*" && /^[0-7]$/.test(dow)) {
      const weekMap: Record<string, string> = { "0": "日", "1": "一", "2": "二", "3": "三", "4": "四", "5": "五", "6": "六", "7": "日" };
      return `每周${weekMap[dow]} ${pad(hour)}:${pad(min)} ${tz}`;
    }
    if (/^\d+$/.test(min) && /^\d+$/.test(hour) && /^\d+$/.test(dom) && mon === "*" && dow === "*") {
      return `每月 ${dom} 日 ${pad(hour)}:${pad(min)} ${tz}`;
    }
  }
  return `${expr} · ${tz}`;
}

function formatAbsoluteTimeInTimezone(isoStr: string | null, timezone?: string | null): string {
  if (!isoStr) return "";
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return "";
  const tz = effectiveTimezone(timezone);
  try {
    const formatted = new Intl.DateTimeFormat("sv-SE", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(d);
    return `${formatted} ${tz}`;
  } catch {
    return `${formatDateTime(isoStr)} ${tz}`;
  }
}

type BadgeVariant = "ok" | "danger" | "warn" | "muted";
const STATUS_VARIANT: Record<string, BadgeVariant> = {
  queued: "muted", unknown: "warn", unconfirmed: "warn", cancelled: "warn", failed: "danger",
  success: "ok",
  error: "danger",
  skipped: "warn",
  running: "muted",
  partial: "warn",
  timeout: "danger",
};
const STATUS_LABEL: Record<string, string> = {
  queued: "排队中", unknown: "结果未知", unconfirmed: "状态待确认", cancelled: "已取消", failed: "失败",
  success: "成功",
  error: "失败",
  skipped: "跳过",
  running: "运行中",
  partial: "部分",
  timeout: "超时",
  na: "未执行",
};

@customElement("cron-jobs-settings")
export class CronJobsSettings extends LitElement {
  @state() private jobs: CronJobConfig[] = [];
  @state() private loading = true;
  @state() private error: string | null = null;

  @state() private showCreateDialog = false;
  @state() private editingJob: CronJobConfig | null = null;
  @state() private formName = "";
  @state() private formDescription = "";
  @state() private formTaskDescription = "";
  @state() private formCronExpr = "";
  @state() private formTimezone = DEFAULT_CRON_TIMEZONE;
  @state() private formEnabled = true;
  @state() private formSaving = false;
  @state() private formError: string | null = null;

  @state() private deleteConfirmJob: CronJobConfig | null = null;
  @state() private deleteConfirmOpen = false;
  @state() private deleteDeleting = false;

  @state() private logViewerJob: CronJobConfig | null = null;
  @state() private viewerLogs: CronJobLog[] = [];
  @state() private viewerCancellations: CronCancellationReceipt[] = [];
  @state() private viewerLoading = false;
  @state() private viewerError: string | null = null;
  private viewerRead?: AbortController;

  @state() private triggerDialogOpen = false;
  @state() private triggerJobId: number | null = null;
  @state() private triggerJobName: string | null = null;
  @state() private triggerError: string | null = null;
  @state() private triggerRunning = false;

  private runTracker = new CronRunTracker(() => this.requestUpdate());
  private _refreshInterval: ReturnType<typeof setInterval> | null = null;
  private jobsGeneration = 0;

  @state() private formTaskType: "agent" | "script" = "agent";
  @state() private formScriptId: number | null = null;
  @state() private scripts: CronScript[] = [];
  @state() private scriptEditorContent = "";
  @state() private scriptEditorDbType = "mysql";
  @state() private scriptLoading = false;
  @state() private scriptLoadError: string | null = null;

  @state() private filterMode: "all" | "script" | "agent" = "all";

  @state() private permissions = readCachedPermissions();
  private formGeneration = 0;
  private scriptBaselineContent = "";
  private scriptBaselineDbType = "mysql";
  private scriptFetchController: AbortController | null = null;
  private readonly permissionsChanged = () => {
    this.permissions = readCachedPermissions();
    if (!this.canManage) {
      this.closeFormDialog();
      this.closeTriggerDialog();
      this.closeDeleteConfirm();
    }
    if (!hasSlidePermission(this.permissions, "cron:view")) this.closeLogViewer();
  };
  private readonly sessionExpired = () => {
    this.permissions = new Set<string>();
    this.closeFormDialog();
    this.closeTriggerDialog();
    this.closeDeleteConfirm();
    this.closeLogViewer();
  };
  private get canManage() { return hasSlidePermission(this.permissions, "cron:manage"); }

  private get filteredJobs(): CronJobConfig[] {
    if (this.filterMode === "all") return this.jobs;
    return this.jobs.filter(j => (j.task_type === "script" ? "script" : "agent") === this.filterMode);
  }

  static styles = [sharedFieldStyles, sharedBtnStyles, sharedSkeletonStyles, css`
    :host { display: block; }
    .page-header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 24px; }
    .page-header h1 { font-size: 22px; font-weight: 700; margin: 0 0 4px; color: var(--text-strong); }
    .page-header p { font-size: 13px; color: var(--muted); margin: 0; }
    .skeleton-block { min-height: 8rem; }
    .filter-empty { text-align: center; padding-bottom: var(--space-xl); }

    .table-scroll { max-width: 100%; overflow-x: auto; }
    .table-scroll:focus-visible { outline: 2px solid var(--ring); outline-offset: -2px; }
    .jobs-table { width: 100%; min-width: 72rem; border-collapse: collapse; table-layout: fixed; }
    .jobs-table th {
      padding: var(--space-sm);
      border-bottom: 2px solid var(--border);
      color: var(--muted-strong);
      font-size: var(--text-sm);
      font-weight: 600;
      text-align: left;
    }
    .jobs-table td { padding: var(--space-sm); border-bottom: 1px solid var(--border); }
    .jobs-table tbody tr:last-child td { border-bottom: 0; }
    .jobs-table tbody tr:hover { background: var(--bg-hover); }
    .jobs-table .cell-index { width: 2rem; text-align: center; }
    th.cell-mode { width: 4rem; }
    th.cell-name { width: 18%; }
    th.cell-expr { width: 7rem; }
    th.cell-next, th.cell-last { width: 6rem; }
    th.cell-result { width: 9rem; }
    th.cell-actions { width: 11rem; }
    .cell-index { font-size: var(--text-xs); color: var(--muted); }
    .row-actions { display: flex; align-items: center; gap: var(--space-sm); }
    .run-summary { display: block; margin-top: var(--space-xs); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--muted); }
    .job-name { display: block; max-width: 100%; font-weight: 600; text-align: left; white-space: normal; overflow-wrap: anywhere; }
    .job-name:focus-visible { outline-offset: 0; }
    .job-name:hover { color: var(--accent-text); }
    .job-name--disabled { color: var(--muted); }
    .job-desc { display: block; font-size: 12px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .cron-text { display: block; font-family: var(--mono, monospace); font-size: var(--text-xs); color: var(--text); overflow-wrap: anywhere; }
    .relative-time { font-size: 11px; color: var(--muted); white-space: nowrap; }



    .log-dialog { background: var(--card); border: 1px solid var(--border); border-radius: var(--radius); width: 900px; max-width: 95vw; max-height: 85vh; overflow-y: auto; box-shadow: var(--shadow-lg); animation: dialog-in 0.2s ease; display: flex; flex-direction: column; }
    .log-dialog-body { padding: 16px 20px 20px; overflow-y: auto; flex: 1; }
    .log-entry { background: var(--bg); border: 1px solid var(--border); border-radius: var(--radius-sm); padding: 14px; margin-bottom: 12px; }
    .log-entry:last-child { margin-bottom: 0; }
    .log-entry__header { display: flex; align-items: center; gap: 10px; margin-bottom: 10px; }
    .log-entry__time { font-size: 12px; color: var(--muted); flex: 1; }
    .log-entry__duration { font-size: 12px; color: var(--muted); font-family: var(--mono, monospace); }
    .log-entry__error { font-size: 12px; color: var(--danger); background: var(--danger-subtle); padding: 8px 10px; border-radius: var(--radius-sm); margin-bottom: 8px; white-space: pre-wrap; word-break: break-word; }
    .log-entry__result { font-size: 12px; color: var(--text); background: var(--bg-elevated); padding: 10px 12px; border-radius: var(--radius-sm); margin: 0; white-space: pre-wrap; word-break: break-word; max-height: 400px; overflow-y: auto; font-family: var(--font-body); line-height: 1.6; }
    .log-entry__summary { font-size: 13px; color: var(--text); line-height: 1.5; }
    .log-empty { text-align: center; padding: 40px 20px; color: var(--muted); font-size: 13px; }

    .sr-card { margin-bottom: 8px; }
    .sr-stats { display: flex; gap: 10px; margin-bottom: 10px; }
    .sr-stat { flex: 1; text-align: center; padding: 8px 4px; background: var(--bg-elevated); border-radius: var(--radius-sm); }
    .sr-stat.ok { background: var(--ok-subtle); }
    .sr-stat.warn { background: var(--warn-subtle); }
    .sr-stat.danger { background: var(--danger-subtle); }
    .sr-stat-value { display: block; font-size: 18px; font-weight: 700; color: var(--text-strong); }
    .sr-stat.ok .sr-stat-value { color: var(--ok); }
    .sr-stat.warn .sr-stat-value { color: var(--warn); }
    .sr-stat.danger .sr-stat-value { color: var(--danger); }
    .sr-stat-label { display: block; font-size: 10px; color: var(--muted); margin-top: 2px; text-transform: uppercase; letter-spacing: 0.04em; }
    .sr-failures { border-top: 1px solid var(--border); padding-top: 8px; }
    .sr-failures-title { font-size: 11px; font-weight: 600; color: var(--muted); text-transform: uppercase; display: block; margin-bottom: 6px; }
    .sr-failure-item { display: flex; align-items: center; gap: 8px; padding: 3px 0; font-size: 12px; }
    .sr-failure-instance { font-weight: 500; color: var(--text); min-width: 100px; }
    .sr-failure-reason { color: var(--muted); }

    /* Tool execution trace */
    .tool-trace { border-top: 1px solid var(--border); margin-top: 10px; padding-top: 10px; }
    .tool-trace__header { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; }
    .tool-trace__title { font-size: 11px; font-weight: 600; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
    .tool-trace__count { font-size: 11px; color: var(--muted); }
    .tool-trace__usage { font-size: 11px; color: var(--muted); font-family: var(--mono, monospace); margin-left: auto; }
    .tool-trace__list { display: flex; flex-direction: column; gap: 4px; }
    .tool-trace__item { display: flex; align-items: center; gap: 8px; padding: 4px 8px; background: var(--bg-elevated); border-radius: var(--radius-sm); font-size: 12px; }
    .tool-trace__item--error { background: var(--danger-subtle, rgba(220,38,38,0.08)); }
    .tool-trace__index { font-size: 10px; color: var(--muted); font-family: var(--mono, monospace); min-width: 18px; text-align: right; }
    .tool-trace__name { font-weight: 500; color: var(--text); font-family: var(--mono, monospace); }
    .tool-trace__args { color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; font-family: var(--mono, monospace); font-size: 11px; }
    .tool-trace__error-tag { font-size: 10px; color: var(--danger); background: var(--danger-subtle, rgba(220,38,38,0.12)); padding: 1px 6px; border-radius: var(--radius-sm); font-weight: 600; }

    .form-group { display: flex; flex-direction: column; gap: 4px; }
    .form-label { font-size: var(--text-sm); font-weight: 600; color: var(--text); }
    .form-input { width: 100%; padding: var(--space-sm) var(--space-md); font-size: var(--text-base); font-family: inherit; color: var(--text); background: var(--card); border: 1px solid var(--border); border-radius: var(--radius-sm); outline: none; box-sizing: border-box; transition: border-color 0.15s; }
    .form-input:focus { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-subtle); }
    .form-input::placeholder { color: var(--muted); }
    .form-textarea { min-height: 80px; line-height: 1.5; resize: vertical; max-height: 240px; }
    .form-mono { font-family: var(--mono, monospace); font-size: var(--text-sm); }
    .form-hint { font-size: var(--text-xs); color: var(--muted); }
    .cron-presets { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 4px; }
    .cron-preset-chip { display: inline-flex; align-items: center; gap: 4px; padding: 3px 10px; font-size: 11px; font-family: inherit; color: var(--muted); background: var(--bg); border: 1px solid var(--border); border-radius: var(--radius-sm); cursor: pointer; transition: all 0.15s; }
    .cron-preset-chip:hover { color: var(--text); border-color: var(--accent); }
    .cron-preset-chip.active { color: var(--accent-solid-foreground); background: var(--accent-solid); border-color: var(--accent); }
    .cron-preset-expr { font-family: var(--mono, monospace); font-size: 10px; opacity: 1; }


  `];

  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener("slide-permissions-loaded", this.permissionsChanged);
    window.addEventListener("slide-session-expired", this.sessionExpired);
    this.runTracker.start();
    this.loadCronJobs();
    this._refreshInterval = setInterval(() => this.refreshCronJobs(), 15000);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    window.removeEventListener("slide-permissions-loaded", this.permissionsChanged);
    window.removeEventListener("slide-session-expired", this.sessionExpired);
    this.jobsGeneration++;
    this.formGeneration++;
    this.abortScriptFetch();
    this.closeLogViewer();
    this.runTracker.stop();
    if (this._refreshInterval) {
      clearInterval(this._refreshInterval);
      this._refreshInterval = null;
    }
  }

  private async loadCronJobs() {
    const generation = ++this.jobsGeneration;
    this.loading = true;
    this.error = null;
    try {
      const jobs = await this.fetchCronJobs();
      if (generation === this.jobsGeneration) this.jobs = jobs;
    } catch (error) {
      if (generation === this.jobsGeneration) {
        this.error = error instanceof Error ? error.message : "请稍后重试";
      }
    } finally {
      if (generation === this.jobsGeneration) this.loading = false;
    }
  }

  private async fetchCronJobs(refreshAccess = true): Promise<CronJobConfig[]> {
    const res = await authFetch("/api/cron/jobs", refreshAccess ? undefined : { refreshAccess: false });
    if (!res.ok) throw new Error(res.status === 403 ? "当前用户没有定时任务查看权限" : `HTTP ${res.status}`);
    const jobs = await res.json().catch(() => undefined);
    if (!Array.isArray(jobs)) throw new Error("定时任务列表响应无效");
    return jobs;
  }

  /** 静默刷新，不触发 loading 闪屏 */
  private async refreshCronJobs() {
    if (this.loading || this.error) return;
    const generation = ++this.jobsGeneration;
    try {
      const jobs = await this.fetchCronJobs(false);
      if (generation === this.jobsGeneration) this.jobs = jobs;
    } catch {
      // 静默失败，下次刷新重试
    }
  }

  private retiredReasonText(job: CronJobConfig): string {
    if (job.retired_reason === "SLIDE_MONITORING_CUTOVER") {
      return "已由 HertzBeat 接管，该旧采集定时任务已退役";
    }
    if (job.retired_reason === "DATABASE_INVESTIGATION_ONLY") {
      return "纳管实例直连 SQL 定时脚本已下线，仅保留历史执行记录";
    }
    return "该定时任务已退役";
  }

  private async toggleJob(job: CronJobConfig) {
    if (!this.canManage || job.retired) return;
    const newEnabled = !job.enabled;
    const prevEnabled = job.enabled;
    job.enabled = newEnabled;
    this.jobs = [...this.jobs];
    this.requestUpdate();
    try {
      const res = await authFetch(`/api/cron/jobs/${job.id}/toggle`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: newEnabled }),
      });
      if (!res.ok) throw new Error("更新失败");
    } catch (e: any) {
      job.enabled = prevEnabled;
      this.jobs = [...this.jobs];
      this.requestUpdate();
      showToast("更新任务状态失败", "error");
    }
  }

  private abortScriptFetch() {
    this.scriptFetchController?.abort();
    this.scriptFetchController = null;
  }

  private async openCreateDialog() {
    if (!this.canManage) return;
    this.abortScriptFetch();
    this.formGeneration++;
    this.formName = "";
    this.formDescription = "";
    this.formTaskDescription = "";
    this.formCronExpr = "0 * * * *";
    this.formTimezone = DEFAULT_CRON_TIMEZONE;
    this.formEnabled = true;
    this.formSaving = false;
    this.formError = null;
    this.editingJob = null;
    this.formTaskType = "agent";
    this.formScriptId = null;
    this.scriptEditorContent = "";
    this.scriptEditorDbType = "mysql";
    this.scriptBaselineContent = "";
    this.scriptBaselineDbType = "mysql";
    this.scriptLoading = false;
    this.scriptLoadError = null;
    this.showCreateDialog = true;
    this.loadScripts();
  }

  private async loadScripts() {
    try {
      const scriptsRes = await authFetch("/api/cron/scripts");
      if (scriptsRes.ok) this.scripts = await scriptsRes.json();
    } catch {
      // Swallow — user can still use agent mode
    }
  }

  private openEditDialog(job: CronJobConfig) {
    if (!this.canManage || job.retired) return;
    this.abortScriptFetch();
    const generation = ++this.formGeneration;
    this.formName = job.name;
    this.formDescription = job.description || "";
    this.formTaskDescription = job.task_description;
    this.formCronExpr = job.cron_expr;
    this.formTimezone = effectiveTimezone(job.timezone);
    this.formEnabled = job.enabled;
    this.formSaving = false;
    this.formError = null;
    this.editingJob = job;
    this.formTaskType = job.task_type || "agent";
    this.formScriptId = job.script_id ?? null;
    this.scriptEditorContent = "";
    this.scriptEditorDbType = "mysql";
    this.scriptBaselineContent = "";
    this.scriptBaselineDbType = "mysql";
    this.scriptLoading = false;
    this.scriptLoadError = null;
    this.showCreateDialog = true;
    this.loadScripts();
    // Prefer the frozen script_binding snapshot so editing metadata never pulls newer library SQL.
    if (job.task_type === "script") {
      const boundContent = extractBoundScriptContent(job.script_binding);
      if (boundContent !== null) {
        this.scriptEditorContent = boundContent;
        this.scriptBaselineContent = boundContent;
      } else if (job.script_id) {
        this.loadScriptContent(job.script_id, generation, job.id);
      }
    }
  }

  private async loadScriptContent(
    scriptId: number,
    generation: number = this.formGeneration,
    expectedJobId: number | null = this.editingJob?.id ?? null,
  ) {
    this.abortScriptFetch();
    const controller = new AbortController();
    this.scriptFetchController = controller;
    this.scriptLoading = true;
    this.scriptLoadError = null;
    const isCurrent = () =>
      generation === this.formGeneration
      && this.showCreateDialog
      && (this.editingJob?.id ?? null) === expectedJobId
      && this.formTaskType === "script"
      && this.formScriptId === scriptId;
    try {
      const res = await authFetch(`/api/cron/scripts/${scriptId}`, { signal: controller.signal });
      if (!isCurrent()) return;
      if (!res.ok) {
        this.scriptLoadError = "加载脚本内容失败，请重新打开编辑弹窗后重试";
        return;
      }
      const script: CronScript = await res.json();
      if (!isCurrent()) return;
      this.scriptEditorContent = script.content;
      this.scriptEditorDbType = script.target_db_type || "mysql";
      this.scriptBaselineContent = script.content;
      this.scriptBaselineDbType = this.scriptEditorDbType;
    } catch (error: any) {
      if (error?.name === "AbortError" || !isCurrent()) return;
      this.scriptLoadError = "加载脚本内容失败，请重新打开编辑弹窗后重试";
    } finally {
      if (this.scriptFetchController === controller) {
        this.scriptFetchController = null;
      }
      if (generation === this.formGeneration) {
        this.scriptLoading = false;
      }
    }
  }

  private closeFormDialog() {
    this.abortScriptFetch();
    this.formGeneration++;
    this.showCreateDialog = false;
    this.editingJob = null;
    this.formName = "";
    this.formTaskDescription = "";
    this.formError = null;
    this.formTaskType = "agent";
    this.formScriptId = null;
    this.scriptEditorContent = "";
    this.scriptBaselineContent = "";
    this.scriptBaselineDbType = "mysql";
    this.scriptLoading = false;
    this.scriptLoadError = null;
  }

  private async saveTask() {
    if (!this.canManage || this.formSaving || this.scriptLoading) return;
    if (!this.formName.trim()) { this.formError = "任务名称不能为空"; return; }
    if (!this.formCronExpr.trim()) { this.formError = "Cron 表达式不能为空"; return; }
    if (this.formTaskType === "agent" && this.formTaskDescription.trim().length < 10) { this.formError = "任务内容至少需要10个字符"; return; }
    if (this.formTaskType === "script") {
      if (this.scriptLoadError && !this.scriptEditorContent.trim()) { this.formError = this.scriptLoadError; return; }
      if (!this.scriptEditorContent.trim()) { this.formError = "SQL 脚本内容不能为空"; return; }
    }
    this.formSaving = true;
    this.formError = null;
    try {
      const isEdit = !!this.editingJob;
      const preservingScriptBinding =
        isEdit
        && this.editingJob!.task_type === "script"
        && this.formTaskType === "script"
        && this.formScriptId !== null
        && this.scriptEditorContent === this.scriptBaselineContent
        && this.scriptEditorDbType === this.scriptBaselineDbType;

      let scriptId = this.formScriptId;
      if (this.formTaskType === "script" && !preservingScriptBinding && this.scriptEditorContent.trim()) {
        if (scriptId) {
          // Update existing script content
          const updateRes = await authFetch(`/api/cron/scripts/${scriptId}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              content: this.scriptEditorContent,
              target_db_type: this.scriptEditorDbType,
            }),
          });
          if (!updateRes.ok) { const errBody = await updateRes.json().catch(() => ({})); throw new Error(errBody.error || "更新脚本失败"); }
        } else {
          // Create new script for custom SQL
          const scriptRes = await authFetch("/api/cron/scripts", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              name: this.formName + " (custom)",
              description: this.formDescription || "Custom SQL script for cron job",
              script_type: "sql",
              content: this.scriptEditorContent,
              target_db_type: this.scriptEditorDbType,
            }),
          });
          if (!scriptRes.ok) { const errBody = await scriptRes.json().catch(() => ({})); throw new Error(errBody.error || "创建脚本失败"); }
          const newScript = await scriptRes.json();
          scriptId = newScript.id;
        }
      }

      const body: Record<string, unknown> = {
        name: this.formName,
        description: this.formDescription,
        cron_expr: this.formCronExpr.trim(),
        timezone: effectiveTimezone(this.formTimezone),
        enabled: this.formEnabled,
      };
      if (this.formTaskType === "agent") {
        body.task_type = "agent";
        body.task_description = this.formTaskDescription;
      } else if (!preservingScriptBinding) {
        body.task_type = "script";
        body.task_description = this.scriptEditorContent;
        body.script_id = scriptId;
        body.target_instance_id = null;
      }

      const url = isEdit ? `/api/cron/jobs/${this.editingJob!.id}` : "/api/cron/jobs";
      const res = await authFetch(url, { method: isEdit ? "PUT" : "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      if (!res.ok) { const errBody = await res.json().catch(() => ({})); throw new Error(errBody.error || "保存失败"); }
      this.closeFormDialog();
      this.loadCronJobs();
      showToast(isEdit ? "更新成功" : "创建成功");
    } catch (e: any) {
      this.formError = e.message || "保存失败";
      this.formSaving = false;
    }
  }

  private onNameInput(e: Event) { this.formName = (e.target as HTMLInputElement).value; }
  private onDescInput(e: Event) { this.formDescription = (e.target as HTMLInputElement).value; }
  private onTaskDescInput(e: Event) { this.formTaskDescription = (e.target as HTMLInputElement).value; }
  private onCronExprInput(e: Event) { this.formCronExpr = (e.target as HTMLInputElement).value; }
  private onTimezoneChange(e: Event) { this.formTimezone = (e.target as HTMLSelectElement).value || DEFAULT_CRON_TIMEZONE; }

  private onTaskTypeChange(e: Event) {
    const nextType = (e.target as HTMLSelectElement).value as "agent" | "script";
    this.formTaskType = nextType;
    if (nextType === "agent") {
      this.abortScriptFetch();
      this.scriptLoading = false;
      this.scriptLoadError = null;
    }
  }

  private onScriptEditorChange(e: CustomEvent) {
    this.scriptEditorContent = e.detail.content;
  }

  private confirmDelete(job: CronJobConfig) {
    if (!this.canManage || job.retired) return;
    this.deleteConfirmJob = job; this.deleteConfirmOpen = true;
  }
  private closeDeleteConfirm() { this.deleteConfirmOpen = false; this.deleteConfirmJob = null; this.deleteDeleting = false; }

  private async executeDelete() {
    if (!this.canManage || !this.deleteConfirmJob || this.deleteConfirmJob.retired) return;
    this.deleteDeleting = true;
    try {
      const res = await authFetch(`/api/cron/jobs/${this.deleteConfirmJob.id}`, { method: "DELETE" });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || "删除失败");
      this.closeDeleteConfirm();
      showToast("已删除");
      this.loadCronJobs();
    } catch (e: any) {
      showToast(`删除失败：${e.message || "未知错误"}`, "error");
      this.deleteDeleting = false;
    }
  }

  private openTriggerDialog(job: CronJobConfig) {
    if (!this.canManage || job.retired) return;
    this.triggerDialogOpen = true; this.triggerJobId = job.id; this.triggerJobName = job.name;
    this.triggerError = null; this.triggerRunning = false;
  }

  private closeTriggerDialog() {
    this.triggerDialogOpen = false; this.triggerJobId = null;
    this.triggerJobName = null; this.triggerError = null; this.triggerRunning = false;
  }

  private async confirmTrigger() {
    if (!this.canManage || this.triggerJobId === null) return;
    const jobId = this.triggerJobId;
    this.triggerRunning = true; this.triggerError = null;
    try {
      await this.runTracker.trigger(jobId);
      if (!this.isConnected) return;
      this.closeTriggerDialog();
      showToast("已触发执行，可在「执行记录」中查看最新运行结果");
    } catch (e: any) {
      if (!this.isConnected) return;
      this.triggerError = e.message || "触发失败";
    } finally {
      this.triggerRunning = false;
    }
  }

  private async openLogViewer(job: CronJobConfig) {
    this.closeLogViewer();
    this.logViewerJob = job;
    await this.loadLogViewer();
  }

  private async loadLogViewer() {
    const job = this.logViewerJob;
    if (!job || this.viewerRead) return;
    const request = new AbortController();
    this.viewerRead = request;
    this.viewerLogs = [];
    this.viewerCancellations = [];
    this.viewerLoading = true;
    this.viewerError = null;
    try {
      const res = await authFetch(`/api/cron/jobs/${job.id}/logs?limit=100`, { signal: request.signal });
      if (!res.ok) throw new Error("加载日志失败");
      const { logs, cancellations = [] } = await res.json() as { logs: CronJobLog[]; cancellations?: CronCancellationReceipt[] };
      if (!Array.isArray(logs) || !Array.isArray(cancellations)) throw new Error("加载日志失败");
      if (this.viewerRead === request) {
        this.viewerLogs = logs;
        this.viewerCancellations = cancellations;
      }
    } catch {
      if (this.viewerRead === request) this.viewerError = "加载日志失败";
    } finally {
      if (this.viewerRead === request) {
        this.viewerRead = undefined;
        this.viewerLoading = false;
      }
    }
  }

  private retryViewerLogs(event: Event) {
    const button = event.currentTarget as HTMLButtonElement;
    if (this.shadowRoot?.activeElement === button) {
      button.closest<HTMLElement>(".log-viewer-results")?.focus();
    }
    void this.loadLogViewer();
  }

  private closeLogViewer() {
    this.viewerRead?.abort();
    this.viewerRead = undefined;
    this.logViewerJob = null;
    this.viewerLogs = [];
    this.viewerCancellations = [];
    this.viewerLoading = false;
    this.viewerError = null;
  }

  private renderBadge(result: string | null) {
    const key = result || "na";
    return html`<app-badge variant=${STATUS_VARIANT[key] || "muted"}>${STATUS_LABEL[key] || "未执行"}</app-badge>`;
  }

  private renderTriggerType(triggeredBy: unknown) {
    const label = triggeredBy === null ? "计划触发"
      : Number.isSafeInteger(triggeredBy) ? "手动触发" : "触发方式未知";
    return html`<span class="log-entry__time">${label}</span>`;
  }

  private renderStructuredResult(sr: Record<string, unknown> | null) {
    if (!sr) return nothing;

    // Script mode format: { success, rowCount, columns, duration_ms, error }
    if ('success' in sr && 'rowCount' in sr) {
      const success = sr.success;
      const rowCount = sr.rowCount as number ?? 0;
      const durationMs = sr.duration_ms as number ?? 0;
      const error = sr.error as string | null;
      const columns = sr.columns as string[] | undefined;
      return html`
        <div class="sr-card">
          <div class="sr-stats">
            <div class="sr-stat ${success ? 'ok' : 'danger'}">
              <span class="sr-stat-value">${success ? '成功' : '失败'}</span>
              <span class="sr-stat-label">状态</span>
            </div>
            <div class="sr-stat">
              <span class="sr-stat-value">${rowCount}</span>
              <span class="sr-stat-label">返回行数</span>
            </div>
            <div class="sr-stat">
              <span class="sr-stat-value">${durationMs}ms</span>
              <span class="sr-stat-label">耗时</span>
            </div>
          </div>
          ${error ? html`<div class="log-entry__error">${error}</div>` : nothing}
          ${columns && columns.length > 0 ? html`
            <div style="font-size:11px;color:var(--muted);margin-top:6px;">列: ${columns.join(', ')}</div>
          ` : nothing}
        </div>
      `;
    }

    // Agent mode format: { instances, failures, coverage_rate }
    const instances = sr.instances as Record<string, unknown> | undefined;
    const failures = sr.failures as Array<Record<string, unknown>> | undefined;
    const cov = typeof sr.coverage_rate === 'number' && Number.isFinite(sr.coverage_rate) && sr.coverage_rate >= 0 && sr.coverage_rate <= 1 ? sr.coverage_rate : null;

    return html`
      <div class="sr-card">
        ${instances ? html`
          <div class="sr-stats">
            <div class="sr-stat">
              <span class="sr-stat-value">${instances.total ?? '—'}</span>
              <span class="sr-stat-label">扫描实例</span>
            </div>
            <div class="sr-stat ok">
              <span class="sr-stat-value">${instances.succeeded ?? '—'}</span>
              <span class="sr-stat-label">成功</span>
            </div>
            <div class="sr-stat ${(instances.failed as number) > 0 ? 'danger' : ''}">
              <span class="sr-stat-value">${instances.failed ?? '—'}</span>
              <span class="sr-stat-label">失败</span>
            </div>
            ${html`
              <div class="sr-stat ${cov === null ? '' : cov < 0.5 ? 'danger' : cov < 0.8 ? 'warn' : 'ok'}">
                <span class="sr-stat-value">${cov === null ? '未知' : `${Math.round(cov * 100)}%`}</span>
                <span class="sr-stat-label">覆盖率</span>
              </div>
            `}
          </div>
        ` : nothing}
        ${failures && failures.length > 0 ? html`
          <div class="sr-failures">
            <span class="sr-failures-title">失败详情</span>
            ${failures.map((f: any) => html`
              <div class="sr-failure-item">
                <span class="sr-failure-instance">${f.instance || '?'}</span>
                <span class="sr-failure-reason">${f.reason || '未知'}</span>
              </div>
            `)}
          </div>
        ` : nothing}
        ${!instances ? html`<pre class="log-entry__result">${JSON.stringify(sr, null, 2)}</pre>` : nothing}
      </div>
    `;
  }

  /**
   * Render tool execution trace — shows each tool call with status and detail
   */
  private renderToolTrace(log: CronJobLog) {
    const tools = log.tools_used;
    const events = log.tool_events;
    const usage = log.usage;

    if (!tools?.length && !events?.length) return nothing;

    return html`
      <div class="tool-trace">
        <div class="tool-trace__header">
          <span class="tool-trace__title">执行轨迹</span>
          <span class="tool-trace__count">${tools?.length || 0} 个工具调用</span>
          ${usage ? html`
            <span class="tool-trace__usage">
              tokens: ${usage.total_tokens ?? usage.input_tokens ?? '?'}
              ${usage.duration_ms ? ` · ${Math.round(usage.duration_ms / 1000)}s` : ''}
            </span>
          ` : nothing}
        </div>
        <div class="tool-trace__list">
          ${(events?.length ? events : tools?.map((name: string) => ({ name, status: 'ok', detail: '' }))).map((ev: any, i: number) => {
            const isError = ev.status === 'error';
            return html`
              <div class="tool-trace__item ${isError ? 'tool-trace__item--error' : ''}">
                <span class="tool-trace__index">${i + 1}</span>
                <span class="tool-trace__name">${ev.name || '?'}</span>
                ${ev.detail ? html`
                  <span class="tool-trace__args" title=${typeof ev.detail === 'string' ? ev.detail : JSON.stringify(ev.detail)}>
                    ${typeof ev.detail === 'string' ? ev.detail.slice(0, 120) : JSON.stringify(ev.detail).slice(0, 120)}
                  </span>
                ` : nothing}
                ${isError ? html`<span class="tool-trace__error-tag">错误</span>` : nothing}
              </div>
            `;
          })}
        </div>
      </div>
    `;
  }

  // ── Render ──

  override render() {
    return html`
      <div class="page-header">
        <div>
          <h1>定时任务</h1>
          <p>管理定时采集和分析任务的调度与监控</p>
        </div>
        ${!this.loading && !this.error ? html`<button class="btn-primary" @click=${this.openCreateDialog} ?disabled=${!this.canManage}>+ 新建任务</button>` : nothing}
      </div>
      <section data-read-results aria-label="定时任务结果" aria-busy=${String(this.loading)} tabindex="-1">
        ${this.loading ? html`<div class="skeleton skeleton-block" role="status" aria-label="正在加载定时任务"></div>`
          : this.error ? html`<app-notice severity="error">
              <div role="alert">加载定时任务失败。 ${this.error}</div>
              <button type="button" class="btn btn-refresh" data-read-retry
                @click=${(event: Event) => retryReadWithFocus(this, event, () => this.loadCronJobs(), '#cron-filter-mode')}>重试</button>
            </app-notice>`
          : this.renderJobs()}
      </section>
    `;
  }

  private renderJobs() {
    const filteredJobs = this.filteredJobs;
    return html`
      <div style="display:flex;align-items:center;gap:12px;margin-bottom:16px;">
        <label for="cron-filter-mode" style="font-size:12px;color:var(--muted);">筛选模式<span aria-hidden="true">：</span></label>
        <select id="cron-filter-mode" class="form-input" style="width:auto;min-width:140px;" .value=${this.filterMode} @change=${(e: Event) => { this.filterMode = (e.target as HTMLSelectElement).value as "all" | "script" | "agent"; }}>
          <option value="all">全部</option>
          <option value="script">Script</option>
          <option value="agent">Agent</option>
        </select>
        <span style="font-size:12px;color:var(--muted);">共 ${filteredJobs.length} 个任务</span>
      </div>
      ${this.jobs.length === 0 ? html`<app-empty-state title="暂无定时任务"></app-empty-state>`
        : filteredJobs.length === 0 ? html`
          <div class="filter-empty">
            <app-empty-state title="当前模式下没有匹配的定时任务"></app-empty-state>
            <button type="button" class="btn" @click=${() => {
              this.filterMode = "all";
              this.renderRoot.querySelector<HTMLSelectElement>("#cron-filter-mode")?.focus();
            }}>查看全部任务</button>
          </div>
        ` : html`
      <app-card compact>
        <div class="table-scroll" tabindex="0" role="region" aria-label="定时任务表格，可横向滚动">
          <table class="jobs-table" aria-label="定时任务">
                  <thead>
              <tr>
                <th scope="col" class="cell-index">#</th>
                <th scope="col" class="cell-name">任务名称</th>
                <th scope="col" class="cell-mode">模式</th>
                <th scope="col" class="cell-desc">描述</th>
                <th scope="col" class="cell-expr">Cron 表达式</th>
                <th scope="col" class="cell-next">下次执行</th>
                <th scope="col" class="cell-last">上次执行</th>
                <th scope="col" class="cell-result">结果</th>
                <th scope="col" class="cell-actions">操作</th>
              </tr>
            </thead>
            <tbody>
              ${filteredJobs.map((job, idx) => html`
                <tr class="table-row">
                  <td class="cell-index">${idx + 1}</td>
                  <td class="cell-name">
                    <button type="button" class="btn-ghost job-name ${job.enabled && !job.retired ? "" : "job-name--disabled"}"
                      @click=${() => this.openLogViewer(job)}
                      title=${job.retired ? this.retiredReasonText(job) : job.name} aria-label=${`查看执行记录：${job.name}`}>${job.name}</button>
                    ${job.retired ? html`<app-badge variant="warn" title=${this.retiredReasonText(job)}>已退役</app-badge>` : nothing}
                  </td>
                  <td class="cell-mode">
                    ${job.task_type === "script"
                      ? html`<app-badge variant="muted">Script</app-badge>`
                      : html`<app-badge variant="info">Agent</app-badge>`}
                  </td>
                  <td class="cell-desc">
                    <span class="job-desc">${job.description || "—"}</span>
                    ${job.task_type === "script" && job.script_id ? html`
                      <div class="script-info" style="font-size:11px;color:var(--muted);white-space:nowrap;">
                        ${job.target_instance_id ? html`实例ID: ${job.target_instance_id}` : html`目标: Slide自身DB`}
                      </div>
                    ` : nothing}
                  </td>
                  <td class="cell-expr">
                    <div class="cron-schedule-summary" style="font-size:12px;color:var(--text);">${formatCronSummary(job.cron_expr, job.timezone)}</div>
                    <span class="cron-text" title=${job.task_description ? job.task_description : ""}>${job.cron_expr}</span>
                  </td>
                  <td class="cell-next">
                    <div class="relative-time">${job.enabled ? formatRelativeTime(job.next_run_at) : '—'}</div>
                    ${job.enabled && job.next_run_at ? html`<div class="absolute-time" style="font-size:11px;color:var(--muted);white-space:nowrap;">${formatAbsoluteTimeInTimezone(job.next_run_at, job.timezone)}</div>` : nothing}
                  </td>
                  <td class="cell-last">
                    <span class="relative-time">${formatRelativeTime(job.last_run_at)}</span>
                  </td>
                  <td class="cell-result">
                    ${this.renderBadge(this.runTracker.runs.get(job.id)?.status ?? job.last_result)}
                    ${this.runTracker.runs.get(job.id) ? html`<span class="run-summary" title=${this.runTracker.runs.get(job.id)?.summary ?? this.runTracker.runs.get(job.id)?.runId ?? ''}>本次运行${this.runTracker.runs.get(job.id)?.summary ? ` · ${this.runTracker.runs.get(job.id)?.summary}` : ''}</span>` : nothing}
                  </td>
                  <td class="cell-actions">
                    <div class="row-actions">
                      <app-toggle compact aria-label=${`启用任务：${job.name}`} .checked=${!job.retired && job.enabled} ?disabled=${!this.canManage || Boolean(job.retired)} @change=${() => this.toggleJob(job)} title=${job.retired ? this.retiredReasonText(job) : job.enabled ? "已启用" : "已停用"}></app-toggle>
                      <button class="btn-ghost" @click=${() => this.openLogViewer(job)}>执行记录</button>
                      ${this.canManage && !job.retired ? html`
                        <button class="btn-ghost" @click=${() => this.openTriggerDialog(job)}>执行</button>
                        <button class="btn-icon" title="编辑" aria-label=${`编辑任务：${job.name}`} @click=${() => this.openEditDialog(job)}>
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
                        </button>
                        <button class="btn-icon btn-danger-outline" title="删除" aria-label=${`删除任务：${job.name}`} @click=${() => this.confirmDelete(job)}>
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
                        </button>
                      ` : nothing}
                    </div>
                  </td>
                </tr>
              `)}
            </tbody>
          </table>
        </div>
      </app-card>`}

      <!-- Log Viewer Dialog -->
      ${this.logViewerJob ? html`
        <app-dialog .open=${true} size="xl" title="执行记录 — ${this.logViewerJob.name}" @app-dialog-close=${this.closeLogViewer}>
          <section class="log-viewer-results" aria-label="执行记录" aria-busy=${String(this.viewerLoading)} tabindex="-1">
          ${this.viewerLoading ? html`<div class="log-empty" role="status">加载中...</div>` : nothing}
          ${this.viewerError ? html`<app-notice severity="error">
            <div role="alert">${this.viewerError}</div>
            <button type="button" class="btn btn-refresh" @click=${this.retryViewerLogs}>重试</button>
          </app-notice>` : nothing}
          ${!this.viewerLoading && !this.viewerError && this.viewerLogs.length === 0 && this.viewerCancellations.length === 0
            ? html`<div class="log-empty">暂无执行记录</div>` : nothing}
          ${this.viewerCancellations.map(receipt => html`
            <div class="log-entry">
              <div class="log-entry__header">
                ${this.renderBadge("cancelled")}
                ${this.renderTriggerType(receipt.triggeredBy)}
                ${receipt.startedAt ? html`<span class="log-entry__time">开始 ${formatDateTime(receipt.startedAt)}</span>` : nothing}
                ${receipt.runnerFinishedAt ? html`<span class="log-entry__time">结束 ${formatDateTime(receipt.runnerFinishedAt)}</span>` : nothing}
              </div>
              <div class="log-entry__summary">运行编号 ${receipt.runId}</div>
              ${receipt.errorCode ? html`<div class="log-entry__error">${receipt.errorCode}</div>` : nothing}
            </div>
          `)}
          ${this.viewerLogs.map(log => html`
            <div class="log-entry">
              <div class="log-entry__header">
                ${!log.run_id && log.status === "success" ? html`<app-badge variant="warn">旧成功（仅 runner 结束）</app-badge>` : this.renderBadge(log.status)}
                ${this.renderTriggerType(log.execution_authority?.triggered_by)}
                <span class="log-entry__time">开始 ${formatDateTime(log.started_at)}</span>
                ${log.finished_at ? html`<span class="log-entry__time">结束 ${formatDateTime(log.finished_at)}</span>` : nothing}
                <span class="log-entry__duration">耗时 ${formatDuration(log.started_at, log.finished_at)}${log.duration_ms ? ' (' + log.duration_ms + 'ms)' : ''}</span>
              </div>
              ${log.error_message ? html`<div class="log-entry__error">${log.error_message}</div>` : nothing}
              ${this.renderToolTrace(log)}
              ${this.renderStructuredResult(log.structured_result)}
              ${log.result ? html`<pre class="log-entry__result">${log.result}</pre>` : log.result_summary && !log.structured_result ? html`<div class="log-entry__summary">${log.result_summary}</div>` : !log.structured_result ? html`<div class="log-empty" style="padding:8px">无输出</div>` : nothing}
            </div>
          `)}
          </section>
        </app-dialog>
      ` : nothing}

      <!-- Create/Edit Dialog -->
      ${this.showCreateDialog ? html`
        <app-dialog .open=${true} size="md" title="${this.editingJob ? '编辑任务' : '新建任务'}" .closeOnOverlay=${false} @app-dialog-close=${this.closeFormDialog}>
          ${this.formError ? html`<div style="font-size:12px;margin-bottom:12px;padding:8px 12px;color:var(--danger);background:var(--danger-subtle, rgba(220,38,38,0.08));border-radius:var(--radius-sm);">${this.formError}</div>` : nothing}
          <div class="form-group">
            <label class="form-label">任务名称</label>
            <input aria-label="任务名称" class="form-input" .value=${this.formName} @input=${this.onNameInput} placeholder="例如：每日慢查询检查" />
          </div>
          <div class="form-group">
            <label class="form-label">描述</label>
            <input aria-label="描述" class="form-input" .value=${this.formDescription} @input=${this.onDescInput} placeholder="简要描述这个任务的用途" />
          </div>
          <div class="form-group">
            <label class="form-label">执行模式</label>
            <select aria-label="执行模式" class="form-input" .value=${this.formTaskType} @change=${this.onTaskTypeChange}>
              <option value="agent">Agent 模式（AI 自然语言驱动）</option>
              <option value="script">Script 模式（SQL 脚本执行）</option>
            </select>
          </div>
          ${this.formTaskType === "agent" ? html`
            <div class="form-group">
              <label class="form-label">任务内容（自然语言）</label>
              <textarea aria-label="任务内容（自然语言）" class="form-input form-textarea" .value=${this.formTaskDescription} @input=${this.onTaskDescInput} placeholder="例如：每天早上9点检查生产环境的慢查询并生成摘要报告"></textarea>
              <div class="form-hint">告诉 AI 要做什么，用自然语言描述即可</div>
            </div>
          ` : html`
            <div class="form-group">
              <label class="form-label">SQL 脚本</label>
              ${this.scriptLoading ? html`<div class="form-hint">正在加载脚本内容...</div>` : nothing}
              ${this.scriptLoadError ? html`<div class="form-hint" style="color:var(--danger);">${this.scriptLoadError}</div>` : nothing}
              <script-editor
                .content=${this.scriptEditorContent}
                .dbType=${this.scriptEditorDbType}
                @content-change=${this.onScriptEditorChange}
              ></script-editor>
            </div>
            <div class="form-group">
              <label class="form-label">执行目标</label>
              <div class="form-hint">Slide 平台自身数据库（纳管实例直连 SQL 定时脚本已下线，针对纳管实例的定时任务请改用 Agent 模式）。</div>
            </div>
          `}
          <div class="form-group">
            <label class="form-label">Cron 表达式</label>
            <input aria-label="Cron 表达式" class="form-input form-mono" .value=${this.formCronExpr} @input=${this.onCronExprInput} placeholder="0 9 * * *" />
            <div class="form-hint">调度预览：${formatCronSummary(this.formCronExpr || "0 * * * *", this.formTimezone)}</div>
            <div class="cron-presets">
              ${CRON_PRESETS.map(p => html`
                <button class="cron-preset-chip ${this.formCronExpr === p.value ? 'active' : ''}" @click=${() => { this.formCronExpr = p.value; this.requestUpdate(); }}>
                  ${p.label}<span class="cron-preset-expr">${p.value}</span>
                </button>
              `)}
            </div>
          </div>
          <div class="form-group">
            <label class="form-label">调度时区</label>
            <select aria-label="调度时区" class="form-input" .value=${effectiveTimezone(this.formTimezone)} @change=${this.onTimezoneChange}>
              ${Array.from(new Set([...COMMON_CRON_TIMEZONES, effectiveTimezone(this.formTimezone)])).map((tz) => html`
                <option value=${tz} .selected=${effectiveTimezone(this.formTimezone) === tz}>${tz}</option>
              `)}
            </select>
            <div class="form-hint">Cron 表达式按所选时区解释并计算下次执行时间</div>
          </div>
          <div class="form-group">
            <app-toggle .checked=${this.formEnabled} @change=${(e: CustomEvent) => { this.formEnabled = e.detail; }}>启用</app-toggle>
          </div>
          <div slot="footer">
            <button class="btn" @click=${this.closeFormDialog} ?disabled=${this.formSaving}>取消</button>
            <button class="btn-primary" @click=${this.saveTask} ?disabled=${this.formSaving || this.scriptLoading || !this.canManage}>
              ${this.formSaving ? '保存中...' : this.scriptLoading ? '脚本加载中...' : this.editingJob ? '保存修改' : '创建任务'}
            </button>
          </div>
        </app-dialog>
      ` : nothing}

      <!-- Delete Confirm Dialog -->
      ${this.deleteConfirmOpen ? html`
        <app-dialog .open=${true} size="sm" title="删除任务" @app-dialog-close=${this.closeDeleteConfirm}>
          ${this.deleteDeleting
            ? html`<p style="color:var(--muted);text-align:center;">正在删除...</p>`
            : html`<p style="margin:0;">确定删除「<strong>${this.deleteConfirmJob?.name || ""}</strong>」吗？此操作不可撤销。</p>`}
          <div slot="footer">
            <button class="btn" @click=${this.closeDeleteConfirm} ?disabled=${this.deleteDeleting}>取消</button>
            <button class="btn-primary" @click=${this.executeDelete} ?disabled=${this.deleteDeleting}>
              ${this.deleteDeleting ? '删除中...' : '确认删除'}
            </button>
          </div>
        </app-dialog>
      ` : nothing}

      <!-- Trigger Confirm Dialog -->
      ${this.triggerDialogOpen ? html`
        <app-dialog .open=${true} size="sm" title="手动触发" @app-dialog-close=${this.closeTriggerDialog}>
          ${this.triggerError ? html`<div style="font-size:12px;margin-bottom:12px;padding:8px 12px;color:var(--danger);background:var(--danger-subtle, rgba(220,38,38,0.08));border-radius:var(--radius-sm);">${this.triggerError}</div>` : nothing}
          <p style="margin:0;">确认立即执行「<strong>${this.triggerJobName || ""}</strong>」？</p>
          <div slot="footer">
            <button class="btn" @click=${this.closeTriggerDialog} ?disabled=${this.triggerRunning}>取消</button>
            <button class="btn-primary" @click=${this.confirmTrigger} ?disabled=${this.triggerRunning}>
              ${this.triggerRunning ? "执行中..." : "确认执行"}
            </button>
          </div>
        </app-dialog>
      ` : nothing}
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "cron-jobs-settings": CronJobsSettings;
  }
}
