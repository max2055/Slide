import '../components/notification-deliveries.js';
import '../components/alert-dependencies.js';
import '../components/maintenance-windows.js';
import { alertLevelLabel, alertLevelVariant, alertLevelOptions } from '../alert-levels.js';
import { sharedFieldStyles } from "../../styles/shared-field-styles.ts";
import { LitElement, html, css, nothing } from "lit";
import { sharedBtnStyles } from "../../styles/shared-btn-styles.ts";
import { customElement, property, state } from "lit/decorators.js";
import { icons } from "../../../icons.js";
import { apiClient, authFetch, SESSION_EXPIRED_EVENT } from "../../../api/index.js";
import { showToast } from "../components/app-toast-container.js";
import "./../components/alert-list.js";
import "./../components/alert-detail-modal.js";
import "./../components/alert-rule-editor.js";
import "./../components/alert-analysis-viewer.js";
import "./../components/app-card.js";
import "./../components/app-dialog.js";
import "./../components/app-empty-state.js";
import "./../components/app-form-field.js";

interface Alert {
  id: number;
  template_event_id?: number | null;
  related_event_id?: number | null;
  instance_id: number;
  instance_name?: string;
  alert_type: string;
  severity: string;
  title: string;
  message: string;
  metric_name?: string | null;
  metric_value?: string | null;
  threshold_value?: string | null;
  status: 'unread' | 'read' | 'acknowledged' | 'resolved' | 'closed';
  acknowledged: boolean;
  acknowledged_by?: string;
  acknowledged_at?: string;
  resolved_at?: string;
  resolved_by?: string;
  created_at: string;
  server_id?: number;
  server_name?: string;
  target_type?: string;
  network_device_id?: number | null;
  network_device_name?: string;
}

interface AlertRule {
  id: number;
  name: string;
  description?: string;
  metric_name: string;
  operator: string;
  threshold: number;
  duration_seconds: number;
  severity: string;
  threshold_type: 'static' | 'dynamic';
  threshold_template?: { warning?: number | null; error?: number | null; critical?: number | null } | null;
  dynamic_config?: any;
  silence_minutes: number;
  db_types?: string[] | null;
  instance_ids?: number[] | null;
  target_type?: string;
  server_id?: number | null;
  enabled: boolean;
  notification_channels?: any;
  created_by?: number;
  created_at: string;
  updated_at: string;
  instance_id?: number;
  from_level?: string;
  to_level?: string;
  trigger_condition?: string;
  trigger_value?: string;
  start_time?: string;
  end_time?: string;
  _days?: string | number[];
  duration_minutes?: number;
}

interface NotificationDeadLetter {
  id: string;
  type: string;
  payload: { alertId?: number; reportId?: number; channelId?: number };
  restricted?: boolean;
  replayable?: boolean;
  restriction_reason?: string;
  attempts: number;
  lastError: string | null;
  createdAt: string;
}

@customElement("alerts-page")
export class AlertsPage extends LitElement {
  @property() mode: "active" | "rules" | "notifications" | "detail" = "active";
  @property({ attribute: false }) monitoringCutover = false;
  @property({ attribute: false }) canReplayNotification = false;
  @property({ attribute: false }) recordId = 0;
  @property({ attribute: false }) eventCenterList?: 'active' | 'recovered';
  @property({ attribute: false }) listHref = '/events?view=active';
  @state() private recordError = '';
  static styles = [sharedFieldStyles, sharedBtnStyles, css`
    :host {
      display: block;
      animation: fade-in 0.25s var(--ease-out);
    }

    @keyframes fade-in {
      from { opacity: 0; transform: translateY(8px); }
      to { opacity: 1; transform: translateY(0); }
    }

    .page {
      padding: 0;
    }

    .notification-read-error {
      padding-bottom: var(--space-lg);
      text-align: center;
    }

    /* Tabs */
    .tabs {
      display: flex;
      gap: var(--space-xs);
      margin-bottom: var(--space-xl);
      border-bottom: 1px solid var(--border);
    }

    .tab {
      padding: var(--space-md) var(--space-xl);
      font-size: var(--text-md);
      font-weight: 500;
      color: var(--muted);
      background: transparent;
      border: none;
      border-bottom: 2px solid transparent;
      cursor: pointer;
      transition: all 0.15s ease;
      position: relative;
    }

    .tab:hover {
      color: var(--text);
    }

    .tab.active {
      color: var(--accent-text);
      border-bottom-color: var(--accent);
    }

    .tab-badge {
      position: absolute;
      top: 8px;
      right: 4px;
      min-width: 16px;
      height: 16px;
      padding: 0 var(--space-xs);
      background: var(--accent-solid);
      color: var(--accent-solid-foreground);
      border-radius: var(--radius-full);
      font-size: 10px;
      font-weight: 600;
      display: flex;
      align-items: center;
      justify-content: center;
    }

    /* 主卡片 */
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: var(--radius-lg);
      overflow: hidden;
    }

    .card-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: var(--space-md) var(--space-lg);
      border-bottom: 1px solid var(--border);
      background: var(--bg-elevated);
      flex-wrap: wrap;
      gap: var(--space-md);
    }

    .card-title {
      font-size: var(--text-lg);
      font-weight: 600;
      letter-spacing: -0.02em;
      color: var(--text-strong);
    }

    /* 表格样式 */
    .table-wrap {
      overflow: auto;
      max-height: calc(100vh - 420px);
      min-height: 200px;
      border: 1px solid var(--border);
      border-radius: var(--radius-lg);
    }

    .table {
      width: 100%;
      table-layout: fixed;
      border-collapse: separate;
      border-spacing: 0;
      font-size: var(--text-base);
    }

    .table th {
      position: sticky;
      top: 0;
      z-index: 3;
      padding: var(--space-md) var(--space-md);
      text-align: left;
      font-weight: 600;
      font-size: var(--text-xs);
      color: var(--muted);
      background: var(--bg-elevated);
      border-bottom: 2px solid var(--border);
      white-space: nowrap;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }

    .table td {
      padding: var(--space-md) var(--space-md);
      border-bottom: 1px solid var(--border);
      color: var(--text);
      vertical-align: middle;
      overflow-wrap: anywhere;
    }

    .notifications-stack {
      display: flex;
      flex-direction: column;
      gap: var(--space-lg);
    }

    .dead-letter-table .col-dl-id { width: 24%; }
    .dead-letter-table .col-dl-ref { width: 12%; }
    .dead-letter-table .col-dl-attempts { width: 8%; white-space: nowrap; }
    .dead-letter-table .col-dl-error { width: 28%; }
    .dead-letter-table .col-dl-time { width: 16%; white-space: nowrap; }
    .dead-letter-table .col-dl-action { width: 12%; white-space: nowrap; }

    .table tbody tr {
      transition: background var(--duration-fast) ease;
    }

    .table tbody tr:hover {
      background: var(--bg-hover);
    }

    .table tbody tr:last-child td {
      border-bottom: none;
    }

    .table tbody tr.critical {
      background: var(--danger-subtle);
    }

    .table tbody tr.critical:hover {
      background: color-mix(in srgb, var(--danger-subtle), var(--danger) 5%);
    }

    /* 严重程度徽章 */
    .severity-badge {
      display: inline-flex;
      align-items: center;
      gap: var(--space-sm);
      padding: var(--space-xs) var(--space-md);
      border-radius: var(--radius-full);
      font-size: var(--text-xs);
      font-weight: 600;
    }

    .severity-badge svg {
      width: 13px;
      height: 13px;
    }

    .severity-badge.red {
      background: var(--danger-subtle);
      color: var(--danger);
    }

    .severity-badge.orange {
      background: var(--warn-subtle);
      color: var(--warn);
    }

    .severity-badge.blue {
      background: var(--info-subtle);
      color: var(--info);
    }

    .instance-badge {
      display: inline-flex;
      align-items: center;
      padding: var(--space-xs) var(--space-md);
      background: var(--secondary);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      font-size: var(--text-xs);
      color: var(--text);
    }

    .type-badge {
      display: inline-flex;
      align-items: center;
      padding: var(--space-xs) var(--space-sm);
      background: var(--info-subtle);
      color: var(--info);
      border-radius: var(--radius-sm);
      font-size: var(--text-xs);
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }

    /* 操作按钮 */
    .actions {
      display: flex;
      gap: var(--space-sm);
    }

    /* 加载和空状态 */
    .loading, .empty {
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 300px;
      color: var(--muted);
    }

    .empty__content {
      text-align: center;
    }

    .empty__icon {
      width: 48px;
      height: 48px;
      margin-bottom: var(--space-md);
      opacity: 0.6;
      color: var(--muted);
    }
    .empty__icon svg {
      width: 16px;
      height: 16px;
    }

    .empty__title {
      font-size: var(--text-lg);
      color: var(--text-strong);
      margin-bottom: var(--space-xs);
    }

    .empty__desc {
      font-size: var(--text-base);
      color: var(--muted);
    }

    /* 表单样式 */
    .form-group {
      margin-bottom: var(--space-lg);
    }

    .form-label {
      display: block;
      font-size: var(--text-base);
      font-weight: 500;
      color: var(--text-strong);
      margin-bottom: var(--space-xs);
    }

    .form-input, .form-select {
      width: 100%;
      padding: var(--space-sm) var(--space-md);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      font-size: var(--text-base);
      color: var(--text);
      background: var(--card);
      box-sizing: border-box;
    }

    .form-input:focus, .form-select:focus {
      outline: none;
      border-color: var(--accent);
      box-shadow: var(--focus-ring);
    }

    .form-actions {
      display: flex;
      gap: var(--space-sm);
      justify-content: flex-end;
      margin-top: var(--space-lg);
    }

    /* Toggle switch */
    .toggle-group {
      display: flex;
      gap: 0;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      overflow: hidden;
    }

    .toggle-btn {
      flex: 1;
      padding: var(--space-sm) var(--space-lg);
      border: none;
      background: var(--secondary);
      color: var(--text);
      font-size: var(--text-base);
      font-weight: 500;
      cursor: pointer;
      transition: all 0.15s ease;
    }

    .toggle-btn.active {
      background: var(--accent-solid);
      color: var(--accent-solid-foreground);
    }

    .toggle-btn svg {
      width: 14px;
      height: 14px;
      vertical-align: middle;
    }

    /* Status badge */
    .status-badge-sm {
      display: inline-flex;
      align-items: center;
      padding: var(--space-xs) var(--space-md);
      border-radius: var(--radius-full);
      font-size: var(--text-xs);
      font-weight: 600;
    }

    .status-badge-sm.enabled {
      background: var(--ok-subtle);
      color: var(--ok);
    }

    .status-badge-sm.disabled {
      background: var(--bg-hover);
      color: var(--muted);
    }

    /* Checkbox group */
    .checkbox-group {
      display: flex;
      flex-wrap: wrap;
      gap: var(--space-sm);
    }

    .checkbox-label {
      display: inline-flex;
      align-items: center;
      gap: var(--space-xs);
      padding: var(--space-xs) var(--space-md);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      font-size: var(--text-sm);
      cursor: pointer;
      transition: all 0.15s ease;
    }

    .checkbox-label.active {
      background: var(--accent-subtle);
      border-color: var(--accent);
      color: var(--accent-text);
    }

    .cfg-toggle {
      position: relative;
      width: 44px;
      height: 24px;
      flex-shrink: 0;
    }

    .cfg-toggle input {
      opacity: 0;
      width: 0;
      height: 0;
    }

    .cfg-toggle .slider {
      position: absolute;
      cursor: pointer;
      top: 0;
      left: 0;
      right: 0;
      bottom: 0;
      background: var(--border);
      border-radius: var(--radius-full);
      transition: 0.2s;
    }

    .cfg-toggle .slider::before {
      content: '';
      position: absolute;
      height: 18px;
      width: 18px;
      left: 3px;
      bottom: 3px;
      background: var(--card);
      border-radius: 50%;
      transition: 0.2s;
    }

    .cfg-toggle input:checked + .slider {
      background: var(--accent);
    }

    .cfg-toggle input:checked + .slider::before {
      transform: translateX(20px);
    }

    .help-text {
      font-size: var(--text-sm);
      color: var(--muted);
      margin-top: var(--space-xs);
    }
  `];

