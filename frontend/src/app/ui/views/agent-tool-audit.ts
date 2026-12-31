import { sharedFieldStyles } from "../../styles/shared-field-styles.ts";
import { sharedCenterListStyles } from '../../styles/shared-view-styles.ts';
import { LitElement, css, html, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { apiClient } from '../../../api/index.js';
import { icons } from '../../../icons.js';
import { formatDate } from '../format-config.js';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.js';
import { showToast } from '../components/app-toast-container.js';
import '../components/app-badge.js';
import '../components/app-card.js';
import '../components/app-data-table.js';
import '../components/app-dialog.js';
import '../components/app-empty-state.js';
import '../components/app-form-field.js';
import '../components/app-notice.js';

interface AuditRecord {
  id: number; phase: 'decision' | 'result' | 'discovery'; actorId: number; actorUsername: string | null;
  agentId: string; requestId: string; toolName: string; allowed: boolean; reasonCode: string;
  resource: unknown; approvalId: number | null; createdAt: string; policySnapshot?: unknown;
  args?: unknown; result?: unknown; relatedRecordId?: number | null;
}

const phaseLabels = { decision: '权限决策', result: '执行结果', discovery: '工具发现' };
const toolLabel = (r: AuditRecord) => (r.phase === 'discovery' ? '可用工具目录' : r.toolName);
const accessLabel = (r: AuditRecord) => (r.phase === 'discovery' ? '可见' : r.allowed ? '允许' : '拒绝');
const formatJson = (v: unknown) => (v == null ? '未提供' : JSON.stringify(v, null, 2));

@customElement('agent-tool-audit-page')
export class AgentToolAuditPage extends LitElement {
  @property({ type: Boolean }) embedded = false;
  @state() private records: AuditRecord[] = [];
  @state() private loading = true;
  @state() private loadError = '';
  @state() private detailLoading = false;
  @state() private detailId: number | null = null;
  @state() private selected: AuditRecord | null = null;
  @state() private nextCursor: number | null = null;
  @state() private cursor: number | undefined;
  @state() private cursorStack: Array<number | undefined> = [];
  @state() private toolName = '';
  @state() private actorId = '';
  @state() private phase = '';
  @state() private allowed = '';
  @state() private from = '';
  @state() private to = '';
  private listGeneration = 0;
  private detailGeneration = 0;

  private notifyLoading(loading: boolean): void {
    this.loading = loading;
    this.dispatchEvent(new CustomEvent('audit-loading-change', { detail: { loading }, bubbles: true, composed: true }));
  }

  private accessChanged = () => {
    this.listGeneration++; this.records = []; this.nextCursor = null; this.cursor = undefined; this.cursorStack = [];
    this.notifyLoading(false); this.loadError = '权限已变更，请刷新 Agent 审计。'; this.closeDetail();
  };
  private readonly settingsApplied = () => { this.requestUpdate(); };

  static styles = [sharedFieldStyles, sharedBtnStyles, sharedCenterListStyles, css`
    button svg { width: 1rem; height: 1rem; }
    .center-table-scroll app-data-table { min-width: 58rem; }
    .tool-name, .mono { font-family: var(--font-mono); font-size: var(--text-xs); overflow-wrap: anywhere; }
    .dialog-grid { display: flex; flex-direction: column; gap: var(--space-lg); }
    .detail-row { display: grid; grid-template-columns: 8rem minmax(0, 1fr); gap: var(--space-md); font-size: var(--text-sm); }
    .detail-row > span:first-child { color: var(--muted); }
    pre { box-sizing: border-box; max-height: 18rem; overflow: auto; margin: var(--space-xs) 0 0; padding: var(--space-md); border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--bg-elevated); color: var(--text); font-family: var(--font-mono); font-size: var(--text-xs); white-space: pre-wrap; overflow-wrap: anywhere; }
    @media (max-width: 760px) { .detail-row { grid-template-columns: 1fr; gap: var(--space-xs); } }
  `];

  override connectedCallback(): void {
    super.connectedCallback();
    window.addEventListener('slide-settings-applied', this.settingsApplied);
    window.addEventListener('slide-permissions-loaded', this.accessChanged);
    window.addEventListener('slide-session-expired', this.accessChanged);
    void this.load(true);
  }
  override disconnectedCallback(): void {
    this.accessChanged();
    window.removeEventListener('slide-settings-applied', this.settingsApplied);
    window.removeEventListener('slide-permissions-loaded', this.accessChanged);
    window.removeEventListener('slide-session-expired', this.accessChanged);
    super.disconnectedCallback();
  }

  public refresh(): Promise<void> {
    return this.load();
  }

  private resetFilters(): void {
    this.toolName = this.actorId = this.phase = this.allowed = this.from = this.to = '';
    void this.load(true);
  }

  private async load(reset = false): Promise<void> {
    const generation = ++this.listGeneration;
    this.records = []; this.nextCursor = null; this.loadError = ''; this.closeDetail();
    if (reset) { this.cursor = undefined; this.cursorStack = []; }
    this.notifyLoading(true);
    try {
      const params = {
        limit: 25, cursor: this.cursor, toolName: this.toolName.trim() || undefined, actorId: this.actorId.trim() || undefined,
        phase: this.phase || undefined, allowed: this.allowed ? this.allowed === 'true' : undefined,
        from: this.from ? new Date(this.from).toISOString() : undefined, to: this.to ? new Date(this.to).toISOString() : undefined,
      };
      const res = await apiClient.get<{ records: AuditRecord[]; nextCursor: number | null }>('/agent/security/audit', { params });
      if (generation !== this.listGeneration) return;
      if (!Array.isArray(res?.records) || (res.nextCursor !== null && !Number.isSafeInteger(res.nextCursor))) throw new Error('审计查询响应无效');
      this.records = res.records; this.nextCursor = res.nextCursor;
    } catch (error) {
      if (generation !== this.listGeneration) return;
      this.loadError = error instanceof Error && /^HTTP (401|403):/.test(error.message) ? '当前会话无权查看 Agent 审计。' : 'Agent 审计读取失败，请刷新重试。';
      showToast(this.loadError, 'error');
    } finally { if (generation === this.listGeneration) this.notifyLoading(false); }
  }

  private async openDetail(id: number): Promise<void> {
    const generation = ++this.detailGeneration;
    this.detailId = id; this.detailLoading = true;
    this.selected = this.records.find((r) => r.id === id) ?? null;
    try {
      const res = await apiClient.get<{ record: AuditRecord }>(`/agent/security/audit/${id}`);
      if (generation !== this.detailGeneration) return;
      if (res?.record?.id !== id) throw new Error('审计记录响应无效');
      this.selected = res.record;
    } catch (error) {
      if (generation !== this.detailGeneration) return;
      if (error instanceof Error && /^HTTP (401|403):/.test(error.message)) { this.accessChanged(); this.loadError = '当前会话无权查看 Agent 审计。'; }
      else { showToast('加载审计详情失败', 'error'); this.closeDetail(); }
    } finally { if (generation === this.detailGeneration) this.detailLoading = false; }
  }

  private closeDetail(): void { this.detailGeneration++; this.detailId = null; this.selected = null; this.detailLoading = false; }
  private nextPage(): void { if (!this.loading && this.nextCursor !== null) { this.cursorStack = [...this.cursorStack, this.cursor]; this.cursor = this.nextCursor; void this.load(); } }
  private previousPage(): void {
    if (this.loading || this.cursorStack.length === 0) return;
    const stack = [...this.cursorStack]; this.cursor = stack.pop(); this.cursorStack = stack; void this.load();
  }

  private renderTime(iso?: string) {
    const d = iso ? new Date(iso) : null;
    return !d || Number.isNaN(d.getTime()) ? '-' : html`<time class="center-time" datetime=${d.toISOString()} title=${d.toISOString()}>${formatDate(d)}</time>`;
  }

  private async openRelatedDetail(id: number): Promise<void> {
    this.renderRoot.querySelector<HTMLButtonElement>('[slot="footer"]')?.focus({ preventScroll: true });
    await this.openDetail(id);
    await this.updateComplete;
    if (this.selected?.id === id) this.renderRoot.querySelector<HTMLElement>('#audit-detail-record')?.focus();
  }

  private renderRelatedRecord(r: AuditRecord) {
    if (this.detailLoading || r.phase === 'discovery') return nothing;
    const id = r.relatedRecordId, label = r.phase === 'decision' ? phaseLabels.result : phaseLabels.decision;
    return html`<div class="detail-row"><span>关联${label}</span><div>${typeof id === 'number' && Number.isSafeInteger(id) && id > 0 && id !== r.id ? html`<button type="button" class="btn" @click=${() => this.openRelatedDetail(id)}>查看${label} #${id}</button>` : '无法确认关联'}</div></div>`;
  }

  private renderExecutionOutcome(r: AuditRecord) {
    const success = r.result && typeof r.result === 'object' && 'success' in r.result ? r.result.success : undefined;
    return html`<div class="detail-row"><span>工具回执</span><span>${this.detailLoading ? '加载中' : html`<app-badge variant=${success === true ? 'ok' : success === false ? 'danger' : 'warn'}>${success === true ? '成功' : success === false ? '失败' : '结果待确认'}</app-badge>`}</span></div>`;
  }

  override render() {
    const rows = this.records.map((r) => ({
      createdAt: this.renderTime(r.createdAt),
      toolName: html`<span class="tool-name">${toolLabel(r)}</span>`,
      phase: phaseLabels[r.phase],
      actor: r.actorUsername || `用户 #${r.actorId}`,
      allowed: html`<app-badge variant=${r.allowed ? 'ok' : 'danger'}>${accessLabel(r)}</app-badge>`,
      reasonCode: html`<span class="mono">${r.reasonCode}</span>`,
      actions: html`<button type="button" class="btn-ghost center-detail-btn" title="查看详情" aria-label="查看详情" @click=${() => this.openDetail(r.id)}>查看详情</button>`,
    }));
    const s = this.selected;
    const onEnter = (e: KeyboardEvent) => { if (e.key === 'Enter') void this.load(true); };
    return html`
      <div class="center-caption-bar">
        <p class="center-caption">查看模型工具发现、授权决策与脱敏后的执行回执记录。</p>
        ${this.embedded ? nothing : html`<button aria-busy=${String(this.loading)} class="btn btn-refresh" title="刷新" aria-label="刷新" @click=${() => this.load()} .disabled=${this.loading}>刷新</button>`}
      </div>
      <app-card class="center-card" .compact=${true}>
        <div class="center-filters"><div class="center-filter-grid">
          <app-form-field class="filter-field--search" label="Tool"><input type="text" placeholder="按 Tool 名称检索" .value=${this.toolName} @input=${(e: Event) => { this.toolName = (e.target as HTMLInputElement).value; }} @keydown=${onEnter}></app-form-field>
          <app-form-field class="filter-field--select" label="操作者 ID"><input type="text" inputmode="numeric" placeholder="输入用户 ID" .value=${this.actorId} @input=${(e: Event) => { this.actorId = (e.target as HTMLInputElement).value; }} @keydown=${onEnter}></app-form-field>
          <app-form-field class="filter-field--select" label="阶段"><select .value=${this.phase} @change=${(e: Event) => { this.phase = (e.target as HTMLSelectElement).value; }}><option value="">不限</option><option value="discovery">工具发现</option><option value="decision">权限决策</option><option value="result">执行结果</option></select></app-form-field>
          <app-form-field class="filter-field--select" label="授权判定"><select .value=${this.allowed} @change=${(e: Event) => { this.allowed = (e.target as HTMLSelectElement).value; }}><option value="">不限</option><option value="true">允许</option><option value="false">拒绝</option></select></app-form-field>
          <div class="filter-date-pair">
            <app-form-field class="filter-field--date" label="开始时间"><input type="datetime-local" .value=${this.from} @input=${(e: Event) => { this.from = (e.target as HTMLInputElement).value; }}></app-form-field>
            <app-form-field class="filter-field--date" label="结束时间"><input type="datetime-local" .value=${this.to} @input=${(e: Event) => { this.to = (e.target as HTMLInputElement).value; }}></app-form-field>
          </div>
          <div class="center-filter-actions">
            <button class="btn" type="button" @click=${this.resetFilters}>重置</button>
            <button class="btn-primary" type="button" @click=${() => this.load(true)}>${icons.search} 查询</button>
          </div>
        </div></div>
        ${this.loadError ? html`<div class="center-error-wrap"><app-notice severity="error"><div class="center-error-row"><div role="alert">${this.loadError}</div><button type="button" class="btn btn-sm btn-refresh" @click=${() => this.load()}>重试</button></div></app-notice></div>` : html`
          <div class="center-table-scroll" aria-busy=${this.loading}><app-data-table .columns=${[
            { key: 'createdAt', label: '时间', width: '164px' }, { key: 'toolName', label: 'Tool' }, { key: 'phase', label: '阶段', width: '108px' },
            { key: 'actor', label: '操作者', width: '116px' }, { key: 'allowed', label: '授权判定', width: '104px' },
            { key: 'reasonCode', label: '原因码', width: '176px' }, { key: 'actions', label: '详情', width: '96px', textAlign: 'right' },
          ]} .rows=${rows} .loading=${this.loading} .dense=${true} .striped=${true} emptyMessage="当前条件下暂无 Agent 审计记录"></app-data-table></div>
          <div class="center-pagination pagination">
            <span class="center-pagination-info" role="status">${this.loading ? '正在读取 Agent 审计…' : `第 ${this.cursorStack.length + 1} 页 · 本页 ${this.records.length} 条（游标分页）`}</span>
            <div class="center-pagination-controls">
              <button class="btn btn-sm" type="button" @click=${this.previousPage} .disabled=${this.cursorStack.length === 0 || this.loading}>上一页</button>
              <button class="btn btn-sm" type="button" @click=${this.nextPage} .disabled=${this.nextCursor === null || this.loading}>下一页</button>
            </div>
          </div>
        `}
      </app-card>
      <app-dialog size="xl" title="Tool 审计详情" .open=${this.detailId !== null} @app-dialog-close=${this.closeDetail}>
        ${s ? html`<div class="dialog-grid">
          <div class="detail-row"><span>记录</span><strong id="audit-detail-record" tabindex="-1">#${s.id} · ${toolLabel(s)}</strong></div>
          <div class="detail-row"><span>时间</span>${this.renderTime(s.createdAt)}</div>
          <div class="detail-row"><span>请求 ID</span><span class="mono">${s.requestId}</span></div>
          <div class="detail-row"><span>Agent</span><span>${s.agentId}</span></div>
          <div class="detail-row"><span>阶段</span><strong>${phaseLabels[s.phase]}</strong></div>
          <div class="detail-row"><span>${s.phase === 'discovery' ? '目录权限' : '授权判定'}</span><span><app-badge variant=${s.allowed ? 'ok' : 'danger'}>${accessLabel(s)}</app-badge> <span class="mono">${s.reasonCode}</span></span></div>
          ${s.phase === 'result' ? this.renderExecutionOutcome(s) : nothing}
          ${this.renderRelatedRecord(s)}
          <div><strong>资源</strong><pre>${formatJson(s.resource)}</pre></div>
          <div><strong>策略快照</strong><pre>${this.detailLoading ? '加载中' : formatJson(s.policySnapshot)}</pre></div>
          <div><strong>参数（已脱敏）</strong><pre>${this.detailLoading ? '加载中' : formatJson(s.args)}</pre></div>
          ${s.phase === 'result' ? html`<div><strong>执行回执（已脱敏）</strong><pre>${this.detailLoading ? '加载中' : formatJson(s.result)}</pre></div>` : nothing}
          ${s.phase === 'discovery' ? html`<div><strong>模型可用工具</strong><pre>${this.detailLoading ? '加载中' : formatJson(s.result)}</pre></div>` : nothing}
        </div>` : this.detailLoading ? html`<p role="status">正在读取审计记录 #${this.detailId}…</p>` : nothing}
        <button slot="footer" type="button" class="btn" @click=${this.closeDetail}>关闭</button>
      </app-dialog>
    `;
  }
}

declare global { interface HTMLElementTagNameMap { 'agent-tool-audit-page': AgentToolAuditPage } }
