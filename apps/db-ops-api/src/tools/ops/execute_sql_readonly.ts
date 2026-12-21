/**
 * Controlled Read-Only SQL Execution Agent Tool (`execute_sql_readonly`)
 *
 * Guardrails:
 * - Single safe SELECT statement only (`classifySql(sql, realDbType)` + `SAFE_READ_FUNCTIONS`)
 * - Never supplies `approvalGrant` (write/DDL/multi-statement/locking reads fail closed)
 * - Four-engine read-only transaction + driver-level row cap (`maxRows` default 50, max 200)
 * - Bounded timeout (`timeoutMs` default 10s, max 15s)
 * - Per-cell truncation (1024 chars) + sensitive column/text redaction + 16 KiB Chat budget
 * - Rejects `service` actors, plaintext credentials/`credential_ref`, and unauthorized instances
 * - Logs SQL execution audit via `sqlExecutor` (`auditLogManager.logSqlExecution`) and summary audit
 */

import { getAdapterCapability } from '../../adapters/capability-matrix.js';
import type { ActorContext } from '../../auth/actor-context.js';
import { hasPermission } from '../../auth/require-permission.js';
import { instanceDatabaseService } from '../../instance-database-service.js';
import { redactSensitiveText } from '../../security/log-redaction.js';
import { redactSensitiveData } from '../../security/sensitive-data.js';
import { sqlExecutor } from '../../sql-executor.js';
import { classifySql } from '../../sql-validator.js';
import { toolCatalog } from '../catalog.js';
import { rejectPlaintextCredentialArgs } from '../credential-guard.js';
import {
  buildOversizedChatToolResult,
  fitsChatToolResultBudget,
} from '../tool-result-budget.js';
import type { AnyAgentTool, ToolExecutionContext, ToolResult } from '../types.js';

const TOOL_NAME = 'execute_sql_readonly';
const ALLOWED_ARG_KEYS = new Set(['instance_id', 'sql', 'database', 'maxRows', 'timeoutMs']);
const DEFAULT_MAX_ROWS = 50;
const MAX_ALLOWED_ROWS = 200;
const DEFAULT_TIMEOUT_MS = 10_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 15_000;
const MAX_CELL_CHARS = 1_024;
const MAX_SQL_BYTES = 64 * 1024;
const AGENT_TOOL_IP = 'agent-tool';

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function actorCanReadInstance(actor: ActorContext, instanceId: number): boolean {
  if (actor.resourceBoundary && !actor.resourceBoundary.instanceIds.includes(instanceId)) return false;
  const isAdmin = actor.username.toLowerCase() === 'admin' || actor.roles.includes('admin');
  if (isAdmin) return true;
  const perms = new Set(actor.permissions);
  if (!hasPermission(perms, 'instance:query')) return false;
  if (hasPermission(perms, 'instance:*')) return true;
  return Boolean(actor.instanceScopes[instanceId]);
}

function sanitizeCellValue(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return `[binary ${value.byteLength} bytes]`;
  }
  if (typeof value === 'string') {
    const scrubbed = redactSensitiveText(value);
    if (scrubbed.length <= MAX_CELL_CHARS) return scrubbed;
    return `${scrubbed.slice(0, MAX_CELL_CHARS)}... [truncated]`;
  }
  try {
    const serialized = redactSensitiveText(JSON.stringify(redactSensitiveData(value)));
    if (serialized.length <= MAX_CELL_CHARS) return serialized;
    return `${serialized.slice(0, MAX_CELL_CHARS)}... [truncated]`;
  } catch {
    return '[unserializable]';
  }
}

