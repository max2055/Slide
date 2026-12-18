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
    Type.Literal('instance'),
    Type.Literal('server'),
    Type.Literal('network-device'),
  ]),
}, { additionalProperties: false });

type AuthedRequest = FastifyRequest & { user?: ActorContext };

const ALLOWED_ADOPT_KEYS = new Set([
  'monitorId', 'mode', 'resourceKind', 'resourceId',
  'name', 'environment', 'host', 'port', 'vendor', 'description', 'label', 'site',
]);

async function noStore(_request: FastifyRequest, reply: FastifyReply): Promise<void> {
  reply.header('Cache-Control', 'private, no-store');
}

async function rejectServiceActor(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const actor = (request as AuthedRequest).user;
  if (!actor) {
    await reply.code(401).send({ error: 'ACTOR_REQUIRED' });
    return;
  }
  if (actor.principalKind === 'service' || actor.resourceBoundary) {
    await reply.code(403).send({ error: 'FORBIDDEN' });
  }
}

function requireActor(request: FastifyRequest, reply: FastifyReply): ActorContext | null {
  const actor = (request as AuthedRequest).user;
  if (!actor) {
    void reply.code(401).send({ error: 'ACTOR_REQUIRED' });
    return null;
  }
  if (actor.principalKind === 'service' || actor.resourceBoundary) {
    void reply.code(403).send({ error: 'FORBIDDEN' });
    return null;
  }
  return actor;
}

function parseKind(raw: string): HertzBeatResourceKind | null {
  if (raw === 'instance' || raw === 'server' || raw === 'network-device') return raw;
  return null;
}

