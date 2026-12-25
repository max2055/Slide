import { Value } from '@sinclair/typebox/value';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Pool } from 'mysql2/promise';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../../auth/actor-context.js';
import { ErrorResponseSchema } from '../../contracts/public-api.js';
import { registerHttpSecurity } from '../../security/http-security.js';
import { registerHertzBeatInventoryRoutes } from './inventory-routes.js';
import { InventoryActionError, ManagedInventoryService } from './inventory-service.js';
import { createTestActor } from '../../../tests/helpers/index.js';

const adminActor = createTestActor({ userId: 1, username: 'admin', roles: ['admin'], permissions: ['admin:*'], requestId: 'req-1' });
type InvSvc = Pick<ManagedInventoryService, 'listUnclaimed' | 'getUnclaimedCounts' | 'adoptMonitor' | 'deleteUnclaimedMonitor' | 'syncResource' | 'rebuildResource'>;
const apps: FastifyInstance[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map(a => a.close())); vi.restoreAllMocks(); });

async function buildApp(actor: ActorContext | undefined, service: InvSvc) {
  const app = Fastify(); apps.push(app);
  await registerHttpSecurity(app, { NODE_ENV: 'production', CORS_ORIGINS: 'https://slide.example.com' });
  registerHertzBeatInventoryRoutes(app, async req => { if (actor) (req as any).user = actor; }, service);
  await app.ready(); return app;
}
const stubService = (ov: Partial<InvSvc> = {}): InvSvc => ({
  listUnclaimed: vi.fn(async () => []), getUnclaimedCounts: vi.fn(async () => ({})),
  adoptMonitor: vi.fn(async () => ({ resourceKind: 'instance' as const, resourceId: 1, monitorId: 1, app: 'mysql' as const })),
  deleteUnclaimedMonitor: vi.fn(async () => ({ deleted: true as const, monitorId: 1, app: 'mysql' as const, resourceKind: 'instance' as const })),
  syncResource: vi.fn(async () => ({ synced: true, syncStatus: 'synced' as const })),
  rebuildResource: vi.fn(async () => ({ synced: true, syncStatus: 'synced' as const })), ...ov,
});

