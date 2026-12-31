import { LitElement, html, css, nothing } from "lit";
import { customElement, state } from "lit/decorators.js";
import { icons } from "../../../icons.js";
import {
  SETTINGS_GROUPS, canAccessSettingsItem, findSettingsRoute, settingsBasePath,
  settingsItemById, visibleSettingsViews, type SettingsItem, type SettingsPageId,
} from "../settings-navigation.ts";
import "../components/app-empty-state.js";
import { apiClient, isSessionExpiryInProgress } from "../../../api/index.ts";
import { sharedBtnStyles } from "../../styles/shared-btn-styles.ts";
import "./source-settings.js";
import "./investigation-profiles.ts";
import "./investigation-governance.ts";
import "./llm-config.ts";
import "./feishu-notification-settings.ts";
import "./hertzbeat-settings.ts";
import "./runtime-settings.ts";
import "./agent-sessions.ts";
import "./agent-skills.ts";
import "./agent-tools.ts";
import "./agent-security-policy.ts";
import "./agent-sandbox-status.ts";
import "./session-settings.ts";
import "./branding-settings.ts";
import "./users-management.ts";
import "./rbac-page.ts";

@customElement("settings-shell")
export class SettingsShell extends LitElement {
  @state() private activePage: SettingsPageId = "branding";
  @state() private activeView = "";
  @state() private permissions: Set<string> | null = null;
  @state() private accessDenied = false;
  @state() private permissionsLoading = false;
  private permissionRevision = 0;

  static styles = [sharedBtnStyles, css`
    :host {
      display: grid;
      grid-template-columns: minmax(12.5rem, 14.5rem) minmax(0, 1fr);
      height: 100%;
      min-height: 0;
      overflow: hidden;
      margin: calc(var(--space-lg) * -1) calc(var(--space-xl) * -1) -2rem;
    }
    .settings-nav {
      overflow-y: auto;
      border-right: 1px solid var(--border);
      background: var(--card);
      padding: var(--space-lg) var(--space-md) var(--space-xl);
    }
    .settings-group + .settings-group {
      margin-top: var(--space-lg);
      padding-top: var(--space-lg);
      border-top: 1px solid color-mix(in srgb, var(--border) 65%, transparent);
    }
    .settings-group__label {
      padding: 0 var(--space-md) var(--space-xs);
      color: var(--muted);
      font-size: var(--text-xs);
      font-weight: 700;
      letter-spacing: 0.03em;
    }
    .settings-item {
      position: relative;
      display: flex;
      align-items: center;
      gap: var(--space-sm);
      width: 100%;
      min-height: 2.375rem;
      padding: var(--space-sm) var(--space-md);
      margin-top: 2px;
      border: 1px solid transparent;
      border-radius: var(--radius-sm);
      background: transparent;
      color: var(--text);
      font: inherit;
      font-size: var(--text-base);
      font-weight: 500;
      text-align: left;
      cursor: pointer;
      transition: background var(--duration-fast) ease, color var(--duration-fast) ease, border-color var(--duration-fast) ease;
    }
    .settings-item:hover { background: var(--bg-hover); color: var(--text-strong); }
    .settings-item:focus-visible, .content-tab:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    .settings-item.active {
      background: var(--accent-subtle);
      border-color: color-mix(in srgb, var(--accent) 16%, transparent);
      color: var(--accent-text);
      font-weight: 600;
    }
    .settings-item.active::before {
      position: absolute;
      inset: 6px auto 6px 0;
      width: 3px;
      border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
      background: var(--accent);
      content: "";
    }
    .settings-item__icon { display: inline-flex; width: 1rem; height: 1rem; flex: 0 0 1rem; color: var(--muted); }
    .settings-item:hover .settings-item__icon { color: var(--text); }
    .settings-item.active .settings-item__icon { color: var(--accent-text); }
    .settings-item__icon svg { width: 100%; height: 100%; }

    .settings-main {
      min-width: 0;
      overflow-y: auto;
      padding: var(--space-xl);
      --settings-editor-sticky-top: calc(-1 * var(--space-xl));
    }
    .settings-canvas {
      min-width: 0;
      width: 100%;
      max-width: var(--settings-page-max-width, 76rem);
    }
    .settings-canvas--form { --settings-page-max-width: 56rem; }
    .settings-canvas--wide { --settings-page-max-width: 76rem; }

    .shell-header { margin-bottom: var(--space-md); }
    .shell-header h1 {
      margin: 0 0 var(--space-xs);
      color: var(--text-strong);
      font-size: var(--text-2xl);
      font-weight: 700;
      line-height: 1.35;
      letter-spacing: -0.02em;
    }
    .shell-header p {
      margin: 0;
      color: var(--muted);
      font-size: var(--text-base);
      line-height: 1.55;
    }
    .content-tabs {
      display: flex;
      gap: var(--space-xs);
      margin-bottom: var(--space-lg);
      overflow-x: auto;
      border-bottom: 1px solid var(--border);
    }
    .content-tab {
      flex: 0 0 auto;
      padding: var(--space-sm) var(--space-lg);
      border: 0;
      border-bottom: 2px solid transparent;
      background: transparent;
      color: var(--muted);
      font: inherit;
      font-size: var(--text-base);
      font-weight: 500;
      cursor: pointer;
      white-space: nowrap;
      transition: color var(--duration-fast) ease, border-color var(--duration-fast) ease;
    }
    .content-tab:hover { color: var(--text-strong); }
    .content-tab.active { border-bottom-color: var(--accent); color: var(--accent-text); font-weight: 600; }

    .access-retry { margin-top: var(--space-md); display: flex; justify-content: center; }

    @media (max-width: 720px) {
      :host { display: block; height: auto; min-height: 100%; margin: calc(var(--space-lg) * -1) calc(var(--space-md) * -1) -2rem; overflow: visible; }
      .settings-nav { position: sticky; top: 0; z-index: 2; overflow: visible; border-right: 0; border-bottom: 1px solid var(--border); padding: var(--space-md); }
      .desktop-groups { display: none; }
      .settings-main { overflow: visible; padding: var(--space-lg) var(--space-md) var(--space-xl); }
    }
  `];

