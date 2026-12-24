import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { requirePermission } from '../../auth/require-permission.js';
import { auditLogManager } from '../../audit/audit-log.js';
import { sensitiveOperationRateLimitConfig } from '../../security/http-security.js';
import { ALERT_RULE_BINDINGS_CONFIG_KEY, AlertRuleBindingsError, alertRuleBindingsService, type AlertRuleBindingsService } from './alert-rule-bindings-service.js';
import { HERTZBEAT_CONFIG_KEY, HertzBeatConfigError, hertzBeatConfigService, type HertzBeatConfigService } from './config-service.js';
import { noStore, rejectServiceActor, type AuthedRequest } from './route-guards.js';
import { hertzBeatRuntime, type HertzBeatRuntimeManager } from './runtime.js';

const CONFIG_PATH = '/api/monitoring/hertzbeat/config';
const TEST_PATH = '/api/monitoring/hertzbeat/config/test';
const ALERT_RULE_BINDINGS_PATH = '/api/monitoring/hertzbeat/alert-rule-bindings';
const SSO_SESSION_PATH = '/api/monitoring/hertzbeat/sso-session';
const BODY_LIMIT = 32_768;

function scrubBodySecrets(body: unknown): void {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return;
  const rec = body as Record<string, unknown>;
  for (const key of ['password', 'token']) if (Object.hasOwn(rec, key)) rec[key] = '';
}

const sendError = <E extends { status: number; code: string }>(reply: FastifyReply, error: unknown, Ctor: new (...a: any[]) => E, fallback: string) =>
  error instanceof Ctor ? reply.code(error.status).send({ error: error.code }) : reply.code(503).send({ error: fallback });

