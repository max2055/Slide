import { LitElement, css, html, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { authFetch } from '../../../api/index.ts';
import type { SystemEventSummary, SystemEventDetail, SystemEventsPage } from '../../../api/generated/public-api.ts';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.ts';
import '../components/app-card.ts';
import '../components/app-empty-state.ts';
import '../components/app-badge.ts';
import '../components/app-data-table.ts';
import '../components/app-dialog.ts';

class SystemEventAccessError extends Error {}

type CollectionState = 'enabled' | 'disabled' | 'inactive' | 'unknown';
const componentLabels: Record<string, string> = {
  api: 'API 服务', agent: 'Agent 运行时', queue: '任务队列', collector: '采集器',
};
const componentLabel = (component: string) =>
  Object.hasOwn(componentLabels, component) ? componentLabels[component] : component || '—';
const formatTime = (time: string) => Number.isFinite(Date.parse(time))
  ? new Date(time).toLocaleString('zh-CN', { hour12: false }) : '—';

@customElement('system-events-page')
export class SystemEventsPageElement extends LitElement {
  @property({ attribute: false }) eventId = "";
  @state() private items: SystemEventSummary[] = [];
  @state() private detail: SystemEventDetail | null = null;
  @state() private loading = true;
  @state() private error = '';
  @state() private truncated = false;
  @state() private listLoaded = false;
  @state() private collectionState: CollectionState = 'unknown';
  @state() private collectionLoading = true;
  private generation = 0;
  private collectionRequest = 0;
  static styles = [sharedBtnStyles, css`
    :host { display: block; min-width: 0; max-width: 1200px; }
    header { display: flex; justify-content: space-between; align-items: center; gap: var(--space-sm); margin-bottom: var(--space-lg); }
    h1 { font-size: var(--text-xl); margin: 0; }
    .event-card::part(body) { padding: 0; }
    .event-card::part(header), .event-card::part(footer) { display: none; }
    .meta { padding: var(--space-md) var(--space-lg); margin: 0; }
    .caption { color: var(--muted); font-size: var(--text-sm); }
    .error { color: var(--danger); }
    .table-scroll { overflow-x: auto; }
    .event-title { display: block; color: var(--text-strong); font-weight: 600; overflow-wrap: anywhere; }
    .event-code { display: block; margin-top: var(--space-xs); }
    .nowrap { white-space: nowrap; }
    .fields { display: grid; gap: var(--space-md); grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .fields dt { color: var(--muted); }
    .fields dd { margin: var(--space-xs) 0 0; overflow-wrap: anywhere; }
    details summary { cursor: pointer; }
    pre { white-space: pre-wrap; overflow-wrap: anywhere; }
  `];
  private invalidate = () => {
    this.generation++;
    this.collectionRequest++;
    this.items = [];
    this.detail = null;
    this.loading = false;
    this.error = '权限或会话已变化，请刷新核对。';
    this.listLoaded = false;
    this.truncated = false;
    this.collectionState = 'unknown';
    this.collectionLoading = false;
  };
  override connectedCallback() { super.connectedCallback(); window.addEventListener('slide-session-expired', this.invalidate); window.addEventListener('slide-permissions-loaded', this.invalidate); void this.load(); }

  override disconnectedCallback() { this.invalidate(); window.removeEventListener('slide-session-expired', this.invalidate); window.removeEventListener('slide-permissions-loaded', this.invalidate); super.disconnectedCallback(); }
  private async request<T>(path: string): Promise<T> {
    const response = await authFetch(`/api/platform/system-events${path}`, { cache: 'no-store' });
    if ([401, 403, 404].includes(response.status)) throw new SystemEventAccessError('无访问权限或登录已失效。');
    if (!response.ok) throw new Error('异常记录暂不可读，请刷新重试。');
    return response.json();
  }
  private async readCollectionState(): Promise<CollectionState> {
    try {
      const response = await authFetch('/api/platform/observations', { cache: 'no-store' });
      if (response.status === 401 || response.status === 403)
        throw new SystemEventAccessError('无访问权限或登录已失效。');
      if (!response.ok) return 'unknown';
      const collection = (await response.json())?.system?.collection;
      if (collection?.effective === true) return 'enabled';
      if (collection?.configured === false) return 'disabled';
      if (collection?.configured === true && collection?.effective === false) return 'inactive';
      return 'unknown';
    } catch (error) {
      if (error instanceof SystemEventAccessError) throw error;
      return 'unknown';
    }
  }
  private async loadCollectionState() {
    const request = ++this.collectionRequest;
    this.collectionState = 'unknown';
    this.collectionLoading = true;
    try {
      const state = await this.readCollectionState();
      if (request !== this.collectionRequest) return;
      this.collectionState = state;
      this.collectionLoading = false;
    } catch {
      if (request !== this.collectionRequest) return;
      this.invalidate();
      this.error = '无访问权限或登录已失效。';
    }
  }
  private clearLinkedEvent() {
    if (!this.eventId) return;
    const url = new URL(location.href);
    if (url.searchParams.get('event') === this.eventId) {
      url.searchParams.delete('event');
      history.replaceState(history.state, '', url);
    }
    this.eventId = '';
  }

  private closeDetail() {
    const wasLinked = this.detail?.eventId === this.eventId;
    if (wasLinked) this.clearLinkedEvent();
    this.generation++;
    this.detail = null;
    this.error = '';
    this.loading = false;
    if (wasLinked) void this.updateComplete.then(() => this.renderRoot.querySelector<HTMLButtonElement>('.btn-refresh')?.focus());
  }
  private async load(id?: string) {
    const generation = ++this.generation;
    this.loading = true; this.error = ''; this.detail = null;
    if (!id) {
      this.items = [];
      this.listLoaded = false;
      this.truncated = false;
      void this.loadCollectionState();
    }
    try {
      if (id) {
        const detail = await this.request<SystemEventDetail>(`/${encodeURIComponent(id)}`);
        if (detail?.eventId !== id) throw new Error('异常详情与所选记录不一致，请刷新重试。');
        if (generation === this.generation) this.detail = detail;
      } else {
        const page = await this.request<SystemEventsPage>('');
        if (generation === this.generation) {
          if (!Array.isArray(page?.items) || typeof page.truncated !== 'boolean') throw new Error('异常记录暂不可读，请刷新重试。');
          this.items = page.items;
          this.truncated = page.truncated;
          this.listLoaded = true;
          if (/^[a-f0-9-]{36}$/.test(this.eventId)) void this.load(this.eventId);
        }
      }
    } catch (error) {
      if (generation === this.generation) {
        if (error instanceof SystemEventAccessError) this.invalidate();
        this.error = error instanceof Error && !(error instanceof SyntaxError || error instanceof TypeError)
          ? error.message : '异常记录暂不可读，请刷新重试。';
      }
    } finally { if (generation === this.generation) this.loading = false; }
  }
  private async openDraft(eventId: string) {
    const g = ++this.generation; this.loading = true; this.error = '';
    try {
      const response = await authFetch(`/api/platform/system-events/${encodeURIComponent(eventId)}/investigation`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      if ([401, 403, 404].includes(response.status)) throw new SystemEventAccessError('原异常或已有调查无访问权限，请联系管理员授权。');
      const data = response.ok ? await response.json().catch(() => null) : null;
      if (data?.eventId !== eventId || data.modelInvoked !== false || typeof data.id !== 'string'
        || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(data.id)) throw new Error('调查保存回执未确认，请从同一异常重试。');
      if (g === this.generation) location.assign(`/workbench?investigation=${encodeURIComponent(data.id)}`);
    } catch (error) {
      if (g === this.generation) {
        if (error instanceof SystemEventAccessError) this.invalidate();
        this.error = error instanceof Error ? error.message : '调查入口暂不可用。';
      }
    }
    finally { if (g === this.generation) this.loading = false; }
  }
  private renderInvestigationState(event: SystemEventSummary) {
    if (event.investigationId) return html`<app-badge variant="info">已关联</app-badge>`;
    if (event.disposition === 'suppressed') return '未自动派发';
    return '暂无可打开的调查';
  }

  private renderDetail() {
    const event = this.detail;
    if (!event) return nothing;
    return html`<app-dialog .open=${true} .closable=${!this.loading} size="lg" title="异常详情" @app-dialog-close=${this.closeDetail}>
      <strong class="event-title">${event.summary}</strong>
      <dl class="fields">
        <div><dt>发生时间</dt><dd>${formatTime(event.occurredAt)}</dd></div>
        <div><dt>组件</dt><dd>${componentLabel(event.component)}</dd></div>
        <div><dt>错误码</dt><dd><code>${event.stableErrorCode || '—'}</code></dd></div>
        <div><dt>调查</dt><dd>${this.renderInvestigationState(event)}</dd></div>
      </dl>
      <details><summary>原始错误事实</summary><pre>${JSON.stringify(event.fact, null, 2)}</pre></details>
      ${this.error ? html`<p role="alert" class="error">${this.error}</p>` : nothing}
      <button slot="footer" type="button" class="btn" ?disabled=${this.loading} @click=${this.closeDetail}>关闭</button>
      ${event.investigationId
        ? html`<a slot="footer" class="btn btn-primary" href=${`/workbench?investigation=${encodeURIComponent(event.investigationId)}`}>打开调查</a>`
        : html`<button slot="footer" type="button" class="btn btn-primary" ?disabled=${this.loading} @click=${() => void this.openDraft(event.eventId)}>
            ${this.loading ? '保存中…' : '创建调查草稿'}
          </button>`}
    </app-dialog>`;
  }

  override render() {
    const rows = this.items.map(event => ({
      summary: html`<span class="event-title" data-event-id=${event.eventId}>${event.summary}</span>
        ${event.stableErrorCode ? html`<small class="caption event-code">${event.stableErrorCode}</small>` : nothing}`,
      occurredAt: html`<span class="nowrap">${formatTime(event.occurredAt)}</span>`,
      component: componentLabel(event.component),
      investigation: this.renderInvestigationState(event),
      action: html`<button type="button" class="btn btn-ghost"
        aria-label=${`详情 · ${event.summary}`} @click=${() => void this.load(event.eventId)}>详情</button>`,
    }));
    const collectionNotes = {
      enabled: '', disabled: '记录采集已关闭，仍可查看历史。',
      inactive: '此实例的记录采集尚未生效，仍可查看历史。', unknown: '暂无法确认记录采集状态。',
    };
    const collectionNote = this.collectionLoading ? '' : collectionNotes[this.collectionState];
    return html`
      <header>
        <h1>内部异常记录</h1>
        <button type="button" aria-busy=${this.loading} class="btn btn-refresh" ?disabled=${this.loading}
          @click=${() => void this.load()}>刷新</button>
      </header>
      <app-card class="event-card">
        ${collectionNote ? html`<p class="meta caption">${collectionNote}</p>` : nothing}
        ${this.error && !this.detail ? html`<div class="meta error" role="alert">${this.error}
          ${this.eventId ? html`<button type="button" class="btn btn-ghost"
            @click=${() => { this.clearLinkedEvent(); void this.load(); }}>返回异常列表</button>` : nothing}
        </div>` : nothing}
        ${this.loading && !this.detail ? html`<p class="meta caption" role="status">正在读取异常记录…</p>` : nothing}
        ${rows.length ? html`<div class="table-scroll" tabindex="0" role="region" aria-label="异常记录">
          <app-data-table .striped=${false} .columns=${[
            { key: 'summary', label: '异常' }, { key: 'component', label: '组件' },
            { key: 'occurredAt', label: '发生时间' }, { key: 'investigation', label: '调查' },
            { key: 'action', label: '操作' },
          ]} .rows=${rows}></app-data-table>
        </div>` : this.listLoaded && !this.loading && !this.detail ? html`<app-empty-state title="暂无异常记录"></app-empty-state>` : nothing}
        ${this.truncated && rows.length ? html`<p class="meta caption">仅显示最近 100 条记录。</p>` : nothing}
      </app-card>
      ${this.renderDetail()}
    `;
  }
}
