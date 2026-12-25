import assert from "node:assert/strict";
import { it } from "vitest";
import { autoCompact } from "../runtime/auto-compact.js";
import { ContextManager, sourceHash } from "../runtime/context-manager.js";
import { RecoveryPolicy } from "../runtime/recovery-policy.js";
import { RapidRefill } from "../runtime/rapid-refill.js";
import { ToolRegistry } from "../tool-registry.js";
import { currentTime, projectContextBlocks, runtimeBlock } from "../context-block.js";
import { makeProvider, makeReply, makeRunSpec, makeTool } from "./test-helpers.js";

const brief = { goal: ["inspect db-42"], constraints: ["read only"], done: [], pending: ["review evidence"], evidence: ["e-1"], uncertain: ["unknown metric; no replay"] };
const baseSpec = (raw: any[], extra: Record<string, unknown> = {}) => makeRunSpec({
  initialMessages: raw, model: "unknown-tokenizer", maxIterations: 4, maxToolResultChars: 128000,
  contextWindowTokens: 16000, maxTokens: 4096, contextPolicy: { summaryMaxTokens: 2048 }, checkpointCallback: async () => {}, ...extra,
});
const targetFrom = (msgs: any[]) => Number(msgs[0].content.match(/within (\d+) UTF-8/)[1]);

it("coexists summary output with protected context across budget, overflow, persistence, and no-room modes", async () => {
  const verbose = { ...brief, evidence: ["e-1: " + "observed data ".repeat(350)] };
  const raw: any[] = [
    { id: "policy", role: "system", content: "Read only." }, { id: "goal", role: "user", content: "inspect db-42" },
    { id: "history", role: "assistant", content: "historical fact ".repeat(500) },
    { id: "latest", role: "user", content: "report evidence " + "protected ".repeat(590) },
  ];
  for (const mode of ["respects-budget", "ignores-budget", "persistence-fails", "no-room"]) {
    let sends = 0, ceiling = 0; const receipts: any[] = [];
    const spec = baseSpec(raw, { model: "same-model", maxIterations: 6, maxToolResultChars: 1000, ...(mode === "no-room" ? { contextBlockLimit: 6400 } : {}) });
    const provider = makeProvider({
      model: "same-model", chat: async () => { throw Error("ordinary request forbidden"); },
      chatStream: async (m, _t, _c, o) => {
        sends++; ceiling = o!.maxTokens!; const bt = targetFrom(m);
        return makeReply(JSON.stringify(mode === "ignores-budget" || bt >= Buffer.byteLength(JSON.stringify(verbose)) ? verbose : brief), { usage: { prompt_tokens: 3199, completion_tokens: Math.min(ceiling, 1419) } });
      },
    });
    const manager = new ContextManager(spec, provider); let err: any;
    try {
      await autoCompact(manager, raw, provider, new RecoveryPolicy(), new RapidRefill(), async (_rec, _st, rcpt) => {
        if (rcpt) { receipts.push(rcpt); if (mode === "persistence-fails") throw Error("CHECKPOINT_FAILURE"); }
      });
    } catch (e) { err = e; }

    if (mode === "respects-budget") {
      assert(!err, String(err)); assert.equal(sends, 1); assert(ceiling <= 2048); assert.equal(receipts[0].status, "accepted");
      assert.deepEqual(manager.summary!.summary, brief); manager.assertFits(manager.project(raw));
      assert.equal(manager.inputBudget, 10880); assert.equal(raw[3].content, "report evidence " + "protected ".repeat(590));
    } else if (mode === "ignores-budget") {
      assert.equal(err?.code, "CONTEXT_UNRECOVERABLE"); assert.equal(sends, 1); assert.equal(receipts.length, 0); assert(!manager.summary);
    } else if (mode === "persistence-fails") {
      assert.equal(err?.message, "CHECKPOINT_FAILURE"); assert.equal(receipts.length, 1); assert(!manager.summary); assert.equal(sends, 1);
    } else {
      assert(err); assert.equal(sends, 0); assert(!manager.summary);
    }
  }
});