export function registerHertzBeatConfigRoutes(
  app: FastifyInstance, verifyToken: preHandlerHookHandler,
  service: Pick<HertzBeatConfigService, 'getPublic' | 'save' | 'testConnection'> = hertzBeatConfigService,
  alertRuleBindings: Pick<AlertRuleBindingsService, 'getPublic' | 'save' | 'reset'> = alertRuleBindingsService,
  runtime: Pick<HertzBeatRuntimeManager, 'resolve'> & Partial<Pick<HertzBeatRuntimeManager, 'inspectConfigState' | 'close'>> = hertzBeatRuntime,
): void {
  app.addHook('onClose', async () => { await runtime.close?.(); });
  const viewPre = [verifyToken, rejectServiceActor, requirePermission('config:view', 'admin:*')];
  const managePre = [verifyToken, rejectServiceActor, requirePermission('config:manage', 'admin:*')];
  const manageCfg = { rateLimit: sensitiveOperationRateLimitConfig };
  const audit = (request: FastifyRequest, configKey: string, newValue: unknown, opts?: { result?: 'failure'; errorMessage?: string; warnCode?: string; warnMsg?: string }) => {
    const actor = (request as AuthedRequest).user!;
    return auditLogManager.logConfigChange({
      userId: String(actor.userId), username: actor.username, configKey, oldValue: null, newValue, clientIp: request.ip,
      ...(opts?.result ? { result: opts.result, errorMessage: opts.errorMessage } : {}),
    }).catch(() => { if (opts?.warnCode) request.log.error({ reasonCode: opts.warnCode }, opts.warnMsg!); });
  };

  app.get(CONFIG_PATH, { onRequest: noStore, preHandler: viewPre }, async (_req, reply) => {
    try { return reply.send(await service.getPublic()); } catch (e) { return sendError(reply, e, HertzBeatConfigError, 'HERTZBEAT_CONFIG_UNAVAILABLE'); }
  });

  app.put(CONFIG_PATH, { onRequest: noStore, bodyLimit: BODY_LIMIT, preHandler: managePre, config: manageCfg }, async (request, reply) => {
    const actor = (request as AuthedRequest).user!;
    try {
      const { config, changedFields } = await service.save(request.body, actor.userId);
      if (changedFields.length) await audit(request, HERTZBEAT_CONFIG_KEY, { changedFields }, { warnCode: 'HERTZBEAT_CONFIG_AUDIT_FAILED', warnMsg: 'Failed to persist HertzBeat config audit' });
      return reply.send(config);
    } catch (error) {
      await audit(request, HERTZBEAT_CONFIG_KEY, null, { result: 'failure', errorMessage: error instanceof HertzBeatConfigError ? error.code : 'HERTZBEAT_CONFIG_UNAVAILABLE' });
      return sendError(reply, error, HertzBeatConfigError, 'HERTZBEAT_CONFIG_UNAVAILABLE');
    } finally { scrubBodySecrets(request.body); }
  });

  app.post(TEST_PATH, { onRequest: noStore, bodyLimit: BODY_LIMIT, preHandler: managePre, config: manageCfg }, async (request, reply) => {
    try { return reply.send(await service.testConnection(request.body === undefined ? {} : request.body)); }
    catch (error) { return sendError(reply, error, HertzBeatConfigError, 'HERTZBEAT_CONFIG_UNAVAILABLE'); }
    finally { scrubBodySecrets(request.body); }
  });

  app.get(ALERT_RULE_BINDINGS_PATH, { onRequest: noStore, preHandler: viewPre }, async (_req, reply) => {
    try { return reply.send(await alertRuleBindings.getPublic()); } catch (e) { return sendError(reply, e, AlertRuleBindingsError, 'HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE'); }
  });

  app.put(ALERT_RULE_BINDINGS_PATH, { onRequest: noStore, bodyLimit: BODY_LIMIT, preHandler: managePre, config: manageCfg }, async (request, reply) => {
    const actor = (request as AuthedRequest).user!;
    try {
      const { bindings, changed, count } = await alertRuleBindings.save(request.body, actor.userId);
      if (changed) await audit(request, ALERT_RULE_BINDINGS_CONFIG_KEY, { count }, { warnCode: 'HERTZBEAT_ALERT_RULE_BINDINGS_AUDIT_FAILED', warnMsg: 'Failed to persist HertzBeat alert rule bindings audit' });
      return reply.send(bindings);
    } catch (error) {
      await audit(request, ALERT_RULE_BINDINGS_CONFIG_KEY, null, { result: 'failure', errorMessage: error instanceof AlertRuleBindingsError ? error.code : 'HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE' });
      return sendError(reply, error, AlertRuleBindingsError, 'HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE');
    }
  });

  app.delete(ALERT_RULE_BINDINGS_PATH, { onRequest: noStore, preHandler: managePre, config: manageCfg }, async (request, reply) => {
    try {
      const { bindings, changed } = await alertRuleBindings.reset();
      if (changed) await audit(request, ALERT_RULE_BINDINGS_CONFIG_KEY, { reset: true, source: bindings.source }, { warnCode: 'HERTZBEAT_ALERT_RULE_BINDINGS_AUDIT_FAILED', warnMsg: 'Failed to persist HertzBeat alert rule bindings reset audit' });
      return reply.send(bindings);
    } catch (error) {
      await audit(request, ALERT_RULE_BINDINGS_CONFIG_KEY, null, { result: 'failure', errorMessage: error instanceof AlertRuleBindingsError ? error.code : 'HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE' });
      return sendError(reply, error, AlertRuleBindingsError, 'HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE');
    }
  });

  app.post(SSO_SESSION_PATH, {
    onRequest: noStore, bodyLimit: 1_024, config: manageCfg,
    preHandler: [verifyToken, rejectServiceActor, requirePermission('metric:view', 'instance:view', 'servers:view', 'network_devices:view', 'config:view', 'admin:*')],
  }, async (request, reply) => {
    let rt: Awaited<ReturnType<typeof runtime.resolve>>;
    try { rt = await runtime.resolve(); } catch { return reply.code(503).send({ error: 'HERTZBEAT_CONFIG_UNAVAILABLE' }); }
    if (!rt?.client) {
      return (await runtime.inspectConfigState?.().catch(() => 'error' as const)) === 'error'
        ? reply.code(503).send({ error: 'HERTZBEAT_CONFIG_UNAVAILABLE' }) : reply.code(409).send({ error: 'HERTZBEAT_NOT_ENABLED' });
    }
    if (rt.client.authMode !== 'password') return reply.code(409).send({ error: 'HERTZBEAT_SSO_PASSWORD_MODE_REQUIRED' });
    if (!(await rt.client.hasSsoBridge())) return reply.code(409).send({ error: 'HERTZBEAT_SSO_BRIDGE_UNAVAILABLE' });
    const logSso = (issued: boolean, errorMessage?: string) => audit(request, 'hertzbeat.sso_session', { issued, sourceId: rt!.sourceId }, { ...(errorMessage ? { result: 'failure', errorMessage } : {}), warnCode: 'HERTZBEAT_SSO_AUDIT_FAILED', warnMsg: 'Failed to persist HertzBeat SSO session audit' });
    const session = await rt.client.createSsoSession();
    if (session.kind === 'auth_failed') { await logSso(false, 'HERTZBEAT_AUTH_FAILED'); return reply.code(502).send({ error: 'HERTZBEAT_AUTH_FAILED' }); }
    if (session.kind !== 'found') { await logSso(false, 'HERTZBEAT_UPSTREAM_UNAVAILABLE'); return reply.code(503).send({ error: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' }); }
    await logSso(true);
    return reply.send({ ...session.data, uiOrigin: rt.uiOrigin ?? rt.client.origin });
  });
}
