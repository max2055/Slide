// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import type { MessageGroup } from "../types/chat-types.ts";
import {
  buildTurnFlowEntries,
  firstReasoningLine,
  formatTurnDuration,
  inferReasoningVerb,
  latestCompletedReasoningLine,
  resolveChatToolIcon,
  type ChatFlowItem,
} from "./turn-process.ts";
import "../components/chat-running-status.ts";
import type { ChatRunningStatus } from "../components/chat-running-status.ts";

function makeGroup(
  key: string,
  role: string,
  messages: unknown[],
  overrides: Partial<MessageGroup> = {},
): MessageGroup {
  return {
    kind: "group",
    key,
    role,
    messages: messages.map((message, index) => ({ message, key: `${key}:${index}` })),
    timestamp: Date.now(),
    isStreaming: false,
    ...overrides,
  };
}

describe("turn-process helpers", () => {
  it("extracts first and latest live reasoning summary lines without markdown bold", () => {
    expect(firstReasoningLine("\n**第一步检查慢查询**\n第二行内容")).toBe("第一步检查慢查询");
    expect(latestCompletedReasoningLine("第一段\n详细内容\n\n**第二段定位锁等待**\n继续分析")).toBe(
      "继续分析",
    );
    expect(latestCompletedReasoningLine("第一段\n\n**第二段定位锁等待**\n\n")).toBe(
      "第二段定位锁等待",
    );
    expect(latestCompletedReasoningLine("正在输入单行推理")).toBe("正在输入单行推理");
  });

  it("infers dynamic dsh-style Chinese active verbs from reasoning content", () => {
    expect(inferReasoningVerb("")).toBe("正在分析请求");
    expect(inferReasoningVerb("用户询问版本更新时间")).toBe("正在分析请求");
    expect(inferReasoningVerb("先调用 query_metrics 拉取最近监控数据")).toBe("正在规划步骤");
    expect(inferReasoningVerb("检测到 InnoDB 锁等待与慢查询突增")).toBe("正在排查分析");
    expect(inferReasoningVerb("核对主从延迟数值并确认是否恢复")).toBe("正在核对结果");
    expect(inferReasoningVerb("综合以上排查给出最终优化建议")).toBe("正在整理结论");
  });

  it("maps Slide tool names and approval states to semantic dsh hairline icons", () => {
    expect(resolveChatToolIcon("list_database_instances")).toBe("dsh-database");
    expect(resolveChatToolIcon("mysql_query")).toBe("dsh-database");
    expect(resolveChatToolIcon("execute_code")).toBe("dsh-command");
    expect(resolveChatToolIcon("exec")).toBe("dsh-command");
    expect(resolveChatToolIcon("query_metrics")).toBe("dsh-metrics");
    expect(resolveChatToolIcon("list_active_alerts")).toBe("dsh-alert");
    expect(resolveChatToolIcon("get_evidence_bundle")).toBe("dsh-context");
    expect(resolveChatToolIcon("search_source")).toBe("dsh-search");
    expect(resolveChatToolIcon("read_source_region")).toBe("dsh-code");
    expect(resolveChatToolIcon("slide_test_connection")).toBe("dsh-network");
    expect(resolveChatToolIcon("slide_update_db_config")).toBe("dsh-edit");
    expect(resolveChatToolIcon("mysql_query", true)).toBe("dsh-shield");
    expect(resolveChatToolIcon("unknown_tool")).toBe("dsh-command");
  });

  it("formats compact tabular durations", () => {
    expect(formatTurnDuration(0)).toBe("");
    expect(formatTurnDuration(800)).toBe("1s");
    expect(formatTurnDuration(12_400)).toBe("12s");
    expect(formatTurnDuration(65_000)).toBe("1m 05s");
    expect(formatTurnDuration(3_660_000)).toBe("1h 01m");
  });
});

