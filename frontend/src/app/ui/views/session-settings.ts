import { LitElement, css, html, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import { apiClient } from '../../../api/index.js';
import { icons } from '../../../icons.js';
import { sharedFieldStyles } from '../../styles/shared-field-styles.ts';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.ts';
import { sharedSkeletonStyles } from '../../styles/shared-skeleton-styles.ts';
import { sharedSettingsPageStyles, settingsFormPageStyles, settingsControlStyles, settingsSkeletonStyles } from '../../styles/shared-settings-page-styles.ts';
import { showToast } from '../components/app-toast-container.js';
import '../components/app-card.js';
import '../components/app-form-field.js';
import '../components/app-notice.js';

interface SessionConfig { idleTimeoutMinutes: number; minIdleTimeoutMinutes: number; maxIdleTimeoutMinutes: number; }

@customElement('session-settings-page')
export class SessionSettingsPage extends LitElement {
  @state() private config: SessionConfig | null = null;
  @state() private idleTimeoutMinutes = '';
  @state() private loading = false;
  @state() private saving = false;
  @state() private fieldError = '';
  @state() private loadError = false;

  static styles = [sharedFieldStyles, sharedBtnStyles, sharedSkeletonStyles, sharedSettingsPageStyles, settingsFormPageStyles, settingsControlStyles, settingsSkeletonStyles, css`
    .number-input { width: min(100%, 18rem); }
    .policy-note { margin: var(--space-md) 0 0; color: var(--muted); font-size: var(--text-sm); line-height: 1.6; }
    button svg { width: 1rem; height: 1rem; }
  `];

  override connectedCallback(): void { super.connectedCallback(); void this.load(); }

  private async load(): Promise<void> {
    if (this.loading) return;
    this.loading = true;
    this.loadError = false;
    try {
      this.config = await apiClient.get<SessionConfig>('/auth/session-config');
      this.idleTimeoutMinutes = String(this.config.idleTimeoutMinutes);
    } catch { this.loadError = true; showToast('加载登录安全设置失败', 'error'); }
    finally { this.loading = false; }
  }

  private validate(): number | null {
    const value = Number(this.idleTimeoutMinutes);
    const min = this.config?.minIdleTimeoutMinutes ?? 5;
    const max = this.config?.maxIdleTimeoutMinutes ?? 43_200;
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      this.fieldError = `请输入 ${min} 到 ${max} 之间的整数`;
      return null;
    }
    this.fieldError = '';
    return value;
  }

  private async save(): Promise<void> {
    if (this.saving || this.loading || !this.config) return;
    const idleTimeoutMinutes = this.validate();
    if (idleTimeoutMinutes === null) return;
    this.saving = true;
    try {
      this.config = await apiClient.put<SessionConfig>('/auth/session-config', { idleTimeoutMinutes });
      this.idleTimeoutMinutes = String(this.config.idleTimeoutMinutes);
      showToast('登录安全设置已保存', 'success');
    } catch { showToast('保存登录安全设置失败', 'error'); }
    finally { this.saving = false; }
  }

  override render() {
    return html`
      <div class="page-header">
        <div class="page-header__copy">
          <h1>登录安全</h1>
          <p>管理用户登录会话的有效期限。</p>
        </div>
        <div class="page-header__actions">
          <button type="button" class="btn btn-refresh" aria-busy=${String(this.loading)} ?disabled=${this.loading || this.saving} @click=${this.load}>刷新</button>
        </div>
      </div>
      ${this.loading ? html`<div class="settings-skeleton" role="status" aria-label="正在加载登录安全设置"><div class="skeleton settings-skeleton__title"></div><div class="skeleton skeleton-line skeleton-line--medium"></div><div class="skeleton skeleton-block"></div></div>` : this.loadError ? html`
        <app-card>
          <span slot="header">会话超时</span>
          <div role="alert"><app-notice severity="error">加载登录安全设置失败，请稍后重试。</app-notice></div>
          <button slot="footer" type="button" class="btn btn-refresh" data-action="retry" @click=${this.load}>重试</button>
        </app-card>
      ` : this.config ? html`
        <app-card>
          <span slot="header">会话超时</span>
          <app-form-field label="无操作超时（分钟）" hint="用户停止操作后，refresh token 超过此时间未轮换，登录会话即失效。" .error=${this.fieldError} required>
            <input class="settings-input number-input" type="number" .min=${String(this.config.minIdleTimeoutMinutes)} .max=${String(this.config.maxIdleTimeoutMinutes)} step="1"
              .value=${this.idleTimeoutMinutes} .disabled=${this.saving}
              @input=${(e: Event) => { this.idleTimeoutMinutes = (e.currentTarget as HTMLInputElement).value; this.fieldError = ''; }}>
          </app-form-field>
          <p class="policy-note">新登录会话立即使用此设置。已登录会话保留当前 refresh token 的原到期时间，并在下一次成功续期后使用新设置。</p>
          <button slot="footer" type="button" class="btn-primary" data-action="save" .disabled=${this.saving} @click=${this.save}>${icons.save} ${this.saving ? '保存中…' : '保存设置'}</button>
        </app-card>
      ` : nothing}
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap { 'session-settings-page': SessionSettingsPage; }
}
