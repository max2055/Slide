import { parseAgentSessionKey } from "./session-key.ts";
import { normalizeLowercaseStringOrEmpty, normalizeOptionalString } from "./string-coerce.ts";
import type { GatewaySessionRow } from "./types.ts";

export type SessionPresentationRow = Readonly<Pick<GatewaySessionRow, "key" | "kind" | "label" | "displayName">>;
export type SessionPresentationList = { readonly sessions: readonly SessionPresentationRow[] };
export type SessionPresentationState = {
  readonly sessionsHideCron?: boolean;
  readonly agentsList?: { readonly agents: readonly { readonly id: string; readonly name?: string; readonly identity?: { readonly name?: string } }[] } | null;
};
export type SessionKeyInfo = { prefix: string; fallbackName: string };

const CHANNEL_LABELS: Record<string, string> = {
  bluebubbles: "iMessage", telegram: "Telegram", discord: "Discord", signal: "Signal",
  slack: "Slack", whatsapp: "WhatsApp", matrix: "Matrix", email: "Email", sms: "SMS",
};
const KNOWN_CHANNEL_KEYS = Object.keys(CHANNEL_LABELS);
const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export function parseSessionKey(key: string): SessionKeyInfo {
  const normalized = normalizeLowercaseStringOrEmpty(key);
  if (key === "main" || key === "agent:main:main") return { prefix: "", fallbackName: "Main Session" };
  if (key.includes(":subagent:")) return { prefix: "Subagent:", fallbackName: "Subagent:" };
  if (normalized.startsWith("cron:") || key.includes(":cron:")) return { prefix: "Cron:", fallbackName: "Cron Job:" };
  const direct = key.match(/^agent:[^:]+:([^:]+):direct:(.+)$/);
  if (direct) return { prefix: "", fallbackName: `${CHANNEL_LABELS[direct[1]] ?? capitalize(direct[1])} · ${direct[2]}` };
  const group = key.match(/^agent:[^:]+:([^:]+):group:(.+)$/);
  if (group) return { prefix: "", fallbackName: `${CHANNEL_LABELS[group[1]] ?? capitalize(group[1])} Group` };
  for (const ch of KNOWN_CHANNEL_KEYS) {
    if (key === ch || key.startsWith(`${ch}:`)) return { prefix: "", fallbackName: `${CHANNEL_LABELS[ch]} Session` };
  }
  return { prefix: "", fallbackName: key };
}

