import { LitElement, html, css, nothing, type PropertyValues } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { apiClient } from "../../../api/index.js";
import { sharedFieldStyles } from "../../styles/shared-field-styles.ts";
import { sharedBtnStyles } from "../../styles/shared-btn-styles.ts";
import { sharedSkeletonStyles } from "../../styles/shared-skeleton-styles.ts";
import { sharedSettingsPageStyles, settingsWidePageStyles, settingsControlStyles, settingsSkeletonStyles } from "../../styles/shared-settings-page-styles.ts";
import { sharedPageHostStyles, sharedResourceFormStyles } from "../../styles/shared-view-styles.ts";
import { permissionMatches } from "../settings-navigation.ts";
import { ListBrowser, renderListBrowser, listBrowserStyles } from "../components/list-browser.js";
import { showToast } from "../components/app-toast-container.ts";
import { retryReadWithFocus } from "../controllers/retry-read-focus.js";
import "../components/app-dialog.js";
import "../components/app-card.js";
import "../components/app-badge.js";
import "../components/app-data-table.js";
import "../components/app-empty-state.js";
import "../components/app-notice.js";

interface Role { id: number; name: string; description: string | null; permission_count?: number; user_count?: number; }
interface Permission { id: number; code: string; name: string; resource: string; action: string; description: string | null; }
interface UserInfo { id: number; username: string; email: string | null; }
interface DbInstance { id: number; name: string; }
type PermissionId = Pick<Permission, "id">;
type PermissionOption = Pick<Permission, "id" | "name" | "code" | "resource">;
type InstanceGrant = number | { id: number } | { instance_id: number; access_level: string };
type RbacSubTab = "roles" | "permissions";

function permissionChanges(granted: number[], revoked: number[], items: { id: number; name: string }[]): string {
  const names = (ids: number[]) => ids.map((id) => items.find((i) => i.id === id)?.name || `ID ${id}`).join("、");
  return [granted.length ? `新增授权：${names(granted)}` : "", revoked.length ? `撤销授权：${names(revoked)}` : ""].filter(Boolean).join("；") || "无已确认生效的变更";
}

const rbacUserInstancesPath = (userId: number, instanceId?: number) => ["/v1/rbac", "users", userId, "instances", ...(instanceId !== undefined ? [instanceId] : [])].join("/");

function hasPermissionId(v: unknown): v is PermissionId {
  return typeof v === "object" && v !== null && "id" in v && typeof v.id === "number" && Number.isSafeInteger(v.id) && v.id > 0;
}
function isPermissionOption(v: unknown): v is PermissionOption {
  return hasPermissionId(v) && "name" in v && typeof v.name === "string" && "code" in v && typeof v.code === "string" && "resource" in v && typeof v.resource === "string";
}
function extractInstanceGrantId(item: InstanceGrant): number {
  return typeof item === "number" ? item : "instance_id" in item ? item.instance_id : item.id;
}

/** Shared grant/revoke diff applier with authoritative server reconciliation on partial failure. */
async function syncGrantDiff(opts: {
  selected: Set<number>;
  saved: Set<number>;
  grant: (id: number) => Promise<unknown>;
  revoke: (id: number) => Promise<unknown>;
  reloadIds: () => Promise<Set<number>>;
  catalog: { id: number; name: string }[];
  actionLabel: string;
}): Promise<{ ok: true } | { ok: false; reconciled?: Set<number>; error: string }> {
  const before = new Set(opts.saved), granted: number[] = [], revoked: number[] = [];
  try {
    for (const id of [...opts.selected].filter((id) => !opts.saved.has(id))) { await opts.grant(id); granted.push(id); }
    for (const id of [...opts.saved].filter((id) => !opts.selected.has(id))) { await opts.revoke(id); revoked.push(id); }
    return { ok: true };
  } catch (e: any) {
    try {
      const ids = await opts.reloadIds();
      const summary = permissionChanges([...ids].filter((id) => !before.has(id)), [...before].filter((id) => !ids.has(id)), opts.catalog);
      return { ok: false, reconciled: ids, error: `${opts.actionLabel}未全部完成：${e.message}。已重新加载服务端权限，勾选为当前状态。已生效：${summary}。其余变更请重新选择后保存。` };
    } catch (readErr: any) {
      return { ok: false, error: `${opts.actionLabel}失败：${e.message}。已确认生效：${permissionChanges(granted, revoked, opts.catalog)}。重新加载失败：${readErr.message}。当前勾选未核实，失败请求也可能已生效；请关闭后重新打开核对，暂不可保存。` };
    }
  }
}

class RolePermissionReadError extends Error {
  constructor(message: string, readonly retryable: boolean) { super(message); }
}

