import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { StreamBoundary, type StreamSnapshot } from './stream-boundary.js';
import { progressValue, rememberEvidence } from './progress-evidence.js';
import { currentTime, projectContextBlocks, runtimeBlock } from '../context-block.js';
import { fitOutputCap, stepDownReasoningEffort } from '../model-context.js';
import { runtimeEvents, type CompactionTelemetry } from './events.js';
import { consumedTokens, assertRequestBudget, assertTokenBudget, assertToolBudget, withBudgetContext, planRequestBudget } from './budget.js';
import type { AgentHookContext, AgentRunResult, AgentRunSpec, LLMProvider, LLMResponse, Message, ToolCallRequest } from "../types.js";
import { ModelStep, TimeoutError } from "./model-step.js";
import { ToolExecutor, executeTools, resetToolLoopGuard } from "./tool-executor.js";
import { emitCheckpoint } from "./checkpoint.js";
import { responseHash } from "./summary-receipt.js";
import { createTurnState, transition } from "./turn-state.js";
import { ContextManager, DEFAULT_PRUNE_LEVELS, compactionEntryHash, ensureNonemptyToolResult } from './context-manager.js';
import { autoCompact, validateSummaryRecord } from './auto-compact.js';
import { RapidRefill } from './rapid-refill.js';
import { AnomalyGuard } from "./anomaly-guard.js";
import { CompletionSupervisor } from "./supervisor.js";
import { RecoveryPolicy, RuntimeError, runtimeError, cancellationError, backoff, exponentialJitterBackoffMs } from './recovery-policy.js';
import { OutputContinuation } from './output-continuation.js';
import { ToolRegistry } from '../tool-registry.js';

const progressKey = randomBytes(32);
const progressKeyId = randomUUID();
const DEFAULT_ERROR_MESSAGE = "Sorry, I encountered an error calling the AI model.";
const PERSISTED_MODEL_ERROR_PLACEHOLDER = "[Assistant reply unavailable due to model error.]";
const MAX_INJECTIONS_PER_TURN = 3;
const MAX_INJECTION_CYCLES = 5;
const EMPTY_FINAL_RESPONSE_MESSAGE = "[No response — task may have completed.]";
const BUDGET_RECOVERY_CODES = ['CONTEXT_UNRECOVERABLE', 'TOKEN_BUDGET', 'MAX_PROVIDER_ATTEMPTS'];

export class TurnLoop {
  constructor(private readonly getProvider: () => LLMProvider, private readonly executor: Pick<ToolExecutor, "runTool">) {}

