import { subscribeBranding } from "../../src/branding.js";
import { html, nothing, type TemplateResult } from "lit";
import { ref } from "lit/directives/ref.js";
import { repeat } from "lit/directives/repeat.js";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import { MAX_CHAT_MESSAGE_CHARS, type ChatSendOutcome } from "../app-chat.ts";
import { DEFAULT_ASSISTANT_NAME } from "../assistant-identity.ts";
import {
  CHAT_ATTACHMENT_ACCEPT,
  MAX_CHAT_ATTACHMENT_BYTES,
  MAX_CHAT_ATTACHMENTS,
  isSupportedChatAttachmentMimeType,
} from "../chat/attachment-support.ts";
import { DeletedMessages } from "../chat/deleted-messages.ts";
import { exportChatMarkdown } from "../chat/export.ts";
import { apiClient, authFetch } from "../../../api/index.js";
import {
  renderMessageGroup,
  renderReadingIndicatorGroup,
} from "../chat/grouped-render.ts";
import { InputHistory } from "../chat/input-history.ts";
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
import { buildSidebarContent, extractToolCards, type ToolCardApprovalContext } from "../chat/tool-cards.ts";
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

const ERROR_MESSAGES: Record<string, string> = {
  provider_error: "AI 服务暂时不可用，请稍后重试",
  timeout: "响应超时，请重试",
  rate_limit: "请求过于频繁，请稍后再试",
  authentication_error: "模型认证失败，请检查 API Key 和提供商配置",
  canonical_capacity_exceeded:
    "本轮结果超出会话保存容量，未能保存。如果本轮仅执行了只读查询，可以在当前对话缩小查询范围或换个问题继续。",
  tool_settlement_unknown:
    "工具执行结果尚未确认。请先查看目标资源状态或审计记录，确认操作是否已经生效，再决定下一步。",
  output_limit: "本轮模型输出达到长度上限，内容可能不完整，请让助手继续或拆分任务。",
  model_repetition_loop: "检测到模型输出陷入重复循环，本轮任务已自动中止，请重试或换一种表达方式。",
  unresolved_tool_calls: "存在未完成的工具调用，请刷新会话后核对执行状态再继续。",
  recovery_limit: "模型或上游服务连续异常，已达到最大自动恢复次数，请稍后重试。",
  context_rapid_refill: "上下文在短时间内反复触及容量上限，建议压缩上下文或开启新会话。",
  context_unrecoverable: "当前会话上下文已超出模型最大容量且无法自动压缩，请尝试压缩上下文或开启新会话后继续。",
  context_overflow: "当前会话上下文超出模型窗口限制，请压缩上下文或开启新会话后继续。",
  no_progress: "任务多轮未取得有效进展，已自动暂停，请补充更具体的目标或调整指令。",
  run_concurrency_limit: "当前并发运行任务数已达上限，请等待已有任务完成后再试。",
  message_too_large: "单条消息超过长度限制（最多 32,000 字符），请精简或分段发送。",
  protocol_v2_invalid: "消息请求格式无效，请刷新页面后重试。",
  stream_anchor_unavailable: "流式恢复锚点暂不可用，请刷新会话查看已保存内容。",
  model_request_timeout: "模型响应超时，请稍后重试或适当调低推理等级。",
  model_idle_timeout: "模型长时间未返回新内容，已中止等待，请重试。",
  tool_timeout: "工具执行超时，请核对目标资源状态后缩小范围重试。",
  attachment_unsupported: "当前模型不支持图片输入，请切换到支持视觉的模型。",
  attachment_unsupported_mime: "仅支持 PNG、JPEG、WebP、GIF 格式的图片。",
  attachment_too_large: "单张图片大小不能超过 5 MB，请压缩后重试。",
  attachment_unavailable: "图片附件已过期或不存在，请重新添加图片后再发送。",
  attachment_invalid: "图片附件内容无效或已损坏，请重新选择图片。",
  "agent run ended: max_iterations": "单轮任务已达到最大执行步数上限，请分步下达指令或开启新会话继续。",
  "[no response — task may have completed.]": "本轮未返回文本回复，相关操作可能已完成，请核对执行结果。",
};

export function mapErrorMessage(error: string): string {
  const trimmed = error.trim();
  const code =
    trimmed === "Interrupted tool intent requires reconciliation"
      ? "tool_settlement_unknown"
      : trimmed.toLowerCase();
  if (Object.hasOwn(ERROR_MESSAGES, code)) return ERROR_MESSAGES[code];
  if (code === "summary rejected: incomplete") {
    return "对话历史过长，自动压缩上下文时模型输出被截断，本轮任务已暂停。请重试或开启新会话后继续。";
  }
  if (code.startsWith("summary rejected:")) {
    return "对话历史过长，自动压缩上下文失败，本轮任务已暂停。请重试或开启新会话后继续。";
  }
  if (code.startsWith("agent run ended:")) {
    return "本轮任务因达到运行限制而中止，请核对已执行结果后分步继续或开启新会话。";
  }
  return error;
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
  messages: unknown[];
  sideResult?: ChatSideResult | null;
  sideResultTerminalRuns?: Set<string>;
  runId?: string | null;
  runtimePhase?: import("../../../../../packages/agent-core/src/message-projection.ts").RunPhase | null;
  cancelRequested?: boolean;
  messageProjection?: import("../../../../../packages/agent-core/src/message-projection.ts").MessageProjection | null;
  stream: string | null;
  streamStartedAt: number | null;
  assistantAvatarUrl?: string | null;
  draft: string;
  queue: ChatQueueItem[];
  connected: boolean;
  canSend: boolean;
  disabledReason: string | null;
  error: string | null;
  lastError: string | null;
  receiptNotice?: string | null;
  onRetryReceiptNotice?: () => void;
  onDismissReceiptNotice?: () => void;
  recoveryNotice?: string | null;
  onDismissRecoveryNotice?: () => void;
  linkedInvestigationId?: string | null;
  linkedInvestigationSource?: "alert" | "manual" | null;
  onOpenInvestigation?: (investigationId: string) => void;
  sessions: SessionsListResult | null;
  focusMode: boolean;
  sidebarOpen?: boolean;
  sidebarContent?: SidebarContent | null;
  sidebarError?: string | null;
  splitRatio?: number;
  assistantName: string;
  assistantAvatar: string | null;
  canvasHostUrl?: string | null;
  embedSandboxMode?: EmbedSandboxMode;
  allowExternalEmbedUrls?: boolean;
  basePath?: string;
  localMediaPreviewRoots?: string[];
  assistantAttachmentAuthToken?: string | null;
  composerSelectors?: TemplateResult;
  showNewMessages?: boolean;
  newMessagesBelow?: boolean;
  manualRefreshInFlight?: boolean;
  autoExpandToolCalls?: boolean;
  attachments?: ChatAttachment[];
  readAttachments?: () => ChatAttachment[];
  onAttachmentsChange?: (next: ChatAttachment[]) => void;
  onRefresh: () => void;
  onReconnect?: () => void;
  onToggleFocusMode: () => void;
  onChatScroll?: (event: Event) => void;
  onAbort?: () => void;
  onQueueRemove: (id: string) => void;
  onNewSession: () => void;
  onCompact?: () => void;
  onOpenSidebar?: (content: SidebarContent) => void;
  onCloseSidebar?: () => void;
  onSplitRatioChange?: (ratio: number) => void;
  onDraftChange: (next: string) => void;
  getDraft?: () => string;
  onSend: () => void;
  onSendMessage?: (
    message: string,
    opts?: { restoreDraft?: boolean },
  ) => Promise<ChatSendOutcome | void> | ChatSendOutcome | void;
  onDismissSideResult?: () => void;
  onScrollToBottom?: () => void;
  onRequestUpdate?: () => void;
  permissions?: Set<string>;
  agentsList?: unknown;
  currentAgentId?: string;
  onAgentChange?: (agentId: string) => void;
  hello?: Record<string, unknown> | null;
  settings?: unknown;
  modelCatalog?: unknown[];
  modelsLoading?: boolean;
  modelOverrides?: Record<string, unknown>;
  supportsVision?: boolean;
};

type ChatDeletion = { store: DeletedMessages; undoKey?: string };

// Persistent instances keyed by session
const inputHistories = new Map<string, InputHistory>();
const pinnedMessagesMap = new Map<string, PinnedMessages>();
const deletedMessagesMap = new Map<string, ChatDeletion>();
const expandedToolCardsBySession = new Map<string, Map<string, boolean>>();
const initializedToolCardsBySession = new Map<string, Set<string>>();
const lastAutoExpandPrefBySession = new Map<string, boolean>();
const expandedTurnProcessBySession = new Map<string, Map<string, boolean>>();
const inlineApprovalsBySession = new Map<string, Map<string, InlineApprovalRecord>>();
const approvalNotesBySession = new Map<string, Map<string, string>>();
let lastDeletedRefreshSession: string | null = null;
let activeDeletedMessages: { store: DeletedMessages; requestUpdate: () => void } | null = null;

function handleDeletedMessagesStorage(event: StorageEvent) {
  const active = activeDeletedMessages;
  if (!active || !active.store.handlesStorageKey(event.key)) return;
  active.store.refresh();
  active.requestUpdate();
}

