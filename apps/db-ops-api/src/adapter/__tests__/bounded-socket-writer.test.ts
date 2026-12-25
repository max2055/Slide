import { describe, expect, it, vi } from 'vitest';
import { EventEmitter, once } from 'node:events';
import { WebSocket, WebSocketServer } from 'ws';
import { BoundedSocketWriter } from '../bounded-socket-writer.js';

function controlledPeer() {
  const callbacks: Array<(error?: Error) => void> = [];
  const peer = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN, bufferedAmount: 0,
    send: vi.fn((_: string, cb: (error?: Error) => void) => callbacks.push(cb)),
    close: vi.fn(), terminate: vi.fn(),
  }) as unknown as WebSocket;
  return { peer, callbacks };
}

describe('per-client bounded WS writes', () => {
  it('enforces pending event/byte caps, async send failures, ordered/bounded guards, close ownership, and B-4 oversized guard skip', async () => {
    const p1 = controlledPeer(), f1 = vi.fn(), w1 = new BoundedSocketWriter({ maxPendingEvents: 2, maxPendingBytes: 100 }, f1);
    expect([w1.send(p1.peer, 'a'), w1.send(p1.peer, 'b'), w1.send(p1.peer, 'c')]).toEqual([true, true, false]);
    expect(p1.peer.close).toHaveBeenCalledWith(4009, expect.stringContaining('reconnect'));
    expect(f1).toHaveBeenCalledWith('WS_SLOW_CONSUMER');
    p1.callbacks.forEach(c => c()); p1.peer.emit('close');

    const p2 = controlledPeer(), f2 = vi.fn(); Object.assign(p2.peer, { bufferedAmount: 88 });
    expect(new BoundedSocketWriter({ maxPendingBytes: 100 }, f2).send(p2.peer, '中文')).toBe(false);
    expect(p2.peer.send).not.toHaveBeenCalled(); p2.peer.emit('close');
    const pErr = controlledPeer(); vi.mocked(pErr.peer.send).mockImplementation((_d, cb: any) => cb(new Error('private credential')));
    new BoundedSocketWriter({ maxPendingBytes: 100 }, f2).send(pErr.peer, 'ok');
    expect([vi.mocked(pErr.peer.terminate).mock.calls.length, f2.mock.calls.at(-1)]).toEqual([1, ['WS_WRITE_FAILED']]);

    const pG = controlledPeer(), wG = new BoundedSocketWriter();
    let resolve!: (allowed: boolean) => void;
    const guard = vi.fn().mockReturnValueOnce(new Promise<boolean>(d => { resolve = d; })).mockResolvedValue(true);
    wG.setGuard(pG.peer, guard);
    expect([wG.send(pG.peer, '{"sequence":1}'), wG.send(pG.peer, '{"sequence":2}')]).toEqual([true, true]);
    const tail = wG.authorizationTail(pG.peer); await Promise.resolve();
    expect([guard.mock.calls, vi.mocked(pG.peer.send).mock.calls.length]).toEqual([[[{ sequence: 1 }]], 0]);
    resolve(true); await tail;
    expect(guard.mock.calls).toEqual([[{ sequence: 1 }], [{ sequence: 2 }]]);
    expect(vi.mocked(pG.peer.send).mock.calls.map(([s]) => JSON.parse(String(s)).sequence)).toEqual([1, 2]);
    expect(pG.callbacks).toHaveLength(2); pG.callbacks.forEach(c => c());

    for (const limits of [{ maxPendingEvents: 2 }, { maxPendingBytes: 32 }]) {
      const pL = controlledPeer(), fL = vi.fn(), wL = new BoundedSocketWriter(limits, fL);
      let done!: (a: boolean) => void;
      wL.setGuard(pL.peer, () => new Promise<boolean>(r => { done = r; }));
      expect([wL.send(pL.peer, '{}'), wL.send(pL.peer, '{}')]).toEqual([true, true]);
      await Promise.resolve();
      expect(wL.send(pL.peer, '{}')).toBe(false);
      expect([fL.mock.calls, vi.mocked(pL.peer.close).mock.calls[0]]).toEqual([[['WS_SLOW_CONSUMER']], [4009, 'Slow consumer']]);
      Object.assign(pL.peer, { readyState: WebSocket.CLOSING }); done(true); await wL.authorizationTail(pL.peer);
      expect(pL.peer.send).not.toHaveBeenCalled();
    }

    for (const mode of ['callback', 'throw'] as const) {
      const pF = controlledPeer(), fF = vi.fn(), wF = new BoundedSocketWriter({}, fF);
      for (let i = 0; i < 3; i++) expect(wF.send(pF.peer, '中文')).toBe(true);
      if (mode === 'throw') { vi.mocked(pF.peer.send).mockImplementationOnce(() => { throw new Error('disconnected'); }); expect(wF.send(pF.peer, 'last')).toBe(false); }
      pF.callbacks.forEach(cb => { cb(new Error('disconnected')); cb(new Error('duplicate')); });
      expect([fF.mock.calls, vi.mocked(pF.peer.terminate).mock.calls.length, wF.send(pF.peer, 'late'), (wF as any).pending.get(pF.peer)]).toEqual([[['WS_WRITE_FAILED']], 1, false, expect.objectContaining({ bytes: 0, events: 0 })]);
      expect(wF.send(controlledPeer().peer, 'ok')).toBe(true);
    }

    const pNorm = controlledPeer(), fNorm = vi.fn(), wNorm = new BoundedSocketWriter({}, fNorm);
    for (let i = 0; i < 3; i++) wNorm.send(pNorm.peer, 'x');
    pNorm.peer.emit('close', 1000); pNorm.callbacks.forEach(cb => cb(new Error('closed')));
    expect([fNorm.mock.calls.length, vi.mocked(pNorm.peer.terminate).mock.calls.length, wNorm.send(pNorm.peer, 'late'), (wNorm as any).pending.get(pNorm.peer)]).toEqual([0, 0, false, expect.objectContaining({ bytes: 0, events: 0 })]);

    for (const closes of [true, false]) {
      vi.useFakeTimers();
      try {
        const pS = controlledPeer(), fS = vi.fn(), wS = new BoundedSocketWriter({ maxPendingEvents: 2, closeTimeoutMs: 25 }, fS);
        wS.send(pS.peer, 'a'); wS.send(pS.peer, 'b'); expect(wS.send(pS.peer, 'overflow')).toBe(false);
        pS.callbacks.forEach(cb => cb(new Error('closing')));
        expect([wS.send(pS.peer, 'late'), vi.mocked(pS.peer.close).mock.calls.length, fS.mock.calls, (wS as any).pending.get(pS.peer)]).toEqual([false, 1, [['WS_SLOW_CONSUMER']], expect.objectContaining({ bytes: 0, events: 0 })]);
        if (closes) pS.peer.emit('close', 4009);
        vi.advanceTimersByTime(100);
        expect(pS.peer.terminate).toHaveBeenCalledTimes(closes ? 0 : 1);
      } finally { vi.useRealTimers(); }
    }

    const pB4 = controlledPeer(), fB4 = vi.fn(), wB4 = new BoundedSocketWriter({ maxPendingBytes: 32 }, fB4);
    const rejGuard = vi.fn(() => Promise.reject(new Error('guard rejected')));
    wB4.setGuard(pB4.peer, rejGuard);
    expect(wB4.send(pB4.peer, JSON.stringify({ payload: 'x'.repeat(100) }))).toBe(false);
    expect([rejGuard.mock.calls.length, fB4.mock.calls, vi.mocked(pB4.peer.close).mock.calls[0]]).toEqual([0, [['WS_SLOW_CONSUMER']], [4009, 'Slow consumer']]);
  });

  it('evicts a real paused TCP client while a healthy client receives the complete sequence', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const port = (server.address() as { port: number }).port, peers: WebSocket[] = [];
    server.on('connection', ws => { peers.push(ws); });
    const slow = new WebSocket(`ws://127.0.0.1:${port}`); await once(slow, 'open');
    const healthy = new WebSocket(`ws://127.0.0.1:${port}`); await once(healthy, 'open');
    const writer = new BoundedSocketWriter({ maxPendingBytes: 256 * 1024, closeTimeoutMs: 25 }), received: number[] = [];
    healthy.on('message', d => received.push(JSON.parse(String(d)).sequence));
    (slow as any)._socket.pause();
    let peak = 0, sent = 0;
    try {
      const closed = once(peers[0], 'close');
      for (; sent < 1024 && peers[0].readyState === WebSocket.OPEN; sent++) {
        const payload = JSON.stringify({ type: 'text_delta', sequence: sent, delta: 'x'.repeat(64 * 1024) });
        const next = once(healthy, 'message');
        writer.send(peers[0], payload); expect(writer.send(peers[1], payload)).toBe(true);
        peak = Math.max(peak, peers[0].bufferedAmount);
        expect(peers[0].bufferedAmount).toBeLessThanOrEqual(writer.maxBytes);
        await next;
      }
      expect(sent).toBeLessThan(1024); await closed;
      const terminal = once(healthy, 'message');
      expect(writer.send(peers[1], JSON.stringify({ type: 'complete', sequence: sent }))).toBe(true);
      await terminal;
      expect([received, peak > 0, peers[1].readyState]).toEqual([Array.from({ length: sent + 1 }, (_, i) => i), true, WebSocket.OPEN]);
    } finally {
      slow.terminate(); healthy.terminate(); peers.forEach(p => p.terminate());
      await new Promise<void>(r => server.close(() => r()));
    }
  }, 10_000);
});
