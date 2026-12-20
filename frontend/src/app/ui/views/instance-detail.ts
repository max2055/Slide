import { detailResourceId, detailTabKeydown, readDetailTab, returnToResourceList, selectDetailTab, syncDetailFromHistory } from '../components/resource-detail-context.js';
import { hasListPermission } from '../components/resource-list-access.js';
import "../components/investigation-operation-context.ts";
import '../components/resource-investigation-links.js';
import type { ResourceInvestigationLinks } from '../components/resource-investigation-links.js';
import type { HertzBeatResourceSummary } from '../../../api/generated/public-api.js';
import type { HertzbeatKpiSummary } from '../components/hertzbeat-kpi-summary.js';
import '../components/hertzbeat-kpi-summary.js';
import { mysqlVersionNotice, normalizeDetailTab } from '../components/hertzbeat-resource-helpers.js';
import { returnToDashboard } from './dashboard-model.js';
import { monitoringPresentation, readMonitoringSummaries, type MonitoringSummary } from '../components/resource-monitoring-status.js';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.js';
import { resourceDetailHeaderStyles } from '../components/resource-detail-header-styles.js';
import { LitElement, html, css, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { repeat } from 'lit/directives/repeat.js';
import { icons } from "../../../icons.js";
import "../components/app-badge.js";
import "../components/app-card.js";
import "../components/app-dialog.js";
import "../components/app-empty-state.js";
import "../components/instance-diagnosis-modal.js";
import { showToast } from "../components/app-toast-container.js";
import { InvestigationApiError, investigationErrorText } from "../controllers/investigation-api.ts";
import "./ai-analysis-result.js";
import "./schema-management.ts";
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

type LogAvailability = {
  hasHistory: boolean;
  source: 'mysql_error' | 'pg_log' | null;
  sourceStatus: 'available' | 'not-configured' | 'connection-unavailable' | 'source-forbidden' | 'source-unavailable' | 'unknown';
};

const logSourceMessages: Record<LogAvailability['sourceStatus'], string> = {
  available: '',
  'not-configured': '此实例未配置日志或异常信号采集来源。',
  'connection-unavailable': 'Slide 诊断连接未建立。',
  'source-forbidden': '数据库账号无权读取配置的采集来源。',
  'source-unavailable': '数据库未提供配置的采集来源。',
  unknown: '无法确认采集来源。',
};

const instanceDetailTabs = ["metrics", "performance", "storage", "logs", "diagnosis"] as const;
const instanceDetailTabLabels: Record<string, string> = { performance: 'SQL 与会话', storage: '结构与容量明细', logs: '日志', diagnosis: '诊断与评分' };
const performanceSections = [
  { key: "topsql", label: "慢 SQL" },
  { key: "sessions", label: "会话" },
] as const;
const storageSections = [
  { key: "capacity", label: "容量明细" },
] as const;
const diagnosisSections = [
  { key: "health", label: "健康评分" },
  { key: "diagnosis", label: "AI 诊断" },
] as const;

@customElement("instance-detail-page")
export class InstanceDetailPage extends LitElement {

  static override styles = [sharedBtnStyles, resourceDetailHeaderStyles, css`
    :host { display: block; animation: fade-in 0.3s ease-out; }
    @keyframes fade-in { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }
    @keyframes pulse { 0%,100%{opacity:1} 50%{opacity:0.5} }
    @keyframes spin { to { transform: rotate(360deg); } }
    .page { padding:0;min-width:0;max-width:100%;overflow-x:hidden; }
    .loading,.empty { display:flex;align-items:center;justify-content:center;min-height:300px;color:var(--muted); }
    .empty-state { text-align:center;padding:60px var(--space-xl); }
    .empty-icon svg { width:48px;height:48px;opacity:0.5; }
    .empty-title { font-size:var(--text-lg);font-weight:600;color:var(--text-strong);margin-bottom:var(--space-sm); }
    .empty-desc { font-size:var(--text-md);color:var(--muted); }
    .loading-pulse { animation:pulse 1.5s ease-in-out infinite; }
    .spinner { width:18px;height:18px;border:2px solid var(--border);border-top-color:var(--accent);border-radius:50%;animation:spin 0.8s linear infinite; }
    .header { display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:var(--space-md);min-width:0;margin-bottom:var(--space-xl);padding-bottom:16px;border-bottom:1px solid var(--border); }
    .header-left { display:flex;align-items:center;gap:var(--space-lg);min-width:0;flex:1 1 auto;flex-wrap:wrap; }
    .back-btn { display:inline-flex;align-items:center;gap:var(--space-sm);padding:var(--space-sm) var(--space-md);border:1px solid var(--border);border-radius:var(--radius-md);font-size:var(--text-base);font-weight:500;color:var(--text);background:var(--secondary);cursor:pointer; }
    .back-btn:hover { background:var(--bg-hover);border-color:var(--border-strong); }
    .back-btn,.refresh-btn { flex-shrink:0;white-space:nowrap; }
    .back-btn svg, .refresh-btn svg { width:16px;height:16px;flex-shrink:0; }
    .instance-title { min-width:0;flex:1 1 12rem;font-size:var(--text-2xl);font-weight:600;color:var(--text-strong);overflow-wrap:anywhere; }
    .header-right { display:flex;align-items:center;gap:var(--space-md);min-width:0;flex-wrap:wrap; }
    .last-updated { font-size:var(--text-sm);color:var(--muted); }

    .tabs { display:flex;gap:var(--space-xs);margin-bottom:var(--space-xl);border-bottom:1px solid var(--border);overflow-x:auto; }
    .tab { padding:var(--space-md) var(--space-xl);font-size:var(--text-md);font-weight:500;color:var(--muted);background:transparent;border:none;border-bottom:2px solid transparent;cursor:pointer;white-space:nowrap; }
    .tab:hover { color:var(--text); }
    .tab.active { color:var(--accent-text);border-bottom-color:var(--accent); }
    .subtabs { display:flex;flex-wrap:wrap;gap:var(--space-xs);margin-bottom:var(--space-md); }
    .subtab-badge { display:inline-flex;align-items:center;justify-content:center;min-width:16px;height:16px;padding:0 4px;margin-left:4px;background:var(--accent-solid);color:var(--accent-solid-foreground);border-radius:var(--radius-full);font-size:10px;font-weight:600; }
    .tab-badge { position:absolute;top:8px;right:4px;min-width:16px;height:16px;padding:0 4px;background:var(--accent-solid);color:var(--accent-solid-foreground);border-radius:var(--radius-full);font-size:10px;font-weight:600;display:flex;align-items:center;justify-content:center; }
    .tab { position:relative; }
    .diagnosis-history-list { display:flex;flex-direction:column;gap:var(--space-xs); }
    .diagnosis-history-item { display:flex;align-items:center;gap:var(--space-md);padding:var(--space-sm) var(--space-md);border-radius:var(--radius-md);cursor:pointer; }
    .diagnosis-history-item:hover { background:var(--bg-hover); }
    .diagnosis-summary-text { flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:var(--text-sm);color:var(--text); }
    .diagnosis-time { font-size:var(--text-xs);color:var(--muted);white-space:nowrap;flex-shrink:0; }
    .diagnosis-chevron svg { width:14px;height:14px;color:var(--muted);flex-shrink:0; }
    .table-container { overflow-x:auto;border-radius:var(--radius-md);border:1px solid var(--border); }
    .table { width:100%;border-collapse:separate;border-spacing:0;font-size:var(--text-base); }
    .table th { position:sticky;top:0;z-index:3;padding:var(--space-md) var(--space-lg);text-align:left;font-weight:600;font-size:var(--text-xs);color:var(--muted);background:var(--bg-elevated);border-bottom:1px solid var(--border);white-space:nowrap;text-transform:uppercase;letter-spacing:0.04em; }
    .table td { padding:var(--space-md) var(--space-lg);border-bottom:1px solid var(--border);color:var(--text);vertical-align:middle; }
    .table tbody tr { transition:background 0.15s ease; }
    .table tbody tr:hover { background:var(--bg-hover); }
    .table tbody tr:last-child td { border-bottom:none; }
    .sql-code { font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:var(--text-sm);background:var(--bg-elevated);padding:var(--space-md);border-radius:var(--radius-sm);color:var(--text);max-width:400px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;border:1px solid var(--border); }
    .sql-code:hover { white-space:normal;word-break:break-all; }
    .capacity-list { display:flex;flex-direction:column;gap:var(--space-md); }
    .capacity-item { display:flex;align-items:center;gap:var(--space-lg);padding:var(--space-md) var(--space-lg);background:var(--bg-elevated);border-radius:var(--radius-md);border:1px solid var(--border); }
    .capacity-icon { width:40px;height:40px;border-radius:var(--radius-md);background:var(--accent-subtle);display:flex;align-items:center;justify-content:center;color:var(--accent-text); }
    .capacity-icon svg { width:18px;height:18px; }
    .capacity-info { flex:1;min-width:0; }
    .capacity-name { font-size:var(--text-md);font-weight:500;color:var(--text-strong);margin-bottom:var(--space-xs); }
    .capacity-meta { font-size:var(--text-sm);color:var(--muted); }
    .capacity-bar-wrap { width:150px; }
    .capacity-percent { font-size:var(--text-sm);font-weight:600;color:var(--text-strong);text-align:right;margin-bottom:var(--space-xs); }
    .progress-bar { height:8px;background:var(--bg-muted);border-radius:var(--radius-full);overflow:hidden; }
    .progress-fill { height:100%;border-radius:var(--radius-full); }
    .progress-fill.ok { background:linear-gradient(90deg,var(--ok),#22c55e); }
    .progress-fill.warn { background:linear-gradient(90deg,var(--warn),#f59e0b); }
    .progress-fill.danger { background:linear-gradient(90deg,var(--danger),#ef4444); }
    @media (max-width: 600px) {
      :host { max-width:100%;overflow-x:hidden; }
      .header { align-items:flex-start; }
      .header-left { width:100%;min-width:0;display:grid;grid-template-columns:minmax(0, 1fr) auto;align-items:start; }
      .header-left > .btn { grid-column:1 / -1;justify-self:start; }
      .header-left .instance-title { grid-column:1; }
      .header-left app-badge { grid-column:2;align-self:start; }
      .header-right { width:100%;min-width:0; }
      .header-right { align-items:flex-start; }
      .last-updated { width:100%; }
      .tabs { max-width:100%; }
    }
    .header { margin-bottom:var(--space-md); padding-bottom:var(--space-md); }
    .header-left { gap:var(--space-md); }
    .instance-title { font-size:24px; margin:0; overflow-wrap:anywhere; }
    .resource-meta { color:var(--muted); font-size:12px; margin-top:var(--space-xs); overflow-wrap:anywhere; }
    .title-copy { flex:1; min-width:0; }
    .tabs { margin-bottom:var(--space-lg); }
    .tab { padding:var(--space-sm) var(--space-md); font-size:14px; }
    .overview-grid { display:grid; grid-template-columns:minmax(0, 2fr) minmax(240px, 1fr); gap:var(--space-lg); }
    .overview-grid > * { min-width:0; }
    h2 { font-size:16px; margin:0; } h3 { font-size:14px; margin:0 0 var(--space-xs); }
    .attention { padding-block:var(--space-md); border-bottom:1px solid var(--border); }
    .attention:first-child { padding-top:0; } .attention:last-child { border-bottom:0; padding-bottom:0; }
    .attention p { margin:var(--space-xs) 0 var(--space-sm); color:var(--muted); font-size:14px; line-height:1.6; }
    .attention .btn { margin-right:var(--space-sm); }
    dl { display:grid; grid-template-columns:auto minmax(0, 1fr); gap:var(--space-sm) var(--space-md); margin:0; font-size:14px; }
    dt { color:var(--muted); } dd { margin:0; overflow-wrap:anywhere; }
    .overview-note { color:var(--muted); font-size:12px; line-height:1.6; overflow-wrap:anywhere; }
    @media (max-width:768px) { .overview-grid { grid-template-columns:minmax(0, 1fr); } }
    @media (max-width:600px) { .instance-title { font-size:22px; } .header-left .title-copy { grid-column:1; } }
  `];

  @state() private instanceId: number | null = null;
  @state() private instance: InstanceDetail | null = null;
  @state() private activeTab = 'metrics';
  @state() private hertzbeatBound = false;
  @state() private performanceSection: 'topsql' | 'sessions' = 'topsql';
  @state() private logAvailability?: LogAvailability;
  @state() private logAvailabilityError: '' | 'forbidden' | 'read-failed' = '';
  private logAvailabilityRequest = 0;
  @state() private storageSection: 'capacity' = 'capacity';
  @state() private diagnosisSection: 'health' | 'diagnosis' = 'health';
  @state() private loading = true;
  @state() private error: string | null = null;
  @state() private slowQueries: SlowQuery[] = [];
  @state() private sessions: Session[] = [];
  @state() private capacity: CapacityInfo | null = null;
  @state() private capacityLoading = false;
  @state() private capacityError = '';
  private capacityRequest = 0;
  @state() private lastUpdated: Date | null = null;
  @state() private detailReadError = '';
  private monitoringRequest = 0;
  @state() private monitoring: MonitoringSummary | null | undefined = undefined;
  private contextVersion = 0;
  private onNavigate = (event: Event) => {
    const detail = (event as CustomEvent).detail;
    if (detail?.tab === 'instance-detail' && Number.isSafeInteger(Number(detail.id)) && Number(detail.id) > 0) {
      if (this.instanceId !== Number(detail.id)) this.loadFromUrl();
    }
  };
  private onPopState = () => {
    const id = detailResourceId('instance');
    if (id === null) return;
    if (id !== this.instanceId) { this.loadFromUrl(); return; }
    syncDetailFromHistory(this, false, () => {
      this.syncTabFromUrl(id);
      void this.loadTabData();
    });
  };
  private onPermissionsChanged = () => {
    ++this.contextVersion; ++this.monitoringRequest;
    this.instance = null; this.monitoring = null;
    this._resetQueryReads(); this._resetEvidence(); this.loading = false;
    this.error = '权限或登录状态已变更，请重新打开资源。'; this.stopAutoRefresh();
  };
  private _resetEvidence() {
    ++this.capacityRequest; ++this.diagnosisHistoryRequest; ++this.logAvailabilityRequest;
    this.logAvailability = undefined; this.logAvailabilityError = '';
    this.capacityLoading = false; this.capacityError = '';
    this.diagnosisHistoryLoading = false; this.diagnosisHistoryError = '';
    this.capacity = null;
    this.diagnosisSubmitting = false; this.diagnosisStartError = ''; this._pendingDiagnosisKey = null;
    this._stopDiagnosisPolling(); this.diagnosisHistory = []; this.diagnosisResult = null;
    this.diagnosisStatus = 'idle'; this.diagnosisError = null;
    this.activeDiagnosisRecord = null; this.diagnosisExecutionTrace = null; this.showDiagnosisModal = false;
  }
  private async loadMonitoring(id: number, version: number, refreshAccess = true) {
    const request = ++this.monitoringRequest;
    this.monitoring = undefined;
    const summary = await readMonitoringSummaries('instance', [id], refreshAccess).catch(() => null);
    if (request !== this.monitoringRequest || version !== this.contextVersion || id !== this.instanceId) return;
    this.monitoring = summary?.get(id) ?? null;
  }
  @state() private autoRefresh = true;
  @state() private isRefreshing = false;
  @state() private queryReads: Record<'topsql' | 'sessions', QueryRead> = {
    topsql: { status: 'idle', instanceId: null }, sessions: { status: 'idle', instanceId: null },
  };
  private queryRequests = { topsql: 0, sessions: 0 };
  private queryExpiryTimers: Partial<Record<'topsql' | 'sessions', ReturnType<typeof setTimeout>>> = {};
  private readonly QUERY_MAX_AGE = 60_000;
  @state() private diagnosisSubmitting = false;
  @state() private diagnosisStartError = '';
  private _pendingDiagnosisKey: { instanceId: number; key: string } | null = null;
  @state() private diagnosisStatus: "idle"|"running"|"completed"|"failed"|"unknown"|"pending_confirmation" = "idle";
  @state() private diagnosisTaskId: number | null = null;
  @state() private diagnosisChecking = false;
  @state() private diagnosisResult: any = null;
  @state() private diagnosisError: string | null = null;
  @state() private diagnosisHistory: any[] = [];
  @state() private diagnosisHistoryLoading = false;
  @state() private diagnosisHistoryError = '';
  private diagnosisHistoryRequest = 0;
  @state() private activeDiagnosisRecord: any = null;
  @state() private showDiagnosisModal = false;
  @state() private diagnosisExecutionTrace: any = null;
  private diagnosisPollTimer: ReturnType<typeof setInterval> | null = null;
  private diagnosisPollingStart = 0;
  private refreshTimer: number | null = null;
  private ageTimer?: ReturnType<typeof setInterval>;
  private readonly REFRESH_INTERVAL = 30000;

  override connectedCallback() {
    super.connectedCallback();
    // Evidence still ages when network auto-refresh is disabled.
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
    super.disconnectedCallback(); this.stopAutoRefresh(); this._stopDiagnosisPolling(); this._resetQueryReads();
  }

  private syncTabFromUrl(id: number) {
    const params = new URLSearchParams(location.search);
    const explicit = params.get('detailTab');
    const explicitSection = params.get('detailSection');
    if (explicit === 'collection' || explicit === 'live' || explicit === 'history' || explicit === 'overview') {
      this.activeTab = 'metrics';
      return;
    }
    if (explicit === 'capacity' || explicit === 'schema' || explicit === 'indexes') {
      this.activeTab = 'storage';
      this.storageSection = 'capacity';
      return;
    }
    if (explicit === 'sqlaudit' || ((explicit === 'diagnosis' || explicit === 'performance') && explicitSection === 'sqlaudit')) {
      history.replaceState(history.state, '', this._sqlConsoleHref(true, true));
      window.dispatchEvent(new PopStateEvent('popstate'));
      return;
    }
    if (explicit === 'topsql' || explicit === 'qan' || explicit === 'sessions') {
      this.activeTab = 'performance';
      this.performanceSection = explicit === 'sessions' ? 'sessions' : 'topsql';
      return;
    }
    if (explicit === 'health') {
      this.activeTab = 'diagnosis';
      this.diagnosisSection = 'health';
      return;
    }
    this.activeTab = normalizeDetailTab(readDetailTab('instance', id, [...instanceDetailTabs, 'live', 'history']));
    if (this.activeTab === 'storage') {
      this.storageSection = 'capacity';
    } else if (this.activeTab === 'performance' && explicitSection && ['topsql', 'sessions'].includes(explicitSection)) {
      this.performanceSection = explicitSection as 'topsql' | 'sessions';
    } else if (this.activeTab === 'diagnosis' && explicitSection && ['health', 'diagnosis'].includes(explicitSection)) {
      this.diagnosisSection = explicitSection as 'health' | 'diagnosis';
    }
  }

  private _sqlConsoleHref(audit = false, fromLegacy = false) {
    const from = new URL(location.href);
    if (fromLegacy) {
      from.searchParams.set('detailTab', 'performance');
      from.searchParams.set('detailSection', 'topsql');
    }
    const params = new URLSearchParams({ instanceId: String(this.instanceId), returnTo: from.pathname + from.search });
    if (audit) params.set('view', 'audit');
    return `${from.pathname.replace(/\/instance-detail\/?$/, '/sql-console')}?${params}`;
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
    this.instanceId = id;
    this.syncTabFromUrl(id);
    if (detailResourceId('instance') !== null) void this.loadData();
  }
  private startAutoRefresh() {
    this.stopAutoRefresh();
    if (this.autoRefresh) this.refreshTimer = window.setInterval(() => {
      if (document.visibilityState === "visible") this.refreshCurrentTab(false);
    }, this.REFRESH_INTERVAL);
  }
  private stopAutoRefresh() { if (this.refreshTimer) { clearInterval(this.refreshTimer); this.refreshTimer = null; } }

  private async loadData() {
    if (!this.instanceId) return;
    const version = ++this.contextVersion;
    this.instance = null; this.hertzbeatBound = false; this._resetEvidence(); this.isRefreshing = false;
    this.monitoring = undefined; ++this.monitoringRequest;
    this.loading = true; this.error = null;
    this.lastUpdated = null; this.detailReadError = '';
    this._resetQueryReads();
    const instanceId = this.instanceId;
    try {
      const res = await authFetch(`/api/database/instances/${this.instanceId}`);
      if (instanceId !== this.instanceId || version !== this.contextVersion) return;
      if (!res.ok) throw new Error(res.status === 401 || res.status === 403 ? '无权读取实例详情' : '获取实例详情失败');
      const instance = await res.json();
      if (instanceId !== this.instanceId || version !== this.contextVersion) return;
      this.instance = instance;
      this.storageSection = 'capacity';
      this.lastUpdated = new Date();
      void this.loadLogAvailability();
      if (this.instance?.lifecycle_state === 'deleted') return;
      void this.loadMonitoring(instanceId, version);
      this.loadDiagnosisHistory();
      await this.loadTabData();
    } catch (err: any) { if (instanceId === this.instanceId && version === this.contextVersion) this.error = err.message; }
    finally { if (instanceId === this.instanceId && version === this.contextVersion) this.loading = false; }
  }

  private async refreshCurrentTab(refreshAccess = true) {
    if (!this.instanceId || this.isRefreshing || this.instance?.lifecycle_state === 'deleted') return;
    this.isRefreshing = true;
    this.detailReadError = '';
    const instanceId = this.instanceId, version = this.contextVersion;
    try {
      const res = await authFetch(`/api/database/instances/${this.instanceId}`, { refreshAccess });
      if (instanceId !== this.instanceId || version !== this.contextVersion) return;
      if (!res.ok) {
        this._invalidateQueryReads(res.status === 401 || res.status === 403 ? 'forbidden' : 'error');
        this.detailReadError = res.status === 401 || res.status === 403 ? '无权读取实例详情' : '实例详情读取失败';
        if (res.status === 401 || res.status === 403) {
          ++this.monitoringRequest;
          this.instance = null; this.monitoring = null;
          this._resetEvidence();
          this.error = this.detailReadError;
        }
        return;
      }
      const instance = await res.json();
      if (instanceId !== this.instanceId || version !== this.contextVersion) return;
      this.instance = instance;
      this.lastUpdated = new Date();
      if (this.instance?.lifecycle_state === 'deleted') {
        this._resetEvidence();
        this._resetQueryReads();
        return;
      }
      await Promise.all([
        this.loadMonitoring(instanceId, version, refreshAccess),
        ...(refreshAccess ? [this.loadTabData(), this.loadLogAvailability(),
          this.renderRoot.querySelector<ResourceInvestigationLinks>('resource-investigation-links')?.refreshRecentEvents()] : []),
      ]);
      if (instanceId === this.instanceId && version === this.contextVersion) {
        await this.renderRoot.querySelector<HertzbeatKpiSummary>('hertzbeat-kpi-summary')?.refresh(refreshAccess);
      }
    } catch { if (instanceId === this.instanceId && version === this.contextVersion) { this._invalidateQueryReads('error'); this.detailReadError = '实例详情读取失败'; } }
    finally { if (version === this.contextVersion) this.isRefreshing = false; }
  }

  private async loadTabData(refreshAccess = true) {
    if (!this.instanceId || this.instance?.lifecycle_state === 'deleted') return;
    try {
      switch (this.activeTab) {
        case "metrics":
        case "logs":
          break;
        case "performance": {
          await this._loadQueryData(this.performanceSection, refreshAccess);
          break;
        }
        case "topsql":
        case "sessions": {
          await this._loadQueryData(this.activeTab, refreshAccess);
          break;
        }
        case "storage":
        case "capacity": {
          await this.loadCapacity(refreshAccess);
          break;
        }
        case "diagnosis": {
          if (this.diagnosisSection === 'diagnosis') {
            this.loadDiagnosisHistory(refreshAccess);
          }
          break;
        }
      }
    } catch {/* ignore tab data errors */}
  }

  private _setPerformanceSection(section: 'topsql' | 'sessions') {
    if (this.performanceSection !== section) {
      this.performanceSection = section;
      this.writeSectionUrl(section);
    }
    void this.loadTabData();
  }
  private _setStorageSection(section: 'capacity') {
    this.storageSection = section;
    this.writeSectionUrl(section);
    void this.loadTabData();
  }
  private _setDiagnosisSection(section: 'health' | 'diagnosis') {
    this.diagnosisSection = section;
    this.writeSectionUrl(section);
    void this.loadTabData();
  }

  private _goBack() { if (returnToResourceList('instance')) return; if (returnToDashboard()) return; const u = new URL(window.location.href); u.searchParams.set("tab", "instances-db"); u.searchParams.delete("id"); window.history.pushState({}, "", u); window.dispatchEvent(new CustomEvent("slide-navigate", { detail: { tab: "instances-db" } })); }
  private _setTab(rawTab: string, fromHistory = false) {
    const tab = normalizeDetailTab(rawTab);
    if (tab === this.activeTab) {
      if (!fromHistory) void this.loadTabData();
      return;
    }
    selectDetailTab(this, this.activeTab, tab, () => {
      this.activeTab = tab;
      if (!fromHistory) {
        const section = tab === 'performance' ? this.performanceSection
          : tab === 'storage' ? this.storageSection : tab === 'diagnosis' ? this.diagnosisSection : undefined;
        this.writeSectionUrl(section);
      }
      void this.loadTabData();
    }, fromHistory);
  }
  private _toggleAutoRefresh() { this.autoRefresh = !this.autoRefresh; this.startAutoRefresh(); }
  private async _manualRefresh() { await this.refreshCurrentTab(); }
  private _resetQueryReads() {
    for (const kind of ['topsql', 'sessions'] as const) {
      this.queryRequests[kind]++;
      clearTimeout(this.queryExpiryTimers[kind]);
    }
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
        const status = res.status === 401 || res.status === 403 ? 'forbidden'
          : res.status === 404 && (failure?.code === 'SLIDE_DIAGNOSIS_CONNECTION_UNAVAILABLE'
            || ['无法获取慢查询，实例未连接', '无法获取会话，实例未连接'].includes(failure?.error)) ? 'connection-unavailable'
          : res.status === 404 ? 'unavailable'
          : failure?.error === 'SOURCE_PERMISSION_DENIED' ? 'source-forbidden'
          : failure?.error === 'SOURCE_NOT_BOUND' ? 'source-not-bound'
          : failure?.error === 'SOURCE_NOT_COLLECTED' ? 'source-not-collected'
          : failure?.error === 'SOURCE_STALE' ? 'source-stale'
          : failure?.error === 'SOURCE_UNAVAILABLE' ? 'source-unavailable' : 'error';
        this.queryReads = { ...this.queryReads, [kind]: { status, instanceId } };
        return;
      }
      const rows: unknown = await res.json();
      if (!current()) return;
      // Keep the existing array contract; null/error envelopes and malformed rows are not empty success.
      if (!Array.isArray(rows) || !rows.every(row => row && typeof row === 'object' &&
        (kind === 'topsql' ? typeof row.sql_text === 'string' : row.id != null && (row.query == null || typeof row.query === 'string')))) throw new Error('INVALID_QUERY_RESPONSE');
      if (kind === 'topsql') this.slowQueries = rows; else this.sessions = rows;
      const observedAt = Date.parse(res.headers.get('x-slide-observed-at') ?? '');
      this.queryReads = { ...this.queryReads, [kind]: { status: 'success', instanceId, readAt: Date.now(),
        observedAt: Number.isFinite(observedAt) ? observedAt : undefined, source: res.headers.get('x-slide-query-source') ?? 'unknown' } };
      this.queryExpiryTimers[kind] = setTimeout(() => this.requestUpdate(), this.QUERY_MAX_AGE);
    } catch {
      if (current()) this.queryReads = { ...this.queryReads, [kind]: { status: 'error', instanceId } };
    }
  }
  private _queryState(kind: 'topsql' | 'sessions') {
    const read = this.queryReads[kind];
    if (read.instanceId !== this.instanceId) return 'idle';
    if (read.status === 'success' && Date.now() - read.readAt! >= this.QUERY_MAX_AGE) return 'expired';
    return read.status;
  }
  private _renderQueryState(kind: 'topsql' | 'sessions') {
    const state = this._queryState(kind);
    if (state === 'success') return nothing;
    const label = kind === 'topsql' ? '慢查询' : '会话';
    const titles = { idle: `尚未读取${label}`, loading: `加载${label}数据…`, error: `${label}读取失败`, forbidden: `无权读取${label}`, unavailable: `${label}读取失败`, 'connection-unavailable': 'Slide 诊断连接未建立',
      'source-not-bound': '未关联监控任务', 'source-not-collected': '监控未采集此项',
      'source-unavailable': `${label}统计来源未就绪`, 'source-stale': `${label}采集时间已过期`, 'source-forbidden': `数据库账号无权读取${label}统计`, expired: `${label}数据已过期` };
    const descriptions = {
      idle: '尚无读取结果，无法判断是否存在记录。', loading: '正在读取，请稍候。',
      error: '请求失败或返回格式异常，请刷新重试。', forbidden: '请确认当前账号的实例访问权限。',
      unavailable: '请确认此实例仍可访问。', 'connection-unavailable': '检查 Slide 的数据库凭据和网络连接后刷新。',
      'source-unavailable': '当前没有可用的监控样本。请核对监控配置和数据库统计扩展。',
      'source-not-bound': '', 'source-not-collected': '',
      'source-stale': '请等待下一次有效采样后刷新。',
      'source-forbidden': '当前纳管数据库账号缺少统计来源的读取权限。',
      expired: '距上次成功读取已超过 1 分钟，请刷新后查看。',
    };
    return html`<app-card><div role=${state === 'error' || state === 'forbidden' || state === 'source-forbidden' ? 'alert' : 'status'}>
      <app-empty-state .title=${titles[state]} .description=${descriptions[state]}></app-empty-state>
    </div></app-card>`;
  }
  private _isMonitoringQuerySource(source: string | undefined): boolean {
    return Boolean(source?.startsWith('monitoring-'));
  }
  private _renderQueryProvenance(kind: 'topsql' | 'sessions') {
    const read = this.queryReads[kind];
    if (this._isMonitoringQuerySource(read.source)) {
      const scope = read.source === 'monitoring-oracle' || read.source === 'monitoring-dm'
        ? '当前实例'
        : '当前库';
      return html`<p class="empty-desc">
      采集时间 ${evidenceTime(read.observedAt ? new Date(read.observedAt).toISOString() : null)} ·
      ${kind === 'sessions' ? `${scope}活跃会话快照，最多 25 条` : `${scope}按语句指纹归并，按累计耗时排序`} </p>`;
    }
    const sources: Record<string, string> = { 'mysql-performance-schema': 'MySQL performance_schema', 'mysql-slow-log': 'MySQL mysql.slow_log', 'pg-stat-statements': 'PostgreSQL pg_stat_statements', 'oracle-sqlarea': 'Oracle V$SQLAREA', 'dameng-sql-history': '达梦 V$SQL_HISTORY' };
    const sessionSources: Record<string, string> = { mysql: 'MySQL PROCESSLIST', postgresql: 'PostgreSQL pg_stat_activity', oracle: 'Oracle V$SESSION', dameng: '达梦 V$SESSIONS' };
    const source = kind === 'topsql' ? sources[read.source!] : sessionSources[this.instance?.db_type ?? ''];
    return html`<p class="empty-desc">来源：${source ?? '实例查询接口（未提供具体采集来源）'} ·
      查询范围：当前数据库账号可见的原生统计（可能跨库） ·
      时间范围：${kind === 'sessions' ? '本次读取时的活跃会话快照（最多 50 条）' : '数据库当前保留的记录（统计起止时间未知，Top 10）'} ·
      读取时间：${new Date(read.readAt!).toLocaleString('zh-CN')}（非最近采集时间）</p>`;
  }

  private _createIdempotencyKey(): string {
    if (typeof globalThis.crypto?.randomUUID === "function") {
      return globalThis.crypto.randomUUID();
    }
    if (typeof globalThis.crypto?.getRandomValues === "function") {
      const bytes = new Uint8Array(16);
      globalThis.crypto.getRandomValues(bytes);
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
    return `diag-${this.instanceId ?? 0}-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
  }

  private _investigationWorkbenchHref(investigationId: string): string {
    const pathname = location.pathname.replace(/\/$/, "");
    const basePath = pathname.endsWith("/instance-detail")
      ? pathname.slice(0, -"/instance-detail".length)
      : "";
    return `${basePath}/workbench?investigation=${encodeURIComponent(investigationId)}`;
  }

  // ---- Diagnosis (routed to formal Investigations) ----
  private async _startDiagnosis() {
    if (!this.instanceId || this.diagnosisSubmitting) return;
    const instanceId = this.instanceId;
    const version = this.contextVersion;
    const current = () => version === this.contextVersion && instanceId === this.instanceId;
    this.diagnosisSubmitting = true;
    this.diagnosisStartError = "";
    const idempotencyKey = this._pendingDiagnosisKey?.instanceId === instanceId
      ? this._pendingDiagnosisKey.key
      : this._createIdempotencyKey();
    this._pendingDiagnosisKey = { instanceId, key: idempotencyKey };
    try {
      const label = this.instance?.name || `实例 #${instanceId}`;
      const res = await authFetch("/api/investigations", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey,
        },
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
        // Definite client rejection (4xx except 408/429) creates no side effect -> rotate key on next attempt;
        // 5xx / 408 / 429 outcomes are unknown -> retain the exact Idempotency-Key for safe retry!
        if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
          this._pendingDiagnosisKey = null;
        }
        const code = typeof data?.error === "string" && data.error.trim() ? data.error.trim() : `HTTP_${res.status}`;
        const detail = typeof data?.detail === "string" && data.detail.trim() ? data.detail.trim() : undefined;
        const message = typeof data?.message === "string" && data.message.trim()
          ? data.message.trim()
          : investigationErrorText(new InvestigationApiError(res.status, code, detail));
        throw new Error(message);
      }
      const rawId = data?.id ?? data?.investigationId ?? data?.investigation?.id;
      const investigationId = typeof rawId === "string" ? rawId.trim() : "";
      if (!investigationId) {
        throw new Error("发起正式调查失败：未返回调查标识");
      }
      this._pendingDiagnosisKey = null;
      const targetHref = this._investigationWorkbenchHref(investigationId);
      window.history.pushState({}, "", targetHref);
      window.dispatchEvent(new PopStateEvent("popstate"));
    } catch (err: unknown) {
      if (!current()) return;
      const message = err instanceof Error && err.message ? err.message : "发起正式调查失败，请稍后重试";
      this.diagnosisStartError = message;
      showToast(message, "error");
    } finally {
      if (current()) this.diagnosisSubmitting = false;
    }
  }
  private async _checkDiagnosisStatus(analysisId = this.diagnosisTaskId) {
    if (!analysisId || this.diagnosisChecking) return;
    const version = this.contextVersion;
    this.diagnosisChecking = true;
    this.diagnosisError = null;
    try {
      const res = await authFetch(`/api/ai/analysis/status/${analysisId}`);
      if (!res.ok) throw new Error(`查询任务状态失败（HTTP ${res.status}）`);
      const data = await res.json();
      if (version !== this.contextVersion) return;
      if (!data?.ok || !data?.record) throw new Error("未查询到原任务记录，请稍后重试");
      const record = data.record;
      this.activeDiagnosisRecord = record;
      if (record.status === "completed") {
        this.diagnosisStatus = "completed";
        this.diagnosisResult = record;
        this.diagnosisExecutionTrace = record.execution_trace || null;
        this._stopDiagnosisPolling();
        this.loadDiagnosisHistory();
      } else if (record.status === "running") {
        this.diagnosisStatus = "running";
        this.diagnosisExecutionTrace = record.execution_trace || null;
        this._startDiagnosisPolling(analysisId);
      } else if (record.status === "unknown") {
        this.diagnosisStatus = "unknown";
        this.diagnosisResult = record;
        this.diagnosisError = null;
        this._stopDiagnosisPolling();
        this.loadDiagnosisHistory();
      } else if (record.status === "failed") {
        this.diagnosisStatus = "failed";
        this.diagnosisError = record.error_message || "诊断失败";
        this._stopDiagnosisPolling();
      }
    } catch (err: any) {
      if (version !== this.contextVersion) return;
      this.diagnosisError = err?.message || "暂无法读取原任务状态，请稍后重试";
    } finally {
      if (version === this.contextVersion) {
        this.diagnosisChecking = false;
        this.requestUpdate();
      }
    }
  }
  private _startDiagnosisPolling(analysisId: number) {
    const version = this.contextVersion;
    this._stopDiagnosisPolling(); this.diagnosisPollingStart = Date.now();
    this.diagnosisTaskId = analysisId;
    this.diagnosisPollTimer = setInterval(async () => {
      try {
        if (Date.now() - this.diagnosisPollingStart > 3 * 60 * 1000) {
          this._stopDiagnosisPolling();
          this.diagnosisStatus = "pending_confirmation";
          this.diagnosisError = null;
          this.activeDiagnosisRecord = { ...(this.activeDiagnosisRecord ?? {}), id: analysisId, status: "running" };
          this.requestUpdate();
          return;
        }
        const res = await authFetch(`/api/ai/analysis/status/${analysisId}`);
        if (!res.ok) return;
        const data = await res.json();
        if (version !== this.contextVersion || !data.ok || !data.record) return;
        const record = data.record;
        this.activeDiagnosisRecord = record;
        if (record.status === "completed") {
          this.diagnosisStatus = "completed";
          this.diagnosisResult = record;
          this.diagnosisExecutionTrace = record.execution_trace || null;
          this._stopDiagnosisPolling(); this.loadDiagnosisHistory();
        } else if (record.status === "running") {
          // Update execution trace during running for live progress display
          this.diagnosisExecutionTrace = record.execution_trace || null;
          this.requestUpdate();
        } else if (record.status === "unknown") {
          this.diagnosisStatus = 'unknown'; this.diagnosisResult = record; this.diagnosisError = null;
          this._stopDiagnosisPolling(); this.loadDiagnosisHistory();
        } else if (record.status === "failed") { this.diagnosisStatus = "failed"; this.diagnosisError = record.error_message || "诊断失败"; this._stopDiagnosisPolling(); }
        this.requestUpdate();
      } catch { /* ignore */ }
    }, 2000);
  }
  private _stopDiagnosisPolling() { if (this.diagnosisPollTimer) { clearInterval(this.diagnosisPollTimer); this.diagnosisPollTimer = null; } }
  private async loadLogAvailability() {
    const id = this.instanceId;
    if (!id || !hasListPermission('log:view')) return;
    const request = ++this.logAvailabilityRequest;
    const current = () => request === this.logAvailabilityRequest && id === this.instanceId;
    try {
      const res = await authFetch(`/api/logs/availability?instanceId=${id}`, { signal: AbortSignal.timeout(7_000) });
      if (!current()) return;
      if (res.status === 401 || res.status === 403) {
        this.logAvailability = undefined;
        this.logAvailabilityError = 'forbidden';
        return;
      }
      if (!res.ok) throw new Error();
      const data = await res.json();
      if (!current()) return;
      if (typeof data?.hasHistory !== 'boolean' || ![null, 'mysql_error', 'pg_log'].includes(data.source)
        || !Object.hasOwn(logSourceMessages, data.sourceStatus)) throw new Error();
      this.logAvailability = data;
      this.logAvailabilityError = '';
    } catch {
      if (current()) {
        this.logAvailability = undefined;
        this.logAvailabilityError = 'read-failed';
      }
    }
  }

  private get logTabLabel() {
    if (!hasListPermission('log:view')) return '';
    const availability = this.logAvailability;
    if (!availability || (availability.sourceStatus !== 'available' && !availability.hasHistory)) return '';
    if (availability.source === 'mysql_error') return '错误日志';
    if (availability.source === 'pg_log') return '数据库异常信号';
    return '日志历史';
  }

  private _renderLogs() {
    if (!hasListPermission('log:view') || this.logAvailabilityError === 'forbidden') {
      return html`<app-card><app-empty-state title="无权查看该实例的日志或异常信号"></app-empty-state></app-card>`;
    }
    const availability = this.logAvailability;
    const notice = this.logAvailabilityError === 'read-failed' ? '无法读取日志来源状态。'
      : availability?.sourceStatus === 'available' && availability.source === 'mysql_error' ? '采集来源为 MySQL performance_schema.error_log。'
      : availability?.sourceStatus === 'available' && availability.source === 'pg_log' ? '采集来源为 pg_stat_database 统计变化。'
      : availability ? logSourceMessages[availability.sourceStatus] : '';
    if (this.logTabLabel || this.logAvailabilityError) {
      return html`<database-log-tab .instanceId=${this.instanceId}
        .heading=${this.logTabLabel || '日志历史'} .sourceNotice=${notice}></database-log-tab>`;
    }
    return html`<app-card><p role="status">${notice || '正在确认日志来源和历史记录…'}</p>
      ${notice ? html`<button class="btn btn-refresh" @click=${() => this.loadLogAvailability()}>刷新日志来源</button>` : nothing}
    </app-card>`;
  }

  private async loadCapacity(refreshAccess = true) {
    if (!this.instanceId) return;
    const request = ++this.capacityRequest, version = this.contextVersion, instanceId = this.instanceId;
    const current = () => request === this.capacityRequest && version === this.contextVersion && instanceId === this.instanceId;
    this.capacity = null;
    this.capacityError = ''; this.capacityLoading = true;
    try {
      const response = await authFetch(`/api/database/instances/${instanceId}/capacity`, { refreshAccess });
      if (!response.ok) {
        const failure = await response.json().catch(() => null);
        if (!current()) return;
        const code = failure?.code ?? failure?.error;
        this.capacityError = code === 'SLIDE_DIAGNOSIS_CONNECTION_UNAVAILABLE' ? 'Slide 诊断连接未建立'
          : code === 'SOURCE_PERMISSION_DENIED' ? '数据库账号无权读取容量明细'
          : code === 'SOURCE_NOT_BOUND' ? '未关联监控任务'
          : code === 'SOURCE_NOT_COLLECTED' ? '监控未采集容量'
          : code === 'SOURCE_STALE' ? '容量样本已过期'
          : code === 'SOURCE_UNAVAILABLE' ? '数据库容量统计来源未就绪'
          : [401, 403].includes(response.status) ? '无权读取容量明细'
          : `容量读取失败（HTTP ${response.status}）`;
        return;
      }
      const data = await response.json();
      if (current()) this.capacity = data;
    } catch (error) {
      if (current()) this.capacityError = error instanceof Error && error.message.startsWith('容量读取失败') ? error.message : '容量读取失败，请检查网络或服务状态。';
    } finally {
      if (current()) this.capacityLoading = false;
    }
  }
  private async loadDiagnosisHistory(refreshAccess = true) {
    if (!this.instanceId) return;
    const request = ++this.diagnosisHistoryRequest, version = this.contextVersion, instanceId = this.instanceId;
    const current = () => request === this.diagnosisHistoryRequest && version === this.contextVersion && instanceId === this.instanceId;
    this.diagnosisHistoryLoading = true; this.diagnosisHistoryError = ''; this.diagnosisHistory = [];
    try {
      const response = await authFetch(`/api/ai/analysis/history?instance_id=${instanceId}&analysis_type=fault_diagnosis&limit=10`, { refreshAccess });
      if (!response.ok) throw new Error(`诊断历史读取失败（HTTP ${response.status}）`);
      const data = await response.json();
      if (current()) this.diagnosisHistory = data.records || [];
    } catch (error) {
      if (current()) this.diagnosisHistoryError = error instanceof Error && error.message.startsWith('诊断历史读取失败') ? error.message : '诊断历史读取失败，请检查网络或服务状态。';
    } finally { if (current()) this.diagnosisHistoryLoading = false; }
  }
  private _formatDiagnosisTime(dateStr: string): string {
    const diffMs = Date.now() - new Date(dateStr).getTime();
    const s = Math.floor(diffMs / 1000); if (s < 60) return "刚刚";
    const m = Math.floor(s / 60); if (m < 60) return `${m} 分钟前`;
    const h = Math.floor(m / 60); if (h < 24) return `${h} 小时前`;
    const d = Math.floor(h / 24); return d < 7 ? `${d} 天前` : new Date(dateStr).toLocaleDateString("zh-CN");
  }
  private _closeDiagnosisModal() { this.showDiagnosisModal = false; this.activeDiagnosisRecord = null; }
  private _continueInChat(e: CustomEvent) {
    const { analysisId, diagnosisSummary } = e.detail || {};
    const diagnosisText = typeof diagnosisSummary === 'string' ? diagnosisSummary : '';
    if (analysisId && diagnosisText) {
      // Store pending message for chat page to pick up
      (window as any).__pendingChatMessage = {
        text: `我有关于实例 ${this.instance?.name || `#${this.instanceId}`} 的 AI 诊断结果，想深入分析。\n\n诊断详情：\n${diagnosisText}`,
      };
    }
    window.dispatchEvent(new CustomEvent('slide-navigate', {
      detail: { tab: 'chat' },
    }));
  }
  private _formatTimeAgo(date: Date | null): string {
    return date ? date.toLocaleString('zh-CN') : '尚未成功读取';
  }

  // ---- Render ----
  override render() {
    if (this.loading && !this.instance) return html`<div class="loading loading-pulse">加载中...</div>`;
    if (this.error) return html`<div class="empty"><div class="empty-state"><div class="empty-title">加载失败</div><button class="btn btn-refresh" @click=${this.loadData}>重试</button><button class="btn" @click=${this._goBack}>返回列表</button><div class="empty-desc">${this.error}</div></div></div>`;
    if (!this.instance) return html`<div class="empty"><div class="empty-state"><div class="empty-title">实例不存在</div></div></div>`;
    if (this.instance.lifecycle_state === 'deleted') {
      const viewingHistory = normalizeDetailTab(this.activeTab) === 'metrics';
      return html`<div class="page">
        <div class="header"><div class="header-left">
          <button class="btn" @click=${this._goBack}>${icons['chevron-left']} 返回列表</button>
          <h1 class="instance-title">${this.instance.name}</h1>
          <app-badge variant="muted">实例已删除</app-badge>
        </div></div>
        <app-card>
          ${this.instance.removed_at ? html`<p>删除时间 ${evidenceTime(this.instance.removed_at)}</p>` : nothing}
          ${viewingHistory ? nothing : html`<button class="btn" @click=${() => this._setTab('metrics')}>查看历史指标</button>`}
          ${this.logAvailability?.hasHistory && this.activeTab !== 'logs' ? html`<button class="btn" @click=${() => this._setTab('logs')}>查看日志历史</button>` : nothing}
        </app-card>
        ${viewingHistory ? this._renderNativeMetrics() : this.activeTab === 'logs' ? this._renderLogs() : nothing}
      </div>`;
    }

    const supportsViewer = this.instance.lifecycle_state !== 'deleting';
    const activeTab = normalizeDetailTab(this.activeTab);
    const tabs = [
      { key: 'metrics', label: '监控数据' },
      ...instanceDetailTabs.slice(1).map(key => ({ key, label: key === 'logs' ? this.logTabLabel : instanceDetailTabLabels[key] })).filter(tab => tab.label),
    ];
    const monitor = monitoringPresentation(this.monitoring);
    const monitorLabel = monitor.label;
    const metaParts = [
      this.instance.db_type,
      `${this.instance.host}:${this.instance.port}`,
      this.instance.db_version ? `版本 ${this.instance.db_version}` : '',
      monitor.sampleAt ? `最近有效样本 ${evidenceTime(monitor.sampleAt)}${monitor.sampleState === 'stale' ? ' · 已过期' : ''}` : '',
    ].filter(Boolean);
    return html`
      <div class="page">
        <div class="rd-header">
          <div class="rd-header__top">
            <div class="rd-header__identity">
              <button class="rd-back-btn" type="button" @click=${this._goBack} title="返回列表" aria-label="返回列表">${icons['chevron-left']}</button>
              <div class="rd-title-block">
                <div class="rd-title-row">
                  <h1 class="rd-title">${this.instance.name}</h1>
                  <app-badge title=${monitor.reason} variant=${monitor.variant}>${monitorLabel}</app-badge>
                </div>
                <div class="rd-meta">${metaParts.join(' · ')}</div>
              </div>
            </div>
            <div class="rd-actions">
              ${this.detailReadError ? html`<span class="rd-status-note" role="alert">${this.detailReadError}</span>` : nothing}
              ${this.diagnosisStartError ? html`<span class="rd-status-note" role="alert">${this.diagnosisStartError}</span>` : nothing}
              <button type="button" class="btn" aria-busy=${String(this.diagnosisSubmitting)} ?disabled=${this.diagnosisSubmitting}
                @click=${() => void this._startDiagnosis()}>
                ${this.diagnosisSubmitting ? html`${icons['loader']} 发起诊断中...` : html`${icons['activity']} 一键诊断`}
              </button>
              <button aria-busy=${String(this.isRefreshing)} title=${`详情读取时间：${this._formatTimeAgo(this.lastUpdated)}`} class="btn btn-refresh" @click=${this._manualRefresh} ?disabled=${this.isRefreshing}>刷新</button>
            </div>
          </div>

          <div class="rd-tabs-bar">
            <div class="rd-tabs" @keydown=${detailTabKeydown} role="tablist" aria-label="资源详情页签">
              ${repeat(tabs, tab => tab.key, t => html`
                <button role="tab" aria-selected=${String(activeTab === t.key)} class="rd-tab ${activeTab === t.key ? "active" : ""}" @click=${() => { if (t.key !== activeTab || t.key === this.activeTab) this._setTab(t.key); }}>
                  ${t.label}
                </button>
              `)}
            </div>
            <resource-investigation-links .monitoringEvents=${true} resourceType="instance" .resourceId=${this.instanceId}></resource-investigation-links>
          </div>
        </div>

        ${supportsViewer ? html`<hertzbeat-kpi-summary .resourceKind=${'instance'} .resourceId=${this.instanceId}
          .active=${activeTab === 'metrics'}
          .hertzbeat=${this.instance.hertzbeat ?? null}
          .canManage=${hasListPermission('instance:update')}
          .note=${mysqlVersionNotice(this.instance.db_type, this.instance.db_version)}
          @hertzbeat-binding=${(event: CustomEvent<boolean>) => { this.hertzbeatBound = event.detail; }}
          @hertzbeat-updated=${(event: Event) => { event.preventDefault(); void this.refreshCurrentTab(true); }}></hertzbeat-kpi-summary>`
          : activeTab === 'metrics' ? this._renderNativeMetrics() : nothing}
        ${this._renderTabContent()}

        <instance-diagnosis-modal
          .instanceId=${this.instanceId}
          .instanceName=${this.instance?.name || null}
          .open=${this.showDiagnosisModal}
          .diagnosis=${this.diagnosisResult}
          .diagnosisRecord=${this.activeDiagnosisRecord}
          .executionTrace=${this.diagnosisExecutionTrace}
          .loading=${this.diagnosisStatus === "running"}
          .pendingConfirmation=${this.diagnosisStatus === "pending_confirmation"}
          .checkingStatus=${this.diagnosisChecking}
          .taskId=${this.diagnosisTaskId}
          .error=${this.diagnosisError}
          @close=${this._closeDiagnosisModal}
          @request-diagnosis=${() => { this._closeDiagnosisModal(); void this._startDiagnosis(); }}
          @check-diagnosis-status=${() => void this._checkDiagnosisStatus()}
          @continue-in-chat=${this._continueInChat}
        ></instance-diagnosis-modal>
      </div>`;
  }

  private _renderDiagnosisHistory() {
    if (this.diagnosisHistoryLoading) return html`<app-card style="margin-bottom:var(--space-lg);"><span slot="header">AI 诊断历史</span><div style="display:flex;align-items:center;justify-content:center;gap:10px;padding:24px;color:var(--muted);"><div class="spinner"></div><span>加载中...</span></div></app-card>`;

    if (this.diagnosisHistoryError) return html`<app-card style="margin-bottom:var(--space-lg);"><span slot="header">AI 诊断历史</span><div role="alert"><p>${this.diagnosisHistoryError}</p><button class="btn btn-refresh" @click=${() => this.loadDiagnosisHistory()}>重试诊断历史</button></div></app-card>`;
    if (this.diagnosisHistory.length === 0 && this.diagnosisStatus !== "running") return nothing;

    return html`
      <app-card style="margin-bottom:var(--space-lg);">
        <span slot="header">AI 诊断历史 <span style="font-size:var(--text-xs);color:var(--muted);">最近 ${this.diagnosisHistory.length} 条</span></span>
        <div class="diagnosis-history-list">
          ${this.diagnosisHistory.map((r: any) => {
            const statusStyle = r.status === "completed" ? { cls: "ok", label: "已完成" } : r.status === "failed" ? { cls: "danger", label: "分析失败" } : r.status === "unknown" ? { cls: "danger", label: "结果未知" } : { cls: "info", label: "进行中" };
            const raw = typeof r.result === 'string' ? r.result : "";
            const summary = raw.replace(/^#+\s*/gm, "").trim().substring(0, 80);
            return html`<div class="diagnosis-history-item" @click=${() => { this.activeDiagnosisRecord = r; this.diagnosisResult = r; this.diagnosisStatus = r.status; this.diagnosisError = r.status === "unknown" ? null : r.error_message || null; this.diagnosisExecutionTrace = r.execution_trace || null; this.showDiagnosisModal = true; }}>
              <app-badge variant=${statusStyle.cls} style="font-size:var(--text-xs);padding:2px 8px;flex-shrink:0;">${statusStyle.label}</app-badge>
              <span class="diagnosis-time">${this._formatDiagnosisTime(r.updated_at || r.created_at)}</span>
              <span class="diagnosis-summary-text" title="${summary}">${summary}${raw.length > 80 ? "..." : ""}</span>
              ${icons['chevron-right']}
            </div>`;
          })}
        </div>
      </app-card>`;
  }

  private _renderNativeMetrics() {
    return html`<app-card>
      <app-empty-state title="未关联监控" description="关联监控任务后可查看实时数据和历史趋势。"></app-empty-state>
    </app-card>`;
  }

  private _renderTabContent() {
    switch (this.activeTab) {
      case "performance":
        return html`
          <div class="subtabs" role="group" aria-label="SQL 与会话分段">
            ${performanceSections.map(sec => html`
              <button type="button" class=${this.performanceSection === sec.key ? 'btn-primary btn-sm' : 'btn btn-sm'} aria-pressed=${String(this.performanceSection === sec.key)} @click=${() => this._setPerformanceSection(sec.key)}>
                ${sec.label}
                ${sec.key === 'topsql' && this._queryState('topsql') === 'success' && this.slowQueries.length > 0 ? html`<span class="subtab-badge">${this.slowQueries.length}</span>` : nothing}
                ${sec.key === 'sessions' && this._queryState('sessions') === 'success' && this.sessions.length > 0 ? html`<span class="subtab-badge">${this.sessions.length}</span>` : nothing}
              </button>
            `)}
          </div>
          ${this.performanceSection === 'topsql' ? this._renderTopSQL() : this._renderSessions()}
        `;
      case "storage":
        return html`
          <div class="subtabs" role="group" aria-label="结构与容量明细分段">
            ${storageSections.map(sec => html`
              <button type="button" class=${this.storageSection === sec.key ? 'btn-primary btn-sm' : 'btn btn-sm'} aria-pressed=${String(this.storageSection === sec.key)} @click=${() => this._setStorageSection(sec.key)}>
                ${sec.label}
              </button>
            `)}
          </div>
          ${this._renderCapacity()}
        `;
      case "logs":
        return this._renderLogs();
      case "diagnosis":
        return html`
          <div class="subtabs" role="group" aria-label="诊断与评分分段">
            ${diagnosisSections.map(sec => html`
              <button type="button" class=${this.diagnosisSection === sec.key ? 'btn-primary btn-sm' : 'btn btn-sm'} aria-pressed=${String(this.diagnosisSection === sec.key)} @click=${() => this._setDiagnosisSection(sec.key)}>
                ${sec.label}
              </button>
            `)}
          </div>
          ${this.diagnosisSection === 'health'
            ? html`<health-score-tab .instanceId=${this.instanceId}></health-score-tab>`
            : this._renderDiagnosisHistory()}
        `;
      default: return nothing;
    }
  }
  private _renderTopSQL() {
    if (this._queryState('topsql') !== 'success') return this._renderQueryState('topsql');
    if (this._isMonitoringQuerySource(this.queryReads.topsql.source)) return html`<app-card>
      <span slot="header">高耗时 SQL 排行</span>
      ${this._renderQueryProvenance('topsql')}
      ${this.slowQueries.length ? html`<div class="table-container"><table class="table"><thead><tr>
        <th>语句指纹</th><th>累计耗时</th><th>平均耗时</th><th>调用次数</th>
      </tr></thead><tbody>${this.slowQueries.map(row => html`<tr>
        <td><code style="overflow-wrap:anywhere;">${row.id}</code></td><td>${row.total_time_ms?.toFixed(2)} ms</td>
        <td>${row.avg_time_ms.toFixed(2)} ms</td><td>${row.execution_count.toLocaleString()}</td>
      </tr>`)}</tbody></table></div>` : html`<app-empty-state title="此次采样无语句统计"></app-empty-state>`}
    </app-card>`;
    if (this.slowQueries.length === 0) return html`<app-card><app-empty-state title="本次查询未返回慢查询记录" description="空结果不能确认采集是否完整，也不能据此判断数据库健康。"></app-empty-state>${this._renderQueryProvenance('topsql')}</app-card>`;
    return html`
      <app-card>
        <span slot="header">慢查询列表（Top ${this.slowQueries.length}）</span>
        ${this._renderQueryProvenance('topsql')}
        <div class="table-container">
          <table class="table">
            <thead><tr><th>SQL 语句</th><th style="width:100px;text-align:center;">平均耗时</th><th style="width:100px;text-align:center;">最大耗时</th><th style="width:90px;text-align:center;">执行次数</th><th style="width:140px;text-align:center;">最后出现</th></tr></thead>
            <tbody>${this.slowQueries.map(q => html`<tr>
              <td><div class="sql-code" title="${q.sql_text}">${q.sql_text.substring(0, 80)}${q.sql_text.length > 80 ? "..." : ""}</div></td>
              <td style="text-align:center;"><span style="color:${Number(q.avg_time_ms) > 1000 ? 'var(--danger)' : Number(q.avg_time_ms) > 100 ? 'var(--warn)' : 'var(--ok)'};font-weight:600;">${Number(q.avg_time_ms).toFixed(2)} ms</span></td>
              <td style="text-align:center;">${q.max_time_ms == null ? '未知' : `${Number(q.max_time_ms).toFixed(2)} ms`}</td>
              <td style="text-align:center;">${Number(q.execution_count).toLocaleString()}</td>
              <td style="text-align:center;">${evidenceTime(q.last_seen)}</td>
            </tr>`)}</tbody>
          </table>
        </div>
      </app-card>`;
  }

  private _renderSessions() {
    if (this._queryState('sessions') !== 'success') return this._renderQueryState('sessions');
    if (this._isMonitoringQuerySource(this.queryReads.sessions.source)) return html`<app-card>
      <span slot="header">活跃会话快照</span>
      ${this._renderQueryProvenance('sessions')}
      ${this.sessions.length ? html`<div class="table-container"><table class="table"><thead><tr>
        <th>会话 ID</th><th>数据库</th><th>状态</th><th>等待类型</th><th>${this.instance?.db_type === 'mysql' ? '当前状态时长' : '持续时间'}</th>
      </tr></thead><tbody>${this.sessions.map(row => html`<tr>
        <td>${row.id}</td><td>${row.database || '—'}</td><td>${row.state === 'active' ? '活跃' : row.state}</td>
        <td>${row.wait_kind || '—'}</td><td>${row.time_seconds} s</td>
      </tr>`)}</tbody></table></div>` : html`<app-empty-state title="此次采样无活跃会话"></app-empty-state>`}
    </app-card>`;
    if (this.sessions.length === 0) return html`<app-card><app-empty-state title="本次查询未返回活跃会话" description="仅表示本次快照未返回会话，不代表数据库健康。"></app-empty-state>${this._renderQueryProvenance('sessions')}</app-card>`;
    return html`
      <app-card>
        <span slot="header">活跃会话 (${this.sessions.length})</span>
        ${this._renderQueryProvenance('sessions')}
        <div class="table-container">
          <table class="table">
            <thead><tr><th style="width:70px;text-align:center;">ID</th><th>用户</th><th>来源</th><th>数据库</th><th style="width:90px;text-align:center;">命令</th><th style="width:80px;text-align:center;">时间</th><th>当前查询</th></tr></thead>
            <tbody>${this.sessions.map(s => html`<tr>
              <td style="text-align:center;">${s.id}</td><td>${s.user}</td><td>${s.host}</td><td style="text-align:center;">${s.database || "—"}</td>
              <td style="text-align:center;"><span style="padding:2px 8px;background:var(--bg-muted);border-radius:var(--radius-sm);font-size:var(--text-xs);">${s.command}</span></td>
              <td style="text-align:center;"><span style="color:${s.time_seconds > 60 ? 'var(--danger)' : s.time_seconds > 10 ? 'var(--warn)' : 'var(--ok)'};font-weight:600;">${s.time_seconds}s</span></td>
              <td><div class="sql-code" title="${s.query||""}">${s.query ? (s.query.substring(0, 40) + (s.query.length > 40 ? "..." : "")) : "—"}</div></td>
            </tr>`)}</tbody>
          </table>
        </div>
      </app-card>`;
  }

  private _renderCapacity() {
    if (this.capacityLoading) return html`<app-card><div role="status">容量加载中...</div></app-card>`;
    const errors = this.capacityError
      ? html`<app-card><div role="alert"><p>${this.capacityError}</p><button class="btn btn-refresh" @click=${() => this.loadCapacity()}>重试容量读取</button></div></app-card>`
      : nothing;
    const capacityHistory = this.hertzbeatBound
      ? html`<p class="overview-note" role="status">旧版 Slide 容量历史采样已随 HertzBeat 监控切换退役，历史容量趋势请在「监控数据」页签跳转 HertzBeat 查看。 <button type="button" class="btn btn-sm" @click=${() => this._setTab('metrics')}>查看监控数据</button></p>`
      : html`<p class="overview-note" role="status">旧版 Slide 容量历史采样已随 HertzBeat 监控切换退役；关联 HertzBeat 监控任务后可在「监控数据」页签跳转查看历史容量趋势。</p>`;
    if (!this.capacity) return html`${errors}${capacityHistory}${this.capacityError ? nothing : html`<app-card><app-empty-state title="暂无容量数据" description="容量接口未返回数据"></app-empty-state></app-card>`}`;
    const cap = this.capacity;
    return html`
      ${errors}
      ${capacityHistory}
      <app-card>
        <span slot="header">${typeof cap.total_size_gb === 'number' ? `容量读取结果：${cap.total_size_gb.toFixed(2)} GiB` : '容量总量未知'}</span>
        <p class="overview-note">来源：${cap.source || '数据库容量接口（来源未提供）'} · 观测：${evidenceTime(cap.observed_at)} · ${evidenceTimeState(cap.observed_at)}<br>范围：${cap.scope || '接口未提供范围'}。</p>
        ${typeof cap.total_size_gb !== 'number' ? html`<p role="status">当前配置的容量来源未返回有效总量，请检查数据源与视图权限。</p>` : nothing}
        ${cap.details_unavailable ? html`<p role="status">监控未采集表结构、索引或对象容量明细。</p>` : nothing}
        ${cap.databases && cap.databases.length > 0 ? html`<h4 style="font-size:var(--text-md);color:var(--text-strong);margin:0 0 16px 0;">数据库</h4><div class="capacity-list">${cap.databases.map(db => html`<div class="capacity-item"><div class="capacity-icon">${icons['database']}</div><div class="capacity-info"><div class="capacity-name">${db.name}</div><div class="capacity-meta">${db.size_gb.toFixed(2)} GiB${db.table_count !== undefined ? ` · ${db.table_count} 张表` : ""}</div></div></div>`)}</div>` : ""}
        ${cap.tablespaces && cap.tablespaces.length > 0 ? html`<h4 style="font-size:var(--text-md);color:var(--text-strong);margin:24px 0 16px 0;">表空间</h4><div class="capacity-list">${cap.tablespaces.map(ts => html`<div class="capacity-item"><div class="capacity-icon">${icons['package']}</div><div class="capacity-info"><div class="capacity-name">${ts.name}</div><div class="capacity-meta">${ts.size_gb.toFixed(2)} GiB / ${typeof ts.max_size_gb === "number" ? `${ts.max_size_gb.toFixed(2)} GiB` : "上限未知"}</div></div>${ts.usage_percent !== undefined ? html`<div class="capacity-bar-wrap"><div class="capacity-percent" style="color:${ts.usage_percent > 90 ? 'var(--danger)' : ts.usage_percent > 70 ? 'var(--warn)' : 'var(--ok)'}">${ts.usage_percent.toFixed(1)}%</div><div class="progress-bar"><div class="progress-fill ${ts.usage_percent > 90 ? 'danger' : ts.usage_percent > 70 ? 'warn' : 'ok'}" style="width:${ts.usage_percent}%"></div></div></div>` : ""}</div>`)}</div>` : ""}
        ${cap.top_tables.length ? html`<h4 style="font-size:var(--text-md);color:var(--text-strong);margin:24px 0 16px 0;">最大对象（Top ${cap.top_tables.length}）</h4><div class="capacity-list">${cap.top_tables.map(t => html`<div class="capacity-item"><div class="capacity-icon">${icons['file-text']}</div><div class="capacity-info"><div class="capacity-name">${t.db_name ? `${t.db_name}.${t.name}` : t.name}</div><div class="capacity-meta">${t.size_gb.toFixed(2)} GiB${t.type ? ` · ${t.type}` : ""}${t.row_count !== undefined ? ` · ${t.row_count.toLocaleString()} 行` : ""}</div></div></div>`)}</div>` : nothing}
      </app-card>`;
  }
}

if (!customElements.get("instance-detail-page")) {
  customElements.define("instance-detail-page", InstanceDetailPage);
}
