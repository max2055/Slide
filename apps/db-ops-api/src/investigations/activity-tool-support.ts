import { ActorAuthenticationError } from '../auth/actor-context.js';
import { CredentialRotationRequiredError } from '../credential-rotation.js';
import { PlatformUnavailableError } from '../lifecycle/platform-unavailable.js';
import { formatOracleConnectionError, isOracleClientError } from '../oracle-client.js';
import {
  DatabaseTargetPolicyError,
  type DatabaseTargetReason,
} from '../security/database-target-policy.js';
import type { ToolResult } from '../tools/types.js';

export type ActivityDbType = 'mysql' | 'postgresql' | 'oracle' | 'dameng';

export type ActivityToolName =
  | 'read_mysql_activity'
  | 'read_postgres_activity'
  | 'read_oracle_activity'
  | 'read_dameng_activity';

export type ActivityFailureCategory =
  | 'aborted'
  | 'credential_rotation_required'
  | 'instance_removed'
  | 'actor_auth_failed'
  | 'platform_unavailable'
  | 'target_policy_denied'
  | 'driver_unavailable'
  | 'view_or_privilege_unavailable'
  | 'timeout'
  | 'network_unreachable'
  | 'db_auth_failed'
  | 'unknown';

export interface ActivityFailureContext {
  toolName: ActivityToolName;
  dbType: ActivityDbType;
  instanceId: number;
  investigationId?: string;
  signal?: AbortSignal;
}

export interface ActivityFailureDetails extends Record<string, unknown> {
  category: ActivityFailureCategory;
  dbType: ActivityDbType;
  reasonCode?: string;
}

export interface ClassifiedActivityFailureResult extends ToolResult<never> {
  success: false;
  errorCode: string;
  error: string;
  details: ActivityFailureDetails;
}

/**
 * Shared target-policy options aligned with databaseService.openConnection:
 * allows persisted loopback targets (localhost / 127.0.0.1 / ::1) ONLY outside
 * production; NODE_ENV=production remains strictly fail-closed and special /
 * link-local / cloud metadata addresses remain denied in all environments.
 */
export const MANAGED_ACTIVITY_TARGET_POLICY_OPTIONS = Object.freeze({
  allowManagedLoopback: true,
  allowManagedPort: true,
});

const DATABASE_TARGET_REASONS = new Set<DatabaseTargetReason>([
  'DB_TARGET_INVALID_HOST',
  'DB_TARGET_INVALID_PORT',
  'DB_TARGET_PORT_DENIED',
  'DB_TARGET_DNS_FAILED',
  'DB_TARGET_ADDRESS_DENIED',
  'DB_TARGET_POLICY_NOT_CONFIGURED',
]);

const SAFE_GENERIC_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'ECONNABORTED',
  'ENETDOWN',
  'EHOSTDOWN',
  'ABORT_ERR',
  'MODULE_NOT_FOUND',
  'ERR_MODULE_NOT_FOUND',
  'ERR_DLOPEN_FAILED',
  'QUERY_TIMEOUT',
  'CONNECT_TIMEOUT',
  'CREDENTIAL_ROTATION_REQUIRED',
  'PLATFORM_UNAVAILABLE',
  'PROTOCOL_SEQUENCE_TIMEOUT',
  'PROTOCOL_CONNECTION_LOST',
  'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR',
  'ORACLE_LEGACY_SERVER_REQUIRES_THICK_MODE',
  'ORACLE_THICK_MODE_UNAVAILABLE',
  'ORACLE_DRIVER_MODE_INVALID',
  'ORACLE_CONNECT_TIMEOUT',
  'ORACLE_QUERY_TIMEOUT',
  'ORACLE_READONLY_TX_TIMEOUT',
  'DAMENG_CONNECT_TIMEOUT',
  'DAMENG_QUERY_TIMEOUT',
  'DAMENG_READONLY_TX_TIMEOUT',
]);

const ENGINE_LABELS: Record<ActivityDbType, string> = {
  mysql: 'MySQL',
  postgresql: 'PostgreSQL',
  oracle: 'Oracle',
  dameng: '达梦',
};

