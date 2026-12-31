import { LitElement, html, css, nothing } from "lit";
import { customElement, state } from "lit/decorators.js";
import { sharedFieldStyles } from "../../styles/shared-field-styles.ts";
import { sharedBtnStyles } from "../../styles/shared-btn-styles.ts";
import { sharedSkeletonStyles } from "../../styles/shared-skeleton-styles.ts";
import { sharedSettingsPageStyles, settingsFormPageStyles, settingsControlStyles, settingsSkeletonStyles } from "../../styles/shared-settings-page-styles.ts";
import { refreshBrandingCache, type BrandingConfig } from "../../src/branding.js";
import { authFetch } from "../../../api/index.js";
import { showToast } from "../components/app-toast-container.js";
import "../components/app-card.js";
import "../components/app-form-field.js";
import "../components/app-notice.js";

const CLI_NAME_REGEX = /^[a-z][a-z0-9-]*$/;
const ENV_PREFIX_REGEX = /^[A-Z][A-Z0-9_]*$/;

@customElement("branding-settings")
export class BrandingSettings extends LitElement {
  @state() private cliName = "";
  @state() private productName = "";
  @state() private envPrefix = "";
  @state() private stateDir = "";
  @state() private loading = true;
  @state() private loaded = false;
  @state() private loadError = "";
  @state() private saving = false;
  @state() private uncertain = false;
  @state() private submitted = false;
  @state() private message = "";
  @state() private messageType: "success" | "error" = "success";
  private saved: BrandingConfig | null = null;

  static styles = [sharedFieldStyles, sharedBtnStyles, sharedSkeletonStyles, sharedSettingsPageStyles, settingsFormPageStyles, settingsControlStyles, settingsSkeletonStyles, css`
    h2 { font-size: var(--text-md); font-weight: 600; margin: 0; color: var(--text-strong); }
    .form-group { display: grid; grid-template-columns: 180px minmax(0, 1fr); gap: var(--space-xl); padding: var(--space-xl) 0; }
    .form-group:first-child { padding-top: 0; }
    .form-group + .form-group { border-top: 1px solid var(--border); }
    .form-group:last-child { padding-bottom: 0; }
    .group-description, .save-scope, .draft-status { margin: var(--space-xs) 0 0; color: var(--muted); font-size: var(--text-sm); line-height: 1.5; }
    .draft-status { margin: 0; color: var(--text-strong); font-weight: 500; }
    .form-body { max-width: 640px; min-width: 0; }
    app-form-field { margin-bottom: var(--space-lg); }
    app-form-field:last-child { margin-bottom: 0; }
    .preview { padding: var(--space-md); background: var(--panel-strong); border: 1px solid var(--border); border-radius: var(--radius-sm); overflow-wrap: anywhere; }
    .preview strong { display: block; font-size: var(--text-lg); color: var(--text-strong); }
    .preview p { margin: var(--space-xs) 0 0; font-size: var(--text-sm); color: var(--muted); }
    .save-footer { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: var(--space-md); width: 100%; }
    .actions { display: flex; flex-wrap: wrap; gap: var(--space-sm); }
    .notice-stack { margin-bottom: var(--space-md); }
    @media (max-width: 850px) { .form-group { grid-template-columns: minmax(0, 1fr); gap: var(--space-md); } }
  `];

  override connectedCallback() { super.connectedCallback(); void this._loadFromApi(); }
  private get draft(): BrandingConfig { return { cli_name: this.cliName, product_name: this.productName, env_prefix: this.envPrefix, state_dir: this.stateDir }; }
  private get dirty(): boolean { return this.saved !== null && Object.entries(this.draft).some(([k, v]) => v !== this.saved![k as keyof BrandingConfig]); }
  private apply(c: BrandingConfig) { this.cliName = c.cli_name; this.productName = c.product_name; this.envPrefix = c.env_prefix; this.stateDir = c.state_dir; }

  private async _loadFromApi() {
    if (this.saving || (this.dirty && !this.uncertain)) return;
    this.loading = true; this.loadError = "";
    try {
      const resp = await authFetch("/api/branding/config");
      if (!resp.ok) throw new Error(resp.status === 403 ? "无权限读取品牌配置" : "品牌配置读取失败，请重试");
      const data = await resp.json();
      if (!data || !["cli_name", "product_name", "env_prefix", "state_dir"].every((k) => typeof data[k] === "string")) throw new Error("品牌配置不完整，暂不能编辑，请重新读取");
      this.saved = { cli_name: data.cli_name, product_name: data.product_name, env_prefix: data.env_prefix, state_dir: data.state_dir };
      this.apply(this.saved); this.loaded = true; this.uncertain = this.submitted = false; this.message = "";
    } catch (error) { this.loadError = error instanceof Error ? error.message : "品牌配置读取失败，请重试"; }
    finally { this.loading = false; }
  }

  private fieldError(field: keyof BrandingConfig): string {
    const v = this.draft[field];
    if (!v.trim() && this.submitted) return "此项不能为空";
    if (field === "cli_name" && v && !CLI_NAME_REGEX.test(v)) return "仅允许小写字母开头，包含小写字母、数字和连字符";
    if (field === "env_prefix" && v && !ENV_PREFIX_REGEX.test(v)) return "仅允许大写字母开头，包含大写字母、数字和下划线";
    return "";
  }

  private edit(field: "cliName" | "productName" | "envPrefix" | "stateDir", event: Event) { this[field] = (event.target as HTMLInputElement).value; this.message = ""; }

