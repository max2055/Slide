import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkerStartup } from './worker-startup.js';

afterEach(() => vi.useRealTimers());
function setup(acquired = true) {
  const lease = { acquire: vi.fn(async () => acquired), renew: vi.fn(async () => true), release: vi.fn(async () => {}) };
  const close = vi.fn(async () => {});
  return { lease, close, startup: new WorkerStartup(lease, close) };
}

describe('startup lease lifecycle', () => {
  it('waits for late disposer on drain, disposes post-cancel arrivals, and cleans up init failures', async () => {
    const { startup } = setup();
    let arrive!: () => void, entered!: () => void;
    const init = new Promise<void>(r => { arrive = r; }), waiting = new Promise<void>(r => { entered = r; });
    const lateDispose = vi.fn(async () => {});
    const failed = expect(startup.start(async () => {}, () => startup.step(() => { entered(); return init; }, lateDispose))).rejects.toThrow('WORKER_STOPPED');
    await waiting;
    let drained = false; const stop = startup.drain().then(() => { drained = true; });
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(drained).toBe(false);
    arrive(); await stop; await failed;
    expect(lateDispose).toHaveBeenCalledOnce();

    vi.useFakeTimers();
    const { startup: s2, close: c2 } = setup(), dispose = vi.fn(async () => {});
    const fail2 = expect(s2.start(async () => {}, () => s2.step(() => new Promise<{ dispose: typeof dispose }>(r => setTimeout(() => r({ dispose }), 20_000)), res => res.dispose()).then(() => {}))).rejects.toThrow('WORKER_STOPPED');
    await vi.advanceTimersByTimeAsync(1); await s2.stop(); await fail2; await vi.advanceTimersByTimeAsync(21_000);
    expect(c2).toHaveBeenCalledOnce(); expect(dispose).toHaveBeenCalledOnce();

    const { startup: s3, close: c3, lease: l3 } = setup();
    await expect(s3.start(async () => {}, async () => { throw new Error('INIT_FAILED'); })).rejects.toThrow('INIT_FAILED');
    expect(c3).toHaveBeenCalledOnce(); expect(s3.ready).toBe(false); expect(l3.release).toHaveBeenCalledOnce();
  });

  it('renews through a 45s startup and keeps standby API-only without re-electing', async () => {
    vi.useFakeTimers();
    const { lease, startup } = setup();
    const start = startup.start(async () => { expect(lease.renew).toHaveBeenCalled(); }, async () => {
      await startup.step(() => new Promise(r => setTimeout(r, 45_000)));
      await startup.assertOwned();
    });
    await vi.advanceTimersByTimeAsync(46_000); await start;
    expect(lease.renew.mock.calls.length).toBeGreaterThanOrEqual(5); expect(startup.ready).toBe(true);
    await startup.stop();

    const { startup: standby, lease: sbLease } = setup(false);
    const api = vi.fn(async () => {}), workers = vi.fn(async () => {});
    await standby.start(api, workers); await vi.advanceTimersByTimeAsync(90_000);
    expect(api).toHaveBeenCalledOnce(); expect(workers).not.toHaveBeenCalled();
    expect(standby.ready).toBe(false); expect(sbLease.acquire).toHaveBeenCalledOnce();
    await standby.stop(); expect(sbLease.release).not.toHaveBeenCalled();
  });

  it.each(['lost', 'error', 'blocked'] as const)('cancels slow initialization and closes resources when renewal is %s', async failure => {
    vi.useFakeTimers();
    const { startup, lease, close } = setup(), sideEffect = vi.fn();
    const failed = expect(startup.start(async () => {}, async () => { await startup.step(() => new Promise(r => setTimeout(r, 45_000))); sideEffect(); })).rejects.toThrow('WORKER_LEASE');
    await vi.advanceTimersByTimeAsync(1);
    if (failure === 'lost') lease.renew.mockResolvedValue(false);
    if (failure === 'error') lease.renew.mockRejectedValue(new Error('private transport detail'));
    if (failure === 'blocked') lease.renew.mockImplementation(() => new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(16_000); await failed;
    expect(startup.signal.aborted).toBe(true); expect(startup.ready).toBe(false);
    expect(close).toHaveBeenCalledOnce(); expect(sideEffect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sideEffect).not.toHaveBeenCalled(); expect(lease.renew.mock.calls.length).toBe(2);
  });
});
