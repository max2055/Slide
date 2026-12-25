import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_WORKFLOW_JOB_CLEANUP_BATCH_SIZE, DEFAULT_WORKFLOW_JOB_CLEANUP_MAX_BATCHES,
  DEFAULT_WORKFLOW_JOB_RETENTION_DAYS, MAX_WORKFLOW_JOB_RETENTION_DAYS, MysqlWorkflowJobRetentionStore,
  computeRetentionCutoff, parseWorkflowJobRetentionConfig, runWorkflowJobCleanup, startWorkflowJobCleanup,
  stopWorkflowJobCleanup, toMysqlUtcDateTime, type TerminalWorkflowState, type WorkflowJobCandidate,
  type WorkflowJobRetentionConfig, type WorkflowJobRetentionStore,
} from './workflow-job-cleanup.js';
import { createDeferred } from '../../tests/helpers/index.js';

function createMockStore() {
  const selectExpiredCandidates = vi.fn<WorkflowJobRetentionStore['selectExpiredCandidates']>(async () => []);
  const findRetainedJobIds = vi.fn<WorkflowJobRetentionStore['findRetainedJobIds']>(async () => new Set<string>());
  const deleteExpiredJobs = vi.fn<WorkflowJobRetentionStore['deleteExpiredJobs']>(async (_state, ids) => ids.length);
  return { store: { selectExpiredCandidates, findRetainedJobIds, deleteExpiredJobs } as WorkflowJobRetentionStore, selectExpiredCandidates, findRetainedJobIds, deleteExpiredJobs };
}

const defaultConfig: WorkflowJobRetentionConfig = {
  retentionDays: DEFAULT_WORKFLOW_JOB_RETENTION_DAYS, deadLetterRetentionDays: DEFAULT_WORKFLOW_JOB_RETENTION_DAYS,
  purgeDeadLetter: true, batchSize: DEFAULT_WORKFLOW_JOB_CLEANUP_BATCH_SIZE, maxBatches: DEFAULT_WORKFLOW_JOB_CLEANUP_MAX_BATCHES,
};
const FIXED_NOW = new Date('2026-12-19T00:00:00.000Z');
const mkCand = (id: string, jobType = 'report.schedule', updatedAt = '2026-10-01 00:00:00'): WorkflowJobCandidate => ({ id, jobType, updatedAt });

