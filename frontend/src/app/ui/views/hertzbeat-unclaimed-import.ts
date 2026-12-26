import { LitElement, css, html, nothing, type PropertyValues } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { authFetch } from '../../../api/index.js';
import type { DatabaseInstance, HertzBeatResourceSummary, NetworkDevice } from '../../../api/generated/public-api.js';
import { icons } from '../../../icons.js';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.ts';
import { sharedSettingsPanelStyles } from '../../styles/shared-view-styles.ts';
import { permissionMatches } from '../settings-navigation.ts';
import '../components/app-badge.ts';
import '../components/app-card.js';
import '../components/hertzbeat-adopt-dialog.js';
import type { AdoptExistingResource } from '../components/hertzbeat-adopt-dialog.js';
import {
  fetchHertzBeatUnclaimedCounts, formatUnclaimedCountHint, isHertzBeatBound,
  type HertzBeatResourceKind, type HertzBeatUnclaimedCounts,
} from '../components/hertzbeat-resource-helpers.js';

interface ImportKindMeta { kind: HertzBeatResourceKind; label: string; appsHint: string; listUrl: string; viewPermission: string; }
interface RawServerSummary { id: number; host: string; port?: number; label?: string | null; hertzbeat?: HertzBeatResourceSummary; }

const IMPORT_KINDS: readonly ImportKindMeta[] = [
  { kind: 'instance', label: '数据库实例', appsHint: 'MySQL、PostgreSQL、Oracle、达梦', listUrl: '/api/database/instances', viewPermission: 'instance:view' },
  { kind: 'server', label: '服务器', appsHint: 'Linux、Ubuntu、CentOS', listUrl: '/api/servers', viewPermission: 'servers:view' },
  { kind: 'network-device', label: '网络设备', appsHint: 'Huawei 交换机、SNMP IF-MIB', listUrl: '/api/network-devices', viewPermission: 'network_devices:view' },
] as const;

const hasAdmin = (perms: Set<string> | null) => Boolean(perms && (perms.has('*') || perms.has('admin:*')));
const canManageKind = (perms: Set<string> | null, kind: HertzBeatResourceKind) => {
  if (!perms) return false;
  if (hasAdmin(perms)) return true;
  if (kind === 'instance') return permissionMatches(perms, 'instance:create') && permissionMatches(perms, 'instance:manage');
  return permissionMatches(perms, kind === 'server' ? 'servers:manage' : 'network_devices:manage');
};
const canViewKind = (perms: Set<string> | null, perm: string) =>
  Boolean(perms && (hasAdmin(perms) || perms.has('*:view') || permissionMatches(perms, perm)));

@customElement('hertzbeat-unclaimed-import')
export class HertzbeatUnclaimedImport extends LitElement {
  @property({ attribute: false }) permissions: Set<string> | null = null;
  @property({ type: Boolean }) enabled = false;

  @state() private counts: HertzBeatUnclaimedCounts | null = null;
  @state() private loadingCounts = false;
  @state() private countsUnavailable = false;
  @state() private dialogOpen = false;
  @state() private dialogKind: HertzBeatResourceKind = 'instance';
  @state() private existingResources: AdoptExistingResource[] = [];
  @state() private openingKind: HertzBeatResourceKind | null = null;

  private countsSeq = 0;
  private openSeq = 0;
  private countsAbort: AbortController | null = null;
  private openAbort: AbortController | null = null;
  private lastLoadKey = '';

  static override styles = [sharedBtnStyles, sharedSettingsPanelStyles, css`
    :host { display: block; min-width: 0; color: var(--text); }
    .intro { margin: 0 0 var(--space-md); font-size: var(--text-sm); color: var(--muted); line-height: 1.6; }
    .note { margin: 0; padding: var(--space-sm) var(--space-md); border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--bg-elevated); font-size: var(--text-sm); color: var(--muted); line-height: 1.6; }
    .kind-list { display: grid; gap: var(--space-sm); }
    .kind-row { display: flex; align-items: center; justify-content: space-between; gap: var(--space-md); padding: var(--space-sm) var(--space-md); border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--bg-elevated); flex-wrap: wrap; }
    .kind-info { display: grid; gap: 2px; min-width: 0; flex: 1 1 220px; }
    .kind-title { display: inline-flex; align-items: center; gap: var(--space-xs); flex-wrap: wrap; font-size: var(--text-md); font-weight: 600; color: var(--text-strong); }
    .kind-hint { font-size: var(--text-xs); color: var(--muted); }
    .kind-actions { display: flex; align-items: center; gap: var(--space-sm); flex-shrink: 0; }
    .count-badge::before { display: none; }
    .count-badge { font-variant-numeric: tabular-nums; }
  `];

  private get manageableKinds(): ImportKindMeta[] { return IMPORT_KINDS.filter((m) => canManageKind(this.permissions, m.kind)); }
  private get loadKey(): string { return `${this.enabled ? '1' : '0'}:${this.manageableKinds.map((m) => m.kind).join(',')}`; }

  override disconnectedCallback(): void {
    this.countsSeq++; this.openSeq++;
    this.countsAbort?.abort(); this.countsAbort = null;
    this.openAbort?.abort(); this.openAbort = null;
    super.disconnectedCallback();
  }

  override updated(changed: PropertyValues): void {
    if ((changed.has('enabled') || changed.has('permissions')) && this.loadKey !== this.lastLoadKey) {
      this.lastLoadKey = this.loadKey;
      void this.reload();
    }
  }

