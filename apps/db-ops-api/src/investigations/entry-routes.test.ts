import Fastify from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTestActor } from '../../tests/helpers/index.js';
import { actorContextService } from '../auth/actor-context.js';
import { dbConnection } from '../db-connection.js';
import * as boundMetrics from '../monitoring/hertzbeat/bound-metrics.js';
import * as snapshots from '../monitoring/hertzbeat/database-snapshots.js';
import * as eventsSync from '../monitoring/hertzbeat/events-sync.js';
import { InvestigationAuthorization } from './authorization.js';
import { checkEntryEvents, registerInvestigationEntryRoutes } from './entry-routes.js';
import { InvestigationStoreError } from './store.js';

const context = {
  schemaVersion: 1, resourceRefs: [{ type: 'instance', id: 7, role: 'primary' }],
  from: '2026-10-30T00:00:00.000Z', to: '2026-10-30T01:00:00.000Z',
  metric: { id: 'db.uptime_seconds', semantic_version: '1.0.0' }, dimensions: {},
  sourceEventIds: [8], returnTo: '/instance-detail?id=7',
};

beforeEach(() => vi.spyOn(snapshots, 'databaseMonitoringApp').mockResolvedValue(undefined));
afterEach(() => vi.restoreAllMocks());

async function setup(opts: {
  actor?: unknown;
  id?: string;
  defaultOpsProfileVersion?: ReturnType<typeof vi.fn>;
  metrics?: { observations: ReturnType<typeof vi.fn>; query: ReturnType<typeof vi.fn> };
  events?: any;
  skipRevalidateMock?: boolean;
} = {}) {
  const app = Fastify();
  const authorize = vi.spyOn(InvestigationAuthorization.prototype, 'authorize').mockResolvedValue({} as never);
  const create = vi.fn().mockResolvedValue({ investigation: { id: opts.id ?? '00000000-0000-4000-8000-000000000001' } });
  const detail = vi.fn().mockResolvedValue({ context: { entry: context } });
  if (!opts.skipRevalidateMock) vi.spyOn(actorContextService, 'revalidateActorOn').mockResolvedValue({ permissions: ['*'] } as any);
  const store = { transaction: (f: (c: unknown, append: unknown) => unknown) => f({}, vi.fn()), detail };
  const bridge = { createOnConnection: create, storeFor: () => store, ...(opts.defaultOpsProfileVersion ? { defaultOpsProfileVersion: opts.defaultOpsProfileVersion } : {}) };
  const metrics = opts.metrics ?? { observations: vi.fn().mockResolvedValue({ total: 0, observations: [] }), query: vi.fn().mockResolvedValue({ metrics: [] }) };
  const events = opts.events ?? vi.fn().mockResolvedValue(undefined);
  const actor = opts.actor ?? { userId: 1, principalKind: 'user', permissions: ['*'] };
  await registerInvestigationEntryRoutes(app, async r => { (r as any).user = actor; }, bridge as never, metrics as never, events);
  return { app, authorize, create, detail, metrics, events, bridge };
}

const mkHbRule = (key: Buffer, ruleId: number, monitorId: number, resourceId: number) => ({
  key, ruleId, metricId: 'mysql.threads.connected', metricLabel: 'Threads', metricGroup: 'threads', verifiedFromMs: 1,
  binding: { sourceId: 'hb-main', monitorId, app: 'mysql', resourceKind: 'instance', resourceId },
});

it('preview preserves exact series and window, double-checks scopes, and never calls create', async () => {
  const f = await setup();
  try {
    const r = await f.app.inject({ method: 'POST', url: '/api/investigations/entry-facts', payload: context });
    expect(r.statusCode).toBe(200);
    expect(r.headers['cache-control']).toBe('private, no-store');
    expect(f.create).not.toHaveBeenCalled();
    expect(f.authorize).toHaveBeenCalledTimes(2);
    expect(f.events).toHaveBeenCalledTimes(2);
    expect(f.metrics.observations.mock.calls[0][1]).toEqual({
      resource: { type: 'instance', id: 7 }, metric: context.metric, dimensions: {},
      from: context.from, to: context.to, limit: 200,
    });
  } finally { await f.app.close(); }
});

