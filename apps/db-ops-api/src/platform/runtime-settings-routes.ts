import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import type { ActorContext } from '../auth/actor-context.js';
import { requirePermission } from '../auth/require-permission.js';
import { auditLogManager } from '../audit/audit-log.js';
import { sensitiveOperationRateLimitConfig } from '../security/http-security.js';
import {
  RUNTIME_SETTINGS_CONFIG_KEY,
  RuntimeSettingsError,
  runtimeSettingsService,
  type RuntimeSettingsService,
} from './runtime-settings-service.js';

const SETTINGS_PATH = '/api/config/runtime-settings';
const BODY_LIMIT = 16_384;

type AuthedRequest = FastifyRequest & { user?: ActorContext };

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

function sendError(reply: FastifyReply, error: unknown) {
  if (error instanceof RuntimeSettingsError) {
    return reply.code(error.status).send({
      error: error.code,
      ...(error.field ? { field: error.field } : {}),
    });
  }
  return reply.code(503).send({ error: 'RUNTIME_SETTINGS_UNAVAILABLE' });
}

export function registerRuntimeSettingsRoutes(
  app: FastifyInstance,
  verifyToken: preHandlerHookHandler,
  service: Pick<RuntimeSettingsService, 'getSnapshot' | 'save' | 'resetAll'> = runtimeSettingsService,
): void {
  app.get(SETTINGS_PATH, {
    onRequest: noStore,
    preHandler: [verifyToken, rejectServiceActor, requirePermission('config:view', 'admin:*')],
  }, async (_request, reply) => {
    try {
      return reply.send(await service.getSnapshot());
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.put(SETTINGS_PATH, {
    onRequest: noStore,
    bodyLimit: BODY_LIMIT,
    preHandler: [verifyToken, rejectServiceActor, requirePermission('config:manage', 'admin:*')],
    config: { rateLimit: sensitiveOperationRateLimitConfig },
  }, async (request, reply) => {
    const actor = (request as AuthedRequest).user!;
    try {
      const { snapshot, changedFields } = await service.save(request.body, actor.userId);
      if (changedFields.length > 0) {
        // Log only changed field names (workspace identifiers stay private).
        await auditLogManager.logConfigChange({
          userId: String(actor.userId),
          username: actor.username,
          configKey: RUNTIME_SETTINGS_CONFIG_KEY,
          oldValue: null,
          newValue: { changedFields },
          clientIp: request.ip,
        }).catch(() => request.log.error(
          { reasonCode: 'RUNTIME_SETTINGS_AUDIT_FAILED' },
          'Failed to persist runtime settings audit',
        ));
      }
      return reply.send(snapshot);
    } catch (error) {
      const code = error instanceof RuntimeSettingsError ? error.code : 'RUNTIME_SETTINGS_UNAVAILABLE';
      await auditLogManager.logConfigChange({
        userId: String(actor.userId),
        username: actor.username,
        configKey: RUNTIME_SETTINGS_CONFIG_KEY,
        oldValue: null,
        newValue: null,
        clientIp: request.ip,
        result: 'failure',
        errorMessage: code,
      }).catch(() => undefined);
      return sendError(reply, error);
    }
  });

  app.delete(SETTINGS_PATH, {
    onRequest: noStore,
    preHandler: [verifyToken, rejectServiceActor, requirePermission('config:manage', 'admin:*')],
    config: { rateLimit: sensitiveOperationRateLimitConfig },
  }, async (request, reply) => {
    const actor = (request as AuthedRequest).user!;
    try {
      const { snapshot, changedFields } = await service.resetAll();
      if (changedFields.length > 0) {
        await auditLogManager.logConfigChange({
          userId: String(actor.userId),
          username: actor.username,
          configKey: RUNTIME_SETTINGS_CONFIG_KEY,
          oldValue: null,
          newValue: { reset: true, changedFields },
          clientIp: request.ip,
        }).catch(() => request.log.error(
          { reasonCode: 'RUNTIME_SETTINGS_AUDIT_FAILED' },
          'Failed to persist runtime settings reset audit',
        ));
      }
      return reply.send(snapshot);
    } catch (error) {
      const code = error instanceof RuntimeSettingsError ? error.code : 'RUNTIME_SETTINGS_UNAVAILABLE';
      await auditLogManager.logConfigChange({
        userId: String(actor.userId),
        username: actor.username,
        configKey: RUNTIME_SETTINGS_CONFIG_KEY,
        oldValue: null,
        newValue: null,
        clientIp: request.ip,
        result: 'failure',
        errorMessage: code,
      }).catch(() => undefined);
      return sendError(reply, error);
    }
  });
}
