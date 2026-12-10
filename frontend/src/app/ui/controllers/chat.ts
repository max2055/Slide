import { clearChatRecoveryNotice } from '../chat/recovery-notice.ts';
import { resetToolStream } from "../app-tool-stream.ts";
import { hasActiveChatDisplayStream, hydrateChatProjections } from '../chat/message-projection.ts';
import { extractText, extractRawText } from "../chat/message-extract.ts";
import { reconcileChatRunLifecycle } from "../chat/run-lifecycle.ts";
import { formatConnectError } from "../connect-error.ts";
import { ChatAcceptanceTimeoutError, type DirectGatewayClient } from "../direct-gateway.ts";
import { normalizeLowercaseStringOrEmpty } from "../string-coerce.ts";
import type { ChatAttachment, ChatQueueItem } from "../ui-types.ts";
import { generateUUID } from "../uuid.ts";
import { isSessionFromUrl } from "../app-settings.ts";
import { chatSessionHost, registerChatSend, isCurrentChatSession, chatAccessDenial, denyChatSessions, allowChatSession } from '../chat-session-state.ts';
import {
  formatMissingOperatorReadScopeMessage,
  isMissingOperatorReadScopeError,
} from "./scope-errors.ts";

const SILENT_REPLY_PATTERN = /^\s*NO_REPLY\s*$/;
const SYNTHETIC_TRANSCRIPT_REPAIR_RESULT =
  "[slide] missing tool result in session history; inserted synthetic error result for transcript repair.";
const chatHistoryRequestVersions = new WeakMap<object, number>();

function beginChatHistoryRequest(state: ChatState): number {
  const key = state as object;
  const nextVersion = (chatHistoryRequestVersions.get(key) ?? 0) + 1;
  chatHistoryRequestVersions.set(key, nextVersion);
  return nextVersion;
}

function isLatestChatHistoryRequest(state: ChatState, version: number): boolean {
  return chatHistoryRequestVersions.get(state as object) === version;
}

function shouldApplyChatHistoryResult(
  state: ChatState,
  version: number,
  sessionKey: string,
): boolean {
  return isCurrentChatSession(state) && isLatestChatHistoryRequest(state, version) && state.sessionKey.trim() === sessionKey;
}

function isSilentReplyStream(text: string): boolean {
  return SILENT_REPLY_PATTERN.test(text);
}
/** Client-side defense-in-depth: detect assistant messages whose text is purely NO_REPLY. */
function isAssistantSilentReply(message: unknown): boolean {
  if (!message || typeof message !== "object") {
    return false;
  }
  const entry = message as Record<string, unknown>;
  const role = normalizeLowercaseStringOrEmpty(entry.role);
  if (role !== "assistant") {
    return false;
  }
  // entry.text takes precedence — matches gateway extractAssistantTextForSilentCheck
  if (typeof entry.text === "string") {
    return isSilentReplyStream(entry.text);
  }
  const text = extractText(message);
  return typeof text === "string" && isSilentReplyStream(text);
}

function isSyntheticTranscriptRepairToolResult(message: unknown): boolean {
  if (!message || typeof message !== "object") {
    return false;
  }
  const entry = message as Record<string, unknown>;
  const role = normalizeLowercaseStringOrEmpty(entry.role);
  if (role !== "toolresult") {
    return false;
  }
  const text = extractText(message);
  return typeof text === "string" && text.trim() === SYNTHETIC_TRANSCRIPT_REPAIR_RESULT;
}

function shouldHideHistoryMessage(message: unknown): boolean {
  return isAssistantSilentReply(message) || isSyntheticTranscriptRepairToolResult(message);
}

export type ChatState = {
  client: DirectGatewayClient | null;
  connected: boolean;
  sessionKey: string;
  chatLoading: boolean;
  chatMessages: unknown[];
  chatThinkingLevel: string | null;
  chatSending: boolean;
  chatMessage: string;
  chatAttachments: ChatAttachment[];
  chatDraftRevision?: number;
  chatReceiptNotice?: string | null;
  chatQueue?: ChatQueueItem[];
  chatRunId: string | null;
  chatStream: string | null;
  chatStreamStartedAt: number | null;
  lastError: string | null;
  chatRecoveryNotice?: string | null;
  chatAccessDenied?: boolean;
};

export type ChatEventPayload = {
  runId: string;
  sessionKey: string;
  state: "delta" | "final" | "aborted" | "error";
  message?: unknown;
  errorMessage?: string;
};

