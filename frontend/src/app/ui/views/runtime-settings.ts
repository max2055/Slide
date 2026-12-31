import { LitElement, css, html, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { authFetch } from '../../../api/index.js';
import { icons } from '../../../icons.js';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.ts';
import { sharedFieldStyles } from '../../styles/shared-field-styles.ts';
import { sharedSkeletonStyles } from '../../styles/shared-skeleton-styles.ts';
import { sharedSettingsPageStyles, settingsFormPageStyles, settingsControlStyles, settingsEditorActionsStyles, settingsSkeletonStyles } from '../../styles/shared-settings-page-styles.ts';
import { sharedSettingsPanelStyles } from '../../styles/shared-view-styles.ts';
import { permissionMatches } from '../settings-navigation.ts';
import '../components/app-badge.ts';
import '../components/app-card.js';
import '../components/app-dialog.js';
import '../components/app-form-field.js';
import '../components/app-notice.js';
import { showToast } from '../components/app-toast-container.js';

export type RuntimeSettingSource = 'db' | 'env' | 'default';
export type RuntimeSettingKey =
  | 'memoryPipelineEnabled' | 'memoryWorkspaceId' | 'memoryRetrievalMaxCount' | 'memoryRetrievalMaxTokens'
  | 'agentLongChat' | 'agentChatRunTimeoutMs' | 'agentRunTimeoutMs' | 'agentMaxIterations'
  | 'agentLoopThreshold' | 'llmTimeoutS' | 'streamIdleTimeoutS' | 'sessionRetentionDays' | 'sessionMaxMessages';

export interface RuntimeSettingsSnapshotDto {
  overrides: Partial<Record<RuntimeSettingKey, unknown>>;
  effective: {
    memoryPipelineEnabled: boolean; memoryWorkspaceId: string; memoryRetrievalMaxCount: number; memoryRetrievalMaxTokens: number;
    agentLongChat: boolean; agentChatRunTimeoutMs: number | null; agentRunTimeoutMs: number | null; agentMaxIterations: number | null;
    agentLoopThreshold: number | null; llmTimeoutS: number | null; streamIdleTimeoutS: number | null;
    sessionRetentionDays: number; sessionMaxMessages: number;
  };
  sources: Record<RuntimeSettingKey, RuntimeSettingSource>;
  hasStoredOverrides: boolean;
}

type BoolField = 'memoryPipelineEnabled' | 'agentLongChat';
type NumField = Exclude<RuntimeSettingKey, BoolField | 'memoryWorkspaceId'>;
type RuntimeDraft = Record<BoolField, boolean> & Record<Exclude<RuntimeSettingKey, BoolField>, string>;

const ERROR_MESSAGES: Readonly<Record<string, string>> = {
  RUNTIME_SETTINGS_INVALID: '部分参数格式或取值范围无效，请检查高亮提示。',
  MEMORY_WORKSPACE_ID_REQUIRED: '启用记忆管线时必须填写工作区 ID（SLIDE_MEMORY_WORKSPACE_ID）。',
  AGENT_MAX_ITERATIONS_REQUIRES_LONG_CHAT: '未启用长对话模式时，最大迭代步数不能超过 200（请开启长对话模式或将步数调回 1–200）。',
  RUNTIME_SETTINGS_UNAVAILABLE: '无法访问平台配置存储，请稍后重试。',
  FORBIDDEN: '当前账号无权执行此操作。',
};
const SOURCE_LABELS: Readonly<Record<RuntimeSettingSource, { text: string; variant: 'ok' | 'info' | 'muted' }>> = {
  db: { text: '数据库覆盖', variant: 'ok' }, env: { text: '环境变量', variant: 'info' }, default: { text: '默认值', variant: 'muted' },
};

interface NumSpec { key: NumField; label: string; env: string; placeholder: string; hint: string; min: number; max: number; }
const MEMORY_NUM_FIELDS: readonly NumSpec[] = [
  { key: 'memoryRetrievalMaxCount', label: '最大召回条数', env: 'SLIDE_MEMORY_RETRIEVAL_MAX_COUNT', placeholder: '5', hint: '范围 0–20，默认 5。', min: 0, max: 20 },
  { key: 'memoryRetrievalMaxTokens', label: '最大召回 Token 数', env: 'SLIDE_MEMORY_RETRIEVAL_MAX_TOKENS', placeholder: '4096', hint: '范围 0–32768，默认 4096。', min: 0, max: 32768 },
];
const AGENT_NUM_FIELDS: readonly NumSpec[] = [
  { key: 'agentChatRunTimeoutMs', label: '对话单次运行超时（ms）', env: 'AGENT_CHAT_RUN_TIMEOUT_MS', placeholder: '未设置（不限）', hint: '仅作用于 chat，范围 5000–86400000（24 小时）。留空恢复默认。', min: 5000, max: 86_400_000 },
  { key: 'agentRunTimeoutMs', label: '通用运行超时（ms）', env: 'AGENT_RUN_TIMEOUT_MS', placeholder: '120000', hint: '范围 5000–1800000（30 分钟），默认 120000。', min: 5000, max: 1_800_000 },
  { key: 'agentMaxIterations', label: '最大迭代步数', env: 'AGENT_MAX_ITERATIONS', placeholder: '40（长对话 1000）', hint: '标准模式 1–200，长对话模式 1–1000（cron 上限 40，invoke 上限 8）。留空恢复默认。', min: 1, max: 1000 },
  { key: 'agentLoopThreshold', label: '工具循环保护阈值', env: 'AGENT_LOOP_THRESHOLD', placeholder: '5', hint: '范围 1–1000，默认 5。', min: 1, max: 1000 },
  { key: 'llmTimeoutS', label: '模型请求超时（秒）', env: 'SLIDE_LLM_TIMEOUT_S', placeholder: '300', hint: '范围 1–3600，默认 300（Cron 仍受任务自身超时上限约束）。', min: 1, max: 3600 },
  { key: 'streamIdleTimeoutS', label: '流式空闲超时（秒）', env: 'SLIDE_STREAM_IDLE_TIMEOUT_S', placeholder: '跟随模型超时 / 60', hint: '范围 1–3600，留空恢复默认。', min: 1, max: 3600 },
];
const SESSION_NUM_FIELDS: readonly NumSpec[] = [
  { key: 'sessionRetentionDays', label: '会话保留天数', env: 'SESSION_RETENTION_DAYS', placeholder: '30', hint: '范围 1–36500，默认 30 天。', min: 1, max: 36500 },
  { key: 'sessionMaxMessages', label: '单会话最大消息数', env: 'SESSION_MAX_MESSAGES', placeholder: '2000', hint: '范围 10–100000，默认 2000 条。', min: 10, max: 100_000 },
];
const NUM_BOUNDS = Object.fromEntries([...MEMORY_NUM_FIELDS, ...AGENT_NUM_FIELDS, ...SESSION_NUM_FIELDS].map(f => [f.key, f])) as Readonly<Record<NumField, NumSpec>>;
const ALL_KEYS: readonly RuntimeSettingKey[] = ['memoryPipelineEnabled', 'memoryWorkspaceId', 'agentLongChat', ...Object.keys(NUM_BOUNDS) as NumField[]];

const emptyDraft = (): RuntimeDraft => ({
  memoryPipelineEnabled: false, memoryWorkspaceId: '', memoryRetrievalMaxCount: '', memoryRetrievalMaxTokens: '',
  agentLongChat: false, agentChatRunTimeoutMs: '', agentRunTimeoutMs: '', agentMaxIterations: '',
  agentLoopThreshold: '', llmTimeoutS: '', streamIdleTimeoutS: '', sessionRetentionDays: '', sessionMaxMessages: '',
});

function parseOptionalInt(raw: string): number | null | 'invalid' {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!/^\d+$/u.test(trimmed)) return 'invalid';
  const num = Number(trimmed);
  return Number.isSafeInteger(num) ? num : 'invalid';
}

