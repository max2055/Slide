import { Type } from '@sinclair/typebox';
import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import type { ActorContext } from '../../auth/actor-context.js';
import { requirePermission } from '../../auth/require-permission.js';
import { ErrorResponseSchema } from '../../contracts/public-api.js';
import { sensitiveOperationRateLimitConfig } from '../../security/http-security.js';
import type { HertzBeatResourceKind } from './bindings.js';
import {
  InventoryActionError,
  managedInventoryService,
  type AdoptMonitorInput,
  type ManagedInventoryService,
} from './inventory-service.js';
import { noStore, rejectServiceActor, type AuthedRequest } from './route-guards.js';

const UnclaimedKindCountSchema = Type.Object({
  total: Type.Integer({ minimum: 0 }),
  paused: Type.Integer({ minimum: 0 }),
}, { additionalProperties: false });

const UnclaimedCountsResponseSchema = Type.Object({
  instance: Type.Optional(UnclaimedKindCountSchema),
  server: Type.Optional(UnclaimedKindCountSchema),
  'network-device': Type.Optional(UnclaimedKindCountSchema),
}, { additionalProperties: false });

const DeleteUnclaimedResponseSchema = Type.Object({
  deleted: Type.Literal(true),
  monitorId: Type.Integer({ minimum: 1 }),
  app: Type.String(),
  resourceKind: Type.Union([
    Type.Literal('instance'), Type.Literal('server'), Type.Literal('network-device'),
  ]),
}, { additionalProperties: false });

const BASE_ERROR_RESPONSES = {
  400: ErrorResponseSchema, 401: ErrorResponseSchema, 403: ErrorResponseSchema,
  409: ErrorResponseSchema, 500: ErrorResponseSchema, 502: ErrorResponseSchema, 503: ErrorResponseSchema,
};

const ALLOWED_ADOPT_KEYS = new Set([
  'monitorId', 'mode', 'resourceKind', 'resourceId',
  'name', 'environment', 'host', 'port', 'vendor', 'description', 'label', 'site',
]);

function requireActor(request: FastifyRequest, reply: FastifyReply): ActorContext | null {
  const actor = (request as AuthedRequest).user;
  if (!actor) { void reply.code(401).send({ error: 'ACTOR_REQUIRED' }); return null; }
  if (actor.principalKind === 'service' || actor.resourceBoundary) {
    void reply.code(403).send({ error: 'FORBIDDEN' });
    return null;
  }
  return actor;
}

const parseKind = (raw: string): HertzBeatResourceKind | null =>
  raw === 'instance' || raw === 'server' || raw === 'network-device' ? raw : null;

function parseId(raw: string): number | null {
  if (!/^[1-9]\d*$/u.test(raw)) return null;
  const num = Number(raw);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

function sendError(reply: FastifyReply, error: unknown) {
  if (error instanceof InventoryActionError) {
    return error.status >= 500
      ? reply.code(error.status).send({ error: error.code || 'HERTZBEAT_INVENTORY_UNAVAILABLE' })
      : reply.code(error.status).send({ error: error.code, ...(error.extra ?? {}) });
  }
  return reply.code(503).send({ error: 'HERTZBEAT_INVENTORY_UNAVAILABLE' });
}

async function handleAuthed(
  request: FastifyRequest, reply: FastifyReply, fn: (actor: ActorContext) => Promise<unknown>,
) {
  const actor = requireActor(request, reply);
  if (!actor) return;
  try {
    const out = await fn(actor);
    return reply.sent ? undefined : reply.send(out);
  } catch (error) {
    return sendError(reply, error);
  }
}

export function registerHertzBeatInventoryRoutes(
  app: FastifyInstance,
  verifyToken: preHandlerHookHandler,
  service: Pick<
    ManagedInventoryService,
    'listUnclaimed' | 'getUnclaimedCounts' | 'adoptMonitor' | 'deleteUnclaimedMonitor' | 'syncResource' | 'rebuildResource'
  > = managedInventoryService,
): void {
  const managePre = [verifyToken, rejectServiceActor, requirePermission('instance:manage', 'servers:manage', 'network_devices:manage')];
  const resourcePre = [verifyToken, rejectServiceActor, requirePermission('instance:update', 'instance:manage', 'servers:manage', 'network_devices:manage')];
  const sensitiveCfg = { rateLimit: sensitiveOperationRateLimitConfig };

  app.get('/api/monitoring/hertzbeat/unclaimed', { onRequest: noStore, preHandler: managePre }, (request, reply) =>
    handleAuthed(request, reply, async (actor) => {
      const query = (request.query ?? {}) as Record<string, unknown>;
      if (Object.keys(query).some((k) => k !== 'includePaused')) return reply.code(400).send({ error: 'HERTZBEAT_QUERY_INVALID' });
      return { items: await service.listUnclaimed(actor, { includePaused: query.includePaused === 'true' }) };
    }));

  app.get('/api/monitoring/hertzbeat/unclaimed/counts', {
    onRequest: noStore, preHandler: managePre,
    schema: { response: { 200: UnclaimedCountsResponseSchema, ...BASE_ERROR_RESPONSES } },
  }, (request, reply) => handleAuthed(request, reply, (actor) => {
    if (Object.keys((request.query ?? {}) as Record<string, unknown>).length > 0) {
      return Promise.resolve(reply.code(400).send({ error: 'HERTZBEAT_QUERY_INVALID' }));
    }
    return service.getUnclaimedCounts(actor);
  }));

  app.delete<{ Params: { monitorId: string } }>('/api/monitoring/hertzbeat/unclaimed/:monitorId', {
    onRequest: noStore, preHandler: managePre, config: sensitiveCfg,
    schema: { response: { 200: DeleteUnclaimedResponseSchema, 404: ErrorResponseSchema, ...BASE_ERROR_RESPONSES } },
  }, (request, reply) => handleAuthed(request, reply, (actor) => {
    const monitorId = parseId(request.params.monitorId);
    if (!monitorId) return Promise.resolve(reply.code(400).send({ error: 'MONITOR_ID_INVALID' }));
    return service.deleteUnclaimedMonitor(actor, monitorId, request.ip);
  }));

  app.post('/api/monitoring/hertzbeat/adopt', {
    onRequest: noStore, bodyLimit: 8_192, preHandler: managePre, config: sensitiveCfg,
  }, (request, reply) => handleAuthed(request, reply, (actor) => {
    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body as Record<string, unknown>).some((key) => !ALLOWED_ADOPT_KEYS.has(key))) {
      return Promise.resolve(reply.code(400).send({ error: 'HERTZBEAT_ADOPT_INVALID' }));
    }
    return service.adoptMonitor(actor, body as AdoptMonitorInput, request.ip);
  }));

  for (const [action, method] of [['sync', 'syncResource'], ['rebuild', 'rebuildResource']] as const) {
    app.post<{ Params: { kind: string; id: string } }>(`/api/monitoring/hertzbeat/resources/:kind/:id/${action}`, {
      onRequest: noStore, bodyLimit: 1_024, preHandler: resourcePre, config: sensitiveCfg,
    }, (request, reply) => handleAuthed(request, reply, (actor) => {
      const kind = parseKind(request.params.kind);
      const id = parseId(request.params.id);
      if (!kind || !id) return Promise.resolve(reply.code(400).send({ error: 'RESOURCE_TARGET_INVALID' }));
      return service[method](actor, kind, id);
    }));
  }
}