describe('workflow_jobs retention config and cutoff math', () => {
  it('parses defaults, inherited overrides, and boundary values', () => {
    expect(parseWorkflowJobRetentionConfig({})).toEqual(defaultConfig);
    expect(parseWorkflowJobRetentionConfig({ WORKFLOW_JOB_RETENTION_DAYS: '', WORKFLOW_JOB_DEAD_LETTER_RETENTION_DAYS: '', WORKFLOW_JOB_CLEANUP_PURGE_DEAD_LETTER: '', WORKFLOW_JOB_CLEANUP_BATCH_SIZE: '', WORKFLOW_JOB_CLEANUP_MAX_BATCHES: '' })).toEqual(defaultConfig);
    expect(parseWorkflowJobRetentionConfig({ WORKFLOW_JOB_RETENTION_DAYS: '14' })).toEqual({ ...defaultConfig, retentionDays: 14, deadLetterRetentionDays: 14 });
    expect(parseWorkflowJobRetentionConfig({ WORKFLOW_JOB_RETENTION_DAYS: '14', WORKFLOW_JOB_DEAD_LETTER_RETENTION_DAYS: '90', WORKFLOW_JOB_CLEANUP_PURGE_DEAD_LETTER: 'false', WORKFLOW_JOB_CLEANUP_BATCH_SIZE: '250', WORKFLOW_JOB_CLEANUP_MAX_BATCHES: '10' })).toEqual({ retentionDays: 14, deadLetterRetentionDays: 90, purgeDeadLetter: false, batchSize: 250, maxBatches: 10 });
    expect(parseWorkflowJobRetentionConfig({ WORKFLOW_JOB_RETENTION_DAYS: '1', WORKFLOW_JOB_DEAD_LETTER_RETENTION_DAYS: String(MAX_WORKFLOW_JOB_RETENTION_DAYS), WORKFLOW_JOB_CLEANUP_PURGE_DEAD_LETTER: 'true', WORKFLOW_JOB_CLEANUP_BATCH_SIZE: '5000', WORKFLOW_JOB_CLEANUP_MAX_BATCHES: '1000' })).toEqual({ retentionDays: 1, deadLetterRetentionDays: MAX_WORKFLOW_JOB_RETENTION_DAYS, purgeDeadLetter: true, batchSize: 5000, maxBatches: 1000 });
  });

  it.each(['0', '-1', '-0', '+30', 'bogus', '30d', '1.5', '1e2', '0x10', ' ', '30 ', '30\n', '３０', 'NaN', 'Infinity', '36501', '9007199254740993'])(
    'rejects invalid retention days %j', (value) => {
      expect(() => parseWorkflowJobRetentionConfig({ WORKFLOW_JOB_RETENTION_DAYS: value })).toThrow(RangeError);
      expect(() => parseWorkflowJobRetentionConfig({ WORKFLOW_JOB_DEAD_LETTER_RETENTION_DAYS: value })).toThrow(RangeError);
    },
  );
  it.each(['0', '-1', '5001', 'abc', '1.5', '100x'])('rejects invalid batch size %j', v => expect(() => parseWorkflowJobRetentionConfig({ WORKFLOW_JOB_CLEANUP_BATCH_SIZE: v })).toThrow(RangeError));
  it.each(['0', '-1', '1001', 'abc', '2.5'])('rejects invalid max batches %j', v => expect(() => parseWorkflowJobRetentionConfig({ WORKFLOW_JOB_CLEANUP_MAX_BATCHES: v })).toThrow(RangeError));
  it.each(['yes', 'no', '1', '0', 'TRUE', 'FALSE', ' '])('rejects invalid purge flag %j', v => expect(() => parseWorkflowJobRetentionConfig({ WORKFLOW_JOB_CLEANUP_PURGE_DEAD_LETTER: v })).toThrow(RangeError));

  it('computes UTC cutoff truncated down to whole seconds', () => {
    const now = new Date('2026-12-19T02:02:17.987Z');
    const cutoff30 = computeRetentionCutoff(now, 30);
    expect(cutoff30.toISOString()).toBe('2026-11-19T02:02:17.000Z');
    expect(toMysqlUtcDateTime(cutoff30)).toBe('2026-11-19 02:02:17');
    expect(computeRetentionCutoff(FIXED_NOW, 7).toISOString()).toBe('2026-12-12T00:00:00.000Z');
    expect(() => computeRetentionCutoff(new Date('invalid'), 30)).toThrow(RangeError);
    expect(() => computeRetentionCutoff(now, 0)).toThrow(RangeError);
  });
});

