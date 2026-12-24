/** Client-side execution engine for slash commands. */
import type { DirectGatewayClient } from "../direct-gateway.ts";
import { DEFAULT_AGENT_ID, DEFAULT_MAIN_KEY, isSubagentSessionKey, parseAgentSessionKey } from "../session-key.ts";
import { normalizeLowercaseStringOrEmpty, normalizeOptionalLowercaseString } from "../string-coerce.ts";
import type { AgentsListResult, ChatModelOverride, GatewaySessionRow, ModelCatalogEntry, SessionsListResult } from "../types.ts";
import { SLASH_COMMANDS } from "./slash-commands.ts";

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
  new: { content: "Starting new session...", action: "new-session" },
  reset: { content: "Resetting session...", action: "reset" },
  clear: { content: "Chat history cleared.", action: "clear" },
  focus: { content: "Toggled focus mode.", action: "toggle-focus" },
  "export-session": { content: "Exporting session...", action: "export" },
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
  if (commandName === "usage") return executeUsage(client, sessionKey);
  if (commandName === "agents") return executeAgents(client);
  if (commandName === "steer") return executeSteer(client, sessionKey, args, context);
  return { content: `Unknown command: \`/${commandName}\`` };
}

function executeHelp(): SlashCommandResult {
  const lines = ["**Available Commands**\n"];
  const groups = new Map<string, typeof SLASH_COMMANDS>();
  for (const cmd of SLASH_COMMANDS) {
    const cat = cmd.category ?? "session";
    groups.set(cat, [...(groups.get(cat) ?? []), cmd]);
  }
  for (const [cat, commands] of groups) {
    lines.push(`**${cat.charAt(0).toUpperCase() + cat.slice(1)}**`);
    for (const cmd of commands) {
      lines.push(`\`/${cmd.name}${cmd.args ? ` ${cmd.args}` : ""}\` — ${cmd.description}${cmd.executeLocal ? "" : " *(agent)*"}`);
    }
  }
  lines.push("\nType `/` to open the command menu.");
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

async function executeUsage(client: DirectGatewayClient, sessionKey: string): Promise<SlashCommandResult> {
  try {
    const sessions = await client.request<SessionsListResult>("sessions.list", {});
    const normKey = normalizeOptionalLowercaseString(sessionKey);
    const agentId = parseAgentSessionKey(normKey ?? "")?.agentId ?? (normKey === DEFAULT_MAIN_KEY ? DEFAULT_AGENT_ID : undefined);
    const aliases = normKey ? resolveEquivalentSessionKeys(normKey, agentId) : new Set<string>();
    const session = sessions?.sessions?.find((s) => { const k = normalizeOptionalLowercaseString(s.key); return Boolean(k && aliases.has(k)); });
    if (!session) return { content: "No active session." };
    const measured = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
    const input = measured(session.inputTokens) ? session.inputTokens : null;
    const output = measured(session.outputTokens) ? session.outputTokens : null;
    const total = measured(session.totalTokens) ? session.totalTokens : input !== null && output !== null ? input + output : null;
    const fmt = (v: number | null) => v === null ? "不可用" : `**${fmtTokens(v)}** tokens`;
    const lines = ["**Session Usage**", `Input: ${fmt(input)}`, `Output: ${fmt(output)}`, `Total: ${fmt(total)}`, "Context: 不可用"];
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
    if (!agents.length) return { content: "No agents configured." };
    return {
      content: [
        `**Agents** (${agents.length})\n`,
        ...agents.map((a) => `- \`${a.id}\` — ${a.identity?.name || a.name || a.id}${a.id === result?.defaultId ? " *(default)*" : ""}`),
      ].join("\n"),
    };
  } catch (err) {
    return { content: `Failed to list agents: ${String(err)}`, failure: "retryable" };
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
