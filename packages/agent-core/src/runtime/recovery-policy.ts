import type { LLMResponse } from '../types.js';

export type RecoveryKind = 'empty' | 'continuation' | 'stream' | 'repetition' | 'context';
export interface RecoverySnapshot {
  schemaVersion: 1; modelSteps: number; providerAttempts: number; toolCalls: number; total: number;
  counts: Record<RecoveryKind, number>; unknownRequests: number; reservedTokens: number; usage: Record<string, number>;
  delegated?: { modelSteps: number; providerAttempts: number; toolCalls: number; tokens: number };
  deadlineAt?: number; timing?: { cycleMs: number; providerMs: number };
  noProgressSteps?: number; progressEvidence?: string[]; progressCandidate?: string; progressKeyId?: string; progressRunId?: string;
}
export interface RecoveryLimits { total?: number; empty?: number; continuation?: number; stream?: number; repetition?: number; context?: number; }
const defaults = { total: 8, empty: 2, continuation: 3, stream: 2, repetition: 2, context: 4 };
const MAX_LIMITS: Record<keyof typeof defaults, number> = { total: 20, empty: 4, continuation: 6, stream: 5, repetition: 4, context: 8 };
const RECOVERY_KINDS: readonly RecoveryKind[] = ['empty', 'continuation', 'stream', 'repetition', 'context'];
const CONTEXT_OVERFLOW_CODES = new Set(['context_length_exceeded', 'context_window_exceeded', 'max_tokens_exceeded', 'prompt_too_long', 'input_too_long', 'model_context_window_exceeded']);
const TRANSIENT_CODES = new Set(['rate_limit_exceeded', 'llm_rate_limited', 'llm_provider_unavailable', 'incomplete_stream', 'apiconnectionerror', 'overloaded_error', 'service_unavailable']);

export class RuntimeError extends Error {
  constructor(
    readonly code: string, message: string, readonly source: 'provider' | 'runtime' | 'tool' = 'runtime',
    readonly retryable = false, readonly recoverable = false, readonly causeCode?: string,
    readonly providerStatus?: number, readonly attemptId?: number,
  ) { super(message); this.name = 'RuntimeError'; }
}

export function runtimeError(error: unknown, attemptId?: number): RuntimeError {
  if (error instanceof RuntimeError) return new RuntimeError(error.code, error.message, error.source, error.retryable, error.recoverable, error.causeCode, error.providerStatus, attemptId ?? error.attemptId);
  const e = error as Partial<LLMResponse> & { message?: string; code?: string; status?: number; name?: string };
  const status = e?.providerStatus ?? e?.status, cause = e?.errorCode ?? e?.code, message = e?.error ?? e?.message ?? String(error);
  const normalizedCause = (cause ?? '').trim().toLowerCase();
  if (status === 401 || status === 403 || normalizedCause === 'llm_authentication_failed') return new RuntimeError('PROVIDER_AUTH', message, 'provider', false, false, cause, status, attemptId);
  if (CONTEXT_OVERFLOW_CODES.has(normalizedCause) || /context_length_exceeded|context window|prompt is too long|maximum context|too many tokens|exceeds the context/i.test((cause ?? '') + ' ' + message)) {
    return new RuntimeError('CONTEXT_OVERFLOW', message, 'provider', false, false, cause, status, attemptId);
  }
  const network = TRANSIENT_CODES.has(normalizedCause)
    || /INCOMPLETE_STREAM|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND|UND_ERR|APIConnectionError/.test(cause ?? e?.name ?? '')
    || /connection error|fetch failed|socket hang up|terminated/i.test(message);
  const retryable = status === 429 || (status !== undefined && status >= 500 && status <= 599) || network;
  return new RuntimeError(e?.errorKind === 'timeout' ? 'MODEL_REQUEST_TIMEOUT' : retryable ? 'PROVIDER_TRANSIENT' : 'PROVIDER_ERROR', message, 'provider', retryable, retryable, cause, status, attemptId);
}

export function exponentialJitterBackoffMs(attempt: number, retryAfterMs?: number, rand = Math.random): number {
  const n = Math.max(1, Math.trunc(attempt));
  const base = Math.min(30_000, 1000 * Math.pow(2, n - 1));
  const jittered = Math.round(base * (0.75 + Math.min(1, Math.max(0, rand())) * 0.5));
  return Math.max(jittered, Number.isFinite(retryAfterMs) && (retryAfterMs ?? 0) > 0 ? Math.trunc(retryAfterMs!) : 0);
}

export function cancellationError(signal?: AbortSignal): RuntimeError {
  const reason = signal?.reason;
  if (reason instanceof RuntimeError) return reason;
  const deadline = /TIMED_OUT|TIMEOUT|deadline|超时/i.test(String(reason?.code ?? reason?.message ?? ''));
  return new RuntimeError(deadline ? 'RUN_DEADLINE' : 'USER_CANCELLED', deadline ? 'Run deadline exceeded' : 'Cancelled');
}

