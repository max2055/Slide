export interface ToolParameterProperty {
  type: 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array';
  minimum?: number; maximum?: number; description?: string; enum?: string[]; default?: unknown;
  items?: ToolParameterProperty; properties?: Record<string, unknown>; required?: string[];
}
export interface ToolParameterSchema {
  type: 'object'; properties: Record<string, ToolParameterProperty>; required?: string[];
}
export interface ToolDefinition { name: string; description: string; parameters: ToolParameterSchema; }

export interface ToolResult<T = unknown> {
  success: boolean;
  status?: 'success' | 'warning' | 'error';
  data?: T;
  error?: string;
  errorCode?: string;
  relatedResults?: ToolResult[];
  summary?: string;
  details?: Record<string, unknown>;
  next_actions?: string[];
  artifacts?: Record<string, unknown>;
}

const ARTIFACT_KEYS = ['instanceId', 'instance_id', 'scanId', 'runId', 'analysisId', 'reportId', 'jobId', 'spillId'] as const;

export function normalizeToolResult<T>(result: ToolResult<T>, toolName = 'tool'): ToolResult<T> {
  const status: NonNullable<ToolResult['status']> = result.status ?? (result.success ? 'success' : 'error');
  const summary = result.summary ?? (result.success ? `${toolName} 执行完成` : `${toolName} 执行失败`);
  const next_actions = result.next_actions ?? (result.success ? [] : ['检查错误原因后，仅在修正原因后重试']);
  const artifacts = result.artifacts ?? (result.data && typeof result.data === 'object' && !Array.isArray(result.data)
    ? Object.fromEntries(ARTIFACT_KEYS.filter((k) => (result.data as Record<string, unknown>)[k] !== undefined).map((k) => [k, (result.data as Record<string, unknown>)[k]]))
    : {});
  return { ...result, status, summary, next_actions, artifacts };
}

export type ToolHandler<T = unknown> = (args: Record<string, unknown>, context?: ToolExecutionContext) => Promise<ToolResult<T>>;

export interface ToolExecutionContext {
  actor?: import('../auth/actor-context.js').ActorContext;
  userId?: number; userRole?: string; sessionId?: string; investigationId?: string; instanceId?: number;
  policyDecision?: PolicyDecision; signal?: AbortSignal; idempotencyKey?: string;
  allowPlaintextCredentials?: boolean;
  progressCallback?: ((event: Record<string, unknown>) => Promise<void> | void) | null;
  invokeTool?: (toolName: string, args: Record<string, unknown>) => Promise<ToolResult>;
  generateSummary?: (results: ToolResult[]) => string;
}

export interface AnyAgentTool {
  name: string; description: string; parameters: ToolParameterSchema; handler: ToolHandler;
  ownerOnly?: boolean; group?: string; pluginId?: string; requiresApproval?: boolean;
  dangerLevel?: number; readOnly?: boolean; requiredPermissions?: string[]; scope?: string[];
  timeoutMs?: number; pollingSafe?: boolean;
}

export type ToolPolicyReasonCode =
  | 'ALLOW' | 'SECURITY_METADATA_MISSING' | 'INTERNAL_TOOL_DENIED' | 'MISSING_ACTOR' | 'OWNER_REQUIRED'
  | 'MISSING_PERMISSION' | 'PLAINTEXT_CREDENTIAL_DENIED' | 'SERVICE_ACTOR_DENIED' | 'RESOURCE_BOUNDARY_DENIED'
  | 'RESOURCE_SCOPE_DENIED' | 'AUDIT_UNAVAILABLE' | 'AGENT_TOOL_DENIED' | 'AGENT_EFFECT_DENIED' | 'AGENT_RESOURCE_DENIED'
  | 'RESOURCE_INVALID' | 'RESOURCE_NOT_FOUND' | 'RESOURCE_LOOKUP_UNAVAILABLE' | 'AMBIGUOUS_INSTANCE_NAME'
  | 'INSTANCE_SCOPE_REQUIRED' | 'INSTANCE_SCOPE_DENIED' | 'INSTANCE_SCOPE_LEVEL_DENIED'
  | 'APPROVAL_REQUIRED' | 'APPROVAL_PENDING' | 'APPROVAL_REJECTED' | 'APPROVAL_EXPIRED' | 'APPROVAL_CONSUMED' | 'INVALID_APPROVAL';

export interface PolicyDecision {
  allow: boolean; reasonCode: ToolPolicyReasonCode;
  actor: { userId: number; username: string; roles: readonly string[] } | null;
  tool: string; resource: ToolPolicyResource; approvalId?: string;
  riskLevel?: 'low' | 'medium' | 'high'; approvalScope?: 'none' | 'once' | 'window' | 'session'; requestId?: string;
}

export interface ToolPolicyResource {
  type: 'none' | 'instance' | 'server' | 'network_device' | 'database-target' | 'network-scan' | 'cron' | 'analysis';
  instanceId?: number; serverId?: number; networkDeviceId?: number; databaseTarget?: { host: string; port: number };
  error?: 'RESOURCE_INVALID' | 'RESOURCE_NOT_FOUND' | 'RESOURCE_LOOKUP_UNAVAILABLE' | 'AMBIGUOUS_INSTANCE_NAME';
}

export interface ToolRegistryEntry {
  tool: AnyAgentTool; registeredAt: Date; callCount: number; lastCalledAt?: Date; avgExecutionTime?: number;
}
export interface ToolGroup { name: string; description: string; tools: string[]; }
export interface ToolPolicy { allow?: string[]; deny?: string[]; }
export interface RoleToolPolicy {
  roleName: string; policy: ToolPolicy; requiresApprovalFor?: string[];
  permissionLevel?: 'read' | 'write' | 'admin' | 'audit';
}
export type SkillCommandDispatchSpec = { kind: 'tool'; toolName: string; argMode?: 'raw' } | { kind: 'prompt'; promptTemplate: string };
export interface SkillCommandSpec { name: string; skillName: string; description: string; dispatch?: SkillCommandDispatchSpec; sourceFilePath?: string; }
export interface ContentBlock { type: 'text' | 'json' | 'markdown' | 'table'; content: string | unknown; }

export function formatToolResult<T>(result: ToolResult<T>): string {
  if (!result.success) return `❌ 执行失败：${result.error}`;
  if (result.summary) return result.summary;
  if (result.data && typeof result.data === 'object') {
    const content = (result.data as { content?: ContentBlock[] }).content;
    if (Array.isArray(content)) return content.filter((b) => b.type === 'text').map((b) => String(b.content)).join('\n');
  }
  return JSON.stringify(result.data, null, 2);
}
