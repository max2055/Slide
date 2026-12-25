import { ActorAuthenticationError } from '../auth/actor-context.js';
import { CredentialRotationRequiredError } from '../credential-rotation.js';
import { PlatformUnavailableError } from '../lifecycle/platform-unavailable.js';
import { formatOracleConnectionError, isOracleClientError } from '../oracle-client.js';
import { DatabaseTargetPolicyError, type DatabaseTargetReason } from '../security/database-target-policy.js';
import type { ToolResult } from '../tools/types.js';

export type ActivityDbType = 'mysql' | 'postgresql' | 'oracle' | 'dameng';
export type ActivityToolName = 'read_mysql_activity' | 'read_postgres_activity' | 'read_oracle_activity' | 'read_dameng_activity';
export type ActivityFailureCategory =
  | 'aborted' | 'credential_rotation_required' | 'instance_removed' | 'actor_auth_failed'
  | 'platform_unavailable' | 'target_policy_denied' | 'driver_unavailable'
  | 'view_or_privilege_unavailable' | 'timeout' | 'network_unreachable' | 'db_auth_failed' | 'unknown';

export interface ActivityFailureContext {
  toolName: ActivityToolName; dbType: ActivityDbType; instanceId: number; investigationId?: string; signal?: AbortSignal;
}
export interface ActivityFailureDetails extends Record<string, unknown> {
  category: ActivityFailureCategory; dbType: ActivityDbType; reasonCode?: string;
}
export interface ClassifiedActivityFailureResult extends ToolResult<never> {
  success: false; errorCode: string; error: string; details: ActivityFailureDetails;
}

export const MANAGED_ACTIVITY_TARGET_POLICY_OPTIONS = Object.freeze({ allowManagedLoopback: true, allowManagedPort: true });

