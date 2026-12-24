import { detailResourceId, detailTabKeydown, readDetailTab, returnToResourceList, selectDetailTab, syncDetailFromHistory } from '../components/resource-detail-context.js';
import { hasListPermission } from '../components/resource-list-access.js';
import '../components/resource-investigation-links.js';
import type { ResourceInvestigationLinks } from '../components/resource-investigation-links.js';
import type { HertzBeatResourceSummary } from '../../../api/generated/public-api.js';
import type { HertzbeatKpiSummary } from '../components/hertzbeat-kpi-summary.js';
import '../components/hertzbeat-kpi-summary.js';
import { mysqlVersionNotice, normalizeDetailTab } from '../components/hertzbeat-resource-helpers.js';
import { returnToDashboard } from './dashboard-model.js';
import { monitoringPresentation, readMonitoringSummaries, type MonitoringSummary } from '../components/resource-monitoring-status.js';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.js';
import { sharedDetailViewStyles, sharedTableStyles } from '../../styles/shared-view-styles.ts';
import { resourceDetailHeaderStyles } from '../components/resource-detail-header-styles.js';
import { LitElement, html, css, nothing } from "lit";
import { customElement, state } from "lit/decorators.js";
import { repeat } from 'lit/directives/repeat.js';
import { icons } from "../../../icons.js";
import "../components/app-badge.js";
import "../components/app-card.js";
import "../components/app-dialog.js";
import "../components/app-empty-state.js";
import { showToast } from "../components/app-toast-container.js";
import { InvestigationApiError, investigationErrorText } from "../controllers/investigation-api.ts";
import "./index-management.ts";
import "./database-log-tab.js";
import "./health-score-tab.js";
import { authFetch } from "../../../api/index.js";
import { evidenceTime, evidenceTimeState } from './health-score-state.js';

interface InstanceDetail { hasCredential?: boolean; hertzbeat?: HertzBeatResourceSummary; db_version?: string | null; id: number; name: string; db_type: string; host: string; port: number; database_name: string; username: string; environment: string; description: string; health_status: "healthy"|"warning"|"critical"|"unknown"|"error"; health_score: number; status: string; lifecycle_state?: 'available' | 'deleting' | 'deleted'; removed_at?: string | null; created_at: string; updated_at: string; }
interface SlowQuery { total_time_ms?: number; id: string; sql_text: string; avg_time_ms: number; max_time_ms: number | null; execution_count: number; first_seen: string | null; last_seen: string | null; }
interface Session { wait_kind?: string; id: number; user: string; host: string; database: string; command: string; time_seconds: number; state: string; query: string | null; }
type ReadStatus = 'idle' | 'loading' | 'success' | 'error' | 'forbidden' | 'unavailable' | 'connection-unavailable' | 'source-unavailable' | 'source-forbidden' | 'source-stale' | 'source-not-bound' | 'source-not-collected';
interface QueryRead { status: ReadStatus; instanceId: number | null; readAt?: number; observedAt?: number; source?: string; }
interface CapacityInfo { observed_at?: string; source?: string; scope?: string; total_size_gb?: number; details_unavailable?: boolean; databases?: Array<{ name: string; size_gb: number; table_count?: number }>; tablespaces?: Array<{ name: string; size_gb: number; max_size_gb?: number; usage_percent?: number }>; top_tables: Array<{ name: string; db_name?: string; type?: string; size_gb: number; row_count?: number }>; }
type LogAvailability = { hasHistory: boolean; source: 'mysql_error' | 'pg_log' | null; sourceStatus: 'available' | 'not-configured' | 'connection-unavailable' | 'source-forbidden' | 'source-unavailable' | 'unknown'; };

const logSourceMessages: Record<LogAvailability['sourceStatus'], string> = {
  available: '', 'not-configured': '此实例未配置日志或异常信号采集来源。', 'connection-unavailable': 'Slide 诊断连接未建立。',
  'source-forbidden': '数据库账号无权读取配置的采集来源。', 'source-unavailable': '数据库未提供配置的采集来源。', unknown: '无法确认采集来源。',
};
const instanceDetailTabs = ["metrics", "performance", "storage", "logs", "diagnosis"] as const;
const instanceDetailTabLabels: Record<string, string> = { performance: 'SQL 与会话', storage: '结构与容量明细', logs: '日志', diagnosis: '诊断与评分' };
const performanceSections = [{ key: "topsql", label: "慢 SQL" }, { key: "sessions", label: "会话" }] as const;
const storageSections = [{ key: "capacity", label: "容量明细" }] as const;
const QUERY_ERROR_CODE_MAP: Record<string, ReadStatus> = {
  SOURCE_PERMISSION_DENIED: 'source-forbidden', SOURCE_NOT_BOUND: 'source-not-bound',
  SOURCE_NOT_COLLECTED: 'source-not-collected', SOURCE_STALE: 'source-stale', SOURCE_UNAVAILABLE: 'source-unavailable',
};
const CAPACITY_ERROR_MAP: Record<string, string> = {
  SLIDE_DIAGNOSIS_CONNECTION_UNAVAILABLE: 'Slide 诊断连接未建立', SOURCE_PERMISSION_DENIED: '数据库账号无权读取容量明细',
  SOURCE_NOT_BOUND: '未关联监控任务', SOURCE_NOT_COLLECTED: '监控未采集容量', SOURCE_STALE: '容量样本已过期', SOURCE_UNAVAILABLE: '数据库容量统计来源未就绪',
};
const TOPSQL_SOURCES: Record<string, string> = { 'mysql-performance-schema': 'MySQL performance_schema', 'mysql-slow-log': 'MySQL mysql.slow_log', 'pg-stat-statements': 'PostgreSQL pg_stat_statements', 'oracle-sqlarea': 'Oracle V$SQLAREA', 'dameng-sql-history': '达梦 V$SQL_HISTORY' };
const SESSION_SOURCES: Record<string, string> = { mysql: 'MySQL PROCESSLIST', postgresql: 'PostgreSQL pg_stat_activity', oracle: 'Oracle V$SESSION', dameng: '达梦 V$SESSIONS' };

