import crypto from 'node:crypto';
import { referenceMessages } from './context-block.js';
import { sourceHash, normalizeToolGroups, estimatePromptTokens } from './runtime/context-manager.js';
import { conservativeTextTokens } from './token-estimation.js';
import type { Message } from './types.js';
import { compatibleMessageParts, acknowledgeMessageParts, statusForStopReason } from './message-parts.js';

const DEFAULT_MAX_SESSIONS = 100;
const DEFAULT_SESSION_TTL_MINUTES = 0;
const DEFAULT_MAX_MESSAGES_PER_SESSION = 500;
const DEFAULT_RECENT_SUFFIX_MESSAGES = 8;
const INTERNAL_SESSION_PREFIXES = ['subagent:', 'dream:', 'cron:'];

export interface SessionEntry {
  messageParts?: import('./message-parts.js').MessageParts;
  attachments?: import('./message-parts.js').AttachmentSource[];
  id?: string; runId?: string; turnId?: string;
  source?: 'fact' | 'derived' | 'runtime' | 'synthetic';
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>;
  tool_call_id?: string; name?: string; reasoning_content?: string | null;
  thinking_blocks?: unknown[]; timestamp?: string; metadata?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface SessionMetadata {
  _last_summary?: string;
  context_summary?: {
    text: string; generation: number; provenance: 'original' | 'legacy/unknown'; sourceIds: string[]; sourceHash?: string;
    previousSummary?: { generation: number; sourceHash?: string; summaryHash?: string }; legacyEntries?: SessionEntry[];
  };
  runtime_checkpoint?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface SessionData {
  sessionKey: string; messages: SessionEntry[]; metadata: SessionMetadata; createdAt: number; updatedAt: number;
}

const factPayload = (m: SessionEntry) =>
  JSON.stringify([m.role, m.content, m.tool_calls, m.tool_call_id, m.reasoning_content, m.thinking_blocks, m.attachments]);

const mapStopToTerminal = (stop: unknown) =>
  stop === 'completed' ? 'completed' : stop === 'cancelled' ? 'cancelled' : stop === 'timed_out' ? 'timed_out' : stop === 'max_iterations' ? 'partial' : 'failed';

export class Session {
  public sessionKey: string;
  public messages: SessionEntry[] = [];
  public metadata: SessionMetadata = {};
  public createdAt = Date.now();
  public updatedAt = Date.now();
  public last_consolidated = 0;
  private projectionLimit?: number;

  constructor(sessionKey: string) { this.sessionKey = sessionKey; }
  get key(): string { return this.sessionKey; }
  get updated_at(): Date { return new Date(this.updatedAt); }
  static estimateTokens(text: string | null): number { return conservativeTextTokens(text); }

  addMessage(role: SessionEntry['role'], content: string | null, extra?: Partial<SessionEntry>): void {
    const entry: SessionEntry = {
      role, content, timestamp: new Date().toISOString(), ...extra,
      id: extra?.id ?? crypto.randomUUID(), source: extra?.source ?? 'fact',
    };
    entry.turnId ??= entry.role === 'user' ? entry.id : [...this.messages].reverse().find(m => m.role === 'user')?.turnId;
    this.appendFacts([entry]);
    this.updatedAt = Date.now();
  }

  ensureFactIds(): void {
    let turnId: string | undefined;
    for (let i = 0; i < this.messages.length; i++) {
      const entry = this.messages[i];
      if (entry.source && entry.source !== 'fact') throw new Error('INVALID_CANONICAL_FACT');
      entry.id ??= `legacy_${crypto.createHash('sha256').update(this.sessionKey + ':' + i + ':' + JSON.stringify(entry)).digest('hex')}`;
      if (entry.role === 'user') turnId = entry.turnId ?? entry.id;
      entry.turnId ??= turnId ?? `legacy_turn_${this.sessionKey}`;
      entry.runId ??= `legacy_run_${entry.turnId}`;
      entry.source ??= 'fact';
      if (!entry.messageParts) this.messages[i] = compatibleMessageParts(entry);
    }
  }

  appendFacts(entries: SessionEntry[]): void {
    this.ensureFactIds();
    for (const entry of entries) {
      if (entry.source && entry.source !== 'fact') continue;
      const existing = entry.id && this.messages.find(m => m.id === entry.id);
      if (existing) { if (factPayload(existing) !== factPayload(entry)) throw new Error('CANONICAL_ID_CONFLICT'); continue; }
      this.messages.push(structuredClone(entry));
    }
    this.ensureFactIds();
  }

  getCanonicalPage(limit = 200, after?: string): { messages: Readonly<SessionEntry>[]; nextAfter: string | null } {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error('INVALID_CANONICAL_PAGE');
    this.ensureFactIds();
    const index = after === undefined ? -1 : this.messages.findIndex(m => m.id === after);
    if (after !== undefined && index < 0) throw new Error('CANONICAL_CURSOR_NOT_FOUND');
    const page = this.messages.slice(index + 1, index + 1 + limit);
    return { messages: structuredClone(page), nextAfter: index + 1 + limit < this.messages.length ? page.at(-1)!.id! : null };
  }

  canonicalHash(): string {
    this.ensureFactIds();
    return crypto.createHash('sha256').update(JSON.stringify(this.messages.map(({ messageParts: _parts, ...fact }) => fact))).digest('hex');
  }

  getHistory(maxMessages?: number, tokenBudget?: number): SessionEntry[] {
    this.ensureFactIds();
    const policies = this.messages.filter(m => m.role === 'system');
    let msgs = this.messages.slice(this.last_consolidated).filter(m => m.role !== 'system');
    const firstUserIdx = msgs.findIndex(m => m.role === 'user');
    if (firstUserIdx > 0) msgs = msgs.slice(firstUserIdx);
    while (msgs.length > 0 && msgs[0].role === 'tool') msgs = msgs.slice(1);

    const summary = this.metadata.context_summary;
    if (summary && (!Number.isSafeInteger(summary.generation) || summary.generation < 0
      || !['original', 'legacy/unknown'].includes(summary.provenance) || !Array.isArray(summary.sourceIds)
      || (summary.provenance === 'original' && !summary.sourceHash))) throw new Error('INVALID_SESSION_SUMMARY');
    if (summary?.sourceHash) {
      const sources = this.messages.slice(0, summary.sourceIds.length);
      if (JSON.stringify(sources.map(m => m.id)) !== JSON.stringify(summary.sourceIds) || sourceHash(sources as Message[]) !== summary.sourceHash) {
        throw new Error('SUMMARY_SOURCE_CHANGED');
      }
    }
    const derived = summary ? referenceMessages('session_summary', { text: summary.text, generation: summary.generation, provenance: summary.provenance }, summary.sourceHash ?? 'legacy') : [];
    const limit = Math.min(maxMessages && maxMessages > 0 ? maxMessages : Infinity, this.projectionLimit ?? Infinity);
    const starts = msgs.flatMap((m, i) => m.role === 'user' ? [i] : []);
    let start = starts.at(-1) ?? 0;
    for (let i = starts.length - 1; i >= 0; i--) {
      const candidate = msgs.slice(starts[i]);
      const tokens = estimatePromptTokens([...policies, ...derived, ...normalizeToolGroups(candidate as Message[])] as Message[], []);
      if (candidate.length > limit || (tokenBudget && tokenBudget > 0 && tokens > tokenBudget)) {
        if (i === starts.length - 1) start = starts[i];
        break;
      }
      start = starts[i];
    }
    return [...structuredClone(policies), ...derived, ...normalizeToolGroups(structuredClone(msgs.slice(start)) as Message[])] as SessionEntry[];
  }

  clear(): void {
    this.recordRetention(this.messages, 'clear');
    this.messages = []; this.last_consolidated = 0; this.updatedAt = Date.now();
  }

  retainRecentLegalSuffix(count: number): void { if (count > 0) this.projectionLimit = count; }
  enforceFileCap(maxMessages: number): void { this.retainRecentLegalSuffix(maxMessages); }

  retainCanonicalRecentTurns(turns: number, reason: string): void {
    if (!Number.isSafeInteger(turns) || turns < 1 || !reason.trim()) throw new Error('INVALID_RETENTION_POLICY');
    const end = this.messages.flatMap((m, i) => m.role === 'user' ? [i] : []).at(-turns) ?? 0;
    if (!end) return;
    this.recordRetention(this.messages.slice(0, end), reason);
    this.messages = this.messages.slice(end);
    this.last_consolidated = Math.max(0, this.last_consolidated - end);
  }

  private recordRetention(removed: SessionEntry[], reason: string): void {
    const cp = this.metadata.runtime_checkpoint;
    const pending = cp?.pendingToolCalls ?? cp?.pending_tool_calls;
    if (Array.isArray(pending) && pending.length) throw new Error('UNSETTLED_INTENT_RETENTION_DENIED');
    const results = new Set(removed.filter(m => m.role === 'tool').map(m => m.tool_call_id));
    if (removed.some(m => m.tool_calls?.some(c => !results.has(c.id)))) throw new Error('UNSETTLED_INTENT_RETENTION_DENIED');
    if (!removed.length) return;
    this.ensureFactIds();
    const boundaries = (this.metadata.retention_boundaries ?? []) as unknown[];
    if (boundaries.length >= 1000) throw new Error('RETENTION_AUDIT_CAPACITY_EXCEEDED');
    this.metadata.retention_boundaries = [...boundaries, {
      reason, at: new Date().toISOString(), count: removed.length, firstId: removed[0].id, lastId: removed.at(-1)!.id,
      hash: crypto.createHash('sha256').update(JSON.stringify(removed)).digest('hex'),
    }];
  }
}

export interface AutoCompactOptions { sessionTtlMinutes?: number; maxMessagesPerSession?: number; recentSuffixMessages?: number; }

export class AutoCompact {
  private _ttl: number;
  private _maxMessages: number;
  private _recentSuffix: number;
  private _archiving = new Set<string>();
  private _summaries = new Map<string, { text: string; lastActive: Date }>();

  constructor(opts: AutoCompactOptions = {}) {
    this._ttl = opts.sessionTtlMinutes ?? DEFAULT_SESSION_TTL_MINUTES;
    this._maxMessages = opts.maxMessagesPerSession ?? DEFAULT_MAX_MESSAGES_PER_SESSION;
    this._recentSuffix = opts.recentSuffixMessages ?? DEFAULT_RECENT_SUFFIX_MESSAGES;
  }

  isExpired(updatedAt: number | Date | string | undefined): boolean {
    if (this._ttl <= 0 || !updatedAt) return false;
    const ts = updatedAt instanceof Date ? updatedAt : new Date(updatedAt);
    return !isNaN(ts.getTime()) && (Date.now() - ts.getTime()) >= this._ttl * 60_000;
  }

  static isInternalSession(key: string): boolean { return INTERNAL_SESSION_PREFIXES.some(p => key.startsWith(p)); }

  prepareSession(session: Session, key: string): { session: Session; summary: string | null } {
    if (AutoCompact.isInternalSession(key)) { this._archiving.delete(key); this._summaries.delete(key); return { session, summary: null }; }
    const entry = this._summaries.get(key);
    if (entry) {
      this._summaries.delete(key);
      return { session, summary: `Previous conversation summary (last active ${entry.lastActive.toISOString()}):\n${entry.text}` };
    }
    const meta = session.metadata.context_summary?.text ?? session.metadata._last_summary;
    return typeof meta === 'string' && meta.length > 0 ? { session, summary: `Previous conversation summary:\n${meta}` } : { session, summary: null };
  }

  compactSession(session: Session, summaryText: string | null): void {
    if (session.messages.length > this._maxMessages) session.retainRecentLegalSuffix(this._recentSuffix);
    if (summaryText && summaryText !== '(nothing)') {
      session.ensureFactIds();
      const previous = session.metadata.context_summary;
      session.metadata.context_summary = {
        text: summaryText, generation: (previous?.generation ?? 0) + 1, provenance: 'original',
        sourceIds: session.messages.map(m => m.id!), sourceHash: sourceHash(session.messages as Message[]),
        ...(previous ? { previousSummary: { generation: previous.generation, sourceHash: previous.sourceHash, summaryHash: sourceHash([{ role: 'tool', content: previous.text }]) } } : {}),
      };
      delete session.metadata._last_summary;
      this._summaries.set(session.sessionKey, { text: summaryText, lastActive: new Date(session.updatedAt) });
    }
    session.updatedAt = Date.now();
  }

  get archiving(): ReadonlySet<string> { return this._archiving; }
  markArchiving(key: string): void { this._archiving.add(key); }
  unmarkArchiving(key: string): void { this._archiving.delete(key); }
  storeSummary(key: string, text: string): void { this._summaries.set(key, { text, lastActive: new Date() }); }
}

export interface SessionStoreOptions {
  maxSessions?: number; sessionTtlMinutes?: number; maxMessagesPerSession?: number;
  maxCanonicalMessages?: number; maxCanonicalBytes?: number;
}

export interface SessionStore {
  getOrCreate(sessionKey: string): Session;
  save(session: Session): Promise<void>;
  invalidate(sessionKey: string): void;
  deleteSession?(sessionKey: string): Promise<void>;
}

/** Pure in-memory session store for detached/unit runs; performs zero disk I/O. */
export class InMemorySessionStore implements SessionStore {
  private cache = new Map<string, Session>();
  private snapshots = new Map<string, string>();
  private snapshotBytes = new Map<string, number>();
  private totalSnapshotBytes = 0;
  private maxSessions: number;
  private maxCanonicalMessages: number;
  private maxCanonicalBytes: number;
  autoCompact: AutoCompact;

  constructor(options?: number | SessionStoreOptions) {
    const opts = typeof options === 'number' ? { maxSessions: options } : (options ?? {});
    this.maxSessions = Math.max(1, opts.maxSessions ?? DEFAULT_MAX_SESSIONS);
    this.maxCanonicalMessages = opts.maxCanonicalMessages ?? 100_000;
    this.maxCanonicalBytes = opts.maxCanonicalBytes ?? 64 * 1024 * 1024;
    this.autoCompact = new AutoCompact({ sessionTtlMinutes: opts.sessionTtlMinutes, maxMessagesPerSession: opts.maxMessagesPerSession });
  }

  private _touchCache(sessionKey: string, session: Session): void {
    if (this.cache.has(sessionKey)) this.cache.delete(sessionKey);
    while (this.cache.size >= this.maxSessions) {
      const oldest = [...this.cache.keys()].find(k => k !== sessionKey && !this._hasActiveCheckpoint(k));
      if (!oldest) break;
      this.cache.delete(oldest);
    }
    this.cache.set(sessionKey, session);
  }

  private _touchSnapshot(sessionKey: string): void {
    const raw = this.snapshots.get(sessionKey);
    if (raw !== undefined) { this.snapshots.delete(sessionKey); this.snapshots.set(sessionKey, raw); }
  }

  private _hasActiveCheckpoint(sessionKey: string): boolean {
    const cached = this.cache.get(sessionKey);
    if (cached) return Boolean(cached.metadata?.runtime_checkpoint);
    return Boolean(this.snapshots.get(sessionKey)?.includes('"runtime_checkpoint":'));
  }

  private _deleteSnapshotOnly(sessionKey: string): void {
    const bytes = this.snapshotBytes.get(sessionKey);
    if (bytes !== undefined) { this.totalSnapshotBytes = Math.max(0, this.totalSnapshotBytes - bytes); this.snapshotBytes.delete(sessionKey); }
    this.snapshots.delete(sessionKey);
  }

  private _setBoundedSnapshot(sessionKey: string, serialized: string, hasActiveCheckpoint = false): void {
    const incomingBytes = Buffer.byteLength(serialized);
    const existingBytes = this.snapshotBytes.get(sessionKey) ?? 0;
    const victims: string[] = [];
    let projectedSize = this.snapshots.has(sessionKey) ? this.snapshots.size : this.snapshots.size + 1;
    let projectedBytes = this.totalSnapshotBytes - existingBytes + incomingBytes;
    for (const key of this.snapshots.keys()) {
      if (projectedSize <= this.maxSessions && projectedBytes <= this.maxCanonicalBytes) break;
      if (key === sessionKey || this._hasActiveCheckpoint(key)) continue;
      victims.push(key); projectedSize -= 1; projectedBytes -= (this.snapshotBytes.get(key) ?? 0);
    }
    if (projectedSize > this.maxSessions || projectedBytes > this.maxCanonicalBytes) {
      if (!hasActiveCheckpoint) { this._deleteSnapshotOnly(sessionKey); this.cache.delete(sessionKey); return; }
      this.cache.delete(sessionKey);
      throw new Error('SESSION_CHECKPOINT_CAPACITY_EXCEEDED');
    }
    for (const v of victims) { this._deleteSnapshotOnly(v); this.cache.delete(v); }
    this._deleteSnapshotOnly(sessionKey);
    this.snapshots.set(sessionKey, serialized);
    this.snapshotBytes.set(sessionKey, incomingBytes);
    this.totalSnapshotBytes += incomingBytes;
  }

  getOrCreate(sessionKey: string): Session {
    const existing = this.cache.get(sessionKey);
    if (existing) { this._touchCache(sessionKey, existing); this._touchSnapshot(sessionKey); return existing; }
    const raw = this.snapshots.get(sessionKey);
    const session = raw ? InMemorySessionStore.hydrateSnapshot(sessionKey, raw) : new Session(sessionKey);
    if (raw) {
      this._touchSnapshot(sessionKey);
      if (session.messages.length > this.autoCompact['_maxMessages']) session.retainRecentLegalSuffix(DEFAULT_RECENT_SUFFIX_MESSAGES);
    }
    this._touchCache(sessionKey, session);
    return session;
  }

  async save(session: Session): Promise<void> {
    session.ensureFactIds();
    const completedTools = new Set(session.messages.filter(m => m.role === 'tool').map(m => m.tool_call_id));
    const storedMessages = session.messages.map(msg => {
      const pending = msg.tool_calls?.some(call => !completedTools.has(call.id));
      try {
        const result = acknowledgeMessageParts(msg, {
          status: msg.messageParts?.status === 'failed' || msg.messageParts?.status === 'discarded'
            ? msg.messageParts.status : pending ? 'partial' : statusForStopReason(msg.metadata?.stopReason),
          durable: { kind: 'checkpoint', reference: msg.id! },
        });
        if (msg.metadata?.stopReason) result.messageParts.runTerminal = mapStopToTerminal(msg.metadata.stopReason);
        return result;
      } catch { return structuredClone(msg); }
    });
    const serialized = InMemorySessionStore.serializeSnapshot(session, storedMessages);
    if (session.messages.length > this.maxCanonicalMessages || Buffer.byteLength(serialized) > this.maxCanonicalBytes) {
      this.cache.delete(session.sessionKey);
      throw new Error('CANONICAL_CAPACITY_EXCEEDED');
    }
    this._setBoundedSnapshot(session.sessionKey, serialized, Boolean(session.metadata?.runtime_checkpoint));
    session.messages = storedMessages;
    this._touchCache(session.sessionKey, session);
  }

  exportSnapshot(sessionKey: string): string | null { return this.snapshots.get(sessionKey) ?? null; }
  importSnapshot(sessionKey: string, snapshot: string): void {
    this.cache.delete(sessionKey);
    this._setBoundedSnapshot(sessionKey, snapshot, snapshot.includes('"runtime_checkpoint":'));
  }
  invalidate(sessionKey: string): void { this.cache.delete(sessionKey); }
  async flushAll(): Promise<number> {
    let count = 0;
    for (const session of [...this.cache.values()]) { await this.save(session); count++; }
    return count;
  }
  async deleteSession(sessionKey: string): Promise<void> { this.cache.delete(sessionKey); this._deleteSnapshotOnly(sessionKey); }

  async listSessions(): Promise<Array<{ key: string; createdAt: number; updatedAt: number; messageCount: number }>> {
    return [...this.snapshots.entries()].map(([key, raw]) => {
      const h = InMemorySessionStore.hydrateSnapshot(key, raw);
      return { key: h.sessionKey, createdAt: h.createdAt, updatedAt: h.updatedAt, messageCount: h.messages.length };
    });
  }

  static serializeSnapshot(session: Session, messages: SessionEntry[] = session.messages): string {
    const lines = messages.map(m => JSON.stringify(m));
    lines.push(JSON.stringify({
      _type: 'session', __meta__: true, sessionKey: session.sessionKey, metadata: session.metadata,
      createdAt: session.createdAt, updatedAt: Date.now(), last_consolidated: session.last_consolidated, canonical_version: 1,
    }));
    return lines.join('\n') + '\n';
  }

  static hydrateSnapshot(sessionKey: string, content: string): Session {
    const session = new Session(sessionKey);
    let version = 0, corrupt = 0, derived = 0;
    const legacyDerived: SessionEntry[] = [];
    for (const line of content.split('\n').filter(Boolean)) {
      let parsed: Record<string, any>;
      try { parsed = JSON.parse(line); } catch { corrupt++; continue; }
      if (!parsed || typeof parsed !== 'object') { corrupt++; continue; }
      if (parsed.__meta__ || parsed._type === 'session') {
        if (parsed.sessionKey && parsed.sessionKey !== sessionKey) throw new Error('CANONICAL_SESSION_MISMATCH');
        session.metadata = parsed.metadata || {}; session.createdAt = parsed.createdAt || 0;
        session.updatedAt = parsed.updatedAt || 0; session.last_consolidated = parsed.last_consolidated ?? 0;
        version = parsed.canonical_version ?? 0;
      } else if (['user', 'assistant', 'system', 'tool'].includes(parsed.role)) {
        if (parsed.source && parsed.source !== 'fact') { if (parsed.role === 'system') legacyDerived.push(parsed as SessionEntry); derived++; continue; }
        session.messages.push(parsed as SessionEntry);
      } else corrupt++;
    }
    const legacyText = session.metadata._last_summary;
    if (legacyText && !session.metadata.context_summary) {
      session.metadata.context_summary = { text: legacyText, generation: 0, provenance: 'legacy/unknown', sourceIds: [], legacyEntries: [] };
      delete session.metadata._last_summary; derived++;
    }
    if (legacyDerived.length) {
      const prior = session.metadata.context_summary;
      session.metadata.context_summary = prior
        ? { ...prior, legacyEntries: [...(prior.legacyEntries ?? []), ...legacyDerived] }
        : { text: legacyDerived.map(m => m.content).join('\n'), generation: 0, provenance: 'legacy/unknown', sourceIds: [], legacyEntries: legacyDerived };
    }
    const record = session.metadata.context_summary;
    if (record?.provenance === 'legacy/unknown') {
      session.messages = session.messages.filter(m => {
        const injected = m.role === 'system' && (m.content === `Previous conversation summary:\n${record.text}`
          || (typeof m.content === 'string' && /^Previous conversation summary \(last active [0-9T:Z.-]+\):\n/.test(m.content) && m.content.slice(m.content.indexOf('\n') + 1) === record.text));
        if (injected) { (record.legacyEntries ??= []).push(structuredClone(m)); derived++; }
        return !injected;
      });
    }
    const missingParts = session.messages.some(m => !m.messageParts);
    session.ensureFactIds();
    const completedTools = new Set(session.messages.filter(m => m.role === 'tool').map(m => m.tool_call_id));
    if (missingParts) {
      session.messages = session.messages.map(m => {
        const pending = m.tool_calls?.some(call => !completedTools.has(call.id));
        try { return acknowledgeMessageParts(m, { status: pending ? 'partial' : statusForStopReason(m.metadata?.stopReason), durable: { kind: 'checkpoint', reference: m.id! } }); }
        catch { return m; }
      });
    }
    if (!version) session.metadata.history_gaps = [...((session.metadata.history_gaps ?? []) as unknown[]), { kind: 'legacy_retention_unknown', detail: 'Older versions may have trimmed facts; unavailable facts cannot be recovered.' }];
    if (corrupt || derived) session.metadata.history_gaps = [...((session.metadata.history_gaps ?? []) as unknown[]), { kind: 'repair', corruptLines: corrupt, excludedDerived: derived }];
    return session;
  }
}
