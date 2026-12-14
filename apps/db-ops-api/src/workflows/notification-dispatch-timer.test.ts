import { afterEach, expect, it, vi } from 'vitest';
import { WorkerStartup } from '../lifecycle/worker-startup.js';
import { BoundedWorkflowRuntime } from './bounded-worker.js';
import type { WorkflowStore } from './worker-runtime.js';
import { mountWorkflowTimer } from './notification-dispatch-timer-fixture.js';
import { deferred } from './delivery-test-recipients.js';

const lease = () => ({ acquire: async () => true, renew: async () => true, release: async () => {} });
const pending = (startup: WorkerStartup) => (startup as unknown as { pending: Set<unknown> }).pending.size;
afterEach(() => vi.useRealTimers());

it('R1: actual timer keeps polling independent lanes while one runtime lane is pending', async () => {
  vi.useFakeTimers();
  const held = deferred<void>();
  let generalClaims = 0, deliveries = 0, runtimeWaiters = 0, maxRuntimeWaiters = 0;
  const store: WorkflowStore = {
    claim: vi.fn(async (_id, _seconds, filter) => {
      const type = filter?.exclude ? 'database.logs.collect' : filter?.types.includes('report.notify') ? 'report.notify' : null;
      if (!type) return null;
      if (type === 'database.logs.collect' && ++generalClaims > 1) return null;
      return { id: `${type}-${deliveries}`, type, payload: {}, attempts: 1, maxAttempts: 5, fencingToken: 1 };
    }),
    heartbeat: async () => true, complete: async () => true, fail: async () => true,
  };
  const runtime = new BoundedWorkflowRuntime(store, 'timer-test', 2, async job => [job.type]);
  const run = runtime.runOnce.bind(runtime);
  vi.spyOn(runtime, 'runOnce').mockImplementation(async handler => {
    maxRuntimeWaiters = Math.max(maxRuntimeWaiters, ++runtimeWaiters);
    try { return await run(handler); } finally { runtimeWaiters--; }
  });
  const registry = { execute: vi.fn(async (job: { type: string }) => {
    if (job.type === 'database.logs.collect') await held.promise;
    else deliveries++;
  }) };
  const startup = new WorkerStartup(lease(), async () => { await runtime.shutdown(); });
  await startup.start(async () => {}, async () => {});
  const timer = mountWorkflowTimer(startup, runtime, registry);
  try {
    await vi.advanceTimersByTimeAsync(90_000);
    expect(generalClaims).toBe(1);
    expect(deliveries).toBe(90);
    expect(runtimeWaiters).toBe(1);
    expect(maxRuntimeWaiters).toBeLessThanOrEqual(2);
    expect(pending(startup)).toBe(0);
  } finally {
    timer.close(); held.resolve(); await startup.drain();
  }
});

it('keeps the shared workflow timer running and stops polling after shutdown', async () => {
  vi.useFakeTimers();
  const startup = new WorkerStartup(lease(), async () => {});
  const runtime = { runOnce: vi.fn(async () => 'idle' as const) };
  await startup.start(async () => {}, async () => {});
  const timer = mountWorkflowTimer(startup, runtime, { execute: vi.fn() }, console);
  try {
    await vi.advanceTimersByTimeAsync(12_000);
    expect(runtime.runOnce).toHaveBeenCalledTimes(12);
    expect(timer.ready()).toBe(true);
    await startup.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(runtime.runOnce).toHaveBeenCalledTimes(12);
  } finally { timer.close(); await startup.drain(); }
});
