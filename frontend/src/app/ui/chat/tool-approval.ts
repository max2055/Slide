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
  approvalId: string; errorCode: ToolApprovalErrorCode; expiresAt?: string;
  riskLevel?: ToolApprovalRiskLevel; approvalScope?: ToolApprovalScope; status?: string; error?: string;
}
export type SettledApprovalStatus = "consumed" | "rejected" | "expired" | "stale" | "unknown";
export type InlineApprovalStatus = "idle" | "submitting" | "approved" | "rejected" | "stale" | "expired" | "error" | "unknown";
export interface InlineApprovalRecord {
  status: InlineApprovalStatus; submittingAction?: "approve" | "reject"; message?: string;
  continued?: boolean; continuing?: boolean; continueUnknown?: boolean;
  continueError?: string | null; checking?: boolean; settledReason?: SettledApprovalStatus;
}
export interface RedactedArgEntry { key: string; value: string; redacted: boolean; }
export interface RedactedArgsSummary { entries: RedactedArgEntry[]; truncatedCount: number; }
export type CredentialRefToolName =
  | "slide_add_database"
  | "slide_batch_add_databases"
  | "slide_update_db_config"
  | "slide_add_server"
  | "slide_update_server"
  | "slide_bootstrap_server_readonly_user"
  | "slide_batch_bootstrap_servers_readonly_user";
export type CredentialInputMode = "password" | "private_key";
export interface CredentialRefToolMeta {
  toolName: CredentialRefToolName; label: string; secretLabel: string;
  hint: string; requiredPermission: string; modes: readonly CredentialInputMode[];
}

export const CREDENTIAL_REF_TOOLS: readonly CredentialRefToolMeta[] = Object.freeze([
  { toolName: "slide_add_database", label: "新增数据库实例", secretLabel: "数据库登录密码", hint: "仅用于本次新增数据库实例的单次加密写入，不会进入对话上下文。", requiredPermission: "instance:create", modes: ["password"] },
  { toolName: "slide_batch_add_databases", label: "批量新增数据库实例", secretLabel: "数据库共享登录密码", hint: "签发一次即用于本批次全部数据库实例的加密写入，调用后立即消费失效，不会进入对话上下文。", requiredPermission: "instance:create", modes: ["password"] },
  { toolName: "slide_update_db_config", label: "更新数据库配置", secretLabel: "数据库登录密码", hint: "仅用于本次更新数据库实例凭据的单次加密写入。", requiredPermission: "instance:update", modes: ["password"] },
  { toolName: "slide_add_server", label: "新增服务器", secretLabel: "SSH 登录密码或私钥", hint: "支持 SSH 密码或 PEM 私钥，签发后仅用于本次新增服务器写入。", requiredPermission: "servers:manage", modes: ["password", "private_key"] },
  { toolName: "slide_update_server", label: "更新服务器", secretLabel: "SSH 登录密码或私钥", hint: "支持 SSH 密码或 PEM 私钥，签发后仅用于本次更新服务器写入。", requiredPermission: "servers:manage", modes: ["password", "private_key"] },
  { toolName: "slide_bootstrap_server_readonly_user", label: "引导初始化服务器只读账号", secretLabel: "临时高权 SSH 密码或私钥（如 root）", hint: "仅用于本次临时登录目标主机创建只读 OS 用户并自动纳管，用完即焚绝不入库，不会进入对话上下文。", requiredPermission: "servers:manage", modes: ["password", "private_key"] },
  { toolName: "slide_batch_bootstrap_servers_readonly_user", label: "批量引导初始化服务器只读账号", secretLabel: "共享临时高权 SSH 密码或私钥（如 root）", hint: "签发一次即用于本批次全部服务器的临时引导登录，用完即焚绝不入库。", requiredPermission: "servers:manage", modes: ["password", "private_key"] },
]);

const CREDENTIAL_REF_TOOL_SET = new Set<string>(CREDENTIAL_REF_TOOLS.map((t) => t.toolName));

export const CREDENTIAL_TTL_OPTIONS: readonly { label: string; ms: number }[] = Object.freeze([
  { label: "5 分钟", ms: 5 * 60_000 },
  { label: "15 分钟", ms: 15 * 60_000 },
  { label: "30 分钟（默认）", ms: 30 * 60_000 },
  { label: "60 分钟", ms: 60 * 60_000 },
]);

export function canApproveAgentTools(permissions: Set<string> | null | undefined): boolean {
  return Boolean(permissions && (hasSlidePermission(permissions, "approval:approve") || hasSlidePermission(permissions, "admin:*")));
}