it('draft calls the existing bridge with no first admission and stores full immutable source context', async () => {
  const f = await setup();
  try {
    const r = await f.app.inject({ method: 'POST', url: '/api/investigations/drafts', payload: context, headers: { 'idempotency-key': 'one-original' } });
    expect(r.statusCode).toBe(200);
    expect(f.create.mock.calls[0]).toHaveLength(4);
    expect(f.create.mock.calls[0][3]).toMatchObject({ idempotencyKey: 'one-original', resources: context.resourceRefs, context: { entry: context } });
  } finally { await f.app.close(); }
});

it('revocation at the final scope check returns no facts and writes no draft', async () => {
  const f = await setup();
  f.authorize.mockResolvedValueOnce({} as never).mockRejectedValueOnce(new InvestigationStoreError('INVESTIGATION_NOT_FOUND'));
  try {
    const r = await f.app.inject({ method: 'POST', url: '/api/investigations/drafts', payload: context, headers: { 'idempotency-key': 'one' } });
    expect(r.statusCode).toBe(404);
    expect(r.json()).toEqual({ error: 'INVESTIGATION_NOT_FOUND' });
    expect(f.create).not.toHaveBeenCalled();
  } finally { await f.app.close(); }
});

it('persisted context-facts checks Investigation before and after IO, and rejects arbitrary query parameters', async () => {
  const f = await setup();
  const path = '/api/investigations/00000000-0000-4000-8000-000000000001/context-facts';
  try {
    expect((await f.app.inject({ url: path })).statusCode).toBe(200);
    expect(f.detail).toHaveBeenCalledTimes(2);
    expect((await f.app.inject({ url: `${path}?resource=instance:99` })).statusCode).toBe(400);
  } finally { await f.app.close(); }
});

it('unknown series/input and infrastructure errors stay distinct and do not leak internal SQL', async () => {
  const f = await setup();
  f.metrics.observations.mockRejectedValue(new Error('SQL contains secret'));
  try {
    const r = await f.app.inject({ method: 'POST', url: '/api/investigations/entry-facts', payload: context });
    expect(r.statusCode).toBe(503);
    expect(r.body).not.toContain('secret');
    expect((await f.app.inject({ method: 'POST', url: '/api/investigations/drafts', payload: { ...context, resourceRefs: [] }, headers: { 'idempotency-key': 'one' } })).statusCode).toBe(400);
    expect(f.create).not.toHaveBeenCalled();
  } finally { await f.app.close(); }
});

it('CHIEF alert:view revoked during final event IO must deny preview', async () => {
  let revoked = false, reads = 0;
  const actor = createTestActor({ userId: 1, permissions: ['chat:view', 'instance:view', 'alert:view'], instanceScopes: { 7: 'read-only' }, roles: [] });
  const reval = async () => ({ ...actor, permissions: revoked ? ['chat:view', 'instance:view'] : actor.permissions }) as any;
  vi.spyOn(actorContextService, 'revalidateActor').mockImplementation(reval);
  vi.spyOn(actorContextService, 'revalidateActorOn').mockImplementation(reval);
  vi.spyOn(dbConnection, 'getPool').mockReturnValue({
    execute: async (sql: string) => {
      if (sql.includes('FROM alert_events')) return [[{ id: 8, instance_id: 7 }]];
      if (++reads === 2) revoked = true;
      return [[{ payload: { resource: { type: 'instance', id: 7 } } }]];
    },
  } as any);
  const f = await setup({ actor, events: checkEntryEvents, skipRevalidateMock: true });
  try {
    const r = await f.app.inject({ method: 'POST', url: '/api/investigations/entry-facts', payload: context });
    expect(revoked).toBe(true);
    expect(r.statusCode).toBe(404);
  } finally { await f.app.close(); }
});

