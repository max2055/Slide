import type { RunPhase } from "../../../../../packages/agent-core/src/message-projection.ts";
import {
  collectSettledApprovalsFromCards,
  containsSensitiveValue,
  isApprovalExpired,
  parseToolApprovalResult,
  type ParsedToolApproval,
} from "../chat/tool-approval.ts";
import { extractToolCards } from "../chat/tool-cards.ts";
import type { Tab } from "../navigation.ts";
import type { ToolCard } from "../types/chat-types.ts";
import type { FloatingAssistantVisualState } from "./skins.ts";

export interface FloatingPageContext {
  tab: Tab;
  focusable: boolean;
  label: string;
  summary: string;
  resourceType?: "instance" | "server" | "network_device" | "alert" | "monitor";
  resourceId?: number;
  timeFrom?: string;
  timeTo?: string;
  selectionText?: string;
  selectionRedacted?: boolean;
  quickPrompts: readonly string[];
}

export interface ResolvePageContextInput {
  tab: Tab;
  pathname?: string;
  search?: string;
  serverId?: number;
  networkDeviceId?: number;
  selectionText?: string;
}

export interface ResolveVisualStateInput {
  connected: boolean;
  hasUnknownChatReceipt: boolean;
  hasPendingInlineApproval: boolean;
  chatRuntimePhase: RunPhase | string | null | undefined;
  hasActionableWorkbenchAttention: boolean;
  isAnySessionRunning: boolean;
  pageContextFocusable: boolean;
}

export interface PendingInlineApprovalInfo {
  approvalId: string;
  toolName: string;
  parsed: ParsedToolApproval;
  args: unknown;
  card: ToolCard;
}

const MAX_SELECTION_CHARS = 400;

const STANDBY_TABS = new Set<Tab>([
  "settings",
  "users",
  "rbac",
  "docs",
  "feedback",
  "audit-center",
  "health-center",
  "reports",
  "operations-knowledge",
  "cron-jobs",
  "chat",
  "investigations",
  "attention",
  "llm-config",
  "agent-sessions",
  "agent-skills",
  "agent-tools",
  "indexes",
]);

function parsePositiveInt(raw: string | null | undefined): number | undefined {
  if (!raw || !/^\d+$/.test(raw.trim())) return undefined;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

function cleanTimeParam(raw: string | null): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return trimmed && trimmed.length <= 64 ? trimmed : undefined;
}

export function sanitizeSelectionSnippet(raw: string | undefined): { text?: string; redacted: boolean } {
  if (typeof raw !== "string") return { redacted: false };
  const compact = raw.replace(/\s+/g, " ").trim();
  if (!compact) return { redacted: false };
  const truncated = compact.length > MAX_SELECTION_CHARS ? `${compact.slice(0, MAX_SELECTION_CHARS)}…` : compact;
  if (containsSensitiveValue(truncated)) {
    return { text: "[已脱敏片段]", redacted: true };
  }
  return { text: truncated, redacted: false };
}

function buildTimeSuffix(timeFrom?: string, timeTo?: string): string {
  if (timeFrom && timeTo) return `，时间窗 ${timeFrom} ~ ${timeTo}`;
  if (timeFrom) return `，起始时间 ${timeFrom}`;
  if (timeTo) return `，截止时间 ${timeTo}`;
  return "";
}