const rbacSharedStyles = [sharedFieldStyles, sharedBtnStyles, sharedSkeletonStyles, sharedSettingsPageStyles, settingsWidePageStyles, settingsControlStyles, settingsSkeletonStyles, sharedPageHostStyles, sharedResourceFormStyles, css`
  .no-permission { display: flex; align-items: center; justify-content: center; min-height: 240px; color: var(--muted); font-size: var(--text-md); }
  .sub-tabs { display: flex; border-bottom: 1px solid var(--border); margin-bottom: var(--space-lg); gap: var(--space-xs); }
  .sub-tab { padding: var(--space-sm) var(--space-lg); border: 0; border-bottom: 2px solid transparent; background: transparent; color: var(--muted); font: inherit; font-size: var(--text-base); font-weight: 500; cursor: pointer; transition: color var(--duration-fast) ease, border-color var(--duration-fast) ease; }
  .sub-tab:hover { color: var(--text-strong); }
  .sub-tab--active { color: var(--accent-text); border-bottom-color: var(--accent); font-weight: 600; }
  .table-scroll { overflow-x: auto; }
  .table-scroll app-data-table { min-width: 720px; }
  .actions { display: inline-flex; gap: var(--space-xs); justify-content: center; flex-wrap: nowrap; align-items: center; white-space: nowrap; }
  .actions > button { white-space: nowrap; flex-shrink: 0; }
  @media (max-width: 768px) { .actions { flex-wrap: wrap; } }
  .form-stack { display: grid; gap: var(--space-md); }
  .form-group label { text-transform: none; letter-spacing: normal; font-size: var(--text-sm); color: var(--text-strong); font-weight: 500; }
  .perm-group { border: 1px solid var(--border); border-radius: var(--radius-sm); margin-bottom: var(--space-sm); overflow: hidden; }
  .perm-group summary { padding: var(--space-md); cursor: pointer; font-weight: 600; font-size: var(--text-base); color: var(--text-strong); background: var(--panel-strong); }
  .perm-group summary:hover { background: var(--bg-hover); }
  .perm-group-content { padding: var(--space-sm) var(--space-md) var(--space-md); }
  .perm-checkbox { display: flex; align-items: center; gap: var(--space-sm); padding: var(--space-xs) 0; font-size: var(--text-base); }
  .perm-checkbox input { accent-color: var(--accent); }
  .perm-checkbox label { cursor: pointer; flex: 1; }
  .perm-code { font-size: var(--text-xs); color: var(--muted); font-family: var(--mono); }
  .code-pill { font-size: var(--text-xs); font-family: var(--mono); background: var(--panel-strong); border: 1px solid var(--border); padding: 2px 6px; border-radius: var(--radius-sm); color: var(--text-strong); }
  .muted-cell { color: var(--muted); }
  .dialog-copy { margin: 0; color: var(--text); line-height: 1.6; }
  .notice-wrap { margin-bottom: var(--space-md); }
`];

@customElement("rbac-admin-page")
export class RbacAdminPage extends LitElement {
  @property({ attribute: "active-sub-tab" }) activeSubTab: RbacSubTab = "roles";
  @property({ type: Boolean }) embedded = false;
  @property({ attribute: false }) permissions: Set<string> | null = null;
  @state() private loading = true;
  @state() private error: string | null = null;
  @state() private hasAccess = false;

  static styles = rbacSharedStyles;

  override async firstUpdated() {
    if (this.permissions !== null) {
      this._applyShellPermissions(this.permissions);
      return;
    }
    this.loading = true;
    try {
      await apiClient.get("/v1/rbac/roles");
      this.hasAccess = true;
    } catch (e: any) {
      this.hasAccess = false;
      this.error = e.message?.startsWith("HTTP 403") ? "无权限访问 RBAC 管理功能。需要 admin 角色。" : `网络错误: ${e.message}。请检查网络连接后重试。`;
    } finally { this.loading = false; }
  }

  protected override willUpdate(changed: PropertyValues<this>) {
    if (changed.has("permissions") && this.permissions !== null) {
      this._applyShellPermissions(this.permissions);
    }
  }

  private _applyShellPermissions(perms: Set<string>) {
    this.loading = false;
    this.hasAccess = permissionMatches(perms, "admin:*");
    this.error = this.hasAccess ? null : "无权限访问 RBAC 管理功能。需要 admin 角色。";
  }

  override render() {
    if (this.loading) return html`<div class="settings-skeleton" role="status" aria-label="正在加载权限配置"><div class="skeleton settings-skeleton__title"></div><div class="skeleton settings-skeleton__block"></div></div>`;
    if (!this.hasAccess) return html`<app-card><app-empty-state icon="lock" title="无权访问" description=${this.error ?? "需要 admin 角色。"}></app-empty-state></app-card>`;
    return html`<div class="page">
      ${this.embedded ? nothing : html`<div class="sub-tabs" role="tablist">${([["roles", "角色管理"], ["permissions", "权限管理"]] as const).map(([key, label]) => html`
        <button type="button" role="tab" aria-selected=${key === this.activeSubTab} class="sub-tab ${key === this.activeSubTab ? "sub-tab--active" : ""}" @click=${() => { this.activeSubTab = key; }}>${label}</button>
      `)}</div>`}
      ${this.activeSubTab === "roles" ? html`<role-management-tab .embedded=${this.embedded}></role-management-tab>` : html`<permission-management-tab .embedded=${this.embedded}></permission-management-tab>`}
    </div>`;
  }
}

