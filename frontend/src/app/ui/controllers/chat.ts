import { clearChatRecoveryNotice } from "../chat/recovery-notice.ts";
import { hasActiveChatDisplayStream, hydrateChatProjections, resetChatProjection } from "../chat/message-projection.ts";
import { extractText, extractRawText } from "../chat/message-extract.ts";
import { reconcileChatRunLifecycle } from "../chat/run-lifecycle.ts";
import { formatConnectError } from "../connect-error.ts";
import { ChatAcceptanceTimeoutError, type DirectGatewayClient } from "../direct-gateway.ts";
import { normalizeLowercaseStringOrEmpty } from "../string-coerce.ts";
import type { ChatAttachment, ChatQueueItem } from "../ui-types.ts";
import { generateUUID } from "../uuid.ts";
import { isSessionFromUrl } from "../app-settings.ts";
import { chatSessionHost, registerChatSend, isCurrentChatSession, chatAccessDenial, denyChatSessions, allowChatSession } from "../chat-session-state.ts";
import { formatMissingOperatorReadScopeMessage, isMissingOperatorReadScopeError } from "./scope-errors.ts";

const SILENT_REPLY_PATTERN = /^\s*NO_REPLY\s*$/;
const SYNTHETIC_TRANSCRIPT_REPAIR_RESULT = "[slide] missing tool result in session history; inserted synthetic error result for transcript repair.";
const chatHistoryRequestVersions = new WeakMap<object, number>();

const isSilentReplyStream = (text: string): boolean => SILENT_REPLY_PATTERN.test(text);

function isAssistantSilentReply(message: unknown): boolean {
  if (!message || typeof message !== "object") return false;
  const entry = message as Record<string, unknown>;
  if (normalizeLowercaseStringOrEmpty(entry.role) !== "assistant") return false;
  if (typeof entry.text === "string") return isSilentReplyStream(entry.text);
  const text = extractText(message);
  return typeof text === "string" && isSilentReplyStream(text);
}

function shouldHideHistoryMessage(message: unknown): boolean {
  if (isAssistantSilentReply(message)) return true;
  if (!message || typeof message !== "object") return false;
  const role = normalizeLowercaseStringOrEmpty((message as Record<string, unknown>).role);
  return role === "toolresult" && extractText(message)?.trim() === SYNTHETIC_TRANSCRIPT_REPAIR_RESULT;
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
  chatSessionTitle?: string | null;
  chatLinkedInvestigationId?: string | null;
  chatLinkedInvestigationSource?: "alert" | "manual" | null;
};

export type ChatEventPayload = {
  runId: string;
  sessionKey: string;
  state: "delta" | "final" | "aborted" | "error";
  message?: unknown;
  errorMessage?: string;
};

export function clearDeniedChatAccess(state: ChatState, error: unknown): boolean {
  const denial = chatAccessDenial(error);
  if (!denial || !isCurrentChatSession(state)) return false;
  state.client?.restrictChatAccess?.(error, state.sessionKey);
  denyChatSessions(state, denial.message, denial.all);
  return true;
}

type SettingsCarrier = ChatState & {
  settings?: { sessionKey?: string; lastActiveSessionKey?: string; [key: string]: unknown };
  applySettings?: (next: Record<string, unknown>) => void;
};

