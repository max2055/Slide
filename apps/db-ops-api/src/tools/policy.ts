import { randomUUID } from 'node:crypto';
import type { ActorContext } from '../auth/actor-context.js';
import { normalizeToolResult, type AnyAgentTool, type PolicyDecision, type ToolExecutionContext, type ToolPolicy, type ToolPolicyReasonCode, type ToolResult } from './types.js';
import { getToolSecurityDefinition, type ToolInstanceAccessLevel } from './security-catalog.js';
import { hasPermission } from '../auth/require-permission.js';
import { resolveToolResource, resolveToolResourceFromArgs } from './resource-resolver.js';
import {
  findPlaintextCredentialArgViolations,
  rejectPlaintextCredentialArgs,
  toolAcceptsCredentialRef,
} from './credential-guard.js';
import {
  ALLOWED_HERTZBEAT_RESOURCE_KINDS,
  validateAdoptMonitorArgs,
  validateDeleteUnclaimedMonitorArgs,
  validateSyncOrRebuildMonitorArgs,
  validateUpdateAlertRuleBindingsArgs,
} from './hertzbeat-tool-validation.js';
import type { ToolPolicyResource } from './types.js';
import { getAgentToolApprovalService } from '../security/agent-tool-approval-service.js';
import type { ApprovalConsumeOptions, ApprovalConsumeResult, ApprovalRequestOptions } from '../security/agent-tool-approval-service.js';
import { agentToolAuditService, type AgentToolAuditRecord } from '../security/agent-tool-audit-service.js';
import { agentSecurityPolicyService } from '../security/agent-security-policy-service.js';
import { classifyExecuteCodeRisk, type ExecuteCodeRisk } from '../security/execute-code-risk.js';
import { AgentToolApprovalExecution, type ApprovalExecution } from '../security/agent-tool-approval-execution.js';
import type { AuditExecutor } from '../security/agent-tool-audit-service.js';
import { agentExecutionConfigService } from '../security/agent-execution-config-service.js';

/** Backward-compatible catalog filtering helpers. Runtime authorization uses decideToolPolicy. */
export function isToolAllowed(name: string, policy: ToolPolicy): boolean {
  const allow = policy.allow ?? ['*'];
  const deny = policy.deny ?? [];
  if (deny.includes(name)) return false;
  return allow.includes('*') || allow.includes(name);
}

export function resolveToolPolicy(policy: ToolPolicy): { allowAll: boolean; allowed: Set<string>; denied: Set<string> } {
  const allow = policy.allow ?? ['*'];
  return { allowAll: allow.includes('*'), allowed: new Set(allow), denied: new Set(policy.deny ?? []) };
}

export function applyToolPolicy(tools: AnyAgentTool[], roleName: string, isOwner: boolean, policy: ToolPolicy = { allow: ['*'], deny: [] }): AnyAgentTool[] {
  return tools.filter((tool) => isToolAllowed(tool.name, policy) && (!tool.ownerOnly || (isOwner && roleName === 'admin')));
}

function deny(
  reasonCode: Exclude<ToolPolicyReasonCode, 'ALLOW'>,
  actor: ActorContext | undefined,
  tool: AnyAgentTool,
  args: Record<string, unknown>,
  resource: ToolPolicyResource = resolveToolResourceFromArgs(tool.name, args),
): PolicyDecision {
  return {
    allow: false,
    reasonCode,
    actor: actor ? { userId: actor.userId, username: actor.username, roles: actor.roles } : null,
    tool: tool.name,
    resource,
    approvalId: typeof args.approvalId === 'string' ? args.approvalId : undefined,
    requestId: actor?.requestId,
  };
}

function actorHasPermission(actor: ActorContext, permission: string): boolean {
  return actor.username.toLowerCase() === 'admin' || actor.roles.includes('admin') || hasPermission(new Set(actor.permissions), permission);
}

function hasGlobalInstanceAccess(actor: ActorContext): boolean {
  return actorHasPermission(actor, 'instance:*');
}

const INSTANCE_LEVEL_RANK: Record<ToolInstanceAccessLevel, number> = {
  'read-only': 1,
  'read-write': 2,
  admin: 3,
};

