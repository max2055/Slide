import { sharedBtnStyles } from "../../styles/shared-btn-styles.js";
import { LitElement, css, html, nothing } from "lit";
import { customElement, state } from "lit/decorators.js";
import { keyed } from 'lit/directives/keyed.js';
import "./system-events.ts";
import "./agent-sandbox-status.ts";
import "../components/app-empty-state.js";
import { permissionMatches } from "../settings-navigation.ts";

type StatusView = "health" | "sandbox";

const STATUS_VIEWS: readonly { id: StatusView; label: string; permission: string }[] = [
  { id: "health", label: "运行状态", permission: "config:view" },
  { id: "sandbox", label: "Agent 沙箱", permission: "audit:view" },
];

@customElement("platform-status-page")
export class PlatformStatusPage extends LitElement {
  @state() private activeView: StatusView | null = null;
  @state() private section: "evidence" | "internal-events" | null = null;
  @state() private systemEventId = "";
  @state() private authorityEpoch = 0;
  @state() private permissions: Set<string> = new Set();
  private connectedPath = "";
  private readonly permissionsHandler = (event: Event) => {
    const values = (event as CustomEvent<{ permissions?: string[] }>).detail?.permissions;
    this.permissions = values === undefined ? this.readPermissions() : this.parsePermissions(values);
    this.authorityEpoch++;
    this.syncLocation();
  };

  private readonly popStateHandler = () => this.syncLocation();

  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener("slide-permissions-loaded", this.permissionsHandler);
    window.addEventListener("popstate", this.popStateHandler);
    window.addEventListener("slide-url-sync", this.popStateHandler);
    this.connectedPath = window.location.pathname;
    this.permissions = this.readPermissions();
    this.syncLocation();
  }

  override disconnectedCallback() {
    window.removeEventListener("slide-permissions-loaded", this.permissionsHandler);
    window.removeEventListener("popstate", this.popStateHandler);
    window.removeEventListener("slide-url-sync", this.popStateHandler);
    super.disconnectedCallback();
  }

  static styles = [sharedBtnStyles, css`
    :host { display: block; min-width: 0; }
    .tabs {
      display: flex;
      gap: var(--space-xs);
      margin-bottom: var(--space-xl);
      border-bottom: 1px solid var(--border);
    }
    .tab {
      padding: var(--space-sm) var(--space-lg);
      border: 0;
      border-bottom: 2px solid transparent;
      background: transparent;
      color: var(--muted);
      font: inherit;
      cursor: pointer;
    }
    .tab:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    .tab.active { border-bottom-color: var(--accent); color: var(--accent-text); font-weight: 600; }
    .diagnostics-nav {
      display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-xs);
      margin-bottom: var(--space-lg); border-bottom: 1px solid var(--border);
    }
    .diagnostics-nav a { text-decoration: none; }
    .diagnostics-nav .tab[aria-current="page"] {
      border-bottom-color: var(--accent); color: var(--accent-text); font-weight: 600;
    }
    .diagnostics-nav .back-link { margin-inline-end: var(--space-sm); }
  `];

  private parsePermissions(values: unknown): Set<string> {
    return Array.isArray(values) && values.every((value) => typeof value === "string")
      ? new Set(values) : new Set();
  }

  private readPermissions(): Set<string> {
    try {
      return this.parsePermissions(JSON.parse(localStorage.getItem("permissions") ?? "null"));
    } catch {
      return new Set();
    }
  }

  private get visibleViews() {
    return STATUS_VIEWS.filter((view) => permissionMatches(this.permissions, view.permission));
  }

  private get canReadInternalEvents() {
    return permissionMatches(this.permissions, "config:view") && permissionMatches(this.permissions, "chat:view");
  }

  private syncLocation() {
    // The shell removes this component after the current popstate dispatch.
    if (window.location.pathname !== this.connectedPath) return;
    const url = new URL(window.location.href);
    const requested = url.searchParams.get("view");
    const section = url.searchParams.get("section");
    this.section = section === "internal-events" || section === "evidence" ? section : null;
    // Preserve links to the former observations page and its scoped logs.
    if (!this.section && requested === "observations") this.section = "evidence";
    this.systemEventId = this.section === "internal-events" ? url.searchParams.get("event") ?? "" : "";
    const visible = this.visibleViews;
    const viewId = requested === "observations" ? "health" : requested;
    this.activeView = visible.find((view) => view.id === viewId)?.id ?? visible[0]?.id ?? null;
    // Preserve deep links while the live grants are loading.
    if (this.activeView && requested !== null && requested !== this.activeView && !this.section) {
      url.searchParams.set("view", this.activeView);
      window.history.replaceState(window.history.state, "", url);
    }
  }

  private selectView(view: StatusView) {
    if ((view === this.activeView && !this.section) || !this.visibleViews.some((item) => item.id === view)) return;
    this.activeView = view;
    const url = new URL(window.location.href);
    url.searchParams.set("view", view);
    url.searchParams.delete("tab");
    for (const key of ["section", "event", "from", "to", "component"]) url.searchParams.delete(key);
    window.history.pushState({}, "", url);
    this.syncLocation();
  }

  private statusHref(section?: "evidence" | "internal-events") {
    const params = new URLSearchParams({ view: section ? "observations" : "health" });
    if (section) params.set("section", section);
    return this.connectedPath + "?" + params.toString();
  }

  private renderHealth() {
    const home = this.statusHref();
    if (!this.section) {
      return keyed(this.authorityEpoch, html`<health-center-page
        .evidenceHref=${this.statusHref("evidence")}></health-center-page>`);
    }
    return html`
      <nav class="diagnostics-nav" aria-label="平台排障">
        <a class="btn btn-ghost back-link" href=${home}>返回平台状态</a>
        <a class="tab" aria-current=${this.section === "evidence" ? "page" : "false"}
          href=${this.statusHref("evidence")}>运行日志</a>
        ${this.canReadInternalEvents ? html`
          <a class="tab" aria-current=${this.section === "internal-events" ? "page" : "false"}
            href=${this.statusHref("internal-events")}>内部异常记录</a>` : nothing}
      </nav>
      ${this.section === "evidence"
        ? keyed(this.authorityEpoch, html`<platform-observations-page></platform-observations-page>`)
        : this.canReadInternalEvents
          ? keyed(`${this.authorityEpoch}:${this.systemEventId}`, html`<system-events-page
              .eventId=${this.systemEventId}></system-events-page>`)
          : html`<app-empty-state title="无权读取内部异常记录"></app-empty-state>`}
    `;
  }

  override render() {
    if (!this.visibleViews.some((view) => view.id === this.activeView)) {
      return html`<app-empty-state role="status" title="无权限访问平台状态"
        description="当前账号没有可访问的平台状态视图，请联系管理员。"
      ></app-empty-state>`;
    }
    return html`
      ${this.visibleViews.length > 1 ? html`
        <div class="tabs" role="tablist" aria-label="平台状态">
          ${this.visibleViews.map((view) => html`
            <button
              type="button"
              role="tab"
              class="tab ${this.activeView === view.id ? "active" : ""}"
              aria-selected=${this.activeView === view.id}
              @click=${() => this.selectView(view.id)}
            >${view.label}</button>
          `)}
        </div>
      ` : nothing}
      ${this.activeView === "sandbox"
        ? html`<agent-sandbox-status-page status-only></agent-sandbox-status-page>`
        : this.renderHealth()}
    `;
  }
}
