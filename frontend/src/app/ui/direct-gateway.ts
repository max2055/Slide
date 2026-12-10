import { applyChatRecoveryNotice, clearChatRecoveryNotice, markChatRecoveryInterruption } from './chat/recovery-notice.ts';
import { reportServiceUnavailable, subscribeServiceRecovery } from '../../api/service-recovery.js';
import { PARTS_STREAM_CAPABILITY, readDisplayStreamEvent, inspectDisplayWatermark, type DisplayCursor, type DisplayStreamState, type DisplayStreamEvent } from '../../../../packages/agent-core/src/display-stream.ts';
import { normalizeToolEvent, type ToolWireEvent } from '../../../../packages/agent-core/src/tool-stream.js';
import type { ProjectionFrame } from '../../../../packages/agent-core/src/message-projection.ts';
import { acceptChatProjection, acceptChatDisplayStream, clearChatDisplayStream, getChatProjection, renderChatProjection } from './chat/message-projection.ts';
/**
 * DirectAdapter WS client — Phase 109-04
 *
 * Minimal WebSocket client for DirectAdapter native protocol.
 * No auth handshake, no heartbeat, no request/response frame IDs.
 * Protocol: chat.send + ChatEvent stream.
 *
 * The onEvent callback receives the raw adapter ChatEvent payload.
 * initChatClient() maps adapter ChatEvent to frontend ChatEventPayload.
 *
 * @slide/direct-adapter integration
 */

import { loadPermissions, readCachedPermissions } from './permissions.ts';
import { generateUUID } from './uuid.ts';
import { chatSessionForEvent, isVisibleChatSession, clearChatSessions, chatSessionHosts, chatAccessDenial, isCurrentChatSession, denyChatSessions } from './chat-session-state.ts';
import type { DeviceIdentity } from './device-identity.ts';

export type AdapterTextDeltaEvent = { type: 'text_delta'; delta: string; reset?: boolean; thinkingContent?: string; anchorId?: string; partId?: string; partText?: string };
export type AdapterToolStartEvent = Extract<ToolWireEvent, { type: 'tool_start' }>;
export type AdapterToolResultEvent = Extract<ToolWireEvent, { type: 'tool_result' }>;
export type AdapterToolErrorEvent = Extract<ToolWireEvent, { type: 'tool_error' }>;
export type AdapterToolProgressEvent = Extract<ToolWireEvent, { type: 'tool_progress' }>;
export type AdapterToolStateEvent = Extract<ToolWireEvent, { type: 'tool_state' }>;
export type AdapterThinkingDeltaEvent = { type: 'thinking_delta'; delta: string };
export type AdapterThinkingEndEvent = { type: 'thinking_end' };
export type AdapterCompleteEvent = { type: 'complete'; finalContent?: string; thinkingContent?: string; messageSequence?: number };
export type AdapterCancelledEvent = { type: 'cancelled'; runId?: string; sessionKey?: string; finalContent?: string };
export type AdapterErrorEvent = { type: 'error'; error: string; code?: string; messageId?: string };
export type AdapterSessionCreatedEvent = { type: 'session.created'; sessionKey: string; messageId?: string };
export type AdapterRunStartedEvent = { type: 'run.started'; runId: string; sessionKey: string; messageId?: string };
export type AdapterRunSnapshotEvent = {
  type: 'run.snapshot';
  messageId?: string;
  run: {
    id: string;
    sessionId: string;
    messageId: string;
    idempotencyKey: string;
    state: 'running' | 'completed' | 'partial' | 'failed' | 'cancelled' | 'timed_out';
    result?: unknown;
    error?: unknown;
  };
};
export type AdapterProtocolErrorEvent = { type: 'protocol.error'; code: string };

/** ChatEvent discriminated union — mirrors apps/db-ops-api/src/adapter/types.ts */
export type AdapterChatEvent = (
  | DisplayStreamEvent
  | { type: 'message_parts' }
  | AdapterSessionCreatedEvent
  | AdapterRunStartedEvent
  | AdapterRunSnapshotEvent
  | AdapterProtocolErrorEvent
  | AdapterTextDeltaEvent
  | AdapterToolStartEvent
  | AdapterToolResultEvent
  | AdapterToolErrorEvent
  | AdapterToolStateEvent
  | AdapterToolProgressEvent
  | AdapterThinkingDeltaEvent
  | AdapterThinkingEndEvent
  | AdapterCompleteEvent
  | AdapterCancelledEvent
  | AdapterErrorEvent) & { sequence?: number; attempt?: number; runId?: string; sessionKey?: string; projection?: ProjectionFrame; messageParts?: import('../../../../packages/agent-core/src/message-parts.ts').MessageParts };

export type ConnectionState =
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'network_interrupted'
  | 'auth_failed'
  | 'access_expired'
  | 'credentials_changed'
  | 'rate_limited'
  | 'service_restarting'
  | 'service_unavailable'
  | 'exhausted';
export type ConnectionStateCallback = (state: ConnectionState) => void;

export type DirectGatewayClientOptions = {
  /** Default: same-origin /agent-ws (proxied to DirectAdapter). */
  url?: string;
  /** Total acceptance wait from enqueue, including auth and reconnect; default 60s. */
  chatAcceptTimeoutMs?: number;
  /** Callback for incoming AdapterChatEvent payloads from DirectAdapter WS */
  onEvent: (event: AdapterChatEvent) => void;
  /** Callback for connection state changes */
  onStateChange: ConnectionStateCallback;
};

const configuredAdapterUrl = (import.meta as ImportMeta & { env?: { VITE_AGENT_WS_URL?: string } })
  .env?.VITE_AGENT_WS_URL?.trim();
