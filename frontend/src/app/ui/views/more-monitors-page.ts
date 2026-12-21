import { LitElement, html, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import { authFetch } from '../../../api/index.js';
import type {
  HertzBeatTier2MonitorItem,
  HertzBeatTier2MonitorList,
  HertzBeatTier2Summary,
} from '../../../api/generated/public-api.js';
import { icons } from '../../../icons.js';
import { sharedResourceToolbarCssText } from '../../styles/shared-resource-toolbar-styles.ts';
import '../components/app-badge.ts';
import '../components/app-card.js';
import '../components/app-data-table.js';
import type { Column as DataTableColumn } from '../components/app-data-table.js';
import '../components/app-empty-state.js';
import {
  EMPTY_HERTZBEAT_CAPABILITIES,
  fetchHertzBeatCapabilities,
  type HertzBeatCapabilitiesState,
} from '../components/hertzbeat-resource-helpers.js';
import {
  buildHertzBeatJumpPath,
  buildHertzBeatTargetJumpPath,
} from '../hertzbeat-jump-path.js';
import { hasTier2MonitorPermission, inferBasePath } from '../app-settings.ts';
import { readCachedPermissions } from '../permissions.ts';

export const TIER2_CATEGORY_LABELS: Readonly<Record<string, string>> = {
  service: '服务探活',
  cache: '缓存',
  webserver: 'Web 服务',
  mid: '中间件',
  cn: '云原生',
  program: '应用进程',
  custom: '自定义',
  other: '其他',
};

export function formatTier2CategoryLabel(category: string): string {
  const key = category.trim().toLowerCase();
  return TIER2_CATEGORY_LABELS[key] ?? category;
}

function statusBadge(status: HertzBeatTier2MonitorItem['status']): {
  variant: 'ok' | 'danger' | 'muted' | 'warn';
  label: string;
} {
  switch (status) {
    case 'up':
      return { variant: 'ok', label: '正常' };
    case 'down':
      return { variant: 'danger', label: '异常' };
    case 'paused':
      return { variant: 'muted', label: '已暂停' };
    default:
      return { variant: 'warn', label: '未知' };
  }
}

function formatTier2Error(status: number, code?: string): string {
  if (status === 401) return '登录会话已失效，请重新登录后查看。';
  if (status === 403) return '当前账号缺少通用监控查看权限（需要 metric:view、config:view 或 admin:*）。';
  switch (code) {
    case 'HERTZBEAT_AUTH_FAILED':
      return 'HertzBeat 鉴权失败，请在「系统设置 → HertzBeat 集成」核对凭据。';
    case 'HERTZBEAT_CONFIG_UNAVAILABLE':
      return '无法读取 HertzBeat 集成配置，请稍后重试。';
    case 'HERTZBEAT_UPSTREAM_UNAVAILABLE':
      return '无法连接 HertzBeat 服务或上游响应异常，请检查服务连通性后重试。';
    case 'TIER1_APP_EXCLUDED':
      return '该应用类型属于 Slide 深度纳管资源（Tier 1），请前往数据库、服务器或网络设备页面查看。';
    default:
      return `读取通用监控列表失败（HTTP ${status}），请稍后重试。`;
  }
}

const DEFAULT_PAGE_SIZE = 20;

@customElement('more-monitors-page')
export class MoreMonitorsPage extends LitElement {
  createRenderRoot() { return this; }

  @state() private summary: HertzBeatTier2Summary | null = null;
  @state() private list: HertzBeatTier2MonitorList | null = null;
  @state() private capabilities: HertzBeatCapabilitiesState = { ...EMPTY_HERTZBEAT_CAPABILITIES };
  @state() private loading = true;
  @state() private error: string | null = null;

  @state() private selectedCategory = 'all';
  @state() private selectedApp = 'all';
  @state() private selectedStatus: 'all' | 'up' | 'down' | 'paused' = 'all';
  @state() private keyword = '';
  @state() private page = 0;

  private requestSeq = 0;
  private abortController: AbortController | null = null;
  private searchTimer: ReturnType<typeof setTimeout> | null = null;

  private clearSearchTimer(): void {
    if (this.searchTimer !== null) {
      clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
  }

  private clearRenderedData(message: string): void {
    this.requestSeq += 1;
    this.abortController?.abort();
    this.abortController = null;
    this.clearSearchTimer();
    this.summary = null;
    this.list = null;
    this.capabilities = { ...EMPTY_HERTZBEAT_CAPABILITIES };
    this.loading = false;
    this.error = message;
  }

  private readonly sessionExpiredHandler = () => {
    this.clearRenderedData('登录会话已失效，请重新登录后查看。');
  };

  private readonly permissionsLoadedHandler = () => {
    const permissions = readCachedPermissions();
    if (!hasTier2MonitorPermission(permissions)) {
      this.clearRenderedData('当前账号缺少通用监控查看权限（需要 metric:view、config:view 或 admin:*）。');
      return;
    }
    this.page = 0;
    void this.loadAll(true);
  };

  override connectedCallback(): void {
    super.connectedCallback();
    window.addEventListener('slide-permissions-loaded', this.permissionsLoadedHandler);
    window.addEventListener('slide-session-expired', this.sessionExpiredHandler);
  }

  override disconnectedCallback(): void {
    this.requestSeq += 1;
    this.abortController?.abort();
    this.abortController = null;
    this.clearSearchTimer();
    window.removeEventListener('slide-permissions-loaded', this.permissionsLoadedHandler);
    window.removeEventListener('slide-session-expired', this.sessionExpiredHandler);
    super.disconnectedCallback();
  }

  override firstUpdated(): void {
    void this.loadAll(false);
  }

  async refreshReadData(): Promise<void> {
    await this.loadAll(true);
  }

  private get activeFilterCount(): number {
    return [
      this.selectedCategory !== 'all' ? this.selectedCategory : '',
      this.selectedApp !== 'all' ? this.selectedApp : '',
      this.selectedStatus !== 'all' ? this.selectedStatus : '',
      this.keyword.trim(),
    ].filter(Boolean).length;
  }

  private buildMonitorsUrl(): string {
    const params = new URLSearchParams({
      page: String(this.page),
      pageSize: String(DEFAULT_PAGE_SIZE),
    });
    if (this.selectedCategory !== 'all') params.set('category', this.selectedCategory);
    if (this.selectedApp !== 'all') params.set('app', this.selectedApp);
    if (this.selectedStatus !== 'all') params.set('status', this.selectedStatus);
    const trimmed = this.keyword.trim();
    if (trimmed) params.set('keyword', trimmed.slice(0, 64));
    return `/api/monitoring/hertzbeat/tier2/monitors?${params.toString()}`;
  }

  async loadAll(background = false, allowPageFallback = true): Promise<void> {
    this.clearSearchTimer();
    const seq = ++this.requestSeq;
    this.abortController?.abort();
    const controller = new AbortController();
    this.abortController = controller;
    if (!background || !this.list) {
      this.loading = true;
    }
    this.error = null;

    try {
      const [summaryRes, listRes, caps] = await Promise.all([
        authFetch('/api/monitoring/hertzbeat/tier2/summary', { signal: controller.signal }),
        authFetch(this.buildMonitorsUrl(), { signal: controller.signal }),
        fetchHertzBeatCapabilities(controller.signal),
      ]);
      if (seq !== this.requestSeq || controller.signal.aborted) return;

      this.capabilities = caps;
      if (!summaryRes.ok) {
        const body = await summaryRes.json().catch(() => null) as { error?: unknown } | null;
        this.summary = null;
        this.list = null;
        this.error = formatTier2Error(summaryRes.status, typeof body?.error === 'string' ? body.error : undefined);
        return;
      }
      if (!listRes.ok) {
        const body = await listRes.json().catch(() => null) as { error?: unknown } | null;
        this.list = null;
        this.error = formatTier2Error(listRes.status, typeof body?.error === 'string' ? body.error : undefined);
        return;
      }
      const summaryData = await summaryRes.json().catch(() => null) as HertzBeatTier2Summary | null;
      const listData = await listRes.json().catch(() => null) as HertzBeatTier2MonitorList | null;
      if (seq !== this.requestSeq || controller.signal.aborted) return;
      if (!summaryData || typeof summaryData.configured !== 'boolean' || !listData || typeof listData.configured !== 'boolean') {
        this.summary = null;
        this.list = null;
        this.error = '通用监控接口返回格式无效，请稍后重试。';
        return;
      }
      this.summary = summaryData;
      if (allowPageFallback && this.page > 0 && listData.items.length === 0 && listData.total > 0) {
        const maxPage = Math.max(0, Math.ceil(listData.total / (listData.pageSize || DEFAULT_PAGE_SIZE)) - 1);
        this.page = maxPage;
        await this.loadListOnly(false);
        return;
      }
      this.list = listData;
    } catch {
      if (seq !== this.requestSeq || controller.signal.aborted) return;
      this.summary = null;
      this.list = null;
      this.error = '无法连接 Slide 后端，请检查网络连接后重试。';
    } finally {
      if (seq === this.requestSeq) {
        this.loading = false;
      }
    }
  }

  private async loadListOnly(allowPageFallback = true): Promise<void> {
    this.clearSearchTimer();
    const seq = ++this.requestSeq;
    this.abortController?.abort();
    const controller = new AbortController();
    this.abortController = controller;
    this.loading = true;
    this.error = null;
    try {
      const listRes = await authFetch(this.buildMonitorsUrl(), { signal: controller.signal });
      if (seq !== this.requestSeq || controller.signal.aborted) return;
      if (!listRes.ok) {
        const body = await listRes.json().catch(() => null) as { error?: unknown } | null;
        this.list = null;
        this.error = formatTier2Error(listRes.status, typeof body?.error === 'string' ? body.error : undefined);
        return;
      }
      const listData = await listRes.json().catch(() => null) as HertzBeatTier2MonitorList | null;
      if (seq !== this.requestSeq || controller.signal.aborted) return;
      if (!listData || typeof listData.configured !== 'boolean') {
        this.list = null;
        this.error = '通用监控接口返回格式无效，请稍后重试。';
        return;
      }
      if (allowPageFallback && this.page > 0 && listData.items.length === 0 && listData.total > 0) {
        const maxPage = Math.max(0, Math.ceil(listData.total / (listData.pageSize || DEFAULT_PAGE_SIZE)) - 1);
        this.page = maxPage;
        await this.loadListOnly(false);
        return;
      }
      this.list = listData;
    } catch {
      if (seq !== this.requestSeq || controller.signal.aborted) return;
      this.list = null;
      this.error = '无法连接 Slide 后端，请检查网络连接后重试。';
    } finally {
      if (seq === this.requestSeq) {
        this.loading = false;
      }
    }
  }

  private selectCategory(category: string): void {
    if (this.selectedCategory === category) return;
    this.selectedCategory = category;
    if (category !== 'all' && this.selectedApp !== 'all') {
      const appEntry = this.summary?.apps.find((entry) => entry.app === this.selectedApp);
      if (!appEntry || appEntry.category !== category) {
        this.selectedApp = 'all';
      }
    }
    this.page = 0;
    void this.loadListOnly();
  }

  private onAppChange(app: string): void {
    this.selectedApp = app;
    this.page = 0;
    void this.loadListOnly();
  }

  private onStatusChange(status: 'all' | 'up' | 'down' | 'paused'): void {
    this.selectedStatus = status;
    this.page = 0;
    void this.loadListOnly();
  }

  private onKeywordInput(value: string): void {
    this.keyword = value;
    this.page = 0;
    if (this.searchTimer !== null) clearTimeout(this.searchTimer);
    this.searchTimer = setTimeout(() => {
      this.searchTimer = null;
      void this.loadListOnly();
    }, 220);
  }

  private onKeywordSubmit(event: KeyboardEvent): void {
    if (event.key !== 'Enter') return;
    if (this.searchTimer !== null) {
      clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
    this.page = 0;
    void this.loadListOnly();
  }

  private resetFilters(): void {
    if (this.searchTimer !== null) {
      clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
    this.selectedCategory = 'all';
    this.selectedApp = 'all';
    this.selectedStatus = 'all';
    this.keyword = '';
    this.page = 0;
    void this.loadListOnly();
  }

  private goToPage(nextPage: number): void {
    if (nextPage < 0 || nextPage === this.page) return;
    this.page = nextPage;
    void this.loadListOnly();
  }

  private openDetail(monitorId: number): void {
    window.dispatchEvent(new CustomEvent('slide-navigate', {
      detail: {
        tab: 'more-monitor-detail',
        monitorId,
        returnTo: '/more-monitors',
      },
    }));
  }

  private availableApps() {
    const apps = this.summary?.apps ?? [];
    if (this.selectedCategory === 'all') return apps;
    return apps.filter((entry) => entry.category === this.selectedCategory);
  }

  private columns(): DataTableColumn[] {
    return [
      { key: 'name', label: '监控任务' },
      { key: 'app', label: '应用模板' },
      { key: 'category', label: '分类' },
      { key: 'instance', label: '监控目标（脱敏）' },
      { key: 'status', label: '状态', width: '104px' },
      { key: 'intervals', label: '周期', width: '88px' },
      { key: 'updatedAt', label: '更新时间', width: '168px' },
      { key: 'actions', label: '操作', width: '180px', textAlign: 'right' },
    ];
  }

  private rows() {
    const basePath = inferBasePath();
    const uiOrigin = this.capabilities.uiOrigin;
    return (this.list?.items ?? []).map((item) => {
      const badge = statusBadge(item.status);
      const jumpHref = uiOrigin ? buildHertzBeatJumpPath(item.id, uiOrigin, basePath) : null;
      return {
        name: html`
          <div class="tier2-name-cell">
            <button
              type="button"
              class="tier2-link-btn"
              @click=${() => this.openDetail(item.id)}
            >${item.name}</button>
            ${item.labels.length > 0 ? html`
              <div class="tier2-label-list">
                ${item.labels.slice(0, 3).map((entry) => html`
                  <span class="tier2-label-chip">${entry.key}${entry.value ? `=${entry.value}` : ''}</span>
                `)}
                ${item.labels.length > 3 ? html`<span class="tier2-label-chip">+${item.labels.length - 3}</span>` : nothing}
              </div>
            ` : nothing}
          </div>
        `,
        app: html`<code class="tier2-code">${item.app}</code>`,
        category: formatTier2CategoryLabel(item.category),
        instance: item.instance
          ? html`<span class="tier2-instance" title=${item.instance}>${item.instance}</span>`
          : html`<span class="tier2-muted">—</span>`,
        status: html`<app-badge variant=${badge.variant}>${badge.label}</app-badge>`,
        intervals: item.intervals ? `${item.intervals}s` : html`<span class="tier2-muted">—</span>`,
        updatedAt: item.updatedAt
          ? html`<span class="tier2-time">${item.updatedAt}</span>`
          : html`<span class="tier2-muted">未知</span>`,
        actions: html`
          <div class="tier2-row-actions">
            <button
              type="button"
              class="btn-ghost btn-sm"
              @click=${() => this.openDetail(item.id)}
            >详情</button>
            ${jumpHref ? html`
              <a
                class="btn-ghost btn-sm tier2-external-link"
                href=${jumpHref}
                target="_blank"
                rel="noopener noreferrer"
                title="在 HertzBeat 原生 UI 中查看图表或管理"
              >HertzBeat ${icons['external-link']}</a>
            ` : nothing}
          </div>
        `,
      };
    });
  }

  render() {
    const basePath = inferBasePath();
    const uiOrigin = this.capabilities.uiOrigin;
    const configured = this.summary?.configured ?? this.list?.configured ?? true;
    const manageHref = !this.error && configured && uiOrigin
      ? buildHertzBeatTargetJumpPath('monitors', uiOrigin, basePath)
      : null;
    const total = this.list?.total ?? 0;
    const pageSize = this.list?.pageSize ?? DEFAULT_PAGE_SIZE;
    const totalPages = total > 0 ? Math.ceil(total / pageSize) : 1;
    const apps = this.availableApps();

    return html`
      <style>
        ${sharedResourceToolbarCssText}
        more-monitors-page {
          display: block;
          min-width: 0;
        }
        more-monitors-page .tier2-header {
          display: flex;
          align-items: flex-start;
          justify-content: space-between;
          gap: var(--space-md);
          flex-wrap: wrap;
          margin-bottom: var(--space-md);
        }
        more-monitors-page .tier2-header-copy h1 {
          margin: 0;
          color: var(--text-strong);
          font-size: var(--text-xl);
          line-height: 1.3;
        }
        more-monitors-page .tier2-header-copy p {
          margin: var(--space-xs) 0 0;
          color: var(--muted);
          font-size: var(--text-sm);
        }
        more-monitors-page .tier2-header-actions {
          display: flex;
          align-items: center;
          gap: var(--space-sm);
          flex-wrap: wrap;
        }
        more-monitors-page .tier2-manage-link {
          display: inline-flex;
          align-items: center;
          gap: var(--space-xs);
          text-decoration: none;
        }
        more-monitors-page .tier2-manage-link svg,
        more-monitors-page .tier2-external-link svg {
          width: 14px;
          height: 14px;
          flex-shrink: 0;
        }
        more-monitors-page .tier2-summary-strip {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: var(--space-md);
          flex-wrap: wrap;
          padding: var(--space-md) var(--space-lg);
          border-bottom: 1px solid var(--border);
          background: var(--bg-elevated);
        }
        more-monitors-page .tier2-kpis {
          display: flex;
          align-items: center;
          gap: var(--space-md);
          flex-wrap: wrap;
        }
        more-monitors-page .tier2-kpi {
          display: inline-flex;
          align-items: baseline;
          gap: var(--space-xs);
          font-size: var(--text-sm);
          color: var(--muted);
        }
        more-monitors-page .tier2-kpi strong {
          font-size: var(--text-md);
          font-variant-numeric: tabular-nums;
          color: var(--text-strong);
        }
        more-monitors-page .tier2-kpi--ok strong { color: var(--ok); }
        more-monitors-page .tier2-kpi--danger strong { color: var(--danger); }
        more-monitors-page .tier2-kpi--muted strong { color: var(--muted); }
        more-monitors-page .tier2-category-pills {
          display: flex;
          align-items: center;
          gap: var(--space-xs);
          flex-wrap: wrap;
        }
        more-monitors-page .tier2-pill {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          height: 30px;
          padding: 0 var(--space-md);
          border: 1px solid var(--border);
          border-radius: var(--radius-full);
          background: var(--card);
          color: var(--text);
          font-size: var(--text-xs);
          font-weight: 500;
          cursor: pointer;
          transition: background var(--duration-normal) var(--ease-out), border-color var(--duration-normal) var(--ease-out);
        }
        more-monitors-page .tier2-pill:hover {
          border-color: var(--border-strong);
          background: var(--bg-hover);
        }
        more-monitors-page .tier2-pill.active {
          background: var(--accent-solid);
          border-color: var(--accent);
          color: var(--accent-solid-foreground);
        }
        more-monitors-page .tier2-pill-count {
          font-variant-numeric: tabular-nums;
          opacity: 0.85;
        }
        more-monitors-page .tier2-banner {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: var(--space-md);
          flex-wrap: wrap;
          padding: var(--space-sm) var(--space-lg);
          border-bottom: 1px solid var(--border);
          font-size: var(--text-sm);
        }
        more-monitors-page .tier2-banner--warn {
          background: var(--warn-subtle);
          color: var(--warn);
        }
        more-monitors-page .tier2-banner--error {
          background: var(--danger-subtle);
          color: var(--danger);
        }
        more-monitors-page .tier2-table-scroll {
          width: 100%;
          overflow-x: auto;
        }
        more-monitors-page .tier2-name-cell {
          display: flex;
          flex-direction: column;
          gap: 4px;
          min-width: 140px;
        }
        more-monitors-page .tier2-link-btn {
          border: 0;
          padding: 0;
          background: transparent;
          color: var(--accent-text);
          font: inherit;
          font-weight: 600;
          text-align: left;
          cursor: pointer;
        }
        more-monitors-page .tier2-link-btn:hover {
          text-decoration: underline;
        }
        more-monitors-page .tier2-link-btn:focus-visible {
          outline: 2px solid var(--accent);
          outline-offset: 2px;
          border-radius: var(--radius-sm);
        }
        more-monitors-page .tier2-label-list {
          display: flex;
          flex-wrap: wrap;
          gap: 4px;
        }
        more-monitors-page .tier2-label-chip {
          display: inline-block;
          max-width: 180px;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          padding: 1px 6px;
          border-radius: var(--radius-sm);
          background: var(--bg-elevated);
          border: 1px solid var(--border);
          color: var(--muted);
          font-size: 11px;
        }
        more-monitors-page .tier2-code {
          font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
          font-size: var(--text-xs);
          padding: 2px 6px;
          border-radius: var(--radius-sm);
          background: var(--panel-strong);
          color: var(--text-strong);
        }
        more-monitors-page .tier2-instance {
          display: inline-block;
          max-width: 280px;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
          font-size: var(--text-xs);
          color: var(--text);
          vertical-align: bottom;
        }
        more-monitors-page .tier2-time {
          font-variant-numeric: tabular-nums;
          white-space: nowrap;
          font-size: var(--text-xs);
          color: var(--muted);
        }
        more-monitors-page .tier2-muted {
          color: var(--muted);
        }
        more-monitors-page .tier2-row-actions {
          display: inline-flex;
          align-items: center;
          justify-content: flex-end;
          gap: var(--space-xs);
          white-space: nowrap;
        }
        more-monitors-page .tier2-external-link {
          display: inline-flex;
          align-items: center;
          gap: 4px;
          text-decoration: none;
        }
        more-monitors-page .tier2-pagination {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: var(--space-md);
          flex-wrap: wrap;
          padding: var(--space-md) var(--space-lg);
          border-top: 1px solid var(--border);
          font-size: var(--text-sm);
          color: var(--muted);
        }
        more-monitors-page .tier2-pagination-controls {
          display: flex;
          align-items: center;
          gap: var(--space-sm);
        }
      </style>

      <header class="tier2-header">
        <div class="tier2-header-copy">
          <h1>更多监控</h1>
          <p>只读浏览 HertzBeat 中非数据库 / 服务器 / 网络设备的其余通用监控任务；新增、编辑与删除请前往 HertzBeat 原生 UI 完成。</p>
        </div>
        <div class="tier2-header-actions">
          <button
            type="button"
            class="btn btn-refresh"
            aria-busy=${String(this.loading)}
            .disabled=${this.loading}
            @click=${() => void this.loadAll(true)}
          >刷新</button>
          ${manageHref ? html`
            <a
              class="btn-primary btn-sm tier2-manage-link"
              href=${manageHref}
              target="_blank"
              rel="noopener noreferrer"
            >在 HertzBeat 中管理 ${icons['external-link']}</a>
          ` : nothing}
        </div>
      </header>

      ${this.error ? html`
        <app-card>
          <app-empty-state
            title="无法读取通用监控"
            description=${this.error}
            icon="alert-circle"
          >
            <button slot="actions" type="button" class="btn-primary" @click=${() => void this.loadAll(false)}>重试</button>
          </app-empty-state>
        </app-card>
      ` : !this.loading && !configured ? html`
        <app-card>
          <app-empty-state
            title="HertzBeat 监控集成未启用"
            description="请先在「系统设置 → HertzBeat 集成」配置并启用 HertzBeat，启用后即可只读浏览 200+ 种通用监控任务。"
            icon="monitor"
          >
            <button
              slot="actions"
              type="button"
              class="btn-primary"
              @click=${() => window.dispatchEvent(new CustomEvent('slide-navigate', { detail: { tab: 'settings' } }))}
            >前往系统设置</button>
          </app-empty-state>
        </app-card>
      ` : html`
        <app-card .compact=${true}>
          ${this.summary && this.summary.configured ? html`
            <div class="tier2-summary-strip">
              <div class="tier2-kpis" aria-label="通用监控状态汇总">
                <span class="tier2-kpi">全部 <strong>${this.summary.total}</strong></span>
                <span class="tier2-kpi tier2-kpi--ok">正常 <strong>${this.summary.available}</strong></span>
                <span class="tier2-kpi tier2-kpi--danger">异常 <strong>${this.summary.unavailable}</strong></span>
                <span class="tier2-kpi tier2-kpi--muted">已暂停 <strong>${this.summary.paused}</strong></span>
              </div>
              <div class="tier2-category-pills" role="group" aria-label="按监控分类筛选">
                <button
                  type="button"
                  class="tier2-pill${this.selectedCategory === 'all' ? ' active' : ''}"
                  aria-pressed=${String(this.selectedCategory === 'all')}
                  @click=${() => this.selectCategory('all')}
                >全部分类 <span class="tier2-pill-count">${this.summary.total}</span></button>
                ${this.summary.categories.map((entry) => html`
                  <button
                    type="button"
                    class="tier2-pill${this.selectedCategory === entry.category ? ' active' : ''}"
                    aria-pressed=${String(this.selectedCategory === entry.category)}
                    @click=${() => this.selectCategory(entry.category)}
                  >${formatTier2CategoryLabel(entry.category)} <span class="tier2-pill-count">${entry.total}</span></button>
                `)}
              </div>
            </div>
          ` : nothing}

          <div class="resource-toolbar">
            <div class="resource-search">
              <span class="search-icon">${icons.search}</span>
              <input
                class="resource-search-input"
                type="search"
                aria-label="搜索通用监控任务"
                placeholder="搜索名称、应用模板、分类、目标或标签…"
                maxlength="64"
                .value=${this.keyword}
                @input=${(e: Event) => this.onKeywordInput((e.target as HTMLInputElement).value)}
                @keydown=${(e: KeyboardEvent) => this.onKeywordSubmit(e)}
              />
            </div>

            <select
              class="resource-filter"
              aria-label="按应用模板筛选"
              .value=${this.selectedApp}
              @change=${(e: Event) => this.onAppChange((e.target as HTMLSelectElement).value)}
            >
              <option value="all" ?selected=${this.selectedApp === 'all'}>全部应用模板</option>
              ${apps.map((entry) => html`
                <option value=${entry.app} ?selected=${this.selectedApp === entry.app}>
                  ${entry.app} (${entry.total})
                </option>
              `)}
            </select>

            <select
              class="resource-filter"
              aria-label="按状态筛选"
              .value=${this.selectedStatus}
              @change=${(e: Event) => this.onStatusChange((e.target as HTMLSelectElement).value as 'all' | 'up' | 'down' | 'paused')}
            >
              <option value="all" ?selected=${this.selectedStatus === 'all'}>全部状态</option>
              <option value="up" ?selected=${this.selectedStatus === 'up'}>正常</option>
              <option value="down" ?selected=${this.selectedStatus === 'down'}>异常</option>
              <option value="paused" ?selected=${this.selectedStatus === 'paused'}>已暂停</option>
            </select>

            <div class="toolbar-actions">
              ${this.activeFilterCount > 0 ? html`
                <button type="button" class="btn-ghost" @click=${() => this.resetFilters()}>重置筛选</button>
              ` : nothing}
            </div>
          </div>

          ${this.list?.truncated ? html`
            <div class="tier2-banner tier2-banner--warn" role="status">
              <span>当前扫描已达 2,000 条单次上限，展示结果可能不完整。请选择具体「应用模板」筛选以查看全量分页结果。</span>
            </div>
          ` : nothing}

          ${!this.loading && this.summary && this.summary.total === 0 ? html`
            <app-empty-state
              title="暂无通用监控任务"
              description="HertzBeat 中目前没有非数据库 / 服务器 / 网络设备的监控任务。可前往 HertzBeat 添加 Website、Redis、Nginx、Kafka、JVM 等任意模板，刷新本页即刻可见。"
              icon="monitor"
            >
              ${manageHref ? html`
                <a
                  slot="actions"
                  class="btn-primary tier2-manage-link"
                  href=${manageHref}
                  target="_blank"
                  rel="noopener noreferrer"
                >在 HertzBeat 中添加监控 ${icons['external-link']}</a>
              ` : nothing}
            </app-empty-state>
          ` : !this.loading && this.list && this.list.items.length === 0 ? html`
            <app-empty-state
              title="没有匹配的监控任务"
              description="请调整分类、应用模板、状态或关键字筛选条件。"
              icon="search"
            >
              ${this.activeFilterCount > 0 ? html`
                <button slot="actions" type="button" class="btn" @click=${() => this.resetFilters()}>重置筛选</button>
              ` : nothing}
              ${this.page > 0 ? html`
                <button slot="actions" type="button" class="btn" @click=${() => this.goToPage(0)}>返回第 1 页</button>
              ` : nothing}
            </app-empty-state>
          ` : html`
            <div class="tier2-table-scroll" tabindex="0" role="region" aria-label="通用监控列表，可横向滚动">
              <app-data-table
                .columns=${this.columns()}
                .rows=${this.rows()}
                .loading=${this.loading}
                .dense=${true}
                emptyMessage="暂无通用监控任务"
              ></app-data-table>
            </div>
            ${this.list && total > 0 ? html`
              <div class="tier2-pagination">
                <span>
                  共 ${total} 条${this.list.truncated ? '（已截断）' : ''} · 第 ${this.page + 1} / ${totalPages} 页
                </span>
                <div class="tier2-pagination-controls">
                  <button
                    type="button"
                    class="btn btn-sm"
                    .disabled=${this.loading || this.page <= 0}
                    @click=${() => this.goToPage(this.page - 1)}
                  >上一页</button>
                  <button
                    type="button"
                    class="btn btn-sm"
                    .disabled=${this.loading || this.page + 1 >= totalPages}
                    @click=${() => this.goToPage(this.page + 1)}
                  >下一页</button>
                </div>
              </div>
            ` : nothing}
          `}
        </app-card>
      `}
    `;
  }
}
