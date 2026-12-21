import { authFetch } from "../../../api/index.js";
import { hasSlidePermission } from "../app-settings.ts";
import type { ToolCard } from "../types/chat-types.ts";

export const MAX_CREDENTIAL_SECRET_LENGTH = 16_384;
const MAX_APPROVAL_JSON_CHARS = 64_000;
const APPROVAL_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export type ToolApprovalErrorCode = "APPROVAL_REQUIRED" | "APPROVAL_PENDING";
export type ToolApprovalRiskLevel = "low" | "medium" | "high";
export type ToolApprovalScope = "once" | "window" | "session";

export interface ParsedToolApproval {
  approvalId: string;
  errorCode: ToolApprovalErrorCode;
  expiresAt?: string;
  riskLevel?: ToolApprovalRiskLevel;
  approvalScope?: ToolApprovalScope;
  status?: string;
  error?: string;
}

export type SettledApprovalStatus = "consumed" | "rejected" | "expired" | "stale" | "unknown";

export type InlineApprovalStatus =
  | "idle"
  | "submitting"
  | "approved"
  | "rejected"
  | "stale"
  | "expired"
  | "error"
  | "unknown";

export interface InlineApprovalRecord {
  status: InlineApprovalStatus;
  submittingAction?: "approve" | "reject";
  message?: string;
  continued?: boolean;
  continuing?: boolean;
  continueUnknown?: boolean;
  continueError?: string | null;
  checking?: boolean;
  settledReason?: SettledApprovalStatus;
}

export interface RedactedArgEntry {
  key: string;
  value: string;
  redacted: boolean;
}

export interface RedactedArgsSummary {
  entries: RedactedArgEntry[];
  truncatedCount: number;
}

export type CredentialRefToolName =
  | "slide_add_database"
  | "slide_update_db_config"
  | "slide_add_server"
  | "slide_update_server";

export type CredentialInputMode = "password" | "private_key";

export interface CredentialRefToolMeta {
  toolName: CredentialRefToolName;
  label: string;
  secretLabel: string;
  hint: string;
  requiredPermission: string;
  modes: readonly CredentialInputMode[];
}

export const CREDENTIAL_REF_TOOLS: readonly CredentialRefToolMeta[] = Object.freeze([
  {
    toolName: "slide_add_database",
    label: "新增数据库实例",
    secretLabel: "数据库登录密码",
    hint: "仅用于本次新增数据库实例的单次加密写入，不会进入对话上下文。",
    requiredPermission: "instance:create",
    modes: ["password"],
  },
  {
    toolName: "slide_update_db_config",
    label: "更新数据库配置",
    secretLabel: "数据库登录密码",
    hint: "仅用于本次更新数据库实例凭据的单次加密写入。",
    requiredPermission: "instance:update",
    modes: ["password"],
  },
  {
    toolName: "slide_add_server",
    label: "新增服务器",
    secretLabel: "SSH 登录密码或私钥",
    hint: "支持 SSH 密码或 PEM 私钥，签发后仅用于本次新增服务器写入。",
    requiredPermission: "servers:manage",
    modes: ["password", "private_key"],
  },
  {
    toolName: "slide_update_server",
    label: "更新服务器",
    secretLabel: "SSH 登录密码或私钥",
    hint: "支持 SSH 密码或 PEM 私钥，签发后仅用于本次更新服务器写入。",
    requiredPermission: "servers:manage",
    modes: ["password", "private_key"],
  },
]);

const CREDENTIAL_REF_TOOL_SET = new Set<string>(CREDENTIAL_REF_TOOLS.map((t) => t.toolName));

export const CREDENTIAL_TTL_OPTIONS: readonly { label: string; ms: number }[] = Object.freeze([
  { label: "5 分钟", ms: 5 * 60_000 },
  { label: "15 分钟", ms: 15 * 60_000 },
  { label: "30 分钟（默认）", ms: 30 * 60_000 },
  { label: "60 分钟", ms: 60 * 60_000 },
]);

export function canApproveAgentTools(permissions: Set<string> | null | undefined): boolean {
  if (!permissions) return false;
  return hasSlidePermission(permissions, "approval:approve") || hasSlidePermission(permissions, "admin:*");
}