const DATABASE_TARGET_REASONS = new Set<DatabaseTargetReason>([
  'DB_TARGET_INVALID_HOST', 'DB_TARGET_INVALID_PORT', 'DB_TARGET_PORT_DENIED',
  'DB_TARGET_DNS_FAILED', 'DB_TARGET_ADDRESS_DENIED', 'DB_TARGET_POLICY_NOT_CONFIGURED',
]);
const SAFE_GENERIC_ERROR_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE',
  'ECONNABORTED', 'ENETDOWN', 'EHOSTDOWN', 'ABORT_ERR', 'MODULE_NOT_FOUND', 'ERR_MODULE_NOT_FOUND', 'ERR_DLOPEN_FAILED',
  'QUERY_TIMEOUT', 'CONNECT_TIMEOUT', 'CREDENTIAL_ROTATION_REQUIRED', 'PLATFORM_UNAVAILABLE',
  'PROTOCOL_SEQUENCE_TIMEOUT', 'PROTOCOL_CONNECTION_LOST', 'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR',
  'ORACLE_LEGACY_SERVER_REQUIRES_THICK_MODE', 'ORACLE_THICK_MODE_UNAVAILABLE', 'ORACLE_DRIVER_MODE_INVALID',
  'ORACLE_CONNECT_TIMEOUT', 'ORACLE_QUERY_TIMEOUT', 'ORACLE_READONLY_TX_TIMEOUT',
  'DAMENG_CONNECT_TIMEOUT', 'DAMENG_QUERY_TIMEOUT', 'DAMENG_READONLY_TX_TIMEOUT',
]);
const ENGINE_LABELS: Record<ActivityDbType, string> = { mysql: 'MySQL', postgresql: 'PostgreSQL', oracle: 'Oracle', dameng: '达梦' };
const ENGINE_FALLBACK_CODES: Record<ActivityDbType, string> = {
  mysql: 'MYSQL_INVESTIGATION_UNAVAILABLE', postgresql: 'POSTGRES_INVESTIGATION_UNAVAILABLE',
  oracle: 'ORACLE_INVESTIGATION_UNAVAILABLE', dameng: 'DAMENG_INVESTIGATION_UNAVAILABLE',
};
const ENGINE_VIEW_MESSAGES: Record<ActivityDbType, string> = {
  mysql: 'MySQL 现场诊断视图（如 performance_schema）不可用或账号缺少只读查询权限，非登录认证失败',
  postgresql: 'PostgreSQL 现场诊断视图（如 pg_stat_activity）不可用或账号缺少只读查询权限，非登录认证失败',
  oracle: 'Oracle 动态性能视图（如 V$SESSION）不可用或账号缺少只读查询权限，非登录认证失败',
  dameng: '达梦动态性能视图（如 V$SESSIONS）不可用或账号缺少只读查询权限，非登录认证失败',
};
const TARGET_POLICY_MESSAGES: Record<DatabaseTargetReason, string> = {
  DB_TARGET_INVALID_HOST: '目标数据库主机名不符合安全访问策略（生产环境禁止 localhost 等受限主机名），非认证失败',
  DB_TARGET_INVALID_PORT: '目标数据库端口无效，不符合安全访问策略，非认证失败',
  DB_TARGET_PORT_DENIED: '目标数据库端口被安全访问策略拒绝，非认证失败',
  DB_TARGET_DNS_FAILED: '目标数据库主机 DNS 解析失败，无法通过目标安全策略校验，非认证失败',
  DB_TARGET_ADDRESS_DENIED: '目标数据库地址被安全访问策略拒绝（禁止链路本地/元数据地址，且生产环境禁止回环地址），非认证失败',
  DB_TARGET_POLICY_NOT_CONFIGURED: '目标数据库安全策略配置异常，已拒绝连接，非认证失败',
};
const VIEW_PRIVILEGE_CODES: Record<ActivityDbType, ReadonlySet<string>> = {
  mysql: new Set([
    'ER_TABLEACCESS_DENIED_ERROR', 'ER_DBACCESS_DENIED_ERROR', 'ER_COLUMNACCESS_DENIED_ERROR',
    'ER_SPECIFIC_ACCESS_DENIED_ERROR', 'ER_NO_SUCH_TABLE', 'ER_UNKNOWN_TABLE', 'ER_BAD_DB_ERROR',
    'ER_FEATURE_DISABLED', 'ER_BAD_FIELD_ERROR', 'MYSQL_1142', 'MYSQL_1044', 'MYSQL_1143',
    'MYSQL_1227', 'MYSQL_1146', 'MYSQL_1109', 'MYSQL_1049', 'MYSQL_1289', 'MYSQL_1054',
  ]),
  postgresql: new Set(['42501', '42P01', '42883', '42703', '55000', '3F000']),
  oracle: new Set(['ORA-00942', 'ORA-01031', 'ORA-01045', 'ORA-00904']),
  dameng: new Set(['DM_5504', 'DM_551', 'DM_2106', 'DM_2111']),
};
const AUTH_CODES: Record<ActivityDbType, ReadonlySet<string>> = {
  mysql: new Set([
    'ER_ACCESS_DENIED_ERROR', 'ER_ACCESS_DENIED_NO_PASSWORD_ERROR', 'ER_ACCOUNT_HAS_BEEN_LOCKED',
    'ER_USER_ACCESS_DENIED_FOR_USER_ACCOUNT_BLOCKED_BY_PASSWORD_LOCK', 'ER_MUST_CHANGE_PASSWORD',
    'ER_PASSWORD_EXPIRED', 'MYSQL_1045', 'MYSQL_1698', 'MYSQL_3118', 'MYSQL_3955', 'MYSQL_1820', 'MYSQL_1862',
  ]),
  postgresql: new Set(['28P01', '28P02', '28000', '28001']),
  oracle: new Set(['ORA-01017', 'ORA-28000', 'ORA-28001', 'ORA-24415']),
  dameng: new Set(['DM_2501', 'DM_2502', 'DM_2504']),
};
const TIMEOUT_CODES = new Set([
  'ETIMEDOUT', 'PROTOCOL_SEQUENCE_TIMEOUT', 'ER_QUERY_TIMEOUT', 'ER_QUERY_INTERRUPTED', 'MYSQL_3024', 'MYSQL_1317',
  'CONNECT_TIMEOUT', 'QUERY_TIMEOUT', '57014', 'DPI-1067', 'NJS-123', 'NJS-510', 'ORA-01013', 'ORA-12170',
  'DM_20009', 'DM_20010', 'DM_20017', 'DM_6515',
  'ORACLE_CONNECT_TIMEOUT', 'ORACLE_QUERY_TIMEOUT', 'ORACLE_READONLY_TX_TIMEOUT',
  'DAMENG_CONNECT_TIMEOUT', 'DAMENG_QUERY_TIMEOUT', 'DAMENG_READONLY_TX_TIMEOUT',
]);
const NETWORK_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE',
  'ECONNABORTED', 'ENETDOWN', 'EHOSTDOWN', 'PROTOCOL_CONNECTION_LOST', 'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR',
  'ER_CON_COUNT_ERROR', 'ER_TOO_MANY_USER_CONNECTIONS', 'ER_SERVER_SHUTDOWN', 'MYSQL_1040', 'MYSQL_1203', 'MYSQL_1053',
  '53300', '57P01', '57P02', '57P03', 'NJS-500', 'NJS-501', 'NJS-511', 'NJS-518', 'NJS-003',
  'DPI-1010', 'DPI-1080', 'ORA-12154', 'ORA-03113', 'ORA-03114', 'ORA-03135', 'DM_6001', 'DM_6060',
]);
const DRIVER_LOAD_CODES = new Set(['MODULE_NOT_FOUND', 'ERR_MODULE_NOT_FOUND', 'ERR_DLOPEN_FAILED']);

