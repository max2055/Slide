import { expect, it, vi } from 'vitest';
import { recordRuntimeEvent } from './runtime-events.js';
import { platformLogs, StructuredLogEvidenceAdapter } from './structured-log-evidence-adapter.js';
import type { RuntimeEvent } from '@slide/agent-core';

it('marks non-completed terminals unknown without inventing a failure or durable success', () => {
  const store = new StructuredLogEvidenceAdapter(() => 1000);
  const record = vi.spyOn(platformLogs, 'record').mockImplementation(input => store.record(input));
  try {
    recordRuntimeEvent({ type: 'turn.terminal', runId: 'run-1', turnId: 'turn-1', modelStep: 1, sequence: 1 } as RuntimeEvent);
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ status: 'unknown', errorCode: 'RUNTIME_TERMINAL_OUTCOME_UNKNOWN' }));
    const evidence = store.query({ component: 'agent' });
    expect(evidence.quality).toBe('degraded');
    expect(evidence.gaps).toContain('LOG_STATUS_UNKNOWN');
    expect(evidence.groups[0]).toMatchObject({ eventType: 'runtime.turn.terminal', failures: 0 });
  } finally { record.mockRestore(); }
});

it('bridges only safe correlation fields and distinguishes readiness from commit', () => {
  const record = vi.spyOn(platformLogs, 'record').mockImplementation(() => {});
  try {
    recordRuntimeEvent({ type: 'response.ready', runId: 'run-1', turnId: 'turn-1', modelStep: 3, sequence: 5,
      content: 'private-user-text', apiKey: 'private-secret' } as unknown as RuntimeEvent);
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ component: 'agent', eventType: 'runtime.response.ready', status: 'ok', correlationId: 'run-1', traceId: 'turn-1:3:5' }));
    expect(JSON.stringify(record.mock.calls)).not.toContain('private');
    expect(JSON.stringify(record.mock.calls)).not.toContain('run.completed');
  } finally { record.mockRestore(); }
});
it('retains bounded traces and whitelisted cumulative counters in the existing store', async () => {
  const { StructuredLogEvidenceAdapter } = await import('./structured-log-evidence-adapter.js');
  const store = new StructuredLogEvidenceAdapter(() => 1000, 20);
  for (let i = 0; i < 30; i++) store.record({ component: 'agent', eventType: 'runtime.model.start', status: 'ok', correlationId: 'run-1', traceId: `turn-1:${i}`, runtimeCounters: {
    modelStep: i, providerAttempts: i, toolCalls: 0, recoveryCount: 0, inputTokens: i * 10, cachedInputTokens: i, outputTokens: i, unknownRequests: 0, reservedTokens: 0, secret: 'private',
  } as any });
  const result = store.query({ component: 'agent' });
  expect(result.groups[0].traceIds).toHaveLength(10);
  expect(result.groups[0].latestRuntimeCounters).toMatchObject({ modelStep: 29, inputTokens: 290, cachedInputTokens: 29 });
  expect(result.gaps).toContain('LOG_BUFFER_TRUNCATED');
  expect(JSON.stringify(result)).not.toContain('private');
});

it('records reset anchor/request IDs and discarded bytes without prose', async () => {
  const { StructuredLogEvidenceAdapter } = await import('./structured-log-evidence-adapter.js');
  const store = new StructuredLogEvidenceAdapter(() => 1000, 20);
  const record = vi.spyOn(platformLogs, 'record').mockImplementation(input => store.record(input));
  try {
    recordRuntimeEvent({ type: 'stream.reset', runId: 'run-1', turnId: 'turn-1', sequence: 1, modelStep: 1,
      anchorId: '00000000-0000-0000-0000-000000000001', sourceRequestId: '00000000-0000-0000-0000-000000000002', discardedBytes: 52,
      content: 'private prose' } as unknown as RuntimeEvent);
    expect(store.query({ component: 'agent' }).groups[0].latestStreamBoundary).toEqual({ anchorId: '00000000-0000-0000-0000-000000000001', sourceRequestId: '00000000-0000-0000-0000-000000000002', discardedBytes: 52 });
    expect(JSON.stringify(store.query({ component: 'agent' }))).not.toContain('private');
  } finally { record.mockRestore(); }
});

it('records structured compaction telemetry, ttftMs, and cacheHitRate without prose leakage', async () => {
  const { StructuredLogEvidenceAdapter } = await import('./structured-log-evidence-adapter.js');
  const store = new StructuredLogEvidenceAdapter(() => 1000, 20);
  const record = vi.spyOn(platformLogs, 'record').mockImplementation(input => store.record(input));
  try {
    recordRuntimeEvent({
      schemaVersion: 1, type: 'compact.saved', runId: 'run-1', turnId: 'turn-1', sequence: 2, modelStep: 3,
      providerAttempts: 3, toolCalls: 4, recoveryCount: 0, inputTokens: 8000, cachedInputTokens: 6400, outputTokens: 200,
      unknownRequests: 0, reservedTokens: 0, cacheHitRate: 80,
      compaction: { trigger: 'watermark', kind: 'llm', durationMs: 420, tokensBefore: 8000, tokensAfter: 1800, generation: 2 },
      summary: 'private compaction prose',
    } as unknown as RuntimeEvent);
    recordRuntimeEvent({
      schemaVersion: 1, type: 'response.ready', runId: 'run-1', turnId: 'turn-1', sequence: 3, modelStep: 4,
      providerAttempts: 4, toolCalls: 4, recoveryCount: 0, inputTokens: 2000, cachedInputTokens: 1600, outputTokens: 120,
      unknownRequests: 0, reservedTokens: 0, ttftMs: 185, cacheHitRate: 80,
    });
    const groups = store.query({ component: 'agent' }).groups;
    const compactGroup = groups.find(g => g.eventType === 'runtime.compact.saved');
    expect(compactGroup?.latestCompaction).toEqual({ trigger: 'watermark', kind: 'llm', durationMs: 420, tokensBefore: 8000, tokensAfter: 1800, generation: 2 });
    const readyGroup = groups.find(g => g.eventType === 'runtime.response.ready');
    expect(readyGroup?.latestTtftMs).toBe(185);
    expect(readyGroup?.latestCacheHitRate).toBe(80);
    expect(JSON.stringify(groups)).not.toContain('private compaction prose');
  } finally { record.mockRestore(); }
});
