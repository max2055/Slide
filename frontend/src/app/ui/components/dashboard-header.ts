import { LitElement, html, nothing } from "lit";
import { property, state } from "lit/decorators.js";
import { I18nController } from "../../i18n/index.ts";
import { titleForTab, type Tab } from "../navigation.js";
import { findSettingsRoute } from "../settings-navigation.ts";

export class DashboardHeader extends LitElement {
  private readonly _i18n = new I18nController(this);
  @state() private _settingsSubLabel = "";

  override createRenderRoot() {
    return this;
  }

  @property() tab: Tab = "dashboard";

  private readonly _syncSettingsBreadcrumb = () => {
    const route = typeof window !== "undefined" ? findSettingsRoute(window.location.pathname) : null;
    this._settingsSubLabel = route?.item.label ?? "";
  };

  override connectedCallback() {
    super.connectedCallback();
    this._syncSettingsBreadcrumb();
    window.addEventListener("popstate", this._syncSettingsBreadcrumb);
    window.addEventListener("slide-settings-route-changed", this._syncSettingsBreadcrumb);
  }

  override disconnectedCallback() {
    window.removeEventListener("popstate", this._syncSettingsBreadcrumb);
    window.removeEventListener("slide-settings-route-changed", this._syncSettingsBreadcrumb);
    super.disconnectedCallback();
  }

  override render() {
    const label = titleForTab(this.tab);
    const subLabel = this.tab === "settings" ? (this._settingsSubLabel || findSettingsRoute(window.location.pathname)?.item.label || "") : "";

    return html`
      <div class="dashboard-header">
        <div class="dashboard-header__breadcrumb">
          <button
            type="button"
            class="btn btn-ghost dashboard-header__breadcrumb-link"
            @click=${() =>
              this.dispatchEvent(
                new CustomEvent("slide-navigate", { detail: { tab: "dashboard" }, bubbles: true, composed: true }),
              )}
          >
            Slide
          </button>
          <span class="dashboard-header__breadcrumb-sep">›</span>
          ${subLabel
            ? html`<span class="dashboard-header__breadcrumb-link">${label}</span>
                <span class="dashboard-header__breadcrumb-sep">›</span>
                <span class="dashboard-header__breadcrumb-current">${subLabel}</span>`
            : html`<span class="dashboard-header__breadcrumb-current">${label}</span>`}
        </div>
        <div class="dashboard-header__actions">
          <slot></slot>
        </div>
      </div>
    `;
  }
}

if (!customElements.get("dashboard-header")) {
  customElements.define("dashboard-header", DashboardHeader);
}
