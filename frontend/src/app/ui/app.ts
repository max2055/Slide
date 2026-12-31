import { refreshBrandingCache, resetBrandingCache, subscribeBranding } from "../src/branding.js";
import { clearChatViewCaches } from "./views/chat.ts";
import { LitElement, type PropertyValues } from "lit";
import { customElement, state } from "lit/decorators.js";
import { i18n, I18nController, isSupportedLocale } from "../i18n/index.ts";
import { handleAbortChat as handleAbortChatInternal, handleSendChat as handleSendChatInternal, refreshChatModels as refreshChatModelsInternal, removeQueuedMessage as removeQueuedMessageInternal } from "./app-chat.ts";
import type { EventLogEntry } from "./app-events.ts";
import { activateChatSession } from "./chat-session-state.ts";
import { loadSessions, type SessionsState } from "./controllers/sessions.ts";
import { clearExpiredChatState, initChatClient, type DirectGatewayClient } from "./direct-gateway.ts";
import { handleConnected, handleDisconnected, handleFirstUpdated, handleUpdated } from "./app-lifecycle.ts";
import { readCachedPermissions } from "./permissions.ts";
import { renderApp } from "./app-render.ts";
import { switchChatSession } from "./app-render.helpers.ts";
import { handleChatScroll as handleChatScrollInternal, resetChatScroll as resetChatScrollInternal, scheduleChatScroll as scheduleChatScrollInternal } from "./app-scroll.ts";
import { applySettings as applySettingsInternal, loadOverview as loadOverviewInternal, setTab as setTabInternal, onPopState as onPopStateInternal } from "./app-settings.ts";
import { resetChatProjection as resetChatProjectionInternal } from "./chat/message-projection.ts";
import type { AppViewState } from "./app-view-state.ts";
import { normalizeAssistantIdentity } from "./assistant-identity.ts";
import { exportChatMarkdown } from "./chat/export.ts";
import type { ChatSideResult } from "./chat/side-result.ts";
import { pathForTab, tabFromPath, type Tab } from "./navigation.ts";
import type { SidebarContent } from "./sidebar-content.ts";
import { loadSettings, type UiSettings } from "./storage.ts";
import type { AgentsListResult, AttentionItem, ChatModelOverride, ModelCatalogEntry, SessionsListResult } from "./types.ts";
import { type ChatAttachment, type ChatQueueItem } from "./ui-types.ts";
import { generateUUID } from "./uuid.ts";
import { buildNavigationUrl } from "./app-navigation.ts";
import { SESSION_EXPIRED_EVENT, apiClient, isSessionExpiryInProgress } from "../../api/index.ts";
import type { MessageProjection, RunPhase } from "../../../../packages/agent-core/src/message-projection.ts";

declare global { interface Window { __SLIDE_CONTROL_UI_BASE_PATH__?: string; } }

const bootAssistantIdentity = normalizeAssistantIdentity({});
const URL_TAB_WHITELIST = new Set(["dashboard", "instances-db", "instance-detail", "alerts", "reports", "events", "llm-config", "health-center", "feedback", "servers", "server-detail", "network-devices", "network-device-detail", "more-monitors", "more-monitor-detail"]);
const DETAIL_TABS = new Set(["instance-detail", "server-detail", "network-device-detail", "more-monitor-detail"]);
const LOGOUT_STORAGE_KEYS = ['token', 'refreshToken', 'permissions', 'user', 'slide.control.session_token.v1', 'event_rca_result', 'sql-console-tabs', 'slide-refresh-uncertain'] as const;

function resolveOnboardingMode(): boolean {
  const raw = window.location.search ? new URLSearchParams(window.location.search).get("onboarding") : null;
  return Boolean(raw && ["1", "true", "yes", "on"].includes(raw.trim().toLowerCase()));
}

@customElement("slide-app")
export class SlideApp extends LitElement {
  private i18nController = new I18nController(this);
  private unsubscribeBranding?: () => void;
  private eventLogBuffer: EventLogEntry[] = [];
  private sidebarCloseTimer: number | null = null;

