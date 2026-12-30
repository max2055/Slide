import { randomUUID } from 'node:crypto';
import type { AgentRunSpec } from '../types.js';
import type { RecoverySnapshot } from './recovery-policy.js';

export interface CompactionTelemetry {
  trigger: 'watermark' | 'overflow' | 'manual';
  kind: 'llm' | 'deterministic-fallback';
  durationMs: number;
  tokensBefore: number;
  tokensAfter: number;
  generation?: number;
}

export interface RuntimeEvent {
  schemaVersion: 1;
  runId: string;
  turnId: string;
  sequence: number;
  type: 'stream.reset' | 'model.start' | 'tools.start' | 'tool.start' | 'tool.returned' | 'candidate.reject' | 'candidate.observe_repetition' | 'recovery.start' | 'compact.saved' | 'response.ready' | 'turn.terminal';
  toolIndex?: number;
  anchorId?: string;
  sourceRequestId?: string;
  discardedBytes?: number;
  compaction?: CompactionTelemetry;
  ttftMs?: number;
  cacheHitRate?: number;
  modelStep: number;
  providerAttempts: number;
  toolCalls: number;
  recoveryCount: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  unknownRequests: number;
  reservedTokens: number;
}

/** Body-free whitelist, bounded by the run's existing step/recovery budgets. */
export function runtimeEvents(spec: AgentRunSpec, state: RecoverySnapshot) {
  const runId = /^[a-f0-9-]{36}$/i.test(spec.runtimeRunId ?? '') ? spec.runtimeRunId! : randomUUID();
  const turnId = randomUUID();
  let sequence = 0;
  return (
    type: RuntimeEvent['type'],
    toolIndex?: number,
    extra?: Pick<RuntimeEvent, 'anchorId' | 'sourceRequestId' | 'discardedBytes' | 'compaction' | 'ttftMs' | 'cacheHitRate'>,
  ) => {
    if (!spec.onRuntimeEvent) return;
    const promptTokens = state.usage.prompt_tokens ?? 0;
    const cachedTokens = state.usage.cached_tokens ?? 0;
    const derivedCacheHitRate = extra?.cacheHitRate ?? (promptTokens > 0 && cachedTokens > 0
      ? Math.min(100, Math.round((cachedTokens / promptTokens) * 100))
      : undefined);
    const event: RuntimeEvent = {
      schemaVersion: 1, runId, turnId, sequence: ++sequence, type,
      ...(toolIndex === undefined ? {} : { toolIndex }),
      modelStep: state.modelSteps, providerAttempts: state.providerAttempts, toolCalls: state.toolCalls,
      recoveryCount: state.total, inputTokens: promptTokens,
      cachedInputTokens: cachedTokens, outputTokens: state.usage.completion_tokens ?? 0,
      unknownRequests: state.unknownRequests, reservedTokens: state.reservedTokens,
      ...(derivedCacheHitRate !== undefined ? { cacheHitRate: derivedCacheHitRate } : {}),
      ...(extra ? {
        ...(extra.anchorId !== undefined ? { anchorId: extra.anchorId } : {}),
        ...(extra.sourceRequestId !== undefined ? { sourceRequestId: extra.sourceRequestId } : {}),
        ...(extra.discardedBytes !== undefined ? { discardedBytes: extra.discardedBytes } : {}),
        ...(extra.compaction !== undefined ? { compaction: { ...extra.compaction } } : {}),
        ...(extra.ttftMs !== undefined ? { ttftMs: extra.ttftMs } : {}),
      } : {}),
    };
    // Observability must neither reject a valid run nor create unhandled rejections.
    try { Promise.resolve(spec.onRuntimeEvent(event)).catch(() => {}); } catch { /* observer isolated */ }
  };
}