function maybeResetToolStream(state: ChatState) {
  const toolHost = state as ChatState & Partial<Parameters<typeof resetToolStream>[0]>;
  if (
    toolHost.toolStreamById instanceof Map &&
    Array.isArray(toolHost.toolStreamOrder) &&
    Array.isArray(toolHost.chatToolMessages) &&
    Array.isArray(toolHost.chatStreamSegments)
  ) {
    resetToolStream(toolHost as Parameters<typeof resetToolStream>[0]);
  }
}

export function clearDeniedChatAccess(state: ChatState, error: unknown): boolean {
  const denial = chatAccessDenial(error);
  if (!denial || !isCurrentChatSession(state)) return false;
  state.client?.restrictChatAccess?.(error, state.sessionKey);
  denyChatSessions(state, denial.message, denial.all);
  return true;
}

export async function loadChatHistory(state: ChatState, opts?: { clearNotices?: boolean }) {
  state = chatSessionHost(state);
  if (!isCurrentChatSession(state)) return;
  if (opts?.clearNotices) {
    state.lastError = null;
    clearChatRecoveryNotice(state);
  }
  if (!state.client || !state.connected) return;
  const sessionKey = state.sessionKey.trim();
  if (!sessionKey) {
    if (!state.chatAccessDenied) {
      state.chatMessages = [];
      state.chatThinkingLevel = null;
      state.chatLoading = false;
      return;
    }
    const requestVersion = beginChatHistoryRequest(state);
    state.chatLoading = true;
    try {
      await state.client.request("sessions.list");
      if (!shouldApplyChatHistoryResult(state, requestVersion, sessionKey)) {
        return;
      }
      const wasDenied = allowChatSession(state);
      state.chatMessages = [];
      state.chatThinkingLevel = null;
      if (wasDenied) {
        state.lastError = null;
        state.client?.resumeChatObservation?.("");
      }
      if (!hasActiveChatDisplayStream(state as unknown as Record<string, unknown>)) {
        maybeResetToolStream(state);
        state.chatStream = null;
        state.chatStreamStartedAt = null;
      }
    } catch (err) {
      if (!shouldApplyChatHistoryResult(state, requestVersion, sessionKey)) {
        return;
      }
      if (!clearDeniedChatAccess(state, err)) {
        state.lastError = String(err);
      }
    } finally {
      if (isLatestChatHistoryRequest(state, requestVersion)) {
        state.chatLoading = false;
      }
    }
    return;
  }
  const requestVersion = beginChatHistoryRequest(state);
  state.chatLoading = true;
  try {
    const res = await state.client.request<{ messages?: Array<unknown>; thinkingLevel?: string; nextBefore?: number | null }>(
      "chat.history",
      { sessionKey, limit: 200, paged: true },
    );
    if (!shouldApplyChatHistoryResult(state, requestVersion, sessionKey)) {
      return;
    }
    const pages = [Array.isArray(res.messages) ? res.messages : []];
    let before = res.nextBefore;
    while (before != null) {
      if (!Number.isSafeInteger(before) || before <= 0) throw new Error('Invalid history cursor');
      if (!state.client || !state.connected || !shouldApplyChatHistoryResult(state, requestVersion, sessionKey)) return;
      const page = await state.client.request<{ messages?: unknown[]; nextBefore?: number | null }>(
        "chat.history", { sessionKey, limit: 200, paged: true, before },
      );
      if (!shouldApplyChatHistoryResult(state, requestVersion, sessionKey)) return;
      pages.push(Array.isArray(page.messages) ? page.messages : []);
      if (page.nextBefore != null && page.nextBefore >= before) throw new Error('History cursor did not advance');
      before = page.nextBefore;
    }
    const messages = pages.reverse().flat();
    const wasDenied = allowChatSession(state);
    const activeDisplayRun = hasActiveChatDisplayStream(state as unknown as Record<string, unknown>) ? state.chatRunId : null;
    state.chatMessages = messages.filter((message) => {
      if (shouldHideHistoryMessage(message)) return false;
      const record = message as { role?: string; runId?: string; messageParts?: { runId?: string } };
      // The live snapshot owns this run's assistant/tool display. Keep older
      // turns and its user prompt; terminal history will replace the live run.
      return !activeDisplayRun || record.role === 'user'
        || (record.runId ?? record.messageParts?.runId) !== activeDisplayRun;
    });
    hydrateChatProjections(state as unknown as Record<string, unknown>, state.chatMessages);
    state.chatThinkingLevel = res.thinkingLevel ?? null;
    const verifiedSettingsHost = state as ChatState & {
      settings?: { sessionKey?: string; lastActiveSessionKey?: string; [key: string]: unknown };
      applySettings?: (next: Record<string, unknown>) => void;
    };
    if (
      isCurrentChatSession(state) &&
      verifiedSettingsHost.settings &&
      typeof verifiedSettingsHost.applySettings === "function" &&
      (verifiedSettingsHost.settings.sessionKey !== sessionKey ||
        verifiedSettingsHost.settings.lastActiveSessionKey !== sessionKey)
    ) {
      verifiedSettingsHost.applySettings({
        ...verifiedSettingsHost.settings,
        sessionKey,
        lastActiveSessionKey: sessionKey,
      });
    }
    if (wasDenied) {
      state.lastError = null;
      state.client?.resumeChatObservation?.(sessionKey);
    }
    if (hasActiveChatDisplayStream(state as unknown as Record<string, unknown>)) return;
    // Clear all streaming state — history includes tool results and text
    // inline, so keeping streaming artifacts would cause duplicates.
    maybeResetToolStream(state);
    state.chatStream = null;
    state.chatStreamStartedAt = null;
  } catch (err) {
    if (!shouldApplyChatHistoryResult(state, requestVersion, sessionKey)) {
      return;
    }
    const denial = chatAccessDenial(err);
    const trackedDeepLink = isSessionFromUrl(state);
    const isExplicitSessionDeepLink = trackedDeepLink !== undefined
      ? trackedDeepLink
      : typeof location !== "undefined" && Boolean(new URLSearchParams(location.search).get("session")?.trim());
    if (denial && !denial.all) {
      const settingsHost = state as ChatState & {
        settings?: { sessionKey?: string; lastActiveSessionKey?: string; [key: string]: unknown };
        applySettings?: (next: Record<string, unknown>) => void;
      };
      if (settingsHost.settings && typeof settingsHost.applySettings === "function") {
        settingsHost.applySettings({
          ...settingsHost.settings,
          ...(settingsHost.settings.sessionKey === sessionKey ? { sessionKey: "" } : {}),
          ...(settingsHost.settings.lastActiveSessionKey === sessionKey ? { lastActiveSessionKey: "" } : {}),
        });
      }
      if (!isExplicitSessionDeepLink) {
        allowChatSession(state);
        state.sessionKey = "";
        state.chatMessages = [];
        state.chatThinkingLevel = null;
        state.lastError = null;
        state.chatRecoveryNotice = "上次打开的会话已不存在或不可见，已为你切换到新对话。";
        return;
      }
    }
    if (clearDeniedChatAccess(state, err)) return;
    if (isMissingOperatorReadScopeError(err)) {
      state.chatMessages = [];
      state.chatThinkingLevel = null;
      state.lastError = formatMissingOperatorReadScopeMessage("existing chat history");
    } else {
      state.lastError = String(err);
    }
  } finally {
    if (isLatestChatHistoryRequest(state, requestVersion)) {
      state.chatLoading = false;
    }
  }
}

