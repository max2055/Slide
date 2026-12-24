import { applyChatRecoveryNotice, clearChatRecoveryNotice, markChatRecoveryInterruption } from "./chat/recovery-notice.ts";
import { reportServiceUnavailable, subscribeServiceRecovery } from "../../api/service-recovery.js";
import { PARTS_STREAM_CAPABILITY, readDisplayStreamEvent, inspectDisplayWatermark, type DisplayCursor, type DisplayStreamState, type DisplayStreamEvent } from "../../../../packages/agent-core/src/display-stream.ts";
import { normalizeToolEvent, type ToolWireEvent } from "../../../../packages/agent-core/src/tool-stream.js";
import type { ProjectionFrame } from "../../../../packages/agent-core/src/message-projection.ts";
import { acceptChatProjection, acceptChatDisplayStream, clearChatDisplayStream, getChatProjection, renderChatProjection } from "./chat/message-projection.ts";
import { loadPermissions, readCachedPermissions } from "./permissions.ts";
import { generateUUID } from "./uuid.ts";
import { chatSessionForEvent, isVisibleChatSession, clearChatSessions, chatSessionHosts, chatAccessDenial, isCurrentChatSession, denyChatSessions } from "./chat-session-state.ts";
import { ACCESS_TOKEN_REFRESHED_EVENT, apiClient, isSessionExpiryInProgress, notifySessionExpired } from "../../api/index.ts";
import { CHAT_SESSIONS_ACTIVE_MINUTES, clearPendingQueueItemsForRun, flushChatQueueForEvent } from "./app-chat.ts";
import { refreshActiveTab, setLastActiveSessionKey } from "./app-settings.ts";
import { handleToolStreamEvent, resetToolStream } from "./app-tool-stream.ts";
import { shouldReloadHistoryForFinalEvent } from "./chat-event-reload.ts";
import { loadAgents, type AgentsState } from "./controllers/agents.ts";
import { loadChatHistory, clearDeniedChatAccess, confirmChatSend, handleChatEvent, type ChatEventPayload, type ChatState } from "./controllers/chat.ts";
import { loadSessions, type SessionsState } from "./controllers/sessions.ts";

export type AdapterTextDeltaEvent = { type: "text_delta"; delta: string; reset?: boolean; thinkingContent?: string; anchorId?: string; partId?: string; partText?: string };
export type AdapterToolStartEvent = Extract<ToolWireEvent, { type: "tool_start" }>;
export type AdapterToolResultEvent = Extract<ToolWireEvent, { type: "tool_result" }>;
export type AdapterToolErrorEvent = Extract<ToolWireEvent, { type: "tool_error" }>;
export type AdapterToolProgressEvent = Extract<ToolWireEvent, { type: "tool_progress" }>;
export type AdapterToolStateEvent = Extract<ToolWireEvent, { type: "tool_state" }>;
export type AdapterThinkingDeltaEvent = { type: "thinking_delta"; delta: string };
export type AdapterThinkingEndEvent = { type: "thinking_end" };
export type AdapterCompleteEvent = { type: "complete"; finalContent?: string; thinkingContent?: string; messageSequence?: number };
export type AdapterCancelledEvent = { type: "cancelled"; runId?: string; sessionKey?: string; finalContent?: string };
export type AdapterErrorEvent = { type: "error"; error: string; code?: string; messageId?: string };
export type AdapterSessionCreatedEvent = { type: "session.created"; sessionKey: string; messageId?: string };
export type AdapterRunStartedEvent = { type: "run.started"; runId: string; sessionKey: string; messageId?: string };
export type AdapterRunSnapshotEvent = {
  type: "run.snapshot";
  messageId?: string;
  run: {
    id: string; sessionId: string; messageId: string; idempotencyKey: string;
    state: "running" | "completed" | "partial" | "failed" | "cancelled" | "timed_out";
    result?: unknown; error?: unknown;
  };
};
export type AdapterProtocolErrorEvent = { type: "protocol.error"; code: string };

export type AdapterChatEvent = (
  | DisplayStreamEvent
  | { type: "message_parts" }
  | AdapterSessionCreatedEvent | AdapterRunStartedEvent | AdapterRunSnapshotEvent | AdapterProtocolErrorEvent
  | AdapterTextDeltaEvent | AdapterToolStartEvent | AdapterToolResultEvent | AdapterToolErrorEvent
  | AdapterToolStateEvent | AdapterToolProgressEvent | AdapterThinkingDeltaEvent | AdapterThinkingEndEvent
  | AdapterCompleteEvent | AdapterCancelledEvent | AdapterErrorEvent
) & { sequence?: number; attempt?: number; runId?: string; sessionKey?: string; projection?: ProjectionFrame; messageParts?: import("../../../../packages/agent-core/src/message-parts.ts").MessageParts };

export type ConnectionState =
  | "connecting" | "connected" | "disconnected" | "network_interrupted" | "auth_failed"
  | "access_expired" | "credentials_changed" | "rate_limited" | "service_restarting" | "service_unavailable" | "exhausted";
export type ConnectionStateCallback = (state: ConnectionState) => void;
export type DirectGatewayClientOptions = {
  url?: string;
  chatAcceptTimeoutMs?: number;
  onEvent: (event: AdapterChatEvent) => void;
  onStateChange: ConnectionStateCallback;
};

const configuredAdapterUrl = (import.meta as ImportMeta & { env?: { VITE_AGENT_WS_URL?: string } }).env?.VITE_AGENT_WS_URL?.trim();
export const defaultAdapterUrl = () => {
  if (configuredAdapterUrl) return configuredAdapterUrl;
  if (typeof location === "undefined") return "ws://localhost/agent-ws";
  return `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/agent-ws`;
};

export const MAX_RECONNECT_ATTEMPTS = 10;
export const DEFAULT_CHAT_ACCEPT_TIMEOUT_MS = 60_000;
const INITIAL_RECONNECT_DELAY_MS = 1000;
const MAX_RECONNECT_DELAY_MS = 30_000;
const STABLE_CONNECTION_MS = 30_000;
const ACTIVE_USER_REFRESH_WINDOW_MS = 10 * 60_000;
const USER_ACTIVITY_EVENTS = ["pointerdown", "keydown", "input", "wheel", "touchstart"] as const;
const SESSION_EXPIRED_MESSAGE = "登录已失效，请重新登录。";
export const ACCESS_EXPIRED_MESSAGE = "实时连接凭证已到期，点击「立即重连」或直接发送消息即可恢复连接。";
export const CREDENTIALS_CHANGED_MESSAGE = "登录凭证已更新，正在重新核对会话访问。";
const CONNECTION_INTERRUPTED_MESSAGE = "连接已中断，正在重新连接";
const RECONNECT_FAILED_MESSAGE = "连接失败，请点击重试";
const DISCONNECT_MESSAGES: Partial<Record<ConnectionState, string>> = {
  rate_limited: "请求过于频繁，请稍后再试。",
  disconnected: CONNECTION_INTERRUPTED_MESSAGE,
  network_interrupted: CONNECTION_INTERRUPTED_MESSAGE,
  service_restarting: "服务正在重启，正在重新连接",
  service_unavailable: "授权服务暂不可用，正在重新连接",
  exhausted: RECONNECT_FAILED_MESSAGE,
};
const FORWARDED_EVENT_TYPES = new Set([
  "session.created", "run.started", "run.snapshot", "protocol.error", "text_delta", "thinking_delta",
  "message_parts", "thinking_end", "tool_state", "tool_start", "tool_result", "tool_error",
  "tool_progress", "complete", "cancelled", "error",
]);

/** Acceptance is unknown, not execution failure. Retry only the original frame. */
export class ChatAcceptanceTimeoutError extends Error {
  constructor(
    readonly messageId: string,
    readonly retry: () => Promise<void>,
    readonly getSessionKey: () => string | undefined,
  ) {
    super("发送结果尚未确认。连接恢复后，可再次发送相同内容核对原请求，系统会沿用原请求标识。");
    this.name = "ChatAcceptanceTimeoutError";
  }
}

