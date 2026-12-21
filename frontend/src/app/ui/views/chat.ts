import { subscribeBranding } from "../../src/branding.js";
import { html, nothing, type TemplateResult } from "lit";
import { ref } from "lit/directives/ref.js";
import { repeat } from "lit/directives/repeat.js";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import type { CompactionStatus, FallbackStatus } from "../app-tool-stream.ts";
import type { ChatSendOutcome } from "../app-chat.ts";
import { DEFAULT_ASSISTANT_NAME } from "../assistant-identity.ts";
import {
  CHAT_ATTACHMENT_ACCEPT,
  isSupportedChatAttachmentMimeType,
} from "../chat/attachment-support.ts";
import { DeletedMessages } from "../chat/deleted-messages.ts";
import { exportChatMarkdown } from "../chat/export.ts";
import { apiClient, authFetch } from "../../../api/index.js";
import {
  renderMessageGroup,
  renderReadingIndicatorGroup,
  renderStreamingGroup,
} from "../chat/grouped-render.ts";
import { InputHistory } from "../chat/input-history.ts";
import { extractTextCached } from "../chat/message-extract.ts";
import {
  isToolResultMessage,
  normalizeMessage,
  normalizeRoleForGrouping,
  messagePartsRenderRows,
  messagePartsToolOutputs,
} from "../chat/message-normalizer.ts";
import { PinnedMessages } from "../chat/pinned-messages.ts";
import { getPinnedMessageSummary } from "../chat/pinned-summary.ts";
import { messageMatchesSearchQuery } from "../chat/search-match.ts";
import { getOrCreateSessionCacheValue } from "../chat/session-cache.ts";
import type { ChatSideResult } from "../chat/side-result.ts";
import {
  CATEGORY_LABELS,
  SLASH_COMMANDS,
  getSlashCommandCompletions,
  type SlashCommandCategory,
  type SlashCommandDef,
} from "../chat/slash-commands.ts";
import { buildSidebarContent, extractToolCards, extractToolPreview, type ToolCardApprovalContext } from "../chat/tool-cards.ts";
import {
  buildApprovalContinuePrompt,
  buildCredentialRefDraftMessage,
  canApproveAgentTools,
  collectSettledApprovalsFromCards,
  getAvailableCredentialTools,
  isApprovalExpired,
  reconcileUnknownApproval,
  reviewInlineToolApproval,
  type CredentialRefToolName,
  type InlineApprovalRecord,
  type ParsedToolApproval,
  type SettledApprovalStatus,
} from "../chat/tool-approval.ts";
import type { CredentialIssuedEventDetail } from "../components/chat-credential-dialog.ts";
import { showToast } from "../components/app-toast-container.ts";
import type { EmbedSandboxMode } from "../embed-sandbox.ts";
import { icons } from "../../../icons.js";
import { toSanitizedMarkdownHtml } from "../markdown.ts";
import { copyTextToClipboard } from "../chat/copy-as-markdown.ts";
import type { SidebarContent } from "../sidebar-content.ts";
import { detectTextDirection } from "../text-direction.ts";
import type { GatewaySessionRow, SessionsListResult } from "../types.ts";
import type { ChatItem, MessageGroup, ToolCard } from "../types/chat-types.ts";
import type { ChatAttachment, ChatQueueItem } from "../ui-types.ts";
import { agentLogoUrl, resolveAgentAvatarUrl } from "./agents-utils.ts";
import { renderMarkdownSidebar } from "./markdown-sidebar.ts";
import "../components/resizable-divider.ts";
import "../components/chat-history-nav.ts";
import "../components/app-notice.ts";
import "../components/chat-running-status.ts";
import "../components/chat-credential-dialog.ts";
import { buildHistoryTurns, historyWindow, type HistoryTurn } from "../chat/history-navigation.ts";
import { buildTurnFlowEntries, formatTurnDuration, type TurnProcessSummary } from "../chat/turn-process.ts";
import { collectVerifiedResources, matchReferencedResources } from "../chat/resource-links.ts";
import { ACCESS_EXPIRED_MESSAGE, CREDENTIALS_CHANGED_MESSAGE } from "../direct-gateway.ts";
import type { ChatHistoryNav } from "../components/chat-history-nav.ts";

// Translate bare protocol codes and the legacy tool settlement message.
function mapErrorMessage(error: string): string {
  const messages: Record<string, string> = {
    provider_error: 'AI 服务暂时不可用，请稍后重试',
    timeout: '响应超时，请重试',
    rate_limit: '请求过于频繁，请稍后再试',
    authentication_error: '模型认证失败，请检查 API Key 和提供商配置',
    canonical_capacity_exceeded: '本轮结果超出会话保存容量，未能保存。如果本轮仅执行了只读查询，可以在当前对话缩小查询范围或换个问题继续。',
    tool_settlement_unknown: '工具执行结果尚未确认。请先查看目标资源状态或审计记录，确认操作是否已经生效，再决定下一步。',
  };
  const code = error === 'Interrupted tool intent requires reconciliation'
    ? 'tool_settlement_unknown'
    : error.toLowerCase();
  return Object.hasOwn(messages, code) ? messages[code] : error;
}

/**
 * Detects heartbeat acknowledgment tokens that should not be rendered.
 * Returns true if text consists only of whitespace or zero-width characters.
 */
function isHeartbeatAckText(text: string | null | undefined): boolean {
  if (!text) return false;
  return /^[\s​-‍﻿⁠ ]+$/.test(text);
}

export type ChatProps = {
  sessionKey: string;
  onSessionKeyChange: (next: string) => void;
  thinkingLevel: string | null;
  showThinking: boolean;
  showToolCalls: boolean;
  loading: boolean;
  sending: boolean;
  canAbort?: boolean;
  compactionStatus?: CompactionStatus | null;
  fallbackStatus?: FallbackStatus | null;
  messages: unknown[];
  sideResult?: ChatSideResult | null;
  sideResultTerminalRuns?: Set<string>;
  runId?: string | null;
  runtimePhase?: import('../../../../../packages/agent-core/src/message-projection.ts').RunPhase | null;
  cancelRequested?: boolean;
  messageProjection?: import('../../../../../packages/agent-core/src/message-projection.ts').MessageProjection | null;
  toolMessages: unknown[];
  streamSegments: Array<{ text: string; ts: number }>;
  stream: string | null;
  streamStartedAt: number | null;
  thinkingText?: string;
  thinkingComplete?: boolean;
  assistantAvatarUrl?: string | null;
  draft: string;
  queue: ChatQueueItem[];
  connected: boolean;
  canSend: boolean;
  disabledReason: string | null;
  error: string | null;
  lastError: string | null;
  receiptNotice?: string | null;
  recoveryNotice?: string | null;
  onDismissRecoveryNotice?: () => void;
  onReconnect?: () => void;
  sessions: SessionsListResult | null;
  focusMode: boolean;
  sidebarOpen?: boolean;
  sidebarContent?: SidebarContent | null;
  sidebarError?: string | null;
  splitRatio?: number;
  canvasHostUrl?: string | null;
  embedSandboxMode?: EmbedSandboxMode;
  allowExternalEmbedUrls?: boolean;
  assistantName: string;
  assistantAvatar: string | null;
  localMediaPreviewRoots?: string[];
  assistantAttachmentAuthToken?: string | null;
  autoExpandToolCalls?: boolean;
  attachments?: ChatAttachment[];
  readAttachments?: () => ChatAttachment[];
  onAttachmentsChange?: (attachments: ChatAttachment[]) => void;
  showNewMessages?: boolean;
  onScrollToBottom?: () => void;
  onRefresh: () => void;
  onToggleFocusMode: () => void;
  getDraft?: () => string;
  onDraftChange: (next: string) => void;
  onRequestUpdate?: () => void;
  onSend: () => void;
  onSendMessage?: (
    message: string,
    opts?: { restoreDraft?: boolean },
  ) => Promise<ChatSendOutcome | void> | ChatSendOutcome | void;
  onAbort?: () => void;
  permissions?: Set<string> | null;
  onQueueRemove: (id: string) => void;
  onDismissSideResult?: () => void;
  onNewSession: () => void;
  onClearHistory?: () => void;
  agentsList: {
    agents: Array<{ id: string; name?: string; identity?: { name?: string; avatarUrl?: string } }>;
    defaultId?: string;
  } | null;
  currentAgentId: string;
  onAgentChange: (agentId: string) => void;
  onNavigateToAgent?: () => void;
  onSessionSelect?: (sessionKey: string) => void;
  onOpenSidebar?: (content: SidebarContent) => void;
  onCloseSidebar?: () => void;
  onSplitRatioChange?: (ratio: number) => void;
  onChatScroll?: (event: Event) => void;
  basePath?: string;
  modelCatalog?: unknown[];
  modelsLoading?: boolean;
  modelOverrides?: Record<string, unknown>;
  composerSelectors?: TemplateResult | typeof nothing;
  manualRefreshInFlight?: boolean;
  newMessagesBelow?: boolean;
  settings?: Record<string, unknown>;
  hello?: Record<string, unknown> | null;
};

const COMPACTION_TOAST_DURATION_MS = 5000;
const FALLBACK_TOAST_DURATION_MS = 8000;

type ChatDeletion = { store: DeletedMessages; undoKey?: string };

// Persistent instances keyed by session
const inputHistories = new Map<string, InputHistory>();
const pinnedMessagesMap = new Map<string, PinnedMessages>();
const deletedMessagesMap = new Map<string, ChatDeletion>();
let activeDeletedMessages: { store: DeletedMessages; requestUpdate: () => void } | null = null;
function handleDeletedMessagesStorage(event: StorageEvent) {
  const active = activeDeletedMessages;
  if (!active || !active.store.handlesStorageKey(event.key)) return;
  // Read current storage rather than a possibly superseded event payload.
  active.store.refresh();
  active.requestUpdate();
}

// Agent greeting cache — fetched once from backend
let _agentGreeting: string | null = null;
let _agentGreetingPending = false;
let _agentGreetingAttempted = false;
let _greetingIdentity: string | null = null;
let _greetingGeneration = 0;
let _approvalGeneration = 0;

export function clearChatViewCaches() {
  window.removeEventListener("storage", handleDeletedMessagesStorage);
  activeDeletedMessages = null;
  resetChatViewState();
  for (const cache of [inputHistories, pinnedMessagesMap, deletedMessagesMap, expandedToolCardsBySession, initializedToolCardsBySession, lastAutoExpandPrefBySession, expandedTurnProcessBySession, inlineApprovalsBySession, approvalNotesBySession]) cache.clear();
  lastDeletedRefreshSession = null; historyItemsMemo = null;
  _agentGreeting = null; _agentGreetingPending = false; _agentGreetingAttempted = false; _greetingIdentity = null; _greetingGeneration++; _approvalGeneration++;
}

function syncGreetingIdentity() {
  const identity = apiClient.getToken();
  if (identity !== _greetingIdentity) {
    _greetingIdentity = identity; _greetingGeneration++; _agentGreeting = null; _agentGreetingPending = false; _agentGreetingAttempted = false;
  }
}

async function _fetchAgentGreeting(requestUpdate: () => void): Promise<void> {
  if (_agentGreetingAttempted || _agentGreetingPending) return;
  // A failed/empty greeting is terminal for this identity, just like success.
  _agentGreetingAttempted = true;
  _agentGreetingPending = true;
  const generation = _greetingGeneration;
  const identity = _greetingIdentity;
  try {
    const res = await authFetch('/api/chat/greeting', {
      headers: { 'Content-Type': 'application/json' },
    });
    if (res.ok) {
      const data = await res.json();
      if (generation === _greetingGeneration && identity === apiClient.getToken()) _agentGreeting = data.greeting || null;
    }
  } catch {
    // Silently fail — greeting is cosmetic
  } finally {
    if (generation === _greetingGeneration) _agentGreetingPending = false;
    requestUpdate();
  }
}

const expandedToolCardsBySession = new Map<string, Map<string, boolean>>();
const initializedToolCardsBySession = new Map<string, Set<string>>();
const lastAutoExpandPrefBySession = new Map<string, boolean>();
const expandedTurnProcessBySession = new Map<string, Map<string, boolean>>();
const inlineApprovalsBySession = new Map<string, Map<string, InlineApprovalRecord>>();
const approvalNotesBySession = new Map<string, Map<string, string>>();
let lastDeletedRefreshSession: string | null = null;

function getInlineApprovals(sessionKey: string): Map<string, InlineApprovalRecord> {
  return getOrCreateSessionCacheValue(inlineApprovalsBySession, sessionKey, () => new Map());
}