function dataUrlToBase64(dataUrl: string): { content: string; mimeType: string } | null {
  const match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
  if (!match) {
    return null;
  }
  return { mimeType: match[1], content: match[2] };
}

function buildApiAttachments(attachments?: ChatAttachment[]) {
  const hasAttachments = attachments && attachments.length > 0;
  return hasAttachments
    ? attachments
        .map((att) => {
          const parsed = dataUrlToBase64(att.dataUrl);
          if (!parsed) {
            return null;
          }
          return {
            type: "image",
            mimeType: parsed.mimeType,
            content: parsed.content,
          };
        })
        .filter((a): a is NonNullable<typeof a> => a !== null)
    : undefined;
}

type UnconfirmedChat = {
  sessionKey: string;
  payload: string;
  runId: string;
  error: ChatAcceptanceTimeoutError;
  restoredDraftRevision?: number;
};
const unconfirmedChats = new WeakMap<ChatState, UnconfirmedChat[]>();

function setUnconfirmedChats(state: ChatState, attempts: UnconfirmedChat[]): void {
  unconfirmedChats.set(state, attempts);
  state.chatReceiptNotice = attempts[0]?.error.message ?? null;
}

export function updateChatDraft(
  state: Pick<ChatState, "chatMessage" | "chatAttachments" | "chatDraftRevision">,
  message: string,
  attachments = state.chatAttachments,
): void {
  state.chatDraftRevision = (state.chatDraftRevision ?? 0) + 1;
  state.chatMessage = message;
  state.chatAttachments = attachments;
}