export function getAvailableCredentialTools(permissions: Set<string> | null | undefined): CredentialRefToolMeta[] {
  if (!permissions) return [];
  return CREDENTIAL_REF_TOOLS.filter((tool) => hasSlidePermission(permissions, tool.requiredPermission) || hasSlidePermission(permissions, "admin:*"));
}

export function isCredentialRefToolName(name: string | undefined): name is CredentialRefToolName {
  return Boolean(name && CREDENTIAL_REF_TOOL_SET.has(name));
}

function normalizeApprovalId(value: unknown): string | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed && APPROVAL_ID_PATTERN.test(trimmed)) return trimmed;
  }
  return null;
}

function parseJsonObjectSafe(raw: string | undefined): Record<string, unknown> | null {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed.length > MAX_APPROVAL_JSON_CHARS || !trimmed.startsWith("{")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch { return null; }
}

const asPlainObject = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

export function parseToolApprovalResult(outputText: string | undefined): ParsedToolApproval | null {
  const parsed = parseJsonObjectSafe(outputText);
  if (!parsed || (parsed.errorCode !== "APPROVAL_REQUIRED" && parsed.errorCode !== "APPROVAL_PENDING")) return null;
  const data = asPlainObject(parsed.data);
  const approvalId = normalizeApprovalId(data?.approvalId);
  if (!approvalId) return null;
  const expiresAtRaw = typeof data?.expiresAt === "string" ? data.expiresAt.trim() : "";
  return {
    approvalId,
    errorCode: parsed.errorCode,
    expiresAt: expiresAtRaw && Number.isFinite(Date.parse(expiresAtRaw)) ? expiresAtRaw : undefined,
    riskLevel: data?.riskLevel === "low" || data?.riskLevel === "medium" || data?.riskLevel === "high" ? data.riskLevel : undefined,
    approvalScope: data?.approvalScope === "once" || data?.approvalScope === "window" || data?.approvalScope === "session" ? data.approvalScope : undefined,
    status: typeof data?.status === "string" ? data.status.trim() || undefined : undefined,
    error: typeof parsed.error === "string" ? parsed.error.trim() || undefined : undefined,
  };
}

export function isApprovalExpired(expiresAt: string | undefined, now = Date.now()): boolean {
  if (!expiresAt) return false;
  const ts = Date.parse(expiresAt);
  return Number.isFinite(ts) && ts <= now;
}

export interface CredentialRefSuggestion { toolName: CredentialRefToolName; reason: "plaintext" | "invalid_ref" | "missing_credential"; }

const INVALID_REF_CODES = new Set(["INVALID_CREDENTIAL_REF", "CREDENTIAL_REF_INVALID", "CREDENTIAL_REF_EXPIRED", "CREDENTIAL_REFERENCE_INVALID"]);
const MISSING_CREDENTIAL_CODES = new Set(["EMPTY_CREDENTIAL", "SERVER_CREDENTIALS_INVALID", "CREDENTIAL_REQUIRED_FOR_REBUILD"]);

export function detectCredentialRefSuggestion(card: Pick<ToolCard, "name" | "outputText" | "text">): CredentialRefSuggestion | null {
  if (!isCredentialRefToolName(card.name)) return null;
  const parsed = parseJsonObjectSafe(card.outputText ?? card.text);
  if (!parsed || parsed.success === true) return null;
  const errorCode = typeof parsed.errorCode === "string" ? parsed.errorCode : "";
  if (errorCode === "PLAINTEXT_CREDENTIAL_DENIED") return { toolName: card.name, reason: "plaintext" };
  if (INVALID_REF_CODES.has(errorCode)) return { toolName: card.name, reason: "invalid_ref" };
  if (MISSING_CREDENTIAL_CODES.has(errorCode)) return { toolName: card.name, reason: "missing_credential" };
  const combinedHint = [
    typeof parsed.error === "string" ? parsed.error : "",
    ...(Array.isArray(parsed.next_actions) ? parsed.next_actions.filter((v): v is string => typeof v === "string") : []),
  ].join(" ");
  if (combinedHint.includes("/api/agent/credentials")) return { toolName: card.name, reason: "plaintext" };
  if (errorCode === "INVALID_ARGUMENTS" && combinedHint.includes("必须同时提供 credential_ref")) {
    return { toolName: card.name, reason: "missing_credential" };
  }
  return null;
}