@customElement("instance-detail-page")
export class InstanceDetailPage extends LitElement {
  static override styles = [sharedBtnStyles, resourceDetailHeaderStyles, sharedDetailViewStyles, sharedTableStyles, css`
    .empty-state { text-align:center; padding:60px var(--space-xl); }
    .empty-title { font-size:var(--text-lg); font-weight:600; color:var(--text-strong); margin-bottom:var(--space-sm); }
    .empty-desc { font-size:var(--text-md); color:var(--muted); }
    .header { margin-bottom:var(--space-md); padding-bottom:var(--space-md); }
    .header-left { flex:1 1 auto; gap:var(--space-md); }
    .instance-title { min-width:0; flex:1 1 12rem; font-size:24px; font-weight:600; color:var(--text-strong); margin:0; overflow-wrap:anywhere; }
    .subtabs { display:flex; flex-wrap:wrap; gap:var(--space-xs); margin-bottom:var(--space-md); }
    .subtab-badge { display:inline-flex; align-items:center; justify-content:center; min-width:16px; height:16px; padding:0 4px; margin-left:4px; background:var(--accent-solid); color:var(--accent-solid-foreground); border-radius:var(--radius-full); font-size:10px; font-weight:600; }
    .table-container { border-radius:var(--radius-md); border:1px solid var(--border); }
    .table th, .table td { padding:var(--space-md) var(--space-lg); }
    .sql-code { font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace; font-size:var(--text-sm); background:var(--bg-elevated); padding:var(--space-md); border-radius:var(--radius-sm); color:var(--text); max-width:400px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; border:1px solid var(--border); }
    .sql-code:hover { white-space:normal; word-break:break-all; }
    .capacity-list { display:flex; flex-direction:column; gap:var(--space-md); }
    .capacity-item { display:flex; align-items:center; gap:var(--space-lg); padding:var(--space-md) var(--space-lg); background:var(--bg-elevated); border-radius:var(--radius-md); border:1px solid var(--border); }
    .capacity-icon { width:40px; height:40px; border-radius:var(--radius-md); background:var(--accent-subtle); display:flex; align-items:center; justify-content:center; color:var(--accent-text); }
    .capacity-icon svg { width:18px; height:18px; }
    .capacity-info { flex:1; min-width:0; }
    .capacity-name { font-size:var(--text-md); font-weight:500; color:var(--text-strong); margin-bottom:var(--space-xs); }
    .capacity-meta { font-size:var(--text-sm); color:var(--muted); }
    .capacity-bar-wrap { width:150px; }
    .capacity-percent { font-size:var(--text-sm); font-weight:600; color:var(--text-strong); text-align:right; margin-bottom:var(--space-xs); }
    .progress-bar { height:8px; background:var(--bg-muted); border-radius:var(--radius-full); overflow:hidden; }
    .progress-fill { height:100%; border-radius:var(--radius-full); }
    .progress-fill.ok { background:linear-gradient(90deg,var(--ok),#22c55e); }
    .progress-fill.warn { background:linear-gradient(90deg,var(--warn),#f59e0b); }
    .progress-fill.danger { background:linear-gradient(90deg,var(--danger),#ef4444); }
    .overview-note { color:var(--muted); font-size:12px; line-height:1.6; overflow-wrap:anywhere; }
    @media (max-width: 600px) {
      :host { max-width:100%; overflow-x:hidden; }
      .header { align-items:flex-start; }
      .header-left { width:100%; min-width:0; display:grid; grid-template-columns:minmax(0, 1fr) auto; align-items:start; }
      .header-left > .btn { grid-column:1 / -1; justify-self:start; }
      .header-left .instance-title { grid-column:1; font-size:22px; }
      .header-left app-badge { grid-column:2; align-self:start; }
    }
  `];

  @state() private instanceId: number | null = null;
  @state() private instance: InstanceDetail | null = null;
  @state() private activeTab = 'metrics';
  @state() private hertzbeatBound = false;
  @state() private performanceSection: 'topsql' | 'sessions' = 'topsql';
  @state() private logAvailability?: LogAvailability;
  @state() private logAvailabilityError: '' | 'forbidden' | 'read-failed' = '';
  @state() private storageSection: 'capacity' = 'capacity';
  @state() private loading = true;
  @state() private error: string | null = null;
  @state() private slowQueries: SlowQuery[] = [];
  @state() private sessions: Session[] = [];
  @state() private capacity: CapacityInfo | null = null;
  @state() private capacityLoading = false;
  @state() private capacityError = '';
  @state() private lastUpdated: Date | null = null;
  @state() private detailReadError = '';
  @state() private monitoring: MonitoringSummary | null | undefined = undefined;
  @state() private autoRefresh = true;
  @state() private isRefreshing = false;
  @state() private queryReads: Record<'topsql' | 'sessions', QueryRead> = {
    topsql: { status: 'idle', instanceId: null }, sessions: { status: 'idle', instanceId: null },
  };
  @state() private diagnosisSubmitting = false;
  @state() private diagnosisStartError = '';
  private logAvailabilityRequest = 0;
  private capacityRequest = 0;
  private monitoringRequest = 0;
  private contextVersion = 0;
  private queryRequests = { topsql: 0, sessions: 0 };
  private queryExpiryTimers: Partial<Record<'topsql' | 'sessions', ReturnType<typeof setTimeout>>> = {};
  private readonly QUERY_MAX_AGE = 60_000;
  private _pendingDiagnosisKey: { instanceId: number; key: string } | null = null;
  private refreshTimer: number | null = null;
  private ageTimer?: ReturnType<typeof setInterval>;

  private onNavigate = (event: Event) => {
    const detail = (event as CustomEvent).detail;
    if (detail?.tab === 'instance-detail' && Number.isSafeInteger(Number(detail.id)) && Number(detail.id) > 0 && this.instanceId !== Number(detail.id)) {
      this.loadFromUrl();
    }
  };
  private onPopState = () => {
    const id = detailResourceId('instance');
    if (id === null) return;
    if (id !== this.instanceId) { this.loadFromUrl(); return; }
    syncDetailFromHistory(this, false, () => { this.syncTabFromUrl(id); void this.loadTabData(); });
  };
  private onPermissionsChanged = () => {
    ++this.contextVersion; ++this.monitoringRequest;
    this.instance = null; this.monitoring = null; this._resetQueryReads(); this._resetEvidence();
    this.loading = false; this.error = '权限或登录状态已变更，请重新打开资源。'; this.stopAutoRefresh();
  };

  private _resetEvidence() {
    ++this.capacityRequest; ++this.logAvailabilityRequest;
    this.logAvailability = undefined; this.logAvailabilityError = '';
    this.capacityLoading = false; this.capacityError = ''; this.capacity = null;
    this.diagnosisSubmitting = false; this.diagnosisStartError = ''; this._pendingDiagnosisKey = null;
  }

