import { randomUUID } from 'node:crypto';
import { checkChatExecution } from '../auth/chat-execution.js';
import { actorContextService } from '../auth/actor-context.js';
import { assertChatPermission, ChatForbiddenError } from '../auth/chat-authorization.js';
/**
 * getAgentEngine() — IAgentEngine factory, DirectAdapter-only.
 *
 * The factory does NOT call .start() — that is the caller's responsibility
 * (server.ts calls engine.start() after the factory returns).
 */

import { ToolRegistry } from '@slide/agent-core';
import type { Tool } from '@slide/agent-core';
type CoreToolExecutionContext = {
  sessionKey?: string;
  signal?: AbortSignal;
  idempotencyKey?: string;
  progressCallback?: ((event: Record<string, unknown>) => Promise<void> | void) | null;
};
import type { IAgentEngine } from './types.js';
import { DirectAdapter } from './direct-adapter.js';
import { PlatformUnavailableError } from '../lifecycle/platform-unavailable.js';
import type { ActorContext } from '../auth/actor-context.js';
import { normalizeToolResult, type AnyAgentTool } from '../tools/types.js';
import { canActorDiscoverTool, decideToolPolicy, executeToolWithPolicy, ToolPolicyDeniedError } from '../tools/policy.js';
import {
  assertToolSecurityCatalogCoverage,
  getToolSecurityDefinition,
  isActorFacingTool,
  isDeclarativelyReadOnlyTool,
} from '../tools/security-catalog.js';
import { skillRegistry } from '../skills/loader.js';
import { filterRuntimeSkills } from '../skills/runtime-policy.js';
import { TrustedSkillsLoader } from '../skills/trusted-skills-loader.js';
import { DEFAULT_AGENT_ID, agentSecurityPolicyService } from '../security/agent-security-policy-service.js';
import { agentToolAuditService } from '../security/agent-tool-audit-service.js';

let directEngine: IAgentEngine | null = null;
let creatingEngine: Promise<IAgentEngine> | undefined;
let engineSuspended = false;

export function resumeAgentEngine(): void { engineSuspended = false; }

export async function disposeAgentEngine(): Promise<void> {
  engineSuspended = true;
  const engine = directEngine ?? await creatingEngine;
  await engine?.dispose?.();
  // A successor may only be created after disposal has actually finished.
  directEngine = null;
}

// ── Platform tool loading (lazy, once) ──

let toolsLoaded = false;
let platformToolRegistry: ToolRegistry | null = null;
let platformTools: AnyAgentTool[] = [];

/**
 * Load Slide platform tools from catalog.ts into a ToolRegistry.
 *
 * Generated tool modules (slide-self-mgmt, etc.) register themselves into
 * the global toolCatalog singleton via module-side effects. We import
 * the generated modules first to trigger registration, then pull all
 * tools from toolCatalog.getAll() and convert them to @slide/agent-core
 * Tool[] format.
 *
 * This is called lazily on first getAgentEngine() invocation so that all
 * service imports in generated tool modules are guaranteed to be resolved.
 */