function getApprovalNotes(sessionKey: string): Map<string, string> {
  return getOrCreateSessionCacheValue(approvalNotesBySession, sessionKey, () => new Map());
}

function collectSessionToolContext(messages: unknown[], toolMessages: unknown[]): {
  settledApprovals: Map<string, SettledApprovalStatus>;
  toolArgsByCallId: Map<string, unknown>;
} {
  const allCards: ToolCard[] = [];
  const toolArgsByCallId = new Map<string, unknown>();
  const scan = (list: unknown[], prefix: string) => {
    for (let i = 0; i < list.length; i++) {
      const msg = list[i];
      const cards = extractToolCards(msg, `${prefix}-${i}`);
      for (const card of cards) {
        allCards.push(card);
        if (card.args !== undefined && card.toolCallId) {
          toolArgsByCallId.set(card.toolCallId, card.args);
        }
      }
    }
  };
  scan(messages, "msg");
  scan(toolMessages, "tool");
  return {
    settledApprovals: collectSettledApprovalsFromCards(allCards, toolArgsByCallId),
    toolArgsByCallId,
  };
}

function getExpandedTurnProcess(sessionKey: string): Map<string, boolean> {
  return getOrCreateSessionCacheValue(expandedTurnProcessBySession, sessionKey, () => new Map());
}

const lastSizedTextareaValue = new WeakMap<HTMLTextAreaElement, string>();
function textareaRefCallback(el: Element | undefined) {
  if (!(el instanceof HTMLTextAreaElement)) return;
  if (lastSizedTextareaValue.get(el) === el.value) return;
  lastSizedTextareaValue.set(el, el.value);
  adjustTextareaHeight(el);
}

function getInputHistory(sessionKey: string): InputHistory {
  return getOrCreateSessionCacheValue(inputHistories, sessionKey, () => new InputHistory());
}

function getPinnedMessages(sessionKey: string): PinnedMessages {
  return getOrCreateSessionCacheValue(
    pinnedMessagesMap,
    sessionKey,
    () => new PinnedMessages(sessionKey),
  );
}

function getDeletedMessages(sessionKey: string): ChatDeletion {
  return getOrCreateSessionCacheValue(
    deletedMessagesMap,
    sessionKey,
    () => ({ store: new DeletedMessages(sessionKey) }),
  );
}

function getExpandedToolCards(sessionKey: string): Map<string, boolean> {
  return getOrCreateSessionCacheValue(expandedToolCardsBySession, sessionKey, () => new Map());
}

function getInitializedToolCards(sessionKey: string): Set<string> {
  return getOrCreateSessionCacheValue(initializedToolCardsBySession, sessionKey, () => new Set());
}

function appendCanvasBlockToAssistantMessage(
  message: unknown,
  preview: NonNullable<ToolCard["preview"]>,
  rawText: string | null,
) {
  const raw = message as Record<string, unknown>;
  const existingContent = Array.isArray(raw.content)
    ? [...raw.content]
    : typeof raw.content === "string"
      ? [{ type: "text", text: raw.content }]
      : typeof raw.text === "string"
        ? [{ type: "text", text: raw.text }]
        : [];
  const alreadyHasArtifact = existingContent.some((block) => {
    if (!block || typeof block !== "object") {
      return false;
    }
    const typed = block as {
      type?: unknown;
      preview?: { kind?: unknown; viewId?: unknown; url?: unknown };
    };
    return (
      typed.type === "canvas" &&
      typed.preview?.kind === "canvas" &&
      ((preview.viewId && typed.preview.viewId === preview.viewId) ||
        (preview.url && typed.preview.url === preview.url))
    );
  });
  if (alreadyHasArtifact) {
    return message;
  }
  return {
    ...raw,
    content: [
      ...existingContent,
      {
        type: "canvas",
        preview,
        ...(rawText ? { rawText } : {}),
      },
    ],
  };
}

function extractChatMessagePreview(toolMessage: unknown): {
  preview: NonNullable<ToolCard["preview"]>;
  text: string | null;
  timestamp: number | null;
} | null {
  const normalized = normalizeMessage(toolMessage);
  const cards = extractToolCards(toolMessage, "preview");
  for (let index = cards.length - 1; index >= 0; index--) {
    const card = cards[index];
    if (card?.preview?.kind === "canvas") {
      return {
        preview: card.preview,
        text: card.outputText ?? null,
        timestamp: normalized.timestamp ?? null,
      };
    }
  }
  const text = extractTextCached(toolMessage) ?? undefined;
  const toolRecord = toolMessage as Record<string, unknown>;
  const toolName =
    typeof toolRecord.toolName === "string"
      ? toolRecord.toolName
      : typeof toolRecord.tool_name === "string"
        ? toolRecord.tool_name
        : undefined;
  const preview = extractToolPreview(text, toolName);
  if (preview?.kind !== "canvas") {
    return null;
  }
  return { preview, text: text ?? null, timestamp: normalized.timestamp ?? null };
}

function findNearestAssistantMessageIndex(
  items: ChatItem[],
  toolTimestamp: number | null,
): number | null {
  const assistantEntries = items
    .map((item, index) => {
      if (item.kind !== "message") {
        return null;
      }
      const message = item.message as Record<string, unknown>;
      const role = typeof message.role === "string" ? message.role.toLowerCase() : "";
      if (role !== "assistant") {
        return null;
      }
      return {
        index,
        timestamp: normalizeMessage(item.message).timestamp ?? null,
      };
    })
    .filter(Boolean) as Array<{ index: number; timestamp: number | null }>;
  if (assistantEntries.length === 0) {
    return null;
  }
  if (toolTimestamp == null) {
    return assistantEntries[assistantEntries.length - 1]?.index ?? null;
  }
  let previous: { index: number; timestamp: number } | null = null;
  let next: { index: number; timestamp: number } | null = null;
  for (const entry of assistantEntries) {
    if (entry.timestamp == null) {
      continue;
    }
    if (entry.timestamp <= toolTimestamp) {
      previous = { index: entry.index, timestamp: entry.timestamp };
      continue;
    }
    next = { index: entry.index, timestamp: entry.timestamp };
    break;
  }
  if (previous && next) {
    const previousDelta = toolTimestamp - previous.timestamp;
    const nextDelta = next.timestamp - toolTimestamp;
    return nextDelta < previousDelta ? next.index : previous.index;
  }
  if (previous) {
    return previous.index;
  }
  if (next) {
    return next.index;
  }
  return assistantEntries[assistantEntries.length - 1]?.index ?? null;
}

interface ChatEphemeralState {
  slashMenuOpen: boolean;
  slashMenuItems: SlashCommandDef[];
  slashMenuIndex: number;
  slashMenuMode: "command" | "args";
  slashMenuCommand: SlashCommandDef | null;
  slashMenuArgItems: string[];
  searchOpen: boolean;
  searchQuery: string;
  pinnedExpanded: boolean;
  historySession: string;
  historySelection: string | null;
  historyReading: boolean;
  credentialDialogOpen: boolean;
  credentialDialogTool: CredentialRefToolName | "";
}

function createChatEphemeralState(): ChatEphemeralState {
  return {
    slashMenuOpen: false,
    slashMenuItems: [],
    slashMenuIndex: 0,
    slashMenuMode: "command",
    slashMenuCommand: null,
    slashMenuArgItems: [],
    searchOpen: false,
    searchQuery: "",
    pinnedExpanded: false,
    historySession: "",
    historySelection: null,
    historyReading: false,
    credentialDialogOpen: false,
    credentialDialogTool: "",
  };
}

const vs = createChatEphemeralState();

subscribeBranding(() => {
  // A commands.list refresh may have replaced the objects since this menu
  // opened. Rebind the visible snapshot before the app requests its render.
  const commands = new Map(SLASH_COMMANDS.map(command => [command.name, command]));
  vs.slashMenuItems = vs.slashMenuItems.map(command => commands.get(command.name) ?? command);
  if (vs.slashMenuCommand) {
    vs.slashMenuCommand = commands.get(vs.slashMenuCommand.name) ?? vs.slashMenuCommand;
  }
});

/**
 * Reset chat view ephemeral state when navigating away.
 * Clears search/slash UI that should not survive navigation.
 */
export function resetChatViewState() {
  Object.assign(vs, createChatEphemeralState());
}

export const cleanupChatModuleState = resetChatViewState;

function adjustTextareaHeight(el: HTMLTextAreaElement) {
  el.style.height = "auto";
  el.style.height = `${Math.min(el.scrollHeight, 150)}px`;
}

function syncToolCardExpansionState(
  sessionKey: string,
  items: Array<ChatItem | MessageGroup>,
  autoExpandToolCalls: boolean,
) {
  const expanded = getExpandedToolCards(sessionKey);
  const initialized = getInitializedToolCards(sessionKey);
  const previousAutoExpand = lastAutoExpandPrefBySession.get(sessionKey) ?? false;
  const currentToolCardIds = new Set<string>();
  for (const item of items) {
    if (item.kind !== "group") {
      continue;
    }
    for (const entry of item.messages) {
      const cards = extractToolCards(entry.message, entry.key);
      for (let cardIndex = 0; cardIndex < cards.length; cardIndex++) {
        const disclosureId = `${entry.key}:toolcard:${cardIndex}`;
        currentToolCardIds.add(disclosureId);
        if (initialized.has(disclosureId)) {
          continue;
        }
        expanded.set(disclosureId, autoExpandToolCalls);
        initialized.add(disclosureId);
      }
      const messageRecord = entry.message as Record<string, unknown>;
      const role = typeof messageRecord.role === "string" ? messageRecord.role : "unknown";
      const normalizedRole = normalizeRoleForGrouping(role);
      const isToolMessage =
        isToolResultMessage(entry.message) ||
        normalizedRole === "tool" ||
        role.toLowerCase() === "toolresult" ||
        role.toLowerCase() === "tool_result" ||
        typeof messageRecord.toolCallId === "string" ||
        typeof messageRecord.tool_call_id === "string";
      if (!isToolMessage) {
        continue;
      }
      const disclosureId = `toolmsg:${entry.key}`;
      currentToolCardIds.add(disclosureId);
      if (initialized.has(disclosureId)) {
        continue;
      }
      expanded.set(disclosureId, autoExpandToolCalls);
      initialized.add(disclosureId);
    }
  }
  if (autoExpandToolCalls && !previousAutoExpand) {
    for (const toolCardId of currentToolCardIds) {
      expanded.set(toolCardId, true);
    }
  }
  lastAutoExpandPrefBySession.set(sessionKey, autoExpandToolCalls);
}

function renderCompactionIndicator(status: CompactionStatus | null | undefined) {
  if (!status) {
    return nothing;
  }
  if (status.phase === "active" || status.phase === "retrying") {
    return html`
      <div
        class="compaction-indicator compaction-indicator--active"
        role="status"
        aria-live="polite"
      >
        ${icons['dsh-compact']} 正在压缩上下文…
      </div>
    `;
  }
  if (status.completedAt) {
    const elapsed = Date.now() - status.completedAt;
    if (elapsed < COMPACTION_TOAST_DURATION_MS) {
      return html`
        <div
          class="compaction-indicator compaction-indicator--complete"
          role="status"
          aria-live="polite"
        >
          ${icons['dsh-compact']} 上下文已压缩
        </div>
      `;
    }
  }
  return nothing;
}

function renderFallbackIndicator(status: FallbackStatus | null | undefined) {
  if (!status) {
    return nothing;
  }
  const phase = status.phase ?? "active";
  const elapsed = Date.now() - status.occurredAt;
  if (elapsed >= FALLBACK_TOAST_DURATION_MS) {
    return nothing;
  }
  const details = [
    `Selected: ${status.selected}`,
    phase === "cleared" ? `Active: ${status.selected}` : `Active: ${status.active}`,
    phase === "cleared" && status.previous ? `Previous fallback: ${status.previous}` : null,
    status.reason ? `Reason: ${status.reason}` : null,
    status.attempts.length > 0 ? `Attempts: ${status.attempts.slice(0, 3).join(" | ")}` : null,
  ]
    .filter(Boolean)
    .join(" • ");
  const message =
    phase === "cleared"
      ? `Fallback cleared: ${status.selected}`
      : `Fallback active: ${status.active}`;
  const className =
    phase === "cleared"
      ? "compaction-indicator compaction-indicator--fallback-cleared"
      : "compaction-indicator compaction-indicator--fallback";
  const icon = phase === "cleared" ? icons['check'] : icons['dsh-think'];
  return html`
    <div class=${className} role="status" aria-live="polite" title=${details}>
      ${icon} ${message}
    </div>
  `;
}

