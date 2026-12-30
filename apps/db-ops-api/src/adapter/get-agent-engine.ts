import { randomUUID } from 'node:crypto';
import { ToolRegistry, type Tool } from '@slide/agent-core';
import { checkChatExecution } from '../auth/chat-execution.js';
import { actorContextService, type ActorContext } from '../auth/actor-context.js';
import { assertChatPermission, ChatForbiddenError } from '../auth/chat-authorization.js';
import type { IAgentEngine } from './types.js';
import { DirectAdapter } from './direct-adapter.js';
import { PlatformUnavailableError } from '../lifecycle/platform-unavailable.js';
import { normalizeToolResult, type AnyAgentTool } from '../tools/types.js';
import { canActorDiscoverTool, decideToolPolicy, executeToolWithPolicy, ToolPolicyDeniedError } from '../tools/policy.js';
import { assertToolSecurityCatalogCoverage, getToolSecurityDefinition, isActorFacingTool, isDeclarativelyReadOnlyTool } from '../tools/security-catalog.js';
import { skillRegistry } from '../skills/loader.js';
import { filterRuntimeSkills } from '../skills/runtime-policy.js';
import { TrustedSkillsLoader } from '../skills/trusted-skills-loader.js';
import { DEFAULT_AGENT_ID, agentSecurityPolicyService } from '../security/agent-security-policy-service.js';
import { agentExecutionConfigService } from '../security/agent-execution-config-service.js';
import { agentToolAuditService } from '../security/agent-tool-audit-service.js';
import { toolAcceptsCredentialRef } from '../tools/credential-guard.js';

type CoreToolExecutionContext = {
  sessionKey?: string; signal?: AbortSignal; idempotencyKey?: string;
  progressCallback?: ((event: Record<string, unknown>) => Promise<void> | void) | null;
};

let directEngine: IAgentEngine | null = null;
let creatingEngine: Promise<IAgentEngine> | undefined;
let engineSuspended = false;
let toolsLoaded = false;
let platformToolRegistry: ToolRegistry | null = null;
let platformTools: AnyAgentTool[] = [];

const TOOL_TIMEOUT_OVERRIDES_MS: Readonly<Record<string, number>> = Object.freeze({
  discover_database_endpoints: 150_000,
  slide_batch_bootstrap_servers_readonly_user: 180_000,
  slide_batch_add_databases: 150_000,
  slide_bootstrap_server_readonly_user: 120_000,
  collect_server_diagnostics: 120_000,
  slide_discover_host_databases: 120_000,
  execute_sql_readonly: 90_000,
  execute_ssh_readonly: 90_000,
});

const POLLING_SAFE_TOOLS = new Set([
  'query_metrics', 'get_server_metrics', 'get_server_alerts', 'list_active_alerts',
  'slide_check_status', 'slide_check_hertzbeat_health', 'slide_read_tool_output', 'slide_load_skill',
  'read_mysql_activity', 'read_postgres_activity', 'read_oracle_activity', 'read_dameng_activity',
  'get_instance_summary', 'get_platform_observations',
]);

const toCoreTool = (
  anyTool: AnyAgentTool,
  execute: Tool['execute'],
  overrides?: Partial<Pick<Tool, 'readOnly' | 'concurrencySafe'>>,
): Tool => ({
  name: anyTool.name, description: anyTool.description, parameters: anyTool.parameters as Tool['parameters'],
  readOnly: overrides?.readOnly ?? isDeclarativelyReadOnlyTool(anyTool.name),
  concurrencySafe: overrides?.concurrencySafe ?? (isDeclarativelyReadOnlyTool(anyTool.name) && !anyTool.ownerOnly),
  exclusive: false,
  timeoutMs: anyTool.timeoutMs ?? TOOL_TIMEOUT_OVERRIDES_MS[anyTool.name],
  pollingSafe: anyTool.pollingSafe ?? POLLING_SAFE_TOOLS.has(anyTool.name),
  scope: anyTool.scope, ownerOnly: anyTool.ownerOnly, group: anyTool.group,
  pluginId: anyTool.pluginId, requiresApproval: anyTool.requiresApproval, dangerLevel: anyTool.dangerLevel,
  execute,
});