export function getAvailableCredentialTools(
  permissions: Set<string> | null | undefined,
): CredentialRefToolMeta[] {
  if (!permissions) return [];
  return CREDENTIAL_REF_TOOLS.filter(
    (tool) =>
      hasSlidePermission(permissions, tool.requiredPermission)
      || hasSlidePermission(permissions, "admin:*"),
  );
}

export function isCredentialRefToolName(name: string | undefined): name is CredentialRefToolName {
  return Boolean(name && CREDENTIAL_REF_TOOL_SET.has(name));
}

function normalizeApprovalId(value: unknown): string | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return String(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed && APPROVAL_ID_PATTERN.test(trimmed)) {
      return trimmed;
    }
  }
  return null;
}

function parseJsonObjectSafe(raw: string | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_APPROVAL_JSON_CHARS || !trimmed.startsWith("{")) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function parseToolApprovalResult(outputText: string | undefined): ParsedToolApproval | null {
  const parsed = parseJsonObjectSafe(outputText);
  if (!parsed) return null;
  const errorCode = parsed.errorCode;
  if (errorCode !== "APPROVAL_REQUIRED" && errorCode !== "APPROVAL_PENDING") {
    return null;
  }
  const data = parsed.data && typeof parsed.data === "object" && !Array.isArray(parsed.data)
    ? (parsed.data as Record<string, unknown>)
    : null;
  const approvalId = normalizeApprovalId(data?.approvalId);
  if (!approvalId) return null;

  const expiresAtRaw = typeof data?.expiresAt === "string" ? data.expiresAt.trim() : "";
  const expiresAt = expiresAtRaw && Number.isFinite(Date.parse(expiresAtRaw)) ? expiresAtRaw : undefined;
  const riskLevel =
    data?.riskLevel === "low" || data?.riskLevel === "medium" || data?.riskLevel === "high"
      ? data.riskLevel
      : undefined;
  const approvalScope =
    data?.approvalScope === "once" || data?.approvalScope === "window" || data?.approvalScope === "session"
      ? data.approvalScope
      : undefined;
  const status = typeof data?.status === "string" ? data.status.trim() || undefined : undefined;
  const error = typeof parsed.error === "string" ? parsed.error.trim() || undefined : undefined;

  return {
    approvalId,
    errorCode,
    expiresAt,
    riskLevel,
    approvalScope,
    status,
    error,
  };
}

export function isApprovalExpired(expiresAt: string | undefined, now = Date.now()): boolean {
  if (!expiresAt) return false;
  const ts = Date.parse(expiresAt);
  return Number.isFinite(ts) && ts <= now;
}

export interface CredentialRefSuggestion {
  toolName: CredentialRefToolName;
  reason: "plaintext" | "invalid_ref";
}

export function detectCredentialRefSuggestion(
  card: Pick<ToolCard, "name" | "outputText" | "text">,
): CredentialRefSuggestion | null {
  if (!isCredentialRefToolName(card.name)) return null;
  const parsed = parseJsonObjectSafe(card.outputText ?? card.text);
  if (!parsed || parsed.success === true) return null;
  const errorCode = typeof parsed.errorCode === "string" ? parsed.errorCode : "";
  if (errorCode === "PLAINTEXT_CREDENTIAL_DENIED") {
    return { toolName: card.name, reason: "plaintext" };
  }
  if (
    errorCode === "INVALID_CREDENTIAL_REF"
    || errorCode === "CREDENTIAL_REF_INVALID"
    || errorCode === "CREDENTIAL_REF_EXPIRED"
    || errorCode === "CREDENTIAL_REFERENCE_INVALID"
  ) {
    return { toolName: card.name, reason: "invalid_ref" };
  }
  const combinedHint = [
    typeof parsed.error === "string" ? parsed.error : "",
    ...(Array.isArray(parsed.next_actions) ? parsed.next_actions.filter((v): v is string => typeof v === "string") : []),
  ].join(" ");
  if (combinedHint.includes("/api/agent/credentials")) {
    return { toolName: card.name, reason: "plaintext" };
  }
  return null;
}

