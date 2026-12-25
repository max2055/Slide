import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDeferred } from '../tests/helpers/index.js';
import { databaseService } from './database-service.js';
import { withInstanceExecutionLock } from './instance-execution-lock.js';

const tick = (ms = 30) => new Promise(r => setTimeout(r, ms));

async function holdOwner(id: number, events: string[]) {
  const gate = createDeferred();
  const owner = withInstanceExecutionLock(id, async () => {
    events.push('owner-enter');
    await gate.promise;
    events.push('owner-leave');
  });
  await vi.waitUntil(() => events.includes('owner-enter'));
  return async () => { gate.resolve(); await owner; };
}

describe('instance execution lock', () => {
  it('keeps a second owner outside until the first leaves', async () => {
    const events: string[] = [], gate = createDeferred();
    const first = withInstanceExecutionLock(36701, async () => { events.push('first-enter'); await gate.promise; events.push('first-leave'); });
    await vi.waitUntil(() => events.includes('first-enter'));
    let secondEntered = false;
    const second = withInstanceExecutionLock(36701, async () => { secondEntered = true; events.push('second'); });
    await tick(20);
    expect(secondEntered).toBe(false);
    gate.resolve();
    await Promise.all([first, second]);
    expect(events).toEqual(['first-enter', 'first-leave', 'second']);
  });

  it('runs a nested owner inline', async () => {
    const events: string[] = [];
    await withInstanceExecutionLock(36702, async () => {
      events.push('outer');
      await withInstanceExecutionLock(36702, async () => { events.push('inner'); });
      events.push('after');
    });
    expect(events).toEqual(['outer', 'inner', 'after']);
  });
});

describe('Dameng production probe ownership', () => {
  const id = 367003;
  const service = databaseService as unknown as { connections: Map<number, unknown> };
  const dm = { execute: vi.fn(async () => ({ rows: [[1]] })) };

  afterEach(() => { service.connections.delete(id); dm.execute.mockClear(); });

  it('waits for the instance owner before SELECT 1 FROM DUAL', async () => {
    service.connections.set(id, { id, name: 'dameng', connected: true, db_type: 'dameng', dmConnection: dm });
    const gate = createDeferred();
    const owner = withInstanceExecutionLock(id, async () => { await gate.promise; });
    const probe = databaseService.ensureConnectionAlive(id);
    await tick();
    expect(dm.execute).not.toHaveBeenCalled();
    gate.resolve();
    await owner;
    expect(await probe).toBe(true);
    expect(dm.execute.mock.calls).toEqual([['SELECT 1 FROM DUAL']]);
  });

  it('lets the owner probe without waiting for itself', async () => {
    service.connections.set(id, { id, name: 'dameng', connected: true, db_type: 'dameng', dmConnection: dm });
    expect(await withInstanceExecutionLock(id, () => databaseService.ensureConnectionAlive(id))).toBe(true);
    expect(dm.execute.mock.calls).toEqual([['SELECT 1 FROM DUAL']]);
  });
});

