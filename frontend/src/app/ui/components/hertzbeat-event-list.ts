import { LitElement, css, html, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { apiClient, authFetch, SESSION_EXPIRED_EVENT } from '../../../api/index.js';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.js';
import { icons } from '../../../icons.js';
import { alertLevelVariant } from '../alert-levels.js';
import { workspaceReturnTo } from '../workbench-routing.ts';
import { navigateWorkbenchLink } from '../workbench-position.ts';
import { safeDashboardReturn } from '../views/dashboard-model.js';
import { resourceDetailUrl } from './resource-investigation-links.js';
import { safeHttpOrigin } from './hertzbeat-resource-helpers.js';
import { buildHertzBeatJumpPath } from '../hertzbeat-jump-path.js';
import { inferBasePath } from '../app-settings.ts';
import {
  hertzBeatEventsPath, hertzBeatEventUrl, hertzBeatResourceLabel, hertzBeatStatuses, hertzBeatSyncNotice,
  initialEventCursor, monitoringEventTitle, readEventFeed, readHertzBeatEventPage, type EventFeedRow, type EventKind,
  type EventListStatus, type EventSourceMode, type HertzBeatEvent,
} from '../controllers/monitoring-events-api.js';
import './app-card.js';
import './app-badge.js';
import './app-data-table.js';
import './app-empty-state.js';
import './app-notice.js';

const pageSize = 25;
const groupFilters = [
  { value: 'open', label: '活跃事件' }, { value: 'resolved', label: '已解决 / 已关闭' }, { value: 'other', label: '历史未归类' },
] as const;
const severityText = { emergency: '紧急', critical: '严重', warning: '警告', info: '提示' };
const mappingMessages = { monitor_unverified: '源任务待核对', binding_changed: '绑定已变化', rule_unmapped: '规则待关联' };
const investigationStates: Record<string, string> = {
  queued: '等待执行', running: '调查中', succeeded: '已完成', completed: '已完成', failed: '执行失败',
  cancelled: '已取消', ready: '等待执行', blocked: '等待条件', awaiting_scope: '等待范围确认',
  partial: '部分完成', timed_out: '超时',
  outcome_unknown: '结果待核对', unknown: '结果待核对',
};
const investigationState = (record: HertzBeatEvent) => record.investigationId
  ? investigationStates[record.investigationStatus ?? ''] ?? '进度待核对' : '未发起';
const timeCell = (value: number | null) => value !== null && Number.isFinite(new Date(value).getTime())
  ? html`<time datetime=${new Date(value).toISOString()}>${new Date(value).toLocaleString()}</time>` : '—';
const workbench = (id: string) => '/workbench?investigation=' + encodeURIComponent(id);
const endpoint = (kind: EventKind, id: number) => `${hertzBeatEventsPath}/${kind}/${id}`;

@customElement('hertzbeat-event-list')
export class HertzBeatEventList extends LitElement {
  @property({ attribute: false }) kind: EventKind = 'alert';
  @property({ attribute: false }) eventId = 0;
  @property({ attribute: false }) status: EventListStatus = 'open';
  @property({ attribute: false }) source: EventSourceMode = 'hertzbeat';
  @property({ attribute: false }) allowArchive = false;
  @property({ attribute: false }) returnTo = '';
  @property({ attribute: false }) canManage = false;
  @property({ attribute: false }) canInvestigate = false;
  @state() private page?: Awaited<ReturnType<typeof readEventFeed>>;
  @state() private detail?: HertzBeatEvent;
  @state() private mappingPage?: Awaited<ReturnType<typeof readHertzBeatEventPage>>;
  @state() private unmapped = false;
  @state() private offset = 0;
  @state() private cursors = [initialEventCursor];
  @state() private busy = false;
  @state() private launching = false;
  @state() private error = '';
  @state() private investigationError = '';
  private generation = 0;
  private timer?: number;
  private pending?: AbortController;
  private launchPending?: AbortController;

  static override styles = [sharedBtnStyles, css`
    .line, .actions, .record-title, .record-header { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-sm); }
    .line { justify-content: space-between; margin-block-end: var(--space-md); }
    .record-header { width: 100%; justify-content: space-between; gap: var(--space-md); }
    .event-record::part(footer) { display: none; }
    .record-title { min-width: 0; }
    h2, h3 { margin: 0; color: var(--text-strong); }
    h2 { font-size: var(--text-xl); line-height: 1.35; overflow-wrap: anywhere; }
    h3 { font-size: var(--text-md); margin-block-end: var(--space-sm); }
    .meta { color: var(--muted); font-size: var(--text-sm); }
    .facts { display: flex; flex-wrap: wrap; gap: var(--space-md) var(--space-xl); margin: 0; }
    .facts dt { color: var(--muted); font-size: var(--text-sm); }
    .facts dd { margin: var(--space-xs) 0 0; color: var(--text-strong); font-weight: 600; overflow-wrap: anywhere; }
    .table { overflow-x: auto; min-width: 0; }
    .table time, .table .action-link { white-space: nowrap; }
    .record-link { color: var(--accent-text); overflow-wrap: anywhere; text-decoration: underline; text-underline-offset: 0.15em; }
    .record-link:hover { color: var(--accent); }
    .related { border-block-start: 1px solid var(--border); margin-block-start: var(--space-lg); padding-block-start: var(--space-md); }
    .related > app-notice { margin-block-start: var(--space-md); }
    :host { display: block; min-width: 0; }
    .feed-card::part(body) { padding: 0; }
    .feed-card::part(header) { background: var(--card); }
    .feed-card:not([data-paginated])::part(footer) { display: none; }
    .feed-toolbar { display: flex; align-items: center; justify-content: space-between; width: 100%; gap: var(--space-sm); min-height: 36px; }
    .feed-count { color: var(--muted); font-size: var(--text-sm); font-weight: 500; }
    .feed-table .data-table { min-width: 38rem; }
    .feed-table .data-table :is(th, td) { padding-inline: var(--space-lg); }
    .feed-table .data-table th { white-space: nowrap; }
    .feed-table .data-table tr:last-child td { border-bottom: 0; }
    .feed-table .record-link { text-decoration: none; }
    .feed-table .record-link:hover, .feed-table .record-link:focus-visible { text-decoration: underline; }
    .feed-title { font-size: var(--text-md); font-weight: 600; }
    .event-time { font-variant-numeric: tabular-nums; }
    .feed-notice { padding: var(--space-md) var(--space-lg) 0; }
    .feed-state { padding: var(--space-lg); }
    .pagination { justify-content: flex-end; }
  `];

  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener(SESSION_EXPIRED_EVENT, this.invalidate);
    this.timer = window.setInterval(() => {
      if (!this.busy && !this.launching && this.source !== 'archive' && document.visibilityState === 'visible') void this.load(false);
    }, 30_000);
  }

  override disconnectedCallback() {
    this.invalidate();
    window.removeEventListener(SESSION_EXPIRED_EVENT, this.invalidate);
    window.clearInterval(this.timer);
    super.disconnectedCallback();
  }

  protected override updated(changes: Map<string, unknown>) {
    if (changes.has('kind') || changes.has('eventId') || changes.has('canManage') || changes.has('status') || changes.has('source')) {
      this.offset = 0;
      this.cursors = [initialEventCursor];
      this.unmapped = false;
      this.investigationError = '';
      void this.load(true);
    }
  }

  private invalidate = () => {
    this.generation++;
    this.pending?.abort();
    this.launchPending?.abort();
    this.busy = false;
    this.launching = false;
    this.page = undefined;
    this.mappingPage = undefined;
    this.detail = undefined;
    this.error = '';
    this.investigationError = '';
  };

  async refreshReadData(): Promise<void> {
    if (!this.launching) await this.load(false);
  }

  private async load(reset: boolean) {
    this.pending?.abort();
    const signal = new AbortController();
    this.pending = signal;
    const generation = ++this.generation;
    const session = apiClient.getSessionContext();
    const current = () => this.isConnected && generation === this.generation && session === apiClient.getSessionContext();
    if (reset) {
      this.page = undefined;
      this.mappingPage = undefined;
      this.detail = undefined;
    }
    this.error = '';
    this.busy = true;
    try {
      const requestSignal = AbortSignal.any([signal.signal, AbortSignal.timeout(15_000)]);
      if (this.eventId) {
        const response = await authFetch(endpoint(this.kind, this.eventId), { signal: requestSignal, cache: 'no-store' });
        if (!current()) return;
        if ([401, 403, 404].includes(response.status)) {
          this.detail = undefined;
          this.error = '该告警不可读或当前账号无权查看。';
          return;
        }
        if (!response.ok) throw Error('告警读取失败。');
        const detail = await response.json() as HertzBeatEvent;
        if (current()) {
          this.detail = detail;
          this.investigationError = '';
        }
      } else if (this.unmapped) {
        const page = await readHertzBeatEventPage({ kind: 'unmapped' }, pageSize, this.offset, requestSignal);
        if (current()) this.mappingPage = page;
      } else {
        const page = await readEventFeed({ kind: this.kind, status: this.status, source: this.source },
          pageSize, this.cursors.at(-1)!, requestSignal);
        if (current()) {
          this.page = page;
          if (page.hertzbeat) this.dispatchEvent(new CustomEvent('hertzbeat-events-availability', { detail: page.hertzbeat.enabled }));
        }
      }
    } catch {
      if (current() && !signal.signal.aborted) {
        this.error = this.source === 'archive' ? '历史归档读取失败，请稍后重试。' : '监控告警读取失败，显示的状态有待核对。';
      }
    } finally {
      if (current()) this.busy = false;
    }
  }

  private async openInvestigation(record: HertzBeatEvent) {
    if (this.launching || !this.canInvestigate) return;
    const session = apiClient.getSessionContext();
    const selected = this.eventId;
    const controller = new AbortController();
    this.launchPending = controller;
    const current = () => this.isConnected && !controller.signal.aborted && selected === this.eventId && session === apiClient.getSessionContext();
    this.launching = true;
    this.investigationError = '';
    try {
      const response = await authFetch(endpoint(record.kind, record.id) + '/investigation', {
        method: 'POST', signal: controller.signal, headers: { 'content-type': 'application/json' }, body: '{}',
      });
      if (!response.ok) {
        if (current()) this.investigationError = [401, 403, 404].includes(response.status)
          ? '当前无权发起调查，或告警绑定已变化。' : '调查暂未创建，请刷新核对。';
        return;
      }
      const result = await response.json() as { investigationId: string };
      if (current() && /^[a-f0-9-]{36}$/.test(result.investigationId)) {
        const target = workbench(result.investigationId);
        history.pushState({ workbenchOrigin: location.pathname + location.search }, '', target);
        window.dispatchEvent(new PopStateEvent('popstate'));
      }
    } catch {
      if (current()) this.investigationError = '未收到调查回执，请刷新核对是否已创建。';
    } finally {
      if (current()) this.launching = false;
    }
  }

  private backTarget(label: string) {
    const dashboard = safeDashboardReturn(this.returnTo);
    if (dashboard) return { href: dashboard, text: '返回资源概览' };
    const from = workspaceReturnTo(this.returnTo);
    if (from) {
      const context = new URL(from, location.origin);
      if (context.pathname === '/events' && context.searchParams.has('resource')) return { href: from, text: '返回资源事件' };
      if (from === '/events?view=notifications') return { href: from, text: '返回通知投递' };
      if (this.kind === 'alert' && context.pathname === '/events' && /^group:[1-9]\d*$/.test(context.searchParams.get('hertzbeat') ?? '')) {
        return { href: from, text: '返回聚合事件' };
      }
    }
    const url = new URL('/events', location.origin);
    const resolved = this.status === 'resolved' || this.detail?.status === 'resolved';
    url.searchParams.set('view', this.kind === 'group' ? 'aggregate' : resolved ? 'history' : 'active');
    if (resolved && this.kind === 'group') url.searchParams.set('eventList', 'resolved');
    return { href: url.pathname + url.search, text: resolved && this.kind === 'alert' ? '返回历史告警' : `返回${label}列表` };
  }

  private investigationLink(record: HertzBeatEvent) {
    if (!record.investigationId || record.investigationBlock === 'platform' || record.investigationBlock === 'tier2'
      || record.resource?.type === 'platform' || record.resource?.type === 'tier2_monitor') return '—';
    const href = workbench(record.investigationId);
    return html`<a class="record-link action-link" href=${href} @click=${(e: MouseEvent) => navigateWorkbenchLink(e, href)}>查看调查</a>
      ${this.investigationProgress(record)}`;
  }

  private investigationProgress(record: HertzBeatEvent) {
    const status = investigationState(record);
    return record.investigationId && status !== '已完成' ? html`<small class="meta">${status}</small>` : nothing;
  }

  private statusBadge(status: string) {
    const variant = status === '告警中' ? 'warn' : status === '已恢复' || status === '已解决' ? 'ok' : 'muted';
    return html`<app-badge variant=${variant}>${status}</app-badge>`;
  }

  private recordTable(records: HertzBeatEvent[], links: boolean) {
    const columns = [
      { key: 'title', label: '告警' }, { key: 'state', label: '状态' },
      ...(links && records.some(record => record.resource) ? [{ key: 'target', label: '资源' }] : []),
      { key: 'start', label: '开始时间' },
      ...(links && records.some(record => record.investigationId) ? [{ key: 'investigation', label: '调查' }] : []),
    ];
    const rows = records.map(record => ({
      title: links ? html`<a class="record-link" href=${hertzBeatEventUrl(record, undefined, location.pathname + location.search)}>${monitoringEventTitle(record.title)}</a>`
        : html`${monitoringEventTitle(record.title)}
            ${record.upstreamId || record.ruleId ? html`<div class="meta">${[
              record.upstreamId && `源记录 ${record.upstreamId}`, record.ruleId && `源规则 ${record.ruleId}`,
            ].filter(Boolean).join(' · ')}</div>` : nothing}`,
      state: this.statusBadge(record.mappingIssue ? mappingMessages[record.mappingIssue] : this.error ? '待核对' : hertzBeatStatuses[record.status]),
      target: hertzBeatResourceLabel(record.resource),
      start: timeCell(record.startedAt),
      investigation: this.investigationLink(record),
    }));
    return this.renderTable(columns, rows);
  }

  private eventFeedTable(records: EventFeedRow[]) {
    const history = this.kind === 'alert' && (this.status === 'resolved' || this.source === 'archive');
    const columns = [
      { key: 'title', label: this.kind === 'group' ? '事件' : '告警' }, { key: 'state', label: '状态', width: '13%' },
      ...(records.some(record => record.target !== '—') ? [{ key: 'target', label: '资源', width: '14%' }] : []),
      ...(records.some(record => record.severity !== '—') ? [{ key: 'severity', label: '级别', width: '8%' }] : []),
      { key: 'start', label: '开始时间', width: '17%' },
      ...(history ? [{ key: 'end', label: '恢复时间', width: '17%' }] : []),
      ...(records.some(record => record.hertzbeat?.investigationId) ? [{ key: 'investigation', label: '调查', width: '11%' }] : []),
    ];
    const rows = records.map(record => ({
      title: html`<a class="record-link feed-title" data-event-key=${record.key} href=${record.href}>${record.title}</a>`,
      state: this.statusBadge(record.status),
      target: record.target,
      severity: record.severity,
      start: html`<span class="event-time">${timeCell(record.startedAt)}</span>`,
      end: html`<span class="event-time">${timeCell(record.endedAt)}</span>`,
      investigation: record.hertzbeat ? this.investigationLink(record.hertzbeat) : '—',
    }));
    return this.renderTable(columns, rows, true);
  }

  private renderDetailNavigation(label: string) {
    const back = this.backTarget(label);
    return html`<div class="line"><a class="btn-ghost" href=${back.href}>${icons['chevron-left']}${back.text}</a>
        <button class="btn btn-refresh" ?disabled=${this.busy || this.launching} @click=${() => void this.load(false)}>刷新</button>
      </div>`;
  }

  private renderTable(columns: { key: string; label: string; width?: string }[], rows: Record<string, unknown>[], feed = false) {
    return html`<div class="table ${feed ? 'feed-table' : ''}" tabindex="0" role="region" aria-label="记录表格">
      <app-data-table .columns=${columns} .rows=${rows} .striped=${feed}></app-data-table>
    </div>`;
  }

  private tier2MonitorHref(monitorId: number): string | null {
    if (!Number.isSafeInteger(monitorId) || monitorId <= 0) return null;
    const basePath = inferBasePath();
    const rawPathname = basePath && location.pathname.startsWith(`${basePath}/`)
      ? location.pathname.slice(basePath.length)
      : location.pathname;
    const params = new URLSearchParams({ monitorId: String(monitorId) });
    const returnTo = workspaceReturnTo(rawPathname + location.search);
    if (returnTo) params.set('returnTo', returnTo);
    return `${basePath}/more-monitor-detail?${params.toString()}`;
  }

  private tier2JumpHref(detail: HertzBeatEvent): string | null {
    if (detail.resource?.type !== 'tier2_monitor' || !detail.sourceHref) return null;
    if (!Number.isSafeInteger(detail.resource.id) || detail.resource.id <= 0) return null;
    const origin = safeHttpOrigin(detail.sourceHref);
    if (!origin) return null;
    return buildHertzBeatJumpPath(detail.resource.id, origin, inferBasePath());
  }

  private renderDetail(detail: HertzBeatEvent) {
    const resource = detail.resource;
    const isTier2 = detail.investigationBlock === 'tier2' || resource?.type === 'tier2_monitor';
    const tier2Href = resource?.type === 'tier2_monitor' ? this.tier2MonitorHref(resource.id) : null;
    const tier2ExternalHref = this.tier2JumpHref(detail);
    const investigationBlocked = detail.investigationBlock === 'resource_limit' || detail.investigationBlock === 'snapshot_limit';
    return html`<app-card class="event-record">
        <div slot="header" class="record-header">
          <div class="record-title">
            <h2>${monitoringEventTitle(detail.title)}</h2>
            ${this.statusBadge(this.error ? '待核对' : hertzBeatStatuses[detail.status])}
            ${detail.severity ? html`<app-badge variant=${detail.severity === 'emergency' ? 'danger' : alertLevelVariant(detail.severity)}>${severityText[detail.severity]}</app-badge>` : nothing}
          </div>
          <div class="actions">
          ${!isTier2 ? this.investigationProgress(detail) : nothing}
          ${detail.investigationBlock === 'platform' ? html`<a class="btn-primary" href="/health?view=observations">查看平台诊断</a>` : nothing}
          ${isTier2 && tier2Href ? html`<a class="btn-primary" href=${tier2Href}>查看监控</a>` : nothing}
          ${isTier2 && tier2ExternalHref ? html`<a class="btn" href=${tier2ExternalHref} target="_blank" rel="noopener noreferrer">在 HertzBeat 中查看</a>` : nothing}
          ${!isTier2 && detail.investigationId ? html`<a class="btn-primary" href=${workbench(detail.investigationId)}>查看调查</a>`
            : !isTier2 && this.canInvestigate && !detail.investigationBlock ? html`<button class="btn-primary" ?disabled=${this.launching || Boolean(this.error || this.investigationError)}
              @click=${() => void this.openInvestigation(detail)}>${this.launching ? '正在发起…' : '发起调查'}</button>` : nothing}
          </div>
        </div>
        <dl class="facts">
          ${resource ? html`<div><dt>资源</dt><dd>${resource.type === 'platform' ? hertzBeatResourceLabel(resource)
            : resource.type === 'tier2_monitor' && tier2Href
              ? html`<a class="record-link" href=${tier2Href}>${hertzBeatResourceLabel(resource)}</a>`
              : resource.type !== 'tier2_monitor'
                ? html`<a class="record-link" href=${resourceDetailUrl(resource.type, resource.id)}>${hertzBeatResourceLabel(resource)}</a>`
                : hertzBeatResourceLabel(resource)}</dd></div>` : nothing}
          <div><dt>开始时间</dt><dd>${timeCell(detail.startedAt)}</dd></div>
          ${detail.endedAt !== null ? html`<div><dt>恢复时间</dt><dd>${timeCell(detail.endedAt)}</dd></div>` : nothing}
        </dl>
        ${detail.members?.length ? html`<section class="related" aria-label="关联告警">
          <h3>关联告警</h3>${this.recordTable(detail.members, true)}
          ${investigationBlocked && this.canInvestigate ? html`<app-notice severity="info">此事件超过单次调查上限，可从关联告警发起调查。</app-notice>` : nothing}
        </section>` : nothing}
      </app-card>`;
  }

  override render() {
    const page = this.page;
    const archive = this.source === 'archive';
    const source = this.unmapped ? this.mappingPage : page?.hertzbeat;
    const filters = this.kind === 'group'
      ? archive ? groupFilters : groupFilters.filter(filter => filter.value !== 'other')
      : [];
    const label = this.kind === 'group' ? '事件' : '告警';
    const emptyTitle = this.unmapped ? '暂无待关联告警' : archive
      ? this.kind === 'group'
        ? ({ open: '暂无活跃归档事件', resolved: '暂无已结束归档事件', other: '暂无未归类归档事件' } as const)[this.status]
        : '暂无历史归档告警'
      : this.kind === 'group'
        ? ({ open: '暂无活跃事件', resolved: '暂无已结束事件', other: '暂无未归类事件' } as const)[this.status]
        : this.status === 'resolved' ? '暂无已恢复告警' : '暂无未恢复告警';
    const previous = this.unmapped ? this.offset > 0 : this.cursors.length > 1;
    const next = this.unmapped ? Boolean(this.mappingPage?.nextOffset) : Boolean(page?.more);
    const paginate = (direction: 'previous' | 'next') => {
      if (this.unmapped) {
        this.offset = direction === 'previous' ? Math.max(0, this.offset - pageSize) : this.mappingPage!.nextOffset!;
      } else {
        this.cursors = direction === 'previous' ? this.cursors.slice(0, -1) : [...this.cursors, page!.more!];
      }
      void this.load(true);
    };
    return html`
      ${this.eventId ? this.renderDetailNavigation(label) : nothing}
      ${this.error ? html`<app-notice role="alert" severity="warning">${this.error}</app-notice>` : nothing}
      ${this.investigationError ? html`<app-notice role="alert" severity="warning">${this.investigationError}</app-notice>` : nothing}
      ${this.detail ? this.renderDetail(this.detail) : this.eventId
        ? this.busy ? html`<p role="status">正在读取${label}…</p>` : nothing
        : html`
          <app-card class="feed-card" ?data-paginated=${previous || next}>
            <div class="feed-toolbar" slot="header">
              <div class="actions">
                ${this.allowArchive && !this.unmapped ? html`<div class="actions" role="group" aria-label="记录来源">
                  ${([
                    { value: 'hertzbeat', label: '当前监控' },
                    { value: 'archive', label: '历史归档' },
                  ] as const).map(item => html`
                    <button type="button" class=${this.source === item.value ? 'btn-primary' : 'btn'}
                      aria-pressed=${String(this.source === item.value)}
                      @click=${() => this.dispatchEvent(new CustomEvent('event-list-source', { detail: item.value }))}>${item.label}</button>
                  `)}
                </div>` : nothing}
                ${filters.length ? html`<div class="actions" role="group" aria-label="事件状态筛选">
                  ${filters.map(({ value, label }) => html`
                    <button type="button" class=${this.status === value ? 'btn-primary' : 'btn'}
                      aria-pressed=${String(this.status === value)}
                      @click=${() => this.dispatchEvent(new CustomEvent('event-list-status', { detail: value }))}>${label}</button>
                  `)}
                </div>` : !this.unmapped && page?.rows.length ? html`
                  <span class="feed-count">${page.total !== undefined ? `共 ${page.total} 条${label}` : `本页 ${page.rows.length} 条${label}`}</span>
                ` : nothing}
                ${!archive && this.canManage && this.kind === 'alert' && this.status === 'open' && (this.unmapped || source?.enabled)
                  ? html`<button class="btn" aria-pressed=${String(this.unmapped)} @click=${() => {
                    this.unmapped = !this.unmapped; this.offset = 0; this.cursors = [initialEventCursor]; void this.load(true);
                  }}>${this.unmapped ? '返回已关联告警' : '待关联告警'}</button>` : nothing}
              </div>
              <button class="btn btn-refresh" ?disabled=${this.busy} @click=${() => void this.load(false)}>刷新</button>
            </div>
            ${archive
              ? html`<div class="feed-notice"><app-notice severity="info">以下为迁移前的 Slide 历史归档记录（只读），当前实时监控请切回「当前监控」查看。</app-notice></div>` : nothing}
            ${!archive && this.status !== 'other' && hertzBeatSyncNotice(source)
              ? html`<div class="feed-notice"><app-notice severity="warning">${hertzBeatSyncNotice(source)}</app-notice></div>` : nothing}
            ${!archive && source?.enabled === false
              ? html`<div class="feed-notice"><app-notice severity="warning" role="alert">监控告警暂不可用。</app-notice></div>` : nothing}
            ${page?.errors.map(error => html`<div class="feed-notice"><app-notice role="alert" severity="warning">${error}</app-notice></div>`)}
            ${this.unmapped && this.mappingPage?.items.length ? this.recordTable(this.mappingPage.items, false)
              : page?.rows.length ? this.eventFeedTable(page.rows)
              : this.busy ? html`<div class="feed-state" role="status">正在读取${label}…</div>`
              : !this.error && !page?.errors.length && (archive || source?.enabled !== false) && (this.mappingPage || page)
                ? html`<app-empty-state title=${emptyTitle}></app-empty-state>` : nothing}
            ${previous || next ? html`<nav class="actions pagination" slot="footer" aria-label="${label}分页">
              <button class="btn" ?disabled=${!previous || this.busy} @click=${() => paginate('previous')}>上一页</button>
              <button class="btn" ?disabled=${!next || this.busy} @click=${() => paginate('next')}>下一页</button>
            </nav>` : nothing}
          </app-card>
        `}
    `;
  }
}
