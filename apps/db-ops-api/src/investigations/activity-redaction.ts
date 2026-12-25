import { redactJsonSensitiveValues } from '@slide/agent-core/tool-stream';
import { redactSensitiveText } from '../security/log-redaction.js';

const DEFAULT_MAX_LEN = 64;
const URL_TOKEN_RE = /(?:jdbc:[a-z0-9+.-]+:(?:[a-z0-9+.-]+:)?(?:\/\/)?|[a-z][a-z0-9+.-]*:\/\/)[^\s"'<>]+/gi;
const JDBC_USERINFO_RE = /(jdbc:[a-z0-9+.-]+:(?:[a-z0-9+.-]+:)?)(?!\/\/)([^\s:@][^?\s#]*\/[^?\s#]*|[^\s:@][^?\s#]*:[^?\s#]+)@/gi;
const BARE_USERINFO_RE = /(?:^|(?<=[\s=,('";]))(?!jdbc:)(?:[^\s/@=,("']*):(?:[^\s/,)"']*)@(?=[a-zA-Z0-9[(])/gi;
const ORACLE_SLASH_USERINFO_RE = /(?:^|(?<=[\s=,('";]))(?!https?:)(?:[A-Za-z0-9_.$#-]{1,64})\/[^\s/,"'<>]+@(?=[a-zA-Z0-9[(])/gi;
const RELATIVE_PATH_QUERY_RE = /(\/[^\s"'<>?#]*)\?[^\s"'<>#]+/g;
const BEARER_AUTH_RE = /\bBearer\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&"'}\]`]+)/gi;
const BASIC_AUTH_RE = /\bBasic\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[A-Za-z0-9+/=._%-]{4,})/gi;
const BARE_JWT_RE = /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]{4,})?\b/g;
const COMPACT_SENSITIVE_KEY_RE = /password|passwd|passphrase|credential|secret|token|apikey|accesskey|privatekey|secretkey|clientsecret|subscriptionkey|subscription|authorization|cookie|community|webhook|connectionstring|connstr|bearer|sessionid|sessionkey|signature/i;
const SENSITIVE_KEY_TOKENS = new Set(['pwd', 'pass', 'jwt', 'dsn', 'auth', 'sig', 'cert', 'bearer', 'salt', 'hash']);
const BENIGN_KEY_SUFFIX_TOKENS = new Set(['name', 'count', 'size', 'space', 'type', 'ttl', 'hits', 'misses', 'evicted', 'expired']);
const QUOTED_JSON_KV_RE = /(\\?)(["'])([a-zA-Z0-9_.:%-]{1,64})\1\2(\s*:\s*)(\\"(?:\\\\|\\[^"\\]|[^"\\])*(?:\\"|$)|\\'(?:\\\\|\\[^'\\]|[^'\\])*(?:\\'|$)|"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|\[REDACTED\]|[^\s,}\]]+)/g;
const KV_PAIR_RE = /(?<=^|[\s,&({;?[#\/|)\]]|%26|%3[bB])([a-zA-Z0-9_.:%-]{1,64})(\s*(?:[=:]|%3[dDaA])\s*)((?:(?:Bearer|Basic)\s+)?(?:"(?:\\.|[^"\\])*"|"(?:\\.|[^"\\])*$|'(?:\\.|[^'\\])*'|'(?:\\.|[^'\\])*'$|\[REDACTED\]|(?:(?!%26|%3[bB])[^\s&#;,\]}"'])+))/gi;

function stripControlChars(value: string): string {
  let out = '', inControl = false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) { if (!inControl) { out += ' '; inControl = true; } }
    else { out += value[i]; inControl = false; }
  }
  return out.trim();
}

export function isSensitiveDiagnosticKey(rawKey: string): boolean {
  const decoded = rawKey.replace(/%2d/gi, '-').replace(/%5f/gi, '_').replace(/%2e/gi, '.').replace(/%3a/gi, ':');
  const compact = decoded.replace(/[_.:-]/g, '').toLowerCase();
  if (!compact) return false;
  if (COMPACT_SENSITIVE_KEY_RE.test(compact)) return true;
  const tokens = decoded.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (tokens.some(t => SENSITIVE_KEY_TOKENS.has(t))) return true;
  return tokens.includes('key') && !(tokens.length > 1 && BENIGN_KEY_SUFFIX_TOKENS.has(tokens[tokens.length - 1]!));
}

const SENSITIVE_KEY_MATCHER = { test: (key: string) => isSensitiveDiagnosticKey(key) } as unknown as RegExp;

function sanitizeUrlToken(token: string): string {
  const schemeEnd = token.indexOf('://');
  if (schemeEnd >= 0) {
    const scheme = token.slice(0, schemeEnd + 3), rest = token.slice(schemeEnd + 3), slashIdx = rest.indexOf('/');
    const authority = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest, pathAndTail = slashIdx >= 0 ? rest.slice(slashIdx) : '';
    const lastAt = authority.lastIndexOf('@');
    let cleanAuthority = authority;
    if (lastAt >= 0) {
      const beforeAt = authority.slice(0, lastAt), qIdx = beforeAt.indexOf('?'), cIdx = beforeAt.indexOf(':');
      cleanAuthority = qIdx >= 0 && (cIdx < 0 || qIdx < cIdx) ? authority.slice(0, qIdx) : `[REDACTED]@${authority.slice(lastAt + 1)}`;
    }
    const combined = `${scheme}${cleanAuthority}${pathAndTail}`, cutIdx = combined.search(/[?#;]/);
    return cutIdx >= 0 ? combined.slice(0, cutIdx) : combined;
  }
  const cleaned = token.replace(JDBC_USERINFO_RE, '$1[REDACTED]@'), cutIdx = cleaned.search(/[?#;]/);
  return cutIdx >= 0 ? cleaned.slice(0, cutIdx) : cleaned;
}

function redactSemicolonSegments(text: string): string {
  if (!text.includes(';') || !text.includes('=')) return text;
  return text.split(';').map(seg => {
    for (const m of seg.matchAll(/(?:^|[\s,])([a-zA-Z0-9_.:%-]{1,64})(\s*=\s*)/g)) {
      if (!isSensitiveDiagnosticKey(m[1]!)) continue;
      const start = (m.index ?? 0) + m[0].length, val = seg.slice(start);
      if (!val || val.trim() === '[REDACTED]') return seg;
      return `${seg.slice(0, start)}[REDACTED]`;
    }
    return seg;
  }).join(';');
}

export function sanitizeDiagnosticText(raw: unknown, maxLen = DEFAULT_MAX_LEN): string | null {
  if (typeof raw !== 'string') return null;
  let text = stripControlChars(raw);
  if (!text) return null;
  text = text.replace(URL_TOKEN_RE, sanitizeUrlToken)
    .replace(JDBC_USERINFO_RE, '$1[REDACTED]@')
    .replace(ORACLE_SLASH_USERINFO_RE, '[REDACTED]@')
    .replace(BARE_USERINFO_RE, '[REDACTED]@')
    .replace(RELATIVE_PATH_QUERY_RE, '$1')
    .replace(BEARER_AUTH_RE, '[REDACTED]')
    .replace(BASIC_AUTH_RE, '[REDACTED]')
    .replace(BARE_JWT_RE, '[REDACTED]');
  text = redactJsonSensitiveValues(text, SENSITIVE_KEY_MATCHER);
  text = text.replace(QUOTED_JSON_KV_RE, (full, esc: string, quote: string, key: string, sep: string, val: string) => {
    if (!isSensitiveDiagnosticKey(key) || ['[REDACTED]', `${esc}"[REDACTED]${esc}"`, `${esc}'[REDACTED]${esc}'`, '"[REDACTED]"', "'[REDACTED]'"].includes(val)) return full;
    const prefix = `${esc}${quote}${key}${esc}${quote}${sep}`;
    return val.startsWith('\\"') ? `${prefix}\\"[REDACTED]\\"` : val.startsWith("\\'") ? `${prefix}\\'[REDACTED]\\'` : val.startsWith('"') ? `${prefix}"[REDACTED]"` : val.startsWith("'") ? `${prefix}'[REDACTED]'` : `${prefix}[REDACTED]`;
  });
  text = redactSemicolonSegments(text).replace(KV_PAIR_RE, (full, key: string, sep: string, val: string) => {
    if (!isSensitiveDiagnosticKey(key) || ['[REDACTED]', '"[REDACTED]"', "'[REDACTED]'"].includes(val)) return full;
    return `${key}${sep}${val.startsWith('"') ? '"[REDACTED]"' : val.startsWith("'") ? "'[REDACTED]'" : '[REDACTED]'}`;
  });
  const redacted = redactSensitiveText(text).trim();
  if (!redacted) return null;
  const max = Number.isFinite(maxLen) ? Math.max(4, Math.floor(maxLen)) : DEFAULT_MAX_LEN;
  return redacted.length > max ? `${redacted.slice(0, max - 3)}...` : redacted;
}
