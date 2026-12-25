import { describe, expect, it, vi } from 'vitest';
import { databaseService } from '../database-service.js';
import { InstanceAccessLifecycle, instanceAccessLifecycle } from './instance-access-lifecycle.js';
import { InstanceRemovalService, MysqlInstanceRemovalStore, RemovalIntentUncommittedError, RemovalIntentUnknownError, type RemovalStore } from './instance-removal-service.js';
import mysql from 'mysql2/promise';
import dmdb from 'dmdb';
import { dbConnection } from '../db-connection.js';
import * as targetPolicy from '../security/database-target-policy.js';
import { CronManager } from '../cron/cron-manager.js';
import { cronAuthorityService } from '../cron/cron-authority.js';
import { createDeferred } from '../../tests/helpers/index.js';

const mkRuntime = () => ({ stopTasks: vi.fn(async () => {}), stopCollection: vi.fn(async () => {}), closeConnections: vi.fn(async () => {}) });
const mkStore = (overrides: Partial<RemovalStore> = {}): RemovalStore => ({
  begin: vi.fn(async () => 'deleting' as const), observe: vi.fn(async () => 'available' as const),
  detach: vi.fn(async () => {}), record: vi.fn(async () => {}), complete: vi.fn(async () => {}), ...overrides,
});
function fixture() {
  let state: 'available' | 'deleting' | 'deleted' = 'available';
  const access = new InstanceAccessLifecycle(async () => state === 'available');
  const store = mkStore({
    begin: vi.fn(async () => { state = state === 'deleted' ? state : 'deleting'; return state; }),
    observe: vi.fn(async () => state), complete: vi.fn(async () => { state = 'deleted'; }),
  });
  const runtime = mkRuntime();
  return { access, store, runtime, service: new InstanceRemovalService(store, access, runtime, 20) };
}

describe('instance connection cleanup', () => {
  it('attempts every driver even when the first close fails and retains only failed handles', async () => {
    const service = new (databaseService.constructor as any)();
    const pool = { end: vi.fn().mockRejectedValue(new Error('injected failure')) };
    const pgClient = { end: vi.fn().mockResolvedValue(undefined) };
    const oracleConnection = { close: vi.fn().mockResolvedValue(undefined) };
    const oraclePool = { close: vi.fn().mockResolvedValue(undefined) };
    const dmConnection = { close: vi.fn().mockResolvedValue(undefined) };
    (service as any).connections.set(9, { id: 9, pool, pgClient, oracleConnection, oraclePool, dmConnection, connected: true });
    await expect(service.removeConnection(9)).rejects.toThrow();
    expect(pgClient.end).toHaveBeenCalledOnce(); expect(oracleConnection.close).toHaveBeenCalledOnce();
    expect(oraclePool.close).toHaveBeenCalledOnce(); expect(dmConnection.close).toHaveBeenCalledOnce();
    pool.end.mockResolvedValue(undefined);
    await service.removeConnection(9);
    expect(pgClient.end).toHaveBeenCalledOnce(); expect(service.getConnection(9)).toBeNull();
  });
});

