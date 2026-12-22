import { monitoringFilter, monitoringOptions } from '../components/resource-monitoring-status.js';
import { captureListReturn, restoredListState } from '../components/resource-detail-context.js';
import { hasListPermission } from '../components/resource-list-access.js';
import { readCurrentPermissions } from '../permissions.js';
import "../components/resource-editor-shell.js";
import "../components/resource-metrics-table.js";
import type { ResourceMetricsTable } from "../components/resource-metrics-table.js";
import { sharedFieldStyles } from "../../styles/shared-field-styles.ts";
import { LitElement, html, css, nothing } from "lit";
import { sharedBtnStyles } from "../../styles/shared-btn-styles.ts";
import { sharedResourceToolbarStyles } from "../../styles/shared-resource-toolbar-styles.ts";
import { customElement, property, state } from "lit/decorators.js";
import "../components/app-dialog.js";
import "../components/app-form-field.js";
import "../components/app-badge.js";
import "../components/app-empty-state.js";
import "../components/app-data-table.js";
import "../components/app-card.js";
import "../components/app-ssh-auth-selector.js";
import "../components/hertzbeat-adopt-dialog.js";
import { icons } from "../../../icons.js";
import { authFetch } from "../../../api/index.js";
import type { HertzBeatResourceSummary } from "../../../api/generated/public-api.js";
import { showToast } from "../components/app-toast-container.js";
import {
  appendMonitorOverrides,
  buildDeleteQuery,
  describeResourceSyncActionToast,
  describeSyncToast,
  EMPTY_HERTZBEAT_CAPABILITIES,
  fetchHertzBeatCapabilities,
  fetchHertzBeatUnclaimedCounts,
  formatHertzBeatSyncError,
  formatUnclaimedCountHint,
  hertzbeatSyncBadge,
  isHertzBeatBound,
  validateMonitorOverrides,
  type HertzBeatCapabilitiesState,
  type HertzBeatSyncOutcomeDto,
  type HertzBeatUnclaimedKindCount,
} from "../components/hertzbeat-resource-helpers.js";
import { SERVER_ENVIRONMENT_OPTIONS } from './server-environment.js';

interface ServerRow {
  id: number;
  host: string;
  port: number;
  label: string | null;
  os_type: string;
  os_version?: string | null;
  credential_type: "password" | "key";
  status: "online" | "offline" | "error" | "unreachable";
  last_check_at: string | null;
  collection_enabled: boolean;
  created_at: string;
  updated_at: string;
  host_key_fingerprint: string;
  ssh_trust_mode?: string | null;
  environment?: string | null;
  related_instance_count?: number;
  hasCredential?: boolean;
  credentialUsable?: boolean;
  hertzbeat?: HertzBeatResourceSummary;
}

type EditCredentialState = "saved" | "unusable" | "unsaved";

function resolveEditCredentialState(
  server: Pick<ServerRow, "hasCredential" | "credentialUsable"> | null | undefined,
): EditCredentialState {
  if (server?.hasCredential === false) return "unsaved";
  if (server?.hasCredential === true && server?.credentialUsable === false) return "unusable";
  return "saved";
}

interface ServerFormData {
  host_key_fingerprint?: string;
  ssh_trust_mode?: string;
  host: string;
  port: number;
  label: string;
  environment: string;
  os_type: string;
  credential_type: "password" | "key";
  credential_username: string;
  credential_value: string;
}

const CANONICAL_OS_OPTIONS = [
  { value: "kylin", label: "Kylin OS" },
  { value: "rhel", label: "Red Hat Enterprise Linux" },
  { value: "centos", label: "CentOS" },
] as const;

function canonicalOsLabel(value: string | null | undefined): string {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (normalized.startsWith("kylin")) return "Kylin OS";
  if (normalized.startsWith("rhel") || normalized.startsWith("redhat") || normalized.startsWith("red hat")) return "Red Hat Enterprise Linux";
  if (normalized.startsWith("centos")) return "CentOS";
  return value || "未知";
}

function canonicalOsKey(value: string | null | undefined): "kylin" | "rhel" | "centos" | "unknown" {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (normalized.startsWith("kylin")) return "kylin";
  if (normalized.startsWith("rhel") || normalized.startsWith("redhat") || normalized.startsWith("red hat")) return "rhel";
  if (normalized.startsWith("centos")) return "centos";
  return "unknown";
}

@customElement("servers-page")
export class ServersPage extends LitElement {
  static styles = [sharedFieldStyles, sharedBtnStyles, sharedResourceToolbarStyles, css`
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

    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: var(--radius-md);
      overflow: hidden;
    }

    /* Form styles */
    .form-input,
    .form-select,
    .form-textarea {
      width: 100%;
      box-sizing: border-box;
      padding: var(--space-md) var(--space-md);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      font-size: var(--text-base);
      color: var(--text);
      background: var(--card);
      transition: all 0.15s ease;
    }

    .form-input:focus,
    .form-select:focus,
    .form-textarea:focus {
      outline: none;
      border-color: var(--accent);
      box-shadow: 0 0 0 3px var(--accent-subtle);
    }

    .form-textarea {
      resize: none;
      min-height: 80px;
    }

    /* Override browser autofill light-blue background */
    .form-input:-webkit-autofill,
    .form-input:-webkit-autofill:hover,
    .form-input:-webkit-autofill:focus {
      -webkit-box-shadow: 0 0 0 30px var(--card, #fff) inset !important;
      -webkit-text-fill-color: var(--text, #1a1a1e) !important;
      caret-color: var(--text, #1a1a1e);
      transition: background-color 5000s ease-in-out 0s;
    }

    .actions {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--space-xs);
      justify-content: center;
    }

    /* Loading state */
    .loading {
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 300px;
      color: var(--muted);
    }

    /* Dialog form */
    .form-grid {
      display: grid;
      gap: var(--space-md);
      --app-form-field-label-width: 160px;
    }

    .form-row {
      display: contents;
    }

    .form-grid app-form-field {
      margin-bottom: 0;
    }

    .dialog-footer {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: var(--space-md);
      padding: var(--space-lg) var(--space-xl);
      border-top: 1px solid var(--border);
    }

    .dialog-footer-right {
      display: flex;
      gap: var(--space-md);
      align-items: center;
    }

    .test-result {
      margin-top: var(--space-sm);
      padding: var(--space-md) var(--space-md);
      border-radius: var(--radius-sm);
      font-size: var(--text-base);
      display: flex;
      align-items: center;
      gap: var(--space-sm);
    }

    .test-result.success {
      background: var(--ok-subtle);
      color: var(--ok);
    }

    .test-result.error {
      background: var(--danger-subtle);
      color: var(--danger);
    }

    details.advanced-monitor {
      border-top: 1px solid var(--border);
      padding-top: var(--space-md);
      margin-top: var(--space-sm);
    }
    details.advanced-monitor summary {
      cursor: pointer;
      font-size: var(--text-sm);
      font-weight: 600;
      color: var(--text-strong);
    }
    details.advanced-monitor[open] summary {
      margin-bottom: var(--space-md);
    }
    .monitor-note {
      margin: var(--space-xs) 0 0;
      font-size: var(--text-xs);
      color: var(--muted);
      line-height: 1.5;
    }
    .monitor-note--warn { color: var(--warn); }
    .delete-option {
      display: flex;
      align-items: flex-start;
      gap: var(--space-sm);
      margin-top: var(--space-md);
      padding: var(--space-sm) var(--space-md);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--bg-elevated);
      text-align: left;
      font-size: var(--text-sm);
      color: var(--text);
      cursor: pointer;
    }
    .delete-option input { margin-top: 3px; flex-shrink: 0; }
    .delete-option small { display: block; color: var(--muted); font-size: var(--text-xs); margin-top: 2px; }

  `];

