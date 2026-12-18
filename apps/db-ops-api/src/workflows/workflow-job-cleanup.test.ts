import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_WORKFLOW_JOB_CLEANUP_BATCH_SIZE,
  DEFAULT_WORKFLOW_JOB_CLEANUP_MAX_BATCHES,
  DEFAULT_WORKFLOW_JOB_RETENTION_DAYS,
  MAX_WORKFLOW_JOB_RETENTION_DAYS,
  MysqlWorkflowJobRetentionStore,
  computeRetentionCutoff,
  parseWorkflowJobRetentionConfig,
  runWorkflowJobCleanup,
  startWorkflowJobCleanup,
  stopWorkflowJobCleanup,
  toMysqlUtcDateTime,
  type TerminalWorkflowState,
  type WorkflowJobCandidate,
  type WorkflowJobRetentionConfig,
  type WorkflowJobRetentionStore,
} from './workflow-job-cleanup.js';

function createMockStore(): {
  store: WorkflowJobRetentionStore;
  selectExpiredCandidates: ReturnType<typeof vi.fn>;
  findRetainedJobIds: ReturnType<typeof vi.fn>;
  deleteExpiredJobs: ReturnType<typeof vi.fn>;
} {
  const selectExpiredCandidates = vi.fn(async () => [] as WorkflowJobCandidate[]);
  const findRetainedJobIds = vi.fn(async () => new Set<string>());
  const deleteExpiredJobs = vi.fn(async (_state: TerminalWorkflowState, ids: readonly string[]) => ids.length);
  return {
    store: { selectExpiredCandidates, findRetainedJobIds, deleteExpiredJobs },
    selectExpiredCandidates,
    findRetainedJobIds,
    deleteExpiredJobs,
  };
}

const defaultConfig: WorkflowJobRetentionConfig = {
  retentionDays: DEFAULT_WORKFLOW_JOB_RETENTION_DAYS,
  deadLetterRetentionDays: DEFAULT_WORKFLOW_JOB_RETENTION_DAYS,
  purgeDeadLetter: true,
  batchSize: DEFAULT_WORKFLOW_JOB_CLEANUP_BATCH_SIZE,
  maxBatches: DEFAULT_WORKFLOW_JOB_CLEANUP_MAX_BATCHES,
};