export function resumeAgentEngine(): void { engineSuspended = false; }

export async function disposeAgentEngine(): Promise<void> {
  engineSuspended = true;
  const engine = directEngine ?? await creatingEngine;
  await engine?.dispose?.();
  directEngine = null;
}

export async function loadPlatformTools(): Promise<ToolRegistry> {
  if (toolsLoaded && platformToolRegistry) return platformToolRegistry;
  const registry = new ToolRegistry();
  try {
    const { toolCatalog, registerPredefinedToolGroups, discoverToolsFromDirectory } = await import('../tools/catalog.js');
    const generatedDir = new URL('../tools/generated/slide-self-mgmt/', import.meta.url).pathname;
    const opsDir = new URL('../tools/ops/', import.meta.url).pathname;
    const discovered = [
      ...(await discoverToolsFromDirectory(generatedDir, '*.js')),
      ...(await discoverToolsFromDirectory(generatedDir, '*.ts')),
      ...(await discoverToolsFromDirectory(opsDir, '*.js')),
      ...(await discoverToolsFromDirectory(opsDir, '*.ts')),
    ];
    const generatedIndex = await import('../tools/generated/slide-self-mgmt/index.js');
    await import('../tools/ops/index.js');
    const opsModules = await Promise.all([
      import('../tools/ops/get_instance_summary.js'), import('../tools/ops/list_active_alerts.js'),
      import('../tools/ops/query_metrics.js'), import('../tools/ops/query_tier2_monitor.js'),
      import('../tools/ops/execute_sql_readonly.js'), import('../tools/ops/database_diagnostic_tools.js'),
      import('../tools/ops/read_tool_output.js'), import('../tools/ops/load_skill.js'),
    ]);
    if (Array.isArray((generatedIndex as any).slideSelfMgmtTools)) toolCatalog.registerAll((generatedIndex as any).slideSelfMgmtTools);
    for (const mod of opsModules) {
      for (const value of Object.values(mod)) {
        if (value && typeof value === 'object' && 'name' in value && 'handler' in value) toolCatalog.register(value as AnyAgentTool);
      }
    }
    toolCatalog.registerAll(discovered);
    await import('../cron/cron-completion-tool.js');
    const { executeCodeTool } = await import('../tools/code-execution-tool.js');
    toolCatalog.register(executeCodeTool);
    registerPredefinedToolGroups();

    const allTools = [...toolCatalog.getAll()];
    assertToolSecurityCatalogCoverage(allTools);
    platformTools = allTools;
    let registeredCount = 0;
    for (const anyTool of allTools) {
      if (!isActorFacingTool(anyTool.name)) continue;
      registry.register(toCoreTool(anyTool, async () => { throw new Error('ACTOR_CONTEXT_REQUIRED'); }));
      registeredCount++;
    }
    console.log(`[getAgentEngine] Loaded ${registeredCount} platform tools`);
  } catch (err) {
    console.error('[getAgentEngine] Could not load platform tools from catalog:', err instanceof Error ? err.message : String(err));
    throw err;
  }
  platformToolRegistry = registry;
  toolsLoaded = true;
  return registry;
}

export interface CronToolAuthority { readonly actor: ActorContext; refreshActor(): Promise<ActorContext>; }

