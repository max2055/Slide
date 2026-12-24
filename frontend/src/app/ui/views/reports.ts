import { LitElement, html, css } from "lit";
import { customElement, state } from "lit/decorators.js";
import { repeat } from "lit/directives/repeat.js";
import DOMPurify from "dompurify";
import { icons } from "../../../icons.js";
import { authFetch } from "../../../api/index.js";
import { sharedFieldStyles } from "../../styles/shared-field-styles.ts";
import { sharedBtnStyles } from "../../styles/shared-btn-styles.ts";
import { sharedPageHostStyles, sharedTableStyles } from "../../styles/shared-view-styles.ts";
import { ListBrowser, renderListBrowser, listBrowserStyles } from "../components/list-browser.js";
import { showToast } from "../components/app-toast-container.js";
import { reportDownloadFilename } from "./report-download.js";
import { readReportDetail, readReportHistory, type Report, type ReportPreviewResult } from "./report-requests.js";
import "../components/app-card.js";
import "../components/app-badge.js";
import "../components/app-empty-state.js";
import "../components/app-dialog.js";
import "../components/app-form-field.js";

type ReportTarget = "instance" | "server";
type ReadState = "loading" | "ready" | "error";
type Preview = { report: Report; trigger?: HTMLButtonElement } & (ReportPreviewResult | { state: "loading" });

interface ReportConfig {
  id: number; name: string; cron: string; type: string; instance_id: number | null; server_id?: number | null;
  format: string; notification_channel_ids?: number[]; enabled: boolean; created_at: string; updated_at: string; next_run?: string;
}

const REPORT_TYPES = [
  { type: "health", icon: "activity", title: "健康指标快照报告", desc: "查看数据库实例已采集的运行指标及样本状态" },
  { type: "performance", icon: "zap", title: "性能指标快照报告", desc: "查看已采集的性能指标。慢 SQL 明细见「慢查询报告」" },
  { type: "slow_query", icon: "clock", title: "慢查询报告", desc: "查看慢 SQL 的耗时与执行次数" },
  { type: "capacity", icon: "trending-up", title: "容量指标快照报告", desc: "查看已采集的容量指标" },
  { type: "server_health", icon: "server", title: "服务器巡检报告", desc: "汇总服务器已采集的资源使用情况与巡检评分" },
] as const;
const TYPE_LABELS: Record<string, string> = { health: "健康指标快照", performance: "性能指标快照", slow_query: "慢查询", capacity: "容量指标快照", server_health: "服务器巡检" };
const STATUS_LABELS: Record<string, string> = { completed: "已完成", running: "生成中", pending: "生成中", failed: "失败" };
const PREVIEW_MESSAGES = {
  "no-content": "这份报表未保存正文。可尝试下载原报表。",
  "empty-response": "服务返回了空响应，无法读取报表正文。可重试查看。",
  "not-found": "该报表不存在或当前不可查看。",
  forbidden: "当前无权查看报表。",
  unavailable: "暂时无法读取这份报表。可重试查看。",
};

const isServerReport = (r: Report) => r.target_type === "server" || r.type === "server_health" || r.server_id != null;
function previewHtml(content: string): string {
  const doc = DOMPurify.sanitize(content, {
    WHOLE_DOCUMENT: true, RETURN_DOM: true, ADD_TAGS: ["style"],
    FORBID_TAGS: ["meta", "link", "base", "form", "object", "embed", "iframe"], FORBID_ATTR: ["href", "xlink:href", "srcset"],
  }) as HTMLElement;
  const csp = document.createElement("meta");
  csp.httpEquiv = "Content-Security-Policy";
  csp.content = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";
  doc.querySelector("head")?.prepend(csp);
  return `<!doctype html>${doc.outerHTML}`;
}

