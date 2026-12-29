// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import type { MessageGroup } from "../types/chat-types.ts";
import {
  buildTurnFlowEntries, firstReasoningLine, formatTurnDuration, inferReasoningVerb,
  latestCompletedReasoningLine, resolveChatToolIcon, type ChatFlowItem,
} from "./turn-process.ts";
import "../components/chat-running-status.ts";
import type { ChatRunningStatus } from "../components/chat-running-status.ts";

const makeGroup = (key: string, role: string, messages: unknown[], overrides: Partial<MessageGroup> = {}): MessageGroup => ({
  kind: "group", key, role, messages: messages.map((message, index) => ({ message, key: `${key}:${index}` })),
  timestamp: Date.now(), isStreaming: false, ...overrides,
});

describe("turn-process helpers", () => {
  it("extracts reasoning summary lines, infers Chinese active verbs, maps tool icons, and formats durations", () => {
    expect(firstReasoningLine("\n**第一步检查慢查询**\n第二行内容")).toBe("第一步检查慢查询");
    expect(latestCompletedReasoningLine("第一段\n详细内容\n\n**第二段定位锁等待**\n继续分析")).toBe("继续分析");
    expect(latestCompletedReasoningLine("第一段\n\n**第二段定位锁等待**\n\n")).toBe("第二段定位锁等待");
    expect(latestCompletedReasoningLine("正在输入单行推理")).toBe("正在输入单行推理");

    for (const [text, verb] of [
      ["", "正在分析请求"], ["用户询问版本更新时间", "正在分析请求"],
      ["先调用 query_metrics 拉取最近监控数据", "正在规划步骤"], ["检测到 InnoDB 锁等待与慢查询突增", "正在排查分析"],
      ["核对主从延迟数值并确认是否恢复", "正在核对结果"], ["综合以上排查给出最终优化建议", "正在整理结论"],
    ] as const) expect(inferReasoningVerb(text)).toBe(verb);

    for (const [tool, icon, approval] of [
      ["list_database_instances", "dsh-database"], ["mysql_query", "dsh-database"],
      ["execute_code", "dsh-command"], ["exec", "dsh-command"], ["query_metrics", "dsh-metrics"],
      ["list_active_alerts", "dsh-alert"], ["get_evidence_bundle", "dsh-context"],
      ["search_source", "dsh-search"], ["read_source_region", "dsh-code"],
      ["slide_test_connection", "dsh-network"], ["slide_update_db_config", "dsh-edit"],
      ["mysql_query", "dsh-shield", true], ["unknown_tool", "dsh-command"],
    ] as Array<[string, string, boolean?]>) expect(resolveChatToolIcon(tool, approval)).toBe(icon);

    for (const [ms, out] of [[0, ""], [800, "1s"], [12_400, "12s"], [65_000, "1m 05s"], [3_660_000, "1h 01m"]] as const) {
      expect(formatTurnDuration(ms)).toBe(out);
    }
  });
});

