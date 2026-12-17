import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import type { ActorContext } from '../../auth/actor-context.js';
import { requirePermission } from '../../auth/require-permission.js';
import { auditLogManager } from '../../audit/audit-log.js';
import { sensitiveOperationRateLimitConfig } from '../../security/http-security.js';
import {
  HERTZBEAT_CONFIG_KEY,
  HertzBeatConfigError,
  hertzBeatConfigService,
  type HertzBeatConfigService,
} from './config-service.js';

const CONFIG_PATH = '/api/monitoring/hertzbeat/config';
const TEST_PATH = '/api/monitoring/hertzbeat/config/test';
const BODY_LIMIT = 32_768;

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

function scrubBodySecrets(body: unknown): void {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return;
  const record = body as Record<string, unknown>;
  if (Object.hasOwn(record, 'password')) record.password = '';
  if (Object.hasOwn(record, 'token')) record.token = '';
}

function sendConfigError(reply: FastifyReply, error: unknown) {
  if (error instanceof HertzBeatConfigError) {
    return reply.code(error.status).send({ error: error.code });
  }
  return reply.code(503).send({ error: 'HERTZBEAT_CONFIG_UNAVAILABLE' });
}

export function registerHertzBeatConfigRoutes(
  app: FastifyInstance,
  verifyToken: preHandlerHookHandler,
  service: Pick<HertzBeatConfigService, 'getPublic' | 'save' | 'testConnection'> = hertzBeatConfigService,
): void {
  app.get(CONFIG_PATH, {
    onRequest: noStore,
    preHandler: [verifyToken, rejectServiceActor, requirePermission('config:view', 'admin:*')],
  }, async (_request, reply) => {
    try {
      return reply.send(await service.getPublic());
    } catch (error) {
      return sendConfigError(reply, error);
    }
  });

  app.put(CONFIG_PATH, {
    onRequest: noStore,
    bodyLimit: BODY_LIMIT,
    preHandler: [verifyToken, rejectServiceActor, requirePermission('config:manage', 'admin:*')],
    config: { rateLimit: sensitiveOperationRateLimitConfig },
  }, async (request, reply) => {
    const actor = (request as AuthedRequest).user!;
    try {
      const { config, changedFields } = await service.save(request.body, actor.userId);
      if (changedFields.length > 0) {
        await auditLogManager.logConfigChange({
          userId: String(actor.userId),
          username: actor.username,
          configKey: HERTZBEAT_CONFIG_KEY,
          oldValue: null,
          newValue: { changedFields },
          clientIp: request.ip,
        }).catch(() => request.log.error(
          { reasonCode: 'HERTZBEAT_CONFIG_AUDIT_FAILED' },
          'Failed to persist HertzBeat config audit',
        ));
      }
      return reply.send(config);
    } catch (error) {
      const code = error instanceof HertzBeatConfigError ? error.code : 'HERTZBEAT_CONFIG_UNAVAILABLE';
      await auditLogManager.logConfigChange({
        userId: String(actor.userId),
        username: actor.username,
        configKey: HERTZBEAT_CONFIG_KEY,
        oldValue: null,
        newValue: null,
        clientIp: request.ip,
        result: 'failure',
        errorMessage: code,
      }).catch(() => undefined);
      return sendConfigError(reply, error);
    } finally {
      scrubBodySecrets(request.body);
    }
  });

  app.post(TEST_PATH, {
    onRequest: noStore,
    bodyLimit: BODY_LIMIT,
    preHandler: [verifyToken, rejectServiceActor, requirePermission('config:manage', 'admin:*')],
    config: { rateLimit: sensitiveOperationRateLimitConfig },
  }, async (request, reply) => {
    try {
      const payload = request.body === undefined ? {} : request.body;
      return reply.send(await service.testConnection(payload));
    } catch (error) {
      return sendConfigError(reply, error);
    } finally {
      scrubBodySecrets(request.body);
    }
  });
}
