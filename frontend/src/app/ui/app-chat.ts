import { setLastActiveSessionKey } from "./app-last-active-session.ts";
import { scheduleChatScroll, resetChatScroll } from "./app-scroll.ts";
import { resetChatProjection } from "./chat/message-projection.ts";
import type { ChatSideResult } from "./chat/side-result.ts";
import { executeSlashCommand } from "./chat/slash-command-executor.ts";
import { parseSlashCommand } from "./chat/slash-commands.ts";
import { persistChatQueue } from "./chat/queue-storage.ts";
import {
  loadChatHistory, sendChatMessage, sendDetachedChatMessage, restoreChatDraft,
  unconfirmedChatMessageId, updateChatDraft, type ChatState,
} from "./controllers/chat.ts";
import { loadSessions, type SessionsState } from "./controllers/sessions.ts";
import type { DirectGatewayClient } from "./direct-gateway.ts";
import { normalizeBasePath } from "./navigation.ts";
import { parseAgentSessionKey } from "./session-key.ts";
import { normalizeLowercaseStringOrEmpty } from "./string-coerce.ts";
import type { ChatModelOverride, ModelCatalogEntry, SessionsListResult } from "./types.ts";
import type { ChatAttachment, ChatQueueItem } from "./ui-types.ts";
import { generateUUID } from "./uuid.ts";
import { chatSessionHost, isCurrentChatSession, isVisibleChatSession } from "./chat-session-state.ts";

export type ChatHost = {
  client: DirectGatewayClient | null;
  chatMessages: unknown[];
  chatStream: string | null;
  connected: boolean;
  chatMessage: string;
  chatAttachments: ChatAttachment[];
  chatDraftRevision?: number;
  chatQueue: ChatQueueItem[];
  chatRunId: string | null;
  chatSending: boolean;
  chatCancelRequested?: boolean;
  lastError?: string | null;
  sessionKey: string;
  basePath: string;
  hello: Record<string, unknown> | null;
  chatAvatarUrl: string | null;
  chatSideResult?: ChatSideResult | null;
  chatSideResultTerminalRuns?: Set<string>;
  chatModelOverrides: Record<string, ChatModelOverride | null>;
  chatModelsLoading: boolean;
  chatModelCatalog: ModelCatalogEntry[];
  sessionsResult?: SessionsListResult | null;
  updateComplete?: Promise<unknown>;
  refreshSessionsAfterChat: Set<string>;
  onSlashAction?: (action: string) => void;
};

export const CHAT_SESSIONS_ACTIVE_MINUTES = 0;
export const CHAT_SESSIONS_REFRESH_LIMIT = 100;
export const MAX_CHAT_MESSAGE_CHARS = 32_000;
export type ChatSendOutcome = "sent" | "queued" | "unconfirmed" | "failed";

const NON_QUEUED_SLASH_COMMANDS = new Set(["stop", "focus", "export-session", "steer", "redirect", "new", "clear"]);
const reconnectingToSendHosts = new WeakSet<object>();
const chatAvatarRequestVersions = new WeakMap<object, number>();

export const isChatBusy = (host: ChatHost) => host.chatSending || Boolean(host.chatRunId);
export const isChatStopCommand = (text: string) => normalizeLowercaseStringOrEmpty(text) === "/stop";

function isChatResetCommand(text: string): boolean {
  const n = normalizeLowercaseStringOrEmpty(text);
  return n === "/new" || n === "/reset" || n.startsWith("/new ") || n.startsWith("/reset ");
}

export async function handleAbortChat(host: ChatHost) {
  if (!host.client || !host.connected || !host.chatRunId || !host.sessionKey || host.chatCancelRequested) return;
  host.chatCancelRequested = true;
  try {
    if (host.client.cancelChat(host.chatRunId, host.sessionKey) === false) {
      host.chatCancelRequested = false;
      host.lastError = "取消请求未送达，请在连接恢复后重试。";
      return;
    }
  } catch {
    host.chatCancelRequested = false;
    host.lastError = "取消请求未送达，请在连接恢复后重试。";
    return;
  }
  host.chatSending = true;
}

