// GitHub #275: busy runs must not borrow the real execution's settlement.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import mysql from 'mysql2/promise';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createDeferred } from '../../tests/helpers/index.js';
import { CRON_LOCK_NAME_SQL, CronManager } from './cron-manager.js';
import { cronRunStore } from './cron-run-store.js';

const state = vi.hoisted(() => ({ pool: null as any }));
vi.mock('../db-connection', () => ({ dbConnection: { getPool: () => state.pool } }));
vi.mock('../sql-executor', () => ({ sqlExecutor: {} }));
vi.mock('./cron-run-store.js', () => ({ cronRunStore: { get: vi.fn(), start: vi.fn(), finish: vi.fn(), bindLog: vi.fn() } }));
vi.mock('./cron-authority.js', () => ({ cronAuthorityService: { authorize: async () => ({ audit: {} }) }, CRON_MAINTENANCE_HANDLERS: new Set() }));

const mysqlConfig = process.env.CRON_LOCK_MYSQL_CONFIG;
describe.each(mysqlConfig ? ['mock', 'mysql'] : ['mock'])('Cron lock ownership (%s)', (mode) => {
  let realPool: mysql.Pool | undefined, borrowed: number, acquired: number, releaseError: boolean;
  let connections: Set<any>, queries: Array<{ sql: string; params: unknown[] }>, manager: CronManager;
  let blocked: ReturnType<typeof createDeferred<void>>, executor: { execute: ReturnType<typeof vi.fn> }, service: any;
  let owner: Promise<void> | undefined;
  const jobId = 275_000_000 + process.pid;

  beforeEach(async () => {
    vi.clearAllMocks();
    borrowed = 0; acquired = 1; releaseError = false; connections = new Set(); queries = []; owner = undefined;
    blocked = createDeferred<void>();
    if (mode === 'mysql') realPool = mysql.createPool({ ...JSON.parse(mysqlConfig!), connectionLimit: 3 });
    state.pool = {
      getConnection: async () => {
        const real = await realPool?.getConnection();
        borrowed++;
        const connection = {
          query: async (sql: string, params: unknown[]) => {
            queries.push({ sql, params });
            if (sql.includes('RELEASE_LOCK') && releaseError) throw new Error('release failed');
            return real ? real.query(sql, params) : [[{ acquired }]];
          },
          release: () => { borrowed--; connections.delete(connection); real?.release(); },
        };
        connections.add(connection);
        return connection;
      },
    };
    vi.mocked(cronRunStore.get).mockImplementation(async (id) => ({ id, jobId, status: 'queued', triggeredBy: null }) as any);
    vi.mocked(cronRunStore.start).mockResolvedValue(true);
    vi.mocked(cronRunStore.finish).mockResolvedValue(undefined as any);
    const config = { id: jobId, name: 'ownership probe', task_type: 'agent', target_instance_id: null };
    service = { getJobById: vi.fn(async () => config), startLog: vi.fn(async () => 1), recordExecutionAuthority: vi.fn(async () => true), completeLog: vi.fn(async () => {}), updateRunResult: vi.fn(async () => {}) };
    executor = { execute: vi.fn(async () => ({ stopReason: 'timeout', cancellationPending: true, executionSettled: blocked.promise })) };
    manager = new CronManager(service, executor as any);
  });

  afterEach(async () => {
    blocked.resolve();
    await owner?.catch(() => {});
    await manager.stop();
    for (const c of connections) c.release();
    await realPool?.end();
    realPool = undefined;
    vi.restoreAllMocks();
  });

  async function beginOwner() {
    owner = manager.executeRun('owner');
    await vi.waitFor(() => expect(service.updateRunResult).toHaveBeenCalled());
    expect(borrowed).toBe(1);
    if (realPool) {
      const contender = await realPool.getConnection();
      try {
        const [rows] = await contender.query<any[]>(`SELECT GET_LOCK(${CRON_LOCK_NAME_SQL}, 0) AS acquired`, [`slide:cron:${jobId}`]);
        expect(rows[0].acquired).toBe(0);
      } finally {
        await contender.query(`SELECT RELEASE_LOCK(${CRON_LOCK_NAME_SQL})`, [`slide:cron:${jobId}`]);
        contender.release();
      }
    }
  }

  it('returns busy connections before timed-out owner settles, handles direct local busy, and permits rescheduling', async () => {
    await beginOwner();
    let ownerDone = false;
    void owner!.then(() => { ownerDone = true; });
    for (let i = 0; i < 12; i++) {
      let finished = false;
      const dup = manager.executeRun(`busy-${i}`).then(() => { finished = true; });
      try {
        await vi.waitFor(() => expect(finished).toBe(true), { timeout: 300 });
        expect(borrowed).toBe(1);
        expect(cronRunStore.finish).toHaveBeenCalledWith(`busy-${i}`, 'cancelled', 'CRON_JOB_BUSY');
      } finally { if (!finished) blocked.resolve(); await dup; }
    }
    expect([ownerDone, executor.execute.mock.calls.length]).toEqual([false, 1]);
    blocked.resolve(); await owner;
    expect(borrowed).toBe(0);
    await manager.executeRun('next');
    expect([executor.execute.mock.calls.length, borrowed]).toEqual([2, 0]);
  });

  it('does not wait on a direct execution when GET_LOCK succeeds but local job is busy', async () => {
    await manager.executeJob((await service.getJobById(jobId))!);
    let finished = false;
    const dup = manager.executeRun('local-busy').then(() => { finished = true; });
    try {
      await vi.waitFor(() => expect(finished).toBe(true), { timeout: 300 });
      expect([borrowed, executor.execute.mock.calls.length]).toEqual([0, 1]);
    } finally { blocked.resolve(); await dup; }
  });

  it('returns a connection on contention from another process/manager', async () => {
    const other = realPool ? spawn(process.execPath, ['--input-type=module', '-e', `
      import mysql from 'mysql2/promise'; import { once } from 'node:events';
      const conn = await mysql.createConnection(JSON.parse(process.env.CRON_LOCK_MYSQL_CONFIG));
      try {
        const [rows] = await conn.query(${JSON.stringify(`SELECT GET_LOCK(${CRON_LOCK_NAME_SQL}, 0) AS acquired`)}, [${JSON.stringify(`slide:cron:${jobId}`)}]);
        if (!rows[0].acquired) throw new Error('Test lock already occupied');
        process.stdout.write('ready'); await once(process.stdin, 'data');
        await conn.query(${JSON.stringify(`SELECT RELEASE_LOCK(${CRON_LOCK_NAME_SQL})`)}, [${JSON.stringify(`slide:cron:${jobId}`)}]);
      } finally { await conn.end(); }
    `], { stdio: ['pipe', 'pipe', 'pipe'] }) : undefined;
    const exited = other ? once(other, 'exit') : undefined;
    try {
      if (other) await Promise.race([once(other.stdout, 'data').then(([d]) => expect(d.toString()).toBe('ready')), exited!.then(() => { throw new Error('Lock holder exited before readiness'); })]);
      else acquired = 0;
      await manager.executeRun('foreign-busy');
      expect(borrowed).toBe(0);
      expect(executor.execute).not.toHaveBeenCalled();
      expect(cronRunStore.finish).toHaveBeenCalledWith('foreign-busy', 'cancelled', 'CRON_JOB_BUSY');
    } finally { if (other) { other.stdin.end('release'); expect((await exited!)[0]).toBe(0); } }
  });

  it('handles cancel-audit failure, timeout-log failure, pre-cancelled runs, worker cancel settle, and release errors', async () => {
    const preCtrl = new AbortController(); preCtrl.abort(new Error('cancelled'));
    await expect(manager.executeRun('cancelled', { signal: preCtrl.signal } as any)).rejects.toThrow('cancelled');
    expect(borrowed).toBe(0); expect(cronRunStore.get).not.toHaveBeenCalled();

    releaseError = true; vi.mocked(cronRunStore.start).mockResolvedValueOnce(false);
    await expect(manager.executeRun('not-started')).rejects.toThrow('release failed');
    expect(borrowed).toBe(0); releaseError = false;

    await beginOwner();
    vi.mocked(cronRunStore.finish).mockRejectedValueOnce(new Error('cancel audit failed'));
    let finished = false;
    const dup = manager.executeRun('failed-cancel').catch((e) => { expect(e.message).toBe('cancel audit failed'); finished = true; });
    await vi.waitFor(() => expect(finished).toBe(true), { timeout: 300 });
    expect(borrowed).toBe(1);
    blocked.resolve(); await dup; await owner;
    expect(borrowed).toBe(0);

    blocked = createDeferred<void>();
    service.completeLog.mockClear();
    service.completeLog.mockRejectedValueOnce(new Error('log unavailable')).mockRejectedValueOnce(new Error('log unavailable'));
    const failed = manager.executeRun('owner-fail').catch((e) => e);
    owner = failed.then(() => {});
    await vi.waitFor(() => expect(service.completeLog).toHaveBeenCalledTimes(2));
    expect(borrowed).toBe(1);
    blocked.resolve();
    expect(await failed).toMatchObject({ message: 'log unavailable' });
    expect(borrowed).toBe(0);

    blocked = createDeferred<void>(); executor.execute.mockClear(); service.updateRunResult.mockClear();
    const ctrl = new AbortController();
    owner = manager.executeRun('owner-cancel', { signal: ctrl.signal } as any);
    await vi.waitFor(() => expect(service.updateRunResult).toHaveBeenCalledTimes(1));
    ctrl.abort(new Error('lease cancelled'));
    expect(borrowed).toBe(1);
    await manager.executeRun('after-cancel');
    expect([borrowed, executor.execute.mock.calls.length]).toEqual([1, 1]);
    blocked.resolve(); await owner;
    expect(borrowed).toBe(0);
  });

  it('scopes GET_LOCK and RELEASE_LOCK to DATABASE() within the 64-character limit', async () => {
    vi.mocked(cronRunStore.start).mockResolvedValueOnce(false);
    await manager.executeRun('scoped-lock');
    const lockName = `slide:cron:${jobId}`;
    const expectedExpr = "SHA2(CONCAT(COALESCE(DATABASE(), ''), ':', ?), 256)";
    expect(CRON_LOCK_NAME_SQL).toBe(expectedExpr);
    expect(queries).toEqual([
      { sql: `SELECT GET_LOCK(${expectedExpr}, 0) AS acquired`, params: [lockName] },
      { sql: `SELECT RELEASE_LOCK(${expectedExpr})`, params: [lockName] },
    ]);
    if (realPool) {
      const [rows] = await realPool.query<any[]>(
        `SELECT ${CRON_LOCK_NAME_SQL} AS first_lock, CHAR_LENGTH(${CRON_LOCK_NAME_SQL}) AS first_len,
                SHA2(CONCAT(COALESCE('other_schema', ''), ':', ?), 256) AS other_schema_lock,
                SHA2(CONCAT(COALESCE(REPEAT('s', 64), ''), ':', ?), 256) AS long_a,
                SHA2(CONCAT(COALESCE(REPEAT('s', 64), ''), ':', ?), 256) AS long_b`,
        [lockName, lockName, lockName, 'slide:cron:1', 'slide:cron:2'],
      );
      expect(rows[0].first_len).toBe(64);
      expect(rows[0].first_lock).not.toBe(lockName);
      expect(rows[0].first_lock).not.toBe(rows[0].other_schema_lock);
      expect(rows[0].long_a).not.toBe(rows[0].long_b);
      expect(rows[0].long_a.length).toBe(64);
    }
  });
});