export async function createCronToolRegistry(authority: CronToolAuthority): Promise<ToolRegistry> {
  if (!authority?.actor || authority.actor.userId <= 0) throw new Error('CRON_OWNER_REQUIRED');
  await loadPlatformTools();
  const registry = new ToolRegistry();
  let auditFailed = false;
  const { agentToolAuditService: cronAudit } = await import('../security/agent-tool-audit-service.js');
  const audit = {
    record: async (...args: Parameters<typeof cronAudit.record>) => {
      try { await cronAudit.record(...args); } catch (error) { auditFailed = true; throw error; }
    },
  };
  for (const anyTool of platformTools) {
    const security = getToolSecurityDefinition(anyTool.name);
    const isCompletion = anyTool.name === 'slide_complete_cron';
    if (!isCompletion && !(security?.audience === 'actor' && security.effect === 'read'
      && security.resource === 'instance' && canActorDiscoverTool(authority.actor, anyTool))) continue;
    registry.register(toCoreTool(anyTool, async (params: Record<string, unknown>, context?: CoreToolExecutionContext) => {
      if (auditFailed) throw new Error('AUDIT_UNAVAILABLE');
      const actor = await authority.refreshActor();
      if (context?.signal?.aborted) throw new Error('TOOL_EXECUTION_CANCELLED');
      if (isCompletion) {
        const invocationId = randomUUID();
        const decision = {
          allow: true, reasonCode: 'ALLOW' as const, actor: { userId: actor.userId, username: actor.username, roles: actor.roles },
          tool: anyTool.name, resource: { type: 'cron' as const }, requestId: actor.requestId,
        };
        await audit.record({ phase: 'decision', actor, decision, args: params, invocationId });
        const result = normalizeToolResult(await anyTool.handler(params, { actor, userId: actor.userId }), anyTool.name);
        await audit.record({ phase: 'result', actor, decision, args: params, result, invocationId });
        return result;
      }
      const { resolveToolResource } = await import('../tools/resource-resolver.js');
      const resolveResource = async (name: string, args: Record<string, unknown>, current?: ActorContext) => {
        const resource = await resolveToolResource(name, args, undefined, current);
        return resource.serverId !== undefined || resource.networkDeviceId !== undefined
          ? { ...resource, error: 'RESOURCE_INVALID' as const } : resource;
      };
      let authorityError: Error | undefined;
      const guardedTool: AnyAgentTool = {
        ...anyTool,
        handler: async (args, toolContext) => {
          const current = await authority.refreshActor().catch(error => {
            authorityError = error instanceof Error ? error : new Error(String(error));
            throw authorityError;
          });
          const decision = decideToolPolicy(current, anyTool, args, await resolveResource(anyTool.name, args, current), true, false);
          if (!decision.allow) {
            await audit.record({ phase: 'decision', actor: current, decision, args });
            throw new ToolPolicyDeniedError(current, decision);
          }
          if (context?.signal?.aborted) throw new Error('TOOL_EXECUTION_CANCELLED');
          return anyTool.handler(args, { ...toolContext, actor: current, userId: current.userId, policyDecision: decision });
        },
      };
      const { decision, result } = await executeToolWithPolicy(actor, guardedTool, params, resolveResource, undefined, audit, undefined,
        { sessionKey: context?.sessionKey, signal: context?.signal, idempotencyKey: context?.idempotencyKey, progressCallback: context?.progressCallback });
      if (auditFailed) throw new Error('AUDIT_UNAVAILABLE');
      if (authorityError) throw authorityError;
      return { ...result, policyDecision: decision };
    }, { readOnly: !isCompletion, concurrencySafe: !isCompletion && isDeclarativelyReadOnlyTool(anyTool.name) && !anyTool.ownerOnly }));
  }
  return registry;
}

const discoverablePlatformTools = (actor: ActorContext, agentId: string): AnyAgentTool[] =>
  platformTools.filter(tool => {
    const security = getToolSecurityDefinition(tool.name);
    return Boolean(security && isActorFacingTool(tool.name) && canActorDiscoverTool(actor, tool)
      && agentSecurityPolicyService.evaluateTool(agentId, tool.name, security.effect).allowed);
  });

const SERVER_KEY_CREDENTIAL_TOOLS = new Set([
  'slide_add_server',
  'slide_update_server',
  'slide_bootstrap_server_readonly_user',
  'slide_batch_bootstrap_servers_readonly_user',
]);

export interface ActorToolRegistryOptions {
  allowPlaintextCredentials?: boolean;
  approvalEnabled?: boolean;
}

