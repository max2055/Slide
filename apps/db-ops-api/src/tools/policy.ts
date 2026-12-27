import { randomUUID } from 'node:crypto';
import type { ActorContext } from '../auth/actor-context.js';
import { normalizeToolResult, type AnyAgentTool, type PolicyDecision, type ToolExecutionContext, type ToolPolicy, type ToolPolicyReasonCode, type ToolPolicyResource, type ToolResult } from './types.js';
import { getToolSecurityDefinition, type ToolInstanceAccessLevel } from './security-catalog.js';
import { hasPermission } from '../auth/require-permission.js';
import { resolveToolResource, resolveToolResourceFromArgs } from './resource-resolver.js';
import { findPlaintextCredentialArgViolations, rejectPlaintextCredentialArgs, toolAcceptsCredentialRef } from './credential-guard.js';
import {
  ALLOWED_HERTZBEAT_RESOURCE_KINDS, validateAdoptMonitorArgs, validateDeleteUnclaimedMonitorArgs,
  validateSyncOrRebuildMonitorArgs, validateUpdateAlertRuleBindingsArgs,
} from './hertzbeat-tool-validation.js';
import { getAgentToolApprovalService, type ApprovalConsumeOptions, type ApprovalConsumeResult, type ApprovalRequestOptions } from '../security/agent-tool-approval-service.js';
import { agentToolAuditService, type AgentToolAuditRecord, type AuditExecutor } from '../security/agent-tool-audit-service.js';
import { agentSecurityPolicyService } from '../security/agent-security-policy-service.js';
import { classifyExecuteCodeRisk, type ExecuteCodeRisk } from '../security/execute-code-risk.js';
import { AgentToolApprovalExecution, type ApprovalExecution } from '../security/agent-tool-approval-execution.js';
import { agentExecutionConfigService } from '../security/agent-execution-config-service.js';

export function isToolAllowed(name: string, policy: ToolPolicy): boolean {
  const allow = policy.allow ?? ['*'], denyList = policy.deny ?? [];
  return !denyList.includes(name) && (allow.includes('*') || allow.includes(name));
}
export function resolveToolPolicy(policy: ToolPolicy): { allowAll: boolean; allowed: Set<string>; denied: Set<string> } {
  const allow = policy.allow ?? ['*'];
  return { allowAll: allow.includes('*'), allowed: new Set(allow), denied: new Set(policy.deny ?? []) };
}
export function applyToolPolicy(tools: AnyAgentTool[], roleName: string, isOwner: boolean, policy: ToolPolicy = { allow: ['*'], deny: [] }): AnyAgentTool[] {
  return tools.filter((t) => isToolAllowed(t.name, policy) && (!t.ownerOnly || (isOwner && roleName === 'admin')));
}

function deny(
  reasonCode: Exclude<ToolPolicyReasonCode, 'ALLOW'>, actor: ActorContext | undefined, tool: AnyAgentTool,
  args: Record<string, unknown>, resource: ToolPolicyResource = resolveToolResourceFromArgs(tool.name, args),
): PolicyDecision {
  return {
    allow: false, reasonCode, actor: actor ? { userId: actor.userId, username: actor.username, roles: actor.roles } : null,
    tool: tool.name, resource, approvalId: typeof args.approvalId === 'string' ? args.approvalId : undefined, requestId: actor?.requestId,
  };
}

const actorHasPermission = (actor: ActorContext, permission: string): boolean =>
  actor.username.toLowerCase() === 'admin' || actor.roles.includes('admin') || hasPermission(new Set(actor.permissions), permission);
const INSTANCE_LEVEL_RANK: Record<ToolInstanceAccessLevel, number> = { 'read-only': 1, 'read-write': 2, admin: 3 };

