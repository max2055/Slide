import { LitElement, css, html, nothing, type PropertyValues } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { authFetch } from '../../../api/index.js';
import { icons } from '../../../icons.js';
import { showToast } from '../components/app-toast-container.js';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.js';
import { sharedFieldStyles } from '../../styles/shared-field-styles.ts';
import { sharedSkeletonStyles } from '../../styles/shared-skeleton-styles.ts';
import { sharedSettingsPageStyles, settingsFormPageStyles, settingsControlStyles, settingsSkeletonStyles } from '../../styles/shared-settings-page-styles.ts';
import '../components/app-card.js';
import '../components/app-badge.js';
import '../components/app-form-field.js';
import '../components/app-notice.js';

type NotificationType = 'feishu' | 'email';
type EmailAuth = 'password' | 'oauth2';

interface NotificationChannelConfig {
  endpoint?: string; hasWebhook?: boolean; hasCredential?: boolean; severity?: string;
  smtp_host?: string; smtp_port?: number | string; smtp_username?: string; smtp_auth?: EmailAuth;
  oauth2_tenant?: string; oauth2_client_id?: string; from?: string; to?: string; smtp_secure?: boolean;
}
interface NotificationChannel { id: number; name: string; type: string; enabled: boolean; config?: NotificationChannelConfig; }

function feishuUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'open.feishu.cn' && url.pathname.startsWith('/open-apis/bot/v2/hook/') ? url.toString() : null;
  } catch { return null; }
}

@customElement('feishu-notification-settings')
export class FeishuNotificationSettings extends LitElement {
  @property({ type: Boolean }) embedded = false;
  @property() activeView = '';
  @state() selectedType: NotificationType = 'feishu';
  @state() channelId: number | null = null;
  @state() channels: Partial<Record<NotificationType, NotificationChannel>> = {};
  @state() webhookUrl = '';
  @state() secret = '';
  @state() endpoint = '';
  @state() hasStoredCredential = false;
  @state() emailHost = '';
  @state() emailPort = '587';
  @state() emailUsername = '';
  @state() emailAuth: EmailAuth = 'password';
  @state() emailStoredAuth: EmailAuth | null = null;
  @state() emailPassword = '';
  @state() emailTenant = '';
  @state() emailClientId = '';
  @state() emailRefreshToken = '';
  @state() emailFrom = '';
  @state() emailTo = '';
  @state() emailSecure = false;
  @state() emailHasStoredCredential = false;
  @state() enabled = false;
  @state() loading = true;
  @state() saving = false;
  @state() testing = false;
  @state() error = '';
  private inFlightLoad: Promise<void> | null = null;

  static styles = [sharedFieldStyles, sharedBtnStyles, sharedSkeletonStyles, sharedSettingsPageStyles, settingsFormPageStyles, settingsControlStyles, settingsSkeletonStyles, css`
    .standalone-tabs { display: flex; gap: var(--space-xs); margin-bottom: var(--space-lg); border-bottom: 1px solid var(--border); }
    .standalone-tab { padding: var(--space-sm) var(--space-lg); border: 0; border-bottom: 2px solid transparent; background: transparent; color: var(--muted); font: inherit; font-size: var(--text-base); font-weight: 500; cursor: pointer; }
    .standalone-tab:hover { color: var(--text-strong); }
    .standalone-tab.active { border-bottom-color: var(--accent); color: var(--accent-text); font-weight: 600; }
    .status { display: flex; flex-wrap: wrap; gap: var(--space-sm); align-items: center; margin-bottom: var(--space-lg); }
    .switch { display: flex; gap: var(--space-sm); align-items: center; min-height: 2.25rem; color: var(--text-strong); font-size: var(--text-base); cursor: pointer; }
    .switch input { width: 1rem; height: 1rem; accent-color: var(--accent); flex: 0 0 auto; }
    fieldset { min-inline-size: 0; padding: 0; margin: 0; border: 0; }
    .footer-bar { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: var(--space-md); width: 100%; }
    .footer-hint { margin: 0; flex: 1 1 16rem; color: var(--muted); font-size: var(--text-sm); line-height: 1.5; }
    .footer-actions { display: flex; flex-wrap: wrap; gap: var(--space-sm); align-items: center; }
    .footer-actions svg { width: 1rem; height: 1rem; }
    .notice-wrap { margin-bottom: var(--space-md); }
    .email-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 var(--space-md); }
    .email-grid app-form-field { min-width: 0; }
    .full-width { grid-column: 1 / -1; }
    @media (max-width: 640px) { .email-grid { grid-template-columns: minmax(0, 1fr); } .full-width { grid-column: auto; } }
  `];

