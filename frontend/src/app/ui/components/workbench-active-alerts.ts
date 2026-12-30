import { LitElement, css, html, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { apiClient, authFetch, SESSION_EXPIRED_EVENT } from '../../../api/index.js';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.ts';
import { alertLevelVariant } from '../alert-levels.ts';
import { navigateWorkbenchLink } from '../workbench-position.ts';
import { displayTime } from '../views/diagnosis-presentation.ts';
import { formatCompactDateTime, formatOngoingDuration } from '../views/workbench-telemetry.ts';
import {
  hertzBeatEventsPath, hertzBeatEventUrl, hertzBeatResourceLabel, hertzBeatSyncNotice,
  monitoringEventTitle, readHertzBeatEventPage, type AlertPulse12h, type HertzBeatEvent, type HertzBeatEventPage,
} from '../controllers/monitoring-events-api.ts';
import './app-card.ts';
import './app-badge.ts';
import './app-empty-state.ts';
import './app-notice.ts';

const MAX_RECENT_ALERTS = 6;
const severityLabels: Record<NonNullable<HertzBeatEvent['severity']>, string> = { emergency: '紧急', critical: '严重', warning: '警告', info: '提示' };
const investigationStateLabels: Record<string, string> = {
  queued: '排队中', running: '调查中', succeeded: '已完成', completed: '已完成', failed: '失败',
  cancelled: '已取消', partial: '部分完成', timed_out: '超时', outcome_unknown: '待核对', unknown: '待核对',
};

export type AlertSeverityFilter = 'all' | 'critical' | 'warning';
export interface AlertsSummaryEventDetail {
  loaded: boolean;
  enabled: boolean;
  upstreamStatus: HertzBeatEventPage['upstreamStatus'] | null;
  criticalCount: number;
  warningCount: number;
  openTotal: number;
  pulse12h: AlertPulse12h | null;
}

@customElement('workbench-active-alerts')
export class WorkbenchActiveAlerts extends LitElement {
  @property({ type: Boolean }) canInvestigate = false;
  @property({ type: String }) severityFilter: AlertSeverityFilter = 'all';
  @state() private unlinkedOnly = false;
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
    .alerts-card::part(body) { padding: 0; }
    .alerts-header { display: flex; align-items: center; justify-content: space-between; gap: var(--space-sm); width: 100%; flex-wrap: wrap; min-height: 32px; }
    .alerts-title { display: inline-flex; align-items: center; gap: var(--space-sm); font-size: var(--text-md); font-weight: 700; color: var(--text-strong); flex-wrap: wrap; }
    .alerts-title-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--danger); flex-shrink: 0; }
    .alerts-title-dot--muted { background: var(--border-strong); }
    .alerts-header-actions { display: inline-flex; align-items: center; gap: var(--space-xs); flex-wrap: wrap; }
    .filter-clear-chip {
      display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px; border-radius: 6px;
      border: 1px solid color-mix(in srgb, var(--danger) 28%, var(--border));
      background: var(--danger-subtle); color: var(--danger); font-size: 11.5px; font-weight: 600; cursor: pointer;
    }
    .filter-clear-chip--warn { border-color: #fde68a; background: var(--warn-subtle); color: var(--warn); }
    .unlinked-toggle {
      font-size: 12px; padding: 4px 10px; border-radius: 6px; border: 1px solid var(--border);
      background: var(--panel-strong); color: var(--muted); cursor: pointer; transition: all 120ms ease;
    }
    .unlinked-toggle:hover { color: var(--text-strong); background: var(--bg-hover); }
    .unlinked-toggle[aria-pressed="true"] {
      color: var(--accent-text); background: var(--info-subtle);
      border-color: color-mix(in srgb, var(--accent) 30%, var(--border)); font-weight: 600;
    }
    .alerts-notices { padding: var(--space-sm) var(--space-lg) 0; display: grid; gap: var(--space-xs); }
    .alerts-list { display: grid; gap: 0; }
    .alert-row {
      position: relative; display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: var(--space-sm) var(--space-md);
      align-items: center; padding: 12px var(--space-lg) 12px 18px; border-bottom: 1px solid var(--border);
      transition: background-color 140ms ease;
    }
    .alert-row:hover { background: var(--panel-strong); }
    .alert-row:last-child { border-bottom: 0; }
    .alert-row-edge {
      position: absolute; left: 0; top: 12px; bottom: 12px; width: 2px; border-radius: 0 2px 2px 0;
      opacity: 0.34; transition: opacity 140ms ease;
    }
    .alert-row:hover .alert-row-edge { opacity: 0.75; }
    .alert-row-edge--danger { background: var(--danger); }
    .alert-row-edge--warn { background: var(--warn); }
    .alert-row-edge--muted { background: var(--border-strong); }
    .alert-main { min-width: 0; display: grid; gap: 6px; }
    .alert-head { display: flex; align-items: center; gap: 6px; min-width: 0; }
    .alert-name { margin: 0; font-size: var(--text-base); font-weight: 600; color: var(--text-strong); min-width: 0; flex: 1 1 auto; }
    .alert-title-link {
      display: inline-flex; align-items: center; gap: 4px; max-width: 100%; color: inherit; text-decoration: none;
    }
    .alert-title-link span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .alert-title-link:hover { color: var(--accent-text); text-decoration: underline; }
    .alert-title-arrow { opacity: 0; font-size: 11px; color: var(--accent-text); flex-shrink: 0; transition: opacity 120ms ease; }
    .alert-row:hover .alert-title-arrow, .alert-title-link:focus-visible .alert-title-arrow { opacity: 0.85; }
    .alert-meta { font-size: 11.5px; color: var(--muted); display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .alert-chip {
      font-family: var(--mono); font-variant-numeric: tabular-nums; font-size: 11px; font-weight: 500;
      padding: 1px 6px; border-radius: 4px; background: var(--bg-muted); color: var(--text); border: 1px solid var(--border);
    }
    .alert-duration {
      font-family: var(--mono); font-variant-numeric: tabular-nums; font-size: 11px; font-weight: 500;
      padding: 1px 6px; border-radius: 4px; background: var(--panel-strong); color: var(--muted-strong); border: 1px solid var(--border);
    }
    .alert-time { font-family: var(--mono); font-variant-numeric: tabular-nums; font-size: 11px; color: var(--muted); }
    .alert-linked {
      font-size: 11px; font-weight: 600; padding: 1px 6px; border-radius: 4px;
      background: var(--accent-2-subtle); color: var(--accent-2); border: 1px solid color-mix(in srgb, var(--accent-2) 25%, transparent);
    }
    .alert-actions { display: flex; align-items: center; gap: var(--space-xs); justify-content: flex-end; flex-shrink: 0; }
    .alert-launch-btn {
      background: color-mix(in srgb, var(--accent) 5%, transparent); color: var(--accent-text);
      border: 1px solid color-mix(in srgb, var(--accent) 30%, var(--border)); font-weight: 600;
    }
    .alert-launch-btn:hover:not(:disabled) { background: var(--accent); color: #fff; border-color: var(--accent); }
    .alerts-status { margin: 0; padding: 24px var(--space-lg); color: var(--muted); font-size: var(--text-sm); text-align: center; }
    .alerts-empty-wrap { padding: var(--space-lg); }
    .alerts-footer {
      display: flex; align-items: center; justify-content: space-between; gap: var(--space-sm); flex-wrap: wrap;
      padding: 10px var(--space-lg); border-top: 1px solid var(--border); background: var(--panel-strong);
      font-size: 12px; color: var(--muted);
    }
    .alerts-footer a { color: var(--accent-text); text-decoration: none; font-weight: 600; }
    .alerts-footer a:hover { text-decoration: underline; }
    @media (max-width: 720px) { .alert-row { grid-template-columns: minmax(0, 1fr); } .alert-actions { justify-content: flex-start; } }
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

  private emitSummary() {
    const page = this.page;
    const items = page?.items ?? [];
    const pulse = page?.pulse12h ?? null;
    const criticalCount = pulse ? pulse.criticalCount : items.filter(i => i.severity === 'critical' || i.severity === 'emergency').length;
    const warningCount = pulse ? pulse.warningCount : items.filter(i => i.severity === 'warning').length;
    const openTotal = pulse ? pulse.openTotal : (typeof page?.total === 'number' ? page.total : items.length);
    this.dispatchEvent(new CustomEvent<AlertsSummaryEventDetail>('alerts-summary', {
      bubbles: true, composed: true,
      detail: {
        loaded: Boolean(page) && !this.loading,
        enabled: Boolean(page?.enabled),
        upstreamStatus: page?.upstreamStatus ?? null,
        criticalCount, warningCount, openTotal, pulse12h: pulse,
      },
    }));
  }

  private invalidate = () => {
    this.generation++; this.pending?.abort(); this.launchPending?.abort();
    this.loading = false; this.launchingKey = ''; this.page = undefined; this.lastLoadedAt = null; this.error = ''; this.launchError = '';
    this.emitSummary();
  };

  async load() {
    this.pending?.abort();
    const controller = new AbortController();
    this.pending = controller;
    const generation = ++this.generation, session = apiClient.getSessionContext();
    const current = () => this.isConnected && generation === this.generation && session === apiClient.getSessionContext();
    this.loading = true; this.error = ''; this.accessDenied = false; this.launchError = '';
    try {
      const page = await readHertzBeatEventPage({ kind: 'alert', status: 'open' }, MAX_RECENT_ALERTS, 0, AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]));
      if (current()) { this.page = page; this.lastLoadedAt = new Date().toISOString(); }
    } catch (error) {
      if (!current() || controller.signal.aborted) return;
      const status = (error as { status?: number })?.status;
      if (status === 401 || status === 403) {
        this.page = undefined; this.lastLoadedAt = null; this.accessDenied = true;
        this.error = '当前账号无权读取实时告警或访问权限已变更。';
      } else this.error = error instanceof Error && error.message ? error.message : '监控告警读取失败，当前状态有待核对。';
    } finally {
      if (current()) { this.loading = false; this.emitSummary(); }
    }
  }

  private async launchInvestigation(item: HertzBeatEvent) {
    const key = `${item.kind}:${item.id}`;
    if (!this.canInvestigate || this.launchingKey) return;
    const session = apiClient.getSessionContext(), controller = new AbortController();
    this.launchPending = controller;
    const current = () => this.isConnected && !controller.signal.aborted && session === apiClient.getSessionContext();
    this.launchingKey = key; this.launchError = '';
    try {
      const res = await authFetch(`${hertzBeatEventsPath}/${item.kind}/${item.id}/investigation`, { method: 'POST', signal: controller.signal, headers: { 'content-type': 'application/json' }, body: '{}' });
      if (!res.ok) {
        if (current()) this.launchError = [401, 403, 404].includes(res.status) ? '当前无权对该告警发起调查，或告警绑定已变化。' : '调查暂未创建，请刷新核对。';
        return;
      }
      const result = await res.json() as { investigationId?: string };
      if (current() && typeof result.investigationId === 'string' && /^[a-f0-9-]{36}$/.test(result.investigationId)) {
        this.dispatchEvent(new CustomEvent('workbench-open-investigation', { bubbles: true, composed: true, detail: { id: result.investigationId } }));
      }
    } catch { if (current()) this.launchError = '未收到调查回执，请刷新核对是否已创建。'; }
    finally { if (current()) this.launchingKey = ''; }
  }

  private renderRow(item: HertzBeatEvent) {
    const key = `${item.kind}:${item.id}`;
    const invHref = item.investigationId ? `/workbench?investigation=${encodeURIComponent(item.investigationId)}&returnTo=${encodeURIComponent('/workbench')}` : '';
    const eventHref = hertzBeatEventUrl(item, 'open', '/workbench');
    const invState = item.investigationStatus ? investigationStateLabels[item.investigationStatus] ?? '进行中' : '';
    const isCritical = item.severity === 'emergency' || item.severity === 'critical';
    const sevVariant = item.severity === 'emergency' ? 'danger' : item.severity ? alertLevelVariant(item.severity) : 'muted';
    const edgeCls = isCritical ? 'alert-row-edge--danger' : item.severity === 'warning' ? 'alert-row-edge--warn' : 'alert-row-edge--muted';
    const resourceLabel = hertzBeatResourceLabel(item.resource, item.resourceName);
    const rawResourceTitle = item.resourceName && item.resource ? hertzBeatResourceLabel(item.resource) : '';
    const exactStart = displayTime(new Date(item.startedAt).toISOString());
    return html`<article class="alert-row" data-hertzbeat-alert=${key}>
      <span class="alert-row-edge ${edgeCls}" aria-hidden="true"></span>
      <div class="alert-main">
        <div class="alert-head">
          ${item.severity ? html`<app-badge variant=${sevVariant}>${severityLabels[item.severity]}</app-badge>` : nothing}
          ${item.status !== 'firing' ? html`<app-badge variant="muted">${item.status === 'pending' ? '待核对' : '状态未知'}</app-badge>` : nothing}
          <h3 class="alert-name">
            <a class="alert-title-link" href=${eventHref} title=${`查看告警事件：${monitoringEventTitle(item.title)}`}>
              <span>${monitoringEventTitle(item.title)}</span>
              <span class="alert-title-arrow" aria-hidden="true">↗</span>
            </a>
          </h3>
        </div>
        <div class="alert-meta">
          <span class="alert-chip" title=${rawResourceTitle ? `原始标识：${rawResourceTitle}` : resourceLabel}>${resourceLabel}</span>
          <span class="alert-duration" title=${`首次触发：${exactStart}`}>${formatOngoingDuration(item.startedAt)}</span>
          <span class="alert-time">${formatCompactDateTime(item.startedAt)}</span>
          ${invState ? html`<span class="alert-linked">调查：${invState}</span>` : nothing}
        </div>
      </div>
      <div class="alert-actions">
        ${item.investigationBlock === 'platform' ? html`<a class="btn btn-sm" href="/health?view=observations">平台诊断</a>`
          : item.investigationId ? html`<a class="btn btn-sm" href=${invHref} @click=${(e: MouseEvent) => navigateWorkbenchLink(e, invHref)}>查看调查</a>`
          : this.canInvestigate && !item.investigationBlock ? html`<button type="button" class="btn btn-sm alert-launch-btn" ?disabled=${Boolean(this.launchingKey)} @click=${() => void this.launchInvestigation(item)}>${this.launchingKey === key ? '发起中…' : '发起调查'}</button>` : nothing}
      </div>
    </article>`;
  }

  override render() {
    const page = this.page, items = page?.items ?? [], syncNotice = hertzBeatSyncNotice(page);
    const hasUnknownEmpty = Boolean(page?.enabled && items.length === 0 && (page.upstreamStatus === 'unavailable' || page.upstreamStatus === 'stale' || page.scanStatus === 'unavailable' || Boolean(this.error)));
    const hasIncompleteEmpty = Boolean(page?.enabled && items.length === 0 && !hasUnknownEmpty && page.scanStatus === 'incomplete');
    const filtered = items.filter(item => {
      if (this.severityFilter === 'critical' && item.severity !== 'critical' && item.severity !== 'emergency') return false;
      if (this.severityFilter === 'warning' && item.severity !== 'warning') return false;
      if (this.unlinkedOnly && item.investigationId) return false;
      return true;
    });
    const isFiltered = this.severityFilter !== 'all' || this.unlinkedOnly;
    const totalAvailable = page?.pulse12h?.openTotal ?? (typeof page?.total === 'number' ? page.total : null);
    const hasMore = Boolean(page && (page.nextOffset !== null || (totalAvailable !== null && totalAvailable > items.length)));
    const countLabel = isFiltered
      ? `${filtered.length}/${items.length}`
      : totalAvailable !== null && totalAvailable > items.length ? String(totalAvailable) : hasMore ? `${items.length}+` : String(items.length);
    const staleTime = page?.lastSuccessAt ? displayTime(new Date(page.lastSuccessAt).toISOString()) : (this.lastLoadedAt ? displayTime(this.lastLoadedAt) : null);
    const errorNotice = this.error && page && !this.accessDenied ? `${this.error} 以下为最后成功采集的过期快照${staleTime ? `（${staleTime}）` : ''}，不能代表当前实际告警状态。` : this.error;

    return html`<app-card class="alerts-card">
      <div slot="header" class="alerts-header">
        <div class="alerts-title">
          <span class="alerts-title-dot ${items.length === 0 ? 'alerts-title-dot--muted' : ''}" aria-hidden="true"></span>
          <span>近期活跃告警</span>
          ${page?.enabled ? (hasUnknownEmpty ? html`<app-badge variant="warn">待核对</app-badge>` : hasIncompleteEmpty ? html`<app-badge variant="warn">扫描中</app-badge>` : html`<app-badge variant=${items.length > 0 ? 'danger' : 'muted'}>${countLabel}</app-badge>`)
            : page?.enabled === false ? html`<app-badge variant="muted">未启用</app-badge>` : nothing}
          ${this.severityFilter !== 'all' ? html`<button type="button" class="filter-clear-chip ${this.severityFilter === 'warning' ? 'filter-clear-chip--warn' : ''}"
            @click=${() => this.dispatchEvent(new CustomEvent('alerts-clear-filter', { bubbles: true, composed: true }))}>
            ${this.severityFilter === 'critical' ? '仅看严重 ×' : '仅看警告 ×'}
          </button>` : nothing}
        </div>
        <div class="alerts-header-actions">
          ${items.length > 0 ? html`<button type="button" class="unlinked-toggle" aria-pressed=${String(this.unlinkedOnly)}
            @click=${() => { this.unlinkedOnly = !this.unlinkedOnly; }}>仅看未调查</button>` : nothing}
          <button type="button" class="btn btn-refresh" ?disabled=${this.loading || Boolean(this.launchingKey)} @click=${() => void this.load()}>刷新</button>
        </div>
      </div>

      ${(errorNotice || this.launchError || syncNotice) ? html`<div class="alerts-notices">
        ${errorNotice ? html`<app-notice role="alert" severity="warning">${errorNotice}</app-notice>` : nothing}
        ${this.launchError ? html`<app-notice role="alert" severity="warning">${this.launchError}</app-notice>` : nothing}
        ${syncNotice ? html`<app-notice severity="warning">${syncNotice}</app-notice>` : nothing}
      </div>` : nothing}

      ${this.loading && !page ? html`<p class="alerts-status" role="status">正在读取实时活跃告警…</p>`
        : page && !page.enabled ? html`<div class="alerts-empty-wrap"><app-empty-state title="实时告警同步未启用" description="当前环境尚未接入 HertzBeat 告警同步；可直接新建手动调查，或前往告警事件中心核对记录。"></app-empty-state></div>`
        : filtered.length > 0 ? html`<div class="alerts-list" role="region" aria-label="近期活跃告警列表">${filtered.map((item) => this.renderRow(item))}</div>`
        : items.length > 0 && isFiltered ? html`<p class="alerts-status">当前筛选条件下暂无匹配告警。</p>`
        : !this.error && !this.accessDenied && page ? html`<div class="alerts-empty-wrap"><app-empty-state
            title=${hasUnknownEmpty ? '实时告警状态待核对' : hasIncompleteEmpty ? '实时告警扫描中' : '暂无活跃告警'}
            description=${page.upstreamStatus === 'fresh' && !hasUnknownEmpty && !hasIncompleteEmpty ? '当前监控同步窗口内没有未恢复告警。' : '当前列表未返回活跃告警，上游状态仍待核对。'}
          ></app-empty-state></div>` : nothing}

      <div class="alerts-footer">
        <span class="alert-time">点击告警标题直达事件详情 · 最近 ${MAX_RECENT_ALERTS} 条未恢复</span>
        <a href="/events?view=active">前往告警事件中心 →</a>
      </div>
    </app-card>`;
  }
}