@customElement('runtime-settings-page')
export class RuntimeSettingsPage extends LitElement {
  @property({ attribute: false }) permissions: Set<string> | null = null;
  @state() private snapshot: RuntimeSettingsSnapshotDto | null = null;
  @state() private loading = true;
  @state() private loadError = '';
  @state() private saving = false;
  @state() private errorMessage = '';
  @state() private draft: RuntimeDraft = emptyDraft();
  @state() private confirmResetOpen = false;

  private dirty = new Set<RuntimeSettingKey>();
  private badInputs = new Set<NumField>();
  private loadSeq = 0;

  static styles = [sharedSettingsPageStyles, settingsFormPageStyles, settingsControlStyles, settingsEditorActionsStyles, settingsSkeletonStyles, sharedFieldStyles, sharedBtnStyles, sharedSkeletonStyles, sharedSettingsPanelStyles, css`
    .page-header { margin-bottom: 0; }
    .section-desc { margin: 0 0 var(--space-md); font-size: var(--text-sm); color: var(--muted); line-height: 1.5; }
    .field-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    @media (max-width: 720px) { .field-grid { grid-template-columns: 1fr; } }
    .field-grid .span-2 { grid-column: 1 / -1; }
    .field-head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-xs); margin-bottom: var(--space-xs); font-size: var(--text-xs); color: var(--muted); }
    .field-head code { font-family: var(--font-mono, monospace); font-size: 0.72rem; }
    .field-head-right { display: inline-flex; align-items: center; gap: var(--space-xs); }
    .btn-link { border: none; background: transparent; color: var(--accent-text); font: inherit; font-size: var(--text-xs); cursor: pointer; padding: 0; }
    .btn-link:hover { text-decoration: underline; }
    .btn-link:disabled { opacity: 0.5; cursor: not-allowed; text-decoration: none; }
    .toggle-row input { accent-color: var(--accent); }
    .settings-editor-actions svg { width: 1rem; height: 1rem; }
    .dialog-copy { margin: 0; color: var(--text); line-height: 1.6; }
  `];