  override connectedCallback() {
    super.connectedCallback();
    if (this.activeView === 'feishu' || this.activeView === 'email') this.selectedType = this.activeView;
    void this.load();
  }

  protected override willUpdate(changed: PropertyValues<this>) {
    if (changed.has('activeView') && (this.activeView === 'feishu' || this.activeView === 'email') && this.activeView !== this.selectedType) {
      this.selectType(this.activeView);
    }
  }

  async load() {
    if (this.inFlightLoad) return this.inFlightLoad;
    const task = (async () => {
      this.loading = true; this.error = '';
      try {
        const response = await authFetch('/api/notification/channels');
        const body = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(body?.error || `加载失败 (${response.status})`);
        const loaded: Partial<Record<NotificationType, NotificationChannel>> = {};
        for (const item of (Array.isArray(body) ? body : []) as NotificationChannel[]) {
          if (item.type === 'feishu' || item.type === 'email') loaded[item.type] = item;
        }
        this.channels = loaded;
        const lockedView = this.activeView === 'feishu' || this.activeView === 'email' ? this.activeView : null;
        const preferred: NotificationType = lockedView ?? (loaded[this.selectedType] ? this.selectedType : loaded.feishu ? 'feishu' : loaded.email ? 'email' : this.selectedType);
        this.selectType(preferred);
      } catch (error: any) { this.error = error.message || '加载通知配置失败'; }
      finally { this.loading = false; }
    })().finally(() => {
      if (this.inFlightLoad === task) this.inFlightLoad = null;
    });
    this.inFlightLoad = task;
    return task;
  }

  selectType(type: NotificationType) {
    this.selectedType = type;
    this.error = '';
    const channel = this.channels[type];
    this.channelId = channel?.id ?? null;
    this.enabled = channel?.enabled ?? false;
    if (type === 'feishu') {
      this.endpoint = channel?.config?.hasWebhook ? '已安全保存' : channel?.config?.endpoint || '';
      this.hasStoredCredential = Boolean(channel?.config?.hasCredential);
      this.webhookUrl = ''; this.secret = '';
      return;
    }
    const config = channel?.config || {};
    this.emailHost = config.smtp_host || '';
    this.emailPort = config.smtp_port == null ? '587' : String(config.smtp_port);
    this.emailUsername = config.smtp_username || '';
    this.emailAuth = config.smtp_auth === 'oauth2' ? 'oauth2' : 'password';
    this.emailStoredAuth = config.smtp_auth === 'oauth2' ? 'oauth2' : config.hasCredential ? 'password' : null;
    this.emailTenant = config.oauth2_tenant || ''; this.emailClientId = config.oauth2_client_id || '';
    this.emailFrom = config.from || ''; this.emailTo = config.to || '';
    this.emailSecure = config.smtp_secure === true;
    this.emailHasStoredCredential = Boolean(config.hasCredential);
    this.emailPassword = ''; this.emailRefreshToken = '';
  }

  async save() {
    if (this.saving || this.testing) return;
    await (this.selectedType === 'email' ? this.saveEmail() : this.saveFeishu());
  }

