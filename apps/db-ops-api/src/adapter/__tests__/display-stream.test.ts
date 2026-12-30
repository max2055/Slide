import { afterEach, describe, expect, it, vi } from 'vitest';
import { DisplayStreamAuthority, loadDisplayStreamLimits } from '../display-stream.js';
import { createMessageProjection, reduceMessageProjection, type ProjectionFrame, type ProjectionOperation } from '@slide/agent-core/message-projection';
import { reduceDisplayStream, type DisplayStreamEvent, type DisplayStreamState } from '@slide/agent-core/display-stream';

afterEach(() => vi.useRealTimers());
function fixture(limits = {}) {
  const hub = new DisplayStreamAuthority(limits);
  let state = createMessageProjection('run');
  hub.start('session', 'run', 'turn', () => state);
  const events: DisplayStreamEvent[] = [];
  hub.watch({}, 'session', 'sub', e => { events.push(structuredClone(e)); return true; });
  const publish = (...operations: ProjectionOperation[]) => {
    const frame: ProjectionFrame = { version: 1, runId: 'run', attempt: 1, sequence: state.sequence + 1, operations };
    state = reduceMessageProjection(state, frame); hub.publish('session', frame); return state;
  };
  return { hub, events, publish, state: () => state };
}
const start: ProjectionOperation = { type: 'part.start', messageId: 'message', part: { id: 'part', type: 'text', text: 'first', source: 'fact', status: 'partial' } };
const reduceAll = (sub: string, events: DisplayStreamEvent[]) =>
  events.reduce<DisplayStreamState>((acc, e) => reduceDisplayStream(acc, e).state, { subscriptionId: sub, recovering: true });

