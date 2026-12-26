import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createDeferred } from './helpers/index.js';
import { collectCancelEvents, isDirectExecution, type CancelQualificationSocket, type CancelQualificationWatch } from '../../../tests/qualification/assert-agent-run-cancel.js';

class FakeSocket implements CancelQualificationSocket {
  sent: string[] = [];
  closeCount = 0;
  private listeners: Record<string, Array<(payload?: unknown) => void>> = {};
  send(data: string) { this.sent.push(data); }
  close() { this.closeCount += 1; }
  on(event: 'open' | 'message' | 'error', listener: (payload?: unknown) => void) { (this.listeners[event] ??= []).push(listener); }
  emit(event: 'open' | 'message' | 'error', payload?: unknown) { for (const fn of this.listeners[event] ?? []) fn(payload); }
  types(): string[] { return this.sent.map((frame) => JSON.parse(frame).type as string); }
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
const restores: Array<() => void> = [];
afterEach(() => { while (restores.length) restores.pop()!(); });

function installTimerProbe() {
  const origSet = globalThis.setTimeout, origClear = globalThis.clearTimeout;
  const entries: Array<{ ms: number; fired: boolean; cleared: boolean }> = [];
  const byHandle = new Map<unknown, { ms: number; fired: boolean; cleared: boolean }>();
  globalThis.setTimeout = ((fn: TimerHandler, ms?: number, ...args: unknown[]) => {
    const entry = { ms: Number(ms ?? 0), fired: false, cleared: false };
    entries.push(entry);
    const handle = origSet(function (this: unknown, ...inner: unknown[]) {
      entry.fired = true;
      if (typeof fn === 'function') return Reflect.apply(fn, this, inner);
    } as TimerHandler, ms, ...(args as []));
    byHandle.set(handle, entry);
    return handle;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((handle?: unknown) => {
    const entry = byHandle.get(handle);
    if (entry && !entry.fired) entry.cleared = true;
    return origClear(handle as never);
  }) as typeof clearTimeout;
  restores.push(() => { globalThis.setTimeout = origSet; globalThis.clearTimeout = origClear; });
  return entries;
}

async function until(check: () => boolean, label: string) {
  const deadline = Date.now() + 1_000;
  while (!check() && Date.now() < deadline) await delay(5);
  expect(check(), label).toBe(true);
}

async function capture(run: () => Promise<unknown>) {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    try { const value = await run(); await delay(30); return { value, unhandled }; }
    catch (error) { await delay(30); return { error, unhandled }; }
  } finally { process.off('unhandledRejection', onUnhandled); }
}

function arm(options: Partial<CancelQualificationWatch> & Pick<CancelQualificationWatch, 'findRunId'>) {
  const socket = new FakeSocket();
  let dbOpen = true, queriedWhileClosed = 0;
  const wrappedFind = options.findRunId;
  const pending = collectCancelEvents({
    connect: () => socket, messageId: 'message-1', idempotencyKey: 'idem-1', timeoutMs: 5_000, maxPolls: 40, pollDelayMs: 5, ...options,
    findRunId: async () => { const runId = await wrappedFind(); if (!dbOpen) queriedWhileClosed += 1; return runId; },
  });
  const settled = pending.then((value) => ({ ok: true as const, value }), (error) => ({ ok: false as const, error }));
  return {
    socket, pending, settled, closeDb: () => { dbOpen = false; }, queriedWhileClosed: () => queriedWhileClosed,
    begin() {
      socket.emit('open');
      socket.emit('message', JSON.stringify({ type: 'auth_ok' }));
      socket.emit('message', JSON.stringify({ type: 'session.created', sessionKey: 'session-1' }));
    },
  };
}

describe('cancel qualification poll lifecycle', () => {
  it('direct execution matches only the resolved script path', () => {
    const script = fileURLToPath(pathToFileURL('/tmp/assert-agent-run-cancel.ts'));
    expect(isDirectExecution(script, pathToFileURL(script).href)).toBe(true);
    expect(isDirectExecution('/tmp/other.ts', pathToFileURL(script).href)).toBe(false);
    expect(isDirectExecution(undefined, pathToFileURL(script).href)).toBe(false);
    expect(isDirectExecution()).toBe(false);
  });

  it('query failure and unclaimed run reject once, clear timeout, close socket, and stop polling', async () => {
    const entries = installTimerProbe();
    const cause = new Error('select failed');
    let failCalls = 0;
    const h1 = arm({ timeoutMs: 4_321, findRunId: async () => { failCalls += 1; await delay(15); throw cause; } });
    h1.begin();
    const o1 = await capture(() => h1.pending);
    h1.closeDb();
    expect(o1.error).toBe(cause);
    expect([failCalls, h1.socket.closeCount, h1.queriedWhileClosed()]).toEqual([1, 1, 0]);
    expect(h1.socket.types()).toEqual(['auth', 'chat.send']);
    expect(o1.unhandled).toEqual([]);
    expect(entries.find((e) => e.ms === 4_321)).toMatchObject({ cleared: true, fired: false });
    await delay(20);
    expect(failCalls).toBe(1);

    let pollCalls = 0;
    const h2 = arm({ timeoutMs: 4_322, maxPolls: 3, pollDelayMs: 5, findRunId: async () => { pollCalls += 1; return undefined; } });
    h2.begin();
    const o2 = await capture(() => h2.pending);
    h2.closeDb();
    expect(String((o2.error as Error).message)).toMatch(/cancelled run was never claimed/);
    expect([pollCalls, h2.socket.closeCount, h2.queriedWhileClosed()]).toEqual([3, 1, 0]);
    expect(h2.socket.types()).toEqual(['auth', 'chat.send']);
    expect(o2.unhandled).toEqual([]);
    expect(entries.find((e) => e.ms === 4_322)).toMatchObject({ cleared: true, fired: false });
    await delay(30);
    expect(pollCalls).toBe(3);
  });

  it('timeout keeps its own cause, waits for the in-flight lookup, and ignores the late query error', async () => {
    const entries = installTimerProbe();
    const started = createDeferred<void>(), lookup = createDeferred<string | undefined>();
    let calls = 0, sawSettle = false;
    const harness = arm({ timeoutMs: 30, findRunId: () => { calls += 1; started.resolve(); return lookup.promise; } });
    void harness.settled.then(() => { sawSettle = true; });
    harness.begin();
    await started.promise;
    await until(() => harness.socket.closeCount === 1, 'socket closed on timeout');
    expect([sawSettle, calls]).toEqual([false, 1]);
    const late = new Error('lookup failed after timeout');
    lookup.reject(late);
    const outcome = await capture(() => harness.settled);
    harness.closeDb();
    const settled = outcome.value as { ok: false; error: Error };
    expect(settled.ok).toBe(false);
    expect(settled.error.message).toMatch(/agent cancellation qualification timed out/);
    expect(settled.error).not.toBe(late);
    expect([harness.socket.closeCount, harness.queriedWhileClosed()]).toEqual([1, 0]);
    expect(outcome.unhandled).toEqual([]);
    expect(harness.socket.types()).toEqual(['auth', 'chat.send']);
    expect(entries.find((e) => e.ms === 30)?.fired).toBe(true);
  });

  it('cancel event during lookup waits for poll stop, and claimed run sends one chat.cancel', async () => {
    const entries = installTimerProbe();
    const started = createDeferred<void>(), lookup = createDeferred<string>();
    let sawSettle = false;
    const h1 = arm({ timeoutMs: 4_321, findRunId: () => { started.resolve(); return lookup.promise; } });
    void h1.settled.then(() => { sawSettle = true; });
    h1.begin();
    await started.promise;
    await until(() => h1.socket.types().includes('chat.send'), 'chat.send emitted');
    const cancelledFrame = JSON.stringify({
      type: 'stream.delta',
      projection: { version: 1, runId: 'run-1', attempt: 1, sequence: 1, operations: [{ type: 'run.terminal', outcome: 'cancelled' }] },
    });
    const hasCancelledTerminal = (events: Array<Record<string, unknown>>) => events.some((e) =>
      e.type === 'stream.delta' && Array.isArray((e.projection as { operations?: Array<{ type?: string; outcome?: string }> } | undefined)?.operations)
      && ((e.projection as { operations: Array<{ type?: string; outcome?: string }> }).operations).some((o) => o.type === 'run.terminal' && o.outcome === 'cancelled'));
    h1.socket.emit('message', cancelledFrame);
    await delay(20);
    expect([sawSettle, h1.socket.closeCount]).toEqual([false, 1]);
    lookup.resolve('run-1');
    const outcome = await capture(() => h1.settled);
    h1.closeDb();
    const settled = outcome.value as { ok: true; value: Array<Record<string, unknown>> };
    expect(settled.ok).toBe(true);
    expect(hasCancelledTerminal(settled.value)).toBe(true);
    expect(h1.socket.types()).toEqual(['auth', 'chat.send']);
    expect(h1.queriedWhileClosed()).toBe(0);
    expect(outcome.unhandled).toEqual([]);
    expect(entries.find((e) => e.ms === 4_321)).toMatchObject({ cleared: true, fired: false });

    const h2 = arm({ findRunId: async () => 'run-42' });
    h2.begin();
    await until(() => h2.socket.types().includes('chat.cancel'), 'chat.cancel emitted');
    expect(JSON.parse(h2.socket.sent.at(-1) ?? '{}')).toEqual({ type: 'chat.cancel', runId: 'run-42', sessionKey: 'session-1' });
    h2.socket.emit('message', cancelledFrame);
    expect(hasCancelledTerminal(await h2.pending)).toBe(true);
    expect(h2.socket.types()).toEqual(['auth', 'chat.send', 'chat.cancel']);
    expect(h2.socket.closeCount).toBe(1);
  });
});