function enqueueChatMessage(
  host: ChatHost,
  text: string,
  attachments?: ChatAttachment[],
  refreshSessions?: boolean,
  localCommand?: { args: string; name: string },
) {
  const trimmed = text.trim();
  const hasAttachments = Boolean(attachments?.length);
  if (!trimmed && !hasAttachments) return;
  host.chatQueue = [
    ...host.chatQueue,
    {
      id: generateUUID(), text: trimmed, createdAt: Date.now(),
      attachments: hasAttachments ? attachments?.map((att) => ({ ...att })) : undefined,
      refreshSessions, localCommandArgs: localCommand?.args, localCommandName: localCommand?.name,
    },
  ];
  persistChatQueue(host.sessionKey, host.chatQueue);
}

function reconcilePostSendDraft(
  host: ChatHost,
  result: { runId?: string; unconfirmedMessageId?: string } | null,
  draftRevision: number | undefined,
  opts?: { previousDraft?: string; restoreDraft?: boolean; previousAttachments?: ChatAttachment[]; restoreAttachments?: boolean },
) {
  const runId = result?.runId;
  if (!runId && host.chatDraftRevision === draftRevision && !host.chatMessage && !host.chatAttachments.length &&
    (opts?.previousDraft !== undefined || opts?.previousAttachments?.length)) {
    restoreChatDraft(host as unknown as ChatState, opts?.previousDraft ?? "", opts?.previousAttachments ?? [], result?.unconfirmedMessageId);
  }
  if (runId && isVisibleChatSession(host)) {
    setLastActiveSessionKey(host as unknown as Parameters<typeof setLastActiveSessionKey>[0], host.sessionKey);
  }
}

async function sendChatMessageNow(
  host: ChatHost,
  message: string,
  opts?: {
    previousDraft?: string; restoreDraft?: boolean; attachments?: ChatAttachment[];
    previousAttachments?: ChatAttachment[]; restoreAttachments?: boolean; refreshSessions?: boolean;
  },
) {
  resetChatProjection(host as unknown as Record<string, unknown>);
  resetChatScroll(host as unknown as Parameters<typeof resetChatScroll>[0]);
  const draftRevision = host.chatDraftRevision;
  const result = await sendChatMessage(host as unknown as ChatState, message, opts?.attachments);
  if (!isCurrentChatSession(host)) return null;
  reconcilePostSendDraft(host, result, draftRevision, opts);
  const runId = result?.runId;
  if (runId && host.chatDraftRevision === draftRevision) {
    const draft = opts?.restoreDraft && opts.previousDraft?.trim() ? opts.previousDraft : host.chatMessage;
    const attachments = opts?.restoreAttachments && opts.previousAttachments?.length ? opts.previousAttachments : host.chatAttachments;
    if (draft !== host.chatMessage || attachments !== host.chatAttachments) updateChatDraft(host, draft, attachments);
  }
  if (isVisibleChatSession(host)) scheduleChatScroll(host as unknown as Parameters<typeof scheduleChatScroll>[0], true);
  if (runId && !host.chatRunId) void flushChatQueue(host);
  if (runId && opts?.refreshSessions) host.refreshSessionsAfterChat.add(runId);
  return result;
}

