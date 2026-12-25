import assert from "node:assert/strict";
import { it } from "vitest";
import { autoCompact } from "../runtime/auto-compact.js";
import { ContextManager } from "../runtime/context-manager.js";
import { RecoveryPolicy } from "../runtime/recovery-policy.js";
import { RapidRefill } from "../runtime/rapid-refill.js";
import type { Message } from "../types.js";
import { makeProvider, makeReply, makeRunSpec } from "./test-helpers.js";

it("summary responses require durable matched disposition", async () => {
  const valid = { goal: ["inspect db-42"], constraints: ["read only"], done: [], pending: ["review"], evidence: ["e-1"], uncertain: ["no replay"] };
  const originalInfo = console.info;
  console.info = () => {};
  try {
    for (const kind of ["valid", "fence", "json", "schema", "length", "tool", "error", "lost", "save", "rejected-save"]) {
      const response: any = makeReply(JSON.stringify(valid), { usage: { prompt_tokens: 11, completion_tokens: 7 } });
      if (kind === "fence") response.content = "```json\n" + response.content + "\n```";
      if (kind === "json") response.content = "not json";
      if (kind === "schema" || kind === "rejected-save") response.content = "{}";
      if (kind === "length") response.finishReason = "length";
      if (kind === "tool") { response.hasToolCalls = true; response.toolCalls = [{ id: "x", name: "read_only", arguments: {} }]; }
      if (kind === "error") { response.error = "synthetic transport"; response.finishReason = "error"; }

      let options: any, sends = 0; const receipts: any[] = [];
      const provider = makeProvider({
        model: "same-model",
        chat: async () => { throw Error("ordinary dispatch forbidden"); },
        chatStream: async (_m, _t, _c, o) => { options = o; sends++; if (kind === "lost") throw Error("synthetic lost"); return response; },
      });
      const raw: Message[] = [
        { role: "system", content: "Read only." }, { role: "user", content: "inspect db-42" },
        { role: "assistant", content: "historical record ".repeat(650) }, { role: "user", content: "report evidence" },
      ];
      const spec = makeRunSpec({ initialMessages: raw, model: "same-model", maxIterations: 6, contextWindowTokens: 15000, maxTokens: 500, contextPolicy: { summaryMaxTokens: 500 }, checkpointCallback: async () => {} });
      const manager = new ContextManager(spec, provider);
      let error: any;
      try {
        await autoCompact(manager, raw, provider, new RecoveryPolicy(), new RapidRefill(), async (_rec, _st, receipt) => {
          if (receipt) { receipts.push(structuredClone(receipt)); if (kind === "save" || kind === "rejected-save") throw Error("synthetic checkpoint unavailable"); }
        });
      } catch (e) { error = e; }

      assert.equal(sends, 1, kind);
      assert.equal(options?.requestIdentity?.purpose, "summary", kind);
      assert.match(options?.requestIdentity?.id ?? "", /^[a-f0-9-]{36}$/, kind);
      if (kind === "lost") {
        assert(error); assert.equal(receipts.length, 0); assert.equal(manager.summary, undefined);
      } else {
        assert.equal(receipts.length, 1);
        const receipt = receipts[0];
        assert.equal(receipt.id, options.requestIdentity.id);
        assert.match(receipt.responseHash, /^[a-f0-9]{64}$/);
        assert.equal(receipt.status, ["valid", "fence", "save"].includes(kind) ? "accepted" : "rejected");
        if (kind === "valid" || kind === "fence") { assert(!error); assert.deepEqual(manager.summary?.summary, valid); }
        else { assert(error); assert.equal(manager.summary, undefined); if (!kind.includes("save")) assert.equal(error.code, "SUMMARY_INVALID"); }
        if (kind === "json") assert.equal(receipt.reason, "json");
        if (kind === "schema") assert.equal(receipt.reason, "schema");
        if (kind === "length") assert.equal(receipt.reason, "incomplete");
      }
    }
  } finally { console.info = originalInfo; }
});