  private async loadMonitoring(id: number, version: number, refreshAccess = true) {
    const request = ++this.monitoringRequest;
    this.monitoring = undefined;
    const summary = await readMonitoringSummaries('instance', [id], refreshAccess).catch(() => null);
    if (request === this.monitoringRequest && version === this.contextVersion && id === this.instanceId) {
      this.monitoring = summary?.get(id) ?? null;
    }
  }

  override connectedCallback() {
    super.connectedCallback();
    this.ageTimer = setInterval(() => this.requestUpdate(), 30_000);
  }
  override firstUpdated() {
    this.loadFromUrl();
    window.addEventListener('slide-navigate', this.onNavigate);
    window.addEventListener('popstate', this.onPopState);
    window.addEventListener('slide-permissions-loaded', this.onPermissionsChanged);
    window.addEventListener('slide-session-expired', this.onPermissionsChanged);
    this.startAutoRefresh();
  }
  override disconnectedCallback() {
    clearInterval(this.ageTimer);
    ++this.contextVersion; ++this.monitoringRequest; ++this.logAvailabilityRequest;
    window.removeEventListener('slide-navigate', this.onNavigate);
    window.removeEventListener('popstate', this.onPopState);
    window.removeEventListener('slide-permissions-loaded', this.onPermissionsChanged);
    window.removeEventListener('slide-session-expired', this.onPermissionsChanged);
    super.disconnectedCallback(); this.stopAutoRefresh(); this._resetQueryReads();
  }

  private syncTabFromUrl(id: number) {
    const params = new URLSearchParams(location.search), explicit = params.get('detailTab'), explicitSection = params.get('detailSection');
    if (explicit && ['collection', 'live', 'history', 'overview', 'sqlaudit'].includes(explicit)
      || ((explicit === 'diagnosis' || explicit === 'performance') && explicitSection === 'sqlaudit')) {
      this.activeTab = 'metrics'; return;
    }
    if (explicit && ['capacity', 'schema', 'indexes'].includes(explicit)) { this.activeTab = 'storage'; this.storageSection = 'capacity'; return; }
    if (explicit && ['topsql', 'qan', 'sessions'].includes(explicit)) {
      this.activeTab = 'performance'; this.performanceSection = explicit === 'sessions' ? 'sessions' : 'topsql'; return;
    }
    if (explicit === 'health') { this.activeTab = 'diagnosis'; return; }
    this.activeTab = normalizeDetailTab(readDetailTab('instance', id, [...instanceDetailTabs, 'live', 'history']));
    if (this.activeTab === 'storage') this.storageSection = 'capacity';
    else if (this.activeTab === 'performance' && explicitSection && ['topsql', 'sessions'].includes(explicitSection)) {
      this.performanceSection = explicitSection as 'topsql' | 'sessions';
    }
  }

  private writeSectionUrl(section?: string) {
    const u = new URL(location.href);
    u.searchParams.set('detailTab', this.activeTab);
    if (section) u.searchParams.set('detailSection', section);
    else u.searchParams.delete('detailSection');
    history.replaceState(history.state, '', u);
  }

  private loadFromUrl() {
    const id = detailResourceId('instance');
    if (id === null) return;
    this.instanceId = id; this.syncTabFromUrl(id);
    void this.loadData();
  }

  private startAutoRefresh() {
    this.stopAutoRefresh();
    if (this.autoRefresh) this.refreshTimer = window.setInterval(() => {
      if (document.visibilityState === "visible") void this.refreshCurrentTab(false);
    }, 30_000);
  }
  private stopAutoRefresh() { if (this.refreshTimer) { clearInterval(this.refreshTimer); this.refreshTimer = null; } }
  private _toggleAutoRefresh() { this.autoRefresh = !this.autoRefresh; this.startAutoRefresh(); }

  private async loadData() {
    if (!this.instanceId) return;
    const version = ++this.contextVersion, instanceId = this.instanceId;
    this.instance = null; this.hertzbeatBound = false; this._resetEvidence(); this.isRefreshing = false;
    this.monitoring = undefined; ++this.monitoringRequest;
    this.loading = true; this.error = null; this.lastUpdated = null; this.detailReadError = '';
    this._resetQueryReads();
    try {
      const res = await authFetch(`/api/database/instances/${instanceId}`);
      if (instanceId !== this.instanceId || version !== this.contextVersion) return;
      if (!res.ok) throw new Error(res.status === 401 || res.status === 403 ? '无权读取实例详情' : '获取实例详情失败');
      const instance = await res.json();
      if (instanceId !== this.instanceId || version !== this.contextVersion) return;
      this.instance = instance; this.storageSection = 'capacity'; this.lastUpdated = new Date();
      void this.loadLogAvailability();
      if (this.instance?.lifecycle_state === 'deleted') return;
      void this.loadMonitoring(instanceId, version);
      await this.loadTabData();
    } catch (err: any) { if (instanceId === this.instanceId && version === this.contextVersion) this.error = err.message; }
    finally { if (instanceId === this.instanceId && version === this.contextVersion) this.loading = false; }
  }

  private async refreshCurrentTab(refreshAccess = true) {
    if (!this.instanceId || this.isRefreshing || this.instance?.lifecycle_state === 'deleted') return;
    this.isRefreshing = true; this.detailReadError = '';
    const instanceId = this.instanceId, version = this.contextVersion;
    try {
      const res = await authFetch(`/api/database/instances/${instanceId}`, { refreshAccess });
      if (instanceId !== this.instanceId || version !== this.contextVersion) return;
      if (!res.ok) {
        const forbidden = res.status === 401 || res.status === 403;
        this._invalidateQueryReads(forbidden ? 'forbidden' : 'error');
        this.detailReadError = forbidden ? '无权读取实例详情' : '实例详情读取失败';
        if (forbidden) { ++this.monitoringRequest; this.instance = null; this.monitoring = null; this._resetEvidence(); this.error = this.detailReadError; }
        return;
      }
      const instance = await res.json();
      if (instanceId !== this.instanceId || version !== this.contextVersion) return;
      this.instance = instance; this.lastUpdated = new Date();
      if (this.instance?.lifecycle_state === 'deleted') { this._resetEvidence(); this._resetQueryReads(); return; }
      await Promise.all([
        this.loadMonitoring(instanceId, version, refreshAccess),
        ...(refreshAccess ? [this.loadTabData(), this.loadLogAvailability(),
          this.renderRoot.querySelector<ResourceInvestigationLinks>('resource-investigation-links')?.refreshRecentEvents()] : []),
      ]);
      if (instanceId === this.instanceId && version === this.contextVersion) {
        await this.renderRoot.querySelector<HertzbeatKpiSummary>('hertzbeat-kpi-summary')?.refresh(refreshAccess);
      }
    } catch {
      if (instanceId === this.instanceId && version === this.contextVersion) { this._invalidateQueryReads('error'); this.detailReadError = '实例详情读取失败'; }
    } finally { if (version === this.contextVersion) this.isRefreshing = false; }
  }

