import { investigationEntryHref } from '../controllers/investigation-entry.ts';
import { sharedFieldStyles } from "../../styles/shared-field-styles.ts";
import { subscribeServiceRecovery } from '../../../api/service-recovery.js';
import { LitElement, html, nothing } from 'lit';
import { live } from 'lit/directives/live.js';
import { customElement, state } from 'lit/decorators.js';
import * as echarts from 'echarts';
import { authFetch } from '../../../api/index.js';
import { icons } from '../../../icons.js';
import { t, I18nController } from '../../i18n/index.js';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.js';
import { permissionMatches } from '../settings-navigation.js';
import { listTabs } from '../components/resource-detail-context.js';
import { dashboardStyles } from './dashboard-styles.js';
import { collectionRisk, compareRisk, dashboardAlertCount, dashboardObservedAt, dashboardRunState,
  dashboardStates, freshness, healthBadgeInfo, isRisk, latestMetric, legacyDashboardStates, metricConfig,
  monitoringReason, nativeDashboardStates, nativeMonitoringStates, normalizeMonitoringStateFilter,
  resourceKey, resourceTypes, scopedItems, summarize, unknownMonitoring, usableMetric,
  type DashboardRunState, type Overview, type OverviewItem, type Ref, type ResourceType, type Scope } from './dashboard-model.js';
import '../components/app-card.js';
import '../components/app-badge.js';
import '../components/app-data-table.js';
import '../components/app-empty-state.js';
import '../components/app-form-field.js';
import '../../../components/stat-card.js';
const o = (key: string) => t(`operationsOverview.${key}`);
type DetailFilter = '' | DashboardRunState | 'alerts' | 'collection' | 'fresh' | 'risk' | 'attention';
interface Capacity { current_total_gb: number | null; trend: Array<{ time: string; total_size_gb: number | null; instance_count?: number; observed_at?: string }> }

@customElement('dashboard-page')
export class DashboardPage extends LitElement {
  static override styles = [sharedFieldStyles, sharedBtnStyles, dashboardStyles];
  private readonly _i18n = new I18nController(this);
  @state() private resourceOverview: Overview | null = null;
  @state() private resourceScope: Scope = 'all';
  @state() private search = '';
  @state() private engine = '';
  @state() private detailFilter: DetailFilter = '';
  @state() private detailType: ResourceType | '' = '';
  @state() private page = 1;
  @state() private selectedRisk = '';
  @state() private loading = false;
  @state() private error = '';
  @state() private retainedSnapshotAt: string | null = null;
  @state() private permissions = new Set<string>();
  @state() private selectedMetric = '';
  @state() private rankingEngine = '';
  @state() private selectedInstanceId: number | null = null;
  @state() private selectedHours = 168;
  @state() private customDates = false;
  @state() private startDate = '';
  @state() private endDate = '';
  @state() private capacityTrend: Capacity | null = null;
  @state() private trendLoading = false;
  @state() private trendError = '';
  @state() private trendTime = '';
  @state() private backupDevice: number | null = null;
  @state() private backup: { collectedAt: string; versionNo: number; redactionStatus: string } | null = null;
  @state() private backupMessage = '';
  @state() private backupLoading = false;
  private backupVersion = 0;
  private overviewVersion = 0;
  private trendVersion = 0;
  private trendQuery = '';
  private trendCache = new Map<string, { data: Capacity; time: string }>();
  private chart: echarts.EChartsType | null = null;
  private resize: ResizeObserver | null = null;
  private trendElement: Element | null = null;
  private restorePosition = true;
  private readonly onPopState = () => { this.readUrl(); this.normalizeSelection(); void this.loadTrend(); };
  private readonly onPermissions = () => {
    const previous = this.permissions;
    this.readPermissions();
    if (previous.size === this.permissions.size && [...previous].every(permission => this.permissions.has(permission))) return;
    this.clearAuthorizedData();
    void this.loadDashboardData();
  };
  private readonly onSessionExpired = () => {
    this.permissions = new Set();
    this.clearAuthorizedData();
  };

  private clearAuthorizedData() {
    ++this.overviewVersion; ++this.trendVersion; ++this.backupVersion;
    this.resourceOverview = null; this.retainedSnapshotAt = null;
    this.capacityTrend = null; this.trendCache.clear();
    this.backup = null; this.backupMessage = '';
    this.error = ''; this.trendError = '';
    this.loading = this.trendLoading = this.backupLoading = false;
  }
  private stopRecovery?: () => void;
  private ageTimer?: ReturnType<typeof setInterval>;

