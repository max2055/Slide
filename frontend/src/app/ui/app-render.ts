import { dismissChatRecoveryNotice } from './chat/recovery-notice.ts';
import { html, nothing, type TemplateResult } from "lit";
import { html as navigationHtml, literal } from "lit/static-html.js";
import { readCachedPermissions, renderPermissionsError } from "./permissions.ts";
import { parseAgentSessionKey } from "./session-key.ts";
import { t } from "../i18n/index.ts";
import { getSafeLocalStorage } from "./local-storage.ts";
import { ACCESS_EXPIRED_MESSAGE } from "./direct-gateway.ts";
import { shouldRenderLoginGate } from "./auth-gate.ts";
import { renderChatComposerSelectors, renderChatControls, renderChatHeaderTitle, renderChatMobileToggle, renderTab, resolveActiveChatModelSupportsVision, switchChatSession } from "./app-render.helpers.ts";
import { removeQueuedMessage } from "./app-chat.ts";
import { hasSlidePermission, hasTier2MonitorPermission, sqlConsoleAccess } from "./app-settings.ts";
import type { AppViewState } from "./app-view-state.ts";
import { dismissUnconfirmedChat, loadChatHistory, retryUnconfirmedChat, updateChatDraft } from "./controllers/chat.ts";
import { loadSessions, type SessionsState } from "./controllers/sessions.ts";
import "./components/dashboard-header.ts";
import "./components/app-toggle.ts";
import "./components/app-select.ts";
import "./components/app-badge.ts";
import "./components/app-empty-state.ts";
import "./components/app-notice.ts";
import "./components/app-toast-container.ts";
import "./components/chat-investigation-convert.ts";
import "./components/floating-agent-companion.ts";
import "./chat/session-sidebar.ts";
import { icons } from "../../icons.js";
import { normalizeBasePath, TAB_GROUPS, TAB_REQUIRED_PERMISSIONS, UTILITY_TABS, type Tab } from "./navigation.ts";
import { agentLogoUrl } from "./views/agents-utils.ts";
import { chatSessionHost, chatSessionHosts } from "./chat-session-state.ts";
import { renderChat } from "./views/chat.ts";
import { renderLoginGate } from "./views/login-gate.ts";

type LazyState<T> = { mod: T | null; pending: boolean; failed: boolean };
let _pendingUpdate: (() => void) | undefined;

export function createLazy<T>(loader: () => Promise<T>) {
  const state: LazyState<T> = { mod: null, pending: false, failed: false };
  const read = () => {
    if (state.mod !== null || state.pending || state.failed) return state.mod;
    state.pending = true;
    void Promise.resolve().then(loader).then(
      mod => { state.mod = mod; state.pending = false; _pendingUpdate?.(); },
      () => { state.failed = true; state.pending = false; _pendingUpdate?.(); },
    );
    return null;
  };
  return { read, get failed() { return state.failed; }, retry() { state.failed = false; read(); _pendingUpdate?.(); } };
}

const heavyViewLoaders: Partial<Record<Tab, () => Promise<unknown>>> = {
  dashboard: () => import("./views/dashboard.ts"),
  "instances-db": () => import("./views/instances-db.ts"),
  servers: () => import("./views/servers-page.ts"),
  "network-devices": () => import("./views/network-devices-page.ts"),
  "more-monitors": () => import("./views/more-monitors-page.ts"),
  "more-monitor-detail": () => import("./views/more-monitor-detail-page.ts"),
  "server-detail": () => import("./views/server-detail.ts"),
  "network-device-detail": () => import("./views/network-device-detail.ts"),
  "instance-detail": () => import("./views/instance-detail.ts"),
  "cron-jobs": () => import("./views/cron-jobs-settings.ts"),
  "sql-console": () => import("./views/sql-console.ts"),
  approval: () => import("./views/approval-dashboard.ts"),
  "operations-knowledge": () => import("./views/operations-knowledge.ts"),
  investigations: () => Promise.all([import("./views/workbench.ts"), import("./views/investigations.ts")]),
  events: () => import("./views/event-center.ts"),
  alerts: () => import("./views/event-center.ts"),
  reports: () => import("./views/reports.ts"),
  "audit-center": () => import("./views/audit-center.ts"),
  "health-center": () => Promise.all([import("./views/platform-status.ts"), import("./views/health-center.ts"), import("./views/platform-observations.ts")]),
  feedback: () => import("./views/feedback-page.ts"),
  indexes: () => import("./views/index-management.ts"),
  docs: () => import("./views/docs-viewer.ts"),
  settings: () => import("./views/settings-shell.ts"),
  "llm-config": () => import("./views/llm-config.ts"),
  "agent-sessions": () => import("./views/agent-sessions.ts"),
  "agent-skills": () => import("./views/agent-skills.ts"),
  "agent-tools": () => import("./views/agent-tools.ts"),
  users: () => import("./views/users-management.ts"),
  rbac: () => import("./views/rbac-page.ts"),
};
const heavyViews = new Map<Tab, ReturnType<typeof createLazy<unknown>>>();

