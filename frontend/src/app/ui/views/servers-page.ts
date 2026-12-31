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
import { sharedPageHostStyles, sharedResourceFormStyles } from "../../styles/shared-view-styles.ts";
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
import type { HertzBeatResourceSummary } from "../../../api/generated/public-api.js";
import { showToast } from "../components/app-toast-container.js";
import {
  appendMonitorOverrides, buildDeleteQuery, describeSyncToast, EMPTY_HERTZBEAT_CAPABILITIES,
  executeHertzBeatResourceSync, fetchHertzBeatCapabilities, formatHertzBeatSyncError, hertzbeatSyncBadge,
  isHertzBeatBound, missingCredentialBadge, renderAdvancedMonitorSection, renderDeleteRemoteOption,
  renderHertzBeatSyncButton, resolveEditCredentialState, validateMonitorOverrides,
  type EditCredentialState, type HertzBeatCapabilitiesState, type HertzBeatSyncOutcomeDto,
} from "../components/hertzbeat-resource-helpers.js";
import { SERVER_ENVIRONMENT_OPTIONS } from './server-environment.js';

interface ServerRow {
  id: number; host: string; port: number; label: string | null; os_type: string; os_version?: string | null;
  credential_type: "password" | "key"; status: "online" | "offline" | "error" | "unreachable";
  last_check_at: string | null; collection_enabled: boolean; created_at: string; updated_at: string;
  host_key_fingerprint: string; ssh_trust_mode?: string | null; environment?: string | null;
  related_instance_count?: number; hasCredential?: boolean; credentialUsable?: boolean; hertzbeat?: HertzBeatResourceSummary;
}

interface ServerFormData {
  host_key_fingerprint?: string; ssh_trust_mode?: string; host: string; port: number; label: string;
  environment: string; os_type: string; credential_type: "password" | "key"; credential_username: string; credential_value: string;
}

const CANONICAL_OS_OPTIONS = [
  { value: "kylin", label: "Kylin OS" },
  { value: "rhel", label: "Red Hat Enterprise Linux" },
  { value: "centos", label: "CentOS" },
  { value: "ubuntu", label: "Ubuntu" },
  { value: "debian", label: "Debian" },
  { value: "rocky", label: "Rocky Linux" },
  { value: "almalinux", label: "AlmaLinux" },
  { value: "openeuler", label: "openEuler" },
  { value: "anolis", label: "Anolis OS" },
] as const;

const DEFAULT_SERVER_FORM: ServerFormData = {
  host: "", port: 22, label: "", environment: "unknown", os_type: "centos",
  credential_type: "password", credential_username: "", credential_value: "",
};
const MASKED_SAVED_PASSWORD = "************";

type CanonicalOsKey = (typeof CANONICAL_OS_OPTIONS)[number]["value"] | "unknown";

function canonicalOsKey(value: string | null | undefined): CanonicalOsKey {
  const n = String(value ?? "").trim().toLowerCase();
  if (n.startsWith("kylin")) return "kylin";
  if (n.startsWith("rhel") || n.startsWith("redhat") || n.startsWith("red hat")) return "rhel";
  if (n.startsWith("centos")) return "centos";
  if (n.startsWith("ubuntu")) return "ubuntu";
  if (n.startsWith("debian")) return "debian";
  if (n.startsWith("rocky")) return "rocky";
  if (n.startsWith("alma")) return "almalinux";
  if (n.startsWith("openeuler")) return "openeuler";
  if (n.startsWith("anolis")) return "anolis";
  return "unknown";
}

function canonicalOsLabel(value: string | null | undefined): string {
  const key = canonicalOsKey(value);
  return CANONICAL_OS_OPTIONS.find(o => o.value === key)?.label ?? (value || "未知");
}

function serverCredentialCopy(isEdit: boolean, isPassword: boolean, rawState: EditCredentialState | null, switched: boolean) {
  const base = isPassword ? "SSH 密码" : "SSH 私钥";
  if (!isEdit) return { label: base, placeholder: `请输入 ${base}`, hint: "凭据将加密存储", note: "", state: "" };
  if (switched) {
    const prefix = rawState === "saved" ? "已切换 SSH 认证方式，不能沿用原凭据，请输入新的"
      : rawState === "unusable" ? "原凭据不可用且已切换 SSH 认证方式，请输入新的" : "尚未保存凭据且已切换 SSH 认证方式，请补录新的";
    return {
      label: `${base}（需重新录入）`,
      placeholder: isPassword ? "已切换为密码认证，请输入新的 SSH 密码" : "已切换为私钥认证，请输入新的 SSH 私钥",
      hint: "凭据将加密存储",
      note: `${prefix}${base}并保存。`,
      state: "switched",
    };
  }
  if (rawState === "unusable") {
    return {
      label: `${base}（已存凭据不可用）`,
      placeholder: "已存凭据不可解密/待轮换，请重新输入并保存",
      hint: "凭据将加密存储",
      note: "已存凭据不可解密/待轮换，请重新输入并保存；留空将保持不可用状态。",
      state: "unusable",
    };
  }
  if (rawState === "unsaved") {
    return {
      label: `${base}（尚未保存）`,
      placeholder: isPassword ? "尚未保存凭据，请补录" : "尚未保存私钥，请补录",
      hint: "凭据将加密存储",
      note: "尚未保存凭据，请补录（留空将保持为空，不影响已保存的本地配置但无法直连/同步）。",
      state: "unsaved",
    };
  }
  return {
    label: `${base}（已保存，留空沿用）`,
    placeholder: isPassword ? "已保存凭据，留空沿用" : "已保存私钥，留空沿用",
    hint: isPassword
      ? `当前已保存${base}，留空将沿用原凭据；点击右侧眼睛图标可查看已保存密码，输入新值将覆盖保存（加密存储）`
      : `当前已保存${base}，留空将沿用原凭据；输入新值将覆盖保存（加密存储）`,
    note: "",
    state: "",
  };
}

