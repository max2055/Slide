import { LitElement, html, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import { authFetch } from '../../../api/index.js';
import type {
  HertzBeatTier2MetricResult,
  HertzBeatTier2MonitorItem,
  HertzBeatTier2MonitorMetrics,
} from '../../../api/generated/public-api.js';
import { icons } from '../../../icons.js';
import '../components/app-badge.ts';
import '../components/app-card.js';
import '../components/app-empty-state.js';
import '../components/hertzbeat-metric-groups.js';
import {
  formatMetricTimestamp,
  type HertzBeatMetricGroup,
  type HertzBeatMetricGroupFetcher,
} from '../components/hertzbeat-metric-groups.js';
import {
  EMPTY_HERTZBEAT_CAPABILITIES,
  fetchHertzBeatCapabilities,
  type HertzBeatCapabilitiesState,
} from '../components/hertzbeat-resource-helpers.js';
import {
  buildHertzBeatJumpPath,
  parseHertzBeatMonitorId,
} from '../hertzbeat-jump-path.js';
import { hasTier2MonitorPermission, inferBasePath } from '../app-settings.ts';
import { readCachedPermissions } from '../permissions.ts';
import { formatTier2CategoryLabel } from './more-monitors-page.js';

const MAX_CATALOG_RETRIES = 1;
const GROUP_FETCH_CONCURRENCY = 5;

function parseSafeReturnTo(raw: string | null): string {
  if (!raw) return '/more-monitors';
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\')) {
    return '/more-monitors';
  }
  return trimmed;
}

function statusBadge(status: HertzBeatTier2MonitorItem['status']): {
  variant: 'ok' | 'danger' | 'muted' | 'warn';
  label: string;
} {
  switch (status) {
    case 'up':
      return { variant: 'ok', label: '采集正常' };
    case 'down':
      return { variant: 'danger', label: '目标不可达' };
    case 'paused':
      return { variant: 'muted', label: '已暂停' };
    default:
      return { variant: 'warn', label: '状态未知' };
  }
}

@customElement('more-monitor-detail-page')
export class MoreMonitorDetailPage extends LitElement {
  createRenderRoot() { return this; }

  @state() private monitorId: number | null = null;
  @state() private returnTo = '/more-monitors';
  @state() private loading = true;
  @state() private errorCode = '';
  @state() private errorMessage = '';
  @state() private monitor: HertzBeatTier2MonitorItem | null = null;
  @state() private groups: HertzBeatMetricGroup[] = [];
  @state() private catalogRevision: string | undefined = undefined;
  @state() private capabilities: HertzBeatCapabilitiesState = { ...EMPTY_HERTZBEAT_CAPABILITIES };
  @state() private latestSampleTime: number | null = null;
  @state() private catalogChangedNotice = '';
  @state() private groupFetcher: HertzBeatMetricGroupFetcher | undefined = undefined;
  @state() private groupFetchKey = 0;
  @state() private groupResetKey = 0;

  private requestSeq = 0;
  private abortController: AbortController | null = null;
  private catalogRetryCount = 0;

  private clearRenderedState(code: string, message: string): void {
    this.requestSeq += 1;
    this.abortController?.abort();
    this.abortController = null;
    this.loading = false;
    this.monitor = null;
    this.groups = [];
    this.catalogRevision = undefined;
    this.groupFetcher = undefined;
    this.capabilities = { ...EMPTY_HERTZBEAT_CAPABILITIES };
    this.latestSampleTime = null;
    this.catalogChangedNotice = '';
    this.groupResetKey += 1;
    this.errorCode = code;
    this.errorMessage = message;
  }

  private readonly routeSyncHandler = () => {
    this.syncFromUrl();
  };

  private readonly sessionExpiredHandler = () => {
    this.clearRenderedState('UNAUTHORIZED', '登录会话已失效，请重新登录。');
  };