@customElement("role-management-tab")
export class RoleManagementTab extends LitElement {
  @property({ type: Boolean }) embedded = false;
  @state() private roles: Role[] = [];
  @state() private loading = true;
  @state() private error: string | null = null;
  @state() private showFormModal = false;
  @state() private editingRole: Role | null = null;
  @state() private deleteTarget: Role | null = null;
  @state() private deleting = false;
  @state() private formName = "";
  @state() private formDescription = "";
  @state() private saving = false;
  @state() private saveError: string | null = null;
  @state() private showPermModal = false;
  @state() private permRoleId: number | null = null;
  @state() private permRoleName = "";
  @state() private allPermissions: PermissionOption[] = [];
  @state() private checkedPermIds = new Set<number>();
  @state() private savedPermIds = new Set<number>();
  @state() private permLoading = false;
  @state() private permSaving = false;
  @state() private permReady = false;
  @state() private permReadError: RolePermissionReadError | null = null;
  @state() private permError: string | null = null;
  private permReadController?: AbortController;

  static styles = [...rbacSharedStyles, css`[data-read-retry] { margin-top: var(--space-md); }`];

  override async firstUpdated() { await this._loadRoles(); }
  override disconnectedCallback() { this.permReadController?.abort(); super.disconnectedCallback(); }

  private async _loadRoles() {
    this.loading = true; this.error = null;
    try { this.roles = await apiClient.get<Role[]>("/v1/rbac/roles"); }
    catch (e: any) { this.error = `加载失败：${e.message}。请刷新页面重试。`; }
    finally { this.loading = false; }
  }

  private _openRoleModal(role: Role | null) {
    this.editingRole = role; this.formName = role?.name ?? ""; this.formDescription = role?.description || ""; this.saveError = null; this.showFormModal = true;
  }
  private _closeFormModal() { if (this.saving) return; this.showFormModal = false; this.editingRole = null; this.saveError = null; }

  private async _saveRole() {
    if (!this.formName.trim()) { this.saveError = "角色名称不能为空"; return; }
    this.saving = true; this.saveError = null;
    try {
      const body = { name: this.formName.trim(), description: this.formDescription.trim() };
      const isEdit = Boolean(this.editingRole);
      if (this.editingRole) await apiClient.put(`/v1/rbac/roles/${this.editingRole.id}`, body);
      else await apiClient.post("/v1/rbac/roles", body);
      this.saving = false;
      this._closeFormModal();
      showToast(isEdit ? "角色已更新" : "角色已创建", "success");
      await this._loadRoles();
    } catch (e: any) { this.saveError = e.message; }
    finally { this.saving = false; }
  }

  private _requestDeleteRole(role: Role) { this.deleteTarget = role; }
  private async _deleteRole(role: Role) {
    if (this.deleting) return;
    this.deleting = true;
    try {
      await apiClient.delete(`/v1/rbac/roles/${role.id}`);
      this.deleteTarget = null;
      showToast(`角色「${role.name}」已删除`, "success");
      await this._loadRoles();
    } catch (e: any) {
      this.deleteTarget = null;
      showToast(`删除失败：${e.message}`, "error");
    } finally { this.deleting = false; }
  }

  private async _openPermModal(role: Role) {
    if (this.permSaving) return;
    this.permRoleId = role.id; this.permRoleName = role.name; this.permError = null; this.showPermModal = true;
    await this._loadPermModal(role.id);
  }

  private async _readPermissionList<T>(endpoint: string, source: string, isEntry: (v: unknown) => v is T, signal: AbortSignal): Promise<T[]> {
    try {
      const result = await apiClient.get<unknown>(endpoint, { signal });
      if (Array.isArray(result) && result.every(isEntry)) return result;
    } catch (error) {
      const msg = error instanceof Error ? error.message : "";
      if (msg.startsWith("HTTP 403:")) throw new RolePermissionReadError(`无权读取${source}，当前角色的权限尚未完整读取。`, false);
      if (msg.startsWith("HTTP 401:")) throw new RolePermissionReadError("登录已失效，请重新登录后读取角色权限。", false);
    }
    throw new RolePermissionReadError(`${source}读取失败，当前角色的权限尚未完整读取。`, true);
  }