const ENGINE_FALLBACK_CODES: Record<ActivityDbType, string> = {
  mysql: 'MYSQL_INVESTIGATION_UNAVAILABLE',
  postgresql: 'POSTGRES_INVESTIGATION_UNAVAILABLE',
  oracle: 'ORACLE_INVESTIGATION_UNAVAILABLE',
  dameng: 'DAMENG_INVESTIGATION_UNAVAILABLE',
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

const MYSQL_VIEW_PRIVILEGE_CODES = new Set([
  'ER_TABLEACCESS_DENIED_ERROR',
  'ER_DBACCESS_DENIED_ERROR',
  'ER_COLUMNACCESS_DENIED_ERROR',
  'ER_SPECIFIC_ACCESS_DENIED_ERROR',
  'ER_NO_SUCH_TABLE',
  'ER_UNKNOWN_TABLE',
  'ER_BAD_DB_ERROR',
  'ER_FEATURE_DISABLED',
  'ER_BAD_FIELD_ERROR',
  'MYSQL_1142',
  'MYSQL_1044',
  'MYSQL_1143',
  'MYSQL_1227',
  'MYSQL_1146',
  'MYSQL_1109',
  'MYSQL_1049',
  'MYSQL_1289',
  'MYSQL_1054',
]);

const POSTGRES_VIEW_PRIVILEGE_CODES = new Set([
  '42501',
  '42P01',
  '42883',
  '42703',
  '55000',
  '3F000',
]);

const ORACLE_VIEW_PRIVILEGE_CODES = new Set([
  'ORA-00942',
  'ORA-01031',
  'ORA-01045',
  'ORA-00904',
]);

const DAMENG_VIEW_PRIVILEGE_CODES = new Set([
  'DM_5504',
  'DM_551',
  'DM_2106',
  'DM_2111',
]);

const TIMEOUT_CODES = new Set([
  'ETIMEDOUT',
  'PROTOCOL_SEQUENCE_TIMEOUT',
  'ER_QUERY_TIMEOUT',
  'ER_QUERY_INTERRUPTED',
  'MYSQL_3024',
  'MYSQL_1317',
  'CONNECT_TIMEOUT',
  'QUERY_TIMEOUT',
  '57014',
  'DPI-1067',
  'NJS-123',
  'NJS-510',
  'ORA-01013',
  'ORA-12170',
  'DM_20009',
  'DM_20010',
  'DM_20017',
  'DM_6515',
  'ORACLE_CONNECT_TIMEOUT',
  'ORACLE_QUERY_TIMEOUT',
  'ORACLE_READONLY_TX_TIMEOUT',
  'DAMENG_CONNECT_TIMEOUT',
  'DAMENG_QUERY_TIMEOUT',
  'DAMENG_READONLY_TX_TIMEOUT',
]);

const NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'ECONNABORTED',
  'ENETDOWN',
  'EHOSTDOWN',
  'PROTOCOL_CONNECTION_LOST',
  'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR',
  'ER_CON_COUNT_ERROR',
  'ER_TOO_MANY_USER_CONNECTIONS',
  'ER_SERVER_SHUTDOWN',
  'MYSQL_1040',
  'MYSQL_1203',
  'MYSQL_1053',
  '53300',
  '57P01',
  '57P02',
  '57P03',
  'NJS-500',
  'NJS-501',
  'NJS-511',
  'NJS-518',
  'NJS-003',
  'DPI-1010',
  'DPI-1080',
  'ORA-12154',
  'ORA-03113',
  'ORA-03114',
  'ORA-03135',
  'DM_6001',
  'DM_6060',
]);

const MYSQL_AUTH_CODES = new Set([
  'ER_ACCESS_DENIED_ERROR',
  'ER_ACCESS_DENIED_NO_PASSWORD_ERROR',
  'ER_ACCOUNT_HAS_BEEN_LOCKED',
  'ER_USER_ACCESS_DENIED_FOR_USER_ACCOUNT_BLOCKED_BY_PASSWORD_LOCK',
  'ER_MUST_CHANGE_PASSWORD',
  'ER_PASSWORD_EXPIRED',
  'MYSQL_1045',
  'MYSQL_1698',
  'MYSQL_3118',
  'MYSQL_3955',
  'MYSQL_1820',
  'MYSQL_1862',
]);

