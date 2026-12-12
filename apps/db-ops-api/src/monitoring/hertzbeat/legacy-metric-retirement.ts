import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import { ActorAuthenticationError, actorContextService, type ActorContext } from '../../auth/actor-context.js';
import { hasPermission } from '../../auth/require-permission.js';
import { SLIDE_MONITORING_CUTOVER } from './cutover.js';

export type LiveActorReload = (actor: ActorContext, requestId?: string) => Promise<ActorContext>;

export function isRetiredLegacyMetricRoute(method: string | string[], _url: string): boolean {
  const methods = Array.isArray(method) ? method : [method];
  return methods.some(entry => {
    const upper = entry.toUpperCase();
    return upper !== 'GET' && upper !== 'HEAD';
  });
}

/**
 * Enforces the HertzBeat monitoring cutover boundary on retired Slide template,
 * policy, binding, discovery, trigger-publication, template-event disposition,
 * and rollout write/probe APIs. Read-only historical inspection routes stay active.
 */
export function installLegacyMetricWriteRetirement(
  app: FastifyInstance,
  verifyToken: preHandlerHookHandler,
  reloadActor: LiveActorReload = (actor, requestId) => actorContextService.revalidateActor(actor, requestId),
): void {
  const createGuard = (url: string): preHandlerHookHandler => {
    const isTemplateEvent = url.startsWith('/api/metrics/template-events/');
    const requiredPermission = isTemplateEvent ? 'alert:manage' : 'metric:manage';
    const forbiddenCode = isTemplateEvent ? 'TRIGGER_FORBIDDEN' : 'TEMPLATE_FORBIDDEN';
    return async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const user = (request as { user?: ActorContext }).user;
      if (!user) return reply.code(401).send({ error: 'POLICY_AUTH_REQUIRED' });
      try {
        const live = await reloadActor(user, request.id);
        if (!hasPermission(new Set(live.permissions), requiredPermission)) {
          return reply.code(403).send({ error: forbiddenCode });
        }
        return reply.code(409).send({ error: SLIDE_MONITORING_CUTOVER });
      } catch (error) {
        if (error instanceof ActorAuthenticationError) {
          return reply.code(401).send({ error: 'POLICY_AUTH_REQUIRED' });
        }
        return reply.code(503).send({ error: 'TEMPLATE_STORE_UNAVAILABLE' });
      }
    };
  };

  app.addHook('onRoute', routeOptions => {
    if (!isRetiredLegacyMetricRoute(routeOptions.method, routeOptions.url)) return;
    routeOptions.preValidation = undefined;
    if (routeOptions.schema && typeof routeOptions.schema === 'object') {
      const schema = { ...(routeOptions.schema as Record<string, unknown>) };
      delete schema.body;
      if (schema.response && typeof schema.response === 'object') {
        schema.response = {
          ...(schema.response as Record<string, unknown>),
          409: {
            type: 'object',
            properties: { error: { type: 'string' } },
            required: ['error'],
          },
        };
      }
      routeOptions.schema = schema;
    }
    routeOptions.preHandler = [verifyToken, createGuard(routeOptions.url)];
    routeOptions.handler = async (_request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      return reply.code(409).send({ error: SLIDE_MONITORING_CUTOVER });
    };
  });
}