type PendingChatAcknowledgement = {
  frame: Record<string, unknown>;
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
  deadline: number;
  deadlineTimer: ReturnType<typeof setTimeout>;
  timer: ReturnType<typeof setTimeout> | null;
  transmitted: boolean;
  credential: string | null;
};

export class DirectGatewayClient {
  private ws: WebSocket | null = null;
  private url: string;
  private onEvent: (event: AdapterChatEvent) => void;
  private onStateChange: ConnectionStateCallback;
  private partsStream = false;
  private streamSubscriptions = new Map<string, string>();
  private authOkWatchedSessions = new Set<string>();
  private watchedSessions = new Set<string>();
  private investigationObservers = new Map<string, Set<(event: Record<string, unknown>) => void>>();
  private streamStates = new Map<string, Omit<DisplayStreamState, "projection">>();
  private recoveringSessions = new Set<string>();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private maxReconnectAttempts = MAX_RECONNECT_ATTEMPTS;
  private closed = false;
  private authFailed = false;
  private socketToken: string | null | undefined;
  private chatForbidden = false;
  private deniedSessions = new Set<string>();
  private runSessions = new Map<string, string>();
  private retiredRuns = new Set<string>();
  private retiredMessages = new Set<string>();
  private stopServiceRecovery?: () => void;
  private authenticated = false;
  private authenticatedAt: number | null = null;
  private readonly chatAcceptTimeoutMs: number;
  private pendingSteers = new Map<string, { sessionKey: string; resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private pendingChatAcknowledgements = new Map<string, PendingChatAcknowledgement>();
  private unconfirmedChats = new Map<string, { frame: Record<string, unknown>; accepted: boolean }>();
  private lastCloseDetails: Pick<CloseEvent, "code" | "reason" | "wasClean"> | null = null;
  private awaitingAccessRefresh = false;
  private activeAccessRefreshInFlight = false;
  private consecutiveAutoRefreshes = 0;
  private lastUserActivityAt: number | null = null;
  private activityListenersAttached = false;
  private connectWaiters: Array<{ resolve: (ok: boolean) => void; timer: ReturnType<typeof setTimeout> }> = [];

  constructor(opts: DirectGatewayClientOptions) {
    const timeout = opts.chatAcceptTimeoutMs ?? DEFAULT_CHAT_ACCEPT_TIMEOUT_MS;
    if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 2_147_483_647) {
      throw new RangeError("chatAcceptTimeoutMs must be a positive timer-safe integer");
    }
    this.chatAcceptTimeoutMs = timeout;
    this.url = opts.url ?? defaultAdapterUrl();
    this.onEvent = opts.onEvent;
    this.onStateChange = opts.onStateChange;
  }

  private readonly markUserActivity = (): void => { this.lastUserActivityAt = Date.now(); };

  private toggleActivityListeners(attach: boolean): void {
    if (this.activityListenersAttached === attach || typeof window === "undefined") return;
    this.activityListenersAttached = attach;
    for (const ev of USER_ACTIVITY_EVENTS) {
      if (attach) window.addEventListener(ev, this.markUserActivity, { passive: true, capture: true });
      else window.removeEventListener(ev, this.markUserActivity, { capture: true });
    }
  }

  private hasRecentVisibleActivity(): boolean {
    if (this.lastUserActivityAt === null) return false;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return false;
    return Date.now() - this.lastUserActivityAt <= ACTIVE_USER_REFRESH_WINDOW_MS;
  }

  private resolveConnectWaiters(ok: boolean): void {
    for (const waiter of this.connectWaiters.splice(0, this.connectWaiters.length)) {
      clearTimeout(waiter.timer);
      waiter.resolve(ok);
    }
  }