async function flushChatQueue(host: ChatHost) {
  if (!isVisibleChatSession(host) || !host.connected || isChatBusy(host)) return;
  const nextIndex = host.chatQueue.findIndex((item) => !item.pendingRunId && !item.unconfirmedMessageId);
  if (nextIndex < 0) return;
  const next = host.chatQueue[nextIndex];
  const state = host as unknown as ChatState;
  if (unconfirmedChatMessageId(state, next.text, next.attachments)) return;
  host.chatQueue = host.chatQueue.filter((_, index) => index !== nextIndex);
  persistChatQueue(host.sessionKey, host.chatQueue);
  const draftRevision = host.chatDraftRevision;
  let ok = false;
  let unconfirmedMessageId: string | undefined;
  try {
    if (next.localCommandName) {
      ok = await dispatchSlashCommand(host, next.localCommandName, next.localCommandArgs ?? "");
    } else {
      const result = await sendChatMessageNow(host, next.text, { attachments: next.attachments, refreshSessions: next.refreshSessions });
      ok = Boolean(result?.runId);
      unconfirmedMessageId = result?.unconfirmedMessageId;
    }
  } catch (err) {
    host.lastError = String(err);
  }
  if (!ok) {
    if (unconfirmedMessageId && host.chatDraftRevision === draftRevision && !host.chatMessage && !host.chatAttachments.length) {
      restoreChatDraft(state, next.text, next.attachments ?? [], unconfirmedMessageId);
    } else {
      host.chatQueue = [{ ...next, unconfirmedMessageId }, ...host.chatQueue];
      persistChatQueue(host.sessionKey, host.chatQueue);
    }
  } else if (host.chatQueue.length > 0) {
    void flushChatQueue(host);
  }
}

export function removeQueuedMessage(host: ChatHost, id: string) {
  host.chatQueue = host.chatQueue.filter((item) => item.id !== id);
  persistChatQueue(host.sessionKey, host.chatQueue);
}

export function clearPendingQueueItemsForRun(host: ChatHost, runId: string | undefined) {
  if (runId) {
    host.chatQueue = host.chatQueue.filter((item) => item.pendingRunId !== runId);
    persistChatQueue(host.sessionKey, host.chatQueue);
  }
}

async function recoverHostForSend(rawHost: ChatHost, host: ChatHost, messageOverride?: string): Promise<ChatHost | null> {
  const needsReconnect = !host.connected;
  const client = host.client as { isAwaitingAccessRefresh?: () => boolean; ensureConnectedAfterAccessExpiry?: () => Promise<boolean> } | null;
  if (needsReconnect && (!client?.isAwaitingAccessRefresh?.() || !client.ensureConnectedAfterAccessExpiry)) return null;
  if (reconnectingToSendHosts.has(rawHost)) return null;
  const pendingDraft = messageOverride ?? host.chatMessage;
  const pendingAttachments = messageOverride == null ? [...(host.chatAttachments ?? [])] : [];
  if (!pendingDraft.trim() && pendingAttachments.length === 0) return null;

  reconnectingToSendHosts.add(rawHost);
  let ready = !needsReconnect;
  try {
    if (needsReconnect) ready = await client!.ensureConnectedAfterAccessExpiry!();
    if (ready) {
      host = chatSessionHost(rawHost);
      if ((host as Record<string, unknown>).chatAccessDenied) {
        await loadChatHistory(host as unknown as ChatState);
        host = chatSessionHost(rawHost);
      }
    }
  } finally {
    reconnectingToSendHosts.delete(rawHost);
  }
  host = chatSessionHost(rawHost);
  if (!ready || !host.connected || (host as Record<string, unknown>).chatAccessDenied) return null;
  if (messageOverride == null && !host.chatMessage && !host.chatAttachments?.length && (pendingDraft || pendingAttachments.length > 0)) {
    updateChatDraft(host, pendingDraft, pendingAttachments);
  }
  return host;
}