@customElement("reports-page")
export class ReportsPage extends LitElement {
  static styles = [listBrowserStyles, sharedFieldStyles, sharedBtnStyles, sharedPageHostStyles, sharedTableStyles, css`
    .report-types-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: var(--space-md); padding: var(--space-lg); }
    .report-type-card { display: flex; align-items: flex-start; gap: var(--space-md); padding: var(--space-lg); border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--card); }
    .report-type-card__icon { width: 44px; height: 44px; border-radius: var(--radius-md); display: flex; align-items: center; justify-content: center; font-size: var(--text-2xl); background: var(--accent-subtle); flex-shrink: 0; color: var(--accent-text); }
    .report-type-card__icon svg { width: 22px; height: 22px; }
    .report-type-card__content { flex: 1; }
    .report-type-card button { align-self: center; flex-shrink: 0; }
    .report-type-card__title { font-size: var(--text-md); font-weight: 600; color: var(--text-strong); margin-bottom: var(--space-xs); }
    .report-type-card__desc { font-size: var(--text-sm); color: var(--muted); line-height: 1.5; }
    .report-preview-frame { display: block; width: 100%; height: 60vh; border: 1px solid var(--border); border-radius: var(--radius-sm); }
    .report-preview-frame:focus-within, app-dialog:not(:focus-within) .report-preview-frame { outline: 2px solid var(--accent); outline-offset: 2px; }
    .report-preview-text { white-space: pre-wrap; overflow-wrap: anywhere; margin: 0; }
    .report-view-message { margin: var(--space-xs) 0 0; max-width: 14rem; text-align: left; color: var(--muted); }
    .report-title { font-weight: 600; color: var(--text-strong); font-size: var(--text-md); }
    .type-badge { display: inline-flex; align-items: center; padding: var(--space-xs) var(--space-md); background: rgba(59, 130, 246, 0.12); color: var(--info); border-radius: var(--radius-sm); font-size: var(--text-xs); font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; }
    .time-ago { font-size: var(--text-sm); color: var(--muted); }
    .field-input { padding: 8px 10px; border: 1px solid var(--border-strong); border-radius: var(--radius-md); background: var(--input-bg); color: var(--text); font-size: var(--text-base); }
  `];

  private historyBrowser = new ListBrowser();
  private historyBatch = 0;
  private pendingReportId: number | null = null;
  @state() private historyLoading: "refresh" | "append" | null = null;
  @state() private historyTotal: number | null = null;
  @state() private reports: Report[] = [];
  @state() private historyError: { message: string; batches: number } | null = null;
  @state() private preview: Preview | null = null;
  @state() private targetReads: Record<ReportTarget, ReadState> = { instance: "loading", server: "loading" };
  @state() private instances: Array<{ id: number; name: string }> = [];
  @state() private servers: Array<{ id: number; host: string; label?: string }> = [];
  @state() private notificationChannels: Array<{ id: number; name: string }> = [];
  @state() private notificationChannelsRead: ReadState = "loading";
  @state() private selectedInstanceId: number | null = null;
  @state() private selectedTargetType: ReportTarget = "instance";
  @state() private selectedServerId: number | null = null;
  @state() private generating = false;
  @state() private configs: ReportConfig[] = [];
  @state() private configsLoading = true;
  @state() private configsError = false;
  @state() private editingConfig: ReportConfig | null = null;
  @state() private showConfigDialog = false;
  @state() private showDeleteConfirm = false;
  @state() private deletingConfig: ReportConfig | null = null;
  @state() private deleting = false;
  @state() private configForm: Partial<ReportConfig> & { instance_id?: number } = {};
  @state() private configTargetType: ReportTarget = "instance";
  @state() private saving = false;
  @state() private highlightedReportId: number | null = null;

  private get headers() { return { Authorization: `Bearer ${localStorage.getItem("token")}`, "Content-Type": "application/json" }; }

  override firstUpdated() {
    const rawId = new URLSearchParams(window.location.search).get("reportId");
    if (rawId && /^[1-9]\d*$/.test(rawId) && Number.isSafeInteger(Number(rawId))) {
      this.pendingReportId = Number(rawId); this.highlightedReportId = Number(rawId);
    }
    void this.refreshReadData(); void this.loadTargets("instance"); void this.loadTargets("server");
    void this.loadConfigs(); void this.loadNotificationChannels();
  }

  private async loadTargets(scope: ReportTarget) {
    this.targetReads = { ...this.targetReads, [scope]: "loading" };
    try {
      const res = await authFetch(scope === "instance" ? "/api/database/instances" : "/api/servers");
      if (!res.ok) throw new Error();
      const data = await res.json();
      const rows = scope === "server" && !Array.isArray(data) ? data?.servers : data;
      if (!Array.isArray(rows)) throw new Error();
      if (scope === "instance") {
        this.instances = rows;
        if (this.showConfigDialog && !this.editingConfig && this.configTargetType === "instance" && !this.configForm.instance_id && rows.length) {
          this.configForm = { ...this.configForm, instance_id: rows[0].id, server_id: undefined };
        }
      } else {
        this.servers = rows;
        if (this.showConfigDialog && !this.editingConfig && this.configTargetType === "server" && !this.configForm.server_id && rows.length) {
          this.configForm = { ...this.configForm, server_id: rows[0].id, instance_id: undefined };
        }
      }
      this.targetReads = { ...this.targetReads, [scope]: "ready" };
    } catch { this.targetReads = { ...this.targetReads, [scope]: "error" }; }
  }

