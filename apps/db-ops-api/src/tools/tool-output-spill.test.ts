import { describe, expect, it } from 'vitest';
import { ToolOutputSpillStore, toolOutputSpillStore } from './tool-output-spill.js';
import { readToolOutputTool } from './ops/read_tool_output.js';
import type { ActorContext } from '../auth/actor-context.js';

const actor = (userId: number): ActorContext => ({
  userId, username: `user-${userId}`, roles: ['admin'], permissions: ['*'],
  instanceScopes: {}, sessionVersion: 1, requestId: `req-${userId}`,
});

describe('ToolOutputSpillStore & slide_read_tool_output', () => {
  it('enforces actor and session isolation, redacts secrets, paginates, and supports query filtering', () => {
    const store = new ToolOutputSpillStore({ ttlMs: 60_000, maxPerSession: 4 });
    const saved = store.save({
      actorId: 10,
      sessionId: 'sess-a',
      toolName: 'discover_database_endpoints',
      content: 'line1: 10.17.104.1:22\nline2: password=SuperSecret123\nline3: 10.17.104.64:3306\n',
      now: 1000,
    })!;
    expect(saved.spillId).toMatch(/^spill_/);

    // Cross-actor and cross-session reads fail closed with identical SPILL_NOT_FOUND
    expect(store.read({ actorId: 11, sessionId: 'sess-a', spillId: saved.spillId, now: 1500 }))
      .toMatchObject({ ok: false, errorCode: 'SPILL_NOT_FOUND' });
    expect(store.read({ actorId: 10, sessionId: 'sess-b', spillId: saved.spillId, now: 1500 }))
      .toMatchObject({ ok: false, errorCode: 'SPILL_NOT_FOUND' });

    // Owner read returns redacted text and supports query filtering
    const full = store.read({ actorId: 10, sessionId: 'sess-a', spillId: saved.spillId, now: 1500 });
    expect(full.ok).toBe(true);
    if (full.ok) {
      expect(full.content).toContain('10.17.104.64:3306');
      expect(full.content).not.toContain('SuperSecret123');
      expect(full.hasMore).toBe(false);
    }

    const filtered = store.read({ actorId: 10, sessionId: 'sess-a', spillId: saved.spillId, query: '3306', now: 1500 });
    expect(filtered.ok).toBe(true);
    if (filtered.ok) {
      expect(filtered.matchedLines).toBe(1);
      expect(filtered.content).toContain('3: line3: 10.17.104.64:3306');
    }

    // Expired spill fails closed
    expect(store.read({ actorId: 10, sessionId: 'sess-a', spillId: saved.spillId, now: 70_000 }))
      .toMatchObject({ ok: false, errorCode: 'SPILL_NOT_FOUND' });
  });

  it('serves paginated slices via slide_read_tool_output tool handler with session guard', async () => {
    const big = Array.from({ length: 40 }, (_, i) => `host-10.17.104.${i + 1}:22 open`).join('\n');
    const saved = toolOutputSpillStore.save({
      actorId: 42, sessionId: 'sess-read-tool', toolName: 'discover_database_endpoints', content: big,
    })!;
    try {
      const noSession = await readToolOutputTool.handler({ spillId: saved.spillId }, { actor: actor(42) });
      expect(noSession.success).toBe(false);
      expect(noSession.errorCode).toBe('SPILL_SESSION_REQUIRED');

      const page1 = await readToolOutputTool.handler(
        { spillId: saved.spillId, offset: 0, limit: 300 },
        { actor: actor(42), sessionId: 'sess-read-tool' },
      );
      expect(page1.success).toBe(true);
      expect((page1.data as any).hasMore).toBe(true);
      expect((page1.data as any).nextOffset).toBe(300);

      const wrongActor = await readToolOutputTool.handler(
        { spillId: saved.spillId, offset: 0, limit: 300 },
        { actor: actor(99), sessionId: 'sess-read-tool' },
      );
      expect(wrongActor.success).toBe(false);
      expect(wrongActor.errorCode).toBe('SPILL_NOT_FOUND');

      // NaN / invalid limit or offset returns SPILL_INVALID_RANGE instead of infinite empty pagination
      const nanLimit = await readToolOutputTool.handler(
        { spillId: saved.spillId, offset: 0, limit: 'all' as any },
        { actor: actor(42), sessionId: 'sess-read-tool' },
      );
      expect(nanLimit.success).toBe(false);
      expect(nanLimit.errorCode).toBe('SPILL_INVALID_RANGE');
    } finally {
      toolOutputSpillStore.clearSession('sess-read-tool');
    }

    // Per-actor byte cap prevents one actor from evicting another actor's spills
    const bounded = new ToolOutputSpillStore({ maxTotalBytes: 2000, maxBytesPerActor: 300 });
    const aSpill = bounded.save({ actorId: 1, sessionId: 'sa', toolName: 't', content: 'A'.repeat(120), now: 1000 })!;
    for (let i = 0; i < 6; i++) {
      bounded.save({ actorId: 2, sessionId: `sb-${i}`, toolName: 't', content: 'B'.repeat(180), now: 1000 + i });
    }
    expect(bounded.read({ actorId: 1, sessionId: 'sa', spillId: aSpill.spillId, now: 1100 }).ok).toBe(true);
  });
});