export const defaultAdapterUrl = () => {
  if (configuredAdapterUrl) return configuredAdapterUrl;
  if (typeof location === 'undefined') return 'ws://localhost/agent-ws';
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${location.host}/agent-ws`;
};
export const MAX_RECONNECT_ATTEMPTS = 10;
const INITIAL_RECONNECT_DELAY_MS = 1000;
const MAX_RECONNECT_DELAY_MS = 30_000;
const STABLE_CONNECTION_MS = 30_000;
const SESSION_EXPIRED_MESSAGE = '登录已失效，请重新登录。';
export const ACCESS_EXPIRED_MESSAGE = '实时连接凭证已到期，点击「立即重连」或直接发送消息即可恢复连接。';
export const CREDENTIALS_CHANGED_MESSAGE = '登录凭证已更新，正在重新核对会话访问。';
const ACTIVE_USER_REFRESH_WINDOW_MS = 10 * 60_000;
const USER_ACTIVITY_EVENTS = ['pointerdown', 'keydown', 'input', 'wheel', 'touchstart'] as const;
const RATE_LIMITED_MESSAGE = '请求过于频繁，请稍后再试。';
const CONNECTION_INTERRUPTED_MESSAGE = '连接已中断，正在重新连接';
const SERVICE_RESTART_MESSAGE = '服务正在重启，正在重新连接';
const SERVICE_UNAVAILABLE_MESSAGE = '授权服务暂不可用，正在重新连接';
const RECONNECT_FAILED_MESSAGE = '连接失败，请点击重试';

export const DEFAULT_CHAT_ACCEPT_TIMEOUT_MS = 60_000;

/** Acceptance is unknown, not execution failure. Retry only the original frame. */
export class ChatAcceptanceTimeoutError extends Error {
  constructor(
    readonly messageId: string,
    readonly retry: () => Promise<void>,
    readonly getSessionKey: () => string | undefined,
  ) {
    super('发送结果尚未确认。连接恢复后，可再次发送相同内容核对原请求，系统会沿用原请求标识。');
    this.name = 'ChatAcceptanceTimeoutError';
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

type WebSocketCloseDetails = Pick<CloseEvent, 'code' | 'reason' | 'wasClean'>;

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
  private streamStates = new Map<string, Omit<DisplayStreamState, 'projection'>>();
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

  private rejectPendingSteers(sessionKey?: string): void {
    for (const [id, pending] of this.pendingSteers) {
      if (sessionKey !== undefined && pending.sessionKey !== sessionKey) continue;
      clearTimeout(pending.timer);
      pending.reject(new Error('调整运行回执未知；请核对会话，未自动重试。'));
      this.pendingSteers.delete(id);
    }
  }

  private pendingChatAcknowledgements = new Map<string, PendingChatAcknowledgement>();
  // Retain only retry identity after expiry; these entries have no timers.
  private unconfirmedChats = new Map<string, { frame: Record<string, unknown>; accepted: boolean }>();
  private lastCloseDetails: WebSocketCloseDetails | null = null;
  private deviceIdentity: DeviceIdentity | null = null;
  private devicePreparation?: AbortController;
  private deviceAuthProvider?: (signal: AbortSignal) => Promise<NonNullable<DirectGatewayClient['deviceAuth']>>;
  private deviceAuth: { deviceId: string; publicKey: string; signature: string; timestamp: number; nonce: string } | null = null;
  private awaitingAccessRefresh = false;
  private activeAccessRefreshInFlight = false;
  private consecutiveAutoRefreshes = 0;
  private lastUserActivityAt: number | null = null;
  private activityListenersAttached = false;
  private connectWaiters: Array<{ resolve: (ok: boolean) => void; timer: ReturnType<typeof setTimeout> }> = [];

  private readonly markUserActivity = (): void => {
    this.lastUserActivityAt = Date.now();
  };

  private attachActivityListeners(): void {
    if (this.activityListenersAttached || typeof window === 'undefined') return;
    this.activityListenersAttached = true;
    for (const eventName of USER_ACTIVITY_EVENTS) {
      window.addEventListener(eventName, this.markUserActivity, { passive: true, capture: true });
    }
  }

  private detachActivityListeners(): void {
    if (!this.activityListenersAttached || typeof window === 'undefined') return;
    this.activityListenersAttached = false;
    for (const eventName of USER_ACTIVITY_EVENTS) {
      window.removeEventListener(eventName, this.markUserActivity, { capture: true });
    }
  }

  private hasRecentVisibleActivity(): boolean {
    if (this.lastUserActivityAt === null) return false;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false;
    return Date.now() - this.lastUserActivityAt <= ACTIVE_USER_REFRESH_WINDOW_MS;
  }

  private resolveConnectWaiters(ok: boolean): void {
    if (this.connectWaiters.length === 0) return;
    const waiters = this.connectWaiters.splice(0, this.connectWaiters.length);
    for (const waiter of waiters) {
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
    if (this.activeAccessRefreshInFlight) {
      return this.waitForConnected();
    }
    this.activeAccessRefreshInFlight = true;
    try {
      const refreshed = await apiClient.refreshAccessToken(expectedToken);
      if (this.closed || this.authFailed) {
        this.resolveConnectWaiters(false);
        return false;
      }
      if (refreshed) {
        if (this.awaitingAccessRefresh) {
          this.reconnectAfterTokenRefresh();
        }
        return this.waitForConnected();
      }
      if (this.awaitingAccessRefresh && !this.authFailed) {
        this.onStateChange('access_expired');
      }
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
    window.removeEventListener('storage', this.reconnectAfterSharedRefresh);
    this.onStateChange('credentials_changed');
    this.connect();
  };

  private reconnectAfterSharedRefresh = (event: StorageEvent): void => {
    if (event.key === 'refreshToken' && event.newValue) this.reconnectAfterTokenRefresh();
  };

  constructor(opts: DirectGatewayClientOptions) {
    const timeout = opts.chatAcceptTimeoutMs ?? DEFAULT_CHAT_ACCEPT_TIMEOUT_MS;
    if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 2_147_483_647) {
      throw new RangeError('chatAcceptTimeoutMs must be a positive timer-safe integer');
    }
    this.chatAcceptTimeoutMs = timeout;
    this.url = opts.url ?? defaultAdapterUrl();
    this.onEvent = opts.onEvent;
    this.onStateChange = opts.onStateChange;
  }

  setDeviceIdentity(identity: DeviceIdentity | null): void {
    this.deviceIdentity = identity;
  }

  setDeviceAuth(auth: typeof this.deviceAuth): void {
    this.deviceAuth = auth;
  }

  setDeviceAuthProvider(provider: NonNullable<DirectGatewayClient['deviceAuthProvider']>): void {
    this.deviceAuthProvider = provider;
  }

  connect(): void {
    if (this.closed || this.authFailed || this.awaitingAccessRefresh || this.ws || this.devicePreparation) {
      return;
    }
    this.attachActivityListeners();
    this.clearReconnectTimer();
    this.stopServiceRecovery ??= subscribeServiceRecovery(() => {
      if (!this.closed && !this.authFailed && !this.ws && this.reconnectAttempts >= this.maxReconnectAttempts) {
        this.reconnectAttempts = 0;
        this.connect();
      }
    });
    this.authenticated = false;
    this.authenticatedAt = null;
    this.onStateChange('connecting');
    if (this.deviceAuthProvider) {
      // Finish the bounded HTTP challenge before opening the socket: the
      // server's authentication deadline must not include dependency recovery.
      const controller = new AbortController(); this.devicePreparation = controller;
      const timeout = setTimeout(() => controller.abort(), 5_000);
      void this.deviceAuthProvider(controller.signal).then(proof => {
        if (this.closed || this.authFailed) return;
        controller.signal.throwIfAborted();
        this.openSocket(proof);
      }).catch(error => {
        if (this.closed) return;
        if (error?.status === 401 || error?.status === 403) {
          this.authFailed = true; this.stopServiceRecovery?.(); this.stopServiceRecovery = undefined;
          this.detachActivityListeners();
          this.rejectPendingChatAcknowledgements(new Error(SESSION_EXPIRED_MESSAGE));
          this.resolveConnectWaiters(false);
          this.onStateChange('auth_failed');
        } else {
          reportServiceUnavailable(); this.onStateChange('disconnected'); this.scheduleReconnect();
        }
      }).finally(() => { clearTimeout(timeout); this.devicePreparation = undefined; });
      return;
    }
    this.openSocket(this.deviceAuth);
  }

  private openSocket(deviceAuth: typeof this.deviceAuth): void {
    const socket = new WebSocket(this.url);
    const connectionId = generateUUID();
    this.ws = socket;
    socket.onopen = () => {
      if (this.ws !== socket || this.closed) return;
      const token = this._getToken();
      if (this.socketToken !== undefined && this.socketToken !== token) {
        this.rejectPendingChatAcknowledgements(new Error('凭证已更新，请核对原消息状态；未自动重发。'));
        this.unconfirmedChats.clear();
      }
      this.socketToken = token;
      if (token) socket.send(JSON.stringify({ type: 'auth', capabilities: [PARTS_STREAM_CAPABILITY], token, deviceIdentity: this.deviceIdentity, deviceAuth }));
    };


    socket.onmessage = (ev: MessageEvent<string>) => {
      if (this.ws !== socket) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(ev.data);
      } catch {
        return;
      }
      this.dispatchEvent(parsed);
    };

    socket.onclose = (ev: CloseEvent) => {
      if (this.ws !== socket) return;
      this.notifyInvestigationObservers({ type: 'investigation.disconnected', revoked: ev.code === 4001 });
      this.ws = null;
      // A successful handshake alone does not prove recovery (open/close storms).
      if (this.authenticatedAt !== null && Date.now() - this.authenticatedAt >= STABLE_CONNECTION_MS) {
        this.reconnectAttempts = 0;
      }
      const wasAuthenticated = this.authenticated;
      this.authenticatedAt = null;
      this.authenticated = false;
      this.lastCloseDetails = { code: ev.code, reason: ev.reason, wasClean: ev.wasClean };
      console.warn('[DirectGatewayClient] WebSocket closed', {
        timestamp: new Date().toISOString(),
        connectionId,
        code: ev.code,
        reason: ev.reason,
        wasClean: ev.wasClean,
        pendingMessages: this.pendingChatDetails(),
      });
      if (ev.code === 4001) {
        const currentToken = this._getToken();
        if (currentToken && this.socketToken !== undefined && currentToken !== this.socketToken) {
          // Expiry of connection A must not log out a newly issued credential B.
          this.rejectPendingChatAcknowledgements(new Error('原连接凭证已失效，请核对原消息状态；未自动重发。'));
          this.unconfirmedChats.clear();
          this.streamStates.clear(); this.recoveringSessions.clear();
          this.onStateChange('credentials_changed');
          if (!this.closed) this.scheduleReconnect();
          return;
        }
        if (ev.reason === 'Access credential expired' && currentToken && apiClient.getRefreshToken()) {
          const error = new Error('原连接凭证已到期，请核对原消息状态；未自动重发。');
          this.rejectPendingChatAcknowledgements(error);
          this.unconfirmedChats.clear();
          this.streamStates.clear(); this.recoveringSessions.clear();
          this.awaitingAccessRefresh = true;
          window.addEventListener(ACCESS_TOKEN_REFRESHED_EVENT, this.reconnectAfterTokenRefresh);
          window.addEventListener('storage', this.reconnectAfterSharedRefresh);
          if (
            wasAuthenticated &&
            this.consecutiveAutoRefreshes === 0 &&
            this.hasRecentVisibleActivity() &&
            !sessionStorage.getItem('slide-refresh-uncertain')
          ) {
            // Active user on a visible tab after an authenticated session: renew once seamlessly.
            // Any in-flight message from the expired socket was already rejected above (never auto-replayed).
            this.consecutiveAutoRefreshes += 1;
            this.onStateChange('credentials_changed');
            void this.refreshAndReconnect(currentToken);
            return;
          }
          // Passive/idle close or unauthenticated/repeated expiry: do not loop refreshes.
          this.resolveConnectWaiters(false);
          this.onStateChange('access_expired');
          return;
        }
        this.authFailed = true;
        this.detachActivityListeners();
        this.resolveConnectWaiters(false);
        this.stopServiceRecovery?.(); this.stopServiceRecovery = undefined;
        const error = new Error(SESSION_EXPIRED_MESSAGE);
        this.rejectPendingChatAcknowledgements(error);
        this.unconfirmedChats.clear();
        this.streamSubscriptions.clear(); this.streamStates.clear(); this.watchedSessions.clear();
        this.onStateChange('auth_failed');
        return; // Don't schedule reconnect — permanent auth failure
      }
      // A connection-level close cannot say which in-flight frames were accepted.
      this.pausePendingChatAcknowledgements();
      if (ev.code === 4008) {
        this.onStateChange('rate_limited');
        if (!this.closed) this.scheduleReconnect();
        return;
      }
      reportServiceUnavailable();
      if (ev.code === 1013) {
        this.onStateChange('service_unavailable');
      } else if (ev.code === 1012) {
        this.onStateChange('service_restarting');
      } else if (ev.code === 1006) {
        this.onStateChange('network_interrupted');
      } else {
        this.onStateChange('disconnected');
      }
      if (!this.closed) {
        this.scheduleReconnect();
      }
    };


    socket.onerror = () => {
      // onclose will fire after onerror
    };
  }

  disconnect(): void {
    this.devicePreparation?.abort();
    this.awaitingAccessRefresh = false;
    this.activeAccessRefreshInFlight = false;
    this.detachActivityListeners();
    this.resolveConnectWaiters(false);
    window.removeEventListener(ACCESS_TOKEN_REFRESHED_EVENT, this.reconnectAfterTokenRefresh);
    window.removeEventListener('storage', this.reconnectAfterSharedRefresh);
    this.stopServiceRecovery?.(); this.stopServiceRecovery = undefined;
    this.notifyInvestigationObservers({ type: 'investigation.disconnected', revoked: true });
    this.investigationObservers.clear();
    this.closed = true;
    this.authenticatedAt = null;
    this.authenticated = false;
    this.rejectPendingChatAcknowledgements(
      new Error('[DirectGatewayClient] disconnected before the message was accepted'),
    );
    this.unconfirmedChats.clear();
    this.clearReconnectTimer();
    if (this.ws) {
      this.ws.onclose = null; // Prevent auto-reconnect on intentional close
      this.ws.close();
      this.ws = null;
    }
    this.onStateChange('disconnected');
  }

  /**
   * Compatibility shim: expose a GatewayBrowserClient-compatible request() method
   * so chat controllers can use the same API regardless of adapter mode.
   *
   * Supports known methods via REST API; throws for unsupported methods
   * instead of silently returning undefined.
   */
  async request<T = unknown>(method: string, params?: unknown): Promise<T> {
    if (method === 'chat.steer') {
      const p = params as { sessionKey: string; message: string };
      if (this.chatForbidden || this.deniedSessions.has(p.sessionKey)
        || this.socketToken !== undefined && this.socketToken !== this._getToken()) {
        throw new Error('聊天访问或凭证已变更，请重新核对；指令未发送。');
      }
      if (!this.isConnected() || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
        throw new Error('连接不可用，指令未发送。');
      }
      if (this.pendingSteers.size >= 16) throw new Error('待确认的调整指令过多。');
      const requestId = generateUUID();
      // One send only. Reconnection must never replay an unacknowledged steer.
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pendingSteers.delete(requestId);
          reject(new Error('调整运行回执未知；请核对会话，未自动重试。'));
        }, 15_000);
        this.pendingSteers.set(requestId, { sessionKey: p.sessionKey, resolve: value => resolve(value as T), reject, timer });
        try { this.ws!.send(JSON.stringify({ type: 'chat.steer', requestId, sessionKey: p.sessionKey, message: p.message })); }
        catch (error) { clearTimeout(timer); this.pendingSteers.delete(requestId); reject(error); }
      });
    }
    if (method === 'chat.send') {
      const p = params as Record<string, unknown> | undefined;
      const sessionKey = typeof p?.sessionKey === 'string' && p.sessionKey.trim()
        ? p.sessionKey.trim()
        : undefined;
      const message = (p?.message as string) || '';
      await this.sendChat(sessionKey, message, {
        idempotencyKey: typeof p?.idempotencyKey === 'string' ? p.idempotencyKey : undefined,
        attachments: Array.isArray(p?.attachments) ? p.attachments : undefined,
      });
      return undefined as T;
    }
    if (method === 'chat.history') {
      // Fetch from REST API; API returns array, wrap as {messages: [...]} for chat controller
      const p = params as Record<string, unknown> | undefined;
      const rawSessionKey = typeof p?.sessionKey === 'string' ? p.sessionKey.trim() : '';
      if (!rawSessionKey) {
        return { messages: [] } as T;
      }
      // Parse session key (agent format): agent:<agentId>:<actualKey> → actualKey
      let sessionKey = rawSessionKey;
      if (rawSessionKey.startsWith('agent:')) {
        const parts = rawSessionKey.split(':');
        if (parts.length >= 3) {
          sessionKey = parts.slice(2).join(':');
        }
      }
      const limit = p?.limit ? Number(p.limit) : 200;
      const params_ = new URLSearchParams();
      if (sessionKey) params_.set('sessionKey', sessionKey);
      params_.set('limit', String(limit));
      if (p?.paged === true) params_.set('paged', 'true');
      if (p?.before !== undefined) params_.set('before', String(p.before));
      const url = `/api/chat/history?${params_.toString()}`;
      const headers: Record<string, string> = {};
      const token = this._getToken();
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
      }
      return apiClient.fetchResponseWithAuth(url, { headers }).then(async r => {
        if (!r.ok) {
          throw await this._responseError(r, '[DirectGatewayClient] REST API error');
        }
        const data = await r.json();
        const rawMessages = Array.isArray(data) ? data : (data?.messages ?? []);
        return { messages: rawMessages, nextBefore: data?.nextBefore, thinkingLevel: data?.thinkingLevel };
      }) as unknown as T;
    }
    if (method === 'agents.list') {
      return this._fetchJson<T>('/api/agents');
    }
    if (method === 'sessions.list') {
      return this._fetchJson<T>('/api/sessions');
    }
    if (method === 'sessions.patch') {
      const p = params as { key: string; model?: string | null; thinkingLevel?: string | null };
      const token = this._getToken();
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (token) headers['Authorization'] = `Bearer ${token}`;
      return apiClient.fetchResponseWithAuth(`/api/sessions/${encodeURIComponent(p.key)}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ model: p.model, thinkingLevel: p.thinkingLevel }),
      }).then(async r => {
        if (!r.ok) throw new Error(`PATCH /api/sessions failed: ${r.status}`);
        return r.json();
      }) as unknown as T;
    }
    if (method === 'models.list') {
      return this._fetchJson<T>('/api/models');
    }
    // Unsupported methods — throw clear error instead of silent undefined
    throw new Error(`[DirectGatewayClient] Method "${method}" is not supported in DirectAdapter mode`);
  }

  /**
   * Get the JWT auth token from the API client if available.
   */
  private _getToken(): string | null {
    if (typeof window === 'undefined') return null;
    return (window as any).__apiClient?.getToken?.() ?? localStorage.getItem('token') ?? null;
  }

  /**
   * Fetch JSON from the backend REST API with auth headers.
   */
  private async _fetchJson<T>(url: string, options?: RequestInit): Promise<T> {
    const headers: Record<string, string> = {
      ...(options?.headers as Record<string, string>),
    };
    const token = this._getToken();
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }
    const response = await apiClient.fetchResponseWithAuth(url, { ...options, headers });
    if (!response.ok) {
      throw await this._responseError(response, '[DirectGatewayClient] REST API error');
    }
    return response.json() as Promise<T>;
  }

  private async _responseError(response: Response, prefix: string): Promise<Error> {
    const body = (await response.text()).trim();
    const status = `${response.status}${response.statusText ? ` ${response.statusText}` : ''}`;
    const sessionExpired = response.status === 401 && isSessionExpiryInProgress()
      ? `${SESSION_EXPIRED_MESSAGE} `
      : '';
    let code: string | undefined;
    try { const parsed = JSON.parse(body); if (typeof parsed?.code === 'string') code = parsed.code; } catch { /* Non-JSON proxy errors retain their HTTP status. */ }
    return Object.assign(new Error(`${sessionExpired}${prefix}: ${status}${body ? `: ${body}` : ''}`), { status: response.status, code });
  }

  /** Authorization denials discard execution retry identities and observation cursors. */
  restrictChatAccess(error: unknown, sessionKey: string): void {
    const denial = chatAccessDenial(error);
    if (!denial) return;
    if (denial.all) this.chatForbidden = true;
    else if (sessionKey) this.deniedSessions.add(sessionKey);
    const messageId = (error as { messageId?: string }).messageId;
    const matches = (id: string, frame: Record<string, unknown>) => denial.all
      || (sessionKey ? frame.sessionKey === sessionKey : messageId ? id === messageId : !frame.sessionKey);
    this.rejectPendingSteers(denial.all ? undefined : sessionKey);
    for (const [id, pending] of this.pendingChatAcknowledgements) {
      if (matches(id, pending.frame)) {
        this.retiredMessages.add(id);
        this.rejectChatAcknowledgement(id, error instanceof Error ? error : Object.assign(new Error(denial.message), error));
      }
    }
    for (const [id, delivery] of this.unconfirmedChats) if (matches(id, delivery.frame)) {
      this.retiredMessages.add(id); this.unconfirmedChats.delete(id);
    }
    for (const [runId, key] of this.runSessions) if (denial.all || key === sessionKey) {
      this.retiredRuns.add(runId); this.runSessions.delete(runId);
    }
    for (const key of this.watchedSessions) if (denial.all || key === sessionKey) this.watchedSessions.delete(key);
    for (const key of this.streamSubscriptions.keys()) if (denial.all || key === sessionKey) this.streamSubscriptions.delete(key);
    for (const key of this.streamStates.keys()) if (denial.all || key.startsWith(`${sessionKey}:`)) this.streamStates.delete(key);
    if (denial.all) this.recoveringSessions.clear(); else this.recoveringSessions.delete(sessionKey);
  }

  resumeChatObservation(sessionKey: string): void {
    this.chatForbidden = false;
    if (sessionKey) {
      this.deniedSessions.delete(sessionKey);
      this.watchSession(sessionKey);
    }
  }

  sendChat(sessionKey: string | undefined, message: string, options?: { idempotencyKey?: string; attachments?: unknown[] }): Promise<void> {
    return this.queueChat(this.chatSendFrame(sessionKey, message, options));
  }

  private queueChat(frame: Record<string, unknown>): Promise<void> {
    if (this.closed || this.authFailed || this.chatForbidden || this.deniedSessions.has(String(frame.sessionKey ?? ''))) {
      return Promise.reject(new Error('聊天访问已结束，请重新核对权限和会话。'));
    }
    if (this.socketToken !== undefined && this.socketToken !== this._getToken()) {
      return Promise.reject(new Error('凭证已更新，请建立新连接；未自动重发。'));
    }
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('连接已中断，消息尚未发送。'));
    }
    const messageId = String(frame.messageId);
    const existing = this.pendingChatAcknowledgements.get(messageId);
    if (existing) return existing.promise;
    let resolve!: () => void;
    let reject!: (error: Error) => void;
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
    const delivery = this.unconfirmedChats.get(messageId)
      ?? (pending.transmitted ? { frame: pending.frame, accepted: false } : null);
    if (!delivery) {
      this.rejectChatAcknowledgement(messageId, new Error('消息尚未发送，请在连接恢复后重试。'));
      return;
    }
    const token = pending.credential;
    this.unconfirmedChats.set(messageId, delivery);
    this.rejectChatAcknowledgement(messageId, new ChatAcceptanceTimeoutError(
      messageId,
      () => this.closed || this.authFailed || token !== this._getToken() || this.chatForbidden || this.deniedSessions.has(String(delivery.frame.sessionKey ?? ''))
        || !delivery.accepted && this.unconfirmedChats.get(messageId) !== delivery
        ? Promise.reject(new Error('原消息的重试资格已失效，请核对会话；未重发。'))
        : delivery.accepted ? Promise.resolve() : this.queueChat(delivery.frame),
      () => delivery.frame.sessionKey as string | undefined,
    ));
  }

  cancelChat(runId: string, sessionKey: string): boolean {
    if (this.ws?.readyState === WebSocket.OPEN && this.authenticated) {
      this.ws.send(JSON.stringify({ type: 'chat.cancel', runId, sessionKey }));
      return true;
    }
    return false;
  }

  requestHistory(sessionKey: string): void {
    if (this.chatForbidden || this.deniedSessions.has(sessionKey)) return;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      console.warn('[DirectGatewayClient] cannot requestHistory: not connected');
      return;
    }
    this.ws.send(JSON.stringify({ type: 'chat.history', sessionKey }));
  }

  /** Subscribe to invoke() completion broadcasts for a session. */
  watchSession(sessionKey: string, opts?: { force?: boolean; skipIfAuthOkWatched?: boolean }): void {
    if (this.chatForbidden || this.deniedSessions.has(sessionKey)) return;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return;
    }
    // Avoid sending a duplicate chat.watch from refreshChat immediately after
    // auth_ok already re-watched this session on the same connection.
    if (opts?.skipIfAuthOkWatched && this.authOkWatchedSessions.has(sessionKey)) {
      this.authOkWatchedSessions.delete(sessionKey);
      return;
    }
    this.authOkWatchedSessions.delete(sessionKey);
    this.watchedSessions.add(sessionKey);
    if (!this.partsStream) { this.ws.send(JSON.stringify({ type: 'chat.watch', sessionKey })); return; }
    const subscriptionId = generateUUID();
    this.streamSubscriptions.set(sessionKey, subscriptionId);
    while (this.streamSubscriptions.size > 8) {
      const oldest = this.streamSubscriptions.keys().next().value!;
      this.streamSubscriptions.delete(oldest);
      this.authOkWatchedSessions.delete(oldest);
      this.watchedSessions.delete(oldest);
      this.ws.send(JSON.stringify({ type: 'chat.unwatch', sessionKey: oldest }));
      for (const key of this.streamStates.keys()) if (key.startsWith(`${oldest}:`)) this.streamStates.delete(key);
    }
    // Use the latest tracked stream state for this session; if it is marked
    // recovering, omit cursor so the server returns a fresh authoritative snapshot.
    let latestState: Omit<DisplayStreamState, 'projection'> | undefined;
    for (const [key, state] of this.streamStates) {
      if (key.startsWith(`${sessionKey}:`)) latestState = state;
    }
    const cursor: DisplayCursor | undefined = latestState && !latestState.recovering ? latestState.cursor : undefined;
    for (const [key, state] of this.streamStates) if (key.startsWith(`${sessionKey}:`)) this.streamStates.set(key, { ...state, subscriptionId });
    this.ws.send(JSON.stringify({ type: 'chat.watch', sessionKey, subscriptionId, ...(cursor ? { cursor } : {}) }));
  }

  isConnected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN && this.authenticated;
  }

  isAwaitingAccessRefresh(): boolean {
    return this.awaitingAccessRefresh && !this.closed && !this.authFailed;
  }

  /**
   * User-initiated recovery when attempting to send a chat message after access expiry.
   * Refreshes the token once (deduplicated) and waits for the new WS auth_ok.
   */
  async ensureConnectedAfterAccessExpiry(): Promise<boolean> {
    if (this.isConnected()) return true;
    if (this.closed || this.authFailed || !this.awaitingAccessRefresh) return false;
    this.reconnectAfterTokenRefresh();
    if (!this.awaitingAccessRefresh) {
      return this.waitForConnected();
    }
    this.onStateChange('credentials_changed');
    return this.refreshAndReconnect(this.socketToken);
  }

  /** Manual reconnect — resets retry counter. Used after exhausted or access_expired state. */
  reconnect(): void {
    if (this.ws) return;
    if (this.awaitingAccessRefresh) {
      this.reconnectAfterTokenRefresh();
      if (!this.awaitingAccessRefresh) return;
      this.onStateChange('credentials_changed');
      void this.refreshAndReconnect(this.socketToken);
      return;
    }
    this.closed = false;
    this.reconnectAttempts = 0;
    this.clearReconnectTimer();
    this.connect();
  }

  private dispatchEvent(data: unknown): void {
    if (!data || typeof data !== 'object') {
      return;
    }
    const msg = data as Record<string, unknown>;
    const type = msg.type;
    if (type === 'steer.result') {
      const requestId = typeof msg.requestId === 'string' ? msg.requestId : '';
      const pending = this.pendingSteers.get(requestId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingSteers.delete(requestId);
        pending.resolve(msg);
      }
      return;
    }

    if (typeof type === 'string' && type.startsWith('investigation.')) {
      const id = typeof msg.investigationId === 'string' ? msg.investigationId
        : (msg.event as { investigationId?: string } | undefined)?.investigationId;
      if (id) for (const listener of [...this.investigationObservers.get(id) ?? []]) listener(msg);
      else if (type === 'investigation.error') this.notifyInvestigationObservers(msg);
      return;
    }

    // Handle auth_ok to flush pending messages (CR-04 race condition fix)
    if (type === 'auth_ok') {
      if (this.authenticated) return;
      this.partsStream = Array.isArray(msg.capabilities) && msg.capabilities.includes(PARTS_STREAM_CAPABILITY);
      this.authenticated = true;
      this.authenticatedAt = Date.now();
      this.consecutiveAutoRefreshes = 0;
      this.lastCloseDetails = null;
      this.authOkWatchedSessions.clear();
      const subscribedSessions = Array.from(this.streamSubscriptions.keys());
      for (const sessionKey of this.partsStream ? subscribedSessions : this.watchedSessions) {
        if (sessionKey && this.watchedSessions.has(sessionKey)) {
          this.watchSession(sessionKey, { force: true });
          this.authOkWatchedSessions.add(sessionKey);
        }
      }
      this.onStateChange('connected');
      this.resolveConnectWaiters(true);
      for (const id of this.investigationObservers.keys()) this.refreshInvestigation(id);
      this.resumePendingChatAcknowledgements();
      return;
    }

    const accessDenial = (type === 'error' || type === 'protocol.error') && chatAccessDenial(msg);
    if (accessDenial) {
      const messageId = typeof msg.messageId === 'string' ? msg.messageId : '';
      const runId = typeof msg.runId === 'string' ? msg.runId : '';
      const pending = this.pendingChatAcknowledgements.get(messageId) ?? this.unconfirmedChats.get(messageId);
      const sessionKey = (typeof msg.sessionKey === 'string' ? msg.sessionKey.trim() : '')
        || String(pending?.frame.sessionKey ?? '')
        || this.runSessions.get(runId) || '';
      if (!accessDenial.all && !sessionKey && !messageId && !runId) return;
      const denial = { ...msg, sessionKey };
      // Only known request/run identities can scope a session denial. The UI may
      // also know the message/run, but must not default an unlocated denial to B.
      if (accessDenial.all || sessionKey || pending) this.restrictChatAccess(denial, sessionKey);
      this.onEvent(denial as AdapterChatEvent);
      return;
    }
    const eventSession = typeof msg.sessionKey === 'string' ? msg.sessionKey : (msg.run as { sessionId?: string } | undefined)?.sessionId;
    if (this.chatForbidden || eventSession && this.deniedSessions.has(eventSession)) return;
    const eventRun = typeof msg.runId === 'string' ? msg.runId
      : (msg.run as { id?: string } | undefined)?.id ?? (msg.stream as { runId?: string } | undefined)?.runId;
    if (typeof msg.messageId === 'string' && this.retiredMessages.has(msg.messageId)
      || eventRun && this.retiredRuns.has(eventRun)) return;
    if (eventRun && eventSession) this.runSessions.set(eventRun, eventSession);

    if (type === 'stream.snapshot' || type === 'stream.delta') {
      const event = readDisplayStreamEvent(data);
      if (!event || !this.partsStream || event.stream.subscriptionId !== this.streamSubscriptions.get(event.sessionKey)) return;
      // A cold snapshot is a history reference, not an execution watermark.
      // Admission may repeat it with a fresh epoch before the first run starts.
      if (event.type === 'stream.snapshot' && event.recovery?.cold && event.stream.runId === 'cold') {
        this.recoveringSessions.delete(event.sessionKey);
        this.onEvent(event);
        return;
      }
      const key = `${event.sessionKey}:${event.stream.runId}`;
      const prior = this.streamStates.get(key) ?? { subscriptionId: event.stream.subscriptionId, recovering: true };
      const result = inspectDisplayWatermark(prior, event);
      this.streamStates.set(key, result === 'applied' ? { subscriptionId: prior.subscriptionId, recovering: false, cursor: { streamEpoch: event.stream.streamEpoch, runId: event.stream.runId, turnId: event.stream.turnId, toSeq: event.stream.toSeq } } : result === 'recover' ? { ...prior, recovering: true } : prior);
      // Explicit hard bound for a page watching multiple sessions/runs.
      while (this.streamStates.size > 64) this.streamStates.delete(this.streamStates.keys().next().value!);
      if (result === 'recover') {
        if (!this.recoveringSessions.has(event.sessionKey)) {
          this.recoveringSessions.add(event.sessionKey);
          this.watchSession(event.sessionKey, { force: true });
        }
        return;
      }
      if (result === 'applied') {
        this.recoveringSessions.delete(event.sessionKey);
        this.onEvent(event);
      }
      return;
    }

    if (type === 'session.created' || type === 'run.started' || type === 'run.snapshot') {
      const snapshot = type === 'run.snapshot' ? (msg as AdapterRunSnapshotEvent).run : undefined;
      const messageId = typeof msg.messageId === 'string' ? msg.messageId : snapshot?.messageId ?? '';
      const sessionKey = typeof msg.sessionKey === 'string' ? msg.sessionKey : snapshot?.sessionId ?? '';
      const pending = messageId
        ? this.pendingChatAcknowledgements.get(messageId) ?? this.unconfirmedChats.get(messageId)
        : undefined;
      if (pending && sessionKey) {
        this.watchedSessions.add(sessionKey);
        pending.frame.sessionKey = sessionKey;
        // A watch issued after this send owns the newer recovery subscription.
        // Only bind the send subscription when admission allocates an unwatched session.
        if (!this.streamSubscriptions.has(sessionKey) && typeof pending.frame.subscriptionId === 'string') {
          this.streamSubscriptions.set(sessionKey, pending.frame.subscriptionId);
        }
      }
      if (messageId && type !== 'session.created') this.resolveChatAcknowledgement(messageId);
    }

    if (type === 'run.snapshot') {
      this.onEvent(data as AdapterRunSnapshotEvent);
      return;
    }

    if (type === 'protocol.error' || type === 'error') {
      const message = type === 'protocol.error' ? String(msg.code ?? 'protocol error') : String(msg.error ?? 'chat error');
      if (msg.messageId || msg.sessionKey) {
        for (const [id, pending] of this.pendingChatAcknowledgements) {
          if (msg.messageId ? id === msg.messageId : pending.frame.sessionKey === msg.sessionKey) {
            this.rejectChatAcknowledgement(id, Object.assign(new Error(message), { code: msg.code }));
          }
        }
      } else this.rejectPendingChatAcknowledgements(new Error(message));
    }

    if (this.partsStream && msg.projection) return;

    // Forward known AdapterChatEvent shapes
    switch (type) {
      case 'session.created':
      case 'run.started':
      case 'run.snapshot':
      case 'protocol.error':
      case 'text_delta':
      case 'thinking_delta':
      case 'message_parts':
      case 'thinking_end':
      case 'tool_state':
      case 'tool_start':
      case 'tool_result':
      case 'tool_error':
      case 'tool_progress':
      case 'complete':
      case 'cancelled':
      case 'error':
        this.onEvent(data as AdapterChatEvent);
        break;
      default:
        // Unknown type — drop silently
        break;
    }
  }

  /** Independent observation channel; never sends chat.send or owns a Run. */
  observeInvestigation(id: string, listener: (event: Record<string, unknown>) => void): () => void {
    let listeners = this.investigationObservers.get(id);
    if (!listeners) {
      if (this.investigationObservers.size >= 8) throw new Error('INVESTIGATION_WATCH_LIMIT');
      listeners = new Set(); this.investigationObservers.set(id, listeners);
    }
    listeners.add(listener); this.refreshInvestigation(id);
    return () => {
      listeners!.delete(listener);
      if (listeners!.size || this.investigationObservers.get(id) !== listeners) return;
      this.investigationObservers.delete(id);
      if (this.authenticated && this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'investigation.unwatch', id }));
    };
  }
  refreshInvestigation(id: string): void {
    if (this.investigationObservers.has(id) && this.authenticated && this.ws?.readyState === WebSocket.OPEN)
      this.ws.send(JSON.stringify({ type: 'investigation.watch', id }));
  }
  private notifyInvestigationObservers(event: Record<string, unknown>): void {
    for (const listeners of [...this.investigationObservers.values()]) for (const listener of [...listeners]) listener(event);
  }

  private chatSendFrame(sessionKey: string | undefined, message: string, options?: { idempotencyKey?: string; attachments?: unknown[] }): Record<string, unknown> {
    const subscriptionId = this.streamSubscriptions.get(sessionKey ?? '') ?? generateUUID();
    if (sessionKey) this.streamSubscriptions.set(sessionKey, subscriptionId);
    return {
      subscriptionId,
      type: 'chat.send',
      protocolVersion: 2,
      // Let the controller correlate admission even when no session exists yet.
      messageId: options?.idempotencyKey || generateUUID(),
      idempotencyKey: options?.idempotencyKey || generateUUID(),
      ...(sessionKey ? { sessionKey } : {}),
      ...(options?.attachments ? { attachments: options.attachments } : {}),
      message,
    };
  }

  private transmitChat(messageId: string, pending: PendingChatAcknowledgement): void {
    if (pending.transmitted) return;
    if (pending.credential !== this._getToken()) {
      this.rejectChatAcknowledgement(messageId, new Error('凭证已更新，请核对原消息状态；未自动重发。'));
      return;
    }
    // Check wall time as well: background tabs may delay timer callbacks.
    if (Date.now() >= pending.deadline) {
      this.expireChat(messageId);
      return;
    }
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.authenticated) return;
    try {
      if (this.partsStream) pending.frame.subscriptionId = this.streamSubscriptions.get(String(pending.frame.sessionKey ?? '')) ?? pending.frame.subscriptionId;
      this.ws.send(JSON.stringify(pending.frame));
      pending.transmitted = true;
    } catch (error) {
      this.rejectChatAcknowledgement(messageId, error instanceof Error ? error : new Error(String(error)));
    }
  }

  private resolveChatAcknowledgement(messageId: string): void {
    const delivery = this.unconfirmedChats.get(messageId);
    if (delivery) {
      delivery.accepted = true;
      this.unconfirmedChats.delete(messageId);
    }
    const pending = this.pendingChatAcknowledgements.get(messageId);
    if (!pending) return;
    if (pending.timer !== null) clearTimeout(pending.timer);
    clearTimeout(pending.deadlineTimer);
    this.pendingChatAcknowledgements.delete(messageId);
    pending.resolve();
  }

  private rejectChatAcknowledgement(messageId: string, error: Error): void {
    const pending = this.pendingChatAcknowledgements.get(messageId);
    if (!pending) return;
    if (pending.timer !== null) clearTimeout(pending.timer);
    clearTimeout(pending.deadlineTimer);
    this.pendingChatAcknowledgements.delete(messageId);
    pending.reject(error);
  }

  private rejectPendingChatAcknowledgements(error: Error): void {
    this.rejectPendingSteers();
    const pending = [...this.pendingChatAcknowledgements.values()];
    this.pendingChatAcknowledgements.clear();
    for (const acknowledgement of pending) {
      if (acknowledgement.timer !== null) clearTimeout(acknowledgement.timer);
      clearTimeout(acknowledgement.deadlineTimer);
      acknowledgement.reject(error);
    }
  }

  private pausePendingChatAcknowledgements(): void {
    this.rejectPendingSteers();
    for (const id of this.pendingChatAcknowledgements.keys()) this.expireChat(id);
  }

  private resumePendingChatAcknowledgements(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.authenticated) return;
    for (const [messageId, acknowledgement] of this.pendingChatAcknowledgements) {
      this.transmitChat(messageId, acknowledgement);
    }
  }

  private pendingChatDetails(): Array<{ messageId: string; idempotencyKey: string }> {
    const frames = [
      ...[...this.pendingChatAcknowledgements.values()].map((item) => item.frame),
    ];
    return frames.map((frame) => ({
      messageId: String(frame.messageId ?? ''),
      idempotencyKey: String(frame.idempotencyKey ?? ''),
    }));
  }

  private scheduleReconnect(): void {
    if (this.closed) {
      return;
    }
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      const suffix = this.lastCloseDetails
        ? ` (close code ${this.lastCloseDetails.code}${this.lastCloseDetails.reason ? `: ${this.lastCloseDetails.reason}` : ''})`
        : '';
      this.rejectPendingChatAcknowledgements(new Error(`[DirectGatewayClient] WebSocket reconnect attempts exhausted${suffix}`));
      this.onStateChange('exhausted');
      return;
    }
    const delay = Math.min(
      INITIAL_RECONNECT_DELAY_MS * Math.pow(2, this.reconnectAttempts),
      MAX_RECONNECT_DELAY_MS,
    ) * (0.5 + Math.random() * 0.5); // 50-100% jitter to avoid thundering herd (WR-06)
    this.reconnectAttempts++;
    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }


}

