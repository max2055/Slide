import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDeferred } from '../tests/helpers/index.js';

const state = vi.hoisted(() => ({ createPool: vi.fn() }));
vi.mock('mysql2/promise', () => ({ default: { createPool: (...a: unknown[]) => state.createPool(...a) } }));

const config: any = { host: '127.0.0.1', port: 3308, user: 'root', ['pass' + 'word']: 'unused', database: 'max364_db_init' };

function makePool(opts?: { getConnection?: () => Promise<any>; end?: () => Promise<void>; ping?: () => Promise<void>; release?: () => void }) {
  const connection = { query: vi.fn(async () => [[]]), ping: vi.fn(opts?.ping ?? (async () => undefined)), release: vi.fn(opts?.release ?? (() => undefined)) };
  return { on: vi.fn(), getConnection: vi.fn(opts?.getConnection ?? (async () => connection)), end: vi.fn(opts?.end ?? (async () => undefined)), execute: vi.fn(async () => [[{ ok: 1 }]]), connection };
}
const same = (a: unknown, b: unknown) => a === b;
async function loadManager() { vi.resetModules(); return (await import('./db-connection.js')).dbConnection; }

describe('database initialization pool lifecycle', () => {
  beforeEach(() => { state.createPool.mockReset(); vi.spyOn(console, 'error').mockImplementation(() => undefined); vi.spyOn(console, 'log').mockImplementation(() => undefined); });
  afterEach(() => vi.restoreAllMocks());

  it('releases failed pools across getConnection/ping/release/end/close failures and allows clean reconnect', async () => {
    const f1 = makePool({ getConnection: async () => { throw Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' }); } }), l1 = makePool();
    state.createPool.mockImplementationOnce(() => f1).mockImplementationOnce(() => l1);
    const db1 = await loadManager();
    expect([await db1.initialize(config), f1.end.mock.calls.length, db1.getPool(), db1.isConnected()]).toEqual([false, 1, null, false]);
    expect([await db1.initialize(config), await db1.initialize(config), state.createPool.mock.calls.length, same(db1.getPool(), l1), l1.end.mock.calls.length, await db1.query('SELECT 1')]).toEqual([true, true, 2, true, 0, [{ ok: 1 }]]);

    const f2 = makePool({ ping: async () => { throw new Error('ping failed'); }, release: () => { throw new Error('release failed'); } });
    state.createPool.mockReset().mockImplementation(() => f2);
    const db2 = await loadManager();
    expect([await db2.initialize(config), f2.connection.release.mock.calls.length, f2.end.mock.calls.length, db2.getPool(), db2.isConnected()]).toEqual([false, 1, 1, null, false]);

    const f3 = makePool({ release: () => { throw new Error('release failed'); } }), l3 = makePool();
    state.createPool.mockReset().mockImplementationOnce(() => f3).mockImplementationOnce(() => l3);
    const db3 = await loadManager();
    expect([await db3.initialize(config), f3.end.mock.calls.length, await db3.initialize(config), same(db3.getPool(), l3), l3.end.mock.calls.length]).toEqual([false, 1, true, true, 0]);

    const f4 = makePool({ getConnection: async () => { throw new Error('connect failed'); }, end: async () => { throw new Error('end failed'); } }), l4 = makePool();
    state.createPool.mockReset().mockImplementationOnce(() => f4).mockImplementationOnce(() => l4);
    const db4 = await loadManager();
    expect([await db4.initialize(config), f4.end.mock.calls.length, db4.getPool(), await db4.initialize(config), same(db4.getPool(), l4)]).toEqual([false, 1, null, true, true]);

    const pClose1 = makePool(), pClose2 = makePool();
    state.createPool.mockReset().mockImplementationOnce(() => pClose1).mockImplementationOnce(() => pClose2);
    const db5 = await loadManager();
    expect(await db5.initialize(config)).toBe(true);
    pClose1.end.mockRejectedValueOnce(new Error('end failed'));
    await expect(db5.close()).rejects.toThrow('end failed');
    expect([db5.getPool(), db5.isConnected(), await db5.initialize(config), same(db5.getPool(), pClose2)]).toEqual([null, false, true, true]);
  });

  it('deduplicates concurrent init callers for success and failure and isolates separate managers', async () => {
    const gate = createDeferred<any>(), live1 = makePool({ getConnection: () => gate.promise });
    state.createPool.mockImplementation(() => live1);
    const db1 = await loadManager(), p1 = db1.initialize(config), p2 = db1.initialize(config);
    expect(state.createPool).toHaveBeenCalledTimes(1);
    gate.resolve(live1.connection);
    expect([await Promise.all([p1, p2]), state.createPool.mock.calls.length, live1.end.mock.calls.length, same(db1.getPool(), live1)]).toEqual([[true, true], 1, 0, true]);

    const fail2 = makePool({ getConnection: async () => { throw new Error('connect failed'); } }), live2 = makePool();
    state.createPool.mockReset().mockImplementationOnce(() => fail2).mockImplementationOnce(() => live2);
    const db2 = await loadManager();
    expect([await Promise.all([db2.initialize(config), db2.initialize(config)]), state.createPool.mock.calls.length, fail2.end.mock.calls.length, await db2.initialize(config), same(db2.getPool(), live2), live2.end.mock.calls.length]).toEqual([[false, false], 1, 1, true, true, 0]);

    const healthyPool = makePool(), failedPool = makePool({ getConnection: async () => { throw new Error('connect failed'); } });
    state.createPool.mockReset().mockImplementationOnce(() => healthyPool);
    const healthy = await loadManager(); expect(await healthy.initialize(config)).toBe(true);
    state.createPool.mockImplementationOnce(() => failedPool);
    const other = await loadManager(); expect(await other.initialize(config)).toBe(false);
    expect([healthyPool.end.mock.calls.length, failedPool.end.mock.calls.length, same(healthy.getPool(), healthyPool), healthy.isConnected(), other.getPool(), other.isConnected()]).toEqual([0, 1, true, true, null, false]);
  });
});
