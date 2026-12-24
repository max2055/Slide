import { LitElement, html, css } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { nothing } from "lit-html";
import { authFetch } from "../../../api/index.js";
import { sharedFieldStyles } from "../../styles/shared-field-styles.ts";
import { sharedBtnStyles } from "../../styles/shared-btn-styles.ts";
import { sharedDetailViewStyles } from "../../styles/shared-view-styles.ts";
import { investigationEntryHref } from "../controllers/investigation-entry.js";

const OBSERVATION_WINDOW_MS = 5 * 60_000;
const POLL_INTERVAL_MS = 3000;
const MAX_ERROR_DELAY_MS = 30_000;
const RANGE_HOURS: Record<string, number> = { "1h": 1, "6h": 6, "24h": 24, "7d": 168 };
const LEVEL_LABELS: Record<string, string> = { info: "INFO", warning: "WARNING", error: "ERROR", critical: "CRITICAL" };
const SOURCE_LABELS: Record<string, string> = { mysql_slow: "慢查询", mysql_error: "错误日志", pg_log: "数据库异常信号", other: "其他" };

interface LogEntry {
  id: number; instance_id: number; log_level: "info" | "warning" | "error" | "critical";
  source: "mysql_slow" | "mysql_error" | "pg_log" | "other"; message: string; raw_content: string | null;
  detected_patterns: Array<{ pattern: string; severity: string; message: string }> | null; collected_at: string; created_at: string;
}
interface LogStats {
  total: number; by_level: { info: number; warning: number; error: number; critical: number };
  by_pattern: Array<{ pattern: string; count: number }>; trend: Array<{ time: string; count: number }>;
}

const getToken = () => localStorage.getItem("token");

@customElement("database-log-tab")
export class DatabaseLogTab extends LitElement {
  static styles = [sharedFieldStyles, sharedBtnStyles, sharedDetailViewStyles, css`
    :host { animation: none; }
    .header { margin-bottom: 16px; padding-bottom: 0; border-bottom: 0; gap: var(--space-sm); }
    .header h2 { font-size: 16px; font-weight: 600; color: var(--text-strong); margin: 0; }
    .header-actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .stats-row { display: flex; flex-wrap: wrap; gap: var(--space-sm); margin-bottom: var(--space-md); font-size: 12px; color: var(--muted); }
    .stats-row strong { color: var(--text-strong); font-size: 14px; }
    .stats-row span { white-space: nowrap; }
    .scope-note { font-size: 12px; color: var(--muted); overflow-wrap: anywhere; }
    .filter-bar { display: flex; align-items: center; gap: 8px; margin-bottom: 16px; flex-wrap: wrap; }
    .filter-bar label { font-size: 13px; color: var(--muted); }
    .filter-bar select, .filter-bar input { padding: 6px 12px; border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--card); color: var(--text); font-size: 13px; outline: none; }
    .filter-bar input { min-width: 0; max-width: 100%; box-sizing: border-box; }
    .filter-bar select:focus, .filter-bar input:focus { border-color: var(--border-strong); }
    .table-container { overflow-x: auto; border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--card); }
    .table-container:focus-visible { outline: 2px solid var(--accent); }
    .table { width: 100%; min-width: 680px; border-collapse: collapse; font-size: 13px; }
    .table th { padding: 8px 12px; text-align: left; font-size: 12px; color: var(--muted); border-bottom: 1px solid var(--border); background: var(--bg-tertiary); font-weight: 600; white-space: nowrap; }
    .table td { padding: 8px 12px; border-bottom: 1px solid var(--border); vertical-align: middle; }
    .table tbody tr { transition: background 0.15s; }
    .table tbody tr:hover, .table tbody tr.selected { background: var(--bg-secondary); }
    .level-badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 500; white-space: nowrap; }
    .level-info { background: var(--info-subtle); color: var(--info); }
    .level-warning { background: var(--warn-subtle); color: var(--warn); }
    .level-error, .level-critical { background: var(--danger-subtle); color: var(--danger); }
    .level-critical { font-weight: 700; }
    .pattern-tag { display: inline-block; padding: 1px 6px; border-radius: var(--radius-sm); font-size: 10px; background: var(--bg-tertiary); color: var(--muted); margin-right: 4px; white-space: nowrap; }
    .source-label { font-size: 11px; color: var(--muted); white-space: nowrap; }
    .message-cell { max-width: 400px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; cursor: pointer; }
    .message-cell:hover { color: var(--text-strong); }
    button.message-cell { display: block; width: 100%; border: 0; background: transparent; padding: 0; text-align: left; color: var(--text); font: inherit; }
    .empty-state { text-align: center; padding: 60px 20px; color: var(--muted); font-size: 14px; }
    .empty-state .empty-icon { font-size: 36px; margin-bottom: 12px; opacity: 0.5; }
    .loading { display: block; min-height: 0; text-align: center; padding: 40px; }
    .error { text-align: center; padding: 40px; color: var(--danger); }
    .loading-state { display: flex; align-items: center; justify-content: center; gap: 10px; padding: 24px; color: var(--muted); font-size: 14px; }
    .expanded-row td { padding: 12px 16px; background: var(--bg-elevated); }
    .raw-content { position: sticky; left: var(--space-sm); box-sizing: border-box; max-width: calc(100vw - 64px); font-family: "SF Mono", "Fira Code", "Consolas", monospace; font-size: 12px; white-space: pre-wrap; word-break: break-all; max-height: 300px; overflow-y: auto; color: var(--text); background: var(--card); padding: 12px; border-radius: var(--radius-md); border: 1px solid var(--border); }
    .pagination { display: flex; align-items: center; justify-content: center; gap: 12px; margin-top: 16px; padding: 12px; flex-wrap: wrap; }
    .pagination-info { font-size: 13px; color: var(--muted); }
  `];

