import { ChatSessionNotFoundError } from '../chat-database-service.js';
import { ChatExecution, checkChatExecution, currentChatExecution, withChatExecution, withoutChatExecution, guardedChatProvider, guardedChatTools } from '../auth/chat-execution.js';
import { assertChatCredential, assertChatPermission, ChatForbiddenError } from '../auth/chat-authorization.js';
import { carryChatCredential, chatCredential } from '../auth/chat-credential.js';
import { boundedToolValue, buildToolPreview } from '@slide/agent-core/tool-stream';
import { projectionDocuments, reduceMessageProjection, type ProjectionOperation } from '@slide/agent-core/message-projection';
import { PARTS_STREAM_CAPABILITY, type DisplayCursor } from '@slide/agent-core/display-stream';
import { DisplayStreamAuthority, type DisplayStreamLimits } from './display-stream.js';
import { AdapterMessageProjection } from './message-projection.js';
import { investigationWatchFailure, type InvestigationWatchFailure, InvestigationWatchService } from '../investigations/stream.js';
import { InvestigationWatchSchema, InvestigationUnwatchSchema } from '../investigations/observation-contracts.js';
import { Value } from '@sinclair/typebox/value';
import { persistedMessageParts } from './message-parts.js';
import { redactSensitiveText } from '../security/log-redaction.js';
import { BoundedSocketWriter } from './bounded-socket-writer.js';
import { orderedChatConsumer } from './chat-event-consumer.js';
import { BusinessMemoryService } from './memory-service.js';
import { inspectLegacyPendingCheckpoint } from './legacy-state-migration.js';
import { resolveRuntimePolicy, runtimeSpec } from './runtime-policy.js';
import { applyDbAgentEnvOverrides, runtimeSettingsService } from '../platform/runtime-settings-service.js';
import { PlatformUnavailableError } from '../lifecycle/platform-unavailable.js';
import jwt from 'jsonwebtoken';
/**
 * DirectAdapter — Default IAgentEngine implementation.
 *
 * Wraps @slide/agent-core AgentRunner behind the IAgentEngine interface.
 * Includes a minimal WebSocket transport service for chat streaming
 * (D-25 Option B — ~100 line standalone WS server, no Gateway dependency).
 *
 * Architecture:
 *   DirectAdapter
 *     ├── AgentRunner (LLM ↔ Tool execution loop)
 *     ├── ToolRegistry (tool registration + validation)
 *     ├── LLMProvider (Anthropic/SDK wrapper)
 *     ├── SessionStore (MySQL canonical store for actor sessions; in-memory fallback for detached/unit runs)
 *     ├── ContextBuilder (dynamic system prompt assembly)
 *     ├── SkillsLoader (workspace skill discovery)
 *     ├── BusinessMemoryService (MySQL agent_memories persistence)
 *     └── WebSocketServer (minimal WS transport on AGENT_WS_PORT)
 */

import { canonicalStore } from './canonical-store.js';
import { ChatResponse } from './chat-response.js';
import { WebSocketServer, WebSocket } from 'ws';
import { recordRuntimeEvent } from '../platform/runtime-events.js';
import { platformLogs } from '../platform/structured-log-evidence-adapter.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID, createHash } from 'node:crypto';
import {
  resolveContextConfig,
  AgentRunner,
  NoopHook,
  ToolRegistry,
  InMemorySessionStore,
  Session,
  checkpointFacts,
  ContextBuilder,
  SkillsLoader,
  cancellationError,
  RuntimeError,
} from '@slide/agent-core';
import type { AgentHook, AgentHookContext, Message, ToolSchema, RuntimeCheckpoint, SessionStore } from '@slide/agent-core';
import type { IAgentEngine, ChatEvent, ChatEventConsumer, AgentCapabilities, ChatResult, InvokeResult, InvokeOptions } from './types.js';
import { guardedAnalysisProvider } from '../analysis/analysis-provider.js';
import { chatDatabaseService } from '../chat-database-service.js';
import {
  ActorAuthenticationError,
  actorContextService,
  type ActorContext,
  type ActorContextService,
} from '../auth/actor-context.js';
import { validateChatSendV2 } from './protocol-v2.js';
import { agentRunService, type AgentRun } from './agent-run-service.js';
import { completeAnalysisTool } from '../tools/generated/slide-self-mgmt/complete_analysis.js';
import { normalizeToolResult } from '../tools/types.js';
import { isActorFacingTool, isDeclarativelyReadOnlyTool } from '../tools/security-catalog.js';
import {
  ActorConcurrencyLimiter,
  FixedWindowRateLimiter,
  loadAgentRuntimeLimits,
} from '../security/agent-runtime-limits.js';

function isPendingReadOnlyBatch(checkpoint: Record<string, unknown>, pending: unknown): boolean {
  const assistant = (checkpoint.assistantMessage ?? checkpoint.assistant_message) as Message | undefined;
  const completed = checkpoint.completedToolResults ?? checkpoint.completed_tool_results;
  const calls = assistant?.tool_calls;
  if (Array.isArray(completed) && completed.length) return false;
  if (!Array.isArray(pending) || !pending.length || !Array.isArray(calls) || calls.length !== pending.length) return false;
  if (new Set(calls.map(call => call?.id)).size !== calls.length) return false;
  return pending.every((call, index) => {
    const previous = calls[index];
    const tool = previous?.function;
    return typeof previous?.id === 'string' && previous.id.length > 0 && previous.type === 'function'
      && call?.id === previous.id && call.type === 'function'
      && typeof tool?.name === 'string' && typeof tool.arguments === 'string'
      && call.function?.name === tool.name && call.function.arguments === tool.arguments
      && isActorFacingTool(tool.name) && isDeclarativelyReadOnlyTool(tool.name);
  });
}

function analysisCompletionTools(analysisId?: number, completion?: InvokeOptions['completeAnalysis']): ToolRegistry {
  const tools = new ToolRegistry();
  if (!Number.isSafeInteger(analysisId) || Number(analysisId) <= 0) return tools;
  tools.register({
    name: completeAnalysisTool.name,
    description: completeAnalysisTool.description,
    parameters: completeAnalysisTool.parameters as ToolSchema['parameters'],
    readOnly: false,
    concurrencySafe: false,
    exclusive: false,
    scope: completeAnalysisTool.scope,
    execute: async (args: Record<string, unknown>) => {
      if (Number(args.analysisId) !== analysisId) {
        return normalizeToolResult({ success: false, errorCode: 'ANALYSIS_BINDING_MISMATCH', error: 'Analysis target denied' }, completeAnalysisTool.name);
      }
      const result = completion ? await completion(args.envelope) : await completeAnalysisTool.handler({ ...args, analysisId });
      return normalizeToolResult({ ...result, ...(!result.success ? { errorCode: result.error } : {}) }, completeAnalysisTool.name);
    },
  });
  return tools;
}

// ── Helper: maps Hook tool events to ChatEvent ──

function mapHookEventToChatEvent(
  hook: Partial<AgentHook>,
  onEvent: ChatEventConsumer,
  thinkingHolder?: { text: string },
  streamHolder?: { text: string; safeContent?: string; resetSnapshot?: import('@slide/agent-core').StreamReset },
  partPrefix = 'live',
  projection?: AdapterMessageProjection,
): AgentHook {
  let reasoningActive = false;
  let segment = 0;
  let segmentText = streamHolder?.text ?? '';
  let toolBoundary = false;
  let sourceMessageId: string | undefined;
  return {
    wantsStreaming: () => true,
    beforeIteration: async () => {},
    onStream: async (_ctx: AgentHookContext, delta: string, signal?: AbortSignal) => {
      if (_ctx.messageId !== sourceMessageId) { sourceMessageId = _ctx.messageId; segment++; segmentText = ''; toolBoundary = false; }
      if (reasoningActive) {
        reasoningActive = false;
        await onEvent({ type: 'thinking_end' }, signal);
      }
      // Accumulate full text and send as delta so the frontend's chatStream
      // replacement renders as progressively building text (not flickering chars).
      if (toolBoundary) { segment++; segmentText = ''; toolBoundary = false; }
      segmentText += delta;
      if (streamHolder) streamHolder.text += delta;
      signal?.throwIfAborted();
      await onEvent({ type: 'text_delta', delta: streamHolder ? streamHolder.text : delta, partId: `${sourceMessageId ?? partPrefix}:text:${segment}`, partText: segmentText }, signal);
    },
    onCandidateRejected: async (ctx, safeContent) => {
      reasoningActive = false;
      segment++; segmentText = ''; toolBoundary = false;
      if (thinkingHolder) thinkingHolder.text = ctx.streamReset?.anchor?.reasoning ?? '';
      if (streamHolder) { streamHolder.text = safeContent; streamHolder.safeContent = safeContent; streamHolder.resetSnapshot = ctx.streamReset; }
      if (ctx.streamReset?.reasonCode.startsWith('STREAM_CONSUMER_')) return;
      await onEvent({ type: 'text_delta', delta: safeContent, partId: `${sourceMessageId ?? partPrefix}:text:${segment}`, partText: safeContent, reset: true, thinkingContent: thinkingHolder?.text ?? '',
        anchorId: ctx.streamReset?.anchor?.checkpointId, sourceRequestId: ctx.sourceRequestId, discardedBytes: ctx.streamReset?.discardedBytes });
    },
    onStreamEnd: async (ctx, resuming) => {
      if (!projection) return;
      const operations: ProjectionOperation[] = [];
      if (!ctx.streamedContent && ctx.response?.content) {
        operations.push({ type: 'part.start', messageId: projection.currentMessageId,
          part: { id: `${projection.currentMessageId}/batch-text`, source: 'fact', status: 'partial', type: 'text', text: ctx.response.content } });
        operations.push({ type: 'part.end', partId: `${projection.currentMessageId}/batch-text` });
      }
      operations.push(...projection.end());
      if (resuming && ctx.toolCalls.length) for (const call of ctx.toolCalls) {
        operations.push({ type: 'tool.state', messageId: projection.currentMessageId, partId: `${projection.currentMessageId}/tool/${call.id}`,
          event: { toolCallId: call.id, name: call.name, phase: 'planned', occurredAt: Date.now(), args: boundedToolValue(call.arguments, redactSensitiveText) as Record<string, unknown> } });
      }
      if (operations.length) await onEvent({ type: 'message_parts', operations });
    },
    onToolInput: async (_ctx, delta, signal) => {
      if (!projection) return;
      const operations = projection.input(delta);
      if (operations.length) await onEvent({ type: 'message_parts', operations }, signal);
    },
    beforeExecuteTools: async () => { toolBoundary = true; },
    emitReasoning: async (text: string | null, signal?: AbortSignal) => {
      if (text) {
        reasoningActive = true;
        if (thinkingHolder) thinkingHolder.text += text;
        await onEvent({ type: 'thinking_delta', delta: text }, signal);
      }
    },
    emitReasoningEnd: async () => {
      // Only insert separator if reasoning text was accumulated (WR-08)
      if (!reasoningActive) return;
      reasoningActive = false;
      await onEvent({ type: 'thinking_end' });
    },
    afterIteration: async () => {},
    finalizeContent: (_ctx: AgentHookContext, content: string | null) => content,
    ...hook,
  };
}

// ── Helper: normalize frontend thinking level to LLM reasoningEffort ──

/**
 * Map frontend thinking level value to OpenAI/Anthropic reasoning_effort parameter.
 *   "" / "off" / "adaptive" → undefined (not passed → model default)
 *   "minimal" / "low" / "medium" / "high" → pass through
 */
function normalizeThinkingLevel(level?: string): string | undefined {
  if (!level || level === '' || level === 'off' || level === 'adaptive') return undefined;
  const valid = new Set(['minimal', 'low', 'medium', 'high']);
  return valid.has(level) ? level : undefined;
}

/** Ordinary Chat's legacy agent-prefixed key addresses the same durable Session. */
function chatSessionId(raw: string): string {
  const key = raw.trim();
  return key.startsWith('agent:') ? key.split(':').slice(2).join(':') || key : key;
}

// ── DirectAdapter Options ──

export interface DirectAdapterOptions {
  investigationExecutor?: import('../investigations/executor.js').InvestigationExecutor;
  /** Opt in to existing concurrencySafe batch scheduling; serial remains default. */
  concurrentTools?: boolean;
  tools: ToolRegistry;
  /** Builds an actor-bound registry so LLM calls cannot supply their own identity. */
  toolsForActor?: (actor: ActorContext) => ToolRegistry;
  authorizeToolCatalog?: (actor: ActorContext, names: readonly string[]) => Promise<void>;
  recordToolDiscovery?: (actor: ActorContext, names: readonly string[]) => Promise<void>;
  llmProvider: import('@slide/agent-core').LLMProvider;
  providerForPurpose?: (purpose?: string) => Promise<import('@slide/agent-core').LLMProvider>;
  workspace?: string;              // workspace root path (defaults to process.cwd())
  sessionManager?: SessionStore;   // optional test override; defaults to in-memory store (actor sessions persist in MySQL only)
  contextBuilder?: ContextBuilder; // optional, created from workspace if not provided
  skillsLoader?: SkillsLoader;     // optional, created from workspace if not provided
  actorContextService?: Pick<ActorContextService, 'authenticateAccessToken' | 'revalidateActor'>;
  heartbeatIntervalMs?: number;
  investigationWatchService?: InvestigationWatchService;
  streamingLimits?: import('@slide/agent-core').StreamingLimits;
  displayStreamLimits?: Partial<DisplayStreamLimits>;
  socketWriteLimits?: import('./bounded-socket-writer.js').SocketWriteLimits;
  memoryWorkspaceId?: string;
  memoryPipeline?: import('@slide/agent-core').MemoryPipeline;
  memoryRetrievalLimits?: Partial<import('@slide/agent-core').MemoryRetrievalLimits>;
}

// ── DirectAdapter ──

export class DirectAdapter implements IAgentEngine {
  private readonly workspace: string;
  private readonly concurrentTools: boolean;
  private readonly legacyCleanSessionKeys = new Set<string>();
  private investigationExecutor?: import('../investigations/executor.js').InvestigationExecutor;

  configureInvestigationExecutor(executor: import('../investigations/executor.js').InvestigationExecutor): void {
    if (this.investigationExecutor && this.investigationExecutor !== executor) throw new Error('INVESTIGATION_EXECUTOR_ALREADY_CONFIGURED');
    this.investigationExecutor = executor;
  }

