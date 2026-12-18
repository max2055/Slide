import { Value } from '@sinclair/typebox/value';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Pool } from 'mysql2/promise';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../../auth/actor-context.js';
import { ErrorResponseSchema } from '../../contracts/public-api.js';
import { registerHttpSecurity } from '../../security/http-security.js';
import { registerHertzBeatInventoryRoutes } from './inventory-routes.js';
import { InventoryActionError, ManagedInventoryService } from './inventory-service.js';

const adminActor: ActorContext = {
  userId: 1,
  username: 'admin',
  roles: ['admin'],
  permissions: ['admin:*'],
  instanceScopes: {},
  sessionVersion: 1,
  requestId: 'req-1',
};

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  vi.restoreAllMocks();
});

async function buildApp(
  actor: ActorContext | undefined,
  service: Pick<
    ManagedInventoryService,
    'listUnclaimed' | 'getUnclaimedCounts' | 'adoptMonitor' | 'deleteUnclaimedMonitor' | 'syncResource' | 'rebuildResource'
  >,
) {
  const app = Fastify();
  apps.push(app);
  await registerHttpSecurity(app, { NODE_ENV: 'production', CORS_ORIGINS: 'https://slide.example.com' });
  registerHertzBeatInventoryRoutes(
    app,
    async (req) => {
      if (actor) (req as unknown as { user?: ActorContext }).user = actor;
    },
    service,
  );
  await app.ready();
  return app;
}

function stubService(
  overrides: Partial<Pick<
    ManagedInventoryService,
    'listUnclaimed' | 'getUnclaimedCounts' | 'adoptMonitor' | 'deleteUnclaimedMonitor' | 'syncResource' | 'rebuildResource'
  >> = {},
) {
  return {
    listUnclaimed: vi.fn(async () => []),
    getUnclaimedCounts: vi.fn(async () => ({})),
    adoptMonitor: vi.fn(async () => ({ resourceKind: 'instance' as const, resourceId: 1, monitorId: 1, app: 'mysql' as const })),
    deleteUnclaimedMonitor: vi.fn(async () => ({ deleted: true as const, monitorId: 1, app: 'mysql' as const, resourceKind: 'instance' as const })),
    syncResource: vi.fn(async () => ({ synced: true, syncStatus: 'synced' as const })),
    rebuildResource: vi.fn(async () => ({ synced: true, syncStatus: 'synced' as const })),
    ...overrides,
  };
}

