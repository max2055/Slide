import { LitElement, css, html, nothing, type PropertyValues, type TemplateResult } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.ts';
import { sharedSkeletonStyles } from '../../styles/shared-skeleton-styles.ts';
import './app-badge.ts';
import './app-data-table.js';
import type { Column as DataTableColumn } from './app-data-table.js';
import './app-empty-state.js';

export interface HertzBeatMetricColumn { id: string; label: string; unit: string | null; type: 'number' | 'text'; historyMetricId?: string; }
export interface HertzBeatMetricGroup { id: string; label: string; columns: readonly HertzBeatMetricColumn[]; priority?: number; visible?: boolean; }
export interface HertzBeatMetricGroupRow { dimension: string | null; values: ReadonlyArray<number | string | null>; }
export type HertzBeatMetricGroupFetchResult =
  | { status: 'available' | 'empty' | 'stale' | 'unknown'; time: number | null; staleAfterMs?: number | null; rows: readonly HertzBeatMetricGroupRow[]; truncated?: boolean; catalogChanged?: false; }
  | { catalogChanged: true };
export type HertzBeatMetricGroupFetcher = (groupId: string, context: { catalogRevision?: string; signal: AbortSignal }) => Promise<HertzBeatMetricGroupFetchResult>;
export interface FormattedMetricValue { text: string; title?: string; missing?: boolean; percent?: number; rawPercent?: number; isNumeric?: boolean; }
interface GroupRuntimeState { status: 'available' | 'empty' | 'stale' | 'unknown' | 'error'; time: number | null; staleAfterMs: number | null; rows: readonly HertzBeatMetricGroupRow[]; truncated?: boolean; reason?: string; catalogStale?: boolean; }

const DEFAULT_CONCURRENCY = 5;
const numberFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const BYTE_UNIT_FACTORS: Readonly<Record<string, number>> = {
  B: 1, byte: 1, bytes: 1, KB: 1024, KiB: 1024, MB: 1024 ** 2, MiB: 1024 ** 2, MByte: 1024 ** 2, Mb: 1024 ** 2,
  GB: 1024 ** 3, GiB: 1024 ** 3, TB: 1024 ** 4, TiB: 1024 ** 4,
};
const BYTE_UNIT_LABELS = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'] as const;
const DURATION_UNITS = new Set(['s', 'sec']);

export function formatMetricTimestamp(ms: number | null): string {
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? new Date(ms).toLocaleString('zh-CN', { hour12: false }) : '未知';
}

function formatByteQuantity(bytes: number): string {
  let value = Math.abs(bytes), index = 0;
  while (value >= 1024 && index < BYTE_UNIT_LABELS.length - 1) { value /= 1024; index += 1; }
  return `${bytes < 0 ? '-' : ''}${numberFormat.format(value)} ${BYTE_UNIT_LABELS[index]}`;
}