  async executeInvestigation(command: import('../investigations/executor.js').InvestigationExecuteCommand): Promise<import('./agent-run-service.js').AgentRun> {
    this.lifecycle.signal.throwIfAborted();
    if (!this.investigationExecutor || !this.toolsForActor) throw new Error('INVESTIGATION_EXECUTOR_UNAVAILABLE');
    const context = { ...command.context, signal: AbortSignal.any([command.context.signal, this.lifecycle.signal]) };
    return withoutChatExecution(() => this.observeOperation(this.investigationExecutor!.execute({ ...command, context }, {
      providerForPurpose: purpose => this.providerForPurpose ? this.providerForPurpose(purpose) : Promise.resolve(this.provider),
      toolsForActor: actor => this.toolsForActor!(actor),
    })));
  }

  private runner: AgentRunner;
  private readonly socketWriter: BoundedSocketWriter;
  private readonly streamingLimits?: import('@slide/agent-core').StreamingLimits;
  private businessMemory: BusinessMemoryService;
  private readonly hasCustomMemoryPipeline: boolean;
  private readonly explicitMemoryWorkspaceId?: string;
  private readonly explicitMemoryLimits?: Partial<import('@slide/agent-core').MemoryRetrievalLimits>;
  private readonly hasCustomContextBuilder: boolean;
  private readonly memoryProvider: () => Promise<import('@slide/agent-core').LLMProvider>;
  private memoryOverrideActive = false;
  private memorySettingsKey = '';
  private memoryPipelineWorkspace = '';
  private readonly retiredMemoryCloses = new Set<Promise<void>>();
  private providerForPurpose?: DirectAdapterOptions['providerForPurpose'];
  private registry: ToolRegistry;
  private toolsForActor?: (actor: ActorContext) => ToolRegistry;
  private readonly authorizeToolCatalog?: DirectAdapterOptions['authorizeToolCatalog'];
  private readonly recordToolDiscovery?: DirectAdapterOptions['recordToolDiscovery'];
  private provider: import('@slide/agent-core').LLMProvider;
  private sessionManager: SessionStore;
  private contextBuilder: ContextBuilder;
  private skillsLoader: SkillsLoader;
  private actorContexts: Pick<ActorContextService, 'authenticateAccessToken' | 'revalidateActor'>;
  private heartbeatIntervalMs: number;
  private readonly policies = { chat: resolveRuntimePolicy('chat'), invoke: resolveRuntimePolicy('invoke') };
  private readonly runtimeLimits = loadAgentRuntimeLimits();
  private readonly runLimiter = new ActorConcurrencyLimiter(this.runtimeLimits.maxConcurrentRunsPerActor);
  private wsServer: WebSocketServer | null = null;
  private readonly displayStreams: DisplayStreamAuthority<WebSocket>;
  private readonly investigationWatches: InvestigationWatchService;
  private readonly partsPeers = new WeakSet<WebSocket>();
  private activeRuns = new Map<string, { actorId: number; sessionId: string; controller: AbortController; acceptingSteers: boolean; injections: Array<{ id: string; message: string }> }>();
  private lifecycle = new AbortController();
  private operations = new Set<Promise<unknown>>();
  private disposing?: Promise<void>;

  private observeOperation<T>(operation: Promise<T>): Promise<T> {
    this.operations.add(operation);
    void operation.then(() => this.operations.delete(operation), () => this.operations.delete(operation));
    return operation;
  }
  private sessionOperations = new Map<string, Set<Promise<void>>>();
  private sessionLocks = new Map<string, Promise<void>>();
  /** Track WebSocket clients subscribed to each session for invoke() broadcast. */
  private sessionSubscribers = new Map<string, Set<WebSocket>>();

  private sendSocketEvent(ws: WebSocket, payload: Record<string, unknown>): boolean {
    if (payload.type === 'run.snapshot') {
      const { chatAuthority: _internal, ...run } = payload.run as AgentRun;
      // MF-I1: staged SQL is reconciliation data, never a display result,
      // including legacy peers and every recovery-failure fallback.
      payload = { ...payload, run: (run.result as { completionPending?: boolean } | undefined)?.completionPending
        ? { ...run, result: { completionPending: true } } : run };
    }
    if (this.partsPeers.has(ws) && payload.type === 'run.snapshot') {
      const run = payload.run as AgentRun;
      // Durable status is separate from the bounded display snapshot. Large
      // stored answers are read through authorized paginated history.
      payload = { ...payload, run: { id: run.id, sessionId: run.sessionId, messageId: run.messageId,
        idempotencyKey: run.idempotencyKey, state: run.state,
        ...(run.result && (run.result as { completionPending?: boolean }).completionPending ? { result: { completionPending: true } } : {}) } };
    }
    return this.socketWriter.send(ws, JSON.stringify(payload), payload);
  }

  constructor(opts: DirectAdapterOptions) {
    this.runner = new AgentRunner(guardedChatProvider(opts.llmProvider));
    this.displayStreams = new DisplayStreamAuthority(opts.displayStreamLimits);
    this.investigationWatches = opts.investigationWatchService ?? new InvestigationWatchService();
    this.streamingLimits = opts.streamingLimits;
    this.socketWriter = new BoundedSocketWriter(opts.socketWriteLimits, code => {
      platformLogs.record({ component: 'ws', eventType: 'stream.delivery_failed', status: 'failed', errorCode: code });
    });
    this.investigationExecutor = opts.investigationExecutor;
    this.providerForPurpose = opts.providerForPurpose;
    this.authorizeToolCatalog = opts.authorizeToolCatalog;
    this.recordToolDiscovery = opts.recordToolDiscovery;
    this.registry = opts.tools;
    this.toolsForActor = opts.toolsForActor;
    this.provider = opts.llmProvider;
    this.concurrentTools = opts.concurrentTools === true;
    this.actorContexts = opts.actorContextService || actorContextService;
    this.heartbeatIntervalMs = opts.heartbeatIntervalMs || 30_000;

    const workspace = opts.workspace || process.cwd();
    this.workspace = workspace;
    this.hasCustomMemoryPipeline = Boolean(opts.memoryPipeline);
    this.explicitMemoryWorkspaceId = opts.memoryWorkspaceId;
    this.explicitMemoryLimits = opts.memoryRetrievalLimits;
    this.hasCustomContextBuilder = Boolean(opts.contextBuilder);
    this.memoryProvider = async () => guardedChatProvider(this.providerForPurpose ? await this.providerForPurpose('memory') : this.provider);
    const initialWorkspace = opts.memoryWorkspaceId ?? process.env.SLIDE_MEMORY_WORKSPACE_ID;
    this.memoryPipelineWorkspace = initialWorkspace ?? '';
    this.businessMemory = new BusinessMemoryService(workspace, initialWorkspace,
      this.memoryProvider, opts.memoryPipeline, opts.memoryRetrievalLimits);
    this.skillsLoader = opts.skillsLoader || new SkillsLoader(workspace);
    this.sessionManager = opts.sessionManager || new InMemorySessionStore();
    this.contextBuilder = opts.contextBuilder || new ContextBuilder(workspace, {
      skillsLoader: this.skillsLoader,
      memoryRetrievalLimits: this.businessMemory.retriever.limits,
    });
  }

  private async resolvePolicy(entry: 'chat' | 'invoke') {
    const snapshot = await runtimeSettingsService.resolveSafe();
    const applied = applyDbAgentEnvOverrides(process.env, snapshot);
    if (applied.env === process.env && !applied.overrides) {
      return this.policies[entry];
    }
    try {
      return resolveRuntimePolicy(entry, { env: applied.env, overrides: applied.overrides });
    } catch {
      return this.policies[entry];
    }
  }

  private async getBusinessMemory(): Promise<BusinessMemoryService> {
    if (this.hasCustomMemoryPipeline) return this.businessMemory;
    const snapshot = await runtimeSettingsService.resolveSafe();
    const hasDbOverride = snapshot.sources.memoryPipelineEnabled === 'db'
      || snapshot.sources.memoryWorkspaceId === 'db'
      || snapshot.sources.memoryRetrievalMaxCount === 'db'
      || snapshot.sources.memoryRetrievalMaxTokens === 'db';
    if (!hasDbOverride && !this.memoryOverrideActive) return this.businessMemory;
    const enabled = snapshot.effective.memoryPipelineEnabled;
    const workspaceId = snapshot.sources.memoryWorkspaceId === 'db'
      ? (snapshot.effective.memoryWorkspaceId || undefined)
      : (this.explicitMemoryWorkspaceId ?? process.env.SLIDE_MEMORY_WORKSPACE_ID);
    const maxCount = snapshot.sources.memoryRetrievalMaxCount === 'db'
      ? snapshot.effective.memoryRetrievalMaxCount
      : this.explicitMemoryLimits?.maxCount;
    const maxTokens = snapshot.sources.memoryRetrievalMaxTokens === 'db'
      ? snapshot.effective.memoryRetrievalMaxTokens
      : this.explicitMemoryLimits?.maxTokens;
    const key = JSON.stringify([hasDbOverride, enabled, workspaceId ?? '', maxCount ?? null, maxTokens ?? null]);
    if (key === this.memorySettingsKey) return this.businessMemory;
    try {
      const limits: Partial<import('@slide/agent-core').MemoryRetrievalLimits> = {
        ...(this.explicitMemoryLimits ?? {}),
        ...(maxCount !== undefined ? { maxCount } : {}),
        ...(maxTokens !== undefined ? { maxTokens } : {}),
      };
      const nextEnabled = hasDbOverride ? enabled : process.env.SLIDE_MEMORY_PIPELINE_ENABLED === 'true';
      const previous = this.businessMemory;
      const reusePipeline = nextEnabled === previous.pipeline.enabled && (workspaceId ?? '') === this.memoryPipelineWorkspace;
      const next = new BusinessMemoryService(
        this.workspace,
        workspaceId,
        this.memoryProvider,
        reusePipeline ? previous.pipeline : undefined,
        limits,
        hasDbOverride ? enabled : undefined,
      );
      this.businessMemory = next;
      this.memoryOverrideActive = hasDbOverride;
      this.memorySettingsKey = key;
      this.memoryPipelineWorkspace = workspaceId ?? '';
      if (!this.hasCustomContextBuilder) {
        this.contextBuilder = new ContextBuilder(this.workspace, {
          skillsLoader: this.skillsLoader,
          memoryRetrievalLimits: next.retriever.limits,
        });
      }
      if (!reusePipeline) {
        const closing = previous.close().catch(() => undefined).finally(() => {
          this.retiredMemoryCloses.delete(closing);
        });
        this.retiredMemoryCloses.add(closing);
      }
    } catch {
      this.memorySettingsKey = key;
      console.warn('[DirectAdapter] Failed to apply runtime memory settings override; retaining existing instance');
    }
    return this.businessMemory;
  }

  /** Post-commit maintenance cannot change chat's durable terminal outcome. */
  async extractCompletedMemory(actor: ActorContext, sessionId: string, runId: string, signal?: AbortSignal): Promise<void> {
    try {
      assertChatCredential(actor);
      await chatDatabaseService.authorizeSession(actor, sessionId, 'append');
      const scope = new ChatExecution(actor, sessionId, runId, () => chatDatabaseService.authorizeSession(actor, sessionId, 'append'), signal);
      const memory = await this.getBusinessMemory();
      try { await withChatExecution(scope, () => memory.completed(actor, sessionId, runId, scope.controller.signal)); }
      finally { scope.release(); }
    }
    catch { platformLogs.record({ component: 'agent', eventType: 'memory.extraction_failed', status: 'failed', correlationId: runId }); }
  }

  isWebSocketListening(): boolean {
    return !this.lifecycle.signal.aborted && this.wsServer?.address() != null;
  }

  // ── start() — minimal WS transport (D-25 Option B) ──