function sanitizeRows(rows: unknown[]): Record<string, unknown>[] {
  return rows.map((rawRow) => {
    if (!rawRow || typeof rawRow !== 'object' || Array.isArray(rawRow)) {
      return { value: sanitizeCellValue(rawRow) };
    }
    const sanitized: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(rawRow as Record<string, unknown>)) {
      const value = (redactSensitiveData({ [key]: 'probe' }) as Record<string, unknown>)[key] === '[REDACTED]'
        ? '[REDACTED]'
        : sanitizeCellValue(val);
      // Use defineProperty so untrusted SQL column aliases like "__proto__" cannot mutate prototypes.
      Object.defineProperty(sanitized, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return sanitized;
  });
}

function extractLimitCount(limit: unknown): number | null {
  if (!limit || typeof limit !== 'object') return null;
  const typed = limit as { seperator?: string; value?: Array<{ type?: string; value?: unknown }> };
  if (!Array.isArray(typed.value) || typed.value.length === 0) return null;
  // MySQL `LIMIT offset, count` puts count in value[1] with seperator === ',';
  // `LIMIT count` and `LIMIT count OFFSET offset` put count in value[0].
  const countNode = typed.seperator === ',' && typed.value.length >= 2 ? typed.value[1] : typed.value[0];
  const raw = countNode?.value;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && /^\d+$/.test(raw)) return Number(raw);
  return null;
}

function extractExplicitOuterLimit(ast: unknown): number | null {
  const root = Array.isArray(ast) ? ast[0] : ast;
  if (!root || typeof root !== 'object') return null;
  let maxExplicit: number | null = null;
  let cursor: any = root;
  const seen = new Set<object>();
  while (cursor && typeof cursor === 'object' && !seen.has(cursor)) {
    seen.add(cursor);
    for (const candidate of [extractLimitCount(cursor.limit), extractLimitCount(cursor._limit)]) {
      if (candidate !== null && (maxExplicit === null || candidate > maxExplicit)) {
        maxExplicit = candidate;
      }
    }
    cursor = cursor._next;
  }
  return maxExplicit;
}

function sanitizeSqlError(rawError: unknown): string {
  const text = typeof rawError === 'string' && rawError.trim()
    ? redactSensitiveText(rawError)
    : 'SQL 执行失败';
  return text.slice(0, 512);
}