export async function loadChatHistory(state: ChatState, opts?: { clearNotices?: boolean }) {
  state = chatSessionHost(state);
  if (!isCurrentChatSession(state)) return;
  if (opts?.clearNotices) { state.lastError = null; clearChatRecoveryNotice(state); }
  if (!state.client || !state.connected) return;
  const sessionKey = state.sessionKey.trim();
  const isLatest = (version: number) => chatHistoryRequestVersions.get(state as object) === version;
  const shouldApply = (version: number) => isCurrentChatSession(state) && isLatest(version) && state.sessionKey.trim() === sessionKey;

  if (!sessionKey) {
    state.chatSessionTitle = null;
    state.chatLinkedInvestigationId = null;
    state.chatLinkedInvestigationSource = null;
    if (!state.chatAccessDenied) {
      state.chatMessages = []; state.chatThinkingLevel = null; state.chatLoading = false;
      return;
    }
    const version = (chatHistoryRequestVersions.get(state as object) ?? 0) + 1;
    chatHistoryRequestVersions.set(state as object, version);
    state.chatLoading = true;
    try {
      await state.client.request("sessions.list");
      if (!shouldApply(version)) return;
      const wasDenied = allowChatSession(state);
      state.chatMessages = []; state.chatThinkingLevel = null;
      if (wasDenied) { state.lastError = null; state.client?.resumeChatObservation?.(""); }
      if (!hasActiveChatDisplayStream(state as unknown as Record<string, unknown>)) {
        resetChatProjection(state as unknown as Record<string, unknown>); state.chatStream = null; state.chatStreamStartedAt = null;
      }
    } catch (err) {
      if (shouldApply(version) && !clearDeniedChatAccess(state, err)) state.lastError = String(err);
    } finally {
      if (isLatest(version)) state.chatLoading = false;
    }
    return;
  }

  const version = (chatHistoryRequestVersions.get(state as object) ?? 0) + 1;
  chatHistoryRequestVersions.set(state as object, version);
  state.chatLoading = true;
  try {
    const res = await state.client.request<{
      messages?: Array<unknown>;
      thinkingLevel?: string;
      nextBefore?: number | null;
      sessionTitle?: string | null;
      linkedInvestigationId?: string | null;
      linkedInvestigationSource?: "alert" | "manual" | null;
    }>(
      "chat.history", { sessionKey, limit: 200, paged: true },
    );
    if (!shouldApply(version)) return;
    const pages = [Array.isArray(res.messages) ? res.messages : []];
    let before = res.nextBefore;
    while (before != null) {
      if (!Number.isSafeInteger(before) || before <= 0) throw new Error("Invalid history cursor");
      if (!state.client || !state.connected || !shouldApply(version)) return;
      const page = await state.client.request<{ messages?: unknown[]; nextBefore?: number | null }>(
        "chat.history", { sessionKey, limit: 200, paged: true, before },
      );
      if (!shouldApply(version)) return;
      pages.push(Array.isArray(page.messages) ? page.messages : []);
      if (page.nextBefore != null && page.nextBefore >= before) throw new Error("History cursor did not advance");
      before = page.nextBefore;
    }
    const messages = pages.reverse().flat();
    const wasDenied = allowChatSession(state);
    const activeDisplayRun = hasActiveChatDisplayStream(state as unknown as Record<string, unknown>) ? state.chatRunId : null;
    state.chatMessages = messages.filter((message) => {
      if (shouldHideHistoryMessage(message)) return false;
      const record = message as { role?: string; runId?: string; messageParts?: { runId?: string } };
      return !activeDisplayRun || record.role === "user" || (record.runId ?? record.messageParts?.runId) !== activeDisplayRun;
    });
    hydrateChatProjections(state as unknown as Record<string, unknown>, state.chatMessages);
    state.chatThinkingLevel = res.thinkingLevel ?? null;
    state.chatSessionTitle = typeof res.sessionTitle === "string" && res.sessionTitle.trim() ? res.sessionTitle.trim() : null;
    state.chatLinkedInvestigationId = typeof res.linkedInvestigationId === "string" && res.linkedInvestigationId ? res.linkedInvestigationId : null;
    state.chatLinkedInvestigationSource = res.linkedInvestigationSource === "alert" || res.linkedInvestigationSource === "manual"
      ? res.linkedInvestigationSource
      : null;
    const settingsHost = state as SettingsCarrier;
    if (isCurrentChatSession(state) && settingsHost.settings && typeof settingsHost.applySettings === "function" &&
      (settingsHost.settings.sessionKey !== sessionKey || settingsHost.settings.lastActiveSessionKey !== sessionKey)) {
      settingsHost.applySettings({ ...settingsHost.settings, sessionKey, lastActiveSessionKey: sessionKey });
    }
    if (wasDenied) { state.lastError = null; state.client?.resumeChatObservation?.(sessionKey); }
    if (hasActiveChatDisplayStream(state as unknown as Record<string, unknown>)) return;
    resetChatProjection(state as unknown as Record<string, unknown>);
    state.chatStream = null; state.chatStreamStartedAt = null;
  } catch (err) {
    if (!shouldApply(version)) return;
    const denial = chatAccessDenial(err);
    const trackedDeepLink = isSessionFromUrl(state);
    const isExplicitDeepLink = trackedDeepLink !== undefined
      ? trackedDeepLink
      : typeof location !== "undefined" && Boolean(new URLSearchParams(location.search).get("session")?.trim());
    if (denial && !denial.all) {
      const settingsHost = state as SettingsCarrier;
      if (settingsHost.settings && typeof settingsHost.applySettings === "function") {
        settingsHost.applySettings({
          ...settingsHost.settings,
          ...(settingsHost.settings.sessionKey === sessionKey ? { sessionKey: "" } : {}),
          ...(settingsHost.settings.lastActiveSessionKey === sessionKey ? { lastActiveSessionKey: "" } : {}),
        });
      }
      if (!isExplicitDeepLink) {
        allowChatSession(state);
        state.sessionKey = ""; state.chatMessages = []; state.chatQueue = []; state.chatThinkingLevel = null; state.lastError = null;
        state.chatRecoveryNotice = "上次打开的会话已不存在或不可见，已为你切换到新对话。";
        return;
      }
    }
    if (clearDeniedChatAccess(state, err)) return;
    if (isMissingOperatorReadScopeError(err)) {
      state.chatMessages = []; state.chatThinkingLevel = null;
      state.lastError = formatMissingOperatorReadScopeMessage("existing chat history");
    } else {
      state.lastError = String(err);
    }
  } finally {
    if (isLatest(version)) state.chatLoading = false;
  }
}

