import { LitElement, css, html, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import { apiClient, SESSION_EXPIRED_EVENT } from '../../../api/index.js';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.js';
import {
  integrationIncidentKindLabels,
  integrationResolutionLabels,
  IntegrationIncidentReadError,
  readHertzBeatIntegrationIncidents,
  type HertzBeatIntegrationIncident,
  type HertzBeatIntegrationIncidentPage,
  type IntegrationIncidentStatusFilter,
} from '../controllers/monitoring-events-api.js';
import './app-card.js';
import './app-badge.js';
import './app-data-table.js';
import './app-notice.js';

const PAGE_SIZE = 20;
const STATUS_FILTERS: readonly { value: IntegrationIncidentStatusFilter; label: string }[] = [
  { value: 'active', label: '活跃异常' },
  { value: 'resolved', label: '已恢复' },
  { value: 'all', label: '全部' },
];

function formatTime(value: number | null) {
  if (value === null || !Number.isFinite(new Date(value).getTime())) return '—';
  const iso = new Date(value).toISOString();
  return html`<time class="event-time" datetime=${iso}>${new Date(value).toLocaleString()}</time>`;
}

function formatDuration(startMs: number, endMs: number | null): string {
  const end = endMs ?? Date.now();
  const diffSec = Math.max(0, Math.floor((end - startMs) / 1000));
  if (diffSec < 60) return `${diffSec} 秒`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟`;
  const hours = Math.floor(diffMin / 60);
  const mins = diffMin % 60;
  if (hours < 24) return mins > 0 ? `${hours} 小时 ${mins} 分钟` : `${hours} 小时`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days} 天 ${remHours} 小时` : `${days} 天`;
}

@customElement('hertzbeat-integration-incidents')
export class HertzBeatIntegrationIncidents extends LitElement {
  @state() private statusFilter: IntegrationIncidentStatusFilter = 'active';
  @state() private page?: HertzBeatIntegrationIncidentPage;
  @state() private offset = 0;
  @state() private busy = false;
  @state() private error = '';
  private lastKnownCriticalActive = false;
  private generation = 0;
  private timer?: number;
  private pending?: AbortController;

  static override styles = [sharedBtnStyles, css`
    :host { display: block; min-width: 0; margin-block-end: var(--space-lg); }
    .incidents-card::part(body) { padding: 0; }
    .incidents-card::part(header) { background: var(--card); }
    .incidents-card:not([data-paginated])::part(footer) { display: none; }
    .header-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      width: 100%;
      gap: var(--space-sm);
      min-height: 36px;
    }
    .header-main, .header-actions, .filter-group, .pagination {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--space-sm);
      min-width: 0;
    }
    .panel-title {
      margin: 0;
      font-size: var(--text-md);
      font-weight: 600;
      color: var(--text-strong);
    }
    .meta {
      color: var(--muted);
      font-size: var(--text-sm);
    }
    .subtext {
      color: var(--muted);
      font-size: var(--text-xs);
      margin-top: 2px;
    }
    .reason-code {
      font-family: var(--font-mono, monospace);
      font-size: var(--text-xs);
      color: var(--muted);
      overflow-wrap: anywhere;
    }
    .kind-title {
      font-weight: 600;
      color: var(--text-strong);
    }
    .summary-cell {
      color: var(--text);
      line-height: 1.45;
      overflow-wrap: anywhere;
      min-width: 14rem;
    }
    .status-cell {
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 4px;
    }
    .event-time {
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    .table {
      overflow-x: auto;
      min-width: 0;
    }
    .table .data-table {
      min-width: 44rem;
    }
    .table .data-table :is(th, td) {
      padding-inline: var(--space-lg);
    }
    .table .data-table th {
      white-space: nowrap;
    }
    .table .data-table tr:last-child td {
      border-bottom: 0;
    }
    .panel-notice {
      padding: var(--space-sm) var(--space-lg);
    }
    .panel-state {
      padding: var(--space-md) var(--space-lg);
      color: var(--muted);
      font-size: var(--text-sm);
    }
    .panel-empty {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: var(--space-sm);
      padding: var(--space-md) var(--space-lg);
      color: var(--muted);
      font-size: var(--text-sm);
    }
    .pagination {
      justify-content: flex-end;
    }
  `];

  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener(SESSION_EXPIRED_EVENT, this.invalidate);
    void this.load(true);
    this.timer = window.setInterval(() => {
      if (!this.busy && document.visibilityState === 'visible') {
        void this.load(false);
      }
    }, 30_000);
  }

  override disconnectedCallback() {
    this.invalidate();
    window.removeEventListener(SESSION_EXPIRED_EVENT, this.invalidate);
    window.clearInterval(this.timer);
    super.disconnectedCallback();
  }

  private invalidate = () => {
    this.generation++;
    this.pending?.abort();
    this.pending = undefined;
    this.page = undefined;
    this.offset = 0;
    this.busy = false;
    this.error = '';
  };

  async refreshReadData(): Promise<void> {
    await this.load(false);
  }

  private selectFilter(next: IntegrationIncidentStatusFilter) {
    if (this.statusFilter === next && !this.error) return;
    this.statusFilter = next;
    this.offset = 0;
    void this.load(true);
  }

  private paginate(direction: 'previous' | 'next') {
    if (direction === 'previous') {
      this.offset = Math.max(0, this.offset - PAGE_SIZE);
    } else if (this.page?.nextOffset != null) {
      this.offset = this.page.nextOffset;
    }
    void this.load(true);
  }

  private async load(reset: boolean) {
    this.pending?.abort();
    const controller = new AbortController();
    this.pending = controller;
    const generation = ++this.generation;
    const session = apiClient.getSessionContext();
    const current = () => this.isConnected && generation === this.generation && session === apiClient.getSessionContext();

    if (reset) this.page = undefined;
    this.error = '';
    this.busy = true;
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
      const page = await readHertzBeatIntegrationIncidents(this.statusFilter, PAGE_SIZE, this.offset, signal);
      if (current()) {
        this.page = page;
        if (page.activeCount === 0) {
          this.lastKnownCriticalActive = false;
        } else if (this.statusFilter !== 'resolved') {
          this.lastKnownCriticalActive = page.items.some((item) => item.status === 'active' && item.severity === 'critical');
        }
      }
    } catch (err) {
      if (!current() || controller.signal.aborted) return;
      if (err instanceof IntegrationIncidentReadError) {
        if (err.accessDenied) this.page = undefined;
        this.error = err.message;
      } else {
        this.error = '平台集成异常读取失败，当前状态有待核对。';
      }
    } finally {
      if (current()) this.busy = false;
    }
  }

  private renderSummaryBadge() {
    if (this.error) {
      return html`<app-badge variant="warn">状态未知</app-badge>`;
    }
    if (!this.page) {
      return html`<app-badge variant="muted">读取中</app-badge>`;
    }
    if (this.page.activeCount > 0) {
      const hasCritical = this.statusFilter === 'resolved'
        ? this.lastKnownCriticalActive
        : this.page.items.some((item) => item.status === 'active' && item.severity === 'critical');
      return html`<app-badge variant=${hasCritical ? 'danger' : 'warn'}>活跃异常 ${this.page.activeCount} 项</app-badge>`;
    }
    if (!this.page.enabled) {
      return html`<app-badge variant="muted">集成未启用</app-badge>`;
    }
    return html`<app-badge variant="ok">集成正常</app-badge>`;
  }

  private renderIncidentRow(item: HertzBeatIntegrationIncident) {
    const isResolved = item.status === 'resolved';
    const statusBadge = isResolved
      ? html`<app-badge variant="ok">已恢复</app-badge>`
      : html`<app-badge variant=${item.severity === 'critical' ? 'danger' : 'warn'}>异常中</app-badge>`;
    const resolutionText = isResolved && item.resolutionCode
      ? integrationResolutionLabels[item.resolutionCode]
      : null;
    const durationPrefix = isResolved ? '持续' : '已持续';
    const duration = formatDuration(item.firstSeenAt, isResolved ? item.resolvedAt : null);

    return {
      kind: html`
        <div class="kind-title">${integrationIncidentKindLabels[item.incidentKind]}</div>
        <div class="reason-code">${item.reasonCode}</div>
        <div class="subtext">数据源：${item.sourceId}</div>
      `,
      status: html`
        <div class="status-cell">
          ${statusBadge}
          ${resolutionText ? html`<span class="subtext">${resolutionText}</span>` : nothing}
        </div>
      `,
      summary: html`<div class="summary-cell">${item.summary}</div>`,
      counts: html`
        <div>${item.occurrenceCount} 次</div>
        ${!isResolved && item.consecutiveFailures > 1
          ? html`<div class="subtext">连续 ${item.consecutiveFailures} 次</div>`
          : nothing}
      `,
      firstSeen: html`
        <div>${formatTime(item.firstSeenAt)}</div>
        <div class="subtext">${durationPrefix} ${duration}</div>
      `,
      lastSeen: formatTime(item.lastSeenAt),
      resolvedAt: formatTime(item.resolvedAt),
    };
  }

  private renderTable(items: HertzBeatIntegrationIncident[]) {
    const showResolvedAt = this.statusFilter !== 'active';
    const columns = [
      { key: 'kind', label: '异常类型', width: '18%' },
      { key: 'status', label: '状态', width: '11%' },
      { key: 'summary', label: '脱敏说明' },
      { key: 'counts', label: '累计次数', width: '10%' },
      { key: 'firstSeen', label: '首次发现', width: '16%' },
      { key: 'lastSeen', label: '最近观测', width: '15%' },
      ...(showResolvedAt ? [{ key: 'resolvedAt', label: '恢复时间', width: '15%' }] : []),
    ];
    const rows = items.map((item) => this.renderIncidentRow(item));
    return html`<div class="table" tabindex="0" role="region" aria-label="平台集成异常列表">
      <app-data-table .columns=${columns} .rows=${rows} .striped=${true}></app-data-table>
    </div>`;
  }

  private renderEmpty() {
    if (!this.page) return nothing;
    if (this.statusFilter === 'active') {
      const message = this.page.enabled
        ? '暂无活跃集成异常，HertzBeat 同步与探活通道正常。'
        : 'HertzBeat 监控集成当前未启用，暂无活跃集成异常。';
      return html`<div class="panel-empty">
        <span>${message}</span>
        ${this.page.resolvedCount > 0 ? html`
          <button type="button" class="btn btn-sm" @click=${() => this.selectFilter('resolved')}>
            查看近期已恢复记录（${this.page.resolvedCount}）
          </button>
        ` : nothing}
      </div>`;
    }
    const text = this.statusFilter === 'resolved'
      ? '暂无已恢复的平台集成异常记录。'
      : '暂无平台集成异常记录。';
    return html`<div class="panel-empty"><span>${text}</span></div>`;
  }

  override render() {
    const previous = this.offset > 0;
    const next = this.page?.nextOffset != null;
    const filterLabel = (value: IntegrationIncidentStatusFilter, base: string) => {
      if (!this.page || this.error) return base;
      if (value === 'active') return `${base} (${this.page.activeCount})`;
      if (value === 'resolved') return `${base} (${this.page.resolvedCount})`;
      return `${base} (${this.page.activeCount + this.page.resolvedCount})`;
    };

    return html`
      <app-card class="incidents-card" ?data-paginated=${previous || next}>
        <div class="header-bar" slot="header">
          <div class="header-main">
            <h3 class="panel-title">平台集成异常</h3>
            ${this.renderSummaryBadge()}
            ${this.page?.sourceId ? html`<span class="meta">数据源：${this.page.sourceId}</span>` : nothing}
          </div>
          <div class="header-actions">
            <div class="filter-group" role="group" aria-label="集成异常状态筛选">
              ${STATUS_FILTERS.map((entry) => html`
                <button
                  type="button"
                  class=${this.statusFilter === entry.value ? 'btn-primary btn-sm' : 'btn btn-sm'}
                  aria-pressed=${String(this.statusFilter === entry.value)}
                  ?disabled=${this.busy}
                  @click=${() => this.selectFilter(entry.value)}
                >${filterLabel(entry.value, entry.label)}</button>
              `)}
            </div>
            <button
              type="button"
              class="btn btn-refresh"
              ?disabled=${this.busy}
              @click=${() => void this.load(false)}
            >刷新</button>
          </div>
        </div>
        ${this.error ? html`
          <div class="panel-notice">
            <app-notice role="alert" severity="warning">${this.error}</app-notice>
          </div>
        ` : nothing}
        ${!this.error && this.busy && !this.page ? html`
          <div class="panel-state" role="status">正在读取平台集成异常…</div>
        ` : nothing}
        ${this.page && this.page.items.length > 0 ? html`
          ${!this.page.enabled ? html`
            <div class="panel-notice">
              <app-notice severity="info">HertzBeat 监控集成当前未启用，以下为历史已恢复记录。</app-notice>
            </div>
          ` : nothing}
          ${this.renderTable(this.page.items)}
        ` : !this.error && this.page ? this.renderEmpty() : nothing}
        ${previous || next ? html`
          <nav class="pagination" slot="footer" aria-label="平台集成异常分页">
            <button type="button" class="btn btn-sm" ?disabled=${!previous || this.busy} @click=${() => this.paginate('previous')}>上一页</button>
            <button type="button" class="btn btn-sm" ?disabled=${!next || this.busy} @click=${() => this.paginate('next')}>下一页</button>
          </nav>
        ` : nothing}
      </app-card>
    `;
  }
}
