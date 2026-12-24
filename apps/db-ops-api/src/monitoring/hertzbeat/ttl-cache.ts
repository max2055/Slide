export interface TtlEntry<T> {
  value: T;
  expiresAt: number;
}

export function pruneTtlMap<K, V>(map: Map<K, TtlEntry<V>>, currentTime: number, maxEntries: number): void {
  if (map.size < maxEntries) return;
  for (const [key, entry] of map) {
    if (entry.expiresAt <= currentTime) map.delete(key);
  }
  while (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function awaitWithSignal<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
  fallbackAbortError: () => unknown = () => new Error('ABORTED'),
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(signal.reason !== undefined ? signal.reason : fallbackAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason !== undefined ? signal.reason : fallbackAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

export interface ReadThroughCacheOptions<K, V, R = V> {
  values: Map<K, TtlEntry<V>>;
  inFlight: Map<K, Promise<R>>;
  key: K;
  ttlMs: number;
  maxEntries?: number;
  now: () => number;
  signal?: AbortSignal;
  fallbackAbortError?: () => unknown;
  isCurrent: () => boolean;
  wrapCached: (value: V) => R;
  extractCacheable: (result: R) => { store: true; value: V } | { store: false };
  load: () => Promise<R>;
}

/**
 * TTL read-through cache with in-flight deduplication and generation guard.
 * Caller AbortSignals abort only the caller's await without cancelling shared upstream loads.
 */
export async function readThroughTtlCache<K, V, R = V>(opts: ReadThroughCacheOptions<K, V, R>): Promise<R> {
  const { values, inFlight, key, ttlMs, maxEntries, now, signal, fallbackAbortError, isCurrent, wrapCached, extractCacheable, load } = opts;
  if (signal?.aborted) {
    throw signal.reason !== undefined ? signal.reason : (fallbackAbortError ? fallbackAbortError() : new Error('ABORTED'));
  }
  const currentTime = now();
  const cached = values.get(key);
  if (cached && cached.expiresAt > currentTime) {
    return wrapCached(cached.value);
  }
  if (cached) values.delete(key);

  let pending = inFlight.get(key);
  if (!pending) {
    pending = load().then((result) => {
      if (isCurrent() && ttlMs > 0) {
        const extracted = extractCacheable(result);
        if (extracted.store) {
          const storedAt = now();
          if (maxEntries !== undefined) pruneTtlMap(values, storedAt, maxEntries);
          values.set(key, { value: extracted.value, expiresAt: storedAt + ttlMs });
        }
      }
      return result;
    }).finally(() => {
      if (inFlight.get(key) === pending) {
        inFlight.delete(key);
      }
    });
    inFlight.set(key, pending);
    void pending.catch(() => undefined);
  }
  return awaitWithSignal(pending, signal, fallbackAbortError);
}