describe('runWorkflowJobCleanup', () => {
  it.each([
    { retentionDays: 0 }, { deadLetterRetentionDays: 36501 }, { batchSize: 0 }, { batchSize: 5001 },
    { maxBatches: 0 }, { maxBatches: 1001 }, { purgeDeadLetter: 'true' as unknown as boolean },
  ])('rejects invalid programmatic config %j before touching store', async (bad) => {
    const { store, selectExpiredCandidates } = createMockStore();
    await expect(runWorkflowJobCleanup({ ...defaultConfig, ...bad }, { store })).rejects.toThrow();
    expect(selectExpiredCandidates).not.toHaveBeenCalled();
  });

  it('handles clean no-op, purgeDeadLetter=false, and distinct dead-letter cutoffs', async () => {
    const { store, selectExpiredCandidates, findRetainedJobIds, deleteExpiredJobs } = createMockStore();
    const summary = await runWorkflowJobCleanup(defaultConfig, { store, now: () => new Date('2026-12-19T02:00:00.456Z') });
    expect(selectExpiredCandidates.mock.calls.map(c => c[0])).toEqual(['completed', 'cancelled', 'dead_letter']);
    expect(findRetainedJobIds).not.toHaveBeenCalled(); expect(deleteExpiredJobs).not.toHaveBeenCalled();
    expect(summary).toMatchObject({
      deleted: { completed: 0, cancelled: 0, dead_letter: 0 }, retained: { completed: 0, cancelled: 0, dead_letter: 0 },
      totalDeleted: 0, totalRetained: 0, batchesExecuted: 0, hasMore: false,
      cutoffs: { completed: '2026-11-19T02:00:00.000Z', cancelled: '2026-11-19T02:00:00.000Z', dead_letter: '2026-11-19T02:00:00.000Z' },
    });
    expect(summary.durationMs).toBeGreaterThanOrEqual(0);

    const s2 = createMockStore();
    const res2 = await runWorkflowJobCleanup({ ...defaultConfig, purgeDeadLetter: false }, { store: s2.store, now: () => new Date('2026-12-19T02:00:00.000Z') });
    expect(s2.selectExpiredCandidates.mock.calls.map(c => c[0])).toEqual(['completed', 'cancelled']);
    expect(res2.cutoffs.dead_letter).toBeNull();

    const s3 = createMockStore();
    const res3 = await runWorkflowJobCleanup({ ...defaultConfig, retentionDays: 10, deadLetterRetentionDays: 60 }, { store: s3.store, now: () => FIXED_NOW });
    expect(res3.cutoffs).toEqual({ completed: '2026-12-09T00:00:00.000Z', cancelled: '2026-12-09T00:00:00.000Z', dead_letter: '2026-10-20T00:00:00.000Z' });
    expect((s3.selectExpiredCandidates.mock.calls[0][1] as Date).toISOString()).toBe('2026-12-09T00:00:00.000Z');
    expect((s3.selectExpiredCandidates.mock.calls[2][1] as Date).toISOString()).toBe('2026-10-20T00:00:00.000Z');
  });

  it('round-robins across states, retains guarded IDs case-insensitively, and aborts on signal or lost lease', async () => {
    const rowsByState: Record<TerminalWorkflowState, WorkflowJobCandidate[]> = {
      completed: Array.from({ length: 10 }, (_, i) => mkCand(`c-${String(i).padStart(2, '0')}`, 'analysis.recover')),
      cancelled: [],
      dead_letter: Array.from({ length: 10 }, (_, i) => mkCand(`d-${String(i).padStart(2, '0')}`, 'report.notify')),
    };
    const m1 = createMockStore();
    vi.mocked(m1.store.selectExpiredCandidates).mockImplementation(async (state, _c, _n, limit, cursor) => {
      const list = rowsByState[state];
      return (cursor ? list.filter(r => r.updatedAt > cursor.updatedAt || (r.updatedAt === cursor.updatedAt && r.id > cursor.id)) : list).slice(0, limit);
    });
    const rr = await runWorkflowJobCleanup({ ...defaultConfig, batchSize: 2, maxBatches: 4 }, { store: m1.store, now: () => FIXED_NOW });
    expect(rr).toMatchObject({ batchesExecuted: 4, hasMore: true, deleted: { completed: 4, cancelled: 0, dead_letter: 4 }, totalDeleted: 8 });

    const m2 = createMockStore();
    m2.selectExpiredCandidates.mockImplementation(async (state, _c, _n, _l, cursor) => {
      if (state !== 'dead_letter') return [];
      if (!cursor) return [mkCand('dl-protected-1', 'notification.deliver'), mkCand('dl-protected-2', 'report.notify', '2026-10-01 00:00:01')];
      return cursor.id === 'dl-protected-2' ? [mkCand('dl-delete-3', 'report.notify', '2026-10-01 00:00:02')] : [];
    });
    m2.findRetainedJobIds.mockImplementation(async cands => new Set(cands.filter(c => c.id.startsWith('dl-protected')).map(c => c.id.toUpperCase())));
    const guarded = await runWorkflowJobCleanup({ ...defaultConfig, batchSize: 2, maxBatches: 5 }, { store: m2.store, now: () => FIXED_NOW });
    expect(guarded).toMatchObject({ batchesExecuted: 2, hasMore: false, deleted: { completed: 0, cancelled: 0, dead_letter: 1 }, retained: { completed: 0, cancelled: 0, dead_letter: 2 } });
    expect(m2.deleteExpiredJobs).toHaveBeenCalledTimes(1); expect(m2.deleteExpiredJobs.mock.calls[0][1]).toEqual(['dl-delete-3']);

    const controller = new AbortController(), m3 = createMockStore();
    m3.selectExpiredCandidates.mockImplementationOnce(async () => { controller.abort(new Error('STOP')); return [mkCand('c-1')]; });
    await expect(runWorkflowJobCleanup(defaultConfig, { store: m3.store, signal: controller.signal, now: () => FIXED_NOW })).rejects.toThrow('STOP');
    expect(m3.deleteExpiredJobs).not.toHaveBeenCalled();

    const leaseError = new Error('WORKER_LEASE_LOST');
    const assertOwned = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(leaseError);
    m3.selectExpiredCandidates.mockResolvedValueOnce([mkCand('c-2')]);
    await expect(runWorkflowJobCleanup(defaultConfig, { store: m3.store, assertOwned, now: () => FIXED_NOW })).rejects.toBe(leaseError);
    expect(m3.deleteExpiredJobs).not.toHaveBeenCalled();
  });
});

