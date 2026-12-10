import { dismissChatRecoveryNotice } from './chat/recovery-notice.ts';
import { html, nothing } from "lit";
import { html as navigationHtml, literal } from "lit/static-html.js";
import { readCachedPermissions, renderPermissionsError } from "./permissions.ts";
import { parseAgentSessionKey } from "./session-key.ts";
import { t } from "../i18n/index.ts";
import { getSafeLocalStorage } from "./local-storage.ts";
import { refreshChatAvatar } from "./app-chat.ts";
import { ACCESS_EXPIRED_MESSAGE } from "./direct-gateway.ts";
import { shouldRenderLoginGate } from "./auth-gate.ts";
import { canAccessSettingsItem, settingsItemById } from "./settings-navigation.ts";

function runUpdate(_state: unknown) { /* noop */ }
import { renderChatComposerSelectors, renderChatControls, renderChatMobileToggle, renderChatSessionSelect } from "./app-render.helpers.ts";
import {
  hasSlidePermission, sqlConsoleAccess,
} from "./app-settings.ts";
import type { AppViewState } from "./app-view-state.ts";
import { loadAgents, saveAgentsConfig } from "./controllers/agents.ts";
import { loadChatHistory, updateChatDraft } from "./controllers/chat.ts";
import { loadSessions } from "./controllers/sessions.ts";
import "./components/dashboard-header.ts";
import "./components/app-toggle.ts";
import "./components/app-select-field.ts";
import "./components/app-option-group.ts";
import "./components/app-badge.ts";
import "./components/app-empty-state.ts";
import "./components/app-notice.ts";
import "./components/app-toast-container.ts";
import "./components/chat-investigation-convert.ts";
import { icons } from "../../icons.js";
import { normalizeBasePath, TAB_GROUPS, TAB_REQUIRED_PERMISSIONS, UTILITY_TABS, subtitleForTab, titleForTab } from "./navigation.ts";
import { agentLogoUrl } from "./views/agents-utils.ts";
import { chatSessionHost } from "./chat-session-state.ts";
import "./views/legacy-runtime-logs.ts";
import { renderChat } from "./views/chat.ts";
import { renderCommandPalette } from "./views/command-palette.ts";
import { renderGatewayUrlConfirmation } from "./views/gateway-url-confirmation.ts";
import { renderLoginGate } from "./views/login-gate.ts";
import {
  renderTab,
  resolveAssistantAttachmentAuthToken,
  renderSidebarConnectionStatus,
  switchChatSession,
} from "./app-render.helpers.ts";

// Lazy-loaded view modules – deferred so the initial bundle stays small.
// Each loader resolves once; subsequent calls return the cached module.
type LazyState<T> = { mod: T | null; pending: boolean; failed: boolean };

let _pendingUpdate: (() => void) | undefined;

export function createLazy<T>(loader: () => Promise<T>) {
  const state: LazyState<T> = { mod: null, pending: false, failed: false };
  const read = () => {
    if (state.mod !== null || state.pending || state.failed) return state.mod;
    state.pending = true;
    // Also handle synchronous loader errors; failed reads stay idle until explicit retry.
    void Promise.resolve().then(loader).then(
      mod => { state.mod = mod; state.pending = false; _pendingUpdate?.(); },
      () => { state.failed = true; state.pending = false; _pendingUpdate?.(); },
    );
    return null;
  };
  return {
    read,
    get failed() { return state.failed; },
    retry() { state.failed = false; read(); _pendingUpdate?.(); },
  };
}

const lazyAgents = createLazy(() => import("./views/agents.ts"));
const lazySessions = createLazy(() => import("./views/sessions.ts"));
const heavyViewLoaders: Partial<Record<AppViewState["tab"], () => Promise<unknown>>> = {
  dashboard: () => import("./views/dashboard.ts"),
  "instances-db": () => import("./views/instances-db.ts"),
  servers: () => import("./views/servers-page.ts"),
  "network-devices": () => import("./views/network-devices-page.ts"),
  "server-detail": () => import("./views/server-detail.ts"),
  "network-device-detail": () => import("./views/network-device-detail.ts"),
  "instance-detail": () => import("./views/instance-detail.ts"),
  "cron-jobs": () => import("./views/cron-jobs-settings.ts"),
  "sql-console": () => import("./views/sql-console.ts"),
  approval: () => import("./views/approval-dashboard.ts"),
  "operations-knowledge": () => import("./views/operations-knowledge.ts"),
  investigations: () => Promise.all([import("./views/workbench.ts"), import("./views/investigations.ts")]),
  events: () => Promise.all([import("./views/event-center.ts"), import("./views/alerts.ts"), import("./views/event-management.ts")]),
  alerts: () => import("./views/event-center.ts"),
  reports: () => import("./views/reports.ts"),
  "audit-center": () => import("./views/audit-center.ts"),
  "health-center": () => Promise.all([import("./views/platform-status.ts"), import("./views/health-center.ts"), import("./views/platform-observations.ts")]),
  "resource-diagnosis": () => import("./views/resource-diagnosis.ts"),
  feedback: () => import("./views/feedback-page.ts"),
  schema: () => import("./views/schema-management.ts"),
  indexes: () => import("./views/index-management.ts"),
  docs: () => import("./views/docs-viewer.ts"),
  settings: () => import("./views/settings-shell.ts"),
  "metric-registry": () => import("./views/metric-settings.js"),
  "llm-config": () => import("./views/llm-config.ts"),
  "ai-settings": () => import("./views/ai-settings.ts"),
  "scoring-settings": () => import("./views/scoring-settings.ts"),
  "agent-sessions": () => import("./views/agent-sessions.ts"),
  "agent-skills": () => import("./views/agent-skills.ts"),
  "agent-tools": () => import("./views/agent-tools.ts"),
  users: () => import("./views/users-management.ts"),
  rbac: () => import("./views/rbac-page.ts"),
};
const heavyViews = new Map<AppViewState["tab"], ReturnType<typeof createLazy<unknown>>>();