export function resolvePageContext(input: ResolvePageContextInput): FloatingPageContext {
  const params = new URLSearchParams(input.search ?? "");
  const timeFrom = cleanTimeParam(params.get("metricFrom") ?? params.get("from"));
  const timeTo = cleanTimeParam(params.get("metricTo") ?? params.get("to"));
  const timeSuffix = buildTimeSuffix(timeFrom, timeTo);
  const selection = sanitizeSelectionSnippet(input.selectionText);
  const selectionFields = selection.text
    ? { selectionText: selection.text, selectionRedacted: selection.redacted }
    : {};

  if (STANDBY_TABS.has(input.tab)) {
    return {
      tab: input.tab,
      focusable: false,
      label: "",
      summary: "",
      ...selectionFields,
      quickPrompts: [],
    };
  }

  switch (input.tab) {
    case "instance-detail": {
      const id = parsePositiveInt(params.get("id"));
      const label = id ? `数据库实例 #${id}` : "数据库实例详情";
      return {
        tab: input.tab,
        focusable: true,
        label,
        summary: `${label}${timeSuffix}`,
        resourceType: "instance",
        resourceId: id,
        timeFrom,
        timeTo,
        ...selectionFields,
        quickPrompts: [
          "只读检查当前数据库实例的活跃连接、锁等待与近期异常",
          "汇总该实例最近的告警线索并给出下一步排查建议",
        ],
      };
    }
    case "server-detail": {
      const id = input.serverId ?? parsePositiveInt(params.get("serverId") ?? params.get("id"));
      const label = id ? `服务器 #${id}` : "服务器详情";
      return {
        tab: input.tab,
        focusable: true,
        label,
        summary: `${label}${timeSuffix}`,
        resourceType: "server",
        resourceId: id,
        timeFrom,
        timeTo,
        ...selectionFields,
        quickPrompts: [
          "只读核对当前服务器的负载、内存、磁盘及关联告警",
          "查看该主机托管的数据库实例与近期健康变化",
        ],
      };
    }
    case "network-device-detail": {
      const id =
        input.networkDeviceId ??
        parsePositiveInt(params.get("networkDeviceId") ?? params.get("id"));
      const label = id ? `网络设备 #${id}` : "网络设备详情";
      return {
        tab: input.tab,
        focusable: true,
        label,
        summary: `${label}${timeSuffix}`,
        resourceType: "network_device",
        resourceId: id,
        timeFrom,
        timeTo,
        ...selectionFields,
        quickPrompts: [
          "只读检查当前网络设备的连通性、接口状态与相关告警",
          "排查该设备近期是否存在丢包、波动或配置异常线索",
        ],
      };
    }
    case "more-monitor-detail": {
      const id = parsePositiveInt(params.get("monitorId") ?? params.get("id"));
      const label = id ? `监控项 #${id}` : "监控详情";
      return {
        tab: input.tab,
        focusable: true,
        label,
        summary: `${label}${timeSuffix}`,
        resourceType: "monitor",
        resourceId: id,
        timeFrom,
        timeTo,
        ...selectionFields,
        quickPrompts: [
          "解读当前监控对象的实时指标状态与异常点",
          "核对关联告警并说明还缺少哪些排查证据",
        ],
      };
    }
    case "sql-console": {
      const id = parsePositiveInt(params.get("id") ?? params.get("instanceId"));
      const label = id ? `SQL 工作台 · 实例 #${id}` : "SQL 工作台";
      return {
        tab: input.tab,
        focusable: true,
        label,
        summary: `${label}${timeSuffix}`,
        resourceType: id ? "instance" : undefined,
        resourceId: id,
        timeFrom,
        timeTo,
        ...selectionFields,
        quickPrompts: [
          "评估当前 SQL 的执行风险、潜在全表扫描与锁影响",
          "协助分析当前 SQL 的索引优化或改写建议",
        ],
      };
    }
    case "events":
    case "alerts": {
      const id = parsePositiveInt(params.get("alertId"));
      const label = id ? `告警事件 #${id}` : "事件中心";
      return {
        tab: input.tab,
        focusable: true,
        label,
        summary: `${label}${timeSuffix}`,
        resourceType: id ? "alert" : undefined,
        resourceId: id,
        timeFrom,
        timeTo,
        ...selectionFields,
        quickPrompts: [
          "梳理当前活跃告警的影响面与优先级排查顺序",
          "定位关联资源并总结已确认事实与证据缺口",
        ],
      };
    }
    case "dashboard":
      return {
        tab: input.tab,
        focusable: true,
        label: "资源概览",
        summary: `资源概览${timeSuffix}`,
        ...selectionFields,
        quickPrompts: [
          "汇总当前全平台最需要优先关注的活跃告警与异常资源",
          "列出当前存在采集缺口或状态未知的资产",
        ],
      };
    case "instances-db":
      return {
        tab: input.tab,
        focusable: true,
        label: "数据库实例列表",
        summary: `数据库实例列表${timeSuffix}`,
        ...selectionFields,
        quickPrompts: [
          "筛选当前存在告警或连接风险的数据库实例",
          "总结各数据库引擎的整体运行状态",
        ],
      };
    case "servers":
      return {
        tab: input.tab,
        focusable: true,
        label: "服务器列表",
        summary: `服务器列表${timeSuffix}`,
        ...selectionFields,
        quickPrompts: [
          "找出当前存在资源瓶颈或告警的服务器",
          "检查是否有采集异常或离线状态的服务器",
        ],
      };
    case "network-devices":
      return {
        tab: input.tab,
        focusable: true,
        label: "网络设备列表",
        summary: `网络设备列表${timeSuffix}`,
        ...selectionFields,
        quickPrompts: [
          "汇总当前状态异常或存在告警的网络设备",
          "核对近期网络设备连通性与监控覆盖情况",
        ],
      };
    case "more-monitors":
      return {
        tab: input.tab,
        focusable: true,
        label: "更多监控",
        summary: `更多监控列表${timeSuffix}`,
        ...selectionFields,
        quickPrompts: [
          "总结更多监控中当前的异常项与告警分布",
          "按严重程度排列需要核查的监控对象",
        ],
      };
    case "approval":
      return {
        tab: input.tab,
        focusable: true,
        label: "审批中心",
        summary: `审批中心${timeSuffix}`,
        ...selectionFields,
        quickPrompts: [
          "解释高风险变更审批前需要重点核对的回退与影响项",
          "梳理当前会话相关的待审批操作风险摘要",
        ],
      };
    default:
      return {
        tab: input.tab,
        focusable: false,
        label: "",
        summary: "",
        ...selectionFields,
        quickPrompts: [],
      };
  }
}