// ─── initChatClient — initialization orchestration ───────────────────────
// Moved from the deleted app-gateway.ts (Phase 112 cleanup).
// Maps DirectAdapter ChatEvent types to frontend ChatEventPayload and
// wires a DirectGatewayClient to the app host component.

import {
  ACCESS_TOKEN_REFRESHED_EVENT,
  apiClient,
  isSessionExpiryInProgress,
  notifySessionExpired,
} from "../../api/index.ts";
import {
  CHAT_SESSIONS_ACTIVE_MINUTES,
  clearPendingQueueItemsForRun,
  flushChatQueueForEvent,
} from "./app-chat.ts";
import {
  refreshActiveTab,
  setLastActiveSessionKey,
} from "./app-settings.ts";
import { handleToolStreamEvent, resetToolStream } from "./app-tool-stream.ts";
import { shouldReloadHistoryForFinalEvent } from "./chat-event-reload.ts";
import { loadAgents, type AgentsState } from "./controllers/agents.ts";
import {
  loadChatHistory,
  clearDeniedChatAccess,
  confirmChatSend,
  handleChatEvent,
  type ChatEventPayload,
  type ChatState,
} from "./controllers/chat.ts";
import { loadSessions, type SessionsState } from "./controllers/sessions.ts";

/**
 * Map AdapterChatEvent (from DirectAdapter WS) to frontend ChatEventPayload.
 */
