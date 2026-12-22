import Fastify from 'fastify';
import { afterEach, it, expect, vi } from 'vitest';
import { registerInvestigationEntryRoutes } from './entry-routes.js';
import { InvestigationAuthorization } from './authorization.js';
import { InvestigationStoreError } from './store.js';
import * as snapshots from '../monitoring/hertzbeat/database-snapshots.js';
import { beforeEach } from 'vitest';
const context = { schemaVersion: 1, resourceRefs: [{ type: 'instance', id: 7, role: 'primary' }],
  from: '2026-10-30T00:00:00.000Z', to: '2026-10-30T01:00:00.000Z',
  metric: { id: 'db.uptime_seconds', semantic_version: '1.0.0' }, dimensions: {}, sourceEventIds: [8], returnTo: '/instance-detail?id=7' };
beforeEach(() => vi.spyOn(snapshots, 'databaseMonitoringApp').mockResolvedValue(undefined));
afterEach(() => vi.restoreAllMocks());
async function setup() {
  const app = Fastify(), authorize = vi.spyOn(InvestigationAuthorization.prototype, 'authorize').mockResolvedValue({} as never);
  const create = vi.fn().mockResolvedValue({ investigation: { id: '00000000-0000-4000-8000-000000000001' } });
  const detail = vi.fn().mockResolvedValue({ context: { entry: context } });
  vi.spyOn(actorContextService, 'revalidateActorOn').mockResolvedValue({ permissions: ['*'] } as any);
  const store = { transaction: (f: (c: unknown, append: unknown) => unknown) => f({}, vi.fn()), detail };
  const bridge = { createOnConnection: create, storeFor: () => store };
  const metrics = { observations: vi.fn().mockResolvedValue({ total: 0, observations: [] }), query: vi.fn() };
  const events = vi.fn().mockResolvedValue(undefined);
  await registerInvestigationEntryRoutes(app, async r => { (r as any).user = { userId: 1, principalKind: 'user', permissions: ['*'] }; }, bridge as never, metrics as never, events);
  return { app, authorize, create, detail, metrics, events };
}
it('preview preserves exact series and window, double-checks scopes, and never calls create', async () => {
  const f = await setup();
  try {
    const r = await f.app.inject({ method: 'POST', url: '/api/investigations/entry-facts', payload: context });
    expect(r.statusCode).toBe(200); expect(r.headers['cache-control']).toBe('private, no-store');
    expect(f.create).not.toHaveBeenCalled(); expect(f.authorize).toHaveBeenCalledTimes(2); expect(f.events).toHaveBeenCalledTimes(2);
    expect(f.metrics.observations.mock.calls[0][1]).toEqual({ resource: { type: 'instance', id: 7 }, metric: context.metric,
      dimensions: {}, from: context.from, to: context.to, limit: 200 });
  } finally { await f.app.close(); }
});
it('draft calls the existing bridge with no first admission and stores full immutable source context', async () => {
  const f = await setup();
  try {
    const r = await f.app.inject({ method: 'POST', url: '/api/investigations/drafts', payload: context, headers: { 'idempotency-key': 'one-original' } });
    expect(r.statusCode).toBe(200); expect(f.create.mock.calls[0]).toHaveLength(4);
    expect(f.create.mock.calls[0][3]).toMatchObject({ idempotencyKey: 'one-original', resources: context.resourceRefs, context: { entry: context } });
  } finally { await f.app.close(); }
});
it('revocation at the final scope check returns no facts and writes no draft', async () => {
  const f = await setup(); f.authorize.mockResolvedValueOnce({} as never).mockRejectedValueOnce(new InvestigationStoreError('INVESTIGATION_NOT_FOUND'));
  try {
    const r = await f.app.inject({ method: 'POST', url: '/api/investigations/drafts', payload: context, headers: { 'idempotency-key': 'one' } });
    expect(r.statusCode).toBe(404); expect(r.json()).toEqual({ error: 'INVESTIGATION_NOT_FOUND' }); expect(f.create).not.toHaveBeenCalled();
  } finally { await f.app.close(); }
});
it('persisted context-facts checks Investigation before and after IO, and rejects arbitrary query parameters', async () => {
  const f = await setup(); const path = '/api/investigations/00000000-0000-4000-8000-000000000001/context-facts';
  try {
    expect((await f.app.inject({ url: path })).statusCode).toBe(200); expect(f.detail).toHaveBeenCalledTimes(2);
    expect((await f.app.inject({ url: path + '?resource=instance:99' })).statusCode).toBe(400);
  } finally { await f.app.close(); }
});
it('unknown series/input and infrastructure errors stay distinct and do not leak internal SQL', async () => {
  const f = await setup(); f.metrics.observations.mockRejectedValue(new Error('SQL contains secret'));
  try {
    const r = await f.app.inject({ method: 'POST', url: '/api/investigations/entry-facts', payload: context });
    expect(r.statusCode).toBe(503); expect(r.body).not.toContain('secret');
    expect((await f.app.inject({ method: 'POST', url: '/api/investigations/drafts', payload: { ...context, resourceRefs: [] }, headers: { 'idempotency-key': 'one' } })).statusCode).toBe(400);
    expect(f.create).not.toHaveBeenCalled();
  } finally { await f.app.close(); }
});

