import { LitElement, css, html, nothing, type PropertyValues, type TemplateResult } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.ts';
import { sharedSkeletonStyles } from '../../styles/shared-skeleton-styles.ts';
import './app-badge.ts';
import './app-data-table.js';
import type { Column as DataTableColumn } from './app-data-table.js';
import './app-empty-state.js';

/**
 * Generic real-time metric-group renderer decoupled from Tier 1 `resourceKind` and
 * `HertzBeatBinding` so Tier 2 monitors (#1196) can reuse it directly via `fetcher`.
 */
export interface HertzBeatMetricColumn {
  id: string;
  label: string;
  unit: string | null;
  type: 'number' | 'text';
  historyMetricId?: string;
}

export interface HertzBeatMetricGroup {
  id: string;
  label: string;
  columns: readonly HertzBeatMetricColumn[];
  priority?: number;
  visible?: boolean;
}

export interface HertzBeatMetricGroupRow {
  dimension: string | null;
  values: ReadonlyArray<number | string | null>;
}

export type HertzBeatMetricGroupFetchResult =
  | {
      status: 'available' | 'empty' | 'stale' | 'unknown';
      time: number | null;
      staleAfterMs?: number | null;
      rows: readonly HertzBeatMetricGroupRow[];
      truncated?: boolean;
      catalogChanged?: false;
    }
  | {
      catalogChanged: true;
    };

export type HertzBeatMetricGroupFetcher = (
  groupId: string,
  context: { catalogRevision?: string; signal: AbortSignal },
) => Promise<HertzBeatMetricGroupFetchResult>;

export interface FormattedMetricValue {
  text: string;
  title?: string;
  missing?: boolean;
  percent?: number;
  rawPercent?: number;
  isNumeric?: boolean;
}

interface GroupRuntimeState {
  status: 'available' | 'empty' | 'stale' | 'unknown' | 'error';
  time: number | null;
  staleAfterMs: number | null;
  rows: readonly HertzBeatMetricGroupRow[];
  truncated?: boolean;
  reason?: string;
  catalogStale?: boolean;
}

const DEFAULT_CONCURRENCY = 5;
const MIN_CONCURRENCY = 1;
const MAX_CONCURRENCY = 6;
const numberFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });

// Binary byte multipliers matching hertzbeat-list-metrics.ts (HertzBeat labels Linux MiB values as "Mb").
const BYTE_UNIT_FACTORS: Readonly<Record<string, number>> = {
  B: 1,
  byte: 1,
  bytes: 1,
  KB: 1024,
  KiB: 1024,
  MB: 1024 ** 2,
  MiB: 1024 ** 2,
  MByte: 1024 ** 2,
  Mb: 1024 ** 2,
  GB: 1024 ** 3,
  GiB: 1024 ** 3,
  TB: 1024 ** 4,
  TiB: 1024 ** 4,
};

const BYTE_UNIT_LABELS = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'] as const;
const DURATION_UNITS = new Set(['s', 'sec']);

export function formatMetricTimestamp(ms: number | null): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '未知';
  return new Date(ms).toLocaleString('zh-CN', { hour12: false });
}

function formatByteQuantity(bytes: number): string {
  const sign = bytes < 0 ? '-' : '';
  let value = Math.abs(bytes);
  let index = 0;
  while (value >= 1024 && index < BYTE_UNIT_LABELS.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${sign}${numberFormat.format(value)} ${BYTE_UNIT_LABELS[index]}`;
}

function formatDurationSeconds(seconds: number): string {
  if (seconds < 0) return `${numberFormat.format(seconds)} 秒`;
  if (seconds < 60) return `${numberFormat.format(seconds)} 秒`;
  const total = Math.floor(seconds);
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  const secs = total % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days} 天`);
  if (hours > 0) parts.push(`${hours} 小时`);
  if (minutes > 0 && parts.length < 3) parts.push(`${minutes} 分`);
  if (secs > 0 && parts.length < 3 && days === 0) parts.push(`${secs} 秒`);
  return parts.join(' ') || `${numberFormat.format(seconds)} 秒`;
}

function isFormattableNumericUnit(unit: string | null): boolean {
  if (!unit) return false;
  return unit === '%' || unit === 'ms' || DURATION_UNITS.has(unit) || Object.hasOwn(BYTE_UNIT_FACTORS, unit);
}

