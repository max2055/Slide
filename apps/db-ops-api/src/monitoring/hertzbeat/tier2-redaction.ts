import { redactJsonSensitiveValues } from '@slide/agent-core/tool-stream';
import { redactSensitiveText } from '../../security/log-redaction.js';

export const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/gu;

export const COMPACT_SENSITIVE_CORE_RE = /password|passwd|passphrase|credential|secret|token|apikey|accesskey|privatekey|secretkey|clientsecret|subscriptionkey|subscription|authorization|cookie|community|webhook|connectionstring|connstr|bearer|sessionid|sessionkey|signature|slideowner/iu;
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
  return tokens.includes('key') && !(tokens.length > 1 && BENIGN_KEY_SUFFIX_TOKENS.has(tokens[tokens.length - 1]));
}

function isSensitiveKvKey(rawKey: string): boolean {
  const compact = rawKey.replace(/[_.:-]/gu, '').toLowerCase();
  if (!compact) return false;
  if (COMPACT_SENSITIVE_CORE_RE.test(compact)) return true;
  const tokens = tokenizeKeyName(rawKey);
  return tokens.some((tok) => SENSITIVE_KV_TOKENS.has(tok)) || isSensitiveKeyToken(tokens);
}

export function isSensitiveTier2LabelKey(rawKey: string): boolean {
  const trimmed = rawKey.replace(CONTROL_CHARS_RE, '').trim();
  if (!trimmed || trimmed.toLowerCase() === 'slide_owner') return true;
  const compact = trimmed.replace(/[_.:-]/gu, '').toLowerCase();
  if (COMPACT_SENSITIVE_CORE_RE.test(compact) || COMPACT_SENSITIVE_LABEL_EXTRA_RE.test(compact)) return true;
  const tokens = tokenizeKeyName(trimmed);
  return tokens.some((tok) => SENSITIVE_KV_TOKENS.has(tok) || SENSITIVE_LABEL_EXTRA_TOKENS.has(tok)) || tokens.includes('key');
}

function sanitizeUrlToken(val: string): string {
  const cleaned = val.replace(SCHEME_USERINFO_RE, '://').replace(JDBC_USERINFO_RE, '$1');
  const cutIdx = cleaned.search(/[?#;]/u);
  return cutIdx >= 0 ? cleaned.slice(0, cutIdx) : cleaned;
}

const stripUserinfo = (text: string): string => text
  .replace(URL_TOKEN_RE, sanitizeUrlToken)
  .replace(SCHEME_USERINFO_RE, '://')
  .replace(JDBC_USERINFO_RE, '$1')
  .replace(BARE_USERINFO_RE, '');

function redactSemicolonSegments(text: string): string {
  if (!text.includes(';') || !text.includes('=')) return text;
  return text.split(';').map((segment) => {
    const match = /^(\s*)([a-zA-Z0-9_.:-]{1,64})(\s*=\s*)(.+)$/u.exec(segment);
    if (!match || !isSensitiveKvKey(match[2]) || match[4].trim() === '[REDACTED]') return segment;
    return `${match[1]}${match[2]}${match[3]}[REDACTED]`;
  }).join(';');
}

/**
 * Deny-by-default text sanitizer for Tier 2 user-visible fields (`name`, `labels[].value`,
 * alert names, text metric cells): strips control chars, URL/JDBC/bare userinfo and query tails,
 * and redacts JSON, ODBC `;`-delimited, KV secrets, Basic auth, bare JWTs, and sensitive text.
 */
export function sanitizeTier2DisplayText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  let text = raw.replace(CONTROL_CHARS_RE, '').trim();
  if (!text) return '';
  text = stripUserinfo(text)
    .replace(RELATIVE_PATH_QUERY_RE, '$1')
    .replace(BASIC_AUTH_RE, '$1[REDACTED]')
    .replace(BARE_JWT_RE, '[REDACTED]');
  text = redactSemicolonSegments(redactJsonSensitiveValues(text, SENSITIVE_KV_KEY_MATCHER))
    .replace(KV_PAIR_RE, (full, prefix: string, key: string, sep: string, val: string) => {
      if (!isSensitiveKvKey(key) || val === '[REDACTED]' || val === '"[REDACTED]"' || val === "'[REDACTED]'") return full;
      const q = val.startsWith('"') && val.endsWith('"') ? '"' : val.startsWith("'") && val.endsWith("'") ? "'" : '';
      return `${prefix}${key}${sep}${q}[REDACTED]${q}`;
    });
  text = redactSensitiveText(text).trim();
  return text.length > maxLen ? text.slice(0, maxLen) : text;
}

/** Stricter deny-by-default sanitizer for `monitor.instance`: strips userinfo and truncates at `?`, `#`, or `;`. */
export function sanitizeTier2Instance(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.replace(CONTROL_CHARS_RE, '').trim();
  if (!trimmed) return '';
  const text = stripUserinfo(trimmed);
  const cutIdx = text.search(/[?#;]/u);
  return sanitizeTier2DisplayText(cutIdx >= 0 ? text.slice(0, cutIdx) : text, maxLen);
}