import { actorContextService } from '../auth/actor-context.js';
import { dbConnection } from '../db-connection.js';
import { checkEntryEvents } from './entry-routes.js';
it('CHIEF alert:view revoked during final event IO must deny preview', async () => {
  const app = Fastify();
  let revoked = false, reads = 0;
  const actor = { userId: 1, principalKind: 'user', permissions: ['chat:view','instance:view','alert:view'], instanceScopes: {7:'read-only'}, roles: [] };
  vi.spyOn(actorContextService, 'revalidateActor').mockImplementation(async () => ({...actor, permissions:revoked ? ['chat:view','instance:view'] : actor.permissions}) as any);
  vi.spyOn(actorContextService, 'revalidateActorOn').mockImplementation(async () => ({ ...actor, permissions: revoked ? ['chat:view','instance:view'] : actor.permissions }) as any);
  vi.spyOn(dbConnection, 'getPool').mockReturnValue({
    execute: async (sql: string) => {
      if (sql.includes('FROM alert_events')) return [[{ id: 8, instance_id: 7 }]];
      if (++reads === 2) revoked = true;
      return [[{ payload: { resource: { type: 'instance', id: 7 } } }]];
    },
  } as any);
  // This scope checks Investigation/resource authority, not alert:view (authorization.ts).
  vi.spyOn(InvestigationAuthorization.prototype, 'authorize').mockResolvedValue({} as never);
  const bridge = { storeFor: () => ({transaction:(f:any)=>f({})}) };
  await registerInvestigationEntryRoutes(app, async r => {(r as any).user=actor;}, bridge as any,
    {observations:async()=>({total:0,observations:[]}), query:async()=>({metrics:[]})} as any, checkEntryEvents);
  try {
    const r=await app.inject({method:'POST',url:'/api/investigations/entry-facts',payload:context});
    expect(revoked).toBe(true);
    expect(r.statusCode).toBe(404);
  } finally {await app.close();}
});

it('31-day resource entry without metric passes a bounded bucket_ms to injected reader', async () => {
  const app = Fastify();
  const actor = { userId: 1, principalKind: 'user', permissions: ['*'], instanceScopes: {}, roles: [] } as any;
  vi.spyOn(InvestigationAuthorization.prototype, 'authorize').mockResolvedValue({} as never);
  const store = { transaction: (f: (c: unknown, append: unknown) => unknown) => f({}, vi.fn()), detail: vi.fn() };
  const bridge = { createOnConnection: vi.fn(), storeFor: () => store };
  const now = '2026-11-29T10:00:00.000Z';
  const from = new Date(Date.parse(now) - 31 * 86_400_000).toISOString();
  const querySpy = vi.fn().mockResolvedValue({ resource: { type: 'server', id: 1 }, metrics: [] });
  await registerInvestigationEntryRoutes(app, async r => { (r as any).user = actor; }, bridge as never,
    { observations: vi.fn(), query: querySpy }, vi.fn().mockResolvedValue(undefined));
  try {
    const payload = {
      schemaVersion: 1,
      resourceRefs: [{ type: 'server', id: 1, role: 'primary' }],
      from,
      to: now,
      sourceEventIds: [],
      returnTo: '/server-detail?id=1',
    };
    const r = await app.inject({ method: 'POST', url: '/api/investigations/entry-facts', payload });
    expect(r.statusCode).toBe(200);
    const callArg = querySpy.mock.calls[0]?.[1] as { bucket_ms?: number };
    expect(callArg.bucket_ms).toBeTypeOf('number');
    expect(callArg.bucket_ms!).toBeGreaterThanOrEqual(60_000);
    expect(callArg.bucket_ms!).toBeLessThanOrEqual(86_400_000);
    expect(r.json()).toMatchObject({ modelInvoked: false, facts: [{ resource: { type: 'server', id: 1 } }] });
  } finally { await app.close(); }
});

