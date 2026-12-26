import { restoredListState } from './resource-detail-context.js';
import { LitElement, html, nothing, type PropertyValues } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.js';
import type { Column } from './app-data-table.js';
import { nativeMonitoringStates, type ResourceType } from '../views/dashboard-model.js';
import { monitoringBatchSize, monitoringFilterOptions, monitoringPresentation, readMonitoringSummaries, type MonitoringFilter, type MonitoringSummary } from './resource-monitoring-status.js';
import { evidenceTime } from '../views/health-score-state.js';
import { readHertzBeatListMetrics, type ListMetricCells, type ListMetricKey } from './hertzbeat-list-metrics.js';
import './app-data-table.js';
import './app-dialog.js';
import './app-empty-state.js';
import './app-badge.js';

export interface ResourceEntry { id: number; type?: string | null; version?: string | null; model?: string | null; searchValues?: unknown[]; [key: string]: unknown }
const unknown = (v: unknown) => (v == null || v === '' ? '未知' : String(v));
const statusSearchLabels = [...Object.values(monitoringFilterOptions), ...Object.values(nativeMonitoringStates).map((s) => s.label), '任务已暂停', '采集已暂停', '有活动告警']
  .filter((l) => l !== '正在读取' && l !== 'loading').map((l) => l.toLowerCase());

@customElement('resource-metrics-table')
export class ResourceMetricsTable extends LitElement {
  @property() resourceType = 'instance';
  @property({ attribute: false }) entries: ResourceEntry[] = [];
  @property({ attribute: false }) columns: Column[] = [];
  @property() search = '';
  @property() statusFilter: MonitoringFilter = 'all';
  @property({ type: Number }) refreshVersion = 0;
  @state() private monitoring = new Map<number, MonitoringSummary | null>();
  @state() private page = 1;
  @state() private listMetrics = new Map<number, ListMetricCells>();
  @state() private pending = false;
  @state() private hasHorizontalOverflow = false;
  @state() private sizeHelpOpen = false;
  private previousSearch = '';
  private reportedResultCount: number | undefined;
  private listMetricRequest?: AbortController;
  private generation = 0;
  private identity = '';
  private pageSize = 20;
  private positionRestored = false;
  private restoredType = '';
  private fullValue: HTMLElement | null = null;
  private fullValueSource: HTMLElement | null = null;

