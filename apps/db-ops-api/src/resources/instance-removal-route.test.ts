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
if (start === -1 || end === -1 || end <= start) {
  throw new Error('Could not locate DELETE /api/database/instances/:id route in server.ts');
}
const compiledDeleteRoute = transpileModule(serverSource.slice(start, end), {}).outputText;

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  vi.restoreAllMocks();
});

async function createProductionRouteApp(
  instanceId: number,
  managedInventory: Pick<ManagedInventoryService, 'deleteInstance'>,
  deleteLocal: (id: number) => Promise<DeleteOutcome> = async () => ({ success: true, state: 'deleted' }),
) {
  const app = Fastify();
  apps.push(app);
  await registerHttpSecurity(app, { NODE_ENV: 'production', CORS_ORIGINS: 'https://slide.example.com' });
  const register = new Function(
    'fastify',
    'verifyToken',
    'requirePermission',
    'requireInstanceAccess',
    'instanceDatabaseService',
    'InstanceRemovalResponseSchema',
    'ErrorResponseSchema',
    'managedInventoryService',
    compiledDeleteRoute,
  );
  register(
    app,
    async (request: { user?: unknown }) => {
      request.user = { userId: 1, username: 'admin', permissions: ['instance:delete'], instanceScopes: { [instanceId]: 'admin' } };
    },
    requirePermission,
    requireInstanceAccess,
    { deleteInstance: deleteLocal },
    InstanceRemovalResponseSchema,
    ErrorResponseSchema,
    managedInventory,
  );
  await app.ready();
  return app;
}

describe('DELETE /api/database/instances/:id production security & contract (#1184)', () => {
  it('returns 503 ErrorResponse without leaking details or failing serialization on unexpected throws', async () => {
    const app = await createProductionRouteApp(12, {
      deleteInstance: vi.fn(async () => {
        const err = new Error('ECONNREFUSED user:top-secret-password@10.0.0.9:3306');
        err.stack = 'Error: top-secret-password\n    at internalDelete (/srv/secret.ts:42:1)';
        throw err;
      }),
    });

    const response = await app.inject({ method: 'DELETE', url: '/api/database/instances/12' });
    expect(response.statusCode).toBe(503);
    const body = response.json();
    expect(body).toEqual({ error: 'INSTANCE_REMOVAL_FAILED' });
    expect(Value.Check(ErrorResponseSchema, body)).toBe(true);
    expect(response.body).not.toContain('top-secret-password');
    expect(response.body).not.toContain('FST_ERR_FAILED_ERROR_SERIALIZATION');
    expect(response.body).not.toContain('/srv/secret.ts');
  });

  it.each([
    ['INSTANCE_CLEANUP_UNAVAILABLE', 'INSTANCE_CLEANUP_UNAVAILABLE'],
    ['INSTANCE_REMOVAL_INTENT_FAILED', 'INSTANCE_REMOVAL_INTENT_FAILED'],
    ['raw-internal-token-leak', 'INTERNAL_ERROR'],
  ] as const)('serializes 503 result %s as %s under production http-security', async (rawError, expectedError) => {
    const app = await createProductionRouteApp(12, {
      deleteInstance: vi.fn(async () => ({
        success: false,
        statusCode: 503,
        error: rawError,
        state: 'deleting' as const,
        reasons: ['internal-detail-should-not-leak'],
      })),
    });

    const response = await app.inject({ method: 'DELETE', url: '/api/database/instances/12' });
    expect(response.statusCode).toBe(503);
    const body = response.json();
    expect(body).toEqual({ error: expectedError });
    expect(Value.Check(ErrorResponseSchema, body)).toBe(true);
    expect(response.body).not.toContain('internal-detail-should-not-leak');
    expect(response.body).not.toContain('raw-internal-token-leak');
  });

  it('falls back to INSTANCE_REMOVAL_FAILED when a 503 DeleteOutcome omits error', async () => {
    const app = await createProductionRouteApp(12, {
      deleteInstance: vi.fn(async () => ({ success: false, statusCode: 503, state: 'deleting' as const })),
    });
    const response = await app.inject({ method: 'DELETE', url: '/api/database/instances/12' });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: 'INSTANCE_REMOVAL_FAILED' });
    expect(Value.Check(ErrorResponseSchema, response.json())).toBe(true);
  });

  it.each([
    ['available', 'HERTZBEAT_ALERT_RULE_BOUND'],
    ['deleting', 'HERTZBEAT_ALERT_RULE_BOUND'],
    ['available', 'HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE'],
    ['available', 'HERTZBEAT_REMOTE_DELETE_FAILED'],
  ] as const)('returns 409 with observed lifecycle_state=%s when pre-check rejects with %s', async (dbState, errorCode) => {
    const pool = {
      execute: vi.fn(async (sql: string) => {
        if (sql.includes('SELECT id, lifecycle_state')) {
          return [[{ id: 12, lifecycle_state: dbState, hertzbeat_monitor_id: 77 }], []];
        }
        if (errorCode === 'HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE' && sql.includes('FROM system_config')) {
          throw new Error('system_config unreadable');
        }
        return [[], []];
      }),
    } as unknown as Pool;
    const getMonitor = vi.fn(async () => ({ kind: 'upstream_unavailable' as const, reason: 'HTTP_503' }));
    const deleteMonitors = vi.fn();
    const env = errorCode === 'HERTZBEAT_ALERT_RULE_BOUND'
      ? { SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS: JSON.stringify([{ ruleId: 1, monitorId: 77, metricId: 'mysql.availability', verifiedFromMs: 1 }]) }
      : {};
    const inventory = new ManagedInventoryService(
      { resolve: async () => ({ mode: 'db', client: { getMonitor, deleteMonitors } } as never), inspectConfigState: async () => 'enabled' },
      () => pool,
      () => env,
    );
    const deleteLocal = vi.fn(async () => ({ success: true, state: 'deleted' as const }));
    const app = await createProductionRouteApp(12, inventory, deleteLocal);

    const response = await app.inject({ method: 'DELETE', url: '/api/database/instances/12' });
    expect(response.statusCode).toBe(409);
    const body = response.json();
    expect(body).toEqual({ error: errorCode, lifecycle_state: dbState, reasons: [errorCode] });
    expect(Value.Check(InstanceRemovalResponseSchema, body)).toBe(true);
    expect(deleteLocal).not.toHaveBeenCalled();
  });

  it('keeps 200 deleted and 409 pending cleanup response contracts intact', async () => {
    const pendingApp = await createProductionRouteApp(12, {
      deleteInstance: vi.fn(async () => ({
        success: false,
        statusCode: 409,
        error: 'INSTANCE_REMOVAL_PENDING',
        state: 'deleting' as const,
        reasons: ['CONNECTION_CLEANUP_PENDING'],
      })),
    });
    const pending = await pendingApp.inject({ method: 'DELETE', url: '/api/database/instances/12' });
    expect(pending.statusCode).toBe(409);
    expect(pending.json()).toEqual({ error: 'INSTANCE_REMOVAL_PENDING', lifecycle_state: 'deleting', reasons: ['CONNECTION_CLEANUP_PENDING'] });
    expect(Value.Check(InstanceRemovalResponseSchema, pending.json())).toBe(true);

    const okApp = await createProductionRouteApp(12, {
      deleteInstance: vi.fn(async () => ({ success: true, state: 'deleted' as const })),
    });
    const ok = await okApp.inject({ method: 'DELETE', url: '/api/database/instances/12' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ message: '删除成功', lifecycle_state: 'deleted' });
    expect(Value.Check(InstanceRemovalResponseSchema, ok.json())).toBe(true);
  });
});
