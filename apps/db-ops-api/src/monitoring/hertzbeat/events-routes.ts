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
import { canReadEvent, countEventWindow, eventExecutor, eventResource, linkGroupMemberInvestigations, linkKeys, readEventProfiles, readLinkedInvestigation, type EventListKind, type EventWindow, type ManagedEventResource, type Tier2AlertFilter } from './events-read.js';
import type { AlertRuleBinding } from './events-source.js';
import { createHertzBeatEventInvestigation } from './events-investigations.js';
import {
  HertzBeatIntegrationIncidentList,
  hertzBeatIntegrationIncidentStatusFilters,
  type HertzBeatAlertListStatus,
  type HertzBeatIntegrationIncidentStatusFilter,
} from './events-contract.js';
import { listIntegrationIncidents } from './integration-incidents.js';
import { readOrigin } from './transport.js';
import { configuredRules, readHertzBeatEventStatus, type HertzBeatEventOptions } from './events-sync.js';

type EventConnection = Pick<TransactionConnection, 'execute'>;
const path = '/api/monitoring/hertzbeat/events';
export const hertzBeatIntegrationIncidentsPath = '/api/monitoring/hertzbeat/integration-incidents';
const invalid = () => new InvestigationStoreError('INVESTIGATION_INPUT_INVALID');
const absent = () => new InvestigationStoreError('INVESTIGATION_NOT_FOUND');
class IntegrationIncidentRouteError extends Error {
  constructor(readonly code: string, readonly statusCode: number) {
    super(code);
    this.name = 'IntegrationIncidentRouteError';
  }
}
const forbiddenIncident = () => new IntegrationIncidentRouteError('HERTZBEAT_INCIDENT_ACCESS_REQUIRED', 403);
const kinds = ['alert', 'group', 'unmapped'] as const;
const allowedIncidentQueryKeys = new Set(['status', 'limit', 'offset']);
const actorOf = (request: FastifyRequest) => (request as FastifyRequest & { user?: ActorContext }).user;
const maxEventWindowMs = 31 * 86_400_000;
type ScopedEventWindow = EventWindow & ManagedEventResource;

const defaultAccess = { locked: actorContextService.revalidateActorOn.bind(actorContextService), readResource: canReadHertzBeatResource,
  readScope: canReadHertzBeatResourceScope };

function pageInteger(value: unknown, defaultValue: number, min: number, max: number) {
  if (value === undefined) return defaultValue;
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)$/.test(value)) throw invalid();
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < min || result > max) throw invalid();
  return result;
}

function scopedWindow(query: Record<string, unknown>, kind: EventListKind): ScopedEventWindow | undefined {
  if (query.resource === undefined && query.from === undefined && query.to === undefined) return;
  if (kind !== 'alert' || query.status !== undefined || typeof query.resource !== 'string'
    || typeof query.from !== 'string' || typeof query.to !== 'string') throw invalid();
  const match = /^(instance|server|network_device):([1-9]\d*)$/.exec(query.resource);
  const id = match ? Number(match[2]) : 0;
  const from = Date.parse(query.from);
  const to = Date.parse(query.to);
  if (!match || !Number.isSafeInteger(id) || !Number.isFinite(from) || !Number.isFinite(to)
    || from >= to || to - from > maxEventWindowMs) throw invalid();
  return { type: match[1] as ManagedEventResource['type'], id, from, to };
}

