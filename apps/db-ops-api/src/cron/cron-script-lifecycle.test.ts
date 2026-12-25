import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import { registerChatRoutes } from '../chat-routes.js';
import { dbConnection } from '../db-connection.js';
import { registerHttpSecurity } from '../security/http-security.js';
import { registerCronRoutes } from './cron-routes.js';
import { cronJobService } from './cron-job-service.js';
import { scriptService } from './script-service.js';
import { actorContextService } from '../auth/actor-context.js';

const apps: FastifyInstance[] = [];
const adminActor = { userId: 7, username: 'socket-admin', roles: ['admin'], permissions: ['*'], sessionVersion: 1, instanceScopes: {}, requestId: 'socket-test' };

async function makeSocketApp(getActor: () => any, getManager: () => any = () => undefined) {
  const app = Fastify();
  apps.push(app);
  const authorizeChat = vi.fn(), handleChatSend = vi.fn();
  const verifyAuth = async (req: any) => { req.user = getActor(); };
  app.addHook('onSend', async (_req, _rep, payload) => payload);
  await registerHttpSecurity(app);
  await registerChatRoutes(app, { verifyToken: verifyAuth, service: {} as any, authorizeChat, handleChatSend });
  registerCronRoutes(app, verifyAuth, getManager);
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  return { app, address, authorizeChat, handleChatSend };
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
  vi.restoreAllMocks();
});

it('MAX-684 returns exact job lists over a socket with instance scopes and owner fields', async () => {
  const rows = [
    { id: 41, name: 'owned', owner_user_id: 7, target_instance_id: 11, enabled: 1 },
    { id: 42, name: 'other owner', owner_user_id: 8, target_instance_id: 12, enabled: 0 },
    { id: 43, name: 'platform', owner_user_id: 7, target_instance_id: null, enabled: 0 },
  ];
  const execute = vi.fn(async (sql: string, params: number[]) => {
    expect(sql).toContain('FROM cron_jobs');
    expect(sql).toContain('ORDER BY name');
    if (sql.includes('WHERE 1 = 0')) return [[], []];
    if (sql.includes('WHERE target_instance_id IN')) return [rows.filter((r) => params.includes(r.target_instance_id!)), []];
    return [rows, []];
  });
  vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute } as any);
  let currentActor: any = { userId: 7, roles: ['admin'], permissions: ['*'] };
  const { address, authorizeChat, handleChatSend } = await makeSocketApp(() => currentActor);

  const cases = [
    { actor: currentActor, ids: [41, 42, 43], params: [] },
    { actor: { userId: 7, roles: [], permissions: ['cron:view'], instanceScopes: { 12: 'read-only' } }, ids: [42], params: [12] },
    { actor: { userId: 7, roles: [], permissions: ['cron:view'], instanceScopes: {} }, ids: [], params: [] },
    { actor: { userId: 7, roles: ['admin'], permissions: ['*'], resourceBoundary: { instanceIds: [11] } }, ids: [41], params: [11] },
  ];
  for (const sc of cases) {
    currentActor = sc.actor;
    const res = await fetch(`${address}/api/cron/jobs`);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(Buffer.byteLength(body)).toBeGreaterThan(0);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(JSON.parse(body)).toEqual(rows.filter((r) => sc.ids.includes(r.id)).map((r) => ({ ...r, enabled: Boolean(r.enabled) })));
    expect(execute.mock.calls.at(-1)?.[1]).toEqual(sc.params);
  }
  expect(execute).toHaveBeenCalledTimes(cases.length);
  expect(authorizeChat).not.toHaveBeenCalled();
  expect(handleChatSend).not.toHaveBeenCalled();
});

it('MAX-684 returns created script and job JSON over a socket with production async hooks', async () => {
  const loadActor = vi.spyOn(actorContextService, 'loadActiveActor').mockResolvedValue(adminActor);
  const execute = vi.fn(async (sql: string) => {
    if (sql.startsWith('INSERT INTO cron_scripts')) return [{ insertId: 37 }, []];
    if (sql === "SELECT id FROM database_instances WHERE lifecycle_state = 'available'") return [[], []];
    if (sql.startsWith('INSERT INTO cron_jobs ')) return [{ insertId: 41 }, []];
    throw new Error(`UNEXPECTED_SQL:${sql}`);
  });
  vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute } as any);
  const reload = vi.fn(async () => {});
  const { address, authorizeChat, handleChatSend } = await makeSocketApp(() => adminActor, () => ({ reload }));

  const scriptRes = await fetch(`${address}/api/cron/scripts`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'socket regression', content: 'SELECT 7 AS qualified_value', target_db_type: 'mysql' }),
  });
  expect(scriptRes.status).toBe(201);
  expect(scriptRes.headers.get('content-type')).toContain('application/json');
  expect(JSON.parse(await scriptRes.text())).toEqual({ id: 37, message: '创建成功' });
  expect(execute).toHaveBeenCalledWith(
    'INSERT INTO cron_scripts (name, description, script_type, content, target_db_type) VALUES (?, ?, ?, ?, ?)',
    ['socket regression', null, 'sql', 'SELECT 7 AS qualified_value', 'mysql'],
  );

  const jobRes = await fetch(`${address}/api/cron/jobs`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'socket job regression', task_description: 'isolated qualification', cron_expr: '0 0 1 1 *', target_instance_id: null }),
  });
  expect(jobRes.status).toBe(201);
  expect(jobRes.headers.get('content-type')).toContain('application/json');
  expect(JSON.parse(await jobRes.text())).toEqual({ id: 41, message: '创建成功' });
  expect(loadActor).toHaveBeenCalledExactlyOnceWith(7);
  const [sql, values] = execute.mock.calls[2] as unknown as [string, unknown[]];
  expect(sql.replace(/\s+/g, ' ')).toBe("INSERT INTO cron_jobs (name, task_description, cron_expr, task_type, script_id, script_binding, target_instance_id, timezone, description, timeout_seconds, owner_user_id, principal_type, resource_scope, identity_status, identity_audit, enabled) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'user', ?, ?, ?, ?)");
  expect(values.slice(0, 11)).toEqual(['socket job regression', 'isolated qualification', '0 0 1 1 *', 'agent', null, null, null, 'Asia/Shanghai', null, 300, 7]);
  expect(JSON.parse(values[11] as string)).toEqual({ version: 1, targetInstanceId: null, instanceIds: [], serverIds: [], networkDeviceIds: [] });
  expect(values[12]).toBe('bound');
  expect(JSON.parse(values[13] as string)).toEqual({ bound_by: 7, owner_user_id: 7, bound_at: expect.any(String), source: 'authenticated-route' });
  expect(values[14]).toBe(1);
  expect(reload).toHaveBeenCalledExactlyOnceWith();
  expect(authorizeChat).not.toHaveBeenCalled();
  expect(handleChatSend).not.toHaveBeenCalled();
});

