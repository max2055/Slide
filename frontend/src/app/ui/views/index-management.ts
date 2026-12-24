import { LitElement, html, css } from "lit";
import { customElement, state, property } from "lit/decorators.js";
import { authFetch } from "../../../api/index.js";
import { sharedBtnStyles } from "../../styles/shared-btn-styles.ts";
import { sharedPageHostStyles, sharedTableStyles } from "../../styles/shared-view-styles.ts";
import { ListBrowser, renderListBrowser, listBrowserStyles } from "../components/list-browser.js";
import { evidenceTime, evidenceTimeState } from "./health-score-state.js";

interface DatabaseInstance { id: number; name: string; db_type: string; host: string; port: number; database_name: string; status: string; health_status: string; }
interface IndexRow { id: number; table_name: string; index_name: string; column_name: string; seq_in_index: number; non_unique: number; cardinality: number; sub_part: number | null; nullable: string; index_type: string; comment: string | null; collected_at: string; is_unused: boolean; }
interface RedundancyReportRow { id: number; table_name: string; redundant_index: string; covered_by_index: string; reason: string; created_at: string; }

const INDEX_SECTIONS = { indexes: { suffix: "", label: "索引列表" }, redundancy: { suffix: "/redundancy", label: "冗余索引" }, unused: { suffix: "/unused", label: "未使用索引" } } as const;
type IndexSection = keyof typeof INDEX_SECTIONS;
type IndexRead = { state: "loading" | "ready" } | { state: "error"; message: string };
type IndexUsageEvidence = { status: "available" | "no-evidence" | "no-snapshot" | "unsupported"; source?: "mysql-performance-schema" | "postgresql-pg-stat-user-indexes"; observedAt?: string; covered?: number };
const indexIdentity = (r: IndexRow) => JSON.stringify([r.table_name, r.index_name]);
const fmtCardinality = (c: number) => (c >= 1_000_000 ? `${(c / 1_000_000).toFixed(1)}M` : c >= 1000 ? `${(c / 1000).toFixed(1)}K` : String(c));

@customElement("index-management-page")
export class IndexManagementPage extends LitElement {
  static styles = [listBrowserStyles, sharedBtnStyles, sharedPageHostStyles, sharedTableStyles, css`
    .card { background: var(--card); border: 1px solid var(--border); border-radius: var(--radius-lg); overflow: hidden; margin-bottom: var(--space-lg); }
    .card-header { display: flex; justify-content: space-between; align-items: center; padding: var(--space-md) var(--space-lg); border-bottom: 1px solid var(--border); background: var(--bg-elevated); flex-wrap: wrap; gap: var(--space-md); }
    .card-title { font-size: var(--text-lg); font-weight: 600; letter-spacing: -0.02em; color: var(--text-strong); }
    .toolbar { display: flex; align-items: center; gap: var(--space-sm); padding: var(--space-md) var(--space-lg); border-bottom: 1px solid var(--border); background: var(--bg-elevated); flex-wrap: wrap; }
    .select { padding: var(--space-sm) 34px var(--space-sm) var(--space-md); border-radius: var(--radius-sm); font-size: var(--text-sm); border: 1px solid var(--border); background-color: var(--input-bg, var(--card)); color: var(--text); min-width: 200px; }
    .table td { vertical-align: top; }
    .tag { display: inline-flex; align-items: center; padding: var(--space-xs) var(--space-sm); border-radius: var(--radius-sm); font-size: var(--text-xs); font-weight: 600; }
    .tag.green { background: rgba(34, 197, 94, 0.12); color: var(--ok); }
    .tag.blue { background: rgba(59, 130, 246, 0.12); color: var(--info); }
    .tag.gray { background: rgba(107, 114, 128, 0.12); color: var(--muted); }
    .redundant-card { border: 1px solid var(--danger); border-left: 4px solid var(--danger); border-radius: var(--radius-sm); padding: var(--space-md) var(--space-lg); margin-bottom: var(--space-sm); background: var(--danger-subtle); }
    .redundant-card__title { font-size: var(--text-base); font-weight: 600; color: var(--danger); margin-bottom: var(--space-xs); }
    .redundant-card__desc { font-size: var(--text-sm); color: var(--text); }
    .redundant-card__desc code { background: rgba(0, 0, 0, 0.08); padding: var(--space-xs); border-radius: var(--radius-sm); font-size: var(--text-sm); }
    .expand-icon { transition: transform var(--duration-normal) var(--ease-out); }
    [aria-expanded="true"] > .expand-icon { transform: rotate(90deg); }
    .expanded-content { background: var(--bg-elevated); }
    .expanded-content .table td { padding: var(--space-sm) var(--space-md) var(--space-sm) 28px; font-size: var(--text-sm); }
    .spinner { display: inline-block; animation: spin 0.6s linear infinite; }
    .stats-row { display: flex; gap: var(--space-md); padding: var(--space-md) var(--space-lg); border-bottom: 1px solid var(--border); flex-wrap: wrap; }
    .stat-item { font-size: var(--text-sm); color: var(--muted); }
    .stat-item span { font-weight: 700; color: var(--text-strong); margin-right: var(--space-xs); }
    .msg { padding: var(--space-md) var(--space-lg); font-size: var(--text-base); border-bottom: 1px solid var(--border); }
    .msg.success { color: var(--ok); background: rgba(34, 197, 94, 0.08); }
    .msg.error { color: var(--danger); background: var(--danger-subtle); }
    .unused-badge { display: inline-flex; align-items: center; padding: var(--space-xs) var(--space-sm); border-radius: var(--radius-sm); font-size: 10px; font-weight: 600; background: rgba(107, 114, 128, 0.12); color: var(--muted); margin-left: var(--space-xs); }
  `];

