import { LitElement, html, nothing } from "lit";
import { customElement, property } from "lit/decorators.js";

export type DialogSize = "sm" | "md" | "lg" | "xl" | "wide";
const SIZE_MAP: Record<DialogSize, string> = { sm: "400px", md: "520px", lg: "640px", xl: "720px", wide: "1120px" };

@customElement("app-dialog")
export class AppDialog extends LitElement {
  @property({ type: Boolean }) open = false;
  @property() size: DialogSize = "md";
  @property() title = "";
  @property() placement: "center" | "end" = "center";
  @property({ type: Boolean }) closable = true;
  @property({ type: Boolean }) closeOnOverlay = false;

  private _previousFocus: HTMLElement | null = null;
  private _nativeDialog: HTMLDialogElement | null = null;

  connectedCallback(): void { super.connectedCallback(); this.requestUpdate(); }
  disconnectedCallback(): void { this._closeNative(); super.disconnectedCallback(); }

  private _deepActiveElement(): Element | null {
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    return active;
  }

  updated(): void {
    if (!this.open) { this._closeNative(); return; }
    const dialog = this.renderRoot.querySelector<HTMLDialogElement>("dialog");
    if (!dialog || !this.isConnected || dialog.open) return;
    const active = this._deepActiveElement();
    this._previousFocus = active instanceof HTMLElement ? active : null;
    this._nativeDialog = dialog;
    const footer = dialog.querySelector<HTMLSlotElement>('slot[name="footer"]');
    if (footer) this._syncFooter(footer);
    dialog.showModal();
  }

  private _closeNative(): void {
    this._nativeDialog?.close();
    this._nativeDialog = null;
    if (this._previousFocus?.isConnected) this._previousFocus.focus();
    this._previousFocus = null;
  }

  private _onKeyDown(e: KeyboardEvent): void {
    if (e.key !== "Tab" || !this._nativeDialog || e.composedPath().find((node) => node instanceof HTMLDialogElement) !== this._nativeDialog) return;
    const focusable: HTMLElement[] = [];
    const visit = (el: Element): void => {
      if (el.hasAttribute("inert") || el.matches(":disabled") || el.hasAttribute("hidden")) return;
      if (el instanceof HTMLElement && el.tabIndex >= 0 && el.getClientRects().length && getComputedStyle(el).visibility !== "hidden") focusable.push(el);
      const children = el instanceof HTMLSlotElement ? el.assignedElements({ flatten: true })
        : el.shadowRoot ? Array.from(el.shadowRoot.children) : Array.from(el.children);
      children.forEach(visit);
    };
    visit(this._nativeDialog);
    const active = this._deepActiveElement();
    const first = focusable[0], last = focusable[focusable.length - 1];
    if (!first || (e.shiftKey ? active === first : active === last)) {
      e.preventDefault();
      (e.shiftKey ? last : first)?.focus();
      return;
    }
    if (e.defaultPrevented || !(active instanceof HTMLElement) || e.altKey || e.ctrlKey || e.metaKey) return;
    const current = focusable.indexOf(active);
    const next = current === -1 ? undefined : focusable[current + (e.shiftKey ? -1 : 1)];
    if (next instanceof HTMLIFrameElement && next.hasAttribute("data-dialog-focus-frame")) {
      e.preventDefault();
      next.focus({ preventScroll: true });
    }
  }

  private _onCancel(e: Event): void { e.preventDefault(); if (this.closable) this._close(); }
  private _onOverlayClick(e: MouseEvent): void { if (e.target === e.currentTarget && this.closeOnOverlay && this.closable) this._close(); }
  private _syncFooter(slot: HTMLSlotElement): void { slot.parentElement?.classList.toggle("empty", slot.assignedNodes({ flatten: true }).length === 0); }
  private _close(): void {
    if (this.dispatchEvent(new CustomEvent("app-dialog-close", { bubbles: true, composed: true, cancelable: true }))) this.open = false;
  }

  render() {
    if (!this.open) return nothing;
    const width = SIZE_MAP[this.size] ?? SIZE_MAP.md;
    return html`
      <style>
        *, *::before, *::after { box-sizing: border-box; }
        .dialog-overlay { position: fixed; inset: 0; margin: 0; border: 0; width: 100vw; height: 100dvh; max-width: none; max-height: none; background: transparent; color: inherit; z-index: var(--z-modal, 1000); display: flex; align-items: center; justify-content: center; padding: var(--space-xl, 24px); animation: fade-in 200ms var(--ease-out) both; }
        .dialog-overlay::backdrop { background: rgba(15, 23, 42, 0.38); backdrop-filter: blur(2px); }
        .dialog { background: var(--card, #fff); border: 1px solid var(--border); border-radius: var(--radius-lg); box-shadow: var(--shadow-xl); width: 100%; max-width: 520px; max-height: 85vh; display: flex; flex-direction: column; overflow: hidden; animation: scale-in 180ms var(--ease-out) both; }
        .dialog-overlay.end { justify-content: flex-end; padding: 0; }
        .end .dialog { height: 100%; max-height: 100%; border-radius: var(--radius-lg) 0 0 var(--radius-lg); }
        .dialog-header { display: flex; align-items: center; justify-content: space-between; padding: 15px 20px; background: var(--panel-strong); border-bottom: 1px solid var(--border); flex-shrink: 0; }
        .dialog-title { font-size: 15.5px; font-weight: 600; color: var(--text-strong); line-height: 1.3; }
        .dialog-close { display: flex; align-items: center; justify-content: center; width: 30px; height: 30px; flex-shrink: 0; background: none; border: 1px solid transparent; cursor: pointer; color: var(--muted); font-size: 20px; line-height: 1; border-radius: var(--radius-sm); transition: all var(--duration-fast, 100ms) var(--ease-out); }
        .dialog-close:hover { color: var(--text-strong); background: var(--bg-hover); border-color: var(--border); }
        .dialog-body { padding: 20px; overflow-y: auto; flex: 1; }
        .dialog-footer { display: flex; align-items: center; justify-content: flex-end; gap: var(--space-sm); padding: 13px 20px; background: var(--bg-elevated); border-top: 1px solid var(--border); flex-shrink: 0; }
        .dialog-footer.empty { display: none; }
      </style>
      <dialog class="dialog-overlay ${this.placement === "end" ? "end" : ""}"
        role="dialog" aria-modal="true"
        aria-labelledby=${this.title.trim() ? "app-dialog-title" : nothing}
        @click=${this._onOverlayClick} @cancel=${this._onCancel} @keydown=${this._onKeyDown}>
        <div class="dialog" style="max-width: ${width}">
          <div class="dialog-header">
            <span id="app-dialog-title" class="dialog-title">${this.title}</span>
            ${this.closable ? html`<button class="dialog-close" @click=${this._close} aria-label="Close dialog" type="button">×</button>` : nothing}
          </div>
          <div class="dialog-body"><slot></slot></div>
          <div class="dialog-footer empty">
            <slot name="footer" @slotchange=${(e: Event) => this._syncFooter(e.currentTarget as HTMLSlotElement)}></slot>
          </div>
        </div>
      </dialog>
    `;
  }
}