describe("buildTurnFlowEntries (dsh settled-turn auto-collapse)", () => {
  const userGroup = makeGroup("u1", "user", [{ role: "user", content: "检查主库连接数" }]);
  const tool = (key: string, toolName: string, text: string, toolOutcome?: string) =>
    makeGroup(key, "tool", [{ role: "toolResult", toolName, toolCallId: `tc-${key}`, ...(toolOutcome ? { toolOutcome } : {}), content: [{ type: "text", text }] }]);
  const toolGroup = tool("t1", "query_metrics", '{"connections": 42}');
  const answerGroup = makeGroup("a1", "assistant", [{ role: "assistant", content: "当前主库连接数为 42，运行正常。", durationMs: 3200 }]);
  const run = (items: ChatFlowItem[], opts: { autoExpandToolCalls?: boolean; isStreaming?: boolean; showToolCalls?: boolean; showReasoning?: boolean } = {}) =>
    buildTurnFlowEntries(items, { autoExpandToolCalls: false, isStreaming: false, showReasoning: true, ...opts });

  it("handles settled auto-collapse, autoExpand preference, active streaming, approval/failure, and intermediate tool errors", () => {
    const settled = run([userGroup, toolGroup, answerGroup]);
    expect(settled).toHaveLength(2);
    expect(settled[0]).toMatchObject({ kind: "item", key: "u1" });
    expect(settled[1]).toMatchObject({ kind: "turn", summary: { foldable: true, toolCount: 1, durationMs: 3200, status: "completed" } });
    if (settled[1].kind === "turn") expect([settled[1].summary.processItems.length, settled[1].summary.answerItems.length]).toEqual([1, 1]);

    expect(run([userGroup, toolGroup, answerGroup], { autoExpandToolCalls: true })[1]).toMatchObject({ kind: "turn", summary: { foldable: false } });

    const live = makeGroup("a-live", "assistant", [{ role: "assistant", content: "正在输出..." }], { isStreaming: true });
    expect(run([userGroup, toolGroup, live], { isStreaming: true }).every(e => e.kind === "item")).toBe(true);

    expect(run([userGroup, tool("t-approval", "execute_sql", "APPROVAL_REQUIRED: 待审批执行变更"), answerGroup])[1])
      .toMatchObject({ kind: "turn", summary: { foldable: false, status: "approval" } });
    expect(run([userGroup, toolGroup, makeGroup("a-fail", "assistant", [{ role: "assistant", content: "查询失败", stopReason: "failed" }])])[1])
      .toMatchObject({ kind: "turn", summary: { foldable: false, status: "failed" } });

    const recovered = run([userGroup, tool("t-err", "query_metrics", "metric not found", "error"), tool("t-ok", "query_metrics", '{"connections": 12}', "ok"), answerGroup])[1];
    expect(recovered).toMatchObject({ kind: "turn", summary: { status: "completed", foldable: true, toolCount: 2 } });
  });

  it("preserves interrupted trailing tools, leading confirmed prose, and lifts embedded answer thinking", () => {
    const mid = makeGroup("a-mid", "assistant", [{ role: "assistant", content: "先发现可用指标。", stopReason: "failed" }]);
    const interrupted = run([userGroup, toolGroup, mid, tool("t-tail", "query_metrics", "timeout", "error")])[1];
    expect(interrupted).toMatchObject({ kind: "turn", summary: { status: "failed", foldable: false } });
    if (interrupted.kind === "turn") expect([interrupted.summary.processItems.length, interrupted.summary.answerItems.length]).toEqual([3, 0]);

    const prefix = makeGroup("p0", "assistant", [{ role: "assistant", content: "已确认前文" }]);
    const withPrefix = run([prefix, toolGroup, answerGroup]);
    expect(withPrefix).toHaveLength(2);
    expect(withPrefix[0]).toMatchObject({ kind: "item", key: "p0" });
    if (withPrefix[1].kind === "turn") {
      expect(withPrefix[1].summary.foldable).toBe(true);
      expect(withPrefix[1].summary.processItems.map(i => i.key)).toEqual(["t1"]);
      expect(withPrefix[1].summary.answerItems.map(i => i.key)).toEqual(["a1"]);
    }

    const withThink = makeGroup("a-think", "assistant", [{ role: "assistant", content: [{ type: "thinking", thinking: "核对工具结果后整理最终进展汇报" }, { type: "text", text: "# 进展汇报\n已完成核对。" }] }]);
    const lifted = run([userGroup, toolGroup, withThink])[1];
    expect(lifted).toMatchObject({ kind: "turn", summary: { foldable: true, suppressAnswerReasoning: true } });
    if (lifted.kind === "turn") {
      expect(lifted.summary.processItems.map(i => i.key)).toEqual(["t1", "a-think:embedded-thinking"]);
      expect(lifted.summary.answerItems.map(i => i.key)).toEqual(["a-think"]);
    }
  });

  it("omits tool-only turn headers when showToolCalls is false while keeping thinking and approvals", () => {
    const toolOnlyHidden = run([userGroup, toolGroup, answerGroup], { showToolCalls: false });
    expect(toolOnlyHidden.every((e) => e.kind === "item")).toBe(true);

    const thinkOnlyGroup = makeGroup("a-think-step", "assistant", [{ role: "assistant", content: [{ type: "thinking", thinking: "先检查慢查询" }] }]);
    const withThinkAndTools = run([userGroup, thinkOnlyGroup, toolGroup, answerGroup], { showToolCalls: false });
    expect(withThinkAndTools[1]).toMatchObject({ kind: "turn", summary: { foldable: true, toolCount: 0, thinkingCount: 1 } });
    if (withThinkAndTools[1].kind === "turn") {
      expect(withThinkAndTools[1].summary.processItems.map((i) => i.key)).toEqual(["a-think-step"]);
    }

    const approvalTurn = run([userGroup, tool("t-approval", "execute_sql", "APPROVAL_REQUIRED: 待审批"), answerGroup], { showToolCalls: false });
    expect(approvalTurn[1]).toMatchObject({ kind: "turn", summary: { foldable: false, status: "approval", toolCount: 1 } });
  });
});

describe("<chat-running-status> isolated timer component", () => {
  it("renders status phase, holding slot, and updates elapsed clock independently", async () => {
    vi.useFakeTimers();
    try {
      const el = document.createElement("chat-running-status") as ChatRunningStatus;
      Object.assign(el, { active: true, phase: "waiting_model", startedAt: Date.now(), connected: true });
      document.body.appendChild(el); await el.updateComplete;
      expect(el.querySelector('.chat-runtime-status[role="status"]')?.textContent).toContain("等待模型响应");
      expect(el.querySelector(".dsh-running__duration")).toBeNull();

      vi.advanceTimersByTime(5_100); await el.updateComplete;
      expect(el.querySelector(".dsh-running__duration")?.textContent?.trim()).toBe("5s");

      el.active = false; el.holding = true; await el.updateComplete;
      expect(el.querySelector(".chat-runtime-status")?.hasAttribute("data-holding")).toBe(true);
      el.remove();
    } finally { vi.useRealTimers(); }
  });
});
