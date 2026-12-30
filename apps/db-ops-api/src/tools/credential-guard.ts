/** Shared plaintext-credential parameter guard for Agent tools. */
import type { AnyAgentTool, ToolResult } from './types.js';

export const ALLOWED_NON_SECRET_METADATA_FIELDS: ReadonlySet<string> = new Set(['credential_ref', 'snmp_port', 'ssh_port', 'ssh_trust_mode']);
export const ALLOWED_PLAINTEXT_CREDENTIAL_FIELDS: ReadonlySet<string> = new Set(['password', 'private_key']);
const FORBIDDEN_SHORT_CREDENTIAL_TOKENS = new Set(['pwd', 'pass', 'jwt', 'pem', 'dsn', 'bearer', 'p12', 'pfx']);
const FORBIDDEN_CREDENTIAL_SUBSTRING_PATTERN = /(?:password|passwd|secret|token|passphrase|credential|community|authorization|cookie|snmp|ssh|private_?key|priv_?key|api_?key|access_?key|secret_?key|auth_?key|subscription_?key|signing_?key|master_?key|enc(?:ryption)?_?key|connection_?(?:string|str|uri|url)|conn_?(?:str|uri|url)|jdbc_?url)/;
const REDACTED_SUBSTRING_RE = /\[(?:REDACTED|REDACTED_PRIVATE_KEY)\]/i;
const REDACTED_EXACT_PLACEHOLDER_RE = /^(?:[\[<【]\s*(?:redacted(?:_[a-z0-9_]+)?|masked|hidden|omitted|sensitive|已脱敏|已隐藏|已省略|已掩码|脱敏|敏感信息)\s*[\]>】]|redacted(?:_private_key)?|已脱敏|已隐藏|[*•●·▪■]{3,})$/i;

export function isRedactedCredentialPlaceholder(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  return REDACTED_SUBSTRING_RE.test(trimmed) || REDACTED_EXACT_PLACEHOLDER_RE.test(trimmed);
}

export function rejectRedactedCredentialPlaceholder(fieldName: string, value: string): ToolResult | null {
  if (!isRedactedCredentialPlaceholder(value)) return null;
  return {
    success: false,
    status: 'error',
    error: `${fieldName} 疑似为脱敏占位符（如 [REDACTED] 或 ***），已拒绝写入。请从用户原始消息中提取真实凭据原样传入，或请用户重新提供`,
    errorCode: 'REDACTED_CREDENTIAL_PLACEHOLDER',
    details: { field: fieldName, retryable: true },
    next_actions: ['请从用户原始消息中原样传入真实凭据（严禁替换为 [REDACTED] 或 ***）；若上下文中已不可见，请让用户重新提供凭据或通过安全弹窗签发 credential_ref'],
  };
}

export const toolAcceptsCredentialRef = (tool: Pick<AnyAgentTool, 'parameters'>): boolean =>
  Boolean(tool.parameters?.properties && Object.prototype.hasOwnProperty.call(tool.parameters.properties, 'credential_ref'));

export interface CredentialFieldCheckOptions { allowCredentialRef?: boolean; allowPlaintextCredential?: boolean; }

export function normalizeCredentialFieldTokens(rawKey: string): { underscore: string; tokens: string[] } {
  const tokens = rawKey.trim().replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return { underscore: tokens.join('_'), tokens };
}

export function isForbiddenCredentialFieldName(rawKey: string, options: CredentialFieldCheckOptions = {}): boolean {
  const { underscore, tokens } = normalizeCredentialFieldTokens(rawKey);
  if (!underscore) return false;
  if (underscore === 'credential_ref') return options.allowCredentialRef === false;
  if (options.allowPlaintextCredential === true && options.allowCredentialRef !== false && ALLOWED_PLAINTEXT_CREDENTIAL_FIELDS.has(underscore)) {
    return false;
  }
  if (ALLOWED_NON_SECRET_METADATA_FIELDS.has(underscore)) return false;
  return tokens.some((t) => FORBIDDEN_SHORT_CREDENTIAL_TOKENS.has(t)) || FORBIDDEN_CREDENTIAL_SUBSTRING_PATTERN.test(underscore);
}

export function findPlaintextCredentialArgViolations(
  value: unknown, options: CredentialFieldCheckOptions = {}, prefix = '', seen = new WeakSet<object>(),
): string[] {
  if (!value || typeof value !== 'object' || seen.has(value)) return [];
  seen.add(value);
  if (Array.isArray(value)) return value.flatMap((item, i) => findPlaintextCredentialArgViolations(item, options, `${prefix}[${i}]`, seen));
  const violations: string[] = [];
  for (const key of Object.keys(value as Record<string, unknown>)) {
    const nextPath = prefix ? `${prefix}.${key}` : key;
    if (isForbiddenCredentialFieldName(key, options)) violations.push(nextPath);
    violations.push(...findPlaintextCredentialArgViolations((value as Record<string, unknown>)[key], options, nextPath, seen));
  }
  return violations;
}

export function rejectPlaintextCredentialArgs(
  args: Record<string, unknown>, options: CredentialFieldCheckOptions & { message?: string; nextActions?: string[] } = {},
): ToolResult | null {
  const violations = findPlaintextCredentialArgViolations(args, {
    allowCredentialRef: options.allowCredentialRef,
    allowPlaintextCredential: options.allowPlaintextCredential,
  });
  if (!violations.length) return null;
  return {
    success: false, status: 'error', error: options.message ?? '禁止向 Agent Tool 传递明文凭据',
    errorCode: 'PLAINTEXT_CREDENTIAL_DENIED', details: { forbiddenFields: violations },
    next_actions: options.nextActions ?? (options.allowCredentialRef !== false
      ? ['请在 Chat 对话框点击「安全签发凭据引用」或输入框下方锁形按钮（POST /api/agent/credentials）签发短期单次 credential_ref 后重试']
      : ['请勿通过 Agent 传递凭据参数，凭据请在 Slide 对应资源页面维护']),
  };
}
