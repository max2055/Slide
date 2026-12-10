import { restoredListState } from './resource-detail-context.js';
import { LitElement, html, nothing, type PropertyValues } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { authFetch } from '../../../api/index.js';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.js';
import { collectionLabels, collectionState, metricSummary, diskSummary, databaseSizeMetric, databaseSizeSummary, type MetricRow } from './resource-metric-summary.js';
import { MetricRequestError, readCollectionStatus, statusLabel } from './metric-api.js';
import type { SemanticResult } from './semantic-metrics.js';
import type { Column } from './app-data-table.js';
import { nativeMonitoringStates, type OverviewItem, type ResourceType } from '../views/dashboard-model.js';
import {
  monitoringBatchSize, monitoringFilterOptions, monitoringPresentation, readMonitoringSummaries,
  type MonitoringFilter, type MonitoringSummary,
} from './resource-monitoring-status.js';
import { evidenceTime } from '../views/health-score-state.js';
import { readHertzBeatListMetrics, type ListMetricCells, type ListMetricKey } from './hertzbeat-list-metrics.js';
import './app-data-table.js';
import './app-dialog.js';
import './app-empty-state.js';
import './app-badge.js';
import './template-governance.js';
import { bulkSelection, type BulkResource } from './metric-bulk-selection.js';
export interface ResourceEntry { id: number; type?: string | null; version?: string | null; model?: string | null; searchValues?: unknown[]; [key: string]: unknown }
const unknown = (value: unknown) => value == null || value === '' ? '未知' : String(value);
const statusSearchLabels = [
  ...Object.values(monitoringFilterOptions), ...Object.values(nativeMonitoringStates).map(state => state.label), '任务已暂停', '采集已暂停', '有活动告警',
  ...Object.values(collectionLabels), ...Object.keys(collectionLabels),
].filter(label => label !== '正在读取' && label !== 'loading').map(label => label.toLowerCase());
@customElement('resource-metrics-table')
export class ResourceMetricsTable extends LitElement {
  @property() resourceType = 'instance';
  @property({ attribute: false }) entries: ResourceEntry[] = [];
  @property({ attribute: false }) columns: Column[] = [];
  @property({ attribute: false }) slideMonitoring = true;
  @property() search = '';
  @property() statusFilter: MonitoringFilter = 'all';
  @property({ type: Number }) refreshVersion = 0;
  openColumnSettings() { this.columnsOpen = true; }
  async focusEditAction(id: number) {
    await this.updateComplete;
    const layout = '.desktop-resources';
    await Promise.all([...this.renderRoot.querySelectorAll<LitElement>(`${layout} app-data-table`)].map(table => table.updateComplete));
    this.renderRoot.querySelector<HTMLButtonElement>(`${layout} [data-resource-edit-id="${id}"]`)?.focus();
  }
  @state() private columnsOpen = false;
  @state() private observations = new Map<number, OverviewItem>();
  @state() private observationsLoading = true;
  @state() private monitoring = new Map<number, MonitoringSummary | null>();
  private observationGeneration = 0;
  private observationsRead?: Promise<void>;
  private previousSearch = '';
  private reportedResultCount: number | undefined;
  @state() private page = 1;
  @state() private rows = new Map<number, MetricRow>();
  @state() private listMetrics = new Map<number, ListMetricCells>();
  private listMetricRequest?: AbortController;
  @state() private bulkResources: BulkResource[] | null = null;
  @state() private pending = false;
  private generation = 0;
  @state() private collectionPending = new Set<number>();
  private identity = '';
  private pageSize = 20;
  private readonly selectionChanged = () => this.requestUpdate();
  private bulkResource(entry: ResourceEntry): BulkResource {
    return { type: this.resourceType as BulkResource['type'], id: entry.id,
      label: String(entry.searchValues?.find(value => typeof value === 'string' && value.length) ?? `${this.resourceType} #${entry.id}`) };
  }
  @state() private hasHorizontalOverflow = false;
  private readonly overflowObserver = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => {
    const scroll = this.renderRoot.querySelector<HTMLElement>('.scroll');
    this.hasHorizontalOverflow = !!scroll?.clientWidth && scroll.scrollWidth > scroll.clientWidth;
  });
  private listScroller() {
    let element: Element | null = this;
    while (element) {
      const scroller = element.closest('main.content');
      if (scroller) return scroller;
      const root = element.getRootNode();
      element = root instanceof ShadowRoot ? root.host : null;
    }
    return document.scrollingElement;
  }
  capturePosition() {
    const scroll = this.renderRoot.querySelector<HTMLElement>('.scroll');
    return { page: this.page, left: scroll?.scrollLeft ?? 0, top: this.listScroller()?.scrollTop ?? 0 };
  }
  private positionRestored = false;
  private async restorePosition() {
    const saved = restoredListState(this.resourceType);
    if (!saved || this.positionRestored || this.hidden || !this.entries.length || this.searchesStatus && this.pending) return;
    await this.updateComplete;
    await this.renderRoot.querySelector<LitElement>('app-data-table')?.updateComplete;
    const target = this.renderRoot.querySelector<HTMLButtonElement>(`[data-resource-detail-id="${saved.id}"]`);
    if (!this.isConnected || this.positionRestored || this.hidden || restoredListState(this.resourceType)?.id !== saved.id) return;
    this.positionRestored = true;
    const scroll = this.renderRoot.querySelector<HTMLElement>('.scroll');
    if (scroll) scroll.scrollLeft = saved.position.left;
    const scroller = this.listScroller();
    if (scroller) scroller.scrollTop = saved.position.top;
    target?.focus({ preventScroll: true });
  }
  private restoredType = '';
  private readonly accessChanged = () => {
    this.generation++; this.observationGeneration++; this.observations = new Map(); this.observationsLoading = false; this.observationsRead = undefined;
    this.listMetricRequest?.abort(); this.listMetrics = new Map();
    this.monitoring = new Map(this.entries.map(entry => [entry.id, null]));
    this.rows = new Map(this.entries.map(entry => [entry.id, { state: 'forbidden' as const }]));
    this.collectionPending = new Set();
    this.setPending(false);
  };
  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener('slide-permissions-loaded', this.accessChanged);
    window.addEventListener('slide-session-expired', this.accessChanged);
    window.addEventListener('slide-bulk-selection-changed', this.selectionChanged);
    window.addEventListener('keydown', this.fullValueKeydown);
    window.addEventListener('resize', this.positionFullValue);
    window.addEventListener('scroll', this.positionFullValue, true);
    this.requestUpdate();
  }
  private restorePreferences() {
    if (this.restoredType === this.resourceType) return;
    const returned = restoredListState(this.resourceType);
    if (returned && !this.entries.length) return;
    this.restoredType = this.resourceType;
    if (returned) {
      this.page = returned.position.page;
      this.previousSearch = this.search;
    }
    try {
      const saved = JSON.parse(sessionStorage.getItem(`resource-list:${this.resourceType}`) ?? 'null');
      if (saved) { if(!returned)this.page = Math.max(1, Number(saved.page) || 1); this.hiddenColumns = Array.isArray(saved.hiddenColumns) && saved.densityVersion === 2 ? saved.hiddenColumns : this.defaultHiddenColumns; }
    } catch { /* Storage may be unavailable; navigation still works. */ }
  }
  private get defaultHiddenColumns() { return ['type', 'site', 'binding', 'database_size', 'uptime', 'disk', 'network', 'interfaces']; }
  @state() private hiddenColumns: string[] = this.defaultHiddenColumns;
  override updated(changed: PropertyValues) {
    if (!this.isConnected) return;
    const scroll = this.renderRoot.querySelector('.scroll');
    const table = scroll?.querySelector('app-data-table');
    if (scroll && table) {
      this.overflowObserver?.observe(scroll);
      this.overflowObserver?.observe(table);
    }
    this.restorePreferences();
    if (this.restoredType === this.resourceType) {
      try { sessionStorage.setItem(`resource-list:${this.resourceType}`, JSON.stringify({ page: this.page, hiddenColumns: this.hiddenColumns, densityVersion: 2 })); } catch { /* Optional preference storage. */ }
    }
    const identity = `${this.resourceType}:${this.entries.map(e => [e.id, e.type, e.version, e.model].join(':')).join(',')}`;
    const entriesChanged = identity !== this.identity;
    const searchChanged = this.search !== this.previousSearch;
    this.previousSearch = this.search;
    const filterChanged = changed.has('statusFilter') && changed.get('statusFilter') !== undefined;
    const modeChanged = changed.has('slideMonitoring');
    if (searchChanged || filterChanged) this.page = 1;
    if (entriesChanged) { this.identity = identity; this.rows = new Map(); this.monitoring = new Map(); }
    if (entriesChanged || changed.has('refreshVersion')) {
      this.observationGeneration++;
      this.observations = new Map();
      this.observationsLoading = true;
      this.observationsRead = undefined;
    }
    if (modeChanged && !this.slideMonitoring) this.bulkResources = null;
    if (entriesChanged || modeChanged || changed.has('refreshVersion')) this.listMetrics = new Map();
    if (entriesChanged || searchChanged || filterChanged || modeChanged || changed.has('refreshVersion')
      || !this.slideMonitoring && changed.has('hiddenColumns')) {
      void this.load(changed.has('refreshVersion') || modeChanged);
    }
    void this.restorePosition();
    // Report the complete filtered collection, before pagination, including
    // asynchronous collection-state matches. Pages must not duplicate this filter.
    const count = this.filtered.length;
    if (count !== this.reportedResultCount) {
      this.reportedResultCount = count;
      this.dispatchEvent(new CustomEvent<number>('resource-results-changed', { detail: count, bubbles: true, composed: true }));
    }
  }
  override disconnectedCallback() {
    this.overflowObserver?.disconnect();
    this.generation++; this.observationGeneration++; this.setPending(false);
    this.listMetricRequest?.abort();
    window.removeEventListener('slide-permissions-loaded', this.accessChanged);
    window.removeEventListener('slide-session-expired', this.accessChanged);
    window.removeEventListener('slide-bulk-selection-changed', this.selectionChanged);
    window.removeEventListener('keydown', this.fullValueKeydown);
    window.removeEventListener('resize', this.positionFullValue);
    window.removeEventListener('scroll', this.positionFullValue, true);
    this.closeFullValue();
    super.disconnectedCallback();
  }
  private async loadObservations() {
    const generation = ++this.observationGeneration;
    try {
      const response = await authFetch('/api/resources/overview', { signal: AbortSignal.timeout(15000) });
      if (!response.ok) return;
      const body = await response.json();
      if (generation !== this.observationGeneration) return;
      this.observations = new Map((Array.isArray(body.items) ? body.items as OverviewItem[] : [])
        .filter(item => item?.resource?.type === this.resourceType && Array.isArray(item.gaps)
          && typeof item.status === 'string' && typeof item.quality === 'string' && Number.isFinite(item.unresolvedAlerts))
        .map(item => [item.resource.id, item]));
    } catch { /* Missing observation evidence must remain unknown. */ }
    finally { if (generation === this.observationGeneration) this.observationsLoading = false; }
  }
  private value(text: unknown, description = unknown(text)) {
    const full = description;
    return html`<span class="cell-value" tabindex="0" title=${full} aria-label=${full}><span class="truncated">${unknown(text)}</span><span class="full-value" aria-hidden="true">${full}</span></span>`;
  }
  private fullValue: HTMLElement | null = null;
  private fullValueSource: HTMLElement | null = null;
  private closeFullValue = () => {
    this.fullValue?.hidePopover();
    this.fullValue = this.fullValueSource = null;
  };
  private showFullValue(event: Event) {
    const source = (event.target as Element).closest<HTMLElement>('.cell-value, .resource-name');
    const focusedSource = this.shadowRoot?.activeElement?.closest('.cell-value, .resource-name');
    if (event.type === 'mouseover' && focusedSource && focusedSource !== source) return;
    const value = source?.querySelector<HTMLElement>('.full-value');
    if (!source || !value || this.fullValue === value) return;
    this.closeFullValue();
    // Native top-layer rendering escapes the table's overflow without moving
    // the DOM or focus. The original accessible name remains on the cell.
    value.popover = 'manual';
    value.showPopover();
    this.fullValue = value;
    this.fullValueSource = source;
    this.positionFullValue();
  }
  private positionFullValue = () => {
    const value = this.fullValue, source = this.fullValueSource;
    if (!value || !source) return;
    if (!source.isConnected) { this.closeFullValue(); return; }
    const anchor = source.getBoundingClientRect();
    // Horizontal scrolling may finish after keyboard focus has entered a cell.
    // Keep its full value readable and clamp it to the viewport.
    if (anchor.bottom <= 0 || anchor.top >= innerHeight) {
      this.closeFullValue(); return;
    }
    const gap = parseFloat(getComputedStyle(value).paddingTop);
    const bounds = value.getBoundingClientRect();
    const left = Math.max(gap, Math.min(anchor.left, innerWidth - bounds.width - gap));
    // Keep the surfaces adjacent so the pointer can enter the full value
    // without crossing a dismissal gap. The gap only bounds the viewport.
    const top = anchor.bottom + bounds.height <= innerHeight - gap ? anchor.bottom :
      Math.max(gap, anchor.top - bounds.height);
    value.style.left = `${left}px`;
    value.style.top = `${top}px`;
  };
  private leaveFullValue(event: FocusEvent | MouseEvent) {
    const source = this.fullValueSource;
    if (!source || source.contains(event.relatedTarget as Node | null)) return;
    // Pointer movement must not dismiss a keyboard user's current value.
    if (event.type === 'mouseout' && source.contains(this.shadowRoot?.activeElement ?? null)) return;
    this.closeFullValue();
  }
  private fullValueKeydown = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && this.fullValue) {
      event.preventDefault(); event.stopPropagation(); this.closeFullValue();
    }
  };
  private monitoringStatus(entry: ResourceEntry) {
    const observation = this.slideMonitoring && !this.observationsLoading ? this.observations.get(entry.id) ?? null : undefined;
    return monitoringPresentation(this.monitoring.get(entry.id), observation);
  }
  private monitoringCells(entry: ResourceEntry) {
    const status = this.monitoringStatus(entry);
    const full = [status.label, status.reason].filter((value, index, all) => value && all.indexOf(value) === index).join('；');
    const time = status.sampleAt ? evidenceTime(status.sampleAt) : status.group === 'loading' ? '正在读取'
      : status.sampleState === 'empty' ? '暂无样本' : '样本时间未知';
    return {
      monitoring: html`<span class="cell-value" tabindex="0" title=${full} aria-label=${full}><span class="truncated"><app-badge variant=${status.variant}>${status.label}</app-badge></span><span class="full-value" aria-hidden="true">${full}</span></span>`,
      latest_sample: status.sampleAt
        ? html`<time datetime=${status.sampleAt}>${this.value(status.sampleState === 'stale' ? `已过期 · ${time}` : time)}</time>`
        : this.value(time),
    };
  }
  private get terms() { return this.search.trim().toLowerCase().split(/\s+/).filter(Boolean); }
  private isStatusTerm(term: string) {
    return statusSearchLabels.some(label => label.includes(term));
  }
  private matchesEntry(entry: ResourceEntry, term: string) {
    return [unknown(entry.type), unknown(entry.version), ...(this.resourceType === 'network_device' ? [unknown(entry.model)] : []), ...(entry.searchValues ?? [])]
      .some(value => String(value ?? '').toLowerCase().includes(term));
  }
  private get searchesStatus() { return this.statusFilter !== 'all' || this.terms.some(term => this.isStatusTerm(term)); }
  private get candidates() {
    return this.entries.filter(entry => this.terms.every(term => this.matchesEntry(entry, term) || this.isStatusTerm(term)));
  }
  private get filtered() {
    return this.candidates.filter(entry => {
      const monitoring = this.monitoringStatus(entry);
      if (this.statusFilter !== 'all' && monitoring.group !== this.statusFilter) return false;
      const source = this.monitoring.get(entry.id)?.source;
      const state = this.slideMonitoring && (!source || source === 'slide') ? this.rows.get(entry.id)?.state : undefined;
      return this.terms.every(term => this.matchesEntry(entry, term)
        || [monitoring.label, state, state && collectionLabels[state]].some(value => value?.toLowerCase().includes(term)));
    });
  }
  private async loadMonitoring(targets: ResourceEntry[], type: ResourceType, generation: number, force: boolean) {
    const ids = targets.filter(entry => force || !this.monitoring.has(entry.id)).map(entry => entry.id);
    for (let start = 0; start < ids.length && generation === this.generation; start += monitoringBatchSize) {
      const batch = ids.slice(start, start + monitoringBatchSize);
      const rows = await readMonitoringSummaries(type, batch).catch(() => null);
      if (generation !== this.generation || type !== this.resourceType) return;
      this.monitoring = new Map([...this.monitoring, ...batch.map(id => [id, rows?.get(id) ?? null] as const)]);
      if (this.slideMonitoring && rows && [...rows.values()].some(row => row.source === 'slide')) {
        this.observationsRead ??= this.loadObservations();
      }
    }
    await this.observationsRead;
  }
  private get visible() { const filtered = this.filtered; const page = Math.min(this.page, Math.max(1, Math.ceil(filtered.length / this.pageSize))); return filtered.slice((page - 1) * this.pageSize, page * this.pageSize); }
  private get metricColumns(): { key: ListMetricKey; label: string; help?: string }[] {
    if (this.resourceType === 'instance') return [{ key: 'database_size', label: '数据库大小', help: '支持范围与统计口径' }, { key: 'uptime', label: '运行时长' }];
    if (this.resourceType === 'server') return [
      { key: 'disk', label: '磁盘（挂载点）' },
      { key: 'network', label: this.slideMonitoring ? '网络速率（逐接口）' : '网络累计流量（逐接口）' },
    ];
    return [{ key: 'interfaces', label: '接口摘要' }];
  }
  private async loadListMetrics(type: ResourceType, generation: number, request: AbortController) {
    const keys = this.metricColumns.map(column => column.key).filter(key => !this.hiddenColumns.includes(key));
    if (!keys.length || request.signal.aborted) return;
    const queue = this.visible.filter(entry => this.monitoring.get(entry.id)?.source === 'hertzbeat'
      && keys.some(key => !this.listMetrics.get(entry.id)?.[key]));
    let cursor = 0;
    const worker = async () => {
      while (cursor < queue.length && !request.signal.aborted) {
        const { id } = queue[cursor++];
        const previous = this.listMetrics.get(id);
        const missing = keys.filter(key => !previous?.[key]);
        const signal = AbortSignal.any([request.signal, AbortSignal.timeout(18_000)]);
        const cells = await readHertzBeatListMetrics(type, id, missing, signal).catch(() =>
          Object.fromEntries(missing.map(key => [key, { text: '读取失败' }])));
        if (generation !== this.generation || request.signal.aborted) return;
        this.listMetrics = new Map(this.listMetrics).set(id, { ...previous, ...cells });
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
  }
  async load(force = false) {
    const generation = ++this.generation;
    const type = this.resourceType as ResourceType;
    const targets = this.searchesStatus ? this.candidates : this.visible;
    if (!this.searchesStatus) this.clampPage();
    this.listMetricRequest?.abort();
    if (!this.slideMonitoring) {
      if (force) this.listMetrics = new Map();
      this.collectionPending = new Set();
      const request = new AbortController();
      this.listMetricRequest = request;
      this.setPending(targets.some(entry => force || !this.monitoring.has(entry.id)));
      await this.loadMonitoring(targets, type, generation, force);
      if (generation !== this.generation) return;
      if (this.searchesStatus) this.clampPage();
      this.setPending(false);
      await this.loadListMetrics(type, generation, request);
      return;
    }
    const queue = targets.filter(entry => {
      const row = this.rows.get(entry.id);
      return force || !row || this.collectionPending.has(entry.id)
        || (this.slideMonitoring && !row.collection && !row.timeUnavailable && !['forbidden', 'unavailable'].includes(row.state));
    });
    this.collectionPending = new Set(queue.map(entry => entry.id));
    const summary = this.loadMonitoring(targets, type as ResourceType, generation, force);
    this.setPending(queue.length > 0 || targets.some(entry => force || !this.monitoring.has(entry.id)));

    let cursor = 0;
    const worker = async () => {
      while (cursor < queue.length && generation === this.generation) {
        const entry = queue[cursor++];
        let row: MetricRow;
        try {
          const response = await authFetch('/api/metrics/query', { method: 'POST', signal: AbortSignal.timeout(15000), headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ resource: { type, id: entry.id }, view: 'core', ...(type === 'instance' ? { latest_capacity: true } : {}) }) });
          if (!response.ok) row = { state: response.status === 403 || response.status === 401 ? 'forbidden' : response.status === 404 ? 'unavailable' : 'query_failed' };
          else {
            const result: SemanticResult = await response.json();
            row = { result, state: collectionState(result) };
          }
        } catch { row = { state: 'query_failed' }; }
        if (generation !== this.generation || type !== this.resourceType) return;
        this.rows = new Map(this.rows).set(entry.id, row);
        if (!this.slideMonitoring || ['forbidden', 'unavailable'].includes(row.state)) {
          this.finishCollectionRead(entry.id);
        } else {
          await this.loadCollection(type, entry.id, generation, row);
        }
      }
    };
    await Promise.all([summary, ...Array.from({ length: Math.min(4, queue.length) }, worker)]);
    if (generation === this.generation) {
      if (this.searchesStatus) this.clampPage();
      this.setPending(false);
    }
  }
  private clampPage() {
    this.page = Math.min(this.page, Math.max(1, Math.ceil(this.filtered.length / this.pageSize)));
  }
  private finishCollectionRead(id: number) {
    const pending = new Set(this.collectionPending);
    pending.delete(id);
    this.collectionPending = pending;
  }
  private async loadCollection(type: string, id: number, generation: number, metrics: MetricRow) {
    const current = () => generation === this.generation && type === this.resourceType && this.entries.some(entry => entry.id === id);
    let row: MetricRow;
    try {
      row = { result: metrics.result, state: metrics.state, collection: await readCollectionStatus(type, id) };
    } catch (error) {
      if (error instanceof MetricRequestError && [401, 403, 404].includes(error.status)) {
        row = { state: error.status === 404 ? 'unavailable' : 'forbidden' };
      } else {
        row = { result: metrics.result, state: metrics.state, timeUnavailable: true };
      }
    }
    if (!current()) return;
    this.rows = new Map(this.rows).set(id, row);
    this.finishCollectionRead(id);
  }
  private retryCollection(id: number) {
    const row = this.rows.get(id);
    if (!row?.timeUnavailable || this.collectionPending.has(id)) return;
    this.collectionPending = new Set(this.collectionPending).add(id);
    void this.loadCollection(this.resourceType, id, this.generation, row);
  }
  private collectionCells(entry: ResourceEntry, row?: MetricRow) {
    const loading = !row || this.collectionPending.has(entry.id);
    const status = loading ? undefined : row.collection;
    const blocked = row && ['forbidden', 'unavailable'].includes(row.state) ? collectionLabels[row.state] : '';
    const fallback = loading ? '正在读取' : blocked || '采集配置读取失败';
    const state = !status ? fallback
      : status.binding.application === 'failed' ? '应用失败'
      : status.binding.state === 'unbound' ? '未绑定'
      : status.effective_enabled.enabled === false ? '已停用'
      : statusLabel(status.binding.state);
    return {
      binding: html`${this.value(state, status?.blockers.map(statusLabel).join('；') || state)}${!loading && row?.timeUnavailable ? html`<button class="btn-ghost" aria-label=${`重试读取 ${this.bulkResource(entry).label} 的 Slide 采集配置`} @click=${() => this.retryCollection(entry.id)}>重试</button>` : nothing}`,
    };
  }
  private setPending(value: boolean) {
    this.pending = value;
    this.dispatchEvent(new CustomEvent('resource-metrics-loading', { detail: value, bubbles: true, composed: true }));
  }
  private metric(entry: ResourceEntry, id: string) {
    const row = this.rows.get(entry.id);
    return html`<button class="btn-ghost" @click=${() => {
      const url = new URL(location.href); url.searchParams.set('metricResource', `${this.resourceType}:${entry.id}`); url.searchParams.set('metric', id);
      if (row?.result) { url.searchParams.set('metricFrom', row.result.window.from); url.searchParams.set('metricTo', row.result.window.to); }
      window.history.replaceState(window.history.state, '', url);
      this.dispatchEvent(new CustomEvent('resource-metric-open', { detail: { id: entry.id, metric: id }, bubbles: true, composed: true }));
    }}>${row ? row.result ? id === 'host.filesystem.used_bytes' ? diskSummary(row.result) : metricSummary(row.result, id, row.collection) : collectionLabels[row.state] : '正在读取'}</button>`;
  }
  @state() private sizeHelpOpen = false;
  private databaseSize(entry: ResourceEntry) {
    const row = this.rows.get(entry.id), metric = databaseSizeMetric(row?.result);
    const summary = !row ? '正在读取' : !row.result ? collectionLabels[row.state] : databaseSizeSummary(row.result, row.collection);
    const full = `${summary}；采集 ${evidenceTime(metric?.observed_at)}；${metric?.definition.meaning ?? '容量支持范围见列标题说明'}`;
    return html`${this.value(summary, full)}${metric?.observed_at ? html`<time class="size-observed" datetime=${metric.observed_at} aria-label=${`数据量采集时间 ${evidenceTime(metric.observed_at)}`}></time>` : nothing}`;
  }
  private listMetric(entry: ResourceEntry, key: ListMetricKey) {
    const monitoring = this.monitoring.get(entry.id);
    const metric = this.listMetrics.get(entry.id)?.[key];
    if (!metric?.sample) return this.value(metric?.text ?? (monitoring === undefined || monitoring?.source === 'hertzbeat'
      ? '正在读取' : monitoring?.source === 'none' ? '未监控' : '监控状态待确认'));
    const full = metric.title ?? metric.text;
    return html`<span class="cell-value"><button class="btn-ghost truncated" aria-description=${full} @click=${() => {
      this.dispatchEvent(new CustomEvent('resource-metric-open', { detail: { id: entry.id }, bubbles: true, composed: true }));
    }}>${metric.text}</button><span class="full-value" aria-hidden="true">${full}</span></span>`;
  }
  render() {
    const metricColumns = this.metricColumns;
    const base = this.columns.filter(c => !['health', 'collection', 'last_collection'].includes(c.key));
    const baseKeys = new Set(['bulk_select', 'row_number', ...base.map(c => c.key), 'monitoring', 'latest_sample']);
    const optionalColumns = [...metricColumns, ...(this.slideMonitoring ? [{ key: 'binding', label: 'Slide 采集配置' }] : [])].filter(c => !baseKeys.has(c.key));
    const extraColumns = optionalColumns.filter(c => !this.hiddenColumns.includes(c.key));
    const columns = [
      ...(this.slideMonitoring ? [{ key: 'bulk_select', label: '选择', width: '2.5rem' }] : []),
      { key: 'row_number', label: '序号', width: '3.5rem' }, ...base.filter(c => c.key !== 'actions'),
      { key: 'monitoring', label: '监控状态', width: '10rem' },
      { key: 'latest_sample', label: '最近有效样本', width: '11rem' },
      ...base.filter(c => c.key === 'actions'), ...extraColumns,
    ];
    const offset = (Math.min(this.page, Math.max(1, Math.ceil(this.filtered.length / this.pageSize))) - 1) * this.pageSize;
    const rows = this.visible.map((entry, index) => {
      const row = this.slideMonitoring ? this.rows.get(entry.id) : undefined;
      const ref = this.bulkResource(entry);
      return { ...entry, bulk_select: html`<input type="checkbox" aria-label=${`选择${ref.label}用于批量绑定`} .checked=${bulkSelection.has(ref)} .disabled=${!bulkSelection.has(ref) && bulkSelection.values().length >= 100} @change=${() => bulkSelection.toggle(ref)}>`, row_number: offset + index + 1, ...(['forbidden', 'unavailable'].includes(row?.state ?? '') ? { cpu: '无可用权限或资源', memory: '无可用权限或资源', capacity: '无可用权限或资源' } : {}), type: unknown(entry.type), version: this.value(entry.version), model: this.value(entry.model), address: this.value(entry.address), ...this.monitoringCells(entry),
        ...(this.slideMonitoring ? {
          database_size: this.databaseSize(entry), uptime: this.metric(entry, 'db.uptime_seconds'), disk: this.metric(entry, 'host.filesystem.used_bytes'),
          network: this.metric(entry, 'host.network.bytes_total'), interfaces: this.metric(entry, 'network.interface.oper_up'),
          ...this.collectionCells(entry, row),
        } : Object.fromEntries(metricColumns.map(column => [column.key, this.listMetric(entry, column.key)]))) };
    });
    const selected = bulkSelection.values().length;
    return html`<style>${sharedBtnStyles}
      :host { display:block; box-sizing:border-box; min-width:0; max-width:100%; padding:var(--space-lg); color:var(--text); } .pages { display:flex; gap:var(--space-sm); flex-wrap:wrap; align-items:center; margin:0 0 var(--space-md); } .pages { margin:var(--space-md) 0 0; } @media(max-width:640px) { :host { padding:var(--space-md); } }
      .scroll { max-width:100%; overflow:auto; border:1px solid var(--border); border-radius:var(--radius-sm); }
      app-data-table .data-table { table-layout:fixed; }
      app-data-table .data-table th, app-data-table .data-table td { white-space:nowrap; vertical-align:middle; }
      .actions { display:flex; gap:var(--space-xs); flex-wrap:nowrap; align-items:center; }
      .actions > button { white-space:nowrap; flex-shrink:0; }
      .instance-actions { gap:var(--space-sm); }
      .instance-actions > .danger { margin-inline-start:var(--space-xs); }
      .cell-value, .resource-name { display:block; position:relative; min-width:0; max-width:100%; }
      .truncated, .resource-name > button { display:block; max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; box-sizing:border-box; }
      .resource-name > button { font-weight:600; }
      .full-value { display:none; position:fixed; inset:auto; margin:0; width:max-content; box-sizing:border-box; max-width:min(26rem,calc(100vw - 2 * var(--space-md))); max-height:calc(100dvh - 2 * var(--space-md)); overflow:auto; white-space:normal; overflow-wrap:anywhere; padding:var(--space-sm); background:var(--bg-elevated); color:var(--text-strong); border:1px solid var(--border); border-radius:var(--radius-sm); box-shadow:var(--shadow-md); font-size:var(--text-sm); }
      .full-value:popover-open { display:block; }
      .column-choice { display:flex; align-items:center; gap:var(--space-sm); padding-block:var(--space-xs); }
      small { display:block; color:var(--muted); }
      :focus-visible { outline:2px solid var(--text-strong); outline-offset:2px; }
      .scroll app-data-table .column-help:focus-visible { outline:2px solid var(--text-strong); outline-offset:2px; }
      .bulk-tools { margin:0 0 var(--space-md); }
      .scroll-hint { color:var(--muted); font-size:var(--text-sm); margin:0 0 var(--space-sm); }
      @media(max-width:640px) { :host { padding:var(--space-sm) var(--space-md); } .actions > button, .bulk-tools button { min-height:44px; box-sizing:border-box; } }

    </style>
    ${this.resourceType === 'instance' ? html`<app-dialog .open=${this.sizeHelpOpen} size="lg" title="数据库大小：支持范围与统计口径" @app-dialog-close=${() => { this.sizeHelpOpen = false; }}>
      ${this.slideMonitoring ? html`
      <p>单位使用 B / KiB / MiB / GiB（1024 进制）。读取最近一次已发布采集结果；刷新和翻页只读取指标存储。过期值保留并标注采集时间。</p>
      <p>MySQL 5.7 / 8.0 / 8.4：可见非系统库的表 data_length + index_length，属于估算分配空间；受账号元数据可见范围限制。</p>
      <p>PostgreSQL 16.4：当前连接数据库的 pg_database_size，包含物理文件，保留数据库名称维度。</p>
      <p>Oracle 19.3 / 达梦 8.1：当前容器/数据库 DBA_DATA_FILES 的永久数据文件已分配空间（包含系统表空间），不含临时文件、日志与备份；需查询该视图的权限。</p>
      <p>其他引擎暂不支持。Redis 内存不计为磁盘大小。版本与权限需通过采集验证。Oracle/达梦和 MySQL 基础包的容量能力从 1.1.0 起提供。未配置时请在指标配置中选择包含容量的采集包。</p>
      ` : html`<p>按监控任务汇总，使用 1024 进制单位。各数据库引擎的统计范围如下。</p>
      <ul>
        <li>MySQL 统计采集账号可见的非系统库表与索引的估算空间。</li>
        <li>PostgreSQL 显示监控任务连接的当前数据库大小。</li>
        <li>Oracle 和达梦显示永久数据文件的已分配容量，包含系统表空间。</li>
      </ul>
      <p>可在资源详情查看表空间与对象容量明细。</p>`}
      <div slot="footer"><button class="btn" @click=${() => { this.sizeHelpOpen = false; }}>关闭</button></div>
    </app-dialog>` : nothing}
    <app-dialog .open=${this.columnsOpen} size="sm" title="列设置" @app-dialog-close=${() => { this.columnsOpen = false; }}>
      <p>基础列始终显示。可按需增加指标列；窄屏左右滚动查看。</p>
      ${optionalColumns.map(c => html`<label class="column-choice"><input type="checkbox" .checked=${!this.hiddenColumns.includes(c.key)} @change=${(e: Event) => { this.hiddenColumns = (e.target as HTMLInputElement).checked ? this.hiddenColumns.filter(k => k !== c.key) : [...this.hiddenColumns, c.key]; }}>${c.label}</label>`)}
      <div slot="footer"><button class="btn" @click=${() => { this.hiddenColumns = this.defaultHiddenColumns; }}>恢复默认</button> <button class="btn-primary" @click=${() => { this.columnsOpen = false; }}>完成</button></div>
    </app-dialog>
    ${this.pending && this.searchesStatus ? html`<p role="status">正在读取匹配资源的监控状态…</p>` : nothing}
    ${this.slideMonitoring ? html`<div class="pages bulk-tools" aria-label="批量采集配置">${selected ? html`<span role="status">已选 ${selected} 个对象（可跨类型，最多 100 个）</span>` : nothing}
      <button class="btn" @click=${() => { const refs = this.visible.map(entry => this.bulkResource(entry)); const all = refs.every(ref => bulkSelection.has(ref)); refs.filter(ref => all || !bulkSelection.has(ref)).forEach(ref => bulkSelection.toggle(ref)); }}>${this.visible.length && this.visible.every(entry => bulkSelection.has(this.bulkResource(entry))) ? '取消当前页' : '选择当前页'}</button>
      ${selected ? html`
      <button class="btn" .disabled=${!bulkSelection.values().length} @click=${() => { bulkSelection.clear(); void this.updateComplete.then(() => this.renderRoot.querySelector<HTMLButtonElement>('.bulk-tools button')?.focus()); }}>清空选择</button>
      <button class="btn-primary" .disabled=${!bulkSelection.values().length} @click=${() => this.bulkResources = bulkSelection.values()}>批量绑定采集模板</button>` : nothing}
      </div>` : nothing}
    ${this.slideMonitoring && this.bulkResources ? html`<app-dialog open size="lg" title="批量绑定监控模板" @app-dialog-close=${() => { this.bulkResources = null; }}>
      <template-governance .initialResources=${this.bulkResources}></template-governance>
    </app-dialog>` : nothing}
    <div class="desktop-resources">${this.hasHorizontalOverflow ? html`<p class="scroll-hint" id="resource-scroll-help">左右滚动查看全部列；也可聚焦表格后按左右方向键。聚焦截断内容可查看全文。</p>` : nothing}<div class="scroll" @scroll=${this.positionFullValue} @focusin=${this.showFullValue} @focusout=${this.leaveFullValue} @mouseover=${this.showFullValue} @mouseout=${this.leaveFullValue} role="region" tabindex="0" aria-label=${this.hasHorizontalOverflow ? '资源表格，可横向滚动' : '资源表格'} aria-describedby=${this.hasHorizontalOverflow ? 'resource-scroll-help' : nothing}><app-data-table style=${`min-width:${(this.resourceType === 'instance' ? 72 : 68) + extraColumns.length * 12}rem`} @app-table-column-help=${() => { this.sizeHelpOpen = true; }} .striped=${false} .dense=${true} .columns=${columns} .rows=${rows} emptyMessage="没有符合条件的资源"></app-data-table></div></div>
    <div class="pages"><span>筛选结果 ${this.filtered.length} / ${this.entries.length}</span><button class="btn" .disabled=${this.page <= 1} @click=${() => { this.page--; void this.load(); }}>上一页</button><span>第 ${Math.min(this.page, Math.max(1, Math.ceil(this.filtered.length / this.pageSize)))} 页</span><button class="btn" .disabled=${this.page * this.pageSize >= this.filtered.length} @click=${() => { this.page++; void this.load(); }}>下一页</button></div>`;
  }
}
