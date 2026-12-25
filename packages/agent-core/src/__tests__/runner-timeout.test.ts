import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { AgentRunner } from "../runner.js";
import type { LLMCallOptions, LLMResponse } from "../types.js";
import { makeProvider, makeReply, makeRunSpec, StreamingHook } from "./test-helpers.js";

const hanging = () => makeProvider({ model: "hanging-model", chat: () => new Promise<LLMResponse>(() => {}) });
const spec = (overrides = {}) => makeRunSpec({ initialMessages: [], model: "test-model", maxToolResultChars: 10000, ...overrides });

describe("AgentRunner timeout layering", () => {
  beforeEach(() => { delete process.env.SLIDE_LLM_TIMEOUT_S; delete process.env.SLIDE_STREAM_IDLE_TIMEOUT_S; });
  afterEach(() => { delete process.env.SLIDE_LLM_TIMEOUT_S; delete process.env.SLIDE_STREAM_IDLE_TIMEOUT_S; });

  it("propagates timeout options, enforces wall-clock/idle/env/empty-retry timeouts without throwing, and allows fast completions", async () => {
    let lastOpts: LLMCallOptions | undefined;
    const recProv = makeProvider({ model: "recording-model", chat: async (_m, _t, o) => { lastOpts = o; return makeReply("test response"); } });
    const recRunner = new AgentRunner(recProv);
    process.env.SLIDE_STREAM_IDLE_TIMEOUT_S = "17";
    await recRunner.run(spec({ hook: new StreamingHook(), llmTimeoutS: 9 }));
    expect([lastOpts?.timeoutS, lastOpts?.streamIdleTimeoutS]).toEqual([9, 9]);
    await recRunner.run(spec({ hook: new StreamingHook() }));
    expect([lastOpts?.timeoutS, lastOpts?.streamIdleTimeoutS]).toEqual([300, 17]);
    delete process.env.SLIDE_STREAM_IDLE_TIMEOUT_S;

    // Fast provider completes cleanly
    const fast = await new AgentRunner(makeProvider({ model: "normal-model", chat: async () => makeReply("fast response") })).run(spec({ llmTimeoutS: 5 }));
    expect([fast.stopReason, fast.error]).toEqual(["completed", null]);

    // Non-streaming timeout returns structured timed_out without throwing
    const hangRunner = new AgentRunner(hanging());
    const rNon = await hangRunner.run(spec({ llmTimeoutS: 0.1 }));
    expect([rNon.stopReason, /timed out/.test(rNon.error ?? ""), /timeout|timed out/i.test(rNon.finalContent ?? "")]).toEqual(["timed_out", true, true]);

    // Streaming wall-clock vs idle timeout
    const rWall = await hangRunner.run(spec({ llmTimeoutS: 0.02, hook: new StreamingHook() }));
    expect([rWall.stopReason, rWall.resolution?.reasonCode]).toEqual(["timed_out", "MODEL_REQUEST_TIMEOUT"]);
    const rIdle = await hangRunner.run(spec({ llmTimeoutS: 1, streamIdleTimeoutS: 0.02, hook: new StreamingHook() }));
    expect([rIdle.stopReason, rIdle.resolution?.reasonCode]).toEqual(["timed_out", "MODEL_IDLE_TIMEOUT"]);

    // SLIDE_LLM_TIMEOUT_S fallback
    process.env.SLIDE_LLM_TIMEOUT_S = "0.1";
    const rEnv = await hangRunner.run(spec());
    expect([rEnv.stopReason, /timed out/.test(rEnv.error ?? "")]).toEqual(["timed_out", true]);
    delete process.env.SLIDE_LLM_TIMEOUT_S;

    // Empty-response finalization retry also enforces run timeout
    let calls = 0;
    const rEmpty = await new AgentRunner(makeProvider({ chat: async () => ++calls === 1 ? makeReply("") : new Promise<LLMResponse>(() => {}) })).run(spec({ llmTimeoutS: 0.1 }));
    expect([calls, rEmpty.stopReason, /timed out/i.test(rEmpty.error ?? "")]).toEqual([2, "timed_out", true]);
  });
});