  private async loadConfigs() {
    this.configsLoading = true;
    try {
      const res = await authFetch("/api/reports/configs");
      if (!res.ok) throw new Error();
      const data: ReportConfig[] = await res.json();
      if (!Array.isArray(data)) throw new Error();
      this.configs = data; this.configsError = false;
    } catch { this.configsError = true; }
    finally { this.configsLoading = false; }
  }

  private async loadNotificationChannels() {
    try {
      const res = await authFetch("/api/notification/channels?enabled=true");
      if (!res.ok) throw new Error();
      const channels = await res.json();
      if (!Array.isArray(channels)) throw new Error();
      this.notificationChannels = channels; this.notificationChannelsRead = "ready";
    } catch { this.notificationChannelsRead = "error"; }
  }

  private async loadStats() {
    try {
      const res = await authFetch("/api/reports/stats");
      if (!res.ok) throw new Error();
      const { total } = await res.json();
      this.historyTotal = Number.isInteger(total) && total >= 0 ? total : null;
    } catch { this.historyTotal = null; }
  }

  async refreshReadData() { await this.loadHistory(); }

  private async loadHistory(append = false) {
    if (this.historyLoading) return;
    this.historyLoading = append ? "append" : "refresh";
    const initialBatch = this.historyBatch, firstBatch = append ? initialBatch + 1 : 1;
    const lastBatch = append ? firstBatch : (this.historyError?.batches ?? Math.max(1, initialBatch));
    try {
      const reports = append ? [...this.reports] : [];
      for (let b = firstBatch; b <= lastBatch; b++) reports.push(...await readReportHistory(b));
      if (!this.isConnected || this.historyBatch !== initialBatch) return;
      this.reports = [...new Map(reports.map((r) => [r.id, r])).values()];
      this.historyBatch = lastBatch; this.historyError = null;
      if (this.pendingReportId !== null) {
        const id = this.pendingReportId; this.pendingReportId = null;
        const target = this.reports.find((r) => r.id === id);
        this.highlightedReportId = target?.id ?? id;
        if (target) this.selectedTargetType = isServerReport(target) ? "server" : "instance";
        this.historyBrowser.query = ""; this.historyBrowser.page = 1;
        void this._view(target ?? { id, type: "health", name: `报表 #${id}`, format: "html", status: "completed", created_at: new Date().toISOString() });
      }
      if (!append) await this.loadStats();
    } catch (error) {
      if (this.isConnected && this.historyBatch === initialBatch) {
        this.reports = []; this.historyBatch = 0;
        this.historyError = { message: error instanceof Error ? error.message : "暂时无法读取报表历史，请重试。", batches: lastBatch };
      }
    } finally { this.historyLoading = null; }
  }

  private _selectTarget(scope: ReportTarget) {
    if (this.selectedTargetType === scope) return;
    this.selectedTargetType = scope; this.selectedInstanceId = null; this.selectedServerId = null;
    this.historyBrowser.page = 1; this.preview = null;
  }

  private _formatTime(dateStr: string): string {
    const d = new Date(dateStr);
    if (!Number.isFinite(d.getTime())) return "—";
    const diff = Date.now() - d.getTime();
    if (diff < 0) return d.toLocaleString("zh-CN", { hour12: false });
    const h = Math.floor(diff / 3_600_000);
    return h < 24 ? `${h} 小时前` : `${Math.floor(diff / 86_400_000)} 天前`;
  }

  private _openCreateDialog() {
    this.configTargetType = "instance";
    this.configForm = { name: "", cron: "", type: "health", instance_id: this.instances[0]?.id, server_id: undefined, format: "html", notification_channel_ids: [], enabled: true };
    this.editingConfig = null; this.showConfigDialog = true;
  }
  private _openEditDialog(cfg: ReportConfig) {
    this.editingConfig = cfg; this.configTargetType = cfg.server_id || cfg.type === "server_health" ? "server" : "instance";
    this.configForm = { ...cfg }; this.showConfigDialog = true;
  }

  private async _toggleConfig(cfg: ReportConfig) {
    const prev = cfg.enabled; cfg.enabled = !prev; this.requestUpdate();
    try {
      const res = await authFetch(`/api/reports/configs/${cfg.id}`, { method: "PUT", headers: this.headers, body: JSON.stringify({ enabled: cfg.enabled }) });
      if (!res.ok) throw new Error("更新失败");
      void this.loadConfigs();
    } catch (err: any) { cfg.enabled = prev; this.requestUpdate(); showToast(`更新定时报表状态失败：${err.message}`, "error"); }
  }

