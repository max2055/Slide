import { LitElement, css, html, nothing } from "lit";
import { live } from "lit/directives/live.js";
import { customElement, state } from "lit/decorators.js";
import { apiClient, authFetch, SESSION_EXPIRED_EVENT } from "../../../api/index.js";
import { icons } from "../../../icons.js";
import { copyTextToClipboard } from "../chat/copy-as-markdown.js";
import { sharedFieldStyles } from "../../styles/shared-field-styles.ts";
import { sharedBtnStyles } from "../../styles/shared-btn-styles.js";
import { sharedSkeletonStyles } from "../../styles/shared-skeleton-styles.js";
import { retryReadWithFocus } from "../controllers/retry-read-focus.js";
import { showToast } from "../components/app-toast-container.js";
import "../components/app-badge.js";
import "../components/app-card.js";
import "../components/app-data-table.js";
import "../components/app-dialog.js";
import "../components/app-form-field.js";
import "../components/app-notice.js";

type FeedbackStatus = "pending" | "accepted" | "resolved";
type FeedbackReadState = { status: "loading" | "ready" } | { status: "error"; message: string };
interface FeedbackItem {
  id: number; title: string; description: string; source: "manual" | "agent"; status: FeedbackStatus;
  createdBy: number | null; createdByUsername: string | null; createdAt: string; updatedAt: string;
}

const FEEDBACK_ACCESS_DENIED = "当前无法查看问题反馈，请确认登录状态和访问权限。";
const FEEDBACK_STATUSES: ReadonlyArray<{ value: FeedbackStatus; label: string }> = [
  { value: "pending", label: "未接收" }, { value: "accepted", label: "已接收" }, { value: "resolved", label: "已解决" },
];
const FEEDBACK_COLUMNS = [
  { key: "serial", label: "序号", width: "3rem" }, { key: "title", label: "标题", width: "8rem" },
  { key: "description", label: "问题描述" }, { key: "status", label: "状态", width: "6.5rem" },
  { key: "source", label: "来源", width: "5rem" }, { key: "author", label: "提交人", width: "6rem" },
  { key: "createdAt", label: "创建时间", width: "9rem" }, { key: "updatedAt", label: "更新时间", width: "9rem" },
  { key: "actions", label: "操作", width: "6.5rem" },
];

@customElement("feedback-page")
export class FeedbackPage extends LitElement {
  @state() private items: FeedbackItem[] = [];
  @state() private readState: FeedbackReadState = { status: "loading" };
  @state() private lastReadAt: string | null = null;
  @state() private saving = false;
  @state() private editorOpen = false;
  @state() private editing: FeedbackItem | null = null;
  @state() private deleteTarget: FeedbackItem | null = null;
  @state() private titleValue = "";
  @state() private descriptionValue = "";
  @state() private formError = "";
  @state() private expandedIds = new Set<number>();
  @state() private statusSavingIds = new Set<number>();
  @state() private copiedId: number | null = null;
  @state() private overflowingIds = new Set<number>();

  private descriptionObserver?: ResizeObserver;
  private copyResetTimer?: number;
  private readonly statusSavedSinceRead = new Set<number>();
  private readController?: AbortController;
  private accessGeneration = 0;
  private sessionContext = 0;

