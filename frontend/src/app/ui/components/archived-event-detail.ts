/**
 * 迁移前 Slide 历史归档记录只读详情组件（<event-management-page> / <alerts-page>）。
 * 仅提供只读展示与工作台/原调查跳转，不包含已退役的 V1/V2 告警写入、状态流转或规则管理。
 */
import { LitElement, html, css, nothing, type PropertyValues } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { keyed } from 'lit/directives/keyed.js';
import { authFetch } from '../../../api/index.js';
import { eventDisplayTitle, eventStatusLabels } from '../controllers/event-investigation-api.js';
import { workspaceReturnTo } from '../workbench-routing.ts';
import { returnToWorkbench } from '../workbench-position.ts';
import './app-card.js';
import './app-badge.js';
import './event-investigation-record.js';

function formatTime(value: unknown): string {
  if (!value) return '—';
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString('zh-CN');
}

function severityLabel(level: unknown): string {
  const key = String(level ?? '').toLowerCase();
  if (key === 'critical' || key === 'p0') return '严重';
  if (key === 'error' || key === 'p1') return '错误';
  if (key === 'warning' || key === 'p2') return '警告';
  if (key === 'info') return '提示';
  return key || '未知';
}

function severityVariant(level: unknown): string {
  const key = String(level ?? '').toLowerCase();
  if (key === 'critical' || key === 'p0' || key === 'error' || key === 'p1') return 'danger';
  if (key === 'warning' || key === 'p2') return 'warning';
  return 'muted';
}

function eventTarget(event: any): string {
  if (event?.instance_name) return `数据库 ${event.instance_name}`;
  if (event?.instance_id) return `数据库 #${event.instance_id}`;
  if (event?.server_name) return `服务器 ${event.server_name}`;
  if (event?.server_id) return `服务器 #${event.server_id}`;
  if (event?.network_device_name) return `网络设备 ${event.network_device_name}`;
  if (event?.network_device_id) return `网络设备 #${event.network_device_id}`;
  return '未知对象';
}

const detailStyles = css`
  :host { display: block; color: var(--text, #111827); }
  .record { display: grid; gap: 14px; }
  .record-nav { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .btn {
    display: inline-flex; align-items: center; gap: 6px; padding: 6px 12px;
    border-radius: 6px; border: 1px solid var(--border, #d1d5db);
    background: var(--surface, #fff); color: var(--text, #111827);
    text-decoration: none; font-size: 13px; cursor: pointer;
  }
  .btn:hover { background: var(--surface-hover, #f3f4f6); }
  .scope-note {
    margin: 0; padding: 8px 12px; border-radius: 6px; font-size: 13px;
    background: var(--surface-subtle, #f8fafc); border: 1px solid var(--border, #e2e8f0);
    color: var(--text-muted, #475569);
  }
  .error {
    margin: 0; padding: 10px 12px; border-radius: 6px; font-size: 13px;
    background: #fef2f2; border: 1px solid #fecaca; color: #b91c1c;
  }
  .record-status { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; font-size: 13px; color: var(--text-muted, #475569); }
  .record-title { margin: 0 0 8px; font-size: 17px; font-weight: 600; }
  .record-body { margin: 0; white-space: pre-wrap; line-height: 1.5; font-size: 14px; }
  .record-meta { margin: 8px 0 0; font-size: 13px; color: var(--text-muted, #64748b); }
`;

@customElement('event-management-page')
export class ArchivedEventDetailPage extends LitElement {
  static styles = detailStyles;

  @property({ type: Number }) eventId = 0;
  @property({ type: String }) returnTo = '';
  @property({ type: Boolean }) archived = true;
  @property({ type: Boolean }) canViewInvestigations = false;

  @state() private selectedEvent: any | null = null;
  @state() private loading = false;
  @state() private detailError = '';

  private loadSeq = 0;

  override updated(changed: PropertyValues) {
    if (changed.has('eventId')) {
      void this.loadEvent();
    }
  }

