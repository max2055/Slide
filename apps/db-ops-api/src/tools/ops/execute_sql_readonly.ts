/** Controlled Read-Only SQL Execution Agent Tool (`execute_sql_readonly`) */
import { getAdapterCapability } from '../../adapters/capability-matrix.js';
import { instanceDatabaseService } from '../../instance-database-service.js';
import { redactSensitiveText } from '../../security/log-redaction.js';
import { redactSensitiveData } from '../../security/sensitive-data.js';
import { sqlExecutor } from '../../sql-executor.js';
import { classifySql } from '../../sql-validator.js';
import { toolCatalog } from '../catalog.js';
import type { AnyAgentTool, ToolResult } from '../types.js';
import { fitListToBudget, guardDbToolActor } from './database_diagnostic_tools.js';

const TOOL_NAME = 'execute_sql_readonly';
const ALLOWED_ARG_KEYS = new Set(['instance_id', 'sql', 'database', 'maxRows', 'timeoutMs']);
const DEFAULT_MAX_ROWS = 50, MAX_ALLOWED_ROWS = 200, DEFAULT_TIMEOUT_MS = 10_000, MIN_TIMEOUT_MS = 1_000, MAX_TIMEOUT_MS = 15_000;
const MAX_CELL_CHARS = 1_024, MAX_SQL_BYTES = 64 * 1024, AGENT_TOOL_IP = 'agent-tool';

const isPositiveSafeInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const fail = (error: string, errorCode: string, details?: Record<string, unknown>, next_actions?: string[]): ToolResult => ({
  success: false, status: 'error', error, errorCode, ...(details ? { details } : {}), ...(next_actions ? { next_actions } : {}),
});

function sanitizeCellValue(value: unknown): unknown {
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return `[binary ${value.byteLength} bytes]`;
  let text: string;
  if (typeof value === 'string') text = redactSensitiveText(value);
  else { try { text = redactSensitiveText(JSON.stringify(redactSensitiveData(value))); } catch { return '[unserializable]'; } }
  return text.length <= MAX_CELL_CHARS ? text : `${text.slice(0, MAX_CELL_CHARS)}... [truncated]`;
}

function sanitizeRows(rows: unknown[]): Record<string, unknown>[] {
  return rows.map((rawRow) => {
    if (!rawRow || typeof rawRow !== 'object' || Array.isArray(rawRow)) return { value: sanitizeCellValue(rawRow) };
    const sanitized: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(rawRow as Record<string, unknown>)) {
      const value = (redactSensitiveData({ [key]: 'probe' }) as Record<string, unknown>)[key] === '[REDACTED]' ? '[REDACTED]' : sanitizeCellValue(val);
      Object.defineProperty(sanitized, key, { value, enumerable: true, writable: true, configurable: true });
    }
    return sanitized;
  });
}

function extractLimitCount(limit: unknown): number | null {
  if (!limit || typeof limit !== 'object') return null;
  const typed = limit as { seperator?: string; value?: Array<{ type?: string; value?: unknown }> };
  if (!Array.isArray(typed.value) || !typed.value.length) return null;
  const raw = (typed.seperator === ',' && typed.value.length >= 2 ? typed.value[1] : typed.value[0])?.value;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  return typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : null;
}