export function collectSettledApprovalsFromCards(
  cards: Iterable<ToolCard>,
  toolArgsByCallId?: ReadonlyMap<string, unknown>,
): Map<string, SettledApprovalStatus> {
  const settled = new Map<string, SettledApprovalStatus>();
  for (const card of cards) {
    const rawArgs = card.args ?? (card.toolCallId ? toolArgsByCallId?.get(card.toolCallId) : undefined);
    const argsRecord = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
      ? (rawArgs as Record<string, unknown>)
      : null;
    const argsApprovalId = normalizeApprovalId(argsRecord?.approvalId);
    const parsed = parseJsonObjectSafe(card.outputText ?? card.text);
    const data = parsed?.data && typeof parsed.data === "object" && !Array.isArray(parsed.data)
      ? (parsed.data as Record<string, unknown>)
      : null;
    const dataApprovalId = normalizeApprovalId(data?.approvalId);
    const approvalId = argsApprovalId ?? dataApprovalId;
    if (!approvalId) continue;

    if (card.outcome === "unknown") {
      settled.set(approvalId, "unknown");
      continue;
    }

    const errorCode = typeof parsed?.errorCode === "string" ? parsed.errorCode : "";
    if (errorCode === "APPROVAL_CONSUMED") {
      settled.set(approvalId, "consumed");
    } else if (errorCode === "APPROVAL_REJECTED") {
      settled.set(approvalId, "rejected");
    } else if (errorCode === "APPROVAL_EXPIRED") {
      settled.set(approvalId, "expired");
    } else if (errorCode === "INVALID_APPROVAL") {
      settled.set(approvalId, "stale");
    } else if (argsApprovalId && parsed?.success === true) {
      settled.set(approvalId, "consumed");
    }
  }
  return settled;
}

// Mirror backend credential-guard.ts with defense-in-depth value scanning so
// no secret-like argument or value is ever rendered in an inline approval card.
const ALLOWED_NON_SECRET_METADATA_FIELDS = new Set([
  "credential_ref",
  "snmp_port",
  "ssh_port",
  "ssh_trust_mode",
]);

const FORBIDDEN_SHORT_CREDENTIAL_TOKENS = new Set([
  "pwd",
  "pass",
  "jwt",
  "pem",
  "dsn",
  "bearer",
  "p12",
  "pfx",
]);

const FORBIDDEN_CREDENTIAL_SUBSTRING_PATTERN =
  /(?:password|passwd|pwd|secret|token|passphrase|credential|community|authorization|cookie|webhook|snmp|ssh|private_?key|priv_?key|api_?key|access_?key|secret_?key|auth_?key|subscription_?key|signing_?key|master_?key|client_?key|tls_?key|ssl_?key|hmac_?key|shared_?key|enc(?:ryption)?_?key|connection_?(?:string|str|uri|url)|conn_?(?:str|uri|url)|jdbc_?url)/;

