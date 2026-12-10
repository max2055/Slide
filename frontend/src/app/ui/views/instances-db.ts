import { captureListReturn, restoredListState } from '../components/resource-detail-context.js';
import { hasListPermission } from '../components/resource-list-access.js';
import "../components/resource-collection-section.js";
import "../components/resource-metrics-table.js";
import type { ResourceMetricsTable } from "../components/resource-metrics-table.js";
import "../components/app-card.js";
import { sharedFieldStyles } from "../../styles/shared-field-styles.ts";
import { LitElement, html, css, nothing } from "lit";
import { sharedBtnStyles } from "../../styles/shared-btn-styles.ts";
import { sharedResourceToolbarStyles } from "../../styles/shared-resource-toolbar-styles.ts";
import { customElement, property, state } from "lit/decorators.js";
import "../components/app-dialog.js";
import "../components/app-form-field.js";
import "../components/app-empty-state.js";
import "../components/instance-host-field.js";
import { icons } from "../../../icons.js";
import { authFetch } from "../../../api/index.js";
import { showToast } from "../components/app-toast-container.js";
import type {
  DatabaseInstance,
  InstanceHostMapping,
  InstanceHostsResponse,
  ReplaceInstanceHostsRequest,
  ReplaceInstanceHostsResponse,
} from "../../../api/generated/public-api.js";

import { monitoringFilter, monitoringOptions } from '../components/resource-monitoring-status.js';

type ManagedMonitor = { state: 'creating' | 'active' | 'retiring' | 'retired'; interval: number; unsupportedVersion?: boolean };
const managedPostgresPath = '/api/database/instances/managed-postgres';
const managedMysql84Path = '/api/database/instances/managed-mysql84';
const managedMonitorPath = (id: number) => `/api/database/instances/${id}/managed-monitor`;
const managedMonitorLabels: Record<ManagedMonitor['state'], string> = {
  creating: '待确认', active: '已纳管', retiring: '退役待确认', retired: '已退役',
};

interface InstanceFormData {
  name: string;
  environment: string;
  db_type: string;
  host: string;
  port: number;
  username: string;
  password: string;
  database_name: string;
  description: string;
}

export function buildTestConnectionPayload(formData: InstanceFormData) {
  return {
    host: formData.host,
    port: formData.port,
    username: formData.username,
    password: formData.password,
    database_name: formData.database_name,
    db_type: formData.db_type,
  };
}

/** Return a user-facing validation message before sending raw credentials. */
export function validateTestConnectionForm(formData: Pick<InstanceFormData, "host" | "username" | "password">): string | null {
  if (!String(formData.host ?? "").trim()) return "请输入主机地址";
  if (!String(formData.username ?? "").trim()) return "请输入用户名";
  if (!String(formData.password ?? "").trim()) return "请输入密码";
  return null;
}

const CONNECTION_FAILURE_PREFIX_PATTERN = /^连接失败[：:]\s*/;

function stripConnectionFailurePrefix(text: string): string {
  return text.replace(CONNECTION_FAILURE_PREFIX_PATTERN, "").trim();
}

/** Map target-address security policy codes to clear Chinese guidance on allowed addresses. */
export function normalizeDatabaseTargetPolicyMessage(message: unknown): string | null {
  const text = String(message ?? "").trim();
  if (!text) return null;
  const body = stripConnectionFailurePrefix(text);
  if (/^DB_TARGET_ADDRESS_DENIED(?=$|[\s:：,.)\]])/i.test(body)) {
    return "目标地址被安全策略拒绝：不允许连接回环地址（127.0.0.0/8、::1）、链路本地或云元数据地址，请填写可路由的内网或公网数据库 IP，或解析到允许地址的域名";
  }
  if (/^DB_TARGET_INVALID_HOST(?=$|[\s:：,.)\]])/i.test(body)) {
    return "主机地址无效或不被允许：不允许使用 localhost、空白或含路径分隔符的地址，请填写可路由的数据库 IP 或域名";
  }
  if (/^DB_TARGET_DNS_FAILED(?=$|[\s:：,.)\]])/i.test(body)) {
    return "无法解析目标主机域名，请核对主机地址或改用可路由的数据库 IP";
  }
  if (/^DB_TARGET_(?:INVALID_PORT|PORT_DENIED)(?=$|[\s:：,.)\]])/i.test(body)) {
    return "目标端口无效或被策略拒绝，请填写 1～65535 之间允许访问的端口";
  }
  return null;
}

const ORACLE_CLIENT_DIAGNOSTIC_LEADING_PATTERN =
  /^ORACLE_(?:LEGACY_SERVER_REQUIRES_THICK_MODE|THICK_MODE_UNAVAILABLE|DRIVER_MODE_INVALID)(?=$|[\s:：,.)\]])/i;

const EXPLICIT_NON_AUTH_PRIMARY_LEADING_PATTERN =
  /^(?:NJS-5\d{2}|ORA-(?:01045|0311[34]|03135|12\d{3})|DPI-10(?:10|80)|ER_DBACCESS_DENIED_ERROR|(?:connect\s+)?(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE))(?=$|[\s:：,.)\]])/i;

const EXPLICIT_NON_AUTH_CONNECTION_ERROR_PATTERN =
  /\b(?:NJS-5\d{2}|ORA-(?:01045|0311[34]|03135|12\d{3})|DPI-10(?:10|80)|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE)\b/i;

const EXPLICIT_AUTH_ERROR_PATTERN =
  /(?:ora-(?:01017|24415|28000|28001)|missing\s+or\s+null\s+username|access denied for user[\s\S]*using password|password authentication failed|authentication failed|invalid (?:credentials|username\/?password)|\b(?:er_access_denied(?:_no_password)?_error|er_account_has_been_locked|er_user_access_denied_for_user_account_blocked_by_password_lock|28p0[12])\b|(?:^|[^\d])-2501(?:\D|$)|用户名或密码错误|认证失败|登录失败)/i;