function extractExplicitOuterLimit(ast: unknown): number | null {
  let maxExplicit: number | null = null, cursor: any = Array.isArray(ast) ? ast[0] : ast;
  const seen = new Set<object>();
  while (cursor && typeof cursor === 'object' && !seen.has(cursor)) {
    seen.add(cursor);
    for (const c of [extractLimitCount(cursor.limit), extractLimitCount(cursor._limit)]) {
      if (c !== null && (maxExplicit === null || c > maxExplicit)) maxExplicit = c;
    }
    cursor = cursor._next;
  }
  return maxExplicit;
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
  group: 'db_ops', requiresApproval: false, dangerLevel: 2, requiredPermissions: ['instance:query'],
  handler: async (args, context): Promise<ToolResult> => {
    const guarded = guardDbToolActor(args, context, 'instance:query', ALLOWED_ARG_KEYS, {
      credentialMsg: '禁止向只读 SQL 工具传递任何凭据或敏感参数',
      credentialHint: '只读 SQL 工具自动复用目标实例已纳管的受控连接，无需传递凭据',
      serviceMsg: '服务主体禁止直接调用只读 SQL 直连工具',
      forbiddenMsg: '当前账号缺少该实例的查询权限',
    });
    if (guarded.error) return guarded.error;
    const instanceId = guarded.instanceId!, actor = guarded.actor!;

    if (typeof args.sql !== 'string' || !args.sql.trim()) return fail('sql 必须为非空字符串', 'INVALID_ARGUMENTS');
    if (Buffer.byteLength(args.sql, 'utf8') > MAX_SQL_BYTES) return fail('SQL 长度超出 64 KiB 上限', 'SQL_TOO_LARGE');
    let database: string | undefined;
    if (args.database !== undefined) {
      if (typeof args.database !== 'string' || !args.database.trim() || args.database.trim().length > 128 || /[\0\r\n]/.test(args.database)) return fail('database 名称无效', 'INVALID_ARGUMENTS');
      database = args.database.trim();
    }
    const maxRows = args.maxRows === undefined ? DEFAULT_MAX_ROWS : args.maxRows;
    if (!isPositiveSafeInt(maxRows) || maxRows > MAX_ALLOWED_ROWS) return fail(`maxRows 必须为 1-${MAX_ALLOWED_ROWS} 之间的整数`, 'INVALID_ARGUMENTS');
    const timeoutMs = args.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : args.timeoutMs;
    if (!isPositiveSafeInt(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) return fail(`timeoutMs 必须为 ${MIN_TIMEOUT_MS}-${MAX_TIMEOUT_MS} 之间的整数`, 'INVALID_ARGUMENTS');

    let instance: Awaited<ReturnType<typeof instanceDatabaseService.getInstanceById>>;
    try { instance = await instanceDatabaseService.getInstanceById(instanceId); } catch { return fail('无法读取数据库实例配置', 'INSTANCE_LOOKUP_UNAVAILABLE'); }
    if (!instance || (instance.lifecycle_state && instance.lifecycle_state !== 'available')) return fail('目标数据库实例不存在或不可用', 'INSTANCE_NOT_FOUND');
    if (!getAdapterCapability(instance.db_type)?.creatable) return fail(`当前实例类型 ${instance.db_type} 不支持只读 SQL 查询`, 'UNSUPPORTED_DATABASE_TYPE');

    const cls = classifySql(args.sql, instance.db_type);
    if (cls.commandType !== 'read' || cls.reasonCode !== 'READ_ONLY') {
      return fail(`仅允许单条安全只读 SELECT 查询（拦截原因：${cls.reasonCode}）`, 'SQL_READONLY_REJECTED',
        { reasonCode: cls.reasonCode, commandType: cls.commandType, dbType: instance.db_type },
        ['改写为单条只读 SELECT 查询；写操作或 DDL 请前往人工 SQL 工作台或审批流程处理']);
    }
    const explicitLimit = extractExplicitOuterLimit(cls.ast);
    if (explicitLimit !== null && explicitLimit > maxRows) {
      return fail(`SQL 显式 LIMIT (${explicitLimit}) 超出本次 maxRows (${maxRows}) 上限`, 'SQL_LIMIT_EXCEEDS_MAX_ROWS',
        { explicitLimit, maxRows, dbType: instance.db_type }, [`请将 SQL 中的 LIMIT 调小至 ${maxRows} 以内（工具允许 maxRows 最大为 ${MAX_ALLOWED_ROWS}）`]);
    }

    const execResult = await sqlExecutor.executeSql(instanceId, args.sql, {
      userId: String(actor.userId), username: actor.username, ipAddress: AGENT_TOOL_IP, database, timeoutMs, maxRows,
      dialectHint: instance.db_type as 'mysql' | 'postgresql' | 'oracle' | 'dameng',
    });
    if (!execResult.success) {
      const sanitizedError = (typeof execResult.error === 'string' && execResult.error.trim() ? redactSensitiveText(execResult.error) : 'SQL 执行失败').slice(0, 512);
      const isRejected = typeof execResult.error === 'string' && (execResult.error.startsWith('SQL_STATEMENT_NOT_ALLOWED_') || execResult.error.startsWith('SQL_APPROVAL_REQUIRED_'));
      return fail(sanitizedError, isRejected ? 'SQL_READONLY_REJECTED' : 'SQL_EXECUTION_FAILED',
        { instanceId, dbType: instance.db_type, durationMs: execResult.duration_ms ?? 0 },
        [isRejected ? '请确认 SQL 为单条无锁只读 SELECT 语句' : '核对 SQL 语法、表名、超时设置或目标数据库连通性后重试']);
    }

    const columns = Array.isArray(execResult.columns) ? execResult.columns.map(String) : [];
    const sanitizedRows = sanitizeRows(Array.isArray(execResult.rows) ? execResult.rows : []);
    const durationMs = execResult.duration_ms ?? 0, baseTruncated = Boolean(execResult.truncated);
    return fitListToBudget(TOOL_NAME, sanitizedRows, (keptRows, budgetTruncated) => {
      const omittedRows = sanitizedRows.length - keptRows.length, truncated = baseTruncated || budgetTruncated;
      return {
        success: true, status: truncated ? 'warning' : 'success',
        data: { instanceId, dbType: instance.db_type, ...(database ? { database } : {}), columns, rows: keptRows, rowCount: keptRows.length, totalFetchedRows: sanitizedRows.length, truncated, budgetTruncated, omittedRows, durationMs },
        summary: `只读 SQL 查询完成（${instance.db_type}，返回 ${keptRows.length} 行${truncated ? '，已截断' : ''}，耗时 ${durationMs}ms）`,
        details: { instanceId, dbType: instance.db_type, rowCount: keptRows.length, columnCount: columns.length, truncated, budgetTruncated, omittedRows, durationMs },
        next_actions: truncated ? ['结果已截断；请增加 WHERE 条件、减少返回列或调小 maxRows'] : [],
      };
    }, context?.policyDecision, {
      errorCode: 'SQL_RESULT_TOO_LARGE', message: 'SQL 查询结果超出 16 KiB 工具返回上限，未返回本次数据',
      nextActions: ['减少 SELECT 列数、增加 WHERE/LIMIT 过滤或调小 maxRows 后重试'],
    }, true);
  },
};

toolCatalog.register(executeSqlReadonlyTool);