  private async _save() {
    if (!this.loaded || this.loading || this.loadError || this.saving || this.uncertain || !this.dirty) return;
    this.submitted = true;
    if ((Object.keys(this.draft) as (keyof BrandingConfig)[]).some((k) => this.fieldError(k))) {
      this.message = "请修正标记的字段后再保存"; this.messageType = "error";
      await this.updateComplete;
      this.renderRoot.querySelector<HTMLInputElement>('input[aria-invalid="true"]')?.focus();
      return;
    }
    const payload = Object.fromEntries(Object.entries(this.draft).map(([k, v]) => [k, v.trim()])) as unknown as BrandingConfig;
    this.saving = true; this.message = "";
    try {
      const resp = await authFetch("/api/branding/config", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      if (resp.ok) {
        this.saved = payload; this.apply(payload); await refreshBrandingCache();
        this.message = "品牌配置已保存"; this.messageType = "success";
        showToast("品牌配置已保存", "success");
      } else {
        const err = await resp.json().catch(() => null);
        this.message = resp.status === 403 ? "无权限保存品牌配置，修改尚未保存" : (typeof err?.error === "string" ? err.error : "保存失败，修改尚未保存");
        this.messageType = "error";
      }
    } catch { this.uncertain = true; this.message = "保存结果未确认。请刷新核对服务器当前配置后再编辑。"; this.messageType = "error"; }
    finally { this.saving = false; }
  }

  render() {
    const disabled = this.saving || this.loading || this.uncertain || !!this.loadError;
    const reloadTitle = this.uncertain
      ? "用服务器当前配置替换表单内容，核对上次保存是否生效"
      : this.dirty
        ? "请先保存或撤销修改，再从服务器刷新品牌配置"
        : "从服务器刷新当前平台品牌配置";
    return html`
      <div class="page-header">
        <div class="page-header__copy">
          <h1>品牌设置</h1>
          <p>统一产品标识与命令环境，全部修改一起保存。</p>
        </div>
        <div class="page-header__actions">
          <button type="button" class="btn btn-refresh" aria-busy=${String(this.loading)} title=${reloadTitle} ?disabled=${this.loading || this.saving || (this.dirty && !this.uncertain)} @click=${this._loadFromApi}>${this.loading ? "刷新中…" : "刷新"}</button>
        </div>
      </div>
      ${this.loadError ? html`<div class="notice-stack" role="alert"><app-notice severity="error">${this.loadError}</app-notice></div>` : nothing}
      ${this.message ? html`<div class="notice-stack" role=${this.messageType === "error" ? "alert" : "status"}><app-notice severity=${this.messageType}>${this.message}</app-notice></div>` : nothing}
      ${this.loading ? html`<div class="settings-skeleton" role="status" aria-label="正在读取品牌配置"><div class="skeleton settings-skeleton__title"></div><div class="skeleton settings-skeleton__block"></div><div class="skeleton skeleton-line skeleton-line--long"></div></div>` : nothing}
      ${this.loaded ? html`<app-card aria-busy=${this.loading || this.saving}>
        <span slot="header">产品标识与运行环境</span>
        <section class="form-group" aria-labelledby="identity-heading">
          <div><h2 id="identity-heading">产品标识</h2><p class="group-description">设置产品显示名称，核对保存前的文字预览。</p></div>
          <div class="form-body">
            <app-form-field label="产品名称" hint="产品显示名称，如 Slide" .error=${this.fieldError("product_name")} required>
              <input required class="settings-input" .value=${this.productName} ?disabled=${disabled} @input=${(e: Event) => this.edit("productName", e)} placeholder="Slide" />
            </app-form-field>
            <div class="preview" aria-label="产品名称预览"><strong>${this.productName.trim() || "未填写产品名称"}</strong><p>文字预览 · ${this.dirty ? "含未保存修改" : "当前已读取配置"}</p></div>
          </div>
        </section>
        <section class="form-group" aria-labelledby="runtime-heading">
          <div><h2 id="runtime-heading">命令与运行环境</h2><p class="group-description">统一 CLI 命令、环境变量前缀和数据目录标识。</p></div>
          <div class="form-body">
            ${([["cliName", "cli_name", "CLI 命令名称", "终端命令名称，如 slide", "slide"], ["envPrefix", "env_prefix", "环境变量前缀", "环境变量前缀，如 SLIDE", "SLIDE"], ["stateDir", "state_dir", "数据目录名称", "数据目录名称，如 .slide", ".slide"]] as const).map(([prop, key, label, hint, placeholder]) => html`
              <app-form-field label=${label} hint=${hint} .error=${this.fieldError(key)} required>
                <input required class="settings-input" .value=${this[prop]} ?disabled=${disabled} @input=${(e: Event) => this.edit(prop, e)} placeholder=${placeholder} spellcheck="false" />
              </app-form-field>
            `)}
          </div>
        </section>
        <div slot="footer" class="save-footer">
          <div><div class="draft-status" role="status">${this.uncertain ? "保存结果待核对" : this.dirty ? "有未保存的修改" : "没有未保存的修改"}</div><p id="branding-save-scope" class="save-scope">保存将更新全平台的产品名称、CLI 名称、环境变量前缀和数据目录配置。</p></div>
          <div class="actions">
            <button type="button" class="btn" ?disabled=${disabled || !this.dirty} @click=${() => { if (this.saved) this.apply(this.saved); this.message = ""; this.submitted = false; }}>撤销修改</button>
            <button type="button" class="btn-primary" aria-describedby="branding-save-scope" ?disabled=${disabled || !this.dirty} @click=${this._save}>${this.saving ? "保存中…" : "保存品牌"}</button>
          </div>
        </div>
      </app-card>` : nothing}
    `;
  }
}
