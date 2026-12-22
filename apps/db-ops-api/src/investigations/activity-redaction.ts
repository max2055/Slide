import { redactJsonSensitiveValues } from '@slide/agent-core/tool-stream';
import { redactSensitiveText } from '../security/log-redaction.js';

const DEFAULT_MAX_LEN = 64;

const URL_TOKEN_RE = /(?:jdbc:[a-z0-9+.-]+:(?:[a-z0-9+.-]+:)?(?:\/\/)?|[a-z][a-z0-9+.-]*:\/\/)[^\s"'<>]+/gi;
const JDBC_USERINFO_RE = /(jdbc:[a-z0-9+.-]+:(?:[a-z0-9+.-]+:)?)(?!\/\/)([^\s:@][^?\s#]*\/[^?\s#]*|[^\s:@][^?\s#]*:[^?\s#]+)@/gi;
// Bare `user:password@host` or `user:password@(TNS)` — only exclude `jdbc:` (which is handled above without `//`).
// Scheme URLs (`https://...`) never match because `/` is disallowed in the secret segment.
const BARE_USERINFO_RE = /(?:^|(?<=[\s=,('";]))(?!jdbc:)(?:[^\s/@=,("']*):(?:[^\s/,)"']*)@(?=[a-zA-Z0-9[(])/gi;
// Oracle / OCI native `user/password@host` or `user/password@(DESCRIPTION=...)` (linear O(n), handles `@` inside password greedily).
const ORACLE_SLASH_USERINFO_RE = /(?:^|(?<=[\s=,('";]))(?!https?:)(?:[A-Za-z0-9_.$#-]{1,64})\/[^\s/,"'<>]+@(?=[a-zA-Z0-9[(])/gi;
const RELATIVE_PATH_QUERY_RE = /(\/[^\s"'<>?#]*)\?[^\s"'<>#]+/g;
const BEARER_AUTH_RE = /\bBearer\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&"'}\]`]+)/gi;
const BASIC_AUTH_RE = /\bBasic\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[A-Za-z0-9+/=._%-]{4,})/gi;
const BARE_JWT_RE = /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]{4,})?\b/g;
const COMPACT_SENSITIVE_KEY_RE = /password|passwd|passphrase|credential|secret|token|apikey|accesskey|privatekey|secretkey|clientsecret|subscriptionkey|subscription|authorization|cookie|community|webhook|connectionstring|connstr|bearer|sessionid|sessionkey|signature/i;
const SENSITIVE_KEY_TOKENS = new Set(['pwd', 'pass', 'jwt', 'dsn', 'auth', 'sig', 'cert', 'bearer', 'salt', 'hash']);
const BENIGN_KEY_SUFFIX_TOKENS = new Set(['name', 'count', 'size', 'space', 'type', 'ttl', 'hits', 'misses', 'evicted', 'expired']);
// Handles both standard JSON (`"key":"val"`) and escaped-quote JSON (`\"key\":\"val\"`) in linear O(n) time without consuming closing `\"` / `\'`.
const QUOTED_JSON_KV_RE = /(\\?)(["'])([a-zA-Z0-9_.:%-]{1,64})\1\2(\s*:\s*)(\\"(?:\\\\|\\[^"\\]|[^"\\])*(?:\\"|$)|\\'(?:\\\\|\\[^'\\]|[^'\\])*(?:\\'|$)|"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|\[REDACTED\]|[^\s,}\]]+)/g;
// Lookbehind delimiter prevents non-sensitive `a=1%26password%3Dsec` from swallowing the next sensitive pair.
const KV_PAIR_RE = /(?<=^|[\s,&({;?[#\/|)\]]|%26|%3[bB])([a-zA-Z0-9_.:%-]{1,64})(\s*(?:[=:]|%3[dDaA])\s*)((?:(?:Bearer|Basic)\s+)?(?:"(?:\\.|[^"\\])*"|"(?:\\.|[^"\\])*$|'(?:\\.|[^'\\])*'|'(?:\\.|[^'\\])*'$|\[REDACTED\]|(?:(?!%26|%3[bB])[^\s&#;,\]}"'])+))/gi;

function stripControlChars(value: string): string {
  let out = '';
  let inControl = false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      if (!inControl) {
        out += ' ';
        inControl = true;
      }
    } else {
      out += value[i];
      inControl = false;
    }
  }
  return out.trim();
}

export function isSensitiveDiagnosticKey(rawKey: string): boolean {
  const decoded = rawKey
    .replace(/%2d/gi, '-')
    .replace(/%5f/gi, '_')
    .replace(/%2e/gi, '.')
    .replace(/%3a/gi, ':');
  const compact = decoded.replace(/[_.:-]/g, '').toLowerCase();
  if (!compact) return false;
  if (COMPACT_SENSITIVE_KEY_RE.test(compact)) return true;
  const tokens = decoded
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (tokens.some((tok) => SENSITIVE_KEY_TOKENS.has(tok))) return true;
  if (!tokens.includes('key')) return false;
  return !(tokens.length > 1 && BENIGN_KEY_SUFFIX_TOKENS.has(tokens[tokens.length - 1]!));
}

const SENSITIVE_KEY_MATCHER = { test: (key: string) => isSensitiveDiagnosticKey(key) } as unknown as RegExp;

function sanitizeUrlToken(token: string): string {
  const schemeEnd = token.indexOf('://');
  if (schemeEnd >= 0) {
    const scheme = token.slice(0, schemeEnd + 3);
    const rest = token.slice(schemeEnd + 3);
    const slashIdx = rest.indexOf('/');
    const authority = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
    const pathAndTail = slashIdx >= 0 ? rest.slice(slashIdx) : '';
    const lastAt = authority.lastIndexOf('@');
    let cleanAuthority = authority;
    if (lastAt >= 0) {
      const beforeAt = authority.slice(0, lastAt);
      const queryIdx = beforeAt.indexOf('?');
      const colonIdx = beforeAt.indexOf(':');
      if (queryIdx >= 0 && (colonIdx < 0 || queryIdx < colonIdx)) {
        cleanAuthority = authority.slice(0, queryIdx);
      } else {
        cleanAuthority = `[REDACTED]@${authority.slice(lastAt + 1)}`;
      }
    }
    const combined = `${scheme}${cleanAuthority}${pathAndTail}`;
    const cutIdx = combined.search(/[?#;]/);
    return cutIdx >= 0 ? combined.slice(0, cutIdx) : combined;
  }
  const cleaned = token.replace(JDBC_USERINFO_RE, '$1[REDACTED]@');
  const cutIdx = cleaned.search(/[?#;]/);
  return cutIdx >= 0 ? cleaned.slice(0, cutIdx) : cleaned;
}

function redactSemicolonSegments(text: string): string {
  if (!text.includes(';') || !text.includes('=')) return text;
  return text
    .split(';')
    .map((segment) => {
      // Scan all key= occurrences inside each semicolon-delimited segment so leading labels
      // or non-sensitive pairs (e.g. `app=erp pwd=my secret pass;User=app`) still redact to `;`.
      const kvRe = /(?:^|[\s,])([a-zA-Z0-9_.:%-]{1,64})(\s*=\s*)/g;
      for (const match of segment.matchAll(kvRe)) {
        const key = match[1]!;
        if (!isSensitiveDiagnosticKey(key)) continue;
        const valueStart = (match.index ?? 0) + match[0].length;
        const value = segment.slice(valueStart);
        if (!value || value.trim() === '[REDACTED]') return segment;
        return `${segment.slice(0, valueStart)}[REDACTED]`;
      }
      return segment;
    })
    .join(';');
}

/**
 * Shared multi-layer redactor for untrusted diagnostic metadata strings returned
 * by live ops investigation tools (application_name, Oracle module/program/action,
 * Dameng appname/clnt_host, Linux journal/service text, SNMP sysDescr/ifAlias).
 */
export function sanitizeDiagnosticText(raw: unknown, maxLen = DEFAULT_MAX_LEN): string | null {
  if (typeof raw !== 'string') return null;
  let text = stripControlChars(raw);
  if (!text) return null;

  // 1. Scrub URL/JDBC/bare colon & Oracle slash userinfo (greedy across `@` in password) and strip `?query`/`#fragment`/`;attr` tails
  text = text.replace(URL_TOKEN_RE, (token) => sanitizeUrlToken(token));
  text = text.replace(JDBC_USERINFO_RE, '$1[REDACTED]@');
  text = text.replace(ORACLE_SLASH_USERINFO_RE, '[REDACTED]@');
  text = text.replace(BARE_USERINFO_RE, '[REDACTED]@');
  text = text.replace(RELATIVE_PATH_QUERY_RE, '$1');

  // 2. Scrub Bearer/Basic auth schemes and bare JWTs BEFORE generic KV redaction so scheme prefixes cannot mask tokens
  text = text.replace(BEARER_AUTH_RE, '[REDACTED]');
  text = text.replace(BASIC_AUTH_RE, '[REDACTED]');
  text = text.replace(BARE_JWT_RE, '[REDACTED]');

  // 3. Scrub JSON key-values (full, embedded/truncated, and escaped-quote JSON) and semicolon-delimited connection string attributes
  text = redactJsonSensitiveValues(text, SENSITIVE_KEY_MATCHER);
  text = text.replace(QUOTED_JSON_KV_RE, (full, esc: string, quote: string, key: string, sep: string, val: string) => {
    if (!isSensitiveDiagnosticKey(key)) return full;
    if (val === '[REDACTED]' || val === `${esc}"[REDACTED]${esc}"` || val === `${esc}'[REDACTED]${esc}'` || val === '"[REDACTED]"' || val === "'[REDACTED]'") return full;
    if (val.startsWith('\\"')) return `${esc}${quote}${key}${esc}${quote}${sep}\\"[REDACTED]\\"`;
    if (val.startsWith("\\'")) return `${esc}${quote}${key}${esc}${quote}${sep}\\'[REDACTED]\\'`;
    if (val.startsWith('"')) return `${esc}${quote}${key}${esc}${quote}${sep}"[REDACTED]"`;
    if (val.startsWith("'")) return `${esc}${quote}${key}${esc}${quote}${sep}'[REDACTED]'`;
    return `${esc}${quote}${key}${esc}${quote}${sep}[REDACTED]`;
  });
  text = redactSemicolonSegments(text);

  // 4. Scrub sensitive key-value pairs across `&`, `#`, `/`, `|`, `%26`, `%3B`, percent-encoded keys/separators, and quoted values
  text = text.replace(KV_PAIR_RE, (full, key: string, sep: string, val: string) => {
    if (!isSensitiveDiagnosticKey(key)) return full;
    if (val === '[REDACTED]' || val === '"[REDACTED]"' || val === "'[REDACTED]'") return full;
    if (val.startsWith('"')) return `${key}${sep}"[REDACTED]"`;
    if (val.startsWith("'")) return `${key}${sep}'[REDACTED]'`;
    return `${key}${sep}[REDACTED]`;
  });

  // 5. Final defense-in-depth text redaction before bounded truncation
  const redacted = redactSensitiveText(text).trim();
  if (!redacted) return null;
  const boundedMax = Number.isFinite(maxLen) ? Math.max(4, Math.floor(maxLen)) : DEFAULT_MAX_LEN;
  return redacted.length > boundedMax
    ? `${redacted.slice(0, boundedMax - 3)}...`
    : redacted;
}
