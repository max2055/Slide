import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dbConnection } from '../db-connection.js';
import { CronJobDatabaseService, cronJobService } from './cron-job-service.js';
import { ScriptService, scriptService } from './script-service.js';
import { registerCronRoutes } from './cron-routes.js';
import { actorContextService } from '../auth/actor-context.js';
import { CronManager } from './cron-manager.js';

afterEach(() => vi.restoreAllMocks());
const actor = { userId: 7, permissions: ['*'], roles: ['admin'], instanceScopes: {} };

describe('MAX-414/415/418/420 storage failures', () => {
  const reads = [
    () => new CronJobDatabaseService().getJobs(),
    () => new CronJobDatabaseService().getEnabledJobs(),
    () => new CronJobDatabaseService().getJobById(1),
    () => new CronJobDatabaseService().getLogs(1),
    () => new ScriptService().getAllScripts(),
    () => new ScriptService().getScriptById(1),
    () => new ScriptService().deleteScript(1, actor as any),
  ];
  it.each(reads.map((read, i) => [i, read] as const))('propagates missing pool and driver failures: %s', async (_, read) => {
    const pool = vi.spyOn(dbConnection, 'getPool').mockReturnValue(null);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(read()).rejects.toThrow('CRON_STORAGE_UNAVAILABLE');
    pool.mockReturnValue({ execute: vi.fn().mockRejectedValue(new Error('password=secret SELECT private')) } as any);
    await expect(read()).rejects.toThrow('CRON_STORAGE_UNAVAILABLE');
    expect(JSON.stringify(log.mock.calls)).not.toContain('secret');
  });

  it('preserves genuine empty queries', async () => {
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute: vi.fn().mockResolvedValue([[]]) } as any);
    await expect(cronJobService.getJobs()).resolves.toEqual([]);
    await expect(cronJobService.getEnabledJobs()).resolves.toEqual([]);
    await expect(cronJobService.getJobById(1)).resolves.toBeNull();
    await expect(cronJobService.getLogs(1)).resolves.toEqual({ logs: [], total: 0 });
    await expect(scriptService.getAllScripts()).resolves.toEqual([]);
    await expect(scriptService.getScriptById(1)).resolves.toBeNull();
  });

  it.each([0, 1])('reports actual DELETE affectedRows=%s', async affectedRows => {
    const execute = vi.fn().mockResolvedValueOnce([[]]).mockResolvedValueOnce([{ affectedRows }]);
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute } as any);
    await expect(scriptService.deleteScript(1, actor as any)).resolves.toBe(affectedRows > 0);
    expect(execute.mock.calls[1][0]).toContain('DELETE FROM cron_scripts');
  });

  it('propagates DELETE failure after successful reference authorization', async () => {
    const execute = vi.fn().mockResolvedValueOnce([[]]).mockRejectedValueOnce(new Error('private SQL'));
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute } as any);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(scriptService.deleteScript(1, actor as any)).rejects.toThrow('CRON_STORAGE_UNAVAILABLE');
  });

  it('denies inaccessible references before DELETE', async () => {
    const execute = vi.fn().mockResolvedValue([[{ target_instance_id: 42 }]]);
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute } as any);
    await expect(scriptService.deleteScript(1, { userId: 8, permissions: [], instanceScopes: {} } as any))
      .rejects.toThrow('CRON_SCRIPT_ACCESS_DENIED');
    expect(execute).toHaveBeenCalledTimes(1);
  });

  async function app() {
    const server = Fastify();
    registerCronRoutes(server, async request => { (request as any).user = actor; }, () => undefined);
    return server;
  }
  it.each(['/jobs', '/jobs/1', '/scripts', '/scripts/1', '/jobs/1/logs'])('returns sanitized 503 for %s', async url => {
    vi.spyOn(dbConnection, 'getPool').mockReturnValue(null);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const server = await app();
    try {
      const response = await server.inject({ url: '/api/cron' + url });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({ error: 'CRON_STORAGE_UNAVAILABLE' });
    } finally { await server.close(); }
  });

  it('returns paginated execution records through a pending onSend hook', async () => {
    vi.spyOn(cronJobService, 'getJobById').mockResolvedValue({ id: 1, target_instance_id: 42 } as any);
    const execution = { id: 10, job_id: 1, run_id: 'owned-run', status: 'success',
      started_at: '2026-11-25T04:28:20.000Z', finished_at: '2026-11-25T04:28:21.000Z',
      structured_result: { success: true, rowCount: 1 } };
    const logs = vi.spyOn(cronJobService, 'getLogs')
      .mockResolvedValueOnce({ logs: [execution as any], total: 1 })
      .mockRejectedValueOnce(new Error('CRON_STORAGE_UNAVAILABLE'))
      .mockResolvedValueOnce({ logs: [], total: 1 });
    const server = Fastify();
    server.addHook('onSend', async (_request, _reply, payload) => {
      if (payload !== undefined) await new Promise<void>(resolve => setImmediate(resolve));
      return payload;
    });
    registerCronRoutes(server, async request => {
      (request as any).user = { userId: 8, permissions: ['cron:view'],
        instanceScopes: request.headers.authorization === 'scoped-reader' ? { 42: 'read-only' } : {} };
    }, () => undefined);
    try {
      const url = '/api/cron/jobs/1/logs?limit=100';
      const headers = { authorization: 'scoped-reader' };
      const loaded = await server.inject({ url, headers });
      expect(loaded.statusCode).toBe(200);
      expect(loaded.headers['content-type']).toMatch(/^application\/json/);
      expect(loaded.json()).toEqual({ logs: [execution], total: 1 });
      const failure = await server.inject({ url, headers });
      expect(failure.statusCode).toBe(503);
      expect(failure.json()).toEqual({ error: 'CRON_STORAGE_UNAVAILABLE' });
      const retry = await server.inject({ url: url + '&offset=1', headers });
      expect(retry.statusCode).toBe(200);
      expect(retry.json()).toEqual({ logs: [], total: 1 });
      const denied = await server.inject({ url });
      expect(denied.statusCode).toBe(404);
      expect(denied.json()).toEqual({ error: '定时任务不存在' });
      expect(logs.mock.calls).toEqual([[1, 100, 0], [1, 100, 0], [1, 100, 1]]);
    } finally { await server.close(); }
  });

  it('returns script inventory and detail JSON through a pending onSend hook for the T01 form', async () => {
    const script = { id: 37, name: 'read-only fixture', content: 'SELECT 1', script_type: 'sql',
      target_db_type: 'mysql', description: null, created_at: '2026-11-25', updated_at: '2026-11-25' } as const;
    vi.spyOn(scriptService, 'getAllScripts').mockResolvedValue([script]);
    vi.spyOn(scriptService, 'getScriptById')
      .mockResolvedValueOnce(script)
      .mockRejectedValueOnce(new Error('CRON_STORAGE_UNAVAILABLE'));
    const server = await app();
    server.addHook('onSend', async (_request, _reply, payload) => {
      if (payload !== undefined) await new Promise<void>(resolve => setImmediate(resolve));
      return payload;
    });
    try {
      const list = await server.inject('/api/cron/scripts');
      expect(list.statusCode).toBe(200);
      expect(list.headers['content-type']).toMatch(/^application\/json/);
      expect(list.json()).toEqual([script]);
      const detail = await server.inject('/api/cron/scripts/37');
      expect(detail.statusCode).toBe(200);
      expect(detail.headers['content-type']).toMatch(/^application\/json/);
      expect(detail.json()).toEqual(script);
      const failure = await server.inject('/api/cron/scripts/37');
      expect(failure.statusCode).toBe(503);
      expect(failure.json()).toEqual({ error: 'CRON_STORAGE_UNAVAILABLE' });
    } finally { await server.close(); }
  });

  it.each(['1.5', 'Infinity', '9007199254740992', '-1', 'abc', ''])('rejects invalid pagination %s before querying logs', async value => {
    vi.spyOn(cronJobService, 'getJobById').mockResolvedValue({ id: 1, target_instance_id: null } as any);
    const logs = vi.spyOn(cronJobService, 'getLogs');
    const server = await app();
    try {
      for (const key of ['limit', 'offset']) {
        const response = await server.inject({ url: '/api/cron/jobs/1/logs?' + key + '=' + value });
        expect(response.statusCode).toBe(400);
      }
      expect(logs).not.toHaveBeenCalled();
    } finally { await server.close(); }
  });

  it.each([
    ['empty', 200, { logs: [], total: 0 }],
    ['invalid pagination', 400, { error: 'CRON_INVALID_PAGINATION' }],
    ['missing job', 404, { error: '定时任务不存在' }],
    ['unavailable', 503, { error: 'CRON_STORAGE_UNAVAILABLE' }],
  ] as const)('MAX-715 sends cron log JSON with asynchronous serialization: %s', async (scenario, status, body) => {
    vi.spyOn(cronJobService, 'getJobById').mockResolvedValue(
      scenario === 'missing job' ? null : { id: 1, target_instance_id: null } as any);
    const logs = vi.spyOn(cronJobService, 'getLogs').mockResolvedValue({ logs: [], total: 0 });
    if (scenario === 'unavailable') logs.mockRejectedValue(new Error('CRON_STORAGE_UNAVAILABLE'));
    const server = await app();
    // Keep the JSON serialization pending when the async handler finishes.
    server.addHook('preSerialization', async (_request, _reply, payload) => {
      await new Promise<void>(resolve => setImmediate(resolve));
      return payload;
    });
    try {
      const origin = await server.listen({ host: '127.0.0.1', port: 0 });
      const limit = scenario === 'invalid pagination' ? 200 : 100;
      const response = await fetch(`${origin}/api/cron/jobs/1/logs?limit=${limit}&offset=1`, {
        signal: AbortSignal.timeout(3000),
      });
      expect(response.status).toBe(status);
      expect(response.headers.get('content-type')).toMatch(/^application\/json/);
      expect(await response.json()).toEqual(body);
      if (scenario === 'empty' || scenario === 'unavailable') {
        expect(logs).toHaveBeenCalledExactlyOnceWith(1, 100, 1);
      } else {
        expect(logs).not.toHaveBeenCalled();
      }
    } finally { await server.close(); }
  });

  it.each([false, true])('HTTP deletion success reflects storage result %s', async deleted => {
    vi.spyOn(scriptService, 'getScriptById').mockResolvedValue({ id: 1 } as any);
    vi.spyOn(scriptService, 'deleteScript').mockResolvedValue(deleted);
    const server = await app();
    try {
      const response = await server.inject({ method: 'DELETE', url: '/api/cron/scripts/1' });
      expect(response.statusCode).toBe(deleted ? 200 : 404);
    } finally { await server.close(); }
  });

  it('returns storage failure during script binding rather than script-not-found (#511)', async () => {
    vi.spyOn(actorContextService, 'loadActiveActor').mockResolvedValue(actor as any);
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute: vi.fn().mockResolvedValue([[]]) } as any);
    vi.spyOn(scriptService, 'getScriptById').mockRejectedValue(new Error('CRON_STORAGE_UNAVAILABLE'));
    const server = await app();
    try {
      const response = await server.inject({ method: 'POST', url: '/api/cron/jobs', payload: {
        name: 'test', task_description: 'test', cron_expr: '0 0 * * *', task_type: 'script', script_id: 1,
      } });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({ error: 'CRON_STORAGE_UNAVAILABLE' });
    } finally { await server.close(); }
  });

  it('rejects unsafe pagination at service boundary without issuing SQL', async () => {
    const execute = vi.fn();
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute } as any);
    for (const [limit, offset] of [[1.5, 0], [20, Infinity], [101, 0], [20, 2147483648]]) {
      await expect(cronJobService.getLogs(1, limit, offset)).rejects.toThrow('CRON_INVALID_PAGINATION');
    }
    expect(execute).not.toHaveBeenCalled();
  });

  it('fails scheduler reload visibly and stops scheduling on failed read', async () => {
    const manager = new CronManager({ getEnabledJobs: vi.fn().mockRejectedValue(new Error('CRON_STORAGE_UNAVAILABLE')) } as any, {} as any);
    (manager as any).running = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(manager.reload()).rejects.toThrow('CRON_STORAGE_UNAVAILABLE');
    expect((manager as any).running).toBe(true);
  });
  it('recovers through normal reload after a failed read without replaying executions (Chief R1)', async () => {
    const job = { id: 1, target_instance_id: null, resource_scope: { instanceIds: [] } };
    const read = vi.fn().mockRejectedValueOnce(new Error('CRON_STORAGE_UNAVAILABLE')).mockResolvedValue([job]);
    const owned = vi.fn().mockResolvedValue(undefined);
    const manager = new CronManager({ getEnabledJobs: read } as any, {} as any, undefined, undefined, owned);
    const schedule = vi.spyOn(manager as any, 'scheduleJob').mockImplementation(() => {});
    const execute = vi.spyOn(manager, 'executeJob');
    (manager as any).running = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(manager.reload()).rejects.toThrow('CRON_STORAGE_UNAVAILABLE');
    await manager.reload();
    expect(read).toHaveBeenCalledTimes(2);
    expect(schedule).toHaveBeenCalledWith(job);
    expect(execute).not.toHaveBeenCalled();
    await manager.stop();
    await manager.reload();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('does not schedule when stopped during loading or when ownership is lost (Chief R1)', async () => {
    let finish!: (rows: any[]) => void;
    const manager = new CronManager({ getEnabledJobs: () => new Promise(r => { finish = r; }) } as any, {} as any);
    const schedule = vi.spyOn(manager as any, 'scheduleJob').mockImplementation(() => {});
    (manager as any).running = true;
    const reload = manager.reload();
    await manager.stop();
    finish([{ id: 1 }]);
    await reload;
    expect(schedule).not.toHaveBeenCalled();
    const lost = new CronManager({ getEnabledJobs: async () => [{ id: 1 }] } as any, {} as any,
      undefined, undefined, async () => { throw new Error('WORKER_LEASE_LOST'); });
    (lost as any).running = true;
    const lostSchedule = vi.spyOn(lost as any, 'scheduleJob').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(lost.reload()).rejects.toThrow('WORKER_LEASE_LOST');
    expect(lostSchedule).not.toHaveBeenCalled();
  });

  it('keeps stored schedules but skips retired Slide monitoring handlers and target-instance SQL scripts', async () => {
    const configs = [
      ...['capacity.collect', 'alert.evaluate', 'fault.diagnose-unhealthy', 'notification.dispatch', 'database.logs.collect', 'report.schedule'].map((handler_key, index) => ({
        id: index + 1, handler_key, task_type: 'agent', target_instance_id: null, next_run_at: '2026-12-01T00:00:00Z', resource_scope: { instanceIds: [] },
      })),
      { id: 7, handler_key: null, task_type: 'script', target_instance_id: 9, next_run_at: '2026-12-01T00:00:00Z', resource_scope: { instanceIds: [9] } },
      { id: 8, handler_key: null, task_type: 'script', target_instance_id: null, next_run_at: null, resource_scope: { instanceIds: [] } },
    ];
    const updateNextRun = vi.fn(async () => true);
    const service = { getEnabledJobs: vi.fn(async () => configs), updateNextRun };
    const manager = new CronManager(service as any, {} as any);
    const schedule = vi.spyOn(manager as any, 'scheduleJob').mockImplementation(() => {});
    (manager as any).running = true;
    try {
      await manager.reload();
      expect(schedule.mock.calls.flat()).toEqual([configs[5], configs[7]]);
      expect(updateNextRun).toHaveBeenCalledWith(7, null);
      await expect(manager.triggerJob(configs[4] as any)).rejects.toThrow('SLIDE_MONITORING_CUTOVER');
      await expect(manager.triggerJob(configs[6] as any)).rejects.toThrow('DATABASE_INVESTIGATION_ONLY');
    } finally { await manager.stop(); }
  });

  it('enforces 409 retirement across cron create, update, toggle, run, and exposes retired metadata on read', async () => {
    const retiredLogJob = {
      id: 11, name: '数据库日志采集', task_description: 'logs', cron_expr: '0 */5 * * * *',
      enabled: false, task_type: 'agent', handler_key: 'database.logs.collect',
      principal_type: 'system-maintenance', identity_status: 'bound',
      target_instance_id: null, next_run_at: '2026-12-01T00:00:00Z',
    } as any;
    const legacyTargetSqlJob = {
      id: 12, name: '实例 SQL 定时脚本', task_description: 'SELECT 1', cron_expr: '0 0 * * *',
      enabled: true, task_type: 'script', handler_key: null, script_id: 5,
      principal_type: 'user', identity_status: 'bound', owner_user_id: 1,
      target_instance_id: 9, next_run_at: '2026-12-01T00:00:00Z',
    } as any;
    vi.spyOn(cronJobService, 'getJobs').mockResolvedValue([retiredLogJob, legacyTargetSqlJob]);
    vi.spyOn(cronJobService, 'getJobById').mockImplementation(async id => (
      id === 11 ? retiredLogJob : id === 12 ? legacyTargetSqlJob : null
    ));
    const toggle = vi.spyOn(cronJobService, 'toggleJob').mockResolvedValue(true);
    const update = vi.spyOn(cronJobService, 'updateJob').mockResolvedValue(true);
    const del = vi.spyOn(cronJobService, 'deleteJob').mockResolvedValue(true);
    const clearNext = vi.spyOn(cronJobService, 'updateNextRun').mockResolvedValue(true);
    const triggerJob = vi.fn();
    const reload = vi.fn(async () => {});

    const app = Fastify();
    registerCronRoutes(
      app,
      async req => { (req as any).user = { userId: 1, roles: ['admin'], permissions: ['*'] }; },
      () => ({ triggerJob, reload }) as any,
    );
    try {
      const list = await app.inject({ method: 'GET', url: '/api/cron/jobs' });
      expect(list.statusCode).toBe(200);
      expect(list.json()).toEqual([
        expect.objectContaining({ id: 11, enabled: false, next_run_at: null, retired: true, retired_reason: 'SLIDE_MONITORING_CUTOVER' }),
        expect.objectContaining({ id: 12, enabled: false, next_run_at: null, retired: true, retired_reason: 'DATABASE_INVESTIGATION_ONLY' }),
      ]);

      const createTargetSql = await app.inject({
        method: 'POST', url: '/api/cron/jobs',
        payload: { name: 'new-target-sql', task_description: 'SELECT 1', cron_expr: '0 0 * * *', task_type: 'script', script_id: 5, target_instance_id: 9 },
      });
      expect(createTargetSql.statusCode).toBe(409);
      expect(createTargetSql.json()).toEqual({ error: 'DATABASE_INVESTIGATION_ONLY' });

      const enableRetiredLog = await app.inject({ method: 'POST', url: '/api/cron/jobs/11/toggle', payload: { enabled: true } });
      expect(enableRetiredLog.statusCode).toBe(409);
      expect(enableRetiredLog.json()).toEqual({ error: 'SLIDE_MONITORING_CUTOVER' });

      const enableTargetSql = await app.inject({ method: 'POST', url: '/api/cron/jobs/12/toggle', payload: { enabled: true } });
      expect(enableTargetSql.statusCode).toBe(409);
      expect(enableTargetSql.json()).toEqual({ error: 'DATABASE_INVESTIGATION_ONLY' });

      const disableTargetSql = await app.inject({ method: 'POST', url: '/api/cron/jobs/12/toggle', payload: { enabled: false } });
      expect(disableTargetSql.statusCode).toBe(200);
      expect(toggle).toHaveBeenCalledWith(12, false);
      expect(clearNext).toHaveBeenCalledWith(12, null);

      const putRetiredLog = await app.inject({ method: 'PUT', url: '/api/cron/jobs/11', payload: { enabled: true } });
      expect(putRetiredLog.statusCode).toBe(409);
      expect(putRetiredLog.json()).toEqual({ error: 'SLIDE_MONITORING_CUTOVER' });

      for (const payload of [
        { cron_expr: '5 0 * * *' },
        { target_instance_id: null },
        { task_type: 'agent' },
        { enabled: false, target_instance_id: null },
      ]) {
        const putTargetSql = await app.inject({ method: 'PUT', url: '/api/cron/jobs/12', payload });
        expect(putTargetSql.statusCode, JSON.stringify(payload)).toBe(409);
        expect(putTargetSql.json()).toEqual({ error: 'DATABASE_INVESTIGATION_ONLY' });
      }
      expect(update).not.toHaveBeenCalled();

      toggle.mockClear();
      clearNext.mockClear();
      const putDisableOnly = await app.inject({ method: 'PUT', url: '/api/cron/jobs/12', payload: { enabled: false } });
      expect(putDisableOnly.statusCode).toBe(200);
      expect(toggle).toHaveBeenCalledWith(12, false);
      expect(clearNext).toHaveBeenCalledWith(12, null);
      expect(update).not.toHaveBeenCalled();

      const deleteRetiredLog = await app.inject({ method: 'DELETE', url: '/api/cron/jobs/11' });
      expect(deleteRetiredLog.statusCode).toBe(409);
      expect(deleteRetiredLog.json()).toEqual({ error: 'SLIDE_MONITORING_CUTOVER' });

      const deleteTargetSql = await app.inject({ method: 'DELETE', url: '/api/cron/jobs/12' });
      expect(deleteTargetSql.statusCode).toBe(409);
      expect(deleteTargetSql.json()).toEqual({ error: 'DATABASE_INVESTIGATION_ONLY' });
      expect(del).not.toHaveBeenCalled();

      const runRetiredLog = await app.inject({ method: 'POST', url: '/api/cron/jobs/11/run', payload: {} });
      expect(runRetiredLog.statusCode).toBe(409);
      expect(runRetiredLog.json()).toEqual({ error: 'SLIDE_MONITORING_CUTOVER' });

      const runTargetSql = await app.inject({ method: 'POST', url: '/api/cron/jobs/12/run', payload: {} });
      expect(runTargetSql.statusCode).toBe(409);
      expect(runTargetSql.json()).toEqual({ error: 'DATABASE_INVESTIGATION_ONLY' });
      expect(triggerJob).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('persists explicit enabled=false on create and binds platform SQL scripts with empty instance scope', async () => {
    const execute = vi.fn(async (sql: string) => {
      if (sql.startsWith('INSERT INTO cron_jobs ')) return [{ insertId: 55 }, []];
      throw new Error(`UNEXPECTED_SQL:${sql}`);
    });
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute } as any);
    vi.spyOn(actorContextService, 'loadActiveActor').mockResolvedValue(actor as any);
    vi.spyOn(scriptService, 'getScriptById').mockResolvedValue({
      id: 7, name: 'platform', content: 'SELECT 1 AS ok', script_type: 'sql',
      target_db_type: 'mysql', description: null, created_at: '2026-12-12', updated_at: '2026-12-12',
    });
    const reload = vi.fn(async () => {});
    const server = Fastify();
    registerCronRoutes(server, async req => { (req as any).user = actor; }, () => ({ reload }) as any);
    try {
      const invalidEnabled = await server.inject({
        method: 'POST', url: '/api/cron/jobs',
        payload: { name: 'bad-enabled', task_description: 'SELECT 1', cron_expr: '0 0 * * *', enabled: 'false' },
      });
      expect(invalidEnabled.statusCode).toBe(400);
      expect(invalidEnabled.json()).toEqual({ error: 'CRON_INVALID_ENABLED' });

      const created = await server.inject({
        method: 'POST', url: '/api/cron/jobs',
        payload: {
          name: 'platform-disabled',
          task_description: 'SELECT 1 AS ok',
          cron_expr: '0 0 * * *',
          task_type: 'script',
          script_id: 7,
          target_instance_id: null,
          enabled: false,
        },
      });
      expect(created.statusCode).toBe(201);
      expect(execute).toHaveBeenCalledTimes(1);
      const [, values] = execute.mock.calls[0] as unknown as [string, unknown[]];
      expect(JSON.parse(values[11] as string)).toEqual({
        version: 1, targetInstanceId: null, instanceIds: [], serverIds: [], networkDeviceIds: [],
      });
      expect(values[14]).toBe(0);
    } finally {
      await server.close();
    }
  });

  it('serializes concurrent reloads so a stale blocked reload never leaks an old-schedule timer', async () => {
    let releaseFirstUpdate!: () => void;
    let firstUpdateEntered!: () => void;
    const entered = new Promise<void>(resolve => { firstUpdateEntered = resolve; });
    const blocked = new Promise<void>(resolve => { releaseFirstUpdate = resolve; });
    let updateCall = 0;
    const fastConfig = { id: 22, name: 'fast', cron_expr: '*/1 * * * * *', enabled: true, task_type: 'script', target_instance_id: null, timezone: 'UTC', resource_scope: { instanceIds: [] } };
    const slowConfig = { ...fastConfig, cron_expr: '0 0 1 1 *' };
    let currentConfigs = [fastConfig];
    const getEnabledJobs = vi.fn(async () => currentConfigs);
    const updateNextRun = vi.fn(async () => {
      updateCall++;
      if (updateCall === 1) {
        firstUpdateEntered();
        await blocked;
      }
      return true;
    });
    const manager = new CronManager({ getEnabledJobs, updateNextRun } as any, {} as any);
    const triggerSpy = vi.spyOn(manager, 'triggerJob').mockResolvedValue({} as any);
    (manager as any).running = true;
    try {
      const firstReload = manager.reload();
      await entered;
      currentConfigs = [slowConfig];
      const secondReload = manager.reload();
      releaseFirstUpdate();
      await Promise.all([firstReload, secondReload]);

      expect(manager.getStatus().scheduledJobs).toBe(1);
      expect((manager as any).scheduledConfigs.get(22)?.cron_expr).toBe('0 0 1 1 *');
      await new Promise(resolve => setTimeout(resolve, 1500));
      expect(triggerSpy).not.toHaveBeenCalled();
    } finally {
      await manager.stop();
    }
  });

  it('clears script_id and script_binding when switching a platform script to agent and rejects non-boolean toggle enabled', async () => {
    const existingScriptJob = {
      id: 20, name: 'platform-sql', task_description: 'SELECT 7 AS qualified_value', cron_expr: '0 0 1 1 *',
      enabled: false, task_type: 'script', handler_key: null, script_id: 7,
      script_binding: { version: 1, scriptId: 7, targetInstanceId: null, sha256: 'a'.repeat(64), content: 'SELECT 7 AS qualified_value', capability: 'read-only', authorizedBy: '7', boundAt: '2026-12-12T00:00:00Z' },
      principal_type: 'user', identity_status: 'bound', owner_user_id: 7,
      target_instance_id: null, resource_scope: { version: 1, targetInstanceId: null, instanceIds: [], serverIds: [], networkDeviceIds: [] },
    } as any;
    vi.spyOn(cronJobService, 'getJobById').mockResolvedValue(existingScriptJob);
    vi.spyOn(actorContextService, 'loadActiveActor').mockResolvedValue(actor as any);
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute: vi.fn(async () => [[{ id: 3 }], []]) } as any);
    const update = vi.spyOn(cronJobService, 'updateJob').mockResolvedValue(true);
    const toggle = vi.spyOn(cronJobService, 'toggleJob').mockResolvedValue(true);
    const reload = vi.fn(async () => {});
    const server = Fastify();
    registerCronRoutes(server, async req => { (req as any).user = actor; }, () => ({ reload }) as any);
    try {
      const switched = await server.inject({
        method: 'PUT', url: '/api/cron/jobs/20',
        payload: { task_type: 'agent', task_description: '每天生成一次平台任务状态摘要' },
      });
      expect(switched.statusCode).toBe(200);
      expect(update).toHaveBeenCalledWith(20, expect.objectContaining({
        task_type: 'agent',
        task_description: '每天生成一次平台任务状态摘要',
        script_id: null,
        script_binding: null,
        resource_scope: { version: 1, targetInstanceId: null, instanceIds: [3], serverIds: [], networkDeviceIds: [] },
      }));

      for (const badEnabled of ['false', 'true', 1, 0, null]) {
        const badToggle = await server.inject({
          method: 'POST', url: '/api/cron/jobs/20/toggle',
          payload: { enabled: badEnabled },
        });
        expect(badToggle.statusCode, String(badEnabled)).toBe(400);
        expect(badToggle.json()).toEqual({ error: 'CRON_INVALID_ENABLED' });
      }
      expect(toggle).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });

  it('rejects empty or blank cron_expr/timezone on PUT and isolates invalid stored cron rows from healthy jobs', async () => {
    const healthyJob = {
      id: 18, name: 'healthy', task_description: 'SELECT 1', cron_expr: '*/2 * * * * *',
      enabled: true, task_type: 'script', handler_key: null, script_id: 7,
      script_binding: { version: 1, scriptId: 7, targetInstanceId: null, sha256: 'a'.repeat(64), content: 'SELECT 1', capability: 'read-only', authorizedBy: '7' },
      principal_type: 'user', identity_status: 'bound', owner_user_id: 7,
      target_instance_id: null, timezone: 'UTC', resource_scope: { version: 1, targetInstanceId: null, instanceIds: [], serverIds: [], networkDeviceIds: [] },
    } as any;
    const editedJob = { ...healthyJob, id: 19, name: 'edited' };
    vi.spyOn(cronJobService, 'getJobById').mockResolvedValue(editedJob);
    vi.spyOn(actorContextService, 'loadActiveActor').mockResolvedValue(actor as any);
    const update = vi.spyOn(cronJobService, 'updateJob').mockResolvedValue(true);
    const reload = vi.fn(async () => {});
    const server = Fastify();
    registerCronRoutes(server, async req => { (req as any).user = actor; }, () => ({ reload }) as any);
    try {
      for (const payload of [{ cron_expr: '' }, { cron_expr: '   ' }, { cron_expr: null }, { timezone: '' }, { timezone: '   ' }]) {
        const res = await server.inject({ method: 'PUT', url: '/api/cron/jobs/19', payload });
        expect(res.statusCode, JSON.stringify(payload)).toBe(400);
        expect(res.json()).toEqual({ error: '无效的 cron 表达式或时区' });
      }
      expect(update).not.toHaveBeenCalled();
      expect(reload).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }

    // Defense-in-depth: a single corrupted cron_expr in storage must not stop healthy jobs during reload.
    const corrupted = { ...editedJob, cron_expr: '' };
    const manager = new CronManager(
      { getEnabledJobs: vi.fn(async () => [healthyJob, corrupted]), updateNextRun: vi.fn(async () => true) } as any,
      {} as any,
    );
    vi.spyOn(console, 'error').mockImplementation(() => {});
    (manager as any).running = true;
    try {
      await manager.reload();
      expect(manager.getStatus().scheduledJobs).toBe(1);
      expect((manager as any).jobs.has(18)).toBe(true);
      expect((manager as any).jobs.has(19)).toBe(false);
    } finally {
      await manager.stop();
    }
  });

  it('keeps unchanged healthy timers running while stopping invalidated jobs immediately during a blocked reload', async () => {
    let releaseMiddleLock!: () => void;
    let middleLockEntered!: () => void;
    const entered = new Promise<void>(resolve => { middleLockEntered = resolve; });
    const blocked = new Promise<void>(resolve => { releaseMiddleLock = resolve; });

    const job20Fast: any = { id: 20, name: 'a-job20', cron_expr: '*/1 * * * * *', enabled: true, task_type: 'script', target_instance_id: null, timezone: 'UTC', next_run_at: '2026-12-12T00:00:00Z', resource_scope: { instanceIds: [] } };
    const job20Yearly: any = { ...job20Fast, cron_expr: '0 0 1 1 *' };
    const job21Middle: any = { id: 21, name: 'b-job21', cron_expr: '0 0 1 1 *', enabled: true, task_type: 'script', target_instance_id: null, timezone: 'UTC', next_run_at: null, resource_scope: { instanceIds: [] } };
    const job22Fast: any = { id: 22, name: 'c-job22', description: 'initial', cron_expr: '*/1 * * * * *', enabled: true, task_type: 'script', target_instance_id: null, timezone: 'UTC', next_run_at: '2026-12-12T00:00:00Z', resource_scope: { instanceIds: [] } };

    let blockJob21 = false;
    let currentConfigs: any[] = [job20Fast, job21Middle, job22Fast];
    const getEnabledJobs = vi.fn(async () => currentConfigs);
    const updateNextRun = vi.fn(async (id: number) => {
      if (id === 21 && blockJob21) {
        blockJob21 = false;
        middleLockEntered();
        await blocked;
      }
      return true;
    });
    const manager = new CronManager({ getEnabledJobs, updateNextRun } as any, {} as any);
    const triggered: number[] = [];
    vi.spyOn(manager, 'triggerJob').mockImplementation(async (cfg: any) => {
      triggered.push(cfg.id);
      return {} as any;
    });
    (manager as any).running = true;
    try {
      // Initial committed schedule for 20, 21, 22
      await manager.reload();
      const job22InitialTimer = (manager as any).jobs.get(22);
      expect(job22InitialTimer).toBeTruthy();

      // Force job 21 to re-persist next_run_at and block on its lock during reload #1
      blockJob21 = true;
      currentConfigs = [job20Fast, { ...job21Middle, cron_expr: '0 5 1 1 *' }, { ...job22Fast, description: 'desc-changed' }];
      const reload1 = manager.reload({ invalidatedJobIds: [21] });
      await entered;

      // While reload #1 is blocked on job 21:
      // 1) job 22 MUST retain its original active timer (not stopped/dropped)
      expect((manager as any).jobs.get(22)).toBe(job22InitialTimer);

      // 2) Mutating job 20 to yearly immediately stops job 20's old 1s timer before reload #1 even unblocks
      currentConfigs = [job20Yearly, { ...job21Middle, cron_expr: '0 5 1 1 *' }, { ...job22Fast, description: 'desc-changed' }];
      const reload2 = manager.reload({ invalidatedJobIds: [20] });
      expect((manager as any).jobs.has(20)).toBe(false);

      triggered.length = 0;
      await new Promise(resolve => setTimeout(resolve, 1300));
      // Job 20 must have 0 stale runs; job 22 must still be ticking!
      expect(triggered.filter(id => id === 20)).toHaveLength(0);
      expect(triggered.filter(id => id === 22).length).toBeGreaterThanOrEqual(1);

      releaseMiddleLock();
      await Promise.all([reload1, reload2]);
      expect(manager.getStatus().scheduledJobs).toBe(3);
      expect((manager as any).scheduledConfigs.get(20)?.cron_expr).toBe('0 0 1 1 *');
      expect((manager as any).jobs.get(22)).toBe(job22InitialTimer);
    } finally {
      await manager.stop();
    }
  });

});
