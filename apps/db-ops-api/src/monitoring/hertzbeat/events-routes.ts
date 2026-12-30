import { hertzBeatReceiptsPath, readVisibleHertzBeatReceipts, type ReceiptConfig } from './delivery-receipts.js';
import type { Pool } from 'mysql2/promise';
import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { ActorAuthenticationError, actorContextService, type ActorContext } from '../../auth/actor-context.js';
import { hasPermission } from '../../auth/require-permission.js';
import { ErrorResponseSchema } from '../../contracts/public-api.js';
import { dbConnection } from '../../db-connection.js';
import { InvestigationStoreError } from '../../investigations/store.js';
import type { TransactionConnection } from '../../workflows/outbox-service.js';
import { ALLOWED_HERTZBEAT_APPS } from './app-profiles.js';
import { canReadHertzBeatResource, canReadHertzBeatResourceScope, hasHertzBeatResourceGrant } from './resource-access.js';
import { canReadEvent, countEventWindow, eventExecutor, eventResource, linkGroupMemberInvestigations, linkKeys, readEventProfiles, readLinkedInvestigation, readOpenAlertPulse12h, resolveAlertResourceNames, type EventListKind, type EventWindow, type ManagedEventResource, type Tier2AlertFilter } from './events-read.js';
import type { AlertAssociationBinding } from './events-source.js';
import { createHertzBeatEventInvestigation } from './events-investigations.js';
import { HertzBeatIntegrationIncidentList, hertzBeatIntegrationIncidentStatusFilters, type HertzBeatAlertListStatus, type HertzBeatIntegrationIncidentStatusFilter } from './events-contract.js';
import { listIntegrationIncidents } from './integration-incidents.js';
import { readOrigin } from './transport.js';
import { configuredAlertBindings, readHertzBeatEventStatus, type HertzBeatEventOptions } from './events-sync.js';

type EventConnection = Pick<TransactionConnection, 'execute'>;
const path = '/api/monitoring/hertzbeat/events';
export const hertzBeatIntegrationIncidentsPath = '/api/monitoring/hertzbeat/integration-incidents';
const invalid = () => new InvestigationStoreError('INVESTIGATION_INPUT_INVALID');
const absent = () => new InvestigationStoreError('INVESTIGATION_NOT_FOUND');
class IntegrationIncidentRouteError extends Error {
  constructor(readonly code: string, readonly statusCode: number) { super(code); this.name = 'IntegrationIncidentRouteError'; }
}
const forbiddenIncident = () => new IntegrationIncidentRouteError('HERTZBEAT_INCIDENT_ACCESS_REQUIRED', 403);
const kinds = ['alert', 'group', 'unmapped'] as const;
const allowedIncidentQueryKeys = new Set(['status', 'limit', 'offset']);
const actorOf = (request: FastifyRequest) => (request as FastifyRequest & { user?: ActorContext }).user;
const maxEventWindowMs = 31 * 86_400_000;
type ScopedEventWindow = EventWindow & ManagedEventResource;

const defaultAccess = { locked: actorContextService.revalidateActorOn.bind(actorContextService), readResource: canReadHertzBeatResource, readScope: canReadHertzBeatResourceScope };

function pageInteger(value: unknown, defaultValue: number, min: number, max: number) {
  if (value === undefined) return defaultValue;
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)$/.test(value)) throw invalid();
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < min || result > max) throw invalid();
  return result;
}

function scopedWindow(query: Record<string, unknown>, kind: EventListKind): ScopedEventWindow | undefined {
  if (query.resource === undefined && query.from === undefined && query.to === undefined) return;
  if (kind !== 'alert' || query.status !== undefined || typeof query.resource !== 'string' || typeof query.from !== 'string' || typeof query.to !== 'string') throw invalid();
  const match = /^(instance|server|network_device):([1-9]\d*)$/.exec(query.resource), id = match ? Number(match[2]) : 0;
  const from = Date.parse(query.from), to = Date.parse(query.to);
  if (!match || !Number.isSafeInteger(id) || !Number.isFinite(from) || !Number.isFinite(to) || from >= to || to - from > maxEventWindowMs) throw invalid();
  return { type: match[1] as ManagedEventResource['type'], id, from, to };
}

