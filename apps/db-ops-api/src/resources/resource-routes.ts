import { ActorAuthenticationError } from '../auth/actor-context.js';
import { hasPermission } from '../auth/require-permission.js';
import { PolicyError } from '../metrics/policy/model.js';
import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import type { ResourceOverviewMonitoringReader } from '../monitoring/hertzbeat/monitoring-summary.js';
import type { ActorContext } from '../auth/actor-context.js';
import { resourceDiagnosticService, type ResourceDiagnosticService } from './resource-diagnostic-service.js';
import { resourceAgentDiagnosisService, type ResourceAgentDiagnosisService } from './resource-agent-diagnosis-service.js';
import type { ResourceRef, ResourceType } from './types.js';

const RESOURCE_TYPES = new Set<ResourceType>(['instance', 'server', 'network_device']);

function parseRef(params: Record<string, unknown>): ResourceRef | null {
  const type = params.type;
  const rawId = params.id;
  if (typeof type !== 'string' || !RESOURCE_TYPES.has(type as ResourceType) || typeof rawId !== 'string' || !/^[1-9]\d*$/.test(rawId)) return null;
  const id = Number(rawId);
  return Number.isSafeInteger(id) && id > 0 ? { type: type as ResourceType, id } : null;
}

function actor(request: any): ActorContext {
  return request.user as ActorContext;
}

function hasAiPermission(actor: ActorContext, permission: 'ai:view' | 'ai:manage'): boolean {
  // Keep the administrator fallback consistent with requirePermission.
  return actor.username.toLowerCase() === 'admin' || actor.roles.includes('admin')
    || hasPermission(new Set(actor.permissions), permission);
}

function errorStatus(error: unknown): number {
  if (error instanceof ActorAuthenticationError) return 401;
  if (error instanceof PolicyError) return error.status;
  const code = error instanceof Error ? error.message : String(error);
  if (code === 'RESOURCE_FORBIDDEN') return 403;
  if (code === 'RESOURCE_NOT_FOUND') return 404;
  if (/INVALID|RANGE|METRIC/.test(code)) return 400;
  return 500;
}