export const executeSqlReadonlyTool: AnyAgentTool = {
  name: TOOL_NAME,
  description: '在指定已纳管数据库实例上执行单条受控只读 SELECT 查询（支持 MySQL/PostgreSQL/Oracle/达梦；强制只读事务与函数白名单，默认最多返回 50 行、上限 200 行，超时上限 15 秒，自动脱敏并受 16 KiB 结果预算约束）',
  parameters: {
    type: 'object',
    properties: {
      instance_id: { type: 'number', description: '目标数据库实例 ID（正整数）' },
      sql: { type: 'string', description: '单条只读 SELECT 查询语句（禁止 DML/DDL/多语句/锁读/未白名单函数）' },
      database: { type: 'string', description: '可选：目标数据库/Schema 名称' },
      maxRows: { type: 'number', description: '最多返回行数（1-200，默认 50）', default: DEFAULT_MAX_ROWS },
      timeoutMs: { type: 'number', description: '查询超时毫秒数（1000-15000，默认 10000）', default: DEFAULT_TIMEOUT_MS },
    },
    required: ['instance_id', 'sql'],
  },
  group: 'db_ops',
  requiresApproval: false,
  dangerLevel: 2,
  requiredPermissions: ['instance:query'],
  handler: async (args, context): Promise<ToolResult> => {
    const credentialViolation = rejectPlaintextCredentialArgs(args, {
      allowCredentialRef: false,
      message: '禁止向只读 SQL 工具传递任何凭据或敏感参数',
      nextActions: ['只读 SQL 工具自动复用目标实例已纳管的受控连接，无需传递凭据'],
    });
    if (credentialViolation) return credentialViolation;

    if (!context?.actor) {
      return { success: false, status: 'error', error: '缺少认证执行上下文', errorCode: 'MISSING_ACTOR' };
    }
    if (context.actor.principalKind === 'service') {
      return { success: false, status: 'error', error: '服务主体禁止直接调用只读 SQL 直连工具', errorCode: 'SERVICE_ACTOR_DENIED' };
    }

    for (const key of Object.keys(args)) {
      if (!ALLOWED_ARG_KEYS.has(key)) {
        return { success: false, status: 'error', error: `不支持的参数字段：${key}`, errorCode: 'INVALID_ARGUMENTS' };
      }
    }
    if (!isPositiveSafeInt(args.instance_id)) {
      return { success: false, status: 'error', error: 'instance_id 必须为正整数', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (context.instanceId !== undefined && context.instanceId !== args.instance_id) {
      return { success: false, status: 'error', error: '实例上下文不一致', errorCode: 'RESOURCE_MISMATCH' };
    }
    if (!actorCanReadInstance(context.actor, args.instance_id)) {
      return { success: false, status: 'error', error: '当前账号缺少该实例的查询权限', errorCode: 'RESOURCE_FORBIDDEN' };
    }
    if (typeof args.sql !== 'string' || !args.sql.trim()) {
      return { success: false, status: 'error', error: 'sql 必须为非空字符串', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (Buffer.byteLength(args.sql, 'utf8') > MAX_SQL_BYTES) {
      return { success: false, status: 'error', error: 'SQL 长度超出 64 KiB 上限', errorCode: 'SQL_TOO_LARGE' };
    }

    let database: string | undefined;
    if (args.database !== undefined) {
      if (typeof args.database !== 'string' || !args.database.trim() || args.database.trim().length > 128 || /[\0\r\n]/.test(args.database)) {
        return { success: false, status: 'error', error: 'database 名称无效', errorCode: 'INVALID_ARGUMENTS' };
      }
      database = args.database.trim();
    }

    const maxRows = args.maxRows === undefined ? DEFAULT_MAX_ROWS : args.maxRows;
    if (!isPositiveSafeInt(maxRows) || maxRows > MAX_ALLOWED_ROWS) {
      return { success: false, status: 'error', error: `maxRows 必须为 1-${MAX_ALLOWED_ROWS} 之间的整数`, errorCode: 'INVALID_ARGUMENTS' };
    }

    const timeoutMs = args.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : args.timeoutMs;
    if (!isPositiveSafeInt(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
      return { success: false, status: 'error', error: `timeoutMs 必须为 ${MIN_TIMEOUT_MS}-${MAX_TIMEOUT_MS} 之间的整数`, errorCode: 'INVALID_ARGUMENTS' };
    }

    let instance: Awaited<ReturnType<typeof instanceDatabaseService.getInstanceById>>;
    try {
      instance = await instanceDatabaseService.getInstanceById(args.instance_id);
    } catch {
      return {
        success: false,
        status: 'error',
        error: '无法读取数据库实例配置',
        errorCode: 'INSTANCE_LOOKUP_UNAVAILABLE',
      };
    }
    if (!instance || (instance.lifecycle_state && instance.lifecycle_state !== 'available')) {
      return { success: false, status: 'error', error: '目标数据库实例不存在或不可用', errorCode: 'INSTANCE_NOT_FOUND' };
    }
    if (!getAdapterCapability(instance.db_type)?.creatable) {
      return {
        success: false,
        status: 'error',
        error: `当前实例类型 ${instance.db_type} 不支持只读 SQL 查询`,
        errorCode: 'UNSUPPORTED_DATABASE_TYPE',
      };
    }

    const classification = classifySql(args.sql, instance.db_type);
    if (classification.commandType !== 'read' || classification.reasonCode !== 'READ_ONLY') {
      return {
        success: false,
        status: 'error',
        error: `仅允许单条安全只读 SELECT 查询（拦截原因：${classification.reasonCode}）`,
        errorCode: 'SQL_READONLY_REJECTED',
        details: {
          reasonCode: classification.reasonCode,
          commandType: classification.commandType,
          dbType: instance.db_type,
        },
        next_actions: ['改写为单条只读 SELECT 查询；写操作或 DDL 请前往人工 SQL 工作台或审批流程处理'],
      };
    }

    const explicitLimit = extractExplicitOuterLimit(classification.ast);
    if (explicitLimit !== null && explicitLimit > maxRows) {
      return {
        success: false,
        status: 'error',
        error: `SQL 显式 LIMIT (${explicitLimit}) 超出本次 maxRows (${maxRows}) 上限`,
        errorCode: 'SQL_LIMIT_EXCEEDS_MAX_ROWS',
        details: { explicitLimit, maxRows, dbType: instance.db_type },
        next_actions: [`请将 SQL 中的 LIMIT 调小至 ${maxRows} 以内（工具允许 maxRows 最大为 ${MAX_ALLOWED_ROWS}）`],
      };
    }

    const execResult = await sqlExecutor.executeSql(args.instance_id, args.sql, {
      userId: String(context.actor.userId),
      username: context.actor.username,
      ipAddress: AGENT_TOOL_IP,
      database,
      timeoutMs,
      maxRows,
      dialectHint: instance.db_type as 'mysql' | 'postgresql' | 'oracle' | 'dameng',
    });

    if (!execResult.success) {
      const sanitizedError = sanitizeSqlError(execResult.error);
      const isRejected = typeof execResult.error === 'string'
        && (execResult.error.startsWith('SQL_STATEMENT_NOT_ALLOWED_') || execResult.error.startsWith('SQL_APPROVAL_REQUIRED_'));
      return {
        success: false,
        status: 'error',
        error: sanitizedError,
        errorCode: isRejected ? 'SQL_READONLY_REJECTED' : 'SQL_EXECUTION_FAILED',
        details: {
          instanceId: args.instance_id,
          dbType: instance.db_type,
          durationMs: execResult.duration_ms ?? 0,
        },
        next_actions: isRejected
          ? ['请确认 SQL 为单条无锁只读 SELECT 语句']
          : ['核对 SQL 语法、表名、超时设置或目标数据库连通性后重试'],
      };
    }

    const columns = Array.isArray(execResult.columns) ? execResult.columns.map(String) : [];
    const sanitizedRows = sanitizeRows(Array.isArray(execResult.rows) ? execResult.rows : []);
    const durationMs = execResult.duration_ms ?? 0;
    const baseTruncated = Boolean(execResult.truncated);

    const buildResult = (keptRows: Record<string, unknown>[], budgetTruncated: boolean): ToolResult => {
      const omittedRows = sanitizedRows.length - keptRows.length;
      const truncated = baseTruncated || budgetTruncated;
      const nextActions: string[] = [];
      if (truncated) {
        nextActions.push('结果已截断；请增加 WHERE 条件、减少返回列或调小 maxRows');
      }
      return {
        success: true,
        status: truncated ? 'warning' : 'success',
        data: {
          instanceId: args.instance_id,
          dbType: instance.db_type,
          ...(database ? { database } : {}),
          columns,
          rows: keptRows,
          rowCount: keptRows.length,
          totalFetchedRows: sanitizedRows.length,
          truncated,
          budgetTruncated,
          omittedRows,
          durationMs,
        },
        summary: `只读 SQL 查询完成（${instance.db_type}，返回 ${keptRows.length} 行${truncated ? '，已截断' : ''}，耗时 ${durationMs}ms）`,
        details: {
          instanceId: args.instance_id,
          dbType: instance.db_type,
          rowCount: keptRows.length,
          columnCount: columns.length,
          truncated,
          budgetTruncated,
          omittedRows,
          durationMs,
        },
        next_actions: nextActions,
      };
    };

    const fullResult = buildResult(sanitizedRows, false);
    if (fitsChatToolResultBudget(TOOL_NAME, fullResult, context.policyDecision)) {
      return fullResult;
    }

    // Binary search for the maximum non-empty prefix of rows that fits within the 16 KiB Chat budget.
    // If not even 1 row fits, fall through to SQL_RESULT_TOO_LARGE instead of returning empty success.
    if (sanitizedRows.length > 0) {
      let low = 1;
      let high = sanitizedRows.length - 1;
      let best: ToolResult | null = null;
      while (low <= high) {
        const mid = Math.floor((low + high) / 2);
        const candidate = buildResult(sanitizedRows.slice(0, mid), true);
        if (fitsChatToolResultBudget(TOOL_NAME, candidate, context.policyDecision)) {
          best = candidate;
          low = mid + 1;
        } else {
          high = mid - 1;
        }
      }
      if (best) return best;
    }

    return buildOversizedChatToolResult(
      TOOL_NAME,
      'SQL_RESULT_TOO_LARGE',
      'SQL 查询结果超出 16 KiB 工具返回上限，未返回本次数据',
      ['减少 SELECT 列数、增加 WHERE/LIMIT 过滤或调小 maxRows 后重试'],
      context.policyDecision,
    );
  },
};

toolCatalog.register(executeSqlReadonlyTool);