  @state() private searchResultCount = 0;
  @state() private _servers: ServerRow[] = [];
  @state() private _searchQuery = restoredListState('server')?.state.search ?? "";
  @state() private _loading = true;
  @state() private inventoryError = "";
  private inventoryRequest = 0;
  private editorRequest = 0;
  @state() private _showDialog = false;
  @state() private _editingId: number | null = null;
  @state() private _showDeleteDialog = false;
  @state() private _deletingServer: ServerRow | null = null;
  @state() private _isDeleting = false;
  @state() private _deleteError = "";
  @state() private _testingServerId: number | null = null;
  @state() private _syncingServerId: number | null = null;
  @state() private _testingConnection = false;
  @state() private _isSubmitting = false;
  @state() private _form: ServerFormData = {
    host: "",
    port: 22,
    label: "",
    environment: "unknown",
    os_type: "centos",
    credential_type: "password",
    credential_username: "",
    credential_value: "",
  };
  /** True only after the user changes the operating-system control. */
  private _osTouched = false;
  private _editOriginalCredentialUsername = "";
  /**
   * Unknown or empty os_type captured when this edit opened.
   * Stays selectable after the user picks kylin, rhel, or centos, until the
   * dialog closes or a supported type is saved.
   */
  @state() private _editOriginalOs: string | null = null;
  @state() private _testConnectionMessage = "";
  @state() private _testConnectionSuccess: boolean | null = null;
  @state() private _osFilter = restoredListState('server')?.state.os ?? "all";
  @state() private _connectionFilter = restoredListState('server')?.state.status ?? 'all';
  @state() private _statusFilter = monitoringFilter(restoredListState('server')?.state.monitoring);
  @state() private _environmentFilter = restoredListState('server')?.state.environment ?? "all";
  @state() private _relationFilter = restoredListState('server')?.state.relation ?? "all";

  @state() private metricRefreshVersion = 0;
  @state() private metricsLoading = false;
  @state() private canManageServerEditor = false;
  @state() private hertzbeatCapabilities: HertzBeatCapabilitiesState = { ...EMPTY_HERTZBEAT_CAPABILITIES };
  @state() private unclaimedCount: HertzBeatUnclaimedKindCount | null = null;
  @state() private showAdoptDialog = false;
  @state() private monitorInterval = '60';
  @state() private monitorHost = '';
  @state() private monitorPort = '';
  @state() private advancedMonitorOpen = false;
  @state() private deleteRemote = true;
  @state() private canForceLocalDelete = false;
  private initialMonitorOverrides = { interval: '60', host: '', port: '' };
  private _editingServer: ServerRow | null = null;

  private openColumnSettings() {
    this.renderRoot.querySelector<ResourceMetricsTable>('resource-metrics-table')?.openColumnSettings();
  }

  private unclaimedCountRequest = 0;