function renderSideResult(
  sideResult: ChatSideResult | null | undefined,
  onDismiss?: () => void,
): TemplateResult | typeof nothing {
  if (!sideResult) {
    return nothing;
  }
  return html`
    <section
      class=${`chat-side-result ${sideResult.isError ? "chat-side-result--error" : ""}`}
      role="status"
      aria-live="polite"
      aria-label="BTW side result"
    >
      <div class="chat-side-result__header">
        <div class="chat-side-result__label-row">
          <span class="chat-side-result__label">BTW</span>
          <span class="chat-side-result__meta">Not saved to chat history</span>
        </div>
        <button
          class="btn chat-side-result__dismiss"
          type="button"
          aria-label="Dismiss BTW result"
          title="Dismiss"
          @click=${() => onDismiss?.()}
        >
          ${icons['x']}
        </button>
      </div>
      <div class="chat-side-result__question">${sideResult.question}</div>
      <div class="chat-side-result__body" dir=${detectTextDirection(sideResult.text)}>
        ${unsafeHTML(toSanitizedMarkdownHtml(sideResult.text))}
      </div>
    </section>
  `;
}

/**
 * Compact notice when context usage reaches 85%+.
 * Progressively shifts from amber (85%) to red (90%+).
 */
/** Parse a 6-digit CSS hex color string to [r, g, b] integer components. */
function parseHexRgb(hex: string): [number, number, number] | null {
  const h = hex.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(h)) {
    return null;
  }
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

let cachedThemeNoticeColors: {
  warnHex: string;
  dangerHex: string;
  warnRgb: [number, number, number];
  dangerRgb: [number, number, number];
} | null = null;

function getThemeNoticeColors() {
  if (cachedThemeNoticeColors) {
    return cachedThemeNoticeColors;
  }
  const rootStyle = getComputedStyle(document.documentElement);
  const warnHex = rootStyle.getPropertyValue("--warn").trim() || "#f59e0b";
  const dangerHex = rootStyle.getPropertyValue("--danger").trim() || "#ef4444";
  cachedThemeNoticeColors = {
    warnHex,
    dangerHex,
    warnRgb: parseHexRgb(warnHex) ?? [245, 158, 11],
    dangerRgb: parseHexRgb(dangerHex) ?? [239, 68, 68],
  };
  return cachedThemeNoticeColors;
}

function renderContextNotice(
  session: GatewaySessionRow | undefined,
  defaultContextTokens: number | null,
) {
  if (session?.totalTokensFresh === false) {
    return nothing;
  }
  const used = session?.totalTokens ?? 0;
  const limit = session?.contextTokens ?? defaultContextTokens ?? 0;
  if (!used || !limit) {
    return nothing;
  }
  const ratio = used / limit;
  if (ratio < 0.85) {
    return nothing;
  }
  const pct = Math.min(Math.round(ratio * 100), 100);
  // Read theme semantic tokens so color tracks the active theme (Dash, dark, light …)
  const { warnRgb, dangerRgb } = getThemeNoticeColors();
  const [wr, wg, wb] = warnRgb;
  const [dr, dg, db] = dangerRgb;
  // Blend from --warn at 85% usage to --danger at 95%+ usage
  const t = Math.min(Math.max((ratio - 0.85) / 0.1, 0), 1);
  const r = Math.round(wr + (dr - wr) * t);
  const g = Math.round(wg + (dg - wg) * t);
  const b = Math.round(wb + (db - wb) * t);
  const color = `rgb(${r}, ${g}, ${b})`;
  const bgOpacity = 0.08 + 0.08 * t;
  const bg = `rgba(${r}, ${g}, ${b}, ${bgOpacity})`;
  return html`
    <div class="context-notice" role="status" style="--ctx-color:${color};--ctx-bg:${bg}">
      <svg
        class="context-notice__icon"
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
      >
        <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
        <line x1="12" y1="9" x2="12" y2="13" />
        <line x1="12" y1="17" x2="12.01" y2="17" />
      </svg>
      <span>${pct}% context used</span>
      <span class="context-notice__detail"
        >${formatTokensCompact(used)} / ${formatTokensCompact(limit)}</span
      >
    </div>
  `;
}

/** Format token count compactly (e.g. 128000 → "128k"). */
function formatTokensCompact(n: number): string {
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (n >= 1_000) {
    return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  }
  return String(n);
}

function chatConnectionLabel(connected: boolean, reason: string | null): string {
  if (connected) return '已连接';
  if (reason === '连接失败，请点击重试') return '连接失败';
  if (reason === '认证失败，请重新登录') return '认证失败';
  if (reason === ACCESS_EXPIRED_MESSAGE) return '连接凭证已到期';
  if (reason === CREDENTIALS_CHANGED_MESSAGE) return '正在刷新连接凭证';
  return reason ? '正在重新连接' : '正在连接';
}

function renderConnectionStatus(props: ChatProps, label: string): TemplateResult {
  const isConnected = props.connected;
  const isExhausted = props.disabledReason === '连接失败，请点击重试';
  const isAccessExpired = props.disabledReason === ACCESS_EXPIRED_MESSAGE;
  const isAuthFailed = props.disabledReason === '认证失败，请重新登录';

  return html`
    <div class="connection-status" role="status">
      <span class="connection-status__dot ${isConnected ? 'connected' : isAuthFailed || isExhausted || isAccessExpired ? 'disconnected' : 'connecting'}"></span>
      <span class="connection-status__text">${label}</span>
      ${isExhausted || isAccessExpired ? html`
        <button class="btn connection-status__reconnect" type="button" @click=${props.onReconnect ?? props.onRefresh}>重新连接</button>
      ` : nothing}
    </div>
  `;
}

