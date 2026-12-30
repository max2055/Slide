import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
export const MAX_SPILL_ENTRY_BYTES = 4 * 1024 * 1024;
const MAX_SINGLE_ENTRY_BYTES = MAX_SPILL_ENTRY_BYTES;
const MAX_READ_CHARS = 12_000;
const DEFAULT_READ_CHARS = 6_000;
const DISK_SWEEP_INTERVAL_MS = 5 * 60_000;
const SPILL_ID_RE = /^spill_[a-f0-9]{16}$/;

function resolveDefaultSpillPersistDir(): string | undefined {
  if (process.env.SLIDE_TOOL_SPILL_PERSIST === '0') return undefined;
  const configured = process.env.SLIDE_TOOL_SPILL_DIR?.trim();
  if (configured) return configured;
  if (process.env.NODE_ENV === 'test' || process.env.VITEST) return undefined;
  return path.join(os.tmpdir(), 'slide-tool-spills');
}

export class ToolOutputSpillStore {
  private readonly entries = new Map<string, StoredSpill>();
  private totalBytes = 0;
  private lastDiskSweepAt = 0;
  private readonly persistDir?: string;

  constructor(private readonly options: {
    ttlMs?: number;
    maxTotalBytes?: number;
    maxPerSession?: number;
    maxBytesPerActor?: number;
    persistDir?: string;
  } = {}) {
    this.persistDir = options.persistDir?.trim() || undefined;
  }

  private ttlMs(): number { return this.options.ttlMs ?? DEFAULT_TTL_MS; }
  private maxTotalBytes(): number { return this.options.maxTotalBytes ?? MAX_TOTAL_BYTES; }
  private maxPerSession(): number { return this.options.maxPerSession ?? MAX_ENTRIES_PER_SESSION; }
  private maxBytesPerActor(): number { return this.options.maxBytesPerActor ?? Math.min(MAX_BYTES_PER_ACTOR, this.maxTotalBytes()); }

  private filePathFor(spillId: string): string | null {
    if (!this.persistDir || !SPILL_ID_RE.test(spillId)) return null;
    return path.join(this.persistDir, `${spillId}.json`);
  }

  private writePersisted(record: StoredSpill): void {
    const filePath = this.filePathFor(record.spillId);
    if (!filePath || !this.persistDir) return;
    try {
      fs.mkdirSync(this.persistDir, { recursive: true, mode: 0o700 });
      const tmpPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(record), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpPath, filePath);
    } catch { /* non-fatal disk spill persistence failure; in-memory entry remains available */ }
  }

  private removePersisted(spillId: string): void {
    const filePath = this.filePathFor(spillId);
    if (!filePath) return;
    try { fs.rmSync(filePath, { force: true }); } catch { /* ignore */ }
  }

  private loadPersisted(spillId: string, now: number): StoredSpill | undefined {
    const filePath = this.filePathFor(spillId);
    if (!filePath) return undefined;
    try {
      if (!fs.existsSync(filePath)) return undefined;
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<StoredSpill>;
      if (!parsed || parsed.spillId !== spillId || typeof parsed.actorId !== 'number' || !Number.isSafeInteger(parsed.actorId)
        || typeof parsed.sessionId !== 'string' || typeof parsed.toolName !== 'string' || typeof parsed.content !== 'string'
        || typeof parsed.expiresAt !== 'number' || typeof parsed.totalBytes !== 'number' || typeof parsed.totalChars !== 'number'
        || typeof parsed.totalLines !== 'number') {
        this.removePersisted(spillId);
        return undefined;
      }
      if (parsed.expiresAt <= now) {
        this.removePersisted(spillId);
        return undefined;
      }
      const record: StoredSpill = {
        spillId: parsed.spillId,
        actorId: parsed.actorId,
        sessionId: parsed.sessionId,
        toolName: parsed.toolName,
        totalChars: parsed.totalChars,
        totalBytes: parsed.totalBytes,
        totalLines: parsed.totalLines,
        expiresAt: parsed.expiresAt,
        content: parsed.content,
      };
      this.evictIfNeeded(record.actorId, record.sessionId, record.totalBytes);
      this.entries.set(spillId, record);
      this.totalBytes += record.totalBytes;
      return record;
    } catch {
      return undefined;
    }
  }

  private sweepExpiredDisk(now: number, force = false): void {
    if (!this.persistDir) return;
    if (!force && now - this.lastDiskSweepAt < DISK_SWEEP_INTERVAL_MS) return;
    this.lastDiskSweepAt = now;
    try {
      if (!fs.existsSync(this.persistDir)) return;
      for (const name of fs.readdirSync(this.persistDir)) {
        if (!name.endsWith('.json')) continue;
        const id = name.slice(0, -5);
        if (!SPILL_ID_RE.test(id)) continue;
        const full = path.join(this.persistDir, name);
        try {
          const parsed = JSON.parse(fs.readFileSync(full, 'utf8')) as { expiresAt?: unknown };
          if (typeof parsed?.expiresAt !== 'number' || parsed.expiresAt <= now) {
            fs.rmSync(full, { force: true });
          }
        } catch {
          try { fs.rmSync(full, { force: true }); } catch { /* ignore */ }
        }
      }
    } catch { /* ignore disk sweep failures */ }
  }

  private pruneExpired(now = Date.now()): void {
    for (const [id, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.totalBytes = Math.max(0, this.totalBytes - entry.totalBytes);
        this.entries.delete(id);
        this.removePersisted(id);
      }
    }
    this.sweepExpiredDisk(now);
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
    this.writePersisted(record);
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
    const entry = this.entries.get(spillId) ?? this.loadPersisted(spillId, now);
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
        .map((line, idx) => ({ line, num: idx + 1, pos: line.toLowerCase().indexOf(query) }))
        .filter(({ pos }) => pos >= 0);
      matchedLines = matched.length;
      sourceText = matched.map(({ num, line, pos }) => {
        if (line.length <= 1200) return `${num}: ${line}`;
        // For huge single-line JSON strings (e.g. escaped multiline text fields), center the window around the match.
        const start = Math.max(0, pos - 300);
        const end = Math.min(line.length, pos + query.length + 700);
        const prefix = start > 0 ? '...' : '';
        const suffix = end < line.length ? '...' : '';
        return `${num}: ${prefix}${line.slice(start, end)}${suffix}`;
      }).join('\n');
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
        this.removePersisted(id);
      }
    }
    if (!this.persistDir) return;
    try {
      if (!fs.existsSync(this.persistDir)) return;
      for (const name of fs.readdirSync(this.persistDir)) {
        if (!name.endsWith('.json')) continue;
        const id = name.slice(0, -5);
        if (!SPILL_ID_RE.test(id)) continue;
        const full = path.join(this.persistDir, name);
        try {
          const parsed = JSON.parse(fs.readFileSync(full, 'utf8')) as { sessionId?: unknown };
          if (parsed?.sessionId === sessionId) fs.rmSync(full, { force: true });
        } catch { /* ignore unreadable spill file */ }
      }
    } catch { /* ignore */ }
  }
}

export const toolOutputSpillStore = new ToolOutputSpillStore({ persistDir: resolveDefaultSpillPersistDir() });