  async run(spec: AgentRunSpec): Promise<AgentRunResult> {
    const boundary = new StreamBoundary(spec.resumeCheckpoint?.stream_state_v1);
    if (spec.resumeCheckpoint?.stream_state_v1 && !spec.resumeCheckpoint.terminal_resolution) boundary.state.discardedBytesIncomplete = true;
    const originalHook = spec.hook;
    let currentContext: AgentHookContext | undefined;
    let finalCandidate: Message | undefined;
    let stepStartedAt = 0, firstOutputAt: number | undefined, lastTtftMs: number | undefined;
    let pendingCompactionTelemetry: CompactionTelemetry | undefined;
    const markFirstOutput = () => { if (stepStartedAt > 0 && firstOutputAt === undefined) firstOutputAt = Date.now(); };
    const hook = {
      ...originalHook,
      wantsStreaming: () => originalHook.wantsStreaming(),
      beforeIteration: (ctx: AgentHookContext) => originalHook.beforeIteration(ctx),
      onStream: (ctx: AgentHookContext, delta: string, signal?: AbortSignal) => { markFirstOutput(); boundary.state.sequence++; return originalHook.onStream(ctx, delta, signal); },
      onStreamEnd: (ctx: AgentHookContext, resuming: boolean) => originalHook.onStreamEnd(ctx, resuming),
      ...(originalHook.onToolInput ? { onToolInput: (ctx: AgentHookContext, delta: Record<string, unknown>, signal?: AbortSignal) => { markFirstOutput(); boundary.state.sequence++; return originalHook.onToolInput!(ctx, delta, signal); } } : {}),
      beforeExecuteTools: (ctx: AgentHookContext) => originalHook.beforeExecuteTools(ctx),
      afterIteration: (ctx: AgentHookContext) => originalHook.afterIteration(ctx),
      finalizeContent: (ctx: AgentHookContext, content: string | null) => originalHook.finalizeContent(ctx, content),
      emitReasoning: async (text: string | null, signal?: AbortSignal) => {
        if (text) {
          markFirstOutput();
          boundary.state.sequence++; boundary.reasoning += text;
          if (currentContext?.provisionalBytes && !currentContext.streamedReasoning) currentContext.provisionalBytes.reasoning += Buffer.byteLength(text);
        }
        await originalHook.emitReasoning(text, signal);
      },
      emitReasoningEnd: () => originalHook.emitReasoningEnd(),
      onCandidateRejected: async (ctx: AgentHookContext, safe: string, reason: string) => {
        boundary.reset(ctx, reason);
        emit('stream.reset', undefined, { anchorId: boundary.state.anchor?.checkpointId, sourceRequestId: ctx.sourceRequestId, discardedBytes: boundary.state.discardedBytes });
        await originalHook.onCandidateRejected?.(ctx, boundary.state.anchor?.text ?? safe, reason);
      },
    };
    const recovery = new RecoveryPolicy(spec.resumeCheckpoint?.runtime_state_v1, spec.recoveryLimits);
    const emit = runtimeEvents(spec, recovery.state);
    if (typeof spec.resumeCheckpoint?.runtime_deadline_at === 'number') recovery.state.deadlineAt = spec.resumeCheckpoint.runtime_deadline_at;
    if (spec.budgetLimits) recovery.state.progressRunId ??= randomUUID();
    const runProgressKey = createHmac('sha256', progressKey).update(recovery.state.progressRunId ?? '').digest();
    const comparableEvidence = recovery.state.progressKeyId === progressKeyId;
    const evidence = new Set(comparableEvidence ? recovery.state.progressEvidence ?? [] : []);
    let needsProgressBaseline = !comparableEvidence && (recovery.state.progressEvidence?.length ?? 0) > 0;
    let candidateEvidence = comparableEvidence ? recovery.state.progressCandidate : undefined;
    let needsCandidateBaseline = !comparableEvidence && recovery.state.progressCandidate !== undefined;
    const cacheFriendly = spec.contextPolicy?.compactionMode === 'cache-friendly';
    const continuation = new OutputContinuation(typeof spec.resumeCheckpoint?.continuation_content === 'string' ? spec.resumeCheckpoint.continuation_content : '');
    const compact = new RapidRefill(spec.resumeCheckpoint?.context_state_v1, cacheFriendly ? 5 : 3);
    let manager: ContextManager | undefined, forceCompact = false, pressureCompactFailures = 0, overflowRetries = 0, lastPromptTokens: number | undefined, checkpoint = spec.resumeCheckpoint ?? {};
    let retryReasoningEffort: string | undefined, retryMaxTokens: number | undefined, reasoningExhaustionCount = 0;
    const saveCheckpoint = spec.checkpointCallback;

    spec = {
      ...spec,
      checkpointCallback: async payload => {
        const next: Record<string, unknown> = {
          ...checkpoint, context_state_v1: compact.snapshot(), ...payload,
          ...(manager?.lastEstimate ? { context_estimate_v1: structuredClone(manager.lastEstimate), context_config_v1: { ...manager.contextConfig } } : {}),
          runtime_state_v1: recovery.snapshot(), continuation_content: continuation.content,
        };
        if ('assistantMessage' in payload) { delete next.assistant_message; next.messages_restored = false; }
        if ('completedToolResults' in payload) delete next.completed_tool_results;
        if ('pendingToolCalls' in payload) delete next.pending_tool_calls;
        const checkpointId = randomUUID();
        const mayCommit = payload.phase === 'tools_completed' || (continuation.content.length > 0 && continuation.content !== String(checkpoint.continuation_content ?? ''));
        const anchor = saveCheckpoint && (mayCommit || !boundary.state.anchor)
          ? boundary.proposedAnchor(checkpointId, safeContent + continuation.content,
            [next.assistantMessage, ...(next.completedToolResults as Message[] ?? [])].flatMap(m => (m as Message)?.id ? [(m as Message).id!] : []))
          : boundary.state.anchor;
        next.checkpoint_id = checkpointId;
        next.stream_state_v1 = boundary.snapshot(anchor);
        await saveCheckpoint?.(next);
        if (saveCheckpoint) {
          boundary.state.anchor = anchor;
          if (mayCommit && currentContext) currentContext.provisionalBytes = { text: 0, reasoning: 0, tool: 0 };
        }
        if ('context_summary_v1' in payload && spec.signal?.aborted) throw cancellationError(spec.signal);
        boundary.state.sequence = Math.max(boundary.state.sequence, (next.stream_state_v1 as StreamSnapshot).sequence);
        checkpoint = next;
        if (saveCheckpoint && payload.phase === 'tools_completed') {
          for (const m of next.completedToolResults as Message[] ?? []) {
            if (m.tool_call_id && m.name) await spec.onToolEvent?.({ toolCallId: m.tool_call_id, toolName: m.name, phase: 'persisted', occurredAt: Date.now() });
          }
        }
        if ('context_summary_v1' in payload) {
          emit('compact.saved', undefined, pendingCompactionTelemetry ? { compaction: pendingCompactionTelemetry } : undefined);
          pendingCompactionTelemetry = undefined;
        }
      },
    };

    const persistCounters = () => emitCheckpoint(spec, {});
    const supervisor = new CompletionSupervisor(), supervisorMode = spec.supervisorMode ?? 'enforce', progress = new AnomalyGuard();
    const savedRepair = spec.resumeCheckpoint?.final_repair_v1 as { attempts?: unknown; forceAnswerOnly?: unknown; repairPrompt?: unknown } | undefined;
    let toolEpoch = 0, responseReady = false, progressEpoch = 0;
    let finalRepairAttempts = typeof savedRepair?.attempts === 'number' && Number.isSafeInteger(savedRepair.attempts) && savedRepair.attempts >= 0 ? savedRepair.attempts : 0;
    let forceAnswerOnly = savedRepair?.forceAnswerOnly === true;
    let reminder: string | undefined = spec.resumeCheckpoint?.phase === 'repair_final_response' && typeof savedRepair?.repairPrompt === 'string' && savedRepair.repairPrompt.trim() ? savedRepair.repairPrompt : undefined;
    let safeContent = boundary.state.anchor?.text ?? '';
    if (continuation.content && safeContent.endsWith(continuation.content)) safeContent = safeContent.slice(0, -continuation.content.length);
    const currentRequest = (messages: Message[]) => {
      const latest = [...messages].reverse().find(m => m.role === 'user');
      return typeof latest?.content === 'string' ? latest.content : '';
    };
    let request = currentRequest(spec.initialMessages);
    let state = createTurnState(spec.initialMessages.filter(m => m.source !== 'runtime' || (m.role === 'system' && m.contextAuthority === 'policy')));
    const pendingTools = spec.resumeCheckpoint?.pendingToolCalls ?? spec.resumeCheckpoint?.pending_tool_calls;
    if (Array.isArray(pendingTools) && pendingTools.length) {
      const error = new RuntimeError('TOOL_SETTLEMENT_UNKNOWN', 'Interrupted tool intent requires reconciliation', 'tool');
      return { ...state, stopReason: 'tool_error', error: error.message, runtimeError: error, resolution: { kind: 'failed', reasonCode: error.code, retryable: false, safePartialContent: '' }, runtimeState: recovery.snapshot() };
    }
    state.usage = { ...state.usage, ...recovery.state.usage };
    const stopForBudget = (cause: unknown) => {
      const error = cause as RuntimeError;
      state.runtimeError = error; state.error = error.message; state.stopReason = 'error'; state.finalContent = safeContent + continuation.content;
      state.resolution = { kind: 'partial', reasonCode: error.code, retryable: false, safePartialContent: state.finalContent };
    };
    const drainAndTrackProgress = async (assistantMessage: Message | null, phase: string, iter?: number) => {
      const [drained, cycles] = await tryDrainInjections(spec, state.messages, assistantMessage, state.injectionCycles, phase, iter);
      state.injectionCycles = cycles;
      if (drained) {
        state.hadInjections = true; progressEpoch++; request = currentRequest(state.messages);
        resetToolLoopGuard(state.externalLookupCounts);
        if (spec.budgetLimits) { recovery.state.noProgressSteps = 0; await persistCounters(); }
      }
      return drained;
    };

    let cycleStarted: number | undefined, providerElapsed = 0;
    for (let iteration = recovery.state.modelSteps; iteration < spec.maxIterations; iteration++) {
      if (spec.signal?.aborted) { state.stopReason = 'cancelled'; state.error = 'Cancelled'; break; }
      if (cycleStarted !== undefined && recovery.state.deadlineAt !== undefined) {
        recovery.state.timing = {
          cycleMs: Math.max(recovery.state.timing?.cycleMs ?? 0, Math.max(0, Date.now() - cycleStarted)),
          providerMs: Math.max(recovery.state.timing?.providerMs ?? 0, providerElapsed),
        };
      }
      cycleStarted = Date.now(); providerElapsed = 0;
      if (recovery.state.modelSteps + (recovery.state.delegated?.modelSteps ?? 0) >= spec.maxIterations) break;
      if (spec.budgetLimits && (recovery.state.noProgressSteps ?? 0) >= spec.budgetLimits.maxNoProgressSteps) {
        stopForBudget(new RuntimeError('NO_PROGRESS', 'No material progress within the progress budget')); break;
      }
      state = transition(state, "model_running");
      const remainingBudget = () => ({
        tools: spec.budgetLimits ? Math.max(0, spec.budgetLimits.maxToolCalls - recovery.state.toolCalls - (recovery.state.delegated?.toolCalls ?? 0)) : undefined,
        attempts: spec.budgetLimits ? Math.max(0, spec.budgetLimits.maxProviderAttempts - recovery.state.providerAttempts - (recovery.state.delegated?.providerAttempts ?? 0)) : undefined,
        tokens: spec.budgetLimits ? Math.max(0, spec.budgetLimits.maxTotalTokens - consumedTokens(recovery.state)) : undefined,
      });
      const timeToClose = () => recovery.state.deadlineAt !== undefined && !!recovery.state.timing?.cycleMs && recovery.state.deadlineAt - Date.now() <= 2 * recovery.state.timing.cycleMs;
      const isAnswerOnly = () => { const left = remainingBudget(); return forceAnswerOnly || timeToClose() || left.tools === 0 || (left.attempts !== undefined && left.attempts <= 1); };
      let budgetAnswerOnly = false, messagesForModel: Message[];

      try {
        if (!manager) {
          manager = new ContextManager({ ...spec, checkpointCallback: saveCheckpoint }, this.getProvider());
          if (spec.resumeCheckpoint?.context_summary_v1) manager.summary = validateSummaryRecord(spec.resumeCheckpoint.context_summary_v1);
        }
        const requestSuffix = () => {
          const left = remainingBudget();
          const showBudget = Boolean(spec.budgetLimits) && (
            spec.contextPolicy?.budgetNoticeMode !== 'threshold'
            || isAnswerOnly()
            || budgetAnswerOnly
            || (left.tools !== undefined && left.tools <= 10)
            || (left.attempts !== undefined && left.attempts <= 5)
            || (left.tokens !== undefined && manager !== undefined && left.tokens <= manager.contextConfig.contextWindowTokens * 2)
          );
          return [...continuation.project([]), ...projectContextBlocks([
            runtimeBlock('runtime', currentTime(new Date(), cacheFriendly ? { bucketMinutes: 10 } : undefined)), ...(reminder ? [runtimeBlock('reminder', reminder)] : []),
            ...(showBudget ? [runtimeBlock('runtime', `Execution budget: remainingToolCalls=${left.tools}; remainingProviderAttempts=${left.attempts}; remainingTotalTokens=${left.tokens} (includes this request; summaries also consume attempts and tokens). ${isAnswerOnly() || budgetAnswerOnly ? 'No tools available for this request. Give the final answer from returned evidence, preserving uncertainty.' : 'Batch necessary reads; reserve capacity for summaries and the final answer.'}`)] : []),
          ])];
        };
        const projectRequest = (view: ContextManager, keepTokens = 0) => {
          const suffix = requestSuffix();
          const baseTokens = view.tokens([...view.project(state.messages, suffix, view.inputBudget, 'references'), ...suffix]);
          const balance = remainingBudget().tokens;
          const left = balance === undefined ? undefined : Math.max(0, balance - keepTokens);
          const limit = Math.min(view.inputBudget, left === undefined ? view.inputBudget : Math.max(baseTokens, left - view.contextConfig.maxTokens));
          const messages = [...view.project(state.messages, suffix, limit), ...suffix];
          view.assertFits(messages);
          return messages;
        };
        let finalFits = false;
        const tokensLeft = remainingBudget().tokens;
        if (!forceCompact && cacheFriendly) manager.maybeAdvancePruneEpoch(state.messages, requestSuffix());
        const compactNeeded = forceCompact || manager.shouldCompact(state.messages, requestSuffix());
        if (!forceCompact && (isAnswerOnly() || (compactNeeded && tokensLeft !== undefined && tokensLeft < manager.requestReservation()))) {
          const finalView = new ContextManager({ ...spec, tools: new ToolRegistry() }, this.getProvider());
          finalView.summary = manager.summary; budgetAnswerOnly = true;
          try {
            messagesForModel = projectRequest(finalView);
            assertRequestBudget(spec, recovery.state, planRequestBudget(finalView, messagesForModel, recovery.state).reservation);
            manager = finalView; finalFits = true;
          } catch (error) {
            budgetAnswerOnly = false;
            if (!(error instanceof RuntimeError) || !BUDGET_RECOVERY_CODES.includes(error.code)) throw error;
          }
        }
        if (!finalFits && compactNeeded) {
          const previousEnd = manager.summary?.sourceEnd ?? 0;
          const suffixNow = requestSuffix();
          const exceedsHardBudget = manager.tokens([...manager.project(state.messages, [], manager.inputBudget, false), ...suffixNow]) > manager.inputBudget;
          const elastic = cacheFriendly ? manager.elasticSplit(state.messages, msgs => [...msgs, ...suffixNow], { previousEnd, force: forceCompact || exceedsHardBudget }) : undefined;
          const splitEnd = elastic ? elastic.end : manager.split(state.messages).end;
          if (forceCompact || (splitEnd > previousEnd && (state.messages.slice(previousEnd, splitEnd).some(m => m.role === 'assistant' || m.role === 'tool') || exceedsHardBudget))) {
            try {
              const forceDet = cacheFriendly && overflowRetries >= 2;
              const allowFallback = cacheFriendly && (forceCompact || exceedsHardBudget || pressureCompactFailures >= 2);
              const compactTrigger: CompactionTelemetry['trigger'] = forceCompact ? 'overflow' : 'watermark';
              const compactStarted = Date.now();
              const compactTokensBefore = manager.tokens([...manager.project(state.messages, [], manager.inputBudget, false), ...suffixNow]);
              await autoCompact(manager, state.messages, this.getProvider(), recovery, compact, async (record, compactState, receipt) => {
                const cursorFact = record && cacheFriendly
                  ? [...state.messages.slice(0, record.sourceEnd)].reverse().find(m =>
                    (!m.source || m.source === 'fact') && (Boolean(m.id) || Boolean(m.tool_call_id)))
                  : undefined;
                const cursorPayload = cursorFact
                  ? {
                    ...(cursorFact.id ? { id: cursorFact.id } : {}),
                    ...(cursorFact.tool_call_id ? { toolCallId: cursorFact.tool_call_id } : {}),
                    role: cursorFact.role,
                    hash: compactionEntryHash(cursorFact),
                  }
                  : undefined;
                if (record) {
                  let compactTokensAfter = compactTokensBefore;
                  try {
                    const previewMgr = new ContextManager({ ...spec, checkpointCallback: saveCheckpoint }, this.getProvider());
                    previewMgr.summary = record;
                    previewMgr.activePruneOptions = elastic && elastic.level > 0 ? elastic.pruneOptions : undefined;
                    compactTokensAfter = previewMgr.tokens([...previewMgr.project(state.messages, [], previewMgr.inputBudget, false), ...suffixNow]);
                  } catch { /* non-fatal telemetry estimate */ }
                  pendingCompactionTelemetry = {
                    trigger: compactTrigger,
                    kind: record.kind === 'deterministic-fallback' ? 'deterministic-fallback' : 'llm',
                    durationMs: Math.max(0, Date.now() - compactStarted),
                    tokensBefore: compactTokensBefore,
                    tokensAfter: compactTokensAfter,
                    ...(record.generation !== undefined ? { generation: record.generation } : {}),
                  };
                }
                await emitCheckpoint(spec, {
                  ...(receipt ? { context_request_v1: receipt } : {}),
                  ...(record ? { context_summary_v1: record } : {}),
                  ...(cursorPayload ? { context_summary_cursor_v1: cursorPayload } : {}),
                  ...(compactState ? { context_state_v1: compactState } : {}),
                });
              }, forceCompact, requestSuffix, cacheFriendly ? {
                allowDeterministicFallback: allowFallback,
                forceDeterministic: forceDet,
                pruneOptions: forceCompact ? DEFAULT_PRUNE_LEVELS[Math.min(3, overflowRetries)] : elastic?.pruneOptions,
                preservePlaintextCredentials: Boolean(spec.contextPolicy?.preservePlaintextCredentials),
              } : undefined);
              pendingCompactionTelemetry = undefined;
              pressureCompactFailures = 0;
              state.usage = { ...recovery.state.usage };
              lastPromptTokens = manager.tokens([...manager.project(state.messages, [], manager.inputBudget, false), ...requestSuffix()]);
            } catch (compactErr) {
              pendingCompactionTelemetry = undefined;
              state.usage = { ...recovery.state.usage };
              const fatalCompact = compactErr instanceof RuntimeError
                && ['USER_CANCELLED', 'RUN_DEADLINE', 'MAX_PROVIDER_ATTEMPTS', 'TOKEN_BUDGET'].includes(compactErr.code);
              if (cacheFriendly && !forceCompact && !fatalCompact && ++pressureCompactFailures < 3) {
                console.warn('[TurnLoop] proactive pressure compaction failed; continuing turn:', compactErr instanceof Error ? compactErr.message : String(compactErr));
              } else {
                throw compactErr;
              }
            }
          }
        }
        forceCompact = false;
        let jointMessages: Message[] | undefined;
        if (spec.budgetLimits && !budgetAnswerOnly && !isAnswerOnly()
          && remainingBudget().tokens! < manager.requestReservation() + manager.contextConfig.maxTokens
          && recovery.state.unknownRequests === 0 && recovery.state.reservedTokens === 0) {
          const answerView = new ContextManager({ ...spec, tools: new ToolRegistry() }, this.getProvider());
          answerView.summary = manager.summary; budgetAnswerOnly = true;
          try {
            const answer = projectRequest(answerView);
            assertRequestBudget(spec, recovery.state, planRequestBudget(answerView, answer, recovery.state).reservation);
            const suffix = requestSuffix();
            const futureMinimum = answerView.tokens([...answerView.project(state.messages, suffix, answerView.inputBudget, 'references'), ...suffix]) + 1;
            const balance = remainingBudget().tokens!;
            budgetAnswerOnly = false;
            let ordinary: Message[] | undefined;
            try { ordinary = projectRequest(manager, futureMinimum); }
            catch (error) { if (!(error instanceof RuntimeError) || !['CONTEXT_UNRECOVERABLE', 'TOKEN_BUDGET'].includes(error.code)) throw error; }
            if ((ordinary ? manager.tokens(ordinary) + 1 : Infinity) + futureMinimum > balance) {
              budgetAnswerOnly = true; manager = answerView; jointMessages = answer;
            } else jointMessages = ordinary!;
          } catch (error) {
            budgetAnswerOnly = false;
            if (!(error instanceof RuntimeError) || !BUDGET_RECOVERY_CODES.includes(error.code)) throw error;
          }
        }
        messagesForModel = jointMessages ?? projectRequest(manager);
      } catch (cause) {
        const error = cause instanceof RuntimeError ? cause : new RuntimeError('CONTEXT_GOVERNANCE_ERROR', 'Context governance failed');
        state.usage = { ...recovery.state.usage };
        if (error.code === 'MAX_PROVIDER_ATTEMPTS' || error.code === 'TOKEN_BUDGET') { stopForBudget(error); break; }
        state.runtimeError = error; state.error = error.message; state.finalContent = safeContent + continuation.content;
        state.stopReason = error.code === 'MODEL_REQUEST_TIMEOUT' || error.code === 'MODEL_IDLE_TIMEOUT' ? 'timed_out' : 'error';
        state.resolution = { kind: state.stopReason === 'timed_out' ? 'timed_out' : 'failed', reasonCode: error.code, retryable: false, safePartialContent: state.finalContent };
        break;
      }

      const context: AgentHookContext = {
        iteration, messages: messagesForModel, response: null, usage: {}, toolCalls: [], toolResults: [], toolEvents: [],
        streamedContent: false, streamedReasoning: false, finalContent: null, stopReason: null, error: null,
      };
      currentContext = context; reminder = undefined;
      let reservation: number, requestSpec: AgentRunSpec;
      try { ({ reservation, spec: requestSpec } = planRequestBudget(manager, messagesForModel, recovery.state)); }
      catch (error) { stopForBudget(error); break; }
      if (retryReasoningEffort !== undefined) requestSpec = { ...requestSpec, reasoningEffort: retryReasoningEffort };
      if (retryMaxTokens !== undefined) requestSpec = { ...requestSpec, maxTokens: retryMaxTokens };
      if (spec.contextPolicy?.dynamicOutputCap) {
        const estimatedInput = manager.tokens(messagesForModel);
        const fittedMax = fitOutputCap(requestSpec.maxTokens ?? manager.contextConfig.maxTokens, manager.contextConfig.contextWindowTokens, estimatedInput);
        if (fittedMax !== requestSpec.maxTokens) requestSpec = { ...requestSpec, maxTokens: fittedMax };
      }
      const answerOnly = isAnswerOnly() || budgetAnswerOnly;
      if (answerOnly) requestSpec = { ...requestSpec, tools: new ToolRegistry() };
      try { assertRequestBudget(spec, recovery.state, reservation); } catch (error) { stopForBudget(error); break; }
      boundary.begin(context);
      if (spec.budgetLimits) recovery.state.noProgressSteps = (recovery.state.noProgressSteps ?? 0) + 1;
      state.modelSteps++; state.providerAttempts++; recovery.state.modelSteps++; recovery.state.providerAttempts++;
      recovery.state.unknownRequests++; recovery.state.reservedTokens += reservation;
      emit('model.start'); await persistCounters();
      if (spec.signal?.aborted) { state.stopReason = 'cancelled'; break; }

      await hook.beforeIteration(context);
      try { manager.assertFits(messagesForModel); } catch (cause) {
        state.runtimeError = cause as RuntimeError; state.stopReason = 'error'; state.error = state.runtimeError.message;
        state.resolution = { kind: 'failed', reasonCode: state.runtimeError.code, retryable: false, safePartialContent: safeContent + continuation.content };
        break;
      }

      let response: LLMResponse;
      const providerStarted = Date.now();
      stepStartedAt = providerStarted;
      firstOutputAt = undefined;
      try { response = await new ModelStep(this.getProvider()).request(requestSpec, messagesForModel, hook, context, undefined, manager); }
      catch (e: unknown) {
        const isTimeout = e instanceof TimeoutError, errMsg = isTimeout ? e.message : (e instanceof Error ? e.message : String(e));
        response = {
          content: isTimeout ? errMsg : null, finishReason: "error", toolCalls: [], usage: {}, shouldExecuteTools: false, hasToolCalls: false,
          errorKind: isTimeout ? "timeout" : "provider_error", error: errMsg, runtimeError: runtimeError(e, recovery.state.providerAttempts),
        };
        if (!isTimeout) console.error("[AgentRunner] LLM request failed:", errMsg);
      }
      providerElapsed = Math.max(0, Date.now() - providerStarted);
      lastTtftMs = firstOutputAt !== undefined ? Math.max(0, firstOutputAt - providerStarted) : providerElapsed;
      stepStartedAt = 0;
      if (spec.signal?.aborted) { state.stopReason = 'cancelled'; state.error = 'Cancelled'; break; }
      const rawUsage = usageDict(response.usage);
      context.response = response; context.usage = { ...rawUsage }; context.toolCalls = [...response.toolCalls];
      accumulateUsage(state.usage, rawUsage); recovery.state.usage = { ...state.usage };
      if (!response.error && !response.errorKind && Number.isSafeInteger(rawUsage.prompt_tokens) && rawUsage.prompt_tokens > 0) {
        lastPromptTokens = rawUsage.prompt_tokens;
        manager.observeProviderUsage(messagesForModel, rawUsage);
      }
      if (Number.isFinite(rawUsage.prompt_tokens) && Number.isFinite(rawUsage.completion_tokens)) { recovery.state.unknownRequests--; recovery.state.reservedTokens -= reservation; }
      await persistCounters();
      if (spec.signal?.aborted) { state.stopReason = 'cancelled'; break; }
      try { assertTokenBudget(spec, recovery.state); } catch (error) { stopForBudget(error); break; }

      if (response.reasoningContent) {
        if (!context.streamedReasoning) await hook.emitReasoning(response.reasoningContent);
        await hook.emitReasoningEnd(); context.streamedReasoning = true;
      } else if (context.streamedReasoning) await hook.emitReasoningEnd();

      const replayOwner = { model: spec.model, provider: this.getProvider().getProviderIdentity?.() };
      if (!response.error && !response.errorKind && response.finishReason !== 'error' && response.finishReason !== 'length' && response.shouldExecuteTools && response.toolCalls.length > 0) {
        retryReasoningEffort = undefined; retryMaxTokens = undefined; reasoningExhaustionCount = 0;
        try {
          assertToolBudget(spec, recovery.state, response.toolCalls.length);
          if (answerOnly) throw new RuntimeError('MAX_PROVIDER_ATTEMPTS', 'Final answer request cannot admit another tool batch');
        } catch (error) {
          stopForBudget(error);
          const rejected = buildAssistantMessage(response.content || '', response.toolCalls, (response as any)._extra, replayOwner);
          rejected.id = context.messageId;
          await emitCheckpoint(spec, {
            phase: 'rejected_tool_batch', iteration, model: spec.model, assistantMessage: rejected,
            completedToolResults: [], pendingToolCalls: [], rejectedToolCalls: response.toolCalls.map(tcToOpenAI), terminal_resolution: state.resolution,
          });
          break;
        }
        state = transition(state, "tools_running");
        await spec.onRuntimePhase?.('tools');
        state.toolCalls += response.toolCalls.length; recovery.state.toolCalls += response.toolCalls.length;
        emit('tools.start'); context.toolCalls = [...response.toolCalls];
        if (hook.wantsStreaming()) await hook.onStreamEnd(context, true);

        const assistantMsg = buildAssistantMessage(response.content || "", response.toolCalls, (response as any)._extra, replayOwner);
        assistantMsg.id = context.messageId;
        if (continuation.content) { state.messages.push(buildAssistantMessage(continuation.content)); safeContent += continuation.content; continuation.clear(); }
        safeContent += response.content ?? '';
        state.messages.push(assistantMsg);
        for (const tc of response.toolCalls) state.toolsUsed.push(tc.name);

        await emitCheckpoint(spec, { phase: "awaiting_tools", iteration, model: spec.model, assistantMessage: assistantMsg, completedToolResults: [], pendingToolCalls: response.toolCalls.map(tcToOpenAI) });
        if (spec.signal?.aborted) { state.stopReason = 'cancelled'; break; }
        await hook.beforeExecuteTools(context);

        const { results, events, fatalError, runtimeError: toolError } = await withBudgetContext(spec, recovery.state, () => executeTools(
          spec, response.toolCalls, state.externalLookupCounts, iteration,
          { runTool: async (...args) => {
            const idx = recovery.state.toolCalls - response.toolCalls.length + response.toolCalls.indexOf(args[1]) + 1;
            emit('tool.start', idx);
            try { return await this.executor.runTool(...args); } finally { emit('tool.returned', idx); }
          } },
        ), persistCounters);
        if (spec.signal?.aborted) { state.stopReason = 'cancelled'; break; }
        if (toolError) {
          state.runtimeError = toolError; state.error = toolError.message;
          state.stopReason = toolError.code === 'TOOL_TIMEOUT' ? 'timed_out' : 'tool_error';
          state.resolution = { kind: state.stopReason === 'timed_out' ? 'timed_out' : 'failed', reasonCode: toolError.code, retryable: false, safePartialContent: safeContent };
          break;
        }
        if (spec.budgetLimits) {
          for (let i = 0; i < results.length; i++) {
            if (events[i]?.status !== 'ok') continue;
            if (rememberEvidence(evidence, progressFingerprint({ tool: response.toolCalls[i]?.name, arguments: response.toolCalls[i]?.arguments, result: results[i] }, runProgressKey))) {
              if (!needsProgressBaseline) recovery.state.noProgressSteps = 0;
              needsProgressBaseline = false;
            }
          }
          recovery.state.progressEvidence = [...evidence]; recovery.state.progressKeyId = progressKeyId;
        }
        const nextToolEpoch = progress.progress(results);
        if (nextToolEpoch > toolEpoch) progressEpoch++;
        toolEpoch = nextToolEpoch;
        state.toolEvents.push(...events); context.toolResults = [...results]; context.toolEvents = [...events];

        const completedToolResults: Message[] = response.toolCalls.map((tc, i) => ({
          role: "tool", tool_call_id: tc.id, name: tc.name, content: ensureNonemptyToolResult(tc.name, results[i]),
        }));
        state.messages.push(...completedToolResults);

        if (fatalError) {
          await emitCheckpoint(spec, { phase: "tools_completed", iteration, model: spec.model, assistantMessage: assistantMsg, completedToolResults, pendingToolCalls: [] });
          state.error = `Error: ${fatalError}`; state.finalContent = state.error; state.stopReason = "tool_error";
          context.finalContent = state.finalContent; context.error = state.error; context.stopReason = state.stopReason;
          await hook.afterIteration(context);
          const [shouldContinue, newCycles] = await tryDrainInjections(spec, state.messages, null, state.injectionCycles, "after tool error");
          state.injectionCycles = newCycles;
          if (shouldContinue) { state.hadInjections = true; continue; }
          break;
        }
        compact.completeBatch();
        await emitCheckpoint(spec, { phase: "tools_completed", iteration, model: spec.model, assistantMessage: assistantMsg, completedToolResults, pendingToolCalls: [] });
        await drainAndTrackProgress(null, "after tool execution");
        await hook.afterIteration(context);
        continue;
      }

      state = transition(state, "candidate_final");
      const clean = hook.finalizeContent(context, response.content) || "";
      const decision = supervisor.classify(response, clean, request, progressEpoch, supervisorMode);
      if (spec.budgetLimits && decision === 'length') {
        const nextCandidate = progressFingerprint(clean, runProgressKey);
        if (nextCandidate !== candidateEvidence) {
          candidateEvidence = nextCandidate; recovery.state.progressCandidate = nextCandidate; recovery.state.progressKeyId = progressKeyId;
          if (!needsCandidateBaseline) recovery.state.noProgressSteps = 0;
          needsCandidateBaseline = false;
        }
      }
      if (supervisorMode === 'observe' && supervisor.observedRepetition) emit('candidate.observe_repetition');
      if (decision === 'truncated_tool_call') {
        emit('candidate.reject');
        state.finalContent = safeContent + continuation.content;
        await hook.onCandidateRejected?.(context, state.finalContent, 'TRUNCATED_TOOL_CALL');
        if (recovery.consume('continuation') && !spec.signal?.aborted) {
          emit('recovery.start');
          reminder = '[Runtime: Your previous tool call was truncated at the output token limit before completing valid JSON arguments. No tools were executed. Re-issue a concise tool call with complete valid JSON arguments, or split large payloads into smaller incremental steps.]';
          state = transition(state, 'recovering');
          await persistCounters();
          if (hook.wantsStreaming()) await hook.onStreamEnd(context, false);
          await hook.afterIteration(context);
          await drainAndTrackProgress(null, 'after truncated tool call');
          continue;
        }
        const reasonCode = recovery.state.total >= recovery.limits.total ? 'RECOVERY_LIMIT' : 'UNRESOLVED_TOOL_CALLS';
        state.resolution = { kind: 'failed', reasonCode, retryable: false, safePartialContent: state.finalContent };
        state.stopReason = spec.signal?.aborted ? 'cancelled' : 'error'; state.error = 'UNRESOLVED_TOOL_CALLS';
        state.runtimeError = new RuntimeError('UNRESOLVED_TOOL_CALLS', 'Tool call truncated at output limit');
        context.finalContent = state.finalContent;
        await hook.afterIteration(context);
        break;
      }
      if (decision === 'repetition' || decision === 'unresolved_tools') {
        emit('candidate.reject');
        const reasonCode = decision === 'repetition' ? 'MODEL_REPETITION_LOOP' : 'UNRESOLVED_TOOL_CALLS';
        state.finalContent = safeContent + continuation.content;
        state.resolution = { kind: 'failed', reasonCode, retryable: false, safePartialContent: state.finalContent };
        await hook.onCandidateRejected?.(context, state.finalContent, reasonCode);
        context.finalContent = state.finalContent;
        await hook.afterIteration(context);
        if (decision === 'repetition' && recovery.consume('repetition') && supervisor.recoverRepetition() && !spec.signal?.aborted) {
          emit('recovery.start'); reminder = supervisor.reminder(); await persistCounters(); state = transition(state, 'recovering');
          await drainAndTrackProgress(null, 'after rejected candidate');
          continue;
        }
        state.stopReason = spec.signal?.aborted ? 'cancelled' : 'error'; state.error = reasonCode; state.runtimeError = new RuntimeError(reasonCode, reasonCode);
        if (recovery.state.total >= recovery.limits.total) state.resolution.reasonCode = 'RECOVERY_LIMIT';
        break;
      }
      if (decision === 'reasoning_exhausted') {
        reasoningExhaustionCount++;
        await hook.onCandidateRejected?.(context, safeContent + continuation.content, 'REASONING_EXHAUSTED');
        if (recovery.consume('empty')) {
          emit('recovery.start');
          const modelCaps = this.getProvider().getModelCapabilities?.(spec.model);
          const currentCap = requestSpec.maxTokens ?? manager.contextConfig.maxTokens;
          const capCeiling = Math.min(32_768, modelCaps?.maxOutputTokens ?? 32_768, Math.max(1024, manager.contextConfig.contextWindowTokens - 1025));
          const estimatedInput = manager.tokens(messagesForModel);
          const candidateBoost = fitOutputCap(Math.min(capCeiling, currentCap * 2), manager.contextConfig.contextWindowTokens, estimatedInput);
          if (candidateBoost > currentCap) retryMaxTokens = candidateBoost;
          const stepped = stepDownReasoningEffort(retryReasoningEffort ?? spec.reasoningEffort, modelCaps?.reasoning?.levels, reasoningExhaustionCount >= 2);
          if (stepped !== undefined) retryReasoningEffort = stepped;
          reminder = '[Runtime: Your previous response exhausted the output token limit during internal reasoning before producing any answer or tool call. Keep reasoning brief and directly emit your tool call or final answer now.]';
          state = transition(state, 'recovering'); await persistCounters();
          if (hook.wantsStreaming()) await hook.onStreamEnd(context, false);
          await hook.afterIteration(context); continue;
        }
        state.finalContent = continuation.content; state.stopReason = 'output_limit'; state.error = 'REASONING_EXHAUSTED';
        state.runtimeError = new RuntimeError('REASONING_EXHAUSTED', 'Model exhausted output token limit during reasoning without producing a visible answer');
        state.resolution = { kind: 'failed', reasonCode: recovery.state.total >= recovery.limits.total ? 'RECOVERY_LIMIT' : 'REASONING_EXHAUSTED', retryable: false, safePartialContent: safeContent + continuation.content };
        context.finalContent = state.finalContent; context.error = state.error; context.stopReason = state.stopReason;
        await hook.afterIteration(context); break;
      }
      if (decision === 'reasoning_only') {
        await hook.onCandidateRejected?.(context, safeContent + continuation.content, 'REASONING_ONLY');
        if (recovery.consume('empty')) {
          emit('recovery.start');
          reminder = '[Runtime: Your previous turn produced internal reasoning only, with no user-facing answer or tool call. Provide a concise substantive response or call the needed tool now.]';
          state = transition(state, 'recovering'); await persistCounters();
          if (hook.wantsStreaming()) await hook.onStreamEnd(context, false);
          await hook.afterIteration(context); continue;
        }
        state.finalContent = continuation.content; state.stopReason = 'empty_final_response'; state.error = EMPTY_FINAL_RESPONSE_MESSAGE;
        state.runtimeError = new RuntimeError('EMPTY_RESPONSE', state.error);
        state.resolution = { kind: 'failed', reasonCode: recovery.state.total >= recovery.limits.total ? 'RECOVERY_LIMIT' : 'EMPTY_RESPONSE', retryable: false, safePartialContent: safeContent + continuation.content };
        context.finalContent = state.finalContent; context.error = state.error; context.stopReason = state.stopReason;
        await hook.afterIteration(context); break;
      }
      if (decision === 'empty') {
        await hook.onCandidateRejected?.(context, safeContent + continuation.content, 'EMPTY_RESPONSE');
        if (recovery.consume('empty')) {
          emit('recovery.start'); reminder = '[Runtime: Your previous response was empty. Please provide a substantive response to the user request.]';
          state = transition(state, 'recovering'); await persistCounters();
          if (hook.wantsStreaming()) await hook.onStreamEnd(context, false);
          await hook.afterIteration(context); continue;
        }
        state.finalContent = continuation.content; state.stopReason = 'empty_final_response'; state.error = EMPTY_FINAL_RESPONSE_MESSAGE;
        state.runtimeError = new RuntimeError('EMPTY_RESPONSE', state.error);
        state.resolution = { kind: 'failed', reasonCode: recovery.state.total >= recovery.limits.total ? 'RECOVERY_LIMIT' : 'EMPTY_RESPONSE', retryable: false, safePartialContent: safeContent + continuation.content };
        context.finalContent = state.finalContent; context.error = state.error; context.stopReason = state.stopReason;
        await hook.afterIteration(context); break;
      }
      if (decision === 'length') {
        continuation.append(clean); state.finalContent = continuation.content;
        if (recovery.consume('continuation')) {
          emit('recovery.start'); state = transition(state, 'recovering'); await persistCounters();
          if (hook.wantsStreaming()) await hook.onStreamEnd(context, true);
          await hook.afterIteration(context); continue;
        }
        state.stopReason = 'output_limit'; state.error = 'OUTPUT_LIMIT';
        state.runtimeError = new RuntimeError('OUTPUT_LIMIT', 'Output continuation limit reached');
        state.resolution = { kind: 'partial', reasonCode: 'OUTPUT_LIMIT', retryable: false, safePartialContent: safeContent + continuation.content };
        appendFinalMessage(state.messages, continuation.content);
        const rejected = buildAssistantMessage(response.content ?? '', response.toolCalls, (response as any)._extra);
        rejected.id = context.messageId;
        await emitCheckpoint(spec, {
          phase: 'rejected_final_response', iteration, model: spec.model, assistantMessage: rejected, completedToolResults: [], pendingToolCalls: [],
          model_response_v1: { messageId: context.messageId, sourceRequestId: context.sourceRequestId, inputHash: context.providerInputHash, responseHash: responseHash(response), status: 'rejected', reasonCode: 'OUTPUT_LIMIT' },
          terminal_resolution: state.resolution,
        });
        context.finalContent = state.finalContent; context.stopReason = state.stopReason;
        await hook.afterIteration(context); break;
      }
      if (decision === 'error') {
        const error = response.runtimeError ?? runtimeError(response, recovery.state.providerAttempts);
        if (error.code === 'CONTEXT_OVERFLOW' && !response.toolCalls.length && !response.hasToolCalls && (!cacheFriendly || overflowRetries < 3)) {
          overflowRetries++;
          manager?.clearUsageAnchor();
          forceCompact = true; state = transition(state, 'recovering');
          await hook.onCandidateRejected?.(context, safeContent + continuation.content, error.code);
          await hook.afterIteration(context); continue;
        }
        const canRetryWithoutAnchor = !context.streamedContent && !context.streamedReasoning && !response.toolCalls.length && !response.hasToolCalls;
        if (error.recoverable && (boundary.state.anchor || canRetryWithoutAnchor) && !response.toolCalls.length && !response.hasToolCalls && recovery.consume('stream')) {
          emit('recovery.start'); await hook.onCandidateRejected?.(context, safeContent + continuation.content, error.code);
          state = transition(state, 'recovering'); await persistCounters(); await hook.afterIteration(context);
          try { await backoff(exponentialJitterBackoffMs(recovery.state.counts.stream, response.retryAfterMs), spec.signal); }
          catch { state.stopReason = 'cancelled'; break; }
          continue;
        }
        const afterRejection = state.resolution?.safePartialContent !== undefined;
        await hook.onCandidateRejected?.(context, safeContent + continuation.content, error.code);
        state.runtimeError = error; state.finalContent = clean || response.error || spec.errorMessage || DEFAULT_ERROR_MESSAGE;
        state.stopReason = error.code === 'MODEL_REQUEST_TIMEOUT' || error.code === 'MODEL_IDLE_TIMEOUT' ? 'timed_out' : 'error';
        state.error = state.finalContent;
        state.resolution = {
          kind: state.stopReason === 'timed_out' ? 'timed_out' : 'failed',
          reasonCode: error.recoverable && !boundary.state.anchor ? 'STREAM_ANCHOR_UNAVAILABLE' : error.code, retryable: false,
          ...((afterRejection || continuation.content || (error.recoverable && !boundary.state.anchor)) ? { safePartialContent: boundary.state.anchor?.text ?? (error.recoverable ? '' : safeContent + continuation.content) } : {}),
        };
        appendModelErrorPlaceholder(state.messages);
        context.finalContent = state.finalContent; context.error = state.error; context.stopReason = state.stopReason;
        await hook.afterIteration(context); break;
      }
      state.finalContent = continuation.append(clean); continuation.clear();
      state.stopReason = 'completed'; state.error = null; state.resolution = undefined;

      const assistantMsg = state.finalContent && state.finalContent.trim() ? buildAssistantMessage(state.finalContent, undefined, (response as any)._extra) : undefined;
      if (assistantMsg) assistantMsg.id = context.messageId;
      const shouldContinue = await drainAndTrackProgress(assistantMsg || null, "after final response", iteration);
      if (shouldContinue) safeContent += state.finalContent ?? '';
      if (!shouldContinue && spec.validateFinalResponse && finalRepairAttempts < 1 && !spec.signal?.aborted) {
        const left = remainingBudget();
        const estimatedPromptTokens = manager?.lastEstimate?.tokens ?? 512;
        const minRepairTokens = Math.max(512, estimatedPromptTokens + 512);
        const canRepair = (left.attempts === undefined || left.attempts >= 1)
          && (left.tokens === undefined || left.tokens >= minRepairTokens)
          && (!spec.budgetLimits || (recovery.state.noProgressSteps ?? 0) < spec.budgetLimits.maxNoProgressSteps)
          && (recovery.state.deadlineAt === undefined || (!timeToClose() && Date.now() < recovery.state.deadlineAt))
          && (recovery.state.modelSteps + (recovery.state.delegated?.modelSteps ?? 0) < spec.maxIterations);
        if (canRepair) {
          const check = await spec.validateFinalResponse(state.finalContent ?? '');
          if (check.ok === false) {
            finalRepairAttempts++;
            if (check.disableTools !== false) forceAnswerOnly = true;
            reminder = check.repairPrompt;
            const rejectedMsg = assistantMsg ?? buildAssistantMessage(state.finalContent ?? '', undefined, (response as any)._extra);
            rejectedMsg.id = context.messageId;
            await hook.onCandidateRejected?.(context, safeContent + continuation.content, 'FINAL_RESPONSE_REPAIR');
            await emitCheckpoint(spec, {
              phase: 'repair_final_response', iteration, model: spec.model,
              assistantMessage: rejectedMsg, completedToolResults: [], pendingToolCalls: [],
              final_repair_v1: { attempts: finalRepairAttempts, forceAnswerOnly, repairPrompt: check.repairPrompt },
            });
            state = transition(state, 'recovering');
            if (hook.wantsStreaming()) await hook.onStreamEnd(context, true);
            await hook.afterIteration(context);
            continue;
          }
        }
      }
      if (hook.wantsStreaming()) await hook.onStreamEnd(context, shouldContinue);
      if (shouldContinue) { await hook.afterIteration(context); continue; }
      if (assistantMsg) {
        finalCandidate = assistantMsg; state.messages.push(assistantMsg);
        await emitCheckpoint(spec, { phase: "final_response", iteration, model: spec.model, assistantMessage: assistantMsg, completedToolResults: [], pendingToolCalls: [] });
      }
      context.finalContent = state.finalContent; context.stopReason = state.stopReason;
      await hook.afterIteration(context); responseReady = true; break;
    }

    if (state.stopReason === 'completed' && !responseReady) {
      state.stopReason = 'max_iterations';
      const partial = safeContent + continuation.content;
      state.finalContent = partial || spec.maxIterationsMessage || `[Emergency model-step fuse (${spec.maxIterations}) reached — task may be incomplete.]`;
      state.resolution = { kind: 'partial', reasonCode: 'MAX_MODEL_STEPS', retryable: false, safePartialContent: partial };
      if (state.phase !== 'recovering') appendFinalMessage(state.messages, state.finalContent);
      else state.finalContent = partial;
    }
    if (continuation.content) appendFinalMessage(state.messages, continuation.content);
    const applyCancellation = () => {
      if (!spec.signal?.aborted && state.stopReason !== 'cancelled') return;
      if (finalCandidate) {
        state.messages = state.messages.filter(m => m !== finalCandidate);
        checkpoint = { ...checkpoint, phase: 'stream_reset', assistantMessage: undefined, assistant_message: undefined };
      }
      state.runtimeError = cancellationError(spec.signal);
      state.stopReason = state.runtimeError.code === 'RUN_DEADLINE' ? 'timed_out' : 'cancelled';
      state.resolution = {
        kind: state.stopReason === 'timed_out' ? 'timed_out' : 'cancelled', reasonCode: state.runtimeError.code, retryable: false,
        ...(boundary.state.anchor ? { safePartialContent: boundary.state.anchor.text }
          : ((state.resolution?.safePartialContent !== undefined || continuation.content) ? { safePartialContent: safeContent + continuation.content } : {})),
      };
    };
    applyCancellation();
    if (state.stopReason !== 'completed' && state.resolution && boundary.state.anchor) state.resolution.safePartialContent = boundary.state.anchor.text;
    if (state.stopReason !== 'completed' && currentContext && !currentContext.streamReset) await hook.onCandidateRejected?.(currentContext, safeContent + continuation.content, state.resolution?.reasonCode ?? state.stopReason);
    const beforeTerminalSave = state.stopReason;
    await emitCheckpoint(spec, { terminal_resolution: state.resolution ?? { kind: state.stopReason === 'completed' ? 'response_ready' : 'partial' } });
    applyCancellation();
    if (state.stopReason !== beforeTerminalSave) {
      if (currentContext) await hook.onCandidateRejected?.(currentContext, boundary.state.anchor?.text ?? '', state.resolution?.reasonCode ?? state.stopReason);
      await emitCheckpoint(spec, { terminal_resolution: state.resolution });
    }
    state = transition(state, state.stopReason === "completed" ? "response_ready" : "terminal");
    emit(state.stopReason === 'completed' ? 'response.ready' : 'turn.terminal', undefined, lastTtftMs !== undefined ? { ttftMs: lastTtftMs } : undefined);
    return {
      runtimeState: recovery.snapshot(), ...(state.runtimeError ? { runtimeError: state.runtimeError } : {}),
      finalContent: state.finalContent, messages: state.messages, toolsUsed: state.toolsUsed, usage: state.usage,
      ...(lastPromptTokens !== undefined ? { lastPromptTokens } : {}),
      stopReason: state.stopReason, error: state.error, toolEvents: state.toolEvents, hadInjections: state.hadInjections,
      ...(state.resolution ? { resolution: state.resolution } : {}),
    };
  }
}

