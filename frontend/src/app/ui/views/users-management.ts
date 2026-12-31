import { LitElement, html, css, nothing, type PropertyValues } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { apiClient } from "../../../api/index.js";
import { sharedFieldStyles } from "../../styles/shared-field-styles.ts";
import { sharedBtnStyles } from "../../styles/shared-btn-styles.ts";
import { sharedSkeletonStyles } from "../../styles/shared-skeleton-styles.ts";
import { sharedSettingsPageStyles, settingsWidePageStyles, settingsControlStyles, settingsSkeletonStyles } from "../../styles/shared-settings-page-styles.ts";
import { sharedPageHostStyles, sharedResourceFormStyles } from "../../styles/shared-view-styles.ts";
import { permissionMatches } from "../settings-navigation.ts";
import { showToast } from "../components/app-toast-container.js";
import "../components/app-dialog.js";
import "../components/app-card.js";
import "../components/app-badge.js";
import "../components/app-data-table.js";
import "../components/app-empty-state.js";
import "../components/app-notice.js";

interface UserInfo { id: number; username: string; email: string | null; status: string; last_login_at: string | null; created_at: string; }
interface RoleInfo { id: number; name: string; description: string | null; permission_count?: number; user_count?: number; }
interface UserRoleBinding { id: number; role_id: number; role_name: string; }

const ROLE_LABELS: Record<string, string> = { admin: "管理员", dba: "数据库管理员", developer: "开发者", analyst: "分析师", viewer: "观察者", auditor: "审计员" };
const STATUS_LABELS: Record<string, string> = { active: "活跃", inactive: "停用", locked: "锁定" };
const rbacUserRolesPath = (userId: number) => ["/v1/rbac", "users", userId, "roles"].join("/");
const userPasswordPath = (userId: number) => ["/users", userId, "password"].join("/");

@customElement("users-management")
export class UsersManagement extends LitElement {
  @property({ type: Boolean }) embedded = false;
  @property({ attribute: false }) permissions: Set<string> | null = null;

  static styles = [sharedFieldStyles, sharedBtnStyles, sharedSkeletonStyles, sharedSettingsPageStyles, settingsWidePageStyles, settingsControlStyles, settingsSkeletonStyles, sharedPageHostStyles, sharedResourceFormStyles, css`
    .table-scroll { overflow-x: auto; }
    .table-scroll app-data-table { min-width: 760px; }
    .actions { display: inline-flex; gap: var(--space-xs); justify-content: center; flex-wrap: nowrap; align-items: center; white-space: nowrap; }
    .actions > button { white-space: nowrap; flex-shrink: 0; }
    @media (max-width: 768px) { .actions { flex-wrap: wrap; } }
    .role-badges { display: inline-flex; flex-wrap: wrap; justify-content: center; gap: var(--space-xs); }
    .permission-actions { text-align: center; padding: 0 var(--space-xl) var(--space-xl); }
    .form-stack { display: grid; gap: var(--space-md); }
    .form-group label { text-transform: none; letter-spacing: normal; font-size: var(--text-sm); color: var(--text-strong); font-weight: 500; }
    .role-fieldset { border: 1px solid var(--border); border-radius: var(--radius-sm); padding: var(--space-md); margin: 0; display: grid; gap: var(--space-xs); }
    .role-fieldset legend { padding: 0 var(--space-xs); font-size: var(--text-sm); font-weight: 600; color: var(--text-strong); }
    .role-option { display: inline-flex; align-items: center; gap: var(--space-sm); font-size: var(--text-base); color: var(--text); cursor: pointer; }
    .role-option input { accent-color: var(--accent); }
    .dialog-copy { margin: 0; color: var(--text); line-height: 1.6; }
    .notice-wrap { margin-bottom: var(--space-md); }
  `];