const NUMERIC_AUTH_CODE_PATTERN =
  /(?:^|[\[(]|(?:sqlstate|errno|error|err|code)\s*[:=#]?\s*)(?:2800[01]|3118|3955|1698|1045)(?=$|[\]):,\s])/i;

/** Hide driver-specific authentication wording behind one actionable message. */
export function normalizeConnectionTestMessage(message: unknown): string {
  const text = String(message ?? "").trim();
  if (!text) return "未知错误";
  const policyMessage = normalizeDatabaseTargetPolicyMessage(text);
  if (policyMessage) return policyMessage;
  const body = stripConnectionFailurePrefix(text);
  if (ORACLE_CLIENT_DIAGNOSTIC_LEADING_PATTERN.test(body)) {
    return text;
  }
  if (EXPLICIT_NON_AUTH_PRIMARY_LEADING_PATTERN.test(body)) {
    return text;
  }
  if (/请输入用户名/i.test(body)) {
    return "请输入用户名";
  }
  if (EXPLICIT_AUTH_ERROR_PATTERN.test(body)) {
    return "用户名或密码错误";
  }
  if (!EXPLICIT_NON_AUTH_CONNECTION_ERROR_PATTERN.test(body) && NUMERIC_AUTH_CODE_PATTERN.test(body)) {
    return "用户名或密码错误";
  }
  if (/请输入密码/i.test(body)) return "请输入密码";
  return text;
}

function hasStoredPermission(required: string, includeActionWildcard = false): boolean {
  try {
    const raw = localStorage.getItem("permissions");
    if (!raw) return false;
    const permissions = JSON.parse(raw) as unknown;
    if (!Array.isArray(permissions)) return false;
    const [resource, action] = required.split(":");
    return permissions.includes("*")
      || permissions.includes(required)
      || permissions.includes(`${resource}:*`)
      || (includeActionWildcard && permissions.includes(`*:${action}`));
  } catch {
    return false;
  }
}

@customElement("instances-page")
export class InstancesPage extends LitElement {
  @property({ attribute: false }) slideMonitoring = true;
  @state() private managedPostgres = false;
  @state() private managedMysql84 = false;
  @state() private managedMonitors: Record<number, ManagedMonitor> = {};
  @state() private monitorInterval = 30;
  @state() private investigationUsername = '';
  @state() private investigationPassword = '';

  private get managedCreatePath() {
    if (this.managedPostgres && this.formData.db_type === 'postgresql') return managedPostgresPath;
    if (this.managedMysql84 && this.formData.db_type === 'mysql') return managedMysql84Path;
  }

  private get usesManagedEditor() {
    return this.editingInstance ? !!this.managedMonitors[this.editingInstance.id] : !!this.managedCreatePath;
  }

  private managedPayload() {
    const { password } = this.formData;
    return { host: this.formData.host.trim(), port: this.formData.port,
      database: this.formData.database_name.trim(), username: this.formData.username.trim(),
      password, interval: this.monitorInterval };
  }

  private async reconcileMonitor(inst: DatabaseInstance) {
    try {
      const response = await authFetch(managedMonitorPath(inst.id) + '/reconcile', { method: 'POST' });
      if (!response.ok) throw new Error();
      const result: ManagedMonitor = await response.json();
      showToast(result.unsupportedVersion ? '数据库版本超出 MySQL 8.4 试点范围，已停止采集' : result.state === 'active' ? '监控任务已确认' : '监控任务仍待确认', result.state === 'active' ? 'success' : 'warning');
      await this.loadInstances();
    } catch {
      showToast('暂时无法核对监控任务', 'error');
    }
  }

  private async saveManagedInstance(isEdit: boolean) {
    if (this.isSubmitting) return;
    const target = this.editingInstance;
    this.saveError = '';
    if (!this.formData.name.trim() || !Number.isInteger(this.monitorInterval) || this.monitorInterval < 30 || this.monitorInterval > 3600
      || (!isEdit && (!this.formData.host || !this.formData.database_name || !this.formData.username || !this.formData.password))) {
      this.saveError = '请填写实例名称、监控连接和 30～3600 秒的采集周期';
      return;
    }
    this.isSubmitting = true;
    try {
      const payload = this.managedPayload();
      const body = isEdit ? { interval: this.monitorInterval, ...(payload.password ? {
        username: payload.username, password: payload.password,
      } : {}) } : { ...payload, name: this.formData.name, environment: this.formData.environment,
        description: this.formData.description, investigationUsername: this.investigationUsername,
        investigationPassword: this.investigationPassword };
      const response = await authFetch(isEdit ? managedMonitorPath(target!.id) : this.managedCreatePath!, {
        method: isEdit ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        if (error.error === 'MANAGED_MONITOR_TARGET_CONFLICT' || error.error === 'MANAGED_RESOURCE_CONFLICT') {
          this.saveError = '此资源或监控地址已存在，请到资源列表检查';
        } else if (error.error === 'MONITOR_TARGET_INVALID') {
          this.saveError = '请使用可达的 IPv4 地址和有效的数据库名';
        } else this.saveError = '保存失败，请确认权限、监控设置及两套凭据';
        return;
      }
      const result: ManagedMonitor = await response.json();
      if (isEdit && target) {
        const metadata = await authFetch(`/api/database/instances/${target.id}`, {
          method: 'PUT', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: this.formData.name, description: this.formData.description, environment: this.formData.environment }),
        });
        if (!metadata.ok) { this.saveError = '采集配置已同步，资产资料保存失败'; return; }
      }
      this._resetDialogs();
      await this.loadInstances();
      showToast(result.unsupportedVersion ? '数据库版本超出 MySQL 8.4 试点范围，已停止采集' : result.state === 'active' ? '监控配置已同步' : '资源已保存，监控任务待确认',
        result.state === 'active' ? 'success' : 'warning');
    } catch {
      this.saveError = '暂时无法确认保存结果，请刷新资源列表核对';
    } finally {
      this.isSubmitting = false;
    }
  }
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

    @media (max-width: 700px) {
      .resource-toolbar-meta {
        flex-wrap: wrap;
        gap: var(--space-xs) var(--space-md);
        padding-block: var(--space-sm);
      }
      #instance-search-help { flex-basis: 100%; order: 1; }
    }

    /* 主卡片 */
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: var(--radius-md);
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
    .table-container {
      overflow-x: auto;
    }

    .table {
      width: 100%;
      min-width: 1200px;
      table-layout: fixed;
      border-collapse: separate;
      border-spacing: 0;
      font-size: var(--text-base);
    }

    .table col.instance-col { width: 15rem; }
    .table col.version-col { width: 12rem; }
    .table col.actions-col { width: 14.5rem; }

    .table th {
      position: sticky;
      top: 0;
      z-index: 3;
      padding: var(--space-md) var(--space-md);
      text-align: center;
      font-weight: 600;
      font-size: var(--text-xs);
      color: var(--muted);
      background: var(--bg-elevated);
      border-bottom: 1px solid var(--border);
      white-space: nowrap;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    .table th:first-child {
      text-align: left;
    }
    .table th.sortable {
      cursor: pointer;
      user-select: none;
    }
    .table th.sortable:hover {
      color: var(--text-strong);
    }
    .sort-arrow {
      display: inline-block;
      margin-left: 2px;
      font-size: 10px;
      opacity: 1;
    }
    .sort-arrow.active {
      opacity: 1;
    }

    .table td {
      padding: var(--space-md);
      border-bottom: 1px solid var(--border);
      color: var(--text);
      vertical-align: middle;
      text-align: center;
      overflow: hidden;
    }
    .table td:first-child {
      text-align: left;
    }

    .table tbody tr {
      transition: background var(--duration-fast) ease;
    }

    .table tbody tr:hover {
      background: var(--bg-hover);
    }

    .table tbody tr:last-child td {
      border-bottom: none;
    }

    .instance-name {
      font-weight: 600;
      color: var(--text-strong);
      font-size: var(--text-md);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .instance-version {
      display: block;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .instance-meta {
      font-size: var(--text-sm);
      color: var(--muted);
      margin-top: var(--space-xs);
    }

    .type-tag {
      font-size: var(--text-xs);
      font-weight: 500;
      color: var(--muted);
    }

    .type-badge {
      display: inline-flex;
      align-items: center;
      padding: var(--space-xs) var(--space-md);
      background: rgba(59, 130, 246, 0.12);
      color: var(--info);
      border-radius: var(--radius-sm);
      font-size: var(--text-xs);
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }

    .indicator {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      flex-shrink: 0;
    }

    .health-bar {
      width: 50px;
      height: 4px;
      background: var(--bg-muted);
      border-radius: var(--radius-full);
      overflow: hidden;
    }

    .health-bar-fill {
      height: 100%;
      border-radius: var(--radius-full);
      transition: width 0.3s var(--ease-out);
    }

    .health-score {
      font-weight: 600;
      font-size: var(--text-base);
      min-width: 28px;
      text-align: right;
    }

    /* 加载和空状态 */
    resource-metrics-table[hidden] { display: none; }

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

    .form-group {
      margin-bottom: var(--space-lg);
    }

    .instance-form {
      display: grid;
      gap: var(--space-md);
      --app-form-field-label-width: 160px;
    }

    .form-row {
      display: contents;
    }

    .instance-form app-form-field {
      margin-bottom: 0;
    }

    .form-label {
      display: block;
      font-size: var(--text-base);
      font-weight: 500;
      color: var(--text);
      margin-bottom: var(--space-sm);
    }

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

    .form-value {
      padding: var(--space-md) var(--space-md);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      font-size: var(--text-base);
      color: var(--muted);
      background: var(--bg-app);
    }

    .form-input:focus,
    .form-select:focus,
    .form-textarea:focus {
      outline: none;
      border-color: var(--accent);
      box-shadow: 0 0 0 3px var(--accent-subtle);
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

    .form-textarea {
      resize: none;
      min-height: 80px;
    }

    .form-hint {
      font-size: var(--text-sm);
      color: var(--muted);
      margin-top: var(--space-xs);
    }

    .dialog-footer {
      display: flex;
      justify-content: flex-end;
      gap: var(--space-md);
      padding: var(--space-lg) var(--space-xl);
      border-top: 1px solid var(--border);
    }

    .test-result svg {
      width: 14px;
      height: 14px;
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

    /* Confirm Dialog */
    .confirm-dialog .dialog {
      max-width: 400px;
    }

    .confirm-body {
      padding: var(--space-xl) var(--space-xl);
      text-align: center;
    }

    .confirm-icon {
      width: 48px;
      height: 48px;
      margin: 0 auto var(--space-md);
      opacity: 1;
      color: var(--warn);
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .confirm-icon svg {
      width: 32px;
      height: 32px;
    }

    .confirm-title {
      font-size: var(--text-lg);
      font-weight: 600;
      color: var(--text-strong);
      margin-bottom: var(--space-sm);
    }

    .confirm-text {
      font-size: var(--text-md);
      color: var(--muted);
      overflow-wrap: anywhere;
    }
  `];

  @state() private searchResultCount: number | null = null;
  @state() private instances: DatabaseInstance[] = [];
  @state() private loading = true;
  @state() private refreshing = false;
  @state() private error: string | null = null;
  @state() private filter = monitoringFilter(restoredListState('instance')?.state.filter);
  @state() private searchQuery = restoredListState('instance')?.state.search ?? "";
  @state() private sortKey: string = "";
  @state() private sortDir: "asc" | "desc" = "asc";

  @state() private showTestDialog = false;
  @state() private testingInstance: DatabaseInstance | null = null;
  @state() private testPassword = "";
  @state() private listTestStatus: "idle" | "testing" | "success" | "error" = "idle";
  @state() private listTestMessage = "";
  @state() private showEditDialog = false;
  @state() private showDeleteDialog = false;
  @state() private isDeleting = false;
  @state() private deleteError = "";
  @state() private showAddDialog = false;
  @state() private editingInstance: DatabaseInstance | null = null;
  @state() private deletingInstance: DatabaseInstance | null = null;
  @state() private formData: InstanceFormData = {
    name: "",
    environment: "development",
    db_type: "",
    host: "",
    port: 0,
    username: "",
    password: "",
    database_name: "",
    description: "",
  };
  @state() private testStatus: "idle" | "testing" | "success" | "error" = "idle";
  @state() private testMessage = "";
  @state() private isSubmitting = false;
  @state() private formErrors: Partial<Record<keyof InstanceFormData, string>> = {};
  @state() private saveError = "";
  @state() private instanceHosts: InstanceHostMapping[] | null = [];
  @state() private hostRelationLoading = false;
  @state() private hostRelationError: string | null = null;
  @state() private pendingCreatedInstanceId: number | null = null;
  private hostRelationRequestVersion = 0;
  private readonly handlePermissionsLoaded = (event: Event) => {
    this.instancesRequest++;
    this.instances = [];
    this.metricsLoading = false;
    this.searchResultCount = null;
    this.refreshing = false;
    if (this.editingInstance || this.testingInstance || this.deletingInstance) this._resetDialogs();
    if (event.type === 'slide-permissions-loaded' && hasListPermission('instance:view')) {
      void this.loadInstances();
    } else {
      this.loading = false;
      this.error = '无法读取数据库实例清单，请确认登录和查看权限';
    }
  };

  private get canViewHostRelations(): boolean {
    return hasStoredPermission("servers:view");
  }

  private get canCreateInstance(): boolean {
    return hasStoredPermission('instance:create', true);
  }

  private get canEditInstance(): boolean {
    return hasStoredPermission('instance:update', true);
  }

  private get canManageHostRelations(): boolean {
    return hasStoredPermission("instance:manage")
      && this.canViewHostRelations
      && hasStoredPermission("servers:manage");
  }

  private ageTimer?: ReturnType<typeof setInterval>;
  override connectedCallback(): void {
    super.connectedCallback();
    this.ageTimer = setInterval(() => this.requestUpdate(), 30_000);
    window.addEventListener("slide-permissions-loaded", this.handlePermissionsLoaded);
    window.addEventListener("slide-session-expired", this.handlePermissionsLoaded);
  }

  override disconnectedCallback(): void {
    this.instancesRequest++;
    clearInterval(this.ageTimer);
    window.removeEventListener("slide-permissions-loaded", this.handlePermissionsLoaded);
    window.removeEventListener("slide-session-expired", this.handlePermissionsLoaded);
    super.disconnectedCallback();
  }

  @state() private editorTab = 'basic';
  private editorReturnId: number | null = null;
  @state() private connectionPending = false;
  private readonly monitoringReconnectPending = new Set<number>();
  @state() private metricRefreshVersion = 0;
  @state() private metricsLoading = false;
  private openColumnSettings() {
    this.renderRoot.querySelector<ResourceMetricsTable>('resource-metrics-table')?.openColumnSettings();
  }

  override firstUpdated() {
    this.loadInstances();
  }

  private instancesRequest = 0;

  private async loadInstances(refresh = false) {
    const request = ++this.instancesRequest;
    this.loading = true;
    this.refreshing = refresh;
    this.error = "";
    let failure = '数据库实例清单读取失败';
    try {
      const res = await authFetch("/api/database/instances", { signal: AbortSignal.timeout(15000) });
      if (request !== this.instancesRequest) return;
      if (!res.ok) {
        if ([401, 403].includes(res.status)) failure = '无法读取数据库实例清单，请确认登录和查看权限';
        throw new Error();
      }
      const instances = await res.json();
      if (!Array.isArray(instances)) throw new Error();
      if (request !== this.instancesRequest) return;
      this.instances = instances;
      const capabilities = await authFetch('/api/monitoring/hertzbeat/capabilities', { signal: AbortSignal.timeout(5000) })
        .then(response => response.ok ? response.json() : null).catch(() => null);
      if (request !== this.instancesRequest) return;
      this.managedPostgres = capabilities?.managedPostgres === true;
      this.managedMysql84 = capabilities?.managedMysql84 === true;
      const pairs = await Promise.all(this.instances.filter(row => this.managedPostgres && row.db_type === 'postgresql'
        || this.managedMysql84 && row.db_type === 'mysql').map(async row => {
        const state = await authFetch(managedMonitorPath(row.id), { signal: AbortSignal.timeout(5000) })
          .then(response => response.ok ? response.json() as Promise<ManagedMonitor> : null).catch(() => null);
        return [row.id, state] as const;
      }));
      if (request !== this.instancesRequest) return;
      this.managedMonitors = Object.fromEntries(pairs.filter((pair): pair is readonly [number, ManagedMonitor] => pair[1] !== null));
      this.loading = false;
      this.metricRefreshVersion++;
      const url = new URL(window.location.href), editId = Number(url.searchParams.get('edit'));
      const edit = this.instances.find(i => i.id === editId);
      if (url.searchParams.has('edit') && !this.showEditDialog) {
        url.searchParams.delete('edit');
        window.history.replaceState(window.history.state, '', url);
        if (edit && this.canEditInstance) {
          this._editInstance(edit);
          this.editorTab = 'collection';
        }
      }
    } catch {
      if (request !== this.instancesRequest) return;
      this.instances = [];
      this.error = failure;
      this.loading = false;
      this.refreshing = false;
      return;
    }
    this.refreshing = false;
  }

  private async refreshInstances() {
    await this.loadInstances(true);
  }

  async refreshReadData() { await this.loadInstances(); }

  private get filteredInstances(): DatabaseInstance[] {
    const filtered = this.instances;
    if (!this.sortKey) return filtered;
    return [...filtered].sort((a: any, b: any) => {
      const resolveVal = (inst: any, key: string) => {
        if (key === 'addr') return `${inst.host}:${inst.port}`;
        return inst[key] ?? '';
      };
      const va = resolveVal(a, this.sortKey);
      const vb = resolveVal(b, this.sortKey);
      const cmp = typeof va === 'string' ? va.localeCompare(String(vb)) : (va as number) - (vb as number);
      return this.sortDir === 'desc' ? -cmp : cmp;
    });
  }

  private _toggleSort(key: string) {
    if (this.sortKey === key) {
      this.sortDir = this.sortDir === 'asc' ? 'desc' : 'asc';
    } else {
      this.sortKey = key;
      this.sortDir = 'asc';
    }
  }

  private _sortArrow(key: string) {
    if (this.sortKey !== key) return html`<span class="sort-arrow">▾</span>`;
    return html`<span class="sort-arrow active">${this.sortDir === 'asc' ? '▴' : '▾'}</span>`;
  }

  private get activeFilterCount(): number {
    return [this.searchQuery.trim(), this.filter]
      .filter((value) => Boolean(value) && value !== "all").length;
  }

  private resetFilters() {
    this.searchQuery = "";
    this.filter = "all";
    void this.updateComplete.then(() => this.renderRoot.querySelector<HTMLInputElement>('.search-input')?.focus());
  }

  override render() {
    if (this.showAddDialog || this.showEditDialog) return this._renderFormDialog(this.showEditDialog ? '编辑数据库实例' : '添加数据库实例', this.showEditDialog);
    const listReady = !this.loading && !this.error;
    const showCount = listReady && !this.metricsLoading;
    const filtered = this.filteredInstances;

    return html`
      <div class="page">
        <header class="resource-page-header"><h1>数据库实例</h1></header>
        <!-- 实例列表卡片 -->
        <app-card .compact=${true}>
          <div class="toolbar resource-toolbar">
            <div class="search-box">
              <span class="search-icon"><span style="width:14px;height:14px;display:flex;">${icons['search']}</span></span>
              <input
                class="search-input"
                type="search"
                aria-label="搜索数据库实例"
                aria-describedby="instance-search-help"
                placeholder="搜索数据库实例"
                name="search-instances"
                autocomplete="off"
                .value=${this.searchQuery}
                @input=${(e: any) => (this.searchQuery = e.target.value)}
              />
            </div>

            <select class="form-select filter-select" aria-label="监控状态筛选" .value=${monitoringFilter(this.filter, this.slideMonitoring)} @change=${(e: Event) => (this.filter = monitoringFilter((e.target as HTMLSelectElement).value))}>
              ${monitoringOptions(this.slideMonitoring).map(([key, label]) => html`<option value=${key}>${label}</option>`)}
            </select>
            <div class="toolbar-actions">
              <button class="btn resource-action" type="button" aria-haspopup="dialog" @click=${this.openColumnSettings} .disabled=${!listReady || filtered.length === 0}>列设置</button>
              ${this.activeFilterCount > 0
                ? html`<button class="btn-ghost resource-filter-reset" @click=${this.resetFilters}>重置筛选</button>`
                : nothing}
              <button aria-busy=${String(this.loading || this.refreshing || this.metricsLoading)} class="btn btn-refresh resource-action resource-action--refresh" type="button" .disabled=${this.loading || this.refreshing || this.metricsLoading} @click=${this.refreshInstances}>
                 刷新
              </button>
              <button class="btn-primary resource-action resource-action--add" type="button" .disabled=${!this.canCreateInstance} title=${this.canCreateInstance ? '添加实例' : '需要实例创建权限'} @click=${() => this.canCreateInstance && this._addInstance()}>
                ${icons['plus']} 添加实例
              </button>
            </div>
          </div>

          <div class="resource-toolbar-meta" aria-live="polite">
            ${showCount && (this.searchResultCount !== null || !filtered.length) ? html`<span class="resource-result-count">共 ${filtered.length ? this.searchResultCount : 0} 个数据库实例</span>` : nothing}
            <span id="instance-search-help">支持名称、主机、类型、版本、状态；空格组合搜索</span>
            ${this.activeFilterCount > 0
              ? html`<span class="resource-filter-state">已启用 ${this.activeFilterCount} 项筛选</span>`
              : nothing}
          </div>

          ${this.loading ? html`<div class="loading" role="status">正在读取数据库实例清单…</div>` :
            this.error ? html`<div class="loading" role="alert">${this.error} <button class="btn btn-refresh" @click=${this.refreshInstances}>重试读取清单</button></div>` : nothing}
          <resource-metrics-table resourceType="instance" .slideMonitoring=${this.slideMonitoring} .statusFilter=${monitoringFilter(this.filter, this.slideMonitoring)} ?hidden=${!listReady} @resource-results-changed=${(e: CustomEvent<number>) => { this.searchResultCount = e.detail; }} .refreshVersion=${this.metricRefreshVersion} @resource-metrics-loading=${(e: CustomEvent<boolean>) => { this.metricsLoading = e.detail; }} .search=${this.searchQuery}
            .columns=${[{ key: 'name', label: '实例' }, { key: 'address', label: '地址' }, { key: 'version', label: '版本' }, { key: 'actions', label: '操作', width: '15rem' }]}
            .entries=${filtered.map(inst => ({ id: inst.id, type: inst.db_type, version: inst.db_version,
              searchValues: [inst.name, inst.host],
              name: html`<span class="resource-name"><button class="btn-ghost" title=${inst.name} @click=${() => this._viewDetail(inst)}>${inst.name}</button><span class="full-value" aria-hidden="true">${inst.name}</span></span>`,
              address: `${inst.host}:${inst.port}`,
              actions: html`<div class="actions instance-actions">
                <button type="button" class="btn-sm" data-resource-detail-id=${inst.id} @click=${() => this._viewDetail(inst)}>详情</button>
                ${this.managedMonitors[inst.id]?.state === 'creating' ? html`<button type="button" class="btn-sm" ?disabled=${!hasListPermission("instance:update")} @click=${() => this.reconcileMonitor(inst)}>核对监控</button>` : nothing}
                <button type="button" class="btn-sm" title=${hasListPermission("instance:update") ? "编辑实例" : "需要实例修改权限"} .disabled=${!hasListPermission("instance:update") || Boolean(this.managedMonitors[inst.id] && this.managedMonitors[inst.id].state !== "active")} data-resource-edit-id=${inst.id} @click=${() => this._editInstance(inst)}>编辑</button>
                ${!this.slideMonitoring || this.managedMonitors[inst.id] || this.managedPostgres && inst.db_type === "postgresql" ? nothing : html`<button type="button" class="btn-sm" @click=${() => this._testConnection(inst)} .disabled=${!hasListPermission("instance:manage") || this.listTestStatus === "testing"} title=${hasListPermission("instance:manage") ? "输入密码进行连接测试" : "需要实例管理权限"}>测试</button>`}
                ${this.managedMonitors[inst.id]?.state === 'retired' ? html`<span>${this.managedMonitors[inst.id]?.unsupportedVersion ? '版本不符，已停止采集' : '已退役'}</span>` :
                  this.managedMonitors[inst.id] ? html`<button type="button" class="btn-sm danger" ?disabled=${!hasListPermission("instance:delete") || this.managedMonitors[inst.id].state === 'creating'} @click=${() => this._deleteInstance(inst)}>${this.managedMonitors[inst.id].state === 'retiring' ? '核对退役' : '退役'}</button>` :
                  html`<button type="button" class="btn-sm danger" title=${hasListPermission("instance:delete") ? "删除实例" : "需要实例删除权限"} .disabled=${!hasListPermission("instance:delete")} @click=${() => this._deleteInstance(inst)}>删除</button>`}
              </div>`
            }))}
            @resource-metric-open=${(e: CustomEvent<{ id: number }>) => { const inst = this.instances.find(i => i.id === e.detail.id); if (inst) this._viewDetail(inst); }}
          ></resource-metrics-table>
        </app-card>
      </div>

      ${this._renderAddDialog()}
      ${this._renderEditDialog()}
      ${this._renderDeleteDialog()}
      ${this._renderTestDialog()}
    `;
  }

  private _getHealthColor(score: number): string {
    if (score >= 80) return "var(--ok)";
    if (score >= 60) return "var(--warn)";
    return "var(--danger)";
  }

  private _viewDetail(inst: DatabaseInstance) {
    captureListReturn(this, 'instance', inst.id, { search: this.searchQuery, filter: this.filter });
    window.dispatchEvent(new CustomEvent("slide-navigate", {
      detail: { tab: "instance-detail", id: inst.id }
    }));
  }

  private _addInstance() {
    this.monitorInterval = 30;
    this.investigationUsername = '';
    this.investigationPassword = '';
    this.connectionPending = true;
    this.hostRelationRequestVersion += 1;
    this.formData = {
      name: "",
      environment: "development",
      db_type: "mysql",
      host: "",
      port: 3306,
      username: "",
      password: "",
      database_name: "",
      description: "",
    };
    this.testStatus = "idle";
    this.testMessage = "";
    this.formErrors = {};
    this.saveError = "";
    this.instanceHosts = [];
    this.hostRelationLoading = false;
    this.hostRelationError = null;
    this.pendingCreatedInstanceId = null;
    this.editorTab = 'basic'; this.editorReturnId = null;
    this.showAddDialog = true;
    void this.focusEditorHeading();
  }

  private _editInstance(inst: DatabaseInstance) {
    this.monitorInterval = this.managedMonitors[inst.id]?.interval ?? 30;
    this.investigationUsername = '';
    this.investigationPassword = '';
    this.connectionPending = false;
    this.hostRelationRequestVersion += 1;
    this.editingInstance = inst;
    this.editorTab = 'basic'; this.editorReturnId = inst.id;
    this.formData = {
      name: inst.name,
      environment: inst.environment || "development",
      db_type: inst.db_type,
      host: inst.host,
      port: inst.port,
      username: inst.username || "",
      password: "",
      database_name: inst.database_name || "",
      description: inst.description || "",
    };
    this.testStatus = "idle";
    this.testMessage = "";
    this.formErrors = {};
    this.saveError = "";
    this.instanceHosts = this.canViewHostRelations ? null : [];
    this.hostRelationLoading = this.canViewHostRelations;
    this.hostRelationError = null;
    this.pendingCreatedInstanceId = null;
    this.showEditDialog = true;
    void this.focusEditorHeading();
    if (this.canViewHostRelations) void this._loadInstanceHosts(inst.id);
  }

  private async focusEditorHeading() {
    await this.updateComplete;
    this.renderRoot.querySelector<HTMLElement>('.resource-editor h1')?.focus();
  }

  private async _loadInstanceHosts(instanceId: number) {
    if (!this.canViewHostRelations) return;
    const version = ++this.hostRelationRequestVersion;
    this.instanceHosts = null;
    this.hostRelationLoading = true;
    this.hostRelationError = null;
    try {
      const response = await authFetch(`/api/database/instances/${instanceId}/hosts`);
      if (!response.ok) {
        throw new Error(response.status === 401 || response.status === 403
          ? "没有权限加载主机关联关系"
          : "主机关联关系加载失败");
      }
      const data = await response.json() as InstanceHostsResponse;
      if (version !== this.hostRelationRequestVersion) return;
      this.instanceHosts = data.hosts.map((host) => host.notes == null
        ? { serverId: host.serverId, role: host.role }
        : { serverId: host.serverId, role: host.role, notes: host.notes });
    } catch (error) {
      if (version !== this.hostRelationRequestVersion) return;
      this.instanceHosts = null;
      this.hostRelationError = error instanceof Error ? error.message : "主机关联关系加载失败";
    } finally {
      if (version === this.hostRelationRequestVersion) this.hostRelationLoading = false;
    }
  }

  private _handleInstanceHostChange(event: CustomEvent<{ hosts: InstanceHostMapping[] }>) {
    if (!this.canManageHostRelations) return;
    this.instanceHosts = event.detail.hosts;
    this.hostRelationError = null;
  }

  private _reloadInstanceHosts() {
    if (this.canViewHostRelations && this.editingInstance) void this._loadInstanceHosts(this.editingInstance.id);
  }

  private async _testConnection(inst: DatabaseInstance) {
    if (!this.slideMonitoring) return;
    this.testingInstance = inst;
    this.testPassword = "";
    this.showTestDialog = true;

    // A stored health result is not a new connection test.
    this.listTestStatus = "idle";
    this.listTestMessage = "";
  }

  private async _handleListTestConnection() {
    if (!this.slideMonitoring) return;
    if (!this.testingInstance || this.listTestStatus === "testing") return;

    const validationError = validateTestConnectionForm({
      host: this.testingInstance.host,
      username: this.testingInstance.username ?? "",
      password: this.testPassword,
    });
    if (validationError) {
      this.listTestStatus = "error";
      this.listTestMessage = validationError;
      showToast(validationError, "warning");
      return;
    }

    this.listTestStatus = "testing";
    this.listTestMessage = "";

    try {
      const res = await authFetch(`/api/database/instances/${this.testingInstance.id}/test-connection`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ password: this.testPassword }),
      });
      const result = await res.json();
      this.listTestStatus = res.ok && result.success ? "success" : "error";
      this.listTestMessage = normalizeConnectionTestMessage(result.message || result.error);
    } catch (err: any) {
      this.listTestStatus = "error";
      this.listTestMessage = normalizeConnectionTestMessage(err?.message);
    }
  }

  private _deleteInstance(inst: DatabaseInstance) {
    if (this.isDeleting) return;
    this.deleteError = "";
    this.deletingInstance = inst;
    this.showDeleteDialog = true;
  }

  private _resetDialogs() {
    this.formData = { ...this.formData, password: '' };
    this.investigationUsername = '';
    this.investigationPassword = '';
    this.testPassword = '';
    this.hostRelationRequestVersion += 1;
    this.showAddDialog = false;
    this.showEditDialog = false;
    this.showDeleteDialog = false;
    this.showTestDialog = false;
    this.listTestStatus = "idle";
    this.editingInstance = null;
    this.deletingInstance = null;
    this.testingInstance = null;
    this.testStatus = "idle";
    this.testMessage = "";
    this.formErrors = {};
    this.saveError = "";
    this.instanceHosts = [];
    this.hostRelationLoading = false;
    this.hostRelationError = null;
    this.pendingCreatedInstanceId = null;
  }

  private _confirmEditorLeave<T>(action: () => T): T | undefined {
    const section = this.renderRoot.querySelector<import('../components/resource-collection-section.js').ResourceCollectionSection>('resource-collection-section');
    let proceeded = false;
    let result: T | undefined;
    const proceed = () => { proceeded = true; result = action(); };
    if (section) section.confirmDiscard(proceed); else proceed();
    // A clean collection editor runs the action immediately. Reveal its panel
    // only when an actual unsaved collection draft needs confirmation.
    if (!proceeded) this.editorTab = 'collection';
    return result;
  }
  private _closeDialogs() {
    if (this.isSubmitting || this.isDeleting || this.listTestStatus === "testing") return;
    this._confirmEditorLeave(() => this._finishCloseDialogs());
  }
  private _finishCloseDialogs() {
    const abandonedCreatedInstance = this.pendingCreatedInstanceId !== null;
    const wasEditor = this.showEditDialog || this.showAddDialog;
    const focusId = this.editorReturnId;
    this._resetDialogs();
    if (wasEditor) void this.restoreEditorFocus(focusId);
    if (abandonedCreatedInstance) {
      showToast("实例已创建但主机关联未保存", "warning");
      void this.loadInstances();
    }
  }
  private async restoreEditorFocus(id: number | null) {
    await this.updateComplete;
    if (id === null) { this.renderRoot.querySelector<HTMLButtonElement>('.resource-action--add')?.focus(); return; }
    const table = this.renderRoot.querySelector<ResourceMetricsTable>('resource-metrics-table');
    await table?.updateComplete;
    const data = table?.renderRoot.querySelector<LitElement>('app-data-table');
    await data?.updateComplete;
    await table?.focusEditAction(id);
  }

  private async _handleSubmit(isEdit: boolean, configureCollection = false, collectionConfirmed = false) {
    if (this.isSubmitting) return;
    if (this.usesManagedEditor) return this.saveManagedInstance(isEdit);

    this.formErrors = this.validateForm();
    this.saveError = "";
    const firstError = Object.keys(this.formErrors).find(field => this.formErrors[field as keyof InstanceFormData]);
    if (firstError) {
      this.editorTab = 'basic';
      await this.updateComplete;
      const control = this.renderRoot.querySelector<HTMLInputElement>(`[name="${firstError}"]`);
      await control?.closest<LitElement>('app-form-field')?.updateComplete;
      control?.focus();
      return;
    }
    if (!collectionConfirmed) {
      await this._confirmEditorLeave(() => this._handleSubmit(isEdit, configureCollection, true));
      return;
    }

    const canManageHostRelations = this.canManageHostRelations;
    if (canManageHostRelations && (this.hostRelationLoading || this.instanceHosts === null)) {
      showToast("请先成功加载主机关联关系", "warning");
      return;
    }

    const formData = { ...this.formData };
    const original = this.editingInstance;
    const needsConnection = !original?.db_version || !!formData.password.trim()
      || original.host !== formData.host || original.port !== formData.port || original.username !== formData.username
      || original.db_type !== formData.db_type || (original.database_name || '') !== formData.database_name;
    const instanceHosts = (this.instanceHosts ?? []).map((host) => ({ ...host }));
    const editingInstanceId = this.editingInstance?.id ?? null;
    const pendingCreatedInstanceId = this.pendingCreatedInstanceId;

    this.isSubmitting = true;

    try {
      let instanceId: number;
      if (isEdit) {
        if (editingInstanceId === null) throw new Error("编辑实例不存在");
        instanceId = editingInstanceId;
        const response = await authFetch(`/api/database/instances/${instanceId}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(formData),
        });
        if (!response.ok) {
          const error = await response.json().catch(() => ({}));
          throw new Error(normalizeDatabaseTargetPolicyMessage(error.error) || error.error || "实例保存失败");
        }
      } else if (pendingCreatedInstanceId !== null) {
        instanceId = pendingCreatedInstanceId;
      } else {
        const response = await authFetch("/api/database/instances", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(formData),
        });
        if (!response.ok) {
          const error = await response.json().catch(() => ({}));
          throw new Error(normalizeDatabaseTargetPolicyMessage(error.error) || error.error || "实例创建失败");
        }
        const created = await response.json() as { id: number };
        if (!Number.isInteger(created.id) || created.id <= 0) throw new Error("实例创建响应缺少有效 ID");
        instanceId = created.id;
        if (canManageHostRelations) this.pendingCreatedInstanceId = created.id;
      }

      if (canManageHostRelations) {
        const relationRequest: ReplaceInstanceHostsRequest = { hosts: instanceHosts };
        const relationResponse = await authFetch(`/api/database/instances/${instanceId}/hosts`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(relationRequest),
        });
        if (!relationResponse.ok) {
          const error = await relationResponse.json().catch(() => ({}));
          throw new Error(error.error || "主机关联关系保存失败");
        }
        await relationResponse.json() as ReplaceInstanceHostsResponse;
      }

      let connectionIssue = '';
      if (configureCollection && (needsConnection || this.monitoringReconnectPending.has(instanceId))) {
        this.monitoringReconnectPending.add(instanceId);
        const status = hasListPermission('instance:manage')
          ? await authFetch(`/api/database/instances/${instanceId}/reload`, { method: 'POST' })
            .then(response => response.ok ? 200 : response.status, () => 0)
          : 403;
        if (status === 200) this.monitoringReconnectPending.delete(instanceId);
        else connectionIssue = status === 401 || status === 403
          ? '连接信息已保存，当前权限无法建立监控连接'
          : '连接信息已保存，但监控连接未确认，请核对连接信息后重试';
      }
      if (!configureCollection) this._resetDialogs();
      await this.loadInstances();
      showToast('连接信息已保存；采集配置需单独检查并发布', 'success');
      if (configureCollection) {
        const saved = this.error ? undefined : this.instances.find(i => i.id === instanceId);
        if (!saved) {
          if (!isEdit) this.pendingCreatedInstanceId = instanceId;
          this.editorTab = 'basic';
          this.saveError = '连接信息已保存，但未能读取更新后的实例，请重试';
          return;
        }
        if (!isEdit) this._resetDialogs();
        this._editInstance(saved);
        if (connectionIssue) {
          this.saveError = connectionIssue;
          return;
        }
        this.editorTab = 'collection'; await this.updateComplete;
        this.renderRoot.querySelector<import('../components/resource-collection-section.js').ResourceCollectionSection>('resource-collection-section')?.openEditor();
      }
    } catch (err: any) {
      this.editorTab = 'basic';
      this.saveError = `保存失败：${err instanceof Error ? err.message : '请稍后重试'}`;
      showToast(this.saveError, "error");
    } finally {
      this.isSubmitting = false;
    }
  }

  private async _handleDelete() {
    if (!this.deletingInstance || this.isDeleting) return;
    const instance = this.deletingInstance;
    const managed = this.managedMonitors[instance.id];
    this.isDeleting = true;
    this.deleteError = "";

    try {
      const res = await authFetch(
        managed ? managedMonitorPath(instance.id) + "/retire" : `/api/database/instances/${instance.id}`,
        {
          method: managed ? "POST" : "DELETE",
        }
      );

      if (!res.ok) {
        const error = await res.json();
        throw new Error(error.error || "删除失败");
      }

      const result = managed ? await res.json() as ManagedMonitor : null;
      this._finishCloseDialogs();
      await this.loadInstances();
      showToast(result ? result.state === 'retired' ? '监控已退役' : '退役结果待确认' : '实例删除成功',
        result?.state === 'retiring' ? 'warning' : 'success');
      await this.updateComplete;
      this.renderRoot.querySelector<HTMLInputElement>('.search-input')?.focus();
    } catch (err: unknown) {
      this.deleteError = `删除失败：${err instanceof Error ? err.message : '请稍后重试'}。请刷新列表核对后再重试。`;
      showToast(this.deleteError, "error");
    } finally {
      this.isDeleting = false;
    }
  }

  private async _handleTestConnection() {
    if (this.usesManagedEditor && !this.editingInstance) {
      this.testStatus = 'testing';
      try {
        const res = await authFetch(this.managedCreatePath + '/detect', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(this.managedPayload()),
        });
        this.testStatus = res.ok && (await res.json()).detected === true ? 'success' : 'error';
        this.testMessage = this.testStatus === 'success' ? '试采成功' : '试采失败，请核对数据库地址、名称和监控账号';
      } catch {
        this.testStatus = 'error';
        this.testMessage = '暂时无法完成试采';
      }
      return;
    }
    if (!this.slideMonitoring) return;
    const validationError = validateTestConnectionForm(this.formData);
    if (validationError) {
      this.testStatus = "error";
      this.testMessage = validationError;
      showToast(validationError, "warning");
      return;
    }

    this.testStatus = "testing";
    this.testMessage = "";

    try {
            const res = await authFetch("/api/database/instances/test-connection", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(buildTestConnectionPayload(this.formData)),
      });
      const result = await res.json();

      this.testStatus = result.success ? "success" : "error";
      this.testMessage = normalizeConnectionTestMessage(result.message || result.error);
    } catch (err: any) {
      this.testStatus = "error";
      this.testMessage = normalizeConnectionTestMessage(err?.message);
    }
  }

  private validateForm(): Partial<Record<keyof InstanceFormData, string>> {
    const errors: Partial<Record<keyof InstanceFormData, string>> = {};
    if (!this.formData.name.trim()) errors.name = '请输入实例名称';
    if (!Number.isInteger(this.formData.port) || this.formData.port < 1 || this.formData.port > 65535) errors.port = '请输入 1～65535 之间的整数端口';
    if (!this.formData.host.trim()) errors.host = '请输入主机地址';
    if (!this.formData.username.trim()) errors.username = '请输入用户名';
    return errors;
  }

  private _updateForm(field: keyof InstanceFormData, value: string | number) {
    this.connectionPending = true;
    this.formData = { ...this.formData, [field]: value };
    if (this.formErrors[field]) this.formErrors = { ...this.formErrors, [field]: this.validateForm()[field] };
    this.saveError = "";
  }

  private _renderAddDialog() {
    if (!this.showAddDialog) return html``;
    return this._renderFormDialog("添加数据库实例", false);
  }

  private _renderEditDialog() {
    if (!this.showEditDialog) return html``;
    return this._renderFormDialog("编辑数据库实例", true);
  }

  private _renderFormDialog(title: string, isEdit: boolean) {
    const baseFieldsLocked = this.pendingCreatedInstanceId !== null || this.isSubmitting;
    const managed = this.usesManagedEditor;
    const identityLocked = baseFieldsLocked || isEdit && (managed || this.managedPostgres && this.formData.db_type === 'postgresql');
    const canViewHostRelations = this.canViewHostRelations;
    const canManageHostRelations = this.canManageHostRelations;
    const relationUnavailable = canManageHostRelations
      && (this.hostRelationLoading || this.instanceHosts === null);
    const { name, db_type, host, port } = this.formData;
    const address = host.trim() && (port ? `${host.trim()}:${port}` : host.trim());
    const identity = [name.trim(), db_type, address].filter(Boolean).join(' · ');
    return html`
      <section aria-label="资源编辑" class="resource-editor" aria-busy=${String(this.isSubmitting)}>
        <style>
          .resource-editor{max-width:1360px;margin:auto}.resource-editor [hidden]{display:none!important}
          .resource-editor h1{font-size:26px;color:var(--text-strong);margin:var(--space-lg) 0 var(--space-sm)}
          .resource-editor .editor-head{display:flex;justify-content:space-between;gap:var(--space-lg);align-items:center;margin-bottom:var(--space-xl)}
          .resource-editor .editor-head p{overflow-wrap:anywhere;margin:0;color:var(--muted);font-size:12px}
          .resource-editor .editor-tabs{display:flex;gap:28px;border-bottom:1px solid var(--border);margin-bottom:var(--space-xl)}
          .resource-editor .editor-tabs button{background:none;border:0;border-bottom:2px solid transparent;color:var(--muted);padding:0 0 13px;font:inherit;cursor:pointer}
          .resource-editor .editor-tabs button[aria-selected=true]{color:var(--accent-text);border-color:var(--accent);font-weight:600}
          .resource-editor .basic-actions{display:flex;justify-content:flex-end;flex-wrap:wrap;gap:var(--space-sm);margin-top:var(--space-lg)}
          @media(max-width:700px){.resource-editor .editor-head{align-items:flex-start;flex-direction:column}}
        </style>
        <button class="btn btn-ghost" .disabled=${this.isSubmitting} @click=${this._closeDialogs}>返回资源列表</button>
        <div class="editor-head"><div><h1 tabindex="-1">${title}</h1>${identity ? html`<p>${identity}</p>` : nothing}</div>
          ${this.editingInstance ? html`<button class="btn btn-ghost" .disabled=${this.isSubmitting} @click=${() => this._confirmEditorLeave(() => this._viewDetail(this.editingInstance!))}>查看资源详情 ↗</button>` : nothing}</div>
        ${this.slideMonitoring ? html`<div class="editor-tabs" role="tablist" aria-label="资源编辑页签">
          ${['basic', 'collection'].map((tab, index) => html`<button id=${`resource-edit-tab-${tab}`} role="tab" aria-selected=${this.editorTab === tab} aria-controls=${`resource-edit-panel-${tab}`} tabindex=${this.editorTab === tab ? 0 : -1} @keydown=${(e: KeyboardEvent) => { if (['ArrowLeft','ArrowRight','Home','End'].includes(e.key)) { e.preventDefault(); const next = e.key === 'Home' ? 'basic' : e.key === 'End' ? 'collection' : index ? 'basic' : 'collection'; this.editorTab = next; void this.updateComplete.then(() => this.renderRoot.querySelector<HTMLButtonElement>(`#resource-edit-tab-${next}`)?.focus()); } }} @click=${() => { this.editorTab = tab; }}>${index ? '监控与采集' : '基本信息'}</button>`)}
        </div>` : nothing}
        <div id="resource-edit-panel-basic" role=${this.slideMonitoring ? 'tabpanel' : nothing} aria-labelledby=${this.slideMonitoring ? 'resource-edit-tab-basic' : nothing} ?hidden=${this.slideMonitoring && this.editorTab !== 'basic'}>
        <app-card><h2 slot="header">连接与识别</h2><div class="instance-form">

        <div class="form-row">
          <app-form-field .error=${this.formErrors.name ?? ""} label="实例名称" required .inline=${true}>
            <input name="name" class="form-input" type="text" .value=${this.formData.name} .disabled=${baseFieldsLocked} @input=${(e: any) => this._updateForm("name", e.target.value)} placeholder="如：生产主库" />
          </app-form-field>
          <app-form-field label="环境" .inline=${true}>
            <select class="form-select" .value=${this.formData.environment} .disabled=${baseFieldsLocked} @change=${(e: any) => this._updateForm("environment", e.target.value)}>
              <option value="development">开发环境</option>
              <option value="testing">测试环境</option>
              <option value="staging">预发布环境</option>
              <option value="production">生产环境</option>
            </select>
          </app-form-field>
        </div>

        <div class="form-row">
          <app-form-field label="数据库类型" .inline=${true}>
            <select class="form-select" aria-label="数据库类型" .value=${this.formData.db_type} .disabled=${identityLocked} @change=${(e: any) => {
              this._updateForm("db_type", e.target.value);
              const ports: Record<string, number> = { mysql: 3306, postgresql: 5432, oracle: 1521, dameng: 5236 };
              this._updateForm("port", ports[e.target.value] || 3306);
            }}>
              <option value="mysql">MySQL</option>
              <option value="postgresql">PostgreSQL</option>
              <option value="oracle">Oracle</option>
              <option value="dameng">达梦</option>
            </select>
          </app-form-field>
          <app-form-field .error=${this.formErrors.port ?? ""} label="端口" .inline=${true}>
            <input name="port" aria-label="端口" class="form-input" type="number" .value=${this.formData.port} .disabled=${identityLocked} @input=${(e: any) => this._updateForm("port", e.target.valueAsNumber)} />
          </app-form-field>
        </div>

        <div class="form-row">
          <app-form-field .error=${this.formErrors.host ?? ""} label="主机地址" hint="请填写可路由的数据库 IP 或域名（不支持 localhost、回环或云元数据地址）" required .inline=${true}>
            <input name="host" aria-label="主机地址" class="form-input" type="text" .value=${this.formData.host} .disabled=${identityLocked} @input=${(e: any) => this._updateForm("host", e.target.value)} placeholder="如：192.168.1.100 或 db.internal.example" />
          </app-form-field>
        </div>

        ${isEdit && managed ? nothing : html`<div class="form-row">
          <app-form-field .error=${this.formErrors.username ?? ""} label=${managed ? "监控用户名" : "用户名"} required .inline=${true}>
            <input name="username" aria-label=${managed ? "监控用户名" : "用户名"} class="form-input" type="text" autocomplete="off" .value=${this.formData.username} .disabled=${baseFieldsLocked} @input=${(e: any) => this._updateForm("username", e.target.value)} />
          </app-form-field>
          <app-form-field label="${managed ? "监控密码" : "密码"}${isEdit ? ' (留空不修改)' : ''}" .required=${!isEdit} .inline=${true}>
            <input aria-label=${managed ? "监控密码" : "密码"} class="form-input" type="password" autocomplete="new-password" .value=${this.formData.password} .disabled=${baseFieldsLocked} @input=${(e: any) => this._updateForm("password", e.target.value)} placeholder=${isEdit ? "留空表示不修改" : ""} />
          </app-form-field>
        </div>`}

        <div class="form-row">
          <app-form-field label="${this.formData.db_type === 'oracle' ? 'Oracle 数据库标识 (SID/Service Name)' : '数据库名'}" hint="${this.formData.db_type === 'oracle' ? '用于 Easy Connect 格式的数据库标识，支持 SID 或 Service Name' : '连接后默认使用的数据库'}" .inline=${true}>
            <input aria-label="数据库名" class="form-input" type="text" .value=${this.formData.database_name} .disabled=${identityLocked} @input=${(e: any) => this._updateForm("database_name", e.target.value)} placeholder=${this.formData.db_type === 'oracle' ? '如：ORCL 或 pdb1.subnet.vcn.oraclevcn.com' : '默认数据库名'} />
          </app-form-field>
        </div>

        <div class="form-row">
          <app-form-field label="描述" .inline=${true}>
            <textarea class="form-textarea" .value=${this.formData.description} .disabled=${baseFieldsLocked} @input=${(e: any) => this._updateForm("description", e.target.value)} placeholder="可选：添加实例描述信息"></textarea>
          </app-form-field>
        </div>

        ${managed ? html`<div class="form-row">
          <app-form-field label="采集周期（秒）" required .inline=${true}>
            <input class="form-input" aria-label="采集周期" type="number" min="30" max="3600" .value=${String(this.monitorInterval)}
              ?disabled=${this.isSubmitting} @input=${(event: Event) => this.monitorInterval = (event.target as HTMLInputElement).valueAsNumber}>
          </app-form-field>
        </div>
        ${!isEdit ? html`<details><summary>独立调查凭据（可选）</summary><div class="form-row">
          <app-form-field label="调查用户名" .inline=${true}><input class="form-input" aria-label="调查用户名"
              autocomplete="off" .value=${this.investigationUsername}
              @input=${(event: Event) => this.investigationUsername = (event.target as HTMLInputElement).value}></app-form-field>
          <app-form-field label="调查密码" .inline=${true}><input class="form-input" aria-label="调查密码"
              type="password" autocomplete="new-password" .value=${this.investigationPassword}
              @input=${(event: Event) => this.investigationPassword = (event.target as HTMLInputElement).value}></app-form-field>
        </div></details>` : nothing}` : nothing}
        ${canViewHostRelations && !managed ? html`<div class="form-row">
          <instance-host-field
            style="grid-column: 1 / -1;"
            .value=${this.instanceHosts}
            .loading=${this.hostRelationLoading}
            .error=${this.hostRelationError}
            .disabled=${this.isSubmitting || !canManageHostRelations}
            @instance-host-change=${this._handleInstanceHostChange}
            @instance-host-reload=${this._reloadInstanceHosts}
          ></instance-host-field>
        </div>` : nothing}

        ${this.testMessage ? html`<div class="test-result ${this.testStatus}">${this.testStatus === 'success' ? icons['check-circle'] : icons['x-circle']} ${this.testMessage}</div>` : ''}
        </div>
        <div slot="footer">
        ${this.saveError ? html`<p role="alert" style="color:var(--danger);overflow-wrap:anywhere">${this.saveError}。输入已保留，请修正后重试。</p>` : nothing}
        <div class="basic-actions" aria-busy=${String(this.isSubmitting)}>
          ${(!managed && !this.slideMonitoring) || (isEdit && (identityLocked || managed)) ? nothing : html`<button class="btn" @click=${this._handleTestConnection} .disabled=${this.testStatus === 'testing' || this.isSubmitting || baseFieldsLocked}>
            ${this.testStatus === 'testing' ? '测试中...' : managed ? '试采' : '测试连接'}
          </button>`}
          <button class="btn" @click=${this._closeDialogs} .disabled=${this.isSubmitting}>取消</button>
          ${this.slideMonitoring ? html`<button class="btn" .disabled=${this.isSubmitting || relationUnavailable} @click=${() => this._handleSubmit(isEdit, true)}>保存连接并配置采集</button>` : nothing}
          <button
            class="btn-primary"
            @click=${() => this._handleSubmit(isEdit)}
            .disabled=${this.isSubmitting || !managed && relationUnavailable || managed && !hasListPermission("instance:manage")}
          >${this.isSubmitting ? '保存中...' : baseFieldsLocked ? '重试关联' : isEdit ? '保存修改' : '添加实例'}</button>
        </div></div>
        </app-card></div>
        ${this.slideMonitoring ? html`<div id="resource-edit-panel-collection" role="tabpanel" aria-labelledby="resource-edit-tab-collection" ?hidden=${this.editorTab !== 'collection'}>
          <resource-collection-section mode="edit" resourceType="instance" .resourceId=${isEdit ? this.editingInstance?.id ?? 0 : this.pendingCreatedInstanceId ?? 0} .connectionPending=${this.connectionPending}></resource-collection-section>
          ${this.connectionPending ? html`<button class="btn-primary" .disabled=${this.isSubmitting || relationUnavailable} @click=${() => this._handleSubmit(isEdit, true)}>保存连接并配置采集</button>` : nothing}
        </div>` : nothing}
      </section>
    `;
  }

  private _renderDeleteDialog() {
    if (!this.showDeleteDialog || !this.deletingInstance) return html``;

    const managed = this.managedMonitors[this.deletingInstance.id];
    return html`
      <app-dialog .open=${true} .closable=${!this.isDeleting} size="sm" .title=${managed ? '确认退役实例？' : '确认删除实例？'} @app-dialog-close=${(event: Event) => {
        if (this.isDeleting) { event.preventDefault(); return; }
        this._closeDialogs();
      }}>
        <div style="text-align:center;padding:var(--space-md) 0">
          <div class="confirm-icon">${icons['triangle-alert']}</div>
          <div class="confirm-text" style="font-size:var(--text-md);color:var(--muted);margin-top:var(--space-md)">
            ${managed ? `退役将暂停「${this.deletingInstance.name}」的监控，历史告警仍可查看。` :
              `您即将删除实例「${this.deletingInstance.name}」，此操作不可恢复。`}
          </div>
        </div>
        ${this.deleteError ? html`<p role="alert">${this.deleteError}</p>` : nothing}
        <div slot="footer" aria-busy=${String(this.isDeleting)} style="justify-content:center;display:flex;gap:var(--space-md)">
          <button class="btn" .disabled=${this.isDeleting} @click=${this._closeDialogs}>取消</button>
          <button class="btn danger" .disabled=${this.isDeleting} @click=${this._handleDelete}>${this.isDeleting ? '处理中…' : managed ? '确认退役' : '确认删除'}</button>
        </div>
      </app-dialog>
    `;
  }

  private _renderTestDialog() {
    if (!this.showTestDialog || !this.testingInstance) return html``;

    const isConnected = this.listTestStatus === "success" && this.listTestMessage !== "";
    const isTesting = this.listTestStatus === "testing";
    const hasError = this.listTestStatus === "error";

    const statusColor = {
      idle: "var(--muted)",
      testing: "var(--info)",
      success: "var(--ok)",
      error: "var(--danger)",
    };

    const statusIcon = isTesting ? icons['loader']
      : hasError ? icons['x-circle']
      : this.listTestStatus === "success" ? icons['check-circle']
      : null;

    return html`
      <app-dialog .open=${true} size="sm" title="测试连接 - ${this.testingInstance.name}" @app-dialog-close=${this._closeDialogs}>
        <app-form-field .error=${this.formErrors.host ?? ""} label="主机地址">
          <div class="form-value">${this.testingInstance.host || '-'}</div>
        </app-form-field>
        <app-form-field .error=${this.formErrors.port ?? ""} label="端口">
          <div class="form-value">${this.testingInstance.port || '-'}</div>
        </app-form-field>
        <app-form-field .error=${this.formErrors.username ?? ""} label="用户名">
          <div class="form-value">${this.testingInstance.username || '-'}</div>
        </app-form-field>
        ${isConnected
          ? html`<div style="display:flex;align-items:center;gap:8px;padding:12px;background:var(--ok-subtle);border-radius:var(--radius-sm);margin-top:16px;color:var(--ok);font-size:var(--text-sm);font-weight:500;">
              ${icons['check-circle']} 连接测试成功
            </div>`
          : html`
            <app-form-field label="密码" required>
              <input class="form-input" type="password" autocomplete="new-password" .value=${this.testPassword} @input=${(e: any) => (this.testPassword = e.target.value)} placeholder="请输入数据库密码" />
            </app-form-field>
          `
        }
        ${!isConnected
          ? html`<div style="padding:12px;background:var(--bg-elevated);border-radius:var(--radius-sm);margin-top:${isConnected ? 0 : 16}px;">
              <div style="display:flex;align-items:center;justify-content:center;gap:6px;font-size:var(--text-sm);color:${statusColor[this.listTestStatus]};">
                ${statusIcon ? html`<span style="display:flex;width:14px;height:14px;">${statusIcon}</span>` : ''}
                ${isTesting ? '正在测试连接...'
                : hasError ? this.listTestMessage
                : this.listTestStatus === "success" ? this.listTestMessage
                : '输入密码后点击测试'}
              </div>
            </div>`
          : ''}
        <div slot="footer" style="display:flex;justify-content:${isConnected ? 'center' : 'space-between'};align-items:center">
          <button class="btn" @click=${this._closeDialogs}>关闭</button>
          ${isConnected ? nothing : html`<button class="btn-primary" @click=${this._handleListTestConnection} .disabled=${isTesting}>
            ${isTesting ? html`${icons['loader']} 测试中...` : html`${icons['link']} 测试连接`}
          </button>`}
        </div>
      </app-dialog>
    `;
  }
}

if (!customElements.get("instances-page")) {
  customElements.define("instances-page", InstancesPage);
}
