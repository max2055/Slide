import { randomUUID } from 'node:crypto';
import { redactSensitiveText } from '../security/log-redaction.js';

export interface RuntimeLogCounters {
  modelStep: number; providerAttempts: number; toolCalls: number; recoveryCount: number;
  inputTokens: number; cachedInputTokens: number; outputTokens: number; unknownRequests: number; reservedTokens: number;
}
const runtimeCounterKeys = ['modelStep', 'providerAttempts', 'toolCalls', 'recoveryCount', 'inputTokens', 'cachedInputTokens', 'outputTokens', 'unknownRequests', 'reservedTokens'] as const;
export interface CompactionLogSummary {
  trigger: 'watermark' | 'overflow' | 'manual';
  kind: 'llm' | 'deterministic-fallback';
  durationMs: number;
  tokensBefore: number;
  tokensAfter: number;
  generation?: number;
}
export interface PlatformLogInput {
  component: string; eventType: string; status: 'ok' | 'failed' | 'unknown';
  durationMs?: number; errorCode?: string; correlationId?: string; traceId?: string;
  releaseId?: string; commitSha?: string; callsite?: string; runtimeCounters?: RuntimeLogCounters;
  jobType?: string; requestScope?: string;
  streamBoundary?: { anchorId?: string; sourceRequestId?: string; discardedBytes?: number };
  compaction?: CompactionLogSummary;
  ttftMs?: number;
  cacheHitRate?: number;
}
interface PlatformLogEntry extends PlatformLogInput { timestamp: string; level: 'info' | 'error' | 'warn'; }
interface EvictionWindow { from: number; to: number; }
const HOUR = 3_600_000, MAX_TRACKED_EVICTION_COMPONENTS = 100;
const label = (v: string) => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(v);
const extendWindow = (w: EvictionWindow | undefined | null, ts: number): EvictionWindow => ({ from: Math.min(w?.from ?? ts, ts), to: Math.max(w?.to ?? ts, ts) });
const pruneWindow = (w: EvictionWindow | null, cutoff: number): EvictionWindow | null => (!w || w.to < cutoff ? null : ((w.from = Math.max(w.from, cutoff)), w));

