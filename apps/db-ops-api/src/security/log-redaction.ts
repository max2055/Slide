import { redactJsonSensitiveValues } from '@slide/agent-core/tool-stream';

const SENSITIVE_KEY = /password|passwd|passphrase|secret|token|authorization|cookie|api[_-]?key|access[_-]?key|private[_-]?key|priv[_-]?key|subscription[_-]?key|auth[_-]?key|signing[_-]?key|master[_-]?key|enc(?:ryption)?[_-]?key|credential|connection[_-]?(?:string|str|uri|url)|conn[_-]?(?:str|uri|url)|jdbc[_-]?url|community|webhook|(?:^|[_-])(?:pwd|dsn)\b/i;
const SENSITIVE_CAMEL_SHORT_KEY = /[a-z0-9](?:Pwd|Dsn)\b/;
const isSensitiveLogKey = (key: string): boolean => SENSITIVE_KEY.test(key) || SENSITIVE_CAMEL_SHORT_KEY.test(key);
const LONG_ASSIGNMENT_KEY = 'password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|priv[_-]?key|subscription[_-]?key|auth[_-]?key|signing[_-]?key|master[_-]?key|enc(?:ryption)?[_-]?key|credential|connection[_-]?(?:string|str|uri|url)|conn[_-]?(?:str|uri|url)|jdbc[_-]?url|community';
const SHORT_ASSIGNMENT_KEY = '(?:[_-](?:pwd|dsn)|\\b(?:pwd|pass|dsn))';
// Spaces stay inside a value. Comma, semicolon, and newline still end it, as does the next
// assignment. Authorization and Cookie headers consume the rest of the line because their
// authentication parameters and cookies can contain commas and semicolons.
const REDACTED_BOUNDARY = '(?!\\[REDACTED\\](?:$|[\\s,;]|(?:["}\\]]{1,8}|\\\\[nrt])(?:$|[\\s,;]|[a-zA-Z0-9_-]{1,48}[ \\t]*[=:])))';
const VALUE_ATOM = `(?:(?!\\\\[nrt](?:$|[a-zA-Z0-9_-]{1,48}[ \\t]*[=:]))[^\\s,;\\r\\n])+`;
const SPACED_VALUE = `${REDACTED_BOUNDARY}${VALUE_ATOM}(?:[^\\S\\r\\n]+(?!(?:[a-zA-Z0-9_-]{0,48}(?:${LONG_ASSIGNMENT_KEY})|\\b(?:pwd|pass|dsn|authorization|cookie))[^\\S\\r\\n]*[=:])${VALUE_ATOM})*`;
const SENSITIVE_TEXT: [RegExp, string][] = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[^\r\n]*/g, '[REDACTED_PRIVATE_KEY]'],
  [/\b((?:mysql|postgres|postgresql|mongodb|mongodb\+srv|redis|rediss|dm|oracle|mssql|sqlserver|http|https|ssh|sftp|ftp|amqp|amqps|jdbc:[a-z0-9+.-]+):\/\/)[^:\s/@]*:[^@\s/]+@/gi, '$1[REDACTED]@'],
  [/\b(jdbc:oracle:(?:thin|oci):)[^/\s@]*\/[^@\s/]+@/gi, '$1[REDACTED]@'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, '[REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]'],
  [/\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16})\b/g, '[REDACTED]'],
  [/(\bauthorization[ \t]*:[ \t]*)[^\r\n]+/gi, '$1[REDACTED]'],
  [/(\b(?:set-)?cookie\s*:\s*)[^\r\n]+/gi, '$1[REDACTED]'],
  [new RegExp(`(\\b(?:cookie|authorization)[^\\S\\r\\n]*=[^\\S\\r\\n]*)${SPACED_VALUE}`, 'gi'), '$1[REDACTED]'],
  [new RegExp(`((?:${LONG_ASSIGNMENT_KEY})[^\\S\\r\\n]*[=:][^\\S\\r\\n]*)${SPACED_VALUE}`, 'gi'), '$1[REDACTED]'],
  [new RegExp(`(${SHORT_ASSIGNMENT_KEY}[^\\S\\r\\n]*[=:][^\\S\\r\\n]*)${SPACED_VALUE}`, 'gi'), '$1[REDACTED]'],
  [new RegExp(`([a-z0-9](?:Pwd|Dsn)[^\\S\\r\\n]*[=:][^\\S\\r\\n]*)${SPACED_VALUE}`, 'g'), '$1[REDACTED]'],
  [/((?:密码|口令|密钥|秘钥|令牌|私钥|凭据)(?:[（(][^）)\r\n]{1,32}[）)])?[*`_]*[^\S\r\n]*(?:[：:=]|是|为)[^\S\r\n]*[*`_]*)[^\s,;，；。*`|\r\n]+/g, '$1[REDACTED]'],
  [/((?:password|passwd|passphrase|secret|token)[*`_]+[^\S\r\n]*[：:=][^\S\r\n]*[*`_]*)[^\s,;，；。*`|\r\n]+/gi, '$1[REDACTED]'],
  [/(\/open-apis\/bot\/v2\/hook\/)[^\s/?#]+/gi, '$1[REDACTED]'],
];

export function redactSensitiveText(value: string): string {
  return SENSITIVE_TEXT.reduce((text, [pattern, replacement]) => text.replace(pattern, replacement), redactJsonSensitiveValues(value, isSensitiveLogKey));
}

export function redactLogValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') return redactSensitiveText(value);
  if (value instanceof Error) return { name: value.name, message: redactSensitiveText(value.message) };
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return '[CIRCULAR]';
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((entry) => redactLogValue(entry, seen));
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
      key,
      isSensitiveLogKey(key) ? '[REDACTED]' : redactLogValue(entry, seen),
    ]));
  } finally {
    // Only ancestors on the current path are circular; sibling references are safe.
    seen.delete(value);
  }
}

export function installConsoleRedaction(target: Pick<Console, 'error' | 'warn'> = console): void {
  for (const level of ['error', 'warn'] as const) {
    const original = target[level].bind(target);
    target[level] = ((...args: unknown[]) => original(...args.map((value) => redactLogValue(value)))) as typeof target[typeof level];
  }
}