describe('synchronous bounded display authority', () => {
  it('MAX-454 rejects rollback/invalid frames, preserves ended-part watermarks, and handles cold history cursors', () => {
    const f = fixture();
    try {
      f.hub.publish('session', { version: 1, runId: 'run', attempt: 2, sequence: 1, operations: [{ type: 'run.status', phase: 'preparing' }] });
      const accepted = structuredClone(f.events.at(-1)!);
      f.hub.publish('session', { version: 1, runId: 'run', attempt: 1, sequence: 2, operations: [{ type: 'run.status', phase: 'saving' }] });
      f.hub.publish('session', { version: 1, runId: 'run', attempt: 2, sequence: 3, operations: [{ type: 'run.status', phase: 'saving' }, { type: 'invalid' } as unknown as ProjectionOperation] });
      expect(f.events.at(-1)).toEqual(accepted);
      const fresh: DisplayStreamEvent[] = [];
      f.hub.watch({}, 'session', 'fresh', e => { fresh.push(e); return true; });
      expect(fresh[0].stream.toSeq).toBe(accepted.stream.toSeq);
      expect(fresh[0].snapshot).toMatchObject({ attempt: 2, sequence: 1, phase: 'preparing' });
      f.hub.publish('session', { version: 1, runId: 'run', attempt: 2, sequence: 2, operations: [{ type: 'run.status', phase: 'generating' }] });
      expect(f.events.at(-1)?.stream.toSeq).toBe(accepted.stream.toSeq + 1);
    } finally { f.hub.dispose(); }

    vi.useFakeTimers();
    const f2 = fixture();
    try {
      f2.publish(start);
      f2.publish({ type: 'part.append', partId: 'part', text: 'a' });
      f2.publish({ type: 'part.append', partId: 'part', text: 'b' });
      f2.publish({ type: 'part.end', partId: 'part' });
      f2.publish({ type: 'part.append', partId: 'part', text: 'ignored' });
      vi.advanceTimersByTime(40);
      const client = reduceAll('sub', f2.events);
      expect(client.projection).toEqual(f2.state());
      expect([client.projection?.sequence, client.projection?.parts[0].part]).toEqual([5, expect.objectContaining({ text: 'firstab', generation: 'ended' })]);
    } finally { f2.hub.dispose(); }

    for (const [session, cursor, expected] of [
      ['history', undefined, { cold: true, truncated: false }],
      ['session', { streamEpoch: 'lost', runId: 'x'.repeat(10_000), turnId: 'turn', toSeq: 3 }, { cold: true, truncated: false, detailRef: { runId: 'cold' } }],
      ['session', { streamEpoch: 'lost', runId: 'run', turnId: 'turn', toSeq: 3 }, { cold: true, truncated: true, detailRef: { runId: 'run' } }],
    ] as const) {
      const hub = new DisplayStreamAuthority();
      try {
        const events: DisplayStreamEvent[] = [];
        hub.watch({}, session, 'sub', e => { events.push(e); return true; }, cursor as any);
        expect(events[0].recovery).toMatchObject(expected);
      } finally { hub.dispose(); }
    }
  });

  it('bounds ops, scales bytes linearly, throttles progress at 200ms, and enforces flush barriers', () => {
    vi.useFakeTimers();
    const fCap = fixture({ maxRunOps: 2, maxGlobalOps: 2 });
    try {
      fCap.publish(start, { ...start, part: { ...start.part, id: 'second' } } as ProjectionOperation);
      fCap.publish({ type: 'part.append', partId: 'part', text: 'suffix' });
      expect(fCap.hub.stats().ops).toBeLessThanOrEqual(2);
      expect(fCap.events.at(-1)?.projection?.operations[0]).toMatchObject({ type: 'part.append', text: 'suffix' });
    } finally { fCap.hub.dispose(); }

    const measured = [500, 1000, 2000].map(n => {
      const f = fixture();
      try {
        f.publish({ ...start, part: { ...start.part, text: 'a'.repeat(100) } } as ProjectionOperation);
        for (let i = 1; i < n; i++) { f.publish({ type: 'part.append', partId: 'part', text: 'a'.repeat(100) }); vi.advanceTimersByTime(1); }
        f.publish({ type: 'part.end', partId: 'part' });
        return f.events.reduce((s, e) => s + (e.projection?.operations.reduce((t, o) => t + (o.type === 'part.append' ? Buffer.byteLength(o.text) : o.type === 'part.start' && 'text' in o.part ? Buffer.byteLength(o.part.text ?? '') : 0), 0) ?? 0), 0);
      } finally { f.hub.dispose(); }
    });
    expect(measured).toEqual([50_000, 100_000, 200_000]);

    const fProg = fixture();
    try {
      fProg.publish({ type: 'tool.state', messageId: 'message', partId: 'tool', event: { toolCallId: 'call', name: 'query', phase: 'running', occurredAt: 1 } });
      const count = fProg.events.length;
      fProg.publish({ type: 'tool.progress', messageId: 'message', partId: 'tool', event: { toolCallId: 'call', name: 'query', phase: 'running', occurredAt: 2, progress: { completed: 1 } } });
      vi.advanceTimersByTime(199); expect(fProg.events).toHaveLength(count);
      vi.advanceTimersByTime(1); expect(fProg.events.at(-1)?.projection?.operations[0].type).toBe('tool.progress');
      fProg.publish({ type: 'tool.progress', messageId: 'message', partId: 'tool', event: { toolCallId: 'call', name: 'query', phase: 'running', occurredAt: 3, progress: { completed: 2 } } });
      fProg.publish({ type: 'run.terminal', outcome: 'cancelled' });
      expect(fProg.events.slice(-2).map(e => e.projection?.operations[0].type)).toEqual(['tool.progress', 'run.terminal']);
    } finally { fProg.hub.dispose(); }

    const fBar = fixture();
    try {
      fBar.publish(start); expect(fBar.events.at(-1)?.projection?.operations).toEqual([start]);
      fBar.publish({ type: 'part.append', partId: 'part', text: 'a' }); fBar.publish({ type: 'part.append', partId: 'part', text: 'b' });
      expect(fBar.events).toHaveLength(2);
      fBar.publish({ type: 'stream.reset', anchor: { id: 'anchor', parts: [] } });
      expect(fBar.events.slice(-2).map(e => e.projection?.operations[0].type)).toEqual(['part.append', 'stream.reset']);
      expect(fBar.events.at(-2)?.projection?.operations[0]).toMatchObject({ text: 'ab' });
      fBar.publish(start); fBar.publish({ type: 'part.append', partId: 'part', text: 'tail' }); fBar.publish({ type: 'run.terminal', outcome: 'failed', error: 'fixture' });
      expect([fBar.events.at(-1)?.projection?.operations.at(-1)?.type, fBar.hub.stats().pendingBytes]).toEqual(['run.terminal', 0]);
    } finally { fBar.hub.dispose(); }
  });

  it('handles reentrant snapshot delivery, resume/eviction/TTL fallbacks, and global/per-peer caps', () => {
    const fRace = fixture();
    try {
      fRace.publish(start);
      const cap: DisplayStreamEvent[] = [];
      fRace.hub.watch({}, 'session', 'watcher', e => {
        cap.push(structuredClone(e));
        if (e.type === 'stream.snapshot') fRace.publish({ type: 'part.append', partId: 'part', text: 'race' }, { type: 'part.end', partId: 'part' });
        return true;
      });
      expect(cap.map(e => e.type)).toEqual(['stream.snapshot', 'stream.delta']);
      expect(reduceAll('watcher', cap).projection).toEqual(fRace.state());
      expect(cap[1].stream.fromSeq).toBe(cap[0].stream.toSeq + 1);
    } finally { fRace.hub.dispose(); }

    vi.useFakeTimers();
    const fRes = fixture({ maxRunOps: 3, maxGlobalOps: 300, maxSnapshotBytes: 8192, maxRunBytes: 16384, maxGlobalBytes: 16384, maxSnapshotParts: 2, textBatchBytes: 256, terminalTtlMs: 100 });
    try {
      fRes.publish(start); const cursor = fRes.events.at(-1)!.stream;
      fRes.publish({ type: 'run.status', phase: 'tools' });
      const resumed: DisplayStreamEvent[] = []; fRes.hub.watch({}, 'session', 'resume', e => { resumed.push(e); return true; }, cursor);
      expect(resumed.map(e => e.type)).toEqual(['stream.delta']);
      for (let i = 0; i < 8; i++) fRes.publish({ type: 'run.status', phase: i % 2 ? 'generating' : 'tools' });
      const expired: DisplayStreamEvent[] = []; fRes.hub.watch({}, 'session', 'expired', e => { expired.push(e); return true; }, cursor);
      expect(expired[0].type).toBe('stream.snapshot');
      fRes.publish({ type: 'part.append', partId: 'part', text: '长'.repeat(20_000) });
      expect(fRes.hub.stats().bytes).toBeLessThanOrEqual(16384);
      expect(fRes.events.at(-1)?.recovery?.truncated).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(fRes.events.at(-1)))).toBeLessThanOrEqual(8192);
      fRes.publish({ type: 'run.terminal', outcome: 'failed' }); fRes.hub.end('session', 'run'); vi.advanceTimersByTime(100);
      expect(fRes.hub.stats().runs).toBe(0);
      const cold: DisplayStreamEvent[] = []; fRes.hub.watch({}, 'session', 'cold', e => { cold.push(e); return true; });
      expect(cold[0].recovery?.cold).toBe(true);
    } finally { fRes.hub.dispose(); }

    const hub = new DisplayStreamAuthority({ maxRuns: 2, maxSubscriptionsPerPeer: 2 });
    try {
      const peer = {};
      for (let i = 0; i < 20; i++) {
        const run = createMessageProjection(`run-${i}`);
        hub.start(`session-${i}`, run.runId, 'turn', () => run);
        hub.publish(`session-${i}`, { version: 1, runId: run.runId, attempt: 0, sequence: 1, operations: [{ type: 'run.status', phase: 'generating' }] });
      }
      expect(hub.stats().runs).toBeLessThanOrEqual(2);
      expect(hub.stats().sources).toBeLessThanOrEqual(2);
      expect([hub.watch(peer, 'a', 'a', () => true), hub.watch(peer, 'b', 'b', () => true), hub.watch(peer, 'c', 'c', () => true)]).toEqual([true, true, false]);
      hub.unwatch(peer); expect(hub.stats().subscriptions).toBe(0);
      expect(() => loadDisplayStreamLimits({ maxSnapshotBytes: 1 })).toThrow();
    } finally { hub.dispose(); }

    const defaultHub = new DisplayStreamAuthority();
    try {
      expect(defaultHub.limits).toMatchObject({ maxSnapshotParts: 512, maxSnapshotBytes: 1024 * 1024, maxRunBytes: 2 * 1024 * 1024, maxGlobalBytes: 32 * 1024 * 1024 });
    } finally { defaultHub.dispose(); }
  });
});