export async function loadPlatformTools(): Promise<ToolRegistry> {
  if (toolsLoaded && platformToolRegistry) {
    return platformToolRegistry;
  }

  const registry = new ToolRegistry();

  try {
    const { toolCatalog, registerPredefinedToolGroups, discoverToolsFromDirectory } = await import('../tools/catalog.js');
    // Discover tool modules at runtime. The generated indexes remain a
    // compatibility path for bundled builds, while directory discovery makes
    // newly added tool modules available without editing a central index.
    const generatedDir = new URL('../tools/generated/slide-self-mgmt/', import.meta.url).pathname;
    const opsDir = new URL('../tools/ops/', import.meta.url).pathname;
    const discovered = [
      ...(await discoverToolsFromDirectory(generatedDir, '*.js')),
      ...(await discoverToolsFromDirectory(generatedDir, '*.ts')),
      ...(await discoverToolsFromDirectory(opsDir, '*.js')),
      ...(await discoverToolsFromDirectory(opsDir, '*.ts')),
    ];
    // Bundled indexes retain side-effect registration for environments where
    // module enumeration is unavailable; directory discovery then adds any
    // newly introduced modules without requiring index edits.
    await import('../tools/generated/slide-self-mgmt/index.js');
    await import('../tools/ops/index.js');
    const generatedIndex = await import('../tools/generated/slide-self-mgmt/index.js');
    const opsModules = await Promise.all([
      import('../tools/ops/get_instance_summary.js'),
      import('../tools/ops/list_active_alerts.js'),
      import('../tools/ops/query_metrics.js'),
      import('../tools/ops/query_tier2_monitor.js'),
      import('../tools/ops/execute_sql_readonly.js'),
      import('../tools/ops/database_diagnostic_tools.js'),
    ]);
    if (Array.isArray((generatedIndex as any).slideSelfMgmtTools)) {
      toolCatalog.registerAll((generatedIndex as any).slideSelfMgmtTools);
    }
    for (const module of opsModules) {
      for (const value of Object.values(module)) {
        if (value && typeof value === 'object' && 'name' in value && 'handler' in value) {
          toolCatalog.register(value as AnyAgentTool);
        }
      }
    }
    toolCatalog.registerAll(discovered);
    // Register the cron completion tool (agent calls slide_complete_cron to save results)
    await import('../cron/cron-completion-tool.js');

    const { executeCodeTool } = await import('../tools/code-execution-tool.js');
    toolCatalog.register(executeCodeTool);
    registerPredefinedToolGroups();

    // Collect all AnyAgentTool-formatted tools from catalog
    const allTools = [...toolCatalog.getAll()];
    assertToolSecurityCatalogCoverage(allTools);
    platformTools = allTools;
    let registeredCount = 0;

    for (const anyTool of allTools) {
      if (!isActorFacingTool(anyTool.name)) continue;
      const agentTool: Tool = {
        name: anyTool.name,
        description: anyTool.description,
        parameters: anyTool.parameters as Tool['parameters'],
        readOnly: isDeclarativelyReadOnlyTool(anyTool.name),
        concurrencySafe: isDeclarativelyReadOnlyTool(anyTool.name) && !anyTool.ownerOnly,
        exclusive: false,
        scope: anyTool.scope,
        ownerOnly: anyTool.ownerOnly,
        group: anyTool.group,
        pluginId: anyTool.pluginId,
        requiresApproval: anyTool.requiresApproval,
        dangerLevel: anyTool.dangerLevel,
      execute: async () => {
          throw new Error('ACTOR_CONTEXT_REQUIRED');
        },
      };
      registry.register(agentTool);
      registeredCount++;
    }

    console.log(`[getAgentEngine] Loaded ${registeredCount} platform tools`);
  } catch (err) {
    // Do not cache a partially discovered or empty registry. A transient
    // filesystem/import failure must be retriable on the next request.
    console.error(
      '[getAgentEngine] Could not load platform tools from catalog:',
      err instanceof Error ? err.message : String(err),
    );
    throw err;
  }

  platformToolRegistry = registry;
  toolsLoaded = true;
  return registry;
}

export interface CronToolAuthority {
  readonly actor: ActorContext;
  refreshActor(): Promise<ActorContext>;
}