function loadHeavyView(tab: AppViewState["tab"]) {
  const loader = heavyViewLoaders[tab];
  if (!loader) return;
  let view = heavyViews.get(tab);
  if (!view) { view = createLazy(loader); heavyViews.set(tab, view); }
  return view;
}

function lazyStatus(view: ReturnType<typeof createLazy<unknown>>) {
  return view.failed
    ? html`<app-notice role="alert" severity="error">
        <p>页面加载失败，请重试。</p>
        <button class="btn" @click=${() => view.retry()}>重试加载</button>
        <button class="btn-ghost" @click=${() => window.location.reload()}>重新加载页面</button>
      </app-notice>`
    : html`<p role="status">正在加载页面…</p>`;
}

function lazyRender<M>(view: ReturnType<typeof createLazy<M>>, render: (mod: M) => unknown) {
  const mod = view.read();
  return mod !== null ? render(mod) : lazyStatus(view);
}

const UPDATE_BANNER_DISMISS_KEY = "slide:control-ui:update-banner-dismissed:v1";


type DismissedUpdateBanner = {
  latestVersion: string;
  channel: string | null;
  dismissedAtMs: number;
};

function loadDismissedUpdateBanner(): DismissedUpdateBanner | null {
  try {
    const raw = getSafeLocalStorage()?.getItem(UPDATE_BANNER_DISMISS_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as Partial<DismissedUpdateBanner>;
    if (!parsed || typeof parsed.latestVersion !== "string") {
      return null;
    }
    return {
      latestVersion: parsed.latestVersion,
      channel: typeof parsed.channel === "string" ? parsed.channel : null,
      dismissedAtMs: typeof parsed.dismissedAtMs === "number" ? parsed.dismissedAtMs : Date.now(),
    };
  } catch {
    return null;
  }
}

function isUpdateBannerDismissed(updateAvailable: unknown): boolean {
  const dismissed = loadDismissedUpdateBanner();
  if (!dismissed) {
    return false;
  }
  const info = updateAvailable as { latestVersion?: unknown; channel?: unknown };
  const latestVersion = info && typeof info.latestVersion === "string" ? info.latestVersion : null;
  const channel = info && typeof info.channel === "string" ? info.channel : null;
  return Boolean(
    latestVersion && dismissed.latestVersion === latestVersion && dismissed.channel === channel,
  );
}

function dismissUpdateBanner(updateAvailable: unknown) {
  const info = updateAvailable as { latestVersion?: unknown; channel?: unknown };
  const latestVersion = info && typeof info.latestVersion === "string" ? info.latestVersion : null;
  if (!latestVersion) {
    return;
  }
  const channel = info && typeof info.channel === "string" ? info.channel : null;
  const payload: DismissedUpdateBanner = {
    latestVersion,
    channel,
    dismissedAtMs: Date.now(),
  };
  try {
    getSafeLocalStorage()?.setItem(UPDATE_BANNER_DISMISS_KEY, JSON.stringify(payload));
  } catch {
    // ignore
  }
}

const AVATAR_DATA_RE = /^data:/i;
const AVATAR_HTTP_RE = /^https?:\/\//i;

function resolveAssistantAvatarUrl(state: AppViewState): string | undefined {
  const list = state.agentsList?.agents ?? [];
  const parsed = parseAgentSessionKey(state.sessionKey);
  const agentId = parsed?.agentId ?? state.agentsList?.defaultId ?? "main";
  const agent = list.find((entry) => entry.id === agentId);
  const identity = agent?.identity;
  const candidate = identity?.avatarUrl ?? identity?.avatar;
  if (!candidate) {
    return undefined;
  }
  if (AVATAR_DATA_RE.test(candidate) || AVATAR_HTTP_RE.test(candidate)) {
    return candidate;
  }
  return identity?.avatarUrl;
}

function loadPermissionsFromStorage(): Set<string> | null {
  try {
    return readCachedPermissions();
  } catch {}
  return null;
}

export function renderApp(state: AppViewState) {
  const updatableState = state as AppViewState & { requestUpdate?: () => void; isConnected?: boolean };
  const requestHostUpdate =
    typeof updatableState.requestUpdate === "function"
      ? () => { if (updatableState.isConnected !== false) updatableState.requestUpdate?.(); }
      : undefined;
  _pendingUpdate = requestHostUpdate;
  const heavyView = loadHeavyView(state.tab);
  const heavyModule = heavyView?.read();

  // Transport startup/reconnect is not an authentication failure. Keep the
  // current route mounted while a stored JWT is being authenticated.
  let authToken: string | null = null;
  try { authToken = getSafeLocalStorage()?.getItem('token') ?? null; } catch { /* Treat inaccessible credentials as signed out. */ }
  if (shouldRenderLoginGate(state.connected, authToken)) {
    return html` ${renderLoginGate(state)} ${renderGatewayUrlConfirmation(state)} `;
  }

  const chatDisabledReason = state.connectionError ?? null;
  const isChat = state.tab === "chat";
  const chatReceiver = isChat ? chatSessionHost(state) : state;
  const chatFocus = isChat && (state.settings.chatFocusMode || state.onboarding);
  const navDrawerOpen = state.navDrawerOpen && !chatFocus && !state.onboarding;
  const navCollapsed = state.settings.navCollapsed && !navDrawerOpen;
  // Interpolate this static tag only inside the navigation subtree: putting it
  // in the app template remounts business views and discards drafts on resize.
  const navTag = window.matchMedia?.('(max-width: 1100px)').matches ? literal`dialog` : literal`div`;
  const showThinking = state.onboarding ? false : state.settings.chatShowThinking;
  const showToolCalls = state.onboarding ? true : state.settings.chatShowToolCalls;
  const assistantAvatarUrl = resolveAssistantAvatarUrl(state);
  const chatAvatarUrl = state.chatAvatarUrl ?? assistantAvatarUrl ?? null;
  const basePath = normalizeBasePath(state.basePath ?? "");
  const legacyUsage = state.tab === "llm-usage";
  const legacyPermissions = state.userPermissions ?? loadPermissionsFromStorage();
  const monitoringMode = state.monitoringMode ?? 'slide';
  const slideMonitoring = monitoringMode === 'slide';
  const canViewUsage = canAccessSettingsItem(settingsItemById("usage")!, legacyPermissions);
  const resolveSelectedAgentId = () =>
    state.agentsSelectedId ??
    state.agentsList?.defaultId ??
    state.agentsList?.agents?.[0]?.id ??
    null;
  const resolvedAgentId = resolveSelectedAgentId();
  const activeSessionAgentId = parseAgentSessionKey(state.sessionKey)?.agentId;
  const toolsPanelUsesActiveSession = Boolean(
    resolvedAgentId && activeSessionAgentId && resolvedAgentId === activeSessionAgentId,
  );
  const sqlAccess = sqlConsoleAccess(legacyPermissions);
  const canAccessTab = (tab: import("./navigation.ts").Tab) => {
    if (tab === 'investigations') {
      return hasSlidePermission(legacyPermissions, 'chat:view') || hasSlidePermission(legacyPermissions, 'operations:actions:view');
    }
    if (tab === 'sql-console') return sqlAccess.canQuery || sqlAccess.canViewAudit || sqlAccess.canSubmitAudit;
    const required = TAB_REQUIRED_PERMISSIONS[tab];
    return !required || hasSlidePermission(legacyPermissions, required);
  };
  const isNavigationTabVisible = (tab: import("./navigation.ts").Tab) => {
    const visibleTabs = state.settings.visibleTabs;
    if (visibleTabs && (state.settings.visibleTabsConfigured || visibleTabs.length > 0) && !visibleTabs.includes(tab)) return false;
    return canAccessTab(tab);
  };
  const getCurrentConfigValue = () =>
    state.configForm ?? (state.configSnapshot?.config as Record<string, unknown> | null);
  const resolveAgentToolsPath = (_agentId: string, _ensure: boolean) => null;
  const resolveAgentModelFormEntry = (index: number) => {
    const list = (getCurrentConfigValue() as { agents?: { list?: unknown[] } } | null)?.agents
      ?.list;
    const existing = Array.isArray(list)
      ? (list[index] as { model?: unknown } | undefined)?.model
      : undefined;
    return {
      basePath: ["agents", "list", index, "model"] as Array<string | number>,
      existing,
    };
  };
  const loadAgentPanelDataForSelectedAgent = (agentId: string | null) => {
    if (!agentId) {
      return;
    }
    switch (state.agentsPanel) {
      case "files":
        return;
      case "skills":
        return;
      case "tools":
        return;
    }
  };
  const refreshAgentsPanelSupplementalData = (panel: AppViewState["agentsPanel"]) => {
  };
  const resetAgentFilesState = (clearLoading = false) => {
    state.agentFilesList = null;
    state.agentFilesError = null;
    state.agentFileActive = null;
    state.agentFileContents = {};
    state.agentFileDrafts = {};
    if (clearLoading) {
      state.agentFilesLoading = false;
    }
  };
  const resetAgentSelectionPanelState = () => {
    resetAgentFilesState(true);
    state.agentSkillsReport = null;
    state.agentSkillsError = null;
    state.agentSkillsAgentId = null;
    state.toolsCatalogResult = null;
    state.toolsCatalogError = null;
    state.toolsCatalogLoading = false;
  };

  return html`
    ${['operations-knowledge','operations-actions'].includes(state.tab) ? html`<style>
      @media(max-width:1100px) {
        .shell--nav-collapsed:not(.shell--nav-drawer-open):has(operations-knowledge,operations-actions) { grid-template-columns:var(--shell-nav-rail-width) minmax(0,1fr); grid-template-rows:auto minmax(0,1fr); grid-template-areas:"nav topbar" "nav content"; }
        :root[data-sidebar-position="right"] .shell--nav-collapsed:not(.shell--nav-drawer-open):has(operations-knowledge,operations-actions) { grid-template-columns:minmax(0,1fr) var(--shell-nav-rail-width); grid-template-areas:"topbar nav" "content nav"; }
        :root[data-sidebar-position="right"] .shell--nav-collapsed:not(.shell--nav-drawer-open):has(operations-knowledge,operations-actions) .shell-nav { left:auto; right:0; }
      }
    </style>` : nothing}
    ${renderCommandPalette({
      permissions: legacyPermissions,
      visibleTabs: state.settings.visibleTabs,
      visibleTabsConfigured: state.settings.visibleTabsConfigured,
      open: state.paletteOpen,
      query: state.paletteQuery,
      activeIndex: state.paletteActiveIndex,
      onToggle: () => {
        state.paletteOpen = !state.paletteOpen;
      },
      onQueryChange: (q) => {
        state.paletteQuery = q;
      },
      onActiveIndexChange: (i) => {
        state.paletteActiveIndex = i;
      },
      onNavigate: (tab) => {
        state.setTab(tab as import("./navigation.ts").Tab);
      },
      onSlashCommand: (cmd) => {
        state.setTab("chat" as import("./navigation.ts").Tab);
        updateChatDraft(chatSessionHost(state), cmd.endsWith(" ") ? cmd : `${cmd} `);
      },
    })}
    <div
      class="shell ${['attention', 'investigations'].includes(state.tab) ? 'shell--workspace' : ''} ${isChat ? "shell--chat" : ""} ${chatFocus
        ? "shell--chat-focus"
        : ""} ${navCollapsed ? "shell--nav-collapsed" : ""} ${navDrawerOpen
        ? "shell--nav-drawer-open"
        : ""} ${state.onboarding ? "shell--onboarding" : ""}"
    >
      <header class="topbar">
        <div class="topnav-shell">
          <button
            type="button"
            class="topbar-nav-toggle"
            @click=${() => {
              state.navDrawerOpen = !navDrawerOpen;
            }}
            title="${navDrawerOpen ? t("nav.collapse") : t("nav.expand")}"
            aria-label="${navDrawerOpen ? t("nav.collapse") : t("nav.expand")}"
            aria-expanded=${navDrawerOpen}
            aria-controls="shell-navigation"
            aria-haspopup="dialog"
          >
            <span class="nav-collapse-toggle__icon" aria-hidden="true">${icons['menu']}</span>
          </button>
          <div class="topnav-shell__content">
            <dashboard-header .tab=${state.tab}></dashboard-header>
          </div>
          <div class="topnav-shell__actions">
            <button
              type="button"
              class="topbar-search"
              @click=${() => {
                state.paletteOpen = !state.paletteOpen;
              }}
              title=${`${t("overview.palette.label")} (⌘K)`}
              aria-label=${t("overview.palette.label")}
            >
              <span class="topbar-search__label">${t("overview.palette.label")}</span>
              <kbd class="topbar-search__kbd">⌘K</kbd>
            </button>
            <div class="topbar-status">
              ${isChat ? renderChatMobileToggle(state) : nothing}
              <button
                type="button"
                class="topnav-shell__docs-btn"
                @click=${() => state.setTab("docs")}
                title=${t("common.docs")}
                aria-label=${t("common.docs")}
              >${icons['book']}</button>
              <div class="topnav-shell__user">
                <span class="topnav-shell__user-badge">${(state.settings.username || 'A').charAt(0).toUpperCase()}</span>
                <span class="topnav-shell__user-name">${state.settings.username || 'Admin'}</span>
                <button
                  class="topnav-shell__logout-btn"
                  @click=${() => state.logout()}
                  title="退出登录"
                  aria-label="退出登录"
                >
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/>
                    <polyline points="16,17 21,12 16,7"/>
                    <line x1="21" y1="12" x2="9" y2="12"/>
                  </svg>
                </button>
              </div>
            </div>
          </div>
        </div>
      </header>
      ${navigationHtml`<${navTag}
        id="shell-navigation"
        class="shell-nav"
        aria-label=${t("nav.control")}
        @cancel=${(event: Event) => {
          event.preventDefault();
          state.navDrawerOpen = false;
        }}
        @click=${(event: MouseEvent) => {
          // Native ::backdrop clicks target the dialog; only clicks outside its box close it.
          const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
          if (event.target === event.currentTarget &&
              (event.clientX < rect.left || event.clientX > rect.right ||
               event.clientY < rect.top || event.clientY > rect.bottom)) state.navDrawerOpen = false;
        }}
      >
        <aside class="sidebar ${navCollapsed ? "sidebar--collapsed" : ""}">
          <div class="sidebar-shell">
            <div class="sidebar-shell__header">
              <div class="sidebar-brand">
                ${navCollapsed
                  ? nothing
                  : html`
                      <img
                        class="sidebar-brand__logo"
                        src="${agentLogoUrl(basePath)}"
                        alt="Slide"
                      />
                      <span class="sidebar-brand__copy">
                        <span class="sidebar-brand__eyebrow">${t("nav.control")}</span>
                        <span class="sidebar-brand__title">Slide</span>
                      </span>
                    `}
              </div>
              <button
                type="button"
                class="nav-collapse-toggle"
                @click=${() => {
                  if (navDrawerOpen) state.navDrawerOpen = false;
                  else state.applySettings({
                    ...state.settings,
                    navCollapsed: !state.settings.navCollapsed,
                  });
                }}
                aria-controls="shell-navigation"
                aria-expanded=${!navCollapsed}
                title="${navCollapsed ? t("nav.expand") : t("nav.collapse")}"
                aria-label="${navCollapsed ? t("nav.expand") : t("nav.collapse")}"
              >
                <span class="nav-collapse-toggle__icon" aria-hidden="true"
                  >${navCollapsed ? icons['panel-left-open'] : icons['panel-left-close']}</span
                >
              </button>
            </div>
            <div class="sidebar-shell__body">
              <nav class="sidebar-nav">
                ${TAB_GROUPS.map((group) => {
                  const visibleGroupTabs = group.tabs.filter((tab) => isNavigationTabVisible(tab));
                  if (visibleGroupTabs.length === 0) return nothing;
                  const isGroupCollapsed = state.settings.navGroupsCollapsed[group.label] ?? false;
                  const hasActiveTab = visibleGroupTabs.some((tab) => tab === state.tab);
                  const showItems = navCollapsed || hasActiveTab || !isGroupCollapsed;

                  return html`
                    <section class="nav-section ${!showItems ? "nav-section--collapsed" : ""}">
                      ${!navCollapsed
                        ? html`
                            <button
                              class="nav-section__label"
                              @click=${() => {
                                const next = { ...state.settings.navGroupsCollapsed };
                                next[group.label] = !isGroupCollapsed;
                                state.applySettings({
                                  ...state.settings,
                                  navGroupsCollapsed: next,
                                });
                              }}
                              aria-expanded=${showItems}
                            >
                              <span class="nav-section__label-text"
                                >${t(`nav.${group.label}`)}</span
                              >
                              <span class="nav-section__chevron"> ${icons['chevron-down']} </span>
                            </button>
                          `
                        : nothing}
                      <div class="nav-section__items">
                        ${visibleGroupTabs.map((tab) =>
                          renderTab(state, tab, { collapsed: navCollapsed }),
                        )}
                      </div>
                    </section>
                  `;
                })}
              </nav>
            </div>
            <div class="sidebar-shell__footer">
              <div class="sidebar-utility-group">
                ${UTILITY_TABS.filter((tab) => isNavigationTabVisible(tab)).map((tab) =>
                  renderTab(state, tab, { collapsed: navCollapsed }),
                )}
              </div>
            </div>
          </div>
        </aside>
      </${navTag}>`}
      <main class="content ${isChat ? "content--chat" : ""}">
        ${renderPermissionsError(state)}
        ${state.updateAvailable &&
        state.updateAvailable.latestVersion !== state.updateAvailable.currentVersion &&
        !isUpdateBannerDismissed(state.updateAvailable)
          ? html`<div class="update-banner callout danger" role="alert">
              <strong>Update available:</strong> v${state.updateAvailable.latestVersion} (running
              v${state.updateAvailable.currentVersion}).
              <button
                class="btn btn--sm update-banner__btn"
                ?disabled=${state.updateRunning || !state.connected}
                @click=${() => runUpdate(state)}
              >
                ${state.updateRunning ? "Updating…" : "Update now"}
              </button>
              <button
                class="update-banner__close"
                type="button"
                title="Dismiss"
                aria-label="Dismiss update banner"
                @click=${() => {
                  dismissUpdateBanner(state.updateAvailable);
                  state.updateAvailable = null;
                }}
              >
                ${icons['x']}
              </button>
            </div>`
          : nothing}
        ${canAccessTab(state.tab) ? html`
        ${heavyView && heavyModule === null ? lazyStatus(heavyView) : nothing}
        ${isChat
          ? html`<section class="content-header">
              <div>
                ${renderChatSessionSelect(state)}
              </div>
              <div class="page-meta">
                ${renderChatControls(state)}
                <chat-investigation-convert .client=${state.client} .sessionId=${state.sessionKey}
                  .active=${Boolean(state.chatRunId) || state.chatSending} .permissions=${state.userPermissions ?? loadPermissionsFromStorage()}></chat-investigation-convert>
              </div>
            </section>`
          : nothing}
        ${state.tab === "config" || legacyUsage
          ? html`<section data-legacy-route aria-label="旧入口说明">
              <app-empty-state
                icon="info"
                title=${legacyUsage ? "旧版 LLM 用量页面已停用" : "旧版配置页面已停用"}
                description=${legacyUsage
                  ? "调查 Token 用量已在设置中心提供，仅统计调查持久账本，不代表全部模型调用。"
                  : "当前平台使用设置中心管理各项配置，请从设置中心选择需要的设置。"}
              ></app-empty-state>
              <div class="empty-state-actions">
                ${!legacyUsage || canViewUsage
                  ? html`<a class="btn" href=${`${basePath}${legacyUsage ? "/settings/ai/usage" : "/settings"}`}>
                      ${legacyUsage ? "查看调查 Token 用量" : "打开设置中心"}
                    </a>`
                  : html`<p class="muted" role="status">${legacyPermissions === null
                      ? "正在确认访问权限，请稍后再试。"
                      : "当前账号无权访问调查 Token 用量，请联系管理员。"}</p>`}
              </div>
            </section>`
          : nothing}
        ${state.tab === "overview"
          ? html`<legacy-runtime-logs .basePath=${basePath}></legacy-runtime-logs>`
          : nothing}
        ${state.tab === "sessions"
          ? lazyRender(lazySessions, (m) =>
              m.renderSessions({
                loading: state.sessionsLoading,
                result: state.sessionsResult,
                error: state.sessionsError,
                activeMinutes: state.sessionsFilterActive,
                limit: state.sessionsFilterLimit,
                includeGlobal: state.sessionsIncludeGlobal,
                includeUnknown: state.sessionsIncludeUnknown,
                basePath: state.basePath,
                searchQuery: state.sessionsSearchQuery,
                sortColumn: state.sessionsSortColumn,
                sortDir: state.sessionsSortDir,
                page: state.sessionsPage,
                pageSize: state.sessionsPageSize,
                selectedKeys: state.sessionsSelectedKeys,
                expandedCheckpointKey: state.sessionsExpandedCheckpointKey,
                checkpointItemsByKey: state.sessionsCheckpointItemsByKey,
                checkpointLoadingKey: state.sessionsCheckpointLoadingKey,
                checkpointBusyKey: state.sessionsCheckpointBusyKey,
                checkpointErrorByKey: state.sessionsCheckpointErrorByKey,
                onFiltersChange: (next) => {
                  state.sessionsFilterActive = next.activeMinutes;
                  state.sessionsFilterLimit = next.limit;
                  state.sessionsIncludeGlobal = next.includeGlobal;
                  state.sessionsIncludeUnknown = next.includeUnknown;
                },
                onSearchChange: (q) => {
                  state.sessionsSearchQuery = q;
                  state.sessionsPage = 0;
                },
                onSortChange: (col, dir) => {
                  state.sessionsSortColumn = col;
                  state.sessionsSortDir = dir;
                  state.sessionsPage = 0;
                },
                onPageChange: (p) => {
                  state.sessionsPage = p;
                },
                onPageSizeChange: (s) => {
                  state.sessionsPageSize = s;
                  state.sessionsPage = 0;
                },
                onRefresh: () => loadSessions(state),
                onPatch: () => {},
                onToggleSelect: (key) => {
                  const next = new Set(state.sessionsSelectedKeys);
                  if (next.has(key)) {
                    next.delete(key);
                  } else {
                    next.add(key);
                  }
                  state.sessionsSelectedKeys = next;
                },
                onSelectPage: (keys) => {
                  const next = new Set(state.sessionsSelectedKeys);
                  for (const k of keys) {
                    next.add(k);
                  }
                  state.sessionsSelectedKeys = next;
                },
                onDeselectPage: (keys) => {
                  const next = new Set(state.sessionsSelectedKeys);
                  for (const k of keys) {
                    next.delete(k);
                  }
                  state.sessionsSelectedKeys = next;
                },
                onDeselectAll: () => {
                  state.sessionsSelectedKeys = new Set();
                },
                onDeleteSelected: async () => {},
                onNavigateToChat: (sessionKey) => {
                  switchChatSession(state, sessionKey);
                  state.setTab("chat" as import("./navigation.ts").Tab);
                },
                onToggleCheckpointDetails: () => {},
                onBranchFromCheckpoint: async () => {},
                onRestoreCheckpoint: () => {},
              }),
            )
          : nothing}
        ${state.tab === "agents"
          ? lazyRender(lazyAgents, (m) =>
              m.renderAgents({
                basePath: state.basePath ?? "",
                loading: state.agentsLoading,
                error: state.agentsError,
                agentsList: state.agentsList,
                selectedAgentId: resolvedAgentId,
                activePanel: state.agentsPanel,
                config: {
                  form: getCurrentConfigValue(),
                  loading: state.configLoading,
                  saving: state.configSaving,
                  dirty: state.configFormDirty,
                },
                channels: {
                  snapshot: state.channelsSnapshot,
                  loading: state.channelsLoading,
                  error: state.channelsError,
                  lastSuccess: state.channelsLastSuccess,
                },
                cron: {
                  status: state.cronStatus,
                  jobs: state.cronJobs,
                  loading: state.cronLoading,
                  error: state.cronError,
                },
                agentFiles: {
                  list: state.agentFilesList,
                  loading: state.agentFilesLoading,
                  error: state.agentFilesError,
                  active: state.agentFileActive,
                  contents: state.agentFileContents,
                  drafts: state.agentFileDrafts,
                  saving: state.agentFileSaving,
                },
                agentIdentityLoading: state.agentIdentityLoading,
                agentIdentityError: state.agentIdentityError,
                agentIdentityById: state.agentIdentityById,
                agentSkills: {
                  report: state.agentSkillsReport,
                  loading: state.agentSkillsLoading,
                  error: state.agentSkillsError,
                  agentId: state.agentSkillsAgentId,
                  filter: state.skillsFilter,
                },
                toolsCatalog: {
                  loading: state.toolsCatalogLoading,
                  error: state.toolsCatalogError,
                  result: state.toolsCatalogResult,
                },
                toolsEffective: {
                  loading: state.toolsEffectiveLoading,
                  error: state.toolsEffectiveError,
                  result: state.toolsEffectiveResult,
                },
                runtimeSessionKey: state.sessionKey,
                runtimeSessionMatchesSelectedAgent: toolsPanelUsesActiveSession,
                modelCatalog: state.chatModelCatalog ?? [],
                onRefresh: async () => {
                  await loadAgents(state);
                },
                onSelectAgent: (agentId) => {
                  if (state.agentsSelectedId === agentId) {
                    return;
                  }
                  state.agentsSelectedId = agentId;
                },
                onSelectPanel: (panel) => {
                  state.agentsPanel = panel;
                },
                onLoadFiles: () => {},
                onSelectFile: (name) => {
                  state.agentFileActive = name;
                },
                onFileDraftChange: (name, content) => {
                  state.agentFileDrafts = { ...state.agentFileDrafts, [name]: content };
                },
                onFileReset: (name) => {
                  const base = state.agentFileContents[name] ?? "";
                  state.agentFileDrafts = { ...state.agentFileDrafts, [name]: base };
                },
                onFileSave: () => {},
                onToolsProfileChange: () => {},
                onToolsOverridesChange: () => {},
                onConfigReload: () => {},
                onConfigSave: () => saveAgentsConfig(state),
                onChannelsRefresh: () => {},
                onCronRefresh: () => state.loadCron(),
                onCronRunNow: () => {},
                onSkillsFilterChange: (next) => (state.skillsFilter = next),
                onSkillsRefresh: () => {},
                onAgentSkillToggle: () => {},
                onAgentSkillsClear: () => {},
                onAgentSkillsDisableAll: () => {},
                onModelChange: () => {},
                onModelFallbacksChange: () => {},
                onSetDefault: () => {},
              }),
            )
          : nothing}
        ${state.tab === "dashboard"
          ? html`<dashboard-page></dashboard-page>`
          : nothing}
        ${state.tab === 'operations-knowledge' ? html`<operations-knowledge .permissions=${state.userPermissions ?? loadPermissionsFromStorage()}></operations-knowledge>` : nothing}
        ${state.tab === 'investigations' ? html`<workbench-page .client=${state.client} .permissions=${state.userPermissions ?? loadPermissionsFromStorage()}></workbench-page>` : nothing}
        ${state.tab === "instances-db"
          ? html`<instances-page .slideMonitoring=${slideMonitoring}></instances-page>`
          : nothing}
        ${state.tab === "servers"
          ? html`<servers-page .slideMonitoring=${slideMonitoring}></servers-page>`
          : nothing}
        ${state.tab === "server-detail"
          ? html`<server-detail .serverId=${state.serverId} .slideMonitoring=${slideMonitoring}></server-detail>`
          : nothing}
        ${state.tab === "network-devices"
          ? html`<network-devices-page .slideMonitoring=${slideMonitoring}></network-devices-page>`
          : nothing}
        ${state.tab === "network-device-detail"
          ? html`<network-device-detail .deviceId=${state.networkDeviceId} .slideMonitoring=${slideMonitoring}></network-device-detail>`
          : nothing}
        ${state.tab === "instance-detail"
          ? html`<instance-detail-page .slideMonitoring=${slideMonitoring}></instance-detail-page>`
          : nothing}
        ${state.tab === "alerts" && slideMonitoring
          ? html`<alerts-page></alerts-page>`
          : nothing}
        ${state.tab === "schema"
          ? html`<schema-management-page></schema-management-page>`
          : nothing}
        ${state.tab === "indexes"
          ? html`<index-management-page></index-management-page>`
          : nothing}
        ${state.tab === "settings"
          ? html`<settings-shell .monitoringMode=${monitoringMode} .loadMonitoringMode=${state.loadMonitoringMode}></settings-shell>`
          : nothing}
        ${state.tab === "llm-config"
          ? html`<llm-config-page></llm-config-page>`
          : nothing}
        ${state.tab === "ai-settings"
          ? html`<ai-settings-page></ai-settings-page>`
          : nothing}
        ${state.tab === "scoring-settings"
          ? html`<scoring-settings-page></scoring-settings-page>`
          : nothing}
        ${state.tab === "agent-sessions"
          ? html`<agent-sessions-page></agent-sessions-page>`
          : nothing}
        ${state.tab === "agent-skills"
          ? html`<agent-skills-page></agent-skills-page>`
          : nothing}
        ${state.tab === "agent-tools"
          ? html`<agent-tools-page></agent-tools-page>`
          : nothing}
        ${state.tab === "cron-jobs"
          ? html`<cron-jobs-settings></cron-jobs-settings>`
          : nothing}
        ${state.tab === "resource-diagnosis"
          ? html`<resource-diagnosis-page></resource-diagnosis-page>`
          : nothing}
        ${state.tab === "health-center"
          ? html`<platform-status-page></platform-status-page>`
          : nothing}
        ${state.tab === "feedback"
          ? html`<feedback-page></feedback-page>`
          : nothing}
        ${state.tab === "sql-console"
          ? html`<sql-console-page .slideMonitoring=${slideMonitoring} .canQuery=${sqlAccess.canQuery} .canViewAudit=${sqlAccess.canViewAudit} .canSubmitAudit=${sqlAccess.canSubmitAudit}></sql-console-page>`
          : nothing}
        ${state.tab === "approval"
          ? html`<approval-dashboard></approval-dashboard>`
          : nothing}
        ${state.tab === "reports"
          ? html`<reports-page></reports-page>`
          : nothing}
        ${state.tab === "metric-registry"
          ? html`<metric-settings .monitoringMode=${monitoringMode} .loadMonitoringMode=${state.loadMonitoringMode}></metric-settings>`
          : nothing}
        ${state.tab === "events" || state.tab === "alerts" && !slideMonitoring
          ? html`<event-center-page .permissions=${legacyPermissions} .monitoringMode=${monitoringMode}
              .loadMonitoringMode=${state.loadMonitoringMode}></event-center-page>`
          : nothing}
        ${state.tab === "audit-center"
          ? html`<audit-center-page></audit-center-page>`
          : nothing}
        ${state.tab === "docs"
          ? html`<docs-viewer-page></docs-viewer-page>`
          : nothing}
        ${state.tab === "users"
          ? html`<users-management></users-management>`
          : nothing}
        ${state.tab === "rbac"
          ? html`<rbac-admin-page></rbac-admin-page>`
          : nothing}
        ${state.tab === "chat"
          ? renderChat({
              connected: state.connected,
              loading: state.chatLoading,
              sending: state.chatSending,
              canAbort: Boolean(state.chatRunId),
              draft: state.chatMessage,
              attachments: state.chatAttachments,
              messages: state.chatMessages,
              toolMessages: state.chatToolMessages,
              stream: state.chatStream,
              streamSegments: state.chatStreamSegments,
              streamStartedAt: state.chatStreamStartedAt,
              runId: state.chatRunId,
              runtimePhase: state.chatRuntimePhase,
              cancelRequested: state.chatCancelRequested,
              messageProjection: state.chatMessageProjection,
              thinkingText: state.chatThinkingText,
              thinkingComplete: state.chatThinkingComplete,
              sideResult: state.chatSideResult,
              sideResultTerminalRuns: state.chatSideResultTerminalRuns,
              compactionStatus: state.compactionStatus,
              fallbackStatus: state.fallbackStatus,
              thinkingLevel: state.chatThinkingLevel,
              modelCatalog: state.chatModelCatalog,
              modelsLoading: state.chatModelsLoading,
              modelOverrides: state.chatModelOverrides,
              composerSelectors: renderChatComposerSelectors(state),
              queue: state.chatQueue,
              manualRefreshInFlight: state.chatManualRefreshInFlight,
              newMessagesBelow: state.chatNewMessagesBelow,
              showNewMessages: state.chatNewMessagesBelow,
              onChatScroll: (event) => state.handleChatScroll(event),
              onScrollToBottom: () => state.scrollToBottom(),
              assistantAvatarUrl: chatAvatarUrl,
              disabledReason: chatDisabledReason,
              showThinking,
              showToolCalls,
              settings: state.settings,
              sessionKey: state.sessionKey,
              hello: state.hello,
              canSend: state.connected,
              error: state.lastError,
              lastError: null,
              receiptNotice: state.chatReceiptNotice,
              recoveryNotice: state.chatRecoveryNotice,
              onDismissRecoveryNotice: () => dismissChatRecoveryNotice(state),
              sessions: (state.sessionsResult as any) ?? null,
              focusMode: state.settings.chatFocusMode || false,
              sidebarOpen: state.sidebarOpen,
              sidebarContent: state.sidebarContent,
              sidebarError: state.sidebarError,
              onOpenSidebar: (content) => state.handleOpenSidebar(content),
              onCloseSidebar: () => state.handleCloseSidebar(),
              splitRatio: state.splitRatio,
              assistantName: state.assistantName,
              assistantAvatar: state.assistantAvatar,
              agentsList: state.agentsList ?? null,
              currentAgentId: resolvedAgentId ?? state.agentsList?.defaultId ?? "",
              onSessionKeyChange: (next) => {
                state.sessionKey = next;
                state.applySettings({
                  ...state.settings,
                  sessionKey: next,
                  lastActiveSessionKey: next,
                });
              },
              readAttachments: () => chatReceiver.chatAttachments,
              onAttachmentsChange: (attachments) => {
                updateChatDraft(chatReceiver, chatReceiver.chatMessage, attachments);
              },
              onDraftChange: (next) => {
                updateChatDraft(chatReceiver, next);
              },
              onRequestUpdate: requestHostUpdate,
              onSend: () => state.handleSendChat(),
              onAbort: () => state.handleAbortChat(),
              onNewSession: () => state.handleSendChat("/new", { restoreDraft: true }),
              onReconnect: () => {
                state.client?.reconnect();
              },
              onRefresh: () => {
                if (
                  !state.connected &&
                  (state.connectionError === '连接失败，请点击重试' ||
                    state.connectionError === ACCESS_EXPIRED_MESSAGE)
                ) {
                  state.client?.reconnect();
                  return;
                }
                state.chatManualRefreshInFlight = true;
                try { (state.client as any)?.watchSession?.(state.sessionKey); } catch { /* best-effort */ }
                void loadChatHistory(state, { clearNotices: true }).finally(() => {
                  state.chatManualRefreshInFlight = false;
                });
              },
              onToggleFocusMode: () => {
                state.applySettings({
                  ...state.settings,
                  chatFocusMode: !state.settings.chatFocusMode,
                });
              },
              onQueueRemove: (id) => {
                state.chatQueue = state.chatQueue.filter((item) => item.id !== id);
              },
              onAgentChange: (agentId) => {
                state.agentsSelectedId = agentId;
              },
            })
          : nothing}
        ` : html`<app-empty-state icon="info" title=${legacyPermissions
          ? "当前账号无权访问此页面" : "正在确认页面访问权限"}></app-empty-state>`}
      </main>
      ${renderGatewayUrlConfirmation(state)} ${nothing}
      <app-toast-container></app-toast-container>
    </div>
  `;
}
