import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ query: vi.fn(), execute: vi.fn(), getConnection: vi.fn(), withConnection: vi.fn(), getPool: vi.fn(), getAllInstances: vi.fn() }));
vi.mock('./db-connection.js', () => ({ dbConnection: { getPool: mocks.getPool } }));
vi.mock('./database-service.js', () => ({ databaseService: { getConnection: mocks.getConnection, withConnection: mocks.withConnection } }));
vi.mock('./instance-database-service.js', () => ({ instanceDatabaseService: { getAllInstances: mocks.getAllInstances } }));
vi.mock('./llm-service.js', () => ({ llmService: {} }));
vi.mock('./ai-analysis-database-service.js', () => ({ aiAnalysisDatabaseService: {} }));

import { databaseLogService } from './database-log-service.js';

const instance = { id: 392, name: 'MAX-392', db_type: 'postgresql' }, service = databaseLogService as any;
const row = (overrides = {}) => ({ datname: 'app', xact_commit: '100', xact_rollback: '10', deadlocks: '1', temp_files: '100', temp_bytes: '0', blk_read_time: 100, blk_write_time: 0, stats_reset: new Date('2026-01-01T00:00:00Z'), ...overrides });
const collect = async (rows: any[]) => { mocks.query.mockResolvedValueOnce({ rows }); await databaseLogService.collectLogs(); };
const inserted = () => mocks.execute.mock.calls.flatMap(([, vals]) => Array.from({ length: vals.length / 7 }, (_, i) => ({ message: vals[i * 7 + 3], raw: JSON.parse(vals[i * 7 + 4]) })));

