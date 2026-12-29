export type ToolPhase = 'planned' | 'queued' | 'running' | 'settled' | 'persisted';
export type ToolOutcome = 'ok' | 'error' | 'cancelled' | 'unknown';
export interface ToolPreview { kind: 'text' | 'json'; text: string; truncated: boolean; detailsRef?: { kind: 'tool-call'; toolCallId: string }; }
export interface ToolLifecycleEvent {
  toolCallId: string; toolName: string; phase: ToolPhase; occurredAt: number;
  outcome?: ToolOutcome; args?: Record<string, unknown>; result?: unknown; progress?: Record<string, unknown>;
}
type WireIdentity = { toolCallId?: string; toolName: string; occurredAt?: number; outcome?: ToolOutcome; preview?: ToolPreview };
export type ToolWireEvent = WireIdentity & (
  | { type: 'tool_start'; args: Record<string, unknown> }
  | { type: 'tool_progress'; progress: Record<string, unknown> }
  | { type: 'tool_result'; result: unknown }
  | { type: 'tool_error'; error: string }
  | { type: 'tool_state'; phase: ToolPhase; args?: Record<string, unknown> }
);
export interface NormalizedToolEvent {
  startedAt?: number; settledAt?: number; persistedAt?: number;
  toolCallId: string; name: string; phase: ToolPhase; occurredAt: number;
  outcome?: ToolOutcome; args?: Record<string, unknown>; preview?: ToolPreview; progress?: Record<string, unknown>;
}
export const TOOL_PREVIEW_LIMIT = 4096;
const phases: ToolPhase[] = ['planned', 'queued', 'running', 'settled', 'persisted'];
const outcomes: ToolOutcome[] = ['ok', 'error', 'cancelled', 'unknown'];
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const identity = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= 512;
const time = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const sensitiveKey = /password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|priv[_-]?key|auth[_-]?key|signing[_-]?key|master[_-]?key|enc(?:ryption)?[_-]?key|subscription[_-]?key|authorization|cookie|credential|community|webhook|connection[_-]?(?:string|str|uri|url)|conn[_-]?(?:str|uri|url)|jdbc[_-]?url|(?:^|[_-])(?:pwd|dsn)\b/i;
const sensitiveCamelShortKey = /[a-z0-9](?:Pwd|Dsn)\b/;
const isSensitiveKey = (key: string, keys = sensitiveKey): boolean => keys.test(key) || (keys === sensitiveKey && sensitiveCamelShortKey.test(key));

export function isToolWireEvent(value: unknown): value is ToolWireEvent {
  if (!record(value) || !identity(value.toolCallId) || !identity(value.toolName) || !time(value.occurredAt)) return false;
  if ((value.runId !== undefined && !identity(value.runId)) || (value.sessionKey !== undefined && !identity(value.sessionKey))
    || (value.outcome !== undefined && !outcomes.includes(value.outcome as ToolOutcome))
    || (value.sequence !== undefined && (!Number.isSafeInteger(value.sequence) || Number(value.sequence) < 0))
    || (value.attempt !== undefined && (!Number.isSafeInteger(value.attempt) || Number(value.attempt) < 0))) return false;
  if (value.preview !== undefined) {
    const p = value.preview;
    if (!record(p) || !['text', 'json'].includes(String(p.kind)) || typeof p.text !== 'string' || p.text.length > TOOL_PREVIEW_LIMIT || typeof p.truncated !== 'boolean') return false;
    if (p.detailsRef !== undefined && (!record(p.detailsRef) || p.detailsRef.kind !== 'tool-call' || p.detailsRef.toolCallId !== value.toolCallId)) return false;
  }
  switch (value.type) {
    case 'tool_start': return record(value.args);
    case 'tool_progress': return record(value.progress);
    case 'tool_result': return 'result' in value;
    case 'tool_error': return typeof value.error === 'string';
    case 'tool_state': return phases.includes(value.phase as ToolPhase) && (value.args === undefined || record(value.args));
    default: return false;
  }
}

export function normalizeToolEvent(value: unknown): NormalizedToolEvent | null {
  if (!isToolWireEvent(value)) return null;
  return {
    startedAt: value.type === 'tool_start' || (value.type === 'tool_state' && value.phase === 'running') ? value.occurredAt : undefined,
    toolCallId: value.toolCallId!, name: value.toolName, occurredAt: value.occurredAt!,
    phase: value.type === 'tool_state' ? value.phase : (value.type === 'tool_start' || value.type === 'tool_progress' ? 'running' : 'settled'),
    outcome: value.outcome ?? (value.type === 'tool_result' ? 'ok' : value.type === 'tool_error' ? 'error' : undefined),
    args: 'args' in value && value.args !== undefined ? boundedToolValue(value.args) as Record<string, unknown> : undefined,
    preview: value.preview ?? (value.type === 'tool_result' ? buildToolPreview(value.result, value.toolCallId!) : value.type === 'tool_error' ? buildToolPreview(value.error, value.toolCallId!) : undefined),
    progress: value.type === 'tool_progress' ? boundedToolValue(value.progress) as Record<string, unknown> : undefined,
  };
}

