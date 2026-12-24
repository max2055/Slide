import { captureListReturn, restoredListState } from '../components/resource-detail-context.js';
import { hasListPermission } from '../components/resource-list-access.js';
import "../components/resource-metrics-table.js";
import type { ResourceMetricsTable } from "../components/resource-metrics-table.js";
import "../components/app-card.js";
import { sharedFieldStyles } from "../../styles/shared-field-styles.ts";
import { LitElement, html, css, nothing } from "lit";
import { sharedBtnStyles } from "../../styles/shared-btn-styles.ts";
import { sharedResourceToolbarStyles } from "../../styles/shared-resource-toolbar-styles.ts";
import { sharedPageHostStyles, sharedResourceFormStyles } from "../../styles/shared-view-styles.ts";
import { customElement, state } from "lit/decorators.js";
import "../components/app-badge.js";
import "../components/app-dialog.js";
import "../components/app-form-field.js";
import "../components/app-empty-state.js";
import "../components/instance-host-field.js";
import { icons } from "../../../icons.js";
import { authFetch } from "../../../api/index.js";
import { showToast } from "../components/app-toast-container.js";
import type {
  DatabaseInstance, HertzBeatResourceSummary, InstanceHostMapping, InstanceHostsResponse,
  ReplaceInstanceHostsRequest, ReplaceInstanceHostsResponse,
} from "../../../api/generated/public-api.js";
import {
  appendMonitorOverrides, buildDeleteQuery, describeSyncToast, EMPTY_HERTZBEAT_CAPABILITIES,
  executeHertzBeatResourceSync, fetchHertzBeatCapabilities, formatHertzBeatSyncError, hertzbeatSyncBadge,
  isHertzBeatBound, missingCredentialBadge, mysqlVersionNotice, renderAdvancedMonitorSection,
  renderDeleteRemoteOption, renderHertzBeatSyncButton, resolveEditCredentialState, utf8ByteLength,
  validateMonitorOverrides, type HertzBeatCapabilitiesState, type HertzBeatSyncOutcomeDto,
} from "../components/hertzbeat-resource-helpers.js";
import { monitoringFilter, monitoringOptions } from '../components/resource-monitoring-status.js';

interface InstanceFormData {
  name: string; environment: string; db_type: string; host: string; port: number;
  username: string; password: string; database_name: string; description: string;
}

const DEFAULT_DB_PORTS: Record<string, number> = { mysql: 3306, postgresql: 5432, oracle: 1521, dameng: 5236 };
const EMPTY_INSTANCE_FORM: InstanceFormData = {
  name: "", environment: "development", db_type: "", host: "", port: 0, username: "", password: "", database_name: "", description: "",
};

export function buildTestConnectionPayload(formData: InstanceFormData) {
  const { host, port, username, password, database_name, db_type } = formData;
  return { host, port, username, password, database_name, db_type };
}

export function validateTestConnectionForm(formData: Pick<InstanceFormData, "host" | "username" | "password">): string | null {
  if (!String(formData.host ?? "").trim()) return "请输入主机地址";
  if (!String(formData.username ?? "").trim()) return "请输入用户名";
  if (!String(formData.password ?? "").trim()) return "请输入密码";
  return null;
}

const stripConnPrefix = (text: string) => text.replace(/^连接失败[：:]\s*/, "").trim();

export function normalizeDatabaseTargetPolicyMessage(message: unknown): string | null {
  const body = stripConnPrefix(String(message ?? "").trim());
  if (!body) return null;
  if (/^DB_TARGET_ADDRESS_DENIED(?=$|[\s:：,.)\]])/i.test(body)) {
    return "目标地址被安全策略拒绝：不允许连接回环地址（127.0.0.0/8、::1）、链路本地或云元数据地址，请填写可路由的内网或公网数据库 IP，或解析到允许地址的域名";
  }
  if (/^DB_TARGET_INVALID_HOST(?=$|[\s:：,.)\]])/i.test(body)) {
    return "主机地址无效或不被允许：不允许使用 localhost、空白或含路径分隔符的地址，请填写可路由的数据库 IP 或域名";
  }
  if (/^DB_TARGET_DNS_FAILED(?=$|[\s:：,.)\]])/i.test(body)) return "无法解析目标主机域名，请核对主机地址或改用可路由的数据库 IP";
  if (/^DB_TARGET_(?:INVALID_PORT|PORT_DENIED)(?=$|[\s:：,.)\]])/i.test(body)) return "目标端口无效或被策略拒绝，请填写 1～65535 之间允许访问的端口";
  return null;
}

