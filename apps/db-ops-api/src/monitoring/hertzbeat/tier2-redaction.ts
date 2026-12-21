import { redactJsonSensitiveValues } from '@slide/agent-core/tool-stream';
import { redactSensitiveText } from '../../security/log-redaction.js';

export const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/gu;

export const COMPACT_SENSITIVE_CORE_RE = /password|passwd|passphrase|credential|secret|token|apikey|accesskey|privatekey|secretkey|clientsecret|subscriptionkey|subscription|authorization|cookie|community|webhook|connectionstring|connstr|bearer|sessionid|sessionkey|signature/iu;
const COMPACT_SENSITIVE_LABEL_EXTRA_RE = /private|pem|ssh|cert|dsn|url|uri|session/iu;

export const SENSITIVE_KV_TOKENS = new Set(['pwd', 'pass', 'jwt', 'dsn', 'auth', 'sig', 'cert', 'bearer', 'salt', 'hash']);
const SENSITIVE_LABEL_EXTRA_TOKENS = new Set(['url', 'uri', 'session', 'private', 'pem', 'ssh']);
const BENIGN_KEY_SUFFIX_TOKENS = new Set(['name', 'count', 'size', 'space', 'type', 'ttl', 'hits', 'misses', 'evicted', 'expired']);

const URL_TOKEN_RE = /(?:jdbc:[a-z0-9+.-]+:(?:[a-z0-9+.-]+:)?(?:\/\/)?|[a-z][a-z0-9+.-]*:\/\/)[^\s"'<>]+/giu;
const JDBC_USERINFO_RE = /(jdbc:[a-z0-9+.-]+:(?:[a-z0-9+.-]+:)?)(?!\/\/)([^\s:@][^?\s#]*\/[^?\s#]*|[^\s:@][^?\s#]*:[^?\s#]+)@/giu;
const SCHEME_USERINFO_RE = /:\/\/[^/\s?#;]*@/gu;
const BARE_USERINFO_RE = /(?:^|(?<=[\s=,(]))(?!(?:https?|jdbc|redis|rediss|mongodb(?:\+srv)?|amqp|amqps|postgres|postgresql|mysql|ftp|ftps|ssh|tcp|udp|ws|wss):)(?:[^\s/@=,("']*):(?:[^\s/,)"']*)@(?=[a-zA-Z0-9\[])/giu;
const RELATIVE_PATH_QUERY_RE = /(\/[^\s"'<>?#]*)\?[^\s"'<>#]+/gu;
const BASIC_AUTH_RE = /\b(Basic\s+)[A-Za-z0-9+/=_-]{4,}/giu;
const BARE_JWT_RE = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/gu;
const KV_PAIR_RE = /(^|[\s,&({;?\[])([a-zA-Z0-9_.:-]{1,64})(\s*[=:]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\[REDACTED\]|[^\s&#;,\]}"']+)/gu;
const SENSITIVE_KV_KEY_MATCHER = { test: (key: string) => isSensitiveKvKey(key) } as unknown as RegExp;

export function tokenizeKeyName(rawKey: string): string[] {
  return rawKey
    .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/gu, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(Boolean);
}

export function isSensitiveKeyToken(tokens: readonly string[]): boolean {
  if (!tokens.includes('key')) return false;
  if (tokens.length > 1 && BENIGN_KEY_SUFFIX_TOKENS.has(tokens[tokens.length - 1])) {
    return false;
  }
  return true;
}

function isSensitiveKvKey(rawKey: string): boolean {
  const compact = rawKey.replace(/[_.:-]/gu, '').toLowerCase();
  if (!compact) return false;
  if (COMPACT_SENSITIVE_CORE_RE.test(compact)) return true;
  const tokens = tokenizeKeyName(rawKey);
  if (tokens.some((tok) => SENSITIVE_KV_TOKENS.has(tok))) return true;
  return isSensitiveKeyToken(tokens);
}

export function isSensitiveTier2LabelKey(rawKey: string): boolean {
  const trimmed = rawKey.replace(CONTROL_CHARS_RE, '').trim();
  if (!trimmed) return true;
  if (trimmed.toLowerCase() === 'slide_owner') return true;
  const compact = trimmed.replace(/[_.:-]/gu, '').toLowerCase();
  if (COMPACT_SENSITIVE_CORE_RE.test(compact) || COMPACT_SENSITIVE_LABEL_EXTRA_RE.test(compact)) return true;
  const tokens = tokenizeKeyName(trimmed);
  if (tokens.some((tok) => SENSITIVE_KV_TOKENS.has(tok) || SENSITIVE_LABEL_EXTRA_TOKENS.has(tok))) return true;
  return tokens.includes('key');
}

function sanitizeUrlToken(token: string): string {
  let cleaned = token
    .replace(SCHEME_USERINFO_RE, '://')
    .replace(JDBC_USERINFO_RE, '$1');
  const cutIdx = cleaned.search(/[?#;]/u);
  if (cutIdx >= 0) {
    cleaned = cleaned.slice(0, cutIdx);
  }
  return cleaned;
}

function redactSemicolonSegments(text: string): string {
  if (!text.includes(';') || !text.includes('=')) return text;
  return text
    .split(';')
    .map((segment) => {
      const match = /^(\s*)([a-zA-Z0-9_.:-]{1,64})(\s*=\s*)(.+)$/u.exec(segment);
      if (!match) return segment;
      const [, leading, key, sep, value] = match;
      if (!isSensitiveKvKey(key)) return segment;
      if (value.trim() === '[REDACTED]') return segment;
      return `${leading}${key}${sep}[REDACTED]`;
    })
    .join(';');
}

/**
 * Deny-by-default text sanitizer for all Tier 2 user-visible fields (`name`,
 * `labels[].value`, alert names, and text metric cells):
 * - Strips ASCII control chars.
 * - Strips URL/JDBC userinfo segments (including `,`/`;` inside JDBC passwords) and bare `:secret@` / `user:secret@` prefixes.
 * - Strips the entire `?query`, `#fragment`, and JDBC `;attr=val` tail from URL/JDBC tokens and relative-path queries.
 * - Redacts JSON, ODBC `;`-delimited, and quoted/unquoted key-value secrets via normalized key stems,
 *   plus standalone Basic auth credentials, bare JWTs, and `redactSensitiveText`.
 */
export function sanitizeTier2DisplayText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  let text = raw.replace(CONTROL_CHARS_RE, '').trim();
  if (!text) return '';

  text = text.replace(URL_TOKEN_RE, (token) => sanitizeUrlToken(token));
  text = text.replace(SCHEME_USERINFO_RE, '://');
  text = text.replace(JDBC_USERINFO_RE, '$1');
  text = text.replace(BARE_USERINFO_RE, '');
  text = text.replace(RELATIVE_PATH_QUERY_RE, '$1');

  text = text.replace(BASIC_AUTH_RE, '$1[REDACTED]');
  text = text.replace(BARE_JWT_RE, '[REDACTED]');

  text = redactJsonSensitiveValues(text, SENSITIVE_KV_KEY_MATCHER);

  text = redactSemicolonSegments(text);

  text = text.replace(KV_PAIR_RE, (full, prefix: string, key: string, sep: string, val: string) => {
    if (!isSensitiveKvKey(key)) return full;
    if (val === '[REDACTED]' || val === '"[REDACTED]"' || val === "'[REDACTED]'") return full;
    if (val.startsWith('"') && val.endsWith('"')) return `${prefix}${key}${sep}"[REDACTED]"`;
    if (val.startsWith("'") && val.endsWith("'")) return `${prefix}${key}${sep}'[REDACTED]'`;
    return `${prefix}${key}${sep}[REDACTED]`;
  });

  text = redactSensitiveText(text).trim();
  return text.length > maxLen ? text.slice(0, maxLen) : text;
}

/**
 * Stricter deny-by-default sanitizer for `monitor.instance`: strips any URL/JDBC/bare userinfo
 * first, then truncates unconditionally at the first `?`, `#`, or `;` even when no scheme is present.
 */
export function sanitizeTier2Instance(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  let text = raw.replace(CONTROL_CHARS_RE, '').trim();
  if (!text) return '';
  text = text.replace(URL_TOKEN_RE, (token) => sanitizeUrlToken(token));
  text = text.replace(SCHEME_USERINFO_RE, '://');
  text = text.replace(JDBC_USERINFO_RE, '$1');
  text = text.replace(BARE_USERINFO_RE, '');
  const cutIdx = text.search(/[?#;]/u);
  if (cutIdx >= 0) {
    text = text.slice(0, cutIdx);
  }
  return sanitizeTier2DisplayText(text, maxLen);
}
