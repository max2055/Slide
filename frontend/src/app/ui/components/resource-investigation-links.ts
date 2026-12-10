import { detailWindow, resourceContextUrl, detailReturnUrl, type DetailWindow } from './resource-detail-context.js';
import { investigationEntryHref } from '../controllers/investigation-entry.js';
import { LitElement, css, html, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { investigationApi, investigationErrorText, type InvestigationList } from '../controllers/investigation-api.ts';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.ts';
import { readHertzBeatEventPage } from '../controllers/monitoring-events-api.js';

export type ResourceType = 'instance' | 'server' | 'network_device';
export function resourceDetailUrl(type: ResourceType, id: number) {
  return type === 'instance' ? `/?tab=instance-detail&id=${id}` : type === 'server'
    ? `/?tab=server-detail&id=${id}` : `/?tab=network-device-detail&networkDeviceId=${id}`;
}
@customElement('resource-investigation-links')
export class ResourceInvestigationLinks extends LitElement {
  @property() resourceType: ResourceType = 'instance';
  @property({ type: Number }) resourceId = 0;
  @property({ attribute: false }) monitoringEvents = false;
  @state() private items: InvestigationList['items'] = [];
  @state() private total: number | null = null;
  @state() private hasMore = false;
  @state() private loading = false;
  @state() private error = '';
  @state() private recent?: { resource: string; range: DetailWindow; total?: number };
  private recentRequest?: AbortController;
  private generation = 0;
  private invalidate = () => {
    ++this.generation; this.items = []; this.total = null; this.hasMore = false; this.error = '权限已变更，请重新加载。'; this.loading = false;
    this.recentRequest?.abort(); this.recent = undefined;
  };
  static styles = [sharedBtnStyles, css`
    :host { display:inline-flex; align-items:center; min-width:0; }
    .ctx-links { display:flex; align-items:center; flex-wrap:wrap; gap:4px; }
    .ctx-link {
      display:inline-flex; align-items:center; gap:5px;
      padding:5px 9px; border-radius:var(--radius-sm);
      border:1px solid transparent; background:transparent;
      color:var(--muted-strong); font-size:12.5px; font-weight:500;
      text-decoration:none; white-space:nowrap; cursor:pointer;
      transition:background 120ms ease, color 120ms ease;
    }
    .ctx-link:hover { background:var(--bg-hover); color:var(--accent-text); }
    .ctx-link.is-accent {
      color:var(--accent-text); background:var(--accent-subtle);
      border-color:color-mix(in srgb, var(--accent) 18%, transparent); font-weight:600;
    }
    .ctx-link.is-accent:hover { background:color-mix(in srgb, var(--accent) 14%, transparent); }
    .ctx-pill {
      display:inline-flex; align-items:center; justify-content:center;
      min-width:16px; height:16px; padding:0 5px; border-radius:999px;
      background:var(--accent); color:#fff; font-size:11px; font-weight:600;
      font-variant-numeric:tabular-nums;
    }
    .ctx-retry {
      border:0; background:transparent; color:var(--danger); font-size:12px;
      padding:4px 6px; cursor:pointer; border-radius:var(--radius-sm);
    }
    .ctx-retry:hover { background:var(--danger-subtle); }
  `];
  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('slide-permissions-loaded', this.invalidate);
    window.addEventListener('slide-resource-window', this.windowChanged);
    window.addEventListener('slide-session-expired', this.invalidate);
  }
  disconnectedCallback() {
    this.invalidate();
    window.removeEventListener('slide-permissions-loaded', this.invalidate);
    window.removeEventListener('slide-resource-window', this.windowChanged);
    window.removeEventListener('slide-session-expired', this.invalidate);
    super.disconnectedCallback();
  }
  protected updated(changed: Map<string, unknown>) {
    if (changed.has('resourceId') || changed.has('resourceType')) void this.load();
    if (changed.has('resourceId') || changed.has('resourceType') || changed.has('monitoringEvents')) void this.refreshRecentEvents();
  }
  async refreshRecentEvents() {
    this.recentRequest?.abort();
    const { resourceType: type, resourceId: id } = this;
    if (!this.monitoringEvents || !this.isConnected || !Number.isSafeInteger(id) || id <= 0) return;
    const request = new AbortController();
    this.recentRequest = request;
    const to = Date.now();
    const range = { from: new Date(to - 86_400_000).toISOString(), to: new Date(to).toISOString() };
    const resource = `${type}:${id}`;
    this.recent = { resource, range };
    try {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]);
      const page = await readHertzBeatEventPage({ kind: 'alert', window: { resource: { type, id }, ...range } }, 1, 0, signal);
      if (!request.signal.aborted && this.monitoringEvents && type === this.resourceType && id === this.resourceId && page.enabled
        && page.upstreamStatus === 'fresh') this.recent = { resource, range, total: page.total };
    } catch { /* The detail window can report the current read failure. */ }
  }
  private async load() {
    const generation = ++this.generation;
    this.items = []; this.error = ''; this.loading = true;
    try {
      if (!['instance','server','network_device'].includes(this.resourceType) || !Number.isSafeInteger(this.resourceId) || this.resourceId <= 0) return;
      const list = await investigationApi<InvestigationList & { total?: number; hasMore?: boolean; nextCursor?: string | null }>(`?resource=${this.resourceType}:${this.resourceId}&limit=5`);
      if (!Array.isArray(list?.items)) throw new Error('INVESTIGATION_RESPONSE_INVALID');
      if (generation === this.generation) {
        this.items = list.items;
        this.total = typeof list.total === 'number' && Number.isFinite(list.total) ? list.total : null;
        this.hasMore = Boolean(list.hasMore || list.nextCursor || (this.total !== null && this.total > list.items.length));
      }
    } catch (error) { if (generation === this.generation) this.error = investigationErrorText(error); }
    finally { if (generation === this.generation) this.loading = false; }
  }
  private windowChanged = (e: Event) => { const d=(e as CustomEvent).detail;if(d?.type===this.resourceType&&d?.id===this.resourceId){this.requestUpdate();} };
  render() {
    const range = detailWindow(this.resourceType, this.resourceId);
    const recent = this.monitoringEvents && this.recent?.resource === `${this.resourceType}:${this.resourceId}` ? this.recent : undefined;
    const context = {
      schemaVersion: 1 as const,
      resourceRefs: [{ type: this.resourceType, id: this.resourceId, role: 'primary' as const }],
      from: range.from, to: range.to, sourceEventIds: [],
      returnTo: detailReturnUrl(this.resourceType, this.resourceId, range),
    };
    return html`<div class="ctx-links" role="region" aria-label="资源上下文">
      <a class="ctx-link" href=${resourceContextUrl(this.resourceType, this.resourceId, 'events', recent?.range ?? range, range)}
        title=${recent ? '查看最近 24 小时内的资源告警事件' : '查看资源事件'}>
        ${recent ? '近期事件' : '事件'}${recent?.total ? html`<span class="ctx-pill">${recent.total}</span>` : nothing}</a>
      <a class="ctx-link" href=${resourceContextUrl(this.resourceType, this.resourceId, 'audit-center', range)}>审计</a>
      ${!this.loading && !this.error && this.items.length > 0 ? html`
        <a class="ctx-link" title=${`最近调查：${this.items[0].title}${this.hasMore && this.total === null ? '（仅展示前 5 条）' : ''}`}
          href=${this.items.length === 1 && !this.hasMore ? `/workbench?investigation=${encodeURIComponent(this.items[0].id)}` : `/workbench?resource=${this.resourceType}:${this.resourceId}`}>
          <span>调查记录</span><span class="ctx-pill">${this.total !== null ? this.total : this.hasMore ? `${this.items.length}+` : this.items.length}</span>
        </a>` : nothing}
      <a class="ctx-link is-accent" href=${investigationEntryHref(context)}>AI 调查</a>
      ${this.error ? html`<span role="alert" style="display:inline-flex;align-items:center;gap:4px;"><span style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0);">${this.error}</span><button class="ctx-retry" type="button" title=${this.error} @click=${this.load}>重试加载调查</button></span>` : nothing}
    </div>`;
  }
}