// Agent greeting cache — fetched once per auth identity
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
  for (const cache of [
    inputHistories,
    pinnedMessagesMap,
    deletedMessagesMap,
    expandedToolCardsBySession,
    initializedToolCardsBySession,
    lastAutoExpandPrefBySession,
    expandedTurnProcessBySession,
    inlineApprovalsBySession,
    approvalNotesBySession,
  ]) {
    cache.clear();
  }
  lastDeletedRefreshSession = null;
  historyItemsMemo = null;
  _agentGreeting = null;
  _agentGreetingPending = false;
  _agentGreetingAttempted = false;
  _greetingIdentity = null;
  _greetingGeneration++;
  _approvalGeneration++;
}

function syncGreetingIdentity() {
  const identity = apiClient.getToken();
  if (identity !== _greetingIdentity) {
    _greetingIdentity = identity;
    _greetingGeneration++;
    _agentGreeting = null;
    _agentGreetingPending = false;
    _agentGreetingAttempted = false;
  }
}

async function fetchAgentGreeting(requestUpdate: () => void): Promise<void> {
  if (_agentGreetingAttempted || _agentGreetingPending) return;
  _agentGreetingAttempted = true;
  _agentGreetingPending = true;
  const generation = _greetingGeneration;
  const identity = _greetingIdentity;
  try {
    const res = await authFetch("/api/chat/greeting", {
      headers: { "Content-Type": "application/json" },
    });
    if (res.ok) {
      const data = await res.json();
      if (generation === _greetingGeneration && identity === apiClient.getToken()) {
        _agentGreeting = data.greeting || null;
      }
    }
  } catch {
    // Greeting is cosmetic.
  } finally {
    if (generation === _greetingGeneration) _agentGreetingPending = false;
    requestUpdate();
  }
}

function buildProjectionMessages(
  projection: import("../../../../../packages/agent-core/src/message-projection.ts").MessageProjection,
  history: unknown[],
  streamStartedAt: number | null,
): Record<string, unknown>[] {
  const messages = new Map<string, Record<string, unknown>>();
  for (const row of projection.parts) {
    if (row.part.status === "discarded") continue;
    let message = messages.get(row.messageId);
    if (!message) {
      const saved = history.find((m) => (m as { id?: string }).id === (row.factMessageId ?? row.messageId)) as Record<string, unknown> | undefined;
      message = {
        ...saved,
        id: row.messageId,
        role: "assistant",
        runId: projection.runId,
        timestamp: saved?.timestamp ?? streamStartedAt ?? 0,
        messageParts: {
          version: 1,
          id: row.messageId,
          role: "assistant",
          runId: projection.runId,
          source: "fact",
          status: "partial",
          projectionMessageId: row.messageId,
          parts: [],
        },
      };
      messages.set(row.messageId, message);
    }
    (message.messageParts as { parts: unknown[] }).parts.push(row.part);
  }
  return [...messages.values()];
}

function collectSessionToolContext(
  messages: unknown[],
  projection?: import("../../../../../packages/agent-core/src/message-projection.ts").MessageProjection | null,
  streamStartedAt: number | null = null,
): {
  settledApprovals: Map<string, SettledApprovalStatus>;
  toolArgsByCallId: Map<string, unknown>;
} {
  const allCards: ToolCard[] = [];
  const toolArgsByCallId = new Map<string, unknown>();
  const scan = (list: unknown[], prefix: string) => {
    for (let i = 0; i < list.length; i++) {
      for (const card of extractToolCards(list[i], `${prefix}-${i}`)) {
        allCards.push(card);
        if (card.args !== undefined && card.toolCallId) {
          toolArgsByCallId.set(card.toolCallId, card.args);
        }
      }
    }
  };
  scan(messages, "msg");
  if (projection) {
    const projected = buildProjectionMessages(projection, messages, streamStartedAt);
    const toolOutputs = messagePartsToolOutputs(projected);
    const projectedRows: unknown[] = [];
    for (const msg of projected) {
      for (const row of messagePartsRenderRows(msg, toolOutputs) ?? []) projectedRows.push(row.message);
    }
    scan(projectedRows, "proj");
  }
  return {
    settledApprovals: collectSettledApprovalsFromCards(allCards, toolArgsByCallId),
    toolArgsByCallId,
  };
}

const lastSizedTextareaValue = new WeakMap<HTMLTextAreaElement, string>();
function textareaRefCallback(el: Element | undefined) {
  if (!(el instanceof HTMLTextAreaElement) || lastSizedTextareaValue.get(el) === el.value) return;
  lastSizedTextareaValue.set(el, el.value);
  adjustTextareaHeight(el);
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
  const commands = new Map(SLASH_COMMANDS.map((command) => [command.name, command]));
  vs.slashMenuItems = vs.slashMenuItems.map((command) => commands.get(command.name) ?? command);
  if (vs.slashMenuCommand) {
    vs.slashMenuCommand = commands.get(vs.slashMenuCommand.name) ?? vs.slashMenuCommand;
  }
});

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
  const expanded = getOrCreateSessionCacheValue(expandedToolCardsBySession, sessionKey, () => new Map());
  const initialized = getOrCreateSessionCacheValue(initializedToolCardsBySession, sessionKey, () => new Set());
  const previousAutoExpand = lastAutoExpandPrefBySession.get(sessionKey) ?? false;
  const currentToolCardIds = new Set<string>();
  const ensureDisclosure = (id: string) => {
    currentToolCardIds.add(id);
    if (!initialized.has(id)) {
      expanded.set(id, autoExpandToolCalls);
      initialized.add(id);
    }
  };
  for (const item of items) {
    if (item.kind !== "group") continue;
    for (const entry of item.messages) {
      const cards = extractToolCards(entry.message, entry.key);
      for (let i = 0; i < cards.length; i++) ensureDisclosure(`${entry.key}:toolcard:${i}`);
      const record = entry.message as Record<string, unknown>;
      const role = typeof record.role === "string" ? record.role : "unknown";
      const roleLower = role.toLowerCase();
      const isToolMessage =
        isToolResultMessage(entry.message) ||
        normalizeRoleForGrouping(role) === "tool" ||
        roleLower === "toolresult" ||
        roleLower === "tool_result" ||
        typeof record.toolCallId === "string" ||
        typeof record.tool_call_id === "string";
      if (isToolMessage) ensureDisclosure(`toolmsg:${entry.key}`);
    }
  }
  if (autoExpandToolCalls && !previousAutoExpand) {
    for (const id of currentToolCardIds) expanded.set(id, true);
  }
  lastAutoExpandPrefBySession.set(sessionKey, autoExpandToolCalls);
}

function renderSideResult(
  sideResult: ChatSideResult | null | undefined,
  onDismiss?: () => void,
): TemplateResult | typeof nothing {
  if (!sideResult) return nothing;
  return html`
    <section
      class=${`chat-side-result ${sideResult.isError ? "chat-side-result--error" : ""}`}
      role="status"
      aria-live="polite"
      aria-label="BTW side result"
    >
      <div class="chat-side-result__header">
        <div class="chat-side-result__label-row">
          <span class="chat-side-result__label">旁路问答</span>
          <span class="chat-side-result__meta">不保存至对话历史</span>
        </div>
        <button
          class="btn chat-side-result__dismiss"
          type="button"
          aria-label="关闭旁路问答结果"
          title="关闭"
          @click=${() => onDismiss?.()}
        >${icons["x"]}</button>
      </div>
      <div class="chat-side-result__question">${sideResult.question}</div>
      <div class="chat-side-result__body" dir=${detectTextDirection(sideResult.text)}>
        ${unsafeHTML(toSanitizedMarkdownHtml(sideResult.text))}
      </div>
    </section>
  `;
}

function parseHexRgb(hex: string): [number, number, number] | null {
  const h = hex.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(h)) return null;
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

let cachedThemeNoticeColors: { warnRgb: [number, number, number]; dangerRgb: [number, number, number] } | null = null;
function getThemeNoticeColors() {
  if (cachedThemeNoticeColors) return cachedThemeNoticeColors;
  const rootStyle = getComputedStyle(document.documentElement);
  cachedThemeNoticeColors = {
    warnRgb: parseHexRgb(rootStyle.getPropertyValue("--warn").trim() || "#f59e0b") ?? [245, 158, 11],
    dangerRgb: parseHexRgb(rootStyle.getPropertyValue("--danger").trim() || "#ef4444") ?? [239, 68, 68],
  };
  return cachedThemeNoticeColors;
}

function formatTokensCompact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(n);
}

function renderContextNotice(
  session: GatewaySessionRow | undefined,
  defaultContextTokens: number | null,
  actions: { canCompact: boolean; onCompact?: () => void; onNewSession: () => void },
) {
  if (session?.lastPromptTokensFresh === false) return nothing;
  const used = session?.lastPromptTokens;
  const limit = session?.contextTokens ?? defaultContextTokens ?? 0;
  if (typeof used !== "number" || !Number.isFinite(used) || used <= 0 || !limit || used / limit < 0.8) return nothing;
  const ratio = used / limit;
  const pct = Math.min(Math.round(ratio * 100), 100);
  const { warnRgb: [wr, wg, wb], dangerRgb: [dr, dg, db] } = getThemeNoticeColors();
  const blend = Math.min(Math.max((ratio - 0.8) / 0.15, 0), 1);
  const r = Math.round(wr + (dr - wr) * blend);
  const g = Math.round(wg + (dg - wg) * blend);
  const b = Math.round(wb + (db - wb) * blend);
  const cachePct = typeof session?.cachedTokens === "number" && typeof session?.inputTokens === "number"
    && Number.isFinite(session.cachedTokens) && Number.isFinite(session.inputTokens)
    && session.cachedTokens > 0 && session.inputTokens > 0
    ? Math.min(100, Math.round((session.cachedTokens / session.inputTokens) * 100))
    : null;
  return html`
    <div class="context-notice" role="status" style="--ctx-color:rgb(${r}, ${g}, ${b});--ctx-bg:rgba(${r}, ${g}, ${b}, ${0.08 + 0.08 * blend})">
      <svg class="context-notice__icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
        <line x1="12" y1="9" x2="12" y2="13" />
        <line x1="12" y1="17" x2="12.01" y2="17" />
      </svg>
      <span>当前上下文已使用 ${pct}%</span>
      <span class="context-notice__detail">${formatTokensCompact(used)} / ${formatTokensCompact(limit)}${cachePct !== null ? ` · 缓存命中 ${cachePct}%` : ""}</span>
      <span class="context-notice__actions">
        ${actions.onCompact
          ? html`<button class="btn btn-sm" type="button" ?disabled=${!actions.canCompact} @click=${actions.onCompact}>压缩上下文</button>`
          : nothing}
        <button class="btn btn-ghost btn-sm" type="button" @click=${actions.onNewSession}>新会话</button>
      </span>
    </div>
  `;
}

