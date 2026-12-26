type Host = Record<string, unknown>;
const defaults = () => ({
  sessionKey: '', chatMessage: '', chatAttachments: [], chatDraftRevision: 0, chatReceiptNotice: null, chatQueue: [],
  chatMessages: [], chatToolMessages: [], chatStreamSegments: [], chatLoading: false, chatSending: false, chatRunId: null,
  chatStream: null, chatStreamStartedAt: null, chatStreamPartId: undefined, chatCancelRequested: false, chatRuntimePhase: null,
  chatMessageProjection: null, chatStreamRecovery: undefined, chatThinkingText: '', chatThinkingComplete: false, chatThinkingLevel: null,
  chatSideResult: null, chatSideResultTerminalRuns: new Set(), chatRecoveryNotice: null, lastError: null, chatAvatarUrl: null,
  toolStreamById: new Map(), toolStreamOrder: [], toolStreamSyncTimer: null, sidebarOpen: false, sidebarContent: null, sidebarError: null,
  chatAccessDenied: false, chatRunStatus: null, chatRunStatusClearTimer: null,
});

type Scope = { values: Host; host: Host; valid: boolean };
type Sessions = { root: Host; active: Scope; byKey: Map<string, Scope>; byMessage: Map<string, Scope>; valid: boolean; denied?: string };
const sessions = new WeakMap<object, Sessions>();
const receivers = new WeakMap<object, { sessions: Sessions; scope: Scope }>();

function clearScopeTimers(scope: Scope) {
  for (const field of ['toolStreamSyncTimer', 'chatRunStatusClearTimer']) {
    if (scope.host[field] != null) clearTimeout(scope.host[field] as ReturnType<typeof setTimeout>);
  }
}

function createScope(store: Sessions, key: string, initial?: Host): Scope {
  const values: Host = defaults();
  if (initial) for (const field of Object.keys(values)) if (field in initial) values[field] = initial[field];
  values.sessionKey = key;
  if (store.denied) { values.chatAccessDenied = true; values.lastError = store.denied; }
  const scope: Scope = { values, host: {}, valid: true };
  scope.host = new Proxy(values, {
    get(_, field) {
      if (typeof field === 'string' && field in values) {
        return store.valid && scope.valid && store.active === scope && store.root.sessionKey === values.sessionKey && field in store.root
          ? store.root[field] : values[field];
      }
      const value = store.root[field as string];
      return typeof value === 'function' ? value.bind(store.root) : value;
    },
    set(_, field, value) {
      if (!store.valid || !scope.valid) return true;
      if (typeof field === 'string' && field in values) {
        const visible = store.active === scope && store.root.sessionKey === values.sessionKey;
        if (field === 'sessionKey' && value !== values.sessionKey) {
          if (values.sessionKey) store.byKey.delete(String(values.sessionKey));
          if (value) store.byKey.set(String(value), scope);
        }
        values[field] = value;
        if (visible) store.root[field] = value;
      } else store.root[field as string] = value;
      return true;
    },
  });
  receivers.set(scope.host, { sessions: store, scope });
  if (key) store.byKey.set(key, scope);
  return scope;
}

export function chatSessionHost<T extends object>(host: T): T {
  if (receivers.has(host)) return host;
  const root = host as Host;
  let store = sessions.get(host);
  if (!store) {
    store = { root, active: undefined as unknown as Scope, byKey: new Map(), byMessage: new Map(), valid: true };
    store.active = createScope(store, String(root.sessionKey ?? ''), root);
    sessions.set(host, store);
  } else if (root.sessionKey !== store.active.values.sessionKey) {
    store.active = createScope(store, String(root.sessionKey ?? ''), root);
  }
  return store.active.host as T;
}

export const isVisibleChatSession = (host: object): boolean => {
  const r = receivers.get(host);
  return !r || (r.sessions.valid && r.scope.valid && r.sessions.active === r.scope && r.sessions.root.sessionKey === r.scope.values.sessionKey);
};

export const isCurrentChatSession = (host: object): boolean => {
  const r = receivers.get(host);
  return !r || (r.sessions.valid && r.scope.valid);
};

export function chatAccessDenial(error: unknown): { message: string; all: boolean } | null {
  if (!error || typeof error !== 'object') return null;
  const { status, code } = error as { status?: number; code?: string };
  if (status === 401) return { message: '登录已失效，请重新登录。', all: true };
  if (status === 403 || code === 'CHAT_FORBIDDEN') return { message: '无权使用聊天，请联系管理员。', all: true };
  if (status === 404 || code === 'CHAT_SESSION_NOT_FOUND') return { message: '会话不存在或不可见。', all: false };
  return null;
}