async function tryDrainInjections(spec: AgentRunSpec, messages: Message[], assistantMessage: Message | null, injectionCycles: number, _phase: string, iteration?: number): Promise<[boolean, number]> {
  if (injectionCycles >= MAX_INJECTION_CYCLES || !spec.injectionCallback) return [false, injectionCycles];
  let injections: Message[] = [];
  try { injections = ((await spec.injectionCallback(MAX_INJECTIONS_PER_TURN)) ?? []).slice(0, MAX_INJECTIONS_PER_TURN); } catch { return [false, injectionCycles]; }
  if (!injections.length) return [false, injectionCycles];
  injectionCycles++;
  if (assistantMessage) {
    messages.push(assistantMessage);
    if (iteration !== undefined) await emitCheckpoint(spec, { phase: "final_response", iteration, model: spec.model, assistantMessage, completedToolResults: [], pendingToolCalls: [] });
  }
  for (const inj of injections) {
    if (messages.length > 0 && inj.role === "user" && messages[messages.length - 1].role === "user") {
      const last = messages[messages.length - 1];
      const left = typeof last.content === "string" ? last.content : "", right = typeof inj.content === "string" ? inj.content : "";
      messages[messages.length - 1] = { ...last, content: left ? `${left}\n\n${right}` : right };
    } else messages.push(inj);
  }
  return [true, injectionCycles];
}