const ESCAPED_JSON_PAIR_RE = /(?<!\\)\\"([A-Za-z0-9_.-]{1,64})\\"(\s*:\s*)(?:\\"(?:[^"\\]|\\\\(?:[^"\\]|\\")|\\[^"\\])*\\"|(?:-?\d+(?:\.\d+)?|true|false|null)(?=[,\s}\\]|$))/g;

export function redactJsonSensitiveValues(text: string, keys: RegExp | ((key: string) => boolean) = isSensitiveKey): string {
  const matchesKey = typeof keys === 'function' ? keys : (key: string) => keys.test(key);
  const strings = /"(?:\\[\s\S]|[^"\\])*"/g, colon = /\s*:\s*/y;
  let output = '', cursor = 0, match: RegExpExecArray | null;
  while ((match = strings.exec(text))) {
    colon.lastIndex = strings.lastIndex;
    const sep = colon.exec(text);
    if (!sep) continue;
    let key: string;
    try { key = JSON.parse(match[0]) as string; } catch { continue; }
    if (!matchesKey(key)) continue;
    const start = strings.lastIndex + sep[0].length;
    let end = start, depth = 0, quoted = false;
    for (; end < text.length; end++) {
      const ch = text[end];
      if (quoted) {
        if (ch === '\\') { end++; continue; }
        if (ch === '"') { quoted = false; if (depth === 0) { end++; break; } }
      } else if (ch === '"') quoted = true;
      else if (ch === '[' || ch === '{') depth++;
      else if (ch === ']' || ch === '}') { if (depth === 0) break; if (--depth === 0) { end++; break; } }
      else if (depth === 0 && /[\s,]/.test(ch)) break;
    }
    try { JSON.parse(text.slice(start, end)); } catch { continue; }
    output += text.slice(cursor, start) + '"[REDACTED]"';
    cursor = end; strings.lastIndex = end;
  }
  const pass1 = output + text.slice(cursor);
  if (!pass1.includes('\\"')) return pass1;
  return pass1.replace(ESCAPED_JSON_PAIR_RE, (full, key: string, sep: string) =>
    matchesKey(key) ? `\\"${key}\\"${sep}\\"[REDACTED]\\"` : full,
  );
}

const TOOL_LONG_ASSIGNMENT_KEY = 'password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|priv[_-]?key|auth[_-]?key|signing[_-]?key|master[_-]?key|enc(?:ryption)?[_-]?key|subscription[_-]?key|credential|community|jdbc[_-]?url|connection[_-]?(?:string|str|uri|url)|conn[_-]?(?:str|uri|url)';
const TOOL_SHORT_ASSIGNMENT_KEY = '(?:[_-](?:pwd|dsn)|\\b(?:pwd|pass|dsn))';
const TOOL_REDACTED_BOUNDARY = '(?!\\[REDACTED\\](?:$|[\\s,;]|(?:["}\\]]{1,8}|\\\\[nrt])(?:$|[\\s,;]|[a-zA-Z0-9_-]{1,48}[ \\t]*[=:])))';
const TOOL_SPACED_VALUE = `(?:(?!\\\\[nrt](?:$|[a-zA-Z0-9_-]{1,48}[ \\t]*[=:]))[^\\s,;\\r\\n])+(?:[^\\S\\r\\n]+(?![a-zA-Z0-9_-]{1,48}[^\\S\\r\\n]*[=:](?![=\\s,;}\\]\\r\\n]|$))(?:(?!\\\\[nrt](?:$|[a-zA-Z0-9_-]{1,48}[ \\t]*[=:]))[^\\s,;\\r\\n])+)*`;
const TOOL_LONG_ASSIGNMENT_RE = new RegExp(`((?:${TOOL_LONG_ASSIGNMENT_KEY})[^\\S\\r\\n]*[=:][^\\S\\r\\n]*)${TOOL_REDACTED_BOUNDARY}${TOOL_SPACED_VALUE}`, 'gi');
const TOOL_SHORT_ASSIGNMENT_RE = new RegExp(`(${TOOL_SHORT_ASSIGNMENT_KEY}[^\\S\\r\\n]*[=:][^\\S\\r\\n]*)${TOOL_REDACTED_BOUNDARY}${TOOL_SPACED_VALUE}`, 'gi');
const TOOL_CAMEL_SHORT_ASSIGNMENT_RE = new RegExp(`([a-z0-9](?:Pwd|Dsn)[^\\S\\r\\n]*[=:][^\\S\\r\\n]*)${TOOL_REDACTED_BOUNDARY}${TOOL_SPACED_VALUE}`, 'g');
const TOOL_COOKIE_AUTH_ASSIGNMENT_RE = new RegExp(`(\\b(?:cookie|authorization)[^\\S\\r\\n]*=[^\\S\\r\\n]*)${TOOL_REDACTED_BOUNDARY}${TOOL_SPACED_VALUE}`, 'gi');

