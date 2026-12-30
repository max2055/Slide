/** Client-side execution engine for slash commands. */
import type { DirectGatewayClient } from "../direct-gateway.ts";
import { DEFAULT_AGENT_ID, DEFAULT_MAIN_KEY, isSubagentSessionKey, parseAgentSessionKey } from "../session-key.ts";
import { normalizeLowercaseStringOrEmpty, normalizeOptionalLowercaseString } from "../string-coerce.ts";
import type { AgentsListResult, ChatModelOverride, GatewaySessionRow, ModelCatalogEntry, SessionsListResult } from "../types.ts";
import { CATEGORY_LABELS, SLASH_COMMANDS, type SlashCommandCategory } from "./slash-commands.ts";

export type SlashCommandResult = {
  failure?: "retryable" | "unknown";
  content: string;
  action?: "refresh" | "export" | "new-session" | "reset" | "stop" | "clear" | "toggle-focus" | "navigate-usage";
  sessionPatch?: { modelOverride?: ChatModelOverride | null };
  trackRunId?: string;
  pendingCurrentRun?: boolean;
};

export type SlashCommandContext = {
  chatModelCatalog?: ModelCatalogEntry[];
  modelCatalog?: ModelCatalogEntry[];
  sessionsResult?: SessionsListResult | null;
};

const STATIC_COMMAND_RESULTS: Record<string, SlashCommandResult> = {
  new: { content: "正在开启新会话…", action: "new-session" },
  reset: { content: "正在开启新会话…", action: "reset" },
  stop: { content: "正在停止当前生成…", action: "stop" },
  clear: { content: "当前不支持清空历史。", action: "clear" },
  focus: { content: "已切换专注模式。", action: "toggle-focus" },
  "export-session": { content: "正在导出当前会话…", action: "export" },
};

export async function executeSlashCommand(
  client: DirectGatewayClient,
  sessionKey: string,
  commandName: string,
  args: string,
  context: SlashCommandContext = {},
): Promise<SlashCommandResult> {
  if (commandName === "help") return executeHelp();
  if (commandName in STATIC_COMMAND_RESULTS) return STATIC_COMMAND_RESULTS[commandName];
  if (commandName === "compact") return executeCompact(client, sessionKey, args);
  if (commandName === "usage") return executeUsage(client, sessionKey);
  if (commandName === "agents") return executeAgents(client);
  if (commandName === "steer") return executeSteer(client, sessionKey, args, context);
  return { content: `未知命令：\`/${commandName}\`` };
}

function executeHelp(): SlashCommandResult {
  const lines = ["**可用命令**\n"];
  const groups = new Map<SlashCommandCategory, typeof SLASH_COMMANDS>();
  for (const cmd of SLASH_COMMANDS) {
    const cat = cmd.category ?? "session";
    groups.set(cat, [...(groups.get(cat) ?? []), cmd]);
  }
  for (const [cat, commands] of groups) {
    lines.push(`**${CATEGORY_LABELS[cat] ?? cat}**`);
    for (const cmd of commands) {
      lines.push(`\`/${cmd.name}${cmd.args ? ` ${cmd.args}` : ""}\` — ${cmd.description}${cmd.executeLocal ? "" : " *（服务端）*"}`);
    }
  }
  lines.push("\n输入 `/` 可打开命令快捷菜单。");
  return { content: lines.join("\n") };
}

function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(n);
}

function resolveEquivalentSessionKeys(currentSessionKey: string, currentAgentId: string | undefined): Set<string> {
  const keys = new Set<string>([currentSessionKey]);
  if (currentAgentId === DEFAULT_AGENT_ID) {
    const canonical = `agent:${DEFAULT_AGENT_ID}:main`;
    if (currentSessionKey === DEFAULT_MAIN_KEY) keys.add(canonical);
    else if (currentSessionKey === canonical) keys.add(DEFAULT_MAIN_KEY);
  }
  return keys;
}

type CompactResponse = {
  ok: boolean;
  compacted: boolean;
  reason?: "too_short" | "already_compacted";
  kind?: "llm" | "deterministic-fallback";
  generation?: number;
  tokensBefore?: number;
  tokensAfter?: number;
  summaryPreview?: string;
};