function generateAttachmentId(): string {
  return `att-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

function handlePaste(e: ClipboardEvent, props: ChatProps) {
  const items = e.clipboardData?.items;
  if (!items || !props.onAttachmentsChange) {
    return;
  }
  const imageItems: DataTransferItem[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.type.startsWith("image/")) {
      imageItems.push(item);
    }
  }
  if (imageItems.length === 0) {
    return;
  }
  e.preventDefault();
  for (const item of imageItems) {
    const file = item.getAsFile();
    if (!file) {
      continue;
    }
    appendChatFiles([file], props);
  }
}

/** Reads append against the latest state of the captured Session receiver. */
export function appendChatFiles(files: Iterable<File>, props: Pick<ChatProps, 'attachments' | 'readAttachments' | 'onAttachmentsChange'>) {
  for (const file of files) {
    if (!isSupportedChatAttachmentMimeType(file.type)) continue;
    const reader = new FileReader();
    reader.addEventListener('load', () => {
      const current = props.readAttachments?.() ?? props.attachments ?? [];
      const attachment = { id: generateAttachmentId(), dataUrl: String(reader.result), mimeType: file.type };
      props.onAttachmentsChange?.([...current, attachment]);
    });
    reader.readAsDataURL(file);
  }
}

function handleFileSelect(e: Event, props: ChatProps) {
  const input = e.target as HTMLInputElement;
  if (!input.files || !props.onAttachmentsChange) {
    return;
  }
  appendChatFiles(input.files, props);
  input.value = "";
}

function handleDrop(e: DragEvent, props: ChatProps) {
  e.preventDefault();
  const files = e.dataTransfer?.files;
  if (!props.connected || !files || !props.onAttachmentsChange) {
    return;
  }
  appendChatFiles(files, props);
}

function renderAttachmentPreview(props: ChatProps): TemplateResult | typeof nothing {
  const attachments = props.attachments ?? [];
  if (attachments.length === 0) {
    return nothing;
  }
  return html`
    <div class="chat-attachments-preview">
      ${attachments.map(
        (att) => html`
          <div class="chat-attachment-thumb">
            <img src=${att.dataUrl} alt="Attachment preview" />
            <button
              class="chat-attachment-remove"
              type="button"
              aria-label="Remove attachment"
              @click=${() => {
                const next = (props.attachments ?? []).filter((a) => a.id !== att.id);
                props.onAttachmentsChange?.(next);
              }}
            >
              &times;
            </button>
          </div>
        `,
      )}
    </div>
  `;
}

function resetSlashMenuState(): void {
  vs.slashMenuMode = "command";
  vs.slashMenuCommand = null;
  vs.slashMenuArgItems = [];
  vs.slashMenuItems = [];
}

function updateSlashMenu(value: string, requestUpdate: () => void): void {
  // Arg mode: /command <partial-arg>
  const argMatch = value.match(/^\/(\S+)\s(.*)$/);
  if (argMatch) {
    const cmdName = argMatch[1].toLowerCase();
    const argFilter = argMatch[2].toLowerCase();
    const cmd = SLASH_COMMANDS.find((c) => c.name === cmdName);
    if (cmd?.argOptions?.length) {
      const filtered = argFilter
        ? cmd.argOptions.filter((opt) => opt.toLowerCase().startsWith(argFilter))
        : cmd.argOptions;
      if (filtered.length > 0) {
        vs.slashMenuMode = "args";
        vs.slashMenuCommand = cmd;
        vs.slashMenuArgItems = filtered;
        vs.slashMenuOpen = true;
        vs.slashMenuIndex = 0;
        vs.slashMenuItems = [];
        requestUpdate();
        return;
      }
    }
    vs.slashMenuOpen = false;
    resetSlashMenuState();
    requestUpdate();
    return;
  }

  // Command mode: /partial-command
  const match = value.match(/^\/(\S*)$/);
  if (match) {
    const items = getSlashCommandCompletions(match[1]);
    vs.slashMenuItems = items;
    vs.slashMenuOpen = items.length > 0;
    vs.slashMenuIndex = 0;
    vs.slashMenuMode = "command";
    vs.slashMenuCommand = null;
    vs.slashMenuArgItems = [];
  } else {
    vs.slashMenuOpen = false;
    resetSlashMenuState();
  }
  requestUpdate();
}

function selectSlashCommand(
  cmd: SlashCommandDef,
  props: ChatProps,
  requestUpdate: () => void,
): void {
  // Transition to arg picker when the command has fixed options
  if (cmd.argOptions?.length) {
    props.onDraftChange(`/${cmd.name} `);
    vs.slashMenuMode = "args";
    vs.slashMenuCommand = cmd;
    vs.slashMenuArgItems = cmd.argOptions;
    vs.slashMenuOpen = true;
    vs.slashMenuIndex = 0;
    vs.slashMenuItems = [];
    requestUpdate();
    return;
  }

  vs.slashMenuOpen = false;
  resetSlashMenuState();

  if (cmd.executeLocal && !cmd.args) {
    props.onDraftChange(`/${cmd.name}`);
    requestUpdate();
    props.onSend();
  } else {
    props.onDraftChange(`/${cmd.name} `);
    requestUpdate();
  }
}

function tabCompleteSlashCommand(
  cmd: SlashCommandDef,
  props: ChatProps,
  requestUpdate: () => void,
): void {
  // Tab: fill in the command text without executing
  if (cmd.argOptions?.length) {
    props.onDraftChange(`/${cmd.name} `);
    vs.slashMenuMode = "args";
    vs.slashMenuCommand = cmd;
    vs.slashMenuArgItems = cmd.argOptions;
    vs.slashMenuOpen = true;
    vs.slashMenuIndex = 0;
    vs.slashMenuItems = [];
    requestUpdate();
    return;
  }

  vs.slashMenuOpen = false;
  resetSlashMenuState();
  props.onDraftChange(cmd.args ? `/${cmd.name} ` : `/${cmd.name}`);
  requestUpdate();
}

function selectSlashArg(
  arg: string,
  props: ChatProps,
  requestUpdate: () => void,
  execute: boolean,
): void {
  const cmdName = vs.slashMenuCommand?.name ?? "";
  vs.slashMenuOpen = false;
  resetSlashMenuState();
  props.onDraftChange(`/${cmdName} ${arg}`);
  requestUpdate();
  if (execute) {
    props.onSend();
  }
}

function tokenEstimate(draft: string): string | null {
  if (draft.length < 100) {
    return null;
  }
  return `~${Math.ceil(draft.length / 4)} tokens`;
}

/**
 * Export chat markdown - delegates to shared utility.
 */
function exportMarkdown(props: ChatProps): void {
  exportChatMarkdown(props.messages, props.assistantName);
}

/**
 * Back-link rendering for analysis results in chat messages.
 * Scans assistant message text for instance IDs and alert IDs,
 * renders clickable navigation buttons that dispatch slide-navigate CustomEvents.
 */
const WELCOME_SUGGESTIONS = [
  "数据库连接数有异常吗？",
  "哪些服务器磁盘快满了？",
  "交换机最近有哪些告警？",
];

function renderWelcomeState(props: ChatProps, connectionLabel: string, requestUpdate: () => void): TemplateResult {
  const name = props.assistantName || DEFAULT_ASSISTANT_NAME;

  syncGreetingIdentity();
  // Initiate greeting fetch on first render
  if (!_agentGreetingAttempted && !_agentGreetingPending) {
    _fetchAgentGreeting(requestUpdate);
  }

  const avatar = resolveAgentAvatarUrl({
    identity: {
      avatar: props.assistantAvatar ?? undefined,
      avatarUrl: props.assistantAvatarUrl ?? undefined,
    },
  });
  const logoUrl = agentLogoUrl(props.basePath ?? "");

  return html`
    <div class="agent-chat__welcome" style="--agent-color: var(--accent)">
      <div class="agent-chat__welcome-glow"></div>
      ${avatar
        ? html`<img
            src=${avatar}
            alt=${name}
            style="width:56px; height:56px; border-radius:50%; object-fit:cover;"
          />`
        : html`<div class="agent-chat__avatar agent-chat__avatar--logo">
            <img src=${logoUrl} alt="Slide" />
          </div>`}
      <h2>${name}</h2>
      ${props.connected && _agentGreeting
        ? html`
            <div class="agent-chat__greeting">
              ${unsafeHTML(toSanitizedMarkdownHtml(_agentGreeting))}
            </div>`
        : html`
            <div class="agent-chat__badges">
              <span class="agent-chat__badge"><img src=${logoUrl} alt="" />
                ${props.connected ? '可以开始对话' : connectionLabel}
              </span>
            </div>
            ${props.connected ? html`<p class="agent-chat__hint">在下方输入消息，输入 <kbd>/</kbd> 查看命令</p>` : nothing}`}
      <div class="agent-chat__examples" role="group" aria-label="示例问题">
        <p class="agent-chat__hint">示例问题</p>
        <div class="agent-chat__suggestions">
          ${WELCOME_SUGGESTIONS.map(
            (text) => html`
              <button
                type="button"
                class="btn btn-sm"
                ?disabled=${!props.connected}
                @click=${(event: MouseEvent) => {
                  props.onDraftChange(text);
                  const chat = (event.currentTarget as HTMLButtonElement).closest(".chat");
                  chat?.querySelector<HTMLTextAreaElement>(".agent-chat__input textarea")?.focus();
                }}
              >
                ${text}
              </button>
            `,
          )}
        </div>
      </div>
    </div>
  `;
}

function renderSearchBar(requestUpdate: () => void): TemplateResult | typeof nothing {
  if (!vs.searchOpen) {
    return nothing;
  }
  return html`
    <div class="agent-chat__search-bar">
      ${icons['search']}
      <input
        type="text"
        placeholder="Search messages..."
        aria-label="Search messages"
        .value=${vs.searchQuery}
        @input=${(e: Event) => {
          vs.searchQuery = (e.target as HTMLInputElement).value;
          requestUpdate();
        }}
      />
      <button
        class="btn btn--ghost"
        aria-label="Close search"
        @click=${() => {
          vs.searchOpen = false;
          vs.searchQuery = "";
          requestUpdate();
        }}
      >
        ${icons['x']}
      </button>
    </div>
  `;
}

function renderPinnedSection(
  props: ChatProps,
  pinned: PinnedMessages,
  requestUpdate: () => void,
): TemplateResult | typeof nothing {
  const messages = Array.isArray(props.messages) ? props.messages : [];
  const entries: Array<{ index: number; text: string; role: string }> = [];
  for (const idx of pinned.indices) {
    const msg = messages[idx] as Record<string, unknown> | undefined;
    if (!msg) {
      continue;
    }
    const text = getPinnedMessageSummary(msg);
    const role = typeof msg.role === "string" ? msg.role : "unknown";
    entries.push({ index: idx, text, role });
  }
  if (entries.length === 0) {
    return nothing;
  }
  return html`
    <div class="agent-chat__pinned">
      <button
        class="agent-chat__pinned-toggle"
        @click=${() => {
          vs.pinnedExpanded = !vs.pinnedExpanded;
          requestUpdate();
        }}
      >
        ${icons['bookmark']} ${entries.length} pinned
        <span class="collapse-chevron ${vs.pinnedExpanded ? "" : "collapse-chevron--collapsed"}"
          >${icons['chevron-down']}</span
        >
      </button>
      ${vs.pinnedExpanded
        ? html`
            <div class="agent-chat__pinned-list">
              ${entries.map(
                ({ index, text, role }) => html`
                  <div class="agent-chat__pinned-item">
                    <span class="agent-chat__pinned-role"
                      >${role === "user" ? "You" : "Assistant"}</span
                    >
                    <span class="agent-chat__pinned-text"
                      >${text.slice(0, 100)}${text.length > 100 ? "..." : ""}</span
                    >
                    <button
                      class="btn btn--ghost"
                      @click=${() => {
                        pinned.unpin(index);
                        requestUpdate();
                      }}
                      title="Unpin"
                    >
                      ${icons['x']}
                    </button>
                  </div>
                `,
              )}
            </div>
          `
        : nothing}
    </div>
  `;
}

function renderSlashMenu(
  requestUpdate: () => void,
  props: ChatProps,
): TemplateResult | typeof nothing {
  if (!vs.slashMenuOpen) {
    return nothing;
  }

  // Arg-picker mode: show options for the selected command
  if (vs.slashMenuMode === "args" && vs.slashMenuCommand && vs.slashMenuArgItems.length > 0) {
    return html`
      <div class="slash-menu" role="listbox" aria-label="Command arguments">
        <div class="slash-menu-group">
          <div class="slash-menu-group__label">
            /${vs.slashMenuCommand.name} ${vs.slashMenuCommand.description}
          </div>
          ${vs.slashMenuArgItems.map(
            (arg, i) => html`
              <div
                class="slash-menu-item ${i === vs.slashMenuIndex ? "slash-menu-item--active" : ""}"
                role="option"
                aria-selected=${i === vs.slashMenuIndex}
                @click=${() => selectSlashArg(arg, props, requestUpdate, true)}
                @mouseenter=${() => {
                  vs.slashMenuIndex = i;
                  requestUpdate();
                }}
              >
                ${vs.slashMenuCommand?.icon
                  ? html`<span class="slash-menu-icon">${icons[vs.slashMenuCommand.icon]}</span>`
                  : nothing}
                <span class="slash-menu-name">${arg}</span>
                <span class="slash-menu-desc">/${vs.slashMenuCommand?.name} ${arg}</span>
              </div>
            `,
          )}
        </div>
        <div class="slash-menu-footer">
          <kbd>↑↓</kbd> navigate <kbd>Tab</kbd> fill <kbd>Enter</kbd> run <kbd>Esc</kbd> close
        </div>
      </div>
    `;
  }

  // Command mode: show grouped commands
  if (vs.slashMenuItems.length === 0) {
    return nothing;
  }

  const grouped = new Map<
    SlashCommandCategory,
    Array<{ cmd: SlashCommandDef; globalIdx: number }>
  >();
  for (let i = 0; i < vs.slashMenuItems.length; i++) {
    const cmd = vs.slashMenuItems[i];
    const cat = cmd.category ?? "session";
    let list = grouped.get(cat);
    if (!list) {
      list = [];
      grouped.set(cat, list);
    }
    list.push({ cmd, globalIdx: i });
  }

  const sections: TemplateResult[] = [];
  for (const [cat, entries] of grouped) {
    sections.push(html`
      <div class="slash-menu-group">
        <div class="slash-menu-group__label">${CATEGORY_LABELS[cat]}</div>
        ${entries.map(
          ({ cmd, globalIdx }) => html`
            <div
              class="slash-menu-item ${globalIdx === vs.slashMenuIndex
                ? "slash-menu-item--active"
                : ""}"
              role="option"
              aria-selected=${globalIdx === vs.slashMenuIndex}
              @click=${() => selectSlashCommand(cmd, props, requestUpdate)}
              @mouseenter=${() => {
                vs.slashMenuIndex = globalIdx;
                requestUpdate();
              }}
            >
              ${cmd.icon ? html`<span class="slash-menu-icon">${icons[cmd.icon]}</span>` : nothing}
              <span class="slash-menu-name">/${cmd.name}</span>
              ${cmd.args ? html`<span class="slash-menu-args">${cmd.args}</span>` : nothing}
              <span class="slash-menu-desc">${cmd.description}</span>
              ${cmd.argOptions?.length
                ? html`<span class="slash-menu-badge">${cmd.argOptions.length} options</span>`
                : cmd.executeLocal && !cmd.args
                  ? html` <span class="slash-menu-badge">instant</span> `
                  : nothing}
            </div>
          `,
        )}
      </div>
    `);
  }

  return html`
    <div class="slash-menu" role="listbox" aria-label="Slash commands">
      ${sections}
      <div class="slash-menu-footer">
        <kbd>↑↓</kbd> navigate <kbd>Tab</kbd> fill <kbd>Enter</kbd> select <kbd>Esc</kbd> close
      </div>
    </div>
  `;
}

export function renderChat(props: ChatProps) {
  const isAccessExpired = !props.connected && props.disabledReason === ACCESS_EXPIRED_MESSAGE;
  const canCompose = props.connected || isAccessExpired;
  const isBusy = props.sending || props.stream !== null;
  const canAbort = Boolean(props.canAbort && props.onAbort);
  const activeSession = props.sessions?.sessions?.find((row) => row.key === props.sessionKey);
  const reasoningLevel = activeSession?.reasoningLevel ?? "off";
  // Show reasoning when enabled AND reasoning level is not "off", OR when
  // messages contain thinking blocks (DirectAdapter mode with reasoning models).
  const hasThinkingMessages = props.messages.some(m => {
    const record = m as Record<string, unknown>;
    const content = record.content;
    if (Array.isArray(content)) {
      if (content.some((c: Record<string, unknown>) => c.type === 'thinking')) return true;
    } else if (typeof content === 'string' && /<\s*think(?:ing)?\s*>/i.test(content)) {
      return true;
    }
    const parts = (record.messageParts as { parts?: Array<{ type?: string }> } | undefined)?.parts;
    return Array.isArray(parts) && parts.some(p => p.type === 'reasoning');
  });
  const showReasoning = props.showThinking && (reasoningLevel !== "off" || hasThinkingMessages
    || Boolean(props.messageProjection?.parts.some(p => p.part.type === 'reasoning')));
  const assistantIdentity = {
    name: props.assistantName,
    avatar:
      resolveAgentAvatarUrl({
        identity: {
          avatar: props.assistantAvatar ?? undefined,
          avatarUrl: props.assistantAvatarUrl ?? undefined,
        },
      }) ?? null,
  };
  const pinned = getPinnedMessages(props.sessionKey);
  const deletion = getDeletedMessages(props.sessionKey);
  const deleted = deletion.store;
  // Skip localStorage scan on 60Hz streaming ticks; refresh on idle renders, session switches,
  // and cross-tab storage events via handleDeletedMessagesStorage.
  if (!isBusy || lastDeletedRefreshSession !== props.sessionKey) {
    deleted.refresh();
    lastDeletedRefreshSession = props.sessionKey;
  }
  if (deletion.undoKey && !deleted.has(deletion.undoKey)) delete deletion.undoKey;
  activeDeletedMessages = { store: deleted, requestUpdate: props.onRequestUpdate ?? (() => {}) };
  window.addEventListener("storage", handleDeletedMessagesStorage);
  const inputHistory = getInputHistory(props.sessionKey);
  const hasAttachments = (props.attachments?.length ?? 0) > 0;
  const tokens = tokenEstimate(props.draft);

  const connectionLabel = chatConnectionLabel(props.connected, props.disabledReason);
  const placeholder = props.connected
    ? hasAttachments
      ? "补充消息或继续粘贴图片"
      : "输入消息，按 Enter 发送"
    : isAccessExpired
      ? "连接凭证已到期，发送消息将自动刷新并重新连接…"
      : connectionLabel;

  const requestUpdate = props.onRequestUpdate ?? (() => {});
  const getDraft = props.getDraft ?? (() => props.draft);

  const splitRatio = props.splitRatio ?? 0.6;
  const sidebarOpen = Boolean(props.sidebarOpen && props.onCloseSidebar);

  const handleCodeBlockCopy = (e: Event) => {
    const btn = (e.target as HTMLElement).closest(".code-block-copy");
    if (!btn) {
      return;
    }
    const code = (btn as HTMLElement).dataset.code ?? "";
    copyTextToClipboard(code).then(
      (copied) => {
        if (!copied) return;
        btn.classList.add("copied");
        setTimeout(() => btn.classList.remove("copied"), 1500);
      },
      () => {},
    );
  };

  if (vs.historySession !== props.sessionKey) {
    vs.historySession = props.sessionKey;
    vs.historySelection = null;
    vs.historyReading = false;
    vs.credentialDialogOpen = false;
    vs.credentialDialogTool = "";
  }
  const canApproveTools = canApproveAgentTools(props.permissions);
  const availableCredentialTools = getAvailableCredentialTools(props.permissions);
  if (availableCredentialTools.length === 0 && vs.credentialDialogOpen) {
    vs.credentialDialogOpen = false;
    vs.credentialDialogTool = "";
  }
  const sessionApprovals = getInlineApprovals(props.sessionKey);
  const sessionApprovalNotes = getApprovalNotes(props.sessionKey);
  const { settledApprovals, toolArgsByCallId } = collectSessionToolContext(
    Array.isArray(props.messages) ? props.messages : [],
    Array.isArray(props.toolMessages) ? props.toolMessages : [],
  );

  const availableCredentialToolSet = new Set(availableCredentialTools.map((t) => t.toolName));

  const openCredentialDialog = (toolName?: CredentialRefToolName) => {
    if (availableCredentialTools.length === 0) return;
    if (toolName && !availableCredentialToolSet.has(toolName)) return;
    vs.credentialDialogTool = toolName ?? "";
    vs.credentialDialogOpen = true;
    requestUpdate();
  };

  const closeCredentialDialog = () => {
    vs.credentialDialogOpen = false;
    vs.credentialDialogTool = "";
    requestUpdate();
  };

  const normalizeSendOutcome = (result: ChatSendOutcome | void): ChatSendOutcome => {
    if (result === "sent" || result === "queued" || result === "unconfirmed" || result === "failed") {
      return result;
    }
    return "sent";
  };

  const handleContinueApproved = async (params: { approvalId: string; toolName: string }) => {
    const generation = _approvalGeneration;
    const originSessionKey = props.sessionKey;
    const existing = sessionApprovals.get(params.approvalId) ?? { status: "approved" as const };
    if (existing.continuing || existing.continueUnknown) return;
    const prompt = buildApprovalContinuePrompt(params.toolName, params.approvalId);
    if (vs.historySession !== originSessionKey) {
      sessionApprovals.set(params.approvalId, {
        ...existing,
        status: "approved",
        continuing: false,
        continueError: "已切换到其他会话，未自动发送续跑消息；请切回原会话后手动继续。",
      });
      requestUpdate();
      return;
    }
    if (!canCompose || !props.onSendMessage) {
      sessionApprovals.set(params.approvalId, {
        ...existing,
        status: "approved",
        continuing: false,
        continueError: !canCompose
          ? "当前对话未连接，审批已生效；请在连接恢复后手动携带 approvalId 继续。"
          : "当前页面未接入自动续跑，请复制 approvalId 在对话中继续。",
      });
      requestUpdate();
      return;
    }
    sessionApprovals.set(params.approvalId, {
      ...existing,
      status: "approved",
      continuing: true,
      continueError: null,
    });
    requestUpdate();
    try {
      const outcome = normalizeSendOutcome(await props.onSendMessage(prompt, { restoreDraft: true }));
      if (generation !== _approvalGeneration) return;
      if (outcome === "sent" || outcome === "queued") {
        sessionApprovals.set(params.approvalId, {
          ...existing,
          status: "approved",
          continued: true,
          continuing: false,
          continueUnknown: false,
          continueError: null,
        });
        if (vs.historySession === originSessionKey) {
          showToast(
            outcome === "queued" ? `审批 #${params.approvalId} 续跑消息已加入待发送队列` : `已发起审批 #${params.approvalId} 续跑`,
            "success",
          );
        }
      } else if (outcome === "unconfirmed") {
        sessionApprovals.set(params.approvalId, {
          ...existing,
          status: "approved",
          continued: false,
          continuing: false,
          continueUnknown: true,
          continueError: "审批已批准，但续跑消息回执未知，已禁止自动重放；请先刷新核对会话是否已执行。",
        });
        if (vs.historySession === originSessionKey) {
          showToast("续跑消息回执未知，请先核对会话状态，切勿重复发送", "warning");
        }
      } else {
        sessionApprovals.set(params.approvalId, {
          ...existing,
          status: "approved",
          continued: false,
          continuing: false,
          continueUnknown: false,
          continueError: "审批已批准，但续跑消息未发送成功；请确认连接后点击「携带审批号继续执行」。",
        });
        if (vs.historySession === originSessionKey) {
          showToast("续跑消息未发送成功，请确认连接后重试", "warning");
        }
      }
    } catch {
      if (generation !== _approvalGeneration) return;
      sessionApprovals.set(params.approvalId, {
        ...existing,
        status: "approved",
        continued: false,
        continuing: false,
        continueUnknown: false,
        continueError: "审批已批准，但自动续跑发送失败；可点击「携带审批号继续执行」重试发送。",
      });
    }
    requestUpdate();
  };

  const handleReviewApproval = async (params: {
    approvalId: string;
    toolName: string;
    action: "approve" | "reject";
    continueAfter: boolean;
  }) => {
    if (!canApproveTools) return;
    const current = sessionApprovals.get(params.approvalId);
    if (current?.status === "submitting" || current?.status === "approved" || current?.status === "rejected" || current?.status === "stale") {
      return;
    }
    const generation = _approvalGeneration;
    const originSessionKey = props.sessionKey;
    const note = sessionApprovalNotes.get(params.approvalId) ?? "";
    sessionApprovals.set(params.approvalId, {
      status: "submitting",
      submittingAction: params.action,
      message: params.action === "approve" ? "正在提交批准请求…" : "正在提交驳回请求…",
    });
    requestUpdate();

    const outcome = await reviewInlineToolApproval(params.approvalId, params.action, note);
    if (generation !== _approvalGeneration) return;
    if (outcome.status === "approved") {
      sessionApprovalNotes.delete(params.approvalId);
      sessionApprovals.set(params.approvalId, {
        status: "approved",
        message: outcome.message,
        continued: false,
        continuing: false,
        continueUnknown: false,
        continueError: null,
      });
      if (params.continueAfter) {
        if (vs.historySession !== originSessionKey) {
          sessionApprovals.set(params.approvalId, {
            status: "approved",
            message: outcome.message,
            continued: false,
            continuing: false,
            continueUnknown: false,
            continueError: "审批已批准，但你已切换到其他会话，未向新会话自动发送续跑消息。",
          });
          showToast("审批已批准（已切离原会话，未自动续跑）", "info");
          requestUpdate();
          return;
        }
        if (!canCompose || !props.onSendMessage) {
          sessionApprovals.set(params.approvalId, {
            status: "approved",
            message: outcome.message,
            continued: false,
            continuing: false,
            continueUnknown: false,
            continueError: "审批已批准，但当前对话暂不可发送；请在连接恢复后点击「携带审批号继续执行」。",
          });
          showToast("审批已批准，当前对话未连接，请恢复后继续", "warning");
          requestUpdate();
          return;
        }
        try {
          const prompt = buildApprovalContinuePrompt(params.toolName, params.approvalId);
          const sendOutcome = normalizeSendOutcome(await props.onSendMessage(prompt, { restoreDraft: true }));
          if (generation !== _approvalGeneration) return;
          if (sendOutcome === "sent" || sendOutcome === "queued") {
            sessionApprovals.set(params.approvalId, {
              status: "approved",
              message: outcome.message,
              continued: true,
              continuing: false,
              continueUnknown: false,
              continueError: null,
            });
            showToast(
              sendOutcome === "queued"
                ? `审批 #${params.approvalId} 已批准，续跑已加入待发送队列`
                : `审批 #${params.approvalId} 已批准，已自动继续执行`,
              "success",
            );
          } else if (sendOutcome === "unconfirmed") {
            sessionApprovals.set(params.approvalId, {
              status: "approved",
              message: outcome.message,
              continued: false,
              continuing: false,
              continueUnknown: true,
              continueError: "审批已批准，但自动续跑回执未知，已禁止自动重放；请先核对会话是否已执行。",
            });
            showToast("审批已批准，但续跑回执未知，请先核对会话状态", "warning");
          } else {
            sessionApprovals.set(params.approvalId, {
              status: "approved",
              message: outcome.message,
              continued: false,
              continuing: false,
              continueUnknown: false,
              continueError: "审批已批准，但自动续跑未发送成功；请确认连接后点击「携带审批号继续执行」。",
            });
            showToast("审批已批准，但自动续跑未发送成功", "warning");
          }
        } catch {
          if (generation !== _approvalGeneration) return;
          sessionApprovals.set(params.approvalId, {
            status: "approved",
            message: outcome.message,
            continued: false,
            continuing: false,
            continueUnknown: false,
            continueError: "审批已批准，但自动续跑发送失败；可点击「携带审批号继续执行」继续。",
          });
          showToast("审批已批准，但自动续跑发送失败", "warning");
        }
      } else {
        showToast(`审批 #${params.approvalId} 已批准`, "success");
      }
      requestUpdate();
      return;
    }

    if (outcome.status === "rejected") {
      sessionApprovalNotes.delete(params.approvalId);
      sessionApprovals.set(params.approvalId, {
        status: "rejected",
        message: outcome.message,
      });
      showToast(`审批 #${params.approvalId} 已驳回`, "info");
      requestUpdate();
      return;
    }

    sessionApprovals.set(params.approvalId, {
      status: outcome.status,
      message: outcome.message,
    });
    if (outcome.status === "unknown") {
      showToast("审批回执未知，已禁止自动重放，请先核对审批状态", "warning");
    } else if (outcome.status === "stale") {
      showToast("该审批已处理、过期或已消费", "warning");
    } else {
      showToast(outcome.message, "error");
    }
    requestUpdate();
  };

  const handleReconcileApproval = async (approvalId: string) => {
    const existing = sessionApprovals.get(approvalId);
    if (existing?.checking) return;
    const generation = _approvalGeneration;
    const originSessionKey = props.sessionKey;
    sessionApprovals.set(approvalId, {
      ...(existing ?? { status: "unknown" as const }),
      status: "unknown",
      checking: true,
    });
    requestUpdate();

    const outcome = await reconcileUnknownApproval(approvalId);
    if (generation !== _approvalGeneration) return;
    sessionApprovals.set(approvalId, {
      status: outcome.status,
      message: outcome.message,
      checking: false,
    });
    if (vs.historySession === originSessionKey) {
      showToast(outcome.message, outcome.status === "idle" ? "info" : "warning");
    }
    requestUpdate();
  };

  const approvalContext: ToolCardApprovalContext = {
    canApprove: canApproveTools,
    canCompose,
    canIssueCredentialForTool: (toolName: CredentialRefToolName) => availableCredentialToolSet.has(toolName),
    getApprovalState: (approvalId: string, parsed: ParsedToolApproval): InlineApprovalRecord => {
      const local = sessionApprovals.get(approvalId);
      const settled = settledApprovals.get(approvalId);
      if (local && local.status === "submitting") return local;
      if (settled) {
        if (settled === "consumed") {
          return {
            status: "approved",
            continued: true,
            settledReason: "consumed",
            message: "该审批已在后续工具调用中消费执行。",
          };
        }
        if (settled === "rejected") {
          return {
            status: "rejected",
            settledReason: "rejected",
            message: "该审批已被驳回。",
          };
        }
        if (settled === "expired") {
          return {
            status: "expired",
            settledReason: "expired",
            message: "该审批已超过有效期，需重新发起操作。",
          };
        }
        if (settled === "unknown") {
          return {
            status: "unknown",
            settledReason: "unknown",
            message: "后续执行结果未知，请先核对目标资源状态与审计记录，切勿重放。",
          };
        }
        return {
          status: "stale",
          settledReason: "stale",
          message: "该审批已失效或不可继续使用。",
        };
      }
      if (local) return local;
      if (isApprovalExpired(parsed.expiresAt)) {
        return {
          status: "expired",
          message: "该审批已超过有效期，需要重新发起操作。",
        };
      }
      return { status: "idle" };
    },
    getApprovalNote: (approvalId: string) => sessionApprovalNotes.get(approvalId) ?? "",
    onApprovalNoteChange: (approvalId: string, note: string) => {
      sessionApprovalNotes.set(approvalId, note);
    },
    onReviewApproval: (params) => {
      void handleReviewApproval(params);
    },
    onContinueApproved: (params) => {
      void handleContinueApproved(params);
    },
    onReconcileApproval: (approvalId: string) => {
      void handleReconcileApproval(approvalId);
    },
    onOpenCredentialDialog: openCredentialDialog,
    resolveToolArgs: (card: ToolCard) => {
      if (card.args !== undefined) return card.args;
      return card.toolCallId ? toolArgsByCallId.get(card.toolCallId) : undefined;
    },
  };

  const handleCredentialIssued = (event: CustomEvent<CredentialIssuedEventDetail>) => {
    const detail = event.detail;
    const generation = _approvalGeneration;
    const originSessionKey = props.sessionKey;
    vs.credentialDialogOpen = false;
    vs.credentialDialogTool = "";
    const message = buildCredentialRefDraftMessage({
      toolName: detail.toolName,
      credentialRef: detail.credentialRef,
      expiresAt: detail.expiresAt,
    });
    const fallbackInsertToDraft = (toastMessage: string) => {
      if (generation !== _approvalGeneration || vs.historySession !== originSessionKey) return;
      const currentDraft = getDraft().trim();
      props.onDraftChange(currentDraft ? `${currentDraft}\n${message}` : message);
      showToast(toastMessage, "warning");
      requestUpdate();
    };
    if (detail.action === "send" && canCompose && props.onSendMessage) {
      void Promise.resolve(props.onSendMessage(message, { restoreDraft: true })).then(
        (rawOutcome) => {
          if (generation !== _approvalGeneration) return;
          const sendOutcome = normalizeSendOutcome(rawOutcome);
          if (sendOutcome === "sent" || sendOutcome === "queued") {
            if (vs.historySession === originSessionKey) {
              showToast(
                sendOutcome === "queued"
                  ? "已签发一次性凭据引用并加入待发送队列"
                  : "已签发一次性凭据引用并发送给助手",
                "success",
              );
            }
          } else if (sendOutcome === "unconfirmed") {
            fallbackInsertToDraft("发送回执未知，已将凭据引用保留至输入框，请先核对会话状态再决定是否重发");
          } else {
            fallbackInsertToDraft("自动发送未成功，已将凭据引用填入输入框");
          }
        },
        () => fallbackInsertToDraft("自动发送失败，已将凭据引用填入输入框"),
      );
      requestUpdate();
      return;
    }
    const currentDraft = getDraft().trim();
    const nextDraft = currentDraft ? `${currentDraft}\n${message}` : message;
    props.onDraftChange(nextDraft);
    showToast("已签发一次性凭据引用并填入输入框", "success");
    requestUpdate();
    const chat = (event.currentTarget as HTMLElement | null)?.closest(".chat");
    requestAnimationFrame(() => {
      chat?.querySelector<HTMLTextAreaElement>(".agent-chat__input textarea")?.focus();
    });
  };
  const turns = buildHistoryTurns(props.messages, messageKey).filter((turn) => !deleted.has(`group:user:${turn.key}`));
  const windowRange = historyWindow(turns, props.messages.length, vs.historySelection);
  const navigate = (turn: HistoryTurn) => {
    vs.historySelection = turn.key;
    vs.historyReading = true;
    vs.searchOpen = false;
    vs.searchQuery = "";
    requestUpdate();
  };
  const jumpFromButton = (event: Event, turn: HistoryTurn) => {
    const main = (event.currentTarget as HTMLElement).closest(".chat-main");
    void main?.querySelector<ChatHistoryNav>("chat-history-nav")?.navigate(turn);
  };
  const returnToLatest = (event: Event) => {
    const chat = (event.currentTarget as HTMLElement).closest(".chat");
    const thread = chat?.querySelector<HTMLElement>(".chat-thread");
    if (thread) delete thread.dataset.historyReading;
    vs.historySelection = null;
    vs.historyReading = false;
    requestUpdate();
    requestAnimationFrame(() => {
      if (vs.historySession !== props.sessionKey) return;
      if (thread) thread.scrollTop = thread.scrollHeight;
      props.onScrollToBottom?.();
    });
  };
  const chatItems = buildChatItems(props, windowRange.start, windowRange.end);
  syncToolCardExpansionState(props.sessionKey, chatItems, Boolean(props.autoExpandToolCalls));
  const expandedToolCards = getExpandedToolCards(props.sessionKey);
  const toggleToolCardExpanded = (toolCardId: string) => {
    expandedToolCards.set(toolCardId, !expandedToolCards.get(toolCardId));
    requestUpdate();
  };
  const isEmpty = chatItems.length === 0 && !props.loading;

  const thread = html`
    <div
      class="chat-thread"
      role="log"
      aria-live="polite"
      data-history-at-tail=${windowRange.next ? "false" : "true"}
      @scroll=${props.onChatScroll}
      @chat-history-reset=${() => { vs.historySelection = null; vs.historyReading = false; requestUpdate(); }}
      @chat-history-reached-tail=${() => { vs.historyReading = false; requestUpdate(); }}
      @click=${handleCodeBlockCopy}
    >
      <div class="chat-thread-inner">
        ${windowRange.previous ? html`<button class="btn-ghost" type="button" @click=${(event: Event) => jumpFromButton(event, windowRange.previous!)}>查看更早对话</button>` : nothing}
        ${props.loading
          ? html`
              <div class="chat-loading-skeleton" aria-label="正在加载对话">
                <div class="chat-line assistant">
                  <div class="chat-msg">
                    <div class="chat-bubble">
                      <div
                        class="skeleton skeleton-line skeleton-line--long"
                        style="margin-bottom: 8px"
                      ></div>
                      <div
                        class="skeleton skeleton-line skeleton-line--medium"
                        style="margin-bottom: 8px"
                      ></div>
                      <div class="skeleton skeleton-line skeleton-line--short"></div>
                    </div>
                  </div>
                </div>
                <div class="chat-line user" style="margin-top: 12px">
                  <div class="chat-msg">
                    <div class="chat-bubble">
                      <div class="skeleton skeleton-line skeleton-line--medium"></div>
                    </div>
                  </div>
                </div>
                <div class="chat-line assistant" style="margin-top: 12px">
                  <div class="chat-msg">
                    <div class="chat-bubble">
                      <div
                        class="skeleton skeleton-line skeleton-line--long"
                        style="margin-bottom: 8px"
                      ></div>
                      <div class="skeleton skeleton-line skeleton-line--short"></div>
                    </div>
                  </div>
                </div>
              </div>
            `
          : nothing}
        ${isEmpty && !vs.searchOpen ? renderWelcomeState(props, connectionLabel, requestUpdate) : nothing}
        ${isEmpty && vs.searchOpen
          ? html` <div class="agent-chat__empty">未找到匹配的消息</div> `
          : nothing}
        ${(() => {
          // Pre-compute tool-verified managed objects & alerts across the session so
          // settled assistant answers can render navigation chips without hallucinated IDs.
          const resourceCatalog = collectVerifiedResources(chatItems, props.messages);
          const expandedTurns = getExpandedTurnProcess(props.sessionKey);
          const toggleTurnOpen = (turnKey: string, currentOpen: boolean) => {
            expandedTurns.set(turnKey, !currentOpen);
            requestUpdate();
          };
          const renderFlowItem = (
            item: ChatItem | MessageGroup,
            itemOpts?: { suppressReasoning?: boolean; suppressBackLinks?: boolean },
          ) => {
            if (item.kind === "divider") {
              return html`
                <div class="chat-divider" role="separator" data-ts=${String(item.timestamp)}>
                  <span class="chat-divider__line"></span>
                  <span class="chat-divider__label">${item.label}</span>
                  <span class="chat-divider__line"></span>
                </div>
              `;
            }
            if (item.kind === "reading-indicator") {
              if (props.showThinking && props.thinkingText?.trim()) {
                return renderStreamingGroup(
                  "",
                  props.streamStartedAt ?? Date.now(),
                  props.onOpenSidebar,
                  assistantIdentity,
                  props.basePath,
                  props.thinkingText,
                  props.thinkingComplete ?? false,
                );
              }
              return renderReadingIndicatorGroup(assistantIdentity, props.basePath);
            }
            if (item.kind === "stream") {
              if (isHeartbeatAckText(item.text)) {
                return nothing;
              }
              return renderStreamingGroup(
                item.text,
                item.startedAt,
                props.onOpenSidebar,
                assistantIdentity,
                props.basePath,
                props.showThinking ? props.thinkingText : undefined,
                props.thinkingComplete ?? false,
              );
            }
            if (item.kind === "group") {
              if (deleted.has(item.key)) {
                return nothing;
              }
              return html`
                <div data-chat-turn=${item.role === "user" ? item.messages[0].key : nothing}>
                ${renderMessageGroup(item, {
                  onOpenSidebar: props.onOpenSidebar,
                  showReasoning: itemOpts?.suppressReasoning ? false : showReasoning,
                  showToolCalls: props.showToolCalls,
                  autoExpandToolCalls: Boolean(props.autoExpandToolCalls),
                  isToolMessageExpanded: (messageId: string) =>
                    expandedToolCards.get(messageId) ?? false,
                  onToggleToolMessageExpanded: (messageId: string) => {
                    expandedToolCards.set(messageId, !expandedToolCards.get(messageId));
                    requestUpdate();
                  },
                  isToolExpanded: (toolCardId: string) => expandedToolCards.get(toolCardId) ?? false,
                  onToggleToolExpanded: toggleToolCardExpanded,
                  onRequestUpdate: requestUpdate,
                  assistantName: props.assistantName,
                  assistantAvatar: assistantIdentity.avatar,
                  basePath: props.basePath,
                  localMediaPreviewRoots: props.localMediaPreviewRoots ?? [],
                  assistantAttachmentAuthToken: props.assistantAttachmentAuthToken ?? null,
                  canvasHostUrl: props.canvasHostUrl,
                  embedSandboxMode: props.embedSandboxMode ?? "scripts",
                  allowExternalEmbedUrls: props.allowExternalEmbedUrls ?? false,
                  contextWindow:
                    activeSession?.contextTokens ?? props.sessions?.defaults?.contextTokens ?? null,
                  backLinks:
                    itemOpts?.suppressBackLinks || item.isStreaming
                      ? undefined
                      : matchReferencedResources(item, resourceCatalog),
                  onDelete: () => {
                    deleted.delete(item.key);
                    deletion.undoKey = item.key;
                    requestUpdate();
                  },
                  approvalContext,
                })}
                </div>
              `;
            }
            return nothing;
          };

          const renderTurnProcessHeader = (summary: TurnProcessSummary, open: boolean) => {
            const dur = summary.durationMs ? formatTurnDuration(summary.durationMs) : "";
            const parts: string[] = [];
            if (summary.status === "stopped") parts.push("已停止");
            else if (summary.status === "failed") parts.push("执行异常");
            else if (summary.status === "approval") parts.push("等待审批");
            else parts.push(dur ? "已完成分析" : "已完成处理");
            if (summary.toolCount > 0) parts.push(`${summary.toolCount} 次工具调用`);
            else if (summary.thinkingCount > 0) parts.push("含思考过程");
            return html`
              <button
                type="button"
                class="dsh-turn-process"
                ?data-open=${open}
                data-status=${summary.status}
                data-turn-process=${summary.turnKey}
                data-turn-process-tool-calls=${String(summary.toolCount)}
                ?disabled=${!summary.foldable}
                aria-expanded=${summary.foldable ? String(open) : nothing}
                @click=${() => summary.foldable && toggleTurnOpen(summary.turnKey, open)}
              >
                <span class="dsh-turn-process__label">
                  ${parts.map((part, idx) => html`
                    ${idx > 0 ? html`<span class="dsh-turn-process__sep" aria-hidden="true">·</span>` : nothing}
                    <span>${part}</span>
                  `)}
                  ${dur
                    ? html`<span class="dsh-turn-process__sep" aria-hidden="true">·</span>
                        <span class="dsh-turn-process__duration">${dur}</span>`
                    : nothing}
                </span>
                ${summary.foldable
                  ? html`<span class="dsh-turn-process__chevron" aria-hidden="true">${icons['dsh-chevron']}</span>`
                  : nothing}
              </button>
            `;
          };

          const flowEntries = buildTurnFlowEntries(chatItems, {
            autoExpandToolCalls: Boolean(props.autoExpandToolCalls),
            isStreaming: Boolean(props.sending || props.stream !== null || (props.messageProjection && !props.messageProjection.terminal)),
            showReasoning,
          });

          return repeat(
            flowEntries,
            (entry) => entry.key,
            (entry) => {
              if (entry.kind === "item") {
                return renderFlowItem(entry.item);
              }
              const { summary } = entry;
              const open = !summary.foldable || (expandedTurns.get(summary.turnKey) ?? false);
              return html`
                <div class="dsh-turn-block" data-turn-block=${summary.turnKey} ?data-open=${open}>
                  ${renderTurnProcessHeader(summary, open)}
                  <div class="dsh-turn-block__process" ?hidden=${!open}>
                    ${summary.processItems.map((procItem) =>
                      renderFlowItem(procItem, { suppressBackLinks: true }),
                    )}
                  </div>
                  <div class="dsh-turn-block__answer">
                    ${summary.answerItems.map((ansItem) =>
                      renderFlowItem(ansItem, {
                        suppressReasoning: summary.suppressAnswerReasoning,
                      }),
                    )}
                  </div>
                </div>
              `;
            },
          );
      })()}
        <chat-running-status
          .active=${Boolean(props.canAbort || props.runId)}
          .holding=${Boolean(!props.canAbort && !props.runId && props.sending)}
          .startedAt=${props.streamStartedAt ?? null}
          .phase=${props.runtimePhase ?? null}
          .connected=${props.connected}
          .cancelRequested=${Boolean(props.cancelRequested)}
          .hasOutputAbove=${chatItems.length > 0}
        ></chat-running-status>
        ${windowRange.next ? html`<button class="btn-ghost" type="button" @click=${(event: Event) => jumpFromButton(event, windowRange.next!)}>查看后续对话</button>` : nothing}
      </div>
    </div>
  `;

  const handleKeyDown = (e: KeyboardEvent) => {
    // Slash menu navigation — arg mode
    if (vs.slashMenuOpen && vs.slashMenuMode === "args" && vs.slashMenuArgItems.length > 0) {
      const len = vs.slashMenuArgItems.length;
      switch (e.key) {
        case "ArrowDown":
          e.preventDefault();
          vs.slashMenuIndex = (vs.slashMenuIndex + 1) % len;
          requestUpdate();
          return;
        case "ArrowUp":
          e.preventDefault();
          vs.slashMenuIndex = (vs.slashMenuIndex - 1 + len) % len;
          requestUpdate();
          return;
        case "Tab":
          e.preventDefault();
          selectSlashArg(vs.slashMenuArgItems[vs.slashMenuIndex], props, requestUpdate, false);
          return;
        case "Enter":
          e.preventDefault();
          selectSlashArg(vs.slashMenuArgItems[vs.slashMenuIndex], props, requestUpdate, true);
          return;
        case "Escape":
          e.preventDefault();
          vs.slashMenuOpen = false;
          resetSlashMenuState();
          requestUpdate();
          return;
      }
    }

    // Slash menu navigation — command mode
    if (vs.slashMenuOpen && vs.slashMenuItems.length > 0) {
      const len = vs.slashMenuItems.length;
      switch (e.key) {
        case "ArrowDown":
          e.preventDefault();
          vs.slashMenuIndex = (vs.slashMenuIndex + 1) % len;
          requestUpdate();
          return;
        case "ArrowUp":
          e.preventDefault();
          vs.slashMenuIndex = (vs.slashMenuIndex - 1 + len) % len;
          requestUpdate();
          return;
        case "Tab":
          e.preventDefault();
          tabCompleteSlashCommand(vs.slashMenuItems[vs.slashMenuIndex], props, requestUpdate);
          return;
        case "Enter":
          e.preventDefault();
          selectSlashCommand(vs.slashMenuItems[vs.slashMenuIndex], props, requestUpdate);
          return;
        case "Escape":
          e.preventDefault();
          vs.slashMenuOpen = false;
          resetSlashMenuState();
          requestUpdate();
          return;
      }
    }

    if (e.key === "Escape" && props.sideResult && !vs.searchOpen) {
      e.preventDefault();
      props.onDismissSideResult?.();
      return;
    }

    // Input history (only when input is empty)
    if (!props.draft.trim()) {
      if (e.key === "ArrowUp") {
        const prev = inputHistory.up();
        if (prev !== null) {
          e.preventDefault();
          props.onDraftChange(prev);
        }
        return;
      }
      if (e.key === "ArrowDown") {
        const next = inputHistory.down();
        e.preventDefault();
        props.onDraftChange(next ?? "");
        return;
      }
    }

    // Cmd+F for search
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key === "f") {
      e.preventDefault();
      vs.searchOpen = !vs.searchOpen;
      if (!vs.searchOpen) {
        vs.searchQuery = "";
      }
      requestUpdate();
      return;
    }

    // Send on Enter (without shift)
    if (e.key === "Enter" && !e.shiftKey) {
      if (e.isComposing || e.keyCode === 229) {
        return;
      }
      if (!canCompose) {
        return;
      }
      e.preventDefault();
      if (props.draft.trim()) {
        inputHistory.push(props.draft);
      }
      props.onSend();
    }
  };

  const handleInput = (e: Event) => {
    const target = e.target as HTMLTextAreaElement;
    adjustTextareaHeight(target);
    updateSlashMenu(target.value, requestUpdate);
    inputHistory.reset();
    props.onDraftChange(target.value);
  };

  return html`
    <section
      class="card chat"
      @drop=${(e: DragEvent) => handleDrop(e, props)}
      @dragover=${(e: DragEvent) => e.preventDefault()}
    >
      <style>
        .connection-status { display: flex; align-items: center; gap: 8px; padding: 8px 16px; font-size: 12px; color: var(--muted); border-top: 1px solid var(--border); }
        .connection-status__dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; transition: background 300ms ease-out, box-shadow 300ms ease-out; }
        .connection-status__dot.connected { background: var(--ok); box-shadow: 0 0 0 4px color-mix(in srgb, var(--ok) 14%, transparent); }
        .connection-status__dot.disconnected { background: var(--danger); box-shadow: 0 0 0 4px color-mix(in srgb, var(--danger) 14%, transparent); }
        .connection-status__dot.connecting { background: var(--muted); box-shadow: 0 0 0 4px color-mix(in srgb, var(--muted) 14%, transparent); }
        .connection-status__reconnect { margin-left: auto; padding: 4px 12px; border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--bg-elevated); color: var(--text); font-size: var(--text-sm); font-weight: 600; cursor: pointer; transition: border-color 100ms ease, background 100ms ease, color 100ms ease; }
        .connection-status__reconnect:hover { border-color: var(--accent); background: var(--accent-subtle); color: var(--accent-text); }
      </style>
      ${[...new Set([props.error ?? props.lastError, props.disabledReason].filter(Boolean))].map(message => {
        if (message === ACCESS_EXPIRED_MESSAGE) {
          return html`
            <app-notice severity="warning" role="status">
              ${message}
              <button class="btn btn-ghost btn-sm" type="button" @click=${props.onReconnect ?? props.onRefresh}>立即重连</button>
            </app-notice>
          `;
        }
        if (message === CREDENTIALS_CHANGED_MESSAGE) {
          return html`<app-notice severity="info" role="status">${message}</app-notice>`;
        }
        return html`<app-notice severity="error" role="alert">${mapErrorMessage(message!)}</app-notice>`;
      })}
      ${props.receiptNotice ? html`<app-notice severity="warning" role="status">${props.receiptNotice}</app-notice>` : nothing}
      ${props.recoveryNotice && ![props.error, props.lastError, props.disabledReason].includes(props.recoveryNotice)
        ? html`<app-notice severity="warning" role="status" .dismissible=${!!props.onDismissRecoveryNotice}
            @dismiss=${props.onDismissRecoveryNotice}>${props.recoveryNotice}</app-notice>` : nothing}
      ${deletion.undoKey ? html`
        <app-notice severity="info" role="status" dismissible @dismiss=${() => {
          delete deletion.undoKey;
          requestUpdate();
        }}>
          消息已隐藏
          <button class="btn btn-ghost btn-sm" type="button" @click=${() => {
            if (deletion.undoKey) deleted.restore(deletion.undoKey);
            delete deletion.undoKey;
            requestUpdate();
          }}>撤销</button>
        </app-notice>
      ` : nothing}
      ${props.focusMode
        ? html`
            <button
              class="chat-focus-exit"
              type="button"
              @click=${props.onToggleFocusMode}
              aria-label="Exit focus mode"
              title="Exit focus mode"
            >
              ${icons['x']}
            </button>
          `
        : nothing}
      ${renderSearchBar(requestUpdate)} ${renderPinnedSection(props, pinned, requestUpdate)}

      <div class="chat-split-container ${sidebarOpen ? "chat-split-container--open" : ""}">
        <div
          class="chat-main ${turns.length && !props.loading && !vs.searchOpen ? "chat-main--history" : ""}"
          style="flex: ${sidebarOpen ? `0 0 ${splitRatio * 100}%` : "1 1 100%"}"
        >
          ${thread}
          <chat-history-nav .hidden=${!turns.length || props.loading || vs.searchOpen}
            .turns=${turns} .sessionKey=${props.sessionKey} .stream=${props.stream ?? ""} .onNavigate=${navigate}>
          </chat-history-nav>
          ${props.showNewMessages || vs.historyReading
            ? html`<button class="btn chat-new-messages" type="button" @click=${returnToLatest}>
                ${icons['arrow-down']} 回到最新
              </button>`
            : nothing}
        </div>

        ${sidebarOpen
          ? html`
              <resizable-divider
                .splitRatio=${splitRatio}
                @resize=${(e: CustomEvent) => props.onSplitRatioChange?.(e.detail.splitRatio)}
              ></resizable-divider>
              <div class="chat-sidebar">
                ${renderMarkdownSidebar({
                  content: props.sidebarContent ?? null,
                  error: props.sidebarError ?? null,
                  canvasHostUrl: props.canvasHostUrl,
                  embedSandboxMode: props.embedSandboxMode ?? "scripts",
                  allowExternalEmbedUrls: props.allowExternalEmbedUrls ?? false,
                  onClose: props.onCloseSidebar!,
                  onViewRawText: () => {
                    if (!props.sidebarContent || !props.onOpenSidebar) {
                      return;
                    }
                    if (props.sidebarContent.kind === "markdown") {
                      props.onOpenSidebar(
                        buildSidebarContent(`\`\`\`\n${props.sidebarContent.content}\n\`\`\``),
                      );
                      return;
                    }
                    if (props.sidebarContent.rawText?.trim()) {
                      props.onOpenSidebar(
                        buildSidebarContent(`\`\`\`json\n${props.sidebarContent.rawText}\n\`\`\``),
                      );
                    }
                  },
                })}
              </div>
            `
          : nothing}
      </div>

      ${props.queue.length
        ? html`
            <div class="chat-queue" role="status" aria-live="polite">
              <div class="chat-queue__title">消息队列（${props.queue.length}）</div>
              <div class="chat-queue__list">
                ${props.queue.map(
                  (item) => html`
                    <div class="chat-queue__item">
                      <div class="chat-queue__text">
                        ${item.unconfirmedMessageId ? "待核对回执 · " : nothing}
                        ${item.text ||
                        (item.attachments?.length ? `图片（${item.attachments.length}）` : "")}
                      </div>
                      <button
                        class="btn chat-queue__remove"
                        type="button"
                        aria-label="移除队列消息"
                        @click=${() => props.onQueueRemove(item.id)}
                      >
                        ${icons['x']}
                      </button>
                    </div>
                  `,
                )}
              </div>
            </div>
          `
        : nothing}
      ${renderSideResult(props.sideResult, props.onDismissSideResult)}
      ${renderFallbackIndicator(props.fallbackStatus)}
      ${renderCompactionIndicator(props.compactionStatus)}
      ${renderContextNotice(activeSession, props.sessions?.defaults?.contextTokens ?? null)}

      <!-- Input bar -->
      <div class="agent-chat__input">
        ${canCompose ? renderSlashMenu(requestUpdate, props) : nothing} ${renderAttachmentPreview(props)}

        <input
          type="file"
          accept=${CHAT_ATTACHMENT_ACCEPT}
          multiple
          class="agent-chat__file-input"
          ?disabled=${!canCompose}
          @change=${(e: Event) => handleFileSelect(e, props)}
        />

        <textarea
          ${ref(textareaRefCallback)}
          .value=${props.draft}
          dir=${detectTextDirection(props.draft)}
          ?disabled=${!canCompose}
          @keydown=${handleKeyDown}
          @input=${handleInput}
          @paste=${(e: ClipboardEvent) => handlePaste(e, props)}
          aria-label="对话消息"
          placeholder=${placeholder}
          rows="1"
        ></textarea>

        <div class="agent-chat__toolbar">
          <div class="agent-chat__toolbar-left">
            <button
              class="agent-chat__input-btn"
              type="button"
              @click=${() => {
                document.querySelector<HTMLInputElement>(".agent-chat__file-input")?.click();
              }}
              title="添加附件"
              aria-label="添加附件"
              ?disabled=${!canCompose}
            >
              ${icons['paperclip']}
            </button>
            ${availableCredentialTools.length > 0
              ? html`
                  <button
                    class="agent-chat__input-btn ${vs.credentialDialogOpen ? "agent-chat__input-btn--active" : ""}"
                    type="button"
                    data-chat-credential-trigger
                    @click=${() => openCredentialDialog()}
                    title="安全签发一次性凭据引用（credential_ref）"
                    aria-label="安全签发一次性凭据引用"
                    ?disabled=${!canCompose}
                  >
                    ${icons['lock']}
                  </button>
                `
              : nothing}
            ${tokens ? html`<span class="agent-chat__token-count">${tokens}</span>` : nothing}
          </div>

          <div class="agent-chat__toolbar-right">
            ${props.composerSelectors ?? nothing}
            ${nothing /* search hidden for now */}
            <button
              class="btn btn--ghost"
              @click=${() => exportMarkdown(props)}
              title="导出对话"
              aria-label="导出对话"
              ?disabled=${props.messages.length === 0}
            >
              ${icons['download']}
            </button>

            ${canAbort
              ? html`
                  <button
                    class="chat-send-btn chat-send-btn--stop"
                    @click=${props.onAbort}
                    .disabled=${Boolean(props.cancelRequested) || !canCompose}
                    title=${props.cancelRequested ? '取消请求已发送' : '停止生成'}
                    aria-label=${props.cancelRequested ? '等待取消确认' : '停止生成'}
                  >
                    ${icons['stop']}
                  </button>
                `
              : html`
                  <button
                    class="chat-send-btn"
                    @click=${() => {
                      if (props.draft.trim()) {
                        inputHistory.push(props.draft);
                      }
                      props.onSend();
                    }}
                    ?disabled=${!canCompose || props.sending}
                    title=${isBusy ? "加入待发送队列" : "发送消息"}
                    aria-label=${isBusy ? "加入待发送队列" : "发送消息"}
                  >
                    ${icons['send']}
                  </button>
                `}
          </div>
        </div>
      </div>

      ${renderConnectionStatus(props, connectionLabel)}

      <chat-credential-dialog
        .open=${vs.credentialDialogOpen}
        .availableTools=${availableCredentialTools}
        .preferredToolName=${vs.credentialDialogTool}
        .canSend=${canCompose && Boolean(props.onSendMessage)}
        @app-dialog-close=${closeCredentialDialog}
        @chat-credential-issued=${handleCredentialIssued}
      ></chat-credential-dialog>
    </section>
  `;
}

