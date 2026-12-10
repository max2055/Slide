import { LitElement, css, html, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { keyed } from 'lit/directives/keyed.js';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.js';
import { sharedFieldStyles } from '../../styles/shared-field-styles.js';
import { isMetricAccessError, metricReadError, metricRequest, readCollectionAttempts, type CollectionAttempt } from './metric-api.js';
import { metricDisplayName } from './metric-display.js';
import { metricPurpose, metricValueText, renderMetricEvidence } from './metric-value-display.js';
import { showToast } from './app-toast-container.js';
import type { MetricValue, SemanticResult } from './semantic-metrics.js';
import type { MetricSeries } from './metric-chart.js';
import type { MetricObservationPage } from '../../../api/generated/public-api.js';
import './app-badge.js';
import './app-card.js';
import './app-data-table.js';
import './app-dialog.js';
import './app-empty-state.js';
import './metric-chart.js';

type Dimensions = Record<string, string>;
type Window = { from: string; to: string };
type Mode = 'graph' | 'values';
type Preset = '15' | '60' | '360' | '1440' | '10080' | '129600' | 'custom';
type ComparePreset = '60' | '360' | '1440' | '10080';
type CompareLayout = 'auto' | 'overlay' | 'facet';
type Sample = { observed_at: string; value: MetricValue | null; unit: string; quality: { status: string; reason?: string }; accuracy: string; sources?: unknown[]; id?: string };
type Point = Sample & { dimensions: Dimensions; freshness: string; observation_id?: string };
type Latest = {
  resource: { type: string; id: number }; evaluated_at: string;
  metrics: Array<{
    definition: { id: string; semantic_version: string; meaning: string; unit: string; kind: string; value_type: string;
      dimensions?: { keys: Array<{ required: boolean }> } };
    state: string;
    series: Point[];
  }>;
};
type HistoryPage = Omit<MetricObservationPage, 'observations'> & { observations: Sample[] };
type ResourceGraph = SemanticResult & { resource: Latest['resource'] };
type Row = { key: string; metric: Latest['metrics'][number]; point?: Point; dimensions: Dimensions; name: string; graph: boolean };
type LatestEvidence = { state: 'loading' | 'missing' } | { state: 'ready'; sample: Sample } | { state: 'error'; message: string };
type CompareEntry = {
  key: string;
  name: string;
  dimensions: string;
  metricId: string;
  unit: string;
  color: string;
  timeData: string[];
  data: Array<number | null>;
  latestText: string;
};

const MAX_BUCKETS = 10_080;
const MIN_BUCKET_MS = 60_000;
function bucketMsFor(fromMs: number, toMs: number): number {
  const span = toMs - fromMs;
  if (!Number.isFinite(span) || span <= 0) return MIN_BUCKET_MS;
  return Math.max(MIN_BUCKET_MS, Math.ceil(span / MAX_BUCKETS / MIN_BUCKET_MS) * MIN_BUCKET_MS);
}

const pageSize = 25;
const historyPageSize = 50;
const maxDetailDays = 31, maxChartDays = 366;
const maxCompareItems = 4;
const compareColors = ['#265f99', '#0d9488', '#d97706', '#7c3aed'];
const windowDays = (mode: Mode) => mode === 'graph' ? maxChartDays : maxDetailDays;
const numeric = ['float64', 'int64', 'uint64'];
const qualityLabels: Record<string, string> = { good: '良好', partial: '部分', unknown: '未知', invalid: '无效', exact: '精确', estimated: '估算' };
const stateLabels: Record<string, string> = {
  available: '正常', not_covered: '未覆盖', disabled: '已停用', unsupported: '不支持',
  permission_denied: '无权限', temporary_failure: '采集失败', capability_unknown: '待确认',
};
const presets = [['15', '最近 15 分钟'], ['60', '最近 1 小时'], ['360', '最近 6 小时'], ['1440', '最近 24 小时'], ['10080', '最近 7 天'], ['129600', '最近 90 天'], ['custom', '自定义']];
const comparePresets: Array<[ComparePreset, string]> = [['60', '1 小时'], ['360', '6 小时'], ['1440', '24 小时'], ['10080', '7 天']];
const timestamp = (value: string) => new Date(value).toLocaleString('zh-CN', { hour12: false });
const shortTime = (value: string) => new Date(value).toLocaleTimeString('zh-CN', { hour12: false });
const rolling = (minutes: number): Window => {
  const now = Date.now();
  return { from: new Date(now - minutes * 60_000).toISOString(), to: new Date(now).toISOString() };
};
const localInput = (iso: string) => {
  const date = new Date(iso);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};
const dimensionKey = (value: Dimensions) => JSON.stringify(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
const dimensionText = (value: Dimensions) => Object.entries(value).map(([key, v]) => `${key}=${v}`).join(' · ');
const rowKey = (id: string, version: string, dimensions: Dimensions) => JSON.stringify([id, version, dimensionKey(dimensions)]);
const validWindow = ({ from, to }: Window, days: number) => {
  const start = Date.parse(from), end = Date.parse(to);
  return Number.isFinite(start) && Number.isFinite(end) && start < end && end <= Date.now() && end - start <= days * 86_400_000;
};
const normalizedWindow = ({from, to}: Window): Window => ({ from: new Date(from).toISOString(), to: new Date(to).toISOString() });

function chartNumber(value: MetricValue | null, quality: string, sameUnit: boolean, floating: boolean): number | null {
  if (!value || !sameUnit || !['good', 'partial'].includes(quality) || !numeric.includes(value.encoding)) return null;
  const number = Number(value.value);
  return Number.isFinite(number) && (floating && value.encoding === 'float64' || Math.abs(number) <= Number.MAX_SAFE_INTEGER)
    ? number : null;
}

function formatLatestText(sample: Sample | undefined, id: string): string {
  if (!sample?.value) return sample ? '空值' : '暂无采样';
  const { value, unit } = sample;
  if (numeric.includes(value.encoding)) return metricValueText(value.value!, unit, id);
  if (typeof value.value === 'string') return value.value;
  return '结构化记录';
}

function displayValue(sample: Sample | undefined, id: string, full = false) {
  if (!sample?.value) return html`<span class="subtle">${sample ? '空值' : '暂无采样'}</span>`;
  const { value, unit } = sample;
  if (full && (value.encoding === 'int64' || value.encoding === 'uint64') && !Number.isSafeInteger(Number(value.value))) {
    const suffix = unit === '1' ? '' : ` ${unit === 'By' ? 'B' : unit}`;
    return html`<span class="number">${value.value}${suffix}</span>`;
  }
  if (numeric.includes(value.encoding)) return html`<span class="number">${metricValueText(value.value!, unit, id)}</span>`;
  if (typeof value.value === 'string') return full ? html`<span class="record-text">${value.value}</span>`
    : html`<span class="sample-preview" title=${value.value}>${value.value}</span>`;
  return full ? html`<details><summary>查看结构化值</summary><pre>${JSON.stringify(value, null, 2)}</pre></details>`
    : html`<span>结构化记录</span>`;
}

function needsAttention(row: Row): boolean {
  if (row.metric.state !== 'available') return true;
  if (!row.point) return true;
  if (row.point.freshness !== 'fresh') return true;
  if (row.point.quality.status !== 'good') return true;
  if (row.point.accuracy !== 'exact') return true;
  return false;
}

@customElement('resource-metric-browser')
export class ResourceMetricBrowser extends LitElement {
  @property({ attribute: false }) slideMonitoring = true;
  @property() resourceType = 'instance';
  @property({ type: Number }) resourceId = 0;

  @state() private latest: Latest | null = null;
  @state() private listBusy = false;
  @state() private listError = '';
  @state() private search = '';
  @state() private statusFilter: 'all' | 'attention' = 'all';
  @state() private listPage = 0;
  @state() private selectedKeys: string[] = [];
  @state() private compareOpen = false;
  @state() private comparePreset: ComparePreset = '60';
  @state() private compareLayout: CompareLayout = 'auto';
  @state() private studyOpen = false;
  private studyLoaded = false;
  @state() private compareBusy = false;
  @state() private compareError = '';
  @state() private compareEntries: CompareEntry[] = [];
  @state() private compareLoadedRange: { from: string; to: string; presetLabel: string; metrics: string[] } | null = null;
  @state() private latestAttempt: CollectionAttempt | null = null;
  @state() private showAttemptDetail = false;
  @state() private selection: Row | null = null;
  @state() private mode: Mode = 'graph';
  @state() private preset: Preset = '60';
  @state() private window = rolling(60);
  @state() private fromInput = '';
  @state() private toInput = '';
  @state() private rangeError = '';
  @state() private graph: SemanticResult | null = null;
  @state() private historyPage: HistoryPage | null = null;
  @state() private historyBusy = false;
  @state() private historyError = '';
  @state() private latestEvidence: LatestEvidence | null = null;
  @state() private cursorStack: Array<string | undefined> = [undefined];
  private latestRequest?: AbortController;
  private compareRequest?: AbortController;
  private evidenceRequest?: AbortController;
  private historyRequest?: AbortController;
  private historyScope = '';
  private historyAt = '';
  private invalidated = false;
  private initialized = false;

  static override styles = [sharedBtnStyles, sharedFieldStyles, css`
    :host { display: block; min-width: 0; color: var(--text); }
    h2, h3, p { margin: 0; }
    h2 { font-size: var(--text-lg, 16px); color: var(--text-strong); }
    h3 { font-size: var(--text-md); }
    .heading, .toolbar, .pagination, .history-title {
      display: flex; align-items: center; justify-content: space-between; gap: var(--space-sm); flex-wrap: wrap;
    }
    .toolbar-left, .toolbar-right {
      display: flex; align-items: center; gap: 10px; flex-wrap: wrap; min-width: 0;
    }
    .subtle { color: var(--muted); font-size: var(--text-sm); }
    .stack { display: grid; gap: var(--space-md); min-width: 0; }
    .toolbar label { display: inline-flex; align-items: center; gap: var(--space-xs); min-width: 0; font-size: var(--text-sm); }
    .toolbar input[type="search"], .toolbar input[type="datetime-local"], .toolbar select {
      box-sizing: border-box; height: 32px; min-width: 0; max-width: 100%;
      color: var(--text-strong); background: var(--input-bg, #fff); border: 1px solid var(--border-strong);
      border-radius: var(--radius-sm); padding: 0 10px; font: inherit; font-size: var(--text-sm);
    }
    .toolbar :is(input, select):focus-visible, summary:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
    .search-input { width: 240px; }
    .filter-pills {
      display: inline-flex; background: var(--bg-muted); border-radius: 7px; padding: 2px; gap: 2px;
    }
    .filter-pills button {
      border: 0; background: transparent; color: var(--muted-strong);
      font-size: 12px; font-weight: 500; padding: 4px 10px; border-radius: 5px; cursor: pointer; font-family: inherit;
    }
    .filter-pills button[aria-pressed='true'] {
      background: #fff; color: var(--text-strong); font-weight: 600;
      box-shadow: 0 1px 2px rgba(15, 23, 42, 0.06);
    }
    .collector-alert {
      display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
      padding: 9px 14px; border-radius: var(--radius-sm);
      background: var(--warn-subtle); border: 1px solid color-mix(in srgb, var(--warn) 25%, transparent);
      color: var(--warn); font-size: var(--text-sm);
    }
    .collector-alert__left { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .collector-alert__detail {
      width: 100%; margin-top: 6px; padding-top: 6px;
      border-top: 1px dashed color-mix(in srgb, var(--warn) 25%, transparent);
      font-family: var(--font-mono, monospace); font-size: 12px; overflow-wrap: anywhere;
    }
    .history-title { justify-content: start; gap: 12px; }
    .history-title h2 { overflow-wrap: anywhere; font-size: 18px; }
    .name { font-weight: 600; color: var(--text-strong); overflow-wrap: anywhere; }
    .dimension { display: block; margin-top: 2px; color: var(--muted); font-size: 11.5px; overflow-wrap: anywhere; }
    .sample-preview { display: inline-block; max-width: 22ch; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; vertical-align: bottom; }
    .number, time { font-variant-numeric: tabular-nums; white-space: nowrap; }
    .number { font-weight: 700; color: var(--text-strong); }
    .record-text, pre { white-space: pre-wrap; overflow-wrap: anywhere; }
    .modes { display: flex; gap: var(--space-xs); flex-wrap: wrap; }
    .modes button[aria-pressed='true'] { color: var(--accent-text); background: var(--accent-subtle); border-color: color-mix(in srgb, var(--accent) 25%, transparent); }
    .pagination { justify-content: end; padding-top: var(--space-sm); }
    .pagination > span { margin-right: auto; }
    .compare-checkbox { width: 15px; height: 15px; accent-color: var(--accent); cursor: pointer; vertical-align: middle; }
    .compare-toolbar {
      display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 14px;
    }
    .facet-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
    @media (max-width: 900px) { .facet-grid { grid-template-columns: minmax(0, 1fr); } }
    summary { cursor: pointer; }
    .error { color: var(--danger); overflow-wrap: anywhere; font-size: var(--text-sm); }
    .window { color: var(--muted); font-size: var(--text-sm); font-variant-numeric: tabular-nums; }
    .loading { min-height: 6rem; border-radius: var(--radius-md); }
    .empty-actions { display: flex; justify-content: center; margin-top: -12px; padding-bottom: 16px; }
    app-data-table { --table-min-width: 680px; }
  `];

  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener('slide-permissions-loaded', this.recheckAccess);
    window.addEventListener('slide-session-expired', this.invalidate);
    window.addEventListener('popstate', this.restoreRoute);
  }

  override disconnectedCallback() {
    window.removeEventListener('slide-permissions-loaded', this.recheckAccess);
    window.removeEventListener('slide-session-expired', this.invalidate);
    window.removeEventListener('popstate', this.restoreRoute);
    this.latestRequest?.abort();
    this.compareRequest?.abort();
    this.historyRequest?.abort();
    this.evidenceRequest?.abort();
    super.disconnectedCallback();
  }

  protected override willUpdate(changes: Map<string, unknown>) {
    if (changes.has('resourceType') || changes.has('resourceId')) {
      this.latestRequest?.abort();
      this.compareRequest?.abort();
      this.clearHistory();
      this.latest = null;
      this.latestAttempt = null;
      this.showAttemptDetail = false;
      this.listError = '';
      this.selection = null;
      this.selectedKeys = [];
      this.compareOpen = false;
      this.studyOpen = false;
      this.compareEntries = [];
      this.compareError = '';
      this.search = '';
      this.statusFilter = 'all';
      this.listPage = 0;
      this.preset = '60';
      this.window = rolling(60);
      this.invalidated = false;
      this.initialized = false;
      void this.load();
    }
  }

  private invalidate = () => {
    this.invalidated = true;
    this.studyOpen = false;
    this.latestRequest?.abort();
    this.compareRequest?.abort();
    this.clearHistory();
    this.latest = null;
    this.latestAttempt = null;
    this.selection = null;
    this.selectedKeys = [];
    this.compareOpen = false;
    this.listBusy = false;
    this.listError = '登录或权限已变更，请重新打开资源后读取指标。';
  };

  private recheckAccess = () => {
    this.invalidate();
    this.invalidated = false;
    this.initialized = false;
    void this.load();
  };

  private get resource() { return { type: this.resourceType, id: this.resourceId }; }

  async load(refreshAccess = true) {
    if (this.invalidated || !this.resourceId) return;
    this.latestRequest?.abort();
    const request = this.latestRequest = new AbortController();
    const resource = this.resource;
    this.listBusy = true;
    this.listError = '';
    try {
      const latest = await metricRequest<Latest>('latest', resource, request.signal, refreshAccess);
      if (request.signal.aborted) return;
      if (latest.resource.type !== resource.type || latest.resource.id !== resource.id || !Array.isArray(latest.metrics)) {
        throw new Error('LATEST_METRICS_CONTEXT');
      }
      this.latest = latest;
      void this.loadAttemptSummary(resource, request.signal);
      const validKeys = new Set(this.rows().filter(r => r.graph && this.canOpen(r)).map(r => r.key));
      this.selectedKeys = this.selectedKeys.filter(k => validKeys.has(k));
      if (!this.initialized) {
        this.initialized = true;
        this.restoreRoute();
      }
    } catch (error) {
      if (request.signal.aborted) return;
      if (isMetricAccessError(error)) this.invalidate();
      this.listError = metricReadError(error, '最新采集数据')
        + (this.latest ? `（保留 ${shortTime(this.latest.evaluated_at)} 的数据）` : '');
    } finally {
      if (!request.signal.aborted) this.listBusy = false;
    }
  }

  private async loadAttemptSummary(resource: { type: string; id: number }, signal: AbortSignal) {
    try {
      const attempts = await readCollectionAttempts(resource.type, resource.id);
      if (signal.aborted || this.resourceType !== resource.type || this.resourceId !== resource.id) return;
      this.latestAttempt = attempts[0] ?? null;
    } catch {
      // Non-critical diagnostic strip; ignore silently if unauthorized or unavailable.
    }
  }

  private rows(): Row[] {
    return (this.latest?.metrics ?? []).flatMap(metric => {
      const definition = metric.definition;
      const points = metric.series.length ? metric.series : [undefined];
      return points.map(point => {
        const dimensions = point?.dimensions ?? {};
        return {
          key: rowKey(definition.id, definition.semantic_version, dimensions),
          name: metricDisplayName(definition.id), metric, point, dimensions,
          graph: numeric.includes(definition.value_type)
            && ['gauge', 'counter'].includes(definition.kind) && (!point?.value || numeric.includes(point.value.encoding)),
        };
      });
    }).sort((a, b) => metricPurpose(a.metric.definition).localeCompare(metricPurpose(b.metric.definition), 'zh-CN')
      || a.name.localeCompare(b.name, 'zh-CN') || a.key.localeCompare(b.key));
  }

  private toggleCompareKey(key: string, checked: boolean) {
    if (checked) {
      if (this.selectedKeys.includes(key)) return;
      if (this.selectedKeys.length >= maxCompareItems) {
        showToast(`同屏对比最多选择 ${maxCompareItems} 项指标`, 'warning');
        this.requestUpdate();
        return;
      }
      this.selectedKeys = [...this.selectedKeys, key];
    } else {
      this.selectedKeys = this.selectedKeys.filter(item => item !== key);
    }
  }

  private async openCompare() {
    if (this.selectedKeys.length < 2) {
      showToast('请至少勾选 2 项数值型指标进行对比', 'warning');
      return;
    }
    this.compareOpen = true;
    this.compareLayout = 'auto';
    await this.loadCompare();
  }

  private closeCompare() {
    this.compareRequest?.abort();
    this.compareOpen = false;
    this.compareBusy = false;
  }

  private async loadCompare() {
    const selectedRows = this.rows().filter(row => this.selectedKeys.includes(row.key));
    if (selectedRows.length < 2 || this.invalidated) return;
    this.compareRequest?.abort();
    const request = this.compareRequest = new AbortController();
    const resource = this.resource;
    const range = rolling(Number(this.comparePreset));
    const bucket_ms = bucketMsFor(Date.parse(range.from), Date.parse(range.to));
    this.compareBusy = true;
    this.compareError = '';
    // Clear previous selection/window curves so a fetch failure never displays stale curves under new controls.
    this.compareEntries = [];
    this.compareLoadedRange = null;
    const presetLabel = comparePresets.find(([key]) => key === this.comparePreset)?.[1] ?? `${this.comparePreset} 小时`;
    try {
      const results = await Promise.all(selectedRows.map(async (row, idx): Promise<CompareEntry> => {
        const series = {
          metric: { id: row.metric.definition.id, semantic_version: row.metric.definition.semantic_version },
          dimensions: row.dimensions,
        };
        const res = await metricRequest<ResourceGraph>('query', {
          resource, series, history: true, include_retained_trends: true,
          from: range.from, to: range.to, bucket_ms,
        }, request.signal);
        const matched = res.metrics.find(m => m.definition.id === row.metric.definition.id
          && m.definition.semantic_version === row.metric.definition.semantic_version)?.series
          .find(item => dimensionKey(item.dimensions) === dimensionKey(row.dimensions));
        const unit = row.metric.definition.unit;
        const floating = row.metric.definition.value_type === 'float64';
        const buckets = matched?.buckets ?? [];
        const data = buckets.map(bucket => chartNumber(bucket.value, bucket.quality.status, bucket.unit === unit, floating));
        return {
          key: row.key,
          name: row.name,
          dimensions: dimensionText(row.dimensions),
          metricId: row.metric.definition.id,
          unit,
          color: compareColors[idx % compareColors.length],
          timeData: buckets.map(bucket => bucket.window.to),
          data,
          latestText: formatLatestText(row.point, row.metric.definition.id),
        };
      }));
      if (request.signal.aborted) return;
      this.compareEntries = results;
      this.compareLoadedRange = {
        from: range.from,
        to: range.to,
        presetLabel,
        metrics: results.map(e => e.dimensions ? `${e.name} (${e.dimensions})` : e.name),
      };
    } catch (error) {
      if (request.signal.aborted) return;
      if (isMetricAccessError(error)) {
        this.invalidate();
        return;
      }
      this.compareError = metricReadError(error, '多指标对比数据');
    } finally {
      if (!request.signal.aborted) this.compareBusy = false;
    }
  }

  private renderCompareDialog() {
    const entries = this.compareEntries;
    const uniqueUnits = [...new Set(entries.map(e => e.unit))];
    const effectiveMode: 'overlay' | 'facet' = this.compareLayout === 'auto'
      ? (uniqueUnits.length <= 1 ? 'overlay' : 'facet')
      : this.compareLayout;
    // Align all series onto the sorted union of actual bucket timestamps so metrics
    // with different retention bucket widths never plot at shifted times.
    const timeSet = new Set<string>();
    for (const entry of entries) {
      for (const ts of entry.timeData) timeSet.add(ts);
    }
    const commonTime = [...timeSet].sort((left, right) => {
      const lMs = Date.parse(left), rMs = Date.parse(right);
      if (Number.isFinite(lMs) && Number.isFinite(rMs)) return lMs - rMs;
      return left.localeCompare(right);
    });
    const alignedSeries = entries.map(entry => {
      const byTime = new Map<string, number | null>();
      entry.timeData.forEach((ts, i) => byTime.set(ts, entry.data[i] ?? null));
      const aligned = commonTime.map(ts => byTime.get(ts) ?? null);
      return {
        name: entry.dimensions ? `${entry.name} (${entry.dimensions})` : entry.name,
        data: aligned,
        color: entry.color,
        showSymbols: aligned.filter(v => v !== null).length <= 40,
      };
    });
    const commonUnit = uniqueUnits[0] ?? '';

    return html`<app-dialog .open=${this.compareOpen} size="wide" title=${`多指标趋势对比（${this.selectedKeys.length} 项）`} @app-dialog-close=${() => this.closeCompare()}>
      <div class="compare-toolbar">
        <div class="filter-pills" role="group" aria-label="对比时间范围">
          ${comparePresets.map(([key, label]) => html`
            <button type="button" aria-pressed=${String(this.comparePreset === key)}
              @click=${() => { this.comparePreset = key; void this.loadCompare(); }}>${label}</button>
          `)}
        </div>
        <div style="display:flex;align-items:center;gap:8px;">
          <span class="subtle">展示模式</span>
          <div class="filter-pills" role="group" aria-label="对比展示模式">
            <button type="button" aria-pressed=${String(effectiveMode === 'overlay')} @click=${() => { this.compareLayout = 'overlay'; }}>同图叠加</button>
            <button type="button" aria-pressed=${String(effectiveMode === 'facet')} @click=${() => { this.compareLayout = 'facet'; }}>联动分面</button>
          </div>
          <button class="btn btn-refresh" type="button" ?disabled=${this.compareBusy} @click=${() => void this.loadCompare()}>刷新</button>
        </div>
      </div>

      ${this.compareError ? html`<div class="error" role="alert" style="display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:12px;">
        <span>${this.compareError}</span>
        <button class="btn btn-sm" type="button" ?disabled=${this.compareBusy} @click=${() => void this.loadCompare()}>重试</button>
      </div>` : nothing}
      ${this.compareBusy ? html`<div class="skeleton loading" role="status" aria-label="正在加载对比趋势"></div>`
        : this.compareError ? nothing
        : !entries.length ? html`<app-empty-state title="暂无可对比数据" description="所选时段内未查询到有效趋势数据。"></app-empty-state>`
        : html`
          ${this.compareLoadedRange ? html`<p class="subtle" style="margin-bottom:10px;">当前曲线范围：${this.compareLoadedRange.presetLabel}（${timestamp(this.compareLoadedRange.from)} — ${timestamp(this.compareLoadedRange.to)}）· 指标：${this.compareLoadedRange.metrics.join('、')}</p>` : nothing}
          ${effectiveMode === 'overlay' ? html`
          ${uniqueUnits.length > 1 ? html`
            <div class="collector-alert" style="margin-bottom:12px;">
              <span>所选指标单位不同（${uniqueUnits.join(' / ')}），建议切换为「联动分面」避免量纲失真。</span>
              <button type="button" class="btn btn-sm" @click=${() => { this.compareLayout = 'facet'; }}>切到联动分面</button>
            </div>` : nothing}
          <metric-chart
            .title=${entries.map(e => e.dimensions ? `${e.name} (${e.dimensions})` : e.name).join(' / ')}
            .yAxisLabel=${uniqueUnits.length === 1 && commonUnit !== '1' ? commonUnit : ''}
            .height=${'340px'}
            .formatValue=${uniqueUnits.length === 1 ? (v: number) => metricValueText(v, commonUnit, entries[0].metricId) : undefined}
            .timeData=${commonTime}
            .series=${alignedSeries}
          ></metric-chart>
        ` : html`
          <div class="facet-grid">
            ${entries.map(e => html`
              <metric-chart compact
                .title=${`${e.name}${e.dimensions ? ` · ${e.dimensions}` : ''}（当前 ${e.latestText}）`}
                .yAxisLabel=${e.unit === '1' ? '' : e.unit}
                .height=${'220px'}
                .formatValue=${(v: number) => metricValueText(v, e.unit, e.metricId)}
                .timeData=${e.timeData}
                .series=${[{ name: e.name, data: e.data, color: e.color, showSymbols: e.data.filter(v => v !== null).length <= 30 }]}
              ></metric-chart>
            `)}
          </div>
        `}`}
      <div slot="footer">
        <button class="btn" type="button" @click=${() => this.closeCompare()}>关闭</button>
      </div>
    </app-dialog>`;
  }

  private restoreRoute = () => {
    if (!this.latest || this.invalidated) return;
    const params = new URL(location.href).searchParams;
    const metric = params.get('metric'), version = params.get('metricVersion');
    if (params.get('metricResource') !== `${this.resourceType}:${this.resourceId}` || !metric) {
      this.clearHistory();
      this.selection = null;
      return;
    }
    const dimension = params.get('metricDimensions');
    const row = this.rows().find(candidate => candidate.metric.definition.id === metric
      && (!version || candidate.metric.definition.semantic_version === version)
      && (!dimension || dimensionKey(candidate.dimensions) === dimension));
    if (!row || !this.canOpen(row)) {
      this.clearHistory();
      this.selection = null;
      this.listError = '链接指定的指标序列当前不可用，可从列表重新选择。';
      return;
    }
    const range = { from: params.get('metricFrom') ?? '', to: params.get('metricTo') ?? '' };
    if (validWindow(range, row.graph ? maxChartDays : maxDetailDays)) {
      this.window = normalizedWindow(range);
      this.preset = 'custom';
      this.setInputs();
    }
    if (this.selection?.point !== row.point) this.clearLatestEvidence();
    this.selection = row;
    this.mode = row.graph && params.get('metricView') !== 'values' ? 'graph' : 'values';
    void this.readHistory();
  };

  private setInputs() {
    this.fromInput = localInput(this.window.from);
    this.toInput = localInput(this.window.to);
  }

  private canOpen(row: Row) {
    return Boolean(row.point) || !row.metric.definition.dimensions?.keys.some(key => key.required);
  }

  private writeRoute(push = false) {
    const url = new URL(location.href);
    const { searchParams: p } = url;
    const row = this.selection;
    if (row) {
      p.set('metricResource', `${this.resourceType}:${this.resourceId}`);
      p.set('metric', row.metric.definition.id);
      p.set('metricVersion', row.metric.definition.semantic_version);
      p.set('metricDimensions', dimensionKey(row.dimensions));
      p.set('metricFrom', this.window.from);
      p.set('metricTo', this.window.to);
      p.set('metricView', this.mode);
      window.dispatchEvent(new CustomEvent('slide-resource-window', { detail: { ...this.resource, window: this.window } }));
    } else {
      for (const key of ['metric', 'metricVersion', 'metricDimensions', 'metricView']) p.delete(key);
    }
    history[push ? 'pushState' : 'replaceState'](history.state, '', url);
  }

  private async open(row: Row) {
    this.clearLatestEvidence();
    this.selection = row;
    this.preset = '60';
    this.window = rolling(60);
    this.mode = row.graph ? 'graph' : 'values';
    this.rangeError = '';
    this.writeRoute(true);
    void this.readHistory();
    await this.updateComplete;
    this.renderRoot.querySelector<HTMLElement>('.history-title h2')?.focus();
  }

  private async back() {
    const previous = this.selection?.key;
    this.clearHistory();
    this.selection = null;
    this.writeRoute();
    await this.updateComplete;
    const actions = Array.from(this.renderRoot.querySelectorAll<HTMLButtonElement>('button[data-metric-key]'));
    (actions.find(button => button.dataset.metricKey === previous) ?? this.renderRoot.querySelector<HTMLInputElement>('.search-input'))?.focus();
  }

  private clearHistory() {
    this.clearLatestEvidence();
    this.historyRequest?.abort();
    this.historyBusy = false;
    this.graph = null;
    this.historyPage = null;
    this.historyError = '';
    this.historyScope = ''; this.historyAt = '';
    this.cursorStack = [undefined];
  }

  private clearLatestEvidence() {
    this.evidenceRequest?.abort();
    this.latestEvidence = null;
  }

  private async readLatestEvidence(row: Row) {
    const point = row.point;
    const id = point?.observation_id;
    const at = Date.parse(point?.observed_at ?? '');
    if (!id || !Number.isFinite(at) || this.invalidated || this.selection !== row) return;
    this.evidenceRequest?.abort();
    const request = this.evidenceRequest = new AbortController();
    const resource = this.resource;
    const metric = { id: row.metric.definition.id, semantic_version: row.metric.definition.semantic_version };
    const from = new Date(at).toISOString(), to = new Date(at + 1).toISOString();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    const current = () => !request.signal.aborted && this.selection?.point === point
      && this.resourceType === resource.type && this.resourceId === resource.id;
    this.latestEvidence = { state: 'loading' };
    try {
      do {
        const page = await metricRequest<MetricObservationPage>('observations', {
          resource, metric, dimensions: row.dimensions, from, to,
          limit: historyPageSize, ...(cursor ? { cursor } : {}),
        }, request.signal);
        if (!current()) return;
        if (page.resource.type !== resource.type || page.resource.id !== resource.id
          || page.metric.id !== metric.id || page.metric.semantic_version !== metric.semantic_version
          || dimensionKey(page.dimensions) !== dimensionKey(row.dimensions)
          || page.window.from !== from || page.window.to !== to) throw new Error('METRIC_EVIDENCE_CONTEXT');
        const sample = page.observations.find(item => item.id === id && Date.parse(item.observed_at) === at);
        if (sample) {
          const sources = sample.sources.filter(source => source.id === id);
          this.latestEvidence = sources.length ? { state: 'ready', sample: { ...sample, sources } } : { state: 'missing' };
          return;
        }
        cursor = page.has_more ? page.next_cursor : undefined;
        if (page.has_more && (!cursor || cursors.has(cursor))) throw new Error('METRIC_EVIDENCE_CURSOR');
        if (cursor) cursors.add(cursor);
      } while (cursor);
      this.latestEvidence = { state: 'missing' };
    } catch (error) {
      if (!current()) return;
      const message = metricReadError(error, '采样来源');
      if (isMetricAccessError(error)) {
        this.invalidate();
        this.listError = message;
      } else {
        this.latestEvidence = { state: 'error', message };
      }
    }
  }

  private renderLatestEvidence(row: Row) {
    const point = row.point;
    if (!point) return renderMetricEvidence(row.metric.definition, row.dimensions);
    const evidence = this.latestEvidence;
    const sample = evidence?.state === 'ready' ? evidence.sample : {
      observed_at: point.observed_at, value: point.value, unit: point.unit, quality: point.quality, accuracy: point.accuracy,
    };
    const validIdentity = Boolean(point.observation_id && Number.isFinite(Date.parse(point.observed_at)));
    const status = !validIdentity ? html`<p>该读数缺少观测标识，暂无法读取来源。</p>`
      : evidence?.state === 'loading' ? html`<p role="status">正在读取来源…</p>`
      : evidence?.state === 'missing' ? html`<p role="status">此正式观测的来源不可读。</p>`
      : evidence?.state === 'error' ? html`<p class="error" role="alert">${evidence.message}</p>
        <button class="btn" @click=${() => void this.readLatestEvidence(row)}>重试</button>` : nothing;
    return renderMetricEvidence(row.metric.definition, row.dimensions, sample, {
      observation_id: point.observation_id, observed_at: sample.observed_at, quality: sample.quality, accuracy: sample.accuracy,
    }, { onOpen: () => { if (!this.latestEvidence && validIdentity) void this.readLatestEvidence(row); }, status });
  }

  private changePreset(preset: Preset) {
    this.preset = preset;
    this.rangeError = '';
    if (preset === 'custom') this.setInputs();
    else this.applyWindow(rolling(Number(preset)));
  }

  private applyCustom() {
    const range = { from: this.fromInput, to: this.toInput };
    if (!validWindow(range, windowDays(this.mode))) {
      this.rangeError = `请选择有效的开始和结束时间，范围最长 ${windowDays(this.mode)} 天。`;
      return;
    }
    this.applyWindow(normalizedWindow(range));
  }

  private applyWindow(range: Window) {
    this.window = range;
    this.rangeError = '';
    this.writeRoute();
    void this.readHistory();
  }

  private changeMode(mode: Mode) {
    if (mode === this.mode) return;
    this.mode = mode;
    this.rangeError = '';
    this.writeRoute();
    void this.readHistory();
  }

  private async readHistory(cursors: Array<string | undefined> = [undefined]) {
    const row = this.selection;
    if (!row || this.invalidated) return;
    this.historyRequest?.abort();
    const request = this.historyRequest = new AbortController();
    const { from, to } = this.window, { mode } = this;
    const series = { metric: { id: row.metric.definition.id, semantic_version: row.metric.definition.semantic_version }, dimensions: row.dimensions };
    const resource = this.resource;
    this.historyBusy = true;
    this.historyError = '';
    const scope = JSON.stringify([row.key, from, to, mode, cursors.at(-1)]);
    if (this.historyScope !== scope) {
      this.graph = null;
      this.historyPage = null;
      this.historyAt = '';
      this.historyScope = scope;
    }
    this.cursorStack = cursors;
    if (mode === 'values' && !validWindow(this.window, maxDetailDays)) {
      this.historyBusy = false;
      return;
    }
    try {
      if (mode === 'graph') {
        const result = await metricRequest<ResourceGraph>('query', {
          resource, series, history: true, include_retained_trends: true, from, to,
          bucket_ms: bucketMsFor(Date.parse(from), Date.parse(to)),
        }, request.signal);
        if (request.signal.aborted) return;
        if (result.window.from !== from || result.window.to !== to) throw new Error('METRIC_HISTORY_WINDOW');
        if (result.resource?.type !== resource.type || result.resource.id !== resource.id) throw new Error('METRIC_HISTORY_CONTEXT');
        this.graph = result;
      } else {
        const cursor = cursors.at(-1);
        const result = await metricRequest<HistoryPage>('observations', { resource, ...series, from, to,
          limit: historyPageSize, ...(cursor ? { cursor } : {}) }, request.signal);
        if (request.signal.aborted) return;
        if (result.window.from !== from || result.window.to !== to) throw new Error('METRIC_HISTORY_WINDOW');
        if (result.resource?.type !== resource.type || result.resource.id !== resource.id
          || result.metric?.id !== series.metric.id || result.metric.semantic_version !== series.metric.semantic_version
          || dimensionKey(result.dimensions) !== dimensionKey(row.dimensions)) throw new Error('METRIC_HISTORY_CONTEXT');
        this.historyPage = result;
      }
      this.historyAt = new Date().toISOString();
    } catch (error) {
      if (request.signal.aborted) return;
      if (isMetricAccessError(error)) {
        this.invalidate();
        this.listError = metricReadError(error, '指标历史');
      } else {
        this.historyError = metricReadError(error, '指标历史')
          + (this.historyAt ? `（保留 ${shortTime(this.historyAt)} 的数据）` : '');
      }
    } finally {
      if (!request.signal.aborted) this.historyBusy = false;
    }
  }

  private renderStatusCell(row: Row) {
    const point = row.point;
    if (row.metric.state !== 'available') {
      return html`<app-badge variant="warn" title=${stateLabels[row.metric.state] ?? row.metric.state}>${stateLabels[row.metric.state] ?? row.metric.state}</app-badge>`;
    }
    if (!point) {
      return this.canOpen(row)
        ? html`<app-badge variant="muted">暂无采样</app-badge>`
        : html`<app-badge variant="muted" title="等待自动发现对应实例维度">待发现维度</app-badge>`;
    }
    if (point.freshness !== 'fresh') {
      return html`<app-badge variant="warn" title=${`最近采样于 ${timestamp(point.observed_at)}`}>旧值</app-badge>`;
    }
    if (point.quality.status !== 'good') {
      return html`<app-badge variant="warn" title=${point.quality.reason || '采样质量降级'}>${qualityLabels[point.quality.status] ?? point.quality.status}</app-badge>`;
    }
    if (point.accuracy !== 'exact') {
      return html`<app-badge variant="warn" title="统计估算值">${qualityLabels[point.accuracy] ?? point.accuracy}</app-badge>`;
    }
    return html`<span class="subtle">—</span>`;
  }

  private renderCollectorAlert() {
    const attempt = this.latestAttempt;
    if (!attempt || !['partial', 'failed'].includes(attempt.status)) return nothing;
    const isFailed = attempt.status === 'failed';
    const timeLabel = attempt.ended_at ? shortTime(attempt.ended_at) : shortTime(attempt.started_at);
    return html`<div class="collector-alert" role="status">
      <div class="collector-alert__left">
        <app-badge variant=${isFailed ? 'danger' : 'warn'}>${isFailed ? '最近采集失败' : '采集部分降级'}</app-badge>
        <span>最近一次采集（${timeLabel}）${isFailed ? '执行失败' : '部分采集项未成功'}。</span>
      </div>
      ${attempt.error ? html`<button type="button" class="btn-ghost btn-sm" @click=${() => { this.showAttemptDetail = !this.showAttemptDetail; }}>${this.showAttemptDetail ? '收起报错' : '查看报错'}</button>` : nothing}
      ${this.showAttemptDetail && attempt.error ? html`<div class="collector-alert__detail">${attempt.error}${attempt.evidence_code ? ` (${attempt.evidence_code})` : ''}</div>` : nothing}
    </div>`;
  }

  private renderLatest() {
    const rows = this.rows();
    const attentionCount = rows.filter(needsAttention).length;
    const query = this.search.trim().toLowerCase();
    const filtered = rows.filter(row => {
      if (this.statusFilter === 'attention' && !needsAttention(row)) return false;
      if (!query) return true;
      return `${row.name} ${row.metric.definition.id} ${dimensionText(row.dimensions)}`.toLowerCase().includes(query);
    });
    const page = Math.min(this.listPage, Math.max(0, Math.ceil(filtered.length / pageSize) - 1));
    const shown = filtered.slice(page * pageSize, (page + 1) * pageSize);
    const selectedCount = this.selectedKeys.length;
    return html`<div class="stack">
      ${this.renderCollectorAlert()}
      ${this.listError ? html`<p class="error" role="alert">${this.listError}</p>` : nothing}
      ${this.latest ? html`<app-card>
        <div class="stack">
          <div class="toolbar">
            <div class="toolbar-left">
              ${rows.length > 0 ? html`
                <input class="search-input" type="search" aria-label="搜索指标" placeholder="搜索指标名称、标识或维度…" .value=${this.search}
                  @input=${(event: Event) => { this.search = (event.target as HTMLInputElement).value; this.listPage = 0; }}>
                <div class="filter-pills" role="group" aria-label="状态筛选">
                  <button type="button" aria-pressed=${String(this.statusFilter === 'all')} @click=${() => { this.statusFilter = 'all'; this.listPage = 0; }}>全部 (${rows.length})</button>
                  <button type="button" aria-pressed=${String(this.statusFilter === 'attention')} @click=${() => { this.statusFilter = 'attention'; this.listPage = 0; }}>需关注 (${attentionCount})</button>
                </div>` : nothing}
              <span class="subtle">${selectedCount > 0 ? `已选 ${selectedCount} 项（最多 ${maxCompareItems} 项）` : `更新于 ${shortTime(this.latest.evaluated_at)}`}</span>
            </div>
            <div class="toolbar-right">
              ${rows.length > 0 ? html`
                <button type="button" class="btn-primary btn-sm" ?disabled=${selectedCount < 2} @click=${() => void this.openCompare()}>
                  对比趋势图${selectedCount > 0 ? ` (${selectedCount})` : ''}
                </button>
                ${selectedCount > 0 ? html`<button type="button" class="btn-ghost btn-sm" @click=${() => { this.selectedKeys = []; }}>清空勾选</button>` : nothing}
              ` : nothing}
              <button type="button" class="btn btn-sm" ?disabled=${this.invalidated} @click=${() => {
                if (!this.studyLoaded) { this.studyLoaded = true; void import('./semantic-metrics.js'); }
                this.studyOpen = true;
              }}>历史研究</button>
              <button class="btn btn-refresh" aria-busy=${String(this.listBusy)} ?disabled=${this.listBusy || this.invalidated} @click=${() => void this.load()}>刷新</button>
            </div>
          </div>

          ${shown.length ? html`<app-data-table .dense=${true} .columns=${[
            { key: 'compare', label: '对比', width: '50px', textAlign: 'center' },
            { key: 'name', label: '指标' },
            { key: 'value', label: '最新值', width: '150px' },
            { key: 'time', label: '采样时间', width: '175px' },
            { key: 'state', label: '状态提示', width: '130px' },
            { key: 'action', label: '历史', width: '92px', textAlign: 'right' },
          ]} .rows=${shown.map(row => {
            const point = row.point, dimensions = dimensionText(row.dimensions);
            const canCompare = row.graph && this.canOpen(row) && Boolean(point);
            const checked = this.selectedKeys.includes(row.key);
            return {
              compare: html`<input type="checkbox" class="compare-checkbox" aria-label=${`选择 ${row.name} 进行趋势对比`}
                .checked=${checked} ?disabled=${!canCompare}
                title=${canCompare ? '勾选 2–4 项进行同屏对比' : '非数值指标或暂无采样，不可对比'}
                @change=${(e: Event) => this.toggleCompareKey(row.key, (e.target as HTMLInputElement).checked)}>`,
              name: html`<span class="name" title=${row.metric.definition.meaning}>${row.name}</span>
                <span class="dimension">${metricPurpose(row.metric.definition)}${dimensions ? ` · ${dimensions}` : ''}</span>`,
              value: displayValue(point, row.metric.definition.id),
              time: point ? html`<time datetime=${point.observed_at} title=${point.observed_at}>${timestamp(point.observed_at)}</time>` : html`<span class="subtle">—</span>`,
              state: this.renderStatusCell(row),
              action: this.canOpen(row) ? html`<button class="btn-ghost btn-sm" data-metric-key=${row.key} title=${row.name}
                aria-label=${`${row.graph ? '图形' : '历史记录'} · ${row.name}${dimensions ? ` · ${dimensions}` : ''}`}
                @click=${() => void this.open(row)}>${row.graph ? '图形' : '历史'}</button>` : html`<span class="subtle">—</span>`,
            };
          })}></app-data-table>` : html`<div>
            <app-empty-state
              title=${rows.length ? '没有匹配的指标' : '暂无采集数据'}
              description=${rows.length ? '可调整搜索关键词或状态筛选。'
                : this.slideMonitoring ? '配置监控模板并确保连通后即可自动采集。' : '该视图暂无可展示的指标样本。'}>
            </app-empty-state>
            ${!rows.length && this.slideMonitoring ? html`<div class="empty-actions"><button class="btn-primary btn-sm" type="button" @click=${() => this.dispatchEvent(new CustomEvent('open-collection-config', { bubbles: true, composed: true }))}>配置监控</button></div>` : nothing}
          </div>`}

          ${filtered.length > pageSize ? html`<div class="pagination">
            <span class="subtle">第 ${page + 1} / ${Math.ceil(filtered.length / pageSize)} 页（共 ${filtered.length} 项）</span>
            <button class="btn btn-sm" ?disabled=${page === 0} @click=${() => { this.listPage = page - 1; }}>上一页</button>
            <button class="btn btn-sm" ?disabled=${(page + 1) * pageSize >= filtered.length} @click=${() => { this.listPage = page + 1; }}>下一页</button>
          </div>` : nothing}
        </div>
      </app-card>` : this.listBusy ? html`<div class="skeleton loading" role="status" aria-label="正在读取最新采集数据"></div>` : nothing}
      ${this.renderCompareDialog()}
      <app-dialog .open=${this.studyOpen} size="xl" title="历史研究与规则核对" @app-dialog-close=${() => { this.studyOpen = false; }}>
        ${this.studyOpen ? html`<semantic-metrics .resourceType=${this.resourceType} .resourceId=${this.resourceId}></semantic-metrics>` : nothing}
      </app-dialog>
    </div>`;
  }

  private renderGraph(row: Row) {
    if (!this.graph) return nothing;
    const series = this.graph.metrics.find(metric => metric.definition.id === row.metric.definition.id
      && metric.definition.semantic_version === row.metric.definition.semantic_version)?.series
      .find(item => dimensionKey(item.dimensions) === dimensionKey(row.dimensions));
    const unit = row.metric.definition.unit;
    const floating = row.metric.definition.value_type === 'float64';
    const points = series?.buckets ?? [];
    const data = points.map(bucket => chartNumber(bucket.value, bucket.quality.status, bucket.unit === unit, floating));
    const trendMarkers = points.map(bucket => bucket.value === null && bucket.retained_sample_count
      ? chartNumber(bucket.stats?.avg ?? null, 'partial', bucket.unit === unit, floating) : null);
    const hasMarkers = trendMarkers.some(value => value !== null);
    if (!hasMarkers && !data.some(value => value !== null)) return this.historyBusy || this.historyError ? nothing : html`<app-empty-state title="该时段暂无趋势数据"
      description="可调整时间范围，或切换到「原始值」核对记录。"></app-empty-state>`;
    const bounds = (values: MetricSeries['data'], trend = false) => {
      const bound = (side: 'min' | 'max') => points.map((bucket, index) => values[index] === null ? null
        : chartNumber(bucket.stats?.[side] ?? null, trend ? 'partial' : bucket.quality.status, bucket.unit === unit, floating));
      const min = bound('min'), max = bound('max');
      return min.some((value, index) => value !== null && max[index] !== null && value !== max[index]) ? { min, max } : {};
    };
    const showSymbols = data.filter(value => value !== null).length <= 60;
    const hasTrends = hasMarkers || points.some((bucket, index) => data[index] !== null && bucket.retained_sample_count);
    const chartSeries: MetricSeries[] = [{ name: row.name, data, showSymbols, showIsolatedPoints: hasTrends, ...bounds(data) }];
    if (hasMarkers) chartSeries.push({ name: '归档趋势均值', data: trendMarkers,
      pointsOnly: true, showSymbols: true, showIsolatedPoints: true, ...bounds(trendMarkers, true) });
    return html`<metric-chart .title=${row.name} .yAxisLabel=${unit === '1' ? '' : unit} .height=${'320px'}
      .formatValue=${(value: number) => metricValueText(value, unit, row.metric.definition.id)}
      .timeData=${points.map(bucket => bucket.window.to)}
      .series=${chartSeries}></metric-chart>`;
  }

  private renderValues(row: Row) {
    if (!validWindow(this.window, maxDetailDays)) return html`<app-empty-state title="原始值查询最长支持 31 天"
      description="请选择更短的时间范围查看明细。"></app-empty-state>`;
    const data = this.historyPage;
    if (!data) return nothing;
    if (!data.observations.length) return this.historyBusy || this.historyError ? nothing : html`<app-empty-state title="该时段暂无原始采样"
      description="可调整时间范围后重新查询。"></app-empty-state>`;
    return html`<app-data-table .dense=${true} .columns=${[
      { key: 'time', label: '采样时间', width: '206px' }, { key: 'value', label: '数值' },
      { key: 'quality', label: '状态', width: '130px' },
    ]} .rows=${data.observations.map(sample => ({
      time: html`<time datetime=${sample.observed_at} title=${sample.observed_at}>${timestamp(sample.observed_at)}</time>`,
      value: html`${displayValue(sample, row.metric.definition.id, true)}
        ${renderMetricEvidence(row.metric.definition, row.dimensions, sample, { observation_id: sample.id, observed_at: sample.observed_at, quality: sample.quality, accuracy: sample.accuracy })}`,
      quality: sample.quality.status === 'good' && sample.accuracy === 'exact'
        ? html`<span class="subtle">—</span>`
        : html`<app-badge variant="warn">${qualityLabels[sample.quality.status] ?? sample.quality.status}</app-badge>`,
    }))}></app-data-table>
    <div class="pagination">
      <span class="subtle">共 ${data.total} 条 · 第 ${this.cursorStack.length} 页</span>
      <button class="btn btn-sm" ?disabled=${this.cursorStack.length === 1} @click=${() => void this.readHistory(this.cursorStack.slice(0, -1))}>上一页</button>
      <button class="btn btn-sm" ?disabled=${!data.has_more || !data.next_cursor} @click=${() => void this.readHistory([...this.cursorStack, data.next_cursor])}>下一页</button>
    </div>`;
  }

  private renderHistory(row: Row) {
    const dimensions = dimensionText(row.dimensions);
    return html`<div class="stack">
      <div class="history-title">
        <button class="btn btn-sm" @click=${() => void this.back()}>← 返回指标列表</button>
        <div><h2 tabindex="-1">${row.name}</h2>${dimensions ? html`<span class="dimension">${dimensions}</span>` : nothing}</div>
      </div>
      <app-card><div class="stack">
        <form class="toolbar" @submit=${(event: Event) => { event.preventDefault(); this.applyCustom(); }}>
          <div class="toolbar-left">
            <label>时间范围<select .value=${this.preset} @change=${(event: Event) => this.changePreset((event.target as HTMLSelectElement).value as Preset)}>
              ${presets.map(([key, label]) => html`<option value=${key} ?selected=${key === this.preset}
                ?disabled=${key === '129600' && this.mode === 'values'}>${label}</option>`)}
            </select></label>
            ${this.preset === 'custom' ? html`<label>开始<input type="datetime-local" required .value=${this.fromInput}
              @input=${(e: Event) => { this.fromInput = (e.target as HTMLInputElement).value; }}></label>
              <label>结束<input type="datetime-local" required .value=${this.toInput}
                @input=${(e: Event) => { this.toInput = (e.target as HTMLInputElement).value; }}></label>
              <button class="btn-primary btn-sm" type="submit">应用</button>` : nothing}
            ${row.graph ? html`<div class="filter-pills" role="group" aria-label="查看方式">
              <button type="button" aria-pressed=${String(this.mode === 'graph')} @click=${() => this.changeMode('graph')}>趋势图</button>
              <button type="button" aria-pressed=${String(this.mode === 'values')} @click=${() => this.changeMode('values')}>原始值</button>
            </div>` : nothing}
          </div>
          <div class="toolbar-right">
            <span class="window">${timestamp(this.window.from)} — ${timestamp(this.window.to)}</span>
            <button class="btn btn-refresh" type="button" ?disabled=${this.historyBusy} @click=${() => this.preset === 'custom'
              ? void this.readHistory() : this.applyWindow(rolling(Number(this.preset)))}>刷新</button>
          </div>
        </form>
        ${this.rangeError ? html`<p class="error" role="alert">${this.rangeError}</p>` : nothing}
        ${this.historyError ? html`<p class="error" role="alert">${this.historyError}</p>
          <button class="btn btn-sm" @click=${() => void this.readHistory(this.cursorStack)}>重试</button>` : nothing}
        ${this.historyBusy ? html`<div class="skeleton loading" role="status" aria-label="正在加载趋势数据"></div>` : nothing}
        ${this.mode === 'graph' ? this.renderGraph(row) : this.renderValues(row)}
        ${keyed(row.point, this.renderLatestEvidence(row))}
      </div></app-card>
    </div>`;
  }

  override render() {
    return this.selection ? this.renderHistory(this.selection) : this.renderLatest();
  }
}