  private readonly overflowObserver = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => {
    const scroll = this.renderRoot.querySelector<HTMLElement>('.scroll');
    this.hasHorizontalOverflow = !!scroll?.clientWidth && scroll.scrollWidth > scroll.clientWidth;
  });

  async focusEditAction(id: number) {
    await this.updateComplete;
    await Promise.all([...this.renderRoot.querySelectorAll<LitElement>('.desktop-resources app-data-table')].map((t) => t.updateComplete));
    this.renderRoot.querySelector<HTMLButtonElement>(`.desktop-resources [data-resource-edit-id="${id}"]`)?.focus();
  }

  private listScroller() {
    let el: Element | null = this;
    while (el) {
      const scroller = el.closest('main.content');
      if (scroller) return scroller;
      const root = el.getRootNode();
      el = root instanceof ShadowRoot ? root.host : null;
    }
    return document.scrollingElement;
  }

  capturePosition() {
    const scroll = this.renderRoot.querySelector<HTMLElement>('.scroll');
    return { page: this.page, left: scroll?.scrollLeft ?? 0, top: this.listScroller()?.scrollTop ?? 0 };
  }

  private async restorePosition() {
    const saved = restoredListState(this.resourceType);
    if (!saved || this.positionRestored || this.hidden || !this.entries.length || (this.searchesStatus && this.pending)) return;
    await this.updateComplete;
    await this.renderRoot.querySelector<LitElement>('app-data-table')?.updateComplete;
    const target = this.renderRoot.querySelector<HTMLButtonElement>(`[data-resource-detail-id="${saved.id}"]`);
    if (!this.isConnected || this.positionRestored || this.hidden || restoredListState(this.resourceType)?.id !== saved.id) return;
    const scroll = this.renderRoot.querySelector<HTMLElement>('.scroll');
    const overflow = !!scroll?.clientWidth && scroll.scrollWidth > scroll.clientWidth;
    if (overflow !== this.hasHorizontalOverflow) {
      this.hasHorizontalOverflow = overflow;
      await this.updateComplete;
      if (!this.isConnected || this.positionRestored || this.hidden || restoredListState(this.resourceType)?.id !== saved.id) return;
    }
    this.positionRestored = true;
    const restoredScroll = this.renderRoot.querySelector<HTMLElement>('.scroll');
    if (restoredScroll) restoredScroll.scrollLeft = saved.position.left;
    const scroller = this.listScroller();
    if (scroller) scroller.scrollTop = saved.position.top;
    target?.focus({ preventScroll: true });
  }

  private readonly accessChanged = () => {
    this.generation++; this.listMetricRequest?.abort(); this.listMetrics = new Map();
    this.monitoring = new Map(this.entries.map((e) => [e.id, null]));
    this.setPending(false);
  };

  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener('slide-permissions-loaded', this.accessChanged);
    window.addEventListener('slide-session-expired', this.accessChanged);
    window.addEventListener('keydown', this.fullValueKeydown);
    window.addEventListener('resize', this.positionFullValue);
    window.addEventListener('scroll', this.positionFullValue, true);
    this.requestUpdate();
  }

  override disconnectedCallback() {
    this.overflowObserver?.disconnect(); this.generation++; this.setPending(false); this.listMetricRequest?.abort();
    window.removeEventListener('slide-permissions-loaded', this.accessChanged);
    window.removeEventListener('slide-session-expired', this.accessChanged);
    window.removeEventListener('keydown', this.fullValueKeydown);
    window.removeEventListener('resize', this.positionFullValue);
    window.removeEventListener('scroll', this.positionFullValue, true);
    this.closeFullValue();
    super.disconnectedCallback();
  }

  private restorePreferences() {
    if (this.restoredType === this.resourceType) return;
    const returned = restoredListState(this.resourceType);
    if (returned && !this.entries.length) return;
    this.restoredType = this.resourceType;
    if (returned) { this.page = returned.position.page; this.previousSearch = this.search; }
    try {
      const saved = JSON.parse(sessionStorage.getItem(`resource-list:${this.resourceType}`) ?? 'null');
      if (saved && !returned) this.page = Math.max(1, Number(saved.page) || 1);
    } catch {}
  }

  override updated(changed: PropertyValues) {
    if (!this.isConnected) return;
    const scroll = this.renderRoot.querySelector('.scroll'), table = scroll?.querySelector('app-data-table');
    if (scroll && table) { this.overflowObserver?.observe(scroll); this.overflowObserver?.observe(table); }
    this.restorePreferences();
    if (this.restoredType === this.resourceType) { try { sessionStorage.setItem(`resource-list:${this.resourceType}`, JSON.stringify({ page: this.page })); } catch {} }
    const identity = `${this.resourceType}:${this.entries.map((e) => [e.id, e.type, e.version, e.model].join(':')).join(',')}`;
    const entriesChanged = identity !== this.identity, searchChanged = this.search !== this.previousSearch;
    this.previousSearch = this.search;
    const filterChanged = changed.has('statusFilter') && changed.get('statusFilter') !== undefined;
    if (searchChanged || filterChanged) this.page = 1;
    if (entriesChanged) { this.identity = identity; this.monitoring = new Map(); }
    if (entriesChanged || changed.has('refreshVersion')) this.listMetrics = new Map();
    if (entriesChanged || searchChanged || filterChanged || changed.has('refreshVersion')) void this.load(changed.has('refreshVersion'));
    void this.restorePosition();
    const count = this.filtered.length;
    if (count !== this.reportedResultCount) {
      this.reportedResultCount = count;
      this.dispatchEvent(new CustomEvent<number>('resource-results-changed', { detail: count, bubbles: true, composed: true }));
    }
  }

  private value(text: unknown, full = unknown(text)) {
    return html`<span class="cell-value" tabindex="0" title=${full} aria-label=${full}><span class="truncated">${unknown(text)}</span><span class="full-value" aria-hidden="true">${full}</span></span>`;
  }

  private closeFullValue = () => { this.fullValue?.hidePopover(); this.fullValue = this.fullValueSource = null; };
  private showFullValue(event: Event) {
    const source = (event.target as Element).closest<HTMLElement>('.cell-value, .resource-name');
    const focused = this.shadowRoot?.activeElement?.closest('.cell-value, .resource-name');
    if (event.type === 'mouseover' && focused && focused !== source) return;
    const value = source?.querySelector<HTMLElement>('.full-value');
    if (!source || !value || this.fullValue === value) return;
    this.closeFullValue();
    value.popover = 'manual'; value.showPopover();
    this.fullValue = value; this.fullValueSource = source;
    this.positionFullValue();
  }
  private positionFullValue = () => {
    const value = this.fullValue, source = this.fullValueSource;
    if (!value || !source) return;
    if (!source.isConnected) { this.closeFullValue(); return; }
    const anchor = source.getBoundingClientRect();
    if (anchor.bottom <= 0 || anchor.top >= innerHeight) { this.closeFullValue(); return; }
    const gap = parseFloat(getComputedStyle(value).paddingTop), bounds = value.getBoundingClientRect();
    value.style.left = `${Math.max(gap, Math.min(anchor.left, innerWidth - bounds.width - gap))}px`;
    value.style.top = `${anchor.bottom + bounds.height <= innerHeight - gap ? anchor.bottom : Math.max(gap, anchor.top - bounds.height)}px`;
  };
  private leaveFullValue(event: FocusEvent | MouseEvent) {
    const source = this.fullValueSource;
    if (!source || source.contains(event.relatedTarget as Node | null)) return;
    if (event.type === 'mouseout' && source.contains(this.shadowRoot?.activeElement ?? null)) return;
    this.closeFullValue();
  }
  private fullValueKeydown = (e: KeyboardEvent) => { if (e.key === 'Escape' && this.fullValue) { e.preventDefault(); e.stopPropagation(); this.closeFullValue(); } };

  private monitoringStatus(entry: ResourceEntry) { return monitoringPresentation(this.monitoring.get(entry.id)); }
  private monitoringCells(entry: ResourceEntry) {
    const s = this.monitoringStatus(entry);
    const full = [s.label, s.reason].filter((v, i, a) => v && a.indexOf(v) === i).join('；');
    const time = s.sampleAt ? evidenceTime(s.sampleAt) : s.group === 'loading' ? '正在读取' : s.sampleState === 'empty' ? '暂无样本' : '样本时间未知';
    return {
      monitoring: html`<span class="cell-value" tabindex="0" title=${full} aria-label=${full}><span class="truncated"><app-badge variant=${s.variant}>${s.label}</app-badge></span><span class="full-value" aria-hidden="true">${full}</span></span>`,
      latest_sample: s.sampleAt ? html`<time datetime=${s.sampleAt}>${this.value(s.sampleState === 'stale' ? `已过期 · ${time}` : time)}</time>` : this.value(time),
    };
  }

  private get terms() { return this.search.trim().toLowerCase().split(/\s+/).filter(Boolean); }
  private isStatusTerm = (term: string) => statusSearchLabels.some((l) => l.includes(term));
  private get usesHertzBeatVersion() { return this.resourceType === 'instance' || this.resourceType === 'server'; }
  private matchesEntry(entry: ResourceEntry, term: string) {
    const versionTerm = this.usesHertzBeatVersion ? (this.listMetrics.get(entry.id)?.version?.text ?? '') : unknown(entry.version);
    return [unknown(entry.type), versionTerm, ...(this.resourceType === 'network_device' ? [unknown(entry.model)] : []), ...(entry.searchValues ?? [])]
      .some((v) => String(v ?? '').toLowerCase().includes(term));
  }
  private get searchesStatus() { return this.statusFilter !== 'all' || this.terms.some(this.isStatusTerm); }
  private get candidates() { return this.entries.filter((e) => this.terms.every((t) => this.matchesEntry(e, t) || this.isStatusTerm(t))); }
  private get filtered() {
    return this.candidates.filter((e) => {
      const m = this.monitoringStatus(e);
      return (this.statusFilter === 'all' || m.group === this.statusFilter) && this.terms.every((t) => this.matchesEntry(e, t) || m.label.toLowerCase().includes(t));
    });
  }
  private get visible() { const f = this.filtered, p = Math.min(this.page, Math.max(1, Math.ceil(f.length / this.pageSize))); return f.slice((p - 1) * this.pageSize, p * this.pageSize); }
  private get metricColumns(): { key: ListMetricKey; label: string; help?: string; width?: string }[] {
    if (this.resourceType === 'instance') return [{ key: 'database_size', label: '数据库大小', help: '支持范围与统计口径', width: '9.5rem' }, { key: 'uptime', label: '运行时长', width: '10rem' }];
    if (this.resourceType === 'server') return [{ key: 'disk', label: '磁盘（挂载点）', width: '10.5rem' }, { key: 'network', label: '网络累计流量（逐接口）', width: '12rem' }];
    return [{ key: 'interfaces', label: '接口摘要', width: '11rem' }];
  }

  private async loadMonitoring(targets: ResourceEntry[], type: ResourceType, generation: number, force: boolean) {
    const ids = targets.filter((e) => force || !this.monitoring.has(e.id)).map((e) => e.id);
    for (let i = 0; i < ids.length && generation === this.generation; i += monitoringBatchSize) {
      const batch = ids.slice(i, i + monitoringBatchSize), rows = await readMonitoringSummaries(type, batch).catch(() => null);
      if (generation !== this.generation || type !== this.resourceType) return;
      this.monitoring = new Map([...this.monitoring, ...batch.map((id) => [id, rows?.get(id) ?? null] as const)]);
    }
  }

  private async loadListMetrics(type: ResourceType, generation: number, request: AbortController) {
    const keys: ListMetricKey[] = [...(this.usesHertzBeatVersion ? ['version' as const] : []), ...this.metricColumns.map((c) => c.key)];
    if (!keys.length || request.signal.aborted) return;
    const queue = this.visible.filter((e) => this.monitoring.get(e.id)?.source === 'hertzbeat' && keys.some((k) => !this.listMetrics.get(e.id)?.[k]));
    let cursor = 0;
    const worker = async () => {
      while (cursor < queue.length && !request.signal.aborted) {
        const { id } = queue[cursor++], prev = this.listMetrics.get(id), missing = keys.filter((k) => !prev?.[k]);
        const cells = await readHertzBeatListMetrics(type, id, missing, AbortSignal.any([request.signal, AbortSignal.timeout(18_000)])).catch(() =>
          Object.fromEntries(missing.map((k) => [k, { text: k === 'version' ? '' : '读取失败' }])));
        if (generation !== this.generation || request.signal.aborted) return;
        this.listMetrics = new Map(this.listMetrics).set(id, { ...prev, ...cells });
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
  }

  async load(force = false) {
    const generation = ++this.generation, type = this.resourceType as ResourceType, targets = this.searchesStatus ? this.candidates : this.visible;
    if (!this.searchesStatus) this.clampPage();
    this.listMetricRequest?.abort();
    if (force) this.listMetrics = new Map();
    const request = new AbortController();
    this.listMetricRequest = request;
    this.setPending(targets.some((e) => force || !this.monitoring.has(e.id)));
    await this.loadMonitoring(targets, type, generation, force);
    if (generation !== this.generation) return;
    if (this.searchesStatus) this.clampPage();
    this.setPending(false);
    await this.loadListMetrics(type, generation, request);
  }

  private clampPage() { this.page = Math.min(this.page, Math.max(1, Math.ceil(this.filtered.length / this.pageSize))); }
  private setPending(v: boolean) { this.pending = v; this.dispatchEvent(new CustomEvent('resource-metrics-loading', { detail: v, bubbles: true, composed: true })); }

  private versionCell(entry: ResourceEntry) {
    if (!this.usesHertzBeatVersion) return this.value(entry.version);
    const m = this.listMetrics.get(entry.id)?.version;
    return m?.sample && m.text ? this.value(m.text, m.title ?? m.text) : '';
  }

  private listMetric(entry: ResourceEntry, key: ListMetricKey) {
    const mon = this.monitoring.get(entry.id), m = this.listMetrics.get(entry.id)?.[key];
    if (!m?.sample) return this.value(m?.text ?? (mon === undefined || mon?.source === 'hertzbeat' ? '正在读取' : mon?.source === 'none' ? '未监控' : '监控状态待确认'));
    const full = m.title ?? m.text;
    return html`<span class="cell-value"><button class="btn-ghost truncated" aria-description=${full} @click=${() => this.dispatchEvent(new CustomEvent('resource-metric-open', { detail: { id: entry.id }, bubbles: true, composed: true }))}>${m.text}</button><span class="full-value" aria-hidden="true">${full}</span></span>`;
  }

  render() {
    const metricColumns = this.metricColumns, base = this.columns.filter((c) => !['health', 'collection', 'last_collection'].includes(c.key));
    const baseKeys = new Set(['row_number', ...base.map((c) => c.key), 'monitoring', 'latest_sample']);
    const columns = [
      { key: 'row_number', label: '序号', width: '3.5rem' }, ...base.filter((c) => c.key !== 'actions'),
      { key: 'monitoring', label: '监控状态', width: '10rem' }, { key: 'latest_sample', label: '最近有效样本', width: '11rem' },
      ...metricColumns.filter((c) => !baseKeys.has(c.key)), ...base.filter((c) => c.key === 'actions'),
    ];
    const minWidthRem = columns.reduce((sum, col) => sum + (col.width?.trim().match(/^(\d+(?:\.\d+)?)rem$/u) ? Number(col.width.trim().slice(0, -3)) : 11), 0);
    const curPage = Math.min(this.page, Math.max(1, Math.ceil(this.filtered.length / this.pageSize))), offset = (curPage - 1) * this.pageSize;
    const rows = this.visible.map((e, i) => ({
      ...e, row_number: offset + i + 1, type: unknown(e.type), version: this.versionCell(e), model: this.value(e.model), address: this.value(e.address),
      ...this.monitoringCells(e), ...Object.fromEntries(metricColumns.map((c) => [c.key, this.listMetric(e, c.key)])),
    }));
    return html`<style>${sharedBtnStyles}
      :host { display:block; box-sizing:border-box; min-width:0; max-width:100%; padding:var(--space-lg); color:var(--text); }
      .pages { display:flex; gap:var(--space-sm); flex-wrap:wrap; align-items:center; margin:var(--space-md) 0 0; }
      .scroll { max-width:100%; overflow:auto; border:1px solid var(--border); border-radius:var(--radius-sm); }
      app-data-table .data-table { table-layout:fixed; }
      app-data-table .data-table th, app-data-table .data-table td { box-sizing:border-box; white-space:nowrap; vertical-align:middle; }
      .actions { display:flex; gap:var(--space-xs); flex-wrap:nowrap; align-items:center; } .actions > button { white-space:nowrap; flex-shrink:0; }
      .instance-actions { gap:var(--space-sm); } .instance-actions > .danger { margin-inline-start:var(--space-xs); }
      .resource-name-cell { display:flex; align-items:center; gap:var(--space-xs); flex-wrap:nowrap; min-width:0; max-width:100%; }
      .resource-name-cell > .resource-name { flex:0 1 auto; min-width:0; } .resource-name-cell > app-badge { flex-shrink:0; }
      .cell-value, .resource-name { display:block; position:relative; min-width:0; max-width:100%; }
      .truncated, .resource-name > button { display:block; max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; box-sizing:border-box; }
      .resource-name > button { font-weight:600; }
      .full-value { display:none; position:fixed; inset:auto; margin:0; width:max-content; box-sizing:border-box; max-width:min(26rem,calc(100vw - 2 * var(--space-md))); max-height:calc(100dvh - 2 * var(--space-md)); overflow:auto; white-space:normal; overflow-wrap:anywhere; padding:var(--space-sm); background:var(--bg-elevated); color:var(--text-strong); border:1px solid var(--border); border-radius:var(--radius-sm); box-shadow:var(--shadow-md); font-size:var(--text-sm); }
      .full-value:popover-open { display:block; } small { display:block; color:var(--muted); }
      :focus-visible, .scroll app-data-table .column-help:focus-visible { outline:2px solid var(--text-strong); outline-offset:2px; }
      @media(max-width:640px) { :host { padding:var(--space-sm) var(--space-md); } .actions > button { min-height:44px; box-sizing:border-box; } }
    </style>
    ${this.resourceType === 'instance' ? html`<app-dialog .open=${this.sizeHelpOpen} size="lg" title="数据库大小：支持范围与统计口径" @app-dialog-close=${() => { this.sizeHelpOpen = false; }}>
      <p>按监控任务汇总，使用 1024 进制单位。各数据库引擎的统计范围如下。</p>
      <ul><li>MySQL 统计采集账号可见的非系统库表与索引的估算空间。</li><li>PostgreSQL 显示监控任务连接的当前数据库大小。</li><li>Oracle 和达梦显示永久数据文件的已分配容量，包含系统表空间。</li></ul>
      <p>可在资源详情查看表空间与对象容量明细。</p>
      <div slot="footer"><button class="btn" @click=${() => { this.sizeHelpOpen = false; }}>关闭</button></div>
    </app-dialog>` : nothing}
    ${this.pending && this.searchesStatus ? html`<p role="status">正在读取匹配资源的监控状态…</p>` : nothing}
    <div class="desktop-resources"><div class="scroll" @scroll=${this.positionFullValue} @focusin=${this.showFullValue} @focusout=${this.leaveFullValue} @mouseover=${this.showFullValue} @mouseout=${this.leaveFullValue} role="region" tabindex="0" aria-label=${this.hasHorizontalOverflow ? '资源表格，可横向滚动' : '资源表格'}><app-data-table style=${`min-width:${minWidthRem}rem`} @app-table-column-help=${() => { this.sizeHelpOpen = true; }} .striped=${false} .dense=${true} .columns=${columns} .rows=${rows} emptyMessage="没有符合条件的资源"></app-data-table></div></div>
    <div class="pages"><span>筛选结果 ${this.filtered.length} / ${this.entries.length}</span><button class="btn" .disabled=${this.page <= 1} @click=${() => { this.page--; void this.load(); }}>上一页</button><span>第 ${curPage} 页</span><button class="btn" .disabled=${this.page * this.pageSize >= this.filtered.length} @click=${() => { this.page++; void this.load(); }}>下一页</button></div>`;
  }
}