function hasRequiredInstanceLevel(
  actor: ActorContext,
  instanceId: number,
  requiredLevel: ToolInstanceAccessLevel,
): boolean {
  if (actor.resourceBoundary && !actor.resourceBoundary.instanceIds.includes(instanceId)) return false;
  if (hasGlobalInstanceAccess(actor)) return true;
  const level = actor.instanceScopes[instanceId];
  if (!level) return false;
  return INSTANCE_LEVEL_RANK[level] >= INSTANCE_LEVEL_RANK[requiredLevel];
}

function actorSatisfiesAnyPermission(actor: ActorContext, anyPermissions: readonly string[] | undefined): boolean {
  if (!anyPermissions || anyPermissions.length === 0) return true;
  return anyPermissions.some((permission) => actorHasPermission(actor, permission));
}

export function canActorDiscoverTool(actor: ActorContext, tool: AnyAgentTool): boolean {
  const security = getToolSecurityDefinition(tool.name);
  if (!security || security.audience !== 'actor') return false;
  if (tool.ownerOnly && !actor.roles.includes('admin')) return false;
  if (tool.name === 'query_tier2_monitor' && (actor.principalKind === 'service' || actor.resourceBoundary)) {
    return false;
  }
  const permissions = new Set([...security.permissions, ...(tool.requiredPermissions ?? [])]);
  if (![...permissions].every((permission) => actorHasPermission(actor, permission))) {
    return false;
  }
  return actorSatisfiesAnyPermission(actor, security.anyPermissions);
}

const INVENTORY_CREATE_TOOLS = new Set([
  'slide_add_database',
  'slide_add_server',
  'slide_add_network_device',
]);

const INVENTORY_DIRECT_MUTATION_RESOURCES = new Set([
  'database-target',
  'instance',
  'server',
  'network_device',
]);

const HERTZBEAT_HUMAN_UNBOUNDED_TOOLS = new Set([
  'slide_list_unclaimed_monitors',
  'slide_adopt_monitor',
  'slide_delete_unclaimed_monitor',
  'slide_sync_monitor',
  'slide_rebuild_monitor',
  'slide_get_hertzbeat_config',
  'slide_get_alert_rule_bindings',
  'slide_update_alert_rule_bindings',
  'query_tier2_monitor',
]);

const HERTZBEAT_RESOURCE_WRITE_TOOLS = new Set([
  'slide_sync_monitor',
  'slide_rebuild_monitor',
]);

const DIRECT_READONLY_DIAGNOSTIC_TOOLS = new Set([
  'execute_sql_readonly',
  'slide_explain_sql',
  'slide_get_schema_objects',
  'collect_server_diagnostics',
  'execute_ssh_readonly',
]);

/**
 * Deterministic, fail-closed policy check for an LLM tool call. The caller must
 * invoke this immediately before the handler; it is deliberately independent
 * from the model-provided context.
 */