describe('PostgreSQL log collection baseline and database log availability', () => {
  const resetBaseline = () => {
    vi.resetAllMocks(); service.lastCollectTime.clear(); service.pgLastStats.clear();
    mocks.getPool.mockReturnValue({ execute: mocks.execute });
    mocks.getConnection.mockReturnValue({ connected: true, pgClient: { query: mocks.query } });
    mocks.getAllInstances.mockResolvedValue([instance]);
    mocks.execute.mockResolvedValue([{ affectedRows: 1 }]);
    vi.spyOn(console, 'error').mockImplementation(() => {}); vi.spyOn(console, 'log').mockImplementation(() => {});
  };
  beforeEach(resetBaseline);
  afterEach(() => vi.restoreAllMocks());

  it('tracks incremental deltas, quiet/error/write-failure/pool-loss/reset/new-db/instance baselines accurately', async () => {
    // First baseline inserts nothing; failed first query doesn't init
    mocks.query.mockRejectedValueOnce(new Error('query failed'));
    await databaseLogService.collectLogs();
    expect([service.lastCollectTime.has(instance.id), service.pgLastStats.has(instance.id)]).toEqual([false, false]);

    await collect([row({ xact_rollback: '500', deadlocks: '80', temp_files: '900', blk_read_time: 9000, blk_write_time: 8000 })]);
    expect([service.lastCollectTime.get(instance.id) instanceof Date, service.pgLastStats.has(instance.id), mocks.execute.mock.calls.length]).toEqual([true, true, 0]);

    // All 4 incremental signals on round 2, none on unchanged round 3
    resetBaseline();
    await collect([row()]);
    const next = row({ xact_rollback: '35', deadlocks: '3', temp_files: '250', blk_read_time: 2100 });
    await collect([next]);
    expect([inserted().map(l => l.raw.delta), inserted().map(l => l.message)]).toEqual([[25, 2, 150, 2000], [expect.stringContaining('事务回滚'), expect.stringContaining('死锁'), expect.stringContaining('临时文件'), expect.stringContaining('I/O')]]);
    mocks.execute.mockClear(); await collect([next]); expect(mocks.execute).not.toHaveBeenCalled();

    // Directional I/O thresholds (#1023)
    const expIo = {
      read: { message: expect.stringContaining('读 +1400.00 ms'), raw: { datname: 'app', direction: 'read', blk_read_time: 2600, delta: 1400 } },
      write: { message: expect.stringContaining('写 +1750.00 ms'), raw: { datname: 'app', direction: 'write', blk_write_time: 3050, delta: 1750 } },
    };
    for (const [readTime, writeTime, dirs] of [[2600, 1300, ['read']], [1400, 3050, ['write']], [2600, 3050, ['read', 'write']], [1200, 1300, []]] as const) {
      resetBaseline();
      await collect([row({ blk_read_time: 1200, blk_write_time: 1300 })]);
      const nxt = row({ blk_read_time: readTime, blk_write_time: writeTime });
      await collect([nxt]);
      expect([inserted(), mocks.execute.mock.calls.length]).toEqual([dirs.map(d => expIo[d]), dirs.length ? 1 : 0]);
      await collect([nxt]); expect(mocks.execute).toHaveBeenCalledTimes(dirs.length ? 1 : 0);
    }
    resetBaseline();
    await collect([row({ blk_read_time: 100, blk_write_time: 2000 })]);
    await collect([row({ blk_read_time: 1000, blk_write_time: 2500 })]);
    expect(mocks.execute).not.toHaveBeenCalled();
    await collect([row({ blk_read_time: 1500, blk_write_time: 3001 })]);
    expect(inserted().map(l => l.raw)).toEqual([{ datname: 'app', direction: 'write', blk_write_time: 3001, delta: 501 }]);

    // Quiet rounds advance baseline; query/write/pool failure preserves baseline
    resetBaseline(); await collect([row()]); await collect([row({ xact_rollback: '20' })]); await collect([row({ xact_rollback: '30' })]);
    expect(mocks.execute).not.toHaveBeenCalled();
    await collect([row({ xact_rollback: '41' })]); expect(inserted()[0].raw.delta).toBe(11);

    resetBaseline(); await collect([row()]);
    const t0 = service.lastCollectTime.get(instance.id), s0 = service.pgLastStats.get(instance.id);
    mocks.query.mockRejectedValueOnce(new Error('query failed')); await databaseLogService.collectLogs();
    expect([service.lastCollectTime.get(instance.id), service.pgLastStats.get(instance.id)]).toEqual([t0, s0]);
    await collect([row({ xact_rollback: '35' })]); expect(inserted()[0].raw.delta).toBe(25);

    resetBaseline(); await collect([row()]);
    const t1 = service.lastCollectTime.get(instance.id), s1 = service.pgLastStats.get(instance.id);
    mocks.execute.mockRejectedValueOnce(new Error('write failed'));
    const nxtW = row({ xact_rollback: '35', deadlocks: '3', blk_read_time: 1500, blk_write_time: 2000 });
    await collect([nxtW]);
    expect([inserted().map(l => l.raw.delta), service.lastCollectTime.get(instance.id), service.pgLastStats.get(instance.id)]).toEqual([[25, 2, 1400, 2000], t1, s1]);
    mocks.execute.mockClear(); await collect([nxtW]); expect(inserted().map(l => l.raw.delta)).toEqual([25, 2, 1400, 2000]);
    await collect([nxtW]); expect(mocks.execute).toHaveBeenCalledTimes(1);

    resetBaseline(); await collect([row()]); const sPool = service.pgLastStats.get(instance.id);
    mocks.getPool.mockReturnValueOnce({ execute: mocks.execute }).mockReturnValueOnce(null);
    await collect([row({ xact_rollback: '35' })]); expect(service.pgLastStats.get(instance.id)).toBe(sPool);

    // Resets & counter regressions rebaseline cleanly
    for (const change of [{ stats_reset: new Date('2026-01-02T00:00:00Z') }, { xact_rollback: '0' }, { deadlocks: '0' }, { temp_files: '0' }, { blk_read_time: 0 }, { blk_write_time: 0 }]) {
      resetBaseline(); await collect([row({ blk_write_time: 10 })]);
      const rst = row({ xact_rollback: '100', deadlocks: '9', temp_files: '300', blk_read_time: 3000, blk_write_time: 2000, ...change });
      await collect([rst]); expect(mocks.execute).not.toHaveBeenCalled();
      await collect([{ ...rst, xact_rollback: String(Number(rst.xact_rollback) + 25), blk_write_time: rst.blk_write_time + 1500 }]);
      expect(inserted().map(l => l.raw.delta)).toEqual([25, 1500]);
    }

    // New/reappearing DB & instance isolation
    resetBaseline(); await collect([row()]);
    const added = row({ datname: 'new_db', xact_rollback: '999', deadlocks: '40' });
    await collect([row({ xact_rollback: '35' }), added]);
    expect([inserted().length, inserted()[0].raw.datname]).toEqual([1, 'app']);
    mocks.execute.mockClear(); await collect([row({ xact_rollback: '35' })]); await collect([row({ xact_rollback: '35' }), added]);
    expect(mocks.execute).not.toHaveBeenCalled();

    resetBaseline(); await collect([row()]); mocks.getAllInstances.mockResolvedValue([{ ...instance, id: 393 }]);
    await collect([row({ xact_rollback: '999' })]); expect(mocks.execute).not.toHaveBeenCalled();
  });

  it('reports log availability for oracle/dameng, pg/mysql probes, and on-demand withConnection', async () => {
    for (const db_type of ['oracle', 'dameng']) {
      resetBaseline(); mocks.execute.mockResolvedValue([[{ db_type, status: 'active', lifecycle_state: 'available', has_history: 1 }]]);
      expect([await databaseLogService.getAvailability(392), mocks.getConnection.mock.calls.length]).toEqual([{ source: null, sourceStatus: 'not-configured', hasHistory: true }, 0]);
    }
    resetBaseline();
    mocks.execute.mockResolvedValueOnce([[{ db_type: 'postgresql', status: 'active', lifecycle_state: 'available', has_history: 0 }]]).mockResolvedValueOnce([[{ db_type: 'mysql', status: 'active', lifecycle_state: 'available', has_history: 1 }]]);
    mocks.getConnection.mockReturnValue({ connected: true, pgClient: { query: mocks.query }, pool: { query: mocks.query } });
    mocks.query.mockResolvedValueOnce({ rows: [] }).mockRejectedValueOnce({ code: 'ER_TABLEACCESS_DENIED_ERROR' });
    expect([await databaseLogService.getAvailability(392), await databaseLogService.getAvailability(392)]).toEqual([{ source: 'pg_log', sourceStatus: 'available', hasHistory: false }, { source: 'mysql_error', sourceStatus: 'source-forbidden', hasHistory: true }]);
    expect(mocks.query).toHaveBeenNthCalledWith(1, expect.objectContaining({ text: expect.stringMatching(/pg_stat_database LIMIT 0$/) }));
    expect(mocks.query).toHaveBeenNthCalledWith(2, expect.objectContaining({ sql: expect.stringMatching(/error_log LIMIT 0$/) }));

    resetBaseline(); mocks.execute.mockResolvedValueOnce([[{ db_type: 'mysql', status: 'active', lifecycle_state: 'available', has_history: 0 }]]);
    mocks.getConnection.mockReturnValue(null);
    mocks.withConnection.mockImplementation(async (_id: number, fn: (c: any) => Promise<any>) => fn({ connected: true, pool: { query: mocks.query } }));
    mocks.query.mockResolvedValueOnce([[]]);
    expect(await databaseLogService.getAvailability(392)).toEqual({ source: 'mysql_error', sourceStatus: 'available', hasHistory: false });
    expect(mocks.withConnection).toHaveBeenCalledWith(392, expect.any(Function));

    resetBaseline(); mocks.execute.mockResolvedValueOnce([[{ db_type: 'mysql', status: 'active', lifecycle_state: 'available', has_history: 0 }]]);
    mocks.getConnection.mockReturnValue(null); mocks.withConnection.mockResolvedValueOnce(null);
    expect(await databaseLogService.getAvailability(392)).toEqual({ source: 'mysql_error', sourceStatus: 'connection-unavailable', hasHistory: false });
  });
});