export function resolveSessionDisplayName(key: string, row?: SessionPresentationRow): string {
  const label = normalizeOptionalString(row?.label) ?? "";
  const displayName = normalizeOptionalString(row?.displayName) ?? "";
  const { prefix, fallbackName } = parseSessionKey(key);
  const applyTypedPrefix = (name: string) => {
    if (!prefix) return name;
    const re = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*`, "i");
    return re.test(name) ? name : `${prefix} ${name}`;
  };
  if (label && label !== key) return applyTypedPrefix(label);
  if (displayName && displayName !== key) return applyTypedPrefix(displayName);
  return fallbackName;
}

export function isCronSessionKey(key: string): boolean {
  const normalized = normalizeLowercaseStringOrEmpty(key);
  if (!normalized) return false;
  if (normalized.startsWith("cron:")) return true;
  if (!normalized.startsWith("agent:")) return false;
  const parts = normalized.split(":").filter(Boolean);
  return parts.length >= 3 && parts.slice(2).join(":").startsWith("cron:");
}

type SessionOptionEntry = { key: string; label: string; scopeLabel: string; title: string };
type SessionOptionGroup = { id: string; label: string; options: SessionOptionEntry[] };

function resolveAgentGroupLabel(state: SessionPresentationState, agentIdRaw: string): string {
  const normalized = normalizeLowercaseStringOrEmpty(agentIdRaw);
  const agent = (state.agentsList?.agents ?? []).find((e) => normalizeLowercaseStringOrEmpty(e.id) === normalized);
  const name = normalizeOptionalString(agent?.identity?.name) ?? normalizeOptionalString(agent?.name) ?? "";
  return name && name !== agentIdRaw ? `${name} (${agentIdRaw})` : agentIdRaw;
}

function resolveSessionScopedOptionLabel(key: string, row?: SessionPresentationRow, rest?: string) {
  const base = normalizeOptionalString(rest) ?? key;
  if (!row) return base;
  const label = normalizeOptionalString(row.label) ?? "";
  const displayName = normalizeOptionalString(row.displayName) ?? "";
  return (label && label !== key) || (displayName && displayName !== key) ? resolveSessionDisplayName(key, row) : base;
}

export function resolveSessionOptionGroups(
  state: SessionPresentationState,
  sessionKey: string,
  sessions: SessionPresentationList | null,
): SessionOptionGroup[] {
  const rows = sessions?.sessions ?? [];
  const hideCron = state.sessionsHideCron ?? true;
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const seenKeys = new Set<string>();
  const groups = new Map<string, SessionOptionGroup>();
  const ensureGroup = (id: string, label: string) => {
    let group = groups.get(id);
    if (!group) { group = { id, label, options: [] }; groups.set(id, group); }
    return group;
  };
  const addOption = (key: string) => {
    if (!key || seenKeys.has(key)) return;
    seenKeys.add(key);
    const parsed = parseAgentSessionKey(key);
    const group = parsed
      ? ensureGroup(`agent:${normalizeLowercaseStringOrEmpty(parsed.agentId)}`, resolveAgentGroupLabel(state, parsed.agentId))
      : ensureGroup("other", "Other Sessions");
    group.options.push({ key, label: resolveSessionScopedOptionLabel(key, byKey.get(key), parsed?.rest), scopeLabel: normalizeOptionalString(parsed?.rest) ?? key, title: key });
  };

  for (const row of rows) {
    if (row.key !== sessionKey && (row.kind === "global" || row.kind === "unknown")) continue;
    if (hideCron && row.key !== sessionKey && isCronSessionKey(row.key)) continue;
    addOption(row.key);
  }
  addOption(sessionKey);

  const countBy = <T>(items: T[], get: (item: T) => string) => {
    const counts = new Map<string, number>();
    for (const item of items) counts.set(get(item), (counts.get(get(item)) ?? 0) + 1);
    return counts;
  };
  for (const group of groups.values()) {
    const counts = countBy(group.options, (o) => o.label);
    for (const o of group.options) {
      if ((counts.get(o.label) ?? 0) > 1 && o.scopeLabel !== o.label) o.label = `${o.label} · ${o.scopeLabel}`;
    }
  }

  const allOptions = Array.from(groups.values()).flatMap((g) => g.options.map((option) => ({ groupLabel: g.label, option })));
  const labels = new Map(allOptions.map(({ option }) => [option, option.label]));
  const hasScope = (label: string, scope: string) => {
    const s = scope.trim();
    return Boolean(s) && (label === s || label.endsWith(` · ${s}`) || label.endsWith(` / ${s}`));
  };

  const applyPass = (transform: (item: { groupLabel: string; option: SessionOptionEntry }, cur: string) => string | null) => {
    const counts = countBy(allOptions, ({ option }) => labels.get(option) ?? option.label);
    for (const item of allOptions) {
      const cur = labels.get(item.option) ?? item.option.label;
      if ((counts.get(cur) ?? 0) <= 1) continue;
      const next = transform(item, cur);
      if (next !== null) labels.set(item.option, next);
    }
  };
  applyPass(({ groupLabel }, cur) => (cur.startsWith(`${groupLabel} / `) ? null : `${groupLabel} / ${cur}`));
  applyPass(({ option }, cur) => (hasScope(cur, option.scopeLabel) ? null : `${cur} · ${option.scopeLabel}`));
  applyPass(({ option }, cur) => `${cur} · ${option.key}`);
  for (const { option } of allOptions) option.label = labels.get(option) ?? option.label;
  return Array.from(groups.values());
}

export const countHiddenCronSessions = (sessionKey: string, sessions: SessionPresentationList | null): number =>
  sessions?.sessions ? sessions.sessions.filter((s) => isCronSessionKey(s.key) && s.key !== sessionKey).length : 0;
