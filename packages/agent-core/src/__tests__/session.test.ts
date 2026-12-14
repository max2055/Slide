/**
 * Tests for Session and InMemorySessionStore (zero runtime disk JSONL I/O).
 *
 * Run: npx vitest run packages/agent-core/src/__tests__/session.test.ts
 */

import { describe, it, expect, beforeEach } from "vitest";
import { Session, InMemorySessionStore, AutoCompact } from "../session.js";
import { microcompact } from '../runtime/context-manager.js';
import type { SessionEntry } from "../session.js";
import * as fs from "node:fs";
import * as path from "node:path";

describe("Session", () => {
  let session: Session;

  beforeEach(() => {
    session = new Session("test-channel:chat-1");
  });

  it("addMessage creates entry with timestamp", () => {
    session.addMessage("user", "Hello");
    expect(session.messages.length).toBe(1);
    const entry = session.messages[0];
    expect(entry.role).toBe("user");
    expect(entry.content).toBe("Hello");
    expect(entry.timestamp).toBeDefined();
    expect(typeof entry.timestamp).toBe("string");
    // ISO string
    expect(() => new Date(entry.timestamp!)).not.toThrow();
  });

  it("addMessage accepts extra kwargs", () => {
    session.addMessage("assistant", "Reply", {
      tool_calls: [{ id: "call_1", type: "function" as const, function: { name: "test", arguments: "{}" } }],
    });
    const entry = session.messages[0];
    expect(entry.role).toBe("assistant");
    expect(entry.tool_calls).toBeDefined();
    expect(entry.tool_calls!.length).toBe(1);
  });

  it("getHistory respects maxMessages limit", () => {
    for (let i = 0; i < 10; i++) {
      session.addMessage(i % 2 === 0 ? "user" : "assistant", `Message ${i}`);
    }
    const history = session.getHistory(5);
    expect(history.length).toBeLessThanOrEqual(5);
  });

  it("getHistory aligns to first user turn", () => {
    // Add a mix: start with assistant, then user, then assistant
    session.addMessage("assistant", "First assistant (pre-session)");
    session.addMessage("user", "First user");
    session.addMessage("assistant", "Second assistant");
    session.addMessage("user", "Second user");

    const history = session.getHistory(10);
    // Should start at the first user turn, skipping leading assistant
    expect(history.length).toBeGreaterThanOrEqual(1);
    if (history.length > 0) {
      expect(history[0].role).toBe("user");
    }
  });

  it("getHistory drops orphan tool results at front", () => {
    session.addMessage("tool", "Orphan tool result", { tool_call_id: "orphan_1" });
    session.addMessage("user", "Real user message");
    session.addMessage("assistant", "Assistant reply");

    const history = session.getHistory(10);
    // The orphan tool result should be dropped
    expect(history.length).toBe(2);
    expect(history[0].role).toBe("user");
    expect(history[1].role).toBe("assistant");
  });

  it("seconds between add and getHistory push", () => {
    // Quick sanity: updated_at updates
    const before = session.updated_at;
    session.addMessage("user", "hello");
    const after = session.updated_at;
    expect(after.getTime()).toBeGreaterThanOrEqual(before.getTime());
  });

  it("clear resets messages and updates", () => {
    session.addMessage("user", "hello");
    expect(session.messages.length).toBe(1);
    session.clear();
    expect(session.messages.length).toBe(0);
    expect(session.last_consolidated).toBe(0);
  });

  it('derived/runtime/synthetic projections cannot append canonical facts', () => {
    session.addMessage('user', 'real');
    const hash = session.canonicalHash();
    for (const source of ['derived', 'runtime', 'synthetic'] as const) session.addMessage('tool', 'context only', { source });
    expect(session.canonicalHash()).toBe(hash);
  });

  it("getHistory with last_consolidated skips consolidated messages", () => {
    session.addMessage("user", "Old message 1");
    session.addMessage("assistant", "Old reply 1");
    session.last_consolidated = 2;
    session.addMessage("user", "New message");

    const history = session.getHistory(10);
    // Should only include messages after last_consolidated: "New message" + any tool calls
    expect(history.length).toBe(1);
    expect(history[0].content).toBe("New message");
  });

  it("retainRecentLegalSuffix keeps recent suffix", () => {
    for (let i = 0; i < 10; i++) {
      session.addMessage(i % 2 === 0 ? "user" : "assistant", `Message ${i}`);
    }
    expect(session.messages.length).toBe(10);
    session.retainRecentLegalSuffix(4);
    expect(session.messages.length).toBe(10);
    expect(session.getHistory().length).toBeLessThanOrEqual(4);
  });

  it("legacy enforceFileCap only bounds the projection", () => {
    for (let i = 0; i < 15; i++) {
      session.addMessage(i % 2 === 0 ? "user" : "assistant", `Message ${i}`);
    }
    expect(session.messages.length).toBe(15);
    session.enforceFileCap(5);
    expect(session.messages.length).toBe(15);
    expect(session.getHistory().length).toBeLessThanOrEqual(5);
  });
});

