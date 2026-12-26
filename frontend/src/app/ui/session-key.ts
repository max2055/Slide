import { normalizeLowercaseStringOrEmpty, normalizeOptionalLowercaseString, normalizeOptionalString } from "./string-coerce.ts";

export type ParsedAgentSessionKey = { agentId: string; rest: string };
export const DEFAULT_AGENT_ID = "main";
export const DEFAULT_MAIN_KEY = "main";

const VALID_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const INVALID_CHARS_RE = /[^a-z0-9_-]+/g;

export function isLegacyMainSessionKey(value: string | undefined | null): boolean {
  const key = normalizeOptionalString(value) ?? "";
  return key === DEFAULT_MAIN_KEY || key === `agent:${DEFAULT_AGENT_ID}:${DEFAULT_MAIN_KEY}`;
}

export function parseAgentSessionKey(sessionKey: string | undefined | null): ParsedAgentSessionKey | null {
  const raw = normalizeLowercaseStringOrEmpty(sessionKey);
  if (!raw) return null;
  const parts = raw.split(":").filter(Boolean);
  if (parts.length < 3 || parts[0] !== "agent") return null;
  const agentId = normalizeOptionalString(parts[1]);
  const rest = parts.slice(2).join(":");
  return agentId && rest ? { agentId, rest } : null;
}

export const normalizeMainKey = (value: string | undefined | null): string =>
  normalizeOptionalLowercaseString(value) ?? DEFAULT_MAIN_KEY;

export function normalizeAgentId(value: string | undefined | null): string {
  const trimmed = normalizeOptionalString(value) ?? "";
  if (!trimmed) return DEFAULT_AGENT_ID;
  if (VALID_ID_RE.test(trimmed)) return normalizeLowercaseStringOrEmpty(trimmed);
  return normalizeLowercaseStringOrEmpty(trimmed).replace(INVALID_CHARS_RE, "-").replace(/^-+|-+$/g, "").slice(0, 64) || DEFAULT_AGENT_ID;
}

export const buildAgentMainSessionKey = (params: { agentId: string; mainKey?: string | undefined }): string =>
  `agent:${normalizeAgentId(params.agentId)}:${normalizeMainKey(params.mainKey)}`;

export const resolveAgentIdFromSessionKey = (sessionKey: string | undefined | null): string =>
  normalizeAgentId(parseAgentSessionKey(sessionKey)?.agentId ?? DEFAULT_AGENT_ID);

export function isSubagentSessionKey(sessionKey: string | undefined | null): boolean {
  const raw = normalizeOptionalString(sessionKey) ?? "";
  if (!raw) return false;
  return normalizeLowercaseStringOrEmpty(raw).startsWith("subagent:")
    || normalizeLowercaseStringOrEmpty(parseAgentSessionKey(raw)?.rest).startsWith("subagent:");
}
