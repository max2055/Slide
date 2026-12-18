import { LitElement, css, html, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { authFetch } from '../../../api/index.js';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.ts';
import { sharedFieldStyles } from '../../styles/shared-field-styles.ts';
import {
  settingsManagementHeaderStyles,
  sharedSettingsPageStyles,
} from '../../styles/shared-settings-page-styles.ts';
import { permissionMatches } from '../settings-navigation.ts';
import '../components/app-badge.ts';
import '../components/app-card.js';
import '../components/app-form-field.js';
import { showToast } from '../components/app-toast-container.js';

export type RuntimeSettingSource = 'db' | 'env' | 'default';

export type RuntimeSettingKey =
  | 'memoryPipelineEnabled'
  | 'memoryWorkspaceId'
  | 'memoryRetrievalMaxCount'
  | 'memoryRetrievalMaxTokens'
  | 'agentLongChat'
  | 'agentChatRunTimeoutMs'
  | 'agentRunTimeoutMs'
  | 'agentMaxIterations'
  | 'agentLoopThreshold'
  | 'llmTimeoutS'
  | 'streamIdleTimeoutS'
  | 'sessionRetentionDays'
  | 'sessionMaxMessages';

export interface RuntimeSettingsSnapshotDto {
  overrides: Partial<Record<RuntimeSettingKey, unknown>>;
  effective: {
    memoryPipelineEnabled: boolean;
    memoryWorkspaceId: string;
    memoryRetrievalMaxCount: number;
    memoryRetrievalMaxTokens: number;
    agentLongChat: boolean;
    agentChatRunTimeoutMs: number | null;
    agentRunTimeoutMs: number | null;
    agentMaxIterations: number | null;
    agentLoopThreshold: number | null;
    llmTimeoutS: number | null;
    streamIdleTimeoutS: number | null;
    sessionRetentionDays: number;
    sessionMaxMessages: number;
  };
  sources: Record<RuntimeSettingKey, RuntimeSettingSource>;
  hasStoredOverrides: boolean;
}

type BoolField = 'memoryPipelineEnabled' | 'agentLongChat';
type NumField = Exclude<RuntimeSettingKey, BoolField | 'memoryWorkspaceId'>;

const ERROR_MESSAGES: Readonly<Record<string, string>> = {
  RUNTIME_SETTINGS_INVALID: '部分参数格式或取值范围无效，请检查高亮提示。',
  MEMORY_WORKSPACE_ID_REQUIRED: '启用记忆管线时必须填写工作区 ID（SLIDE_MEMORY_WORKSPACE_ID）。',
  AGENT_MAX_ITERATIONS_REQUIRES_LONG_CHAT: '未启用长对话模式时，最大迭代步数不能超过 200（请开启长对话模式或将步数调回 1–200）。',
  RUNTIME_SETTINGS_UNAVAILABLE: '无法访问平台配置存储，请稍后重试。',
  FORBIDDEN: '当前账号无权执行此操作。',
};

const FIELD_LABELS: Readonly<Partial<Record<RuntimeSettingKey, string>>> = {
  memoryWorkspaceId: '工作区 ID',
};

const SOURCE_LABELS: Readonly<Record<RuntimeSettingSource, { text: string; variant: 'ok' | 'info' | 'muted' }>> = {
  db: { text: '数据库覆盖', variant: 'ok' },
  env: { text: '环境变量', variant: 'info' },
  default: { text: '默认值', variant: 'muted' },
};

const NUM_BOUNDS: Readonly<Record<NumField, { min: number; max: number; label: string }>> = {
  memoryRetrievalMaxCount: { min: 0, max: 20, label: '最大召回条数' },
  memoryRetrievalMaxTokens: { min: 0, max: 32768, label: '最大召回 Token 数' },
  agentChatRunTimeoutMs: { min: 5000, max: 86_400_000, label: '对话单次运行超时（ms）' },
  agentRunTimeoutMs: { min: 5000, max: 1_800_000, label: '通用运行超时（ms）' },
  agentMaxIterations: { min: 1, max: 1000, label: '最大迭代步数' },
  agentLoopThreshold: { min: 1, max: 1000, label: '工具循环保护阈值' },
  llmTimeoutS: { min: 1, max: 3600, label: '模型请求超时（秒）' },
  streamIdleTimeoutS: { min: 1, max: 3600, label: '流式空闲超时（秒）' },
  sessionRetentionDays: { min: 1, max: 36500, label: '会话保留天数' },
  sessionMaxMessages: { min: 10, max: 100_000, label: '单会话最大消息数' },
};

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

  // Form drafts
  @state() private memoryPipelineEnabled = false;
  @state() private memoryWorkspaceId = '';
  @state() private memoryRetrievalMaxCount = '';
  @state() private memoryRetrievalMaxTokens = '';
  @state() private agentLongChat = false;
  @state() private agentChatRunTimeoutMs = '';
  @state() private agentRunTimeoutMs = '';
  @state() private agentMaxIterations = '';
  @state() private agentLoopThreshold = '';
  @state() private llmTimeoutS = '';
  @state() private streamIdleTimeoutS = '';
  @state() private sessionRetentionDays = '';
  @state() private sessionMaxMessages = '';

  // Track which fields the user explicitly touched so untouched env/default values stay inherited.
  private dirty = new Set<RuntimeSettingKey>();
  private badInputs = new Set<NumField>();
  private loadSeq = 0;

  static styles = [sharedSettingsPageStyles, settingsManagementHeaderStyles, sharedFieldStyles, sharedBtnStyles, css`
    :host { color: var(--text); max-width: 56rem; }
    .page-header { margin-bottom: 0; }
    .header-meta { display: flex; align-items: center; gap: var(--space-sm); flex-wrap: wrap; }
    .stack { display: grid; gap: var(--space-lg); }
    .section-title { margin: 0 0 var(--space-xs); font-size: var(--text-base); font-weight: 600; color: var(--text-strong); }
    .section-desc { margin: 0 0 var(--space-md); font-size: var(--text-sm); color: var(--muted); }
    .banner {
      padding: var(--space-sm) var(--space-md);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--card);
      color: var(--muted);
      font-size: var(--text-sm);
      line-height: 1.6;
    }
    .banner--error { border-color: var(--danger); color: var(--danger); }
    .field-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-md); }
    @media (max-width: 720px) { .field-grid { grid-template-columns: 1fr; } }
    .field-grid .span-2 { grid-column: 1 / -1; }
    .field-grid app-form-field { margin-bottom: 0; }
    .field-head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-xs); margin-bottom: var(--space-xs); font-size: var(--text-xs); color: var(--muted); }
    .field-head code { font-family: var(--font-mono, monospace); font-size: 0.72rem; }
    .field-head-right { display: inline-flex; align-items: center; gap: var(--space-xs); }
    .btn-link {
      border: none;
      background: transparent;
      color: var(--accent);
      font: inherit;
      font-size: var(--text-xs);
      cursor: pointer;
      padding: 0;
    }
    .btn-link:hover { text-decoration: underline; }
    .btn-link:disabled { opacity: 0.5; cursor: not-allowed; text-decoration: none; }
    input:not([type="checkbox"]) {
      box-sizing: border-box;
      width: 100%;
      min-width: 0;
      min-height: 2.5rem;
      padding: var(--space-sm) var(--space-md);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      background: var(--card);
      color: var(--text-strong);
      font: inherit;
    }
    input:focus { border-color: var(--accent); outline: 2px solid var(--accent-subtle); }
    input:disabled { opacity: 0.65; cursor: not-allowed; }
    .toggle-row {
      display: flex;
      align-items: center;
      gap: var(--space-sm);
      min-height: 2.25rem;
      cursor: pointer;
      color: var(--text-strong);
    }
    .toggle-row input { width: 1rem; height: 1rem; flex: 0 0 auto; }
    .actions {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: var(--space-sm);
      flex-wrap: wrap;
    }
    .skeleton { min-height: 10rem; border-radius: var(--radius-md); background: var(--border); opacity: 0.35; }
  `];

  private get editable(): boolean {
    if (!this.permissions) return false;
    return this.permissions.has('admin:*') || permissionMatches(this.permissions, 'config:manage');
  }

  private get busy(): boolean {
    return this.loading || this.saving;
  }

  override connectedCallback(): void {
    super.connectedCallback();
    void this.load();
  }

  override disconnectedCallback(): void {
    this.loadSeq += 1;
    super.disconnectedCallback();
  }

  private applyFieldFromSnapshot(key: RuntimeSettingKey, dto: RuntimeSettingsSnapshotDto): void {
    const eff = dto.effective;
    switch (key) {
      case 'memoryPipelineEnabled': this.memoryPipelineEnabled = eff.memoryPipelineEnabled; break;
      case 'memoryWorkspaceId': this.memoryWorkspaceId = eff.memoryWorkspaceId; break;
      case 'memoryRetrievalMaxCount': this.memoryRetrievalMaxCount = String(eff.memoryRetrievalMaxCount); break;
      case 'memoryRetrievalMaxTokens': this.memoryRetrievalMaxTokens = String(eff.memoryRetrievalMaxTokens); break;
      case 'agentLongChat': this.agentLongChat = eff.agentLongChat; break;
      case 'agentChatRunTimeoutMs': this.agentChatRunTimeoutMs = eff.agentChatRunTimeoutMs === null ? '' : String(eff.agentChatRunTimeoutMs); break;
      case 'agentRunTimeoutMs': this.agentRunTimeoutMs = eff.agentRunTimeoutMs === null ? '' : String(eff.agentRunTimeoutMs); break;
      case 'agentMaxIterations': this.agentMaxIterations = eff.agentMaxIterations === null ? '' : String(eff.agentMaxIterations); break;
      case 'agentLoopThreshold': this.agentLoopThreshold = eff.agentLoopThreshold === null ? '' : String(eff.agentLoopThreshold); break;
      case 'llmTimeoutS': this.llmTimeoutS = eff.llmTimeoutS === null ? '' : String(eff.llmTimeoutS); break;
      case 'streamIdleTimeoutS': this.streamIdleTimeoutS = eff.streamIdleTimeoutS === null ? '' : String(eff.streamIdleTimeoutS); break;
      case 'sessionRetentionDays': this.sessionRetentionDays = String(eff.sessionRetentionDays); break;
      case 'sessionMaxMessages': this.sessionMaxMessages = String(eff.sessionMaxMessages); break;
    }
  }

  private syncFromSnapshot(dto: RuntimeSettingsSnapshotDto, preserveDirty = false): void {
    this.snapshot = dto;
    if (!preserveDirty) {
      this.dirty.clear();
      this.badInputs.clear();
    }
    const keys: RuntimeSettingKey[] = [
      'memoryPipelineEnabled', 'memoryWorkspaceId', 'memoryRetrievalMaxCount', 'memoryRetrievalMaxTokens',
      'agentLongChat', 'agentChatRunTimeoutMs', 'agentRunTimeoutMs', 'agentMaxIterations',
      'agentLoopThreshold', 'llmTimeoutS', 'streamIdleTimeoutS', 'sessionRetentionDays', 'sessionMaxMessages',
    ];
    for (const key of keys) {
      if (!preserveDirty || !this.dirty.has(key)) {
        this.applyFieldFromSnapshot(key, dto);
      }
    }
  }

  private async load(): Promise<void> {
    const seq = ++this.loadSeq;
    this.loading = true;
    this.loadError = '';
    this.errorMessage = '';
    try {
      const res = await authFetch('/api/config/runtime-settings');
      if (seq !== this.loadSeq || !this.isConnected) return;
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        if (seq !== this.loadSeq || !this.isConnected) return;
        this.loadError = ERROR_MESSAGES[String((body as { error?: unknown }).error ?? '')] ?? `加载失败（HTTP ${res.status}）`;
        return;
      }
      const dto = await res.json() as RuntimeSettingsSnapshotDto;
      if (seq !== this.loadSeq || !this.isConnected) return;
      this.syncFromSnapshot(dto);
    } catch {
      if (seq === this.loadSeq && this.isConnected) this.loadError = '网络异常，无法读取运行参数配置。';
    } finally {
      if (seq === this.loadSeq && this.isConnected) this.loading = false;
    }
  }

  private readNumDraft(key: NumField): string {
    return this[key];
  }

  private writeNumDraft(key: NumField, input: HTMLInputElement): void {
    if (input.validity?.badInput) {
      // Avoid writing input.value ("") back to the Lit property while typing partial input like "1e".
      this.badInputs.add(key);
    } else {
      this[key] = input.value;
      this.badInputs.delete(key);
    }
    this.dirty.add(key);
    this.errorMessage = '';
  }

  private async clearFieldOverride(key: RuntimeSettingKey): Promise<void> {
    if (!this.editable || this.busy) return;
    this.saving = true;
    this.errorMessage = '';
    try {
      const res = await authFetch('/api/config/runtime-settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ [key]: null }),
      });
      const body = await res.json().catch(() => ({})) as Record<string, unknown>;
      if (!this.isConnected) return;
      if (!res.ok) {
        this.errorMessage = ERROR_MESSAGES[String(body.error ?? '')] ?? `清除失败（HTTP ${res.status}）`;
        return;
      }
      this.dirty.delete(key);
      this.badInputs.delete(key as NumField);
      this.syncFromSnapshot(body as unknown as RuntimeSettingsSnapshotDto, true);
      showToast('已恢复为环境变量或默认值', 'success');
    } catch {
      if (this.isConnected) this.errorMessage = '网络异常，未能清除覆盖。';
    } finally {
      if (this.isConnected) this.saving = false;
    }
  }

  private async save(e: Event): Promise<void> {
    e.preventDefault();
    if (!this.editable || this.busy || !this.snapshot) return;
    this.errorMessage = '';

    const payload: Partial<Record<RuntimeSettingKey, unknown>> = {};
    for (const key of this.dirty) {
      if (key === 'memoryPipelineEnabled' || key === 'agentLongChat') {
        payload[key] = this[key];
      } else if (key === 'memoryWorkspaceId') {
        const trimmed = this.memoryWorkspaceId.trim();
        payload[key] = trimmed === '' ? null : trimmed;
      } else {
        if (this.badInputs.has(key)) {
          this.errorMessage = `「${NUM_BOUNDS[key].label}」必须为非负整数。`;
          return;
        }
        const parsed = parseOptionalInt(this.readNumDraft(key));
        if (parsed === 'invalid') {
          this.errorMessage = `「${NUM_BOUNDS[key].label}」必须为非负整数。`;
          return;
        }
        if (parsed !== null) {
          const { min, max, label } = NUM_BOUNDS[key];
          if (parsed < min || parsed > max) {
            this.errorMessage = `「${label}」须在 ${min}–${max} 之间。`;
            return;
          }
        }
        payload[key] = parsed;
      }
    }

    const clearingDbWorkspace = this.dirty.has('memoryWorkspaceId')
      && this.memoryWorkspaceId.trim() === ''
      && this.snapshot.sources.memoryWorkspaceId === 'db';
    if (this.memoryPipelineEnabled && !this.memoryWorkspaceId.trim() && !clearingDbWorkspace) {
      this.errorMessage = ERROR_MESSAGES.MEMORY_WORKSPACE_ID_REQUIRED;
      return;
    }
    const maxIterWillBeDb = this.dirty.has('agentMaxIterations')
      ? payload.agentMaxIterations !== null
      : this.snapshot.sources.agentMaxIterations === 'db';
    const nextMaxIter = this.dirty.has('agentMaxIterations')
      ? (payload.agentMaxIterations as number | null)
      : this.snapshot.effective.agentMaxIterations;
    if (!this.agentLongChat && maxIterWillBeDb && nextMaxIter !== null && nextMaxIter > 200) {
      this.errorMessage = ERROR_MESSAGES.AGENT_MAX_ITERATIONS_REQUIRES_LONG_CHAT;
      return;
    }
    if (Object.keys(payload).length === 0) {
      showToast('没有待保存的修改', 'info');
      return;
    }

    this.saving = true;
    try {
      const res = await authFetch('/api/config/runtime-settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => ({})) as Record<string, unknown>;
      if (!this.isConnected) return;
      if (!res.ok) {
        const rawField = typeof body.field === 'string' ? body.field : '';
        const fieldLabel = Object.hasOwn(NUM_BOUNDS, rawField)
          ? NUM_BOUNDS[rawField as NumField].label
          : FIELD_LABELS[rawField as RuntimeSettingKey];
        const field = fieldLabel ? `（${fieldLabel}）` : '';
        this.errorMessage = `${ERROR_MESSAGES[String(body.error ?? '')] ?? `保存失败（HTTP ${res.status}）`}${field}`;
        return;
      }
      this.syncFromSnapshot(body as unknown as RuntimeSettingsSnapshotDto);
      showToast('运行参数已保存并生效', 'success');
    } catch {
      if (this.isConnected) this.errorMessage = '网络异常，保存失败。';
    } finally {
      if (this.isConnected) this.saving = false;
    }
  }

  private async resetAll(): Promise<void> {
    if (!this.editable || this.busy || !this.snapshot?.hasStoredOverrides) return;
    if (!window.confirm('确定清除全部数据库覆盖项，恢复为环境变量或代码默认值吗？')) return;
    this.saving = true;
    this.errorMessage = '';
    try {
      const res = await authFetch('/api/config/runtime-settings', { method: 'DELETE' });
      const body = await res.json().catch(() => ({})) as Record<string, unknown>;
      if (!this.isConnected) return;
      if (!res.ok) {
        this.errorMessage = ERROR_MESSAGES[String(body.error ?? '')] ?? `重置失败（HTTP ${res.status}）`;
        return;
      }
      this.syncFromSnapshot(body as unknown as RuntimeSettingsSnapshotDto);
      showToast('已清除全部数据库覆盖项', 'success');
    } catch {
      if (this.isConnected) this.errorMessage = '网络异常，重置失败。';
    } finally {
      if (this.isConnected) this.saving = false;
    }
  }

  private renderFieldHead(key: RuntimeSettingKey, envName: string) {
    const source = this.snapshot?.sources[key] ?? 'default';
    const meta = SOURCE_LABELS[source];
    return html`
      <div class="field-head">
        <code>${envName}</code>
        <span class="field-head-right">
          <app-badge variant=${meta.variant}>${meta.text}</app-badge>
          ${source === 'db' && this.editable ? html`
            <button
              type="button"
              class="btn-link"
              data-clear=${key}
              ?disabled=${this.busy}
              @click=${() => void this.clearFieldOverride(key)}
            >清除覆盖</button>
          ` : nothing}
        </span>
      </div>
    `;
  }

  private renderNumField(
    key: NumField,
    label: string,
    envName: string,
    placeholder: string,
    hint: string,
    disabled: boolean,
  ) {
    const { min, max } = NUM_BOUNDS[key];
    return html`
      <app-form-field label=${label} hint=${hint}>
        ${this.renderFieldHead(key, envName)}
        <input
          type="number"
          inputmode="numeric"
          min=${min}
          max=${max}
          step="1"
          aria-label=${label}
          placeholder=${placeholder}
          .value=${this.readNumDraft(key)}
          ?disabled=${disabled}
          @input=${(e: Event) => this.writeNumDraft(key, e.target as HTMLInputElement)}
        />
      </app-form-field>
    `;
  }

  override render() {
    const disabled = !this.editable || this.busy;
    return html`
      <div class="stack">
        <div class="page-header">
          <div>
            <div class="header-meta">
              <h1>运行参数</h1>
              ${this.snapshot ? (this.snapshot.hasStoredOverrides
                ? html`<app-badge variant="ok">已启用数据库覆盖</app-badge>`
                : html`<app-badge variant="muted">沿用环境 / 默认值</app-badge>`) : nothing}
            </div>
            <p>优先级：数据库覆盖（<code>system_config.runtime.settings</code>） &gt; 环境变量 &gt; 代码默认值。留空可选数值项可清除覆盖。</p>
          </div>
          <button
            type="button"
            class="btn btn-refresh"
            aria-busy=${String(this.loading)}
            ?disabled=${this.busy}
            @click=${() => void this.load()}
          >刷新</button>
        </div>

        ${!this.editable && this.permissions !== null ? html`
          <div class="banner" role="note">当前账号仅具查看权限（需要 <code>config:manage</code> 或管理员权限才能修改）。</div>
        ` : nothing}

        ${this.loading ? html`<div class="skeleton" role="status" aria-label="正在加载运行参数"></div>`
          : this.loadError ? html`<app-card><div class="banner banner--error">${this.loadError}</div></app-card>`
          : html`
            <form class="stack" novalidate @submit=${(e: Event) => void this.save(e)}>
              ${this.errorMessage ? html`<div class="banner banner--error" role="alert">${this.errorMessage}</div>` : nothing}

              <app-card>
                <h2 class="section-title">记忆管线（4 项）</h2>
                <p class="section-desc">控制长期记忆提取与召回上限，保存后对新发起的对话与记忆请求生效。</p>
                <div class="field-grid">
                  <app-form-field class="span-2" label="启用记忆管线" hint="启用前需指定工作区 ID。">
                    ${this.renderFieldHead('memoryPipelineEnabled', 'SLIDE_MEMORY_PIPELINE_ENABLED')}
                    <label class="toggle-row">
                      <input
                        type="checkbox"
                        aria-label="启用记忆管线"
                        .checked=${this.memoryPipelineEnabled}
                        ?disabled=${disabled}
                        @change=${(e: Event) => {
                          this.memoryPipelineEnabled = (e.target as HTMLInputElement).checked;
                          this.dirty.add('memoryPipelineEnabled');
                          this.errorMessage = '';
                        }}
                      />
                      <span>开启自动记忆提取与检索召回</span>
                    </label>
                  </app-form-field>

                  <app-form-field class="span-2" label="工作区 ID" hint="用于隔离不同环境的记忆记录（1–128 字符，不含控制字符）。" ?required=${this.memoryPipelineEnabled}>
                    ${this.renderFieldHead('memoryWorkspaceId', 'SLIDE_MEMORY_WORKSPACE_ID')}
                    <input
                      type="text"
                      maxlength="128"
                      aria-label="工作区 ID"
                      placeholder="例如 prod-ops"
                      .value=${this.memoryWorkspaceId}
                      ?disabled=${disabled}
                      @input=${(e: Event) => {
                        this.memoryWorkspaceId = (e.target as HTMLInputElement).value;
                        this.dirty.add('memoryWorkspaceId');
                        this.errorMessage = '';
                      }}
                    />
                  </app-form-field>

                  ${this.renderNumField('memoryRetrievalMaxCount', '最大召回条数', 'SLIDE_MEMORY_RETRIEVAL_MAX_COUNT', '5', '范围 0–20，默认 5。', disabled)}
                  ${this.renderNumField('memoryRetrievalMaxTokens', '最大召回 Token 数', 'SLIDE_MEMORY_RETRIEVAL_MAX_TOKENS', '4096', '范围 0–32768，默认 4096。', disabled)}
                </div>
              </app-card>

              <app-card>
                <h2 class="section-title">Agent 运行与超时（7 项）</h2>
                <p class="section-desc">保存后对新发起的对话、后台分析与定时任务生效；不影响正在运行的任务。</p>
                <div class="field-grid">
                  <app-form-field class="span-2" label="长对话模式" hint="启用后对话默认迭代熔断提升至 1000 步并开启资源预算。">
                    ${this.renderFieldHead('agentLongChat', 'AGENT_RUNTIME_LONG_CHAT')}
                    <label class="toggle-row">
                      <input
                        type="checkbox"
                        aria-label="启用长对话模式"
                        .checked=${this.agentLongChat}
                        ?disabled=${disabled}
                        @change=${(e: Event) => {
                          this.agentLongChat = (e.target as HTMLInputElement).checked;
                          this.dirty.add('agentLongChat');
                          this.errorMessage = '';
                        }}
                      />
                      <span>启用长对话运行策略</span>
                    </label>
                  </app-form-field>

                  ${this.renderNumField('agentChatRunTimeoutMs', '对话单次运行超时（ms）', 'AGENT_CHAT_RUN_TIMEOUT_MS', '未设置（不限）', '仅作用于 chat，范围 5000–86400000（24 小时）。留空恢复默认。', disabled)}
                  ${this.renderNumField('agentRunTimeoutMs', '通用运行超时（ms）', 'AGENT_RUN_TIMEOUT_MS', '120000', '范围 5000–1800000（30 分钟），默认 120000。', disabled)}
                  ${this.renderNumField('agentMaxIterations', '最大迭代步数', 'AGENT_MAX_ITERATIONS', '40（长对话 1000）', '标准模式 1–200，长对话模式 1–1000（cron 上限 40，invoke 上限 8）。留空恢复默认。', disabled)}
                  ${this.renderNumField('agentLoopThreshold', '工具循环保护阈值', 'AGENT_LOOP_THRESHOLD', '5', '范围 1–1000，默认 5。', disabled)}
                  ${this.renderNumField('llmTimeoutS', '模型请求超时（秒）', 'SLIDE_LLM_TIMEOUT_S', '300', '范围 1–3600，默认 300（Cron 仍受任务自身超时上限约束）。', disabled)}
                  ${this.renderNumField('streamIdleTimeoutS', '流式空闲超时（秒）', 'SLIDE_STREAM_IDLE_TIMEOUT_S', '跟随模型超时 / 60', '范围 1–3600，留空恢复默认。', disabled)}
                </div>
              </app-card>

              <app-card>
                <h2 class="section-title">会话清理（2 项）</h2>
                <p class="section-desc">定时清理任务在每次执行前动态读取当前配置，无需重启。</p>
                <div class="field-grid">
                  ${this.renderNumField('sessionRetentionDays', '会话保留天数', 'SESSION_RETENTION_DAYS', '30', '范围 1–36500，默认 30 天。', disabled)}
                  ${this.renderNumField('sessionMaxMessages', '单会话最大消息数', 'SESSION_MAX_MESSAGES', '2000', '范围 10–100000，默认 2000 条。', disabled)}
                </div>
              </app-card>

              ${this.editable ? html`
                <div class="actions">
                  <button
                    type="button"
                    class="btn"
                    data-action="reset"
                    ?disabled=${this.busy || !this.snapshot?.hasStoredOverrides}
                    @click=${() => void this.resetAll()}
                  >恢复全部默认</button>
                  <button
                    type="submit"
                    class="btn btn-primary"
                    data-action="save"
                    ?disabled=${this.busy}
                  >${this.saving ? '保存中…' : '保存设置'}</button>
                </div>
              ` : nothing}
            </form>
          `}
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'runtime-settings-page': RuntimeSettingsPage;
  }
}