  @state() private alerts: Alert[] = [];
  @state() private loading = true;
  @state() private error: string | null = null;
  @state() private filter: "all" | "unread" | "critical" | "warning" = "all";
  @state() private activeListTab: 'active' | 'recovered' = 'active';
  @state() private searchText = '';
  @state() private filterSeverity = '';
  @state() private filterTargetType = '';
  @state() private filterServerId: number | null = null;
  @state() private servers: any[] = [];
  @state() private analyzedStatuses: Map<number, { id?: number; status: string; trigger_type: string; result?: any; sessionKey?: string }> = new Map();
  @state() private activeAnalysisRecord: { alert: Alert; record: any } | null = null;
  @state() private activeRCAAnalysis: { alertId: number; analysisId?: number; sessionKey?: string } | null = null;
  @state() private page = 0;
  @state() private total = 0;
  private readonly pageSize = 50;
  @state() private diagnosisStatus: "idle" | "running" | "completed" | "failed" | "unknown" = "idle";
  @state() private diagnosisResult: any = null;
  @state() private diagnosisError: string | null = null;
  private diagnosisPollTimer: ReturnType<typeof setTimeout> | null = null;
  private diagnosisDeadlineTimer: ReturnType<typeof setTimeout> | null = null;
  private diagnosisController: AbortController | null = null;
  private diagnosisGeneration = 0;
  private readonly diagnosisObservationMs = 60_000;

  // Tab state
  @state() private activeAlertTab: 'alerts' | 'rules' | 'escalation' | 'dependencies' | 'maintenance' | 'silence' | 'baselines' | 'notifications' = 'alerts';

  // Durable notification recovery state
  @state() private notificationDeadLetters: NotificationDeadLetter[] | null = null;
  @state() private notificationDeadLettersLoading = false;
  @state() private notificationDeadLettersError: string | null = null;
  private notificationReadController: AbortController | null = null;
  @state() private replayingNotification: NotificationDeadLetter | null = null;
  @state() private notificationReplayReason = '';
  @state() private notificationReplaySaving = false;

  // Rules tab state
  @state() private rules: AlertRule[] = [];
  @state() private rulesLoading = false;
  @state() private showRuleModal = false;
  @state() private editingRule: AlertRule | null = null;
  @state() private ruleForm: Partial<AlertRule> = {};
  @state() private ruleFormError = '';
  @state() private _ruleToggleErrors: Map<number, string> = new Map();
  @state() private metricRegistry: any[] = [];

  // Escalation tab state
  @state() private escalationRules: any[] = [];
  @state() private escalationLoading = false;
  @state() private showEscalationModal = false;
  @state() private editingEscalation: any = null;

  // Maintenance tab state

  // Silence tab state
  @state() private silencePeriods: any[] = [];
  @state() private silenceLoading = false;
  @state() private showSilenceModal = false;
  @state() private instances: any[] = [];

  // Baselines tab state
  @state() private baselines: any[] = [];
  @state() private baselinesLoading = false;
  @state() private baselineComputing = false;
  @state() private baselineFilterInstance = '';
  @state() private baselineFilterMetric = '';

  override firstUpdated() {
    if (this.mode === 'detail') return;
    // Check URL params for auto-filtering from server-detail navigation or direct alert link
    const params = new URLSearchParams(window.location.search);
    const tabParam = params.get("tab");
    const idParam = params.get("id");
    const alertIdParam = params.get("alertId");
    if (alertIdParam && /^[1-9]\d*$/.test(alertIdParam)) {
      const targetAlertId = Number(alertIdParam);
      if (Number.isSafeInteger(targetAlertId) && targetAlertId > 0) {
        void this._openAlertById(targetAlertId);
      }
    }
    if (tabParam === "alerts" && idParam) {
      // Auto-load servers list to populate the filter dropdown
      authFetch("/api/servers").then(res => {
        if (res.ok) return res.json();
        return [];
      }).then(data => {
        const serverList = Array.isArray(data) ? data : (data.servers || []);
        this.servers = serverList;
        this.filterTargetType = 'server';
        this.filterServerId = Number(idParam);
      }).catch(() => {});
    }
  }

  private async _openAlertById(alertId: number) {
    if (!alertId) return;
    const session = apiClient.getSessionContext();
    const mode = this.mode;
    const current = () => this.isConnected && session === apiClient.getSessionContext()
      && mode === this.mode && (mode !== 'detail' || this.recordId === alertId);
    const failed = (message: string) => {
      if (!current()) return;
      if (this.mode === 'detail') this.recordError = message;
      else showToast(message, 'error');
    };
    this.recordError = '';
    const existing = this.alerts.find((a) => a.id === alertId);
    if (existing) {
      this._openAlertDetail(existing);
      return;
    }
    try {
      const res = await authFetch(`/api/alerts?alert_id=${encodeURIComponent(String(alertId))}&limit=1`);
      if (!res.ok) {
        failed(res.status === 403 ? `无权查看告警 #${alertId}` : `定位告警 #${alertId} 失败（HTTP ${res.status}）`);
        return;
      }
      const data = await res.json();
      const items: Alert[] = Array.isArray(data?.items) ? data.items : (Array.isArray(data) ? data : []);
      const matched = items.find((a) => Number(a.id) === alertId);
      if (!current()) return;
      if (matched) {
        this._openAlertDetail(matched);
      } else {
        failed(`未找到告警 #${alertId}，或当前无权查看`);
      }
    } catch {
      failed(`定位告警 #${alertId} 失败，请稍后重试`);
    }
  }

  // ==================== Tab Navigation ====================

  private _renderTabs() {
    if (this.mode !== "rules") return nothing;
    const tabs: Array<{ key: string; label: string; badge?: number }> = [
      { key: 'rules' as const, label: '告警规则' },
      { key: 'escalation' as const, label: '升级规则' },
      { key: 'dependencies', label: '依赖治理' },
      { key: 'maintenance' as const, label: '维护窗口' },
      { key: 'silence' as const, label: '静默期' },
      { key: 'baselines' as const, label: '基线' },
    ];

    return html`
      <div class="tabs">
        ${tabs.map(tab => html`
          <button
            class="tab ${this.activeAlertTab === tab.key ? 'active' : ''}"
            @click=${() => { this.activeAlertTab = tab.key as typeof this.activeAlertTab; this._onTabSwitch(tab.key); }}
          >
            ${tab.label}
            ${tab.badge > 0 ? html`<span class="tab-badge">${tab.badge}</span>` : ''}
          </button>
        `)}
      </div>
    `;
  }

  protected override willUpdate(changed: Map<PropertyKey, unknown>) {
    if (this.mode === 'detail') {
      if (changed.has('recordId') || changed.has('mode')) {
        this.detailAlert = null;
        void this._openAlertById(this.recordId);
      }
      return;
    }
    if (changed.has("mode") || changed.has('eventCenterList')) {
      if (this.eventCenterList) {
        this.activeListTab = this.eventCenterList;
        this.page = 0;
      }
      this._applyMode();
    }
  }