export function restoreChatDraft(
  state: ChatState, draft: string, attachments: ChatAttachment[], messageId?: string,
): void {
  state = chatSessionHost(state);
  updateChatDraft(state, draft, attachments);
  const attempt = unconfirmedChats.get(state)?.find(item => item.error.messageId === messageId);
  if (attempt) attempt.restoredDraftRevision = state.chatDraftRevision;
}

function chatPayload(message: string, attachments?: ChatAttachment[]): string {
  return JSON.stringify({ message: message.trim(), attachments: buildApiAttachments(attachments) });
}

function findUnconfirmedChat(state: ChatState, payload: string): UnconfirmedChat | undefined {
  const sessionKey = state.sessionKey;
  return unconfirmedChats.get(state)?.find((item) => item.payload === payload
    && (item.sessionKey === sessionKey || item.error.getSessionKey() === sessionKey));
}

export function unconfirmedChatMessageId(state: ChatState, message: string, attachments?: ChatAttachment[]): string | undefined {
  return findUnconfirmedChat(chatSessionHost(state), chatPayload(message, attachments))?.error.messageId;
}

/** Late acceptance clears the retry draft without stealing a different session/run. */
export function confirmChatSend(state: ChatState, messageId?: string, accepted = true): boolean {
  state = chatSessionHost(state);
  if (!isCurrentChatSession(state) || state.chatAccessDenied) return false;
  const attempts = unconfirmedChats.get(state) ?? [];
  const attempt = attempts.find((item) => item.error.messageId === messageId);
  if (!attempt) return true;
  const sameSession = state.sessionKey === attempt.sessionKey || state.sessionKey === attempt.error.getSessionKey();
  const sameRun = !state.chatRunId || state.chatRunId === attempt.runId;
  if (accepted && sameSession) {
    setUnconfirmedChats(state, attempts.filter((item) => item !== attempt));
    if (state.chatQueue?.some(item => item.unconfirmedMessageId === messageId)) {
      state.chatQueue = state.chatQueue.filter(item => item.unconfirmedMessageId !== messageId);
    }
    if (attempt.restoredDraftRevision !== undefined && state.chatDraftRevision === attempt.restoredDraftRevision) {
      updateChatDraft(state, "", []);
    }
  }
  return sameSession && sameRun;
}

async function requestChatSend(
  state: ChatState,
  params: { message: string; attachments?: ChatAttachment[]; runId: string },
): Promise<string> {
  const sessionKey = state.sessionKey;
  const attachments = buildApiAttachments(params.attachments);
  const payload = JSON.stringify({ message: params.message, attachments });
  const previous = findUnconfirmedChat(state, payload);
  const runId = previous?.runId ?? params.runId;
  registerChatSend(state, runId);
  if (previous && state.chatRunId === params.runId) state.chatRunId = runId;
  try {
    if (previous) {
      await previous.error.retry();
    } else {
      await state.client!.request("chat.send", {
        sessionKey, message: params.message, deliver: false,
        idempotencyKey: runId, attachments,
      });
    }
    if (previous) setUnconfirmedChats(state, (unconfirmedChats.get(state) ?? []).filter((item) => item !== previous));
    return runId;
  } catch (error) {
    if (error instanceof ChatAcceptanceTimeoutError && isCurrentChatSession(state)) {
      registerChatSend(state, error.messageId);
      setUnconfirmedChats(state, [
        ...(unconfirmedChats.get(state) ?? []).filter((item) => item !== previous),
        { sessionKey, payload, runId, error },
      ]);
    }
    throw error;
  }
}

type AssistantMessageNormalizationOptions = {
  roleRequirement: "required" | "optional";
  roleCaseSensitive?: boolean;
  requireContentArray?: boolean;
  allowTextField?: boolean;
};