function chatConnectionLabel(connected: boolean, reason: string | null): string {
  if (connected) return "已连接";
  if (reason === "连接失败，请点击重试") return "连接失败";
  if (reason === "认证失败，请重新登录") return "认证失败";
  if (reason === ACCESS_EXPIRED_MESSAGE) return "连接凭证已到期";
  if (reason === CREDENTIALS_CHANGED_MESSAGE) return "正在刷新连接凭证";
  return reason ? "正在重新连接" : "正在连接";
}

function renderConnectionStatus(props: ChatProps, label: string): TemplateResult {
  const isExhausted = props.disabledReason === "连接失败，请点击重试";
  const isAccessExpired = props.disabledReason === ACCESS_EXPIRED_MESSAGE;
  const isAuthFailed = props.disabledReason === "认证失败，请重新登录";
  const dotClass = props.connected
    ? "connected"
    : isAuthFailed || isExhausted || isAccessExpired
      ? "disconnected"
      : "connecting";
  return html`
    <div class="connection-status" role="status">
      <span class="connection-status__dot ${dotClass}"></span>
      <span class="connection-status__text">${label}</span>
      ${isExhausted || isAccessExpired
        ? html`<button class="btn connection-status__reconnect" type="button" @click=${props.onReconnect ?? props.onRefresh}>重新连接</button>`
        : nothing}
    </div>
  `;
}

export function appendChatFiles(
  files: Iterable<File>,
  props: Pick<ChatProps, "attachments" | "readAttachments" | "onAttachmentsChange" | "supportsVision">,
) {
  const list = Array.from(files);
  if (list.length === 0) return;
  if (props.supportsVision === false) {
    showToast("当前模型不支持图片输入，请先切换到支持视觉的模型", "warning");
    return;
  }
  const existingCount = (props.readAttachments?.() ?? props.attachments ?? []).length;
  let remainingSlots = Math.max(0, MAX_CHAT_ATTACHMENTS - existingCount);
  if (remainingSlots === 0) {
    showToast(`单条消息最多附加 ${MAX_CHAT_ATTACHMENTS} 张图片`, "warning");
    return;
  }
  let skippedUnsupported = false;
  let skippedOversized = false;
  let skippedOverflow = false;
  for (const file of list) {
    if (!isSupportedChatAttachmentMimeType(file.type)) {
      skippedUnsupported = true;
      continue;
    }
    if (file.size > MAX_CHAT_ATTACHMENT_BYTES) {
      skippedOversized = true;
      continue;
    }
    if (remainingSlots <= 0) {
      skippedOverflow = true;
      continue;
    }
    remainingSlots -= 1;
    const reader = new FileReader();
    reader.addEventListener("load", () => {
      const current = props.readAttachments?.() ?? props.attachments ?? [];
      if (current.length >= MAX_CHAT_ATTACHMENTS) return;
      props.onAttachmentsChange?.([
        ...current,
        {
          id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
          dataUrl: String(reader.result),
          mimeType: file.type.trim().toLowerCase(),
          ...(file.name ? { filename: file.name } : {}),
        },
      ]);
    });
    reader.readAsDataURL(file);
  }
  if (skippedUnsupported) showToast("仅支持 PNG、JPEG、WebP、GIF 格式的图片", "warning");
  if (skippedOversized) showToast("单张图片大小不能超过 5 MB", "warning");
  if (skippedOverflow) showToast(`单条消息最多附加 ${MAX_CHAT_ATTACHMENTS} 张图片`, "warning");
}

function handlePaste(e: ClipboardEvent, props: ChatProps) {
  const items = e.clipboardData?.items;
  if (!items || !props.onAttachmentsChange) return;
  const files = Array.from(items)
    .filter((item) => item.type.startsWith("image/"))
    .map((item) => item.getAsFile())
    .filter((file): file is File => Boolean(file));
  if (files.length === 0) return;
  e.preventDefault();
  appendChatFiles(files, props);
}

function renderAttachmentPreview(props: ChatProps): TemplateResult | typeof nothing {
  const attachments = props.attachments ?? [];
  if (attachments.length === 0) return nothing;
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
              @click=${() => props.onAttachmentsChange?.((props.attachments ?? []).filter((a) => a.id !== att.id))}
            >&times;</button>
          </div>
        `,
      )}
    </div>
  `;
}

function closeSlashMenu(): void {
  vs.slashMenuOpen = false;
  vs.slashMenuMode = "command";
  vs.slashMenuCommand = null;
  vs.slashMenuArgItems = [];
  vs.slashMenuItems = [];
}

function openSlashArgMenu(cmd: SlashCommandDef, items: string[]): void {
  vs.slashMenuMode = "args";
  vs.slashMenuCommand = cmd;
  vs.slashMenuArgItems = items;
  vs.slashMenuOpen = true;
  vs.slashMenuIndex = 0;
  vs.slashMenuItems = [];
}

function updateSlashMenu(value: string, requestUpdate: () => void): void {
  const argMatch = value.match(/^\/(\S+)\s(.*)$/);
  if (argMatch) {
    const cmd = SLASH_COMMANDS.find((c) => c.name === argMatch[1].toLowerCase());
    const argFilter = argMatch[2].toLowerCase();
    const filtered = cmd?.argOptions?.length
      ? argFilter
        ? cmd.argOptions.filter((opt) => opt.toLowerCase().startsWith(argFilter))
        : cmd.argOptions
      : [];
    if (cmd && filtered.length > 0) openSlashArgMenu(cmd, filtered);
    else closeSlashMenu();
    requestUpdate();
    return;
  }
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
    closeSlashMenu();
  }
  requestUpdate();
}

function applySlashCommand(
  cmd: SlashCommandDef,
  props: ChatProps,
  requestUpdate: () => void,
  execute: boolean,
): void {
  if (cmd.argOptions?.length) {
    props.onDraftChange(`/${cmd.name} `);
    openSlashArgMenu(cmd, cmd.argOptions);
    requestUpdate();
    return;
  }
  closeSlashMenu();
  if (execute && cmd.executeLocal && !cmd.args) {
    props.onDraftChange(`/${cmd.name}`);
    requestUpdate();
    props.onSend();
    return;
  }
  props.onDraftChange(execute || cmd.args ? `/${cmd.name} ` : `/${cmd.name}`);
  requestUpdate();
}

function selectSlashArg(arg: string, props: ChatProps, requestUpdate: () => void, execute: boolean): void {
  const cmdName = vs.slashMenuCommand?.name ?? "";
  closeSlashMenu();
  props.onDraftChange(`/${cmdName} ${arg}`);
  requestUpdate();
  if (execute) props.onSend();
}

const WELCOME_SUGGESTIONS = [
  "数据库连接数有异常吗？",
  "哪些服务器磁盘快满了？",
  "交换机最近有哪些告警？",
];

function renderWelcomeState(props: ChatProps, connectionLabel: string, requestUpdate: () => void): TemplateResult {
  const name = props.assistantName || DEFAULT_ASSISTANT_NAME;
  syncGreetingIdentity();
  if (!_agentGreetingAttempted && !_agentGreetingPending) {
    void fetchAgentGreeting(requestUpdate);
  }
  const avatar = resolveAgentAvatarUrl({
    identity: { avatar: props.assistantAvatar ?? undefined, avatarUrl: props.assistantAvatarUrl ?? undefined },
  });
  const logoUrl = agentLogoUrl(props.basePath ?? "");
  return html`
    <div class="agent-chat__welcome" style="--agent-color: var(--accent)">
      <div class="agent-chat__welcome-glow"></div>
      ${avatar
        ? html`<img src=${avatar} alt=${name} style="width:56px; height:56px; border-radius:50%; object-fit:cover;" />`
        : html`<div class="agent-chat__avatar agent-chat__avatar--logo"><img src=${logoUrl} alt="Slide" /></div>`}
      <h2>${name}</h2>
      ${props.connected && _agentGreeting
        ? html`<div class="agent-chat__greeting">${unsafeHTML(toSanitizedMarkdownHtml(_agentGreeting))}</div>`
        : html`
            <div class="agent-chat__badges">
              <span class="agent-chat__badge"><img src=${logoUrl} alt="" />${props.connected ? "可以开始对话" : connectionLabel}</span>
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
                  (event.currentTarget as HTMLButtonElement)
                    .closest(".chat")
                    ?.querySelector<HTMLTextAreaElement>(".agent-chat__input textarea")
                    ?.focus();
                }}
              >${text}</button>
            `,
          )}
        </div>
      </div>
    </div>
  `;
}