  private waitForConnected(timeoutMs = 8_000): Promise<boolean> {
    if (this.isConnected()) return Promise.resolve(true);
    if (this.closed || this.authFailed) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const waiter = {
        resolve,
        timer: setTimeout(() => {
          const idx = this.connectWaiters.indexOf(waiter);
          if (idx >= 0) this.connectWaiters.splice(idx, 1);
          resolve(this.isConnected());
        }, timeoutMs),
      };
      this.connectWaiters.push(waiter);
    });
  }

  private async refreshAndReconnect(expectedToken: string | null | undefined): Promise<boolean> {
    if (this.activeAccessRefreshInFlight) return this.waitForConnected();
    this.activeAccessRefreshInFlight = true;
    try {
      const refreshed = await apiClient.refreshAccessToken(expectedToken);
      if (this.closed || this.authFailed) { this.resolveConnectWaiters(false); return false; }
      if (refreshed) {
        if (this.awaitingAccessRefresh) this.reconnectAfterTokenRefresh();
        return this.waitForConnected();
      }
      if (this.awaitingAccessRefresh && !this.authFailed) this.onStateChange("access_expired");
      this.resolveConnectWaiters(false);
      return false;
    } finally {
      this.activeAccessRefreshInFlight = false;
    }
  }

  private reconnectAfterTokenRefresh = (): void => {
    const token = this._getToken();
    if (!token || token === this.socketToken || this.closed) return;
    this.awaitingAccessRefresh = false;
    window.removeEventListener(ACCESS_TOKEN_REFRESHED_EVENT, this.reconnectAfterTokenRefresh);
    window.removeEventListener("storage", this.reconnectAfterSharedRefresh);
    this.onStateChange("credentials_changed");
    this.connect();
  };

  private reconnectAfterSharedRefresh = (event: StorageEvent): void => {
    if (event.key === "refreshToken" && event.newValue) this.reconnectAfterTokenRefresh();
  };

  private rejectPendingSteers(sessionKey?: string): void {
    for (const [id, pending] of this.pendingSteers) {
      if (sessionKey !== undefined && pending.sessionKey !== sessionKey) continue;
      clearTimeout(pending.timer);
      pending.reject(new Error("调整运行回执未知；请核对会话，未自动重试。"));
      this.pendingSteers.delete(id);
    }
  }

  connect(): void {
    if (this.closed || this.authFailed || this.awaitingAccessRefresh || this.ws) return;
    this.toggleActivityListeners(true);
    this.clearReconnectTimer();
    this.stopServiceRecovery ??= subscribeServiceRecovery(() => {
      if (!this.closed && !this.authFailed && !this.ws && this.reconnectAttempts >= this.maxReconnectAttempts) {
        this.reconnectAttempts = 0;
        this.connect();
      }
    });
    this.authenticated = false;
    this.authenticatedAt = null;
    this.onStateChange("connecting");
    this.openSocket();
  }

  private openSocket(): void {
    const socket = new WebSocket(this.url);
    const connectionId = generateUUID();
    this.ws = socket;
    socket.onopen = () => {
      if (this.ws !== socket || this.closed) return;
      const token = this._getToken();
      if (this.socketToken !== undefined && this.socketToken !== token) {
        this.rejectPendingChatAcknowledgements(new Error("凭证已更新，请核对原消息状态；未自动重发。"));
        this.unconfirmedChats.clear();
      }
      this.socketToken = token;
      if (token) socket.send(JSON.stringify({ type: "auth", capabilities: [PARTS_STREAM_CAPABILITY], token }));
    };
    socket.onmessage = (ev: MessageEvent<string>) => {
      if (this.ws !== socket) return;
      try { this.dispatchEvent(JSON.parse(ev.data)); } catch { /* ignore malformed frame */ }
    };
    socket.onclose = (ev: CloseEvent) => {
      if (this.ws !== socket) return;
      this.notifyInvestigationObservers({ type: "investigation.disconnected", revoked: ev.code === 4001 });
      this.ws = null;
      if (this.authenticatedAt !== null && Date.now() - this.authenticatedAt >= STABLE_CONNECTION_MS) this.reconnectAttempts = 0;
      const wasAuthenticated = this.authenticated;
      this.authenticatedAt = null;
      this.authenticated = false;
      this.lastCloseDetails = { code: ev.code, reason: ev.reason, wasClean: ev.wasClean };
      console.warn("[DirectGatewayClient] WebSocket closed", {
        timestamp: new Date().toISOString(), connectionId, code: ev.code, reason: ev.reason, wasClean: ev.wasClean,
        pendingMessages: [...this.pendingChatAcknowledgements.values()].map(({ frame }) => ({
          messageId: String(frame.messageId ?? ""), idempotencyKey: String(frame.idempotencyKey ?? ""),
        })),
      });
      if (ev.code === 4001) {
        const currentToken = this._getToken();
        if (currentToken && this.socketToken !== undefined && currentToken !== this.socketToken) {
          this.rejectPendingChatAcknowledgements(new Error("原连接凭证已失效，请核对原消息状态；未自动重发。"));
          this.unconfirmedChats.clear(); this.streamStates.clear(); this.recoveringSessions.clear();
          this.onStateChange("credentials_changed");
          if (!this.closed) this.scheduleReconnect();
          return;
        }
        if (ev.reason === "Access credential expired" && currentToken && apiClient.getRefreshToken()) {
          this.rejectPendingChatAcknowledgements(new Error("原连接凭证已到期，请核对原消息状态；未自动重发。"));
          this.unconfirmedChats.clear(); this.streamStates.clear(); this.recoveringSessions.clear();
          this.awaitingAccessRefresh = true;
          window.addEventListener(ACCESS_TOKEN_REFRESHED_EVENT, this.reconnectAfterTokenRefresh);
          window.addEventListener("storage", this.reconnectAfterSharedRefresh);
          if (wasAuthenticated && this.consecutiveAutoRefreshes === 0 && this.hasRecentVisibleActivity() && !sessionStorage.getItem("slide-refresh-uncertain")) {
            this.consecutiveAutoRefreshes += 1;
            this.onStateChange("credentials_changed");
            void this.refreshAndReconnect(currentToken);
            return;
          }
          this.resolveConnectWaiters(false);
          this.onStateChange("access_expired");
          return;
        }
        this.authFailed = true;
        this.toggleActivityListeners(false);
        this.resolveConnectWaiters(false);
        this.stopServiceRecovery?.(); this.stopServiceRecovery = undefined;
        this.rejectPendingChatAcknowledgements(new Error(SESSION_EXPIRED_MESSAGE));
        this.unconfirmedChats.clear(); this.streamSubscriptions.clear(); this.streamStates.clear(); this.watchedSessions.clear();
        this.onStateChange("auth_failed");
        return;
      }
      this.rejectPendingSteers();
      for (const id of this.pendingChatAcknowledgements.keys()) this.expireChat(id);
      if (ev.code === 4008) {
        this.onStateChange("rate_limited");
        if (!this.closed) this.scheduleReconnect();
        return;
      }
      reportServiceUnavailable();
      this.onStateChange(ev.code === 1013 ? "service_unavailable" : ev.code === 1012 ? "service_restarting" : ev.code === 1006 ? "network_interrupted" : "disconnected");
      if (!this.closed) this.scheduleReconnect();
    };
    socket.onerror = () => {};
  }

  disconnect(): void {
    this.awaitingAccessRefresh = false;
    this.activeAccessRefreshInFlight = false;
    this.toggleActivityListeners(false);
    this.resolveConnectWaiters(false);
    window.removeEventListener(ACCESS_TOKEN_REFRESHED_EVENT, this.reconnectAfterTokenRefresh);
    window.removeEventListener("storage", this.reconnectAfterSharedRefresh);
    this.stopServiceRecovery?.(); this.stopServiceRecovery = undefined;
    this.notifyInvestigationObservers({ type: "investigation.disconnected", revoked: true });
    this.investigationObservers.clear();
    this.closed = true;
    this.authenticatedAt = null;
    this.authenticated = false;
    this.rejectPendingChatAcknowledgements(new Error("[DirectGatewayClient] disconnected before the message was accepted"));
    this.unconfirmedChats.clear();
    this.clearReconnectTimer();
    if (this.ws) { this.ws.onclose = null; this.ws.close(); this.ws = null; }
    this.onStateChange("disconnected");
  }

  async request<T = unknown>(method: string, params?: unknown): Promise<T> {
    if (method === "chat.steer") {
      const p = params as { sessionKey: string; message: string };
      if (this.chatForbidden || this.deniedSessions.has(p.sessionKey) || (this.socketToken !== undefined && this.socketToken !== this._getToken())) {
        throw new Error("聊天访问或凭证已变更，请重新核对；指令未发送。");
      }
      if (!this.isConnected() || !this.ws || this.ws.readyState !== WebSocket.OPEN) throw new Error("连接不可用，指令未发送。");
      if (this.pendingSteers.size >= 16) throw new Error("待确认的调整指令过多。");
      const requestId = generateUUID();
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pendingSteers.delete(requestId);
          reject(new Error("调整运行回执未知；请核对会话，未自动重试。"));
        }, 15_000);
        this.pendingSteers.set(requestId, { sessionKey: p.sessionKey, resolve: (v) => resolve(v as T), reject, timer });
        try { this.ws!.send(JSON.stringify({ type: "chat.steer", requestId, sessionKey: p.sessionKey, message: p.message })); }
        catch (error) { clearTimeout(timer); this.pendingSteers.delete(requestId); reject(error); }
      });
    }
    if (method === "chat.send") {
      const p = params as Record<string, unknown> | undefined;
      await this.sendChat(
        typeof p?.sessionKey === "string" && p.sessionKey.trim() ? p.sessionKey.trim() : undefined,
        (p?.message as string) || "",
        { idempotencyKey: typeof p?.idempotencyKey === "string" ? p.idempotencyKey : undefined, attachments: Array.isArray(p?.attachments) ? p.attachments : undefined },
      );
      return undefined as T;
    }
    if (method === "chat.history") {
      const p = params as Record<string, unknown> | undefined;
      const rawKey = typeof p?.sessionKey === "string" ? p.sessionKey.trim() : "";
      if (!rawKey) return { messages: [] } as T;
      const parts = rawKey.startsWith("agent:") ? rawKey.split(":") : [];
      const sessionKey = parts.length >= 3 ? parts.slice(2).join(":") : rawKey;
      const query = new URLSearchParams({ sessionKey, limit: String(p?.limit ? Number(p.limit) : 200) });
      if (p?.paged === true) query.set("paged", "true");
      if (p?.before !== undefined) query.set("before", String(p.before));
      const data = await this._fetchJson<any>(`/api/chat/history?${query.toString()}`);
      return { messages: Array.isArray(data) ? data : (data?.messages ?? []), nextBefore: data?.nextBefore, thinkingLevel: data?.thinkingLevel } as unknown as T;
    }
    if (method === "agents.list") return this._fetchJson<T>("/api/agents");
    if (method === "sessions.list") return this._fetchJson<T>("/api/sessions");
    if (method === "models.list") return this._fetchJson<T>("/api/models");
    if (method === "sessions.patch") {
      const p = params as { key: string; model?: string | null; thinkingLevel?: string | null };
      const res = await apiClient.fetchResponseWithAuth(`/api/sessions/${encodeURIComponent(p.key)}`, {
        method: "PATCH",
        headers: this._authHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({ model: p.model, thinkingLevel: p.thinkingLevel }),
      });
      if (!res.ok) throw new Error(`PATCH /api/sessions failed: ${res.status}`);
      return res.json() as Promise<T>;
    }
    throw new Error(`[DirectGatewayClient] Method "${method}" is not supported in DirectAdapter mode`);
  }

  private _getToken(): string | null {
    return typeof window === "undefined" ? null : ((window as any).__apiClient?.getToken?.() ?? localStorage.getItem("token") ?? null);
  }

  private _authHeaders(extra?: Record<string, string>): Record<string, string> {
    const token = this._getToken();
    return { ...extra, ...(token ? { Authorization: `Bearer ${token}` } : {}) };
  }

  private async _fetchJson<T>(url: string, options?: RequestInit): Promise<T> {
    const response = await apiClient.fetchResponseWithAuth(url, { ...options, headers: this._authHeaders(options?.headers as Record<string, string> | undefined) });
    if (!response.ok) throw await this._responseError(response, "[DirectGatewayClient] REST API error");
    return response.json() as Promise<T>;
  }

  private async _responseError(response: Response, prefix: string): Promise<Error> {
    const body = (await response.text()).trim();
    const status = `${response.status}${response.statusText ? ` ${response.statusText}` : ""}`;
    const sessionExpired = response.status === 401 && isSessionExpiryInProgress() ? `${SESSION_EXPIRED_MESSAGE} ` : "";
    let code: string | undefined;
    try { const parsed = JSON.parse(body); if (typeof parsed?.code === "string") code = parsed.code; } catch { /* retain HTTP status */ }
    return Object.assign(new Error(`${sessionExpired}${prefix}: ${status}${body ? `: ${body}` : ""}`), { status: response.status, code });
  }

  restrictChatAccess(error: unknown, sessionKey: string): void {
    const denial = chatAccessDenial(error);
    if (!denial) return;
    if (denial.all) this.chatForbidden = true;
    else if (sessionKey) this.deniedSessions.add(sessionKey);
    const messageId = (error as { messageId?: string }).messageId;
    const matches = (id: string, frame: Record<string, unknown>) =>
      denial.all || (sessionKey ? frame.sessionKey === sessionKey : messageId ? id === messageId : !frame.sessionKey);
    this.rejectPendingSteers(denial.all ? undefined : sessionKey);
    for (const [id, pending] of this.pendingChatAcknowledgements) {
      if (matches(id, pending.frame)) {
        this.retiredMessages.add(id);
        this.rejectChatAcknowledgement(id, error instanceof Error ? error : Object.assign(new Error(denial.message), error));
      }
    }
    for (const [id, delivery] of this.unconfirmedChats) if (matches(id, delivery.frame)) { this.retiredMessages.add(id); this.unconfirmedChats.delete(id); }
    for (const [runId, key] of this.runSessions) if (denial.all || key === sessionKey) { this.retiredRuns.add(runId); this.runSessions.delete(runId); }
    for (const key of this.watchedSessions) if (denial.all || key === sessionKey) this.watchedSessions.delete(key);
    for (const key of this.streamSubscriptions.keys()) if (denial.all || key === sessionKey) this.streamSubscriptions.delete(key);
    for (const key of this.streamStates.keys()) if (denial.all || key.startsWith(`${sessionKey}:`)) this.streamStates.delete(key);
    if (denial.all) this.recoveringSessions.clear(); else this.recoveringSessions.delete(sessionKey);
  }

  resumeChatObservation(sessionKey: string): void {
    this.chatForbidden = false;
    if (sessionKey) { this.deniedSessions.delete(sessionKey); this.watchSession(sessionKey); }
  }

  sendChat(sessionKey: string | undefined, message: string, options?: { idempotencyKey?: string; attachments?: unknown[] }): Promise<void> {
    const subscriptionId = this.streamSubscriptions.get(sessionKey ?? "") ?? generateUUID();
    if (sessionKey) this.streamSubscriptions.set(sessionKey, subscriptionId);
    return this.queueChat({
      subscriptionId, type: "chat.send", protocolVersion: 2,
      messageId: options?.idempotencyKey || generateUUID(),
      idempotencyKey: options?.idempotencyKey || generateUUID(),
      ...(sessionKey ? { sessionKey } : {}),
      ...(options?.attachments ? { attachments: options.attachments } : {}),
      message,
    });
  }

  private queueChat(frame: Record<string, unknown>): Promise<void> {
    if (this.closed || this.authFailed || this.chatForbidden || this.deniedSessions.has(String(frame.sessionKey ?? ""))) {
      return Promise.reject(new Error("聊天访问已结束，请重新核对权限和会话。"));
    }
    if (this.socketToken !== undefined && this.socketToken !== this._getToken()) {
      return Promise.reject(new Error("凭证已更新，请建立新连接；未自动重发。"));
    }
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error("连接已中断，消息尚未发送。"));
    const messageId = String(frame.messageId);
    const existing = this.pendingChatAcknowledgements.get(messageId);
    if (existing) return existing.promise;
    let resolve!: () => void, reject!: (error: Error) => void;
    const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
    const pending: PendingChatAcknowledgement = {
      frame, promise, resolve, reject, timer: null, transmitted: false, credential: this._getToken(),
      deadline: Date.now() + this.chatAcceptTimeoutMs,
      deadlineTimer: setTimeout(() => this.expireChat(messageId), this.chatAcceptTimeoutMs),
    };
    this.pendingChatAcknowledgements.set(messageId, pending);
    if (this.authenticated) this.transmitChat(messageId, pending);
    return promise;
  }

  private expireChat(messageId: string): void {
    const pending = this.pendingChatAcknowledgements.get(messageId);
    if (!pending) return;
    const delivery = this.unconfirmedChats.get(messageId) ?? (pending.transmitted ? { frame: pending.frame, accepted: false } : null);
    if (!delivery) { this.rejectChatAcknowledgement(messageId, new Error("消息尚未发送，请在连接恢复后重试。")); return; }
    const token = pending.credential;
    this.unconfirmedChats.set(messageId, delivery);
    this.rejectChatAcknowledgement(messageId, new ChatAcceptanceTimeoutError(
      messageId,
      () => this.closed || this.authFailed || token !== this._getToken() || this.chatForbidden || this.deniedSessions.has(String(delivery.frame.sessionKey ?? "")) ||
        (!delivery.accepted && this.unconfirmedChats.get(messageId) !== delivery)
        ? Promise.reject(new Error("原消息的重试资格已失效，请核对会话；未重发。"))
        : delivery.accepted ? Promise.resolve() : this.queueChat(delivery.frame),
      () => delivery.frame.sessionKey as string | undefined,
    ));
  }

  cancelChat(runId: string, sessionKey: string): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN || !this.authenticated) return false;
    this.ws.send(JSON.stringify({ type: "chat.cancel", runId, sessionKey }));
    return true;
  }

  requestHistory(sessionKey: string): void {
    if (this.chatForbidden || this.deniedSessions.has(sessionKey)) return;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) { console.warn("[DirectGatewayClient] cannot requestHistory: not connected"); return; }
    this.ws.send(JSON.stringify({ type: "chat.history", sessionKey }));
  }

  watchSession(sessionKey: string, opts?: { force?: boolean; skipIfAuthOkWatched?: boolean }): void {
    if (this.chatForbidden || this.deniedSessions.has(sessionKey) || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (opts?.skipIfAuthOkWatched && this.authOkWatchedSessions.has(sessionKey)) { this.authOkWatchedSessions.delete(sessionKey); return; }
    this.authOkWatchedSessions.delete(sessionKey);
    this.watchedSessions.add(sessionKey);
    if (!this.partsStream) { this.ws.send(JSON.stringify({ type: "chat.watch", sessionKey })); return; }
    const subscriptionId = generateUUID();
    this.streamSubscriptions.set(sessionKey, subscriptionId);
    while (this.streamSubscriptions.size > 8) {
      const oldest = this.streamSubscriptions.keys().next().value!;
      this.streamSubscriptions.delete(oldest); this.authOkWatchedSessions.delete(oldest); this.watchedSessions.delete(oldest);
      this.ws.send(JSON.stringify({ type: "chat.unwatch", sessionKey: oldest }));
      for (const key of this.streamStates.keys()) if (key.startsWith(`${oldest}:`)) this.streamStates.delete(key);
    }
    let latestState: Omit<DisplayStreamState, "projection"> | undefined;
    for (const [key, state] of this.streamStates) if (key.startsWith(`${sessionKey}:`)) latestState = state;
    const cursor: DisplayCursor | undefined = latestState && !latestState.recovering ? latestState.cursor : undefined;
    for (const [key, state] of this.streamStates) if (key.startsWith(`${sessionKey}:`)) this.streamStates.set(key, { ...state, subscriptionId });
    this.ws.send(JSON.stringify({ type: "chat.watch", sessionKey, subscriptionId, ...(cursor ? { cursor } : {}) }));
  }

  isConnected(): boolean { return this.ws?.readyState === WebSocket.OPEN && this.authenticated; }
  isAwaitingAccessRefresh(): boolean { return this.awaitingAccessRefresh && !this.closed && !this.authFailed; }

  async ensureConnectedAfterAccessExpiry(): Promise<boolean> {
    if (this.isConnected()) return true;
    if (this.closed || this.authFailed || !this.awaitingAccessRefresh) return false;
    this.reconnectAfterTokenRefresh();
    if (!this.awaitingAccessRefresh) return this.waitForConnected();
    this.onStateChange("credentials_changed");
    return this.refreshAndReconnect(this.socketToken);
  }

  reconnect(): void {
    if (this.ws) return;
    if (this.awaitingAccessRefresh) {
      this.reconnectAfterTokenRefresh();
      if (!this.awaitingAccessRefresh) return;
      this.onStateChange("credentials_changed");
      void this.refreshAndReconnect(this.socketToken);
      return;
    }
    this.closed = false;
    this.reconnectAttempts = 0;
    this.clearReconnectTimer();
    this.connect();
  }

  private dispatchEvent(data: unknown): void {
    if (!data || typeof data !== "object") return;
    const msg = data as Record<string, unknown>;
    const type = msg.type;
    if (type === "steer.result") {
      const requestId = typeof msg.requestId === "string" ? msg.requestId : "";
      const pending = this.pendingSteers.get(requestId);
      if (pending) { clearTimeout(pending.timer); this.pendingSteers.delete(requestId); pending.resolve(msg); }
      return;
    }
    if (typeof type === "string" && type.startsWith("investigation.")) {
      const id = typeof msg.investigationId === "string" ? msg.investigationId : (msg.event as { investigationId?: string } | undefined)?.investigationId;
      if (id) for (const listener of [...(this.investigationObservers.get(id) ?? [])]) listener(msg);
      else if (type === "investigation.error") this.notifyInvestigationObservers(msg);
      return;
    }
    if (type === "auth_ok") {
      if (this.authenticated) return;
      this.partsStream = Array.isArray(msg.capabilities) && msg.capabilities.includes(PARTS_STREAM_CAPABILITY);
      this.authenticated = true; this.authenticatedAt = Date.now(); this.consecutiveAutoRefreshes = 0; this.lastCloseDetails = null;
      this.authOkWatchedSessions.clear();
      for (const sessionKey of this.partsStream ? Array.from(this.streamSubscriptions.keys()) : this.watchedSessions) {
        if (sessionKey && this.watchedSessions.has(sessionKey)) { this.watchSession(sessionKey, { force: true }); this.authOkWatchedSessions.add(sessionKey); }
      }
      this.onStateChange("connected");
      this.resolveConnectWaiters(true);
      for (const id of this.investigationObservers.keys()) this.refreshInvestigation(id);
      if (this.ws?.readyState === WebSocket.OPEN && this.authenticated) {
        for (const [id, ack] of this.pendingChatAcknowledgements) this.transmitChat(id, ack);
      }
      return;
    }

    const accessDenial = (type === "error" || type === "protocol.error") && chatAccessDenial(msg);
    if (accessDenial) {
      const messageId = typeof msg.messageId === "string" ? msg.messageId : "";
      const runId = typeof msg.runId === "string" ? msg.runId : "";
      const pending = this.pendingChatAcknowledgements.get(messageId) ?? this.unconfirmedChats.get(messageId);
      const sessionKey = (typeof msg.sessionKey === "string" ? msg.sessionKey.trim() : "") || String(pending?.frame.sessionKey ?? "") || this.runSessions.get(runId) || "";
      if (!accessDenial.all && !sessionKey && !messageId && !runId) return;
      const denial = { ...msg, sessionKey };
      if (accessDenial.all || sessionKey || pending) this.restrictChatAccess(denial, sessionKey);
      this.onEvent(denial as AdapterChatEvent);
      return;
    }

    const eventSession = typeof msg.sessionKey === "string" ? msg.sessionKey : (msg.run as { sessionId?: string } | undefined)?.sessionId;
    if (this.chatForbidden || (eventSession && this.deniedSessions.has(eventSession))) return;
    const eventRun = typeof msg.runId === "string" ? msg.runId : (msg.run as { id?: string } | undefined)?.id ?? (msg.stream as { runId?: string } | undefined)?.runId;
    if ((typeof msg.messageId === "string" && this.retiredMessages.has(msg.messageId)) || (eventRun && this.retiredRuns.has(eventRun))) return;
    if (eventRun && eventSession) this.runSessions.set(eventRun, eventSession);

    if (type === "stream.snapshot" || type === "stream.delta") {
      const event = readDisplayStreamEvent(data);
      if (!event || !this.partsStream || event.stream.subscriptionId !== this.streamSubscriptions.get(event.sessionKey)) return;
      if (event.type === "stream.snapshot" && event.recovery?.cold && event.stream.runId === "cold") {
        this.recoveringSessions.delete(event.sessionKey); this.onEvent(event); return;
      }
      const key = `${event.sessionKey}:${event.stream.runId}`;
      const prior = this.streamStates.get(key) ?? { subscriptionId: event.stream.subscriptionId, recovering: true };
      const result = inspectDisplayWatermark(prior, event);
      this.streamStates.set(
        key,
        result === "applied"
          ? { subscriptionId: prior.subscriptionId, recovering: false, cursor: { streamEpoch: event.stream.streamEpoch, runId: event.stream.runId, turnId: event.stream.turnId, toSeq: event.stream.toSeq } }
          : result === "recover" ? { ...prior, recovering: true } : prior,
      );
      while (this.streamStates.size > 64) this.streamStates.delete(this.streamStates.keys().next().value!);
      if (result === "recover") {
        if (!this.recoveringSessions.has(event.sessionKey)) { this.recoveringSessions.add(event.sessionKey); this.watchSession(event.sessionKey, { force: true }); }
        return;
      }
      if (result === "applied") { this.recoveringSessions.delete(event.sessionKey); this.onEvent(event); }
      return;
    }

    if (type === "session.created" || type === "run.started" || type === "run.snapshot") {
      const snapshot = type === "run.snapshot" ? (msg as AdapterRunSnapshotEvent).run : undefined;
      const messageId = typeof msg.messageId === "string" ? msg.messageId : snapshot?.messageId ?? "";
      const sessionKey = typeof msg.sessionKey === "string" ? msg.sessionKey : snapshot?.sessionId ?? "";
      const pending = messageId ? (this.pendingChatAcknowledgements.get(messageId) ?? this.unconfirmedChats.get(messageId)) : undefined;
      if (pending && sessionKey) {
        this.watchedSessions.add(sessionKey);
        pending.frame.sessionKey = sessionKey;
        if (!this.streamSubscriptions.has(sessionKey) && typeof pending.frame.subscriptionId === "string") {
          this.streamSubscriptions.set(sessionKey, pending.frame.subscriptionId);
        }
      }
      if (messageId && type !== "session.created") this.resolveChatAcknowledgement(messageId);
    }
    if (type === "run.snapshot") { this.onEvent(data as AdapterRunSnapshotEvent); return; }

    if (type === "protocol.error" || type === "error") {
      const message = type === "protocol.error" ? String(msg.code ?? "protocol error") : String(msg.error ?? "chat error");
      if (msg.messageId || msg.sessionKey) {
        for (const [id, pending] of this.pendingChatAcknowledgements) {
          if (msg.messageId ? id === msg.messageId : pending.frame.sessionKey === msg.sessionKey) {
            this.rejectChatAcknowledgement(id, Object.assign(new Error(message), { code: msg.code }));
          }
        }
      } else this.rejectPendingChatAcknowledgements(new Error(message));
    }

    if (this.partsStream && msg.projection) return;
    if (typeof type === "string" && FORWARDED_EVENT_TYPES.has(type)) this.onEvent(data as AdapterChatEvent);
  }

  observeInvestigation(id: string, listener: (event: Record<string, unknown>) => void): () => void {
    let listeners = this.investigationObservers.get(id);
    if (!listeners) {
      if (this.investigationObservers.size >= 8) throw new Error("INVESTIGATION_WATCH_LIMIT");
      listeners = new Set(); this.investigationObservers.set(id, listeners);
    }
    listeners.add(listener); this.refreshInvestigation(id);
    return () => {
      listeners!.delete(listener);
      if (listeners!.size || this.investigationObservers.get(id) !== listeners) return;
      this.investigationObservers.delete(id);
      if (this.authenticated && this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: "investigation.unwatch", id }));
    };
  }

  refreshInvestigation(id: string): void {
    if (this.investigationObservers.has(id) && this.authenticated && this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: "investigation.watch", id }));
    }
  }

  private notifyInvestigationObservers(event: Record<string, unknown>): void {
    for (const listeners of [...this.investigationObservers.values()]) for (const listener of [...listeners]) listener(event);
  }

  private transmitChat(messageId: string, pending: PendingChatAcknowledgement): void {
    if (pending.transmitted) return;
    if (pending.credential !== this._getToken()) { this.rejectChatAcknowledgement(messageId, new Error("凭证已更新，请核对原消息状态；未自动重发。")); return; }
    if (Date.now() >= pending.deadline) { this.expireChat(messageId); return; }
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.authenticated) return;
    try {
      if (this.partsStream) pending.frame.subscriptionId = this.streamSubscriptions.get(String(pending.frame.sessionKey ?? "")) ?? pending.frame.subscriptionId;
      this.ws.send(JSON.stringify(pending.frame));
      pending.transmitted = true;
    } catch (error) {
      this.rejectChatAcknowledgement(messageId, error instanceof Error ? error : new Error(String(error)));
    }
  }

  private clearPendingAckTimers(ack: PendingChatAcknowledgement): void {
    if (ack.timer !== null) clearTimeout(ack.timer);
    clearTimeout(ack.deadlineTimer);
  }

  private resolveChatAcknowledgement(messageId: string): void {
    const delivery = this.unconfirmedChats.get(messageId);
    if (delivery) { delivery.accepted = true; this.unconfirmedChats.delete(messageId); }
    const pending = this.pendingChatAcknowledgements.get(messageId);
    if (!pending) return;
    this.clearPendingAckTimers(pending);
    this.pendingChatAcknowledgements.delete(messageId);
    pending.resolve();
  }

  private rejectChatAcknowledgement(messageId: string, error: Error): void {
    const pending = this.pendingChatAcknowledgements.get(messageId);
    if (!pending) return;
    this.clearPendingAckTimers(pending);
    this.pendingChatAcknowledgements.delete(messageId);
    pending.reject(error);
  }

  private rejectPendingChatAcknowledgements(error: Error): void {
    this.rejectPendingSteers();
    const pending = [...this.pendingChatAcknowledgements.values()];
    this.pendingChatAcknowledgements.clear();
    for (const ack of pending) { this.clearPendingAckTimers(ack); ack.reject(error); }
  }

  private scheduleReconnect(): void {
    if (this.closed) return;
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      const suffix = this.lastCloseDetails
        ? ` (close code ${this.lastCloseDetails.code}${this.lastCloseDetails.reason ? `: ${this.lastCloseDetails.reason}` : ""})`
        : "";
      this.rejectPendingChatAcknowledgements(new Error(`[DirectGatewayClient] WebSocket reconnect attempts exhausted${suffix}`));
      this.onStateChange("exhausted");
      return;
    }
    const delay = Math.min(INITIAL_RECONNECT_DELAY_MS * Math.pow(2, this.reconnectAttempts), MAX_RECONNECT_DELAY_MS) * (0.5 + Math.random() * 0.5);
    this.reconnectAttempts++;
    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; this.connect(); }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
  }
}

