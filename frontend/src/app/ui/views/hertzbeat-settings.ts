import { LitElement, css, html, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { authFetch } from '../../../api/index.js';
import { icons } from '../../../icons.js';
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
import './hertzbeat-alert-rule-bindings.ts';
import type { HertzbeatAlertRuleBindings } from './hertzbeat-alert-rule-bindings.ts';
import './hertzbeat-unclaimed-import.ts';
import type { HertzbeatUnclaimedImport } from './hertzbeat-unclaimed-import.ts';

export type HertzBeatAuthMode = 'password' | 'token';

export interface HertzBeatConfigDto {
  enabled: boolean;
  sourceId: string;
  apiOrigin: string;
  uiOrigin: string | null;
  authMode: HertzBeatAuthMode;
  username: string;
  hasPassword: boolean;
  hasToken: boolean;
  passwordUnusable: boolean;
  tokenUnusable: boolean;
  allowedMonitorHosts: string[];
  hasHistoricalEvents: boolean;
}

export interface HertzBeatTestResultDto {
  ok: boolean;
  totalMonitors?: number;
  appsCount?: number;
  warehouseAvailable?: boolean | null;
  latencyMs: number;
  errorCode?: string;
}

const ERROR_MESSAGES: Readonly<Record<string, string>> = {
  HERTZBEAT_CONFIG_INVALID: '配置格式无效，请检查表单字段。',
  HERTZBEAT_ORIGIN_INVALID: 'API 地址须为裸 http(s):// 源地址（不含路径、查询参数或凭据）。',
  HERTZBEAT_ORIGIN_DENIED: 'API 地址命中拒绝网段（云元数据、特殊地址或 Slide 自身端口）。',
  HERTZBEAT_ORIGIN_DNS_FAILED: '无法解析 API 地址主机名或 DNS 解析超时。',
  HERTZBEAT_UI_ORIGIN_INVALID: '浏览器跳转地址须为裸 http(s):// 源地址。',
  HERTZBEAT_SOURCE_ID_INVALID: '实例标识仅允许 1–64 位字母、数字及 ._ -，且以字母或数字开头。',
  HERTZBEAT_ALLOWED_HOSTS_INVALID: '放行采集主机名列表格式无效（仅允许纯主机名，最多 32 项，禁止 IP、localhost 或元数据主机名）。',
  HERTZBEAT_AUTH_INVALID: '认证参数无效，请检查用户名、密码或令牌。',
  CREDENTIAL_REENTRY_REQUIRED: 'API 地址已变更或当前无可用密文，请重新输入密码或令牌。',
  HERTZBEAT_ENCRYPTION_UNAVAILABLE: '服务端加密密钥不可用，无法保存凭据。',
  HERTZBEAT_CONFIG_UNAVAILABLE: '无法访问平台配置存储，请稍后重试。',
  HERTZBEAT_AUTH_FAILED: 'HertzBeat 认证失败，请核对账号密码或令牌。',
  HERTZBEAT_UPSTREAM_UNAVAILABLE: '无法连接 HertzBeat 或返回异常响应。',
  FORBIDDEN: '当前账号无权执行此操作。',
};

function formatError(code: unknown, fallback: string): string {
  if (typeof code === 'string' && Object.hasOwn(ERROR_MESSAGES, code)) {
    return ERROR_MESSAGES[code];
  }
  return fallback;
}

function normalizeOriginInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    return new URL(trimmed).origin;
  } catch {
    return trimmed;
  }
}

@customElement('hertzbeat-settings-page')
export class HertzbeatSettingsPage extends LitElement {
  @property({ attribute: false }) permissions: Set<string> | null = null;

  @state() private saved: HertzBeatConfigDto | null = null;
  @state() private enabled = false;
  @state() private apiOrigin = '';
  @state() private uiOrigin = '';
  @state() private authMode: HertzBeatAuthMode = 'password';
  @state() private username = '';
  @state() private password = '';
  @state() private token = '';
  @state() private sourceId = 'default';
  @state() private unlockSourceId = false;
  @state() private allowedHostsText = '';

  @state() private loading = true;
  @state() private loadError = '';
  @state() private saving = false;
  @state() private testing = false;
  @state() private errorMessage = '';
  @state() private testResult: HertzBeatTestResultDto | null = null;