  private _applyMode() {
    const next = this.mode === "notifications" ? "notifications" : this.mode === "rules" ? "rules" : "alerts";
    if (this.activeAlertTab !== next) this.activeAlertTab = next;
    this._onTabSwitch(next);
  }

  private _onTabSwitch(tab: string) {
    switch (tab) {
      case 'alerts':
        void this.loadAlerts();
        break;
      case 'rules':
        if (this.rules.length === 0 && !this.rulesLoading) this.loadRules();
        break;
      case 'escalation':
        if (this.escalationRules.length === 0 && !this.escalationLoading) this.loadEscalationRules();
        break;
      case 'maintenance':
        break;
      case 'silence':
        if (this.silencePeriods.length === 0 && !this.silenceLoading) this.loadSilencePeriods();
        break;
      case 'baselines':
        if (this.baselines.length === 0 && !this.baselinesLoading) this.loadBaselines();
        break;
      case 'notifications':
        if (!this.notificationDeadLettersLoading) void this.loadNotificationDeadLetters();
        break;
    }
  }

  // ==================== Main Render ====================

  override render() {
    return html`
      <div class="page">
        ${this._renderTabs()}
        ${this._renderCurrentTab()}
      </div>
    `;
  }

  private _renderCurrentTab() {
    const tabContent = (() => {
    if (this.mode === 'detail') return html`
      <a class="btn" href=${this.listHref}>返回告警列表</a>
      ${this.recordError ? html`<p role="alert">${this.recordError}</p>
        <button class="btn btn-refresh" @click=${() => void this._openAlertById(this.recordId)}>重试</button>`
        : !this.detailAlert ? html`<p role="status">正在读取告警…</p>` : nothing}
    `;
    switch (this.activeAlertTab) {
      case 'alerts':
        return this._renderAlertsTab();
      case 'rules':
        return this._renderRules();
      case 'escalation':
        return this._renderEscalation();
      case 'dependencies':
        return html`<alert-dependencies></alert-dependencies>`;
      case 'maintenance':
        return html`<maintenance-windows></maintenance-windows>`;
      case 'silence':
        return this._renderSilence();
      case 'baselines':
        return this._renderBaselines();
      case 'notifications':
        return html`<div class="notifications-stack"><notification-deliveries .archived=${this.monitoringCutover}></notification-deliveries>${this._renderNotificationRecovery()}</div>`;
      default:
        return this._renderAlertsTab();
    }
    })();

    return html`
      ${tabContent}
      ${this.diagnosisStatus === 'unknown' ? html`
        <p role="status">告警 #${this.activeRCAAnalysis?.alertId}：${this.diagnosisError}
          ${this.activeRCAAnalysis?.analysisId ? html`<button class="btn" @click=${() => this._startDiagnosisPolling(this.activeRCAAnalysis!.analysisId!)}>继续观察</button>` : ''}
        </p>` : ''}
      <alert-detail-modal .alert=${this.detailAlert} .open=${this.detailAlert !== null}
        .activeRCAAnalysis=${this.activeRCAAnalysis} .diagnosisStatus=${this.diagnosisStatus}
        .diagnosisResult=${this.diagnosisResult} .diagnosisError=${this.diagnosisError}
        .analysisHistory=${this.analysisHistory} .analysisHistoryLoading=${this.analysisHistoryLoading}
        @close=${this._closeAlertDetail} @alert-rca=${(e: CustomEvent) => {
          const a = this.detailAlert?.id === e.detail.id ? this.detailAlert : this.alerts.find(x => x.id === e.detail.id);
          if (a) this._startRCA(a);
        }} @alert-navigate-chat=${(e: CustomEvent) => this._navigateToChat(e.detail.sessionKey)}>
      </alert-detail-modal>
      <alert-analysis-viewer .analysis=${this.activeAnalysisRecord} .open=${this.activeAnalysisRecord !== null}
        @close=${this._closeAnalysisResult}>
      </alert-analysis-viewer>
    `;
  }

  // ==================== Alerts List (original functionality) ====================

  private alertReadSequence = 0;

  async refreshReadData() {
    // Keep the active editor and list pagination; read the current section.
    if (this.activeAlertTab === 'rules') await this.loadRules();
    else if (this.activeAlertTab === 'escalation') await this.loadEscalationRules();

    else if (this.activeAlertTab === 'silence') await this.loadSilencePeriods();
    else if (this.activeAlertTab === 'baselines') await this.loadBaselines();
    else if (this.activeAlertTab === 'notifications') await this.loadNotificationDeadLetters();
    else await this.loadAlerts();
  }

  private async loadAlerts() {
    const sequence = ++this.alertReadSequence;
    this.loading = true;
    this.error = null;
    try {
      // Ensure servers list is loaded for server name mapping and filtering
      if (this.servers.length === 0) {
        authFetch("/api/servers").then(res => {
          if (res.ok) return res.json();
          return [];
        }).then(data => {
          this.servers = Array.isArray(data) ? data : (data.servers || []);
        }).catch(() => {});
      }
      const offset = this.page * this.pageSize;
      const statusFilter = this.activeListTab === 'active'
        ? 'unread,read,acknowledged'
        : this.eventCenterList ? 'resolved' : 'resolved,closed';
      const res = await authFetch(`/api/alerts?limit=${this.pageSize}&offset=${offset}&status=${statusFilter}${this.filterSeverity ? `&level=${encodeURIComponent(this.filterSeverity)}` : ''}`);
      if (!res.ok) throw new Error(res.status === 403 ? '无权查看告警' : `加载告警失败（HTTP ${res.status}）`);
      const data = await res.json();
      if (sequence !== this.alertReadSequence) return;
      if (!Array.isArray(data?.items ?? data)) throw new Error('告警列表返回格式异常');
      this.alerts = data.items ?? data;
      const levelCounts = data.level_counts;
      this._levelCounts = levelCounts && typeof levelCounts === 'object' && !Array.isArray(levelCounts)
        && Object.values(levelCounts).every(count => typeof count === 'number' && Number.isSafeInteger(count) && count >= 0)
        ? levelCounts : null;
      this.total = data.total ?? 0;
      // Map server_name from servers list if available
      if (this.servers.length > 0) {
        const serverMap = new Map(this.servers.map((s: any) => [s.id, s.host]));
        this.alerts = this.alerts.map(a => ({
          ...a,
          server_name: a.server_name || (a.server_id ? serverMap.get(a.server_id) : undefined),
        }));
      }
      // 只在活跃 tab 时更新统计（已恢复 tab 的 unread/critical/warning 无意义）
      if (this.activeListTab === 'active') {
        this._statsP0 = this._levelCounts === null ? undefined : this._levelCounts.p0 ?? 0;
        this._statsUnread = data.unread ?? 0;
        this._statsCritical = this._levelCounts ? this._levelCounts.critical ?? 0 : data.critical;
        this._statsWarning = data.warning ?? 0;
        this._statsActiveTotal = this._levelCounts ? Object.values(this._levelCounts).reduce((sum, count) => sum + count, 0) : data.total ?? 0;
      }
      this._statsResolved = data.resolved ?? 0; // 总是跨 tab 的
      this.loading = false;
      // Also load analyzed alert IDs for badges
      this._loadAnalyzedStatuses();
    } catch (err: any) {
      if (sequence !== this.alertReadSequence) return;
      this.error = err.message;
      this.loading = false;
    }
  }

  private async _loadAnalyzedStatuses() {
    try {
      const res = await authFetch("/api/ai/analysis?analysis_type=alert_rca&limit=500");
      if (res.ok) {
        const records = await res.json();
        const statusMap = new Map<number, { id?: number; status: string; trigger_type: string; result?: any; sessionKey?: string }>();
        for (const r of records) {
          if (r.related_id) {
            statusMap.set(r.related_id, {
              id: r.id,
              status: r.status,
              trigger_type: r.trigger_type,
              result: r.result,
              sessionKey: r.session_key,
            });
          }
        }
        this.analyzedStatuses = statusMap;
      }
    } catch (err) {
      showToast('Failed to load analyzed statuses', 'error');
    }
  }

  private get filteredAlerts(): Alert[] {
    let result = this.alerts;
    // Severity dropdown filter
    if (this.filterSeverity) {
      result = result.filter((a) => a.severity === this.filterSeverity);
    }
    // Target type filter
    if (this.filterTargetType) {
      result = result.filter((a) => a.target_type === this.filterTargetType);
    }
    // Server ID filter (only when target_type is server)
    if (this.filterServerId != null) {
      result = result.filter((a) => a.server_id === this.filterServerId);
    }
    // Text search
    if (this.searchText.trim()) {
      const q = this.searchText.trim().toLowerCase();
      result = result.filter((a) =>
        String(a.id).includes(q) ||
        a.title.toLowerCase().includes(q) ||
        a.message.toLowerCase().includes(q) ||
        (a.instance_name || '').toLowerCase().includes(q) ||
        (a.server_name || '').toLowerCase().includes(q) ||
        (a.network_device_name || '').toLowerCase().includes(q)
      );
    }
    return result;
  }

  @state() private _levelCounts: Record<string, number> | null = null;
  @state() private _statsP0: number | undefined;
  @state() private _statsUnread = 0;
  @state() private _statsCritical: number | undefined;
  @state() private _statsWarning = 0;
  @state() private _statsResolved = 0;
  @state() private _statsActiveTotal = 0;

  private get stats() {
    return {
      total: this._statsActiveTotal + this._statsResolved,
      p0: this._statsP0,
      unread: this._statsUnread,
      critical: this._statsCritical,
      warning: this._statsWarning,
      resolved: this._statsResolved,
    };
  }

