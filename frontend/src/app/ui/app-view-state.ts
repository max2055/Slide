import type { EventLogEntry } from "./app-events.ts";
import type { ChatSideResult } from "./chat/side-result.ts";
import type { EmbedSandboxMode } from "./embed-sandbox.ts";
import type { DirectGatewayClient } from "./direct-gateway.ts";
import type { Tab } from "./navigation.ts";
import type { SidebarContent } from "./sidebar-content.ts";
import type { UiSettings } from "./storage.ts";
import type {
  AgentsListResult,
  AttentionItem,
  ChatModelOverride,
  ModelCatalogEntry,
  SessionsListResult,
} from "./types.ts";
import type { ChatAttachment, ChatQueueItem } from "./ui-types.ts";

export type AppViewState = {
  settings: UiSettings;
  password: string;
  loginShowGatewayPassword: boolean;
  userPermissions?: Set<string>;
  tab: Tab;
  serverId?: number;
  networkDeviceId?: number;
  onboarding: boolean;
  basePath: string;
  connected: boolean;
  hello: Record<string, unknown> | null;
  slideVersion: string | null;
  permissionsLoading?: boolean;
  permissionsError?: string | null;
  lastError: string | null;
  connectionError?: string | null;
  chatRecoveryNotice?: string | null;
  chatReceiptNotice?: string | null;
  lastErrorCode: string | null;
  eventLog: EventLogEntry[];
  assistantName: string;
  assistantAvatar: string | null;
  assistantAgentId: string | null;
  localMediaPreviewRoots: string[];
  embedSandboxMode: EmbedSandboxMode;
  allowExternalEmbedUrls: boolean;
  sessionKey: string;
  applySessionKey: string;
  chatLoading: boolean;
  chatSending: boolean;
  chatMessage: string;
  chatDraftRevision?: number;
  chatAttachments: ChatAttachment[];
  chatMessages: unknown[];
  chatToolMessages: unknown[];
  chatStreamSegments: Array<{ text: string; ts: number }>;
  chatStream: string | null;
  chatStreamStartedAt: number | null;
  chatRunId: string | null;
  chatRuntimePhase?: import('../../../../packages/agent-core/src/message-projection.ts').RunPhase | null;
  chatCancelRequested?: boolean;
  chatMessageProjection?: import('../../../../packages/agent-core/src/message-projection.ts').MessageProjection | null;
  chatSideResult: ChatSideResult | null;
  chatSideResultTerminalRuns: Set<string>;
  chatAvatarUrl: string | null;
  chatThinkingLevel: string | null;
  chatThinkingText: string | null;
  chatThinkingComplete: boolean;
  chatModelOverrides: Record<string, ChatModelOverride | null>;
  chatModelsLoading: boolean;
  chatModelCatalog: ModelCatalogEntry[];
  chatQueue: ChatQueueItem[];
  chatManualRefreshInFlight: boolean;
  chatNewMessagesBelow: boolean;
  navDrawerOpen: boolean;
  sidebarOpen: boolean;
  sidebarContent: SidebarContent | null;
  sidebarError: string | null;
  splitRatio: number;
  scrollToBottom: (opts?: { smooth?: boolean }) => void;
  agentsLoading: boolean;
  agentsList: AgentsListResult | null;
  agentsError: string | null;
  agentsSelectedId: string | null;
  sessionsLoading: boolean;
  sessionsResult: SessionsListResult | null;
  sessionsError: string | null;
  sessionsFilterActive: string;
  sessionsFilterLimit: string;
  sessionsIncludeGlobal: boolean;
  sessionsIncludeUnknown: boolean;
  sessionsHideCron: boolean;
  sessionsShowArchived: boolean;
  attentionItems: AttentionItem[];
  overviewLogLines: string[];
  overviewLogCursor: number;
  client: DirectGatewayClient | null;
  refreshSessionsAfterChat: Set<string>;
  chatModelSwitchPromises: Record<string, Promise<unknown>>;
  sessionSwitchFlashKey: string | null;
  sessionSwitchNotice: string | null;
  connect: () => void;
  logout: () => void;
  setTab: (tab: Tab) => void;
  setBorderRadius: (value: number) => void;
  applySettings: (next: UiSettings) => void;
  loadOverview: () => Promise<void>;
  setPassword: (next: string) => void;
  setChatMessage: (next: string) => void;
  handleSendChat: (
    messageOverride?: string,
    opts?: { restoreDraft?: boolean },
  ) => Promise<import("./app-chat.ts").ChatSendOutcome | void>;
  handleAbortChat: () => Promise<void>;
  removeQueuedMessage: (id: string) => void;
  handleChatScroll: (event: Event) => void;
  resetToolStream: () => void;
  resetChatScroll: () => void;
  handleOpenSidebar: (content: SidebarContent) => void;
  handleCloseSidebar: () => void;
  handleSplitRatioChange: (ratio: number) => void;
};
