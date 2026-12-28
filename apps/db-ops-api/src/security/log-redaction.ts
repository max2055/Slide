import { redactJsonSensitiveValues } from '@slide/agent-core/tool-stream';

const SENSITIVE_KEY = /password|passwd|pwd|passphrase|secret|token|authorization|api[_-]?key|access[_-]?key|private[_-]?key|subscription[_-]?key|auth[_-]?key|signing[_-]?key|credential|connection[_-]?string|dsn|jdbc[_-]?url|community|webhook/i;
const ASSIGNMENT_KEY = 'password|passwd|pwd|pass|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|subscription[_-]?key|auth[_-]?key|signing[_-]?key|credential|dsn|jdbc[_-]?url|community|authorization|cookie';
const JSON_SENSITIVE_KEY = /password|passwd|pwd|passphrase|secret|token|api[_-]?key|access[_-]?key|authorization|cookie|credential|connection[_-]?string|private[_-]?key|subscription[_-]?key|auth[_-]?key|signing[_-]?key|dsn|jdbc[_-]?url|community|webhook/i;
// Spaces stay inside a value. Comma, semicolon, and newline still end it, as does the next
// assignment. Authorization and Cookie headers consume the rest of the line because their
// authentication parameters and cookies can contain commas and semicolons.
const SPACED_VALUE = `[^\\s,;\\r\\n]+(?:[^\\S\\r\\n]+(?!(?:${ASSIGNMENT_KEY})[^\\S\\r\\n]*[=:])[^\\s,;\\r\\n]+)*`;
const SENSITIVE_TEXT: [RegExp, string][] = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[^\r\n]*/g, '[REDACTED_PRIVATE_KEY]'],
  [/\b((?:mysql|postgres|postgresql|mongodb|mongodb\+srv|redis|rediss|http|https|ssh|sftp|ftp|amqp|amqps|jdbc:[a-z0-9+.-]+):\/\/)[^:\s/@]+:[^@\s/]+@/gi, '$1[REDACTED]@'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, '[REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]'],
  [/\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16})\b/g, '[REDACTED]'],
  [/(\bauthorization[ \t]*:[ \t]*)[^\r\n]+/gi, '$1[REDACTED]'],
  [/(\b(?:set-)?cookie\s*:\s*)[^\r\n]+/gi, '$1[REDACTED]'],
  [new RegExp(`(\\b(?:cookie|authorization)[^\\S\\r\\n]*=[^\\S\\r\\n]*)${SPACED_VALUE}`, 'gi'), '$1[REDACTED]'],
  [new RegExp(`(\\b(?:password|passwd|pwd|pass|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|subscription[_-]?key|auth[_-]?key|signing[_-]?key|credential|dsn|jdbc[_-]?url|community)[^\\S\\r\\n]*[=:][^\\S\\r\\n]*)${SPACED_VALUE}`, 'gi'), '$1[REDACTED]'],
  [/((?:密码|口令|密钥|秘钥|令牌|私钥)[^\S\r\n]*[：:=][^\S\r\n]*)[^\s,;，；。\r\n]+/g, '$1[REDACTED]'],
  [/(\/open-apis\/bot\/v2\/hook\/)[^\s/?#]+/gi, '$1[REDACTED]'],
];

export function redactSensitiveText(value: string): string {
  return SENSITIVE_TEXT.reduce((text, [pattern, replacement]) => text.replace(pattern, replacement), redactJsonSensitiveValues(value, JSON_SENSITIVE_KEY));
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
      SENSITIVE_KEY.test(key) ? '[REDACTED]' : redactLogValue(entry, seen),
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
