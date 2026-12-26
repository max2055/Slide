import { describe, it, expect, beforeEach } from "vitest";
import { Session, InMemorySessionStore, AutoCompact, type SessionEntry } from "../session.js";
import { microcompact } from "../runtime/context-manager.js";
import * as fs from "node:fs";
import * as path from "node:path";

describe("Session", () => {
  let session: Session;
  beforeEach(() => { session = new Session("test-channel:chat-1"); });

  it("adds messages with ISO timestamps/kwargs, aligns history to user turn, drops orphan tools, and ignores non-fact sources", () => {
    const before = session.updated_at;
    session.addMessage("user", "Hello");
    expect([session.messages.length, session.messages[0].role, session.messages[0].content]).toEqual([1, "user", "Hello"]);
    expect(() => new Date(session.messages[0].timestamp!)).not.toThrow();
    expect(session.updated_at.getTime()).toBeGreaterThanOrEqual(before.getTime());

    session.addMessage("assistant", "Reply", { tool_calls: [{ id: "call_1", type: "function" as const, function: { name: "test", arguments: "{}" } }] });
    expect(session.messages[1].tool_calls).toHaveLength(1);
    session.addMessage("tool", "ok", { tool_call_id: "call_1" });

    const hash = session.canonicalHash();
    for (const source of ["derived", "runtime", "synthetic"] as const) session.addMessage("tool", "context only", { source });
    expect(session.canonicalHash()).toBe(hash);

    session.clear();
    expect([session.messages.length, session.last_consolidated]).toEqual([0, 0]);

    // Aligns to first user turn & drops leading orphan tool results
    session.addMessage("tool", "Orphan", { tool_call_id: "orphan_1" });
    session.addMessage("assistant", "First assistant");
    session.addMessage("user", "Real user");
    session.addMessage("assistant", "Assistant reply");
    expect(session.getHistory(10).map(m => [m.role, m.content])).toEqual([["user", "Real user"], ["assistant", "Assistant reply"]]);
  });

  it("respects maxMessages, last_consolidated, retainRecentLegalSuffix, and enforceFileCap projection bounds", () => {
    for (let i = 0; i < 15; i++) session.addMessage(i % 2 === 0 ? "user" : "assistant", `Message ${i}`);
    expect(session.getHistory(5).length).toBeLessThanOrEqual(5);
    session.retainRecentLegalSuffix(4);
    expect([session.messages.length, session.getHistory().length <= 4]).toEqual([15, true]);
    session.enforceFileCap(5);
    expect([session.messages.length, session.getHistory().length <= 5]).toEqual([15, true]);

    const s2 = new Session("c");
    s2.addMessage("user", "Old 1"); s2.addMessage("assistant", "Old reply");
    s2.last_consolidated = 2; s2.addMessage("user", "New message");
    expect(s2.getHistory(10).map(m => m.content)).toEqual(["New message"]);
  });
});

