import { randomUUID, createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import jwt from 'jsonwebtoken';
import { WebSocketServer, WebSocket } from 'ws';
import { Value } from '@sinclair/typebox/value';
import {
  resolveContextConfig, AgentRunner, ToolRegistry, InMemorySessionStore, Session,
  checkpointFacts, ContextBuilder, ContextManager, SkillsLoader, cancellationError, RuntimeError,
  autoCompact, compactionEntryHash, RapidRefill, RecoveryPolicy, referenceMessages, sliceHeadTailCodePoints,
  isDisableReasoningLevel, isValidReasoningLevelToken,
  type AgentHook, type AgentHookContext, type Message, type SummaryRecord, type ToolSchema, type SessionEntry, type SessionStore, type ModelReasoningConfig,
} from '@slide/agent-core';
import { boundedToolValue, buildToolPreview } from '@slide/agent-core/tool-stream';
import { projectionDocuments, reduceMessageProjection, type ProjectionFrame, type ProjectionOperation } from '@slide/agent-core/message-projection';
import { PARTS_STREAM_CAPABILITY, type DisplayCursor } from '@slide/agent-core/display-stream';
import { ChatSessionInvestigationReadonlyError, ChatSessionNotFoundError, chatDatabaseService, validateSessionCompaction, type SessionCompactionV1 } from '../chat-database-service.js';
import type { SessionCompactionResult } from '../chat-routes.js';
import { ChatExecution, checkChatExecution, currentChatExecution, withChatExecution, withoutChatExecution, guardedChatProvider, guardedChatTools } from '../auth/chat-execution.js';
import { assertChatCredential, assertChatPermission, ChatForbiddenError } from '../auth/chat-authorization.js';
import { carryChatCredential, chatCredential } from '../auth/chat-credential.js';
import { ActorAuthenticationError, actorContextService, type ActorContext, type ActorContextService } from '../auth/actor-context.js';
import { DisplayStreamAuthority, type DisplayStreamLimits } from './display-stream.js';
import { SLIDE_CHAT_SYSTEM_PROMPT } from './chat-system-prompt.js';
import { AdapterMessageProjection } from './message-projection.js';
import { investigationWatchFailure, type InvestigationWatchFailure, InvestigationWatchService } from '../investigations/stream.js';
import { InvestigationWatchSchema, InvestigationUnwatchSchema } from '../investigations/observation-contracts.js';
import { persistedMessageParts, sanitizePersistedCheckpoint, sanitizePersistedToolEntry, type PersistedSanitizeOptions } from './message-parts.js';
import { agentExecutionConfigService } from '../security/agent-execution-config-service.js';
import { redactSensitiveText } from '../security/log-redaction.js';
import { redactSensitiveData } from '../security/sensitive-data.js';
import { BoundedSocketWriter, type SocketWriteLimits } from './bounded-socket-writer.js';
import { orderedChatConsumer } from './chat-event-consumer.js';
import { BusinessMemoryService } from './memory-service.js';
import { resolveRuntimePolicy, runtimeSpec } from './runtime-policy.js';
import { applyDbAgentEnvOverrides, runtimeSettingsService } from '../platform/runtime-settings-service.js';
import { PlatformUnavailableError } from '../lifecycle/platform-unavailable.js';
import { canonicalStore } from './canonical-store.js';
import { ChatResponse } from './chat-response.js';
import { recordRuntimeEvent } from '../platform/runtime-events.js';
import { platformLogs } from '../platform/structured-log-evidence-adapter.js';
import type { IAgentEngine, ChatEvent, ChatEventConsumer, AgentCapabilities, ChatResult, InvokeResult, InvokeOptions } from './types.js';
import { guardedAnalysisProvider } from '../analysis/analysis-provider.js';
import { validateChatSendV2, type ChatAttachmentRefV2 } from './protocol-v2.js';
import { ChatAttachmentError, chatAttachmentStore } from '../chat-attachments.js';
import { agentRunService, type AgentRun } from './agent-run-service.js';
import { isActorFacingTool, isDeclarativelyReadOnlyTool } from '../tools/security-catalog.js';
import { ActorConcurrencyLimiter, FixedWindowRateLimiter, loadAgentRuntimeLimits } from '../security/agent-runtime-limits.js';

const HOT_EVENT_TYPES = new Set(['text_delta', 'thinking_delta', 'thinking_end', 'tool_progress', 'tool_start']);
const TERMINAL_EVENT_TYPES = new Set(['complete', 'error', 'cancelled']);
const ONE_SHOT_BG_PURPOSES = new Set(['sql_audit', 'sql_approval', 'topsql_analysis', 'alert_rca', 'fault_diagnosis', 'resource_diagnosis']);
const COMPLETION_UNCONFIRMED_MSG = '回答保存未确认，请重试或重连恢复。';

const isHotToolEvent = (type: string, phase?: unknown) =>
  HOT_EVENT_TYPES.has(type) || (type === 'tool_state' && (phase === 'queued' || phase === 'running'));

const isHotDisplayDelta = (event: { type?: string; projection?: { operations?: Array<{ type?: string; event?: { phase?: string } }> } }): boolean => {
  if (event.type !== 'stream.delta') return false;
  const ops = event.projection?.operations;
  return Array.isArray(ops) && ops.length > 0 && ops.every(op =>
    op.type === 'part.append' || op.type === 'part.start' || op.type === 'part.end'
    || op.type === 'run.status' || op.type === 'tool.progress'
    || (op.type === 'tool.state' && (op.event?.phase === 'queued' || op.event?.phase === 'running')));
};

const isInvestigationReadonlyError = (err: unknown): err is ChatSessionInvestigationReadonlyError =>
  typeof ChatSessionInvestigationReadonlyError === 'function' && err instanceof ChatSessionInvestigationReadonlyError;

const chatAuthErrorCode = (err: unknown): Record<string, string> =>
  err instanceof ChatForbiddenError ? { code: 'CHAT_FORBIDDEN' }
    : isInvestigationReadonlyError(err) ? { code: 'CHAT_SESSION_INVESTIGATION_READONLY', investigationId: err.investigationId }
      : err instanceof ChatSessionNotFoundError ? { code: 'CHAT_SESSION_NOT_FOUND' } : {};

const chatAuthErrorText = (err: unknown, fallback: string): string =>
  err instanceof ChatForbiddenError ? '权限不足'
    : isInvestigationReadonlyError(err) ? '该会话已关联调查，当前为只读记录，请前往调查详情页继续排查'
      : err instanceof ChatSessionNotFoundError ? 'Session not found' : fallback;

export function deriveSessionTitle(message: string, hasAttachments = false): string {
  const inlineRedacted = redactSensitiveText(message).replace(
    /((?:用|使用|用户|账号|账户|login|ssh|user)\s*[A-Za-z0-9._-]+)\/[^\s,，;；]+/gi,
    '$1/[REDACTED]',
  );
  const cleaned = inlineRedacted
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#>*`_\[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return hasAttachments ? '图片对话' : '新会话';
  const points = Array.from(cleaned);
  return points.length > 24 ? `${points.slice(0, 24).join('')}…` : cleaned;
}

export function normalizeThinkingLevel(level?: string, reasoning?: ModelReasoningConfig): string | undefined {
  if (reasoning?.protocol === 'none') return undefined;
  const trimmed = typeof level === 'string' ? level.trim().toLowerCase() : '';
  if (!trimmed || !isValidReasoningLevelToken(trimmed)) return undefined;
  const allowed = reasoning?.levels?.map(item => item.trim().toLowerCase()).filter(Boolean);
  if (!allowed?.length) return trimmed;
  if (allowed.includes(trimmed)) return trimmed;
  if (isDisableReasoningLevel(trimmed)) return allowed.find(isDisableReasoningLevel);
  return undefined;
}

function trimHistoryTail(messages: SessionEntry[], maxEntries = 400): SessionEntry[] {
  if (messages.length <= maxEntries) {
    let start = 0;
    while (start < messages.length && messages[start].role === 'tool') start++;
    return start > 0 ? messages.slice(start) : messages;
  }
  const minStart = messages.length - maxEntries;
  let start = messages.findIndex((m, i) => i >= minStart && m.role === 'user');
  if (start < 0) start = minStart;
  while (start < messages.length && messages[start].role === 'tool') start++;
  return messages.slice(start);
}

interface CompactionCursorHint {
  id?: string;
  toolCallId?: string;
  role: string;
  hash: string;
}

function applySessionCompaction(
  history: SessionEntry[],
  pageHasMore: boolean,
  sessMeta: Record<string, unknown> | null,
  preserveCompactionCredentials = false,
): { messages: SessionEntry[]; compaction: SessionCompactionV1 | null; uncompressedCount: number } {
  const compaction = validateSessionCompaction(sessMeta?.session_compaction_v1);
  if (!compaction || (compaction.preservedPlaintextCredentials === true && !preserveCompactionCredentials)) {
    const trimmed = trimHistoryTail(history, 400);
    return { messages: trimmed, compaction: null, uncompressedCount: history.length };
  }
  const summaryText = preserveCompactionCredentials ? compaction.summary : redactSensitiveText(compaction.summary);
  const idx = history.findIndex(m => m.id === compaction.cursorMessageId);
  if (idx >= 0 && compactionEntryHash(history[idx] as Message) === compaction.cursorMessageHash) {
    const rawTail = history.slice(idx + 1);
    const tail = trimHistoryTail(rawTail, 400);
    const ref = referenceMessages('context_summary', {
      provenance: compaction.kind === 'llm' ? 'original' : 'legacy/unknown',
      generation: compaction.generation,
      cursorMessageId: compaction.cursorMessageId,
      format: 'markdown',
      summary: summaryText,
    }, compaction.cursorMessageHash, 'mixed_summary') as SessionEntry[];
    return { messages: [...ref, ...tail], compaction, uncompressedCount: rawTail.filter(m => m.role !== 'system').length };
  }
  if (pageHasMore) {
    const firstUser = history.findIndex(m => m.role === 'user');
    const rawTail = firstUser >= 0 ? history.slice(firstUser) : [];
    const tail = trimHistoryTail(rawTail, 400);
    const ref = referenceMessages('context_summary', {
      provenance: compaction.kind === 'llm' ? 'original' : 'legacy/unknown',
      generation: compaction.generation,
      cursorMessageId: compaction.cursorMessageId,
      gapPossible: true,
      format: 'markdown',
      summary: summaryText,
    }, compaction.cursorMessageHash, 'mixed_summary') as SessionEntry[];
    return { messages: [...ref, ...tail], compaction, uncompressedCount: rawTail.filter(m => m.role !== 'system').length };
  }
  // Cursor is absent inside a complete page (e.g. removed by explicit /cap retention): ignore stale summary cleanly.
  const trimmed = trimHistoryTail(history, 400);
  return { messages: trimmed, compaction: null, uncompressedCount: history.length };
}

function resolveCompactionCursor(
  sessionMessages: readonly SessionEntry[],
  hint: CompactionCursorHint | undefined,
  originalSourceIds?: readonly string[],
): { cursorMessageId: string; cursorMessageHash: string } | null {
  if (hint?.id) {
    const byId = sessionMessages.find(m => m.id === hint.id);
    if (byId?.id) return { cursorMessageId: byId.id, cursorMessageHash: compactionEntryHash(byId as Message) };
  }
  if (hint?.toolCallId) {
    const byTool = [...sessionMessages].reverse().find(m => m.role === 'tool' && m.tool_call_id === hint.toolCallId);
    if (byTool?.id) return { cursorMessageId: byTool.id, cursorMessageHash: compactionEntryHash(byTool as Message) };
  }
  if (originalSourceIds?.length) {
    for (let i = originalSourceIds.length - 1; i >= 0; i--) {
      const entry = sessionMessages.find(m => m.id === originalSourceIds[i]);
      if (entry?.id) return { cursorMessageId: entry.id, cursorMessageHash: compactionEntryHash(entry as Message) };
    }
  }
  return null;
}

function chatSessionId(raw: string): string {
  const key = raw.trim();
  return key.startsWith('agent:') ? key.split(':').slice(2).join(':') || key : key;
}

function isPendingReadOnlyBatch(checkpoint: Record<string, unknown>, pending: unknown): boolean {
  const assistant = (checkpoint.assistantMessage ?? checkpoint.assistant_message) as Message | undefined;
  const completed = checkpoint.completedToolResults ?? checkpoint.completed_tool_results;
  const calls = assistant?.tool_calls;
  if (Array.isArray(completed) && completed.length) return false;
  if (!Array.isArray(pending) || !pending.length || !Array.isArray(calls) || calls.length !== pending.length) return false;
  if (new Set(calls.map(c => c?.id)).size !== calls.length) return false;
  return pending.every((call, i) => {
    const prev = calls[i], tool = prev?.function;
    return typeof prev?.id === 'string' && prev.id.length > 0 && prev.type === 'function'
      && call?.id === prev.id && call.type === 'function'
      && typeof tool?.name === 'string' && typeof tool.arguments === 'string'
      && call.function?.name === tool.name && call.function.arguments === tool.arguments
      && isActorFacingTool(tool.name) && isDeclarativelyReadOnlyTool(tool.name);
  });
}

function mapHookEventToChatEvent(
  hook: Partial<AgentHook>,
  onEvent: ChatEventConsumer,
  thinkingHolder?: { text: string },
  streamHolder?: { text: string; safeContent?: string; resetSnapshot?: import('@slide/agent-core').StreamReset },
  partPrefix = 'live',
  projection?: AdapterMessageProjection,
): AgentHook {
  let reasoningActive = false, segment = 0, segmentText = streamHolder?.text ?? '', toolBoundary = false;
  let sourceMessageId: string | undefined;
  return {
    wantsStreaming: () => true,
    beforeIteration: async () => {},
    onStream: async (ctx: AgentHookContext, delta: string, signal?: AbortSignal) => {
      if (ctx.messageId !== sourceMessageId) { sourceMessageId = ctx.messageId; segment++; segmentText = ''; toolBoundary = false; }
      if (reasoningActive) { reasoningActive = false; await onEvent({ type: 'thinking_end' }, signal); }
      if (toolBoundary) { segment++; segmentText = ''; toolBoundary = false; }
      segmentText += delta;
      if (streamHolder) streamHolder.text += delta;
      signal?.throwIfAborted();
      await onEvent({ type: 'text_delta', delta: streamHolder ? streamHolder.text : delta, partId: `${sourceMessageId ?? partPrefix}:text:${segment}`, partText: segmentText }, signal);
    },
    onCandidateRejected: async (ctx, safeContent) => {
      reasoningActive = false; segment++; segmentText = ''; toolBoundary = false;
      if (thinkingHolder) thinkingHolder.text = ctx.streamReset?.anchor?.reasoning ?? '';
      if (streamHolder) { streamHolder.text = safeContent; streamHolder.safeContent = safeContent; streamHolder.resetSnapshot = ctx.streamReset; }
      if (ctx.streamReset?.reasonCode.startsWith('STREAM_CONSUMER_')) return;
      await onEvent({
        type: 'text_delta', delta: safeContent, partId: `${sourceMessageId ?? partPrefix}:text:${segment}`, partText: safeContent,
        reset: true, thinkingContent: thinkingHolder?.text ?? '', anchorId: ctx.streamReset?.anchor?.checkpointId,
        sourceRequestId: ctx.sourceRequestId, discardedBytes: ctx.streamReset?.discardedBytes,
      });
    },
    onStreamEnd: async (ctx, resuming) => {
      if (!projection) return;
      const operations: ProjectionOperation[] = [];
      if (!ctx.streamedContent && ctx.response?.content) {
        operations.push({ type: 'part.start', messageId: projection.currentMessageId, part: { id: `${projection.currentMessageId}/batch-text`, source: 'fact', status: 'partial', type: 'text', text: ctx.response.content } });
        operations.push({ type: 'part.end', partId: `${projection.currentMessageId}/batch-text` });
      }
      operations.push(...projection.end());
      if (resuming && ctx.toolCalls.length) {
        for (const call of ctx.toolCalls) {
          operations.push({
            type: 'tool.state', messageId: projection.currentMessageId, partId: `${projection.currentMessageId}/tool/${call.id}`,
            event: { toolCallId: call.id, name: call.name, phase: 'planned', occurredAt: Date.now(), args: boundedToolValue(redactSensitiveData(call.arguments), redactSensitiveText) as Record<string, unknown> },
          });
        }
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
      if (!text) return;
      reasoningActive = true;
      if (thinkingHolder) thinkingHolder.text += text;
      await onEvent({ type: 'thinking_delta', delta: text }, signal);
    },
    emitReasoningEnd: async () => {
      if (!reasoningActive) return;
      reasoningActive = false;
      await onEvent({ type: 'thinking_end' });
    },
    afterIteration: async () => {},
    finalizeContent: (_ctx: AgentHookContext, content: string | null) => content,
    ...hook,
  };
}

export interface DirectAdapterOptions {
  investigationExecutor?: import('../investigations/executor.js').InvestigationExecutor;
  concurrentTools?: boolean;
  tools: ToolRegistry;
  toolsForActor?: (actor: ActorContext) => ToolRegistry | Promise<ToolRegistry>;
  authorizeToolCatalog?: (actor: ActorContext, names: readonly string[]) => Promise<void>;
  recordToolDiscovery?: (actor: ActorContext, names: readonly string[]) => Promise<void>;
  llmProvider: import('@slide/agent-core').LLMProvider;
  providerForPurpose?: (purpose?: string) => Promise<import('@slide/agent-core').LLMProvider>;
  providerForModel?: (modelRef: string) => Promise<import('@slide/agent-core').LLMProvider>;
  workspace?: string;
  sessionManager?: SessionStore;
  contextBuilder?: ContextBuilder;
  systemPrompt?: string;
  skillsLoader?: SkillsLoader;
  actorContextService?: Pick<ActorContextService, 'authenticateAccessToken' | 'revalidateActor'>;
  heartbeatIntervalMs?: number;
  investigationWatchService?: InvestigationWatchService;
  streamingLimits?: import('@slide/agent-core').StreamingLimits;
  displayStreamLimits?: Partial<DisplayStreamLimits>;
  socketWriteLimits?: SocketWriteLimits;
  memoryWorkspaceId?: string;
  memoryPipeline?: import('@slide/agent-core').MemoryPipeline;
  memoryRetrievalLimits?: Partial<import('@slide/agent-core').MemoryRetrievalLimits>;
  executionConfigService?: { get(): Promise<{ allowPlaintextCredentials?: boolean }> };
}

export class DirectAdapter implements IAgentEngine {
  private readonly workspace: string;
  private readonly concurrentTools: boolean;
  private investigationExecutor?: import('../investigations/executor.js').InvestigationExecutor;
  private runner: AgentRunner;
  private readonly socketWriter: BoundedSocketWriter;
  private readonly streamingLimits?: import('@slide/agent-core').StreamingLimits;
  private businessMemory: BusinessMemoryService;
  private readonly hasCustomMemoryPipeline: boolean;
  private readonly explicitMemoryWorkspaceId?: string;
  private readonly explicitMemoryLimits?: Partial<import('@slide/agent-core').MemoryRetrievalLimits>;
  private readonly hasCustomContextBuilder: boolean;
  private readonly systemPrompt: string;
  private readonly memoryProvider: () => Promise<import('@slide/agent-core').LLMProvider>;
  private memoryOverrideActive = false;
  private memorySettingsKey = '';
  private memoryPipelineWorkspace = '';
  private readonly retiredMemoryCloses = new Set<Promise<void>>();
  private providerForPurpose?: DirectAdapterOptions['providerForPurpose'];
  private providerForModel?: DirectAdapterOptions['providerForModel'];
  private registry: ToolRegistry;
  private toolsForActor?: (actor: ActorContext) => ToolRegistry | Promise<ToolRegistry>;
  private readonly authorizeToolCatalog?: DirectAdapterOptions['authorizeToolCatalog'];
  private readonly recordToolDiscovery?: DirectAdapterOptions['recordToolDiscovery'];
  private provider: import('@slide/agent-core').LLMProvider;
  private sessionManager: SessionStore;
  private contextBuilder: ContextBuilder;
  private skillsLoader: SkillsLoader;
  private actorContexts: Pick<ActorContextService, 'authenticateAccessToken' | 'revalidateActor'>;
  private readonly executionConfigService: { get(): Promise<{ allowPlaintextCredentials?: boolean }> };
  private heartbeatIntervalMs: number;
  private readonly policies = { chat: resolveRuntimePolicy('chat'), invoke: resolveRuntimePolicy('invoke') };
  private readonly runtimeLimits = loadAgentRuntimeLimits();
  private readonly runLimiter = new ActorConcurrencyLimiter(this.runtimeLimits.maxConcurrentRunsPerActor);
  private wsServer: WebSocketServer | null = null;
  private readonly displayStreams: DisplayStreamAuthority<WebSocket>;
  private readonly investigationWatches: InvestigationWatchService;
  private activeRuns = new Map<string, { actorId: number; sessionId: string; controller: AbortController; acceptingSteers: boolean; injections: Array<{ id: string; message: string }> }>();
  private lifecycle = new AbortController();
  private operations = new Set<Promise<unknown>>();
  private disposing?: Promise<void>;
  private sessionOperations = new Map<string, Set<Promise<void>>>();
  private sessionLocks = new Map<string, Promise<void>>();
  private sessionSubscribers = new Map<string, Set<WebSocket>>();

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
    this.providerForModel = opts.providerForModel;
    this.authorizeToolCatalog = opts.authorizeToolCatalog;
    this.recordToolDiscovery = opts.recordToolDiscovery;
    this.registry = opts.tools;
    this.toolsForActor = opts.toolsForActor;
    this.provider = opts.llmProvider;
    this.concurrentTools = opts.concurrentTools === true;
    this.actorContexts = opts.actorContextService || actorContextService;
    this.executionConfigService = opts.executionConfigService || agentExecutionConfigService;
    this.heartbeatIntervalMs = opts.heartbeatIntervalMs || 30_000;
    const workspace = opts.workspace || process.cwd();
    this.workspace = workspace;
    this.hasCustomMemoryPipeline = Boolean(opts.memoryPipeline);
    this.explicitMemoryWorkspaceId = opts.memoryWorkspaceId;
    this.explicitMemoryLimits = opts.memoryRetrievalLimits;
    this.hasCustomContextBuilder = Boolean(opts.contextBuilder);
    this.systemPrompt = opts.systemPrompt?.trim() || SLIDE_CHAT_SYSTEM_PROMPT;
    this.memoryProvider = async () => guardedChatProvider(this.providerForPurpose ? await this.providerForPurpose('memory') : this.provider);
    const initialWorkspace = opts.memoryWorkspaceId ?? process.env.SLIDE_MEMORY_WORKSPACE_ID;
    this.memoryPipelineWorkspace = initialWorkspace ?? '';
    this.businessMemory = new BusinessMemoryService(workspace, initialWorkspace, this.memoryProvider, opts.memoryPipeline, opts.memoryRetrievalLimits);
    this.skillsLoader = opts.skillsLoader || new SkillsLoader(workspace);
    this.sessionManager = opts.sessionManager || new InMemorySessionStore();
    this.contextBuilder = opts.contextBuilder || new ContextBuilder(workspace, { systemPrompt: this.systemPrompt, skillsLoader: this.skillsLoader, memoryRetrievalLimits: this.businessMemory.retriever.limits });
  }

  configureInvestigationExecutor(executor: import('../investigations/executor.js').InvestigationExecutor): void {
    if (this.investigationExecutor && this.investigationExecutor !== executor) throw new Error('INVESTIGATION_EXECUTOR_ALREADY_CONFIGURED');
    this.investigationExecutor = executor;
  }

  async executeInvestigation(command: import('../investigations/executor.js').InvestigationExecuteCommand): Promise<AgentRun> {
    this.lifecycle.signal.throwIfAborted();
    if (!this.investigationExecutor || !this.toolsForActor) throw new Error('INVESTIGATION_EXECUTOR_UNAVAILABLE');
    const context = { ...command.context, signal: AbortSignal.any([command.context.signal, this.lifecycle.signal]) };
    return withoutChatExecution(() => this.observeOperation(this.investigationExecutor!.execute({ ...command, context }, {
      providerForPurpose: purpose => this.providerForPurpose ? this.providerForPurpose(purpose) : Promise.resolve(this.provider),
      toolsForActor: actor => this.toolsForActor!(actor),
    })));
  }

  private observeOperation<T>(operation: Promise<T>): Promise<T> {
    this.operations.add(operation);
    void operation.then(() => this.operations.delete(operation), () => this.operations.delete(operation));
    return operation;
  }

  private sendSocketEvent(ws: WebSocket, payload: Record<string, unknown>): boolean {
    if (payload.type === 'run.snapshot') {
      const { chatAuthority: _internal, ...run } = payload.run as AgentRun;
      const pending = Boolean((run.result as { completionPending?: boolean } | undefined)?.completionPending);
      payload = { ...payload, run: { id: run.id, sessionId: run.sessionId, messageId: run.messageId, idempotencyKey: run.idempotencyKey, state: run.state, ...(pending ? { result: { completionPending: true } } : {}) } };
    }
    return this.socketWriter.send(ws, JSON.stringify(payload), payload);
  }

  private async resolvePolicy(entry: 'chat' | 'invoke', contextWindowTokens?: number) {
    const applied = applyDbAgentEnvOverrides(process.env, await runtimeSettingsService.resolveSafe());
    if (applied.env === process.env && !applied.overrides && contextWindowTokens === undefined) return this.policies[entry];
    try { return resolveRuntimePolicy(entry, { env: applied.env, overrides: applied.overrides, contextWindowTokens }); }
    catch { return this.policies[entry]; }
  }

  private async getBusinessMemory(): Promise<BusinessMemoryService> {
    if (this.hasCustomMemoryPipeline) return this.businessMemory;
    const snapshot = await runtimeSettingsService.resolveSafe();
    const hasDbOverride = snapshot.sources.memoryPipelineEnabled === 'db' || snapshot.sources.memoryWorkspaceId === 'db'
      || snapshot.sources.memoryRetrievalMaxCount === 'db' || snapshot.sources.memoryRetrievalMaxTokens === 'db';
    if (!hasDbOverride && !this.memoryOverrideActive) return this.businessMemory;
    const enabled = snapshot.effective.memoryPipelineEnabled;
    const workspaceId = snapshot.sources.memoryWorkspaceId === 'db' ? (snapshot.effective.memoryWorkspaceId || undefined) : (this.explicitMemoryWorkspaceId ?? process.env.SLIDE_MEMORY_WORKSPACE_ID);
    const maxCount = snapshot.sources.memoryRetrievalMaxCount === 'db' ? snapshot.effective.memoryRetrievalMaxCount : this.explicitMemoryLimits?.maxCount;
    const maxTokens = snapshot.sources.memoryRetrievalMaxTokens === 'db' ? snapshot.effective.memoryRetrievalMaxTokens : this.explicitMemoryLimits?.maxTokens;
    const key = JSON.stringify([hasDbOverride, enabled, workspaceId ?? '', maxCount ?? null, maxTokens ?? null]);
    if (key === this.memorySettingsKey) return this.businessMemory;
    try {
      const limits = { ...(this.explicitMemoryLimits ?? {}), ...(maxCount !== undefined ? { maxCount } : {}), ...(maxTokens !== undefined ? { maxTokens } : {}) };
      const nextEnabled = hasDbOverride ? enabled : process.env.SLIDE_MEMORY_PIPELINE_ENABLED === 'true';
      const previous = this.businessMemory;
      const reusePipeline = nextEnabled === previous.pipeline.enabled && (workspaceId ?? '') === this.memoryPipelineWorkspace;
      const next = new BusinessMemoryService(this.workspace, workspaceId, this.memoryProvider, reusePipeline ? previous.pipeline : undefined, limits, hasDbOverride ? enabled : undefined);
      this.businessMemory = next; this.memoryOverrideActive = hasDbOverride; this.memorySettingsKey = key; this.memoryPipelineWorkspace = workspaceId ?? '';
      if (!this.hasCustomContextBuilder) this.contextBuilder = new ContextBuilder(this.workspace, { systemPrompt: this.systemPrompt, skillsLoader: this.skillsLoader, memoryRetrievalLimits: next.retriever.limits });
      if (!reusePipeline) {
        const closing = previous.close().catch(() => undefined).finally(() => this.retiredMemoryCloses.delete(closing));
        this.retiredMemoryCloses.add(closing);
      }
    } catch {
      this.memorySettingsKey = key;
      console.warn('[DirectAdapter] Failed to apply runtime memory settings override; retaining existing instance');
    }
    return this.businessMemory;
  }

  async extractCompletedMemory(actor: ActorContext, sessionId: string, runId: string, signal?: AbortSignal): Promise<void> {
    try {
      assertChatCredential(actor);
      await chatDatabaseService.authorizeSession(actor, sessionId, 'append');
      const scope = new ChatExecution(actor, sessionId, runId, () => chatDatabaseService.authorizeSession(actor, sessionId, 'append'), signal);
      const memory = await this.getBusinessMemory();
      try { await withChatExecution(scope, () => memory.completed(actor, sessionId, runId, scope.controller.signal)); }
      finally { scope.release(); }
    } catch { platformLogs.record({ component: 'agent', eventType: 'memory.extraction_failed', status: 'failed', correlationId: runId }); }
  }

  isWebSocketListening(): boolean { return !this.lifecycle.signal.aborted && this.wsServer?.address() != null; }

  async start(): Promise<void> {
    this.lifecycle.signal.throwIfAborted();
    if (this.wsServer) return;
    const port = parseInt(process.env.AGENT_WS_PORT || '28888', 10);
    this.wsServer = new WebSocketServer({ host: process.env.AGENT_WS_HOST || '0.0.0.0', port, maxPayload: this.runtimeLimits.wsMaxPayloadBytes });

    const httpServer = (this.wsServer as any)._server;
    if (httpServer) {
      const origListeners = httpServer.listeners('request').slice();
      httpServer.removeAllListeners('request');
      httpServer.on('request', (req: IncomingMessage, res: ServerResponse) => {
        if (req.url === '/__slide/control-ui-config.json') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ basePath: '/', assistantName: 'Slide', assistantAvatar: '', assistantAgentId: 'slide-db-ops', serverVersion: '1.0.0' }));
          return;
        }
        for (const fn of origListeners) fn.call(httpServer, req, res);
      });
    }

    this.wsServer.on('connection', (ws: WebSocket, req: IncomingMessage) => this.handleWsConnection(ws, req));
    this.wsServer.on('error', err => {
      platformLogs.record({ component: 'ws', eventType: 'server.error', status: 'failed', errorCode: 'WS_SERVER_ERROR' });
      console.error('[DirectAdapter] WS server error:', err.message);
    });
    console.log(`[DirectAdapter] WS transport listening on port ${port}`);
  }

  private handleWsConnection(ws: WebSocket, req: IncomingMessage): void {
    const connectionId = randomUUID(), connectedAt = new Date().toISOString();
    platformLogs.record({ component: 'ws', eventType: 'connection.opened', status: 'ok', correlationId: connectionId, releaseId: process.env.SLIDE_RELEASE_ID });
    const pendingMessages = new Map<string, string>();
    const subscriptionRequests = new Map<string, string>();
    console.log('[DirectAdapter] WS client connected', JSON.stringify({
      connectionId, connectedAt, remoteAddress: req.socket.remoteAddress, remotePort: req.socket.remotePort,
      localAddress: req.socket.localAddress, localPort: req.socket.localPort,
    }));
    (ws as any)._isAlive = true;
    type AuthState = 'unauthenticated' | 'authenticating' | 'authenticated' | 'closed';
    let authState: AuthState = 'unauthenticated', authGeneration = 0;
    let credentialTimer: ReturnType<typeof setTimeout> | undefined;
    let connectionActor: ActorContext | undefined, connectionCeiling: ActorContext | undefined;
    let investigationIntent = 0, authenticatedUserId: number | null = null, revalidationInFlight = false;
    let authInFlight: Promise<void> | null = null;
    const investigationIntents = new Map<string, number>();
    const sessionAuthLeases = new Map<string, number>();
    const wsAuthLeaseMs = Math.max(1_000, Math.min(this.heartbeatIntervalMs, 5_000));
    const frameLimiter = new FixedWindowRateLimiter(this.runtimeLimits.wsFramesPerWindow, this.runtimeLimits.wsRateWindowMs);
    (ws as any)._authState = authState;
    (ws as any)._actorContext = undefined;

    const grantSessionLease = (key: string) => {
      if (!key) return;
      sessionAuthLeases.set(key, Date.now() + wsAuthLeaseMs);
      while (sessionAuthLeases.size > 64) sessionAuthLeases.delete(sessionAuthLeases.keys().next().value!);
    };
    const revokeSessionLease = (key?: string) => { if (key === undefined) sessionAuthLeases.clear(); else sessionAuthLeases.delete(key); };
    const dropSubscriptions = (key?: string) => {
      revokeSessionLease(key);
      if (key === undefined) {
        this.displayStreams.unwatch(ws);
        for (const subs of this.sessionSubscribers.values()) subs.delete(ws);
      } else {
        this.displayStreams.unwatch(ws, key);
        this.sessionSubscribers.get(key)?.delete(ws);
      }
    };
    const revokeSubscriptionOnAuthError = (error: unknown, key?: string) => {
      if (error instanceof ChatForbiddenError) dropSubscriptions();
      else if (error instanceof ChatSessionNotFoundError && key) dropSubscriptions(key);
    };
    const clearAuthentication = () => {
      clearTimeout(credentialTimer);
      revokeSessionLease();
      this.investigationWatches.unwatch(investigationPeer);
      authGeneration += 1; authState = 'closed'; connectionActor = undefined; revalidationInFlight = false;
      (ws as any)._authState = authState; (ws as any)._actorContext = undefined; (ws as any)._revalidationInFlight = false;
    };
    const closeAfterAuthFailure = (code: number, reason: string) => {
      const cred = connectionActor && chatCredential(connectionActor);
      const closeReason = code === 4001 && reason === 'Unauthorized' && cred && cred.expiresAt <= Date.now() ? 'Access credential expired' : reason;
      clearAuthentication();
      if (ws.readyState === WebSocket.OPEN) ws.close(code, closeReason);
    };
    const closeIfTransportAuthError = (err: unknown): boolean => {
      if (err instanceof PlatformUnavailableError) { closeAfterAuthFailure(1013, 'Service unavailable'); return true; }
      if (err instanceof ActorAuthenticationError) { closeAfterAuthFailure(4001, 'Unauthorized'); return true; }
      return false;
    };
    const authTimer = setTimeout(() => {
      if (authState === 'unauthenticated' || authState === 'authenticating') closeAfterAuthFailure(4001, 'Authentication timeout');
    }, this.runtimeLimits.authTimeoutMs);

    const investigationPeer = {
      send: (event: Record<string, unknown>) => authState === 'authenticated' && ws.readyState === WebSocket.OPEN && this.sendSocketEvent(ws, event),
      close: (reason: InvestigationWatchFailure) => {
        this.investigationWatches.unwatch(investigationPeer);
        if (reason === 'authority_revoked') investigationPeer.send({ type: 'investigation.error', code: 'INVESTIGATION_NOT_FOUND' });
        else { console.error('[DirectAdapter] Investigation observation unavailable'); ws.close(1011, 'Investigation observation unavailable'); }
      },
    };

    const watchPartsStream = (sessionKey: string, subId: string, cursor?: DisplayCursor, replay = true) =>
      this.displayStreams.watch(ws, sessionKey, subId,
        event => this.socketWriter.send(ws, JSON.stringify({ ...event, sessionKey }), { type: event.type, sessionKey, hotDelta: isHotDisplayDelta(event) }), cursor, replay);

    const addSubscriber = (sessionKey: string) => {
      let subs = this.sessionSubscribers.get(sessionKey);
      if (!subs) { subs = new Set(); this.sessionSubscribers.set(sessionKey, subs); }
      subs.add(ws);
    };
    const subscribeToSession = (sessionKey: string, subscriptionId?: string, replay = true) => {
      addSubscriber(sessionKey);
      watchPartsStream(sessionKey, subscriptionRequests.get(sessionKey) ?? subscriptionId ?? randomUUID(), undefined, replay);
    };
    const sendToSession = (sessionKey: string, payload: Record<string, unknown>, alreadyPublished = false) => {
      const projection = payload.projection as ProjectionFrame | undefined;
      if (projection) {
        if (!alreadyPublished) this.displayStreams.publish(sessionKey, projection);
        return;
      }
      const out = { ...payload, sessionKey };
      for (const subscriber of this.sessionSubscribers.get(sessionKey) ?? []) {
        if (subscriber.readyState !== WebSocket.OPEN) continue;
        try { this.sendSocketEvent(subscriber, out); } catch { /* close logging captures transport failure */ }
      }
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
            closeAfterAuthFailure(error instanceof ActorAuthenticationError ? 4001 : 1013, error instanceof ActorAuthenticationError ? 'Unauthorized' : 'Service unavailable');
            return false;
          }
        })();
      }
      if (type === 'pong') {
        if (!connectionActor || authState !== 'authenticated') return false;
        try { assertChatCredential(connectionActor); return ws.readyState === WebSocket.OPEN; }
        catch { dropSubscriptions(); closeAfterAuthFailure(4001, 'Access credential expired'); return false; }
      }
      if (type === 'auth_ok' || type === 'protocol.error' || type.startsWith('investigation.')
        || (type === 'error' && !payload.finalContent && !payload.messageParts && !payload.projection)) return true;
      if (!connectionActor || authState !== 'authenticated') return false;
      try { assertChatCredential(connectionActor); }
      catch { dropSubscriptions(); closeAfterAuthFailure(4001, 'Unauthorized'); return false; }
      const key = typeof payload.sessionKey === 'string' ? payload.sessionKey : (payload.run as { sessionId?: string } | undefined)?.sessionId;
      const isHotFrame = type === 'stream.delta' && payload.hotDelta === true;
      if (isHotFrame && key && (sessionAuthLeases.get(key) ?? 0) > Date.now()) return ws.readyState === WebSocket.OPEN && authState === 'authenticated';
      const guardGen = authGeneration;
      return (async () => {
        try {
          assertChatCredential(connectionActor!);
          if (key) await chatDatabaseService.authorizeSession(connectionActor!, key, 'read');
          if (!connectionActor || authState !== 'authenticated' || authGeneration !== guardGen) return false;
          assertChatPermission(await this.actorContexts.revalidateActor(connectionActor));
          assertChatCredential(connectionActor);
          if (key && authGeneration === guardGen && ws.readyState === WebSocket.OPEN && this.sessionSubscribers.get(key)?.has(ws)) grantSessionLease(key);
          return ws.readyState === WebSocket.OPEN && authState === 'authenticated' && authGeneration === guardGen;
        } catch (error) {
          dropSubscriptions(error instanceof ChatSessionNotFoundError && key ? key : undefined);
          if (error instanceof ActorAuthenticationError) closeAfterAuthFailure(4001, 'Unauthorized');
          else if (error instanceof ChatForbiddenError || error instanceof ChatSessionNotFoundError) {
            this.sendSocketEvent(ws, { type: 'error', ...chatAuthErrorCode(error), error: chatAuthErrorText(error, 'Watch request failed'), sessionKey: key });
          } else closeAfterAuthFailure(1013, 'Service unavailable');
          return false;
        }
      })();
    });

    const heartbeatTimer = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if ((ws as any)._isAlive === false) {
        console.warn('[DirectAdapter] WS heartbeat timeout, terminating connection');
        clearAuthentication(); ws.terminate(); return;
      }
      if (authState === 'authenticated' && connectionActor && !revalidationInFlight) {
        const revalGen = authGeneration, actorAtStart = connectionActor;
        revalidationInFlight = true; (ws as any)._revalidationInFlight = true;
        void (async () => {
          assertChatCredential(actorAtStart);
          const nextActor = await this.actorContexts.revalidateActor(actorAtStart, randomUUID());
          if (ws.readyState !== WebSocket.OPEN || authState !== 'authenticated' || authGeneration !== revalGen) return;
          connectionActor = carryChatCredential(actorAtStart, nextActor); (ws as any)._actorContext = nextActor;
          const watchedKeys = [...this.sessionSubscribers.entries()].filter(([, subs]) => subs.has(ws)).map(([k]) => k);
          if (watchedKeys.length) {
            assertChatPermission(nextActor);
            for (const key of watchedKeys) {
              if (ws.readyState !== WebSocket.OPEN || authGeneration !== revalGen) return;
              try { await chatDatabaseService.authorizeSession(connectionActor, key, 'read'); grantSessionLease(key); }
              catch (error) {
                if (!(error instanceof ChatSessionNotFoundError)) throw error;
                dropSubscriptions(key);
                this.sendSocketEvent(ws, { type: 'error', code: 'CHAT_SESSION_NOT_FOUND', error: 'Session not found', sessionKey: key });
              }
            }
          }
        })().catch(error => {
          if (authState !== 'authenticated' || authGeneration !== revalGen) return;
          revokeSessionLease();
          if (error instanceof ChatForbiddenError) { dropSubscriptions(); this.sendSocketEvent(ws, { type: 'error', code: 'CHAT_FORBIDDEN', error: '权限不足' }); }
          else closeAfterAuthFailure(error instanceof ActorAuthenticationError ? 4001 : 1013, error instanceof ActorAuthenticationError ? 'Unauthorized' : 'Service unavailable');
        }).finally(() => {
          if (authGeneration === revalGen) { revalidationInFlight = false; (ws as any)._revalidationInFlight = false; }
        });
      }
      (ws as any)._isAlive = false; ws.ping();
    }, this.heartbeatIntervalMs);

    ws.on('pong', () => { (ws as any)._isAlive = true; });
    ws.on('close', (code, reasonBuffer) => {
      platformLogs.record({ component: 'ws', eventType: 'connection.closed', status: code === 1000 || code === 1001 ? 'ok' : 'unknown', correlationId: connectionId, errorCode: `WS_${code}`, releaseId: process.env.SLIDE_RELEASE_ID });
      console.warn('[DirectAdapter] WebSocket closed', JSON.stringify({
        timestamp: new Date().toISOString(), connectionId, connectedAt, code, reasonBytes: reasonBuffer.length,
        wasClean: code !== 1006, userId: authenticatedUserId,
        pendingMessages: [...pendingMessages].map(([messageId, idempotencyKey]) => ({ messageId, idempotencyKey })),
      }));
      clearTimeout(authTimer); clearTimeout(credentialTimer); clearInterval(heartbeatTimer);
      clearAuthentication(); this.displayStreams.unwatch(ws);
      for (const [key, subs] of this.sessionSubscribers) { subs.delete(ws); if (!subs.size) this.sessionSubscribers.delete(key); }
    });

    const handleMessage = async (raw: Buffer) => {
      if (authState === 'closed' || ws.readyState !== WebSocket.OPEN) return;
      if (!frameLimiter.allow()) { ws.close(4008, 'Rate limit exceeded'); return; }
      let msg: { type?: string; sessionKey?: string; message?: string; [key: string]: unknown };
      try { msg = JSON.parse(raw.toString()); }
      catch { this.sendSocketEvent(ws, { type: 'error', error: 'Invalid JSON' }); return; }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.type !== 'string') {
        this.sendSocketEvent(ws, { type: 'error', error: 'Invalid message envelope' }); return;
      }

      if (msg.type === 'auth') {
        if (authState !== 'unauthenticated') { closeAfterAuthFailure(4001, 'Authentication already attempted'); return; }
        const authToken = msg.token as string;
        const clientCapabilities = Array.isArray(msg.capabilities) ? msg.capabilities.filter((c): c is string => typeof c === 'string') : [];
        const negotiatedCapabilities = [
          PARTS_STREAM_CAPABILITY,
          ...(clientCapabilities.includes('heartbeat-v1') ? ['heartbeat-v1'] : []),
        ];
        const jwtSecret = process.env.JWT_SECRET_KEY;
        if (!jwtSecret) { console.error('[DirectAdapter] JWT_SECRET_KEY not set, rejecting all auth'); closeAfterAuthFailure(4001, 'Server misconfigured: JWT_SECRET_KEY not set'); return; }
        authState = 'authenticating'; authGeneration += 1; const authGen = authGeneration; (ws as any)._authState = authState;
        let finishAuth!: () => void;
        authInFlight = new Promise<void>(resolve => { finishAuth = resolve; });
        try {
          const actor = await this.actorContexts.authenticateAccessToken(authToken, jwtSecret, randomUUID());
          if (ws.readyState === WebSocket.OPEN && authState === 'authenticating' && authGeneration === authGen) {
            const cred = chatCredential(actor);
            if (!cred) throw new ActorAuthenticationError();
            credentialTimer = setTimeout(() => closeAfterAuthFailure(4001, 'Access credential expired'), Math.max(0, cred.expiresAt - Date.now()));
            connectionActor = actor; connectionCeiling = actor; authenticatedUserId = actor.userId; authState = 'authenticated';
            (ws as any)._actorContext = actor; (ws as any)._authState = authState; clearTimeout(authTimer);
            this.sendSocketEvent(ws, { type: 'auth_ok', capabilities: negotiatedCapabilities });
            console.log('[DirectAdapter] WS authenticated', JSON.stringify({ connectionId, userId: authenticatedUserId }));
          }
        } catch (error) {
          if (authGeneration === authGen) {
            if (error instanceof PlatformUnavailableError) closeAfterAuthFailure(1013, 'Service unavailable');
            else if (error instanceof ActorAuthenticationError && error.cause instanceof jwt.TokenExpiredError) closeAfterAuthFailure(4001, 'Access credential expired');
            else closeAfterAuthFailure(4001, 'Unauthorized');
          }
        } finally { authInFlight = null; finishAuth(); }
        return;
      }

      if (authState === 'authenticating' && authInFlight) {
        await authInFlight;
        if ((authState as AuthState) === 'closed' || ws.readyState !== WebSocket.OPEN) return;
      }
      if (authState !== 'authenticated' || !connectionActor) { closeAfterAuthFailure(4002, 'Authenticate first'); return; }

      // Application-layer heartbeat keeps connections alive through proxies that ignore WS control pings
      // and lets the browser detect half-open TCP links before sending a message.
      if (msg.type === 'ping') {
        try { assertChatCredential(connectionActor); }
        catch { closeAfterAuthFailure(4001, 'Access credential expired'); return; }
        (ws as any)._isAlive = true;
        this.sendSocketEvent(ws, { type: 'pong', ...(typeof msg.ts === 'number' && Number.isFinite(msg.ts) ? { ts: msg.ts } : {}) });
        return;
      }

      if ((msg.type === 'chat.watch' || msg.type === 'chat.send') && typeof msg.sessionKey === 'string'
        && typeof msg.subscriptionId === 'string' && msg.subscriptionId.length > 0 && msg.subscriptionId.length <= 512) {
        subscriptionRequests.set(chatSessionId(msg.sessionKey), msg.subscriptionId);
        while (subscriptionRequests.size > this.displayStreams.limits.maxSubscriptionsPerPeer) subscriptionRequests.delete(subscriptionRequests.keys().next().value!);
      }

      const cmdGen = authGeneration, watchId = typeof msg.id === 'string' ? msg.id : '';
      let currentInvIntent: number | undefined;
      if (msg.type === 'investigation.watch' || msg.type === 'investigation.unwatch') {
        if (!Value.Check(msg.type === 'investigation.watch' ? InvestigationWatchSchema : InvestigationUnwatchSchema, msg)) {
          this.sendSocketEvent(ws, { type: 'investigation.error', code: 'INVESTIGATION_INPUT_INVALID' }); return;
        }
        currentInvIntent = ++investigationIntent;
        if (watchId) {
          investigationIntents.set(watchId, currentInvIntent);
          this.investigationWatches.unwatch(investigationPeer, watchId);
          while (investigationIntents.size > 8) {
            const oldest = investigationIntents.keys().next().value!;
            investigationIntents.delete(oldest); this.investigationWatches.unwatch(investigationPeer, oldest);
          }
        } else { investigationIntents.clear(); this.investigationWatches.unwatch(investigationPeer); }
      }
      try {
        assertChatCredential(connectionActor);
        const revalidated = await this.actorContexts.revalidateActor(connectionActor, randomUUID());
        if (ws.readyState !== WebSocket.OPEN || authState !== 'authenticated' || authGeneration !== cmdGen) return;
        connectionActor = carryChatCredential(connectionActor, revalidated); (ws as any)._actorContext = connectionActor;
      } catch (error) {
        closeAfterAuthFailure(error instanceof PlatformUnavailableError ? 1013 : 4001, error instanceof PlatformUnavailableError ? 'Service unavailable' : 'Unauthorized');
        return;
      }

      if ((msg.type.startsWith('chat.') || msg.type.startsWith('memory.')) && !['chat.cancel', 'chat.unwatch', 'memory.stop'].includes(msg.type)) {
        try { assertChatPermission(connectionActor); }
        catch (error) {
          revokeSubscriptionOnAuthError(error);
          this.sendSocketEvent(ws, { type: 'error', code: 'CHAT_FORBIDDEN', error: '权限不足', messageId: msg.messageId, sessionKey: typeof msg.sessionKey === 'string' ? chatSessionId(msg.sessionKey) : undefined, runId: msg.runId });
          return;
        }
      }

      switch (msg.type) {
        case 'investigation.watch': {
          try {
            if (!watchId || investigationIntents.get(watchId) !== currentInvIntent) break;
            await this.investigationWatches.watch(investigationPeer, connectionCeiling!, watchId, msg.afterSequence as number | undefined);
          } catch (error) {
            if (authGeneration === cmdGen && ws.readyState === WebSocket.OPEN && investigationIntents.get(watchId) === currentInvIntent) {
              const failure = investigationWatchFailure(error);
              if (failure === 'authority_revoked') this.sendSocketEvent(ws, { type: 'investigation.error', code: 'INVESTIGATION_NOT_FOUND' });
              else investigationPeer.close(failure);
            }
          }
          break;
        }
        case 'investigation.unwatch': break;

        case 'chat.steer': {
          const requestId = typeof msg.requestId === 'string' ? msg.requestId : '';
          const rawKey = typeof msg.sessionKey === 'string' ? msg.sessionKey.trim() : '';
          const message = typeof msg.message === 'string' ? msg.message.trim() : '';
          const respond = (status: string, runId?: string) => this.sendSocketEvent(ws, { type: 'steer.result', requestId, status, ...(runId ? { runId } : {}) });
          if (!requestId || requestId.length > 128 || !rawKey || rawKey.length > 512 || !message || message.length > this.runtimeLimits.maxMessageChars) { respond('invalid'); break; }
          const sessionId = chatSessionId(rawKey);
          try {
            await chatDatabaseService.authorizeSession(connectionActor, sessionId, 'append');
            const candidates = [...this.activeRuns.entries()].filter(([, r]) => r.actorId === connectionActor!.userId && r.sessionId === sessionId && !r.controller.signal.aborted && r.acceptingSteers !== false);
            if (candidates.length !== 1) { respond(candidates.length ? 'ambiguous' : 'no_active_run'); break; }
            const [runId, active] = candidates[0];
            const persisted = await agentRunService.getForActor(runId, connectionActor.userId, sessionId);
            if (!persisted || persisted.state !== 'running' || (persisted.result as { completionPending?: boolean })?.completionPending
              || this.activeRuns.get(runId) !== active || active.controller.signal.aborted || active.acceptingSteers === false) { respond('no_active_run'); break; }
            if (ws.readyState !== WebSocket.OPEN || authGeneration !== cmdGen) break;
            if (active.injections.length >= 15) { respond('queue_full'); break; }
            active.injections.push({ id: randomUUID(), message });
            respond('queued', runId);
          } catch { respond('unavailable'); }
          break;
        }

        case 'chat.send': {
          if ((msg as any).protocolVersion === 2) {
            const parsed = validateChatSendV2(msg);
            if (!parsed.ok) { this.sendSocketEvent(ws, { type: 'protocol.error', code: 'error' in parsed ? parsed.error : 'PROTOCOL_INVALID' }); return; }
          } else if ((msg as any).protocolVersion !== undefined) {
            this.sendSocketEvent(ws, { type: 'protocol.error', code: 'PROTOCOL_VERSION_UNSUPPORTED' }); return;
          }
          const messageActor = connectionActor;
          const rawSessionKey = (msg.sessionKey as string | undefined)?.trim() || '';
          if (rawSessionKey.length > 512) { this.sendSocketEvent(ws, { type: 'error', error: 'Session key too long' }); return; }
          let sessionKey = chatSessionId(rawSessionKey);
          const userMessage = typeof msg.message === 'string' ? msg.message : '';
          const rawAttachments = Array.isArray(msg.attachments) ? (msg.attachments as ChatAttachmentRefV2[]) : [];
          if (!userMessage.trim() && rawAttachments.length === 0) { this.sendSocketEvent(ws, { type: 'error', error: 'Message is required' }); return; }
          if (userMessage.length > this.runtimeLimits.maxMessageChars) { this.sendSocketEvent(ws, { type: 'protocol.error', code: 'MESSAGE_TOO_LARGE' }); return; }
          const idempotencyKey = msg.idempotencyKey as string | undefined;
          const messageId = msg.messageId as string | undefined;
          const subId = typeof msg.subscriptionId === 'string' && msg.subscriptionId.length > 0 && msg.subscriptionId.length <= 512 ? msg.subscriptionId : randomUUID();
          let replayRunId: string | undefined;
          // Resolve idempotent retries BEFORE resolving ephemeral in-memory attachment refs
          // so retries after server restart / eviction / TTL still recover the existing run.snapshot.
          if (idempotencyKey && messageId) {
            pendingMessages.set(messageId, idempotencyKey);
            while (pendingMessages.size > 100) pendingMessages.delete(pendingMessages.keys().next().value!);
            try {
              let existingRun = await agentRunService.findByIdempotencyKey(messageActor.userId, idempotencyKey);
              if (existingRun) {
                replayRunId = existingRun.id;
                if (existingRun.messageId !== messageId || (rawSessionKey && existingRun.sessionId !== sessionKey)) {
                  this.sendSocketEvent(ws, { type: 'protocol.error', code: 'IDEMPOTENCY_CONFLICT' }); return;
                }
                sessionKey = existingRun.sessionId;
                await chatDatabaseService.authorizeSession(messageActor, existingRun.sessionId, 'append');
                grantSessionLease(existingRun.sessionId);
                try { existingRun = await agentRunService.recoverCompletion(existingRun); }
                catch (error) {
                  if (closeIfTransportAuthError(error)) return;
                  this.sendSocketEvent(ws, { type: 'run.snapshot', run: existingRun, messageId, sessionKey: existingRun.sessionId });
                  this.sendSocketEvent(ws, { type: 'error', code: 'COMPLETION_STORAGE_FAILED', retryable: true, error: COMPLETION_UNCONFIRMED_MSG, runId: existingRun.id, messageId, sessionKey: existingRun.sessionId });
                  return;
                }
                this.sendSocketEvent(ws, { type: 'run.snapshot', run: existingRun, messageId, sessionKey: existingRun.sessionId });
                subscribeToSession(existingRun.sessionId, subId);
                if (existingRun.state === 'completed') await this.extractCompletedMemory(messageActor, existingRun.sessionId, existingRun.id);
                return;
              }
            } catch (err) {
              if (closeIfTransportAuthError(err)) return;
              revokeSubscriptionOnAuthError(err, sessionKey);
              this.sendSocketEvent(ws, { type: 'error', error: chatAuthErrorText(err, err instanceof Error ? err.message : String(err)), sessionKey, messageId, runId: replayRunId, ...chatAuthErrorCode(err) });
              return;
            }
          }

          let resolvedAttachments: ReturnType<typeof chatAttachmentStore.resolveForActor> = [];
          if (rawAttachments.length > 0) {
            try {
              resolvedAttachments = chatAttachmentStore.resolveForActor(messageActor.userId, rawAttachments);
            } catch (attErr) {
              const code = attErr instanceof ChatAttachmentError ? attErr.code : 'ATTACHMENT_UNAVAILABLE';
              const text = attErr instanceof Error ? attErr.message : '图片附件不可用，请重新上传';
              this.sendSocketEvent(ws, { type: 'error', code, error: text, sessionKey, messageId });
              return;
            }
          }
          if (!userMessage.trim() && resolvedAttachments.length === 0) {
            this.sendSocketEvent(ws, { type: 'error', error: 'Message is required', sessionKey, messageId });
            return;
          }

          const chatPolicy = await this.resolvePolicy('chat');
          if (!this.runLimiter.acquire(messageActor.userId)) { this.sendSocketEvent(ws, { type: 'protocol.error', code: 'RUN_CONCURRENCY_LIMIT' }); return; }
          const controller = new AbortController();
          const runTimeout = chatPolicy.runTimeoutMs === undefined ? undefined : setTimeout(() => controller.abort(new Error('CHAT_TIMED_OUT')), chatPolicy.runTimeoutMs);
          let persistentRun: { run: AgentRun; created: boolean } | undefined;
          let completionAttempted = false;
          const turnStartedAt = Date.now();
          try {
            if (!sessionKey) {
              const initialThinking = typeof msg.thinkingLevel === 'string' && isValidReasoningLevelToken(msg.thinkingLevel)
                ? msg.thinkingLevel.trim().toLowerCase()
                : undefined;
              const initialModel = typeof msg.model === 'string' && msg.model.trim() && msg.model.trim().length <= 256
                ? msg.model.trim()
                : undefined;
              const initialMeta = (initialThinking || initialModel)
                ? { ...(initialThinking ? { thinkingLevel: initialThinking } : {}), ...(initialModel ? { model: initialModel } : {}) }
                : undefined;
              const created = await chatDatabaseService.createSession(messageActor, {
                title: deriveSessionTitle(userMessage, resolvedAttachments.length > 0),
                ...(initialMeta ? { metadata: initialMeta } : {}),
              });
              sessionKey = created.session_id; grantSessionLease(sessionKey);
              this.sendSocketEvent(ws, { type: 'session.created', sessionKey, messageId });
            } else {
              await chatDatabaseService.authorizeSession(messageActor, sessionKey, 'append'); grantSessionLease(sessionKey);
            }
            persistentRun = idempotencyKey && messageId ? await agentRunService.claim(messageActor.userId, sessionKey, messageId, idempotencyKey, messageActor) : undefined;
            if (persistentRun && !persistentRun.created) {
              if (persistentRun.run.messageId !== messageId) { this.sendSocketEvent(ws, { type: 'protocol.error', code: 'IDEMPOTENCY_CONFLICT' }); return; }
              sessionKey = persistentRun.run.sessionId;
              await chatDatabaseService.authorizeSession(messageActor, sessionKey, 'append'); grantSessionLease(sessionKey);
              persistentRun.run = await agentRunService.recoverCompletion(persistentRun.run);
              this.sendSocketEvent(ws, { type: 'run.snapshot', run: persistentRun.run, messageId, sessionKey });
              subscribeToSession(sessionKey, subId);
              if (persistentRun.run.state === 'completed') await this.extractCompletedMemory(messageActor, sessionKey, persistentRun.run.id, controller.signal);
              return;
            }
            if (persistentRun) {
              this.activeRuns.set(persistentRun.run.id, { actorId: messageActor.userId, sessionId: sessionKey, controller, acceptingSteers: true, injections: [] });
              this.sendSocketEvent(ws, { type: 'run.started', runId: persistentRun.run.id, sessionKey, messageId });
              subscribeToSession(sessionKey, subId, false);
            }
            const userFactId = persistentRun ? `run_${persistentRun.run.id}_user` : `msg_${randomUUID()}_user`;
            const persistedUserContent = userMessage.trim()
              ? userMessage
              : `[图片附件：${resolvedAttachments.map(a => a.meta.filename || a.meta.mimeType).join('、')}]`;
            await chatDatabaseService.addMessage(messageActor, sessionKey, {
              messageId: userFactId, role: 'user', content: persistedUserContent,
              metadata: {
                canonicalRunId: persistentRun?.run.id ?? userFactId, canonicalTurnId: userFactId,
                ...(resolvedAttachments.length > 0 ? {
                  attachments: resolvedAttachments.map(a => ({ attachmentId: a.meta.attachmentId, mimeType: a.meta.mimeType, bytes: a.meta.bytes, filename: a.meta.filename })),
                } : {}),
              },
            });
            if (!persistentRun) subscribeToSession(sessionKey, subId, false);

            let completionEvent: Extract<ChatEvent, { type: 'complete' }> | undefined;
            let failureEvent: Extract<ChatEvent, { type: 'error' | 'cancelled' }> | undefined;
            const response = new ChatResponse();
            const chatResult = await this.chat(sessionKey, userMessage, async event => {
              response.observe(event);
              if (event.type === 'complete') { completionEvent = event; return; }
              if (event.type === 'cancelled' || event.type === 'error') {
                const durationMs = Math.max(1, Date.now() - turnStartedAt), assistant = response.message();
                event = assistant ? {
                  ...event, durationMs,
                  messageSequence: await chatDatabaseService.addMessage(messageActor, sessionKey, {
                    messageId: event.messageParts?.id ?? `msg_${randomUUID()}_asst`, role: 'assistant', ...assistant, parentId: userFactId,
                    metadata: { ...assistant.metadata, durationMs, stopReason: event.type === 'cancelled' ? 'cancelled' : 'failed', canonicalRunId: persistentRun?.run.id, canonicalTurnId: userFactId },
                  }),
                } : { ...event, durationMs };
              }
              if (persistentRun && (event.type === 'error' || event.type === 'cancelled')) { failureEvent = event; return; }
              sendToSession(sessionKey, { ...event, ...(persistentRun ? { runId: persistentRun.run.id, sessionKey } : {}) }, event.type !== 'error' && event.type !== 'cancelled');
            }, messageActor, controller.signal, idempotencyKey, persistentRun?.run.id, userFactId, resolvedAttachments.map(a => a.source));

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
                } else if (committed.state === 'cancelled') this.displayStreams.markCancelled(sessionKey, committed.id);
              } else {
                if (event.finalContent || event.thinkingContent) {
                  const content = event.thinkingContent ? `<think>${event.thinkingContent}</think>\n\n${event.finalContent || ''}` : event.finalContent!;
                  event.messageSequence = await chatDatabaseService.addMessage(messageActor, sessionKey, {
                    messageId: event.messageParts?.id ?? `msg_${randomUUID()}_asst`, role: 'assistant', content, parentId: userFactId,
                    metadata: { durationMs, canonicalRunId: event.messageParts?.runId, canonicalTurnId: userFactId, messageParts: event.messageParts },
                  });
                  if (event.messageParts) {
                    event.messageParts = persistedMessageParts({
                      id: event.messageParts.id, role: event.messageParts.role, content,
                      runId: event.messageParts.runId, turnId: event.messageParts.turnId ?? userFactId, source: event.messageParts.source,
                      messageParts: event.messageParts, metadata: { stopReason: 'completed' },
                    } as import('@slide/agent-core').SessionEntry).messageParts;
                    if (event.projection) event.projection = {
                      ...event.projection, operations: [...event.projection.operations,
                        { type: 'parts.persisted', documents: projectionDocuments([event.messageParts!]) },
                        { type: 'run.terminal', outcome: 'completed', durable: event.messageParts!.durable }],
                    };
                  }
                } else if (event.projection && !event.projection.operations.some(op => op.type === 'run.terminal')) {
                  event.projection = {
                    ...event.projection, operations: [...event.projection.operations,
                      { type: 'run.terminal', outcome: 'completed', durable: { kind: 'checkpoint', reference: `run_${event.projection.runId}_empty` } }],
                  };
                }
                sendToSession(sessionKey, { ...event });
              }
            }
            if (persistentRun && chatResult.stopReason !== 'completed') {
              const terminal = chatResult.stopReason === 'max_iterations' ? 'partial' : chatResult.stopReason === 'cancelled' ? 'cancelled' : chatResult.stopReason === 'timed_out' ? 'timed_out' : 'failed';
              await agentRunService.finish(persistentRun.run.id, terminal, { stopReason: chatResult.stopReason, resolution: chatResult.resolution });
              this.activeRuns.delete(persistentRun.run.id);
              if (failureEvent) sendToSession(sessionKey, { ...failureEvent, runId: persistentRun.run.id, sessionKey });
            }
          } catch (err) {
            const errorMsg = err instanceof Error ? err.message : String(err);
            if (persistentRun?.created) {
              try {
                if (completionAttempted) await agentRunService.failUnstagedCompletion(persistentRun.run.id);
                else await agentRunService.finish(persistentRun.run.id, err instanceof ActorAuthenticationError || err instanceof ChatForbiddenError ? 'cancelled' : 'failed', undefined, { message: errorMsg });
                this.activeRuns.delete(persistentRun.run.id);
              } catch { /* preserve original failure */ }
              if (sessionKey) {
                if (err instanceof ActorAuthenticationError || err instanceof ChatForbiddenError) this.displayStreams.markCancelled(sessionKey, persistentRun.run.id);
                else this.displayStreams.markFailed(sessionKey, persistentRun.run.id, completionAttempted ? COMPLETION_UNCONFIRMED_MSG : errorMsg);
              }
            }
            if (closeIfTransportAuthError(err)) return;
            revokeSubscriptionOnAuthError(err, sessionKey);
            const failure = {
              type: 'error', sessionKey, messageId, ...chatAuthErrorCode(err),
              error: completionAttempted ? COMPLETION_UNCONFIRMED_MSG : chatAuthErrorText(err, errorMsg),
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
            this.sendSocketEvent(ws, { type: 'protocol.error', code: 'RUN_NOT_CANCELLABLE' }); return;
          }
          if (await agentRunService.cancelForActor(runId, connectionActor.userId, cancelSession)) {
            this.displayStreams.markCancelled(cancelSession, runId);
            active.controller.abort();
            const cancelled = await agentRunService.getForActor(runId, active.actorId, cancelSession);
            if (cancelled?.state === 'cancelled' && authGeneration === cmdGen) {
              this.sendSocketEvent(ws, { type: 'run.snapshot', run: cancelled, messageId: cancelled.messageId, sessionKey: cancelSession });
            }
          } else this.sendSocketEvent(ws, { type: 'protocol.error', code: 'RUN_NOT_CANCELLABLE' });
          break;
        }

        case 'memory.list': case 'memory.export': case 'memory.delete': case 'memory.share': case 'memory.import': case 'memory.stop': case 'memory.retry': {
          try {
            const memorySession = String(msg.sessionKey ?? ''), memory = await this.getBusinessMemory();
            let result: unknown;
            if (msg.type === 'memory.stop') result = await memory.request(connectionActor, memorySession, msg.type, msg);
            else {
              const memoryActor = connectionActor;
              const scope = new ChatExecution(memoryActor, memorySession, randomUUID(), () => chatDatabaseService.authorizeSession(memoryActor, memorySession, 'append'));
              try { result = await withChatExecution(scope, () => memory.request(memoryActor, memorySession, msg.type!, msg)); }
              finally { scope.release(); }
            }
            if (ws.readyState === WebSocket.OPEN) this.sendSocketEvent(ws, { type: 'memory.result', operation: msg.type, messageId: msg.messageId, sessionKey: memorySession, result });
          } catch (error) {
            if (closeIfTransportAuthError(error)) break;
            if (ws.readyState === WebSocket.OPEN) this.sendSocketEvent(ws, { type: 'error', messageId: msg.messageId, sessionKey: chatSessionId(String(msg.sessionKey ?? '')), error: 'Memory request failed' });
          }
          break;
        }

        case 'chat.history': {
          const historySessionKey = chatSessionId(typeof msg.sessionKey === 'string' ? msg.sessionKey.trim() : '');
          try {
            const messages = await chatDatabaseService.getMessages(connectionActor, historySessionKey, 200);
            this.sendSocketEvent(ws, {
              type: 'complete', sessionKey: historySessionKey,
              messages: messages.map(m => ({ id: m.message_id, sequence: m.sequence, role: m.role, content: m.content, messageParts: m.messageParts, createdAt: m.created_at instanceof Date ? m.created_at.toISOString() : m.created_at })),
            });
          } catch (dbErr) {
            if (closeIfTransportAuthError(dbErr)) break;
            revokeSubscriptionOnAuthError(dbErr, historySessionKey);
            console.error('[DirectAdapter] chat.history failed:', dbErr instanceof Error ? dbErr.message : String(dbErr));
            this.sendSocketEvent(ws, { type: 'error', sessionKey: historySessionKey, messageId: msg.messageId, runId: msg.runId, ...chatAuthErrorCode(dbErr), error: chatAuthErrorText(dbErr, 'History request failed') });
          }
          break;
        }

        case 'chat.unwatch': {
          if (typeof msg.sessionKey === 'string') {
            const key = chatSessionId(msg.sessionKey);
            dropSubscriptions(key); subscriptionRequests.delete(key);
          }
          break;
        }

        case 'chat.watch': {
          const watchKey = chatSessionId(typeof msg.sessionKey === 'string' ? msg.sessionKey.trim() : '');
          if (!watchKey) break;
          try {
            await chatDatabaseService.authorizeSession(connectionActor, watchKey, 'watch');
            if (ws.readyState !== WebSocket.OPEN || authState !== 'authenticated' || authGeneration !== cmdGen) break;
            const subId = typeof msg.subscriptionId === 'string' ? msg.subscriptionId : '';
            if (!subId || subId.length > 512) {
              this.sendSocketEvent(ws, { type: 'protocol.error', code: 'PROTOCOL_INVALID' }); break;
            }
            if (subscriptionRequests.get(watchKey) !== subId) break;
            if (!watchPartsStream(watchKey, subId, msg.cursor as DisplayCursor | undefined)) {
              this.sendSocketEvent(ws, { type: 'protocol.error', code: 'STREAM_SUBSCRIPTION_LIMIT' }); break;
            }
            addSubscriber(watchKey); grantSessionLease(watchKey);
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
                sendToSession(watchKey, { type: 'error', code: 'COMPLETION_STORAGE_FAILED', retryable: true, error: COMPLETION_UNCONFIRMED_MSG, runId: pending.id, messageId: pending.messageId, sessionKey: watchKey });
              }
            }
          } catch (error) {
            if (closeIfTransportAuthError(error)) break;
            revokeSubscriptionOnAuthError(error, watchKey);
            this.sendSocketEvent(ws, { type: 'error', sessionKey: watchKey, messageId: msg.messageId, runId: msg.runId, ...chatAuthErrorCode(error), error: chatAuthErrorText(error, 'Watch request failed') });
          }
          break;
        }

        default: this.sendSocketEvent(ws, { type: 'error', error: `Unknown message type: ${msg.type}` });
      }
    };

    ws.on('message', (raw: Buffer) => {
      if (this.lifecycle.signal.aborted) return;
      return this.observeOperation(handleMessage(raw).catch(() => {
        clearAuthentication();
        platformLogs.record({ component: 'ws', eventType: 'message.error', status: 'failed', correlationId: connectionId, errorCode: 'WS_MESSAGE_HANDLER_ERROR' });
        console.error('[DirectAdapter] WS message handling failed', JSON.stringify({ connectionId, errorCode: 'WS_MESSAGE_HANDLER_ERROR' }));
        if (ws.readyState === WebSocket.OPEN) ws.close(1011, 'Message handling failed');
      }));
    });
    ws.on('error', (err: Error & { code?: string }) => {
      const errorCode = typeof err.code === 'string' && /^[A-Z][A-Z0-9_]{0,127}$/.test(err.code) ? err.code : 'WS_TRANSPORT_ERROR';
      platformLogs.record({ component: 'ws', eventType: 'connection.error', status: 'failed', correlationId: connectionId, errorCode });
      console.error('[DirectAdapter] WS error:', JSON.stringify({ connectionId, errorCode }));
    });
  }

  private observeSessionOperation(sessionKey: string, operation: Promise<unknown>): void {
    let ops = this.sessionOperations.get(sessionKey);
    if (!ops) { ops = new Set(); this.sessionOperations.set(sessionKey, ops); }
    const settled = operation.then(() => {}, () => {});
    ops.add(settled);
    void settled.then(() => ops!.delete(settled));
  }

  private async withSessionLock<T>(sessionKey: string, task: () => Promise<T>): Promise<T> {
    const previous = this.sessionLocks.get(sessionKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    this.sessionLocks.set(sessionKey, current);
    await previous;
    try { return await task(); }
    finally {
      const ops = this.sessionOperations.get(sessionKey);
      const releaseOwned = () => {
        this.sessionOperations.delete(sessionKey); release();
        if (this.sessionLocks.get(sessionKey) === current) this.sessionLocks.delete(sessionKey);
      };
      if (ops?.size) void Promise.all(ops).then(releaseOwned); else releaseOwned();
    }
  }

  async chat(sessionKey: string, message: string, onEvent: ChatEventConsumer, _actor?: ActorContext,
    signal?: AbortSignal, idempotencyKey?: string, runtimeRunId?: string, persistedUserId?: string,
    attachments?: import('@slide/agent-core').AttachmentSource[]): Promise<ChatResult> {
    this.lifecycle.signal.throwIfAborted();
    const combined = signal ? AbortSignal.any([signal, this.lifecycle.signal]) : this.lifecycle.signal;
    const scope = _actor ? new ChatExecution(_actor, sessionKey, runtimeRunId ?? randomUUID(), () => chatDatabaseService.authorizeSession(_actor, sessionKey, 'append'), combined) : undefined;
    scope?.controller.signal.addEventListener('abort', () => {
      const active = runtimeRunId && this.activeRuns.get(runtimeRunId);
      if (active) { active.injections.length = 0; active.acceptingSteers = false; active.controller.abort(scope.controller.signal.reason); }
    }, { once: true });
    const work = () => this.observeOperation(this.withSessionLock(sessionKey, async () => {
      combined.throwIfAborted();
      await scope?.check();
      return this.runChat(sessionKey, message, onEvent, _actor, scope ? AbortSignal.any([combined, scope.controller.signal]) : combined, idempotencyKey, runtimeRunId, persistedUserId, attachments);
    }));
    try { return await (scope ? withChatExecution(scope, work) : work()); }
    finally { scope?.release(); }
  }

  private async resolveAllowPlaintextCredentials(actor?: ActorContext): Promise<boolean> {
    if (!actor) return false;
    const cfg = await this.executionConfigService.get().catch(() => null);
    return cfg?.allowPlaintextCredentials === true;
  }

  private async runChat(sessionKey: string, message: string, onEvent: ChatEventConsumer, _actor?: ActorContext,
    signal?: AbortSignal, idempotencyKey?: string, runtimeRunId?: string, persistedUserId?: string,
    attachments?: import('@slide/agent-core').AttachmentSource[]): Promise<ChatResult> {
    const policy = await this.resolvePolicy('chat');
    const allowPlaintextCredentials = await this.resolveAllowPlaintextCredentials(_actor);
    const sanitizeOpts: PersistedSanitizeOptions | undefined = allowPlaintextCredentials
      ? { preservePlaintextToolCallArgs: true, preserveCompactionCredentials: true }
      : undefined;
    const cacheKey = _actor ? `db:${_actor.userId}:${sessionKey}` : sessionKey;
    const requestKey = idempotencyKey ? createHash('sha256').update(idempotencyKey).digest('hex') : randomUUID();
    const session = _actor ? new Session(cacheKey) : this.sessionManager.getOrCreate(cacheKey);
    const sessMeta = _actor ? await chatDatabaseService.getSessionMetadata(_actor, sessionKey, 'append') : null;
    let pageHasMore = false;
    if (_actor) {
      const page = await canonicalStore.getPage(_actor, sessionKey, 1000, undefined, sanitizeOpts);
      pageHasMore = page.nextBefore !== null;
      session.messages = []; session.appendFacts(page.messages); session.last_consolidated = 0;
      const rawCheckpoint = sessMeta?.canonicalRuntimeCheckpoint as Record<string, unknown> | undefined;
      session.metadata.runtime_checkpoint = rawCheckpoint && !allowPlaintextCredentials
        ? sanitizePersistedCheckpoint(rawCheckpoint)
        : rawCheckpoint;
    }
    let resumeCheckpoint = session.metadata?.runtime_checkpoint as Record<string, unknown> | undefined;
    let pending = resumeCheckpoint?.pendingToolCalls ?? resumeCheckpoint?.pending_tool_calls;
    if (_actor && resumeCheckpoint?.phase === 'awaiting_tools'
      && typeof resumeCheckpoint.checkpoint_id === 'string' && typeof resumeCheckpoint.canonical_run_id === 'string'
      && runtimeRunId !== resumeCheckpoint.canonical_run_id && typeof resumeCheckpoint.runtime_request_key === 'string'
      && resumeCheckpoint.runtime_request_key !== requestKey && !resumeCheckpoint.terminal_resolution
      && isPendingReadOnlyBatch(resumeCheckpoint, pending)) {
      await checkChatExecution(); signal?.throwIfAborted();
      if (await canonicalStore.releaseOversizedReadOnlyCheckpoint(_actor, sessionKey, resumeCheckpoint.checkpoint_id, resumeCheckpoint.canonical_run_id)) {
        delete session.metadata.runtime_checkpoint; resumeCheckpoint = undefined; pending = undefined;
      }
    }
    if (resumeCheckpoint?.terminal_resolution && resumeCheckpoint.runtime_request_key
      && resumeCheckpoint.runtime_request_key !== requestKey && !(Array.isArray(pending) && pending.length)) {
      delete session.metadata.runtime_checkpoint; resumeCheckpoint = undefined;
    }
    if (_actor && resumeCheckpoint) {
      const binding = resumeCheckpoint.chat_authority_v1 as { credentialRef?: string; expiresAt?: number; sessionVersion?: number } | undefined;
      const cred = chatCredential(_actor);
      if (!binding || binding.credentialRef !== cred?.id || binding.expiresAt !== cred?.expiresAt || binding.sessionVersion !== _actor.sessionVersion) {
        throw new Error('CHAT_CHECKPOINT_RECONCILIATION_REQUIRED');
      }
    }
    if (resumeCheckpoint && !_actor) this.runner._restoreRuntimeCheckpoint(session as any);
    const retainsIdentity = (!runtimeRunId || resumeCheckpoint?.canonical_run_id === runtimeRunId)
      && (resumeCheckpoint?.runtime_request_key === requestKey || (Array.isArray(pending) && pending.length > 0));
    const checkpointTurnId = retainsIdentity && typeof resumeCheckpoint?.canonical_turn_id === 'string' ? resumeCheckpoint.canonical_turn_id : undefined;
    const checkpointRunId = retainsIdentity && typeof resumeCheckpoint?.canonical_run_id === 'string' ? resumeCheckpoint.canonical_run_id : undefined;
    const userFactId = persistedUserId ?? checkpointTurnId ?? randomUUID();
    const runId = runtimeRunId ?? checkpointRunId ?? userFactId;
    const usesCheckpointTurn = checkpointTurnId === userFactId;
    if (_actor && !persistedUserId && !usesCheckpointTurn) {
      await chatDatabaseService.addMessage(_actor, sessionKey, { messageId: userFactId, role: 'user', content: message, metadata: { canonicalRunId: runId, canonicalTurnId: userFactId } });
    }
    const currentIndex = session.messages.findIndex(m => m.id === userFactId);
    const resumingTurn = currentIndex >= 0 && usesCheckpointTurn;
    if (currentIndex >= 0 && !resumingTurn) session.messages = session.messages.slice(0, currentIndex);
    const appliedCompaction = _actor ? applySessionCompaction(session.messages, pageHasMore, sessMeta, allowPlaintextCredentials) : null;
    if (appliedCompaction?.compaction && resumeCheckpoint && 'context_summary_v1' in resumeCheckpoint) {
      // Prefer durable cursor-based session_compaction_v1 over run-scoped index-based summary to
      // avoid double-injection or SUMMARY_SOURCE_CHANGED across crash-resume after compaction.
      const nextCp = { ...resumeCheckpoint };
      delete nextCp.context_summary_v1;
      resumeCheckpoint = nextCp;
      session.metadata.runtime_checkpoint = nextCp;
    }
    const historyBeforeCurrentMessage = (appliedCompaction
      ? appliedCompaction.messages
      : session.getHistory(400)) as any[];
    if (!resumingTurn) session.addMessage('user', message, { id: userFactId, runId, turnId: userFactId });

    const memory = _actor ? await this.getBusinessMemory() : null;
    const memoryScope = _actor && memory ? memory.contextScope(_actor, sessionKey) : undefined;
    const retrieved = memoryScope && _actor && memory ? await memory.retrieve(_actor, sessionKey, message, runId) : undefined;
    // Progressive skill disclosure: omit explicit skillNames so only `always: true` skills inline
    // into the stable system prompt while optional SOPs appear as a compact catalog loaded via `slide_load_skill`.
    const contextMessages = await this.contextBuilder.buildMessages(historyBeforeCurrentMessage, message, undefined, { memoryScope, memory: retrieved });
    if (resumingTurn && historyBeforeCurrentMessage.some(m => m.id === userFactId)) {
      const idx = contextMessages.findLastIndex(m => m.role === 'user');
      if (idx >= 0) contextMessages.splice(idx, 1);
    } else {
      const curUserIdx = contextMessages.findLastIndex(m => m.role === 'user' && m.source !== 'runtime');
      if (curUserIdx >= 0 && !contextMessages[curUserIdx].id) contextMessages[curUserIdx].id = userFactId;
    }
    if (attachments?.length) {
      const lastUserIdx = contextMessages.findLastIndex(m => m.role === 'user' && m.source !== 'runtime');
      if (lastUserIdx >= 0) {
        const cur = contextMessages[lastUserIdx];
        contextMessages[lastUserIdx] = { ...cur, attachments };
      }
    }

    const restoredStream = (resumeCheckpoint?.canonical_run_id === undefined || resumeCheckpoint.canonical_run_id === runId
      ? resumeCheckpoint?.stream_state_v1 : undefined) as import('@slide/agent-core').StreamSnapshot | undefined;
    const thinkingHolder = { text: restoredStream?.anchor?.reasoning ?? '' };
    const streamHolder: { text: string; safeContent?: string; resetSnapshot?: import('@slide/agent-core').StreamReset } = { text: restoredStream?.anchor?.text ?? '', safeContent: restoredStream?.anchor?.text ?? '' };
    let sequence = restoredStream?.sequence ?? 0, attempt = restoredStream?.attempt ?? 0, sourceRequestId = restoredStream?.sourceRequestId;
    const projection = new AdapterMessageProjection(runId, resumeCheckpoint?.canonical_run_id === runId ? resumeCheckpoint.message_projection_anchor_v1 : undefined);
    const recoveredFacts = session.messages.filter(m => m.runId === runId && (m.role === 'assistant' || m.role === 'tool') && m.messageParts?.durable).map(m => m.messageParts!);
    if (recoveredFacts.length) {
      projection.state = reduceMessageProjection(projection.state, { version: 1, runId, attempt: projection.state.attempt, sequence: projection.state.sequence + 1, operations: [{ type: 'parts.persisted', documents: projectionDocuments(recoveredFacts) }] });
    }
    sequence = Math.max(sequence, projection.state.sequence);
    this.displayStreams.start(sessionKey, runId, userFactId, () => projection.state);
    const consume = orderedChatConsumer(onEvent, this.streamingLimits);
    let streamClosed = false;

    const deliver: ChatEventConsumer = async (event, writerSignal) => {
      const terminal = TERMINAL_EVENT_TYPES.has(event.type);
      try {
        if (isHotToolEvent(event.type, 'phase' in event ? event.phase : undefined)) currentChatExecution()?.checkFast();
        else await currentChatExecution()?.check();
      } catch (error) {
        if (!terminal) throw error;
        if (error instanceof ActorAuthenticationError || error instanceof ChatForbiddenError || error instanceof PlatformUnavailableError) return;
      }
      if (streamClosed && !terminal) return;
      const ordinal = ++sequence, frame = projection.observe(event, attempt, ordinal);
      const ordered = { ...event, sequence: ordinal, attempt, sourceRequestId, projection: frame };
      if (terminal) streamClosed = true;
      if (!terminal || !_actor) this.displayStreams.publish(sessionKey, frame);
      return consume(ordered, writerSignal ?? (terminal || (event.type === 'tool_error' && ['unknown', 'cancelled'].includes(event.outcome ?? '')) ? undefined : signal));
    };

    let activeModelId = '';
    const checkpointCallback = async (payload: Record<string, unknown>) => {
      const streamState = payload.stream_state_v1 as import('@slide/agent-core').StreamSnapshot | undefined;
      if (streamState) streamState.sequence = Math.max(streamState.sequence, sequence);
      const { context_summary_cursor_v1: rawCursorHint, ...checkpointInput } = payload;
      const checkpoint: Record<string, unknown> = sanitizePersistedCheckpoint({
        ...checkpointInput, canonical_run_id: runId, canonical_turn_id: userFactId, runtime_request_key: requestKey,
        ...(_actor ? { chat_authority_v1: { credentialRef: chatCredential(_actor)?.id, expiresAt: chatCredential(_actor)?.expiresAt, sessionVersion: _actor.sessionVersion, runId } } : {}),
        runtime_policy: { entry: policy.entry, source: policy.source, longChat: policy.longChat, maxIterations: policy.maxIterations, runTimeoutMs: policy.runTimeoutMs },
      }, sanitizeOpts);
      const facts = checkpointFacts(checkpoint, runId).filter(m => m.role === 'tool' || m.tool_calls?.length).map(m => {
        const doc = projection.document(m.id!, { id: m.id, role: m.role, turnId: userFactId, source: m.source });
        return sanitizePersistedToolEntry({ ...m, runId, turnId: userFactId, ...(doc.parts.length ? { messageParts: doc } : {}) }, sanitizeOpts);
      });
      const documents = projectionDocuments(facts.map(m => persistedMessageParts(m, 'checkpoint',
        m.tool_calls?.some(call => !facts.some(r => r.tool_call_id === call.id)) ? 'partial' : 'completed', sanitizeOpts).messageParts!));
      const staged = documents.length ? reduceMessageProjection(projection.state, { version: 1, runId, attempt, sequence: sequence + 1, operations: [{ type: 'parts.persisted', documents }] }) : projection.state;
      checkpoint.message_projection_v1 = staged;
      const anchorChanged = streamState?.anchor && streamState.anchor.checkpointId !== projection.anchor.id;
      const anchorState = {
        ...structuredClone(staged), anchorId: streamState?.anchor?.checkpointId ?? projection.anchor.id,
        parts: anchorChanged
          ? structuredClone(staged.parts).filter(p => p.part.type !== 'tool_input').map(p => ({ ...p, part: { ...p.part, generation: 'ended' as const, durable: p.part.durable ?? { kind: 'checkpoint' as const, reference: streamState!.anchor!.checkpointId } } }))
          : structuredClone(projection.anchor.parts),
      };
      checkpoint.message_projection_anchor_v1 = anchorState;
      const pendingCalls = checkpoint.pendingToolCalls ?? checkpoint.pending_tool_calls;
      const persistedCheckpoint = sanitizePersistedCheckpoint(_actor && facts.length && !(Array.isArray(pendingCalls) && pendingCalls.length)
        ? (() => {
          const compact: Record<string, unknown> = {
            ...checkpoint, completedToolResults: [],
            canonical_fact_refs_v1: facts.map(m => ({ id: m.id, role: m.role, ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}), ...(m.name ? { name: m.name } : {}) })),
          };
          delete compact.assistantMessage; delete compact.assistant_message; delete compact.completed_tool_results;
          return compact;
        })() : checkpoint, sanitizeOpts);
      if (_actor) {
        if (facts.length) await canonicalStore.appendToolFacts(_actor, sessionKey, userFactId, facts, Number(payload.iteration ?? 0), persistedCheckpoint, sanitizeOpts);
        else await canonicalStore.saveCheckpoint(_actor, sessionKey, persistedCheckpoint, sanitizeOpts);
        session.appendFacts(facts); session.metadata.runtime_checkpoint = persistedCheckpoint;
        const summaryRec = checkpointInput.context_summary_v1 as SummaryRecord | undefined;
        if (summaryRec && summaryRec.schemaVersion === 2 && summaryRec.markdown) {
          const cursor = resolveCompactionCursor(session.messages, rawCursorHint as CompactionCursorHint | undefined, summaryRec.originalSourceIds);
          if (cursor) {
            const prior = validateSessionCompaction(sessMeta?.session_compaction_v1);
            const nextCompaction: SessionCompactionV1 = {
              schemaVersion: 1,
              format: 'markdown',
              summary: allowPlaintextCredentials ? summaryRec.markdown : redactSensitiveText(summaryRec.markdown),
              cursorMessageId: cursor.cursorMessageId,
              cursorMessageHash: cursor.cursorMessageHash,
              generation: Math.max((prior?.generation ?? 0) + 1, summaryRec.generation ?? 1),
              kind: summaryRec.kind === 'deterministic-fallback' ? 'deterministic-fallback' : 'llm',
              updatedAt: Date.now(),
              ...(activeModelId ? { model: activeModelId } : {}),
              ...(allowPlaintextCredentials ? { preservedPlaintextCredentials: true } : {}),
            };
            try {
              await chatDatabaseService.saveSessionCompaction(_actor, sessionKey, nextCompaction);
              if (sessMeta) sessMeta.session_compaction_v1 = nextCompaction;
            } catch (compErr) {
              console.warn('[DirectAdapter] Failed to persist session_compaction_v1:', compErr instanceof Error ? compErr.message : String(compErr));
            }
          }
        }
      } else {
        const prevCp = session.metadata.runtime_checkpoint, prevMsgs = [...session.messages];
        session.appendFacts(facts); session.metadata.runtime_checkpoint = persistedCheckpoint;
        try { await this.sessionManager.save(session); }
        catch (error) { session.messages = prevMsgs; session.metadata.runtime_checkpoint = prevCp; throw error; }
      }
      if (documents.length) await deliver({ type: 'message_parts', operations: [{ type: 'parts.persisted', documents }] });
      if (anchorChanged) { projection.anchor = { id: streamState!.anchor!.checkpointId, parts: structuredClone(anchorState.parts) }; projection.state.anchorId = projection.anchor.id; }
    };

    const hook = mapHookEventToChatEvent({
      beforeIteration: async ctx => { attempt = ctx.streamAttempt ?? attempt + 1; sourceRequestId = ctx.sourceRequestId; projection.begin(ctx.messageId ?? `model_${sourceRequestId ?? runId}`); },
    }, deliver, thinkingHolder, streamHolder, runId, projection);

    let terminalEmitted = false;
    try {
      const sessionModel = typeof sessMeta?.model === 'string' && sessMeta.model.trim() ? sessMeta.model.trim() : undefined;
      const provider = sessionModel && this.providerForModel
        ? await this.providerForModel(sessionModel)
        : this.providerForPurpose ? await this.providerForPurpose('chat') : this.provider;
      const modelId = provider.getDefaultModel();
      activeModelId = modelId;
      const modelCaps = provider.getModelCapabilities?.(modelId);
      if (attachments?.length && modelCaps?.supportsVision !== true) {
        throw new Error(`当前模型「${modelId}」不支持图片输入，请切换到支持视觉的模型后重试。`);
      }
      const modelReasoning = modelCaps?.reasoning;
      const sessionThinking = normalizeThinkingLevel((sessMeta?.thinkingLevel as string) || undefined, modelReasoning);
      const reasoningEffort = sessionThinking ?? normalizeThinkingLevel(modelReasoning?.defaultLevel, modelReasoning);
      const effectiveMaxTokens = modelCaps?.contextWindowTokens
        ? Math.min(
          32_768,
          modelCaps.maxOutputTokens ?? modelCaps.preferredOutputTokens ?? 16_384,
          Math.max(1024, modelCaps.contextWindowTokens - 1025),
        )
        : undefined;
      const effectivePolicy = await this.resolvePolicy('chat', modelCaps?.contextWindowTokens);
      const chatSpecBase = runtimeSpec(effectivePolicy);
      let discovery: Promise<void> | undefined, discoveryFailure: unknown;
      const auditDiscovery = _actor && this.authorizeToolCatalog && this.recordToolDiscovery ? async (tools: ToolSchema[]) => {
        const names = tools.map(t => t.name);
        try {
          if (!discovery) {
            discovery = this.authorizeToolCatalog!(_actor, names).then(() => this.recordToolDiscovery!(_actor, names));
            await discovery; await currentChatExecution()?.check();
          } else await discovery;
          await this.authorizeToolCatalog!(_actor, names);
        } catch (error) { discoveryFailure = error; throw error; }
      } : undefined;
      const runner = sessionModel || this.providerForPurpose || auditDiscovery ? new AgentRunner(guardedChatProvider(provider, auditDiscovery)) : this.runner;

      const result = await runner.run({
        initialMessages: contextMessages as Message[],
        tools: guardedChatTools(_actor && this.toolsForActor ? await this.toolsForActor(_actor) : new ToolRegistry(), this.runtimeLimits.maxToolResultChars),
        model: modelId,
        ...chatSpecBase,
        llmTimeoutS: chatSpecBase.llmTimeoutS && chatSpecBase.llmTimeoutS !== 300 ? chatSpecBase.llmTimeoutS : 1800,
        streamIdleTimeoutS: chatSpecBase.streamIdleTimeoutS ?? 120,
        toolTimeoutMs: chatSpecBase.toolTimeoutMs ?? 90_000,
        toolTimeoutMode: 'return-error',
        toolTimeoutGraceMs: 5000,
        recoveryLimits: { total: 12, stream: 5 },
        contextPolicy: {
          compactionMode: 'cache-friendly',
          tokenMeter: 'anchored',
          dynamicOutputCap: true,
          budgetNoticeMode: 'threshold',
          preservePlaintextCredentials: allowPlaintextCredentials,
        },
        ...(effectiveMaxTokens !== undefined ? { maxTokens: effectiveMaxTokens } : {}),
        streamingLimits: this.streamingLimits, runtimeRunId: runId,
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
              await chatDatabaseService.addMessage(liveActor, sessionKey, { messageId: id, parentId: userFactId, role: 'user', content: item.message, metadata: { canonicalRunId: runId, canonicalTurnId: userFactId } });
              session.addMessage('user', item.message, { id, runId, turnId: userFactId });
              messages.push({ role: 'user', content: item.message });
            }
            return messages;
          } catch (error) { active.controller.abort(error); throw error; }
        } : undefined,
        onRuntimePhase: async phase => { await deliver({ type: 'message_parts', operations: [{ type: 'run.status', phase }] }); },
        onRuntimeEvent: recordRuntimeEvent, maxToolResultChars: this.runtimeLimits.maxToolResultChars, concurrentTools: this.concurrentTools,
        temperature: modelCaps?.preferredTemperature ?? 0.2, reasoningEffort, hook, checkpointCallback, resumeCheckpoint,
        onProviderRequest: req => this.observeSessionOperation(sessionKey, req), onToolExecution: req => this.observeSessionOperation(sessionKey, req),
        sessionKey, signal, idempotencyKey,
        onToolEvent: async event => {
          const base = { toolCallId: event.toolCallId, toolName: event.toolName, occurredAt: event.occurredAt, outcome: event.outcome };
          const args = event.args ? boundedToolValue(redactSensitiveData(event.args), redactSensitiveText) as Record<string, unknown> : undefined;
          if (event.progress) await deliver({ ...base, type: 'tool_progress', progress: boundedToolValue(event.progress, redactSensitiveText) as Record<string, unknown> });
          else if (event.phase === 'running') await deliver({ ...base, type: 'tool_start', args: args ?? {} });
          else if (event.phase === 'settled') {
            const preview = buildToolPreview(event.result, event.toolCallId, redactSensitiveText);
            if (event.outcome === 'ok') await deliver({ ...base, type: 'tool_result', result: preview.text, preview });
            else await deliver({ ...base, type: 'tool_error', error: preview.text, preview });
            const r = event.result as { errorCode?: string; data?: { approvalId?: unknown } } | undefined;
            if (r && (r.errorCode === 'APPROVAL_REQUIRED' || r.errorCode === 'APPROVAL_PENDING') && r.data?.approvalId) {
              await deliver({ type: 'message_parts', operations: [{ type: 'run.status', phase: 'approval' }] });
            }
          } else await deliver({ ...base, type: 'tool_state', phase: event.phase, ...(args ? { args } : {}) });
        },
      }).catch(async error => {
        if (!signal?.aborted || !(error === signal.reason || (error instanceof RuntimeError && ['USER_CANCELLED', 'RUN_DEADLINE'].includes(error.code)))) throw error;
        const cancelled = cancellationError(signal);
        const stopReason = cancelled.code === 'RUN_DEADLINE' ? 'timed_out' as const : 'cancelled' as const;
        const resolution = { kind: stopReason, reasonCode: cancelled.code, retryable: false, safePartialContent: streamHolder.safeContent ?? streamHolder.text };
        const cp = session.metadata.runtime_checkpoint;
        const counters = cp?.runtime_state_v1 as { usage?: Record<string, number> } | undefined;
        if (cp) {
          const { reasonCode: _reason, ...stream } = streamHolder.resetSnapshot ?? { reasonCode: '' };
          await checkpointCallback({
            ...cp, ...(streamHolder.resetSnapshot ? { stream_state_v1: stream } : {}),
            ...(cp.phase === 'final_response' ? { phase: 'stream_reset', assistantMessage: undefined, assistant_message: undefined } : {}),
            terminal_resolution: resolution,
          });
        }
        return { stopReason, finalContent: null, usage: counters?.usage, error: cancelled.message, resolution };
      });

      if (discoveryFailure !== undefined) throw discoveryFailure;
      const active = this.activeRuns.get(runId);
      if (active) active.acceptingSteers = false;

      const stopReason = result.stopReason === 'cancelled' && signal?.reason?.message === 'CHAT_TIMED_OUT' ? 'timed_out' : result.stopReason;
      if (stopReason === 'timed_out' && result.stopReason === 'cancelled') result.resolution = { ...result.resolution, kind: 'timed_out', reasonCode: 'RUN_DEADLINE', retryable: false };
      const cleanContent = stopReason === 'completed' ? (result.finalContent ?? '') : (result.resolution?.safePartialContent ?? streamHolder.safeContent ?? streamHolder.text);
      streamHolder.safeContent = cleanContent;
      const thinkingContent = thinkingHolder.text || undefined;
      const displayContent = thinkingContent ? `<think>${thinkingContent}</think>\n\n${cleanContent}` : cleanContent;

      const prevMsgs = [...session.messages], prevCp = session.metadata.runtime_checkpoint;
      const finalMeta = { id: `run_${runId}_assistant`, runId, turnId: userFactId, role: 'assistant' as const, content: displayContent, source: 'fact' as const, replayModel: modelId };
      if (_actor && (result.usage || ('lastPromptTokens' in result && result.lastPromptTokens !== undefined))) {
        const lastPromptTokens = 'lastPromptTokens' in result ? result.lastPromptTokens : undefined;
        try {
          await chatDatabaseService.recordSessionUsage(_actor, sessionKey, {
            inputTokens: result.usage?.prompt_tokens,
            outputTokens: result.usage?.completion_tokens,
            cachedTokens: result.usage?.cached_tokens,
            lastPromptTokens,
            contextTokens: modelCaps?.contextWindowTokens,
          });
        } catch { /* non-fatal usage telemetry failure */ }
      }
      if (displayContent && !_actor) {
        const doc = projection.finalDocument(finalMeta, stopReason !== 'completed');
        session.addMessage('assistant', displayContent, { ...(thinkingContent ? { reasoning_content: thinkingContent } : {}), ...finalMeta, messageParts: doc, metadata: { stopReason } });
      }
      if (!_actor && stopReason === 'completed' && session.metadata && 'runtime_checkpoint' in session.metadata) delete session.metadata.runtime_checkpoint;
      if (!_actor) {
        try { await this.sessionManager.save(session); }
        catch (error) { session.messages = prevMsgs; session.metadata.runtime_checkpoint = prevCp; throw error; }
      }

      terminalEmitted = true;
      let messageParts = projection.finalDocument(finalMeta, stopReason !== 'completed');
      if (!_actor && displayContent) messageParts = persistedMessageParts({ ...finalMeta, messageParts, metadata: { stopReason } }, 'checkpoint').messageParts!;
      const terminalContent = { finalContent: cleanContent, thinkingContent, stopReason, resolution: result.resolution, messageParts };
      if (stopReason === 'completed') await deliver({ type: 'complete', ...terminalContent });
      else if (stopReason === 'cancelled') await deliver({ type: 'cancelled', ...terminalContent });
      else await deliver({ type: 'error', error: result.error || `Agent run ended: ${stopReason}`, ...terminalContent });
      return { finalContent: cleanContent, thinkingContent, usage: result.usage, stopReason, resolution: result.resolution };
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      const anchor = (session.metadata.runtime_checkpoint?.stream_state_v1 as import('@slide/agent-core').StreamSnapshot | undefined)?.anchor;
      streamHolder.text = streamHolder.safeContent = anchor?.text ?? '';
      thinkingHolder.text = anchor?.reasoning ?? '';
      this.displayStreams.end(sessionKey, runId);
      if (!terminalEmitted) {
        await deliver({ type: 'error', error: errorMessage, stopReason: 'error', finalContent: streamHolder.safeContent ?? streamHolder.text, thinkingContent: thinkingHolder.text || undefined });
      }
      throw err;
    } finally { this.displayStreams.end(sessionKey, runId); }
  }

  async compactSession(actor: ActorContext, sessionKey: string, instructions?: string): Promise<SessionCompactionResult> {
    this.lifecycle.signal.throwIfAborted();
    assertChatCredential(actor);
    const key = chatSessionId(sessionKey);
    await chatDatabaseService.authorizeSession(actor, key, 'append');
    const assertIdle = () => {
      if ([...this.activeRuns.values()].some(r => r.actorId === actor.userId && r.sessionId === key && !r.controller.signal.aborted)) {
        throw Object.assign(new Error('SESSION_BUSY'), { code: 'SESSION_BUSY' });
      }
    };
    assertIdle();
    return this.observeOperation(this.withSessionLock(key, async () => {
      await chatDatabaseService.authorizeSession(actor, key, 'append');
      assertIdle();
      const allowPlaintextCredentials = await this.resolveAllowPlaintextCredentials(actor);
      const sanitizeOpts: PersistedSanitizeOptions | undefined = allowPlaintextCredentials
        ? { preservePlaintextToolCallArgs: true, preserveCompactionCredentials: true }
        : undefined;
      const sessMeta = await chatDatabaseService.getSessionMetadata(actor, key, 'append');
      const page = await canonicalStore.getPage(actor, key, 1000, undefined, sanitizeOpts);
      const session = new Session(`db:${actor.userId}:${key}`);
      session.messages = [];
      session.appendFacts(page.messages);
      const applied = applySessionCompaction(session.messages, page.nextBefore !== null, sessMeta, allowPlaintextCredentials);
      const prior = applied.compaction;
      const nonSystemAfterCursor = applied.messages.filter(m => m.role !== 'system' && m.source !== 'derived');
      if (nonSystemAfterCursor.length < 2 || !nonSystemAfterCursor.some(m => m.role === 'assistant' || m.role === 'tool')) {
        return { ok: true, compacted: false, reason: 'too_short', ...(prior ? { generation: prior.generation } : {}) };
      }

      const sessionModel = typeof sessMeta?.model === 'string' && sessMeta.model.trim() ? sessMeta.model.trim() : undefined;
      const rawProvider = sessionModel && this.providerForModel
        ? await this.providerForModel(sessionModel)
        : this.providerForPurpose ? await this.providerForPurpose('chat') : this.provider;
      const provider = guardedChatProvider(rawProvider);
      const modelId = provider.getDefaultModel();
      const modelCaps = provider.getModelCapabilities?.(modelId);
      const effectiveMaxTokens = modelCaps?.contextWindowTokens
        ? Math.min(
          32_768,
          modelCaps.maxOutputTokens ?? modelCaps.preferredOutputTokens ?? 16_384,
          Math.max(1024, modelCaps.contextWindowTokens - 1025),
        )
        : undefined;
      const compactTools = this.toolsForActor
        ? await this.toolsForActor(actor)
        : new ToolRegistry();
      const systemPrompt = await this.contextBuilder.buildSystemPrompt();
      const raw: Message[] = [
        { role: 'system', content: systemPrompt, source: 'runtime', contextAuthority: 'policy' },
        ...(applied.messages as Message[]),
      ];
      const spec = {
        initialMessages: raw,
        tools: compactTools,
        model: modelId,
        maxIterations: 2,
        maxToolResultChars: this.runtimeLimits.maxToolResultChars,
        ...(effectiveMaxTokens !== undefined ? { maxTokens: effectiveMaxTokens } : {}),
        ...(modelCaps?.contextWindowTokens ? { contextWindowTokens: modelCaps.contextWindowTokens } : {}),
        contextPolicy: {
          compactionMode: 'cache-friendly' as const,
          tokenMeter: 'anchored' as const,
          dynamicOutputCap: true,
          preservePlaintextCredentials: allowPlaintextCredentials,
        },
        hook: {
          wantsStreaming: () => true, beforeIteration: async () => {}, onStream: async () => {}, onStreamEnd: async () => {},
          beforeExecuteTools: async () => {}, emitReasoning: async () => {}, emitReasoningEnd: async () => {},
          afterIteration: async () => {}, finalizeContent: (_ctx: AgentHookContext, content: string | null) => content,
        },
        checkpointCallback: async () => {},
        signal: this.lifecycle.signal,
      };
      const manager = new ContextManager(spec, provider);
      const compactStartedAt = Date.now();
      const tokensBefore = manager.tokens(manager.project(raw, [], manager.inputBudget, false));
      let savedCompaction: SessionCompactionV1 | undefined;
      await autoCompact(
        manager, raw, provider, new RecoveryPolicy(), new RapidRefill(undefined, 5),
        async record => {
          if (!record || record.schemaVersion !== 2 || !record.markdown) return;
          const cursorFact = [...raw.slice(0, record.sourceEnd)].reverse().find(m =>
            (!m.source || m.source === 'fact') && (Boolean(m.id) || Boolean(m.tool_call_id)));
          const hint: CompactionCursorHint | undefined = cursorFact
            ? {
              ...(cursorFact.id ? { id: cursorFact.id } : {}),
              ...(cursorFact.tool_call_id ? { toolCallId: cursorFact.tool_call_id } : {}),
              role: cursorFact.role,
              hash: compactionEntryHash(cursorFact),
            }
            : undefined;
          const cursor = resolveCompactionCursor(session.messages, hint, record.originalSourceIds);
          if (!cursor) throw new Error('COMPACTION_CURSOR_UNAVAILABLE');
          const persistedSummary = allowPlaintextCredentials ? record.markdown : redactSensitiveText(record.markdown);
          const candidate: SessionCompactionV1 = {
            schemaVersion: 1,
            format: 'markdown',
            summary: persistedSummary,
            cursorMessageId: cursor.cursorMessageId,
            cursorMessageHash: cursor.cursorMessageHash,
            generation: Math.max((prior?.generation ?? 0) + 1, record.generation ?? 1),
            kind: record.kind === 'deterministic-fallback' ? 'deterministic-fallback' : 'llm',
            updatedAt: Date.now(),
            tokensBefore,
            model: modelId,
            ...(allowPlaintextCredentials ? { preservedPlaintextCredentials: true } : {}),
          };
          savedCompaction = candidate;
        },
        true,
        [],
        {
          customInstructions: instructions,
          allowDeterministicFallback: true,
          includeAll: true,
          preservePlaintextCredentials: allowPlaintextCredentials,
        },
      );
      if (!savedCompaction) {
        return { ok: true, compacted: false, reason: 'already_compacted', ...(prior ? { generation: prior.generation } : {}) };
      }
      const tokensAfter = manager.tokens(manager.project(raw, [], manager.inputBudget, false));
      const finalCompaction: SessionCompactionV1 = { ...savedCompaction, tokensAfter };
      await chatDatabaseService.saveSessionCompaction(actor, key, finalCompaction);
      recordRuntimeEvent({
        schemaVersion: 1,
        runId: randomUUID(),
        turnId: randomUUID(),
        sequence: 1,
        type: 'compact.saved',
        compaction: {
          trigger: 'manual',
          kind: finalCompaction.kind,
          durationMs: Math.max(0, Date.now() - compactStartedAt),
          tokensBefore,
          tokensAfter,
          generation: finalCompaction.generation,
        },
        modelStep: 1,
        providerAttempts: 1,
        toolCalls: 0,
        recoveryCount: 0,
        inputTokens: tokensBefore,
        cachedInputTokens: 0,
        outputTokens: 0,
        unknownRequests: 0,
        reservedTokens: 0,
      });
      try {
        await chatDatabaseService.recordSessionUsage(actor, key, {
          lastPromptTokens: tokensAfter,
          contextTokens: modelCaps?.contextWindowTokens,
        });
      } catch { /* non-fatal context meter update */ }
      return {
        ok: true,
        compacted: true,
        kind: finalCompaction.kind,
        generation: finalCompaction.generation,
        tokensBefore,
        tokensAfter,
        ...(allowPlaintextCredentials ? {} : { summaryPreview: sliceHeadTailCodePoints(redactSensitiveText(finalCompaction.summary), 240) }),
      };
    }));
  }

  async invoke(sessionKey: string, message: string, systemPrompt?: string, options?: InvokeOptions): Promise<InvokeResult> {
    this.lifecycle.signal.throwIfAborted();
    const signal = options?.signal ? AbortSignal.any([options.signal, this.lifecycle.signal]) : this.lifecycle.signal;
    return withoutChatExecution(() => this.observeOperation(this.withSessionLock(sessionKey, () => {
      signal.throwIfAborted();
      return this.runInvoke(sessionKey, message, systemPrompt, { ...options, signal });
    })));
  }

  private async runInvoke(sessionKey: string, message: string, systemPrompt?: string, options?: InvokeOptions): Promise<InvokeResult> {
    options?.signal?.throwIfAborted();
    const session = this.sessionManager.getOrCreate(sessionKey);
    const messages: Message[] = !systemPrompt && this.contextBuilder
      ? await this.contextBuilder.buildMessages([], message) as Message[]
      : [{ role: 'system', content: systemPrompt ?? this.systemPrompt }, { role: 'user', content: message }];
    const invokeRunId = options?.runtimeRunId ?? randomUUID();
    session.addMessage('user', message, { runId: invokeRunId, turnId: invokeRunId });

    const thinkingHolder = { text: '' };
    const toolCalls: Array<{ name: string; args: any; result?: string; status: string }> = [];
    const invokeHook: AgentHook = {
      wantsStreaming: () => false, beforeIteration: async () => {},
      onCandidateRejected: async ctx => { thinkingHolder.text = ctx.streamReset?.anchor?.reasoning ?? ''; },
      onStream: async (_ctx: any, delta: string) => { thinkingHolder.text += delta; }, onStreamEnd: async () => {},
      beforeExecuteTools: async (ctx: any) => { for (const tc of ctx.toolCalls) toolCalls.push({ name: tc.name, args: tc.arguments, status: 'running' }); },
      afterIteration: async (ctx: any) => {
        for (const te of ctx.toolEvents) {
          const existing = toolCalls.find(t => t.name === te.name && t.status === 'running');
          if (existing) { existing.status = te.status || 'ok'; existing.result = (typeof te.detail === 'string' ? te.detail : JSON.stringify(te.detail)).slice(0, 500); }
        }
      },
      emitReasoning: async (text: string | null) => { if (text) thinkingHolder.text += text; }, emitReasoningEnd: async () => {},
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
      const provider = options?.beforeProviderRequest ? guardedAnalysisProvider(selectedProvider, options.beforeProviderRequest, controller.signal, options.recordAnalysisExecution) : selectedProvider;
      const runner = this.providerForPurpose || options?.beforeProviderRequest ? new AgentRunner(guardedChatProvider(provider)) : this.runner;
      const result = await runner.run({
        initialMessages: messages, tools: new ToolRegistry(), model: provider.getDefaultModel(), ...runtimeSpec(policy),
        onRuntimeEvent: recordRuntimeEvent, maxToolResultChars: 20000, temperature: 0.0, hook: invokeHook as any, runtimeRunId: invokeRunId,
        checkpointCallback: async payload => {
          const cp = sanitizePersistedCheckpoint({ ...payload, canonical_run_id: invokeRunId, canonical_turn_id: invokeRunId });
          session.appendFacts(checkpointFacts(cp, invokeRunId).filter(m => m.role === 'tool' || m.tool_calls?.length).map(entry => sanitizePersistedToolEntry(entry)));
          session.metadata.runtime_checkpoint = cp;
          await this.sessionManager.save(session);
        },
        signal: controller.signal, onProviderRequest: req => this.observeSessionOperation(sessionKey, req), onToolExecution: req => this.observeSessionOperation(sessionKey, req),
      });
      await options?.recordAnalysisExecution?.({ kind: 'finalized' });

      const finalContent = thinkingHolder.text ? `<think>${thinkingHolder.text}</think>\n\n${result.finalContent || ''}` : (result.finalContent || '');
      if (finalContent && result.stopReason === 'completed') session.addMessage('assistant', finalContent, { id: `run_${invokeRunId}_assistant`, runId: invokeRunId, turnId: invokeRunId });
      if (result.stopReason === 'completed') delete session.metadata.runtime_checkpoint;
      const oneShotBg = result.stopReason === 'completed' && !session.metadata.runtime_checkpoint && !(this.sessionSubscribers.get(sessionKey)?.size) && Boolean(options?.purpose && ONE_SHOT_BG_PURPOSES.has(options.purpose));
      if (oneShotBg && typeof this.sessionManager.deleteSession === 'function') await this.sessionManager.deleteSession(sessionKey);
      else await this.sessionManager.save(session);

      const subs = this.sessionSubscribers.get(sessionKey);
      if (subs?.size && (finalContent || result.stopReason !== 'completed')) {
        const msg = JSON.stringify(result.stopReason === 'completed'
          ? { type: 'complete', sessionKey, finalContent, stopReason: result.stopReason, resolution: result.resolution }
          : { type: 'error', sessionKey, finalContent, stopReason: result.stopReason, resolution: result.resolution, error: result.error || result.resolution?.reasonCode || result.stopReason });
        for (const ws of subs) { try { this.socketWriter.send(ws, msg); } catch { /* disconnected */ } }
      }
      return {
        content: finalContent, resolution: result.resolution, usage: result.usage, toolEvents: result.toolEvents, stopReason: result.stopReason,
        error: controller.signal.aborted ? String(controller.signal.reason?.message ?? 'Cancelled') : result.error,
        iterationCount: result.messages ? Math.ceil(result.messages.length / 2) : 0,
      };
    } catch (err) {
      console.error(`[DirectAdapter] invoke() failed for session ${sessionKey}:`, err instanceof Error ? err.message : String(err));
      try { await this.sessionManager.save(session); } catch { /* best-effort */ }
      throw err;
    } finally { clearTimeout(timeout); options?.signal?.removeEventListener('abort', cancel); }
  }

  listTools(): ToolSchema[] { return this.registry.getDefinitions(); }

  capabilities(): AgentCapabilities {
    const model = this.provider.getDefaultModel();
    const profile = this.provider.getModelCapabilities?.(model);
    return {
      streaming: true, toolCalling: profile?.supportsTools ?? true,
      maxContextTokens: resolveContextConfig({ model }, this.provider).contextWindowTokens, supportsCustomSystemPrompt: true,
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

  setProvider(newProvider: import('@slide/agent-core').LLMProvider): void {
    this.provider = newProvider;
    this.runner.setProvider(guardedChatProvider(newProvider));
    console.log('[DirectAdapter] Provider reloaded');
  }

  async dispose(): Promise<void> {
    if (this.disposing) return this.disposing;
    this.lifecycle.abort(new Error('PLATFORM_UNAVAILABLE'));
    this.disposing = (async () => {
      this.displayStreams.dispose(); this.investigationWatches.dispose();
      for (const run of this.activeRuns.values()) run.controller.abort(this.lifecycle.signal.reason);
      const server = this.wsServer;
      const closed = server ? new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) : Promise.resolve();
      for (const ws of server?.clients ?? []) {
        if (ws.readyState === WebSocket.OPEN) ws.close(1012, 'Service restart');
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
      if (this.retiredMemoryCloses.size > 0) await Promise.allSettled([...this.retiredMemoryCloses]);
      await closed; this.wsServer = null;
    })();
    return this.disposing;
  }
}