function buildApiAttachments(attachments?: ChatAttachment[]) {
  if (!attachments?.length) return undefined;
  return attachments
    .map((att) => {
      const match = /^data:([^;]+);base64,(.+)$/.exec(att.dataUrl);
      return match ? { type: "image", mimeType: match[1], content: match[2], ...(att.filename ? { filename: att.filename } : {}) } : null;
    })
    .filter((a): a is NonNullable<typeof a> => a !== null);
}

type UploadedAttachmentRef = { attachmentId: string; mimeType: string; filename?: string };
const uploadedAttachmentRefs = new WeakMap<ChatAttachment, { token: string | null; ref: UploadedAttachmentRef; expiresAt?: number }>();

function currentAuthToken(): string | null {
  if (typeof window === "undefined") return null;
  return (window as any).__apiClient?.getToken?.() ?? localStorage.getItem("token") ?? null;
}

async function resolveAttachmentsForSend(
  client: DirectGatewayClient,
  attachments?: ChatAttachment[],
): Promise<unknown[] | undefined> {
  if (!attachments?.length) return undefined;
  if (typeof client.uploadChatAttachments !== "function") {
    return buildApiAttachments(attachments);
  }
  const token = currentAuthToken();
  const now = Date.now();
  const refs: Array<UploadedAttachmentRef | null> = new Array(attachments.length).fill(null);
  const toUpload: Array<{ index: number; att: ChatAttachment; payload: { mimeType: string; dataBase64: string; filename?: string } }> = [];
  for (let i = 0; i < attachments.length; i++) {
    const att = attachments[i];
    const cached = uploadedAttachmentRefs.get(att);
    const stillFresh = !cached?.expiresAt || cached.expiresAt - 60_000 > now;
    if (cached && cached.token === token && stillFresh) {
      refs[i] = cached.ref;
      continue;
    }
    const match = /^data:([^;]+);base64,(.+)$/.exec(att.dataUrl);
    if (!match) continue;
    toUpload.push({
      index: i,
      att,
      payload: { mimeType: match[1], dataBase64: match[2], ...(att.filename ? { filename: att.filename } : {}) },
    });
  }
  if (toUpload.length > 0) {
    const uploaded = await client.uploadChatAttachments(toUpload.map((item) => item.payload));
    for (let i = 0; i < toUpload.length; i++) {
      const item = uploaded[i];
      if (!item) continue;
      const ref: UploadedAttachmentRef = {
        attachmentId: item.attachmentId,
        mimeType: item.mimeType,
        ...(item.filename ? { filename: item.filename } : {}),
      };
      uploadedAttachmentRefs.set(toUpload[i].att, { token, ref, expiresAt: item.expiresAt });
      refs[toUpload[i].index] = ref;
    }
  }
  const resolved = refs.filter((item): item is UploadedAttachmentRef => item !== null);
  return resolved.length > 0 ? resolved : undefined;
}