const SAFE_ERROR_CLASS_RE = /^(?:[A-Z][A-Za-z0-9]{0,39}(?:Error|Exception)|Error)$/;
const POSIX_NET_CODE_IN_MSG_RE = /\b(ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE|ECONNABORTED)\b/;
const ORACLE_CODE_IN_MSG_RE = /\b(ORA-\d{5}|DPI-\d{4}|NJS-\d{3})\b/i;
const ORACLE_CLIENT_PREFIX_RE = /^(ORACLE_(?:LEGACY_SERVER_REQUIRES_THICK_MODE|THICK_MODE_UNAVAILABLE|DRIVER_MODE_INVALID))(?=$|[\s:：,.)\]])/i;
const DAMENG_BRACKET_CODE_RE = /^\[(-?\d{3,5})\]/;
const INTERNAL_TIMEOUT_TOKEN_RE = /^(?:ORACLE|DAMENG)_(?:CONNECT|QUERY|READONLY_TX)_TIMEOUT$/;

const isDatabaseTargetReason = (v: string): v is DatabaseTargetReason => DATABASE_TARGET_REASONS.has(v as DatabaseTargetReason);

function collectErrorChain(root: unknown): unknown[] {
  const chain: unknown[] = [], seen = new Set<object>(), queue: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }];
  while (queue.length && chain.length < 6) {
    const { value, depth } = queue.shift()!;
    if (value == null) continue;
    if (typeof value === 'object') { if (seen.has(value)) continue; seen.add(value); }
    chain.push(value);
    if (depth >= 2 || typeof value !== 'object') continue;
    const rec = value as { cause?: unknown; errors?: unknown };
    if (rec.cause !== undefined) queue.push({ value: rec.cause, depth: depth + 1 });
    if (Array.isArray(rec.errors)) for (const child of rec.errors.slice(0, 3)) queue.push({ value: child, depth: depth + 1 });
  }
  return chain;
}

function extractSafeErrorClass(err: unknown): string {
  const name = err && typeof err === 'object' ? (err as { name?: unknown }).name : undefined;
  return typeof name === 'string' && SAFE_ERROR_CLASS_RE.test(name) ? name : 'UnknownError';
}