const POSTGRES_AUTH_CODES = new Set([
  '28P01',
  '28P02',
  '28000',
  '28001',
]);

const ORACLE_AUTH_CODES = new Set([
  'ORA-01017',
  'ORA-28000',
  'ORA-28001',
  'ORA-24415',
]);

const DAMENG_AUTH_CODES = new Set([
  'DM_2501',
  'DM_2502',
  'DM_2504',
]);

const DRIVER_LOAD_CODES = new Set([
  'MODULE_NOT_FOUND',
  'ERR_MODULE_NOT_FOUND',
  'ERR_DLOPEN_FAILED',
]);

const SAFE_ERROR_CLASS_RE = /^(?:[A-Z][A-Za-z0-9]{0,39}(?:Error|Exception)|Error)$/;
const POSIX_NET_CODE_IN_MSG_RE = /\b(ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE|ECONNABORTED)\b/;
const ORACLE_CODE_IN_MSG_RE = /\b(ORA-\d{5}|DPI-\d{4}|NJS-\d{3})\b/i;
const ORACLE_CLIENT_PREFIX_RE = /^(ORACLE_(?:LEGACY_SERVER_REQUIRES_THICK_MODE|THICK_MODE_UNAVAILABLE|DRIVER_MODE_INVALID))(?=$|[\s:：,.)\]])/i;
const DAMENG_BRACKET_CODE_RE = /^\[(-?\d{3,5})\]/;
const INTERNAL_TIMEOUT_TOKEN_RE = /^(?:ORACLE|DAMENG)_(?:CONNECT|QUERY|READONLY_TX)_TIMEOUT$/;

function isDatabaseTargetReason(value: string): value is DatabaseTargetReason {
  return DATABASE_TARGET_REASONS.has(value as DatabaseTargetReason);
}

function collectErrorChain(root: unknown): unknown[] {
  const chain: unknown[] = [];
  const seen = new Set<object>();
  const queue: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }];
  while (queue.length > 0 && chain.length < 6) {
    const next = queue.shift()!;
    const { value, depth } = next;
    if (value === null || value === undefined) continue;
    if (typeof value === 'object') {
      if (seen.has(value)) continue;
      seen.add(value);
    }
    chain.push(value);
    if (depth >= 2 || typeof value !== 'object') continue;
    const rec = value as { cause?: unknown; errors?: unknown };
    if (rec.cause !== undefined) {
      queue.push({ value: rec.cause, depth: depth + 1 });
    }
    if (Array.isArray(rec.errors)) {
      for (const child of rec.errors.slice(0, 3)) {
        queue.push({ value: child, depth: depth + 1 });
      }
    }
  }
  return chain;
}

function extractSafeErrorClass(err: unknown): string {
  if (err && typeof err === 'object') {
    const name = (err as { name?: unknown }).name;
    if (typeof name === 'string' && SAFE_ERROR_CLASS_RE.test(name)) {
      return name;
    }
  }
  return 'UnknownError';
}