export async function registerResourceRoutes(
  fastify: FastifyInstance,
  verifyToken: preHandlerHookHandler,
  service: ResourceDiagnosticService = resourceDiagnosticService,
  agentDiagnosis: ResourceAgentDiagnosisService = resourceAgentDiagnosisService,
  readMonitoring?: ResourceOverviewMonitoringReader,
): Promise<void> {
  const preHandler = [verifyToken];
  fastify.get('/api/resources', { preHandler }, async (request, reply) => {
    try {
      return reply.send(await service.listResources(actor(request)));
    } catch (error) {
      return reply.code(errorStatus(error)).send({ error: error instanceof Error ? error.message : 'RESOURCE_LIST_FAILED' });
    }
  });

  fastify.get('/api/resources/overview', { preHandler }, async (request, reply) => {
    try {
      return reply.send(await (readMonitoring ? service.overview(actor(request), undefined, readMonitoring) : service.overview(actor(request))));
    } catch (error) {
      return reply.code(errorStatus(error)).send({ error: error instanceof Error ? error.message : 'RESOURCE_OVERVIEW_FAILED' });
    }
  });

  fastify.get('/api/resources/:type/:id/overview', { preHandler }, async (request, reply) => {
    const ref = parseRef(request.params as Record<string, unknown>);
    if (!ref) return reply.code(400).send({ error: 'RESOURCE_REF_INVALID' });
    try {
      return reply.send(await (readMonitoring
        ? service.overviewItem(actor(request), ref, undefined, readMonitoring)
        : service.overviewItem(actor(request), ref)));
    } catch (error) {
      return reply.code(errorStatus(error)).send({ error: error instanceof Error ? error.message : 'RESOURCE_OVERVIEW_FAILED' });
    }
  });

  fastify.get('/api/resources/metrics/summary', { preHandler }, async (request, reply) => {
    try {
      return reply.send(await service.metricsSummary(actor(request)));
    } catch (error) {
      return reply.code(errorStatus(error)).send({ error: error instanceof Error ? error.message : 'RESOURCE_METRICS_SUMMARY_FAILED' });
    }
  });

  fastify.get('/api/resources/:type/:id/observations', { preHandler }, async (request, reply) => {
    const ref = parseRef(request.params as Record<string, unknown>);
    if (!ref) return reply.code(400).send({ error: 'RESOURCE_REF_INVALID' });
    const query = request.query as Record<string, unknown>;
    const metricIds = typeof query.metricIds === 'string' ? query.metricIds.split(',').map((value) => value.trim()).filter(Boolean) : undefined;
    if (query.limit !== undefined && (typeof query.limit !== 'string' || query.limit.trim() === '' || !Number.isSafeInteger(Number(query.limit)))) {
      return reply.code(400).send({ error: 'OBSERVATION_LIMIT_INVALID' });
    }
    const limit = query.limit === undefined ? undefined : Number(query.limit);
    try {
      return reply.send({ resource: ref, observations: await service.getObservations(actor(request), ref, { metricIds, limit }) });
    } catch (error) {
      return reply.code(errorStatus(error)).send({ error: error instanceof Error ? error.message : 'RESOURCE_OBSERVATIONS_FAILED' });
    }
  });

  fastify.post('/api/resources/:type/:id/diagnose', { preHandler }, async (request, reply) => {
    const ref = parseRef(request.params as Record<string, unknown>);
    if (!ref) return reply.code(400).send({ error: 'RESOURCE_REF_INVALID' });
    try {
      return reply.send(await service.diagnose(actor(request), ref));
    } catch (error) {
      return reply.code(errorStatus(error)).send({ error: error instanceof Error ? error.message : 'RESOURCE_DIAGNOSIS_FAILED' });
    }
  });

  fastify.get('/api/resources/:type/:id/analyses/:analysisId', { preHandler }, async (request, reply) => {
    const params = request.params as Record<string, unknown>;
    const ref = parseRef(params);
    const analysisId = typeof params.analysisId === 'string' && /^[1-9]\d*$/.test(params.analysisId) ? Number(params.analysisId) : NaN;
    if (!ref || !Number.isSafeInteger(analysisId)) return reply.code(400).send({ error: 'ANALYSIS_ID_INVALID' });
    const currentActor = actor(request);
    if (!hasAiPermission(currentActor, 'ai:view')) return reply.code(403).send({ error: 'AI_RESULT_FORBIDDEN' });
    try { return reply.send(await agentDiagnosis.result(currentActor, ref, analysisId)); }
    catch (error) { return reply.code(errorStatus(error)).send({ error: errorStatus(error) === 500 ? 'ANALYSIS_READ_FAILED' : (error as Error).message }); }
  });

  fastify.post('/api/resources/:type/:id/diagnose-agent', { preHandler }, async (request, reply) => {
    const ref = parseRef(request.params as Record<string, unknown>);
    if (!ref) return reply.code(400).send({ error: 'RESOURCE_REF_INVALID' });
    const currentActor = actor(request);
    if (!hasAiPermission(currentActor, 'ai:manage')) {
      return reply.code(403).send({ error: 'AI_DIAGNOSIS_FORBIDDEN' });
    }
    try {
      const body = (request.body ?? {}) as { retryOf?: unknown; confirmUnknownRetry?: unknown };
      if (body.retryOf !== undefined && (!Number.isSafeInteger(body.retryOf) || Number(body.retryOf) <= 0 || body.confirmUnknownRetry !== true)) {
        return reply.code(400).send({ error: 'ANALYSIS_RETRY_CONFIRMATION_REQUIRED：供应商可能已经执行，重试可能再次计费' });
      }
      const result = body.retryOf === undefined ? await agentDiagnosis.diagnose(currentActor, ref)
        : await agentDiagnosis.diagnose(currentActor, ref, Number(body.retryOf));
      if (result.status === 'unknown') return reply.code(409).send(result);
      if (!result.success) return reply.code(503).send(result);
      return reply.code(result.status === 'cached' ? 200 : 202).send(result);
    } catch (error) {
      return reply.code(errorStatus(error)).send({ error: error instanceof Error ? error.message : 'RESOURCE_AGENT_DIAGNOSIS_FAILED' });
    }
  });
}