const SETTLED_ERROR_CODE_MAP: Record<string, SettledApprovalStatus> = {
  APPROVAL_CONSUMED: "consumed",
  APPROVAL_REJECTED: "rejected",
  APPROVAL_EXPIRED: "expired",
  INVALID_APPROVAL: "stale",
};

export function collectSettledApprovalsFromCards(
  cards: Iterable<ToolCard>,
  toolArgsByCallId?: ReadonlyMap<string, unknown>,
): Map<string, SettledApprovalStatus> {
  const settled = new Map<string, SettledApprovalStatus>();
  for (const card of cards) {
    const argsRecord = asPlainObject(card.args ?? (card.toolCallId ? toolArgsByCallId?.get(card.toolCallId) : undefined));
    const argsApprovalId = normalizeApprovalId(argsRecord?.approvalId);
    const parsed = parseJsonObjectSafe(card.outputText ?? card.text);
    const approvalId = argsApprovalId ?? normalizeApprovalId(asPlainObject(parsed?.data)?.approvalId);
    if (!approvalId) continue;
    if (card.outcome === "unknown") { settled.set(approvalId, "unknown"); continue; }
    const mapped = typeof parsed?.errorCode === "string" ? SETTLED_ERROR_CODE_MAP[parsed.errorCode] : undefined;
    if (mapped) settled.set(approvalId, mapped);
    else if (argsApprovalId && parsed?.success === true) settled.set(approvalId, "consumed");
  }
  return settled;
}

// Mirror backend credential-guard.ts with defense-in-depth value scanning.
const ALLOWED_NON_SECRET_METADATA_FIELDS = new Set(["credential_ref", "snmp_port", "ssh_port", "ssh_trust_mode"]);
const FORBIDDEN_SHORT_CREDENTIAL_TOKENS = new Set(["pwd", "pass", "jwt", "pem", "dsn", "bearer", "p12", "pfx"]);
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
    const next = current.replace(/%([0-9A-Fa-f]{2})/g, (_m, hex: string) => {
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
  const tokens = decoded
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const underscore = tokens.join("_");
  if (!underscore || ALLOWED_NON_SECRET_METADATA_FIELDS.has(underscore)) return false;
  return tokens.some((token) => FORBIDDEN_SHORT_CREDENTIAL_TOKENS.has(token)) || FORBIDDEN_CREDENTIAL_SUBSTRING_PATTERN.test(underscore);
}

export function containsSensitiveValue(value: string): boolean {
  return SENSITIVE_VALUE_PATTERNS.some((pattern) => pattern.test(value));
}

export function redactToolValueForDisplay(value: unknown, depth = 0, ancestors = new WeakSet<object>()): unknown {
  if (value == null) return value;
  if (typeof value === "string") return containsSensitiveValue(value) ? "[已脱敏]" : value;
  if (typeof value !== "object") return value;
  if (depth >= 8) return "[嵌套对象]";
  if (ancestors.has(value)) return "[循环引用]";
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => redactToolValueForDisplay(item, depth + 1, ancestors));
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj)) {
      out[key] = isSensitiveApprovalFieldKey(key) ? "[已脱敏]" : redactToolValueForDisplay(obj[key], depth + 1, ancestors);
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

function sanitizeValueForDisplay(value: unknown, depth = 0, ancestors = new WeakSet<object>()): { text: string; redacted: boolean } {
  if (value === null) return { text: "null", redacted: false };
  if (value === undefined) return { text: "未提供", redacted: false };
  if (typeof value === "boolean" || typeof value === "number") return { text: String(value), redacted: false };
  if (typeof value === "string") {
    if (containsSensitiveValue(value)) return { text: "[已脱敏]", redacted: true };
    const compact = value.replace(/\s+/g, " ").trim();
    return { text: compact.length > 160 ? `${compact.slice(0, 160)}…` : compact || '""', redacted: false };
  }
  if (depth >= 3) return { text: "[嵌套对象]", redacted: false };
  if (typeof value === "object") {
    if (ancestors.has(value)) return { text: "[循环引用]", redacted: false };
    ancestors.add(value);
    try {
      let redacted = false;
      if (Array.isArray(value)) {
        const items = value.slice(0, 5).map((item) => {
          const s = sanitizeValueForDisplay(item, depth + 1, ancestors);
          if (s.redacted) redacted = true;
          return s.text;
        });
        const joined = `[${items.join(", ")}${value.length > 5 ? `, …共 ${value.length} 项` : ""}]`;
        return { text: joined.length > 180 ? `${joined.slice(0, 180)}…` : joined, redacted };
      }
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj);
      const pairs = keys.slice(0, 6).map((key) => {
        if (isSensitiveApprovalFieldKey(key)) { redacted = true; return `${key}: [已脱敏]`; }
        const s = sanitizeValueForDisplay(obj[key], depth + 1, ancestors);
        if (s.redacted) redacted = true;
        return `${key}: ${s.text}`;
      });
      const joined = `{ ${pairs.join(", ")}${keys.length > 6 ? `, …+${keys.length - 6}` : ""} }`;
      return { text: joined.length > 180 ? `${joined.slice(0, 180)}…` : joined, redacted };
    } finally {
      ancestors.delete(value);
    }
  }
  return { text: String(value), redacted: false };
}