export function registerHertzBeatEventRoutes(
  app: FastifyInstance, verify: preHandlerHookHandler,
  options?: HertzBeatEventOptions | (() => Promise<HertzBeatEventOptions | undefined>),
  access = defaultAccess, receipts?: ReceiptConfig, readHistoricalReceipts = false,
  fallbackPool: () => Pool | null = () => dbConnection.getPool(),
): void {
  const resolveOpts = async (): Promise<HertzBeatEventOptions | undefined> => typeof options === 'function' ? options() : options;
  const canReadUnmapped = (actor: ActorContext) => canReadEvent(actor, 'config:manage');
  const canReadPlatform = (actor: ActorContext, live: ActorContext) => canReadEvent(actor, 'config:view') && canReadEvent(live, 'config:view');
  const hasHumanPermission = (ctx: ActorContext, codes: readonly string[]) => {
    if (ctx.principalKind === 'service' || ctx.resourceBoundary) return false;
    const perms = new Set(ctx.permissions);
    return ctx.username.toLowerCase() === 'admin' || ctx.roles.includes('admin') || codes.some((c) => hasPermission(perms, c));
  };
  const hasIntegrationIncidentPermission = (ctx: ActorContext) => hasHumanPermission(ctx, ['config:view', 'alert:view', 'admin:*']);
  const hasTier2Permission = (ctx: ActorContext) => hasHumanPermission(ctx, ['metric:view', 'config:view', 'admin:*']);
  const canReadTier2 = (actor: ActorContext, live: ActorContext) => hasTier2Permission(actor) && hasTier2Permission(live);
  const buildTier2Filter = (bindings: readonly AlertAssociationBinding[], opts: HertzBeatEventOptions): Tier2AlertFilter => ({
    excludedApps: ALLOWED_HERTZBEAT_APPS,
    excludedMonitorIds: [...new Set([...bindings.map((b) => b.binding.monitorId), ...opts.bindings.map((b) => b.monitorId)])],
    excludedRuleIds: [...new Set(bindings.filter((b) => b.kind === 'platform').map((b) => b.ruleId))],
  });

  async function liveActor(actor: ActorContext, kind: EventListKind, conn: EventConnection) {
    const live = await access.locked(conn, actor, actor.requestId, true);
    if (!canReadEvent(live) || (kind === 'unmapped' && !canReadUnmapped(live))) throw absent();
    return live;
  }

  async function visibleBindings(opts: HertzBeatEventOptions, actor: ActorContext, live: ActorContext, conn: EventConnection, window?: ScopedEventWindow) {
    const bindingChecks = new Map<number, Promise<boolean>>();
    const checked = await Promise.all(configuredAlertBindings(opts).map(async (entry) => {
      if (window) { const target = eventResource(entry.binding); if (target.type !== window.type || target.id !== window.id) return; }
      if (entry.kind === 'platform') return canReadPlatform(actor, live) ? entry : undefined;
      const { binding } = entry;
      if (!hasHertzBeatResourceGrant(actor, binding) || !hasHertzBeatResourceGrant(live, binding)) return;
      let readable = bindingChecks.get(binding.monitorId);
      if (!readable) { readable = access.readResource(live, binding, conn); bindingChecks.set(binding.monitorId, readable); }
      return await readable ? entry : undefined;
    }));
    return checked.filter((r) => r !== undefined);
  }

  const sameBindings = (a: readonly { key: Buffer }[], b: readonly { key: Buffer }[]) => a.length === b.length && a.every((r, i) => r.key.equals(b[i].key));

  async function readInTransaction<T>(pool: Pool, read: (conn: EventConnection) => Promise<T>): Promise<T> {
    const conn = await pool.getConnection();
    try {
      await conn.execute('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await conn.beginTransaction();
      const result = await read(eventExecutor(conn));
      await conn.commit();
      return result;
    } catch (error) { await conn.rollback().catch(() => undefined); throw error; } finally { conn.release(); }
  }

  function route(method: 'GET' | 'POST', url: string, handler: (r: FastifyRequest, actor: ActorContext, reply: FastifyReply) => Promise<unknown>) {
    app.route({
      method, url, preHandler: verify, bodyLimit: 1024,
      onRequest: async (_req, reply) => { reply.header('Cache-Control', 'private, no-store'); },
      handler: async (request, reply) => {
        const actor = actorOf(request);
        if (!actor) return reply.code(401).send({ error: 'HERTZBEAT_AUTHENTICATION_REQUIRED' });
        if (!canReadEvent(actor)) return reply.code(403).send({ error: 'HERTZBEAT_ALERT_ACCESS_REQUIRED' });
        try { return await handler(request, actor, reply); }
        catch (error) {
          if (error instanceof InvestigationStoreError) return reply.code(error.statusCode).send({ error: error.code });
          if (error instanceof ActorAuthenticationError) return reply.code(404).send({ error: 'HERTZBEAT_EVENT_NOT_FOUND' });
          request.log.warn({ code: 'HERTZBEAT_EVENT_UNAVAILABLE', requestId: request.id }, 'HertzBeat event request failed');
          return reply.code(503).send({ error: 'HERTZBEAT_EVENT_UNAVAILABLE' });
        }
      },
    });
  }

  route('GET', hertzBeatReceiptsPath, async (request, actor) => {
    const query = request.query as Record<string, unknown>;
    if (Object.keys(query).some((k) => k !== 'offset')) throw invalid();
    const offset = pageInteger(query.offset, 0, 0, 100_000), limit = 25, opts = await resolveOpts();
    if (!opts || (!receipts && !readHistoricalReceipts)) return { enabled: false, items: [], nextOffset: null };
    const pool = opts.pool();
    if (!pool) throw new Error('HERTZBEAT_EVENT_STORE_UNAVAILABLE');
    return readInTransaction(pool, async (conn) => {
      const live = await liveActor(actor, 'alert', conn), allowed = await visibleBindings(opts, actor, live, conn);
      const items = await readVisibleHertzBeatReceipts(conn, opts.sourceId, allowed, offset, limit + 1, receipts?.channelSettings);
      if (!sameBindings(allowed, await visibleBindings(opts, actor, await liveActor(actor, 'alert', conn), conn))) throw absent();
      return { enabled: true, items: items.slice(0, limit), nextOffset: items.length > limit && offset + limit <= 100_000 ? offset + limit : null };
    });
  });

  route('GET', path, async (request, actor) => {
    const query = request.query as Record<string, unknown>;
    if (Object.keys(query).some((k) => !['kind', 'status', 'groupStatus', 'resource', 'from', 'to', 'offset', 'limit'].includes(k))) throw invalid();
    const kind = (query.kind ?? 'alert') as EventListKind;
    if (!kinds.includes(kind)) throw invalid();
    if (kind === 'unmapped' && !canReadUnmapped(actor)) throw absent();
    if (query.status !== undefined && (kind !== 'alert' || (query.status !== 'open' && query.status !== 'resolved'))) throw invalid();
    if (query.groupStatus !== undefined && (kind !== 'group' || (query.groupStatus !== 'open' && query.groupStatus !== 'resolved'))) throw invalid();
    const statusFilter = (query.status ?? query.groupStatus) as HertzBeatAlertListStatus | undefined;
    const window = scopedWindow(query, kind);
    const scope = window && { resourceKind: window.type === 'network_device' ? 'network-device' as const : window.type, resourceId: window.id };
    if (scope && !hasHertzBeatResourceGrant(actor, scope)) throw absent();
    const offset = pageInteger(query.offset, 0, 0, 100_000), limit = pageInteger(query.limit, 50, 1, 50), opts = await resolveOpts();
    if (!opts) return { enabled: false, sourceId: null, upstreamStatus: 'disabled', lastSuccessAt: null, lastCompleteAt: null, scanStatus: 'unavailable' as const, items: [], nextOffset: null, ...(window ? { total: 0 } : {}) };
    const now = opts.now ?? Date.now, sourceUiOrigin = readOrigin(opts.sourceUiOrigin, false), pool = opts.pool();
    if (!pool) throw new Error('HERTZBEAT_EVENT_STORE_UNAVAILABLE');
    const status = await readHertzBeatEventStatus(pool, opts.sourceId, now());
    return readInTransaction(pool, async (conn) => {
      const configured = configuredAlertBindings(opts), live = await liveActor(actor, kind, conn);
      if (scope && !await access.readScope(live, scope, conn)) throw absent();
      const allowed = kind === 'unmapped' ? [] : await visibleBindings(opts, actor, live, conn, window);
      const allowPlatform = canReadPlatform(actor, live), allowTier2 = kind === 'alert' && !window && canReadTier2(actor, live);
      const profiles = await readEventProfiles(conn, opts.sourceId, kind, allowed, configured, now(), status.upstreamStatus === 'fresh', {
        offset, limit: limit + 1, status: statusFilter, window,
        excludedRuleIds: kind === 'unmapped' && !allowPlatform ? configured.filter((b) => b.kind === 'platform').map((b) => b.ruleId) : undefined,
        tier2Filter: allowTier2 ? buildTier2Filter(configured, opts) : undefined,
        excludeTier2Filter: kind === 'unmapped' ? buildTier2Filter(configured, opts) : undefined,
      }, false, sourceUiOrigin);
      const total = window && await countEventWindow(conn, opts.sourceId, allowed, window);
      const items = [];
      for (const profile of profiles.slice(0, limit)) {
        const link = kind !== 'unmapped' && profile.item.investigationBlock !== 'tier2' ? await readLinkedInvestigation(conn, linkKeys(opts.sourceId, profile, actor), live) : undefined;
        items.push(link ? { ...profile.item, investigationId: link.investigationId, investigationStatus: link.status } : profile.item);
      }
      if (kind !== 'unmapped' && items.length) await resolveAlertResourceNames(conn, items);
      const pulse12h = kind === 'alert' && statusFilter === 'open' && !window && offset === 0 && status.upstreamStatus !== 'unavailable'
        ? await readOpenAlertPulse12h(conn, opts.sourceId, allowed, now(), allowTier2 ? buildTier2Filter(configured, opts) : undefined)
        : undefined;
      const final = await liveActor(actor, kind, conn);
      if ((scope && !await access.readScope(final, scope, conn)) || !sameBindings(configured, configuredAlertBindings(opts))
        || (kind !== 'unmapped' && !sameBindings(allowed, await visibleBindings(opts, actor, final, conn, window)))
        || (kind === 'unmapped' && allowPlatform && !canReadPlatform(actor, final)) || (allowTier2 && !canReadTier2(actor, final))
        || (items.some((i) => i.investigationId) && !canReadEvent(final, 'chat:view'))) throw absent();
      return { enabled: true, sourceId: opts.sourceId, ...status, items, nextOffset: profiles.length > limit && offset + limit <= 100_000 ? offset + limit : null, ...(total !== undefined ? { total } : {}), ...(pulse12h ? { pulse12h } : {}) };
    });
  });

  async function eventDetail(request: FastifyRequest, actor: ActorContext) {
    const { kind, id: rawId } = request.params as { kind: EventListKind; id: string };
    if ((kind !== 'alert' && kind !== 'group') || Object.keys(request.query as object).length) throw invalid();
    const id = pageInteger(rawId, 0, 1, Number.MAX_SAFE_INTEGER), opts = await resolveOpts();
    if (!opts) throw absent();
    const now = opts.now ?? Date.now, sourceUiOrigin = readOrigin(opts.sourceUiOrigin, false), pool = opts.pool();
    if (!pool) throw new Error('HERTZBEAT_EVENT_STORE_UNAVAILABLE');
    const status = await readHertzBeatEventStatus(pool, opts.sourceId, now());
    const read = async (conn: EventConnection) => {
      const configured = configuredAlertBindings(opts), live = await liveActor(actor, kind, conn), allowed = await visibleBindings(opts, actor, live, conn);
      const allowTier2 = kind === 'alert' && canReadTier2(actor, live);
      const [profile] = await readEventProfiles(conn, opts.sourceId, kind, allowed, configured, now(), status.upstreamStatus === 'fresh', { id, tier2Filter: allowTier2 ? buildTier2Filter(configured, opts) : undefined }, true, sourceUiOrigin);
      if (!profile) throw absent();
      return { profile, allowed, live, allowTier2 };
    };
    return { read, pool, sourceId: opts.sourceId, opts };
  }

  route('GET', `${path}/:kind/:id`, async (request, actor) => {
    const { read, pool, sourceId } = await eventDetail(request, actor);
    return readInTransaction(pool, async (conn) => {
      const { profile, live, allowed, allowTier2 } = await read(conn);
      const link = profile.item.investigationBlock !== 'tier2' ? await readLinkedInvestigation(conn, linkKeys(sourceId, profile, actor), live) : undefined;
      const members = profile.item.members && await linkGroupMemberInvestigations(conn, sourceId, profile.item.members, live);
      const detailItem = { ...profile.item, ...(members ? { members } : {}), ...(link ? { investigationId: link.investigationId, investigationStatus: link.status } : {}) };
      await resolveAlertResourceNames(conn, [detailItem, ...(detailItem.members ?? [])]);
      const final = await read(conn);
      if (!sameBindings(allowed, final.allowed) || !profile.snapshotKey.equals(final.profile.snapshotKey)
        || (allowTier2 && !final.allowTier2) || ((link || members?.some((m) => m.investigationId)) && !canReadEvent(final.live, 'chat:view'))) throw absent();
      return detailItem;
    });
  });

  app.route({
    method: 'GET', url: hertzBeatIntegrationIncidentsPath, preHandler: verify, bodyLimit: 1024,
    schema: { response: { 200: HertzBeatIntegrationIncidentList, 400: ErrorResponseSchema, 401: ErrorResponseSchema, 403: ErrorResponseSchema, 503: ErrorResponseSchema } },
    onRequest: async (_req, reply) => { reply.header('Cache-Control', 'private, no-store'); },
    handler: async (request, reply) => {
      const actor = actorOf(request);
      if (!actor) return reply.code(401).send({ error: 'HERTZBEAT_AUTHENTICATION_REQUIRED' });
      if (!hasIntegrationIncidentPermission(actor)) return reply.code(403).send({ error: 'HERTZBEAT_INCIDENT_ACCESS_REQUIRED' });
      const query = (request.query ?? {}) as Record<string, unknown>, rawStatus = (query.status ?? 'active') as string;
      if (Object.keys(query).some((k) => !allowedIncidentQueryKeys.has(k) || (query[k] !== undefined && typeof query[k] !== 'string'))
        || !(hertzBeatIntegrationIncidentStatusFilters as readonly string[]).includes(rawStatus)) {
        return reply.code(400).send({ error: 'HERTZBEAT_INCIDENT_QUERY_INVALID' });
      }
      let limit: number, offset: number;
      try { limit = pageInteger(query.limit, 20, 1, 50); offset = pageInteger(query.offset, 0, 0, 100_000); }
      catch { return reply.code(400).send({ error: 'HERTZBEAT_INCIDENT_QUERY_INVALID' }); }
      try {
        const opts = await resolveOpts(), pool = opts?.pool() ?? fallbackPool();
        if (!pool) return reply.code(503).send({ error: 'HERTZBEAT_INCIDENT_STORE_UNAVAILABLE' });
        return await readInTransaction(pool, async (conn) => {
          if (!hasIntegrationIncidentPermission(await access.locked(conn, actor, actor.requestId, true))) throw forbiddenIncident();
          const page = await listIntegrationIncidents(conn, { status: rawStatus as HertzBeatIntegrationIncidentStatusFilter, limit, offset });
          if (!hasIntegrationIncidentPermission(await access.locked(conn, actor, actor.requestId, true))) throw forbiddenIncident();
          return { enabled: Boolean(opts), sourceId: opts?.sourceId ?? null, ...page };
        });
      } catch (error) {
        if (error instanceof ActorAuthenticationError) return reply.code(401).send({ error: 'HERTZBEAT_AUTHENTICATION_REQUIRED' });
        if (error instanceof IntegrationIncidentRouteError) return reply.code(error.statusCode as 400 | 401 | 403 | 503).send({ error: error.code });
        request.log.warn({ code: 'HERTZBEAT_INCIDENT_UNAVAILABLE', requestId: request.id }, 'HertzBeat integration incident request failed');
        return reply.code(503).send({ error: 'HERTZBEAT_INCIDENT_UNAVAILABLE' });
      }
    },
  });

  route('POST', `${path}/:kind/:id/investigation`, async (request, actor, reply) => {
    if (request.body !== undefined && (!request.body || typeof request.body !== 'object' || Array.isArray(request.body) || Object.keys(request.body).length)) throw invalid();
    const { pool, read, opts } = await eventDetail(request, actor);
    const { profile } = await readInTransaction(pool, read);
    return reply.code(202).send(await createHertzBeatEventInvestigation(opts)(actor, profile, async (conn) => (await read(conn)).profile));
  });
}