function hasRequiredInstanceLevel(actor: ActorContext, instanceId: number, requiredLevel: ToolInstanceAccessLevel): boolean {
  if (actor.resourceBoundary && !actor.resourceBoundary.instanceIds.includes(instanceId)) return false;
  if (actorHasPermission(actor, 'instance:*')) return true;
  const level = actor.instanceScopes[instanceId];
  return Boolean(level && INSTANCE_LEVEL_RANK[level] >= INSTANCE_LEVEL_RANK[requiredLevel]);
}
const actorSatisfiesAnyPermission = (actor: ActorContext, anyPermissions?: readonly string[]): boolean =>
  !anyPermissions?.length || anyPermissions.some((p) => actorHasPermission(actor, p));

export function canActorDiscoverTool(actor: ActorContext, tool: AnyAgentTool): boolean {
  const security = getToolSecurityDefinition(tool.name);
  if (!security || security.audience !== 'actor') return false;
  if (tool.ownerOnly && !actor.roles.includes('admin')) return false;
  if ((tool.name === 'query_tier2_monitor' || tool.name === 'discover_database_endpoints') && (actor.principalKind === 'service' || actor.resourceBoundary)) return false;
  const perms = new Set([...security.permissions, ...(tool.requiredPermissions ?? [])]);
  return [...perms].every((p) => actorHasPermission(actor, p)) && actorSatisfiesAnyPermission(actor, security.anyPermissions);
}

const INVENTORY_CREATE_TOOLS = new Set([
  'slide_add_database', 'slide_batch_add_databases', 'slide_add_server',
  'slide_bootstrap_server_readonly_user', 'slide_batch_bootstrap_servers_readonly_user', 'slide_add_network_device',
]);
const INVENTORY_DIRECT_MUTATION_RESOURCES = new Set(['database-target', 'instance', 'server', 'network_device']);
const HERTZBEAT_HUMAN_UNBOUNDED_TOOLS = new Set([
  'slide_list_unclaimed_monitors', 'slide_adopt_monitor', 'slide_delete_unclaimed_monitor', 'slide_sync_monitor',
  'slide_rebuild_monitor', 'slide_get_hertzbeat_config', 'slide_check_hertzbeat_health', 'slide_reconcile_hertzbeat_inventory',
  'slide_get_alert_rule_bindings', 'slide_update_alert_rule_bindings',
  'slide_get_hertzbeat_template', 'slide_preview_hertzbeat_template_change', 'slide_apply_hertzbeat_template', 'slide_rollback_hertzbeat_template',
  'query_tier2_monitor',
]);
const HERTZBEAT_RESOURCE_WRITE_TOOLS = new Set(['slide_sync_monitor', 'slide_rebuild_monitor']);
const DIRECT_READONLY_DIAGNOSTIC_TOOLS = new Set(['execute_sql_readonly', 'slide_explain_sql', 'slide_get_schema_objects', 'collect_server_diagnostics', 'execute_ssh_readonly', 'slide_discover_host_databases']);
const NETWORK_SCAN_TOOLS = new Set(['discover_database_endpoints']);
const RESOURCE_WRITE_PERM: Record<string, string> = { instance: 'instance:update', server: 'servers:manage', network_device: 'network_devices:manage' };

