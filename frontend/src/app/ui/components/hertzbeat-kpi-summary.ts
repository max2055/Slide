import { LitElement, css, html, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { authFetch } from '../../../api/index.js';
import { icons } from '../../../icons.js';
import type { HertzBeatResourceSummary } from '../../../api/generated/public-api.js';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.ts';
import './app-badge.ts';
import './app-card.js';
import './app-empty-state.js';
import { showToast } from './app-toast-container.js';
import {
  fetchHertzBeatCapabilities,
  formatHertzBeatSyncError,
  hertzbeatSyncBadge,
  safeHttpOrigin,
  type HertzBeatResourceKind,
} from './hertzbeat-resource-helpers.js';

interface ProfileMetric {
  id: string;
  label: string;
  unit: string | null;
  valueType: 'number' | 'state';
  dimension: { id: string; label: string } | null;
  history: boolean;
}

interface ProfileMonitor {
  id: number;
  name: string | null;
  intervalSeconds: number | null;
  cronExpression?: string | null;
  status: 'up' | 'down' | 'paused' | 'unknown';
  instance?: string | null;
}

interface MetricRow {
  dimension: string | null;
  value: number | string | null;
}

interface LatestMetricState {
  status: 'available' | 'empty' | 'stale' | 'unknown' | 'error';
  time: number | null;
  rows: MetricRow[];
  reason?: string;
}

const numberFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function toFiniteNumber(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && /^-?\d+(?:\.\d+)?$/u.test(raw.trim())) {
    const parsed = Number(raw.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function formatTimestamp(ms: number | null): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '未知';
  return new Date(ms).toLocaleString('zh-CN', { hour12: false });
}

function taskStatusBadge(status: ProfileMonitor['status']): { variant: 'ok' | 'danger' | 'muted' | 'warn'; label: string } {
  switch (status) {
    case 'up': return { variant: 'ok', label: '采集正常' };
    case 'down': return { variant: 'danger', label: '目标不可达' };
    case 'paused': return { variant: 'muted', label: '已暂停' };
    default: return { variant: 'warn', label: '状态未知' };
  }
}

function interfaceStateLabel(raw: unknown): 'up' | 'down' | 'unknown' {
  const normalized = String(raw ?? '').trim().toLowerCase();
  if (normalized === '1' || normalized === 'up') return 'up';
  if (normalized === '2' || normalized === 'down' || normalized === 'lowerlayerdown' || normalized === 'notpresent') return 'down';
  return 'unknown';
}

function dmStateVariant(stateText: string): 'ok' | 'info' | 'warn' | 'danger' | 'muted' {
  const upper = stateText.toUpperCase();
  if (upper === 'OPEN') return 'ok';
  if (upper === 'MOUNT' || upper === 'STARTUP') return 'info';
  if (upper === 'SUSPEND') return 'warn';
  if (upper === 'SHUTDOWN') return 'danger';
  return 'muted';
}

@customElement('hertzbeat-kpi-summary')
export class HertzbeatKpiSummary extends LitElement {
  @property() resourceKind: HertzBeatResourceKind = 'instance';
  @property({ type: Number }) resourceId: number | null = null;
  @property({ type: Boolean, reflect: true }) active = true;
  @property({ attribute: false }) hertzbeat: HertzBeatResourceSummary | null | undefined = undefined;
  @property({ type: Boolean }) canManage = false;
  @property() uiOrigin: string | null | undefined = undefined;
  @property() note = '';

  @state() private loadState: 'idle' | 'loading' | 'bound' | 'unbound' | 'forbidden' | 'error' = 'idle';
  @state() private loadError = '';
  @state() private metrics: ProfileMetric[] = [];
  @state() private monitor: ProfileMonitor | null = null;
  @state() private resolvedUiOrigin: string | null = null;
  @state() private values: Record<string, LatestMetricState> = {};
  @state() private querying = false;
  @state() private actionBusy: '' | 'sync' | 'rebuild' = '';
  @state() private actionError = '';

  private requestSeq = 0;
  private actionSeq = 0;
  private abortController: AbortController | null = null;
  private loadedKey = '';
  private queriedForProfile = false;
  private capabilitiesFetched = false;
  private openingExternal = false;

  static override styles = [sharedBtnStyles, css`
    :host { display: block; min-width: 0; }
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
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
      gap: var(--space-md);
    }
    .kpi-tile {
      display: flex;
      flex-direction: column;
      gap: var(--space-xs);
      padding: var(--space-md);
      border: 1px solid var(--border);
      border-radius: var(--radius-md);
      background: var(--bg-elevated);
      min-width: 0;
    }
    .kpi-label-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--space-xs);
    }
    .kpi-label {
      font-size: var(--text-xs);
      color: var(--muted);
      font-weight: 500;
      overflow-wrap: anywhere;
    }
    .kpi-value {
      font-size: var(--text-xl);
      font-weight: 700;
      color: var(--text-strong);
      line-height: 1.25;
      display: flex;
      align-items: baseline;
      gap: 4px;
      flex-wrap: wrap;
    }
    .kpi-value--muted {
      font-size: var(--text-md);
      font-weight: 500;
      color: var(--muted);
    }
    .kpi-unit { font-size: var(--text-xs); font-weight: 500; color: var(--muted); }
    .kpi-bar {
      height: 6px;
      border-radius: var(--radius-full);
      background: var(--border);
      overflow: hidden;
      margin-top: 2px;
    }
    .kpi-bar__fill {
      height: 100%;
      border-radius: var(--radius-full);
      background: var(--accent-solid);
      transition: width 0.2s ease;
    }
    .kpi-bar__fill--warn { background: var(--warn); }
    .kpi-bar__fill--danger { background: var(--danger); }
    .kpi-sub {
      margin: var(--space-xs) 0 0;
      padding: var(--space-xs) 0 0;
      border-top: 1px dashed var(--border);
      list-style: none;
      display: grid;
      gap: 4px;
      font-size: var(--text-xs);
      color: var(--text);
    }
    .kpi-sub li {
      display: flex;
      justify-content: space-between;
      gap: var(--space-sm);
      min-width: 0;
    }
    .kpi-sub__key {
      color: var(--muted);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      min-width: 0;
    }
    .kpi-sub__val { font-weight: 500; white-space: nowrap; flex-shrink: 0; }
    .kpi-foot {
      margin-top: auto;
      padding-top: var(--space-xs);
      font-size: 11px;
      color: var(--muted);
    }
    .empty-actions {
      display: flex;
      justify-content: center;
      gap: var(--space-sm);
      flex-wrap: wrap;
      margin-top: var(--space-md);
    }
    .loading-state {
      padding: var(--space-xl);
      text-align: center;
      color: var(--muted);
      font-size: var(--text-sm);
    }
    .skeleton-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
      gap: var(--space-md);
    }
    .skeleton-tile {
      height: 104px;
      border-radius: var(--radius-md);
      background: var(--border);
      opacity: 0.35;
    }
  `];

  override disconnectedCallback(): void {
    this.requestSeq++;
    this.actionSeq++;
    this.abortController?.abort();
    this.abortController = null;
    super.disconnectedCallback();
  }

  override willUpdate(changed: Map<string, unknown>): void {
    if (changed.has('resourceKind') || changed.has('resourceId')) {
      const nextKey = `${this.resourceKind}:${this.resourceId ?? ''}`;
      if (nextKey !== this.loadedKey) {
        this.loadedKey = nextKey;
        this.actionSeq++;
        this.queriedForProfile = false;
        this.loadState = this.resourceId ? 'loading' : 'idle';
        this.loadError = '';
        this.metrics = [];
        this.monitor = null;
        this.values = {};
        this.querying = false;
        this.actionBusy = '';
        this.actionError = '';
        void this.loadProfile(true, true);
      }
    } else if (changed.has('active') && this.active && this.loadState === 'bound' && !this.queriedForProfile) {
      void this.queryLatestMetrics(this.requestSeq, this.abortController?.signal, true, true);
    }
  }

  async refresh(refreshAccess = true): Promise<void> {
    if (!this.resolvedUiOrigin) this.capabilitiesFetched = false;
    await this.loadProfile(refreshAccess, false);
  }

  private emitBinding(bound: boolean): void {
    this.dispatchEvent(new CustomEvent<boolean>('hertzbeat-binding', {
      detail: bound,
      bubbles: true,
      composed: true,
    }));
  }

  private async ensureUiOrigin(seq: number, signal: AbortSignal): Promise<void> {
    if (safeHttpOrigin(this.uiOrigin) || this.resolvedUiOrigin || this.capabilitiesFetched) return;
    const caps = await fetchHertzBeatCapabilities(signal);
    if (!caps.ok || seq !== this.requestSeq || signal.aborted) return;
    this.capabilitiesFetched = true;
    this.resolvedUiOrigin = caps.uiOrigin;
  }

  private async loadProfile(refreshAccess: boolean, resetValues: boolean): Promise<void> {
    this.abortController?.abort();
    const id = this.resourceId;
    const kind = this.resourceKind;
    const seq = ++this.requestSeq;
    if (!id || !Number.isSafeInteger(id) || id <= 0) {
      this.loadState = 'idle';
      this.metrics = [];
      this.monitor = null;
      this.values = {};
      this.querying = false;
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
        this.metrics = [];
        this.monitor = null;
        this.values = {};
        this.emitBinding(false);
        return;
      }
      if (response.status === 401 || response.status === 403) {
        this.loadState = 'forbidden';
        this.metrics = [];
        this.monitor = null;
        this.values = {};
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
      const parsedMetrics: ProfileMetric[] = [];
      const seenIds = new Set<string>();
      for (const entry of body.metrics) {
        if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.label !== 'string') continue;
        // Skip native display catalog entries (not registered for operation:'latest' in metric-catalog.ts).
        if (entry.id.startsWith('native.') || seenIds.has(entry.id)) continue;
        seenIds.add(entry.id);
        parsedMetrics.push({
          id: entry.id,
          label: entry.label,
          unit: typeof entry.unit === 'string' ? entry.unit : null,
          valueType: entry.valueType === 'state' ? 'state' : 'number',
          dimension: isRecord(entry.dimension) && typeof entry.dimension.id === 'string' && typeof entry.dimension.label === 'string'
            ? { id: entry.dimension.id, label: entry.dimension.label }
            : null,
          history: entry.history === true,
        });
      }
      const rawMonitor = isRecord(body.monitor) ? body.monitor : null;
      const monitorId = rawMonitor && typeof rawMonitor.id === 'number' && Number.isSafeInteger(rawMonitor.id) && rawMonitor.id > 0
        ? rawMonitor.id : null;
      this.monitor = monitorId !== null ? {
        id: monitorId,
        name: typeof rawMonitor?.name === 'string' ? rawMonitor.name : null,
        intervalSeconds: typeof rawMonitor?.intervalSeconds === 'number' ? rawMonitor.intervalSeconds : null,
        cronExpression: typeof rawMonitor?.cronExpression === 'string' ? rawMonitor.cronExpression : null,
        status: rawMonitor?.status === 'up' || rawMonitor?.status === 'down' || rawMonitor?.status === 'paused' ? rawMonitor.status : 'unknown',
        instance: typeof rawMonitor?.instance === 'string' ? rawMonitor.instance : null,
      } : null;
      this.metrics = parsedMetrics;
      this.loadState = 'bound';
      this.emitBinding(true);

      const effectiveMonitorId = this.monitor?.id ?? this.hertzbeat?.monitorId ?? null;
      if (effectiveMonitorId !== null) {
        void this.ensureUiOrigin(seq, controller.signal);
      }
      if (this.active) {
        await this.queryLatestMetrics(seq, controller.signal, refreshAccess, resetValues);
      } else {
        if (resetValues) this.values = {};
        this.queriedForProfile = false;
      }
    } catch {
      if (seq !== this.requestSeq || controller.signal.aborted) return;
      this.loadState = 'error';
      this.loadError = '无法连接 Slide 监控接口，请稍后重试';
      this.querying = false;
    }
  }

  private async queryLatestMetrics(seq: number, signal: AbortSignal | undefined, refreshAccess: boolean, resetValues: boolean): Promise<void> {
    const id = this.resourceId;
    const kind = this.resourceKind;
    if (!id || !this.metrics.length) {
      this.values = {};
      this.querying = false;
      this.queriedForProfile = true;
      return;
    }
    this.querying = true;
    this.queriedForProfile = true;
    const nextValues: Record<string, LatestMetricState> = {};
    if (!resetValues) {
      for (const metric of this.metrics) {
        if (Object.hasOwn(this.values, metric.id)) nextValues[metric.id] = this.values[metric.id];
      }
    }
    await Promise.allSettled(this.metrics.map(async (metric) => {
      try {
        const response = await authFetch(`/api/resources/${kind}/${id}/hertzbeat/metrics/query`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal,
          cache: 'no-store',
          redirect: 'error',
          body: JSON.stringify({ operation: 'latest', metricId: metric.id }),
          ...(refreshAccess ? {} : { refreshAccess: false }),
        } as RequestInit);
        if (seq !== this.requestSeq) return;
        if (!response.ok) {
          nextValues[metric.id] = { status: 'error', time: null, rows: [], reason: `HTTP ${response.status}` };
          return;
        }
        const body = await response.json().catch(() => null);
        const data = isRecord(body) && body.code === 0 && isRecord(body.data) ? body.data : null;
        if (!data || data.operation !== 'latest' || !Array.isArray(data.rows)) {
          nextValues[metric.id] = { status: 'unknown', time: null, rows: [], reason: '响应格式无效' };
          return;
        }
        const status = data.status === 'available' || data.status === 'stale' || data.status === 'empty'
          ? data.status : 'unknown';
        const time = typeof data.time === 'number' && Number.isFinite(data.time) ? data.time : null;
        const rows: MetricRow[] = data.rows
          .filter((row): row is Record<string, unknown> => isRecord(row))
          .map((row) => ({
            dimension: typeof row.dimension === 'string' ? row.dimension : null,
            value: typeof row.value === 'number' || typeof row.value === 'string' ? row.value : null,
          }));
        nextValues[metric.id] = { status, time, rows };
      } catch {
        if (seq !== this.requestSeq || signal?.aborted) return;
        nextValues[metric.id] = { status: 'error', time: null, rows: [], reason: '读取失败' };
      }
    }));
    if (seq !== this.requestSeq) return;
    this.values = nextValues;
    this.querying = false;
  }

  private async runResourceAction(action: 'sync' | 'rebuild'): Promise<void> {
    if (!this.canManage || !this.resourceId || this.actionBusy) return;
    const aSeq = ++this.actionSeq;
    const targetKey = this.loadedKey;
    const isCurrent = () => aSeq === this.actionSeq && this.isConnected && targetKey === this.loadedKey;
    this.actionBusy = action;
    this.actionError = '';
    try {
      const response = await authFetch(`/api/monitoring/hertzbeat/resources/${this.resourceKind}/${this.resourceId}/${action}`, {
        method: 'POST',
      });
      const body = await response.json().catch(() => null) as Record<string, unknown> | null;
      if (!isCurrent()) return;
      if (!response.ok) {
        const message = formatHertzBeatSyncError(typeof body?.error === 'string' ? body.error : undefined, action === 'rebuild' ? '重建监控失败' : '同步核对失败');
        this.actionError = message;
        showToast(message, 'error');
        return;
      }
      if (body?.synced === false && typeof body?.warning === 'string') {
        const msg = formatHertzBeatSyncError(body.warning, '同步完成但存在告警');
        this.actionError = msg;
        showToast(msg, 'warning');
      } else if (body?.syncStatus === 'remote_missing') {
        showToast('核对完成：HertzBeat 中未找到该监控任务', 'warning');
      } else {
        showToast(action === 'rebuild' ? '监控任务已重建并同步' : '监控状态已核对同步', 'success');
      }
      const event = new CustomEvent('hertzbeat-updated', { bubbles: true, composed: true, cancelable: true });
      this.dispatchEvent(event);
      if (!event.defaultPrevented && isCurrent()) {
        await this.loadProfile(true, false);
      }
    } catch {
      if (!isCurrent()) return;
      this.actionError = '请求失败，请检查网络连接';
      showToast(this.actionError, 'error');
    } finally {
      if (isCurrent()) this.actionBusy = '';
    }
  }

  private get externalMonitorUrl(): string | null {
    const monitorId = this.monitor?.id ?? this.hertzbeat?.monitorId ?? null;
    if (!monitorId || !Number.isSafeInteger(monitorId) || monitorId <= 0) return null;
    const origin = safeHttpOrigin(this.uiOrigin) ?? safeHttpOrigin(this.resolvedUiOrigin);
    return origin ? `${origin}/monitors/${monitorId}` : null;
  }

  private async openExternalMonitor(event: MouseEvent, fallbackUrl: string): Promise<void> {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    const monitorId = this.monitor?.id ?? this.hertzbeat?.monitorId ?? null;
    const origin = safeHttpOrigin(this.uiOrigin) ?? safeHttpOrigin(this.resolvedUiOrigin);
    if (!monitorId || !Number.isSafeInteger(monitorId) || monitorId <= 0 || !origin) return;
    if (this.openingExternal) {
      event.preventDefault();
      return;
    }

    // Open synchronously before preventDefault so a blocked popup lets the native <a target="_blank">
    // handle navigation without minting an unused SSO session.
    const popup = window.open('about:blank', '_blank');
    if (!popup) return;
    event.preventDefault();
    try { popup.opener = null; } catch { /* ignore cross-context */ }

    const navigate = (url: string) => {
      if (popup.closed) return;
      try {
        popup.location.replace(url);
      } catch {
        try { popup.close(); } catch { /* ignore cross-context */ }
      }
    };

    this.openingExternal = true;
    try {
      const res = await authFetch('/api/monitoring/hertzbeat/sso-session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      if (!res.ok) {
        navigate(fallbackUrl);
        return;
      }
      const data = await res.json().catch(() => null) as {
        token?: unknown;
        refreshToken?: unknown;
        user?: unknown;
        uiOrigin?: unknown;
      } | null;
      const mintedOrigin = typeof data?.uiOrigin === 'string' ? safeHttpOrigin(data.uiOrigin) : null;
      if (!data || typeof data.token !== 'string' || !data.token || !mintedOrigin || mintedOrigin !== origin) {
        navigate(fallbackUrl);
        return;
      }
      const hash = new URLSearchParams();
      hash.set('t', data.token);
      if (typeof data.refreshToken === 'string' && data.refreshToken) {
        hash.set('r', data.refreshToken);
      }
      if (data.user && typeof data.user === 'object' && !Array.isArray(data.user)) {
        hash.set('u', JSON.stringify(data.user));
      }
      const next = `/monitors/${monitorId}`;
      navigate(`${mintedOrigin}/slide-sso.html?next=${encodeURIComponent(next)}#${hash.toString()}`);
    } catch {
      navigate(fallbackUrl);
    } finally {
      this.openingExternal = false;
    }
  }

  private get latestSampleTime(): number | null {
    let latest: number | null = null;
    for (const entry of Object.values(this.values)) {
      if (entry.time !== null && (latest === null || entry.time > latest)) {
        latest = entry.time;
      }
    }
    return latest;
  }

  private renderMetricTile(metric: ProfileMetric) {
    const entry = this.values[metric.id];
    if (!entry) {
      return html`
        <div class="kpi-tile" data-metric-id=${metric.id}>
          <div class="kpi-label-row"><span class="kpi-label">${metric.label}</span></div>
          <div class="kpi-value kpi-value--muted">${this.querying ? '读取中…' : '待读取'}</div>
        </div>
      `;
    }

    if (entry.status === 'empty') {
      return html`
        <div class="kpi-tile" data-metric-id=${metric.id}>
          <div class="kpi-label-row">
            <span class="kpi-label">${metric.label}</span>
            <app-badge variant="muted">未采集</app-badge>
          </div>
          <div class="kpi-value kpi-value--muted">暂无样本</div>
          <div class="kpi-foot">尚未收到有效采集数据</div>
        </div>
      `;
    }

    if (entry.status === 'unknown' || entry.status === 'error') {
      return html`
        <div class="kpi-tile" data-metric-id=${metric.id} title=${entry.reason ?? '样本状态未知'}>
          <div class="kpi-label-row">
            <span class="kpi-label">${metric.label}</span>
            <app-badge variant="warn">未知</app-badge>
          </div>
          <div class="kpi-value kpi-value--muted">未知</div>
          <div class="kpi-foot">${entry.reason ?? '无法确认当前指标值'}</div>
        </div>
      `;
    }

    const staleBadge = entry.status === 'stale' ? html`<app-badge variant="warn">已过期</app-badge>` : nothing;
    const foot = html`<div class="kpi-foot">${entry.status === 'stale' ? '最后采样：' : '采样时间：'}${formatTimestamp(entry.time)}</div>`;

    // Disk usage by mount
    if (metric.id === 'linux.disk.usage-by-mount') {
      const mounts = entry.rows
        .map((row) => ({ mount: row.dimension, pct: toFiniteNumber(row.value) }))
        .filter((item): item is { mount: string; pct: number } => Boolean(item.mount) && item.pct !== null)
        .sort((a, b) => b.pct - a.pct);
      if (!mounts.length) return this.renderUnknownTile(metric, '无有效挂载点样本', entry.time);
      const top = mounts[0];
      const clamped = Math.max(0, Math.min(100, top.pct));
      const fillClass = clamped >= 90 ? 'kpi-bar__fill--danger' : clamped >= 80 ? 'kpi-bar__fill--warn' : '';
      return html`
        <div class="kpi-tile" data-metric-id=${metric.id}>
          <div class="kpi-label-row"><span class="kpi-label">${metric.label}</span>${staleBadge}</div>
          <div class="kpi-value">${numberFormat.format(top.pct)}<span class="kpi-unit">%（最高 ${top.mount}）</span></div>
          <div class="kpi-bar" aria-hidden="true"><div class="kpi-bar__fill ${fillClass}" style=${`width:${clamped}%`}></div></div>
          <ul class="kpi-sub">
            ${mounts.slice(0, 5).map((item) => html`<li><span class="kpi-sub__key" title=${item.mount}>${item.mount}</span><span class="kpi-sub__val">${numberFormat.format(item.pct)}%</span></li>`)}
          </ul>
          ${foot}
        </div>
      `;
    }

    // SNMP interface oper state
    if (metric.id === 'snmp.huawei.interface-oper-state' || metric.id === 'snmp.if-mib.interface-oper-state') {
      const parsed = entry.rows
        .filter((row) => row.dimension !== null)
        .map((row) => ({ name: row.dimension!, state: interfaceStateLabel(row.value), raw: String(row.value ?? '') }));
      if (!parsed.length) return this.renderUnknownTile(metric, '无接口状态样本', entry.time);
      const up = parsed.filter((item) => item.state === 'up').length;
      const down = parsed.filter((item) => item.state === 'down').length;
      const unknown = parsed.length - up - down;
      const preview = [...parsed.filter((item) => item.state !== 'up'), ...parsed.filter((item) => item.state === 'up')].slice(0, 5);
      return html`
        <div class="kpi-tile" data-metric-id=${metric.id}>
          <div class="kpi-label-row"><span class="kpi-label">${metric.label}</span>${staleBadge}</div>
          <div class="kpi-value">
            ${unknown === parsed.length ? html`<span class="kpi-value--muted">${parsed.length} 个接口 · 未知</span>`
              : html`${up} / ${parsed.length}<span class="kpi-unit">在线${down > 0 ? ` · ${down} 断开` : ''}${unknown > 0 ? ` · ${unknown} 未知` : ''}</span>`}
          </div>
          <ul class="kpi-sub">
            ${preview.map((item) => html`<li><span class="kpi-sub__key" title=${item.name}>${metric.id === 'snmp.if-mib.interface-oper-state' ? `#${item.name}` : item.name}</span><span class="kpi-sub__val">${item.state === 'up' ? '正常' : item.state === 'down' ? '断开' : '未知'}</span></li>`)}
          </ul>
          ${foot}
        </div>
      `;
    }

    // Multi-row dimensioned numeric breakdown (e.g., postgresql.connections.by-database / by-state)
    if (metric.dimension !== null) {
      const items = entry.rows
        .filter((row) => row.dimension !== null)
        .map((row) => ({ key: row.dimension!, num: toFiniteNumber(row.value), raw: row.value }))
        .sort((a, b) => (b.num ?? -1) - (a.num ?? -1));
      if (!items.length) return this.renderUnknownTile(metric, '无有效分组样本', entry.time);
      const allNumeric = items.every((item) => item.num !== null);
      const total = allNumeric ? items.reduce((sum, item) => sum + (item.num ?? 0), 0) : null;
      return html`
        <div class="kpi-tile" data-metric-id=${metric.id}>
          <div class="kpi-label-row"><span class="kpi-label">${metric.label}</span>${staleBadge}</div>
          <div class="kpi-value">
            ${total !== null ? html`${numberFormat.format(total)}${metric.unit ? html`<span class="kpi-unit">${metric.unit}</span>` : nothing}`
              : html`${items.length}<span class="kpi-unit">项</span>`}
          </div>
          <ul class="kpi-sub">
            ${items.slice(0, 6).map((item) => html`<li><span class="kpi-sub__key" title=${item.key}>${item.key || '（空）'}</span><span class="kpi-sub__val">${item.num !== null ? `${numberFormat.format(item.num)}${metric.unit ? ` ${metric.unit}` : ''}` : item.raw === null ? '未知' : String(item.raw)}</span></li>`)}
          </ul>
          ${foot}
        </div>
      `;
    }

    // Scalar state metric (e.g. dm.instance.state)
    const first = entry.rows[0];
    if (metric.valueType === 'state') {
      const text = first && first.value !== null ? String(first.value).trim() : '';
      if (!text) return this.renderUnknownTile(metric, '状态值缺失', entry.time);
      return html`
        <div class="kpi-tile" data-metric-id=${metric.id}>
          <div class="kpi-label-row"><span class="kpi-label">${metric.label}</span>${staleBadge}</div>
          <div class="kpi-value">
            <app-badge variant=${metric.id === 'dm.instance.state' ? dmStateVariant(text) : 'info'}>${text}</app-badge>
          </div>
          ${foot}
        </div>
      `;
    }

    // Scalar numeric metric
    const numeric = first ? toFiniteNumber(first.value) : null;
    if (numeric === null) return this.renderUnknownTile(metric, '数值缺失或无效', entry.time);
    const isPercent = metric.unit === '%';
    const clamped = isPercent ? Math.max(0, Math.min(100, numeric)) : 0;
    const fillClass = clamped >= 90 ? 'kpi-bar__fill--danger' : clamped >= 80 ? 'kpi-bar__fill--warn' : '';
    return html`
      <div class="kpi-tile" data-metric-id=${metric.id}>
        <div class="kpi-label-row"><span class="kpi-label">${metric.label}</span>${staleBadge}</div>
        <div class="kpi-value">${numberFormat.format(numeric)}${metric.unit ? html`<span class="kpi-unit">${metric.unit}</span>` : nothing}</div>
        ${isPercent ? html`<div class="kpi-bar" aria-hidden="true"><div class="kpi-bar__fill ${fillClass}" style=${`width:${clamped}%`}></div></div>` : nothing}
        ${foot}
      </div>
    `;
  }

  private renderUnknownTile(metric: ProfileMetric, reason: string, time: number | null) {
    return html`
      <div class="kpi-tile" data-metric-id=${metric.id}>
        <div class="kpi-label-row">
          <span class="kpi-label">${metric.label}</span>
          <app-badge variant="warn">未知</app-badge>
        </div>
        <div class="kpi-value kpi-value--muted">未知</div>
        <div class="kpi-foot">${reason}${time ? ` · ${formatTimestamp(time)}` : ''}</div>
      </div>
    `;
  }

  private renderSyncActions() {
    const syncStatus = this.hertzbeat?.syncStatus;
    const externalUrl = this.externalMonitorUrl;
    const showRetry = this.canManage && (syncStatus === 'sync_failed' || syncStatus === 'creating');
    const showRebuild = this.canManage && syncStatus === 'remote_missing';
    const showVerify = this.canManage && (syncStatus === 'synced' || syncStatus === 'remote_missing');
    if (!showRetry && !showRebuild && !showVerify && !externalUrl) return nothing;
    return html`
      <div class="header-actions">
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
        ${externalUrl ? html`
          <a
            class="btn-primary btn-sm"
            href=${externalUrl}
            target="_blank"
            rel="noopener noreferrer"
            @click=${(e: MouseEvent) => void this.openExternalMonitor(e, externalUrl)}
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
          <span slot="header">监控数据摘要</span>
          <div class="skeleton-grid" role="status" aria-label="正在加载监控数据">
            <div class="skeleton-tile"></div>
            <div class="skeleton-tile"></div>
            <div class="skeleton-tile"></div>
          </div>
        </app-card>
      `;
    }
    if (this.loadState === 'forbidden') {
      return html`
        <app-card>
          <span slot="header">监控数据摘要</span>
          <app-empty-state title="无权查看监控数据" description="当前账号缺少读取该资源监控指标的权限。"></app-empty-state>
        </app-card>
      `;
    }
    if (this.loadState === 'error') {
      return html`
        <app-card>
          <span slot="header">监控数据摘要</span>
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
      const description = hasPendingSync
        ? (this.hertzbeat?.syncStatus === 'remote_missing'
            ? 'HertzBeat 中未找到对应监控任务，资产记录仍保留。可点击下方按钮核对状态或重建监控。'
            : '当前资源已保存但尚未完成 HertzBeat 监控同步。')
        : '关联或导入 HertzBeat 监控任务后可在此查看关键指标摘要并跳转完整图表。';
      return html`
        <app-card>
          <span slot="header">监控数据摘要</span>
          ${this.hertzbeat?.lastError ? html`<div class="notice notice--danger" role="alert">${formatHertzBeatSyncError(this.hertzbeat.lastError)}</div>` : nothing}
          ${this.actionError ? html`<div class="notice notice--danger" role="alert">${this.actionError}</div>` : nothing}
          <app-empty-state title="未关联监控" description=${description}></app-empty-state>
          ${hasPendingSync ? html`<div class="empty-actions">${this.renderSyncActions()}</div>` : nothing}
        </app-card>
      `;
    }

    const monitorId = this.monitor?.id ?? this.hertzbeat?.monitorId ?? null;
    const interval = this.monitor?.intervalSeconds ?? this.hertzbeat?.collectionInterval ?? null;
    const badge = this.monitor ? taskStatusBadge(this.monitor.status) : null;
    const latest = this.latestSampleTime;
    const meta = [
      monitorId !== null ? `任务 #${monitorId}` : '',
      interval !== null ? `采集周期 ${interval}s` : this.monitor?.cronExpression ? `Cron ${this.monitor.cronExpression}` : '',
      this.monitor?.instance ? `采集目标 ${this.monitor.instance}` : '',
      latest !== null ? `最近采样 ${formatTimestamp(latest)}` : '',
    ].filter(Boolean);

    return html`
      <app-card>
        <div slot="header" class="header-bar">
          <div class="header-left">
            <div class="header-title">
              <span>监控数据摘要</span>
              ${badge ? html`<app-badge variant=${badge.variant}>${badge.label}</app-badge>` : nothing}
              ${syncBadge ? html`<app-badge variant=${syncBadge.variant} title=${syncBadge.title}>${syncBadge.label}</app-badge>` : nothing}
            </div>
            ${meta.length ? html`<div class="header-meta">${meta.join(' · ')}</div>` : nothing}
          </div>
          ${this.renderSyncActions()}
        </div>

        ${this.note ? html`<div class="notice notice--warn" role="note">${this.note}</div>` : nothing}
        ${this.hertzbeat?.syncStatus === 'remote_missing' ? html`
          <div class="notice notice--warn" role="alert">HertzBeat 中未找到对应监控任务（资产保留）；可点击「重建监控」重新推送。</div>
        ` : nothing}
        ${this.hertzbeat?.lastError && this.hertzbeat.syncStatus === 'sync_failed' ? html`
          <div class="notice notice--danger" role="alert">${formatHertzBeatSyncError(this.hertzbeat.lastError)}</div>
        ` : nothing}
        ${this.actionError ? html`<div class="notice notice--danger" role="alert">${this.actionError}</div>` : nothing}

        ${this.metrics.length
          ? html`<div class="kpi-grid">${this.metrics.map((metric) => this.renderMetricTile(metric))}</div>`
          : html`<div class="loading-state">该监控任务暂无可展示的已注册核心指标，请点击右上角在 HertzBeat 中查看完整图表。</div>`}
      </app-card>
    `;
  }
}

if (!customElements.get('hertzbeat-kpi-summary')) {
  customElements.define('hertzbeat-kpi-summary', HertzbeatKpiSummary);
}
