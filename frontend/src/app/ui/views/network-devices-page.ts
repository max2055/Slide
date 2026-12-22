import { monitoringFilter, monitoringOptions } from '../components/resource-monitoring-status.js';
import { captureListReturn, restoredListState } from '../components/resource-detail-context.js';
import { hasListPermission } from '../components/resource-list-access.js';
import { readCurrentPermissions } from '../permissions.js';
import "../components/resource-editor-shell.js";
import "../components/resource-metrics-table.js";
import type { ResourceMetricsTable } from "../components/resource-metrics-table.js";
import { LitElement, html, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { authFetch } from "../../../api/index.js";
import { icons } from "../../../icons.js";
import type { NetworkDevice, NetworkDeviceMutationResponse, NetworkDeviceSnmpCredential, NetworkDeviceSnmpV2Credential, NetworkDeviceVendor } from "../../../api/generated/public-api.js";
import { showToast } from "../components/app-toast-container.js";
import { sharedResourceToolbarCssText } from "../../styles/shared-resource-toolbar-styles.ts";
import "../components/app-badge.js";
import "../components/app-card.js";
import "../components/app-data-table.js";
import "../components/app-dialog.js";
import "../components/app-empty-state.js";
import "../components/app-form-field.js";
import "../components/app-ssh-auth-selector.js";
import "../components/hertzbeat-adopt-dialog.js";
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

type DeviceForm = {
  name: string;
  label: string;
  host: string;
  site: string;
  model: string;
  osVersion: string;
  serialNumber: string;
  snmpPort: string;
  sshPort: string;
  collectionEnabled: boolean;
  vendor: NetworkDeviceVendor;
  snmpVersion: 2 | 3;
  username: string;
  community: string;
  securityLevel: NetworkDeviceSnmpCredential["securityLevel"];
  authProtocol: "SHA" | "MD5";
  authSecret: string;
  privacyProtocol: "AES" | "DES";
  privacySecret: string;
  sshCredentialType: "password" | "key";
  sshUsername: string;
  sshCredentialValue: string;
  sshTrustMode?: string;
  hostKeyFingerprint?: string;
};

const EMPTY_FORM: DeviceForm = {
  name: "", label: "", host: "", site: "", model: "", osVersion: "", serialNumber: "",
  snmpPort: "161", sshPort: "22", collectionEnabled: true, vendor: "huawei", snmpVersion: 2, username: "", community: "", securityLevel: "authPriv",
  authProtocol: "SHA", authSecret: "", privacyProtocol: "AES", privacySecret: "", sshCredentialType: "password",
  sshUsername: "", sshCredentialValue: "",
};

function responseBody(response: Response): Promise<Record<string, unknown>> {
  return response.json().catch(() => ({}));
}
const deleteReceiptUnknown = "删除结果尚未确认，请刷新列表核对后再重试。";

@customElement("network-devices-page")
export class NetworkDevicesPage extends LitElement {
  createRenderRoot() { return this; }

  @state() private searchResultCount = 0;
  @state() private devices: NetworkDevice[] = [];
  @state() private loading = true;
  @state() private error: string | null = null;
  private inventoryRequest = 0;
  @state() private search = restoredListState('network_device')?.state.search ?? "";
  @state() private siteFilter = restoredListState('network_device')?.state.site ?? "all";
  @state() private connectionFilter = restoredListState('network_device')?.state.status ?? 'all';
  @state() private statusFilter = monitoringFilter(restoredListState('network_device')?.state.monitoring);
  @state() private showDialog = false;
  @state() private editingId: number | null = null;
  @state() private saving = false;
  @state() private testing = false;
  @state() private testingSsh = false;
  @state() private testingDeviceId: number | null = null;
  @state() private syncingDeviceId: number | null = null;
  @state() private deletingDevice: NetworkDevice | null = null;
  @state() private deleting = false;
  @state() private deleteError = "";
  @state() private form: DeviceForm = { ...EMPTY_FORM };
  private savedSnmpVersion: 2 | 3 | null = null;
  private savedSnmpSettings: Pick<DeviceForm, "securityLevel" | "authProtocol" | "privacyProtocol"> = EMPTY_FORM;
  @state() private formError: string | null = null;
  @state() private showSshPrivateKey = false;

  @state() private metricRefreshVersion = 0;
  @state() private metricsLoading = false;
  @state() private canManageDeviceEditor = false;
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
  private editingDevice: NetworkDevice | null = null;

  private openColumnSettings() {
    this.renderRoot.querySelector<ResourceMetricsTable>('resource-metrics-table')?.openColumnSettings();
  }

  private unclaimedCountRequest = 0;

  private readonly listAccessChanged = (event: Event) => {
    this.inventoryRequest++;
    this.unclaimedCountRequest++;
    this.devices = [];
    this.unclaimedCount = null;
    this.metricsLoading = false;
    this.canManageDeviceEditor = false;
    if (this.editingId !== null) {
      this.editingId = null;
      this.editingDevice = null;
      this.showDialog = false;
      this.showSshPrivateKey = false;
    }
    this.deletingDevice = null;
    if (event.type === 'slide-permissions-loaded' && hasListPermission('network_devices:view')) {
      void this.loadDevices();
    } else {
      this.loading = false;
      this.error = '无法读取网络设备清单，请确认登录和查看权限';
    }
  };
  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener('slide-permissions-loaded', this.listAccessChanged);
    window.addEventListener('slide-session-expired', this.listAccessChanged);
  }
  override disconnectedCallback() {
    this.inventoryRequest++;
    this.unclaimedCountRequest++;
    window.removeEventListener('slide-permissions-loaded', this.listAccessChanged);
    window.removeEventListener('slide-session-expired', this.listAccessChanged);
    super.disconnectedCallback();
  }

  override firstUpdated() { void this.loadDevices(); }

  async refreshReadData() { await this.loadDevices(true); }

  private async refreshUnclaimedCount() {
    const request = ++this.unclaimedCountRequest;
    if (!this.hertzbeatCapabilities.managedInventory || !this.canManageDeviceEditor) {
      this.unclaimedCount = null;
      return;
    }
    const counts = await fetchHertzBeatUnclaimedCounts();
    if (request !== this.unclaimedCountRequest || !this.isConnected) return;
    this.unclaimedCount = counts?.['network-device'] ?? null;
  }

  async loadDevices(background = false): Promise<void> {
    const request = ++this.inventoryRequest;
    this.canManageDeviceEditor = false;
    const management = readCurrentPermissions().then(permissions =>
      ['network_devices:manage', 'network_devices:*', '*:manage', '*'].some(permission => permissions.includes(permission)), () => false);
    void management.then(allowed => {
      if (request === this.inventoryRequest) this.canManageDeviceEditor = allowed;
    });
    if (background !== true || this.devices.length === 0) this.loading = true;
    this.error = null;
    try {
      const response = await authFetch("/api/network-devices");
      if (request !== this.inventoryRequest) return;
      if (!response.ok) {
        const body = await responseBody(response);
        throw new Error(String(body.error || "加载网络设备失败"));
      }
      const value = await response.json();
      if (request !== this.inventoryRequest) return;
      this.devices = Array.isArray(value) ? value as NetworkDevice[] : [];
      const capabilities = await fetchHertzBeatCapabilities();
      if (request !== this.inventoryRequest) return;
      this.hertzbeatCapabilities = capabilities;
      if (capabilities.managedInventory) {
        void management.then(allowed => {
          if (request !== this.inventoryRequest || !this.isConnected) return;
          if (allowed) {
            void this.refreshUnclaimedCount();
          } else {
            this.unclaimedCountRequest++;
            this.unclaimedCount = null;
          }
        });
      } else {
        this.unclaimedCountRequest++;
        this.unclaimedCount = null;
      }
      const url = new URL(location.href);
      if (url.searchParams.has('edit') && !this.showDialog) {
        const editId = Number(url.searchParams.get('edit'));
        const editSsh = url.searchParams.get('editSection') === 'ssh';
        const edit = this.devices.find(device => device.id === editId);
        const allowed = edit && await management;
        if (request !== this.inventoryRequest) return;
        url.searchParams.delete('edit');
        url.searchParams.delete('editSection');
        history.replaceState(history.state, '', url);
        if (allowed && edit && !this.showDialog) {
          this.openEdit(edit);
          if (editSsh) {
            await this.updateComplete;
            const editor = this.renderRoot.querySelector<LitElement>('resource-editor-shell');
            await editor?.updateComplete;
            if (request !== this.inventoryRequest) return;
            this.renderRoot.querySelector<HTMLElement>('.credential-section h3')?.focus();
          }
        }
      }
      this.metricRefreshVersion++;
    } catch (error) {
      if (request !== this.inventoryRequest) return;
      this.devices = [];
      this.unclaimedCountRequest++;
      this.unclaimedCount = null;
      this.error = error instanceof Error ? error.message : "加载网络设备失败";
    } finally {
      if (request === this.inventoryRequest) this.loading = false;
    }
  }

  private filteredDevices(): NetworkDevice[] {
    return this.devices.filter(device => (this.siteFilter === 'all' || (device.site ?? '') === this.siteFilter)
      && (this.connectionFilter === 'all' || device.status === this.connectionFilter));
  }

  private get activeFilterCount(): number {
    return [this.search.trim(), this.siteFilter, this.connectionFilter, this.statusFilter]
      .filter((value) => Boolean(value) && value !== "all").length;
  }

  private resetFilters() {
    this.search = "";
    this.siteFilter = "all";
    this.connectionFilter = "all";
    this.statusFilter = "all";
  }

  private openCreate() {
    this.showSshPrivateKey = false;
    this.editingId = null;
    this.editingDevice = null;
    this.monitorInterval = '60';
    this.monitorHost = '';
    this.monitorPort = '';
    this.advancedMonitorOpen = false;
    this.initialMonitorOverrides = { interval: '60', host: '', port: '' };
    this.savedSnmpVersion = null;
    this.savedSnmpSettings = EMPTY_FORM;
    this.form = { ...EMPTY_FORM };
    this.formError = null;
    this.showDialog = true;
  }

  private openEdit(device: NetworkDevice) {
    this.showSshPrivateKey = false;
    this.editingId = device.id;
    this.editingDevice = device;
    const bound = isHertzBeatBound(device.hertzbeat);
    this.monitorInterval = bound ? '60' : String(device.hertzbeat?.collectionInterval ?? 60);
    this.monitorHost = device.hertzbeat?.monitorHost ?? '';
    this.monitorPort = device.hertzbeat?.monitorPort ? String(device.hertzbeat.monitorPort) : '';
    this.advancedMonitorOpen = Boolean(this.monitorHost || this.monitorPort || (!bound && this.monitorInterval !== '60'));
    this.initialMonitorOverrides = { interval: this.monitorInterval, host: this.monitorHost, port: this.monitorPort };
    this.savedSnmpVersion = device.snmpVersion ?? 2;
    this.savedSnmpSettings = EMPTY_FORM;
    this.form = {
      ...EMPTY_FORM,
      name: device.name,
      label: device.label ?? "",
      host: device.host,
      site: device.site ?? "",
      model: device.model ?? "",
      osVersion: device.os_version ?? "",
      serialNumber: device.serial_number ?? "",
      snmpVersion: device.snmpVersion ?? 2,
      snmpPort: String(device.snmp_port),
      sshPort: String(device.ssh_port),
      sshCredentialType: device.sshCredentialType === "key" ? "key" : "password",
      sshTrustMode: device.sshTrustMode || (device.hostKeyFingerprint ? "pinned" : "pending"),
      hostKeyFingerprint: device.hostKeyFingerprint || undefined,
      collectionEnabled: device.collection_enabled,
      vendor: device.vendor === "cisco" ? "cisco" : "huawei",
    };
    this.formError = null;
    this.showDialog = true;
  }

  private closeDialog() {
    if (this.saving || this.testing || this.testingSsh) return;
    void this.finishCloseDialog();
  }
  private async finishCloseDialog() {
    this.showSshPrivateKey = false;
    const id = this.editingId;
    this.showDialog = false;
    this.editingDevice = null;
    await this.updateComplete;
    const table = this.renderRoot.querySelector<ResourceMetricsTable>('resource-metrics-table');
    await table?.updateComplete;
    await (table?.renderRoot.querySelector('app-data-table') as LitElement | null)?.updateComplete;
    if (id) await table?.focusEditAction(id);
    else this.renderRoot.querySelector<HTMLElement>('.resource-action--add')?.focus();
  }

  private updateForm<K extends keyof DeviceForm>(key: K, value: DeviceForm[K]) {
    this.form = { ...this.form, [key]: value };
  }

  private credentialPayload(): NetworkDeviceSnmpCredential | NetworkDeviceSnmpV2Credential | undefined {
    if (this.form.snmpVersion === 2) {
      if (!this.form.community) return undefined;
      return { version: 2, community: this.form.community.trim() };
    }
    if (!this.form.username && !this.form.authSecret && !this.form.privacySecret) return undefined;
    const credential: NetworkDeviceSnmpCredential = {
      username: this.form.username.trim(),
      securityLevel: this.form.securityLevel,
      authProtocol: this.form.authProtocol,
      privacyProtocol: this.form.privacyProtocol,
    };
    if (this.form.authSecret) credential.authSecret = this.form.authSecret;
    if (this.form.privacySecret) credential.privacySecret = this.form.privacySecret;
    return credential;
  }

  private snmpValidationError(requireCredential = false): string | null {
    const credential = this.credentialPayload();
    const settingsChanged = this.form.snmpVersion === 3 && (this.form.securityLevel !== this.savedSnmpSettings.securityLevel
      || this.form.authProtocol !== this.savedSnmpSettings.authProtocol || this.form.privacyProtocol !== this.savedSnmpSettings.privacyProtocol);
    if (!credential) {
      if (requireCredential || !this.editingId || this.form.snmpVersion !== this.savedSnmpVersion || settingsChanged) {
        return `请完整配置 SNMPv${this.form.snmpVersion === 2 ? "2c" : "3"} 凭据；切换版本或修改安全设置时不能留空`;
      }
      return null;
    }
    if (this.form.snmpVersion === 2) {
      return this.form.community.trim() ? null : "SNMPv2c Community 不能为空";
    }
    if (!this.form.username.trim()) return "请完整填写 SNMPv3 用户名和所需密钥，或全部留空保留现有凭据";
    if (this.form.securityLevel !== "noAuthNoPriv" && (this.form.authSecret.length < 8 || this.form.authSecret.length > 512)) {
      return "SNMPv3 认证密钥需为 8–512 个字符；修改凭据时需完整填写";
    }
    if (this.form.securityLevel === "authPriv" && (this.form.privacySecret.length < 8 || this.form.privacySecret.length > 512)) {
      return "SNMPv3 隐私密钥需为 8–512 个字符；修改凭据时需完整填写";
    }
    if ((this.form.securityLevel === "noAuthNoPriv" && this.form.authSecret) || (this.form.securityLevel !== "authPriv" && this.form.privacySecret)) {
      return "SNMPv3 当前安全级别不使用已填写的密钥，请清空无关密钥或调整安全级别";
    }
    return null;
  }

  private sshPayload() {
    const hasAny = this.form.sshUsername.trim() || this.form.sshCredentialValue;
    if (!hasAny) return undefined;
    return {
      protocol: "ssh" as const,
      credentialType: this.form.sshCredentialType,
      username: this.form.sshUsername.trim(),
      credentialValue: this.form.sshCredentialValue,
      ...(this.form.sshCredentialType === "key" ? { sshTrustMode: this.form.sshTrustMode, hostKeyFingerprint: this.form.hostKeyFingerprint } : {}),
    };
  }

  private portValidationError(keys: Array<"snmpPort" | "sshPort"> = ["snmpPort", "sshPort"]): string | null {
    for (const key of keys) {
      const value = this.form[key].trim();
      if (!/^\d+$/.test(value) || !Number.isInteger(Number(value)) || Number(value) < 1 || Number(value) > 65535) {
        return `${key === "snmpPort" ? "SNMP" : "SSH"} 端口必须是 1–65535 之间的整数`;
      }
    }
    return null;
  }

  private requestPayload() {
    const credential = this.credentialPayload();
    const ssh = this.sshPayload();
    const bound = this.editingId !== null && isHertzBeatBound(this.editingDevice?.hertzbeat);
    return {
      name: this.form.name.trim(), label: this.form.label.trim() || null,
      ...(bound ? {} : { host: this.form.host.trim(), vendor: this.form.vendor, snmpPort: Number(this.form.snmpPort) }),
      site: this.form.site.trim() || null, model: this.form.model.trim() || null,
      osVersion: this.form.osVersion.trim() || null, serialNumber: this.form.serialNumber.trim() || null,
      sshPort: Number(this.form.sshPort),
      collectionEnabled: this.form.collectionEnabled, ...(credential ? (this.form.snmpVersion === 2 ? { snmpv2c: credential } : { snmpv3: credential }) : {}), ...(ssh ? { ssh } : this.editingId && this.form.sshCredentialType === "key" && this.form.sshTrustMode !== "pending" ? { sshTrust: { mode: this.form.sshTrustMode, fingerprint: this.form.hostKeyFingerprint } } : {}),
    };
  }

  private async saveDevice() {
    if (this.saving) return;
    if (!this.form.name.trim() || !this.form.host.trim()) {
      this.formError = "名称和主机不能为空";
      return;
    }
    const portError = this.portValidationError();
    if (portError) { this.formError = portError; return; }
    const snmpError = this.snmpValidationError();
    if (snmpError) { this.formError = snmpError; return; }
    const ssh = this.sshPayload();
    if (ssh && (!ssh.username || !ssh.credentialValue)) {
      this.formError = "请完整填写 SSH 用户名和凭据，或全部留空";
      return;
    }
    const bound = this.editingId !== null && isHertzBeatBound(this.editingDevice?.hertzbeat);
    const overrideError = validateMonitorOverrides(bound ? '60' : this.monitorInterval, this.monitorPort, this.monitorHost);
    if (overrideError) { this.formError = overrideError; return; }
    const payload: Record<string, unknown> = this.requestPayload();
    appendMonitorOverrides(
      payload,
      { interval: bound ? '60' : this.monitorInterval, host: this.monitorHost, port: this.monitorPort },
      bound ? { ...this.initialMonitorOverrides, interval: '60' } : this.initialMonitorOverrides,
      this.editingId !== null,
    );
    this.saving = true;
    this.formError = null;
    try {
      const response = await authFetch(this.editingId ? `/api/network-devices/${this.editingId}` : "/api/network-devices", {
        method: this.editingId ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        if (response.status === 403) this.canManageDeviceEditor = false;
        const body = await responseBody(response);
        throw new Error(formatHertzBeatSyncError(typeof body.error === 'string' ? body.error : undefined, "保存网络设备失败"));
      }
      const saved = await response.json().catch(() => null) as NetworkDeviceMutationResponse | null;
      await this.finishCloseDialog();
      await this.loadDevices();
      const toast = describeSyncToast(saved?.hertzbeat, '连接信息已保存');
      showToast(toast.message, toast.type);
    } catch (error) {
      this.formError = error instanceof Error ? error.message : "保存网络设备失败";
    } finally {
      this.saving = false;
    }
  }

  private async testConnection() {
    if (this.testing) return;
    const portError = this.portValidationError();
    if (portError) { this.formError = portError; return; }
    const snmpError = this.snmpValidationError(true);
    if (!this.form.host.trim() || snmpError) {
      this.formError = snmpError || "探测需要填写主机";
      return;
    }
    this.testing = true;
    this.formError = null;
    try {
      const ssh = this.sshPayload();
      if (ssh && (!ssh.username || !ssh.credentialValue)) {
        this.formError = "请完整填写 SSH 用户名和凭据，或全部留空";
        return;
      }
      const response = await authFetch("/api/network-devices/test-connection", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ host: this.form.host.trim(), vendor: this.form.vendor, version: this.form.snmpVersion, snmpPort: Number(this.form.snmpPort), ...(this.form.snmpVersion === 2 ? { snmpv2c: this.credentialPayload() } : { snmpv3: this.credentialPayload() }), ...(ssh ? { ssh } : {}) }),
      });
      const body = await responseBody(response);
      if (!response.ok || body.success === false) throw new Error(String(body.error || "探测失败"));
      showToast(`SNMPv${this.form.snmpVersion === 2 ? "2c" : "3"} 探测成功`, "success");
    } catch (error) {
      this.formError = error instanceof Error ? error.message : "探测失败";
    } finally {
      this.testing = false;
    }
  }

  private async testSshConnection() {
    if (this.testingSsh) return;
    const portError = this.portValidationError(["sshPort"]);
    if (portError) { this.formError = portError; return; }
    const ssh = this.sshPayload();
    if (!this.form.host.trim() || !ssh?.username || !ssh.credentialValue) {
      this.formError = "SSH 测试需要填写主机、用户名和凭据";
      return;
    }
    this.testingSsh = true;
    this.formError = null;
    try {
      const response = await authFetch("/api/network-devices/test-connection", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "ssh", host: this.form.host.trim(), sshPort: Number(this.form.sshPort), ssh }),
      });
      const body = await responseBody(response);
      if (!response.ok || body.success === false) throw new Error(String(body.error || "SSH 连接失败"));
      showToast("SSH 连接成功", "success");
    } catch (error) {
      this.formError = error instanceof Error ? error.message : "SSH 连接失败";
    } finally {
      this.testingSsh = false;
    }
  }

  private async syncDeviceMonitor(device: NetworkDevice) {
    if (!this.hertzbeatCapabilities.managedInventory || !this.canManageDeviceEditor || this.syncingDeviceId !== null) return;
    this.syncingDeviceId = device.id;
    try {
      const response = await authFetch(`/api/monitoring/hertzbeat/resources/network-device/${device.id}/sync`, { method: 'POST' });
      const body = await responseBody(response);
      if (!this.isConnected) return;
      if (!response.ok) {
        showToast(formatHertzBeatSyncError(typeof body.error === 'string' ? body.error : undefined, '监控同步核对失败'), 'error');
        return;
      }
      const toast = describeResourceSyncActionToast(body as HertzBeatSyncOutcomeDto, 'sync');
      showToast(toast.message, toast.type);
      await this.loadDevices();
    } catch {
      if (this.isConnected) showToast('暂时无法核对监控任务', 'error');
    } finally {
      this.syncingDeviceId = null;
    }
  }

  private async testDevice(device: NetworkDevice) {
    if (this.testingDeviceId !== null) return;
    this.testingDeviceId = device.id;
    try {
      const response = await authFetch(`/api/network-devices/${device.id}/probe`, { method: "POST" });
      const body = await responseBody(response);
      if (!response.ok || body.success === false) throw new Error(String(body.error || "测试失败"));
      showToast("SNMP 连通性测试成功（正式指标按采集调度更新）", "success");
      await this.loadDevices();
    } catch (error) {
      showToast(error instanceof Error ? error.message : "测试失败", "error");
    } finally {
      this.testingDeviceId = null;
    }
  }

  private confirmDelete(device: NetworkDevice) {
    this.deleteError = "";
    this.deleteRemote = true;
    this.canForceLocalDelete = false;
    this.deletingDevice = device;
  }

  private closeDeleteDialog() {
    if (!this.deleting) {
      this.deletingDevice = null;
      this.deleteRemote = true;
      this.canForceLocalDelete = false;
    }
  }

  private async deleteDevice(forceLocal = false) {
    const device = this.deletingDevice;
    if (!device || this.deleting) return;
    const hasMonitor = Boolean(device.hertzbeat?.monitorId);
    const query = buildDeleteQuery({ deleteRemote: !hasMonitor || this.deleteRemote, forceLocal });
    this.deleting = true;
    this.deleteError = "";
    try {
      const response = await authFetch(`/api/network-devices/${device.id}${query}`, { method: "DELETE" });
      if (!response.ok) {
        const body = await responseBody(response);
        if (body.error === 'HERTZBEAT_REMOTE_DELETE_FAILED' || body.forceLocalAllowed === true) {
          this.canForceLocalDelete = true;
        }
        this.deleteError = response.status === 408 || response.status >= 500
          ? deleteReceiptUnknown : formatHertzBeatSyncError(typeof body.error === 'string' ? body.error : undefined, "删除失败");
        showToast(this.deleteError, "error");
        return;
      }
      this.deletingDevice = null;
      this.deleteRemote = true;
      this.canForceLocalDelete = false;
      await this.loadDevices();
      showToast("网络设备已删除", "success");
    } catch {
      this.deleteError = deleteReceiptUnknown;
      showToast(this.deleteError, "error");
    } finally {
      this.deleting = false;
    }
  }

  private navigate(deviceId: number) {
    captureListReturn(this, 'network_device', deviceId, { search: this.search, site: this.siteFilter, status: this.connectionFilter, monitoring: this.statusFilter });
    window.dispatchEvent(new CustomEvent("slide-navigate", { detail: { tab: "network-device-detail", networkDeviceId: deviceId } }));
  }

  private columns() {
    return [
      { key: "device", label: "设备" }, { key: "address", label: "地址" },
      { key: "model", label: "型号" },
      { key: "actions", label: "操作", width: "14rem" },
    ];
  }

  private rows() {
    return this.filteredDevices().map((device) => {
      const hb = device.hertzbeat;
      const showSyncAction = this.hertzbeatCapabilities.managedInventory
        && (hb?.syncStatus === 'creating' || hb?.syncStatus === 'sync_failed');
      return {
        id: device.id, type: null, model: device.model, version: device.os_version,
        searchValues: [device.name, device.label, device.host, device.site],
        device: (() => {
          const badge = hertzbeatSyncBadge(hb);
          return html`<span class="resource-name"><button class="btn-ghost" type="button" title=${device.label || device.name} @click=${() => this.navigate(device.id)}>${device.label || device.name}</button><span class="full-value" aria-hidden="true">${device.label || device.name}</span></span>${device.sshCredentialType === "key" ? html`<app-badge variant=${device.hostKeyFingerprint ? "ok" : "warn"}>${device.hostKeyFingerprint ? "SSH 指纹校验" : device.sshTrustMode === "insecure" ? "SSH 未验证身份（风险）" : "SSH 待确认（暂停）"}</app-badge>` : nothing}${badge ? html`<app-badge variant=${badge.variant} title=${badge.title}>${badge.label}</app-badge>` : nothing}`;
        })(),
        address: device.host,
        site: device.site || "--",
        actions: html`<div class="actions">
          <button class="btn-sm" type="button" data-resource-detail-id=${device.id} @click=${() => this.navigate(device.id)}>详情</button>
          ${showSyncAction ? html`<button class="btn-sm" type="button" data-resource-sync-id=${device.id} title=${!this.canManageDeviceEditor ? "需要网络设备管理权限" : this.syncingDeviceId !== null ? "已有监控任务正在同步，请稍候" : hb?.syncStatus === 'sync_failed' ? '重试向 HertzBeat 同步监控任务' : '核对 HertzBeat 监控同步状态'} .disabled=${!this.canManageDeviceEditor || this.syncingDeviceId !== null} @click=${() => void this.syncDeviceMonitor(device)}>${this.syncingDeviceId === device.id ? '同步中…' : hb?.syncStatus === 'sync_failed' ? '重试同步' : '核对监控'}</button>` : nothing}
          <button class="btn-sm" type="button" title=${this.canManageDeviceEditor ? "编辑网络设备" : "需要网络设备管理权限"} .disabled=${!this.canManageDeviceEditor} data-resource-edit-id=${device.id} @click=${() => this.canManageDeviceEditor && this.openEdit(device)}>编辑</button>
          <button class="btn-sm" type="button" @click=${() => this.testDevice(device)} .disabled=${this.testingDeviceId !== null} title=${this.testingDeviceId !== null ? "已有网络设备正在探测，请稍候" : "SNMP 连通性探测（不触发正式指标采集）"}>${this.testingDeviceId === device.id ? "探测中…" : "探测连接"}</button>
          <button class="btn-sm danger" type="button" title=${this.canManageDeviceEditor ? "删除网络设备" : "需要网络设备管理权限"} .disabled=${!this.canManageDeviceEditor} @click=${() => this.confirmDelete(device)}>删除</button>
        </div>`,
      };
    });
  }

  private renderDialog() {
    if (!this.showDialog) return nothing;
    const isEdit = this.editingId !== null;
    const hasSnmpCredential = this.editingDevice?.hasSnmpCredential;
    const hasSshCredential = this.editingDevice?.hasSshCredential;
    const snmpVersionChanged = isEdit && this.savedSnmpVersion !== null && this.form.snmpVersion !== this.savedSnmpVersion;
    const sshTypeSwitched = isEdit
      && hasSshCredential === true
      && Boolean(this.editingDevice?.sshCredentialType)
      && this.form.sshCredentialType !== this.editingDevice?.sshCredentialType;
    const snmpHeadingHint = !isEdit
      ? "协议版本与厂商无关，用于只读指标采集"
      : hasSnmpCredential === false
        ? "尚未保存 SNMP 凭据，请补录（留空将保持为空，不影响本地配置但无法直连/同步）"
        : "已保存 SNMP 凭据，全部留空沿用；修改凭据或切换版本需完整填写";
    const snmpCommunityPlaceholder = !isEdit
      ? ""
      : hasSnmpCredential === false
        ? "尚未保存凭据，请补录"
        : snmpVersionChanged
          ? "已切换 SNMP 版本，请输入 Community"
          : "已保存凭据，留空沿用";
    const snmpV3UsernamePlaceholder = !isEdit
      ? ""
      : hasSnmpCredential === false
        ? "尚未保存，请补录"
        : snmpVersionChanged
          ? "已切换 SNMP 版本，请输入用户名"
          : "留空沿用";
    const snmpV3SecretPlaceholder = !isEdit
      ? ""
      : hasSnmpCredential === false
        ? "尚未保存凭据，请补录（8–512 位）"
        : snmpVersionChanged
          ? "已切换 SNMP 版本，请填写密钥（8–512 位）"
          : "已保存凭据，留空沿用";
    const sshHeadingHint = !isEdit
      ? "监控可选；加密配置备份需要填写"
      : hasSshCredential === true
        ? (sshTypeSwitched
          ? "已切换 SSH 认证方式，修改时需完整填写用户名和新凭据"
          : "已保存 SSH 凭据，全部留空沿用；修改凭据需完整填写用户名和凭据")
        : hasSshCredential === false
          ? "尚未保存 SSH 凭据（监控可选；如需配置备份请补录，留空将保持为空）"
          : "监控可选；加密配置备份需要填写";
    const sshSecretPlaceholder = !isEdit
      ? ""
      : hasSshCredential === true
        ? (sshTypeSwitched
          ? (this.form.sshCredentialType === "key" ? "已切换认证方式，请输入新的 SSH 私钥" : "已切换认证方式，请输入新的 SSH 密码")
          : (this.form.sshCredentialType === "key" ? "已保存私钥，留空沿用" : "已保存凭据，留空沿用"))
        : hasSshCredential === false
          ? (this.form.sshCredentialType === "key" ? "尚未保存私钥，如需配置备份请补录" : "尚未保存凭据，如需配置备份请补录")
          : "";
    const bound = isEdit && isHertzBeatBound(this.editingDevice?.hertzbeat);
    const identityLocked = this.saving || bound;
    const monitorTargetChanged = bound && (
      this.monitorHost.trim() !== this.initialMonitorOverrides.host.trim()
      || this.monitorPort.trim() !== this.initialMonitorOverrides.port.trim()
    );
    const ciscoUnsupportedSnmp = this.form.vendor === 'cisco' && (
      this.form.snmpVersion !== 3 || this.form.securityLevel !== 'authPriv'
      || this.form.authProtocol !== 'SHA' || this.form.privacyProtocol !== 'AES'
    );
    return html`<resource-editor-shell .heading=${this.editingId ? "编辑网络设备" : "添加网络设备"} .caption=${`${this.form.label || this.form.name || '新资源'} · ${this.form.vendor} · ${this.form.host}`} .busy=${this.saving}
      @editor-close=${this.closeDialog}>
      ${this.editingId ? html`<button slot="actions" class="btn btn-ghost" @click=${() => this.navigate(this.editingId!)}>查看资源详情 ↗</button>` : nothing}
      <app-card slot="basic"><h2 slot="header">连接与识别</h2><div class="device-form">
        <section class="device-form-section">
          <div class="section-heading">
            <h3>基本信息</h3>
            <span>用于识别和定位网络设备</span>
          </div>
          <div class="device-form-row"><app-form-field label="名称" required .inline=${true}><input class="field" .value=${this.form.name} @input=${(e: Event) => this.updateForm("name", (e.target as HTMLInputElement).value)}></app-form-field>
          <app-form-field label="主机" required .inline=${true}><input class="field" .value=${this.form.host} .disabled=${identityLocked} @input=${(e: Event) => this.updateForm("host", (e.target as HTMLInputElement).value)}></app-form-field></div>
          <div class="device-form-row"><app-form-field label="厂商" .inline=${true}><select class="field" .value=${this.form.vendor} .disabled=${identityLocked} @change=${(e: Event) => this.updateForm("vendor", (e.target as HTMLSelectElement).value as NetworkDeviceVendor)}><option value="huawei">Huawei</option><option value="cisco">Cisco</option></select></app-form-field>
          <app-form-field label="型号（可选）" .inline=${true}><input class="field" .value=${this.form.model} @input=${(e: Event) => this.updateForm("model", (e.target as HTMLInputElement).value)}></app-form-field></div>
          <div class="device-form-row"><app-form-field label="OS 版本（可选）" .inline=${true}><input class="field" .value=${this.form.osVersion} @input=${(e: Event) => this.updateForm("osVersion", (e.target as HTMLInputElement).value)}></app-form-field></div>
          <div class="device-form-row"><app-form-field label="SNMP 端口" .inline=${true}><input class="field" type="number" min="1" max="65535" step="1" .value=${this.form.snmpPort} .disabled=${identityLocked} @input=${(e: Event) => this.updateForm("snmpPort", (e.target as HTMLInputElement).value)}></app-form-field>
          <app-form-field label="SSH 端口" .inline=${true}><input class="field" type="number" min="1" max="65535" step="1" .value=${this.form.sshPort} @input=${(e: Event) => this.updateForm("sshPort", (e.target as HTMLInputElement).value)}></app-form-field></div>
        </section>
        <section class="device-form-section">
          <div class="section-heading">
            <h3>SNMP 监控</h3>
            <span>${snmpHeadingHint}</span>
          </div>
          <div class="device-form-row"><app-form-field label="SNMP 版本" .inline=${true}><select class="field" .value=${String(this.form.snmpVersion)} @change=${(e: Event) => this.updateForm("snmpVersion", Number((e.target as HTMLSelectElement).value) as 2 | 3)}><option value="2">SNMPv2c</option><option value="3">SNMPv3</option></select></app-form-field>
          ${this.form.snmpVersion === 2 ? html`<app-form-field label="Community" required .inline=${true}><input class="field" autocomplete="off" type="password" placeholder=${snmpCommunityPlaceholder} .value=${this.form.community} @input=${(e: Event) => this.updateForm("community", (e.target as HTMLInputElement).value)}></app-form-field>` : html`<app-form-field label="SNMPv3 用户名" required .inline=${true}><input class="field" autocomplete="off" placeholder=${snmpV3UsernamePlaceholder} .value=${this.form.username} @input=${(e: Event) => this.updateForm("username", (e.target as HTMLInputElement).value)}></app-form-field>`}</div>
          ${this.form.snmpVersion === 3 ? html`<div class="device-form-row"><app-form-field label="安全级别" .inline=${true}><select class="field" .value=${this.form.securityLevel} @change=${(e: Event) => this.updateForm("securityLevel", (e.target as HTMLSelectElement).value as DeviceForm["securityLevel"])}><option value="authPriv">authPriv</option><option value="authNoPriv">authNoPriv</option><option value="noAuthNoPriv">noAuthNoPriv</option></select></app-form-field>
          <app-form-field label="认证协议" .inline=${true}><select class="field" .value=${this.form.authProtocol} @change=${(e: Event) => this.updateForm("authProtocol", (e.target as HTMLSelectElement).value as DeviceForm["authProtocol"])}><option value="SHA">SHA</option><option value="MD5">MD5</option></select></app-form-field></div>
          <div class="device-form-row"><app-form-field label="隐私协议" .inline=${true}><select class="field" aria-label="隐私协议" .value=${this.form.privacyProtocol} @change=${(e: Event) => this.updateForm("privacyProtocol", (e.target as HTMLSelectElement).value as DeviceForm["privacyProtocol"])}><option value="AES">AES</option><option value="DES">DES</option></select></app-form-field>
          <app-form-field label="认证密钥" .inline=${true}><input class="field" type="password" autocomplete="new-password" placeholder=${snmpV3SecretPlaceholder} .value=${this.form.authSecret} @input=${(e: Event) => this.updateForm("authSecret", (e.target as HTMLInputElement).value)}></app-form-field></div>
          <div class="device-form-row"><app-form-field label="隐私密钥" .inline=${true}><input class="field" type="password" autocomplete="new-password" placeholder=${snmpV3SecretPlaceholder} .value=${this.form.privacySecret} @input=${(e: Event) => this.updateForm("privacySecret", (e.target as HTMLInputElement).value)}></app-form-field></div>` : nothing}
          ${ciscoUnsupportedSnmp ? html`<p class="hb-note hb-note--warn">提示：当前 HertzBeat <code>snmp_if_mib</code> 模板仅支持 Cisco SNMPv3 <code>authPriv</code>（SHA/AES），其他组合将仅在 Slide 本地保存，不会自动创建监控任务。</p>` : nothing}
        </section>
        ${bound ? html`<p class="hb-note">该设备已关联 HertzBeat 监控任务${this.editingDevice?.hertzbeat?.monitorId ? `（#${this.editingDevice.hertzbeat.monitorId}）` : ''}，主机、厂商与 SNMP 端口已锁定；如需变更目标请删除后重建。</p>` : nothing}
        <details class="hb-advanced" ?open=${this.advancedMonitorOpen} @toggle=${(e: Event) => { this.advancedMonitorOpen = (e.target as HTMLDetailsElement).open; }}>
          <summary>高级监控选项</summary>
          <div class="hb-advanced-grid">
            ${bound ? html`
              <p class="hb-note" role="note" data-schedule-ownership="hertzbeat">
                采集周期、Cron 调度及采集器高级参数（如超时）由 HertzBeat 统一管理，Slide 保存时不会覆盖；如需调整请前往详情页「实时监控数据」跳转至 HertzBeat 原生页面修改。
              </p>
            ` : html`
              <app-form-field label="初始采集周期（秒）" hint="仅首次创建监控任务时写入（30–3600 秒，默认 60 秒）；绑定后请在 HertzBeat 中调整" .inline=${true}><input class="field" aria-label="采集周期（秒）" type="number" min="30" max="3600" .value=${this.monitorInterval} .disabled=${this.saving} @input=${(e: Event) => { this.monitorInterval = (e.target as HTMLInputElement).value; }}></app-form-field>
            `}
            <app-form-field label="采集主机覆盖（可选）" hint="仅当 HertzBeat 需经不同地址采集时填写" .inline=${true}><input class="field" aria-label="采集主机覆盖" type="text" placeholder="留空沿用主机地址" .value=${this.monitorHost} .disabled=${this.saving} @input=${(e: Event) => { this.monitorHost = (e.target as HTMLInputElement).value; }}></app-form-field>
            <app-form-field label="采集端口覆盖（可选）" hint="1–65535，留空沿用 SNMP 端口" .inline=${true}><input class="field" aria-label="采集端口覆盖" type="number" min="1" max="65535" placeholder="留空沿用端口" .value=${this.monitorPort} .disabled=${this.saving} @input=${(e: Event) => { this.monitorPort = (e.target as HTMLInputElement).value; }}></app-form-field>
          </div>
          ${monitorTargetChanged ? html`<p class="hb-note hb-note--warn" role="note">修改采集主机或端口会旋转告警绑定键（binding_key），并在 HertzBeat 中开启新的历史序列。</p>` : nothing}
        </details>
        <section class="device-form-section device-form-section--ssh credential-section">
          <div class="section-heading">
            <h3 tabindex="-1">SSH 凭据</h3>
            <span>${sshHeadingHint}</span>
          </div>
          ${this.form.sshCredentialType === "key" ? html`
            <app-form-field label="SSH 主机身份策略"><select class="field" aria-label="SSH 主机身份策略" .value=${this.form.sshTrustMode || "pending"} @change=${(e: Event) => this.updateForm("sshTrustMode", (e.target as HTMLSelectElement).value)}>
              <option value="pending" disabled>待确认（暂停 SSH）</option><option value="pinned">固定指纹</option><option value="insecure">不验证（风险兼容）</option>
            </select></app-form-field>
            <app-form-field label="SSH 主机密钥指纹"><input class="field" aria-label="SSH 主机密钥指纹" .value=${this.form.hostKeyFingerprint || ""} @input=${(e: Event) => this.updateForm("hostKeyFingerprint", (e.target as HTMLInputElement).value)} placeholder="SHA256:…"></app-form-field>
            <p>通过受信任渠道核验指纹。选择不验证会记录审计；可能连接冒充者并取得伪造结果，已有指纹仍验证。</p>
          ` : nothing}
          <div class="device-form-row"><app-form-field label="SSH 认证方式" .inline=${true}><app-ssh-auth-selector .value=${this.form.sshCredentialType} @ssh-auth-change=${(event: CustomEvent<{ value: DeviceForm["sshCredentialType"] }>) => { this.showSshPrivateKey = false; this.updateForm("sshCredentialType", event.detail.value); }}></app-ssh-auth-selector></app-form-field>
          <app-form-field label="SSH 用户名" .inline=${true}><input class="field" autocomplete="off" .value=${this.form.sshUsername} @input=${(e: Event) => this.updateForm("sshUsername", (e.target as HTMLInputElement).value)}></app-form-field></div>
          <div class="device-form-row"><app-form-field label=${this.form.sshCredentialType === "key" ? "SSH 私钥" : "SSH 密码"} .inline=${true}>${this.form.sshCredentialType === "key" ? html`
            <textarea id="network-device-ssh-private-key" class="field ssh-private-key" rows="5" wrap="off"
              style=${this.showSshPrivateKey ? "-webkit-text-security:none" : "-webkit-text-security:disc"}
              autocomplete="off" autocapitalize="off" spellcheck="false"
              placeholder=${sshSecretPlaceholder}
              .value=${this.form.sshCredentialValue}
              @input=${(e: Event) => this.updateForm("sshCredentialValue", (e.target as HTMLTextAreaElement).value)}></textarea>
            <button class="btn btn-ghost" type="button" aria-controls="network-device-ssh-private-key" aria-pressed=${String(this.showSshPrivateKey)}
              @click=${() => { this.showSshPrivateKey = !this.showSshPrivateKey; }}>${this.showSshPrivateKey ? "隐藏私钥" : "显示私钥"}</button>
          ` : html`<input class="field" type="password" autocomplete="new-password" placeholder=${sshSecretPlaceholder} .value=${this.form.sshCredentialValue} @input=${(e: Event) => this.updateForm("sshCredentialValue", (e.target as HTMLInputElement).value)}>`}</app-form-field></div>
        </section>
        ${this.formError ? html`<div class="form-error" role="alert">${this.formError}</div>` : nothing}
      </div>
      <div slot="footer" class="dialog-actions"><div class="dialog-test-actions"><button class="btn" type="button" @click=${this.testConnection} .disabled=${this.testing || this.testingSsh}>${this.testing ? "探测中…" : `测试 SNMPv${this.form.snmpVersion === 2 ? "2c" : "3"}`}</button><button class="btn" type="button" @click=${this.testSshConnection} .disabled=${this.testing || this.testingSsh}>${this.testingSsh ? "测试中…" : "测试 SSH"}</button></div><span class="dialog-spacer" aria-hidden="true"></span><button class="btn" type="button" @click=${this.closeDialog}>取消</button>
        <button class="btn-primary" type="button" @click=${() => void this.saveDevice()} .disabled=${this.saving}>${this.saving ? "保存中…" : "保存"}</button></div>
      </app-card>
    </resource-editor-shell>`;
  }

  private renderDeleteDialog() {
    const device = this.deletingDevice;
    if (!device) return nothing;
    const monitorId = device.hertzbeat?.monitorId ?? null;
    const isAdopted = device.hertzbeat?.ownership === 'adopted';
    return html`<app-dialog .open=${true} size="sm" title="确认删除网络设备" .closeOnOverlay=${false} @app-dialog-close=${this.closeDeleteDialog}>
      <p>确定删除“${device.label || device.name}”吗？若仍有关联资源将被阻止；历史告警、配置备份与报表将保留，地址可重新纳管。</p>
      ${monitorId !== null ? html`
        <label class="hb-delete-option">
          <input type="checkbox" .checked=${this.deleteRemote} ?disabled=${this.deleting}
            @change=${(e: Event) => { this.deleteRemote = (e.target as HTMLInputElement).checked; this.canForceLocalDelete = false; }} />
          <span>
            同时删除 HertzBeat 中的既有监控任务（#${monitorId}）
            ${isAdopted ? html`<small>该任务为导入认领，取消勾选将仅在 Slide 解绑并保留 HertzBeat 监控任务。</small>` : nothing}
          </span>
        </label>
      ` : nothing}
      ${this.deleteError ? html`<p role="alert" class="form-error">${this.deleteError}</p>` : nothing}
      <div slot="footer" class="dialog-actions" style="flex-wrap:wrap;">
        <button class="btn" type="button" @click=${this.closeDeleteDialog} .disabled=${this.deleting}>取消</button>
        ${this.canForceLocalDelete ? html`<button class="btn-danger-outline" type="button" @click=${() => void this.deleteDevice(true)} .disabled=${this.deleting}>${this.deleting ? "删除中…" : "仅删除本地记录（强制）"}</button>` : nothing}
        <button class="btn-primary btn-danger" type="button" @click=${() => void this.deleteDevice(false)} .disabled=${this.deleting}>${this.deleting ? "删除中…" : "确认删除"}</button>
      </div>
    </app-dialog>`;
  }

  render() {
    const sites = [...new Set(this.devices.map((device) => device.site).filter((site): site is string => Boolean(site)))].sort();
    const filtered = this.filteredDevices();
    return html`<style>
      ${sharedResourceToolbarCssText}
      :host { display:block; }
      .resource-toolbar { margin-bottom: 0; }
      .field { box-sizing:border-box; border:1px solid var(--border); border-radius:var(--radius-sm); background:var(--card); color:var(--text); padding:var(--space-sm) var(--space-md); }
      .actions { display:flex; flex-wrap:wrap; align-items:center; justify-content:center; gap:var(--space-xs); }
      .link-button { border:0; padding:0; color:var(--accent-text); background:transparent; cursor:pointer; font:inherit; text-align:left; }
      .loading, .error { padding:var(--space-xl); color:var(--muted); text-align:center; }
      .error { color:var(--danger); }
      .device-form { display:grid; gap:var(--space-lg); max-width:760px; margin:0 auto; --app-form-field-label-width:160px; }
      .device-form-section { display:grid; gap:var(--space-md); padding:var(--space-md); border:1px solid var(--border); border-radius:var(--radius-md); background:var(--bg-elevated); }
      .device-form-section--ssh { background:color-mix(in srgb, var(--bg-elevated) 72%, var(--accent-subtle)); }
      .section-heading { display:flex; align-items:baseline; justify-content:space-between; gap:var(--space-md); padding-bottom:var(--space-sm); border-bottom:1px solid var(--border); }
      .section-heading h3 { margin:0; color:var(--text-strong); font-size:var(--text-md); font-weight:600; }
      .section-heading span { color:var(--muted); font-size:var(--text-xs); text-align:right; }
      .device-form-row { display:contents; }
      .device-form-row app-form-field { min-width:0; margin-bottom:0; }
      .device-form-row .field { width:100%; min-width:0; }
      network-devices-page .ssh-private-key { resize:vertical; font-family:monospace; }
      .dialog-actions { display:flex; align-items:center; justify-content:flex-end; gap:var(--space-sm); }
      .dialog-test-actions { display:flex; align-items:center; gap:var(--space-sm); }
      .dialog-actions > .dialog-spacer { flex:1; }
      .dialog-actions .btn,
      .dialog-actions .btn-primary { min-height:40px; }
      .dialog-actions .btn-primary { min-width:88px; }
      .form-error { color:var(--danger); font-size:var(--text-sm); overflow-wrap:anywhere; }
      network-devices-page details.hb-advanced { border:1px solid var(--border); border-radius:var(--radius-md); padding:var(--space-md); background:var(--bg-elevated); }
      network-devices-page details.hb-advanced summary { cursor:pointer; font-size:var(--text-sm); font-weight:600; color:var(--text-strong); }
      network-devices-page details.hb-advanced[open] summary { margin-bottom:var(--space-md); }
      network-devices-page .hb-advanced-grid { display:grid; gap:var(--space-md); }
      network-devices-page .hb-advanced-grid .field { width:100%; min-width:0; }
      network-devices-page .hb-note { margin:0; font-size:var(--text-xs); color:var(--muted); line-height:1.5; }
      network-devices-page .hb-note--warn { color:var(--warn); }
      network-devices-page .hb-delete-option { display:flex; align-items:flex-start; gap:var(--space-sm); margin:var(--space-md) 0; padding:var(--space-sm) var(--space-md); border:1px solid var(--border); border-radius:var(--radius-sm); background:var(--bg-elevated); font-size:var(--text-sm); cursor:pointer; }
      network-devices-page .hb-delete-option input { margin-top:3px; flex-shrink:0; }
      network-devices-page .hb-delete-option small { display:block; color:var(--muted); font-size:var(--text-xs); margin-top:2px; }
      @media (max-width:680px) {
        .network-device-table .data-table th:nth-child(2),
        .network-device-table .data-table td:nth-child(2) { display:none; }
        .network-device-table .data-table th:nth-child(7),
        .network-device-table .data-table td:nth-child(7) { display:table-cell; }
        .network-device-table .actions { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); }
        .device-form { gap:var(--space-md); }
        .device-form-section { padding:var(--space-sm); }
        .section-heading { align-items:flex-start; flex-direction:column; gap:var(--space-xs); }
        .section-heading span { text-align:left; }
        .dialog-actions { flex-wrap:wrap; }
        .dialog-test-actions { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); width:100%; }
        .dialog-actions > .dialog-spacer { display:none; }
      }
    </style>${this.showDialog ? this.renderDialog() : html`
    <header class="resource-page-header"><h1>网络设备</h1></header>
    ${this.loading && this.devices.length === 0 ? html`<div class="loading" role="status">正在加载网络设备…</div>` : this.error ? html`<app-card><div class="error" role="alert">${this.error}<br><button class="btn" type="button" @click=${this.loadDevices}>重试</button></div></app-card>` : html`
      <app-card .compact=${true}>
        <div class="resource-toolbar">
          <div class="resource-search">
            <span class="search-icon">${icons.search}</span>
            <input class="resource-search-input" aria-label="搜索网络设备" placeholder="搜索名称、主机、站点、类型、型号、版本、状态（空格组合）" .value=${this.search} @input=${(e: Event) => (this.search = (e.target as HTMLInputElement).value)}>
          </div>
          <select class="resource-filter" aria-label="站点筛选" .value=${this.siteFilter} @change=${(e: Event) => (this.siteFilter = (e.target as HTMLSelectElement).value)}><option value="all" .selected=${this.siteFilter === "all"}>全部站点</option>${sites.map((site) => html`<option value=${site} .selected=${this.siteFilter === site}>${site}</option>`)}</select>
          <select class="resource-filter" aria-label="Slide 连接状态（登记）筛选" .value=${this.connectionFilter} @change=${(e: Event) => (this.connectionFilter = (e.target as HTMLSelectElement).value)}>
            <option value="all">全部 Slide 连接状态（登记）</option><option value="online">在线</option><option value="offline">离线</option><option value="unreachable">不可达</option><option value="error">异常</option>
          </select>
          <select class="resource-filter" aria-label="监控状态筛选" .value=${monitoringFilter(this.statusFilter)} @change=${(e: Event) => (this.statusFilter = monitoringFilter((e.target as HTMLSelectElement).value))}>${monitoringOptions().map(([key, label]) => html`<option value=${key}>${label}</option>`)}</select>
          <div class="toolbar-actions">
              <button class="btn resource-action" type="button" aria-haspopup="dialog" @click=${this.openColumnSettings} .disabled=${filtered.length === 0}>列设置</button>
            ${this.activeFilterCount > 0 ? html`<button class="btn-ghost resource-filter-reset" type="button" @click=${this.resetFilters}>重置筛选</button>` : nothing}
            <button aria-busy=${String(this.loading || this.metricsLoading)} class="btn btn-refresh resource-action resource-action--refresh" type="button" .disabled=${this.loading || this.metricsLoading} @click=${this.loadDevices}> 刷新</button>
            ${this.hertzbeatCapabilities.managedInventory && this.canManageDeviceEditor ? html`<button class="btn resource-action" type="button" title=${formatUnclaimedCountHint(this.unclaimedCount) || nothing} @click=${() => { this.showAdoptDialog = true; }}>${icons.download} 从 HertzBeat 导入${this.unclaimedCount && this.unclaimedCount.total > 0 ? html`<app-badge class="resource-action-badge" variant="info">${this.unclaimedCount.total}</app-badge>` : nothing}</button>` : nothing}
            <button class="btn-primary resource-action resource-action--add" type="button" .disabled=${!this.canManageDeviceEditor} title=${this.canManageDeviceEditor ? '添加设备' : '需要网络设备管理权限'} @click=${() => this.canManageDeviceEditor && this.openCreate()}>${icons.plus} 添加设备</button>
          </div>
        </div>
        <div class="resource-toolbar-meta" aria-live="polite">
          <span class="resource-result-count">共 ${filtered.length ? this.searchResultCount : 0} 台网络设备</span>
          ${this.activeFilterCount > 0 ? html`<span class="resource-filter-state">已启用 ${this.activeFilterCount} 项筛选</span>` : nothing}
        </div>
        ${filtered.length
          ? html`<resource-metrics-table resourceType="network_device" .statusFilter=${monitoringFilter(this.statusFilter)} @resource-results-changed=${(e: CustomEvent<number>) => { this.searchResultCount = e.detail; }} .refreshVersion=${this.metricRefreshVersion} @resource-metrics-loading=${(e: CustomEvent<boolean>) => { this.metricsLoading = e.detail; }} .search=${this.search} .columns=${this.columns()} .entries=${this.rows()} @resource-metric-open=${(e: CustomEvent<{ id: number }>) => this.navigate(e.detail.id)}></resource-metrics-table>`
          : this.devices.length > 0
            ? html`<div style="text-align:center;padding-bottom:var(--space-lg);">
                <app-empty-state title="当前条件无匹配的网络设备" description=${`已纳管 ${this.devices.length} 台网络设备，但当前站点或连接状态筛选无匹配结果。`} icon="search"></app-empty-state>
                <button class="btn" type="button" @click=${this.resetFilters}>重置筛选</button>
              </div>`
            : html`<app-empty-state title="暂无网络设备" description="添加网络设备以开始只读采集。" icon="globe"></app-empty-state>`}
      </app-card>`}
      ${this.renderDeleteDialog()}
      <hertzbeat-adopt-dialog
        .open=${this.showAdoptDialog}
        resourceKind="network-device"
        .existingResources=${this.devices.map((device) => ({
          id: device.id,
          name: device.label || device.name,
          host: device.host,
          port: device.snmp_port,
          vendor: device.vendor,
          bound: isHertzBeatBound(device.hertzbeat),
        }))}
        @close=${() => { this.showAdoptDialog = false; }}
        @adopted=${() => void this.loadDevices()}
        @unclaimed-deleted=${() => void this.refreshUnclaimedCount()}
      ></hertzbeat-adopt-dialog>`}`;
  }
}