const SENSITIVE_VALUE_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?:\s+BLOCK)?-----/i,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  /[a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:[^/\s@]+@/i,
  /(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|subscription[_-]?key|private[_-]?key|passphrase|authorization|cookie)["']?\s*[:=]\s*["']?[^\s,;'"}\]]+/i,
  /\bsk-[A-Za-z0-9_-]{8,}/,
  /\/open-apis\/bot\/v2\/hook\/[^\s/?#]+/i,
];

function decodeKeyForCheck(rawKey: string): string {
  let current = rawKey;
  for (let pass = 0; pass < 3; pass++) {
    const next = current.replace(/%([0-9A-Fa-f]{2})/g, (_match, hex: string) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCharCode(code) : `%${hex}`;
    });
    if (next === current) break;
    current = next;
  }
  return current;
}

export function isSensitiveApprovalFieldKey(rawKey: string): boolean {
  const decoded = decodeKeyForCheck(rawKey).trim();
  if (!decoded) return false;
  const splitCamel = decoded
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
  const tokens = splitCamel.split(/[^a-z0-9]+/).filter(Boolean);
  const underscore = tokens.join("_");
  if (!underscore) return false;
  if (ALLOWED_NON_SECRET_METADATA_FIELDS.has(underscore)) return false;
  if (tokens.some((token) => FORBIDDEN_SHORT_CREDENTIAL_TOKENS.has(token))) return true;
  return FORBIDDEN_CREDENTIAL_SUBSTRING_PATTERN.test(underscore);
}

export function containsSensitiveValue(value: string): boolean {
  return SENSITIVE_VALUE_PATTERNS.some((pattern) => pattern.test(value));
}

export function redactToolValueForDisplay(
  value: unknown,
  depth = 0,
  ancestors = new WeakSet<object>(),
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    return containsSensitiveValue(value) ? "[已脱敏]" : value;
  }
  if (typeof value !== "object") return value;
  if (depth >= 8) return "[嵌套对象]";
  if (ancestors.has(value)) return "[循环引用]";
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactToolValueForDisplay(item, depth + 1, ancestors));
    }
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj)) {
      out[key] = isSensitiveApprovalFieldKey(key)
        ? "[已脱敏]"
        : redactToolValueForDisplay(obj[key], depth + 1, ancestors);
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

function sanitizeValueForDisplay(
  value: unknown,
  depth = 0,
  ancestors = new WeakSet<object>(),
): { text: string; redacted: boolean } {
  if (value === null) return { text: "null", redacted: false };
  if (value === undefined) return { text: "未提供", redacted: false };
  if (typeof value === "boolean" || typeof value === "number") {
    return { text: String(value), redacted: false };
  }
  if (typeof value === "string") {
    if (containsSensitiveValue(value)) {
      return { text: "[已脱敏]", redacted: true };
    }
    const compact = value.replace(/\s+/g, " ").trim();
    return {
      text: compact.length > 160 ? `${compact.slice(0, 160)}…` : compact || '""',
      redacted: false,
    };
  }
  if (depth >= 3) {
    return { text: "[嵌套对象]", redacted: false };
  }
  if (typeof value === "object") {
    if (ancestors.has(value)) return { text: "[循环引用]", redacted: false };
    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        let redacted = false;
        const items = value.slice(0, 5).map((item) => {
          const sanitized = sanitizeValueForDisplay(item, depth + 1, ancestors);
          if (sanitized.redacted) redacted = true;
          return sanitized.text;
        });
        const suffix = value.length > 5 ? `, …共 ${value.length} 项` : "";
        const joined = `[${items.join(", ")}${suffix}]`;
        return { text: joined.length > 180 ? `${joined.slice(0, 180)}…` : joined, redacted };
      }
      let redacted = false;
      const obj = value as Record<string, unknown>;
      const pairs: string[] = [];
      const keys = Object.keys(obj);
      for (const key of keys.slice(0, 6)) {
        if (isSensitiveApprovalFieldKey(key)) {
          redacted = true;
          pairs.push(`${key}: [已脱敏]`);
          continue;
        }
        const sanitized = sanitizeValueForDisplay(obj[key], depth + 1, ancestors);
        if (sanitized.redacted) redacted = true;
        pairs.push(`${key}: ${sanitized.text}`);
      }
      const suffix = keys.length > 6 ? `, …+${keys.length - 6}` : "";
      const joined = `{ ${pairs.join(", ")}${suffix} }`;
      return { text: joined.length > 180 ? `${joined.slice(0, 180)}…` : joined, redacted };
    } finally {
      ancestors.delete(value);
    }
  }
  return { text: String(value), redacted: false };
}

export function redactToolApprovalArgs(args: unknown, maxEntries = 10): RedactedArgsSummary {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return { entries: [], truncatedCount: 0 };
  }
  const record = args as Record<string, unknown>;
  const keys = Object.keys(record).filter((key) => key !== "approvalId");
  const visibleKeys = keys.slice(0, maxEntries);
  const entries: RedactedArgEntry[] = visibleKeys.map((key) => {
    if (isSensitiveApprovalFieldKey(key)) {
      return { key, value: "[已脱敏]", redacted: true };
    }
    const sanitized = sanitizeValueForDisplay(record[key]);
    return { key, value: sanitized.text, redacted: sanitized.redacted };
  });
  return {
    entries,
    truncatedCount: Math.max(0, keys.length - visibleKeys.length),
  };
}