  private async _loadPermModal(roleId: number) {
    this.permReadController?.abort();
    const controller = new AbortController();
    this.permReadController = controller;
    const { signal } = controller;
    this.permReadError = null; this.permLoading = true; this.permReady = false;
    this.allPermissions = []; this.checkedPermIds = new Set(); this.savedPermIds = new Set();
    try {
      const [allPerms, rolePerms] = await Promise.all([
        this._readPermissionList("/v1/rbac/permissions", "权限清单", isPermissionOption, signal),
        this._readPermissionList(`/v1/rbac/roles/${roleId}/permissions`, "角色授权", hasPermissionId, signal),
      ]);
      if (signal.aborted) return;
      this.allPermissions = allPerms;
      const granted = new Set(rolePerms.map((p) => p.id));
      this.checkedPermIds = new Set(granted); this.savedPermIds = new Set(granted); this.permReady = true;
    } catch (error) {
      if (!signal.aborted) this.permReadError = error instanceof RolePermissionReadError ? error : new RolePermissionReadError("加载权限失败，当前角色的权限尚未完整读取。", true);
    } finally { if (!signal.aborted) this.permLoading = false; }
  }

  private _retryPermLoad(event: Event) {
    if (this.permRoleId === null || this.permLoading || this.permSaving || !this.permReadError?.retryable) return;
    return retryReadWithFocus(this, event, () => this._loadPermModal(this.permRoleId!), "summary");
  }

  private _closePermModal() {
    if (this.permSaving) return;
    this.permReadController?.abort(); this.permReadController = undefined;
    this.permLoading = false; this.permReady = false; this.showPermModal = false; this.permRoleId = null;
    this.allPermissions = []; this.checkedPermIds = new Set(); this.savedPermIds = new Set();
    this.permReadError = null; this.permError = null;
  }

  private _togglePerm(permId: number) {
    const next = new Set(this.checkedPermIds);
    if (next.has(permId)) next.delete(permId); else next.add(permId);
    this.checkedPermIds = next;
  }

  private async _savePermissions() {
    if (this.permRoleId === null || this.permSaving || !this.permReady) return;
    this.permSaving = true; this.permError = null;
    const roleId = this.permRoleId;
    const result = await syncGrantDiff({
      selected: this.checkedPermIds, saved: this.savedPermIds, catalog: this.allPermissions, actionLabel: "保存权限",
      grant: (permissionId) => apiClient.post(`/v1/rbac/roles/${roleId}/permissions`, { permissionId }),
      revoke: (permissionId) => apiClient.delete(`/v1/rbac/roles/${roleId}/permissions/${permissionId}`),
      reloadIds: async () => new Set((await apiClient.get<Permission[]>(`/v1/rbac/roles/${roleId}/permissions`)).map((p) => p.id)),
    });
    this.permSaving = false;
    if (!("error" in result)) {
      this._closePermModal();
      showToast("角色权限已保存", "success");
      await this._loadRoles();
      return;
    }
    this.permReady = Boolean(result.reconciled);
    if (result.reconciled) { this.checkedPermIds = new Set(result.reconciled); this.savedPermIds = new Set(result.reconciled); }
    this.permError = result.error;
  }

  private _renderPermModal() {
    if (!this.showPermModal) return nothing;
    const grouped = new Map<string, PermissionOption[]>();
    for (const p of this.allPermissions) { const l = grouped.get(p.resource) ?? []; l.push(p); grouped.set(p.resource, l); }
    return html`<app-dialog .open=${true} size="lg" .closeOnOverlay=${false} .closable=${!this.permSaving} title="编辑权限 - ${this.permRoleName}" @app-dialog-close=${this._closePermModal}>
      ${this.permError ? html`<div class="notice-wrap" role="alert"><app-notice severity="error">${this.permError}</app-notice></div>` : nothing}
      <div data-read-results aria-busy=${String(this.permLoading)} tabindex="-1">
        ${this.permLoading ? html`<app-empty-state role="status" title="正在读取角色权限…"></app-empty-state>`
          : this.permReadError ? html`<div role="alert"><app-notice severity="error">${this.permReadError.message}</app-notice></div>${this.permReadError.retryable ? html`<button type="button" class="btn btn-refresh" data-read-retry @click=${this._retryPermLoad}>重试读取</button>` : nothing}`
          : !this.allPermissions.length ? html`<app-empty-state title="暂无权限数据"></app-empty-state>`
          : [...grouped.entries()].map(([resource, perms]) => html`<details class="perm-group">
            <summary>${resource} <app-badge variant="muted">已选 ${perms.filter((p) => this.checkedPermIds.has(p.id)).length}/${perms.length}</app-badge></summary>
            <div class="perm-group-content">${perms.map((p) => html`<div class="perm-checkbox">
              <input type="checkbox" .checked=${this.checkedPermIds.has(p.id)} ?disabled=${this.permSaving || !this.permReady} @change=${() => this._togglePerm(p.id)} id="perm-${p.id}" />
              <label for="perm-${p.id}"><div>${p.name}</div><div class="perm-code">${p.code}</div></label>
            </div>`)}</div>
          </details>`)}
      </div>
      <div slot="footer"><button type="button" class="btn" ?disabled=${this.permSaving} @click=${this._closePermModal}>取消</button><button type="button" class="btn-primary" @click=${this._savePermissions} ?disabled=${this.permSaving || this.permLoading || !this.permReady}>${this.permSaving ? "保存中…" : "保存权限"}</button></div>
    </app-dialog>`;
  }

