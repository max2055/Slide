import { afterEach, expect, it, vi } from 'vitest';
import { BoundedWorkflowRuntime, workflowConcurrency } from './bounded-worker.js';
import { MysqlWorkflowStore, type ClaimedJob, type WorkflowStore } from './worker-runtime.js';

const job = (type: string, resource: string): ClaimedJob => ({ id: `${type}:${resource}`, type, payload: { resource }, attempts: 1, maxAttempts: 3, fencingToken: 1 });
const defer = <T = void>() => { let resolve!: (v: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };
const claimFrom = (list: ClaimedJob[]) => async (_owner: string, _lease: number, filter?: { types: readonly string[]; exclude?: boolean }) => {
  const i = list.findIndex(j => !filter || (filter.exclude ? !filter.types.includes(j.type) : filter.types.includes(j.type)));
  return i < 0 ? null : list.splice(i, 1)[0];
};
function fixture(jobs: ClaimedJob[], concurrency = 3, heartbeat = async () => true, maxGeneral?: number) {
  const store: WorkflowStore = { claim: vi.fn(claimFrom(jobs)), heartbeat, complete: vi.fn(async () => true), fail: vi.fn(async () => true) };
  return { store, runtime: new BoundedWorkflowRuntime(store, 'test', concurrency, async j => [String(j.payload.resource)], maxGeneral) };
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it('starts independent notification and a second general job during a ten-second report, with per-worker exclusion', async () => {
  vi.useFakeTimers();
  const { store, runtime } = fixture([job('report.occurrence', 'a')], 3, async () => true, 3);
  const starts: string[] = [];
  const handler = async (j: ClaimedJob) => { starts.push(j.type); if (j.type === 'report.occurrence') await new Promise(r => setTimeout(r, 10000)); };
  const first = runtime.runOnce(handler);
  await vi.advanceTimersByTimeAsync(0);
  const claim = store.claim as ReturnType<typeof vi.fn>;
  claim.mockImplementation(claimFrom([job('notification.deliver', 'b'), job('investigation.execute', 'c')]));
  const tick = runtime.runOnce(handler);
  await vi.advanceTimersByTimeAsync(1000);
  expect(starts).toEqual(['report.occurrence', 'notification.deliver', 'investigation.execute']);
  expect(claim.mock.calls.filter(c => c[2]?.types?.includes('metrics.collect'))).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(9000); await Promise.all([first, tick]);
  expect(await runtime.shutdown()).toBe(true);
});

it('retains same-resource guard after lease loss and shutdown until a noncooperative handler settles', async () => {
  vi.useFakeTimers(); vi.spyOn(console, 'error').mockImplementation(() => {});
  const { runtime, store } = fixture([job('report.occurrence', 'a'), job('notification.deliver', 'a')], 3, async () => false, 3);
  const gate = defer(), starts: string[] = [];
  const run = runtime.runOnce(async j => { starts.push(j.type); if (j.type === 'report.occurrence') await gate.promise; });
  await vi.advanceTimersByTimeAsync(1500);
  expect(starts).toEqual(['report.occurrence']);
  const stop = runtime.shutdown(10); await vi.advanceTimersByTimeAsync(10);
  expect(await stop).toBe(false);
  await runtime.runOnce(async () => { throw new Error('must not start'); });
  expect(starts).toHaveLength(1);
  gate.resolve(); await run;
  expect(store.complete).not.toHaveBeenCalled();
  expect(await runtime.shutdown()).toBe(true);
});

it('falls back to one serial worker and rejects unsafe concurrency values', async () => {
  expect(workflowConcurrency({})).toBe(3);
  expect(workflowConcurrency({ WORKFLOW_CONCURRENCY: '1' })).toBe(1);
  expect(() => workflowConcurrency({ WORKFLOW_CONCURRENCY: '20' })).toThrow('WORKFLOW_CONCURRENCY_INVALID');
  const { runtime } = fixture([job('report.occurrence', 'a'), job('notification.deliver', 'b')], 1, async () => true, 3);
  const gate = defer(), starts: string[] = [];
  const first = runtime.runOnce(async j => { starts.push(j.type); await gate.promise; });
  await vi.waitFor(() => expect(starts).toHaveLength(1));
  await runtime.runOnce(async j => { starts.push(j.type); });
  expect(starts).toHaveLength(1);
  gate.resolve(); await first; await runtime.runOnce(async j => { starts.push(j.type); });
  expect(starts).toHaveLength(2); await runtime.shutdown();
});

it('filters atomic SQL claims by lane, avoids scan locks, and resolves authoritative resources', async () => {
  const execute = vi.fn(async (_sql: string, _values?: unknown[]) => [{ affectedRows: 0 }] as any);
  const store = new MysqlWorkflowStore(() => ({ execute }));
  await store.claim('lane', 30, { types: ['notification.deliver', 'report.notify'], exclude: false });
  expect(execute.mock.calls[0][0]).toContain('job_type IN (?, ?)');
  expect(execute.mock.calls[0][1]).toContain('notification.deliver');
  execute.mockResolvedValue([[{ instanceId: 9, type: 'health' }]] as any);
  expect(await store.resourcesFor({ ...job('report.occurrence', 'forged'), payload: { configId: 1, occurrenceAt: '2026-10-04T00:00:00Z', instanceId: 99 } })).toEqual(['instance:9']);
  expect(await store.resourcesFor({ ...job('notification.deliver', 'forged'), payload: { alertId: 1, channelId: 2 } })).toEqual(['instance:9']);
  expect(await store.resourcesFor(job('cron.execute', 'forged'))).toEqual(['*']);

  execute.mockReset().mockImplementation(async (sql: string) => [sql.startsWith('SELECT') ? [{ id: 'candidate', type: 'metrics.collect', payload: {}, attempts: 1, maxAttempts: 5, fencingToken: 1 }] : { affectedRows: 1 }] as any);
  await store.claim('owner', 30, { types: ['metrics.collect'], exclude: false });
  const update = execute.mock.calls.find(c => c[0].startsWith('UPDATE'))![0];
  expect(update).not.toContain('SELECT id FROM'); expect(update).toContain('WHERE id = ?');
});

it('gives a global waiter FIFO admission and reserves slots during uncancellable renewal', async () => {
  vi.useFakeTimers(); vi.spyOn(console, 'error').mockImplementation(() => {});
  const { runtime } = fixture([job('report.occurrence', 'a'), job('notification.deliver', '*'), job('metrics.collect', 'c')]);
  const starts: string[] = [], gate = defer();
  const run = runtime.runOnce(async j => { starts.push(j.type); if (j.type === 'report.occurrence') await gate.promise; });
  await vi.advanceTimersByTimeAsync(0); expect(starts).toEqual(['report.occurrence']);
  gate.resolve(); await run;
  expect(starts).toEqual(['report.occurrence', 'notification.deliver', 'metrics.collect']);
  expect(await runtime.shutdown()).toBe(true);

  const renewal = defer<boolean>(), starts2: string[] = [];
  const { runtime: rt2 } = fixture([job('report.occurrence', 'a'), job('analysis.dispatch', 'b')], 2, () => renewal.promise, 3);
  const run2 = rt2.runOnce(async j => { starts2.push(j.type); await new Promise(r => setTimeout(r, 1100)); });
  await vi.advanceTimersByTimeAsync(1500); await run2;
  await rt2.runOnce(async j => { starts2.push(j.type); });
  expect(starts2).toEqual(['report.occurrence']);
  const close = rt2.shutdown(10); await vi.advanceTimersByTimeAsync(10);
  expect(await close).toBe(false);
  renewal.resolve(true); await vi.advanceTimersByTimeAsync(0);
  expect(await rt2.shutdown()).toBe(true);
});