it('31-day resource entry without metric passes a bounded bucket_ms to injected reader', async () => {
  const now = '2026-11-29T10:00:00.000Z';
  const from = new Date(Date.parse(now) - 31 * 86_400_000).toISOString();
  const querySpy = vi.fn().mockResolvedValue({ resource: { type: 'server', id: 1 }, metrics: [] });
  const f = await setup({ metrics: { observations: vi.fn(), query: querySpy } });
  try {
    const payload = { schemaVersion: 1, resourceRefs: [{ type: 'server', id: 1, role: 'primary' }], from, to: now, sourceEventIds: [], returnTo: '/server-detail?id=1' };
    const r = await f.app.inject({ method: 'POST', url: '/api/investigations/entry-facts', payload });
    expect(r.statusCode).toBe(200);
    const callArg = querySpy.mock.calls[0]?.[1] as { bucket_ms?: number };
    expect(callArg.bucket_ms).toBeTypeOf('number');
    expect(callArg.bucket_ms!).toBeGreaterThanOrEqual(60_000);
    expect(callArg.bucket_ms!).toBeLessThanOrEqual(86_400_000);
    expect(r.json()).toMatchObject({ modelInvoked: false, facts: [{ resource: { type: 'server', id: 1 } }] });
  } finally { await f.app.close(); }
});

it('selects profileVersion 5 for new MySQL and PostgreSQL drafts while leaving non-DB drafts on default profile (P1 #07 / #1236)', async () => {
  for (const [appName, key] of [['mysql', 'single-mysql-v5'], ['postgresql', 'single-pg-v5']] as const) {
    vi.spyOn(snapshots, 'databaseMonitoringApp').mockResolvedValueOnce(appName);
    const f = await setup();
    try {
      const r = await f.app.inject({ method: 'POST', url: '/api/investigations/drafts', payload: context, headers: { 'idempotency-key': key } });
      expect(r.statusCode).toBe(200);
      expect(f.create.mock.calls[0][3]).toMatchObject({ idempotencyKey: key, profileVersion: 5 });
    } finally { await f.app.close(); }
  }

  for (const [apps, resolvedVer, refs, key, id] of [
    [[undefined, 'postgresql'], 5, [{ type: 'instance', id: 101, role: 'primary' }, { type: 'instance', id: 102, role: 'related' }], 'mixed-ondemand-mysql-pg-v5', '00000000-0000-4000-8000-000000000002'],
    [['mysql', undefined], 6, [{ type: 'instance', id: 101, role: 'primary' }, { type: 'instance', id: 201, role: 'related' }], 'mixed-mysql-oracle-v6', '00000000-0000-4000-8000-000000000003'],
  ] as const) {
    vi.spyOn(snapshots, 'databaseMonitoringApp').mockResolvedValueOnce(apps[0] as any).mockResolvedValueOnce(apps[1] as any);
    const defaultOpsProfileVersion = vi.fn().mockResolvedValue(resolvedVer);
    const f = await setup({ id, defaultOpsProfileVersion });
    try {
      const ctx = { schemaVersion: 1, resourceRefs: refs, from: context.from, to: context.to, sourceEventIds: [], returnTo: '/instance-detail?id=101' };
      const r = await f.app.inject({ method: 'POST', url: '/api/investigations/drafts', payload: ctx, headers: { 'idempotency-key': key } });
      expect(r.statusCode).toBe(200);
      if (resolvedVer === 5) expect(defaultOpsProfileVersion).toHaveBeenCalledWith(ctx.resourceRefs);
      expect(f.create.mock.calls[0][3].profileVersion).toBe(resolvedVer);
    } finally { await f.app.close(); }
  }
});