async function executeCompact(client: DirectGatewayClient, sessionKey: string, args: string): Promise<SlashCommandResult> {
  if (!sessionKey.trim()) return { content: "当前没有可压缩的活跃会话。", failure: "retryable" };
  try {
    const res = await client.request<CompactResponse>("chat.compact", {
      sessionKey,
      ...(args.trim() ? { instructions: args.trim() } : {}),
    });
    if (!res?.compacted) {
      return { content: "当前会话历史较短，暂无需压缩。", action: "refresh" };
    }
    const modeNote = res.kind === "deterministic-fallback" ? "（确定性兜底摘要）" : "";
    const genNote = typeof res.generation === "number" && res.generation > 0 ? `第 ${res.generation} 次` : "";
    const header = `**已压缩当前会话上下文**${genNote ? ` · ${genNote}` : ""}${modeNote}`;
    const lines = [header];
    if (typeof res.tokensBefore === "number" && typeof res.tokensAfter === "number") {
      lines.push(`当前上下文估算：**${fmtTokens(res.tokensBefore)}** → **${fmtTokens(res.tokensAfter)}** tokens`);
    }
    if (res.summaryPreview?.trim()) {
      lines.push(`\n> ${res.summaryPreview.trim().replace(/\n/g, "\n> ")}`);
    }
    return { content: lines.join("\n"), action: "refresh" };
  } catch (err) {
    const status = (err as { status?: number })?.status;
    const code = (err as { code?: string })?.code;
    if (status === 409 || code === "SESSION_BUSY") {
      return { content: "当前会话正在执行任务，请等待本轮完成后再执行 `/compact`。", failure: "retryable" };
    }
    return { content: `压缩会话上下文失败：${String(err)}`, failure: "retryable" };
  }
}

async function executeUsage(client: DirectGatewayClient, sessionKey: string): Promise<SlashCommandResult> {
  try {
    const sessions = await client.request<SessionsListResult>("sessions.list", {});
    const normKey = normalizeOptionalLowercaseString(sessionKey);
    const agentId = parseAgentSessionKey(normKey ?? "")?.agentId ?? (normKey === DEFAULT_MAIN_KEY ? DEFAULT_AGENT_ID : undefined);
    const aliases = normKey ? resolveEquivalentSessionKeys(normKey, agentId) : new Set<string>();
    const session = sessions?.sessions?.find((s) => { const k = normalizeOptionalLowercaseString(s.key); return Boolean(k && aliases.has(k)); });
    if (!session) return { content: "当前没有活跃会话。" };
    const measured = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
    const positive = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
    const input = measured(session.inputTokens) ? session.inputTokens : null;
    const output = measured(session.outputTokens) ? session.outputTokens : null;
    const cached = measured(session.cachedTokens) ? session.cachedTokens : null;
    const total = measured(session.totalTokens) ? session.totalTokens : input !== null && output !== null ? input + output : null;
    const currentContext = positive(session.lastPromptTokens) ? session.lastPromptTokens : null;
    const contextLimit = positive(session.contextTokens)
      ? session.contextTokens
      : positive(sessions?.defaults?.contextTokens)
        ? sessions.defaults.contextTokens
        : null;
    const fmt = (v: number | null) => v === null ? "不可用" : `**${fmtTokens(v)}** tokens`;
    const lines = ["**会话用量统计**", `Input: ${fmt(input)}`, `Output: ${fmt(output)}`];
    if (cached !== null && cached > 0) {
      const hitPct = input !== null && input > 0 ? ` (${Math.min(100, Math.round((cached / input) * 100))}% 命中)` : "";
      lines.push(`Cached: ${fmt(cached)}${hitPct}`);
    }
    lines.push(`Total: ${fmt(total)}`, `Context: ${fmt(contextLimit)}`);
    if (currentContext !== null) {
      const pct = contextLimit !== null ? ` (${Math.min(100, Math.round((currentContext / contextLimit) * 100))}%)` : "";
      lines.push(`当前上下文占用: **${fmtTokens(currentContext)}**${contextLimit !== null ? ` / **${fmtTokens(contextLimit)}**` : ""} tokens${pct}`);
    }
    if (positive(session.compactionCheckpointCount)) {
      lines.push(`已压缩: 第 **${session.compactionCheckpointCount}** 次`);
    }
    if (session.model) lines.push(`Model: \`${session.model}\``);
    return { content: lines.join("\n") };
  } catch (err) {
    return { content: `Failed to get usage: ${String(err)}`, failure: "retryable" };
  }
}

async function executeAgents(client: DirectGatewayClient): Promise<SlashCommandResult> {
  try {
    const result = await client.request<AgentsListResult>("agents.list", {});
    const agents = result?.agents ?? [];
    if (!agents.length) return { content: "暂未配置可用智能体。" };
    return {
      content: [
        `**智能体列表** (${agents.length})\n`,
        ...agents.map((a) => `- \`${a.id}\` — ${a.identity?.name || a.name || a.id}${a.id === result?.defaultId ? " *（默认）*" : ""}`),
      ].join("\n"),
    };
  } catch (err) {
    return { content: `获取智能体列表失败：${String(err)}`, failure: "retryable" };
  }
}