  override render() {
    if (this.error) return html`<div class="error-msg" role="alert"><app-notice severity="error">${this.error}</app-notice></div>`;
    const columns = [
      { key: "name", label: "角色名称" },
      { key: "description", label: "描述" },
      { key: "permissionCount", label: "权限数" },
      { key: "userCount", label: "用户数" },
      { key: "actions", label: "操作", textAlign: "center", width: "220px" },
    ];
    const rows = this.roles.map((r) => ({
      name: html`<strong>${r.name}</strong>`,
      description: html`<span class="muted-cell">${r.description || "-"}</span>`,
      permissionCount: r.permission_count ?? 0,
      userCount: r.user_count ?? 0,
      actions: html`<div class="actions">
        <button type="button" class="btn-sm" @click=${() => this._openRoleModal(r)}>编辑</button>
        <button type="button" class="btn-sm" @click=${() => this._openPermModal(r)}>编辑权限</button>
        <button type="button" class="btn-sm danger" ?disabled=${this.deleting} @click=${() => this._requestDeleteRole(r)}>删除</button>
      </div>`,
    }));
    return html`
      <div class="page-header ${this.embedded ? "page-header--embedded" : ""}">
        <div class="page-header__copy">
          ${this.embedded ? html`<h2>角色管理</h2>` : html`<h1>角色管理</h1>`}
          <p>管理平台角色定义及各角色绑定的细粒度权限集合。</p>
        </div>
        <div class="page-header__actions">
          <button type="button" class="btn btn-refresh" aria-busy=${String(this.loading)} ?disabled=${this.loading} @click=${() => void this._loadRoles()}>刷新</button>
          <button class="btn-primary" type="button" @click=${() => this._openRoleModal(null)}>新建角色</button>
        </div>
      </div>
      <app-card .compact=${true}>
        <div class="table-scroll">
          <app-data-table .columns=${columns} .rows=${rows} .loading=${this.loading} .striped=${false} emptyMessage="暂无角色数据"></app-data-table>
        </div>
      </app-card>
      ${this.showFormModal ? html`<app-dialog .open=${true} size="md" .closeOnOverlay=${false} .closable=${!this.saving} title="${this.editingRole ? "编辑角色" : "新建角色"}" @app-dialog-close=${this._closeFormModal}>
        <div class="form-stack">
          ${this.saveError ? html`<div role="alert"><app-notice severity="error">${this.saveError}</app-notice></div>` : nothing}
          <div class="form-group"><label for="role-name">角色名称</label><input class="settings-input" id="role-name" .value=${this.formName} @input=${(e: any) => { this.formName = e.target.value; }} placeholder="如：高级 DBA" /></div>
          <div class="form-group"><label for="role-description">描述</label><textarea class="settings-textarea" id="role-description" .value=${this.formDescription} @input=${(e: any) => { this.formDescription = e.target.value; }} placeholder="可选角色说明"></textarea></div>
        </div>
        <div slot="footer"><button type="button" class="btn" ?disabled=${this.saving} @click=${this._closeFormModal}>取消</button><button type="button" class="btn-primary" @click=${this._saveRole} ?disabled=${this.saving}>${this.saving ? "保存中…" : "保存"}</button></div>
      </app-dialog>` : nothing}
      ${this._renderPermModal()}
      ${this.deleteTarget ? html`<app-dialog .open=${true} size="sm" .closable=${!this.deleting} title="删除角色" @app-dialog-close=${() => { if (!this.deleting) this.deleteTarget = null; }}>
        <p class="dialog-copy">确定删除角色「${this.deleteTarget.name}」吗？删除后不可恢复，该角色的所有权限关联将被移除。</p>
        <div slot="footer">
          <button type="button" class="btn" ?disabled=${this.deleting} @click=${() => { this.deleteTarget = null; }}>取消</button>
          <button type="button" class="btn-primary btn-danger" data-action="confirm-delete-role" ?disabled=${this.deleting} @click=${() => { const target = this.deleteTarget; if (target) void this._deleteRole(target); }}>${this.deleting ? "删除中…" : "确认删除"}</button>
        </div>
      </app-dialog>` : nothing}
    `;
  }
}

@customElement("permission-management-tab")
export class PermissionManagementTab extends LitElement {
  @property({ type: Boolean }) embedded = false;
  private browser = new ListBrowser();
  @state() private permissions: Permission[] = [];
  @state() private loading = true;
  @state() private error: string | null = null;
  @state() private showModal = false;
  @state() private deleteTarget: Permission | null = null;
  @state() private deleting = false;
  @state() private formCode = "";
  @state() private formName = "";
  @state() private formDescription = "";
  @state() private formCodeError = "";
  @state() private saving = false;
  @state() private saveError: string | null = null;

