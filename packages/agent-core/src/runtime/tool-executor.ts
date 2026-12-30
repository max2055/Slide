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
interface LoopGuardHit { message: string; count: number; threshold: number; soft?: boolean; }
const loopGuardStates = new WeakMap<object, LoopGuardState>();

export function resetToolLoopGuard(counts: Record<string, number>): void {
  loopGuardStates.delete(counts);
}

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
    if (toolCall.parseError) {
      return {
        result: `Error: INVALID_TOOL_ARGUMENTS_JSON: Tool '${toolCall.name}' received malformed or truncated JSON arguments (${toolCall.parseError}). This tool was NOT executed. Re-emit the tool call with valid, complete JSON object arguments (or split large payloads into smaller steps).`,
        event: { toolCallId: toolCall.id, name: toolCall.name, status: 'error', outcome: 'error', detail: 'invalid JSON arguments' },
        error: null,
      };
    }
    const toolDef = spec.tools.get(toolCall.name);
    const lookupCheck = repeatedExternalLookupError(toolCall.name, toolCall.arguments, counts, spec.loopGuardThreshold, toolDef?.pollingSafe === true);
    if (lookupCheck && !lookupCheck.soft) {
      console.warn('[AgentRunner] repeated tool call blocked', {
        tool: toolCall.name, signature: redactedToolCallSignature(toolCall.arguments),
        count: lookupCheck.count, threshold: lookupCheck.threshold, iteration: iteration ?? null,
      });
      return { result: lookupCheck.message + HINT, event: { toolCallId: toolCall.id, name: toolCall.name, status: "error", detail: "repeated identical tool call blocked" }, error: null };
    }
    const controller = new AbortController();
    const cancel = () => controller.abort(spec.signal?.reason);
    spec.signal?.addEventListener('abort', cancel, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined, graceTimer: ReturnType<typeof setTimeout> | undefined;
    let executionOpen = false, boundaryListener: (() => void) | undefined;
    try {
      if (spec.signal?.aborted) {
        const error = new Error('Tool execution cancelled');
        return { result: `Error: ${error.message}`, event: { toolCallId: toolCall.id, name: toolCall.name, status: 'error', outcome: 'cancelled', detail: error.message }, error };
      }
      const timeout = toolDef?.timeoutMs !== undefined && spec.toolTimeoutMode === 'return-error'
        ? toolDef.timeoutMs
        : Math.min(spec.toolTimeoutMs ?? Infinity, toolDef?.timeoutMs ?? Infinity);
      if (timeout !== Infinity && (!Number.isSafeInteger(timeout) || timeout <= 0)) throw new RuntimeError('INVALID_POLICY', 'Invalid tool timeout', 'tool');
      if (timeout !== Infinity) timer = setTimeout(() => controller.abort(new RuntimeError('TOOL_TIMEOUT', `Tool '${toolCall.name}' timed out after ${timeout}ms`, 'tool')), timeout);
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
      let result: unknown;
      try {
        result = (spec.onToolExecution || spec.toolTimeoutMode === 'return-error') && timeout !== Infinity
          ? await Promise.race([execution, boundary])
          : await execution;
      } catch (caught) {
        // In cooperative return-error mode for read-only tools, give the underlying driver a short grace window to unwind after abort.
        if (spec.toolTimeoutMode === 'return-error' && toolDef?.readOnly === true && caught instanceof RuntimeError && caught.code === 'TOOL_TIMEOUT' && !spec.signal?.aborted) {
          const graceMs = Math.min(spec.toolTimeoutGraceMs ?? 3000, timeout);
          if (graceMs > 0) {
            await Promise.race([
              execution.then(() => undefined, () => undefined),
              new Promise<void>(resolve => { graceTimer = setTimeout(resolve, graceMs); }),
            ]);
          }
        }
        throw caught;
      }
      if (controller.signal.aborted) throw cancellationError(controller.signal);
      if (spec.signal?.aborted) throw new Error('Tool execution cancelled after settlement');
      recordToolCallEvidence(toolCall.name, toolCall.arguments, result, counts);
      const failed = !toolDef || (typeof result === 'string' && result.startsWith('Error'))
        || (!!result && typeof result === 'object' && ((result as Record<string, unknown>).success === false || (result as Record<string, unknown>).status === 'error'));
      const finalResult = lookupCheck?.soft && typeof result === 'string'
        ? `${result}\n\n${lookupCheck.message}`
        : result;
      const detail = finalResult == null ? "(empty)" : String(finalResult).replace(/\n/g, " ").trim().slice(0, 120);
      return { result: finalResult, event: { toolCallId: toolCall.id, name: toolCall.name, status: failed ? "error" : "ok", detail: detail || "(empty)" }, error: null };
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : String(e);
      if (e instanceof RuntimeError && e.code === 'TOOL_TIMEOUT' && spec.toolTimeoutMode === 'return-error' && toolDef?.readOnly === true && !spec.failOnToolError && !spec.signal?.aborted) {
        const structured = {
          success: false, status: 'error', isError: true, errorCode: 'TOOL_TIMEOUT',
          error: `只读工具 ${toolCall.name} 执行超时（${message}）。可缩小查询/扫描范围后重试，或先基于已有证据继续回答。`,
        };
        return {
          result: structured,
          event: { toolCallId: toolCall.id, name: toolCall.name, status: 'error', outcome: 'error', detail: message.slice(0, 120) },
          error: null,
        };
      }
      return {
        result: `Error: ${message}` + (spec.failOnToolError ? "" : HINT),
        event: { toolCallId: toolCall.id, name: toolCall.name, status: "error", outcome: controller.signal.aborted ? "unknown" : "error", detail: message.slice(0, 120) },
        error: e instanceof RuntimeError || spec.failOnToolError ? (e instanceof Error ? e : new Error(message)) : null,
      };
    } finally {
      executionOpen = false; clearTimeout(timer); clearTimeout(graceTimer); spec.signal?.removeEventListener('abort', cancel);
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

function repeatedExternalLookupError(
  toolName: string,
  args: Record<string, unknown>,
  counts: Record<string, number>,
  configuredThreshold?: number,
  pollingSafe = false,
): LoopGuardHit | null {
  const raw = configuredThreshold ?? Number(process.env.AGENT_LOOP_THRESHOLD);
  const threshold = Number.isSafeInteger(raw) && raw >= 1 && raw <= MAX_LOOP_GUARD_THRESHOLD ? raw : DEFAULT_LOOP_GUARD_THRESHOLD;
  const key = `${toolName}:${stableJson(args, false)}`;
  let state = loopGuardStates.get(counts);
  if (!state) { state = { lastKey: '', consecutiveCount: 0, history: [] }; loopGuardStates.set(counts, state); }
  const consecutiveCount = state.lastKey === key ? state.consecutiveCount + 1 : 1;
  state.lastKey = key; state.consecutiveCount = consecutiveCount;
  if (pollingSafe) {
    state.history.push({ key });
    if (state.history.length > MAX_LOOP_HISTORY) state.history.splice(0, state.history.length - MAX_LOOP_HISTORY);
    if (consecutiveCount >= Math.max(8, threshold)) {
      return {
        message: `[提示：已连续 ${consecutiveCount} 次使用相同参数轮询 '${toolName}'，若目标状态长时间未变化请考虑汇报当前进度或调整排查方案。]`,
        count: consecutiveCount,
        threshold,
        soft: true,
      };
    }
    return null;
  }
  if (consecutiveCount > threshold) {
    return { message: `Error: Tool '${toolName}' has been called ${consecutiveCount} times with the same parameters — possible loop detected. Do not retry the same parameters.`, count: consecutiveCount, threshold };
  }
  const cycleCount = detectNonProductiveCycle(state.history, key, threshold);
  if (cycleCount !== null) {
    return { message: `Error: Tool '${toolName}' has been called ${cycleCount} times in a repeating cycle without new evidence — possible loop detected. Do not retry the same parameters.`, count: cycleCount, threshold };
  }
  state.history.push({ key });
  if (state.history.length > MAX_LOOP_HISTORY) state.history.splice(0, state.history.length - MAX_LOOP_HISTORY);
  if (threshold >= 5 && consecutiveCount === Math.max(3, threshold - 2)) {
    return {
      message: `[提示：工具 '${toolName}' 已连续 ${consecutiveCount} 次使用完全相同的参数调用，如未获得新证据请更换参数或调整排查路径。]`,
      count: consecutiveCount,
      threshold,
      soft: true,
    };
  }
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