  clientInstanceId = generateUUID();
  connectGeneration = 0;
  client: DirectGatewayClient | null = null;
  userPermissions: Set<string> | null = null;
  basePath = "";
  chatDraftRevision = 0;
  onSlashAction?: (action: string) => void;

  @state() settings: UiSettings = loadSettings();
  @state() password = "";
  @state() loginShowGatewayPassword = false;
  @state() tab: Tab = "chat";
  @state() onboarding = resolveOnboardingMode();
  @state() connected = false;
  @state() hello: Record<string, unknown> | null = null;
  @state() permissionsLoading = false;
  @state() permissionsError: string | null = null;
  @state() lastError: string | null = null;
  @state() connectionError: string | null = null;
  @state() chatRecoveryNotice: string | null = null;
  @state() lastErrorCode: string | null = null;
  @state() eventLog: EventLogEntry[] = [];
  @state() assistantName = bootAssistantIdentity.name;
  @state() assistantAvatar = bootAssistantIdentity.avatar;
  @state() assistantAgentId = bootAssistantIdentity.agentId ?? null;
  @state() localMediaPreviewRoots: string[] = [];
  @state() embedSandboxMode: "strict" | "scripts" | "trusted" = "scripts";
  @state() allowExternalEmbedUrls = false;
  @state() serverVersion: string | null = null;
  @state() sessionKey = this.settings.sessionKey;
  @state() chatLoading = false;
  @state() chatNewMessagesBelow = false;
  @state() chatSending = false;
  @state() chatMessage = "";
  @state() chatReceiptNotice: string | null = null;
  @state() chatMessages: unknown[] = [];
  @state() chatStream: string | null = null;
  @state() chatStreamStartedAt: number | null = null;
  @state() chatRunId: string | null = null;
  @state() chatRuntimePhase: RunPhase | null = null;
  @state() chatCancelRequested = false;
  @state() chatMessageProjection: MessageProjection | null = null;
  @state() refreshSessionsAfterChat: Set<string> = new Set();
  @state() chatSideResult: ChatSideResult | null = null;
  @state() chatAvatarUrl: string | null = null;
  @state() chatThinkingLevel: string | null = null;
  @state() chatSessionTitle: string | null = null;
  @state() chatLinkedInvestigationId: string | null = null;
  @state() chatLinkedInvestigationSource: "alert" | "manual" | null = null;
  @state() chatSessionPaneCollapsed = false;
  @state() chatModelOverrides: Record<string, ChatModelOverride | null> = {};
  @state() chatModelsLoading = false;
  @state() chatModelCatalog: ModelCatalogEntry[] = [];
  @state() chatQueue: ChatQueueItem[] = [];
  @state() chatAttachments: ChatAttachment[] = [];
  @state() chatManualRefreshInFlight = false;
  @state() navDrawerOpen = false;
  @state() sidebarOpen = false;
  @state() sidebarContent: SidebarContent | null = null;
  @state() sidebarError: string | null = null;
  @state() splitRatio = this.settings.splitRatio;
  @state() applySessionKey = this.settings.lastActiveSessionKey;
  @state() agentsLoading = false;
  @state() agentsList: AgentsListResult | null = null;
  @state() agentsError: string | null = null;
  @state() agentsSelectedId: string | null = null;
  @state() sessionsLoading = false;
  @state() sessionsResult: SessionsListResult | null = null;
  @state() sessionsError: string | null = null;
  @state() sessionsFilterActive = "";
  @state() sessionsFilterLimit = "120";
  @state() sessionsIncludeGlobal = true;
  @state() sessionsIncludeUnknown = false;
  @state() sessionsHideCron = true;
  @state() sessionsShowArchived = false;
  @state() sessionsShowInvestigations = false;
  @state() attentionItems: AttentionItem[] = [];
  @state() overviewLogLines: string[] = [];
  @state() overviewLogCursor = 0;

  constructor() {
    super();
    if (isSupportedLocale(this.settings.locale)) void i18n.setLocale(this.settings.locale);
  }

  createRenderRoot() { return this; }