describe('Dameng session rebuild ownership', () => {
  const id = 367004;
  const service = databaseService as unknown as { connections: Map<number, Record<string, unknown>> };
  const config = { host: '127.0.0.1', port: 1, user: 'slide', password: 'unused', db_type: 'dameng' };
  const mkConn = (connId: number, dbType: string, connected: boolean, dmConnection: unknown, pool: unknown = null) => ({
    id: connId, name: dbType, connected, db_type: dbType, config: { ...config, db_type: dbType },
    dmConnection, pool, pgClient: null, oracleConnection: null, oraclePool: null,
  });

  function install(events: string[], connected: boolean, probe: () => Promise<unknown>) {
    const dm = { execute: vi.fn(probe), close: vi.fn(async () => undefined) };
    service.connections.set(id, mkConn(id, 'dameng', connected, dm));
    vi.spyOn(databaseService, 'removeConnection').mockImplementation(async () => { events.push('close'); });
    vi.spyOn(databaseService, 'addConnection').mockImplementation(async () => {
      events.push('replace');
      service.connections.set(id, mkConn(id, 'dameng', true, { execute: vi.fn(async () => ({ rows: [[1]] })), close: vi.fn(async () => undefined) }));
      return true;
    });
    return dm;
  }

  afterEach(() => { vi.restoreAllMocks(); service.connections.delete(id); service.connections.delete(367005); });

  it('waits to close when reconnect is called by someone else', async () => {
    const events: string[] = [];
    install(events, true, async () => ({ rows: [[1]] }));
    const finish = await holdOwner(id, events);
    const pending = databaseService.reconnect(id);
    await tick();
    expect(events).toEqual(['owner-enter']);
    await finish();
    expect(await pending).toBe(true);
    expect(events).toEqual(['owner-enter', 'owner-leave', 'close', 'replace']);
  });

  it('waits to close when ensure sees connected=false', async () => {
    const events: string[] = [];
    install(events, false, async () => ({ rows: [[1]] }));
    const finish = await holdOwner(id, events);
    const pending = databaseService.ensureConnectionAlive(id);
    await tick();
    expect(events).toEqual(['owner-enter']);
    await finish();
    expect(await pending).toBe(true);
    expect(events).toEqual(['owner-enter', 'owner-leave', 'close', 'replace']);
  });

  it('keeps a failed probe and its reconnect ahead of the next owner', async () => {
    const events: string[] = [];
    install(events, true, async () => { events.push('probe'); throw new Error('down'); });
    const finish = await holdOwner(id, events);
    const pending = databaseService.ensureConnectionAlive(id);
    await tick();
    expect(events).toEqual(['owner-enter']);
    const second = withInstanceExecutionLock(id, async () => { events.push('second'); });
    await finish();
    expect(await pending).toBe(true);
    await second;
    expect(events).toEqual(['owner-enter', 'owner-leave', 'probe', 'close', 'replace', 'second']);
  });

  it('reconnects from the owner without deadlocking', async () => {
    const events: string[] = [];
    const dm = install(events, true, async () => { events.push('probe'); throw new Error('down'); });
    const alive = await withInstanceExecutionLock(id, async () => {
      events.push('owner-enter');
      const ensured = await databaseService.ensureConnectionAlive(id);
      events.push('after-ensure');
      const replaced = await databaseService.reconnect(id);
      events.push('after-reconnect');
      return ensured && replaced;
    });
    expect(alive).toBe(true);
    expect(events).toEqual(['owner-enter', 'probe', 'close', 'replace', 'after-ensure', 'close', 'replace', 'after-reconnect']);
    expect(dm.execute).toHaveBeenCalledTimes(1);
  });

  it('still closes a non-dameng reconnect without the instance lock', async () => {
    const mysqlId = 367005, events: string[] = [];
    service.connections.set(mysqlId, mkConn(mysqlId, 'mysql', false, null, {}));
    vi.spyOn(databaseService, 'removeConnection').mockImplementation(async () => { events.push('close'); });
    vi.spyOn(databaseService, 'addConnection').mockImplementation(async () => { events.push('replace'); return true; });
    const finish = await holdOwner(mysqlId, events);
    const pending = databaseService.reconnect(mysqlId);
    await vi.waitUntil(() => events.includes('replace'));
    expect(events).toEqual(['owner-enter', 'close', 'replace']);
    await finish();
    expect(await pending).toBe(true);
  });
});