it.each(['list', 'create-job', 'create-script'] as const)('MAX-684 MF-C1 socket %s storage failure returns exact JSON without replay', async (operation) => {
  const loadActor = vi.spyOn(actorContextService, 'loadActiveActor').mockResolvedValue(adminActor);
  vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute: vi.fn(async () => [[], []]) } as any);
  const list = vi.spyOn(cronJobService, 'getJobs').mockRejectedValue(new Error('CRON_STORAGE_UNAVAILABLE'));
  const createJob = vi.spyOn(cronJobService, 'createJob').mockRejectedValue(new Error('CRON_STORAGE_UNAVAILABLE'));
  const createScript = vi.spyOn(scriptService, 'createScript').mockRejectedValue(new Error('CRON_STORAGE_UNAVAILABLE'));
  const reload = vi.fn(), triggerJob = vi.fn();
  const script = { name: 'storage-error-script', content: 'SELECT 7', target_db_type: 'mysql' };
  const job = { name: 'storage-error-job', task_description: 'isolated qualification', cron_expr: '0 0 1 1 *', target_instance_id: null };
  const { address, authorizeChat, handleChatSend } = await makeSocketApp(() => adminActor, () => ({ reload, triggerJob }));

  const res = await fetch(address + (operation === 'create-script' ? '/api/cron/scripts' : '/api/cron/jobs'), {
    method: operation === 'list' ? 'GET' : 'POST',
    ...(operation === 'list' ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(operation === 'create-job' ? job : script) }),
  });
  expect(res.status).toBe(503);
  expect(list).toHaveBeenCalledTimes(operation === 'list' ? 1 : 0);
  expect(createJob).toHaveBeenCalledTimes(operation === 'create-job' ? 1 : 0);
  expect(createScript).toHaveBeenCalledTimes(operation === 'create-script' ? 1 : 0);
  if (operation === 'list') expect(list).toHaveBeenCalledWith(null);
  if (operation === 'create-script') expect(createScript).toHaveBeenCalledWith({ ...script, description: undefined, script_type: 'sql' });
  if (operation === 'create-job') {
    expect(loadActor).toHaveBeenCalledExactlyOnceWith(7);
    expect(createJob).toHaveBeenCalledWith(expect.objectContaining({ ...job, owner_user_id: 7, resource_scope: { version: 1, targetInstanceId: null, instanceIds: [], serverIds: [], networkDeviceIds: [] } }));
  }
  expect([reload.mock.calls.length, triggerJob.mock.calls.length, authorizeChat.mock.calls.length, handleChatSend.mock.calls.length]).toEqual([0, 0, 0, 0]);
  expect(res.headers.get('content-type')).toContain('application/json');
  expect(JSON.parse(await res.text())).toEqual({ error: 'INTERNAL_ERROR' });
});

it('rejects retired database types on POST/PUT /api/cron/scripts while allowing legacy edits without target_db_type (#1165)', async () => {
  const app = Fastify();
  apps.push(app);
  const createScript = vi.spyOn(scriptService, 'createScript');
  const getScript = vi.spyOn(scriptService, 'getScriptById').mockResolvedValue({ id: 99, name: 'legacy-script', description: '', script_type: 'sql', content: 'SELECT 1', target_db_type: 'redis' as any } as any);
  const updateScript = vi.spyOn(scriptService, 'updateScript').mockResolvedValue(true);
  registerCronRoutes(app, async (req: any) => { req.user = { userId: 7, roles: ['admin'], permissions: ['*'] }; }, () => undefined);

  for (const retiredType of ['mongodb', 'redis', 'elasticsearch']) {
    const res = await app.inject({ method: 'POST', url: '/api/cron/scripts', payload: { name: `retired-${retiredType}`, content: 'SELECT 1', target_db_type: retiredType } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('mysql, postgresql, oracle, dameng');
  }
  expect(createScript).not.toHaveBeenCalled();

  for (const retiredType of ['mongodb', 'redis', 'elasticsearch', '']) {
    const res = await app.inject({ method: 'PUT', url: '/api/cron/scripts/99', payload: { name: 'rewrite', target_db_type: retiredType } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('mysql, postgresql, oracle, dameng');
  }
  expect(updateScript).not.toHaveBeenCalled();

  expect((await app.inject({ method: 'PUT', url: '/api/cron/scripts/99', payload: { name: 'legacy-script-renamed', content: 'SELECT 2' } })).statusCode).toBe(200);
  expect(getScript).toHaveBeenCalledWith(99);
  expect(updateScript).toHaveBeenCalledTimes(1);
});