export class StructuredLogEvidenceAdapter {
  private entries: PlatformLogEntry[] = [];
  private droppedWindow: EvictionWindow | null = null;
  private readonly droppedByComponent = new Map<string, EvictionWindow>();
  private untrackedDroppedWindow: EvictionWindow | null = null;
  private readonly startedAt: number;
  constructor(private readonly now: () => number = Date.now, private readonly capacity = 10_000) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new Error('PLATFORM_LOG_CAPACITY_INVALID');
    this.startedAt = now();
  }

  private prune(now: number): void {
    const cutoff = now - HOUR;
    this.entries = this.entries.filter(e => Date.parse(e.timestamp) >= cutoff);
    this.droppedWindow = pruneWindow(this.droppedWindow, cutoff);
    this.untrackedDroppedWindow = pruneWindow(this.untrackedDroppedWindow, cutoff);
    for (const [component, w] of this.droppedByComponent) if (!pruneWindow(w, cutoff)) this.droppedByComponent.delete(component);
  }

  private hasDroppedLogs(from: number, to: number, component?: string): boolean {
    const w = component === undefined ? this.droppedWindow : this.droppedByComponent.get(component) ?? this.untrackedDroppedWindow;
    return w !== null && w.from <= to && w.to >= from;
  }

  record(input: PlatformLogInput): void {
    if (!label(input.component) || !label(input.eventType) || !['ok', 'failed', 'unknown'].includes(input.status)
      || (input.durationMs !== undefined && (!Number.isFinite(input.durationMs) || input.durationMs < 0))) throw new Error('PLATFORM_LOG_INVALID');
    const safe = (v: string | undefined) => (v && label(v) ? redactSensitiveText(v) : undefined);
    const entry: PlatformLogEntry = {
      timestamp: new Date(this.now()).toISOString(), level: input.status === 'failed' ? 'error' : input.status === 'unknown' ? 'warn' : 'info',
      component: input.component, eventType: input.eventType, status: input.status, durationMs: input.durationMs,
      errorCode: safe(input.errorCode), correlationId: safe(input.correlationId) ?? randomUUID(),
      traceId: safe(input.traceId), releaseId: safe(input.releaseId),
      commitSha: /^[a-f0-9]{40}$/.test(input.commitSha ?? '') ? input.commitSha : undefined,
      callsite: typeof input.callsite === 'string' && /^[A-Za-z0-9_.:/-]{1,512}$/.test(input.callsite) ? input.callsite : undefined,
      requestScope: /^[a-f0-9]{64}$/.test(input.requestScope ?? '') ? input.requestScope : undefined,
      ...(safe(input.jobType) ? { jobType: safe(input.jobType) } : {}),
      ...(input.streamBoundary ? { streamBoundary: {
        anchorId: /^[a-f0-9-]{36}$/i.test(input.streamBoundary.anchorId ?? '') ? input.streamBoundary.anchorId : undefined,
        sourceRequestId: /^[a-f0-9-]{36}$/i.test(input.streamBoundary.sourceRequestId ?? '') ? input.streamBoundary.sourceRequestId : undefined,
        discardedBytes: Number.isSafeInteger(input.streamBoundary.discardedBytes) && input.streamBoundary.discardedBytes! >= 0 ? input.streamBoundary.discardedBytes : undefined,
      } } : {}),
      ...(input.compaction
        && ['watermark', 'overflow', 'manual'].includes(input.compaction.trigger)
        && ['llm', 'deterministic-fallback'].includes(input.compaction.kind)
        && Number.isSafeInteger(input.compaction.durationMs) && input.compaction.durationMs >= 0
        && Number.isSafeInteger(input.compaction.tokensBefore) && input.compaction.tokensBefore >= 0
        && Number.isSafeInteger(input.compaction.tokensAfter) && input.compaction.tokensAfter >= 0
        ? { compaction: {
          trigger: input.compaction.trigger,
          kind: input.compaction.kind,
          durationMs: input.compaction.durationMs,
          tokensBefore: input.compaction.tokensBefore,
          tokensAfter: input.compaction.tokensAfter,
          ...(Number.isSafeInteger(input.compaction.generation) && input.compaction.generation! >= 1 ? { generation: input.compaction.generation } : {}),
        } } : {}),
      ...(Number.isSafeInteger(input.ttftMs) && input.ttftMs! >= 0 ? { ttftMs: input.ttftMs } : {}),
      ...(Number.isSafeInteger(input.cacheHitRate) && input.cacheHitRate! >= 0 && input.cacheHitRate! <= 100 ? { cacheHitRate: input.cacheHitRate } : {}),
      ...(input.runtimeCounters && runtimeCounterKeys.every(k => Number.isSafeInteger(input.runtimeCounters![k]) && input.runtimeCounters![k] >= 0)
        ? { runtimeCounters: Object.fromEntries(runtimeCounterKeys.map(k => [k, input.runtimeCounters![k]])) as unknown as RuntimeLogCounters } : {}),
    };
    this.prune(this.now());
    this.entries.push(entry);
    if (this.entries.length > this.capacity) {
      for (const row of this.entries.splice(0, this.entries.length - this.capacity)) {
        const ts = Date.parse(row.timestamp);
        this.droppedWindow = extendWindow(this.droppedWindow, ts);
        const cw = this.droppedByComponent.get(row.component);
        if (cw || (!this.untrackedDroppedWindow && this.droppedByComponent.size < MAX_TRACKED_EVICTION_COMPONENTS)) this.droppedByComponent.set(row.component, extendWindow(cw, ts));
        else this.untrackedDroppedWindow = extendWindow(this.untrackedDroppedWindow, ts);
      }
    }
  }

  verifyFailure(event: { occurredAt: string; callsite: string; releaseId?: string; commitSha?: string; correlationId?: string }, enabled: boolean) {
    const now = this.now(), from = Date.parse(event.occurredAt);
    this.prune(now);
    const gaps: string[] = [];
    if (!enabled) gaps.push('SYSTEM_COLLECTION_DISABLED');
    if (!event.releaseId || !event.commitSha) gaps.push('SOURCE_EVENT_VERSION_MISSING');
    if (!Number.isFinite(from) || from > now || from < now - HOUR) gaps.push('LOG_WINDOW_UNAVAILABLE');
    if (from < this.startedAt) gaps.push('LOG_WINDOW_PRECEDES_PROCESS');
    if (this.hasDroppedLogs(from, now)) gaps.push('LOG_BUFFER_TRUNCATED');
    const originals = this.entries.filter(r => r.component === 'api' && r.eventType === 'request.completed' && r.status === 'failed'
      && r.correlationId === event.correlationId && r.callsite === event.callsite && r.releaseId === event.releaseId && r.commitSha === event.commitSha);
    const scope = originals.length === 1 ? originals[0].requestScope : undefined;
    if (!scope) gaps.push('LOG_REQUEST_SCOPE_UNAVAILABLE');
    const matching = this.entries.filter(r => scope && r.requestScope === scope && r.component === 'api' && r.eventType === 'request.completed'
      && r.callsite === event.callsite && Date.parse(r.timestamp) > from && Date.parse(r.timestamp) <= now && now - Date.parse(r.timestamp) <= 300_000);
    if (matching.some(r => r.releaseId !== event.releaseId || r.commitSha !== event.commitSha)) gaps.push('SOURCE_COMMIT_MISMATCH');
    const latest = matching.at(-1);
    if (!latest) gaps.push('LOG_EVIDENCE_MISSING');
    if (latest?.status === 'unknown') gaps.push('LOG_STATUS_UNKNOWN');
    return {
      from: event.occurredAt, to: new Date(now).toISOString(),
      conclusion: gaps.length ? 'insufficient_evidence' as const : latest?.status === 'failed' ? 'not_improved' as const : 'recovered' as const,
      gaps, observation: latest ? { ...latest } : null, persistence: 'process-local' as const,
    };
  }

  query(options: { from?: string; to?: string; component?: string }) {
    const now = this.now(), to = options.to ? Date.parse(options.to) : now, from = options.from ? Date.parse(options.from) : to - 300_000;
    if (!Number.isFinite(from) || !Number.isFinite(to) || (options.component !== undefined && !label(options.component))) throw new Error('PLATFORM_LOG_QUERY_INVALID');
    if (from > to || to > now || from < now - HOUR || to - from > HOUR) throw new Error('PLATFORM_LOG_WINDOW_INVALID');
    this.prune(now);
    const rows = this.entries.filter(e => Date.parse(e.timestamp) >= from && Date.parse(e.timestamp) <= to && (!options.component || e.component === options.component));
    const groups = new Map<string, { component: string; eventType: string; jobType?: string; errorCode?: string; count: number; failures: number; durationMs: number; durationSamples: number; maxDurationMs: number | null; lastObservedAt: string; correlationIds: string[]; traceIds?: string[]; latestRuntimeCounters?: RuntimeLogCounters; latestStreamBoundary?: PlatformLogInput['streamBoundary']; latestCompaction?: CompactionLogSummary; latestTtftMs?: number; latestCacheHitRate?: number }>();
    let omittedGroups = false;
    for (const row of rows) {
      const key = JSON.stringify([row.component, row.eventType, row.errorCode ?? null, row.jobType ?? null]);
      if (!groups.has(key) && groups.size >= 100) { omittedGroups = true; continue; }
      const g = groups.get(key) ?? { component: row.component, eventType: row.eventType, ...(row.jobType ? { jobType: row.jobType } : {}), errorCode: row.errorCode, count: 0, failures: 0, durationMs: 0, durationSamples: 0, maxDurationMs: null, lastObservedAt: row.timestamp, correlationIds: [] };
      g.count++; g.failures += Number(row.status === 'failed'); g.durationMs += row.durationMs ?? 0; g.lastObservedAt = row.timestamp;
      if (row.durationMs !== undefined) { g.durationSamples++; g.maxDurationMs = Math.max(g.maxDurationMs ?? 0, row.durationMs); }
      if (g.correlationIds.length < 10 && row.correlationId && !g.correlationIds.includes(row.correlationId)) g.correlationIds.push(row.correlationId);
      if (row.traceId) { g.traceIds ??= []; if (g.traceIds.length < 10 && !g.traceIds.includes(row.traceId)) g.traceIds.push(row.traceId); }
      if (row.streamBoundary) g.latestStreamBoundary = { ...row.streamBoundary };
      if (row.compaction) g.latestCompaction = { ...row.compaction };
      if (row.ttftMs !== undefined) g.latestTtftMs = row.ttftMs;
      if (row.cacheHitRate !== undefined) g.latestCacheHitRate = row.cacheHitRate;
      if (row.runtimeCounters) g.latestRuntimeCounters = { ...row.runtimeCounters };
      groups.set(key, g);
    }
    const gaps: string[] = [];
    if (omittedGroups) gaps.push('LOG_GROUPS_TRUNCATED');
    if (!rows.length) gaps.push('LOG_EVIDENCE_MISSING');
    if (from < this.startedAt) gaps.push('LOG_WINDOW_PRECEDES_PROCESS');
    if (this.hasDroppedLogs(from, to, options.component)) gaps.push('LOG_BUFFER_TRUNCATED');
    if (rows.some(r => r.status === 'unknown')) gaps.push('LOG_STATUS_UNKNOWN');
    if (rows.length && now - Date.parse(rows.at(-1)!.timestamp) > 300_000) gaps.push('LOG_EVIDENCE_STALE');
    return {
      schemaVersion: 1, generatedAt: new Date(now).toISOString(), from: new Date(from).toISOString(), to: new Date(to).toISOString(),
      retentionSeconds: 3600, persistence: 'process-local',
      quality: !rows.length || gaps.includes('LOG_EVIDENCE_STALE') ? 'unknown' : gaps.length ? 'degraded' : 'good',
      groups: [...groups.values()], gaps,
    };
  }
}

export const platformLogs = new StructuredLogEvidenceAdapter();