function normalizeAssistantMessage(
  message: unknown,
  options: AssistantMessageNormalizationOptions,
): Record<string, unknown> | null {
  if (!message || typeof message !== "object") {
    return null;
  }
  const candidate = message as Record<string, unknown>;
  const roleValue = candidate.role;
  if (typeof roleValue === "string") {
    const role = options.roleCaseSensitive ? roleValue : normalizeLowercaseStringOrEmpty(roleValue);
    if (role !== "assistant") {
      return null;
    }
  } else if (options.roleRequirement === "required") {
    return null;
  }

  if (options.requireContentArray) {
    return Array.isArray(candidate.content) ? candidate : null;
  }
  if (!("content" in candidate) && !(options.allowTextField && "text" in candidate)) {
    return null;
  }
  return candidate;
}

function normalizeAbortedAssistantMessage(message: unknown): Record<string, unknown> | null {
  return normalizeAssistantMessage(message, {
    roleRequirement: "required",
    roleCaseSensitive: true,
    requireContentArray: true,
  });
}

function normalizeFinalAssistantMessage(message: unknown): Record<string, unknown> | null {
  return normalizeAssistantMessage(message, {
    roleRequirement: "optional",
    allowTextField: true,
  });
}

function attachRunId(
  message: Record<string, unknown> | null,
  runId: string | null,
): Record<string, unknown> | null {
  if (!message || !runId) return message;
  return { ...message, runId };
}

type ChatSendResult = { runId?: string; unconfirmedMessageId?: string } | null;

export async function sendChatMessage(
  state: ChatState,
  message: string,
  attachments?: ChatAttachment[],
): Promise<ChatSendResult> {
  state = chatSessionHost(state);
  if (!isCurrentChatSession(state) || state.chatAccessDenied || !state.client || !state.connected) {
    return null;
  }
  const msg = message.trim();
  const hasAttachments = attachments && attachments.length > 0;
  if (!msg && !hasAttachments) {
    return null;
  }

  const now = Date.now();

  // Build user message content blocks
  const contentBlocks: Array<{ type: string; text?: string; source?: unknown }> = [];
  if (msg) {
    contentBlocks.push({ type: "text", text: msg });
  }
  // Add image previews to the message for display
  if (hasAttachments) {
    for (const att of attachments) {
      contentBlocks.push({
        type: "image",
        source: { type: "base64", media_type: att.mimeType, data: att.dataUrl },
      });
    }
  }

  const retrying = findUnconfirmedChat(state, chatPayload(msg, attachments));
  const hasQuestion = state.chatMessages.some(message => (message as { role?: string } | null)?.role === 'user'
    && (extractText(message) ?? "") === msg
    && (!hasAttachments || JSON.stringify((message as { content?: unknown }).content) === JSON.stringify(contentBlocks)));
  if (!retrying || !hasQuestion) state.chatMessages = [
    ...state.chatMessages,
    {
      role: "user",
      content: contentBlocks,
      timestamp: now,
    },
  ];

  state.chatSending = true;
  state.lastError = null;
  clearChatRecoveryNotice(state);
  const runId = generateUUID();
  state.chatRunId = runId;
  state.chatStream = "";
  state.chatStreamStartedAt = now;

  const sendSessionKey = state.sessionKey;
  const sending = requestChatSend(state, { message: msg, attachments, runId });
  const pendingRunId = state.chatRunId;
  let updateSendingState = true;
  try {
    const acceptedRunId = await sending;
    return isCurrentChatSession(state) ? { runId: acceptedRunId } : null;
  } catch (err) {
    if (!isCurrentChatSession(state) || clearDeniedChatAccess(state, err)) return null;
    // A rejected send belongs to its original session, even after navigation.
    if ((state.chatRunId && state.chatRunId !== pendingRunId)
      || (state.sessionKey !== sendSessionKey
        && !(err instanceof ChatAcceptanceTimeoutError && state.sessionKey === err.getSessionKey()))) {
      updateSendingState = false;
      return null;
    }
    state.chatRunId = null;
    state.chatStream = null;
    state.chatStreamStartedAt = null;
    if (err instanceof ChatAcceptanceTimeoutError) return { unconfirmedMessageId: err.messageId };
    state.lastError = formatConnectError(err);
    return null;
  } finally {
    if (updateSendingState) state.chatSending = false;
  }
}