@customElement("servers-page")
export class ServersPage extends LitElement {
  static styles = [sharedFieldStyles, sharedBtnStyles, sharedResourceToolbarStyles, sharedPageHostStyles, sharedResourceFormStyles, css`
    .card { background: var(--card); border: 1px solid var(--border); border-radius: var(--radius-md); overflow: hidden; }
    .actions { display: inline-flex; flex-wrap: nowrap; align-items: center; gap: var(--space-xs); justify-content: center; white-space: nowrap; }
    .actions > button { white-space: nowrap; flex-shrink: 0; }
    @media (max-width: 768px) { .actions { flex-wrap: wrap; } }
    .loading { min-height: 300px; }
    .form-grid { display: grid; gap: var(--space-md); --app-form-field-label-width: 160px; }
    .form-grid app-form-field { margin-bottom: 0; }
    .password-input-wrap { position: relative; display: flex; align-items: center; }
    .password-input-wrap .form-input { width: 100%; padding-right: 36px; }
    .password-toggle-btn { position: absolute; right: 6px; top: 50%; transform: translateY(-50%); width: 26px; height: 26px; padding: 0; border: none; border-radius: var(--radius-sm); background: transparent; color: var(--muted); cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }
    .password-toggle-btn:hover:not(:disabled) { color: var(--text); background: var(--bg-hover, rgba(0, 0, 0, 0.04)); }
    .password-toggle-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
    .password-toggle-btn:disabled { opacity: 0.5; cursor: not-allowed; }
    .dialog-footer { justify-content: space-between; }
  `];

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
  @state() private _pendingLeaveAction: (() => void) | null = null;
  @state() private _isDeleting = false;
  @state() private _deleteError = "";
  @state() private _testingServerId: number | null = null;
  @state() private _syncingServerId: number | null = null;
  @state() private _testingConnection = false;
  @state() private _isSubmitting = false;
  @state() private _showCredential = false;
  @state() private _revealingCredential = false;
  @state() private _revealedCredential: string | null = null;
  @state() private _credentialDirty = false;
  @state() private _form: ServerFormData = { ...DEFAULT_SERVER_FORM };
  private _osTouched = false;
  private _editOriginalCredentialUsername = "";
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
  @state() private monitorInterval = '60';
  @state() private monitorHost = '';
  @state() private monitorPort = '';
  @state() private advancedMonitorOpen = false;
  @state() private deleteRemote = true;
  @state() private canForceLocalDelete = false;
  private initialMonitorOverrides = { interval: '60', host: '', port: '' };
  private _editingServer: ServerRow | null = null;
  private _editInitialForm: ServerFormData | null = null;