  private get editable(): boolean { return Boolean(this.permissions && (this.permissions.has('admin:*') || permissionMatches(this.permissions, 'config:manage'))); }
  private get busy(): boolean { return this.loading || this.saving; }
  get sessionRetentionDays(): string { return this.draft.sessionRetentionDays; }

  override connectedCallback(): void { super.connectedCallback(); void this.load(); }
  override disconnectedCallback(): void { this.loadSeq += 1; super.disconnectedCallback(); }

  private syncFromSnapshot(dto: RuntimeSettingsSnapshotDto, preserveDirty = false): void {
    this.snapshot = dto;
    if (!preserveDirty) { this.dirty.clear(); this.badInputs.clear(); }
    const next: RuntimeDraft = { ...this.draft };
    for (const key of ALL_KEYS) {
      if (preserveDirty && this.dirty.has(key)) continue;
      const val = dto.effective[key];
      if (key === 'memoryPipelineEnabled' || key === 'agentLongChat') next[key] = Boolean(val);
      else next[key] = val === null ? '' : String(val);
    }
    this.draft = next;
  }

  private async load(): Promise<void> {
    const seq = ++this.loadSeq;
    this.loading = true; this.loadError = ''; this.errorMessage = '';
    try {
      const res = await authFetch('/api/config/runtime-settings');
      if (seq !== this.loadSeq || !this.isConnected) return;
      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as { error?: unknown };
        if (seq !== this.loadSeq || !this.isConnected) return;
        this.loadError = ERROR_MESSAGES[String(body.error ?? '')] ?? `加载失败（HTTP ${res.status}）`;
        return;
      }
      const dto = await res.json() as RuntimeSettingsSnapshotDto;
      if (seq === this.loadSeq && this.isConnected) this.syncFromSnapshot(dto);
    } catch {
      if (seq === this.loadSeq && this.isConnected) this.loadError = '网络异常，无法读取运行参数配置。';
    } finally {
      if (seq === this.loadSeq && this.isConnected) this.loading = false;
    }
  }

  private updateDraft<K extends RuntimeSettingKey>(key: K, value: RuntimeDraft[K]): void {
    this.draft = { ...this.draft, [key]: value };
    this.dirty.add(key);
    this.errorMessage = '';
  }

  private writeNumDraft(key: NumField, input: HTMLInputElement): void {
    if (input.validity?.badInput) this.badInputs.add(key);
    else { this.draft = { ...this.draft, [key]: input.value }; this.badInputs.delete(key); }
    this.dirty.add(key);
    this.errorMessage = '';
  }

  private async sendMutation(method: 'PUT' | 'DELETE', payload: unknown, opts: { clearKey?: RuntimeSettingKey; successToast: string; failLabel: string; netFail: string }): Promise<void> {
    this.saving = true; this.errorMessage = '';
    try {
      const res = await authFetch('/api/config/runtime-settings', {
        method, ...(payload !== undefined ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) } : {}),
      });
      const body = await res.json().catch(() => ({})) as Record<string, unknown>;
      if (!this.isConnected) return;
      if (!res.ok) {
        const rawField = typeof body.field === 'string' ? body.field : '';
        const fieldLabel = Object.hasOwn(NUM_BOUNDS, rawField) ? NUM_BOUNDS[rawField as NumField].label : rawField === 'memoryWorkspaceId' ? '工作区 ID' : '';
        this.errorMessage = `${ERROR_MESSAGES[String(body.error ?? '')] ?? `${opts.failLabel}（HTTP ${res.status}）`}${fieldLabel ? `（${fieldLabel}）` : ''}`;
        return;
      }
      if (opts.clearKey) { this.dirty.delete(opts.clearKey); this.badInputs.delete(opts.clearKey as NumField); }
      this.syncFromSnapshot(body as unknown as RuntimeSettingsSnapshotDto, Boolean(opts.clearKey));
      this.confirmResetOpen = false;
      showToast(opts.successToast, 'success');
    } catch {
      if (this.isConnected) this.errorMessage = opts.netFail;
    } finally {
      if (this.isConnected) this.saving = false;
    }
  }

  private clearFieldOverride(key: RuntimeSettingKey) {
    if (!this.editable || this.busy) return;
    return this.sendMutation('PUT', { [key]: null }, { clearKey: key, successToast: '已恢复为环境变量或默认值', failLabel: '清除失败', netFail: '网络异常，未能清除覆盖。' });
  }

  private async save(e: Event): Promise<void> {
    e.preventDefault();
    if (!this.editable || this.busy || !this.snapshot) return;
    this.errorMessage = '';
    const payload: Partial<Record<RuntimeSettingKey, unknown>> = {};
    for (const key of this.dirty) {
      if (key === 'memoryPipelineEnabled' || key === 'agentLongChat') payload[key] = this.draft[key];
      else if (key === 'memoryWorkspaceId') payload[key] = this.draft.memoryWorkspaceId.trim() || null;
      else {
        const spec = NUM_BOUNDS[key];
        const parsed = this.badInputs.has(key) ? 'invalid' : parseOptionalInt(this.draft[key]);
        if (parsed === 'invalid') { this.errorMessage = `「${spec.label}」必须为非负整数。`; return; }
        if (parsed !== null && (parsed < spec.min || parsed > spec.max)) { this.errorMessage = `「${spec.label}」须在 ${spec.min}–${spec.max} 之间。`; return; }
        payload[key] = parsed;
      }
    }
    const clearingDbWorkspace = this.dirty.has('memoryWorkspaceId') && !this.draft.memoryWorkspaceId.trim() && this.snapshot.sources.memoryWorkspaceId === 'db';
    if (this.draft.memoryPipelineEnabled && !this.draft.memoryWorkspaceId.trim() && !clearingDbWorkspace) { this.errorMessage = ERROR_MESSAGES.MEMORY_WORKSPACE_ID_REQUIRED; return; }
    const maxIterWillBeDb = this.dirty.has('agentMaxIterations') ? payload.agentMaxIterations !== null : this.snapshot.sources.agentMaxIterations === 'db';
    const nextMaxIter = this.dirty.has('agentMaxIterations') ? (payload.agentMaxIterations as number | null) : this.snapshot.effective.agentMaxIterations;
    if (!this.draft.agentLongChat && maxIterWillBeDb && nextMaxIter !== null && nextMaxIter > 200) { this.errorMessage = ERROR_MESSAGES.AGENT_MAX_ITERATIONS_REQUIRES_LONG_CHAT; return; }
    if (!Object.keys(payload).length) { showToast('没有待保存的修改', 'info'); return; }
    await this.sendMutation('PUT', payload, { successToast: '运行参数已保存并生效', failLabel: '保存失败', netFail: '网络异常，保存失败。' });
  }

  private async confirmResetAll(): Promise<void> {
    if (!this.editable || this.busy || !this.snapshot?.hasStoredOverrides) return;
    await this.sendMutation('DELETE', undefined, { successToast: '已清除全部数据库覆盖项', failLabel: '重置失败', netFail: '网络异常，重置失败。' });
  }

  private renderFieldHead(key: RuntimeSettingKey, envName: string) {
    const source = this.snapshot?.sources[key] ?? 'default', meta = SOURCE_LABELS[source];
    return html`<div class="field-head"><code>${envName}</code><span class="field-head-right"><app-badge variant=${meta.variant}>${meta.text}</app-badge>${source === 'db' && this.editable ? html`<button type="button" class="btn-link" data-clear=${key} ?disabled=${this.busy} @click=${() => void this.clearFieldOverride(key)}>清除覆盖</button>` : nothing}</span></div>`;
  }

  private renderNumField(spec: NumSpec, disabled: boolean) {
    return html`<app-form-field label=${spec.label} hint=${spec.hint}>
      ${this.renderFieldHead(spec.key, spec.env)}
      <input class="settings-input" type="number" inputmode="numeric" min=${spec.min} max=${spec.max} step="1" aria-label=${spec.label} placeholder=${spec.placeholder}
        .value=${this.draft[spec.key]} ?disabled=${disabled} @input=${(e: Event) => this.writeNumDraft(spec.key, e.target as HTMLInputElement)} />
    </app-form-field>`;
  }

  private renderBoolField(key: BoolField, label: string, env: string, ariaLabel: string, text: string, hint: string, disabled: boolean) {
    return html`<app-form-field class="span-2" label=${label} hint=${hint}>
      ${this.renderFieldHead(key, env)}
      <label class="toggle-row">
        <input type="checkbox" aria-label=${ariaLabel} .checked=${this.draft[key]} ?disabled=${disabled} @change=${(e: Event) => this.updateDraft(key, (e.target as HTMLInputElement).checked)} />
        <span>${text}</span>
      </label>
    </app-form-field>`;
  }

  override render() {
    const disabled = !this.editable || this.busy;
    const dirtyCount = this.dirty.size;
    return html`<div class="stack">
      <div class="page-header">
        <div class="page-header__copy">
          <div class="header-meta">
            <h1>运行参数</h1>
            ${this.snapshot ? html`<app-badge variant=${this.snapshot.hasStoredOverrides ? 'ok' : 'muted'}>${this.snapshot.hasStoredOverrides ? '已启用数据库覆盖' : '沿用环境 / 默认值'}</app-badge>` : nothing}
          </div>
          <p>优先级：数据库覆盖（<code>system_config.runtime.settings</code>） &gt; 环境变量 &gt; 代码默认值。留空可选数值项可清除覆盖。</p>
        </div>
        <div class="page-header__actions">
          <button type="button" class="btn btn-refresh" aria-busy=${String(this.loading)} ?disabled=${this.busy} @click=${() => void this.load()}>刷新</button>
        </div>
      </div>
      ${!this.editable && this.permissions !== null ? html`<div role="note"><app-notice severity="info">当前账号仅具查看权限（需要 <code>config:manage</code> 或管理员权限才能修改）。</app-notice></div>` : nothing}
      ${this.loading ? html`<div class="settings-skeleton" role="status" aria-label="正在加载运行参数"><div class="skeleton settings-skeleton__title"></div><div class="skeleton settings-skeleton__block"></div><div class="skeleton skeleton-line skeleton-line--long"></div></div>`
        : this.loadError ? html`<app-card><span slot="header">加载失败</span><div role="alert"><app-notice severity="error">${this.loadError}</app-notice></div><button slot="footer" type="button" class="btn btn-refresh" @click=${() => void this.load()}>重试</button></app-card>`
        : html`<form class="stack settings-editor" novalidate @submit=${(e: Event) => void this.save(e)}>
          ${this.editable ? html`<div class="settings-editor-actions">
            <div class="settings-editor-status">
              <span role="status">${this.saving ? '正在保存运行参数…' : dirtyCount > 0 ? `有 ${dirtyCount} 项未保存修改` : '无未保存的修改'}</span>
              ${this.errorMessage ? html`<div role="alert">${this.errorMessage}</div>` : nothing}
            </div>
            <button type="button" class="btn" data-action="reset" ?disabled=${this.busy || !this.snapshot?.hasStoredOverrides} @click=${() => { this.confirmResetOpen = true; }}>恢复全部默认</button>
            <button type="submit" class="btn-primary" data-action="save" ?disabled=${this.busy}>${icons.save} ${this.saving ? '保存中…' : '保存设置'}</button>
          </div>` : this.errorMessage ? html`<div role="alert"><app-notice severity="error">${this.errorMessage}</app-notice></div>` : nothing}
          <app-card>
            <span slot="header">记忆管线（4 项）</span>
            <p class="section-desc">控制长期记忆提取与召回上限，保存后对新发起的对话与记忆请求生效。</p>
            <div class="field-grid">
              ${this.renderBoolField('memoryPipelineEnabled', '启用记忆管线', 'SLIDE_MEMORY_PIPELINE_ENABLED', '启用记忆管线', '开启自动记忆提取与检索召回', '启用前需指定工作区 ID。', disabled)}
              <app-form-field class="span-2" label="工作区 ID" hint="用于隔离不同环境的记忆记录（1–128 字符，不含控制字符）。" ?required=${this.draft.memoryPipelineEnabled}>
                ${this.renderFieldHead('memoryWorkspaceId', 'SLIDE_MEMORY_WORKSPACE_ID')}
                <input class="settings-input" type="text" maxlength="128" aria-label="工作区 ID" placeholder="例如 prod-ops" .value=${this.draft.memoryWorkspaceId} ?disabled=${disabled} @input=${(e: Event) => this.updateDraft('memoryWorkspaceId', (e.target as HTMLInputElement).value)} />
              </app-form-field>
              ${MEMORY_NUM_FIELDS.map(f => this.renderNumField(f, disabled))}
            </div>
          </app-card>
          <app-card>
            <span slot="header">Agent 运行与超时（7 项）</span>
            <p class="section-desc">保存后对新发起的对话、后台分析与定时任务生效；不影响正在运行的任务。</p>
            <div class="field-grid">
              ${this.renderBoolField('agentLongChat', '长对话模式', 'AGENT_RUNTIME_LONG_CHAT', '启用长对话模式', '启用长对话运行策略', '启用后对话默认迭代熔断提升至 1000 步并开启资源预算。', disabled)}
              ${AGENT_NUM_FIELDS.map(f => this.renderNumField(f, disabled))}
            </div>
          </app-card>
          <app-card>
            <span slot="header">会话清理（2 项）</span>
            <p class="section-desc">定时清理任务在每次执行前动态读取当前配置，无需重启。</p>
            <div class="field-grid">${SESSION_NUM_FIELDS.map(f => this.renderNumField(f, disabled))}</div>
          </app-card>
        </form>`}
      ${this.confirmResetOpen ? html`<app-dialog .open=${true} size="sm" .closable=${!this.saving} title="恢复全部默认参数" @app-dialog-close=${() => { if (!this.saving) this.confirmResetOpen = false; }}>
        <p class="dialog-copy">确定清除全部数据库覆盖项，恢复为环境变量或代码默认值吗？</p>
        <div slot="footer">
          <button type="button" class="btn" ?disabled=${this.saving} @click=${() => { this.confirmResetOpen = false; }}>取消</button>
          <button type="button" class="btn-primary btn-danger" data-action="confirm-reset" ?disabled=${this.saving} @click=${() => void this.confirmResetAll()}>${this.saving ? '重置中…' : '确认重置'}</button>
        </div>
      </app-dialog>` : nothing}
    </div>`;
  }
}

declare global { interface HTMLElementTagNameMap { 'runtime-settings-page': RuntimeSettingsPage; } }
