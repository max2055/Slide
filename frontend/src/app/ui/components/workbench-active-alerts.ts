import { LitElement, css, html, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { apiClient, authFetch, SESSION_EXPIRED_EVENT } from '../../../api/index.js';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.ts';
import { alertLevelVariant } from '../alert-levels.ts';
import { navigateWorkbenchLink } from '../workbench-position.ts';
import { displayTime } from '../views/diagnosis-presentation.ts';
import {
  hertzBeatEventsPath,
  hertzBeatEventUrl,
  hertzBeatResourceLabel,
  hertzBeatStatuses,
  hertzBeatSyncNotice,
  monitoringEventTitle,
  readHertzBeatEventPage,
  type HertzBeatEvent,
  type HertzBeatEventPage,
} from '../controllers/monitoring-events-api.ts';
import './app-card.ts';
import './app-badge.ts';
import './app-empty-state.ts';
import './app-notice.ts';

const MAX_RECENT_ALERTS = 6;
const severityLabels: Record<NonNullable<HertzBeatEvent['severity']>, string> = {
  emergency: '紧急',
  critical: '严重',
  warning: '警告',
  info: '提示',
};
const investigationStateLabels: Record<string, string> = {
  queued: '排队中',
  running: '调查中',
  succeeded: '已完成',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
  partial: '部分完成',
  timed_out: '超时',
  outcome_unknown: '待核对',
  unknown: '待核对',
};

@customElement('workbench-active-alerts')
export class WorkbenchActiveAlerts extends LitElement {
  @property({ type: Boolean }) canInvestigate = false;

  @state() private page?: HertzBeatEventPage;
  @state() private lastLoadedAt: string | null = null;
  @state() private loading = false;
  @state() private error = '';
  @state() private accessDenied = false;
  @state() private launchingKey = '';
  @state() private launchError = '';

  private generation = 0;
  private pending?: AbortController;
  private launchPending?: AbortController;

  static override styles = [sharedBtnStyles, css`
    :host { display: block; min-width: 0; }
    .alerts-card::part(footer) { display: none; }
    .alerts-header {
      display: flex; align-items: center; justify-content: space-between;
      gap: var(--space-sm); width: 100%; flex-wrap: wrap;
    }
    .alerts-title {
      display: inline-flex; align-items: center; gap: var(--space-sm);
      font-size: var(--text-md); font-weight: 600; color: var(--text-strong);
    }
    .alerts-header-actions { display: inline-flex; align-items: center; gap: var(--space-xs); flex-wrap: wrap; }
    .alerts-list { display: grid; gap: 0; }
    .alert-row {
      display: grid; grid-template-columns: minmax(0, 1fr) auto;
      gap: var(--space-sm) var(--space-md); align-items: center;
      padding: var(--space-sm) 0; border-bottom: 1px solid var(--border);
    }
    .alert-row:first-child { padding-top: 0; }
    .alert-row:last-child { border-bottom: 0; padding-bottom: 0; }
    .alert-main { min-width: 0; display: grid; gap: 4px; }
    .alert-head { display: flex; align-items: center; gap: var(--space-xs); flex-wrap: wrap; min-width: 0; }
    .alert-name {
      margin: 0; font-size: var(--text-base); font-weight: 600;
      color: var(--text-strong); overflow-wrap: anywhere;
    }
    .alert-meta { font-size: var(--text-xs); color: var(--muted); display: flex; gap: var(--space-sm); flex-wrap: wrap; }
    .alert-actions { display: flex; align-items: center; gap: var(--space-xs); flex-wrap: wrap; justify-content: flex-end; }
    .alerts-notice { margin-bottom: var(--space-sm); }
    .alerts-status { margin: 0; color: var(--muted); font-size: var(--text-sm); }
    @media (max-width: 720px) {
      .alert-row { grid-template-columns: minmax(0, 1fr); }
      .alert-actions { justify-content: flex-start; }
    }
  `];

  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener(SESSION_EXPIRED_EVENT, this.invalidate);
    window.addEventListener('slide-permissions-loaded', this.invalidate);
    void this.load();
  }

  override disconnectedCallback() {
    this.invalidate();
    window.removeEventListener(SESSION_EXPIRED_EVENT, this.invalidate);
    window.removeEventListener('slide-permissions-loaded', this.invalidate);
    super.disconnectedCallback();
  }

  private invalidate = () => {
    this.generation++;
    this.pending?.abort();
    this.launchPending?.abort();
    this.loading = false;
    this.launchingKey = '';
    this.page = undefined;
    this.lastLoadedAt = null;
    this.error = '';
    this.launchError = '';
  };

  async load() {
    this.pending?.abort();
    const controller = new AbortController();
    this.pending = controller;
    const generation = ++this.generation;
    const session = apiClient.getSessionContext();
    const current = () => this.isConnected && generation === this.generation && session === apiClient.getSessionContext();
    this.loading = true;
    this.error = '';
    this.accessDenied = false;
    this.launchError = '';
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
      const page = await readHertzBeatEventPage({ kind: 'alert', status: 'open' }, MAX_RECENT_ALERTS, 0, signal);
      if (current()) {
        this.page = page;
        this.lastLoadedAt = new Date().toISOString();
      }
    } catch (error) {
      if (!current() || controller.signal.aborted) return;
      const status = (error as { status?: number })?.status;
      if (status === 401 || status === 403) {
        this.page = undefined;
        this.lastLoadedAt = null;
        this.accessDenied = true;
        this.error = '当前账号无权读取实时告警或访问权限已变更。';
      } else {
        this.error = error instanceof Error && error.message ? error.message : '监控告警读取失败，当前状态有待核对。';
      }
    } finally {
      if (current()) this.loading = false;
    }
  }

  private async launchInvestigation(item: HertzBeatEvent) {
    const key = `${item.kind}:${item.id}`;
    if (!this.canInvestigate || this.launchingKey) return;
    const session = apiClient.getSessionContext();
    const controller = new AbortController();
    this.launchPending = controller;
    const current = () => this.isConnected && !controller.signal.aborted && session === apiClient.getSessionContext();
    this.launchingKey = key;
    this.launchError = '';
    try {
      const response = await authFetch(`${hertzBeatEventsPath}/${item.kind}/${item.id}/investigation`, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      if (!response.ok) {
        if (current()) {
          this.launchError = [401, 403, 404].includes(response.status)
            ? '当前无权对该告警发起调查，或告警绑定已变化。'
            : '调查暂未创建，请刷新核对。';
        }
        return;
      }
      const result = await response.json() as { investigationId?: string };
      if (current() && typeof result.investigationId === 'string' && /^[a-f0-9-]{36}$/.test(result.investigationId)) {
        this.dispatchEvent(new CustomEvent('workbench-open-investigation', {
          bubbles: true,
          composed: true,
          detail: { id: result.investigationId },
        }));
      }
    } catch {
      if (current()) this.launchError = '未收到调查回执，请刷新核对是否已创建。';
    } finally {
      if (current()) this.launchingKey = '';
    }
  }

  private renderRow(item: HertzBeatEvent) {
    const key = `${item.kind}:${item.id}`;
    const isLaunching = this.launchingKey === key;
    const eventHref = hertzBeatEventUrl(item, 'open', '/workbench');
    const investigationHref = item.investigationId
      ? `/workbench?investigation=${encodeURIComponent(item.investigationId)}&returnTo=${encodeURIComponent('/workbench')}`
      : '';
    const invState = item.investigationStatus ? investigationStateLabels[item.investigationStatus] ?? '进行中' : '';
    const severityVariant = item.severity === 'emergency' ? 'danger' : item.severity ? alertLevelVariant(item.severity) : 'muted';
    return html`
      <article class="alert-row" data-hertzbeat-alert=${key}>
        <div class="alert-main">
          <div class="alert-head">
            <app-badge variant=${item.status === 'firing' ? 'warn' : 'muted'}>${hertzBeatStatuses[item.status]}</app-badge>
            ${item.severity ? html`<app-badge variant=${severityVariant}>${severityLabels[item.severity]}</app-badge>` : nothing}
            <h3 class="alert-name">${monitoringEventTitle(item.title)}</h3>
          </div>
          <div class="alert-meta">
            <span>${hertzBeatResourceLabel(item.resource)}</span>
            <span>触发于 ${displayTime(new Date(item.startedAt).toISOString())}</span>
            ${invState ? html`<span>调查：${invState}</span>` : nothing}
          </div>
        </div>
        <div class="alert-actions">
          <a class="btn-ghost btn-sm" href=${eventHref}>查看事件</a>
          ${item.investigationBlock === 'platform'
            ? html`<a class="btn btn-sm" href="/health?view=observations">平台诊断</a>`
            : item.investigationId
              ? html`<a class="btn btn-sm" href=${investigationHref} @click=${(e: MouseEvent) => navigateWorkbenchLink(e, investigationHref)}>查看调查</a>`
              : this.canInvestigate && !item.investigationBlock
                ? html`<button type="button" class="btn-primary btn-sm" ?disabled=${Boolean(this.launchingKey)}
                    @click=${() => void this.launchInvestigation(item)}>${isLaunching ? '发起中…' : '发起调查'}</button>`
                : nothing}
        </div>
      </article>
    `;
  }

  override render() {
    const page = this.page;
    const items = page?.items ?? [];
    const syncNotice = hertzBeatSyncNotice(page);
    const hasUnknownEmpty = Boolean(
      page?.enabled && items.length === 0 && (
        page.upstreamStatus === 'unavailable'
        || page.upstreamStatus === 'stale'
        || page.scanStatus === 'unavailable'
        || Boolean(this.error)
      ),
    );
    const hasIncompleteEmpty = Boolean(page?.enabled && items.length === 0 && !hasUnknownEmpty && page.scanStatus === 'incomplete');
    const hasMore = Boolean(page && (page.nextOffset !== null || (typeof page.total === 'number' && page.total > items.length)));
    const countLabel = page && typeof page.total === 'number' && page.total > items.length
      ? String(page.total)
      : hasMore
        ? `${items.length}+`
        : String(items.length);
    const staleSnapshotTime = page?.lastSuccessAt
      ? displayTime(new Date(page.lastSuccessAt).toISOString())
      : (this.lastLoadedAt ? displayTime(this.lastLoadedAt) : null);
    const errorNotice = this.error && page && !this.accessDenied
      ? `${this.error} 以下为最后成功采集的过期快照${staleSnapshotTime ? `（${staleSnapshotTime}）` : ''}，不能代表当前实际告警状态。`
      : this.error;
    return html`
      <app-card class="alerts-card">
        <div slot="header" class="alerts-header">
          <div class="alerts-title">
            <span>近期活跃告警</span>
            ${page?.enabled
              ? hasUnknownEmpty
                ? html`<app-badge variant="warn">待核对</app-badge>`
                : hasIncompleteEmpty
                  ? html`<app-badge variant="warn">扫描中</app-badge>`
                  : html`<app-badge variant=${items.length > 0 ? 'warn' : 'muted'}>${countLabel}</app-badge>`
              : page?.enabled === false
                ? html`<app-badge variant="muted">未启用</app-badge>`
                : nothing}
          </div>
          <div class="alerts-header-actions">
            <a class="btn-ghost btn-sm" href="/events?view=active">告警事件中心</a>
            <button type="button" class="btn btn-refresh" ?disabled=${this.loading || Boolean(this.launchingKey)}
              @click=${() => void this.load()}>刷新</button>
          </div>
        </div>
        ${errorNotice ? html`<div class="alerts-notice"><app-notice role="alert" severity="warning">${errorNotice}</app-notice></div>` : nothing}
        ${this.launchError ? html`<div class="alerts-notice"><app-notice role="alert" severity="warning">${this.launchError}</app-notice></div>` : nothing}
        ${syncNotice ? html`<div class="alerts-notice"><app-notice severity="warning">${syncNotice}</app-notice></div>` : nothing}
        ${this.loading && !page ? html`<p class="alerts-status" role="status">正在读取实时活跃告警…</p>`
          : page && !page.enabled ? html`<app-empty-state title="实时告警同步未启用" description="当前环境尚未接入 HertzBeat 告警同步；可直接新建手动调查，或前往告警事件中心核对记录。"></app-empty-state>`
          : items.length > 0 ? html`<div class="alerts-list" role="region" aria-label="近期活跃告警列表">
              ${items.map(item => this.renderRow(item))}
            </div>`
          : !this.error && !this.accessDenied && page ? html`
              <app-empty-state
                title=${hasUnknownEmpty ? '实时告警状态待核对' : hasIncompleteEmpty ? '实时告警扫描中' : '暂无活跃告警'}
                description=${page.upstreamStatus === 'fresh' && !hasUnknownEmpty && !hasIncompleteEmpty ? '当前监控同步窗口内没有未恢复告警。' : '当前列表未返回活跃告警，上游状态仍待核对。'}
              ></app-empty-state>
            ` : nothing}
      </app-card>
    `;
  }
}