export async function sendDetachedChatMessage(
  state: ChatState,
  message: string,
  attachments?: ChatAttachment[],
): Promise<ChatSendResult> {
  state = chatSessionHost(state);
  if (!isCurrentChatSession(state) || state.chatAccessDenied || !state.client || !state.connected) {
    return null;
  }
  const msg = message.trim();
  const hasAttachments = attachments && attachments.length > 0;
  if (!msg && !hasAttachments) {
    return null;
  }
  state.lastError = null;
  clearChatRecoveryNotice(state);
  const runId = generateUUID();
  try {
    const acceptedRunId = await requestChatSend(state, { message: msg, attachments, runId });
    return isCurrentChatSession(state) ? { runId: acceptedRunId } : null;
  } catch (err) {
    if (!isCurrentChatSession(state) || clearDeniedChatAccess(state, err)) return null;
    if (err instanceof ChatAcceptanceTimeoutError) return { unconfirmedMessageId: err.messageId };
    state.lastError = formatConnectError(err);
    return null;
  }
}

export function handleChatEvent(state: ChatState, payload?: ChatEventPayload) {
  if (!isCurrentChatSession(state) || state.chatAccessDenied || !payload) {
    return null;
  }
  const sessionMatches = payload.sessionKey === state.sessionKey;
  const activeRunMatches =
    state.chatRunId !== null &&
    typeof payload.runId === "string" &&
    payload.runId === state.chatRunId;
  if (!sessionMatches && !activeRunMatches) {
    return null;
  }

  // Terminal events for the active client run carry runId; missing-runId events are unowned.
  // Final from another run (e.g. sub-agent announce): refresh history to show new message.
  // Triggered when a sub-agent announces completion from a different runId.
  if (state.chatRunId && payload.runId !== state.chatRunId) {
    if (payload.state === "final") {
      const finalMessage = attachRunId(
        normalizeFinalAssistantMessage(payload.message),
        payload.runId || null,
      );
      if (finalMessage && !isAssistantSilentReply(finalMessage)) {
        state.chatMessages = [...state.chatMessages, finalMessage];
        return null;
      }
      return "final";
    }
    return null;
  }

  const terminalRunId = payload.runId ?? state.chatRunId;
  const reconcileTerminalRun = (
    outcome: "done" | "interrupted",
    sessionStatus: "done" | "failed" | "killed",
  ) =>
    reconcileChatRunLifecycle(state as unknown as Parameters<typeof reconcileChatRunLifecycle>[0], {
      outcome,
      sessionStatus,
      runId: terminalRunId,
      sessionKey: state.sessionKey,
      sessionKeys: payload.sessionKey === state.sessionKey ? [payload.sessionKey] : [],
      clearLocalRun: true,
      clearChatStream: true,
    });

  if (payload.state === "delta") {
    const next = extractRawText(payload.message) === "" ? "" : extractText(payload.message);
    if (typeof next === "string" && !isSilentReplyStream(next)) {
      state.chatStream = next;
    }
  } else if (payload.state === "final") {
    const finalMessage = attachRunId(
      normalizeFinalAssistantMessage(payload.message),
      terminalRunId,
    );
    if (finalMessage && !isAssistantSilentReply(finalMessage)) {
      state.chatMessages = [...state.chatMessages, finalMessage];
    } else if (extractRawText(payload.message ?? {}) !== "" && state.chatStream?.trim() && !isSilentReplyStream(state.chatStream)) {
      state.chatMessages = [
        ...state.chatMessages,
        {
          role: "assistant",
          runId: terminalRunId,
          content: [{ type: "text", text: state.chatStream }],
          timestamp: Date.now(),
        },
      ];
    }
    reconcileTerminalRun("done", "done");
  } else if (payload.state === "aborted") {
    const normalizedMessage = attachRunId(
      normalizeAbortedAssistantMessage(payload.message),
      terminalRunId,
    );
    if (normalizedMessage && !isAssistantSilentReply(normalizedMessage)) {
      state.chatMessages = [...state.chatMessages, normalizedMessage];
    } else {
      const streamedText = extractRawText(payload.message ?? {}) === "" ? "" : state.chatStream ?? "";
      if (streamedText.trim() && !isSilentReplyStream(streamedText)) {
        state.chatMessages = [
          ...state.chatMessages,
          {
            role: "assistant",
            runId: terminalRunId,
            content: [{ type: "text", text: streamedText }],
            timestamp: Date.now(),
          },
        ];
      }
    }
    reconcileTerminalRun("interrupted", "killed");
  } else if (payload.state === "error") {
    reconcileTerminalRun("interrupted", "failed");
    state.lastError = payload.errorMessage ?? "chat error";
  }
  return payload.state;
}
