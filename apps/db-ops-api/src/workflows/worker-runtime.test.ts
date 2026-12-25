import { afterEach, describe, expect, it, vi } from 'vitest';
import { OutboxService } from './outbox-service.js';
import { MysqlWorkflowStore, WorkerRuntime, type ClaimedJob, type WorkflowStore } from './worker-runtime.js';
import { JobRegistry } from './job-registry.js';
import { StructuredLogEvidenceAdapter, platformLogs } from '../platform/structured-log-evidence-adapter.js';
import { createDeferred } from '../../tests/helpers/index.js';

const mkJob = (overrides: Partial<ClaimedJob> = {}): ClaimedJob => ({
  id: 'j1', type: 'fault.diagnose-unhealthy', payload: {}, attempts: 1, maxAttempts: 3, fencingToken: 1, ...overrides,
});

class SharedLeaseStore implements WorkflowStore {
  readonly heartbeatCalls: Array<{ workerId: string; fencingToken: number }> = [];
  private owner: string | null = null; private leaseExpiresAt = 0; private fencingToken = 0; private attempts = 0; private completed = false;
  async claim(workerId: string, leaseSeconds: number): Promise<ClaimedJob | null> {
    if (this.completed || (this.owner !== null && this.leaseExpiresAt > Date.now())) return null;
    this.owner = workerId; this.leaseExpiresAt = Date.now() + leaseSeconds * 1_000; this.fencingToken++; this.attempts++;
    return mkJob({ id: 'shared-job', attempts: this.attempts, fencingToken: this.fencingToken });
  }
  private owns(w: string, t: number) { return this.owner === w && this.fencingToken === t && this.leaseExpiresAt > Date.now(); }
  async heartbeat(_id: string, w: string, t: number, lease: number) { this.heartbeatCalls.push({ workerId: w, fencingToken: t }); if (!this.owns(w, t)) return false; this.leaseExpiresAt = Date.now() + lease * 1_000; return true; }
  async complete(_id: string, w: string, t: number) { if (!this.owns(w, t)) return false; this.completed = true; this.owner = null; return true; }
  async fail(job: ClaimedJob, w: string) { if (!this.owns(w, job.fencingToken)) return false; this.owner = null; return true; }
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('outbox & job registry', () => {
  it('rolls back outbox events with business tx and enforces typed job registry', async () => {
    const calls: string[] = [];
    const conn = { execute: async (sql: string) => { if (sql.startsWith('SELECT')) return [[{ id: 'persisted-event' }]]; calls.push('event'); }, beginTransaction: async () => { calls.push('begin'); }, commit: async () => { calls.push('commit'); }, rollback: async () => { calls.push('rollback'); }, release: () => { calls.push('release'); } };
    await expect(new OutboxService({ getConnection: async () => conn }).transaction(async (_c, append) => {
      await append({ eventType: 'report.ready', schemaVersion: 1, aggregateType: 'report', aggregateId: '1', aggregateVersion: 1, payload: {}, idempotencyKey: 'report:1' });
      throw new Error('rollback');
    })).rejects.toThrow('rollback');
    expect(calls).toEqual(['begin', 'event', 'rollback', 'release']);

    const registry = new JobRegistry(); let invoked = 0;
    registry.register('capacity.collect', async () => { invoked++; });
    await registry.execute(mkJob({ id: 'job', type: 'capacity.collect' }));
    expect(invoked).toBe(1);
    await expect(registry.execute(mkJob({ id: 'job', type: 'prompt.do-anything' }))).rejects.toThrow('WORKFLOW_HANDLER_UNSUPPORTED');
  });
});

describe('mysql workflow store', () => {
  it('reports bounded gauges, truncation, disabled analysis filter, wait times, idempotency, and lease reclaim', async () => {
    const exec1 = vi.fn(async (_sql: string, _values?: unknown[]) => [[{ jobType: 'report.schedule', queued: '2', retry: '1', scheduled: '1', ready: '3', running: '1', deadLetter: '4', expiredLeases: '1', oldestReadyWaitMs: '10000' }]] as any);
    expect(await new MysqlWorkflowStore(() => ({ execute: exec1 })).observeQueue()).toMatchObject({
      persistence: 'mysql', quality: 'good', gaps: [],
      types: [{ jobType: 'report.schedule', queued: 2, retry: 1, ready: 3, scheduled: 1, running: 1, deadLetter: 4, expiredLeases: 1, oldestReadyWaitMs: 10000 }],
    });
    expect(exec1.mock.calls[0][0]).toContain('GROUP BY job_type');

    const row = { jobType: 'test.job', queued: 1, retry: 0, ready: 1, scheduled: 0, running: 0, deadLetter: 0, expiredLeases: 0, oldestReadyWaitMs: null };
    const trunc = await new MysqlWorkflowStore(() => ({ execute: async () => [Array.from({ length: 101 }, () => row)] as any })).observeQueue();
    expect(trunc.types).toHaveLength(100); expect(trunc).toMatchObject({ quality: 'degraded', gaps: ['QUEUE_TYPES_TRUNCATED'] }); expect(trunc.types[0].oldestReadyWaitMs).toBeNull();

    vi.stubEnv('ANALYSIS_DISPATCH_ENABLED', 'false');
    try {
      const exec2 = vi.fn(async (_sql: string, _values?: unknown[]) => [[]] as any);
      await new MysqlWorkflowStore(() => ({ execute: exec2 })).observeQueue();
      expect(exec2.mock.calls[0][0]).toContain("job_type <> 'analysis.dispatch'");
    } finally { vi.unstubAllEnvs(); }

    const exec3 = vi.fn(async (sql: string) => [sql.startsWith('SELECT') ? [{ id: 'old', type: 'capacity.collect', payload: {}, attempts: 2, maxAttempts: 5, fencingToken: 9, queueWaitMs: '10345.5' }] : { affectedRows: 1 }] as any);
    expect((await new MysqlWorkflowStore(() => ({ execute: exec3 })).claim('owner', 30))?.queueWaitMs).toBe(10345.5);

    const stmts: string[] = [];
    const s4 = new MysqlWorkflowStore(() => ({ execute: async (sql) => { stmts.push(sql); return [{ affectedRows: 0 } as any]; } }));
    await s4.enqueue({ id: 'job-1', type: 'report.generate', schemaVersion: 1, payload: {}, idempotencyKey: 'occurrence:1' });
    expect(stmts[0]).toContain('ON DUPLICATE KEY UPDATE');
    await expect(s4.complete('job-1', 'worker-a', 2)).resolves.toBe(false);
    expect(stmts[1]).toContain('fencing_token = ?'); expect(stmts[1]).toContain('lease_expires_at > NOW()');

    const claimStmts: string[] = [];
    await new MysqlWorkflowStore(() => ({ execute: async (sql) => { claimStmts.push(sql); return [sql.startsWith('SELECT') ? [] : { affectedRows: 1 }] as any; } })).claim('worker-b', 30);
    expect(claimStmts[0]).toContain("state IN ('queued', 'retry', 'running')");

    const noAffect = vi.fn(async (sql: string) => [sql.startsWith('SELECT') ? [mkJob({ id: 'still-leased', type: 'report.generate', fencingToken: 7 })] : { affectedRows: 0 }] as any);
    await expect(new MysqlWorkflowStore(() => ({ execute: noAffect })).claim('worker-a', 30)).resolves.toBeNull();
    expect(noAffect).toHaveBeenCalledTimes(2);
  });

  it.each([{ rollbackFails: false, destroyFails: false }, { rollbackFails: true, destroyFails: false }, { rollbackFails: true, destroyFails: true }])(
    'P06 preserves claim error and disposes session (rollbackFails=$rollbackFails, destroyFails=$destroyFails)',
    async ({ rollbackFails, destroyFails }) => {
      const claimError = new Error('attempt write failed');
      const connection = {
        beginTransaction: vi.fn(), commit: vi.fn(),
        rollback: vi.fn(async () => { if (rollbackFails) throw new Error('rollback failed'); }),
        execute: vi.fn().mockResolvedValueOnce([{ affectedRows: 1 }]).mockResolvedValueOnce([{ affectedRows: 0 }]).mockRejectedValueOnce(claimError),
        release: vi.fn(), destroy: vi.fn(() => { if (destroyFails) throw new Error('close failed'); }),
      };
      const store = new MysqlWorkflowStore(() => ({ execute: vi.fn().mockResolvedValue([[{ id: 'report-job', type: 'report.occurrence' }]]), getConnection: async () => connection }));
      await expect(store.claim('report-worker', 30)).rejects.toBe(claimError);
      expect(connection.rollback).toHaveBeenCalledTimes(1); expect(connection.commit).not.toHaveBeenCalled();
      expect(connection.destroy).toHaveBeenCalledTimes(rollbackFails ? 1 : 0); expect(connection.release).toHaveBeenCalledTimes(rollbackFails ? 0 : 1);
    },
  );
});

describe('lease, fencing and dead letter', () => {
  it('measures wait/execution without payloads, reports fenced lease loss, dead-letters bounded failures, and prevents overlap', async () => {
    vi.useFakeTimers();
    const logs = new StructuredLogEvidenceAdapter();
    vi.spyOn(platformLogs, 'record').mockImplementation(i => logs.record(i));
    const timedJob = mkJob({ id: 'timed', type: 'report.schedule', payload: { secret: 'private-data' }, maxAttempts: 5, queueWaitMs: 2500 });
    const w1 = new WorkerRuntime({ claim: async () => timedJob, heartbeat: async () => true, complete: async () => true, fail: async () => true }, 'timed-worker');
    const r1 = w1.runOnce(async () => { await new Promise(r => setTimeout(r, 10000)); });
    await vi.advanceTimersByTimeAsync(10000); expect(await r1).toBe('completed');
    const groups = logs.query({ component: 'queue' }).groups;
    expect(groups).toContainEqual(expect.objectContaining({ eventType: 'job.wait', jobType: 'report.schedule', durationMs: 2500, count: 1 }));
    expect(groups).toContainEqual(expect.objectContaining({ eventType: 'job.completed', jobType: 'report.schedule', durationMs: 10000, count: 1 }));
    expect(JSON.stringify(groups)).not.toContain('private-data');
    vi.useRealTimers();

    const record = vi.spyOn(platformLogs, 'record');
    const fencedJob = mkJob({ id: 'fenced-failure', type: 'capacity.collect', attempts: 5, maxAttempts: 5 });
    expect(await new WorkerRuntime({ claim: async () => fencedJob, heartbeat: async () => true, complete: async () => true, fail: async () => false }, 'fenced-worker').runOnce(async () => { throw new Error('private'); })).toBe('retry');
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'job.lease_lost', jobType: 'capacity.collect', errorCode: 'WORKFLOW_LEASE_LOST' }));

    const dlJob = mkJob({ type: 'report.generate', attempts: 3, maxAttempts: 3, fencingToken: 2 });
    const wDl = new WorkerRuntime({ claim: async () => dlJob, heartbeat: async (_i, _o, t) => t === 2, complete: async (_i, _o, t) => t === 2, fail: async (_j, _o, _e, retryAt) => retryAt === null }, 'second-worker');
    await expect(wDl.runOnce(async () => { throw new Error('poison'); })).resolves.toBe('dead_letter');
    expect(await wDl.heartbeat({ ...dlJob, fencingToken: 1 })).toBe(false);

    const claim = vi.fn(async () => mkJob({ id: 'overlap' })), complete = vi.fn(async () => true), gate = createDeferred<void>(), handler = vi.fn(async () => gate.promise);
    const wOv = new WorkerRuntime({ claim, heartbeat: vi.fn(async () => true), complete, fail: vi.fn(async () => true) }, 'worker-overlap');
    const first = wOv.runOnce(handler);
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    const overlapping = wOv.runOnce(handler);
    gate.resolve();
    await expect(overlapping).resolves.toBe('running'); await expect(first).resolves.toBe('completed');
    expect(claim).toHaveBeenCalledTimes(1); expect(handler).toHaveBeenCalledTimes(1); expect(complete).toHaveBeenCalledTimes(1);
  });

  it('heartbeats long handlers, times out hung heartbeats cleanly, and computes retry backoff from failure time', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-08-10T00:00:00.000Z'));
    const store = new SharedLeaseStore(), g1 = createDeferred<void>(), h1 = vi.fn(async () => g1.promise), h2 = vi.fn(async () => {});
    const wA = new WorkerRuntime(store, 'worker-a', 3), wB = new WorkerRuntime(store, 'worker-b', 3);
    const runA = wA.runOnce(h1);
    await vi.advanceTimersByTimeAsync(0); expect(h1).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(4_000);
    await expect(wB.runOnce(h2)).resolves.toBe('idle'); expect(h2).not.toHaveBeenCalled(); expect(store.heartbeatCalls.length).toBeGreaterThanOrEqual(3);
    g1.resolve(); await expect(runA).resolves.toBe('completed'); expect(vi.getTimerCount()).toBe(0);

    const jobs: Array<ClaimedJob | null> = [mkJob({ id: 'hung-heartbeat', fencingToken: 5 }), null];
    const claim = vi.fn(async () => jobs.shift() ?? null), hb = createDeferred<boolean>(), complete = vi.fn(async () => true), fail = vi.fn(async () => true);
    const heartbeat = vi.fn(() => hb.promise), hGate = createDeferred<void>(), log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const wTo = new WorkerRuntime({ claim, heartbeat, complete, fail }, 'worker-timeout', 3);
    let runRes: any; const rTo = wTo.runOnce(async () => hGate.promise); void rTo.then(r => { runRes = r; });
    await vi.advanceTimersByTimeAsync(1_000); expect(heartbeat).toHaveBeenCalledTimes(1);
    hGate.resolve(); await vi.advanceTimersByTimeAsync(500);
    expect(runRes).toBe('retry'); await expect(rTo).resolves.toBe('retry');
    expect(complete).not.toHaveBeenCalled(); expect(fail).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
    const secondH = vi.fn(async () => {});
    await expect(wTo.runOnce(secondH)).resolves.toBe('running'); expect(claim).toHaveBeenCalledTimes(1); expect(secondH).not.toHaveBeenCalled();
    hb.reject(new Error('LATE_HEARTBEAT_FAILURE')); await vi.advanceTimersByTimeAsync(0);
    await expect(wTo.runOnce(secondH)).resolves.toBe('idle'); expect(claim).toHaveBeenCalledTimes(2); expect(log).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-12-13T10:00:00.000Z'));
    let capturedRetryAt: Date | null = null;
    const wBackoff = new WorkerRuntime({ claim: vi.fn(async () => mkJob({ id: 'long-fail-job', type: 'investigation.execute' })), heartbeat: vi.fn(async () => true), complete: vi.fn(async () => true), fail: vi.fn(async (_j, _w, _e, retryAt) => { capturedRetryAt = retryAt; return true; }) }, 'worker-backoff', 30);
    const rBo = wBackoff.runOnce(async () => { await new Promise(r => setTimeout(r, 10_000)); throw new Error('HANDLER_FAILED_AFTER_10S'); });
    await vi.advanceTimersByTimeAsync(10_000); await expect(rBo).resolves.toBe('retry');
    expect(capturedRetryAt!.getTime()).toBe(Date.parse('2026-12-13T10:00:11.000Z'));
  });

  it.each([['returns false', false, false], ['rejects', true, true]] as const)(
    'does not write terminal state when heartbeat %s',
    async (_label, heartbeatRejects, handlerRejects) => {
      vi.useFakeTimers();
      const heartbeat = vi.fn(async () => { if (heartbeatRejects) throw new Error('HEARTBEAT_UNAVAILABLE'); return false; });
      const complete = vi.fn(async () => true), fail = vi.fn(async () => true), gate = createDeferred<void>();
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const worker = new WorkerRuntime({ claim: vi.fn(async () => mkJob({ id: 'lost-lease', fencingToken: 4 })), heartbeat, complete, fail }, 'worker-lost', 3);
      const run = worker.runOnce(async () => { await gate.promise; if (handlerRejects) throw new Error('HANDLER_FAILED'); });
      await vi.advanceTimersByTimeAsync(1_000); gate.resolve();
      await expect(run).resolves.toBe('retry');
      expect(heartbeat).toHaveBeenCalledWith('lost-lease', 'worker-lost', 4, 3);
      expect(complete).not.toHaveBeenCalled(); expect(fail).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith('[WorkerRuntime] WORKFLOW_LEASE_LOST:lost-lease'); expect(vi.getTimerCount()).toBe(0);
    },
  );
});