  @state() private users: UserInfo[] = [];
  @state() private loading = true;
  @state() private error: string | null = null;
  @state() private isAdmin = false;
  @state() private checkingAdmin = true;
  @state() private userRoles = new Map<number, UserRoleBinding[]>();
  @state() private allRoles: RoleInfo[] = [];
  @state() private showModal = false;
  @state() private editingUser: UserInfo | null = null;
  @state() private createdUserId: number | null = null;
  @state() private showPasswordModal = false;
  @state() private passwordTarget: UserInfo | null = null;
  @state() private deleteTarget: UserInfo | null = null;
  @state() private deleting = false;
  @state() private saving = false;
  @state() private saveError: string | null = null;
  @state() private formUsername = "";
  @state() private formEmail = "";
  @state() private formPassword = "";
  @state() private formRoleId: number | null = null;
  @state() private formRoleIds: number[] = [];
  @state() private formStatus = "active";
  @state() private formErrors: string[] = [];
  @state() private newPassword = "";
  @state() private confirmPassword = "";
  @state() private passwordErrors: string[] = [];

  private permissionRevision = 0;
  private appliedPermissions: Set<string> | null = null;
  private readonly sessionExpiredHandler = () => { this.permissionRevision++; this.appliedPermissions = null; this.isAdmin = false; this.checkingAdmin = false; this.error = "未登录"; };

  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener("slide-session-expired", this.sessionExpiredHandler);
    if (this.permissions !== null) this._applyShellPermissions(this.permissions);
    else void this._checkAdmin();
  }
  override disconnectedCallback() {
    this.permissionRevision++; this.appliedPermissions = null; this.isAdmin = false;
    window.removeEventListener("slide-session-expired", this.sessionExpiredHandler);
    super.disconnectedCallback();
  }

  protected override willUpdate(changed: PropertyValues<this>) {
    if (changed.has("permissions") && this.permissions !== null && this.isConnected) {
      this._applyShellPermissions(this.permissions);
    }
  }

  private _applyShellPermissions(perms: Set<string>) {
    if (this.appliedPermissions === perms) return;
    this.appliedPermissions = perms;
    const nextAdmin = permissionMatches(perms, "admin:*");
    if (nextAdmin === this.isAdmin && !this.checkingAdmin) return;
    this.permissionRevision++;
    this.checkingAdmin = false;
    if (nextAdmin) {
      this.isAdmin = true;
      this.error = null;
      void Promise.all([this._loadUsers(), this._loadAllRoles()]);
    } else {
      this.isAdmin = false;
      this.users = [];
      this.error = null;
    }
  }

  private accessGuard() {
    const rev = this.permissionRevision, session = apiClient.getSessionContext();
    return () => this.isConnected && this.isAdmin && rev === this.permissionRevision && session === apiClient.getSessionContext();
  }

  private async _checkAdmin() {
    const rev = ++this.permissionRevision, session = apiClient.getSessionContext();
    this.isAdmin = false; this.checkingAdmin = true; this.error = null;
    const isCurrent = () => this.isConnected && rev === this.permissionRevision && session === apiClient.getSessionContext();
    if (!apiClient.getToken()) { this.error = "未登录"; this.checkingAdmin = false; return; }
    try {
      await apiClient.get("/v1/rbac/roles");
      if (!isCurrent()) return;
      this.isAdmin = true;
      void Promise.all([this._loadUsers(), this._loadAllRoles()]);
    } catch (e: unknown) {
      if (!isCurrent()) return;
      this.isAdmin = false;
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.startsWith("HTTP 401")) this.error = "未登录";
      else if (!msg.startsWith("HTTP 403")) this.error = `权限检查失败: ${msg}`;
    } finally {
      if (rev === this.permissionRevision) {
        this.checkingAdmin = false;
        if (this.isConnected && !isCurrent()) this.error = "权限检查失败: 登录状态已变化，请重新检查权限";
      }
    }
  }

  private async _loadAllRoles() {
    const isCurrent = this.accessGuard();
    try { const roles = await apiClient.get<RoleInfo[]>("/v1/rbac/roles"); if (isCurrent()) this.allRoles = roles; }
    catch { /* non-critical */ }
  }

  private async _loadUsers() {
    const isCurrent = this.accessGuard();
    this.loading = true; this.error = null;
    try {
      const data = await apiClient.get<UserInfo[]>("/users");
      if (!isCurrent()) return;
      this.users = Array.isArray(data) ? data : [];
      if (this.users.length) {
        const results = await Promise.allSettled(this.users.map((u) => apiClient.get<UserRoleBinding[]>(rbacUserRolesPath(u.id))));
        if (isCurrent()) this.userRoles = new Map(this.users.map((u, i) => [u.id, results[i].status === "fulfilled" && Array.isArray(results[i].value) ? results[i].value : []]));
      }
    } catch (e: any) {
      if (!isCurrent()) return;
      if (e.message?.startsWith("HTTP 401")) { this.error = "未登录"; this.isAdmin = false; }
      else if (e.message?.startsWith("HTTP 403")) { this.error = "无权限访问"; this.isAdmin = false; }
      else this.error = `加载失败: ${e.message}`;
    } finally { if (isCurrent()) this.loading = false; }
  }

  private _openCreateModal() {
    this.editingUser = null; this.createdUserId = null; this.formUsername = ""; this.formEmail = ""; this.formPassword = "";
    this.formRoleId = null; this.formStatus = "active"; this.formErrors = []; this.saveError = null; this.showModal = true;
  }

  private _openEditModal(user: UserInfo) {
    this.createdUserId = null; this.editingUser = user; this.formUsername = user.username; this.formEmail = user.email || "";
    this.formPassword = ""; this.formRoleIds = (this.userRoles.get(user.id) || []).map((r) => r.role_id);
    this.formStatus = user.status; this.formErrors = []; this.saveError = null; this.showModal = true;
  }

  private _closeModal() {
    if (this.saving) return;
    this.createdUserId = null; this.showModal = false; this.editingUser = null; this.formErrors = []; this.saveError = null;
  }

  private async _saveUser() {
    if (this.saving) return;
    this.formErrors = []; this.saveError = null;
    if (!this.editingUser && this.createdUserId === null) {
      if (!this.formUsername.trim()) this.formErrors.push("用户名不能为空");
      if (this.formPassword.length < 8) this.formErrors.push("密码长度至少 8 位");
    }
    if (this.createdUserId !== null && this.formRoleId === null) this.formErrors.push("用户已创建，请选择要绑定的角色");
    if (this.formErrors.length) return;
    this.saving = true;
    try {
      if (this.editingUser) {
        const userId = this.editingUser.id;
        await apiClient.put(`/users/${userId}`, { status: this.formStatus, email: this.formEmail });
        const expectedRoleIds = (this.userRoles.get(userId) || []).map((r) => r.role_id);
        if (expectedRoleIds.length !== this.formRoleIds.length || !expectedRoleIds.every((id) => this.formRoleIds.includes(id))) {
          const res = await apiClient.put<{ success: boolean; error?: string }>(rbacUserRolesPath(userId), { roleIds: this.formRoleIds, expectedRoleIds });
          if (!res?.success) throw new Error(res?.error || "角色保存失败");
        }
      } else {
        if (this.createdUserId === null) {
          const body: Record<string, string> = { username: this.formUsername.trim(), password: this.formPassword, ...(this.formEmail ? { email: this.formEmail } : {}) };
          const res = await apiClient.post<{ success: boolean; userId?: number; error?: string }>("/users", body);
          if (!res?.success || !res.userId) throw new Error(res?.error || "创建用户未返回用户 ID");
          this.createdUserId = res.userId; this.formPassword = "";
        }
        if (this.formRoleId !== null) {
          try {
            const res = await apiClient.post<{ success: boolean; error?: string }>(rbacUserRolesPath(this.createdUserId), { roleId: this.formRoleId });
            if (!res?.success) throw new Error(res?.error || "角色绑定失败");
          } catch (roleErr: any) {
            this.saveError = `用户已创建（ID：${this.createdUserId}），角色未绑定：${roleErr.message}。请重试绑定，无需重新创建用户。`;
            return;
          }
        }
      }
      const isEdit = Boolean(this.editingUser);
      this.saving = false; this._closeModal();
      showToast(isEdit ? "用户信息已更新" : "用户已创建", "success");
      await this._loadUsers();
    } catch (e: any) { this.saveError = `操作失败: ${e.message}`; }
    finally { this.saving = false; }
  }

  private _openPasswordModal(user: UserInfo) { this.passwordTarget = user; this.newPassword = ""; this.confirmPassword = ""; this.passwordErrors = []; this.saveError = null; this.showPasswordModal = true; }
  private _closePasswordModal() { if (this.saving) return; this.showPasswordModal = false; this.passwordTarget = null; this.passwordErrors = []; this.saveError = null; }

  private async _resetPassword() {
    this.passwordErrors = []; this.saveError = null;
    if (!this.passwordTarget) return;
    if (this.newPassword.length < 8) this.passwordErrors.push("密码长度至少 8 位");
    if (this.newPassword !== this.confirmPassword) this.passwordErrors.push("两次输入的密码不一致");
    if (this.passwordErrors.length) return;
    this.saving = true;
    try {
      await apiClient.post(userPasswordPath(this.passwordTarget.id), { password: this.newPassword });
      this.saving = false;
      this._closePasswordModal();
      showToast("用户密码已重置", "success");
    }
    catch (e: any) { this.saveError = `重置失败: ${e.message}`; }
    finally { this.saving = false; }
  }

  private _requestDeleteUser(user: UserInfo) { this.deleteTarget = user; }
  private async _confirmDeleteUser() {
    const user = this.deleteTarget;
    if (!user || this.deleting) return;
    this.deleting = true;
    try {
      await apiClient.delete(`/users/${user.id}`);
      this.deleteTarget = null;
      showToast(`用户 ${user.username} 已删除`, "success");
      await this._loadUsers();
    } catch (e: any) {
      this.deleteTarget = null;
      this.error = `删除失败: ${e.message}`;
      showToast(`删除失败：${e.message}`, "error");
    } finally { this.deleting = false; }
  }

  private _roleLabel(r: RoleInfo) { return ROLE_LABELS[r.name] || `${r.name}${r.description ? ` - ${r.description}` : ""}`; }
  private _formatDate(dateStr: string | null) {
    if (!dateStr) return "-";
    try { return new Date(dateStr).toLocaleDateString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" }); }
    catch { return dateStr; }
  }

  override render() {
    if (!this.isAdmin) {
      return html`<div class="page">
        <div class="page-header ${this.embedded ? "page-header--embedded" : ""}">
          <div class="page-header__copy">${this.embedded ? html`<h2>用户管理</h2>` : html`<h1>用户管理</h1>`}<p>管理平台登录账号、角色分配与账号状态。</p></div>
        </div>
        <app-card variant="default"><div role="status" aria-busy=${this.checkingAdmin}>
          <app-empty-state icon="lock" title=${this.checkingAdmin ? "正在检查权限" : this.error || "无权限访问此页面，需要 admin 角色"} description=${this.checkingAdmin ? "确认权限后加载用户数据。" : this.error === "未登录" ? "请登录后重新检查权限。" : ""}></app-empty-state>
          ${this.checkingAdmin ? nothing : html`<div class="permission-actions"><button class="btn" type="button" @click=${() => void this._checkAdmin()}>重新检查权限</button></div>`}
        </div></app-card>
      </div>`;
    }
    const editableRoles = this.editingUser
      ? [...new Map([...(this.userRoles.get(this.editingUser.id) || []).map((r) => [r.role_id, { id: r.role_id, name: r.role_name, description: null }] as const), ...this.allRoles.map((r) => [r.id, r] as const)]).values()]
      : [];
    const columns = [
      { key: "username", label: "用户名" },
      { key: "email", label: "邮箱" },
      { key: "roles", label: "角色", textAlign: "center" },
      { key: "status", label: "状态", textAlign: "center" },
      { key: "createdAt", label: "创建时间", textAlign: "center" },
      { key: "actions", label: "操作", textAlign: "center", width: "220px" },
    ];
    const rows = this.users.map((u) => {
      const roles = this.userRoles.get(u.id) || [];
      return {
        username: html`<strong>${u.username}</strong>`,
        email: u.email || "-",
        roles: html`<div class="role-badges">${roles.length ? roles.map((r) => html`<app-badge variant="muted">${ROLE_LABELS[r.role_name] || r.role_name}</app-badge>`) : html`<app-badge variant="muted">无角色</app-badge>`}</div>`,
        status: html`<app-badge variant=${u.status === "active" ? "ok" : u.status === "inactive" ? "muted" : "warn"}>${STATUS_LABELS[u.status] || u.status}</app-badge>`,
        createdAt: this._formatDate(u.created_at),
        actions: html`<div class="actions">
          <button type="button" class="btn-sm" @click=${() => this._openEditModal(u)}>编辑</button>
          <button type="button" class="btn-sm" @click=${() => this._openPasswordModal(u)}>重置密码</button>
          <button type="button" class="btn-sm danger" @click=${() => this._requestDeleteUser(u)}>删除</button>
        </div>`,
      };
    });
    return html`<div class="page">
      <div class="page-header ${this.embedded ? "page-header--embedded" : ""}">
        <div class="page-header__copy">
          ${this.embedded ? html`<h2>用户管理</h2>` : html`<h1>用户管理</h1>`}
          <p>管理平台登录账号、角色分配与账号状态。</p>
        </div>
        <div class="page-header__actions">
          <button type="button" class="btn btn-refresh" aria-busy=${String(this.loading)} ?disabled=${this.loading} @click=${() => void this._loadUsers()}>刷新</button>
          <button class="btn-primary" type="button" @click=${this._openCreateModal}>新建用户</button>
        </div>
      </div>
      ${this.error ? html`<div class="notice-wrap" role="alert"><app-notice severity="error">${this.error}</app-notice></div>` : nothing}
      <app-card .compact=${true}>
        <div class="table-scroll">
          <app-data-table .columns=${columns} .rows=${rows} .loading=${this.loading} .striped=${false} emptyMessage="暂无用户数据"></app-data-table>
        </div>
      </app-card>

      ${this.showModal ? html`<app-dialog .open=${true} size="md" .closeOnOverlay=${false} .closable=${!this.saving} title="${this.editingUser ? "编辑用户" : "新建用户"}" @app-dialog-close=${this._closeModal}>
        <div class="form-stack">
          ${this.saveError ? html`<div class="save-error" role="alert"><app-notice severity="error">${this.saveError}</app-notice></div>` : nothing}
          ${this.formErrors.length ? html`<div role="alert"><app-notice severity="error">${this.formErrors.map((e) => html`<div>${e}</div>`)}</app-notice></div>` : nothing}
          <div class="form-group"><label>用户名</label><input class="settings-input" type="text" aria-label="用户名" autocomplete="off" .value=${this.formUsername} @input=${(e: Event) => { this.formUsername = (e.target as HTMLInputElement).value; }} ?disabled=${Boolean(this.editingUser) || this.createdUserId !== null || this.saving} placeholder=${this.editingUser ? "" : "请输入用户名"} /></div>
          <div class="form-group"><label>邮箱</label><input class="settings-input" type="email" ?disabled=${this.createdUserId !== null || this.saving} aria-label="邮箱" autocomplete="off" .value=${this.formEmail} @input=${(e: Event) => { this.formEmail = (e.target as HTMLInputElement).value; }} placeholder="可选" /></div>
          ${!this.editingUser && this.createdUserId === null ? html`<div class="form-group"><label>密码</label><input class="settings-input" type="password" aria-label="密码" ?disabled=${this.saving} autocomplete="new-password" .value=${this.formPassword} @input=${(e: Event) => { this.formPassword = (e.target as HTMLInputElement).value; }} placeholder="至少 8 位" /></div>` : nothing}
          ${this.editingUser ? html`
            <fieldset class="role-fieldset" ?disabled=${this.saving}><legend>角色（可多选）</legend>
              ${editableRoles.map((r) => html`<label class="role-option"><input type="checkbox" .checked=${this.formRoleIds.includes(r.id)} @change=${(e: Event) => { this.formRoleIds = (e.target as HTMLInputElement).checked ? [...this.formRoleIds, r.id] : this.formRoleIds.filter((id) => id !== r.id); }} /> ${this._roleLabel(r)}</label>`)}
              ${!this.formRoleIds.length ? html`<span class="form-hint">不分配角色</span>` : nothing}
            </fieldset>
            <div class="form-group"><label for="user-status">状态</label><select class="settings-select" id="user-status" ?disabled=${this.saving} .value=${this.formStatus} @change=${(e: Event) => { this.formStatus = (e.target as HTMLSelectElement).value; }}><option value="active">活跃</option><option value="inactive">停用</option><option value="locked">锁定</option></select></div>
          ` : html`<div class="form-group"><label>角色</label><select class="settings-select" aria-label="角色" ?disabled=${this.saving} @change=${(e: Event) => { const v = (e.target as HTMLSelectElement).value; this.formRoleId = v ? Number(v) : null; }}>
            <option value="" ?selected=${this.formRoleId === null}>不分配角色</option>
            ${this.allRoles.map((r) => html`<option value=${r.id} ?selected=${this.formRoleId === r.id}>${this._roleLabel(r)}</option>`)}
          </select></div>`}
        </div>
        <div slot="footer"><button type="button" class="btn" ?disabled=${this.saving} @click=${this._closeModal}>取消</button><button type="button" class="btn-primary" @click=${this._saveUser} ?disabled=${this.saving}>${this.saving ? "保存中…" : this.createdUserId !== null ? "重试绑定" : "保存"}</button></div>
      </app-dialog>` : nothing}

      ${this.showPasswordModal ? html`<app-dialog .open=${true} size="sm" .closable=${!this.saving} title="重置密码 - ${this.passwordTarget?.username}" @app-dialog-close=${this._closePasswordModal}>
        <div class="form-stack">
          ${this.saveError ? html`<div class="save-error" role="alert"><app-notice severity="error">${this.saveError}</app-notice></div>` : nothing}
          ${this.passwordErrors.length ? html`<div role="alert"><app-notice severity="error">${this.passwordErrors.map((e) => html`<div>${e}</div>`)}</app-notice></div>` : nothing}
          <div class="form-group"><label>新密码</label><input class="settings-input" type="password" .value=${this.newPassword} @input=${(e: Event) => { this.newPassword = (e.target as HTMLInputElement).value; }} placeholder="至少 8 位" /></div>
          <div class="form-group"><label>确认密码</label><input class="settings-input" type="password" .value=${this.confirmPassword} @input=${(e: Event) => { this.confirmPassword = (e.target as HTMLInputElement).value; }} placeholder="再次输入新密码" /></div>
        </div>
        <div slot="footer"><button type="button" class="btn" ?disabled=${this.saving} @click=${this._closePasswordModal}>取消</button><button type="button" class="btn-primary" @click=${this._resetPassword} ?disabled=${this.saving}>${this.saving ? "重置中…" : "确认重置"}</button></div>
      </app-dialog>` : nothing}

      ${this.deleteTarget ? html`<app-dialog .open=${true} size="sm" .closable=${!this.deleting} title="删除用户" @app-dialog-close=${() => { if (!this.deleting) this.deleteTarget = null; }}>
        <p class="dialog-copy">确定删除用户「${this.deleteTarget.username}」吗？删除后该账号无法再登录平台。</p>
        <div slot="footer">
          <button type="button" class="btn" ?disabled=${this.deleting} @click=${() => { this.deleteTarget = null; }}>取消</button>
          <button type="button" class="btn-primary btn-danger" data-action="confirm-delete-user" ?disabled=${this.deleting} @click=${() => void this._confirmDeleteUser()}>${this.deleting ? "删除中…" : "确认删除"}</button>
        </div>
      </app-dialog>` : nothing}
    </div>`;
  }
}