describe('instance removal lifecycle', () => {
  const unavailable = { success: false, state: 'deleting', statusCode: 503, error: 'INSTANCE_CLEANUP_UNAVAILABLE' };

  it.each([
    ['deleted', { success: true, state: 'deleted' }], ['available', unavailable], ['deleting', unavailable], [null, unavailable],
  ] as const)('without cleanup runtime returns expected result for state %s without writing', async (state, expected) => {
    const { access, store } = fixture();
    vi.mocked(store.observe).mockResolvedValue(state);
    expect(await new InstanceRemovalService(store, access).remove(8)).toEqual(expected);
    expect(store.observe).toHaveBeenCalledExactlyOnceWith(8);
    expect(store.begin).not.toHaveBeenCalled(); expect(store.detach).not.toHaveBeenCalled();
    expect(store.record).not.toHaveBeenCalled(); expect(store.complete).not.toHaveBeenCalled();
    expect(access.isRevoked(8)).toBe(false);
  });

  it('without cleanup runtime keeps returning unavailable when state read fails', async () => {
    const { access, store } = fixture();
    vi.mocked(store.observe).mockRejectedValue(new Error('store unavailable'));
    expect(await new InstanceRemovalService(store, access).remove(8)).toEqual(unavailable);
    expect(store.observe).toHaveBeenCalledExactlyOnceWith(8); expect(store.begin).not.toHaveBeenCalled(); expect(access.isRevoked(8)).toBe(false);
  });

  it('fences before persisting intent, continues after driver failure, and never acknowledges on tombstone failure', async () => {
    const f = fixture();
    f.store.begin = vi.fn(async () => { await expect(f.access.assertAvailable(8)).rejects.toThrow('INSTANCE_REMOVED'); expect(f.runtime.closeConnections).not.toHaveBeenCalled(); return 'deleting' as const; });
    expect(await f.service.remove(8)).toEqual({ success: true, state: 'deleted' });
    expect(f.store.complete).toHaveBeenCalledOnce();

    const f2 = fixture();
    f2.runtime.closeConnections.mockRejectedValueOnce(new Error('secret-bearing remote error'));
    expect(await f2.service.remove(8)).toMatchObject({ success: false, state: 'deleting', reasons: ['CONNECTION_CLEANUP_PENDING'] });
    expect(f2.store.detach).toHaveBeenCalled(); expect(f2.store.complete).not.toHaveBeenCalled();
    await expect(f2.access.assertAvailable(8)).rejects.toThrow('INSTANCE_REMOVED');
    expect(await f2.service.remove(8)).toEqual({ success: true, state: 'deleted' });
    expect(await f2.service.remove(8)).toEqual({ success: true, state: 'deleted' });

    const f3 = fixture();
    vi.mocked(f3.store.complete).mockRejectedValueOnce(new Error('injected commit failure'));
    expect(await f3.service.remove(8)).toMatchObject({ success: false, reasons: ['TOMBSTONE_COMMIT_FAILED'] });
    expect(await f3.service.remove(8)).toMatchObject({ success: true });
  });

  it('coalesces concurrent requests, drains in-flight work, and guards driver handles across lifecycles', async () => {
    const f = fixture(), d = createDeferred<void>();
    const op = f.access.track(8, () => d.promise);
    const first = f.service.remove(8);
    expect(f.service.remove(8)).toBe(first);
    expect(await first).toMatchObject({ success: false, reasons: ['INFLIGHT_CLEANUP_PENDING'] });
    d.resolve(); await op;
    expect(await f.service.remove(8)).toMatchObject({ success: true });

    const access = new InstanceAccessLifecycle(async () => true);
    const query = vi.fn(async () => []);
    const borrowed = access.guardDriver(8, { query });
    await borrowed.query(); access.revoke(8);
    await expect(borrowed.query()).rejects.toThrow('INSTANCE_REMOVED');
    expect(query).toHaveBeenCalledOnce();

    const dValid = createDeferred<boolean>();
    const delayed = new InstanceAccessLifecycle(() => dValid.promise);
    const attempt = delayed.assertAvailable(8);
    delayed.revoke(8); dValid.resolve(true);
    await expect(attempt).rejects.toThrow('INSTANCE_REMOVED');

    const dConn = createDeferred<unknown>(), started = createDeferred<void>();
    const client = { close: vi.fn(async () => {}).mockRejectedValueOnce(new Error('injected close failure')) };
    const pool = access.guardDriver(9, { getConnection: () => { started.resolve(); return dConn.promise; } });
    const pending = pool.getConnection();
    await started.promise;
    access.revoke(9); dConn.resolve(client);
    await expect(pending).rejects.toThrow();
    await access.closeTemporary(9);
    expect(client.close).toHaveBeenCalledTimes(2);

    let available = true;
    const firstL = new InstanceAccessLifecycle(async () => available), secondL = new InstanceAccessLifecycle(async () => available);
    const q2 = vi.fn(async () => []);
    const h2 = secondL.guardDriver(8, { query: q2 });
    await h2.query(); firstL.revoke(8); available = false;
    await expect(h2.query()).rejects.toThrow('INSTANCE_REMOVED');
    expect(secondL.signal(8).aborted).toBe(true); expect(q2).toHaveBeenCalledOnce();
  });

  it('rejects old fallback configs, retries temporary socket cleanup, and handles late mysql/dameng connectors', async () => {
    instanceAccessLifecycle.revoke(900001);
    const fakeCfg = { host: '127.0.0.1', port: 1, user: 'fake', password: 'fake', db_type: 'mysql' as const };
    expect(await databaseService.reconnect(900001, 'old', fakeCfg)).toBe(false);
    expect(await databaseService.addConnection(900001, 'old', fakeCfg)).toBe(false);

    const f = fixture();
    const close = vi.fn(async () => {}).mockRejectedValueOnce(new Error('socket close failed'));
    f.access.ownTemporary(8, close);
    expect(await f.service.remove(8)).toMatchObject({ success: false, reasons: ['TEMPORARY_CONNECTION_CLEANUP_PENDING'] });
    expect(f.store.complete).not.toHaveBeenCalled();
    expect(await f.service.remove(8)).toMatchObject({ success: true });
    expect(close).toHaveBeenCalledTimes(2);

    const service = new (databaseService.constructor as any)();
    const started = createDeferred<void>(), connD = createDeferred<unknown>();
    const handle = { ping: vi.fn(async () => {}), release: vi.fn() };
    const pool = { getConnection: vi.fn(() => { started.resolve(); return connD.promise; }), end: vi.fn(async () => {}) };
    const create = vi.spyOn(mysql, 'createPool').mockReturnValue(pool as any);
    const control = vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute: async () => [[]] } as any);
    const policy = vi.spyOn(targetPolicy, 'authorizeDatabaseTarget').mockResolvedValue({ address: '127.0.0.1', port: 1 } as any);
    try {
      const opening = service.addConnection(900002, 'late', fakeCfg);
      await started.promise; instanceAccessLifecycle.revoke(900002); connD.resolve(handle);
      expect(await opening).toBe(false);
      expect(pool.end).toHaveBeenCalledOnce(); expect(handle.release).toHaveBeenCalledOnce();
      expect(handle.ping).not.toHaveBeenCalled(); expect(service.getConnection(900002)).toBeNull();
    } finally { create.mockRestore(); policy.mockRestore(); control.mockRestore(); }

    vi.useFakeTimers();
    const dmSvc = new (databaseService.constructor as any)(), dmD = createDeferred<unknown>();
    const dmHandle = { close: vi.fn(async () => {}).mockRejectedValueOnce(new Error('injected close failure')) };
    const dmCreate = vi.spyOn(dmdb, 'getConnection').mockImplementation(() => dmD.promise as any);
    const dmPolicy = vi.spyOn(targetPolicy, 'authorizeDatabaseTarget').mockResolvedValue({ address: '127.0.0.1', port: 1 } as any);
    const dmErr = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const opening = dmSvc.addConnection(900003, 'late-dm', { ...fakeCfg, db_type: 'dameng' });
      await vi.advanceTimersByTimeAsync(10_001);
      expect(await opening).toBe(false);
      instanceAccessLifecycle.revoke(900003); dmD.resolve(dmHandle);
      await instanceAccessLifecycle.drain(900003); expect(dmHandle.close).toHaveBeenCalledOnce();
      await instanceAccessLifecycle.closeTemporary(900003); expect(dmHandle.close).toHaveBeenCalledTimes(2);
    } finally { dmCreate.mockRestore(); dmPolicy.mockRestore(); dmErr.mockRestore(); vi.useRealTimers(); }
  });

  it('handles missing IDs, uncommitted/unknown intent receipts, and unresolved fence precedence', async () => {
    const f = fixture();
    vi.mocked(f.store.begin).mockResolvedValue(null);
    expect(await f.service.remove(800)).toMatchObject({ success: false, statusCode: 404 });
    expect(f.access.isRevoked(800)).toBe(false);

    const f2 = fixture(), sig = f2.access.signal(8), dOp = createDeferred<void>();
    const op = f2.access.track(8, () => dOp.promise);
    vi.mocked(f2.store.begin).mockImplementation(async () => { throw new RemovalIntentUncommittedError(new Error('rolled back')); });
    expect(await f2.service.remove(8)).toMatchObject({ success: false, statusCode: 503, error: 'INSTANCE_REMOVAL_INTENT_FAILED' });
    expect(f2.access.isRevoked(8)).toBe(false); expect(sig.aborted).toBe(false);
    await expect(f2.access.assertAvailable(8)).resolves.toBeUndefined(); expect(f2.runtime.stopTasks).not.toHaveBeenCalled();
    dOp.resolve(); await op;
    vi.mocked(f2.store.begin).mockImplementation(async () => 'deleting');
    expect(await f2.service.remove(8)).toEqual({ success: true, state: 'deleted' });
    expect(f2.access.isRevoked(8)).toBe(true); expect(sig.aborted).toBe(true);

    const f3 = fixture();
    vi.mocked(f3.store.begin).mockImplementation(async () => { throw new RemovalIntentUnknownError(new Error('receipt lost')); });
    vi.mocked(f3.store.observe).mockResolvedValueOnce('available');
    expect(await f3.service.remove(8)).toMatchObject({ statusCode: 503, error: 'INSTANCE_REMOVAL_INTENT_FAILED' });
    expect(f3.access.isRevoked(8)).toBe(false); expect(f3.runtime.stopTasks).not.toHaveBeenCalled();
    vi.mocked(f3.store.observe).mockRejectedValueOnce(new Error('verify failed'));
    expect(await f3.service.remove(8)).toMatchObject({ statusCode: 503 });
    expect(f3.access.isRevoked(8)).toBe(true); await expect(f3.access.assertAvailable(8)).rejects.toThrow('INSTANCE_REMOVED');
    vi.mocked(f3.store.observe).mockResolvedValueOnce('deleting');
    expect(await f3.service.remove(8)).toEqual({ success: true, state: 'deleted' }); expect(f3.store.complete).toHaveBeenCalledOnce();
  });

  it('retains unresolved fences across failed verifications, refused connections, and older/newer token races', async () => {
    const access = new InstanceAccessLifecycle(async () => true), runtime = mkRuntime();
    const store = mkStore({ begin: vi.fn(async () => { throw new RemovalIntentUnknownError(new Error('receipt lost')); }), observe: vi.fn(async () => { throw new Error('verify down'); }) });
    const service = new InstanceRemovalService(store, access, runtime, 20);
    expect(await service.remove(8)).toMatchObject({ statusCode: 503, error: 'INSTANCE_REMOVAL_INTENT_FAILED' });
    expect(store.observe).toHaveBeenCalledOnce(); expect(access.isRevoked(8)).toBe(true);

    vi.mocked(store.begin).mockRejectedValueOnce(new RemovalIntentUncommittedError(new Error('connection refused')));
    expect(await service.remove(8)).toMatchObject({ statusCode: 503, error: 'INSTANCE_REMOVAL_INTENT_FAILED' });
    expect(store.observe).toHaveBeenCalledTimes(2); expect(access.isRevoked(8)).toBe(true);
    await expect(access.assertAvailable(8)).rejects.toThrow('INSTANCE_REMOVED'); expect(runtime.stopTasks).not.toHaveBeenCalled();

    vi.mocked(store.begin).mockRejectedValueOnce(new RemovalIntentUncommittedError(new Error('rolled back')));
    vi.mocked(store.observe).mockResolvedValueOnce('available');
    expect(await service.remove(8)).toMatchObject({ statusCode: 503, error: 'INSTANCE_REMOVAL_INTENT_FAILED' });
    expect(access.isRevoked(8)).toBe(false); await expect(access.assertAvailable(8)).resolves.toBeUndefined();

    vi.mocked(store.begin).mockResolvedValueOnce('deleting');
    expect(await service.remove(8)).toEqual({ success: true, state: 'deleted' }); expect(access.isRevoked(8)).toBe(true);

    const a2 = new InstanceAccessLifecycle(async () => true), r2 = mkRuntime(), dObs = createDeferred<'available'>();
    const older = mkStore({ begin: vi.fn(async () => { throw new RemovalIntentUnknownError(new Error('receipt lost')); }), observe: vi.fn(() => dObs.promise) });
    const pending = new InstanceRemovalService(older, a2, r2, 20).remove(8);
    await vi.waitFor(() => expect(older.observe).toHaveBeenCalledOnce());
    a2.hold(8); dObs.resolve('available');
    expect(await pending).toMatchObject({ statusCode: 503 }); expect(a2.isRevoked(8)).toBe(true);

    const newer = mkStore({ begin: vi.fn(async () => { throw new RemovalIntentUncommittedError(new Error('connection refused')); }), observe: vi.fn(async () => { throw new Error('verify down'); }) });
    a2.retainUnresolved(8, a2.hold(8));
    expect(await new InstanceRemovalService(newer, a2, r2, 20).remove(8)).toMatchObject({ statusCode: 503 });
    expect(newer.observe).toHaveBeenCalledOnce(); expect(a2.isRevoked(8)).toBe(true);
    await expect(a2.assertAvailable(8)).rejects.toThrow('INSTANCE_REMOVED'); expect(r2.stopTasks).not.toHaveBeenCalled();
  });

  it('keeps unclassified intent fenced until verification succeeds and clears only on verified available/missing', async () => {
    const access = new InstanceAccessLifecycle(async () => true), runtime = mkRuntime(), store = mkStore();
    const service = new InstanceRemovalService(store, access, runtime, 20);
    for (const [err, expectedCalls] of [
      [new Error('unclassified'), 1],
      [new RemovalIntentUncommittedError(new Error('connection refused')), 2],
      [new RemovalIntentUncommittedError(new Error('rolled back')), 3],
    ] as const) {
      vi.mocked(store.begin).mockRejectedValueOnce(err); vi.mocked(store.observe).mockRejectedValueOnce(new Error('verify failed'));
      expect(await service.remove(8)).toMatchObject({ statusCode: 503, error: 'INSTANCE_REMOVAL_INTENT_FAILED' });
      expect(store.observe).toHaveBeenCalledTimes(expectedCalls); expect(access.isRevoked(8)).toBe(true);
    }
    await expect(access.assertAvailable(8)).rejects.toThrow('INSTANCE_REMOVED');

    vi.mocked(store.begin).mockResolvedValueOnce(null); vi.mocked(store.observe).mockRejectedValueOnce(new Error('verify failed'));
    expect(await service.remove(8)).toMatchObject({ success: false, statusCode: 404, error: 'INSTANCE_NOT_FOUND' });
    expect(store.observe).toHaveBeenCalledTimes(4); expect(access.isRevoked(8)).toBe(true); expect(runtime.stopTasks).not.toHaveBeenCalled();

    vi.mocked(store.begin).mockImplementationOnce(async () => { access.retainUnresolved(8, access.hold(8)); return null; });
    vi.mocked(store.observe).mockResolvedValueOnce(null);
    expect(await service.remove(8)).toMatchObject({ statusCode: 404, error: 'INSTANCE_NOT_FOUND' });
    expect(access.isRevoked(8)).toBe(true); expect(access.unresolvedSnapshot(8).length).toBeGreaterThan(0);

    vi.mocked(store.begin).mockRejectedValueOnce(new RemovalIntentUncommittedError(new Error('rolled back')));
    vi.mocked(store.observe).mockResolvedValueOnce('available');
    expect(await service.remove(8)).toMatchObject({ statusCode: 503, error: 'INSTANCE_REMOVAL_INTENT_FAILED' });
    expect(access.isRevoked(8)).toBe(false); expect(access.unresolvedSnapshot(8)).toEqual([]);
    await expect(access.assertAvailable(8)).resolves.toBeUndefined();

    vi.mocked(store.begin).mockRejectedValueOnce(new Error('unclassified')); vi.mocked(store.observe).mockResolvedValueOnce(null);
    expect(await service.remove(9)).toMatchObject({ statusCode: 503, error: 'INSTANCE_REMOVAL_INTENT_FAILED' });
    expect(access.isRevoked(9)).toBe(false); await expect(access.assertAvailable(9)).resolves.toBeUndefined();

    vi.mocked(store.begin).mockRejectedValueOnce(new Error('unclassified')); vi.mocked(store.observe).mockRejectedValueOnce(new Error('verify failed'));
    expect(await service.remove(11)).toMatchObject({ statusCode: 503, error: 'INSTANCE_REMOVAL_INTENT_FAILED' });
    expect(access.isRevoked(11)).toBe(true);
    vi.mocked(store.begin).mockResolvedValueOnce(null); vi.mocked(store.observe).mockResolvedValueOnce(null);
    expect(await service.remove(11)).toMatchObject({ success: false, statusCode: 404, error: 'INSTANCE_NOT_FOUND' });
    expect(access.isRevoked(11)).toBe(false); await expect(access.assertAvailable(11)).resolves.toBeUndefined();

    vi.mocked(store.begin).mockRejectedValueOnce(new Error('unclassified')); vi.mocked(store.observe).mockResolvedValueOnce('deleting');
    expect(await service.remove(10)).toEqual({ success: true, state: 'deleted' });
    expect(access.isRevoked(10)).toBe(true); expect(store.complete).toHaveBeenCalledOnce(); expect(runtime.stopTasks).toHaveBeenCalledOnce();
  });

  it('protects newer fences, concurrent attempts, tombstones, and Cron cleanup ownership', async () => {
    const f = fixture();
    vi.mocked(f.store.begin).mockImplementation(async () => { f.access.revoke(8); throw new RemovalIntentUncommittedError(new Error('old attempt')); });
    expect(await f.service.remove(8)).toMatchObject({ statusCode: 503 });
    expect(f.access.isRevoked(8)).toBe(true); expect(f.access.signal(8).aborted).toBe(true);

    const later = fixture();
    vi.mocked(later.store.begin).mockImplementation(async () => { throw new RemovalIntentUnknownError(); });
    vi.mocked(later.store.observe).mockImplementation(async () => { later.access.revoke(8); return 'available'; });
    expect(await later.service.remove(8)).toMatchObject({ statusCode: 503 }); expect(later.access.isRevoked(8)).toBe(true);

    const fConc = fixture(), dBegin = createDeferred<'deleting'>();
    vi.mocked(fConc.store.begin).mockImplementation(() => dBegin.promise);
    const first = fConc.service.remove(8);
    expect(fConc.service.remove(8)).toBe(first); expect(fConc.store.begin).toHaveBeenCalledOnce();
    dBegin.resolve('deleting'); expect(await first).toEqual({ success: true, state: 'deleted' });
    vi.mocked(fConc.store.begin).mockImplementation(async () => { fConc.access.revoke(800); return null; });
    expect(await fConc.service.remove(800)).toMatchObject({ success: false, statusCode: 404 }); expect(fConc.access.isRevoked(800)).toBe(true);

    const fInFlight = fixture(), dTrack = createDeferred<void>();
    const op = fInFlight.access.track(800, () => dTrack.promise);
    vi.mocked(fInFlight.store.begin).mockResolvedValue(null);
    expect(await fInFlight.service.remove(800)).toMatchObject({ statusCode: 404 }); expect(fInFlight.access.isRevoked(800)).toBe(true);
    dTrack.resolve(); await op;

    const fTomb = fixture();
    vi.mocked(fTomb.store.begin).mockResolvedValue('deleted');
    fTomb.runtime.stopTasks.mockRejectedValue(new Error('cleanup down'));
    expect(await fTomb.service.remove(8)).toEqual({ success: true, state: 'deleted' });
    expect(fTomb.runtime.stopTasks).not.toHaveBeenCalled(); expect(fTomb.store.detach).not.toHaveBeenCalled();
    expect(fTomb.store.record).not.toHaveBeenCalled(); expect(fTomb.store.complete).not.toHaveBeenCalled();
    await expect(fTomb.access.assertAvailable(8)).rejects.toThrow('INSTANCE_REMOVED');

    const fDone = fixture();
    fDone.runtime.stopTasks.mockRejectedValue(new Error('cleanup down'));
    vi.mocked(fDone.store.observe).mockResolvedValue('deleted');
    expect(await fDone.service.remove(8)).toEqual({ success: true, state: 'deleted' });
    expect(fDone.store.record).not.toHaveBeenCalled(); expect(fDone.store.complete).not.toHaveBeenCalled(); expect(fDone.access.isRevoked(8)).toBe(true);

    const fDrain = fixture(), dDrain = createDeferred<void>();
    const opDrain = fDrain.access.track(8, () => dDrain.promise);
    expect(await fDrain.service.remove(8)).toMatchObject({ success: false, state: 'deleting', reasons: ['INFLIGHT_CLEANUP_PENDING'] });
    expect(fDrain.access.isRevoked(8)).toBe(true); await expect(fDrain.access.assertAvailable(8)).rejects.toThrow('INSTANCE_REMOVED');
    dDrain.resolve(); await opDrain;

    const ready = createDeferred<void>(), completion = createDeferred<void>();
    const config = { id: 900004, name: 'in-flight', enabled: true, target_instance_id: 900004, task_type: 'agent' };
    const jobs = { getJobById: async () => config, startLog: async () => 1, recordExecutionAuthority: async () => true, completeLog: async () => {}, updateRunResult: async () => {} };
    const executor = { execute: async () => { ready.resolve(); await completion.promise; return { stopReason: 'completed', businessStatus: 'unknown', finalContent: '' }; } };
    const authority = vi.spyOn(cronAuthorityService, 'authorize').mockResolvedValue({ audit: {}, actor: {} as any, refreshActor: async () => ({} as any) });
    const manager = new CronManager(jobs as any, executor as any), execution = manager.executeJob(config as any);
    try {
      await ready.promise; await manager.executeJob(config as any);
      const stopped = manager.stopInstance(900004);
      expect(await Promise.race([stopped.then(() => 'stopped'), new Promise(r => setTimeout(() => r('pending'), 20))])).toBe('pending');
      completion.resolve(); await execution; await stopped;
    } finally { completion.resolve(); await execution; authority.mockRestore(); }
  });
});

