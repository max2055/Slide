export const DEFAULT_AUTHORITY_WATCH_INITIAL_MS = 250;
export const DEFAULT_AUTHORITY_WATCH_MAX_MS = 2_000;

const requestWakeListeners = new Map<string, Set<() => void>>();

export function onInvestigationRequestWake(requestId: string, listener: () => void): () => void {
  let listeners = requestWakeListeners.get(requestId);
  if (!listeners) requestWakeListeners.set(requestId, listeners = new Set());
  listeners.add(listener);
  return () => {
    const current = requestWakeListeners.get(requestId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) requestWakeListeners.delete(requestId);
  };
}

export function notifyInvestigationRequestWake(requestId: string): void {
  const listeners = requestWakeListeners.get(requestId);
  if (!listeners?.size) return;
  for (const listener of [...listeners]) {
    try { listener(); } catch { /* isolate wake listeners */ }
  }
}

export interface ExecutionAuthorityWatchOptions {
  requestId: string; signal: AbortSignal; check: () => Promise<unknown>;
  onFailure: (error: unknown) => void; initialIntervalMs?: number; maxIntervalMs?: number;
}
export interface ExecutionAuthorityWatcher { wake(): void; stop(): Promise<void>; }

export function watchExecutionAuthority(options: ExecutionAuthorityWatchOptions): ExecutionAuthorityWatcher {
  const initialMs = Number.isFinite(options.initialIntervalMs) ? Math.max(1, Math.floor(options.initialIntervalMs!)) : DEFAULT_AUTHORITY_WATCH_INITIAL_MS;
  const maxMs = Math.max(initialMs, Number.isFinite(options.maxIntervalMs) ? Math.floor(options.maxIntervalMs!) : DEFAULT_AUTHORITY_WATCH_MAX_MS);
  const { requestId, signal, check, onFailure } = options;
  let stopped = false, checking = false, recheck = false, nextDelay = initialMs;
  let timer: ReturnType<typeof setTimeout> | undefined, pending: Promise<void> = Promise.resolve(), unsub = () => {};

  const clearTimer = () => { if (timer !== undefined) { clearTimeout(timer); timer = undefined; } };
  const cleanup = () => { clearTimer(); unsub(); unsub = () => {}; signal.removeEventListener('abort', cleanup); };
  const schedule = (ms: number) => {
    if (stopped || signal.aborted) return;
    clearTimer();
    timer = setTimeout(() => { timer = undefined; run(false); }, ms);
    timer.unref?.();
  };
  const run = (fromWake: boolean) => {
    if (stopped || signal.aborted || checking) return;
    checking = true; recheck = false; clearTimer();
    let ok = false;
    pending = Promise.resolve().then(() => check()).then(
      () => { ok = true; },
      error => { if (!stopped && !signal.aborted) try { onFailure(error); } catch { /* isolate */ } },
    ).then(() => {
      checking = false;
      if (stopped || signal.aborted || !ok) return;
      if (recheck) { run(true); return; }
      nextDelay = fromWake ? initialMs : Math.min(maxMs, nextDelay * 2);
      schedule(nextDelay);
    });
  };
  const wake = () => { if (!stopped && !signal.aborted) checking ? (recheck = true) : run(true); };

  if (!signal.aborted) {
    signal.addEventListener('abort', cleanup, { once: true });
    unsub = onInvestigationRequestWake(requestId, wake);
    schedule(nextDelay);
  }
  return { wake, stop: () => { stopped = true; cleanup(); return pending; } };
}