  private _renderAlertsTab() {
    return html`
      <alert-list .alerts=${this.filteredAlerts} .loading=${this.loading} .error=${this.error}
        .activeListTab=${this.activeListTab} .singleList=${Boolean(this.eventCenterList)} .filterSeverity=${this.filterSeverity}
        .filterTargetType=${this.filterTargetType} .filterServerId=${this.filterServerId} .servers=${this.servers}
        .searchText=${this.searchText} .stats=${this.stats} .levelCounts=${this._levelCounts}
        .statsActiveTotal=${this._statsActiveTotal} .statsResolved=${this._statsResolved}
        .analyzedStatuses=${this.analyzedStatuses} .activeRCAAnalysis=${this.activeRCAAnalysis}
        .diagnosisStatus=${this.diagnosisStatus} .diagnosisResult=${this.diagnosisResult}
        .diagnosisError=${this.diagnosisError}
        .page=${this.page} .total=${this.total} .pageSize=${this.pageSize}
        @alert-select=${(e: CustomEvent) => { const a = this.alerts.find(x => x.id === e.detail.id); if (a) this._openAlertDetail(a); }}
        @alert-acknowledge=${(e: CustomEvent) => { const a = this.alerts.find(x => x.id === e.detail.id); if (a) this._acknowledge(a); }}
        @alert-rca=${(e: CustomEvent) => { const a = this.alerts.find(x => x.id === e.detail.id); if (a) this._startRCA(a); }}
        @alert-navigate-instance=${(e: CustomEvent) => this._navigateToInstance(e.detail.id)}
        @alert-navigate-server=${(e: CustomEvent) => this._navigateToServer(e.detail.id)}
        @alert-navigate-network-device=${(e: CustomEvent) => this._navigateToNetworkDevice(e.detail.id)}
        @alert-navigate-chat=${(e: CustomEvent) => this._navigateToChat(e.detail.sessionKey)}
        @alert-create=${() => {
          if (this.mode === "active") {
            this.dispatchEvent(new CustomEvent("event-center-view", {
              detail: { view: "rules", action: "create-rule" },
              bubbles: true,
              composed: true,
            }));
          } else {
            this.activeAlertTab = "rules";
            this._openRuleModal();
          }
        }}
        @alert-filter-severity=${(e: CustomEvent) => { this.filterSeverity = e.detail.value; this.page = 0; this.loadAlerts(); }}
        @alert-filter-target-type=${(e: CustomEvent) => { this.filterTargetType = e.detail.value; this.filterServerId = null; }}
        @alert-filter-server-id=${(e: CustomEvent) => { this.filterServerId = e.detail.value; }}
        @alert-search=${(e: CustomEvent) => { this.searchText = e.detail.value; }}
        @alert-refresh=${() => this.loadAlerts()}
        @alert-page-change=${(e: CustomEvent) => { this.page = e.detail.page; this.loadAlerts(); }}
        @alert-list-tab-change=${(e: CustomEvent) => { this.activeListTab = e.detail.tab; this.page = 0; this.loadAlerts(); }}>
      </alert-list>
    `;
  }

  private async loadNotificationDeadLetters() {
    if (this.notificationDeadLettersLoading) return;
    const controller = new AbortController();
    const session = apiClient.getSessionContext();
    const isCurrent = () => this.notificationReadController === controller && this.isConnected;
    const ownsSession = () => session === apiClient.getSessionContext();
    this.notificationReadController = controller;
    this.notificationDeadLettersLoading = true;
    this.notificationDeadLettersError = null;
    this.notificationDeadLetters = null;
    this.replayingNotification = null;
    // authFetch can wait for a shared refresh that outlives this read's signal.
    let rejectInterrupted!: (reason: unknown) => void;
    const interrupted = new Promise<never>((_resolve, reject) => { rejectInterrupted = reject; });
    const onAbort = () => rejectInterrupted(controller.signal.reason);
    controller.signal.addEventListener('abort', onAbort, { once: true });
    const timeout = setTimeout(() => controller.abort(new DOMException('Notification read timed out', 'TimeoutError')), 15_000);
    try {
      const response = await Promise.race([authFetch('/api/notification/dead-letters?limit=100', {
        signal: controller.signal, cache: 'no-store',
      }), interrupted]);
      if (!isCurrent() || !ownsSession()) return;
      if (response.status === 403) throw new Error('无权查看通知死信（HTTP 403），请联系管理员确认权限后重试。');
      if (response.status === 401) throw new Error('登录已失效（HTTP 401），请重新登录后重试。');
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const jobs: unknown = await Promise.race([response.json(), interrupted]);
      if (!isCurrent() || !ownsSession()) return;
      if (!Array.isArray(jobs) || !jobs.every(job => job && typeof job.id === 'string' && job.id.length > 0
        && typeof job.type === 'string' && job.payload && typeof job.payload === 'object' && !Array.isArray(job.payload)
        && Number.isFinite(job.attempts) && (job.lastError === null || typeof job.lastError === 'string')
        && typeof job.createdAt === 'string' && Number.isFinite(Date.parse(job.createdAt)))) {
        throw new Error('通知死信格式异常，请稍后重试。');
      }
      this.notificationDeadLetters = jobs;
    } catch (error: unknown) {
      if (isCurrent()) {
        this.notificationDeadLettersError = controller.signal.reason?.name === 'TimeoutError' ? '加载通知死信超时，请重试。'
          : error instanceof SyntaxError ? '通知死信格式异常，请稍后重试。'
          : error instanceof TypeError ? '网络异常，请检查连接后重试。'
          : error instanceof Error ? error.message : '网络异常，请检查连接后重试。';
      }
    } finally {
      clearTimeout(timeout);
      controller.signal.removeEventListener('abort', onAbort);
      if (isCurrent()) {
        this.notificationReadController = null;
        this.notificationDeadLettersLoading = false;
        if (!ownsSession()) this.notificationDeadLettersError = '登录状态已变化，请刷新通知死信。';
      }
    }
  }

  private resetNotificationDeadLetterRead(error: string | null = null) {
    const controller = this.notificationReadController;
    this.notificationReadController = null;
    controller?.abort();
    this.notificationDeadLettersLoading = false;
    this.notificationDeadLetters = null;
    this.notificationDeadLettersError = error;
    this.replayingNotification = null;
    this.notificationReplayReason = '';
  }

  private readonly notificationSessionExpired = () => {
    this.resetNotificationDeadLetterRead('登录已失效（HTTP 401），请重新登录后重试。');
    if (this.mode === 'detail') {
      this.detailAlert = null;
      this.analysisHistory = [];
      this._stopDiagnosisPolling();
      this.recordError = '登录已失效，请重新登录后查看告警。';
    }
  };

  private readonly notificationSessionStorageChanged = (event: StorageEvent) => {
    if (event.key !== 'token' && event.key !== null) return;
    if (!apiClient.getToken()) {
      this.notificationSessionExpired();
      return;
    }
    this.resetNotificationDeadLetterRead();
    if (this.activeAlertTab === 'notifications') void this.loadNotificationDeadLetters();
  };