  static styles = [...rbacSharedStyles, listBrowserStyles];

  override async firstUpdated() { await this._loadPermissions(); }

  private async _loadPermissions() {
    this.loading = true; this.error = null; this.permissions = [];
    try {
      const permissions = await apiClient.get<Permission[]>("/v1/rbac/permissions");
      if (!Array.isArray(permissions)) throw new Error("权限目录响应无效");
      this.permissions = permissions;
    } catch (e: any) { this.error = `加载失败：${e.message}。请刷新页面重试。`; }
    finally { this.loading = false; }
  }

  private _closeModal() { if (this.saving) return; this.showModal = false; this.formCodeError = ""; this.saveError = null; }
  private _validateCode(code: string) { return /^[a-z_]+:[a-z_]+$/.test(code); }

  private async _savePermission() {
    this.formCodeError = ""; this.saveError = null;
    const code = this.formCode.trim();
    if (!code) { this.formCodeError = "权限码不能为空"; return; }
    if (!this._validateCode(code)) { this.formCodeError = "权限码格式错误，需要遵循 resource:action 格式（如 instance:list）"; return; }
    this.saving = true;
    try {
      const [resource, action] = code.split(":");
      await apiClient.post("/v1/rbac/permissions", { code, name: this.formName.trim() || code, resource, action, description: this.formDescription.trim() || undefined });
      this.saving = false;
      this._closeModal();
      showToast("权限已创建", "success");
      await this._loadPermissions();
    } catch (e: any) { this.saveError = e.message; }
    finally { this.saving = false; }
  }

  private _requestDeletePermission(perm: Permission) { this.deleteTarget = perm; }
  private async _deletePermission(perm: Permission) {
    if (this.deleting) return;
    this.deleting = true;
    try {
      await apiClient.delete(`/v1/rbac/permissions/${perm.id}`);
      this.deleteTarget = null;
      showToast(`权限「${perm.code}」已删除`, "success");
      await this._loadPermissions();
    } catch (e: any) {
      this.deleteTarget = null;
      showToast(`删除失败：${e.message}`, "error");
    } finally { this.deleting = false; }
  }

  override render() {
    if (this.error) return html`<div role="alert" class="error-msg"><app-notice severity="error">${this.error}</app-notice></div>`;
    const page = this.browser.select(this.permissions, (r) => `${r.code} ${r.name} ${r.resource} ${r.action} ${r.description || ""}`, (r) => `${r.code} ${r.id}`);
    const columns = [
      { key: "code", label: "权限码" },
      { key: "name", label: "名称" },
      { key: "resource", label: "资源类型" },
      { key: "action", label: "动作" },
      { key: "description", label: "描述" },
      { key: "actions", label: "操作", textAlign: "center", width: "96px" },
    ];
    const rows = page.rows.map((p) => ({
      code: html`<code class="code-pill">${p.code}</code>`,
      name: p.name,
      resource: p.resource,
      action: p.action,
      description: html`<span class="muted-cell">${p.description || "-"}</span>`,
      actions: html`<div class="actions"><button type="button" class="btn-sm danger" ?disabled=${this.deleting} @click=${() => this._requestDeletePermission(p)}>删除</button></div>`,
    }));
    return html`
      <div class="page-header ${this.embedded ? "page-header--embedded" : ""}">
        <div class="page-header__copy">
          ${this.embedded ? html`<h2>权限管理</h2>` : html`<h1>权限管理</h1>`}
          <p>维护平台细粒度 <code>resource:action</code> 权限码目录。</p>
        </div>
        <div class="page-header__actions">
          <button type="button" class="btn btn-refresh" aria-busy=${String(this.loading)} ?disabled=${this.loading} @click=${() => void this._loadPermissions()}>刷新</button>
          <button class="btn-primary" type="button" @click=${() => { this.formCode = ""; this.formName = ""; this.formDescription = ""; this.formCodeError = ""; this.saveError = null; this.showModal = true; }}>新建权限</button>
        </div>
      </div>
      <app-card .compact=${true}>
        ${this.loading ? nothing : renderListBrowser(this.browser, page.total, this.permissions.length, "权限", () => this.requestUpdate())}
        <div class="table-scroll">
          <app-data-table .columns=${columns} .rows=${rows} .loading=${this.loading} .striped=${false} emptyMessage="暂无权限数据"></app-data-table>
        </div>
      </app-card>
      ${this.showModal ? html`<app-dialog .open=${true} size="md" .closeOnOverlay=${false} .closable=${!this.saving} title="新建权限" @app-dialog-close=${this._closeModal}>
        <div class="form-stack">
          ${this.saveError ? html`<div role="alert"><app-notice severity="error">${this.saveError}</app-notice></div>` : nothing}
          <div class="form-group">
            <label for="permission-create-code">权限码</label>
            <input class="settings-input" id="permission-create-code" .value=${this.formCode} @input=${(e: any) => { this.formCode = e.target.value; this.formCodeError = this.formCode.trim() && !this._validateCode(this.formCode.trim()) ? "权限码格式错误，需要遵循 resource:action 格式（如 instance:list）" : ""; }} placeholder="resource:action（如 instance:list）" />
            ${this.formCodeError ? html`<div class="form-error">${this.formCodeError}</div>` : nothing}
          </div>
          <div class="form-group"><label for="permission-create-name">名称</label><input class="settings-input" id="permission-create-name" .value=${this.formName} @input=${(e: any) => { this.formName = e.target.value; }} placeholder="如：查看实例列表" /></div>
          <div class="form-group"><label for="permission-create-description">描述</label><textarea class="settings-textarea" id="permission-create-description" .value=${this.formDescription} @input=${(e: any) => { this.formDescription = e.target.value; }} placeholder="可选描述"></textarea></div>
        </div>
        <div slot="footer"><button type="button" class="btn" ?disabled=${this.saving} @click=${this._closeModal}>取消</button><button type="button" class="btn-primary" @click=${this._savePermission} ?disabled=${this.saving}>${this.saving ? "保存中…" : "保存"}</button></div>
      </app-dialog>` : nothing}
      ${this.deleteTarget ? html`<app-dialog .open=${true} size="sm" .closable=${!this.deleting} title="删除权限" @app-dialog-close=${() => { if (!this.deleting) this.deleteTarget = null; }}>
        <p class="dialog-copy">确定删除权限「${this.deleteTarget.code}」吗？删除后不可恢复，已分配此权限的角色将失去该权限。</p>
        <div slot="footer">
          <button type="button" class="btn" ?disabled=${this.deleting} @click=${() => { this.deleteTarget = null; }}>取消</button>
          <button type="button" class="btn-primary btn-danger" data-action="confirm-delete-permission" ?disabled=${this.deleting} @click=${() => { const target = this.deleteTarget; if (target) void this._deletePermission(target); }}>${this.deleting ? "删除中…" : "确认删除"}</button>
        </div>
      </app-dialog>` : nothing}
    `;
  }
}

