import { LitElement, css, html, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { icons } from "../../../icons.js";
import { sharedBtnStyles } from "../../styles/shared-btn-styles.ts";
import { sharedFieldStyles } from "../../styles/shared-field-styles.ts";
import { copyTextToClipboard } from "../chat/copy-as-markdown.ts";
import {
  CREDENTIAL_REF_TOOLS,
  CREDENTIAL_TTL_OPTIONS,
  MAX_CREDENTIAL_SECRET_LENGTH,
  formatApprovalTime,
  issueAgentCredentialRef,
  validateCredentialSecret,
  type CredentialInputMode,
  type CredentialRefToolMeta,
  type CredentialRefToolName,
} from "../chat/tool-approval.ts";
import "./app-dialog.ts";
import "./app-form-field.ts";
import { showToast } from "./app-toast-container.ts";

export interface CredentialIssuedEventDetail {
  credentialRef: string;
  toolName: CredentialRefToolName;
  expiresAt: string;
  action: "insert" | "send";
}

@customElement("chat-credential-dialog")
export class ChatCredentialDialog extends LitElement {
  static styles = [
    sharedFieldStyles,
    sharedBtnStyles,
    css`
      :host {
        display: block;
      }
      * {
        box-sizing: border-box;
      }
      .cred-banner {
        display: flex;
        align-items: flex-start;
        gap: var(--space-sm);
        padding: var(--space-sm) var(--space-md);
        margin-bottom: var(--space-md);
        border-radius: var(--radius-sm);
        border: 1px solid color-mix(in srgb, var(--accent) 25%, var(--border));
        background: var(--info-subtle);
        color: var(--text);
        font-size: var(--text-sm);
        line-height: 1.5;
      }
      .cred-banner__icon {
        display: inline-flex;
        color: var(--accent-text);
        margin-top: 2px;
        flex-shrink: 0;
      }
      .cred-banner__icon svg {
        width: 15px;
        height: 15px;
      }
      .cred-form-input,
      .cred-form-textarea {
        width: 100%;
        padding: var(--space-sm) var(--space-md);
        border: 1px solid var(--input, var(--border));
        border-radius: var(--radius-sm);
        background: var(--input-bg, var(--card));
        color: var(--text-strong);
        font-family: inherit;
        font-size: var(--text-base);
        line-height: 1.45;
      }
      .cred-form-select {
        width: 100%;
      }
      .cred-form-input:focus-visible,
      .cred-form-textarea:focus-visible {
        outline: none;
        border-color: var(--ring, var(--accent));
        box-shadow: var(--focus-ring);
      }
      .cred-form-textarea {
        min-height: 120px;
        resize: vertical;
        font-family: var(--mono);
        font-size: var(--text-sm);
      }
      .cred-secret-wrap {
        display: flex;
        align-items: center;
        gap: var(--space-xs);
      }
      .cred-secret-wrap .cred-form-input {
        flex: 1;
        min-width: 0;
        font-family: var(--mono);
      }
      .cred-mode-switch {
        display: inline-flex;
        gap: var(--space-xs);
        margin-bottom: var(--space-sm);
      }
      .cred-mode-btn {
        padding: 4px 10px;
        border: 1px solid var(--border);
        border-radius: var(--radius-sm);
        background: var(--card);
        color: var(--text);
        font-size: var(--text-sm);
        cursor: pointer;
        transition: background var(--duration-fast) ease, border-color var(--duration-fast) ease, color var(--duration-fast) ease;
      }
      .cred-mode-btn:hover:not(:disabled) {
        background: var(--bg-hover);
      }
      .cred-mode-btn:focus-visible {
        outline: 2px solid var(--ring, var(--accent));
        outline-offset: 2px;
      }
      .cred-mode-btn.is-active {
        border-color: var(--accent);
        background: var(--accent-subtle);
        color: var(--accent-text);
        font-weight: 600;
      }
      .cred-error {
        padding: var(--space-sm) var(--space-md);
        margin-bottom: var(--space-md);
        border-radius: var(--radius-sm);
        background: var(--danger-subtle);
        border: 1px solid color-mix(in srgb, var(--danger) 30%, transparent);
        color: var(--danger);
        font-size: var(--text-sm);
        line-height: 1.5;
      }
      .cred-result {
        padding: var(--space-md);
        border-radius: var(--radius-md);
        border: 1px solid color-mix(in srgb, var(--ok) 32%, var(--border));
        background: var(--ok-subtle);
      }
      .cred-result__title {
        display: flex;
        align-items: center;
        gap: var(--space-xs);
        font-size: var(--text-md);
        font-weight: 600;
        color: var(--ok);
        margin-bottom: var(--space-sm);
      }
      .cred-result__meta {
        display: grid;
        grid-template-columns: max-content minmax(0, 1fr);
        gap: var(--space-xs) var(--space-md);
        margin: 0 0 var(--space-md);
        font-size: var(--text-sm);
      }
      .cred-result__meta dt {
        color: var(--muted);
      }
      .cred-result__meta dd {
        margin: 0;
        color: var(--text-strong);
        font-family: var(--mono);
        overflow-wrap: anywhere;
      }
      .cred-result__note {
        margin: 0;
        font-size: var(--text-sm);
        color: var(--text);
        line-height: 1.5;
      }
      .cred-footer {
        display: flex;
        align-items: center;
        justify-content: flex-end;
        gap: var(--space-sm);
        flex-wrap: wrap;
        width: 100%;
      }
      .cred-footer__spacer {
        flex: 1;
      }
    `,
  ];

  @property({ type: Boolean }) open = false;
  @property({ attribute: false }) availableTools: readonly CredentialRefToolMeta[] = CREDENTIAL_REF_TOOLS;
  @property() preferredToolName: CredentialRefToolName | "" = "";
  @property({ type: Boolean }) canSend = true;

  @state() private selectedToolName: CredentialRefToolName = "slide_add_database";
  @state() private credentialInputMode: CredentialInputMode = "password";
  @state() private secretVisible = false;
  @state() private expiresInMs = 30 * 60_000;
  @state() private submitting = false;
  @state() private fieldError = "";
  @state() private submitError = "";
  @state() private issued: {
    credentialRef: string;
    toolName: CredentialRefToolName;
    expiresAt: string;
  } | null = null;

  // Kept outside Lit reactive properties and DOM attributes; always zeroed on close/submit/unmount.
  private secretBuffer = "";
  private submitGeneration = 0;

  override willUpdate(changed: Map<string, unknown>): void {
    const tools = this.effectiveTools();
    if (changed.has("open")) {
      if (this.open) {
        this.resetTransientState();
        this.syncSelectedTool(tools);
      } else {
        this.resetTransientState();
      }
    } else if (changed.has("preferredToolName") || changed.has("availableTools")) {
      if (this.open && !this.issued) {
        this.syncSelectedTool(tools);
      }
    }
  }

  override disconnectedCallback(): void {
    this.resetTransientState();
    super.disconnectedCallback();
  }

  private effectiveTools(): readonly CredentialRefToolMeta[] {
    return this.availableTools.length > 0 ? this.availableTools : [];
  }

  private currentToolMeta(): CredentialRefToolMeta | undefined {
    const tools = this.effectiveTools();
    return tools.find((tool) => tool.toolName === this.selectedToolName) ?? tools[0];
  }

  private syncSelectedTool(tools: readonly CredentialRefToolMeta[]): void {
    if (tools.length === 0) {
      this.submitGeneration++;
      this.clearSecretBuffer();
      this.submitting = false;
      this.fieldError = "";
      this.submitError = "";
      return;
    }
    const prevTool = this.selectedToolName;
    const prevMode = this.credentialInputMode;
    const preferred = this.preferredToolName
      ? tools.find((tool) => tool.toolName === this.preferredToolName)
      : undefined;
    const current = tools.find((tool) => tool.toolName === this.selectedToolName);
    const nextTool = preferred ?? current ?? tools[0];
    const nextMode = nextTool.modes.includes(prevMode) ? prevMode : nextTool.modes[0];
    this.selectedToolName = nextTool.toolName;
    this.credentialInputMode = nextMode;
    if (nextTool.toolName !== prevTool || nextMode !== prevMode) {
      this.submitGeneration++;
      this.clearSecretBuffer();
      this.submitting = false;
      this.fieldError = "";
      this.submitError = "";
    }
  }

  private clearSecretDomInputs(): void {
    const input = this.renderRoot.querySelector<HTMLInputElement>("[data-cred-secret-input]");
    if (input) input.value = "";
    const textarea = this.renderRoot.querySelector<HTMLTextAreaElement>("[data-cred-secret-textarea]");
    if (textarea) textarea.value = "";
  }

  /** Zeroes in-memory plaintext and DOM inputs immediately. */
  public clearSecretBuffer(): void {
    this.secretBuffer = "";
    this.secretVisible = false;
    this.clearSecretDomInputs();
  }

  private resetTransientState(): void {
    this.submitGeneration++;
    this.clearSecretBuffer();
    this.credentialInputMode = "password";
    this.submitting = false;
    this.fieldError = "";
    this.submitError = "";
    this.issued = null;
    this.expiresInMs = 30 * 60_000;
  }

  private handleClose(event?: Event): void {
    event?.stopPropagation();
    if (this.submitting) return;
    this.resetTransientState();
    this.dispatchEvent(new CustomEvent("app-dialog-close", { bubbles: true, composed: true }));
  }

  private handleToolChange(event: Event): void {
    const next = (event.target as HTMLSelectElement).value as CredentialRefToolName;
    const meta = this.effectiveTools().find((item) => item.toolName === next);
    if (!meta) return;
    this.selectedToolName = meta.toolName;
    this.credentialInputMode = meta.modes[0];
    this.clearSecretBuffer();
    this.fieldError = "";
    this.submitError = "";
  }

  private handleModeSwitch(mode: CredentialInputMode): void {
    if (this.credentialInputMode === mode || this.submitting) return;
    this.credentialInputMode = mode;
    this.clearSecretBuffer();
    this.fieldError = "";
    this.submitError = "";
  }

  private handleSecretInput(event: Event): void {
    const target = event.target as HTMLInputElement | HTMLTextAreaElement;
    this.secretBuffer = target.value;
    if (this.fieldError) {
      this.fieldError = validateCredentialSecret(this.secretBuffer) ?? "";
    }
    if (this.submitError) {
      this.submitError = "";
    }
  }

  private async handleSubmit(event?: Event): Promise<void> {
    event?.preventDefault();
    if (this.submitting) return;
    const meta = this.currentToolMeta();
    if (!meta) {
      this.submitError = "当前账号无权为支持一次性凭据引用的工具签发凭据。";
      return;
    }
    const validationError = validateCredentialSecret(this.secretBuffer);
    if (validationError) {
      this.fieldError = validationError;
      return;
    }
    this.submitting = true;
    this.fieldError = "";
    this.submitError = "";
    const generation = ++this.submitGeneration;
    const secretPayload = this.secretBuffer;
    try {
      const outcome = await issueAgentCredentialRef({
        toolName: meta.toolName,
        secret: secretPayload,
        expiresInMs: this.expiresInMs,
      });
      if (generation !== this.submitGeneration || !this.open || !this.isConnected) return;
      if (outcome.ok === false) {
        this.submitError = outcome.error;
        return;
      }
      // Immediately scrub plaintext before displaying or dispatching the non-secret ref.
      this.clearSecretBuffer();
      this.issued = {
        credentialRef: outcome.credentialRef,
        toolName: outcome.toolName,
        expiresAt: outcome.expiresAt,
      };
    } finally {
      if (generation === this.submitGeneration) {
        this.submitting = false;
      }
    }
  }

  private async handleCopyRef(): Promise<void> {
    if (!this.issued) return;
    const copied = await copyTextToClipboard(this.issued.credentialRef);
    showToast(copied ? "已复制 credential_ref" : "复制失败，请手动选中复制", copied ? "success" : "warning");
  }

  private emitIssuedAction(action: "insert" | "send"): void {
    if (!this.issued) return;
    const detail: CredentialIssuedEventDetail = {
      credentialRef: this.issued.credentialRef,
      toolName: this.issued.toolName,
      expiresAt: this.issued.expiresAt,
      action,
    };
    this.resetTransientState();
    this.dispatchEvent(
      new CustomEvent<CredentialIssuedEventDetail>("chat-credential-issued", {
        detail,
        bubbles: true,
        composed: true,
      }),
    );
  }

  private renderForm(tools: readonly CredentialRefToolMeta[]) {
    if (tools.length === 0) {
      return html`
        <div class="cred-error" role="alert">
          当前账号未分配支持一次性凭据引用的资源写权限（需要数据库新增/更新或服务器管理权限）。
        </div>
      `;
    }
    const meta = this.currentToolMeta()!;
    const supportsKey = meta.modes.includes("private_key");

    return html`
      <div class="cred-banner">
        <span class="cred-banner__icon" aria-hidden="true">${icons["lock"]}</span>
        <div>
          明文凭据将直接提交给后端加密暂存，签发后立即从本地清零，<strong>永不进入对话历史、浏览器本地存储或 AI 模型上下文</strong>；每个引用仅限所选工具单次事务使用。
        </div>
      </div>

      ${this.submitError
        ? html`<div class="cred-error" role="alert">${this.submitError}</div>`
        : nothing}

      <form id="chat-credential-form" @submit=${this.handleSubmit} autocomplete="off">
        <app-form-field label="目标工具" hint=${meta.hint} required>
          <select
            class="cred-form-select"
            .value=${this.selectedToolName}
            ?disabled=${this.submitting}
            @change=${this.handleToolChange}
          >
            ${tools.map(
              (tool) => html`
                <option value=${tool.toolName} ?selected=${tool.toolName === this.selectedToolName}>
                  ${tool.label}（${tool.toolName}）
                </option>
              `,
            )}
          </select>
        </app-form-field>

        ${supportsKey
          ? html`
              <div class="cred-mode-switch" role="group" aria-label="凭据输入方式">
                <button
                  type="button"
                  class="cred-mode-btn ${this.credentialInputMode === "password" ? "is-active" : ""}"
                  ?disabled=${this.submitting}
                  aria-pressed=${String(this.credentialInputMode === "password")}
                  @click=${() => this.handleModeSwitch("password")}
                >
                  SSH 密码
                </button>
                <button
                  type="button"
                  class="cred-mode-btn ${this.credentialInputMode === "private_key" ? "is-active" : ""}"
                  ?disabled=${this.submitting}
                  aria-pressed=${String(this.credentialInputMode === "private_key")}
                  @click=${() => this.handleModeSwitch("private_key")}
                >
                  SSH 私钥（PEM）
                </button>
              </div>
            `
          : nothing}

        <app-form-field
          label=${this.credentialInputMode === "private_key" ? "SSH 私钥内容" : meta.secretLabel}
          hint=${`最多 ${MAX_CREDENTIAL_SECRET_LENGTH.toLocaleString("zh-CN")} 字符；提交后立即清零本地输入`}
          .error=${this.fieldError}
          required
        >
          ${this.credentialInputMode === "private_key"
            ? html`
                <textarea
                  data-cred-secret-textarea
                  class="cred-form-textarea"
                  placeholder="粘贴 PEM 或 OpenSSH 格式的私钥内容"
                  autocomplete="off"
                  spellcheck="false"
                  ?disabled=${this.submitting}
                  @input=${this.handleSecretInput}
                ></textarea>
              `
            : html`
                <div class="cred-secret-wrap">
                  <input
                    data-cred-secret-input
                    class="cred-form-input"
                    type=${this.secretVisible ? "text" : "password"}
                    placeholder="输入一次性加密暂存的密码"
                    autocomplete="new-password"
                    spellcheck="false"
                    ?disabled=${this.submitting}
                    @input=${this.handleSecretInput}
                  />
                  <button
                    type="button"
                    class="btn btn-sm"
                    ?disabled=${this.submitting}
                    aria-label=${this.secretVisible ? "隐藏凭据" : "显示凭据"}
                    title=${this.secretVisible ? "隐藏凭据" : "显示凭据"}
                    @click=${() => {
                      this.secretVisible = !this.secretVisible;
                    }}
                  >
                    ${this.secretVisible ? icons["eye-off"] : icons["eye"]}
                  </button>
                </div>
              `}
        </app-form-field>

        <app-form-field label="引用有效期" hint="过期后引用自动失效，无法被任何工具消费">
          <select
            class="cred-form-select"
            .value=${String(this.expiresInMs)}
            ?disabled=${this.submitting}
            @change=${(e: Event) => {
              this.expiresInMs = Number((e.target as HTMLSelectElement).value) || 30 * 60_000;
            }}
          >
            ${CREDENTIAL_TTL_OPTIONS.map(
              (option) => html`
                <option value=${String(option.ms)} ?selected=${option.ms === this.expiresInMs}>
                  ${option.label}
                </option>
              `,
            )}
          </select>
        </app-form-field>
      </form>
    `;
  }

  private renderIssuedResult() {
    if (!this.issued) return nothing;
    const expiresLabel = formatApprovalTime(this.issued.expiresAt) || this.issued.expiresAt;
    return html`
      <div class="cred-result" role="status" aria-live="polite">
        <div class="cred-result__title">
          ${icons["check-circle"]}
          <span>一次性凭据引用已签发</span>
        </div>
        <dl class="cred-result__meta">
          <dt>凭据引用</dt>
          <dd data-issued-credential-ref>${this.issued.credentialRef}</dd>
          <dt>绑定工具</dt>
          <dd>${this.issued.toolName}</dd>
          <dt>有效期至</dt>
          <dd>${expiresLabel}</dd>
        </dl>
        <p class="cred-result__note">
          明文凭据已从本地清零。你可以将不含明文的引用说明填入对话输入框，或直接发送给助手继续执行。
        </p>
      </div>
    `;
  }

  override render() {
    const tools = this.effectiveTools();
    return html`
      <app-dialog
        .open=${this.open}
        size="md"
        title="安全签发一次性凭据引用"
        .closable=${!this.submitting}
        @app-dialog-close=${this.handleClose}
      >
        ${this.issued ? this.renderIssuedResult() : this.renderForm(tools)}

        <div slot="footer" class="cred-footer">
          ${this.issued
            ? html`
                <button type="button" class="btn btn-sm" @click=${this.handleCopyRef}>
                  ${icons["copy"]} 复制引用
                </button>
                <span class="cred-footer__spacer"></span>
                <button type="button" class="btn" @click=${() => this.emitIssuedAction("insert")}>
                  填入输入框
                </button>
                <button
                  type="button"
                  class="btn-primary"
                  ?disabled=${!this.canSend}
                  @click=${() => this.emitIssuedAction("send")}
                >
                  直接发送给助手
                </button>
              `
            : html`
                <button
                  type="button"
                  class="btn"
                  ?disabled=${this.submitting}
                  @click=${this.handleClose}
                >
                  取消
                </button>
                <button
                  type="button"
                  class="btn-primary"
                  ?disabled=${this.submitting || tools.length === 0}
                  @click=${this.handleSubmit}
                >
                  ${this.submitting ? "正在安全签发…" : "签发 credential_ref"}
                </button>
              `}
        </div>
      </app-dialog>
    `;
  }
}