function mapAdapterChatEventToPayload(
  event: AdapterChatEvent,
  runId: string | null,
  sessionKey: string,
): ChatEventPayload | null {
  switch (event.type) {
    case 'text_delta':
      return {
        runId: runId ?? '',
        sessionKey,
        state: 'delta',
        message: { content: [{ type: 'text', text: event.partText ?? event.delta }] },
      };
    case 'complete': {
      const thinking = (event as any).thinkingContent as string | undefined;
      const content: Array<{ type: string; [key: string]: unknown }> = [];
      if (thinking) {
        content.push({ type: 'thinking', thinking });
      }
      content.push({ type: 'text', text: (event as any).finalContent || '' });
      return {
        runId: runId ?? '',
        sessionKey,
        state: 'final',
        message: { role: 'assistant', content },
      };
    }
    case 'cancelled':
      return {
        runId: event.runId ?? runId ?? '',
        sessionKey: event.sessionKey ?? sessionKey,
        state: 'aborted',
        ...(event.finalContent !== undefined ? { message: { role: 'assistant', content: [{ type: 'text', text: event.finalContent }] } } : {}),
      };
    case 'protocol.error':
      return {
        runId: runId ?? '',
        sessionKey,
        state: 'error',
        errorMessage: event.code,
      };
    case 'error':
      return {
        runId: runId ?? '',
        sessionKey,
        state: 'error',
        errorMessage: event.error,
      };
    default:
      return null;
  }
}

