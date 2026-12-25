import { withBudgetDispatchSignal } from './budget.js';
import { RuntimeError, cancellationError } from './recovery-policy.js';
import type { AgentRunSpec, ToolCallRequest, ToolEvent } from "../types.js";

const HINT = "\n\n[Analyze the error above and try a different approach.]";
const DEFAULT_LOOP_GUARD_THRESHOLD = 5;
const MAX_LOOP_GUARD_THRESHOLD = 1000;
const MAX_LOOP_HISTORY = 64;
const MAX_CYCLE_PERIOD = 4;

interface LoopHistoryEntry { key: string; resultSig?: string; }
interface LoopGuardState { lastKey: string; consecutiveCount: number; history: LoopHistoryEntry[]; }
interface LoopGuardHit { message: string; count: number; threshold: number; }
const loopGuardStates = new WeakMap<object, LoopGuardState>();

export class ToolExecutor {
  async runTool(spec: AgentRunSpec, toolCall: ToolCallRequest, counts: Record<string, number>, iteration?: number): Promise<{ result: unknown; event: ToolEvent; error: Error | null }> {
    const returned = await this.executeTool(spec, toolCall, counts, iteration);
    await spec.onToolEvent?.({
      toolCallId: toolCall.id, toolName: toolCall.name, phase: 'settled', occurredAt: Date.now(),
      outcome: returned.event.outcome ?? (returned.event.status === 'ok' ? 'ok' : 'error'), result: returned.result,
    });
    return returned;
  }

