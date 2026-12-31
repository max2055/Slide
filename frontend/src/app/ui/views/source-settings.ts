import { LitElement, html, css, nothing, type PropertyValues } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { authFetch } from '../../../api/index.js';
import { icons } from '../../../icons.js';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.js';
import { sharedFieldStyles } from '../../styles/shared-field-styles.ts';
import { sharedSkeletonStyles } from '../../styles/shared-skeleton-styles.ts';
import { sharedSettingsPageStyles, settingsFormPageStyles, settingsControlStyles, settingsSkeletonStyles } from '../../styles/shared-settings-page-styles.ts';
import { permissionMatches } from '../settings-navigation.js';
import { showToast } from '../components/app-toast-container.js';
import '../components/app-card.js';
import '../components/app-form-field.js';
import '../components/app-notice.js';
import './source-manifest.js';
import { sourceError, readSourceResponse, renderSourceError, type SourceError } from './source-errors.js';

interface SourceConfig { provider?: 'gitlab' | 'github'; baseUrl: string; repositoryPath: string; ref?: string; allowedPaths: string[]; allowModelContent: boolean; gitUsername?: string; httpProxy?: string; httpsProxy?: string; allProxy?: string }
interface SourceCredential { identity: string; hasSavedToken: boolean; hasStoredToken?: boolean; error?: string }

@customElement('source-settings')
export class SourceSettings extends LitElement {
  @property({ attribute: false }) permissions: Set<string> | null = null;
  @state() private detailsView = new URL(location.href).searchParams.get('sourceView') === 'details';
  private sourceViewChanged = () => { this.detailsView = new URL(location.href).searchParams.get('sourceView') === 'details'; };
  @state() private config: SourceConfig = { provider: 'gitlab', baseUrl: '', repositoryPath: '', allowedPaths: [], allowModelContent: false };
  @state() private token = '';
  @state() private retainToken = false;
  @state() private credential: SourceCredential | null = null;
  @state() private savedConfig = '';
  private get configChanged() { return JSON.stringify(this.config) !== this.savedConfig; }
  @state() private busy = false;
  @state() private loading = true;
  @state() private error: SourceError | null = null;
  private failedAction: 'load' | 'save' | 'credential' | 'sync' = 'load';
  @state() private message = '';
  @state() private syncStatus = '';
  @state() private revision = 0;
  @state() private cachedPermissions: Set<string> = new Set();
  @state() private configOpen = false;
  private userToggledConfig = false;
  private readonly permissionsHandler = () => { this.readPermissions(); };

  static styles = [sharedFieldStyles, sharedBtnStyles, sharedSkeletonStyles, sharedSettingsPageStyles, settingsFormPageStyles, settingsControlStyles, settingsSkeletonStyles, css`
    h2 { font-size: var(--text-md); font-weight: 600; color: var(--text-strong); margin: 0 0 var(--space-md); }
    .stack { display: grid; gap: var(--space-lg); }
    .config-card { display: block; }
    .configuration summary {
      cursor: pointer;
      font-size: var(--text-md);
      font-weight: 600;
      color: var(--text-strong);
      list-style: none;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--space-sm);
    }
    .configuration summary::-webkit-details-marker { display: none; }
    .configuration summary::after { content: '展开'; font-size: var(--text-sm); font-weight: 500; color: var(--accent-text); }
    .configuration[open] summary::after { content: '收起'; }
    .configuration[open] summary { padding-bottom: var(--space-md); margin-bottom: var(--space-lg); border-bottom: 1px solid var(--border); }
    form, .sync-section { margin: 0; padding: 0 0 var(--space-lg); }
    form + .sync-section { padding-top: var(--space-lg); border-top: 1px solid var(--border); padding-bottom: 0; }
    p { overflow-wrap: anywhere; }
    .permission-control { display: flex; align-items: center; gap: var(--space-sm); min-height: var(--control-height, 40px); cursor: pointer; }
    .permission-control input { width: 1rem; height: 1rem; flex: 0 0 auto; accent-color: var(--accent); }
    svg { width: 16px; height: 16px; }
    .action-row { display: grid; grid-template-columns: minmax(120px, 180px) minmax(0, 1fr); column-gap: var(--space-lg); margin-top: var(--space-md); }
    .action-content { grid-column: 2; display: flex; align-items: center; gap: var(--space-sm); flex-wrap: wrap; }
    .action-scope { flex-basis: 100%; margin: 0; color: var(--muted); font-size: var(--text-sm); line-height: 1.5; }
    .sync-status { color: var(--muted); font-size: var(--text-sm); margin: var(--space-xs) 0 0; }
    .recovery-actions { display: flex; gap: var(--space-sm); margin-top: var(--space-sm); }
    [hidden] { display: none !important; }
    @media (max-width: 720px) {
      .action-row { grid-template-columns: 1fr; }
      .action-content { grid-column: 1; }
    }
  `];