function rewriteDescriptionForDirectCredentials(text: string, allowPrivateKey: boolean): string {
  const directFields = allowPrivateKey ? 'password/private_key' : 'password';
  return text
    .replace(/（必须通过\s*credential_ref，严禁明文）/g, `（支持直传 ${directFields} 或使用 credential_ref）`)
    .replace(/[；;]\s*严禁传递明文密码/g, '')
    .replace(/[；;]\s*严禁让用户手调接口或传明文/g, '；如需安全弹窗签发请勿让用户手调接口')
    .replace(/[；;]\s*严禁传明文/g, '')
    .replace(/密码（经\s*credential_ref）/g, '密码（支持直传 password 或经 credential_ref）')
    .replace(/（使用\s*credential_ref\s*时/g, '（写入凭据时')
    .replace(/（提供\s*credential_ref\s*时/g, '（提供凭据时')
    .replace(/须同时提供\s*credential_ref/g, `须同时提供新凭据（${directFields} 或 credential_ref）`);
}

function projectToolForExecutionConfig(anyTool: AnyAgentTool, options?: ActorToolRegistryOptions): AnyAgentTool {
  if (!options?.allowPlaintextCredentials || !toolAcceptsCredentialRef(anyTool)) return anyTool;
  const allowPrivateKey = SERVER_KEY_CREDENTIAL_TOOLS.has(anyTool.name);
  const properties: Record<string, any> = { ...anyTool.parameters.properties };
  for (const key of ['credential_ref', 'username', 'auth_type'] as const) {
    if (properties[key] && typeof properties[key].description === 'string') {
      properties[key] = {
        ...properties[key],
        description: rewriteDescriptionForDirectCredentials(properties[key].description, allowPrivateKey),
      };
    }
  }
  properties.password = {
    type: 'string',
    description: allowPrivateKey
      ? '可选：SSH 登录密码（直传模式已开启：若用户已在对话中提供密码，请原样传入真实密码，严禁替换为 [REDACTED] 或 ***；也兼容 credential_ref）'
      : '可选：数据库登录密码（直传模式已开启：若用户已在对话中提供密码，请原样传入真实密码，严禁替换为 [REDACTED] 或 ***；也兼容 credential_ref）',
  };
  if (allowPrivateKey) {
    properties.private_key = {
      type: 'string',
      description: '可选：SSH 私钥 PEM 内容（直传模式已开启：请原样传入真实私钥，严禁替换为 [REDACTED] 或 ***；也兼容 credential_ref）',
    };
  }
  if (anyTool.name === 'slide_batch_add_databases' && properties.targets?.items?.properties) {
    properties.targets = {
      ...properties.targets,
      items: {
        ...properties.targets.items,
        properties: {
          ...properties.targets.items.properties,
          password: { type: 'string', description: '可选：覆盖顶层共享密码（直传模式可用，请原样传入真实密码，严禁替换为脱敏占位符）' },
        },
      },
    };
  }
  const required = Array.isArray(anyTool.parameters.required)
    ? anyTool.parameters.required.filter((key) => key !== 'credential_ref')
    : anyTool.parameters.required;
  const directHint = allowPrivateKey
    ? '【当前已开启可信内网直传凭据模式：若用户已在对话中提供密码或私钥，必须原样传入 password 或 private_key（严禁替换为 [REDACTED]、*** 等脱敏占位符），无需额外弹窗；也兼容 credential_ref；前端展示与审计日志会自动脱敏】'
    : '【当前已开启可信内网直传凭据模式：若用户已在对话中提供密码，必须原样传入 password（严禁替换为 [REDACTED]、*** 等脱敏占位符），无需额外弹窗；也兼容 credential_ref；前端展示与审计日志会自动脱敏】';
  return {
    ...anyTool,
    description: `${rewriteDescriptionForDirectCredentials(anyTool.description, allowPrivateKey)} ${directHint}`,
    parameters: { ...anyTool.parameters, properties, ...(required ? { required } : {}) },
  };
}