  private async _replayNotificationDeadLetter() {
    const job = this.replayingNotification;
    const reason = this.notificationReplayReason.trim();
    if (!job || !reason || !this.canReplayNotification || this.isClosedAlertDelivery(job)) return;
    this.notificationReplaySaving = true;
    try {
      const response = await authFetch(`/api/notification/jobs/${encodeURIComponent(job.id)}/replay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new Error(body?.error || `HTTP ${response.status}`);
      }
      this.replayingNotification = null;
      this.notificationReplayReason = '';
      showToast('通知任务已重新入队', 'success');
      await this.loadNotificationDeadLetters();
    } catch (error: any) {
      showToast(`重放失败: ${error.message}`, 'error');
    } finally {
      this.notificationReplaySaving = false;
    }
  }

  private isClosedAlertDelivery(job: NotificationDeadLetter) {
    return job.type === 'notification.deliver'
      && (this.monitoringCutover || job.restriction_reason === 'SLIDE_MONITORING_CUTOVER');
  }

  private _renderNotificationRecovery() {
    return html`
      <app-card variant="default">
        <div slot="header">通知死信队列</div>
        <button slot="header" class="btn btn-refresh" .disabled=${this.notificationDeadLettersLoading || this.notificationReplaySaving}
          @click=${this.loadNotificationDeadLetters}>刷新通知死信</button>
        ${this.notificationDeadLettersLoading ? html`<div class="loading" role="status">加载通知死信…</div>`
        : this.notificationDeadLettersError ? html`
          <div role="alert" class="notification-read-error">
            <app-empty-state title="无法加载通知死信" .description=${this.notificationDeadLettersError}></app-empty-state>
            <button class="btn btn-refresh" @click=${this.loadNotificationDeadLetters}>重试读取死信</button>
          </div>
        ` : this.notificationDeadLetters === null ? html`<div role="status">尚未加载通知死信</div>`
        : this.notificationDeadLetters.length ? html`
          <div class="table-wrap">
            <table class="table dead-letter-table">
              <thead><tr><th class="col-dl-id">任务</th><th class="col-dl-ref">对象 / 渠道</th><th class="col-dl-attempts">尝试</th><th class="col-dl-error">失败原因</th><th class="col-dl-time">创建时间</th><th class="col-dl-action">操作</th></tr></thead>
              <tbody>${this.notificationDeadLetters.map((job) => {
                const closedAlert = this.isClosedAlertDelivery(job);
                const isRestricted = job.restricted === true || job.replayable === false;
                const reasonCode = job.restriction_reason;
                const restrictedLabel = closedAlert && !job.restricted ? '历史告警投递'
                  : reasonCode === 'DELIVERY_SOURCE_MISSING'
                  ? '受限 · 业务引用缺失'
                  : reasonCode === 'DELIVERY_PAYLOAD_INVALID'
                    ? '受限 · 投递负载无效'
                    : '受限记录';
                return html`
                <tr>
                  <td><code>${job.id}</code></td>
                  <td>${job.payload.reportId ? `报表 #${job.payload.reportId}` : job.payload.alertId ? `告警 #${job.payload.alertId}` : '—'} / ${job.payload.channelId ?? '—'}</td>
                  <td class="col-dl-attempts">${job.attempts}</td>
                  <td>${isRestricted ? html`<app-badge variant="warn">${restrictedLabel}</app-badge> ${job.lastError || ''}` : (job.lastError || '—')}</td>
                  <td class="col-dl-time">${new Date(job.createdAt).toLocaleString('zh-CN')}</td>
                  <td class="col-dl-action">${closedAlert ? '已停止重放'
                    : isRestricted ? '受限不可重放'
                    : this.canReplayNotification
                      ? html`<button class="btn-primary" @click=${() => { this.replayingNotification = job; this.notificationReplayReason = ''; }}>重放</button>`
                      : '—'}</td>
                </tr>
              `; })}</tbody>
            </table>
          </div>
        ` : html`<app-empty-state title="没有待重放的通知" description="失败投递达到重试上限后会显示在这里。"></app-empty-state>`}
      </app-card>
      ${this.replayingNotification ? html`
        <app-dialog .open=${true} .closeOnOverlay=${false} size="sm" title="重放通知任务" @app-dialog-close=${() => { this.replayingNotification = null; this.notificationReplayReason = ''; }}>
          <app-form-field label="重放原因" required><textarea id="notification-replay-reason" class="note-input" .value=${this.notificationReplayReason} @input=${(event: Event) => { this.notificationReplayReason = (event.target as HTMLTextAreaElement).value; }}></textarea></app-form-field>
          <div slot="footer"><button class="btn" @click=${() => { this.replayingNotification = null; this.notificationReplayReason = ''; }}>取消</button><button class="btn-primary" .disabled=${this.notificationReplaySaving || !this.notificationReplayReason.trim()} @click=${this._replayNotificationDeadLetter}>确认重放</button></div>
        </app-dialog>
      ` : nothing}
    `;
  }

  private _navigateToInstance(instanceId: number) {
    if (!Number.isSafeInteger(instanceId) || instanceId <= 0) return;
    window.dispatchEvent(new CustomEvent("slide-navigate", {
      detail: { tab: "instance-detail", id: instanceId },
    }));
  }

  private _navigateToServer(serverId: number) {
    if (!Number.isSafeInteger(serverId) || serverId <= 0) return;
    window.dispatchEvent(new CustomEvent("slide-navigate", {
      detail: { tab: "server-detail", serverId },
    }));
  }

  private _navigateToNetworkDevice(deviceId: number) {
    if (!Number.isSafeInteger(deviceId) || deviceId <= 0) return;
    window.dispatchEvent(new CustomEvent("slide-navigate", {
      detail: { tab: "network-device-detail", networkDeviceId: deviceId },
    }));
  }

  private _navigateToChat(sessionKey: string) {
    window.dispatchEvent(new CustomEvent("slide-navigate", {
      detail: { tab: "chat", session: sessionKey },
    }));
  }

  private _openAnalysisResult(alertId: number) {
    const alert = this.alerts.find(a => a.id === alertId);
    if (!alert) return;
    const record = this.analyzedStatuses.get(alertId);
    if (record && record.status !== 'completed' && record.status !== 'failed') return;
    if (record && (record.status === 'completed' || record.status === 'failed')) {
      this.activeAnalysisRecord = { alert, record };
      return;
    }
    // Check running analysis
    if (this.activeRCAAnalysis?.alertId === alertId) {
      this.activeAnalysisRecord = { alert, record: { id: this.activeRCAAnalysis.analysisId, status: this.diagnosisStatus, trigger_type: 'manual', result: this.diagnosisResult } };
    }
  }

  private _closeAnalysisResult() {
    this.activeAnalysisRecord = null;
  }

  private async _acknowledge(alert: Alert) {
    try {
      const res = await authFetch(`/api/alerts/${alert.id}/read`, {
        method: "POST",
        headers: { 'Content-Type': 'application/json' },
        body: "{}",
      });
      if (!res.ok || (await res.json())?.success !== true) throw new Error('ALERT_ACKNOWLEDGEMENT_UNCONFIRMED');
      await this.loadAlerts();
    } catch { showToast('未能确认该告警，请刷新后核对状态。', 'error'); }
  }

  @state() private detailAlert: Alert | null = null;
  @state() private analysisHistory: any[] = [];
  @state() private analysisHistoryLoading = false;

  private async _openAlertDetail(alert: Alert) {
    this.detailAlert = alert;
    this.analysisHistory = [];
    this.requestUpdate();
    await this._loadAnalysisHistory(alert.id);
  }

  private _closeAlertDetail() {
    this.detailAlert = null;
    this.analysisHistory = [];
    this.requestUpdate();
    if (this.mode === 'detail') this.dispatchEvent(new CustomEvent('alert-record-close'));
  }

  private async _loadAnalysisHistory(alertId: number) {
    this.analysisHistoryLoading = true;
    try {
      const res = await authFetch(`/api/ai/analysis?analysis_type=alert_rca&related_id=${alertId}&limit=5`);
      if (res.ok) {
        const history = await res.json();
        if (this.isConnected && this.detailAlert?.id === alertId) this.analysisHistory = history;
      }
    } catch (err) {
      showToast('Failed to load analysis history', 'error');
    }
    this.analysisHistoryLoading = false;
    this.requestUpdate();
  }

  private async _startRCA(alert: Alert) {
    if (this.activeRCAAnalysis?.alertId === alert.id && this.activeRCAAnalysis.analysisId
      && this.diagnosisStatus === 'unknown') {
      this._startDiagnosisPolling(this.activeRCAAnalysis.analysisId);
      return;
    }
    this._stopDiagnosisPolling();
    const generation = this.diagnosisGeneration;
    const controller = new AbortController();
    this.diagnosisController = controller;
    const current = () => this.diagnosisGeneration === generation && this.isConnected;
    this.diagnosisStatus = 'running';
    this.diagnosisError = null;
    this.diagnosisResult = null;
    this.activeRCAAnalysis = { alertId: alert.id };
    this.requestUpdate();
    // Direct API call — bypasses DOM query timing issues
    try {
      const res = await authFetch(`/api/alerts/${alert.id}/investigation`, {
        signal: controller.signal,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      if (!current()) return;
      if (res.ok) {
        const data = await res.json();
        if (!current()) return;
        if (data.investigationId) {
          this.activeRCAAnalysis = null;
          window.dispatchEvent(new CustomEvent('slide-navigate', { detail: { tab: 'investigations', investigationId: data.investigationId } }));
          return;
        }
        if (data.cached) {
          this.diagnosisStatus = "completed";
          this.diagnosisResult = data.result || data;
          this.diagnosisError = null;
          this.activeRCAAnalysis = { alertId: alert.id, analysisId: data.id, sessionKey: data.session_key };
          this.requestUpdate();
          return;
        }
        if (!data.id) throw new Error("Server returned no analysis ID");
        this.activeRCAAnalysis = { alertId: alert.id, analysisId: data.id, sessionKey: data.session_key };
        this.diagnosisStatus = "running";
        this.diagnosisError = null;
        this.requestUpdate();
        this._startDiagnosisPolling(data.id);
      } else {
        const errBody = await res.json().catch(() => ({}));
        throw new Error(errBody.error || `HTTP ${res.status}`);
      }
    } catch (e: any) {
      if (!current()) return;
      this.diagnosisStatus = "failed";
      this.diagnosisError = e.message || "启动 AI 分析失败";
      this.requestUpdate();
    }
  }

  private _startDiagnosisPolling(analysisId: number) {
    this._stopDiagnosisPolling();
    const generation = this.diagnosisGeneration;
    const context = this.activeRCAAnalysis;
    const controller = new AbortController();
    this.diagnosisController = controller;
    const deadline = Date.now() + this.diagnosisObservationMs;
    const current = () => this.diagnosisGeneration === generation && this.isConnected
      && this.activeRCAAnalysis === context;
    const unknown = () => {
      if (!current()) return;
      this.diagnosisStatus = 'unknown';
      this.diagnosisError = '观察已停止，分析状态未知。可继续观察已有分析，不会重新提交分析请求。';
      this._stopDiagnosisPolling();
    };
    this.diagnosisStatus = 'running';
    this.diagnosisError = null;
    // The deadline also bounds a hanging status/body/result read. Completion of
    // an aborted or superseded read cannot publish into a newer context.
    this.diagnosisDeadlineTimer = setTimeout(unknown, this.diagnosisObservationMs);
    const poll = async () => {
      if (!current()) return;
      if (Date.now() >= deadline) { unknown(); return; }
      try {
        const res = await authFetch(`/api/ai/analysis/${analysisId}/status`, { signal: controller.signal });
        if (!current()) return;
        if (res.ok) {
          const data = await res.json();
          if (!current()) return;
          if (Date.now() >= deadline) { unknown(); return; }
          if (data.status === 'completed') {
            const fullRes = await authFetch(`/api/ai/analysis/${analysisId}`, { signal: controller.signal });
            if (!current()) return;
            if (!fullRes.ok) throw new Error('Result read unavailable');
            const fullData = await fullRes.json();
            if (!current()) return;
            if (Date.now() >= deadline) { unknown(); return; }
            this.diagnosisResult = fullData.result || fullData;
            this.diagnosisStatus = 'completed';
            if (context?.alertId) {
              if (this.detailAlert?.id === context.alertId) void this._loadAnalysisHistory(context.alertId);
              this.analyzedStatuses = new Map(this.analyzedStatuses).set(context.alertId,
                { id: analysisId, status: 'completed', trigger_type: 'manual', result: fullData.result });
            }
            this._stopDiagnosisPolling();
            return;
          }
          if (data.status === 'failed') {
            this.diagnosisStatus = 'failed';
            this.diagnosisError = data.error_message || 'AI 分析失败';
            this._stopDiagnosisPolling();
            return;
          }
          if (!['running', 'pending', 'queued'].includes(data.status)) { unknown(); return; }
        }
      } catch {
        // Read failures and ongoing execution share the same wall-clock bound.
        // This loop only observes an existing analysis; it never submits work.
      }
      if (current()) this.diagnosisPollTimer = setTimeout(poll, 3000);
    };
    this.diagnosisPollTimer = setTimeout(poll, 3000);
  }

  private _stopDiagnosisPolling() {
    this.diagnosisGeneration++;
    if (this.diagnosisPollTimer !== null) clearTimeout(this.diagnosisPollTimer);
    if (this.diagnosisDeadlineTimer !== null) clearTimeout(this.diagnosisDeadlineTimer);
    this.diagnosisPollTimer = null;
    this.diagnosisDeadlineTimer = null;
    this.diagnosisController?.abort();
    this.diagnosisController = null;
  }

  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener(SESSION_EXPIRED_EVENT, this.notificationSessionExpired);
    window.addEventListener('storage', this.notificationSessionStorageChanged);
  }

  override disconnectedCallback() {
    window.removeEventListener(SESSION_EXPIRED_EVENT, this.notificationSessionExpired);
    window.removeEventListener('storage', this.notificationSessionStorageChanged);
    this._stopDiagnosisPolling();
    this.resetNotificationDeadLetterRead();
    super.disconnectedCallback();
  }

  // ==================== Task 2: Rules CRUD ====================

  async loadRules() {
    this.rulesLoading = true;
    try {
      const [rulesRes, metricsRes, instancesRes, serversRes] = await Promise.all([
        authFetch("/api/alert-rules"),
        authFetch("/api/metrics/registry"),
        authFetch("/api/database/instances"),
        authFetch("/api/servers"),
      ]);
      if (!rulesRes.ok) throw new Error("加载规则失败");
      this.rules = await rulesRes.json();
      if (metricsRes.ok) {
        const data = await metricsRes.json();
        this.metricRegistry = Array.isArray(data) ? data : Object.values(data);
      }
      if (instancesRes.ok) {
        const data = await instancesRes.json();
        this.instances = Array.isArray(data) ? data : (data.instances || []);
      }
      if (serversRes.ok) {
        const data = await serversRes.json();
        this.servers = Array.isArray(data) ? data : (data.servers || []);
      }
    } catch (err: any) {
      this.error = err.message;
    } finally {
      this.rulesLoading = false;
    }
  }

  openRuleEditor() {
    this.activeAlertTab = "rules";
    this._onTabSwitch("rules");
    this._openRuleModal();
  }

  private _openRuleModal(rule?: AlertRule) {
    this.editingRule = rule || null;
    this.ruleForm = rule ? { ...rule, threshold_template: rule.threshold_template || undefined } : {
      name: '',
      description: '',
      metric_name: '',
      operator: '>',
      threshold: 0,
      duration_seconds: 60,
      severity: 'warning',
      enabled: true,
      threshold_type: 'static',
      silence_minutes: 5,
      db_types: null,
      instance_ids: null,
    };
    this.ruleFormError = '';
    this.showRuleModal = true;
  }

  private _closeRuleModal() {
    this.showRuleModal = false;
    this.editingRule = null;
    this.ruleForm = {};
    this.ruleFormError = '';
  }

  private async _onRuleSave(e: CustomEvent) {
    const { isEdit, id, body } = e.detail;
    this.ruleFormError = '';
    try {
      let res: Response;
      if (isEdit) {
        res = await authFetch(`/api/alert-rules/${id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
      } else {
        res = await authFetch('/api/alert-rules', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
      }
      if (!res.ok) {
        const err = await res.json();
        this.ruleFormError = err.error || '保存失败';
        return;
      }
      this._closeRuleModal();
      await this.loadRules();
    } catch (err: any) {
      this.ruleFormError = err.message;
    }
  }

  private async _deleteRule(rule: AlertRule) {
    if (!confirm(`确定删除规则「${rule.name}」？`)) return;
    try {
      const res = await authFetch(`/api/alert-rules/${rule.id}`, {
        method: 'DELETE',
      });
      if (!res.ok) throw new Error('删除失败');
      await this.loadRules();
    } catch (err: any) {
      this.error = err.message;
    }
  }

  private async _toggleRuleEnabled(rule: AlertRule) {
    const originalEnabled = rule.enabled;
    rule.enabled = !rule.enabled;
    this.requestUpdate();

    try {
      const res = await authFetch(`/api/alert-rules/${rule.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: rule.enabled }),
      });
      if (!res.ok) throw new Error('toggle failed');
    } catch (err) {
      rule.enabled = originalEnabled;
      this.requestUpdate();
      this._ruleToggleErrors = new Map(this._ruleToggleErrors).set(rule.id, '切换失败，已回滚');
      this.requestUpdate();
      setTimeout(() => {
        const next = new Map(this._ruleToggleErrors);
        next.delete(rule.id);
        this._ruleToggleErrors = next;
        this.requestUpdate();
      }, 3000);
    }
  }

  private _updateRuleForm(field: string, value: any) {
    this.ruleForm = { ...this.ruleForm, [field]: value };
    // Auto-fill db_types from selected metric
    if (field === 'metric_name' && value) {
      const metric = this.metricRegistry.find((m: any) => (m.id || m.metric_name) === value);
      if (metric && metric.db_types && metric.db_types.length > 0) {
        this.ruleForm = { ...this.ruleForm, db_types: metric.db_types };
      }
    }
  }

  private _renderRules() {
    if (this.rulesLoading) return html`<div class="loading">加载规则...</div>`;

    return html`
      <div class="card">
        <div class="card-header">
          <span class="card-title">告警规则 (${this.rules.length})</span>
          <button class="btn-primary" @click=${() => this._openRuleModal()}>
            ${icons['plus']} 新建规则
          </button>
        </div>

        ${this.rules.length > 0
          ? html`
              <div class="table-container">
                <table class="table">
                  <thead>
                    <tr>
                      <th style="width:36px;text-align:center;">#</th>
                      <th>名称 / 指标</th>
                      <th style="width:70px;text-align:center;">目标类型</th>
                      <th style="width:180px;">阈值</th>
                      <th style="width:60px;text-align:center;">等级</th>
                      <th style="width:55px;text-align:center;">静默</th>
                      <th style="width:60px;text-align:center;">状态</th>
                      <th style="width:100px;text-align:center;">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${this.rules.map(rule => html`
                      <tr>
                        <td style="color:var(--muted);font-size:11px;text-align:center;">${rule.id}</td>
                        <td>
                          <div style="font-weight:500;font-size:12px;">${rule.name}</div>
                          <div style="font-size:11px;color:var(--muted);margin-top:1px;">
                            <span class="type-badge" style="font-size:10px;">${rule.metric_name}</span>
                            ${(rule.db_types && rule.db_types.length > 0) ? html`<span style="margin-left:4px;">${rule.db_types.join(', ')}</span>` : ''}
                            ${rule.target_type === 'server' ? html`<span class="type-badge" style="margin-left:var(--space-xs);background:var(--ok-subtle);color:var(--ok);">server</span>` : ''}
                            ${rule.description ? html`<span style="margin-left:4px;">${rule.description.substring(0,40)}${rule.description.length>40?'...':''}</span>` : ''}
                          </div>
                        </td>
                        <td style="text-align:center;">
                          <span class="type-badge" style="background:${rule.target_type === 'server' ? 'var(--ok-subtle);color:var(--ok)' : 'var(--info-subtle);color:var(--info)'}">${rule.target_type === 'server' ? '服务器' : '实例'}</span>
                        </td>
                        <td>
                          ${rule.threshold_type === 'dynamic'
                            ? html`<span style="color:var(--accent-text);font-size:11px;font-weight:500;">动态基线</span>`
                            : rule.threshold_template
                              ? html`<div style="display:flex;gap:var(--space-xs);flex-wrap:wrap;">
                                  ${rule.threshold_template.warning != null ? html`<app-badge variant="warn">W&ge;${rule.threshold_template.warning}</app-badge>` : ''}
                                  ${rule.threshold_template.error != null ? html`<app-badge variant="danger">E&ge;${rule.threshold_template.error}</app-badge>` : ''}
                                  ${rule.threshold_template.critical != null ? html`<app-badge variant="danger">C&ge;${rule.threshold_template.critical}</app-badge>` : ''}
                                </div>`
                              : html`<span style="font-size:11px;color:var(--muted);">${rule.operator} ${rule.threshold}</span>`
                          }
                        </td>
                        <td style="text-align:center;">
                          <app-badge variant=${alertLevelVariant(rule.severity)}>${alertLevelLabel(rule.severity)}</app-badge>
                        </td>
                        <td style="font-size:11px;color:var(--muted);text-align:center;">${rule.silence_minutes ?? 5}m</td>
                        <td style="text-align:center;">
                          <label class="cfg-toggle" style="display:inline-flex;vertical-align:middle;" @click=${(e: Event) => e.stopPropagation()}>
                            <input type="checkbox" .checked=${rule.enabled} @change=${() => this._toggleRuleEnabled(rule)} />
                            <span class="slider"></span>
                          </label>
                        </td>
                        <td style="text-align:center;white-space:nowrap;">
                          <button class="btn-sm action-btn" @click=${() => this._openRuleModal(rule)}>编辑</button>
                          <button class="btn-sm danger action-btn" style="margin-left:var(--space-xs);" @click=${() => this._deleteRule(rule)}>删除</button>
                        </td>
                      </tr>
                    `)}
                  </tbody>
                </table>
              </div>
            `
          : html`
              <div class="empty" style="min-height: 200px;">
                <div class="empty__content">
                  <div class="empty__icon">${icons['settings']}</div>
                  <div class="empty__title">暂无告警规则</div>
                  <div class="empty__desc">点击「新建规则」创建第一条规则</div>
                </div>
              </div>
            `
        }
      </div>

      <alert-rule-editor .rule=${this.editingRule} .open=${this.showRuleModal}
        .metricRegistry=${this.metricRegistry} .instances=${this.instances} .servers=${this.servers}
        .error=${this.ruleFormError}
        @save=${this._onRuleSave} @close=${this._closeRuleModal}>
      </alert-rule-editor>
    `;
  }

  // ==================== Task 3: Escalation CRUD ====================

  async loadEscalationRules() {
    this.escalationLoading = true;
    try {
      const res = await authFetch("/api/alerts/escalation/rules");
      if (!res.ok) throw new Error("加载升级规则失败");
      this.escalationRules = await res.json();
    } catch (err: any) {
      this.error = err.message;
    } finally {
      this.escalationLoading = false;
    }
  }

  private _openEscalationModal(rule?: any) {
    this.editingEscalation = rule || null;
    this.ruleForm = rule ? { ...rule } : { from_level: 'warning', to_level: 'error', trigger_condition: 'timeout_minutes', trigger_value: 30, enabled: true };
    this.ruleFormError = '';
    this.showEscalationModal = true;
  }

  private _closeEscalationModal() {
    this.showEscalationModal = false;
    this.editingEscalation = null;
    this.ruleForm = {};
    this.ruleFormError = '';
  }

  private async _saveEscalationRule() {
    const form = this.ruleForm;
    if (!form.from_level || !form.to_level) {
      this.ruleFormError = '等级不能为空';
      return;
    }
    try {
      const body = {
        from_level: form.from_level,
        to_level: form.to_level,
        trigger_condition: form.trigger_condition || 'timeout_minutes',
        trigger_value: Number(form.trigger_value) || 30,
        enabled: form.enabled !== false,
      };
      let res: Response;
      if (this.editingEscalation) {
        res = await authFetch(`/api/alerts/escalation/rules/${this.editingEscalation.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
      } else {
        res = await authFetch('/api/alerts/escalation/rules', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
      }
      if (!res.ok) {
        const err = await res.json();
        this.ruleFormError = err.error || '保存失败';
        return;
      }
      this._closeEscalationModal();
      await this.loadEscalationRules();
    } catch (err: any) {
      this.ruleFormError = err.message;
    }
  }

  private async _toggleEscalation(rule: any) {
    try {
      const res = await authFetch(`/api/alerts/escalation/rules/${rule.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !rule.enabled }),
      });
      if (!res.ok) throw new Error('切换失败');
      await this.loadEscalationRules();
    } catch (err: any) {
      this.error = err.message;
    }
  }

  private async _deleteEscalation(rule: any) {
    if (!confirm(`确定删除该升级规则？`)) return;
    try {
      const res = await authFetch(`/api/alerts/escalation/rules/${rule.id}`, {
        method: 'DELETE',
      });
      if (!res.ok) throw new Error('删除失败');
      await this.loadEscalationRules();
    } catch (err: any) {
      this.error = err.message;
    }
  }

  private _renderEscalation() {
    if (this.escalationLoading) return html`<div class="loading">加载升级规则...</div>`;

    return html`
      <div class="card">
        <div class="card-header">
          <span class="card-title">升级规则 (${this.escalationRules.length})</span>
          <button class="btn-primary" @click=${() => this._openEscalationModal()}>
            ${icons['plus']} 新建规则
          </button>
        </div>

        ${this.escalationRules.length > 0
          ? html`
              <div class="table-container">
                <table class="table">
                  <thead>
                    <tr>
                      <th style="width:120px;text-align:center;">从等级</th>
                      <th style="width:40px;text-align:center;"></th>
                      <th style="width:120px;text-align:center;">到等级</th>
                      <th style="width:100px;text-align:center;">超时（分钟）</th>
                      <th style="width:70px;text-align:center;">状态</th>
                      <th style="width:140px;text-align:center;">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${this.escalationRules.map(rule => html`
                      <tr>
                        <td style="text-align:center;">
                          <app-badge variant=${alertLevelVariant(rule.from_level)}>${alertLevelLabel(rule.from_level)}</app-badge>
                        </td>
                        <td style="color:var(--muted);font-size:18px;text-align:center;">&rarr;</td>
                        <td style="text-align:center;">
                          <app-badge variant=${alertLevelVariant(rule.to_level)}>${alertLevelLabel(rule.to_level)}</app-badge>
                        </td>
                        <td style="text-align:center;">${rule.trigger_value ?? rule.timeout_minutes}</td>
                        <td style="text-align:center;">
                          <button class="status-badge-sm ${rule.enabled ? 'enabled' : 'disabled'}" style="border:none;cursor:pointer;" @click=${() => this._toggleEscalation(rule)}>
                            ${rule.enabled ? '启用' : '停用'}
                          </button>
                        </td>
                        <td style="text-align:center;">
                          <div class="actions">
                            <button class="btn-sm action-btn" @click=${() => this._openEscalationModal(rule)}>编辑</button>
                            <button class="btn-sm danger action-btn" @click=${() => this._deleteEscalation(rule)}>删除</button>
                          </div>
                        </td>
                      </tr>
                    `)}
                  </tbody>
                </table>
              </div>
            `
          : html`
              <div class="empty" style="min-height: 200px;">
                <div class="empty__content">
                  <div class="empty__icon">${icons['arrow-right']}</div>
                  <div class="empty__title">暂无升级规则</div>
                  <div class="empty__desc">点击「新建规则」创建升级策略</div>
                </div>
              </div>
            `
        }
      </div>

      ${this.showEscalationModal ? this._renderEscalationFormModal() : ''}
    `;
  }

  private _renderEscalationFormModal() {
    const form = this.ruleForm;
    const levels = alertLevelOptions([form.from_level, form.to_level].filter((level): level is string => typeof level === 'string'));

    return html`
      <app-dialog .open=${this.showEscalationModal} title="${this.editingEscalation ? '编辑升级规则' : '新建升级规则'}" @app-dialog-close=${() => this._closeEscalationModal()}>

          ${this.ruleFormError ? html`<div style="color: var(--danger); font-size: var(--text-base); margin-bottom: var(--space-md);">${this.ruleFormError}</div>` : ''}

          <app-form-field label="从等级">
            <select class="form-select" .value=${form.from_level || 'warning'} @change=${(e: any) => this._updateRuleForm('from_level', e.target.value)}>
              ${levels.map(l => html`<option value="${l}">${alertLevelLabel(l)}</option>`)}
            </select>
          </app-form-field>

          <app-form-field label="到等级">
            <select class="form-select" .value=${form.to_level || 'error'} @change=${(e: any) => this._updateRuleForm('to_level', e.target.value)}>
              ${levels.map(l => html`<option value="${l}">${alertLevelLabel(l)}</option>`)}
            </select>
          </app-form-field>

          <app-form-field label="超时时间（分钟）">
            <input type="number" class="form-input" .value=${form.trigger_value ?? 30} @input=${(e: any) => this._updateRuleForm('trigger_value', Number(e.target.value))} />
          </app-form-field>

          <div slot="footer" class="form-actions">
            <button class="btn" @click=${() => this._closeEscalationModal()}>取消</button>
            <button class="btn-primary" @click=${() => this._saveEscalationRule()}>保存</button>
          </div>
      </app-dialog>
    `;
  }

  // ==================== Task 3: Silence Periods CRUD ====================

  async loadSilencePeriods() {
    this.silenceLoading = true;
    try {
      const [silenceRes, instancesRes] = await Promise.all([
        authFetch("/api/silence"),
        authFetch("/api/database/instances"),
      ]);
      if (!silenceRes.ok) throw new Error("加载静默期失败");
      this.silencePeriods = await silenceRes.json();
      if (instancesRes.ok) {
        const data = await instancesRes.json();
        this.instances = Array.isArray(data) ? data : (data.instances || []);
      }
    } catch (err: any) {
      this.error = err.message;
    } finally {
      this.silenceLoading = false;
    }
  }

  private _openSilenceModal() {
    this.ruleForm = { instance_id: undefined as any, metric_name: '', duration_minutes: 30 };
    this.ruleFormError = '';
    this.showSilenceModal = true;
  }

  private _closeSilenceModal() {
    this.showSilenceModal = false;
    this.ruleForm = {};
    this.ruleFormError = '';
  }

  private async _createSilence() {
    const form = this.ruleForm;
    if (!form.instance_id || !form.metric_name) {
      this.ruleFormError = '实例和指标不能为空';
      return;
    }
    try {
      const body = {
        instance_id: Number(form.instance_id),
        metric_name: form.metric_name,
        duration_minutes: Number(form.duration_minutes) || 30,
      };
      const res = await authFetch('/api/silence', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const err = await res.json();
        this.ruleFormError = err.error || '创建失败';
        return;
      }
      this._closeSilenceModal();
      await this.loadSilencePeriods();
    } catch (err: any) {
      this.ruleFormError = err.message;
    }
  }

  private async _cancelSilence(s: any) {
    try {
      const res = await authFetch(`/api/silence/${s.id}`, {
        method: 'DELETE',
      });
      if (!res.ok) throw new Error('取消失败');
      await this.loadSilencePeriods();
    } catch (err: any) {
      this.error = err.message;
    }
  }

  private _formatSilenceRemaining(silencedUntil: string): string {
    const until = new Date(silencedUntil).getTime();
    const diff = until - Date.now();
    if (diff <= 0) return '已过期';
    const hours = Math.floor(diff / 3600000);
    const mins = Math.floor((diff % 3600000) / 60000);
    if (hours > 0) return `${hours}小时${mins}分钟`;
    return `${mins}分钟`;
  }

  private _renderSilence() {
    if (this.silenceLoading) return html`<div class="loading">加载静默期...</div>`;

    return html`
      <div class="card">
        <div class="card-header">
          <span class="card-title">静默期 (${this.silencePeriods.length})</span>
          <button class="btn-primary" @click=${() => this._openSilenceModal()}>
            ${icons['bell-off']} 新建静默
          </button>
        </div>

        ${this.silencePeriods.length > 0
          ? html`
              <div class="table-container">
                <table class="table">
                  <thead>
                    <tr>
                      <th style="width:40px;text-align:center;">ID</th>
                      <th style="width:140px;text-align:center;">实例</th>
                      <th style="width:140px;text-align:center;">指标</th>
                      <th style="width:160px;text-align:center;">静默到</th>
                      <th style="width:100px;text-align:center;">剩余时间</th>
                      <th style="width:80px;text-align:center;">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${this.silencePeriods.map(s => html`
                      <tr>
                        <td style="color:var(--muted);font-size:var(--text-sm);text-align:center;">${s.id}</td>
                        <td style="text-align:center;">
                          ${s.instance_name
                            ? html`<span class="instance-badge">${s.instance_name}</span>`
                            : html`<span style="color:var(--muted);">实例 #${s.instance_id}</span>`
                          }
                        </td>
                        <td style="text-align:center;"><span class="type-badge">${s.metric_name}</span></td>
                        <td style="font-size:var(--text-sm);text-align:center;">${s.silenced_until ? new Date(s.silenced_until).toLocaleString('zh-CN') : '—'}</td>
                        <td style="text-align:center;">
                          <span class="status-badge-sm ${this._formatSilenceRemaining(s.silenced_until) === '已过期' ? 'disabled' : 'enabled'}">
                            ${this._formatSilenceRemaining(s.silenced_until)}
                          </span>
                        </td>
                        <td style="text-align:center;">
                          <div class="actions">
                            <button class="btn-sm danger action-btn" @click=${() => this._cancelSilence(s)}>取消</button>
                          </div>
                        </td>
                      </tr>
                    `)}
                  </tbody>
                </table>
              </div>
            `
          : html`
              <div class="empty" style="min-height: 200px;">
                <div class="empty__content">
                  <div class="empty__icon">${icons['bell-off']}</div>
                  <div class="empty__title">暂无静默期</div>
                  <div class="empty__desc">创建静默期以临时屏蔽特定指标的告警</div>
                </div>
              </div>
            `
        }
      </div>

      ${this.showSilenceModal ? this._renderSilenceFormModal() : ''}
    `;
  }

  private _renderSilenceFormModal() {
    const form = this.ruleForm;

    return html`
      <app-dialog .open=${this.showSilenceModal} title="新建静默期" @app-dialog-close=${() => this._closeSilenceModal()}>

          ${this.ruleFormError ? html`<div style="color: var(--danger); font-size: var(--text-base); margin-bottom: var(--space-md);">${this.ruleFormError}</div>` : ''}

          <app-form-field label="实例">
            <select class="form-select" .value=${form.instance_id || ''} @change=${(e: any) => this._updateRuleForm('instance_id', e.target.value)}>
              <option value="">请选择实例</option>
              ${this.instances.map((inst: any) => html`<option value="${inst.id}">${inst.name} (${inst.db_type})</option>`)}
            </select>
          </app-form-field>

          <app-form-field label="指标名称">
            <input class="form-input" .value=${form.metric_name || ''} @input=${(e: any) => this._updateRuleForm('metric_name', e.target.value)} placeholder="例如：cpu_usage" />
          </app-form-field>

          <app-form-field label="静默时长（分钟）">
            <input type="number" class="form-input" .value=${form.duration_minutes ?? 30} @input=${(e: any) => this._updateRuleForm('duration_minutes', Number(e.target.value))} />
          </app-form-field>

          <div slot="footer" class="form-actions">
            <button class="btn" @click=${() => this._closeSilenceModal()}>取消</button>
            <button class="btn-primary" @click=${() => this._createSilence()}>创建</button>
          </div>
      </app-dialog>
    `;
  }

  // ==================== Task 4: Baselines ====================

  async loadBaselines() {
    this.baselinesLoading = true;
    try {
      const instancesRes = await authFetch("/api/database/instances");
      if (instancesRes.ok) {
        const data = await instancesRes.json();
        this.instances = Array.isArray(data) ? data : (data.instances || []);
      }
      // Don't auto-compute — user clicks button to trigger
      this.baselines = [];
    } catch (err: any) {
      this.error = err.message;
    } finally {
      this.baselinesLoading = false;
    }
  }

  async _computeAllBaselines() {
    this.baselineComputing = true;
    this.requestUpdate();
    try {
      const res = await authFetch('/api/baseline/compute', {
        method: 'POST',
      });
      if (!res.ok) throw new Error('计算失败');
      const result = await res.json();
      const nameMap = new Map<number, string>();
      for (const inst of this.instances) {
        nameMap.set(inst.id, inst.name);
      }
      this.baselines = (result.results || []).map((r: any) => ({
        ...r,
        instance_name: nameMap.get(r.instanceId) || `实例#${r.instanceId}`,
      }));
    } catch (err: any) {
      this.error = err.message;
    } finally {
      this.baselineComputing = false;
      this.requestUpdate();
    }
  }

  private _renderBaselines() {
    if (this.baselinesLoading) return html`<div class="loading">加载基线数据...</div>`;
    // v2 — no icon, clean empty state

    return html`
      <div class="card" data-baseline-v="2">
        <div class="card-header">
          <span class="card-title">指标基线</span>
          <button class="btn-primary" ?disabled=${this.baselineComputing} @click=${() => this._computeAllBaselines()}>
            ${this.baselineComputing ? html`${icons['loader']} 计算中...` : html`${icons['refresh']} 重新计算全部`}
          </button>
        </div>

        ${this.baselines.length > 0
          ? html`
              ${this.baselineComputing
                ? html`<div class="loading" style="min-height: 100px;">正在计算基线，请稍候...</div>`
                : html`
                    <div class="table-container">
                      <table class="table">
                        <thead>
                          <tr>
                            <th style="width:140px;text-align:center;">实例</th>
                            <th style="width:140px;text-align:center;">指标</th>
                            <th style="width:80px;text-align:center;">均值</th>
                            <th style="width:80px;text-align:center;">下限</th>
                            <th style="width:80px;text-align:center;">上限</th>
                            <th style="width:80px;text-align:center;">样本数</th>
                            <th style="width:160px;text-align:center;">计算时间</th>
                          </tr>
                        </thead>
                        <tbody>
                          ${this.baselines.map((b: any) => html`
                            <tr>
                              <td style="text-align:center;">
                                ${b.instance_name
                                  ? html`<span class="instance-badge">${b.instance_name}</span>`
                                  : html`<span style="color:var(--muted);">实例 #${b.instanceId}</span>`
                                }
                              </td>
                              <td style="text-align:center;"><span class="type-badge">${b.metricName || '—'}</span></td>
                              <td style="text-align:center;">${typeof b.mean === 'number' ? b.mean.toFixed(2) : '—'}</td>
                              <td style="color:var(--info);text-align:center;">${typeof b.lowerBound === 'number' ? b.lowerBound.toFixed(2) : '—'}</td>
                              <td style="color:var(--warn);text-align:center;">${typeof b.upperBound === 'number' ? b.upperBound.toFixed(2) : '—'}</td>
                              <td style="text-align:center;">${b.sampleCount || '—'}</td>
                              <td style="font-size:var(--text-sm);color:var(--muted);text-align:center;">${b.computedAt ? new Date(b.computedAt).toLocaleString('zh-CN') : '—'}</td>
                            </tr>
                          `)}
                        </tbody>
                      </table>
                    </div>
                  `
              }
            `
          : html`
              <div style="text-align:center;padding:var(--space-xl);color:var(--muted);">
                <div style="font-size: var(--text-md);font-weight:500;margin-bottom:var(--space-sm);">暂无基线数据</div>
                <div style="font-size: var(--text-sm);">点击上方「重新计算全部」为所有实例计算指标基线</div>
              </div>
            `
        }

        ${html`
          <div style="padding: var(--space-lg); border-top: 1px solid var(--border); background: var(--bg-elevated);">
            <div style="font-size: var(--text-sm); color: var(--muted);">
              <span style="display:inline-flex;align-items:center;width:14px;height:14px;vertical-align:middle;flex-shrink:0;">${icons['info']}</span> 基线调度：每天凌晨 2 点自动计算 | 每周日凌晨 3 点清理过期基线（保留 30 天）
            </div>
          </div>
        `}
      </div>
    `;
  }
}

try { customElements.define("alerts-page", AlertsPage); } catch {}