/** A fresh registry per run, carrying an owner and a live authorization loader. */
export async function createCronToolRegistry(authority: CronToolAuthority): Promise<ToolRegistry> {
  if (!authority?.actor || authority.actor.userId <= 0) throw new Error('CRON_OWNER_REQUIRED');
  await loadPlatformTools();
  const registry = new ToolRegistry();
  let auditFailed = false;
  const { agentToolAuditService } = await import('../security/agent-tool-audit-service.js');
  const audit = { record: async (...args: Parameters<typeof agentToolAuditService.record>) => {
    try { await agentToolAuditService.record(...args); } catch (error) { auditFailed = true; throw error; }
  } };
  for (const anyTool of platformTools) {
    const security = getToolSecurityDefinition(anyTool.name);
    const isCompletion = anyTool.name === 'slide_complete_cron';
    // User Cron currently delegates database reads only. Server/network and
    // platform-wide evidence/source tools require a separate explicit capability.
    if (!isCompletion && !(security?.audience === 'actor' && security.effect === 'read'
      && security.resource === 'instance' && canActorDiscoverTool(authority.actor, anyTool))) continue;
    registry.register({
      name: anyTool.name, description: anyTool.description,
      parameters: anyTool.parameters as Tool['parameters'], readOnly: !isCompletion,
      concurrencySafe: !isCompletion && isDeclarativelyReadOnlyTool(anyTool.name) && !anyTool.ownerOnly, exclusive: false, scope: anyTool.scope,
      ownerOnly: anyTool.ownerOnly, group: anyTool.group, pluginId: anyTool.pluginId,
      requiresApproval: anyTool.requiresApproval, dangerLevel: anyTool.dangerLevel,
      execute: async (params: Record<string, unknown>, context?: CoreToolExecutionContext) => {
        if (auditFailed) throw new Error('AUDIT_UNAVAILABLE');
        const actor = await authority.refreshActor();
        if (context?.signal?.aborted) throw new Error('TOOL_EXECUTION_CANCELLED');
        if (isCompletion) {
          const invocationId = randomUUID();
          const decision = { allow: true, reasonCode: 'ALLOW' as const, actor: { userId: actor.userId, username: actor.username, roles: actor.roles },
            tool: anyTool.name, resource: { type: 'cron' as const }, requestId: actor.requestId };
          await audit.record({ phase: 'decision', actor, decision, args: params, invocationId });
          const result = normalizeToolResult(await anyTool.handler(params, { actor, userId: actor.userId }), anyTool.name);
          await audit.record({ phase: 'result', actor, decision, args: params, result, invocationId });
          return result;
        }
        const { resolveToolResource } = await import('../tools/resource-resolver.js');
        const resolveResource = async (name: string, args: Record<string, unknown>, current?: ActorContext) => {
          const resource = await resolveToolResource(name, args, undefined, current);
          // query_metrics can name non-database resources despite its catalog type.
          return resource.serverId !== undefined || resource.networkDeviceId !== undefined
            ? { ...resource, error: 'RESOURCE_INVALID' as const } : resource;
        };
        let authorityError: Error | undefined;
        const guardedTool: AnyAgentTool = { ...anyTool, handler: async (args, toolContext) => {
          // Audit I/O may take time. Recheck current authority after that I/O,
          // immediately before the sensitive handler, as well as at call entry.
          const current = await authority.refreshActor().catch(error => {
            authorityError = error instanceof Error ? error : new Error(String(error));
            throw authorityError;
          });
          const decision = decideToolPolicy(current, anyTool, args, await resolveResource(anyTool.name, args, current), true, false);
          if (!decision.allow) {
            // The authority recheck is independent of the decision/result pair recorded by the policy executor.
            await audit.record({ phase: 'decision', actor: current, decision, args });
            throw new ToolPolicyDeniedError(current, decision);
          }
          if (context?.signal?.aborted) throw new Error('TOOL_EXECUTION_CANCELLED');
          return anyTool.handler(args, { ...toolContext, actor: current, userId: current.userId, policyDecision: decision });
        } };
        const { decision, result } = await executeToolWithPolicy(actor, guardedTool, params,
          resolveResource, undefined, audit, undefined,
          { sessionKey: context?.sessionKey, signal: context?.signal, idempotencyKey: context?.idempotencyKey, progressCallback: context?.progressCallback });
        if (auditFailed) throw new Error('AUDIT_UNAVAILABLE');
        if (authorityError) throw authorityError;
        return { ...result, policyDecision: decision };
      },
    });
  }
  return registry;
}

function discoverablePlatformTools(actor: ActorContext, agentId: string): AnyAgentTool[] {
  return platformTools.filter(tool => {
    const security = getToolSecurityDefinition(tool.name);
    return Boolean(security && isActorFacingTool(tool.name) && canActorDiscoverTool(actor, tool)
      && agentSecurityPolicyService.evaluateTool(agentId, tool.name, security.effect).allowed);
  });
}

