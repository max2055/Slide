/**
 * Shared plaintext-credential parameter guard for Agent tools.
 *
 * Used by both runtime tool handlers (`rejectPlaintextCredentialArgs`) and
 * the CI full-catalog JSON Schema guard (`credential-bound-tools.test.ts`) so
 * static and runtime boundaries cannot drift apart.
 */

import type { AnyAgentTool, ToolResult } from './types.js';

/**
 * Minimal explicit allowlist for verified non-secret metadata fields across
 * the platform tool catalog. Every other credential-like name fails closed.
 */
export const ALLOWED_NON_SECRET_METADATA_FIELDS: ReadonlySet<string> = new Set([
  'credential_ref',
  'snmp_port',
  'ssh_port',
  'ssh_trust_mode',
]);

// Short tokens stay exact-token matched to avoid false positives;
// unambiguous roots match as substrings so concatenated lowercase forms like
// `authsecret`, `dbpassword`, `privpassphrase`, `privkey`, `snmpcommunity`,
// `sshkey`, `connstr` fail closed.
const FORBIDDEN_SHORT_CREDENTIAL_TOKENS = new Set([
  'pwd',
  'pass',
  'jwt',
  'pem',
  'dsn',
  'bearer',
  'p12',
  'pfx',
]);

const FORBIDDEN_CREDENTIAL_SUBSTRING_PATTERN =
  /(?:password|passwd|secret|token|passphrase|credential|community|authorization|cookie|snmp|ssh|private_?key|priv_?key|api_?key|access_?key|secret_?key|auth_?key|subscription_?key|signing_?key|master_?key|enc(?:ryption)?_?key|connection_?(?:string|str|uri|url)|conn_?(?:str|uri|url)|jdbc_?url)/;

/** Returns true only when the tool explicitly declares `credential_ref` in its parameter schema. */
export function toolAcceptsCredentialRef(tool: Pick<AnyAgentTool, 'parameters'>): boolean {
  const properties = tool.parameters?.properties;
  return Boolean(properties && Object.prototype.hasOwnProperty.call(properties, 'credential_ref'));
}

export interface CredentialFieldCheckOptions {
  /**
   * Whether `credential_ref` is permitted for this check.
   * Defaults to `true` (for schema-wide scans and tools that consume single-use
   * server-issued credential references). Set to `false` on tools that must not
   * accept even `credential_ref` (e.g. network-device CRUD, deletes, probes).
   */
  allowCredentialRef?: boolean;
}

export function normalizeCredentialFieldTokens(rawKey: string): { underscore: string; tokens: string[] } {
  const splitCamel = rawKey
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();
  const tokens = splitCamel.split(/[^a-z0-9]+/).filter(Boolean);
  return { underscore: tokens.join('_'), tokens };
}

export function isForbiddenCredentialFieldName(
  rawKey: string,
  options: CredentialFieldCheckOptions = {},
): boolean {
  const { underscore, tokens } = normalizeCredentialFieldTokens(rawKey);
  if (!underscore) return false;
  if (underscore === 'credential_ref') {
    return options.allowCredentialRef === false;
  }
  if (ALLOWED_NON_SECRET_METADATA_FIELDS.has(underscore)) return false;
  if (tokens.some((token) => FORBIDDEN_SHORT_CREDENTIAL_TOKENS.has(token))) return true;
  return FORBIDDEN_CREDENTIAL_SUBSTRING_PATTERN.test(underscore);
}

/**
 * Recursively scans runtime tool arguments (objects and nested arrays) for any
 * forbidden credential-like key. Returns offending property paths only — never
 * argument values.
 */
export function findPlaintextCredentialArgViolations(
  value: unknown,
  options: CredentialFieldCheckOptions = {},
  prefix = '',
  seen = new WeakSet<object>(),
): string[] {
  if (!value || typeof value !== 'object') return [];
  if (seen.has(value)) return [];
  seen.add(value);

  const violations: string[] = [];
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      violations.push(
        ...findPlaintextCredentialArgViolations(item, options, `${prefix}[${index}]`, seen),
      );
    });
    return violations;
  }

  for (const key of Object.keys(value as Record<string, unknown>)) {
    const nextPath = prefix ? `${prefix}.${key}` : key;
    if (isForbiddenCredentialFieldName(key, options)) {
      violations.push(nextPath);
    }
    violations.push(
      ...findPlaintextCredentialArgViolations(
        (value as Record<string, unknown>)[key],
        options,
        nextPath,
        seen,
      ),
    );
  }
  return violations;
}

export function rejectPlaintextCredentialArgs(
  args: Record<string, unknown>,
  options: CredentialFieldCheckOptions & {
    message?: string;
    nextActions?: string[];
  } = {},
): ToolResult | null {
  const violations = findPlaintextCredentialArgViolations(args, {
    allowCredentialRef: options.allowCredentialRef,
  });
  if (violations.length === 0) return null;
  const allowRef = options.allowCredentialRef !== false;
  return {
    success: false,
    status: 'error',
    error: options.message ?? '禁止向 Agent Tool 传递明文凭据',
    errorCode: 'PLAINTEXT_CREDENTIAL_DENIED',
    details: { forbiddenFields: violations },
    next_actions: options.nextActions ?? (allowRef
      ? ['通过 POST /api/agent/credentials 签发短期单次 credential_ref 后重试']
      : ['请勿通过 Agent 传递凭据参数，凭据请在 Slide 对应资源页面维护']),
  };
}