type UnconfirmedChat = { sessionKey: string; payload: string; runId: string; error: ChatAcceptanceTimeoutError; restoredDraftRevision?: number };
const unconfirmedChats = new WeakMap<ChatState, UnconfirmedChat[]>();

function setUnconfirmedChats(state: ChatState, attempts: UnconfirmedChat[]): void {
  unconfirmedChats.set(state, attempts);
  state.chatReceiptNotice = attempts[0]?.error.message ?? null;
}

export function updateChatDraft(state: Pick<ChatState, "chatMessage" | "chatAttachments" | "chatDraftRevision">, message: string, attachments = state.chatAttachments): void {
  state.chatDraftRevision = (state.chatDraftRevision ?? 0) + 1;
  state.chatMessage = message;
  state.chatAttachments = attachments;
}

export function restoreChatDraft(state: ChatState, draft: string, attachments: ChatAttachment[], messageId?: string): void {
  state = chatSessionHost(state);
  updateChatDraft(state, draft, attachments);
  const attempt = unconfirmedChats.get(state)?.find((item) => item.error.messageId === messageId);
  if (attempt) attempt.restoredDraftRevision = state.chatDraftRevision;
}

const chatPayload = (message: string, attachments?: ChatAttachment[]): string =>
  JSON.stringify({ message: message.trim(), attachments: buildApiAttachments(attachments) });

function findUnconfirmedChat(state: ChatState, payload: string): UnconfirmedChat | undefined {
  return unconfirmedChats.get(state)?.find(
    (item) => item.payload === payload && (item.sessionKey === state.sessionKey || item.error.getSessionKey() === state.sessionKey),
  );
}

export function unconfirmedChatMessageId(state: ChatState, message: string, attachments?: ChatAttachment[]): string | undefined {
  return findUnconfirmedChat(chatSessionHost(state), chatPayload(message, attachments))?.error.messageId;
}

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
    if (state.chatQueue?.some((item) => item.unconfirmedMessageId === messageId)) {
      state.chatQueue = state.chatQueue.filter((item) => item.unconfirmedMessageId !== messageId);
    }
    if (attempt.restoredDraftRevision !== undefined && state.chatDraftRevision === attempt.restoredDraftRevision) {
      updateChatDraft(state, "", []);
    }
  }
  return sameSession && sameRun;
}

export function dismissUnconfirmedChat(state: ChatState): void {
  state = chatSessionHost(state);
  const attempts = unconfirmedChats.get(state) ?? [];
  const remaining = attempts.filter(
    (item) => item.sessionKey !== state.sessionKey && item.error.getSessionKey() !== state.sessionKey,
  );
  setUnconfirmedChats(state, remaining);
  if (state.chatQueue?.some((item) => item.unconfirmedMessageId)) {
    const activeIds = new Set(remaining.map((item) => item.error.messageId));
    state.chatQueue = state.chatQueue.filter((item) => !item.unconfirmedMessageId || activeIds.has(item.unconfirmedMessageId));
  }
}