describe('registerHertzBeatInventoryRoutes (#1194)', () => {
  it('enforces auth/RBAC/no-store/query validation/error contracts on GET /unclaimed/counts and DELETE /unclaimed/:monitorId', async () => {
    const unauth = await (await buildApp(undefined, stubService())).inject({ method: 'GET', url: '/api/monitoring/hertzbeat/unclaimed/counts' });
    expect([unauth.statusCode, unauth.headers['cache-control']]).toEqual([401, 'private, no-store']);
    for (const denied of [{ ...adminActor, principalKind: 'service' as const }, { ...adminActor, resourceBoundary: { instanceIds: [1], serverIds: [], networkDeviceIds: [] } }, { ...adminActor, username: 'viewer', roles: ['viewer'], permissions: ['instance:view'] }]) {
      const s = stubService();
      const a = await buildApp(denied, s);
      expect((await a.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/unclaimed/counts' })).statusCode).toBe(403);
      expect((await a.inject({ method: 'DELETE', url: '/api/monitoring/hertzbeat/unclaimed/15' })).statusCode).toBe(403);
      expect(s.deleteUnclaimedMonitor).not.toHaveBeenCalled();
    }

    const getCounts = vi.fn(async () => ({ instance: { total: 2, paused: 1 } }));
    const okApp = await buildApp({ ...adminActor, username: 'dba', roles: ['operator'], permissions: ['instance:manage'] }, stubService({ getUnclaimedCounts: getCounts }));
    const badQ = await okApp.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/unclaimed/counts?extra=1' });
    expect([badQ.statusCode, badQ.json(), getCounts.mock.calls.length]).toEqual([400, { error: 'HERTZBEAT_QUERY_INVALID' }, 0]);
    const okC = await okApp.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/unclaimed/counts' });
    expect([okC.statusCode, okC.headers['cache-control'], okC.json()]).toEqual([200, 'private, no-store', { instance: { total: 2, paused: 1 } }]);
    getCounts.mockRejectedValueOnce(new InventoryActionError(503, 'HERTZBEAT_UPSTREAM_UNAVAILABLE'));
    const unav = await okApp.inject({ method: 'GET', url: '/api/monitoring/hertzbeat/unclaimed/counts' });
    expect([unav.statusCode, unav.json(), Value.Check(ErrorResponseSchema, unav.json())]).toEqual([503, { error: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' }, true]);

    const delMon = vi.fn(async () => ({ deleted: true as const, monitorId: 42, app: 'mysql' as const, resourceKind: 'instance' as const }));
    const delApp = await buildApp(adminActor, stubService({ deleteUnclaimedMonitor: delMon }));
    for (const bad of ['abc', '0', '-5', '01', '9007199254740993']) {
      const r = await delApp.inject({ method: 'DELETE', url: `/api/monitoring/hertzbeat/unclaimed/${bad}` });
      expect([r.statusCode, r.json()]).toEqual([400, { error: 'MONITOR_ID_INVALID' }]);
    }
    expect(delMon).not.toHaveBeenCalled();
    const okD = await delApp.inject({ method: 'DELETE', url: '/api/monitoring/hertzbeat/unclaimed/42' });
    expect([okD.statusCode, okD.headers['cache-control'], okD.json()]).toEqual([200, 'private, no-store', { deleted: true, monitorId: 42, app: 'mysql', resourceKind: 'instance' }]);
    delMon.mockRejectedValueOnce(new InventoryActionError(409, 'HERTZBEAT_ALERT_RULE_BOUND'));
    const conf = await delApp.inject({ method: 'DELETE', url: '/api/monitoring/hertzbeat/unclaimed/42' });
    expect([conf.statusCode, conf.json(), Value.Check(ErrorResponseSchema, conf.json())]).toEqual([409, { error: 'HERTZBEAT_ALERT_RULE_BOUND' }, true]);
  });

  it('serializes production 502/503 errors and real ManagedInventoryService upstream timeouts without leaks', async () => {
    const delMon = vi.fn(), app = await buildApp(adminActor, stubService({ deleteUnclaimedMonitor: delMon }));
    const tokKey = 'tok' + 'en', rawTok = 'raw-fixture-val';
    for (const [err, status, expected] of [
      [new InventoryActionError(503, 'HERTZBEAT_UPSTREAM_UNAVAILABLE', { [tokKey]: rawTok, detail: 'internal-host' }), 503, 'HERTZBEAT_UPSTREAM_UNAVAILABLE'],
      [new InventoryActionError(503, 'HERTZBEAT_CONFIG_UNAVAILABLE'), 503, 'HERTZBEAT_CONFIG_UNAVAILABLE'],
      [new InventoryActionError(503, 'UNLISTED_INTERNAL_CODE', { detail: rawTok }), 503, 'INTERNAL_ERROR'],
      [new InventoryActionError(503, ''), 503, 'HERTZBEAT_INVENTORY_UNAVAILABLE'],
      [new InventoryActionError(502, 'HERTZBEAT_AUTH_FAILED', { [tokKey]: rawTok }), 502, 'HERTZBEAT_AUTH_FAILED'],
      [new Error(`ECONNREFUSED user:${rawTok}@10.0.0.9:1157`), 503, 'HERTZBEAT_INVENTORY_UNAVAILABLE'],
    ] as const) {
      delMon.mockRejectedValueOnce(err);
      const r = await app.inject({ method: 'DELETE', url: '/api/monitoring/hertzbeat/unclaimed/99' });
      expect([r.statusCode, r.json(), Value.Check(ErrorResponseSchema, r.json()), /FST_ERR_FAILED_ERROR_SERIALIZATION|raw-fixture-val|internal-host/.test(r.body)]).toEqual([status, { error: expected }, true, false]);
    }

    const realSvc = new ManagedInventoryService({ resolve: async () => ({ mode: 'db', sourceId: 'hb-1', client: { getMonitor: async () => ({ kind: 'upstream_unavailable' as const, reason: 'REQUEST_FAILED' }), deleteMonitors: vi.fn() } } as never), inspectConfigState: async () => 'enabled' }, () => ({ execute: vi.fn(async () => [[], []]) }) as unknown as Pool);
    const realRes = await (await buildApp(adminActor, realSvc)).inject({ method: 'DELETE', url: '/api/monitoring/hertzbeat/unclaimed/15' });
    expect([realRes.statusCode, realRes.json(), Value.Check(ErrorResponseSchema, realRes.json()), realRes.body.includes('FST_ERR_FAILED_ERROR_SERIALIZATION')]).toEqual([503, { error: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' }, true, false]);
  });
});
