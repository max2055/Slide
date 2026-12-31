import { LitElement, html, css, nothing } from "lit";
import { customElement, property } from "lit/decorators.js";

@customElement("app-toggle")
export class AppToggle extends LitElement {
  @property({ type: Boolean }) checked = false;
  @property({ type: Boolean, reflect: true }) disabled = false;
  @property({ type: Boolean, reflect: true }) compact = false;
  /** When true, clicking emits `change` with the requested next boolean without mutating `checked` locally. */
  @property({ type: Boolean }) controlled = false;
  @property({ attribute: "aria-label" }) accessibleLabel = "";
  @property({ attribute: "aria-describedby" }) describedBy = "";

  static styles = css`
    :host { display: inline-flex; align-items: center; gap: var(--space-sm, 8px); padding: 2px 0; cursor: pointer; vertical-align: middle; }
    :host([compact]) { padding: 0; gap: 0; }
    :host([disabled]) { opacity: var(--disabled-opacity, 0.45); pointer-events: none; cursor: not-allowed; }
    .row { display: inline-flex; align-items: center; gap: inherit; cursor: inherit; }
    .label { font-size: var(--text-base, 13px); color: var(--text); }
    :host([compact]) .label { display: none; }
    .toggle {
      width: 42px;
      height: 24px;
      padding: 0;
      background: var(--border-strong, #cbd5e1);
      border: 1px solid transparent;
      border-radius: var(--radius-full, 9999px);
      cursor: pointer;
      position: relative;
      flex-shrink: 0;
      transition: background var(--duration-fast, 100ms) ease, box-shadow var(--duration-fast, 100ms) ease;
    }
    :host([compact]) .toggle { width: 36px; height: 28px; border-block: 4px solid transparent; background-clip: padding-box; }
    :host([compact]) .toggle::after { width: 16px; height: 16px; top: 1px; left: 1px; }
    :host([compact]) .toggle.on::after { transform: translateX(16px); }
    .toggle.on { background: var(--accent); }
    .toggle::after {
      content: "";
      position: absolute;
      top: 2px;
      left: 2px;
      width: 18px;
      height: 18px;
      background: var(--card, #ffffff);
      border-radius: 50%;
      transition: transform var(--duration-fast, 100ms) ease;
      box-shadow: 0 1px 2px rgba(15, 23, 42, 0.2);
    }
    .toggle.on::after { transform: translateX(18px); }
    .toggle:hover:not(:disabled) { box-shadow: 0 0 0 3px var(--accent-subtle); }
    .toggle:focus-visible { outline: none; box-shadow: var(--focus-ring, 0 0 0 3px var(--accent-subtle)); }
    .toggle:disabled { cursor: not-allowed; }
  `;

  override click(): void {
    const button = this.renderRoot.querySelector<HTMLButtonElement>("button.toggle");
    if (button) button.click();
    else this._toggle();
  }

  render() {
    return html`<label class="row"><span class="label"><slot></slot></span>
      <button
        class="toggle ${this.checked ? "on" : ""}"
        type="button"
        ?disabled=${this.disabled}
        @click=${this._toggle}
        aria-label=${this.accessibleLabel || nothing}
        aria-describedby=${this.describedBy || nothing}
        aria-pressed=${String(this.checked)}
      ></button>
    </label>`;
  }

  private _toggle() {
    if (this.disabled) return;
    const next = !this.checked;
    if (!this.controlled) this.checked = next;
    this.dispatchEvent(new CustomEvent("change", { detail: next, bubbles: true, composed: true }));
  }
}

declare global { interface HTMLElementTagNameMap { "app-toggle": AppToggle; } }