  private syncDetailIdsFromParams(tab: string | null, params: URLSearchParams) {
    const id = params.get("id"), networkId = params.get("networkDeviceId") ?? (tab === "network-device-detail" ? id : null);
    if (tab === "server-detail") (this as any).serverId = id ? Number(id) : undefined;
    if (tab === "network-device-detail") (this as any).networkDeviceId = networkId ? Number(networkId) : undefined;
  }

  readonly popStateHandler = () => {
    const params = new URLSearchParams(window.location.search);
    this.syncDetailIdsFromParams(tabFromPath(location.pathname, this.basePath) ?? params.get("tab"), params);
    onPopStateInternal(this as unknown as Parameters<typeof onPopStateInternal>[0]);
  };
  private readonly sessionExpiredHandler = () => { this.logout(); this.lastError = '登录已超时，请重新登录。'; };
  private readonly permissionsLoadedHandler = (e: Event) => {
    clearChatViewCaches();
    this.userPermissions = new Set((e as CustomEvent).detail.permissions);
    this.permissionsError = null;
    this.requestUpdate();
  };
  private readonly settingsChangeHandler = (event: Event) => {
    const detail = (event as CustomEvent).detail;
    if (detail && typeof detail === 'object') this.applySettings({ ...this.settings, ...detail });
  };
  private readonly llmConfigsUpdatedHandler = () => {
    if (this.connected) void refreshChatModelsInternal(this as unknown as Parameters<typeof refreshChatModelsInternal>[0]);
  };
  private readonly llmStorageSyncHandler = (event: StorageEvent) => {
    if (event.key === "slide:llm-configs-updated" && this.connected) {
      void refreshChatModelsInternal(this as unknown as Parameters<typeof refreshChatModelsInternal>[0]);
    }
  };
  private readonly navigateHandler = (e: Event) => {
    const connectionGeneration = this.connectGeneration;
    const { tab, id, session, serverId, networkDeviceId, monitorId, returnTo, investigationId, editResourceId, alertId, reportId, clearConvertedSessionId } = (e as CustomEvent).detail;
    if (!tab) return;
    if (typeof clearConvertedSessionId === "string" && clearConvertedSessionId.trim()) {
      const convertedKey = clearConvertedSessionId.trim();
      const shouldClearActive = this.sessionKey.trim() === convertedKey;
      if (shouldClearActive) activateChatSession(this, "");
      if (this.settings.sessionKey === convertedKey || this.settings.lastActiveSessionKey === convertedKey || shouldClearActive) {
        this.applySettings({
          ...this.settings,
          ...(this.settings.sessionKey === convertedKey || shouldClearActive ? { sessionKey: "" } : {}),
          ...(this.settings.lastActiveSessionKey === convertedKey ? { lastActiveSessionKey: "" } : {}),
        });
      }
      if (this.connected) void loadSessions(this as unknown as SessionsState, { activeMinutes: 0 });
    }
    const effectiveServerId = serverId ?? (tab === "server-detail" ? id : undefined);
    const effectiveNetworkDeviceId = networkDeviceId ?? (tab === "network-device-detail" ? id : undefined);
    if (tab === "chat" && session) switchChatSession(this as unknown as AppViewState, session);
    this.setTab(tab as Tab, true);
    (this as any).serverId = tab === "server-detail" && effectiveServerId != null ? Number(effectiveServerId) : undefined;
    (this as any).networkDeviceId = tab === "network-device-detail" && effectiveNetworkDeviceId != null ? Number(effectiveNetworkDeviceId) : undefined;
    if (tab === "chat" && (window as any).__pendingChatMessage) {
      Promise.resolve().then(async () => {
        if (!this.isConnected || this.connectGeneration !== connectionGeneration) return;
        await handleSendChatInternal(this as any, "/new");
        if (!this.isConnected || this.connectGeneration !== connectionGeneration) return;
        const msg = (window as any).__pendingChatMessage;
        delete (window as any).__pendingChatMessage;
        if (msg) await handleSendChatInternal(this as any, msg.text);
      });
    }
    const url = buildNavigationUrl(window.location.href, tab as Tab, { id, session, serverId: effectiveServerId, networkDeviceId: effectiveNetworkDeviceId, monitorId, returnTo, investigationId, editResourceId, alertId, reportId });
    window.history.replaceState({}, "", url);
    window.dispatchEvent(new CustomEvent('slide-url-sync'));
  };

