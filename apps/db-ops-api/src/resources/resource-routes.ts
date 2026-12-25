import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { ActorAuthenticationError, type ActorContext } from '../auth/actor-context.js';
import type { ResourceOverviewMonitoringReader } from '../monitoring/hertzbeat/monitoring-summary.js';
import { PolicyError } from './policy-primitives.js';
import { resourceDiagnosticService, type ResourceDiagnosticService } from './resource-diagnostic-service.js';
import type { ResourceRef, ResourceType } from './types.js';

const RESOURCE_TYPES = new Set<ResourceType>(['instance', 'server', 'network_device']);
function parseRef(params: Record<string, unknown>): ResourceRef | null {
  const type = params.type, rawId = params.id;
  if (typeof type !== 'string' || !RESOURCE_TYPES.has(type as ResourceType) || typeof rawId !== 'string' || !/^[1-9]\d*$/.test(rawId)) return null;
  const id = Number(rawId);
  return Number.isSafeInteger(id) && id > 0 ? { type: type as ResourceType, id } : null;
}
function errorStatus(error: unknown): number {
  if (error instanceof ActorAuthenticationError) return 401;
  if (error instanceof PolicyError) return error.status;
  const code = error instanceof Error ? error.message : String(error);
  return code === 'RESOURCE_FORBIDDEN' ? 403 : code === 'RESOURCE_NOT_FOUND' ? 404 : /INVALID|RANGE|METRIC/.test(code) ? 400 : 500;
}

export async function registerResourceRoutes(
  fastify: FastifyInstance, verifyToken: preHandlerHookHandler,
  service: ResourceDiagnosticService = resourceDiagnosticService, readMonitoring?: ResourceOverviewMonitoringReader,
): Promise<void> {
  const preHandler = [verifyToken];
  const actorOf = (req: FastifyRequest): ActorContext => (req as any).user as ActorContext;
  const wrap = (fallback: string, fn: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      try { const res = await fn(req, reply); return reply.sent ? undefined : reply.send(res); }
      catch (error) { return reply.code(errorStatus(error)).send({ error: error instanceof Error ? error.message : fallback }); }
    };
  const withRef = (fallback: string, fn: (ref: ResourceRef, req: FastifyRequest, reply: FastifyReply) => Promise<unknown>) =>
    wrap(fallback, async (req, reply) => {
      const ref = parseRef(req.params as Record<string, unknown>);
      return ref ? fn(ref, req, reply) : reply.code(400).send({ error: 'RESOURCE_REF_INVALID' });
    });

  fastify.get('/api/resources', { preHandler }, wrap('RESOURCE_LIST_FAILED', (req) => service.listResources(actorOf(req))));
  fastify.get('/api/resources/overview', { preHandler }, wrap('RESOURCE_OVERVIEW_FAILED', (req) => readMonitoring ? service.overview(actorOf(req), undefined, readMonitoring) : service.overview(actorOf(req))));
  fastify.get('/api/resources/:type/:id/overview', { preHandler }, withRef('RESOURCE_OVERVIEW_FAILED', (ref, req) => readMonitoring ? service.overviewItem(actorOf(req), ref, undefined, readMonitoring) : service.overviewItem(actorOf(req), ref)));
  fastify.get('/api/resources/metrics/summary', { preHandler }, wrap('RESOURCE_METRICS_SUMMARY_FAILED', (req) => service.metricsSummary(actorOf(req))));
  fastify.get('/api/resources/:type/:id/observations', { preHandler }, withRef('RESOURCE_OBSERVATIONS_FAILED', async (ref, req, reply) => {
    const query = req.query as Record<string, unknown>;
    const metricIds = typeof query.metricIds === 'string' ? query.metricIds.split(',').map((v) => v.trim()).filter(Boolean) : undefined;
    if (query.limit !== undefined && (typeof query.limit !== 'string' || !query.limit.trim() || !Number.isSafeInteger(Number(query.limit)))) {
      return reply.code(400).send({ error: 'OBSERVATION_LIMIT_INVALID' });
    }
    return { resource: ref, observations: await service.getObservations(actorOf(req), ref, { metricIds, limit: query.limit === undefined ? undefined : Number(query.limit) }) };
  }));
  fastify.post('/api/resources/:type/:id/diagnose', { preHandler }, withRef('RESOURCE_DIAGNOSIS_FAILED', (ref, req) => service.diagnose(actorOf(req), ref)));
}
