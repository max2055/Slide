import { LitElement, css, html, nothing, type TemplateResult } from 'lit';
import { customElement, property, query, state } from 'lit/decorators.js';
import { ACCESS_TOKEN_REFRESHED_EVENT, apiClient, authFetch, SESSION_EXPIRED_EVENT } from '../../../api/index.js';
import { isRecord, maxViewerContentHeight, parseGroups, parseMetrics, parseMonitor, protocolVersion, ranges, type HistoryRange, type MetricQuery, type ViewerGroup, type ViewerMetric, type ViewerMonitor } from './hertzbeat-viewer-protocol.js';
import { nativeMetricLink, parseViewerSelection, saveViewerRange, saveViewerSelection, viewerRange, viewerSelection, type ViewerMode } from './hertzbeat-detail-navigation.js';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.js';
import type { ResourceMetricBrowser } from './resource-metric-browser.js';
import './app-card.js';
import './app-empty-state.js';

type State = { kind: 'loading' } | { kind: 'fallback' }
  | { kind: 'ready' | 'connecting' | 'connected'; src: string }
  | { kind: 'error'; message: string };

type ResourceKind = 'instance' | 'server' | 'network-device';

interface ViewerContext {
  resourceKind: ResourceKind;
  resourceId: number;
  metricUrl: string;
  metrics?: ViewerMetric[];
  groups?: ViewerGroup[];
  monitor?: ViewerMonitor;
  session: number;
  permissions: string | null;
  controller: AbortController;
  viewerOrigin?: string;
  catalogRevision?: string;
  lastCatalogCheck?: number;
  catalogRequest?: Promise<void>;
  expiresAt?: number;
  connection?: ViewerConnection;
}

interface ViewerConnection {
  port: MessagePort;
  controller: AbortController;
  pending: Set<string>;
}

const INVALIDATED = '权限或登录状态已变更，请重新连接。';
const EXPIRED = '登录凭证已到期，请重新连接。';
const LOAD_TIMEOUT = 12_000;
const QUERY_TIMEOUT = 10_000;
const CATALOG_INTERVAL = 30_000;
const MIN_CATALOG_INTERVAL = 1_000;

function parseProfile(value: unknown) {
  if (!isRecord(value) || value.source !== 'hertzbeat' || value.profileVersion !== 1
    || typeof value.viewerOrigin !== 'string' || value.viewerOrigin.length > 255) throw new Error();
  const metrics = parseMetrics(value.metrics);
  const groups = value.groups === undefined ? undefined : parseGroups(value.groups, metrics ?? []);
  const monitor = value.monitor === undefined ? undefined : parseMonitor(value.monitor);
  if (!metrics || (value.groups !== undefined && !groups) || (value.monitor !== undefined && !monitor)) throw new Error();
  const revision = value.catalogRevision;
  if (revision !== undefined && (typeof revision !== 'string' || !/^[a-z0-9_-]{16,128}$/u.test(revision))) throw new Error();
  const url = new URL(value.viewerOrigin);
  if (url.protocol !== 'https:' || url.origin !== value.viewerOrigin || url.origin === location.origin) throw new Error();
  url.searchParams.set('parentOrigin', location.origin);
  return { metrics, groups, monitor, url, revision: typeof revision === 'string' ? revision : undefined };
}

function normalizeQuery(value: Record<string, unknown>, metrics: readonly ViewerMetric[], groups: readonly ViewerGroup[]): MetricQuery | undefined {
  const keys = Object.keys(value).length;
  if (keys === 3 && value.operation === 'latest-group' && typeof value.metricId === 'string'
    && groups.some(group => group.id === value.metricId)) return { operation: 'latest-group', metricId: value.metricId };
  const metric = metrics.find(metric => metric.id === value.metricId);
  if (!metric) return;
  if (keys === 3 && value.operation === 'latest') {
    return { operation: 'latest', metricId: metric.id };
  }
  if (keys === 4 && metric.history && value.operation === 'history' && ranges.includes(value.range as HistoryRange)) {
    return { operation: 'history', metricId: metric.id, range: value.range as HistoryRange };
  }
}

