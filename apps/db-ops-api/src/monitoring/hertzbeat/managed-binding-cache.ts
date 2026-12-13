import type { HertzBeatBinding } from './bindings.js';
import { loadManagedBindings } from './managed-bindings.js';

export interface ManagedBindingCache {
  load(): Promise<{ bindings: readonly HertzBeatBinding[]; revision: string }>;
  invalidate(): void;
}

/**
 * Bounded single-flight + short-TTL cache for reader-server's managed monitor
 * bindings. Prevents every concurrent `/v1/read` RPC from querying MySQL on the
 * 4-connection pool, while allowing immediate invalidation on any `/v1/manage-*`
 * write operation.
 */
export function createManagedBindingCache(
  pool: Parameters<typeof loadManagedBindings>[0],
  staticBindings: readonly HertzBeatBinding[],
  options: { ttlMs?: number; now?: () => number } = {},
): ManagedBindingCache {
  const ttlMs = options.ttlMs ?? 2_000;
  const now = options.now ?? Date.now;
  let cached: { bindings: readonly HertzBeatBinding[]; revision: string; expiresAt: number } | undefined;
  let inFlight: Promise<{ bindings: readonly HertzBeatBinding[]; revision: string }> | undefined;
  let version = 0;

  return {
    async load() {
      if (cached && ttlMs > 0 && now() < cached.expiresAt) {
        return { bindings: cached.bindings, revision: cached.revision };
      }
      if (inFlight) return inFlight;
      const loadVersion = version;
      const pending = (async () => {
        try {
          const bindings = await loadManagedBindings(pool, staticBindings);
          const revision = JSON.stringify(bindings);
          if (loadVersion === version && ttlMs > 0) {
            cached = { bindings, revision, expiresAt: now() + ttlMs };
          }
          return { bindings, revision };
        } finally {
          if (inFlight === pending) inFlight = undefined;
        }
      })();
      inFlight = pending;
      return pending;
    },
    invalidate() {
      version++;
      cached = undefined;
      inFlight = undefined;
    },
  };
}