  private readonly listAccessChanged = (event: Event) => {
    this.inventoryRequest++; this.editorRequest++;
    this._servers = []; this.metricsLoading = false; this.canManageServerEditor = false;
    if (this._editingId !== null) { this._editingId = null; this._editingServer = null; this._showDialog = false; this._resetCredentialViewState(); }
    this._deletingServer = null; this._showDeleteDialog = false;
    if (event.type === 'slide-permissions-loaded' && hasListPermission('servers:view')) void this._loadServers();
    else { this._loading = false; this.inventoryError = '无法读取服务器清单，请确认登录和查看权限'; }
  };
  private readonly handleNavReset = (event: Event) => {
    if ((event as CustomEvent<{ tab?: string }>).detail?.tab === 'servers' && this._showDialog) this._closeDialog();
  };

  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener('slide-permissions-loaded', this.listAccessChanged);
    window.addEventListener('slide-session-expired', this.listAccessChanged);
    window.addEventListener('slide-nav-reset', this.handleNavReset);
  }
  override disconnectedCallback() {
    this.inventoryRequest++; this.editorRequest++;
    this._resetCredentialViewState();
    window.removeEventListener('slide-permissions-loaded', this.listAccessChanged);
    window.removeEventListener('slide-session-expired', this.listAccessChanged);
    window.removeEventListener('slide-nav-reset', this.handleNavReset);
    super.disconnectedCallback();
  }
  override firstUpdated() { void this._loadServers(); }
  async refreshReadData() { await this._loadServers(true); }

  private async _loadServers(background = false) {
    const request = ++this.inventoryRequest;
    this.canManageServerEditor = false;
    const management = readCurrentPermissions().then(
      p => ['servers:manage', 'servers:*', '*:manage', '*'].some(k => p.includes(k)), () => false);
    void management.then(ok => { if (request === this.inventoryRequest) this.canManageServerEditor = ok; });
    if (background !== true || this._servers.length === 0) this._loading = true;
    this.inventoryError = '';
    let failure = '服务器清单读取失败';
    try {
      const res = await authFetch("/api/servers", { signal: AbortSignal.timeout(15000) });
      if (request !== this.inventoryRequest) return;
      if (res.status === 401) {
        showToast("请先登录", "warning");
        window.dispatchEvent(new CustomEvent("slide-navigate", { detail: { tab: "chat" } }));
        return;
      }
      if (!res.ok) { if (res.status === 403) failure = '无法读取服务器清单，请确认查看权限'; throw new Error(); }
      const servers = await res.json();
      if (!Array.isArray(servers) || request !== this.inventoryRequest) { if (request === this.inventoryRequest) throw new Error(); return; }
      this._servers = servers;
      const caps = await fetchHertzBeatCapabilities();
      if (request !== this.inventoryRequest) return;
      this.hertzbeatCapabilities = caps;
      const url = new URL(location.href), edit = this._servers.find(s => s.id === Number(url.searchParams.get('edit')));
      if (url.searchParams.has('edit') && !this._showDialog) {
        const allowed = edit && await management;
        if (request !== this.inventoryRequest) return;
        url.searchParams.delete('edit');
        history.replaceState(history.state, '', url);
        if (allowed && edit && !this._showDialog) await this._openEditDialog(edit);
      }
      this.metricRefreshVersion++;
    } catch {
      if (request !== this.inventoryRequest) return;
      this._servers = []; this.inventoryError = failure;
    } finally {
      if (request === this.inventoryRequest) this._loading = false;
    }
  }

  private _resetCredentialViewState() {
    this._showCredential = false;
    this._revealingCredential = false;
    this._revealedCredential = null;
    this._credentialDirty = false;
  }

  private _openAddDialog() {
    this._editingId = null; this._editingServer = null;
    this._resetCredentialViewState();
    this.monitorInterval = '60'; this.monitorHost = ''; this.monitorPort = ''; this.advancedMonitorOpen = false;
    this.initialMonitorOverrides = { interval: '60', host: '', port: '' };
    this._osTouched = false; this._editOriginalOs = null;
    this._form = { ...DEFAULT_SERVER_FORM };
    this._editInitialForm = { ...this._form };
    this._testConnectionMessage = ""; this._testConnectionSuccess = null; this._testingConnection = false;
    this._showDialog = true;
  }

  private async _openEditDialog(server: ServerRow) {
    const request = ++this.editorRequest;
    this._editingId = server.id; this._editingServer = server;
    this._resetCredentialViewState();
    const bound = isHertzBeatBound(server.hertzbeat);
    this.monitorInterval = bound ? '60' : String(server.hertzbeat?.collectionInterval ?? 60);
    this.monitorHost = server.hertzbeat?.monitorHost ?? '';
    this.monitorPort = server.hertzbeat?.monitorPort ? String(server.hertzbeat.monitorPort) : '';
    this.advancedMonitorOpen = Boolean(this.monitorHost || this.monitorPort || (!bound && this.monitorInterval !== '60'));
    this.initialMonitorOverrides = { interval: this.monitorInterval, host: this.monitorHost, port: this.monitorPort };
    let credentialUsername = "", hasCredential = server.hasCredential, credentialUsable = server.credentialUsable;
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
    const originalOsType = server.os_type ?? "", recognized = canonicalOsKey(originalOsType);
    this._osTouched = false;
    this._editOriginalOs = recognized === "unknown" ? originalOsType : null;
    this._editOriginalCredentialUsername = credentialUsername;
    this._form = {
      host: server.host, port: server.port, label: server.label || "", environment: server.environment ?? "unknown",
      os_type: recognized === "unknown" ? originalOsType : recognized,
      host_key_fingerprint: server.host_key_fingerprint || undefined,
      ssh_trust_mode: server.ssh_trust_mode ?? undefined,
      credential_type: server.credential_type, credential_username: credentialUsername, credential_value: "",
    };
    this._editInitialForm = { ...this._form };
    this._testConnectionMessage = ""; this._testConnectionSuccess = null; this._testingConnection = false;
    this._showDialog = true;
  }

  private _hasBasicFormChanges(): boolean {
    if (!this._editInitialForm) return false;
    const keys = ['host', 'port', 'label', 'environment', 'os_type', 'host_key_fingerprint', 'ssh_trust_mode', 'credential_type', 'credential_username', 'credential_value'] as const;
    return keys.some(k => this._form[k] !== this._editInitialForm![k])
      || this.monitorInterval.trim() !== this.initialMonitorOverrides.interval.trim()
      || this.monitorHost.trim() !== this.initialMonitorOverrides.host.trim()
      || this.monitorPort.trim() !== this.initialMonitorOverrides.port.trim();
  }

  private _closeDialog() { if (!this._isSubmitting) this._confirmEditorLeave(() => this._finishCloseDialog()); }
  private _confirmEditorLeave(action: () => void) {
    if (this._hasBasicFormChanges() && !/jsdom/i.test(window.navigator?.userAgent ?? '')) {
      this._pendingLeaveAction = action;
      return;
    }
    action();
  }
  private _confirmDiscardChanges() {
    const action = this._pendingLeaveAction;
    this._pendingLeaveAction = null;
    action?.();
  }
  private _cancelDiscardChanges() {
    this._pendingLeaveAction = null;
  }
  private async _finishCloseDialog() {
    const id = this._editingId;
    this._showDialog = false; this._editingId = null; this._editingServer = null; this._editOriginalOs = null;
    this._resetCredentialViewState();
    this._testConnectionMessage = ""; this._testConnectionSuccess = null;
    await this.updateComplete;
    const table = this.renderRoot.querySelector<ResourceMetricsTable>('resource-metrics-table');
    await table?.updateComplete;
    await (table?.renderRoot.querySelector('app-data-table') as LitElement | null)?.updateComplete;
    if (id) await table?.focusEditAction(id);
    else this.renderRoot.querySelector<HTMLElement>('.resource-action--add')?.focus();
  }

  private _shouldSendEditedOsType(): boolean {
    return this._osTouched && CANONICAL_OS_OPTIONS.some(o => o.value === this._form.os_type);
  }
  private _onOsChange = (event: Event) => { this._osTouched = true; this._updateForm("os_type", (event.target as HTMLSelectElement).value); };
  private _updateForm<K extends keyof ServerFormData>(field: K, value: ServerFormData[K]) {
    if (field === "credential_value") this._credentialDirty = true;
    const next: ServerFormData = { ...this._form, [field]: value };
    if (field === "host_key_fingerprint" && typeof value === "string" && value.trim() && next.ssh_trust_mode === "pending") {
      next.ssh_trust_mode = "pinned";
    }
    this._form = next;
  }

  private _onAuthTypeChange(nextType: "password" | "key") {
    if (nextType === this._form.credential_type) return;
    this._resetCredentialViewState();
    this._form = { ...this._form, credential_type: nextType, credential_value: "" };
  }

  private _canRevealSavedPassword(isEdit: boolean, rawState: EditCredentialState | null, switched: boolean): boolean {
    return isEdit && this._form.credential_type === "password" && !switched && rawState === "saved";
  }

  private _isShowingMaskedSavedPlaceholder(isEdit: boolean, rawState: EditCredentialState | null, switched: boolean): boolean {
    return this._canRevealSavedPassword(isEdit, rawState, switched)
      && !this._credentialDirty
      && !this._showCredential
      && this._revealedCredential === null;
  }

  private _displayedPasswordValue(isEdit: boolean, rawState: EditCredentialState | null, switched: boolean): string {
    if (this._credentialDirty) return this._form.credential_value;
    if (this._revealedCredential !== null) return this._revealedCredential;
    if (this._isShowingMaskedSavedPlaceholder(isEdit, rawState, switched)) return MASKED_SAVED_PASSWORD;
    return this._form.credential_value;
  }

  private _onPasswordMouseDown(e: MouseEvent, showingMasked: boolean) {
    if (!showingMasked) return;
    const input = e.currentTarget as HTMLInputElement;
    if (document.activeElement !== input) {
      e.preventDefault();
      input.focus();
      input.select();
    }
  }

  private _onPasswordFocusOrClick(e: Event, showingMasked: boolean) {
    if (showingMasked) (e.currentTarget as HTMLInputElement).select();
  }

  private _onPasswordInput(e: Event, showingMasked: boolean) {
    const input = e.target as HTMLInputElement;
    let next = input.value;
    if (showingMasked) {
      if (next.length < MASKED_SAVED_PASSWORD.length && MASKED_SAVED_PASSWORD.includes(next)) {
        next = "";
      } else if (next.startsWith(MASKED_SAVED_PASSWORD)) {
        next = next.slice(MASKED_SAVED_PASSWORD.length);
      } else if (next.endsWith(MASKED_SAVED_PASSWORD)) {
        next = next.slice(0, -MASKED_SAVED_PASSWORD.length);
      }
      if (input.value !== next) input.value = next;
    }
    this._updateForm("credential_value", next);
  }

  private async _toggleCredentialVisibility(isEdit: boolean, rawState: EditCredentialState | null, switched: boolean) {
    if (this._revealingCredential) return;
    if (this._showCredential) {
      this._showCredential = false;
      if (!this._credentialDirty) this._revealedCredential = null;
      return;
    }
    if (!this._credentialDirty && this._revealedCredential === null && this._editingId !== null && this._canRevealSavedPassword(isEdit, rawState, switched)) {
      const request = this.editorRequest;
      const serverId = this._editingId;
      this._revealingCredential = true;
      try {
        const res = await authFetch(`/api/servers/${serverId}/reveal-credential`, { method: "POST" });
        const body = await res.json().catch(() => ({})) as { credential_value?: string; error?: string };
        if (request !== this.editorRequest || this._editingId !== serverId || !this._showDialog) return;
        if (!res.ok || typeof body.credential_value !== "string") {
          showToast(body.error || "无法获取已保存的密码", "error");
          return;
        }
        this._revealedCredential = body.credential_value;
        this._showCredential = true;
      } catch {
        if (request === this.editorRequest && this._editingId === serverId && this._showDialog) {
          showToast("获取已保存的密码失败", "error");
        }
      } finally {
        if (request === this.editorRequest) this._revealingCredential = false;
      }
      return;
    }
    this._showCredential = true;
  }

  private async _handleSubmit() {
    if (this._isSubmitting) return;
    const isEdit = this._editingId !== null;
    const allowEmptyAdoptedUsername = Boolean(
      isEdit && this._editingServer?.hertzbeat?.ownership === 'adopted' && !this._editOriginalCredentialUsername && !this._form.credential_value);
    if (!this._form.host || (!this._form.credential_username && !allowEmptyAdoptedUsername)) {
      showToast("请填写主机地址和SSH用户名", "warning"); return;
    }
    if (!isEdit && !this._form.credential_value) { showToast("请输入SSH密码或私钥", "warning"); return; }
    const bound = isEdit && isHertzBeatBound(this._editingServer?.hertzbeat);
    const overrideError = validateMonitorOverrides(bound ? '60' : this.monitorInterval, this.monitorPort, this.monitorHost);
    if (overrideError) { showToast(overrideError, "warning"); return; }

    this._isSubmitting = true;
    try {
      const body: Record<string, unknown> = {
        ...this._form,
        environment: this._form.environment === "unknown" ? null : this._form.environment,
      };
      if (this._form.credential_type === "password") delete body.ssh_trust_mode;
      if (isEdit) {
        if (bound) { delete body.host; delete body.port; }
        if (!body.credential_value) delete body.credential_value;
        if (!body.credential_username || (!body.credential_value && body.credential_username === this._editOriginalCredentialUsername)) {
          delete body.credential_username;
        }
        if (this._form.credential_type === this._editInitialForm?.credential_type) delete body.credential_type;
        if (this._form.ssh_trust_mode === this._editInitialForm?.ssh_trust_mode) delete body.ssh_trust_mode;
        if (this._form.host_key_fingerprint === this._editInitialForm?.host_key_fingerprint) delete body.host_key_fingerprint;
        if (!this._shouldSendEditedOsType()) delete body.os_type;
      }
      appendMonitorOverrides(
        body,
        { interval: bound ? '60' : this.monitorInterval, host: this.monitorHost, port: this.monitorPort },
        bound ? { ...this.initialMonitorOverrides, interval: '60' } : this.initialMonitorOverrides,
        isEdit,
      );
      const res = await authFetch(isEdit ? `/api/servers/${this._editingId}` : "/api/servers", {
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
    this._deleteError = ""; this.deleteRemote = true; this.canForceLocalDelete = false;
    this._deletingServer = server; this._showDeleteDialog = true;
  }

  private _closeDeleteDialog(event?: Event) {
    if (this._isDeleting) { event?.preventDefault(); return; }
    this._showDeleteDialog = false; this._deletingServer = null; this._deleteError = "";
    this.deleteRemote = true; this.canForceLocalDelete = false;
  }

  private async _handleDelete(forceLocal = false) {
    if (!this._deletingServer || this._isDeleting) return;
    const server = this._deletingServer;
    const query = buildDeleteQuery({ deleteRemote: !server.hertzbeat?.monitorId || this.deleteRemote, forceLocal });
    this._isDeleting = true; this._deleteError = "";
    try {
      const res = await authFetch(`/api/servers/${server.id}${query}`, { method: "DELETE" });
      if (!res.ok) {
        const err = await res.json().catch(() => null) as { error?: string; forceLocalAllowed?: boolean } | null;
        if (err?.error === 'HERTZBEAT_REMOTE_DELETE_FAILED' || err?.forceLocalAllowed === true) this.canForceLocalDelete = true;
        throw new Error(formatHertzBeatSyncError(err?.error, "删除失败"));
      }
      this._showDeleteDialog = false; this._deletingServer = null; this.deleteRemote = true; this.canForceLocalDelete = false;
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
      if (await executeHertzBeatResourceSync('server', srv.id, () => this.isConnected)) await this._loadServers();
    } finally { this._syncingServerId = null; }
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
    } catch (err: any) { showToast(err?.message || "测试失败", "error"); }
    finally { this._testingServerId = null; }
  }

  private async _handleTestConnection() {
    if (!this._form.host || !this._form.credential_username) { showToast("请先填写主机地址和SSH用户名", "warning"); return; }
    this._testingConnection = true; this._testConnectionMessage = ""; this._testConnectionSuccess = null;
    try {
      const isEdit = this._editingId !== null;
      const url = isEdit ? `/api/servers/${this._editingId}/test-connection` : "/api/servers/test-connection";
      const payload: Record<string, unknown> = {
        host: this._form.host, port: this._form.port, credential_type: this._form.credential_type,
        credential_username: this._form.credential_username,
        ...(this._form.host_key_fingerprint ? { host_key_fingerprint: this._form.host_key_fingerprint } : {}),
        ...(this._form.credential_type === "key" && this._form.ssh_trust_mode ? { ssh_trust_mode: this._form.ssh_trust_mode } : {}),
      };
      if (!isEdit || this._form.credential_value) payload.credential_value = this._form.credential_value;
      const res = await authFetch(url, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const result = await res.json().catch(() => ({}));
      if (res.ok && result.success) {
        this._testConnectionSuccess = true;
        this._testConnectionMessage = `连接成功：${this._form.host}:${this._form.port}`;
      } else {
        this._testConnectionSuccess = false;
        const raw = String(result.error ?? '');
        const hint = result.error === 'SSH_TRUST_CONFIRMATION_REQUIRED' ? '（主机身份待确认，请核验 SSH 指纹）'
          : /auth|password|key|permission/i.test(raw) ? '（SSH 认证失败，请核对用户名与凭据）'
          : /timeout|unreachable|econnrefused|ehostunreach|enetunreach/i.test(raw) ? '（网络或端口不可达，请检查主机地址、SSH 端口及防火墙）' : '';
        this._testConnectionMessage = `连接失败：${result.error || "未知错误"}${hint}`;
      }
    } catch (err: any) {
      this._testConnectionSuccess = false;
      this._testConnectionMessage = `连接失败：${err.message}`;
    } finally { this._testingConnection = false; }
  }

  private _navigateToDetail(serverId: number) {
    captureListReturn(this, 'server', serverId, {
      search: this._searchQuery, os: this._osFilter, status: this._connectionFilter,
      monitoring: this._statusFilter, environment: this._environmentFilter, relation: this._relationFilter,
    });
    window.dispatchEvent(new CustomEvent("slide-navigate", { detail: { tab: "server-detail", serverId } }));
  }

  private get _filteredServers(): ServerRow[] {
    return this._servers.filter(s =>
      (this._osFilter === "all" || canonicalOsKey(s.os_type) === this._osFilter)
      && (this._connectionFilter === "all" || s.status === this._connectionFilter)
      && (this._environmentFilter === "all" || (s.environment ?? "unknown") === this._environmentFilter)
      && (this._relationFilter === "all" || (this._relationFilter === "linked" ? Number(s.related_instance_count ?? 0) > 0 : Number(s.related_instance_count ?? 0) === 0)));
  }

  private get _activeFilterCount(): number {
    return [this._searchQuery.trim(), this._osFilter, this._connectionFilter, this._statusFilter, this._environmentFilter, this._relationFilter]
      .filter(v => Boolean(v) && v !== "all").length;
  }

  private _resetFilters() {
    this._searchQuery = ""; this._osFilter = "all"; this._connectionFilter = "all";
    this._statusFilter = "all"; this._environmentFilter = "all"; this._relationFilter = "all";
  }

  private _getRows() {
    return this._filteredServers.map(srv => {
      const hb = srv.hertzbeat, badge = hertzbeatSyncBadge(hb), name = srv.label?.trim() || srv.host;
      const credBadge = missingCredentialBadge(srv.hasCredential, srv.credentialUsable, '监控同步与按需 SSH 诊断');
      return {
        id: srv.id, type: canonicalOsLabel(srv.os_type), searchValues: [srv.label, srv.host, srv.os_type],
        host: html`<span class="resource-name-cell"><span class="resource-name"><button class="btn-ghost" title=${name} @click=${() => this._navigateToDetail(srv.id)}>${name}</button><span class="full-value" aria-hidden="true">${name}</span></span>${credBadge ? html`<app-badge variant=${credBadge.variant} title=${credBadge.title}>${credBadge.label}</app-badge>` : nothing}${srv.credential_type === "key" ? html`<app-badge variant=${srv.host_key_fingerprint ? "ok" : srv.ssh_trust_mode === "pending" ? "warn" : "muted"}>${srv.host_key_fingerprint ? "SSH 指纹校验" : srv.ssh_trust_mode === "pending" ? "SSH 待确认（暂停）" : "SSH 未验证指纹"}</app-badge>` : nothing}${badge ? html`<app-badge variant=${badge.variant} title=${badge.title}>${badge.label}</app-badge>` : nothing}</span>`,
        address: `${srv.host}:${srv.port ?? 22}`,
        label: srv.label || html`<span style="color:var(--muted);">—</span>`,
        os_type: html`<app-badge variant="muted">${canonicalOsLabel(srv.os_type)}</app-badge>`,
        actions: html`<div class="actions">
          <button class="btn-sm" data-resource-detail-id=${srv.id} @click=${() => this._navigateToDetail(srv.id)}>详情</button>
          ${renderHertzBeatSyncButton({ id: srv.id, managedInventory: this.hertzbeatCapabilities.managedInventory, syncStatus: hb?.syncStatus, canManage: this.canManageServerEditor, managePermissionHint: "需要服务器管理权限", syncingId: this._syncingServerId, onSync: () => void this._syncServerMonitor(srv) })}
          <button class="btn-sm" title=${this.canManageServerEditor ? "编辑服务器" : "需要服务器管理权限"} .disabled=${!this.canManageServerEditor} data-resource-edit-id=${srv.id} @click=${() => this.canManageServerEditor && this._openEditDialog(srv)}>编辑</button>
          <button class="btn-sm" @click=${() => this._testServer(srv)} .disabled=${!this.canManageServerEditor || this._testingServerId !== null} title=${!this.canManageServerEditor ? "需要服务器管理权限" : this._testingServerId !== null ? "已有服务器正在采集，请稍候" : "主动采集一次 SSH 诊断证据（非表单连通性测试）"}>${this._testingServerId === srv.id ? "采集中…" : "诊断采集"}</button>
          <button class="btn-sm danger" title=${this.canManageServerEditor ? "删除服务器" : "需要服务器管理权限"} .disabled=${!this.canManageServerEditor} @click=${() => this._confirmDelete(srv)}>删除</button>
        </div>`,
      };
    });
  }

  private _renderToolbarActions(showReset: boolean) {
    return html`<div class="toolbar-actions">
      ${showReset && this._activeFilterCount > 0 ? html`<button class="btn-ghost resource-filter-reset" @click=${this._resetFilters}>重置筛选</button>` : nothing}
      <button aria-busy=${String(this._loading || this.metricsLoading)} class="btn btn-refresh resource-action resource-action--refresh" type="button" .disabled=${this._loading || this.metricsLoading} @click=${this._loadServers}>刷新</button>
      <button class="btn-primary resource-action resource-action--add" type="button" aria-label="添加服务器" .disabled=${!this.canManageServerEditor} title=${this.canManageServerEditor ? '添加服务器' : '需要服务器管理权限'} @click=${() => this.canManageServerEditor && this._openAddDialog()}>${icons['plus']} 添加</button>
    </div>`;
  }

  override render() {
    if (this._showDialog) return this._renderFormDialog();
    if (this._loading && this._servers.length === 0) {
      return html`<div class="page"><header class="resource-page-header"><h1>服务器</h1></header><div class="loading">加载中...</div></div>`;
    }
    const rows = this._servers.length > 0 ? this._getRows() : [];
    const columns = [
      { key: "host", label: "主机名称", width: "16rem" }, { key: "address", label: "地址", width: "11.5rem" },
      { key: "version", label: "系统版本", width: "13rem" }, { key: "actions", label: "操作", width: "15rem" },
    ];
    return html`<div class="page"><header class="resource-page-header"><h1>服务器</h1></header>
      <div class="card">
        <div class="toolbar resource-toolbar">
          ${this._servers.length > 0 ? html`
            <div class="search-box">
              <span class="search-icon"><span style="width:14px;height:14px;display:flex;">${icons['search']}</span></span>
              <input class="search-input" placeholder="搜索主机、标签、操作系统、版本、状态（空格组合）" name="search-servers" autocomplete="off" .value=${this._searchQuery} @input=${(e: any) => (this._searchQuery = e.target.value)} />
            </div>
            <select class="form-select filter-select" aria-label="OS filter" .value=${this._osFilter} @change=${(e: Event) => (this._osFilter = (e.target as HTMLSelectElement).value)}>
              <option value="all">操作系统</option>${CANONICAL_OS_OPTIONS.map(o => html`<option value=${o.value}>${o.label}</option>`)}
            </select>
            <select class="form-select filter-select" aria-label="连接状态筛选" .value=${this._connectionFilter} @change=${(e: Event) => (this._connectionFilter = (e.target as HTMLSelectElement).value)}>
              <option value="all">连接状态</option><option value="online">在线</option><option value="offline">离线</option><option value="unreachable">不可达</option><option value="error">异常</option>
            </select>
            <select class="form-select filter-select" aria-label="监控状态筛选" .value=${monitoringFilter(this._statusFilter)} @change=${(e: Event) => (this._statusFilter = monitoringFilter((e.target as HTMLSelectElement).value))}>
              ${monitoringOptions().map(([k, l]) => html`<option value=${k}>${l}</option>`)}
            </select>
            <select class="form-select filter-select" aria-label="Environment filter" .value=${this._environmentFilter} @change=${(e: Event) => (this._environmentFilter = (e.target as HTMLSelectElement).value)}>
              <option value="all">环境</option>${SERVER_ENVIRONMENT_OPTIONS.map(o => html`<option value=${o.value}>${o.label}</option>`)}
            </select>
            <select class="form-select filter-select" aria-label="Database relation filter" .value=${this._relationFilter} @change=${(e: Event) => (this._relationFilter = (e.target as HTMLSelectElement).value)}>
              <option value="all">关联状态</option><option value="linked">已关联数据库</option><option value="unlinked">未关联数据库</option>
            </select>
          ` : nothing}
          ${this._renderToolbarActions(this._servers.length > 0)}
        </div>
        ${this._servers.length === 0
          ? (this.inventoryError
            ? html`<div class="error" role="alert">${this.inventoryError}<button class="btn btn-refresh" @click=${() => this._loadServers()}>重试读取清单</button></div>`
            : html`<app-empty-state title="暂无服务器" description="点击右上角添加按钮创建第一个服务器" icon="server"></app-empty-state>`)
          : rows.length > 0
            ? html`<resource-metrics-table resourceType="server" .statusFilter=${monitoringFilter(this._statusFilter)} .refreshVersion=${this.metricRefreshVersion} @resource-metrics-loading=${(e: CustomEvent<boolean>) => { this.metricsLoading = e.detail; }} .search=${this._searchQuery} .columns=${columns} .entries=${rows} @resource-metric-open=${(e: CustomEvent<{ id: number }>) => this._navigateToDetail(e.detail.id)}></resource-metrics-table>`
            : html`<app-empty-state title="无匹配服务器" description="尝试更换搜索关键词" icon="search"></app-empty-state>`}
      </div>
      ${this._renderDeleteDialog()}
    </div>`;
  }

  private _renderFormDialog() {
    if (!this._showDialog) return nothing;
    const isEdit = this._editingId !== null, isPassword = this._form.credential_type === "password";
    const switched = isEdit && this._editingServer !== null && this._form.credential_type !== this._editingServer.credential_type;
    const rawCredentialState = isEdit ? resolveEditCredentialState(this._editingServer) : null;
    const cred = serverCredentialCopy(isEdit, isPassword, rawCredentialState, switched);
    const showingMaskedSaved = this._isShowingMaskedSavedPlaceholder(isEdit, rawCredentialState, switched);
    const displayedPassword = this._displayedPasswordValue(isEdit, rawCredentialState, switched);
    const togglePasswordLabel = this._revealingCredential ? "正在读取已保存密码…" : this._showCredential ? "隐藏密码" : (showingMaskedSaved ? "显示已保存的密码" : "显示密码");
    const bound = isEdit && isHertzBeatBound(this._editingServer?.hertzbeat), identityLocked = this._isSubmitting || bound;
    const monitorTargetChanged = bound && (this.monitorHost.trim() !== this.initialMonitorOverrides.host.trim() || this.monitorPort.trim() !== this.initialMonitorOverrides.port.trim());
    return html`<resource-editor-shell .heading=${isEdit ? "编辑服务器" : "添加服务器"} .caption=${`${this._form.label || this._form.host || '新资源'} · ${this._form.os_type} · ${this._form.host}:${this._form.port}`} .busy=${this._isSubmitting} @editor-close=${this._closeDialog}>
      ${isEdit ? html`<button slot="actions" class="btn btn-ghost" @click=${() => this._confirmEditorLeave(() => this._navigateToDetail(this._editingId!))}>查看资源详情 ↗</button>` : nothing}
      <app-card slot="basic"><h2 slot="header">连接与识别</h2><div class="form-grid">
        <div class="form-row">
          <app-form-field label="IP/主机名" required .inline=${true}><input class="form-input" type="text" .value=${this._form.host} .disabled=${identityLocked} @input=${(e: any) => this._updateForm("host", e.target.value)} placeholder="192.168.1.100" /></app-form-field>
          <app-form-field label="SSH端口" .inline=${true}><input class="form-input" type="number" .value=${this._form.port} .disabled=${identityLocked} @input=${(e: any) => this._updateForm("port", parseInt(e.target.value) || 22)} placeholder="22" /></app-form-field>
        </div>
        <div class="form-row">
          <app-form-field label="标签 (可选)" .inline=${true}><input class="form-input" type="text" .value=${this._form.label} @input=${(e: any) => this._updateForm("label", e.target.value)} placeholder="例如：生产环境主服务器" /></app-form-field>
          <app-form-field label="环境" .inline=${true}><select class="form-select" aria-label="环境" .value=${this._form.environment} @change=${(e: Event) => this._updateForm("environment", (e.target as HTMLSelectElement).value)}>${SERVER_ENVIRONMENT_OPTIONS.map(o => html`<option value=${o.value} ?selected=${o.value === this._form.environment}>${o.label}</option>`)}</select></app-form-field>
        </div>
        <div class="form-row">
          <app-form-field label="操作系统" .inline=${true}><select class="form-select" .value=${this._form.os_type} @change=${this._onOsChange}>${this._editOriginalOs !== null ? html`<option .value=${this._editOriginalOs} ?selected=${this._form.os_type === this._editOriginalOs}>${this._editOriginalOs.trim() || "未知"}</option>` : nothing}${CANONICAL_OS_OPTIONS.map(o => html`<option value=${o.value} ?selected=${o.value === this._form.os_type}>${o.label}</option>`)}</select></app-form-field>
          <app-form-field label="SSH 认证方式" .inline=${true}><app-ssh-auth-selector .value=${this._form.credential_type} @ssh-auth-change=${(e: CustomEvent<{ value: "password" | "key" }>) => this._onAuthTypeChange(e.detail.value)}></app-ssh-auth-selector></app-form-field>
        </div>
        ${!isPassword ? html`
          <app-form-field label="SSH 主机身份策略" .inline=${true}><select class="form-select" aria-label="SSH 主机身份策略" .value=${this._form.ssh_trust_mode || (this._form.host_key_fingerprint ? "pinned" : "insecure")} @change=${(e: any) => this._updateForm("ssh_trust_mode", e.target.value)}>${this._form.ssh_trust_mode === "pending" ? html`<option value="pending" disabled>待确认（暂停 SSH）</option>` : nothing}<option value="insecure">不验证指纹（默认）</option><option value="pinned">固定指纹</option></select></app-form-field>
          <app-form-field label="SSH 主机密钥指纹" .inline=${true}><input aria-label="SSH 主机密钥指纹" class="form-input" .value=${this._form.host_key_fingerprint || ""} @input=${(e: any) => this._updateForm("host_key_fingerprint", e.target.value)} placeholder="SHA256:…" /></app-form-field>
          ${(this._form.ssh_trust_mode || (this._form.host_key_fingerprint ? "pinned" : "insecure")) === "insecure" ? html`<p role="status">默认跳过 SSH 主机指纹校验以便内网快速接入；若填写下方 SHA256 指纹仍会严格校验。</p>` : html`<p>已启用固定指纹校验，请通过受信任渠道核验并填写下方 SHA256 指纹。</p>`}
        ` : nothing}
        <app-form-field label="SSH 用户名" required .inline=${true}><input class="form-input" type="text" .value=${this._form.credential_username} @input=${(e: any) => this._updateForm("credential_username", e.target.value)} placeholder="root" /></app-form-field>
        <app-form-field label=${cred.label} hint=${cred.hint} .required=${!isEdit || switched} .inline=${true}>
          ${isPassword
            ? html`<div class="password-input-wrap">
                <input name="credential_value" class="form-input" type=${this._showCredential ? "text" : "password"} autocomplete="new-password" .value=${displayedPassword} @mousedown=${(e: MouseEvent) => this._onPasswordMouseDown(e, showingMaskedSaved)} @focus=${(e: FocusEvent) => this._onPasswordFocusOrClick(e, showingMaskedSaved)} @click=${(e: MouseEvent) => this._onPasswordFocusOrClick(e, showingMaskedSaved)} @input=${(e: Event) => this._onPasswordInput(e, showingMaskedSaved)} placeholder=${cred.placeholder} />
                <button type="button" class="password-toggle-btn" data-action="toggle-credential-visibility" aria-label=${togglePasswordLabel} title=${togglePasswordLabel} aria-pressed=${String(this._showCredential)} aria-busy=${String(this._revealingCredential)} ?disabled=${this._revealingCredential || this._isSubmitting} @click=${() => void this._toggleCredentialVisibility(isEdit, rawCredentialState, switched)}>${this._showCredential ? icons["eye-off"] : icons["eye"]}</button>
              </div>`
            : html`<textarea name="credential_value" class="form-textarea" .value=${this._form.credential_value} @input=${(e: any) => this._updateForm("credential_value", e.target.value)} placeholder=${cred.placeholder} rows="4"></textarea>`}
          ${cred.note ? html`<p class="monitor-note monitor-note--warn" role="note" data-credential-state=${cred.state}>${cred.note}</p>` : nothing}
        </app-form-field>
        ${!isPassword ? html`<p class="monitor-note monitor-note--warn">提示：HertzBeat 暂不支持自动推送 SSH 私钥认证，该服务器将仅在 Slide 本地保存用于按需诊断。</p>` : nothing}
        ${bound ? html`<p class="monitor-note">该服务器已关联 HertzBeat 监控任务${this._editingServer?.hertzbeat?.monitorId ? `（#${this._editingServer.hertzbeat.monitorId}）` : ''}，主机与 SSH 端口已锁定；如需变更目标请删除后重建。</p>` : nothing}
        ${renderAdvancedMonitorSection({
          open: this.advancedMonitorOpen, bound, disabled: this._isSubmitting,
          interval: this.monitorInterval, host: this.monitorHost, port: this.monitorPort, targetChanged: monitorTargetChanged,
          extraParamsHint: '超时、连接复用、代理设置', hostHint: '仅当 HertzBeat 需经不同地址采集时填写（如 host.docker.internal）', portHint: '1–65535，留空沿用 SSH 端口',
          onToggle: v => { this.advancedMonitorOpen = v; }, onIntervalInput: v => { this.monitorInterval = v; },
          onHostInput: v => { this.monitorHost = v; }, onPortInput: v => { this.monitorPort = v; },
        })}
        ${this._testConnectionMessage ? html`<div class="test-result ${this._testConnectionSuccess ? "success" : "error"}">${this._testConnectionMessage}</div>` : nothing}
      </div>
      <div slot="footer" class="dialog-footer"><div></div><div class="dialog-footer-right">
        <button class="btn" @click=${this._handleTestConnection} .disabled=${this._testingConnection}>${this._testingConnection ? "测试中…" : "测试连接"}</button>
        <button class="btn" @click=${this._closeDialog}>取消</button>
        <button class="btn-primary" @click=${() => void this._handleSubmit()} .disabled=${this._isSubmitting}>${this._isSubmitting ? "保存中…" : "保存"}</button>
      </div></div></app-card>
    </resource-editor-shell>
    ${this._pendingLeaveAction ? html`<app-dialog .open=${true} size="sm" title="放弃未保存的更改" @app-dialog-close=${this._cancelDiscardChanges}>
      <p style="margin:0;color:var(--text);line-height:1.6;">基本连接信息有未保存的更改，确定放弃并离开吗？</p>
      <div slot="footer">
        <button type="button" class="btn" @click=${this._cancelDiscardChanges}>继续编辑</button>
        <button type="button" class="btn-primary btn-danger" data-action="confirm-discard-server" @click=${this._confirmDiscardChanges}>放弃更改</button>
      </div>
    </app-dialog>` : nothing}`;
  }

  private _renderDeleteDialog() {
    if (!this._showDeleteDialog || !this._deletingServer) return nothing;
    return html`<app-dialog .open=${true} .closable=${!this._isDeleting} size="sm" .closeOnOverlay=${false} title="确认删除" @app-dialog-close=${this._closeDeleteDialog}>
      <div style="text-align:center;padding:var(--space-md) 0">
        <div style="margin-bottom:var(--space-md);color:var(--warn);display:flex;justify-content:center;">${icons['triangle-alert']}</div>
        <div style="font-size:var(--text-md);color:var(--muted);">确定要删除服务器 ${this._deletingServer.host} 吗？若存在关联数据库实例或历史巡检报告将被阻止；历史告警记录将保留，地址可重新纳管。</div>
        ${renderDeleteRemoteOption({ monitorId: this._deletingServer.hertzbeat?.monitorId ?? null, isAdopted: this._deletingServer.hertzbeat?.ownership === 'adopted', checked: this.deleteRemote, disabled: this._isDeleting, onChange: c => { this.deleteRemote = c; this.canForceLocalDelete = false; } })}
        ${this._deleteError ? html`<p role="alert">${this._deleteError}</p>` : nothing}
      </div>
      <div slot="footer" aria-busy=${String(this._isDeleting)} style="display:flex;justify-content:center;gap:var(--space-md);flex-wrap:wrap;">
        <button class="btn" .disabled=${this._isDeleting} @click=${this._closeDeleteDialog}>取消</button>
        ${this.canForceLocalDelete ? html`<button class="btn-danger-outline" .disabled=${this._isDeleting} @click=${() => void this._handleDelete(true)}>${this._isDeleting ? '删除中...' : '仅删除本地记录（强制）'}</button>` : nothing}
        <button class="btn danger" .disabled=${this._isDeleting} @click=${() => void this._handleDelete(false)}>${this._isDeleting ? '删除中...' : '确认删除'}</button>
      </div>
    </app-dialog>`;
  }
}

if (!customElements.get("servers-page")) customElements.define("servers-page", ServersPage);