function parseId(raw: string): number | null {
  if (!/^[1-9]\d*$/u.test(raw)) return null;
  const num = Number(raw);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

function sendError(reply: FastifyReply, error: unknown) {
  if (error instanceof InventoryActionError) {
    if (error.status >= 500) {
      return reply.code(error.status).send({ error: error.code || 'HERTZBEAT_INVENTORY_UNAVAILABLE' });
    }
    return reply.code(error.status).send({ error: error.code, ...(error.extra ?? {}) });
  }
  return reply.code(503).send({ error: 'HERTZBEAT_INVENTORY_UNAVAILABLE' });
}

export function registerHertzBeatInventoryRoutes(
  app: FastifyInstance,
  verifyToken: preHandlerHookHandler,
  service: Pick<
    ManagedInventoryService,
    'listUnclaimed' | 'getUnclaimedCounts' | 'adoptMonitor' | 'deleteUnclaimedMonitor' | 'syncResource' | 'rebuildResource'
  > = managedInventoryService,
): void {
  app.get('/api/monitoring/hertzbeat/unclaimed', {
    onRequest: noStore,
    preHandler: [verifyToken, rejectServiceActor, requirePermission('instance:manage', 'servers:manage', 'network_devices:manage')],
  }, async (request, reply) => {
    const actor = requireActor(request, reply);
    if (!actor) return;
    const query = (request.query ?? {}) as Record<string, unknown>;
    if (Object.keys(query).some((k) => k !== 'includePaused')) {
      return reply.code(400).send({ error: 'HERTZBEAT_QUERY_INVALID' });
    }
    const includePaused = query.includePaused === 'true';
    try {
      const items = await service.listUnclaimed(actor, { includePaused });
      return reply.send({ items });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get('/api/monitoring/hertzbeat/unclaimed/counts', {
    onRequest: noStore,
    preHandler: [verifyToken, rejectServiceActor, requirePermission('instance:manage', 'servers:manage', 'network_devices:manage')],
    schema: {
      response: {
        200: UnclaimedCountsResponseSchema,
        400: ErrorResponseSchema,
        401: ErrorResponseSchema,
        403: ErrorResponseSchema,
        409: ErrorResponseSchema,
        500: ErrorResponseSchema,
        502: ErrorResponseSchema,
        503: ErrorResponseSchema,
      },
    },
  }, async (request, reply) => {
    const actor = requireActor(request, reply);
    if (!actor) return;
    const query = (request.query ?? {}) as Record<string, unknown>;
    if (Object.keys(query).length > 0) {
      return reply.code(400).send({ error: 'HERTZBEAT_QUERY_INVALID' });
    }
    try {
      return reply.send(await service.getUnclaimedCounts(actor));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.delete<{ Params: { monitorId: string } }>('/api/monitoring/hertzbeat/unclaimed/:monitorId', {
    onRequest: noStore,
    preHandler: [verifyToken, rejectServiceActor, requirePermission('instance:manage', 'servers:manage', 'network_devices:manage')],
    config: { rateLimit: sensitiveOperationRateLimitConfig },
    schema: {
      response: {
        200: DeleteUnclaimedResponseSchema,
        400: ErrorResponseSchema,
        401: ErrorResponseSchema,
        403: ErrorResponseSchema,
        404: ErrorResponseSchema,
        409: ErrorResponseSchema,
        500: ErrorResponseSchema,
        502: ErrorResponseSchema,
        503: ErrorResponseSchema,
      },
    },
  }, async (request, reply) => {
    const actor = requireActor(request, reply);
    if (!actor) return;
    const monitorId = parseId(request.params.monitorId);
    if (!monitorId) {
      return reply.code(400).send({ error: 'MONITOR_ID_INVALID' });
    }
    try {
      return reply.send(await service.deleteUnclaimedMonitor(actor, monitorId, request.ip));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post('/api/monitoring/hertzbeat/adopt', {
    onRequest: noStore,
    bodyLimit: 8_192,
    preHandler: [verifyToken, rejectServiceActor, requirePermission('instance:manage', 'servers:manage', 'network_devices:manage')],
    config: { rateLimit: sensitiveOperationRateLimitConfig },
  }, async (request, reply) => {
    const actor = requireActor(request, reply);
    if (!actor) return;
    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.code(400).send({ error: 'HERTZBEAT_ADOPT_INVALID' });
    }
    for (const key of Object.keys(body as Record<string, unknown>)) {
      if (!ALLOWED_ADOPT_KEYS.has(key)) {
        return reply.code(400).send({ error: 'HERTZBEAT_ADOPT_INVALID' });
      }
    }
    try {
      const result = await service.adoptMonitor(actor, body as AdoptMonitorInput, request.ip);
      return reply.send(result);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post<{ Params: { kind: string; id: string } }>('/api/monitoring/hertzbeat/resources/:kind/:id/sync', {
    onRequest: noStore,
    bodyLimit: 1_024,
    preHandler: [verifyToken, rejectServiceActor, requirePermission('instance:update', 'instance:manage', 'servers:manage', 'network_devices:manage')],
    config: { rateLimit: sensitiveOperationRateLimitConfig },
  }, async (request, reply) => {
    const actor = requireActor(request, reply);
    if (!actor) return;
    const kind = parseKind(request.params.kind);
    const id = parseId(request.params.id);
    if (!kind || !id) return reply.code(400).send({ error: 'RESOURCE_TARGET_INVALID' });
    try {
      return reply.send(await service.syncResource(actor, kind, id));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post<{ Params: { kind: string; id: string } }>('/api/monitoring/hertzbeat/resources/:kind/:id/rebuild', {
    onRequest: noStore,
    bodyLimit: 1_024,
    preHandler: [verifyToken, rejectServiceActor, requirePermission('instance:update', 'instance:manage', 'servers:manage', 'network_devices:manage')],
    config: { rateLimit: sensitiveOperationRateLimitConfig },
  }, async (request, reply) => {
    const actor = requireActor(request, reply);
    if (!actor) return;
    const kind = parseKind(request.params.kind);
    const id = parseId(request.params.id);
    if (!kind || !id) return reply.code(400).send({ error: 'RESOURCE_TARGET_INVALID' });
    try {
      return reply.send(await service.rebuildResource(actor, kind, id));
    } catch (error) {
      return sendError(reply, error);
    }
  });
}