function readTokenExpiry(): number | undefined {
  try {
    const payload = apiClient.getToken()?.split('.')[1];
    if (!payload) return;
    const claims: unknown = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')));
    if (isRecord(claims) && typeof claims.exp === 'number' && Number.isFinite(claims.exp * 1000)) {
      return claims.exp * 1000;
    }
  } catch { /* Expiry here only bounds presentation. The API validates the token. */ }
}

@customElement('hertzbeat-viewer')
export class HertzbeatViewer extends LitElement {
  static override styles = [sharedBtnStyles, css`
    :host { display: block; overflow-anchor: none; }
    :host([mode='inactive']) { display: none; }
    .status { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-sm); color: var(--muted); }
    .connecting { margin: 0 0 var(--space-sm); }
    iframe { display: block; box-sizing: border-box; width: 100%; height: min(40rem, 70vh); border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--card); }
  `];

  @property({ attribute: false }) resourceKind: ResourceKind = 'instance';
  @property({ attribute: false }) resourceId: number | null = null;
  @property({ attribute: false }) fallback?: TemplateResult;
  @property({ reflect: true }) mode: ViewerMode = 'live';
  @state() private status: State = { kind: 'loading' };
  @state() private frameHeight?: number;
  @query('iframe') private frame!: HTMLIFrameElement | null;
  private context?: ViewerContext;
  private loadDeadline?: number;
  private expiryDeadline?: number;
  private catalogTimer?: number;
  private revealHistory = false;

  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener('message', this.onReady);
    window.addEventListener('popstate', this.onRouteChanged);
    window.addEventListener('slide-permissions-loaded', this.onPermissionsLoaded);
    window.addEventListener(SESSION_EXPIRED_EVENT, this.onAuthorityChanged);
    window.addEventListener(ACCESS_TOKEN_REFRESHED_EVENT, this.onTokenRefreshed);
    window.addEventListener('storage', this.onStorageChanged);
    this.catalogTimer = window.setInterval(() => {
      const context = this.context;
      if (document.visibilityState !== 'hidden' && this.status.kind === 'connected' && context?.catalogRevision
        && this.mode !== 'inactive' && this.isCurrent(context)) {
        // Catalog and access checks continue when the viewer pauses its sample refresh.
        void this.refreshCatalog(context, false);
      }
    }, CATALOG_INTERVAL);
    if (this.hasUpdated) void this.load();
  }

  override disconnectedCallback() {
    window.clearInterval(this.catalogTimer);
    this.release();
    window.removeEventListener('message', this.onReady);
    window.removeEventListener('popstate', this.onRouteChanged);
    window.removeEventListener('slide-permissions-loaded', this.onPermissionsLoaded);
    window.removeEventListener(SESSION_EXPIRED_EVENT, this.onAuthorityChanged);
    window.removeEventListener(ACCESS_TOKEN_REFRESHED_EVENT, this.onTokenRefreshed);
    window.removeEventListener('storage', this.onStorageChanged);
    super.disconnectedCallback();
  }

  protected override willUpdate(changes: Map<string, unknown>) {
    if (changes.has('resourceKind') || changes.has('resourceId')) void this.load();
    else if (changes.has('mode')) {
      if (this.mode !== 'history') this.revealHistory = false;
      this.syncFrame();
    }
  }

  async refresh(refreshAccess: boolean) {
    if (this.mode === 'inactive') return;
    if (this.status.kind === 'fallback' || this.hasLegacyMetricLink()) {
      if (refreshAccess && this.status.kind === 'fallback' && !this.fallback) {
        await this.load();
        return;
      }
      await this.renderRoot.querySelector<ResourceMetricBrowser>('resource-metric-browser')?.load(refreshAccess);
    } else if (this.status.kind === 'connected') {
      const context = this.context;
      const connection = context?.connection;
      if (refreshAccess && context && connection && this.isCurrent(context)) {
        await this.refreshCatalog(context, true);
        if (context.connection === connection && this.isCurrent(context)) {
          connection.port.postMessage({ type: 'slide-hertzbeat-viewer:refresh', version: protocolVersion });
        }
      }
    } else if (refreshAccess && this.status.kind === 'error') {
      await this.load();
    }
  }

  private refreshCatalog(context: ViewerContext, immediate: boolean): Promise<void> | undefined {
    if (!context.catalogRevision) return;
    if (context.catalogRequest) return context.catalogRequest;
    const age = Date.now() - (context.lastCatalogCheck ?? 0);
    if (age < (immediate ? MIN_CATALOG_INTERVAL : CATALOG_INTERVAL)) return;
    context.lastCatalogCheck = Date.now();
    const clearRequest = () => { context.catalogRequest = undefined; };
    context.catalogRequest = this.checkCatalog(context).finally(clearRequest);
    return context.catalogRequest;
  }

  private async checkCatalog(context: ViewerContext) {
    try {
      const response = await authFetch(context.metricUrl, {
        signal: AbortSignal.any([context.controller.signal, AbortSignal.timeout(LOAD_TIMEOUT)]),
        refreshAccess: false, redirect: 'error', cache: 'no-store',
      });
      if (!this.isCurrent(context)) return;
      if (response.status === 401 || response.status === 403 || response.status === 404) {
        this.fail('此资源的指标访问权限或绑定已变更。');
        return;
      }
      if (!response.ok) throw new Error();
      const profile = parseProfile(await response.json());
      if (!this.isCurrent(context)) return;
      if (profile.url.origin !== context.viewerOrigin) {
        this.fail('指标查看器地址已变更，请重新连接。');
        return;
      }
      if (!profile.revision) throw new Error();
      const catalogChanged = profile.revision !== context.catalogRevision;
      const monitorChanged = JSON.stringify(profile.monitor) !== JSON.stringify(context.monitor);
      if (catalogChanged || monitorChanged) {
        context.metrics = profile.metrics;
        context.groups = profile.groups;
        context.monitor = profile.monitor;
        context.catalogRevision = profile.revision;
        this.sendProfile(context);
        if (catalogChanged) this.sendPresentation(context);
      }
      this.catalogNotice(context, '');
    } catch {
      if (this.isCurrent(context)) this.catalogNotice(context, '暂时无法同步 采集目录，当前展示上次读取的目录。');
    }
  }

  private catalogNotice(context: ViewerContext, message: string) {
    context.connection?.port.postMessage({ type: 'slide-hertzbeat-viewer:catalog-notice', version: protocolVersion, message });
  }

  private onPermissionsLoaded = () => {
    if (this.status.kind !== 'fallback') this.onAuthorityChanged();
  };

  private onAuthorityChanged = () => this.fail(INVALIDATED);

  private onTokenRefreshed = () => {
    if (this.context?.viewerOrigin) this.fail('登录凭证已更新，请重新连接。');
  };

  private onStorageChanged = (event: StorageEvent) => {
    if (event.storageArea === localStorage && [null, 'token', 'permissions', 'user'].includes(event.key)) {
      this.onAuthorityChanged();
    }
  };

  private release() {
    window.clearTimeout(this.loadDeadline);
    window.clearTimeout(this.expiryDeadline);
    const context = this.context;
    this.context = undefined;
    context?.controller.abort();
    if (context) this.releaseFrame(context);
  }

  private releaseFrame(context: ViewerContext) {
    const connection = context.connection;
    context.connection = undefined;
    this.frameHeight = undefined;
    this.revealHistory = false;
    connection?.controller.abort();
    if (!connection) return;
    connection.port.onmessage = null;
    connection.port.onmessageerror = null;
    connection.port.close();
  }

  private fail(message: string) {
    this.release();
    this.status = { kind: 'error', message };
  }

  private isCurrent(context: ViewerContext) {
    if (this.context !== context || !this.isConnected || (this.resourceKind !== context.resourceKind || this.resourceId !== context.resourceId)) return false;
    if (context.session !== apiClient.getSessionContext() || context.permissions !== localStorage.getItem('permissions')) {
      this.fail(INVALIDATED);
      return false;
    }
    if (context.expiresAt !== undefined && Date.now() >= context.expiresAt) {
      this.fail(EXPIRED);
      return false;
    }
    return true;
  }

  private scheduleExpiry(context: ViewerContext) {
    if (context.expiresAt === undefined || !this.isCurrent(context)) return;
    const delay = Math.max(0, context.expiresAt - Date.now());
    this.expiryDeadline = window.setTimeout(() => this.scheduleExpiry(context), Math.min(delay, 2_147_483_647));
  }

  private get detailResourceType() {
    return this.resourceKind === 'network-device' ? 'network_device' : this.resourceKind;
  }

  private hasLegacyMetricLink() {
    return this.mode === 'native' || Boolean(this.fallback && nativeMetricLink(this.detailResourceType, this.resourceId));
  }

  private onRouteChanged = async () => {
    this.requestUpdate();
    await this.updateComplete;
    if (this.isConnected) this.syncFrame();
  };

  private syncFrame() {
    const { context, status } = this;
    if (!context || (status.kind !== 'ready' && status.kind !== 'connecting' && status.kind !== 'connected')) return;
    if (this.mode === 'inactive' || this.hasLegacyMetricLink()) {
      if (status.kind !== 'ready') {
        window.clearTimeout(this.loadDeadline);
        this.releaseFrame(context);
        this.status = { kind: 'ready', src: status.src };
      }
    } else if (status.kind === 'ready') {
      this.loadDeadline = window.setTimeout(() => this.fail('无法连接 指标查看器。请核对查看器的 HTTPS 地址和证书。'), LOAD_TIMEOUT);
      this.status = { kind: 'connecting', src: status.src };
    } else if (status.kind === 'connected' && this.isCurrent(context)) {
      this.sendPresentation(context);
    }
  }

  private sendPresentation(context: ViewerContext) {
    const view = this.mode;
    if (view !== 'live' && view !== 'history') return;
    const selected = viewerSelection(this.detailResourceType, context.resourceId, view);
    const metric = context.metrics?.find(metric => metric.id === selected?.metricId);
    const validGroup = view === 'live' && context.groups?.some(group => group.id === selected?.metricId);
    const pageRange = viewerRange(this.detailResourceType, context.resourceId);
    const range = view === 'history' ? selected?.range ?? pageRange : pageRange ?? selected?.range;
    context.connection?.port.postMessage({
      type: 'slide-hertzbeat-viewer:presentation', version: protocolVersion, view, range,
      metricId: validGroup ? selected?.metricId : metric?.id,
      dimension: view === 'history' && metric?.history ? selected?.dimension : undefined,
    });
  }

  private sendProfile(context: ViewerContext) {
    context.connection?.port.postMessage({
      type: 'slide-hertzbeat-viewer:profile', version: protocolVersion, metrics: context.metrics,
      ...(context.groups ? { groups: context.groups } : {}),
      ...(context.monitor ? { monitor: context.monitor } : {}),
    });
  }

  private reportBinding(bound: boolean) {
    this.dispatchEvent(new CustomEvent('hertzbeat-binding', { detail: bound }));
  }

  private async load() {
    this.release();
    this.status = { kind: 'loading' };
    const { resourceKind, resourceId } = this;
    if (!this.isConnected || resourceId === null || !Number.isSafeInteger(resourceId) || resourceId <= 0) return;
    const context: ViewerContext = {
      resourceKind,
      resourceId,
      metricUrl: `/api/resources/${resourceKind}/${resourceId}/hertzbeat/metrics`,
      session: apiClient.getSessionContext(),
      permissions: localStorage.getItem('permissions'),
      controller: new AbortController(),
    };
    this.context = context;
    this.loadDeadline = window.setTimeout(() => {
      this.fail('指标配置读取超时。');
    }, LOAD_TIMEOUT);
    try {
      const response = await authFetch(context.metricUrl, {
        signal: context.controller.signal, redirect: 'error', cache: 'no-store',
      });
      if (!this.isCurrent(context)) return;
      if (response.status === 404) {
        this.release();
        this.status = { kind: 'fallback' };
        this.reportBinding(false);
        return;
      }
      if (response.status === 401 || response.status === 403) {
        this.fail('无权读取此资源的指标。');
        return;
      }
      if (!response.ok) throw new Error();
      const profile = parseProfile(await response.json());
      if (!this.isCurrent(context)) return;
      context.viewerOrigin = profile.url.origin;
      context.metrics = profile.metrics;
      context.groups = profile.groups;
      context.monitor = profile.monitor;
      context.catalogRevision = profile.revision;
      context.lastCatalogCheck = Date.now();
      context.expiresAt = readTokenExpiry();
      if (!this.isCurrent(context)) return;
      this.scheduleExpiry(context);
      window.clearTimeout(this.loadDeadline);
      this.status = { kind: 'ready', src: profile.url.href };
      this.reportBinding(true);
      this.syncFrame();
    } catch {
      if (this.isCurrent(context)) this.fail('指标查看器暂不可用。');
    }
  }

  private onReady = (event: MessageEvent) => {
    const context = this.context;
    const frameWindow = this.frame?.contentWindow;
    if (!context || context.connection || !context.viewerOrigin || !context.metrics || !frameWindow
      || this.mode === 'inactive' || this.hasLegacyMetricLink()
      || event.origin !== context.viewerOrigin || event.source !== frameWindow || event.ports.length !== 0) return;
    const data: unknown = event.data;
    if (!isRecord(data) || data.type !== 'slide-hertzbeat-viewer:ready' || data.version !== protocolVersion
      || Object.keys(data).length !== 2 || !this.isCurrent(context) || this.status.kind !== 'connecting') return;
    const channel = new MessageChannel();
    const connection: ViewerConnection = { port: channel.port1, controller: new AbortController(), pending: new Set() };
    context.connection = connection;
    channel.port1.onmessage = event => void this.onQuery(event, context, connection);
    channel.port1.onmessageerror = () => {
      if (context.connection === connection && this.isCurrent(context)) this.fail('指标查看器连接异常。');
    };
    try {
      frameWindow.postMessage({ type: 'slide-hertzbeat-viewer:connect', version: protocolVersion }, context.viewerOrigin, [channel.port2]);
      this.sendProfile(context);
      this.sendPresentation(context);
      window.clearTimeout(this.loadDeadline);
      this.status = { kind: 'connected', src: this.status.src };
    } catch {
      channel.port2.close();
      this.fail('指标查看器连接失败。');
    }
  };

  private async onQuery(event: MessageEvent, context: ViewerContext, connection: ViewerConnection) {
    for (const transferred of event.ports) transferred.close();
    const current = () => context.connection === connection && this.isCurrent(context);
    if (event.ports.length !== 0 || !current() || this.mode === 'inactive' || this.hasLegacyMetricLink()) return;
    const { port, pending } = connection;
    const data: unknown = event.data;
    if (!isRecord(data)) return;
    if (data.type === 'slide-hertzbeat-viewer:resize') {
      if (data.version !== protocolVersion || Object.keys(data).some(key => !['type', 'version', 'height', 'view'].includes(key))
        || (data.view !== undefined && data.view !== 'live' && data.view !== 'history')
        || typeof data.height !== 'number' || !Number.isSafeInteger(data.height)
        || data.height <= 0 || data.height > maxViewerContentHeight) return;
      this.frameHeight = data.height + 2;
      if (this.revealHistory && this.mode === 'history' && data.view === 'history') {
        this.revealHistory = false;
        await this.updateComplete;
        if (current() && this.mode === 'history') this.parentElement?.scrollIntoView?.({ block: 'start' });
      }
      return;
    }
    if (data.type === 'slide-hertzbeat-viewer:request-refresh') {
      if (data.version === protocolVersion && Object.keys(data).length === 2) await this.refresh(true);
      return;
    }
    if (data.type === 'slide-hertzbeat-viewer:selection' || data.type === 'slide-hertzbeat-viewer:open-history') {
      this.onSelection(data, context);
      return;
    }
    if (typeof data.id !== 'string' || data.id.length > 64 || !/^[A-Za-z0-9_-]+$/.test(data.id)) return;
    const { id } = data;
    if (pending.has(id)) return;
    const query = normalizeQuery(data, context.metrics ?? [], context.groups ?? []);
    if (!query || pending.size >= 4) {
      port.postMessage({ id, ok: false, error: query ? '正在查询，请稍后重试。' : '不支持此指标查询。' });
      return;
    }

    pending.add(id);
    const catalogRevision = query.operation === 'latest' ? undefined : context.catalogRevision;
    const request = catalogRevision ? { ...query, catalogRevision } : query;
    const timeout = AbortSignal.timeout(QUERY_TIMEOUT);
    const signal = AbortSignal.any([connection.controller.signal, timeout]);
    try {
      const response = await authFetch(`${context.metricUrl}/query`, {
        method: 'POST', body: JSON.stringify(request), refreshAccess: false, signal, redirect: 'error',
      });
      if (!current()) return;
      if (response.status === 401 || response.status === 403 || response.status === 404) {
        this.fail(response.status === 401 ? '登录凭证已失效，请重新连接。' : '此资源的指标访问权限或绑定已变更。');
        return;
      }
      signal.throwIfAborted();
      if (response.status === 409) {
        port.postMessage({ id, ok: false, error: '采集目录已变化，正在同步。' });
        void this.refreshCatalog(context, true);
        return;
      }
      if (!response.ok) throw new Error();
      const body: unknown = await response.json();
      if (!current()) return;
      signal.throwIfAborted();
      if (catalogRevision && catalogRevision !== context.catalogRevision) {
        port.postMessage({ id, ok: false, error: '采集目录已更新，请刷新数据。' });
        return;
      }
      if (!isRecord(body) || body.code !== 0 || !isRecord(body.data)
        || body.data.operation !== query.operation || body.data.metricId !== query.metricId) throw new Error();
      port.postMessage({ id, ok: true, result: { code: 0, data: body.data } });
    } catch {
      if (current()) {
        port.postMessage({ id, ok: false, error: timeout.aborted ? '指标查询超时，请重试。' : '指标查询失败，请重试。' });
      }
    } finally {
      pending.delete(id);
    }
  }

  private onSelection(data: Record<string, unknown>, context: ViewerContext) {
    const open = data.type === 'slide-hertzbeat-viewer:open-history';
    const view = this.mode;
    if (view !== 'live' && view !== 'history') return;
    if (data.version !== protocolVersion || Object.keys(data).some(key => !['type', 'version', 'metricId', 'range', 'dimension'].includes(key))) return;
    if (!open && view === 'history' && data.metricId === undefined && data.dimension === undefined &&
      ranges.includes(data.range as HistoryRange)) {
      saveViewerRange(this.detailResourceType, context.resourceId, data.range as HistoryRange);
      return;
    }
    const selected = parseViewerSelection(data);
    if (!selected) return;
    const metric = context.metrics?.find(metric => metric.id === selected.metricId);
    const group = !open && view === 'live' && context.groups?.some(group => group.id === selected.metricId);
    if ((!metric && !group) || (open && (view !== 'live' || selected.dimension === undefined))
      || ((open || view === 'history') && !metric?.history)) return;
    if (open) {
      this.revealHistory = true;
      this.dispatchEvent(new CustomEvent('hertzbeat-open-history', { detail: selected }));
    } else saveViewerSelection(this.detailResourceType, context.resourceId, view, selected);
  }

  override render() {
    const status = this.status;
    if (this.mode === 'inactive') return nothing;
    if (status.kind === 'fallback' || this.hasLegacyMetricLink()) return this.fallback ?? html`<app-card>
      <app-empty-state title="未关联监控" description="关联监控任务后可查看实时数据和历史趋势。"></app-empty-state>
    </app-card>`;
    if (status.kind === 'ready') return nothing;
    if (status.kind === 'loading') return html`<app-card><span class="status" role="status">正在读取指标配置…</span></app-card>`;
    if (status.kind === 'error') return html`<app-card><div class="status">
      <span role="alert">${status.message}</span>
      <button class="btn btn-refresh" type="button" @click=${() => void this.load()}>重试</button>
    </div></app-card>`;
    return html`
      ${status.kind === 'connecting' ? html`<p class="status connecting" role="status">正在连接 指标查看器…</p>` : nothing}
      <iframe data-testid="hertzbeat-embed-frame" title=${this.mode === 'history' ? '历史趋势' : '实时数据'} src=${status.src}
        style=${this.frameHeight ? `height: ${this.frameHeight}px` : nothing}
        referrerpolicy="no-referrer" sandbox="allow-scripts allow-same-origin allow-downloads" credentialless></iframe>
    `;
  }
}