export function decideToolPolicy(
  actor: ActorContext | undefined, tool: AnyAgentTool, args: Record<string, unknown>,
  resolvedResource: ToolPolicyResource = resolveToolResourceFromArgs(tool.name, args),
  approvalConsumed = false, approvalRequiredOverride?: boolean, allowPlaintextCredentials = false,
): PolicyDecision {
  const fail = (code: Exclude<ToolPolicyReasonCode, 'ALLOW'>) => deny(code, actor, tool, args, resolvedResource);
  const security = getToolSecurityDefinition(tool.name);
  if (!security) return fail('SECURITY_METADATA_MISSING');
  if (!actor) return fail('MISSING_ACTOR');
  if (security.audience !== 'actor') return fail('INTERNAL_TOOL_DENIED');
  if (tool.ownerOnly && !actor.roles.includes('admin')) return fail('OWNER_REQUIRED');
  const acceptsCredRef = toolAcceptsCredentialRef(tool);
  if (findPlaintextCredentialArgViolations(args, {
    allowCredentialRef: acceptsCredRef,
    allowPlaintextCredential: allowPlaintextCredentials && acceptsCredRef,
  }).length > 0) {
    return fail('PLAINTEXT_CREDENTIAL_DENIED');
  }
  const requiredPermissions = new Set([...security.permissions, ...(tool.requiredPermissions ?? [])]);
  if ([...requiredPermissions].some((p) => !actorHasPermission(actor, p)) || !actorSatisfiesAnyPermission(actor, security.anyPermissions)) {
    return fail('MISSING_PERMISSION');
  }
  const isHbHuman = HERTZBEAT_HUMAN_UNBOUNDED_TOOLS.has(tool.name);
  const isNetScan = NETWORK_SCAN_TOOLS.has(tool.name);
  const isInvWriteOrProbe = (security.effect === 'write' && INVENTORY_DIRECT_MUTATION_RESOURCES.has(security.resource))
    || INVENTORY_CREATE_TOOLS.has(tool.name) || tool.name === 'slide_probe_database';
  if ((isInvWriteOrProbe || isHbHuman || isNetScan || DIRECT_READONLY_DIAGNOSTIC_TOOLS.has(tool.name)) && actor.principalKind === 'service') return fail('SERVICE_ACTOR_DENIED');
  if ((INVENTORY_CREATE_TOOLS.has(tool.name) || isHbHuman || isNetScan) && actor.resourceBoundary) return fail('RESOURCE_BOUNDARY_DENIED');
  if (resolvedResource.error) return fail(resolvedResource.error);

  if (HERTZBEAT_RESOURCE_WRITE_TOOLS.has(tool.name)) {
    if (!validateSyncOrRebuildMonitorArgs(args).ok) return fail('RESOURCE_INVALID');
    const neededPerm = RESOURCE_WRITE_PERM[resolvedResource.type];
    if (!neededPerm) return fail('RESOURCE_INVALID');
    if (!actorHasPermission(actor, neededPerm)) return fail('MISSING_PERMISSION');
  } else if (tool.name === 'slide_list_unclaimed_monitors') {
    const canKind = {
      instance: actorHasPermission(actor, 'instance:create') && actorHasPermission(actor, 'instance:manage'),
      server: actorHasPermission(actor, 'servers:manage'),
      'network-device': actorHasPermission(actor, 'network_devices:manage'),
    };
    if (args.resource_kind !== undefined) {
      if (typeof args.resource_kind !== 'string' || !ALLOWED_HERTZBEAT_RESOURCE_KINDS.has(args.resource_kind as any)) return fail('RESOURCE_INVALID');
      if (!canKind[args.resource_kind as keyof typeof canKind]) return fail('MISSING_PERMISSION');
    } else if (!canKind.instance && !canKind.server && !canKind['network-device']) return fail('MISSING_PERMISSION');
  } else if (tool.name === 'slide_reconcile_hertzbeat_inventory') {
    const canKind = {
      instance: actorHasPermission(actor, 'instance:manage'),
      server: actorHasPermission(actor, 'servers:manage'),
      'network-device': actorHasPermission(actor, 'network_devices:manage'),
    };
    if (args.resource_kind !== undefined) {
      if (typeof args.resource_kind !== 'string' || !ALLOWED_HERTZBEAT_RESOURCE_KINDS.has(args.resource_kind as any)) return fail('RESOURCE_INVALID');
      if (!canKind[args.resource_kind as keyof typeof canKind]) return fail('MISSING_PERMISSION');
    } else if (!canKind.instance && !canKind.server && !canKind['network-device']) return fail('MISSING_PERMISSION');
  } else if (tool.name === 'slide_adopt_monitor') {
    const validated = validateAdoptMonitorArgs(args);
    if (!validated.ok) return fail('RESOURCE_INVALID');
    const { resourceKind: kind, mode, resourceId: targetId } = validated.value;
    if (kind === 'instance') {
      if (mode === 'create' && !(actorHasPermission(actor, 'instance:create') && actorHasPermission(actor, 'instance:manage'))) return fail('MISSING_PERMISSION');
      if (mode === 'link') {
        if (!actorHasPermission(actor, 'instance:manage')) return fail('MISSING_PERMISSION');
        if (targetId === undefined) return fail('RESOURCE_INVALID');
        if (!hasRequiredInstanceLevel(actor, targetId, 'read-only')) return fail('INSTANCE_SCOPE_DENIED');
        if (!hasRequiredInstanceLevel(actor, targetId, 'read-write')) return fail('INSTANCE_SCOPE_LEVEL_DENIED');
      }
    } else if ((kind === 'server' && !actorHasPermission(actor, 'servers:manage')) || (kind === 'network-device' && !actorHasPermission(actor, 'network_devices:manage'))) {
      return fail('MISSING_PERMISSION');
    }
  } else if (tool.name === 'slide_delete_unclaimed_monitor' && !validateDeleteUnclaimedMonitorArgs(args).ok) return fail('RESOURCE_INVALID');
  else if (tool.name === 'slide_update_alert_rule_bindings' && !validateUpdateAlertRuleBindingsArgs(args).ok) return fail('RESOURCE_INVALID');

  if ((resolvedResource.serverId !== undefined && actor.resourceBoundary && !actor.resourceBoundary.serverIds.includes(resolvedResource.serverId))
    || (resolvedResource.networkDeviceId !== undefined && actor.resourceBoundary && !actor.resourceBoundary.networkDeviceIds.includes(resolvedResource.networkDeviceId))) {
    return fail('RESOURCE_SCOPE_DENIED');
  }
  const instanceId = resolvedResource.instanceId;
  if (instanceId !== undefined && !hasRequiredInstanceLevel(actor, instanceId, 'read-only')) return fail('INSTANCE_SCOPE_DENIED');
  const reqLevel: ToolInstanceAccessLevel = security.requiredInstanceLevel ?? (security.effect === 'write' ? 'read-write' : 'read-only');
  if (instanceId !== undefined && reqLevel !== 'read-only' && !hasRequiredInstanceLevel(actor, instanceId, reqLevel)) return fail('INSTANCE_SCOPE_LEVEL_DENIED');
  if (approvalRequiredOverride ?? (tool.requiresApproval || security.approval !== 'never')) {
    if (typeof args.approvalId !== 'string' || !args.approvalId) return fail('APPROVAL_REQUIRED');
    if (!approvalConsumed) return fail('INVALID_APPROVAL');
  }
  return {
    allow: true, reasonCode: 'ALLOW', actor: { userId: actor.userId, username: actor.username, roles: actor.roles },
    tool: tool.name, resource: resolvedResource, approvalId: typeof args.approvalId === 'string' ? args.approvalId : undefined, requestId: actor.requestId,
  };
}