  private _confirmDelete(cfg: ReportConfig) { this.deletingConfig = cfg; this.showDeleteConfirm = true; }

  private async _deleteConfig() {
    if (!this.deletingConfig || this.deleting) return;
    this.deleting = true;
    try {
      const res = await authFetch(`/api/reports/configs/${this.deletingConfig.id}`, { method: "DELETE" });
      if (!res.ok) throw new Error();
      this.showDeleteConfirm = false; this.deletingConfig = null; await this.loadConfigs();
    } catch { showToast("暂时无法确认是否删除定时报表，请重新读取计划核对。", "error"); }
    finally { this.deleting = false; }
  }

  private async _saveConfig() {
    const { name, cron, type, instance_id, server_id, format, enabled, notification_channel_ids } = this.configForm;
    const isServer = this.configTargetType === "server";
    if (isServer !== (type === "server_health")) { showToast("报表类型与目标类型不匹配，请重新选择", "warning"); return; }
    const trimmedName = (name ?? "").trim(), trimmedCron = (cron ?? "").trim(), missing: string[] = [];
    if (!trimmedName) missing.push("名称");
    if (!trimmedCron) missing.push("Cron 表达式");
    if (!type) missing.push("报表类型");
    if (isServer ? !server_id : !instance_id) missing.push(isServer ? "服务器" : "数据库实例");
    if (missing.length) { showToast(`请完善必填项：${missing.join("、")}`, "warning"); return; }
    const body = JSON.stringify({ name: trimmedName, cron: trimmedCron, type, instance_id: isServer ? null : (instance_id ?? null), server_id: isServer ? (server_id ?? null) : null, format, enabled, notification_channel_ids });
    this.saving = true;
    try {
      const res = await authFetch(this.editingConfig ? `/api/reports/configs/${this.editingConfig.id}` : "/api/reports/configs", {
        method: this.editingConfig ? "PUT" : "POST", headers: this.headers, body,
      });
      if (!res.ok) { const err = await res.json(); throw new Error(err.error || (this.editingConfig ? "保存失败" : "创建失败")); }
      this.showConfigDialog = false; void this.loadConfigs();
    } catch (err: any) { showToast(`保存定时报表失败：${err.message}`, "error"); }
    finally { this.saving = false; }
  }

  private async _generateReport(type: string) {
    if (this.generating) return;
    const isServer = type === "server_health";
    this.generating = true;
    try {
      const res = await authFetch(isServer ? "/api/servers/reports/generate" : "/api/reports/generate", {
        method: "POST", headers: this.headers, body: JSON.stringify(isServer ? { type, server_id: this.selectedServerId } : { type, instanceId: this.selectedInstanceId }),
      });
      if (!res.ok) {
        if (res.status >= 500) throw new Error("REPORT_GENERATION_UNCONFIRMED");
        const r = await res.json().catch(() => null);
        showToast(`生成报表失败${typeof r?.error === "string" ? `：${r.error}` : "，请稍后重试。"}`, "error");
        return;
      }
      const receipt = await res.json();
      const reportId = isServer ? receipt?.reportId : receipt?.id;
      if (!Number.isSafeInteger(reportId) || reportId <= 0) throw new Error("REPORT_GENERATION_UNCONFIRMED");
      this.pendingReportId = reportId; this.highlightedReportId = reportId;
      this.selectedTargetType = isServer ? "server" : "instance";
      this.historyBrowser.query = ""; this.historyBrowser.page = 1;
      const nextUrl = new URL(window.location.href);
      nextUrl.searchParams.set("reportId", String(reportId));
      window.history.replaceState(window.history.state, "", nextUrl);
      showToast("报表已生成。", "success");
      await this.refreshReadData();
    } catch {
      showToast("暂时无法确认生成结果，请先查看历史报告。", "error");
      await this.refreshReadData();
    } finally { this.generating = false; }
  }