  connectedCallback() {
    super.connectedCallback();
    this.unsubscribeBranding = subscribeBranding(() => this.requestUpdate());
    void refreshBrandingCache();
    window.addEventListener("slide-navigate", this.navigateHandler);
    window.addEventListener("slide-permissions-loaded", this.permissionsLoadedHandler);
    window.addEventListener("slide-settings-change", this.settingsChangeHandler);
    window.addEventListener("slide-llm-configs-updated", this.llmConfigsUpdatedHandler);
    window.addEventListener("storage", this.llmStorageSyncHandler);
    window.addEventListener(SESSION_EXPIRED_EVENT, this.sessionExpiredHandler);
    if (isSessionExpiryInProgress()) this.lastError = '登录已超时，请重新登录。';
    try { if (!apiClient.getToken()) localStorage.removeItem('slide.control.session_token.v1'); } catch { /* ignore */ }
    this.onSlashAction = (action: string) => {
      if (action === "toggle-focus") this.applySettings({ ...this.settings, chatFocusMode: !this.settings.chatFocusMode });
      else if (action === "export") exportChatMarkdown(this.chatMessages, this.assistantName);
      else if (action.startsWith("switch-session:")) switchChatSession(this as unknown as AppViewState, action.slice("switch-session:".length));
    };
    handleConnected(this as unknown as Parameters<typeof handleConnected>[0]);
    if (this.hasUpdated) handleFirstUpdated(this as unknown as Parameters<typeof handleFirstUpdated>[0]);
    try { this.userPermissions = readCachedPermissions(); } catch { /* ignore corrupt data */ }
  }

  protected firstUpdated() {
    handleFirstUpdated(this as unknown as Parameters<typeof handleFirstUpdated>[0]);
    const urlParams = new URLSearchParams(window.location.search), tabParam = urlParams.get("tab");
    if (tabParam && URL_TAB_WHITELIST.has(tabParam)) {
      this.syncDetailIdsFromParams(tabParam, urlParams);
      if (DETAIL_TABS.has(tabParam)) {
        const url = new URL(location.href); url.pathname = pathForTab(tabParam as Tab, this.basePath);
        if (url.href !== location.href) history.replaceState(history.state, "", url);
        onPopStateInternal(this as unknown as Parameters<typeof onPopStateInternal>[0]);
      } else this.setTab(tabParam as Tab, true);
    }
  }

  disconnectedCallback() {
    this.unsubscribeBranding?.(); this.unsubscribeBranding = undefined;
    window.removeEventListener("slide-navigate", this.navigateHandler);
    window.removeEventListener("slide-permissions-loaded", this.permissionsLoadedHandler);
    window.removeEventListener("slide-settings-change", this.settingsChangeHandler);
    window.removeEventListener("slide-llm-configs-updated", this.llmConfigsUpdatedHandler);
    window.removeEventListener("storage", this.llmStorageSyncHandler);
    window.removeEventListener(SESSION_EXPIRED_EVENT, this.sessionExpiredHandler);
    handleDisconnected(this as unknown as Parameters<typeof handleDisconnected>[0]);
    super.disconnectedCallback();
  }

  connect() { initChatClient(this as unknown as Record<string, unknown>); }

  logout() {
    resetBrandingCache(); clearChatViewCaches();
    this.client?.disconnect(); this.client = null;
    clearExpiredChatState(this as unknown as Record<string, unknown>);
    this.hello = null; this.permissionsError = null; this.userPermissions = null;
    for (const key of LOGOUT_STORAGE_KEYS) localStorage.removeItem(key);
    sessionStorage.removeItem('slide-refresh-uncertain');
  }