  static styles = [sharedSettingsPageStyles, settingsManagementHeaderStyles, sharedFieldStyles, sharedBtnStyles, css`
    :host { color: var(--text); max-width: 64rem; }
    .page-header { margin-bottom: 0; }
    .header-meta { display: flex; align-items: center; gap: var(--space-sm); flex-wrap: wrap; }
    .stack { display: grid; gap: var(--space-lg); }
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
    .banner--ok { border-color: var(--accent); color: var(--text-strong); }
    .field-grid { display: grid; gap: var(--space-md); }
    .field-grid app-form-field { margin-bottom: 0; }
    input:not([type="checkbox"]), select, textarea {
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
    input:not([type="checkbox"]), select { min-height: 2.5rem; }
    textarea { min-height: 5.5rem; resize: vertical; }
    input:focus, select:focus, textarea:focus { border-color: var(--accent); outline: 2px solid var(--accent-subtle); }
    input:disabled, select:disabled, textarea:disabled { opacity: 0.65; cursor: not-allowed; }
    .toggle-row {
      display: flex;
      align-items: center;
      gap: var(--space-sm);
      min-height: 2.25rem;
      cursor: pointer;
      color: var(--text-strong);
    }
    .toggle-row input { width: 1rem; height: 1rem; flex: 0 0 auto; }
    .toggle-row .inline-note { margin-top: 0; }
    .inline-note { margin: var(--space-xs) 0 0; color: var(--muted); font-size: var(--text-xs); line-height: 1.5; }
    .inline-note--warn { color: var(--danger); }
    details.advanced {
      border-top: 1px solid var(--border);
      padding-top: var(--space-md);
    }
    details.advanced summary {
      cursor: pointer;
      color: var(--text-strong);
      font-size: var(--text-sm);
      font-weight: 600;
    }
    details.advanced[open] summary {
      margin-bottom: var(--space-md);
    }
    .actions {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: var(--space-sm);
      flex-wrap: wrap;
    }
    .actions .btn, .actions .btn-primary { display: inline-flex; align-items: center; gap: var(--space-xs); }
    .actions svg, .header-meta svg { width: 1rem; height: 1rem; }
    .skeleton { min-height: 10rem; border-radius: var(--radius-md); background: var(--border); opacity: 0.35; }
  `];

  private get editable(): boolean {
    if (!this.permissions) return false;
    return this.permissions.has('admin:*') || permissionMatches(this.permissions, 'config:manage');
  }

  private get busy(): boolean {
    return this.loading || this.saving || this.testing;
  }

  private get originChanged(): boolean {
    if (!this.saved?.apiOrigin) return false;
    return normalizeOriginInput(this.apiOrigin) !== this.saved.apiOrigin;
  }

  override connectedCallback(): void {
    super.connectedCallback();
    void this.load();
  }

  override disconnectedCallback(): void {
    this.password = '';
    this.token = '';
    super.disconnectedCallback();
  }

  private applyDto(dto: HertzBeatConfigDto): void {
    this.saved = dto;
    this.enabled = dto.enabled;
    this.apiOrigin = dto.apiOrigin;
    this.uiOrigin = dto.uiOrigin ?? '';
    this.authMode = dto.authMode;
    this.username = dto.username;
    this.password = '';
    this.token = '';
    this.sourceId = dto.sourceId;
    this.unlockSourceId = false;
    this.allowedHostsText = dto.allowedMonitorHosts.join('\n');
  }

  private async load(): Promise<void> {
    this.loading = true;
    this.loadError = '';
    this.errorMessage = '';
    try {
      const response = await authFetch('/api/monitoring/hertzbeat/config');
      const body = await response.json().catch(() => null) as Record<string, unknown> | null;
      if (!response.ok || !body) {
        throw new Error(formatError(body?.error, '加载 HertzBeat 配置失败。'));
      }
      this.applyDto(body as unknown as HertzBeatConfigDto);
    } catch (error) {
      this.loadError = error instanceof Error ? error.message : '加载 HertzBeat 配置失败。';
    } finally {
      this.loading = false;
    }
  }