it('selects profileVersion 5 for new MySQL and PostgreSQL drafts while leaving non-DB drafts on default profile (P1 #07 / #1236)', async () => {
  vi.spyOn(snapshots, 'databaseMonitoringApp').mockResolvedValueOnce('mysql');
  const f = await setup();
  try {
    const r = await f.app.inject({
      method: 'POST',
      url: '/api/investigations/drafts',
      payload: context,
      headers: { 'idempotency-key': 'single-mysql-v5' },
    });
    expect(r.statusCode).toBe(200);
    expect(f.create.mock.calls[0][3]).toMatchObject({
      idempotencyKey: 'single-mysql-v5',
      profileVersion: 5,
    });
  } finally { await f.app.close(); }

  vi.spyOn(snapshots, 'databaseMonitoringApp').mockResolvedValueOnce('postgresql');
  const pg = await setup();
  try {
    const r = await pg.app.inject({
      method: 'POST',
      url: '/api/investigations/drafts',
      payload: context,
      headers: { 'idempotency-key': 'single-pg-v5' },
    });
    expect(r.statusCode).toBe(200);
    expect(pg.create.mock.calls[0][3].profileVersion).toBe(5);
  } finally { await pg.app.close(); }

  // Mixed on-demand MySQL (monitoring app undefined) + managed PG must resolve to ops v5, never downgrade to v3 (#1165)
  vi.spyOn(snapshots, 'databaseMonitoringApp')
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce('postgresql');
  const mixedApp = Fastify();
  const mixedCreate = vi.fn().mockResolvedValue({ investigation: { id: '00000000-0000-4000-8000-000000000002' } });
  const mixedStore = { transaction: (fn: (c: unknown, append: unknown) => unknown) => fn({}, vi.fn()), detail: vi.fn() };
  const mixedBridge = {
    createOnConnection: mixedCreate,
    storeFor: () => mixedStore,
    defaultOpsProfileVersion: vi.fn().mockResolvedValue(5),
  };
  vi.spyOn(InvestigationAuthorization.prototype, 'authorize').mockResolvedValue({} as never);
  await registerInvestigationEntryRoutes(
    mixedApp,
    async r => { (r as any).user = { userId: 1, principalKind: 'user', permissions: ['*'] }; },
    mixedBridge as never,
    { observations: vi.fn().mockResolvedValue({ total: 0, observations: [] }), query: vi.fn().mockResolvedValue({ metrics: [] }) } as never,
    vi.fn().mockResolvedValue(undefined),
  );
  try {
    const mixedContext = {
      schemaVersion: 1,
      resourceRefs: [
        { type: 'instance', id: 101, role: 'primary' },
        { type: 'instance', id: 102, role: 'related' },
      ],
      from: '2026-10-30T00:00:00.000Z',
      to: '2026-10-30T01:00:00.000Z',
      sourceEventIds: [],
      returnTo: '/instance-detail?id=101',
    };
    const r = await mixedApp.inject({
      method: 'POST',
      url: '/api/investigations/drafts',
      payload: mixedContext,
      headers: { 'idempotency-key': 'mixed-ondemand-mysql-pg-v5' },
    });
    expect(r.statusCode).toBe(200);
    expect(mixedBridge.defaultOpsProfileVersion).toHaveBeenCalledWith(mixedContext.resourceRefs);
    expect(mixedCreate.mock.calls[0][3].profileVersion).toBe(5);
  } finally { await mixedApp.close(); }

  // Mixed Oracle (v6 via bridge) + MySQL must preserve ops v6 and never downgrade to v5 (#1246)
  vi.spyOn(snapshots, 'databaseMonitoringApp')
    .mockResolvedValueOnce('mysql')
    .mockResolvedValueOnce(undefined);
  const v6App = Fastify();
  const v6Create = vi.fn().mockResolvedValue({ investigation: { id: '00000000-0000-4000-8000-000000000003' } });
  const v6Store = { transaction: (fn: (c: unknown, append: unknown) => unknown) => fn({}, vi.fn()), detail: vi.fn() };
  const v6Bridge = {
    createOnConnection: v6Create,
    storeFor: () => v6Store,
    defaultOpsProfileVersion: vi.fn().mockResolvedValue(6),
  };
  await registerInvestigationEntryRoutes(
    v6App,
    async r => { (r as any).user = { userId: 1, principalKind: 'user', permissions: ['*'] }; },
    v6Bridge as never,
    { observations: vi.fn().mockResolvedValue({ total: 0, observations: [] }), query: vi.fn().mockResolvedValue({ metrics: [] }) } as never,
    vi.fn().mockResolvedValue(undefined),
  );
  try {
    const v6Context = {
      schemaVersion: 1,
      resourceRefs: [
        { type: 'instance', id: 101, role: 'primary' },
        { type: 'instance', id: 201, role: 'related' },
      ],
      from: '2026-10-30T00:00:00.000Z',
      to: '2026-10-30T01:00:00.000Z',
      sourceEventIds: [],
      returnTo: '/instance-detail?id=101',
    };
    const r = await v6App.inject({
      method: 'POST',
      url: '/api/investigations/drafts',
      payload: v6Context,
      headers: { 'idempotency-key': 'mixed-mysql-oracle-v6' },
    });
    expect(r.statusCode).toBe(200);
    expect(v6Create.mock.calls[0][3].profileVersion).toBe(6);
  } finally { await v6App.close(); }
});