function formatDurationSeconds(seconds: number): string {
  if (seconds < 60) return `${numberFormat.format(seconds)} 秒`;
  const total = Math.floor(seconds);
  const days = Math.floor(total / 86_400), hours = Math.floor((total % 86_400) / 3_600), minutes = Math.floor((total % 3_600) / 60), secs = total % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days} 天`);
  if (hours > 0) parts.push(`${hours} 小时`);
  if (minutes > 0 && parts.length < 3) parts.push(`${minutes} 分`);
  if (secs > 0 && parts.length < 3 && days === 0) parts.push(`${secs} 秒`);
  return parts.join(' ') || `${numberFormat.format(seconds)} 秒`;
}

function parseNumeric(raw: number | string, unit: string | null): { num: number; rawText: string; plainDigits: boolean } | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? { num: raw, rawText: String(raw), plainDigits: false } : null;
  const trimmed = raw.trim();
  const stripped = unit === '%' && trimmed.endsWith('%') ? trimmed.slice(0, -1).trim() : trimmed;
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(stripped)) return null;
  const num = Number(stripped);
  return Number.isFinite(num) ? { num, rawText: stripped, plainDigits: /^-?\d+(?:\.\d+)?$/u.test(stripped) } : null;
}

export function formatMetricValue(
  raw: number | string | null | undefined,
  type: 'number' | 'text',
  unit: string | null,
  missingLabel: '未采集' | '未知' = '未采集',
): FormattedMetricValue {
  if (raw === null || raw === undefined) return { text: missingLabel, missing: true };
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '&nbsp;') return { text: missingLabel, missing: true };
    if (/^(?:nan|[+-]?infinity)$/iu.test(trimmed)) return { text: '未知', missing: true };
  } else if (!Number.isFinite(raw)) {
    return { text: '未知', missing: true };
  }
  const trimmedUnit = unit?.trim() || null;
  if (type === 'number' || (trimmedUnit && (trimmedUnit === '%' || trimmedUnit === 'ms' || DURATION_UNITS.has(trimmedUnit) || Object.hasOwn(BYTE_UNIT_FACTORS, trimmedUnit)))) {
    const parsed = parseNumeric(raw, unit);
    if (!parsed) {
      if (type === 'number') return { text: '未知', title: String(raw).trim(), missing: true };
    } else {
      const { num, rawText, plainDigits } = parsed;
      if (trimmedUnit && Object.hasOwn(BYTE_UNIT_FACTORS, trimmedUnit)) {
        const bytes = num * BYTE_UNIT_FACTORS[trimmedUnit];
        if (!Number.isFinite(bytes)) return { text: `${rawText} ${trimmedUnit}`, isNumeric: true };
        const text = formatByteQuantity(bytes);
        return { text, ...(text !== `${numberFormat.format(num)} ${trimmedUnit}` ? { title: `原始值：${rawText} ${trimmedUnit}` } : {}), isNumeric: true };
      }
      if (trimmedUnit && DURATION_UNITS.has(trimmedUnit)) return { text: formatDurationSeconds(num), title: `原始值：${rawText} ${trimmedUnit}`, isNumeric: true };
      if (trimmedUnit === '%') return { text: `${numberFormat.format(num)}%`, percent: Math.max(0, Math.min(100, num)), rawPercent: num, isNumeric: true };
      const formatted = plainDigits && rawText.replace(/[-.]/g, '').length > 15 ? rawText : numberFormat.format(num);
      return { text: trimmedUnit ? `${formatted} ${trimmedUnit}` : formatted, isNumeric: true };
    }
  }
  const text = String(raw).trim(), display = unit ? `${text} ${unit}` : text;
  return { text: display, ...(display.length > 36 ? { title: display } : {}), isNumeric: false };
}

function sanitizeErrorReason(error: unknown): string {
  const msg = error instanceof Error ? error.message.trim() : '';
  return (/^HTTP \d{3}$/u.test(msg) || msg === '响应格式无效' || msg === '资源标识无效') ? msg : '读取失败';
}

export function selectVisibleMetricGroups(groups: readonly HertzBeatMetricGroup[], hiddenGroupIds?: ReadonlySet<string> | readonly string[]): HertzBeatMetricGroup[] {
  const hidden = !hiddenGroupIds ? new Set<string>() : hiddenGroupIds instanceof Set ? hiddenGroupIds : new Set(hiddenGroupIds);
  const rank = (g: HertzBeatMetricGroup) => typeof g.priority === 'number' && Number.isFinite(g.priority) ? g.priority : Number.MAX_SAFE_INTEGER;
  return groups.map((group, index) => ({ group, index }))
    .filter(({ group }) => group.visible !== false && !hidden.has(group.id))
    .sort((a, b) => rank(a.group) - rank(b.group) || a.index - b.index)
    .map(({ group }) => group);
}

@customElement('hertzbeat-metric-groups')
export class HertzbeatMetricGroups extends LitElement {
  @property({ attribute: false }) groups: readonly HertzBeatMetricGroup[] = [];
  @property({ attribute: false }) catalogRevision?: string;
  @property({ attribute: false }) fetcher?: HertzBeatMetricGroupFetcher;
  @property({ attribute: false }) hiddenGroupIds?: ReadonlySet<string> | readonly string[];
  @property({ type: Number }) concurrency = DEFAULT_CONCURRENCY;
  @property({ type: Boolean }) active = true;
  @property({ type: Number }) fetchKey = 0;
  @property({ type: Number }) resetKey = 0;
  @property({ type: Boolean }) compactSingleMetrics = false;
  @property() emptyMessage = '该监控任务暂无可展示的实时指标组。';
  @state() private groupStates: Record<string, GroupRuntimeState> = {};

  private requestSeq = 0;
  private catalogChangedSeq = -1;
  private abortController: AbortController | null = null;
  private lastResetKey: number | undefined = undefined;
  private lastStartedBatchKey = '';
  private lastReportedSampleTime: number | null = null;

  static override styles = [sharedBtnStyles, sharedSkeletonStyles, css`
    :host { display: block; min-width: 0; max-width: 100%; }
    .groups-stack { display: flex; flex-direction: column; gap: var(--space-md); min-width: 0; max-width: 100%; }
    .groups-compact-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(200px, 100%), 1fr)); gap: var(--space-md); min-width: 0; max-width: 100%; align-items: stretch; }
    .group { border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--bg-elevated); overflow: hidden; min-width: 0; max-width: 100%; }
    .group--compact { display: flex; flex-direction: column; }
    .group--compact .group-header { align-items: flex-start; gap: var(--space-xs) var(--space-sm); }
    .group--compact .group-meta { gap: var(--space-xs) var(--space-sm); min-width: 0; }
    .group--compact .group-time { white-space: normal; overflow-wrap: anywhere; }
    .group--compact .group-body { flex: 1; display: flex; flex-direction: column; justify-content: center; padding: var(--space-md); }
    .group--compact .kv-grid { display: block; }
    .group--compact .kv-item, .group--compact .skeleton-kv { border: none; border-radius: 0; background: transparent; padding: 0; }
    .group--compact .kv-value { font-size: var(--text-lg); }
    .group--compact .kv-value--text { font-size: var(--text-md); }
    .group--compact .kv-value--missing { font-size: var(--text-sm); }
    .group-header { display: flex; align-items: center; justify-content: space-between; gap: var(--space-sm); flex-wrap: wrap; padding: var(--space-sm) var(--space-md); background: var(--panel-strong); border-bottom: 1px solid var(--border); }
    .group-title { margin: 0; font-size: var(--text-base); font-weight: 600; color: var(--text-strong); line-height: 1.4; }
    .group-meta { display: flex; align-items: center; gap: var(--space-sm); flex-wrap: wrap; font-size: var(--text-xs); color: var(--muted); }
    .group-time { font-variant-numeric: tabular-nums; white-space: nowrap; }
    .group-body { padding: var(--space-md); min-width: 0; max-width: 100%; }
    .group-body--table { padding: 0; }
    .kv-grid { margin: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(156px, 1fr)); gap: var(--space-sm); min-width: 0; }
    .kv-item, .skeleton-kv { display: flex; flex-direction: column; padding: var(--space-sm) var(--space-md); border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--panel-strong); min-width: 0; }
    .kv-item { gap: var(--space-xs); }
    .skeleton-kv { gap: var(--space-sm); }
    .kv-label { font-size: var(--text-xs); color: var(--muted); font-weight: 500; line-height: 1.35; overflow-wrap: anywhere; }
    .kv-value { margin: 0; font-size: var(--text-md); font-weight: 600; color: var(--text-strong); line-height: 1.35; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
    .kv-value--text { font-size: var(--text-base); font-weight: 500; }
    .kv-value--missing { font-size: var(--text-sm); font-weight: 400; color: var(--muted); }
    .kv-bar { height: 4px; border-radius: var(--radius-full); background: var(--border); overflow: hidden; margin-top: 2px; }
    .kv-bar__fill { height: 100%; border-radius: var(--radius-full); background: var(--accent-solid); }
    .table-scroll { max-width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; }
    .table-scroll:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
    .table-scroll app-data-table .data-table { width: max-content; min-width: 100%; border-collapse: collapse; }
    .table-scroll app-data-table .data-table th { white-space: nowrap; font-size: var(--text-xs); font-weight: 600; padding: var(--space-sm) var(--space-md); background: var(--bg-muted); color: var(--muted-strong); }
    .table-scroll app-data-table .data-table td { white-space: nowrap; font-size: var(--text-sm); padding: var(--space-sm) var(--space-md); color: var(--text); font-variant-numeric: tabular-nums; }
    .table-scroll app-data-table .data-table tbody tr:last-child td { border-bottom: none; }
    .cell-text { display: inline-block; max-width: 280px; overflow: hidden; text-overflow: ellipsis; vertical-align: bottom; }
    .cell-missing { color: var(--muted); font-weight: 400; }
    .group-state { display: flex; align-items: center; justify-content: space-between; gap: var(--space-sm); flex-wrap: wrap; font-size: var(--text-sm); color: var(--muted); line-height: 1.5; }
    .group-state--error { color: var(--danger); }
  `];

  override disconnectedCallback(): void {
    this.requestSeq += 1;
    this.abortController?.abort();
    this.abortController = null;
    this.lastStartedBatchKey = '';
    super.disconnectedCallback();
  }

  override connectedCallback(): void {
    super.connectedCallback();
    if (this.hasUpdated) this.requestUpdate();
  }

  override willUpdate(changed: PropertyValues): void {
    const visible = selectVisibleMetricGroups(this.groups, this.hiddenGroupIds);
    const resetChanged = this.lastResetKey === undefined || this.resetKey !== this.lastResetKey;
    const revisionChanged = changed.has('catalogRevision') && changed.get('catalogRevision') !== this.catalogRevision;
    if (resetChanged || revisionChanged) {
      this.lastResetKey = this.resetKey;
      this.abortController?.abort(); this.abortController = null;
      this.requestSeq += 1; this.lastStartedBatchKey = '';
      if (Object.keys(this.groupStates).length > 0) this.groupStates = {};
      this.reportSampleTime();
    } else if (changed.has('groups') || changed.has('hiddenGroupIds')) {
      const visibleSet = new Set(visible.map(g => g.id));
      const entries = Object.entries(this.groupStates).filter(([id]) => visibleSet.has(id));
      if (entries.length !== Object.keys(this.groupStates).length) {
        this.groupStates = Object.fromEntries(entries);
        this.reportSampleTime();
      }
    }
    if (this.active && this.fetcher && visible.length > 0) {
      const batchKey = `${this.resetKey}|${this.fetchKey}|${this.catalogRevision ?? ''}|${visible.map(g => g.id).join(',')}`;
      if (batchKey !== this.lastStartedBatchKey) { this.lastStartedBatchKey = batchKey; void this.runBatch(visible); }
    } else if (visible.length === 0) {
      this.abortController?.abort(); this.abortController = null; this.lastStartedBatchKey = '';
    }
  }

  private get effectiveConcurrency(): number {
    const raw = Number.isFinite(this.concurrency) ? Math.floor(this.concurrency) : DEFAULT_CONCURRENCY;
    return Math.max(1, Math.min(6, raw || DEFAULT_CONCURRENCY));
  }

  private reportSampleTime(): void {
    let newest: number | null = null;
    for (const entry of Object.values(this.groupStates)) {
      if (entry.time !== null && (newest === null || entry.time > newest)) newest = entry.time;
    }
    if (newest !== this.lastReportedSampleTime) {
      this.lastReportedSampleTime = newest;
      this.dispatchEvent(new CustomEvent<number | null>('sample-time-change', { detail: newest, bubbles: true, composed: true }));
    }
  }

  private handleBatchCatalogChanged(seq: number, triggerGroupId: string, controller: AbortController, visible: readonly HertzBeatMetricGroup[] = selectVisibleMetricGroups(this.groups, this.hiddenGroupIds)): void {
    if (seq !== this.requestSeq) return;
    const isFirst = this.catalogChangedSeq !== seq;
    this.catalogChangedSeq = seq;
    controller.abort();
    const next: Record<string, GroupRuntimeState> = { ...this.groupStates };
    let changed = false;
    for (const group of visible) {
      if (group.id === triggerGroupId || !Object.hasOwn(next, group.id)) {
        next[group.id] = { status: 'error', time: null, staleAfterMs: null, rows: [], reason: '监控模板已变更，请刷新重试', catalogStale: true };
        changed = true;
      }
    }
    if (changed) { this.groupStates = next; this.reportSampleTime(); }
    if (isFirst) this.dispatchEvent(new CustomEvent<void>('catalog-changed', { bubbles: true, composed: true }));
  }

  private async runBatch(visible: readonly HertzBeatMetricGroup[]): Promise<void> {
    this.abortController?.abort();
    const controller = new AbortController();
    this.abortController = controller;
    const seq = ++this.requestSeq, fetcher = this.fetcher;
    if (!fetcher) return;
    let cursor = 0;
    const worker = async () => {
      while (cursor < visible.length && !controller.signal.aborted && this.catalogChangedSeq !== seq && seq === this.requestSeq) {
        const group = visible[cursor++];
        await this.fetchSingle(group.id, fetcher, this.catalogRevision, controller.signal, seq, () => this.handleBatchCatalogChanged(seq, group.id, controller, visible));
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.effectiveConcurrency, visible.length) }, worker));
  }

  private async fetchSingle(groupId: string, fetcher: HertzBeatMetricGroupFetcher, catalogRevision: string | undefined, signal: AbortSignal, seq: number, onCatalogChanged: () => void): Promise<void> {
    try {
      const result = await fetcher(groupId, { catalogRevision, signal });
      if (seq !== this.requestSeq || signal.aborted) return;
      if ('catalogChanged' in result && result.catalogChanged === true) { onCatalogChanged(); return; }
      this.groupStates = {
        ...this.groupStates,
        [groupId]: {
          status: result.status,
          time: typeof result.time === 'number' && Number.isFinite(result.time) ? result.time : null,
          staleAfterMs: typeof result.staleAfterMs === 'number' && Number.isFinite(result.staleAfterMs) ? result.staleAfterMs : null,
          rows: Array.isArray(result.rows) ? result.rows : [],
          ...(result.truncated === true ? { truncated: true } : {}),
        },
      };
      this.reportSampleTime();
    } catch (error) {
      if (seq !== this.requestSeq || signal.aborted) return;
      this.groupStates = { ...this.groupStates, [groupId]: { status: 'error', time: null, staleAfterMs: null, rows: [], reason: sanitizeErrorReason(error) } };
      this.reportSampleTime();
    }
  }

  private async retryGroup(groupId: string): Promise<void> {
    if (!this.active || !this.fetcher) return;
    if (this.groupStates[groupId]?.catalogStale) { this.dispatchEvent(new CustomEvent<void>('catalog-changed', { bubbles: true, composed: true })); return; }
    const next = { ...this.groupStates }; delete next[groupId]; this.groupStates = next;
    if (!this.abortController || this.abortController.signal.aborted) this.abortController = new AbortController();
    const seq = this.requestSeq, controller = this.abortController;
    await this.fetchSingle(groupId, this.fetcher, this.catalogRevision, controller.signal, seq, () => this.handleBatchCatalogChanged(seq, groupId, controller));
  }

  private isCompactGroup(group: HertzBeatMetricGroup, entry?: GroupRuntimeState): boolean {
    return this.compactSingleMetrics && group.columns.length === 1 && !(entry && entry.rows.length > 1 && entry.status !== 'empty' && entry.status !== 'error');
  }

  private renderKeyValueGrid(group: HertzBeatMetricGroup, row: HertzBeatMetricGroupRow, missingLabel: '未采集' | '未知') {
    return html`<div class="group-body"><dl class="kv-grid">${group.columns.map((col, idx) => {
      const f = formatMetricValue(idx < row.values.length ? row.values[idx] : null, col.type, col.unit, missingLabel);
      const cls = f.missing ? 'kv-value kv-value--missing' : f.isNumeric ? 'kv-value' : 'kv-value kv-value--text';
      return html`<div class="kv-item" data-column-id=${col.id}>
        <dt class="kv-label" title=${col.label}>${col.label}</dt>
        <dd class=${cls} title=${f.title ?? nothing}>${f.text}</dd>
        ${f.percent !== undefined ? html`<div class="kv-bar" aria-hidden="true"><div class="kv-bar__fill" style=${`width:${f.percent}%`}></div></div>` : nothing}
      </div>`;
    })}</dl></div>`;
  }

  private renderTable(group: HertzBeatMetricGroup, rows: readonly HertzBeatMetricGroupRow[], missingLabel: '未采集' | '未知') {
    const columns: DataTableColumn[] = group.columns.map(col => ({ key: col.id, label: col.label, textAlign: col.type === 'number' ? 'right' : 'left' }));
    const tableRows = rows.map(row => {
      const record = Object.create(null) as Record<string, unknown>;
      group.columns.forEach((col, idx) => {
        const f = formatMetricValue(idx < row.values.length ? row.values[idx] : null, col.type, col.unit, missingLabel);
        record[col.id] = f.missing ? html`<span class="cell-missing" title=${f.title ?? nothing}>${f.text}</span>`
          : f.isNumeric ? html`<span title=${f.title ?? nothing}>${f.text}</span>`
          : html`<span class="cell-text" title=${f.title ?? f.text}>${f.text}</span>`;
      });
      return record;
    });
    return html`<div class="group-body group-body--table"><div class="table-scroll" tabindex="0" role="region" aria-label=${`${group.label}指标表，可横向滚动`}>
      <app-data-table .dense=${true} .striped=${false} .columns=${columns} .rows=${tableRows}></app-data-table>
    </div></div>`;
  }

  private renderGroup(group: HertzBeatMetricGroup, compact = false) {
    const entry = Object.hasOwn(this.groupStates, group.id) ? this.groupStates[group.id] : undefined;
    const headingId = `hb-group-${group.id}`;
    const isMultiRow = Boolean(entry && entry.rows.length > 1 && entry.status !== 'empty' && entry.status !== 'error');
    const isEmpty = Boolean(entry && (entry.status === 'empty' || (entry.status === 'available' && entry.rows.length === 0)));
    const badge = !entry ? nothing
      : isEmpty ? html`<app-badge variant="muted">未采集</app-badge>`
      : entry.status === 'stale' ? html`<app-badge variant="warn">已过期</app-badge>`
      : entry.status === 'unknown' ? html`<app-badge variant="warn">未知</app-badge>`
      : entry.status === 'error' ? html`<app-badge variant="danger">读取失败</app-badge>` : nothing;
    const timeText = entry && !isEmpty && entry.status !== 'error' && entry.time !== null
      ? `${entry.status === 'stale' ? '最后采样' : '采样'} ${formatMetricTimestamp(entry.time)}` : '';
    const count = compact ? 1 : Math.min(6, Math.max(2, group.columns.length));
    const body = !entry
      ? html`<div class="group-body"><div class="kv-grid" role="status" aria-label=${`正在读取 ${group.label}`}>${Array.from({ length: count }, () => html`<div class="skeleton-kv"><div class="skeleton skeleton-line skeleton-line--short"></div><div class="skeleton skeleton-line skeleton-line--medium"></div></div>`)}</div></div>`
      : entry.status === 'error'
        ? html`<div class="group-body"><div class="group-state group-state--error" role="alert"><span>读取失败${entry.reason && entry.reason !== '读取失败' ? `：${entry.reason}` : '，无法确认当前指标值'}</span>${entry.catalogStale ? nothing : html`<button type="button" class="btn-ghost btn-sm" @click=${() => void this.retryGroup(group.id)}>重试</button>`}</div></div>`
      : entry.status === 'empty' || entry.rows.length === 0
        ? html`<div class="group-body"><div class="group-state"><span>${entry.status === 'unknown' ? '状态未知，无法确认当前指标值。' : '暂无样本，尚未收到有效采集数据。'}</span></div></div>`
      : entry.rows.length === 1
        ? this.renderKeyValueGrid(group, entry.rows[0], entry.status === 'unknown' ? '未知' : '未采集')
        : this.renderTable(group, entry.rows, entry.status === 'unknown' ? '未知' : '未采集');
    return html`<section class=${compact ? 'group group--compact' : 'group'} data-group-id=${group.id} data-group-layout=${isMultiRow ? 'table' : 'kv'} aria-labelledby=${headingId}>
      <header class="group-header">
        <h3 class="group-title" id=${headingId}>${group.label}</h3>
        <div class="group-meta">
          ${isMultiRow && entry ? html`<span>${entry.rows.length} 条记录</span>` : nothing}
          ${entry?.truncated ? html`<app-badge variant="warn">已截断（仅展示前 ${entry.rows.length} 条）</app-badge>` : nothing}
          ${timeText ? html`<span class="group-time">${timeText}</span>` : nothing}
          ${badge}
        </div>
      </header>
      ${body}
    </section>`;
  }

  override render() {
    const visible = selectVisibleMetricGroups(this.groups, this.hiddenGroupIds);
    if (visible.length === 0) return html`<app-empty-state title="暂无实时指标组" description=${this.emptyMessage}></app-empty-state>`;
    const compactGroups = this.compactSingleMetrics
      ? visible.filter(g => this.isCompactGroup(g, Object.hasOwn(this.groupStates, g.id) ? this.groupStates[g.id] : undefined))
      : [];
    if (compactGroups.length === 0) return html`<div class="groups-stack">${visible.map(g => this.renderGroup(g))}</div>`;
    const compactSet = new Set(compactGroups.map(g => g.id));
    let inserted = false;
    const blocks: TemplateResult[] = [];
    for (const group of visible) {
      if (compactSet.has(group.id)) {
        if (!inserted) { inserted = true; blocks.push(html`<div class="groups-compact-grid">${compactGroups.map(g => this.renderGroup(g, true))}</div>`); }
      } else {
        blocks.push(this.renderGroup(group, false));
      }
    }
    return html`<div class="groups-stack">${blocks}</div>`;
  }
}

if (!customElements.get('hertzbeat-metric-groups')) customElements.define('hertzbeat-metric-groups', HertzbeatMetricGroups);