it("sizes UTF-8 output headroom accurately without future-growth truncation and includes request-only suffixes", async () => {
  // 1. UTF-8 byte-to-token safety
  const t1 = new ToolRegistry(); t1.register(makeTool("read_only", async () => null));
  const raw1: any[] = [{ role: "system", content: "Read only." }, { role: "user", content: "original goal" }, { role: "assistant", content: "historical ".repeat(600) }, { role: "user", content: "protected ".repeat(440) }];
  let gen1: any, sends1 = 0;
  const p1 = makeProvider({ model: "unknown-tokenizer", chatStream: async (m, _t, _c, o) => {
    sends1++; const target = targetFrom(m); gen1 = { ...brief, evidence: ["x".repeat(Math.floor(target / 2))] };
    const content = JSON.stringify(gen1); assert(Buffer.byteLength(content) <= target);
    const req = Buffer.byteLength(content), ok = o!.maxTokens! >= req;
    return makeReply(ok ? content : content.slice(0, -1), { finishReason: ok ? "stop" : "length", usage: { prompt_tokens: 100, completion_tokens: Math.min(req, o!.maxTokens!) } });
  } });
  const m1 = new ContextManager(baseSpec(raw1, { tools: t1 }), p1);
  await autoCompact(m1, raw1, p1, new RecoveryPolicy(), new RapidRefill(), async () => {});
  assert.equal(sends1, 1); assert.deepEqual(m1.summary?.summary, gen1); m1.assertFits(m1.project(raw1));

  // 2. Future-growth target cannot truncate a summary that fits actual headroom
  const t2 = new ToolRegistry(); t2.register(makeTool("inspect", async () => null));
  const raw2: any[] = [{ role: "system", content: "Read only" }, { role: "user", content: "inspect db-42" }, { role: "assistant", content: "old facts ".repeat(600) }, { role: "user", content: "protected ".repeat(440) }];
  const sum2 = { ...brief, evidence: ["e-1 " + "x".repeat(800)] };
  const s2 = baseSpec(raw2, { tools: t2 });
  const minMgr = new ContextManager(s2);
  minMgr.summary = { schemaVersion: 1, sourceStart: 0, sourceEnd: 3, sourceHash: sourceHash(raw2.slice(0, 3)), generation: 1, provenance: "legacy/unknown", summary: { goal: ["pending"], constraints: [], done: [], pending: [], evidence: [], uncertain: [] } };
  s2.contextBlockLimit = minMgr.tokens(minMgr.project(raw2)) + 4096 + 400;
  let sends2 = 0, ceil2 = 0;
  const p2 = makeProvider({ model: "unknown-tokenizer", chatStream: async (m, _t, _c, o) => {
    sends2++; ceil2 = o!.maxTokens!; assert.equal(targetFrom(m), 300); const ok = ceil2 >= 500;
    return makeReply(JSON.stringify(sum2).slice(0, ok ? undefined : -1), { finishReason: ok ? "stop" : "length", usage: { prompt_tokens: 100, completion_tokens: Math.min(ceil2, 500) } });
  } });
  const m2 = new ContextManager(s2, p2);
  await autoCompact(m2, raw2, p2, new RecoveryPolicy(), new RapidRefill(), async () => {});
  assert.equal(sends2, 1); assert(ceil2 >= 500 && ceil2 <= 2048); assert.deepEqual(m2.summary?.summary, sum2); m2.assertFits(m2.project(raw2));

  // 3. Request-only suffix (clock + continuation) reduces summary headroom
  const raw3: any[] = [{ role: "system", content: "Read only" }, { role: "user", content: "inspect db-42" }, { role: "assistant", content: "historical ".repeat(500) }, { role: "user", content: "protected ".repeat(440) }];
  const before3 = structuredClone(raw3), targets: number[] = [];
  const suffix: any[] = [{ role: "assistant", content: "continuation ".repeat(40) }, ...projectContextBlocks([runtimeBlock("runtime", currentTime()), runtimeBlock("reminder", "Finish the evidence review.")])];
  for (const extra of [[], suffix]) {
    const p3 = makeProvider({ model: "unknown-tokenizer", chatStream: async m => { targets.push(targetFrom(m)); return makeReply(JSON.stringify(brief), { usage: { prompt_tokens: 100, completion_tokens: 100 } }); } });
    const m3 = new ContextManager(baseSpec(raw3), p3);
    await autoCompact(m3, raw3, p3, new RecoveryPolicy(), new RapidRefill(), async () => {}, false, extra);
    m3.assertFits([...m3.project(raw3), ...extra]); assert.equal(m3.summary?.sourceHash, sourceHash(raw3.slice(0, m3.summary!.sourceEnd)));
  }
  assert(targets[1] < targets[0]); assert.deepEqual(raw3, before3);
});