describe('workflow_jobs retention config and cutoff math', () => {
  it('uses safe defaults when environment variables are unset or empty', () => {
    expect(parseWorkflowJobRetentionConfig({})).toEqual(defaultConfig);
    expect(
      parseWorkflowJobRetentionConfig({
        WORKFLOW_JOB_RETENTION_DAYS: '',
        WORKFLOW_JOB_DEAD_LETTER_RETENTION_DAYS: '',
        WORKFLOW_JOB_CLEANUP_PURGE_DEAD_LETTER: '',
        WORKFLOW_JOB_CLEANUP_BATCH_SIZE: '',
        WORKFLOW_JOB_CLEANUP_MAX_BATCHES: '',
      }),
    ).toEqual(defaultConfig);
  });

  it('inherits deadLetterRetentionDays from retentionDays unless explicitly overridden', () => {
    expect(parseWorkflowJobRetentionConfig({ WORKFLOW_JOB_RETENTION_DAYS: '14' })).toEqual({
      ...defaultConfig,
      retentionDays: 14,
      deadLetterRetentionDays: 14,
    });
    expect(
      parseWorkflowJobRetentionConfig({
        WORKFLOW_JOB_RETENTION_DAYS: '14',
        WORKFLOW_JOB_DEAD_LETTER_RETENTION_DAYS: '90',
        WORKFLOW_JOB_CLEANUP_PURGE_DEAD_LETTER: 'false',
        WORKFLOW_JOB_CLEANUP_BATCH_SIZE: '250',
        WORKFLOW_JOB_CLEANUP_MAX_BATCHES: '10',
      }),
    ).toEqual({
      retentionDays: 14,
      deadLetterRetentionDays: 90,
      purgeDeadLetter: false,
      batchSize: 250,
      maxBatches: 10,
    });
  });

  it('accepts boundary retention, batch size, and max batches values', () => {
    expect(
      parseWorkflowJobRetentionConfig({
        WORKFLOW_JOB_RETENTION_DAYS: '1',
        WORKFLOW_JOB_DEAD_LETTER_RETENTION_DAYS: String(MAX_WORKFLOW_JOB_RETENTION_DAYS),
        WORKFLOW_JOB_CLEANUP_PURGE_DEAD_LETTER: 'true',
        WORKFLOW_JOB_CLEANUP_BATCH_SIZE: '5000',
        WORKFLOW_JOB_CLEANUP_MAX_BATCHES: '1000',
      }),
    ).toEqual({
      retentionDays: 1,
      deadLetterRetentionDays: MAX_WORKFLOW_JOB_RETENTION_DAYS,
      purgeDeadLetter: true,
      batchSize: 5000,
      maxBatches: 1000,
    });
  });

  it.each([
    '0',
    '-1',
    '-0',
    '+30',
    'bogus',
    '30d',
    '1.5',
    '1e2',
    '0x10',
    ' ',
    '30 ',
    '30\n',
    '３０',
    'NaN',
    'Infinity',
    '36501',
    '9007199254740993',
  ])('rejects invalid retention days %j for both main and dead-letter env vars', (value) => {
    expect(() => parseWorkflowJobRetentionConfig({ WORKFLOW_JOB_RETENTION_DAYS: value })).toThrow(
      RangeError,
    );
    expect(() =>
      parseWorkflowJobRetentionConfig({ WORKFLOW_JOB_DEAD_LETTER_RETENTION_DAYS: value }),
    ).toThrow(RangeError);
  });

  it.each(['0', '-1', '5001', 'abc', '1.5', '100x'])('rejects invalid batch size %j', (value) => {
    expect(() =>
      parseWorkflowJobRetentionConfig({ WORKFLOW_JOB_CLEANUP_BATCH_SIZE: value }),
    ).toThrow(RangeError);
  });

  it.each(['0', '-1', '1001', 'abc', '2.5'])('rejects invalid max batches %j', (value) => {
    expect(() =>
      parseWorkflowJobRetentionConfig({ WORKFLOW_JOB_CLEANUP_MAX_BATCHES: value }),
    ).toThrow(RangeError);
  });

  it.each(['yes', 'no', '1', '0', 'TRUE', 'FALSE', ' '])(
    'rejects invalid purge dead-letter flag %j',
    (value) => {
      expect(() =>
        parseWorkflowJobRetentionConfig({ WORKFLOW_JOB_CLEANUP_PURGE_DEAD_LETTER: value }),
      ).toThrow(RangeError);
    },
  );

  it('computes UTC cutoff truncated down to whole seconds', () => {
    const now = new Date('2026-12-19T02:02:17.987Z');
    const cutoff30 = computeRetentionCutoff(now, 30);
    expect(cutoff30.toISOString()).toBe('2026-11-19T02:02:17.000Z');
    expect(toMysqlUtcDateTime(cutoff30)).toBe('2026-11-19 02:02:17');

    const cutoff7 = computeRetentionCutoff(new Date('2026-12-19T00:00:00.000Z'), 7);
    expect(cutoff7.toISOString()).toBe('2026-12-12T00:00:00.000Z');

    expect(() => computeRetentionCutoff(new Date('invalid'), 30)).toThrow(RangeError);
    expect(() => computeRetentionCutoff(now, 0)).toThrow(RangeError);
  });
});