const SIMPLE_TAB_VIEWS: Partial<Record<Tab, () => TemplateResult>> = {
  dashboard: () => html`<dashboard-page></dashboard-page>`,
  "instances-db": () => html`<instances-page></instances-page>`,
  servers: () => html`<servers-page></servers-page>`,
  "network-devices": () => html`<network-devices-page></network-devices-page>`,
  "more-monitors": () => html`<more-monitors-page></more-monitors-page>`,
  "more-monitor-detail": () => html`<more-monitor-detail-page></more-monitor-detail-page>`,
  "instance-detail": () => html`<instance-detail-page></instance-detail-page>`,
  indexes: () => html`<index-management-page></index-management-page>`,
  settings: () => html`<settings-shell></settings-shell>`,
  "llm-config": () => html`<llm-config-page></llm-config-page>`,
  "agent-sessions": () => html`<agent-sessions-page></agent-sessions-page>`,
  "agent-skills": () => html`<agent-skills-page></agent-skills-page>`,
  "agent-tools": () => html`<agent-tools-page></agent-tools-page>`,
  "cron-jobs": () => html`<cron-jobs-settings></cron-jobs-settings>`,
  feedback: () => html`<feedback-page></feedback-page>`,
  approval: () => html`<approval-dashboard></approval-dashboard>`,
  reports: () => html`<reports-page></reports-page>`,
  "audit-center": () => html`<audit-center-page></audit-center-page>`,
  docs: () => html`<docs-viewer-page></docs-viewer-page>`,
  users: () => html`<users-management></users-management>`,
  rbac: () => html`<rbac-admin-page></rbac-admin-page>`,
};

function loadHeavyView(tab: Tab) {
  const loader = heavyViewLoaders[tab];
  if (!loader) return;
  let view = heavyViews.get(tab);
  if (!view) { view = createLazy(loader); heavyViews.set(tab, view); }
  return view;
}

function lazyStatus(view: ReturnType<typeof createLazy<unknown>>) {
  return view.failed
    ? html`<app-notice role="alert" severity="error"><p>页面加载失败，请重试。</p><button class="btn" @click=${() => view.retry()}>重试加载</button><button class="btn-ghost" @click=${() => window.location.reload()}>重新加载页面</button></app-notice>`
    : html`<p role="status">正在加载页面…</p>`;
}

function resolveAssistantAvatarUrl(state: AppViewState): string | undefined {
  const agentId = parseAgentSessionKey(state.sessionKey)?.agentId ?? state.agentsList?.defaultId ?? "main";
  const identity = (state.agentsList?.agents ?? []).find(e => e.id === agentId)?.identity;
  const candidate = identity?.avatarUrl ?? identity?.avatar;
  if (!candidate) return undefined;
  return /^(?:data:|https?:\/\/)/i.test(candidate) ? candidate : identity?.avatarUrl;
}

function loadPermissionsFromStorage(): Set<string> | null {
  try { return readCachedPermissions(); } catch { return null; }
}

const KNOWLEDGE_RAIL_CSS = `@media(max-width:1100px) {
  .shell--nav-collapsed:not(.shell--nav-drawer-open):has(operations-knowledge) { grid-template-columns:var(--shell-nav-rail-width) minmax(0,1fr); grid-template-rows:auto minmax(0,1fr); grid-template-areas:"nav topbar" "nav content"; }
  :root[data-sidebar-position="right"] .shell--nav-collapsed:not(.shell--nav-drawer-open):has(operations-knowledge) { grid-template-columns:minmax(0,1fr) var(--shell-nav-rail-width); grid-template-areas:"topbar nav" "content nav"; }
  :root[data-sidebar-position="right"] .shell--nav-collapsed:not(.shell--nav-drawer-open):has(operations-knowledge) .shell-nav { left:auto; right:0; }
}`;