  private readonly permissionsLoadedHandler = () => {
    const permissions = readCachedPermissions();
    if (!hasTier2MonitorPermission(permissions)) {
      this.clearRenderedState(
        'FORBIDDEN',
        '当前账号缺少通用监控查看权限（需要 metric:view、config:view 或 admin:*）。',
      );
      return;
    }
    if (this.monitorId) {
      void this.loadProfile(true);
    }
  };

  override connectedCallback(): void {
    super.connectedCallback();
    window.addEventListener('popstate', this.routeSyncHandler);
    window.addEventListener('slide-url-sync', this.routeSyncHandler);
    window.addEventListener('slide-session-expired', this.sessionExpiredHandler);
    window.addEventListener('slide-permissions-loaded', this.permissionsLoadedHandler);
    this.syncFromUrl();
  }

  override disconnectedCallback(): void {
    this.requestSeq += 1;
    this.abortController?.abort();
    this.abortController = null;
    window.removeEventListener('popstate', this.routeSyncHandler);
    window.removeEventListener('slide-url-sync', this.routeSyncHandler);
    window.removeEventListener('slide-session-expired', this.sessionExpiredHandler);
    window.removeEventListener('slide-permissions-loaded', this.permissionsLoadedHandler);
    super.disconnectedCallback();
  }

  private syncFromUrl(): void {
    const params = new URLSearchParams(window.location.search);
    const nextId = parseHertzBeatMonitorId(params.get('monitorId'));
    const nextReturnTo = parseSafeReturnTo(params.get('returnTo'));
    const changed = nextId !== this.monitorId;
    this.returnTo = nextReturnTo;
    if (changed || (!this.monitor && !this.errorMessage)) {
      this.monitorId = nextId;
      this.catalogRetryCount = 0;
      this.catalogChangedNotice = '';
      if (nextId) {
        void this.loadProfile(true);
      } else {
        this.requestSeq += 1;
        this.abortController?.abort();
        this.abortController = null;
        this.loading = false;
        this.monitor = null;
        this.groups = [];
        this.catalogRevision = undefined;
        this.groupFetcher = undefined;
        this.errorCode = 'MONITOR_ID_INVALID';
        this.errorMessage = '监控任务 ID 无效，请返回「更多监控」列表重新选择。';
      }
    }
  }

