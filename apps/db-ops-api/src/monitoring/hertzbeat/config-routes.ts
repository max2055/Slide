import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import type { ActorContext } from '../../auth/actor-context.js';
import { requirePermission } from '../../auth/require-permission.js';
import { auditLogManager } from '../../audit/audit-log.js';
import { sensitiveOperationRateLimitConfig } from '../../security/http-security.js';
import {
  ALERT_RULE_BINDINGS_CONFIG_KEY,
  AlertRuleBindingsError,
  alertRuleBindingsService,
  type AlertRuleBindingsService,
} from './alert-rule-bindings-service.js';
import {
  HERTZBEAT_CONFIG_KEY,
  HertzBeatConfigError,
  hertzBeatConfigService,
  type HertzBeatConfigService,
} from './config-service.js';
import { hertzBeatRuntime, type HertzBeatRuntimeManager } from './runtime.js';

const CONFIG_PATH = '/api/monitoring/hertzbeat/config';
const TEST_PATH = '/api/monitoring/hertzbeat/config/test';
const ALERT_RULE_BINDINGS_PATH = '/api/monitoring/hertzbeat/alert-rule-bindings';
const SSO_SESSION_PATH = '/api/monitoring/hertzbeat/sso-session';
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

function sendAlertRuleBindingsError(reply: FastifyReply, error: unknown) {
  if (error instanceof AlertRuleBindingsError) {
    return reply.code(error.status).send({ error: error.code });
  }
  return reply.code(503).send({ error: 'HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE' });
}