  private readonly listAccessChanged = (event: Event) => {
    this.inventoryRequest++;
    this.editorRequest++;
    this.unclaimedCountRequest++;
    this._servers = [];
    this.unclaimedCount = null;
    this.metricsLoading = false;
    this.canManageServerEditor = false;
    if (this._editingId !== null) {
      this._editingId = null;
      this._editingServer = null;
      this._showDialog = false;
    }
    this._deletingServer = null;
    this._showDeleteDialog = false;
    if (event.type === 'slide-permissions-loaded' && hasListPermission('servers:view')) {
      void this._loadServers();
    } else {
      this._loading = false;
      this.inventoryError = '无法读取服务器清单，请确认登录和查看权限';
    }
  };
  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener('slide-permissions-loaded', this.listAccessChanged);
    window.addEventListener('slide-session-expired', this.listAccessChanged);
  }
  override disconnectedCallback() {
    this.inventoryRequest++;
    this.editorRequest++;
    this.unclaimedCountRequest++;
    window.removeEventListener('slide-permissions-loaded', this.listAccessChanged);
    window.removeEventListener('slide-session-expired', this.listAccessChanged);
    super.disconnectedCallback();
  }

  override firstUpdated() {
    this._loadServers();
  }

  async refreshReadData() { await this._loadServers(true); }

  private async _refreshUnclaimedCount() {
    const request = ++this.unclaimedCountRequest;
    if (!this.hertzbeatCapabilities.managedInventory || !this.canManageServerEditor) {
      this.unclaimedCount = null;
      return;
    }
    const counts = await fetchHertzBeatUnclaimedCounts();
    if (request !== this.unclaimedCountRequest || !this.isConnected) return;
    this.unclaimedCount = counts?.server ?? null;
  }

  private async _loadServers(background = false) {
    const request = ++this.inventoryRequest;
    this.canManageServerEditor = false;
    const management = readCurrentPermissions().then(permissions =>
      ['servers:manage', 'servers:*', '*:manage', '*'].some(permission => permissions.includes(permission)), () => false);
    void management.then(allowed => {
      if (request === this.inventoryRequest) this.canManageServerEditor = allowed;
    });
    if (background !== true || this._servers.length === 0) this._loading = true;
    this.inventoryError = '';
    let failure = '服务器清单读取失败';
    try {
      const serversRes = await authFetch("/api/servers", { signal: AbortSignal.timeout(15000) });
      if (request !== this.inventoryRequest) return;
      if (serversRes.status === 401) {
        showToast("请先登录", "warning");
        window.dispatchEvent(new CustomEvent("slide-navigate", { detail: { tab: "chat" } }));
        return;
      }
      if (!serversRes.ok) {
        if (serversRes.status === 403) failure = '无法读取服务器清单，请确认查看权限';
        throw new Error();
      }
      const servers = await serversRes.json();
      if (!Array.isArray(servers)) throw new Error();
      if (request !== this.inventoryRequest) return;
      this._servers = servers;
      const capabilities = await fetchHertzBeatCapabilities();
      if (request !== this.inventoryRequest) return;
      this.hertzbeatCapabilities = capabilities;
      if (capabilities.managedInventory) {
        void management.then(allowed => {
          if (request !== this.inventoryRequest || !this.isConnected) return;
          if (allowed) {
            void this._refreshUnclaimedCount();
          } else {
            this.unclaimedCountRequest++;
            this.unclaimedCount = null;
          }
        });
      } else {
        this.unclaimedCountRequest++;
        this.unclaimedCount = null;
      }
      const url = new URL(location.href), editId = Number(url.searchParams.get('edit'));
      const edit = this._servers.find(server => server.id === editId);
      if (url.searchParams.has('edit') && !this._showDialog) {
        const allowed = edit && await management;
        if (request !== this.inventoryRequest) return;
        url.searchParams.delete('edit');
        history.replaceState(history.state, '', url);
        if (allowed && edit && !this._showDialog) {
          await this._openEditDialog(edit);
        }
      }
      this.metricRefreshVersion++;
    } catch {
      if (request !== this.inventoryRequest) return;
      this._servers = [];
      this.unclaimedCountRequest++;
      this.unclaimedCount = null;
      this.inventoryError = failure;
    } finally {
      if (request === this.inventoryRequest) this._loading = false;
    }
  }

  private _openAddDialog() {
    this._editingId = null;
    this._editingServer = null;
    this.monitorInterval = '60';
    this.monitorHost = '';
    this.monitorPort = '';
    this.advancedMonitorOpen = false;
    this.initialMonitorOverrides = { interval: '60', host: '', port: '' };
    this._osTouched = false;
    this._editOriginalOs = null;
    this._form = {
      host: "",
      port: 22,
      label: "",
      environment: "unknown",
      os_type: "centos",
      credential_type: "password",
      credential_username: "",
      credential_value: "",
    };
    this._editInitialForm = { ...this._form };
    this._testConnectionMessage = "";
    this._testConnectionSuccess = null;
    this._testingConnection = false;
    this._showDialog = true;
  }

  private async _openEditDialog(server: ServerRow) {
    const request = ++this.editorRequest;
    this._editingId = server.id;
    this._editingServer = server;
    const bound = isHertzBeatBound(server.hertzbeat);
    this.monitorInterval = bound ? '60' : String(server.hertzbeat?.collectionInterval ?? 60);
    this.monitorHost = server.hertzbeat?.monitorHost ?? '';
    this.monitorPort = server.hertzbeat?.monitorPort ? String(server.hertzbeat.monitorPort) : '';
    this.advancedMonitorOpen = Boolean(this.monitorHost || this.monitorPort || (!bound && this.monitorInterval !== '60'));
    this.initialMonitorOverrides = { interval: this.monitorInterval, host: this.monitorHost, port: this.monitorPort };
    // Fetch detail to get credential_username (stripped from list response)
    let credentialUsername = "";
    let hasCredential = server.hasCredential;
    let credentialUsable = server.credentialUsable;
    try {
      const res = await authFetch(`/api/servers/${server.id}`);
      if (res.ok) {
        const detail = await res.json();
        credentialUsername = detail.credential_username || "";
        if (typeof detail.hasCredential === "boolean") hasCredential = detail.hasCredential;
        if (typeof detail.credentialUsable === "boolean") credentialUsable = detail.credentialUsable;
      }
    } catch { /* fall back to empty */ }
    if (request !== this.editorRequest || this._editingId !== server.id) return;
    this._editingServer = {
      ...server,
      ...(hasCredential !== undefined ? { hasCredential } : {}),
      ...(credentialUsable !== undefined ? { credentialUsable } : {}),
    };

    const originalOsType = server.os_type ?? "";
    const recognized = canonicalOsKey(originalOsType);
    this._osTouched = false;
    this._editOriginalOs = recognized === "unknown" ? originalOsType : null;
    this._editOriginalCredentialUsername = credentialUsername;
    this._form = {
      host: server.host,
      port: server.port,
      label: server.label || "",
      environment: server.environment ?? "unknown",
      // Recognized families keep their existing option. Unknown and empty
      // values stay as stored so the control does not present CentOS.
      os_type: recognized === "unknown" ? originalOsType : recognized,
      host_key_fingerprint: server.host_key_fingerprint || undefined,
      ssh_trust_mode: server.ssh_trust_mode || (server.host_key_fingerprint ? "pinned" : "pending"),
      credential_type: server.credential_type,
      credential_username: credentialUsername,
      credential_value: "",
    };
    this._editInitialForm = { ...this._form };
    this._testConnectionMessage = "";
    this._testConnectionSuccess = null;
    this._testingConnection = false;
    this._showDialog = true;
  }

  private _editInitialForm: ServerFormData | null = null;

  private _hasBasicFormChanges(): boolean {
    if (!this._editInitialForm) return false;
    const baseChanged = (['host', 'port', 'label', 'environment', 'os_type', 'host_key_fingerprint', 'ssh_trust_mode', 'credential_type', 'credential_username', 'credential_value'] as const)
      .some((key) => this._form[key] !== this._editInitialForm![key]);
    return baseChanged
      || this.monitorInterval.trim() !== this.initialMonitorOverrides.interval.trim()
      || this.monitorHost.trim() !== this.initialMonitorOverrides.host.trim()
      || this.monitorPort.trim() !== this.initialMonitorOverrides.port.trim();
  }

  private _closeDialog() {
    if (this._isSubmitting) return;
    this._confirmEditorLeave(() => this._finishCloseDialog());
  }
  private _confirmEditorLeave(action: () => void) {
    if (this._hasBasicFormChanges()) {
      if (typeof window.confirm === 'function' && !/jsdom/i.test(window.navigator?.userAgent ?? '')) {
        try {
          if (window.confirm('基本连接信息有未保存的更改，确定放弃并离开吗？') === false) return;
        } catch {
          // Ignore unimplemented confirm dialogs in headless DOM runners.
        }
      }
    }
    action();
  }
  private async _finishCloseDialog() {
    const id = this._editingId;
    this._showDialog = false;
    this._editingId = null;
    this._editingServer = null;
    this._editOriginalOs = null;
    this._testConnectionMessage = "";
    this._testConnectionSuccess = null;
    await this.updateComplete;
    const table = this.renderRoot.querySelector<ResourceMetricsTable>('resource-metrics-table');
    await table?.updateComplete;
    await (table?.renderRoot.querySelector('app-data-table') as LitElement | null)?.updateComplete;
    if (id) await table?.focusEditAction(id);
    else this.renderRoot.querySelector<HTMLElement>('.resource-action--add')?.focus();
  }

  private _isCanonicalOs(value: string): boolean {
    return CANONICAL_OS_OPTIONS.some((option) => option.value === value);
  }

  private _shouldSendEditedOsType(): boolean {
    if (!this._osTouched) return false;
    return this._isCanonicalOs(this._form.os_type);
  }

  private _onOsChange = (event: Event) => {
    this._osTouched = true;
    this._updateForm("os_type", (event.target as HTMLSelectElement).value);
  };

  private _updateForm<K extends keyof ServerFormData>(field: K, value: ServerFormData[K]) {
    this._form = { ...this._form, [field]: value };
  }

  private async _handleSubmit() {
    if (this._isSubmitting) return;

    const allowEmptyAdoptedUsername = Boolean(
      this._editingId !== null && this._editingServer?.hertzbeat?.ownership === 'adopted'
      && !this._editOriginalCredentialUsername && !this._form.credential_value,
    );
    if (!this._form.host || (!this._form.credential_username && !allowEmptyAdoptedUsername)) {
      showToast("请填写主机地址和SSH用户名", "warning");
      return;
    }
    if (!this._editingId && !this._form.credential_value) {
      showToast("请输入SSH密码或私钥", "warning");
      return;
    }
    const isEdit = this._editingId !== null;
    const bound = isEdit && isHertzBeatBound(this._editingServer?.hertzbeat);
    const overrideError = validateMonitorOverrides(bound ? '60' : this.monitorInterval, this.monitorPort, this.monitorHost);
    if (overrideError) {
      showToast(overrideError, "warning");
      return;
    }

    this._isSubmitting = true;
    try {
      const url = isEdit ? `/api/servers/${this._editingId}` : "/api/servers";
      const body: Record<string, unknown> = {
        ...this._form,
        environment: this._form.environment === "unknown" ? null : this._form.environment,
      };
      if (this._form.credential_type === "password") delete body.ssh_trust_mode;
      if (isEdit) {
        if (bound) {
          delete body.host;
          delete body.port;
        }
        if (!body.credential_value) delete body.credential_value;
        if (!body.credential_username || (!body.credential_value
          && body.credential_username === this._editOriginalCredentialUsername)) {
          delete body.credential_username;
        }
        // Leave os_type out unless the user picked kylin, rhel, or centos.
        // Sending the stored unknown value is rejected, and substituting
        // centos would overwrite it.
        if (!this._shouldSendEditedOsType()) delete body.os_type;
      }
      appendMonitorOverrides(
        body,
        { interval: bound ? '60' : this.monitorInterval, host: this.monitorHost, port: this.monitorPort },
        bound ? { ...this.initialMonitorOverrides, interval: '60' } : this.initialMonitorOverrides,
        isEdit,
      );

      const res = await authFetch(url, {
        method: isEdit ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        if (res.status === 403) this.canManageServerEditor = false;
        const err = await res.json().catch(() => ({}));
        throw new Error(formatHertzBeatSyncError(err.error, "保存失败"));
      }
      const saved = await res.json().catch(() => null) as { hertzbeat?: HertzBeatSyncOutcomeDto } | null;

      if (isEdit && this._shouldSendEditedOsType()) this._editOriginalOs = null;
      this._editInitialForm = { ...this._form };
      this.initialMonitorOverrides = { interval: this.monitorInterval, host: this.monitorHost, port: this.monitorPort };
      await this._finishCloseDialog();
      await this._loadServers();
      const toast = describeSyncToast(saved?.hertzbeat, '连接信息已保存');
      showToast(toast.message, toast.type);
    } catch (err: any) {
      showToast(`保存失败: ${err.message}`, "error");
    } finally {
      this._isSubmitting = false;
    }
  }

  private _confirmDelete(server: ServerRow) {
    if (this._isDeleting) return;
    this._deleteError = "";
    this.deleteRemote = true;
    this.canForceLocalDelete = false;
    this._deletingServer = server;
    this._showDeleteDialog = true;
  }

  private _closeDeleteDialog(event?: Event) {
    if (this._isDeleting) { event?.preventDefault(); return; }
    this._showDeleteDialog = false;
    this._deletingServer = null;
    this._deleteError = "";
    this.deleteRemote = true;
    this.canForceLocalDelete = false;
  }

  private async _handleDelete(forceLocal = false) {
    if (!this._deletingServer || this._isDeleting) return;
    const server = this._deletingServer;
    const hasMonitor = Boolean(server.hertzbeat?.monitorId);
    const query = buildDeleteQuery({ deleteRemote: !hasMonitor || this.deleteRemote, forceLocal });
    this._isDeleting = true;
    this._deleteError = "";

    try {
      const res = await authFetch(`/api/servers/${server.id}${query}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        const err = await res.json().catch(() => null) as { error?: string; forceLocalAllowed?: boolean } | null;
        if (err?.error === 'HERTZBEAT_REMOTE_DELETE_FAILED' || err?.forceLocalAllowed === true) {
          this.canForceLocalDelete = true;
        }
        throw new Error(formatHertzBeatSyncError(err?.error, "删除失败"));
      }
      this._showDeleteDialog = false;
      this._deletingServer = null;
      this.deleteRemote = true;
      this.canForceLocalDelete = false;
      await this._loadServers();
      showToast("服务器已删除", "success");
      await this.updateComplete;
      this.renderRoot.querySelector<HTMLElement>('.search-input, .resource-action--add')?.focus();
    } catch (err: unknown) {
      this._deleteError = `删除失败：${err instanceof Error ? err.message : '请稍后重试'}。请刷新列表核对后再重试。`;
      showToast(this._deleteError, "error");
    } finally {
      this._isDeleting = false;
      if (this._showDeleteDialog) {
        await this.updateComplete;
        this.renderRoot.querySelector<HTMLElement>('app-dialog button.danger')?.focus();
      }
    }
  }

  private async _syncServerMonitor(srv: ServerRow) {
    if (!this.hertzbeatCapabilities.managedInventory || !this.canManageServerEditor || this._syncingServerId !== null) return;
    this._syncingServerId = srv.id;
    try {
      const response = await authFetch(`/api/monitoring/hertzbeat/resources/server/${srv.id}/sync`, { method: 'POST' });
      const body = await response.json().catch(() => null) as Record<string, unknown> | null;
      if (!this.isConnected) return;
      if (!response.ok) {
        showToast(formatHertzBeatSyncError(typeof body?.error === 'string' ? body.error : undefined, '监控同步核对失败'), 'error');
        return;
      }
      const toast = describeResourceSyncActionToast(body as HertzBeatSyncOutcomeDto | null, 'sync');
      showToast(toast.message, toast.type);
      await this._loadServers();
    } catch {
      if (this.isConnected) showToast('暂时无法核对监控任务', 'error');
    } finally {
      this._syncingServerId = null;
    }
  }

  private async _testServer(server: ServerRow) {
    if (this._testingServerId !== null) return;
    this._testingServerId = server.id;
    try {
      const res = await authFetch(`/api/servers/${server.id}/collect-diagnostics`, { method: "POST" });
      const result = await res.json().catch(() => ({}));
      if (!res.ok || result.success === false) {
        throw new Error(result.error === 'SSH_TRUST_CONFIRMATION_REQUIRED'
          ? 'SSH 主机身份待确认，请编辑服务器并核验主机密钥指纹后重试。' : result.error || '测试失败');
      }
      showToast("服务器诊断采集完成", "success");
      await this._loadServers();
    } catch (err: any) {
      showToast(err?.message || "测试失败", "error");
    } finally {
      this._testingServerId = null;
    }
  }

  private async _handleTestConnection() {
    if (!this._form.host || !this._form.credential_username) {
      showToast("请先填写主机地址和SSH用户名", "warning");
      return;
    }

    this._testingConnection = true;
    this._testConnectionMessage = "";
    this._testConnectionSuccess = null;

    try {
      const res = await authFetch("/api/servers/test-connection", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          host: this._form.host,
          port: this._form.port,
          credential_type: this._form.credential_type,
          credential_username: this._form.credential_username,
          credential_value: this._form.credential_value,
          host_key_fingerprint: this._form.host_key_fingerprint,
          ssh_trust_mode: this._form.credential_type === "key" ? this._form.ssh_trust_mode : undefined,
        }),
      });
      const result = await res.json();

      if (result.success) {
        this._testConnectionSuccess = true;
        this._testConnectionMessage = `连接成功：${this._form.host}:${this._form.port}`;
      } else {
        this._testConnectionSuccess = false;
        const stageHint = result.error === 'SSH_TRUST_CONFIRMATION_REQUIRED'
          ? '（主机身份待确认，请核验 SSH 指纹）'
          : /auth|password|key|permission/i.test(String(result.error ?? ''))
            ? '（SSH 认证失败，请核对用户名与凭据）'
            : /timeout|unreachable|econnrefused|ehostunreach|enetunreach/i.test(String(result.error ?? ''))
              ? '（网络或端口不可达，请检查主机地址、SSH 端口及防火墙）'
              : '';
        this._testConnectionMessage = `连接失败：${result.error || "未知错误"}${stageHint}`;
      }
    } catch (err: any) {
      this._testConnectionSuccess = false;
      this._testConnectionMessage = `连接失败：${err.message}`;
    } finally {
      this._testingConnection = false;
    }
  }

  private _navigateToDetail(serverId: number) {
    captureListReturn(this, 'server', serverId, { search: this._searchQuery, os: this._osFilter, status: this._connectionFilter, monitoring: this._statusFilter, environment: this._environmentFilter, relation: this._relationFilter });
    window.dispatchEvent(new CustomEvent("slide-navigate", {
      detail: { tab: "server-detail", serverId },
    }));
  }

  private get _filteredServers(): ServerRow[] {
    return this._servers.filter((srv) =>
      (this._osFilter === "all" || canonicalOsKey(srv.os_type) === this._osFilter) &&
      (this._connectionFilter === "all" || srv.status === this._connectionFilter) &&
      (this._environmentFilter === "all" || (srv.environment ?? "unknown") === this._environmentFilter) &&
      (this._relationFilter === "all" || (this._relationFilter === "linked"
        ? Number(srv.related_instance_count ?? 0) > 0
        : Number(srv.related_instance_count ?? 0) === 0))
    );
  }

  private get _activeFilterCount(): number {
    return [this._searchQuery.trim(), this._osFilter, this._connectionFilter, this._statusFilter, this._environmentFilter, this._relationFilter]
      .filter((value) => Boolean(value) && value !== "all").length;
  }

  private _resetFilters() {
    this._searchQuery = "";
    this._osFilter = "all";
    this._connectionFilter = "all";
    this._statusFilter = "all";
    this._environmentFilter = "all";
    this._relationFilter = "all";
  }

  private _getColumns() {
    return [
      { key: "host", label: "主机名称" }, { key: "address", label: "地址" },
      { key: "version", label: "系统版本" },
      { key: "actions", label: "操作", width: "14rem" },
    ];
  }

  private _getRows() {
    return this._filteredServers.map((srv) => {
      const hb = srv.hertzbeat;
      const showSyncAction = this.hertzbeatCapabilities.managedInventory
        && (hb?.syncStatus === 'creating' || hb?.syncStatus === 'sync_failed');
      return {
        id: srv.id, type: canonicalOsLabel(srv.os_type), version: srv.os_version,
        searchValues: [srv.label, srv.host, srv.os_type],
        host: (() => {
          const badge = hertzbeatSyncBadge(hb);
          return html`<span class="resource-name"><button class="btn-ghost" title=${srv.label?.trim() || srv.host} @click=${() => this._navigateToDetail(srv.id)}>${srv.label?.trim() || srv.host}</button><span class="full-value" aria-hidden="true">${srv.label?.trim() || srv.host}</span></span>${srv.credential_type === "key" ? html`<app-badge variant=${srv.host_key_fingerprint ? "ok" : "warn"}>${srv.host_key_fingerprint ? "SSH 指纹校验" : srv.ssh_trust_mode === "insecure" ? "SSH 未验证身份（风险）" : "SSH 待确认（暂停）"}</app-badge>` : nothing}${badge ? html`<app-badge variant=${badge.variant} title=${badge.title}>${badge.label}</app-badge>` : nothing}`;
        })(),
        address: `${srv.host}:${srv.port ?? 22}`,
        label: srv.label || html`<span style="color:var(--muted);">—</span>`,
        os_type: html`<app-badge variant="muted">${canonicalOsLabel(srv.os_type)}</app-badge>`,
        actions: html`
          <div class="actions">
            <button class="btn-sm" data-resource-detail-id=${srv.id} @click=${() => this._navigateToDetail(srv.id)}>详情</button>
            ${showSyncAction ? html`<button type="button" class="btn-sm" data-resource-sync-id=${srv.id} title=${!this.canManageServerEditor ? "需要服务器管理权限" : this._syncingServerId !== null ? "已有监控任务正在同步，请稍候" : hb?.syncStatus === 'sync_failed' ? '重试向 HertzBeat 同步监控任务' : '核对 HertzBeat 监控同步状态'} .disabled=${!this.canManageServerEditor || this._syncingServerId !== null} @click=${() => void this._syncServerMonitor(srv)}>${this._syncingServerId === srv.id ? '同步中…' : hb?.syncStatus === 'sync_failed' ? '重试同步' : '核对监控'}</button>` : nothing}
            <button class="btn-sm" title=${this.canManageServerEditor ? "编辑服务器" : "需要服务器管理权限"} .disabled=${!this.canManageServerEditor} data-resource-edit-id=${srv.id} @click=${() => this.canManageServerEditor && this._openEditDialog(srv)}>编辑</button>
            <button class="btn-sm" @click=${() => this._testServer(srv)} .disabled=${!this.canManageServerEditor || this._testingServerId !== null} title=${!this.canManageServerEditor ? "需要服务器管理权限" : this._testingServerId !== null ? "已有服务器正在采集，请稍候" : "主动采集一次 SSH 诊断证据（非表单连通性测试）"}>${this._testingServerId === srv.id ? "采集中…" : "诊断采集"}</button>
            <button class="btn-sm danger" title=${this.canManageServerEditor ? "删除服务器" : "需要服务器管理权限"} .disabled=${!this.canManageServerEditor} @click=${() => this._confirmDelete(srv)}>删除</button>
          </div>`,
      };
    });
  }

  override render() {
    if (this._showDialog) return this._renderFormDialog();
    if (this._loading && this._servers.length === 0) {
      return html`<div class="page"><header class="resource-page-header"><h1>服务器</h1></header><div class="loading">加载中...</div></div>`;
    }

    if (this._servers.length === 0) {
      return html`
        <div class="page"><header class="resource-page-header"><h1>服务器</h1></header>
          <div class="card">
            <div class="toolbar resource-toolbar">
              <div class="toolbar-actions">
                <button aria-busy=${String(this._loading || this.metricsLoading)} class="btn btn-refresh resource-action resource-action--refresh" type="button" .disabled=${this._loading || this.metricsLoading} @click=${this._loadServers}>
                   刷新
                </button>
                ${this._renderImportButton()}
                <button class="btn-primary resource-action resource-action--add" type="button" .disabled=${!this.canManageServerEditor} title=${this.canManageServerEditor ? '添加服务器' : '需要服务器管理权限'} @click=${() => this.canManageServerEditor && this._openAddDialog()}>
                  ${icons['plus']} 添加服务器
                </button>
              </div>
            </div>
            ${this.inventoryError ? html`<div class="error" role="alert">${this.inventoryError}
              <button class="btn btn-refresh" @click=${() => this._loadServers()}>重试读取清单</button>
            </div>` : html`<app-empty-state
              title="暂无服务器"
              description="点击右上角添加按钮创建第一个服务器"
              icon="server"
            ></app-empty-state>`}
          </div>

          <!-- Add/Edit Dialog -->
          ${this._renderFormDialog()}

          <!-- Delete Confirmation Dialog -->
          ${this._renderDeleteDialog()}
          ${this._renderAdoptDialog()}
        </div>
      `;
    }

    const columns = this._getColumns();
    const rows = this._getRows();

    return html`
      <div class="page"><header class="resource-page-header"><h1>服务器</h1></header>
        <div class="card">
          <div class="toolbar resource-toolbar">
            <div class="search-box">
              <span class="search-icon"><span style="width:14px;height:14px;display:flex;">${icons['search']}</span></span>
              <input
                class="search-input"
                placeholder="搜索主机、标签、操作系统、版本、状态（空格组合）"
                name="search-servers"
                autocomplete="off"
                .value=${this._searchQuery}
                @input=${(e: any) => (this._searchQuery = e.target.value)}
              />
            </div>
            <select class="form-select filter-select" aria-label="OS filter" .value=${this._osFilter} @change=${(e: Event) => (this._osFilter = (e.target as HTMLSelectElement).value)}>
              <option value="all">全部操作系统</option>
              ${CANONICAL_OS_OPTIONS.map((option) => html`<option value=${option.value}>${option.label}</option>`)}
            </select>
            <select class="form-select filter-select" aria-label="Slide 连接状态（登记）筛选" .value=${this._connectionFilter} @change=${(e: Event) => (this._connectionFilter = (e.target as HTMLSelectElement).value)}>
              <option value="all">全部 Slide 连接状态（登记）</option><option value="online">在线</option><option value="offline">离线</option><option value="unreachable">不可达</option><option value="error">异常</option>
            </select>
            <select class="form-select filter-select" aria-label="监控状态筛选" .value=${monitoringFilter(this._statusFilter)} @change=${(e: Event) => (this._statusFilter = monitoringFilter((e.target as HTMLSelectElement).value))}>
              ${monitoringOptions().map(([key, label]) => html`<option value=${key}>${label}</option>`)}
            </select>
            <select class="form-select filter-select" aria-label="Environment filter" .value=${this._environmentFilter} @change=${(e: Event) => (this._environmentFilter = (e.target as HTMLSelectElement).value)}>
              <option value="all">全部环境</option>
              ${SERVER_ENVIRONMENT_OPTIONS.map((option) => html`<option value=${option.value}>${option.label}</option>`)}
            </select>
            <select class="form-select filter-select" aria-label="Database relation filter" .value=${this._relationFilter} @change=${(e: Event) => (this._relationFilter = (e.target as HTMLSelectElement).value)}>
              <option value="all">全部关联状态</option>
              <option value="linked">已关联数据库</option>
              <option value="unlinked">未关联数据库</option>
            </select>
            <div class="toolbar-actions">
              <button class="btn resource-action" type="button" aria-haspopup="dialog" @click=${this.openColumnSettings} .disabled=${rows.length === 0}>列设置</button>
              ${this._activeFilterCount > 0
                ? html`<button class="btn-ghost resource-filter-reset" @click=${this._resetFilters}>重置筛选</button>`
                : nothing}
              <button aria-busy=${String(this._loading || this.metricsLoading)} class="btn btn-refresh resource-action resource-action--refresh" type="button" .disabled=${this._loading || this.metricsLoading} @click=${this._loadServers}>
                 刷新
              </button>
              ${this._renderImportButton()}
              <button class="btn-primary resource-action resource-action--add" type="button" .disabled=${!this.canManageServerEditor} title=${this.canManageServerEditor ? '添加服务器' : '需要服务器管理权限'} @click=${() => this.canManageServerEditor && this._openAddDialog()}>
                ${icons['plus']} 添加服务器
              </button>
            </div>
          </div>
          <div class="resource-toolbar-meta" aria-live="polite">
            <span class="resource-result-count">共 ${rows.length ? this.searchResultCount : 0} 台服务器</span>
            ${this._activeFilterCount > 0
              ? html`<span class="resource-filter-state">已启用 ${this._activeFilterCount} 项筛选</span>`
              : nothing}
          </div>
          ${rows.length > 0
            ? html`<resource-metrics-table resourceType="server" .statusFilter=${monitoringFilter(this._statusFilter)} @resource-results-changed=${(e: CustomEvent<number>) => { this.searchResultCount = e.detail; }} .refreshVersion=${this.metricRefreshVersion} @resource-metrics-loading=${(e: CustomEvent<boolean>) => { this.metricsLoading = e.detail; }} .search=${this._searchQuery} .columns=${columns} .entries=${rows} @resource-metric-open=${(e: CustomEvent<{ id: number }>) => this._navigateToDetail(e.detail.id)}></resource-metrics-table>`
            : html`<app-empty-state title="无匹配服务器" description="尝试更换搜索关键词" icon="search"></app-empty-state>`}
        </div>

        <!-- Add/Edit Dialog -->
        ${this._renderFormDialog()}

        <!-- Delete Confirmation Dialog -->
        ${this._renderDeleteDialog()}
        ${this._renderAdoptDialog()}
      </div>
    `;
  }

  private _renderImportButton() {
    if (!this.hertzbeatCapabilities.managedInventory || !this.canManageServerEditor) return nothing;
    return html`
      <button
        class="btn resource-action"
        type="button"
        title=${formatUnclaimedCountHint(this.unclaimedCount) || nothing}
        @click=${() => { this.showAdoptDialog = true; }}
      >
        ${icons['download']} 从 HertzBeat 导入
        ${this.unclaimedCount && this.unclaimedCount.total > 0
          ? html`<app-badge class="resource-action-badge" variant="info">${this.unclaimedCount.total}</app-badge>`
          : nothing}
      </button>
    `;
  }

  private _renderAdoptDialog() {
    return html`
      <hertzbeat-adopt-dialog
        .open=${this.showAdoptDialog}
        resourceKind="server"
        .existingResources=${this._servers.map((srv) => ({
          id: srv.id,
          name: srv.label?.trim() || srv.host,
          host: srv.host,
          port: srv.port ?? 22,
          bound: isHertzBeatBound(srv.hertzbeat),
        }))}
        @close=${() => { this.showAdoptDialog = false; }}
        @adopted=${() => void this._loadServers()}
        @unclaimed-deleted=${() => void this._refreshUnclaimedCount()}
      ></hertzbeat-adopt-dialog>
    `;
  }

  private _renderFormDialog() {
    if (!this._showDialog) return nothing;

    const title = this._editingId ? "编辑服务器" : "添加服务器";
    const isEdit = this._editingId !== null;
    const isPassword = this._form.credential_type === "password";
    const baseCredentialLabel = isPassword ? "SSH 密码" : "SSH 私钥";
    const rawCredentialState = isEdit ? resolveEditCredentialState(this._editingServer) : null;
    const credentialTypeSwitched = isEdit
      && this._editingServer !== null
      && this._form.credential_type !== this._editingServer.credential_type;
    const credentialLabel = !isEdit
      ? baseCredentialLabel
      : credentialTypeSwitched
        ? `${baseCredentialLabel}（需重新录入）`
        : rawCredentialState === "unusable"
          ? `${baseCredentialLabel}（已存凭据不可用）`
          : rawCredentialState === "unsaved"
            ? `${baseCredentialLabel}（尚未保存）`
            : `${baseCredentialLabel}（已保存，留空沿用）`;
    const credentialPlaceholder = !isEdit
      ? (isPassword ? "请输入 SSH 密码" : "请输入 SSH 私钥")
      : credentialTypeSwitched
        ? (isPassword ? "已切换为密码认证，请输入新的 SSH 密码" : "已切换为私钥认证，请输入新的 SSH 私钥")
        : rawCredentialState === "unusable"
          ? "已存凭据不可解密/待轮换，请重新输入并保存"
          : rawCredentialState === "unsaved"
            ? (isPassword ? "尚未保存凭据，请补录" : "尚未保存私钥，请补录")
            : (isPassword ? "已保存凭据，留空沿用" : "已保存私钥，留空沿用");
    const credentialHint = !isEdit
      ? "凭据将加密存储"
      : !credentialTypeSwitched && rawCredentialState === "saved"
        ? `当前已保存${baseCredentialLabel}，留空将沿用原凭据；输入新值将覆盖保存（加密存储）`
        : "凭据将加密存储";
    const credentialWarningNote = !isEdit
      ? ""
      : credentialTypeSwitched
        ? (rawCredentialState === "saved"
          ? `已切换 SSH 认证方式，不能沿用原凭据，请输入新的${baseCredentialLabel}并保存。`
          : rawCredentialState === "unusable"
            ? `原凭据不可用且已切换 SSH 认证方式，请输入新的${baseCredentialLabel}并保存。`
            : `尚未保存凭据且已切换 SSH 认证方式，请补录新的${baseCredentialLabel}并保存。`)
        : rawCredentialState === "unusable"
          ? "已存凭据不可解密/待轮换，请重新输入并保存；留空将保持不可用状态。"
          : rawCredentialState === "unsaved"
            ? "尚未保存凭据，请补录（留空将保持为空，不影响已保存的本地配置但无法直连/同步）。"
            : "";
    const credentialWarningState = !isEdit
      ? ""
      : credentialTypeSwitched
        ? "switched"
        : rawCredentialState === "unusable" || rawCredentialState === "unsaved"
          ? rawCredentialState
          : "";
    const originalOs = this._editOriginalOs;
    const bound = isEdit && isHertzBeatBound(this._editingServer?.hertzbeat);
    const identityLocked = this._isSubmitting || bound;
    const monitorTargetChanged = bound && (
      this.monitorHost.trim() !== this.initialMonitorOverrides.host.trim()
      || this.monitorPort.trim() !== this.initialMonitorOverrides.port.trim()
    );

    return html`
      <resource-editor-shell .heading=${title} .caption=${`${this._form.label || this._form.host || '新资源'} · ${this._form.os_type} · ${this._form.host}:${this._form.port}`} .busy=${this._isSubmitting}
        @editor-close=${this._closeDialog}>
        ${this._editingId ? html`<button slot="actions" class="btn btn-ghost" @click=${() => this._confirmEditorLeave(() => this._navigateToDetail(this._editingId!))}>查看资源详情 ↗</button>` : nothing}
        <app-card slot="basic"><h2 slot="header">连接与识别</h2><div class="form-grid">
          <div class="form-row">
            <app-form-field label="IP/主机名" required .inline=${true}>
              <input class="form-input" type="text" .value=${this._form.host}
                .disabled=${identityLocked}
                @input=${(e: any) => this._updateForm("host", e.target.value)}
                placeholder="192.168.1.100" />
            </app-form-field>

            <app-form-field label="SSH端口" .inline=${true}>
              <input class="form-input" type="number" .value=${this._form.port}
                .disabled=${identityLocked}
                @input=${(e: any) => this._updateForm("port", parseInt(e.target.value) || 22)}
                placeholder="22" />
            </app-form-field>
          </div>

          <div class="form-row">
            <app-form-field label="标签 (可选)" .inline=${true}>
              <input class="form-input" type="text" .value=${this._form.label}
                @input=${(e: any) => this._updateForm("label", e.target.value)}
                placeholder="例如：生产环境主服务器" />
            </app-form-field>
            <app-form-field label="环境" .inline=${true}>
              <select class="form-select" aria-label="环境" .value=${this._form.environment}
                @change=${(event: Event) => this._updateForm("environment", (event.target as HTMLSelectElement).value)}>
                ${SERVER_ENVIRONMENT_OPTIONS.map(option => html`<option value=${option.value} ?selected=${option.value === this._form.environment}>${option.label}</option>`)}
              </select>
            </app-form-field>
          </div>

          <div class="form-row">
            <app-form-field label="操作系统" .inline=${true}>
              <select class="form-select" .value=${this._form.os_type}
                @change=${this._onOsChange}>
                ${originalOs !== null
                  ? html`<option .value=${originalOs} ?selected=${this._form.os_type === originalOs}>${originalOs.trim() ? originalOs : "未知"}</option>`
                  : nothing}
                ${CANONICAL_OS_OPTIONS.map((option) => html`<option value=${option.value} ?selected=${option.value === this._form.os_type}>${option.label}</option>`)}
              </select>
            </app-form-field>

            <app-form-field label="SSH 认证方式" .inline=${true}>
              <app-ssh-auth-selector .value=${this._form.credential_type}
                @ssh-auth-change=${(event: CustomEvent<{ value: "password" | "key" }>) => this._updateForm("credential_type", event.detail.value)}>
              </app-ssh-auth-selector>
            </app-form-field>
          </div>

          ${this._form.credential_type === "key" ? html`
            <app-form-field label="SSH 主机身份策略" .inline=${true}>
              <select class="form-select" aria-label="SSH 主机身份策略" .value=${this._form.ssh_trust_mode || "pending"}
                @change=${(e: any) => this._updateForm("ssh_trust_mode", e.target.value)}>
                <option value="pending" disabled>待确认（暂停 SSH）</option><option value="pinned">固定指纹</option><option value="insecure">不验证（风险兼容）</option>
              </select>
            </app-form-field>
            <app-form-field label="SSH 主机密钥指纹" .inline=${true}>
              <input aria-label="SSH 主机密钥指纹" class="form-input" .value=${this._form.host_key_fingerprint || ""}
                @input=${(e: any) => this._updateForm("host_key_fingerprint", e.target.value)} placeholder="SHA256:…" />
            </app-form-field>
            ${this._form.ssh_trust_mode === "insecure" ? html`<p role="status">未验证服务器身份，可能连接冒充者并取得伪造结果。选择将记录审计；已有指纹仍验证。</p>` : html`<p>请通过受信任渠道核验指纹后填写；未确认的私钥连接暂停。</p>`}
          ` : nothing}
          <app-form-field label="SSH 用户名" required .inline=${true}>
            <input class="form-input" type="text" .value=${this._form.credential_username}
              @input=${(e: any) => this._updateForm("credential_username", e.target.value)}
              placeholder="root" />
          </app-form-field>

          <app-form-field
            label=${credentialLabel}
            hint=${credentialHint}
            .required=${!isEdit || credentialTypeSwitched}
            .inline=${true}>
            ${isPassword
              ? html`<input name="credential_value" class="form-input" type="password" autocomplete="new-password"
                  .value=${this._form.credential_value}
                  @input=${(e: any) => this._updateForm("credential_value", e.target.value)}
                  placeholder=${credentialPlaceholder} />`
              : html`<textarea name="credential_value" class="form-textarea" .value=${this._form.credential_value}
                  @input=${(e: any) => this._updateForm("credential_value", e.target.value)}
                  placeholder=${credentialPlaceholder} rows="4"></textarea>`
            }
            ${credentialWarningNote
              ? html`<p class="monitor-note monitor-note--warn" role="note" data-credential-state=${credentialWarningState}>${credentialWarningNote}</p>`
              : nothing}
          </app-form-field>

          ${this._form.credential_type === "key" ? html`<p class="monitor-note monitor-note--warn">提示：HertzBeat 暂不支持自动推送 SSH 私钥认证，该服务器将仅在 Slide 本地保存用于按需诊断。</p>` : nothing}
          ${bound ? html`<p class="monitor-note">该服务器已关联 HertzBeat 监控任务${this._editingServer?.hertzbeat?.monitorId ? `（#${this._editingServer.hertzbeat.monitorId}）` : ''}，主机与 SSH 端口已锁定；如需变更目标请删除后重建。</p>` : nothing}
          <details class="advanced-monitor" ?open=${this.advancedMonitorOpen} @toggle=${(e: Event) => { this.advancedMonitorOpen = (e.target as HTMLDetailsElement).open; }}>
            <summary>高级监控选项</summary>
            <div class="form-grid">
              ${bound ? html`
                <p class="monitor-note" role="note" data-schedule-ownership="hertzbeat">
                  采集周期、Cron 调度及采集器高级参数（如超时、连接复用、代理设置）由 HertzBeat 统一管理，Slide 保存时不会覆盖；如需调整请前往详情页「实时监控数据」跳转至 HertzBeat 原生页面修改。
                </p>
              ` : html`
                <app-form-field label="初始采集周期（秒）" hint="仅首次创建监控任务时写入（30–3600 秒，默认 60 秒）；绑定后请在 HertzBeat 中调整" .inline=${true}>
                  <input class="form-input" aria-label="采集周期（秒）" type="number" min="30" max="3600"
                    .value=${this.monitorInterval} .disabled=${this._isSubmitting}
                    @input=${(e: Event) => { this.monitorInterval = (e.target as HTMLInputElement).value; }} />
                </app-form-field>
              `}
              <app-form-field label="采集主机覆盖（可选）" hint="仅当 HertzBeat 需经不同地址采集时填写（如 host.docker.internal）" .inline=${true}>
                <input class="form-input" aria-label="采集主机覆盖" type="text" placeholder="留空沿用主机地址"
                  .value=${this.monitorHost} .disabled=${this._isSubmitting}
                  @input=${(e: Event) => { this.monitorHost = (e.target as HTMLInputElement).value; }} />
              </app-form-field>
              <app-form-field label="采集端口覆盖（可选）" hint="1–65535，留空沿用 SSH 端口" .inline=${true}>
                <input class="form-input" aria-label="采集端口覆盖" type="number" min="1" max="65535" placeholder="留空沿用端口"
                  .value=${this.monitorPort} .disabled=${this._isSubmitting}
                  @input=${(e: Event) => { this.monitorPort = (e.target as HTMLInputElement).value; }} />
              </app-form-field>
            </div>
            ${monitorTargetChanged ? html`<p class="monitor-note monitor-note--warn" role="note">修改采集主机或端口会旋转告警绑定键（binding_key），并在 HertzBeat 中开启新的历史序列。</p>` : nothing}
          </details>

          ${this._testConnectionMessage
            ? html`
                <div class="test-result ${this._testConnectionSuccess ? "success" : "error"}">
                  ${this._testConnectionMessage}
                </div>`
            : nothing}
        </div>

        <div slot="footer" class="dialog-footer">
          <div></div>
          <div class="dialog-footer-right">
            <button class="btn" @click=${this._handleTestConnection} .disabled=${this._testingConnection}>
              ${this._testingConnection ? "测试中..." : "测试连接"}
            </button>
            <button class="btn" @click=${this._closeDialog}>取消</button>
            <button class="btn-primary" @click=${() => void this._handleSubmit()} .disabled=${this._isSubmitting}>
              ${this._isSubmitting ? "保存中..." : "保存"}
            </button>
          </div>
        </div>
        </app-card>
      </resource-editor-shell>
    `;
  }

  private _renderDeleteDialog() {
    if (!this._showDeleteDialog || !this._deletingServer) return nothing;
    const monitorId = this._deletingServer.hertzbeat?.monitorId ?? null;
    const isAdopted = this._deletingServer.hertzbeat?.ownership === 'adopted';

    return html`
      <app-dialog .open=${true} .closable=${!this._isDeleting} size="sm" .closeOnOverlay=${false} title="确认删除" @app-dialog-close=${this._closeDeleteDialog}>
        <div style="text-align:center;padding:var(--space-md) 0">
          <div style="margin-bottom:var(--space-md);color:var(--warn);display:flex;justify-content:center;">
            ${icons['triangle-alert']}
          </div>
          <div style="font-size:var(--text-md);color:var(--muted);">
            确定要删除服务器 ${this._deletingServer.host} 吗？若存在关联数据库实例或历史巡检报告将被阻止；历史告警记录将保留，地址可重新纳管。
          </div>
          ${monitorId !== null ? html`
            <label class="delete-option">
              <input type="checkbox" .checked=${this.deleteRemote} ?disabled=${this._isDeleting}
                @change=${(e: Event) => { this.deleteRemote = (e.target as HTMLInputElement).checked; this.canForceLocalDelete = false; }} />
              <span>
                同时删除 HertzBeat 中的既有监控任务（#${monitorId}）
                ${isAdopted ? html`<small>该任务为导入认领，取消勾选将仅在 Slide 解绑并保留 HertzBeat 监控任务。</small>` : nothing}
              </span>
            </label>
          ` : nothing}
          ${this._deleteError ? html`<p role="alert">${this._deleteError}</p>` : nothing}
        </div>
        <div slot="footer" aria-busy=${String(this._isDeleting)} style="display:flex;justify-content:center;gap:var(--space-md);flex-wrap:wrap;">
          <button class="btn" .disabled=${this._isDeleting} @click=${this._closeDeleteDialog}>取消</button>
          ${this.canForceLocalDelete ? html`
            <button class="btn-danger-outline" .disabled=${this._isDeleting} @click=${() => void this._handleDelete(true)}>
              ${this._isDeleting ? '删除中...' : '仅删除本地记录（强制）'}
            </button>
          ` : nothing}
          <button class="btn danger" .disabled=${this._isDeleting} @click=${() => void this._handleDelete(false)}
            >${this._isDeleting ? '删除中...' : '确认删除'}</button>
        </div>
      </app-dialog>
    `;
  }

}

// Guard against duplicate registration during HMR
if (!customElements.get("servers-page")) {
  customElements.define("servers-page", ServersPage);
}