const redactText = (text: string) => redactJsonSensitiveValues(text)
  .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
  .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[^\r\n]*/g, '[REDACTED_PRIVATE_KEY]')
  .replace(/\b((?:mysql|postgres|postgresql|mongodb|mongodb\+srv|redis|rediss|dm|oracle|mssql|sqlserver|http|https|ssh|sftp|ftp|amqp|amqps|jdbc:[a-z0-9+.-]+):\/\/)[^:\s/@]*:[^@\s/]+@/gi, '$1[REDACTED]@')
  .replace(/\b(jdbc:oracle:(?:thin|oci):)[^/\s@]*\/[^@\s/]+@/gi, '$1[REDACTED]@')
  .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, '[REDACTED]')
  .replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
  .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16})\b/g, '[REDACTED]')
  .replace(/(\bauthorization[ \t]*:[ \t]*)(?!\[REDACTED\](?:$|[\r\n]|["}\]]{1,8}(?:$|[\s,}\]\r\n])|\\[nrt]))[^\r\n]+/gi, '$1[REDACTED]')
  .replace(/(\b(?:set-)?cookie[ \t]*:[ \t]*)(?!\[REDACTED\](?:$|[\r\n]|["}\]]{1,8}(?:$|[\s,}\]\r\n])|\\[nrt]))[^\r\n]+/gi, '$1[REDACTED]')
  .replace(TOOL_COOKIE_AUTH_ASSIGNMENT_RE, '$1[REDACTED]')
  .replace(TOOL_LONG_ASSIGNMENT_RE, '$1[REDACTED]')
  .replace(TOOL_SHORT_ASSIGNMENT_RE, '$1[REDACTED]')
  .replace(TOOL_CAMEL_SHORT_ASSIGNMENT_RE, '$1[REDACTED]')
  .replace(/((?:密码|口令|密钥|秘钥|令牌|私钥|凭据)[^\S\r\n]*[：:=][^\S\r\n]*)(?!\[REDACTED\](?:$|[\s,;，；。\r\n]))[^\s,;，；。\r\n]+/g, '$1[REDACTED]');

export function boundedToolValue(value: unknown, redact = redactText): unknown {
  let entries = 160, chars = TOOL_PREVIEW_LIMIT;
  const seen = new WeakSet<object>();
  const visit = (v: unknown, depth: number): unknown => {
    if (typeof v === 'string') {
      const text = redact(v), out = text.slice(0, Math.max(0, chars));
      chars -= out.length;
      return out.length < text.length ? out + '…' : out;
    }
    if (!v || typeof v !== 'object') return typeof v === 'bigint' ? String(v) : v;
    if (depth >= 5 || entries <= 0 || chars <= 0) return '[TRUNCATED]';
    if (seen.has(v)) return '[CIRCULAR]';
    seen.add(v);
    if (Array.isArray(v)) {
      const out: unknown[] = [];
      for (const item of v) { if (--entries < 0) { out.push('[TRUNCATED]'); break; } out.push(visit(item, depth + 1)); }
      return out;
    }
    const out: Record<string, unknown> = Object.create(null);
    for (const key in v) {
      if (!Object.prototype.hasOwnProperty.call(v, key)) continue;
      if (--entries < 0) { out.__truncated = true; break; }
      out[key.slice(0, 128)] = isSensitiveKey(key) ? '[REDACTED]' : visit((v as Record<string, unknown>)[key], depth + 1);
    }
    return out;
  };
  return visit(value, 0);
}

export function buildToolPreview(value: unknown, toolCallId: string, redact = redactText): ToolPreview {
  const safe = boundedToolValue(value, redact);
  const serialized = typeof safe === 'string' ? safe : JSON.stringify(safe) ?? '(empty)';
  const truncated = serialized.length > TOOL_PREVIEW_LIMIT || serialized.includes('[TRUNCATED]') || serialized.includes('__truncated') || serialized.endsWith('…');
  return {
    kind: typeof value === 'object' && value !== null ? 'json' : 'text', text: serialized.slice(0, TOOL_PREVIEW_LIMIT), truncated,
    ...(truncated ? { detailsRef: { kind: 'tool-call' as const, toolCallId } } : {}),
  };
}