function mapAdapterChatEventToPayload(event: AdapterChatEvent, runId: string | null, sessionKey: string): ChatEventPayload | null {
  switch (event.type) {
    case "text_delta":
      return { runId: runId ?? "", sessionKey, state: "delta", message: { content: [{ type: "text", text: event.partText ?? event.delta }] } };
    case "complete": {
      const thinking = (event as any).thinkingContent as string | undefined;
      return {
        runId: runId ?? "", sessionKey, state: "final",
        message: { role: "assistant", content: [...(thinking ? [{ type: "thinking", thinking }] : []), { type: "text", text: (event as any).finalContent || "" }] },
      };
    }
    case "cancelled":
      return {
        runId: event.runId ?? runId ?? "", sessionKey: event.sessionKey ?? sessionKey, state: "aborted",
        ...(event.finalContent !== undefined ? { message: { role: "assistant", content: [{ type: "text", text: event.finalContent }] } } : {}),
      };
    case "protocol.error": return { runId: runId ?? "", sessionKey, state: "error", errorMessage: event.code };
    case "error": return { runId: runId ?? "", sessionKey, state: "error", errorMessage: event.error };
    default: return null;
  }
}

type PendingDirectStreamUpdate = {
  projectionRunId?: string; thinkingText?: string; thinkingComplete?: boolean;
  textPayload?: ChatEventPayload; timer: ReturnType<typeof setTimeout> | null; rafId: number | null;
};

