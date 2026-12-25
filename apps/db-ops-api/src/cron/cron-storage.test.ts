import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDeferred } from '../../tests/helpers/index.js';
import { dbConnection } from '../db-connection.js';
import { CronJobDatabaseService, cronJobService } from './cron-job-service.js';
import { ScriptService, scriptService } from './script-service.js';
import { registerCronRoutes } from './cron-routes.js';
import { actorContextService } from '../auth/actor-context.js';
import { CronManager } from './cron-manager.js';

const apps: FastifyInstance[] = [];
const managers: CronManager[] = [];
const actor = { userId: 7, permissions: ['*'], roles: ['admin'], instanceScopes: {} };

function makeApp(getManager: () => any = () => undefined, auth: (req: any) => Promise<void> = async (req) => { req.user = actor; }) {
  const server = Fastify();
  apps.push(server);
  registerCronRoutes(server, auth, getManager);
  return server;
}

function makeManager(svc: any, owned?: any) {
  const mgr = new CronManager(svc, {} as any, undefined, undefined, owned);
  managers.push(mgr);
  (mgr as any).running = true;
  return mgr;
}

afterEach(async () => {
  await Promise.all(managers.splice(0).map((m) => m.stop()));
  await Promise.all(apps.splice(0).map((a) => a.close()));
  vi.restoreAllMocks();
});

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

  it('preserves genuine empty queries and reports DELETE results/failures/access denial', async () => {
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute: vi.fn().mockResolvedValue([[]]) } as any);
    await expect(cronJobService.getJobs()).resolves.toEqual([]);
    await expect(cronJobService.getEnabledJobs()).resolves.toEqual([]);
    await expect(cronJobService.getJobById(1)).resolves.toBeNull();
    await expect(cronJobService.getLogs(1)).resolves.toEqual({ logs: [], total: 0 });
    await expect(scriptService.getAllScripts()).resolves.toEqual([]);
    await expect(scriptService.getScriptById(1)).resolves.toBeNull();

    for (const affectedRows of [0, 1]) {
      const execute = vi.fn().mockResolvedValueOnce([[]]).mockResolvedValueOnce([{ affectedRows }]);
      vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute } as any);
      await expect(scriptService.deleteScript(1, actor as any)).resolves.toBe(affectedRows > 0);
      expect(execute.mock.calls[1][0]).toContain('DELETE FROM cron_scripts');
    }

    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute: vi.fn().mockResolvedValueOnce([[]]).mockRejectedValueOnce(new Error('private SQL')) } as any);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(scriptService.deleteScript(1, actor as any)).rejects.toThrow('CRON_STORAGE_UNAVAILABLE');

    const deniedExec = vi.fn().mockResolvedValue([[{ target_instance_id: 42 }]]);
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute: deniedExec } as any);
    await expect(scriptService.deleteScript(1, { userId: 8, permissions: [], instanceScopes: {} } as any)).rejects.toThrow('CRON_SCRIPT_ACCESS_DENIED');
    expect(deniedExec).toHaveBeenCalledTimes(1);
  });

  it.each(['/jobs', '/jobs/1', '/scripts', '/scripts/1', '/jobs/1/logs'])('returns sanitized 503 for %s', async (url) => {
    vi.spyOn(dbConnection, 'getPool').mockReturnValue(null);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await makeApp().inject({ url: '/api/cron' + url });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'CRON_STORAGE_UNAVAILABLE' });
  });

  it('returns paginated execution records and script inventory/detail JSON through a pending onSend hook', async () => {
    const addDelayHook = (s: FastifyInstance) => s.addHook('onSend', async (_req, _rep, payload) => { if (payload !== undefined) await new Promise<void>((r) => setImmediate(r)); return payload; });

    vi.spyOn(cronJobService, 'getJobById').mockResolvedValue({ id: 1, target_instance_id: 42 } as any);
    const execution = { id: 10, job_id: 1, run_id: 'owned-run', status: 'success', started_at: '2026-11-25T04:28:20.000Z', finished_at: '2026-11-25T04:28:21.000Z', structured_result: { success: true, rowCount: 1 } };
    const logs = vi.spyOn(cronJobService, 'getLogs')
      .mockResolvedValueOnce({ logs: [execution as any], total: 1 })
      .mockRejectedValueOnce(new Error('CRON_STORAGE_UNAVAILABLE'))
      .mockResolvedValueOnce({ logs: [], total: 1 });
    const s1 = makeApp(() => undefined, async (req) => { req.user = { userId: 8, permissions: ['cron:view'], instanceScopes: req.headers.authorization === 'scoped-reader' ? { 42: 'read-only' } : {} }; });
    addDelayHook(s1);
    const url = '/api/cron/jobs/1/logs?limit=100', headers = { authorization: 'scoped-reader' };
    const loaded = await s1.inject({ url, headers });
    expect(loaded.statusCode).toBe(200);
    expect(loaded.headers['content-type']).toMatch(/^application\/json/);
    expect(loaded.json()).toEqual({ logs: [execution], total: 1 });
    expect((await s1.inject({ url, headers })).statusCode).toBe(503);
    expect((await s1.inject({ url: url + '&offset=1', headers })).json()).toEqual({ logs: [], total: 1 });
    const denied = await s1.inject({ url });
    expect(denied.statusCode).toBe(404);
    expect(denied.json()).toEqual({ error: '定时任务不存在' });
    expect(logs.mock.calls).toEqual([[1, 100, 0], [1, 100, 0], [1, 100, 1]]);

    const script = { id: 37, name: 'read-only fixture', content: 'SELECT 1', script_type: 'sql', target_db_type: 'mysql', description: null, created_at: '2026-11-25', updated_at: '2026-11-25' } as const;
    vi.spyOn(scriptService, 'getAllScripts').mockResolvedValue([script]);
    vi.spyOn(scriptService, 'getScriptById').mockResolvedValueOnce(script).mockRejectedValueOnce(new Error('CRON_STORAGE_UNAVAILABLE'));
    const s2 = makeApp();
    addDelayHook(s2);
    for (const [path, status, body] of [['/api/cron/scripts', 200, [script]], ['/api/cron/scripts/37', 200, script], ['/api/cron/scripts/37', 503, { error: 'CRON_STORAGE_UNAVAILABLE' }]] as const) {
      const r = await s2.inject(path);
      expect(r.statusCode).toBe(status);
      if (status === 200) expect(r.headers['content-type']).toMatch(/^application\/json/);
      expect(r.json()).toEqual(body);
    }
  });

  it('rejects invalid pagination at route and service boundaries without querying SQL', async () => {
    vi.spyOn(cronJobService, 'getJobById').mockResolvedValue({ id: 1, target_instance_id: null } as any);
    const logs = vi.spyOn(cronJobService, 'getLogs');
    const server = makeApp();
    for (const value of ['1.5', 'Infinity', '9007199254740992', '-1', 'abc', '']) {
      for (const key of ['limit', 'offset']) expect((await server.inject({ url: `/api/cron/jobs/1/logs?${key}=${value}` })).statusCode).toBe(400);
    }
    expect(logs).not.toHaveBeenCalled();

    const execute = vi.fn();
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute } as any);
    for (const [limit, offset] of [[1.5, 0], [20, Infinity], [101, 0], [20, 2147483648]]) {
      await expect(cronJobService.getLogs(1, limit, offset)).rejects.toThrow('CRON_INVALID_PAGINATION');
    }
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    ['empty', 200, { logs: [], total: 0 }],
    ['invalid pagination', 400, { error: 'CRON_INVALID_PAGINATION' }],
    ['missing job', 404, { error: '定时任务不存在' }],
    ['unavailable', 503, { error: 'CRON_STORAGE_UNAVAILABLE' }],
  ] as const)('MAX-715 sends cron log JSON with asynchronous serialization: %s', async (scenario, status, body) => {
    vi.spyOn(cronJobService, 'getJobById').mockResolvedValue(scenario === 'missing job' ? null : { id: 1, target_instance_id: null } as any);
    const logs = vi.spyOn(cronJobService, 'getLogs').mockResolvedValue({ logs: [], total: 0 });
    if (scenario === 'unavailable') logs.mockRejectedValue(new Error('CRON_STORAGE_UNAVAILABLE'));
    const server = makeApp();
    server.addHook('preSerialization', async (_req, _rep, payload) => { await new Promise<void>((r) => setImmediate(r)); return payload; });
    const origin = await server.listen({ host: '127.0.0.1', port: 0 });
    const limit = scenario === 'invalid pagination' ? 200 : 100;
    const response = await fetch(`${origin}/api/cron/jobs/1/logs?limit=${limit}&offset=1`, { signal: AbortSignal.timeout(3000) });
    expect(response.status).toBe(status);
    expect(response.headers.get('content-type')).toMatch(/^application\/json/);
    expect(await response.json()).toEqual(body);
    if (scenario === 'empty' || scenario === 'unavailable') expect(logs).toHaveBeenCalledExactlyOnceWith(1, 100, 1);
    else expect(logs).not.toHaveBeenCalled();
  });

  it('reflects DELETE storage result and propagates storage failure during script binding (#511)', async () => {
    vi.spyOn(scriptService, 'getScriptById').mockResolvedValue({ id: 1 } as any);
    const del = vi.spyOn(scriptService, 'deleteScript').mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const server = makeApp();
    expect((await server.inject({ method: 'DELETE', url: '/api/cron/scripts/1' })).statusCode).toBe(404);
    expect((await server.inject({ method: 'DELETE', url: '/api/cron/scripts/1' })).statusCode).toBe(200);
    expect(del).toHaveBeenCalledTimes(2);

    vi.spyOn(actorContextService, 'loadActiveActor').mockResolvedValue(actor as any);
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute: vi.fn().mockResolvedValue([[]]) } as any);
    vi.spyOn(scriptService, 'getScriptById').mockRejectedValueOnce(new Error('CRON_STORAGE_UNAVAILABLE'));
    const createRes = await server.inject({ method: 'POST', url: '/api/cron/jobs', payload: { name: 'test', task_description: 'test', cron_expr: '0 0 * * *', task_type: 'script', script_id: 1 } });
    expect(createRes.statusCode).toBe(503);
    expect(createRes.json()).toEqual({ error: 'CRON_STORAGE_UNAVAILABLE' });
  });

  it('handles scheduler reload failures, recovery, stop-during-load, and lease loss (Chief R1)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const failMgr = makeManager({ getEnabledJobs: vi.fn().mockRejectedValue(new Error('CRON_STORAGE_UNAVAILABLE')) });
    await expect(failMgr.reload()).rejects.toThrow('CRON_STORAGE_UNAVAILABLE');
    expect((failMgr as any).running).toBe(true);

    const job = { id: 1, target_instance_id: null, resource_scope: { instanceIds: [] } };
    const read = vi.fn().mockRejectedValueOnce(new Error('CRON_STORAGE_UNAVAILABLE')).mockResolvedValue([job]);
    const recMgr = makeManager({ getEnabledJobs: read }, vi.fn().mockResolvedValue(undefined));
    const schedule = vi.spyOn(recMgr as any, 'scheduleJob').mockImplementation(() => {});
    const execute = vi.spyOn(recMgr, 'executeJob');
    await expect(recMgr.reload()).rejects.toThrow('CRON_STORAGE_UNAVAILABLE');
    await recMgr.reload();
    expect(read).toHaveBeenCalledTimes(2);
    expect(schedule).toHaveBeenCalledWith(job);
    expect(execute).not.toHaveBeenCalled();
    await recMgr.stop();
    await recMgr.reload();
    expect(read).toHaveBeenCalledTimes(2);

    const pendingLoad = createDeferred<any[]>();
    const stopMgr = makeManager({ getEnabledJobs: () => pendingLoad.promise });
    const stopSched = vi.spyOn(stopMgr as any, 'scheduleJob').mockImplementation(() => {});
    const reload = stopMgr.reload();
    await stopMgr.stop();
    pendingLoad.resolve([{ id: 1 }]);
    await reload;
    expect(stopSched).not.toHaveBeenCalled();

    const lostMgr = makeManager({ getEnabledJobs: async () => [{ id: 1 }] }, async () => { throw new Error('WORKER_LEASE_LOST'); });
    const lostSched = vi.spyOn(lostMgr as any, 'scheduleJob').mockImplementation(() => {});
    await expect(lostMgr.reload()).rejects.toThrow('WORKER_LEASE_LOST');
    expect(lostSched).not.toHaveBeenCalled();
  });

  it('keeps stored schedules but skips retired Slide monitoring handlers and target-instance SQL scripts', async () => {
    const configs = [
      ...['capacity.collect', 'alert.evaluate', 'fault.diagnose-unhealthy', 'notification.dispatch', 'database.logs.collect', 'report.schedule'].map((handler_key, i) => ({
        id: i + 1, handler_key, task_type: 'agent', target_instance_id: null, next_run_at: '2026-12-01T00:00:00Z', resource_scope: { instanceIds: [] },
      })),
      { id: 7, handler_key: null, task_type: 'script', target_instance_id: 9, next_run_at: '2026-12-01T00:00:00Z', resource_scope: { instanceIds: [9] } },
      { id: 8, handler_key: null, task_type: 'script', target_instance_id: null, next_run_at: null, resource_scope: { instanceIds: [] } },
    ];
    const updateNextRun = vi.fn(async () => true);
    const manager = makeManager({ getEnabledJobs: vi.fn(async () => configs), updateNextRun });
    const schedule = vi.spyOn(manager as any, 'scheduleJob').mockImplementation(() => {});
    await manager.reload();
    expect(schedule.mock.calls.flat()).toEqual([configs[5], configs[7]]);
    expect(updateNextRun).toHaveBeenCalledWith(7, null);
    await expect(manager.triggerJob(configs[4] as any)).rejects.toThrow('SLIDE_MONITORING_CUTOVER');
    await expect(manager.triggerJob(configs[6] as any)).rejects.toThrow('DATABASE_INVESTIGATION_ONLY');
  });

  it('enforces 409 retirement across cron create, update, toggle, run, and exposes retired metadata on read', async () => {
    const retiredLogJob = { id: 11, name: '数据库日志采集', task_description: 'logs', cron_expr: '0 */5 * * * *', enabled: false, task_type: 'agent', handler_key: 'database.logs.collect', principal_type: 'system-maintenance', identity_status: 'bound', target_instance_id: null, next_run_at: '2026-12-01T00:00:00Z' } as any;
    const legacyTargetSqlJob = { id: 12, name: '实例 SQL 定时脚本', task_description: 'SELECT 1', cron_expr: '0 0 * * *', enabled: true, task_type: 'script', handler_key: null, script_id: 5, principal_type: 'user', identity_status: 'bound', owner_user_id: 1, target_instance_id: 9, next_run_at: '2026-12-01T00:00:00Z' } as any;
    vi.spyOn(cronJobService, 'getJobs').mockResolvedValue([retiredLogJob, legacyTargetSqlJob]);
    vi.spyOn(cronJobService, 'getJobById').mockImplementation(async (id) => (id === 11 ? retiredLogJob : id === 12 ? legacyTargetSqlJob : null));
    const toggle = vi.spyOn(cronJobService, 'toggleJob').mockResolvedValue(true);
    const update = vi.spyOn(cronJobService, 'updateJob').mockResolvedValue(true);
    const del = vi.spyOn(cronJobService, 'deleteJob').mockResolvedValue(true);
    const clearNext = vi.spyOn(cronJobService, 'updateNextRun').mockResolvedValue(true);
    const triggerJob = vi.fn();
    const app = makeApp(() => ({ triggerJob, reload: vi.fn(async () => {}) }), async (req) => { req.user = { userId: 1, roles: ['admin'], permissions: ['*'] }; });

    const list = await app.inject({ method: 'GET', url: '/api/cron/jobs' });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual([
      expect.objectContaining({ id: 11, enabled: false, next_run_at: null, retired: true, retired_reason: 'SLIDE_MONITORING_CUTOVER' }),
      expect.objectContaining({ id: 12, enabled: false, next_run_at: null, retired: true, retired_reason: 'DATABASE_INVESTIGATION_ONLY' }),
    ]);

    const conflictCases: Array<[any, string, any, string]> = [
      ['POST', '/api/cron/jobs', { name: 'new-target-sql', task_description: 'SELECT 1', cron_expr: '0 0 * * *', task_type: 'script', script_id: 5, target_instance_id: 9 }, 'DATABASE_INVESTIGATION_ONLY'],
      ['POST', '/api/cron/jobs/11/toggle', { enabled: true }, 'SLIDE_MONITORING_CUTOVER'],
      ['POST', '/api/cron/jobs/12/toggle', { enabled: true }, 'DATABASE_INVESTIGATION_ONLY'],
      ['PUT', '/api/cron/jobs/11', { enabled: true }, 'SLIDE_MONITORING_CUTOVER'],
      ['PUT', '/api/cron/jobs/12', { cron_expr: '5 0 * * *' }, 'DATABASE_INVESTIGATION_ONLY'],
      ['PUT', '/api/cron/jobs/12', { target_instance_id: null }, 'DATABASE_INVESTIGATION_ONLY'],
      ['PUT', '/api/cron/jobs/12', { task_type: 'agent' }, 'DATABASE_INVESTIGATION_ONLY'],
      ['PUT', '/api/cron/jobs/12', { enabled: false, target_instance_id: null }, 'DATABASE_INVESTIGATION_ONLY'],
      ['DELETE', '/api/cron/jobs/11', undefined, 'SLIDE_MONITORING_CUTOVER'],
      ['DELETE', '/api/cron/jobs/12', undefined, 'DATABASE_INVESTIGATION_ONLY'],
      ['POST', '/api/cron/jobs/11/run', {}, 'SLIDE_MONITORING_CUTOVER'],
      ['POST', '/api/cron/jobs/12/run', {}, 'DATABASE_INVESTIGATION_ONLY'],
    ];
    for (const [method, url, payload, err] of conflictCases) {
      const r = await app.inject({ method, url, ...(payload !== undefined ? { payload } : {}) });
      expect(r.statusCode, `${method} ${url}`).toBe(409);
      expect(r.json()).toEqual({ error: err });
    }
    expect(update).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
    expect(triggerJob).not.toHaveBeenCalled();

    for (const req of [{ method: 'POST' as const, url: '/api/cron/jobs/12/toggle', payload: { enabled: false } }, { method: 'PUT' as const, url: '/api/cron/jobs/12', payload: { enabled: false } }]) {
      toggle.mockClear(); clearNext.mockClear();
      expect((await app.inject(req)).statusCode).toBe(200);
      expect(toggle).toHaveBeenCalledWith(12, false);
      expect(clearNext).toHaveBeenCalledWith(12, null);
    }
    expect(update).not.toHaveBeenCalled();
  });

  it('persists explicit enabled=false on create and binds platform SQL scripts with empty instance scope', async () => {
    const execute = vi.fn(async (sql: string) => { if (sql.startsWith('INSERT INTO cron_jobs ')) return [{ insertId: 55 }, []]; throw new Error(`UNEXPECTED_SQL:${sql}`); });
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute } as any);
    vi.spyOn(actorContextService, 'loadActiveActor').mockResolvedValue(actor as any);
    vi.spyOn(scriptService, 'getScriptById').mockResolvedValue({ id: 7, name: 'platform', content: 'SELECT 1 AS ok', script_type: 'sql', target_db_type: 'mysql', description: null, created_at: '2026-12-12', updated_at: '2026-12-12' });
    const server = makeApp(() => ({ reload: vi.fn(async () => {}) }));

    const bad = await server.inject({ method: 'POST', url: '/api/cron/jobs', payload: { name: 'bad-enabled', task_description: 'SELECT 1', cron_expr: '0 0 * * *', enabled: 'false' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toEqual({ error: 'CRON_INVALID_ENABLED' });

    const created = await server.inject({ method: 'POST', url: '/api/cron/jobs', payload: { name: 'platform-disabled', task_description: 'SELECT 1 AS ok', cron_expr: '0 0 * * *', task_type: 'script', script_id: 7, target_instance_id: null, enabled: false } });
    expect(created.statusCode).toBe(201);
    expect(execute).toHaveBeenCalledTimes(1);
    const [, values] = execute.mock.calls[0] as unknown as [string, unknown[]];
    expect(JSON.parse(values[11] as string)).toEqual({ version: 1, targetInstanceId: null, instanceIds: [], serverIds: [], networkDeviceIds: [] });
    expect(values[14]).toBe(0);
  });

  it('serializes concurrent reloads so a stale blocked reload never leaks an old-schedule timer', async () => {
    const entered = createDeferred<void>(), blocked = createDeferred<void>();
    let updateCall = 0;
    const fastConfig = { id: 22, name: 'fast', cron_expr: '*/1 * * * * *', enabled: true, task_type: 'script', target_instance_id: null, timezone: 'UTC', resource_scope: { instanceIds: [] } };
    let currentConfigs = [fastConfig];
    const manager = makeManager({
      getEnabledJobs: vi.fn(async () => currentConfigs),
      updateNextRun: vi.fn(async () => { if (++updateCall === 1) { entered.resolve(); await blocked.promise; } return true; }),
    });
    const triggerSpy = vi.spyOn(manager, 'triggerJob').mockResolvedValue({} as any);
    const firstReload = manager.reload();
    await entered.promise;
    currentConfigs = [{ ...fastConfig, cron_expr: '0 0 1 1 *' }];
    const secondReload = manager.reload();
    blocked.resolve();
    await Promise.all([firstReload, secondReload]);
    expect(manager.getStatus().scheduledJobs).toBe(1);
    expect((manager as any).scheduledConfigs.get(22)?.cron_expr).toBe('0 0 1 1 *');
    await new Promise((r) => setTimeout(r, 1500));
    expect(triggerSpy).not.toHaveBeenCalled();
  });

  it('clears script binding on agent switch, rejects invalid toggle/cron/timezone, and isolates corrupted stored rows', async () => {
    const baseJob = {
      id: 20, name: 'platform-sql', task_description: 'SELECT 7 AS qualified_value', cron_expr: '*/2 * * * * *', enabled: true,
      task_type: 'script', handler_key: null, script_id: 7,
      script_binding: { version: 1, scriptId: 7, targetInstanceId: null, sha256: 'a'.repeat(64), content: 'SELECT 7 AS qualified_value', capability: 'read-only', authorizedBy: '7', boundAt: '2026-12-12T00:00:00Z' },
      principal_type: 'user', identity_status: 'bound', owner_user_id: 7, target_instance_id: null, timezone: 'UTC',
      resource_scope: { version: 1, targetInstanceId: null, instanceIds: [], serverIds: [], networkDeviceIds: [] },
    } as any;
    vi.spyOn(cronJobService, 'getJobById').mockResolvedValue(baseJob);
    vi.spyOn(actorContextService, 'loadActiveActor').mockResolvedValue(actor as any);
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute: vi.fn(async () => [[{ id: 3 }], []]) } as any);
    const update = vi.spyOn(cronJobService, 'updateJob').mockResolvedValue(true);
    const toggle = vi.spyOn(cronJobService, 'toggleJob').mockResolvedValue(true);
    const reload = vi.fn(async () => {});
    const server = makeApp(() => ({ reload }));

    const switched = await server.inject({ method: 'PUT', url: '/api/cron/jobs/20', payload: { task_type: 'agent', task_description: '每天生成一次平台任务状态摘要' } });
    expect(switched.statusCode).toBe(200);
    expect(update).toHaveBeenCalledWith(20, expect.objectContaining({
      task_type: 'agent', task_description: '每天生成一次平台任务状态摘要', script_id: null, script_binding: null,
      resource_scope: { version: 1, targetInstanceId: null, instanceIds: [3], serverIds: [], networkDeviceIds: [] },
    }));
    for (const badEnabled of ['false', 'true', 1, 0, null]) {
      const r = await server.inject({ method: 'POST', url: '/api/cron/jobs/20/toggle', payload: { enabled: badEnabled } });
      expect(r.statusCode).toBe(400);
      expect(r.json()).toEqual({ error: 'CRON_INVALID_ENABLED' });
    }
    expect(toggle).not.toHaveBeenCalled();

    update.mockClear(); reload.mockClear();
    for (const payload of [{ cron_expr: '' }, { cron_expr: '   ' }, { cron_expr: null }, { timezone: '' }, { timezone: '   ' }]) {
      const res = await server.inject({ method: 'PUT', url: '/api/cron/jobs/20', payload });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: '无效的 cron 表达式或时区' });
    }
    expect(update).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();

    vi.spyOn(console, 'error').mockImplementation(() => {});
    const mgr = makeManager({ getEnabledJobs: vi.fn(async () => [{ ...baseJob, id: 18 }, { ...baseJob, id: 19, cron_expr: '' }]), updateNextRun: vi.fn(async () => true) });
    await mgr.reload();
    expect(mgr.getStatus().scheduledJobs).toBe(1);
    expect((mgr as any).jobs.has(18)).toBe(true);
    expect((mgr as any).jobs.has(19)).toBe(false);
  });

  it('keeps unchanged healthy timers running while stopping invalidated jobs immediately during a blocked reload', async () => {
    const entered = createDeferred<void>(), blocked = createDeferred<void>();
    const job20Fast: any = { id: 20, name: 'a-job20', cron_expr: '*/1 * * * * *', enabled: true, task_type: 'script', target_instance_id: null, timezone: 'UTC', next_run_at: '2026-12-12T00:00:00Z', resource_scope: { instanceIds: [] } };
    const job21Middle: any = { id: 21, name: 'b-job21', cron_expr: '0 0 1 1 *', enabled: true, task_type: 'script', target_instance_id: null, timezone: 'UTC', next_run_at: null, resource_scope: { instanceIds: [] } };
    const job22Fast: any = { id: 22, name: 'c-job22', description: 'initial', cron_expr: '*/1 * * * * *', enabled: true, task_type: 'script', target_instance_id: null, timezone: 'UTC', next_run_at: '2026-12-12T00:00:00Z', resource_scope: { instanceIds: [] } };

    let blockJob21 = false;
    let currentConfigs: any[] = [job20Fast, job21Middle, job22Fast];
    const manager = makeManager({
      getEnabledJobs: vi.fn(async () => currentConfigs),
      updateNextRun: vi.fn(async (id: number) => { if (id === 21 && blockJob21) { blockJob21 = false; entered.resolve(); await blocked.promise; } return true; }),
    });
    const triggered: number[] = [];
    vi.spyOn(manager, 'triggerJob').mockImplementation(async (cfg: any) => { triggered.push(cfg.id); return {} as any; });

    await manager.reload();
    const job22InitialTimer = (manager as any).jobs.get(22);
    expect(job22InitialTimer).toBeTruthy();

    blockJob21 = true;
    currentConfigs = [job20Fast, { ...job21Middle, cron_expr: '0 5 1 1 *' }, { ...job22Fast, description: 'desc-changed' }];
    const reload1 = manager.reload({ invalidatedJobIds: [21] });
    await entered.promise;
    expect((manager as any).jobs.get(22)).toBe(job22InitialTimer);

    currentConfigs = [{ ...job20Fast, cron_expr: '0 0 1 1 *' }, { ...job21Middle, cron_expr: '0 5 1 1 *' }, { ...job22Fast, description: 'desc-changed' }];
    const reload2 = manager.reload({ invalidatedJobIds: [20] });
    expect((manager as any).jobs.has(20)).toBe(false);

    triggered.length = 0;
    await new Promise((r) => setTimeout(r, 1300));
    expect(triggered.filter((id) => id === 20)).toHaveLength(0);
    expect(triggered.filter((id) => id === 22).length).toBeGreaterThanOrEqual(1);

    blocked.resolve();
    await Promise.all([reload1, reload2]);
    expect(manager.getStatus().scheduledJobs).toBe(3);
    expect((manager as any).scheduledConfigs.get(20)?.cron_expr).toBe('0 0 1 1 *');
    expect((manager as any).jobs.get(22)).toBe(job22InitialTimer);
  });
});