function collectSafeCodesForItem(item: unknown, dbType: ActivityDbType): string[] {
  const codes: string[] = [];
  const push = (code: string | null | undefined) => {
    if (code && !codes.includes(code)) codes.push(code);
  };

  if (item instanceof DatabaseTargetPolicyError && isDatabaseTargetReason(item.reasonCode)) {
    push(item.reasonCode);
  }

  if (item && typeof item === 'object') {
    const rec = item as {
      reasonCode?: unknown;
      code?: unknown;
      errorNum?: unknown;
      errCode?: unknown;
      errno?: unknown;
      sqlState?: unknown;
    };

    if (typeof rec.reasonCode === 'string') {
      const upper = rec.reasonCode.trim().toUpperCase();
      if (isDatabaseTargetReason(upper)) push(upper);
    }

    if (typeof rec.code === 'string') {
      const upper = rec.code.trim().toUpperCase();
      if (isDatabaseTargetReason(upper) || SAFE_GENERIC_ERROR_CODES.has(upper)) {
        push(upper);
      } else if (dbType === 'mysql' && /^ER_[A-Z0-9_]{2,64}$/.test(upper)) {
        push(upper);
      } else if (dbType === 'postgresql' && /^[0-9A-Z]{5}$/.test(upper)) {
        push(upper);
      } else if (dbType === 'oracle' && /^(?:ORA-\d{5}|DPI-\d{4}|NJS-\d{3})$/.test(upper)) {
        push(upper);
      }
    }

    if (typeof rec.errorNum === 'number' && Number.isInteger(rec.errorNum)) {
      if (dbType === 'oracle' && rec.errorNum > 0) {
        push(`ORA-${String(rec.errorNum).padStart(5, '0')}`);
      } else if (dbType === 'dameng' && rec.errorNum !== 0) {
        push(`DM_${Math.abs(rec.errorNum)}`);
      }
    }

    if (typeof rec.errCode === 'number' && Number.isInteger(rec.errCode) && rec.errCode !== 0 && dbType === 'dameng') {
      push(`DM_${Math.abs(rec.errCode)}`);
    }

    if (typeof rec.errno === 'number' && Number.isInteger(rec.errno) && rec.errno > 0 && dbType === 'mysql') {
      push(`MYSQL_${rec.errno}`);
    }

    if (typeof rec.sqlState === 'string' && dbType === 'postgresql') {
      const upper = rec.sqlState.trim().toUpperCase();
      if (/^[0-9A-Z]{5}$/.test(upper)) push(upper);
    }
  }

  const msg = item instanceof Error ? item.message : typeof item === 'string' ? item : '';
  const trimmed = msg.trim();
  if (trimmed) {
    const upperTrimmed = trimmed.toUpperCase();
    if (isDatabaseTargetReason(upperTrimmed)) {
      push(upperTrimmed);
    }
    if (INTERNAL_TIMEOUT_TOKEN_RE.test(upperTrimmed)) {
      push(upperTrimmed);
    }
    if (dbType === 'oracle') {
      const prefix = ORACLE_CLIENT_PREFIX_RE.exec(trimmed);
      if (prefix) push(prefix[1]!.toUpperCase());
      const ora = ORACLE_CODE_IN_MSG_RE.exec(trimmed);
      if (ora) push(ora[1]!.toUpperCase());
    }
    if (dbType === 'dameng') {
      const dm = DAMENG_BRACKET_CODE_RE.exec(trimmed);
      if (dm) {
        const numeric = Number(dm[1]);
        if (Number.isInteger(numeric) && numeric !== 0) push(`DM_${Math.abs(numeric)}`);
      }
    }
    const posix = POSIX_NET_CODE_IN_MSG_RE.exec(trimmed);
    if (posix) push(posix[1]!);
  }

  return codes;
}

/**
 * Strictly extracts a machine-only driver/system reason code safe for returning
 * in `degraded_sections` or logging. Never returns raw error text.
 */
export function extractSafeDriverCode(err: unknown, dbType: ActivityDbType): string | undefined {
  for (const item of collectErrorChain(err)) {
    const codes = collectSafeCodesForItem(item, dbType);
    if (codes.length > 0) return codes[0];
  }
  return undefined;
}

export function sanitizeMysqlErrorReason(err: unknown): string {
  const code = extractSafeDriverCode(err, 'mysql');
  if (code) return code;
  const msg = err instanceof Error ? err.message : String(err ?? '');
  if (/timed?\s*out|timeout/i.test(msg)) return 'QUERY_TIMEOUT';
  return 'QUERY_UNAVAILABLE';
}

function extractOracleDriverCode(err: unknown): string | undefined {
  for (const item of collectErrorChain(err)) {
    for (const code of collectSafeCodesForItem(item, 'oracle')) {
      if (/^(?:DPI-\d{4}|NJS-\d{3})$/.test(code)) return code;
    }
  }
  return extractSafeDriverCode(err, 'oracle');
}

