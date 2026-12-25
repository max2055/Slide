import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatDatabaseService, ChatMaintenanceCapDeadlockError, ChatRetentionDeniedError, ChatSessionNotFoundError, chatDatabaseService } from './chat-database-service.js';
import { runCleanup, startSessionCleanup, stopSessionCleanup } from './session-cleanup.js';
import { runtimeSettingsService } from './platform/runtime-settings-service.js';
import { createDeferred } from '../tests/helpers/index.js';

describe('session retention safety', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(chatDatabaseService, 'deleteOldSessionsForMaintenance').mockResolvedValue(0);
    vi.spyOn(chatDatabaseService, 'getSessionsForMaintenance').mockResolvedValue([]);
  });
  afterEach(() => { stopSessionCleanup(); vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.useRealTimers(); });

  it('validates retention/batch inputs, prevents overlapping scans, cancels on stop, and re-reads DB overrides', async () => {
    for (const v of ['0', '-5', '-0', '+30', 'bogus', '30days', '1.5', '1e2', '0x10', ' ', '30\n', '３０', 'NaN', 'Infinity', '36501', '9007199254740993']) {
      vi.stubEnv('SESSION_RETENTION_DAYS', v);
      expect(() => startSessionCleanup()).toThrow(/retention/i);
      await vi.advanceTimersByTimeAsync(86_400_000);
      expect([vi.mocked(chatDatabaseService.deleteOldSessionsForMaintenance).mock.calls.length, vi.mocked(chatDatabaseService.getSessionsForMaintenance).mock.calls.length, vi.getTimerCount()]).toEqual([0, 0, 0]);
    }
    vi.unstubAllEnvs();
    for (const v of ['0', '-1', 'bad', '1.5', '1000x', '9007199254740993']) {
      vi.stubEnv('SESSION_CLEANUP_BATCH_SIZE', v);
      expect(() => startSessionCleanup()).toThrow(/batch size/);
      expect(vi.getTimerCount()).toBe(0);
    }
    vi.unstubAllEnvs();
    const poolProvider = vi.fn(() => null), svc = new ChatDatabaseService(poolProvider);
    for (const v of [0, -5, NaN, Infinity, -Infinity, 1.5, 36501, Number.MAX_SAFE_INTEGER + 1, undefined, null, '', '30']) {
      await expect(svc.deleteOldSessionsForMaintenance(v as number)).rejects.toThrow(/retention/i);
    }
    expect(poolProvider).not.toHaveBeenCalled();

    for (const v of [undefined, '', '1', '30', '36500']) {
      vi.mocked(chatDatabaseService.deleteOldSessionsForMaintenance).mockClear();
      vi.stubEnv('SESSION_RETENTION_DAYS', v);
      startSessionCleanup(1000); await vi.advanceTimersByTimeAsync(1000); stopSessionCleanup();
      expect(vi.mocked(chatDatabaseService.deleteOldSessionsForMaintenance).mock.calls).toEqual([[v ? Number(v) : 30], [v ? Number(v) : 30]]);
    }
    vi.unstubAllEnvs(); vi.mocked(chatDatabaseService.deleteOldSessionsForMaintenance).mockClear();

    // No overlapping scans
    const d1 = createDeferred<number>();
    vi.mocked(chatDatabaseService.deleteOldSessionsForMaintenance).mockReturnValueOnce(d1.promise);
    startSessionCleanup(1000); await vi.advanceTimersByTimeAsync(3000);
    expect(chatDatabaseService.deleteOldSessionsForMaintenance).toHaveBeenCalledTimes(1);
    d1.resolve(0); await vi.advanceTimersByTimeAsync(1000); stopSessionCleanup();
    expect(chatDatabaseService.deleteOldSessionsForMaintenance).toHaveBeenCalledTimes(2);

    // Stop cancels scan before cap
    const d2 = createDeferred<any[]>(), cap = vi.spyOn(chatDatabaseService, 'enforceMessageCapForMaintenance');
    vi.mocked(chatDatabaseService.getSessionsForMaintenance).mockReturnValueOnce(d2.promise);
    startSessionCleanup(1000); await vi.advanceTimersByTimeAsync(0); stopSessionCleanup();
    d2.resolve([{ id: 1, session_id: 'after-stop' }]); await vi.advanceTimersByTimeAsync(1000);
    expect([cap.mock.calls.length, vi.getTimerCount()]).toEqual([0, 0]);

    // Re-reads DB overrides before each run
    vi.mocked(chatDatabaseService.deleteOldSessionsForMaintenance).mockClear(); cap.mockResolvedValue(0);
    vi.mocked(chatDatabaseService.getSessionsForMaintenance).mockResolvedValue([{ id: 1, session_id: 's1' }] as any);
    const resSpy = vi.spyOn(runtimeSettingsService, 'resolveSafe')
      .mockResolvedValueOnce({ overrides: { sessionRetentionDays: 45, sessionMaxMessages: 500 }, hasStoredOverrides: true, effective: { sessionRetentionDays: 45, sessionMaxMessages: 500 } as any, sources: { sessionRetentionDays: 'db', sessionMaxMessages: 'db' } as any })
      .mockResolvedValueOnce({ overrides: { sessionRetentionDays: 90, sessionMaxMessages: 1200 }, hasStoredOverrides: true, effective: { sessionRetentionDays: 90, sessionMaxMessages: 1200 } as any, sources: { sessionRetentionDays: 'db', sessionMaxMessages: 'db' } as any });
    startSessionCleanup(1000); await vi.advanceTimersByTimeAsync(1000); stopSessionCleanup();
    expect([resSpy.mock.calls.length, vi.mocked(chatDatabaseService.deleteOldSessionsForMaintenance).mock.calls, cap.mock.calls]).toEqual([2, [[45], [90]], [['s1', 500], ['s1', 1200]]]);
  });
});

