import { LitElement, html } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import { sharedBtnStyles } from '../../styles/shared-btn-styles.js';

/** Page layout from approved collection prototype R1. Panels stay mounted so
 * switching tabs preserves the candidate and its unsaved-change protection. */
@customElement('resource-editor-shell')
export class ResourceEditorShell extends LitElement {
  @property() heading = '';
  @property() caption = '';
  @property() activeTab = 'basic';
  @property({ type: Boolean }) busy = false;
  override firstUpdated() { this.renderRoot.querySelector<HTMLElement>('h1')?.focus(); }
  render() {
    return html`<style>${sharedBtnStyles}
      :host{display:block;min-width:0;max-width:1360px;margin:auto;color:var(--text)}
      [hidden]{display:none!important} h1{font-size:26px;color:var(--text-strong);margin:var(--space-lg) 0 var(--space-sm)}
      p{margin:0;color:var(--muted);font-size:var(--text-sm);overflow-wrap:anywhere}
      .head{display:flex;justify-content:space-between;gap:var(--space-lg);align-items:center;margin-bottom:var(--space-xl)}
      :focus-visible{outline:2px solid var(--accent);outline-offset:3px}
      @media(max-width:700px){.head{align-items:flex-start;flex-direction:column}}
    </style><section aria-label="资源编辑">
      <button class="btn btn-ghost" .disabled=${this.busy} @click=${() => this.dispatchEvent(new Event('editor-close'))}>返回资源列表</button>
      <div class="head"><div><h1 tabindex="-1">${this.heading}</h1><p>${this.caption}</p></div><slot name="actions"></slot></div>
      <slot name="basic"></slot>
    </section>`;
  }
}