it('validates HertzBeat alert occurrence sourceEventIds via binding_key and enforces resource match', async () => {
  const actor = createTestActor({ userId: 1, permissions: ['chat:view', 'instance:view', 'alert:view'], instanceScopes: { 7: 'read-only' }, roles: [] });
  const bindingKey = Buffer.alloc(32, 0xab);
  vi.spyOn(actorContextService, 'revalidateActor').mockResolvedValue(actor);
  vi.spyOn(boundMetrics, 'boundMetricSource').mockResolvedValue({ sourceId: 'hb-main', bindings: [], rules: [] } as any);
  vi.spyOn(eventsSync, 'configuredRules').mockResolvedValue([mkHbRule(bindingKey, 11, 501, 7)] as any);
  vi.spyOn(dbConnection, 'getPool').mockReturnValue({
    execute: async (sql: string) => sql.includes('FROM hertzbeat_alert_occurrences')
      ? [[{ id: 9001, source_id: 'hb-main', binding_key: bindingKey, verification_pending: 0 }]] : [[]],
  } as any);

  await expect(checkEntryEvents(actor, { ...context, sourceEventIds: [9001] } as any)).resolves.toBeUndefined();
  await expect(checkEntryEvents(actor, { ...context, resourceRefs: [{ type: 'instance', id: 99, role: 'primary' }], sourceEventIds: [9001] } as any))
    .rejects.toMatchObject({ code: 'INVESTIGATION_INPUT_INVALID' });

  vi.spyOn(actorContextService, 'revalidateActor').mockResolvedValue({ ...actor, instanceScopes: {} });
  await expect(checkEntryEvents(actor, { ...context, sourceEventIds: [9001] } as any)).rejects.toMatchObject({ code: 'INVESTIGATION_NOT_FOUND' });
});

it('resolves HertzBeat alert occurrence even when legacy alert_events shares the same numeric id (P1-2)', async () => {
  const bindingKey20 = Buffer.alloc(32, 0x20);
  vi.spyOn(boundMetrics, 'boundMetricSource').mockResolvedValue({ sourceId: 'hb-main', bindings: [], rules: [] } as any);
  vi.spyOn(eventsSync, 'configuredRules').mockResolvedValue([mkHbRule(bindingKey20, 20, 520, 20)] as any);
  vi.spyOn(dbConnection, 'getPool').mockReturnValue({
    execute: async (sql: string) => {
      if (sql.includes('FROM alert_events')) return [[{ id: 1, instance_id: 10 }]];
      if (sql.includes('FROM hertzbeat_alert_occurrences')) return [[{ id: 1, source_id: 'hb-main', binding_key: bindingKey20, verification_pending: 0 }]];
      return [[]];
    },
  } as any);

  const ctx20 = { ...context, resourceRefs: [{ type: 'instance', id: 20, role: 'primary' }], sourceEventIds: [1] } as any;
  const ctx30 = { ...context, resourceRefs: [{ type: 'instance', id: 30, role: 'primary' }], sourceEventIds: [1] } as any;
  const admin = createTestActor({ userId: 1, permissions: ['*'], instanceScopes: {}, roles: [] });
  const op = (userId: number, id: number) => createTestActor({ userId, permissions: ['chat:view', 'instance:view', 'alert:view'], instanceScopes: { [id]: 'read-only' }, roles: [] });

  vi.spyOn(actorContextService, 'revalidateActor').mockResolvedValue(admin);
  await expect(checkEntryEvents(admin, ctx20)).resolves.toBeUndefined();

  const op20 = op(2, 20);
  vi.spyOn(actorContextService, 'revalidateActor').mockResolvedValue(op20);
  await expect(checkEntryEvents(op20, ctx20)).resolves.toBeUndefined();

  vi.spyOn(actorContextService, 'revalidateActor').mockResolvedValue(admin);
  await expect(checkEntryEvents(admin, ctx30)).rejects.toMatchObject({ code: 'INVESTIGATION_INPUT_INVALID' });

  const op30 = op(3, 30);
  vi.spyOn(actorContextService, 'revalidateActor').mockResolvedValue(op30);
  await expect(checkEntryEvents(op30, ctx30)).rejects.toMatchObject({ code: 'INVESTIGATION_NOT_FOUND' });

  vi.spyOn(dbConnection, 'getPool').mockReturnValue({
    execute: async (sql: string) => {
      if (sql.includes('FROM alert_events')) return [[{ id: 2, instance_id: 20 }]];
      if (sql.includes('FROM metric_trigger_episodes')) return [[{ payload: JSON.stringify({ resource: { type: 'platform', id: 20 } }) }]];
      return [[]];
    },
  } as any);
  vi.spyOn(actorContextService, 'revalidateActor').mockResolvedValue(admin);
  await expect(checkEntryEvents(admin, { ...ctx20, sourceEventIds: [2] } as any)).rejects.toMatchObject({ code: 'INVESTIGATION_NOT_FOUND' });
});