export function denyChatSessions(host: object, message: string, all: boolean, opts?: { preserveDraft?: boolean }): void {
  const { sessions: store, scope: target } = receivers.get(chatSessionHost(host))!;
  if (!store.valid || !target.valid) return;
  if (all) store.denied = message;
  const scopes = all ? new Set([store.active, ...store.byKey.values(), ...store.byMessage.values()]) : new Set([target]);
  for (const scope of scopes) {
    const key = String(scope.host.sessionKey ?? '');
    const preserved = opts?.preserveDraft && store.active === scope
      ? { chatMessage: scope.host.chatMessage, chatAttachments: scope.host.chatAttachments, chatDraftRevision: scope.host.chatDraftRevision } : null;
    (store.root.refreshSessionsAfterChat as Set<string> | undefined)?.delete(String(scope.host.chatRunId ?? ''));
    clearScopeTimers(scope);
    scope.valid = false;
    Object.assign(scope.values, defaults(), { sessionKey: key, chatAccessDenied: true, lastError: message });
    const replacement = createScope(store, key);
    Object.assign(replacement.values, { chatAccessDenied: true, lastError: message }, preserved ?? {});
    for (const [id, sending] of store.byMessage) if (sending === scope) store.byMessage.delete(id);
    if (store.active === scope) { store.active = replacement; Object.assign(store.root, replacement.values); }
  }
  if (all) (store.root.refreshSessionsAfterChat as Set<string> | undefined)?.clear();
}

export function allowChatSession(host: object): boolean {
  const r = receivers.get(host);
  if (!r || !isCurrentChatSession(host)) return false;
  const denied = !!r.scope.host.chatAccessDenied;
  r.scope.host.chatAccessDenied = false;
  r.sessions.denied = undefined;
  return denied;
}

export function registerChatSend(host: object, messageId: string): void {
  const r = receivers.get(host) ?? receivers.get(chatSessionHost(host))!;
  r.sessions.byMessage.set(messageId, r.scope);
  while (r.sessions.byMessage.size > 100) r.sessions.byMessage.delete(r.sessions.byMessage.keys().next().value!);
}

export function chatSessionForEvent<T extends object>(host: T, event: { sessionKey?: string; messageId?: string; runId?: string }, requireAssociation = false): T | null {
  const active = chatSessionHost(host) as Host, { sessions: store } = receivers.get(active)!;
  const sessionKey = event.sessionKey?.trim();
  if (requireAssociation && sessionKey) return (store.byKey.get(sessionKey)?.host as T) ?? null;
  if (event.messageId) { const sending = store.byMessage.get(event.messageId); if (sending) return sending.host as T; }
  if (event.sessionKey) return event.sessionKey === active.sessionKey ? (active as T) : ((store.byKey.get(event.sessionKey)?.host as T) ?? null);
  if (event.runId && (requireAssociation || (active.chatRunId && event.runId !== active.chatRunId))) {
    if (active.chatRunId === event.runId) return active as T;
    for (const scope of store.byKey.values()) if (scope.host.chatRunId === event.runId) return scope.host as T;
    return null;
  }
  return requireAssociation ? null : (active as T);
}

export function activateChatSession(host: object, key: string): void {
  const active = chatSessionHost(host) as Host, { sessions: store, scope: previous } = receivers.get(active)!;
  for (const field of Object.keys(previous.values)) previous.values[field] = active[field];
  const next = (key && store.byKey.get(key)) || createScope(store, key);
  store.active = next;
  Object.assign(store.root, next.values);
  for (const [oldKey, scope] of store.byKey) {
    if (store.byKey.size <= 20) break;
    if (scope === next || scope.host.chatRunId || scope.host.chatSending || scope.host.chatMessage
      || scope.host.chatReceiptNotice || (scope.host.chatQueue as unknown[]).length || (scope.host.chatAttachments as unknown[]).length) continue;
    store.byKey.delete(oldKey);
    for (const [id, sending] of store.byMessage) if (sending === scope) store.byMessage.delete(id);
  }
}

export function clearChatSessions(host: object): void {
  const store = sessions.get(host) ?? receivers.get(host)?.sessions;
  if (!store) return;
  store.valid = false;
  for (const scope of new Set([store.active, ...store.byKey.values(), ...store.byMessage.values()])) {
    clearScopeTimers(scope); scope.valid = false; Object.assign(scope.values, defaults());
  }
  store.byKey.clear(); store.byMessage.clear();
  sessions.delete(store.root);
}

export function chatSessionHosts(host: object): Host[] {
  const { sessions: store } = receivers.get(chatSessionHost(host))!;
  return [...new Set([store.active, ...store.byKey.values()])].map((s) => s.host);
}