describe("buildTurnFlowEntries (dsh settled-turn auto-collapse)", () => {
  const userGroup = makeGroup("u1", "user", [{ role: "user", content: "检查主库连接数" }]);
  const toolGroup = makeGroup("t1", "tool", [
    {
      role: "toolResult",
      toolName: "query_metrics",
      toolCallId: "tc-1",
      content: [{ type: "text", text: '{"connections": 42}' }],
    },
  ]);
  const answerGroup = makeGroup("a1", "assistant", [
    { role: "assistant", content: "当前主库连接数为 42，运行正常。", durationMs: 3200 },
  ]);

  it("auto-collapses settled turns with preceding tool process + final answer by default", () => {
    const items: ChatFlowItem[] = [userGroup, toolGroup, answerGroup];
    const entries = buildTurnFlowEntries(items, {
      autoExpandToolCalls: false,
      isStreaming: false,
      showReasoning: true,
    });
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ kind: "item", key: "u1" });
    expect(entries[1].kind).toBe("turn");
    if (entries[1].kind === "turn") {
      expect(entries[1].summary.foldable).toBe(true);
      expect(entries[1].summary.toolCount).toBe(1);
      expect(entries[1].summary.durationMs).toBe(3200);
      expect(entries[1].summary.status).toBe("completed");
      expect(entries[1].summary.processItems).toHaveLength(1);
      expect(entries[1].summary.answerItems).toHaveLength(1);
    }
  });

  it("keeps process expanded when autoExpandToolCalls preference is enabled", () => {
    const entries = buildTurnFlowEntries([userGroup, toolGroup, answerGroup], {
      autoExpandToolCalls: true,
      isStreaming: false,
      showReasoning: true,
    });
    const turn = entries[1];
    expect(turn.kind).toBe("turn");
    if (turn.kind === "turn") {
      expect(turn.summary.foldable).toBe(false);
    }
  });

  it("never collapses an actively streaming turn", () => {
    const streamingAnswer = makeGroup(
      "a-live",
      "assistant",
      [{ role: "assistant", content: "正在输出..." }],
      { isStreaming: true },
    );
    const entries = buildTurnFlowEntries([userGroup, toolGroup, streamingAnswer], {
      autoExpandToolCalls: false,
      isStreaming: true,
      showReasoning: true,
    });
    expect(entries.every((e) => e.kind === "item")).toBe(true);
  });

  it("keeps approval-required and failed turns unfolded for ops visibility", () => {
    const approvalTool = makeGroup("t-approval", "tool", [
      {
        role: "toolResult",
        toolName: "execute_sql",
        toolCallId: "tc-approval",
        content: [{ type: "text", text: "APPROVAL_REQUIRED: 待审批执行变更" }],
      },
    ]);
    const approvalEntries = buildTurnFlowEntries([userGroup, approvalTool, answerGroup], {
      autoExpandToolCalls: false,
      isStreaming: false,
      showReasoning: true,
    });
    expect(approvalEntries[1].kind).toBe("turn");
    if (approvalEntries[1].kind === "turn") {
      expect(approvalEntries[1].summary.foldable).toBe(false);
      expect(approvalEntries[1].summary.status).toBe("approval");
    }

    const failedAnswer = makeGroup("a-fail", "assistant", [
      { role: "assistant", content: "查询失败", stopReason: "failed" },
    ]);
    const failedEntries = buildTurnFlowEntries([userGroup, toolGroup, failedAnswer], {
      autoExpandToolCalls: false,
      isStreaming: false,
      showReasoning: true,
    });
    expect(failedEntries[1].kind).toBe("turn");
    if (failedEntries[1].kind === "turn") {
      expect(failedEntries[1].summary.foldable).toBe(false);
      expect(failedEntries[1].summary.status).toBe("failed");
    }
  });

  it("treats a completed turn with an intermediate tool error as completed and foldable", () => {
    const failedTool = makeGroup("t-err", "tool", [
      {
        role: "toolResult",
        toolName: "query_metrics",
        toolCallId: "tc-err",
        toolOutcome: "error",
        content: [{ type: "text", text: "metric not found" }],
      },
    ]);
    const okTool = makeGroup("t-ok", "tool", [
      {
        role: "toolResult",
        toolName: "query_metrics",
        toolCallId: "tc-ok",
        toolOutcome: "ok",
        content: [{ type: "text", text: '{"connections": 12}' }],
      },
    ]);
    const entries = buildTurnFlowEntries([userGroup, failedTool, okTool, answerGroup], {
      autoExpandToolCalls: false,
      isStreaming: false,
      showReasoning: true,
    });
    expect(entries[1].kind).toBe("turn");
    if (entries[1].kind === "turn") {
      expect(entries[1].summary.status).toBe("completed");
      expect(entries[1].summary.foldable).toBe(true);
      expect(entries[1].summary.toolCount).toBe(2);
    }
  });

  it("keeps an interrupted turn ending in tools inside processItems without mid-trace split", () => {
    const midText = makeGroup("a-mid", "assistant", [
      { role: "assistant", content: "先发现可用指标。", stopReason: "failed" },
    ]);
    const trailingTool = makeGroup("t-tail", "tool", [
      {
        role: "toolResult",
        toolName: "query_metrics",
        toolCallId: "tc-tail",
        toolOutcome: "error",
        content: [{ type: "text", text: "timeout" }],
      },
    ]);
    const entries = buildTurnFlowEntries([userGroup, toolGroup, midText, trailingTool], {
      autoExpandToolCalls: false,
      isStreaming: false,
      showReasoning: true,
    });
    expect(entries[1].kind).toBe("turn");
    if (entries[1].kind === "turn") {
      expect(entries[1].summary.status).toBe("failed");
      expect(entries[1].summary.foldable).toBe(false);
      expect(entries[1].summary.processItems).toHaveLength(3);
      expect(entries[1].summary.answerItems).toHaveLength(0);
    }
  });

  it("keeps leading confirmed assistant prose visible outside the collapsed process block", () => {
    const prefixProse = makeGroup("p0", "assistant", [{ role: "assistant", content: "已确认前文" }]);
    const entries = buildTurnFlowEntries([prefixProse, toolGroup, answerGroup], {
      autoExpandToolCalls: false,
      isStreaming: false,
      showReasoning: true,
    });
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ kind: "item", key: "p0" });
    expect(entries[1].kind).toBe("turn");
    if (entries[1].kind === "turn") {
      expect(entries[1].summary.foldable).toBe(true);
      expect(entries[1].summary.processItems.map((item) => item.key)).toEqual(["t1"]);
      expect(entries[1].summary.answerItems.map((item) => item.key)).toEqual(["a1"]);
    }
  });

  it("lifts embedded thinking from the final answer group into the collapsed process section", () => {
    const answerWithThinking = makeGroup("a-think", "assistant", [
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "核对工具结果后整理最终进展汇报" },
          { type: "text", text: "# 进展汇报\n已完成核对。" },
        ],
      },
    ]);
    const entries = buildTurnFlowEntries([userGroup, toolGroup, answerWithThinking], {
      autoExpandToolCalls: false,
      isStreaming: false,
      showReasoning: true,
    });
    expect(entries[1].kind).toBe("turn");
    if (entries[1].kind === "turn") {
      expect(entries[1].summary.foldable).toBe(true);
      expect(entries[1].summary.suppressAnswerReasoning).toBe(true);
      expect(entries[1].summary.processItems.map((item) => item.key)).toEqual([
        "t1",
        "a-think:embedded-thinking",
      ]);
      expect(entries[1].summary.answerItems.map((item) => item.key)).toEqual(["a-think"]);
    }
  });
});

describe("<chat-running-status> isolated timer component", () => {
  it("renders status phase, holding slot, and updates elapsed clock independently", async () => {
    vi.useFakeTimers();
    try {
      const start = Date.now();
      const el = document.createElement("chat-running-status") as ChatRunningStatus;
      el.active = true;
      el.phase = "waiting_model";
      el.startedAt = start;
      el.connected = true;
      document.body.appendChild(el);
      await el.updateComplete;

      const status = el.querySelector('.chat-runtime-status[role="status"]');
      expect(status).not.toBeNull();
      expect(status?.textContent).toContain("等待模型响应");
      expect(el.querySelector(".dsh-running__duration")).toBeNull();

      vi.advanceTimersByTime(5_100);
      await el.updateComplete;
      expect(el.querySelector(".dsh-running__duration")?.textContent?.trim()).toBe("5s");

      el.active = false;
      el.holding = true;
      await el.updateComplete;
      expect(el.querySelector(".chat-runtime-status")?.hasAttribute("data-holding")).toBe(true);

      el.remove();
    } finally {
      vi.useRealTimers();
    }
  });
});