  async reload(): Promise<void> {
    this.countsAbort?.abort(); this.countsAbort = null;
    const seq = ++this.countsSeq;
    if (!this.enabled || this.manageableKinds.length === 0) {
      this.counts = null; this.loadingCounts = false; this.countsUnavailable = false;
      return;
    }
    const controller = new AbortController();
    this.countsAbort = controller; this.loadingCounts = true; this.countsUnavailable = false;
    try {
      const counts = await fetchHertzBeatUnclaimedCounts(controller.signal);
      if (seq !== this.countsSeq || !this.isConnected) return;
      this.counts = counts;
      this.countsUnavailable = counts === null;
    } finally { if (seq === this.countsSeq) this.loadingCounts = false; }
  }

  private async fetchExistingResources(meta: ImportKindMeta, signal: AbortSignal): Promise<AdoptExistingResource[]> {
    if (!canViewKind(this.permissions, meta.viewPermission)) return [];
    try {
      const response = await authFetch(meta.listUrl, { signal });
      const data = response.ok ? await response.json().catch(() => null) : null;
      if (!Array.isArray(data)) return [];
      if (meta.kind === 'instance') {
        return (data as DatabaseInstance[]).map((i) => ({ id: i.id, name: i.name, host: i.host, port: i.port, dbType: i.db_type, bound: isHertzBeatBound(i.hertzbeat as HertzBeatResourceSummary | undefined) }));
      }
      if (meta.kind === 'server') {
        return (data as RawServerSummary[]).map((s) => ({ id: s.id, name: s.label?.trim() || s.host, host: s.host, port: s.port ?? 22, bound: isHertzBeatBound(s.hertzbeat) }));
      }
      return (data as NetworkDevice[]).map((d) => ({ id: d.id, name: d.label || d.name, host: d.host, port: d.snmp_port, vendor: d.vendor, bound: isHertzBeatBound(d.hertzbeat) }));
    } catch { return []; }
  }

  private async openImportDialog(meta: ImportKindMeta): Promise<void> {
    if (!this.enabled || this.openingKind !== null) return;
    this.openAbort?.abort();
    const controller = new AbortController();
    this.openAbort = controller;
    const seq = ++this.openSeq;
    this.openingKind = meta.kind;
    try {
      const existing = await this.fetchExistingResources(meta, controller.signal);
      if (seq !== this.openSeq || !this.isConnected) return;
      this.dialogKind = meta.kind; this.existingResources = existing; this.dialogOpen = true;
    } finally { if (seq === this.openSeq) this.openingKind = null; }
  }

  private handleAdopted(): void {
    void this.reload();
    this.dispatchEvent(new CustomEvent('hertzbeat-adopted', { bubbles: true, composed: true }));
  }

  override render() {
    const kinds = this.manageableKinds;
    const totalUnclaimed = kinds.reduce((sum, meta) => sum + (this.counts?.[meta.kind]?.total ?? 0), 0);
    return html`
      <app-card>
        <div slot="header" class="card-head">
          <div class="card-head__left">
            <span>未纳管监控导入</span>
            ${this.enabled && totalUnclaimed > 0 ? html`<app-badge class="count-badge" variant="info">${totalUnclaimed} 项待认领</app-badge>` : nothing}
          </div>
        </div>
        <p class="intro">将在 HertzBeat 中已存在但尚未绑定 Slide 资源的监控任务认领为 Slide 资产（新建或关联已有资源），或直接清理无用的远端残留任务。</p>
        ${!this.enabled ? html`<p class="note" role="note">启用并保存上方 HertzBeat 集成配置后，可在此查看并导入未纳管监控任务。</p>`
          : kinds.length === 0 ? html`<p class="note" role="note">当前账号缺少数据库、服务器或网络设备的管理权限，无法导入未纳管监控任务。</p>`
          : html`<div class="kind-list">${kinds.map((meta) => {
            const count = this.counts?.[meta.kind] ?? null, hint = formatUnclaimedCountHint(count), busy = this.openingKind === meta.kind;
            return html`<div class="kind-row" data-import-kind=${meta.kind}>
              <div class="kind-info">
                <div class="kind-title"><span>${meta.label}</span>${count && count.total > 0 ? html`<app-badge class="count-badge" variant="info" title=${hint}>${count.total}</app-badge>` : nothing}</div>
                <span class="kind-hint">支持 ${meta.appsHint}${hint ? ` · ${hint}` : this.countsUnavailable ? ' · 暂未获取未认领统计' : ''}</span>
              </div>
              <div class="kind-actions">
                <button type="button" class="btn" data-action="open-import" data-kind=${meta.kind} title=${hint || `从 HertzBeat 导入${meta.label}`} ?disabled=${this.openingKind !== null} @click=${() => void this.openImportDialog(meta)}>
                  ${icons.download} ${busy ? '准备中…' : `导入${meta.label}`}
                </button>
              </div>
            </div>`;
          })}</div>`}
      </app-card>
      <hertzbeat-adopt-dialog .open=${this.dialogOpen} .resourceKind=${this.dialogKind} .existingResources=${this.existingResources}
        @close=${() => { this.dialogOpen = false; }} @adopted=${() => this.handleAdopted()} @unclaimed-deleted=${() => void this.reload()}></hertzbeat-adopt-dialog>
    `;
  }
}

if (!customElements.get('hertzbeat-unclaimed-import')) customElements.define('hertzbeat-unclaimed-import', HertzbeatUnclaimedImport);