function isTerminalChatState(
  state: ChatEventPayload["state"] | ReturnType<typeof handleChatEvent> | null | undefined,
): state is "final" | "aborted" | "error" {
  return state === "final" || state === "aborted" || state === "error";
}

function isEventForDifferentActiveRun(
  payload: ChatEventPayload | undefined,
  activeRunId: string | null,
): boolean {
  return Boolean(activeRunId && payload && payload.runId !== activeRunId);
}

type PendingDirectStreamUpdate = {
  projectionRunId?: string;
  thinkingText?: string;
  thinkingComplete?: boolean;
  textPayload?: ChatEventPayload;
  timer: ReturnType<typeof setTimeout> | null;
  rafId: number | null;
};

const pendingDirectStreamUpdates = new WeakMap<object, PendingDirectStreamUpdate>();

function pendingStreamUpdateFor(host: Record<string, unknown>): PendingDirectStreamUpdate {
  const key = host as object;
  let pending = pendingDirectStreamUpdates.get(key);
  if (!pending) {
    pending = { timer: null, rafId: null };
    pendingDirectStreamUpdates.set(key, pending);
  }
  return pending;
}

function flushDirectStreamUpdates(host: Record<string, unknown>): void {
  const key = host as object;
  const pending = pendingDirectStreamUpdates.get(key);
  if (!pending) return;
  if (pending.timer !== null) {
    clearTimeout(pending.timer);
    pending.timer = null;
  }
  if (pending.rafId !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(pending.rafId);
    pending.rafId = null;
  }
  if (!isCurrentChatSession(host) || host.chatAccessDenied) {
    pendingDirectStreamUpdates.delete(key);
    return;
  }
  if (pending.projectionRunId) renderChatProjection(host, pending.projectionRunId);
  pending.projectionRunId = undefined;
  if (pending.thinkingText !== undefined) {
    host.chatThinkingText = pending.thinkingText;
  }
  if (pending.thinkingComplete !== undefined) {
    host.chatThinkingComplete = pending.thinkingComplete;
  }
  const payload = pending.textPayload;
  pending.thinkingText = undefined;
  pending.thinkingComplete = undefined;
  pending.textPayload = undefined;
  if (payload) {
    handleChatGatewayEvent(host, payload);
  }
  if (pending.timer === null && pending.rafId === null && !pending.thinkingText && !pending.thinkingComplete && !pending.textPayload) {
    pendingDirectStreamUpdates.delete(key);
  }
}