  async start(): Promise<void> {
    this.lifecycle.signal.throwIfAborted();
    if (this.wsServer) return;

    // Idempotent guard
    if (this.wsServer) {
      console.log('[DirectAdapter] WS transport already running, skipping start()');
      return;
    }

    const port = parseInt(process.env.AGENT_WS_PORT || '28888', 10);

    // Bind explicitly for container-to-container connections. Relying on the
    // runtime default can bind the listener to an IPv6-only address, which
    // makes the frontend proxy see an abnormal 1006 close.
    this.wsServer = new WebSocketServer({
      host: process.env.AGENT_WS_HOST || '0.0.0.0',
      port,
      maxPayload: this.runtimeLimits.wsMaxPayloadBytes,
    });

    // Serve basic HTTP endpoints (the frontend fetches /__slide/control-ui-config.json
    // which is proxied to this port). Without this, the WS-only server returns 426.
    const httpServer = (this.wsServer as any)._server;
    if (httpServer) {
      const origListeners = httpServer.listeners('request').slice();
      httpServer.removeAllListeners('request');
      httpServer.on('request', (req: IncomingMessage, res: ServerResponse) => {
        if (req.url === '/__slide/control-ui-config.json') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            basePath: '/',
            assistantName: 'Slide',
            assistantAvatar: '',
            assistantAgentId: 'slide-db-ops',
            serverVersion: '1.0.0',
          }));
          return;
        }
        // Fall back to ws's internal handling for upgrade requests
        for (const fn of origListeners) {
          fn.call(httpServer, req, res);
        }
      });
    }

    this.wsServer.on('connection', (ws: WebSocket, req: IncomingMessage) => {
      const connectionId = randomUUID();
      const connectedAt = new Date().toISOString();
      platformLogs.record({ component: 'ws', eventType: 'connection.opened', status: 'ok', correlationId: connectionId, releaseId: process.env.SLIDE_RELEASE_ID });
      const pendingMessages = new Map<string, string>();
      const subscriptionRequests = new Map<string, string>();
      console.log('[DirectAdapter] WS client connected', JSON.stringify({
        connectionId,
        connectedAt,
        remoteAddress: req.socket.remoteAddress,
        remotePort: req.socket.remotePort,
        localAddress: req.socket.localAddress,
        localPort: req.socket.localPort,
      }));
      (ws as any)._isAlive = true;
      type ConnectionAuthState = 'unauthenticated' | 'authenticating' | 'authenticated' | 'closed';
      let authState: ConnectionAuthState = 'unauthenticated';
      let authGeneration = 0;
      let credentialTimer: ReturnType<typeof setTimeout> | undefined;
      let connectionActor: ActorContext | undefined;
      let connectionCeiling: ActorContext | undefined;
      let investigationIntent = 0;
      const investigationIntents = new Map<string, number>();
      let authenticatedUserId: number | null = null;
      let revalidationInFlight = false;
      const frameLimiter = new FixedWindowRateLimiter(
        this.runtimeLimits.wsFramesPerWindow,
        this.runtimeLimits.wsRateWindowMs,
      );
      const authTimer = setTimeout(() => {
        if (authState === 'unauthenticated' || authState === 'authenticating') {
          closeAfterAuthFailure(4001, 'Authentication timeout');
        }
      }, this.runtimeLimits.authTimeoutMs);
      (ws as any)._authState = authState;
      (ws as any)._actorContext = undefined;

      const investigationPeer = {
        send: (event: Record<string, unknown>) => authState === 'authenticated' && ws.readyState === WebSocket.OPEN
          && this.sendSocketEvent(ws, event),
        close: (reason: InvestigationWatchFailure) => {
          this.investigationWatches.unwatch(investigationPeer);
          if (reason === 'authority_revoked') {
            // Resource revocation is not proof of invalid login credentials.
            // All investigation watches were removed above; clear their views
            // through the existing error contract without expiring ordinary chat.
            investigationPeer.send({ type: 'investigation.error', code: 'INVESTIGATION_NOT_FOUND' });
          }
          else {
            console.error('[DirectAdapter] Investigation observation unavailable');
            ws.close(1011, 'Investigation observation unavailable');
          }
        },
      };

      const sessionAuthLeases = new Map<string, number>();
      // Keep the streaming hot-path lease bounded to <= 5s so per-token delivery
      // avoids per-delta SQL while retaining the <= 5s revocation / 1013 SLA.
      const wsAuthLeaseMs = Math.max(1_000, Math.min(this.heartbeatIntervalMs, 5_000));
      const grantSessionLease = (key: string) => {
        if (!key) return;
        sessionAuthLeases.set(key, Date.now() + wsAuthLeaseMs);
        while (sessionAuthLeases.size > 64) sessionAuthLeases.delete(sessionAuthLeases.keys().next().value!);
      };
      const revokeSessionLease = (key?: string) => {
        if (key === undefined) sessionAuthLeases.clear();
        else sessionAuthLeases.delete(key);
      };
      const revokeSubscriptionOnAuthError = (error: unknown, key?: string) => {
        if (error instanceof ChatForbiddenError) {
          revokeSessionLease();
          this.displayStreams.unwatch(ws);
          for (const subscribers of this.sessionSubscribers.values()) subscribers.delete(ws);
        } else if (error instanceof ChatSessionNotFoundError && key) {
          revokeSessionLease(key);
          this.displayStreams.unwatch(ws, key);
          this.sessionSubscribers.get(key)?.delete(ws);
        }
      };
      const isHotDisplayDelta = (event: {
        type?: string;
        projection?: { operations?: Array<{ type?: string; event?: { phase?: string } }> };
      }): boolean => {
        if (event.type !== 'stream.delta') return false;
        const ops = event.projection?.operations;
        if (!Array.isArray(ops) || ops.length === 0) return false;
        return ops.every(op =>
          op.type === 'part.append' ||
          op.type === 'part.start' ||
          op.type === 'part.end' ||
          op.type === 'run.status' ||
          op.type === 'tool.progress' ||
          (op.type === 'tool.state' && (op.event?.phase === 'queued' || op.event?.phase === 'running')),
        );
      };
      let authInFlight: Promise<void> | null = null;

      const subscribeToSession = (sessionKey: string, subscriptionId?: string) => {
        if (!this.sessionSubscribers.has(sessionKey)) {
          this.sessionSubscribers.set(sessionKey, new Set());
        }
        this.sessionSubscribers.get(sessionKey)!.add(ws);
        if (this.partsPeers.has(ws)) this.displayStreams.watch(ws, sessionKey, subscriptionRequests.get(sessionKey) ?? subscriptionId ?? randomUUID(),
          event => this.socketWriter.send(ws, JSON.stringify({ ...event, sessionKey }), {
            type: event.type,
            sessionKey,
            hotDelta: isHotDisplayDelta(event),
          }));
      };

      const sendToSession = (sessionKey: string, payload: Record<string, unknown>, alreadyPublished = false) => {
        const projection = payload.projection as import('@slide/agent-core/message-projection').ProjectionFrame | undefined;
        if (projection && !alreadyPublished) this.displayStreams.publish(sessionKey, projection);
        payload = { ...payload, sessionKey };
        for (const subscriber of this.sessionSubscribers.get(sessionKey) ?? []) {
          if (subscriber.readyState !== WebSocket.OPEN || projection && this.partsPeers.has(subscriber)) continue;
          try {
            this.sendSocketEvent(subscriber, payload);
          } catch { /* close logging captures the transport failure */ }
        }
      };

      const clearAuthentication = () => {
        clearTimeout(credentialTimer);
        revokeSessionLease();
        this.investigationWatches.unwatch(investigationPeer);
        authGeneration += 1;
        authState = 'closed';
        connectionActor = undefined;
        revalidationInFlight = false;
        (ws as any)._authState = authState;
        (ws as any)._actorContext = undefined;
        (ws as any)._revalidationInFlight = false;
      };

      const closeAfterAuthFailure = (code: number, reason: string) => {
        const credential = connectionActor && chatCredential(connectionActor);
        const closeReason = code === 4001 && reason === 'Unauthorized' && credential && credential.expiresAt <= Date.now()
          ? 'Access credential expired' : reason;
        clearAuthentication();
        if (ws.readyState === WebSocket.OPEN) ws.close(code, closeReason);
      };

      this.socketWriter.setGuard(ws, payload => {
        const type = String(payload.type ?? '');
        if (type === 'memory.result' && payload.operation === 'memory.stop') {
          return (async () => {
            try {
              if (!connectionActor) return false;
              assertChatCredential(connectionActor);
              await this.actorContexts.revalidateActor(connectionActor);
              return ws.readyState === WebSocket.OPEN && authState === 'authenticated';
            } catch (error) {
              if (error instanceof ActorAuthenticationError) closeAfterAuthFailure(4001, 'Unauthorized');
              else closeAfterAuthFailure(1013, 'Service unavailable');
              return false;
            }
          })();
        }
        if (['auth_ok', 'protocol.error'].includes(type) || type.startsWith('investigation.')
          || type === 'error' && !payload.finalContent && !payload.messageParts && !payload.projection) return true;
        if (!connectionActor || authState !== 'authenticated') return false;
        try {
          assertChatCredential(connectionActor);
        } catch {
          this.displayStreams.unwatch(ws);
          for (const subscribers of this.sessionSubscribers.values()) subscribers.delete(ws);
          closeAfterAuthFailure(4001, 'Unauthorized');
          return false;
        }
        const key = typeof payload.sessionKey === 'string' ? payload.sessionKey
          : (payload.run as { sessionId?: string } | undefined)?.sessionId;
        // Fast synchronous path strictly for high-frequency incremental display deltas
        // (part.append / part.start / part.end / run.status / tool.progress / queued|running
        // tool.state / text_delta / thinking_delta / tool_start). Every authoritative boundary
        // carrying tool outputs, persisted durable parts, snapshots, or terminal state
        // (settled|persisted tool.state, parts.persisted, run.terminal, tool_result,
        // tool_error, stream.snapshot, run.snapshot, message_parts, response, complete,
        // cancelled, error) always executes live DB revalidation.
        const isHotStreamingFrame =
          (type === 'stream.delta' && payload.hotDelta === true) ||
          type === 'text_delta' ||
          type === 'thinking_delta' ||
          type === 'thinking_end' ||
          type === 'tool_progress' ||
          type === 'tool_start' ||
          (type === 'tool_state' &&
            (payload.phase === 'queued' || payload.phase === 'running'));
        if (isHotStreamingFrame && key && (sessionAuthLeases.get(key) ?? 0) > Date.now()) {
          return ws.readyState === WebSocket.OPEN && authState === 'authenticated';
        }
        const guardGeneration = authGeneration;
        return (async () => {
          try {
            assertChatCredential(connectionActor!);
            if (key) await chatDatabaseService.authorizeSession(connectionActor!, key, 'read');
            if (!connectionActor || authState !== 'authenticated' || authGeneration !== guardGeneration) return false;
            assertChatPermission(await this.actorContexts.revalidateActor(connectionActor));
            assertChatCredential(connectionActor);
            if (key && authGeneration === guardGeneration && ws.readyState === WebSocket.OPEN
              && this.sessionSubscribers.get(key)?.has(ws)) {
              grantSessionLease(key);
            }
            return ws.readyState === WebSocket.OPEN && authState === 'authenticated' && authGeneration === guardGeneration;
          } catch (error) {
            if (error instanceof ChatSessionNotFoundError && key) {
              revokeSessionLease(key);
              this.displayStreams.unwatch(ws, key);
              this.sessionSubscribers.get(key)?.delete(ws);
            } else {
              revokeSessionLease();
              this.displayStreams.unwatch(ws);
              for (const subscribers of this.sessionSubscribers.values()) subscribers.delete(ws);
            }
            if (error instanceof ActorAuthenticationError) closeAfterAuthFailure(4001, 'Unauthorized');
            else if (error instanceof ChatForbiddenError || error instanceof ChatSessionNotFoundError) this.sendSocketEvent(ws, {
              type: 'error', code: error instanceof ChatForbiddenError ? 'CHAT_FORBIDDEN' : 'CHAT_SESSION_NOT_FOUND',
              error: error instanceof ChatForbiddenError ? '权限不足' : 'Session not found', sessionKey: key });
            else closeAfterAuthFailure(1013, 'Service unavailable');
            return false;
          }
        })();
      });

      // Heartbeat, actor revalidation, and subscribed-session lease refresh share one cycle.
      const heartbeatTimer = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) return;
        if ((ws as any)._isAlive === false) {
          console.warn('[DirectAdapter] WS heartbeat timeout, terminating connection');
          clearAuthentication();
          ws.terminate();
          return;
        }

        if (authState === 'authenticated' && connectionActor && !revalidationInFlight) {
          const revalidationGeneration = authGeneration;
          const actorAtStart = connectionActor;
          revalidationInFlight = true;
          (ws as any)._revalidationInFlight = true;
          void (async () => {
            assertChatCredential(actorAtStart);
            const nextActor = await this.actorContexts.revalidateActor(actorAtStart, randomUUID());
            if (ws.readyState !== WebSocket.OPEN
              || authState !== 'authenticated'
              || authGeneration !== revalidationGeneration) return;
            connectionActor = carryChatCredential(actorAtStart, nextActor);
            (ws as any)._actorContext = nextActor;
            const watchedKeys: string[] = [];
            for (const [key, subscribers] of this.sessionSubscribers) {
              if (subscribers.has(ws)) watchedKeys.push(key);
            }
            if (watchedKeys.length) {
              assertChatPermission(nextActor);
              for (const key of watchedKeys) {
                if (ws.readyState !== WebSocket.OPEN || authGeneration !== revalidationGeneration) return;
                try {
                  await chatDatabaseService.authorizeSession(connectionActor, key, 'read');
                  grantSessionLease(key);
                } catch (error) {
                  if (!(error instanceof ChatSessionNotFoundError)) throw error;
                  revokeSessionLease(key);
                  this.sessionSubscribers.get(key)?.delete(ws);
                  this.displayStreams.unwatch(ws, key);
                  this.sendSocketEvent(ws, { type: 'error', code: 'CHAT_SESSION_NOT_FOUND', error: 'Session not found', sessionKey: key });
                }
              }
            }
          })().catch((error) => {
            if (authState === 'authenticated' && authGeneration === revalidationGeneration) {
              revokeSessionLease();
              if (error instanceof ChatForbiddenError) {
                this.displayStreams.unwatch(ws);
                for (const subscribers of this.sessionSubscribers.values()) subscribers.delete(ws);
                this.sendSocketEvent(ws, { type: 'error', code: 'CHAT_FORBIDDEN', error: '权限不足' });
              } else if (error instanceof ActorAuthenticationError) {
                closeAfterAuthFailure(4001, 'Unauthorized');
              } else {
                closeAfterAuthFailure(1013, 'Service unavailable');
              }
            }
          }).finally(() => {
            if (authGeneration === revalidationGeneration) {
              revalidationInFlight = false;
              (ws as any)._revalidationInFlight = false;
            }
          });
        }

        (ws as any)._isAlive = false;
        ws.ping();
      }, this.heartbeatIntervalMs);

      ws.on('pong', () => {
        (ws as any)._isAlive = true;
      });

      ws.on('close', (code, reasonBuffer) => {
        platformLogs.record({ component: 'ws', eventType: 'connection.closed', status: code === 1000 || code === 1001 ? 'ok' : 'unknown',
          correlationId: connectionId, errorCode: `WS_${code}`, releaseId: process.env.SLIDE_RELEASE_ID });
        console.warn('[DirectAdapter] WebSocket closed', JSON.stringify({
          timestamp: new Date().toISOString(),
          connectionId,
          connectedAt,
          code,
          reasonBytes: reasonBuffer.length,
          wasClean: code !== 1006,
          userId: authenticatedUserId,
          pendingMessages: [...pendingMessages].map(([messageId, idempotencyKey]) => ({ messageId, idempotencyKey })),
        }));
        clearTimeout(authTimer);
        clearTimeout(credentialTimer);
        clearInterval(heartbeatTimer);
        clearAuthentication();
        this.displayStreams.unwatch(ws);
        // Unsubscribe from all session broadcasts
        for (const [key, subs] of this.sessionSubscribers) {
          subs.delete(ws);
          if (!subs.size) this.sessionSubscribers.delete(key);
        }
      });

      const handleMessage = async (raw: Buffer) => {
        if (authState === 'closed' || ws.readyState !== WebSocket.OPEN) return;
        if (!frameLimiter.allow()) {
          ws.close(4008, 'Rate limit exceeded');
          return;
        }
        let msg: { type?: string; sessionKey?: string; message?: string; [key: string]: unknown };
        try {
          msg = JSON.parse(raw.toString());
        } catch {
          this.sendSocketEvent(ws, { type: 'error', error: 'Invalid JSON' });
          return;
        }

        if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.type !== 'string') {
          this.sendSocketEvent(ws, { type: 'error', error: 'Invalid message envelope' });
          return;
        }

        // D-09/D-10: JWT auth frame -- must be first message after WS connect
        if (msg.type === 'auth') {
          if (authState !== 'unauthenticated') {
            closeAfterAuthFailure(4001, 'Authentication already attempted');
            return;
          }
          const token = msg.token as string;
          const JWT_SECRET = process.env.JWT_SECRET_KEY;
          if (!JWT_SECRET) {
            console.error('[DirectAdapter] JWT_SECRET_KEY not set, rejecting all auth');
            closeAfterAuthFailure(4001, 'Server misconfigured: JWT_SECRET_KEY not set');
            return;
          }
          authState = 'authenticating';
          authGeneration += 1;
          const authenticationGeneration = authGeneration;
          (ws as any)._authState = authState;
          let finishAuth!: () => void;
          authInFlight = new Promise<void>(resolve => { finishAuth = resolve; });
          try {
            const authenticatedActor = await this.actorContexts.authenticateAccessToken(
              token,
              JWT_SECRET,
              randomUUID(),
            );
            if (ws.readyState === WebSocket.OPEN
              && authState === 'authenticating'
              && authGeneration === authenticationGeneration) {
              const credential = chatCredential(authenticatedActor);
              if (!credential) throw new ActorAuthenticationError();
              credentialTimer = setTimeout(() => closeAfterAuthFailure(4001, 'Access credential expired'), Math.max(0, credential.expiresAt - Date.now()));
              connectionActor = authenticatedActor;
              connectionCeiling = authenticatedActor;
              authenticatedUserId = authenticatedActor.userId;
              authState = 'authenticated';
              (ws as any)._actorContext = authenticatedActor;
              (ws as any)._authState = authState;
              clearTimeout(authTimer);
              const partsEnabled = process.env.SLIDE_PARTS_STREAM_ENABLED !== 'false' && Array.isArray(msg.capabilities) && msg.capabilities.includes(PARTS_STREAM_CAPABILITY);
              if (partsEnabled) this.partsPeers.add(ws);
              this.sendSocketEvent(ws, { type: 'auth_ok', ...(partsEnabled ? { capabilities: [PARTS_STREAM_CAPABILITY] } : {}) });
              console.log('[DirectAdapter] WS authenticated', JSON.stringify({ connectionId, userId: authenticatedUserId }));
            }
          } catch (error) {
            if (authGeneration === authenticationGeneration) {
              if (error instanceof PlatformUnavailableError) closeAfterAuthFailure(1013, 'Service unavailable');
              else if (error instanceof ActorAuthenticationError && error.cause instanceof jwt.TokenExpiredError) {
                closeAfterAuthFailure(4001, 'Access credential expired');
              } else closeAfterAuthFailure(4001, 'Unauthorized');
            }
          } finally {
            authInFlight = null;
            finishAuth();
          }
          return;
        }

        // Wait for an in-flight auth handshake so pipelined frames do not race into 4002.
        if (authState === 'authenticating' && authInFlight) {
          await authInFlight;
          if ((authState as ConnectionAuthState) === 'closed' || ws.readyState !== WebSocket.OPEN) return;
        }

        // D-11: Reject unauthenticated messages before auth
        if (authState !== 'authenticated' || !connectionActor) {
          closeAfterAuthFailure(4002, 'Authenticate first');
          return;
        }

        // Receipt order wins over asynchronous authorization/admission completion.
        if (this.partsPeers.has(ws) && ['chat.watch', 'chat.send'].includes(msg.type) && typeof msg.sessionKey === 'string'
          && typeof msg.subscriptionId === 'string' && msg.subscriptionId.length > 0 && msg.subscriptionId.length <= 512) {
          subscriptionRequests.set(chatSessionId(msg.sessionKey), msg.subscriptionId);
          while (subscriptionRequests.size > this.displayStreams.limits.maxSubscriptionsPerPeer) subscriptionRequests.delete(subscriptionRequests.keys().next().value!);
        }

        // A connection may outlive a user disablement or role/session change.
        // Revalidate before every command so revocation takes effect without
        // waiting for the heartbeat interval.
        const commandGeneration = authGeneration;
        const watchId = typeof msg.id === 'string' ? msg.id : '';
        let currentInvestigationIntent: number | undefined;
        if (msg.type === 'investigation.watch' || msg.type === 'investigation.unwatch') {
          if (!Value.Check(msg.type === 'investigation.watch' ? InvestigationWatchSchema : InvestigationUnwatchSchema, msg)) {
            this.sendSocketEvent(ws, { type: 'investigation.error', code: 'INVESTIGATION_INPUT_INVALID' }); return;
          }
          currentInvestigationIntent = ++investigationIntent;
          if (watchId) {
            investigationIntents.set(watchId, currentInvestigationIntent);
            this.investigationWatches.unwatch(investigationPeer, watchId);
            while (investigationIntents.size > 8) {
              const oldest = investigationIntents.keys().next().value!;
              investigationIntents.delete(oldest); this.investigationWatches.unwatch(investigationPeer, oldest);
            }
          } else {
            investigationIntents.clear(); this.investigationWatches.unwatch(investigationPeer);
          }
        }
        try {
          assertChatCredential(connectionActor);
          const revalidatedActor = await this.actorContexts.revalidateActor(
            connectionActor,
            randomUUID(),
          );
          // Another frame or transport close may revoke this generation while
          // SQL revalidation is in flight. Never restore it or admit new work.
          if (ws.readyState !== WebSocket.OPEN || authState !== 'authenticated'
            || authGeneration !== commandGeneration) return;
          connectionActor = carryChatCredential(connectionActor, revalidatedActor);
          (ws as any)._actorContext = connectionActor;
        } catch (error) {
          closeAfterAuthFailure(error instanceof PlatformUnavailableError ? 1013 : 4001, error instanceof PlatformUnavailableError ? 'Service unavailable' : 'Unauthorized');
          return;
        }

        if ((String(msg.type).startsWith('chat.') || String(msg.type).startsWith('memory.'))
          && !['chat.cancel', 'chat.unwatch', 'memory.stop'].includes(String(msg.type))) {
          try { assertChatPermission(connectionActor); }
          catch (error) {
            revokeSubscriptionOnAuthError(error);
            this.sendSocketEvent(ws, { type: 'error', code: 'CHAT_FORBIDDEN', error: '权限不足', messageId: msg.messageId,
              sessionKey: typeof msg.sessionKey === 'string' ? chatSessionId(msg.sessionKey) : undefined, runId: msg.runId });
            return;
          }
        }
        switch (msg.type) {
          case 'investigation.watch': {
            try {
              // Original connection ceiling is retained by the watch; a later
              // admin promotion cannot expand an existing subscription.
              if (!watchId || investigationIntents.get(watchId) !== currentInvestigationIntent) break;
              await this.investigationWatches.watch(investigationPeer, connectionCeiling!, watchId, msg.afterSequence as number | undefined);
            } catch (error) {
              if (authGeneration === commandGeneration && ws.readyState === WebSocket.OPEN
                && investigationIntents.get(watchId!) === currentInvestigationIntent) {
                const failure = investigationWatchFailure(error);
                if (failure === 'authority_revoked') this.sendSocketEvent(ws, { type: 'investigation.error', code: 'INVESTIGATION_NOT_FOUND' });
                else investigationPeer.close(failure);
              }
            }
            break;
          }
          case 'investigation.unwatch': {
            // Unwatch already took effect at frame receipt. Repeating it here
            // could let a slow revalidation erase a newer successful watch.
            break;
          }
          case 'chat.steer': {
            const requestId = typeof msg.requestId === 'string' ? msg.requestId : '';
            const rawKey = typeof msg.sessionKey === 'string' ? msg.sessionKey.trim() : '';
            const message = typeof msg.message === 'string' ? msg.message.trim() : '';
            const respond = (status: string, runId?: string) => this.sendSocketEvent(ws,
              { type: 'steer.result', requestId, status, ...(runId ? { runId } : {}) });
            if (!requestId || requestId.length > 128 || !rawKey || rawKey.length > 512
              || !message || message.length > this.runtimeLimits.maxMessageChars) {
              respond('invalid'); break;
            }
            const sessionId = chatSessionId(rawKey);
            try {
              await chatDatabaseService.authorizeSession(connectionActor, sessionId, 'append');
              const candidates = [...this.activeRuns.entries()].filter(([, run]) =>
                run.actorId === connectionActor!.userId && run.sessionId === sessionId && !run.controller.signal.aborted && run.acceptingSteers !== false);
              if (candidates.length !== 1) { respond(candidates.length ? 'ambiguous' : 'no_active_run'); break; }
              const [runId, active] = candidates[0];
              const persisted = await agentRunService.getForActor(runId, connectionActor.userId, sessionId);
              // Recheck identity after every asynchronous boundary; a replacement
              // Run must not receive a command admitted for the previous one.
              if (!persisted || persisted.state !== 'running' || (persisted.result as { completionPending?: boolean })?.completionPending
                || this.activeRuns.get(runId) !== active || active.controller.signal.aborted || active.acceptingSteers === false) {
                respond('no_active_run'); break;
              }
              if (ws.readyState !== WebSocket.OPEN || authGeneration !== commandGeneration) break;
              if (active.injections.length >= 15) { respond('queue_full'); break; }
              active.injections.push({ id: randomUUID(), message });
              respond('queued', runId);
            } catch { respond('unavailable'); }
            break;
          }
          case 'chat.send': {
            if ((msg as any).protocolVersion === 2) {
              const parsed = validateChatSendV2(msg);
              if (!parsed.ok) {
                this.sendSocketEvent(ws, { type: 'protocol.error', code: 'error' in parsed ? parsed.error : 'PROTOCOL_INVALID' });
                return;
              }
            } else if ((msg as any).protocolVersion !== undefined) {
              this.sendSocketEvent(ws, { type: 'protocol.error', code: 'PROTOCOL_VERSION_UNSUPPORTED' });
              return;
            }
            const messageActor = connectionActor;
            const rawSessionKey = (msg.sessionKey as string | undefined)?.trim() || '';
            // Validate sessionKey length to prevent resource exhaustion (WR-03)
            if (rawSessionKey.length > 512) {
              this.sendSocketEvent(ws, { type: 'error', error: 'Session key too long' });
              return;
            }
            // Parse session key (agent format): agent:<agentId>:<actualKey> → actualKey
            let sessionKey = chatSessionId(rawSessionKey);
            const userMessage = (msg.message as string) || '';
            if (!userMessage) {
              this.sendSocketEvent(ws, { type: 'error', error: 'Message is required' });
              return;
            }
            if (userMessage.length > this.runtimeLimits.maxMessageChars) {
              this.sendSocketEvent(ws, { type: 'protocol.error', code: 'MESSAGE_TOO_LARGE' });
              return;
            }

            const idempotencyKey = msg.idempotencyKey as string | undefined;
            const messageId = msg.messageId as string | undefined;
            let replayRunId: string | undefined;
            if (idempotencyKey && messageId) {
              pendingMessages.set(messageId, idempotencyKey);
              while (pendingMessages.size > 100) pendingMessages.delete(pendingMessages.keys().next().value!);
              try {
                let existingRun = await agentRunService.findByIdempotencyKey(
                  messageActor.userId,
                  idempotencyKey,
                );
                if (existingRun) {
                  replayRunId = existingRun.id;
                  if (existingRun.messageId !== messageId
                    || (rawSessionKey && existingRun.sessionId !== sessionKey)) {
                    this.sendSocketEvent(ws, { type: 'protocol.error', code: 'IDEMPOTENCY_CONFLICT' });
                    return;
                  }
                  sessionKey = existingRun.sessionId;
                  await chatDatabaseService.authorizeSession(messageActor, existingRun.sessionId, 'append');
                  grantSessionLease(existingRun.sessionId);
                  subscribeToSession(existingRun.sessionId);
                  try {
                    existingRun = await agentRunService.recoverCompletion(existingRun);
                  } catch (error) {
                    if (error instanceof PlatformUnavailableError) { closeAfterAuthFailure(1013, 'Service unavailable'); return; }
                    if (error instanceof ActorAuthenticationError) { closeAfterAuthFailure(4001, 'Unauthorized'); return; }
                    this.sendSocketEvent(ws, { type: 'run.snapshot', run: existingRun, messageId, sessionKey: existingRun.sessionId });
                    this.sendSocketEvent(ws, { type: 'error', code: 'COMPLETION_STORAGE_FAILED', retryable: true,
                      error: '回答保存未确认，请重试或重连恢复。', runId: existingRun.id, messageId, sessionKey: existingRun.sessionId });
                    return;
                  }
                  this.sendSocketEvent(ws, {
                    type: 'run.snapshot',
                    run: existingRun,
                    messageId,
                    sessionKey: existingRun.sessionId,
                  });
                  if (existingRun.state === 'completed') await this.extractCompletedMemory(messageActor, existingRun.sessionId, existingRun.id);
                  return;
                }
              } catch (err) {
                if (err instanceof PlatformUnavailableError) { closeAfterAuthFailure(1013, 'Service unavailable'); return; }
                if (err instanceof ActorAuthenticationError) { closeAfterAuthFailure(4001, 'Unauthorized'); return; }
                revokeSubscriptionOnAuthError(err, sessionKey);
                const errorMsg = err instanceof Error ? err.message : String(err);
                this.sendSocketEvent(ws, { type: 'error', error: errorMsg, sessionKey, messageId, runId: replayRunId, ...(err instanceof ChatForbiddenError ? { code: 'CHAT_FORBIDDEN' } : err instanceof ChatSessionNotFoundError ? { code: 'CHAT_SESSION_NOT_FOUND' } : {}) });
                return;
              }
            }

            const chatPolicy = await this.resolvePolicy('chat');
            if (!this.runLimiter.acquire(messageActor.userId)) {
              this.sendSocketEvent(ws, { type: 'protocol.error', code: 'RUN_CONCURRENCY_LIMIT' });
              return;
            }

            const controller = new AbortController();
            const runTimeout = chatPolicy.runTimeoutMs === undefined ? undefined : setTimeout(() => controller.abort(new Error('CHAT_TIMED_OUT')), chatPolicy.runTimeoutMs);

            let persistentRun: { run: AgentRun; created: boolean } | undefined;
            let completionAttempted = false;
            const turnStartedAt = Date.now();
            try {
              if (!sessionKey) {
                const created = await chatDatabaseService.createSession(messageActor, { title: '新会话' });
                sessionKey = created.session_id;
                grantSessionLease(sessionKey);
                this.sendSocketEvent(ws, { type: 'session.created', sessionKey, messageId });
              } else {
                await chatDatabaseService.authorizeSession(messageActor, sessionKey, 'append');
                grantSessionLease(sessionKey);
              }

              persistentRun = idempotencyKey && messageId
                ? await agentRunService.claim(messageActor.userId, sessionKey, messageId, idempotencyKey, messageActor)
                : undefined;
              if (persistentRun && !persistentRun.created) {
                if (persistentRun.run.messageId !== messageId) {
                  this.sendSocketEvent(ws, { type: 'protocol.error', code: 'IDEMPOTENCY_CONFLICT' });
                  return;
                }
                sessionKey = persistentRun.run.sessionId;
                await chatDatabaseService.authorizeSession(messageActor, sessionKey, 'append');
                grantSessionLease(sessionKey);
                persistentRun.run = await agentRunService.recoverCompletion(persistentRun.run);
                subscribeToSession(sessionKey, typeof msg.subscriptionId === 'string' ? msg.subscriptionId : undefined);
                this.sendSocketEvent(ws, {
                  type: 'run.snapshot',
                  run: persistentRun.run,
                  messageId,
                  sessionKey,
                });
                if (persistentRun.run.state === 'completed') await this.extractCompletedMemory(messageActor, sessionKey, persistentRun.run.id, controller.signal);
                return;
              }
              if (persistentRun) {
                this.activeRuns.set(persistentRun.run.id, { actorId: messageActor.userId, sessionId: sessionKey, controller, acceptingSteers: true, injections: [] });
                subscribeToSession(sessionKey, typeof msg.subscriptionId === 'string' ? msg.subscriptionId : undefined);
                this.sendSocketEvent(ws, { type: 'run.started', runId: persistentRun.run.id, sessionKey, messageId });
              }

              const userFactId = persistentRun ? `run_${persistentRun.run.id}_user` : `msg_${randomUUID()}_user`;
              await chatDatabaseService.addMessage(messageActor, sessionKey, {
                messageId: userFactId,
                role: 'user',
                content: userMessage,
                metadata: { canonicalRunId: persistentRun?.run.id ?? userFactId, canonicalTurnId: userFactId },
              });

              // Authorization succeeds before the connection joins broadcasts.
              subscribeToSession(sessionKey, typeof msg.subscriptionId === 'string' ? msg.subscriptionId : undefined);

              let completionEvent: Extract<ChatEvent, { type: 'complete' }> | undefined;
              let failureEvent: Extract<ChatEvent, { type: 'error' | 'cancelled' }> | undefined;
              const response = new ChatResponse();
              const chatResult = await this.chat(sessionKey, userMessage, async (event) => {
                response.observe(event);
                // Normal completion uses the durable commit and replay path below.
                if (event.type === 'complete') { completionEvent = event; return; }
                if (event.type === 'cancelled' || event.type === 'error') {
                  const durationMs = Math.max(1, Date.now() - turnStartedAt);
                  const assistant = response.message();
                  if (assistant) {
                    event = { ...event, durationMs, messageSequence: await chatDatabaseService.addMessage(messageActor, sessionKey, {
                      messageId: event.messageParts?.id ?? `msg_${randomUUID()}_asst`,
                      role: 'assistant',
                      ...assistant,
                      metadata: { ...assistant.metadata, durationMs, stopReason: event.type === 'cancelled' ? 'cancelled' : 'failed', canonicalRunId: persistentRun?.run.id, canonicalTurnId: userFactId },
                      parentId: userFactId,
                    }) };
                  } else {
                    event = { ...event, durationMs };
                  }
                }
                // Reconnect must observe the durable terminal state as soon as
                // the client receives a failure/cancellation event.
                if (persistentRun && (event.type === 'error' || event.type === 'cancelled')) {
                  failureEvent = event;
                  return;
                }
                sendToSession(sessionKey, {
                  ...event,
                  ...(persistentRun ? { runId: persistentRun.run.id, sessionKey } : {}),
                }, event.type !== 'error' && event.type !== 'cancelled');
              }, messageActor, controller.signal, idempotencyKey, persistentRun?.run.id, userFactId);
              if (chatResult.stopReason === 'completed') {
                completionAttempted = true;
                const durationMs = Math.max(1, Date.now() - turnStartedAt);
                const event = { ...(completionEvent ?? { type: 'complete' as const, finalContent: chatResult.finalContent ?? '', resolution: chatResult.resolution }), durationMs };
                if (persistentRun) {
                  const committed = await agentRunService.complete(persistentRun.run, event);
                  sendToSession(sessionKey, { type: 'run.snapshot', run: committed, messageId, sessionKey });
                  if (committed.state === 'completed') {
                    sendToSession(sessionKey, { ...(committed.result as { event: ChatEvent }).event, runId: committed.id, sessionKey });
                    await this.extractCompletedMemory(messageActor, sessionKey, committed.id, controller.signal);
                  } else if (committed.state === 'cancelled') {
                    this.displayStreams.markCancelled(sessionKey, committed.id);
                  }
                } else {
                  if (event.finalContent || event.thinkingContent) {
                    const content = event.thinkingContent
                      ? `<think>${event.thinkingContent}</think>\n\n${event.finalContent || ''}` : event.finalContent!;
                    event.messageSequence = await chatDatabaseService.addMessage(messageActor, sessionKey, {
                      messageId: event.messageParts?.id ?? `msg_${randomUUID()}_asst`, role: 'assistant', content, parentId: userFactId,
                      metadata: { durationMs, canonicalRunId: event.messageParts?.runId, canonicalTurnId: userFactId, messageParts: event.messageParts },
                    });
                    if (event.messageParts) {
                      event.messageParts = persistedMessageParts({ ...event.messageParts.legacy, messageParts: event.messageParts, metadata: { stopReason: 'completed' } } as import('@slide/agent-core').SessionEntry).messageParts;
                      if (event.projection) event.projection = { ...event.projection, operations: [...event.projection.operations,
                        { type: 'parts.persisted', documents: projectionDocuments([event.messageParts!]) },
                        { type: 'run.terminal', outcome: 'completed', durable: event.messageParts!.durable }] };
                    }
                  }
                  sendToSession(sessionKey, { ...event });
                }
              }
              if (persistentRun && chatResult.stopReason !== 'completed') {
                const terminal = chatResult.stopReason === 'max_iterations' ? 'partial'
                  : chatResult.stopReason === 'cancelled' ? 'cancelled'
                  : chatResult.stopReason === 'timed_out' ? 'timed_out'
                  : 'failed';
                await agentRunService.finish(persistentRun.run.id, terminal, { stopReason: chatResult.stopReason, resolution: chatResult.resolution });
                this.activeRuns.delete(persistentRun.run.id);
                if (failureEvent) sendToSession(sessionKey, { ...failureEvent, runId: persistentRun.run.id, sessionKey });
              }
            } catch (err) {
              const errorMsg = err instanceof Error ? err.message : String(err);
              // A failed chat retains its run record so replay returns the terminal snapshot.
              if (persistentRun?.created) {
                try {
                  if (completionAttempted) await agentRunService.failUnstagedCompletion(persistentRun.run.id);
                  else await agentRunService.finish(persistentRun.run.id, err instanceof ActorAuthenticationError || err instanceof ChatForbiddenError ? 'cancelled' : 'failed', undefined, { message: errorMsg });
                  this.activeRuns.delete(persistentRun.run.id);
                } catch { /* preserve the original request failure */ }
                // Ensure DisplayStreamAuthority transitions to terminal so reconnecting
                // parts-stream-v1 peers never see a permanently running snapshot.
                if (sessionKey) {
                  if (err instanceof ActorAuthenticationError || err instanceof ChatForbiddenError) {
                    this.displayStreams.markCancelled(sessionKey, persistentRun.run.id);
                  } else {
                    this.displayStreams.markFailed(sessionKey, persistentRun.run.id, completionAttempted ? '回答保存未确认，请重试或重连恢复。' : errorMsg);
                  }
                }
              }
              if (err instanceof PlatformUnavailableError) { closeAfterAuthFailure(1013, 'Service unavailable'); return; }
              if (err instanceof ActorAuthenticationError) { closeAfterAuthFailure(4001, 'Unauthorized'); return; }
              revokeSubscriptionOnAuthError(err, sessionKey);
              const failure = { type: 'error', sessionKey, messageId, ...(err instanceof ChatForbiddenError ? { code: 'CHAT_FORBIDDEN' } : err instanceof ChatSessionNotFoundError ? { code: 'CHAT_SESSION_NOT_FOUND' } : {}), error: completionAttempted ? '回答保存未确认，请重试或重连恢复。' : errorMsg,
                ...(completionAttempted ? { code: 'COMPLETION_STORAGE_FAILED', retryable: true } : {}),
                ...(persistentRun ? { runId: persistentRun.run.id, sessionKey } : {}),
              };
              if (this.sessionSubscribers.get(sessionKey)?.has(ws)) sendToSession(sessionKey, failure);
              else if (ws.readyState === WebSocket.OPEN) this.socketWriter.send(ws, JSON.stringify(failure), failure);
            } finally {
              if (persistentRun?.created) this.activeRuns.delete(persistentRun.run.id);
              clearTimeout(runTimeout);
              const unsettled = this.sessionOperations.get(sessionKey);
              if (unsettled?.size) void Promise.all(unsettled).then(() => this.runLimiter.release(messageActor.userId));
              else this.runLimiter.release(messageActor.userId);
              if (messageId) pendingMessages.delete(messageId);
            }
            break;
          }

          case 'chat.cancel': {
            const runId = typeof msg.runId === 'string' ? msg.runId : '';
            const cancelSession = chatSessionId(typeof msg.sessionKey === 'string' ? msg.sessionKey : '');
            const active = this.activeRuns.get(runId);
            if (!active || active.actorId !== connectionActor.userId || active.sessionId !== cancelSession) {
              this.sendSocketEvent(ws, { type: 'protocol.error', code: 'RUN_NOT_CANCELLABLE' });
              return;
            }
            if (await agentRunService.cancelForActor(runId, connectionActor.userId, cancelSession)) {
              this.displayStreams.markCancelled(cancelSession, runId);
              active.controller.abort();
              // Acknowledge the durable cancellation even while the provider is settling.
              const cancelled = await agentRunService.getForActor(runId, active.actorId, cancelSession);
              if (cancelled?.state === 'cancelled' && authGeneration === commandGeneration) {
                this.sendSocketEvent(ws, { type: 'run.snapshot', run: cancelled, messageId: cancelled.messageId, sessionKey: cancelSession });
              }
            } else this.sendSocketEvent(ws, { type: 'protocol.error', code: 'RUN_NOT_CANCELLABLE' });
            break;
          }

          case 'memory.list':
          case 'memory.export':
          case 'memory.delete':
          case 'memory.share':
          case 'memory.import':
          case 'memory.stop':
          case 'memory.retry': {
            try {
              const memorySession = String(msg.sessionKey ?? '');
              const memory = await this.getBusinessMemory();
              let result: unknown;
              if (msg.type === 'memory.stop') result = await memory.request(connectionActor, memorySession, msg.type, msg);
              else {
                const memoryActor = connectionActor;
                const scope = new ChatExecution(memoryActor, memorySession, randomUUID(),
                  () => chatDatabaseService.authorizeSession(memoryActor, memorySession, 'append'));
                try { result = await withChatExecution(scope, () => memory.request(memoryActor, memorySession, msg.type!, msg)); }
                finally { scope.release(); }
              }
              if (ws.readyState === WebSocket.OPEN) this.sendSocketEvent(ws, { type: 'memory.result', operation: msg.type, messageId: msg.messageId, sessionKey: String(msg.sessionKey ?? ''), result });
            } catch (error) {
              if (error instanceof PlatformUnavailableError) { closeAfterAuthFailure(1013, 'Service unavailable'); break; }
              if (error instanceof ActorAuthenticationError) { closeAfterAuthFailure(4001, 'Unauthorized'); break; }
              if (ws.readyState === WebSocket.OPEN) this.sendSocketEvent(ws, { type: 'error', messageId: msg.messageId, sessionKey: chatSessionId(String(msg.sessionKey ?? '')), error: 'Memory request failed' });
            }
            break;
          }

          case 'chat.history': {
            const historySessionKey = chatSessionId(typeof msg.sessionKey === 'string' ? msg.sessionKey.trim() : '');
            try {
              const messages = await chatDatabaseService.getMessages(connectionActor, historySessionKey, 200);
              // Map DB records to frontend-compatible message format
              const mapped = messages.map((m) => ({
                id: m.message_id,
                sequence: m.sequence,
                role: m.role,
                content: m.content,
                messageParts: m.messageParts,
                createdAt: m.created_at instanceof Date ? m.created_at.toISOString() : m.created_at,
              }));
              this.sendSocketEvent(ws, { type: 'complete', messages: mapped, sessionKey: historySessionKey });
            } catch (dbErr) {
              if (dbErr instanceof PlatformUnavailableError) { closeAfterAuthFailure(1013, 'Service unavailable'); break; }
              if (dbErr instanceof ActorAuthenticationError) { closeAfterAuthFailure(4001, 'Unauthorized'); break; }
              revokeSubscriptionOnAuthError(dbErr, historySessionKey);
              console.error('[DirectAdapter] chat.history failed:', dbErr instanceof Error ? dbErr.message : String(dbErr));
              this.sendSocketEvent(ws, { type: 'error', sessionKey: historySessionKey, messageId: msg.messageId, runId: msg.runId, ...(dbErr instanceof ChatForbiddenError ? { code: 'CHAT_FORBIDDEN' } : dbErr instanceof ChatSessionNotFoundError ? { code: 'CHAT_SESSION_NOT_FOUND' } : {}), error: dbErr instanceof ChatForbiddenError ? '权限不足' : dbErr instanceof ChatSessionNotFoundError ? 'Session not found' : 'History request failed' });
            }
            break;
          }

          case 'chat.unwatch': {
            if (typeof msg.sessionKey === 'string') {
              const key = chatSessionId(msg.sessionKey);
              revokeSessionLease(key);
              this.sessionSubscribers.get(key)?.delete(ws);
              this.displayStreams.unwatch(ws, key);
              subscriptionRequests.delete(key);
            }
            break;
          }
          case 'chat.watch': {
            // Subscribe WS to session for invoke() completion broadcasts
            const watchKey = chatSessionId(typeof msg.sessionKey === 'string' ? msg.sessionKey.trim() : '');
            if (watchKey) {
              try {
                await chatDatabaseService.authorizeSession(connectionActor, watchKey, 'watch');
                if (ws.readyState !== WebSocket.OPEN || authState !== 'authenticated' || authGeneration !== commandGeneration) break;
                if (this.partsPeers.has(ws) && subscriptionRequests.get(watchKey) !== msg.subscriptionId) break;
                if (this.partsPeers.has(ws)) {
                  const subId = typeof msg.subscriptionId === 'string' ? msg.subscriptionId : '';
                  const ok = this.displayStreams.watch(ws, watchKey, subId,
                    event => this.socketWriter.send(ws, JSON.stringify({ ...event, sessionKey: watchKey }), {
                      type: event.type,
                      sessionKey: watchKey,
                      hotDelta: isHotDisplayDelta(event),
                    }), msg.cursor as DisplayCursor | undefined);
                  if (!ok) {
                    this.sendSocketEvent(ws, { type: 'protocol.error', code: 'STREAM_SUBSCRIPTION_LIMIT' });
                    break;
                  }
                  if (!this.sessionSubscribers.has(watchKey)) this.sessionSubscribers.set(watchKey, new Set());
                  this.sessionSubscribers.get(watchKey)!.add(ws);
                  grantSessionLease(watchKey);
                } else {
                  if (!this.sessionSubscribers.has(watchKey)) this.sessionSubscribers.set(watchKey, new Set());
                  this.sessionSubscribers.get(watchKey)!.add(ws);
                  grantSessionLease(watchKey);
                  const stream = this.displayStreams.legacySnapshot(watchKey);
                  if (stream) this.socketWriter.send(ws, JSON.stringify({ ...stream, sessionKey: watchKey }), { type: String(stream.type ?? 'text_delta'), sessionKey: watchKey });
                }
                // Refresh/reconnect need not retain the original request key.
                for (const pending of await agentRunService.pendingCompletions(connectionActor.userId, watchKey)) {
                  try {
                    const recovered = await agentRunService.recoverCompletion(pending);
                    sendToSession(watchKey, { type: 'run.snapshot', run: recovered, messageId: recovered.messageId, sessionKey: watchKey });
                    if (recovered.state === 'completed') {
                      sendToSession(watchKey, { ...(recovered.result as { event: ChatEvent }).event, runId: recovered.id, sessionKey: watchKey });
                      await this.extractCompletedMemory(connectionActor, watchKey, recovered.id);
                    }
                  } catch (error) {
                    if (error instanceof PlatformUnavailableError || error instanceof ActorAuthenticationError) throw error;
                    if (ws.readyState === WebSocket.OPEN) this.sendSocketEvent(ws, { type: 'run.snapshot', run: pending, messageId: pending.messageId, sessionKey: watchKey });
                    sendToSession(watchKey, { type: 'error', code: 'COMPLETION_STORAGE_FAILED', retryable: true,
                      error: '回答保存未确认，请重试或重连恢复。', runId: pending.id, messageId: pending.messageId, sessionKey: watchKey });
                  }
                }
              } catch (error) {
                if (error instanceof PlatformUnavailableError) { closeAfterAuthFailure(1013, 'Service unavailable'); break; }
                if (error instanceof ActorAuthenticationError) { closeAfterAuthFailure(4001, 'Unauthorized'); break; }
                revokeSubscriptionOnAuthError(error, watchKey);
                this.sendSocketEvent(ws, { type: 'error', sessionKey: watchKey, messageId: msg.messageId, runId: msg.runId, ...(error instanceof ChatForbiddenError ? { code: 'CHAT_FORBIDDEN' } : error instanceof ChatSessionNotFoundError ? { code: 'CHAT_SESSION_NOT_FOUND' } : {}), error: error instanceof ChatForbiddenError ? '权限不足' : error instanceof ChatSessionNotFoundError ? 'Session not found' : 'Watch request failed' });
              }
            }
            break;
          }

          default:
            this.sendSocketEvent(ws, { type: 'error', error: `Unknown message type: ${msg.type}` });
        }
      };

      // EventEmitter does not await async listeners. Contain failures here so a
      // single message cannot become a process-level unhandled rejection.
      ws.on('message', (raw: Buffer) => {
        if (this.lifecycle.signal.aborted) return;
        const operation = handleMessage(raw).catch(() => {
          clearAuthentication();
          platformLogs.record({ component: 'ws', eventType: 'message.error', status: 'failed', correlationId: connectionId, errorCode: 'WS_MESSAGE_HANDLER_ERROR' });
          console.error('[DirectAdapter] WS message handling failed', JSON.stringify({ connectionId, errorCode: 'WS_MESSAGE_HANDLER_ERROR' }));
          if (ws.readyState === WebSocket.OPEN) ws.close(1011, 'Message handling failed');
        });
        return this.observeOperation(operation);
      });

      ws.on('error', (err: Error & { code?: string }) => {
        const errorCode = typeof err.code === 'string' && /^[A-Z][A-Z0-9_]{0,127}$/.test(err.code)
          ? err.code : 'WS_TRANSPORT_ERROR';
        platformLogs.record({ component: 'ws', eventType: 'connection.error', status: 'failed', correlationId: connectionId, errorCode });
        // Exception text may contain client input; retain only bounded codes.
        console.error('[DirectAdapter] WS error:', JSON.stringify({ connectionId, errorCode }));
      });
    });

    this.wsServer.on('error', (err) => {
      platformLogs.record({ component: 'ws', eventType: 'server.error', status: 'failed', errorCode: 'WS_SERVER_ERROR' });
      console.error('[DirectAdapter] WS server error:', err.message);
    });

    console.log(`[DirectAdapter] WS transport listening on port ${port}`);
  }

  private observeSessionOperation(sessionKey: string, operation: Promise<unknown>): void {
    let operations = this.sessionOperations.get(sessionKey);
    if (!operations) { operations = new Set(); this.sessionOperations.set(sessionKey, operations); }
    const settled = operation.then(() => {}, () => {});
    operations.add(settled);
    void settled.then(() => operations!.delete(settled));
  }

  private async withSessionLock<T>(sessionKey: string, task: () => Promise<T>): Promise<T> {
    const previous = this.sessionLocks.get(sessionKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    this.sessionLocks.set(sessionKey, current);
    await previous;
    try {
      return await task();
    } finally {
      const operations = this.sessionOperations.get(sessionKey);
      const releaseOwned = () => {
        this.sessionOperations.delete(sessionKey);
        release();
        if (this.sessionLocks.get(sessionKey) === current) this.sessionLocks.delete(sessionKey);
      };
      if (operations?.size) void Promise.all(operations).then(releaseOwned);
      else releaseOwned();
    }
  }

  // ── chat() — streaming chat session with subsystem integration ──

  async chat(
    sessionKey: string,
    message: string,
    onEvent: ChatEventConsumer,
    _actor?: ActorContext,
    signal?: AbortSignal,
    idempotencyKey?: string,
    runtimeRunId?: string,
    persistedUserId?: string,
  ): Promise<ChatResult> {
    this.lifecycle.signal.throwIfAborted();
    const combined = signal ? AbortSignal.any([signal, this.lifecycle.signal]) : this.lifecycle.signal;
    const scope = _actor ? new ChatExecution(_actor, sessionKey, runtimeRunId ?? randomUUID(),
      () => chatDatabaseService.authorizeSession(_actor, sessionKey, 'append'), combined) : undefined;
    scope?.controller.signal.addEventListener('abort', () => {
      const active = runtimeRunId && this.activeRuns.get(runtimeRunId);
      if (active) { active.injections.length = 0; active.acceptingSteers = false; active.controller.abort(scope.controller.signal.reason); }
    }, { once: true });
    const work = () => this.observeOperation(this.withSessionLock(sessionKey, async () => {
      combined.throwIfAborted();
      await scope?.check();
      return this.runChat(sessionKey, message, onEvent, _actor,
        scope ? AbortSignal.any([combined, scope.controller.signal]) : combined, idempotencyKey, runtimeRunId, persistedUserId);
    }));
    try { return await (scope ? withChatExecution(scope, work) : work()); }
    finally { scope?.release(); }
  }

  private async runChat(
    sessionKey: string,
    message: string,
    onEvent: ChatEventConsumer,
    _actor?: ActorContext,
    signal?: AbortSignal,
    idempotencyKey?: string,
    runtimeRunId?: string,
    persistedUserId?: string,
  ): Promise<ChatResult> {
    const policy = await this.resolvePolicy('chat');
    // Actor-owned facts and checkpoints come strictly from MySQL — never read or fall back to .jsonl files.
    const cacheKey = _actor ? `db:${_actor.userId}:${sessionKey}` : sessionKey;
    const requestKey = idempotencyKey ? createHash('sha256').update(idempotencyKey).digest('hex') : randomUUID();
    const session = _actor ? new Session(cacheKey) : this.sessionManager.getOrCreate(cacheKey);
    const sessMeta = _actor ? await chatDatabaseService.getSessionMetadata(_actor, sessionKey, 'append') : null;
    if (_actor) {
      const page = await canonicalStore.getPage(_actor, sessionKey, 1000);
      session.messages = [];
      session.appendFacts(page.messages);
      session.last_consolidated = 0;
      session.metadata.runtime_checkpoint = sessMeta?.canonicalRuntimeCheckpoint as Record<string, unknown> | undefined;
      if (sessMeta?.canonicalRuntimeCheckpoint === undefined && !this.legacyCleanSessionKeys.has(cacheKey)) {
        // Never promote legacy file history into actor-owned MySQL authority,
        // but detect any unmigrated pre-upgrade pending tool checkpoint so an
        // in-flight legacy tool call is never silently treated as a fresh task.
        // Cache confirmed-clean sessions to avoid repeating synchronous disk probes on every turn.
        const diskLegacyInspection =
          inspectLegacyPendingCheckpoint(this.workspace, cacheKey)
          ?? inspectLegacyPendingCheckpoint(this.workspace, sessionKey);
        if (diskLegacyInspection?.corruptReason) {
          throw new Error(diskLegacyInspection.corruptReason);
        }
        const legacy = diskLegacyInspection?.runtimeCheckpoint;
        const pendingLegacy = diskLegacyInspection?.pendingToolCalls?.length
          ? diskLegacyInspection.pendingToolCalls
          : (legacy?.pendingToolCalls ?? legacy?.pending_tool_calls);
        if (legacy?.runtime_request_key === requestKey) {
          session.metadata.runtime_checkpoint = legacy;
          await canonicalStore.saveCheckpoint(_actor, sessionKey, legacy);
        } else if (Array.isArray(pendingLegacy) && pendingLegacy.length) {
          throw new Error('LEGACY_CHECKPOINT_RECONCILIATION_REQUIRED');
        } else if (!legacy) {
          if (this.legacyCleanSessionKeys.size >= 10_000) this.legacyCleanSessionKeys.clear();
          this.legacyCleanSessionKeys.add(cacheKey);
        }
      }
    }
    let resumeCheckpoint = session.metadata?.runtime_checkpoint as Record<string, unknown> | undefined;
    let pending = resumeCheckpoint?.pendingToolCalls ?? resumeCheckpoint?.pending_tool_calls;
    // A fresh authorized request may leave a failed read-only batch in history.
    // The store checks the old run's durable failure and the exact checkpoint.
    if (_actor && resumeCheckpoint?.phase === 'awaiting_tools'
      && typeof resumeCheckpoint.checkpoint_id === 'string'
      && typeof resumeCheckpoint.canonical_run_id === 'string'
      && runtimeRunId !== resumeCheckpoint.canonical_run_id
      && typeof resumeCheckpoint.runtime_request_key === 'string' && resumeCheckpoint.runtime_request_key !== requestKey
      && !resumeCheckpoint.terminal_resolution && isPendingReadOnlyBatch(resumeCheckpoint, pending)) {
      await checkChatExecution();
      signal?.throwIfAborted();
      if (await canonicalStore.releaseOversizedReadOnlyCheckpoint(_actor, sessionKey, resumeCheckpoint.checkpoint_id, resumeCheckpoint.canonical_run_id)) {
        delete session.metadata.runtime_checkpoint;
        resumeCheckpoint = undefined;
        pending = undefined;
      }
    }
    if (resumeCheckpoint?.terminal_resolution && resumeCheckpoint.runtime_request_key
      && resumeCheckpoint.runtime_request_key !== requestKey && !(Array.isArray(pending) && pending.length)) {
      delete session.metadata.runtime_checkpoint;
      resumeCheckpoint = undefined;
    }
    if (_actor && resumeCheckpoint) {
      const binding = resumeCheckpoint.chat_authority_v1 as { credentialRef?: string; expiresAt?: number; sessionVersion?: number } | undefined;
      const credential = chatCredential(_actor);
      if (!binding || binding.credentialRef !== credential?.id || binding.expiresAt !== credential?.expiresAt
        || binding.sessionVersion !== _actor.sessionVersion) throw new Error('CHAT_CHECKPOINT_RECONCILIATION_REQUIRED');
    }
    // The business history already contains every durably recorded tool fact.
    if (resumeCheckpoint && !_actor) this.runner._restoreRuntimeCheckpoint(session as any);
    // A retry belongs to the checkpoint's original turn. An unresolved tool
    // also retains that identity until the runner reports its settlement guard.
    const retainsIdentity = (!runtimeRunId || resumeCheckpoint?.canonical_run_id === runtimeRunId)
      && (resumeCheckpoint?.runtime_request_key === requestKey || (Array.isArray(pending) && pending.length > 0));
    const checkpointTurnId = retainsIdentity && typeof resumeCheckpoint?.canonical_turn_id === 'string'
      ? resumeCheckpoint.canonical_turn_id : undefined;
    const checkpointRunId = retainsIdentity && typeof resumeCheckpoint?.canonical_run_id === 'string'
      ? resumeCheckpoint.canonical_run_id : undefined;
    const userFactId = persistedUserId ?? checkpointTurnId ?? randomUUID();
    const runId = runtimeRunId ?? checkpointRunId ?? userFactId;
    const usesCheckpointTurn = checkpointTurnId === userFactId;
    if (_actor && !persistedUserId && !usesCheckpointTurn) await chatDatabaseService.addMessage(_actor, sessionKey, {
      messageId: userFactId, role: 'user', content: message,
      metadata: { canonicalRunId: runId, canonicalTurnId: userFactId },
    });
    const currentIndex = session.messages.findIndex(m => m.id === userFactId);
    const resumingTurn = currentIndex >= 0 && usesCheckpointTurn;
    if (currentIndex >= 0 && !resumingTurn) session.messages = session.messages.slice(0, currentIndex);
    const historyBeforeCurrentMessage = session.getHistory(120) as any[];
    if (!resumingTurn) session.addMessage('user', message, { id: userFactId, runId, turnId: userFactId });
    const sessThinkingLevel = (sessMeta?.thinkingLevel as string) || undefined;
    const reasoningEffort = normalizeThinkingLevel(sessThinkingLevel);

    // Build messages with ContextBuilder (D-12)
    const skillNames = this.skillsLoader.listSkills().map(s => s.name);
    const memory = _actor ? await this.getBusinessMemory() : null;
    const memoryScope = _actor && memory ? memory.contextScope(_actor, sessionKey) : undefined;
    const retrieved = memoryScope && _actor && memory ? await memory.retrieve(_actor, sessionKey, message, runId) : undefined;
    const contextMessages = await this.contextBuilder.buildMessages(
      historyBeforeCurrentMessage,
      message,
      skillNames,
      // Retrieval is request-local: do not retain actor identity or selections on the shared builder.
      { memoryScope, memory: retrieved },
    );

    // A resumed request already has its durable user + tool facts in history.
    // Remove only the request-local duplicate user frame added by ContextBuilder.
    if (resumingTurn && historyBeforeCurrentMessage.some(m => m.id === userFactId)) {
      const index = contextMessages.findLastIndex(m => m.role === 'user');
      if (index >= 0) contextMessages.splice(index, 1);
    }

    // Create checkpoint callback that persists to session metadata
    const checkpointCallback = async (payload: Record<string, unknown>) => {
      const streamState = payload.stream_state_v1 as import('@slide/agent-core').StreamSnapshot | undefined;
      if (streamState) streamState.sequence = Math.max(streamState.sequence, sequence);
      const checkpoint: Record<string, unknown> = { ...payload, canonical_run_id: runId, canonical_turn_id: userFactId,
        runtime_request_key: requestKey,
        ...(_actor ? { chat_authority_v1: { credentialRef: chatCredential(_actor)?.id, expiresAt: chatCredential(_actor)?.expiresAt,
          sessionVersion: _actor.sessionVersion, runId } } : {}),
        runtime_policy: { entry: policy.entry, source: policy.source, longChat: policy.longChat, maxIterations: policy.maxIterations, runTimeoutMs: policy.runTimeoutMs } };
      // Final response_ready is a candidate, retained in checkpoint until durable commit.
      const facts = checkpointFacts(checkpoint, runId).filter(m => m.role === 'tool' || m.tool_calls?.length)
        .map(m => {
          const legacy = { ...m, runId, turnId: userFactId }; delete legacy.messageParts;
          const doc = projection.document(m.id!, legacy);
          return { ...m, runId, turnId: userFactId, ...(doc.parts.length ? { messageParts: doc } : {}) };
        });
      const documents = projectionDocuments(facts.map(m => persistedMessageParts(m, 'checkpoint',
        m.tool_calls?.some(call => !facts.some(result => result.tool_call_id === call.id)) ? 'partial' : 'completed').messageParts!));
      const staged = documents.length ? reduceMessageProjection(projection.state, { version: 1, runId, attempt, sequence: sequence + 1,
        operations: [{ type: 'parts.persisted', documents }] }) : projection.state;
      checkpoint.message_projection_v1 = staged;
      const anchorChanged = streamState?.anchor && streamState.anchor.checkpointId !== projection.anchor.id;
      const anchorState = { ...structuredClone(staged), anchorId: streamState?.anchor?.checkpointId ?? projection.anchor.id,
        parts: anchorChanged ? structuredClone(staged.parts).filter(p => p.part.type !== 'tool_input').map(p => ({ ...p, part: { ...p.part, generation: 'ended' as const,
          durable: p.part.durable ?? { kind: 'checkpoint' as const, reference: streamState!.anchor!.checkpointId } } })) : structuredClone(projection.anchor.parts) };
      checkpoint.message_projection_anchor_v1 = anchorState;
      const pendingCalls = checkpoint.pendingToolCalls ?? checkpoint.pending_tool_calls;
      // Actor tool facts are committed atomically in agent_canonical_facts and loaded
      // from canonicalStore on resume. Avoid duplicating large tool payloads in metadata.
      const persistedCheckpoint = _actor && facts.length && !(Array.isArray(pendingCalls) && pendingCalls.length)
        ? (() => {
          const compact: Record<string, unknown> = {
            ...checkpoint,
            completedToolResults: [],
            canonical_fact_refs_v1: facts.map(m => ({
              id: m.id,
              role: m.role,
              ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
              ...(m.name ? { name: m.name } : {}),
            })),
          };
          delete compact.assistantMessage;
          delete compact.assistant_message;
          delete compact.completed_tool_results;
          return compact;
        })()
        : checkpoint;
      if (_actor) {
        if (facts.length) await canonicalStore.appendToolFacts(_actor, sessionKey, userFactId, facts, Number(payload.iteration ?? 0), persistedCheckpoint);
        else await canonicalStore.saveCheckpoint(_actor, sessionKey, persistedCheckpoint);
        session.appendFacts(facts);
        session.metadata.runtime_checkpoint = persistedCheckpoint;
      } else {
        const previousCheckpoint = session.metadata.runtime_checkpoint;
        const previousMessages = [...session.messages];
        session.appendFacts(facts);
        session.metadata.runtime_checkpoint = persistedCheckpoint;
        try { await this.sessionManager.save(session); }
        catch (error) {
          session.messages = previousMessages;
          session.metadata.runtime_checkpoint = previousCheckpoint;
          throw error;
        }
      }
      if (documents.length) await deliver({ type: 'message_parts', operations: [{ type: 'parts.persisted', documents }] });
      if (anchorChanged) {
        projection.anchor = { id: streamState!.anchor!.checkpointId, parts: structuredClone(anchorState.parts) };
        projection.state.anchorId = projection.anchor.id;
      }
    };

    // Create streaming hook that maps to ChatEvent.
    // thinkingHolder captures reasoning text from emitReasoning so it can be
    // embedded in the final message (matching external <think> tag behavior).
    // streamHolder accumulates text deltas for progressive display.
    const restoredStream = (resumeCheckpoint?.canonical_run_id === undefined || resumeCheckpoint.canonical_run_id === runId
      ? resumeCheckpoint?.stream_state_v1 : undefined) as import('@slide/agent-core').StreamSnapshot | undefined;
    const thinkingHolder: { text: string } = { text: restoredStream?.anchor?.reasoning ?? '' };
    const streamHolder: { text: string; safeContent?: string; resetSnapshot?: import('@slide/agent-core').StreamReset } = { text: restoredStream?.anchor?.text ?? '', safeContent: restoredStream?.anchor?.text ?? '' };
    let sequence = restoredStream?.sequence ?? 0;
    let attempt = restoredStream?.attempt ?? 0;
    let sourceRequestId = restoredStream?.sourceRequestId;
    // Explicit admission IDs remain authoritative; never graft another run's
    // projection onto a newly admitted run, including an unresolved old tool.
    const projection = new AdapterMessageProjection(runId, resumeCheckpoint?.canonical_run_id === runId
      ? resumeCheckpoint.message_projection_anchor_v1 : undefined);
    const recoveredFacts = session.messages.filter(m => m.runId === runId && (m.role === 'assistant' || m.role === 'tool') && m.messageParts?.durable).map(m => m.messageParts!);
    if (recoveredFacts.length) projection.state = reduceMessageProjection(projection.state, { version: 1, runId, attempt: projection.state.attempt,
      sequence: projection.state.sequence + 1, operations: [{ type: 'parts.persisted', documents: projectionDocuments(recoveredFacts) }] });
    sequence = Math.max(sequence, projection.state.sequence);
    this.displayStreams.start(sessionKey, runId, userFactId, () => projection.state);
    const consume = orderedChatConsumer(onEvent, this.streamingLimits);
    let streamClosed = false;
    const deliver: ChatEventConsumer = async (event, writerSignal) => {
      const isHotDeliveryEvent =
        event.type === 'text_delta' ||
        event.type === 'thinking_delta' ||
        event.type === 'thinking_end' ||
        event.type === 'tool_progress' ||
        event.type === 'tool_start' ||
        (event.type === 'tool_state' &&
          (event.phase === 'queued' || event.phase === 'running'));
      try {
        if (isHotDeliveryEvent) currentChatExecution()?.checkFast();
        else await currentChatExecution()?.check();
      }
      catch (error) {
        // Runtime timeout/cancel still needs its terminal receipt. Authorization
        // failures suppress content; the caller persists only a safe run state.
        if (!['complete', 'error', 'cancelled'].includes(event.type)) throw error;
        if (error instanceof ActorAuthenticationError || error instanceof ChatForbiddenError || error instanceof PlatformUnavailableError) return;
      }
      if (streamClosed && !['complete', 'error', 'cancelled'].includes(event.type)) return;
      const ordinal = ++sequence;
      const frame = projection.observe(event, attempt, ordinal);
      const ordered = { ...event, sequence: ordinal, attempt, sourceRequestId, projection: frame };
      const terminal = ['complete', 'error', 'cancelled'].includes(event.type);
      if (terminal) streamClosed = true;
      // Actor completion is published only by its existing durable transaction owner.
      if (!terminal || !_actor) this.displayStreams.publish(sessionKey, frame);
      return consume(ordered, writerSignal ?? (['complete', 'error', 'cancelled'].includes(event.type) || (event.type === 'tool_error' && ['unknown', 'cancelled'].includes(event.outcome ?? '')) ? undefined : signal));
    };
    const hook = mapHookEventToChatEvent({ beforeIteration: async ctx => {
      attempt = ctx.streamAttempt ?? attempt + 1; sourceRequestId = ctx.sourceRequestId;
      projection.begin(ctx.messageId ?? `model_${sourceRequestId ?? runId}`);
    } }, deliver, thinkingHolder, streamHolder, runId, projection);

    let terminalEmitted = false;
    try {
      const provider = this.providerForPurpose ? await this.providerForPurpose('chat') : this.provider;
      const authorizeCatalog = this.authorizeToolCatalog;
      const recordDiscovery = this.recordToolDiscovery;
      let discovery: Promise<void> | undefined;
      let discoveryFailure: unknown;
      const auditDiscovery = _actor && authorizeCatalog && recordDiscovery ? async (tools: import('@slide/agent-core').ToolSchema[]) => {
        const names = tools.map(tool => tool.name);
        try {
          if (!discovery) {
            discovery = authorizeCatalog(_actor, names).then(() => recordDiscovery(_actor, names));
            await discovery;
            await currentChatExecution()?.check();
          } else await discovery;
          await authorizeCatalog(_actor, names);
        } catch (error) {
          discoveryFailure = error;
          throw error;
        }
      } : undefined;
      const runner = this.providerForPurpose || auditDiscovery
        ? new AgentRunner(guardedChatProvider(provider, auditDiscovery)) : this.runner;

      const result = await runner.run({
        initialMessages: contextMessages as Message[],
        tools: guardedChatTools(_actor && this.toolsForActor ? this.toolsForActor(_actor) : new ToolRegistry(), this.runtimeLimits.maxToolResultChars),
        model: provider.getDefaultModel(),
        ...runtimeSpec(policy),
        streamingLimits: this.streamingLimits,
        runtimeRunId: runId,
        injectionCallback: _actor ? async (limit = 3) => {
          const active = this.activeRuns.get(runId);
          if (!active || active.controller.signal.aborted || !active.injections.length) return [];
          try {
            const liveActor = await this.actorContexts.revalidateActor(_actor, randomUUID());
            await chatDatabaseService.authorizeSession(liveActor, sessionKey, 'append');
            if (this.activeRuns.get(runId) !== active || active.controller.signal.aborted) return [];
            const messages: Message[] = [];
            for (const item of active.injections.splice(0, limit)) {
              const id = `steer_${item.id}`;
              await chatDatabaseService.addMessage(liveActor, sessionKey, { messageId: id, parentId: userFactId, role: 'user', content: item.message,
                metadata: { canonicalRunId: runId, canonicalTurnId: userFactId } });
              session.addMessage('user', item.message, { id, runId, turnId: userFactId });
              messages.push({ role: 'user', content: item.message });
            }
            return messages;
          } catch (error) {
            // The runtime treats a failed drain as empty. Abort explicitly so
            // revoked authority or an unknown persistence result cannot proceed.
            active.controller.abort(error);
            throw error;
          }
        } : undefined,
        onRuntimePhase: async phase => { await deliver({ type: 'message_parts', operations: [{ type: 'run.status', phase }] }); },
        onRuntimeEvent: recordRuntimeEvent,
        maxToolResultChars: this.runtimeLimits.maxToolResultChars,
        concurrentTools: this.concurrentTools,
        temperature: 0.0,
        reasoningEffort,
        hook,
        checkpointCallback,
        resumeCheckpoint,
        onProviderRequest: request => this.observeSessionOperation(sessionKey, request),
        onToolExecution: request => this.observeSessionOperation(sessionKey, request),
        sessionKey,
        signal,
        idempotencyKey,
        onToolEvent: async event => {
          const base = { toolCallId: event.toolCallId, toolName: event.toolName, occurredAt: event.occurredAt, outcome: event.outcome };
          const args = event.args ? boundedToolValue(event.args, redactSensitiveText) as Record<string, unknown> : undefined;
          if (event.progress) {
            await deliver({ ...base, type: 'tool_progress', progress: boundedToolValue(event.progress, redactSensitiveText) as Record<string, unknown> });
          } else if (event.phase === 'running') {
            await deliver({ ...base, type: 'tool_start', args: args ?? {} });
          } else if (event.phase === 'settled') {
            const preview = buildToolPreview(event.result, event.toolCallId, redactSensitiveText);
            if (event.outcome === 'ok') await deliver({ ...base, type: 'tool_result', result: preview.text, preview });
            else await deliver({ ...base, type: 'tool_error', error: preview.text, preview });
            const result = event.result as { errorCode?: string; data?: { approvalId?: unknown } } | undefined;
            if (result && ['APPROVAL_REQUIRED', 'APPROVAL_PENDING'].includes(result.errorCode ?? '') && result.data?.approvalId) {
              await deliver({ type: 'message_parts', operations: [{ type: 'run.status', phase: 'approval' }] });
            }
          } else await deliver({ ...base, type: 'tool_state', phase: event.phase, ...(args ? { args } : {}) });
        },
      }).catch(async error => {
        if (!signal?.aborted || !(error === signal.reason || error instanceof RuntimeError
          && ['USER_CANCELLED', 'RUN_DEADLINE'].includes(error.code))) throw error;
        const cancelled = cancellationError(signal);
        const stopReason = cancelled.code === 'RUN_DEADLINE' ? 'timed_out' as const : 'cancelled' as const;
        const resolution = { kind: stopReason, reasonCode: cancelled.code, retryable: false,
          safePartialContent: streamHolder.safeContent ?? streamHolder.text };
        const checkpoint = session.metadata.runtime_checkpoint;
        const counters = checkpoint?.runtime_state_v1 as { usage?: Record<string, number> } | undefined;
        // Cancellation inside a control hook bypasses TurnLoop's normal exit.
        // Preserve cumulative counters and the terminal marker; storage errors
        // still propagate and cannot be converted into a successful cancellation.
        if (checkpoint) {
          const { reasonCode: _reason, ...stream } = streamHolder.resetSnapshot ?? { reasonCode: '' };
          await checkpointCallback({ ...checkpoint, ...(streamHolder.resetSnapshot ? { stream_state_v1: stream } : {}),
            ...(checkpoint.phase === 'final_response' ? { phase: 'stream_reset', assistantMessage: undefined, assistant_message: undefined } : {}), terminal_resolution: resolution });
        }
        return { stopReason, finalContent: null, usage: counters?.usage, error: cancelled.message, resolution };
      });

      // Runner failures are normally summarized as a tool/model result. Keep the
      // original platform authorization error for the HTTP/WS denial handlers.
      if (discoveryFailure !== undefined) throw discoveryFailure;
      const active = this.activeRuns.get(runId);
      if (active) active.acceptingSteers = false;

      // Embed reasoning as <think> tags in the session/DB content string.
      // The frontend uses extractThinking() to render it as a collapsible section.
      // The API parses <think> tags back into structured content blocks.
      const stopReason = result.stopReason === 'cancelled' && signal?.reason?.message === 'CHAT_TIMED_OUT'
        ? 'timed_out' : result.stopReason;
      if (stopReason === 'timed_out' && result.stopReason === 'cancelled') {
        result.resolution = { ...result.resolution, kind: 'timed_out', reasonCode: 'RUN_DEADLINE', retryable: false };
      }
      // Failed runner results may contain synthetic error text, not an assistant reply.
      const cleanContent = stopReason === 'completed' ? (result.finalContent ?? '')
        : (result.resolution?.safePartialContent ?? streamHolder.safeContent ?? streamHolder.text);
      streamHolder.safeContent = cleanContent;
      const thinkingContent = thinkingHolder.text || undefined;
      const displayContent = thinkingContent
        ? `<think>${thinkingContent}</think>\n\n${cleanContent}`
        : cleanContent;

      // Keep only acknowledged content if local finalization fails.
      const previousMessages = [...session.messages];
      const previousCheckpoint = session.metadata.runtime_checkpoint;
      // Keep partial replies in the session context as well as database history.
      if (displayContent && !_actor) {
        const extra: any = {};
        if (thinkingContent) extra.reasoning_content = thinkingContent;
        const legacy = { id: `run_${runId}_assistant`, runId, turnId: userFactId, role: 'assistant' as const, content: displayContent, source: 'fact' as const };
        const doc = projection.finalDocument(legacy, stopReason !== 'completed');
        session.addMessage('assistant', displayContent, { ...extra, ...legacy, messageParts: doc, metadata: { stopReason } });
      }

      // Clear checkpoint on successful completion
      if (!_actor && stopReason === 'completed' && session.metadata && 'runtime_checkpoint' in session.metadata) {
        delete session.metadata['runtime_checkpoint'];
      }

      if (!_actor) {
        try { await this.sessionManager.save(session); }
        catch (error) { session.messages = previousMessages; session.metadata.runtime_checkpoint = previousCheckpoint; throw error; }
      }

      terminalEmitted = true;
      const legacy = { id: `run_${runId}_assistant`, runId, turnId: userFactId, role: 'assistant' as const, content: displayContent, source: 'fact' as const };
      let messageParts = projection.finalDocument(legacy, stopReason !== 'completed');
      if (!_actor && displayContent) messageParts = persistedMessageParts({ ...legacy, messageParts, metadata: { stopReason } }, 'checkpoint').messageParts!;
      const terminalContent = { finalContent: cleanContent, thinkingContent, stopReason, resolution: result.resolution, messageParts };
      if (stopReason === 'completed') {
        await deliver({ type: 'complete', ...terminalContent });
      } else if (stopReason === 'cancelled') {
        await deliver({ type: 'cancelled', ...terminalContent });
      } else {
        await deliver({ type: 'error', error: result.error || `Agent run ended: ${stopReason}`, ...terminalContent });
      }
      return { finalContent: cleanContent, thinkingContent, usage: result.usage, stopReason, resolution: result.resolution };
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      const anchor = (session.metadata.runtime_checkpoint?.stream_state_v1 as import('@slide/agent-core').StreamSnapshot | undefined)?.anchor;
      streamHolder.text = streamHolder.safeContent = anchor?.text ?? '';
      thinkingHolder.text = anchor?.reasoning ?? '';
      this.displayStreams.end(sessionKey, runId);
      // Do not emit a second terminal event if persistence or delivery failed.
      if (!terminalEmitted) {
        await deliver({ type: 'error', error: errorMessage, stopReason: 'error',
          finalContent: streamHolder.safeContent ?? streamHolder.text, thinkingContent: thinkingHolder.text || undefined });
      }
      throw err;
    } finally { this.displayStreams.end(sessionKey, runId); }
  }

  // ── invoke() — fire-and-forget task execution ──

  async invoke(
    sessionKey: string,
    message: string,
    systemPrompt?: string,
    options?: InvokeOptions,
  ): Promise<InvokeResult> {
    this.lifecycle.signal.throwIfAborted();
    const signal = options?.signal ? AbortSignal.any([options.signal, this.lifecycle.signal]) : this.lifecycle.signal;
    return withoutChatExecution(() => this.observeOperation(this.withSessionLock(sessionKey, () => {
      signal.throwIfAborted();
      return this.runInvoke(sessionKey, message, systemPrompt, { ...options, signal });
    })));
  }

  private async runInvoke(
    sessionKey: string,
    message: string,
    systemPrompt?: string,
    options?: InvokeOptions,
  ): Promise<InvokeResult> {
    options?.signal?.throwIfAborted();
    // Get or create session so invoke() runs are persisted and visible in chat history (CR-07)
    const session = this.sessionManager.getOrCreate(sessionKey);

    // Use ContextBuilder if no custom system prompt provided
    let messages: Message[];
    if (!systemPrompt && this.contextBuilder) {
      const ctxMessages = await this.contextBuilder.buildMessages([], message);
      messages = ctxMessages as Message[];
    } else {
      messages = [
        { role: 'system', content: systemPrompt ?? 'You are a helpful database operations assistant.' },
        { role: 'user', content: message },
      ];
    }

    // invoke() is intentionally detached from a browser ActorContext. It may retain
    // ephemeral agent state, but must never use a maintenance path to mutate a
    // user-owned chat session.
    const invokeRunId = options?.runtimeRunId ?? randomUUID();
    session.addMessage('user', message, { runId: invokeRunId, turnId: invokeRunId });

    const thinkingHolder: { text: string } = { text: '' };
    const toolCalls: Array<{ name: string; args: any; result?: string; status: string }> = [];

    const invokeHook: AgentHook = {
      // Background analyses have no interactive consumer. A non-streaming
      // request applies the runner's wall-clock timeout and avoids retaining a
      // long-lived streaming connection while waiting for persistence.
      wantsStreaming: () => false,
      beforeIteration: async () => {},
      onCandidateRejected: async ctx => { thinkingHolder.text = ctx.streamReset?.anchor?.reasoning ?? ''; },
      onStream: async (_ctx: any, delta: string) => { thinkingHolder.text += delta; },
      onStreamEnd: async () => {},
      beforeExecuteTools: async (ctx: any) => {
        for (const tc of ctx.toolCalls) {
          toolCalls.push({ name: tc.name, args: tc.arguments, status: 'running' });
        }
      },
      afterIteration: async (ctx: any) => {
        for (const te of ctx.toolEvents) {
          const existing = toolCalls.find(t => t.name === te.name && t.status === 'running');
          if (existing) {
            existing.status = te.status || 'ok';
            existing.result = typeof te.detail === 'string' ? te.detail.slice(0, 500) : JSON.stringify(te.detail).slice(0, 500);
          }
        }
      },
      emitReasoning: async (text: string | null) => { if (text) thinkingHolder.text += text; },
      emitReasoningEnd: async () => {},
      finalizeContent: (_ctx: any, c: string | null) => c,
    };

    const controller = new AbortController();
    const cancel = () => controller.abort(options?.signal?.reason);
    options?.signal?.addEventListener('abort', cancel, { once: true });
    if (options?.signal?.aborted) cancel();
    const policy = await this.resolvePolicy('invoke');
    const timeout = setTimeout(() => controller.abort(new Error('ANALYSIS_TIMED_OUT')), policy.runTimeoutMs);
    try {
      const selectedProvider = this.providerForPurpose ? await this.providerForPurpose(options?.purpose || 'default') : this.provider;
      const provider = options?.beforeProviderRequest
        ? guardedAnalysisProvider(selectedProvider, options.beforeProviderRequest, controller.signal, options.recordAnalysisExecution) : selectedProvider;
      const runner = this.providerForPurpose || options?.beforeProviderRequest ? new AgentRunner(guardedChatProvider(provider)) : this.runner;
      const result = await runner.run({
        initialMessages: messages,
        // A generic background invoke receives no tools. Analysis runs receive
        // one completion tool bound to the operator-created analysis record.
        tools: analysisCompletionTools(options?.analysisId, options?.completeAnalysis),
        model: provider.getDefaultModel(),
        ...runtimeSpec(policy),
        onRuntimeEvent: recordRuntimeEvent,
        maxToolResultChars: 20000,
        temperature: 0.0,
        hook: invokeHook as any,
        runtimeRunId: invokeRunId,
        checkpointCallback: async payload => {
          const cp = { ...payload, canonical_run_id: invokeRunId, canonical_turn_id: invokeRunId };
          session.appendFacts(checkpointFacts(cp, invokeRunId).filter(m => m.role === 'tool' || m.tool_calls?.length));
          session.metadata.runtime_checkpoint = cp;
          await this.sessionManager.save(session);
        },
        signal: controller.signal,
        onProviderRequest: request => this.observeSessionOperation(sessionKey, request),
        onToolExecution: request => this.observeSessionOperation(sessionKey, request),
      });

      await options?.recordAnalysisExecution?.({ kind: 'finalized' });

      // Embed thinking as <think> tags so chat UI renders collapsible thinking section
      const thinkingContent = thinkingHolder.text || '';
      const finalContent = thinkingContent
        ? `<think>${thinkingContent}</think>

${result.finalContent || ''}`
        : (result.finalContent || '');
      if (finalContent) {
        if (result.stopReason === 'completed') session.addMessage('assistant', finalContent, { id: `run_${invokeRunId}_assistant`, runId: invokeRunId, turnId: invokeRunId });
      }
      if (result.stopReason === 'completed') delete session.metadata.runtime_checkpoint;
      const isCompletedOneShotBackground = result.stopReason === 'completed'
        && !session.metadata.runtime_checkpoint
        && !(this.sessionSubscribers.get(sessionKey)?.size)
        && (options?.analysisId !== undefined || options?.purpose === 'sql_audit' || options?.purpose === 'sql_approval' || options?.purpose === 'topsql_analysis' || options?.purpose === 'alert_rca' || options?.purpose === 'fault_diagnosis' || options?.purpose === 'resource_diagnosis');
      if (isCompletedOneShotBackground && typeof this.sessionManager.deleteSession === 'function') {
        await this.sessionManager.deleteSession(sessionKey);
      } else {
        await this.sessionManager.save(session);
      }

      // Broadcast completion to WebSocket clients viewing this session
      const subs = this.sessionSubscribers.get(sessionKey);
      if (subs && subs.size > 0 && (finalContent || result.stopReason !== 'completed')) {
        const msg = JSON.stringify(result.stopReason === 'completed'
          ? { type: 'complete', sessionKey, finalContent, stopReason: result.stopReason, resolution: result.resolution }
          : { type: 'error', sessionKey, finalContent, stopReason: result.stopReason, resolution: result.resolution, error: result.error || result.resolution?.reasonCode || result.stopReason });
        for (const ws of subs) {
          try { this.socketWriter.send(ws, msg); } catch { /* client may have disconnected */ }
        }
      }

      return {
        content: finalContent,
        resolution: result.resolution,
        usage: result.usage,
        toolEvents: result.toolEvents,
        stopReason: result.stopReason,
        error: controller.signal.aborted ? String(controller.signal.reason?.message ?? 'Cancelled') : result.error,
        iterationCount: result.messages ? Math.ceil(result.messages.length / 2) : 0,
      };
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      console.error(`[DirectAdapter] invoke() failed for session ${sessionKey}:`, errorMessage);
      // Save session even on error so partial state is not lost
      try { await this.sessionManager.save(session); } catch { /* best-effort */ }
      throw err;
    } finally {
      clearTimeout(timeout);
      options?.signal?.removeEventListener('abort', cancel);
    }
  }

  // ── listTools() — return registered tool schemas ──

  listTools(): ToolSchema[] {
    return this.registry.getDefinitions();
  }

  // ── capabilities() ──

  capabilities(): AgentCapabilities {
    const model = this.provider.getDefaultModel();
    const profile = this.provider.getModelCapabilities?.(model);
    const context = resolveContextConfig({ model }, this.provider);
    return {
      streaming: true,
      toolCalling: profile?.supportsTools ?? true,
      maxContextTokens: context.contextWindowTokens,
      supportsCustomSystemPrompt: true,
      features: {
        sessions: { state: 'supported' },
        files: { state: 'unsupported', reason: 'DirectAdapter has no agent workspace file API' },
        tools: { state: 'unsupported', reason: 'DirectAdapter has no tool policy editor API' },
        skills: { state: 'unsupported', reason: 'DirectAdapter has no per-agent skill editor API' },
        cron: { state: 'unsupported', reason: 'Cron is managed outside the DirectAdapter agent UI' },
        modelSelection: { state: 'unsupported', reason: 'Model selection is configured in LLM settings' },
        fallback: { state: 'unsupported', reason: 'Fallback configuration is not exposed by DirectAdapter' },
        reload: { state: 'unsupported', reason: 'Provider reload is managed by LLM settings' },
        edit: { state: 'unsupported', reason: 'DirectAdapter has no agent edit API' },
      },
    };
  }

  /**
   * Replace the LLM provider at runtime. Called when LLM config changes
   * so chat picks up new API keys / models without a server restart.
   */
  setProvider(newProvider: import('@slide/agent-core').LLMProvider): void {
    this.provider = newProvider;
    this.runner.setProvider(guardedChatProvider(newProvider));
    console.log('[DirectAdapter] Provider reloaded');
  }

  /**
   * Dispose the adapter — close the WS server if running.
   * Used for test cleanup. Not part of IAgentEngine interface.
   */
  async dispose(): Promise<void> {
    if (this.disposing) return this.disposing;
    this.lifecycle.abort(new Error('PLATFORM_UNAVAILABLE'));
    this.disposing = (async () => {
      this.displayStreams.dispose();
      this.investigationWatches.dispose();
      for (const run of this.activeRuns.values()) run.controller.abort(this.lifecycle.signal.reason);
      const server = this.wsServer;
      const closed = server ? new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) : Promise.resolve();
      for (const ws of server?.clients ?? []) {
        if (ws.readyState === WebSocket.OPEN) ws.close(1012, 'Service restart');
        // A transport peer cannot hold the worker generation open forever.
        const timeout = setTimeout(() => ws.terminate(), 1_000);
        ws.once('close', () => clearTimeout(timeout));
      }
      while (this.operations.size) await Promise.allSettled([...this.operations]);
      while (this.sessionOperations.size) {
        const pending = [...this.sessionOperations.values()].flatMap(set => [...set]);
        if (!pending.length) break;
        await Promise.allSettled(pending);
      }
      await Promise.all([...this.sessionLocks.values()]);
      await this.businessMemory.close();
      if (this.retiredMemoryCloses.size > 0) {
        await Promise.allSettled([...this.retiredMemoryCloses]);
      }
      await closed;
      this.wsServer = null;
    })();
    return this.disposing;
  }
}