describe("InMemorySessionStore (runtime JSONL retired)", () => {
  let manager: InMemorySessionStore;

  beforeEach(() => {
    manager = new InMemorySessionStore();
  });

  it("session.ts contains zero filesystem JSONL runtime write code", () => {
    const src = fs.readFileSync(path.resolve(import.meta.dirname, "../session.ts"), "utf-8");
    expect(src).not.toMatch(/node:fs|writeFileSync|renameSync|readFileSync|chmodSync|class\s+SessionManager/);
  });

  it('retains 501+ facts and parallel tool batches across save/load/projection/summary', async () => {
    const session = manager.getOrCreate('parallel');
    for (let i = 0; i < 101; i++) {
      session.addMessage('user', `turn ${i}`);
      session.addMessage('assistant', null, { tool_calls: ['a', 'b'].map(n => ({ id: `${i}-${n}`, type: 'function', function: { name: 'read_file', arguments: '{}' } })) });
      for (const name of ['a', 'b']) session.addMessage('tool', 'large result '.repeat(100), { name: 'read_file', tool_call_id: `${i}-${name}` });
      session.addMessage('assistant', 'done');
    }
    const hash = session.canonicalHash();
    const facts = structuredClone(session.messages);
    const projection = session.getHistory(7, 20);
    expect(projection).toHaveLength(5); // newest complete turn is protected even over budget
    expect(projection[1].tool_calls).toHaveLength(2);
    expect(projection.filter(m => m.role === 'tool')).toHaveLength(2);
    microcompact(session.getHistory() as any);
    new AutoCompact({ maxMessagesPerSession: 5 }).compactSession(session, 'summary');
    expect(session.canonicalHash()).toBe(hash);
    await manager.save(session);
    const persistedFacts = structuredClone(session.messages);
    expect(persistedFacts.map(({ messageParts: _parts, ...fact }) => fact)).toEqual(facts.map(({ messageParts: _parts, ...fact }) => fact));
    for (let cold = 0; cold < 3; cold++) {
      manager.invalidate('parallel');
      const loaded = manager.getOrCreate('parallel');
      expect(loaded.messages).toEqual(persistedFacts);
      expect(loaded.canonicalHash()).toBe(hash);
      await manager.save(loaded);
    }
    const page = session.getCanonicalPage(100);
    (page.messages[0] as SessionEntry).content = 'caller mutation';
    expect(session.canonicalHash()).toBe(hash);
    expect(session.getCanonicalPage(100, page.nextAfter!).messages[0].id).toBe(facts[100].id);
  });

  it('hydrates deterministic legacy IDs, repair gaps and excludes repeated injected summaries in memory', async () => {
    const legacySnapshot = [
      JSON.stringify({ role: 'user', content: 'same' }),
      '{broken',
      JSON.stringify({ role: 'user', content: 'same' }),
      JSON.stringify({ role: 'system', content: 'Previous conversation summary:\nold' }),
      JSON.stringify({ __meta__: true, sessionKey: 'legacy', metadata: { _last_summary: 'old' } }),
    ].join('\n');
    manager.importSnapshot('legacy', legacySnapshot);
    const loaded = manager.getOrCreate('legacy');
    expect(loaded.messages).toHaveLength(2);
    expect(loaded.messages[0].id).not.toBe(loaded.messages[1].id);
    const original = structuredClone(loaded.messages);
    await manager.save(loaded);
    for (let i = 0; i < 3; i++) {
      manager.invalidate('legacy');
      const cold = manager.getOrCreate('legacy');
      expect(cold.messages).toEqual(original);
      expect(cold.metadata.history_gaps).toEqual(loaded.metadata.history_gaps);
      await manager.save(cold);
    }
  });

  it('refuses capacity overflow without trimming durable facts', async () => {
    const bounded = new InMemorySessionStore({ maxCanonicalMessages: 2 });
    const session = bounded.getOrCreate('bounded');
    session.addMessage('user', 'old');
    await bounded.save(session);
    session.addMessage('assistant', 'reply'); session.addMessage('user', 'over limit');
    const hash = session.canonicalHash();
    await expect(bounded.save(session)).rejects.toThrow('CANONICAL_CAPACITY_EXCEEDED');
    expect(session.canonicalHash()).toBe(hash);
    bounded.invalidate('bounded');
    expect(bounded.getOrCreate('bounded').messages).toHaveLength(1);
  });

  it('explicit retention records complete turn boundaries and refuses unsettled intents', () => {
    const session = manager.getOrCreate('retention');
    session.addMessage('user', 'old');
    session.addMessage('assistant', null, { tool_calls: [{ id: 'intent', type: 'function', function: { name: 'write', arguments: '{}' } }] });
    session.addMessage('user', 'new');
    expect(() => session.retainCanonicalRecentTurns(1, 'policy')).toThrow('UNSETTLED');
    session.messages.splice(2, 0, { role: 'tool', content: 'settled', tool_call_id: 'intent' });
    session.ensureFactIds();
    session.retainCanonicalRecentTurns(1, 'operator policy');
    expect(session.messages).toHaveLength(1);
    expect(session.metadata.retention_boundaries).toMatchObject([{ count: 3, reason: 'operator policy', firstId: expect.any(String), lastId: expect.any(String) }]);
  });

  it("getOrCreate returns same session for same key", () => {
    const s1 = manager.getOrCreate("test-key");
    const s2 = manager.getOrCreate("test-key");
    expect(s1).toBe(s2);
    expect(s1.key).toBe("test-key");
    expect(s1.messages).toEqual([]);
  });

  it("getOrCreate creates new session for different keys", () => {
    const s1 = manager.getOrCreate("key-a");
    const s2 = manager.getOrCreate("key-b");
    expect(s1).not.toBe(s2);
    expect(s1.key).toBe("key-a");
    expect(s2.key).toBe("key-b");
  });

  it("save serializes snapshot in memory and invalidate reloads saved state", async () => {
    const session = manager.getOrCreate("test-key");
    session.addMessage("user", "Hello");
    session.addMessage("assistant", "Hi there");
    await manager.save(session);

    const content = manager.exportSnapshot("test-key");
    expect(content).toContain("_type");
    expect(content).toContain("metadata");
    expect(content).toContain("Hello");

    manager.invalidate("test-key");
    const loaded = manager.getOrCreate("test-key");
    expect(loaded).not.toBe(session);
    expect(loaded.messages.length).toBe(2);
    expect(loaded.messages[0].content).toBe("Hello");
    expect(loaded.messages[1].content).toBe("Hi there");
  });

  it("flushAll saves all cached sessions", async () => {
    const s1 = manager.getOrCreate("key-1");
    const s2 = manager.getOrCreate("key-2");
    s1.addMessage("user", "msg1");
    s2.addMessage("user", "msg2");
    const flushed = await manager.flushAll();
    expect(flushed).toBe(2);
  });

  it("listSessions returns session metadata keyed by session key", async () => {
    const s1 = manager.getOrCreate("key-1");
    s1.addMessage("user", "Hello");
    await manager.save(s1);
    const s2 = manager.getOrCreate("key-2");
    s2.addMessage("user", "World");
    await manager.save(s2);

    const sessions = await manager.listSessions();
    expect(sessions).toHaveLength(2);
    expect(sessions.map((session) => session.key)).toEqual(expect.arrayContaining(["key-1", "key-2"]));
    expect(sessions.every((session) => session.messageCount === 1)).toBe(true);
  });

  it("deleteSession removes from memory cache and snapshot map", async () => {
    const session = manager.getOrCreate("test-key");
    session.addMessage("user", "Hello");
    await manager.save(session);

    await manager.deleteSession("test-key");
    expect(manager.exportSnapshot("test-key")).toBeNull();
    const fresh = manager.getOrCreate("test-key");
    expect(fresh).not.toBe(session);
    expect(fresh.messages.length).toBe(0);
  });

  it("bounds snapshot retention to maxSessions and prioritizes evicting completed sessions over active checkpoints (Round-8 P1-2)", async () => {
    const bounded = new InMemorySessionStore({ maxSessions: 4 });
    const checkpointed = bounded.getOrCreate("active-checkpoint");
    checkpointed.addMessage("user", "keep me");
    checkpointed.metadata.runtime_checkpoint = { pendingToolCalls: [{ id: "tc-1" }] };
    await bounded.save(checkpointed);

    for (let i = 0; i < 12; i++) {
      const done = bounded.getOrCreate(`completed-${i}`);
      done.addMessage("user", `prompt-${i}`);
      done.addMessage("assistant", `reply-${i}`);
      await bounded.save(done);
    }

    const listed = await bounded.listSessions();
    expect(listed.length).toBeLessThanOrEqual(4);
    expect(bounded.exportSnapshot("active-checkpoint")).not.toBeNull();
    expect(bounded.exportSnapshot("completed-0")).toBeNull();
    expect(bounded.exportSnapshot("completed-11")).not.toBeNull();
  });

  it("never evicts active checkpoints under count/byte pressure and maintains true read LRU order (Round-9 P2-1)", async () => {
    // 1. At-count all active checkpoints: incoming disposable session is dropped, k0 stays intact
    const countStore = new InMemorySessionStore({ maxSessions: 3 });
    for (let i = 0; i < 3; i++) {
      const s = countStore.getOrCreate(`cp-${i}`);
      s.addMessage("user", `msg-${i}`);
      s.metadata.runtime_checkpoint = { pendingToolCalls: [{ id: `tc-${i}` }] };
      await countStore.save(s);
    }
    const disposable = countStore.getOrCreate("completed-extra");
    disposable.addMessage("user", "done");
    await countStore.save(disposable);
    expect(countStore.exportSnapshot("cp-0")).not.toBeNull();
    expect(countStore.exportSnapshot("completed-extra")).toBeNull();

    // 2. At-bytes active checkpoint: incoming disposable session exceeding remaining bytes is dropped
    const byteStore = new InMemorySessionStore({ maxSessions: 10, maxCanonicalBytes: 4096 });
    const bigCp = byteStore.getOrCreate("cp-big");
    bigCp.addMessage("user", "a".repeat(650));
    bigCp.metadata.runtime_checkpoint = { pendingToolCalls: [{ id: "tc-big" }] };
    await byteStore.save(bigCp);
    const extraBytes = byteStore.getOrCreate("completed-bytes");
    extraBytes.addMessage("user", "b".repeat(650));
    await byteStore.save(extraBytes);
    expect(byteStore.exportSnapshot("cp-big")).not.toBeNull();
    expect(byteStore.exportSnapshot("completed-bytes")).toBeNull();

    // 3. True read LRU: touching k0 via getOrCreate makes k1 the victim instead of k0
    const lruStore = new InMemorySessionStore({ maxSessions: 2 });
    const k0 = lruStore.getOrCreate("k0");
    k0.addMessage("user", "zero");
    await lruStore.save(k0);
    const k1 = lruStore.getOrCreate("k1");
    k1.addMessage("user", "one");
    await lruStore.save(k1);
    lruStore.getOrCreate("k0"); // touch k0
    const k2 = lruStore.getOrCreate("k2");
    k2.addMessage("user", "two");
    await lruStore.save(k2);
    expect(lruStore.exportSnapshot("k0")).not.toBeNull();
    expect(lruStore.exportSnapshot("k1")).toBeNull();
    expect(lruStore.exportSnapshot("k2")).not.toBeNull();
  });

  it("strictly enforces declared maxSessions and maxCanonicalBytes for checkpoint-only workloads without evicting existing checkpoints (Round-10 P2-2)", async () => {
    const countStore = new InMemorySessionStore({ maxSessions: 2 });
    let countRejected = 0;
    for (let i = 0; i < 6; i++) {
      const s = countStore.getOrCreate(`cp-only-${i}`);
      s.addMessage("user", "active");
      s.metadata.runtime_checkpoint = { pendingToolCalls: [{ id: `tc-${i}` }] };
      try {
        await countStore.save(s);
      } catch (e: any) {
        expect(e.message).toBe("SESSION_CHECKPOINT_CAPACITY_EXCEEDED");
        countRejected += 1;
      }
    }
    expect(countRejected).toBe(4);
    expect((await countStore.listSessions()).length).toBe(2);
    expect(countStore.exportSnapshot("cp-only-0")).not.toBeNull();
    expect(countStore.exportSnapshot("cp-only-1")).not.toBeNull();
    expect(countStore.exportSnapshot("cp-only-5")).toBeNull();

    const byteStore = new InMemorySessionStore({ maxSessions: 10, maxCanonicalBytes: 4096 });
    let byteRejected = 0;
    for (let i = 0; i < 10; i++) {
      const s = byteStore.getOrCreate(`cp-bytes-${i}`);
      s.addMessage("user", "synthetic input");
      s.metadata.runtime_checkpoint = { pendingToolCalls: [{ id: `tc-${i}` }] };
      try {
        await byteStore.save(s);
      } catch (e: any) {
        expect(e.message).toBe("SESSION_CHECKPOINT_CAPACITY_EXCEEDED");
        byteRejected += 1;
      }
    }
    expect(byteRejected).toBeGreaterThan(0);
    expect((byteStore as any).totalSnapshotBytes).toBeLessThanOrEqual(4096);
    expect(byteStore.exportSnapshot("cp-bytes-0")).not.toBeNull();
  });

  it("evicts uncommitted mutated sessions on save rejection so getOrCreate re-hydrates last committed snapshot and cache stays bounded (Round-11 P2)", async () => {
    // 1. Growing an existing saved checkpoint past maxCanonicalBytes leaves last committed snapshot readable
    const replaceStore = new InMemorySessionStore({ maxSessions: 2, maxCanonicalBytes: 4096 });
    for (const key of ["a", "b"]) {
      const s = replaceStore.getOrCreate(key);
      s.addMessage("user", "original");
      s.metadata.runtime_checkpoint = { checkpoint_id: `saved-${key}`, pendingToolCalls: [{ id: `tc-${key}` }] };
      await replaceStore.save(s);
    }
    const mutated = replaceStore.getOrCreate("a");
    mutated.addMessage("user", "x".repeat(400));
    mutated.metadata.runtime_checkpoint = { checkpoint_id: "rejected-a", pendingToolCalls: [{ id: "tc-new" }] };
    await expect(replaceStore.save(mutated)).rejects.toThrow("SESSION_CHECKPOINT_CAPACITY_EXCEEDED");

    const rehydrated = replaceStore.getOrCreate("a");
    expect(rehydrated.messages).toHaveLength(1);
    expect((rehydrated.metadata.runtime_checkpoint as any)?.checkpoint_id).toBe("saved-a");
    await expect(replaceStore.flushAll()).resolves.toBeGreaterThanOrEqual(1);

    // 2. Repeated single-session capacity rejections never accumulate entries in live cache
    const rejectStore = new InMemorySessionStore({ maxSessions: 2, maxCanonicalBytes: 4096, maxCanonicalMessages: 2 });
    for (let i = 0; i < 30; i++) {
      const s = rejectStore.getOrCreate(`oversize-${i}`);
      s.addMessage("user", "x".repeat(1800));
      s.metadata.runtime_checkpoint = { checkpoint_id: `cp-${i}`, pendingToolCalls: [{ id: `tc-${i}` }] };
      await expect(rejectStore.save(s)).rejects.toThrow(/CAPACITY_EXCEEDED/);
    }
    expect((rejectStore as any).cache.size).toBeLessThanOrEqual(2);
    expect((await rejectStore.listSessions()).length).toBe(0);
  });
});