describe("InMemorySessionStore (runtime JSONL retired)", () => {
  let manager: InMemorySessionStore;
  beforeEach(() => { manager = new InMemorySessionStore(); });

  it("contains zero fs JSONL runtime code and supports CRUD, flushAll, and snapshot reload", async () => {
    const src = fs.readFileSync(path.resolve(import.meta.dirname, "../session.ts"), "utf-8");
    expect(src).not.toMatch(/node:fs|writeFileSync|renameSync|readFileSync|chmodSync|class\s+SessionManager/);

    const s1 = manager.getOrCreate("key-1"), s1Again = manager.getOrCreate("key-1"), s2 = manager.getOrCreate("key-2");
    expect([s1 === s1Again, s1 !== s2, s1.key, s1.messages]).toEqual([true, true, "key-1", []]);
    s1.addMessage("user", "Hello"); s1.addMessage("assistant", "Hi there"); s2.addMessage("user", "World");
    expect(await manager.flushAll()).toBe(2);
    expect(manager.exportSnapshot("key-1")).toMatch(/Hello.*_type.*metadata/s);

    const listed = await manager.listSessions();
    expect(listed.map(s => s.key).sort()).toEqual(["key-1", "key-2"]);
    manager.invalidate("key-1");
    const reloaded = manager.getOrCreate("key-1");
    expect([reloaded !== s1, reloaded.messages.map(m => m.content)]).toEqual([true, ["Hello", "Hi there"]]);

    await manager.deleteSession("key-1");
    expect([manager.exportSnapshot("key-1"), manager.getOrCreate("key-1").messages.length]).toEqual([null, 0]);
  });

  it("retains 501+ facts, hydrates legacy snapshots, refuses overflow, and enforces turn-boundary retention", async () => {
    const session = manager.getOrCreate("parallel");
    for (let i = 0; i < 101; i++) {
      session.addMessage("user", `turn ${i}`);
      session.addMessage("assistant", null, { tool_calls: ["a", "b"].map(n => ({ id: `${i}-${n}`, type: "function", function: { name: "read_file", arguments: "{}" } })) });
      for (const n of ["a", "b"]) session.addMessage("tool", "large result ".repeat(100), { name: "read_file", tool_call_id: `${i}-${n}` });
      session.addMessage("assistant", "done");
    }
    const hash = session.canonicalHash(), facts = structuredClone(session.messages);
    const proj = session.getHistory(7, 20);
    expect([proj.length, proj[1].tool_calls?.length, proj.filter(m => m.role === "tool").length]).toEqual([5, 2, 2]);
    microcompact(session.getHistory() as any);
    new AutoCompact({ maxMessagesPerSession: 5 }).compactSession(session, "summary");
    expect(session.canonicalHash()).toBe(hash);
    await manager.save(session);
    const persisted = structuredClone(session.messages);
    expect(persisted.map(({ messageParts: _, ...f }) => f)).toEqual(facts.map(({ messageParts: _, ...f }) => f));
    for (let cold = 0; cold < 3; cold++) {
      manager.invalidate("parallel");
      const loaded = manager.getOrCreate("parallel");
      expect([loaded.messages, loaded.canonicalHash()]).toEqual([persisted, hash]);
      await manager.save(loaded);
    }
    const page = session.getCanonicalPage(100);
    (page.messages[0] as SessionEntry).content = "caller mutation";
    expect([session.canonicalHash(), session.getCanonicalPage(100, page.nextAfter!).messages[0].id]).toEqual([hash, facts[100].id]);

    // Legacy snapshot hydration with corrupt line & injected summary
    manager.importSnapshot("legacy", [
      JSON.stringify({ role: "user", content: "same" }), "{broken", JSON.stringify({ role: "user", content: "same" }),
      JSON.stringify({ role: "system", content: "Previous conversation summary:\nold" }),
      JSON.stringify({ __meta__: true, sessionKey: "legacy", metadata: { _last_summary: "old" } }),
    ].join("\n"));
    const leg = manager.getOrCreate("legacy");
    expect([leg.messages.length, leg.messages[0].id !== leg.messages[1].id]).toEqual([2, true]);
    const orig = structuredClone(leg.messages); await manager.save(leg);
    for (let i = 0; i < 3; i++) {
      manager.invalidate("legacy"); const cold = manager.getOrCreate("legacy");
      expect([cold.messages, cold.metadata.history_gaps]).toEqual([orig, leg.metadata.history_gaps]);
      await manager.save(cold);
    }

    // Capacity overflow refuses trim; retention refuses unsettled intents
    const bounded = new InMemorySessionStore({ maxCanonicalMessages: 2 });
    const bs = bounded.getOrCreate("bounded"); bs.addMessage("user", "old"); await bounded.save(bs);
    bs.addMessage("assistant", "reply"); bs.addMessage("user", "over limit");
    const bHash = bs.canonicalHash();
    await expect(bounded.save(bs)).rejects.toThrow("CANONICAL_CAPACITY_EXCEEDED");
    expect(bs.canonicalHash()).toBe(bHash);
    bounded.invalidate("bounded"); expect(bounded.getOrCreate("bounded").messages).toHaveLength(1);

    const ret = manager.getOrCreate("retention");
    ret.addMessage("user", "old");
    ret.addMessage("assistant", null, { tool_calls: [{ id: "intent", type: "function", function: { name: "write", arguments: "{}" } }] });
    ret.addMessage("user", "new");
    expect(() => ret.retainCanonicalRecentTurns(1, "policy")).toThrow("UNSETTLED");
    ret.messages.splice(2, 0, { role: "tool", content: "settled", tool_call_id: "intent" });
    ret.ensureFactIds(); ret.retainCanonicalRecentTurns(1, "operator policy");
    expect(ret.messages).toHaveLength(1);
    expect(ret.metadata.retention_boundaries).toMatchObject([{ count: 3, reason: "operator policy", firstId: expect.any(String), lastId: expect.any(String) }]);
  });

  it("protects active checkpoints under count/byte/LRU eviction and re-hydrates after rejected updates (Rounds 8-11)", async () => {
    const mkCp = (store: InMemorySessionStore, key: string, text = "active", cpId = `cp-${key}`) => {
      const s = store.getOrCreate(key); s.addMessage("user", text);
      s.metadata.runtime_checkpoint = { checkpoint_id: cpId, pendingToolCalls: [{ id: `tc-${key}` }] };
      return s;
    };

    // Round-8: evicts completed before active checkpoint
    const b8 = new InMemorySessionStore({ maxSessions: 4 });
    await b8.save(mkCp(b8, "active-checkpoint", "keep me"));
    for (let i = 0; i < 12; i++) { const d = b8.getOrCreate(`completed-${i}`); d.addMessage("user", `p-${i}`); d.addMessage("assistant", `r-${i}`); await b8.save(d); }
    expect([(await b8.listSessions()).length <= 4, b8.exportSnapshot("active-checkpoint") !== null, b8.exportSnapshot("completed-0"), b8.exportSnapshot("completed-11") !== null]).toEqual([true, true, null, true]);

    // Round-9: protects checkpoints at count/bytes & true read LRU
    const c9 = new InMemorySessionStore({ maxSessions: 3 });
    for (let i = 0; i < 3; i++) await c9.save(mkCp(c9, `cp-${i}`));
    const disp = c9.getOrCreate("completed-extra"); disp.addMessage("user", "done"); await c9.save(disp);
    expect([c9.exportSnapshot("cp-0") !== null, c9.exportSnapshot("completed-extra")]).toEqual([true, null]);

    const byte9 = new InMemorySessionStore({ maxSessions: 10, maxCanonicalBytes: 4096 });
    await byte9.save(mkCp(byte9, "cp-big", "a".repeat(650)));
    const eb = byte9.getOrCreate("completed-bytes"); eb.addMessage("user", "b".repeat(650)); await byte9.save(eb);
    expect([byte9.exportSnapshot("cp-big") !== null, byte9.exportSnapshot("completed-bytes")]).toEqual([true, null]);

    const lru = new InMemorySessionStore({ maxSessions: 2 });
    const k0 = lru.getOrCreate("k0"); k0.addMessage("user", "zero"); await lru.save(k0);
    const k1 = lru.getOrCreate("k1"); k1.addMessage("user", "one"); await lru.save(k1);
    lru.getOrCreate("k0");
    const k2 = lru.getOrCreate("k2"); k2.addMessage("user", "two"); await lru.save(k2);
    expect([lru.exportSnapshot("k0") !== null, lru.exportSnapshot("k1"), lru.exportSnapshot("k2") !== null]).toEqual([true, null, true]);

    // Round-10: strict count & byte enforcement for checkpoint-only workloads
    const c10 = new InMemorySessionStore({ maxSessions: 2 }); let rejCount = 0;
    for (let i = 0; i < 6; i++) { try { await c10.save(mkCp(c10, `cp-only-${i}`)); } catch (e: any) { expect(e.message).toBe("SESSION_CHECKPOINT_CAPACITY_EXCEEDED"); rejCount++; } }
    expect([rejCount, (await c10.listSessions()).length, c10.exportSnapshot("cp-only-0") !== null, c10.exportSnapshot("cp-only-1") !== null, c10.exportSnapshot("cp-only-5")]).toEqual([4, 2, true, true, null]);

    const b10 = new InMemorySessionStore({ maxSessions: 10, maxCanonicalBytes: 4096 }); let rejBytes = 0;
    for (let i = 0; i < 10; i++) { try { await b10.save(mkCp(b10, `cp-bytes-${i}`, "synthetic input")); } catch (e: any) { expect(e.message).toBe("SESSION_CHECKPOINT_CAPACITY_EXCEEDED"); rejBytes++; } }
    expect([rejBytes > 0, (b10 as any).totalSnapshotBytes <= 4096, b10.exportSnapshot("cp-bytes-0") !== null]).toEqual([true, true, true]);

    // Round-11: uncommitted mutations evicted on rejection so re-hydration returns last committed snapshot
    const r11 = new InMemorySessionStore({ maxSessions: 2, maxCanonicalBytes: 4096 });
    for (const k of ["a", "b"]) await r11.save(mkCp(r11, k, "x".repeat(450), `saved-${k}`));
    const mut = r11.getOrCreate("a"); mut.addMessage("user", "x".repeat(400));
    mut.metadata.runtime_checkpoint = { checkpoint_id: "rejected-a", pendingToolCalls: [{ id: "tc-new" }] };
    await expect(r11.save(mut)).rejects.toThrow("SESSION_CHECKPOINT_CAPACITY_EXCEEDED");
    const reh = r11.getOrCreate("a");
    expect([reh.messages.length, (reh.metadata.runtime_checkpoint as any)?.checkpoint_id]).toEqual([1, "saved-a"]);
    await expect(r11.flushAll()).resolves.toBeGreaterThanOrEqual(1);

    const rej11 = new InMemorySessionStore({ maxSessions: 2, maxCanonicalBytes: 4096, maxCanonicalMessages: 2 });
    for (let i = 0; i < 30; i++) await expect(rej11.save(mkCp(rej11, `oversize-${i}`, "x".repeat(2400)))).rejects.toThrow(/CAPACITY_EXCEEDED/);
    expect([(rej11 as any).cache.size <= 2, (await rej11.listSessions()).length]).toEqual([true, 0]);
  });
});