const progressFingerprint = (value: unknown, key: Buffer) => createHmac('sha256', key).update(progressValue(value, true)).digest('hex');
const tcToOpenAI = (tc: ToolCallRequest) => ({
  id: tc.id,
  type: "function" as const,
  function: { name: tc.name, arguments: tc.parseError ? '{}' : JSON.stringify(tc.arguments) },
});

function buildAssistantMessage(
  content: string,
  toolCalls?: ToolCallRequest[],
  _extra?: Record<string, unknown>,
  replayOwner?: { model?: string; provider?: string },
): Message {
  const msg: Message = {
    role: "assistant",
    content: content || null,
    tool_calls: toolCalls?.map(tcToOpenAI),
    ...(replayOwner?.model ? { replayModel: replayOwner.model } : {}),
    ...(replayOwner?.provider ? { replayProvider: replayOwner.provider } : {}),
  };
  if (_extra) {
    (msg as any)._extra = _extra;
    if (typeof _extra.reasoning_content === 'string') msg.reasoning_content = _extra.reasoning_content;
    if (Array.isArray(_extra.thinking_blocks)) msg.thinking_blocks = _extra.thinking_blocks;
  }
  return msg;
}

function appendFinalMessage(messages: Message[], content: string | null): void {
  if (!content) return;
  const last = messages[messages.length - 1];
  if (last?.role === "assistant" && !last.tool_calls && last.content === content) return;
  messages.push({ role: "assistant", content });
}

function appendModelErrorPlaceholder(messages: Message[]): void {
  const last = messages[messages.length - 1];
  if (last?.role === "assistant" && !last.tool_calls) return;
  messages.push({ role: "assistant", content: PERSISTED_MODEL_ERROR_PLACEHOLDER });
}

function usageDict(usage?: Record<string, number>): Record<string, number> {
  if (!usage) return {};
  const result: Record<string, number> = {};
  for (const [k, v] of Object.entries(usage)) { const n = Number(v); if (!isNaN(n)) result[k] = n; }
  return result;
}

function accumulateUsage(target: Record<string, number>, addition: Record<string, number>): void {
  for (const [k, v] of Object.entries(addition)) target[k] = (target[k] || 0) + v;
}
