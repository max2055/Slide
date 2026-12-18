export const DEFAULT_AUTHORITY_WATCH_INITIAL_MS = 250;
export const DEFAULT_AUTHORITY_WATCH_MAX_MS = 2_000;

const requestWakeListeners = new Map<string, Set<() => void>>();

/** Subscribe to in-process wake hints for an active investigation request.
 * Wakes are advisory only: callers must still re-verify authoritative DB state. */
export function onInvestigationRequestWake(requestId: string, listener: () => void): () => void {
  let listeners = requestWakeListeners.get(requestId);
  if (!listeners) {
    listeners = new Set();
    requestWakeListeners.set(requestId, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = requestWakeListeners.get(requestId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) requestWakeListeners.delete(requestId);
  };
}

/** Notify active in-process watchers after committing a durable change (e.g. cancel). */
export function notifyInvestigationRequestWake(requestId: string): void {
  const listeners = requestWakeListeners.get(requestId);
  if (!listeners || listeners.size === 0) return;
  for (const listener of Array.from(listeners)) {
    try {
      listener();
    } catch {
      /* isolate wake listeners; durable DB state remains authoritative */
    }
  }
}

export interface ExecutionAuthorityWatchOptions {
  requestId: string;
  signal: AbortSignal;
  check: () => Promise<unknown>;
  onFailure: (error: unknown) => void;
  initialIntervalMs?: number;
  maxIntervalMs?: number;
}

export interface ExecutionAuthorityWatcher {
  wake(): void;
  stop(): Promise<void>;
}

/** Event-driven authority/cancel watcher with bounded exponential backoff fallback
 * for cross-process DB updates (external cancel, ACL withdrawal, or lease loss). */
export function watchExecutionAuthority(options: ExecutionAuthorityWatchOptions): ExecutionAuthorityWatcher {
  const initialIntervalMs = Number.isFinite(options.initialIntervalMs)
    ? Math.max(1, Math.floor(options.initialIntervalMs!))
    : DEFAULT_AUTHORITY_WATCH_INITIAL_MS;
  const maxIntervalMs = Number.isFinite(options.maxIntervalMs)
    ? Math.max(initialIntervalMs, Math.floor(options.maxIntervalMs!))
    : Math.max(initialIntervalMs, DEFAULT_AUTHORITY_WATCH_MAX_MS);
  const { requestId, signal, check, onFailure } = options;

  let stopped = false;
  let checking = false;
  let recheckRequested = false;
  let nextDelayMs = initialIntervalMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<void> = Promise.resolve();
  let unsubscribe = () => {};

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const cleanup = () => {
    clearTimer();
    unsubscribe();
    unsubscribe = () => {};
    signal.removeEventListener('abort', onAbort);
  };

  const schedule = (delayMs: number) => {
    if (stopped || signal.aborted) return;
    clearTimer();
    timer = setTimeout(() => {
      timer = undefined;
      run(false);
    }, delayMs);
    timer.unref?.();
  };

  const run = (fromWake: boolean) => {
    if (stopped || signal.aborted || checking) return;
    checking = true;
    recheckRequested = false;
    clearTimer();
    let succeeded = false;
    pending = Promise.resolve()
      .then(() => check())
      .then(
        () => {
          succeeded = true;
        },
        (error) => {
          if (stopped || signal.aborted) return;
          try {
            onFailure(error);
          } catch {
            /* avoid unhandled rejection in background watcher */
          }
        },
      )
      .then(() => {
        checking = false;
        if (stopped || signal.aborted || !succeeded) return;
        if (recheckRequested) {
          run(true);
          return;
        }
        nextDelayMs = fromWake ? initialIntervalMs : Math.min(maxIntervalMs, nextDelayMs * 2);
        schedule(nextDelayMs);
      });
  };

  const wake = () => {
    if (stopped || signal.aborted) return;
    if (checking) {
      recheckRequested = true;
      return;
    }
    run(true);
  };

  const onAbort = () => {
    cleanup();
  };

  if (!signal.aborted) {
    signal.addEventListener('abort', onAbort, { once: true });
    unsubscribe = onInvestigationRequestWake(requestId, wake);
    schedule(nextDelayMs);
  }

  return {
    wake,
    stop() {
      stopped = true;
      cleanup();
      return pending;
    },
  };
}