function fakeStore(behavior: { connect?: 'throw'; begin?: 'throw'; execute?: 'throw'; commit?: 'throw'; rollback?: 'throw'; rows?: Array<{ lifecycle_state: string }> }) {
  const executed: string[] = [];
  const connection = {
    reset: vi.fn(async () => {}),
    beginTransaction: vi.fn(async () => { if (behavior.begin === 'throw') throw new Error('begin failed'); }),
    execute: vi.fn(async (sql: string) => {
      executed.push(sql);
      if (behavior.execute === 'throw' && sql.includes('UPDATE')) throw new Error('update failed');
      return sql.includes('SELECT') ? [behavior.rows ?? [{ lifecycle_state: 'available' }]] : [{ affectedRows: 1 }];
    }),
    commit: vi.fn(async () => { if (behavior.commit === 'throw') throw new Error('commit receipt lost'); }),
    rollback: vi.fn(async () => { if (behavior.rollback === 'throw') throw new Error('rollback failed'); }),
    query: vi.fn(async (_sql: string) => {}), release: vi.fn(), destroy: vi.fn(),
  };
  const pool = { getConnection: vi.fn(async () => { if (behavior.connect === 'throw') throw new Error('connection failed'); return connection; }), execute: connection.execute };
  return { store: new MysqlInstanceRemovalStore(() => pool as any), connection, executed, pool };
}