export async function handleSendChat(rawHost: ChatHost, messageOverride?: string, opts?: { restoreDraft?: boolean }): Promise<ChatSendOutcome> {
  let host = chatSessionHost(rawHost);
  if (messageOverride?.trim().toLowerCase() === "/new") {
    host.onSlashAction?.("switch-session:");
    return "sent";
  }
  if ((host as Record<string, unknown>).chatLinkedInvestigationId) return "failed";
  if (!host.connected || (host as Record<string, unknown>).chatAccessDenied) {
    const recovered = await recoverHostForSend(rawHost, host, messageOverride);
    if (!recovered) return "failed";
    host = recovered;
  }

  const previousDraft = host.chatMessage;
  const draftRevision = host.chatDraftRevision;
  const message = (messageOverride ?? host.chatMessage).trim();
  const attachments = host.chatAttachments ?? [];
  const attachmentsToSend = messageOverride == null ? attachments : [];
  const hasAttachments = attachmentsToSend.length > 0;
  if (!message && !hasAttachments) return "failed";
  if (message.length > MAX_CHAT_MESSAGE_CHARS) {
    host.lastError = `单条消息长度不能超过 ${MAX_CHAT_MESSAGE_CHARS.toLocaleString()} 个字符，请精简或分段发送。`;
    return "failed";
  }

  if (isChatStopCommand(message)) { await handleAbortChat(host); return "sent"; }

  if (/^\/btw(?::|\s|$)/i.test(message)) {
    if (messageOverride == null) updateChatDraft(host, "", []);
    const btwRev = host.chatDraftRevision;
    const result = await sendDetachedChatMessage(host as unknown as ChatState, message, hasAttachments ? attachmentsToSend : undefined);
    if (isCurrentChatSession(host)) {
      reconcilePostSendDraft(host, result, btwRev, {
        previousDraft: messageOverride == null ? previousDraft : undefined,
        previousAttachments: messageOverride == null ? attachments : undefined,
      });
    }
    return "sent";
  }

  const parsed = parseSlashCommand(message);
  if (parsed?.command.executeLocal) {
    if (hasAttachments) {
      host.lastError = "本地斜杠命令不支持附件，请移除附件后执行，或将图片作为普通消息发送。草稿和附件已保留。";
      return "failed";
    }
    if (isChatBusy(host) && !NON_QUEUED_SLASH_COMMANDS.has(parsed.command.key)) {
      if (messageOverride == null) updateChatDraft(host, "", []);
      enqueueChatMessage(host, message, undefined, isChatResetCommand(message), { args: parsed.args, name: parsed.command.key });
      return "queued";
    }
    const ok = await dispatchSlashCommand(host, parsed.command.key, parsed.args);
    if (ok && messageOverride == null && host.chatDraftRevision === draftRevision && host.chatMessage === previousDraft && host.chatAttachments === attachments) {
      updateChatDraft(host, "", []);
    }
    return ok ? "sent" : "failed";
  }

  const refreshSessions = isChatResetCommand(message);
  if (messageOverride == null) updateChatDraft(host, "", []);
  if (isChatBusy(host)) { enqueueChatMessage(host, message, attachmentsToSend, refreshSessions); return "queued"; }

  const result = await sendChatMessageNow(host, message, {
    previousDraft: messageOverride == null ? previousDraft : undefined,
    restoreDraft: Boolean(messageOverride && opts?.restoreDraft),
    attachments: hasAttachments ? attachmentsToSend : undefined,
    previousAttachments: messageOverride == null ? attachments : undefined,
    restoreAttachments: Boolean(messageOverride && opts?.restoreDraft),
    refreshSessions,
  });
  return result?.runId ? "sent" : result?.unconfirmedMessageId ? "unconfirmed" : "failed";
}

async function dispatchSlashCommand(host: ChatHost, name: string, args: string): Promise<boolean> {
  if (name === "stop") { await handleAbortChat(host); return true; }
  if (name === "new" || name === "reset") { host.onSlashAction?.("switch-session:"); return true; }
  if (name === "clear") {
    host.lastError = "当前不支持清空历史：后端未提供保留会话的清空接口。历史记录未修改；如需开始新对话，请使用 /new。";
    return false;
  }
  if (name === "focus") { host.onSlashAction?.("toggle-focus"); return true; }
  if (name === "export-session") { host.onSlashAction?.("export"); return true; }
  if (!host.client) { host.lastError = "命令未执行，请连接恢复后重试。"; return false; }

  host.lastError = null;
  const targetSessionKey = host.sessionKey;
  const result = await executeSlashCommand(host.client, targetSessionKey, name, args, {
    chatModelCatalog: host.chatModelCatalog, sessionsResult: host.sessionsResult,
  });
  if (!isVisibleChatSession(host)) return !result.failure;
  if (result.content) host.chatMessages = [...host.chatMessages, { role: "system", content: result.content, timestamp: Date.now() }];
  if (result.failure) {
    host.lastError = result.failure === "unknown"
      ? "命令执行结果未知，请先核对会话状态再决定是否重新执行；未自动重试。"
      : "命令未完成，可重试。草稿已保留；排队命令仍在队列中。";
    return false;
  }
  if (result.trackRunId) { host.chatRunId = result.trackRunId; host.chatStream = ""; host.chatSending = false; }
  if (result.pendingCurrentRun && host.chatRunId) {
    const trimmed = `/${name} ${args}`.trim();
    if (trimmed) host.chatQueue = [...host.chatQueue, { id: generateUUID(), text: trimmed, createdAt: Date.now(), pendingRunId: host.chatRunId }];
  }
  if (result.sessionPatch && "modelOverride" in result.sessionPatch) {
    host.chatModelOverrides = { ...host.chatModelOverrides, [targetSessionKey]: result.sessionPatch.modelOverride ?? null };
    host.onSlashAction?.("refresh-tools-effective");
  }
  if (result.action === "refresh") await refreshChat(host);
  scheduleChatScroll(host as unknown as Parameters<typeof scheduleChatScroll>[0]);
  return true;
}