  private async loadTabData(refreshAccess = true) {
    if (!this.instanceId || this.instance?.lifecycle_state === 'deleted') return;
    try {
      if (this.activeTab === "performance") await this._loadQueryData(this.performanceSection, refreshAccess);
      else if (this.activeTab === "topsql" || this.activeTab === "sessions") await this._loadQueryData(this.activeTab, refreshAccess);
      else if (this.activeTab === "storage" || this.activeTab === "capacity") await this.loadCapacity(refreshAccess);
    } catch { /* ignore */ }
  }

  private _goBack() {
    if (returnToResourceList('instance') || returnToDashboard()) return;
    const u = new URL(window.location.href); u.searchParams.set("tab", "instances-db"); u.searchParams.delete("id");
    window.history.pushState({}, "", u);
    window.dispatchEvent(new CustomEvent("slide-navigate", { detail: { tab: "instances-db" } }));
  }

  private _setTab(rawTab: string, fromHistory = false) {
    const tab = normalizeDetailTab(rawTab);
    if (tab === this.activeTab) { if (!fromHistory) void this.loadTabData(); return; }
    selectDetailTab(this, this.activeTab, tab, () => {
      this.activeTab = tab;
      if (!fromHistory) this.writeSectionUrl(tab === 'performance' ? this.performanceSection : tab === 'storage' ? this.storageSection : undefined);
      void this.loadTabData();
    }, fromHistory);
  }

  private _resetQueryReads() {
    for (const kind of ['topsql', 'sessions'] as const) { this.queryRequests[kind]++; clearTimeout(this.queryExpiryTimers[kind]); }
    this.slowQueries = []; this.sessions = [];
    this.queryReads = { topsql: { status: 'idle', instanceId: null }, sessions: { status: 'idle', instanceId: null } };
  }
  private _invalidateQueryReads(status: ReadStatus) {
    this._resetQueryReads();
    this.queryReads = { topsql: { status, instanceId: this.instanceId }, sessions: { status, instanceId: this.instanceId } };
  }

  private async _loadQueryData(kind: 'topsql' | 'sessions', refreshAccess = true) {
    const instanceId = this.instanceId;
    if (!instanceId) return;
    const request = ++this.queryRequests[kind];
    clearTimeout(this.queryExpiryTimers[kind]);
    this.queryReads = { ...this.queryReads, [kind]: { status: 'loading', instanceId } };
    if (kind === 'topsql') this.slowQueries = []; else this.sessions = [];
    const current = () => this.instanceId === instanceId && this.queryRequests[kind] === request;
    try {
      const res = await authFetch(`/api/database/instances/${instanceId}/${kind}`, { refreshAccess });
      if (!current()) return;
      if (!res.ok) {
        const failure = await res.json().catch(() => null);
        if (!current()) return;
        const status: ReadStatus = res.status === 401 || res.status === 403 ? 'forbidden'
          : res.status === 404 && (failure?.code === 'SLIDE_DIAGNOSIS_CONNECTION_UNAVAILABLE'
            || ['无法获取慢查询，实例未连接', '无法获取会话，实例未连接'].includes(failure?.error)) ? 'connection-unavailable'
          : res.status === 404 ? 'unavailable' : QUERY_ERROR_CODE_MAP[failure?.error] ?? 'error';
        this.queryReads = { ...this.queryReads, [kind]: { status, instanceId } };
        return;
      }
      const rows: unknown = await res.json();
      if (!current()) return;
      if (!Array.isArray(rows) || !rows.every(r => r && typeof r === 'object' &&
        (kind === 'topsql' ? typeof r.sql_text === 'string' : r.id != null && (r.query == null || typeof r.query === 'string')))) throw new Error('INVALID_QUERY_RESPONSE');
      if (kind === 'topsql') this.slowQueries = rows; else this.sessions = rows;
      const observedAt = Date.parse(res.headers.get('x-slide-observed-at') ?? '');
      this.queryReads = { ...this.queryReads, [kind]: { status: 'success', instanceId, readAt: Date.now(),
        observedAt: Number.isFinite(observedAt) ? observedAt : undefined, source: res.headers.get('x-slide-query-source') ?? 'unknown' } };
      this.queryExpiryTimers[kind] = setTimeout(() => this.requestUpdate(), this.QUERY_MAX_AGE);
    } catch { if (current()) this.queryReads = { ...this.queryReads, [kind]: { status: 'error', instanceId } }; }
  }

  private _queryState(kind: 'topsql' | 'sessions') {
    const read = this.queryReads[kind];
    if (read.instanceId !== this.instanceId) return 'idle';
    return read.status === 'success' && Date.now() - read.readAt! >= this.QUERY_MAX_AGE ? 'expired' : read.status;
  }

  private _renderQueryState(kind: 'topsql' | 'sessions') {
    const state = this._queryState(kind);
    if (state === 'success') return nothing;
    const label = kind === 'topsql' ? '慢查询' : '会话';
    const meta: Record<string, [string, string]> = {
      idle: [`尚未读取${label}`, '尚无读取结果，无法判断是否存在记录。'], loading: [`加载${label}数据…`, '正在读取，请稍候。'],
      error: [`${label}读取失败`, '请求失败或返回格式异常，请刷新重试。'], forbidden: [`无权读取${label}`, '请确认当前账号的实例访问权限。'],
      unavailable: [`${label}读取失败`, '请确认此实例仍可访问。'], 'connection-unavailable': ['Slide 诊断连接未建立', '检查 Slide 的数据库凭据和网络连接后刷新。'],
      'source-not-bound': ['未关联监控任务', ''], 'source-not-collected': ['监控未采集此项', ''],
      'source-unavailable': [`${label}统计来源未就绪`, '当前没有可用的监控样本。请核对监控配置和数据库统计扩展。'],
      'source-stale': [`${label}采集时间已过期`, '请等待下一次有效采样后刷新。'],
      'source-forbidden': [`数据库账号无权读取${label}统计`, '当前纳管数据库账号缺少统计来源的读取权限。'],
      expired: [`${label}数据已过期`, '距上次成功读取已超过 1 分钟，请刷新后查看。'],
    };
    const [title, description] = meta[state];
    return html`<app-card><div role=${state === 'error' || state === 'forbidden' || state === 'source-forbidden' ? 'alert' : 'status'}>
      <app-empty-state .title=${title} .description=${description}></app-empty-state>
    </div></app-card>`;
  }