const ORACLE_DIAG_RE = /^ORACLE_(?:LEGACY_SERVER_REQUIRES_THICK_MODE|THICK_MODE_UNAVAILABLE|DRIVER_MODE_INVALID)(?=$|[\s:：,.)\]])/i;
const NON_AUTH_LEADING_RE = /^(?:NJS-5\d{2}|ORA-(?:01045|0311[34]|03135|12\d{3})|DPI-10(?:10|80)|ER_DBACCESS_DENIED_ERROR|(?:connect\s+)?(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE))(?=$|[\s:：,.)\]])/i;
const NON_AUTH_CONN_RE = /\b(?:NJS-5\d{2}|ORA-(?:01045|0311[34]|03135|12\d{3})|DPI-10(?:10|80)|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE)\b/i;
const AUTH_ERROR_RE = /(?:ora-(?:01017|24415|28000|28001)|missing\s+or\s+null\s+username|access denied for user[\s\S]*using password|password authentication failed|authentication failed|invalid (?:credentials|username\/?password)|\b(?:er_access_denied(?:_no_password)?_error|er_account_has_been_locked|er_user_access_denied_for_user_account_blocked_by_password_lock|28p0[12])\b|(?:^|[^\d])-2501(?:\D|$)|用户名或密码错误|认证失败|登录失败)/i;
const NUMERIC_AUTH_RE = /(?:^|[\[(]|(?:sqlstate|errno|error|err|code)\s*[:=#]?\s*)(?:2800[01]|3118|3955|1698|1045)(?=$|[\]):,\s])/i;

export function normalizeConnectionTestMessage(message: unknown): string {
  const text = String(message ?? "").trim();
  if (!text) return "未知错误";
  const policyMessage = normalizeDatabaseTargetPolicyMessage(text);
  if (policyMessage) return policyMessage;
  const body = stripConnPrefix(text);
  if (ORACLE_DIAG_RE.test(body) || NON_AUTH_LEADING_RE.test(body)) return text;
  if (/请输入用户名/i.test(body)) return "请输入用户名";
  if (AUTH_ERROR_RE.test(body) || (!NON_AUTH_CONN_RE.test(body) && NUMERIC_AUTH_RE.test(body))) return "用户名或密码错误";
  return /请输入密码/i.test(body) ? "请输入密码" : text;
}

function hasStoredPermission(required: string, includeActionWildcard = false): boolean {
  try {
    const permissions = JSON.parse(localStorage.getItem("permissions") || "null") as unknown;
    if (!Array.isArray(permissions)) return false;
    const [resource, action] = required.split(":");
    return permissions.includes("*") || permissions.includes(required) || permissions.includes(`${resource}:*`)
      || (includeActionWildcard && permissions.includes(`*:${action}`));
  } catch { return false; }
}

@customElement("instances-page")
export class InstancesPage extends LitElement {
  static styles = [sharedFieldStyles, sharedBtnStyles, sharedResourceToolbarStyles, sharedPageHostStyles, sharedResourceFormStyles, css`
    resource-metrics-table[hidden] { display: none; }
    .loading { min-height: 300px; }
    .instance-form { display: grid; gap: var(--space-md); --app-form-field-label-width: 160px; }
    .instance-form app-form-field { margin-bottom: 0; }
    .confirm-icon { width: 48px; height: 48px; margin: 0 auto var(--space-md); color: var(--warn); display: flex; align-items: center; justify-content: center; }
    .confirm-icon svg { width: 32px; height: 32px; }
    .confirm-text { font-size: var(--text-md); color: var(--muted); overflow-wrap: anywhere; }
  `];

  @state() private hertzbeatCapabilities: HertzBeatCapabilitiesState = { ...EMPTY_HERTZBEAT_CAPABILITIES };
  @state() private monitorInterval = '60';
  @state() private monitorHost = '';
  @state() private monitorPort = '';
  @state() private advancedMonitorOpen = false;
  @state() private syncingInstanceId: number | null = null;
  @state() private deleteRemote = true;
  @state() private canForceLocalDelete = false;
  private initialMonitorOverrides = { interval: '60', host: '', port: '' };
  @state() private instances: DatabaseInstance[] = [];
  @state() private loading = true;
  @state() private refreshing = false;
  @state() private error: string | null = null;
  @state() private filter = monitoringFilter(restoredListState('instance')?.state.filter);
  @state() private searchQuery = restoredListState('instance')?.state.search ?? "";
  @state() private showEditDialog = false;
  @state() private showDeleteDialog = false;
  @state() private isDeleting = false;
  @state() private deleteError = "";
  @state() private showAddDialog = false;
  @state() private editingInstance: DatabaseInstance | null = null;
  @state() private deletingInstance: DatabaseInstance | null = null;
  @state() private formData: InstanceFormData = { ...EMPTY_INSTANCE_FORM };
  @state() private testStatus: "idle" | "testing" | "success" | "error" = "idle";
  @state() private testMessage = "";
  @state() private isSubmitting = false;
  @state() private formErrors: Partial<Record<keyof InstanceFormData, string>> = {};
  @state() private saveError = "";
  @state() private instanceHosts: InstanceHostMapping[] | null = [];
  @state() private hostRelationLoading = false;
  @state() private hostRelationError: string | null = null;
  @state() private pendingCreatedInstanceId: number | null = null;
  @state() private metricRefreshVersion = 0;
  @state() private metricsLoading = false;
  private hostRelationRequestVersion = 0;
  private editorReturnId: number | null = null;
  private instancesRequest = 0;
  private ageTimer?: ReturnType<typeof setInterval>;

  private readonly handlePermissionsLoaded = (event: Event) => {
    this.instancesRequest++; this.instances = []; this.metricsLoading = false; this.refreshing = false;
    if (this.editingInstance || this.deletingInstance) this._resetDialogs();
    if (event.type === 'slide-permissions-loaded' && hasListPermission('instance:view')) void this.loadInstances();
    else { this.loading = false; this.error = '无法读取数据库实例清单，请确认登录和查看权限'; }
  };
  private readonly handleNavReset = (event: Event) => {
    if ((event as CustomEvent<{ tab?: string }>).detail?.tab === 'instances-db' && (this.showAddDialog || this.showEditDialog)) {
      this._closeDialogs();
    }
  };

  private get canViewHostRelations() { return hasStoredPermission("servers:view"); }
  private get canCreateInstance() { return hasStoredPermission('instance:create', true); }
  private get canEditInstance() { return hasStoredPermission('instance:update', true); }
  private get canManageHostRelations() {
    return hasStoredPermission("instance:manage") && this.canViewHostRelations && hasStoredPermission("servers:manage");
  }

  override connectedCallback(): void {
    super.connectedCallback();
    this.ageTimer = setInterval(() => this.requestUpdate(), 30_000);
    window.addEventListener("slide-permissions-loaded", this.handlePermissionsLoaded);
    window.addEventListener("slide-session-expired", this.handlePermissionsLoaded);
    window.addEventListener("slide-nav-reset", this.handleNavReset);
  }
  override disconnectedCallback(): void {
    this.instancesRequest++; clearInterval(this.ageTimer);
    window.removeEventListener("slide-permissions-loaded", this.handlePermissionsLoaded);
    window.removeEventListener("slide-session-expired", this.handlePermissionsLoaded);
    window.removeEventListener("slide-nav-reset", this.handleNavReset);
    super.disconnectedCallback();
  }
  override firstUpdated() { void this.loadInstances(); }
  async refreshReadData() { await this.loadInstances(); }
  private async refreshInstances() { await this.loadInstances(true); }

  private async syncInstanceMonitor(inst: DatabaseInstance) {
    if (!this.hertzbeatCapabilities.managedInventory || !hasListPermission("instance:update") || this.syncingInstanceId !== null) return;
    this.syncingInstanceId = inst.id;
    try {
      if (await executeHertzBeatResourceSync('instance', inst.id, () => this.isConnected)) await this.loadInstances();
    } finally { this.syncingInstanceId = null; }
  }

  private async loadInstances(refresh = false) {
    const request = ++this.instancesRequest;
    this.loading = true; this.refreshing = refresh; this.error = "";
    let failure = '数据库实例清单读取失败';
    try {
      const res = await authFetch("/api/database/instances", { signal: AbortSignal.timeout(15000) });
      if (request !== this.instancesRequest) return;
      if (!res.ok) {
        if ([401, 403].includes(res.status)) failure = '无法读取数据库实例清单，请确认登录和查看权限';
        throw new Error();
      }
      const instances = await res.json();
      if (!Array.isArray(instances) || request !== this.instancesRequest) { if (request === this.instancesRequest) throw new Error(); return; }
      this.instances = instances;
      const caps = await fetchHertzBeatCapabilities();
      if (request !== this.instancesRequest) return;
      this.hertzbeatCapabilities = caps;
      this.loading = false; this.metricRefreshVersion++;
      const url = new URL(window.location.href), edit = this.instances.find(i => i.id === Number(url.searchParams.get('edit')));
      if (url.searchParams.has('edit') && !this.showEditDialog) {
        url.searchParams.delete('edit');
        window.history.replaceState(window.history.state, '', url);
        if (edit && this.canEditInstance) this._editInstance(edit);
      }
    } catch {
      if (request !== this.instancesRequest) return;
      this.instances = []; this.error = failure; this.loading = false;
    } finally {
      if (request === this.instancesRequest) this.refreshing = false;
    }
  }

  private get activeFilterCount() { return [this.searchQuery.trim(), this.filter].filter(v => Boolean(v) && v !== "all").length; }
  private resetFilters() {
    this.searchQuery = ""; this.filter = "all";
    void this.updateComplete.then(() => this.renderRoot.querySelector<HTMLInputElement>('.search-input')?.focus());
  }

  private _viewDetail(inst: DatabaseInstance) {
    captureListReturn(this, 'instance', inst.id, { search: this.searchQuery, filter: this.filter });
    window.dispatchEvent(new CustomEvent("slide-navigate", { detail: { tab: "instance-detail", id: inst.id } }));
  }

  private _openEditor(inst: DatabaseInstance | null) {
    const hb = inst?.hertzbeat as HertzBeatResourceSummary | undefined, bound = Boolean(inst && isHertzBeatBound(hb));
    this.monitorInterval = bound ? '60' : String(hb?.collectionInterval ?? 60);
    this.monitorHost = hb?.monitorHost ?? '';
    this.monitorPort = hb?.monitorPort ? String(hb.monitorPort) : '';
    this.advancedMonitorOpen = Boolean(this.monitorHost || this.monitorPort || (!bound && this.monitorInterval !== '60'));
    this.initialMonitorOverrides = { interval: this.monitorInterval, host: this.monitorHost, port: this.monitorPort };
    this.hostRelationRequestVersion += 1;
    this.editingInstance = inst; this.editorReturnId = inst?.id ?? null;
    this.formData = inst ? {
      name: inst.name, environment: inst.environment || "development", db_type: inst.db_type,
      host: inst.host, port: inst.port, username: inst.username || "", password: "",
      database_name: inst.database_name || "", description: inst.description || "",
    } : { ...EMPTY_INSTANCE_FORM, db_type: "mysql", port: 3306 };
    this.testStatus = "idle"; this.testMessage = ""; this.formErrors = {}; this.saveError = "";
    this.instanceHosts = inst && this.canViewHostRelations ? null : [];
    this.hostRelationLoading = Boolean(inst && this.canViewHostRelations);
    this.hostRelationError = null; this.pendingCreatedInstanceId = null;
    this.showAddDialog = !inst; this.showEditDialog = Boolean(inst);
    void this.updateComplete.then(() => this.renderRoot.querySelector<HTMLElement>('.resource-editor h1')?.focus());
    if (inst && this.canViewHostRelations) void this._loadInstanceHosts(inst.id);
  }

  private _addInstance() { this._openEditor(null); }
  private _editInstance(inst: DatabaseInstance) { this._openEditor(inst); }

  private async _loadInstanceHosts(instanceId: number) {
    if (!this.canViewHostRelations) return;
    const version = ++this.hostRelationRequestVersion;
    this.instanceHosts = null; this.hostRelationLoading = true; this.hostRelationError = null;
    try {
      const res = await authFetch(`/api/database/instances/${instanceId}/hosts`);
      if (!res.ok) throw new Error(res.status === 401 || res.status === 403 ? "没有权限加载主机关联关系" : "主机关联关系加载失败");
      const data = await res.json() as InstanceHostsResponse;
      if (version !== this.hostRelationRequestVersion) return;
      this.instanceHosts = data.hosts.map(h => h.notes == null ? { serverId: h.serverId, role: h.role } : { serverId: h.serverId, role: h.role, notes: h.notes });
    } catch (err) {
      if (version !== this.hostRelationRequestVersion) return;
      this.instanceHosts = null; this.hostRelationError = err instanceof Error ? err.message : "主机关联关系加载失败";
    } finally {
      if (version === this.hostRelationRequestVersion) this.hostRelationLoading = false;
    }
  }

  private _handleInstanceHostChange(event: CustomEvent<{ hosts: InstanceHostMapping[] }>) {
    if (!this.canManageHostRelations) return;
    this.instanceHosts = event.detail.hosts; this.hostRelationError = null;
  }
  private _reloadInstanceHosts() { if (this.canViewHostRelations && this.editingInstance) void this._loadInstanceHosts(this.editingInstance.id); }

  private _deleteInstance(inst: DatabaseInstance) {
    if (this.isDeleting) return;
    this.deleteError = ""; this.deleteRemote = true; this.canForceLocalDelete = false;
    this.deletingInstance = inst; this.showDeleteDialog = true;
  }

  private _resetDialogs() {
    this.formData = { ...this.formData, password: '' };
    this.deleteRemote = true; this.canForceLocalDelete = false; this.hostRelationRequestVersion += 1;
    this.showAddDialog = false; this.showEditDialog = false; this.showDeleteDialog = false;
    this.editingInstance = null; this.deletingInstance = null; this.testStatus = "idle"; this.testMessage = "";
    this.formErrors = {}; this.saveError = ""; this.instanceHosts = []; this.hostRelationLoading = false;
    this.hostRelationError = null; this.pendingCreatedInstanceId = null;
  }

  private _closeDialogs() { if (!this.isSubmitting && !this.isDeleting) this._finishCloseDialogs(); }
  private _finishCloseDialogs() {
    const abandoned = this.pendingCreatedInstanceId !== null, wasEditor = this.showEditDialog || this.showAddDialog, focusId = this.editorReturnId;
    this._resetDialogs();
    if (wasEditor) void this.restoreEditorFocus(focusId);
    if (abandoned) { showToast("实例已创建但主机关联未保存", "warning"); void this.loadInstances(); }
  }
  private async restoreEditorFocus(id: number | null) {
    await this.updateComplete;
    if (id === null) { this.renderRoot.querySelector<HTMLButtonElement>('.resource-action--add')?.focus(); return; }
    const table = this.renderRoot.querySelector<ResourceMetricsTable>('resource-metrics-table');
    await table?.updateComplete;
    await table?.renderRoot.querySelector<LitElement>('app-data-table')?.updateComplete;
    await table?.focusEditAction(id);
  }

  private async _handleSubmit(isEdit: boolean) {
    if (this.isSubmitting) return;
    this.formErrors = this.validateForm(); this.saveError = "";
    const firstError = Object.keys(this.formErrors).find(f => this.formErrors[f as keyof InstanceFormData]);
    if (firstError) {
      await this.updateComplete;
      const control = this.renderRoot.querySelector<HTMLInputElement>(`[name="${firstError}"]`);
      await control?.closest<LitElement>('app-form-field')?.updateComplete;
      control?.focus();
      return;
    }
    const editingHb = this.editingInstance?.hertzbeat as HertzBeatResourceSummary | undefined;
    const bound = isEdit && isHertzBeatBound(editingHb);
    const overrideError = validateMonitorOverrides(bound ? '60' : this.monitorInterval, this.monitorPort, this.monitorHost);
    if (overrideError) { this.saveError = overrideError; return; }
    const canManageHostRelations = this.canManageHostRelations;
    if (canManageHostRelations && (this.hostRelationLoading || this.instanceHosts === null)) {
      showToast("请先成功加载主机关联关系", "warning"); return;
    }
    const formData: Record<string, unknown> = { ...this.formData };
    if (isEdit) {
      if (bound) { delete formData.db_type; delete formData.host; delete formData.port; delete formData.database_name; }
      if (!this.formData.password.trim()) delete formData.password;
    }
    appendMonitorOverrides(
      formData,
      { interval: bound ? '60' : this.monitorInterval, host: this.monitorHost, port: this.monitorPort },
      bound ? { ...this.initialMonitorOverrides, interval: '60' } : this.initialMonitorOverrides,
      isEdit,
    );
    const instanceHosts = (this.instanceHosts ?? []).map(h => ({ ...h }));
    const editingInstanceId = this.editingInstance?.id ?? null;
    this.isSubmitting = true;
    let syncOutcome: HertzBeatSyncOutcomeDto | null = null;
    try {
      let instanceId: number;
      if (isEdit) {
        if (editingInstanceId === null) throw new Error("编辑实例不存在");
        instanceId = editingInstanceId;
        const res = await authFetch(`/api/database/instances/${instanceId}`, {
          method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(formData),
        });
        if (!res.ok) {
          const e = await res.json().catch(() => ({}));
          throw new Error(normalizeDatabaseTargetPolicyMessage(e.error) || formatHertzBeatSyncError(e.error, "实例保存失败"));
        }
        syncOutcome = ((await res.json().catch(() => null)) as { hertzbeat?: HertzBeatSyncOutcomeDto } | null)?.hertzbeat ?? null;
      } else if (this.pendingCreatedInstanceId !== null) {
        instanceId = this.pendingCreatedInstanceId;
      } else {
        const res = await authFetch("/api/database/instances", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(formData),
        });
        if (!res.ok) {
          const e = await res.json().catch(() => ({}));
          throw new Error(normalizeDatabaseTargetPolicyMessage(e.error) || formatHertzBeatSyncError(e.error, "实例创建失败"));
        }
        const created = await res.json() as { id: number; hertzbeat?: HertzBeatSyncOutcomeDto };
        if (!Number.isInteger(created.id) || created.id <= 0) throw new Error("实例创建响应缺少有效 ID");
        instanceId = created.id; syncOutcome = created.hertzbeat ?? null;
        if (canManageHostRelations) this.pendingCreatedInstanceId = created.id;
      }
      if (canManageHostRelations) {
        const relRes = await authFetch(`/api/database/instances/${instanceId}/hosts`, {
          method: "PUT", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ hosts: instanceHosts } satisfies ReplaceInstanceHostsRequest),
        });
        if (!relRes.ok) throw new Error((await relRes.json().catch(() => ({}))).error || "主机关联关系保存失败");
        await relRes.json() as ReplaceInstanceHostsResponse;
      }
      this._resetDialogs();
      await this.loadInstances();
      const toast = describeSyncToast(syncOutcome, '连接信息已保存');
      showToast(toast.message, toast.type);
    } catch (err: unknown) {
      this.saveError = `保存失败：${err instanceof Error ? err.message : '请稍后重试'}`;
      showToast(this.saveError, "error");
    } finally { this.isSubmitting = false; }
  }

  private async _handleDelete(forceLocal = false) {
    if (!this.deletingInstance || this.isDeleting) return;
    const inst = this.deletingInstance, hb = inst.hertzbeat as HertzBeatResourceSummary | undefined;
    const query = buildDeleteQuery({ deleteRemote: !hb?.monitorId || this.deleteRemote, forceLocal });
    this.isDeleting = true; this.deleteError = "";
    try {
      const res = await authFetch(`/api/database/instances/${inst.id}${query}`, { method: "DELETE" });
      if (!res.ok) {
        const err = await res.json().catch(() => null) as { error?: string; forceLocalAllowed?: boolean } | null;
        if (err?.error === 'HERTZBEAT_REMOTE_DELETE_FAILED' || err?.forceLocalAllowed === true) this.canForceLocalDelete = true;
        throw new Error(formatHertzBeatSyncError(err?.error, "删除失败"));
      }
      this._finishCloseDialogs();
      await this.loadInstances();
      showToast('实例删除成功', 'success');
      await this.updateComplete;
      this.renderRoot.querySelector<HTMLInputElement>('.search-input')?.focus();
    } catch (err: unknown) {
      this.deleteError = `删除失败：${err instanceof Error ? err.message : '请稍后重试'}。请刷新列表核对后再重试。`;
      showToast(this.deleteError, "error");
    } finally { this.isDeleting = false; }
  }

  private validateForm(): Partial<Record<keyof InstanceFormData, string>> {
    const errors: Partial<Record<keyof InstanceFormData, string>> = {};
    if (!this.formData.name.trim()) errors.name = '请输入实例名称';
    if (!Number.isInteger(this.formData.port) || this.formData.port < 1 || this.formData.port > 65535) errors.port = '请输入 1～65535 之间的整数端口';
    if (!this.formData.host.trim()) errors.host = '请输入主机地址';
    const editingHb = this.editingInstance?.hertzbeat as HertzBeatResourceSummary | undefined;
    const allowEmptyAdopted = Boolean(this.editingInstance && editingHb?.ownership === 'adopted' && !this.editingInstance.username && !this.formData.password);
    if (!this.formData.username.trim() && !allowEmptyAdopted) errors.username = '请输入用户名';
    if (this.formData.password && utf8ByteLength(this.formData.password) > 90) errors['password'] = '密码 UTF-8 编码长度不能超过 90 字节';
    return errors;
  }

  private _updateForm(field: keyof InstanceFormData, value: string | number) {
    this.formData = { ...this.formData, [field]: value };
    if (this.formErrors[field]) this.formErrors = { ...this.formErrors, [field]: this.validateForm()[field] };
    this.saveError = "";
  }

  override render() {
    if (this.showAddDialog || this.showEditDialog) return this._renderFormDialog(this.showEditDialog ? '编辑数据库实例' : '添加数据库实例', this.showEditDialog);
    const listReady = !this.loading && !this.error;
    return html`<div class="page">
      <header class="resource-page-header"><h1>数据库实例</h1></header>
      <app-card .compact=${true}>
        <div class="toolbar resource-toolbar">
          <div class="search-box">
            <span class="search-icon"><span style="width:14px;height:14px;display:flex;">${icons['search']}</span></span>
            <input class="search-input" type="search" aria-label="搜索数据库实例" placeholder="搜索名称、主机、类型、版本、状态（空格组合）" name="search-instances" autocomplete="off" .value=${this.searchQuery} @input=${(e: any) => (this.searchQuery = e.target.value)} />
          </div>
          <select class="form-select filter-select" aria-label="监控状态筛选" .value=${monitoringFilter(this.filter)} @change=${(e: Event) => (this.filter = monitoringFilter((e.target as HTMLSelectElement).value))}>
            ${monitoringOptions().map(([k, l]) => html`<option value=${k}>${l}</option>`)}
          </select>
          <div class="toolbar-actions">
            ${this.activeFilterCount > 0 ? html`<button class="btn-ghost resource-filter-reset" @click=${this.resetFilters}>重置筛选</button>` : nothing}
            <button aria-busy=${String(this.loading || this.refreshing || this.metricsLoading)} class="btn btn-refresh resource-action resource-action--refresh" type="button" .disabled=${this.loading || this.refreshing || this.metricsLoading} @click=${this.refreshInstances}>刷新</button>
            <button class="btn-primary resource-action resource-action--add" type="button" aria-label="添加实例" .disabled=${!this.canCreateInstance} title=${this.canCreateInstance ? '添加实例' : '需要实例创建权限'} @click=${() => this.canCreateInstance && this._addInstance()}>${icons['plus']} 添加</button>
          </div>
        </div>
        ${this.loading ? html`<div class="loading" role="status">正在读取数据库实例清单…</div>`
          : this.error ? html`<div class="loading" role="alert">${this.error} <button class="btn btn-refresh" @click=${this.refreshInstances}>重试读取清单</button></div>` : nothing}
        <resource-metrics-table resourceType="instance" .statusFilter=${monitoringFilter(this.filter)} ?hidden=${!listReady} .refreshVersion=${this.metricRefreshVersion} @resource-metrics-loading=${(e: CustomEvent<boolean>) => { this.metricsLoading = e.detail; }} .search=${this.searchQuery}
          .columns=${[{ key: 'name', label: '实例', width: '16rem' }, { key: 'address', label: '地址', width: '11.5rem' }, { key: 'version', label: '版本', width: '9rem' }, { key: 'actions', label: '操作', width: '15rem' }]}
          .entries=${this.instances.map(inst => {
            const hb = inst.hertzbeat as HertzBeatResourceSummary | undefined, badge = hertzbeatSyncBadge(hb);
            const credBadge = missingCredentialBadge(inst.hasCredential, inst.credentialUsable, '监控同步与 SQL 工作台');
            const canUpdate = hasListPermission("instance:update"), canDelete = hasListPermission("instance:delete");
            return {
              id: inst.id, type: inst.db_type, searchValues: [inst.name, inst.host],
              name: html`<span class="resource-name-cell"><span class="resource-name"><button class="btn-ghost" title=${inst.name} @click=${() => this._viewDetail(inst)}>${inst.name}</button><span class="full-value" aria-hidden="true">${inst.name}</span></span>${credBadge ? html`<app-badge variant=${credBadge.variant} title=${credBadge.title}>${credBadge.label}</app-badge>` : nothing}${badge ? html`<app-badge variant=${badge.variant} title=${badge.title}>${badge.label}</app-badge>` : nothing}</span>`,
              address: `${inst.host}:${inst.port}`,
              actions: html`<div class="actions instance-actions">
                <button type="button" class="btn-sm" data-resource-detail-id=${inst.id} @click=${() => this._viewDetail(inst)}>详情</button>
                ${renderHertzBeatSyncButton({ id: inst.id, managedInventory: this.hertzbeatCapabilities.managedInventory, syncStatus: hb?.syncStatus, canManage: canUpdate, managePermissionHint: "需要实例修改权限", syncingId: this.syncingInstanceId, onSync: () => void this.syncInstanceMonitor(inst) })}
                <button type="button" class="btn-sm" title=${canUpdate ? "编辑实例" : "需要实例修改权限"} .disabled=${!canUpdate} data-resource-edit-id=${inst.id} @click=${() => this._editInstance(inst)}>编辑</button>
                <button type="button" class="btn-sm danger" title=${canDelete ? "删除实例" : "需要实例删除权限"} .disabled=${!canDelete} @click=${() => this._deleteInstance(inst)}>删除</button>
              </div>`,
            };
          })}
          @resource-metric-open=${(e: CustomEvent<{ id: number }>) => { const inst = this.instances.find(i => i.id === e.detail.id); if (inst) this._viewDetail(inst); }}
        ></resource-metrics-table>
      </app-card>
    </div>${this._renderDeleteDialog()}`;
  }

  private _renderFormDialog(title: string, isEdit: boolean) {
    const baseLocked = this.pendingCreatedInstanceId !== null || this.isSubmitting;
    const editingHb = this.editingInstance?.hertzbeat as HertzBeatResourceSummary | undefined;
    const bound = isEdit && isHertzBeatBound(editingHb), identityLocked = baseLocked || bound;
    const monitorTargetChanged = bound && (this.monitorHost.trim() !== this.initialMonitorOverrides.host.trim() || this.monitorPort.trim() !== this.initialMonitorOverrides.port.trim());
    const versionNote = isEdit ? mysqlVersionNotice(this.editingInstance?.db_type, this.editingInstance?.db_version) : '';
    const credState = isEdit ? resolveEditCredentialState(this.editingInstance) : null;
    const pwLabel = !isEdit ? "密码" : credState === 'unusable' ? "密码（已存凭据不可用）" : credState === 'unsaved' ? "密码（尚未保存）" : "密码（已保存，留空沿用）";
    const pwPlaceholder = !isEdit ? "不超过 90 UTF-8 字节" : credState === 'unusable' ? "已存凭据不可解密/待轮换，请重新输入并保存" : credState === 'unsaved' ? "尚未保存凭据，请补录" : "已保存凭据，留空沿用";
    const pwHint = isEdit && credState === 'saved'
      ? "当前已保存凭据，留空将沿用原密码；输入新值将覆盖保存。单套凭据供监控与按需操作复用，UTF-8 编码不超过 90 字节"
      : "单套凭据供监控与按需操作复用；UTF-8 编码不超过 90 字节";
    const canManageHostRelations = this.canManageHostRelations;
    const relationUnavailable = canManageHostRelations && (this.hostRelationLoading || this.instanceHosts === null);
    const { name, db_type, host, port } = this.formData;
    const identity = [name.trim(), db_type, host.trim() && (port ? `${host.trim()}:${port}` : host.trim())].filter(Boolean).join(' · ');
    const isOracle = db_type === 'oracle';
    return html`<section aria-label="资源编辑" class="resource-editor" aria-busy=${String(this.isSubmitting)}>
      <style>
        .resource-editor{max-width:1360px;margin:auto}.resource-editor [hidden]{display:none!important}
        .resource-editor h1{font-size:26px;color:var(--text-strong);margin:var(--space-lg) 0 var(--space-sm)}
        .resource-editor .editor-head{display:flex;justify-content:space-between;gap:var(--space-lg);align-items:center;margin-bottom:var(--space-xl)}
        .resource-editor .editor-head p{overflow-wrap:anywhere;margin:0;color:var(--muted);font-size:12px}
        .resource-editor .basic-actions{display:flex;justify-content:flex-end;flex-wrap:wrap;gap:var(--space-sm);margin-top:var(--space-lg)}
        @media(max-width:700px){.resource-editor .editor-head{align-items:flex-start;flex-direction:column}}
      </style>
      <button class="btn btn-ghost" .disabled=${this.isSubmitting} @click=${this._closeDialogs}>返回资源列表</button>
      <div class="editor-head"><div><h1 tabindex="-1">${title}</h1>${identity ? html`<p>${identity}</p>` : nothing}</div>
        ${this.editingInstance ? html`<button class="btn btn-ghost" .disabled=${this.isSubmitting} @click=${() => this._viewDetail(this.editingInstance!)}>查看资源详情 ↗</button>` : nothing}</div>
      <div id="resource-edit-panel-basic"><app-card><h2 slot="header">连接与识别</h2><div class="instance-form">
        <div class="form-row">
          <app-form-field .error=${this.formErrors.name ?? ""} label="实例名称" required .inline=${true}><input name="name" class="form-input" type="text" .value=${this.formData.name} .disabled=${baseLocked} @input=${(e: any) => this._updateForm("name", e.target.value)} placeholder="如：生产主库" /></app-form-field>
          <app-form-field label="环境" .inline=${true}><select class="form-select" .value=${this.formData.environment} .disabled=${baseLocked} @change=${(e: any) => this._updateForm("environment", e.target.value)}><option value="development">开发环境</option><option value="testing">测试环境</option><option value="staging">预发布环境</option><option value="production">生产环境</option></select></app-form-field>
        </div>
        <div class="form-row">
          <app-form-field label="数据库类型" .inline=${true}><select class="form-select" aria-label="数据库类型" .value=${this.formData.db_type} .disabled=${identityLocked} @change=${(e: any) => { this._updateForm("db_type", e.target.value); this._updateForm("port", DEFAULT_DB_PORTS[e.target.value] || 3306); }}><option value="mysql">MySQL</option><option value="postgresql">PostgreSQL</option><option value="oracle">Oracle</option><option value="dameng">达梦</option></select></app-form-field>
          <app-form-field .error=${this.formErrors.port ?? ""} label="端口" .inline=${true}><input name="port" aria-label="端口" class="form-input" type="number" .value=${this.formData.port} .disabled=${identityLocked} @input=${(e: any) => this._updateForm("port", e.target.valueAsNumber)} /></app-form-field>
        </div>
        <div class="form-row"><app-form-field .error=${this.formErrors.host ?? ""} label="主机地址" hint="请填写可路由的数据库 IP 或域名（不支持 localhost、回环或云元数据地址）" required .inline=${true}><input name="host" aria-label="主机地址" class="form-input" type="text" .value=${this.formData.host} .disabled=${identityLocked} @input=${(e: any) => this._updateForm("host", e.target.value)} placeholder="如：192.168.1.100 或 db.internal.example" /></app-form-field></div>
        <div class="form-row">
          <app-form-field .error=${this.formErrors.username ?? ""} label="用户名" required .inline=${true}><input name="username" aria-label="用户名" class="form-input" type="text" autocomplete="off" .value=${this.formData.username} .disabled=${baseLocked} @input=${(e: any) => this._updateForm("username", e.target.value)} /></app-form-field>
          <app-form-field .error=${this.formErrors.password ?? ""} label=${pwLabel} hint=${pwHint} .inline=${true}>
            <input name="password" aria-label="密码" class="form-input" type="password" autocomplete="new-password" .value=${this.formData.password} .disabled=${baseLocked} @input=${(e: any) => this._updateForm("password", e.target.value)} placeholder=${pwPlaceholder} />
            ${credState === 'unusable' || credState === 'unsaved' ? html`<p class="monitor-note monitor-note--warn" role="note" data-credential-state=${credState}>${credState === 'unusable' ? '已存凭据不可解密/待轮换，请重新输入并保存；留空将保持不可用状态。' : '尚未保存凭据，请补录（留空将保持为空，不影响已保存的本地配置但无法直连/同步）。'}</p>` : nothing}
          </app-form-field>
        </div>
        <div class="form-row"><app-form-field label=${isOracle ? 'Oracle 数据库标识 (SID/Service Name)' : '数据库名'} hint=${isOracle ? '用于 Easy Connect 格式的数据库标识，支持 SID 或 Service Name' : '连接后默认使用的数据库'} .inline=${true}><input aria-label="数据库名" class="form-input" type="text" .value=${this.formData.database_name} .disabled=${identityLocked} @input=${(e: any) => this._updateForm("database_name", e.target.value)} placeholder=${isOracle ? '如：ORCL 或 pdb1.subnet.vcn.oraclevcn.com' : '默认数据库名'} /></app-form-field></div>
        <div class="form-row"><app-form-field label="描述" .inline=${true}><textarea class="form-textarea" .value=${this.formData.description} .disabled=${baseLocked} @input=${(e: any) => this._updateForm("description", e.target.value)} placeholder="可选：添加实例描述信息"></textarea></app-form-field></div>
        ${versionNote ? html`<p class="monitor-note monitor-note--warn" role="note">${versionNote}</p>` : nothing}
        ${bound ? html`<p class="monitor-note">该实例已关联 HertzBeat 监控任务${editingHb?.monitorId ? `（#${editingHb.monitorId}）` : ''}，数据库类型、主机、端口与数据库名已锁定；如需变更目标请删除后重建。</p>` : nothing}
        ${renderAdvancedMonitorSection({
          open: this.advancedMonitorOpen, bound, disabled: baseLocked,
          interval: this.monitorInterval, host: this.monitorHost, port: this.monitorPort, targetChanged: monitorTargetChanged,
          extraParamsHint: '超时、SSH 隧道、自定义 JDBC URL', hostHint: '仅当 HertzBeat 需经不同地址采集时填写（如 host.docker.internal），留空沿用上方主机', portHint: '1–65535，留空沿用上方端口',
          gridClass: 'form-row',
          onToggle: v => { this.advancedMonitorOpen = v; },
          onIntervalInput: v => { this.monitorInterval = v; this.saveError = ''; },
          onHostInput: v => { this.monitorHost = v; this.saveError = ''; },
          onPortInput: v => { this.monitorPort = v; this.saveError = ''; },
        })}
        ${this.canViewHostRelations ? html`<div class="form-row"><instance-host-field style="grid-column: 1 / -1;" .value=${this.instanceHosts} .loading=${this.hostRelationLoading} .error=${this.hostRelationError} .disabled=${this.isSubmitting || !canManageHostRelations} @instance-host-change=${this._handleInstanceHostChange} @instance-host-reload=${this._reloadInstanceHosts}></instance-host-field></div>` : nothing}
        ${this.testMessage ? html`<div class="test-result ${this.testStatus}">${this.testStatus === 'success' ? icons['check-circle'] : icons['x-circle']} ${this.testMessage}</div>` : nothing}
      </div>
      <div slot="footer">
        ${this.saveError ? html`<p role="alert" style="color:var(--danger);overflow-wrap:anywhere">${this.saveError}。输入已保留，请修正后重试。</p>` : nothing}
        <div class="basic-actions" aria-busy=${String(this.isSubmitting)}>
          <button class="btn" @click=${this._closeDialogs} .disabled=${this.isSubmitting}>取消</button>
          <button class="btn-primary" @click=${() => this._handleSubmit(isEdit)} .disabled=${this.isSubmitting || relationUnavailable}>${this.isSubmitting ? '保存中...' : baseLocked ? '重试关联' : isEdit ? '保存修改' : '添加实例'}</button>
        </div>
      </div></app-card></div>
    </section>`;
  }

  private _renderDeleteDialog() {
    if (!this.showDeleteDialog || !this.deletingInstance) return nothing;
    const hb = this.deletingInstance.hertzbeat as HertzBeatResourceSummary | undefined;
    return html`<app-dialog .open=${true} .closable=${!this.isDeleting} size="sm" title="确认删除实例？" @app-dialog-close=${(e: Event) => { if (this.isDeleting) { e.preventDefault(); return; } this._closeDialogs(); }}>
      <div style="text-align:center;padding:var(--space-md) 0">
        <div class="confirm-icon">${icons['triangle-alert']}</div>
        <div class="confirm-text" style="margin-top:var(--space-md)">您即将删除数据库实例「${this.deletingInstance.name}」。实例将进入软删流程并释放主机端口占用，历史审计与告警记录保留。</div>
        ${renderDeleteRemoteOption({ monitorId: hb?.monitorId ?? null, isAdopted: hb?.ownership === 'adopted', checked: this.deleteRemote, disabled: this.isDeleting, onChange: c => { this.deleteRemote = c; this.canForceLocalDelete = false; } })}
      </div>
      ${this.deleteError ? html`<p role="alert">${this.deleteError}</p>` : nothing}
      <div slot="footer" aria-busy=${String(this.isDeleting)} style="justify-content:center;display:flex;gap:var(--space-md);flex-wrap:wrap;">
        <button class="btn" .disabled=${this.isDeleting} @click=${this._closeDialogs}>取消</button>
        ${this.canForceLocalDelete ? html`<button class="btn-danger-outline" .disabled=${this.isDeleting} @click=${() => void this._handleDelete(true)}>${this.isDeleting ? '处理中…' : '仅删除本地记录（强制）'}</button>` : nothing}
        <button class="btn danger" .disabled=${this.isDeleting} @click=${() => void this._handleDelete(false)}>${this.isDeleting ? '处理中…' : '确认删除'}</button>
      </div>
    </app-dialog>`;
  }
}

if (!customElements.get("instances-page")) customElements.define("instances-page", InstancesPage);