export async function retryUnconfirmedChat(state: ChatState): Promise<ChatSendResult> {
  state = chatSessionHost(state);
  if (!isCurrentChatSession(state) || state.chatAccessDenied || !state.client || !state.connected || state.chatSending || state.chatRunId) {
    return null;
  }
  const attempts = unconfirmedChats.get(state) ?? [];
  const attempt = attempts.find(
    (item) => item.sessionKey === state.sessionKey || item.error.getSessionKey() === state.sessionKey,
  );
  if (!attempt) return null;

  state.chatSending = true;
  state.lastError = null;
  clearChatRecoveryNotice(state);
  const runId = attempt.runId;
  registerChatSend(state, runId);
  state.chatRunId = runId;
  state.chatStream = "";
  state.chatStreamStartedAt = Date.now();
  const sendSessionKey = state.sessionKey;
  let updateSendingState = true;
  try {
    await attempt.error.retry();
    if (!isCurrentChatSession(state)) return null;
    setUnconfirmedChats(state, (unconfirmedChats.get(state) ?? []).filter((item) => item !== attempt));
    if (state.chatQueue?.some((item) => item.unconfirmedMessageId === attempt.error.messageId)) {
      state.chatQueue = state.chatQueue.filter((item) => item.unconfirmedMessageId !== attempt.error.messageId);
    }
    if (attempt.restoredDraftRevision !== undefined && state.chatDraftRevision === attempt.restoredDraftRevision) {
      updateChatDraft(state, "", []);
    }
    return { runId };
  } catch (err) {
    if (!isCurrentChatSession(state) || clearDeniedChatAccess(state, err)) return null;
    if ((state.chatRunId && state.chatRunId !== runId) ||
      (state.sessionKey !== sendSessionKey && !(err instanceof ChatAcceptanceTimeoutError && state.sessionKey === err.getSessionKey()))) {
      updateSendingState = false;
      return null;
    }
    state.chatRunId = null; state.chatStream = null; state.chatStreamStartedAt = null;
    if (err instanceof ChatAcceptanceTimeoutError) {
      registerChatSend(state, err.messageId);
      setUnconfirmedChats(state, [
        ...(unconfirmedChats.get(state) ?? []).filter((item) => item !== attempt),
        { ...attempt, error: err },
      ]);
      return { unconfirmedMessageId: err.messageId };
    }
    if (err instanceof Error && err.message.includes("重试资格已失效")) {
      setUnconfirmedChats(state, (unconfirmedChats.get(state) ?? []).filter((item) => item !== attempt));
    }
    state.lastError = formatConnectError(err);
    return null;
  } finally {
    if (updateSendingState) state.chatSending = false;
  }
}

async function requestChatSend(state: ChatState, params: { message: string; attachments?: ChatAttachment[]; runId: string }): Promise<string> {
  const sessionKey = state.sessionKey;
  const payload = chatPayload(params.message, params.attachments);
  const previous = findUnconfirmedChat(state, payload);
  const runId = previous?.runId ?? params.runId;
  registerChatSend(state, runId);
  if (previous && state.chatRunId === params.runId) state.chatRunId = runId;
  const draftThinkingLevel = !sessionKey.trim() && typeof state.chatThinkingLevel === "string" && state.chatThinkingLevel.trim()
    ? state.chatThinkingLevel.trim()
    : undefined;
  const draftOverride = !sessionKey.trim()
    ? (state as { chatModelOverrides?: Record<string, { value?: string } | null> }).chatModelOverrides?.[sessionKey]
    : undefined;
  const draftModel = typeof draftOverride?.value === "string" && draftOverride.value.trim()
    ? draftOverride.value.trim()
    : undefined;
  try {
    if (previous) {
      await previous.error.retry();
    } else {
      const attachments = params.attachments?.length
        ? await resolveAttachmentsForSend(state.client!, params.attachments)
        : undefined;
      await state.client!.request("chat.send", {
        sessionKey, message: params.message, deliver: false, idempotencyKey: runId, attachments,
        ...(draftThinkingLevel ? { thinkingLevel: draftThinkingLevel } : {}),
        ...(draftModel ? { model: draftModel } : {}),
      });
    }
    if (previous) setUnconfirmedChats(state, (unconfirmedChats.get(state) ?? []).filter((item) => item !== previous));
    return runId;
  } catch (error) {
    if ((error as { code?: string } | null)?.code === "ATTACHMENT_UNAVAILABLE" && params.attachments?.length) {
      for (const att of params.attachments) uploadedAttachmentRefs.delete(att);
    }
    if (error instanceof ChatAcceptanceTimeoutError && isCurrentChatSession(state)) {
      registerChatSend(state, error.messageId);
      setUnconfirmedChats(state, [...(unconfirmedChats.get(state) ?? []).filter((item) => item !== previous), { sessionKey, payload, runId, error }]);
    }
    throw error;
  }
}

