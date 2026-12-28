import { randomUUID } from 'node:crypto';
import { redactSensitiveText } from '../security/log-redaction.js';

export interface SpillEntryMeta {
  spillId: string;
  toolName: string;
  totalChars: number;
  totalBytes: number;
  totalLines: number;
  expiresAt: number;
}

export interface SpillReadResult {
  ok: true;
  spillId: string;
  toolName: string;
  offset: number;
  limit: number;
  returnedChars: number;
  totalChars: number;
  totalLines: number;
  hasMore: boolean;
  nextOffset: number | null;
  matchedLines?: number;
  content: string;
}

export interface SpillReadError {
  ok: false;
  errorCode: 'SPILL_NOT_FOUND' | 'SPILL_INVALID_RANGE';
  error: string;
}

interface StoredSpill extends SpillEntryMeta {
  actorId: number;
  sessionId: string;
  content: string;
}

const DEFAULT_TTL_MS = 2 * 60 * 60_000;
const MAX_TOTAL_BYTES = 50 * 1024 * 1024;
const MAX_BYTES_PER_ACTOR = 12 * 1024 * 1024;
const MAX_ENTRIES_PER_SESSION = 32;
const MAX_SINGLE_ENTRY_BYTES = 4 * 1024 * 1024;
const MAX_READ_CHARS = 12_000;
const DEFAULT_READ_CHARS = 6_000;

export class ToolOutputSpillStore {
  private readonly entries = new Map<string, StoredSpill>();
  private totalBytes = 0;

  constructor(private readonly options: { ttlMs?: number; maxTotalBytes?: number; maxPerSession?: number; maxBytesPerActor?: number } = {}) {}

  private ttlMs(): number { return this.options.ttlMs ?? DEFAULT_TTL_MS; }
  private maxTotalBytes(): number { return this.options.maxTotalBytes ?? MAX_TOTAL_BYTES; }
  private maxPerSession(): number { return this.options.maxPerSession ?? MAX_ENTRIES_PER_SESSION; }
  private maxBytesPerActor(): number { return this.options.maxBytesPerActor ?? Math.min(MAX_BYTES_PER_ACTOR, this.maxTotalBytes()); }

  private pruneExpired(now = Date.now()): void {
    for (const [id, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.totalBytes = Math.max(0, this.totalBytes - entry.totalBytes);
        this.entries.delete(id);
      }
    }
  }

  private evictIfNeeded(actorId: number, sessionId: string, incomingBytes: number): void {
    const sessionIds: string[] = [];
    const actorIds: string[] = [];
    let actorBytes = 0;
    for (const [id, entry] of this.entries) {
      if (entry.sessionId === sessionId) sessionIds.push(id);
      if (entry.actorId === actorId) {
        actorIds.push(id);
        actorBytes += entry.totalBytes;
      }
    }
    while (sessionIds.length >= this.maxPerSession()) {
      const oldest = sessionIds.shift()!;
      const entry = this.entries.get(oldest);
      if (entry) {
        this.totalBytes = Math.max(0, this.totalBytes - entry.totalBytes);
        if (entry.actorId === actorId) actorBytes = Math.max(0, actorBytes - entry.totalBytes);
        this.entries.delete(oldest);
      }
    }
    // Enforce per-actor byte quota before touching global eviction so one actor cannot evict others' spills.
    while (actorIds.length > 0 && actorBytes + incomingBytes > this.maxBytesPerActor()) {
      const oldest = actorIds.shift()!;
      const entry = this.entries.get(oldest);
      if (entry) {
        this.totalBytes = Math.max(0, this.totalBytes - entry.totalBytes);
        actorBytes = Math.max(0, actorBytes - entry.totalBytes);
        this.entries.delete(oldest);
      }
    }
    while (this.entries.size > 0 && this.totalBytes + incomingBytes > this.maxTotalBytes()) {
      const oldestKey = this.entries.keys().next().value!;
      const entry = this.entries.get(oldestKey)!;
      this.totalBytes = Math.max(0, this.totalBytes - entry.totalBytes);
      this.entries.delete(oldestKey);
    }
  }