  override connectedCallback() {
    super.connectedCallback(); this.readPermissions(); this.readUrl();
    window.addEventListener('popstate', this.onPopState);
    window.addEventListener('slide-permissions-loaded', this.onPermissions);
    window.addEventListener('slide-session-expired', this.onSessionExpired);
    this.stopRecovery = subscribeServiceRecovery(() => {
      this.trendCache.clear();
      void this.loadDashboardData();
    });
    this.ageTimer = setInterval(() => this.requestUpdate(), 30_000);
    void this.loadDashboardData();
  }
  override disconnectedCallback() {
    this.stopRecovery?.(); this.stopRecovery = undefined;
    clearInterval(this.ageTimer);
    this.overviewVersion++; this.trendVersion++; this.backupVersion++; this.disposeChart();
    window.removeEventListener('popstate', this.onPopState);
    window.removeEventListener('slide-permissions-loaded', this.onPermissions);
    window.removeEventListener('slide-session-expired', this.onSessionExpired);
    super.disconnectedCallback();
  }
  private readPermissions() {
    try { this.permissions = new Set(JSON.parse(localStorage.getItem('permissions') ?? '[]')); } catch { this.permissions = new Set(); }
  }
  private readUrl() {
    const params = new URL(location.href).searchParams;
    const scope = params.get('scope') ?? 'all';
    this.resourceScope = ['all', ...resourceTypes].includes(scope) ? scope as Scope : 'all';
    this.search = (params.get('q') ?? '').slice(0, 200);
    this.engine = this.resourceScope === 'instance' ? (params.get('engine') ?? '').slice(0, 64) : '';
    const rawFilter = params.get('state') ?? '';
    const filter = rawFilter === 'abnormal' || rawFilter === 'unavailable' ? 'attention'
      : rawFilter === 'critical' ? rawFilter : normalizeMonitoringStateFilter(rawFilter);
    this.detailFilter = ['', ...dashboardStates, 'alerts', 'collection', 'fresh', 'risk', 'attention'].includes(filter) ? filter as DetailFilter : '';
    const detailType = params.get('detailType');
    this.detailType = resourceTypes.includes(detailType as ResourceType) ? detailType as ResourceType : '';
    const page = Number(params.get('page'));
    this.page = Number.isSafeInteger(page) && page > 0 ? Math.min(page, 500) : 1;
    const hours = Number(params.get('hours'));
    this.selectedHours = [24, 168, 720].includes(hours) ? hours : 168;
    const id = Number(params.get('capacityInstance'));
    this.selectedInstanceId = Number.isSafeInteger(id) && id > 0 ? id : null;
    this.startDate = params.get('start') ?? ''; this.endDate = params.get('end') ?? '';
    this.customDates = this.validDates();
    if (!this.customDates) { this.startDate = ''; this.endDate = ''; }
    this.selectedRisk = params.get('risk') ?? '';
  }
  private saveUrl() {
    const url = new URL(location.href);
    for (const [key, value] of Object.entries({ scope: this.resourceScope, q: this.search, engine: this.engine, state: this.detailFilter, detailType: this.detailType, page: this.page > 1 ? String(this.page) : '', hours: String(this.selectedHours), capacityInstance: this.selectedInstanceId ? String(this.selectedInstanceId) : '', start: this.customDates ? this.startDate : '', end: this.customDates ? this.endDate : '', risk: this.selectedRisk })) {
      if (value) url.searchParams.set(key, value); else url.searchParams.delete(key);
    }
    history.replaceState(history.state, '', url);
  }
  private async loadDashboardData() {
    const version = ++this.overviewVersion;
    const previousOverview = this.resourceOverview;
    this.loading = true; this.error = '';
    try {
      const response = await authFetch('/api/resources/overview');
      if (!response.ok) {
        if ([401, 403].includes(response.status) && version === this.overviewVersion) {
          this.resourceOverview = null;
          this.retainedSnapshotAt = null;
        }
        throw new Error(response.status === 403 ? o('permission') : `${o('unavailableData')} (${response.status})`);
      }
      const data = await response.json();
      if (!Array.isArray(data.items)) throw new Error(o('unavailableData'));
      if (version !== this.overviewVersion) return;
      const cutover = data.monitoringCutover === true;
      for (const item of data.items as OverviewItem[]) {
        if (cutover) { item.monitoring ??= unknownMonitoring; continue; }
        const previous = previousOverview?.items.find(old => resourceKey(old.resource) === resourceKey(item.resource));
        if (item.gaps.includes('ALERTS_UNAVAILABLE') && previous) {
          item.unresolvedAlerts = previous.unresolvedAlerts; item.alertIds = previous.alertIds; item.alertSeverity = previous.alertSeverity; item.alertsObservedAt = previous.alertsObservedAt;
        } else if (!item.gaps.includes('ALERTS_UNAVAILABLE')) item.alertsObservedAt = data.collectedAt;
      }
      const unavailable = data.unavailableTypes ?? [];
      if (unavailable.length) {
        const retainedItems = cutover || previousOverview?.monitoringCutover ? []
          : (previousOverview?.items ?? []).filter(item => unavailable.includes(item.resource.type));
        data.items = [...data.items, ...retainedItems];
        this.retainedSnapshotAt = retainedItems.length > 0 ? (previousOverview?.collectedAt ?? null) : null;
        this.error = `${unavailable.map((type: string) => o(type)).join(' / ')}: ${o('unavailableData')}`;
      } else {
        this.retainedSnapshotAt = null;
      }
      this.resourceOverview = data;
      this.normalizeSelection();
      await this.loadTrend();
    } catch (error) {
      if (version === this.overviewVersion) {
        this.error = error instanceof Error ? error.message : o('failure');
        this.retainedSnapshotAt = this.resourceOverview ? (this.resourceOverview.collectedAt ?? null) : null;
      }
    }
    finally { if (version === this.overviewVersion) this.loading = false; }
  }
  private normalizeSelection() {
    if (this.resourceOverview?.monitoringCutover && this.detailFilter === 'critical') {
      this.detailFilter = 'warning';
      this.saveUrl();
    }
    if (this.selectedRisk && !this._visibleResourceItems().some(item => resourceKey(item.resource) === this.selectedRisk && isRisk(item))) { this.selectedRisk = ''; this.saveUrl(); }
    const databases = this._visibleResourceItems().filter(item => item.resource.type === 'instance');
    if (!databases.some(item => item.resource.id === this.selectedInstanceId)) this.selectedInstanceId = null;
  }
  private _visibleResourceItems() { return scopedItems(this.resourceOverview, this.resourceScope, this.search, this.engine); }
  private switchScope(scope: Scope) {
    this.backupVersion++; this.backupLoading = false; this.backup = null; this.backupMessage = '';
    this.resourceScope = scope; this.search = ''; this.engine = ''; this.detailFilter = ''; this.detailType = ''; this.selectedRisk = ''; this.selectedMetric = ''; this.rankingEngine = ''; this.page = 1;
    this.normalizeSelection(); this.saveUrl(); void this.loadTrend();
  }
  private changeScopeFilter(event: Event, kind: 'search' | 'engine') {
    this[kind] = (event.target as HTMLInputElement).value;
    this.backupVersion++; this.backupLoading = false; this.backupDevice = null; this.backup = null; this.backupMessage = '';
    this.page = 1; this.selectedRisk = ''; this.normalizeSelection(); this.saveUrl(); void this.loadTrend();
  }
  private selectDetail(filter: DetailFilter, type: ResourceType | '' = '') { this.detailFilter = filter; this.detailType = type; this.page = 1; this.saveUrl(); }
  private toggleDetail(filter: DetailFilter, type: ResourceType | '' = '') {
    if (filter && this.detailFilter === filter && this.detailType === type) this.selectDetail('');
    else this.selectDetail(filter, type);
  }
  private clearFilters() { this.search = ''; this.engine = ''; this.selectDetail(''); this.normalizeSelection(); this.saveUrl(); void this.loadTrend(); }
  private keydownTab(event: KeyboardEvent, index: number) {
    const scopes: Scope[] = ['all', ...resourceTypes];
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? 3 : event.key === 'ArrowRight' ? (index + 1) % 4 : event.key === 'ArrowLeft' ? (index + 3) % 4 : -1;
    if (next < 0) return;
    event.preventDefault(); this.switchScope(scopes[next]);
    void this.updateComplete.then(() => this.renderRoot.querySelector<HTMLButtonElement>(`#scope-${scopes[next]}`)?.focus());
  }
  private icon(type: Scope) { return type === 'all' ? icons['layout-dashboard'] : type === 'instance' ? icons.database : type === 'server' ? icons.server : icons.network; }
  private label(item: OverviewItem) { return item.label.trim() || `${o(item.resource.type)} #${item.resource.id}`; }
  private time(value: string | null) {
    const stamp = Date.parse(value ?? '');
    if (!Number.isFinite(stamp)) return o('unknown');
    if (stamp > Date.now()) return o('timeInvalid');
    return new Date(stamp).toLocaleString();
  }
  private alertEventsHref(ref: Ref) {
    const until = new Date();
    const from = new Date(+until - 24 * 3600_000);
    const params = new URLSearchParams({
      view: 'aggregate',
      resource: `${ref.type}:${ref.id}`,
      from: from.toISOString(),
      to: until.toISOString(),
      returnTo: '/dashboard' + location.search,
    });
    return `/events?${params}`;
  }
  private detailHref(ref: Ref, diagnosis = false) {
    if(diagnosis) {
      const until=new Date(),from=new Date(+until-30*60000);
      return investigationEntryHref({schemaVersion:1,resourceRefs:[{type:ref.type,id:ref.id,role:'primary'}],from:from.toISOString(),to:until.toISOString(),sourceEventIds:[],returnTo:'/dashboard'+location.search});
    }
    const url = new URL(ref.type === 'instance' ? '/instance-detail' : ref.type === 'server' ? '/server-detail' : '/network-device-detail', location.origin);
    url.searchParams.set(ref.type === 'network_device' ? 'networkDeviceId' : 'id', String(ref.id));
    url.searchParams.set('returnTo', '/dashboard' + location.search);
    return url.pathname + url.search;
  }
  private scrollingParent(): Element {
    let node: Element | null = this;
    while (node) {
      if (node.scrollHeight > node.clientHeight && /auto|scroll/.test(getComputedStyle(node).overflowY)) return node;
      node = node.parentElement ?? (node.getRootNode() as ShadowRoot).host ?? null;
    }
    return document.scrollingElement ?? document.documentElement;
  }
  private savePosition() {
    try {
      sessionStorage.setItem('slide.overview.scroll', JSON.stringify({
        path: location.pathname + location.search,
        top: this.scrollingParent().scrollTop,
      }));
    } catch { /* Storage is optional. */ }
  }
  private evidenceHref(item: OverviewItem): string {
    if (item.monitoring) {
      if (item.monitoring.alertCount === 1 && !item.monitoring.alertsPartial && item.monitoring.alertId) {
        return '/events?' + new URLSearchParams({
          view: 'active', hertzbeat: `alert:${item.monitoring.alertId}`, returnTo: '/dashboard' + location.search,
        });
      }
      return (dashboardAlertCount(item) ?? 0) > 0 ? '/events?view=active' : this.detailHref(item.resource);
    }
    if (item.unresolvedAlerts > 0) {
      const numericAlertIds = (item.alertIds ?? [])
        .map(id => String(id).trim())
        .filter(id => /^[1-9]\d*$/.test(id));
      if (item.unresolvedAlerts === 1 && numericAlertIds.length > 0) {
        const params = new URLSearchParams({
          alertId: numericAlertIds[0],
          returnTo: '/dashboard' + location.search,
        });
        return `/alerts?${params}`;
      }
      return this.alertEventsHref(item.resource);
    }
    return this.detailHref(item.resource);
  }
  private diagnosisHref(item: OverviewItem): string {
    const until = new Date();
    // Cover longer-running unresolved alerts (up to 24h) instead of a fixed 30m window.
    const windowMs = (dashboardAlertCount(item) ?? 0) > 0 ? 24 * 3600_000 : 30 * 60000;
    const from = new Date(+until - windowMs);
    return investigationEntryHref({
      schemaVersion: 1,
      resourceRefs: [{ type: item.resource.type, id: item.resource.id, role: 'primary' }],
      from: from.toISOString(),
      to: until.toISOString(),
      sourceEventIds: [],
      returnTo: '/dashboard' + location.search,
    });
  }
  private renderActions(item: OverviewItem) {
    const menuId = `resource-actions-${item.resource.type}-${item.resource.id}`;
    const label = `${this.label(item)} · ${o('actions')}`;
    return html`<div class="actions resource-actions">
      <a class="btn-ghost" href=${this.evidenceHref(item)} @click=${() => this.savePosition()}>${o('evidence')}</a>
      <button type="button" class="btn-ghost action-trigger" popovertarget=${menuId} aria-label=${label}>${o('actions')}${icons['chevron-down']}</button>
      <div id=${menuId} class="resource-action-popover" popover="auto" role="group" aria-label=${label}>
        <a class="btn-ghost" href=${this.detailHref(item.resource)} @click=${() => this.savePosition()}>${o('viewResource')}</a>
        ${permissionMatches(this.permissions, 'ai:manage')
          ? html`<a class="btn-ghost" href=${this.diagnosisHref(item)} @click=${() => this.savePosition()}>${o('diagnose')}</a>`
          : html`<button type="button" class="btn-ghost" disabled title=${o('noAi')}>${o('diagnose')}</button>`}
      </div>
    </div>`;
  }
  private renderState(item: OverviewItem) {
    const monitoring = item.monitoring;
    if (!monitoring) {
      const info = healthBadgeInfo(item, Date.now(), false);
      return html`<app-badge variant=${info.variant} title=${info.reason}>${info.label}</app-badge>`;
    }
    const info = nativeMonitoringStates[dashboardRunState(item) as keyof typeof nativeMonitoringStates];
    const count = monitoring.alertCount;
    const alert = (count ?? 0) > 0 ? 'firing' : count === 0 && !monitoring.alertsPartial ? 'clear' : 'unknown';
    return html`<app-badge variant=${info.variant} title=${monitoringReason(monitoring.task, monitoring.sample, alert)}>${info.label}</app-badge>`;
  }
  private renderFreshness(item: OverviewItem) {
    const value = freshness(item);
    return html`<app-badge variant=${value === 'fresh' ? 'ok' : value === 'stale' ? 'warn' : 'muted'}>${o(value)}</app-badge>`;
  }
  private stateLabel(state: string, cutover: boolean) {
    return cutover && Object.hasOwn(nativeMonitoringStates, state)
      ? nativeMonitoringStates[state as keyof typeof nativeMonitoringStates].label : o(state);
  }
  private alertCount(item: OverviewItem) {
    if (item.monitoring) {
      const count = dashboardAlertCount(item);
      return count === null ? '—' : String(count);
    }
    return item.gaps.includes('ALERTS_UNAVAILABLE') ? `${o('unavailableData')}${item.alertsObservedAt ? ` (${o('retained')}: ${item.unresolvedAlerts} · ${this.time(item.alertsObservedAt)})` : ''}` : `${item.alertsTruncated ? o('atLeast') + ' ' : ''}${item.unresolvedAlerts}`;
  }
  private renderKpis(items: OverviewItem[]) {
    const s = summarize(items); const totalIncomplete = this.resourceOverview?.truncated || this.resourceOverview?.unavailableTypes?.some(type => this.resourceScope === 'all' || type === this.resourceScope);
    const cutover = this.resourceOverview?.monitoringCutover === true;
    const partialAlerts = cutover && s.alertsIncomplete;
    const alertingResources = cutover ? (s.alertsUnavailable ? '—' : String(s.abnormal))
      : `${totalIncomplete || s.alertsUnavailable ? o('atLeast') + ' ' : ''}${s.abnormal}`;
    const activeAlerts = s.alertsUnavailable ? '—' : cutover ? String(s.alerts)
      : `${s.alertsIncomplete || totalIncomplete ? o('atLeast') + ' ' : ''}${s.alerts}`;
    const cards = [
      { label: o(this.resourceScope === 'all' ? 'resources' : this.resourceScope === 'instance' ? 'instances' : this.resourceScope), value: `${totalIncomplete ? o('atLeast') + ' ' : ''}${s.total}`, hint: o('dedup'), filter: '' },
      { label: o(this.resourceScope === 'server' ? 'alertingServers' : this.resourceScope === 'network_device' ? 'alertingDevices' : this.resourceScope === 'instance' ? 'alertingInstances' : 'alertingResources'), value: alertingResources, hint: o(cutover && s.alertsUnavailable ? 'activeAlertsUnavailable' : 'dedup'), filter: 'attention' },
      { label: o(cutover ? 'activeAlerts' : 'alerts'), value: activeAlerts, hint: o(cutover ? s.alertsUnavailable ? 'activeAlertsUnavailable' : 'confirmedActiveAlerts' : s.alertsUnavailable ? 'alertUnavailable' : 'acknowledged'), filter: 'alerts' },
      { label: o(this.resourceScope === 'all' ? cutover ? 'monitoringIssues' : 'collectionRisk' : 'coverage'), value: this.resourceScope === 'all' ? `${totalIncomplete ? o('atLeast') + ' ' : ''}${s.collection}` : !s.total || totalIncomplete ? '—' : `${Math.round(s.fresh / s.total * 100)}%`, hint: `${o('freshCoverage')} ${s.fresh}/${s.total}`, filter: this.resourceScope === 'all' ? 'collection' : 'fresh' },
    ];
    const variants: Array<'ok' | 'warn' | 'danger' | 'info' | undefined> = [
      'info',
      s.abnormal > 0
        ? (s.critical > 0 ? 'danger' : 'warn')
        : (!totalIncomplete && !s.alertsUnavailable && !partialAlerts ? 'ok' : undefined),
      s.alertsUnavailable ? undefined : (s.alerts > 0 ? 'warn' : (!totalIncomplete && !s.alertsIncomplete ? 'ok' : undefined)),
      s.collection > 0 && (this.resourceScope === 'all' || !totalIncomplete)
        ? 'warn'
        : (!totalIncomplete && s.total > 0 ? 'ok' : undefined),
    ];
    return html`<div class="dashboard__stat-cards">${cards.map((card, index) => html`<stat-card .variant=${variants[index]} aria-pressed=${String(this.detailFilter === card.filter && !this.detailType)} tabindex="0" role="button" aria-label=${`${card.label} ${card.value}`} .label=${card.label} .value=${card.value} .hint=${card.hint} @click=${() => this.toggleDetail(card.filter as DetailFilter)} @keydown=${(event: KeyboardEvent) => { if (['Enter', ' '].includes(event.key)) { event.preventDefault(); this.toggleDetail(card.filter as DetailFilter); } }}></stat-card>`)}</div>`;
  }
  private resourceTag(item: OverviewItem): string {
    const dbType = typeof item.attributes?.dbType === 'string' && item.attributes.dbType ? item.attributes.dbType.toUpperCase() : '';
    if (dbType) return dbType;
    const osType = typeof item.attributes?.osType === 'string' && item.attributes.osType ? item.attributes.osType : '';
    if (osType) return osType;
    return o(item.resource.type);
  }
  private partialCoverageNote(items: OverviewItem[]): string {
    const unavailableInScope = (this.resourceOverview?.unavailableTypes ?? []).filter(type => this.resourceScope === 'all' || type === this.resourceScope);
    const truncated = Boolean(this.resourceOverview?.truncated);
    if (!unavailableInScope.length && !truncated) return '';
    const unitFor = (type: ResourceType) => (type === 'instance' ? '个' : '台');
    const readParts = resourceTypes
      .filter(type => this.resourceScope === 'all' || type === this.resourceScope)
      .filter(type => !unavailableInScope.includes(type))
      .map(type => {
        const count = items.filter(item => item.resource.type === type).length;
        return count > 0 ? `${count} ${unitFor(type)}${o(type)}` : '';
      })
      .filter(Boolean);
    const unknownParts = unavailableInScope.map(type => `${o(type)}状态未知`);
    if (truncated) unknownParts.push('样本未完整覆盖');
    const segments: string[] = [];
    if (readParts.length) segments.push(`已读取 ${readParts.join('、')}`);
    if (unknownParts.length) segments.push(unknownParts.join('、'));
    return segments.join('，');
  }
  private renderRiskQueue(items: OverviewItem[]) {
    const risks = items.filter(isRisk).sort(compareRisk);
    const coverageNote = this.partialCoverageNote(items);
    const emptyTitle = this.resourceOverview?.monitoringCutover ? o('noConfirmedRisk') : coverageNote
      ? '已读取范围未发现异常（部分资源状态未知）'
      : o(items.some(item => dashboardRunState(item) === 'unknown') ? 'unknownHealth' : 'noRisks');
    const emptyDescription = coverageNote
      ? `${coverageNote} · ${o('freshCoverage')} ${summarize(items).fresh}/${items.length}`
      : `${o('freshCoverage')} ${summarize(items).fresh}/${items.length}`;
    return html`<app-card class="risk-panel">
      <div slot="header" class="toolbar">
        <div>
          <h2>${o('riskQueue')} · ${risks.length}</h2>
          <div class="card-subtitle">按影响面与告警级别自动排序，可直接查看证据或进入调查</div>
        </div>
        <button class="btn-ghost" @click=${() => { this.selectDetail('risk'); this.renderRoot.querySelector('#resource-details')?.scrollIntoView({ block: 'start' }); }}>${o('allRisks')} →</button>
      </div>
      ${risks.length > 5 ? html`<p class="queue-hint">${o('riskPreview').replace('{shown}', '5').replace('{total}', String(risks.length))}</p>` : nothing}
      ${risks.slice(0, 5).map(item => {
        const fresh = freshness(item);
        const observedAt = dashboardObservedAt(item);
        const freshNote = fresh === 'stale' ? '观测已过期' : fresh === 'missing' ? '暂无最新观测' : fresh === 'failed' ? '观测读取失败' : collectionRisk(item) ? o('qualityGap') : '';
        return html`<article class=${`risk-row${this.selectedRisk === resourceKey(item.resource) ? ' selected' : ''}`} data-resource=${resourceKey(item.resource)}>
          <div class="risk-content">
            <div class="risk-identity">
              <a class="resource-name" href=${this.detailHref(item.resource)} @click=${() => this.savePosition()}>${this.label(item)}</a>
              ${this.renderState(item)}
              <app-badge variant="muted">${this.resourceTag(item)}</app-badge>
            </div>
            <div class="risk-reasons">
              ${(dashboardAlertCount(item) ?? 0) > 0 || !item.monitoring && item.gaps.includes('ALERTS_UNAVAILABLE')
                ? html`<span>${o(item.monitoring ? 'activeAlerts' : 'alerts')} ${this.alertCount(item)}</span>` : nothing}
              ${freshNote ? html`<span>${freshNote}</span>` : nothing}
              ${observedAt ? html`<time title=${observedAt}>更新于 ${this.time(observedAt)}</time>` : nothing}
              <button class="risk-meta-btn relation-select" aria-pressed=${String(this.selectedRisk === resourceKey(item.resource))} aria-controls="risk-relations" @click=${() => { this.selectedRisk = this.selectedRisk === resourceKey(item.resource) ? '' : resourceKey(item.resource); this.saveUrl(); }}>${o('relations')} ${item.gaps.includes('RELATIONS_UNAVAILABLE') ? '—' : item.impactScope.length}</button>
            </div>
          </div>
          <a class="risk-next" href=${this.evidenceHref(item)} @click=${() => this.savePosition()}>${o('evidence')}</a>
        </article>`;
      })}
      ${!risks.length ? html`<app-empty-state title=${emptyTitle} description=${emptyDescription}></app-empty-state>` : nothing}
    </app-card>`;
  }
  private renderHealth(items: OverviewItem[]) {
    const s = summarize(items);
    const cutover = this.resourceOverview?.monitoringCutover === true;
    const states = cutover ? nativeDashboardStates : legacyDashboardStates;
    return html`<app-card class="status-panel">
      <div slot="header">
        <h2>${o(cutover ? 'monitoringDistribution' : 'health')}</h2>
        ${cutover ? nothing : html`<div class="card-subtitle">无 Agent 采集实测状态</div>`}
      </div>
      ${resourceTypes.filter(type => this.resourceScope === 'all' || this.resourceScope === type).map(type => {
        const subset = items.filter(item => item.resource.type === type);
        const unavailable = this.resourceOverview?.unavailableTypes?.includes(type);
        const canView = permissionMatches(this.permissions, type === 'instance' ? 'instance:view' : type === 'server' ? 'servers:view' : 'network_devices:view');
        const counts = states.map(state => ({
          state,
          label: this.stateLabel(state, cutover),
          count: subset.filter(item => dashboardRunState(item) === state).length,
        }));
        const shownCounts = counts.filter(entry => entry.count > 0 || this.detailFilter === entry.state && this.detailType === type
          || !cutover && entry.state !== 'unknown');
        return html`<div class="health-row">
          <div class="health-row__top">
            <span class="health-row__name">${o(type)}</span>
            ${subset.length ? html`<div class="health-counts">
              ${shownCounts.map((entry, idx) => html`${idx > 0 ? html`<span class="health-sep">·</span>` : nothing}<button type="button" class="health-count-btn" aria-pressed=${String(this.detailFilter === entry.state && this.detailType === type)} @click=${() => this.toggleDetail(entry.state, type)}>${entry.label} ${entry.count}</button>`)}
            </div>` : html`<small>${o(unavailable ? 'unavailableData' : !canView ? 'permission' : this.resourceOverview?.truncated ? 'incomplete' : this.search || this.engine ? 'noMatch' : 'noManaged')}</small>`}
          </div>
          ${subset.length ? html`<div class="health-bar" aria-hidden="true">${counts.filter(c => c.count > 0).map(c => html`<span class=${c.state} style=${`width:${c.count / subset.length * 100}%`}></span>`)}</div>` : nothing}
        </div>`;
      })}
      ${this.renderRelations(items)}
      <div slot="footer" class="health-footer">
        <span>${o('freshCoverage')} <strong>${s.fresh}/${s.total}</strong></span>
        <span>${o(cutover ? 'monitoringIssues' : 'collectionRisk')} <strong>${s.collection}</strong></span>
      </div>
    </app-card>`;
  }
  private renderRelations(items: OverviewItem[]) {
    const selected = items.find(item => resourceKey(item.resource) === this.selectedRisk && isRisk(item));
    if (!selected) return html`<small id="risk-relations" class="relation-summary">${o('selectRisk')}</small>`;
    return html`<section id="risk-relations" class="relation-summary" aria-live="polite" aria-label=${o('relations')}><h2>${o('relations')}</h2><p class="relation-source"><strong>${this.label(selected)}</strong></p>${selected.gaps.includes('RELATIONS_UNAVAILABLE') ? html`<p role="status">${o('relationUnavailable')}</p>` : !selected.impactScope.length ? html`<p>${o('noRelations')}</p>` : selected.impactScope.map(ref => {
      const item = this.resourceOverview?.items.find(item => resourceKey(item.resource) === resourceKey(ref));
      return html`<p><a href=${this.detailHref(ref, true)} @click=${() => this.savePosition()}>${o(ref.type)} · ${item ? this.label(item) : '#' + ref.id}</a></p>`;
    })}<p class="metadata">${o('relationHint')}</p><a href=${this.evidenceHref(selected)} @click=${() => this.savePosition()}>${o('evidence')}</a></section>`;
  }
  private metricText(item: OverviewItem, metricId: string): string {
    const metric = latestMetric(item, metricId);
    if (metric?.reason?.includes('unsupported')) return o('unsupported');
    if (usableMetric(metric)) return `${Math.round(metric.value * 10) / 10}${this.unit(metricId)}`;
    if (!metric || metric.value === null) return o('missing');
    if (!['good', 'degraded'].includes(metric.quality)) return o(metric.quality === 'invalid' ? 'invalid' : 'unknown');
    return o('stale');
  }
  private unit(metric: string) {
    if (metric === 'device_uptime_seconds') return ' s';
    if (metric.includes('temperature')) return ' °C';
    return ['connections', 'qps'].includes(metric) ? '' : '%';
  }
  private renderMetrics(items: OverviewItem[]) {
    if (this.resourceScope === 'all' || this.resourceOverview?.monitoringCutover) return nothing;
    const metrics = metricConfig[this.resourceScope];
    const id = metrics.includes(this.selectedMetric) ? this.selectedMetric : metrics[0];
    const databaseRanking = this.resourceScope === 'instance';
    const engines = new Map<string, OverviewItem[]>();
    if (databaseRanking) for (const item of items) {
      const engine = item.attributes?.dbType;
      if (typeof engine !== 'string' || !engine.trim() || engine.trim().toLowerCase() === 'unknown') continue;
      const group = engines.get(engine) ?? [];
      group.push(item);
      engines.set(engine, group);
    }
    const engine = engines.has(this.rankingEngine) ? this.rankingEngine : engines.keys().next().value ?? '';
    const candidates = databaseRanking ? engines.get(engine) ?? [] : items;
    const now = Date.now();
    const ranked = candidates.flatMap(item => {
      const metric = latestMetric(item, id);
      if (!metric || !usableMetric(metric, now) || metric.reason?.includes('unsupported')) return [];
      return [{ item, value: metric.value, observedAt: metric.observedAt }];
    }).sort((a, b) => b.value - a.value || resourceKey(a.item.resource).localeCompare(resourceKey(b.item.resource))).slice(0, 5);
    const unit = this.unit(id);
    const isPercent = unit === '%';
    const min = isPercent ? 0 : Math.min(0, ...ranked.map(row => row.value));
    const max = isPercent ? 100 : Math.max(1, ...ranked.map(row => row.value));
    const title = o(databaseRanking ? 'engineRanking' : 'metrics');
    return html`<app-card class="metric-ranking">
      <div slot="header" class="rank-header">
        <div><h2>${title}</h2><p class="metadata">${o('latestOnly')}</p></div>
        <div class="filters">
          ${engines.size ? html`<app-form-field label=${o('rankingEngine')}>
            <select aria-label=${o('rankingEngine')} .value=${engine}
              @change=${(event: Event) => { this.rankingEngine = (event.target as HTMLSelectElement).value; }}>
              ${[...engines.keys()].map(key => html`<option value=${key} .selected=${live(key === engine)}>${key}</option>`)}
            </select>
          </app-form-field>` : nothing}
          <app-form-field label=${o('metric')}>
            <select aria-label=${o('metric')} .value=${id}
              @change=${(event: Event) => { this.selectedMetric = (event.target as HTMLSelectElement).value; }}>
              ${metrics.map(metric => html`<option value=${metric} .selected=${live(metric === id)}>${o(metric)}</option>`)}
            </select>
          </app-form-field>
        </div>
      </div>
      ${ranked.length ? html`<div class="rank-scroll" tabindex="0" role="region" aria-label=${title}><app-data-table .dense=${true} .striped=${false} .columns=${[
        { key: 'rank', label: o('rank'), width: '4rem' },
        { key: 'resource', label: o('rankResource') },
        { key: 'value', label: o(id), width: '26%' },
        { key: 'time', label: o('rankObservedAt'), width: '12rem' },
      ]} .rows=${ranked.map(({ item, value, observedAt }, index) => ({
        rank: index + 1,
        resource: html`<a href=${this.detailHref(item.resource)} @click=${() => this.savePosition()}>${this.label(item)}</a>`,
        value: html`<div class="rank-value"><strong>${Number(value.toFixed(1))}${unit}</strong>
          <meter min=${min} max=${max} value=${value} aria-hidden="true"></meter></div>`,
        time: html`<time datetime=${observedAt} title=${observedAt}>${this.time(observedAt)}</time>`,
      }))}></app-data-table></div>`
        : html`<p class="rank-empty metadata" role="status">${o(engine ? 'noEngineMetric' : 'noMetric')}</p>`}
    </app-card>`;
  }
  private async loadBackup() {
    const id = this.backupDevice ?? this._visibleResourceItems()[0]?.resource.id;
    if (!id || this.resourceScope !== 'network_device' || this.backupLoading) return;
    this.backupDevice = id; this.backupLoading = true; this.backupMessage = '';
    const version = ++this.backupVersion;
    try {
      const response = await authFetch(`/api/network-devices/${id}/config-backups`);
      if (!response.ok) throw new Error(response.status === 403 ? o('permission') : o('unavailableData'));
      const body = await response.json();
      if (!Array.isArray(body.backups)) throw new Error(o('unavailableData'));
      if (version !== this.backupVersion) return;
      this.backup = [...body.backups].sort((a, b) => Date.parse(b.collectedAt) - Date.parse(a.collectedAt))[0] ?? null;
      this.backupMessage = this.backup ? '' : o('noBackup');
    } catch (error) { if (version === this.backupVersion) this.backupMessage = error instanceof Error ? error.message : o('unavailableData'); }
    finally { if (version === this.backupVersion) this.backupLoading = false; }
  }
  private renderBackups(items: OverviewItem[]) {
    if (this.resourceScope !== 'network_device') return nothing;
    const id = items.some(item => item.resource.id === this.backupDevice) ? this.backupDevice : items[0]?.resource.id;
    return html`<app-card><h2 slot="header">${o('backupTitle')}</h2><p class="metadata">${o('backupScope')}</p><div class="filters"><app-form-field label=${o('network_device')}><select aria-label=${o('backupDevice')} .value=${String(id ?? '')} @change=${(event: Event) => { this.backupVersion++; this.backupLoading = false; this.backupDevice = Number((event.target as HTMLSelectElement).value); this.backup = null; this.backupMessage = ''; }}>${items.map(item => html`<option value=${item.resource.id} .selected=${live(item.resource.id === id)}>${this.label(item)}</option>`)}</select></app-form-field><button class="btn" .disabled=${this.backupLoading} @click=${() => { this.backupDevice = id ?? null; void this.loadBackup(); }}>${o(this.backupLoading ? 'refreshing' : 'readBackup')}</button></div>
      ${this.backupMessage ? html`<p role="status">${this.backupMessage}</p>` : nothing}${this.backup && id === this.backupDevice ? html`<p>${o('savedBackup')} v${this.backup.versionNo} · ${this.time(this.backup.collectedAt)} · ${o(this.backup.redactionStatus === 'failed' ? 'backupRedactionFailed' : this.backup.redactionStatus === 'redacted' ? 'backupRedacted' : 'backupUnredacted')}</p>` : nothing}${id ? html`<a href=${this.detailHref({ type: 'network_device', id })} @click=${() => this.savePosition()}>${o('viewResource')}</a>` : nothing}</app-card>`;
  }
  private renderDetails(items: OverviewItem[]) {
    const filtered = items.filter(item => {
      if (this.detailType && item.resource.type !== this.detailType) return false;
      switch (this.detailFilter) {
        case '': return true;
        case 'alerts': return (dashboardAlertCount(item) ?? 0) > 0;
        case 'collection': return item.monitoring ? dashboardRunState(item) === 'unknown' : collectionRisk(item);
        case 'fresh': return freshness(item) === 'fresh';
        case 'risk': return isRisk(item);
        case 'attention': return item.monitoring ? (dashboardAlertCount(item) ?? 0) > 0 : ['critical', 'warning'].includes(dashboardRunState(item));
        default: return dashboardRunState(item) === this.detailFilter;
      }
    }).sort(compareRisk);
    const pages = Math.max(1, Math.ceil(filtered.length / 10)); const page = Math.min(this.page, pages);
    const cutover = this.resourceOverview?.monitoringCutover === true;
    const rows = filtered.slice((page - 1) * 10, page * 10).map(item => {
      const observedAt = dashboardObservedAt(item);
      return {
      name: html`<a href=${this.detailHref(item.resource)} @click=${() => this.savePosition()}>${this.label(item)}</a><br><small>${o(item.resource.type)} · ${item.attributes?.host ?? resourceKey(item.resource)}</small>`,
      engine: String(item.attributes?.dbType ?? '—'), model: String(item.attributes?.model ?? '—'),
      status: this.renderState(item), ...(cutover ? {} : { freshness: this.renderFreshness(item) }),
      alerts: cutover && (dashboardAlertCount(item) ?? 0) === 0
        ? html`<span title=${o(dashboardAlertCount(item) === null ? 'activeAlertsUnavailable' : 'confirmedActiveAlerts')}>${this.alertCount(item)}</span>`
        : html`<a class="btn-ghost" href=${cutover ? this.evidenceHref(item) : this.alertEventsHref(item.resource)}
            title=${o(cutover ? 'confirmedActiveAlerts' : 'alerts')} @click=${() => this.savePosition()}>${this.alertCount(item)}</a>`,
      cpu: this.metricText(item, 'cpu_usage'), memory: this.metricText(item, 'memory_usage'), disk: this.metricText(item, 'disk_usage'),
      observed: cutover && !observedAt ? o(item.monitoring?.sample === 'empty' ? 'noSample' : 'sampleTimeUnknown')
        : html`<time datetime=${observedAt || nothing}>${this.time(observedAt)}</time>
            ${item.monitoring?.sample === 'stale' ? html`<small class="sample-age">${o('stale')}</small>` : nothing}`,
      actions: this.renderActions(item),
      };
    });
    const columns = [{ key: 'name', label: o('name') }, ...(this.resourceScope === 'instance' ? [{ key: 'engine', label: o('engine') }] : this.resourceScope === 'network_device' ? [{ key: 'model', label: o('model') }] : []), { key: 'status', label: o(cutover ? 'monitoringState' : 'runtime') }, ...(this.resourceScope === 'server' && !cutover ? [{ key: 'cpu', label: 'CPU' }, { key: 'memory', label: o('memory_usage') }, { key: 'disk', label: o('disk_usage') }] : []), ...(!cutover ? [{ key: 'freshness', label: o('collected') }] : []), { key: 'alerts', label: o(cutover ? 'activeAlerts' : 'alerts') }, { key: 'observed', label: o(cutover ? 'latestSample' : 'observed') }, { key: 'actions', label: o('actions') }];
    const filterLabel = this.detailFilter === 'attention' ? 'alertingResources'
      : this.detailFilter === 'collection' ? cutover ? 'monitoringIssues' : 'collectionRisk'
      : this.detailFilter === 'risk' ? 'riskQueue' : this.detailFilter || this.detailType;
    return html`<app-card id="resource-details"><div slot="header" class="toolbar"><h2>${o('details')} · ${filtered.length}</h2>${this.detailFilter || this.detailType ? html`<div class="actions"><app-badge>${o('selectedFilter')}: ${this.stateLabel(filterLabel, cutover)}</app-badge><button class="btn-ghost" @click=${() => this.selectDetail('')}>${o('clear')}</button></div>` : nothing}</div><div class="table-scroll" tabindex="0" role="region" aria-label=${o('details')}><app-data-table .columns=${columns} .rows=${rows} .emptyMessage=${o('noMatch')}></app-data-table></div><div slot="footer" class="actions"><button class="btn" .disabled=${page <= 1} @click=${() => { this.page = page - 1; this.saveUrl(); }}>${o('prev')}</button><span>${page}/${pages} ${o('page')}</span><button class="btn" .disabled=${page >= pages} @click=${() => { this.page = page + 1; this.saveUrl(); }}>${o('next')}</button></div></app-card>`;
  }
  private validDates() {
    return /^\d{4}-\d{2}-\d{2}$/.test(this.startDate) && /^\d{4}-\d{2}-\d{2}$/.test(this.endDate) && Number.isFinite(Date.parse(this.startDate)) && Number.isFinite(Date.parse(this.endDate)) && new Date(this.startDate).toISOString().slice(0, 10) === this.startDate && new Date(this.endDate).toISOString().slice(0, 10) === this.endDate && this.startDate <= this.endDate && Date.parse(this.endDate) <= Date.now();
  }
  private async loadTrend() {
    const version = ++this.trendVersion;
    if (this.resourceScope !== 'instance' || !this._visibleResourceItems().length) { this.capacityTrend = null; this.trendLoading = false; return; }
    const id = this.selectedInstanceId;
    const params = new URLSearchParams(id ? { instance_id: String(id) } : { instance_ids: this._visibleResourceItems().map(item => item.resource.id).sort((a, b) => a - b).join(',') });
    if (this.customDates && this.validDates()) { params.set('start_date', this.startDate); params.set('end_date', this.endDate); }
    else params.set('hours', String(this.selectedHours));
    const query = params.toString();
    if (query !== this.trendQuery) { const cached = this.trendCache.get(query); this.capacityTrend = cached?.data ?? null; this.trendTime = cached?.time ?? ''; }
    this.trendQuery = query; this.trendLoading = true; this.trendError = '';
    try {
      const response = await authFetch(`/api/dashboard/capacity-trend?${params}`);
      if (!response.ok) throw new Error(`${o('capacity')}: ${response.status === 403 ? o('permission') : o('unavailableData')}`);
      const result = await response.json();
      if (!Array.isArray(result.trend)) throw new Error(o('unavailableData'));
      if (version !== this.trendVersion) return;
      this.capacityTrend = result; this.trendTime = new Date().toISOString();
      this.trendCache.set(query, { data: result, time: this.trendTime });
      if (this.trendCache.size > 12) this.trendCache.delete(this.trendCache.keys().next().value!);
    } catch (error) { if (version === this.trendVersion) this.trendError = error instanceof Error ? error.message : o('failure'); }
    finally { if (version === this.trendVersion) this.trendLoading = false; }
  }
  private renderDatabase(items: OverviewItem[]) {
    if (this.resourceScope !== 'instance') return nothing;
    const engines = [...new Set(items.map(item => String(item.attributes?.dbType ?? 'unknown')))].map(name => ({ name, count: items.filter(item => String(item.attributes?.dbType ?? 'unknown') === name).length })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    const colors = engines.map((_, index) => `var(--overview-series-${index % 6})`);
    let angle = 0;
    const slices = engines.map(({ count }, index) => { const start = angle; angle += count / items.length * 360; return `${colors[index]} ${start}deg ${angle}deg`; });
    const last = this.capacityTrend?.trend.at(-1);
    const expected = this.selectedInstanceId ? 1 : items.length;
    const sampled = last?.instance_count;
    const capacityTitle = o(this.resourceOverview?.monitoringCutover ? 'savedCapacity' : 'capacity');
    return html`<div class="database-panels"><app-card class="engine-panel"><h2 slot="header">${o('dbTypes')}</h2><div class="engine-distribution"><div class="engine-pie" role="img" aria-label=${engines.map(({ name, count }) => `${name}: ${count} (${Math.round(count / items.length * 100)}%)`).join(', ')} style=${`background: conic-gradient(${slices.join(',')})`}></div><div class="engine-legend">${engines.map(({ name, count }, index) => html`<button class="btn-ghost engine-key" aria-pressed=${String(this.engine === name)} @click=${() => { this.engine = this.engine === name ? '' : name; this.page = 1; this.normalizeSelection(); this.saveUrl(); void this.loadTrend(); }}><span class="series-dot" style=${`background:${colors[index]}`}></span><span>${name}</span><strong>${count}</strong><small>${Math.round(count / items.length * 100)}%</small></button>`)}</div></div><small>${o('instanceRatio')} · ${items.length}</small></app-card>
      <app-card class="capacity-panel"><div slot="header" class="toolbar"><h2>${capacityTitle}</h2><span class="metadata">${last ? html`${sampled !== expected ? o('collectedSize') + ' ' : ''}${this._formatBytes(last.total_size_gb)}` : '—'}</span></div><p class="metadata">${o('sampleCoverage')}: ${sampled ?? '—'}/${expected}${last ? html` · ${o('observed')}: ${this.time(last.observed_at ?? last.time)}` : nothing}${last && sampled !== expected ? html` · ${o('partialCapacity')}` : nothing}</p><div class="filters capacity-controls"><app-form-field label=${o('chooseInstance')}><select aria-label=${o('chooseInstance')} .value=${String(this.selectedInstanceId ?? '')} @change=${(event: Event) => { this.selectedInstanceId = Number((event.target as HTMLSelectElement).value) || null; this.saveUrl(); void this.loadTrend(); }}><option value="" .selected=${live(this.selectedInstanceId === null)}>${o('scopeTotal')} (${items.length})</option>${items.map(item => html`<option value=${item.resource.id} .selected=${live(item.resource.id === this.selectedInstanceId)}>${this.label(item)}</option>`)}</select></app-form-field><div class="actions">${[24, 168, 720].map((hours, index) => html`<button class=${!this.customDates && this.selectedHours === hours ? 'btn-primary' : 'btn'} @click=${() => { this.customDates = false; this.selectedHours = hours; this.saveUrl(); void this.loadTrend(); }}>${['24h', '7d', '30d'][index]}</button>`)}<button class="btn" aria-expanded=${String(this.customDates)} @click=${() => { this.customDates = !this.customDates; }}>${o('custom')}</button></div></div>
      ${this.customDates ? html`<div class="filters"><app-form-field label=${o('start')}><input type="date" aria-label=${o('start')} .value=${this.startDate} @input=${(event: Event) => { this.startDate = (event.target as HTMLInputElement).value; }}></app-form-field><app-form-field label=${o('end')}><input type="date" aria-label=${o('end')} .value=${this.endDate} @input=${(event: Event) => { this.endDate = (event.target as HTMLInputElement).value; }}></app-form-field><button class="btn" @click=${() => { if (!this.validDates()) { this.trendError = o('invalidDates'); return; } this.saveUrl(); void this.loadTrend(); }}>${o('apply')}</button></div>` : nothing}
      ${this.trendError ? html`<p class="notice" role="alert">${this.trendError} <button class="btn" @click=${this.loadTrend}>${o('retry')}</button></p>` : nothing}
      ${this.trendLoading && !this.capacityTrend ? html`<div class="skeleton large" aria-label=${o('refreshing')}></div>` : this.capacityTrend?.trend.length ? html`<div class="trend-chart-container" role="img" aria-label=${`${o('capacity')} GB`}></div>` : html`<app-empty-state title=${o('noCapacity')}></app-empty-state>`}<details class="chart-notes"><summary>${o('dataNotes')}</summary><p class="metadata">${o('capacityGaps')} · ${o('dataTime')}: ${this.time(this.trendTime)}</p></details></app-card></div>`;
  }
  private _formatBytes(value: number | null) { return value === null || !Number.isFinite(value) ? '—' : `${value.toFixed(2)} GB`; }
  private disposeChart() { this.resize?.disconnect(); this.chart?.dispose(); this.chart = null; this.resize = null; this.trendElement = null; }
  override updated(changes: Map<string, unknown>) {
    const container = this.renderRoot.querySelector<HTMLElement>('.trend-chart-container');
    if (!container) this.disposeChart();
    else if (container !== this.trendElement || changes.has('capacityTrend')) {
      this.disposeChart(); this.trendElement = container;
      this.chart = echarts.init(container, undefined, { renderer: 'svg' });
      const style = getComputedStyle(this);
      const text = style.getPropertyValue('--text').trim(); const accent = style.getPropertyValue('--accent').trim();
      const points: Array<[string, number | null]> = [];
      let previousCount: number | undefined;
      for (const point of this.capacityTrend?.trend ?? []) {
        const previous = points.at(-1);
        if (previous && Date.parse(point.time) - Date.parse(previous[0]) > 3_600_000) points.push([new Date(Date.parse(previous[0]) + 3_600_000).toISOString(), null]);
        if (previous && previousCount !== point.instance_count) points.push([point.time, null]);
        points.push([point.time, point.total_size_gb]);
        previousCount = point.instance_count;
      }
      this.chart.setOption({ animation: false, textStyle: { color: text }, tooltip: { trigger: 'axis' }, grid: { left: 55, right: 20, top: 30, bottom: 40 }, xAxis: { type: 'time', axisLabel: { color: text } }, yAxis: { type: 'value', name: 'GB', axisLabel: { color: text } }, series: [{ type: 'line', name: o('capacity'), data: points, connectNulls: false, smooth: false, showSymbol: true, symbolSize: 5, lineStyle: { color: accent }, itemStyle: { color: accent } }] });
      this.resize = new ResizeObserver(() => this.chart?.resize()); this.resize.observe(container);
    }
    if (this.restorePosition && this.resourceOverview && !this.loading) {
      this.restorePosition = false;
      void this.restoreScroll();
    }
  }
  private async restoreScroll() {
    await this.renderRoot.querySelector<LitElement>('#resource-details app-data-table')?.updateComplete;
    if (!this.isConnected) return;
    try {
      const saved = JSON.parse(sessionStorage.getItem('slide.overview.scroll') ?? 'null');
      if (saved?.path === location.pathname + location.search && Number.isFinite(saved.top)) {
        this.scrollingParent().scrollTop = saved.top;
      }
    } catch { /* Optional restoration. */ }
  }
  override render() {
    const items = this._visibleResourceItems();
    const scopeInventory = scopedItems(this.resourceOverview, this.resourceScope);
    const engines = [...new Set(scopeInventory.map(item => String(item.attributes?.dbType ?? 'unknown')))];
    const s = summarize(items);
    const scopePermission = this.resourceScope === 'server' ? 'servers:view' : this.resourceScope === 'network_device' ? 'network_devices:view' : 'instance:view';
    const inventoryFailed = this.resourceOverview?.unavailableTypes?.some(type => this.resourceScope === 'all' || type === this.resourceScope);
    const noPermission = this.resourceScope !== 'all' && !permissionMatches(this.permissions, scopePermission);
    const truncated = this.resourceOverview?.truncated;
    const scopeLabel = o(this.resourceScope === 'all' ? 'resources' : this.resourceScope);
    const completeInventory = !inventoryFailed && !truncated && !noPermission;
    const emptyInventoryTitle = noPermission ? o('permission') : inventoryFailed ? o('unavailableData') : truncated
      ? o('scopeMissingFromSample').replace('{scope}', scopeLabel)
      : `${o('noManaged')} ${scopeLabel}`;
    return html`<div class="dashboard-grid"><header class="toolbar"><h1>${o('title')}</h1><div class="metadata"><time title=${this.resourceOverview?.collectedAt ?? ''}>${o('dataTime')}: ${this.time(this.resourceOverview?.collectedAt ?? null)}</time><button class="btn btn-refresh" aria-busy=${String(this.loading)} .disabled=${this.loading} @click=${this.loadDashboardData}>${o(this.loading ? 'refreshing' : 'refresh')}</button></div></header>
      <div class="scope-toolbar"><div class="scope-switch" role="tablist" aria-label=${o('title')}>${(['all', ...resourceTypes] as Scope[]).map((scope, index) => html`<button id=${`scope-${scope}`} class="btn" role="tab" aria-selected=${String(this.resourceScope === scope)} aria-controls="overview-panel" tabindex=${this.resourceScope === scope ? '0' : '-1'} @keydown=${(event: KeyboardEvent) => this.keydownTab(event, index)} @click=${() => this.switchScope(scope)}><span aria-hidden="true">${this.icon(scope)}</span>${o(scope)}</button>`)}</div>
      <div class="filters scope-filters"><app-form-field label=${o('scopeSearch')}><input type="search" placeholder=${o('searchHint')} aria-label=${o('scopeSearch')} .value=${this.search} @input=${(event: Event) => this.changeScopeFilter(event, 'search')}></app-form-field>${this.resourceScope === 'instance' ? html`<app-form-field label=${o('engine')}><select aria-label=${o('engine')} .value=${this.engine} @change=${(event: Event) => this.changeScopeFilter(event, 'engine')}><option value="">${o('allEngines')}</option>${engines.map(engine => html`<option value=${engine} .selected=${live(engine === this.engine)}>${engine} (${scopeInventory.filter(item => String(item.attributes?.dbType ?? 'unknown') === engine).length})</option>`)}</select></app-form-field>` : nothing}${this.search || this.engine ? html`<button class="btn-ghost" @click=${this.clearFilters}>${o('clear')}</button>` : nothing}</div>${this.resourceScope !== 'all' && !noPermission ? html`<a class="btn" href=${`/${listTabs[this.resourceScope]}`}>${o(`${this.resourceScope}List`)}</a>` : nothing}</div>
      ${this.error ? html`<p class="notice" role="alert">${this.error}${this.retainedSnapshotAt ? ` ${o('retained')}（${this.time(this.retainedSnapshotAt)}）` : ''}<button class="btn" @click=${this.loadDashboardData}>${o('retry')}</button></p>` : nothing}
      ${truncated ? html`<p class="notice">${o('incomplete')}</p>` : nothing}
      <section id="overview-panel" role="tabpanel" aria-labelledby=${`scope-${this.resourceScope}`} class="dashboard-grid">
      ${!this.resourceOverview ? this.loading ? html`<div class="dashboard__stat-cards">${[0, 1, 2, 3].map(() => html`<div class="skeleton"></div>`)}</div><div class="skeleton large"></div>` : html`<app-empty-state title=${o('unavailableData')}></app-empty-state>` : !scopeInventory.length ? html`
        <app-card class="inventory-empty"><div class="empty-content">
          <app-empty-state icon=${this.resourceScope === 'network_device' ? 'network' : 'database'}
            title=${emptyInventoryTitle}
            description=${completeInventory ? o(this.resourceScope === 'network_device' ? 'networkManageHint' : 'manageHint') : ''}></app-empty-state>
          ${completeInventory && this.resourceScope !== 'all' && permissionMatches(this.permissions, this.resourceScope === 'network_device' ? 'network_devices:manage' : this.resourceScope === 'server' ? 'servers:manage' : 'instance:manage')
            ? html`<a class="btn-primary" href=${`/${listTabs[this.resourceScope]}`}>${o('manage')}</a>` : nothing}
        </div></app-card>` : !items.length ? html`<app-empty-state title=${o(truncated ? 'noSampleMatch' : 'noMatch')}></app-empty-state><button class="btn" @click=${this.clearFilters}>${o('clear')}</button>` : html`
        ${this.resourceOverview.monitoringCutover ? nothing
          : html`${!truncated && (s.alertsIncomplete || items.some(item => item.gaps.includes('OBSERVATIONS_TRUNCATED'))) ? html`<p class="notice">${o('incomplete')}</p>` : nothing}
              ${s.alertsUnavailable ? html`<p class="notice">${o('alertUnavailable')}</p>` : nothing}`}
        ${this.renderKpis(items)}${this.renderDatabase(items)}<div class="dashboard__primary">${this.renderRiskQueue(items)}${this.renderHealth(items)}</div>${this.resourceScope !== 'all' && (!this.resourceOverview.monitoringCutover || this.resourceScope === 'network_device') ? html`<div class="main-panels">${this.renderMetrics(items)}${this.renderBackups(items)}</div>` : nothing}${this.renderDetails(items)}`}
      </section></div>`;
  }
}
