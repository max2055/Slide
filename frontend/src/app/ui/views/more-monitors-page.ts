import { LitElement, html, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import { authFetch } from '../../../api/index.js';
import type { HertzBeatTier2MonitorItem, HertzBeatTier2MonitorList, HertzBeatTier2Summary } from '../../../api/generated/public-api.js';
import { icons } from '../../../icons.js';
import { sharedResourceToolbarCssText } from '../../styles/shared-resource-toolbar-styles.ts';
import '../components/app-badge.ts';
import '../components/app-card.js';
import '../components/app-data-table.js';
import type { Column as DataTableColumn } from '../components/app-data-table.js';
import '../components/app-empty-state.js';
import { EMPTY_HERTZBEAT_CAPABILITIES, fetchHertzBeatCapabilities, type HertzBeatCapabilitiesState } from '../components/hertzbeat-resource-helpers.js';
import { buildHertzBeatJumpPath, buildHertzBeatTargetJumpPath } from '../hertzbeat-jump-path.js';
import { hasTier2MonitorPermission, inferBasePath } from '../app-settings.ts';
import { readCachedPermissions } from '../permissions.ts';

export const TIER2_CATEGORY_LABELS: Readonly<Record<string, string>> = {
  service: '服务探活', cache: '缓存', webserver: 'Web 服务', mid: '中间件',
  cn: '云原生', program: '应用进程', custom: '自定义', other: '其他',
};

export const formatTier2CategoryLabel = (category: string): string => TIER2_CATEGORY_LABELS[category.trim().toLowerCase()] ?? category;

const TIER2_STATUS_BADGES: Record<string, { variant: 'ok' | 'danger' | 'muted' | 'warn'; label: string }> = {
  up: { variant: 'ok', label: '正常' }, down: { variant: 'danger', label: '异常' }, paused: { variant: 'muted', label: '已暂停' },
};

const TIER2_ERRORS: Record<string, string> = {
  HERTZBEAT_AUTH_FAILED: 'HertzBeat 鉴权失败，请在「系统设置 → HertzBeat 集成」核对凭据。',
  HERTZBEAT_CONFIG_UNAVAILABLE: '无法读取 HertzBeat 集成配置，请稍后重试。',
  HERTZBEAT_UPSTREAM_UNAVAILABLE: '无法连接 HertzBeat 服务或上游响应异常，请检查服务连通性后重试。',
  TIER1_APP_EXCLUDED: '该应用类型属于 Slide 深度纳管资源（Tier 1），请前往数据库、服务器或网络设备页面查看。',
};

function formatTier2Error(status: number, code?: string): string {
  if (status === 401) return '登录会话已失效，请重新登录后查看。';
  if (status === 403) return '当前账号缺少通用监控查看权限（需要 metric:view、config:view 或 admin:*）。';
  return (code && TIER2_ERRORS[code]) || `读取通用监控列表失败（HTTP ${status}），请稍后重试。`;
}

const DEFAULT_PAGE_SIZE = 20;
const COLUMNS: DataTableColumn[] = [
  { key: 'rowNumber', label: '序号', width: '3.5rem' }, { key: 'name', label: '监控任务' },
  { key: 'app', label: '应用模板' }, { key: 'category', label: '分类' },
  { key: 'instance', label: '监控目标（脱敏）' }, { key: 'status', label: '状态', width: '104px' },
  { key: 'updatedAt', label: '更新时间', width: '168px' }, { key: 'actions', label: '操作', width: '180px', textAlign: 'right' },
];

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

  private clearSearchTimer() { if (this.searchTimer !== null) { clearTimeout(this.searchTimer); this.searchTimer = null; } }
  private clearRenderedData(message: string) {
    this.requestSeq += 1; this.abortController?.abort(); this.abortController = null; this.clearSearchTimer();
    this.summary = null; this.list = null; this.capabilities = { ...EMPTY_HERTZBEAT_CAPABILITIES };
    this.loading = false; this.error = message;
  }

  private readonly sessionExpiredHandler = () => this.clearRenderedData('登录会话已失效，请重新登录后查看。');
  private readonly permissionsLoadedHandler = () => {
    if (!hasTier2MonitorPermission(readCachedPermissions())) {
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
    this.requestSeq += 1; this.abortController?.abort(); this.abortController = null; this.clearSearchTimer();
    window.removeEventListener('slide-permissions-loaded', this.permissionsLoadedHandler);
    window.removeEventListener('slide-session-expired', this.sessionExpiredHandler);
    super.disconnectedCallback();
  }
  override firstUpdated() { void this.loadAll(false); }
  async refreshReadData() { await this.loadAll(true); }

  private get activeFilterCount(): number {
    return [this.selectedCategory !== 'all', this.selectedApp !== 'all', this.selectedStatus !== 'all', Boolean(this.keyword.trim())].filter(Boolean).length;
  }

  private buildMonitorsUrl(): string {
    const params = new URLSearchParams({ page: String(this.page), pageSize: String(DEFAULT_PAGE_SIZE) });
    if (this.selectedCategory !== 'all') params.set('category', this.selectedCategory);
    if (this.selectedApp !== 'all') params.set('app', this.selectedApp);
    if (this.selectedStatus !== 'all') params.set('status', this.selectedStatus);
    if (this.keyword.trim()) params.set('keyword', this.keyword.trim().slice(0, 64));
    return `/api/monitoring/hertzbeat/tier2/monitors?${params}`;
  }

  async loadAll(background = false, allowPageFallback = true, includeSummary = true): Promise<void> {
    this.clearSearchTimer();
    const seq = ++this.requestSeq;
    this.abortController?.abort();
    const controller = new AbortController();
    this.abortController = controller;
    if (!includeSummary || !background || !this.list) this.loading = true;
    this.error = null;
    try {
      const listPromise = authFetch(this.buildMonitorsUrl(), { signal: controller.signal });
      const [summaryRes, listRes, caps] = includeSummary
        ? await Promise.all([authFetch('/api/monitoring/hertzbeat/tier2/summary', { signal: controller.signal }), listPromise, fetchHertzBeatCapabilities(controller.signal)])
        : [null, await listPromise, null];
      if (seq !== this.requestSeq || controller.signal.aborted) return;
      if (caps) this.capabilities = caps;
      if (summaryRes && !summaryRes.ok) {
        const body = await summaryRes.json().catch(() => null) as { error?: unknown } | null;
        this.summary = null; this.list = null;
        this.error = formatTier2Error(summaryRes.status, typeof body?.error === 'string' ? body.error : undefined);
        return;
      }
      if (!listRes.ok) {
        const body = await listRes.json().catch(() => null) as { error?: unknown } | null;
        this.list = null;
        this.error = formatTier2Error(listRes.status, typeof body?.error === 'string' ? body.error : undefined);
        return;
      }
      const summaryData = summaryRes ? await summaryRes.json().catch(() => null) as HertzBeatTier2Summary | null : this.summary;
      const listData = await listRes.json().catch(() => null) as HertzBeatTier2MonitorList | null;
      if (seq !== this.requestSeq || controller.signal.aborted) return;
      if ((includeSummary && (!summaryData || typeof summaryData.configured !== 'boolean')) || !listData || typeof listData.configured !== 'boolean') {
        if (includeSummary) this.summary = null;
        this.list = null; this.error = '通用监控接口返回格式无效，请稍后重试。';
        return;
      }
      if (includeSummary) this.summary = summaryData;
      if (allowPageFallback && this.page > 0 && listData.items.length === 0 && listData.total > 0) {
        this.page = Math.max(0, Math.ceil(listData.total / (listData.pageSize || DEFAULT_PAGE_SIZE)) - 1);
        await this.loadAll(false, false, false);
        return;
      }
      this.list = listData;
    } catch {
      if (seq !== this.requestSeq || controller.signal.aborted) return;
      if (includeSummary) this.summary = null;
      this.list = null; this.error = '无法连接 Slide 后端，请检查网络连接后重试。';
    } finally {
      if (seq === this.requestSeq) this.loading = false;
    }
  }

  private reloadList() { void this.loadAll(false, true, false); }

  private selectCategory(category: string) {
    if (this.selectedCategory === category) return;
    this.selectedCategory = category;
    if (category !== 'all' && this.selectedApp !== 'all') {
      const appEntry = this.summary?.apps.find(e => e.app === this.selectedApp);
      if (!appEntry || appEntry.category !== category) this.selectedApp = 'all';
    }
    this.page = 0; this.reloadList();
  }

  private onKeywordInput(value: string) {
    this.keyword = value; this.page = 0; this.clearSearchTimer();
    this.searchTimer = setTimeout(() => { this.searchTimer = null; this.reloadList(); }, 220);
  }

  private resetFilters() {
    this.clearSearchTimer();
    this.selectedCategory = 'all'; this.selectedApp = 'all'; this.selectedStatus = 'all'; this.keyword = ''; this.page = 0;
    this.reloadList();
  }

  private openDetail(monitorId: number) {
    window.dispatchEvent(new CustomEvent('slide-navigate', { detail: { tab: 'more-monitor-detail', monitorId, returnTo: '/more-monitors' } }));
  }

  private rows() {
    const basePath = inferBasePath(), uiOrigin = this.capabilities.uiOrigin;
    const offset = this.page * (this.list?.pageSize ?? DEFAULT_PAGE_SIZE);
    return (this.list?.items ?? []).map((item: HertzBeatTier2MonitorItem, index: number) => {
      const badge = TIER2_STATUS_BADGES[item.status] ?? { variant: 'warn' as const, label: '未知' };
      const jumpHref = uiOrigin ? buildHertzBeatJumpPath(item.id, uiOrigin, basePath) : null;
      return {
        rowNumber: offset + index + 1,
        name: html`<div class="tier2-name-cell">
          <button type="button" class="tier2-link-btn" @click=${() => this.openDetail(item.id)}>${item.name}</button>
          ${item.labels.length > 0 ? html`<div class="tier2-label-list">${item.labels.slice(0, 3).map(e => html`<span class="tier2-label-chip">${e.key}${e.value ? `=${e.value}` : ''}</span>`)}${item.labels.length > 3 ? html`<span class="tier2-label-chip">+${item.labels.length - 3}</span>` : nothing}</div>` : nothing}
        </div>`,
        app: html`<code class="tier2-code">${item.app}</code>`,
        category: formatTier2CategoryLabel(item.category),
        instance: item.instance ? html`<span class="tier2-instance" title=${item.instance}>${item.instance}</span>` : html`<span class="tier2-muted">—</span>`,
        status: html`<app-badge variant=${badge.variant}>${badge.label}</app-badge>`,
        updatedAt: item.updatedAt ? html`<span class="tier2-time">${item.updatedAt}</span>` : html`<span class="tier2-muted">未知</span>`,
        actions: html`<div class="tier2-row-actions">
          <button type="button" class="btn-ghost btn-sm" @click=${() => this.openDetail(item.id)}>详情</button>
          ${jumpHref ? html`<a class="btn-ghost btn-sm tier2-external-link" href=${jumpHref} target="_blank" rel="noopener noreferrer" title="在 HertzBeat 原生 UI 中查看图表或管理">HertzBeat ${icons['external-link']}</a>` : nothing}
        </div>`,
      };
    });
  }

  render() {
    const basePath = inferBasePath(), uiOrigin = this.capabilities.uiOrigin;
    const configured = this.summary?.configured ?? this.list?.configured ?? true;
    const manageHref = !this.error && configured && uiOrigin ? buildHertzBeatTargetJumpPath('monitors', uiOrigin, basePath) : null;
    const total = this.list?.total ?? 0, totalPages = total > 0 ? Math.ceil(total / (this.list?.pageSize ?? DEFAULT_PAGE_SIZE)) : 1;
    const categories = this.summary?.categories ?? [];
    const apps = (this.summary?.apps ?? []).filter(e => this.selectedCategory === 'all' || e.category === this.selectedCategory);
    return html`<style>
      ${sharedResourceToolbarCssText}
      more-monitors-page{display:block;min-width:0}
      more-monitors-page .tier2-manage-link,more-monitors-page .tier2-external-link{display:inline-flex;align-items:center;gap:var(--space-xs);text-decoration:none}
      more-monitors-page .tier2-manage-link svg,more-monitors-page .tier2-external-link svg{width:14px;height:14px;flex-shrink:0}
      more-monitors-page .tier2-banner{display:flex;align-items:center;justify-content:space-between;gap:var(--space-md);flex-wrap:wrap;padding:var(--space-sm) var(--space-lg);border-bottom:1px solid var(--border);font-size:var(--text-sm)}
      more-monitors-page .tier2-banner--warn{background:var(--warn-subtle);color:var(--warn)}
      more-monitors-page .tier2-table-wrap{padding:var(--space-lg)}
      more-monitors-page .tier2-table-scroll{width:100%;overflow-x:auto;border:1px solid var(--border);border-radius:var(--radius-sm)}
      more-monitors-page .tier2-name-cell{display:flex;flex-direction:column;gap:4px;min-width:140px}
      more-monitors-page .tier2-link-btn{border:0;padding:0;background:transparent;color:var(--accent-text);font:inherit;font-weight:600;text-align:left;cursor:pointer}
      more-monitors-page .tier2-link-btn:hover{text-decoration:underline}
      more-monitors-page .tier2-link-btn:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:var(--radius-sm)}
      more-monitors-page .tier2-label-list{display:flex;flex-wrap:wrap;gap:4px}
      more-monitors-page .tier2-label-chip{display:inline-block;max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:1px 6px;border-radius:var(--radius-sm);background:var(--bg-elevated);border:1px solid var(--border);color:var(--muted);font-size:11px}
      more-monitors-page .tier2-code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:var(--text-xs);padding:2px 6px;border-radius:var(--radius-sm);background:var(--panel-strong);color:var(--text-strong)}
      more-monitors-page .tier2-instance{display:inline-block;max-width:280px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:var(--text-xs);color:var(--text);vertical-align:bottom}
      more-monitors-page .tier2-time{font-variant-numeric:tabular-nums;white-space:nowrap;font-size:var(--text-xs);color:var(--muted)}
      more-monitors-page .tier2-muted{color:var(--muted)}
      more-monitors-page .tier2-row-actions{display:inline-flex;align-items:center;justify-content:flex-end;gap:var(--space-xs);white-space:nowrap}
      more-monitors-page .tier2-pagination{display:flex;align-items:center;gap:var(--space-sm);flex-wrap:wrap;margin:var(--space-md) 0 0;font-size:var(--text-sm);color:var(--text)}
      @media(max-width:640px){more-monitors-page .tier2-table-wrap{padding:var(--space-sm) var(--space-md)}}
    </style>
    <header class="resource-page-header"><h1>更多监控</h1></header>
    ${this.error ? html`<app-card><app-empty-state title="无法读取通用监控" description=${this.error} icon="alert-circle"><button slot="actions" type="button" class="btn-primary" @click=${() => void this.loadAll(false)}>重试</button></app-empty-state></app-card>`
      : !this.loading && !configured ? html`<app-card><app-empty-state title="HertzBeat 监控集成未启用" description="请先在「系统设置 → HertzBeat 集成」配置并启用 HertzBeat，启用后即可只读浏览 200+ 种通用监控任务。" icon="monitor"><button slot="actions" type="button" class="btn-primary" @click=${() => window.dispatchEvent(new CustomEvent('slide-navigate', { detail: { tab: 'settings' } }))}>前往系统设置</button></app-empty-state></app-card>`
      : html`<app-card .compact=${true}>
        <div class="resource-toolbar">
          <div class="resource-search"><span class="search-icon">${icons.search}</span><input class="resource-search-input" type="search" aria-label="搜索通用监控任务" placeholder="搜索名称、应用模板、分类、目标或标签…" maxlength="64" .value=${this.keyword} @input=${(e: Event) => this.onKeywordInput((e.target as HTMLInputElement).value)} @keydown=${(e: KeyboardEvent) => { if (e.key === 'Enter') { this.clearSearchTimer(); this.page = 0; this.reloadList(); } }} /></div>
          <select class="resource-filter" aria-label="按监控分类筛选" .value=${this.selectedCategory} @change=${(e: Event) => this.selectCategory((e.target as HTMLSelectElement).value)}>
            <option value="all" ?selected=${this.selectedCategory === 'all'}>分类</option>
            ${categories.map(e => html`<option value=${e.category} ?selected=${this.selectedCategory === e.category}>${formatTier2CategoryLabel(e.category)} (${e.total})</option>`)}
          </select>
          <select class="resource-filter" aria-label="按应用模板筛选" .value=${this.selectedApp} @change=${(e: Event) => { this.selectedApp = (e.target as HTMLSelectElement).value; this.page = 0; this.reloadList(); }}>
            <option value="all" ?selected=${this.selectedApp === 'all'}>应用模板</option>
            ${apps.map(e => html`<option value=${e.app} ?selected=${this.selectedApp === e.app}>${e.app} (${e.total})</option>`)}
          </select>
          <select class="resource-filter" aria-label="按状态筛选" .value=${this.selectedStatus} @change=${(e: Event) => { this.selectedStatus = (e.target as HTMLSelectElement).value as 'all' | 'up' | 'down' | 'paused'; this.page = 0; this.reloadList(); }}>
            <option value="all" ?selected=${this.selectedStatus === 'all'}>状态</option><option value="up" ?selected=${this.selectedStatus === 'up'}>正常</option><option value="down" ?selected=${this.selectedStatus === 'down'}>异常</option><option value="paused" ?selected=${this.selectedStatus === 'paused'}>已暂停</option>
          </select>
          <div class="toolbar-actions">
            ${this.activeFilterCount > 0 ? html`<button type="button" class="btn-ghost resource-filter-reset" @click=${() => this.resetFilters()}>重置筛选</button>` : nothing}
            <button type="button" class="btn btn-refresh resource-action resource-action--refresh" aria-busy=${String(this.loading)} .disabled=${this.loading} @click=${() => void this.loadAll(true)}>刷新</button>
          </div>
        </div>
        ${this.list?.truncated ? html`<div class="tier2-banner tier2-banner--warn" role="status"><span>当前扫描已达 2,000 条单次上限，展示结果可能不完整。请选择具体「应用模板」筛选以查看全量分页结果。</span></div>` : nothing}
        ${!this.loading && this.summary && this.summary.total === 0
          ? html`<app-empty-state title="暂无通用监控任务" description="HertzBeat 中目前没有非数据库 / 服务器 / 网络设备的监控任务。可前往 HertzBeat 添加 Website、Redis、Nginx、Kafka、JVM 等任意模板，刷新本页即刻可见。" icon="monitor">${manageHref ? html`<a slot="actions" class="btn-primary tier2-manage-link" href=${manageHref} target="_blank" rel="noopener noreferrer">在 HertzBeat 中添加监控 ${icons['external-link']}</a>` : nothing}</app-empty-state>`
          : !this.loading && this.list && this.list.items.length === 0
            ? html`<app-empty-state title="没有匹配的监控任务" description="请调整分类、应用模板、状态或关键字筛选条件。" icon="search">${this.activeFilterCount > 0 ? html`<button slot="actions" type="button" class="btn" @click=${() => this.resetFilters()}>重置筛选</button>` : nothing}${this.page > 0 ? html`<button slot="actions" type="button" class="btn" @click=${() => { this.page = 0; this.reloadList(); }}>返回第 1 页</button>` : nothing}</app-empty-state>`
            : html`<div class="tier2-table-wrap">
              <div class="tier2-table-scroll" tabindex="0" role="region" aria-label="通用监控列表，可横向滚动">
                <app-data-table .columns=${COLUMNS} .rows=${this.rows()} .loading=${this.loading} .striped=${false} .dense=${true} emptyMessage="暂无通用监控任务"></app-data-table>
              </div>
              ${this.list && total > 0 ? html`<div class="tier2-pagination">
                <span>共 ${total} 条${this.list.truncated ? '（已截断）' : ''}</span>
                <button type="button" class="btn" .disabled=${this.loading || this.page <= 0} @click=${() => { this.page -= 1; this.reloadList(); }}>上一页</button>
                <span>第 ${this.page + 1} / ${totalPages} 页</span>
                <button type="button" class="btn" .disabled=${this.loading || this.page + 1 >= totalPages} @click=${() => { this.page += 1; this.reloadList(); }}>下一页</button>
              </div>` : nothing}
            </div>`}
      </app-card>`}`;
  }
}
