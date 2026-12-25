import { AsyncLocalStorage } from 'node:async_hooks';
import type { AgentRunSpec, Message } from '../types.js';
import type { ContextManager } from './context-manager.js';
import type { RecoverySnapshot } from './recovery-policy.js';
import { RuntimeError } from './recovery-policy.js';

export const consumedTokens = (state: RecoverySnapshot): number =>
  (state.usage.prompt_tokens ?? 0) + (state.usage.completion_tokens ?? 0) + state.reservedTokens + (state.delegated?.tokens ?? 0);

export function planRequestBudget(manager: ContextManager, messages: Message[], state: RecoverySnapshot, reduceOutput = true) {
  const { spec } = manager;
  let reservation = manager.requestReservation();
  if (spec.budgetLimits && state.unknownRequests === 0 && state.reservedTokens === 0) {
    const remaining = spec.budgetLimits.maxTotalTokens - consumedTokens(state);
    if (remaining < reservation || spec.contextBlockLimit !== undefined) {
      const input = manager.tokens(messages);
      const output = reduceOutput ? Math.min(manager.contextConfig.maxTokens, Math.min(remaining, reservation) - input) : manager.contextConfig.maxTokens;
      if (!Number.isSafeInteger(output) || output <= 0 || input + output > remaining) throw new RuntimeError('TOKEN_BUDGET', 'Token budget cannot cover the complete request and output');
      reservation = input + output;
      return { reservation, spec: { ...spec, maxTokens: output, contextBlockLimit: Math.min(manager.inputBudget, input) } };
    }
  }
  return { reservation, spec };
}

export function assertRequestBudget(spec: AgentRunSpec, state: RecoverySnapshot, reservation: number): void {
  const limits = spec.budgetLimits;
  if (!limits) return;
  if ((state.providerAttempts + (state.delegated?.providerAttempts ?? 0)) >= limits.maxProviderAttempts) throw new RuntimeError('MAX_PROVIDER_ATTEMPTS', 'Provider attempt budget exhausted');
  if (consumedTokens(state) + reservation > limits.maxTotalTokens) throw new RuntimeError('TOKEN_BUDGET', 'Token budget cannot cover the next request');
}

export function assertTokenBudget(spec: AgentRunSpec, state: RecoverySnapshot): void {
  if (spec.budgetLimits && consumedTokens(state) > spec.budgetLimits.maxTotalTokens) throw new RuntimeError('TOKEN_BUDGET', 'Token budget exhausted');
}

export function assertToolBudget(spec: AgentRunSpec, state: RecoverySnapshot, calls: number): void {
  if (spec.budgetLimits && state.toolCalls + (state.delegated?.toolCalls ?? 0) + calls > spec.budgetLimits.maxToolCalls) throw new RuntimeError('MAX_TOOL_CALLS', 'Tool call budget exhausted');
}

const activeBudget = new AsyncLocalStorage<{ spec: AgentRunSpec; state: RecoverySnapshot; persist: () => Promise<void>; dispatchSignal?: AbortSignal }>();
export const withBudgetContext = <T>(spec: AgentRunSpec, state: RecoverySnapshot, task: () => T, persist: () => Promise<void>): T =>
  activeBudget.run({ spec, state, persist }, task);

export function withBudgetDispatchSignal<T>(signal: AbortSignal, task: () => T): T {
  const current = activeBudget.getStore();
  return current ? activeBudget.run({ ...current, dispatchSignal: signal }, task) : task();
}

export async function reserveChildBudget(request: { maxIterations: number; budgetLimits?: AgentRunSpec['budgetLimits']; runTimeoutMs?: number }) {
  const current = activeBudget.getStore();
  if (!current?.spec.budgetLimits) return undefined;
  const { spec, state } = current;
  spec.signal?.throwIfAborted(); current.dispatchSignal?.throwIfAborted();
  const limits = spec.budgetLimits!, used = state.delegated ?? { modelSteps: 0, providerAttempts: 0, toolCalls: 0, tokens: 0 }, own = request.budgetLimits ?? limits;
  const maxIterations = Math.min(request.maxIterations, spec.maxIterations - state.modelSteps - used.modelSteps);
  const budgetLimits = {
    maxProviderAttempts: Math.min(own.maxProviderAttempts, Math.floor((limits.maxProviderAttempts - state.providerAttempts - used.providerAttempts) / 2)),
    maxToolCalls: Math.min(own.maxToolCalls, Math.floor((limits.maxToolCalls - state.toolCalls - used.toolCalls) / 2)),
    maxTotalTokens: Math.min(own.maxTotalTokens, Math.floor((limits.maxTotalTokens - consumedTokens(state)) / 2)),
    maxNoProgressSteps: Math.min(own.maxNoProgressSteps, limits.maxNoProgressSteps),
  };
  const remainingMs = state.deadlineAt === undefined ? request.runTimeoutMs : Math.min(request.runTimeoutMs ?? Infinity, state.deadlineAt - Date.now());
  if (maxIterations <= 0 || Object.values(budgetLimits).some(n => n <= 0) || (remainingMs !== undefined && remainingMs <= 0)) throw new RuntimeError('CHILD_BUDGET_EXHAUSTED', 'Parent remaining allowance cannot fund a child');
  state.delegated = { modelSteps: used.modelSteps + maxIterations, providerAttempts: used.providerAttempts + budgetLimits.maxProviderAttempts, toolCalls: used.toolCalls + budgetLimits.maxToolCalls, tokens: used.tokens + budgetLimits.maxTotalTokens };
  await current.persist();
  spec.signal?.throwIfAborted(); current.dispatchSignal?.throwIfAborted();
  return { maxIterations, budgetLimits, runTimeoutMs: remainingMs, signal: spec.signal };
}
