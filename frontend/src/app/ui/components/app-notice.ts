import { sharedBtnStyles } from '../../styles/shared-btn-styles.ts';
import { LitElement, html, nothing } from 'lit';
import { customElement, property } from 'lit/decorators.js';

/** Inline actionable notice shared across views. The caller owns its live region. */
@customElement('app-notice')
export class AppNotice extends LitElement {
  @property({ reflect: true }) severity: 'error' | 'warning' | 'info' | 'success' = 'error';
  @property({ type: Boolean }) dismissible = false;

  private renderIcon() {
    if (this.severity === 'success') return html`<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6.2"/><path d="M5.2 8.2 7.1 10.1 10.9 6.1"/></svg>`;
    if (this.severity === 'warning') return html`<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.2 14.2 13.2H1.8L8 2.2Z"/><path d="M8 6.2v3.3"/><circle cx="8" cy="11.4" r="0.65" fill="currentColor" stroke="none"/></svg>`;
    if (this.severity === 'info') return html`<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><circle cx="8" cy="8" r="6.2"/><path d="M8 7.2v3.7"/><circle cx="8" cy="5.1" r="0.7" fill="currentColor" stroke="none"/></svg>`;
    return html`<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><circle cx="8" cy="8" r="6.2"/><path d="M5.8 5.8 10.2 10.2M10.2 5.8 5.8 10.2"/></svg>`;
  }

  render() {
    return html`
      <style>
        ${sharedBtnStyles.cssText}
        :host { display: block; --notice-color: var(--danger); }
        :host([severity="warning"]) { --notice-color: var(--warn); }
        :host([severity="info"]) { --notice-color: var(--accent); }
        :host([severity="success"]) { --notice-color: var(--ok); }
        div { display: flex; align-items: flex-start; gap: var(--space-sm); padding: var(--space-sm) var(--space-md); margin-block: var(--space-sm);
          border: 1px solid color-mix(in srgb, var(--notice-color) 35%, var(--border));
          background: color-mix(in srgb, var(--notice-color) 8%, var(--card));
          color: var(--text); border-radius: var(--radius-md); font-size: var(--text-sm); line-height: 1.5;
          overflow-wrap: anywhere; }
        .notice-icon { flex: none; width: 16px; height: 16px; margin-top: 2px; color: var(--notice-color); display: inline-flex; align-items: center; justify-content: center; }
        .notice-icon svg { width: 100%; height: 100%; display: block; }
        .notice-content { flex: 1; min-width: 0; }
        .btn-ghost { flex: none; padding: 0 var(--space-xs); font: inherit; }
        button:focus-visible { outline: 2px solid var(--accent); border-radius: var(--radius-sm); }
      </style>
      <div part="notice"><span class="notice-icon">${this.renderIcon()}</span><span class="notice-content"><slot></slot></span>${this.dismissible ? html`<button class="btn-ghost" type="button" aria-label="关闭提示"
        @click=${() => this.dispatchEvent(new CustomEvent('dismiss', { bubbles: true, composed: true }))}>×</button>` : nothing}</div>`;
  }
}
