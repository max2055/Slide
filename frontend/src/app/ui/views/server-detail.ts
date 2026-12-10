import { closeDetailCollection, detailResourceId, detailTabKeydown, openDetailCollection, readDetailTab, returnToResourceList, selectDetailTab, syncDetailFromHistory } from '../components/resource-detail-context.js';
import { hasListPermission } from '../components/resource-list-access.js';
import "../components/investigation-operation-context.ts";
import '../components/resource-investigation-links.js';
import type { ResourceInvestigationLinks } from '../components/resource-investigation-links.js';
import "../components/resource-metric-browser.js";
import type { HertzbeatViewer } from '../components/hertzbeat-viewer.js';
import { activeMetricDetailTab, metricDetailTabs, metricViewerMode, nativeMetricLink, openViewerHistory, type ViewerSelection } from '../components/hertzbeat-detail-navigation.js';
import '../components/hertzbeat-viewer.js';
import "../components/resource-collection-section.js";
import { type Overview, type OverviewItem, returnToDashboard } from './dashboard-model.js';
import { LitElement, html, css, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { repeat } from 'lit/directives/repeat.js';
import { icons } from "../../../icons.js";
import "../components/app-badge.js";
import "../components/app-card.js";
import "../components/app-dialog.js";
import "../components/app-empty-state.js";
import "../components/server-diagnostic-panel.js";
import { showToast } from "../components/app-toast-container.js";
import { authFetch } from "../../../api/index.js";
import { sharedBtnStyles } from "../../styles/shared-btn-styles.js";
import { resourceDetailHeaderStyles } from "../components/resource-detail-header-styles.js";
import { monitoringPresentation, readMonitoringSummaries, type MonitoringSummary } from '../components/resource-monitoring-status.js';
import { evidenceTime } from './health-score-state.js';
import type { HostedInstance, HostedInstancesResponse } from "../../../api/generated/public-api.js";
import type { ServerDiagnosticEvidence, ServerDiagnosticGroup } from "../components/server-diagnostic-panel.js";

interface ServerDetail {
  id: number;
  host: string;
  port: number;
  label: string | null;
  environment?: string | null;
  os_type: string;
  os_version?: string | null;
  credential_type: "password" | "key";
  status: "online" | "offline" | "error" | "unreachable";
  last_check_at: string | null;
  collection_enabled: number;
  created_at: string;
  updated_at: string;
}

const serverDetailTabs = [
  { key: "diagnostics", label: "诊断" },
  { key: "related", label: "关联资源" },
];
const serverDetailTabKeys = ['metrics', 'live', 'history', ...serverDetailTabs.map(tab => tab.key)];
const diagnosticGroups: Array<{ key: ServerDiagnosticGroup | null; label: string }> = [
  { key: null, label: "全部" },
  { key: "network", label: "网络现场" },
  { key: "processes", label: "进程" },
  { key: "services", label: "服务" },
  { key: "logs", label: "日志" },
];

@customElement("server-detail")
export class ServerDetailPage extends LitElement {
  @property({ attribute: false }) slideMonitoring = true;
  static override styles = [sharedBtnStyles, resourceDetailHeaderStyles, css`
    :host { display: block; animation: fade-in 0.3s ease-out; }
    @keyframes fade-in { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }
    @keyframes spinner { to { transform: rotate(360deg); } }

    .page {
      padding: 0;
      min-width: 0;
      max-width: 100%;
      overflow-x: hidden;
    }
    .loading { display:flex;align-items:center;justify-content:center;min-height:300px;color:var(--muted); }
    .loading-pulse { animation: pulse 1.5s ease-in-out infinite; }
    @keyframes pulse { 0%,100%{opacity:1} 50%{opacity:0.5} }

    .header {
      display:flex;justify-content:space-between;align-items:center;
      flex-wrap:wrap;gap:var(--space-md);min-width:0;
      margin-bottom:var(--space-md);padding-bottom:16px;border-bottom:1px solid var(--border);
    }
    .header-left { display:flex;align-items:center;gap:var(--space-lg);min-width:0;flex-wrap:wrap; }
    .header-left .btn svg { width:16px;height:16px;flex-shrink:0; }
    .title-copy { min-width:0; }

    .server-title { font-size:24px;font-weight:600;color:var(--text-strong);overflow-wrap:anywhere; }
    .server-subtitle { font-size:var(--text-sm);color:var(--muted);margin-top:var(--space-xs);overflow-wrap:anywhere; }

    .header-right { display:flex;align-items:center;gap:var(--space-md);min-width:0;flex-wrap:wrap; }
    .last-updated { font-size:var(--text-sm);color:var(--muted); }
    .tabs {
      display:flex;gap:var(--space-xs);margin-bottom:var(--space-xl);
      border-bottom:1px solid var(--border);overflow-x:auto;
    }
    .tab {
      padding:var(--space-md) var(--space-xl);font-size:var(--text-md);font-weight:500;
      color:var(--muted);background:transparent;border:none;
      border-bottom:2px solid transparent;cursor:pointer;white-space:nowrap;
    }
    .tab:hover { color:var(--text); }
    .tab.active { color:var(--accent-text);border-bottom-color:var(--accent); }

    .overview-grid { display:grid;grid-template-columns:2fr 1fr;gap:var(--space-md); }
    .overview-grid h2 { margin:0;font-size:16px; }
    .overview-grid h3 { font-size:14px;color:var(--text-strong); }
    .overview-grid p { font-size:14px;line-height:1.6;overflow-wrap:anywhere; }
    .overview-grid section + section { border-top:1px solid var(--border);margin-top:var(--space-md); }
    .overview-grid .btn { margin:var(--space-xs); }
    .resource-meta { font-size:12px;color:var(--muted);overflow-wrap:anywhere; }
    @media(max-width:800px) { .overview-grid { grid-template-columns:minmax(0,1fr); } }
    /* Status section */
    .status-grid {
      display:grid;grid-template-columns:repeat(2, minmax(0, 1fr));gap:var(--space-md);
    }
    .status-item {
      padding:var(--space-md) 0;
      border-bottom:1px solid var(--border);
    }
    .status-item:last-child { border-bottom:none; }
    .status-label { font-size:var(--text-sm);color:var(--muted);margin-bottom:var(--space-xs); }
    .status-value { font-size:var(--text-md);color:var(--text-strong);font-weight:500; }

    /* Config section */
    .config-grid {
      display:grid;grid-template-columns:repeat(2, minmax(0, 1fr));gap:var(--space-md);
    }
    .config-item { padding:var(--space-md) 0;border-bottom:1px solid var(--border); }
    .config-label { font-size:var(--text-sm);color:var(--muted);margin-bottom:var(--space-xs); }
    .config-value { font-size:var(--text-md);color:var(--text-strong); }

    /* Spinner for chart loading */
    .spinner { width:18px;height:18px;border:2px solid var(--border);border-top-color:var(--accent);border-radius:50%;animation:spinner 0.8s linear infinite;display:inline-block; }
    .hosted-card { display:block;margin-top:var(--space-lg);min-width:0; }
    .hosted-list { display:grid;gap:var(--space-sm);min-width:0; }
    .hosted-instance {
      display:grid;
      grid-template-columns:minmax(0, 1fr) auto auto;
      align-items:center;
      gap:var(--space-md);
      min-width:0;
      padding:var(--space-md) 0;
      border-bottom:1px solid var(--border);
    }
    .hosted-instance:last-child { border-bottom:0; }
    .hosted-copy { display:flex;flex-direction:column;gap:var(--space-xs);min-width:0; }
    .hosted-name { color:var(--text-strong);font-size:var(--text-md);font-weight:600;overflow-wrap:anywhere; }
    .hosted-meta { color:var(--muted);font-size:var(--text-xs);overflow-wrap:anywhere; }
    .hosted-badges { display:flex;align-items:center;justify-content:flex-end;gap:var(--space-sm);flex-wrap:wrap; }
    .hosted-error { display:flex;align-items:flex-start;justify-content:space-between;gap:var(--space-md);padding:var(--space-md);border:1px solid var(--danger);border-radius:var(--radius-sm);background:var(--danger-subtle);color:var(--danger);font-size:var(--text-sm);overflow-wrap:anywhere; }
    .hosted-skeleton { display:grid;gap:var(--space-sm); }
    .hosted-skeleton-row { min-height:52px;border-radius:var(--radius-sm); }
    .skeleton { background:var(--skeleton,var(--border));animation:pulse 1.5s ease-in-out infinite; }
    .hosted-instance .btn-ghost svg { width:16px;height:16px; }
    .header-right .btn svg,.header-right .btn-primary svg { width:16px;height:16px;flex-shrink:0; }

    @media (max-width: 600px) {
      :host { max-width:100%;overflow-x:hidden; }
      .header { align-items:flex-start; }
      .header-left,.header-right { width:100%;min-width:0; }
      .header-right { align-items:flex-start; }
      .last-updated { width:100%; }
      .status-grid,.config-grid { grid-template-columns:minmax(0, 1fr); }
      .status-item,.config-item { min-width:0; }
      .tabs { max-width:100%;flex-wrap:nowrap; }
      .server-title { font-size:22px; }
      .hosted-instance { grid-template-columns:minmax(0, 1fr);align-items:flex-start; }
      .hosted-badges { justify-content:flex-start; }
      .hosted-instance .btn-ghost { justify-self:start; }
    }
  `];

  @property({ type: Number }) serverId: number | null = null;
  @state() private server: ServerDetail | null = null;
  @state() private loading = true;
  @state() private error: string | null = null;
  @state() private activeTab = 'overview';
  @state() private hertzbeatBound = false;
  @state() private legacyMetricLink = false;
  @state() private lastUpdated: Date | null = null;
  @state() private detailReadError = '';
  @state() private isRefreshing = false;
  @state() private isInspecting = false;
  @state() private inspectionError = "";
  @state() private hostedInstances: HostedInstance[] = [];
  @state() private hostedInstancesLoading = false;
  @state() private hostedInstancesError: string | null = null;
  @state() private diagnostics: ServerDiagnosticEvidence | null = null;
  @state() private diagnosticsError: string | null = null;
  @state() private diagnosticsCollecting = false;
  @state() private diagnosticSection: ServerDiagnosticGroup | null = null;
  @state() private showCollectionDialog = false;
  private _navHandler: ((e: any) => void) | null = null;
  private contextVersion = 0;
  private overviewRequest = 0;
  private monitoringRequest = 0;
  @state() private monitoring: MonitoringSummary | null | undefined = undefined;
  @state() private overview: OverviewItem | null = null;
  @state() private overviewLoading = false;
  @state() private overviewError = '';
  private onPermissionsChanged = () => {
    ++this.contextVersion; ++this.overviewRequest; ++this.monitoringRequest;
    this.server = null; this.overview = null; this.monitoring = null; this.hostedInstances = []; this.diagnostics = null;
    this.showCollectionDialog = false;
    this.isInspecting = false; this.inspectionError = "";
    this.loading = false; this.isRefreshing = false; this.diagnosticsCollecting = false; this.diagnosticsError = null;
    this.error = '权限或登录状态已变更，请重新打开资源。';
  };
  private async loadMonitoring(id: number, version: number) {
    const request = ++this.monitoringRequest;
    ++this.overviewRequest;
    this.monitoring = undefined;
    this.overview = null; this.overviewError = ''; this.overviewLoading = false;
    const summary = await readMonitoringSummaries('server', [id]).catch(() => null);
    if (request !== this.monitoringRequest || version !== this.contextVersion || id !== this.serverId) return;
    this.monitoring = summary?.get(id) ?? null;
    if (this.slideMonitoring && this.monitoring?.source === 'slide') await this.loadOverview(id, version);
  }
  private async loadOverview(id: number, version = this.contextVersion) {
    const request = ++this.overviewRequest;
    const current = () => version === this.contextVersion && id === this.serverId && request === this.overviewRequest;
    this.overview = null; this.overviewError = ''; this.overviewLoading = true;
    try {
      const response = await authFetch(`/api/resources/server/${id}/overview`);
      if (!current()) return;
      if (!response.ok) throw new Error([401,403].includes(response.status) ? '无权读取资源概览' : '资源概览读取失败');
      const body: (Overview & { item?: OverviewItem }) = await response.json();
      if (!current()) return;
      const item = body.item ?? body.items?.find(row => row?.resource?.type === 'server' && row.resource.id === id);
      if (item && (!Array.isArray(item.gaps) || typeof item.status !== 'string' || typeof item.quality !== 'string' || !Number.isFinite(item.unresolvedAlerts))) throw new Error('资源概览格式异常');
      this.overview = item ?? null;
      if (!item) this.overviewError = '当前快照未包含此资源，状态无法确认。';
    } catch (error) { if (current()) this.overviewError = error instanceof Error ? error.message : '资源概览读取失败'; }
    finally { if (current()) this.overviewLoading = false; }
  }

  override firstUpdated() {
    this._navHandler = (e: any) => {
      if (e.detail.tab === "server-detail" && e.detail.serverId != null) {
        this.serverId = Number(e.detail.serverId);
      }
    };
    window.addEventListener("slide-navigate", this._navHandler);
    window.addEventListener('slide-permissions-loaded', this.onPermissionsChanged);
    window.addEventListener('slide-session-expired', this.onPermissionsChanged);
    window.addEventListener("popstate", this.onPopState);
    const id = detailResourceId("server");
    if (id !== null) this.serverId = id;
  }

  private syncTabFromUrl(id: number) {
    this.legacyMetricLink = nativeMetricLink('server', id);
    const explicit = new URLSearchParams(location.search).get("detailTab");
    this.showCollectionDialog = explicit === "collection";
    if (explicit && ["network", "processes", "services", "logs"].includes(explicit)) {
      this.activeTab = "diagnostics";
      this.diagnosticSection = explicit as ServerDiagnosticGroup;
      return;
    }
    if (explicit === "collection") {
      this.activeTab = "metrics";
      return;
    }
    this.activeTab = readDetailTab("server", id, serverDetailTabKeys);
  }

  override willUpdate(changed: Map<string, unknown>): void {
    if (changed.has("serverId")) {
      const id = this.serverId;
      if (id != null && Number.isInteger(id) && id > 0) {
        this.syncTabFromUrl(id);
        void this.loadServerContext(id);
      } else { this.onPermissionsChanged(); this.error = '服务器 ID 无效'; }
    }
  }

  override disconnectedCallback() {
    this.isInspecting = false; this.inspectionError = "";
    ++this.contextVersion; ++this.overviewRequest; ++this.monitoringRequest;
    window.removeEventListener('slide-permissions-loaded', this.onPermissionsChanged);
    window.removeEventListener('slide-session-expired', this.onPermissionsChanged);
    window.removeEventListener('popstate', this.onPopState);
    super.disconnectedCallback();
    if (this._navHandler) {
      window.removeEventListener("slide-navigate", this._navHandler);
      this._navHandler = null;
    }
  }

  private onPopState = () => {
    const id = detailResourceId('server');
    if (id !== null && id === this.serverId) {
      syncDetailFromHistory(this, this.showCollectionDialog, () => this.syncTabFromUrl(id));
    }
  };

  private async loadServerContext(id: number): Promise<void> {
    const version = ++this.contextVersion;
    this.isInspecting = false; this.inspectionError = "";
    this.server = null; this.hertzbeatBound = false; this.diagnostics = null; this.diagnosticsError = null;
    this.diagnosticsCollecting = false; this.isRefreshing = false;
    this.monitoring = undefined; this.overview = null; ++this.overviewRequest; ++this.monitoringRequest;
    this.lastUpdated = null; this.detailReadError = '';
    this.error = null;
    this.loading = true;
    void this.loadHostedInstances(id, version);
    await this.loadServer(id, version);
    if (version === this.contextVersion) {
      this.loading = false;
      if (this.server && !this.error) void this.loadMonitoring(id, version);
    }
  }

  private async loadServer(id: number, version = this.contextVersion) {
    const current = () => version === this.contextVersion && id === this.serverId;
    try {
      const res = await authFetch(`/api/servers/${id}`);
      if (!current()) return;
      if (res.ok) {
        const server = await res.json();
        if (current()) { this.server = server; this.lastUpdated = new Date(); }
      }
      else {
        if (current()) this.error = res.status === 401 || res.status === 403 ? '无权读取服务器详情' : '获取服务器详情失败';
      }
    } catch (err: any) {
      if (current()) this.error = err.message;
    }
  }

  private async loadHostedInstances(id: number, version = this.contextVersion): Promise<void> {
    const current = () => version === this.contextVersion && id === this.serverId;
    this.hostedInstances = [];
    this.hostedInstancesLoading = true;
    this.hostedInstancesError = null;
    try {
      const response = await authFetch(`/api/servers/${id}/instances`);
      if (!current()) return;
      if (!response.ok) {
        throw new Error(response.status === 401 || response.status === 403
          ? "没有权限查看该服务器托管的数据库实例"
          : "托管数据库实例加载失败");
      }
      const data: HostedInstancesResponse | null = await response.json();
      if (!current()) return;
      if (!Array.isArray(data?.instances) || data.instances.some(instance =>
        !instance || !Number.isSafeInteger(instance.instanceId) || instance.instanceId <= 0
        || typeof instance.name !== "string" || typeof instance.dbType !== "string"
      )) throw new Error("托管数据库实例返回格式异常");
      this.hostedInstances = data.instances;
    } catch (error) {
      if (current()) {
        this.hostedInstancesError = error instanceof Error ? error.message : "托管数据库实例加载失败";
      }
    } finally {
      if (current()) this.hostedInstancesLoading = false;
    }
  }

  private async collectDiagnostics() {
    if (!this.serverId || !this.server || this.diagnosticsCollecting || !hasListPermission('servers:manage')) return;
    const id = this.serverId, version = this.contextVersion;
    const current = () => version === this.contextVersion && id === this.serverId;
    this.diagnosticsCollecting = true;
    this.diagnosticsError = null;
    try {
      const response = await authFetch(`/api/servers/${id}/collect-diagnostics`, { method: "POST" });
      if (!current()) return;
      const body = await response.json().catch(() => ({}));
      if (!current()) return;
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
          this.diagnostics = null;
          throw new Error(response.status === 403 ? '没有采集诊断证据的权限' : '登录已失效');
        }
        throw new Error(body.error || "诊断采集失败");
      }
      // POST already returns the collected evidence. The legacy GET may collect
      // again on a cache miss, so neither navigation nor this action calls it.
      if (body.success !== true || !body.diagnostics || body.diagnostics.serverId !== id) throw new Error("诊断采集返回格式异常");
      this.diagnostics = body.diagnostics as ServerDiagnosticEvidence;
      showToast("诊断证据已更新", "success");
    } catch (error) {
      if (current()) {
        this.diagnosticsError = error instanceof Error ? error.message : "诊断采集失败";
        showToast(this.diagnosticsError, "error");
      }
    } finally {
      if (current()) this.diagnosticsCollecting = false;
    }
  }

  private async refreshCurrentTab() {
    if (!this.serverId || this.isRefreshing) return;
    this.isRefreshing = true;
    this.detailReadError = '';
    const serverId = this.serverId;
    const version = this.contextVersion;
    const current = () => version === this.contextVersion && serverId === this.serverId;
    const hostedRefresh = this.loadHostedInstances(serverId, version);
    try {
      const serverRes = await authFetch(`/api/servers/${serverId}`);
      if (!current()) return;
      if (!serverRes.ok) {
        this.detailReadError = serverRes.status === 401 || serverRes.status === 403 ? '无权读取服务器详情' : '服务器详情读取失败';
        if (serverRes.status === 401 || serverRes.status === 403) {
          this.onPermissionsChanged();
          this.error = this.detailReadError;
        }
        return;
      }
      const server = await serverRes.json();
      if (!current()) return;
      this.server = server;
      this.lastUpdated = new Date();
      // The legacy diagnostics GET collects on cache miss/expiry. A page refresh
      // must retain its original evidence/time instead of triggering collection.
      await Promise.all([
        this.loadMonitoring(serverId, version),
        this.renderRoot.querySelector<HertzbeatViewer>('hertzbeat-viewer')?.refresh(true),
        this.renderRoot.querySelector<ResourceInvestigationLinks>('resource-investigation-links')?.refreshRecentEvents(),
      ]);
    } catch {
      if (current()) this.detailReadError = '服务器详情读取失败';
    }
    finally {
      await hostedRefresh;
      if (current()) this.isRefreshing = false;
    }
  }

  private _goBack() { if (returnToResourceList('server')) return; if (returnToDashboard()) return;
    window.dispatchEvent(new CustomEvent("slide-navigate", {
      detail: { tab: "servers" },
    }));
  }

  private async _oneClickInspection() {
    if (!hasListPermission('servers:manage') || !this.serverId || !this.isConnected || this.isInspecting) return;
    const serverId = this.serverId, version = this.contextVersion;
    const current = () => this.isConnected && version === this.contextVersion && serverId === this.serverId;
    this.isInspecting = true;
    this.inspectionError = "";
    try {
      const res = await authFetch(`/api/servers/reports/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ server_id: serverId }),
      });
      if (!current()) return;
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        if (!current()) return;
        throw new Error(err.error || '生成巡检报告失败');
      }
      const receipt = await res.json().catch(() => null);
      if (!current()) return;
      const reportId = Number(receipt?.reportId ?? receipt?.id);
      const validReportId = Number.isSafeInteger(reportId) && reportId > 0 ? reportId : undefined;
      showToast(validReportId ? `巡检报告 #${validReportId} 已生成` : '巡检报告已生成', 'success');
      window.dispatchEvent(new CustomEvent("slide-navigate", {
        detail: validReportId ? { tab: "reports", reportId: validReportId } : { tab: "reports" },
      }));
    } catch (err) {
      if (current()) {
        this.inspectionError = err instanceof Error ? err.message : '生成巡检报告失败';
        showToast(this.inspectionError, 'error');
      }
    } finally {
      if (current()) this.isInspecting = false;
    }
  }

  private _viewInstance(instanceId: number) {
    window.dispatchEvent(new CustomEvent("slide-navigate", {
      detail: { tab: "instance-detail", id: instanceId },
    }));
  }

  private _setTab(tab: string, fromHistory = false, viewerSelection?: ViewerSelection) {
    selectDetailTab(this, this.activeTab, tab, () => {
      this.activeTab = tab;
      if (viewerSelection) openViewerHistory(this, 'server', this.serverId, viewerSelection);
    }, fromHistory);
  }

  private async openDiagnosticsTab() {
    this._setTab('diagnostics');
    await this.updateComplete;
    this.renderRoot.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')?.focus();
  }

  private _formatTimeAgo(date: Date | null): string {
    return date ? date.toLocaleString('zh-CN') : '尚未成功读取';
  }

  private _statusBadgeVariant(status: string) {
    switch (status) {
      case "online": return "ok";
      case "offline": return "muted";
      case "error": return "danger";
      case "unreachable": return "warn";
      default: return "muted";
    }
  }

  private _statusLabel(status: string) {
    switch (status) {
      case "online": return "在线";
      case "offline": return "离线";
      case "error": return "异常";
      case "unreachable": return "不可达";
      default: return status;
    }
  }

  // ── Render ──

  override render() {
    if (this.loading && !this.server) {
      return html`<div class="page"><div class="loading loading-pulse">加载中...</div></div>`;
    }
    if (this.error) {
      return html`<div class="page"><div class="loading" role="alert">${this.error}<button class="btn btn-refresh" @click=${() => this.serverId && this.loadServerContext(this.serverId)}>重试</button><button class="btn" @click=${this._goBack}>返回列表</button></div></div>`;
    }
    if (!this.server) {
      return html`<div class="page"><div class="loading">服务器不存在</div></div>`;
    }

    const legacyLink = this.slideMonitoring && this.legacyMetricLink;
    const activeTab = activeMetricDetailTab(this.activeTab, this.hertzbeatBound, legacyLink);
    const tabs = [...metricDetailTabs(this.hertzbeatBound, activeTab, this.slideMonitoring), ...serverDetailTabs];
    const monitor = monitoringPresentation(this.monitoring, this.overviewLoading ? undefined : this.overview);
    const monitorLabel = monitor.label;
    const slideOverview = this.slideMonitoring && this.monitoring?.source === 'slide' ? this.overview : null;
    const canManage = hasListPermission('servers:manage');
    const alertsHref = `/events?${new URLSearchParams({
      view: 'aggregate',
      resource: `server:${this.server.id}`,
      from: new Date(Date.now() - 24 * 3600_000).toISOString(),
      to: new Date().toISOString(),
      returnTo: location.pathname + location.search,
    })}`;
    const metaParts = [
      `${this.server.host}:${this.server.port}`,
      this.server.os_type || '',
      this.server.os_version ? `版本 ${this.server.os_version}` : '',
      monitor.sampleAt ? `最近有效样本 ${evidenceTime(monitor.sampleAt)}${monitor.sampleState === 'stale' ? ' · 已过期' : ''}` : '',
    ].filter(Boolean);
    const showStatusNote = slideOverview && (monitor.group === 'critical' || monitor.group === 'warning');
    return html`
      <div class="page">
        <div class="rd-header">
          <div class="rd-header__top">
            <div class="rd-header__identity">
              <button class="rd-back-btn" type="button" @click=${this._goBack} title="返回列表" aria-label="返回列表">${icons['chevron-left']}</button>
              <div class="rd-title-block">
                <div class="rd-title-row">
                  <h1 class="rd-title">${this.server.label || this.server.host}</h1>
                  <app-badge title=${monitor.reason} variant=${monitor.variant}>${monitorLabel}</app-badge>
                  ${showStatusNote ? html`<span class="rd-status-note">${monitor.reason}</span>`
                    : this.monitoring?.source === 'slide' && !slideOverview && this.overviewError ? html`<span class="rd-status-note" role="status">${this.overviewError}</span>` : nothing}
                  ${slideOverview && !slideOverview.gaps.includes('ALERTS_UNAVAILABLE') && !slideOverview.gaps.includes('ALERTS_FORBIDDEN') && slideOverview.unresolvedAlerts > 0
                    ? html`<a class="btn btn-sm" href=${alertsHref} title="查看该资源近 24 小时相关聚合事件（数量口径为当前全部未解决告警，可能与窗口内聚合事件条数不同）">未解决告警 ${slideOverview.alertsTruncated ? '至少 ' : ''}${slideOverview.unresolvedAlerts} · 近期事件</a>`
                    : nothing}
                </div>
                <div class="rd-meta">${metaParts.join(' · ')}</div>
              </div>
            </div>
            <div class="rd-actions">
              ${this.detailReadError ? html`<span class="rd-status-note" role="alert">${this.detailReadError}</span>` : nothing}
              ${this.inspectionError ? html`<span class="rd-status-note" role="alert">${this.inspectionError}</span>` : nothing}
              ${this.slideMonitoring ? html`<button class="btn" type="button" @click=${() => openDetailCollection(() => { this.showCollectionDialog = true; })} title=${canManage ? '编辑监控配置' : '查看监控配置（只读）'}>监控配置</button>` : nothing}
              ${canManage ? html`
                <button class="btn" aria-busy=${String(this.isInspecting)} @click=${() => this._oneClickInspection()} .disabled=${this.isInspecting}>${icons['clipboard']} ${this.isInspecting ? '生成巡检报告中…' : '生成巡检报告'}</button>
              ` : nothing}
              <button aria-busy=${String(this.isRefreshing)} title=${`详情读取时间：${this._formatTimeAgo(this.lastUpdated)}`} class="btn btn-refresh" @click=${this.refreshCurrentTab} .disabled=${this.isRefreshing}>刷新</button>
            </div>
          </div>

          <div class="rd-tabs-bar">
            <div class="rd-tabs" @keydown=${detailTabKeydown} role="tablist" aria-label="服务器详情页签">
              ${repeat(tabs, tab => tab.key, t => html`
                <button role="tab" aria-selected=${String(activeTab === t.key)} class="rd-tab ${activeTab === t.key ? "active" : ""}" @click=${() => { if (t.key !== activeTab) this._setTab(t.key); }}>
                  ${t.label}
                </button>
              `)}
            </div>
            <resource-investigation-links .monitoringEvents=${!this.slideMonitoring} resourceType="server" .resourceId=${this.serverId ?? this.server.id}></resource-investigation-links>
          </div>
        </div>

        <hertzbeat-viewer .resourceKind=${'server'} .resourceId=${this.serverId} .mode=${metricViewerMode(this.activeTab, legacyLink)}
          .fallback=${this.slideMonitoring ? html`<resource-metric-browser resourceType="server" .resourceId=${this.serverId} .slideMonitoring=${this.slideMonitoring} @open-collection-config=${() => openDetailCollection(() => { this.showCollectionDialog = true; })}></resource-metric-browser>` : undefined}
          @hertzbeat-binding=${(event: CustomEvent<boolean>) => { this.hertzbeatBound = event.detail; }}
          @hertzbeat-open-history=${(event: CustomEvent<ViewerSelection>) => this._setTab('history', false, event.detail)}></hertzbeat-viewer>
        ${this._renderTabContent()}
        ${this.slideMonitoring ? html`<app-dialog .open=${this.showCollectionDialog} size="xl" title=${`${this.server.label || this.server.host} · 监控配置`} @app-dialog-close=${(e: Event) => this.closeCollectionDialog(e)}>
          ${this.showCollectionDialog ? html`<resource-collection-section mode="edit" resourceType="server" .resourceId=${this.serverId ?? this.server.id}></resource-collection-section>` : nothing}
        </app-dialog>` : nothing}
      </div>
    `;
  }

  private closeCollectionDialog(e?: Event) {
    e?.preventDefault();
    closeDetailCollection(this, () => { this.showCollectionDialog = false; void this.refreshCurrentTab(); });
  }

  private _renderTabContent() {
    switch (this.activeTab) {
      case "diagnostics": return this._renderDiagnosticSection(this.diagnosticSection);
      case "related": return this._renderRelatedResources();
      default: return nothing;
    }
  }

  private _renderDiagnosticSection(section: ServerDiagnosticGroup | null) {
    const canCollect = hasListPermission('servers:manage');
    return html`
      <app-card>
        <div slot="header" style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:var(--space-sm);width:100%;">
          <span>服务器现场诊断证据（按需 SSH 快照）</span>
          <button class="btn-primary btn-sm" type="button" @click=${this.collectDiagnostics} .disabled=${this.diagnosticsCollecting || !canCollect} title=${canCollect ? '主动采集诊断证据' : '需要服务器管理权限'}>
            ${this.diagnosticsCollecting ? "采集中…" : "采集诊断证据"}
          </button>
        </div>
        <div role="group" aria-label="诊断维度切换" style="display:flex;flex-wrap:wrap;gap:var(--space-xs);margin-bottom:var(--space-md);">
          ${diagnosticGroups.map(group => html`
            <button type="button" class=${group.key === section ? 'btn-primary btn-sm' : 'btn btn-sm'} aria-pressed=${String(group.key === section)}
              @click=${() => { this.diagnosticSection = group.key; }}>${group.label}</button>
          `)}
        </div>
        <server-diagnostic-panel
          .evidence=${this.diagnostics}
          .loading=${this.diagnosticsCollecting}
          .error=${this.diagnosticsError}
          .sectionFilter=${section}
          .canCollect=${canCollect}
        ></server-diagnostic-panel>
      </app-card>
    `;
  }

  private _renderRelatedResources() {
    return html`
      <app-card>
        <span slot="header">关联资源</span>
        ${this._renderHostedInstances()}
      </app-card>
    `;
  }

  private _renderHostedInstances() {
    if (this.hostedInstancesLoading) {
      return html`
        <div class="hosted-skeleton" aria-label="托管数据库实例加载中">
          <div class="hosted-skeleton-row skeleton"></div>
          <div class="hosted-skeleton-row skeleton"></div>
        </div>
      `;
    }
    if (this.hostedInstancesError) {
      return html`
        <div class="hosted-error" role="alert">
          <span>${this.hostedInstancesError}</span>
          <button class="btn" type="button" @click=${() => this.serverId && this.loadHostedInstances(this.serverId)}>重试</button>
        </div>
      `;
    }
    if (this.hostedInstances.length === 0) {
      return html`
        <app-empty-state
          title="暂无托管实例"
          description="当前服务器没有已知的数据库实例关联关系"
          icon="database"
        ></app-empty-state>
      `;
    }
    return html`
      <div class="hosted-list">
        ${this.hostedInstances.map((instance) => html`
          <div class="hosted-instance">
            <div class="hosted-copy">
              <span class="hosted-name">${instance.name}</span>
              <span class="hosted-meta">${instance.dbType.toUpperCase()} · ${instance.environment || '未标注环境'} · ${instance.status}</span>
            </div>
            <div class="hosted-badges">
              <app-badge variant="info">${this._roleLabel(instance.role)}</app-badge>
              <app-badge variant=${this._healthVariant(instance.healthStatus)}>${instance.healthStatus}</app-badge>
            </div>
            <button
              class="btn-ghost"
              type="button"
              data-instance-id=${instance.instanceId}
              title="查看实例详情"
              aria-label="查看 ${instance.name} 详情"
              @click=${() => this._viewInstance(instance.instanceId)}
            >${icons['chevron-right']}</button>
          </div>
        `)}
      </div>
    `;
  }

  private _healthVariant(status: string): "ok" | "danger" | "warn" | "muted" {
    if (status === "healthy") return "ok";
    if (status === "critical") return "danger";
    if (status === "warning") return "warn";
    return "muted";
  }

  private _roleLabel(role: string): string {
    const labels: Record<string, string> = {
      standalone: "独立节点",
      primary: "主节点",
      replica: "副本",
      shard: "分片",
      arbiter: "仲裁节点",
      unknown: "未知角色",
    };
    return labels[role] || role;
  }
}

if (!customElements.get("server-detail")) {
  customElements.define("server-detail", ServerDetailPage);
}
