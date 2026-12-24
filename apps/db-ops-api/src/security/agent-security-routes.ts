import type { FastifyInstance, FastifyReply } from 'fastify';
import type { ActorContext } from '../auth/actor-context.js';
import { requirePermission } from '../auth/require-permission.js';
import { agentManagementService } from '../agent-management-service.js';
import { agentSecurityPolicyService, DEFAULT_AGENT_ID, type AgentSecurityPolicyUpdate } from './agent-security-policy-service.js';
import { agentToolAuditService, type AgentToolAuditFilters } from './agent-tool-audit-service.js';
import { sandboxClient } from './sandbox-client.js';
import { agentSandboxConfigService } from './agent-sandbox-config-service.js';
import { auditLogManager } from '../audit/audit-log.js';
import { securityEventService } from './security-event-service.js';
import { agentExecutionConfigService, type AgentExecutionConfigUpdate } from './agent-execution-config-service.js';

const SUPPORTED_AGENT_IDS = new Set([DEFAULT_AGENT_ID]);
const CODE_RUNTIMES = new Set(['shell', 'sh', 'bash', 'python', 'python3', 'node', 'nodejs']);

function isDaemonRootlessOk(status: unknown): status is Record<string, any> {
  if (!status || typeof status !== 'object') return false;
  const value = status as Record<string, any>;
  return value.status === 'ok' && value.daemon?.reachable === true && value.daemon?.rootless === true;
}

const sandboxReady = (status: unknown): boolean =>
  isDaemonRootlessOk(status) && Array.isArray(status.policy?.runtimes)
  && status.policy.runtimes.some((r: unknown) => typeof r === 'string' && CODE_RUNTIMES.has(r));

const restrictedNetworkReady = (status: unknown): boolean =>
  isDaemonRootlessOk(status) && status.policy?.network === 'restricted';

function strictBooleanBody(value: unknown, allowedKeys: readonly string[]): value is Record<string, boolean> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return entries.length > 0 && entries.every(([k, v]) => allowedKeys.includes(k) && typeof v === 'boolean');
}

const validName = (value: unknown, max = 128): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max && /^[a-zA-Z0-9._-]+$/.test(value);

const safeInt = (value: unknown): number | undefined => {
  if (value === undefined || value === '') return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : NaN;
};

const safeDate = (value: unknown): Date | undefined => {
  if (value === undefined || value === '') return undefined;
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
};

async function requireSandboxCapability(
  actor: ActorContext,
  check: (status: unknown) => boolean,
  reasonCode: string,
  resourceId: string,
  reply: FastifyReply,
): Promise<boolean> {
  let ready = false;
  if (sandboxClient.configured()) {
    try { ready = check(await sandboxClient.status(AbortSignal.timeout(4000))); }
    catch { ready = false; }
  }
  if (ready) return true;
  await securityEventService.record({
    eventType: 'agent_sandbox_config_denied', reasonCode, actorId: actor.userId,
    resourceType: 'system-config', resourceId, requestId: actor.requestId,
  }).catch(() => undefined);
  reply.code(503).send({ reasonCode });
  return false;
}