function scheduleDirectStreamFlush(host: Record<string, unknown>): void {
  const pending = pendingStreamUpdateFor(host);
  if (pending.timer !== null || pending.rafId !== null) return;
  const hidden = typeof document !== 'undefined' && document.hidden;
  if (!hidden && typeof requestAnimationFrame === 'function') {
    pending.rafId = requestAnimationFrame(() => flushDirectStreamUpdates(host));
    // Safety fallback if rAF is throttled/stubbed in headless or background tabs.
    pending.timer = setTimeout(() => flushDirectStreamUpdates(host), 32);
    return;
  }
  pending.timer = setTimeout(() => flushDirectStreamUpdates(host), 16);
}

function handleTerminalChatEvent(
  host: Record<string, unknown>,
  payload: ChatEventPayload | undefined,
  state: ReturnType<typeof handleChatEvent>,
  activeRunIdBeforeEvent: string | null,
): boolean {
  if (state !== "final" && state !== "error" && state !== "aborted") {
    return false;
  }
  if (isEventForDifferentActiveRun(payload, activeRunIdBeforeEvent)) {
    return false;
  }
  host.chatSending = false;
  const toolHost = host as unknown as Parameters<typeof resetToolStream>[0];
  const hadToolEvents = (toolHost as any).toolStreamOrder?.length > 0;
  const flushQueue = () =>
    void flushChatQueueForEvent(host as unknown as Parameters<typeof flushChatQueueForEvent>[0]);
  clearPendingQueueItemsForRun(
    host as unknown as Parameters<typeof clearPendingQueueItemsForRun>[0],
    payload?.runId,
  );
  const runId = payload?.runId;
  if (runId && (host.refreshSessionsAfterChat as Set<string>)?.has(runId)) {
    (host.refreshSessionsAfterChat as Set<string>).delete(runId);
    if (state === "final") {
      void loadSessions(host as unknown as SessionsState, {
        activeMinutes: CHAT_SESSIONS_ACTIVE_MINUTES,
      });
    }
  }
  if (hadToolEvents && state === "final") {
    const completedRunId = runId ?? null;
    void loadChatHistory(host as unknown as ChatState).finally(() => {
      if (completedRunId && host.chatRunId && host.chatRunId !== completedRunId) {
        return;
      }
      resetToolStream(toolHost);
      flushQueue();
    });
    return true;
  }
  resetToolStream(toolHost);
  flushQueue();
  return false;
}

function handleChatGatewayEvent(host: Record<string, unknown>, payload: ChatEventPayload | undefined) {
  if (payload?.sessionKey && isVisibleChatSession(host)) {
    setLastActiveSessionKey(
      host as unknown as Parameters<typeof setLastActiveSessionKey>[0],
      payload.sessionKey,
    );
  }
  const activeRunIdBeforeEvent = host.chatRunId as string | null;
  const state = handleChatEvent(host as unknown as ChatState, payload);
  const terminalEventIsForDifferentActiveRun = isEventForDifferentActiveRun(
    payload,
    activeRunIdBeforeEvent,
  );
  const historyReloaded = handleTerminalChatEvent(host, payload, state, activeRunIdBeforeEvent);
  const finalEventNeedsHistoryReload =
    state === "final" && shouldReloadHistoryForFinalEvent(payload);
  if (finalEventNeedsHistoryReload && !historyReloaded && !terminalEventIsForDifferentActiveRun) {
    void loadChatHistory(host as unknown as ChatState);
    return;
  }
}

