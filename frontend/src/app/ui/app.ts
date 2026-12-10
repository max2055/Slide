import { refreshBrandingCache, resetBrandingCache, subscribeBranding } from "../src/branding.js";
import { clearChatViewCaches } from "./views/chat.ts";
import { LitElement, type PropertyValues } from "lit";
import { customElement, state } from "lit/decorators.js";
import { i18n, I18nController, isSupportedLocale } from "../i18n/index.ts";
import {
  handleAbortChat as handleAbortChatInternal,
  handleSendChat as handleSendChatInternal,
  removeQueuedMessage as removeQueuedMessageInternal,
} from "./app-chat.ts";
import { DEFAULT_CRON_FORM } from "./app-defaults.ts";
import type { EventLogEntry } from "./app-events.ts";
import { clearExpiredChatState, initChatClient } from "./direct-gateway.ts";
import {
  handleConnected,
  handleDisconnected,
  handleFirstUpdated,
  handleUpdated,
} from "./app-lifecycle.ts";
import { readCachedPermissions } from "./permissions.ts";
import { renderApp } from "./app-render.ts";
import { MobileNavigationController } from "./mobile-navigation.ts";
import { switchChatSession } from "./app-render.helpers.ts";
import {
  exportLogs as exportLogsInternal,
  handleChatScroll as handleChatScrollInternal,
  handleLogsScroll as handleLogsScrollInternal,
  resetChatScroll as resetChatScrollInternal,
  scheduleChatScroll as scheduleChatScrollInternal,
} from "./app-scroll.ts";
import {
  applySettings as applySettingsInternal,
  loadOverview as loadOverviewInternal,
  setTab as setTabInternal,
  setTheme as setThemeInternal,
  setThemeMode as setThemeModeInternal,
  onPopState as onPopStateInternal,
} from "./app-settings.ts";
import {
  resetToolStream as resetToolStreamInternal,
  type ToolStreamEntry,
  type CompactionStatus,
  type FallbackStatus,
} from "./app-tool-stream.ts";
import type { AppViewState } from "./app-view-state.ts";
import { normalizeAssistantIdentity } from "./assistant-identity.ts";
import { exportChatMarkdown } from "./chat/export.ts";
import type { ChatSideResult } from "./chat/side-result.ts";
import type { DirectGatewayClient } from "./direct-gateway.ts";
import type { ExecApprovalRequest } from "./controllers/exec-approval.ts";
import { pathForTab, tabFromPath, type Tab } from "./navigation.ts";
import type { SidebarContent } from "./sidebar-content.ts";
import { loadSettings, type UiSettings } from "./storage.ts";
import { VALID_THEME_NAMES, type ResolvedTheme, type ThemeMode, type ThemeName } from "./theme.ts";
import type {
  AgentsListResult,
  AgentsFilesListResult,
  AgentIdentityResult,
  ConfigSnapshot,
  ConfigUiHints,
  ChatModelOverride,
  CronJob,
  CronRunLogEntry,
  CronStatus,
  HealthSummary,
  ModelCatalogEntry,
  SessionCompactionCheckpoint,
  SessionsListResult,
  SkillStatusReport,
  ToolsCatalogResult,
  ToolsEffectiveResult,
} from "./types.ts";
import { type ChatAttachment, type ChatQueueItem, type CronFormState } from "./ui-types.ts";
import { generateUUID } from "./uuid.ts";
import { buildNavigationUrl } from "./app-navigation.ts";
import { SESSION_EXPIRED_EVENT, apiClient, isSessionExpiryInProgress } from "../../api/index.ts";
import { readMonitoringMode, type MonitoringMode } from "./controllers/monitoring-mode.js";

declare global {
  interface Window {
    __SLIDE_CONTROL_UI_BASE_PATH__?: string;
  }
}

const bootAssistantIdentity = normalizeAssistantIdentity({});