export function formatApprovalTime(iso: string | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

export function buildApprovalContinuePrompt(toolName: string, approvalId: string): string {
  return `审批 #${approvalId} 已批准，请使用 approvalId="${approvalId}" 继续执行 ${toolName}。`;
}

export function buildCredentialRefDraftMessage(params: {
  toolName: CredentialRefToolName;
  credentialRef: string;
  expiresAt: string;
}): string {
  const expiresLabel = formatApprovalTime(params.expiresAt) || params.expiresAt;
  return `已通过安全通道为 ${params.toolName} 签发一次性凭据引用 credential_ref="${params.credentialRef}"（有效期至 ${expiresLabel}），请使用该 credential_ref 继续操作。`;
}

export interface ReviewApprovalOutcome {
  status: "approved" | "rejected" | "stale" | "error" | "unknown";
  message: string;
}

export async function reviewInlineToolApproval(
  approvalId: string,
  action: "approve" | "reject",
  note?: string,
): Promise<ReviewApprovalOutcome> {
  const normalizedId = normalizeApprovalId(approvalId);
  if (!normalizedId) {
    return { status: "error", message: "审批单号无效，无法提交审批。" };
  }
  const trimmedNote = typeof note === "string" ? note.trim().slice(0, 500) : "";
  try {
    const response = await authFetch(`/api/agent/approvals/${encodeURIComponent(normalizedId)}/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action,
        ...(trimmedNote ? { note: trimmedNote } : {}),
      }),
    });
    const payload = (await response.json().catch(() => null)) as {
      success?: unknown;
      status?: unknown;
      reasonCode?: unknown;
      error?: unknown;
    } | null;

    if (response.ok) {
      const expectedStatus = action === "approve" ? "approved" : "rejected";
      if (payload?.success === true && (payload.status === undefined || payload.status === expectedStatus)) {
        return {
          status: expectedStatus,
          message: action === "approve"
            ? `审批 #${normalizedId} 已批准（仅限单次使用）。`
            : `审批 #${normalizedId} 已驳回。`,
        };
      }
      return {
        status: "unknown",
        message: "审批响应格式无法确认，已禁止自动重放；请先核对审批状态。",
      };
    }

    if (response.status === 409) {
      return {
        status: "stale",
        message: "该审批已被处理、已过期或已消费，请刷新核对最新状态。",
      };
    }
    if (response.status === 401) {
      return {
        status: "error",
        message: "登录状态已失效，请重新登录后再处理审批。",
      };
    }
    if (response.status === 403) {
      return {
        status: "error",
        message: "当前账号没有审批权限（需要 approval:approve）。",
      };
    }
    if (response.status === 400 || response.status === 404 || response.status === 429) {
      const detail = typeof payload?.error === "string" && payload.error.trim()
        ? payload.error.trim()
        : typeof payload?.reasonCode === "string" && payload.reasonCode.trim()
          ? payload.reasonCode.trim()
          : `HTTP ${response.status}`;
      return {
        status: "error",
        message: `审批提交被拒绝（${detail}），未发生变更。`,
      };
    }

    // 5xx or unexpected status: commit state is unknown; never auto-replay.
    return {
      status: "unknown",
      message: `审批回执未知（HTTP ${response.status}），已禁止自动重放；请先核对审批状态。`,
    };
  } catch {
    return {
      status: "unknown",
      message: "网络异常导致审批回执未知，已禁止自动重放；请先核对审批状态。",
    };
  }
}

export interface ReconcileApprovalOutcome {
  status: "idle" | "stale" | "unknown";
  message: string;
}

export async function reconcileUnknownApproval(approvalId: string): Promise<ReconcileApprovalOutcome> {
  const normalizedId = normalizeApprovalId(approvalId);
  if (!normalizedId) {
    return { status: "unknown", message: "审批单号无效，无法核对状态。" };
  }
  try {
    const response = await authFetch("/api/agent/approvals/pending");
    if (response.status === 401 || response.status === 403) {
      return {
        status: "unknown",
        message: "当前账号无权读取待审批列表，请前往审批中心或联系管理员人工核对。",
      };
    }
    if (!response.ok) {
      return {
        status: "unknown",
        message: `状态核对失败（HTTP ${response.status}），请稍后重试或前往审批中心核实。`,
      };
    }
    const payload = (await response.json().catch(() => null)) as {
      approvals?: Array<{ id?: unknown; status?: unknown }>;
    } | null;
    if (!Array.isArray(payload?.approvals)) {
      return {
        status: "unknown",
        message: "待审批列表返回格式无效，请前往审批中心人工核对。",
      };
    }
    const stillPending = payload.approvals.some(
      (item) => normalizeApprovalId(item?.id) === normalizedId && item?.status === "pending",
    );
    if (stillPending) {
      return {
        status: "idle",
        message: `已核对：审批 #${normalizedId} 仍处于待处理状态，可继续决定批准或驳回。`,
      };
    }
    return {
      status: "stale",
      message: `已核对：审批 #${normalizedId} 已不在待处理队列中（可能已批准、驳回或过期），请前往审批中心确认后再决定下一步。`,
    };
  } catch {
    return {
      status: "unknown",
      message: "网络异常，暂无法核对审批状态；请稍后重试或前往审批中心核实。",
    };
  }
}