function collectSafeCodesForItem(item: unknown, dbType: ActivityDbType): string[] {
  const codes: string[] = [];
  const push = (code: string | null | undefined) => { if (code && !codes.includes(code)) codes.push(code); };
  if (item instanceof DatabaseTargetPolicyError && isDatabaseTargetReason(item.reasonCode)) push(item.reasonCode);
  if (item && typeof item === 'object') {
    const r = item as { reasonCode?: unknown; code?: unknown; errorNum?: unknown; errCode?: unknown; errno?: unknown; sqlState?: unknown };
    if (typeof r.reasonCode === 'string' && isDatabaseTargetReason(r.reasonCode.trim().toUpperCase())) push(r.reasonCode.trim().toUpperCase());
    if (typeof r.code === 'string') {
      const u = r.code.trim().toUpperCase();
      if (isDatabaseTargetReason(u) || SAFE_GENERIC_ERROR_CODES.has(u)
        || (dbType === 'mysql' && /^ER_[A-Z0-9_]{2,64}$/.test(u))
        || (dbType === 'postgresql' && /^[0-9A-Z]{5}$/.test(u))
        || (dbType === 'oracle' && /^(?:ORA-\d{5}|DPI-\d{4}|NJS-\d{3})$/.test(u))) push(u);
    }
    if (typeof r.errorNum === 'number' && Number.isInteger(r.errorNum)) {
      if (dbType === 'oracle' && r.errorNum > 0) push(`ORA-${String(r.errorNum).padStart(5, '0')}`);
      else if (dbType === 'dameng' && r.errorNum !== 0) push(`DM_${Math.abs(r.errorNum)}`);
    }
    if (typeof r.errCode === 'number' && Number.isInteger(r.errCode) && r.errCode !== 0 && dbType === 'dameng') push(`DM_${Math.abs(r.errCode)}`);
    if (typeof r.errno === 'number' && Number.isInteger(r.errno) && r.errno > 0 && dbType === 'mysql') push(`MYSQL_${r.errno}`);
    if (typeof r.sqlState === 'string' && dbType === 'postgresql' && /^[0-9A-Z]{5}$/.test(r.sqlState.trim().toUpperCase())) push(r.sqlState.trim().toUpperCase());
  }
  const trimmed = (item instanceof Error ? item.message : typeof item === 'string' ? item : '').trim();
  if (trimmed) {
    const u = trimmed.toUpperCase();
    if (isDatabaseTargetReason(u) || INTERNAL_TIMEOUT_TOKEN_RE.test(u)) push(u);
    if (dbType === 'oracle') {
      const p = ORACLE_CLIENT_PREFIX_RE.exec(trimmed); if (p) push(p[1]!.toUpperCase());
      const o = ORACLE_CODE_IN_MSG_RE.exec(trimmed); if (o) push(o[1]!.toUpperCase());
    }
    if (dbType === 'dameng') {
      const dm = DAMENG_BRACKET_CODE_RE.exec(trimmed);
      if (dm && Number.isInteger(Number(dm[1])) && Number(dm[1]) !== 0) push(`DM_${Math.abs(Number(dm[1]))}`);
    }
    const posix = POSIX_NET_CODE_IN_MSG_RE.exec(trimmed);
    if (posix) push(posix[1]!);
  }
  return codes;
}

export function extractSafeDriverCode(err: unknown, dbType: ActivityDbType): string | undefined {
  for (const item of collectErrorChain(err)) {
    const codes = collectSafeCodesForItem(item, dbType);
    if (codes.length) return codes[0];
  }
  return undefined;
}

export function sanitizeMysqlErrorReason(err: unknown): string {
  const code = extractSafeDriverCode(err, 'mysql');
  if (code) return code;
  return /timed?\s*out|timeout/i.test(err instanceof Error ? err.message : String(err ?? '')) ? 'QUERY_TIMEOUT' : 'QUERY_UNAVAILABLE';
}

function classifyOracleClientErrorCode(err: unknown): { errorCode: string; error: string; reasonCode: string } | null {
  if (!isOracleClientError(err)) return null;
  const formatted = formatOracleConnectionError(err);
  const driverCode = (() => {
    for (const item of collectErrorChain(err))
      for (const code of collectSafeCodesForItem(item, 'oracle')) if (/^(?:DPI-\d{4}|NJS-\d{3})$/.test(code)) return code;
    return extractSafeDriverCode(err, 'oracle');
  })();
  if (formatted.startsWith('ORACLE_LEGACY_SERVER_REQUIRES_THICK_MODE')) {
    return { errorCode: 'ORACLE_LEGACY_SERVER_REQUIRES_THICK_MODE', error: 'Oracle 11g 需要启用 Thick 模式（Oracle Instant Client 未就绪），无法直连读取现场会话，非认证失败', reasonCode: driverCode ?? 'ORACLE_LEGACY_SERVER_REQUIRES_THICK_MODE' };
  }
  if (formatted.startsWith('ORACLE_DRIVER_MODE_INVALID')) {
    return { errorCode: 'ORACLE_DRIVER_MODE_INVALID', error: 'Oracle 驱动模式配置无效，无法直连读取现场会话，非认证失败', reasonCode: 'ORACLE_DRIVER_MODE_INVALID' };
  }
  return { errorCode: 'ORACLE_THICK_MODE_UNAVAILABLE', error: 'Oracle Thick 模式客户端不可用，无法直连读取现场会话，非认证失败', reasonCode: driverCode ?? 'ORACLE_THICK_MODE_UNAVAILABLE' };
}

