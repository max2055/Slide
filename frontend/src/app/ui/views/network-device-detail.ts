import { detailResourceId, detailTabKeydown, readDetailTab, returnToResourceList, selectDetailTab, syncDetailFromHistory } from '../components/resource-detail-context.js';
import { hasListPermission } from '../components/resource-list-access.js';
import '../components/resource-investigation-links.js';
import type { ResourceInvestigationLinks } from '../components/resource-investigation-links.js';
import type { HertzbeatKpiSummary } from '../components/hertzbeat-kpi-summary.js';
import '../components/hertzbeat-kpi-summary.js';
import { normalizeDetailTab } from '../components/hertzbeat-resource-helpers.js';
import { returnToDashboard } from './dashboard-model.js';
import { LitElement, html, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { repeat } from 'lit/directives/repeat.js';
import { authFetch } from "../../../api/index.js";
import { icons } from "../../../icons.js";
import type {
  ConfigBackupDetail, ConfigBackupSchedule as BackupSchedule, ConfigBackupSummary,
  ConfigBackupSummariesResponse, NetworkDevice, NetworkDeviceRelation, NetworkDeviceInterface,
} from "../../../api/generated/public-api.js";
import { showToast } from "../components/app-toast-container.js";
import { resourceDetailHeaderStyles } from "../components/resource-detail-header-styles.js";
import { monitoringPresentation, readMonitoringSummaries, type MonitoringSummary } from '../components/resource-monitoring-status.js';
import { evidenceTime } from './health-score-state.js';
import { networkDeviceLabel, networkDeviceError } from './network-device-labels.js';
import "../components/app-badge.js";
import "../components/app-card.js";
import "../components/app-data-table.js";
import "../components/app-dialog.js";
import "../components/app-empty-state.js";
import "../components/app-form-field.js";

const networkDetailTabs = [{ key: 'interfaces', label: '接口' }, { key: 'relations', label: '关联资源' }, { key: 'backups', label: '配置备份' }];
const networkDetailTabKeys = ['metrics', ...networkDetailTabs.map(t => t.key)];
const backupTimeZone = '北京时间（UTC+8）';
const backupTimeFormat = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23' });
const formatBackupTime = (v: string) => { const t = Date.parse(v); return Number.isFinite(t) ? backupTimeFormat.format(t) : '未知'; };
const ADMIN_STATUS_LABELS: Record<string, string> = { up: '已启用', down: '已停用', testing: '测试中', unknown: '未知' };
const OPER_STATUS_LABELS: Record<string, string> = { up: '链路正常', down: '链路断开', testing: '测试中', unknown: '未知', notPresent: '不存在', lowerLayerDown: '下层链路中断', dormant: '休眠' };

@customElement("network-device-detail")
export class NetworkDeviceDetail extends LitElement {
  createRenderRoot() { return this; }

  @property({ type: Number }) deviceId: number | null = null;
  @state() private device: NetworkDevice | null = null;
  @state() private relationsError = '';
  @state() private backupsError = '';
  @state() private relations: NetworkDeviceRelation[] = [];
  @state() private backups: ConfigBackupSummary[] = [];
  @state() private backupsLoading = false;
  @state() private scheduleLoading = false;
  @state() private activeTab = 'metrics';
  @state() private hertzbeatBound = false;
  @state() private loading = true;
  @state() private error: string | null = null;
  @state() private backupLoading = false;
  @state() private selectedBackup: ConfigBackupDetail | null = null;
  @state() private selectedBackupLoading = false;
  @state() private backupSchedule: BackupSchedule | null = null;
  @state() private scheduleError = '';
  @state() private scheduleSaving = false;
  @state() private interfaces: NetworkDeviceInterface[] = [];
  @state() private interfacesLoading = false;
  @state() private interfacesError = '';
  @state() private interfaceSearch = '';
  @state() private interfaceStatus = '';
  @state() private monitoring: MonitoringSummary | null | undefined = undefined;
  private contextVersion = 0;
  private backupListRequest = 0;
  private interfaceRequest = 0;
  private monitoringRequest = 0;

  private onAccessChanged = () => {
    ++this.contextVersion; ++this.interfaceRequest; ++this.monitoringRequest;
    this.device = null; this.relations = []; this.backups = []; this.selectedBackup = null; this.backupSchedule = null;
    this.interfaces = []; this.monitoring = null; this.loading = false;
    this.error = '权限或登录状态已变更，请重新打开资源。';
  };
  private onPopState = () => {
    const id = detailResourceId('network_device');
    if (id !== null && id === this.validId()) {
      syncDetailFromHistory(this, false, () => { this.syncDetailTab(); if (this.activeTab === 'interfaces') void this.loadInterfaces(); });
    }
  };

  override firstUpdated() {
    window.addEventListener('slide-permissions-loaded', this.onAccessChanged);
    window.addEventListener('slide-session-expired', this.onAccessChanged);
    window.addEventListener('popstate', this.onPopState);
    this.syncDetailTab();
    void this.loadContext();
  }
  override disconnectedCallback() {
    this.onAccessChanged();
    window.removeEventListener('slide-permissions-loaded', this.onAccessChanged);
    window.removeEventListener('slide-session-expired', this.onAccessChanged);
    window.removeEventListener('popstate', this.onPopState);
    super.disconnectedCallback();
  }
  override willUpdate(changed: Map<string, unknown>) {
    if (changed.has("deviceId") && changed.get("deviceId") !== undefined) { this.syncDetailTab(); void this.loadContext(); }
  }

  private syncDetailTab() {
    const id = this.validId(), explicit = new URLSearchParams(location.search).get('detailTab');
    if (explicit && ['collection', 'live', 'history', 'overview'].includes(explicit)) { this.activeTab = 'metrics'; return; }
    this.activeTab = id === null ? 'metrics' : normalizeDetailTab(readDetailTab('network_device', id, [...networkDetailTabKeys, 'live', 'history']));
  }

  private setDetailTab(rawTab: string, fromHistory = false) {
    const tab = normalizeDetailTab(rawTab);
    selectDetailTab(this, this.activeTab, tab, () => { this.activeTab = tab; if (tab === 'interfaces') void this.loadInterfaces(); }, fromHistory);
  }

  private validId(): number | null {
    const id = this.deviceId ?? detailResourceId('network_device');
    return id != null && Number.isSafeInteger(id) && id > 0 ? id : null;
  }

  private async json<T>(url: string, init?: RequestInit): Promise<T> {
    const response = await authFetch(url, init);
    const body = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok) throw new Error(String(body.error || (response.status === 403 ? '没有访问此资源的权限' : response.status === 401 ? '登录已失效' : `HTTP ${response.status}`)));
    return body as T;
  }

  async loadContext(preserveUiState = false): Promise<void> {
    const id = this.validId();
    if (id === null) { this.onAccessChanged(); this.loading = false; this.error = "网络设备 ID 无效"; return; }
    const sameDevice = preserveUiState && this.device?.id === id, version = ++this.contextVersion;
    if (!sameDevice) {
      this.device = null; this.relations = []; this.backups = []; this.backupSchedule = null; this.selectedBackup = null;
      this.hertzbeatBound = false; this.interfaces = []; ++this.interfaceRequest; this.interfacesError = ''; this.interfacesLoading = false;
      this.interfaceSearch = ''; this.interfaceStatus = ''; this.backupLoading = false; this.selectedBackupLoading = false; this.scheduleSaving = false;
      this.loading = true;
    }
    void this.loadMonitoring(id, version);
    if (this.activeTab === 'interfaces') void this.loadInterfaces(id, version);
    this.error = null;
    try {
      const device = await this.json<NetworkDevice>(`/api/network-devices/${id}`);
      if (version !== this.contextVersion || id !== this.validId()) return;
      this.device = device;
      const [relations] = await Promise.allSettled([
        this.json<{ relations: NetworkDeviceRelation[] }>(`/api/network-devices/${id}/relations`),
        this.loadBackupList(),
        this.loadBackupSchedule(id),
      ]);
      if (version !== this.contextVersion || id !== this.validId()) return;
      this.relationsError = relations.status === 'rejected' ? networkDeviceError(relations.reason, '关联资源读取失败') : '';
      this.relations = relations.status === 'fulfilled' && Array.isArray(relations.value.relations) ? relations.value.relations : [];
      if (sameDevice) {
        await Promise.all([
          this.querySelector<HertzbeatKpiSummary>('hertzbeat-kpi-summary')?.refresh(true),
          this.querySelector<ResourceInvestigationLinks>('resource-investigation-links')?.refreshRecentEvents(),
        ]);
      }
    } catch (error) {
      if (version === this.contextVersion) this.error = networkDeviceError(error, '无法加载网络设备');
    } finally { if (version === this.contextVersion) this.loading = false; }
  }

  private async loadMonitoring(id: number, version: number) {
    const request = ++this.monitoringRequest;
    this.monitoring = undefined;
    const summaries = await readMonitoringSummaries('network_device', [id]).catch(() => null);
    if (version === this.contextVersion && id === this.validId() && request === this.monitoringRequest) {
      this.monitoring = summaries?.get(id) ?? null;
    }
  }

  private async loadInterfaces(id = this.validId(), version = this.contextVersion) {
    if (!id) return;
    const request = ++this.interfaceRequest, current = () => version === this.contextVersion && id === this.validId() && request === this.interfaceRequest;
    this.interfaces = []; this.interfacesLoading = true; this.interfacesError = '';
    try {
      const response = await authFetch(`/api/network-devices/${id}/interfaces`, { signal: AbortSignal.timeout(15000) });
      if (!current()) return;
      if (!response.ok) {
        if ([401, 403, 404].includes(response.status)) { this.interfacesError = '无法访问此设备的接口记录，请确认登录和查看权限'; return; }
        throw new Error();
      }
      const body = await response.json();
      if (!current()) return;
      if (!Array.isArray(body?.interfaces)) throw new Error();
      this.interfaces = body.interfaces;
    } catch { if (current()) this.interfacesError = '接口记录读取失败'; }
    finally { if (current()) this.interfacesLoading = false; }
  }

  private async loadBackupList() {
    const id = this.validId();
    if (id === null) return;
    const version = this.contextVersion, request = ++this.backupListRequest;
    const current = () => version === this.contextVersion && id === this.validId() && request === this.backupListRequest;
    this.backupsLoading = true; this.backupsError = '';
    try {
      const body = await this.json<ConfigBackupSummariesResponse>(`/api/network-devices/${id}/config-backups`);
      if (!current()) return;
      if (!Array.isArray(body?.backups) || body.backups.some(b => b?.deviceId !== id || !Number.isSafeInteger(b.id) || !Number.isSafeInteger(b.versionNo) || typeof b.contentSha256 !== 'string')) {
        throw new Error('配置备份列表返回格式异常');
      }
      this.backups = body.backups;
    } catch (err) {
      if (!current()) return;
      this.backups = []; this.backupsError = networkDeviceError(err, '配置备份读取失败');
    } finally { if (current()) this.backupsLoading = false; }
  }

  private async loadBackupSchedule(id: number) {
    const version = this.contextVersion, current = () => version === this.contextVersion && id === this.validId();
    this.scheduleLoading = true; this.scheduleError = '';
    try {
      const schedule = await this.json<BackupSchedule>(`/api/network-devices/${id}/backup-schedule`);
      if (!current()) return;
      const run = schedule?.lastRun;
      if (typeof schedule?.enabled !== 'boolean' || typeof schedule.dailyTime !== 'string' || schedule.timeZone !== 'Asia/Shanghai'
        || (run !== null && (!run || typeof run.date !== 'string' || !['running', 'success', 'failed'].includes(run.status)))) {
        throw new Error('定时备份设置返回格式异常');
      }
      this.backupSchedule = schedule;
    } catch (err) {
      if (!current()) return;
      this.backupSchedule = null; this.scheduleError = networkDeviceError(err, '无法加载定时备份设置');
    } finally { if (current()) this.scheduleLoading = false; }
  }

  private async saveBackupSchedule() {
    const id = this.validId();
    if (!hasListPermission('network_devices:backup') || id === null || !this.backupSchedule || this.scheduleSaving) return;
    const { enabled, dailyTime } = this.backupSchedule;
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(dailyTime)) { this.scheduleError = '请选择有效的每日执行时间'; return; }
    const version = this.contextVersion;
    this.scheduleSaving = true; this.scheduleError = '';
    try {
      const saved = await this.json<BackupSchedule>(`/api/network-devices/${id}/backup-schedule`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled, dailyTime }),
      });
      if (version !== this.contextVersion || id !== this.validId()) return;
      this.backupSchedule = saved;
      showToast('定时备份设置已保存', 'success');
    } catch (err) { if (version === this.contextVersion) this.scheduleError = networkDeviceError(err, '保存定时备份设置失败'); }
    finally { if (version === this.contextVersion) this.scheduleSaving = false; }
  }

  private navigateBack() {
    if (returnToResourceList('network_device') || returnToDashboard()) return;
    window.dispatchEvent(new CustomEvent("slide-navigate", { detail: { tab: "network-devices" } }));
  }

  private editSshConnection() {
    const id = this.validId();
    if (id !== null && this.device?.hasSshCredential === false && hasListPermission('network_devices:manage')) {
      returnToResourceList('network_device', { id, section: 'ssh' });
    }
  }

  private async captureBackup() {
    const id = this.validId();
    if (!hasListPermission('network_devices:backup') || id === null || !this.device || this.device.hasSshCredential === false || this.backupLoading) return;
    const version = this.contextVersion;
    this.backupLoading = true;
    try {
      const body = await this.json<ConfigBackupSummary>(`/api/network-devices/${id}/config-backups`, { method: "POST" });
      if (version !== this.contextVersion || id !== this.validId()) return;
      showToast(`配置备份 v${body.versionNo ?? "?"} 已完成`, "success");
      await this.loadBackupList();
    } catch (err) {
      if (version !== this.contextVersion || id !== this.validId()) return;
      if (this.device && err instanceof Error && err.message === 'SSH_CREDENTIAL_REQUIRED') this.device = { ...this.device, hasSshCredential: false };
      showToast(networkDeviceError(err, '配置备份失败'), 'error');
      if (err instanceof Error && err.message === 'CONFIG_BACKUP_SAVED_AUDIT_FAILED') await this.loadBackupList();
    } finally { if (version === this.contextVersion) this.backupLoading = false; }
  }

  private async openBackup(backup: ConfigBackupSummary) {
    const id = this.validId();
    if (id === null || this.selectedBackupLoading) return;
    const version = this.contextVersion;
    this.selectedBackupLoading = true;
    try {
      const detail = await this.json<ConfigBackupDetail>(`/api/network-devices/${id}/config-backups/${backup.id}`);
      if (version === this.contextVersion && id === this.validId()) this.selectedBackup = detail;
    } catch (err) { if (version === this.contextVersion) showToast(networkDeviceError(err, '无法打开备份'), "error"); }
    finally { if (version === this.contextVersion) this.selectedBackupLoading = false; }
  }

  private renderInterfaces() {
    const q = this.interfaceSearch.trim().toLowerCase();
    const rows = this.interfaces.filter(r => (!this.interfaceStatus || r.operStatus === this.interfaceStatus) && `${r.ifName} ${r.ifAlias ?? ''} ${r.ifIndex}`.toLowerCase().includes(q));
    return html`<app-card><h2 slot="header">网络接口</h2><div class="interface-filters">
      <label>名称或别名 <input aria-label="接口名称或别名" .value=${this.interfaceSearch} @input=${(e: Event) => (this.interfaceSearch = (e.target as HTMLInputElement).value)}></label>
      <label>运行状态 <select aria-label="接口运行状态" .value=${this.interfaceStatus} @change=${(e: Event) => (this.interfaceStatus = (e.target as HTMLSelectElement).value)}><option value="">不限</option>${[...new Set([...this.interfaces.map(r => r.operStatus), this.interfaceStatus].filter(Boolean))].map(v => html`<option value=${v}>${OPER_STATUS_LABELS[v] ?? v}</option>`)}</select></label>
      <button aria-busy=${String(this.interfacesLoading)} class="btn btn-refresh" ?disabled=${this.interfacesLoading} @click=${() => this.loadInterfaces()}>${this.interfacesError ? "重试读取接口" : "刷新接口"}</button>
    </div>${!this.interfacesLoading && !this.interfacesError ? html`<p class="meta">显示 ${rows.length} / ${this.interfaces.length} 个已保存接口。${this.hertzbeatBound ? '实测指标见「监控数据」。' : ''}最后发现时间不代表当前在线。</p>` : nothing}
      ${this.interfacesError ? html`<p role="alert" class="error">${this.interfacesError}</p>`
        : this.interfacesLoading ? html`<p role="status">正在读取接口…</p>`
        : rows.length ? html`<app-data-table tabindex="0" role="region" aria-label="接口列表，可横向滚动" .dense=${true} .columns=${[{ key: 'name', label: '接口 / 别名' }, { key: 'status', label: '管理 / 运行状态（发现时）' }, { key: 'speed', label: '标称容量' }, { key: 'seen', label: '最后发现' }, { key: 'actions', label: '操作' }]} .rows=${rows.map(r => ({
            name: html`<strong>${r.ifName}</strong><div>${r.ifAlias || '无别名'} · #${r.ifIndex}</div>`,
            status: `${ADMIN_STATUS_LABELS[r.adminStatus] ?? r.adminStatus} / ${OPER_STATUS_LABELS[r.operStatus] ?? r.operStatus}`,
            speed: r.speedBps === null ? '未知' : `${r.speedBps} bit/s`,
            seen: r.lastSeenAt ? html`<time datetime=${r.lastSeenAt}>${new Date(r.lastSeenAt).toLocaleString('zh-CN')}</time>` : '未知',
            actions: html`<button class="btn-ghost" type="button" @click=${() => this.setDetailTab('metrics')}>查看指标</button>`,
          }))}></app-data-table>`
        : html`<app-empty-state title=${this.interfaces.length ? '没有匹配的接口' : '设备没有已保存的接口记录'} description="接口记录缺失不代表设备没有接口，也不能推断设备健康。"></app-empty-state>`}
    </app-card>`;
  }

  private renderRelations() {
    if (this.relationsError) return html`<app-card><p role="alert">${this.relationsError}</p><button class="btn btn-refresh" @click=${this.loadContext}>重试关联资源</button></app-card>`;
    const columns = [{ key: "source", label: "源资源" }, { key: "target", label: "目标资源" }, { key: "type", label: "关系" }, { key: "provenance", label: "来源" }, { key: "valid", label: "有效期至" }];
    const rows = this.relations.map(r => ({
      source: `${networkDeviceLabel(r.source.type)}#${r.source.id}`, target: `${networkDeviceLabel(r.target.type)}#${r.target.id}`,
      type: networkDeviceLabel(r.relationType), provenance: networkDeviceLabel(r.provenance),
      valid: r.validUntil ? new Date(r.validUntil).toLocaleString() : "当前有效",
    }));
    return html`<app-card><span slot="header">关联资源（${this.relations.length}）</span>${rows.length ? html`<app-data-table .columns=${columns} .rows=${rows}></app-data-table>` : html`<app-empty-state title="暂无关联资源" description="将此设备关联到服务器，可通过服务器关系查看受影响的数据库。" icon="link"></app-empty-state>`}</app-card>`;
  }

  private renderBackups() {
    const latest = this.backups[0];
    const columns = [{ key: "version", label: "版本" }, { key: "collected", label: `备份时间 · ${backupTimeZone}` }, { key: "size", label: "大小" }, { key: "hash", label: "SHA-256" }, { key: "redaction", label: "脱敏状态" }, { key: "action", label: "操作", textAlign: "center" }];
    const rows = this.backups.map(b => ({
      version: `v${b.versionNo}`, collected: formatBackupTime(b.collectedAt),
      size: Number.isFinite(b.sizeBytes) ? `${(b.sizeBytes / 1024).toFixed(1)} KB` : '未知',
      hash: `${b.contentSha256.slice(0, 12)}…`,
      redaction: html`<app-badge variant=${b.redactionStatus === "redacted" ? "ok" : "warn"}>${networkDeviceLabel(b.redactionStatus)}</app-badge>`,
      action: html`<button class="btn" type="button" @click=${() => this.openBackup(b)}>查看摘要</button>`,
    }));
    return html`<app-card><span slot="header" tabindex="-1" id="backup-list-heading">加密配置备份</span>
      ${this.backupsLoading ? html`<p role="status">正在读取配置备份…</p>`
        : this.backupsError ? html`<p role="alert">最近保存的版本未知。 ${this.backupsError}</p><button class="btn btn-refresh" type="button" @click=${() => { this.querySelector<HTMLElement>('#backup-list-heading')?.focus(); void this.loadBackupList(); }}>重试备份列表</button>`
        : latest ? html`<p class="meta">最近保存的版本：v${latest.versionNo} · ${formatBackupTime(latest.collectedAt)} ${backupTimeZone}</p><p class="backup-note">备份内容加密保存，预览已脱敏。</p><app-data-table .columns=${columns} .rows=${rows} dense></app-data-table>`
        : html`<app-empty-state title="暂无配置备份" icon="archive"></app-empty-state>`}
    </app-card>`;
  }

  private renderBackupSchedule() {
    const schedule = this.backupSchedule, canBackup = hasListPermission('network_devices:backup');
    let lastRunSummary = schedule ? '暂无运行记录' : '结果与时间未知';
    if (schedule?.lastRun) {
      const { date, status, errorCode } = schedule.lastRun;
      const outcome = errorCode === 'CONFIG_BACKUP_RESULT_UNCONFIRMED'
        ? networkDeviceError(errorCode) : [networkDeviceLabel(status), errorCode && networkDeviceError(errorCode)].filter(Boolean).join(' · ');
      lastRunSummary = `${date} ${backupTimeZone} · ${outcome}`;
    }
    const backupTitle = canBackup ? '保存定时设置' : '需要 network_devices:backup 权限';
    return html`<app-card><span slot="header" tabindex="-1" id="backup-schedule-heading">每日定时备份</span>
      ${this.scheduleLoading ? html`<p role="status">正在读取定时备份设置…</p>` : html`<p class="meta">最近自动备份：${lastRunSummary}</p>`}
      <p class="backup-note">默认每天 00:00（北京时间）执行。服务恢复时补做当天到期任务；当天已执行过则不重复，修改时间从下次未执行的日期生效。</p>
      ${this.device?.hasSshCredential === false ? html`<p class="backup-note">尚未配置 SSH 凭据，配置备份暂不可用。${hasListPermission('network_devices:manage') ? html`<button class="btn" type="button" @click=${this.editSshConnection}>配置 SSH 连接</button>` : '请联系有网络设备管理权限的人员配置。'}</p>` : nothing}
      ${schedule ? html`<form @submit=${(e: SubmitEvent) => { e.preventDefault(); void this.saveBackupSchedule(); }}>
        <app-form-field label="自动备份"><input aria-label="启用每日定时备份" type="checkbox" .checked=${schedule.enabled} .disabled=${this.scheduleSaving || !canBackup} title=${backupTitle} @change=${(e: Event) => { this.backupSchedule = { ...schedule, enabled: (e.target as HTMLInputElement).checked }; }}></app-form-field>
        <app-form-field label="每日执行时间" hint=${backupTimeZone} .required=${true}><input aria-label="每日执行时间" type="time" step="60" required .value=${schedule.dailyTime} .disabled=${this.scheduleSaving || !canBackup} title=${backupTitle} @input=${(e: Event) => { this.backupSchedule = { ...this.backupSchedule!, dailyTime: (e.target as HTMLInputElement).value }; }}></app-form-field>
        <button type="submit" class="btn-primary" .disabled=${this.scheduleSaving || !canBackup} title=${backupTitle}>${this.scheduleSaving ? '保存中…' : '保存定时设置'}</button>
      </form>` : nothing}
      ${this.scheduleError ? html`<p role="alert" class="error">${this.scheduleError}</p>${!schedule ? html`<button class="btn btn-refresh" type="button" @click=${() => { const id = this.validId(); if (id === null) return; this.querySelector<HTMLElement>('#backup-schedule-heading')?.focus(); void this.loadBackupSchedule(id); }}>重新加载定时设置</button>` : nothing}` : nothing}
    </app-card>`;
  }

  render() {
    const id = this.validId(), activeTab = normalizeDetailTab(this.activeTab), tabs = [{ key: 'metrics', label: '监控数据' }, ...networkDetailTabs];
    const monitor = monitoringPresentation(this.monitoring);
    const metaParts = this.device ? [
      `${this.device.host}:${this.device.snmp_port}`,
      [this.device.vendor === 'cisco' ? 'Cisco' : 'Huawei', this.device.model].filter(Boolean).join(' '),
      this.device.os_version || '',
      monitor.sampleAt ? `最近有效样本 ${evidenceTime(monitor.sampleAt)}${monitor.sampleState === 'stale' ? ' · 已过期' : ''}` : '',
    ].filter(Boolean) : [];
    const backupDisabledReason = !hasListPermission('network_devices:backup') ? '需要 network_devices:backup 权限'
      : this.device?.hasSshCredential === false ? '请在配置备份页签查看 SSH 配置要求' : '';
    return html`<style>
      ${resourceDetailHeaderStyles.cssText}
      network-device-detail{display:block;min-width:0}network-device-detail h2{margin:0;font-size:16px}network-device-detail p,network-device-detail dd,network-device-detail app-data-table{overflow-wrap:anywhere}
      network-device-detail .interface-filters{display:flex;flex-wrap:wrap;gap:var(--space-sm);align-items:end}
      network-device-detail .interface-filters label{display:grid;gap:var(--space-xs);max-width:100%;font-size:12px}
      network-device-detail .interface-filters input,network-device-detail .interface-filters select{min-width:0;max-width:100%;box-sizing:border-box;background:var(--card);color:var(--text);padding:var(--space-sm);border:1px solid var(--border);border-radius:var(--radius-sm)}
      network-device-detail .page{display:grid;grid-template-columns:minmax(0,1fr);gap:var(--space-lg);min-width:0;width:100%}
      network-device-detail .page>*{min-width:0;max-width:100%}
      network-device-detail .meta{font-size:12px;white-space:normal;margin-top:var(--space-xs);color:var(--muted);overflow-wrap:anywhere}
      network-device-detail .page app-data-table{display:block;max-width:100%;overflow-x:auto}
      network-device-detail .page app-data-table .data-table{min-width:640px}
      network-device-detail .page app-data-table .data-table th:nth-child(3),network-device-detail .page app-data-table .data-table td:nth-child(3),network-device-detail .page app-data-table .data-table th:nth-child(6),network-device-detail .page app-data-table .data-table td:nth-child(6){display:table-cell}
      network-device-detail .backup-note{color:var(--muted);font-size:var(--text-sm);margin-bottom:var(--space-md)}
      network-device-detail .loading,network-device-detail .error{padding:var(--space-xl);text-align:center;color:var(--muted)}network-device-detail .error{color:var(--danger)}
      network-device-detail .preview{white-space:pre-wrap;overflow:auto;max-height:55vh;background:var(--bg-elevated);border:1px solid var(--border);padding:var(--space-md);border-radius:var(--radius-sm);font-family:var(--font-mono,monospace);font-size:var(--text-xs)}
    </style>
    ${id === null ? html`<div class="error">网络设备 ID 无效</div>`
      : this.loading ? html`<div class="loading" role="status">正在加载设备数据…</div>`
      : this.error ? html`<div class="error" role="alert">${this.error}<br><button class="btn" @click=${this.navigateBack}>返回列表</button><button class="btn" type="button" @click=${() => this.loadContext(false)}>重试</button></div>`
      : this.device ? html`<div class="page">
        <div class="rd-header" style="margin-bottom:0;">
          <div class="rd-header__top">
            <div class="rd-header__identity">
              <button class="rd-back-btn" type="button" @click=${this.navigateBack} title="返回网络设备列表" aria-label="返回列表">${icons["chevron-left"]}</button>
              <div class="rd-title-block">
                <div class="rd-title-row"><h1 class="rd-title">${this.device.label || this.device.name}</h1><app-badge title=${monitor.reason} variant=${monitor.variant}>${monitor.label}</app-badge></div>
                <div class="rd-meta">${metaParts.join(' · ')}</div>
              </div>
            </div>
            <div class="rd-actions">
              <button class="btn-primary" type="button" @click=${this.captureBackup} .disabled=${this.backupLoading || Boolean(backupDisabledReason)} title=${backupDisabledReason || '立即备份'}>${icons.save} ${this.backupLoading ? "备份中…" : "立即备份"}</button>
              <button class="btn btn-refresh" type="button" @click=${() => this.loadContext(true)} .disabled=${this.backupLoading || this.scheduleSaving}>刷新</button>
            </div>
          </div>
          <div class="rd-tabs-bar">
            <div class="rd-tabs" @keydown=${detailTabKeydown} role="tablist" aria-label="网络设备详情页签">
              ${repeat(tabs, t => t.key, t => html`<button role="tab" aria-selected=${String(activeTab === t.key)} class="rd-tab ${activeTab === t.key ? "active" : ""}" type="button" @click=${() => { if (t.key !== activeTab) this.setDetailTab(t.key); }}>${t.label}</button>`)}
            </div>
            <resource-investigation-links .monitoringEvents=${true} resourceType="network_device" .resourceId=${id}></resource-investigation-links>
          </div>
        </div>
        <hertzbeat-kpi-summary .resourceKind=${'network-device'} .resourceId=${id} .active=${activeTab === 'metrics'} .hertzbeat=${this.device.hertzbeat ?? null} .canManage=${hasListPermission('network_devices:manage')} @hertzbeat-binding=${(e: CustomEvent<boolean>) => { this.hertzbeatBound = e.detail; }} @hertzbeat-updated=${(e: Event) => { e.preventDefault(); void this.loadContext(true); }}></hertzbeat-kpi-summary>
        ${this.activeTab === 'interfaces' ? this.renderInterfaces() : this.activeTab === "relations" ? this.renderRelations() : this.activeTab === 'backups' ? html`${this.renderBackupSchedule()}${this.renderBackups()}` : nothing}
      </div>` : nothing}
    ${this.selectedBackup ? html`<app-dialog .open=${true} size="xl" title=${`配置备份 v${this.selectedBackup.versionNo}`} @app-dialog-close=${() => (this.selectedBackup = null)}><p class="meta">备份时间 ${formatBackupTime(this.selectedBackup.collectedAt)} ${backupTimeZone} · SHA-256 ${this.selectedBackup.contentSha256}</p><pre class="preview">${this.selectedBackup.preview}</pre><div slot="footer"><button class="btn" type="button" @click=${() => (this.selectedBackup = null)}>关闭</button></div></app-dialog>` : nothing}`;
  }
}
