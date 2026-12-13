import { currentChatExecution, guardedChatTools } from '../auth/chat-execution.js';
import crypto from 'node:crypto';
import { recordRuntimeEvent } from '../platform/runtime-events.js';
import { resolveRuntimePolicy, runtimeSpec, type RuntimePolicy } from '../adapter/runtime-policy.js';
/**
 * SubagentManager — wraps AgentRunner for subagent execution.
 *
 * Slides over the existing Slide subagent infrastructure (registry, capabilities)
 * and provides spawn/access lifecycle via AgentRunner.
 *
 * Pattern from nanobot subagent.py: creates fire-and-forget AgentRunner tasks
 * that update SubagentRun records on completion.
 *
 * Tool scoping (from nanobot tools/loader.py + tools/spawn.py):
 * - Parent tools are copied to the subagent, minus recursive tools
 *   (spawn_subagent, access_subagent) to prevent infinite spawn chains.
 * - This mirrors nanobot's _scopes = {"core"} default — subagents get a subset.
 */

import type { AgentRunner, RuntimeResolution } from '@slide/agent-core';
import { ToolRegistry, reserveChildBudget, cancellationError } from '@slide/agent-core';
import { subagentRegistry, type SubagentRunRecord, type SubagentRegistry } from './subagent-registry.js';
import type { ActorContext } from '../auth/actor-context.js';
import { ActorConcurrencyLimiter, loadAgentRuntimeLimits } from '../security/agent-runtime-limits.js';
import { redactSensitiveText } from '../security/log-redaction.js';

export type SubagentStatus = SubagentRunRecord['status'];

export interface SubagentResult {
  runId: string;
  status: SubagentStatus;
  result?: unknown;
  error?: string;
}

// Scope-based tool filtering mirrors nanobot's ToolLoader.load(ctx, registry, scope="subagent").
// Tools default to scope=['core'] (main agent only).
// Tools with scope=['core','subagent'] are available to both.
const SUBAGENT_SCOPE = 'subagent';

export class SubagentManager {
  private agentRunner: AgentRunner;
  private parentTools: ToolRegistry | null;
  private readonly toolsForActor?: (actor: ActorContext) => ToolRegistry;
  private readonly unsettled = new Set<string>();
  private readonly lineages = new WeakMap<SubagentRunRecord, NonNullable<ReturnType<typeof currentChatExecution>>>();
  private readonly limits = loadAgentRuntimeLimits();
  private readonly admissions = new ActorConcurrencyLimiter(this.limits.maxConcurrentRunsPerActor);

  constructor(
    agentRunner: AgentRunner,
    parentTools?: ToolRegistry,
    toolsForActor?: (actor: ActorContext) => ToolRegistry,
    private readonly registry: SubagentRegistry = subagentRegistry,
  ) {
    this.agentRunner = agentRunner;
    this.parentTools = parentTools || null;
    this.toolsForActor = toolsForActor;
  }

  /**
   * Update the parent tool registry (call when tools are reloaded).
   */
  setParentTools(tools: ToolRegistry): void {
    this.parentTools = tools;
  }

  /**
   * Spawn a subagent execution.
   * Creates a SubagentRun record and returns immediately with the runId.
   * The actual execution happens fire-and-forget.
   */
  async spawn(
    agentId: string,
    task: string,
    parentSessionKey: string,
    actor?: ActorContext,
    parentRemaining?: RuntimePolicy,
  ): Promise<string> {
    if (!actor) throw new Error('SUBAGENT_ACTOR_REQUIRED');
    const lineage = currentChatExecution();
    if (!lineage || lineage.actor.userId !== actor.userId) throw new Error('CHAT_LINEAGE_REQUIRED');
    actor = lineage.actor;
    parentSessionKey = lineage.sessionId;
    if (!task.trim() || task.length > this.limits.maxMessageChars) throw new Error('SUBAGENT_TASK_INVALID');
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(agentId)) throw new Error('SUBAGENT_AGENT_ID_INVALID');
    // Claim synchronously before the first await, including durable allocation.
    if (!this.admissions.acquire(actor.userId)) {
      throw new Error('SUBAGENT_CONCURRENCY_LIMIT');
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.admissions.release(actor.userId);
    };
    let run: SubagentRunRecord;
    try {
      await lineage.check();
      const requested = resolveRuntimePolicy('subagent', { parentRemaining });
      const allocation = await reserveChildBudget(requested);
      const policy = allocation ? Object.freeze({ ...requested, ...allocation }) : requested;
      run = this.registry.register({
        sessionKey: `subagent:${agentId}:${crypto.randomUUID()}`,
        task,
        parentSessionKey,
        ownerId: actor.userId,
        unsettled: true,
      });
      this.lineages.set(run, lineage);
      // Execution owns admission until every observed operation settles.
      const releaseLineage = lineage.retain();
      void this._executeSubagent(run, actor, policy, () => { release(); releaseLineage(); },
        AbortSignal.any([lineage.controller.signal, ...(allocation?.signal ? [allocation.signal] : [])]));
    } catch (err) {
      release();
      throw err;
    }

