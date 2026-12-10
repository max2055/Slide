import { WebSocket } from 'ws';

export interface SocketWriteLimits {
  maxPendingBytes?: number;
  maxPendingEvents?: number;
  closeTimeoutMs?: number;
}

/** Transport acceptance is not browser consumption. A slow peer is evicted;
 * it must reconnect and query authorized durable history/run.snapshot. */
export class BoundedSocketWriter {
  private readonly pending = new WeakMap<WebSocket, { bytes: number; events: number; stopped: boolean }>();
  private readonly guards = new WeakMap<WebSocket, (payload: Record<string, unknown>) => boolean | Promise<boolean>>();
  private readonly queued = new WeakMap<WebSocket, { tail: Promise<void>; bytes: number; events: number; stopped: boolean }>();
  setGuard(ws: WebSocket, guard: (payload: Record<string, unknown>) => boolean | Promise<boolean>): void { this.guards.set(ws, guard); }
  authorizationTail(ws: WebSocket): Promise<void> | undefined { return this.queued.get(ws)?.tail; }
  readonly maxBytes: number;
  readonly maxEvents: number;
  readonly closeTimeoutMs: number;

  constructor(limits: SocketWriteLimits = {}, private readonly onFailure?: (code: string) => void) {
    this.maxBytes = limits.maxPendingBytes ?? 1024 * 1024;
    this.maxEvents = limits.maxPendingEvents ?? 128;
    this.closeTimeoutMs = limits.closeTimeoutMs ?? 1000;
    for (const value of [this.maxBytes, this.maxEvents, this.closeTimeoutMs]) {
      if (!Number.isSafeInteger(value) || value <= 0) throw new Error('Invalid WS write limit');
    }
  }

  send(ws: WebSocket, serialized: string, meta?: Record<string, unknown>): boolean {
    const guard = this.guards.get(ws);
    if (!guard) return this.sendRaw(ws, serialized);
    if (ws.readyState !== WebSocket.OPEN) return false;
    const existingQueue = this.queued.get(ws);
    if (existingQueue?.stopped) return false;
    // Fast path: when no async guard work is queued, allow synchronous guards
    // (e.g. lease-backed streaming deltas) to bypass Promise allocation & JSON.parse.
    if (!existingQueue || existingQueue.events === 0) {
      // Enforce capacity limit BEFORE invoking guard so an oversized frame cannot
      // abandon an async guard Promise as an unhandled rejection.
      const bytes = Buffer.byteLength(serialized, 'utf8') + 14;
      if (bytes > this.maxBytes) {
        this.evictSlowConsumer(ws, existingQueue);
        return false;
      }
      let verdict: boolean | Promise<boolean>;
      try { verdict = guard(meta ?? JSON.parse(serialized)); }
      catch { ws.close(1013, 'Service unavailable'); return false; }
      if (typeof verdict === 'boolean') {
        return verdict ? this.sendRaw(ws, serialized) : true;
      }
      return this.enqueueGuard(ws, serialized, meta, () => verdict, verdict);
    }
    return this.enqueueGuard(ws, serialized, meta, () => guard(meta ?? JSON.parse(serialized)));
  }

  private evictSlowConsumer(
    ws: WebSocket,
    queue?: { bytes: number; events: number; stopped: boolean },
  ): void {
    if (queue) queue.stopped = true;
    this.onFailure?.('WS_SLOW_CONSUMER');
    ws.close(4009, 'Slow consumer');
    const timer = setTimeout(() => ws.terminate(), this.closeTimeoutMs);
    timer.unref();
    ws.once('close', () => clearTimeout(timer));
  }

  private enqueueGuard(
    ws: WebSocket,
    serialized: string,
    _meta: Record<string, unknown> | undefined,
    runGuard: () => boolean | Promise<boolean>,
    startedVerdict?: Promise<boolean>,
  ): boolean {
    let queue = this.queued.get(ws);
    if (!queue) { queue = { tail: Promise.resolve(), bytes: 0, events: 0, stopped: false }; this.queued.set(ws, queue); }
    if (queue.stopped) {
      startedVerdict?.catch(() => {});
      return false;
    }
    const bytes = Buffer.byteLength(serialized, 'utf8') + 14;
    if (queue.bytes + bytes > this.maxBytes || queue.events >= this.maxEvents) {
      startedVerdict?.catch(() => {});
      this.evictSlowConsumer(ws, queue);
      return false;
    }
    queue.bytes += bytes; queue.events++;
    const state = queue;
    state.tail = state.tail.then(async () => {
      if (ws.readyState === WebSocket.OPEN && await runGuard()) this.sendRaw(ws, serialized);
    }).catch(() => { ws.close(1013, 'Service unavailable'); }).finally(() => { state.bytes -= bytes; state.events--; });
    return true;
  }

  private sendRaw(ws: WebSocket, serialized: string): boolean {
    if (ws.readyState !== WebSocket.OPEN) return false;
    let state = this.pending.get(ws);
    if (!state) {
      state = { bytes: 0, events: 0, stopped: false };
      this.pending.set(ws, state);
      const connection = state;
      ws.once('close', () => { connection.stopped = true; });
    }
    if (state.stopped) return false;
    const bytes = Buffer.byteLength(serialized, 'utf8') + 14; // upper bound on WS frame header
    if (Math.max(state.bytes, ws.bufferedAmount) + bytes > this.maxBytes || state.events >= this.maxEvents) {
      state.stopped = true;
      this.onFailure?.('WS_SLOW_CONSUMER');
      ws.close(4009, 'Slow consumer; reconnect for history/snapshot');
      const timer = setTimeout(() => ws.terminate(), this.closeTimeoutMs);
      timer.unref();
      ws.once('close', () => clearTimeout(timer));
      return false;
    }
    state.bytes += bytes; state.events++;
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true; state.bytes -= bytes; state.events--;
      if (error && !state.stopped) {
        state.stopped = true;
        this.onFailure?.('WS_WRITE_FAILED');
        ws.terminate();
      }
    };
    try { ws.send(serialized, finish); }
    catch (error) { finish(error instanceof Error ? error : new Error('WS send failed')); return false; }
    return true;
  }
}