function renderSearchBar(requestUpdate: () => void): TemplateResult | typeof nothing {
  if (!vs.searchOpen) return nothing;
  return html`
    <div class="agent-chat__search-bar">
      ${icons["search"]}
      <input
        type="text"
        placeholder="搜索消息…"
        aria-label="搜索消息"
        .value=${vs.searchQuery}
        @input=${(e: Event) => { vs.searchQuery = (e.target as HTMLInputElement).value; requestUpdate(); }}
      />
      <button
        class="btn btn--ghost"
        aria-label="关闭搜索"
        @click=${() => { vs.searchOpen = false; vs.searchQuery = ""; requestUpdate(); }}
      >${icons["x"]}</button>
    </div>
  `;
}

function renderPinnedSection(
  props: ChatProps,
  pinned: PinnedMessages,
  requestUpdate: () => void,
): TemplateResult | typeof nothing {
  const messages = Array.isArray(props.messages) ? props.messages : [];
  const entries = [...pinned.indices]
    .map((idx) => {
      const msg = messages[idx] as Record<string, unknown> | undefined;
      return msg ? { index: idx, text: getPinnedMessageSummary(msg), role: typeof msg.role === "string" ? msg.role : "unknown" } : null;
    })
    .filter((entry): entry is { index: number; text: string; role: string } => Boolean(entry));
  if (entries.length === 0) return nothing;
  return html`
    <div class="agent-chat__pinned">
      <button class="agent-chat__pinned-toggle" @click=${() => { vs.pinnedExpanded = !vs.pinnedExpanded; requestUpdate(); }}>
        ${icons["bookmark"]} ${entries.length} pinned
        <span class="collapse-chevron ${vs.pinnedExpanded ? "" : "collapse-chevron--collapsed"}">${icons["chevron-down"]}</span>
      </button>
      ${vs.pinnedExpanded
        ? html`
            <div class="agent-chat__pinned-list">
              ${entries.map(
                ({ index, text, role }) => html`
                  <div class="agent-chat__pinned-item">
                    <span class="agent-chat__pinned-role">${role === "user" ? "You" : "Assistant"}</span>
                    <span class="agent-chat__pinned-text">${text.slice(0, 100)}${text.length > 100 ? "..." : ""}</span>
                    <button class="btn btn--ghost" @click=${() => { pinned.unpin(index); requestUpdate(); }} title="Unpin">${icons["x"]}</button>
                  </div>
                `,
              )}
            </div>
          `
        : nothing}
    </div>
  `;
}

function renderSlashMenu(requestUpdate: () => void, props: ChatProps): TemplateResult | typeof nothing {
  if (!vs.slashMenuOpen) return nothing;
  if (vs.slashMenuMode === "args" && vs.slashMenuCommand && vs.slashMenuArgItems.length > 0) {
    const cmd = vs.slashMenuCommand;
    return html`
      <div class="slash-menu" role="listbox" aria-label="命令参数">
        <div class="slash-menu-group">
          <div class="slash-menu-group__label">/${cmd.name} ${cmd.description}</div>
          ${vs.slashMenuArgItems.map(
            (arg, i) => html`
              <div
                class="slash-menu-item ${i === vs.slashMenuIndex ? "slash-menu-item--active" : ""}"
                role="option"
                aria-selected=${i === vs.slashMenuIndex}
                @click=${() => selectSlashArg(arg, props, requestUpdate, true)}
                @mouseenter=${() => { vs.slashMenuIndex = i; requestUpdate(); }}
              >
                ${cmd.icon ? html`<span class="slash-menu-icon">${icons[cmd.icon]}</span>` : nothing}
                <span class="slash-menu-name">${arg}</span>
                <span class="slash-menu-desc">/${cmd.name} ${arg}</span>
              </div>
            `,
          )}
        </div>
        <div class="slash-menu-footer">
          <kbd>↑↓</kbd> 选择 <kbd>Tab</kbd> 补全 <kbd>Enter</kbd> 执行 <kbd>Esc</kbd> 关闭
        </div>
      </div>
    `;
  }
  if (vs.slashMenuItems.length === 0) return nothing;

  const grouped = new Map<SlashCommandCategory, Array<{ cmd: SlashCommandDef; globalIdx: number }>>();
  vs.slashMenuItems.forEach((cmd, globalIdx) => {
    const cat = cmd.category ?? "session";
    const list = grouped.get(cat) ?? [];
    list.push({ cmd, globalIdx });
    grouped.set(cat, list);
  });

  return html`
    <div class="slash-menu" role="listbox" aria-label="斜杠命令">
      ${[...grouped.entries()].map(
        ([cat, entries]) => html`
          <div class="slash-menu-group">
            <div class="slash-menu-group__label">${CATEGORY_LABELS[cat]}</div>
            ${entries.map(
              ({ cmd, globalIdx }) => html`
                <div
                  class="slash-menu-item ${globalIdx === vs.slashMenuIndex ? "slash-menu-item--active" : ""}"
                  role="option"
                  aria-selected=${globalIdx === vs.slashMenuIndex}
                  @click=${() => applySlashCommand(cmd, props, requestUpdate, true)}
                  @mouseenter=${() => { vs.slashMenuIndex = globalIdx; requestUpdate(); }}
                >
                  ${cmd.icon ? html`<span class="slash-menu-icon">${icons[cmd.icon]}</span>` : nothing}
                  <span class="slash-menu-name">/${cmd.name}</span>
                  ${cmd.args ? html`<span class="slash-menu-args">${cmd.args}</span>` : nothing}
                  <span class="slash-menu-desc">${cmd.description}</span>
                  ${cmd.argOptions?.length
                    ? html`<span class="slash-menu-badge">${cmd.argOptions.length} 个选项</span>`
                    : cmd.executeLocal && !cmd.args
                      ? html`<span class="slash-menu-badge">立即执行</span>`
                      : nothing}
                </div>
              `,
            )}
          </div>
        `,
      )}
      <div class="slash-menu-footer">
        <kbd>↑↓</kbd> 选择 <kbd>Tab</kbd> 补全 <kbd>Enter</kbd> 确认 <kbd>Esc</kbd> 关闭
      </div>
    </div>
  `;
}

const SETTLED_APPROVAL_STATE: Record<SettledApprovalStatus, InlineApprovalRecord> = {
  consumed: { status: "approved", continued: true, settledReason: "consumed", message: "该审批已在后续工具调用中消费执行。" },
  rejected: { status: "rejected", settledReason: "rejected", message: "该审批已被驳回。" },
  expired: { status: "expired", settledReason: "expired", message: "该审批已超过有效期，需重新发起操作。" },
  unknown: { status: "unknown", settledReason: "unknown", message: "后续执行结果未知，请先核对目标资源状态与审计记录，切勿重放。" },
  stale: { status: "stale", settledReason: "stale", message: "该审批已失效或不可继续使用。" },
};

const normalizeSendOutcome = (result: ChatSendOutcome | void): ChatSendOutcome =>
  result === "sent" || result === "queued" || result === "unconfirmed" || result === "failed"
    ? result
    : "sent";