  handleChatScroll(event: Event) { handleChatScrollInternal(this as unknown as Parameters<typeof handleChatScrollInternal>[0], event); }
  resetChatProjection() { resetChatProjectionInternal(this as unknown as Record<string, unknown>); }
  resetChatScroll() { resetChatScrollInternal(this as unknown as Parameters<typeof resetChatScrollInternal>[0]); }
  scrollToBottom(opts?: { smooth?: boolean }) {
    resetChatScrollInternal(this as unknown as Parameters<typeof resetChatScrollInternal>[0]);
    scheduleChatScrollInternal(this as unknown as Parameters<typeof scheduleChatScrollInternal>[0], true, Boolean(opts?.smooth));
  }
  applySettings(next: UiSettings) { applySettingsInternal(this as unknown as Parameters<typeof applySettingsInternal>[0], next); }
  setBorderRadius(value: number) { this.applySettings({ ...this.settings, borderRadius: value }); this.requestUpdate(); }
  async loadOverview() { await loadOverviewInternal(this as unknown as Parameters<typeof loadOverviewInternal>[0]); }
  async handleAbortChat() { await handleAbortChatInternal(this as unknown as Parameters<typeof handleAbortChatInternal>[0]); }
  removeQueuedMessage(id: string) { removeQueuedMessageInternal(this as unknown as Parameters<typeof removeQueuedMessageInternal>[0], id); }
  async handleSendChat(messageOverride?: string, opts?: Parameters<typeof handleSendChatInternal>[2]) { return await handleSendChatInternal(this as unknown as Parameters<typeof handleSendChatInternal>[0], messageOverride, opts); }
  setPassword(next: string) { this.password = next; }

  setTab(next: Tab, preserveContext = false) {
    if (next === "investigations" && !preserveContext) {
      this.navDrawerOpen = false;
      const url = new URL(pathForTab(next, this.basePath), window.location.href);
      if (url.href !== window.location.href) window.history.pushState({}, "", url);
      window.dispatchEvent(new PopStateEvent("popstate"));
      return;
    }
    setTabInternal(this as unknown as Parameters<typeof setTabInternal>[0], next);
    this.navDrawerOpen = false;
    if (preserveContext) return;
    window.dispatchEvent(new CustomEvent("slide-nav-reset", { detail: { tab: next } }));
    const url = new URL(window.location.href);
    const preserveId = url.searchParams.get("id");
    const preserveNetworkId = url.searchParams.get("networkDeviceId") ?? (next === "network-device-detail" ? preserveId : null);
    const preserveMonitorId = url.searchParams.get("monitorId"), preserveReturnTo = url.searchParams.get("returnTo");
    url.search = ""; url.searchParams.set("tab", next);
    if (preserveId && (next === "instance-detail" || next === "chat" || next === "server-detail")) url.searchParams.set("id", preserveId);
    if (preserveNetworkId && next === "network-device-detail") { url.searchParams.set("networkDeviceId", preserveNetworkId); url.searchParams.delete("id"); }
    if (next === "more-monitor-detail") {
      if (preserveMonitorId) url.searchParams.set("monitorId", preserveMonitorId);
      if (preserveReturnTo) url.searchParams.set("returnTo", preserveReturnTo);
    }
    window.history.replaceState({}, "", url);
  }

  handleOpenSidebar(content: SidebarContent) {
    if (this.sidebarCloseTimer != null) { window.clearTimeout(this.sidebarCloseTimer); this.sidebarCloseTimer = null; }
    this.sidebarContent = content; this.sidebarError = null; this.sidebarOpen = true;
  }

  handleCloseSidebar() {
    this.sidebarOpen = false;
    if (this.sidebarCloseTimer != null) window.clearTimeout(this.sidebarCloseTimer);
    this.sidebarCloseTimer = window.setTimeout(() => {
      if (this.sidebarOpen) return;
      this.sidebarContent = null; this.sidebarError = null; this.sidebarCloseTimer = null;
    }, 200);
  }

  handleSplitRatioChange(ratio: number) {
    const newRatio = Math.max(0.4, Math.min(0.7, ratio));
    this.splitRatio = newRatio;
    this.applySettings({ ...this.settings, splitRatio: newRatio });
  }

  protected override updated(changed: PropertyValues) { handleUpdated(this as unknown as Parameters<typeof handleUpdated>[0], changed); }
  render() { return renderApp(this as unknown as AppViewState); }
}
