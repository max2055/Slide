import { describe, expect, it, vi } from 'vitest';
import { createNotificationDispatchJob, NotificationDispatchReconciler, NotificationDispatchScheduler } from './notification-dispatch.js';

describe('NotificationDispatchScheduler', () => {
  it('uses one idempotency key per ten-second slot and enqueues independent per-channel jobs', async () => {
    const first = createNotificationDispatchJob(new Date('2026-07-19T00:00:01.000Z'));
    const restart = createNotificationDispatchJob(new Date('2026-07-19T00:00:09.999Z'));
    const next = createNotificationDispatchJob(new Date('2026-07-19T00:00:10.000Z'));
    expect(restart).toMatchObject({ id: first.id, idempotencyKey: first.idempotencyKey, type: 'notification.dispatch' });
    expect(next.idempotencyKey).not.toBe(first.idempotencyKey);
    expect(next.availableAt).toEqual(new Date('2026-07-19T00:00:10.000Z'));

    const runScheduler = async (store: any, routeAlert = (_a: any, c: any[]) => c) => {
      const jobs: any[] = [];
      await new NotificationDispatchScheduler(store, { routeAlert } as any, { enqueue: async (j: any) => { jobs.push(j); } }, () => 'job-id').enqueuePending();
      return jobs;
    };

    expect(await runScheduler({ getPendingAlerts: async () => [{ id: 7, level: 'critical' }], getEnabledChannels: async () => [{ id: 2 }, { id: 3 }] })).toEqual([
      expect.objectContaining({ type: 'notification.deliver', payload: { alertId: 7, channelId: 2 }, idempotencyKey: 'notification:7:2' }),
      expect.objectContaining({ type: 'notification.deliver', payload: { alertId: 7, channelId: 3 }, idempotencyKey: 'notification:7:3' }),
    ]);

    expect(await runScheduler({
      getPendingAlerts: async () => [{ id: 7, level: 'critical' }], getEnabledChannels: async () => [{ id: 2 }, { id: 3 }],
      hasSuccessfulDelivery: async (_a: number, ch: number) => ch === 2,
    })).toEqual([expect.objectContaining({ payload: { alertId: 7, channelId: 3 }, idempotencyKey: 'notification:7:3' })]);

    expect(await runScheduler({
      getPendingAlerts: async () => [{ id: 7, level: 'critical', created_at: new Date('2026-07-19T00:00:00.000Z') }],
      getEnabledChannels: async () => [{ id: 2, delivery_start_at: new Date('2026-07-19T00:01:00.000Z') }],
    })).toEqual([]);
  });
});

describe('NotificationDispatchReconciler (#396)', () => {
  it('recovers after five failed writes, coalesces overlap, reconciles restarts, and avoids caching cancelled repairs', async () => {
    const enqueue = vi.fn().mockRejectedValue(new Error('STORE_UNAVAILABLE'));
    const repair = new NotificationDispatchReconciler({ enqueue }), signal = new AbortController().signal;
    for (let i = 0; i < 5; i++) await expect(repair.ensure(signal, new Date(20_000))).rejects.toThrow('STORE_UNAVAILABLE');
    let release!: () => void;
    enqueue.mockImplementationOnce(() => new Promise<void>(r => { release = r; }));
    const first = repair.ensure(signal, new Date(20_000));
    expect(repair.ensure(signal, new Date(20_000))).toBe(first);
    release(); await first;
    await repair.ensure(signal, new Date(20_001));
    expect(enqueue).toHaveBeenCalledTimes(6);
    enqueue.mockResolvedValue(undefined);
    await new NotificationDispatchReconciler({ enqueue }).ensure(signal, new Date(20_002));
    expect(enqueue.mock.calls.at(-1)![0].idempotencyKey).toBe('notification-dispatch:2');
    const abort = new AbortController(); abort.abort();
    expect(() => repair.ensure(abort.signal, new Date(30_000))).toThrow();
    expect(enqueue).toHaveBeenCalledTimes(7);

    let release2!: () => void;
    const enqueue2 = vi.fn().mockImplementationOnce(() => new Promise<void>(r => { release2 = r; }));
    const repair2 = new NotificationDispatchReconciler({ enqueue: enqueue2 }), ctrl = new AbortController();
    const running = repair2.ensure(ctrl.signal, new Date(20_000));
    ctrl.abort(new Error('LEADER_STOPPED')); release2();
    await expect(running).rejects.toThrow('LEADER_STOPPED');
    await repair2.ensure(new AbortController().signal, new Date(20_000));
    expect(enqueue2).toHaveBeenCalledTimes(2);
    expect(enqueue2.mock.calls[0][0].idempotencyKey).toBe(enqueue2.mock.calls[1][0].idempotencyKey);
  });
});
