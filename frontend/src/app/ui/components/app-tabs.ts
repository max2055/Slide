import { LitElement, html, nothing } from "lit";
import { customElement, property } from "lit/decorators.js";
import { sharedPageTabStyles } from "../../styles/shared-view-styles.ts";

export interface AppTabItem {
  id: string;
  label: string;
  disabled?: boolean;
  title?: string;
  badge?: string | number;
}

export interface RenderAppTabsOptions {
  tabs: readonly AppTabItem[];
  active: string;
  ariaLabel?: string;
  className?: string;
  onSelect: (id: string) => void;
}

/**
 * Handles ArrowLeft / ArrowRight / Home / End navigation across enabled `[role="tab"]` buttons,
 * matching Slide's existing `detailTabKeydown` automatic-activation behavior while skipping disabled tabs.
 */
export function handleTabListKeydown(event: KeyboardEvent): void {
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  const container = event.currentTarget as HTMLElement | null;
  if (!container) return;
  const tabs = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]:not(:disabled)')];
  if (!tabs.length) return;
  const index = tabs.indexOf(event.target as HTMLButtonElement);
  if (index < 0) return;
  event.preventDefault();
  const next = event.key === "Home"
    ? 0
    : event.key === "End"
      ? tabs.length - 1
      : (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
  tabs[next]?.focus();
  tabs[next]?.click();
}

/**
 * Synchronously renders a standard underline tab strip styled by `sharedPageTabStyles`.
 * Preferred inside views/tests that query `[role="tab"]` or `.tab.active` immediately after parent `updateComplete`.
 */
export function renderAppTabs(options: RenderAppTabsOptions) {
  const classes = options.className ? `tabs ${options.className}` : "tabs";
  return html`
    <div class=${classes} role="tablist" aria-label=${options.ariaLabel || nothing} @keydown=${handleTabListKeydown}>
      ${options.tabs.map((tab) => {
        const active = tab.id === options.active;
        return html`<button
          type="button"
          role="tab"
          class="tab ${active ? "active" : ""}"
          aria-selected=${String(active)}
          ?disabled=${Boolean(tab.disabled)}
          title=${tab.title || nothing}
          @click=${() => { if (!tab.disabled && tab.id !== options.active) options.onSelect(tab.id); }}
        >${tab.label}${tab.badge !== undefined && tab.badge !== "" ? html`<span class="tab-badge">${tab.badge}</span>` : nothing}</button>`;
      })}
    </div>
  `;
}

/**
 * Light DOM tab strip component wrapping `renderAppTabs()` and `sharedPageTabStyles`.
 * Emits `app-tab-change` with `detail: id` when a non-active enabled tab is selected.
 */
@customElement("app-tabs")
export class AppTabs extends LitElement {
  @property({ type: Array }) tabs: readonly AppTabItem[] = [];
  @property() active = "";
  @property({ attribute: "aria-label" }) accessibleLabel = "";
  @property({ type: Boolean }) compact = false;

  createRenderRoot() { return this; }

  override render() {
    return html`
      <style>${sharedPageTabStyles.cssText}</style>
      ${renderAppTabs({
        tabs: this.tabs,
        active: this.active,
        ariaLabel: this.accessibleLabel,
        className: this.compact ? "tabs--compact" : "",
        onSelect: (id) => {
          this.dispatchEvent(new CustomEvent("app-tab-change", { detail: id, bubbles: true, composed: true }));
        },
      })}
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "app-tabs": AppTabs;
  }
}
