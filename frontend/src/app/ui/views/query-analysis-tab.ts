import { LitElement, html, css, nothing } from "lit";
import { sharedBtnStyles } from "../../styles/shared-btn-styles.ts";
import { customElement, state, property } from "lit/decorators.js";
import { renderIcon } from "../../../icons.js";
import { authFetch } from '../../../api/index.js';

interface QanRow {
  fingerprint: string;
  sql_text?: string | null;
  calls: number;
  avg_time_ms: number;
  max_time_ms: number;
  total_time_ms: number;
  rows_examined: number;
}

interface ExplainNode {
  "Node Type"?: string;
  "Table Name"?: string;
  "Plan Rows"?: number;
  "Startup Cost"?: number;
  "Total Cost"?: number;
  "Actual Rows"?: number;
  "Actual Total Time"?: number;
  "Plans"?: ExplainNode[];
  "Index Name"?: string;
  ["Filter"]?: string;
  ["Output"]?: string[];
}

@customElement("query-analysis-tab")
export class QueryAnalysisTab extends LitElement {
  static styles = [sharedBtnStyles, css`
    :host { display: block; }
    .qan-layout { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
    @media (max-width: 1200px) { .qan-layout { grid-template-columns: 1fr; } }

    .panel {
      background: var(--card, #fff);
      border: 1px solid var(--border, #e5e7eb);
      border-radius: var(--radius-lg, 8px);
      overflow: hidden;
    }
    .panel-header .icon {
      width: 16px; height: 16px;
      display: inline-flex; vertical-align: middle;
      margin-right: 4px;
    }
    .panel-header {
      padding: 12px 16px;
      border-bottom: 1px solid var(--border, #e5e7eb);
      font-size: 14px;
      font-weight: 600;
      color: var(--text-strong, #111);
    }
    .panel-body { padding: 12px; }

    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th {
      text-align: left; padding: 8px 10px;
      font-weight: 600; color: var(--muted, #6b7280);
      border-bottom: 1px solid var(--border, #e5e7eb);
      white-space: nowrap; cursor: pointer;
    }
    td { padding: 8px 10px; border-bottom: 1px solid var(--border, #e5e7eb); }
    tr:hover { background: var(--bg-hover, #f9fafb); }
    tr.selected { background: var(--accent-subtle, #eff6ff); }

    .fingerprint {
      max-width: 300px; overflow: hidden; text-overflow: ellipsis;
      white-space: nowrap; font-family: monospace; font-size: 11px;
    }
    .time-high { color: var(--danger, #ef4444); font-weight: 600; }
    .time-mid { color: var(--warn, #f59e0b); font-weight: 600; }

    /* EXPLAIN tree */
    .tree-node { margin-left: 16px; border-left: 1px solid var(--border, #e5e7eb); padding-left: 12px; }
    .tree-node-header {
      display: flex; align-items: center; gap: 8px; padding: 4px 8px;
      border-radius: var(--radius-sm, 4px); cursor: pointer;
    }
    .tree-node-header:hover { background: var(--bg-hover, #f9fafb); }
    .tree-node-header .node-type { font-size: 13px; font-weight: 600; }
    .tree-node-header .table-name { font-size: 12px; color: var(--accent-text); }
    .tree-node-meta { font-size: 11px; color: var(--muted, #6b7280); margin-left: 8px; }
    .tag { padding: 1px 6px; border-radius: 3px; font-size: 10px; font-weight: 600; }
    .tag-danger { background: var(--danger-subtle); color: var(--danger); }
    .tag-warn { background: var(--warn-subtle); color: var(--warn); }
    .tag-info { background: var(--info-subtle); color: var(--info); }

    .empty { padding: 40px; text-align: center; color: var(--muted, #6b7280); }
    .loading { padding: 20px; text-align: center; color: var(--muted, #6b7280); }
    pre { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 12px; }
  `];

  @property({ type: Number }) instanceId = 0;
  @state() private qanData: QanRow[] = [];
  @state() private explainPlan: any = null;
  @state() private selectedQuery: QanRow | null = null;
  @state() private loading = false;
  @state() private qanError = "";
  @state() private qanLoaded = false;
  @state() private explainLoading = false;
  @state() private explainError = "";
  private explainRequest = 0;
  private qanRequest = 0;
  @state() private sortField: keyof QanRow = "total_time_ms";
  @state() private sortDir: "asc" | "desc" = "desc";