export function validateCredentialSecret(secret: string): string | null {
  if (!secret || secret.length === 0) {
    return "请输入凭据内容";
  }
  if (secret.length > MAX_CREDENTIAL_SECRET_LENGTH) {
    return `凭据长度不能超过 ${MAX_CREDENTIAL_SECRET_LENGTH.toLocaleString("zh-CN")} 个字符`;
  }
  return null;
}

export type IssueCredentialRefOutcome =
  | {
      ok: true;
      credentialRef: string;
      toolName: CredentialRefToolName;
      expiresAt: string;
    }
  | {
      ok: false;
      error: string;
      statusCode?: number;
      reasonCode?: string;
    };

export async function issueAgentCredentialRef(params: {
  toolName: CredentialRefToolName;
  secret: string;
  expiresInMs?: number;
}): Promise<IssueCredentialRefOutcome> {
  if (!isCredentialRefToolName(params.toolName)) {
    return { ok: false, error: "所选工具不支持一次性凭据引用。" };
  }
  const validationError = validateCredentialSecret(params.secret);
  if (validationError) {
    return { ok: false, error: validationError };
  }
  try {
    const response = await authFetch("/api/agent/credentials", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        toolName: params.toolName,
        secret: params.secret,
        ...(typeof params.expiresInMs === "number" && Number.isSafeInteger(params.expiresInMs)
          ? { expiresInMs: params.expiresInMs }
          : {}),
      }),
    });
    const payload = (await response.json().catch(() => null)) as {
      credentialRef?: unknown;
      toolName?: unknown;
      expiresAt?: unknown;
      reasonCode?: unknown;
    } | null;

    if (response.ok) {
      const credentialRef = typeof payload?.credentialRef === "string" ? payload.credentialRef.trim() : "";
      const expiresAt = typeof payload?.expiresAt === "string" ? payload.expiresAt.trim() : "";
      const toolName = typeof payload?.toolName === "string" && isCredentialRefToolName(payload.toolName)
        ? payload.toolName
        : params.toolName;
      if (!credentialRef || !expiresAt) {
        return {
          ok: false,
          error: "服务端返回了不完整的凭据引用响应，请重试。",
          statusCode: response.status,
        };
      }
      return { ok: true, credentialRef, toolName, expiresAt };
    }

    const reasonCode = typeof payload?.reasonCode === "string" ? payload.reasonCode : undefined;
    if (response.status === 400 || reasonCode === "CREDENTIAL_REFERENCE_INPUT_INVALID") {
      return {
        ok: false,
        error: "凭据内容无效或超出长度限制（最多 16,384 字符）。",
        statusCode: response.status,
        reasonCode,
      };
    }
    if (response.status === 401) {
      return {
        ok: false,
        error: "登录状态已失效，请重新登录后再签发凭据引用。",
        statusCode: response.status,
        reasonCode,
      };
    }
    if (response.status === 403 || reasonCode === "TOOL_NOT_AVAILABLE") {
      return {
        ok: false,
        error: "当前账号无权为所选工具签发凭据引用。",
        statusCode: response.status,
        reasonCode,
      };
    }
    return {
      ok: false,
      error: "凭据签发服务暂不可用，请稍后重试。",
      statusCode: response.status,
      reasonCode,
    };
  } catch {
    return {
      ok: false,
      error: "网络请求失败，无法签发凭据引用，请检查连接后重试。",
    };
  }
}
