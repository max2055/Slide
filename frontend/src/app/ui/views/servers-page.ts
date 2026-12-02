import { captureListReturn, restoredListState } from '../components/resource-detail-context.js';
import { hasListPermission } from '../components/resource-list-access.js';
import { readCurrentPermissions } from '../permissions.js';
import "../components/resource-collection-section.js";
import "../components/resource-editor-shell.js";
import "../components/resource-metrics-table.js";
import type { ResourceMetricsTable } from "../components/resource-metrics-table.js";
import { sharedFieldStyles } from "../../styles/shared-field-styles.ts";
import { LitElement, html, css, nothing } from "lit";
import { sharedBtnStyles } from "../../styles/shared-btn-styles.ts";
import { sharedResourceToolbarStyles } from "../../styles/shared-resource-toolbar-styles.ts";
import { customElement, state } from "lit/decorators.js";
import "../components/app-dialog.js";
import "../components/app-form-field.js";
import "../components/app-badge.js";
import "../components/app-empty-state.js";
import "../components/app-data-table.js";
import "../components/app-card.js";
import "../components/app-ssh-auth-selector.js";
import { icons } from "../../../icons.js";
import { authFetch } from "../../../api/index.js";
import { showToast } from "../components/app-toast-container.js";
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
      gap: var(--space-sm);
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
  @state() private _statusFilter = restoredListState('server')?.state.status ?? "all";
  @state() private _environmentFilter = restoredListState('server')?.state.environment ?? "all";
  @state() private _relationFilter = restoredListState('server')?.state.relation ?? "all";

  @state() private editorTab = "basic";
  @state() private connectionPending = false;
  @state() private metricRefreshVersion = 0;
  @state() private metricsLoading = false;
  @state() private canManageServerEditor = false;

  private openColumnSettings() {
    this.renderRoot.querySelector<ResourceMetricsTable>('resource-metrics-table')?.openColumnSettings();
  }

  private readonly listAccessChanged = (event: Event) => {
    this.inventoryRequest++;
    this.editorRequest++;
    this._servers = [];
    this.metricsLoading = false;
    this.canManageServerEditor = false;
    if (this._editingId !== null) {
      this._editingId = null;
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
    window.removeEventListener('slide-permissions-loaded', this.listAccessChanged);
    window.removeEventListener('slide-session-expired', this.listAccessChanged);
    super.disconnectedCallback();
  }

  override firstUpdated() {
    this._loadServers();
  }

  async refreshReadData() { await this._loadServers(true); }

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
      const url = new URL(location.href), editId = Number(url.searchParams.get('edit'));
      const edit = this._servers.find(server => server.id === editId);
      if (url.searchParams.has('edit') && !this._showDialog) {
        const allowed = edit && await management;
        if (request !== this.inventoryRequest) return;
        url.searchParams.delete('edit');
        history.replaceState(history.state, '', url);
        if (allowed && edit && !this._showDialog) {
          await this._openEditDialog(edit);
          if (request !== this.inventoryRequest) return;
          this.editorTab = 'collection';
        }
      }
      this.metricRefreshVersion++;
    } catch {
      if (request !== this.inventoryRequest) return;
      this._servers = [];
      this.inventoryError = failure;
    } finally {
      if (request === this.inventoryRequest) this._loading = false;
    }
  }

  private _openAddDialog() {
    this.editorTab = "basic";
    this.connectionPending = true;
    this._editingId = null;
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
    this.editorTab = "basic";
    this.connectionPending = false;
    this._editingId = server.id;
    // Fetch detail to get credential_username (stripped from list response)
    let credentialUsername = "";
    try {
      const res = await authFetch(`/api/servers/${server.id}`);
      if (res.ok) {
        const detail = await res.json();
        credentialUsername = detail.credential_username || "";
      }
    } catch { /* fall back to empty */ }
    if (request !== this.editorRequest || this._editingId !== server.id) return;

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
    return (['host', 'port', 'label', 'environment', 'os_type', 'host_key_fingerprint', 'ssh_trust_mode', 'credential_type', 'credential_username', 'credential_value'] as const)
      .some((key) => this._form[key] !== this._editInitialForm![key]);
  }

  private _closeDialog() {
    if (this._isSubmitting) return;
    this._confirmEditorLeave(() => this._finishCloseDialog());
  }
  private _confirmEditorLeave(action: () => void) {
    if (this._hasBasicFormChanges()) {
      this.editorTab = 'basic';
      if (typeof window.confirm === 'function' && !/jsdom/i.test(window.navigator?.userAgent ?? '')) {
        try {
          if (window.confirm('基本连接信息有未保存的更改，确定放弃并离开吗？') === false) return;
        } catch {
          // Ignore unimplemented confirm dialogs in headless DOM runners.
        }
      }
    }
    const section = this.renderRoot.querySelector<import('../components/resource-collection-section.js').ResourceCollectionSection>('resource-collection-section');
    if (section) { this.editorTab = 'collection'; section.confirmDiscard(action); } else action();
  }
  private async _finishCloseDialog() {
    const id = this._editingId;
    this._showDialog = false;
    this._editingId = null;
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
    this.connectionPending = true;
    this._form = { ...this._form, [field]: value };
  }

  private async _handleSubmit(configureCollection = false) {
    if (this._isSubmitting) return;

    if (!this._form.host || !this._form.credential_username) {
      showToast("请填写主机地址和SSH用户名", "warning");
      return;
    }
    if (!this._editingId && !this._form.credential_value) {
      showToast("请输入SSH密码或私钥", "warning");
      return;
    }

    this._isSubmitting = true;
    try {
      const isEdit = this._editingId !== null;
      const url = isEdit ? `/api/servers/${this._editingId}` : "/api/servers";
      const body: Record<string, unknown> = {
        ...this._form,
        environment: this._form.environment === "unknown" ? null : this._form.environment,
      };
      if (this._form.credential_type === "password") delete body.ssh_trust_mode;
      if (isEdit) {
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

      const res = await authFetch(url, {
        method: isEdit ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        if (res.status === 403) this.canManageServerEditor = false;
        const err = await res.json();
        throw new Error(err.error || "保存失败");
      }

      const savedId = isEdit ? this._editingId : Number((await res.json()).id);
      if (isEdit && this._shouldSendEditedOsType()) this._editOriginalOs = null;
      this._editInitialForm = { ...this._form };
      if (configureCollection) {
        this._editingId = savedId;
        this.connectionPending = false;
        this.editorTab = 'collection';
      } else {
        const section = this.renderRoot.querySelector<import('../components/resource-collection-section.js').ResourceCollectionSection>('resource-collection-section');
        if (section?.hasUnsavedChanges) {
          this._editingId = savedId;
          this.connectionPending = false;
          this.editorTab = 'collection';
          section.confirmDiscard(() => void this._finishCloseDialog());
        } else {
          await this._finishCloseDialog();
        }
      }
      await this._loadServers();
      showToast('连接信息已保存；采集配置需单独检查并发布', 'success');
    } catch (err: any) {
      showToast(`保存失败: ${err.message}`, "error");
    } finally {
      this._isSubmitting = false;
    }
  }

  private _confirmDelete(server: ServerRow) {
    if (this._isDeleting) return;
    this._deleteError = "";
    this._deletingServer = server;
    this._showDeleteDialog = true;
  }

  private _closeDeleteDialog(event?: Event) {
    if (this._isDeleting) { event?.preventDefault(); return; }
    this._showDeleteDialog = false;
    this._deletingServer = null;
    this._deleteError = "";
  }

  private async _handleDelete() {
    if (!this._deletingServer || this._isDeleting) return;
    const server = this._deletingServer;
    this._isDeleting = true;
    this._deleteError = "";

    try {
      const res = await authFetch(`/api/servers/${server.id}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "删除失败");
      }
      this._showDeleteDialog = false;
      this._deletingServer = null;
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

  private _navigateToDetail(serverId: number) {
    captureListReturn(this, 'server', serverId, { search: this._searchQuery, os: this._osFilter, status: this._statusFilter, environment: this._environmentFilter, relation: this._relationFilter });
    window.dispatchEvent(new CustomEvent("slide-navigate", {
      detail: { tab: "server-detail", serverId },
    }));
  }

  private get _filteredServers(): ServerRow[] {
    return this._servers.filter((srv) =>
      (this._osFilter === "all" || canonicalOsKey(srv.os_type) === this._osFilter) &&
      (this._statusFilter === "all" || srv.status === this._statusFilter) &&
      (this._environmentFilter === "all" || (srv.environment ?? "unknown") === this._environmentFilter) &&
      (this._relationFilter === "all" || (this._relationFilter === "linked"
        ? Number(srv.related_instance_count ?? 0) > 0
        : Number(srv.related_instance_count ?? 0) === 0))
    );
  }

  private get _activeFilterCount(): number {
    return [this._searchQuery.trim(), this._osFilter, this._statusFilter, this._environmentFilter, this._relationFilter]
      .filter((value) => Boolean(value) && value !== "all").length;
  }

  private _resetFilters() {
    this._searchQuery = "";
    this._osFilter = "all";
    this._statusFilter = "all";
    this._environmentFilter = "all";
    this._relationFilter = "all";
  }

  private _getColumns() {
    return [
      { key: "host", label: "主机名称" }, { key: "address", label: "地址" },
      { key: "version", label: "系统版本" }, { key: "health", label: "观测健康" },
      { key: "actions", label: "操作", width: "14rem" },
    ];
  }

  private _getRows() {
    return this._filteredServers.map((srv) => {
      return {
        id: srv.id, type: canonicalOsLabel(srv.os_type), version: srv.os_version,
        searchValues: [srv.label, srv.host, srv.os_type, srv.status, this._statusLabel(srv.status)],
        host: html`<span class="resource-name"><button class="btn-ghost" title=${srv.label?.trim() || srv.host} @click=${() => this._navigateToDetail(srv.id)}>${srv.label?.trim() || srv.host}</button><span class="full-value" aria-hidden="true">${srv.label?.trim() || srv.host}</span></span>${srv.credential_type === "key" ? html`<app-badge variant=${srv.host_key_fingerprint ? "ok" : "warn"}>${srv.host_key_fingerprint ? "SSH 指纹校验" : srv.ssh_trust_mode === "insecure" ? "SSH 未验证身份（风险）" : "SSH 待确认（暂停）"}</app-badge>` : nothing}`,
        address: `${srv.host}:${srv.port ?? 22}`,
        label: srv.label || html`<span style="color:var(--muted);">—</span>`,
        os_type: html`<app-badge variant="muted">${canonicalOsLabel(srv.os_type)}</app-badge>`,
        status: html`<app-badge variant="${this._statusBadgeVariant(srv.status)}">${this._statusLabel(srv.status)}</app-badge>`,
        last_collection: html`<span style="font-size:var(--text-sm);color:var(--muted);">${this._formatLastCheck(srv.last_check_at)}</span>`,
        actions: html`
          <div class="actions">
            <button class="btn-sm" data-resource-detail-id=${srv.id} @click=${() => this._navigateToDetail(srv.id)}>详情</button>
            <button class="btn-sm" title=${this.canManageServerEditor ? "编辑服务器" : "需要服务器管理权限"} .disabled=${!this.canManageServerEditor} data-resource-edit-id=${srv.id} @click=${() => this.canManageServerEditor && this._openEditDialog(srv)}>编辑</button>
            <button class="btn-sm" @click=${() => this._testServer(srv)} .disabled=${!this.canManageServerEditor || this._testingServerId !== null} title=${!this.canManageServerEditor ? "需要服务器管理权限" : this._testingServerId !== null ? "已有服务器正在采集，请稍候" : "主动采集一次 SSH 诊断证据（非表单连通性测试）"}>${this._testingServerId === srv.id ? "采集中…" : "诊断采集"}</button>
            <button class="btn-sm danger" title=${this.canManageServerEditor ? "删除服务器" : "需要服务器管理权限"} .disabled=${!this.canManageServerEditor} @click=${() => this._confirmDelete(srv)}>删除</button>
          </div>`,
      };
    });
  }

  private _formatLastCheck(lastCheckAt: string | null): string {
    if (!lastCheckAt) return "--";
    const diffMs = Date.now() - new Date(lastCheckAt).getTime();
    const seconds = Math.floor(diffMs / 1000);
    if (seconds < 60) return "刚刚";
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes} 分钟前`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours} 小时前`;
    const days = Math.floor(hours / 24);
    if (days < 7) return `${days} 天前`;
    return new Date(lastCheckAt).toLocaleDateString("zh-CN");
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
            <select class="form-select filter-select" aria-label="Status filter" .value=${this._statusFilter} @change=${(e: Event) => (this._statusFilter = (e.target as HTMLSelectElement).value)}>
              <option value="all">全部状态</option>
              <option value="online">在线</option><option value="offline">离线</option><option value="unreachable">不可达</option><option value="error">异常</option>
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
            ? html`<resource-metrics-table resourceType="server" @resource-results-changed=${(e: CustomEvent<number>) => { this.searchResultCount = e.detail; }} .refreshVersion=${this.metricRefreshVersion} @resource-metrics-loading=${(e: CustomEvent<boolean>) => { this.metricsLoading = e.detail; }} .search=${this._searchQuery} .columns=${columns} .entries=${rows} @resource-metric-open=${(e: CustomEvent<{ id: number }>) => this._navigateToDetail(e.detail.id)}></resource-metrics-table>`
            : html`<app-empty-state title="无匹配服务器" description="尝试更换搜索关键词" icon="search"></app-empty-state>`}
        </div>

        <!-- Add/Edit Dialog -->
        ${this._renderFormDialog()}

        <!-- Delete Confirmation Dialog -->
        ${this._renderDeleteDialog()}
      </div>
    `;
  }

  private _renderFormDialog() {
    if (!this._showDialog) return nothing;

    const title = this._editingId ? "编辑服务器" : "添加服务器";
    const originalOs = this._editOriginalOs;

    return html`
      <resource-editor-shell .heading=${title} .caption=${`${this._form.label || this._form.host || '新资源'} · ${this._form.os_type} · ${this._form.host}:${this._form.port}`} .activeTab=${this.editorTab} .busy=${this._isSubmitting}
        @editor-close=${this._closeDialog} @editor-tab-change=${(event: CustomEvent<string>) => { this.editorTab = event.detail; }}>
        ${this._editingId ? html`<button slot="actions" class="btn btn-ghost" @click=${() => this._confirmEditorLeave(() => this._navigateToDetail(this._editingId!))}>查看资源详情 ↗</button>` : nothing}
        <app-card slot="basic"><h2 slot="header">连接与识别</h2><div class="form-grid">
          <div class="form-row">
            <app-form-field label="IP/主机名" required .inline=${true}>
              <input class="form-input" type="text" .value=${this._form.host}
                @input=${(e: any) => this._updateForm("host", e.target.value)}
                placeholder="192.168.1.100" />
            </app-form-field>

            <app-form-field label="SSH端口" .inline=${true}>
              <input class="form-input" type="number" .value=${this._form.port}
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
            label=${this._form.credential_type === "password" ? "SSH 密码" : "SSH 私钥"}
            hint="凭据将使用 AES-256-CBC 加密存储"
            .required=${!this._editingId}
            .inline=${true}>
            ${this._form.credential_type === "password"
              ? html`<input class="form-input" type="password" autocomplete="new-password"
                  .value=${this._form.credential_value}
                  @input=${(e: any) => this._updateForm("credential_value", e.target.value)}
                  placeholder=${this._editingId ? "留空表示不修改" : ""} />`
              : html`<textarea class="form-textarea" .value=${this._form.credential_value}
                  @input=${(e: any) => this._updateForm("credential_value", e.target.value)}
                  placeholder=${this._editingId ? "留空表示不修改" : ""} rows="4"></textarea>`
            }
          </app-form-field>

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
            <button class="btn" @click=${() => this._handleSubmit(true)} .disabled=${this._isSubmitting}>保存连接并配置采集</button>
            <button class="btn-primary" @click=${() => void this._handleSubmit()} .disabled=${this._isSubmitting}>
              ${this._isSubmitting ? "保存中..." : "保存"}
            </button>
          </div>
        </div>
        </app-card>
        <div slot="collection"><resource-collection-section mode="edit" resourceType="server" .resourceId=${this._editingId ?? 0} .connectionPending=${this.connectionPending}></resource-collection-section>
          ${this.connectionPending ? html`<button class="btn-primary" .disabled=${this._isSubmitting} @click=${() => this._handleSubmit(true)}>保存连接并配置采集</button>` : nothing}</div>
      </resource-editor-shell>
    `;
  }

  private _renderDeleteDialog() {
    if (!this._showDeleteDialog || !this._deletingServer) return nothing;

    return html`
      <app-dialog .open=${true} .closable=${!this._isDeleting} size="sm" .closeOnOverlay=${false} title="确认删除" @app-dialog-close=${this._closeDeleteDialog}>
        <div style="text-align:center;padding:var(--space-md) 0">
          <div style="margin-bottom:var(--space-md);color:var(--warn);display:flex;justify-content:center;">
            ${icons['triangle-alert']}
          </div>
          <div style="font-size:var(--text-md);color:var(--muted);">
            确定要删除服务器 ${this._deletingServer.host} 吗？此操作不可撤销。
          </div>
          ${this._deleteError ? html`<p role="alert">${this._deleteError}</p>` : nothing}
        </div>
        <div slot="footer" aria-busy=${String(this._isDeleting)} style="display:flex;justify-content:center;gap:var(--space-md);">
          <button class="btn" .disabled=${this._isDeleting} @click=${this._closeDeleteDialog}>取消</button>
          <button class="btn danger" .disabled=${this._isDeleting} @click=${this._handleDelete}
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