function groupMessages(items: ChatItem[]): Array<ChatItem | MessageGroup> {
  const result: Array<ChatItem | MessageGroup> = [];
  let currentGroup: MessageGroup | null = null;

  for (const item of items) {
    if (item.kind !== "message") {
      if (currentGroup) {
        result.push(currentGroup);
        currentGroup = null;
      }
      result.push(item);
      continue;
    }

    const normalized = normalizeMessage(item.message);
    const role = normalizeRoleForGrouping(normalized.role);
    const senderLabel = role.toLowerCase() === "user" ? (normalized.senderLabel ?? null) : null;
    const timestamp = normalized.timestamp || Date.now();

    if (
      !currentGroup ||
      role === "user" ||
      currentGroup.role !== role ||
      (role.toLowerCase() === "user" && currentGroup.senderLabel !== senderLabel)
    ) {
      if (currentGroup) {
        result.push(currentGroup);
      }
      currentGroup = {
        kind: "group",
        key:
          role === "assistant" && item.key.startsWith("assistant-run:")
            ? item.key
            : `group:${role}:${item.key}`,
        role,
        senderLabel,
        messages: [{ message: item.message, key: item.key }],
        timestamp,
        isStreaming: Boolean((item.message as Record<string, unknown>).isStreaming),
      };
    } else {
      currentGroup.messages.push({ message: item.message, key: item.key });
      currentGroup.isStreaming = Boolean((item.message as Record<string, unknown>).isStreaming);
    }
  }

  if (currentGroup) {
    result.push(currentGroup);
  }
  return result;
}

