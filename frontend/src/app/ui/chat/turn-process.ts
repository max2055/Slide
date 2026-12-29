import type { IconName } from "../../../icons.js";
import type { ChatItem, MessageGroup } from "../types/chat-types.ts";
import { extractThinkingCached } from "./message-extract.ts";
import { isToolResultMessage, joinMessageText, normalizeMessage } from "./message-normalizer.ts";
import { extractToolCards } from "./tool-cards.ts";

export function firstReasoningLine(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  const newline = trimmed.indexOf("\n");
  return (newline === -1 ? trimmed : trimmed.slice(0, newline)).replaceAll("**", "").trim();
}

export function latestCompletedReasoningLine(text: string): string {
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const cleaned = lines[i].replaceAll("**", "").trim();
    if (cleaned !== "") return cleaned;
  }
  return "";
}

const REASONING_VERB_RULES: Array<[RegExp, string]> = [
  [/(?:结论|总结|汇总|给出建议|优化建议|最终|综上|回复用户|答复|整理报告|\bsummary\b|\bconclude\b|\brecommend\b|\bfinal answer\b)/i, "正在整理结论"],
  [/(?:验证|核对|确认|比对|检查结果|复核|\bverify\b|\bconfirm\b|\bvalidate\b|\bdouble[- ]check\b)/i, "正在核对结果"],
  [/(?:排查|定位|诊断|慢查询|锁等待|告警|日志|延迟|指标|索引|故障|异常|报错|死锁|\berror\b|\block\b|\bslow\b|\balert\b|\bdiagnos|\binvestigat|\bmetric\b|\bsql\b|\bselect\b|\bexplain\b)/i, "正在排查分析"],
  [/(?:调用|查询|拉取|获取|工具|步骤|计划|下一步|先查|先看|检查|\bquery\b|\bfetch\b|\btool\b|\bplan\b|\bstep\b|\binspect\b)/i, "正在规划步骤"],
];

export function inferReasoningVerb(text: string): string {
  const probe = (latestCompletedReasoningLine(text) || text.slice(-240)).trim();
  if (!probe) return "正在分析请求";
  return REASONING_VERB_RULES.find(([re]) => re.test(probe))?.[1] ?? "正在分析请求";
}

const TOOL_ICON_RULES: Array<[RegExp, IconName]> = [
  [/(?:exec|bash|shell|execute_code|command|ssh|process|terminal)/, "dsh-command"],
  [/(?:alert|diagnos|incident|anomaly|recovery)/, "dsh-alert"],
  [/(?:metric|observation|health|check_status|awr|ash|performance|stat)/, "dsh-metrics"],
  [/(?:evidence|context|memory|manifest|relation|knowledge)/, "dsh-context"],
  [/(?:read_source|symbol_definition|code_review|ast)/, "dsh-code"],
  [/(?:search|grep|find|discover|list_resources|list_server)/, "dsh-search"],
  [/(?:network|test_connection|endpoint|web_|http|fetch_url)/, "dsh-network"],
  [/(?:add_|update_|record_|create_|write|edit|patch|delete_|complete_)/, "dsh-edit"],
  [/(?:database|db_|mysql|postgres|pg_|oracle|dameng|sql|schema|tablespace|instance)/, "dsh-database"],
  [/(?:read|browse|get_|list_)/, "dsh-browse"],
];

export function resolveChatToolIcon(name?: string, isApproval = false): IconName {
  if (isApproval) return "dsh-shield";
  const key = (name ?? "").trim().toLowerCase();
  return (key && TOOL_ICON_RULES.find(([re]) => re.test(key))?.[1]) || "dsh-command";
}