describe('runWorkflowJobCleanup', () => {
  it.each([
    { ...defaultConfig, retentionDays: 0 },
    { ...defaultConfig, deadLetterRetentionDays: 36501 },
    { ...defaultConfig, batchSize: 0 },
    { ...defaultConfig, batchSize: 5001 },
    { ...defaultConfig, maxBatches: 0 },
    { ...defaultConfig, maxBatches: 1001 },
    { ...defaultConfig, purgeDeadLetter: 'true' as unknown as boolean },
  ])('rejects invalid programmatic config before touching the store', async (badConfig) => {
    const { store, selectExpiredCandidates } = createMockStore();
    await expect(runWorkflowJobCleanup(badConfig, { store })).rejects.toThrow();
    expect(selectExpiredCandidates).not.toHaveBeenCalled();
  });

  it('performs a clean no-op when no expired terminal rows exist', async () => {
    const { store, selectExpiredCandidates, findRetainedJobIds, deleteExpiredJobs } = createMockStore();
    const fixedNow = new Date('2026-12-19T02:00:00.456Z');
    const summary = await runWorkflowJobCleanup(defaultConfig, { store, now: () => fixedNow });

    expect(selectExpiredCandidates).toHaveBeenCalledTimes(3);
    expect(selectExpiredCandidates.mock.calls.map((c) => c[0])).toEqual([
      'completed',
      'cancelled',
      'dead_letter',
    ]);
    expect(findRetainedJobIds).not.toHaveBeenCalled();
    expect(deleteExpiredJobs).not.toHaveBeenCalled();
    expect(summary).toMatchObject({
      deleted: { completed: 0, cancelled: 0, dead_letter: 0 },
      retained: { completed: 0, cancelled: 0, dead_letter: 0 },
      totalDeleted: 0,
      totalRetained: 0,
      batchesExecuted: 0,
      hasMore: false,
      cutoffs: {
        completed: '2026-11-19T02:00:00.000Z',
        cancelled: '2026-11-19T02:00:00.000Z',
        dead_letter: '2026-11-19T02:00:00.000Z',
      },
    });
    expect(summary.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('skips dead_letter entirely when purgeDeadLetter is false', async () => {
    const { store, selectExpiredCandidates } = createMockStore();
    const fixedNow = new Date('2026-12-19T02:00:00.000Z');
    const summary = await runWorkflowJobCleanup(
      { ...defaultConfig, purgeDeadLetter: false },
      { store, now: () => fixedNow },
    );
    expect(selectExpiredCandidates.mock.calls.map((c) => c[0])).toEqual(['completed', 'cancelled']);
    expect(summary.cutoffs.dead_letter).toBeNull();
  });

  it('applies distinct cutoff timestamps when deadLetterRetentionDays differs', async () => {
    const { store, selectExpiredCandidates } = createMockStore();
    const fixedNow = new Date('2026-12-19T00:00:00.000Z');
    const summary = await runWorkflowJobCleanup(
      { ...defaultConfig, retentionDays: 10, deadLetterRetentionDays: 60 },
      { store, now: () => fixedNow },
    );
    expect(summary.cutoffs).toEqual({
      completed: '2026-12-09T00:00:00.000Z',
      cancelled: '2026-12-09T00:00:00.000Z',
      dead_letter: '2026-10-20T00:00:00.000Z',
    });
    expect((selectExpiredCandidates.mock.calls[0][1] as Date).toISOString()).toBe(
      '2026-12-09T00:00:00.000Z',
    );
    expect((selectExpiredCandidates.mock.calls[2][1] as Date).toISOString()).toBe(
      '2026-10-20T00:00:00.000Z',
    );
  });

  it('round-robins across terminal states and honors maxBatches without starving dead_letter', async () => {
    const rowsByState: Record<TerminalWorkflowState, WorkflowJobCandidate[]> = {
      completed: Array.from({ length: 10 }, (_, i) => ({
        id: `c-${String(i).padStart(2, '0')}`,
        jobType: 'analysis.recover',
        updatedAt: '2026-10-01 00:00:00',
      })),
      cancelled: [],
      dead_letter: Array.from({ length: 10 }, (_, i) => ({
        id: `d-${String(i).padStart(2, '0')}`,
        jobType: 'report.notify',
        updatedAt: '2026-10-01 00:00:00',
      })),
    };
    const { store } = createMockStore();
    vi.mocked(store.selectExpiredCandidates).mockImplementation(
      async (state, _cutoff, _now, limit, cursor) => {
        const list = rowsByState[state];
        const filtered = cursor
          ? list.filter(
              (r) => r.updatedAt > cursor.updatedAt || (r.updatedAt === cursor.updatedAt && r.id > cursor.id),
            )
          : list;
        return filtered.slice(0, limit);
      },
    );

    const summary = await runWorkflowJobCleanup(
      { ...defaultConfig, batchSize: 2, maxBatches: 4 },
      { store, now: () => new Date('2026-12-19T00:00:00.000Z') },
    );

    expect(summary.batchesExecuted).toBe(4);
    expect(summary.hasMore).toBe(true);
    expect(summary.deleted).toEqual({ completed: 4, cancelled: 0, dead_letter: 4 });
    expect(summary.totalDeleted).toBe(8);
  });

  it('retains guarded jobs, matches IDs case-insensitively, skips empty deletes, and advances cursor', async () => {
    const batch1: WorkflowJobCandidate[] = [
      { id: 'dl-protected-1', jobType: 'notification.deliver', updatedAt: '2026-10-01 00:00:00' },
      { id: 'dl-protected-2', jobType: 'report.notify', updatedAt: '2026-10-01 00:00:01' },
    ];
    const batch2: WorkflowJobCandidate[] = [
      { id: 'dl-delete-3', jobType: 'report.notify', updatedAt: '2026-10-01 00:00:02' },
    ];
    const { store, selectExpiredCandidates, findRetainedJobIds, deleteExpiredJobs } = createMockStore();
    selectExpiredCandidates.mockImplementation(async (state, _cutoff, _now, _limit, cursor) => {
      if (state !== 'dead_letter') return [];
      if (!cursor) return batch1;
      if (cursor.id === 'dl-protected-2') return batch2;
      return [];
    });
    findRetainedJobIds.mockImplementation(async (candidates) => {
      const set = new Set<string>();
      for (const c of candidates) {
        if (c.id.startsWith('dl-protected')) set.add(c.id.toUpperCase());
      }
      return set;
    });

    const summary = await runWorkflowJobCleanup(
      { ...defaultConfig, batchSize: 2, maxBatches: 5 },
      { store, now: () => new Date('2026-12-19T00:00:00.000Z') },
    );

    expect(summary.batchesExecuted).toBe(2);
    expect(summary.hasMore).toBe(false);
    expect(summary.deleted).toEqual({ completed: 0, cancelled: 0, dead_letter: 1 });
    expect(summary.retained).toEqual({ completed: 0, cancelled: 0, dead_letter: 2 });
    expect(deleteExpiredJobs).toHaveBeenCalledTimes(1);
    expect(deleteExpiredJobs.mock.calls[0][1]).toEqual(['dl-delete-3']);
  });

  it('aborts cleanly before deleting if signal aborts or assertOwned fails', async () => {
    const controller = new AbortController();
    const { store, selectExpiredCandidates, deleteExpiredJobs } = createMockStore();
    selectExpiredCandidates.mockImplementationOnce(async () => {
      controller.abort(new Error('STOP'));
      return [{ id: 'c-1', jobType: 'report.schedule', updatedAt: '2026-10-01 00:00:00' }];
    });

    await expect(
      runWorkflowJobCleanup(defaultConfig, {
        store,
        signal: controller.signal,
        now: () => new Date('2026-12-19T00:00:00.000Z'),
      }),
    ).rejects.toThrow('STOP');
    expect(deleteExpiredJobs).not.toHaveBeenCalled();

    const leaseError = new Error('WORKER_LEASE_LOST');
    const assertOwned = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(leaseError);
    selectExpiredCandidates.mockResolvedValueOnce([
      { id: 'c-2', jobType: 'report.schedule', updatedAt: '2026-10-01 00:00:00' },
    ]);
    await expect(
      runWorkflowJobCleanup(defaultConfig, {
        store,
        assertOwned,
        now: () => new Date('2026-12-19T00:00:00.000Z'),
      }),
    ).rejects.toBe(leaseError);
    expect(deleteExpiredJobs).not.toHaveBeenCalled();
  });
});

describe('MysqlWorkflowJobRetentionStore', () => {
  it('refuses non-terminal states before touching the pool', async () => {
    const query = vi.fn();
    const store = new MysqlWorkflowJobRetentionStore(() => ({ query }));
    const now = new Date('2026-12-19T00:00:00.000Z');
    const cutoff = computeRetentionCutoff(now, 30);

    for (const badState of ['queued', 'running', 'retry', 'failed', ''] as unknown as TerminalWorkflowState[]) {
      await expect(store.selectExpiredCandidates(badState, cutoff, now, 10)).rejects.toThrow(
        /non-terminal/i,
      );
      await expect(store.deleteExpiredJobs(badState, ['id-1'], cutoff, now)).rejects.toThrow(
        /non-terminal/i,
      );
    }
    expect(query).not.toHaveBeenCalled();
  });

  it('throws a stable error code when the pool is unavailable', async () => {
    const store = new MysqlWorkflowJobRetentionStore(() => null);
    const now = new Date('2026-12-19T00:00:00.000Z');
    await expect(
      store.selectExpiredCandidates('completed', computeRetentionCutoff(now, 30), now, 10),
    ).rejects.toThrow('WORKFLOW_JOB_CLEANUP_STORE_UNAVAILABLE');
  });

  it('skips all guard queries for unguarded job types and queries only present guarded types via text protocol', async () => {
    const query = vi.fn<(sql: string, values?: string[]) => Promise<[unknown, unknown?]>>(
      async () => [[], []],
    );
    const execute = vi.fn();
    const executor = { query, execute };
    const store = new MysqlWorkflowJobRetentionStore(() => executor);

    await store.findRetainedJobIds([
      { id: '1', jobType: 'analysis.recover', updatedAt: '2026-10-01 00:00:00' },
      { id: '2', jobType: 'report.schedule', updatedAt: '2026-10-01 00:00:00' },
    ]);
    expect(query).not.toHaveBeenCalled();

    query.mockResolvedValueOnce([[{ id: 'DEL-1' }], []]);
    query.mockResolvedValueOnce([[{ id: 'INV-1' }], []]);
    const retained = await store.findRetainedJobIds([
      { id: 'del-1', jobType: 'notification.deliver', updatedAt: '2026-10-01 00:00:00' },
      { id: 'del-2', jobType: 'report.notify', updatedAt: '2026-10-01 00:00:00' },
      { id: 'inv-1', jobType: 'investigation.execute', updatedAt: '2026-10-01 00:00:00' },
    ]);
    expect(query).toHaveBeenCalledTimes(2);
    expect(String(query.mock.calls[0][0])).toContain('notification_delivery_states');
    expect(String(query.mock.calls[0][0])).toContain("state IN ('sending', 'unknown')");
    expect(query.mock.calls[0][1]).toEqual(['del-1', 'del-2']);
    expect(String(query.mock.calls[1][0])).toContain('investigation_requests');
    expect(String(query.mock.calls[1][0])).toContain('LEFT JOIN agent_runs');
    expect(String(query.mock.calls[1][0])).toContain("ar.state = 'partial'");
    expect(query.mock.calls[1][1]).toEqual(['inv-1']);
    expect(retained).toEqual(new Set(['del-1', 'inv-1']));
    expect(execute).not.toHaveBeenCalled();
  });

  it('sorts and deduplicates IDs when deleting via query() and skips query for empty list', async () => {
    const query = vi.fn<(sql: string, values?: string[]) => Promise<[unknown, unknown?]>>(
      async () => [{ affectedRows: 2 }, []],
    );
    const execute = vi.fn();
    const executor = { query, execute };
    const store = new MysqlWorkflowJobRetentionStore(() => executor);
    const now = new Date('2026-12-19T00:00:00.000Z');
    const cutoff = computeRetentionCutoff(now, 30);

    expect(await store.deleteExpiredJobs('completed', [], cutoff, now)).toBe(0);
    expect(query).not.toHaveBeenCalled();

    expect(await store.deleteExpiredJobs('completed', ['b', 'a', 'b'], cutoff, now)).toBe(2);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][1]).toEqual([
      'a',
      'b',
      'completed',
      '2026-11-19 00:00:00',
      '2026-11-19 00:00:00',
      '2026-12-19 00:00:00',
    ]);
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('workflow_jobs cleanup scheduler lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    await stopWorkflowJobCleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('fails fast on invalid env or intervalMs before scheduling any timer or query', () => {
    const { store, selectExpiredCandidates } = createMockStore();
    expect(() =>
      startWorkflowJobCleanup({ store, env: { WORKFLOW_JOB_RETENTION_DAYS: '0' } }),
    ).toThrow(RangeError);
    expect(() => startWorkflowJobCleanup({ store, env: {}, intervalMs: 0 })).toThrow(RangeError);
    expect(selectExpiredCandidates).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not overlap ticks when a cleanup run is still in flight and stops cleanly', async () => {
    let finishFirst!: (rows: WorkflowJobCandidate[]) => void;
    const { store, selectExpiredCandidates } = createMockStore();
    selectExpiredCandidates.mockImplementationOnce(
      () => new Promise<WorkflowJobCandidate[]>((resolve) => { finishFirst = resolve; }),
    );

    startWorkflowJobCleanup({
      store,
      env: {},
      intervalMs: 1_000,
      now: () => new Date('2026-12-19T00:00:00.000Z'),
    });
    // Duplicate start is ignored.
    startWorkflowJobCleanup({ store, env: {}, intervalMs: 1_000 });
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(3_500);
    expect(selectExpiredCandidates).toHaveBeenCalledTimes(1);

    finishFirst([]);
    await vi.advanceTimersByTimeAsync(0);
    // Remaining 2 states for the first tick complete.
    expect(selectExpiredCandidates).toHaveBeenCalledTimes(3);

    // Next interval runs a second full tick.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(selectExpiredCandidates).toHaveBeenCalledTimes(6);

    await stopWorkflowJobCleanup();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('waits for an in-flight tick on stop and prevents subsequent batches', async () => {
    let resolveBatch!: (rows: WorkflowJobCandidate[]) => void;
    const { store, selectExpiredCandidates, deleteExpiredJobs } = createMockStore();
    selectExpiredCandidates.mockImplementationOnce(
      () => new Promise<WorkflowJobCandidate[]>((resolve) => { resolveBatch = resolve; }),
    );

    startWorkflowJobCleanup({ store, env: {}, intervalMs: 5_000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(selectExpiredCandidates).toHaveBeenCalledTimes(1);
    let stopped = false;
    const stopPromise = stopWorkflowJobCleanup().then(() => { stopped = true; });
    await Promise.resolve();
    expect(stopped).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    resolveBatch([{ id: 'after-stop', jobType: 'report.schedule', updatedAt: '2026-10-01 00:00:00' }]);
    await stopPromise;
    expect(stopped).toBe(true);
    expect(deleteExpiredJobs).not.toHaveBeenCalled();
  });

  it('clears the timer when the external startup signal aborts and logs only sanitized error codes', async () => {
    const external = new AbortController();
    const { store, selectExpiredCandidates } = createMockStore();
    selectExpiredCandidates.mockRejectedValueOnce(new Error('secret=super-private-token failed'));

    startWorkflowJobCleanup({
      store,
      env: {},
      intervalMs: 1_000,
      signal: external.signal,
    });
    await vi.advanceTimersByTimeAsync(0);

    const errorCalls = vi.mocked(console.error).mock.calls.map((args) => args.join(' '));
    expect(errorCalls.some((line) => line.includes('WORKFLOW_JOB_CLEANUP_FAILED'))).toBe(true);
    expect(errorCalls.some((line) => line.includes('super-private-token'))).toBe(false);

    // Structured error code is preserved without leaking raw message text.
    const codedError = Object.assign(new Error('sql password=hidden'), { code: 'ER_LOCK_DEADLOCK' });
    selectExpiredCandidates.mockRejectedValueOnce(codedError);
    await vi.advanceTimersByTimeAsync(1_000);
    const allErrors = vi.mocked(console.error).mock.calls.map((args) => args.join(' '));
    expect(allErrors.some((line) => line.includes('ER_LOCK_DEADLOCK'))).toBe(true);
    expect(allErrors.some((line) => line.includes('hidden'))).toBe(false);

    external.abort();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not register an interval timer if the external signal aborts synchronously during the initial tick', () => {
    const external = new AbortController();
    const { store, selectExpiredCandidates } = createMockStore();
    startWorkflowJobCleanup({
      store,
      env: {},
      intervalMs: 1_000,
      signal: external.signal,
      now: () => {
        external.abort();
        return new Date('2026-12-19T00:00:00.000Z');
      },
    });
    expect(vi.getTimerCount()).toBe(0);
    expect(selectExpiredCandidates).not.toHaveBeenCalled();
  });
});
