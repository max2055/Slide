import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { registerCronRoutes } from './cron-routes.js';
import { scriptService } from './script-service.js';
import { sqlExecutor } from '../sql-executor.js';

afterEach(() => vi.restoreAllMocks());

async function request(
  url: string,
  payload: unknown,
  user: any = { userId: 7, username: 'tester', permissions: ['cron:manage'], instanceScopes: { 9: 'read-only' } },
) {
  const app = Fastify();
  registerCronRoutes(app, async req => { (req as any).user = user; }, () => undefined);
  try { return await app.inject({ method: 'POST', url, payload: payload as any }); }
  finally { await app.close(); }
}

describe('Cron direct target-instance SQL test retirement', () => {
  it('retires unsaved draft test with 409 DATABASE_INVESTIGATION_ONLY without executing SQL or creating a script', async () => {
    const create = vi.spyOn(scriptService, 'createScript');
    const get = vi.spyOn(scriptService, 'getScriptById');
    const execute = vi.spyOn(sqlExecutor, 'executeSql');
    const result = await request('/api/cron/scripts/test', { instance_id: 9, content: 'SELECT 1', database: 'inspection' });
    expect(result.statusCode).toBe(409);
    expect(result.headers['cache-control']).toBe('private, no-store');
    expect(result.json()).toEqual({ error: 'DATABASE_INVESTIGATION_ONLY' });
    expect(execute).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });

  it('retires saved script target-instance test with 409 DATABASE_INVESTIGATION_ONLY after 404 check', async () => {
    const execute = vi.spyOn(sqlExecutor, 'executeSql');
    vi.spyOn(scriptService, 'getScriptById').mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 5, content: 'SELECT 1' } as any);
    expect((await request('/api/cron/scripts/5/test', { instance_id: 9 })).statusCode).toBe(404);
    const retired = await request('/api/cron/scripts/5/test', { instance_id: 9 });
    expect(retired.statusCode).toBe(409);
    expect(retired.json()).toEqual({ error: 'DATABASE_INVESTIGATION_ONLY' });
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([null, {}, { instance_id: '9', content: 'SELECT 1' }, { instance_id: 0, content: 'SELECT 1' }, { instance_id: 9.5, content: 'SELECT 1' }, { instance_id: 9, content: ' ' }, { instance_id: 9, content: {} }, { instance_id: 9, content: 'SELECT 1', database: {} }])('rejects invalid input %j before retirement check', async payload => {
    const execute = vi.spyOn(sqlExecutor, 'executeSql');
    expect((await request('/api/cron/scripts/test', payload)).statusCode).toBe(400);
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, 401],
    [{ userId: 7, permissions: ['cron:view'], instanceScopes: { 9: 'read-only' } }, 403],
    [{ userId: 7, permissions: ['cron:manage'], instanceScopes: { 10: 'read-write' } }, 403],
  ])('denies missing or revoked authority before retirement check', async (user, status) => {
    const execute = vi.spyOn(sqlExecutor, 'executeSql');
    const result = await request('/api/cron/scripts/test', { instance_id: 9, content: 'SELECT 1' }, user ?? null);
    expect(result.statusCode).toBe(status);
    expect(execute).not.toHaveBeenCalled();
  });
});