describe('Dameng fallback rebuild while the entry is absent', () => {
  const id = 367006, mysqlId = 367007;
  const service = databaseService as unknown as {
    connections: Map<number, Record<string, unknown>>;
    openConnection: (id: number, name: string, config: Record<string, unknown>) => Promise<boolean>;
  };
  const config = { host: '127.0.0.1', port: 1, user: 'slide', password: 'unused', db_type: 'dameng' };
  const entry = (name: string, events: string[]) => ({
    id, name, config, db_type: 'dameng', connected: true,
    pool: null, pgClient: null, oracleConnection: null, oraclePool: null,
    dmConnection: { close: async () => { events.push(`close-${name}`); } },
  });
  const installOpen = (onOpen: (n: number) => Promise<boolean>) => {
    let opens = 0;
    vi.spyOn(service, 'openConnection').mockImplementation(async () => onOpen(++opens));
  };

  afterEach(() => { vi.restoreAllMocks(); service.connections.delete(id); service.connections.delete(mysqlId); });

  it('does not close the new Dameng session when fallback reconnect runs during rebuild', async () => {
    const events: string[] = [], firstGate = createDeferred(), ownerGate = createDeferred();
    service.connections.set(id, entry('old', events));
    installOpen(async (n) => { events.push(`open-${n}`); if (n === 1) await firstGate.promise; service.connections.set(id, entry(`new-${n}`, events)); return true; });
    const owner = withInstanceExecutionLock(id, async () => {
      events.push('owner-enter'); await databaseService.reconnect(id); events.push('owner-using-new'); await ownerGate.promise; events.push('owner-leave');
    });
    await vi.waitUntil(() => events.includes('open-1'));
    expect(service.connections.has(id)).toBe(false);
    const fallback = databaseService.reconnect(id, 'fallback', config);
    await tick();
    firstGate.resolve();
    await vi.waitUntil(() => events.includes('owner-using-new'));
    await tick();
    expect(events).not.toContain('close-new-1');
    expect(events).not.toContain('open-2');
    ownerGate.resolve();
    await owner;
    expect(await fallback).toBe(true);
    expect(events).toEqual(['owner-enter', 'close-old', 'open-1', 'owner-using-new', 'owner-leave', 'close-new-1', 'open-2']);
  });

  it('queues fallback rebuilds until the owner leaves, then runs them one at a time', async () => {
    const events: string[] = [], firstGate = createDeferred(), ownerGate = createDeferred();
    service.connections.set(id, entry('old', events));
    installOpen(async (n) => { events.push(`open-${n}`); if (n === 1) await firstGate.promise; service.connections.set(id, entry(`new-${n}`, events)); return true; });
    const owner = withInstanceExecutionLock(id, async () => {
      events.push('owner-enter'); await databaseService.reconnect(id); events.push('owner-using-new'); await ownerGate.promise; events.push('owner-leave');
    });
    await vi.waitUntil(() => events.includes('open-1'));
    const first = databaseService.reconnect(id, 'fallback-a', config), second = databaseService.reconnect(id, 'fallback-b', config);
    await tick();
    firstGate.resolve();
    await vi.waitUntil(() => events.includes('owner-using-new'));
    await tick();
    expect(events).not.toContain('open-2');
    ownerGate.resolve();
    await owner;
    expect(await first).toBe(true);
    expect(await second).toBe(true);
    expect(events).toEqual(['owner-enter', 'close-old', 'open-1', 'owner-using-new', 'owner-leave', 'close-new-1', 'open-2', 'close-new-2', 'open-3']);
  });

  it('recovers with a fallback rebuild after the in-lock rebuild fails', async () => {
    const events: string[] = [], failGate = createDeferred(), ownerGate = createDeferred();
    service.connections.set(id, entry('old', events));
    installOpen(async (n) => {
      events.push(`open-${n}`);
      if (n === 1) { await failGate.promise; return false; }
      service.connections.set(id, entry(`new-${n}`, events));
      return true;
    });
    const owner = withInstanceExecutionLock(id, async () => {
      events.push('owner-enter'); events.push(`rebuild-${await databaseService.reconnect(id)}`); await ownerGate.promise; events.push('owner-leave');
    });
    await vi.waitUntil(() => events.includes('open-1'));
    expect(service.connections.has(id)).toBe(false);
    const fallback = databaseService.reconnect(id, 'fallback', config);
    await tick();
    expect(events).toEqual(['owner-enter', 'close-old', 'open-1']);
    failGate.resolve();
    await vi.waitUntil(() => events.includes('rebuild-false'));
    await tick();
    expect(events).not.toContain('open-2');
    ownerGate.resolve();
    await owner;
    expect(await fallback).toBe(true);
    expect(events).toEqual(['owner-enter', 'close-old', 'open-1', 'rebuild-false', 'owner-leave', 'open-2']);
  });

  it('reconnects from the owner after the entry is gone without deadlocking', async () => {
    const events: string[] = [];
    service.connections.set(id, entry('old', events));
    installOpen(async (n) => { events.push(`open-${n}`); service.connections.set(id, entry(`new-${n}`, events)); return true; });
    const replaced = await Promise.race([
      withInstanceExecutionLock(id, async () => {
        events.push('owner-enter'); await databaseService.removeConnection(id); events.push('entry-gone');
        const ok = await databaseService.reconnect(id, 'fallback', config); events.push('after-fallback'); return ok;
      }),
      new Promise<never>((_r, rej) => setTimeout(() => rej(new Error('deadlock')), 500)),
    ]);
    expect(replaced).toBe(true);
    expect(events).toEqual(['owner-enter', 'close-old', 'entry-gone', 'open-1', 'after-fallback']);
  });

  it('does not take the instance lock for a non-dameng fallback with no entry', async () => {
    const events: string[] = [];
    installOpen(async () => { events.push('open'); return true; });
    const finish = await holdOwner(mysqlId, events);
    const pending = databaseService.reconnect(mysqlId, 'mysql', { ...config, db_type: 'mysql' });
    await vi.waitUntil(() => events.includes('open'));
    expect(events).toEqual(['owner-enter', 'open']);
    await finish();
    expect(await pending).toBe(true);
  });

  it('does not lock a reconnect that still has a non-dameng entry', async () => {
    const events: string[] = [];
    service.connections.set(mysqlId, {
      id: mysqlId, name: 'mysql', connected: true, db_type: 'mysql', config: { ...config, db_type: 'mysql' },
      pool: null, pgClient: null, oracleConnection: null, oraclePool: null,
      dmConnection: { close: async () => { events.push('close'); } },
    });
    installOpen(async () => { events.push('open'); return true; });
    const finish = await holdOwner(mysqlId, events);
    const pending = databaseService.reconnect(mysqlId, 'fallback', config);
    await vi.waitUntil(() => events.includes('open'));
    expect(events).toEqual(['owner-enter', 'close', 'open']);
    await finish();
    expect(await pending).toBe(true);
  });
});
