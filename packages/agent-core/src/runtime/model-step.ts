import { createHash } from 'node:crypto';
import { currentTime, projectContextBlocks, runtimeBlock } from '../context-block.js';
import type { AgentHook, AgentHookContext, AgentRunSpec, LLMResponse, Message } from '../types.js';
import { ContextManager, normalizeToolGroups } from './context-manager.js';
import { RuntimeError, cancellationError } from './recovery-policy.js';
import { StreamingCoordinator } from './streaming-coordinator.js';
import { MAX_TIMEOUT_MS } from './timeout-policy.js';

export class TimeoutError extends RuntimeError {
  constructor(message: string, code = 'MODEL_REQUEST_TIMEOUT') { super(code, message); this.name = 'TimeoutError'; }
}

export class ModelStep {
  constructor(private readonly provider: import('../types.js').LLMProvider) {}

  async request(
    spec: AgentRunSpec,
    messages: Message[],
    hook: AgentHook,
    context: AgentHookContext,
    requestIdentity?: import('./summary-receipt.js').SummaryIdentity,
    contextManager?: ContextManager,
  ): Promise<LLMResponse> {
    const timeoutS = spec.llmTimeoutS ?? (process.env.SLIDE_LLM_TIMEOUT_S === undefined ? 300 : Number(process.env.SLIDE_LLM_TIMEOUT_S));
    if (!Number.isFinite(timeoutS) || timeoutS <= 0 || timeoutS * 1000 > MAX_TIMEOUT_MS) throw new RuntimeError('INVALID_POLICY', `llmTimeoutS or SLIDE_LLM_TIMEOUT_S must be finite and positive, at most ${MAX_TIMEOUT_MS / 1000}s`);
    const idleS = spec.streamIdleTimeoutS ?? spec.llmTimeoutS ?? (parseFloat(process.env.SLIDE_STREAM_IDLE_TIMEOUT_S || '0') || undefined);
    if (idleS !== undefined && (!Number.isFinite(idleS) || idleS <= 0 || idleS * 1000 > MAX_TIMEOUT_MS)) throw new RuntimeError('INVALID_POLICY', `streamIdleTimeoutS must be finite and positive, at most ${MAX_TIMEOUT_MS / 1000}s`);
    const controller = new AbortController();
    let active = true, timer: ReturnType<typeof setTimeout> | undefined, idle: ReturnType<typeof setTimeout> | undefined, rejectBoundary!: (error: unknown) => void;
    type QueueEvent = { type: 'text'; delta: string } | { type: 'reasoning'; delta: string } | { type: 'tool'; delta: Record<string, unknown>; bytes: number };
    let queue: StreamingCoordinator<QueueEvent> | undefined;
    const stop = (error: unknown) => { if (!active) return; active = false; rejectBoundary(error); controller.abort(error); queue?.fail(error); };
    const cancel = () => stop(cancellationError(spec.signal));
    const activity = () => {
      if (!active || !idleS || !hook.wantsStreaming()) return;
      clearTimeout(idle);
      idle = setTimeout(() => stop(new TimeoutError(`LLM stream idle timed out after ${idleS}s`, 'MODEL_IDLE_TIMEOUT')), idleS * 1000);
    };
    const boundary = new Promise<never>((_, reject) => { rejectBoundary = reject; });
    try {
      if (spec.signal?.aborted) throw cancellationError(spec.signal);
      spec.signal?.addEventListener('abort', cancel, { once: true });
      if (timeoutS > 0) timer = setTimeout(() => stop(new TimeoutError(`LLM request timed out after ${timeoutS}s`)), timeoutS * 1000);
      activity();
      if (hook.wantsStreaming()) queue = new StreamingCoordinator<QueueEvent>(async (event, signal) => {
        if (event.type === 'text') await hook.onStream(context, event.delta, signal);
        else if (event.type === 'reasoning') await hook.emitReasoning(event.delta, signal);
        else await hook.onToolInput?.(context, event.delta, signal);
      }, {
        ...spec.streamingLimits,
        size: e => (e.type === 'tool' ? e.bytes : Buffer.byteLength(e.delta, 'utf8')) + 32,
        merge: (a, b) => ((a.type === 'text' && b.type === 'text') || (a.type === 'reasoning' && b.type === 'reasoning') ? { type: a.type, delta: a.delta + b.delta } : undefined),
        onError: stop,
      });
      const options = { ...(requestIdentity ? { requestIdentity } : {}), model: spec.model, temperature: spec.temperature, maxTokens: spec.maxTokens, reasoningEffort: spec.reasoningEffort, timeoutS, streamIdleTimeoutS: idleS, signal: controller.signal };
      let outputStarted = false;
      const output = async () => { if (!outputStarted) { outputStarted = true; await spec.onRuntimePhase?.('generating'); } };
      const request = Promise.resolve().then(async () => {
        controller.signal.throwIfAborted();
        await spec.onRuntimePhase?.('waiting_model');
        controller.signal.throwIfAborted();
        const definitions = spec.tools.getDefinitions();
        const hasTime = messages.some(m => m.source === 'runtime' && String(m.content).startsWith('Current Time:'));
        const timeOpts = spec.contextPolicy?.compactionMode === 'cache-friendly' ? { bucketMinutes: 10 } : undefined;
        const normalized = normalizeToolGroups(hasTime ? messages : [...messages, ...projectContextBlocks([runtimeBlock('runtime', currentTime(new Date(), timeOpts))])]);
        const projection = this.provider.projectMessages?.(normalized, spec.model) ?? normalized;
        const activeManager = contextManager ?? new ContextManager(spec, this.provider);
        const effectiveLimit = contextManager
          ? Math.max(1, Math.min(spec.contextBlockLimit ?? Infinity, contextManager.contextConfig.contextWindowTokens - (spec.maxTokens ?? contextManager.contextConfig.maxTokens) - 1024))
          : undefined;
        activeManager.assertFits(projection, effectiveLimit, definitions);
        context.providerInputHash = createHash('sha256').update(JSON.stringify([projection, definitions])).digest('hex');
        return hook.wantsStreaming() ? this.provider.chatStream(projection, definitions, {
          onContentDelta: async delta => { if (!active || controller.signal.aborted || !delta) return; await output(); activity(); context.streamedContent = true; if (context.provisionalBytes) context.provisionalBytes.text += Buffer.byteLength(delta); await queue!.enqueue({ type: 'text', delta }); },
          onThinkingDelta: async delta => { if (!active || controller.signal.aborted || !delta) return; await output(); activity(); context.streamedReasoning = true; if (context.provisionalBytes) context.provisionalBytes.reasoning += Buffer.byteLength(delta); await queue!.enqueue({ type: 'reasoning', delta }); },
          onToolCallDelta: async delta => { if (!active || controller.signal.aborted) return; await output(); activity(); const bytes = Buffer.byteLength(JSON.stringify(delta), 'utf8'); if (context.provisionalBytes) context.provisionalBytes.tool += bytes; await queue!.enqueue({ type: 'tool', delta, bytes }); },
        }, options) : this.provider.chat(projection, definitions, options);
      });
      spec.onProviderRequest?.(request);
      return await Promise.race([request.then(async response => { clearTimeout(idle); await queue?.drain(); return response; }), boundary]);
    } finally {
      active = false;
      queue?.fail(controller.signal.reason ?? new RuntimeError('STREAM_CLOSED', 'Model boundary closed'));
      clearTimeout(timer); clearTimeout(idle);
      spec.signal?.removeEventListener('abort', cancel);
    }
  }
}