/** Build the per-actor registry used by the production DirectAdapter. */
export function createActorBoundToolRegistry(actor: ActorContext, agentId = DEFAULT_AGENT_ID): ToolRegistry {
  const registry = new ToolRegistry();
  for (const anyTool of discoverablePlatformTools(actor, agentId)) {
    registry.register({
      name: anyTool.name,
      description: anyTool.description,
      parameters: anyTool.parameters as Tool['parameters'],
      readOnly: isDeclarativelyReadOnlyTool(anyTool.name),
      concurrencySafe: isDeclarativelyReadOnlyTool(anyTool.name) && !anyTool.ownerOnly,
      exclusive: false,
      scope: anyTool.scope,
      ownerOnly: anyTool.ownerOnly,
      group: anyTool.group,
      pluginId: anyTool.pluginId,
      requiresApproval: anyTool.requiresApproval,
      dangerLevel: anyTool.dangerLevel,
      execute: async (params: Record<string, unknown>, context?: CoreToolExecutionContext) => {
        await checkChatExecution();
        await actorContextService.revalidateActor(actor);
        const guardedTool: AnyAgentTool = { ...anyTool, handler: async (args, toolContext) => {
          await checkChatExecution();
          const live = await actorContextService.revalidateActor(actor);
          const { resolveToolResource } = await import('../tools/resource-resolver.js');
          const decision = decideToolPolicy(live, anyTool, args, await resolveToolResource(anyTool.name, args, undefined, live), true, false);
          if (!decision.allow) throw new ToolPolicyDeniedError(live, decision);
          await checkChatExecution();
          context?.signal?.throwIfAborted();
          return anyTool.handler(args, { ...toolContext, actor: live, userId: live.userId, policyDecision: decision });
        } };
        const { decision, result } = await executeToolWithPolicy(actor, guardedTool, params, undefined, undefined, undefined, agentId, {
          sessionKey: context?.sessionKey,
          signal: context?.signal,
          idempotencyKey: context?.idempotencyKey,
          progressCallback: context?.progressCallback,
        });
        return { ...result, policyDecision: decision };
      },
    });
  }
  return registry;
}

export async function getPlatformTool(toolName: string): Promise<AnyAgentTool | undefined> {
  await loadPlatformTools();
  return platformTools.find((tool) => tool.name === toolName);
}

// ── Adapter instance factories ──

/** Select the configured provider without changing process-wide environment. */
export async function createLLMProvider(purpose?: string): Promise<import('@slide/agent-core').LLMProvider> {
  const { llmDatabaseService } = await import('../llm-database-service.js');
  const { createConfiguredAgentProvider } = await import('./llm-provider-factory.js');
  return createConfiguredAgentProvider(llmDatabaseService, purpose ?? 'chat', true, purpose === undefined);
}

export async function createBootstrapLLMProvider(): Promise<import('@slide/agent-core').LLMProvider> {
  const { llmDatabaseService } = await import('../llm-database-service.js');
  const { createBootstrapAgentProvider } = await import('./llm-provider-factory.js');
  return createBootstrapAgentProvider(llmDatabaseService);
}

async function createDirectAdapter(): Promise<DirectAdapter> {
  console.log('[getAgentEngine] Creating DirectAdapter...');

  const provider = await createBootstrapLLMProvider();
  const tools = await loadPlatformTools();
  const skillsLoader = new TrustedSkillsLoader(() =>
    filterRuntimeSkills(DEFAULT_AGENT_ID, skillRegistry.getAll()),
  );

  const adapter = new DirectAdapter({
    tools,
    toolsForActor: createActorBoundToolRegistry,
    authorizeToolCatalog: async (actor, names) => {
      const live = await actorContextService.revalidateActor(actor);
      assertChatPermission(live);
      const visible = new Set(discoverablePlatformTools(live, DEFAULT_AGENT_ID).map(tool => tool.name));
      if (names.some(name => !visible.has(name))) throw new ChatForbiddenError();
    },
    recordToolDiscovery: (actor, names) => agentToolAuditService.recordDiscovery(actor, DEFAULT_AGENT_ID, names),
    llmProvider: provider,
    providerForPurpose: createLLMProvider,
    skillsLoader,
    workspace: process.env.AGENT_WORKSPACE || process.cwd(),
  });

  console.log('[getAgentEngine] DirectAdapter created');
  return adapter;
}

// ── Public API ──

/**
 * Get the active adapter type.
 */
export function getAdapterType(): 'direct' {
  return 'direct';
}

/**
 * Get or create the DirectAdapter singleton.
 *
 * @returns IAgentEngine instance (DirectAdapter)
 */
export async function getAgentEngine(): Promise<IAgentEngine> {
  if (engineSuspended) throw new PlatformUnavailableError();
  if (!directEngine) {
    creatingEngine ??= createDirectAdapter().then(engine => { directEngine = engine; return engine; }).finally(() => { creatingEngine = undefined; });
    await creatingEngine;
  }
  if (engineSuspended) throw new PlatformUnavailableError();
  return directEngine!;
}