  save(input: { actorId: number; sessionId: string; toolName: string; content: string; now?: number }): SpillEntryMeta | null {
    if (!Number.isSafeInteger(input.actorId) || input.actorId <= 0 || !input.sessionId.trim()) return null;
    const now = input.now ?? Date.now();
    this.pruneExpired(now);
    const redacted = redactSensitiveText(input.content);
    let storedText = redacted;
    let byteLength = Buffer.byteLength(storedText, 'utf8');
    if (byteLength > MAX_SINGLE_ENTRY_BYTES) {
      const pts = Array.from(storedText);
      storedText = pts.slice(0, Math.floor(MAX_SINGLE_ENTRY_BYTES / 3)).join('') + '\n...[spill storage cap reached]';
      byteLength = Buffer.byteLength(storedText, 'utf8');
    }
    this.evictIfNeeded(input.actorId, input.sessionId, byteLength);
    const spillId = `spill_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const totalChars = Array.from(storedText).length;
    const totalLines = storedText ? storedText.split(/\r?\n/).length : 0;
    const record: StoredSpill = {
      spillId,
      actorId: input.actorId,
      sessionId: input.sessionId,
      toolName: input.toolName,
      totalChars,
      totalBytes: byteLength,
      totalLines,
      expiresAt: now + this.ttlMs(),
      content: storedText,
    };
    this.entries.set(spillId, record);
    this.totalBytes += byteLength;
    return {
      spillId: record.spillId,
      toolName: record.toolName,
      totalChars: record.totalChars,
      totalBytes: record.totalBytes,
      totalLines: record.totalLines,
      expiresAt: record.expiresAt,
    };
  }

  read(input: {
    actorId: number;
    sessionId: string;
    spillId: string;
    offset?: number;
    limit?: number;
    query?: string;
    now?: number;
  }): SpillReadResult | SpillReadError {
    const now = input.now ?? Date.now();
    this.pruneExpired(now);
    const spillId = typeof input.spillId === 'string' ? input.spillId.trim() : '';
    const entry = this.entries.get(spillId);
    // Strict default-deny: actor AND session must match exactly; never disclose existence across sessions/users.
    if (!entry || entry.actorId !== input.actorId || entry.sessionId !== input.sessionId) {
      return { ok: false, errorCode: 'SPILL_NOT_FOUND', error: '未找到对应的工具输出句柄（可能已过期或不属于当前会话）' };
    }
    // Refresh LRU position on valid access
    this.entries.delete(spillId);
    this.entries.set(spillId, entry);

    if (input.offset !== undefined && (!Number.isFinite(input.offset) || !Number.isSafeInteger(Math.trunc(input.offset)) || Math.trunc(input.offset) < 0)) {
      return { ok: false, errorCode: 'SPILL_INVALID_RANGE', error: 'offset 必须为大于等于 0 的整数' };
    }
    if (input.limit !== undefined && (!Number.isFinite(input.limit) || Math.trunc(input.limit) < 1)) {
      return { ok: false, errorCode: 'SPILL_INVALID_RANGE', error: 'limit 必须为大于 0 的整数' };
    }
    const offset = input.offset === undefined ? 0 : Math.trunc(input.offset);
    const limit = input.limit === undefined ? DEFAULT_READ_CHARS : Math.min(MAX_READ_CHARS, Math.max(200, Math.trunc(input.limit)));

    const query = typeof input.query === 'string' && input.query.trim() ? input.query.trim().toLowerCase() : undefined;
    let sourceText = entry.content;
    let matchedLines: number | undefined;
    if (query) {
      const lines = entry.content.split(/\r?\n/);
      const matched = lines
        .map((line, idx) => ({ line, num: idx + 1 }))
        .filter(({ line }) => line.toLowerCase().includes(query));
      matchedLines = matched.length;
      sourceText = matched.map(({ num, line }) => `${num}: ${line}`).join('\n');
    }

    const points = Array.from(sourceText);
    const totalChars = points.length;
    const slice = points.slice(offset, offset + limit).join('');
    const returnedChars = Array.from(slice).length;
    const nextOffset = offset + returnedChars < totalChars ? offset + returnedChars : null;
    return {
      ok: true,
      spillId: entry.spillId,
      toolName: entry.toolName,
      offset,
      limit,
      returnedChars,
      totalChars,
      totalLines: entry.totalLines,
      hasMore: nextOffset !== null,
      nextOffset,
      ...(matchedLines !== undefined ? { matchedLines } : {}),
      content: slice,
    };
  }

  clearSession(sessionId: string): void {
    for (const [id, entry] of this.entries) {
      if (entry.sessionId === sessionId) {
        this.totalBytes = Math.max(0, this.totalBytes - entry.totalBytes);
        this.entries.delete(id);
      }
    }
  }
}

export const toolOutputSpillStore = new ToolOutputSpillStore();