function normalizeAssistantMessage(
  message: unknown,
  opts: { strictAborted?: boolean },
): Record<string, unknown> | null {
  if (!message || typeof message !== "object") return null;
  const candidate = message as Record<string, unknown>;
  if (typeof candidate.role === "string") {
    const role = opts.strictAborted ? candidate.role : normalizeLowercaseStringOrEmpty(candidate.role);
    if (role !== "assistant") return null;
  } else if (opts.strictAborted) {
    return null;
  }
  if (opts.strictAborted) return Array.isArray(candidate.content) ? candidate : null;
  return "content" in candidate || "text" in candidate ? candidate : null;
}

const attachRunId = (message: Record<string, unknown> | null, runId: string | null) =>
  message && runId ? { ...message, runId } : message;

type ChatSendResult = { runId?: string; unconfirmedMessageId?: string } | null;

export async function sendChatMessage(state: ChatState, message: string, attachments?: ChatAttachment[]): Promise<ChatSendResult> {
  state = chatSessionHost(state);
  const msg = message.trim();
  const hasAttachments = Boolean(attachments?.length);
  if (!isCurrentChatSession(state) || state.chatAccessDenied || state.chatLinkedInvestigationId || !state.client || !state.connected || (!msg && !hasAttachments)) return null;

  const now = Date.now();
  const contentBlocks: Array<{ type: string; text?: string; source?: unknown }> = [
    ...(msg ? [{ type: "text", text: msg }] : []),
    ...(attachments ?? []).map((att) => ({ type: "image", source: { type: "base64", media_type: att.mimeType, data: att.dataUrl } })),
  ];
  const retrying = findUnconfirmedChat(state, chatPayload(msg, attachments));
  const hasQuestion = state.chatMessages.some(
    (m) => (m as { role?: string } | null)?.role === "user" && (extractText(m) ?? "") === msg &&
      (!hasAttachments || JSON.stringify((m as { content?: unknown }).content) === JSON.stringify(contentBlocks)),
  );
  const optimisticMsg = (!retrying || !hasQuestion) ? { role: "user", content: contentBlocks, timestamp: now } : null;
  if (optimisticMsg) state.chatMessages = [...state.chatMessages, optimisticMsg];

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
    if ((state.chatRunId && state.chatRunId !== pendingRunId) ||
      (state.sessionKey !== sendSessionKey && !(err instanceof ChatAcceptanceTimeoutError && state.sessionKey === err.getSessionKey()))) {
      updateSendingState = false;
      return null;
    }
    state.chatRunId = null; state.chatStream = null; state.chatStreamStartedAt = null;
    if (err && typeof err === "object" && (err as { code?: string }).code === "CHAT_SESSION_INVESTIGATION_READONLY") {
      if (optimisticMsg) state.chatMessages = state.chatMessages.filter((m) => m !== optimisticMsg);
      const invId = (err as { investigationId?: unknown }).investigationId;
      if (typeof invId === "string" && invId) state.chatLinkedInvestigationId = invId;
      state.lastError = null;
      return null;
    }
    if (err instanceof ChatAcceptanceTimeoutError) return { unconfirmedMessageId: err.messageId };
    state.lastError = formatConnectError(err);
    return null;
  } finally {
    if (updateSendingState) state.chatSending = false;
  }
}