export function registerHertzBeatConfigRoutes(
  app: FastifyInstance,
  verifyToken: preHandlerHookHandler,
  service: Pick<HertzBeatConfigService, 'getPublic' | 'save' | 'testConnection'> = hertzBeatConfigService,
  alertRuleBindings: Pick<AlertRuleBindingsService, 'getPublic' | 'save' | 'reset'> = alertRuleBindingsService,
  runtime: Pick<HertzBeatRuntimeManager, 'resolve'> & Partial<Pick<HertzBeatRuntimeManager, 'inspectConfigState'>> = hertzBeatRuntime,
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

  app.get(ALERT_RULE_BINDINGS_PATH, {
    onRequest: noStore,
    preHandler: [verifyToken, rejectServiceActor, requirePermission('config:view', 'admin:*')],
  }, async (_request, reply) => {
    try {
      return reply.send(await alertRuleBindings.getPublic());
    } catch (error) {
      return sendAlertRuleBindingsError(reply, error);
    }
  });

  app.put(ALERT_RULE_BINDINGS_PATH, {
    onRequest: noStore,
    bodyLimit: BODY_LIMIT,
    preHandler: [verifyToken, rejectServiceActor, requirePermission('config:manage', 'admin:*')],
    config: { rateLimit: sensitiveOperationRateLimitConfig },
  }, async (request, reply) => {
    const actor = (request as AuthedRequest).user!;
    try {
      const { bindings, changed, count } = await alertRuleBindings.save(request.body, actor.userId);
      if (changed) {
        await auditLogManager.logConfigChange({
          userId: String(actor.userId),
          username: actor.username,
          configKey: ALERT_RULE_BINDINGS_CONFIG_KEY,
          oldValue: null,
          newValue: { count },
          clientIp: request.ip,
        }).catch(() => request.log.error(
          { reasonCode: 'HERTZBEAT_ALERT_RULE_BINDINGS_AUDIT_FAILED' },
          'Failed to persist HertzBeat alert rule bindings audit',
        ));
      }
      return reply.send(bindings);
    } catch (error) {
      const code = error instanceof AlertRuleBindingsError ? error.code : 'HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE';
      await auditLogManager.logConfigChange({
        userId: String(actor.userId),
        username: actor.username,
        configKey: ALERT_RULE_BINDINGS_CONFIG_KEY,
        oldValue: null,
        newValue: null,
        clientIp: request.ip,
        result: 'failure',
        errorMessage: code,
      }).catch(() => undefined);
      return sendAlertRuleBindingsError(reply, error);
    }
  });

  app.delete(ALERT_RULE_BINDINGS_PATH, {
    onRequest: noStore,
    preHandler: [verifyToken, rejectServiceActor, requirePermission('config:manage', 'admin:*')],
    config: { rateLimit: sensitiveOperationRateLimitConfig },
  }, async (request, reply) => {
    const actor = (request as AuthedRequest).user!;
    try {
      const { bindings, changed } = await alertRuleBindings.reset();
      if (changed) {
        await auditLogManager.logConfigChange({
          userId: String(actor.userId),
          username: actor.username,
          configKey: ALERT_RULE_BINDINGS_CONFIG_KEY,
          oldValue: null,
          newValue: { reset: true, source: bindings.source },
          clientIp: request.ip,
        }).catch(() => request.log.error(
          { reasonCode: 'HERTZBEAT_ALERT_RULE_BINDINGS_AUDIT_FAILED' },
          'Failed to persist HertzBeat alert rule bindings reset audit',
        ));
      }
      return reply.send(bindings);
    } catch (error) {
      const code = error instanceof AlertRuleBindingsError ? error.code : 'HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE';
      await auditLogManager.logConfigChange({
        userId: String(actor.userId),
        username: actor.username,
        configKey: ALERT_RULE_BINDINGS_CONFIG_KEY,
        oldValue: null,
        newValue: null,
        clientIp: request.ip,
        result: 'failure',
        errorMessage: code,
      }).catch(() => undefined);
      return sendAlertRuleBindingsError(reply, error);
    }
  });

  app.post(SSO_SESSION_PATH, {
    onRequest: noStore,
    bodyLimit: 1_024,
    preHandler: [
      verifyToken,
      rejectServiceActor,
      requirePermission('metric:view', 'instance:view', 'servers:view', 'network_devices:view', 'config:view', 'admin:*'),
    ],
    config: { rateLimit: sensitiveOperationRateLimitConfig },
  }, async (request, reply) => {
    const actor = (request as AuthedRequest).user!;
    let rt: Awaited<ReturnType<typeof runtime.resolve>>;
    try {
      rt = await runtime.resolve();
    } catch {
      return reply.code(503).send({ error: 'HERTZBEAT_CONFIG_UNAVAILABLE' });
    }
    if (!rt?.client) {
      const state = await runtime.inspectConfigState?.().catch(() => 'error' as const);
      if (state === 'error') {
        return reply.code(503).send({ error: 'HERTZBEAT_CONFIG_UNAVAILABLE' });
      }
      return reply.code(409).send({ error: 'HERTZBEAT_NOT_ENABLED' });
    }
    if (rt.client.authMode !== 'password') {
      return reply.code(409).send({ error: 'HERTZBEAT_SSO_PASSWORD_MODE_REQUIRED' });
    }
    if (!(await rt.client.hasSsoBridge())) {
      return reply.code(409).send({ error: 'HERTZBEAT_SSO_BRIDGE_UNAVAILABLE' });
    }
    const logSsoAudit = (issued: boolean, errorMessage?: string) => auditLogManager.logConfigChange({
      userId: String(actor.userId),
      username: actor.username,
      configKey: 'hertzbeat.sso_session',
      oldValue: null,
      newValue: { issued, sourceId: rt.sourceId },
      clientIp: request.ip,
      ...(errorMessage ? { result: 'failure' as const, errorMessage } : {}),
    }).catch(() => request.log.error(
      { reasonCode: 'HERTZBEAT_SSO_AUDIT_FAILED' },
      'Failed to persist HertzBeat SSO session audit',
    ));
    const session = await rt.client.createSsoSession();
    if (session.kind === 'auth_failed') {
      await logSsoAudit(false, 'HERTZBEAT_AUTH_FAILED');
      return reply.code(502).send({ error: 'HERTZBEAT_AUTH_FAILED' });
    }
    if (session.kind !== 'found') {
      await logSsoAudit(false, 'HERTZBEAT_UPSTREAM_UNAVAILABLE');
      return reply.code(503).send({ error: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' });
    }
    await logSsoAudit(true);
    return reply.send({ ...session.data, uiOrigin: rt.uiOrigin ?? rt.client.origin });
  });
}