/**
 * S2 5-state priority matrix:
 * unknown (disconnected / unconfirmed receipt) > attention (approval / actionable workbench item)
 * > running (any active run) > focused (asset/SQL/alert page) > standby.
 */
export function resolveFloatingVisualState(
  input: ResolveVisualStateInput,
): FloatingAssistantVisualState {
  if (!input.connected || input.hasUnknownChatReceipt) return "unknown";
  if (
    input.hasPendingInlineApproval ||
    input.chatRuntimePhase === "approval" ||
    input.hasActionableWorkbenchAttention
  ) {
    return "attention";
  }
  if (input.isAnySessionRunning) return "running";
  if (input.pageContextFocusable) return "focused";
  return "standby";
}

export function composeContextualMessage(
  userText: string,
  pageContext: FloatingPageContext,
  attachContext: boolean,
  includeSelection: boolean,
): string {
  const body = userText.trim();
  if (!body) return "";
  const lines: string[] = [];
  if (attachContext && pageContext.focusable && pageContext.summary) {
    const safeSummary = containsSensitiveValue(pageContext.summary)
      ? "[已脱敏上下文]"
      : pageContext.summary;
    lines.push(`[当前页面上下文：${safeSummary}]`);
  }
  if (includeSelection && pageContext.selectionText && !pageContext.selectionRedacted) {
    const safeSelection = containsSensitiveValue(pageContext.selectionText)
      ? "[已脱敏片段]"
      : pageContext.selectionText;
    if (safeSelection !== "[已脱敏片段]") {
      lines.push(`[页面选中片段：${safeSelection}]`);
    }
  }
  if (!lines.length) return body;
  return `${lines.join("\n")}\n\n${body}`;
}

export function findPendingInlineApproval(
  messages: readonly unknown[],
  now = Date.now(),
): PendingInlineApprovalInfo | null {
  if (!Array.isArray(messages) || !messages.length) return null;
  const allCards: ToolCard[] = [];
  const toolArgsByCallId = new Map<string, unknown>();

  for (const msg of messages) {
    for (const card of extractToolCards(msg)) {
      allCards.push(card);
      if (card.toolCallId && card.args !== undefined && !toolArgsByCallId.has(card.toolCallId)) {
        toolArgsByCallId.set(card.toolCallId, card.args);
      }
    }
  }

  const settled = collectSettledApprovalsFromCards(allCards, toolArgsByCallId);
  for (let i = allCards.length - 1; i >= 0; i--) {
    const card = allCards[i];
    const parsed = parseToolApprovalResult(card.outputText ?? card.text);
    if (!parsed) continue;
    if (settled.has(parsed.approvalId)) continue;
    if (isApprovalExpired(parsed.expiresAt, now)) continue;
    const args = card.args ?? (card.toolCallId ? toolArgsByCallId.get(card.toolCallId) : undefined);
    return {
      approvalId: parsed.approvalId,
      toolName: card.name || "tool",
      parsed,
      args,
      card,
    };
  }
  return null;
}