  private _isMonitoringQuerySource(source?: string) { return Boolean(source?.startsWith('monitoring-')); }

  private _renderQueryProvenance(kind: 'topsql' | 'sessions') {
    const read = this.queryReads[kind];
    if (this._isMonitoringQuerySource(read.source)) {
      const scope = read.source === 'monitoring-oracle' || read.source === 'monitoring-dm' ? '当前实例' : '当前库';
      return html`<p class="empty-desc">采集时间 ${evidenceTime(read.observedAt ? new Date(read.observedAt).toISOString() : null)} · ${kind === 'sessions' ? `${scope}活跃会话快照，最多 25 条` : `${scope}按语句指纹归并，按累计耗时排序`}</p>`;
    }
    const source = kind === 'topsql' ? TOPSQL_SOURCES[read.source!] : SESSION_SOURCES[this.instance?.db_type ?? ''];
    return html`<p class="empty-desc">来源：${source ?? '实例查询接口（未提供具体采集来源）'} · 查询范围：当前数据库账号可见的原生统计（可能跨库） · 时间范围：${kind === 'sessions' ? '本次读取时的活跃会话快照（最多 50 条）' : '数据库当前保留的记录（统计起止时间未知，Top 10）'} · 读取时间：${new Date(read.readAt!).toLocaleString('zh-CN')}（非最近采集时间）</p>`;
  }