  private async upsertChannel(type: NotificationType, name: string, config?: Record<string, unknown>) {
    const response = await authFetch(this.channelId ? `/api/notification/channels/${this.channelId}` : '/api/notification/channels', {
      method: this.channelId ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, ...(this.channelId ? {} : { type }), enabled: this.enabled, ...(config ? { config } : {}) }),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok) throw new Error(body?.error || `保存失败 (${response.status})`);
    if (this.channelId) { if (typeof body?.message === 'string' && body.message.trim()) return; }
    else if (Number.isSafeInteger(body?.id) && body.id > 0) { this.channelId = body.id; return; }
    throw new Error('保存回执未确认，请刷新通道核对。');
  }

  private async saveFeishu() {
    this.error = '';
    const trimmedUrl = this.webhookUrl.trim(), trimmedSecret = this.secret.trim();
    const normalizedUrl = trimmedUrl ? feishuUrl(trimmedUrl) : null;
    if (!this.channelId && !normalizedUrl) { this.error = '请输入 open.feishu.cn 的 HTTPS Webhook 地址。'; return; }
    if (trimmedUrl && !normalizedUrl) { this.error = 'Webhook 必须是 open.feishu.cn 的 HTTPS 飞书机器人地址。'; return; }
    this.saving = true;
    try {
      const config = normalizedUrl || trimmedSecret ? { ...(normalizedUrl ? { webhook_url: normalizedUrl } : {}), ...(trimmedSecret ? { secret: trimmedSecret } : {}), severity: 'info' } : undefined;
      await this.upsertChannel('feishu', '飞书告警', config);
      this.secret = ''; this.webhookUrl = '';
      this.hasStoredCredential = this.hasStoredCredential || Boolean(trimmedSecret);
      if (normalizedUrl) this.endpoint = new URL(normalizedUrl).origin;
      this.rememberSavedChannel('feishu', '飞书告警');
      showToast('飞书通知配置已保存', 'success');
    } catch (error: any) { this.error = error.message || '保存飞书配置失败'; }
    finally { this.saving = false; }
  }

  private async saveEmail() {
    this.error = '';
    const host = this.emailHost.trim(), username = this.emailUsername.trim(), from = this.emailFrom.trim(), to = this.emailTo.trim();
    const password = this.emailPassword.trim(), refreshToken = this.emailRefreshToken.trim(), port = Number(this.emailPort.trim());
    if (!host) { this.error = '请输入 SMTP 服务器地址。'; return; }
    if (!Number.isInteger(port) || port < 1 || port > 65535) { this.error = 'SMTP 端口必须是 1-65535 的整数。'; return; }
    if (!username) { this.error = '请输入 SMTP 用户名。'; return; }
    if (!from) { this.error = '请输入发件人地址。'; return; }
    if (!to) { this.error = '请输入收件人地址。'; return; }
    if (this.emailAuth === 'password' && (!this.emailHasStoredCredential || this.emailStoredAuth !== 'password') && !password) { this.error = '首次保存密码认证时必须填写 SMTP 密码。'; return; }
    if (this.emailAuth === 'oauth2' && (!this.emailTenant.trim() || !this.emailClientId.trim())) { this.error = 'OAuth2 认证需要填写租户和客户端 ID。'; return; }
    if (this.emailAuth === 'oauth2' && (!this.emailHasStoredCredential || this.emailStoredAuth !== 'oauth2') && !refreshToken) { this.error = '首次保存 OAuth2 认证时必须填写刷新令牌。'; return; }

    this.saving = true;
    try {
      const config: Record<string, unknown> = {
        smtp_host: host, smtp_port: port, smtp_username: username, smtp_auth: this.emailAuth, from, to, smtp_secure: this.emailSecure, severity: 'info',
        ...(password ? { password } : {}),
        ...(this.emailAuth === 'oauth2' ? { oauth2_tenant: this.emailTenant.trim(), oauth2_client_id: this.emailClientId.trim(), ...(refreshToken ? { oauth2_refresh_token: refreshToken } : {}) } : {}),
      };
      await this.upsertChannel('email', '邮件告警', config);
      this.emailPassword = ''; this.emailRefreshToken = '';
      this.emailHasStoredCredential = this.emailHasStoredCredential || Boolean(password || refreshToken);
      this.emailStoredAuth = this.emailAuth;
      this.rememberSavedChannel('email', '邮件告警');
      showToast('邮件通知配置已保存', 'success');
    } catch (error: any) { this.error = error.message || '保存邮件配置失败'; }
    finally { this.saving = false; }
  }

  private rememberSavedChannel(type: NotificationType, name: string) {
    const existing = this.channels[type];
    const config: NotificationChannelConfig = type === 'email'
      ? { smtp_host: this.emailHost.trim(), smtp_port: Number(this.emailPort.trim()), smtp_username: this.emailUsername.trim(), smtp_auth: this.emailAuth, ...(this.emailAuth === 'oauth2' ? { oauth2_tenant: this.emailTenant.trim(), oauth2_client_id: this.emailClientId.trim() } : {}), from: this.emailFrom.trim(), to: this.emailTo.trim(), smtp_secure: this.emailSecure, hasCredential: this.emailHasStoredCredential }
      : { hasWebhook: Boolean(this.endpoint), severity: 'info', hasCredential: this.hasStoredCredential, ...(existing?.config?.endpoint ? { endpoint: existing.config.endpoint } : {}) };
    this.channels = { ...this.channels, [type]: { id: this.channelId || existing?.id || 0, name, type, enabled: this.enabled, config } };
  }

  async test() {
    if (!this.channelId || this.saving || this.testing) return;
    this.testing = true; this.error = '';
    const fallback = this.selectedType === 'email' ? '测试邮件发送失败，请核对 SMTP 配置和接收端。' : '飞书测试消息发送失败，请核对飞书配置和接收端。';
    try {
      const response = await authFetch(`/api/notification/channels/${this.channelId}/test`, { method: 'POST' });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body?.error && body.error !== 'INTERNAL_ERROR' ? body.error : fallback);
      if (body?.success !== true) throw new Error('测试发送回执未确认，请检查收件端。');
      showToast(this.selectedType === 'email' ? '测试邮件已发送，请检查收件箱。' : '测试消息已发送，请在飞书群中确认。', 'success');
    } catch (error: any) { this.error = error.message || fallback; }
    finally { this.testing = false; }
  }

  private fieldError(terms: string[]) { return this.error && terms.some(t => this.error.includes(t)) ? this.error : ''; }

  override render() {
    const channelTitle = this.selectedType === 'email' ? '邮件 SMTP 配置' : '飞书机器人配置';
    const testHint = this.channelId
      ? `测试使用已保存的配置，${this.selectedType === 'email' ? '向已保存的收件人发送测试邮件' : '向机器人所在飞书群发送测试消息'}。`
      : '先保存当前通道配置，再发送测试消息。';
    return html`
      ${this.embedded ? html`<div class="page-header page-header--embedded">
        <div class="page-header__copy"><h2>${this.selectedType === 'email' ? '邮件通知' : '飞书通知'}</h2><p>${testHint}</p></div>
        <div class="page-header__actions"><button type="button" class="btn btn-refresh" aria-busy=${String(this.loading)} ?disabled=${this.loading || this.saving || this.testing} @click=${() => void this.load()}>刷新</button></div>
      </div>` : html`<div class="page-header">
        <div class="page-header__copy">
          <h1>通知通道</h1>
          <p>配置告警通知渠道。Webhook 地址、SMTP 密码、OAuth2 刷新令牌和飞书签名密钥加密保存，提交后不会回显。</p>
        </div>
        <div class="page-header__actions"><button type="button" class="btn btn-refresh" aria-busy=${String(this.loading)} ?disabled=${this.loading || this.saving || this.testing} @click=${() => void this.load()}>刷新</button></div>
      </div>
      <div class="standalone-tabs" role="tablist" aria-label="通知渠道">
        ${(['feishu', 'email'] as const).map(type => html`<button type="button" class="standalone-tab ${this.selectedType === type ? 'active' : ''}" role="tab" aria-selected=${this.selectedType === type} ?disabled=${this.saving || this.testing} @click=${() => this.selectType(type)}>${type === 'feishu' ? '飞书' : '邮件'}</button>`)}
      </div>`}
      ${this.loading ? html`<div class="settings-skeleton" role="status" aria-label="正在加载通知配置"><div class="skeleton settings-skeleton__title"></div><div class="skeleton settings-skeleton__block"></div></div>` : html`<app-card>
        <span slot="header">${channelTitle}</span>
        ${this.error ? html`<div class="notice-wrap" role="alert"><app-notice severity="error">${this.error}</app-notice></div>` : nothing}
        <fieldset aria-label="通道配置" ?disabled=${this.saving}>
          ${this.selectedType === 'email' ? this.renderEmailForm() : this.renderFeishuForm()}
          <label class="switch"><input type="checkbox" .checked=${this.enabled} @change=${(e: Event) => { this.enabled = (e.target as HTMLInputElement).checked; }}> 启用告警通知</label>
        </fieldset>
        <div slot="footer" class="footer-bar">
          <p class="footer-hint" id="notification-save-hint">保存当前通道的配置和告警启用状态；测试消息使用已保存配置单独发送。</p>
          <div class="footer-actions">
            <button type="button" class="btn" aria-busy=${String(this.testing)} ?disabled=${!this.channelId || this.saving || this.testing} @click=${this.test}>${this.testing ? '发送中…' : '发送测试消息'}</button>
            <button type="button" class="btn-primary" aria-describedby="notification-save-hint" aria-busy=${String(this.saving)} ?disabled=${this.saving || this.testing} @click=${this.save}>${icons.save} ${this.saving ? '保存中…' : '保存配置'}</button>
          </div>
        </div>
      </app-card>`}
    `;
  }

  private renderFeishuForm() {
    return html`<div class="status" aria-label="飞书通知配置状态">
        <app-badge variant=${this.endpoint ? 'ok' : 'muted'}>${this.endpoint ? 'Webhook 已配置' : 'Webhook 未配置'}</app-badge>
        <app-badge variant=${this.hasStoredCredential ? 'ok' : 'muted'}>${this.hasStoredCredential ? '签名密钥已配置' : '签名密钥未配置'}</app-badge>
        <app-badge variant=${this.enabled ? 'ok' : 'warn'}>${this.enabled ? '告警通知已启用' : '告警通知未启用'}</app-badge>
      </div>
      <app-form-field label=${this.channelId ? '替换飞书 Webhook' : '飞书 Webhook'} hint="仅接受 open.feishu.cn 的 HTTPS 自定义机器人地址。留空表示保留已保存地址。" .error=${this.fieldError(['Webhook'])}>
        <input class="settings-input" type="url" autocomplete="off" placeholder=${this.endpoint ? '已保存，留空不变' : 'https://open.feishu.cn/open-apis/bot/v2/hook/...'} .value=${this.webhookUrl} @input=${(e: Event) => { this.webhookUrl = (e.target as HTMLInputElement).value; }}>
      </app-form-field>
      <app-form-field label=${this.channelId ? '更新签名密钥' : '签名密钥'} hint="启用飞书机器人签名校验时填写。保存后该密钥会被加密且无法在页面中查看；留空表示保留已保存密钥。" .error=${this.fieldError(['签名密钥'])}>
        <input class="settings-input" type="password" autocomplete="new-password" placeholder=${this.hasStoredCredential ? '已安全保存，留空不变' : '飞书机器人签名密钥'} .value=${this.secret} @input=${(e: Event) => { this.secret = (e.target as HTMLInputElement).value; }}>
      </app-form-field>`;
  }

  private renderEmailForm() {
    const input = (label: string, value: string, set: (v: string) => void, opts: { type?: string; placeholder?: string; autocomplete?: string; required?: boolean; full?: boolean; hint?: string; err?: string[]; min?: string; max?: string; step?: string; inputmode?: string } = {}) => html`
      <app-form-field class=${opts.full ? 'full-width' : ''} label=${label} ?required=${opts.required} hint=${opts.hint ?? ''} .error=${opts.err ? this.fieldError(opts.err) : ''}>
        <input class="settings-input" type=${opts.type ?? 'text'} autocomplete=${opts.autocomplete ?? 'off'} placeholder=${opts.placeholder ?? ''} min=${opts.min ?? ''} max=${opts.max ?? ''} step=${opts.step ?? ''} inputmode=${opts.inputmode ?? ''} .value=${value} @input=${(e: Event) => set((e.target as HTMLInputElement).value)}>
      </app-form-field>`;
    return html`<div class="status" aria-label="邮件通知配置状态">
        <app-badge variant=${this.emailHost ? 'ok' : 'muted'}>${this.emailHost ? 'SMTP 已配置' : 'SMTP 未配置'}</app-badge>
        <app-badge variant=${this.emailHasStoredCredential ? 'ok' : 'muted'}>${this.emailHasStoredCredential ? '邮件凭据已配置' : '邮件凭据未配置'}</app-badge>
        <app-badge variant=${this.enabled ? 'ok' : 'warn'}>${this.enabled ? '告警通知已启用' : '告警通知未启用'}</app-badge>
      </div>
      <div class="email-grid">
        ${input('SMTP 服务器', this.emailHost, v => { this.emailHost = v; }, { placeholder: 'smtp.example.com', required: true, err: ['SMTP 服务器'] })}
        ${input('SMTP 端口', this.emailPort, v => { this.emailPort = v; }, { type: 'number', required: true, min: '1', max: '65535', step: '1', inputmode: 'numeric', err: ['SMTP 端口'] })}
        ${input('SMTP 用户名', this.emailUsername, v => { this.emailUsername = v; }, { placeholder: 'alerts@example.com', autocomplete: 'username', required: true, err: ['SMTP 用户名'] })}
        <app-form-field label="认证方式">
          <select class="settings-select" .value=${this.emailAuth} @change=${(e: Event) => { this.emailAuth = (e.target as HTMLSelectElement).value === 'oauth2' ? 'oauth2' : 'password'; }}>
            <option value="password">SMTP 密码</option><option value="oauth2">OAuth2</option>
          </select>
        </app-form-field>
        ${this.emailAuth === 'password'
          ? input(this.emailHasStoredCredential ? '更新 SMTP 密码' : 'SMTP 密码', this.emailPassword, v => { this.emailPassword = v; }, { type: 'password', autocomplete: 'new-password', full: true, hint: '密码会被加密保存，页面不会回显；留空表示保留已保存密码。', placeholder: this.emailHasStoredCredential ? '已安全保存，留空不变' : 'SMTP 密码或应用专用密码', err: ['SMTP 密码', '密码认证'] })
          : html`
            ${input('OAuth2 租户', this.emailTenant, v => { this.emailTenant = v; }, { placeholder: 'consumers 或租户 ID', required: true, err: ['OAuth2'] })}
            ${input('OAuth2 客户端 ID', this.emailClientId, v => { this.emailClientId = v; }, { required: true, err: ['OAuth2'] })}
            ${input(this.emailHasStoredCredential ? '更新 OAuth2 刷新令牌' : 'OAuth2 刷新令牌', this.emailRefreshToken, v => { this.emailRefreshToken = v; }, { type: 'password', autocomplete: 'new-password', full: true, hint: '令牌会被加密保存，页面不会回显；留空表示保留已保存令牌。', placeholder: this.emailHasStoredCredential ? '已安全保存，留空不变' : 'OAuth2 refresh token', err: ['刷新令牌'] })}
          `}
        ${input('发件人', this.emailFrom, v => { this.emailFrom = v; }, { type: 'email', autocomplete: 'email', placeholder: 'alerts@example.com', required: true, err: ['发件人'] })}
        ${input('收件人', this.emailTo, v => { this.emailTo = v; }, { placeholder: 'dba@example.com', required: true, hint: '多个收件人可用逗号分隔。', err: ['收件人'] })}
        <label class="switch full-width"><input type="checkbox" .checked=${this.emailSecure} @change=${(e: Event) => { this.emailSecure = (e.target as HTMLInputElement).checked; }}> 使用 SMTP SSL/TLS（465 端口通常启用）</label>
      </div>`;
  }
}

declare global { interface HTMLElementTagNameMap { 'feishu-notification-settings': FeishuNotificationSettings; } }