export function decideToolPolicy(
  actor: ActorContext | undefined,
  tool: AnyAgentTool,
  args: Record<string, unknown>,
  resolvedResource: ToolPolicyResource = resolveToolResourceFromArgs(tool.name, args),
  approvalConsumed = false,
  approvalRequiredOverride?: boolean,
): PolicyDecision {
  const security = getToolSecurityDefinition(tool.name);
  if (!security) return deny('SECURITY_METADATA_MISSING', actor, tool, args, resolvedResource);
  if (!actor) return deny('MISSING_ACTOR', actor, tool, args, resolvedResource);
  if (security.audience !== 'actor') return deny('INTERNAL_TOOL_DENIED', actor, tool, args, resolvedResource);
  if (tool.ownerOnly && !actor.roles.includes('admin')) return deny('OWNER_REQUIRED', actor, tool, args, resolvedResource);
  // Reject plaintext credential arguments BEFORE approval submission or handler entry
  // so no forbidden credential payload ever enters the approval queue.
  const credentialViolations = findPlaintextCredentialArgViolations(args, {
    allowCredentialRef: toolAcceptsCredentialRef(tool),
  });
  if (credentialViolations.length > 0) {
    return deny('PLAINTEXT_CREDENTIAL_DENIED', actor, tool, args, resolvedResource);
  }
  const requiredPermissions = new Set([
    ...security.permissions,
    ...(tool.requiredPermissions ?? []),
  ]);
  if (
    [...requiredPermissions].some((permission) => !actorHasPermission(actor, permission))
    || !actorSatisfiesAnyPermission(actor, security.anyPermissions)
  ) {
    return deny('MISSING_PERMISSION', actor, tool, args, resolvedResource);
  }
  const isHertzBeatHumanUnbounded = HERTZBEAT_HUMAN_UNBOUNDED_TOOLS.has(tool.name);
  const isInventoryWriteOrProbe = (
    security.effect === 'write' && INVENTORY_DIRECT_MUTATION_RESOURCES.has(security.resource)
  ) || tool.name === 'slide_probe_database';
  const isDirectDiagnostic = DIRECT_READONLY_DIAGNOSTIC_TOOLS.has(tool.name);
  if ((isInventoryWriteOrProbe || isHertzBeatHumanUnbounded || isDirectDiagnostic) && actor.principalKind === 'service') {
    return deny('SERVICE_ACTOR_DENIED', actor, tool, args, resolvedResource);
  }
  if ((INVENTORY_CREATE_TOOLS.has(tool.name) || isHertzBeatHumanUnbounded) && actor.resourceBoundary) {
    return deny('RESOURCE_BOUNDARY_DENIED', actor, tool, args, resolvedResource);
  }
  if (resolvedResource.error) {
    return deny(resolvedResource.error, actor, tool, args, resolvedResource);
  }
  if (HERTZBEAT_RESOURCE_WRITE_TOOLS.has(tool.name)) {
    const validated = validateSyncOrRebuildMonitorArgs(args);
    if (!validated.ok) {
      return deny('RESOURCE_INVALID', actor, tool, args, resolvedResource);
    }
    const neededPerm = resolvedResource.type === 'instance'
      ? 'instance:update'
      : resolvedResource.type === 'server'
        ? 'servers:manage'
        : resolvedResource.type === 'network_device'
          ? 'network_devices:manage'
          : null;
    if (!neededPerm) {
      return deny('RESOURCE_INVALID', actor, tool, args, resolvedResource);
    }
    if (!actorHasPermission(actor, neededPerm)) {
      return deny('MISSING_PERMISSION', actor, tool, args, resolvedResource);
    }
  }
  if (tool.name === 'slide_list_unclaimed_monitors') {
    const canListInstance = actorHasPermission(actor, 'instance:create') && actorHasPermission(actor, 'instance:manage');
    const canListServer = actorHasPermission(actor, 'servers:manage');
    const canListNet = actorHasPermission(actor, 'network_devices:manage');
    if (args.resource_kind !== undefined) {
      if (typeof args.resource_kind !== 'string' || !ALLOWED_HERTZBEAT_RESOURCE_KINDS.has(args.resource_kind as any)) {
        return deny('RESOURCE_INVALID', actor, tool, args, resolvedResource);
      }
      const allowedKind = args.resource_kind === 'instance'
        ? canListInstance
        : args.resource_kind === 'server'
          ? canListServer
          : canListNet;
      if (!allowedKind) {
        return deny('MISSING_PERMISSION', actor, tool, args, resolvedResource);
      }
    } else if (!canListInstance && !canListServer && !canListNet) {
      return deny('MISSING_PERMISSION', actor, tool, args, resolvedResource);
    }
  }
  if (tool.name === 'slide_adopt_monitor') {
    const validated = validateAdoptMonitorArgs(args);
    if (!validated.ok) {
      return deny('RESOURCE_INVALID', actor, tool, args, resolvedResource);
    }
    const { resourceKind: kind, mode, resourceId: targetId } = validated.value;
    if (kind === 'instance') {
      if (mode === 'create' && !(actorHasPermission(actor, 'instance:create') && actorHasPermission(actor, 'instance:manage'))) {
        return deny('MISSING_PERMISSION', actor, tool, args, resolvedResource);
      }
      if (mode === 'link') {
        if (!actorHasPermission(actor, 'instance:manage')) {
          return deny('MISSING_PERMISSION', actor, tool, args, resolvedResource);
        }
        if (targetId === undefined) {
          return deny('RESOURCE_INVALID', actor, tool, args, resolvedResource);
        }
        if (!hasRequiredInstanceLevel(actor, targetId, 'read-only')) {
          return deny('INSTANCE_SCOPE_DENIED', actor, tool, args, resolvedResource);
        }
        if (!hasRequiredInstanceLevel(actor, targetId, 'read-write')) {
          return deny('INSTANCE_SCOPE_LEVEL_DENIED', actor, tool, args, resolvedResource);
        }
      }
    } else if (kind === 'server' && !actorHasPermission(actor, 'servers:manage')) {
      return deny('MISSING_PERMISSION', actor, tool, args, resolvedResource);
    } else if (kind === 'network-device' && !actorHasPermission(actor, 'network_devices:manage')) {
      return deny('MISSING_PERMISSION', actor, tool, args, resolvedResource);
    }
  }
  if (tool.name === 'slide_delete_unclaimed_monitor') {
    const validated = validateDeleteUnclaimedMonitorArgs(args);
    if (!validated.ok) {
      return deny('RESOURCE_INVALID', actor, tool, args, resolvedResource);
    }
  }
  if (tool.name === 'slide_update_alert_rule_bindings') {
    const validated = validateUpdateAlertRuleBindingsArgs(args);
    if (!validated.ok) {
      return deny('RESOURCE_INVALID', actor, tool, args, resolvedResource);
    }
  }
  if (
    resolvedResource.serverId !== undefined
    && actor.resourceBoundary
    && !actor.resourceBoundary.serverIds.includes(resolvedResource.serverId)
  ) {
    return deny('RESOURCE_SCOPE_DENIED', actor, tool, args, resolvedResource);
  }
  if (
    resolvedResource.networkDeviceId !== undefined
    && actor.resourceBoundary
    && !actor.resourceBoundary.networkDeviceIds.includes(resolvedResource.networkDeviceId)
  ) {
    return deny('RESOURCE_SCOPE_DENIED', actor, tool, args, resolvedResource);
  }
  const instanceId = resolvedResource.instanceId;
  if (instanceId !== undefined && !hasRequiredInstanceLevel(actor, instanceId, 'read-only')) {
    return deny('INSTANCE_SCOPE_DENIED', actor, tool, args, resolvedResource);
  }
  const requiredInstanceLevel: ToolInstanceAccessLevel =
    security.requiredInstanceLevel ?? (security.effect === 'write' ? 'read-write' : 'read-only');
  if (
    instanceId !== undefined
    && requiredInstanceLevel !== 'read-only'
    && !hasRequiredInstanceLevel(actor, instanceId, requiredInstanceLevel)
  ) {
    return deny('INSTANCE_SCOPE_LEVEL_DENIED', actor, tool, args, resolvedResource);
  }
  if (approvalRequiredOverride ?? (tool.requiresApproval || security.approval !== 'never')) {
    const approvalId = typeof args.approvalId === 'string' ? args.approvalId : '';
    if (!approvalId) return deny('APPROVAL_REQUIRED', actor, tool, args, resolvedResource);
    if (!approvalConsumed) return deny('INVALID_APPROVAL', actor, tool, args, resolvedResource);
  }
  return {
    allow: true,
    reasonCode: 'ALLOW',
    actor: { userId: actor.userId, username: actor.username, roles: actor.roles },
    tool: tool.name,
    resource: resolvedResource,
    approvalId: typeof args.approvalId === 'string' ? args.approvalId : undefined,
    requestId: actor.requestId,
  };
}