  static styles = [sharedFieldStyles, sharedBtnStyles, sharedSkeletonStyles, css`
    :host { display: block; }
    .page-header { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--space-lg); margin-bottom: var(--space-xl); }
    .page-header h1 { margin: 0 0 var(--space-xs); color: var(--text-strong); font-size: var(--text-xl); }
    .page-header p { margin: 0; color: var(--muted); font-size: var(--text-sm); }
    .table-wrap { overflow-x: auto; }
    [data-read-results]:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
    .read-error p { margin: var(--space-xs) 0; }
    .status-provenance { display: block; color: var(--muted); font-size: var(--text-xs); margin-top: var(--space-xs); }
    .header-actions { display: flex; align-items: center; gap: var(--space-sm); }
    .feedback-description { display: block; min-width: 18rem; max-width: 34rem; }
    .feedback-description__text { display: -webkit-box; overflow: hidden; overflow-wrap: anywhere; white-space: pre-wrap; line-height: 1.5; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }
    .feedback-description.is-expanded .feedback-description__text { display: block; }
    .description-toggle { margin-top: var(--space-xs); padding-inline: 0; --btn-ghost-color: var(--accent-text); }
    .description-toggle svg { width: 1em; height: 1em; }
    .serial { color: var(--muted); font-variant-numeric: tabular-nums; }
    .status-select, .field { box-sizing: border-box; width: 100%; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--input-bg, var(--card)); color: var(--text); font: inherit; }
    .status-select { min-width: 6rem; padding: var(--space-xs) var(--space-sm); cursor: pointer; }
    .field { padding: var(--space-sm) var(--space-md); }
    .status-select:focus, .field:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 2px var(--accent-subtle); }
    .status-select:disabled { cursor: wait; opacity: var(--disabled-opacity, 0.45); }
    .status-select--pending { color: var(--muted-strong); }
    .status-select--accepted { color: var(--accent-text); }
    .status-select--resolved { color: var(--ok); }
    .actions { display: inline-flex; align-items: center; gap: var(--space-xs); }
    .actions .is-copied { color: var(--ok); }
    .actions svg, .page-header svg { width: 1rem; height: 1rem; }
    textarea.field { min-height: 8rem; resize: vertical; line-height: 1.5; }
    .dialog-error { margin: 0 0 var(--space-md); color: var(--danger); font-size: var(--text-sm); }
    .delete-copy { margin: 0; color: var(--text); line-height: 1.6; }
    .delete-copy strong { color: var(--text-strong); }
    @media (max-width: 640px) {
      .page-header { align-items: stretch; flex-direction: column; }
      .page-header .btn-primary { flex: 1; justify-content: center; }
      .table-wrap { overflow-x: visible; }
      app-data-table .data-table, app-data-table .data-table tbody { display: block; width: 100%; }
      app-data-table .data-table thead { display: none; }
      app-data-table .data-table tr { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; gap: var(--space-sm) var(--space-md); padding: var(--space-md); border-bottom: 1px solid var(--border); }
      app-data-table .data-table td { min-width: 0; padding: 0; border: 0; }
      app-data-table .data-table td:nth-child(1) { grid-column: 1; grid-row: 1; }
      app-data-table .data-table td:nth-child(2) { grid-column: 2; grid-row: 1; color: var(--text-strong); font-weight: 600; }
      app-data-table .data-table td:nth-child(3) { grid-column: 1 / -1; }
      app-data-table .data-table td:nth-child(4), app-data-table .data-table td:nth-child(5), app-data-table .data-table td:nth-child(6), app-data-table .data-table td:nth-child(7), app-data-table .data-table td:nth-child(8) { grid-column: 1 / -1; color: var(--muted); }
      app-data-table .data-table td:nth-child(4)::before { content: "状态："; }
      app-data-table .data-table td:nth-child(5)::before { content: "来源："; }
      app-data-table .data-table td:nth-child(6)::before { content: "提交人："; }
      app-data-table .data-table td:nth-child(7)::before { content: "创建时间："; }
      app-data-table .data-table td:nth-child(8)::before { content: "更新时间："; }
      app-data-table .data-table td:nth-child(4) { display: flex; align-items: center; gap: var(--space-sm); }
      app-data-table .data-table td:nth-child(8) { grid-column: 3; grid-row: 1; }
      .feedback-description { min-width: 0; max-width: none; }
      .status-select { width: auto; }
    }
  `];

  connectedCallback(): void {
    super.connectedCallback();
    this.sessionContext = apiClient.getSessionContext();
    window.addEventListener("slide-permissions-loaded", this.permissionsChanged);
    window.addEventListener(SESSION_EXPIRED_EVENT, this.sessionExpired);
    window.addEventListener("storage", this.storageChanged);
    if (typeof ResizeObserver !== "undefined") this.descriptionObserver = new ResizeObserver(() => this.measureDescriptions());
    void this.load();
  }

  protected async updated(): Promise<void> {
    await this.renderRoot.querySelector<LitElement>("app-data-table")?.updateComplete;
    if (!this.isConnected) return;
    this.descriptionObserver?.disconnect();
    this.renderRoot.querySelectorAll<HTMLElement>(".feedback-description__text").forEach((el) => this.descriptionObserver?.observe(el));
    this.measureDescriptions();
  }

  private measureDescriptions(): void {
    const next = new Set<number>();
    this.renderRoot.querySelectorAll<HTMLElement>(".feedback-description__text").forEach((el) => {
      if (el.scrollHeight > Number.parseFloat(getComputedStyle(el).lineHeight) * 2 + 1) next.add(Number(el.dataset.feedbackId));
    });
    if (next.size !== this.overflowingIds.size || [...next].some((id) => !this.overflowingIds.has(id))) this.overflowingIds = next;
  }

  disconnectedCallback(): void {
    window.removeEventListener("slide-permissions-loaded", this.permissionsChanged);
    window.removeEventListener(SESSION_EXPIRED_EVENT, this.sessionExpired);
    window.removeEventListener("storage", this.storageChanged);
    this.clearAccess();
    this.descriptionObserver?.disconnect();
    super.disconnectedCallback();
  }

