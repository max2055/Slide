import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { actorContextService, type ActorContext } from '../auth/actor-context.js';
import { AuditLogManager, MemoryAuditLogStore } from '../audit/audit-log.js';
import { registerSystemAuditRoutes } from '../audit/system-audit-routes.js';
import { dbConnection } from '../db-connection.js';
import { cronJobService } from './cron-job-service.js';
import { registerCronRoutes } from './cron-routes.js';
import type { CronManager } from './cron-manager.js';

const owner: ActorContext = {
  userId: 7, username: 'operator', roles: ['operator'], permissions: ['cron:view', 'cron:manage'],
  instanceScopes: { 42: 'read-write' }, sessionVersion: 1, requestId: 'cron-job-update',
};
const duplicateName = '另一项任务';
const url = '/api/cron/jobs/1';

async function withFixture<T>(
  fn: (f: { app: ReturnType<typeof Fastify>; reload: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> }) => Promise<T>,
  requester = owner, currentOwner = owner,
) {
  const job: Record<string, unknown> = {
    id: 1, name: '原任务名称', cron_expr: '0 0 * * *', enabled: 1, task_type: 'agent', target_instance_id: 42,
    owner_user_id: owner.userId, principal_type: 'user', identity_status: 'bound',
    resource_scope: { version: 1, targetInstanceId: 42, instanceIds: [42], serverIds: [], networkDeviceIds: [] },
  };
  const update = vi.fn((fields: Record<string, unknown>) => {
    if (fields.name === duplicateName) throw Object.assign(new Error("Duplicate entry '另一项任务' for key 'cron_jobs.uk_name'"), { code: 'ER_DUP_ENTRY' });
    for (const k of ['resource_scope', 'identity_audit']) if (typeof fields[k] === 'string') fields[k] = JSON.parse(fields[k]);
    Object.assign(job, fields);
    return [{ affectedRows: 1 }, []];
  });
  const execute = vi.fn(async (sql: string, values: unknown[]) => {
    if (sql.startsWith('SELECT') && sql.includes('FROM cron_jobs')) { expect(values).toEqual([job.id]); return [[{ ...job }], []]; }
    const assignments = /^UPDATE cron_jobs SET (.+) WHERE id = \?$/.exec(sql)?.[1];
    if (!assignments) throw new Error(`Unexpected SQL: ${sql}`);
    expect(values.at(-1)).toBe(job.id);
    return update(Object.fromEntries(assignments.split(', ').map((a, i) => [a.slice(0, -4), values[i]])));
  });
  vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute } as any);
  vi.spyOn(actorContextService, 'loadActiveActor').mockResolvedValue(currentOwner);
  const reload = vi.fn(async () => {});
  const app = Fastify();
  app.addHook('onSend', async (_req, _reply, payload) => { if (payload !== undefined) await new Promise<void>(r => setImmediate(r)); return payload; });
  registerCronRoutes(app, async req => { (req as any).user = requester; }, () => ({ reload }) as unknown as CronManager);
  try { return await fn({ app, reload, update }); } finally { await app.close(); }
}

afterEach(() => vi.restoreAllMocks());

describe('T04 cron job update persistence', () => {
  it('reads back the edited name and schedule from the normal GET and preserves omitted fields', () => withFixture(async ({ app, reload, update }) => {
    const cron_expr = '5 12 * * *';
    for (const [payload, expected] of [
      [{ name: '更新后的任务名称', cron_expr }, { name: '更新后的任务名称', cron_expr, enabled: true }],
      [{ name: '仅更新名称' }, { name: '仅更新名称', cron_expr, enabled: true }],
      [{ enabled: false }, { name: '仅更新名称', cron_expr, enabled: false }],
    ] as const) {
      const res = await app.inject({ method: 'PUT', url, payload });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ message: '更新成功' });
      expect((await app.inject({ url })).json()).toMatchObject(expected);
    }
    expect(update).toHaveBeenCalledTimes(3);
    expect(reload).toHaveBeenCalledTimes(3);
  }));

  it.each([null, 7, '', ' \t', '中'.repeat(101)])('rejects an invalid name without persisting other edits (%j)', name => withFixture(async ({ app, reload, update }) => {
    const res = await app.inject({ method: 'PUT', url, payload: { name, cron_expr: '5 12 * * *' } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'CRON_INVALID_JOB_NAME' });
    expect(update).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  }));

  it('reports a sanitized name conflict and leaves the schedule unchanged', () => withFixture(async ({ app, reload, update }) => {
    const res = await app.inject({ method: 'PUT', url, payload: { name: duplicateName, cron_expr: '5 12 * * *' } });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: 'CRON_JOB_NAME_CONFLICT' });
    expect((await app.inject({ url })).json()).toMatchObject({ name: '原任务名称', cron_expr: '0 0 * * *' });
    expect(update).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
  }));

  it.each([
    { reason: 'route permission', requester: { ...owner, permissions: ['cron:view'] }, currentOwner: owner, status: 403 },
    { reason: 'target access', requester: { ...owner, instanceScopes: { 42: 'read-only' as const } }, currentOwner: owner, status: 404 },
    { reason: 'revoked owner permission', requester: owner, currentOwner: { ...owner, permissions: ['cron:view'] }, status: 403 },
  ])('denies renaming on $reason', ({ requester, currentOwner, status }) => withFixture(async ({ app, reload, update }) => {
    expect((await app.inject({ method: 'PUT', url, payload: { name: '未授权更名' } })).statusCode).toBe(status);
    expect(update).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  }, requester, currentOwner));

  it.each([
    { method: 'POST' as const, suffix: '/toggle', action: 'POST /api/cron/jobs/:id/toggle', message: '已停用' },
    { method: 'DELETE' as const, suffix: '', action: 'DELETE /api/cron/jobs/:id', message: '删除成功' },
  ])('returns the $method receipt with its successful audit', ({ method, suffix, action, message }) => withFixture(async ({ app, reload }) => {
    const store = new MemoryAuditLogStore();
    await registerSystemAuditRoutes(app, async () => {}, new AuditLogManager(store));
    const toggle = vi.spyOn(cronJobService, 'toggleJob').mockResolvedValue(true);
    const remove = vi.spyOn(cronJobService, 'deleteJob').mockResolvedValue(true);
    const receipt = await app.inject({ method, url: url + suffix, payload: method === 'POST' ? { enabled: false } : undefined });
    expect(receipt.statusCode).toBe(200);
    expect(receipt.json()).toEqual({ message });
    expect(toggle).toHaveBeenCalledTimes(method === 'POST' ? 1 : 0);
    expect(remove).toHaveBeenCalledTimes(method === 'DELETE' ? 1 : 0);
    expect(reload).toHaveBeenCalledTimes(1);
    expect((await store.query({ resourceType: 'cron', resourceId: '1' })).entries).toEqual([
      expect.objectContaining({ userId: String(owner.userId), action, result: 'success', details: expect.objectContaining({ statusCode: 200 }) }),
    ]);
  }));
});