export interface ToolApprovalAuthorizer {
  authorize?(
    actor: ActorContext, tool: AnyAgentTool, args: Record<string, unknown>, resource: ToolPolicyResource,
    options: ApprovalConsumeOptions | undefined,
    audit: (outcome: ApprovalConsumeResult, connection: AuditExecutor) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<ApprovalExecution>;
  consume(
    actor: ActorContext,
    tool: AnyAgentTool,
    args: Record<string, unknown>,
    resource: ToolPolicyResource,
    options?: ApprovalConsumeOptions,
  ): Promise<boolean | ApprovalConsumeResult>;
}

export interface ToolApprovalRequester {
  submit(
    actor: ActorContext,
    tool: AnyAgentTool,
    args: Record<string, unknown>,
    resource: ToolPolicyResource,
    options?: ApprovalRequestOptions,
  ): Promise<{ id: string; expiresAt: Date }>;
}

export interface ToolExecutionOptions {
  sessionKey?: string;
  investigationId?: string;
  approvalRequester?: ToolApprovalRequester;
  signal?: AbortSignal;
  idempotencyKey?: string;
  progressCallback?: ToolExecutionContext['progressCallback'];
}

export interface ToolAuditRecorder {
  record(record: AgentToolAuditRecord, transaction?: AuditExecutor): Promise<void>;
}

/** A trusted handler guard rejected execution after the initial decision audit. */
export class ToolPolicyDeniedError extends Error {
  constructor(readonly actor: ActorContext, readonly decision: PolicyDecision) {
    super(decision.reasonCode);
  }
}

const persistentApprovalAuthorizer: ToolApprovalAuthorizer = {
  async authorize(actor, tool, args, resource, options, audit, signal) {
    const binding = getAgentToolApprovalService().binding(actor, tool, args, resource);
    return new AgentToolApprovalExecution().authorize(
      String(args.approvalId), binding.bindingHash, actor.userId, actor.requestId, options, audit, signal,
    );
  },
  async consume(actor, tool, args, resource, options): Promise<boolean | ApprovalConsumeResult> {
    const approvalId = typeof args.approvalId === 'string' ? args.approvalId : '';
    if (!approvalId) return false;
    try {
      const service = getAgentToolApprovalService();
      const binding = service.binding(actor, tool, args, resource);
      return await service.consumeApprovedDetailed(approvalId, binding.bindingHash, actor.userId, options);
    } catch {
      return false;
    }
  },
};

export async function executeToolWithPolicy(
  actor: ActorContext | undefined,
  tool: AnyAgentTool,
  args: Record<string, unknown>,
  // resolveToolResource's third argument is an optional lookup. The policy
  // contract passes the actor there, so the default adapter keeps them apart.
  resourceResolver: (toolName: string, args: Record<string, unknown>, actor?: ActorContext) => Promise<ToolPolicyResource>
    = (toolName, args, current) => resolveToolResource(toolName, args, undefined, current),
  approvalAuthorizer: ToolApprovalAuthorizer = persistentApprovalAuthorizer,
  auditRecorder: ToolAuditRecorder = agentToolAuditService,
  agentId?: string,
  executionOptions?: ToolExecutionOptions,
): Promise<{ decision: PolicyDecision; result: ToolResult }> {
  const policyResult = (decision: PolicyDecision, result: ToolResult): { decision: PolicyDecision; result: ToolResult } => ({
    decision,
    result: normalizeToolResult(result, tool.name),
  });
  const resource = await resourceResolver(tool.name, args, actor);
  const security = getToolSecurityDefinition(tool.name);
  const risk: ExecuteCodeRisk | undefined = tool.name === 'execute_code'
    ? classifyExecuteCodeRisk({
      runtime: String(args.runtime ?? ''),
      code: String(args.code ?? ''),
      files: Array.isArray(args.files) ? args.files : undefined,
    })
    : undefined;
  // Mandatory approvals (e.g. irreversible deletes) are never bypassed by the
  // global execution switch; all other actor tools honor approvalConfigEnabled.
  const mandatoryApproval = security?.approval === 'mandatory';
  const approvalConfigEnabled = (await agentExecutionConfigService.get()).approvalEnabled;
  const approvalBaseRequired = risk?.requiresApproval ?? Boolean(tool.requiresApproval || (security && security.approval !== 'never'));
  const approvalRequired = mandatoryApproval || Boolean(approvalConfigEnabled && approvalBaseRequired);
  const approvalOptions: ApprovalConsumeOptions | undefined = mandatoryApproval
    ? { sessionKey: executionOptions?.sessionKey, riskLevel: 'high' }
    : risk?.requiresApproval
      ? { sessionKey: executionOptions?.sessionKey, riskLevel: risk.level }
      : undefined;
  const agentPolicy = agentId ? agentSecurityPolicyService.get(agentId) : undefined;
  const agentDecision = agentId && security
    ? agentSecurityPolicyService.evaluateTool(agentId, tool.name, security.effect, resource)
    : { allowed: true };
  let decision = agentDecision.allowed
    ? decideToolPolicy(actor, tool, args, resource, true, approvalRequired)
    : deny(agentDecision.reasonCode!, actor, tool, args, resource);
  if (mandatoryApproval) {
    decision = { ...decision, riskLevel: 'high', approvalScope: 'once' };
  } else if (risk) {
    decision = { ...decision, riskLevel: risk.level, approvalScope: risk.scope };
  }
  let execution: ApprovalExecution | undefined;
  const cancelled = (): { decision: PolicyDecision; result: ToolResult } => policyResult(decision, {
    success: false, errorCode: 'TOOL_EXECUTION_CANCELLED', error: 'Tool execution cancelled before handler start',
  });
  if (executionOptions?.signal?.aborted) return cancelled();
  const invocationId = randomUUID();
  const applyApproval = (outcome: boolean | ApprovalConsumeResult) => {
    const approved = typeof outcome === 'boolean' ? outcome : outcome.approved;
    if (!approved) decision = {
      ...decision, allow: false,
      reasonCode: typeof outcome !== 'boolean' && outcome.failure ? outcome.failure : 'INVALID_APPROVAL',
    };
  };
  if (actor) {
    try {
      if (decision.allow && approvalRequired && approvalAuthorizer.authorize) {
        execution = await approvalAuthorizer.authorize(actor, tool, args, resource, approvalOptions,
          async (outcome, connection) => {
            applyApproval(outcome);
            await auditRecorder.record({ phase: 'decision', actor, decision, args, agentId, agentPolicy, invocationId }, connection);
          }, executionOptions?.signal);
        applyApproval(execution);
      } else {
        // Nonpersistent authorizers (e.g. embedded/test adapters) must still audit
        // before spending. The persistent path above commits both atomically.
        await auditRecorder.record({ phase: 'decision', actor, decision, args, agentId, agentPolicy, invocationId });
        if (executionOptions?.signal?.aborted) return cancelled();
        if (decision.allow && approvalRequired) {
          applyApproval(await approvalAuthorizer.consume(actor, tool, args, resource, approvalOptions));
        }
      }
    } catch (error) {
      if (error instanceof Error && error.message === 'TOOL_EXECUTION_CANCELLED') return cancelled();
      if (decision.allow) {
        decision = deny('AUDIT_UNAVAILABLE', actor, tool, args, resource);
        return policyResult(decision, {
          success: false, errorCode: decision.reasonCode, error: 'Tool access denied',
          ...(approvalRequired ? { data: { approvalId: args.approvalId, requestId: actor.requestId,
            recovery: 'check-approval-and-execution-intent-before-retry' } } : {}),
        });
      }
    }
  }

  // A tool call without an approval id is itself the approval request. Persist
  // it before returning the policy denial so the operator can review it.
  if (actor && decision.reasonCode === 'APPROVAL_REQUIRED') {
    try {
      const requestOptions: ApprovalRequestOptions | undefined = mandatoryApproval
        ? {
          scope: 'once',
          sessionKey: executionOptions?.sessionKey,
          riskLevel: 'high',
        }
        : risk?.requiresApproval
          ? {
            scope: risk.scope,
            sessionKey: executionOptions?.sessionKey,
            riskLevel: risk.level,
          }
          : undefined;
      const approval = await (executionOptions?.approvalRequester ?? getAgentToolApprovalService()).submit(
        actor,
        tool,
        args,
        resource,
        requestOptions,
      );
      decision = { ...decision, approvalId: approval.id };
      return policyResult(decision, {
          success: false,
          errorCode: decision.reasonCode,
          error: 'Tool access requires approval',
          data: {
            approvalId: approval.id,
            expiresAt: approval.expiresAt.toISOString(),
            ...(mandatoryApproval
              ? { riskLevel: 'high', approvalScope: 'once' }
              : risk ? { riskLevel: risk.level, approvalScope: risk.scope } : {}),
          },
        });
    } catch (error) {
      console.error('[AgentToolApproval] Failed to persist approval request:', error);
      const denied = deny('AUDIT_UNAVAILABLE', actor, tool, args, resource);
      return policyResult(denied, { success: false, errorCode: 'AUDIT_UNAVAILABLE', error: 'Approval request unavailable' });
    }
  }
  const approvalFailureStatus = {
    APPROVAL_PENDING: 'pending',
    APPROVAL_REJECTED: 'rejected',
    APPROVAL_EXPIRED: 'expired',
    APPROVAL_CONSUMED: 'consumed',
  } as const;
  if (!decision.allow && decision.reasonCode in approvalFailureStatus) {
    const status = approvalFailureStatus[decision.reasonCode as keyof typeof approvalFailureStatus];
    const messages = {
      pending: 'Approval is pending operator review',
      rejected: 'Approval was rejected by an operator',
      expired: 'Approval has expired',
      consumed: 'Approval has already been consumed',
    } as const;
    return policyResult(decision, {
        success: false,
        errorCode: decision.reasonCode,
        error: messages[status],
        data: { approvalId: args.approvalId, status },
      });
  }
  if (!decision.allow || !actor) {
    if (decision.reasonCode === 'PLAINTEXT_CREDENTIAL_DENIED') {
      const deniedResult = rejectPlaintextCredentialArgs(args, {
        allowCredentialRef: toolAcceptsCredentialRef(tool),
      });
      return policyResult(decision, deniedResult ?? {
        success: false,
        status: 'error',
        errorCode: 'PLAINTEXT_CREDENTIAL_DENIED',
        error: '禁止向 Agent Tool 传递明文凭据',
      });
    }
    if (decision.reasonCode === 'AMBIGUOUS_INSTANCE_NAME') {
      return policyResult(decision, {
        success: false,
        status: 'error',
        errorCode: 'AMBIGUOUS_INSTANCE_NAME',
        error: '同名实例存在于多个环境，请改用实例 ID',
        next_actions: ['使用 instance_id 指定要更新的实例，不要用新的 environment 选择现有实例'],
      });
    }
    return policyResult(decision, { success: false, errorCode: decision.reasonCode, error: 'Tool access denied' });
  }
  const context: ToolExecutionContext = {
    actor,
    userId: actor.userId,
    userRole: actor.roles[0],
    instanceId: decision.resource.instanceId,
    policyDecision: decision,
    sessionId: executionOptions?.sessionKey,
    investigationId: executionOptions?.investigationId,
    signal: executionOptions?.signal,
    idempotencyKey: executionOptions?.idempotencyKey,
    progressCallback: executionOptions?.progressCallback,
  };
  let result: ToolResult;
  if (context.signal?.aborted) {
    try {
      await execution?.releaseBeforeHandler?.();
    } catch {
      return policyResult(decision, {
        success: false, errorCode: 'AUDIT_UNAVAILABLE', error: 'Approval recovery unavailable; reconcile execution before retry',
        data: { executionId: execution?.executionId, handlerStarted: false, recovery: 'reconcile-before-new-approval' },
      });
    }
    return cancelled();
  }
  // No asynchronous boundary between the last cancellation check and handler entry.
  // Once entered, a throw may follow a side effect: never refund automatically.
  try {
    result = await tool.handler(args, context);
  } catch (error) {
    if (error instanceof ToolPolicyDeniedError) {
      actor = error.actor;
      decision = error.decision;
      result = { success: false, errorCode: decision.reasonCode, error: 'Tool access denied' };
    } else {
      console.error(`[AgentTool] Handler failed for ${tool.name}`);
      result = { success: false, errorCode: 'TOOL_EXECUTION_FAILED', error: 'Tool execution failed' };
    }
  }
  let resultAuditFailed = false;
  let finishFailed = false;
  try {
    await auditRecorder.record({ phase: 'result', actor, decision, args, result, agentId, agentPolicy, invocationId });
  } catch {
    resultAuditFailed = true;
    console.error('[AgentToolAudit] Failed to persist tool result', {
      tool: tool.name, requestId: actor.requestId, approvalId: decision.approvalId, executionId: execution?.executionId,
    });
  }
  // The handler has run: always settle its receipt, without refunding or replaying
  // side effects, even when result audit persistence failed.
  try {
    await execution?.finish?.();
  } catch {
    finishFailed = true;
    console.error('[AgentToolApproval] Failed to finish execution', {
      tool: tool.name, requestId: actor.requestId, approvalId: decision.approvalId, executionId: execution?.executionId,
    });
  }
  if (resultAuditFailed || finishFailed) {
    const details = {
      resultAudit: resultAuditFailed ? 'unavailable' : 'persisted',
      approvalExecution: finishFailed ? 'unavailable' : execution?.finish ? 'finished' : 'not_applicable',
      executionId: execution?.executionId, approvalId: decision.approvalId, requestId: actor.requestId,
    };
    const next_actions = ['工具已执行，不要重放；请核对结果审计和审批执行状态后人工对账'];
    if (tool.name === 'execute_code') {
      return policyResult(decision, {
        success: false, errorCode: 'AUDIT_UNAVAILABLE', error: 'Tool result unavailable', details, next_actions,
      });
    }
    return policyResult(decision, {
      ...result,
      status: result.success ? 'warning' : 'error',
      summary: `${result.summary ?? (result.success ? '工具执行完成' : '工具执行失败')}；${resultAuditFailed ? '结果审计未持久化' : '结果审计已持久化'}${finishFailed ? '；审批执行收尾失败' : ''}`,
      details: { ...result.details, ...details },
      next_actions,
    });
  }
  return policyResult(decision, result);
}