type HistoryItemsMemo = {
  historyRef: unknown[];
  historyLen: number;
  historyStart: number;
  historyEnd: number;
  projectionRunId: string | null;
  showToolCalls: boolean;
  searchKey: string;
  items: ChatItem[];
};
let historyItemsMemo: HistoryItemsMemo | null = null;

function buildChatItems(props: ChatProps, historyStart: number, historyEnd: number): Array<ChatItem | MessageGroup> {
  const history = Array.isArray(props.messages) ? props.messages : [];
  const tools = Array.isArray(props.toolMessages) ? props.toolMessages : [];
  const projectionRunId = historyEnd === history.length && props.messageProjection ? props.messageProjection.runId : null;
  const searchKey = vs.searchOpen ? vs.searchQuery.trim() : "";
  const showToolCalls = Boolean(props.showToolCalls);
  let items: ChatItem[];
  if (
    historyItemsMemo &&
    historyItemsMemo.historyRef === history &&
    historyItemsMemo.historyLen === history.length &&
    historyItemsMemo.historyStart === historyStart &&
    historyItemsMemo.historyEnd === historyEnd &&
    historyItemsMemo.projectionRunId === projectionRunId &&
    historyItemsMemo.showToolCalls === showToolCalls &&
    historyItemsMemo.searchKey === searchKey
  ) {
    items = historyItemsMemo.items.slice();
  } else {
    items = [];
    const toolOutputs = messagePartsToolOutputs(history.slice(historyStart, historyEnd));
    for (let i = historyStart; i < historyEnd; i++) {
      const msg = history[i];
      const record = msg as { runId?: string; messageParts?: { runId?: string } };
      if (projectionRunId && (record.runId ?? record.messageParts?.runId) === projectionRunId
        && (msg as { role?: string }).role !== 'user') continue;
      // Apply search filter if active
      if (searchKey && !messageMatchesSearchQuery(msg, searchKey)) {
        continue;
      }

      const rows = messagePartsRenderRows(msg, toolOutputs) ?? [{ partId: null, message: msg }];
      for (const row of rows) {
        if (!showToolCalls && normalizeMessage(row.message).role.toLowerCase() === 'toolresult') continue;
        items.push({ kind: 'message', key: row.partId ? `part:${row.partId}` : messageKey(msg, i), message: row.message });
      }
    }
    historyItemsMemo = {
      historyRef: history,
      historyLen: history.length,
      historyStart,
      historyEnd,
      projectionRunId,
      showToolCalls,
      searchKey,
      items: items.slice(),
    };
  }
  // Streaming belongs only to the latest segment, never to a historical turn.
  if (historyEnd < history.length) return groupMessages(items);
  if (props.messageProjection) {
    const projection = props.messageProjection;
    const messages = new Map<string, Record<string, unknown>>();
    for (const row of projection.parts) {
      if (row.part.status === 'discarded') continue;
      let message = messages.get(row.messageId);
      if (!message) {
        const saved = history.find(m => (m as { id?: string }).id === (row.factMessageId ?? row.messageId)) as Record<string, unknown> | undefined;
        message = { ...saved, id: row.messageId, role: 'assistant', runId: projection.runId,
          timestamp: saved?.timestamp ?? props.streamStartedAt ?? 0,
          messageParts: { version: 1, id: row.messageId, role: 'assistant', runId: projection.runId, source: 'fact', status: 'partial',
            projectionMessageId: row.messageId, parts: [], legacy: { id: row.messageId, role: 'assistant', content: '' } } };
        messages.set(row.messageId, message);
      }
      (message.messageParts as { parts: unknown[] }).parts.push(row.part);
    }
    const projectionToolOutputs = messagePartsToolOutputs([...messages.values()]);
    for (const message of messages.values()) {
      for (const row of messagePartsRenderRows(message, projectionToolOutputs) ?? []) {
        if (!props.showToolCalls && (row.message as { toolCallId?: string }).toolCallId) continue;
        row.message.isStreaming = !projection.terminal;
        items.push({ kind: 'message', key: `part:${row.partId}`, message: row.message });
      }
    }
    // Incomplete parameters remain process feedback and never a successful tool card.
    let hasVisibleProjectionRow = false;
    for (const row of projection.parts) {
      if (row.part.status !== 'discarded') hasVisibleProjectionRow = true;
      if (row.part.type === 'tool_input' && row.part.status !== 'discarded'
        && !projection.parts.some(p => p.part.type === 'tool_call' && p.part.call.id === (row.part as { toolCallId: string }).toolCallId)) {
        items.push({ kind: 'message', key: `part:${row.part.id}`, message: { role: 'assistant', content: `${row.part.name ?? '工具'}：正在生成参数（尚未执行）` } });
      }
    }
    if (!hasVisibleProjectionRow && !projection.terminal) {
      items.push({ kind: "reading-indicator", key: `assistant-run:${projection.runId}:waiting` });
    }
    return groupMessages(items);
  }
  const liftedCanvasSources = tools
    .map((tool) => extractChatMessagePreview(tool))
    .filter((entry) => Boolean(entry)) as Array<{
    preview: Extract<NonNullable<ToolCard["preview"]>, { kind: "canvas" }>;
    text: string | null;
    timestamp: number | null;
  }>;
  for (const liftedCanvasSource of liftedCanvasSources) {
    const assistantIndex = findNearestAssistantMessageIndex(items, liftedCanvasSource.timestamp);
    if (assistantIndex == null) {
      continue;
    }
    const item = items[assistantIndex];
    if (!item || item.kind !== "message") {
      continue;
    }
    items[assistantIndex] = {
      ...item,
      message: appendCanvasBlockToAssistantMessage(
        item.message as Record<string, unknown>,
        liftedCanvasSource.preview,
        liftedCanvasSource.text,
      ),
    };
  }
  // Interleave stream segments and tool cards in order. Each segment
  // contains text that was streaming before the corresponding tool started.
  // This ensures correct visual ordering: text → tool → text → tool → ...
  const segments = props.streamSegments ?? [];
  for (let i = 0; i < tools.length; i++) {
    const matching = segments.filter((segment, index) => {
      const boundary = (segment as { beforeToolCallId?: string }).beforeToolCallId;
      return boundary ? boundary === (tools[i] as Record<string, unknown>).toolCallId : index === i;
    });
    for (const segment of matching) {
      if (segment.text.trim()) items.push({ kind: 'stream' as const,
        key: `stream-seg:${props.sessionKey}:${(segment as { partId?: string }).partId ?? segments.indexOf(segment)}`,
        text: segment.text, startedAt: segment.ts });
    }
    if (props.showToolCalls) items.push({ kind: 'message', key: messageKey(tools[i], i + history.length), message: tools[i] });
  }
  for (let i = tools.length; i < segments.length; i++) {
    const segment = segments[i];
    if (!(segment as { beforeToolCallId?: string }).beforeToolCallId && segment.text.trim()) {
      items.push({ kind: 'stream' as const, key: `stream-seg:${props.sessionKey}:${i}`, text: segment.text, startedAt: segment.ts });
    }
  }

  if (props.stream !== null) {
    const key = props.runId
      ? `assistant-run:${props.runId}`
      : `stream:${props.sessionKey}:${props.streamStartedAt ?? "live"}`;
    if (props.stream.trim().length > 0) {
      items.push({
        kind: "stream",
        key,
        text: props.stream,
        startedAt: props.streamStartedAt ?? Date.now(),
      });
    } else {
      items.push({ kind: "reading-indicator", key });
    }
  }

  const result = groupMessages(items);
  return result;
}