export function redactToolApprovalArgs(args: unknown, maxEntries = 10): RedactedArgsSummary {
  const record = asPlainObject(args);
  if (!record) return { entries: [], truncatedCount: 0 };
  const keys = Object.keys(record).filter((key) => key !== "approvalId");
  const visibleKeys = keys.slice(0, maxEntries);
  return {
    entries: visibleKeys.map((key) => {
      if (isSensitiveApprovalFieldKey(key)) return { key, value: "[已脱敏]", redacted: true };
      const s = sanitizeValueForDisplay(record[key]);
      return { key, value: s.text, redacted: s.redacted };
    }),
    truncatedCount: Math.max(0, keys.length - visibleKeys.length),
  };
}

export function formatApprovalTime(iso: string | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}

export function buildApprovalContinuePrompt(toolName: string, approvalId: string): string {
  return `审批 #${approvalId} 已批准，请使用 approvalId="${approvalId}" 继续执行 ${toolName}。`;
}

export function buildCredentialRefDraftMessage(params: { toolName: CredentialRefToolName; credentialRef: string; expiresAt: string }): string {
  const expiresLabel = formatApprovalTime(params.expiresAt) || params.expiresAt;
  return `已通过安全通道为 ${params.toolName} 签发一次性凭据引用 credential_ref="${params.credentialRef}"（有效期至 ${expiresLabel}），请使用该 credential_ref 继续操作。`;
}

export interface ReviewApprovalOutcome { status: "approved" | "rejected" | "stale" | "error" | "unknown"; message: string; }

export async function reviewInlineToolApproval(approvalId: string, action: "approve" | "reject", note?: string): Promise<ReviewApprovalOutcome> {
  const normalizedId = normalizeApprovalId(approvalId);
  if (!normalizedId) return { status: "error", message: "审批单号无效，无法提交审批。" };
  const trimmedNote = typeof note === "string" ? note.trim().slice(0, 500) : "";
  try {
    const response = await authFetch(`/api/agent/approvals/${encodeURIComponent(normalizedId)}/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, ...(trimmedNote ? { note: trimmedNote } : {}) }),
    });
    const payload = (await response.json().catch(() => null)) as { success?: unknown; status?: unknown; reasonCode?: unknown; error?: unknown } | null;
    if (response.ok) {
      const expectedStatus = action === "approve" ? "approved" : "rejected";
      if (payload?.success === true && (payload.status === undefined || payload.status === expectedStatus)) {
        return { status: expectedStatus, message: action === "approve" ? `审批 #${normalizedId} 已批准（仅限单次使用）。` : `审批 #${normalizedId} 已驳回。` };
      }
      return { status: "unknown", message: "审批响应格式无法确认，已禁止自动重放；请先核对审批状态。" };
    }
    if (response.status === 409) return { status: "stale", message: "该审批已被处理、已过期或已消费，请刷新核对最新状态。" };
    if (response.status === 401) return { status: "error", message: "登录状态已失效，请重新登录后再处理审批。" };
    if (response.status === 403) return { status: "error", message: "当前账号没有审批权限（需要 approval:approve）。" };
    if (response.status === 400 || response.status === 404 || response.status === 429) {
      const detail = (typeof payload?.error === "string" && payload.error.trim()) || (typeof payload?.reasonCode === "string" && payload.reasonCode.trim()) || `HTTP ${response.status}`;
      return { status: "error", message: `审批提交被拒绝（${detail}），未发生变更。` };
    }
    return { status: "unknown", message: `审批回执未知（HTTP ${response.status}），已禁止自动重放；请先核对审批状态。` };
  } catch {
    return { status: "unknown", message: "网络异常导致审批回执未知，已禁止自动重放；请先核对审批状态。" };
  }
}

export interface ReconcileApprovalOutcome { status: "idle" | "stale" | "unknown"; message: string; }