describe('maintenance traversal', () => {
  const session = (id: number) => ({ id, session_id: String(id) }) as any;
  const store = () => ({ deleteOldSessionsForMaintenance: vi.fn().mockResolvedValue(0), getSessionsForMaintenance: vi.fn().mockResolvedValue([]), enforceMessageCapForMaintenance: vi.fn().mockResolvedValue(2) });
  afterEach(() => vi.restoreAllMocks());

  it('skips business refusals, paginates >1000 sessions, propagates fatal/deadlock/page/expire errors, and respects cancellation', async () => {
    for (const err of [new ChatRetentionDeniedError('UNSETTLED_INTENT_RETENTION_DENIED'), new ChatRetentionDeniedError('RETENTION_AUDIT_CAPACITY_EXCEEDED'), new ChatRetentionDeniedError('INVESTIGATION_RETENTION_DENIED'), new ChatSessionNotFoundError()]) {
      const db = store(); db.getSessionsForMaintenance.mockResolvedValueOnce([session(2), session(1)]); db.enforceMessageCapForMaintenance.mockRejectedValueOnce(err);
      expect([await runCleanup(30, 2, { store: db }), db.enforceMessageCapForMaintenance.mock.calls]).toEqual([{ processed: 1, skipped: 1, failed: 0, deletedMessages: 2 }, [['2', 2], ['1', 2]]]);
    }

    const dbBig = store(), all = Array.from({ length: 1003 }, (_, i) => session(1003 - i));
    dbBig.getSessionsForMaintenance.mockImplementation(async (lim, before) => all.filter(s => before === undefined || s.id < before).slice(0, lim));
    expect([(await runCleanup(30, 2, { store: dbBig })).processed, dbBig.getSessionsForMaintenance.mock.calls]).toEqual([1003, [[1000, undefined], [1000, 4]]]);
    dbBig.enforceMessageCapForMaintenance.mockResolvedValue(0);
    expect(await runCleanup(30, 2, { store: dbBig })).toEqual({ processed: 1003, skipped: 0, failed: 0, deletedMessages: 0 });

    for (const err of [new Error('database offline'), new DOMException('cancelled', 'AbortError'), new Error('UNSETTLED_INTENT_RETENTION_DENIED')]) {
      const db = store(); db.getSessionsForMaintenance.mockResolvedValueOnce([session(2), session(1)]); db.enforceMessageCapForMaintenance.mockRejectedValueOnce(err);
      await expect(runCleanup(30, 2, { store: db })).rejects.toBe(err);
      expect(db.enforceMessageCapForMaintenance).toHaveBeenCalledTimes(1);
    }

    // Deadlocks (#1017) & unconfirmed rollback
    for (const phase of ['acquire', 'begin', 'commit'] as const) {
      const db = store(), deadlock = Object.assign(new Error('deadlock'), { code: 'ER_LOCK_DEADLOCK' });
      db.getSessionsForMaintenance.mockResolvedValueOnce([session(2), session(1)]);
      const conn = { beginTransaction: vi.fn(), commit: vi.fn(), rollback: vi.fn(), release: vi.fn(), destroy: vi.fn(), query: vi.fn().mockResolvedValueOnce([[{ id: 2 }]]).mockResolvedValueOnce([[]]).mockResolvedValueOnce([[{ cnt: 0 }]]) };
      const getConnection = vi.fn().mockResolvedValue(conn);
      ({ acquire: getConnection, begin: conn.beginTransaction, commit: conn.commit })[phase].mockRejectedValueOnce(deadlock);
      const svc = new ChatDatabaseService(() => ({ query: vi.fn(), getConnection }));
      db.enforceMessageCapForMaintenance.mockImplementation(svc.enforceMessageCapForMaintenance.bind(svc));
      await expect(runCleanup(30, 2, { store: db })).rejects.toBe(deadlock);
      expect([db.enforceMessageCapForMaintenance.mock.calls.length, conn.release.mock.calls.length, conn.destroy.mock.calls.length]).toEqual([1, 0, phase === 'acquire' ? 0 : 1]);
    }
    const dbRb = store(), dl = Object.assign(new Error('deadlock'), { code: 'ER_LOCK_DEADLOCK' }), rbErr = new Error('rollback ack lost');
    dbRb.getSessionsForMaintenance.mockResolvedValueOnce([session(2), session(1)]);
    const cRb = { beginTransaction: vi.fn(), commit: vi.fn(), release: vi.fn(), destroy: vi.fn(), query: vi.fn().mockRejectedValue(dl), rollback: vi.fn().mockRejectedValue(rbErr) };
    const sRb = new ChatDatabaseService(() => ({ query: vi.fn(), getConnection: async () => cRb }));
    dbRb.enforceMessageCapForMaintenance.mockImplementation(sRb.enforceMessageCapForMaintenance.bind(sRb));
    await expect(runCleanup(30, 2, { store: dbRb })).rejects.toMatchObject({ errors: [dl, rbErr] });
    expect([cRb.release.mock.calls.length, cRb.destroy.mock.calls.length]).toEqual([0, 1]);

    // Page, expiration, batchSize, and cancellation checks
    const dbPg = store(), pgErr = new Error('connection lost');
    dbPg.getSessionsForMaintenance.mockResolvedValueOnce([session(2)]).mockRejectedValueOnce(pgErr);
    await expect(runCleanup(30, 2, { store: dbPg, batchSize: 1 })).rejects.toBe(pgErr);
    expect(dbPg.enforceMessageCapForMaintenance).toHaveBeenCalledTimes(1);

    const dbExp = store(), expErr = new Error('database unavailable');
    dbExp.deleteOldSessionsForMaintenance.mockRejectedValue(expErr);
    await expect(runCleanup(30, 2, { store: dbExp })).rejects.toBe(expErr);
    expect(dbExp.getSessionsForMaintenance).not.toHaveBeenCalled();

    const dbCan = store(), ctrl = new AbortController();
    dbCan.getSessionsForMaintenance.mockResolvedValueOnce([session(2), session(1)]);
    dbCan.enforceMessageCapForMaintenance.mockImplementationOnce(async () => { ctrl.abort(); return 0; });
    await expect(runCleanup(30, 2, { store: dbCan, signal: ctrl.signal })).rejects.toMatchObject({ name: 'AbortError' });
    dbCan.deleteOldSessionsForMaintenance.mockClear();
    await expect(runCleanup(30, 2, { store: dbCan, signal: ctrl.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(dbCan.deleteOldSessionsForMaintenance).not.toHaveBeenCalled();

    const dbDlCan = store(), ctrl2 = new AbortController(), cancelReason = new DOMException('cancelled', 'AbortError');
    dbDlCan.getSessionsForMaintenance.mockResolvedValueOnce([session(2), session(1)]);
    dbDlCan.enforceMessageCapForMaintenance.mockImplementationOnce(async () => { ctrl2.abort(cancelReason); throw new ChatMaintenanceCapDeadlockError(new Error('deadlock')); });
    await expect(runCleanup(30, 2, { store: dbDlCan, signal: ctrl2.signal })).rejects.toBe(cancelReason);

    for (const batchSize of [0, -1, NaN, Infinity, 1.5]) {
      const db = store();
      await expect(runCleanup(30, 2, { store: db, batchSize })).rejects.toThrow(/batch size/);
      expect(db.deleteOldSessionsForMaintenance).not.toHaveBeenCalled();
    }
  });
});