  private async _download(report: Report) {
    try {
      const token = localStorage.getItem("token");
      const res = await authFetch(`/api/reports/${report.id}/download`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
      if (res.status === 404) { showToast(PREVIEW_MESSAGES["not-found"], "error"); return; }
      if (!res.ok) throw new Error();
      const url = URL.createObjectURL(await res.blob());
      const link = document.createElement("a");
      link.href = url; link.download = reportDownloadFilename(res.headers, report.name || report.title || "report", report.format);
      document.body.append(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch { showToast("无法下载这份报表，请稍后重试。", "error"); }
  }

  private async _view(report: Report, trigger?: HTMLButtonElement) {
    if (this.preview?.report.id === report.id && this.preview.state === "loading") return;
    const url = new URL(window.location.href);
    if (url.searchParams.get("reportId") !== String(report.id)) { url.searchParams.set("reportId", String(report.id)); window.history.replaceState(window.history.state, "", url); }
    this.highlightedReportId = report.id;
    const pending = { report, trigger, state: "loading" } as const;
    this.preview = pending;
    const result = await readReportDetail(report.id);
    if (this.isConnected && this.preview === pending) {
      const merged: Report = result.report ? { ...report, ...result.report } : report;
      if (result.report && !this.reports.some((r) => r.id === merged.id)) this.selectedTargetType = isServerReport(merged) ? "server" : "instance";
      this.preview = { ...result, report: merged, trigger: trigger?.isConnected ? trigger : undefined };
    }
  }

  private async _closePreview() {
    const trigger = this.preview?.trigger;
    this.preview = null;
    const url = new URL(window.location.href);
    if (url.searchParams.has("reportId")) { url.searchParams.delete("reportId"); window.history.replaceState(window.history.state, "", url); }
    await this.updateComplete;
    if (trigger?.isConnected) trigger.focus({ preventScroll: true });
  }

  override render() {
    const isServer = this.selectedTargetType === "server";
    const targetLabel = isServer ? "服务器" : "数据库实例";
    const read = this.targetReads[this.selectedTargetType];
    const options = isServer ? this.servers.map((s) => ({ id: s.id, name: s.label ? `${s.host} (${s.label})` : s.host })) : this.instances;
    const selectedId = isServer ? this.selectedServerId : this.selectedInstanceId;
    const scopedReports = this.reports.filter((r) => isServerReport(r) === isServer);
    const historyPage = this.historyBrowser.select(scopedReports, (r) => `${r.name || r.title || ""} ${r.instance_name || ""} ${r.server_name || ""} ${r.id}`, (r) => `${r.name || r.title || ""} ${r.id}`);
    const hasMore = this.historyTotal === null || this.reports.length < this.historyTotal;
    const visibleOnPage = !this.historyError && this.historyBatch > 0 && historyPage.rows.some((r) => r.id === this.preview?.report.id);
    const detached = this.preview && this.preview.state !== "ready" && !visibleOnPage ? this.preview : null;
    const setCfg = (k: keyof ReportConfig, v: unknown) => { this.configForm = { ...this.configForm, [k]: v }; };
    const cfgIsServer = this.configTargetType === "server";
    const compatTypes = REPORT_TYPES.filter((t) => (t.type === "server_health") === cfgIsServer);
    const curCfgType = compatTypes.some((t) => t.type === this.configForm.type) ? this.configForm.type! : compatTypes[0].type;

    return html`<div class="page">
      <app-card variant="default">
        <div slot="header">${icons["bar-chart"]} 生成报表
          <div style="margin-top:var(--space-md);display:flex;align-items:center;gap:var(--space-md);flex-wrap:wrap;">
            <div role="group" aria-label="报表目标类型">
              <button class=${isServer ? "btn" : "btn-primary"} aria-pressed=${String(!isServer)} @click=${() => this._selectTarget("instance")}>数据库实例</button>
              <button class=${isServer ? "btn-primary" : "btn"} aria-pressed=${String(isServer)} @click=${() => this._selectTarget("server")}>服务器</button>
            </div>
            ${read === "loading" ? html`<span role="status">正在读取${targetLabel}…</span>`
              : read === "error" ? html`<span role="alert">暂时无法读取${targetLabel}。</span><button class="btn btn-refresh" @click=${() => this.loadTargets(this.selectedTargetType)}>重新读取目标</button>`
              : !options.length ? html`<span role="status">暂无可选${targetLabel}。</span>`
              : html`<select class="field-input" aria-label=${`生成报表的${targetLabel}`} @change=${(e: Event) => { const id = Number((e.target as HTMLSelectElement).value) || null; if (isServer) this.selectedServerId = id; else this.selectedInstanceId = id; }}>
                <option value="" .selected=${selectedId === null}>${isServer ? "全量巡检（所有可巡检服务器）" : "选择数据库实例"}</option>
                ${options.map((o) => html`<option value=${o.id} .selected=${o.id === selectedId}>${o.name}</option>`)}
              </select>${isServer ? html`<span>也可选择一台服务器进行单目标巡检。</span>` : ""}`}
          </div>
        </div>
        <div class="report-types-grid">${REPORT_TYPES.filter((t) => (t.type === "server_health") === isServer).map((t) => html`
          <div class="report-type-card">
            <div class="report-type-card__icon">${icons[t.icon]}</div>
            <div class="report-type-card__content"><div class="report-type-card__title">${t.title}</div><div class="report-type-card__desc">${t.desc}</div></div>
            <button class="btn" aria-label=${`生成${t.title}`} ?disabled=${this.generating || read !== "ready" || !options.length || (!isServer && !selectedId)} @click=${() => this._generateReport(t.type)}>生成</button>
          </div>`)}</div>
      </app-card>

      <app-card variant="default">
        <div slot="header" style="display:flex;align-items:center;justify-content:space-between;gap:var(--space-md);">
          <span>${icons.clock} 定时报表</span>
          <button class="btn-primary" ?disabled=${this.configsLoading || this.configsError} @click=${this._openCreateDialog}>新建计划</button>
        </div>
        ${this.configsLoading ? html`<div class="loading"><div class="skeleton" style="width:100%;height:36px;"></div></div>`
          : this.configsError ? html`<div role="alert" style="text-align:center;padding-bottom:var(--space-lg);"><app-empty-state title="定时报表读取失败" description="无法确认当前配置，请重新读取核对，勿重复创建。"></app-empty-state><button class="btn btn-refresh" @click=${() => { this.configsLoading = true; void this.loadConfigs(); }}>重新读取</button></div>`
          : this.configs.length ? html`<div class="table-container"><table class="table">
            <thead><tr><th>名称</th><th>类型</th><th>目标</th><th>计划</th><th>下次运行</th><th>状态</th><th>操作</th></tr></thead>
            <tbody>${this.configs.map((cfg) => html`<tr>
              <td class="report-title">${cfg.name}</td><td>${TYPE_LABELS[cfg.type] || cfg.type}</td>
              <td>${cfg.server_id ? `服务器 #${cfg.server_id}` : `实例 #${cfg.instance_id}`}</td><td><code>${cfg.cron}</code></td>
              <td>${cfg.next_run ? this._formatTime(cfg.next_run) : "—"}</td>
              <td><app-badge variant=${cfg.enabled ? "ok" : "neutral"}>${cfg.enabled ? "已启用" : "已停用"}</app-badge></td>
              <td><div class="actions"><button class="btn-sm action-btn" @click=${() => this._toggleConfig(cfg)}>${cfg.enabled ? "停用" : "启用"}</button><button class="btn-sm action-btn" @click=${() => this._openEditDialog(cfg)}>编辑</button><button class="btn-sm action-btn" @click=${() => this._confirmDelete(cfg)}>删除</button></div></td>
            </tr>`)}</tbody>
          </table></div>` : html`<app-empty-state title="暂无定时报表" description="新建计划后，系统会在到期时生成并保存报表。"><div slot="icon">${icons.clock}</div></app-empty-state>`}
      </app-card>

      <app-card variant="default">
        <div slot="header">${icons["file-text"]} 历史报告 <span>· ${targetLabel}</span></div>
        ${detached ? html`<div class="list-browser" role=${detached.state === "loading" || detached.state === "no-content" ? "status" : "alert"}>
          <span>${detached.state === "loading" ? `正在读取报表 #${detached.report.id} 正文…` : `报表 #${detached.report.id}：${PREVIEW_MESSAGES[detached.state]}`}</span>
          ${detached.state === "empty-response" || detached.state === "unavailable" ? html`<button class="btn btn-sm" @click=${() => void this._view(detached.report)}>重试查看</button>` : ""}
          ${detached.state !== "loading" ? html`<button class="btn btn-sm" @click=${() => void this._closePreview()}>关闭提示</button>` : ""}
        </div>` : ""}
        ${this.historyError ? html`<div class="list-browser"><span role="alert">${this.historyError.message}</span><button class="btn btn-refresh" ?disabled=${this.historyLoading !== null} @click=${this.refreshReadData}>重试历史</button></div>`
          : this.historyBatch === 0 ? html`<div role="status" class="loading">正在读取报表历史…</div>`
          : html`
            ${renderListBrowser(this.historyBrowser, historyPage.total, scopedReports.length, "报表历史", () => this.requestUpdate(), "已载入（仅检索已载入历史）")}
            <div class="list-browser">
              <span>全部类型可见历史总数：${this.historyTotal ?? "未知"} · 已读取 ${this.historyBatch} 批</span>
              <button class="btn btn-refresh" ?disabled=${this.historyLoading !== null} @click=${this.refreshReadData}>刷新历史</button>
              ${hasMore ? html`<button class="btn" ?disabled=${this.historyLoading !== null} @click=${() => this.loadHistory(true)}>${this.historyLoading === "append" ? "读取中..." : "读取下一批历史"}</button>` : ""}
            </div>
            ${historyPage.rows.length ? html`<div class="table-container"><table class="table">
              <thead><tr><th>标题</th><th style="width:100px;text-align:center;">类型</th><th style="width:70px;text-align:center;">目标类型</th><th style="width:140px;text-align:center;">目标</th><th style="width:90px;text-align:center;">状态</th><th style="width:120px;text-align:center;">创建时间</th><th style="width:140px;text-align:center;">操作</th></tr></thead>
              <tbody>${repeat(historyPage.rows, (r) => r.id, (r) => {
                const p = this.preview?.report.id === r.id ? this.preview : null;
                const btnLabel = p?.state === "loading" ? "读取中…" : p?.state === "empty-response" || p?.state === "unavailable" ? "重试查看" : "查看";
                const targetName = isServer ? r.server_name : r.instance_name;
                return html`<tr style=${this.highlightedReportId === r.id ? "background:var(--accent-subtle);" : ""}>
                  <td class="report-title">${r.name || r.title} <span style="font-size:11px;color:var(--muted);">#${r.id}</span></td>
                  <td style="text-align:center;"><span class="type-badge">${TYPE_LABELS[r.type] || r.type || "—"}</span></td>
                  <td style="text-align:center;"><span class="type-badge" style="font-size:10px;background:${isServer ? "rgba(34,197,94,0.12);color:var(--ok)" : "rgba(59,130,246,0.12);color:var(--info)"}">${isServer ? "服务器" : "实例"}</span></td>
                  <td style="text-align:center;">${targetName ? html`<span class="instance-badge">${targetName}</span>` : html`<span style="color:var(--muted);">—</span>`}</td>
                  <td style="text-align:center;"><app-badge variant=${r.status === "completed" ? "ok" : r.status === "failed" ? "danger" : "info"}>${STATUS_LABELS[r.status] || r.status}</app-badge></td>
                  <td style="text-align:center;"><span class="time-ago">${this._formatTime(r.created_at)}</span></td>
                  <td style="text-align:center;">
                    <div class="actions"><button class="btn-primary" @click=${() => this._download(r)}>下载</button><button class="btn-sm action-btn" aria-disabled=${String(p?.state === "loading")} @click=${(e: MouseEvent) => this._view(r, e.currentTarget as HTMLButtonElement)}>${btnLabel}</button></div>
                    ${p && p.state !== "ready" ? (p.state === "loading" ? html`<span role="status" class="report-view-message">正在读取正文…</span>` : html`<p class="report-view-message" role=${p.state === "no-content" ? "status" : "alert"}>${PREVIEW_MESSAGES[p.state]}</p>`) : ""}
                  </td>
                </tr>`;
              })}</tbody>
            </table></div>` : html`<app-empty-state title=${scopedReports.length ? "没有匹配的报表" : `暂无${targetLabel}历史报告`} description=${hasMore ? "可继续读取后续历史，检索仅覆盖已载入记录。" : ""}><div slot="icon">${icons["file-text"]}</div></app-empty-state>`}`}
      </app-card>

      ${this.showConfigDialog ? html`<app-dialog .open=${true} size="md" .closeOnOverlay=${false} title=${this.editingConfig ? "编辑定时报表" : "新建定时报表"} @app-dialog-close=${() => { this.showConfigDialog = false; }}>
        <app-form-field label="名称" required><input class="field-input" .value=${this.configForm.name ?? ""} @input=${(e: Event) => setCfg("name", (e.target as HTMLInputElement).value)}></app-form-field>
        <app-form-field label="Cron 表达式" required hint="例如：0 0 9 * * *"><input class="field-input" .value=${this.configForm.cron ?? ""} @input=${(e: Event) => setCfg("cron", (e.target as HTMLInputElement).value)}></app-form-field>
        <app-form-field label="目标类型" required><select class="field-input" aria-label="定时报表目标类型" .value=${this.configTargetType} @change=${(e: Event) => { const next = ((e.target as HTMLSelectElement).value === "server" ? "server" : "instance") as ReportTarget; this.configTargetType = next; const srv = next === "server"; this.configForm = { ...this.configForm, instance_id: srv ? undefined : this.instances[0]?.id, server_id: srv ? this.servers[0]?.id : undefined, type: srv ? "server_health" : "health" }; }}><option value="instance" .selected=${!cfgIsServer}>数据库实例</option><option value="server" .selected=${cfgIsServer}>服务器</option></select></app-form-field>
        <app-form-field label="报表类型" required><select class="field-input" aria-label="定时报表类型" .value=${curCfgType} @change=${(e: Event) => setCfg("type", (e.target as HTMLSelectElement).value)}>${compatTypes.map((t) => html`<option value=${t.type} .selected=${t.type === curCfgType}>${t.title}</option>`)}</select></app-form-field>
        ${cfgIsServer
          ? html`<app-form-field label="服务器" required><select class="field-input" aria-label="定时报表服务器" .value=${String(this.configForm.server_id ?? "")} @change=${(e: Event) => setCfg("server_id", Number((e.target as HTMLSelectElement).value) || undefined)}><option value="">请选择服务器</option>${this.servers.map((s) => html`<option value=${s.id} .selected=${s.id === this.configForm.server_id}>${s.host}</option>`)}</select></app-form-field>`
          : html`<app-form-field label="数据库实例" required><select class="field-input" aria-label="定时报表数据库实例" .value=${String(this.configForm.instance_id ?? "")} @change=${(e: Event) => setCfg("instance_id", Number((e.target as HTMLSelectElement).value) || undefined)}><option value="">请选择数据库实例</option>${this.instances.map((i) => html`<option value=${i.id} .selected=${i.id === this.configForm.instance_id}>${i.name}</option>`)}</select></app-form-field>`}
        ${this.notificationChannelsRead === "loading" ? html`<p role="status">正在读取可选通知通道…</p>`
          : this.notificationChannelsRead === "error" || !this.notificationChannels.length
            ? html`<p role="status">${this.notificationChannelsRead === "error" ? "暂时无法读取通知通道。" : "暂无可用的通知通道。"}通知通道可不选，可到「设置 → 平台设置 → 通知通道」配置。</p>`
            : html`<app-form-field label="通知通道" hint="可选，报告完成后投递"><select class="field-input" multiple @change=${(e: Event) => setCfg("notification_channel_ids", Array.from((e.target as HTMLSelectElement).selectedOptions, (o) => Number(o.value)))}>${this.notificationChannels.map((c) => html`<option value=${c.id} .selected=${(this.configForm.notification_channel_ids ?? []).includes(c.id)}>${c.name}</option>`)}</select></app-form-field>`}
        <div slot="footer"><button class="btn" @click=${() => { this.showConfigDialog = false; }}>取消</button><button class="btn-primary" ?disabled=${this.saving} @click=${this._saveConfig}>保存</button></div>
      </app-dialog>` : ""}

      ${this.showDeleteConfirm ? html`<app-dialog .open=${true} size="sm" title="删除定时报表" @app-dialog-close=${() => { this.showDeleteConfirm = false; }}><p>删除 “${this.deletingConfig?.name}” 后无法恢复。</p><div slot="footer"><button class="btn" @click=${() => { this.showDeleteConfirm = false; }}>取消</button><button class="btn-primary" ?disabled=${this.deleting} @click=${this._deleteConfig}>删除</button></div></app-dialog>` : ""}

      ${this.preview?.state === "ready" ? (() => {
        const { report, content } = this.preview;
        const looksHtml = /^\s*<(?:!doctype html\b|!--|[a-z][\w-]*(?:\s|\/?>))/i.test(content);
        const body = looksHtml ? html`<iframe class="report-preview-frame" title="报表正文" sandbox="" tabindex="0" data-dialog-focus-frame .srcdoc=${previewHtml(content)}></iframe>`
          : /^(?:%PDF-|JVBERi0)/.test(content.trimStart()) ? html`<p>此报表可下载后查看。</p>`
          : html`<pre class="report-preview-text">${content}</pre>`;
        return html`<app-dialog .open=${true} size="wide" title=${report.name || report.title || "报表预览"} @app-dialog-close=${this._closePreview}>${body}<div slot="footer"><button class="btn" @click=${() => this._download(report)}>下载</button><button class="btn-primary" @click=${this._closePreview}>关闭</button></div></app-dialog>`;
      })() : ""}
    </div>`;
  }
}

if (!customElements.get("reports-page")) customElements.define("reports-page", ReportsPage);