export async function reconcileUnknownApproval(approvalId: string): Promise<ReconcileApprovalOutcome> {
  const normalizedId = normalizeApprovalId(approvalId);
  if (!normalizedId) return { status: "unknown", message: "审批单号无效，无法核对状态。" };
  try {
    const response = await authFetch("/api/agent/approvals/pending");
    if (response.status === 401 || response.status === 403) return { status: "unknown", message: "当前账号无权读取待审批列表，请前往审批中心或联系管理员人工核对。" };
    if (!response.ok) return { status: "unknown", message: `状态核对失败（HTTP ${response.status}），请稍后重试或前往审批中心核实。` };
    const payload = (await response.json().catch(() => null)) as { approvals?: Array<{ id?: unknown; status?: unknown }> } | null;
    if (!Array.isArray(payload?.approvals)) return { status: "unknown", message: "待审批列表返回格式无效，请前往审批中心人工核对。" };
    const stillPending = payload.approvals.some((item) => normalizeApprovalId(item?.id) === normalizedId && item?.status === "pending");
    return stillPending
      ? { status: "idle", message: `已核对：审批 #${normalizedId} 仍处于待处理状态，可继续决定批准或驳回。` }
      : { status: "stale", message: `已核对：审批 #${normalizedId} 已不在待处理队列中（可能已批准、驳回或过期），请前往审批中心确认后再决定下一步。` };
  } catch {
    return { status: "unknown", message: "网络异常，暂无法核对审批状态；请稍后重试或前往审批中心核实。" };
  }
}

export function validateCredentialSecret(secret: string): string | null {
  if (!secret) return "请输入凭据内容";
  if (secret.length > MAX_CREDENTIAL_SECRET_LENGTH) return `凭据长度不能超过 ${MAX_CREDENTIAL_SECRET_LENGTH.toLocaleString("zh-CN")} 个字符`;
  return null;
}

export type IssueCredentialRefOutcome =
  | { ok: true; credentialRef: string; toolName: CredentialRefToolName; expiresAt: string }
  | { ok: false; error: string; statusCode?: number; reasonCode?: string };

export async function issueAgentCredentialRef(params: { toolName: CredentialRefToolName; secret: string; expiresInMs?: number }): Promise<IssueCredentialRefOutcome> {
  if (!isCredentialRefToolName(params.toolName)) return { ok: false, error: "所选工具不支持一次性凭据引用。" };
  const validationError = validateCredentialSecret(params.secret);
  if (validationError) return { ok: false, error: validationError };
  try {
    const response = await authFetch("/api/agent/credentials", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        toolName: params.toolName,
        secret: params.secret,
        ...(typeof params.expiresInMs === "number" && Number.isSafeInteger(params.expiresInMs) ? { expiresInMs: params.expiresInMs } : {}),
      }),
    });
    const payload = (await response.json().catch(() => null)) as { credentialRef?: unknown; toolName?: unknown; expiresAt?: unknown; reasonCode?: unknown } | null;
    if (response.ok) {
      const credentialRef = typeof payload?.credentialRef === "string" ? payload.credentialRef.trim() : "";
      const expiresAt = typeof payload?.expiresAt === "string" ? payload.expiresAt.trim() : "";
      const toolName = typeof payload?.toolName === "string" && isCredentialRefToolName(payload.toolName) ? payload.toolName : params.toolName;
      return credentialRef && expiresAt
        ? { ok: true, credentialRef, toolName, expiresAt }
        : { ok: false, error: "服务端返回了不完整的凭据引用响应，请重试。", statusCode: response.status };
    }
    const reasonCode = typeof payload?.reasonCode === "string" ? payload.reasonCode : undefined;
    if (response.status === 400 || reasonCode === "CREDENTIAL_REFERENCE_INPUT_INVALID") return { ok: false, error: "凭据内容无效或超出长度限制（最多 16,384 字符）。", statusCode: response.status, reasonCode };
    if (response.status === 401) return { ok: false, error: "登录状态已失效，请重新登录后再签发凭据引用。", statusCode: response.status, reasonCode };
    if (response.status === 403 || reasonCode === "TOOL_NOT_AVAILABLE") return { ok: false, error: "当前账号无权为所选工具签发凭据引用。", statusCode: response.status, reasonCode };
    return { ok: false, error: "凭据签发服务暂不可用，请稍后重试。", statusCode: response.status, reasonCode };
  } catch {
    return { ok: false, error: "网络请求失败，无法签发凭据引用，请检查连接后重试。" };
  }
}