function resolveOnboardingMode(): boolean {
  if (!window.location.search) {
    return false;
  }
  const params = new URLSearchParams(window.location.search);
  const raw = params.get("onboarding");
  if (!raw) {
    return false;
  }
  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

@customElement("slide-app")
export class SlideApp extends LitElement {
  private i18nController = new I18nController(this);
  clientInstanceId = generateUUID();
  connectGeneration = 0;
  @state() settings: UiSettings = loadSettings();
  constructor() {
    super();
    if (isSupportedLocale(this.settings.locale)) {
      void i18n.setLocale(this.settings.locale);
    }
  }
  client: DirectGatewayClient | null = null;
  @state() password = "";
  @state() loginShowGatewayPassword = false;
  userPermissions: Set<string> | null = null;
  @state() monitoringMode: MonitoringMode = 'checking';
  private monitoringModeRequest?: { session: number };
  loadMonitoringMode = async () => {
    if (!this.isConnected || !apiClient.getToken()) return;
    const session = apiClient.getSessionContext();
    if (this.monitoringModeRequest?.session === session && this.monitoringMode !== 'unavailable') return;
    const request = { session };
    this.monitoringModeRequest = request;
    this.monitoringMode = 'checking';
    const mode = await readMonitoringMode().catch(() => 'unavailable' as const);
    if (this.monitoringModeRequest === request && session === apiClient.getSessionContext() && this.isConnected) {
      this.monitoringMode = mode;
    }
  };
  @state() tab: Tab = "chat";
  basePath = "";
  @state() onboarding = resolveOnboardingMode();
  // Start disconnected - let gateway connection determine state
  @state() connected = false;
  @state() theme: ThemeName = this.settings.theme ?? "claw";
  @state() themeMode: ThemeMode = this.settings.themeMode ?? "system";
  @state() themeResolved: ResolvedTheme = "dark";
  @state() themeOrder: ThemeName[] = this.buildThemeOrder(this.theme);
  @state() hello: Record<string, unknown> | null = null;
  @state() permissionsLoading = false;
  @state() permissionsError: string | null = null;
  @state() lastError: string | null = null;
  @state() connectionError: string | null = null;
  @state() chatRecoveryNotice: string | null = null;
  @state() lastErrorCode: string | null = null;
  @state() eventLog: EventLogEntry[] = [];
  private eventLogBuffer: EventLogEntry[] = [];
  private toolStreamSyncTimer: number | null = null;
  private sidebarCloseTimer: number | null = null;
  private globalKeydownHandler: ((e: KeyboardEvent) => void) | null = null;
  readonly popStateHandler = () => {
    const params = new URLSearchParams(window.location.search);
    const tab = tabFromPath(location.pathname, this.basePath) ?? params.get("tab");
    const id = params.get("id");
    const networkId = params.get("networkDeviceId") ?? (tab === "network-device-detail" ? id : null);
    if (tab === "server-detail") (this as any).serverId = id ? Number(id) : undefined;
    if (tab === "network-device-detail") (this as any).networkDeviceId = networkId ? Number(networkId) : undefined;
    onPopStateInternal(this as unknown as Parameters<typeof onPopStateInternal>[0]);
  };
  private readonly sessionExpiredHandler = () => {
    this.logout();
    this.lastError = '登录已超时，请重新登录。';
  };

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
  chatDraftRevision = 0;
  @state() chatReceiptNotice: string | null = null;
  @state() chatMessages: unknown[] = [];
  @state() chatToolMessages: unknown[] = [];
  toolStreamById = new Map<string, ToolStreamEntry>();
  toolStreamOrder: string[] = [];
  @state() chatStreamSegments: Array<{ text: string; ts: number }> = [];
  @state() chatStream: string | null = null;
  @state() chatStreamStartedAt: number | null = null;
  @state() chatRunId: string | null = null;
  @state() chatRuntimePhase: import('../../../../packages/agent-core/src/message-projection.ts').RunPhase | null = null;
  @state() chatCancelRequested = false;
  @state() chatMessageProjection: import('../../../../packages/agent-core/src/message-projection.ts').MessageProjection | null = null;
  @state() chatThinkingText: string = "";
  @state() chatThinkingComplete: boolean = false;
  @state() refreshSessionsAfterChat: Set<string> = new Set();
  @state() chatSideResult: ChatSideResult | null = null;
  @state() compactionStatus: CompactionStatus | null = null;
  @state() fallbackStatus: FallbackStatus | null = null;
  @state() chatAvatarUrl: string | null = null;
  @state() chatThinkingLevel: string | null = null;
  @state() chatModelOverrides: Record<string, ChatModelOverride | null> = {};
  @state() chatModelsLoading = false;
  @state() chatModelCatalog: ModelCatalogEntry[] = [];
  @state() chatQueue: ChatQueueItem[] = [];
  @state() chatAttachments: ChatAttachment[] = [];
  @state() chatManualRefreshInFlight = false;
  @state() navDrawerOpen = false;
  private mobileNavigation = new MobileNavigationController(this);

  onSlashAction?: (action: string) => void;

  // Sidebar state for tool output viewing
  @state() sidebarOpen = false;
  @state() sidebarContent: SidebarContent | null = null;
  @state() sidebarError: string | null = null;
  @state() splitRatio = this.settings.splitRatio;

  @state() execApprovalsLoading = false;
  @state() execApprovalsSaving = false;
  @state() execApprovalsDirty = false;
  @state() execApprovalsSnapshot: Record<string, unknown> | null = null;
  @state() execApprovalsForm: Record<string, unknown> | null = null;
  @state() execApprovalsSelectedAgent: string | null = null;
  @state() execApprovalsTarget: "gateway" | "node" = "gateway";
  @state() execApprovalsTargetNodeId: string | null = null;
  @state() execApprovalQueue: ExecApprovalRequest[] = [];
  @state() execApprovalBusy = false;
  @state() execApprovalError: string | null = null;
  @state() pendingGatewayUrl: string | null = null;

  @state() configLoading = false;
  @state() configRaw = "{\n}\n";
  @state() configRawOriginal = "";
  @state() configValid: boolean | null = null;
  @state() configIssues: unknown[] = [];
  @state() configSaving = false;
  @state() configApplying = false;
  @state() updateRunning = false;
  @state() applySessionKey = this.settings.lastActiveSessionKey;
  @state() configSnapshot: ConfigSnapshot | null = null;
  @state() configSchema: unknown = null;
  @state() configSchemaVersion: string | null = null;
  @state() configSchemaLoading = false;
  @state() configUiHints: ConfigUiHints = {};
  @state() configForm: Record<string, unknown> | null = null;
  @state() configFormOriginal: Record<string, unknown> | null = null;
  @state() configFormDirty = false;
  @state() configFormMode: "form" | "raw" = "form";
  @state() configSearchQuery = "";
  @state() configActiveSection: string | null = null;
  @state() configActiveSubsection: string | null = null;
  @state() communicationsFormMode: "form" | "raw" = "form";
  @state() communicationsSearchQuery = "";
  @state() communicationsActiveSection: string | null = null;
  @state() communicationsActiveSubsection: string | null = null;
  @state() appearanceFormMode: "form" | "raw" = "form";
  @state() appearanceSearchQuery = "";
  @state() appearanceActiveSection: string | null = null;
  @state() appearanceActiveSubsection: string | null = null;
  @state() automationFormMode: "form" | "raw" = "form";
  @state() automationSearchQuery = "";
  @state() automationActiveSection: string | null = null;
  @state() automationActiveSubsection: string | null = null;
  @state() infrastructureFormMode: "form" | "raw" = "form";
  @state() infrastructureSearchQuery = "";
  @state() infrastructureActiveSection: string | null = null;
  @state() infrastructureActiveSubsection: string | null = null;
  @state() aiAgentsFormMode: "form" | "raw" = "form";
  @state() aiAgentsSearchQuery = "";
  @state() aiAgentsActiveSection: string | null = null;
  @state() aiAgentsActiveSubsection: string | null = null;

  @state() agentsLoading = false;
  @state() agentsList: AgentsListResult | null = null;
  @state() agentsError: string | null = null;
  @state() agentsSelectedId: string | null = null;
  @state() toolsCatalogLoading = false;
  @state() toolsCatalogError: string | null = null;
  @state() toolsCatalogResult: ToolsCatalogResult | null = null;
  @state() toolsEffectiveLoading = false;
  @state() toolsEffectiveLoadingKey: string | null = null;
  @state() toolsEffectiveResultKey: string | null = null;
  @state() toolsEffectiveError: string | null = null;
  @state() toolsEffectiveResult: ToolsEffectiveResult | null = null;
  @state() agentsPanel: "overview" | "files" | "tools" | "skills" | "cron" = "files";
  @state() agentFilesLoading = false;
  @state() agentFilesError: string | null = null;
  @state() agentFilesList: AgentsFilesListResult | null = null;
  @state() agentFileContents: Record<string, string> = {};
  @state() agentFileDrafts: Record<string, string> = {};
  @state() agentFileActive: string | null = null;
  @state() agentFileSaving = false;
  @state() agentIdentityLoading = false;
  @state() agentIdentityError: string | null = null;
  @state() agentIdentityById: Record<string, AgentIdentityResult> = {};
  @state() agentSkillsLoading = false;
  @state() agentSkillsError: string | null = null;
  @state() agentSkillsReport: SkillStatusReport | null = null;
  @state() agentSkillsAgentId: string | null = null;

  @state() sessionsLoading = false;
  @state() sessionsResult: SessionsListResult | null = null;
  @state() sessionsError: string | null = null;
  @state() sessionsFilterActive = "";
  @state() sessionsFilterLimit = "120";
  @state() sessionsIncludeGlobal = true;
  @state() sessionsIncludeUnknown = false;
  @state() sessionsHideCron = true;
  @state() sessionsSearchQuery = "";
  @state() sessionsSortColumn: "key" | "kind" | "updated" | "tokens" = "updated";
  @state() sessionsSortDir: "asc" | "desc" = "desc";
  @state() sessionsPage = 0;
  @state() sessionsPageSize = 25;
  @state() sessionsSelectedKeys: Set<string> = new Set();
  @state() sessionsExpandedCheckpointKey: string | null = null;
  @state() sessionsCheckpointItemsByKey: Record<string, SessionCompactionCheckpoint[]> = {};
  @state() sessionsCheckpointLoadingKey: string | null = null;
  @state() sessionsCheckpointBusyKey: string | null = null;
  @state() sessionsCheckpointErrorByKey: Record<string, string> = {};

  @state() usageLoading = false;
  @state() usageResult: import("./types.js").SessionsUsageResult | null = null;
  @state() usageCostSummary: import("./types.js").CostUsageSummary | null = null;
  @state() usageError: string | null = null;
  @state() usageStartDate = (() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  })();
  @state() usageEndDate = (() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  })();
  @state() usageSelectedSessions: string[] = [];
  @state() usageSelectedDays: string[] = [];
  @state() usageSelectedHours: number[] = [];
  @state() usageChartMode: "tokens" | "cost" = "tokens";
  @state() usageDailyChartMode: "total" | "by-type" = "by-type";
  @state() usageTimeSeriesMode: "cumulative" | "per-turn" = "per-turn";
  @state() usageTimeSeriesBreakdownMode: "total" | "by-type" = "by-type";
  @state() usageTimeSeries: import("./types.js").SessionUsageTimeSeries | null = null;
  @state() usageTimeSeriesLoading = false;
  @state() usageTimeSeriesCursorStart: number | null = null;
  @state() usageTimeSeriesCursorEnd: number | null = null;
  @state() usageSessionLogs: import("./views/usageTypes.js").SessionLogEntry[] | null = null;
  @state() usageSessionLogsLoading = false;
  @state() usageSessionLogsExpanded = false;
  // Applied query (used to filter the already-loaded sessions list client-side).
  @state() usageQuery = "";
  // Draft query text (updates immediately as the user types; applied via debounce or "Search").
  @state() usageQueryDraft = "";
  @state() usageSessionSort: "tokens" | "cost" | "recent" | "messages" | "errors" = "recent";
  @state() usageSessionSortDir: "desc" | "asc" = "desc";
  @state() usageRecentSessions: string[] = [];
  @state() usageTimeZone: "local" | "utc" = "local";
  @state() usageContextExpanded = false;
  @state() usageHeaderPinned = false;
  @state() usageSessionsTab: "all" | "recent" = "all";
  @state() usageVisibleColumns: string[] = [
    "channel",
    "agent",
    "provider",
    "model",
    "messages",
    "tools",
    "errors",
    "duration",
  ];
  @state() usageLogFilterRoles: import("./views/usageTypes.js").SessionLogRole[] = [];
  @state() usageLogFilterTools: string[] = [];
  @state() usageLogFilterHasTools = false;
  @state() usageLogFilterQuery = "";

  // Non-reactive (don’t trigger renders just for timer bookkeeping).
  usageQueryDebounceTimer: number | null = null;

  @state() cronLoading = false;
  @state() cronJobsLoadingMore = false;
  @state() cronJobs: CronJob[] = [];
  @state() cronJobsTotal = 0;
  @state() cronJobsHasMore = false;
  @state() cronJobsNextOffset: number | null = null;
  @state() cronJobsLimit = 50;
  @state() cronJobsQuery = "";
  @state() cronJobsEnabledFilter: import("./types.js").CronJobsEnabledFilter = "all";
  @state() cronJobsScheduleKindFilter: "all" | "at" | "every" | "cron" = "all";
  @state() cronJobsLastStatusFilter: "all" | "ok" | "error" | "skipped" = "all";
  @state() cronJobsSortBy: import("./types.js").CronJobsSortBy = "nextRunAtMs";
  @state() cronJobsSortDir: import("./types.js").CronSortDir = "asc";
  @state() cronStatus: CronStatus | null = null;
  @state() cronError: string | null = null;
  @state() cronForm: CronFormState = { ...DEFAULT_CRON_FORM };
  @state() cronFieldErrors: Partial<Record<string, string>> = {};
  @state() cronEditingJobId: string | null = null;
  @state() cronRunsJobId: string | null = null;
  @state() cronRunsLoadingMore = false;
  @state() cronRuns: CronRunLogEntry[] = [];
  @state() cronRunsTotal = 0;
  @state() cronRunsHasMore = false;
  @state() cronRunsNextOffset: number | null = null;
  @state() cronRunsLimit = 50;
  @state() cronRunsScope: import("./types.js").CronRunScope = "all";
  @state() cronRunsStatuses: import("./types.js").CronRunsStatusValue[] = [];
  @state() cronRunsDeliveryStatuses: import("./types.js").CronDeliveryStatus[] = [];
  @state() cronRunsStatusFilter: import("./types.js").CronRunsStatusFilter = "all";
  @state() cronRunsQuery = "";
  @state() cronRunsSortDir: import("./types.js").CronSortDir = "desc";
  @state() cronModelSuggestions: string[] = [];
  @state() cronBusy = false;

  @state() updateAvailable: import("./types.js").UpdateAvailable | null = null;

  // Overview dashboard state
  @state() attentionItems: import("./types.js").AttentionItem[] = [];
  @state() paletteOpen = false;
  @state() paletteQuery = "";
  @state() paletteActiveIndex = 0;
  @state() overviewShowGatewayPassword = false;
  @state() overviewLogLines: string[] = [];
  @state() overviewLogCursor = 0;

  @state() skillsLoading = false;
  @state() skillsReport: SkillStatusReport | null = null;
  @state() skillsError: string | null = null;
  @state() skillsFilter = "";
  @state() skillsStatusFilter: "all" | "ready" | "needs-setup" | "disabled" = "all";
  @state() skillEdits: Record<string, string> = {};
  @state() skillsBusyKey: string | null = null;
  @state() skillMessages: Record<string, unknown> = {};
  @state() skillsDetailKey: string | null = null;
  @state() clawhubSearchQuery = "";
  @state() clawhubSearchResults: unknown = null;
  @state() clawhubSearchLoading = false;
  @state() clawhubSearchError: string | null = null;
  @state() clawhubDetail: unknown = null;
  @state() clawhubDetailSlug: string | null = null;
  @state() clawhubDetailLoading = false;
  @state() clawhubDetailError: string | null = null;
  @state() clawhubInstallSlug: string | null = null;
  @state() clawhubInstallMessage: { kind: "success" | "error"; text: string } | null = null;

  @state() healthLoading = false;
  @state() healthResult: HealthSummary | null = null;
  @state() healthError: string | null = null;

  createRenderRoot() {
    return this;
  }

  private readonly navigateHandler = (e: Event) => {
    const connectionGeneration = this.connectGeneration;
    const { tab, id, session, serverId, networkDeviceId, investigationId, editResourceId, alertId, reportId } = (e as CustomEvent).detail;
    const effectiveServerId = serverId ?? (tab === "server-detail" ? id : undefined);
    const effectiveNetworkDeviceId = networkDeviceId ?? (tab === "network-device-detail" ? id : undefined);
    if (tab) {
      if (tab === "chat" && session) {
        switchChatSession(this as unknown as AppViewState, session);
      }
      this.setTab(tab as Tab, true);
      // Keep server and network-device context IDs independent.
      if (tab === "server-detail" && effectiveServerId != null) {
        (this as any).serverId = Number(effectiveServerId);
        (this as any).networkDeviceId = undefined;
      } else if (tab === "network-device-detail" && effectiveNetworkDeviceId != null) {
        (this as any).networkDeviceId = Number(effectiveNetworkDeviceId);
        (this as any).serverId = undefined;
      } else if (tab !== "server-detail" && tab !== "network-device-detail") {
        (this as any).serverId = undefined;
        (this as any).networkDeviceId = undefined;
      }
      // Handle pending chat message from diagnosis "继续分析"
      const pendingMsg = (window as any).__pendingChatMessage;
      if (tab === "chat" && pendingMsg) {
        // First create new session via /new, then send the diagnosis context
        // Don't delete pendingMsg yet — dispatchSlashCommand checks it for key prefix
        Promise.resolve().then(async () => {
          if (!this.isConnected || this.connectGeneration !== connectionGeneration) return;
          await handleSendChatInternal(this as any, "/new");
          if (!this.isConnected || this.connectGeneration !== connectionGeneration) return;
          // Now safe to delete — /new has consumed the flag
          const msg = (window as any).__pendingChatMessage;
          delete (window as any).__pendingChatMessage;
          if (msg) await handleSendChatInternal(this as any, msg.text);
        });
      }
      // Update URL
      const url = buildNavigationUrl(window.location.href, tab as Tab, {
        id,
        session,
        serverId: effectiveServerId,
        networkDeviceId: effectiveNetworkDeviceId,
        investigationId,
        editResourceId,
        alertId,
        reportId,
      });
      // setTab already created this history entry; enrich it with view context.
      window.history.replaceState({}, "", url);
    }
  };

  private readonly permissionsLoadedHandler = (e: Event) => {
    clearChatViewCaches();
    this.userPermissions = new Set((e as CustomEvent).detail.permissions);
    this.permissionsError = null;
    void this.loadMonitoringMode();
    this.requestUpdate();
  };

  private readonly settingsChangeHandler = (event: Event) => {
    const e = event as CustomEvent;
    if (e.detail && typeof e.detail === 'object') {
      applySettingsInternal(this as unknown as Parameters<typeof applySettingsInternal>[0], {
        ...this.settings,
        ...e.detail,
      });
    }
  };

  private unsubscribeBranding?: () => void;

  connectedCallback() {
    super.connectedCallback();
    this.unsubscribeBranding = subscribeBranding(() => this.requestUpdate());
    void refreshBrandingCache();
    window.addEventListener("slide-navigate", this.navigateHandler);
    window.addEventListener("slide-permissions-loaded", this.permissionsLoadedHandler);
    window.addEventListener("slide-settings-change", this.settingsChangeHandler);
    window.addEventListener(SESSION_EXPIRED_EVENT, this.sessionExpiredHandler);
    if (isSessionExpiryInProgress()) this.lastError = '登录已超时，请重新登录。';

    // DirectAdapter authenticates with the persisted JWT. The legacy control
    // session token is no longer issued and must not block refresh recovery.
    let hasJwt = false;
    try { hasJwt = Boolean(apiClient.getToken()); } catch { /* Storage can be denied at startup. */ }
    if (!hasJwt) {
      try { localStorage.removeItem('slide.control.session_token.v1'); } catch { /* Storage can be denied at startup. */ }
    }
    if (hasJwt) void this.loadMonitoringMode();

    this.onSlashAction = (action: string) => {
      switch (action) {
        case "toggle-focus":
          this.applySettings({
            ...this.settings,
            chatFocusMode: !this.settings.chatFocusMode,
          });
          break;
        case "export":
          exportChatMarkdown(this.chatMessages, this.assistantName);
          break;
        default:
          if (action.startsWith("switch-session:")) {
            const newKey = action.slice("switch-session:".length);
            switchChatSession(this as unknown as AppViewState, newKey);
          }
          break;
      }
    };
    document.addEventListener("keydown", this.globalKeydownHandler);
    handleConnected(this as unknown as Parameters<typeof handleConnected>[0]);
    if (this.hasUpdated) handleFirstUpdated(this as unknown as Parameters<typeof handleFirstUpdated>[0]);

    // Initialize permissions from localStorage cache (AUTH-05)
    try {
      this.userPermissions = readCachedPermissions();
    } catch { /* ignore corrupt data */ }
  }

  protected firstUpdated() {
    handleFirstUpdated(this as unknown as Parameters<typeof handleFirstUpdated>[0]);

    // Check URL params for tab navigation
    const urlParams = new URLSearchParams(window.location.search);
    const tabParam = urlParams.get("tab");
    if (tabParam && ["dashboard", "instances-db", "instance-detail", "alerts", "reports", "metric-registry", "events", "llm-config", "health-center", "feedback", "servers", "server-detail", "network-devices", "network-device-detail"].includes(tabParam)) {
      const initialId = urlParams.get("id");
      const initialNetworkId = urlParams.get("networkDeviceId") ?? (tabParam === "network-device-detail" ? initialId : null);
      if (tabParam === "server-detail" && initialId) (this as any).serverId = Number(initialId);
      if (tabParam === "network-device-detail" && initialNetworkId) (this as any).networkDeviceId = Number(initialNetworkId);
      if (tabParam === "instance-detail" || tabParam === "server-detail" || tabParam === "network-device-detail") {
        const url = new URL(location.href);
        url.pathname = pathForTab(tabParam, this.basePath);
        if (url.href !== location.href) history.replaceState(history.state, "", url);
        onPopStateInternal(this as unknown as Parameters<typeof onPopStateInternal>[0]);
      } else this.setTab(tabParam as Tab, true);
    }
  }

  disconnectedCallback() {
    this.monitoringModeRequest = undefined;
    this.unsubscribeBranding?.();
    this.unsubscribeBranding = undefined;
    window.removeEventListener("slide-navigate", this.navigateHandler);
    window.removeEventListener("slide-permissions-loaded", this.permissionsLoadedHandler);
    window.removeEventListener("slide-settings-change", this.settingsChangeHandler);
    document.removeEventListener("keydown", this.globalKeydownHandler);
    window.removeEventListener(SESSION_EXPIRED_EVENT, this.sessionExpiredHandler);
    handleDisconnected(this as unknown as Parameters<typeof handleDisconnected>[0]);
    super.disconnectedCallback();
  }

  connect() {
    initChatClient(this as unknown as Record<string, unknown>);
  }

  logout() {
    resetBrandingCache();
    clearChatViewCaches();
    if (this.client) {
      this.client.disconnect();
      this.client = null;
    }
    clearExpiredChatState(this as unknown as Record<string, unknown>);
    this.hello = null;
    this.permissionsError = null;
    this.userPermissions = null;
    this.monitoringMode = 'checking';
    this.monitoringModeRequest = undefined;
    localStorage.removeItem('token');
    localStorage.removeItem('refreshToken');
    localStorage.removeItem('permissions');
    localStorage.removeItem('user');
    localStorage.removeItem('slide.control.session_token.v1');
  }

  handleChatScroll(event: Event) {
    handleChatScrollInternal(
      this as unknown as Parameters<typeof handleChatScrollInternal>[0],
      event,
    );
  }

  resetToolStream() {
    resetToolStreamInternal(this as unknown as Parameters<typeof resetToolStreamInternal>[0]);
  }

  resetChatScroll() {
    resetChatScrollInternal(this as unknown as Parameters<typeof resetChatScrollInternal>[0]);
  }

  scrollToBottom(opts?: { smooth?: boolean }) {
    resetChatScrollInternal(this as unknown as Parameters<typeof resetChatScrollInternal>[0]);
    scheduleChatScrollInternal(
      this as unknown as Parameters<typeof scheduleChatScrollInternal>[0],
      true,
      Boolean(opts?.smooth),
    );
  }

  applySettings(next: UiSettings) {
    applySettingsInternal(this as unknown as Parameters<typeof applySettingsInternal>[0], next);
  }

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
    // Clear URL search params when switching tabs via sidebar
    // Preserve the context identifier for detail tabs (page refresh support).
    const url = new URL(window.location.href);
    const preserveId = url.searchParams.get("id");
    const preserveNetworkId = url.searchParams.get("networkDeviceId") ?? (next === "network-device-detail" ? preserveId : null);
    url.search = "";
    url.searchParams.set("tab", next);
    if (preserveId && (next === "instance-detail" || next === "chat" || next === "server-detail")) {
      url.searchParams.set("id", preserveId);
    }
    if (preserveNetworkId && next === "network-device-detail") {
      url.searchParams.set("networkDeviceId", preserveNetworkId);
      url.searchParams.delete("id");
    }
    window.history.replaceState({}, "", url);
  }

  setTheme(next: ThemeName, context?: Parameters<typeof setThemeInternal>[2]) {
    setThemeInternal(this as unknown as Parameters<typeof setThemeInternal>[0], next, context);
    this.themeOrder = this.buildThemeOrder(next);
  }

  setThemeMode(next: ThemeMode, context?: Parameters<typeof setThemeModeInternal>[2]) {
    setThemeModeInternal(
      this as unknown as Parameters<typeof setThemeModeInternal>[0],
      next,
      context,
    );
  }

  setBorderRadius(value: number) {
    applySettingsInternal(this as unknown as Parameters<typeof applySettingsInternal>[0], {
      ...this.settings,
      borderRadius: value,
    });
    this.requestUpdate();
  }

  buildThemeOrder(active: ThemeName): ThemeName[] {
    const all = [...VALID_THEME_NAMES];
    const rest = all.filter((id) => id !== active);
    return [active, ...rest];
  }

  async loadOverview() {
    await loadOverviewInternal(this as unknown as Parameters<typeof loadOverviewInternal>[0]);
  }

  async handleAbortChat() {
    await handleAbortChatInternal(
      this as unknown as Parameters<typeof handleAbortChatInternal>[0],
    );
  }

  removeQueuedMessage(id: string) {
    removeQueuedMessageInternal(
      this as unknown as Parameters<typeof removeQueuedMessageInternal>[0],
      id,
    );
  }

  async handleSendChat(
    messageOverride?: string,
    opts?: Parameters<typeof handleSendChatInternal>[2],
  ) {
    await handleSendChatInternal(
      this as unknown as Parameters<typeof handleSendChatInternal>[0],
      messageOverride,
      opts,
    );
  }

  async handleExecApprovalDecision(decision: "allow-once" | "allow-always" | "deny") {
    const active = this.execApprovalQueue[0];
    if (!active || !this.client || this.execApprovalBusy) {
      return;
    }
    this.execApprovalBusy = true;
    this.execApprovalError = null;
    try {
      const method = active.kind === "plugin" ? "plugin.approval.resolve" : "exec.approval.resolve";
      await this.client.request(method, {
        id: active.id,
        decision,
      });
      this.execApprovalQueue = this.execApprovalQueue.filter((entry) => entry.id !== active.id);
    } catch (err) {
      this.execApprovalError = `Approval failed: ${String(err)}`;
    } finally {
      this.execApprovalBusy = false;
    }
  }

  handleGatewayUrlConfirm() {
    const nextGatewayUrl = this.pendingGatewayUrl;
    if (!nextGatewayUrl) {
      return;
    }
    this.pendingGatewayUrl = null;
    applySettingsInternal(this as unknown as Parameters<typeof applySettingsInternal>[0], {
      ...this.settings,
      gatewayUrl: nextGatewayUrl,
    });
    this.connect();
  }

  handleGatewayUrlCancel() {
    this.pendingGatewayUrl = null;
  }

  setPassword(next: string) {
    this.password = next;
  }

  // Sidebar handlers for tool output viewing
  handleOpenSidebar(content: SidebarContent) {
    if (this.sidebarCloseTimer != null) {
      window.clearTimeout(this.sidebarCloseTimer);
      this.sidebarCloseTimer = null;
    }
    this.sidebarContent = content;
    this.sidebarError = null;
    this.sidebarOpen = true;
  }

  handleCloseSidebar() {
    this.sidebarOpen = false;
    // Clear content after transition
    if (this.sidebarCloseTimer != null) {
      window.clearTimeout(this.sidebarCloseTimer);
    }
    this.sidebarCloseTimer = window.setTimeout(() => {
      if (this.sidebarOpen) {
        return;
      }
      this.sidebarContent = null;
      this.sidebarError = null;
      this.sidebarCloseTimer = null;
    }, 200);
  }

  handleSplitRatioChange(ratio: number) {
    const newRatio = Math.max(0.4, Math.min(0.7, ratio));
    this.splitRatio = newRatio;
    this.applySettings({ ...this.settings, splitRatio: newRatio });
  }

  protected override updated(changed: PropertyValues) {
    handleUpdated(this as unknown as Parameters<typeof handleUpdated>[0], changed);
  }

  render() {
    return renderApp(this as unknown as AppViewState);
  }
}