    return run.runId;
  }

  /**
   * Access a subagent's status and result.
   */
  async access(runId: string, actor?: ActorContext): Promise<{ found: boolean; status: SubagentStatus; result?: unknown; error?: string; resolution?: RuntimeResolution; cancellationPending?: boolean }> {
    const lineage = currentChatExecution();
    if (!lineage || !actor || lineage.actor.userId !== actor.userId) return { found: false, status: 'failed', error: 'Subagent run not found' };
    await lineage.check();
    const run = this.registry.getRun(runId);
    if (!actor || !run || run.ownerId !== actor.userId || !this.lineages.has(run)) {
      return { found: false, status: 'failed', error: 'Subagent run not found' };
    }
    await this.lineages.get(run)!.check();
    return { found: true, status: run.status, result: run.result, error: run.error, ...(run.resolution ? { resolution: run.resolution } : {}), ...(this.unsettled.has(runId) && run.status !== 'running' ? { cancellationPending: true } : {}) };
  }

  /**
   * Build the subagent tool registry by copying parent tools minus recursive ones.
   * Mirrors nanobot's ToolLoader.load(ctx, registry, scope="subagent").
   */
  private _buildSubagentTools(actor: ActorContext): ToolRegistry {
    const subTools = new ToolRegistry();
    const parentTools = this.toolsForActor?.(actor) ?? this.parentTools;
    if (!parentTools) {
      return subTools; // empty — subagent can only chat
    }
    for (const name of parentTools.toolNames) {
      const tool = parentTools.get(name);
      if (!tool) continue;
      const scopes = tool.scope;
      if (!scopes) {
        // No scope set: default to core+subagent (most tools)
        subTools.register(tool);
      } else if (scopes.includes(SUBAGENT_SCOPE)) {
        // Explicitly includes subagent scope
        subTools.register(tool);
      }
      // scope set but doesn't include 'subagent' → core-only, skip
    }
    return subTools;
  }

  /**
   * Internal: Execute the subagent with AgentRunner.
   * Creates a minimal run spec and updates the registry on completion.
   * This is fire-and-forget — no awaited call from spawn().
   */
  private async _executeSubagent(run: SubagentRunRecord, actor: ActorContext, policy: RuntimePolicy, releaseAdmission: () => void, parentSignal?: AbortSignal): Promise<void> {
    const controller = new AbortController();
    const cancel = () => controller.abort(parentSignal?.reason);
    parentSignal?.addEventListener('abort', cancel, { once: true });
    if (parentSignal?.aborted) cancel();
    const timeout = setTimeout(() => controller.abort(new Error('RUN_DEADLINE')), policy.runTimeoutMs);
    let pending = 0;
    let finished = false;
    this.unsettled.add(run.runId);
    const release = () => {
      if (finished && pending === 0) {
        this.unsettled.delete(run.runId);
        this.registry.markSettled(run.runId);
        releaseAdmission();
      }
    };
    const observe = (operation: Promise<unknown>) => {
      pending++;
      const done = () => { pending--; release(); };
      operation.then(done, done);
    };
    try {
      this.registry.updateRunStatus(run.runId, 'running');

      const maxToolResultChars = Math.min(this.limits.maxToolResultChars, 10_000);
      const result = await this.agentRunner.run({
        initialMessages: [
          { role: 'system', content: 'You are a subagent executing a specific task. Focus only on the assigned task.' },
          { role: 'user', content: run.task },
        ],
        tools: guardedChatTools(this._buildSubagentTools(actor), maxToolResultChars),
        model: this.agentRunner.getDefaultModel(),
        ...runtimeSpec(policy),
        onRuntimeEvent: recordRuntimeEvent,
        onProviderRequest: observe,
        onToolExecution: observe,
        maxToolResultChars,
        contextWindowTokens: 200_000,
        maxTokens: 4096,
        temperature: 0.0,
        hook: {
          wantsStreaming: () => false,
          beforeIteration: async () => {},
          onStream: async () => {},
          onStreamEnd: async () => {},
          beforeExecuteTools: async () => {},
          emitReasoning: async () => {},
          emitReasoningEnd: async () => {},
          afterIteration: async () => {},
          finalizeContent: (_ctx: any, content: string | null) => content,
        },
        sessionKey: run.sessionKey,
        signal: controller.signal,
      });

      await currentChatExecution()?.check();
      const completed = !controller.signal.aborted && result.stopReason === 'completed'
        && (!result.resolution || result.resolution.kind === 'response_ready');
      const reason = controller.signal.aborted ? cancellationError(controller.signal).code
        : result.resolution?.reasonCode ?? result.stopReason ?? 'MISSING_STOP_REASON';
      this.registry.updateRunStatus(run.runId, completed ? 'completed' : reason === 'USER_CANCELLED' || result.stopReason === 'cancelled' ? 'cancelled' : 'failed',
        completed ? result.finalContent || undefined : result.resolution?.safePartialContent,
        completed ? undefined : redactSensitiveText(reason),
        controller.signal.aborted ? { kind: reason === 'RUN_DEADLINE' ? 'timed_out' : 'cancelled', reasonCode: reason, retryable: false }
          : result.resolution ?? { kind: completed ? 'response_ready' : result.stopReason === 'timed_out' ? 'timed_out' : result.stopReason === 'cancelled' ? 'cancelled' : result.stopReason === 'max_iterations' ? 'partial' : 'failed', reasonCode: completed ? 'COMPLETED' : reason, retryable: false });
    } catch (err) {
      const errorMessage = redactSensitiveText(err instanceof Error ? err.message : String(err));
      const aborted = controller.signal.aborted;
      const abortCode = aborted ? cancellationError(controller.signal).code : undefined;
      const timedOut = abortCode === 'RUN_DEADLINE';
      this.registry.updateRunStatus(run.runId, aborted && !timedOut ? 'cancelled' : 'failed', undefined, errorMessage, { kind: aborted ? timedOut ? 'timed_out' : 'cancelled' : 'failed', reasonCode: abortCode ?? 'SUBAGENT_EXECUTION_FAILED', retryable: false });
      console.error(`[SubagentManager] Subagent ${run.runId} failed: ${errorMessage}`);
    } finally {
      clearTimeout(timeout);
      parentSignal?.removeEventListener('abort', cancel);
      finished = true; release();
    }
  }
}