export async function sendDetachedChatMessage(state: ChatState, message: string, attachments?: ChatAttachment[]): Promise<ChatSendResult> {
  state = chatSessionHost(state);
  const msg = message.trim();
  if (!isCurrentChatSession(state) || state.chatAccessDenied || !state.client || !state.connected || (!msg && !attachments?.length)) return null;
  state.lastError = null;
  clearChatRecoveryNotice(state);
  try {
    const acceptedRunId = await requestChatSend(state, { message: msg, attachments, runId: generateUUID() });
    return isCurrentChatSession(state) ? { runId: acceptedRunId } : null;
  } catch (err) {
    if (!isCurrentChatSession(state) || clearDeniedChatAccess(state, err)) return null;
    if (err instanceof ChatAcceptanceTimeoutError) return { unconfirmedMessageId: err.messageId };
    state.lastError = formatConnectError(err);
    return null;
  }
}

export function handleChatEvent(state: ChatState, payload?: ChatEventPayload) {
  if (!isCurrentChatSession(state) || state.chatAccessDenied || !payload) return null;
  const sessionMatches = payload.sessionKey === state.sessionKey;
  const activeRunMatches = state.chatRunId !== null && typeof payload.runId === "string" && payload.runId === state.chatRunId;
  if (!sessionMatches && !activeRunMatches) return null;

  if (state.chatRunId && payload.runId !== state.chatRunId) {
    if (payload.state !== "final") return null;
    const finalMessage = attachRunId(normalizeAssistantMessage(payload.message, {}), payload.runId || null);
    if (finalMessage && !isAssistantSilentReply(finalMessage)) {
      state.chatMessages = [...state.chatMessages, finalMessage];
      return null;
    }
    return "final";
  }

  const terminalRunId = payload.runId ?? state.chatRunId;
  const reconcileTerminalRun = (outcome: "done" | "interrupted", sessionStatus: "done" | "failed" | "killed") =>
    reconcileChatRunLifecycle(state as unknown as Parameters<typeof reconcileChatRunLifecycle>[0], {
      outcome, sessionStatus, runId: terminalRunId, sessionKey: state.sessionKey,
      sessionKeys: sessionMatches ? [payload.sessionKey] : [], clearLocalRun: true, clearChatStream: true,
    });
  const appendAssistantMessageOrStream = (strictAborted: boolean) => {
    const normalized = attachRunId(normalizeAssistantMessage(payload.message, { strictAborted }), terminalRunId);
    if (normalized && !isAssistantSilentReply(normalized)) {
      state.chatMessages = [...state.chatMessages, normalized];
      return;
    }
    const streamedText = extractRawText(payload.message ?? {}) === "" ? "" : (state.chatStream ?? "");
    if (streamedText.trim() && !isSilentReplyStream(streamedText)) {
      state.chatMessages = [...state.chatMessages, { role: "assistant", runId: terminalRunId, content: [{ type: "text", text: streamedText }], timestamp: Date.now() }];
    }
  };

  if (payload.state === "delta") {
    const next = extractRawText(payload.message) === "" ? "" : extractText(payload.message);
    if (typeof next === "string" && !isSilentReplyStream(next)) state.chatStream = next;
  } else if (payload.state === "final") {
    appendAssistantMessageOrStream(false);
    reconcileTerminalRun("done", "done");
  } else if (payload.state === "aborted") {
    appendAssistantMessageOrStream(true);
    reconcileTerminalRun("interrupted", "killed");
  } else if (payload.state === "error") {
    reconcileTerminalRun("interrupted", "failed");
    state.lastError = payload.errorMessage ?? "chat error";
  }
  return payload.state;
}