export function classifyActivityToolFailure(err: unknown, context: ActivityFailureContext): ClassifiedActivityFailureResult {
  const { dbType, signal } = context, label = ENGINE_LABELS[dbType], chain = collectErrorChain(err);
  const allCodes = new Set<string>(), rawMessages: string[] = [], rawNames: string[] = [];
  let primarySafeCode: string | undefined;
  for (const item of chain) {
    for (const code of collectSafeCodesForItem(item, dbType)) { if (!primarySafeCode) primarySafeCode = code; allCodes.add(code); }
    if (item instanceof Error) { if (item.message) rawMessages.push(item.message); if (item.name) rawNames.push(item.name); }
    else if (typeof item === 'string') rawMessages.push(item);
    else if (item && typeof item === 'object') {
      const r = item as { message?: unknown; name?: unknown };
      if (typeof r.message === 'string') rawMessages.push(r.message);
      if (typeof r.name === 'string') rawNames.push(r.name);
    }
  }
  const hasAny = (set: ReadonlySet<string>) => { for (const c of allCodes) if (set.has(c)) return c; return undefined; };
  const build = (category: ActivityFailureCategory, errorCode: string, error: string, reasonCode?: string): ClassifiedActivityFailureResult => ({
    success: false, errorCode, error, details: { category, dbType, ...(reasonCode ? { reasonCode } : {}) },
  });

  if (signal?.aborted || allCodes.has('ABORT_ERR') || rawNames.includes('AbortError') || rawMessages.some(m => /^(?:ABORTED|INVESTIGATION_ABORTED|INVESTIGATION_CANCELLED)$/i.test(m.trim())))
    return build('aborted', 'INVESTIGATION_ABORTED', `${label} 现场会话读取已取消`);
  if (chain.some(i => i instanceof CredentialRotationRequiredError) || allCodes.has('CREDENTIAL_ROTATION_REQUIRED'))
    return build('credential_rotation_required', 'CREDENTIAL_ROTATION_REQUIRED', `${label} 实例凭据需要轮换后才可进行现场会话读取`, 'CREDENTIAL_ROTATION_REQUIRED');
  if (rawMessages.some(m => m.trim() === 'INSTANCE_REMOVED'))
    return build('instance_removed', 'INVESTIGATION_INSTANCE_REMOVED', '目标实例已移除或正在删除，已中止现场会话读取');
  if (chain.some(i => i instanceof ActorAuthenticationError))
    return build('actor_auth_failed', 'INVESTIGATION_ACTOR_REVALIDATION_FAILED', '调查会话认证状态已变化，已中止现场会话读取');
  if (chain.some(i => i instanceof PlatformUnavailableError) || allCodes.has('PLATFORM_UNAVAILABLE'))
    return build('platform_unavailable', 'INVESTIGATION_PLATFORM_UNAVAILABLE', '平台元数据或权限校验服务暂不可用，无法执行现场会话读取', 'PLATFORM_UNAVAILABLE');
  const targetReason = hasAny(DATABASE_TARGET_REASONS) as DatabaseTargetReason | undefined;
  if (targetReason) return build('target_policy_denied', targetReason, TARGET_POLICY_MESSAGES[targetReason], targetReason);
  if (dbType === 'oracle') {
    for (const item of chain) {
      const oc = classifyOracleClientErrorCode(item);
      if (oc) return build('driver_unavailable', oc.errorCode, oc.error, oc.reasonCode);
    }
  }
  const driverCode = hasAny(DRIVER_LOAD_CODES);
  if (driverCode) return build('driver_unavailable', 'INVESTIGATION_DRIVER_UNAVAILABLE', `${label} 数据库驱动或运行依赖未就绪，无法直连读取现场会话，非认证失败`, driverCode);

  const viewCode = hasAny(VIEW_PRIVILEGE_CODES[dbType]);
  const viewMatched = !viewCode && (
    (dbType === 'mysql' && rawMessages.some(m => /performance_schema[\s\S]*(?:disabled|unavailable|does\s+not\s+exist|denied|not\s+enabled|unknown)|(?:select|show)\s+command\s+denied\s+to\s+user/i.test(m)))
    || (dbType === 'postgresql' && rawMessages.some(m => /permission\s+denied\s+for\s+(?:table|view|relation|schema|function)|relation\s+"?pg_stat_activity"?\s+does\s+not\s+exist/i.test(m)))
    || (dbType === 'dameng' && !hasAny(AUTH_CODES.dameng) && !rawMessages.some(m => /用户名或密码错误|认证失败|登录失败/i.test(m)) && rawMessages.some(m => /没有查询权限|权限不足|insufficient\s+privileges?|permission\s+denied|无效的表或视图|invalid\s+table\s+or\s+view/i.test(m)))
  );
  if (viewCode || viewMatched) return build('view_or_privilege_unavailable', 'INVESTIGATION_VIEW_OR_PRIVILEGE_UNAVAILABLE', ENGINE_VIEW_MESSAGES[dbType], viewCode ?? primarySafeCode);

  const timeoutCode = hasAny(TIMEOUT_CODES);
  if (timeoutCode || rawMessages.some(m => /timed?\s*out|timeout\s+expired|query\s+read\s+timeout|query\s+inactivity\s+timeout|statement\s+timeout|socket\s+timeout|connect\s+timeout/i.test(m)))
    return build('timeout', 'INVESTIGATION_TIMEOUT', `${label} 现场会话读取连接或查询超时，非认证失败`, timeoutCode ?? primarySafeCode);

  const netCode = hasAny(NETWORK_CODES)
    ?? (dbType === 'postgresql' ? [...allCodes].find(c => c.startsWith('08')) : undefined)
    ?? (dbType === 'oracle' ? [...allCodes].find(c => /^ORA-125\d{2}$/.test(c)) : undefined);
  if (netCode || rawMessages.some(m => /connection\s+terminated|communication\s+error|connection\s+closed|connection\s+refused|socket\s+closed|network\s+is\s+unreachable|host\s+is\s+unreachable/i.test(m)))
    return build('network_unreachable', 'INVESTIGATION_NETWORK_UNREACHABLE', `${label} 实例网络不可达或连接中断，非认证失败`, netCode ?? primarySafeCode);

  const authCode = hasAny(AUTH_CODES[dbType]);
  if (authCode || rawMessages.some(m => /access\s+denied\s+for\s+user[\s\S]*using\s+password|password\s+authentication\s+failed|authentication\s+failed|invalid\s+(?:credentials|username\/password|user(?:name)?\s*\/\s*password)|account\s+is\s+locked|用户名或密码错误|认证失败|登录失败/i.test(m)))
    return build('db_auth_failed', 'INVESTIGATION_DB_AUTH_FAILED', `${label} 现场调查账号认证失败，请核对已保存凭据或账号锁定状态`, authCode ?? primarySafeCode);

  return build('unknown', ENGINE_FALLBACK_CODES[dbType], `${label} 现场会话读取失败（已记录脱敏诊断日志）`, primarySafeCode);
}

export function handleActivityToolFailure(err: unknown, context: ActivityFailureContext): ClassifiedActivityFailureResult {
  const classified = classifyActivityToolFailure(err, context);
  const safeDriverCode = classified.details.reasonCode ?? extractSafeDriverCode(err, context.dbType);
  console.warn('[InvestigationActivityTool] Direct activity read failed', {
    toolName: context.toolName, dbType: context.dbType, instanceId: context.instanceId,
    ...(context.investigationId ? { investigationId: context.investigationId } : {}),
    category: classified.details.category, errorCode: classified.errorCode,
    ...(safeDriverCode ? { safeDriverCode } : {}), errorClass: extractSafeErrorClass(err),
  });
  return classified;
}
