import type { IconName } from "../../../icons.js";
import type { ChatItem, MessageGroup } from "../types/chat-types.ts";
import { extractThinkingCached } from "./message-extract.ts";
import { isToolResultMessage, joinMessageText, normalizeMessage } from "./message-normalizer.ts";
import { extractToolCards } from "./tool-cards.ts";

/**
 * Extract the first non-empty line of a reasoning string (used when settled).
 */
export function firstReasoningLine(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  const newline = trimmed.indexOf("\n");
  const line = newline === -1 ? trimmed : trimmed.slice(0, newline);
  return line.replaceAll("**", "").trim();
}

/**
 * Extract the latest non-empty line of reasoning text while streaming
 * (mirrors DeepSeek Harness single-line live refreshing ReasoningRow).
 * Trailing blank lines hold the previous non-empty line to avoid flicker.
 */
export function latestCompletedReasoningLine(text: string): string {
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const cleaned = lines[i].replaceAll("**", "").trim();
    if (cleaned !== "") return cleaned;
  }
  return "";
}

/**
 * Derive a calm, dsh-style Chinese active verb from the current reasoning tail
 * so the single-line streaming ticker reflects what the agent is currently doing.
 */
export function inferReasoningVerb(text: string): string {
  const probe = (latestCompletedReasoningLine(text) || text.slice(-240)).trim();
  if (!probe) return "正在分析请求";
  if (/(?:结论|总结|汇总|给出建议|优化建议|最终|综上|回复用户|答复|整理报告|\bsummary\b|\bconclude\b|\brecommend\b|\bfinal answer\b)/i.test(probe)) {
    return "正在整理结论";
  }
  if (/(?:验证|核对|确认|比对|检查结果|复核|\bverify\b|\bconfirm\b|\bvalidate\b|\bdouble[- ]check\b)/i.test(probe)) {
    return "正在核对结果";
  }
  if (/(?:排查|定位|诊断|慢查询|锁等待|告警|日志|延迟|指标|索引|故障|异常|报错|死锁|\berror\b|\block\b|\bslow\b|\balert\b|\bdiagnos|\binvestigat|\bmetric\b|\bsql\b|\bselect\b|\bexplain\b)/i.test(probe)) {
    return "正在排查分析";
  }
  if (/(?:调用|查询|拉取|获取|工具|步骤|计划|下一步|先查|先看|检查|\bquery\b|\bfetch\b|\btool\b|\bplan\b|\bstep\b|\binspect\b)/i.test(probe)) {
    return "正在规划步骤";
  }
  return "正在分析请求";
}

/**
 * Map a Slide platform tool name (and approval state) to a semantic dsh-style
 * hairline icon instead of a generic lightning bolt.
 */
export function resolveChatToolIcon(name?: string, isApproval = false): IconName {
  if (isApproval) return "dsh-shield";
  const key = (name ?? "").trim().toLowerCase();
  if (!key) return "dsh-command";
  if (/(?:exec|bash|shell|execute_code|command|ssh|process|terminal)/.test(key)) {
    return "dsh-command";
  }
  if (/(?:alert|diagnos|incident|anomaly|recovery)/.test(key)) {
    return "dsh-alert";
  }
  if (/(?:metric|observation|health|check_status|awr|ash|performance|stat)/.test(key)) {
    return "dsh-metrics";
  }
  if (/(?:evidence|context|memory|manifest|relation|knowledge)/.test(key)) {
    return "dsh-context";
  }
  if (/(?:read_source|symbol_definition|code_review|ast)/.test(key)) {
    return "dsh-code";
  }
  if (/(?:search|grep|find|discover|list_resources|list_server)/.test(key)) {
    return "dsh-search";
  }
  if (/(?:network|test_connection|endpoint|web_|http|fetch_url)/.test(key)) {
    return "dsh-network";
  }
  if (/(?:add_|update_|record_|create_|write|edit|patch|delete_|complete_)/.test(key)) {
    return "dsh-edit";
  }
  if (/(?:database|db_|mysql|postgres|pg_|oracle|dameng|sql|schema|tablespace|instance)/.test(key)) {
    return "dsh-database";
  }
  if (/(?:read|browse|get_|list_)/.test(key)) {
    return "dsh-browse";
  }
  return "dsh-command";
}