export class RecoveryPolicy {
  readonly state: RecoverySnapshot;
  readonly limits: typeof defaults;
  constructor(snapshot?: unknown, limits: RecoveryLimits = {}) {
    this.limits = { ...defaults, ...limits };
    for (const [key, value] of Object.entries(this.limits)) if (!Number.isSafeInteger(value) || value < 0 || value > MAX_LIMITS[key as keyof typeof defaults]) throw new Error('Invalid recovery limit');
    this.state = snapshot === undefined
      ? { schemaVersion: 1, modelSteps: 0, providerAttempts: 0, toolCalls: 0, total: 0, counts: { empty: 0, continuation: 0, stream: 0, repetition: 0, context: 0 }, unknownRequests: 0, reservedTokens: 0, usage: {} }
      : validateRecoverySnapshot(snapshot);
  }
  consume(kind: RecoveryKind): boolean {
    if (this.state.total >= this.limits.total || this.state.counts[kind] >= this.limits[kind]) return false;
    this.state.total++; this.state.counts[kind]++; return true;
  }
  snapshot(): RecoverySnapshot { return validateRecoverySnapshot(this.state); }
}

export function validateRecoverySnapshot(value: unknown): RecoverySnapshot {
  const s = value as RecoverySnapshot;
  const nonNegInt = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  if (!s || s.schemaVersion !== 1 || !s.counts || !s.usage || ![s.modelSteps, s.providerAttempts, s.toolCalls, s.total, s.unknownRequests, s.reservedTokens].every(nonNegInt)
    || !RECOVERY_KINDS.every(k => nonNegInt(s.counts[k])) || s.total !== Object.values(s.counts).reduce((a, b) => a + b, 0)
    || s.providerAttempts < s.modelSteps || !Object.values(s.usage).every(nonNegInt)) throw new RuntimeError('INVALID_CHECKPOINT', 'Invalid runtime recovery checkpoint');
  if (s.delegated && ![s.delegated.modelSteps, s.delegated.providerAttempts, s.delegated.toolCalls, s.delegated.tokens].every(nonNegInt)) throw new RuntimeError('INVALID_CHECKPOINT', 'Invalid delegated allowance');
  if (s.timing && (!nonNegInt(s.timing.cycleMs) || !nonNegInt(s.timing.providerMs) || s.timing.providerMs > s.timing.cycleMs)) throw new RuntimeError('INVALID_CHECKPOINT', 'Invalid runtime timing');
  if (s.deadlineAt !== undefined && !nonNegInt(s.deadlineAt)) throw new RuntimeError('INVALID_CHECKPOINT', 'Invalid persisted deadline');
  if (s.noProgressSteps !== undefined && !nonNegInt(s.noProgressSteps)) throw new RuntimeError('INVALID_CHECKPOINT', 'Invalid progress counter');
  if (s.progressRunId !== undefined && (typeof s.progressRunId !== 'string' || !/^[a-f0-9-]{36}$/.test(s.progressRunId))) throw new RuntimeError('INVALID_CHECKPOINT', 'Invalid progress run ID');
  if (s.progressKeyId !== undefined && (typeof s.progressKeyId !== 'string' || !/^[a-f0-9-]{36}$/.test(s.progressKeyId))) throw new RuntimeError('INVALID_CHECKPOINT', 'Invalid progress key ID');
  if (s.progressEvidence !== undefined && (!Array.isArray(s.progressEvidence) || s.progressEvidence.length > 256 || !s.progressEvidence.every(h => /^[a-f0-9]{64}$/.test(h)))) throw new RuntimeError('INVALID_CHECKPOINT', 'Invalid progress evidence');
  if (s.progressCandidate !== undefined && !/^[a-f0-9]{64}$/.test(s.progressCandidate)) throw new RuntimeError('INVALID_CHECKPOINT', 'Invalid candidate progress fingerprint');
  return {
    ...(s.timing ? { timing: { cycleMs: s.timing.cycleMs, providerMs: s.timing.providerMs } } : {}),
    ...(s.delegated ? { delegated: { modelSteps: s.delegated.modelSteps, providerAttempts: s.delegated.providerAttempts, toolCalls: s.delegated.toolCalls, tokens: s.delegated.tokens } } : {}),
    ...(s.deadlineAt !== undefined ? { deadlineAt: s.deadlineAt } : {}), ...(s.noProgressSteps !== undefined ? { noProgressSteps: s.noProgressSteps } : {}),
    ...(s.progressRunId ? { progressRunId: s.progressRunId } : {}), ...(s.progressKeyId ? { progressKeyId: s.progressKeyId } : {}),
    ...(s.progressEvidence ? { progressEvidence: [...s.progressEvidence] } : {}), ...(s.progressCandidate ? { progressCandidate: s.progressCandidate } : {}),
    schemaVersion: 1, modelSteps: s.modelSteps, providerAttempts: s.providerAttempts, toolCalls: s.toolCalls, total: s.total,
    counts: { empty: s.counts.empty, continuation: s.counts.continuation, stream: s.counts.stream, repetition: s.counts.repetition, context: s.counts.context },
    unknownRequests: s.unknownRequests, reservedTokens: s.reservedTokens,
    usage: Object.fromEntries(Object.entries(s.usage).filter(([k]) => ['prompt_tokens', 'completion_tokens', 'cached_tokens'].includes(k))),
  };
}

export function backoff(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cancel = () => { clearTimeout(timer); signal?.removeEventListener('abort', cancel); reject(cancellationError(signal)); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', cancel); resolve(); }, ms);
    if (signal?.aborted) { cancel(); return; }
    signal?.addEventListener('abort', cancel, { once: true });
  });
}
