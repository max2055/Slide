import { LitElement, html, nothing } from "lit";
import { customElement, property } from "lit/decorators.js";
import "./app-dialog.js";
import "./app-notice.js";

export type ConfirmDialogVariant = "danger" | "primary";

export interface ConfirmDialogOptions {
  open: boolean;
  title: string;
  message?: unknown;
  error?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  busyLabel?: string;
  variant?: ConfirmDialogVariant;
  busy?: boolean;
  confirmDisabled?: boolean;
  confirmAction?: string;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * Synchronously renders a compact confirmation dialog using `<app-dialog size="sm">`.
 * Preferred inside views/tests that query `<app-dialog>` immediately after parent `updateComplete`.
 */
export function renderConfirmDialog(opts: ConfirmDialogOptions) {
  if (!opts.open) return nothing;
  const confirmClass = opts.variant === "danger" ? "btn-primary btn-danger" : "btn-primary";
  const confirmText = opts.busy && opts.busyLabel ? opts.busyLabel : (opts.confirmLabel ?? "确认");
  return html`
    <app-dialog
      .open=${true}
      size="sm"
      .closable=${!opts.busy}
      title=${opts.title}
      @app-dialog-close=${() => { if (!opts.busy) opts.onCancel(); }}
    >
      ${opts.error ? html`<div role="alert" style="margin-bottom:var(--space-md,12px)"><app-notice severity="error">${opts.error}</app-notice></div>` : nothing}
      ${opts.message ? html`<p style="margin:0;color:var(--text,#334155);line-height:1.6;">${opts.message}</p>` : nothing}
      <div slot="footer">
        <button type="button" class="btn" ?disabled=${Boolean(opts.busy)} @click=${() => { if (!opts.busy) opts.onCancel(); }}>${opts.cancelLabel ?? "取消"}</button>
        <button
          type="button"
          class=${confirmClass}
          data-action=${opts.confirmAction || nothing}
          ?disabled=${Boolean(opts.busy || opts.confirmDisabled)}
          @click=${() => { if (!opts.busy && !opts.confirmDisabled) opts.onConfirm(); }}
        >${confirmText}</button>
      </div>
    </app-dialog>
  `;
}

/**
 * Light DOM confirmation dialog wrapper built on `renderConfirmDialog()`.
 * Dispatches `app-confirm` and cancelable `app-cancel` CustomEvents.
 */
@customElement("app-confirm-dialog")
export class AppConfirmDialog extends LitElement {
  @property({ type: Boolean }) open = false;
  @property() title = "";
  @property({ attribute: false }) message: unknown = "";
  @property() error = "";
  @property() confirmLabel = "确认";
  @property() cancelLabel = "取消";
  @property() busyLabel = "";
  @property() variant: ConfirmDialogVariant = "primary";
  @property({ type: Boolean }) busy = false;
  @property({ type: Boolean }) confirmDisabled = false;
  @property() confirmAction = "";

  createRenderRoot() { return this; }

  private _handleCancel() {
    if (this.busy) return;
    const allowed = this.dispatchEvent(new CustomEvent("app-cancel", { bubbles: true, composed: true, cancelable: true }));
    if (allowed) this.open = false;
  }

  private _handleConfirm() {
    if (this.busy || this.confirmDisabled) return;
    this.dispatchEvent(new CustomEvent("app-confirm", { bubbles: true, composed: true }));
  }

  override render() {
    return renderConfirmDialog({
      open: this.open,
      title: this.title,
      message: this.message,
      error: this.error,
      confirmLabel: this.confirmLabel,
      cancelLabel: this.cancelLabel,
      busyLabel: this.busyLabel,
      variant: this.variant,
      busy: this.busy,
      confirmDisabled: this.confirmDisabled,
      confirmAction: this.confirmAction,
      onConfirm: () => this._handleConfirm(),
      onCancel: () => this._handleCancel(),
    });
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "app-confirm-dialog": AppConfirmDialog;
  }
}