  @property({ type: Number }) instanceId!: number;
  @property({ attribute: false }) heading = "数据库日志";
  @property({ attribute: false }) sourceNotice = "";
  @state() private logs: LogEntry[] = [];
  @state() private stats: LogStats | null = null;
  @state() private loading = true;
  @state() private error: string | null = null;
  @state() private selectedIds = new Set<number>();
  @state() private expandedId: number | null = null;
  @state() private filterLevel = "all";
  @state() private filterTimeRange = "24h";
  @state() private filterKeyword = "";
  @state() private offset = 0;
  @state() private total: number | null = null;
  @state() private analysisLoading = false;
  @state() private analysisId: number | null = null;
  @state() private analysisStatus: "pending" | "running" | "completed" | "failed" = "pending";
  @state() private analysisResult: any = null;
  @state() private analysisError: string | null = null;
  @state() private observationPaused = false;
  @state() private observationMessage: string | null = null;
  @state() private accessInvalidated = false;
  @state() private statsError = "";

  private readonly limit = 50;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private pollDeadline: ReturnType<typeof setTimeout> | null = null;
  private pollController: AbortController | null = null;
  private pollVersion = 0;
  private logRequest = 0;
  private statsRequest = 0;
  private contextVersion = 0;
  private queryWindow: { startTime: string; endTime: string } | null = null;