function messageKey(message: unknown, index: number): string {
  const m = message as Record<string, unknown>;
  const toolCallId = typeof m.toolCallId === "string" ? m.toolCallId : "";
  if (toolCallId) {
    const role = typeof m.role === "string" ? m.role : "unknown";
    const id = typeof m.id === "string" ? m.id : "";
    if (id) {
      return `tool:${role}:${toolCallId}:${id}`;
    }
    const messageId = typeof m.messageId === "string" ? m.messageId : "";
    if (messageId) {
      return `tool:${role}:${toolCallId}:${messageId}`;
    }
    const timestamp = typeof m.timestamp === "number" ? m.timestamp : null;
    if (timestamp != null) {
      return `tool:${role}:${toolCallId}:${timestamp}:${index}`;
    }
    return `tool:${role}:${toolCallId}:${index}`;
  }
  const id = typeof m.id === "string" ? m.id : "";
  if (id) {
    return `msg:${id}`;
  }
  const messageId = typeof m.messageId === "string" ? m.messageId : "";
  if (messageId) {
    return `msg:${messageId}`;
  }
  const runId = typeof m.runId === "string" ? m.runId : "";
  const role = typeof m.role === "string" ? m.role : "unknown";
  if (runId && normalizeRoleForGrouping(role) === "assistant") {
    return `assistant-run:${runId}`;
  }
  const timestamp = typeof m.timestamp === "number" ? m.timestamp : null;
  if (timestamp != null) {
    return `msg:${role}:${timestamp}:${index}`;
  }
  return `msg:${role}:${index}`;
}
