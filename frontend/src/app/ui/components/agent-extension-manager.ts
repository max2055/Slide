import { LitElement, html, css, nothing, type PropertyValues } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { apiClient } from '../../../api/index.js';
import { sharedFieldStyles } from '../../styles/shared-field-styles.ts';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.ts';
import { settingsControlStyles } from '../../styles/shared-settings-page-styles.ts';
import { showToast } from './app-toast-container.js';
import './app-badge.js';
import './app-card.js';
import './app-dialog.js';
import './app-form-field.js';
import { readCachedPermissions } from '../permissions.js';

type ExtensionKind = 'tool' | 'skill';
type Extension = { id: number; kind: ExtensionKind; name: string; description: string; definition: Record<string, unknown>; sourceText: string | null; status: string; version: number };

@customElement('agent-extension-manager')
export class AgentExtensionManager extends LitElement {
  @property() kind: ExtensionKind = 'tool';
  @property({ attribute: false }) permissions: Set<string> | null = null;
  @state() private extensions: Extension[] = [];
  @state() private open = false;
  @state() private editing: Extension | null = null;
  @state() private archiveCandidate: Extension | null = null;
  @state() private name = '';
  @state() private description = '';
  @state() private definition = '{}';
  @state() private sourceText = '';
  @state() private saving = false;
  @state() private cachedPermissions = readCachedPermissions() ?? new Set<string>();
  private loadVersion = 0;

  private get effectivePermissions() { return this.permissions ?? this.cachedPermissions; }
  private hasPermission(permission: string) {
    const perms = this.effectivePermissions;
    return perms.has('*') || perms.has(permission)
      || perms.has(`${permission.split(':')[0]}:*`)
      || perms.has(`*:${permission.split(':')[1]}`);
  }
  private get canView() { return this.hasPermission('ai:view'); }
  private get canManage() { return this.canView && this.hasPermission('admin:*'); }
  private accessChanged = (event: Event) => {
    this.cachedPermissions = event.type === 'slide-session-expired' ? new Set() : readCachedPermissions() ?? new Set();
    this.close();
    this.archiveCandidate = null;
    this.editing = null; this.name = ''; this.description = ''; this.definition = '{}'; this.sourceText = '';
    void this.load();
  };

  static styles = [sharedFieldStyles, sharedBtnStyles, settingsControlStyles, css`
    :host { display: block; }
    .card-head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-md); width: 100%; }
    .item { display: flex; align-items: center; gap: var(--space-md); padding: var(--space-sm) 0; border-bottom: 1px solid var(--border); font-size: var(--text-sm); }
    .item:last-child { border-bottom: 0; padding-bottom: 0; }
    .item:first-child { padding-top: 0; }
    .item-name { min-width: 150px; font-weight: 600; color: var(--text-strong); }
    .item-desc { flex: 1; min-width: 0; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .item-actions { display: flex; align-items: center; gap: var(--space-xs); flex-shrink: 0; }
    .empty-note { margin: 0; font-size: var(--text-sm); color: var(--muted); }
    .form { display: grid; gap: var(--space-md); }
    .form app-form-field { margin-bottom: 0; }
    .mono-textarea { font-family: var(--mono, monospace); min-height: 7rem; }
    .dialog-copy { margin: 0; color: var(--text); line-height: 1.6; }
  `];

  connectedCallback() {
    super.connectedCallback();
    this.cachedPermissions = readCachedPermissions() ?? new Set();
    window.addEventListener('slide-permissions-loaded', this.accessChanged);
    window.addEventListener('slide-session-expired', this.accessChanged);
    void this.load();
  }
  disconnectedCallback() {
    this.loadVersion++;
    window.removeEventListener('slide-permissions-loaded', this.accessChanged);
    window.removeEventListener('slide-session-expired', this.accessChanged);
    super.disconnectedCallback();
  }
  protected override willUpdate(changed: PropertyValues<this>) {
    if (changed.has('permissions') && this.permissions !== null) this.cachedPermissions = this.permissions;
  }

  private async load() {
    const version = ++this.loadVersion;
    this.extensions = [];
    if (!this.canView) return;
    try {
      const result = await apiClient.get<{ extensions: Extension[] }>(`/agent/extensions?kind=${this.kind}`);
      if (version === this.loadVersion && this.canView) this.extensions = result.extensions || [];
    } catch { if (version === this.loadVersion) { this.extensions = []; showToast('加载扩展列表失败', 'error'); } }
  }

  private beginCreate() { if (!this.canManage || this.saving) return; this.editing = null; this.name = ''; this.description = ''; this.definition = this.kind === 'tool' ? '{\n  "parameters": { "type": "object", "properties": {} }\n}' : '{\n  "frontmatter": {}\n}'; this.sourceText = ''; this.open = true; }
  private beginEdit(extension: Extension) { if (!this.canManage || this.saving) return; this.editing = extension; this.name = extension.name; this.description = extension.description; this.definition = JSON.stringify(extension.definition, null, 2); this.sourceText = extension.sourceText || ''; this.open = true; }
  private close() { if (!this.saving) this.open = false; }