describe('registerHertzBeatInventoryRoutes (#1194)', () => {
  it('enforces auth, no-store, query validation, and non-zero failure contracts on GET /unclaimed/counts', async () => {
    const noActorApp = await buildApp(undefined, stubService());
    const unauth = await noActorApp.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/unclaimed/counts' });
    expect(unauth.statusCode).toBe(401);
    expect(unauth.headers['cache-control']).toBe('private, no-store');

    const serviceApp = await buildApp({ ...adminActor, principalKind: 'service' }, stubService());
    expect((await serviceApp.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/unclaimed/counts' })).statusCode).toBe(403);

    const boundedApp = await buildApp({ ...adminActor, resourceBoundary: { instanceIds: [1], serverIds: [], networkDeviceIds: [] } }, stubService());
    expect((await boundedApp.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/unclaimed/counts' })).statusCode).toBe(403);

    const viewerApp = await buildApp({
      ...adminActor,
      username: 'viewer',
      roles: ['viewer'],
      permissions: ['instance:view'],
    }, stubService());
    expect((await viewerApp.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/unclaimed/counts' })).statusCode).toBe(403);

    const getUnclaimedCounts = vi.fn(async () => ({ instance: { total: 2, paused: 1 } }));
    const okApp = await buildApp({
      ...adminActor,
      username: 'dba',
      roles: ['operator'],
      permissions: ['instance:manage'],
    }, stubService({ getUnclaimedCounts }));

    const badQuery = await okApp.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/unclaimed/counts?extra=1' });
    expect(badQuery.statusCode).toBe(400);
    expect(badQuery.json()).toEqual({ error: 'HERTZBEAT_QUERY_INVALID' });
    expect(getUnclaimedCounts).not.toHaveBeenCalled();

    const ok = await okApp.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/unclaimed/counts' });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['cache-control']).toBe('private, no-store');
    expect(ok.json()).toEqual({ instance: { total: 2, paused: 1 } });

    getUnclaimedCounts.mockRejectedValueOnce(new InventoryActionError(503, 'HERTZBEAT_UPSTREAM_UNAVAILABLE'));
    const unavail = await okApp.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/unclaimed/counts' });
    expect(unavail.statusCode).toBe(503);
    expect(unavail.json()).toEqual({ error: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' });
    expect(Value.Check(ErrorResponseSchema, unavail.json())).toBe(true);
  });

  it('validates monitorId and returns 200/403/404/409 contracts on DELETE /unclaimed/:monitorId', async () => {
    const deleteUnclaimedMonitor = vi.fn(async () => ({
      deleted: true as const,
      monitorId: 42,
      app: 'mysql' as const,
      resourceKind: 'instance' as const,
    }));
    const app = await buildApp(adminActor, stubService({ deleteUnclaimedMonitor }));

    for (const bad of ['abc', '0', '-5', '01', '9007199254740993']) {
      const res = await app.inject({ method: 'DELETE', url: `/api/monitoring/hertzbeat/unclaimed/${bad}` });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: 'MONITOR_ID_INVALID' });
    }
    expect(deleteUnclaimedMonitor).not.toHaveBeenCalled();

    const ok = await app.inject({ method: 'DELETE', url: '/api/monitoring/hertzbeat/unclaimed/42' });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['cache-control']).toBe('private, no-store');
    expect(ok.json()).toEqual({ deleted: true, monitorId: 42, app: 'mysql', resourceKind: 'instance' });

    deleteUnclaimedMonitor.mockRejectedValueOnce(new InventoryActionError(409, 'HERTZBEAT_ALERT_RULE_BOUND'));
    const conflict = await app.inject({ method: 'DELETE', url: '/api/monitoring/hertzbeat/unclaimed/42' });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toEqual({ error: 'HERTZBEAT_ALERT_RULE_BOUND' });
    expect(Value.Check(ErrorResponseSchema, conflict.json())).toBe(true);
  });

  it('serializes 502/503 responses under registerHttpSecurity + NODE_ENV=production without leaks or FST_ERR_FAILED_ERROR_SERIALIZATION', async () => {
    const deleteUnclaimedMonitor = vi.fn();
    const app = await buildApp(adminActor, stubService({ deleteUnclaimedMonitor }));

    const cases: Array<{ err: unknown; status: number; expected: string }> = [
      {
        err: new InventoryActionError(503, 'HERTZBEAT_UPSTREAM_UNAVAILABLE', { token: 'raw-secret-token', detail: 'internal-host' }),
        status: 503,
        expected: 'HERTZBEAT_UPSTREAM_UNAVAILABLE',
      },
      {
        err: new InventoryActionError(503, 'HERTZBEAT_CONFIG_UNAVAILABLE'),
        status: 503,
        expected: 'HERTZBEAT_CONFIG_UNAVAILABLE',
      },
      {
        err: new InventoryActionError(503, 'UNLISTED_INTERNAL_CODE', { detail: 'raw-secret-token' }),
        status: 503,
        expected: 'INTERNAL_ERROR',
      },
      {
        err: new InventoryActionError(503, ''),
        status: 503,
        expected: 'HERTZBEAT_INVENTORY_UNAVAILABLE',
      },
      {
        err: new InventoryActionError(502, 'HERTZBEAT_AUTH_FAILED', { token: 'raw-secret-token' }),
        status: 502,
        expected: 'HERTZBEAT_AUTH_FAILED',
      },
      {
        err: new Error('ECONNREFUSED user:raw-secret-token@10.0.0.9:1157'),
        status: 503,
        expected: 'HERTZBEAT_INVENTORY_UNAVAILABLE',
      },
    ];

    for (const c of cases) {
      deleteUnclaimedMonitor.mockRejectedValueOnce(c.err);
      const res = await app.inject({ method: 'DELETE', url: '/api/monitoring/hertzbeat/unclaimed/99' });
      expect(res.statusCode).toBe(c.status);
      const body = res.json();
      expect(body).toEqual({ error: c.expected });
      expect(Value.Check(ErrorResponseSchema, body)).toBe(true);
      expect(res.body).not.toContain('FST_ERR_FAILED_ERROR_SERIALIZATION');
      expect(res.body).not.toContain('raw-secret-token');
      expect(res.body).not.toContain('internal-host');
    }
  });

  it('handles upstream timeout via real ManagedInventoryService under production http-security', async () => {
    const pool = { execute: vi.fn(async () => [[], []]) } as unknown as Pool;
    const svc = new ManagedInventoryService(
      {
        resolve: async () => ({
          mode: 'db',
          sourceId: 'hb-1',
          client: {
            getMonitor: async () => ({ kind: 'upstream_unavailable' as const, reason: 'REQUEST_FAILED' }),
            deleteMonitors: vi.fn(),
          },
        } as never),
        inspectConfigState: async () => 'enabled',
      },
      () => pool,
    );
    const app = await buildApp(adminActor, svc);
    const res = await app.inject({ method: 'DELETE', url: '/api/monitoring/hertzbeat/unclaimed/15' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' });
    expect(Value.Check(ErrorResponseSchema, res.json())).toBe(true);
    expect(res.body).not.toContain('FST_ERR_FAILED_ERROR_SERIALIZATION');
  });

  it('rejects service actors, bounded actors, and viewers on DELETE /unclaimed/:monitorId', async () => {
    const svc = stubService();
    const serviceApp = await buildApp({ ...adminActor, principalKind: 'service' }, svc);
    expect((await serviceApp.inject({ method: 'DELETE', url: '/api/monitoring/hertzbeat/unclaimed/15' })).statusCode).toBe(403);

    const boundedApp = await buildApp({ ...adminActor, resourceBoundary: { instanceIds: [1], serverIds: [], networkDeviceIds: [] } }, svc);
    expect((await boundedApp.inject({ method: 'DELETE', url: '/api/monitoring/hertzbeat/unclaimed/15' })).statusCode).toBe(403);

    const viewerApp = await buildApp({ ...adminActor, username: 'v', roles: ['viewer'], permissions: ['servers:view'] }, svc);
    expect((await viewerApp.inject({ method: 'DELETE', url: '/api/monitoring/hertzbeat/unclaimed/15' })).statusCode).toBe(403);
    expect(svc.deleteUnclaimedMonitor).not.toHaveBeenCalled();
  });
});