export async function refreshChat(host: ChatHost, opts?: { scheduleScroll?: boolean; clearNotices?: boolean }) {
  try { (host.client as any)?.watchSession?.(host.sessionKey, { skipIfAuthOkWatched: true }); } catch { /* best-effort */ }
  await Promise.all([
    loadChatHistory(host as unknown as ChatState, { clearNotices: opts?.clearNotices }),
    loadSessions(host as unknown as SessionsState, { activeMinutes: 0, limit: 0, includeGlobal: true, includeUnknown: true }),
    refreshChatAvatar(host),
    refreshChatModels(host),
  ]);
  if (opts?.scheduleScroll !== false) scheduleChatScroll(host as unknown as Parameters<typeof scheduleChatScroll>[0]);
}

export async function refreshChatModels(host: ChatHost) {
  if (!host.client || !host.connected) { host.chatModelsLoading = false; host.chatModelCatalog = []; return; }
  host.chatModelsLoading = true;
  try {
    const catalog = await host.client.request<ModelCatalogEntry[]>("models.list");
    host.chatModelCatalog = Array.isArray(catalog) ? catalog : [];
  } catch { host.chatModelCatalog = []; }
  finally { host.chatModelsLoading = false; }
}

export const flushChatQueueForEvent = flushChatQueue;

function resolveAgentIdForSession(host: ChatHost): string {
  const parsed = parseAgentSessionKey(host.sessionKey);
  if (parsed?.agentId) return parsed.agentId;
  const defaults = (host.hello?.snapshot as { sessionDefaults?: { defaultAgentId?: string } } | undefined)?.sessionDefaults;
  return defaults?.defaultAgentId?.trim() || "main";
}

export async function refreshChatAvatar(host: ChatHost) {
  const version = (chatAvatarRequestVersions.get(host as object) ?? 0) + 1;
  chatAvatarRequestVersions.set(host as object, version);
  const shouldApply = (sessionKey: string) => host.connected && chatAvatarRequestVersions.get(host as object) === version && host.sessionKey === sessionKey;
  if (!host.connected) { host.chatAvatarUrl = null; return; }
  const sessionKey = host.sessionKey;
  const agentId = resolveAgentIdForSession(host);
  host.chatAvatarUrl = null;
  const base = normalizeBasePath(host.basePath);
  const encoded = encodeURIComponent(agentId);
  try {
    const res = await fetch(base ? `${base}/avatar/${encoded}?meta=1` : `avatar/${encoded}?meta=1`, { method: "GET" });
    if (!shouldApply(sessionKey)) return;
    if (!res.ok) { host.chatAvatarUrl = null; return; }
    const data = (await res.json()) as { avatarUrl?: unknown };
    if (!shouldApply(sessionKey)) return;
    host.chatAvatarUrl = typeof data.avatarUrl === "string" && data.avatarUrl.trim() ? data.avatarUrl.trim() : null;
  } catch {
    if (shouldApply(sessionKey)) host.chatAvatarUrl = null;
  }
}