  private buildFetcher(monitorId: number): HertzBeatMetricGroupFetcher {
    return async (groupId, { catalogRevision, signal }) => {
      const response = await authFetch(`/api/monitoring/hertzbeat/tier2/monitors/${monitorId}/metrics/query`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          operation: 'latest-group',
          metricId: groupId,
          ...(catalogRevision ? { catalogRevision } : {}),
        }),
        signal,
      });
      if (response.status === 409) {
        const errBody = await response.json().catch(() => null) as { error?: unknown } | null;
        if (errBody?.error === 'HERTZBEAT_CATALOG_CHANGED') {
          return { catalogChanged: true };
        }
        throw new Error(`HTTP ${response.status}`);
      }
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const payload = await response.json().catch(() => null) as HertzBeatTier2MetricResult | null;
      if (!payload || payload.code !== 0 || !payload.data || payload.data.operation !== 'latest-group') {
        throw new Error('响应格式无效');
      }
      return {
        status: payload.data.status,
        time: payload.data.time,
        staleAfterMs: payload.data.staleAfterMs,
        rows: payload.data.rows,
        ...(payload.data.truncated === true ? { truncated: true } : {}),
      };
    };
  }

  async loadProfile(resetGroups = false): Promise<void> {
    const id = this.monitorId;
    if (!id) return;
    const seq = ++this.requestSeq;
    this.abortController?.abort();
    const controller = new AbortController();
    this.abortController = controller;
    if (resetGroups || !this.monitor) {
      this.loading = true;
    }
    this.errorCode = '';
    this.errorMessage = '';

    try {
      const [profileRes, caps] = await Promise.all([
        authFetch(`/api/monitoring/hertzbeat/tier2/monitors/${id}/metrics`, { signal: controller.signal }),
        fetchHertzBeatCapabilities(controller.signal),
      ]);
      if (seq !== this.requestSeq || controller.signal.aborted) return;
      this.capabilities = caps;

      if (!profileRes.ok) {
        const body = await profileRes.json().catch(() => null) as { error?: unknown } | null;
        const code = typeof body?.error === 'string' ? body.error : '';
        this.errorCode = code;
        this.monitor = null;
        this.groups = [];
        this.catalogRevision = undefined;
        this.groupFetcher = undefined;
        if (profileRes.status === 401) {
          this.errorMessage = '登录会话已失效，请重新登录。';
        } else if (profileRes.status === 403) {
          this.errorMessage = '当前账号缺少通用监控查看权限（需要 metric:view、config:view 或 admin:*）。';
        } else if (profileRes.status === 404 || code === 'MONITOR_NOT_FOUND') {
          this.errorMessage = `HertzBeat 中未找到监控任务 #${id}（可能已被删除）。`;
        } else if (profileRes.status === 409 && code === 'TIER1_USE_TIER1_ROUTE') {
          this.errorMessage = '该监控任务属于 Slide 深度纳管资源（数据库 / 服务器 / 网络设备），请前往对应资源详情页查看。';
        } else if (profileRes.status === 409 && code === 'HERTZBEAT_NOT_ENABLED') {
          this.errorMessage = 'HertzBeat 监控集成未启用，请先在「系统设置 → HertzBeat 集成」启用。';
        } else if (code === 'HERTZBEAT_AUTH_FAILED') {
          this.errorMessage = 'HertzBeat 鉴权失败，请在系统设置中核对凭据。';
        } else {
          this.errorMessage = `无法读取监控任务 #${id} 的指标目录（HTTP ${profileRes.status}），请稍后重试。`;
        }
        return;
      }

      const data = await profileRes.json().catch(() => null) as HertzBeatTier2MonitorMetrics | null;
      if (seq !== this.requestSeq || controller.signal.aborted) return;
      if (!data || data.source !== 'hertzbeat' || !data.monitor || !Array.isArray(data.groups)) {
        this.errorMessage = '监控指标目录返回格式无效，请稍后重试。';
        return;
      }
      this.monitor = data.monitor;
      this.groups = data.groups;
      this.catalogRevision = data.catalogRevision;
      this.groupFetcher = this.buildFetcher(id);
      if (resetGroups) {
        this.latestSampleTime = null;
        this.groupResetKey += 1;
      }
      this.groupFetchKey += 1;
    } catch {
      if (seq !== this.requestSeq || controller.signal.aborted) return;
      this.errorMessage = '无法连接 Slide 后端，请检查网络连接后重试。';
    } finally {
      if (seq === this.requestSeq) {
        this.loading = false;
      }
    }
  }

  private handleRefresh(): void {
    this.catalogRetryCount = 0;
    this.catalogChangedNotice = '';
    void this.loadProfile(false);
  }

  private handleCatalogChanged(): void {
    if (this.catalogRetryCount < MAX_CATALOG_RETRIES) {
      this.catalogRetryCount += 1;
      this.catalogChangedNotice = '检测到监控模板更新，已自动刷新指标目录。';
      void this.loadProfile(true);
      return;
    }
    this.catalogChangedNotice = '监控模板持续变更，请稍后手动点击「刷新」重试。';
  }

  private navigateBack(): void {
    const target = this.returnTo;
    if (target === '/more-monitors') {
      window.dispatchEvent(new CustomEvent('slide-navigate', { detail: { tab: 'more-monitors' } }));
      return;
    }
    if (target === '/events') {
      window.dispatchEvent(new CustomEvent('slide-navigate', { detail: { tab: 'events' } }));
      return;
    }
    const basePath = inferBasePath();
    const fullTarget = basePath && !target.startsWith(`${basePath}/`) && target !== basePath
      ? `${basePath}${target}`
      : target;
    window.history.pushState({}, '', fullTarget);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }

  render() {
    const basePath = inferBasePath();
    const uiOrigin = this.capabilities.uiOrigin;
    const chartHref = this.monitor && this.monitorId && uiOrigin
      ? buildHertzBeatJumpPath(this.monitorId, uiOrigin, basePath)
      : null;
    const badge = this.monitor ? statusBadge(this.monitor.status) : null;

    return html`
      <style>
        more-monitor-detail-page {
          display: block;
          min-width: 0;
        }
        more-monitor-detail-page .tier2-detail-topbar {
          display: flex;
          align-items: flex-start;
          justify-content: space-between;
          gap: var(--space-md);
          flex-wrap: wrap;
          margin-bottom: var(--space-md);
        }
        more-monitor-detail-page .tier2-detail-left {
          display: flex;
          flex-direction: column;
          gap: var(--space-xs);
          min-width: 0;
        }
        more-monitor-detail-page .tier2-back-btn {
          align-self: flex-start;
          display: inline-flex;
          align-items: center;
          gap: 4px;
          padding-left: 0;
        }
        more-monitor-detail-page .tier2-back-btn svg {
          width: 15px;
          height: 15px;
        }
        more-monitor-detail-page .tier2-detail-title-row {
          display: flex;
          align-items: center;
          gap: var(--space-sm);
          flex-wrap: wrap;
        }
        more-monitor-detail-page .tier2-detail-title-row h1 {
          margin: 0;
          color: var(--text-strong);
          font-size: var(--text-xl);
          line-height: 1.3;
          overflow-wrap: anywhere;
        }
        more-monitor-detail-page .tier2-detail-meta {
          display: flex;
          align-items: center;
          gap: var(--space-sm);
          flex-wrap: wrap;
          font-size: var(--text-xs);
          color: var(--muted);
        }
        more-monitor-detail-page .tier2-detail-code {
          font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
          padding: 2px 6px;
          border-radius: var(--radius-sm);
          background: var(--panel-strong);
          color: var(--text-strong);
        }
        more-monitor-detail-page .tier2-detail-labels {
          display: flex;
          flex-wrap: wrap;
          gap: var(--space-xs);
          margin-top: 2px;
        }
        more-monitor-detail-page .tier2-detail-chip {
          padding: 2px 8px;
          border-radius: var(--radius-full);
          background: var(--bg-elevated);
          border: 1px solid var(--border);
          font-size: var(--text-xs);
          color: var(--muted);
        }
        more-monitor-detail-page .tier2-detail-actions {
          display: flex;
          align-items: center;
          gap: var(--space-sm);
          flex-wrap: wrap;
        }
        more-monitor-detail-page .tier2-chart-link {
          display: inline-flex;
          align-items: center;
          gap: var(--space-xs);
          text-decoration: none;
        }
        more-monitor-detail-page .tier2-chart-link svg {
          width: 14px;
          height: 14px;
          flex-shrink: 0;
        }
        more-monitor-detail-page .tier2-notice {
          margin-bottom: var(--space-md);
          padding: var(--space-sm) var(--space-md);
          border: 1px solid color-mix(in srgb, var(--warn) 40%, transparent);
          border-radius: var(--radius-sm);
          background: var(--warn-subtle);
          color: var(--warn);
          font-size: var(--text-sm);
        }
        more-monitor-detail-page .tier2-loading {
          padding: var(--space-xl);
          text-align: center;
          color: var(--muted);
          font-size: var(--text-sm);
        }
        more-monitor-detail-page .tier2-readonly-note {
          margin: 0 0 var(--space-md);
          font-size: var(--text-xs);
          color: var(--muted);
        }
      </style>

      <div class="tier2-detail-topbar">
        <div class="tier2-detail-left">
          <button type="button" class="btn-ghost btn-sm tier2-back-btn" @click=${() => this.navigateBack()}>
            ${icons['chevron-left']} 返回
          </button>
          <div class="tier2-detail-title-row">
            <h1>${this.monitor ? this.monitor.name : (this.monitorId ? `通用监控 #${this.monitorId}` : '通用监控详情')}</h1>
            ${badge ? html`<app-badge variant=${badge.variant}>${badge.label}</app-badge>` : nothing}
          </div>
          ${this.monitor ? html`
            <div class="tier2-detail-meta">
              <code class="tier2-detail-code">${this.monitor.app}</code>
              <span>分类：${formatTier2CategoryLabel(this.monitor.category)}</span>
              ${this.monitor.instance ? html`<span>目标：<code class="tier2-detail-code">${this.monitor.instance}</code></span>` : nothing}
              ${this.monitor.intervals ? html`<span>采集周期：${this.monitor.intervals}s</span>` : nothing}
              ${this.monitor.updatedAt ? html`<span>更新时间：${this.monitor.updatedAt}</span>` : nothing}
              ${this.latestSampleTime ? html`<span>最近采集：${formatMetricTimestamp(this.latestSampleTime)}</span>` : nothing}
            </div>
            ${this.monitor.labels.length > 0 ? html`
              <div class="tier2-detail-labels">
                ${this.monitor.labels.map((entry) => html`
                  <span class="tier2-detail-chip">${entry.key}${entry.value ? `=${entry.value}` : ''}</span>
                `)}
              </div>
            ` : nothing}
          ` : nothing}
        </div>
        <div class="tier2-detail-actions">
          ${this.monitorId ? html`
            <button
              type="button"
              class="btn btn-refresh"
              aria-busy=${String(this.loading)}
              .disabled=${this.loading}
              @click=${() => this.handleRefresh()}
            >刷新</button>
          ` : nothing}
          ${chartHref ? html`
            <a
              class="btn-primary btn-sm tier2-chart-link"
              href=${chartHref}
              target="_blank"
              rel="noopener noreferrer"
            >在 HertzBeat 中查看完整图表 ${icons['external-link']}</a>
          ` : nothing}
        </div>
      </div>

      ${this.catalogChangedNotice ? html`
        <div class="tier2-notice" role="status">${this.catalogChangedNotice}</div>
      ` : nothing}

      ${this.loading && !this.monitor ? html`
        <app-card>
          <div class="tier2-loading" role="status">正在读取实时指标组目录…</div>
        </app-card>
      ` : this.errorMessage ? html`
        <app-card>
          <app-empty-state
            title=${this.errorCode === 'TIER1_USE_TIER1_ROUTE'
              ? '属于深度纳管资源（Tier 1）'
              : this.errorCode === 'MONITOR_NOT_FOUND'
                ? '监控任务不存在'
                : '无法读取监控详情'}
            description=${this.errorMessage}
            icon="alert-circle"
          >
            <button slot="actions" type="button" class="btn" @click=${() => this.navigateBack()}>返回列表</button>
            ${this.monitorId && this.errorCode !== 'TIER1_USE_TIER1_ROUTE' && this.errorCode !== 'MONITOR_NOT_FOUND' ? html`
              <button slot="actions" type="button" class="btn-primary" @click=${() => this.handleRefresh()}>重试</button>
            ` : nothing}
          </app-empty-state>
        </app-card>
      ` : html`
        <p class="tier2-readonly-note">
          当前展示 HertzBeat 模板中所有可见实时指标组（只读视图，不含历史趋势图或写操作）；完整历史曲线与任务编辑请点击右上角在 HertzBeat 中打开。
        </p>
        <hertzbeat-metric-groups
          .groups=${this.groups}
          .catalogRevision=${this.catalogRevision}
          .fetcher=${this.groupFetcher}
          .concurrency=${GROUP_FETCH_CONCURRENCY}
          .active=${true}
          .fetchKey=${this.groupFetchKey}
          .resetKey=${this.groupResetKey}
          emptyMessage="该监控模板暂无可展示的实时指标组。"
          @sample-time-change=${(event: CustomEvent<number | null>) => { this.latestSampleTime = event.detail; }}
          @catalog-changed=${() => this.handleCatalogChanged()}
        ></hertzbeat-metric-groups>
      `}
    `;
  }
}