  private clearAccess(): void {
    this.accessGeneration++; this.sessionContext = apiClient.getSessionContext();
    this.readController?.abort(); this.readController = undefined;
    this.items = []; this.lastReadAt = null; this.statusSavedSinceRead.clear();
    this.expandedIds = new Set(); this.statusSavingIds = new Set(); this.copiedId = null;
    if (this.copyResetTimer !== undefined) { window.clearTimeout(this.copyResetTimer); this.copyResetTimer = undefined; }
    this.saving = false; this.editorOpen = false; this.editing = null; this.deleteTarget = null;
    this.titleValue = ""; this.descriptionValue = ""; this.formError = "";
  }

  private readonly sessionExpired = () => { this.clearAccess(); this.readState = { status: "error", message: FEEDBACK_ACCESS_DENIED }; };
  private readonly permissionsChanged = () => { this.sessionExpired(); if (apiClient.getToken()) void this.load(); };
  private readonly storageChanged = (e: StorageEvent) => { if (e.storageArea === localStorage && [null, "token", "permissions"].includes(e.key)) this.permissionsChanged(); };
  private ownsAccess(gen: number) { return this.isConnected && gen === this.accessGeneration && this.sessionContext === apiClient.getSessionContext(); }

  private async load(): Promise<void> {
    if (this.sessionContext !== apiClient.getSessionContext()) this.clearAccess();
    this.readController?.abort();
    const controller = new AbortController();
    this.readController = controller;
    const gen = this.accessGeneration;
    const isCurrent = () => this.readController === controller && this.ownsAccess(gen);
    this.readState = { status: "loading" };
    try {
      const res = await authFetch("/api/feedback", { cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]) });
      if (!isCurrent()) return;
      if (!res.ok) {
        const unconfirmed = res.status === 503 && (await res.json().catch(() => null))?.error === "SESSION_REFRESH_UNCONFIRMED";
        if (!isCurrent()) return;
        if (res.status === 401 || res.status === 403 || unconfirmed) this.sessionExpired();
        else this.readState = { status: "error", message: `反馈列表请求未成功（HTTP ${res.status}）。` };
        return;
      }
      const body: { feedback?: FeedbackItem[] } | null = await res.json().catch(() => null);
      if (!isCurrent()) return;
      if (!Array.isArray(body?.feedback)) { this.readState = { status: "error", message: "反馈列表响应格式无效。" }; return; }
      this.statusSavedSinceRead.clear(); this.items = body.feedback; this.lastReadAt = new Date().toISOString(); this.readState = { status: "ready" };
    } catch { if (isCurrent()) this.readState = { status: "error", message: "请求超时或网络连接中断。" }; }
    finally { if (this.readController === controller) { this.readController = undefined; if (!this.ownsAccess(gen)) this.sessionExpired(); } }
  }

  private refresh(e: Event) { if (!this.readController && !this.saving && !this.statusSavingIds.size) void retryReadWithFocus(this, e, () => this.load()); }
  private openEditor(item: FeedbackItem | null) { this.editing = item; this.titleValue = item?.title ?? ""; this.descriptionValue = item?.description ?? ""; this.formError = ""; this.editorOpen = true; }
  private closeEditor(e?: Event) { if (this.saving) { e?.preventDefault(); return; } this.editorOpen = false; this.formError = ""; }

  private async save(): Promise<void> {
    const gen = this.accessGeneration;
    if (this.saving || !this.editorOpen || !this.ownsAccess(gen)) return;
    const title = this.titleValue.trim(), description = this.descriptionValue.trim();
    if (!title || !description) { this.formError = "请填写问题标题和问题描述"; return; }
    this.saving = true; this.formError = "";
    try {
      if (this.editing) await apiClient.put(`/feedback/${this.editing.id}`, { title, description });
      else await apiClient.post("/feedback", { title, description });
      if (!this.ownsAccess(gen)) return;
      showToast(this.editing ? "问题反馈已更新" : "问题反馈已提交", "success");
      this.editorOpen = false; await this.load();
    } catch { if (this.ownsAccess(gen)) this.formError = this.editing ? "更新问题反馈失败" : "提交问题反馈失败"; }
    finally { if (this.ownsAccess(gen)) this.saving = false; }
  }

  private async deleteFeedback(): Promise<void> {
    const gen = this.accessGeneration;
    if (!this.deleteTarget || this.saving || !this.ownsAccess(gen)) return;
    this.saving = true;
    try {
      await apiClient.delete(`/feedback/${this.deleteTarget.id}`);
      if (!this.ownsAccess(gen)) return;
      showToast("问题反馈已删除", "success"); this.deleteTarget = null; await this.load();
    } catch { if (this.ownsAccess(gen)) showToast("删除问题反馈失败", "error"); }
    finally { if (this.ownsAccess(gen)) this.saving = false; }
  }

  private async copyDescription(item: FeedbackItem): Promise<void> {
    const gen = this.accessGeneration;
    if (!this.ownsAccess(gen)) return;
    if (!(await copyTextToClipboard(item.description)) || !this.ownsAccess(gen)) { if (this.ownsAccess(gen)) showToast("复制问题描述失败", "error"); return; }
    this.copiedId = item.id; showToast("问题描述已复制", "success");
    if (this.copyResetTimer !== undefined) window.clearTimeout(this.copyResetTimer);
    this.copyResetTimer = window.setTimeout(() => { this.copiedId = null; this.copyResetTimer = undefined; }, 1500);
  }

  private async updateStatus(item: FeedbackItem, status: FeedbackStatus): Promise<void> {
    const gen = this.accessGeneration;
    if (this.readState.status !== "ready" || !this.ownsAccess(gen) || status === item.status || this.statusSavingIds.has(item.id)) return;
    this.statusSavingIds = new Set([...this.statusSavingIds, item.id]);
    try {
      const res = await apiClient.put<{ feedback: FeedbackItem }>(`/feedback/${item.id}`, { title: item.title, description: item.description, status });
      if (!this.ownsAccess(gen)) return;
      this.statusSavedSinceRead.add(item.id);
      this.items = this.items.map((c) => (c.id === item.id ? res.feedback : c));
      showToast("问题状态已更新", "success");
    } catch { if (this.ownsAccess(gen)) showToast("更新问题状态失败", "error"); }
    finally {
      if (this.ownsAccess(gen)) { const next = new Set(this.statusSavingIds); next.delete(item.id); this.statusSavingIds = next; }
    }
  }

  private formatTime(v: string) { const d = new Date(v); return Number.isNaN(d.getTime()) ? "-" : d.toLocaleString("zh-CN"); }

  private rows(readOnly: boolean): Record<string, unknown>[] {
    return this.items.map((item) => {
      const expanded = this.expandedIds.has(item.id);
      return {
        serial: html`<span class="serial">${item.id}</span>`,
        title: item.title,
        description: html`<div class="feedback-description ${expanded ? "is-expanded" : ""}">
          <span class="feedback-description__text" data-feedback-id=${item.id} id="feedback-description-${item.id}">${item.description}</span>
          ${this.overflowingIds.has(item.id) ? html`<button class="btn-ghost description-toggle" type="button" aria-controls="feedback-description-${item.id}" aria-expanded=${expanded ? "true" : "false"} aria-label="${expanded ? "收起" : "展开"} ${item.title} 的问题描述" @click=${() => { const next = new Set(this.expandedIds); if (next.has(item.id)) next.delete(item.id); else next.add(item.id); this.expandedIds = next; }}>${expanded ? "收起" : "展开"} ${expanded ? icons["chevron-up"] : icons["chevron-down"]}</button>` : nothing}
        </div>`,
        status: readOnly
          ? html`<span>${FEEDBACK_STATUSES.find((o) => o.value === item.status)?.label}</span>${this.statusSavedSinceRead.has(item.id) ? html`<span class="status-provenance">读取后已保存</span>` : nothing}`
          : html`<select class="status-select status-select--${item.status}" aria-label="更新 ${item.title} 的状态" .value=${live(item.status)} .disabled=${this.statusSavingIds.has(item.id)} @change=${(e: Event) => { void this.updateStatus(item, (e.currentTarget as HTMLSelectElement).value as FeedbackStatus); }}>${FEEDBACK_STATUSES.map((o) => html`<option value=${o.value} .selected=${o.value === item.status}>${o.label}</option>`)}</select>`,
        source: html`<app-badge variant=${item.source === "agent" ? "info" : "muted"}>${item.source === "agent" ? "Agent" : "手动"}</app-badge>`,
        author: item.createdByUsername ?? "已删除用户",
        createdAt: this.formatTime(item.createdAt),
        updatedAt: this.formatTime(item.updatedAt),
        actions: html`<span class="actions">
          <button class="btn-icon ${this.copiedId === item.id ? "is-copied" : ""}" type="button" title="复制问题描述" aria-label="复制 ${item.title} 的问题描述" @click=${() => { void this.copyDescription(item); }}>${this.copiedId === item.id ? icons.check : icons.copy}</button>
          ${readOnly ? nothing : html`<button class="btn-icon" type="button" title="编辑" aria-label="编辑 ${item.title}" @click=${() => this.openEditor(item)}>${icons.pencil}</button><button class="btn-icon" type="button" title="删除" aria-label="删除 ${item.title}" @click=${() => { this.deleteTarget = item; }}>${icons.trash}</button>`}
        </span>`,
      };
    });
  }

  render() {
    const loading = this.readState.status === "loading";
    const staleAt = this.readState.status === "error" && this.items.length ? this.lastReadAt : null;
    const hasSavedRows = Boolean(staleAt && this.items.some((i) => this.statusSavedSinceRead.has(i.id)));
    return html`
      <div class="page-header">
        <div><h1>问题反馈</h1><p>提交、修改和查看问题反馈，Agent 代为记录的问题也会显示在这里。</p></div>
        <div class="header-actions">
          ${this.readState.status === "ready" ? html`<button class="btn btn-refresh" type="button" @click=${this.refresh} ?disabled=${this.saving || this.statusSavingIds.size > 0}>刷新</button>` : nothing}
          <button class="btn-primary" type="button" @click=${() => this.openEditor(null)}>${icons.plus} 新增反馈</button>
        </div>
      </div>
      <app-card .compact=${true}><section data-read-results aria-label="问题反馈列表" aria-busy=${String(loading)} tabindex="-1">
        ${this.readState.status === "error" ? html`<app-notice severity="error">
          <div class="read-error" role="alert">
            <strong>加载问题反馈失败</strong><p>${this.readState.message}</p>
            ${staleAt ? html`<p>${hasSavedRows ? html`上次成功读取列表（<time datetime=${staleAt}>${this.formatTime(staleAt)}</time>）。标记为「读取后已保存」的行包含随后保存的结果。当前仅供查看。` : html`显示上次读取成功的记录（<time datetime=${staleAt}>${this.formatTime(staleAt)}</time>），当前仅供查看。`}</p>` : nothing}
          </div>
          <button class="btn btn-refresh" type="button" data-read-retry @click=${this.refresh}>重试</button>
        </app-notice>` : nothing}
        ${this.readState.status !== "error" || staleAt ? html`<div class="table-wrap" role=${loading ? "status" : nothing} aria-label=${loading ? "正在加载问题反馈" : nothing}>
          <app-data-table .columns=${FEEDBACK_COLUMNS} .rows=${loading ? [] : this.rows(Boolean(staleAt))} .loading=${loading} .dense=${true} emptyMessage="暂无问题反馈"></app-data-table>
        </div>` : nothing}
      </section></app-card>
      <app-dialog .open=${this.editorOpen} .closable=${!this.saving} size="md" title=${this.editing ? "编辑问题反馈" : "新增问题反馈"} .closeOnOverlay=${false} @app-dialog-close=${this.closeEditor}>
        ${this.formError ? html`<p class="dialog-error" role="alert">${this.formError}</p>` : nothing}
        <app-form-field label="问题标题" .required=${true}><input class="field" maxlength="160" .value=${this.titleValue} @input=${(e: Event) => { this.titleValue = (e.target as HTMLInputElement).value; }}></app-form-field>
        <app-form-field label="问题描述" hint="请说明遇到的现象、预期结果和必要的复现条件" .required=${true}><textarea class="field" maxlength="5000" .value=${this.descriptionValue} @input=${(e: Event) => { this.descriptionValue = (e.target as HTMLTextAreaElement).value; }}></textarea></app-form-field>
        <button slot="footer" class="btn" type="button" @click=${this.closeEditor} .disabled=${this.saving}>取消</button>
        <button slot="footer" class="btn-primary" type="button" @click=${this.save} .disabled=${this.saving}>${icons.save} ${this.saving ? "保存中" : "保存"}</button>
      </app-dialog>
      <app-dialog .open=${Boolean(this.deleteTarget)} size="sm" title="删除问题反馈" @app-dialog-close=${() => { if (!this.saving) this.deleteTarget = null; }}>
        <p class="delete-copy">确定删除“<strong>${this.deleteTarget?.title ?? ""}</strong>”吗？此操作无法撤销。</p>
        <button slot="footer" class="btn" type="button" @click=${() => { this.deleteTarget = null; }} .disabled=${this.saving}>取消</button>
        <button slot="footer" class="btn-primary btn-danger" type="button" @click=${this.deleteFeedback} .disabled=${this.saving}>${icons.trash} ${this.saving ? "删除中" : "删除"}</button>
      </app-dialog>
    `;
  }
}

declare global { interface HTMLElementTagNameMap { "feedback-page": FeedbackPage; } }