  @property({ type: Number }) instanceId: number | null = null;
  @state() private instances: DatabaseInstance[] = [];
  @state() private selectedInstanceId: number | null = null;
  @state() private indexes: IndexRow[] = [];
  @state() private redundancyReport: RedundancyReportRow[] = [];
  @state() private unusedIndexes: IndexRow[] = [];
  @state() private usageEvidence: IndexUsageEvidence | null = null;
  @state() private selectedTable = "";
  @state() private readAt: string | null = null;
  @state() private indexReads: Partial<Record<IndexSection, IndexRead>> = {};
  @state() private instancesError = "";
  @state() private accessError = "";
  @state() private collecting = false;
  @state() private message = "";
  @state() private msgType: "success" | "error" = "success";
  @state() private expandedIndex: string | null = null;
  @state() private tables: string[] = [];

  private indexBrowser = new ListBrowser();
  private unusedBrowser = new ListBrowser();
  private redundancyBrowser = new ListBrowser();
  private indexRequest = 0;
  private instancesRequest = 0;
  private operationVersion = 0;
  private ageTimer?: ReturnType<typeof setInterval>;

  private authHeaders(): Record<string, string> { const t = localStorage.getItem("token"); return t ? { Authorization: `Bearer ${t}` } : {}; }

  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener("slide-permissions-loaded", this.accessChanged);
    window.addEventListener("slide-session-expired", this.accessChanged);
    this.ageTimer = setInterval(() => this.requestUpdate(), 30_000);
  }
  override disconnectedCallback() {
    this.indexRequest++; this.instancesRequest++; this.operationVersion++;
    window.removeEventListener("slide-permissions-loaded", this.accessChanged);
    window.removeEventListener("slide-session-expired", this.accessChanged);
    clearInterval(this.ageTimer);
    super.disconnectedCallback();
  }
  override willUpdate(changed: Map<string, unknown>) {
    if (!changed.has("instanceId")) return;
    this.instancesRequest++;
    this.selectInstance(this.instanceId);
    if (!this.instanceId) void this.loadInstances();
  }

  private selectInstance(id: number | null) {
    this.operationVersion++; this.collecting = false; this.message = ""; this.accessError = "";
    this.selectedInstanceId = id; this.selectedTable = "";
    this.indexBrowser.page = this.unusedBrowser.page = this.redundancyBrowser.page = 1;
    void this.loadIndexes();
  }

  private readonly accessChanged = () => {
    this.instancesRequest++; this.operationVersion++; this.collecting = false; this.message = ""; this.instances = [];
    this.resetIndexReads();
    this.accessError = "索引访问权限或登录状态已变更，请重新读取";
  };

  private async loadInstances() {
    const req = ++this.instancesRequest;
    this.instancesError = "";
    try {
      const res = await authFetch("/api/database/instances", { headers: this.authHeaders(), signal: AbortSignal.timeout(15000) });
      if (!res.ok) throw new Error();
      const list = await res.json();
      if (!Array.isArray(list)) throw new Error();
      if (req !== this.instancesRequest) return;
      this.instances = list;
      this.selectInstance(list.find((i) => i.id === this.selectedInstanceId)?.id ?? list[0]?.id ?? null);
    } catch { if (req === this.instancesRequest) this.instancesError = "数据库实例清单读取失败，请确认登录和查看权限"; }
  }

  private resetIndexReads() {
    this.indexRequest++; this.indexes = []; this.unusedIndexes = []; this.redundancyReport = [];
    this.tables = []; this.expandedIndex = null; this.readAt = null; this.indexReads = {}; this.usageEvidence = null;
  }

  private async loadIndexes() {
    this.resetIndexReads(); this.accessError = "";
    if (!this.selectedInstanceId) return;
    await Promise.all((Object.keys(INDEX_SECTIONS) as IndexSection[]).map((s) => this.loadIndexSection(s)));
  }

  private async loadIndexSection(section: IndexSection) {
    const id = this.selectedInstanceId, instId = this.instanceId, req = this.indexRequest;
    if (!id || this.indexReads[section]?.state === "loading") return;
    const current = () => req === this.indexRequest && id === this.selectedInstanceId && instId === this.instanceId;
    const { suffix, label } = INDEX_SECTIONS[section];
    this.indexReads = { ...this.indexReads, [section]: { state: "loading" } };
    try {
      const res = await authFetch(`/api/indexes/${id}${suffix}`, { headers: this.authHeaders(), signal: AbortSignal.timeout(15000) });
      if (!current()) return;
      if ([401, 403, 404].includes(res.status)) { this.accessChanged(); this.accessError = "索引不可访问，请确认登录和查看权限"; return; }
      if (!res.ok) throw new Error();
      const rows = await res.json();
      if (!Array.isArray(rows) || !current()) { if (current()) throw new Error(); return; }
      if (section === "indexes") { this.indexes = rows; this.readAt = new Date().toISOString(); this.tables = [...new Set(this.indexes.map((r) => r.table_name))].sort(); }
      else if (section === "redundancy") this.redundancyReport = rows;
      else {
        this.unusedIndexes = rows;
        try { const ev = res.headers.get("x-slide-index-usage"); this.usageEvidence = ev ? JSON.parse(ev) : null; }
        catch { this.usageEvidence = null; }
      }
      this.indexReads = { ...this.indexReads, [section]: { state: "ready" } };
    } catch { if (current()) this.indexReads = { ...this.indexReads, [section]: { state: "error", message: `${label}读取失败` } }; }
  }

  private renderReadStatus(section: IndexSection) {
    const read = this.indexReads[section];
    if (read?.state === "error") return html`<p role="alert">${read.message} <button class="btn btn-refresh" @click=${() => this.loadIndexSection(section)}>重试${INDEX_SECTIONS[section].label}</button></p>`;
    if (read?.state === "loading") return html`<p class="loading" role="status">正在读取${INDEX_SECTIONS[section].label}…</p>`;
    return "";
  }

  private async collectIndexes() {
    const id = this.selectedInstanceId;
    if (!id || this.collecting || this.accessError) return;
    const ver = ++this.operationVersion;
    const current = () => ver === this.operationVersion && id === this.selectedInstanceId && (!this.instanceId || this.instanceId === id);
    this.collecting = true; this.message = "";
    try {
      const res = await authFetch(`/api/index/collect/${id}`, { method: "POST", headers: { ...this.authHeaders(), "Content-Type": "application/json" }, body: "{}" });
      const data = await res.json();
      if (!current()) return;
      if (res.ok && data.success) { this.msgType = "success"; this.message = `采集完成：${data.data.collected} 条记录，${data.data.indexes} 个索引，${data.data.tables} 张表`; void this.loadIndexes(); }
      else { this.msgType = "error"; this.message = data.error || "采集失败"; }
    } catch (e: any) { if (current()) { this.msgType = "error"; this.message = e.message || "采集请求失败"; } }
    if (current()) this.collecting = false;
  }

  private async detectRedundancy() {
    const id = this.selectedInstanceId;
    if (!id || this.collecting || this.accessError) return;
    const ver = ++this.operationVersion;
    const current = () => ver === this.operationVersion && id === this.selectedInstanceId && (!this.instanceId || this.instanceId === id);
    this.collecting = true; this.message = "";
    try {
      const res = await authFetch(`/api/index/detect/${id}`, { method: "POST", headers: { ...this.authHeaders(), "Content-Type": "application/json" } });
      const data = await res.json();
      if (!current()) return;
      if (!res.ok || data.error) { this.msgType = "error"; this.message = data.error || `检测失败 (HTTP ${res.status})`; }
      else if (Array.isArray(data)) { this.msgType = "success"; this.message = `检测完成：发现 ${data.length} 个冗余索引`; await this.loadIndexes(); }
    } catch (e: any) { if (current()) { this.msgType = "error"; this.message = e.message || "检测请求失败"; } }
    if (current()) this.collecting = false;
  }

  private getGroupedIndexes(): Map<string, IndexRow[]> {
    const filtered = this.selectedTable ? this.indexes.filter((i) => i.table_name === this.selectedTable) : this.indexes;
    const grouped = new Map<string, IndexRow[]>();
    for (const r of filtered) { const k = indexIdentity(r); const l = grouped.get(k) ?? []; l.push(r); grouped.set(k, l); }
    for (const rows of grouped.values()) rows.sort((a, b) => a.seq_in_index - b.seq_in_index);
    return grouped;
  }

  private renderUsageEvidence() {
    if (this.indexReads.unused?.state !== "ready") return "";
    const ev = this.usageEvidence;
    if (ev?.status === "unsupported") return html`<p role="status">当前数据库未提供未使用索引统计，使用情况未知。</p>`;
    if (ev?.status === "no-snapshot") return html`<p role="status">请先采集索引，当前没有可核对使用情况的快照。</p>`;
    if (ev?.source !== "mysql-performance-schema" && ev?.source !== "postgresql-pg-stat-user-indexes") return html`<p role="status">未获得可核对的原生使用统计，使用情况未知。</p>`;
    const mysql = ev.source === "mysql-performance-schema";
    return html`<p role="status">未使用统计来源：${mysql ? "MySQL performance_schema 表索引 I/O 计数" : "PostgreSQL pg_stat_user_indexes 扫描计数"} · 读取：${evidenceTime(ev.observedAt)}。范围为${mysql ? "当前配置库" : "当前连接库"}中与索引快照同名且提供原生计数的非主键索引，数据库统计窗口起点未知。${ev.status === "available" ? `本次覆盖 ${ev.covered} 个索引，零计数标为未使用。` : "本次没有可匹配的计数，使用情况未知。"}</p>`;
  }

  override render() {
    const ready = (s: IndexSection) => this.indexReads[s]?.state === "ready";
    const count = (s: IndexSection, v: number | string) => (ready(s) ? v : this.indexReads[s]?.state === "loading" ? "读取中" : "未知");
    const selectedInst = this.instances.find((i) => i.id === this.selectedInstanceId);
    const filtered = this.selectedTable ? this.indexes.filter((i) => i.table_name === this.selectedTable) : this.indexes;
    const grouped = this.getGroupedIndexes();
    const usageKnown = this.usageEvidence?.status === "available";
    const unusedRows = usageKnown ? [...new Map(this.unusedIndexes.map((r) => [indexIdentity(r), r])).values()] : [];
    const unusedSet = new Set(unusedRows.map(indexIdentity));
    const indexCount = new Set(this.indexes.map(indexIdentity)).size;
    const oldestAt = this.indexes.length ? this.indexes.reduce((o, r) => (Date.parse(r.collected_at) < Date.parse(o) ? r.collected_at : o), this.indexes[0].collected_at) : null;
    const indexPage = this.indexBrowser.select([...grouped.entries()], ([, rows]) => `${rows[0].table_name} ${rows[0].index_name} ${rows.map((r) => r.column_name).join(", ")}`, ([, rows]) => `${rows[0].table_name}.${rows[0].index_name}`);
    const unusedPage = this.unusedBrowser.select(unusedRows, (r) => `${r.table_name} ${r.index_name}`, (r) => `${r.table_name}.${r.index_name}`);
    const redundancyPage = this.redundancyBrowser.select(this.redundancyReport, (r) => `${r.table_name} ${r.redundant_index} ${r.covered_by_index}`, (r) => `${r.table_name}.${r.redundant_index}`);

    return html`<div class="page">
      <div class="card">
        <div class="card-header">
          <span class="card-title">索引管理</span>
          <div style="display:flex;gap:var(--space-sm);align-items:center;flex-wrap:wrap;">
            ${!this.instanceId ? html`<select class="select" .value=${this.selectedInstanceId?.toString() || ""} @change=${(e: Event) => this.selectInstance(Number((e.target as HTMLSelectElement).value))}>${this.instances.map((inst) => html`<option value=${inst.id}>${inst.name} (${inst.host}:${inst.port})</option>`)}</select>` : ""}
            ${selectedInst ? html`<span class="instance-badge">${selectedInst.database_name || "未指定数据库"}</span>` : ""}
            <button class="btn-primary" aria-busy=${this.collecting} ?disabled=${this.collecting || !this.selectedInstanceId || Boolean(this.accessError)} @click=${this.collectIndexes}>${this.collecting ? html`<span class="spinner" aria-hidden="true">&#8987;</span> 采集中...` : "采集索引"}</button>
          </div>
        </div>
        ${this.instancesError ? html`<p role="alert">${this.instancesError} <button class="btn btn-refresh" @click=${this.loadInstances}>重试读取实例清单</button></p>` : ""}
        ${this.accessError ? html`<p role="alert">${this.accessError} <button class="btn btn-refresh" @click=${() => (this.instanceId ? this.loadIndexes() : this.loadInstances())}>重试读取索引</button></p>` : ""}
        ${this.message ? html`<div class="msg ${this.msgType}">${this.message}</div>` : ""}
        <p style="padding:var(--space-md);color:var(--muted);font-size:var(--text-sm);overflow-wrap:anywhere;">
          来源：已存索引采集记录 · 观测：${evidenceTime(oldestAt)} · ${evidenceTimeState(oldestAt)} · 读取：${evidenceTime(this.readAt)}<br>
          范围：采集时配置范围中有索引记录的表（历史未保存库名）；不含无索引的表/视图。当前配置：${selectedInst ? selectedInst.database_name || "未指定" : "未读取"}，不能据此确认历史库名。索引按表名＋索引名去重，列记录不重复计数；与容量全部可见非系统库、结构快照范围不同。
        </p>
        <div class="stats-row">
          <div class="stat-item"><span>${count("indexes", indexCount)}</span> 索引</div>
          <div class="stat-item"><span>${count("indexes", this.tables.length)}</span> 有索引的表</div>
          <div class="stat-item"><span style="color:var(--warn);">${count("redundancy", this.redundancyReport.length)}</span> 冗余</div>
          <div class="stat-item"><span style="color:var(--muted);">${count("unused", usageKnown ? unusedRows.length : "未知")}</span> 未使用</div>
        </div>
        ${this.renderReadStatus("redundancy")}${this.renderReadStatus("unused")}${this.renderUsageEvidence()}
      </div>

      ${this.redundancyReport.length ? html`<div class="card">
        <div class="card-header"><span class="card-title" style="color:var(--danger);">冗余索引警告 (${this.redundancyReport.length})</span></div>
        ${renderListBrowser(this.redundancyBrowser, redundancyPage.total, this.redundancyReport.length, "冗余索引", () => this.requestUpdate())}
        <div style="padding:var(--space-md) var(--space-lg);">${redundancyPage.rows.map((r) => html`<div class="redundant-card">
          <div class="redundant-card__title">${r.table_name} / ${r.redundant_index}</div>
          <div class="redundant-card__desc">索引 <code>${r.redundant_index}</code> 被 <code>${r.covered_by_index}</code> 覆盖 — 可考虑删除</div>
          <div style="font-size:var(--text-xs);color:var(--muted);margin-top:4px;">${r.reason}</div>
        </div>`)}</div>
      </div>` : ""}

      ${unusedRows.length ? html`<div class="card">
        <div class="card-header"><span class="card-title">未使用索引 (${unusedRows.length})</span></div>
        ${renderListBrowser(this.unusedBrowser, unusedPage.total, unusedRows.length, "未使用索引", () => this.requestUpdate())}
        <div class="table-container"><table class="table"><thead><tr><th>表名</th><th>索引名</th><th>类型</th><th>状态</th></tr></thead>
          <tbody>${unusedPage.rows.map((u) => html`<tr><td>${u.table_name}</td><td>${u.index_name}</td><td>${u.index_type}</td><td><span class="tag gray">未使用</span></td></tr>`)}</tbody>
        </table></div>
      </div>` : ""}

      ${ready("indexes") && (this.tables.length || this.selectedTable) ? html`<div class="card"><div class="toolbar">
        <label style="font-size:var(--text-sm);color:var(--muted);">筛选表：</label>
        <select class="select" aria-label="筛选表" .value=${this.selectedTable} @change=${(e: Event) => { this.selectedTable = (e.target as HTMLSelectElement).value; this.indexBrowser.page = 1; this.expandedIndex = null; }}>
          <option value="">不限</option>${[...new Set([...this.tables, this.selectedTable].filter(Boolean))].map((t) => html`<option value=${t}>${t}</option>`)}
        </select>
        <span style="font-size:var(--text-sm);color:var(--muted);">显示 ${filtered.length} 条记录</span>
      </div></div>` : ""}

      <div class="card">
        <div class="card-header"><span class="card-title">${this.selectedTable ? `索引列表 — ${this.selectedTable}` : "索引列表"}</span></div>
        ${ready("indexes") ? renderListBrowser(this.indexBrowser, indexPage.total, indexCount, "索引", () => this.requestUpdate()) : ""}
        ${!ready("indexes") ? this.renderReadStatus("indexes")
          : !grouped.size ? html`<div class="empty"><div class="empty__content"><div class="empty__icon">&#128270;</div><div class="empty__title">${indexCount ? "没有匹配的索引" : "暂无索引数据"}</div>${!indexCount ? html`<div class="empty__desc">当前实例没有已保存的索引记录</div>` : ""}</div></div>`
          : html`<div class="table-container"><table class="table">
            <thead><tr><th style="width:24px;text-align:center;"></th><th>表名</th><th>索引名</th><th>列</th><th>类型</th><th>基数</th><th>唯一</th></tr></thead>
            <tbody>${indexPage.rows.map(([key, rows]) => {
              const first = rows[0], expanded = this.expandedIndex === key;
              return html`<tr>
                <td style="text-align:center;"><button aria-label=${`展开索引 ${first.table_name}.${first.index_name}`} aria-expanded=${expanded} class="btn-icon" @click=${() => { this.expandedIndex = expanded ? null : key; }}><span class="expand-icon" aria-hidden="true">&#9654;</span></button></td>
                <td>${first.table_name}</td>
                <td>${first.index_name}${unusedSet.has(indexIdentity(first)) ? html`<span class="unused-badge">未使用</span>` : ""}</td>
                <td>${rows.map((r) => r.column_name).join(", ")}</td><td>${first.index_type}</td><td>${fmtCardinality(first.cardinality)}</td>
                <td>${first.non_unique === 0 ? html`<span class="tag green">UNIQUE</span>` : first.index_name === "PRIMARY" ? html`<span class="tag blue">PRIMARY</span>` : html`<span class="tag gray">NON-UNIQUE</span>`}</td>
              </tr>${expanded ? html`<tr class="expanded-content"><td colspan="7"><table class="table">
                <thead><tr><th>顺序</th><th>列名</th><th>可空</th><th>基数</th><th>前缀长度</th><th>注释</th></tr></thead>
                <tbody>${rows.map((r) => html`<tr><td>${r.seq_in_index}</td><td>${r.column_name}</td><td>${r.nullable}</td><td>${fmtCardinality(r.cardinality)}</td><td>${r.sub_part ?? "-"}</td><td>${r.comment || "-"}</td></tr>`)}</tbody>
              </table></td></tr>` : ""}`;
            })}</tbody>
          </table></div>`}
      </div>
    </div>`;
  }
}

declare global { interface HTMLElementTagNameMap { "index-management-page": IndexManagementPage; } }