  private readonly accessChanged = () => {
    this.resetQan();
    this.qanError = '权限或登录状态已变更，请重新读取查询分析';
  };

  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener('slide-permissions-loaded', this.accessChanged);
    window.addEventListener('slide-session-expired', this.accessChanged);
  }

  private resetQan() {
    this.qanRequest++;
    this.qanData = [];
    this.loading = false;
    this.qanError = '';
    this.qanLoaded = false;
    this.selectedQuery = null;
    this.clearExplain();
  }

  override willUpdate(changed: Map<string, unknown>) {
    if (changed.has("instanceId")) {
      this.resetQan();
      if (this.instanceId) void this.loadQanData();
    }
  }

  override disconnectedCallback() {
    window.removeEventListener('slide-permissions-loaded', this.accessChanged);
    window.removeEventListener('slide-session-expired', this.accessChanged);
    this.resetQan();
    super.disconnectedCallback();
  }

  private clearExplain() {
    this.explainRequest++;
    this.explainPlan = null;
    this.explainError = "";
    this.explainLoading = false;
  }

  private _authHeaders(): Record<string, string> {
    const token = localStorage.getItem("token");
    return token ? { Authorization: `Bearer ${token}` } : {};
  }

  private async loadQanData() {
    if (!this.instanceId) return;
    this.resetQan();
    const request = this.qanRequest;
    const instanceId = this.instanceId;
    const current = () => request === this.qanRequest && instanceId === this.instanceId;
    this.loading = true;
    let failure = '查询分析读取失败';
    try {
      const res = await authFetch(`/api/database/instances/${instanceId}/qan?limit=50`, {
        headers: this._authHeaders(), signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        if ([401, 403].includes(res.status)) failure = '当前无法访问此资源的查询分析，请确认登录和权限';
        else if (data?.code === 'SLIDE_DIAGNOSIS_CONNECTION_UNAVAILABLE') failure = 'Slide 诊断连接未建立';
        else if (data?.error === 'SOURCE_PERMISSION_DENIED') failure = '数据库账号无权读取查询分析来源';
        else if (data?.error === 'SOURCE_UNAVAILABLE') failure = '查询分析统计来源未就绪';
        throw new Error();
      }
      const rows = await res.json();
      if (!Array.isArray(rows)) throw new Error('Invalid QAN response');
      if (current()) { this.qanData = this.sortedRows(rows); this.qanLoaded = true; }
    } catch { if (current()) this.qanError = failure; }
    finally { if (current()) this.loading = false; }
  }

  private async loadExplain(row: QanRow) {
    const request = this.explainRequest;
    const instanceId = this.instanceId;
    const current = () => request === this.explainRequest && instanceId === this.instanceId && row === this.selectedQuery;
    this.explainLoading = true;
    try {
      const res = await authFetch(
        `/api/database/instances/${instanceId}/explain?sql=${encodeURIComponent(row.sql_text!)}`,
        { headers: this._authHeaders() }
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const result = await res.json();
      if (!result?.plan || typeof result.plan !== 'object' || result.plan.error) throw new Error('无可用计划');
      if (current()) this.explainPlan = result;
    } catch (e) {
      if (current()) {
        this.explainPlan = null;
        this.explainError = `执行计划加载失败${e instanceof Error && /^HTTP \d+$/.test(e.message) ? `（${e.message}）` : ''}，请重新选择查询重试`;
      }
    } finally { if (current()) this.explainLoading = false; }
  }

  private _selectQuery(row: QanRow) {
    this.clearExplain();
    this.selectedQuery = row;
    if (!row.sql_text?.trim()) {
      this.explainError = '没有可执行的语句文本，无法生成执行计划；指纹仅用于展示和定位';
      return;
    }
    return this.loadExplain(row);
  }

  private _sort(field: keyof QanRow) {
    if (this.sortField === field) {
      this.sortDir = this.sortDir === "desc" ? "asc" : "desc";
    } else {
      this.sortField = field;
      this.sortDir = "desc";
    }
    this.qanData = this.sortedRows(this.qanData);
  }

  private sortedRows(rows: QanRow[]) {
    const field = this.sortField;
    return [...rows].sort((a, b) => {
      const first = Number(a[field]), second = Number(b[field]);
      return this.sortDir === "desc" ? second - first : first - second;
    });
  }

  private _timeClass(ms: number) {
    if (ms > 1000) return "time-high";
    if (ms > 100) return "time-mid";
    return "";
  }

  private _renderExplainNode(node: ExplainNode, depth: number = 0): ReturnType<typeof html> {
    const nodeType = node["Node Type"] || "Unknown";
    const table = node["Table Name"] || node["Index Name"] || "";
    const rows = node["Plan Rows"] || node["Actual Rows"];
    const cost = node["Total Cost"];

    let tagClass = "tag-info";
    if (nodeType === "Seq Scan" || nodeType === "ALL") tagClass = "tag-danger";
    else if (nodeType.includes("Sort") || nodeType === "Materialize") tagClass = "tag-warn";

    const children = node["Plans"] || [];

    return html`
      <div class="tree-node" style="margin-left: ${depth > 0 ? 0 : 0}px">
        <div class="tree-node-header" @click=${(e: Event) => {
          const el = (e.currentTarget as HTMLElement).nextElementSibling as HTMLElement;
          if (el) el.style.display = el.style.display === "none" ? "" : "none";
        }}>
          <span class="tag ${tagClass}">${nodeType}</span>
          ${table ? html`<span class="table-name">${table}</span>` : ""}
          ${cost !== undefined ? html`<span class="tree-node-meta">cost=${cost}</span>` : ""}
          ${rows !== undefined ? html`<span class="tree-node-meta">rows≈${rows}</span>` : ""}
        </div>
        ${children.length > 0 ? html`
          <div>${children.map(c => this._renderExplainNode(c, depth + 1))}</div>
        ` : ""}
      </div>
    `;
  }

  override render() {
    return html`
      <div class="qan-layout">
        <!-- QAN Fingerprint Table -->
        <div class="panel">
          <div class="panel-header">
            ${renderIcon('search')} 查询指纹分析 ${this.qanData.length ? `(${this.qanData.length})` : ""}
          </div>
          <div class="panel-body">
            ${this.loading ? html`<div class="loading" role="status">正在读取查询分析…</div>` :
              this.qanError ? html`<div role="alert">${this.qanError} <button class="btn btn-refresh" @click=${this.loadQanData}>重试查询分析</button></div>` :
              !this.qanLoaded ? nothing :
              this.qanData.length === 0 ? html`<div class="empty">没有已记录的查询指纹</div>` :
              html`
            <table>
              <thead>
                <tr>
                  <th style="width:40%;text-align:center">指纹</th>
                  <th @click=${() => this._sort("calls")}>调用次数 ${this.sortField === "calls" ? (this.sortDir === "desc" ? "↓" : "↑") : ""}</th>
                  <th @click=${() => this._sort("avg_time_ms")}>平均耗时 ${this.sortField === "avg_time_ms" ? (this.sortDir === "desc" ? "↓" : "↑") : ""}</th>
                  <th @click=${() => this._sort("total_time_ms")}>总耗时 ${this.sortField === "total_time_ms" ? (this.sortDir === "desc" ? "↓" : "↑") : ""}</th>
                  <th @click=${() => this._sort("rows_examined")}>行扫描 ${this.sortField === "rows_examined" ? (this.sortDir === "desc" ? "↓" : "↑") : ""}</th>
                </tr>
              </thead>
              <tbody>
                ${this.qanData.map(row => html`
                  <tr class="${this.selectedQuery === row ? 'selected' : ''}"
                      tabindex="0" aria-selected=${this.selectedQuery === row}
                      @keydown=${(event: KeyboardEvent) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); void this._selectQuery(row); } }}
                      @click=${() => this._selectQuery(row)}>
                    <td style="text-align:center"><div class="fingerprint" title=${row.fingerprint}>${row.fingerprint.substring(0, 80)}</div></td>
                    <td>${row.calls.toLocaleString()}</td>
                    <td class="${this._timeClass(row.avg_time_ms)}">${row.avg_time_ms}ms</td>
                    <td class="${this._timeClass(row.total_time_ms)}">${row.total_time_ms}ms</td>
                    <td>${row.rows_examined.toLocaleString()}</td>
                  </tr>
                `)}
              </tbody>
            </table>
            `}
          </div>
        </div>

        <!-- EXPLAIN Tree -->
        <div class="panel">
          <div class="panel-header">
            ${renderIcon('bar-chart')} 执行计划 ${this.selectedQuery ? "— " + this.selectedQuery.fingerprint.substring(0, 40) + "..." : ""}
          </div>
          <div class="panel-body" aria-live="polite" aria-busy=${this.explainLoading}>
            ${this.explainLoading ? html`<div class="loading">加载执行计划...</div>` :
              !this.selectedQuery ? (this.qanData.length ? html`<div class="empty">选择左侧查询查看执行计划</div>` : nothing) :
              this.explainError ? html`<div class="empty" role="status">${this.explainError}</div>` :
              !this.explainPlan ? html`<div class="empty">无法获取执行计划</div>` :
              this.explainPlan.db_type !== 'postgresql' && !this.explainPlan.plan['Node Type'] ?
                html`<pre>${JSON.stringify(this.explainPlan.plan, null, 2)}</pre>` :
              Array.isArray(this.explainPlan.plan) ?
                this.explainPlan.plan.map((n: ExplainNode & { Plan?: ExplainNode }) => this._renderExplainNode(n.Plan ?? n, 0)) :
                this._renderExplainNode(this.explainPlan.plan, 0)
            }
          </div>
        </div>
      </div>
    `;
  }
}