  private _createIdempotencyKey(): string {
    if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
    if (typeof globalThis.crypto?.getRandomValues === "function") {
      const b = globalThis.crypto.getRandomValues(new Uint8Array(16));
      b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
      const h = Array.from(b, x => x.toString(16).padStart(2, "0")).join("");
      return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
    }
    return `diag-${this.instanceId ?? 0}-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
  }

  private async _startDiagnosis() {
    if (!this.instanceId || this.diagnosisSubmitting) return;
    const instanceId = this.instanceId, version = this.contextVersion;
    const current = () => version === this.contextVersion && instanceId === this.instanceId;
    this.diagnosisSubmitting = true; this.diagnosisStartError = "";
    const key = this._pendingDiagnosisKey?.instanceId === instanceId ? this._pendingDiagnosisKey.key : this._createIdempotencyKey();
    this._pendingDiagnosisKey = { instanceId, key };
    try {
      const label = this.instance?.name || `实例 #${instanceId}`;
      const res = await authFetch("/api/investigations", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": key },
        body: JSON.stringify({
          title: `${label} 故障诊断调查`.slice(0, 200),
          goal: `对数据库实例 ${label}（ID: ${instanceId}）执行全面健康检查与根因排查`.slice(0, 2000),
          profileId: "ops",
          subject: { kind: "resource", resource: { type: "instance", id: instanceId } },
          resourceRefs: [{ type: "instance", id: instanceId, role: "primary" }],
        }),
      });
      const data = await res.json().catch(() => null);
      if (!current()) return;
      if (!res.ok) {
        if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) this._pendingDiagnosisKey = null;
        const code = typeof data?.error === "string" && data.error.trim() ? data.error.trim() : `HTTP_${res.status}`;
        const detail = typeof data?.detail === "string" && data.detail.trim() ? data.detail.trim() : undefined;
        throw new Error(typeof data?.message === "string" && data.message.trim()
          ? data.message.trim() : investigationErrorText(new InvestigationApiError(res.status, code, detail)));
      }
      const rawId = data?.id ?? data?.investigationId ?? data?.investigation?.id;
      const investigationId = typeof rawId === "string" ? rawId.trim() : "";
      if (!investigationId) throw new Error("发起正式调查失败：未返回调查标识");
      this._pendingDiagnosisKey = null;
      const pathname = location.pathname.replace(/\/$/, "");
      const basePath = pathname.endsWith("/instance-detail") ? pathname.slice(0, -"/instance-detail".length) : "";
      window.history.pushState({}, "", `${basePath}/workbench?investigation=${encodeURIComponent(investigationId)}`);
      window.dispatchEvent(new PopStateEvent("popstate"));
    } catch (err: unknown) {
      if (!current()) return;
      this.diagnosisStartError = err instanceof Error && err.message ? err.message : "发起正式调查失败，请稍后重试";
      showToast(this.diagnosisStartError, "error");
    } finally { if (current()) this.diagnosisSubmitting = false; }
  }

  private async loadLogAvailability() {
    const id = this.instanceId;
    if (!id || !hasListPermission('log:view')) return;
    const request = ++this.logAvailabilityRequest;
    const current = () => request === this.logAvailabilityRequest && id === this.instanceId;
    try {
      const res = await authFetch(`/api/logs/availability?instanceId=${id}`, { signal: AbortSignal.timeout(7_000) });
      if (!current()) return;
      if (res.status === 401 || res.status === 403) { this.logAvailability = undefined; this.logAvailabilityError = 'forbidden'; return; }
      if (!res.ok) throw new Error();
      const data = await res.json();
      if (!current()) return;
      if (typeof data?.hasHistory !== 'boolean' || ![null, 'mysql_error', 'pg_log'].includes(data.source) || !Object.hasOwn(logSourceMessages, data.sourceStatus)) throw new Error();
      this.logAvailability = data; this.logAvailabilityError = '';
    } catch { if (current()) { this.logAvailability = undefined; this.logAvailabilityError = 'read-failed'; } }
  }

  private get logTabLabel() {
    if (!hasListPermission('log:view')) return '';
    const a = this.logAvailability;
    if (!a || (a.sourceStatus !== 'available' && !a.hasHistory)) return '';
    return a.source === 'mysql_error' ? '错误日志' : a.source === 'pg_log' ? '数据库异常信号' : '日志历史';
  }

  private _renderLogs() {
    if (!hasListPermission('log:view') || this.logAvailabilityError === 'forbidden') {
      return html`<app-card><app-empty-state title="无权查看该实例的日志或异常信号"></app-empty-state></app-card>`;
    }
    const a = this.logAvailability;
    const notice = this.logAvailabilityError === 'read-failed' ? '无法读取日志来源状态。'
      : a?.sourceStatus === 'available' && a.source === 'mysql_error' ? '采集来源为 MySQL performance_schema.error_log。'
      : a?.sourceStatus === 'available' && a.source === 'pg_log' ? '采集来源为 pg_stat_database 统计变化。'
      : a ? logSourceMessages[a.sourceStatus] : '';
    return this.logTabLabel || this.logAvailabilityError
      ? html`<database-log-tab .instanceId=${this.instanceId} .heading=${this.logTabLabel || '日志历史'} .sourceNotice=${notice}></database-log-tab>`
      : html`<app-card><p role="status">${notice || '正在确认日志来源和历史记录…'}</p>${notice ? html`<button class="btn btn-refresh" @click=${() => this.loadLogAvailability()}>刷新日志来源</button>` : nothing}</app-card>`;
  }

  private async loadCapacity(refreshAccess = true) {
    if (!this.instanceId) return;
    const request = ++this.capacityRequest, version = this.contextVersion, instanceId = this.instanceId;
    const current = () => request === this.capacityRequest && version === this.contextVersion && instanceId === this.instanceId;
    this.capacity = null; this.capacityError = ''; this.capacityLoading = true;
    try {
      const response = await authFetch(`/api/database/instances/${instanceId}/capacity`, { refreshAccess });
      if (!response.ok) {
        const failure = await response.json().catch(() => null);
        if (!current()) return;
        const code = failure?.code ?? failure?.error;
        this.capacityError = CAPACITY_ERROR_MAP[code] ?? ([401, 403].includes(response.status) ? '无权读取容量明细' : `容量读取失败（HTTP ${response.status}）`);
        return;
      }
      const data = await response.json();
      if (current()) this.capacity = data;
    } catch (error) {
      if (current()) this.capacityError = error instanceof Error && error.message.startsWith('容量读取失败') ? error.message : '容量读取失败，请检查网络或服务状态。';
    } finally { if (current()) this.capacityLoading = false; }
  }

  override render() {
    if (this.loading && !this.instance) return html`<div class="loading loading-pulse">加载中...</div>`;
    if (this.error) return html`<div class="empty"><div class="empty-state"><div class="empty-title">加载失败</div><button class="btn btn-refresh" @click=${this.loadData}>重试</button><button class="btn" @click=${this._goBack}>返回列表</button><div class="empty-desc">${this.error}</div></div></div>`;
    if (!this.instance) return html`<div class="empty"><div class="empty-state"><div class="empty-title">实例不存在</div></div></div>`;
    const activeTab = normalizeDetailTab(this.activeTab);
    if (this.instance.lifecycle_state === 'deleted') {
      return html`<div class="page">
        <div class="header"><div class="header-left"><button class="btn" @click=${this._goBack}>${icons['chevron-left']} 返回列表</button><h1 class="instance-title">${this.instance.name}</h1><app-badge variant="muted">实例已删除</app-badge></div></div>
        <app-card>${this.instance.removed_at ? html`<p>删除时间 ${evidenceTime(this.instance.removed_at)}</p>` : nothing}${activeTab === 'metrics' ? nothing : html`<button class="btn" @click=${() => this._setTab('metrics')}>查看历史指标</button>`}${this.logAvailability?.hasHistory && this.activeTab !== 'logs' ? html`<button class="btn" @click=${() => this._setTab('logs')}>查看日志历史</button>` : nothing}</app-card>
        ${activeTab === 'metrics' ? this._renderNativeMetrics() : this.activeTab === 'logs' ? this._renderLogs() : nothing}
      </div>`;
    }
    const tabs = [{ key: 'metrics', label: '监控数据' }, ...instanceDetailTabs.slice(1).map(k => ({ key: k, label: k === 'logs' ? this.logTabLabel : instanceDetailTabLabels[k] })).filter(t => t.label)];
    const monitor = monitoringPresentation(this.monitoring);
    const metaParts = [this.instance.db_type, `${this.instance.host}:${this.instance.port}`, this.instance.db_version ? `版本 ${this.instance.db_version}` : '', monitor.sampleAt ? `最近有效样本 ${evidenceTime(monitor.sampleAt)}${monitor.sampleState === 'stale' ? ' · 已过期' : ''}` : ''].filter(Boolean);
    return html`<div class="page">
      <div class="rd-header">
        <div class="rd-header__top">
          <div class="rd-header__identity">
            <button class="rd-back-btn" type="button" @click=${this._goBack} title="返回列表" aria-label="返回列表">${icons['chevron-left']}</button>
            <div class="rd-title-block">
              <div class="rd-title-row"><h1 class="rd-title">${this.instance.name}</h1><app-badge title=${monitor.reason} variant=${monitor.variant}>${monitor.label}</app-badge></div>
              <div class="rd-meta">${metaParts.join(' · ')}</div>
            </div>
          </div>
          <div class="rd-actions">
            ${this.detailReadError ? html`<span class="rd-status-note" role="alert">${this.detailReadError}</span>` : nothing}
            ${this.diagnosisStartError ? html`<span class="rd-status-note" role="alert">${this.diagnosisStartError}</span>` : nothing}
            <button type="button" class="btn" aria-busy=${String(this.diagnosisSubmitting)} ?disabled=${this.diagnosisSubmitting} @click=${() => void this._startDiagnosis()}>${this.diagnosisSubmitting ? html`${icons['loader']} 发起诊断中...` : html`${icons['activity']} 一键诊断`}</button>
            <button aria-busy=${String(this.isRefreshing)} title=${`详情读取时间：${this.lastUpdated ? this.lastUpdated.toLocaleString('zh-CN') : '尚未成功读取'}`} class="btn btn-refresh" @click=${() => void this.refreshCurrentTab()} ?disabled=${this.isRefreshing}>刷新</button>
          </div>
        </div>
        <div class="rd-tabs-bar">
          <div class="rd-tabs" @keydown=${detailTabKeydown} role="tablist" aria-label="资源详情页签">
            ${repeat(tabs, t => t.key, t => html`<button role="tab" aria-selected=${String(activeTab === t.key)} class="rd-tab ${activeTab === t.key ? "active" : ""}" @click=${() => { if (t.key !== activeTab || t.key === this.activeTab) this._setTab(t.key); }}>${t.label}</button>`)}
          </div>
          <resource-investigation-links .monitoringEvents=${true} resourceType="instance" .resourceId=${this.instanceId}></resource-investigation-links>
        </div>
      </div>
      ${this.instance.lifecycle_state !== 'deleting'
        ? html`<hertzbeat-kpi-summary .resourceKind=${'instance'} .resourceId=${this.instanceId} .active=${activeTab === 'metrics'} .hertzbeat=${this.instance.hertzbeat ?? null} .canManage=${hasListPermission('instance:update')} .note=${mysqlVersionNotice(this.instance.db_type, this.instance.db_version)} @hertzbeat-binding=${(e: CustomEvent<boolean>) => { this.hertzbeatBound = e.detail; }} @hertzbeat-updated=${(e: Event) => { e.preventDefault(); void this.refreshCurrentTab(true); }}></hertzbeat-kpi-summary>`
        : activeTab === 'metrics' ? this._renderNativeMetrics() : nothing}
      ${this._renderTabContent()}
    </div>`;
  }

  private _renderNativeMetrics() { return html`<app-card><app-empty-state title="未关联监控" description="关联监控任务后可查看实时数据和历史趋势。"></app-empty-state></app-card>`; }

  private _renderTabContent() {
    if (this.activeTab === "performance") {
      return html`<div class="subtabs" role="group" aria-label="SQL 与会话分段">
        ${performanceSections.map(sec => html`<button type="button" class=${this.performanceSection === sec.key ? 'btn-primary btn-sm' : 'btn btn-sm'} aria-pressed=${String(this.performanceSection === sec.key)} @click=${() => { if (this.performanceSection !== sec.key) { this.performanceSection = sec.key; this.writeSectionUrl(sec.key); } void this.loadTabData(); }}>${sec.label}${sec.key === 'topsql' && this._queryState('topsql') === 'success' && this.slowQueries.length > 0 ? html`<span class="subtab-badge">${this.slowQueries.length}</span>` : nothing}${sec.key === 'sessions' && this._queryState('sessions') === 'success' && this.sessions.length > 0 ? html`<span class="subtab-badge">${this.sessions.length}</span>` : nothing}</button>`)}
      </div>${this.performanceSection === 'topsql' ? this._renderTopSQL() : this._renderSessions()}`;
    }
    if (this.activeTab === "storage") {
      return html`<div class="subtabs" role="group" aria-label="结构与容量明细分段">${storageSections.map(sec => html`<button type="button" class=${this.storageSection === sec.key ? 'btn-primary btn-sm' : 'btn btn-sm'} aria-pressed=${String(this.storageSection === sec.key)} @click=${() => { this.storageSection = sec.key; this.writeSectionUrl(sec.key); void this.loadTabData(); }}>${sec.label}</button>`)}</div>${this._renderCapacity()}`;
    }
    if (this.activeTab === "logs") return this._renderLogs();
    if (this.activeTab === "diagnosis") return html`<health-score-tab .instanceId=${this.instanceId}></health-score-tab>`;
    return nothing;
  }

  private _renderTopSQL() {
    if (this._queryState('topsql') !== 'success') return this._renderQueryState('topsql');
    if (this._isMonitoringQuerySource(this.queryReads.topsql.source)) {
      return html`<app-card><span slot="header">高耗时 SQL 排行</span>${this._renderQueryProvenance('topsql')}${this.slowQueries.length
        ? html`<div class="table-container"><table class="table"><thead><tr><th>语句指纹</th><th>累计耗时</th><th>平均耗时</th><th>调用次数</th></tr></thead><tbody>${this.slowQueries.map(r => html`<tr><td><code style="overflow-wrap:anywhere;">${r.id}</code></td><td>${r.total_time_ms?.toFixed(2)} ms</td><td>${r.avg_time_ms.toFixed(2)} ms</td><td>${r.execution_count.toLocaleString()}</td></tr>`)}</tbody></table></div>`
        : html`<app-empty-state title="此次采样无语句统计"></app-empty-state>`}</app-card>`;
    }
    if (!this.slowQueries.length) return html`<app-card><app-empty-state title="本次查询未返回慢查询记录" description="空结果不能确认采集是否完整，也不能据此判断数据库健康。"></app-empty-state>${this._renderQueryProvenance('topsql')}</app-card>`;
    return html`<app-card><span slot="header">慢查询列表（Top ${this.slowQueries.length}）</span>${this._renderQueryProvenance('topsql')}<div class="table-container"><table class="table"><thead><tr><th>SQL 语句</th><th style="width:100px;text-align:center;">平均耗时</th><th style="width:100px;text-align:center;">最大耗时</th><th style="width:90px;text-align:center;">执行次数</th><th style="width:140px;text-align:center;">最后出现</th></tr></thead><tbody>${this.slowQueries.map(q => html`<tr>
      <td><div class="sql-code" title="${q.sql_text}">${q.sql_text.substring(0, 80)}${q.sql_text.length > 80 ? "..." : ""}</div></td>
      <td style="text-align:center;"><span style="color:${Number(q.avg_time_ms) > 1000 ? 'var(--danger)' : Number(q.avg_time_ms) > 100 ? 'var(--warn)' : 'var(--ok)'};font-weight:600;">${Number(q.avg_time_ms).toFixed(2)} ms</span></td>
      <td style="text-align:center;">${q.max_time_ms == null ? '未知' : `${Number(q.max_time_ms).toFixed(2)} ms`}</td>
      <td style="text-align:center;">${Number(q.execution_count).toLocaleString()}</td>
      <td style="text-align:center;">${evidenceTime(q.last_seen)}</td>
    </tr>`)}</tbody></table></div></app-card>`;
  }

  private _renderSessions() {
    if (this._queryState('sessions') !== 'success') return this._renderQueryState('sessions');
    if (this._isMonitoringQuerySource(this.queryReads.sessions.source)) {
      return html`<app-card><span slot="header">活跃会话快照</span>${this._renderQueryProvenance('sessions')}${this.sessions.length
        ? html`<div class="table-container"><table class="table"><thead><tr><th>会话 ID</th><th>数据库</th><th>状态</th><th>等待类型</th><th>${this.instance?.db_type === 'mysql' ? '当前状态时长' : '持续时间'}</th></tr></thead><tbody>${this.sessions.map(r => html`<tr><td>${r.id}</td><td>${r.database || '—'}</td><td>${r.state === 'active' ? '活跃' : r.state}</td><td>${r.wait_kind || '—'}</td><td>${r.time_seconds} s</td></tr>`)}</tbody></table></div>`
        : html`<app-empty-state title="此次采样无活跃会话"></app-empty-state>`}</app-card>`;
    }
    if (!this.sessions.length) return html`<app-card><app-empty-state title="本次查询未返回活跃会话" description="仅表示本次快照未返回会话，不代表数据库健康。"></app-empty-state>${this._renderQueryProvenance('sessions')}</app-card>`;
    return html`<app-card><span slot="header">活跃会话 (${this.sessions.length})</span>${this._renderQueryProvenance('sessions')}<div class="table-container"><table class="table"><thead><tr><th style="width:70px;text-align:center;">ID</th><th>用户</th><th>来源</th><th>数据库</th><th style="width:90px;text-align:center;">命令</th><th style="width:80px;text-align:center;">时间</th><th>当前查询</th></tr></thead><tbody>${this.sessions.map(s => html`<tr>
      <td style="text-align:center;">${s.id}</td><td>${s.user}</td><td>${s.host}</td><td style="text-align:center;">${s.database || "—"}</td>
      <td style="text-align:center;"><span style="padding:2px 8px;background:var(--bg-muted);border-radius:var(--radius-sm);font-size:var(--text-xs);">${s.command}</span></td>
      <td style="text-align:center;"><span style="color:${s.time_seconds > 60 ? 'var(--danger)' : s.time_seconds > 10 ? 'var(--warn)' : 'var(--ok)'};font-weight:600;">${s.time_seconds}s</span></td>
      <td><div class="sql-code" title="${s.query || ""}">${s.query ? (s.query.substring(0, 40) + (s.query.length > 40 ? "..." : "")) : "—"}</div></td>
    </tr>`)}</tbody></table></div></app-card>`;
  }

  private _renderCapacity() {
    if (this.capacityLoading) return html`<app-card><div role="status">容量加载中...</div></app-card>`;
    const errors = this.capacityError ? html`<app-card><div role="alert"><p>${this.capacityError}</p><button class="btn btn-refresh" @click=${() => this.loadCapacity()}>重试容量读取</button></div></app-card>` : nothing;
    const capacityHistory = this.hertzbeatBound
      ? html`<p class="overview-note" role="status">旧版 Slide 容量历史采样已随 HertzBeat 监控切换退役，历史容量趋势请在「监控数据」页签跳转 HertzBeat 查看。 <button type="button" class="btn btn-sm" @click=${() => this._setTab('metrics')}>查看监控数据</button></p>`
      : html`<p class="overview-note" role="status">旧版 Slide 容量历史采样已随 HertzBeat 监控切换退役；关联 HertzBeat 监控任务后可在「监控数据」页签跳转查看历史容量趋势。</p>`;
    if (!this.capacity) return html`${errors}${capacityHistory}${this.capacityError ? nothing : html`<app-card><app-empty-state title="暂无容量数据" description="容量接口未返回数据"></app-empty-state></app-card>`}`;
    const cap = this.capacity;
    return html`${errors}${capacityHistory}<app-card>
      <span slot="header">${typeof cap.total_size_gb === 'number' ? `容量读取结果：${cap.total_size_gb.toFixed(2)} GiB` : '容量总量未知'}</span>
      <p class="overview-note">来源：${cap.source || '数据库容量接口（来源未提供）'} · 观测：${evidenceTime(cap.observed_at)} · ${evidenceTimeState(cap.observed_at)}<br>范围：${cap.scope || '接口未提供范围'}。</p>
      ${typeof cap.total_size_gb !== 'number' ? html`<p role="status">当前配置的容量来源未返回有效总量，请检查数据源与视图权限。</p>` : nothing}
      ${cap.details_unavailable ? html`<p role="status">监控未采集表结构、索引或对象容量明细。</p>` : nothing}
      ${cap.databases?.length ? html`<h4 style="font-size:var(--text-md);color:var(--text-strong);margin:0 0 16px;">数据库</h4><div class="capacity-list">${cap.databases.map(db => html`<div class="capacity-item"><div class="capacity-icon">${icons['database']}</div><div class="capacity-info"><div class="capacity-name">${db.name}</div><div class="capacity-meta">${db.size_gb.toFixed(2)} GiB${db.table_count !== undefined ? ` · ${db.table_count} 张表` : ""}</div></div></div>`)}</div>` : nothing}
      ${cap.tablespaces?.length ? html`<h4 style="font-size:var(--text-md);color:var(--text-strong);margin:24px 0 16px;">表空间</h4><div class="capacity-list">${cap.tablespaces.map(ts => html`<div class="capacity-item"><div class="capacity-icon">${icons['package']}</div><div class="capacity-info"><div class="capacity-name">${ts.name}</div><div class="capacity-meta">${ts.size_gb.toFixed(2)} GiB / ${typeof ts.max_size_gb === "number" ? `${ts.max_size_gb.toFixed(2)} GiB` : "上限未知"}</div></div>${ts.usage_percent !== undefined ? html`<div class="capacity-bar-wrap"><div class="capacity-percent" style="color:${ts.usage_percent > 90 ? 'var(--danger)' : ts.usage_percent > 70 ? 'var(--warn)' : 'var(--ok)'}">${ts.usage_percent.toFixed(1)}%</div><div class="progress-bar"><div class="progress-fill ${ts.usage_percent > 90 ? 'danger' : ts.usage_percent > 70 ? 'warn' : 'ok'}" style="width:${ts.usage_percent}%"></div></div></div>` : nothing}</div>`)}</div>` : nothing}
      ${cap.top_tables.length ? html`<h4 style="font-size:var(--text-md);color:var(--text-strong);margin:24px 0 16px;">最大对象（Top ${cap.top_tables.length}）</h4><div class="capacity-list">${cap.top_tables.map(t => html`<div class="capacity-item"><div class="capacity-icon">${icons['file-text']}</div><div class="capacity-info"><div class="capacity-name">${t.db_name ? `${t.db_name}.${t.name}` : t.name}</div><div class="capacity-meta">${t.size_gb.toFixed(2)} GiB${t.type ? ` · ${t.type}` : ""}${t.row_count !== undefined ? ` · ${t.row_count.toLocaleString()} 行` : ""}</div></div></div>`)}</div>` : nothing}
    </app-card>`;
  }
}

if (!customElements.get("instance-detail-page")) customElements.define("instance-detail-page", InstanceDetailPage);