function parseNumeric(raw: number | string, unit: string | null): { num: number; rawText: string; plainDigits: boolean } | null {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    return { num: raw, rawText: String(raw), plainDigits: false };
  }
  const trimmed = raw.trim();
  const stripped = unit === '%' && trimmed.endsWith('%') ? trimmed.slice(0, -1).trim() : trimmed;
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(stripped)) return null;
  const num = Number(stripped);
  if (!Number.isFinite(num)) return null;
  return { num, rawText: stripped, plainDigits: /^-?\d+(?:\.\d+)?$/u.test(stripped) };
}

export function formatMetricValue(
  raw: number | string | null | undefined,
  type: 'number' | 'text',
  unit: string | null,
  missingLabel: '未采集' | '未知' = '未采集',
): FormattedMetricValue {
  if (raw === null || raw === undefined) {
    return { text: missingLabel, missing: true };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed === '&nbsp;') {
      return { text: missingLabel, missing: true };
    }
    if (/^(?:nan|[+-]?infinity)$/iu.test(trimmed)) {
      return { text: '未知', missing: true };
    }
  } else if (!Number.isFinite(raw)) {
    return { text: '未知', missing: true };
  }

  const shouldParseNumeric = type === 'number' || isFormattableNumericUnit(unit);
  if (shouldParseNumeric) {
    const parsed = parseNumeric(raw, unit);
    if (!parsed) {
      if (type === 'number') {
        return { text: '未知', title: String(raw).trim(), missing: true };
      }
    } else {
      const { num, rawText, plainDigits } = parsed;
      const trimmedUnit = unit?.trim() || null;

      if (trimmedUnit && Object.hasOwn(BYTE_UNIT_FACTORS, trimmedUnit)) {
        const bytes = num * BYTE_UNIT_FACTORS[trimmedUnit];
        if (!Number.isFinite(bytes)) {
          return { text: `${rawText} ${trimmedUnit}`, isNumeric: true };
        }
        const formatted = formatByteQuantity(bytes);
        const rawDisplay = `${numberFormat.format(num)} ${trimmedUnit}`;
        return {
          text: formatted,
          ...(formatted !== rawDisplay ? { title: `原始值：${rawText} ${trimmedUnit}` } : {}),
          isNumeric: true,
        };
      }

      if (trimmedUnit && DURATION_UNITS.has(trimmedUnit)) {
        const formatted = formatDurationSeconds(num);
        return {
          text: formatted,
          title: `原始值：${rawText} ${trimmedUnit}`,
          isNumeric: true,
        };
      }

      if (trimmedUnit === '%') {
        return {
          text: `${numberFormat.format(num)}%`,
          percent: Math.max(0, Math.min(100, num)),
          rawPercent: num,
          isNumeric: true,
        };
      }

      // Preserve exact digits for very large integers/decimals that exceed IEEE-754 precision.
      if (plainDigits && rawText.replace(/[-.]/g, '').length > 15) {
        return {
          text: trimmedUnit ? `${rawText} ${trimmedUnit}` : rawText,
          isNumeric: true,
        };
      }

      const formattedNumber = numberFormat.format(num);
      return {
        text: trimmedUnit ? `${formattedNumber} ${trimmedUnit}` : formattedNumber,
        isNumeric: true,
      };
    }
  }

  const text = String(raw).trim();
  const display = unit ? `${text} ${unit}` : text;
  return {
    text: display,
    ...(display.length > 36 ? { title: display } : {}),
    isNumeric: false,
  };
}

function sanitizeErrorReason(error: unknown): string {
  if (error instanceof Error) {
    const msg = error.message.trim();
    if (/^HTTP \d{3}$/u.test(msg) || msg === '响应格式无效' || msg === '资源标识无效') {
      return msg;
    }
  }
  return '读取失败';
}

function toHiddenSet(hidden: ReadonlySet<string> | readonly string[] | undefined): ReadonlySet<string> {
  if (!hidden) return new Set();
  return hidden instanceof Set ? hidden : new Set(hidden);
}

