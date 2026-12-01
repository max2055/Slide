import { LitElement, html, css, nothing, type TemplateResult } from 'lit';
import { property } from 'lit/decorators.js';

export class StatCard extends LitElement {
  @property({ type: String }) label = '';
  @property({ type: String }) value = '';
  @property({ type: String }) hint: string | TemplateResult = '';
  @property({ type: String }) variant?: 'ok' | 'warn' | 'danger' | 'info' | 'muted';

  static override styles = css`
    :host {
      display: block;
    }

    .stat-card {
      box-sizing: border-box;
      display: flex;
      flex-direction: column;
      gap: 8px;
      padding: 15px 18px;
      border: 1px solid var(--border);
      border-radius: var(--radius-md);
      background: var(--card);
      box-shadow: var(--shadow-sm);
      text-align: left;
      transition: border-color var(--duration-normal, 140ms) var(--ease-out, ease),
                  box-shadow var(--duration-normal, 140ms) var(--ease-out, ease);
      position: relative;
    }

    .stat-card:hover {
      border-color: var(--border-strong);
      box-shadow: var(--shadow-md);
    }

    .stat-card:focus-visible {
      outline: none;
      box-shadow: var(--focus-ring);
    }

    .stat-card__top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    .stat-card__label {
      font-size: 12.5px;
      font-weight: 500;
      color: var(--muted-strong);
      line-height: 1.3;
    }

    .stat-dot {
      width: 8px;
      height: 8px;
      border-radius: 999px;
      flex-shrink: 0;
    }
    .stat-dot.ok { background: var(--ok); box-shadow: 0 0 0 3px var(--ok-subtle); }
    .stat-dot.warn { background: var(--warn); box-shadow: 0 0 0 3px var(--warn-subtle); }
    .stat-dot.danger { background: var(--danger); box-shadow: 0 0 0 3px var(--danger-subtle); }
    .stat-dot.info { background: var(--accent); box-shadow: 0 0 0 3px var(--accent-subtle); }
    .stat-dot.muted { background: var(--muted); box-shadow: 0 0 0 3px var(--bg-muted); }

    .stat-card__value {
      font-size: 26px;
      font-weight: 700;
      letter-spacing: -0.025em;
      line-height: 1.15;
      color: var(--text-strong);
      font-variant-numeric: tabular-nums;
    }

    .stat-card__hint {
      font-size: var(--text-sm);
      color: var(--muted);
      line-height: 1.35;
      display: flex;
      flex-wrap: wrap;
      gap: var(--space-sm);
      min-height: 1.35em;
      font-variant-numeric: tabular-nums;
    }

    .stat-card__hint span {
      display: inline-flex;
      align-items: center;
      gap: var(--space-xs);
    }

    .stat-card__hint .danger { color: var(--danger); }

    @media (max-width: 640px) {
      .stat-card {
        padding: var(--space-md);
      }
      .stat-card__value {
        font-size: var(--text-xl);
      }
    }
  `;

  override render() {
    const variantClass = this.variant ? `variant-${this.variant}` : '';
    return html`
      <div class="stat-card ${variantClass}" part="root">
        <div class="stat-card__top">
          <span class="stat-card__label" part="label">${this.label}</span>
          ${this.variant ? html`<span class="stat-dot ${this.variant}" aria-hidden="true"></span>` : nothing}
        </div>
        <span class="stat-card__value" part="value">${this.value}</span>
        <span class="stat-card__hint" part="hint">${this.hint}</span>
      </div>`;
  }
}

if (!customElements.get('stat-card')) {
  customElements.define('stat-card', StatCard);
}