export interface ToolApprovalAuthorizer {
  authorize?(
    actor: ActorContext, tool: AnyAgentTool, args: Record<string, unknown>, resource: ToolPolicyResource,
    options: ApprovalConsumeOptions | undefined, audit: (outcome: ApprovalConsumeResult, connection: AuditExecutor) => Promise<void>, signal?: AbortSignal,
  ): Promise<ApprovalExecution>;
  consume(actor: ActorContext, tool: AnyAgentTool, args: Record<string, unknown>, resource: ToolPolicyResource, options?: ApprovalConsumeOptions): Promise<boolean | ApprovalConsumeResult>;
}
export interface ToolApprovalRequester {
  submit(actor: ActorContext, tool: AnyAgentTool, args: Record<string, unknown>, resource: ToolPolicyResource, options?: ApprovalRequestOptions): Promise<{ id: string; expiresAt: Date }>;
}
export interface ToolExecutionOptions {
  sessionKey?: string; investigationId?: string; approvalRequester?: ToolApprovalRequester;
  signal?: AbortSignal; idempotencyKey?: string; progressCallback?: ToolExecutionContext['progressCallback'];
}
export interface ToolAuditRecorder { record(record: AgentToolAuditRecord, transaction?: AuditExecutor): Promise<void>; }
export class ToolPolicyDeniedError extends Error {
  constructor(readonly actor: ActorContext, readonly decision: PolicyDecision) { super(decision.reasonCode); }
}