export function selectVisibleMetricGroups(
  groups: readonly HertzBeatMetricGroup[],
  hiddenGroupIds?: ReadonlySet<string> | readonly string[],
): HertzBeatMetricGroup[] {
  const hidden = toHiddenSet(hiddenGroupIds);
  const indexed = groups
    .map((group, index) => ({ group, index }))
    .filter(({ group }) => group.visible !== false && !hidden.has(group.id));
  indexed.sort((left, right) => {
    const leftPriority = typeof left.group.priority === 'number' && Number.isFinite(left.group.priority)
      ? left.group.priority
      : Number.MAX_SAFE_INTEGER;
    const rightPriority = typeof right.group.priority === 'number' && Number.isFinite(right.group.priority)
      ? right.group.priority
      : Number.MAX_SAFE_INTEGER;
    return leftPriority - rightPriority || left.index - right.index;
  });
  return indexed.map(({ group }) => group);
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
    :host {
      display: block;
      min-width: 0;
      max-width: 100%;
    }
    .groups-stack {
      display: flex;
      flex-direction: column;
      gap: var(--space-md);
      min-width: 0;
      max-width: 100%;
    }
    .groups-compact-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(min(200px, 100%), 1fr));
      gap: var(--space-md);
      min-width: 0;
      max-width: 100%;
      align-items: stretch;
    }
    .group {
      border: 1px solid var(--border);
      border-radius: var(--radius-md);
      background: var(--bg-elevated);
      overflow: hidden;
      min-width: 0;
      max-width: 100%;
    }
    .group--compact {
      display: flex;
      flex-direction: column;
    }
    .group--compact .group-header {
      align-items: flex-start;
      gap: var(--space-xs) var(--space-sm);
    }
    .group--compact .group-meta {
      gap: var(--space-xs) var(--space-sm);
      min-width: 0;
    }
    .group--compact .group-time {
      white-space: normal;
      overflow-wrap: anywhere;
    }
    .group--compact .group-body {
      flex: 1;
      display: flex;
      flex-direction: column;
      justify-content: center;
      padding: var(--space-md);
    }
    .group--compact .kv-grid {
      display: block;
    }
    .group--compact .kv-item,
    .group--compact .skeleton-kv {
      border: none;
      border-radius: 0;
      background: transparent;
      padding: 0;
    }
    .group--compact .kv-value {
      font-size: var(--text-lg);
    }
    .group--compact .kv-value--text {
      font-size: var(--text-md);
    }
    .group--compact .kv-value--missing {
      font-size: var(--text-sm);
    }
    .group-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--space-sm);
      flex-wrap: wrap;
      padding: var(--space-sm) var(--space-md);
      background: var(--panel-strong);
      border-bottom: 1px solid var(--border);
    }
    .group-title {
      margin: 0;
      font-size: var(--text-base);
      font-weight: 600;
      color: var(--text-strong);
      line-height: 1.4;
    }
    .group-meta {
      display: flex;
      align-items: center;
      gap: var(--space-sm);
      flex-wrap: wrap;
      font-size: var(--text-xs);
      color: var(--muted);
    }
    .group-time {
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    .group-body {
      padding: var(--space-md);
      min-width: 0;
      max-width: 100%;
    }
    .group-body--table {
      padding: 0;
    }
    .kv-grid {
      margin: 0;
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(156px, 1fr));
      gap: var(--space-sm);
      min-width: 0;
    }
    .kv-item {
      display: flex;
      flex-direction: column;
      gap: var(--space-xs);
      padding: var(--space-sm) var(--space-md);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--panel-strong);
      min-width: 0;
    }
    .kv-label {
      font-size: var(--text-xs);
      color: var(--muted);
      font-weight: 500;
      line-height: 1.35;
      overflow-wrap: anywhere;
    }
    .kv-value {
      margin: 0;
      font-size: var(--text-md);
      font-weight: 600;
      color: var(--text-strong);
      line-height: 1.35;
      font-variant-numeric: tabular-nums;
      overflow-wrap: anywhere;
    }
    .kv-value--text {
      font-size: var(--text-base);
      font-weight: 500;
    }
    .kv-value--missing {
      font-size: var(--text-sm);
      font-weight: 400;
      color: var(--muted);
    }
    .kv-bar {
      height: 4px;
      border-radius: var(--radius-full);
      background: var(--border);
      overflow: hidden;
      margin-top: 2px;
    }
    .kv-bar__fill {
      height: 100%;
      border-radius: var(--radius-full);
      background: var(--accent-solid);
    }
    .skeleton-kv {
      display: flex;
      flex-direction: column;
      gap: var(--space-sm);
      padding: var(--space-sm) var(--space-md);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--panel-strong);
    }
    .table-scroll {
      max-width: 100%;
      overflow-x: auto;
      -webkit-overflow-scrolling: touch;
    }
    .table-scroll:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: -2px;
    }
    .table-scroll app-data-table .data-table {
      width: max-content;
      min-width: 100%;
      border-collapse: collapse;
    }
    .table-scroll app-data-table .data-table th {
      white-space: nowrap;
      font-size: var(--text-xs);
      font-weight: 600;
      padding: var(--space-sm) var(--space-md);
      background: var(--bg-muted);
      color: var(--muted-strong);
    }
    .table-scroll app-data-table .data-table td {
      white-space: nowrap;
      font-size: var(--text-sm);
      padding: var(--space-sm) var(--space-md);
      color: var(--text);
      font-variant-numeric: tabular-nums;
    }
    .table-scroll app-data-table .data-table tbody tr:last-child td {
      border-bottom: none;
    }
    .cell-text {
      display: inline-block;
      max-width: 280px;
      overflow: hidden;
      text-overflow: ellipsis;
      vertical-align: bottom;
    }
    .cell-missing {
      color: var(--muted);
      font-weight: 400;
    }
    .group-state {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--space-sm);
      flex-wrap: wrap;
      font-size: var(--text-sm);
      color: var(--muted);
      line-height: 1.5;
    }
    .group-state--error {
      color: var(--danger);
    }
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
    if (this.hasUpdated) {
      this.requestUpdate();
    }
  }

  override willUpdate(changed: PropertyValues): void {
    const visible = selectVisibleMetricGroups(this.groups, this.hiddenGroupIds);
    const resetChanged = this.lastResetKey === undefined || this.resetKey !== this.lastResetKey;
    const revisionChanged = changed.has('catalogRevision') && changed.get('catalogRevision') !== this.catalogRevision;

    if (resetChanged || revisionChanged) {
      this.lastResetKey = this.resetKey;
      this.abortController?.abort();
      this.abortController = null;
      this.requestSeq += 1;
      this.lastStartedBatchKey = '';
      if (Object.keys(this.groupStates).length > 0) {
        this.groupStates = {};
      }
      this.reportSampleTime();
    } else if (changed.has('groups') || changed.has('hiddenGroupIds')) {
      const visibleSet = new Set(visible.map((g) => g.id));
      let pruned = false;
      const next: Record<string, GroupRuntimeState> = {};
      for (const [id, entry] of Object.entries(this.groupStates)) {
        if (visibleSet.has(id)) next[id] = entry;
        else pruned = true;
      }
      if (pruned) {
        this.groupStates = next;
        this.reportSampleTime();
      }
    }

    if (this.active && this.fetcher && visible.length > 0) {
      const batchKey = `${this.resetKey}|${this.fetchKey}|${this.catalogRevision ?? ''}|${visible.map((g) => g.id).join(',')}`;
      if (batchKey !== this.lastStartedBatchKey) {
        this.lastStartedBatchKey = batchKey;
        void this.runBatch(visible);
      }
    } else if (visible.length === 0) {
      this.abortController?.abort();
      this.abortController = null;
      this.lastStartedBatchKey = '';
    }
  }

  private get effectiveConcurrency(): number {
    const raw = Number.isFinite(this.concurrency) ? Math.floor(this.concurrency) : DEFAULT_CONCURRENCY;
    return Math.max(MIN_CONCURRENCY, Math.min(MAX_CONCURRENCY, raw || DEFAULT_CONCURRENCY));
  }

  private reportSampleTime(): void {
    let newest: number | null = null;
    for (const entry of Object.values(this.groupStates)) {
      if (entry.time !== null && (newest === null || entry.time > newest)) {
        newest = entry.time;
      }
    }
    if (newest !== this.lastReportedSampleTime) {
      this.lastReportedSampleTime = newest;
      this.dispatchEvent(new CustomEvent<number | null>('sample-time-change', {
        detail: newest,
        bubbles: true,
        composed: true,
      }));
    }
  }

  private handleBatchCatalogChanged(
    seq: number,
    triggerGroupId: string,
    controller: AbortController,
    visible: readonly HertzBeatMetricGroup[] = selectVisibleMetricGroups(this.groups, this.hiddenGroupIds),
  ): void {
    if (seq !== this.requestSeq) return;
    const isFirstForSeq = this.catalogChangedSeq !== seq;
    this.catalogChangedSeq = seq;
    controller.abort();
    const next: Record<string, GroupRuntimeState> = { ...this.groupStates };
    let changed = false;
    for (const group of visible) {
      if (group.id === triggerGroupId || !Object.hasOwn(next, group.id)) {
        next[group.id] = {
          status: 'error',
          time: null,
          staleAfterMs: null,
          rows: [],
          reason: '监控模板已变更，请刷新重试',
          catalogStale: true,
        };
        changed = true;
      }
    }
    if (changed) {
      this.groupStates = next;
      this.reportSampleTime();
    }
    if (isFirstForSeq) {
      this.dispatchEvent(new CustomEvent<void>('catalog-changed', {
        bubbles: true,
        composed: true,
      }));
    }
  }

  private async runBatch(visible: readonly HertzBeatMetricGroup[]): Promise<void> {
    this.abortController?.abort();
    const controller = new AbortController();
    this.abortController = controller;
    const seq = ++this.requestSeq;
    const fetcher = this.fetcher;
    if (!fetcher) return;
    const revision = this.catalogRevision;
    const limit = Math.min(this.effectiveConcurrency, visible.length);
    let cursor = 0;

    const worker = async () => {
      while (cursor < visible.length && !controller.signal.aborted && this.catalogChangedSeq !== seq && seq === this.requestSeq) {
        const group = visible[cursor++];
        await this.fetchSingle(group.id, fetcher, revision, controller.signal, seq, () => {
          this.handleBatchCatalogChanged(seq, group.id, controller, visible);
        });
      }
    };

    await Promise.all(Array.from({ length: limit }, worker));
  }

  private async fetchSingle(
    groupId: string,
    fetcher: HertzBeatMetricGroupFetcher,
    catalogRevision: string | undefined,
    signal: AbortSignal,
    seq: number,
    onCatalogChanged: () => void,
  ): Promise<void> {
    try {
      const result = await fetcher(groupId, { catalogRevision, signal });
      if (seq !== this.requestSeq || signal.aborted) return;
      if ('catalogChanged' in result && result.catalogChanged === true) {
        onCatalogChanged();
        return;
      }
      const next: GroupRuntimeState = {
        status: result.status,
        time: typeof result.time === 'number' && Number.isFinite(result.time) ? result.time : null,
        staleAfterMs: typeof result.staleAfterMs === 'number' && Number.isFinite(result.staleAfterMs) ? result.staleAfterMs : null,
        rows: Array.isArray(result.rows) ? result.rows : [],
        ...(result.truncated === true ? { truncated: true } : {}),
      };
      this.groupStates = { ...this.groupStates, [groupId]: next };
      this.reportSampleTime();
    } catch (error) {
      if (seq !== this.requestSeq || signal.aborted) return;
      this.groupStates = {
        ...this.groupStates,
        [groupId]: {
          status: 'error',
          time: null,
          staleAfterMs: null,
          rows: [],
          reason: sanitizeErrorReason(error),
        },
      };
      this.reportSampleTime();
    }
  }

  private async retryGroup(groupId: string): Promise<void> {
    if (!this.active || !this.fetcher) return;
    const current = this.groupStates[groupId];
    if (current?.catalogStale) {
      this.dispatchEvent(new CustomEvent<void>('catalog-changed', { bubbles: true, composed: true }));
      return;
    }
    const next = { ...this.groupStates };
    delete next[groupId];
    this.groupStates = next;
    let controller = this.abortController;
    if (!controller || controller.signal.aborted) {
      controller = new AbortController();
      this.abortController = controller;
    }
    const seq = this.requestSeq;
    const activeController = controller;
    await this.fetchSingle(groupId, this.fetcher, this.catalogRevision, activeController.signal, seq, () => {
      this.handleBatchCatalogChanged(seq, groupId, activeController);
    });
  }

  private isCompactGroup(group: HertzBeatMetricGroup, entry: GroupRuntimeState | undefined): boolean {
    if (!this.compactSingleMetrics || group.columns.length !== 1) return false;
    const isMultiRow = Boolean(entry && entry.rows.length > 1 && entry.status !== 'empty' && entry.status !== 'error');
    return !isMultiRow;
  }

  private renderSkeleton(group: HertzBeatMetricGroup, compact: boolean) {
    const count = compact ? 1 : Math.min(6, Math.max(2, group.columns.length));
    return html`
      <div class="group-body">
        <div class="kv-grid" role="status" aria-label=${`正在读取 ${group.label}`}>
          ${Array.from({ length: count }, () => html`
            <div class="skeleton-kv">
              <div class="skeleton skeleton-line skeleton-line--short"></div>
              <div class="skeleton skeleton-line skeleton-line--medium"></div>
            </div>
          `)}
        </div>
      </div>
    `;
  }

  private renderKeyValueGrid(group: HertzBeatMetricGroup, row: HertzBeatMetricGroupRow, missingLabel: '未采集' | '未知') {
    return html`
      <div class="group-body">
        <dl class="kv-grid">
          ${group.columns.map((column, index) => {
            const raw = index < row.values.length ? row.values[index] : null;
            const formatted = formatMetricValue(raw, column.type, column.unit, missingLabel);
            const valueClass = formatted.missing
              ? 'kv-value kv-value--missing'
              : formatted.isNumeric
                ? 'kv-value'
                : 'kv-value kv-value--text';
            // Dynamic template % metrics lack threshold polarity (e.g. hit ratio 99% is healthy),
            // so keep the bar in neutral accent blue instead of guessing warn/danger colors.
            return html`
              <div class="kv-item" data-column-id=${column.id}>
                <dt class="kv-label" title=${column.label}>${column.label}</dt>
                <dd class=${valueClass} title=${formatted.title ?? nothing}>${formatted.text}</dd>
                ${formatted.percent !== undefined ? html`
                  <div class="kv-bar" aria-hidden="true">
                    <div class="kv-bar__fill" style=${`width:${formatted.percent}%`}></div>
                  </div>
                ` : nothing}
              </div>
            `;
          })}
        </dl>
      </div>
    `;
  }

  private renderTable(group: HertzBeatMetricGroup, rows: readonly HertzBeatMetricGroupRow[], missingLabel: '未采集' | '未知') {
    const columns: DataTableColumn[] = group.columns.map((column) => ({
      key: column.id,
      label: column.label,
      textAlign: column.type === 'number' ? 'right' : 'left',
    }));
    const tableRows = rows.map((row) => {
      const record = Object.create(null) as Record<string, unknown>;
      group.columns.forEach((column, index) => {
        const raw = index < row.values.length ? row.values[index] : null;
        const formatted = formatMetricValue(raw, column.type, column.unit, missingLabel);
        if (formatted.missing) {
          record[column.id] = html`<span class="cell-missing" title=${formatted.title ?? nothing}>${formatted.text}</span>`;
        } else if (formatted.isNumeric) {
          record[column.id] = html`<span title=${formatted.title ?? nothing}>${formatted.text}</span>`;
        } else {
          record[column.id] = html`<span class="cell-text" title=${formatted.title ?? formatted.text}>${formatted.text}</span>`;
        }
      });
      return record;
    });
    return html`
      <div class="group-body group-body--table">
        <div
          class="table-scroll"
          tabindex="0"
          role="region"
          aria-label=${`${group.label}指标表，可横向滚动`}
        >
          <app-data-table .dense=${true} .striped=${false} .columns=${columns} .rows=${tableRows}></app-data-table>
        </div>
      </div>
    `;
  }

  private renderGroup(group: HertzBeatMetricGroup, compact = false) {
    const entry = Object.hasOwn(this.groupStates, group.id) ? this.groupStates[group.id] : undefined;
    const headingId = `hb-group-${group.id}`;
    const isMultiRow = Boolean(entry && entry.rows.length > 1 && entry.status !== 'empty' && entry.status !== 'error');

    let badge: TemplateResult | typeof nothing = nothing;
    let timeText = '';
    if (entry) {
      if (entry.status === 'empty' || (entry.status === 'available' && entry.rows.length === 0)) {
        badge = html`<app-badge variant="muted">未采集</app-badge>`;
      } else if (entry.status === 'stale') {
        badge = html`<app-badge variant="warn">已过期</app-badge>`;
        if (entry.time !== null) timeText = `最后采样 ${formatMetricTimestamp(entry.time)}`;
      } else if (entry.status === 'unknown') {
        badge = html`<app-badge variant="warn">未知</app-badge>`;
        if (entry.time !== null) timeText = `采样 ${formatMetricTimestamp(entry.time)}`;
      } else if (entry.status === 'error') {
        badge = html`<app-badge variant="danger">读取失败</app-badge>`;
      } else if (entry.time !== null) {
        timeText = `采样 ${formatMetricTimestamp(entry.time)}`;
      }
    }

    let body;
    if (!entry) {
      body = this.renderSkeleton(group, compact);
    } else if (entry.status === 'error') {
      body = html`
        <div class="group-body">
          <div class="group-state group-state--error" role="alert">
            <span>读取失败${entry.reason && entry.reason !== '读取失败' ? `：${entry.reason}` : '，无法确认当前指标值'}</span>
            ${entry.catalogStale ? nothing : html`
              <button type="button" class="btn-ghost btn-sm" @click=${() => void this.retryGroup(group.id)}>重试</button>
            `}
          </div>
        </div>
      `;
    } else if (entry.status === 'empty' || entry.rows.length === 0) {
      body = html`
        <div class="group-body">
          <div class="group-state">
            <span>${entry.status === 'unknown' ? '状态未知，无法确认当前指标值。' : '暂无样本，尚未收到有效采集数据。'}</span>
          </div>
        </div>
      `;
    } else {
      const missingLabel = entry.status === 'unknown' ? '未知' : '未采集';
      body = entry.rows.length === 1
        ? this.renderKeyValueGrid(group, entry.rows[0], missingLabel)
        : this.renderTable(group, entry.rows, missingLabel);
    }

    return html`
      <section class=${compact ? 'group group--compact' : 'group'} data-group-id=${group.id} data-group-layout=${isMultiRow ? 'table' : 'kv'} aria-labelledby=${headingId}>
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
      </section>
    `;
  }

  override render() {
    const visible = selectVisibleMetricGroups(this.groups, this.hiddenGroupIds);
    if (visible.length === 0) {
      return html`<app-empty-state title="暂无实时指标组" description=${this.emptyMessage}></app-empty-state>`;
    }
    if (!this.compactSingleMetrics) {
      return html`
        <div class="groups-stack">
          ${visible.map((group) => this.renderGroup(group))}
        </div>
      `;
    }
    const compactGroups: HertzBeatMetricGroup[] = [];
    let firstCompactIndex = -1;
    for (let index = 0; index < visible.length; index++) {
      const group = visible[index];
      const entry = Object.hasOwn(this.groupStates, group.id) ? this.groupStates[group.id] : undefined;
      if (this.isCompactGroup(group, entry)) {
        if (firstCompactIndex === -1) firstCompactIndex = index;
        compactGroups.push(group);
      }
    }
    if (compactGroups.length === 0) {
      return html`
        <div class="groups-stack">
          ${visible.map((group) => this.renderGroup(group))}
        </div>
      `;
    }
    const compactSet = new Set(compactGroups.map((group) => group.id));
    const blocks: TemplateResult[] = [];
    for (let index = 0; index < visible.length; index++) {
      if (index === firstCompactIndex) {
        blocks.push(html`
          <div class="groups-compact-grid">
            ${compactGroups.map((group) => this.renderGroup(group, true))}
          </div>
        `);
      }
      const group = visible[index];
      if (!compactSet.has(group.id)) {
        blocks.push(this.renderGroup(group, false));
      }
    }
    return html`
      <div class="groups-stack">
        ${blocks}
      </div>
    `;
  }
}

if (!customElements.get('hertzbeat-metric-groups')) {
  customElements.define('hertzbeat-metric-groups', HertzbeatMetricGroups);
}
