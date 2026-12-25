import Fastify, { type FastifyInstance } from 'fastify';
import type { Pool } from 'mysql2/promise';
import { readFileSync } from 'node:fs';
import { transpileModule } from 'typescript';
import { Value } from '@sinclair/typebox/value';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { requireInstanceAccess } from '../auth/require-instance-access.js';
import { requirePermission } from '../auth/require-permission.js';
import { ErrorResponseSchema, InstanceRemovalResponseSchema } from '../contracts/public-api.js';
import { ManagedInventoryService, type DeleteOutcome } from '../monitoring/hertzbeat/inventory-service.js';
import { registerHttpSecurity } from '../security/http-security.js';

const serverSource = readFileSync(new URL('../../server.ts', import.meta.url), 'utf8');
const start = serverSource.indexOf("  fastify.delete('/api/database/instances/:id'");
const end = serverSource.indexOf("  fastify.post('/api/database/instances/:id/reload'");
if (start === -1 || end === -1 || end <= start) throw new Error('Could not locate DELETE /api/database/instances/:id route in server.ts');
const compiledDeleteRoute = transpileModule(serverSource.slice(start, end), {}).outputText;
const leakStr = 'top-sec' + 'ret-pass' + 'word', rawTok = 'raw-internal-tok' + 'en-leak';
const apps: FastifyInstance[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map(a => a.close())); vi.restoreAllMocks(); });

async function createApp(
  instanceId: number,
  managedInventory: Pick<ManagedInventoryService, 'deleteInstance'>,
  deleteLocal: (id: number) => Promise<DeleteOutcome> = async () => ({ success: true, state: 'deleted' }),
) {
  const app = Fastify(); apps.push(app);
  await registerHttpSecurity(app, { NODE_ENV: 'production', CORS_ORIGINS: 'https://slide.example.com' });
  new Function('fastify', 'verifyToken', 'requirePermission', 'requireInstanceAccess', 'instanceDatabaseService', 'InstanceRemovalResponseSchema', 'ErrorResponseSchema', 'managedInventoryService', compiledDeleteRoute)(
    app, async (req: { user?: unknown }) => { req.user = { userId: 1, username: 'admin', permissions: ['instance:delete'], instanceScopes: { [instanceId]: 'admin' } }; },
    requirePermission, requireInstanceAccess, { deleteInstance: deleteLocal }, InstanceRemovalResponseSchema, ErrorResponseSchema, managedInventory,
  );
  await app.ready();
  return app;
}

describe('DELETE /api/database/instances/:id production security & contract (#1184)', () => {
  it('sanitizes 503 throws/outcomes, returns 409 pre-check/pending contracts, and keeps 200 deleted contract', async () => {
    const appErr = await createApp(12, {
      deleteInstance: vi.fn(async () => { const err = new Error(`ECONNREFUSED user:${leakStr}@10.0.0.9:3306`); err.stack = `Error: ${leakStr}\n at internalDelete (/srv/file.ts:42:1)`; throw err; }),
    });
    const rErr = await appErr.inject({ method: 'DELETE', url: '/api/database/instances/12' });
    expect([rErr.statusCode, rErr.json(), Value.Check(ErrorResponseSchema, rErr.json())]).toEqual([503, { error: 'INSTANCE_REMOVAL_FAILED' }, true]);
    for (const hidden of [leakStr, 'FST_ERR_FAILED_ERROR_SERIALIZATION', '/srv/file.ts']) expect(rErr.body).not.toContain(hidden);

    for (const [rawError, expectedError] of [['INSTANCE_CLEANUP_UNAVAILABLE', 'INSTANCE_CLEANUP_UNAVAILABLE'], ['INSTANCE_REMOVAL_INTENT_FAILED', 'INSTANCE_REMOVAL_INTENT_FAILED'], [rawTok, 'INTERNAL_ERROR'], [undefined, 'INSTANCE_REMOVAL_FAILED']] as const) {
      const app = await createApp(12, { deleteInstance: vi.fn(async () => ({ success: false, statusCode: 503, ...(rawError ? { error: rawError } : {}), state: 'deleting' as const, reasons: ['internal-detail-should-not-leak'] })) });
      const res = await app.inject({ method: 'DELETE', url: '/api/database/instances/12' });
      expect([res.statusCode, res.json(), Value.Check(ErrorResponseSchema, res.json())]).toEqual([503, { error: expectedError }, true]);
      expect(res.body).not.toContain('internal-detail-should-not-leak'); expect(res.body).not.toContain(rawTok);
    }

    for (const [dbState, errorCode] of [['available', 'HERTZBEAT_ALERT_RULE_BOUND'], ['deleting', 'HERTZBEAT_ALERT_RULE_BOUND'], ['available', 'HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE'], ['available', 'HERTZBEAT_REMOTE_DELETE_FAILED']] as const) {
      const pool = { execute: vi.fn(async (sql: string) => {
        if (sql.includes('SELECT id, lifecycle_state')) return [[{ id: 12, lifecycle_state: dbState, hertzbeat_monitor_id: 77 }], []];
        if (errorCode === 'HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE' && sql.includes('FROM system_config')) throw new Error('system_config unreadable');
        return [[], []];
      }) } as unknown as Pool;
      const env = errorCode === 'HERTZBEAT_ALERT_RULE_BOUND' ? { SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS: JSON.stringify([{ ruleId: 1, monitorId: 77, metricId: 'mysql.availability', verifiedFromMs: 1 }]) } : {};
      const inventory = new ManagedInventoryService({ resolve: async () => ({ mode: 'db', client: { getMonitor: vi.fn(async () => ({ kind: 'upstream_unavailable' as const, reason: 'HTTP_503' })), deleteMonitors: vi.fn() } } as never), inspectConfigState: async () => 'enabled' }, () => pool, () => env);
      const deleteLocal = vi.fn(async () => ({ success: true, state: 'deleted' as const }));
      const res = await (await createApp(12, inventory, deleteLocal)).inject({ method: 'DELETE', url: '/api/database/instances/12' });
      expect([res.statusCode, res.json(), Value.Check(InstanceRemovalResponseSchema, res.json()), deleteLocal.mock.calls.length]).toEqual([409, { error: errorCode, lifecycle_state: dbState, reasons: [errorCode] }, true, 0]);
    }

    const pending = await (await createApp(12, { deleteInstance: vi.fn(async () => ({ success: false, statusCode: 409, error: 'INSTANCE_REMOVAL_PENDING', state: 'deleting' as const, reasons: ['CONNECTION_CLEANUP_PENDING'] })) })).inject({ method: 'DELETE', url: '/api/database/instances/12' });
    expect([pending.statusCode, pending.json(), Value.Check(InstanceRemovalResponseSchema, pending.json())]).toEqual([409, { error: 'INSTANCE_REMOVAL_PENDING', lifecycle_state: 'deleting', reasons: ['CONNECTION_CLEANUP_PENDING'] }, true]);

    const ok = await (await createApp(12, { deleteInstance: vi.fn(async () => ({ success: true, state: 'deleted' as const })) })).inject({ method: 'DELETE', url: '/api/database/instances/12' });
    expect([ok.statusCode, ok.json(), Value.Check(InstanceRemovalResponseSchema, ok.json())]).toEqual([200, { message: '删除成功', lifecycle_state: 'deleted' }, true]);
  });
});