  private async save() {
    if (this.saving || !this.canManage) return;
    let definition: Record<string, unknown>;
    try { definition = JSON.parse(this.definition) as Record<string, unknown>; } catch { showToast('定义必须是合法 JSON', 'error'); return; }
    this.saving = true;
    try {
      const body = { kind: this.kind, name: this.name.trim(), description: this.description, definition, sourceText: this.sourceText || null };
      if (this.editing) await apiClient.put(`/agent/extensions/${this.editing.id}`, body);
      else await apiClient.post('/agent/extensions', body);
      showToast('扩展草稿已保存', 'success'); this.saving = false; this.close(); await this.load();
    } catch { showToast('保存扩展失败', 'error'); } finally { this.saving = false; }
  }

  private async publish(extension: Extension) { if (!this.canManage) return; try { await apiClient.post(`/agent/extensions/${extension.id}/publish`, {}); showToast('扩展已发布', 'success'); await this.load(); } catch { showToast('发布扩展失败', 'error'); } }
  private async archive(extension: Extension) {
    if (!this.canManage || !extension || this.saving) return;
    this.saving = true;
    try {
      await apiClient.delete(`/agent/extensions/${extension.id}`);
      this.archiveCandidate = null;
      showToast('扩展已归档', 'success');
      await this.load();
    } catch { showToast('归档扩展失败', 'error'); }
    finally { this.saving = false; }
  }
  private async confirmArchive() {
    if (this.archiveCandidate) await this.archive(this.archiveCandidate);
  }

  render() {
    if (!this.canView) return nothing;
    const label = this.kind === 'tool' ? '扩展工具' : '扩展技能';
    return html`
      <app-card>
        <div slot="header" class="card-head">
          <span>${label}</span>
          ${this.canManage ? html`<button type="button" class="btn btn-sm" @click=${this.beginCreate}>新增</button>` : nothing}
        </div>
        ${this.extensions.length === 0 ? html`<p class="empty-note">暂无自定义${label}。</p>`
          : this.extensions.map(extension => html`<div class="item">
            <span class="item-name">${extension.name}</span>
            <span class="item-desc">${extension.description || '暂无说明'}</span>
            <app-badge variant=${extension.status === 'published' ? 'ok' : 'muted'}>${extension.status === 'published' ? '已发布' : '草稿'} · v${extension.version}</app-badge>
            ${this.canManage ? html`<div class="item-actions">
              <button type="button" class="btn-sm" @click=${() => this.beginEdit(extension)}>编辑</button>
              ${extension.status === 'draft' ? html`<button type="button" class="btn-primary btn-sm" @click=${() => this.publish(extension)}>发布</button>` : nothing}
              <button type="button" class="btn-ghost btn-sm" @click=${() => { this.archiveCandidate = extension; }}>归档</button>
            </div>` : nothing}
          </div>`)}
      </app-card>
      ${this.canManage ? html`<app-dialog .open=${this.open} size="lg" .closable=${!this.saving} title="${this.editing ? '编辑' : '新增'}${label}" @app-dialog-close=${this.close}>
        <div class="form">
          <app-form-field label="名称" required><input class="settings-input" .value=${this.name} @input=${(e: Event) => { this.name = (e.target as HTMLInputElement).value; }} maxlength="128"></app-form-field>
          <app-form-field label="描述"><input class="settings-input" .value=${this.description} @input=${(e: Event) => { this.description = (e.target as HTMLInputElement).value; }} maxlength="2000"></app-form-field>
          <app-form-field label="声明式定义（JSON）"><textarea class="settings-textarea mono-textarea" .value=${this.definition} @input=${(e: Event) => { this.definition = (e.target as HTMLTextAreaElement).value; }}></textarea></app-form-field>
          <app-form-field label="说明文本（可选）"><textarea class="settings-textarea mono-textarea" .value=${this.sourceText} @input=${(e: Event) => { this.sourceText = (e.target as HTMLTextAreaElement).value; }}></textarea></app-form-field>
        </div>
        <div slot="footer"><button type="button" class="btn" ?disabled=${this.saving} @click=${this.close}>取消</button><button type="button" class="btn-primary" ?disabled=${this.saving} @click=${this.save}>${this.saving ? '保存中…' : '保存草稿'}</button></div>
      </app-dialog>` : nothing}
      ${this.archiveCandidate ? html`<app-dialog .open=${true} size="sm" .closable=${!this.saving} title="归档扩展" @app-dialog-close=${() => { if (!this.saving) this.archiveCandidate = null; }}>
        <p class="dialog-copy">确认归档${label}「${this.archiveCandidate.name}」吗？归档后不再供 Agent 加载。</p>
        <div slot="footer"><button type="button" class="btn" ?disabled=${this.saving} @click=${() => { this.archiveCandidate = null; }}>取消</button><button type="button" class="btn-primary btn-danger" data-action="confirm-archive" ?disabled=${this.saving} @click=${() => void this.confirmArchive()}>${this.saving ? '归档中…' : '确认归档'}</button></div>
      </app-dialog>` : nothing}
    `;
  }
}

declare global { interface HTMLElementTagNameMap { 'agent-extension-manager': AgentExtensionManager; } }