  private async loadEvent() {
    const id = Number(this.eventId);
    const seq = ++this.loadSeq;
    this.selectedEvent = null;
    this.detailError = '';
    if (!Number.isSafeInteger(id) || id <= 0) return;
    this.loading = true;
    try {
      const response = await authFetch(`/api/alerts/events/${encodeURIComponent(String(id))}`, { cache: 'no-store' });
      if (seq !== this.loadSeq) return;
      if (response.status === 401 || response.status === 403 || response.status === 404) {
        this.detailError = '无权查看此历史归档事件，或记录不存在。';
        return;
      }
      if (!response.ok) {
        this.detailError = `读取事件详情失败（HTTP ${response.status}）。`;
        return;
      }
      const data = await response.json();
      if (seq !== this.loadSeq) return;
      this.selectedEvent = data;
    } catch {
      if (seq === this.loadSeq) this.detailError = '读取事件详情失败，请稍后重试。';
    } finally {
      if (seq === this.loadSeq) this.loading = false;
    }
  }

  private denyDetail() {
    this.selectedEvent = null;
    this.detailError = '访问权限已变更，当前记录不可读。';
  }

  private navigateSpa(e: MouseEvent, href: string) {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    window.history.pushState({}, '', href);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }

  override render() {
    const event = this.selectedEvent;
    const origin = workspaceReturnTo(this.returnTo);
    const workspace = origin && new URL(origin, location.origin).pathname === '/workbench' ? origin : null;
    const from = origin ? new URL(origin, location.origin) : null;
    const listHref = from && from.pathname === '/events' && !from.searchParams.has('eventId') && !from.searchParams.has('hertzbeat')
      ? origin!
      : '/events?view=aggregate&eventSource=archive';
    const returnLabel = workspace && new URL(workspace, location.origin).searchParams.has('investigation')
      ? '返回调查'
      : '返回工作台';
    const historical = !!event && !['open', 'investigating', 'handled', 'resolved', 'closed'].includes(event.status);

    return html`
      <section class="record" aria-label="事件详情">
        <nav class="record-nav" aria-label="返回">
          <a class="btn" href=${listHref} @click=${(e: MouseEvent) => this.navigateSpa(e, listHref)}>返回事件列表</a>
          ${workspace
            ? html`<a class="btn" href=${workspace} @click=${(e: MouseEvent) => returnToWorkbench(e, workspace)}>${returnLabel}</a>`
            : nothing}
        </nav>
        ${this.archived && event
          ? html`<p class="scope-note" role="status">迁移前的 Slide 历史归档记录（只读），不可修改状态、添加备注、发起根因分析或删除。</p>`
          : nothing}
        ${this.loading && !event ? html`<p role="status">正在读取事件 #${this.eventId}…</p>` : nothing}
        ${this.detailError
          ? html`<p role="alert" class="error">${this.detailError}</p>`
          : nothing}
        ${event
          ? this.canViewInvestigations && !historical
            ? html`
                <div class="record-status" role="region" aria-label="事件状态总览">
                  <span>对象 ${eventTarget(event)}</span>
                  <span>严重度 <app-badge variant=${severityVariant(event.severity)}>${severityLabel(event.severity)}</app-badge></span>
                  <span>状态 <app-badge variant="muted">${eventStatusLabels[event.status] ?? event.status ?? '未知'}</app-badge></span>
                  <span>发生于 ${formatTime(event.created_at)}</span>
                </div>
                <app-card>
                  ${keyed(
                    event.id,
                    html`<event-investigation-record
                      .event=${event}
                      .lookup=${true}
                      .full=${true}
                      .allowStart=${false}
                      .archived=${true}
                      @event-investigation-denied=${() => this.denyDetail()}
                    ></event-investigation-record>`,
                  )}
                  ${event.description ? html`<p class="record-body">${event.description}</p>` : nothing}
                </app-card>
              `
            : html`
                <app-card>
                  <span slot="header">事件 #${event.id}</span>
                  <h3 class="record-title">事件 #${event.id}：${eventDisplayTitle(event)}</h3>
                  <div class="record-status" role="region" aria-label="事件状态总览">
                    <span>对象 ${eventTarget(event)}</span>
                    <span>严重度 <app-badge variant=${severityVariant(event.severity)}>${severityLabel(event.severity)}</app-badge></span>
                    <span>状态 <app-badge variant="muted">${eventStatusLabels[event.status] ?? event.status ?? '未知'}</app-badge></span>
                    <span>发生于 ${formatTime(event.created_at)}</span>
                  </div>
                  ${event.description ? html`<p class="record-body">${event.description}</p>` : nothing}
                </app-card>
              `
          : nothing}
      </section>
    `;
  }
}

@customElement('alerts-page')
export class ArchivedAlertDetailPage extends LitElement {
  static styles = detailStyles;

  @property({ type: String }) mode = 'detail';
  @property({ type: Boolean }) archived = true;
  @property({ type: Number }) recordId = 0;
  @property({ type: String }) listHref = '/events?view=history&eventSource=archive';

  @state() private record: any | null = null;
  @state() private loading = false;
  @state() private loadError = '';

  private loadSeq = 0;

  override updated(changed: PropertyValues) {
    if (changed.has('recordId')) {
      void this.loadAlert();
    }
  }

  private async loadAlert() {
    const id = Number(this.recordId);
    const seq = ++this.loadSeq;
    this.record = null;
    this.loadError = '';
    if (!Number.isSafeInteger(id) || id <= 0) return;
    this.loading = true;
    try {
      let response = await authFetch(`/api/alerts?alert_id=${encodeURIComponent(String(id))}&limit=1`, { cache: 'no-store' });
      if (seq !== this.loadSeq) return;
      if (response.ok) {
        const body = await response.json();
        if (seq !== this.loadSeq) return;
        const item = Array.isArray(body?.items)
          ? body.items.find((entry: any) => Number(entry?.id) === id) ?? body.items[0]
          : null;
        if (item) {
          this.record = item;
          return;
        }
      }
      response = await authFetch(`/api/alerts/${encodeURIComponent(String(id))}`, { cache: 'no-store' });
      if (seq !== this.loadSeq) return;
      if (response.status === 401 || response.status === 403 || response.status === 404) {
        this.loadError = '无权查看此历史归档告警，或记录不存在。';
        return;
      }
      if (!response.ok) {
        this.loadError = `读取告警详情失败（HTTP ${response.status}）。`;
        return;
      }
      const data = await response.json();
      if (seq !== this.loadSeq) return;
      this.record = data;
    } catch {
      if (seq === this.loadSeq) this.loadError = '读取告警详情失败，请稍后重试。';
    } finally {
      if (seq === this.loadSeq) this.loading = false;
    }
  }

  override render() {
    const item = this.record;
    return html`
      <section class="record" aria-label="历史归档告警详情">
        <nav class="record-nav" aria-label="返回">
          <a
            class="btn"
            href=${this.listHref}
            @click=${(e: MouseEvent) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
              e.preventDefault();
              this.dispatchEvent(new CustomEvent('alert-record-close', { bubbles: true, composed: true }));
            }}
          >返回告警列表</a>
        </nav>
        <p class="scope-note" role="status">迁移前的 Slide 历史归档记录（只读），不可确认、关闭或重新发起历史分析。</p>
        ${this.loading && !item ? html`<p role="status">正在读取告警 #${this.recordId}…</p>` : nothing}
        ${this.loadError ? html`<p role="alert" class="error">${this.loadError}</p>` : nothing}
        ${item
          ? html`
              <app-card>
                <span slot="header">告警 #${item.id}</span>
                <h3 class="record-title">${item.title || `告警 #${item.id}`}</h3>
                <div class="record-status">
                  <span>对象 ${eventTarget(item)}</span>
                  <span>严重度 <app-badge variant=${severityVariant(item.severity ?? item.level)}>${severityLabel(item.severity ?? item.level)}</app-badge></span>
                  <span>状态 <app-badge variant="muted">${item.status ?? '未知'}</app-badge></span>
                  <span>发生于 ${formatTime(item.created_at)}</span>
                </div>
                ${item.message ? html`<p class="record-body">${item.message}</p>` : nothing}
                ${item.metric_name
                  ? html`<p class="record-meta">指标：${item.metric_name}${item.metric_value != null ? ` = ${item.metric_value}` : ''}${item.threshold_value != null ? `（阈值 ${item.threshold_value}）` : ''}</p>`
                  : nothing}
              </app-card>
            `
          : nothing}
      </section>
    `;
  }
}
