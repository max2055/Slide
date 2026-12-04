import { afterEach, describe, expect, it, vi } from 'vitest';
import { monitorCollector } from './monitor-collector.js';
import { dbConnection } from './db-connection.js';
import { databaseService } from './database-service.js';
import { instanceDatabaseService } from './instance-database-service.js';
import { metricsDatabaseService } from './metrics-database-service.js';
import { reportService } from './report-service.js';
import { instanceAccessLifecycle } from './resources/instance-access-lifecycle.js';
import { workflowExecution } from './workflows/execution-context.js';

vi.mock('./metrics/config/effective-state.js', () => ({ assetCollectionEnabled: async () => true }));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('MAX-398 slow-query collection, storage and report reading', () => {
  it.each([20, 0, null, undefined])('persists true minimum %s independently of avg100/max150', async min => {
    vi.stubEnv('METRICS_COLLECTION_ENABLED', 'true');
    vi.spyOn(instanceDatabaseService, 'getAllInstances').mockResolvedValue([{ id: 996, name: 'fixture' }] as any);
    vi.spyOn(databaseService, 'getSlowQueries').mockResolvedValue([{
      id: 'fixture', sql_text: 'select fixture', avg_time_ms: 100, max_time_ms: 150,
      min_time_ms: min, total_time_ms: 401, execution_count: 4, first_seen: '', last_seen: '',
    }]);
    const execute = vi.fn(async (sql: string, _params?: unknown[]) => {
      if (sql.startsWith('INSERT')) return [{ insertId: 1 }];
      return [[], []];
    });
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute } as any);
    await monitorCollector.collectSlowQueriesNow();
    const write = execute.mock.calls.find(([sql]) => sql.startsWith('INSERT'))!;
    expect(write[1]?.slice(3, 8)).toEqual([100, 150, min ?? null, 4, 401]);
  });

  it('updates unknown extrema to NULL, replacing earlier fabricated extrema', async () => {
    const execute = vi.fn().mockResolvedValueOnce([[{ id: 1 }]]).mockResolvedValueOnce([{ affectedRows: 1 }]);
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute } as any);
    await expect(metricsDatabaseService.recordSlowQuery({ instance_id: 996, sql_text: 'select fixture', sql_hash: 'fixture', avg_time_ms: 2000, min_time_ms: null, max_time_ms: null, execution_count: 5, total_time_ms: 10000 })).resolves.toMatchObject({ success: true });
    expect(execute.mock.calls[1][1].slice(0, 5)).toEqual([2000, null, null, 5, 10000]);
  });

  it('reads decimal durations as numbers for reports and thresholds while preserving unknown', async () => {
    const query = vi.fn().mockResolvedValue([[{ avg_time_ms: '2000.00', max_time_ms: null, min_time_ms: null, total_time_ms: '10000.00', execution_count: 5, sql_text: 'select fixture' }]]);
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ query } as any);
    const rows = await metricsDatabaseService.getSlowQueries(996);
    expect(rows[0]).toMatchObject({ avg_time_ms: 2000, max_time_ms: null, min_time_ms: null, total_time_ms: 10000 });
    expect((reportService as any).generateSlowQueryRecommendations(rows)[0]).toContain('2000ms');
    expect(rows.filter(q => q.avg_time_ms > 1000)).toHaveLength(1);
  });
});

describe('#1119 slow-query collection outcomes', () => {
  function source(rows: Awaited<ReturnType<typeof databaseService.getSlowQueries>>) {
    vi.stubEnv('METRICS_COLLECTION_ENABLED', 'true');
    vi.spyOn(instanceDatabaseService, 'getAllInstances').mockResolvedValue([{ id: 996 }] as never);
    vi.spyOn(databaseService, 'getSlowQueries').mockResolvedValue(rows);
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute: async () => [[], []] } as never);
  }
  const rows = ['A', 'B', 'C'].map(sql_text => ({
    id: sql_text, sql_text, avg_time_ms: 100, max_time_ms: 150, execution_count: 4, first_seen: '', last_seen: '',
  }));

  it('counts acknowledged writes and continues after a confirmed or uncertain failure', async () => {
    source([...rows, { ...rows[0], sql_text: 'D' }]);
    const save = vi.spyOn(metricsDatabaseService, 'recordSlowQuery')
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce({ success: false })
      .mockResolvedValueOnce({ success: false, outcomeUnknown: true })
      .mockResolvedValueOnce({ success: true });
    await expect(monitorCollector.collectSlowQueriesNow()).resolves.toEqual({
      succeeded: 2, failed: 1, unknownWrites: 1, emptySources: 0, unavailableSources: 0, enumerationFailed: false,
    });
    expect(save.mock.calls.map(([row]) => row.sql_text)).toEqual(['A', 'B', 'C', 'D']);
  });

  it.each([[[], 1, 0], [null, 0, 1]] as const)('distinguishes source result %j', async (result, emptySources, unavailableSources) => {
    source(result === null ? null : [...result]);
    const save = vi.spyOn(metricsDatabaseService, 'recordSlowQuery');
    await expect(monitorCollector.collectSlowQueriesNow()).resolves.toMatchObject({ emptySources, unavailableSources });
    expect(save).not.toHaveBeenCalled();
  });

  it('stops writing after cancellation and preserves the abort reason', async () => {
    source(rows);
    const controller = new AbortController();
    const reason = new Error('cancelled');
    const save = vi.spyOn(metricsDatabaseService, 'recordSlowQuery').mockImplementation(async () => {
      controller.abort(reason);
      return { success: true };
    });
    await expect(workflowExecution.run({ workerId: 'fixture', fencingToken: 1, signal: controller.signal },
      () => monitorCollector.collectSlowQueriesNow())).rejects.toBe(reason);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('checks instance availability again before each write', async () => {
    source(rows);
    vi.spyOn(instanceAccessLifecycle, 'assertAvailable').mockResolvedValueOnce().mockRejectedValueOnce(new Error('INSTANCE_REMOVED'));
    const save = vi.spyOn(metricsDatabaseService, 'recordSlowQuery').mockResolvedValue({ success: true });
    await expect(monitorCollector.collectSlowQueriesNow()).resolves.toMatchObject({ succeeded: 1, unavailableSources: 1 });
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('preserves cancellation if the last policy lookup returns disabled', async () => {
    source(rows);
    const controller = new AbortController();
    const reason = new Error('cancelled during policy lookup');
    vi.mocked(dbConnection.getPool).mockReturnValue({ execute: async () => {
      controller.abort(reason);
      return [[{ payload: '{}' }], []];
    } } as never);
    await expect(workflowExecution.run({ workerId: 'fixture', fencingToken: 1, signal: controller.signal },
      () => monitorCollector.collectSlowQueriesNow())).rejects.toBe(reason);
    expect(databaseService.getSlowQueries).not.toHaveBeenCalled();
  });

  it('prevents a mutation if the instance is withdrawn during the slow-query lookup', async () => {
    const execute = vi.fn(async (_sql: string) => [[{ id: 1 }]]);
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute } as never);
    vi.spyOn(instanceAccessLifecycle, 'assertAvailable').mockRejectedValue(new Error('INSTANCE_REMOVED'));
    await expect(metricsDatabaseService.recordSlowQuery({
      instance_id: 996, sql_text: 'select fixture', sql_hash: 'fixture', avg_time_ms: 100,
      min_time_ms: null, max_time_ms: null, execution_count: 4, total_time_ms: 400,
    })).resolves.toEqual({ success: false, error: 'SLOW_QUERY_RECORD_FAILED' });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.lastCall?.[0]).toMatch(/^SELECT id FROM slow_queries/);
  });
});