function classifyOracleClientErrorCode(err: unknown): {
  errorCode: string;
  error: string;
  reasonCode: string;
} | null {
  if (!isOracleClientError(err)) return null;
  const formatted = formatOracleConnectionError(err);
  if (formatted.startsWith('ORACLE_LEGACY_SERVER_REQUIRES_THICK_MODE')) {
    return {
      errorCode: 'ORACLE_LEGACY_SERVER_REQUIRES_THICK_MODE',
      error: 'Oracle 11g 需要启用 Thick 模式（Oracle Instant Client 未就绪），无法直连读取现场会话，非认证失败',
      reasonCode: extractOracleDriverCode(err) ?? 'ORACLE_LEGACY_SERVER_REQUIRES_THICK_MODE',
    };
  }
  if (formatted.startsWith('ORACLE_DRIVER_MODE_INVALID')) {
    return {
      errorCode: 'ORACLE_DRIVER_MODE_INVALID',
      error: 'Oracle 驱动模式配置无效，无法直连读取现场会话，非认证失败',
      reasonCode: 'ORACLE_DRIVER_MODE_INVALID',
    };
  }
  return {
    errorCode: 'ORACLE_THICK_MODE_UNAVAILABLE',
    error: 'Oracle Thick 模式客户端不可用，无法直连读取现场会话，非认证失败',
    reasonCode: extractOracleDriverCode(err) ?? 'ORACLE_THICK_MODE_UNAVAILABLE',
  };
}

