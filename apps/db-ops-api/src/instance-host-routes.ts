import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import { Value } from '@sinclair/typebox/value';
import type { ActorContext } from './auth/actor-context.js';
import {
  ErrorResponseSchema, HostedInstancesResponseSchema, InstanceHostEvidenceResponseSchema, InstanceHostsResponseSchema,
  OkResponseSchema, ReplaceInstanceHostsBodySchema, ReplaceInstanceHostsResponseSchema, type ReplaceInstanceHostsBody,
} from './contracts/public-api.js';
import type { InstanceHostService } from './resources/instance-host-service.js';
import type { InstanceDiagnosticContextService } from './instance-diagnostic-context-service.js';
import { expensiveOperationRateLimitConfig } from './security/http-security.js';

export interface InstanceHostRouteDependencies {
  verifyToken: preHandlerHookHandler;
  service: Pick<InstanceHostService, 'listHosts' | 'replaceHosts' | 'unlinkHost' | 'listInstances'>;
  serverLookup: { getServerById(id: number): Promise<unknown | null> };
  evidenceService: Pick<InstanceDiagnosticContextService, 'collect'>;
}

const errorResponses = { 400: ErrorResponseSchema, 401: ErrorResponseSchema, 404: ErrorResponseSchema, 500: ErrorResponseSchema };
const evidenceErrorResponses = { ...errorResponses, 403: ErrorResponseSchema };
const BAD_REQUEST_ERRORS = new Set(['RESOURCE_REF_INVALID', 'INSTANCE_HOST_PAYLOAD_INVALID', 'INSTANCE_HOST_LIMIT', 'INSTANCE_HOST_DUPLICATE', 'INSTANCE_HOST_ROLE_INVALID', 'INSTANCE_HOST_NOTES_INVALID', 'SERVER_NOT_FOUND']);

function authenticatedActor(req: { user?: ActorContext }): ActorContext {
  if (!req.user) throw new Error('AUTHENTICATION_REQUIRED');
  return req.user;
}

function parsePositiveRouteId(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^[1-9]\d*$/.test(v) ? Number(v) : Number.NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

const serializeRel = <T extends { validFrom: Date }>(rel: T): Omit<T, 'validFrom'> & { validFrom: string } => ({ ...rel, validFrom: rel.validFrom.toISOString() });

function sendHostError(reply: any, error: unknown, fallback = 'INSTANCE_HOST_OPERATION_FAILED') {
  const reason = error instanceof Error ? error.message : '';
  if (reason === 'RESOURCE_FORBIDDEN' || reason === 'INSTANCE_NOT_FOUND') return reply.code(404).send({ error: reason });
  if (fallback === 'INSTANCE_HOST_OPERATION_FAILED' ? BAD_REQUEST_ERRORS.has(reason) : reason === 'RESOURCE_REF_INVALID') return reply.code(400).send({ error: reason });
  return reply.code(500).send({ error: fallback });
}

const requireInstanceView: preHandlerHookHandler = async (req, reply) => {
  const actor = (req as { user?: ActorContext }).user;
  if (!actor) return reply.code(401).send({ error: 'AUTHENTICATION_REQUIRED' });
  const perms = new Set(actor.permissions);
  if (!perms.has('*') && !perms.has('instance:*') && !perms.has('*:view') && !perms.has('instance:view')) return reply.code(403).send({ error: 'RESOURCE_FORBIDDEN' });
};

export async function registerInstanceHostRoutes(fastify: FastifyInstance, deps: InstanceHostRouteDependencies): Promise<void> {
  fastify.get('/api/database/instances/:id/host-evidence', {
    config: { rateLimit: expensiveOperationRateLimitConfig },
    preHandler: [deps.verifyToken, requireInstanceView],
    schema: { response: { 200: InstanceHostEvidenceResponseSchema, ...evidenceErrorResponses } },
  }, async (req, reply) => {
    try {
      const id = parsePositiveRouteId((req.params as { id: string }).id);
      if (id === null) return reply.code(400).send({ error: 'RESOURCE_REF_INVALID' });
      return reply.send(await deps.evidenceService.collect(authenticatedActor(req as any), id));
    } catch (err) { return sendHostError(reply, err, 'HOST_EVIDENCE_COLLECTION_FAILED'); }
  });

  fastify.get('/api/database/instances/:id/hosts', {
    preHandler: [deps.verifyToken],
    schema: { response: { 200: InstanceHostsResponseSchema, ...errorResponses } },
  }, async (req, reply) => {
    try {
      const id = parsePositiveRouteId((req.params as { id: string }).id);
      if (id === null) return reply.code(400).send({ error: 'RESOURCE_REF_INVALID' });
      return reply.send({ hosts: (await deps.service.listHosts(authenticatedActor(req as any), id)).map(serializeRel) });
    } catch (err) { return sendHostError(reply, err); }
  });

  fastify.put('/api/database/instances/:id/hosts', {
    preHandler: [deps.verifyToken, async (req, reply) => { if (!Value.Check(ReplaceInstanceHostsBodySchema, req.body)) return reply.code(400).send({ error: 'INSTANCE_HOST_PAYLOAD_INVALID' }); }],
    schema: { response: { 200: ReplaceInstanceHostsResponseSchema, ...errorResponses } },
  }, async (req, reply) => {
    try {
      const id = parsePositiveRouteId((req.params as { id: string }).id);
      if (id === null) return reply.code(400).send({ error: 'RESOURCE_REF_INVALID' });
      const hosts = await deps.service.replaceHosts(authenticatedActor(req as any), id, (req.body as ReplaceInstanceHostsBody).hosts);
      return reply.send({ ok: true, hosts: hosts.map(serializeRel) });
    } catch (err) { return sendHostError(reply, err); }
  });

  fastify.delete('/api/database/instances/:id/hosts/:serverId', {
    preHandler: [deps.verifyToken],
    schema: { response: { 200: OkResponseSchema, ...errorResponses } },
  }, async (req, reply) => {
    try {
      const p = req.params as { id: string; serverId: string };
      const id = parsePositiveRouteId(p.id), serverId = parsePositiveRouteId(p.serverId);
      if (id === null || serverId === null) return reply.code(400).send({ error: 'RESOURCE_REF_INVALID' });
      const removed = await deps.service.unlinkHost(authenticatedActor(req as any), id, serverId);
      return removed ? reply.send({ ok: true }) : reply.code(404).send({ error: 'INSTANCE_HOST_RELATION_NOT_FOUND' });
    } catch (err) { return sendHostError(reply, err); }
  });

  fastify.get('/api/servers/:id/instances', {
    preHandler: [deps.verifyToken],
    schema: { response: { 200: HostedInstancesResponseSchema, ...errorResponses } },
  }, async (req, reply) => {
    try {
      const id = parsePositiveRouteId((req.params as { id: string }).id);
      if (id === null) return reply.code(400).send({ error: 'RESOURCE_REF_INVALID' });
      const instances = await deps.service.listInstances(authenticatedActor(req as any), id);
      if (!(await deps.serverLookup.getServerById(id))) return reply.code(404).send({ error: 'SERVER_NOT_FOUND' });
      return reply.send({ instances: instances.map(serializeRel) });
    } catch (err) { return sendHostError(reply, err); }
  });
}