export function renderChat(props: ChatProps) {
  const isAccessExpired = !props.connected && props.disabledReason === ACCESS_EXPIRED_MESSAGE;
  const canCompose = props.connected || isAccessExpired;
  const isBusy = props.sending || props.stream !== null;
  const canAbort = Boolean(props.canAbort && props.onAbort);
  const activeSession = props.sessions?.sessions?.find((row) => row.key === props.sessionKey);
  const reasoningLevel = activeSession?.reasoningLevel ?? "off";
  const hasThinkingMessages = props.messages.some((m) => {
    const record = m as Record<string, unknown>;
    const content = record.content;
    if (Array.isArray(content) && content.some((c: Record<string, unknown>) => c.type === "thinking")) return true;
    if (typeof content === "string" && /<\s*think(?:ing)?\s*>/i.test(content)) return true;
    const parts = (record.messageParts as { parts?: Array<{ type?: string }> } | undefined)?.parts;
    return Array.isArray(parts) && parts.some((p) => p.type === "reasoning");
  });
  const showReasoning =
    props.showThinking &&
    (reasoningLevel !== "off" ||
      hasThinkingMessages ||
      Boolean(props.messageProjection?.parts.some((p) => p.part.type === "reasoning")));
  const assistantIdentity = {
    name: props.assistantName,
    avatar:
      resolveAgentAvatarUrl({
        identity: { avatar: props.assistantAvatar ?? undefined, avatarUrl: props.assistantAvatarUrl ?? undefined },
      }) ?? null,
  };
  const pinned = getOrCreateSessionCacheValue(pinnedMessagesMap, props.sessionKey, () => new PinnedMessages(props.sessionKey));
  const deletion = getOrCreateSessionCacheValue<ChatDeletion>(deletedMessagesMap, props.sessionKey, () => ({ store: new DeletedMessages(props.sessionKey) }));
  const deleted = deletion.store;
  if (!isBusy || lastDeletedRefreshSession !== props.sessionKey) {
    deleted.refresh();
    lastDeletedRefreshSession = props.sessionKey;
  }
  if (deletion.undoKey && !deleted.has(deletion.undoKey)) delete deletion.undoKey;
  const requestUpdate = props.onRequestUpdate ?? (() => {});
  const getDraft = props.getDraft ?? (() => props.draft);
  activeDeletedMessages = { store: deleted, requestUpdate };
  window.addEventListener("storage", handleDeletedMessagesStorage);
  const inputHistory = getOrCreateSessionCacheValue(inputHistories, props.sessionKey, () => new InputHistory());
  const hasAttachments = (props.attachments?.length ?? 0) > 0;
  const draftLength = props.draft.length;
  const isDraftOverLimit = draftLength > MAX_CHAT_MESSAGE_CHARS;
  const showCharCounter = draftLength > 24_000;
  const visionDisabled = props.supportsVision === false;
  const tokens = !showCharCounter && draftLength >= 100 ? `~${Math.ceil(draftLength / 4)} tokens` : null;

  const connectionLabel = chatConnectionLabel(props.connected, props.disabledReason);
  const placeholder = props.connected
    ? hasAttachments
      ? "补充消息或继续粘贴图片"
      : "输入消息，按 Enter 发送"
    : isAccessExpired
      ? "连接凭证已到期，发送消息将自动刷新并重新连接…"
      : connectionLabel;

  const splitRatio = props.splitRatio ?? 0.6;
  const sidebarOpen = Boolean(props.sidebarOpen && props.onCloseSidebar);

  const handleCodeBlockCopy = (e: Event) => {
    const btn = (e.target as HTMLElement).closest(".code-block-copy");
    if (!btn) return;
    copyTextToClipboard((btn as HTMLElement).dataset.code ?? "").then(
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
  const sessionApprovals = getOrCreateSessionCacheValue(inlineApprovalsBySession, props.sessionKey, () => new Map());
  const sessionApprovalNotes = getOrCreateSessionCacheValue(approvalNotesBySession, props.sessionKey, () => new Map());
  const { settledApprovals, toolArgsByCallId } = collectSessionToolContext(
    Array.isArray(props.messages) ? props.messages : [],
    props.messageProjection,
    props.streamStartedAt,
  );
  const availableCredentialToolSet = new Set(availableCredentialTools.map((t) => t.toolName));

  const openCredentialDialog = (toolName?: CredentialRefToolName) => {
    if (availableCredentialTools.length === 0 || (toolName && !availableCredentialToolSet.has(toolName))) return;
    vs.credentialDialogTool = toolName ?? "";
    vs.credentialDialogOpen = true;
    requestUpdate();
  };
  const closeCredentialDialog = () => {
    vs.credentialDialogOpen = false;
    vs.credentialDialogTool = "";
    requestUpdate();
  };

  const dispatchApprovalContinuation = async (opts: {
    approvalId: string;
    toolName: string;
    originSessionKey: string;
    generation: number;
    baseRecord: InlineApprovalRecord;
    fromReview: boolean;
  }) => {
    const { approvalId, toolName, originSessionKey, generation, baseRecord, fromReview } = opts;
    const setRecord = (patch: Partial<InlineApprovalRecord>) => {
      sessionApprovals.set(approvalId, { ...baseRecord, status: "approved", ...patch });
    };
    if (vs.historySession !== originSessionKey) {
      setRecord({
        continued: false,
        continuing: false,
        continueUnknown: false,
        continueError: fromReview
          ? "审批已批准，但你已切换到其他会话，未向新会话自动发送续跑消息。"
          : "已切换到其他会话，未自动发送续跑消息；请切回原会话后手动继续。",
      });
      if (fromReview) showToast("审批已批准（已切离原会话，未自动续跑）", "info");
      requestUpdate();
      return;
    }
    if (!canCompose || !props.onSendMessage) {
      setRecord({
        continued: false,
        continuing: false,
        continueUnknown: false,
        continueError: fromReview
          ? "审批已批准，但当前对话暂不可发送；请在连接恢复后点击「携带审批号继续执行」。"
          : !canCompose
            ? "当前对话未连接，审批已生效；请在连接恢复后手动携带 approvalId 继续。"
            : "当前页面未接入自动续跑，请复制 approvalId 在对话中继续。",
      });
      if (fromReview) showToast("审批已批准，当前对话未连接，请恢复后继续", "warning");
      requestUpdate();
      return;
    }
    if (!fromReview) {
      setRecord({ continuing: true, continueError: null });
      requestUpdate();
    }
    try {
      const prompt = buildApprovalContinuePrompt(toolName, approvalId);
      const sendOutcome = normalizeSendOutcome(await props.onSendMessage(prompt, { restoreDraft: true }));
      if (generation !== _approvalGeneration) return;
      const inSameSession = vs.historySession === originSessionKey;
      if (sendOutcome === "sent" || sendOutcome === "queued") {
        setRecord({ continued: true, continuing: false, continueUnknown: false, continueError: null });
        if (fromReview || inSameSession) {
          showToast(
            fromReview
              ? sendOutcome === "queued"
                ? `审批 #${approvalId} 已批准，续跑已加入待发送队列`
                : `审批 #${approvalId} 已批准，已自动继续执行`
              : sendOutcome === "queued"
                ? `审批 #${approvalId} 续跑消息已加入待发送队列`
                : `已发起审批 #${approvalId} 续跑`,
            "success",
          );
        }
      } else if (sendOutcome === "unconfirmed") {
        setRecord({
          continued: false,
          continuing: false,
          continueUnknown: true,
          continueError: fromReview
            ? "审批已批准，但自动续跑回执未知，已禁止自动重放；请先核对会话是否已执行。"
            : "审批已批准，但续跑消息回执未知，已禁止自动重放；请先刷新核对会话是否已执行。",
        });
        if (fromReview || inSameSession) {
          showToast(
            fromReview ? "审批已批准，但续跑回执未知，请先核对会话状态" : "续跑消息回执未知，请先核对会话状态，切勿重复发送",
            "warning",
          );
        }
      } else {
        setRecord({
          continued: false,
          continuing: false,
          continueUnknown: false,
          continueError: fromReview
            ? "审批已批准，但自动续跑未发送成功；请确认连接后点击「携带审批号继续执行」。"
            : "审批已批准，但续跑消息未发送成功；请确认连接后点击「携带审批号继续执行」。",
        });
        if (fromReview || inSameSession) {
          showToast(fromReview ? "审批已批准，但自动续跑未发送成功" : "续跑消息未发送成功，请确认连接后重试", "warning");
        }
      }
    } catch {
      if (generation !== _approvalGeneration) return;
      setRecord({
        continued: false,
        continuing: false,
        continueUnknown: false,
        continueError: fromReview
          ? "审批已批准，但自动续跑发送失败；可点击「携带审批号继续执行」继续。"
          : "审批已批准，但自动续跑发送失败；可点击「携带审批号继续执行」重试发送。",
      });
      if (fromReview) showToast("审批已批准，但自动续跑发送失败", "warning");
    }
    requestUpdate();
  };

  const handleContinueApproved = async (params: { approvalId: string; toolName: string }) => {
    const existing = sessionApprovals.get(params.approvalId) ?? { status: "approved" as const };
    if (existing.continuing || existing.continueUnknown) return;
    await dispatchApprovalContinuation({
      approvalId: params.approvalId,
      toolName: params.toolName,
      originSessionKey: props.sessionKey,
      generation: _approvalGeneration,
      baseRecord: existing,
      fromReview: false,
    });
  };

  const handleReviewApproval = async (params: {
    approvalId: string;
    toolName: string;
    action: "approve" | "reject";
    continueAfter: boolean;
  }) => {
    if (!canApproveTools) return;
    const current = sessionApprovals.get(params.approvalId);
    if (current && ["submitting", "approved", "rejected", "stale"].includes(current.status)) return;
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
      const baseRecord: InlineApprovalRecord = {
        status: "approved",
        message: outcome.message,
        continued: false,
        continuing: false,
        continueUnknown: false,
        continueError: null,
      };
      sessionApprovals.set(params.approvalId, baseRecord);
      if (params.continueAfter) {
        await dispatchApprovalContinuation({
          approvalId: params.approvalId,
          toolName: params.toolName,
          originSessionKey,
          generation,
          baseRecord,
          fromReview: true,
        });
        return;
      }
      showToast(`审批 #${params.approvalId} 已批准`, "success");
      requestUpdate();
      return;
    }
    if (outcome.status === "rejected") {
      sessionApprovalNotes.delete(params.approvalId);
      sessionApprovals.set(params.approvalId, { status: "rejected", message: outcome.message });
      showToast(`审批 #${params.approvalId} 已驳回`, "info");
      requestUpdate();
      return;
    }
    sessionApprovals.set(params.approvalId, { status: outcome.status, message: outcome.message });
    if (outcome.status === "unknown") showToast("审批回执未知，已禁止自动重放，请先核对审批状态", "warning");
    else if (outcome.status === "stale") showToast("该审批已处理、过期或已消费", "warning");
    else showToast(outcome.message, "error");
    requestUpdate();
  };

  const handleReconcileApproval = async (approvalId: string) => {
    const existing = sessionApprovals.get(approvalId);
    if (existing?.checking) return;
    const generation = _approvalGeneration;
    const originSessionKey = props.sessionKey;
    sessionApprovals.set(approvalId, { ...(existing ?? { status: "unknown" as const }), status: "unknown", checking: true });
    requestUpdate();
    const outcome = await reconcileUnknownApproval(approvalId);
    if (generation !== _approvalGeneration) return;
    sessionApprovals.set(approvalId, { status: outcome.status, message: outcome.message, checking: false });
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
      if (local?.status === "submitting") return local;
      const settled = settledApprovals.get(approvalId);
      if (settled) return SETTLED_APPROVAL_STATE[settled];
      if (local) return local;
      if (isApprovalExpired(parsed.expiresAt)) {
        return { status: "expired", message: "该审批已超过有效期，需要重新发起操作。" };
      }
      return { status: "idle" };
    },
    getApprovalNote: (approvalId: string) => sessionApprovalNotes.get(approvalId) ?? "",
    onApprovalNoteChange: (approvalId: string, note: string) => { sessionApprovalNotes.set(approvalId, note); },
    onReviewApproval: (params) => { void handleReviewApproval(params); },
    onContinueApproved: (params) => { void handleContinueApproved(params); },
    onReconcileApproval: (approvalId: string) => { void handleReconcileApproval(approvalId); },
    onOpenCredentialDialog: openCredentialDialog,
    resolveToolArgs: (card: ToolCard) =>
      card.args !== undefined ? card.args : card.toolCallId ? toolArgsByCallId.get(card.toolCallId) : undefined,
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
    const insertToDraft = (toastMessage: string, tone: "success" | "warning") => {
      const currentDraft = getDraft().trim();
      props.onDraftChange(currentDraft ? `${currentDraft}\n${message}` : message);
      showToast(toastMessage, tone);
      requestUpdate();
    };
    const fallbackInsertToDraft = (toastMessage: string) => {
      if (generation !== _approvalGeneration || vs.historySession !== originSessionKey) return;
      insertToDraft(toastMessage, "warning");
    };
    if (detail.action === "send" && canCompose && props.onSendMessage) {
      void Promise.resolve(props.onSendMessage(message, { restoreDraft: true })).then(
        (rawOutcome) => {
          if (generation !== _approvalGeneration) return;
          const sendOutcome = normalizeSendOutcome(rawOutcome);
          if (sendOutcome === "sent" || sendOutcome === "queued") {
            if (vs.historySession === originSessionKey) {
              showToast(
                sendOutcome === "queued" ? "已签发一次性凭据引用并加入待发送队列" : "已签发一次性凭据引用并发送给助手",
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
    insertToDraft("已签发一次性凭据引用并填入输入框", "success");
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
    void (event.currentTarget as HTMLElement).closest(".chat-main")?.querySelector<ChatHistoryNav>("chat-history-nav")?.navigate(turn);
  };
  const returnToLatest = (event: Event) => {
    const threadEl = (event.currentTarget as HTMLElement).closest(".chat")?.querySelector<HTMLElement>(".chat-thread");
    if (threadEl) delete threadEl.dataset.historyReading;
    vs.historySelection = null;
    vs.historyReading = false;
    requestUpdate();
    requestAnimationFrame(() => {
      if (vs.historySession !== props.sessionKey) return;
      if (threadEl) threadEl.scrollTop = threadEl.scrollHeight;
      props.onScrollToBottom?.();
    });
  };

  const chatItems = buildChatItems(props, windowRange.start, windowRange.end);
  syncToolCardExpansionState(props.sessionKey, chatItems, Boolean(props.autoExpandToolCalls));
  const expandedToolCards = getOrCreateSessionCacheValue(expandedToolCardsBySession, props.sessionKey, () => new Map());
  const toggleToolCardExpanded = (id: string) => {
    expandedToolCards.set(id, !expandedToolCards.get(id));
    requestUpdate();
  };
  const isEmpty = chatItems.length === 0 && !props.loading;
  const resourceCatalog = collectVerifiedResources(chatItems, props.messages);
  const expandedTurns = getOrCreateSessionCacheValue(expandedTurnProcessBySession, props.sessionKey, () => new Map());
  const flowEntries = buildTurnFlowEntries(chatItems, {
    autoExpandToolCalls: Boolean(props.autoExpandToolCalls),
    isStreaming: Boolean(props.sending || props.stream !== null || (props.messageProjection && !props.messageProjection.terminal)),
    showReasoning,
    showToolCalls: props.showToolCalls,
  });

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
      return renderReadingIndicatorGroup(assistantIdentity, props.basePath);
    }
    if (item.kind === "group") {
      if (deleted.has(item.key)) return nothing;
      return html`
        <div data-chat-turn=${item.role === "user" ? item.messages[0].key : nothing}>
          ${renderMessageGroup(item, {
            onOpenSidebar: props.onOpenSidebar,
            showReasoning: itemOpts?.suppressReasoning ? false : showReasoning,
            showToolCalls: props.showToolCalls,
            autoExpandToolCalls: Boolean(props.autoExpandToolCalls),
            isToolMessageExpanded: (id: string) => expandedToolCards.get(id) ?? false,
            onToggleToolMessageExpanded: toggleToolCardExpanded,
            isToolExpanded: (id: string) => expandedToolCards.get(id) ?? false,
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
            contextWindow: activeSession?.contextTokens ?? props.sessions?.defaults?.contextTokens ?? null,
            backLinks: itemOpts?.suppressBackLinks || item.isStreaming ? undefined : matchReferencedResources(item, resourceCatalog),
            onDelete: () => { deleted.delete(item.key); deletion.undoKey = item.key; requestUpdate(); },
            approvalContext,
          })}
        </div>
      `;
    }
    return nothing;
  };

  const renderTurnProcessHeader = (summary: TurnProcessSummary, open: boolean) => {
    const dur = summary.durationMs ? formatTurnDuration(summary.durationMs) : "";
    const parts: string[] = [
      summary.status === "stopped"
        ? "已停止"
        : summary.status === "failed"
          ? "执行异常"
          : summary.status === "approval"
            ? "等待审批"
            : dur
              ? "已完成分析"
              : "已完成处理",
    ];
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
        @click=${() => { if (summary.foldable) { expandedTurns.set(summary.turnKey, !open); requestUpdate(); } }}
      >
        <span class="dsh-turn-process__label">
          ${parts.map((part, idx) => html`${idx > 0 ? html`<span class="dsh-turn-process__sep" aria-hidden="true">·</span>` : nothing}<span>${part}</span>`)}
          ${dur ? html`<span class="dsh-turn-process__sep" aria-hidden="true">·</span><span class="dsh-turn-process__duration">${dur}</span>` : nothing}
        </span>
        ${summary.foldable ? html`<span class="dsh-turn-process__chevron" aria-hidden="true">${icons["dsh-chevron"]}</span>` : nothing}
      </button>
    `;
  };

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
                <div class="chat-line assistant"><div class="chat-msg"><div class="chat-bubble">
                  <div class="skeleton skeleton-line skeleton-line--long" style="margin-bottom: 8px"></div>
                  <div class="skeleton skeleton-line skeleton-line--medium" style="margin-bottom: 8px"></div>
                  <div class="skeleton skeleton-line skeleton-line--short"></div>
                </div></div></div>
                <div class="chat-line user" style="margin-top: 12px"><div class="chat-msg"><div class="chat-bubble">
                  <div class="skeleton skeleton-line skeleton-line--medium"></div>
                </div></div></div>
                <div class="chat-line assistant" style="margin-top: 12px"><div class="chat-msg"><div class="chat-bubble">
                  <div class="skeleton skeleton-line skeleton-line--long" style="margin-bottom: 8px"></div>
                  <div class="skeleton skeleton-line skeleton-line--short"></div>
                </div></div></div>
              </div>
            `
          : nothing}
        ${isEmpty && !vs.searchOpen ? renderWelcomeState(props, connectionLabel, requestUpdate) : nothing}
        ${isEmpty && vs.searchOpen ? html`<div class="agent-chat__empty">未找到匹配的消息</div>` : nothing}
        ${repeat(flowEntries, (entry) => entry.key, (entry) => {
          if (entry.kind === "item") return renderFlowItem(entry.item);
          const { summary } = entry;
          const open = !summary.foldable || (expandedTurns.get(summary.turnKey) ?? false);
          return html`
            <div class="dsh-turn-block" data-turn-block=${summary.turnKey} ?data-open=${open}>
              ${renderTurnProcessHeader(summary, open)}
              <div class="dsh-turn-block__process" ?hidden=${!open}>
                ${summary.processItems.map((procItem) => renderFlowItem(procItem, { suppressBackLinks: true }))}
              </div>
              <div class="dsh-turn-block__answer">
                ${summary.answerItems.map((ansItem) => renderFlowItem(ansItem, { suppressReasoning: summary.suppressAnswerReasoning }))}
              </div>
            </div>
          `;
        })}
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

  const sendSteerNow = () => {
    const trimmed = props.draft.trim();
    if (!canCompose || !canAbort || !trimmed || trimmed.startsWith("/") || isDraftOverLimit || !props.onSendMessage) return;
    if ((props.attachments?.length ?? 0) > 0) {
      showToast("插话暂不支持图片附件，请使用排队发送", "warning");
      return;
    }
    inputHistory.push(props.draft);
    void Promise.resolve(props.onSendMessage(`/steer ${trimmed}`)).then((outcome) => {
      if (outcome === "sent" && (props.getDraft?.() ?? props.draft).trim() === trimmed) {
        props.onDraftChange("");
      }
    });
  };

  const handleKeyDown = (e: KeyboardEvent) => {
    const isArgMode = vs.slashMenuMode === "args" && vs.slashMenuArgItems.length > 0;
    const menuLen = isArgMode ? vs.slashMenuArgItems.length : vs.slashMenuItems.length;
    if (vs.slashMenuOpen && menuLen > 0) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        vs.slashMenuIndex = (vs.slashMenuIndex + (e.key === "ArrowDown" ? 1 : menuLen - 1)) % menuLen;
        requestUpdate();
        return;
      }
      if (e.key === "Tab" || e.key === "Enter") {
        e.preventDefault();
        const execute = e.key === "Enter";
        if (isArgMode) selectSlashArg(vs.slashMenuArgItems[vs.slashMenuIndex], props, requestUpdate, execute);
        else applySlashCommand(vs.slashMenuItems[vs.slashMenuIndex], props, requestUpdate, execute);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        closeSlashMenu();
        requestUpdate();
        return;
      }
    }

    if (e.key === "Escape" && props.sideResult && !vs.searchOpen) {
      e.preventDefault();
      props.onDismissSideResult?.();
      return;
    }

    if (!props.draft.trim()) {
      if (e.key === "ArrowUp") {
        const prev = inputHistory.up();
        if (prev !== null) { e.preventDefault(); props.onDraftChange(prev); }
        return;
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        props.onDraftChange(inputHistory.down() ?? "");
        return;
      }
    }

    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key === "f") {
      e.preventDefault();
      vs.searchOpen = !vs.searchOpen;
      if (!vs.searchOpen) vs.searchQuery = "";
      requestUpdate();
      return;
    }

    if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229 && canCompose) {
      e.preventDefault();
      if (canAbort && (e.metaKey || e.ctrlKey) && props.draft.trim() && !props.draft.trim().startsWith("/")) {
        sendSteerNow();
        return;
      }
      if (props.draft.trim()) inputHistory.push(props.draft);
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
      @drop=${(e: DragEvent) => { e.preventDefault(); if (props.connected && e.dataTransfer?.files && props.onAttachmentsChange) appendChatFiles(e.dataTransfer.files, props); }}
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
        .agent-chat__char-count { font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; }
        .agent-chat__char-count--over { color: var(--danger); font-weight: 600; }
      </style>
      ${[...new Set([props.error ?? props.lastError, props.disabledReason].filter(Boolean))].map((message) => {
        if (message === ACCESS_EXPIRED_MESSAGE) {
          return html`<app-notice severity="warning" role="status">${message}<button class="btn btn-ghost btn-sm" type="button" @click=${props.onReconnect ?? props.onRefresh}>立即重连</button></app-notice>`;
        }
        if (message === CREDENTIALS_CHANGED_MESSAGE) {
          return html`<app-notice severity="info" role="status">${message}</app-notice>`;
        }
        const normalizedCode = message!.trim().toLowerCase();
        const isContextError = normalizedCode === "context_unrecoverable"
          || normalizedCode === "context_rapid_refill"
          || normalizedCode === "context_overflow"
          || normalizedCode.startsWith("summary rejected:");
        return html`
          <app-notice severity="error" role="alert">
            ${mapErrorMessage(message!)}
            ${isContextError
              ? html`
                  ${props.onCompact
                    ? html`<button class="btn btn-sm" type="button" ?disabled=${!canCompose || isBusy} @click=${props.onCompact}>压缩上下文</button>`
                    : nothing}
                  <button class="btn btn-ghost btn-sm" type="button" @click=${props.onNewSession}>开启新会话</button>
                `
              : nothing}
          </app-notice>
        `;
      })}
      ${props.receiptNotice
        ? html`
            <app-notice
              severity="warning"
              role="status"
              .dismissible=${!!props.onDismissReceiptNotice}
              @dismiss=${props.onDismissReceiptNotice}
            >
              ${props.receiptNotice}
              ${props.onRetryReceiptNotice
                ? html`
                    <button
                      class="btn btn-ghost btn-sm"
                      type="button"
                      ?disabled=${!props.connected || props.sending}
                      @click=${props.onRetryReceiptNotice}
                    >
                      重试发送
                    </button>
                  `
                : nothing}
            </app-notice>
          `
        : nothing}
      ${props.recoveryNotice && ![props.error, props.lastError, props.disabledReason].includes(props.recoveryNotice)
        ? html`<app-notice severity="warning" role="status" .dismissible=${!!props.onDismissRecoveryNotice} @dismiss=${props.onDismissRecoveryNotice}>${props.recoveryNotice}</app-notice>`
        : nothing}
      ${deletion.undoKey
        ? html`
            <app-notice severity="info" role="status" dismissible @dismiss=${() => { delete deletion.undoKey; requestUpdate(); }}>
              消息已隐藏
              <button class="btn btn-ghost btn-sm" type="button" @click=${() => { if (deletion.undoKey) deleted.restore(deletion.undoKey); delete deletion.undoKey; requestUpdate(); }}>撤销</button>
            </app-notice>
          `
        : nothing}
      ${props.focusMode
        ? html`<button class="chat-focus-exit" type="button" @click=${props.onToggleFocusMode} aria-label="Exit focus mode" title="Exit focus mode">${icons["x"]}</button>`
        : nothing}
      ${renderSearchBar(requestUpdate)} ${renderPinnedSection(props, pinned, requestUpdate)}

      <div class="chat-split-container ${sidebarOpen ? "chat-split-container--open" : ""}">
        <div
          class="chat-main ${turns.length && !props.loading && !vs.searchOpen ? "chat-main--history" : ""}"
          style="flex: ${sidebarOpen ? `0 0 ${splitRatio * 100}%` : "1 1 100%"}"
        >
          ${thread}
          <chat-history-nav .hidden=${!turns.length || props.loading || vs.searchOpen} .turns=${turns} .sessionKey=${props.sessionKey} .stream=${props.stream ?? ""} .onNavigate=${navigate}></chat-history-nav>
          ${props.showNewMessages || vs.historyReading
            ? html`<button class="btn chat-new-messages" type="button" @click=${returnToLatest}>${icons["arrow-down"]} 回到最新</button>`
            : nothing}
        </div>

        ${sidebarOpen
          ? html`
              <resizable-divider .splitRatio=${splitRatio} @resize=${(e: CustomEvent) => props.onSplitRatioChange?.(e.detail.splitRatio)}></resizable-divider>
              <div class="chat-sidebar">
                ${renderMarkdownSidebar({
                  content: props.sidebarContent ?? null,
                  error: props.sidebarError ?? null,
                  canvasHostUrl: props.canvasHostUrl,
                  embedSandboxMode: props.embedSandboxMode ?? "scripts",
                  allowExternalEmbedUrls: props.allowExternalEmbedUrls ?? false,
                  onClose: props.onCloseSidebar!,
                  onViewRawText: () => {
                    if (!props.sidebarContent || !props.onOpenSidebar) return;
                    if (props.sidebarContent.kind === "markdown") {
                      props.onOpenSidebar(buildSidebarContent(`\`\`\`\n${props.sidebarContent.content}\n\`\`\``));
                    } else if (props.sidebarContent.rawText?.trim()) {
                      props.onOpenSidebar(buildSidebarContent(`\`\`\`json\n${props.sidebarContent.rawText}\n\`\`\``));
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
                  (item) => {
                    const queueText = `${item.unconfirmedMessageId ? "待核对回执 · " : ""}${item.text || (item.attachments?.length ? `图片（${item.attachments.length}）` : "")}`;
                    return html`
                      <div class="chat-queue__item">
                        <div class="chat-queue__text">${queueText}</div>
                        <button class="btn chat-queue__remove" type="button" aria-label="移除队列消息" @click=${() => props.onQueueRemove(item.id)}>${icons["x"]}</button>
                      </div>
                    `;
                  },
                )}
              </div>
            </div>
          `
        : nothing}
      ${renderSideResult(props.sideResult, props.onDismissSideResult)}
      ${renderContextNotice(activeSession, props.sessions?.defaults?.contextTokens ?? null, {
        canCompact: canCompose && !isBusy,
        onCompact: props.onCompact,
        onNewSession: props.onNewSession,
      })}

      ${props.linkedInvestigationId
        ? html`
            <div class="agent-chat__input agent-chat__input--locked" data-chat-composer-locked role="region" aria-label="调查会话已锁定为只读">
              <div class="agent-chat__locked-info" title="调查会话不允许在对话页输入发送">
                <span class="agent-chat__locked-emblem" aria-hidden="true">${icons["lock"]}</span>
                <div class="agent-chat__locked-copy">
                  <span class="agent-chat__locked-title">会话已锁定（只读）· ${props.linkedInvestigationSource === "alert" ? "告警触发调查" : "已关联调查"}</span>
                  <span class="agent-chat__locked-desc">当前为调查产生的只读记录，无法在此进入输入状态；如需追问进度或补充线索，请前往调查详情页。</span>
                </div>
              </div>
              <div class="agent-chat__locked-actions">
                <button
                  class="btn btn-sm"
                  type="button"
                  @click=${() => exportChatMarkdown(props.messages, props.assistantName)}
                  title="导出对话"
                  aria-label="导出对话"
                  ?disabled=${props.messages.length === 0}
                >${icons["download"]} 导出</button>
                <button
                  class="btn-primary btn-sm"
                  type="button"
                  data-chat-goto-investigation
                  @click=${() => props.onOpenInvestigation?.(props.linkedInvestigationId!)}
                >前往调查继续排查 →</button>
              </div>
            </div>
          `
        : html`
      <div class="agent-chat__input">
        ${canCompose ? renderSlashMenu(requestUpdate, props) : nothing} ${renderAttachmentPreview(props)}
        <input
          type="file"
          accept=${CHAT_ATTACHMENT_ACCEPT}
          multiple
          class="agent-chat__file-input"
          ?disabled=${!canCompose || visionDisabled}
          @change=${(e: Event) => {
            const input = e.target as HTMLInputElement;
            if (input.files && props.onAttachmentsChange) appendChatFiles(input.files, props);
            input.value = "";
          }}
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
                if (visionDisabled) {
                  showToast("当前模型不支持图片输入，请先切换到支持视觉的模型", "warning");
                  return;
                }
                document.querySelector<HTMLInputElement>(".agent-chat__file-input")?.click();
              }}
              title=${visionDisabled
                ? "当前模型不支持图片输入，请切换到支持视觉的模型"
                : "添加图片附件（PNG/JPEG/WebP/GIF，单张 ≤ 5 MB，最多 4 张）"}
              aria-label=${visionDisabled ? "当前模型不支持图片输入" : "添加附件"}
              ?disabled=${!canCompose || visionDisabled}
            >${icons["paperclip"]}</button>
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
                  >${icons["lock"]}</button>
                `
              : nothing}
            ${showCharCounter
              ? html`<span class="agent-chat__char-count ${isDraftOverLimit ? "agent-chat__char-count--over" : ""}" role="status">${draftLength.toLocaleString()} / ${MAX_CHAT_MESSAGE_CHARS.toLocaleString()} 字</span>`
              : tokens
                ? html`<span class="agent-chat__token-count">${tokens}</span>`
                : nothing}
          </div>

          <div class="agent-chat__toolbar-right">
            ${props.composerSelectors ?? nothing}
            <button
              class="btn btn--ghost"
              @click=${() => exportChatMarkdown(props.messages, props.assistantName)}
              title="导出对话"
              aria-label="导出对话"
              ?disabled=${props.messages.length === 0}
            >${icons["download"]}</button>
            ${canAbort
              ? html`
                  ${Boolean(props.draft.trim()) && !props.draft.trim().startsWith("/")
                    ? html`
                        ${props.onSendMessage
                          ? html`
                              <button
                                class="btn btn-sm"
                                type="button"
                                data-chat-steer-btn
                                @click=${sendSteerNow}
                                ?disabled=${!canCompose || props.sending || isDraftOverLimit || (props.attachments?.length ?? 0) > 0}
                                title=${(props.attachments?.length ?? 0) > 0
                                  ? "插话暂不支持图片附件，请使用排队发送"
                                  : isDraftOverLimit
                                    ? `消息超出 ${MAX_CHAT_MESSAGE_CHARS.toLocaleString()} 字符上限`
                                    : "立即向正在运行的任务注入纠偏指令（Ctrl/Cmd+Enter）"}
                                aria-label="立即插话纠偏"
                              >立即插话</button>
                            `
                          : nothing}
                        <button
                          class="btn btn-ghost btn-sm"
                          type="button"
                          data-chat-queue-btn
                          @click=${() => { if (props.draft.trim()) inputHistory.push(props.draft); props.onSend(); }}
                          ?disabled=${!canCompose || props.sending || isDraftOverLimit}
                          title=${isDraftOverLimit ? `消息超出 ${MAX_CHAT_MESSAGE_CHARS.toLocaleString()} 字符上限` : "加入待发送队列，本轮结束后自动发送（Enter）"}
                          aria-label="加入待发送队列"
                        >排队发送</button>
                      `
                    : nothing}
                  <button
                    class="chat-send-btn chat-send-btn--stop"
                    @click=${props.onAbort}
                    .disabled=${Boolean(props.cancelRequested) || !canCompose}
                    title=${props.cancelRequested ? "取消请求已发送" : "停止生成"}
                    aria-label=${props.cancelRequested ? "等待取消确认" : "停止生成"}
                  >${icons["stop"]}</button>
                `
              : html`
                  <button
                    class="chat-send-btn"
                    @click=${() => { if (props.draft.trim()) inputHistory.push(props.draft); props.onSend(); }}
                    ?disabled=${!canCompose || props.sending || isDraftOverLimit}
                    title=${isDraftOverLimit ? `消息超出 ${MAX_CHAT_MESSAGE_CHARS.toLocaleString()} 字符上限` : isBusy ? "加入待发送队列" : "发送消息"}
                    aria-label=${isDraftOverLimit ? "消息超出长度上限" : isBusy ? "加入待发送队列" : "发送消息"}
                  >${icons["send"]}</button>
                `}
          </div>
        </div>
      </div>
        `}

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
      if (currentGroup) { result.push(currentGroup); currentGroup = null; }
      result.push(item);
      continue;
    }
    const normalized = normalizeMessage(item.message);
    const role = normalizeRoleForGrouping(normalized.role);
    const senderLabel = role.toLowerCase() === "user" ? (normalized.senderLabel ?? null) : null;
    const isStreaming = Boolean((item.message as Record<string, unknown>).isStreaming);
    if (
      !currentGroup ||
      role === "user" ||
      currentGroup.role !== role ||
      (role.toLowerCase() === "user" && currentGroup.senderLabel !== senderLabel)
    ) {
      if (currentGroup) result.push(currentGroup);
      currentGroup = {
        kind: "group",
        key: role === "assistant" && item.key.startsWith("assistant-run:") ? item.key : `group:${role}:${item.key}`,
        role,
        senderLabel,
        messages: [{ message: item.message, key: item.key }],
        timestamp: normalized.timestamp || Date.now(),
        isStreaming,
      };
    } else {
      currentGroup.messages.push({ message: item.message, key: item.key });
      currentGroup.isStreaming = isStreaming;
    }
  }
  if (currentGroup) result.push(currentGroup);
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