@customElement("instance-permissions-tab")
export class InstancePermissionsTab extends LitElement {
  @state() private users: UserInfo[] = [];
  @state() private loading = true;
  @state() private error: string | null = null;
  @state() private showModal = false;
  @state() private modalUserId: number | null = null;
  @state() private modalUserName = "";
  @state() private allInstances: DbInstance[] = [];
  @state() private grantedInstanceIds = new Set<number>();
  @state() private savedGrantedIds = new Set<number>();
  @state() private instanceFilter = "";
  @state() private loadingInstances = false;
  @state() private instancesReady = false;
  @state() private saving = false;
  @state() private saveError: string | null = null;
  private instanceLoadSequence = 0;

  static styles = [...rbacSharedStyles, css`
    .instance-search { margin-bottom: var(--space-md); }
    .instance-list { max-height: 300px; overflow-y: auto; border: 1px solid var(--border); border-radius: var(--radius-sm); padding: var(--space-xs) 0; }
    .instance-check-row { display: flex; align-items: center; gap: var(--space-sm); padding: var(--space-sm) var(--space-md); font-size: var(--text-base); }
    .instance-check-row:hover { background: var(--bg-hover); }
    .instance-check-row input { accent-color: var(--accent); }
    .instance-check-row label { cursor: pointer; flex: 1; }
  `];

  override async firstUpdated() { await this._loadUsers(); }

  private async _loadUsers() {
    this.loading = true; this.error = null;
    try { const data = await apiClient.get<UserInfo[]>("/users"); this.users = Array.isArray(data) ? data : []; }
    catch (e: any) { this.error = `加载用户失败：${e.message}。请刷新页面重试。`; }
    finally { this.loading = false; }
  }

  private async _openModal(user: UserInfo) {
    const req = ++this.instanceLoadSequence;
    this.modalUserId = user.id; this.modalUserName = user.username; this.saveError = null; this.instanceFilter = "";
    this.loadingInstances = true; this.instancesReady = false; this.showModal = true;
    try {
      const [instances, granted] = await Promise.all([apiClient.get<DbInstance[]>("/database/instances"), apiClient.get<InstanceGrant[]>(rbacUserInstancesPath(user.id))]);
      if (req !== this.instanceLoadSequence) return;
      this.allInstances = (Array.isArray(instances) ? instances : (instances as any).instances || []).sort((a: DbInstance, b: DbInstance) => a.name.localeCompare(b.name));
      const ids = Array.isArray(granted) ? granted.map(extractInstanceGrantId) : [];
      this.grantedInstanceIds = new Set(ids); this.savedGrantedIds = new Set(ids); this.instancesReady = true;
    } catch (e: any) { if (req === this.instanceLoadSequence) this.saveError = `加载实例数据失败：${e.message}`; }
    finally { if (req === this.instanceLoadSequence) this.loadingInstances = false; }
  }