  private buildPayload(): Record<string, unknown> {
    const allowedMonitorHosts = this.allowedHostsText
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean);
    const payload: Record<string, unknown> = {
      enabled: this.enabled,
      sourceId: this.sourceId.trim(),
      apiOrigin: this.apiOrigin.trim(),
      uiOrigin: this.uiOrigin.trim() || null,
      authMode: this.authMode,
      username: this.username.trim(),
      allowedMonitorHosts,
    };
    if (this.authMode === 'password' && this.password.length > 0) payload.password = this.password;
    if (this.authMode === 'token' && this.token.trim().length > 0) payload.token = this.token.trim();
    return payload;
  }

  private async handleTest(): Promise<void> {
    if (!this.editable || this.busy) return;
    this.testing = true;
    this.errorMessage = '';
    this.testResult = null;
    try {
      const response = await authFetch('/api/monitoring/hertzbeat/config/test', {
        method: 'POST',
        body: JSON.stringify(this.buildPayload()),
      });
      const body = await response.json().catch(() => null) as Record<string, unknown> | null;
      if (!response.ok || !body) {
        this.errorMessage = formatError(body?.error, '连接测试失败。');
        return;
      }
      this.testResult = body as unknown as HertzBeatTestResultDto;
      if (!this.testResult.ok) {
        this.errorMessage = formatError(this.testResult.errorCode, '连接测试失败。');
      }
    } catch {
      this.errorMessage = '连接测试请求失败，请检查网络或 API 服务状态。';
    } finally {
      this.testing = false;
    }
  }

  private async handleSave(event: Event): Promise<void> {
    event.preventDefault();
    if (!this.editable || this.busy) return;
    this.saving = true;
    this.errorMessage = '';
    this.testResult = null;
    const payload = this.buildPayload();
    this.password = '';
    this.token = '';
    try {
      const response = await authFetch('/api/monitoring/hertzbeat/config', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      const body = await response.json().catch(() => null) as Record<string, unknown> | null;
      if (!response.ok || !body) {
        this.errorMessage = formatError(body?.error, '保存 HertzBeat 配置失败。');
        showToast(this.errorMessage, 'error');
        return;
      }
      const wasEnabled = Boolean(this.saved?.enabled && this.saved?.apiOrigin);
      this.applyDto(body as unknown as HertzBeatConfigDto);
      showToast('HertzBeat 配置已加密保存', 'success');
      if (wasEnabled && this.saved?.enabled && this.saved?.apiOrigin) {
        void this.renderRoot.querySelector<HertzbeatUnclaimedImport>('hertzbeat-unclaimed-import')?.reload();
      }
    } catch {
      this.errorMessage = '保存请求失败，请稍后重试。';
      showToast(this.errorMessage, 'error');
    } finally {
      this.saving = false;
    }
  }

  private renderStatusBadge() {
    if (!this.saved) return nothing;
    if (this.saved.enabled && this.saved.apiOrigin) {
      return html`<app-badge variant="ok">已启用（数据库配置）</app-badge>`;
    }
    return html`<app-badge variant="muted">未启用</app-badge>`;
  }

  private passwordPlaceholder(): string {
    if (this.saved?.passwordUnusable) return '原密文已失效，请重新输入密码';
    if (this.originChanged && this.saved?.hasPassword) return 'API 地址已变更，请重新输入密码';
    if (this.saved?.hasPassword) return '已加密保存，留空沿用';
    return '请输入 HertzBeat 登录密码';
  }

  private tokenPlaceholder(): string {
    if (this.saved?.tokenUnusable) return '原密文已失效，请重新输入令牌';
    if (this.originChanged && this.saved?.hasToken) return 'API 地址已变更，请重新输入令牌';
    if (this.saved?.hasToken) return '已加密保存，留空沿用';
    return '请输入 HertzBeat Bearer API Token';
  }

  override render() {
    const disabled = !this.editable || this.busy;
    const sourceIdLocked = Boolean(this.saved?.hasHistoricalEvents && !this.unlockSourceId);
    const showReentryHint = this.originChanged && Boolean(
      this.authMode === 'password' ? this.saved?.hasPassword : this.saved?.hasToken,
    );
    const showUnusableHint = Boolean(
      (this.authMode === 'password' && this.saved?.passwordUnusable)
      || (this.authMode === 'token' && this.saved?.tokenUnusable),
    );

    return html`
      <div class="stack">
        <div class="page-header">
          <div>
            <div class="header-meta">
              <h1>HertzBeat 集成</h1>
              ${this.renderStatusBadge()}
            </div>
            <p>配置 Slide 直连 HertzBeat 的地址与认证凭据，敏感信息使用平台 ENCRYPTION_KEY 加密存储。</p>
          </div>
          <button
            type="button"
            class="btn btn-refresh"
            aria-busy=${String(this.loading)}
            ?disabled=${this.busy}
            @click=${() => {
              void this.load();
              void this.renderRoot.querySelector<HertzbeatUnclaimedImport>('hertzbeat-unclaimed-import')?.reload();
              void this.renderRoot.querySelector<HertzbeatAlertRuleBindings>('hertzbeat-alert-rule-bindings')?.reload();
            }}
          >刷新</button>
        </div>

        ${!this.editable && this.permissions !== null ? html`
          <div class="banner" role="note">当前账号仅具查看权限（需要 <code>config:manage</code> 或管理员权限才能修改配置、管理告警规则绑定或测试连接）。</div>
        ` : nothing}

        ${this.loading ? html`<div class="skeleton" role="status" aria-label="正在加载 HertzBeat 配置"></div>`
          : this.loadError ? html`
            <app-card>
              <span slot="header">加载失败</span>
              <p role="alert">${this.loadError}</p>
              <button slot="footer" type="button" class="btn btn-refresh" @click=${() => void this.load()}>重试</button>
            </app-card>
          ` : html`
            <form @submit=${(e: Event) => void this.handleSave(e)}>
              <app-card>
                <span slot="header">连接与认证</span>
                <div class="field-grid">
                  <app-form-field label="集成开关" hint="启用后需填写有效的 API 地址与认证凭据。">
                    <label class="toggle-row">
                      <input
                        type="checkbox"
                        aria-label="启用 HertzBeat 集成"
                        .checked=${this.enabled}
                        ?disabled=${disabled}
                        @change=${(e: Event) => { this.enabled = (e.target as HTMLInputElement).checked; }}
                      />
                      <span>启用数据库保存的 HertzBeat 集成配置</span>
                    </label>
                  </app-form-field>

                  <app-form-field
                    label="API 地址"
                    hint="Slide 后端直连 HertzBeat 的裸源地址（不含路径、查询参数或凭据），例如 http://127.0.0.1:1157。"
                    ?required=${this.enabled}
                  >
                    <input
                      type="url"
                      aria-label="API 地址"
                      placeholder="http://127.0.0.1:1157"
                      .value=${this.apiOrigin}
                      ?disabled=${disabled}
                      @input=${(e: Event) => { this.apiOrigin = (e.target as HTMLInputElement).value; this.testResult = null; }}
                    />
                    ${this.apiOrigin.trim().toLowerCase().startsWith('http://') ? html`
                      <p class="inline-note" role="note">当前使用 HTTP，凭据与指标在内网明文传输，请确保仅部署于受控内网。</p>
                    ` : nothing}
                  </app-form-field>

                  <app-form-field
                    label="浏览器跳转地址（可选）"
                    hint="用于详情页「在 HertzBeat 中查看完整图表」的新标签页跳转；留空则默认与 API 地址一致。"
                  >
                    <input
                      type="url"
                      aria-label="浏览器跳转地址"
                      placeholder="http://localhost:1157"
                      .value=${this.uiOrigin}
                      ?disabled=${disabled}
                      @input=${(e: Event) => { this.uiOrigin = (e.target as HTMLInputElement).value; }}
                    />
                  </app-form-field>

                  <app-form-field label="认证方式" hint="推荐使用账号密码，由 Slide 自动登录并在 401 时刷新令牌。">
                    <select
                      aria-label="认证方式"
                      .value=${this.authMode}
                      ?disabled=${disabled}
                      @change=${(e: Event) => {
                        this.authMode = (e.target as HTMLSelectElement).value as HertzBeatAuthMode;
                        this.password = '';
                        this.token = '';
                        this.testResult = null;
                      }}
                    >
                      <option value="password">账号密码（自动登录）</option>
                      <option value="token">API Token（固定 Bearer）</option>
                    </select>
                  </app-form-field>

                  ${this.authMode === 'password' ? html`
                    <app-form-field label="用户名" ?required=${this.enabled}>
                      <input
                        type="text"
                        aria-label="用户名"
                        autocomplete="off"
                        placeholder="admin"
                        .value=${this.username}
                        ?disabled=${disabled}
                        @input=${(e: Event) => { this.username = (e.target as HTMLInputElement).value; }}
                      />
                    </app-form-field>
                    <app-form-field label="密码" hint="服务端加密保存且永不回显；修改 API 地址时须重新输入以防凭据外泄。">
                      <input
                        type="password"
                        aria-label="密码"
                        autocomplete="off"
                        placeholder=${this.passwordPlaceholder()}
                        .value=${this.password}
                        ?disabled=${disabled}
                        @input=${(e: Event) => { this.password = (e.target as HTMLInputElement).value; }}
                      />
                      ${showReentryHint ? html`<p class="inline-note inline-note--warn">已修改 API 地址，保存或测试前请重新输入密码。</p>` : nothing}
                      ${showUnusableHint ? html`<p class="inline-note inline-note--warn">已保存的密码密文无法解密（可能已轮换 ENCRYPTION_KEY），请重新输入并保存。</p>` : nothing}
                    </app-form-field>
                  ` : html`
                    <app-form-field label="API Token" hint="服务端加密保存且永不回显；修改 API 地址时须重新输入。">
                      <input
                        type="password"
                        aria-label="API Token"
                        autocomplete="off"
                        placeholder=${this.tokenPlaceholder()}
                        .value=${this.token}
                        ?disabled=${disabled}
                        @input=${(e: Event) => { this.token = (e.target as HTMLInputElement).value; }}
                      />
                      ${showReentryHint ? html`<p class="inline-note inline-note--warn">已修改 API 地址，保存或测试前请重新输入令牌。</p>` : nothing}
                      ${showUnusableHint ? html`<p class="inline-note inline-note--warn">已保存的令牌密文无法解密（可能已轮换 ENCRYPTION_KEY），请重新输入并保存。</p>` : nothing}
                    </app-form-field>
                  `}

                  <details class="advanced">
                    <summary>高级选项</summary>
                    <div class="field-grid">
                      <app-form-field
                        label="实例标识（sourceId）"
                        hint="用于区分不同 HertzBeat 实例的历史告警与回执；首次迁移已自动预填旧值，仅在彻底重装或更换新 HertzBeat 时修改。"
                      >
                        <input
                          type="text"
                          aria-label="实例标识"
                          .value=${this.sourceId}
                          ?disabled=${disabled || sourceIdLocked}
                          @input=${(e: Event) => { this.sourceId = (e.target as HTMLInputElement).value; }}
                        />
                        ${this.saved?.hasHistoricalEvents ? html`
                          <label class="toggle-row">
                            <input
                              type="checkbox"
                              aria-label="解锁修改实例标识"
                              .checked=${this.unlockSourceId}
                              ?disabled=${disabled}
                              @change=${(e: Event) => { this.unlockSourceId = (e.target as HTMLInputElement).checked; }}
                            />
                            <span class="inline-note inline-note--warn">解锁修改（当前库中已有历史告警/回执，改名后旧记录将不再显示在当前列表）</span>
                          </label>
                        ` : nothing}
                      </app-form-field>

                      <app-form-field
                        label="放行采集主机名（可选）"
                        hint="跨 Docker / 宿主机采集时每行填写一个精确主机名（例如 host.docker.internal）；禁止填写 IP 字面量、localhost 或云元数据主机名。"
                      >
                        <textarea
                          aria-label="放行采集主机名"
                          placeholder="host.docker.internal"
                          .value=${this.allowedHostsText}
                          ?disabled=${disabled}
                          @input=${(e: Event) => { this.allowedHostsText = (e.target as HTMLTextAreaElement).value; }}
                        ></textarea>
                      </app-form-field>
                    </div>
                  </details>

                  ${this.errorMessage ? html`
                    <div class="banner banner--error" role="alert">${this.errorMessage}</div>
                  ` : nothing}

                  ${this.testResult?.ok ? html`
                    <div class="banner banner--ok" role="status">
                      连接成功（耗时 ${this.testResult.latencyMs} ms）：共 ${this.testResult.totalMonitors ?? 0} 个监控任务（${this.testResult.appsCount ?? 0} 类应用）${this.testResult.warehouseAvailable === true ? '，时序存储正常' : this.testResult.warehouseAvailable === false ? '，时序存储不可用' : ''}。
                    </div>
                  ` : nothing}
                </div>

                ${this.editable ? html`
                  <div slot="footer" class="actions">
                    <button
                      type="button"
                      class="btn"
                      data-action="test"
                      ?disabled=${this.busy || !this.apiOrigin.trim()}
                      @click=${() => void this.handleTest()}
                    >${this.testing ? '测试中…' : '测试连接'}</button>
                    <button
                      type="submit"
                      class="btn-primary"
                      data-action="save"
                      ?disabled=${this.busy}
                    >${icons.save} ${this.saving ? '保存中…' : '保存配置'}</button>
                  </div>
                ` : nothing}
              </app-card>
            </form>
          `}

        <hertzbeat-unclaimed-import
          .permissions=${this.permissions}
          .enabled=${Boolean(this.saved?.enabled && this.saved?.apiOrigin)}
          @hertzbeat-adopted=${() => {
            void this.renderRoot.querySelector<HertzbeatAlertRuleBindings>('hertzbeat-alert-rule-bindings')?.reload();
          }}
        ></hertzbeat-unclaimed-import>

        <hertzbeat-alert-rule-bindings .permissions=${this.permissions}></hertzbeat-alert-rule-bindings>
      </div>
    `;
  }
}