export function classifyActivityToolFailure(
  err: unknown,
  context: ActivityFailureContext,
): ClassifiedActivityFailureResult {
  const { dbType, signal } = context;
  const label = ENGINE_LABELS[dbType];
  const chain = collectErrorChain(err);
  const allCodes = new Set<string>();
  let primarySafeCode: string | undefined;
  const rawMessages: string[] = [];
  const rawNames: string[] = [];

  for (const item of chain) {
    for (const code of collectSafeCodesForItem(item, dbType)) {
      if (!primarySafeCode) primarySafeCode = code;
      allCodes.add(code);
    }
    if (item instanceof Error) {
      if (item.message) rawMessages.push(item.message);
      if (item.name) rawNames.push(item.name);
    } else if (typeof item === 'string') {
      rawMessages.push(item);
    } else if (item && typeof item === 'object') {
      const rec = item as { message?: unknown; name?: unknown };
      if (typeof rec.message === 'string') rawMessages.push(rec.message);
      if (typeof rec.name === 'string') rawNames.push(rec.name);
    }
  }

  const hasAnyCode = (set: ReadonlySet<string>): string | undefined => {
    for (const code of allCodes) {
      if (set.has(code)) return code;
    }
    return undefined;
  };

  const build = (
    category: ActivityFailureCategory,
    errorCode: string,
    error: string,
    reasonCode?: string,
  ): ClassifiedActivityFailureResult => ({
    success: false,
    errorCode,
    error,
    details: {
      category,
      dbType,
      ...(reasonCode ? { reasonCode } : {}),
    },
  });

  // 1. Cancellation / abort signal
  if (
    signal?.aborted
    || allCodes.has('ABORT_ERR')
    || rawNames.includes('AbortError')
    || rawMessages.some((m) => /^(?:ABORTED|INVESTIGATION_ABORTED|INVESTIGATION_CANCELLED)$/i.test(m.trim()))
  ) {
    return build('aborted', 'INVESTIGATION_ABORTED', `${label} 现场会话读取已取消`);
  }

  // 2. Credential rotation sentinel
  if (
    chain.some((item) => item instanceof CredentialRotationRequiredError)
    || allCodes.has('CREDENTIAL_ROTATION_REQUIRED')
  ) {
    return build(
      'credential_rotation_required',
      'CREDENTIAL_ROTATION_REQUIRED',
      `${label} 实例凭据需要轮换后才可进行现场会话读取`,
      'CREDENTIAL_ROTATION_REQUIRED',
    );
  }

  // 3. Instance deleted/fenced during lifecycle tracking
  if (rawMessages.some((m) => m.trim() === 'INSTANCE_REMOVED')) {
    return build(
      'instance_removed',
      'INVESTIGATION_INSTANCE_REMOVED',
      '目标实例已移除或正在删除，已中止现场会话读取',
    );
  }

  // 4. Slide actor session/permission revalidation failure
  if (chain.some((item) => item instanceof ActorAuthenticationError)) {
    return build(
      'actor_auth_failed',
      'INVESTIGATION_ACTOR_REVALIDATION_FAILED',
      '调查会话认证状态已变化，已中止现场会话读取',
    );
  }

  // 5. Slide platform DB / authority unavailable
  if (
    chain.some((item) => item instanceof PlatformUnavailableError)
    || allCodes.has('PLATFORM_UNAVAILABLE')
  ) {
    return build(
      'platform_unavailable',
      'INVESTIGATION_PLATFORM_UNAVAILABLE',
      '平台元数据或权限校验服务暂不可用，无法执行现场会话读取',
      'PLATFORM_UNAVAILABLE',
    );
  }

  // 6. Target address/host/port/DNS security policy denial
  const targetReason = hasAnyCode(DATABASE_TARGET_REASONS) as DatabaseTargetReason | undefined;
  if (targetReason) {
    return build('target_policy_denied', targetReason, TARGET_POLICY_MESSAGES[targetReason], targetReason);
  }

  // 7. Driver / native runtime prerequisite unavailable (e.g. Oracle Thick / NJS-138 / DPI-1047)
  if (dbType === 'oracle') {
    for (const item of chain) {
      const oracleClientFailure = classifyOracleClientErrorCode(item);
      if (oracleClientFailure) {
        return build(
          'driver_unavailable',
          oracleClientFailure.errorCode,
          oracleClientFailure.error,
          oracleClientFailure.reasonCode,
        );
      }
    }
  }
  const driverLoadCode = hasAnyCode(DRIVER_LOAD_CODES);
  if (driverLoadCode) {
    return build(
      'driver_unavailable',
      'INVESTIGATION_DRIVER_UNAVAILABLE',
      `${label} 数据库驱动或运行依赖未就绪，无法直连读取现场会话，非认证失败`,
      driverLoadCode,
    );
  }

  // 8. Missing diagnostic view / performance_schema disabled / insufficient view privileges
  const viewCode = dbType === 'mysql'
    ? hasAnyCode(MYSQL_VIEW_PRIVILEGE_CODES)
    : dbType === 'postgresql'
      ? hasAnyCode(POSTGRES_VIEW_PRIVILEGE_CODES)
      : dbType === 'oracle'
        ? hasAnyCode(ORACLE_VIEW_PRIVILEGE_CODES)
        : hasAnyCode(DAMENG_VIEW_PRIVILEGE_CODES);
  const viewMessageMatched = !viewCode && (
    (dbType === 'mysql' && rawMessages.some((m) =>
      /performance_schema[\s\S]*(?:disabled|unavailable|does\s+not\s+exist|denied|not\s+enabled|unknown)|(?:select|show)\s+command\s+denied\s+to\s+user/i.test(m)))
    || (dbType === 'postgresql' && rawMessages.some((m) =>
      /permission\s+denied\s+for\s+(?:table|view|relation|schema|function)|relation\s+"?pg_stat_activity"?\s+does\s+not\s+exist/i.test(m)))
    || (dbType === 'dameng'
      && !hasAnyCode(DAMENG_AUTH_CODES)
      && !rawMessages.some((m) => /用户名或密码错误|认证失败|登录失败/i.test(m))
      && rawMessages.some((m) => /没有查询权限|权限不足|insufficient\s+privileges?|permission\s+denied|无效的表或视图|invalid\s+table\s+or\s+view/i.test(m)))
  );
  if (viewCode || viewMessageMatched) {
    return build(
      'view_or_privilege_unavailable',
      'INVESTIGATION_VIEW_OR_PRIVILEGE_UNAVAILABLE',
      ENGINE_VIEW_MESSAGES[dbType],
      viewCode ?? primarySafeCode,
    );
  }

  // 9. Connection or query timeout
  const timeoutCode = hasAnyCode(TIMEOUT_CODES);
  const timeoutMessageMatched = !timeoutCode && rawMessages.some((m) =>
    /timed?\s*out|timeout\s+expired|query\s+read\s+timeout|query\s+inactivity\s+timeout|statement\s+timeout|socket\s+timeout|connect\s+timeout/i.test(m));
  if (timeoutCode || timeoutMessageMatched) {
    return build(
      'timeout',
      'INVESTIGATION_TIMEOUT',
      `${label} 现场会话读取连接或查询超时，非认证失败`,
      timeoutCode ?? primarySafeCode,
    );
  }

  // 10. Network connectivity / unreachable / connection dropped
  let networkCode = hasAnyCode(NETWORK_CODES);
  if (!networkCode && dbType === 'postgresql') {
    for (const code of allCodes) {
      if (code.startsWith('08')) {
        networkCode = code;
        break;
      }
    }
  }
  if (!networkCode && dbType === 'oracle') {
    for (const code of allCodes) {
      if (/^ORA-125\d{2}$/.test(code)) {
        networkCode = code;
        break;
      }
    }
  }
  const networkMessageMatched = !networkCode && rawMessages.some((m) =>
    /connection\s+terminated|communication\s+error|connection\s+closed|connection\s+refused|socket\s+closed|network\s+is\s+unreachable|host\s+is\s+unreachable/i.test(m));
  if (networkCode || networkMessageMatched) {
    return build(
      'network_unreachable',
      'INVESTIGATION_NETWORK_UNREACHABLE',
      `${label} 实例网络不可达或连接中断，非认证失败`,
      networkCode ?? primarySafeCode,
    );
  }

  // 11. Database authentication failure (strictly separate from policy/view/timeout/network)
  const authCode = dbType === 'mysql'
    ? hasAnyCode(MYSQL_AUTH_CODES)
    : dbType === 'postgresql'
      ? hasAnyCode(POSTGRES_AUTH_CODES)
      : dbType === 'oracle'
        ? hasAnyCode(ORACLE_AUTH_CODES)
        : hasAnyCode(DAMENG_AUTH_CODES);
  const authMessageMatched = !authCode && rawMessages.some((m) =>
    /access\s+denied\s+for\s+user[\s\S]*using\s+password|password\s+authentication\s+failed|authentication\s+failed|invalid\s+(?:credentials|username\/password|user(?:name)?\s*\/\s*password)|account\s+is\s+locked|用户名或密码错误|认证失败|登录失败/i.test(m));
  if (authCode || authMessageMatched) {
    return build(
      'db_auth_failed',
      'INVESTIGATION_DB_AUTH_FAILED',
      `${label} 现场调查账号认证失败，请核对已保存凭据或账号锁定状态`,
      authCode ?? primarySafeCode,
    );
  }

  // 12. Unknown fallback (strictly sanitized)
  return build(
    'unknown',
    ENGINE_FALLBACK_CODES[dbType],
    `${label} 现场会话读取失败（已记录脱敏诊断日志）`,
    primarySafeCode,
  );
}

/**
 * Classifies an unexpected failure in any `read_*_activity` tool and emits a
 * strictly sanitized structured server warning log containing ONLY safe
 * machine metadata (never raw error messages, stack traces, hosts, usernames,
 * passwords, DSNs, or SQL text).
 */
export function handleActivityToolFailure(
  err: unknown,
  context: ActivityFailureContext,
): ClassifiedActivityFailureResult {
  const classified = classifyActivityToolFailure(err, context);
  const safeDriverCode = classified.details.reasonCode ?? extractSafeDriverCode(err, context.dbType);
  console.warn('[InvestigationActivityTool] Direct activity read failed', {
    toolName: context.toolName,
    dbType: context.dbType,
    instanceId: context.instanceId,
    ...(context.investigationId ? { investigationId: context.investigationId } : {}),
    category: classified.details.category,
    errorCode: classified.errorCode,
    ...(safeDriverCode ? { safeDriverCode } : {}),
    errorClass: extractSafeErrorClass(err),
  });
  return classified;
}