import * as boundMetrics from '../monitoring/hertzbeat/bound-metrics.js';
import * as eventsSync from '../monitoring/hertzbeat/events-sync.js';

it('validates HertzBeat alert occurrence sourceEventIds via binding_key and enforces resource match', async () => {
  const actor = { userId: 1, principalKind: 'user', permissions: ['chat:view', 'instance:view', 'alert:view'], instanceScopes: { 7: 'read-only' }, roles: [] } as any;
  const bindingKey = Buffer.alloc(32, 0xab);
  vi.spyOn(actorContextService, 'revalidateActor').mockResolvedValue(actor);
  vi.spyOn(boundMetrics, 'boundMetricSource').mockResolvedValue({ sourceId: 'hb-main', bindings: [], rules: [] } as any);
  vi.spyOn(eventsSync, 'configuredRules').mockResolvedValue([{
    key: bindingKey,
    ruleId: 11,
    metricId: 'mysql.threads.connected',
    metricLabel: 'Threads',
    metricGroup: 'threads',
    verifiedFromMs: 1,
    binding: { sourceId: 'hb-main', monitorId: 501, app: 'mysql', resourceKind: 'instance', resourceId: 7 },
  }] as any);
  vi.spyOn(dbConnection, 'getPool').mockReturnValue({
    execute: async (sql: string) => {
      if (sql.includes('FROM alert_events')) return [[]];
      if (sql.includes('FROM hertzbeat_alert_occurrences')) {
        return [[{ id: 9001, source_id: 'hb-main', binding_key: bindingKey, verification_pending: 0 }]];
      }
      return [[]];
    },
  } as any);

  // Permitted & matches context.resourceRefs -> passes cleanly
  await expect(checkEntryEvents(actor, { ...context, sourceEventIds: [9001] } as any)).resolves.toBeUndefined();

  // Mismatched resourceRefs -> rejects with INVESTIGATION_INPUT_INVALID
  await expect(checkEntryEvents(actor, {
    ...context,
    resourceRefs: [{ type: 'instance', id: 99, role: 'primary' }],
    sourceEventIds: [9001],
  } as any)).rejects.toMatchObject({ code: 'INVESTIGATION_INPUT_INVALID' });

  // Revoked instance access -> rejects with INVESTIGATION_NOT_FOUND
  vi.spyOn(actorContextService, 'revalidateActor').mockResolvedValue({ ...actor, instanceScopes: {} } as any);
  await expect(checkEntryEvents(actor, { ...context, sourceEventIds: [9001] } as any))
    .rejects.toMatchObject({ code: 'INVESTIGATION_NOT_FOUND' });
});