  private _closeModal() {
    if (this.saving) return;
    ++this.instanceLoadSequence;
    this.loadingInstances = false; this.instancesReady = false; this.showModal = false;
    this.modalUserId = null; this.modalUserName = ""; this.allInstances = [];
    this.grantedInstanceIds = new Set(); this.savedGrantedIds = new Set(); this.saveError = null; this.instanceFilter = "";
  }

  private _toggleInstance(id: number) {
    const next = new Set(this.grantedInstanceIds);
    if (next.has(id)) next.delete(id); else next.add(id);
    this.grantedInstanceIds = next;
  }

  private async _saveInstancePerms() {
    if (this.modalUserId === null || this.saving || !this.instancesReady) return;
    this.saving = true; this.saveError = null;
    const userId = this.modalUserId;
    const result = await syncGrantDiff({
      selected: this.grantedInstanceIds, saved: this.savedGrantedIds, catalog: this.allInstances, actionLabel: "保存",
      grant: (instanceId) => apiClient.post(rbacUserInstancesPath(userId), { instanceId }),
      revoke: (instanceId) => apiClient.delete(rbacUserInstancesPath(userId, instanceId)),
      reloadIds: async () => new Set((await apiClient.get<InstanceGrant[]>(rbacUserInstancesPath(userId))).map(extractInstanceGrantId)),
    });
    this.saving = false;
    if (!("error" in result)) { this._closeModal(); await this._loadUsers(); return; }
    this.instancesReady = Boolean(result.reconciled);
    if (result.reconciled) { this.grantedInstanceIds = new Set(result.reconciled); this.savedGrantedIds = new Set(result.reconciled); }
    this.saveError = result.error;
  }

  private _renderModal() {
    if (!this.showModal) return nothing;
    const filtered = this.instanceFilter ? this.allInstances.filter((i) => i.name.toLowerCase().includes(this.instanceFilter.toLowerCase())) : this.allInstances;
    return html`<app-dialog .open=${true} size="lg" .closable=${!this.saving} title=${`实例权限 - ${this.modalUserName}`} @app-dialog-close=${this._closeModal}>
      ${this.saveError ? html`<div class="notice-wrap" role="alert"><app-notice severity="error">${this.saveError}</app-notice></div>` : nothing}
      ${this.loadingInstances ? html`<app-empty-state title="加载中…"></app-empty-state>`
        : !this.allInstances.length ? html`<app-empty-state title="暂无实例数据" description="请先在「实例管理」中添加数据库实例。"></app-empty-state>`
        : html`<input class="settings-input instance-search" .value=${this.instanceFilter} @input=${(e: any) => { this.instanceFilter = e.target.value; }} placeholder="搜索实例名称…" />
          ${!this.grantedInstanceIds.size ? html`<app-empty-state title="暂无实例访问权限" description="选择实例后点击「保存权限」。"></app-empty-state>` : nothing}
          <div class="instance-list">${!filtered.length ? html`<app-empty-state title="无匹配实例"></app-empty-state>` : filtered.map((inst) => html`<div class="instance-check-row">
            <input type="checkbox" .checked=${this.grantedInstanceIds.has(inst.id)} ?disabled=${this.saving || !this.instancesReady} @change=${() => this._toggleInstance(inst.id)} id="inst-${inst.id}" />
            <label for="inst-${inst.id}">${inst.name}</label>
          </div>`)}</div>`}
      <div slot="footer"><button type="button" class="btn" ?disabled=${this.saving} @click=${this._closeModal}>取消</button><button type="button" class="btn-primary" @click=${this._saveInstancePerms} ?disabled=${this.saving || this.loadingInstances || !this.instancesReady}>${this.saving ? "保存中…" : "保存权限"}</button></div>
    </app-dialog>`;
  }

  override render() {
    if (this.error) return html`<div class="error-msg" role="alert"><app-notice severity="error">${this.error}</app-notice></div>`;
    const columns = [
      { key: "username", label: "用户名" },
      { key: "email", label: "邮箱" },
      { key: "actions", label: "操作", textAlign: "center", width: "120px" },
    ];
    const rows = this.users.map((u) => ({
      username: html`<strong>${u.username}</strong>`,
      email: html`<span class="muted-cell">${u.email || "-"}</span>`,
      actions: html`<button type="button" class="btn-sm" @click=${() => this._openModal(u)}>实例权限</button>`,
    }));
    return html`<app-card>
      <span slot="header">用户实例权限</span>
      ${this._renderModal()}
      <div class="table-scroll">
        <app-data-table .columns=${columns} .rows=${rows} .loading=${this.loading} .striped=${false} emptyMessage="暂无用户数据"></app-data-table>
      </div>
    </app-card>`;
  }
}