export async function registerAgentSecurityRoutes(
  fastify: FastifyInstance,
  verifyToken: (request: any, reply: any) => Promise<unknown>,
): Promise<void> {
  const admin = [verifyToken, requirePermission('admin:*')];
  const auditView = [verifyToken, requirePermission('audit:view')];

  fastify.get('/api/agent/security/policies', { preHandler: [verifyToken, requirePermission('ai:view')] }, async (_req, reply) => {
    const tools = await agentManagementService.listTools();
    return reply.send({
      agents: [{ id: DEFAULT_AGENT_ID, name: 'Slide' }],
      policies: [agentSecurityPolicyService.get(DEFAULT_AGENT_ID)],
      tools,
      skills: agentManagementService.listSkills(),
    });
  });

  fastify.put('/api/agent/security/policies/:agentId', { preHandler: admin }, async (request, reply) => {
    const actor = (request as any).user as ActorContext;
    const agentId = String((request.params as { agentId?: unknown }).agentId ?? '');
    if (!SUPPORTED_AGENT_IDS.has(agentId)) return reply.code(404).send({ reasonCode: 'AGENT_NOT_FOUND' });
    const body = request.body as AgentSecurityPolicyUpdate;
    try {
      const toolNames = new Set((await agentManagementService.listTools()).map((t) => t.name));
      const skillNames = new Set(agentManagementService.listSkills().map((s) => s.name));
      if (body?.toolAllowlist !== null && (!Array.isArray(body?.toolAllowlist) || body.toolAllowlist.some((n) => !toolNames.has(n)))) {
        return reply.code(400).send({ reasonCode: 'AGENT_TOOL_ALLOWLIST_INVALID' });
      }
      if (body?.skillAllowlist !== null && (!Array.isArray(body?.skillAllowlist) || body.skillAllowlist.some((n) => !skillNames.has(n)))) {
        return reply.code(400).send({ reasonCode: 'AGENT_SKILL_ALLOWLIST_INVALID' });
      }
      return reply.send({ policy: await agentSecurityPolicyService.update(agentId, body, actor.userId) });
    } catch (error) {
      const reasonCode = error instanceof Error && /^[A-Z0-9_]+$/.test(error.message) ? error.message : 'AGENT_POLICY_UPDATE_FAILED';
      return reply.code(reasonCode === 'AGENT_POLICY_UPDATE_FAILED' ? 500 : 400).send({ reasonCode });
    }
  });

  fastify.get('/api/agent/security/policies/:agentId/history', { preHandler: auditView }, async (request, reply) => {
    const agentId = String((request.params as { agentId?: unknown }).agentId ?? '');
    if (!SUPPORTED_AGENT_IDS.has(agentId)) return reply.code(404).send({ reasonCode: 'AGENT_NOT_FOUND' });
    return reply.send({ records: await agentSecurityPolicyService.history(agentId) });
  });

  fastify.get('/api/agent/security/audit', { preHandler: auditView }, async (request, reply) => {
    const query = request.query as Record<string, unknown>;
    const actorId = safeInt(query.actorId);
    const cursor = safeInt(query.cursor);
    const limit = safeInt(query.limit);
    const from = safeDate(query.from);
    const to = safeDate(query.to);
    if (Number.isNaN(actorId) || Number.isNaN(cursor) || Number.isNaN(limit)
      || (query.agentId !== undefined && !validName(query.agentId, 64))
      || (query.toolName !== undefined && !validName(query.toolName))
      || (query.reasonCode !== undefined && !validName(query.reasonCode, 64))
      || (query.phase !== undefined && !['decision', 'result', 'discovery'].includes(String(query.phase)))
      || (query.allowed !== undefined && query.allowed !== 'true' && query.allowed !== 'false')
      || (query.from !== undefined && !from) || (query.to !== undefined && !to) || (from && to && from > to)) {
      return reply.code(400).send({ reasonCode: 'AGENT_AUDIT_QUERY_INVALID' });
    }
    const filters: AgentToolAuditFilters = {
      agentId: query.agentId as string | undefined, actorId,
      toolName: query.toolName as string | undefined, reasonCode: query.reasonCode as string | undefined,
      phase: query.phase as AgentToolAuditFilters['phase'],
      allowed: query.allowed === undefined ? undefined : query.allowed === 'true',
      from, to, cursor, limit,
    };
    return reply.send(await agentToolAuditService.list(filters));
  });

  fastify.get('/api/agent/security/audit/:id', { preHandler: auditView }, async (request, reply) => {
    const id = safeInt((request.params as { id?: unknown }).id);
    if (!id || Number.isNaN(id)) return reply.code(400).send({ reasonCode: 'AGENT_AUDIT_ID_INVALID' });
    const record = await agentToolAuditService.detail(id);
    return record ? reply.send({ record }) : reply.code(404).send({ reasonCode: 'AGENT_AUDIT_NOT_FOUND' });
  });

  fastify.get('/api/agent/security/sandbox', { preHandler: auditView }, async (_req, reply) => {
    if (!sandboxClient.configured()) return reply.send({ configured: false, reachable: false });
    try { return reply.send({ configured: true, reachable: true, status: await sandboxClient.status(AbortSignal.timeout(4000)) }); }
    catch { return reply.send({ configured: true, reachable: false }); }
  });

  fastify.get('/api/agent/security/config', { preHandler: admin }, async (_req, reply) =>
    reply.send(await agentExecutionConfigService.get()));

  fastify.put('/api/agent/security/config', { preHandler: admin }, async (request, reply) => {
    const actor = (request as any).user as ActorContext;
    if (!strictBooleanBody(request.body, ['approvalEnabled', 'restrictedNetworkEnabled'])) {
      return reply.code(400).send({ reasonCode: 'EXECUTION_CONFIG_UPDATE_INVALID' });
    }
    const body = request.body as AgentExecutionConfigUpdate;
    const current = await agentExecutionConfigService.get();
    if (body.restrictedNetworkEnabled && !current.restrictedNetworkEnabled
      && !await requireSandboxCapability(actor, restrictedNetworkReady, 'SANDBOX_NETWORK_NOT_READY', 'agent_sandbox_network_enabled', reply)) {
      return reply;
    }
    const pairs = [
      ['approvalEnabled', 'agent_tool_approval_enabled'],
      ['restrictedNetworkEnabled', 'agent_sandbox_network_enabled'],
    ] as const;
    let updated;
    try {
      updated = await agentExecutionConfigService.set(body, actor.userId);
    } catch (error) {
      const reasonCode = error instanceof Error && error.message === 'EXECUTION_CONFIG_UPDATE_INVALID'
        ? error.message : 'EXECUTION_CONFIG_UPDATE_FAILED';
      for (const [field, configKey] of pairs) {
        if (body[field] !== undefined) {
          await auditLogManager.logConfigChange({
            userId: String(actor.userId), username: actor.username, configKey,
            oldValue: current[field], newValue: body[field], clientIp: request.ip,
            result: 'failure', errorMessage: reasonCode,
          }).catch(() => request.log.error({ reasonCode: 'EXECUTION_CONFIG_FAILURE_AUDIT_FAILED' }, 'Failed to persist execution config failure audit'));
        }
      }
      return reply.code(reasonCode === 'EXECUTION_CONFIG_UPDATE_INVALID' ? 400 : 500).send({ reasonCode });
    }
    try {
      for (const [field, configKey] of pairs) {
        if (current[field] !== updated[field]) {
          await auditLogManager.logConfigChange({
            userId: String(actor.userId), username: actor.username, configKey,
            oldValue: current[field], newValue: updated[field], clientIp: request.ip,
          });
        }
      }
    } catch { return reply.code(500).send({ reasonCode: 'EXECUTION_CONFIG_UPDATE_FAILED' }); }
    return reply.send(updated);
  });

  fastify.get('/api/agent/security/sandbox/config', { preHandler: admin }, async (_req, reply) =>
    reply.send(await agentSandboxConfigService.get()));

  fastify.put('/api/agent/security/sandbox/config', { preHandler: admin }, async (request, reply) => {
    const actor = (request as any).user as ActorContext;
    if (!strictBooleanBody(request.body, ['enabled']) || Object.keys(request.body).length !== 1) {
      return reply.code(400).send({ reasonCode: 'SANDBOX_CONFIG_UPDATE_INVALID' });
    }
    const enabled = (request.body as { enabled: boolean }).enabled;
    const current = await agentSandboxConfigService.get();
    if (enabled && !await requireSandboxCapability(actor, sandboxReady, 'SANDBOX_NOT_READY', 'agent_sandbox_enabled', reply)) {
      return reply;
    }
    try {
      const updated = await agentSandboxConfigService.set(enabled, actor.userId);
      await auditLogManager.logConfigChange({
        userId: String(actor.userId), username: actor.username, configKey: 'agent_sandbox_enabled',
        oldValue: current.enabled, newValue: updated.enabled, clientIp: request.ip,
      });
      return reply.send(updated);
    } catch (error) {
      const reasonCode = error instanceof Error && /^[A-Z0-9_]+$/.test(error.message) ? error.message : 'SANDBOX_CONFIG_UPDATE_FAILED';
      await auditLogManager.logConfigChange({
        userId: String(actor.userId), username: actor.username, configKey: 'agent_sandbox_enabled',
        oldValue: current.enabled, newValue: enabled, clientIp: request.ip, result: 'failure', errorMessage: reasonCode,
      }).catch((auditError) => console.error('[AgentSecurity] Failed to persist sandbox config failure audit:', auditError));
      return reply.code(reasonCode === 'SANDBOX_CONFIG_UPDATE_INVALID' ? 400 : 500).send({ reasonCode });
    }
  });
}
