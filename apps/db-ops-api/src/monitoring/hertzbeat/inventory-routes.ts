import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import type { ActorContext } from '../../auth/actor-context.js';
import { requirePermission } from '../../auth/require-permission.js';
import { sensitiveOperationRateLimitConfig } from '../../security/http-security.js';
import type { HertzBeatResourceKind } from './bindings.js';
import {
  InventoryActionError,
  managedInventoryService,
  type AdoptMonitorInput,
  type ManagedInventoryService,
} from './inventory-service.js';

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
    return reply.code(error.status).send({ error: error.code, ...(error.extra ?? {}) });
  }
  return reply.code(503).send({ error: 'HERTZBEAT_INVENTORY_UNAVAILABLE' });
}

export function registerHertzBeatInventoryRoutes(
  app: FastifyInstance,
  verifyToken: preHandlerHookHandler,
  service: Pick<ManagedInventoryService, 'listUnclaimed' | 'adoptMonitor' | 'syncResource' | 'rebuildResource'> = managedInventoryService,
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