export function createActorBoundToolRegistry(actor: ActorContext, agentId = DEFAULT_AGENT_ID, options?: ActorToolRegistryOptions): ToolRegistry {
  const registry = new ToolRegistry();
  for (const anyTool of discoverablePlatformTools(actor, agentId)) {
    const projectedTool = projectToolForExecutionConfig(anyTool, options);
    registry.register(toCoreTool(projectedTool, async (params: Record<string, unknown>, context?: CoreToolExecutionContext) => {
      await checkChatExecution();
      await actorContextService.revalidateActor(actor);
      const guardedTool: AnyAgentTool = {
        ...anyTool,
        handler: async (args, toolContext) => {
          await checkChatExecution();
          const live = await actorContextService.revalidateActor(actor);
          const { resolveToolResource } = await import('../tools/resource-resolver.js');
          const decision = decideToolPolicy(
            live,
            anyTool,
            args,
            await resolveToolResource(anyTool.name, args, undefined, live),
            true,
            false,
            Boolean(toolContext?.allowPlaintextCredentials),
          );
          if (!decision.allow) throw new ToolPolicyDeniedError(live, decision);
          await checkChatExecution();
          context?.signal?.throwIfAborted();
          return anyTool.handler(args, { ...toolContext, actor: live, userId: live.userId, policyDecision: decision });
        },
      };
      const { decision, result } = await executeToolWithPolicy(actor, guardedTool, params, undefined, undefined, undefined, agentId,
        { sessionKey: context?.sessionKey, signal: context?.signal, idempotencyKey: context?.idempotencyKey, progressCallback: context?.progressCallback });
      return { ...result, policyDecision: decision };
    }));
  }
  return registry;
}

export async function getPlatformTool(toolName: string): Promise<AnyAgentTool | undefined> {
  await loadPlatformTools();
  return platformTools.find(tool => tool.name === toolName);
}

export async function createLLMProvider(purpose?: string): Promise<import('@slide/agent-core').LLMProvider> {
  const { llmDatabaseService } = await import('../llm-database-service.js');
  const { createConfiguredAgentProvider } = await import('./llm-provider-factory.js');
  return createConfiguredAgentProvider(llmDatabaseService, purpose ?? 'chat', true, purpose === undefined);
}

export async function createLLMProviderForModel(modelRef: string): Promise<import('@slide/agent-core').LLMProvider> {
  const { llmDatabaseService } = await import('../llm-database-service.js');
  const { createAgentProviderForModel } = await import('./llm-provider-factory.js');
  return createAgentProviderForModel(llmDatabaseService, modelRef, true);
}

export async function createBootstrapLLMProvider(): Promise<import('@slide/agent-core').LLMProvider> {
  const { llmDatabaseService } = await import('../llm-database-service.js');
  const { createBootstrapAgentProvider } = await import('./llm-provider-factory.js');
  return createBootstrapAgentProvider(llmDatabaseService);
}

async function createDirectAdapter(): Promise<DirectAdapter> {
  console.log('[getAgentEngine] Creating DirectAdapter...');
  const [provider, tools] = await Promise.all([createBootstrapLLMProvider(), loadPlatformTools()]);
  const adapter = new DirectAdapter({
    tools,
    toolsForActor: async (actor) => {
      const execConfig = await agentExecutionConfigService.get();
      return createActorBoundToolRegistry(actor, DEFAULT_AGENT_ID, execConfig);
    },
    authorizeToolCatalog: async (actor, names) => {
      const live = await actorContextService.revalidateActor(actor);
      assertChatPermission(live);
      const visible = new Set(discoverablePlatformTools(live, DEFAULT_AGENT_ID).map(tool => tool.name));
      if (names.some(name => !visible.has(name))) throw new ChatForbiddenError();
    },
    recordToolDiscovery: (actor, names) => agentToolAuditService.recordDiscovery(actor, DEFAULT_AGENT_ID, names),
    llmProvider: provider, providerForPurpose: createLLMProvider, providerForModel: createLLMProviderForModel,
    skillsLoader: new TrustedSkillsLoader(() => filterRuntimeSkills(DEFAULT_AGENT_ID, skillRegistry.getAll())),
    workspace: process.env.AGENT_WORKSPACE || process.cwd(),
  });
  console.log('[getAgentEngine] DirectAdapter created');
  return adapter;
}

export function getAdapterType(): 'direct' { return 'direct'; }

export async function getAgentEngine(): Promise<IAgentEngine> {
  if (engineSuspended) throw new PlatformUnavailableError();
  if (!directEngine) {
    creatingEngine ??= createDirectAdapter().then(engine => { directEngine = engine; return engine; }).finally(() => { creatingEngine = undefined; });
    await creatingEngine;
  }
  if (engineSuspended) throw new PlatformUnavailableError();
  return directEngine!;
}