it('resolves HertzBeat alert occurrence even when legacy alert_events shares the same numeric id (P1-2)', async () => {
  const bindingKey20 = Buffer.alloc(32, 0x20);
  vi.spyOn(boundMetrics, 'boundMetricSource').mockResolvedValue({ sourceId: 'hb-main', bindings: [], rules: [] } as any);
  vi.spyOn(eventsSync, 'configuredRules').mockResolvedValue([{
    key: bindingKey20,
    ruleId: 20,
    metricId: 'mysql.threads.connected',
    metricLabel: 'Threads',
    metricGroup: 'threads',
    verifiedFromMs: 1,
    binding: { sourceId: 'hb-main', monitorId: 520, app: 'mysql', resourceKind: 'instance', resourceId: 20 },
  }] as any);
  vi.spyOn(dbConnection, 'getPool').mockReturnValue({
    execute: async (sql: string) => {
      if (sql.includes('FROM alert_events')) return [[{ id: 1, instance_id: 10 }]];
      if (sql.includes('FROM metric_trigger_episodes')) return [[]];
      if (sql.includes('FROM hertzbeat_alert_occurrences')) {
        return [[{ id: 1, source_id: 'hb-main', binding_key: bindingKey20, verification_pending: 0 }]];
      }
      return [[]];
    },
  } as any);

  const ctx20 = { ...context, resourceRefs: [{ type: 'instance', id: 20, role: 'primary' }], sourceEventIds: [1] } as any;

  // 1. Superadmin can read both legacy inst:10 and HertzBeat inst:20 -> HertzBeat match succeeds
  const admin = { userId: 1, principalKind: 'user', permissions: ['*'], instanceScopes: {}, roles: [] } as any;
  vi.spyOn(actorContextService, 'revalidateActor').mockResolvedValue(admin);
  await expect(checkEntryEvents(admin, ctx20)).resolves.toBeUndefined();

  // 2. Restricted operator with access only to inst:20 (cannot read legacy inst:10) -> HertzBeat match succeeds
  const op20 = { userId: 2, principalKind: 'user', permissions: ['chat:view', 'instance:view', 'alert:view'], instanceScopes: { 20: 'read-only' }, roles: [] } as any;
  vi.spyOn(actorContextService, 'revalidateActor').mockResolvedValue(op20);
  await expect(checkEntryEvents(op20, ctx20)).resolves.toBeUndefined();

  // 3. Mismatched context inst:30 for superadmin (both readable, neither matches) -> 400 INVESTIGATION_INPUT_INVALID
  const ctx30 = { ...context, resourceRefs: [{ type: 'instance', id: 30, role: 'primary' }], sourceEventIds: [1] } as any;
  vi.spyOn(actorContextService, 'revalidateActor').mockResolvedValue(admin);
  await expect(checkEntryEvents(admin, ctx30)).rejects.toMatchObject({ code: 'INVESTIGATION_INPUT_INVALID' });

  // 4. Restricted operator with access only to inst:30 (cannot read inst:10 or inst:20) -> 404 INVESTIGATION_NOT_FOUND
  const op30 = { userId: 3, principalKind: 'user', permissions: ['chat:view', 'instance:view', 'alert:view'], instanceScopes: { 30: 'read-only' }, roles: [] } as any;
  vi.spyOn(actorContextService, 'revalidateActor').mockResolvedValue(op30);
  await expect(checkEntryEvents(op30, ctx30)).rejects.toMatchObject({ code: 'INVESTIGATION_NOT_FOUND' });

  // 5. Malformed legacy payload.resource.type is safely rejected instead of forwarded to canReadResource
  vi.spyOn(dbConnection, 'getPool').mockReturnValue({
    execute: async (sql: string) => {
      if (sql.includes('FROM alert_events')) return [[{ id: 2, instance_id: 20 }]];
      if (sql.includes('FROM metric_trigger_episodes')) return [[{ payload: JSON.stringify({ resource: { type: 'platform', id: 20 } }) }]];
      return [[]];
    },
  } as any);
  vi.spyOn(actorContextService, 'revalidateActor').mockResolvedValue(admin);
  await expect(checkEntryEvents(admin, { ...ctx20, sourceEventIds: [2] } as any))
    .rejects.toMatchObject({ code: 'INVESTIGATION_NOT_FOUND' });
});
