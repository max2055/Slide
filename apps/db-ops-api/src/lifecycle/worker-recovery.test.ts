import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkerRecovery } from './worker-recovery.js';
import type { WorkerStartup } from './worker-startup.js';

afterEach(() => vi.useRealTimers());
const deferred = <T>() => { let resolve!: (v: T) => void; return { promise: new Promise<T>(r => { resolve = r; }), resolve }; };

function fixture(owned = true) {
  let available = true, elected = owned, active = 0, maximum = 0;
  const leases: Array<{ acquire: ReturnType<typeof vi.fn>; renew: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn> }> = [];
  const probe = vi.fn(async () => available), close = vi.fn(async () => { active = 0; }), api = vi.fn(async () => {});
  const workers = vi.fn(async (_s: WorkerStartup) => { active++; maximum = Math.max(maximum, active); });
  const recovery = new WorkerRecovery({
    lease: () => {
      const lease = { acquire: vi.fn(async () => elected), renew: vi.fn(async () => { if (!available) throw Object.assign(new Error('transport'), { code: 'ECONNRESET' }); return true; }), release: vi.fn(async () => {}) };
      leases.push(lease); return lease;
    }, close, probe, delayMs: 100, maxDelayMs: 1_000, drainMs: 200, random: () => 1,
  });
  return { recovery, leases, probe, close, workers, api, offline: () => { available = false; }, online: () => { available = true; }, otherOwner: () => { elected = false; }, maximum: () => maximum };
}

describe('worker dependency recovery', () => {
  it('recovers outages without re-registering API, overlapping generations, or failing on renewal timeout', async () => {
    vi.useFakeTimers();
    const f = fixture(); await f.recovery.start(f.api, f.workers);
    const signals = [f.workers.mock.calls[0][0].signal];
    for (const duration of [1_000, 45_000, 1_000]) {
      f.offline();
      await Promise.allSettled([f.recovery.assertOwned(), f.recovery.assertOwned(), f.recovery.assertOwned()]);
      expect(f.recovery.ready).toBe(false);
      await vi.advanceTimersByTimeAsync(duration); f.online(); await vi.advanceTimersByTimeAsync(1_100);
      expect(f.recovery.ready).toBe(true); signals.push(f.workers.mock.calls.at(-1)![0].signal);
    }
    expect(new Set(signals).size).toBe(4);
    expect(signals.slice(0, -1).every(s => s.aborted)).toBe(true);
    expect(f.api).toHaveBeenCalledOnce(); expect(f.workers).toHaveBeenCalledTimes(4);
    expect(f.close).toHaveBeenCalledTimes(3); expect(f.maximum()).toBe(1);
    await f.recovery.stop();

    const t = fixture(); await t.recovery.start(t.api, t.workers);
    t.leases[0].renew.mockImplementation(async () => { throw new Error('WORKER_LEASE_TIMEOUT'); });
    await expect(t.recovery.assertOwned()).rejects.toThrow('WORKER_LEASE_TIMEOUT');
    await vi.advanceTimersByTimeAsync(1_100);
    expect(t.recovery.ready).toBe(true); expect(t.maximum()).toBe(1);
    await t.recovery.stop();
  });

  it('keeps initial standby and a recovering loser API-only without automatic promotion', async () => {
    vi.useFakeTimers();
    const standby = fixture(false); await standby.recovery.start(standby.api, standby.workers);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(standby.recovery.state).toBe('standby'); expect(standby.leases).toHaveLength(1);
    expect(standby.workers).not.toHaveBeenCalled(); await standby.recovery.stop();

    const f = fixture(); await f.recovery.start(f.api, f.workers);
    f.otherOwner(); f.recovery.degrade(); await vi.advanceTimersByTimeAsync(1_100);
    expect(f.recovery.state).toBe('standby');
    await vi.advanceTimersByTimeAsync(90_000);
    expect(f.leases).toHaveLength(2); expect(f.workers).toHaveBeenCalledOnce(); await f.recovery.stop();
  });

  it('blocks drain until close settles, never replaces failed close or schema mismatch, and handles shutdown during init/probe', async () => {
    vi.useFakeTimers();
    const blocked = fixture(), drain = deferred<void>();
    blocked.close.mockImplementation(async () => drain.promise);
    await blocked.recovery.start(blocked.api, blocked.workers); blocked.recovery.degrade();
    await vi.advanceTimersByTimeAsync(45_000);
    expect(blocked.recovery.state).toBe('blocked'); expect(blocked.recovery.reason).toBe('WORKER_DRAIN_BLOCKED');
    expect(blocked.probe).not.toHaveBeenCalled(); expect(blocked.leases).toHaveLength(1);
    drain.resolve(); await vi.advanceTimersByTimeAsync(1_000);
    expect(blocked.recovery.ready).toBe(true); await blocked.recovery.stop();

    const failed = fixture(); failed.close.mockRejectedValue(new Error('unsafe drain'));
    await failed.recovery.start(failed.api, failed.workers); failed.recovery.degrade();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(failed.recovery.reason).toBe('WORKER_DRAIN_FAILED'); expect(failed.leases).toHaveLength(1);
    await expect(failed.recovery.stop()).rejects.toThrow('unsafe drain');

    const schema = fixture(); schema.probe.mockRejectedValue(new Error('WORKER_SCHEMA_INCOMPATIBLE'));
    await schema.recovery.start(schema.api, schema.workers); schema.recovery.degrade();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(schema.recovery.reason).toBe('WORKER_SCHEMA_INCOMPATIBLE'); expect(schema.leases).toHaveLength(1);
    await schema.recovery.stop();

    const slow = fixture(), probe = deferred<boolean>(); slow.probe.mockImplementation(() => probe.promise);
    await slow.recovery.start(slow.api, slow.workers); slow.recovery.degrade();
    await vi.advanceTimersByTimeAsync(30_000); expect(slow.probe).toHaveBeenCalledOnce();
    const stop = slow.recovery.stop(); probe.resolve(true); await stop;
    await vi.advanceTimersByTimeAsync(90_000);
    expect(slow.recovery.state).toBe('stopping'); expect(slow.workers).toHaveBeenCalledOnce();

    const init = fixture();
    init.workers.mockRejectedValueOnce(Object.assign(new Error('server shutting down'), { code: 'ER_SERVER_SHUTDOWN' }));
    await init.recovery.start(init.api, init.workers); await vi.advanceTimersByTimeAsync(1_100);
    expect(init.recovery.ready).toBe(true); expect(init.close).toHaveBeenCalledOnce();
    expect(init.workers).toHaveBeenCalledTimes(2); expect(init.api).toHaveBeenCalledOnce(); expect(init.maximum()).toBe(1);
    await init.recovery.stop();
  });
});