export function renderApp(state: AppViewState) {
  const updatableState = state as AppViewState & { requestUpdate?: () => void; isConnected?: boolean };
  const requestHostUpdate = typeof updatableState.requestUpdate === "function"
    ? () => { if (updatableState.isConnected !== false) updatableState.requestUpdate?.(); } : undefined;
  _pendingUpdate = requestHostUpdate;
  const heavyView = loadHeavyView(state.tab);
  const heavyModule = heavyView?.read();

  let authToken: string | null = null;
  try { authToken = getSafeLocalStorage()?.getItem('token') ?? null; } catch { /* treat as signed out */ }
  if (shouldRenderLoginGate(state.connected, authToken)) return html`${renderLoginGate(state)}`;

  const isChat = state.tab === "chat";
  const chatReceiver = isChat ? chatSessionHost(state) : state;
  const chatFocus = isChat && (state.settings.chatFocusMode || state.onboarding);
  const navDrawerOpen = state.navDrawerOpen && !chatFocus && !state.onboarding;
  const navCollapsed = state.settings.navCollapsed && !navDrawerOpen;
  const navTag = window.matchMedia?.('(max-width: 1100px)').matches ? literal`dialog` : literal`div`;
  const chatAvatarUrl = state.chatAvatarUrl ?? resolveAssistantAvatarUrl(state) ?? null;
  const basePath = normalizeBasePath(state.basePath ?? "");
  const legacyPermissions = state.userPermissions ?? loadPermissionsFromStorage();
  const sqlAccess = sqlConsoleAccess(legacyPermissions);
  const canAccessTab = (tab: Tab) => {
    if (tab === 'investigations') return hasSlidePermission(legacyPermissions, 'chat:view');
    if (tab === 'more-monitors' || tab === 'more-monitor-detail') return hasTier2MonitorPermission(legacyPermissions);
    if (tab === 'sql-console') return sqlAccess.canQuery;
    const required = TAB_REQUIRED_PERMISSIONS[tab];
    return !required || hasSlidePermission(legacyPermissions, required);
  };
  const isNavigationTabVisible = (tab: Tab) => {
    const visibleTabs = state.settings.visibleTabs;
    if (visibleTabs && (state.settings.visibleTabsConfigured || visibleTabs.length > 0) && !visibleTabs.includes(tab)) return false;
    return canAccessTab(tab);
  };

  return html`
    ${state.tab === 'operations-knowledge' ? html`<style>${KNOWLEDGE_RAIL_CSS}</style>` : nothing}
    <div class="shell ${['attention', 'investigations'].includes(state.tab) ? 'shell--workspace' : ''} ${isChat ? "shell--chat" : ""} ${chatFocus ? "shell--chat-focus" : ""} ${navCollapsed ? "shell--nav-collapsed" : ""} ${navDrawerOpen ? "shell--nav-drawer-open" : ""} ${state.onboarding ? "shell--onboarding" : ""}">
      <header class="topbar">
        <div class="topnav-shell">
          <button type="button" class="topbar-nav-toggle" @click=${() => { state.navDrawerOpen = !navDrawerOpen; }}
            title="${navDrawerOpen ? t("nav.collapse") : t("nav.expand")}" aria-label="${navDrawerOpen ? t("nav.collapse") : t("nav.expand")}"
            aria-expanded=${navDrawerOpen} aria-controls="shell-navigation" aria-haspopup="dialog">
            <span class="nav-collapse-toggle__icon" aria-hidden="true">${icons['menu']}</span>
          </button>
          <div class="topnav-shell__content"><dashboard-header .tab=${state.tab}></dashboard-header></div>
          <div class="topnav-shell__actions"><div class="topbar-status">
            ${isChat ? renderChatMobileToggle(state) : nothing}
            <button type="button" class="topnav-shell__docs-btn" @click=${() => state.setTab("docs")} title=${t("common.docs")} aria-label=${t("common.docs")}>${icons['book']}</button>
            <div class="topnav-shell__user">
              <span class="topnav-shell__user-badge">${(state.settings.username || 'A').charAt(0).toUpperCase()}</span>
              <span class="topnav-shell__user-name">${state.settings.username || 'Admin'}</span>
              <button class="topnav-shell__logout-btn" @click=${() => state.logout()} title="退出登录" aria-label="退出登录">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16,17 21,12 16,7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>
              </button>
            </div>
          </div></div>
        </div>
      </header>
      ${navigationHtml`<${navTag} id="shell-navigation" class="shell-nav" aria-label=${t("nav.control")}
        @cancel=${(e: Event) => { e.preventDefault(); state.navDrawerOpen = false; }}
        @click=${(e: MouseEvent) => {
          const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
          if (e.target === e.currentTarget && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)) state.navDrawerOpen = false;
        }}>
        <aside class="sidebar ${navCollapsed ? "sidebar--collapsed" : ""}">
          <div class="sidebar-shell">
            <div class="sidebar-shell__header">
              <div class="sidebar-brand">${navCollapsed ? nothing : html`<img class="sidebar-brand__logo" src="${agentLogoUrl(basePath)}" alt="Slide" /><span class="sidebar-brand__copy"><span class="sidebar-brand__eyebrow">${t("nav.control")}</span><span class="sidebar-brand__title">Slide</span></span>`}</div>
              <button type="button" class="nav-collapse-toggle" @click=${() => {
                if (navDrawerOpen) state.navDrawerOpen = false;
                else state.applySettings({ ...state.settings, navCollapsed: !state.settings.navCollapsed });
              }} aria-controls="shell-navigation" aria-expanded=${!navCollapsed} title="${navCollapsed ? t("nav.expand") : t("nav.collapse")}" aria-label="${navCollapsed ? t("nav.expand") : t("nav.collapse")}">
                <span class="nav-collapse-toggle__icon" aria-hidden="true">${navCollapsed ? icons['panel-left-open'] : icons['panel-left-close']}</span>
              </button>
            </div>
            <div class="sidebar-shell__body"><nav class="sidebar-nav">
              ${TAB_GROUPS.map(group => {
                const visibleGroupTabs = group.tabs.filter(isNavigationTabVisible);
                if (!visibleGroupTabs.length) return nothing;
                const isGroupCollapsed = state.settings.navGroupsCollapsed[group.label] ?? false;
                const showItems = navCollapsed || (visibleGroupTabs as readonly Tab[]).includes(state.tab) || !isGroupCollapsed;
                return html`<section class="nav-section ${!showItems ? "nav-section--collapsed" : ""}">
                  ${!navCollapsed ? html`<button class="nav-section__label" @click=${() => {
                    state.applySettings({ ...state.settings, navGroupsCollapsed: { ...state.settings.navGroupsCollapsed, [group.label]: !isGroupCollapsed } });
                  }} aria-expanded=${showItems}><span class="nav-section__label-text">${t(`nav.${group.label}`)}</span><span class="nav-section__chevron"> ${icons['chevron-down']} </span></button>` : nothing}
                  <div class="nav-section__items">${visibleGroupTabs.map(tab => renderTab(state, tab, { collapsed: navCollapsed }))}</div>
                </section>`;
              })}
            </nav></div>
            <div class="sidebar-shell__footer"><div class="sidebar-utility-group">${UTILITY_TABS.filter(isNavigationTabVisible).map(tab => renderTab(state, tab, { collapsed: navCollapsed }))}</div></div>
          </div>
        </aside>
      </${navTag}>`}
      <main class="content ${isChat ? "content--chat" : ""}">
        ${renderPermissionsError(state)}
        ${canAccessTab(state.tab) ? html`
          ${heavyView && heavyModule === null ? lazyStatus(heavyView) : nothing}
          ${SIMPLE_TAB_VIEWS[state.tab]?.() ?? nothing}
          ${state.tab === "health-center" ? html`<platform-status-page></platform-status-page>` : nothing}
          ${state.tab === 'operations-knowledge' ? html`<operations-knowledge .permissions=${legacyPermissions}></operations-knowledge>` : nothing}
          ${state.tab === 'investigations' ? html`<workbench-page .client=${state.client} .permissions=${legacyPermissions}></workbench-page>` : nothing}
          ${state.tab === "server-detail" ? html`<server-detail .serverId=${state.serverId}></server-detail>` : nothing}
          ${state.tab === "network-device-detail" ? html`<network-device-detail .deviceId=${state.networkDeviceId}></network-device-detail>` : nothing}
          ${state.tab === "sql-console" ? html`<sql-console-page .canQuery=${sqlAccess.canQuery} .canViewInvestigations=${hasSlidePermission(legacyPermissions, 'chat:view')} .canViewIndexes=${hasSlidePermission(legacyPermissions, 'index:view')}></sql-console-page>` : nothing}
          ${state.tab === "events" || state.tab === "alerts" ? html`<event-center-page .permissions=${legacyPermissions}></event-center-page>` : nothing}
          ${isChat ? (() => {
            const activeRow = state.sessionKey ? state.sessionsResult?.sessions?.find((row) => row.key === state.sessionKey) : undefined;
            const activeSessionTitle = (chatReceiver.chatSessionTitle as string | null | undefined)
              ?? activeRow?.label
              ?? null;
            const activeLinkedInvestigationId = (chatReceiver.chatLinkedInvestigationId as string | null | undefined)
              ?? activeRow?.linkedInvestigationId
              ?? null;
            const activeLinkedInvestigationSource = (chatReceiver.chatLinkedInvestigationSource as "alert" | "manual" | null | undefined)
              ?? activeRow?.linkedInvestigationSource
              ?? null;
            const runningSessionKeys = new Set<string>(
              chatSessionHosts(state)
                .filter((scope) => scope.sessionKey && (scope.chatRunId || scope.chatSending))
                .map((scope) => String(scope.sessionKey)),
            );
            const openInvestigation = (investigationId: string) => {
              window.dispatchEvent(new CustomEvent("slide-navigate", {
                detail: { tab: "investigations", investigationId, returnTo: "/chat" },
              }));
            };
            return html`
              <div class="chat-workspace-shell">
                <chat-session-sidebar
                  .connected=${state.connected}
                  .sessionKey=${state.sessionKey}
                  .sessionsResult=${state.sessionsResult}
                  .sessionsHideCron=${state.sessionsHideCron}
                  .showInvestigations=${Boolean(state.sessionsShowInvestigations)}
                  .collapsed=${Boolean(state.chatSessionPaneCollapsed)}
                  .runningSessionKeys=${runningSessionKeys}
                  .activeSessionTitle=${activeSessionTitle}
                  .activeLinkedInvestigationId=${activeLinkedInvestigationId}
                  .activeLinkedInvestigationSource=${activeLinkedInvestigationSource}
                  .onSelectSession=${(nextKey: string) => switchChatSession(state, nextKey)}
                  .onNewSession=${() => { void state.handleSendChat("/new", { restoreDraft: true }); }}
                  .onToggleCollapse=${() => { state.chatSessionPaneCollapsed = !state.chatSessionPaneCollapsed; }}
                  .onToggleShowInvestigations=${(next: boolean) => {
                    state.sessionsShowInvestigations = next;
                    void loadSessions(state as unknown as SessionsState, { activeMinutes: 0, includeInvestigations: next });
                  }}
                  .onOpenInvestigationsPage=${() => {
                    window.dispatchEvent(new CustomEvent("slide-navigate", { detail: { tab: "investigations" } }));
                  }}
                ></chat-session-sidebar>
                <div class="chat-workspace-stage">
                  <section class="content-header">
                    <div>${renderChatHeaderTitle(state, activeLinkedInvestigationId, activeLinkedInvestigationSource, activeSessionTitle)}</div>
                    <div class="page-meta">
                      ${renderChatControls(state, { showNewButton: Boolean(state.chatSessionPaneCollapsed) })}
                      ${!activeLinkedInvestigationId
                        ? html`<chat-investigation-convert .client=${state.client} .sessionId=${state.sessionKey} .active=${Boolean(state.chatRunId) || state.chatSending} .permissions=${legacyPermissions}></chat-investigation-convert>`
                        : nothing}
                    </div>
                  </section>
                  ${renderChat({
                    connected: state.connected, loading: state.chatLoading, sending: state.chatSending, canAbort: Boolean(state.chatRunId),
                    draft: state.chatMessage, attachments: state.chatAttachments, messages: state.chatMessages,
                    stream: state.chatStream, streamStartedAt: state.chatStreamStartedAt,
                    runId: state.chatRunId, runtimePhase: state.chatRuntimePhase, cancelRequested: state.chatCancelRequested,
                    messageProjection: state.chatMessageProjection,
                    sideResult: state.chatSideResult, sideResultTerminalRuns: state.chatSideResultTerminalRuns, thinkingLevel: state.chatThinkingLevel,
                    modelCatalog: state.chatModelCatalog, modelsLoading: state.chatModelsLoading, modelOverrides: state.chatModelOverrides,
                    supportsVision: resolveActiveChatModelSupportsVision(state),
                    composerSelectors: renderChatComposerSelectors(state), queue: state.chatQueue, manualRefreshInFlight: state.chatManualRefreshInFlight,
                    newMessagesBelow: state.chatNewMessagesBelow, showNewMessages: state.chatNewMessagesBelow,
                    onChatScroll: e => state.handleChatScroll(e), onScrollToBottom: () => state.scrollToBottom(),
                    assistantAvatarUrl: chatAvatarUrl, disabledReason: state.connectionError ?? null,
                    showThinking: state.onboarding ? false : state.settings.chatShowThinking,
                    showToolCalls: state.onboarding ? true : state.settings.chatShowToolCalls,
                    settings: state.settings, sessionKey: state.sessionKey, hello: state.hello, canSend: state.connected,
                    error: state.lastError, lastError: null, receiptNotice: state.chatReceiptNotice, recoveryNotice: state.chatRecoveryNotice,
                    linkedInvestigationId: activeLinkedInvestigationId,
                    linkedInvestigationSource: activeLinkedInvestigationSource,
                    onOpenInvestigation: openInvestigation,
                    onRetryReceiptNotice: () => { void retryUnconfirmedChat(state); },
                    onDismissReceiptNotice: () => dismissUnconfirmedChat(state),
                    onDismissRecoveryNotice: () => dismissChatRecoveryNotice(state), sessions: (state.sessionsResult as any) ?? null,
                    focusMode: state.settings.chatFocusMode || false, sidebarOpen: state.sidebarOpen, sidebarContent: state.sidebarContent, sidebarError: state.sidebarError,
                    onOpenSidebar: content => state.handleOpenSidebar(content), onCloseSidebar: () => state.handleCloseSidebar(),
                    splitRatio: state.splitRatio, assistantName: state.assistantName, assistantAvatar: state.assistantAvatar,
                    agentsList: state.agentsList ?? null, currentAgentId: state.agentsSelectedId ?? state.agentsList?.defaultId ?? state.agentsList?.agents?.[0]?.id ?? "",
                    onSessionKeyChange: next => { state.sessionKey = next; state.applySettings({ ...state.settings, sessionKey: next, lastActiveSessionKey: next }); },
                    readAttachments: () => chatReceiver.chatAttachments,
                    onAttachmentsChange: attachments => updateChatDraft(chatReceiver, chatReceiver.chatMessage, attachments),
                    onDraftChange: next => updateChatDraft(chatReceiver, next),
                    getDraft: () => chatReceiver.chatMessage,
                    onRequestUpdate: requestHostUpdate,
                    onSend: () => state.handleSendChat(),
                    onSendMessage: (message, opts) => state.handleSendChat(message, opts),
                    onAbort: () => state.handleAbortChat(),
                    permissions: legacyPermissions,
                    onNewSession: () => state.handleSendChat("/new", { restoreDraft: true }),
                    onCompact: () => { void state.handleSendChat("/compact", { restoreDraft: true }); },
                    onReconnect: () => state.client?.reconnect(),
                    onRefresh: () => {
                      if (!state.connected && (state.connectionError === '连接失败，请点击重试' || state.connectionError === ACCESS_EXPIRED_MESSAGE)) {
                        state.client?.reconnect(); return;
                      }
                      state.chatManualRefreshInFlight = true;
                      try { (state.client as any)?.watchSession?.(state.sessionKey); } catch { /* best-effort */ }
                      void loadChatHistory(state, { clearNotices: true }).finally(() => { state.chatManualRefreshInFlight = false; });
                    },
                    onToggleFocusMode: () => state.applySettings({ ...state.settings, chatFocusMode: !state.settings.chatFocusMode }),
                    onQueueRemove: id => removeQueuedMessage(state as unknown as Parameters<typeof removeQueuedMessage>[0], id),
                    onAgentChange: agentId => { state.agentsSelectedId = agentId; },
                  })}
                </div>
              </div>
            `;
          })() : nothing}
        ` : html`<app-empty-state icon="info" title=${legacyPermissions ? "当前账号无权访问此页面" : "正在确认页面访问权限"}></app-empty-state>`}
      </main>
      ${!state.onboarding && hasSlidePermission(legacyPermissions, "chat:view")
        ? html`<floating-agent-companion .appState=${state} .permissions=${legacyPermissions}></floating-agent-companion>`
        : nothing}
      <app-toast-container></app-toast-container>
    </div>`;
}