const directStreamOrder = new WeakMap<object, { runId: string; attempt: number; sequence: number; terminal: boolean }>();

export function handleDirectAdapterEvent(host: Record<string, unknown>, event: AdapterChatEvent): void {
  const denial = (event.type === 'error' || event.type === 'protocol.error') && chatAccessDenial(event);
  if (denial) {
    const receiver = denial.all ? host : chatSessionForEvent(host, event, true);
    if (receiver) {
      for (const scope of denial.all ? chatSessionHosts(host) : [receiver]) {
        const pending = pendingDirectStreamUpdates.get(scope);
        if (pending?.timer != null) clearTimeout(pending.timer);
        if (pending?.rafId != null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(pending.rafId);
        pendingDirectStreamUpdates.delete(scope);
        directStreamOrder.delete(scope);
      }
      clearDeniedChatAccess(receiver as unknown as ChatState, event);
    }
    return;
  }
  const receiver = chatSessionForEvent(host, event.type === 'run.snapshot'
    ? { ...event, sessionKey: event.run.sessionId, messageId: event.messageId ?? event.run.messageId }
    : event);
  if (!receiver) return;
  host = receiver;
  if (!isCurrentChatSession(host) || host.chatAccessDenied) return;
  const runId = host.chatRunId as string | null;
  const sessionKey = host.sessionKey as string;
  if (event.type === 'run.started' || event.type === 'run.snapshot') {
    const eventRunId = event.type === 'run.started' ? event.runId : event.run.id;
    const messageId = event.messageId ?? (event.type === 'run.snapshot' ? event.run.messageId : undefined);
    if (!confirmChatSend(host as unknown as ChatState, messageId)) return;
    if (runId && eventRunId !== runId && messageId !== runId) return;
  }
  if (event.sessionKey && event.sessionKey !== sessionKey && !['session.created', 'run.started', 'run.snapshot'].includes(event.type)) return;
  if (event.type === 'stream.snapshot' || event.type === 'stream.delta') {
    const streamEvent = readDisplayStreamEvent(event);
    if (!streamEvent || streamEvent.sessionKey !== sessionKey) return;
    if (streamEvent.recovery?.cold) {
      // Apply recovery notice while host.chatRunId still identifies the run
      // (preserving #711 same-run severity), then clear the stale non-terminal
      // live display stream so loadChatHistory hydrates durable history instead
      // of filtering out the completed assistant message.
      applyChatRecoveryNotice(host as unknown as Parameters<typeof applyChatRecoveryNotice>[0], streamEvent);
      flushDirectStreamUpdates(host);
      clearChatDisplayStream(host, typeof host.chatRunId === 'string' ? host.chatRunId : undefined);
      host.chatSending = false;
      host.chatCancelRequested = false;
      host.chatStream = null;
      host.chatStreamStartedAt = null;
      host.chatMessageProjection = null;
      host.chatRuntimePhase = null;
      void loadChatHistory(host as unknown as ChatState);
      return;
    }
    const id = streamEvent.stream.runId;
    if (host.chatRunId && host.chatRunId !== id) return;
    if (!acceptChatDisplayStream(host, streamEvent)) return;
    const state = getChatProjection(host, id)!;
    // Keep ownership until the terminal handler reconciles the active run.
    if (host.chatRunId !== id) clearChatRecoveryNotice(host as unknown as Parameters<typeof clearChatRecoveryNotice>[0]);
    host.chatRunId = id;
    host.chatStreamRecovery = streamEvent.recovery;
    host.chatRuntimePhase = state.phase;
    applyChatRecoveryNotice(host as unknown as Parameters<typeof applyChatRecoveryNotice>[0], streamEvent);
    const barrier = streamEvent.type === 'stream.snapshot' || state.terminal
      || streamEvent.projection?.operations.some(op => op.type !== 'part.append');
    if (barrier) { flushDirectStreamUpdates(host); renderChatProjection(host, id); }
    else { pendingStreamUpdateFor(host).projectionRunId = id; scheduleDirectStreamFlush(host); }
    if (state.terminal) {
      host.chatCancelRequested = false;
      const type = state.terminal === 'completed' ? 'complete' : state.terminal === 'cancelled' ? 'cancelled' : 'error';
      const finalContent = state.parts.map(p => p.part.type === 'text' ? p.part.text : '').join('');
      const payload = mapAdapterChatEventToPayload({ type, runId: id, sessionKey, finalContent, error: state.error ?? state.terminal } as AdapterChatEvent, id, sessionKey);
      if (payload) {
        handleChatGatewayEvent(host, payload);
        host.chatMessageProjection = state;
        if (type === 'error') {
          // Error handling clears transient controls; acknowledged tool facts
          // remain visible until authorized history replaces this projection.
          renderChatProjection(host, id);
          void loadChatHistory(host as unknown as ChatState);
        }
        if (type === 'cancelled') void loadChatHistory(host as unknown as ChatState);
      }
    }
    return;
  }
  if (event.projection) {
    if (event.runId && event.runId !== event.projection.runId) return;
    if (!acceptChatProjection(host, event.projection)) return;
    const barrier = !['text_delta', 'thinking_delta'].includes(event.type)
      || event.projection.operations.some(op => op.type === 'stream.reset' || op.type === 'stream.snapshot');
    if (barrier) { flushDirectStreamUpdates(host); renderChatProjection(host, event.projection.runId); }
    else { pendingStreamUpdateFor(host).projectionRunId = event.projection.runId; scheduleDirectStreamFlush(host); }
    if (['complete', 'cancelled', 'error'].includes(event.type)) {
      host.chatCancelRequested = false;
      directStreamOrder.set(host, { runId: event.projection.runId, attempt: event.projection.attempt, sequence: event.projection.sequence, terminal: true });
      const payload = mapAdapterChatEventToPayload(event, runId, sessionKey);
      if (payload) {
        if (event.messageParts) payload.message = { id: event.messageParts.id, role: 'assistant', runId: event.projection.runId,
          content: event.messageParts.legacy.content, messageParts: event.messageParts };
        handleChatGatewayEvent(host, payload);
      }
    }
    return;
  }
  if (event.type === 'message_parts') return;
  const normalizedTool = event.type.startsWith('tool_') ? normalizeToolEvent(event) : null;
  if (event.type.startsWith('tool_') && !normalizedTool) return;
  if (event.type === 'text_delta' && (typeof event.delta !== 'string'
    || (event.partId !== undefined || event.partText !== undefined) && (typeof event.partId !== 'string' || !event.partId || typeof event.partText !== 'string'))) return;
  const priorRun = directStreamOrder.get(host);
  if (event.type !== 'run.started' && priorRun?.terminal && (!event.runId || priorRun.runId === event.runId)) return;
  if (event.type === 'run.started') directStreamOrder.delete(host);
  if (event.sequence !== undefined && event.attempt !== undefined) {
    const eventRun = event.runId ?? runId ?? '';
    if (runId && event.runId && event.runId !== runId) return;
    const prior = directStreamOrder.get(host);
    if (prior?.runId === eventRun && (prior.terminal || event.attempt < prior.attempt
      || (event.attempt === prior.attempt && event.sequence <= prior.sequence))) return;
    directStreamOrder.set(host, { runId: eventRun, attempt: event.attempt, sequence: event.sequence,
      terminal: ['complete', 'cancelled', 'error'].includes(event.type) });
  }

  if (['complete', 'cancelled', 'error'].includes(event.type)) {
    const prior = directStreamOrder.get(host);
    directStreamOrder.set(host, { runId: event.runId ?? runId ?? '', attempt: event.attempt ?? prior?.attempt ?? 0, sequence: event.sequence ?? prior?.sequence ?? 0, terminal: true });
  }

  switch (event.type) {
    case 'run.started':
      if (host.chatRunId !== event.runId) clearChatRecoveryNotice(host as unknown as Parameters<typeof clearChatRecoveryNotice>[0]);
      host.chatRunId = event.runId;
      host.chatRuntimePhase = 'preparing';
      host.chatCancelRequested = false;
      applyDirectSessionKey(host, event.sessionKey);
      break;
    case 'run.snapshot':
      applyDirectSessionKey(host, event.run.sessionId);
      if (host.chatRunId !== event.run.id) clearChatRecoveryNotice(host as unknown as Parameters<typeof clearChatRecoveryNotice>[0]);
      host.chatRunId = event.run.state === 'running' ? event.run.id : null;
      if (event.run.state !== 'running') {
        host.chatSending = false;
        host.chatCancelRequested = false;
        host.chatStream = null;
        host.chatStreamStartedAt = null;
        host.chatRuntimePhase = null;
        void loadChatHistory(host as unknown as ChatState);
      }
      break;
    case 'session.created': {
      if (!confirmChatSend(host as unknown as ChatState, event.messageId, false)) break;
      const nextSessionKey = applyDirectSessionKey(host, event.sessionKey);
      if (!nextSessionKey) break;
      void loadSessions(host as unknown as SessionsState, {
        activeMinutes: CHAT_SESSIONS_ACTIVE_MINUTES,
      });
      break;
    }
    case 'thinking_delta':
      // Accumulate thinking text
      {
        const pending = pendingStreamUpdateFor(host);
        pending.thinkingText = (pending.thinkingText ?? (host.chatThinkingText as string) ?? '') + event.delta;
        pending.thinkingComplete = false;
        scheduleDirectStreamFlush(host);
      }
      break;
    case 'thinking_end':
      flushDirectStreamUpdates(host);
      host.chatThinkingComplete = true;
      break;
    case 'text_delta': {
      if (event.partId !== undefined && host.chatStreamPartId !== event.partId) {
        flushDirectStreamUpdates(host);
        host.chatStreamPartId = event.partId;
      }
      if (event.reset) {
        flushDirectStreamUpdates(host);
        host.chatStreamSegments = [];
        host.chatThinkingText = event.thinkingContent ?? '';
        host.chatThinkingComplete = false;
      }
      const payload = mapAdapterChatEventToPayload(event, runId, sessionKey);
      if (payload) {
        pendingStreamUpdateFor(host).textPayload = payload;
        scheduleDirectStreamFlush(host);
      }
      break;
    }
    case 'complete':
    case 'cancelled':
    case 'protocol.error':
    case 'error': {
      flushDirectStreamUpdates(host);
      host.chatCancelRequested = false;
      const payload = mapAdapterChatEventToPayload(event, runId, sessionKey);
      if (payload) {
        handleChatGatewayEvent(host, payload);
      }
      break;
    }
    case 'tool_state':
    case 'tool_start':
    case 'tool_result':
    case 'tool_error':
    case 'tool_progress': {
      flushDirectStreamUpdates(host);
      if (normalizedTool) handleToolStreamEvent(host as unknown as Parameters<typeof handleToolStreamEvent>[0], normalizedTool, event.runId ?? runId ?? '', sessionKey);
      break;
    }
  }
}

function applyDirectSessionKey(host: Record<string, unknown>, rawSessionKey: string): string {
  const sessionKey = rawSessionKey.trim();
  if (!sessionKey) return '';
  host.sessionKey = sessionKey;
  if (!isVisibleChatSession(host)) return sessionKey;
  const settings = host.settings as Record<string, unknown> | undefined;
  const applySettings = host.applySettings as ((next: Record<string, unknown>) => void) | undefined;
  if (settings && applySettings) {
    applySettings.call(host, { ...settings, sessionKey, lastActiveSessionKey: sessionKey });
  }
  if (typeof window !== 'undefined') {
    const url = new URL(window.location.href);
    url.searchParams.set('session', sessionKey);
    window.history.replaceState({}, '', url);
  }
  return sessionKey;
}

/**
 * Initialize DirectGatewayClient and wire it to the app host.
 * Replaces the old connectGateway (which used GatewayBrowserClient).
 */
export function initChatClient(host: Record<string, unknown>): void {
  const hasJwt = !!(typeof window !== 'undefined' && localStorage.getItem('token'));
  if (!hasJwt) {
    host.connected = false;
    return;
  }

  const existingClient = host.client as DirectGatewayClient | null;
  if (existingClient) {
    existingClient.disconnect();
  }

  const directClient = new DirectGatewayClient({
    url: defaultAdapterUrl(),
    onEvent: (event) => {
      if (host.client !== directClient) return;
      handleDirectAdapterEvent(host, event);
    },
    onStateChange: (state) => {
      if (host.client !== directClient) return;
      if (host.connected && ['disconnected', 'network_interrupted', 'service_restarting', 'service_unavailable', 'rate_limited'].includes(state)) {
        for (const scope of chatSessionHosts(host)) {
          markChatRecoveryInterruption(scope as unknown as Parameters<typeof markChatRecoveryInterruption>[0]);
        }
      }
      if (state === 'connected') {
        host.connected = true;
        host.connectionError = null;
        if (!host.permissionsError && !readCachedPermissions()) {
          void loadPermissions(host);
        }
        const loadState = async () => {
          // Each loader owns its error state and resolves after handled failures.
          await loadAgents(host as unknown as AgentsState);
          if (host.client !== directClient) return;
          await loadSessions(host as unknown as SessionsState, {
            activeMinutes: CHAT_SESSIONS_ACTIVE_MINUTES,
          });
          if (host.client !== directClient) return;
          refreshActiveTab(host as unknown as Parameters<typeof refreshActiveTab>[0]);
        };
        loadState();
      } else if (state === 'connecting') {
        host.connected = false;
        if (host.connectionError === RECONNECT_FAILED_MESSAGE) host.connectionError = CONNECTION_INTERRUPTED_MESSAGE;
      } else if (state === 'auth_failed') {
        clearExpiredChatState(host);
        notifySessionExpired();
        host.lastError = SESSION_EXPIRED_MESSAGE;
      } else if (state === 'access_expired') {
        clearExpiredChatState(host, { preserveDraft: true });
        host.connectionError = ACCESS_EXPIRED_MESSAGE;
      } else if (state === 'credentials_changed') {
        clearExpiredChatState(host, { preserveDraft: true });
        host.connectionError = CREDENTIALS_CHANGED_MESSAGE;
      } else if (state === 'rate_limited') {
        host.connected = false;
        host.connectionError = RATE_LIMITED_MESSAGE;
      } else if (state === 'disconnected' || state === 'network_interrupted') {
        host.connected = false;
        host.connectionError = CONNECTION_INTERRUPTED_MESSAGE;
      } else if (state === 'service_restarting') {
        host.connected = false;
        host.connectionError = SERVICE_RESTART_MESSAGE;
      } else if (state === 'service_unavailable') {
        host.connected = false;
        host.connectionError = SERVICE_UNAVAILABLE_MESSAGE;
      } else if (state === 'exhausted') {
        host.connected = false;
        host.connectionError = RECONNECT_FAILED_MESSAGE;
      }
    },
  });

  host.client = directClient;

  // JWT authentication is the primary login path. Device registration is
  // additive, so do not make the WebSocket connection wait for an optional
  // dynamic module or its network requests.
  directClient.connect();

  void import('./device-identity.ts').then(async ({ loadOrCreateDeviceIdentity }) => {
    try {
      const identity = await loadOrCreateDeviceIdentity();
      directClient.setDeviceIdentity(identity);
      const token = apiClient.getToken();
      if (token) {
        const registered = await apiClient.fetchResponseWithAuth('/api/device/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ deviceId: identity.deviceId, publicKey: identity.publicKey }),
        });
        if (!registered.ok) return;
        directClient.setDeviceAuthProvider(async signal => {
          const challengeResponse = await apiClient.fetchResponseWithAuth('/api/device/challenge', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
            body: JSON.stringify({ deviceId: identity.deviceId }),
          });
          if (!challengeResponse.ok) throw Object.assign(new Error('DEVICE_CHALLENGE_UNAVAILABLE'), { status: challengeResponse.status });
          const challenge = await challengeResponse.json() as { nonce: string };
          const { signDevicePayload } = await import('./device-identity.ts');
          const timestamp = Date.now();
          const payload = [identity.deviceId, timestamp, challenge.nonce, 'GET', '/ws/auth', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'].join('.');
          return { deviceId: identity.deviceId, publicKey: identity.publicKey, signature: await signDevicePayload(identity.privateKey, payload), timestamp, nonce: challenge.nonce };
        });
      }
    } catch {
      // Device registration is additive; JWT login remains available if it fails.
    }
  }).catch(() => {
    // A stale Vite optimized dependency must not leave the user on the login gate.
  });
}