function resolveSteerSubagent(sessions: GatewaySessionRow[], currentSessionKey: string, target: string): string[] {
  const normalizedTarget = normalizeLowercaseStringOrEmpty(target);
  if (!normalizedTarget) return [];
  const normalizedCurrent = normalizeLowercaseStringOrEmpty(currentSessionKey);
  const currentAgentId = parseAgentSessionKey(normalizedCurrent)?.agentId ?? (normalizedCurrent === DEFAULT_MAIN_KEY ? DEFAULT_AGENT_ID : undefined);
  const sessionIndex = new Map<string, GatewaySessionRow>();
  for (const s of sessions) {
    const k = normalizeOptionalLowercaseString(s?.key);
    if (k) sessionIndex.set(k, s);
  }
  const currentAliases = resolveEquivalentSessionKeys(normalizedCurrent, currentAgentId);
  const keys = new Set<string>();
  for (const session of sessions) {
    const key = session?.key?.trim();
    if (!key || !isSubagentSessionKey(key)) continue;
    const normalizedKey = normalizeLowercaseStringOrEmpty(key);
    if (!currentAgentId || parseAgentSessionKey(normalizedKey)?.agentId !== currentAgentId) continue;
    let inSubtree = isSubagentSessionKey(normalizedCurrent) && normalizedKey.startsWith(`${normalizedCurrent}:subagent:`);
    if (!inSubtree) {
      const seen = new Set<string>();
      let parent = normalizeOptionalLowercaseString(sessionIndex.get(normalizedKey)?.spawnedBy);
      while (parent && !seen.has(parent)) {
        if (currentAliases.has(parent)) { inSubtree = true; break; }
        seen.add(parent);
        parent = normalizeOptionalLowercaseString(sessionIndex.get(parent)?.spawnedBy);
      }
    }
    if (!inSubtree) continue;
    if (
      normalizedKey === normalizedTarget ||
      normalizedKey.endsWith(`:subagent:${normalizedTarget}`) ||
      normalizedKey === `subagent:${normalizedTarget}` ||
      normalizeLowercaseStringOrEmpty(session.label) === normalizedTarget
    ) keys.add(key);
  }
  return [...keys];
}

async function resolveSteerTarget(client: DirectGatewayClient, sessionKey: string, args: string, context: SlashCommandContext) {
  const trimmed = args.trim();
  if (!trimmed) return { error: "empty" as const };
  const spaceIdx = trimmed.indexOf(" ");
  if (spaceIdx > 0) {
    const maybeTarget = trimmed.slice(0, spaceIdx);
    const rest = trimmed.slice(spaceIdx + 1).trim();
    if (rest && normalizeLowercaseStringOrEmpty(maybeTarget) !== "all") {
      const sessions = context.sessionsResult ?? (await client.request<SessionsListResult>("sessions.list", {}));
      const matched = resolveSteerSubagent(sessions?.sessions ?? [], sessionKey, maybeTarget);
      if (matched.length === 1) return { key: matched[0], message: rest, label: maybeTarget };
      if (matched.length > 1) return { error: `Multiple sub-agents match \`${maybeTarget}\`. Be more specific.` };
    }
  }
  return { key: sessionKey, message: trimmed };
}

async function executeSteer(client: DirectGatewayClient, sessionKey: string, args: string, context: SlashCommandContext): Promise<SlashCommandResult> {
  let submitted = false;
  try {
    const resolved = await resolveSteerTarget(client, sessionKey, args, context);
    if ("error" in resolved) {
      return { content: resolved.error === "empty" ? "用法：`/steer [id] <message>`" : resolved.error, failure: "retryable" };
    }
    submitted = true;
    const result = await client.request<{ status: string; runId?: string }>("chat.steer", { sessionKey: resolved.key, message: resolved.message });
    if (result.status === "no_active_run") return { content: "没有可调整的活动运行，请使用聊天输入框发送新消息。", failure: "retryable" };
    if (result.status !== "queued" || !result.runId) {
      return { content: "未能将消息加入运行，请先核对会话状态。", failure: ["invalid", "ambiguous", "queue_full"].includes(result.status) ? "retryable" : "unknown" };
    }
    return { content: resolved.label ? `已为 \`${resolved.label}\` 的活动运行排队。` : "已为活动运行排队。" };
  } catch (err) {
    return { content: `调整运行失败：${String(err)}`, failure: submitted ? "unknown" : "retryable" };
  }
}
