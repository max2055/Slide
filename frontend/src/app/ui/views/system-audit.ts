import { readResourceContext } from '../components/resource-scope-context.js';
import { sharedFieldStyles } from "../../styles/shared-field-styles.ts";
import { sharedCenterListStyles } from '../../styles/shared-view-styles.ts';
import { LitElement, css, html, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { apiClient } from '../../../api/index.js';
import { icons } from '../../../icons.js';
import { formatDate } from '../format-config.js';
import { loadSettings } from '../storage.js';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.js';
import { showToast } from '../components/app-toast-container.js';
import '../components/app-badge.js';
import '../components/app-card.js';
import '../components/app-data-table.js';
import '../components/app-dialog.js';
import '../components/app-empty-state.js';
import '../components/app-form-field.js';
import '../components/app-notice.js';

interface SystemAuditRecord {
  id: string; eventType: string; level: 'info' | 'warning' | 'error' | 'critical'; userId?: string; username?: string;
  action: string; resourceType?: string; resourceId?: string; details?: Record<string, unknown>; clientIp?: string;
  userAgent?: string; result: 'success' | 'failure' | 'pending'; errorMessage?: string; timestamp: number;
}

const EVENT_TYPES = [
  ['', '不限'], ['system_operation', '系统操作'], ['login', '登录'], ['logout', '登出'], ['config_change', '配置变更'],
  ['user_change', '用户变更'], ['instance_change', '实例变更'], ['config_backup_access', '配置备份访问'], ['permission_denied', '权限拒绝'],
  ['approval_request', '审批申请'], ['approval_approved', '审批通过'], ['approval_rejected', '审批拒绝'], ['approval_expired', '审批过期'],
] as const;
const EVENT_LABELS = new Map<string, string>([...EVENT_TYPES.filter(([v]) => v), ['sql_execution', 'SQL 执行']]);
const eventTypeVariant = (eventType: string) =>
  eventType === 'permission_denied' ? 'danger' : (eventType === 'approval_rejected' || eventType === 'approval_expired') ? 'warn' : 'muted';

function readApprovalAuditScope() {
  const q = new URLSearchParams(location.search);
  if (!q.has('approvalRequestId') && !q.has('operationId')) return undefined;
  const approvalRequestId = q.get('approvalRequestId'), operationId = q.get('operationId'), resource = q.get('resource');
  if (!approvalRequestId || !/^[1-9]\d*$/.test(approvalRequestId) || !Number.isSafeInteger(Number(approvalRequestId))
    || !operationId || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(operationId)
    || !resource || !/^instance:[1-9]\d*$/.test(resource) || !Number.isSafeInteger(Number(resource.slice(9)))
    || ['approvalRequestId', 'operationId', 'resource'].some((k) => q.getAll(k).length !== 1)) return null;
  return { approvalRequestId, operationId, resource };
}

const preferencePageSize = () => {
  const { defaultPageSize } = loadSettings();
  return Number.isSafeInteger(defaultPageSize) && defaultPageSize >= 1 && defaultPageSize <= 200 ? defaultPageSize : 25;
};

@customElement('system-audit-page')
export class SystemAuditPage extends LitElement {
  @property({ type: Boolean }) embedded = false;
  @state() private records: SystemAuditRecord[] = [];
  @state() private loadError = '';
  @state() private loading = true;
  @state() private selected: SystemAuditRecord | null = null;
  @state() private total = 0;
  @state() private offset = 0;
  @state() private keyword = '';
  @state() private eventType = '';
  @state() private result = '';
  @state() private requestCategory = '';
  @state() private startTime = '';
  @state() private endTime = '';
  @state() private appliedRange: { startTime?: string; endTime?: string } = {};
  private generation = 0;
  private appliedFilters: Partial<Record<'keyword' | 'eventType' | 'result' | 'requestCategory' | 'startTime' | 'endTime', string>> = {};
  private limit = preferencePageSize();
  private scopeTimeOverridden = false;

  private notifyLoading(loading: boolean): void {
    this.loading = loading;
    this.dispatchEvent(new CustomEvent('audit-loading-change', { detail: { loading }, bubbles: true, composed: true }));
  }

  private accessChanged = () => {
    this.generation++; this.records = []; this.selected = null; this.total = 0; this.offset = 0; this.notifyLoading(false);
    this.loadError = '权限已变更，请刷新系统审计。';
  };
  private readonly settingsApplied = () => {
    const limit = preferencePageSize();
    if (this.limit === limit) { this.requestUpdate(); return; }
    this.limit = limit; this.offset = 0; void this.load();
  };

  static styles = [sharedFieldStyles, sharedBtnStyles, sharedCenterListStyles, css`
    button svg { width: 1rem; height: 1rem; }
    .center-table-scroll app-data-table { min-width: 68rem; }
    .mono { font-family: var(--font-mono); font-size: var(--text-xs); overflow-wrap: anywhere; }
    .action-text { display: block; min-width: 17rem; max-width: 28rem; color: var(--text-strong); overflow-wrap: anywhere; }
    .resource { color: var(--muted); white-space: nowrap; }
    .actor-text { white-space: nowrap; }
    .dialog-grid { display: flex; flex-direction: column; gap: var(--space-lg); }
    .detail-row { display: grid; grid-template-columns: 8rem minmax(0, 1fr); gap: var(--space-md); font-size: var(--text-sm); }
    .detail-row > span:first-child { color: var(--muted); }
    pre { box-sizing: border-box; max-height: 20rem; overflow: auto; margin: var(--space-xs) 0 0; padding: var(--space-md); border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--bg-elevated); color: var(--text); font-family: var(--font-mono); font-size: var(--text-xs); white-space: pre-wrap; overflow-wrap: anywhere; }
    @media (max-width: 760px) { .detail-row { grid-template-columns: 1fr; gap: var(--space-xs); } }
  `];

  private toLocalDateTimeInput(iso?: string): string {
    const d = iso ? new Date(iso) : null;
    if (!d || Number.isNaN(d.getTime())) return '';
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  override connectedCallback(): void {
    super.connectedCallback();
    this.limit = preferencePageSize();
    const scope = readApprovalAuditScope() ? null : readResourceContext();
    if (scope) { this.startTime = this.toLocalDateTimeInput(scope.from); this.endTime = this.toLocalDateTimeInput(scope.to); this.scopeTimeOverridden = false; }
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

  private async load(reset = false): Promise<void> {
    const generation = ++this.generation;
    this.records = []; this.selected = null; this.total = 0; this.loadError = '';
    if (reset) {
      this.offset = 0;
      this.appliedFilters = { keyword: this.keyword.trim() || undefined, eventType: this.eventType || undefined, result: this.result || undefined, requestCategory: this.requestCategory || undefined, startTime: this.startTime || undefined, endTime: this.endTime || undefined };
    }
    this.notifyLoading(true);
    try {
      const approvalScope = readApprovalAuditScope(), scope = approvalScope ? null : readResourceContext();
      if (approvalScope === null || (new URLSearchParams(location.search).has('resource') && !scope && !approvalScope)) throw new Error('无效资源观察范围');
      const { startTime, endTime, ...filters } = this.appliedFilters;
      const toIso = (v?: string) => (v ? new Date(v).toISOString() : undefined);
      const effectiveStartTime = this.scopeTimeOverridden ? toIso(startTime) : (scope?.from ?? toIso(startTime));
      const effectiveEndTime = this.scopeTimeOverridden ? toIso(endTime) : (scope?.to ?? toIso(endTime));
      this.appliedRange = { startTime: effectiveStartTime, endTime: effectiveEndTime };
      const response = await apiClient.get<{ items: SystemAuditRecord[]; total: number }>('/audit/logs', {
        params: { limit: this.limit, offset: this.offset, ...(approvalScope || { ...filters, ...(scope ? { resource: `${scope.resource.type}:${scope.resource.id}` } : {}), startTime: effectiveStartTime, endTime: effectiveEndTime }) },
      });
      if (generation !== this.generation) return;
      if (!Array.isArray(response?.items) || !Number.isSafeInteger(response.total) || response.total < 0) throw new Error('审计查询响应无效');
      if (this.offset > 0 && this.offset >= response.total) {
        this.offset = Math.max(0, Math.floor((response.total - 1) / this.limit) * this.limit);
        await this.load();
        return;
      }
      this.records = response.items; this.total = response.total;
    } catch (error) {
      if (generation !== this.generation) return;
      this.loadError = error instanceof Error && /^HTTP (401|403):/.test(error.message) ? '当前会话无权查看此范围的系统审计。' : '系统审计读取失败，请刷新重试。';
      showToast(this.loadError, 'error');
    } finally { if (generation === this.generation) this.notifyLoading(false); }
  }

  private resetFilters(): void {
    const scope = readApprovalAuditScope() ? null : readResourceContext();
    this.keyword = this.eventType = this.result = this.requestCategory = '';
    this.startTime = scope ? this.toLocalDateTimeInput(scope.from) : '';
    this.endTime = scope ? this.toLocalDateTimeInput(scope.to) : '';
    this.scopeTimeOverridden = false;
    void this.load(true);
  }

  private renderTime(ts: number) {
    const d = new Date(ts);
    return Number.isNaN(d.getTime()) ? '-' : html`<time class="center-time" datetime=${d.toISOString()} title=${d.toISOString()}>${formatDate(d)}</time>`;
  }

  private resultBadge(record: SystemAuditRecord) {
    return html`<app-badge variant=${record.result === 'success' ? 'ok' : record.result === 'failure' ? 'danger' : 'warn'}>${record.result === 'success' ? '成功' : record.result === 'failure' ? '失败' : '处理中'}</app-badge>`;
  }

  override render() {
    const approvalScope = readApprovalAuditScope(), scope = approvalScope ? null : readResourceContext();
    const pageStart = this.total === 0 ? 0 : this.offset + 1, pageEnd = Math.min(this.offset + this.limit, this.total);
    const totalPages = Math.max(1, Math.ceil(this.total / this.limit));
    const currentPage = Math.min(totalPages, Math.floor(this.offset / this.limit) + 1);
    const rows = this.records.map((r) => ({
      timestamp: this.renderTime(r.timestamp),
      eventType: html`<app-badge variant=${eventTypeVariant(r.eventType)}>${EVENT_LABELS.get(r.eventType) ?? r.eventType}</app-badge>`,
      action: html`<span class="mono action-text" title=${r.action}>${r.action}</span>`,
      actor: html`<span class="actor-text">${r.username || (r.userId ? `用户 #${r.userId}` : '-')}</span>`,
      resource: html`<span class="resource">${r.resourceType ?? '-'}${r.resourceId ? ` · ${r.resourceId}` : ''}</span>`,
      result: this.resultBadge(r),
      clientIp: html`<span class="mono" style="white-space:nowrap;">${r.clientIp ?? '-'}</span>`,
      actions: html`<button type="button" class="btn-ghost center-detail-btn" title="查看详情" aria-label="查看详情" @click=${() => { this.selected = r; }}>查看详情</button>`,
    }));
    return html`
      ${scope ? html`<div class="center-scope-bar"><p>资源 ${scope.resource.type}:${scope.resource.id} · ${this.appliedRange.startTime ?? scope.from ?? '不限'} → ${this.appliedRange.endTime ?? scope.to ?? '不限'}。仅匹配结构化资源审计；旧的未标资源记录不推断为空。</p><a class="btn btn-sm" href=${scope.returnTo}>返回资源详情</a></div>` : nothing}
      ${approvalScope ? html`<div class="center-scope-bar"><p>审批 #${approvalScope.approvalRequestId} · Operation <span class="mono">${approvalScope.operationId}</span></p><a class="btn btn-sm" href=${`/approval?auditApproval=${approvalScope.approvalRequestId}`}>返回审批详情</a></div>` : nothing}
      <div class="center-caption-bar">
        <p class="center-caption">${approvalScope ? '查看与当前审批单及 Operation 精确关联的持久 SQL 审计记录。' : '查询平台接口操作、登录认证、配置与权限变更记录。'}</p>
        ${this.embedded ? nothing : html`<button aria-busy=${String(this.loading)} class="btn btn-refresh" title="刷新" aria-label="刷新" @click=${() => this.load()} .disabled=${this.loading}>刷新</button>`}
      </div>
      <app-card class="center-card" .compact=${true}>
        ${approvalScope ? html`<p class="center-notice-strip">关联 SQL 审计</p>` : html`<div class="center-filters"><div class="center-filter-grid">
          <app-form-field class="filter-field--search" label="关键字"><input type="search" placeholder="操作者、操作、资源或 IP" .value=${this.keyword} @input=${(e: Event) => { this.keyword = (e.target as HTMLInputElement).value; }} @keydown=${(e: KeyboardEvent) => { if (e.key === 'Enter') void this.load(true); }}></app-form-field>
          <app-form-field class="filter-field--select" label="操作类型"><select .value=${this.eventType} @change=${(e: Event) => { this.eventType = (e.target as HTMLSelectElement).value; }}>${EVENT_TYPES.map(([v, l]) => html`<option value=${v}>${l}</option>`)}</select></app-form-field>
          <app-form-field class="filter-field--select" label="操作结果"><select .value=${this.result} @change=${(e: Event) => { this.result = (e.target as HTMLSelectElement).value; }}><option value="">不限</option><option value="success">成功</option><option value="failure">失败</option><option value="pending">处理中</option></select></app-form-field>
          <app-form-field class="filter-field--select" label="请求类别"><select .value=${this.requestCategory} @change=${(e: Event) => { this.requestCategory = (e.target as HTMLSelectElement).value; }}><option value="">不限</option><option value="business">业务操作</option><option value="background">后台请求</option></select></app-form-field>
          <div class="filter-date-pair">
            <app-form-field class="filter-field--date" label="开始时间"><input type="datetime-local" .value=${this.startTime} @input=${(e: Event) => { this.startTime = (e.target as HTMLInputElement).value; this.scopeTimeOverridden = true; }}></app-form-field>
            <app-form-field class="filter-field--date" label="结束时间"><input type="datetime-local" .value=${this.endTime} @input=${(e: Event) => { this.endTime = (e.target as HTMLInputElement).value; this.scopeTimeOverridden = true; }}></app-form-field>
          </div>
          <div class="center-filter-actions">
            <button class="btn" type="button" @click=${this.resetFilters}>重置</button>
            <button class="btn-primary" type="button" @click=${() => this.load(true)}>${icons.search} 查询</button>
          </div>
        </div></div>`}
        ${this.loadError ? html`<div class="center-error-wrap"><app-notice severity="error"><div class="center-error-row"><div role="alert">${this.loadError}</div><button type="button" class="btn btn-sm btn-refresh" @click=${() => this.load()}>重试</button></div></app-notice></div>` : html`<div class="center-table-scroll" aria-busy=${this.loading}><app-data-table .columns=${[
          { key: 'timestamp', label: '时间' }, { key: 'eventType', label: '操作类型' }, { key: 'action', label: '操作' }, { key: 'actor', label: '操作者' },
          { key: 'resource', label: '资源' }, { key: 'result', label: '结果' }, { key: 'clientIp', label: '客户端 IP' }, { key: 'actions', label: '详情', width: '92px', textAlign: 'right' },
        ]} .rows=${rows} .loading=${this.loading} .dense=${true} .striped=${true} emptyMessage=${approvalScope ? '未找到可与此审批和 Operation 精确关联的持久 SQL 审计' : '当前条件下暂无系统审计记录'}></app-data-table></div>
        <div class="center-pagination pagination">
          <span class="center-pagination-info pagination-info" role="status">${this.loading ? '正在读取系统审计…' : this.total === 0 ? `共 0 条 · 每页 ${this.limit} 条` : `第 ${pageStart}–${pageEnd} 条，共 ${this.total} 条 · 每页 ${this.limit} 条`}</span>
          <div class="center-pagination-controls">
            <button class="btn btn-sm" type="button" @click=${() => { this.offset = Math.max(0, this.offset - this.limit); void this.load(); }} .disabled=${this.offset === 0 || this.loading}>上一页</button>
            <span class="center-pagination-page">第 ${currentPage} / ${totalPages} 页</span>
            <button class="btn btn-sm" type="button" @click=${() => { this.offset += this.limit; void this.load(); }} .disabled=${this.offset + this.limit >= this.total || this.loading}>下一页</button>
          </div>
        </div>`}
      </app-card>
      <app-dialog size="lg" title="系统审计详情" .open=${this.selected !== null} @app-dialog-close=${() => { this.selected = null; }}>
        ${this.selected ? html`<div class="dialog-grid">
          <div class="detail-row"><span>记录 ID</span><span class="mono">${this.selected.id}</span></div>
          <div class="detail-row"><span>时间</span>${this.renderTime(this.selected.timestamp)}</div>
          <div class="detail-row"><span>操作者</span><span>${this.selected.username ?? '-'}${this.selected.userId ? ` (#${this.selected.userId})` : ''}</span></div>
          <div class="detail-row"><span>操作</span><span class="mono">${this.selected.action}</span></div>
          <div class="detail-row"><span>资源</span><span>${this.selected.resourceType ?? '-'}${this.selected.resourceId ? ` · ${this.selected.resourceId}` : ''}</span></div>
          <div class="detail-row"><span>结果</span><span>${this.resultBadge(this.selected)} ${this.selected.errorMessage ?? ''}</span></div>
          <div class="detail-row"><span>客户端</span><span class="mono">${this.selected.clientIp ?? '-'} · ${this.selected.userAgent ?? '-'}</span></div>
          <div><strong>操作详情</strong><pre>${JSON.stringify(this.selected.details ?? {}, null, 2)}</pre></div>
        </div>` : nothing}
        <button slot="footer" type="button" class="btn" @click=${() => { this.selected = null; }}>关闭</button>
      </app-dialog>
    `;
  }
}

declare global { interface HTMLElementTagNameMap { 'system-audit-page': SystemAuditPage } }