export function registerHertzBeatEventRoutes(app: FastifyInstance, verify: preHandlerHookHandler,
  options?: HertzBeatEventOptions | (() => Promise<HertzBeatEventOptions | undefined>),
  access = defaultAccess, receipts?: ReceiptConfig, readHistoricalReceipts = false,
  fallbackPool: () => Pool | null = () => dbConnection.getPool()): void {
  const resolveOpts = async (): Promise<HertzBeatEventOptions | undefined> =>
    typeof options === 'function' ? options() : options;
  const canReadUnmapped = (actor: ActorContext) => canReadEvent(actor, 'config:manage');
  const canReadPlatform = (actor: ActorContext, live: ActorContext) =>
    canReadEvent(actor, 'config:view') && canReadEvent(live, 'config:view');
  const hasIntegrationIncidentPermission = (ctx: ActorContext) => {
    if (ctx.principalKind === 'service' || ctx.resourceBoundary) return false;
    const perms = new Set(ctx.permissions);
    return ctx.username.toLowerCase() === 'admin'
      || ctx.roles.includes('admin')
      || ['config:view', 'alert:view', 'admin:*'].some((code) => hasPermission(perms, code));
  };
  const hasTier2Permission = (ctx: ActorContext) => {
    if (ctx.principalKind === 'service' || ctx.resourceBoundary) return false;
    const perms = new Set(ctx.permissions);
    return ctx.username.toLowerCase() === 'admin'
      || ctx.roles.includes('admin')
      || ['metric:view', 'config:view', 'admin:*'].some((code) => hasPermission(perms, code));
  };
  const canReadTier2 = (actor: ActorContext, live: ActorContext) =>
    hasTier2Permission(actor) && hasTier2Permission(live);
  const buildTier2Filter = (
    rules: readonly AlertRuleBinding[],
    opts: HertzBeatEventOptions,
  ): Tier2AlertFilter => ({
    excludedApps: ALLOWED_HERTZBEAT_APPS,
    excludedMonitorIds: [...new Set([
      ...rules.filter((rule) => rule.binding.resourceKind === 'platform').map((rule) => rule.binding.monitorId),
      ...opts.bindings.map((binding) => binding.monitorId),
    ])],
    excludedRuleIds: [...new Set(rules.map((rule) => rule.ruleId))],
  });

  async function liveActor(actor: ActorContext, kind: EventListKind, connection: EventConnection) {
    const live = await access.locked(connection, actor, actor.requestId, true);
    if (!canReadEvent(live) || kind === 'unmapped' && !canReadUnmapped(live)) throw absent();
    return live;
  }

  async function visibleRules(
    opts: HertzBeatEventOptions,
    actor: ActorContext,
    live: ActorContext,
    connection: EventConnection,
    window?: ScopedEventWindow,
  ) {
    // No SQL resource lookup for disallowed bindings. A changed grant cannot
    // be introduced mid-request even if it is broader than the verified caller.
    const bindingChecks = new Map<number, Promise<boolean>>();
    const rules = await configuredRules(opts, connection);
    const checked = await Promise.all(rules.map(async rule => {
      const { binding } = rule;
      if (window) {
        const target = eventResource(binding);
        if (target.type !== window.type || target.id !== window.id) return;
      }
      if (binding.resourceKind === 'platform') {
        if (canReadPlatform(actor, live)) return rule;
        return;
      }
      if (!hasHertzBeatResourceGrant(actor, binding) || !hasHertzBeatResourceGrant(live, binding)) return;
      let readable = bindingChecks.get(binding.monitorId);
      if (!readable) {
        readable = access.readResource(live, binding, connection);
        bindingChecks.set(binding.monitorId, readable);
      }
      if (await readable) return rule;
    }));
    return checked.filter(rule => rule !== undefined);
  }

  const sameRules = (first: readonly { key: Buffer }[], second: readonly { key: Buffer }[]) =>
    first.length === second.length && first.every((rule, index) => rule.key.equals(second[index].key));

  async function readInTransaction<T>(pool: Pool, read: (connection: EventConnection) => Promise<T>): Promise<T> {
    const connection = await pool.getConnection();
    try {
      await connection.execute('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await connection.beginTransaction();
      const result = await read(eventExecutor(connection));
      await connection.commit();
      return result;
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      throw error;
    } finally {
      connection.release();
    }
  }

  function route(method: 'GET' | 'POST', url: string,
    handler: (r: FastifyRequest, actor: ActorContext, reply: FastifyReply) => Promise<unknown>) {
    app.route({
      method, url, preHandler: verify, bodyLimit: 1024,
      onRequest: async (_request, reply) => { reply.header('Cache-Control', 'private, no-store'); },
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
    if (Object.keys(query).some(key => key !== 'offset')) throw invalid();
    const offset = pageInteger(query.offset, 0, 0, 100_000);
    const limit = 25;
    const opts = await resolveOpts();
    if (!opts || (!receipts && !readHistoricalReceipts)) return { enabled: false, items: [], nextOffset: null };
    const pool = opts.pool();
    if (!pool) throw new Error('HERTZBEAT_EVENT_STORE_UNAVAILABLE');
    return readInTransaction(pool, async connection => {
      const live = await liveActor(actor, 'alert', connection);
      const allowed = await visibleRules(opts, actor, live, connection);
      const items = await readVisibleHertzBeatReceipts(connection, opts.sourceId, allowed, offset, limit + 1, receipts?.channelSettings);
      const final = await liveActor(actor, 'alert', connection);
      if (!sameRules(allowed, await visibleRules(opts, actor, final, connection))) throw absent();
      return { enabled: true, items: items.slice(0, limit), nextOffset: items.length > limit && offset + limit <= 100_000 ? offset + limit : null };
    });
  });

  route('GET', path, async (request, actor) => {
    const query = request.query as Record<string, unknown>;
    if (Object.keys(query).some(key => !['kind', 'status', 'groupStatus', 'resource', 'from', 'to', 'offset', 'limit'].includes(key))) throw invalid();
    const kind = (query.kind ?? 'alert') as EventListKind;
    if (!kinds.includes(kind)) throw invalid();
    if (kind === 'unmapped' && !canReadUnmapped(actor)) throw absent();
    if (query.status !== undefined && (kind !== 'alert' || query.status !== 'open' && query.status !== 'resolved')) throw invalid();
    if (query.groupStatus !== undefined && (kind !== 'group' || query.groupStatus !== 'open' && query.groupStatus !== 'resolved')) throw invalid();
    const statusFilter = (query.status ?? query.groupStatus) as HertzBeatAlertListStatus | undefined;
    const window = scopedWindow(query, kind);
    const scope = window && { resourceKind: window.type === 'network_device' ? 'network-device' as const : window.type, resourceId: window.id };
    if (scope && !hasHertzBeatResourceGrant(actor, scope)) throw absent();
    const offset = pageInteger(query.offset, 0, 0, 100_000);
    const limit = pageInteger(query.limit, 50, 1, 50);
    const opts = await resolveOpts();
    if (!opts) return { enabled: false, sourceId: null, upstreamStatus: 'disabled', lastSuccessAt: null,
      lastCompleteAt: null, scanStatus: 'unavailable' as const, items: [], nextOffset: null,
      ...(window ? { total: 0 } : {}) };
    const now = opts.now ?? Date.now;
    const sourceUiOrigin = readOrigin(opts.sourceUiOrigin, false);
    const pool = opts.pool();
    if (!pool) throw new Error('HERTZBEAT_EVENT_STORE_UNAVAILABLE');
    const status = await readHertzBeatEventStatus(pool, opts.sourceId, now());
    return readInTransaction(pool, async connection => {
      const rules = await configuredRules(opts, connection);
      const platformRuleIds = rules.filter(rule => rule.binding.resourceKind === 'platform').map(rule => rule.ruleId);
      const live = await liveActor(actor, kind, connection);
      if (scope && !await access.readScope(live, scope, connection)) throw absent();
      const allowed = kind === 'unmapped' ? [] : await visibleRules(opts, actor, live, connection, window);
      const allowPlatform = canReadPlatform(actor, live);
      const allowTier2 = kind === 'alert' && !window && canReadTier2(actor, live);
      const tier2Filter = allowTier2 ? buildTier2Filter(rules, opts) : undefined;
      const excludeTier2Filter = kind === 'unmapped' ? buildTier2Filter(rules, opts) : undefined;
      const excludedRuleIds = kind === 'unmapped' && !allowPlatform ? platformRuleIds : undefined;
      const profiles = await readEventProfiles(connection, opts.sourceId, kind, allowed, rules, now(),
        status.upstreamStatus === 'fresh', { offset, limit: limit + 1, status: statusFilter, window, excludedRuleIds, tier2Filter, excludeTier2Filter },
        false, sourceUiOrigin);
      const total = window && await countEventWindow(connection, opts.sourceId, allowed, window);
      const items = [];
      for (const profile of profiles.slice(0, limit)) {
        const link = kind !== 'unmapped' && profile.item.investigationBlock !== 'tier2'
          ? await readLinkedInvestigation(connection, linkKeys(opts.sourceId, profile, actor), live)
          : undefined;
        items.push(link ? { ...profile.item, investigationId: link.investigationId, investigationStatus: link.status } : profile.item);
      }
      const final = await liveActor(actor, kind, connection);
      if (scope && !await access.readScope(final, scope, connection)
        || !sameRules(rules, await configuredRules(opts, connection))
        || kind !== 'unmapped' && !sameRules(allowed, await visibleRules(opts, actor, final, connection, window))
        || kind === 'unmapped' && allowPlatform && !canReadPlatform(actor, final)
        || allowTier2 && !canReadTier2(actor, final)
        || items.some(item => item.investigationId) && !canReadEvent(final, 'chat:view')) throw absent();
      return { enabled: true, sourceId: opts.sourceId, ...status, items,
        nextOffset: profiles.length > limit && offset + limit <= 100_000 ? offset + limit : null,
        ...(total !== undefined ? { total } : {}) };
    });
  });

  async function eventDetail(request: FastifyRequest, actor: ActorContext) {
    const { kind, id: rawId } = request.params as { kind: EventListKind; id: string };
    if (kind !== 'alert' && kind !== 'group' || Object.keys(request.query as object).length) throw invalid();
    const id = pageInteger(rawId, 0, 1, Number.MAX_SAFE_INTEGER);
    const opts = await resolveOpts();
    if (!opts) throw absent();
    const now = opts.now ?? Date.now;
    const sourceUiOrigin = readOrigin(opts.sourceUiOrigin, false);
    const pool = opts.pool();
    if (!pool) throw new Error('HERTZBEAT_EVENT_STORE_UNAVAILABLE');
    const status = await readHertzBeatEventStatus(pool, opts.sourceId, now());
    async function read(connection: EventConnection) {
      const rules = await configuredRules(opts!, connection);
      const live = await liveActor(actor, kind, connection);
      const allowed = await visibleRules(opts!, actor, live, connection);
      const allowTier2 = kind === 'alert' && canReadTier2(actor, live);
      const tier2Filter = allowTier2 ? buildTier2Filter(rules, opts!) : undefined;
      const [profile] = await readEventProfiles(connection, opts!.sourceId, kind, allowed, rules, now(),
        status.upstreamStatus === 'fresh', { id, tier2Filter }, true, sourceUiOrigin);
      if (!profile) throw absent();
      return { profile, allowed, live, allowTier2 };
    }
    return { read, pool, sourceId: opts.sourceId, opts };
  }

  route('GET', `${path}/:kind/:id`, async (request, actor) => {
    const { read, pool, sourceId } = await eventDetail(request, actor);
    return readInTransaction(pool, async connection => {
      const { profile, live, allowed, allowTier2 } = await read(connection);
      const link = profile.item.investigationBlock !== 'tier2'
        ? await readLinkedInvestigation(connection, linkKeys(sourceId, profile, actor), live)
        : undefined;
      const members = profile.item.members && await linkGroupMemberInvestigations(connection, sourceId, profile.item.members, live);
      const final = await read(connection);
      if (!sameRules(allowed, final.allowed) || !profile.snapshotKey.equals(final.profile.snapshotKey)
        || (allowTier2 && !final.allowTier2)
        || (link || members?.some(member => member.investigationId)) && !canReadEvent(final.live, 'chat:view')) throw absent();
      return { ...profile.item, ...(members ? { members } : {}),
        ...(link ? { investigationId: link.investigationId, investigationStatus: link.status } : {}) };
    });
  });

  app.route({
    method: 'GET',
    url: hertzBeatIntegrationIncidentsPath,
    preHandler: verify,
    bodyLimit: 1024,
    schema: {
      response: {
        200: HertzBeatIntegrationIncidentList,
        400: ErrorResponseSchema,
        401: ErrorResponseSchema,
        403: ErrorResponseSchema,
        503: ErrorResponseSchema,
      },
    },
    onRequest: async (_request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
    },
    handler: async (request, reply) => {
      const actor = actorOf(request);
      if (!actor) return reply.code(401).send({ error: 'HERTZBEAT_AUTHENTICATION_REQUIRED' });
      if (!hasIntegrationIncidentPermission(actor)) {
        return reply.code(403).send({ error: 'HERTZBEAT_INCIDENT_ACCESS_REQUIRED' });
      }
      const query = (request.query ?? {}) as Record<string, unknown>;
      for (const key of Object.keys(query)) {
        if (!allowedIncidentQueryKeys.has(key)) {
          return reply.code(400).send({ error: 'HERTZBEAT_INCIDENT_QUERY_INVALID' });
        }
        if (query[key] !== undefined && typeof query[key] !== 'string') {
          return reply.code(400).send({ error: 'HERTZBEAT_INCIDENT_QUERY_INVALID' });
        }
      }
      const rawStatus = (query.status ?? 'active') as string;
      if (!(hertzBeatIntegrationIncidentStatusFilters as readonly string[]).includes(rawStatus)) {
        return reply.code(400).send({ error: 'HERTZBEAT_INCIDENT_QUERY_INVALID' });
      }
      const statusFilter = rawStatus as HertzBeatIntegrationIncidentStatusFilter;
      let limit: number;
      let offset: number;
      try {
        limit = pageInteger(query.limit, 20, 1, 50);
        offset = pageInteger(query.offset, 0, 0, 100_000);
      } catch {
        return reply.code(400).send({ error: 'HERTZBEAT_INCIDENT_QUERY_INVALID' });
      }
      try {
        const opts = await resolveOpts();
        const pool = opts?.pool() ?? fallbackPool();
        if (!pool) return reply.code(503).send({ error: 'HERTZBEAT_INCIDENT_STORE_UNAVAILABLE' });
        return await readInTransaction(pool, async (connection) => {
          const live = await access.locked(connection, actor, actor.requestId, true);
          if (!hasIntegrationIncidentPermission(live)) throw forbiddenIncident();
          const page = await listIntegrationIncidents(connection, {
            status: statusFilter,
            limit,
            offset,
          });
          const final = await access.locked(connection, actor, actor.requestId, true);
          if (!hasIntegrationIncidentPermission(final)) throw forbiddenIncident();
          return {
            enabled: Boolean(opts),
            sourceId: opts?.sourceId ?? null,
            activeCount: page.activeCount,
            resolvedCount: page.resolvedCount,
            total: page.total,
            items: page.items,
            nextOffset: page.nextOffset,
          };
        });
      } catch (error) {
        if (error instanceof ActorAuthenticationError) {
          return reply.code(401).send({ error: 'HERTZBEAT_AUTHENTICATION_REQUIRED' });
        }
        if (error instanceof IntegrationIncidentRouteError) {
          return reply.code(error.statusCode as 400 | 401 | 403 | 503).send({ error: error.code });
        }
        request.log.warn(
          { code: 'HERTZBEAT_INCIDENT_UNAVAILABLE', requestId: request.id },
          'HertzBeat integration incident request failed',
        );
        return reply.code(503).send({ error: 'HERTZBEAT_INCIDENT_UNAVAILABLE' });
      }
    },
  });

  route('POST', `${path}/:kind/:id/investigation`, async (request, actor, reply) => {
    if (request.body !== undefined && (!request.body || typeof request.body !== 'object'
      || Array.isArray(request.body) || Object.keys(request.body).length)) throw invalid();
    const { pool, read, opts } = await eventDetail(request, actor);
    const launch = createHertzBeatEventInvestigation(opts);
    const { profile } = await readInTransaction(pool, read);
    const result = await launch(actor, profile, async connection => (await read(connection)).profile);
    return reply.code(202).send(result);
  });
}