  private onAccessChanged = () => {
    this.accessInvalidated = true; this.resetContext();
    this.error = "权限或登录状态已变更，请重新打开资源后读取日志"; this.loading = false;
  };
  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener("slide-permissions-loaded", this.onAccessChanged);
    window.addEventListener("slide-session-expired", this.onAccessChanged);
  }
  override disconnectedCallback() {
    this.resetContext();
    window.removeEventListener("slide-permissions-loaded", this.onAccessChanged);
    window.removeEventListener("slide-session-expired", this.onAccessChanged);
    super.disconnectedCallback();
  }
  override willUpdate(changed: Map<string, unknown>) {
    if (!changed.has("instanceId")) return;
    this.accessInvalidated = false; this.filterKeyword = ""; this.resetContext();
    if (this.instanceId) { void this.loadLogs(); void this.loadStats(); }
  }

  private resetContext() {
    ++this.contextVersion; ++this.logRequest; ++this.statsRequest;
    this.offset = 0; this.logs = []; this.total = null; this.stats = null; this.statsError = "";
    this.queryWindow = null; this.selectedIds = new Set(); this.expandedId = null;
    this._closeAnalysisResult();
  }
  private _authHeaders(): Record<string, string> { const t = getToken(); return t ? { Authorization: `Bearer ${t}` } : {}; }

  async loadLogs() {
    if (!this.instanceId || this.accessInvalidated) return;
    const req = ++this.logRequest, id = this.instanceId, ctx = this.contextVersion;
    const current = () => req === this.logRequest && id === this.instanceId && ctx === this.contextVersion;
    this.loading = true; this.error = null; this.logs = []; this.total = null; this.selectedIds = new Set(); this.expandedId = null;
    if (this.filterTimeRange !== "all") {
      const now = Date.now(), hrs = RANGE_HOURS[this.filterTimeRange] ?? 24;
      this.queryWindow ??= { startTime: new Date(now - hrs * 3_600_000).toISOString(), endTime: new Date(now).toISOString() };
    }
    try {
      const params = new URLSearchParams({ instanceId: String(id), limit: String(this.limit), offset: String(this.offset), ...this.queryWindow });
      if (this.filterLevel !== "all") params.set("level", this.filterLevel);
      const res = await authFetch(`/api/logs?${params}`, { headers: this._authHeaders(), signal: AbortSignal.timeout(15000) });
      if (!current()) return;
      if ([401, 403].includes(res.status)) { this.onAccessChanged(); return; }
      if (!res.ok) throw new Error();
      const data = await res.json();
      if (!current()) return;
      if (!Array.isArray(data?.logs) || !Number.isInteger(data.total) || data.total < 0) throw new Error();
      this.logs = data.logs; this.total = data.total;
    } catch { if (current()) this.error = "日志列表读取失败"; }
    finally { if (current()) this.loading = false; }
  }

  async loadStats() {
    if (!this.instanceId || this.accessInvalidated) return;
    const req = ++this.statsRequest, id = this.instanceId, ctx = this.contextVersion;
    const current = () => req === this.statsRequest && id === this.instanceId && ctx === this.contextVersion;
    this.stats = null; this.statsError = "";
    if (this.filterTimeRange === "all") return;
    try {
      const res = await authFetch(`/api/logs/stats?instanceId=${id}&hours=${RANGE_HOURS[this.filterTimeRange] ?? 24}`, { headers: this._authHeaders(), signal: AbortSignal.timeout(15000) });
      if (!current()) return;
      if ([401, 403].includes(res.status)) { this.onAccessChanged(); return; }
      if (!res.ok) throw new Error();
      const data = await res.json(), byLevel = data?.by_level;
      const count = (v: unknown) => { const n = typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v; if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) throw new Error(); return n; };
      const stats: LogStats = { total: count(data?.total), by_level: { info: count(byLevel?.info), warning: count(byLevel?.warning), error: count(byLevel?.error), critical: count(byLevel?.critical) }, by_pattern: data.by_pattern, trend: data.trend };
      if (current()) this.stats = stats;
    } catch { if (current()) this.statsError = "统计暂不可用，不能据此判断日志数量或健康"; }
  }

  private _handleFilterChange() { this.resetContext(); void this.loadLogs(); void this.loadStats(); }

  private _investigationWindow(): { from: string; to: string } | { error: string } {
    const nowMs = Date.now(), maxSpanMs = 31 * 86_400_000, padMs = 5 * 60_000;
    const times = this.logs.filter((l) => this.selectedIds.has(l.id)).map((l) => Date.parse(l.collected_at || l.created_at)).filter(Number.isFinite);
    if (times.length) {
      const minMs = Math.min(...times), maxMs = Math.max(...times);
      if (minMs > nowMs || maxMs > nowMs) return { error: "所选日志包含晚于当前时间的记录，无法构造合法调查时间窗口，请刷新后重选。" };
      const spanMs = maxMs - minMs;
      if (spanMs > maxSpanMs) return { error: "所选日志跨度超过 31 天上限，请缩小日志选择范围后再前往正式调查。" };
      const budget = maxSpanMs - spanMs, maxAfter = Math.min(padMs, Math.max(0, nowMs - maxMs));
      const afterPad = spanMs === 0 ? Math.min(maxAfter, budget) : Math.min(maxAfter, Math.floor(budget / 2));
      const beforePad = Math.min(padMs, Math.max(0, budget - afterPad));
      const toMs = maxMs + afterPad, fromMs = minMs - beforePad >= toMs ? toMs - 60_000 : minMs - beforePad;
      return { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString() };
    }
    if (this.queryWindow) {
      const s = Date.parse(this.queryWindow.startTime), e = Date.parse(this.queryWindow.endTime);
      if (Number.isFinite(s) && Number.isFinite(e)) {
        const toMs = Math.min(nowMs, e), fromMs = Math.max(toMs - maxSpanMs, Math.min(s, toMs - 60_000));
        return { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString() };
      }
    }
    return { from: new Date(nowMs - 3_600_000).toISOString(), to: new Date(nowMs).toISOString() };
  }

  private _openFormalInvestigation() {
    if (!this.selectedIds.size || !this.instanceId || this.analysisLoading || this.observationPaused || this.accessInvalidated) return;
    this.analysisError = null;
    const range = this._investigationWindow();
    if ("error" in range) { this.analysisError = range.error; return; }
    const pathname = location.pathname.replace(/\/$/, "");
    const basePath = pathname.endsWith("/instance-detail") ? pathname.slice(0, -"/instance-detail".length) : "";
    const href = investigationEntryHref({
      schemaVersion: 1, resourceRefs: [{ type: "instance", id: this.instanceId, role: "primary" }],
      from: range.from, to: range.to, sourceEventIds: [],
      returnTo: `${basePath}/instance-detail?id=${encodeURIComponent(String(this.instanceId))}&detailTab=logs`,
    });
    window.history.pushState({}, "", href);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }

  private _startPolling(id: number) {
    this._stopPolling();
    const ctx = this.contextVersion, instId = this.instanceId, ver = this.pollVersion;
    const deadline = performance.now() + OBSERVATION_WINDOW_MS;
    const current = () => ver === this.pollVersion && ctx === this.contextVersion && instId === this.instanceId && this.analysisId === id && this.isConnected;
    this.observationPaused = false; this.observationMessage = null; this.analysisLoading = true;
    let errors = 0;
    const pause = (msg: string) => { if (!current()) return; this._stopPolling(); this.observationPaused = true; this.observationMessage = msg; this.analysisLoading = false; };
    const expire = () => pause("已达到 5 分钟观察截止，任务状态未知。任务可能仍在运行，可继续查询原任务；不会重新提交分析。");
    this.pollDeadline = setTimeout(expire, OBSERVATION_WINDOW_MS);
    const poll = async () => {
      if (!current()) return;
      if (performance.now() >= deadline) { expire(); return; }
      this.pollTimer = null;
      const controller = new AbortController();
      this.pollController = controller;
      let delay = POLL_INTERVAL_MS;
      try {
        const res = await authFetch(`/api/logs/analysis/${id}`, { headers: this._authHeaders(), signal: controller.signal });
        if (!current()) return;
        if (performance.now() >= deadline) { expire(); return; }
        if (res.status === 401 || res.status === 403) { this.onAccessChanged(); return; }
        if (!res.ok) throw new Error();
        const data = await res.json();
        if (!current()) return;
        if (performance.now() >= deadline) { expire(); return; }
        if (data?.status === "unknown") { pause("任务状态未知，可继续查询原任务；不会重新提交分析。"); return; }
        if (!["pending", "running", "completed", "failed"].includes(data?.status)) throw new Error();
        this.analysisStatus = data.status; this.observationMessage = null; errors = 0;
        if (data.status === "completed") { this._stopPolling(); this.analysisLoading = false; this.analysisResult = data.result || data; }
        else if (data.status === "failed") { this._stopPolling(); this.analysisLoading = false; this.analysisError = data.error_message || "分析失败"; }
      } catch {
        if (!current()) return;
        if (performance.now() >= deadline) { expire(); return; }
        errors++;
        delay = Math.min(MAX_ERROR_DELAY_MS, POLL_INTERVAL_MS * 2 ** Math.min(errors, 4));
        this.observationMessage = `暂时无法查询任务状态，${delay / 1000} 秒后重试；本轮观察最多 5 分钟。`;
      } finally { if (this.pollController === controller) this.pollController = null; }
      if (current()) this.pollTimer = setTimeout(poll, Math.min(delay, Math.max(0, deadline - performance.now())));
    };
    this.pollTimer = setTimeout(poll, POLL_INTERVAL_MS);
  }

  private _stopPolling() {
    ++this.pollVersion;
    if (this.pollTimer !== null) clearTimeout(this.pollTimer);
    if (this.pollDeadline !== null) clearTimeout(this.pollDeadline);
    this.pollController?.abort();
    this.pollTimer = null; this.pollDeadline = null; this.pollController = null;
  }

  private _closeAnalysisResult() {
    this._stopPolling();
    this.analysisId = null; this.analysisStatus = "pending"; this.analysisResult = null;
    this.analysisError = null; this.analysisLoading = false; this.observationPaused = false; this.observationMessage = null;
  }

  private _formatTime(s: string) { try { return new Date(s).toLocaleString("zh-CN"); } catch { return s; } }

  private _renderAnalysisSection() {
    if (!this.analysisId) return html``;
    if (this.observationPaused) {
      return html`<div style="margin-top:var(--space-md);padding:var(--space-md);border:1px solid var(--border);border-radius:var(--radius-md);"><p role="status">${this.observationMessage}</p><button class="btn" @click=${() => { if (this.analysisId && !this.accessInvalidated) this._startPolling(this.analysisId); }}>继续查询</button><button class="btn" @click=${this._closeAnalysisResult}>关闭</button></div>`;
    }
    if (this.analysisStatus === "pending" || this.analysisStatus === "running") {
      return html`<div style="margin-top:16px;"><div class="loading-state"><div class="spinner"></div><span role="status">${this.observationMessage || "AI 日志分析进行中（本轮最多观察 5 分钟）..."}</span></div></div>`;
    }
    if (this.analysisStatus === "failed") {
      return html`<div style="margin-top:16px;padding:12px;background:var(--danger-subtle);border:1px solid var(--danger);border-radius:var(--radius-md);color:var(--danger);font-size:14px;display:flex;align-items:center;justify-content:space-between;"><span>AI 分析失败: ${this.analysisError || "未知错误"}</span><button class="btn" @click=${this._closeAnalysisResult}>关闭</button></div>`;
    }
    const r = this.analysisResult;
    if (!r) return html``;
    return html`<div style="margin-top:16px;">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;"><span style="font-size:14px;font-weight:600;color:var(--text-strong);">AI 分析结果</span><button class="btn" @click=${this._closeAnalysisResult}>关闭</button></div>
      <div style="padding:16px;background:var(--card);border:1px solid var(--border);border-radius:var(--radius-lg);">
        ${r.summary ? html`<div style="margin-bottom:16px;padding:12px;background:var(--bg-elevated);border-radius:var(--radius-md);border:1px solid var(--border);"><strong style="color:var(--text-strong);">摘要</strong><p style="margin:8px 0 0;font-size:14px;color:var(--text);line-height:1.6;">${String(r.summary)}</p></div>` : nothing}
        ${Object.entries(r).filter(([k]) => k !== "summary").map(([k, v]) => Array.isArray(v)
          ? html`<div style="margin-bottom:12px;"><strong style="color:var(--text-strong);font-size:13px;">${k}</strong><ul style="margin:6px 0 0 20px;font-size:13px;color:var(--text);line-height:1.8;">${v.map((it: any) => html`<li>${typeof it === "object" && it !== null ? Object.entries(it).map(([ik, iv]) => `${ik}: ${String(iv)}`).join("; ") : String(it)}</li>`)}</ul></div>`
          : typeof v === "object" && v !== null
            ? html`<div style="margin-bottom:12px;"><strong style="color:var(--text-strong);font-size:13px;">${k}</strong><pre style="margin:6px 0 0;padding:10px;background:var(--bg-elevated);border-radius:var(--radius-sm);font-size:12px;color:var(--text);white-space:pre-wrap;overflow-x:auto;">${JSON.stringify(v, null, 2)}</pre></div>`
            : html`<div style="margin-bottom:8px;font-size:13px;"><strong style="color:var(--text-strong);">${k}:</strong> <span style="color:var(--text);">${String(v)}</span></div>`)}
      </div>
    </div>`;
  }

  override render() {
    if (!this.instanceId) return html`<div class="page"><div class="empty-state">请选择一个数据库实例</div></div>`;
    const kw = this.filterKeyword.trim().toLowerCase();
    const filtered = kw ? this.logs.filter((l) => l.message.toLowerCase().includes(kw) || Boolean(l.raw_content?.toLowerCase().includes(kw))) : this.logs;
    return html`<div class="page">
      <div class="header">
        <h2>${this.heading}</h2>
        <div class="header-actions">
          <button aria-busy=${String(this.loading)} class="btn btn-refresh" ?disabled=${this.loading || this.accessInvalidated} @click=${() => { this.queryWindow = null; void this.loadLogs(); void this.loadStats(); }}>刷新</button>
          <button type="button" class="btn-primary" title="旧版日志 AI 分析写入已退役，点击携带所选日志时间范围前往正式调查工作台" ?disabled=${!this.selectedIds.size || this.analysisLoading || this.observationPaused || this.accessInvalidated} @click=${this._openFormalInvestigation}>前往正式调查 (${this.selectedIds.size})</button>
        </div>
      </div>
      ${this.sourceNotice ? html`<p class="scope-note" role="status">${this.sourceNotice}</p>` : nothing}
      ${this.analysisError && !this.analysisId ? html`<p class="error" role="alert">${this.analysisError}</p>` : nothing}
      ${!this.accessInvalidated && this.filterTimeRange !== "all" ? (this.statsError ? html`<p class="scope-note" role="alert">${this.statsError} <button class="btn btn-refresh" @click=${this.loadStats}>重试范围统计</button></p>` : !this.stats ? html`<p class="scope-note" role="status">正在读取范围统计…</p>` : html`<div class="stats-row" aria-label="范围日志统计"><span>范围统计（全部级别）</span><span>总计 <strong>${this.stats.total}</strong></span><span>ERROR <strong>${this.stats.by_level.error}</strong></span><span>WARNING <strong>${this.stats.by_level.warning}</strong></span><span>CRITICAL <strong>${this.stats.by_level.critical}</strong></span></div>`) : nothing}

      <div class="filter-bar">
        <label>级别:</label>
        <select aria-label="日志级别" ?disabled=${this.accessInvalidated} @change=${(e: Event) => { this.filterLevel = (e.target as HTMLSelectElement).value; this._handleFilterChange(); }}>
          ${[["all", "不限"], ["info", "INFO"], ["warning", "WARNING"], ["error", "ERROR"], ["critical", "CRITICAL"]].map(([v, l]) => html`<option value=${v} ?selected=${this.filterLevel === v}>${l}</option>`)}
        </select>
        <label>时间范围:</label>
        <select aria-label="日志时间范围" ?disabled=${this.accessInvalidated} @change=${(e: Event) => { this.filterTimeRange = (e.target as HTMLSelectElement).value; this._handleFilterChange(); }}>
          ${[["1h", "最近 1 小时"], ["6h", "最近 6 小时"], ["24h", "最近 24 小时"], ["7d", "最近 7 天"], ["all", "不限"]].map(([v, l]) => html`<option value=${v} ?selected=${this.filterTimeRange === v}>${l}</option>`)}
        </select>
        <input type="text" placeholder="在本批日志中搜索…" aria-label="本批日志关键字" .value=${this.filterKeyword} @input=${(e: Event) => { this.filterKeyword = (e.target as HTMLInputElement).value; this.selectedIds = new Set(); this.expandedId = null; }} @keydown=${(e: KeyboardEvent) => { if (e.key === "Enter") { this.selectedIds = new Set(); this.expandedId = null; } }} />
        <button class="btn" @click=${() => { this.selectedIds = new Set(); this.expandedId = null; }}>搜索</button>
      </div>

      ${this.total !== null ? html`<p class="scope-note">关键字仅过滤本批 ${this.logs.length} 条，范围内共 ${this.total} 条${this.filterLevel === "all" ? "" : "（所选级别）"}。${this.queryWindow ? `查询范围：${this._formatTime(this.queryWindow.startTime)} — ${this._formatTime(this.queryWindow.endTime)}` : ""}</p>` : nothing}
      ${this.error ? html`<p class="error" role="alert">${this.error} ${this.accessInvalidated ? nothing : html`<button class="btn btn-refresh" @click=${this.loadLogs}>重试日志列表</button>`}</p>`
        : this.loading ? html`<div class="loading" role="status">加载日志数据...</div>`
        : !this.logs.length ? html`<div class="empty-state"><div class="empty-icon">&#x1F4C4;</div><div>${this.total ? "当前页没有日志记录" : "当前范围没有日志记录"}</div></div>`
        : !filtered.length ? html`<div class="empty-state"><div>未找到符合条件的日志</div></div>`
        : html`<div class="table-container" tabindex="0" role="region" aria-label="日志列表，可横向滚动"><table class="table">
          <thead><tr>
            <th style="width:40px;text-align:center"><input type="checkbox" aria-label="选择本批日志" @change=${(e: Event) => { this.selectedIds = (e.target as HTMLInputElement).checked ? new Set(filtered.map((l) => l.id)) : new Set(); }} .checked=${this.selectedIds.size === filtered.length && filtered.length > 0}></th>
            <th style="width:160px;text-align:center">时间</th><th style="width:80px;text-align:center">级别</th><th style="width:80px;text-align:center">来源</th><th>消息</th><th style="width:120px;text-align:center">模式</th>
          </tr></thead>
          <tbody>${filtered.map((log) => html`
            <tr class=${this.selectedIds.has(log.id) ? "selected" : ""}>
              <td style="text-align:center"><input type="checkbox" aria-label=${`选择日志 ${log.id}`} .checked=${this.selectedIds.has(log.id)} @change=${() => { const next = new Set(this.selectedIds); if (next.has(log.id)) next.delete(log.id); else next.add(log.id); this.selectedIds = next; }}></td>
              <td style="white-space:nowrap;font-size:12px;color:var(--muted);text-align:center"><time datetime=${log.collected_at} title=${this._formatTime(log.collected_at)}>${this._formatTime(log.collected_at)}</time></td>
              <td style="text-align:center"><span class="level-badge level-${log.log_level}">${LEVEL_LABELS[log.log_level] || log.log_level}</span></td>
              <td style="text-align:center"><span class="source-label">${SOURCE_LABELS[log.source] || log.source}</span></td>
              <td><button class="message-cell" aria-expanded=${this.expandedId === log.id} aria-label=${`查看日志全文：${log.message}`} @click=${() => { this.expandedId = this.expandedId === log.id ? null : log.id; }} title=${log.message}>${log.message.length <= 100 ? log.message : `${log.message.slice(0, 100)}...`}</button></td>
              <td style="text-align:center">${log.detected_patterns?.length ? log.detected_patterns.map((p) => html`<span class="pattern-tag">${p.pattern}</span>`) : html`<span style="color:var(--muted);font-size:11px;">-</span>`}</td>
            </tr>
            ${this.expandedId === log.id ? html`<tr class="expanded-row"><td colspan="6"><div style="font-size:12px;color:var(--muted);margin-bottom:6px;">完整内容</div><div class="raw-content">${log.raw_content || log.message}</div></td></tr>` : nothing}`)}</tbody>
        </table></div>`}
      ${this.total !== null && (this.offset > 0 || this.total > this.limit) ? html`<div class="pagination">
        <button class="btn" ?disabled=${this.offset === 0} @click=${() => { this.offset = Math.max(0, this.offset - this.limit); void this.loadLogs(); }}>上一页</button>
        <span class="pagination-info">${this.logs.length ? this.offset + 1 : 0} - ${this.logs.length ? this.offset + this.logs.length : 0} / ${this.total}</span>
        <button class="btn" ?disabled=${this.offset + this.limit >= this.total} @click=${() => { this.offset += this.limit; void this.loadLogs(); }}>下一页</button>
      </div>` : nothing}
      ${this._renderAnalysisSection()}
    </div>`;
  }
}

if (!customElements.get("database-log-tab")) customElements.define("database-log-tab", DatabaseLogTab);
