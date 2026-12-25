import { afterEach, expect, it, vi } from 'vitest';
import { WorkerRuntime, type WorkflowStore } from './worker-runtime.js';
import { JobRegistry } from './job-registry.js';

const job = { id: 'cancel-job', type: 'test.effect', payload: {}, attempts: 1, maxAttempts: 3, fencingToken: 1 };
function setup(heartbeat: WorkflowStore['heartbeat']) {
  const store = { claim: vi.fn(async () => job), heartbeat, complete: vi.fn(async () => true), fail: vi.fn(async () => true) };
  return { store, worker: new WorkerRuntime(store, 'a', 3) };
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it.each(['false', 'error', 'timeout'])('propagates %s renewal cancellation through registry before another effect', async mode => {
  vi.useFakeTimers(); vi.spyOn(console, 'error').mockImplementation(() => {});
  const { store, worker } = setup(async () => {
    if (mode === 'error') throw new Error('offline');
    if (mode === 'timeout') return new Promise<boolean>(() => {});
    return false;
  });
  const registry = new JobRegistry(), effect = vi.fn();
  let signal: AbortSignal | undefined, release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  registry.register(job.type, async (_p, _j, ctx) => { signal = ctx?.signal; await gate; ctx?.signal.throwIfAborted(); effect(); });
  const run = worker.runOnce((c, ctx) => registry.execute(c, ctx));
  await vi.advanceTimersByTimeAsync(1500); release(); await run;
  expect(signal?.aborted).toBe(true); expect(effect).not.toHaveBeenCalled();
  expect(store.complete).not.toHaveBeenCalled(); expect(store.fail).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it('quarantines uncooperative handlers, guards shutdown vs pending claim, and bounds heartbeat timeouts', async () => {
  vi.useFakeTimers(); vi.spyOn(console, 'error').mockImplementation(() => {});
  let renew!: (v: boolean) => void, finish!: () => void, signal!: AbortSignal;
  const { worker, store } = setup(() => new Promise(r => { renew = r; }));
  const run = worker.runOnce(async (_j, ctx) => { signal = ctx.signal; await new Promise<void>(r => { finish = r; }); });
  await vi.advanceTimersByTimeAsync(1000);
  const closing = worker.shutdown(25); expect(signal.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(25); expect(await closing).toBe(false);
  expect(await worker.runOnce(async () => {})).toBe('cancelled');
  renew(true); finish();
  expect(await run).toBe('cancelled'); expect(await worker.shutdown()).toBe(true);
  expect(store.complete).not.toHaveBeenCalled(); expect(store.fail).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);

  let claim!: (v: typeof job) => void;
  const { worker: w2, store: s2 } = setup(async () => true);
  s2.claim.mockImplementation(() => new Promise(r => { claim = r; }));
  const handler = vi.fn(), r2 = w2.runOnce(handler), c2 = w2.shutdown();
  claim(job);
  expect(await r2).toBe('cancelled'); expect(await c2).toBe(true); expect(handler).not.toHaveBeenCalled();

  let renew3!: (v: boolean) => void;
  const { worker: w3, store: s3 } = setup(() => new Promise(r => { renew3 = r; }));
  const r3 = w3.runOnce(async (_j, { signal: sig }) => { await new Promise<void>(r => sig.addEventListener('abort', () => r(), { once: true })); });
  await vi.advanceTimersByTimeAsync(1500);
  expect(await r3).toBe('retry');
  for (let i = 0; i < 10; i++) expect(await w3.runOnce(async () => {})).toBe('running');
  expect(s3.claim).toHaveBeenCalledTimes(1); expect(vi.getTimerCount()).toBe(0);
  renew3(true); await vi.advanceTimersByTimeAsync(0);
  s3.claim.mockResolvedValue(null as any);
  expect(await w3.runOnce(async () => {})).toBe('idle');
});