  override connectedCallback() {
    super.connectedCallback();
    this.readPermissions();
    window.addEventListener('slide-permissions-loaded', this.permissionsHandler);
    window.addEventListener('popstate', this.sourceViewChanged);
    void this.load();
  }

  override disconnectedCallback() {
    this.token = ''; this.retainToken = false;
    window.removeEventListener('popstate', this.sourceViewChanged);
    window.removeEventListener('slide-permissions-loaded', this.permissionsHandler);
    super.disconnectedCallback();
  }

  protected override willUpdate(changed: PropertyValues<this>) {
    if (changed.has('permissions') && this.permissions !== null) this.cachedPermissions = this.permissions;
  }

  private readPermissions() {
    try { this.cachedPermissions = new Set(JSON.parse(localStorage.getItem('permissions') ?? '[]')); } catch { this.cachedPermissions = new Set(); }
  }

  private get effectivePermissions(): Set<string> { return this.permissions ?? this.cachedPermissions; }
  private credentialError(code: string) { return sourceError(code, this.config.provider).message; }
  private fail(error: unknown, action: typeof this.failedAction) {
    this.failedAction = action;
    this.error = sourceError(error instanceof TypeError ? 'SOURCE_NETWORK_ERROR' : error, this.config.provider);
  }
  private focusField(label: string) { this.shadowRoot?.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)?.focus(); }

  private renderRecovery() {
    if (!this.error || this.busy || this.loading) return nothing;
    const recovery = this.error.recovery;
    let btn: unknown = nothing;
    if (recovery === 'token' && this.editable) btn = html`<button type="button" class="btn" @click=${() => this.focusField('同步令牌')}>输入新令牌</button>`;
    else if (recovery === 'config' && this.editable) btn = html`<button type="button" class="btn" @click=${() => this.focusField(this.error?.code.includes('REF') ? '分支、标签或 Commit' : this.error?.code === 'SOURCE_ORIGIN_DENIED' ? this.config.provider === 'github' ? 'GitHub URL' : 'GitLab URL' : '仓库路径')}>检查仓库配置</button>`;
    else if (recovery === 'reload' || (recovery === 'retry' && this.failedAction === 'load')) btn = html`<button type="button" class="btn" @click=${this.load}>重试加载配置</button>`;
    else if (recovery === 'retry' && this.failedAction === 'sync' && this.editable) btn = html`<button type="button" class="btn" .disabled=${this.configChanged || !this.credential || (!this.token && !this.credential.hasSavedToken)} @click=${this.sync}>重试同步</button>`;
    return btn === nothing ? nothing : html`<div class="recovery-actions">${btn}</div>`;
  }

  private get editable() { return permissionMatches(this.effectivePermissions, 'admin:*'); }

  private async load() {
    if (this.busy || (this.loading && this.savedConfig)) return;
    const localConfig = JSON.stringify(this.config);
    const preserveInput = Boolean(this.savedConfig && this.configChanged);
    this.loading = true; this.error = null;
    try {
      const body = await readSourceResponse(await authFetch('/api/platform/source/config'));
      const loaded = body.config ?? { provider: 'gitlab', baseUrl: '', repositoryPath: '', allowedPaths: [], allowModelContent: false };
      if (!preserveInput && JSON.stringify(this.config) === localConfig) this.config = loaded;
      this.savedConfig = JSON.stringify(loaded);
      this.credential = body.credential ?? { identity: '', hasSavedToken: false };
      if (!this.userToggledConfig) {
        const configured = Boolean(loaded.baseUrl?.trim() && loaded.repositoryPath?.trim());
        this.configOpen = !configured;
      }
    } catch (error) { this.fail(error, 'load'); } finally { this.loading = false; }
  }

  private async save(event: Event) {
    event.preventDefault(); if (!this.editable || this.busy) return;
    this.busy = true; this.error = null; this.message = '';
    try {
      const allowedPaths = [...new Set(this.config.allowedPaths.map(path => path.trim()).filter(Boolean))];
      if (allowedPaths.some(path => !/^[A-Za-z0-9_/-]+\/$/.test(path))) throw new Error('SOURCE_CONFIG_INVALID');
      const response = await authFetch('/api/platform/source/config', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...this.config, provider: this.config.provider ?? 'gitlab', allowedPaths }) });
      const body = await readSourceResponse(response);
      this.config = body.config; this.savedConfig = JSON.stringify(this.config);
      this.revision++;
      this.credential = null;
      this.message = '配置已保存';
      showToast('源码仓库配置已保存', 'success');
      await this.refreshCredential();
    } catch (error) { this.fail(error, 'save'); } finally { this.busy = false; }
  }

  private async refreshCredential() {
    const response = await authFetch('/api/platform/source/config');
    const body = await readSourceResponse(response);
    if (JSON.stringify(body.config) !== this.savedConfig) throw new Error('SOURCE_CONFIG_CHANGED');
    this.credential = body.credential ?? { identity: '', hasSavedToken: false };
  }

  private async manageCredential(remove = false) {
    if (!this.editable || this.busy || this.configChanged || !this.credential || (!remove && !this.token)) return;
    const token = this.token; this.token = ''; this.busy = true; this.error = null; this.message = '';
    try {
      const response = await authFetch('/api/platform/source/credential', { method: remove ? 'DELETE' : 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: remove ? '' : token, expectedIdentity: this.credential.identity || undefined }) });
      const body = await readSourceResponse(response);
      this.credential = body; this.message = remove ? '已保存令牌已删除' : '同步令牌已加密保存';
      showToast(this.message, 'success');
    } catch (error) { this.fail(error, 'credential'); } finally { this.busy = false; }
  }

  private async sync() {
    if (!this.editable || this.busy || this.configChanged || !this.credential || (!this.token && !this.credential.hasSavedToken)) return;
    const token = this.token; this.token = ''; this.busy = true; this.error = null; this.message = '';
    this.syncStatus = '正在连接代码托管平台并同步源码，可能需要几分钟…';
    try {
      const response = await authFetch('/api/platform/source/sync', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, ...(this.retainToken && token ? { retainToken: true } : {}), ...(this.credential.identity ? { expectedIdentity: this.credential.identity } : {}) }) });
      const body = await readSourceResponse(response);
      await this.refreshCredential(); this.revision++;
      this.message = body.completeness === 'partial' ? `部分同步完成，已跳过 ${body.skippedFiles?.length ?? 0} 个文件或目录，详见快照清单。` : '源码同步完成';
      showToast(this.message, 'success');
      this.syncStatus = '';
    } catch (error) { this.fail(error, 'sync'); this.syncStatus = ''; } finally { this.busy = false; }
  }

  override render() {
    const credential = this.credential;
    const credentialActionsDisabled = this.busy || this.loading || this.configChanged || !credential;
    const credentialStatus = this.configChanged ? '配置已修改，请先保存配置再操作令牌或同步'
      : !credential ? (this.busy || this.loading ? '正在读取当前仓库的令牌状态' : '请刷新配置后操作令牌或同步')
      : credential.error ? this.credentialError(credential.error)
      : credential.hasSavedToken ? '当前仓库已保存令牌（尚未验证可用）'
      : credential.hasStoredToken ? '其他仓库已保存令牌，当前仓库不会使用；可删除或输入新令牌替换'
      : '当前仓库未保存令牌';
    return html`<div class="stack">
      <div class="page-header" ?hidden=${this.detailsView}>
        <div class="page-header__copy">
          <h1>源码仓库</h1>
          <p>让调查理解实现，同时保留版本与部署验证边界。</p>
        </div>
        <div class="page-header__actions">
          <button type="button" aria-busy=${String(this.loading)} class="btn btn-refresh" .disabled=${this.loading || this.busy} @click=${() => { void this.load(); this.revision++; }}>刷新</button>
        </div>
      </div>

      ${!this.detailsView && !this.editable && !this.loading ? html`<div role="note"><app-notice severity="info">当前账号仅具查看权限（需要管理员权限才能修改仓库配置或同步源码）。</app-notice></div>` : nothing}
      ${this.loading ? html`<div class="settings-skeleton" role="status" aria-label="加载源码配置"><div class="skeleton settings-skeleton__title"></div><div class="skeleton settings-skeleton__block"></div></div>` : nothing}
      ${renderSourceError(this.error)}${this.renderRecovery()}
      ${this.message ? html`<div role="status"><app-notice severity="success">${this.message}</app-notice></div>` : nothing}

      <app-card class="config-card" ?hidden=${this.detailsView}>
        <details class="configuration" ?open=${this.configOpen} @toggle=${(e: Event) => { this.userToggledConfig = true; this.configOpen = (e.currentTarget as HTMLDetailsElement).open; }}>
          <summary>仓库配置与同步</summary>
          <form @submit=${this.save}>
            <h2>代码仓库配置</h2>
            <app-form-field label="代码托管平台" hint="只读同步指定分支或提交；无需预先绑定部署版本。" .inline=${true}><select class="settings-select" aria-label="代码托管平台" .value=${this.config.provider ?? 'gitlab'} .disabled=${!this.editable || this.busy || this.loading} @change=${(e: Event) => { this.config = { ...this.config, provider: (e.target as HTMLSelectElement).value as 'gitlab'|'github', baseUrl: (e.target as HTMLSelectElement).value === 'github' ? 'https://github.com' : '' }; }}><option value="gitlab">GitLab</option><option value="github">GitHub</option></select></app-form-field>
            <app-form-field label="${this.config.provider === 'github' ? 'GitHub URL' : 'GitLab URL'}" hint="填写实例根地址，不要填写项目路径、查询参数或令牌。" .inline=${true}><input class="settings-input" aria-label="${this.config.provider === 'github' ? 'GitHub URL' : 'GitLab URL'}" title="平台实例根地址" placeholder=${this.config.provider === 'github' ? 'https://github.com' : 'https://gitlab.example.com'} type="url" .required=${true} .disabled=${!this.editable || this.busy || this.loading} .value=${this.config.baseUrl} @input=${(e: Event) => { this.config = { ...this.config, baseUrl: (e.target as HTMLInputElement).value }; }}></app-form-field>
            ${(['httpProxy', 'httpsProxy', 'allProxy'] as const).map(key => html`<app-form-field label="${key === 'httpProxy' ? 'HTTP 代理' : key === 'httpsProxy' ? 'HTTPS 代理' : 'ALL 代理'}" .inline=${true}><input class="settings-input" aria-label="${key}" placeholder="例如 http://127.0.0.1:7890" .value=${this.config[key] ?? ''} .disabled=${!this.editable || this.busy || this.loading} @input=${(e: Event) => { this.config = { ...this.config, [key]: (e.target as HTMLInputElement).value }; }}></app-form-field>`)}
            ${this.config.baseUrl.startsWith('http://') ? html`<div role="note"><app-notice severity="warning">此仓库使用 HTTP，令牌与源码在内网明文传输。请使用只读访问令牌。</app-notice></div>` : nothing}
            <app-form-field label="仓库路径" .hint=${this.config.provider === 'github' ? '填写 owner/repository，例如 openai/example。' : '填写 group/project 或 group/subgroup/project，不要填写数字 ID 或 .git 后缀。'} .inline=${true}><input class="settings-input" aria-label="仓库路径" placeholder="例如 group/project" .required=${true} .disabled=${!this.editable || this.busy || this.loading} .value=${this.config.repositoryPath} @input=${(e: Event) => { this.config = { ...this.config, repositoryPath: (e.target as HTMLInputElement).value }; }}></app-form-field>
            <app-form-field label="分支、标签或 Commit" hint="留空同步仓库默认分支；完整 Commit 需在服务器上可获取。" .inline=${true}><input class="settings-input" aria-label="分支、标签或 Commit" placeholder="例如 main 或 refs/heads/release" .value=${this.config.ref ?? ''} .disabled=${!this.editable || this.busy || this.loading} @input=${(e: Event) => { this.config = { ...this.config, ref: (e.target as HTMLInputElement).value.trim() }; }}></app-form-field>
            ${this.config.provider !== 'github' ? html`<app-form-field label="Git 用户名" hint="PAT 留空使用 oauth2；Deploy Token 请填写其用户名。" .inline=${true}><input class="settings-input" aria-label="Git 用户名" .value=${this.config.gitUsername ?? ''} .disabled=${!this.editable || this.busy || this.loading} @input=${(e: Event) => { this.config = { ...this.config, gitUsername: (e.target as HTMLInputElement).value || undefined }; }}></app-form-field>` : nothing}
            <app-form-field label="允许的源码路径" hint="留空同步全部源码。疑似敏感内容仅提示并保留；较大文件按片段读取，快照总容量上限为 32MiB。" .inline=${true}><textarea class="settings-textarea" aria-label="允许的源码路径" title="每行一个目录前缀，并以 / 结尾" placeholder="每行一个目录，例如：&#10;apps/db-ops-api/src/&#10;frontend/src/" .disabled=${!this.editable || this.busy || this.loading} .value=${this.config.allowedPaths.join('\n')} @input=${(e: Event) => { this.config = { ...this.config, allowedPaths: (e.target as HTMLTextAreaElement).value.split('\n') }; }}></textarea></app-form-field>
            <app-form-field label="模型读取" hint="开启后，Agent 可读取允许目录内的已同步源码片段，包括带敏感内容提示的原文；Git 访问令牌不会提供给模型。" .inline=${true}><label class="permission-control" for="allow-model-content"><input aria-label="允许模型读取源码内容" id="allow-model-content" type="checkbox" .checked=${this.config.allowModelContent} .disabled=${!this.editable || this.busy || this.loading} @change=${(e: Event) => { this.config = { ...this.config, allowModelContent: (e.target as HTMLInputElement).checked }; }}><strong>允许模型读取源码内容</strong></label></app-form-field>
            ${this.editable ? html`<div class="action-row"><div class="action-content">
              <button class="btn-primary" type="submit" aria-describedby="source-save-scope" .disabled=${this.busy || this.loading}>${icons.save} 保存配置</button>
              <p id="source-save-scope" class="action-scope">保存仓库、版本、路径和模型读取规则等平台配置。同步需在下方单独启动。</p>
            </div></div>` : nothing}
          </form>
          ${this.editable ? html`<section class="sync-section">
            <h2>同步源码</h2>
            <app-form-field label="同步令牌" hint="留空沿用当前仓库已保存的令牌；输入新值仅覆盖本次，勾选保留或点击保存才会替换。令牌不会发送给 Agent。" .inline=${true}><input class="settings-input" aria-label="同步令牌" title="提交后立即清空输入" placeholder=${credential?.hasSavedToken ? "已保存令牌，留空沿用" : "请输入访问令牌"} type="password" autocomplete="off" .disabled=${this.busy || this.loading} .value=${this.token} @input=${(e: Event) => { this.token = (e.target as HTMLInputElement).value; }}></app-form-field>
            <app-form-field label="保留令牌" .inline=${true}><label class="permission-control"><input aria-label="保留同步令牌" type="checkbox" .checked=${this.retainToken} .disabled=${this.busy || this.loading} @change=${(e: Event) => { this.retainToken = (e.target as HTMLInputElement).checked; }}>保留同步令牌（同步成功后加密保存）</label></app-form-field>
            <div class="action-row"><div class="action-content"><span class="sync-status" role="status">${credentialStatus}</span></div></div>
            <div class="action-row"><div class="action-content"><button type="button" class="btn" data-action="save-token" .disabled=${credentialActionsDisabled || !this.token} @click=${() => this.manageCredential()}>${credential?.hasSavedToken ? '替换已保存令牌' : '保存令牌'}</button><button type="button" class="btn-ghost" data-action="delete-token" .disabled=${credentialActionsDisabled || !(credential?.hasStoredToken ?? credential?.hasSavedToken)} @click=${() => this.manageCredential(true)}>删除已保存令牌</button></div></div>
            <div class="action-row"><div class="action-content">
              <button type="button" class="btn" data-action="sync" aria-describedby="source-sync-scope" .disabled=${credentialActionsDisabled || (!this.token && !credential?.hasSavedToken)} @click=${this.sync}>${this.syncStatus ? icons['loader'] : icons['refresh-cw']} ${this.syncStatus ? '同步中…' : '同步源码'}</button>
              ${credential && !this.token && !credential.hasSavedToken && !this.busy ? html`<span class="sync-status">请输入令牌后开始同步</span>` : nothing}
              <p id="source-sync-scope" class="action-scope">按已保存的配置连接代码托管平台，读取指定版本并生成平台源码快照。</p>
            </div></div>
            ${this.syncStatus ? html`<div class="action-row"><p class="action-content sync-status" role="status" aria-live="polite">${this.syncStatus}</p></div>` : nothing}
          </section>` : nothing}
        </details>
      </app-card>
      <source-manifest @source-view-change=${this.sourceViewChanged} .revision=${this.revision}></source-manifest>
    </div>`;
  }
}
