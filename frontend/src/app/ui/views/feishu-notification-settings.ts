import { sharedFieldStyles } from "../../styles/shared-field-styles.ts";
import { LitElement, css, html } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import { authFetch } from '../../../api/index.js';
import { showToast } from '../components/app-toast-container.js';
import '../components/app-card.js';
import '../components/app-badge.js';
import '../components/app-form-field.js';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.js';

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

  static styles = [sharedFieldStyles, sharedBtnStyles, css`
    :host { display: block; max-width: 760px; }
    h1 { margin: 0 0 var(--space-xs); color: var(--text-strong); font-size: var(--text-2xl); }
    .intro { margin: 0 0 var(--space-xl); color: var(--muted); font-size: var(--text-base); }
    .field-input { box-sizing: border-box; width: 100%; min-width: 0; border: 1px solid var(--border); border-radius: var(--radius-sm); padding: var(--space-sm) var(--space-md); color: var(--text); background: var(--card); font: inherit; }
    .field-input:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-subtle); }
    .channel-tabs { display: inline-flex; gap: 2px; padding: 3px; margin-bottom: var(--space-lg); border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--bg-elevated); }
    .channel-tab { border: 0; border-radius: var(--radius-sm); padding: 7px 16px; color: var(--muted); background: transparent; font: inherit; font-size: var(--text-sm); cursor: pointer; }
    .channel-tab:hover { color: var(--text-strong); background: var(--bg-hover); }
    .channel-tab.active { color: var(--text-strong); background: var(--card); box-shadow: 0 1px 3px rgba(0,0,0,.08); font-weight: 600; }
    .status { display: flex; flex-wrap: wrap; gap: var(--space-sm); align-items: center; margin-bottom: var(--space-lg); }
    .switch { display: flex; gap: var(--space-sm); align-items: center; color: var(--text); font-size: var(--text-base); cursor: pointer; }
    .switch input { accent-color: var(--accent); }
    fieldset { min-inline-size: 0; padding: 0; margin: 0; border: 0; }
    .hint { margin: var(--space-xs) 0 0; color: var(--muted); font-size: var(--text-xs); line-height: 1.5; }
    .actions { display: flex; flex-wrap: wrap; gap: var(--space-lg); margin-top: var(--space-md); padding-top: var(--space-md); border-top: 1px solid var(--border); }
    .action { flex: 1 1 200px; }
    .error { margin: 0 0 var(--space-md); color: var(--danger); font-size: var(--text-sm); }
    .loading { color: var(--muted); padding: var(--space-xl); }
    .email-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 var(--space-md); }
    .email-grid app-form-field { min-width: 0; }
    .full-width { grid-column: 1 / -1; }
    @media (max-width: 640px) { .email-grid { grid-template-columns: minmax(0, 1fr); } .full-width { grid-column: auto; } .channel-tabs { display: flex; width: 100%; } .channel-tab { flex: 1; } }
  `];

  override connectedCallback() { super.connectedCallback(); void this.load(); }

  async load() {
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
      const preferred: NotificationType = loaded[this.selectedType] ? this.selectedType : loaded.feishu ? 'feishu' : loaded.email ? 'email' : this.selectedType;
      this.selectType(preferred);
    } catch (error: any) { this.error = error.message || '加载通知配置失败'; }
    finally { this.loading = false; }
  }

  selectType(type: NotificationType) {
    this.selectedType = type;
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
    if (this.loading) return html`<div class="loading">加载通知配置…</div>`;
    return html`<h1>通知配置</h1>
      <p class="intro">配置告警通知渠道。Webhook 地址、SMTP 密码、OAuth2 刷新令牌和飞书签名密钥只会通过受保护接口提交，保存后不会回显。</p>
      <div class="channel-tabs" role="tablist" aria-label="通知渠道">
        ${(['feishu', 'email'] as const).map(type => html`<button class="channel-tab ${this.selectedType === type ? 'active' : ''}" role="tab" aria-selected=${this.selectedType === type} ?disabled=${this.saving || this.testing} @click=${() => this.selectType(type)}>${type === 'feishu' ? '飞书' : '邮件'}</button>`)}
      </div>
      <app-card>
        ${this.error ? html`<p class="error" role="alert">${this.error}</p>` : ''}
        <fieldset aria-label="通道配置" ?disabled=${this.saving}>
          ${this.selectedType === 'email' ? this.renderEmailForm() : this.renderFeishuForm()}
          <label class="switch"><input type="checkbox" .checked=${this.enabled} @change=${(e: Event) => { this.enabled = (e.target as HTMLInputElement).checked; }}> 启用告警通知</label>
        </fieldset>
        <div class="actions">
          <div class="action">
            <button type="button" class="btn" aria-describedby="notification-test-hint" aria-busy=${this.testing} ?disabled=${!this.channelId || this.saving || this.testing} @click=${this.test}>${this.testing ? '发送中…' : '发送测试消息'}</button>
            <p class="hint" id="notification-test-hint">${this.channelId ? `测试使用已保存的配置，${this.selectedType === 'email' ? '向已保存的收件人发送测试邮件' : '向机器人所在飞书群发送测试消息'}。关闭告警通知时也可测试。` : '先保存当前通道配置，再发送测试消息。'}</p>
          </div>
          <div class="action">
            <button type="button" class="btn-primary" aria-describedby="notification-save-hint" aria-busy=${this.saving} ?disabled=${this.saving || this.testing} @click=${this.save}>${this.saving ? '保存中…' : '保存配置'}</button>
            <p class="hint" id="notification-save-hint">保存当前通道的配置和告警启用状态。测试消息需单独发送。</p>
          </div>
        </div>
      </app-card>`;
  }

  private renderFeishuForm() {
    return html`<div class="status" aria-label="飞书通知配置状态">
        <app-badge variant=${this.endpoint ? 'ok' : 'muted'}>${this.endpoint ? 'Webhook 已配置' : 'Webhook 未配置'}</app-badge>
        <app-badge variant=${this.hasStoredCredential ? 'ok' : 'muted'}>${this.hasStoredCredential ? '签名密钥已配置' : '签名密钥未配置'}</app-badge>
        <app-badge variant=${this.enabled ? 'ok' : 'warn'}>${this.enabled ? '告警通知已启用' : '告警通知未启用'}</app-badge>
      </div>
      <app-form-field label=${this.channelId ? '替换飞书 Webhook' : '飞书 Webhook'} hint="仅接受 open.feishu.cn 的 HTTPS 自定义机器人地址。留空表示保留已保存地址。" .error=${this.fieldError(['Webhook'])}>
        <input class="field-input" type="url" autocomplete="off" placeholder=${this.endpoint ? '已保存，留空不变' : 'https://open.feishu.cn/open-apis/bot/v2/hook/...'} .value=${this.webhookUrl} @input=${(e: Event) => { this.webhookUrl = (e.target as HTMLInputElement).value; }}>
      </app-form-field>
      <app-form-field label=${this.channelId ? '更新签名密钥' : '签名密钥'} hint="启用飞书机器人签名校验时填写。保存后该密钥会被加密且无法在页面中查看；留空表示保留已保存密钥。" .error=${this.fieldError(['签名密钥'])}>
        <input class="field-input" type="password" autocomplete="new-password" placeholder=${this.hasStoredCredential ? '已安全保存，留空不变' : '飞书机器人签名密钥'} .value=${this.secret} @input=${(e: Event) => { this.secret = (e.target as HTMLInputElement).value; }}>
      </app-form-field>`;
  }

  private renderEmailForm() {
    const input = (label: string, value: string, set: (v: string) => void, opts: { type?: string; placeholder?: string; autocomplete?: string; required?: boolean; full?: boolean; hint?: string; err?: string[]; min?: string; max?: string; step?: string; inputmode?: string } = {}) => html`
      <app-form-field class=${opts.full ? 'full-width' : ''} label=${label} ?required=${opts.required} hint=${opts.hint ?? ''} .error=${opts.err ? this.fieldError(opts.err) : ''}>
        <input class="field-input" type=${opts.type ?? 'text'} autocomplete=${opts.autocomplete ?? 'off'} placeholder=${opts.placeholder ?? ''} min=${opts.min ?? ''} max=${opts.max ?? ''} step=${opts.step ?? ''} inputmode=${opts.inputmode ?? ''} .value=${value} @input=${(e: Event) => set((e.target as HTMLInputElement).value)}>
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
          <select class="field-input" .value=${this.emailAuth} @change=${(e: Event) => { this.emailAuth = (e.target as HTMLSelectElement).value === 'oauth2' ? 'oauth2' : 'password'; }}>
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