const pendingDirectStreamUpdates = new WeakMap<object, PendingDirectStreamUpdate>();
const directStreamOrder = new WeakMap<object, { runId: string; attempt: number; sequence: number; terminal: boolean }>();

function clearPendingStreamUpdate(scope: object, dropOrder = true): void {
  const pending = pendingDirectStreamUpdates.get(scope);
  if (pending?.timer != null) clearTimeout(pending.timer);
  if (pending?.rafId != null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(pending.rafId);
  pendingDirectStreamUpdates.delete(scope);
  if (dropOrder) directStreamOrder.delete(scope);
}

function pendingStreamUpdateFor(host: Record<string, unknown>): PendingDirectStreamUpdate {
  let pending = pendingDirectStreamUpdates.get(host);
  if (!pending) { pending = { timer: null, rafId: null }; pendingDirectStreamUpdates.set(host, pending); }
  return pending;
}

function flushDirectStreamUpdates(host: Record<string, unknown>): void {
  const pending = pendingDirectStreamUpdates.get(host);
  if (!pending) return;
  if (pending.timer !== null) { clearTimeout(pending.timer); pending.timer = null; }
  if (pending.rafId !== null && typeof cancelAnimationFrame === "function") { cancelAnimationFrame(pending.rafId); pending.rafId = null; }
  if (!isCurrentChatSession(host) || host.chatAccessDenied) { pendingDirectStreamUpdates.delete(host); return; }
  if (pending.projectionRunId) renderChatProjection(host, pending.projectionRunId);
  pending.projectionRunId = undefined;
  if (pending.thinkingText !== undefined) host.chatThinkingText = pending.thinkingText;
  if (pending.thinkingComplete !== undefined) host.chatThinkingComplete = pending.thinkingComplete;
  const payload = pending.textPayload;
  pending.thinkingText = undefined; pending.thinkingComplete = undefined; pending.textPayload = undefined;
  if (payload) handleChatGatewayEvent(host, payload);
  if (pending.timer === null && pending.rafId === null && !pending.thinkingText && !pending.thinkingComplete && !pending.textPayload) {
    pendingDirectStreamUpdates.delete(host);
  }
}

function scheduleDirectStreamFlush(host: Record<string, unknown>): void {
  const pending = pendingStreamUpdateFor(host);
  if (pending.timer !== null || pending.rafId !== null) return;
  const hidden = typeof document !== "undefined" && document.hidden;
  if (!hidden && typeof requestAnimationFrame === "function") {
    pending.rafId = requestAnimationFrame(() => flushDirectStreamUpdates(host));
    pending.timer = setTimeout(() => flushDirectStreamUpdates(host), 32);
    return;
  }
  pending.timer = setTimeout(() => flushDirectStreamUpdates(host), 16);
}

function handleChatGatewayEvent(host: Record<string, unknown>, payload: ChatEventPayload | undefined) {
  if (payload?.sessionKey && isVisibleChatSession(host)) {
    setLastActiveSessionKey(host as unknown as Parameters<typeof setLastActiveSessionKey>[0], payload.sessionKey);
  }
  const activeRunIdBeforeEvent = host.chatRunId as string | null;
  const state = handleChatEvent(host as unknown as ChatState, payload);
  const differentRun = Boolean(activeRunIdBeforeEvent && payload && payload.runId !== activeRunIdBeforeEvent);
  let historyReloaded = false;
  if ((state === "final" || state === "error" || state === "aborted") && !differentRun) {
    host.chatSending = false;
    const toolHost = host as unknown as Parameters<typeof resetToolStream>[0];
    const hadToolEvents = (toolHost as any).toolStreamOrder?.length > 0;
    const flushQueue = () => void flushChatQueueForEvent(host as unknown as Parameters<typeof flushChatQueueForEvent>[0]);
    clearPendingQueueItemsForRun(host as unknown as Parameters<typeof clearPendingQueueItemsForRun>[0], payload?.runId);
    const runId = payload?.runId;
    if (runId && (host.refreshSessionsAfterChat as Set<string>)?.has(runId)) {
      (host.refreshSessionsAfterChat as Set<string>).delete(runId);
      if (state === "final") void loadSessions(host as unknown as SessionsState, { activeMinutes: CHAT_SESSIONS_ACTIVE_MINUTES });
    }
    if (hadToolEvents && state === "final") {
      const completedRunId = runId ?? null;
      void loadChatHistory(host as unknown as ChatState).finally(() => {
        if (completedRunId && host.chatRunId && host.chatRunId !== completedRunId) return;
        resetToolStream(toolHost);
        flushQueue();
      });
      historyReloaded = true;
    } else {
      resetToolStream(toolHost);
      flushQueue();
    }
  }
  if (state === "final" && shouldReloadHistoryForFinalEvent(payload) && !historyReloaded && !differentRun) {
    void loadChatHistory(host as unknown as ChatState);
  }
}

export function handleDirectAdapterEvent(host: Record<string, unknown>, event: AdapterChatEvent): void {
  const denial = (event.type === "error" || event.type === "protocol.error") && chatAccessDenial(event);
  if (denial) {
    const receiver = denial.all ? host : chatSessionForEvent(host, event, true);
    if (receiver) {
      for (const scope of denial.all ? chatSessionHosts(host) : [receiver]) clearPendingStreamUpdate(scope);
      clearDeniedChatAccess(receiver as unknown as ChatState, event);
    }
    return;
  }
  const receiver = chatSessionForEvent(
    host,
    event.type === "run.snapshot" ? { ...event, sessionKey: event.run.sessionId, messageId: event.messageId ?? event.run.messageId } : event,
  );
  if (!receiver) return;
  host = receiver;
  if (!isCurrentChatSession(host) || host.chatAccessDenied) return;
  const runId = host.chatRunId as string | null;
  const sessionKey = host.sessionKey as string;
  if (event.type === "run.started" || event.type === "run.snapshot") {
    const eventRunId = event.type === "run.started" ? event.runId : event.run.id;
    const messageId = event.messageId ?? (event.type === "run.snapshot" ? event.run.messageId : undefined);
    if (!confirmChatSend(host as unknown as ChatState, messageId)) return;
    if (runId && eventRunId !== runId && messageId !== runId) return;
  }
  if (event.sessionKey && event.sessionKey !== sessionKey && !["session.created", "run.started", "run.snapshot"].includes(event.type)) return;

  if (event.type === "stream.snapshot" || event.type === "stream.delta") {
    const streamEvent = readDisplayStreamEvent(event);
    if (!streamEvent || streamEvent.sessionKey !== sessionKey) return;
    if (streamEvent.recovery?.cold) {
      applyChatRecoveryNotice(host as unknown as Parameters<typeof applyChatRecoveryNotice>[0], streamEvent);
      flushDirectStreamUpdates(host);
      clearChatDisplayStream(host, typeof host.chatRunId === "string" ? host.chatRunId : undefined);
      Object.assign(host, { chatSending: false, chatCancelRequested: false, chatStream: null, chatStreamStartedAt: null, chatMessageProjection: null, chatRuntimePhase: null });
      void loadChatHistory(host as unknown as ChatState);
      return;
    }
    const id = streamEvent.stream.runId;
    if ((host.chatRunId && host.chatRunId !== id) || !acceptChatDisplayStream(host, streamEvent)) return;
    const state = getChatProjection(host, id)!;
    if (host.chatRunId !== id) clearChatRecoveryNotice(host as unknown as Parameters<typeof clearChatRecoveryNotice>[0]);
    host.chatRunId = id; host.chatStreamRecovery = streamEvent.recovery; host.chatRuntimePhase = state.phase;
    applyChatRecoveryNotice(host as unknown as Parameters<typeof applyChatRecoveryNotice>[0], streamEvent);
    const barrier = streamEvent.type === "stream.snapshot" || state.terminal || streamEvent.projection?.operations.some((op) => op.type !== "part.append");
    if (barrier) { flushDirectStreamUpdates(host); renderChatProjection(host, id); }
    else { pendingStreamUpdateFor(host).projectionRunId = id; scheduleDirectStreamFlush(host); }
    if (state.terminal) {
      host.chatCancelRequested = false;
      const type = state.terminal === "completed" ? "complete" : state.terminal === "cancelled" ? "cancelled" : "error";
      const finalContent = state.parts.map((p) => (p.part.type === "text" ? p.part.text : "")).join("");
      const payload = mapAdapterChatEventToPayload({ type, runId: id, sessionKey, finalContent, error: state.error ?? state.terminal } as AdapterChatEvent, id, sessionKey);
      if (payload) {
        handleChatGatewayEvent(host, payload);
        host.chatMessageProjection = state;
        if (type === "error") { renderChatProjection(host, id); void loadChatHistory(host as unknown as ChatState); }
        else if (type === "cancelled") void loadChatHistory(host as unknown as ChatState);
      }
    }
    return;
  }

  if (event.projection) {
    if ((event.runId && event.runId !== event.projection.runId) || !acceptChatProjection(host, event.projection)) return;
    const barrier = !["text_delta", "thinking_delta"].includes(event.type) || event.projection.operations.some((op) => op.type === "stream.reset" || op.type === "stream.snapshot");
    if (barrier) { flushDirectStreamUpdates(host); renderChatProjection(host, event.projection.runId); }
    else { pendingStreamUpdateFor(host).projectionRunId = event.projection.runId; scheduleDirectStreamFlush(host); }
    if (["complete", "cancelled", "error"].includes(event.type)) {
      host.chatCancelRequested = false;
      directStreamOrder.set(host, { runId: event.projection.runId, attempt: event.projection.attempt, sequence: event.projection.sequence, terminal: true });
      const payload = mapAdapterChatEventToPayload(event, runId, sessionKey);
      if (payload) {
        if (event.messageParts) payload.message = { id: event.messageParts.id, role: "assistant", runId: event.projection.runId, content: event.messageParts.legacy.content, messageParts: event.messageParts };
        handleChatGatewayEvent(host, payload);
      }
    }
    return;
  }

  if (event.type === "message_parts") return;
  const normalizedTool = event.type.startsWith("tool_") ? normalizeToolEvent(event) : null;
  if (event.type.startsWith("tool_") && !normalizedTool) return;
  if (event.type === "text_delta" && (typeof event.delta !== "string" || ((event.partId !== undefined || event.partText !== undefined) && (typeof event.partId !== "string" || !event.partId || typeof event.partText !== "string")))) return;

  const priorRun = directStreamOrder.get(host);
  if (event.type !== "run.started" && priorRun?.terminal && (!event.runId || priorRun.runId === event.runId)) return;
  if (event.type === "run.started") directStreamOrder.delete(host);
  const isTerminalType = ["complete", "cancelled", "error"].includes(event.type);
  if (event.sequence !== undefined && event.attempt !== undefined) {
    const eventRun = event.runId ?? runId ?? "";
    if (runId && event.runId && event.runId !== runId) return;
    const prior = directStreamOrder.get(host);
    if (prior?.runId === eventRun && (prior.terminal || event.attempt < prior.attempt || (event.attempt === prior.attempt && event.sequence <= prior.sequence))) return;
    directStreamOrder.set(host, { runId: eventRun, attempt: event.attempt, sequence: event.sequence, terminal: isTerminalType });
  }
  if (isTerminalType) {
    const prior = directStreamOrder.get(host);
    directStreamOrder.set(host, { runId: event.runId ?? runId ?? "", attempt: event.attempt ?? prior?.attempt ?? 0, sequence: event.sequence ?? prior?.sequence ?? 0, terminal: true });
  }

  switch (event.type) {
    case "run.started":
      if (host.chatRunId !== event.runId) clearChatRecoveryNotice(host as unknown as Parameters<typeof clearChatRecoveryNotice>[0]);
      host.chatRunId = event.runId; host.chatRuntimePhase = "preparing"; host.chatCancelRequested = false;
      applyDirectSessionKey(host, event.sessionKey);
      break;
    case "run.snapshot":
      applyDirectSessionKey(host, event.run.sessionId);
      if (host.chatRunId !== event.run.id) clearChatRecoveryNotice(host as unknown as Parameters<typeof clearChatRecoveryNotice>[0]);
      host.chatRunId = event.run.state === "running" ? event.run.id : null;
      if (event.run.state !== "running") {
        Object.assign(host, { chatSending: false, chatCancelRequested: false, chatStream: null, chatStreamStartedAt: null, chatRuntimePhase: null });
        void loadChatHistory(host as unknown as ChatState);
      }
      break;
    case "session.created":
      if (confirmChatSend(host as unknown as ChatState, event.messageId, false) && applyDirectSessionKey(host, event.sessionKey)) {
        void loadSessions(host as unknown as SessionsState, { activeMinutes: CHAT_SESSIONS_ACTIVE_MINUTES });
      }
      break;
    case "thinking_delta": {
      const pending = pendingStreamUpdateFor(host);
      pending.thinkingText = (pending.thinkingText ?? (host.chatThinkingText as string) ?? "") + event.delta;
      pending.thinkingComplete = false;
      scheduleDirectStreamFlush(host);
      break;
    }
    case "thinking_end":
      flushDirectStreamUpdates(host);
      host.chatThinkingComplete = true;
      break;
    case "text_delta": {
      if (event.partId !== undefined && host.chatStreamPartId !== event.partId) { flushDirectStreamUpdates(host); host.chatStreamPartId = event.partId; }
      if (event.reset) { flushDirectStreamUpdates(host); host.chatStreamSegments = []; host.chatThinkingText = event.thinkingContent ?? ""; host.chatThinkingComplete = false; }
      const payload = mapAdapterChatEventToPayload(event, runId, sessionKey);
      if (payload) { pendingStreamUpdateFor(host).textPayload = payload; scheduleDirectStreamFlush(host); }
      break;
    }
    case "complete": case "cancelled": case "protocol.error": case "error": {
      flushDirectStreamUpdates(host);
      host.chatCancelRequested = false;
      const payload = mapAdapterChatEventToPayload(event, runId, sessionKey);
      if (payload) handleChatGatewayEvent(host, payload);
      break;
    }
    case "tool_state": case "tool_start": case "tool_result": case "tool_error": case "tool_progress":
      flushDirectStreamUpdates(host);
      if (normalizedTool) handleToolStreamEvent(host as unknown as Parameters<typeof handleToolStreamEvent>[0], normalizedTool, event.runId ?? runId ?? "", sessionKey);
      break;
  }
}

function applyDirectSessionKey(host: Record<string, unknown>, rawSessionKey: string): string {
  const sessionKey = rawSessionKey.trim();
  if (!sessionKey) return "";
  host.sessionKey = sessionKey;
  if (!isVisibleChatSession(host)) return sessionKey;
  const settings = host.settings as Record<string, unknown> | undefined;
  const applySettings = host.applySettings as ((next: Record<string, unknown>) => void) | undefined;
  if (settings && applySettings) applySettings.call(host, { ...settings, sessionKey, lastActiveSessionKey: sessionKey });
  if (typeof window !== "undefined") {
    const url = new URL(window.location.href);
    url.searchParams.set("session", sessionKey);
    window.history.replaceState({}, "", url);
  }
  return sessionKey;
}

export function initChatClient(host: Record<string, unknown>): void {
  if (!(typeof window !== "undefined" && localStorage.getItem("token"))) { host.connected = false; return; }
  (host.client as DirectGatewayClient | null)?.disconnect();
  const directClient = new DirectGatewayClient({
    url: defaultAdapterUrl(),
    onEvent: (event) => { if (host.client === directClient) handleDirectAdapterEvent(host, event); },
    onStateChange: (state) => {
      if (host.client !== directClient) return;
      if (host.connected && ["disconnected", "network_interrupted", "service_restarting", "service_unavailable", "rate_limited"].includes(state)) {
        for (const scope of chatSessionHosts(host)) markChatRecoveryInterruption(scope as unknown as Parameters<typeof markChatRecoveryInterruption>[0]);
      }
      if (state === "connected") {
        host.connected = true;
        host.connectionError = null;
        if (!host.permissionsError && !readCachedPermissions()) void loadPermissions(host);
        void (async () => {
          await loadAgents(host as unknown as AgentsState);
          if (host.client !== directClient) return;
          await loadSessions(host as unknown as SessionsState, { activeMinutes: CHAT_SESSIONS_ACTIVE_MINUTES });
          if (host.client === directClient) refreshActiveTab(host as unknown as Parameters<typeof refreshActiveTab>[0]);
        })();
      } else if (state === "connecting") {
        host.connected = false;
        if (host.connectionError === RECONNECT_FAILED_MESSAGE) host.connectionError = CONNECTION_INTERRUPTED_MESSAGE;
      } else if (state === "auth_failed") {
        clearExpiredChatState(host); notifySessionExpired(); host.lastError = SESSION_EXPIRED_MESSAGE;
      } else if (state === "access_expired" || state === "credentials_changed") {
        clearExpiredChatState(host, { preserveDraft: true });
        host.connectionError = state === "access_expired" ? ACCESS_EXPIRED_MESSAGE : CREDENTIALS_CHANGED_MESSAGE;
      } else if (state in DISCONNECT_MESSAGES) {
        host.connected = false;
        host.connectionError = DISCONNECT_MESSAGES[state]!;
      }
    },
  });
  host.client = directClient;
  directClient.connect();
}

export function clearExpiredChatState(host: Record<string, unknown>, opts?: { preserveDraft?: boolean }): void {
  clearChatRecoveryNotice(host as unknown as Parameters<typeof clearChatRecoveryNotice>[0]);
  for (const scope of chatSessionHosts(host)) clearPendingStreamUpdate(scope);
  denyChatSessions(host, SESSION_EXPIRED_MESSAGE, true, { preserveDraft: opts?.preserveDraft });
  clearChatSessions(host);
  clearPendingStreamUpdate(host, false);
  Object.assign(host, {
    connected: false, connectionError: null, chatRecoveryNotice: null, lastError: null,
    chatLoading: false, chatSending: false, chatRunId: null, chatStream: null, chatStreamStartedAt: null,
    chatThinkingText: "", chatThinkingComplete: false, chatQueue: [],
  });
  (host.refreshSessionsAfterChat as Set<string> | undefined)?.clear();
  const toolHost = host as unknown as Partial<Parameters<typeof resetToolStream>[0]>;
  if (toolHost.toolStreamById instanceof Map) resetToolStream(toolHost as Parameters<typeof resetToolStream>[0]);
}