describe('MysqlWorkflowJobRetentionStore', () => {
  it('refuses non-terminal states and throws stable code when pool unavailable', async () => {
    const query = vi.fn(), cutoff = computeRetentionCutoff(FIXED_NOW, 30);
    const store = new MysqlWorkflowJobRetentionStore(() => ({ query }));
    for (const bad of ['queued', 'running', 'retry', 'failed', ''] as unknown as TerminalWorkflowState[]) {
      await expect(store.selectExpiredCandidates(bad, cutoff, FIXED_NOW, 10)).rejects.toThrow(/non-terminal/i);
      await expect(store.deleteExpiredJobs(bad, ['id-1'], cutoff, FIXED_NOW)).rejects.toThrow(/non-terminal/i);
    }
    expect(query).not.toHaveBeenCalled();
    await expect(new MysqlWorkflowJobRetentionStore(() => null).selectExpiredCandidates('completed', cutoff, FIXED_NOW, 10)).rejects.toThrow('WORKFLOW_JOB_CLEANUP_STORE_UNAVAILABLE');
  });

  it('guards only guarded job types and sorts/deduplicates deletions via query()', async () => {
    const query = vi.fn<(sql: string, values?: string[]) => Promise<[unknown, unknown?]>>(async () => [[], []]);
    const execute = vi.fn();
    const store = new MysqlWorkflowJobRetentionStore(() => ({ query, execute }));
    await store.findRetainedJobIds([mkCand('1', 'analysis.recover'), mkCand('2', 'report.schedule')]);
    expect(query).not.toHaveBeenCalled();

    query.mockResolvedValueOnce([[{ id: 'DEL-1' }], []]).mockResolvedValueOnce([[{ id: 'INV-1' }], []]);
    const retained = await store.findRetainedJobIds([mkCand('del-1', 'notification.deliver'), mkCand('del-2', 'report.notify'), mkCand('inv-1', 'investigation.execute')]);
    expect(query).toHaveBeenCalledTimes(2);
    expect(String(query.mock.calls[0][0])).toContain('notification_delivery_states');
    expect(String(query.mock.calls[0][0])).toContain("state IN ('sending', 'unknown')");
    expect(query.mock.calls[0][1]).toEqual(['del-1', 'del-2']);
    expect(String(query.mock.calls[1][0])).toContain('investigation_requests');
    expect(String(query.mock.calls[1][0])).toContain('LEFT JOIN agent_runs');
    expect(String(query.mock.calls[1][0])).toContain("ar.state = 'partial'");
    expect(query.mock.calls[1][1]).toEqual(['inv-1']);
    expect(retained).toEqual(new Set(['del-1', 'inv-1']));

    query.mockClear(); query.mockResolvedValueOnce([{ affectedRows: 2 }, []]);
    const cutoff = computeRetentionCutoff(FIXED_NOW, 30);
    expect(await store.deleteExpiredJobs('completed', [], cutoff, FIXED_NOW)).toBe(0); expect(query).not.toHaveBeenCalled();
    expect(await store.deleteExpiredJobs('completed', ['b', 'a', 'b'], cutoff, FIXED_NOW)).toBe(2);
    expect(query.mock.calls[0][1]).toEqual(['a', 'b', 'completed', '2026-11-19 00:00:00', '2026-11-19 00:00:00', '2026-12-19 00:00:00']);
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('workflow_jobs cleanup scheduler lifecycle', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, 'info').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {}); });
  afterEach(async () => { await stopWorkflowJobCleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });

  it('fails fast on invalid config, prevents overlapping ticks, and waits for in-flight tick on stop', async () => {
    const m0 = createMockStore();
    expect(() => startWorkflowJobCleanup({ store: m0.store, env: { WORKFLOW_JOB_RETENTION_DAYS: '0' } })).toThrow(RangeError);
    expect(() => startWorkflowJobCleanup({ store: m0.store, env: {}, intervalMs: 0 })).toThrow(RangeError);
    expect(m0.selectExpiredCandidates).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);

    const d1 = createDeferred<WorkflowJobCandidate[]>(), m1 = createMockStore();
    m1.selectExpiredCandidates.mockImplementationOnce(() => d1.promise);
    startWorkflowJobCleanup({ store: m1.store, env: {}, intervalMs: 1_000, now: () => FIXED_NOW });
    startWorkflowJobCleanup({ store: m1.store, env: {}, intervalMs: 1_000 });
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(3_500); expect(m1.selectExpiredCandidates).toHaveBeenCalledTimes(1);
    d1.resolve([]); await vi.advanceTimersByTimeAsync(0); expect(m1.selectExpiredCandidates).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1_000); expect(m1.selectExpiredCandidates).toHaveBeenCalledTimes(6);
    await stopWorkflowJobCleanup(); expect(vi.getTimerCount()).toBe(0);

    const d2 = createDeferred<WorkflowJobCandidate[]>(), m2 = createMockStore();
    m2.selectExpiredCandidates.mockImplementationOnce(() => d2.promise);
    startWorkflowJobCleanup({ store: m2.store, env: {}, intervalMs: 5_000 });
    await vi.advanceTimersByTimeAsync(0); expect(m2.selectExpiredCandidates).toHaveBeenCalledTimes(1);
    let stopped = false; const stopPromise = stopWorkflowJobCleanup().then(() => { stopped = true; });
    await Promise.resolve(); expect(stopped).toBe(false); expect(vi.getTimerCount()).toBe(0);
    d2.resolve([mkCand('after-stop')]); await stopPromise;
    expect(stopped).toBe(true); expect(m2.deleteExpiredJobs).not.toHaveBeenCalled();
  });

  it('aborts on external signal (async or sync) and logs only sanitized error codes', async () => {
    const external = new AbortController(), m1 = createMockStore();
    m1.selectExpiredCandidates.mockRejectedValueOnce(new Error('secret=super-private-token failed'));
    startWorkflowJobCleanup({ store: m1.store, env: {}, intervalMs: 1_000, signal: external.signal });
    await vi.advanceTimersByTimeAsync(0);
    const errs1 = vi.mocked(console.error).mock.calls.map(a => a.join(' '));
    expect(errs1.some(l => l.includes('WORKFLOW_JOB_CLEANUP_FAILED'))).toBe(true);
    expect(errs1.some(l => l.includes('super-private-token'))).toBe(false);

    m1.selectExpiredCandidates.mockRejectedValueOnce(Object.assign(new Error('sql password=hidden'), { code: 'ER_LOCK_DEADLOCK' }));
    await vi.advanceTimersByTimeAsync(1_000);
    const errs2 = vi.mocked(console.error).mock.calls.map(a => a.join(' '));
    expect(errs2.some(l => l.includes('ER_LOCK_DEADLOCK'))).toBe(true);
    expect(errs2.some(l => l.includes('hidden'))).toBe(false);
    external.abort(); expect(vi.getTimerCount()).toBe(0);
    await stopWorkflowJobCleanup();

    const syncAbort = new AbortController(), m2 = createMockStore();
    startWorkflowJobCleanup({ store: m2.store, env: {}, intervalMs: 1_000, signal: syncAbort.signal, now: () => { syncAbort.abort(); return FIXED_NOW; } });
    expect(vi.getTimerCount()).toBe(0); expect(m2.selectExpiredCandidates).not.toHaveBeenCalled();
  });
});