  private readonly popStateHandler = () => this.syncFromLocation();
  private readonly sessionExpiredHandler = () => {
    this.permissionRevision++; this.permissionsLoading = false; this.permissions = null; this.syncFromLocation();
  };
  private readonly permissionsHandler = (event: Event) => {
    this.permissionRevision++; this.permissionsLoading = false;
    const detail = (event as CustomEvent<{ permissions?: string[] }>).detail;
    this.permissions = Array.isArray(detail?.permissions) && detail.permissions.every(e => typeof e === "string") ? new Set(detail.permissions) : null;
    this.syncFromLocation();
  };

  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener("popstate", this.popStateHandler);
    window.addEventListener("slide-permissions-loaded", this.permissionsHandler);
    window.addEventListener("slide-session-expired", this.sessionExpiredHandler);
    this.permissions = null; this.syncFromLocation();
    void this.reloadPermissions();
  }

  override disconnectedCallback() {
    this.permissionRevision++; this.permissions = null; this.permissionsLoading = false;
    window.removeEventListener("slide-session-expired", this.sessionExpiredHandler);
    window.removeEventListener("popstate", this.popStateHandler);
    window.removeEventListener("slide-permissions-loaded", this.permissionsHandler);
    super.disconnectedCallback();
  }

  private async reloadPermissions() {
    const revision = ++this.permissionRevision, token = apiClient.getToken(), user = localStorage.getItem("user");
    this.permissions = null; this.permissionsLoading = Boolean(token); this.syncFromLocation();
    if (!token) return;
    const isCurrent = () => this.isConnected && revision === this.permissionRevision && apiClient.getToken() === token && localStorage.getItem("user") === user && !isSessionExpiryInProgress();
    try {
      const response = await apiClient.fetchResponseWithAuth("/api/auth/permissions");
      if (!response.ok) throw new Error("permissions unavailable");
      const permissions: unknown = await response.json();
      if (!Array.isArray(permissions) || !permissions.every(e => typeof e === "string")) throw new Error("invalid permissions");
      if (isCurrent()) this.permissions = new Set(permissions);
    } catch { /* Keep unknown permissions closed; user can retry. */ }
    finally { if (revision === this.permissionRevision) { this.permissionsLoading = false; this.syncFromLocation(); } }
  }

  private get visibleGroups() {
    return SETTINGS_GROUPS.map(g => ({ ...g, items: g.items.filter(item => canAccessSettingsItem(item, this.permissions)) })).filter(g => g.items.length > 0);
  }

  private notifyRouteChange(item?: SettingsItem) {
    if (typeof window === "undefined") return;
    const target = item ?? settingsItemById(this.activePage);
    const viewLabel = target?.views?.find((v) => v.id === this.activeView)?.label;
    window.dispatchEvent(new CustomEvent("slide-settings-route-changed", { detail: { pageId: target?.id, label: target?.label ?? "", view: this.activeView, viewLabel } }));
  }

  private syncFromLocation() {
    const pathname = window.location.pathname, route = findSettingsRoute(pathname);
    const firstItem = this.visibleGroups[0]?.items[0];
    if (!route && pathname.replace(/\/$/, "").endsWith("/settings") && firstItem) { this.navigateTo(firstItem, true); return; }
    if (!route) return;
    this.activePage = route.item.id;
    const itemAllowed = canAccessSettingsItem(route.item, this.permissions);
    const views = visibleSettingsViews(route.item, this.permissions);
    const requestedView = route.view ?? new URL(window.location.href).searchParams.get("view") ?? "";
    const deniedLegacyView = Boolean(route.legacy && route.view && !views.some(v => v.id === route.view));
    this.accessDenied = !itemAllowed || deniedLegacyView;
    if (this.accessDenied) {
      this.activeView = "";
      this.notifyRouteChange(route.item);
      return;
    }
    this.activeView = views.some(v => v.id === requestedView) ? requestedView : (views[0]?.id ?? "");
    if (route.legacy || (views.length > 0 && requestedView !== this.activeView)) {
      this.navigateTo(route.item, true, this.activeView);
    } else {
      this.notifyRouteChange(route.item);
    }
  }

  private navigateTo(item: SettingsItem, replace = false, view?: string) {
    const url = new URL(window.location.href);
    url.pathname = `${settingsBasePath(window.location.pathname)}${item.path}`;
    url.searchParams.delete("tab");
    const views = visibleSettingsViews(item, this.permissions);
    if (views.length > 0) {
      const targetView = views.some(c => c.id === view) ? view! : views[0].id;
      url.searchParams.set("view", targetView); this.activeView = targetView;
    } else { url.searchParams.delete("view"); this.activeView = ""; }
    this.activePage = item.id; this.accessDenied = !canAccessSettingsItem(item, this.permissions);
    window.history[replace ? "replaceState" : "pushState"]({}, "", url);
    this.notifyRouteChange(item);
  }

  private renderShellHeaderAndTabs(item: SettingsItem | undefined) {
    if (!item?.views?.length) return nothing;
    const views = visibleSettingsViews(item, this.permissions);
    return html`
      <div class="shell-header">
        <h1>${item.label}</h1>
        ${item.description ? html`<p>${item.description}</p>` : nothing}
      </div>
      ${views.length >= 2 ? html`<div class="content-tabs" role="tablist" aria-label=${item.label}>
        ${views.map(v => html`<button type="button" role="tab" class="content-tab ${this.activeView === v.id ? "active" : ""}" aria-selected=${this.activeView === v.id} @click=${() => this.navigateTo(item, false, v.id)}>${v.label}</button>`)}
      </div>` : nothing}
    `;
  }

  private renderPage(embedded: boolean) {
    switch (this.activePage) {
      case "source": return html`<source-settings .permissions=${this.permissions}></source-settings>`;
      case "branding": return html`<branding-settings></branding-settings>`;
      case "notifications": return html`<feishu-notification-settings .activeView=${this.activeView} .embedded=${embedded}></feishu-notification-settings>`;
      case "hertzbeat": return html`<hertzbeat-settings-page .permissions=${this.permissions}></hertzbeat-settings-page>`;
      case "models": return html`<llm-config-page .activeTab=${this.activeView} .embedded=${embedded}></llm-config-page>`;
      case "investigation":
        return this.activeView === "profiles"
          ? html`<investigation-profiles-page .embedded=${embedded}></investigation-profiles-page>`
          : html`<investigation-governance-page .kind=${(this.activeView === "budget" || this.activeView === "usage" ? this.activeView : "policies")} .permissions=${this.permissions} .embedded=${embedded}></investigation-governance-page>`;
      case "sessions": return html`<agent-sessions-page></agent-sessions-page>`;
      case "runtime": return html`<runtime-settings-page .permissions=${this.permissions}></runtime-settings-page>`;
      case "capabilities":
        return this.activeView === "tools"
          ? html`<agent-tools-page .embedded=${embedded} .permissions=${this.permissions}></agent-tools-page>`
          : html`<agent-skills-page .embedded=${embedded} .permissions=${this.permissions}></agent-skills-page>`;
      case "security":
        return this.activeView === "sandbox"
          ? html`<agent-sandbox-status-page .embedded=${embedded} .shellPermissions=${this.permissions}></agent-sandbox-status-page>`
          : html`<agent-security-policy-page .embedded=${embedded} .permissions=${this.permissions}></agent-security-policy-page>`;
      case "users":
        return this.activeView === "accounts"
          ? html`<users-management .embedded=${embedded} .permissions=${this.permissions}></users-management>`
          : html`<rbac-admin-page .activeSubTab=${this.activeView === "permissions" ? "permissions" : "roles"} .embedded=${true} .permissions=${this.permissions}></rbac-admin-page>`;
      case "login": return html`<session-settings-page></session-settings-page>`;
    }
  }

  override render() {
    const item = settingsItemById(this.activePage);
    const hasShellHeader = Boolean(item?.views?.length);
    const layoutClass = item?.layout === "form" ? "settings-canvas--form" : "settings-canvas--wide";
    return html`<nav class="settings-nav" aria-label="设置导航"><div class="desktop-groups">
      ${this.visibleGroups.map(group => html`<section class="settings-group" aria-labelledby=${`settings-group-${group.id}`}>
        <div id=${`settings-group-${group.id}`} class="settings-group__label">${group.label}</div>
        ${group.items.map(entry => html`<button type="button" class="settings-item ${this.activePage === entry.id ? "active" : ""}" aria-current=${this.activePage === entry.id ? "page" : nothing} @click=${() => this.navigateTo(entry)}>
          <span class="settings-item__icon" aria-hidden="true">${icons[entry.icon]}</span><span>${entry.label}</span>
        </button>`)}
      </section>`)}
    </div></nav>
    <main class="settings-main">
      <div class="settings-canvas ${layoutClass}">
        ${this.accessDenied && this.permissions === null
          ? html`<app-empty-state icon="lock" title=${this.permissionsLoading ? "权限加载中" : "权限不可用"} description="正在确认当前账号权限；权限不可用时请重试。"></app-empty-state><div class="access-retry"><button class="btn" type="button" ?disabled=${this.permissionsLoading} @click=${() => void this.reloadPermissions()}>重试加载权限</button></div>`
          : this.accessDenied ? html`<app-empty-state icon="lock" title="无权访问" description="当前账号无权访问此设置页面。"></app-empty-state>`
          : html`${this.renderShellHeaderAndTabs(item)}${this.renderPage(hasShellHeader)}`}
      </div>
    </main>`;
  }
}