describe('removal intent classification', () => {
  it('classifies connection, rollback, and lost commit receipt separately', async () => {
    const connect = fakeStore({ connect: 'throw' });
    await expect(connect.store.begin(4)).rejects.toBeInstanceOf(RemovalIntentUncommittedError);
    expect(connect.pool.getConnection).toHaveBeenCalledOnce();

    const rolled = fakeStore({ execute: 'throw' });
    await expect(rolled.store.begin(4)).rejects.toBeInstanceOf(RemovalIntentUncommittedError);
    expect(rolled.connection.commit).not.toHaveBeenCalled(); expect(rolled.connection.rollback).toHaveBeenCalled();
    expect(rolled.connection.release).toHaveBeenCalled(); expect(rolled.connection.destroy).not.toHaveBeenCalled();

    const rollbackFailed = fakeStore({ execute: 'throw', rollback: 'throw' });
    await expect(rollbackFailed.store.begin(4)).rejects.toBeInstanceOf(RemovalIntentUnknownError);
    expect(rollbackFailed.connection.commit).not.toHaveBeenCalled(); expect(rollbackFailed.connection.release).not.toHaveBeenCalled();
    expect(rollbackFailed.connection.destroy).toHaveBeenCalledOnce();

    const lost = fakeStore({ commit: 'throw' });
    await expect(lost.store.begin(4)).rejects.toBeInstanceOf(RemovalIntentUnknownError);
    expect(lost.connection.rollback).not.toHaveBeenCalled(); expect(lost.connection.release).not.toHaveBeenCalled();
    expect(lost.connection.destroy).toHaveBeenCalledOnce();
  });

  it('resets session before confirming state, discards on reset/read failure, and respects tombstones', async () => {
    const { store, connection } = fakeStore({});
    await expect(store.observe(4)).resolves.toBe('available');
    expect(connection.reset).toHaveBeenCalledBefore(connection.query);
    expect(connection.query).toHaveBeenCalledExactlyOnceWith('SET TRANSACTION ISOLATION LEVEL READ COMMITTED, READ ONLY');
    expect(connection.query).toHaveBeenCalledBefore(connection.beginTransaction);
    expect(connection.beginTransaction).toHaveBeenCalledBefore(connection.execute);
    expect(connection.execute).toHaveBeenCalledExactlyOnceWith('SELECT lifecycle_state FROM database_instances WHERE id = ?', [4]);
    expect(connection.commit).not.toHaveBeenCalled(); expect(connection.release).not.toHaveBeenCalled(); expect(connection.destroy).toHaveBeenCalledOnce();

    const resetFailure = fakeStore({});
    resetFailure.connection.reset.mockRejectedValueOnce(new Error('reset failed'));
    await expect(resetFailure.store.observe(4)).rejects.toThrow('reset failed');
    expect(resetFailure.connection.beginTransaction).not.toHaveBeenCalled(); expect(resetFailure.connection.execute).not.toHaveBeenCalled();
    expect(resetFailure.connection.release).not.toHaveBeenCalled(); expect(resetFailure.connection.destroy).toHaveBeenCalledOnce();

    const readFailure = fakeStore({});
    readFailure.connection.execute.mockRejectedValueOnce(new Error('read failed'));
    await expect(readFailure.store.observe(4)).rejects.toThrow('read failed');
    expect(readFailure.connection.commit).not.toHaveBeenCalled(); expect(readFailure.connection.release).not.toHaveBeenCalled();
    expect(readFailure.connection.destroy).toHaveBeenCalledOnce();

    const deleted = fakeStore({ rows: [{ lifecycle_state: 'deleted' }] });
    await expect(deleted.store.begin(4)).resolves.toBe('deleted');
    expect(deleted.executed.some(sql => sql.includes("lifecycle_state <> 'deleted'"))).toBe(true);
    expect(deleted.connection.commit).toHaveBeenCalledOnce();

    const missing = fakeStore({ rows: [] });
    await expect(missing.store.begin(4)).resolves.toBeNull(); expect(missing.connection.commit).not.toHaveBeenCalled();

    const reasons = fakeStore({});
    await reasons.store.record(4, ['TASK_CLEANUP_PENDING']);
    expect(reasons.executed.at(-1)).toContain("lifecycle_state = 'deleting'");
    await expect(reasons.store.observe(4)).resolves.toBe('available');
    await expect(fakeStore({ rows: [{ lifecycle_state: 'other' }] }).store.observe(4)).rejects.toThrow('INSTANCE_REMOVAL_STATE_UNKNOWN');
  });
});
