import { LitElement, css, html, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { authFetch } from '../../../api/index.js';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.ts';
import { sharedFieldStyles } from '../../styles/shared-field-styles.ts';
import './app-badge.ts';
import './app-dialog.js';
import './app-empty-state.js';
import './app-form-field.js';
import { showToast } from './app-toast-container.js';
import { formatHertzBeatSyncError, type HertzBeatResourceKind } from './hertzbeat-resource-helpers.js';

export interface UnclaimedMonitorItem {
  monitorId: number;
  app: string;
  resourceKind: HertzBeatResourceKind;
  name: string;
  instance: string;
  status: number;
  intervals: number;
  hasSlideOwner?: boolean;
  candidates: Array<{ id: number; name: string; host: string; port: number }>;
}

export interface AdoptExistingResource {
  id: number;
  name: string;
  host: string;
  port: number;
  bound?: boolean;
  dbType?: string;
  vendor?: string;
}

const KIND_LABELS: Record<HertzBeatResourceKind, string> = {
  instance: '数据库实例',
  server: '服务器',
  'network-device': '网络设备',
};

function dbTypeForApp(app: string): string | null {
  if (app === 'dm') return 'dameng';
  if (app === 'mysql' || app === 'postgresql' || app === 'oracle') return app;
  return null;
}

function isDockerAliasInstance(instance: string): boolean {
  const lower = instance.toLowerCase();
  return lower.includes('host.docker.internal') || lower.includes('localhost') || lower.includes('127.0.0.1');
}

@customElement('hertzbeat-adopt-dialog')
export class HertzbeatAdoptDialog extends LitElement {
  @property({ type: Boolean }) open = false;
  @property() resourceKind: HertzBeatResourceKind = 'instance';
  @property({ attribute: false }) existingResources: AdoptExistingResource[] = [];

  @state() private includePaused = false;
  @state() private loading = false;
  @state() private loadError = '';
  @state() private items: UnclaimedMonitorItem[] = [];
  @state() private selectedMonitorId: number | null = null;
  @state() private mode: 'create' | 'link' = 'create';
  @state() private targetResourceId = '';
  @state() private name = '';
  @state() private host = '';
  @state() private port = '';
  @state() private environment: 'development' | 'testing' | 'staging' | 'production' = 'production';
  @state() private vendor: '' | 'huawei' | 'cisco' = '';
  @state() private submitting = false;
  @state() private submitError = '';
  @state() private deleteTarget: UnclaimedMonitorItem | null = null;
  @state() private deleting = false;
  @state() private deleteError = '';

  private requestSeq = 0;
  private abortController: AbortController | null = null;

  static override styles = [sharedFieldStyles, sharedBtnStyles, css`
    .toolbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--space-sm);
      flex-wrap: wrap;
      margin-bottom: var(--space-md);
    }
    .toggle {
      display: inline-flex;
      align-items: center;
      gap: var(--space-xs);
      font-size: var(--text-sm);
      color: var(--text);
      cursor: pointer;
    }
    .monitor-list {
      display: grid;
      gap: var(--space-xs);
      max-height: 240px;
      overflow-y: auto;
      padding: var(--space-xs);
      border: 1px solid var(--border);
      border-radius: var(--radius-md);
      background: var(--bg-elevated);
      margin-bottom: var(--space-md);
    }
    .monitor-row {
      display: flex;
      align-items: center;
      gap: var(--space-sm);
      padding: var(--space-sm) var(--space-md);
      border: 1px solid transparent;
      border-radius: var(--radius-sm);
      background: var(--card);
      text-align: left;
      width: 100%;
      box-sizing: border-box;
      font: inherit;
      color: var(--text);
    }
    .monitor-row:hover { border-color: var(--border-strong); }
    .monitor-row--selected {
      border-color: var(--accent);
      background: var(--accent-subtle);
    }
    .monitor-select {
      display: flex;
      align-items: flex-start;
      gap: var(--space-sm);
      min-width: 0;
      flex: 1;
      cursor: pointer;
    }
    .monitor-select input[type="radio"] { margin-top: 3px; flex-shrink: 0; }
    .monitor-delete-btn { flex-shrink: 0; }
    .monitor-body { display: grid; gap: 2px; min-width: 0; flex: 1; }
    .monitor-title {
      display: flex;
      align-items: center;
      gap: var(--space-xs);
      flex-wrap: wrap;
      font-weight: 600;
      color: var(--text-strong);
      font-size: var(--text-sm);
    }
    .monitor-meta {
      font-size: var(--text-xs);
      color: var(--muted);
      overflow-wrap: anywhere;
    }
    .config-panel {
      display: grid;
      gap: var(--space-md);
      padding: var(--space-md);
      border: 1px solid var(--border);
      border-radius: var(--radius-md);
      background: var(--bg-elevated);
    }
    .mode-switch {
      display: flex;
      gap: var(--space-md);
      flex-wrap: wrap;
    }
    .mode-option {
      display: inline-flex;
      align-items: center;
      gap: var(--space-xs);
      font-size: var(--text-sm);
      font-weight: 500;
      color: var(--text-strong);
      cursor: pointer;
    }
    .field-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: var(--space-md);
    }
    .field-grid--full { grid-column: 1 / -1; }
    .field-grid app-form-field { margin-bottom: 0; }
    input[type="text"], input[type="number"], select {
      box-sizing: border-box;
      width: 100%;
      min-width: 0;
      padding: var(--space-sm) var(--space-md);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--card);
      color: var(--text-strong);
      font: inherit;
    }
    .hint {
      margin: 0;
      font-size: var(--text-xs);
      color: var(--muted);
      line-height: 1.5;
    }
    .error-banner {
      padding: var(--space-sm) var(--space-md);
      border: 1px solid color-mix(in srgb, var(--danger) 40%, transparent);
      border-radius: var(--radius-sm);
      background: var(--danger-subtle);
      color: var(--danger);
      font-size: var(--text-sm);
      overflow-wrap: anywhere;
    }
    .delete-confirm-body {
      display: grid;
      gap: var(--space-md);
      font-size: var(--text-sm);
      color: var(--text);
      line-height: 1.5;
    }
    .delete-confirm-body p { margin: 0; }
    .delete-confirm-warning {
      color: var(--danger);
      font-weight: 600;
    }
    .delete-confirm-remnant {
      padding: var(--space-sm) var(--space-md);
      border: 1px solid color-mix(in srgb, var(--warn) 35%, transparent);
      border-radius: var(--radius-sm);
      background: var(--warn-subtle);
      color: var(--warn);
      font-size: var(--text-xs);
      line-height: 1.5;
    }
    .delete-confirm-summary {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr);
      gap: var(--space-xs) var(--space-md);
      margin: 0;
      padding: var(--space-sm) var(--space-md);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--bg-elevated);
      font-size: var(--text-xs);
    }
    .delete-confirm-summary dt {
      color: var(--muted);
      font-weight: 500;
      white-space: nowrap;
    }
    .delete-confirm-summary dd {
      margin: 0;
      color: var(--text-strong);
      overflow-wrap: anywhere;
    }
    .loading-state {
      padding: var(--space-xl);
      text-align: center;
      color: var(--muted);
      font-size: var(--text-sm);
    }
    .footer-actions {
      display: flex;
      justify-content: flex-end;
      gap: var(--space-sm);
      width: 100%;
    }
    @media (max-width: 640px) {
      .field-grid { grid-template-columns: minmax(0, 1fr); }
    }
  `];

  override disconnectedCallback(): void {
    this.requestSeq++;
    this.abortController?.abort();
    this.abortController = null;
    super.disconnectedCallback();
  }

  override willUpdate(changed: Map<string, unknown>): void {
    if (changed.has('open') && this.open && !changed.get('open')) {
      this.includePaused = false;
      this.submitError = '';
      this.deleteTarget = null;
      this.deleteError = '';
      this.deleting = false;
      this.selectedMonitorId = null;
      void this.loadUnclaimed();
    } else if (changed.has('open') && !this.open && changed.get('open')) {
      this.requestSeq++;
      this.abortController?.abort();
      this.abortController = null;
      this.deleteTarget = null;
      this.deleteError = '';
      this.deleting = false;
    } else if (changed.has('resourceKind') && this.open) {
      this.submitError = '';
      this.deleteTarget = null;
      this.deleteError = '';
      this.deleting = false;
      this.selectedMonitorId = null;
      void this.loadUnclaimed();
    }
  }

  private get selectedItem(): UnclaimedMonitorItem | null {
    return this.items.find((item) => item.monitorId === this.selectedMonitorId) ?? null;
  }

  private selectItem(item: UnclaimedMonitorItem): void {
    this.selectedMonitorId = item.monitorId;
    this.submitError = '';
    this.name = item.name || `${item.app}-${item.monitorId}`;
    this.host = '';
    this.port = '';
    this.vendor = item.app === 'huawei_switch' ? 'huawei' : '';
    const compatible = this.compatibleExistingResources(item);
    const matchingCandidate = item.candidates.find((c) => compatible.some((res) => res.id === c.id));
    if (matchingCandidate) {
      this.mode = 'link';
      this.targetResourceId = String(matchingCandidate.id);
    } else if (compatible.length > 0 && this.mode === 'link') {
      this.targetResourceId = String(compatible[0].id);
    } else {
      this.mode = 'create';
      this.targetResourceId = compatible[0] ? String(compatible[0].id) : '';
    }
  }

  private compatibleExistingResources(item: UnclaimedMonitorItem): AdoptExistingResource[] {
    const candidateIds = new Set(item.candidates.map((c) => c.id));
    const expectedDbType = this.resourceKind === 'instance' ? dbTypeForApp(item.app) : null;
    const expectedVendor = this.resourceKind === 'network-device' && item.app === 'huawei_switch' ? 'huawei' : null;
    const byId = new Map<number, AdoptExistingResource>();
    for (const res of this.existingResources) {
      if (res.bound) continue;
      if (expectedDbType && res.dbType && res.dbType !== expectedDbType) continue;
      if (expectedVendor && res.vendor && res.vendor !== expectedVendor) continue;
      byId.set(res.id, res);
    }
    for (const c of item.candidates) {
      if (!byId.has(c.id)) {
        byId.set(c.id, { id: c.id, name: c.name, host: c.host, port: c.port, bound: false });
      }
    }
    return [...byId.values()].sort((a, b) => Number(candidateIds.has(b.id)) - Number(candidateIds.has(a.id)));
  }

  private async loadUnclaimed(): Promise<void> {
    this.abortController?.abort();
    const controller = new AbortController();
    this.abortController = controller;
    const seq = ++this.requestSeq;
    this.loading = true;
    this.loadError = '';
    try {
      const response = await authFetch(`/api/monitoring/hertzbeat/unclaimed?includePaused=${this.includePaused ? 'true' : 'false'}`, {
        signal: controller.signal,
      });
      const body = await response.json().catch(() => null) as { items?: unknown; error?: string } | null;
      if (seq !== this.requestSeq || !this.open) return;
      if (!response.ok || !body || !Array.isArray(body.items)) {
        this.loadError = formatHertzBeatSyncError(body?.error, '读取未认领监控任务失败');
        this.items = [];
        return;
      }
      const filtered = (body.items as UnclaimedMonitorItem[]).filter((item) => item && item.resourceKind === this.resourceKind);
      this.items = filtered;
      if (filtered.length > 0) {
        const keep = filtered.find((item) => item.monitorId === this.selectedMonitorId);
        if (!keep) {
          this.selectItem(filtered[0]);
        } else {
          // Preserve user-typed create fields; only repair targetResourceId if no longer in options.
          const compatible = this.compatibleExistingResources(keep);
          if (this.mode === 'link' && !compatible.some((r) => String(r.id) === this.targetResourceId)) {
            this.targetResourceId = compatible[0] ? String(compatible[0].id) : '';
          }
        }
      } else {
        this.selectedMonitorId = null;
      }
    } catch {
      if (seq !== this.requestSeq || controller.signal.aborted) return;
      this.loadError = '无法读取 HertzBeat 未认领列表，请检查网络连接';
      this.items = [];
    } finally {
      if (seq === this.requestSeq) this.loading = false;
    }
  }

  private close(): void {
    if (this.submitting || this.deleting || this.deleteTarget) return;
    this.dispatchEvent(new CustomEvent('close', { bubbles: true, composed: true }));
  }

  private openDeleteConfirm(item: UnclaimedMonitorItem): void {
    if (this.submitting || this.deleting) return;
    this.deleteTarget = item;
    this.deleteError = '';
  }

  private closeDeleteConfirm(): void {
    if (this.deleting) return;
    this.deleteTarget = null;
    this.deleteError = '';
  }

  private async confirmDelete(): Promise<void> {
    const target = this.deleteTarget;
    if (!target || this.deleting || this.submitting) return;
    this.deleting = true;
    this.deleteError = '';
    try {
      const response = await authFetch(`/api/monitoring/hertzbeat/unclaimed/${target.monitorId}`, {
        method: 'DELETE',
      });
      const body = await response.json().catch(() => null) as { error?: unknown } | null;
      if (!this.isConnected) return;
      if (!response.ok) {
        const code = typeof body?.error === 'string' ? body.error : undefined;
        this.deleteError = code === 'MONITOR_ALREADY_BOUND'
          ? '该监控任务已关联到其他资源，不能从此处删除，请通过对应资源页处理。'
          : formatHertzBeatSyncError(code, '删除远端监控任务失败');
        return;
      }
      this.deleteTarget = null;
      this.deleteError = '';
      if (this.selectedMonitorId === target.monitorId) {
        this.selectedMonitorId = null;
      }
      showToast(`已删除远端监控任务 #${target.monitorId}`, 'success');
      this.dispatchEvent(new CustomEvent('unclaimed-deleted', {
        detail: { monitorId: target.monitorId },
        bubbles: true,
        composed: true,
      }));
      this.deleting = false;
      if (this.open) {
        await this.loadUnclaimed();
      }
    } catch {
      if (!this.isConnected) return;
      this.deleteError = '删除请求失败，请检查网络连接后刷新核对';
    } finally {
      this.deleting = false;
    }
  }

  private async submit(): Promise<void> {
    const item = this.selectedItem;
    if (!item || this.submitting) return;
    this.submitError = '';

    const payload: Record<string, unknown> = {
      monitorId: item.monitorId,
      mode: this.mode,
      resourceKind: this.resourceKind,
    };

    if (this.mode === 'link') {
      const resourceId = Number(this.targetResourceId);
      if (!Number.isSafeInteger(resourceId) || resourceId <= 0) {
        this.submitError = `请选择要关联的${KIND_LABELS[this.resourceKind]}`;
        return;
      }
      payload.resourceId = resourceId;
    } else {
      const trimmedName = this.name.trim();
      if (!trimmedName) {
        this.submitError = '请输入资源名称';
        return;
      }
      payload.name = trimmedName;
      if (this.host.trim()) payload.host = this.host.trim();
      if (this.port.trim()) {
        const parsedPort = Number(this.port.trim());
        if (!/^\d+$/u.test(this.port.trim()) || !Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
          this.submitError = 'Slide 端口覆盖必须是 1–65535 之间的整数';
          return;
        }
        payload.port = parsedPort;
      }
      if (this.resourceKind === 'instance') payload.environment = this.environment;
      if (this.resourceKind === 'network-device') {
        if (this.vendor !== 'huawei' && this.vendor !== 'cisco') {
          this.submitError = '请选择网络设备厂商（Huawei / Cisco）';
          return;
        }
        payload.vendor = this.vendor;
      }
    }

    this.submitting = true;
    try {
      const response = await authFetch('/api/monitoring/hertzbeat/adopt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const body = await response.json().catch(() => null) as Record<string, unknown> | null;
      if (!response.ok) {
        this.submitError = formatHertzBeatSyncError(typeof body?.error === 'string' ? body.error : undefined, '导入认领失败');
        return;
      }
      showToast(`已导入监控任务 #${item.monitorId}`, 'success');
      this.dispatchEvent(new CustomEvent('adopted', { detail: body, bubbles: true, composed: true }));
      this.dispatchEvent(new CustomEvent('close', { bubbles: true, composed: true }));
    } catch {
      this.submitError = '导入请求失败，请稍后重试';
    } finally {
      this.submitting = false;
    }
  }

  override render() {
    if (!this.open) return nothing;
    const kindLabel = KIND_LABELS[this.resourceKind];
    const selected = this.selectedItem;
    const compatible = selected ? this.compatibleExistingResources(selected) : [];
    const candidateIds = new Set(selected?.candidates.map((c) => c.id) ?? []);

    return html`
      <app-dialog
        .open=${true}
        .closable=${!this.submitting && !this.deleting && !this.deleteTarget}
        size="lg"
        title=${`从 HertzBeat 导入${kindLabel}`}
        @app-dialog-close=${() => this.close()}
      >
        <div class="toolbar">
          <label class="toggle">
            <input
              type="checkbox"
              .checked=${this.includePaused}
              ?disabled=${this.loading || this.submitting || this.deleting}
              @change=${(e: Event) => {
                this.includePaused = (e.target as HTMLInputElement).checked;
                void this.loadUnclaimed();
              }}
            />
            <span>显示已暂停的监控任务</span>
          </label>
          <button
            type="button"
            class="btn btn-refresh btn-sm"
            aria-busy=${String(this.loading)}
            ?disabled=${this.loading || this.submitting || this.deleting}
            @click=${() => void this.loadUnclaimed()}
          >刷新</button>
        </div>

        ${this.loading ? html`<div class="loading-state" role="status">正在读取 HertzBeat 未认领监控任务…</div>`
          : this.loadError ? html`<div class="error-banner" role="alert">${this.loadError}</div>`
          : this.items.length === 0 ? html`
            <app-empty-state
              title=${`暂无可导入的${kindLabel}监控任务`}
              description="当前 HertzBeat 中支持该类型的监控任务均已关联，或处于已暂停状态。"
            ></app-empty-state>
          ` : html`
            <div class="monitor-list" role="radiogroup" aria-label="选择要导入的监控任务">
              ${this.items.map((item) => {
                const isSelected = item.monitorId === this.selectedMonitorId;
                return html`
                  <div class="monitor-row ${isSelected ? 'monitor-row--selected' : ''}">
                    <label class="monitor-select">
                      <input
                        type="radio"
                        name="hertzbeat-adopt-monitor"
                        .checked=${isSelected}
                        ?disabled=${this.submitting || this.deleting}
                        @change=${() => this.selectItem(item)}
                      />
                      <span class="monitor-body">
                        <span class="monitor-title">
                          <span>${item.name || `#${item.monitorId}`}</span>
                          <app-badge variant="muted">${item.app}</app-badge>
                          ${item.status === 0 ? html`<app-badge variant="warn">已暂停</app-badge>` : nothing}
                          ${item.candidates.length > 0 ? html`<app-badge variant="info">匹配到已有资源</app-badge>` : nothing}
                          ${item.hasSlideOwner ? html`<app-badge variant="muted" title="带有 slide_owner 标签，疑似历史残留">疑似残留</app-badge>` : nothing}
                        </span>
                        <span class="monitor-meta">
                          #${item.monitorId} · ${item.instance || '目标未提供'} · 周期 ${item.intervals}s
                          ${item.candidates.length > 0 ? ` · 候选：${item.candidates.map((c) => c.name).join('、')}` : ''}
                        </span>
                      </span>
                    </label>
                    <button
                      type="button"
                      class="btn-sm btn-danger-outline monitor-delete-btn"
                      aria-label=${`删除远端监控 ${item.name || `#${item.monitorId}`}`}
                      title="仅删除 HertzBeat 中的远端监控任务"
                      ?disabled=${this.submitting || this.deleting}
                      @click=${() => this.openDeleteConfirm(item)}
                    >删除远端</button>
                  </div>
                `;
              })}
            </div>

            ${selected ? html`
              <div class="config-panel">
                <div class="mode-switch" role="radiogroup" aria-label="导入方式">
                  <label class="mode-option">
                    <input
                      type="radio"
                      name="adopt-mode"
                      value="create"
                      .checked=${this.mode === 'create'}
                      ?disabled=${this.submitting}
                      @change=${() => { this.mode = 'create'; this.submitError = ''; }}
                    />
                    <span>新建 Slide ${kindLabel}并关联</span>
                  </label>
                  <label class="mode-option">
                    <input
                      type="radio"
                      name="adopt-mode"
                      value="link"
                      .checked=${this.mode === 'link'}
                      ?disabled=${this.submitting}
                      @change=${() => {
                        this.mode = 'link';
                        this.submitError = '';
                        if (!this.targetResourceId && compatible[0]) this.targetResourceId = String(compatible[0].id);
                      }}
                    />
                    <span>关联已有${kindLabel}（${compatible.length} 可选）</span>
                  </label>
                </div>

                ${this.mode === 'create' ? html`
                  <div class="field-grid">
                    <app-form-field class="field-grid--full" label="资源名称" required>
                      <input type="text" aria-label="资源名称" .value=${this.name} ?disabled=${this.submitting}
                        @input=${(e: Event) => { this.name = (e.target as HTMLInputElement).value; }} />
                    </app-form-field>
                    ${this.resourceKind === 'instance' ? html`
                      <app-form-field label="环境">
                        <select aria-label="环境" .value=${this.environment} ?disabled=${this.submitting}
                          @change=${(e: Event) => { this.environment = (e.target as HTMLSelectElement).value as typeof this.environment; }}>
                          <option value="production">生产环境</option>
                          <option value="staging">预发布环境</option>
                          <option value="testing">测试环境</option>
                          <option value="development">开发环境</option>
                        </select>
                      </app-form-field>
                    ` : nothing}
                    ${this.resourceKind === 'network-device' ? html`
                      <app-form-field label="厂商" required>
                        <select aria-label="厂商" .value=${this.vendor} ?disabled=${this.submitting || selected.app === 'huawei_switch'}
                          @change=${(e: Event) => { this.vendor = (e.target as HTMLSelectElement).value as '' | 'huawei' | 'cisco'; }}>
                          ${selected.app !== 'huawei_switch' ? html`<option value="" ?selected=${this.vendor === ''}>请选择厂商</option>` : nothing}
                          <option value="huawei" ?selected=${this.vendor === 'huawei'}>Huawei</option>
                          <option value="cisco" ?selected=${this.vendor === 'cisco'}>Cisco</option>
                        </select>
                      </app-form-field>
                    ` : nothing}
                    <app-form-field label="Slide 主机地址覆盖（可选）" hint=${isDockerAliasInstance(selected.instance) ? '检测到监控地址为 Docker/回环别名，建议填写 Slide 可路由的主机 IP；原监控地址将自动保留为采集覆盖主机。' : '留空则沿用 HertzBeat 监控任务的主机地址。'}>
                      <input type="text" aria-label="Slide 主机地址覆盖" placeholder="如：192.168.1.10" .value=${this.host} ?disabled=${this.submitting}
                        @input=${(e: Event) => { this.host = (e.target as HTMLInputElement).value; }} />
                    </app-form-field>
                    <app-form-field label="Slide 端口覆盖（可选）" hint="留空则沿用 HertzBeat 监控任务的端口。">
                      <input type="number" aria-label="Slide 端口覆盖" min="1" max="65535" .value=${this.port} ?disabled=${this.submitting}
                        @input=${(e: Event) => { this.port = (e.target as HTMLInputElement).value; }} />
                    </app-form-field>
                  </div>
                  <p class="hint">新建认领不会从 HertzBeat 复制密码；后续如需 SQL 工作台或按需诊断，可在编辑页补录凭据。</p>
                ` : html`
                  <app-form-field label=${`选择已有${kindLabel}`} required>
                    <select aria-label=${`选择已有${kindLabel}`} .value=${this.targetResourceId} ?disabled=${this.submitting || compatible.length === 0}
                      @change=${(e: Event) => { this.targetResourceId = (e.target as HTMLSelectElement).value; }}>
                      ${compatible.length === 0
                        ? html`<option value="">暂无未绑定且类型匹配的${kindLabel}</option>`
                        : compatible.map((res) => html`
                          <option value=${String(res.id)} ?selected=${this.targetResourceId === String(res.id)}>
                            ${res.name}（${res.host}:${res.port}）${candidateIds.has(res.id) ? ' — 推荐匹配' : ''}
                          </option>
                        `)}
                    </select>
                  </app-form-field>
                  <p class="hint">关联认领不会覆盖 HertzBeat 中已保存的监控凭据；若监控地址与 Slide 地址不同，将自动记录为采集地址覆盖。</p>
                `}
              </div>
            ` : nothing}
          `}

        ${this.submitError ? html`<div class="error-banner" role="alert" style="margin-top:var(--space-md);">${this.submitError}</div>` : nothing}

        <div slot="footer" class="footer-actions">
          <button type="button" class="btn" ?disabled=${this.submitting || this.deleting} @click=${() => this.close()}>取消</button>
          <button
            type="button"
            class="btn-primary"
            ?disabled=${this.submitting || this.deleting || this.loading || !selected || (this.mode === 'link' && !this.targetResourceId) || (this.mode === 'create' && this.resourceKind === 'network-device' && !this.vendor)}
            @click=${() => void this.submit()}
          >${this.submitting ? '导入中…' : '确认导入'}</button>
        </div>
      </app-dialog>
      ${this._renderDeleteConfirmDialog()}
    `;
  }

  private _renderDeleteConfirmDialog() {
    const target = this.deleteTarget;
    if (!target) return nothing;
    return html`
      <app-dialog
        data-testid="hertzbeat-delete-unclaimed-dialog"
        .open=${true}
        .closable=${!this.deleting}
        size="md"
        title="确认删除远端监控任务"
        @app-dialog-close=${(e: Event) => {
          e.stopPropagation();
          this.closeDeleteConfirm();
        }}
      >
        <div class="delete-confirm-body">
          <p class="delete-confirm-warning">仅删除 HertzBeat 中的监控任务，不可撤销。</p>
          <dl class="delete-confirm-summary">
            <dt>监控 ID</dt>
            <dd>#${target.monitorId}</dd>
            <dt>任务名称</dt>
            <dd>${target.name || `#${target.monitorId}`}</dd>
            <dt>监控类型</dt>
            <dd>${target.app}</dd>
            <dt>采集目标</dt>
            <dd>${target.instance || '目标未提供'}</dd>
          </dl>
          ${target.hasSlideOwner ? html`
            <p class="delete-confirm-remnant">检测到该监控任务带有 slide_owner 标签，疑似历史残留任务，删除前请确认未在其他环境或外部告警规则中使用。</p>
          ` : nothing}
          ${this.deleteError ? html`<div class="error-banner" role="alert">${this.deleteError}</div>` : nothing}
        </div>
        <div slot="footer" class="footer-actions">
          <button type="button" class="btn" ?disabled=${this.deleting} @click=${() => this.closeDeleteConfirm()}>取消</button>
          <button
            type="button"
            class="btn-primary btn-danger"
            ?disabled=${this.deleting}
            @click=${() => void this.confirmDelete()}
          >${this.deleting ? '删除中…' : '确认删除远端'}</button>
        </div>
      </app-dialog>
    `;
  }
}

if (!customElements.get('hertzbeat-adopt-dialog')) {
  customElements.define('hertzbeat-adopt-dialog', HertzbeatAdoptDialog);
}
