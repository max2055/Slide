import { getProductName, subscribeBranding } from "../../src/branding.js";
import type { DirectGatewayClient } from "../direct-gateway.ts";
import type { IconName } from "../../../icons.js";
import { normalizeLowercaseStringOrEmpty } from "../string-coerce.ts";

interface CommandEntry {
  textAliases?: string[]; name?: string; description?: string; category?: string;
  args?: Array<{ name: string; required?: boolean; dynamic?: boolean; choices?: unknown[] }>;
  [key: string]: unknown;
}
interface CommandsListResult { commands?: CommandEntry[]; }

export type SlashCommandCategory = "session" | "model" | "agents" | "tools";
export type SlashCommandDef = {
  key: string; name: string; aliases?: string[]; description: string; args?: string;
  icon?: IconName; category?: SlashCommandCategory; executeLocal?: boolean;
  argOptions?: string[]; shortcut?: string;
};
type LocalArgChoice = string | { value: string; label: string };
type CommandLike = {
  key: string; name: string; aliases?: string[]; description: string;
  args?: Array<{ name: string; required?: boolean; choices?: LocalArgChoice[] }>;
  category?: string;
};

const REMOTE_SLASH_IDENTIFIER_PATTERN = /^[a-z0-9][a-z0-9_-]*$/u;
const MAX_REMOTE_COMMANDS = 500;
const MAX_REMOTE_ALIAS_COUNT = 20;
const MAX_REMOTE_ARGS = 20;
const MAX_REMOTE_CHOICES = 50;
const MAX_REMOTE_NAME_LENGTH = 200;
const MAX_REMOTE_DESCRIPTION_LENGTH = 2_000;
const MAX_REMOTE_ARG_NAME_LENGTH = 200;

const COMMAND_ICON_OVERRIDES: Partial<Record<string, IconName>> = {
  help: "book", status: "bar-chart", usage: "bar-chart", export: "download", export_session: "download",
  tools: "terminal", skill: "zap", commands: "book", new: "plus", reset: "refresh", clear: "trash",
  compact: "dsh-compact", stop: "stop", focus: "eye", unfocus: "eye", models: "brain", agents: "monitor", steer: "send",
};
const LOCAL_COMMANDS = new Set(["help", "new", "reset", "compact", "stop", "focus", "export-session", "usage", "agents", "steer"]);
const CATEGORY_OVERRIDES: Partial<Record<string, SlashCommandCategory>> = {
  help: "tools", commands: "tools", tools: "tools", skill: "tools", status: "tools", export_session: "tools", usage: "tools",
  agents: "agents", steer: "agents",
  session: "session", reset: "session", new: "session", compact: "session", stop: "session", focus: "session", unfocus: "session",
  models: "model", reasoning: "model", elevated: "model", queue: "model",
};
const UI_ONLY_COMMANDS: SlashCommandDef[] = [{
  key: "clear", name: "clear", description: "清空历史（当前不支持：后端未提供清空接口）",
  icon: "trash", category: "session", executeLocal: true,
}];

const clampText = (value: unknown, max: number) => typeof value === "string" ? (value.length > max ? value.slice(0, max) : value) : "";
const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