  private async executeTool(spec: AgentRunSpec, toolCall: ToolCallRequest, counts: Record<string, number>, iteration?: number): Promise<{ result: unknown; event: ToolEvent; error: Error | null }> {
    const lookupError = repeatedExternalLookupError(toolCall.name, toolCall.arguments, counts, spec.loopGuardThreshold);
    if (lookupError) {
      console.warn('[AgentRunner] repeated tool call blocked', {
        tool: toolCall.name, signature: redactedToolCallSignature(toolCall.arguments),
        count: lookupError.count, threshold: lookupError.threshold, iteration: iteration ?? null,
      });
      return { result: lookupError.message + HINT, event: { toolCallId: toolCall.id, name: toolCall.name, status: "error", detail: "repeated identical tool call blocked" }, error: null };
    }
    const controller = new AbortController();
    const cancel = () => controller.abort(spec.signal?.reason);
    spec.signal?.addEventListener('abort', cancel, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined, executionOpen = false, boundaryListener: (() => void) | undefined;
    try {
      if (spec.signal?.aborted) {
        const error = new Error('Tool execution cancelled');
        return { result: `Error: ${error.message}`, event: { toolCallId: toolCall.id, name: toolCall.name, status: 'error', outcome: 'cancelled', detail: error.message }, error };
      }
      const timeout = Math.min(spec.toolTimeoutMs ?? Infinity, spec.tools.get(toolCall.name)?.timeoutMs ?? Infinity);
      if (timeout !== Infinity && (!Number.isSafeInteger(timeout) || timeout <= 0)) throw new RuntimeError('INVALID_POLICY', 'Invalid tool timeout', 'tool');
      if (timeout !== Infinity) timer = setTimeout(() => controller.abort(new RuntimeError('TOOL_TIMEOUT', 'Tool deadline exceeded; cancellation requested, settlement may still be pending', 'tool')), timeout);
      await spec.onToolEvent?.({ toolCallId: toolCall.id, toolName: toolCall.name, phase: 'running', occurredAt: Date.now(), args: toolCall.arguments });
      controller.signal.throwIfAborted();
      executionOpen = true;
      const execution = withBudgetDispatchSignal(controller.signal, () => spec.tools.execute(toolCall.name, toolCall.arguments, {
        signal: timeout === Infinity ? spec.signal : controller.signal,
        sessionKey: spec.sessionKey, idempotencyKey: spec.idempotencyKey, toolCallId: toolCall.id, preserveErrors: true,
        progressCallback: async event => {
          if (!executionOpen || controller.signal.aborted) return;
          await spec.onToolEvent?.({ toolCallId: toolCall.id, toolName: toolCall.name, phase: 'running', occurredAt: Date.now(), progress: event });
          await spec.toolProgressCallback?.({ ...event, toolCallId: toolCall.id, toolName: toolCall.name });
        },
      }));
      spec.onToolExecution?.(execution);
      const boundary = new Promise<never>((_, reject) => {
        boundaryListener = () => reject(cancellationError(controller.signal));
        controller.signal.addEventListener('abort', boundaryListener, { once: true });
        if (controller.signal.aborted) boundaryListener();
      });
      void boundary.catch(() => {});
      const result = spec.onToolExecution && timeout !== Infinity ? await Promise.race([execution, boundary]) : await execution;
      if (controller.signal.aborted) throw cancellationError(controller.signal);
      if (spec.signal?.aborted) throw new Error('Tool execution cancelled after settlement');
      recordToolCallEvidence(toolCall.name, toolCall.arguments, result, counts);
      const failed = !spec.tools.get(toolCall.name) || (typeof result === 'string' && result.startsWith('Error'))
        || (!!result && typeof result === 'object' && ((result as Record<string, unknown>).success === false || (result as Record<string, unknown>).status === 'error'));
      const detail = result == null ? "(empty)" : String(result).replace(/\n/g, " ").trim().slice(0, 120);
      return { result, event: { toolCallId: toolCall.id, name: toolCall.name, status: failed ? "error" : "ok", detail: detail || "(empty)" }, error: null };
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : String(e);
      return {
        result: `Error: ${message}` + (spec.failOnToolError ? "" : HINT),
        event: { toolCallId: toolCall.id, name: toolCall.name, status: "error", outcome: controller.signal.aborted ? "unknown" : "error", detail: message.slice(0, 120) },
        error: e instanceof RuntimeError || spec.failOnToolError ? (e instanceof Error ? e : new Error(message)) : null,
      };
    } finally {
      executionOpen = false; clearTimeout(timer); spec.signal?.removeEventListener('abort', cancel);
      if (boundaryListener) controller.signal.removeEventListener('abort', boundaryListener);
    }
  }
}

export async function executeTools(
  spec: AgentRunSpec, toolCalls: ToolCallRequest[], externalLookupCounts: Record<string, number>,
  iteration: number, executor: Pick<ToolExecutor, "runTool">,
): Promise<{ results: unknown[]; events: ToolEvent[]; fatalError: string | null; runtimeError?: RuntimeError }> {
  for (const tc of toolCalls) {
    await spec.onToolEvent?.({ toolCallId: tc.id, toolName: tc.name, phase: 'planned', occurredAt: Date.now(), args: tc.arguments });
    await spec.onToolEvent?.({ toolCallId: tc.id, toolName: tc.name, phase: 'queued', occurredAt: Date.now() });
  }
  const allResults: unknown[] = [], allEvents: ToolEvent[] = [];
  let fatalError: string | null = null, runtimeError: RuntimeError | undefined;
  const collect = (r: { result: unknown; event: ToolEvent; error: Error | null }) => {
    allResults.push(r.result); allEvents.push(r.event);
    if (r.error && !fatalError) fatalError = r.error.message;
    if (r.error instanceof RuntimeError) runtimeError = r.error;
  };
  for (const batch of partitionToolBatches(spec, toolCalls)) {
    if (spec.signal?.aborted || runtimeError) break;
    if (spec.concurrentTools && batch.length > 1) {
      for (const r of await Promise.all(batch.map(tc => executor.runTool(spec, tc, externalLookupCounts, iteration)))) collect(r);
    } else {
      for (const tc of batch) {
        if (spec.signal?.aborted || runtimeError) break;
        collect(await executor.runTool(spec, tc, externalLookupCounts, iteration));
      }
    }
  }
  for (const tc of toolCalls) {
    if (!allEvents.some(e => e.toolCallId === tc.id)) await spec.onToolEvent?.({ toolCallId: tc.id, toolName: tc.name, phase: 'settled', occurredAt: Date.now(), outcome: 'cancelled' });
  }
  return { results: allResults, events: allEvents, fatalError, runtimeError };
}

function partitionToolBatches(spec: AgentRunSpec, toolCalls: ToolCallRequest[]): ToolCallRequest[][] {
  if (!spec.concurrentTools) return toolCalls.map(tc => [tc]);
  const batches: ToolCallRequest[][] = [];
  let current: ToolCallRequest[] = [];
  for (const tc of toolCalls) {
    if (spec.tools.get(tc.name)?.concurrencySafe === true) current.push(tc);
    else { if (current.length) { batches.push(current); current = []; } batches.push([tc]); }
  }
  if (current.length) batches.push(current);
  return batches;
}

function detectNonProductiveCycle(history: readonly LoopHistoryEntry[], nextKey: string, threshold: number): number | null {
  for (let period = 2; period <= MAX_CYCLE_PERIOD; period++) {
    const needed = period * threshold;
    if (history.length < needed) continue;
    const baseStart = history.length - needed;
    if (history[baseStart].key !== nextKey) continue;
    let matches = true;
    for (let rep = 1; rep < threshold && matches; rep++) {
      for (let offset = 0; offset < period; offset++) {
        const first = history[baseStart + offset], current = history[baseStart + rep * period + offset];
        if (first.key !== current.key || (first.resultSig !== undefined && current.resultSig !== undefined && first.resultSig !== current.resultSig)) {
          matches = false; break;
        }
      }
    }
    if (matches) return threshold + 1;
  }
  return null;
}

function repeatedExternalLookupError(toolName: string, args: Record<string, unknown>, counts: Record<string, number>, configuredThreshold?: number): LoopGuardHit | null {
  const raw = configuredThreshold ?? Number(process.env.AGENT_LOOP_THRESHOLD);
  const threshold = Number.isSafeInteger(raw) && raw >= 1 && raw <= MAX_LOOP_GUARD_THRESHOLD ? raw : DEFAULT_LOOP_GUARD_THRESHOLD;
  const key = `${toolName}:${stableJson(args, false)}`;
  let state = loopGuardStates.get(counts);
  if (!state) { state = { lastKey: '', consecutiveCount: 0, history: [] }; loopGuardStates.set(counts, state); }
  const consecutiveCount = state.lastKey === key ? state.consecutiveCount + 1 : 1;
  state.lastKey = key; state.consecutiveCount = consecutiveCount;
  if (consecutiveCount > threshold) {
    return { message: `Error: Tool '${toolName}' has been called ${consecutiveCount} times with the same parameters — possible loop detected. Do not retry the same parameters.`, count: consecutiveCount, threshold };
  }
  const cycleCount = detectNonProductiveCycle(state.history, key, threshold);
  if (cycleCount !== null) {
    return { message: `Error: Tool '${toolName}' has been called ${cycleCount} times in a repeating cycle without new evidence — possible loop detected. Do not retry the same parameters.`, count: cycleCount, threshold };
  }
  state.history.push({ key });
  if (state.history.length > MAX_LOOP_HISTORY) state.history.splice(0, state.history.length - MAX_LOOP_HISTORY);
  return null;
}

function recordToolCallEvidence(toolName: string, args: Record<string, unknown>, result: unknown, counts: Record<string, number>): void {
  const state = loopGuardStates.get(counts);
  if (!state?.history.length) return;
  const key = `${toolName}:${stableJson(args, false)}`;
  const sig = typeof result === 'string' ? result : stableJson(result, false);
  for (let i = state.history.length - 1; i >= 0; i--) {
    if (state.history[i].key === key && state.history[i].resultSig === undefined) { state.history[i].resultSig = sig; break; }
  }
}

function stableJson(value: unknown, redactSensitive: boolean, seen = new WeakSet<object>()): string {
  if (typeof value === 'bigint') return JSON.stringify(`${value}n`);
  if (value === undefined) return '"[undefined]"';
  if (Array.isArray(value)) {
    if (seen.has(value)) return '"[Circular]"';
    seen.add(value);
    const body = `[${value.map(item => stableJson(item, redactSensitive, seen)).join(',')}]`;
    seen.delete(value); return body;
  }
  if (value && typeof value === 'object') {
    if (seen.has(value)) return '"[Circular]"';
    seen.add(value);
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) =>
      `${JSON.stringify(key)}:${redactSensitive && /(password|passwd|secret|credential|token|api[_-]?key|private[_-]?key)/i.test(key) ? JSON.stringify('[REDACTED]') : stableJson(child, redactSensitive, seen)}`);
    seen.delete(value); return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? '"[unserializable]"';
}

function redactedToolCallSignature(args: Record<string, unknown>): string {
  const sig = stableJson(args, true);
  return sig.length > 512 ? `${sig.slice(0, 509)}...` : sig;
}
