import type { ChatQueueItem } from "../ui-types.ts";

const QUEUE_STORAGE_PREFIX = "slide:chat-queue:v1:";
const MAX_STORED_ITEMS = 20;

function fnv1aHex(value: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16);
}

/**
 * Extracts a non-secret account scope from the active auth token so queued prompts
 * survive background JWT refresh without ever leaking raw JWT signature bytes into storage keys.
 * Fails closed (returns null) when unauthenticated.
 */
function resolveAccountScope(token: string): string {
  const parts = token.split(".");
  if (parts.length === 3 && parts[1]) {
    try {
      const normalized = parts[1].replace(/-/g, "+").replace(/_/g, "/");
      const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), "=");
      const payload = JSON.parse(atob(padded)) as Record<string, unknown>;
      const id = payload.userId ?? payload.sub ?? payload.username;
      if ((typeof id === "string" && id.trim()) || (typeof id === "number" && Number.isFinite(id))) {
        return `u_${encodeURIComponent(String(id).trim())}`;
      }
    } catch { /* fall through to hashed non-JWT token */ }
  }
  return `t_${fnv1aHex(token)}`;
}

function queueStorageKey(sessionKey: string): string | null {
  const normalized = sessionKey.trim();
  if (!normalized || typeof window === "undefined") return null;
  const token = String((window as any).__apiClient?.getToken?.() ?? localStorage.getItem("token") ?? "").trim();
  if (!token) return null;
  return `${QUEUE_STORAGE_PREFIX}${resolveAccountScope(token)}:${encodeURIComponent(normalized)}`;
}

/** Persists replay-safe queued text messages in sessionStorage so accidental page reloads keep pending prompts. */
export function persistChatQueue(sessionKey: string, queue: ChatQueueItem[]): void {
  const key = queueStorageKey(sessionKey);
  if (!key) return;
  try {
    const persistable = queue
      .filter((item) => !item.pendingRunId && !item.unconfirmedMessageId && !item.attachments?.length && item.text.trim())
      .slice(0, MAX_STORED_ITEMS)
      .map((item) => ({
        id: item.id,
        text: item.text,
        createdAt: item.createdAt,
        ...(item.refreshSessions ? { refreshSessions: true } : {}),
        ...(item.localCommandName ? { localCommandName: item.localCommandName, localCommandArgs: item.localCommandArgs ?? "" } : {}),
      }));
    if (persistable.length === 0) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, JSON.stringify(persistable));
  } catch {
    // Ignore storage quota or restricted-mode errors.
  }
}

export function restoreChatQueue(sessionKey: string): ChatQueueItem[] {
  const key = queueStorageKey(sessionKey);
  if (!key) return [];
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is ChatQueueItem => Boolean(item && typeof item === "object" && typeof item.id === "string" && typeof item.text === "string" && item.text.trim()))
      .slice(0, MAX_STORED_ITEMS)
      .map((item) => ({
        id: item.id,
        text: item.text,
        createdAt: typeof item.createdAt === "number" && Number.isFinite(item.createdAt) ? item.createdAt : Date.now(),
        ...(item.refreshSessions ? { refreshSessions: true } : {}),
        ...(typeof item.localCommandName === "string" ? { localCommandName: item.localCommandName, localCommandArgs: typeof item.localCommandArgs === "string" ? item.localCommandArgs : "" } : {}),
      }));
  } catch {
    return [];
  }
}

export function clearPersistedChatQueues(): void {
  if (typeof window === "undefined") return;
  try {
    const toRemove: string[] = [];
    for (let i = 0; i < sessionStorage.length; i++) {
      const key = sessionStorage.key(i);
      if (key?.startsWith(QUEUE_STORAGE_PREFIX)) toRemove.push(key);
    }
    for (const key of toRemove) sessionStorage.removeItem(key);
  } catch {
    // Ignore storage errors.
  }
}