const persistentApprovalAuthorizer: ToolApprovalAuthorizer = {
  async authorize(actor, tool, args, resource, options, audit, signal) {
    const binding = getAgentToolApprovalService().binding(actor, tool, args, resource);
    return new AgentToolApprovalExecution().authorize(String(args.approvalId), binding.bindingHash, actor.userId, actor.requestId, options, audit, signal);
  },
  async consume(actor, tool, args, resource, options) {
    const approvalId = typeof args.approvalId === 'string' ? args.approvalId : '';
    if (!approvalId) return false;
    try {
      const svc = getAgentToolApprovalService();
      return await svc.consumeApprovedDetailed(approvalId, svc.binding(actor, tool, args, resource).bindingHash, actor.userId, options);
    } catch { return false; }
  },
};

const APPROVAL_FAILURE_META = {
  APPROVAL_PENDING: { status: 'pending', error: 'Approval is pending operator review' },
  APPROVAL_REJECTED: { status: 'rejected', error: 'Approval was rejected by an operator' },
  APPROVAL_EXPIRED: { status: 'expired', error: 'Approval has expired' },
  APPROVAL_CONSUMED: { status: 'consumed', error: 'Approval has already been consumed' },
} as const;

export async function executeToolWithPolicy(
  actor: ActorContext | undefined, tool: AnyAgentTool, args: Record<string, unknown>,
  resourceResolver: (toolName: string, args: Record<string, unknown>, actor?: ActorContext) => Promise<ToolPolicyResource> = (n, a, cur) => resolveToolResource(n, a, undefined, cur),
  approvalAuthorizer: ToolApprovalAuthorizer = persistentApprovalAuthorizer,
  auditRecorder: ToolAuditRecorder = agentToolAuditService,
  agentId?: string, executionOptions?: ToolExecutionOptions,
): Promise<{ decision: PolicyDecision; result: ToolResult }> {
  const policyResult = (decision: PolicyDecision, result: ToolResult) => ({ decision, result: normalizeToolResult(result, tool.name) });
  const resource = await resourceResolver(tool.name, args, actor);
  const security = getToolSecurityDefinition(tool.name);
  const risk: ExecuteCodeRisk | undefined = tool.name === 'execute_code'
    ? classifyExecuteCodeRisk({ runtime: String(args.runtime ?? ''), code: String(args.code ?? ''), files: Array.isArray(args.files) ? args.files : undefined }) : undefined;
  const mandatoryApproval = security?.approval === 'mandatory';
  const execConfig = await agentExecutionConfigService.get();
  const approvalConfigEnabled = execConfig.approvalEnabled;
  const allowPlaintextCredentials = Boolean(execConfig.allowPlaintextCredentials);
  const approvalRequired = mandatoryApproval || Boolean(approvalConfigEnabled && (risk?.requiresApproval ?? Boolean(tool.requiresApproval || (security && security.approval !== 'never'))));
  const riskMeta = mandatoryApproval ? { riskLevel: 'high' as const, approvalScope: 'once' as const } : risk ? { riskLevel: risk.level, approvalScope: risk.scope } : undefined;
  const approvalOptions: ApprovalConsumeOptions | undefined = mandatoryApproval || risk?.requiresApproval
    ? { sessionKey: executionOptions?.sessionKey, riskLevel: riskMeta!.riskLevel } : undefined;
  const agentPolicy = agentId ? agentSecurityPolicyService.get(agentId) : undefined;
  const agentDecision = agentId && security ? agentSecurityPolicyService.evaluateTool(agentId, tool.name, security.effect, resource) : { allowed: true };
  let decision = agentDecision.allowed ? decideToolPolicy(actor, tool, args, resource, true, approvalRequired, allowPlaintextCredentials) : deny(agentDecision.reasonCode!, actor, tool, args, resource);
  if (riskMeta) decision = { ...decision, ...riskMeta };

  let execution: ApprovalExecution | undefined;
  const cancelled = () => policyResult(decision, { success: false, errorCode: 'TOOL_EXECUTION_CANCELLED', error: 'Tool execution cancelled before handler start' });
  if (executionOptions?.signal?.aborted) return cancelled();
  const invocationId = randomUUID();
  const applyApproval = (outcome: boolean | ApprovalConsumeResult) => {
    const approved = typeof outcome === 'boolean' ? outcome : outcome.approved;
    if (!approved) decision = { ...decision, allow: false, reasonCode: typeof outcome !== 'boolean' && outcome.failure ? outcome.failure : 'INVALID_APPROVAL' };
  };
  if (actor) {
    try {
      if (decision.allow && approvalRequired && approvalAuthorizer.authorize) {
        execution = await approvalAuthorizer.authorize(actor, tool, args, resource, approvalOptions, async (outcome, conn) => {
          applyApproval(outcome);
          await auditRecorder.record({ phase: 'decision', actor, decision, args, agentId, agentPolicy, invocationId }, conn);
        }, executionOptions?.signal);
        applyApproval(execution);
      } else {
        await auditRecorder.record({ phase: 'decision', actor, decision, args, agentId, agentPolicy, invocationId });
        if (executionOptions?.signal?.aborted) return cancelled();
        if (decision.allow && approvalRequired) applyApproval(await approvalAuthorizer.consume(actor, tool, args, resource, approvalOptions));
      }
    } catch (error) {
      if (error instanceof Error && error.message === 'TOOL_EXECUTION_CANCELLED') return cancelled();
      if (decision.allow) {
        decision = deny('AUDIT_UNAVAILABLE', actor, tool, args, resource);
        return policyResult(decision, {
          success: false, errorCode: decision.reasonCode, error: 'Tool access denied',
          ...(approvalRequired ? { data: { approvalId: args.approvalId, requestId: actor.requestId, recovery: 'check-approval-and-execution-intent-before-retry' } } : {}),
        });
      }
    }
  }

  if (actor && decision.reasonCode === 'APPROVAL_REQUIRED') {
    try {
      const requestOptions: ApprovalRequestOptions | undefined = mandatoryApproval || risk?.requiresApproval
        ? { scope: riskMeta!.approvalScope, sessionKey: executionOptions?.sessionKey, riskLevel: riskMeta!.riskLevel } : undefined;
      const approval = await (executionOptions?.approvalRequester ?? getAgentToolApprovalService()).submit(actor, tool, args, resource, requestOptions);
      decision = { ...decision, approvalId: approval.id };
      return policyResult(decision, {
        success: false, errorCode: decision.reasonCode, error: 'Tool access requires approval',
        data: { approvalId: approval.id, expiresAt: approval.expiresAt.toISOString(), ...(riskMeta ?? {}) },
      });
    } catch (error) {
      console.error('[AgentToolApproval] Failed to persist approval request:', error);
      return policyResult(deny('AUDIT_UNAVAILABLE', actor, tool, args, resource), { success: false, errorCode: 'AUDIT_UNAVAILABLE', error: 'Approval request unavailable' });
    }
  }
  if (!decision.allow && decision.reasonCode in APPROVAL_FAILURE_META) {
    const meta = APPROVAL_FAILURE_META[decision.reasonCode as keyof typeof APPROVAL_FAILURE_META];
    return policyResult(decision, { success: false, errorCode: decision.reasonCode, error: meta.error, data: { approvalId: args.approvalId, status: meta.status } });
  }
  if (!decision.allow || !actor) {
    if (decision.reasonCode === 'PLAINTEXT_CREDENTIAL_DENIED') {
      return policyResult(decision, rejectPlaintextCredentialArgs(args, { allowCredentialRef: toolAcceptsCredentialRef(tool) })
        ?? { success: false, status: 'error', errorCode: 'PLAINTEXT_CREDENTIAL_DENIED', error: '禁止向 Agent Tool 传递明文凭据' });
    }
    if (decision.reasonCode === 'AMBIGUOUS_INSTANCE_NAME') {
      return policyResult(decision, {
        success: false, status: 'error', errorCode: 'AMBIGUOUS_INSTANCE_NAME', error: '同名实例存在于多个环境，请改用实例 ID',
        next_actions: ['使用 instance_id 指定要更新的实例，不要用新的 environment 选择现有实例'],
      });
    }
    return policyResult(decision, { success: false, errorCode: decision.reasonCode, error: 'Tool access denied' });
  }

  const context: ToolExecutionContext = {
    actor, userId: actor.userId, userRole: actor.roles[0], instanceId: decision.resource.instanceId, policyDecision: decision,
    sessionId: executionOptions?.sessionKey, investigationId: executionOptions?.investigationId,
    signal: executionOptions?.signal, idempotencyKey: executionOptions?.idempotencyKey, progressCallback: executionOptions?.progressCallback,
    allowPlaintextCredentials,
  };
  if (context.signal?.aborted) {
    try { await execution?.releaseBeforeHandler?.(); }
    catch {
      return policyResult(decision, {
        success: false, errorCode: 'AUDIT_UNAVAILABLE', error: 'Approval recovery unavailable; reconcile execution before retry',
        data: { executionId: execution?.executionId, handlerStarted: false, recovery: 'reconcile-before-new-approval' },
      });
    }
    return cancelled();
  }
  let result: ToolResult;
  try { result = await tool.handler(args, context); }
  catch (error) {
    if (error instanceof ToolPolicyDeniedError) { actor = error.actor; decision = error.decision; result = { success: false, errorCode: decision.reasonCode, error: 'Tool access denied' }; }
    else { console.error(`[AgentTool] Handler failed for ${tool.name}`); result = { success: false, errorCode: 'TOOL_EXECUTION_FAILED', error: 'Tool execution failed' }; }
  }
  let resultAuditFailed = false, finishFailed = false;
  try { await auditRecorder.record({ phase: 'result', actor, decision, args, result, agentId, agentPolicy, invocationId }); }
  catch { resultAuditFailed = true; console.error('[AgentToolAudit] Failed to persist tool result', { tool: tool.name, requestId: actor.requestId, approvalId: decision.approvalId, executionId: execution?.executionId }); }
  try { await execution?.finish?.(); }
  catch { finishFailed = true; console.error('[AgentToolApproval] Failed to finish execution', { tool: tool.name, requestId: actor.requestId, approvalId: decision.approvalId, executionId: execution?.executionId }); }
  if (resultAuditFailed || finishFailed) {
    const details = {
      resultAudit: resultAuditFailed ? 'unavailable' : 'persisted',
      approvalExecution: finishFailed ? 'unavailable' : execution?.finish ? 'finished' : 'not_applicable',
      executionId: execution?.executionId, approvalId: decision.approvalId, requestId: actor.requestId,
    };
    const next_actions = ['工具已执行，不要重放；请核对结果审计和审批执行状态后人工对账'];
    if (tool.name === 'execute_code') return policyResult(decision, { success: false, errorCode: 'AUDIT_UNAVAILABLE', error: 'Tool result unavailable', details, next_actions });
    return policyResult(decision, {
      ...result, status: result.success ? 'warning' : 'error',
      summary: `${result.summary ?? (result.success ? '工具执行完成' : '工具执行失败')}；${resultAuditFailed ? '结果审计未持久化' : '结果审计已持久化'}${finishFailed ? '；审批执行收尾失败' : ''}`,
      details: { ...result.details, ...details }, next_actions,
    });
  }
  return policyResult(decision, result);
}