export function formatTurnDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const totalSeconds = Math.max(1, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds > 0 ? `${minutes}m ${String(seconds).padStart(2, "0")}s` : `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

export type ChatFlowItem = ChatItem | MessageGroup;
export type TurnProcessSummary = {
  turnKey: string; foldable: boolean; hasProcess: boolean; suppressAnswerReasoning?: boolean;
  toolCount: number; thinkingCount: number; durationMs: number | null;
  status: "completed" | "failed" | "stopped" | "approval";
  processItems: ChatFlowItem[]; answerItems: ChatFlowItem[];
};
export type RenderedFlowEntry =
  | { kind: "item"; key: string; item: ChatFlowItem }
  | { kind: "turn"; key: string; summary: TurnProcessSummary };

const FAILURE_STATES = new Set(["error", "failed", "timed_out", "max_iterations", "partial"]);

function inspectGroupForTurn(group: MessageGroup, showToolCalls: boolean) {
  const toolCallIds = new Set<string>();
  let anonymousTools = 0, hasFinalAnswer = false, hasThinking = false, hasApprovalOrCanvas = false, hasFailure = false, hasStopped = false;
  let durationMs: number | null = null, minToolStart = Infinity, maxToolSettled = 0;

  for (const { message } of group.messages) {
    const m = message as Record<string, unknown>;
    if (typeof m.durationMs === "number" && Number.isFinite(m.durationMs) && m.durationMs > 0) {
      durationMs = Math.max(durationMs ?? 0, m.durationMs);
    }
    const runTerminal = m.messageParts && typeof m.messageParts === "object"
      ? String((m.messageParts as { runTerminal?: unknown }).runTerminal ?? "")
      : "";
    const terminalState = (typeof m.stopReason === "string" && m.stopReason) || runTerminal;
    if (terminalState === "cancelled" || terminalState === "aborted") hasStopped = true;
    if (FAILURE_STATES.has(terminalState)) hasFailure = true;

    for (const card of extractToolCards(message)) {
      const isApprovalCard = Boolean(
        card.preview?.kind === "canvas" ||
        (card.outputText && (card.outputText.includes("APPROVAL_REQUIRED") || card.outputText.includes("APPROVAL_PENDING"))),
      );
      if (isApprovalCard) hasApprovalOrCanvas = true;
      if (!showToolCalls && !isApprovalCard) continue;
      const dedupId = typeof card.id === "string" ? card.id.replace(/^(?:call|result|tool):/, "") : "";
      if (dedupId) toolCallIds.add(dedupId); else anonymousTools += 1;
      if (typeof card.startedAt === "number" && card.startedAt > 0) minToolStart = Math.min(minToolStart, card.startedAt);
      if (typeof card.settledAt === "number" && card.settledAt > 0) maxToolSettled = Math.max(maxToolSettled, card.settledAt);
    }

    if (extractThinkingCached(message)?.trim()) hasThinking = true;
    if (!isToolResultMessage(message)) {
      const normalized = normalizeMessage(message);
      const hasMedia = normalized.content.some((c) => c.type === "attachment" || c.type === "canvas");
      if (normalized.content.some((c) => c.type === "canvas")) hasApprovalOrCanvas = true;
      if (joinMessageText(normalized.content).trim().length > 0 || hasMedia) hasFinalAnswer = true;
    }
  }

  if (durationMs === null && minToolStart < Infinity && maxToolSettled > minToolStart) durationMs = maxToolSettled - minToolStart;
  const toolCount = toolCallIds.size + anonymousTools;
  return { hasFinalAnswer, hasThinking, toolCount, toolCallIds, anonymousTools, hasApprovalOrCanvas, hasFailure, hasStopped, durationMs };
}

const isNonTurnItem = (item: ChatFlowItem): boolean =>
  item.kind !== "group" || item.role === "user" || item.role === "User" || item.role === "system";

export function buildTurnFlowEntries(
  items: ChatFlowItem[],
  opts: { autoExpandToolCalls: boolean; isStreaming: boolean; showReasoning: boolean; showToolCalls?: boolean },
): RenderedFlowEntry[] {
  const showToolCalls = opts.showToolCalls ?? true;
  const entries: RenderedFlowEntry[] = [];
  for (let i = 0; i < items.length;) {
    const current = items[i];
    if (isNonTurnItem(current)) { entries.push({ kind: "item", key: current.key, item: current }); i++; continue; }

    const turnItems: MessageGroup[] = [];
    let turnContainsStreaming = false;
    while (i < items.length) {
      const candidate = items[i];
      if (candidate.kind === "reading-indicator") { turnContainsStreaming = true; break; }
      if (isNonTurnItem(candidate)) break;
      const group = candidate as MessageGroup;
      if (group.isStreaming) turnContainsStreaming = true;
      turnItems.push(group);
      i++;
    }

    if (turnContainsStreaming || (opts.isStreaming && i === items.length) || turnItems.length === 0) {
      for (const item of turnItems) entries.push({ kind: "item", key: item.key, item });
      continue;
    }

    const allToolIds = new Set<string>();
    let allAnonymousTools = 0, thinkingCount = 0, hasApprovalOrCanvas = false, hasFailure = false, hasStopped = false;
    let durationMs: number | null = null, lastAnswerIndex = -1;

    const analyses = turnItems.map((item, idx) => {
      const info = inspectGroupForTurn(item, showToolCalls);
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
    const trailingHasTools = lastAnswerIndex !== -1 && analyses.slice(lastAnswerIndex + 1).some((a) => a.toolCount > 0);
    const interruptedWithoutFinalAnswer = (hasFailure || hasStopped) && (lastAnswerIndex === -1 || trailingHasTools);
    const searchLimit = interruptedWithoutFinalAnswer ? turnItems.length : lastAnswerIndex;
    const firstProcessIndex = analyses.findIndex((a, idx) => idx < searchLimit && (a.toolCount > 0 || (a.hasThinking && opts.showReasoning)));

    if (firstProcessIndex === -1 || !(interruptedWithoutFinalAnswer ? turnItems.length > firstProcessIndex : lastAnswerIndex > firstProcessIndex) || !(toolCount > 0 || thinkingCount > 0)) {
      for (const item of turnItems) entries.push({ kind: "item", key: item.key, item });
      continue;
    }

    for (let k = 0; k < firstProcessIndex; k++) entries.push({ kind: "item", key: turnItems[k].key, item: turnItems[k] });
    const splitIndex = interruptedWithoutFinalAnswer ? turnItems.length : lastAnswerIndex;
    const processItems: ChatFlowItem[] = turnItems
      .slice(firstProcessIndex, splitIndex)
      .filter((_, offset) => {
        if (showToolCalls) return true;
        const info = analyses[firstProcessIndex + offset];
        return info.toolCount > 0 || (info.hasThinking && opts.showReasoning) || info.hasApprovalOrCanvas || info.hasFinalAnswer;
      });
    const answerItems = turnItems.slice(splitIndex);

    let suppressAnswerReasoning = false, liftedThinkingCount = 0;
    if (opts.showReasoning && !interruptedWithoutFinalAnswer && answerItems.length > 0) {
      for (const ansGroup of answerItems) {
        const embeddedThinkingMessages = ansGroup.messages
          .map((entry): MessageGroup["messages"][number] | null => {
            const thinking = extractThinkingCached(entry.message)?.trim();
            return thinking ? { key: `${entry.key}:embedded-thinking`, message: { role: "assistant", content: [{ type: "thinking", thinking }] } } : null;
          })
          .filter((entry): entry is MessageGroup["messages"][number] => Boolean(entry));
        if (embeddedThinkingMessages.length > 0) {
          suppressAnswerReasoning = true;
          liftedThinkingCount += embeddedThinkingMessages.length;
          processItems.push({ kind: "group", key: `${ansGroup.key}:embedded-thinking`, role: "assistant", messages: embeddedThinkingMessages, timestamp: ansGroup.timestamp, isStreaming: false });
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
    const processThinkingCount = analyses.slice(firstProcessIndex, splitIndex).reduce((sum, a) => sum + (a.hasThinking ? 1 : 0), 0) + liftedThinkingCount;
    const status: TurnProcessSummary["status"] = hasApprovalOrCanvas ? "approval" : hasStopped ? "stopped" : hasFailure ? "failed" : "completed";
    const turnKey = `turn:${turnItems[0].key}`;

    entries.push({
      kind: "turn",
      key: turnKey,
      summary: {
        turnKey,
        foldable: !opts.autoExpandToolCalls && !hasApprovalOrCanvas && !hasFailure && !hasStopped && (processToolCount > 0 || processThinkingCount > 0),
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