/** Compact tabular-nums duration formatter (e.g. "8s", "1m 12s"). */
export function formatTurnDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const totalSeconds = Math.max(1, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds > 0 ? `${minutes}m ${String(seconds).padStart(2, "0")}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMin = minutes % 60;
  return `${hours}h ${String(remMin).padStart(2, "0")}m`;
}

export type ChatFlowItem = ChatItem | MessageGroup;

export type TurnProcessSummary = {
  turnKey: string;
  foldable: boolean;
  hasProcess: boolean;
  suppressAnswerReasoning?: boolean;
  toolCount: number;
  thinkingCount: number;
  durationMs: number | null;
  status: "completed" | "failed" | "stopped" | "approval";
  processItems: ChatFlowItem[];
  answerItems: ChatFlowItem[];
};

export type RenderedFlowEntry =
  | { kind: "item"; key: string; item: ChatFlowItem }
  | { kind: "turn"; key: string; summary: TurnProcessSummary };

function inspectGroupForTurn(group: MessageGroup): {
  isToolOnly: boolean;
  isThinkingOnly: boolean;
  hasFinalAnswer: boolean;
  hasThinking: boolean;
  toolCount: number;
  toolCallIds: Set<string>;
  anonymousTools: number;
  hasApprovalOrCanvas: boolean;
  hasFailure: boolean;
  hasStopped: boolean;
  durationMs: number | null;
} {
  let toolCount = 0;
  const toolCallIds = new Set<string>();
  let anonymousTools = 0;
  let hasFinalAnswer = false;
  let hasThinking = false;
  let hasApprovalOrCanvas = false;
  let hasFailure = false;
  let hasStopped = false;
  let durationMs: number | null = null;
  let minToolStart = Infinity;
  let maxToolSettled = 0;

  for (const { message } of group.messages) {
    const m = message as Record<string, unknown>;
    if (typeof m.durationMs === "number" && Number.isFinite(m.durationMs) && m.durationMs > 0) {
      durationMs = Math.max(durationMs ?? 0, m.durationMs);
    }
    const stopReason = typeof m.stopReason === "string" ? m.stopReason : "";
    const runTerminal =
      m.messageParts && typeof m.messageParts === "object"
        ? String((m.messageParts as { runTerminal?: unknown }).runTerminal ?? "")
        : "";
    const terminalState = stopReason || runTerminal;
    if (terminalState === "cancelled" || terminalState === "aborted") hasStopped = true;
    if (
      terminalState === "error" ||
      terminalState === "failed" ||
      terminalState === "timed_out" ||
      terminalState === "max_iterations" ||
      terminalState === "partial"
    ) {
      hasFailure = true;
    }

    const cards = extractToolCards(message);
    if (cards.length > 0) {
      for (const card of cards) {
        const dedupId =
          typeof card.id === "string" ? card.id.replace(/^(?:call|result|tool):/, "") : "";
        if (dedupId) toolCallIds.add(dedupId);
        else anonymousTools += 1;
        if (card.preview?.kind === "canvas") hasApprovalOrCanvas = true;
        // Individual intermediate tool errors do NOT fail the turn if the agent
        // recovered and completed the turn cleanly; turn status reflects turn-level
        // interruption/stopReason only.
        if (
          card.outputText &&
          (card.outputText.includes("APPROVAL_REQUIRED") || card.outputText.includes("APPROVAL_PENDING"))
        ) {
          hasApprovalOrCanvas = true;
        }
        if (typeof card.startedAt === "number" && card.startedAt > 0) {
          minToolStart = Math.min(minToolStart, card.startedAt);
        }
        if (typeof card.settledAt === "number" && card.settledAt > 0) {
          maxToolSettled = Math.max(maxToolSettled, card.settledAt);
        }
      }
    }

    const thinking = extractThinkingCached(message);
    if (thinking?.trim()) hasThinking = true;

    if (!isToolResultMessage(message)) {
      const normalized = normalizeMessage(message);
      const text = joinMessageText(normalized.content).trim();
      const hasMedia = normalized.content.some(
        (c) => c.type === "attachment" || c.type === "canvas",
      );
      if (normalized.content.some((c) => c.type === "canvas")) {
        hasApprovalOrCanvas = true;
      }
      if (text.length > 0 || hasMedia) {
        hasFinalAnswer = true;
      }
    }
  }

  if (durationMs === null && minToolStart < Infinity && maxToolSettled > minToolStart) {
    durationMs = maxToolSettled - minToolStart;
  }

  toolCount = toolCallIds.size + anonymousTools;
  const isToolOnly = (group.role === "tool" || toolCount > 0) && !hasFinalAnswer && !hasThinking;
  const isThinkingOnly = hasThinking && !hasFinalAnswer && toolCount === 0;
  return {
    isToolOnly,
    isThinkingOnly,
    hasFinalAnswer,
    hasThinking,
    toolCount,
    toolCallIds,
    anonymousTools,
    hasApprovalOrCanvas,
    hasFailure,
    hasStopped,
    durationMs,
  };
}

/**
 * Partition flat ChatItems into rendered flow entries so settled assistant turns
 * with process steps (tool calls and/or thinking) automatically collapse under
 * a TurnProcess toggle bar while keeping the final response visible (dsh pattern).
 *
 * Active/streaming turns, failed/approval/canvas turns, and autoExpandToolCalls
 * mode keep process rows visible inline.
 */
export function buildTurnFlowEntries(
  items: ChatFlowItem[],
  opts: { autoExpandToolCalls: boolean; isStreaming: boolean; showReasoning: boolean },
): RenderedFlowEntry[] {
  const entries: RenderedFlowEntry[] = [];
  let i = 0;

  while (i < items.length) {
    const current = items[i];
    // Dividers, user groups, system groups, reading-indicator and live stream items pass through directly.
    if (
      current.kind !== "group" ||
      current.role === "user" ||
      current.role === "User" ||
      current.role === "system"
    ) {
      entries.push({ kind: "item", key: current.key, item: current });
      i++;
      continue;
    }

    // Collect contiguous assistant/tool groups belonging to one response turn.
    const turnItems: MessageGroup[] = [];
    let turnContainsStreaming = false;
    while (i < items.length) {
      const candidate = items[i];
      if (candidate.kind === "stream" || candidate.kind === "reading-indicator") {
        turnContainsStreaming = true;
        break;
      }
      if (
        candidate.kind !== "group" ||
        candidate.role === "user" ||
        candidate.role === "User" ||
        candidate.role === "system"
      ) {
        break;
      }
      if (candidate.isStreaming) turnContainsStreaming = true;
      turnItems.push(candidate);
      i++;
    }

    // Only fold settled turns (not actively streaming and not the live tail while sending).
    const isLastTurn = i === items.length;
    const isSettled = !turnContainsStreaming && !(opts.isStreaming && isLastTurn);
    if (!isSettled || turnItems.length === 0) {
      for (const item of turnItems) entries.push({ kind: "item", key: item.key, item });
      continue;
    }

    const allToolIds = new Set<string>();
    let allAnonymousTools = 0;
    let thinkingCount = 0;
    let hasApprovalOrCanvas = false;
    let hasFailure = false;
    let hasStopped = false;
    let durationMs: number | null = null;
    let lastAnswerIndex = -1;

    const analyses = turnItems.map((item, idx) => {
      const info = inspectGroupForTurn(item);
      for (const id of info.toolCallIds) allToolIds.add(id);
      allAnonymousTools += info.anonymousTools;
      if (info.hasThinking && opts.showReasoning) thinkingCount += 1;
      if (info.hasApprovalOrCanvas) hasApprovalOrCanvas = true;
      if (info.hasFailure) hasFailure = true;
      if (info.hasStopped) hasStopped = true;
      if (info.durationMs !== null) durationMs = Math.max(durationMs ?? 0, info.durationMs);
      if (info.hasFinalAnswer) lastAnswerIndex = idx;
      return info;
    });
    const toolCount = allToolIds.size + allAnonymousTools;

    // Only wrap in a collapsible TurnProcess when there are separate tool/thinking process groups
    // preceding the final answer (single-message embedded thinking uses its own ReasoningRow),
    // or when an interrupted/failed multi-tool turn ended in process steps without a final answer.
    // Preserve any leading confirmed pure-prose assistant groups visible outside the process fold.
    const trailingHasTools =
      lastAnswerIndex !== -1 &&
      analyses.slice(lastAnswerIndex + 1).some((a) => a.toolCount > 0);
    const interruptedWithoutFinalAnswer =
      (hasFailure || hasStopped) && (lastAnswerIndex === -1 || trailingHasTools);

    const searchLimit = interruptedWithoutFinalAnswer ? turnItems.length : lastAnswerIndex;
    const firstProcessIndex = analyses.findIndex(
      (a, idx) => idx < searchLimit && (a.toolCount > 0 || (a.hasThinking && opts.showReasoning)),
    );
    const hasPrecedingProcessGroups =
      firstProcessIndex !== -1 &&
      (interruptedWithoutFinalAnswer
        ? turnItems.length > firstProcessIndex
        : lastAnswerIndex > firstProcessIndex) &&
      (toolCount > 0 || thinkingCount > 0);

    if (!hasPrecedingProcessGroups) {
      for (const item of turnItems) entries.push({ kind: "item", key: item.key, item });
      continue;
    }

    for (let k = 0; k < firstProcessIndex; k++) {
      entries.push({ kind: "item", key: turnItems[k].key, item: turnItems[k] });
    }

    const splitIndex = interruptedWithoutFinalAnswer ? turnItems.length : lastAnswerIndex;
    const processItems: ChatFlowItem[] = turnItems.slice(firstProcessIndex, splitIndex);
    const answerItems = turnItems.slice(splitIndex);

    // Lift any embedded thinking blocks from the final answer group(s) into the
    // collapsible process section so folding a turn hides ALL reasoning & tool rows
    // cleanly without leaving a stray "思考过程" row above the final answer (dsh parity).
    let suppressAnswerReasoning = false;
    let liftedThinkingCount = 0;
    if (opts.showReasoning && !interruptedWithoutFinalAnswer && answerItems.length > 0) {
      for (const ansGroup of answerItems) {
        const embeddedThinkingMessages: MessageGroup["messages"] = [];
        for (const entry of ansGroup.messages) {
          const thinking = extractThinkingCached(entry.message)?.trim();
          if (thinking) {
            embeddedThinkingMessages.push({
              key: `${entry.key}:embedded-thinking`,
              message: {
                role: "assistant",
                content: [{ type: "thinking", thinking }],
              },
            });
          }
        }
        if (embeddedThinkingMessages.length > 0) {
          suppressAnswerReasoning = true;
          liftedThinkingCount += embeddedThinkingMessages.length;
          processItems.push({
            kind: "group",
            key: `${ansGroup.key}:embedded-thinking`,
            role: "assistant",
            messages: embeddedThinkingMessages,
            timestamp: ansGroup.timestamp,
            isStreaming: false,
          });
        }
      }
    }

    const processToolIds = new Set<string>();
    let processAnonymousTools = 0;
    for (const a of analyses.slice(firstProcessIndex, splitIndex)) {
      for (const id of a.toolCallIds) processToolIds.add(id);
      processAnonymousTools += a.anonymousTools;
    }
    const processToolCount = processToolIds.size + processAnonymousTools;
    const processThinkingCount =
      analyses
        .slice(firstProcessIndex, splitIndex)
        .reduce((sum, a) => sum + (a.hasThinking ? 1 : 0), 0) + liftedThinkingCount;

    const status: TurnProcessSummary["status"] = hasApprovalOrCanvas
      ? "approval"
      : hasStopped
        ? "stopped"
        : hasFailure
          ? "failed"
          : "completed";

    // Auto-collapse settled turns with read-only process steps + final answer,
    // unless user opted into autoExpandToolCalls or an ops-critical state needs attention.
    const foldable =
      !opts.autoExpandToolCalls &&
      !hasApprovalOrCanvas &&
      !hasFailure &&
      !hasStopped &&
      (processToolCount > 0 || processThinkingCount > 0);

    const turnKey = `turn:${turnItems[0].key}`;
    entries.push({
      kind: "turn",
      key: turnKey,
      summary: {
        turnKey,
        foldable,
        hasProcess: processItems.length > 0,
        suppressAnswerReasoning,
        toolCount: Math.max(toolCount, processToolCount),
        thinkingCount: Math.max(thinkingCount, processThinkingCount),
        durationMs,
        status,
        processItems,
        answerItems,
      },
    });
  }

  return entries;
}