const hasPendingApprovalMarker = (message: unknown): boolean => {
  const raw = typeof message === "string" ? message : JSON.stringify(message ?? "");
  return raw.includes("APPROVAL_REQUIRED") || raw.includes("APPROVAL_PENDING");
};

function buildChatItems(props: ChatProps, historyStart: number, historyEnd: number): Array<ChatItem | MessageGroup> {
  const history = Array.isArray(props.messages) ? props.messages : [];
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
      const record = msg as { runId?: string; messageParts?: { runId?: string }; role?: string };
      if (projectionRunId && (record.runId ?? record.messageParts?.runId) === projectionRunId && record.role !== "user") continue;
      if (searchKey && !messageMatchesSearchQuery(msg, searchKey)) continue;
      const rows = messagePartsRenderRows(msg, toolOutputs) ?? [{ partId: null, message: msg }];
      for (const row of rows) {
        if (!showToolCalls && normalizeMessage(row.message).role.toLowerCase() === "toolresult" && !hasPendingApprovalMarker(row.message)) continue;
        items.push({ kind: "message", key: row.partId ? `part:${row.partId}` : messageKey(msg, i), message: row.message });
      }
    }
    historyItemsMemo = { historyRef: history, historyLen: history.length, historyStart, historyEnd, projectionRunId, showToolCalls, searchKey, items: items.slice() };
  }

  if (historyEnd < history.length) return groupMessages(items);

  if (props.messageProjection) {
    const projection = props.messageProjection;
    const projectedMessages = buildProjectionMessages(projection, history, props.streamStartedAt);
    const projectionToolOutputs = messagePartsToolOutputs(projectedMessages);
    for (const message of projectedMessages) {
      for (const row of messagePartsRenderRows(message, projectionToolOutputs) ?? []) {
        if (!props.showToolCalls && (row.message as { toolCallId?: string }).toolCallId && !hasPendingApprovalMarker(row.message)) continue;
        row.message.isStreaming = !projection.terminal;
        items.push({ kind: "message", key: `part:${row.partId}`, message: row.message });
      }
    }
    let hasVisibleProjectionRow = false;
    for (const row of projection.parts) {
      if (row.part.status !== "discarded") hasVisibleProjectionRow = true;
      if (
        props.showToolCalls &&
        row.part.type === "tool_input" &&
        row.part.status !== "discarded" &&
        !projection.parts.some((p) => p.part.type === "tool_call" && p.part.call.id === (row.part as { toolCallId: string }).toolCallId)
      ) {
        items.push({ kind: "message", key: `part:${row.part.id}`, message: { role: "assistant", content: `${row.part.name ?? "工具"}：正在生成参数（尚未执行）` } });
      }
    }
    if (!hasVisibleProjectionRow && !projection.terminal) {
      items.push({ kind: "reading-indicator", key: `assistant-run:${projection.runId}:waiting` });
    }
    return groupMessages(items);
  }

  if (props.stream !== null) {
    const key = props.runId ? `assistant-run:${props.runId}` : `stream:${props.sessionKey}:${props.streamStartedAt ?? "live"}`;
    items.push({ kind: "reading-indicator", key });
  }

  return groupMessages(items);
}

function messageKey(message: unknown, index: number): string {
  const m = message as Record<string, unknown>;
  const role = typeof m.role === "string" ? m.role : "unknown";
  const id = (typeof m.id === "string" && m.id) || (typeof m.messageId === "string" && m.messageId) || "";
  const ts = typeof m.timestamp === "number" ? m.timestamp : null;
  const toolCallId = typeof m.toolCallId === "string" ? m.toolCallId : "";
  if (toolCallId) {
    if (id) return `tool:${role}:${toolCallId}:${id}`;
    return ts != null ? `tool:${role}:${toolCallId}:${ts}:${index}` : `tool:${role}:${toolCallId}:${index}`;
  }
  if (id) return `msg:${id}`;
  const runId = typeof m.runId === "string" ? m.runId : "";
  if (runId && normalizeRoleForGrouping(role) === "assistant") return `assistant-run:${runId}`;
  return ts != null ? `msg:${role}:${ts}:${index}` : `msg:${role}:${index}`;
}
