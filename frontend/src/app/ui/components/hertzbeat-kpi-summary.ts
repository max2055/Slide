import { LitElement, css, html, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { authFetch } from '../../../api/index.js';
import { icons } from '../../../icons.js';
import type { HertzBeatResourceSummary } from '../../../api/generated/public-api.js';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.ts';
import { sharedSkeletonStyles } from '../../styles/shared-skeleton-styles.ts';
import './app-badge.ts';
import './app-card.js';
import './app-empty-state.js';
import { showToast } from './app-toast-container.js';
import { buildHertzBeatJumpPath } from '../hertzbeat-jump-path.js';
import {
  formatMetricTimestamp,
  type HertzBeatMetricColumn,
  type HertzBeatMetricGroup,
  type HertzBeatMetricGroupFetcher,
} from './hertzbeat-metric-groups.js';
import './hertzbeat-metric-groups.js';
import {
  describeResourceSyncActionToast,
  fetchHertzBeatCapabilities,
  formatHertzBeatSyncError,
  hertzbeatSyncBadge,
  safeHttpOrigin,
  type HertzBeatCapabilitiesState,
  type HertzBeatResourceKind,
  type HertzBeatSyncOutcomeDto,
} from './hertzbeat-resource-helpers.js';

interface ProfileMonitor {
  id: number;
  name: string | null;
  intervalSeconds: number | null;
  cronExpression?: string | null;
  status: 'up' | 'down' | 'paused' | 'unknown';
  instance?: string | null;
}

const CATALOG_REVISION_PATTERN = /^[a-f0-9]{64}$/u;
const MAX_CATALOG_RETRIES = 1;
const GROUP_FETCH_CONCURRENCY = 5;

/**
 * Default hidden detail-page groups:
 * - `slow-sql`, `slow-query`, `account-expiry`: sensitive / verbose groups hidden by default.
 * - `session-snapshot`, `workload-rank`: internal operational snapshot groups duplicated by the
 *   database "SQL 与会话" tab (backend `latestGroup` with `approvedOnly: true` remains intact).
 * - `database-size`: duplicated by the database "结构与容量明细" tab on `instance` detail pages
 *   (kept in backend `displayCatalog` so resource list columns and reports can still read it).
 */
export const DEFAULT_HIDDEN_DETAIL_GROUPS: ReadonlySet<string> = new Set([
  'session-snapshot',
  'workload-rank',
  'slow-sql',
  'slow-query',
  'account-expiry',
]);

export const INSTANCE_HIDDEN_DETAIL_GROUPS: ReadonlySet<string> = new Set([
  ...DEFAULT_HIDDEN_DETAIL_GROUPS,
  'database-size',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function taskStatusBadge(status: ProfileMonitor['status']): { variant: 'ok' | 'danger' | 'muted' | 'warn'; label: string } {
  switch (status) {
    case 'up': return { variant: 'ok', label: '采集正常' };
    case 'down': return { variant: 'danger', label: '目标不可达' };
    case 'paused': return { variant: 'muted', label: '已暂停' };
    default: return { variant: 'warn', label: '状态未知' };
  }
}

function parseProfileGroups(raw: unknown): HertzBeatMetricGroup[] {
  if (!Array.isArray(raw)) return [];
  const groups: HertzBeatMetricGroup[] = [];
  const seenGroupIds = new Set<string>();
  for (const entry of raw) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.label !== 'string') continue;
    const id = entry.id.trim();
    if (!id || id.length > 128 || seenGroupIds.has(id) || !Array.isArray(entry.columns)) continue;
    const columns: HertzBeatMetricColumn[] = [];
    const seenColumnIds = new Set<string>();
    for (const col of entry.columns) {
      if (!isRecord(col) || typeof col.id !== 'string' || typeof col.label !== 'string') continue;
      if (!col.id || seenColumnIds.has(col.id)) continue;
      if (col.type !== 'number' && col.type !== 'text') continue;
      if (col.unit !== null && typeof col.unit !== 'string') continue;
      seenColumnIds.add(col.id);
      columns.push({
        id: col.id,
        label: col.label,
        unit: typeof col.unit === 'string' ? col.unit : null,
        type: col.type,
        ...(typeof col.historyMetricId === 'string' ? { historyMetricId: col.historyMetricId } : {}),
      });
    }
    if (columns.length === 0) continue;
    seenGroupIds.add(id);
    groups.push({
      id,
      label: entry.label,
      columns,
      ...(typeof entry.priority === 'number' && Number.isFinite(entry.priority) ? { priority: entry.priority } : {}),
      ...(typeof entry.visible === 'boolean' ? { visible: entry.visible } : {}),
    });
  }
  return groups;
}

@customElement('hertzbeat-kpi-summary')
export class HertzbeatKpiSummary extends LitElement {
  @property() resourceKind: HertzBeatResourceKind = 'instance';
  @property({ type: Number }) resourceId: number | null = null;
  @property({ type: Boolean, reflect: true }) active = true;
  @property({ attribute: false }) hertzbeat: HertzBeatResourceSummary | null | undefined = undefined;
  @property({ attribute: false }) capabilities: HertzBeatCapabilitiesState | null | undefined = undefined;
  @property({ type: Boolean }) canManage = false;
  @property() uiOrigin: string | null | undefined = undefined;
  @property() note = '';

  @state() private loadState: 'idle' | 'loading' | 'bound' | 'unbound' | 'forbidden' | 'error' = 'idle';
  @state() private loadError = '';
  @state() private groups: HertzBeatMetricGroup[] = [];
  @state() private catalogRevision: string | undefined = undefined;
  @state() private monitor: ProfileMonitor | null = null;
  @state() private resolvedUiOrigin: string | null = null;
  @state() private resolvedManagedInventory = false;
  @state() private latestSampleTime: number | null = null;
  @state() private groupFetcher: HertzBeatMetricGroupFetcher | undefined = undefined;
  @state() private groupFetchKey = 0;
  @state() private groupResetKey = 0;
  @state() private catalogChangedNotice = '';
  @state() private actionBusy: '' | 'push' | 'sync' | 'rebuild' = '';
  @state() private actionError = '';
  @state() private actionErrorSeverity: 'danger' | 'warn' = 'danger';

  private requestSeq = 0;
  private actionSeq = 0;
  private abortController: AbortController | null = null;
  private loadedKey = '';
  private capabilitiesFetched = false;
  private capabilitiesInFlight = false;
  private catalogRetryCount = 0;
  private lastRefreshAccess = true;

  static override styles = [sharedBtnStyles, sharedSkeletonStyles, css`
    :host { display: block; min-width: 0; max-width: 100%; }
    :host(:not([active])) { display: none; }
    .header-bar {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: var(--space-md);
      flex-wrap: wrap;
      width: 100%;
    }
    .header-left { display: grid; gap: var(--space-xs); min-width: 0; }
    .header-title {
      display: flex;
      align-items: center;
      gap: var(--space-sm);
      flex-wrap: wrap;
      font-size: var(--text-md);
      font-weight: 600;
      color: var(--text-strong);
    }
    .header-meta {
      display: flex;
      align-items: center;
      gap: var(--space-sm);
      flex-wrap: wrap;
      font-size: var(--text-xs);
      color: var(--muted);
    }
    .header-hint {
      font-size: var(--text-xs);
      color: var(--muted);
      line-height: 1.4;
    }
    .header-actions {
      display: flex;
      align-items: center;
      gap: var(--space-xs);
      flex-wrap: wrap;
    }
    .header-actions a.btn-primary,
    .header-actions a.btn {
      text-decoration: none;
      display: inline-flex;
      align-items: center;
      gap: var(--space-xs);
    }
    .header-actions svg { width: 14px; height: 14px; flex-shrink: 0; }
    .notice {
      margin-bottom: var(--space-md);
      padding: var(--space-sm) var(--space-md);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--bg-elevated);
      font-size: var(--text-sm);
      color: var(--muted);
      line-height: 1.5;
      overflow-wrap: anywhere;
    }
    .notice--danger {
      border-color: color-mix(in srgb, var(--danger) 40%, transparent);
      background: var(--danger-subtle);
      color: var(--danger);
    }
    .notice--warn {
      border-color: color-mix(in srgb, var(--warn) 40%, transparent);
      background: var(--warn-subtle);
      color: var(--warn);
    }
    .empty-actions {
      display: flex;
      justify-content: center;
      gap: var(--space-sm);
      flex-wrap: wrap;
      margin-top: var(--space-md);
    }
    .skeleton-stack {
      display: flex;
      flex-direction: column;
      gap: var(--space-md);
    }
    .skeleton-group {
      height: 112px;
      border-radius: var(--radius-md);
    }
  `];

  override disconnectedCallback(): void {
    this.requestSeq += 1;
    this.actionSeq += 1;
    this.capabilitiesInFlight = false;
    this.abortController?.abort();
    this.abortController = null;
    super.disconnectedCallback();
  }

  override willUpdate(changed: Map<string, unknown>): void {
    if (changed.has('resourceKind') || changed.has('resourceId')) {
      const nextKey = `${this.resourceKind}:${this.resourceId ?? ''}`;
      if (nextKey !== this.loadedKey) {
        this.loadedKey = nextKey;
        this.actionSeq += 1;
        this.catalogRetryCount = 0;
        this.capabilitiesInFlight = false;
        this.loadState = this.resourceId ? 'loading' : 'idle';
        this.loadError = '';
        this.groups = [];
        this.catalogRevision = undefined;
        this.monitor = null;
        this.latestSampleTime = null;
        this.groupFetcher = undefined;
        this.groupResetKey += 1;
        this.groupFetchKey += 1;
        this.catalogChangedNotice = '';
        this.actionBusy = '';
        this.actionError = '';
        this.actionErrorSeverity = 'danger';
        void this.loadProfile(true, true, false);
        return;
      }
    }
    if (
      (changed.has('canManage') || changed.has('hertzbeat') || changed.has('capabilities'))
      && this.loadState === 'unbound'
      && this.canManage
      && this.isUnboundSyncNone
      && !this.capabilities
      && !this.capabilitiesFetched
    ) {
      const signal = this.abortController?.signal ?? new AbortController().signal;
      void this.ensureCapabilities(this.requestSeq, signal, true);
    }
  }

  async refresh(refreshAccess = true): Promise<void> {
    this.catalogRetryCount = 0;
    this.catalogChangedNotice = '';
    if (!this.capabilities) this.capabilitiesFetched = false;
    await this.loadProfile(refreshAccess, false, false);
  }

  private emitBinding(bound: boolean): void {
    this.dispatchEvent(new CustomEvent<boolean>('hertzbeat-binding', {
      detail: bound,
      bubbles: true,
      composed: true,
    }));
  }

  private get effectiveManagedInventory(): boolean {
    if (this.capabilities) return this.capabilities.managedInventory === true;
    return this.resolvedManagedInventory;
  }

  private get isUnboundSyncNone(): boolean {
    return this.monitor === null && this.hertzbeat?.syncStatus === 'none' && this.hertzbeat.monitorId == null;
  }

  private get canPushUnbound(): boolean {
    return this.loadState === 'unbound' && this.canManage && this.effectiveManagedInventory && this.isUnboundSyncNone;
  }

  private async ensureCapabilities(seq: number, signal: AbortSignal, requireManagedInventory = false): Promise<void> {
    if (this.capabilities) return;
    if (!requireManagedInventory && (safeHttpOrigin(this.uiOrigin) || this.resolvedUiOrigin)) return;
    if (this.capabilitiesFetched || this.capabilitiesInFlight) return;
    this.capabilitiesInFlight = true;
    try {
      const caps = await fetchHertzBeatCapabilities(signal);
      if (!caps.ok || seq !== this.requestSeq || signal.aborted) return;
      this.capabilitiesFetched = true;
      this.resolvedUiOrigin = caps.uiOrigin;
      this.resolvedManagedInventory = caps.managedInventory;
    } finally {
      if (seq === this.requestSeq) this.capabilitiesInFlight = false;
    }
  }

  private createGroupFetcher(kind: HertzBeatResourceKind, id: number, refreshAccess: boolean): HertzBeatMetricGroupFetcher {
    return async (groupId, { catalogRevision, signal }) => {
      const payload: Record<string, unknown> = { operation: 'latest-group', metricId: groupId };
      if (catalogRevision) payload.catalogRevision = catalogRevision;
      const response = await authFetch(`/api/resources/${kind}/${id}/hertzbeat/metrics/query`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal,
        cache: 'no-store',
        redirect: 'error',
        body: JSON.stringify(payload),
        ...(refreshAccess ? {} : { refreshAccess: false }),
      } as RequestInit);
      const body = await response.json().catch(() => null);
      if (
        (response.status === 409 && isRecord(body) && (body.error === 'HERTZBEAT_CATALOG_CHANGED' || body.catalogChanged === true))
        || (isRecord(body) && (body.catalogChanged === true || (isRecord(body.data) && body.data.catalogChanged === true)))
      ) {
        return { catalogChanged: true };
      }
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const data = isRecord(body) && body.code === 0 && isRecord(body.data) ? body.data : null;
      if (!data || data.operation !== 'latest-group' || !Array.isArray(data.rows)) {
        throw new Error('响应格式无效');
      }
      const status = data.status === 'available' || data.status === 'stale' || data.status === 'empty'
        ? data.status
        : 'unknown';
      const time = typeof data.time === 'number' && Number.isFinite(data.time) ? data.time : null;
      const staleAfterMs = typeof data.staleAfterMs === 'number' && Number.isFinite(data.staleAfterMs) ? data.staleAfterMs : null;
      const rows = data.rows
        .filter((row): row is Record<string, unknown> => isRecord(row) && Array.isArray(row.values))
        .map((row) => ({
          dimension: typeof row.dimension === 'string' ? row.dimension : null,
          values: (row.values as unknown[]).map((cell) =>
            typeof cell === 'number' || typeof cell === 'string' ? cell : null),
        }));
      return { status, time, staleAfterMs, rows };
    };
  }

  private handleCatalogChanged(): void {
    if (this.catalogRetryCount < MAX_CATALOG_RETRIES) {
      this.catalogRetryCount += 1;
      void this.loadProfile(this.lastRefreshAccess, true, true);
      return;
    }
    this.catalogChangedNotice = '监控模板发生变更，自动刷新后仍不一致，请点击刷新重试。';
  }

  private async loadProfile(refreshAccess: boolean, resetValues: boolean, isCatalogRetry: boolean): Promise<void> {
    this.abortController?.abort();
    const id = this.resourceId;
    const kind = this.resourceKind;
    const seq = ++this.requestSeq;
    this.lastRefreshAccess = refreshAccess;
    if (!isCatalogRetry) {
      this.catalogRetryCount = 0;
      this.catalogChangedNotice = '';
    }
    if (!id || !Number.isSafeInteger(id) || id <= 0) {
      this.loadState = 'idle';
      this.groups = [];
      this.catalogRevision = undefined;
      this.monitor = null;
      this.latestSampleTime = null;
      this.groupFetcher = undefined;
      return;
    }
    const controller = new AbortController();
    this.abortController = controller;
    if (this.loadState === 'idle' || resetValues) this.loadState = 'loading';
    this.loadError = '';
    try {
      const response = await authFetch(`/api/resources/${kind}/${id}/hertzbeat/metrics`, {
        signal: controller.signal,
        cache: 'no-store',
        redirect: 'error',
        ...(refreshAccess ? {} : { refreshAccess: false }),
      } as RequestInit);
      if (seq !== this.requestSeq) return;
      if (response.status === 404) {
        this.loadState = 'unbound';
        this.groups = [];
        this.catalogRevision = undefined;
        this.monitor = null;
        this.latestSampleTime = null;
        this.groupFetcher = undefined;
        this.emitBinding(false);
        if (this.canManage && this.isUnboundSyncNone) {
          void this.ensureCapabilities(seq, controller.signal, true);
        }
        return;
      }
      if (response.status === 401 || response.status === 403) {
        this.loadState = 'forbidden';
        this.groups = [];
        this.catalogRevision = undefined;
        this.monitor = null;
        this.latestSampleTime = null;
        this.groupFetcher = undefined;
        this.emitBinding(false);
        return;
      }
      if (!response.ok) {
        this.loadState = 'error';
        this.loadError = `读取监控配置失败（HTTP ${response.status}）`;
        return;
      }
      const body = await response.json().catch(() => null);
      if (seq !== this.requestSeq) return;
      if (!isRecord(body) || body.source !== 'hertzbeat' || !Array.isArray(body.metrics)) {
        this.loadState = 'error';
        this.loadError = '监控配置响应格式无效';
        return;
      }

      const previousMonitorId = this.monitor?.id ?? null;
      const wasBound = this.loadState === 'bound';
      const rawMonitor = isRecord(body.monitor) ? body.monitor : null;
      const monitorId = rawMonitor && typeof rawMonitor.id === 'number' && Number.isSafeInteger(rawMonitor.id) && rawMonitor.id > 0
        ? rawMonitor.id
        : null;
      this.monitor = monitorId !== null ? {
        id: monitorId,
        name: typeof rawMonitor?.name === 'string' ? rawMonitor.name : null,
        intervalSeconds: typeof rawMonitor?.intervalSeconds === 'number' ? rawMonitor.intervalSeconds : null,
        cronExpression: typeof rawMonitor?.cronExpression === 'string' ? rawMonitor.cronExpression : null,
        status: rawMonitor?.status === 'up' || rawMonitor?.status === 'down' || rawMonitor?.status === 'paused' ? rawMonitor.status : 'unknown',
        instance: typeof rawMonitor?.instance === 'string' ? rawMonitor.instance : null,
      } : null;

      this.groups = parseProfileGroups(body.groups);
      this.catalogRevision = typeof body.catalogRevision === 'string' && CATALOG_REVISION_PATTERN.test(body.catalogRevision)
        ? body.catalogRevision
        : undefined;
      this.groupFetcher = this.createGroupFetcher(kind, id, refreshAccess);
      const monitorChanged = (previousMonitorId !== null && monitorId !== previousMonitorId)
        || (wasBound && previousMonitorId !== monitorId);
      if (resetValues || monitorChanged) {
        this.latestSampleTime = null;
        this.groupResetKey += 1;
      }
      this.groupFetchKey += 1;
      this.loadState = 'bound';
      this.emitBinding(true);

      const effectiveMonitorId = this.monitor?.id ?? this.hertzbeat?.monitorId ?? null;
      if (effectiveMonitorId !== null) {
        void this.ensureCapabilities(seq, controller.signal, false);
      }
    } catch {
      if (seq !== this.requestSeq || controller.signal.aborted) return;
      this.loadState = 'error';
      this.loadError = '无法连接 Slide 监控接口，请稍后重试';
    }
  }

  private async runResourceAction(action: 'push' | 'sync' | 'rebuild'): Promise<void> {
    if (!this.canManage || !this.resourceId || this.actionBusy) return;
    if (action === 'push' && !this.effectiveManagedInventory) return;
    const aSeq = ++this.actionSeq;
    const targetKey = this.loadedKey;
    const isCurrent = () => aSeq === this.actionSeq && this.isConnected && targetKey === this.loadedKey;
    const endpointAction = action === 'rebuild' ? 'rebuild' : 'sync';
    this.actionBusy = action;
    this.actionError = '';
    this.actionErrorSeverity = 'danger';
    try {
      const response = await authFetch(`/api/monitoring/hertzbeat/resources/${this.resourceKind}/${this.resourceId}/${endpointAction}`, {
        method: 'POST',
      });
      const body = await response.json().catch(() => null) as Record<string, unknown> | null;
      if (!isCurrent()) return;
      if (!response.ok) {
        const fallback = action === 'rebuild'
          ? '重建监控失败'
          : action === 'push'
            ? '推送监控到 HertzBeat 失败'
            : '同步核对失败';
        const message = formatHertzBeatSyncError(typeof body?.error === 'string' ? body.error : undefined, fallback);
        this.actionError = message;
        this.actionErrorSeverity = 'danger';
        showToast(message, 'error');
        return;
      }
      const toast = describeResourceSyncActionToast(body as HertzBeatSyncOutcomeDto | null, action);
      if (toast.type === 'warning') {
        this.actionError = toast.message;
        this.actionErrorSeverity = 'warn';
      }
      showToast(toast.message, toast.type);
      const event = new CustomEvent('hertzbeat-updated', { bubbles: true, composed: true, cancelable: true });
      this.dispatchEvent(event);
      if (!event.defaultPrevented && isCurrent()) {
        await this.loadProfile(true, false, false);
      }
    } catch {
      if (!isCurrent()) return;
      this.actionError = '请求失败，请检查网络连接';
      this.actionErrorSeverity = 'danger';
      showToast(this.actionError, 'error');
    } finally {
      if (isCurrent()) this.actionBusy = '';
    }
  }

  private get externalMonitorTarget(): { directUrl: string; jumpUrl: string } | null {
    const monitorId = this.monitor?.id ?? this.hertzbeat?.monitorId ?? null;
    if (!monitorId || !Number.isSafeInteger(monitorId) || monitorId <= 0) return null;
    const origin = safeHttpOrigin(this.uiOrigin)
      ?? safeHttpOrigin(this.capabilities?.uiOrigin)
      ?? safeHttpOrigin(this.resolvedUiOrigin);
    if (!origin) return null;
    const basePath = (window as { __SLIDE_CONTROL_UI_BASE_PATH__?: string }).__SLIDE_CONTROL_UI_BASE_PATH__;
    return {
      directUrl: `${origin}/monitors/${monitorId}`,
      jumpUrl: buildHertzBeatJumpPath(monitorId, origin, basePath),
    };
  }

  private get hiddenGroupIds(): ReadonlySet<string> {
    return this.resourceKind === 'instance' ? INSTANCE_HIDDEN_DETAIL_GROUPS : DEFAULT_HIDDEN_DETAIL_GROUPS;
  }

  private renderSyncActions() {
    const syncStatus = this.hertzbeat?.syncStatus;
    const externalTarget = this.externalMonitorTarget;
    const showPush = this.canPushUnbound;
    const showRetry = this.canManage && (syncStatus === 'sync_failed' || syncStatus === 'creating');
    const showRebuild = this.canManage && syncStatus === 'remote_missing';
    const showVerify = this.canManage && (syncStatus === 'synced' || syncStatus === 'remote_missing');
    if (!showPush && !showRetry && !showRebuild && !showVerify && !externalTarget) return nothing;
    return html`
      <div class="header-actions">
        ${showPush ? html`
          <button
            type="button"
            class="btn-primary btn-sm"
            data-action="push-hertzbeat"
            aria-busy=${String(this.actionBusy === 'push')}
            ?disabled=${Boolean(this.actionBusy)}
            @click=${() => void this.runResourceAction('push')}
          >
            ${this.actionBusy === 'push' ? '推送中…' : '推送监控到 HertzBeat'}
          </button>
        ` : nothing}
        ${showRetry ? html`
          <button type="button" class="btn btn-sm" ?disabled=${Boolean(this.actionBusy)} @click=${() => void this.runResourceAction('sync')}>
            ${this.actionBusy === 'sync' ? '同步中…' : '重试同步'}
          </button>
        ` : nothing}
        ${showRebuild ? html`
          <button type="button" class="btn-primary btn-sm" ?disabled=${Boolean(this.actionBusy)} @click=${() => void this.runResourceAction('rebuild')}>
            ${this.actionBusy === 'rebuild' ? '重建中…' : '重建监控'}
          </button>
        ` : nothing}
        ${showVerify ? html`
          <button type="button" class="btn btn-sm" ?disabled=${Boolean(this.actionBusy)} @click=${() => void this.runResourceAction('sync')}>
            ${this.actionBusy === 'sync' ? '核对中…' : '核对状态'}
          </button>
        ` : nothing}
        ${externalTarget ? html`
          <a
            class="btn-primary btn-sm"
            href=${externalTarget.jumpUrl}
            title=${externalTarget.directUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            在 HertzBeat 中查看完整图表 ${icons['external-link']}
          </a>
        ` : nothing}
      </div>
    `;
  }

  override render() {
    if (this.loadState === 'idle') return nothing;
    if (this.loadState === 'loading') {
      return html`
        <app-card>
          <span slot="header">实时监控数据</span>
          <div class="skeleton-stack" role="status" aria-label="正在加载监控数据">
            <div class="skeleton skeleton-group"></div>
            <div class="skeleton skeleton-group"></div>
          </div>
        </app-card>
      `;
    }
    if (this.loadState === 'forbidden') {
      return html`
        <app-card>
          <span slot="header">实时监控数据</span>
          <app-empty-state title="无权查看监控数据" description="当前账号缺少读取该资源监控指标的权限。"></app-empty-state>
        </app-card>
      `;
    }
    if (this.loadState === 'error') {
      return html`
        <app-card>
          <span slot="header">实时监控数据</span>
          <div class="notice notice--danger" role="alert">${this.loadError || '读取监控数据失败'}</div>
          <div class="empty-actions">
            <button type="button" class="btn btn-refresh" @click=${() => void this.refresh(true)}>重试</button>
          </div>
        </app-card>
      `;
    }

    const syncBadge = hertzbeatSyncBadge(this.hertzbeat);
    if (this.loadState === 'unbound') {
      const hasPendingSync = Boolean(this.hertzbeat && ['creating', 'sync_failed', 'remote_missing'].includes(this.hertzbeat.syncStatus));
      const showPush = this.canPushUnbound;
      const description = hasPendingSync
        ? (this.hertzbeat?.syncStatus === 'remote_missing'
            ? 'HertzBeat 中未找到对应监控任务，资产记录仍保留。可点击下方按钮核对状态或重建监控。'
            : '当前资源已保存但尚未完成 HertzBeat 监控同步。')
        : showPush
          ? '当前资源尚未绑定 HertzBeat 监控任务，可点击下方按钮将已保存凭据推送到 HertzBeat 创建监控。'
          : '关联或导入 HertzBeat 监控任务后可在此查看实时指标并跳转完整图表。';
      return html`
        <app-card>
          <span slot="header">实时监控数据</span>
          ${this.hertzbeat?.lastError ? html`<div class="notice notice--danger" role="alert">${formatHertzBeatSyncError(this.hertzbeat.lastError)}</div>` : nothing}
          ${this.actionError ? html`<div class="notice ${this.actionErrorSeverity === 'warn' ? 'notice--warn' : 'notice--danger'}" role="alert">${this.actionError}</div>` : nothing}
          <app-empty-state title="未关联监控" description=${description}></app-empty-state>
          ${hasPendingSync || showPush ? html`<div class="empty-actions">${this.renderSyncActions()}</div>` : nothing}
        </app-card>
      `;
    }

    const monitorId = this.monitor?.id ?? this.hertzbeat?.monitorId ?? null;
    const intervalSeconds = this.monitor?.intervalSeconds ?? null;
    const cronExpression = this.monitor?.cronExpression?.trim() || null;
    const scheduleLabel = intervalSeconds !== null
      ? `采集周期 ${intervalSeconds}s`
      : cronExpression
        ? `Cron ${cronExpression}`
        : this.monitor
          ? '自定义调度（以 HertzBeat 为准）'
          : '';
    const badge = this.monitor ? taskStatusBadge(this.monitor.status) : null;
    const latest = this.latestSampleTime;
    const meta = [
      monitorId !== null ? `任务 #${monitorId}` : '',
      scheduleLabel,
      this.monitor?.instance ? `采集目标 ${this.monitor.instance}` : '',
      latest !== null ? `最近采样 ${formatMetricTimestamp(latest)}` : '',
    ].filter(Boolean);
    const hasExternalLink = Boolean(this.externalMonitorTarget);
    const scheduleHint = hasExternalLink
      ? '采集周期、Cron 调度与高级采集参数由 HertzBeat 管理，可点击右侧「在 HertzBeat 中查看完整图表」前往调整'
      : '采集周期、Cron 调度与高级采集参数由 HertzBeat 管理，请在 HertzBeat 原生界面调整';

    return html`
      <app-card>
        <div slot="header" class="header-bar">
          <div class="header-left">
            <div class="header-title">
              <span>实时监控数据</span>
              ${badge ? html`<app-badge variant=${badge.variant}>${badge.label}</app-badge>` : nothing}
              ${syncBadge ? html`<app-badge variant=${syncBadge.variant} title=${syncBadge.title}>${syncBadge.label}</app-badge>` : nothing}
            </div>
            ${meta.length ? html`<div class="header-meta">${meta.join(' · ')}</div>` : nothing}
            ${monitorId !== null ? html`<div class="header-hint" data-schedule-hint="hertzbeat">${scheduleHint}</div>` : nothing}
          </div>
          ${this.renderSyncActions()}
        </div>

        ${this.note ? html`<div class="notice notice--warn" role="note">${this.note}</div>` : nothing}
        ${this.catalogChangedNotice ? html`<div class="notice notice--warn" role="alert">${this.catalogChangedNotice}</div>` : nothing}
        ${this.hertzbeat?.syncStatus === 'remote_missing' ? html`
          <div class="notice notice--warn" role="alert">HertzBeat 中未找到对应监控任务（资产保留）；可点击「重建监控」重新推送。</div>
        ` : nothing}
        ${this.hertzbeat?.lastError && this.hertzbeat.syncStatus === 'sync_failed' ? html`
          <div class="notice notice--danger" role="alert">${formatHertzBeatSyncError(this.hertzbeat.lastError)}</div>
        ` : nothing}
        ${this.actionError ? html`<div class="notice ${this.actionErrorSeverity === 'warn' ? 'notice--warn' : 'notice--danger'}" role="alert">${this.actionError}</div>` : nothing}

        <hertzbeat-metric-groups
          .groups=${this.groups}
          .catalogRevision=${this.catalogRevision}
          .fetcher=${this.groupFetcher}
          .hiddenGroupIds=${this.hiddenGroupIds}
          .concurrency=${GROUP_FETCH_CONCURRENCY}
          .active=${this.active}
          .fetchKey=${this.groupFetchKey}
          .resetKey=${this.groupResetKey}
          .compactSingleMetrics=${this.resourceKind === 'instance'}
          emptyMessage="该监控任务暂无可展示的实时指标组，请点击右上角在 HertzBeat 中查看完整图表。"
          @catalog-changed=${() => this.handleCatalogChanged()}
          @sample-time-change=${(event: CustomEvent<number | null>) => { this.latestSampleTime = event.detail; }}
        ></hertzbeat-metric-groups>
      </app-card>
    `;
  }
}

if (!customElements.get('hertzbeat-kpi-summary')) {
  customElements.define('hertzbeat-kpi-summary', HertzbeatKpiSummary);
}