function normalizeSlashIdentifier(raw: string): string | null {
  const normalized = normalizeLowercaseStringOrEmpty(raw.trim().replace(/^\//u, "").slice(0, MAX_REMOTE_NAME_LENGTH));
  return normalized && REMOTE_SLASH_IDENTIFIER_PATTERN.test(normalized) ? normalized : null;
}

function toSlashCommand(command: CommandLike, source: "local" | "remote" = "local"): SlashCommandDef | null {
  const name = command.name.trim();
  if (!name) return null;
  const uiKey = command.key.replace(/[:.-]/g, "_");
  const argOptions = command.args?.[0]?.choices?.map((c) => (typeof c === "string" ? c : c.value)).filter(Boolean);
  const category =
    CATEGORY_OVERRIDES[uiKey] ??
    (command.category === "session" ? "session" : command.category === "options" ? "model" : "tools");
  return {
    key: command.key,
    name,
    aliases: (command.aliases ?? []).map((a) => a.trim().replace(/^\//, "")).filter((a) => a && a !== name),
    description: command.key === "steer" ? "向正在运行的任务追加或调整指令" : command.description,
    args: command.key === "steer"
      ? "[id] <消息>"
      : command.args?.length ? command.args.map((a) => (a.required ? `<${a.name}>` : `[${a.name}]`)).join(" ") : undefined,
    icon: COMMAND_ICON_OVERRIDES[uiKey] ?? "terminal",
    category,
    executeLocal: source === "local" && LOCAL_COMMANDS.has(command.key),
    argOptions: argOptions?.length ? argOptions : undefined,
  };
}

function buildLocalSlashCommands(): SlashCommandDef[] {
  const builtins: CommandLike[] = [
    { key: "help", name: "help", aliases: ["/help"], description: `查看 ${getProductName()} 可用斜杠命令`, category: "management" },
    { key: "new", name: "new", aliases: ["/new"], description: "开启新会话", category: "session" },
    { key: "reset", name: "reset", aliases: ["/reset"], description: "开启新会话（等同于 /new）", category: "session" },
    { key: "compact", name: "compact", aliases: ["/compact"], description: "压缩当前会话历史并保存摘要，释放上下文窗口", args: [{ name: "重点说明", required: false }], category: "session" },
    { key: "stop", name: "stop", aliases: ["/stop"], description: "停止当前正在进行的生成", category: "session" },
    { key: "focus", name: "focus", aliases: ["/focus"], description: "切换专注模式", category: "session" },
    { key: "export-session", name: "export-session", aliases: ["/export-session", "/export"], description: "导出当前会话为 Markdown", category: "management" },
    { key: "usage", name: "usage", aliases: ["/usage"], description: "查看当前会话 Token 与上下文使用量", category: "management" },
    { key: "agents", name: "agents", aliases: ["/agents"], description: "查看已配置的智能体列表", category: "management" },
    { key: "steer", name: "steer", aliases: ["/steer"], description: "向正在运行的任务追加或调整指令", category: "management" },
  ];
  return [...builtins.map((c) => toSlashCommand(c, "local")).filter((c): c is SlashCommandDef => c !== null), ...UI_ONLY_COMMANDS];
}

function normalizeCommandEntry(entry: CommandEntry | Record<string, unknown>, reserved: Set<string>): CommandLike | null {
  const aliases = (Array.isArray(entry.textAliases) ? entry.textAliases : [])
    .slice(0, MAX_REMOTE_ALIAS_COUNT)
    .filter((a): a is string => typeof a === "string")
    .map(normalizeSlashIdentifier)
    .filter((a): a is string => Boolean(a && !reserved.has(a)));
  const primaryName = aliases[0] ?? (typeof entry.name === "string" ? normalizeSlashIdentifier(entry.name) : null);
  if (!primaryName || reserved.has(primaryName)) return null;
  const rawArgs = Array.isArray(entry.args) ? entry.args.map(asRecord).filter((a): a is Record<string, unknown> => a !== null) : [];
  const args = rawArgs.slice(0, MAX_REMOTE_ARGS).map((arg) => {
    const choices: LocalArgChoice[] = arg.dynamic === true || !Array.isArray(arg.choices)
      ? []
      : arg.choices
          .map((choice) => {
            if (typeof choice === "string") return clampText(choice, MAX_REMOTE_NAME_LENGTH);
            const rec = asRecord(choice);
            return rec ? { value: clampText(rec.value, MAX_REMOTE_NAME_LENGTH), label: clampText(rec.label, MAX_REMOTE_NAME_LENGTH) } : null;
          })
          .filter((c): c is LocalArgChoice => Boolean(c && (typeof c === "string" ? c : c.value)))
          .slice(0, MAX_REMOTE_CHOICES);
    return { name: clampText(arg.name, MAX_REMOTE_ARG_NAME_LENGTH), ...(arg.required === true ? { required: true } : {}), ...(choices.length ? { choices } : {}) };
  }).filter((arg) => arg.name.length > 0);
  return {
    key: primaryName, name: primaryName, aliases: aliases.map((a) => `/${a}`),
    description: clampText(entry.description, MAX_REMOTE_DESCRIPTION_LENGTH),
    ...(args.length ? { args } : {}),
    category: typeof entry.category === "string" ? entry.category : undefined,
  };
}

function replaceSlashCommands(next: SlashCommandDef[]) {
  SLASH_COMMANDS.splice(0, SLASH_COMMANDS.length, ...next);
}

function buildSlashCommandsFromEntries(entries: CommandEntry[]): SlashCommandDef[] {
  const local = buildLocalSlashCommands();
  const reserved = new Set<string>();
  for (const cmd of local) {
    reserved.add(normalizeLowercaseStringOrEmpty(cmd.name));
    for (const alias of cmd.aliases ?? []) {
      const n = normalizeSlashIdentifier(alias);
      if (n) reserved.add(n);
    }
  }
  const deduped = new Map<string, SlashCommandDef>();
  const mapped = entries
    .slice(0, MAX_REMOTE_COMMANDS)
    .map((entry) => normalizeCommandEntry(entry, reserved))
    .filter((cmd): cmd is CommandLike => cmd !== null)
    .map((cmd) => toSlashCommand(cmd, "remote"))
    .filter((cmd): cmd is SlashCommandDef => cmd !== null);
  for (const cmd of [...local, ...mapped]) {
    const key = normalizeLowercaseStringOrEmpty(cmd.name);
    if (key && !deduped.has(key)) deduped.set(key, cmd);
  }
  return Array.from(deduped.values());
}

export const SLASH_COMMANDS: SlashCommandDef[] = buildLocalSlashCommands();
let _refreshSeq = 0;

subscribeBranding(() => {
  const local = new Map(buildLocalSlashCommands().map((c) => [c.name, c]));
  for (const cmd of SLASH_COMMANDS) {
    const updated = local.get(cmd.name);
    if (updated) cmd.description = updated.description;
  }
});

export async function refreshSlashCommands(params: { client: DirectGatewayClient | null; agentId?: string | null }): Promise<void> {
  const seq = ++_refreshSeq;
  const agentId = params.agentId?.trim();
  if (!params.client) {
    if (seq === _refreshSeq) replaceSlashCommands(buildLocalSlashCommands());
    return;
  }
  try {
    const result = await params.client.request<CommandsListResult>("commands.list", { ...(agentId ? { agentId } : {}), includeArgs: true, scope: "text" });
    if (seq !== _refreshSeq) return;
    const entries = Array.isArray(result?.commands) ? result.commands.map(asRecord).filter((e): e is CommandEntry => e !== null) : [];
    replaceSlashCommands(buildSlashCommandsFromEntries(entries));
  } catch {
    if (seq === _refreshSeq) replaceSlashCommands(buildLocalSlashCommands());
  }
}

export function resetSlashCommandsForTest(): void {
  _refreshSeq = 0;
  replaceSlashCommands(buildLocalSlashCommands());
}

const CATEGORY_ORDER: SlashCommandCategory[] = ["session", "model", "tools", "agents"];
export const CATEGORY_LABELS: Record<SlashCommandCategory, string> = { session: "会话", model: "模型", agents: "智能体", tools: "工具" };

export function getSlashCommandCompletions(filter: string): SlashCommandDef[] {
  const lower = normalizeLowercaseStringOrEmpty(filter);
  const commands = lower
    ? SLASH_COMMANDS.filter(
        (cmd) => cmd.name.startsWith(lower) || cmd.aliases?.some((a) => normalizeLowercaseStringOrEmpty(a).startsWith(lower)) || normalizeLowercaseStringOrEmpty(cmd.description).includes(lower),
      )
    : SLASH_COMMANDS;
  return commands.toSorted((a, b) => {
    const catDiff = CATEGORY_ORDER.indexOf(a.category ?? "session") - CATEGORY_ORDER.indexOf(b.category ?? "session");
    if (catDiff !== 0) return catDiff;
    return lower ? (a.name.startsWith(lower) ? 0 : 1) - (b.name.startsWith(lower) ? 0 : 1) : 0;
  });
}

export type ParsedSlashCommand = { command: SlashCommandDef; args: string };

export function parseSlashCommand(text: string): ParsedSlashCommand | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return null;
  const body = trimmed.slice(1);
  const sep = body.search(/[\s:]/u);
  const name = sep === -1 ? body : body.slice(0, sep);
  if (!name) return null;
  let remainder = sep === -1 ? "" : body.slice(sep).trimStart();
  if (remainder.startsWith(":")) remainder = remainder.slice(1).trimStart();
  const normalizedName = normalizeLowercaseStringOrEmpty(name);
  const command = SLASH_COMMANDS.find((cmd) => cmd.name === normalizedName || cmd.aliases?.some((a) => normalizeLowercaseStringOrEmpty(a) === normalizedName));
  return command ? { command, args: remainder.trim() } : null;
}