export function clearExpiredChatState(
  host: Record<string, unknown>,
  opts?: { preserveDraft?: boolean },
): void {
  clearChatRecoveryNotice(host as unknown as Parameters<typeof clearChatRecoveryNotice>[0]);
  for (const scope of chatSessionHosts(host)) {
    const pending = pendingDirectStreamUpdates.get(scope);
    if (pending?.timer != null) clearTimeout(pending.timer);
    if (pending?.rafId != null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(pending.rafId);
    pendingDirectStreamUpdates.delete(scope);
    directStreamOrder.delete(scope);
  }
  denyChatSessions(host, SESSION_EXPIRED_MESSAGE, true, { preserveDraft: opts?.preserveDraft });
  clearChatSessions(host);
  const pendingStream = pendingDirectStreamUpdates.get(host);
  if (pendingStream?.timer !== null && pendingStream?.timer !== undefined) {
    clearTimeout(pendingStream.timer);
  }
  if (pendingStream?.rafId != null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(pendingStream.rafId);
  }
  pendingDirectStreamUpdates.delete(host);
  host.connected = false;
  host.connectionError = null;
  host.chatRecoveryNotice = null;
  host.lastError = null;
  host.chatLoading = false;
  host.chatSending = false;
  host.chatRunId = null;
  host.chatStream = null;
  host.chatStreamStartedAt = null;
  host.chatThinkingText = '';
  host.chatThinkingComplete = false;
  host.chatQueue = [];
  (host.refreshSessionsAfterChat as Set<string> | undefined)?.clear();
  const toolHost = host as unknown as Partial<Parameters<typeof resetToolStream>[0]>;
  if (toolHost.toolStreamById instanceof Map) {
    resetToolStream(toolHost as Parameters<typeof resetToolStream>[0]);
  }
}
