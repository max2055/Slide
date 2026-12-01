import { readResourceContext } from '../components/resource-scope-context.js';
import { sharedFieldStyles } from "../../styles/shared-field-styles.ts";
import { LitElement, css, html, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';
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

interface SystemAuditRecord {
  id: string;
  eventType: string;
  level: 'info' | 'warning' | 'error' | 'critical';
  userId?: string;
  username?: string;
  action: string;
  resourceType?: string;
  resourceId?: string;
  details?: Record<string, unknown>;
  clientIp?: string;
  userAgent?: string;
  result: 'success' | 'failure' | 'pending';
  errorMessage?: string;
  timestamp: number;
}

const EVENT_TYPES = [
  ['', '全部'],
  ['system_operation', '系统操作'],
  ['login', '登录'],
  ['logout', '登出'],
  ['config_change', '配置变更'],
  ['user_change', '用户变更'],
  ['instance_change', '实例变更'],
  ['config_backup_access', '配置备份访问'],
  ['permission_denied', '权限拒绝'],
  ['approval_request', '审批申请'],
  ['approval_approved', '审批通过'],
  ['approval_rejected', '审批拒绝'],
  ['approval_expired', '审批过期'],
] as const;

const EVENT_LABELS = new Map<string, string>(EVENT_TYPES.filter(([value]) => value));
EVENT_LABELS.set('sql_execution', 'SQL 执行');

function readApprovalAuditScope() {
  const query = new URLSearchParams(location.search);
  if (!query.has('approvalRequestId') && !query.has('operationId')) return undefined;
  const approvalRequestId = query.get('approvalRequestId');
  const operationId = query.get('operationId');
  const resource = query.get('resource');
  if (!approvalRequestId || !/^[1-9]\d*$/.test(approvalRequestId) || !Number.isSafeInteger(Number(approvalRequestId))
    || !operationId || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(operationId)
    || !resource || !/^instance:[1-9]\d*$/.test(resource) || !Number.isSafeInteger(Number(resource.slice(9)))
    || ['approvalRequestId', 'operationId', 'resource'].some(key => query.getAll(key).length !== 1)) return null;
  return { approvalRequestId, operationId, resource };
}

function preferencePageSize(): number {
  const { defaultPageSize } = loadSettings();
  return Number.isSafeInteger(defaultPageSize) && defaultPageSize >= 1 && defaultPageSize <= 200 ? defaultPageSize : 25;
}

@customElement('system-audit-page')
export class SystemAuditPage extends LitElement {
  @state() private records: SystemAuditRecord[] = [];
  @state() private loadError = '';
  private generation = 0;
  private accessChanged = () => {
    this.generation++;
    this.records = [];
    this.selected = null;
    this.total = 0;
    this.offset = 0;
    this.loading = false;
    this.loadError = '权限已变更，请刷新系统审计。';
  };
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
  private appliedFilters: Partial<Record<'keyword' | 'eventType' | 'result' | 'requestCategory' | 'startTime' | 'endTime', string>> = {};
  private limit = preferencePageSize();
  private readonly settingsApplied = () => {
    const limit = preferencePageSize();
    if (this.limit === limit) {
      this.requestUpdate();
      return;
    }
    this.limit = limit;
    this.offset = 0;
    void this.load();
  };

  static styles = [sharedFieldStyles, sharedBtnStyles, css`
    :host { display: block; min-width: 0; color: var(--text); }
    .page-header, .filters, .pagination, .dialog-grid { display: flex; }
    .page-header { align-items: center; justify-content: space-between; gap: var(--space-lg); margin-bottom: var(--space-xl); }
    .page-header h1 { margin: 0; font-size: var(--text-xl); color: var(--text-strong); }
    .filters { align-items: end; flex-wrap: wrap; gap: var(--space-md); }
    .filters app-form-field { flex: 1 1 11rem; margin-bottom: 0; }
    input, select { box-sizing: border-box; width: 100%; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--card); color: var(--text); padding: var(--space-sm) var(--space-md); font: inherit; }
    input:focus, select:focus { outline: 2px solid var(--accent-subtle); border-color: var(--accent); }
    button svg { width: 1rem; height: 1rem; }
    .table-wrap { overflow-x: auto; margin-top: var(--space-lg); }
    .table-wrap app-data-table { min-width: 68rem; }
    .mono { font-family: var(--font-mono); font-size: var(--text-xs); overflow-wrap: anywhere; }
    .resource { color: var(--muted); }
    .pagination { align-items: center; justify-content: flex-end; gap: var(--space-sm); margin-top: var(--space-md); }
    .pagination-info { margin-right: auto; color: var(--muted); font-size: var(--text-sm); }
    .dialog-grid { flex-direction: column; gap: var(--space-lg); }
    .detail-row { display: grid; grid-template-columns: 8rem minmax(0, 1fr); gap: var(--space-md); font-size: var(--text-sm); }
    .detail-row > span:first-child { color: var(--muted); }
    pre { box-sizing: border-box; max-height: 20rem; overflow: auto; margin: var(--space-xs) 0 0; padding: var(--space-md); border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--bg-elevated); color: var(--text); font-family: var(--font-mono); font-size: var(--text-xs); white-space: pre-wrap; overflow-wrap: anywhere; }
    @media (max-width: 760px) {
      .filters { align-items: stretch; flex-direction: column; }
      .filters app-form-field { flex: 0 0 auto; width: 100%; }
      .detail-row { grid-template-columns: 1fr; gap: var(--space-xs); }
    }
  `];

  @state() private appliedRange: { startTime?: string; endTime?: string } = {};
  private scopeTimeOverridden = false;

  private toLocalDateTimeInput(iso?: string): string {
    if (!iso) return '';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  override connectedCallback(): void {
    super.connectedCallback();
    this.limit = preferencePageSize();
    const approvalScope = readApprovalAuditScope();
    const scope = approvalScope ? null : readResourceContext();
    if (scope) {
      this.startTime = this.toLocalDateTimeInput(scope.from);
      this.endTime = this.toLocalDateTimeInput(scope.to);
      this.scopeTimeOverridden = false;
    }
    window.addEventListener('slide-settings-applied', this.settingsApplied);
    window.addEventListener('slide-permissions-loaded',this.accessChanged);
    window.addEventListener('slide-session-expired',this.accessChanged);
    void this.load(true);
  }

  override disconnectedCallback(): void {
    this.accessChanged();
    window.removeEventListener('slide-settings-applied', this.settingsApplied);
    window.removeEventListener('slide-permissions-loaded', this.accessChanged);
    window.removeEventListener('slide-session-expired', this.accessChanged);
    super.disconnectedCallback();
  }

  private async load(reset = false): Promise<void> {
    const generation = ++this.generation;
    this.records = [];
    this.selected = null;
    this.total = 0;
    this.loadError = '';
    if (reset) {
      this.offset = 0;
      this.appliedFilters = {
        keyword: this.keyword.trim() || undefined,
        eventType: this.eventType || undefined,
        result: this.result || undefined,
        requestCategory: this.requestCategory || undefined,
        startTime: this.startTime || undefined,
        endTime: this.endTime || undefined,
      };
    }
    this.loading = true;
    try {
      const approvalScope = readApprovalAuditScope();
      const scope = approvalScope ? null : readResourceContext();
      if (approvalScope === null || (new URLSearchParams(location.search).has('resource') && !scope && !approvalScope)) {
        throw new Error('无效资源观察范围');
      }
      const { startTime, endTime, ...filters } = this.appliedFilters;
      const effectiveStartTime = this.scopeTimeOverridden
        ? (startTime ? new Date(startTime).toISOString() : undefined)
        : (scope?.from ?? (startTime ? new Date(startTime).toISOString() : undefined));
      const effectiveEndTime = this.scopeTimeOverridden
        ? (endTime ? new Date(endTime).toISOString() : undefined)
        : (scope?.to ?? (endTime ? new Date(endTime).toISOString() : undefined));
      this.appliedRange = { startTime: effectiveStartTime, endTime: effectiveEndTime };
      const response = await apiClient.get<{ items: SystemAuditRecord[]; total: number }>('/audit/logs', {
        params: {
          limit: this.limit,
          offset: this.offset,
          ...(approvalScope || {
            ...filters,
            ...(scope?{resource:`${scope.resource.type}:${scope.resource.id}`}:{}),
            startTime: effectiveStartTime,
            endTime: effectiveEndTime,
          }),
        },
      });
      if (generation !== this.generation) return;
      if (!Array.isArray(response?.items) || !Number.isSafeInteger(response.total) || response.total < 0) {
        throw new Error('审计查询响应无效');
      }
      if (this.offset > 0 && this.offset >= response.total) {
        this.offset = Math.max(0, Math.floor((response.total - 1) / this.limit) * this.limit);
        await this.load();
        return;
      }
      this.records = response.items;
      this.total = response.total;
    } catch (error) {
      if (generation !== this.generation) return;
      const forbidden = error instanceof Error && /^HTTP (401|403):/.test(error.message);
      this.loadError = forbidden ? '当前会话无权查看此范围的系统审计。' : '系统审计读取失败，请刷新重试。';
      showToast(this.loadError, 'error');
    } finally {
      if (generation === this.generation) this.loading = false;
    }
  }

  private resetFilters(): void {
    const approvalScope = readApprovalAuditScope();
    const scope = approvalScope ? null : readResourceContext();
    this.keyword = '';
    this.eventType = '';
    this.result = '';
    this.requestCategory = '';
    this.startTime = scope ? this.toLocalDateTimeInput(scope.from) : '';
    this.endTime = scope ? this.toLocalDateTimeInput(scope.to) : '';
    this.scopeTimeOverridden = false;
    void this.load(true);
  }

  private renderTime(timestamp: number) {
    const date = new Date(timestamp);
    if (Number.isNaN(date.getTime())) return '-';
    const instant = date.toISOString();
    return html`<time datetime=${instant} title=${instant}>${formatDate(date)}</time>`;
  }

  private resultBadge(record: SystemAuditRecord) {
    const variant = record.result === 'success' ? 'ok' : record.result === 'failure' ? 'danger' : 'warn';
    const label = record.result === 'success' ? '成功' : record.result === 'failure' ? '失败' : '处理中';
    return html`<app-badge variant=${variant}>${label}</app-badge>`;
  }

  private rows(): Record<string, unknown>[] {
    return this.records.map(record => ({
      timestamp: this.renderTime(record.timestamp),
      eventType: html`<app-badge variant="info">${EVENT_LABELS.get(record.eventType) ?? record.eventType}</app-badge>`,
      action: html`<span class="mono">${record.action}</span>`,
      actor: record.username || (record.userId ? `用户 #${record.userId}` : '-'),
      resource: html`<span class="resource">${record.resourceType ?? '-'}${record.resourceId ? ` · ${record.resourceId}` : ''}</span>`,
      result: this.resultBadge(record),
      clientIp: html`<span class="mono">${record.clientIp ?? '-'}</span>`,
      actions: html`<button class="btn-icon" title="查看详情" aria-label="查看详情" @click=${() => { this.selected = record; }}>${icons.eye}</button>`,
    }));
  }

  override render() {
    const approvalScope = readApprovalAuditScope();
    const scope = approvalScope ? null : readResourceContext();
    const pageStart = this.total === 0 ? 0 : this.offset + 1;
    const pageEnd = Math.min(this.offset + this.limit, this.total);
    return html`
      ${scope?html`<p>资源 ${scope.resource.type}:${scope.resource.id} · ${this.appliedRange.startTime ?? scope.from ?? '不限'} → ${this.appliedRange.endTime ?? scope.to ?? '不限'}。仅匹配结构化资源审计；旧的未标资源记录不推断为空。</p><a class="btn" href=${scope.returnTo}>返回资源详情</a>`:''}
      ${approvalScope ? html`<p>审批 #${approvalScope.approvalRequestId} · Operation <span class="mono">${approvalScope.operationId}</span></p>
        <a class="btn" href=${`/approval?auditApproval=${approvalScope.approvalRequestId}`}>返回审批详情</a>` : nothing}
      <div class="page-header">
        <h1>系统审计</h1>
        <button aria-busy=${String(this.loading)} class="btn btn-refresh" title="刷新" aria-label="刷新" @click=${() => this.load()} .disabled=${this.loading}>刷新</button>
      </div>
      <app-card>
        <span slot="header">${approvalScope ? '关联 SQL 审计' : '筛选'}</span>
        ${approvalScope ? nothing : html`
        <div class="filters">
          <app-form-field label="关键字"><input type="search" placeholder="操作者、操作、资源或 IP" .value=${this.keyword} @input=${(event: Event) => { this.keyword = (event.target as HTMLInputElement).value; }} @keydown=${(event: KeyboardEvent) => { if (event.key === 'Enter') void this.load(true); }}></app-form-field>
          <app-form-field label="操作类型"><select .value=${this.eventType} @change=${(event: Event) => { this.eventType = (event.target as HTMLSelectElement).value; }}>${EVENT_TYPES.map(([value, label]) => html`<option value=${value}>${label}</option>`)}</select></app-form-field>
          <app-form-field label="操作结果">
            <select .value=${this.result} @change=${(event: Event) => { this.result = (event.target as HTMLSelectElement).value; }}>
              <option value="">全部结果</option><option value="success">成功</option><option value="failure">失败</option><option value="pending">处理中</option>
            </select>
          </app-form-field>
          <app-form-field label="请求类别">
            <select .value=${this.requestCategory} @change=${(event: Event) => { this.requestCategory = (event.target as HTMLSelectElement).value; }}>
              <option value="">全部请求</option><option value="business">业务操作</option><option value="background">后台请求</option>
            </select>
          </app-form-field>
          <app-form-field label="开始时间"><input type="datetime-local" .value=${this.startTime} @input=${(event: Event) => { this.startTime = (event.target as HTMLInputElement).value; this.scopeTimeOverridden = true; }}></app-form-field>
          <app-form-field label="结束时间"><input type="datetime-local" .value=${this.endTime} @input=${(event: Event) => { this.endTime = (event.target as HTMLInputElement).value; this.scopeTimeOverridden = true; }}></app-form-field>
          <button class="btn" type="button" @click=${this.resetFilters}>重置</button>
          <button class="btn-primary" type="button" @click=${() => this.load(true)}>${icons.search} 查询</button>
        </div>`}
        ${this.loadError ? html`<p role="alert">${this.loadError}</p>` : html`<div class="table-wrap" aria-busy=${this.loading}><app-data-table .columns=${[
          { key: 'timestamp', label: '时间' },
          { key: 'eventType', label: '操作类型' },
          { key: 'action', label: '操作' },
          { key: 'actor', label: '操作者' },
          { key: 'resource', label: '资源' },
          { key: 'result', label: '结果' },
          { key: 'clientIp', label: '客户端 IP' },
          { key: 'actions', label: '' },
        ]} .rows=${this.rows()} .loading=${this.loading} .dense=${true} emptyMessage=${approvalScope ? '未找到可与此审批和 Operation 精确关联的持久 SQL 审计' : '当前条件下暂无系统审计记录'}></app-data-table></div>
        <div class="pagination">
          <span class="pagination-info" role="status">${this.loading ? '正在读取系统审计…' : `${pageStart}-${pageEnd} / ${this.total}`}</span>
          <button class="btn" type="button" @click=${() => { this.offset = Math.max(0, this.offset - this.limit); void this.load(); }} .disabled=${this.offset === 0 || this.loading}>上一页</button>
          <button class="btn" type="button" @click=${() => { this.offset += this.limit; void this.load(); }} .disabled=${this.offset + this.limit >= this.total || this.loading}>下一页</button>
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
        <button slot="footer" type="button" class="btn" @click=${() => { this.selected = null; }}>返回列表</button>
      </app-dialog>
    `;
  }
}

declare global { interface HTMLElementTagNameMap { 'system-audit-page': SystemAuditPage } }
