/**
 * Four-Engine Read-Only Database Diagnostic Agent Tools (PR 4 / #1186)
 *
 * 1. `slide_explain_sql` (execute / never): JSON EXPLAIN plan for a single safe SELECT
 * 2. `slide_get_schema_objects` (execute / never): paginated schema & table catalog
 * 3. `slide_get_db_snapshots` (read / never): HertzBeat monitoring snapshots (sessions / topsql / capacity)
 */

import { getAdapterCapability } from '../../adapters/capability-matrix.js';
import { ActorAuthenticationError, type ActorContext } from '../../auth/actor-context.js';
import { hasPermission } from '../../auth/require-permission.js';
import { databaseService, type QueryReadIssue } from '../../database-service.js';
import { instanceDatabaseService } from '../../instance-database-service.js';
import {
  databaseSnapshotError,
  databaseSnapshotErrors,
  projectDatabaseCapacity,
  projectDatabaseRanking,
  projectDatabaseSessions,
  readDatabaseSnapshot,
} from '../../monitoring/hertzbeat/database-snapshots.js';
import { redactSensitiveText } from '../../security/log-redaction.js';
import { redactSensitiveData } from '../../security/sensitive-data.js';
import { classifySql } from '../../sql-validator.js';
import { toolCatalog } from '../catalog.js';
import { rejectPlaintextCredentialArgs } from '../credential-guard.js';
import {
  MAX_CHAT_RESULT_BYTES,
  buildOversizedChatToolResult,
  fitsChatToolResultBudget,
  truncateUtf8Text,
} from '../tool-result-budget.js';
import type { AnyAgentTool, ToolExecutionContext, ToolResult } from '../types.js';

const MAX_SQL_BYTES = 64 * 1024;
const ALLOWED_EXPLAIN_KEYS = new Set(['instance_id', 'sql', 'database']);
const ALLOWED_SCHEMA_KEYS = new Set(['instance_id', 'database', 'objectType', 'keyword', 'include_columns', 'limit', 'offset']);
const ALLOWED_SNAPSHOT_KEYS = new Set(['instance_id', 'kind', 'limit']);
const ALLOWED_SCHEMA_OBJECT_TYPES = new Set(['all', 'schema', 'table']);
const ALLOWED_SNAPSHOT_KINDS = new Set(['sessions', 'topsql', 'capacity']);

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function actorCanAccessInstance(actor: ActorContext, instanceId: number, permission: 'instance:view' | 'instance:query'): boolean {
  if (actor.resourceBoundary && !actor.resourceBoundary.instanceIds.includes(instanceId)) return false;
  const isAdmin = actor.username.toLowerCase() === 'admin' || actor.roles.includes('admin');
  if (isAdmin) return true;
  const perms = new Set(actor.permissions);
  if (!hasPermission(perms, permission)) return false;
  if (hasPermission(perms, 'instance:*')) return true;
  return Boolean(actor.instanceScopes[instanceId]);
}

function guardDirectDbActor(
  args: Record<string, unknown>,
  context: ToolExecutionContext | undefined,
  permission: 'instance:view' | 'instance:query',
  allowedKeys: ReadonlySet<string>,
): { actor: ActorContext; instanceId: number } | { error: ToolResult } {
  const credentialViolation = rejectPlaintextCredentialArgs(args, {
    allowCredentialRef: false,
    message: '禁止向数据库只读诊断工具传递任何凭据或敏感参数',
    nextActions: ['只读诊断工具自动使用已纳管实例配置，无需传递凭据'],
  });
  if (credentialViolation) return { error: credentialViolation };

  if (!context?.actor) {
    return { error: { success: false, status: 'error', error: '缺少认证执行上下文', errorCode: 'MISSING_ACTOR' } };
  }
  if (context.actor.principalKind === 'service') {
    return { error: { success: false, status: 'error', error: '服务主体禁止直接调用数据库直连诊断工具', errorCode: 'SERVICE_ACTOR_DENIED' } };
  }
  for (const key of Object.keys(args)) {
    if (!allowedKeys.has(key)) {
      return { error: { success: false, status: 'error', error: `不支持的参数字段：${key}`, errorCode: 'INVALID_ARGUMENTS' } };
    }
  }
  if (!isPositiveSafeInt(args.instance_id)) {
    return { error: { success: false, status: 'error', error: 'instance_id 必须为正整数', errorCode: 'INVALID_ARGUMENTS' } };
  }
  if (context.instanceId !== undefined && context.instanceId !== args.instance_id) {
    return { error: { success: false, status: 'error', error: '实例上下文不一致', errorCode: 'RESOURCE_MISMATCH' } };
  }
  if (!actorCanAccessInstance(context.actor, args.instance_id, permission)) {
    return { error: { success: false, status: 'error', error: '当前账号缺少该实例的访问权限', errorCode: 'RESOURCE_FORBIDDEN' } };
  }
  return { actor: context.actor, instanceId: args.instance_id };
}

function scrubExplainValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') return redactSensitiveText(value);
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return '[CIRCULAR]';
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => scrubExplainValue(item, seen));
    const redacted = redactSensitiveData(value) as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(redacted).map(([k, v]) => [k, scrubExplainValue(v, seen)]),
    );
  } finally {
    seen.delete(value);
  }
}

export const explainSqlTool: AnyAgentTool = {
  name: 'slide_explain_sql',
  description: '获取单条安全 SELECT 查询在目标数据库上的 JSON 执行计划（支持 MySQL/PostgreSQL/Oracle/达梦，按需直连，绝不执行写操作，结果受 16 KiB 预算约束）',
  parameters: {
    type: 'object',
    properties: {
      instance_id: { type: 'number', description: '目标数据库实例 ID（正整数）' },
      sql: { type: 'string', description: '待分析的单条安全 SELECT 语句' },
      database: { type: 'string', description: '可选：目标数据库/Schema 名称' },
    },
    required: ['instance_id', 'sql'],
  },
  group: 'db_ops',
  requiresApproval: false,
  dangerLevel: 1,
  requiredPermissions: ['instance:query'],
  handler: async (args, context): Promise<ToolResult> => {
    const guarded = guardDirectDbActor(args, context, 'instance:query', ALLOWED_EXPLAIN_KEYS);
    if ('error' in guarded) return guarded.error;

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

    let instance: Awaited<ReturnType<typeof instanceDatabaseService.getInstanceById>>;
    try {
      instance = await instanceDatabaseService.getInstanceById(guarded.instanceId);
    } catch {
      return { success: false, status: 'error', error: '无法读取数据库实例配置', errorCode: 'INSTANCE_LOOKUP_UNAVAILABLE' };
    }
    if (!instance || (instance.lifecycle_state && instance.lifecycle_state !== 'available')) {
      return { success: false, status: 'error', error: '目标数据库实例不存在或不可用', errorCode: 'INSTANCE_NOT_FOUND' };
    }
    if (!getAdapterCapability(instance.db_type)?.creatable) {
      return { success: false, status: 'error', error: `当前实例类型 ${instance.db_type} 不支持 EXPLAIN 执行计划`, errorCode: 'UNSUPPORTED_DATABASE_TYPE' };
    }

    const classification = classifySql(args.sql, instance.db_type);
    if (classification.commandType !== 'read' || classification.reasonCode !== 'READ_ONLY') {
      return {
        success: false,
        status: 'error',
        error: `EXPLAIN 仅支持单条安全只读 SELECT（拦截原因：${classification.reasonCode}）`,
        errorCode: 'SQL_READONLY_REJECTED',
        details: { reasonCode: classification.reasonCode, commandType: classification.commandType, dbType: instance.db_type },
      };
    }

    const startedAt = Date.now();
    let explainResult: { plan: any; db_type: string } | null;
    try {
      explainResult = database
        ? await databaseService.getExplainPlanJson(guarded.instanceId, args.sql, database)
        : await databaseService.getExplainPlanJson(guarded.instanceId, args.sql);
    } catch (error) {
      const msg = error instanceof Error ? redactSensitiveText(error.message).slice(0, 512) : '获取执行计划失败';
      return {
        success: false,
        status: 'error',
        error: msg,
        errorCode: 'EXPLAIN_FAILED',
        details: { instanceId: guarded.instanceId, dbType: instance.db_type, durationMs: Date.now() - startedAt },
      };
    }
    const durationMs = Date.now() - startedAt;

    if (!explainResult) {
      return {
        success: false,
        status: 'error',
        error: '无法获取执行计划，实例可能未连接或不支持该查询',
        errorCode: 'SLIDE_DIAGNOSIS_CONNECTION_UNAVAILABLE',
        details: { instanceId: guarded.instanceId, dbType: instance.db_type, durationMs },
      };
    }
    if (explainResult.plan && typeof explainResult.plan === 'object' && typeof explainResult.plan.error === 'string') {
      return {
        success: false,
        status: 'error',
        error: redactSensitiveText(explainResult.plan.error).slice(0, 512),
        errorCode: 'EXPLAIN_FAILED',
        details: { instanceId: guarded.instanceId, dbType: explainResult.db_type, durationMs },
      };
    }

    const scrubbedPlan = scrubExplainValue(explainResult.plan);
    const planJson = JSON.stringify(scrubbedPlan);
    const planBytes = Buffer.byteLength(planJson, 'utf8');

    const fullResult: ToolResult = {
      success: true,
      status: 'success',
      data: {
        instanceId: guarded.instanceId,
        dbType: explainResult.db_type,
        ...(database ? { database } : {}),
        plan: scrubbedPlan,
        planBytes,
        planTruncated: false,
        durationMs,
      },
      summary: `已获取 ${explainResult.db_type} 执行计划（耗时 ${durationMs}ms）`,
      details: { instanceId: guarded.instanceId, dbType: explainResult.db_type, planBytes, planTruncated: false, durationMs },
      next_actions: [],
    };
    if (fitsChatToolResultBudget('slide_explain_sql', fullResult, context?.policyDecision)) {
      return fullResult;
    }

    // Degrade large plans to a UTF-8 bounded preview so the operator still sees the root operators.
    for (const previewBytes of [10 * 1024, 6 * 1024, 3 * 1024, 1024]) {
      const preview = truncateUtf8Text(planJson, previewBytes);
      const degraded: ToolResult = {
        success: true,
        status: 'warning',
        data: {
          instanceId: guarded.instanceId,
          dbType: explainResult.db_type,
          ...(database ? { database } : {}),
          planPreview: preview.text,
          planBytes,
          planTruncated: true,
          durationMs,
        },
        summary: `已获取 ${explainResult.db_type} 执行计划预览（原始 ${planBytes} 字节，已按 16 KiB 预算截断）`,
        details: { instanceId: guarded.instanceId, dbType: explainResult.db_type, planBytes, planTruncated: true, durationMs },
        next_actions: ['执行计划较大已截断；可拆分复杂子查询或在 SQL 工作台查看完整 JSON 计划'],
      };
      if (fitsChatToolResultBudget('slide_explain_sql', degraded, context?.policyDecision)) {
        return degraded;
      }
    }

    return buildOversizedChatToolResult(
      'slide_explain_sql',
      'EXPLAIN_RESULT_TOO_LARGE',
      '执行计划超出 16 KiB 工具返回上限',
      ['请简化查询语句或在 SQL 工作台查看完整执行计划'],
      context?.policyDecision,
    );
  },
};

function mapSchemaIssue(issue: QueryReadIssue): { errorCode: string; error: string } {
  if (issue === 'not-connected') {
    return { errorCode: 'SLIDE_DIAGNOSIS_CONNECTION_UNAVAILABLE', error: '无法获取结构目录，实例未连接' };
  }
  if (issue === 'source-forbidden') {
    return { errorCode: 'SOURCE_PERMISSION_DENIED', error: '目标数据库账号缺少查询结构目录的权限' };
  }
  if (issue === 'source-unavailable') {
    return { errorCode: 'SOURCE_UNAVAILABLE', error: '目标数据库结构目录当前不可用' };
  }
  return { errorCode: 'SOURCE_READ_FAILED', error: '读取数据库结构目录失败' };
}

export const getSchemaObjectsTool: AnyAgentTool = {
  name: 'slide_get_schema_objects',
  description: '读取指定数据库实例的 Schema、表与列结构目录（支持按 database/objectType/keyword 过滤和 limit/offset 分页，受 16 KiB 预算约束）',
  parameters: {
    type: 'object',
    properties: {
      instance_id: { type: 'number', description: '目标数据库实例 ID（正整数）' },
      database: { type: 'string', description: '可选：按 Schema/数据库名精确过滤（大小写不敏感）' },
      objectType: { type: 'string', description: '可选：返回粒度（all/table/schema，默认 all）', enum: ['all', 'schema', 'table'], default: 'all' },
      keyword: { type: 'string', description: '可选：按 Schema 名或表名关键词模糊过滤' },
      include_columns: { type: 'boolean', description: '可选：是否包含列清单，默认 true（超预算时自动降级）', default: true },
      limit: { type: 'number', description: '分页大小（1-100，默认 50）', default: 50 },
      offset: { type: 'number', description: '分页偏移量（>= 0，默认 0）', default: 0 },
    },
    required: ['instance_id'],
  },
  group: 'db_ops',
  requiresApproval: false,
  dangerLevel: 1,
  requiredPermissions: ['instance:view'],
  handler: async (args, context): Promise<ToolResult> => {
    const guarded = guardDirectDbActor(args, context, 'instance:view', ALLOWED_SCHEMA_KEYS);
    if ('error' in guarded) return guarded.error;

    if (args.database !== undefined && (typeof args.database !== 'string' || !args.database.trim() || args.database.length > 128)) {
      return { success: false, status: 'error', error: 'database 参数无效', errorCode: 'INVALID_ARGUMENTS' };
    }
    const objectType = args.objectType === undefined ? 'all' : args.objectType;
    if (typeof objectType !== 'string' || !ALLOWED_SCHEMA_OBJECT_TYPES.has(objectType)) {
      return { success: false, status: 'error', error: 'objectType 必须为 all、schema 或 table', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (args.keyword !== undefined && (typeof args.keyword !== 'string' || args.keyword.length > 128)) {
      return { success: false, status: 'error', error: 'keyword 必须为不超过 128 字符的字符串', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (args.include_columns !== undefined && typeof args.include_columns !== 'boolean') {
      return { success: false, status: 'error', error: 'include_columns 必须为布尔值', errorCode: 'INVALID_ARGUMENTS' };
    }
    const limit = args.limit === undefined ? 50 : args.limit;
    if (!isPositiveSafeInt(limit) || limit > 100) {
      return { success: false, status: 'error', error: 'limit 必须为 1-100 之间的整数', errorCode: 'INVALID_ARGUMENTS' };
    }
    const offset = args.offset === undefined ? 0 : args.offset;
    if (!isNonNegativeSafeInt(offset)) {
      return { success: false, status: 'error', error: 'offset 必须为非负整数', errorCode: 'INVALID_ARGUMENTS' };
    }

    const startedAt = Date.now();
    let issue: QueryReadIssue = 'not-connected';
    let rawSchemas: Awaited<ReturnType<typeof databaseService.getSchemaObjects>>;
    try {
      rawSchemas = await databaseService.getSchemaObjects(guarded.instanceId, (value) => { issue = value; });
    } catch {
      return {
        success: false,
        status: 'error',
        error: '读取数据库结构目录失败',
        errorCode: 'SOURCE_READ_FAILED',
        details: { instanceId: guarded.instanceId, durationMs: Date.now() - startedAt },
      };
    }
    const durationMs = Date.now() - startedAt;

    if (rawSchemas === null) {
      const mapped = mapSchemaIssue(issue);
      return {
        success: false,
        status: 'error',
        error: mapped.error,
        errorCode: mapped.errorCode,
        details: { instanceId: guarded.instanceId, durationMs },
      };
    }

    const dbFilter = typeof args.database === 'string' ? args.database.trim().toLowerCase() : undefined;
    const kwFilter = typeof args.keyword === 'string' && args.keyword.trim() ? args.keyword.trim().toLowerCase() : undefined;
    const includeColumns = args.include_columns !== false;

    const matchingSchemas = rawSchemas.filter((s) => !dbFilter || s.schema.toLowerCase() === dbFilter);

    if (objectType === 'schema') {
      const schemaItems = matchingSchemas
        .filter((s) => !kwFilter || s.schema.toLowerCase().includes(kwFilter))
        .map((s) => ({ schema: s.schema, tableCount: s.tables.length }));
      const page = schemaItems.slice(offset, offset + limit);
      const buildSchemaResult = (items: typeof page, budgetTruncated: boolean): ToolResult => {
        const hasMore = offset + items.length < schemaItems.length;
        return {
          success: true,
          status: budgetTruncated ? 'warning' : 'success',
          data: {
            instanceId: guarded.instanceId,
            objectType: 'schema',
            totalSchemas: matchingSchemas.length,
            total: schemaItems.length,
            limit,
            offset,
            hasMore,
            truncated: budgetTruncated,
            columnsOmitted: false,
            items,
            durationMs,
          },
          summary: `查询到 ${schemaItems.length} 个 Schema（当前返回 ${items.length} 条）`,
          details: { instanceId: guarded.instanceId, total: schemaItems.length, totalSchemas: matchingSchemas.length, returned: items.length, hasMore, truncated: budgetTruncated, columnsOmitted: false, durationMs },
          next_actions: hasMore ? ['使用 offset/limit 翻页或使用 keyword 缩小范围'] : [],
        };
      };
      const full = buildSchemaResult(page, false);
      if (fitsChatToolResultBudget('slide_get_schema_objects', full, context?.policyDecision)) return full;
      for (let len = page.length - 1; len >= 1; len--) {
        const candidate = buildSchemaResult(page.slice(0, len), true);
        if (fitsChatToolResultBudget('slide_get_schema_objects', candidate, context?.policyDecision)) return candidate;
      }
      return buildOversizedChatToolResult(
        'slide_get_schema_objects',
        'SCHEMA_OBJECTS_RESULT_TOO_LARGE',
        '结构目录超出 16 KiB 返回上限',
        ['请缩小 limit 或指定 database/keyword 后重试'],
        context?.policyDecision,
      );
    }

    const flatTables: Array<{
      schema: string;
      table: string;
      columnCount: number;
      columns?: Array<{ name: string; type: string; nullable: boolean }>;
    }> = [];
    for (const s of matchingSchemas) {
      for (const t of s.tables) {
        if (kwFilter && !s.schema.toLowerCase().includes(kwFilter) && !t.name.toLowerCase().includes(kwFilter)) {
          continue;
        }
        flatTables.push({
          schema: s.schema,
          table: t.name,
          columnCount: t.columns.length,
          ...(includeColumns ? { columns: t.columns } : {}),
        });
      }
    }

    const page = flatTables.slice(offset, offset + limit);
    const buildTableResult = (
      items: typeof flatTables,
      columnsOmitted: boolean,
      budgetTruncated: boolean,
    ): ToolResult => {
      const hasMore = offset + items.length < flatTables.length;
      const truncated = columnsOmitted || budgetTruncated;
      const nextActions: string[] = [];
      if (columnsOmitted) nextActions.push('结果集较大已省略列清单；请指定具体 database/keyword 或减小 limit 查看列明细');
      else if (hasMore) nextActions.push('使用 offset/limit 翻页或指定 database/keyword 缩小范围');
      return {
        success: true,
        status: truncated ? 'warning' : 'success',
        data: {
          instanceId: guarded.instanceId,
          objectType,
          totalSchemas: matchingSchemas.length,
          total: flatTables.length,
          limit,
          offset,
          hasMore,
          truncated,
          columnsOmitted,
          items,
          durationMs,
        },
        summary: `查询到 ${flatTables.length} 张表（${matchingSchemas.length} 个 Schema，当前返回 ${items.length} 条${columnsOmitted ? '，已省略列明细' : ''}）`,
        details: {
          instanceId: guarded.instanceId,
          total: flatTables.length,
          totalSchemas: matchingSchemas.length,
          returned: items.length,
          hasMore,
          truncated,
          columnsOmitted,
          durationMs,
        },
        next_actions: nextActions,
      };
    };

    const full = buildTableResult(page, false, false);
    if (fitsChatToolResultBudget('slide_get_schema_objects', full, context?.policyDecision)) return full;

    const stripColumns = (list: typeof flatTables) => list.map(({ schema, table, columnCount }) => ({ schema, table, columnCount }));

    if (includeColumns) {
      const withoutCols = buildTableResult(stripColumns(page), true, false);
      if (fitsChatToolResultBudget('slide_get_schema_objects', withoutCols, context?.policyDecision)) return withoutCols;
    }

    const baseList = includeColumns ? stripColumns(page) : page;
    if (baseList.length > 0) {
      let low = 1;
      let high = baseList.length - 1;
      let best: ToolResult | null = null;
      while (low <= high) {
        const mid = Math.floor((low + high) / 2);
        const candidate = buildTableResult(baseList.slice(0, mid), includeColumns, true);
        if (fitsChatToolResultBudget('slide_get_schema_objects', candidate, context?.policyDecision)) {
          best = candidate;
          low = mid + 1;
        } else {
          high = mid - 1;
        }
      }
      if (best) return best;
    }

    return buildOversizedChatToolResult(
      'slide_get_schema_objects',
      'SCHEMA_OBJECTS_RESULT_TOO_LARGE',
      '结构目录超出 16 KiB 返回上限',
      ['请指定 database/keyword、设置 include_columns=false 或调小 limit 后重试'],
      context?.policyDecision,
    );
  },
};

export const getDbSnapshotsTool: AnyAgentTool = {
  name: 'slide_get_db_snapshots',
  description: '从 HertzBeat 监控采样只读获取数据库活跃会话（sessions）、慢查询指纹排行（topsql）或容量快照（capacity），覆盖 MySQL/PostgreSQL/Oracle/达梦且不直连业务库',
  parameters: {
    type: 'object',
    properties: {
      instance_id: { type: 'number', description: '目标数据库实例 ID（正整数）' },
      kind: {
        type: 'string',
        description: '快照类型：sessions（活跃会话）、topsql（慢查询指纹排行）或 capacity（容量）',
        enum: ['sessions', 'topsql', 'capacity'],
      },
      limit: {
        type: 'number',
        description: '可选（sessions/topsql）：返回条数上限（1-50，默认 20）',
        default: 20,
      },
    },
    required: ['instance_id', 'kind'],
  },
  group: 'db_ops',
  readOnly: true,
  requiresApproval: false,
  dangerLevel: 1,
  requiredPermissions: ['instance:view'],
  handler: async (args, context): Promise<ToolResult> => {
    const credentialViolation = rejectPlaintextCredentialArgs(args, {
      allowCredentialRef: false,
      message: '禁止向数据库快照工具传递任何凭据或敏感参数',
      nextActions: ['快照工具直接读取平台监控采样，无需传递凭据'],
    });
    if (credentialViolation) return credentialViolation;

    if (!context?.actor) {
      return { success: false, status: 'error', error: '缺少认证执行上下文', errorCode: 'MISSING_ACTOR' };
    }
    for (const key of Object.keys(args)) {
      if (!ALLOWED_SNAPSHOT_KEYS.has(key)) {
        return { success: false, status: 'error', error: `不支持的参数字段：${key}`, errorCode: 'INVALID_ARGUMENTS' };
      }
    }
    if (!isPositiveSafeInt(args.instance_id)) {
      return { success: false, status: 'error', error: 'instance_id 必须为正整数', errorCode: 'INVALID_ARGUMENTS' };
    }
    if (context.instanceId !== undefined && context.instanceId !== args.instance_id) {
      return { success: false, status: 'error', error: '实例上下文不一致', errorCode: 'RESOURCE_MISMATCH' };
    }
    if (!actorCanAccessInstance(context.actor, args.instance_id, 'instance:view')) {
      return { success: false, status: 'error', error: '当前账号缺少该实例的查看权限', errorCode: 'RESOURCE_FORBIDDEN' };
    }
    if (typeof args.kind !== 'string' || !ALLOWED_SNAPSHOT_KINDS.has(args.kind)) {
      return { success: false, status: 'error', error: 'kind 必须为 sessions、topsql 或 capacity', errorCode: 'INVALID_ARGUMENTS' };
    }
    const kind = args.kind as 'sessions' | 'topsql' | 'capacity';
    const limit = args.limit === undefined ? 20 : args.limit;
    if (!isPositiveSafeInt(limit) || limit > 50) {
      return { success: false, status: 'error', error: 'limit 必须为 1-50 之间的整数', errorCode: 'INVALID_ARGUMENTS' };
    }

    let snapshot: Awaited<ReturnType<typeof readDatabaseSnapshot>>;
    try {
      snapshot = await readDatabaseSnapshot(args.instance_id, kind, context.actor);
    } catch (error) {
      if (error instanceof ActorAuthenticationError) {
        return { success: false, status: 'error', error: '认证已过期或无效', errorCode: 'AUTH_REQUIRED' };
      }
      if (error instanceof Error && error.message === 'RESOURCE_FORBIDDEN') {
        return { success: false, status: 'error', error: '当前账号无权读取该实例监控快照', errorCode: 'RESOURCE_FORBIDDEN' };
      }
      const code = databaseSnapshotError(error);
      return {
        success: false,
        status: 'error',
        error: databaseSnapshotErrors[code],
        errorCode: code,
        next_actions: code === 'SOURCE_NOT_BOUND'
          ? ['请先为该实例同步或认领 HertzBeat 监控任务']
          : ['核对 HertzBeat 采集状态与样本新鲜度后重试'],
      };
    }

    const observedAt = new Date(snapshot.observedAt).toISOString();

    if (kind === 'capacity') {
      const capacity = projectDatabaseCapacity(snapshot);
      if (!capacity) {
        return {
          success: false,
          status: 'error',
          error: databaseSnapshotErrors.SOURCE_UNAVAILABLE,
          errorCode: 'SOURCE_UNAVAILABLE',
        };
      }
      const res: ToolResult = {
        success: true,
        status: 'success',
        data: {
          instanceId: args.instance_id,
          app: snapshot.app,
          kind,
          observedAt,
          capacity,
        },
        summary: `已读取 ${snapshot.app} 容量快照（${capacity.total_size_gb.toFixed(2)} GB，采样时间 ${observedAt}）`,
        details: { instanceId: args.instance_id, app: snapshot.app, kind, observedAt },
        next_actions: [],
      };
      return fitsChatToolResultBudget('slide_get_db_snapshots', res, context.policyDecision, MAX_CHAT_RESULT_BYTES)
        ? res
        : buildOversizedChatToolResult(
          'slide_get_db_snapshots',
          'DB_SNAPSHOT_RESULT_TOO_LARGE',
          '数据库快照超出 16 KiB 工具返回上限',
          ['请在实例监控详情页查看完整容量明细'],
          context.policyDecision,
        );
    }

    let projected: Array<Record<string, unknown>>;
    try {
      projected = kind === 'sessions'
        ? projectDatabaseSessions(snapshot.rows)
        : projectDatabaseRanking(snapshot.rows);
    } catch {
      return {
        success: false,
        status: 'error',
        error: databaseSnapshotErrors.SOURCE_UNAVAILABLE,
        errorCode: 'SOURCE_UNAVAILABLE',
      };
    }

    const capped = projected.slice(0, limit);
    const buildListResult = (items: Array<Record<string, unknown>>, budgetTruncated: boolean): ToolResult => {
      const truncated = items.length < projected.length || budgetTruncated;
      return {
        success: true,
        status: budgetTruncated ? 'warning' : 'success',
        data: {
          instanceId: args.instance_id,
          app: snapshot.app,
          kind,
          observedAt,
          total: projected.length,
          returned: items.length,
          truncated,
          items,
        },
        summary: `已读取 ${snapshot.app} ${kind === 'sessions' ? '活跃会话' : 'TopSQL 指纹'}快照（共 ${projected.length} 条，返回 ${items.length} 条，采样时间 ${observedAt}）`,
        details: { instanceId: args.instance_id, app: snapshot.app, kind, observedAt, total: projected.length, returned: items.length, truncated },
        next_actions: truncated ? ['已按条数或 16 KiB 预算截断；可调小 limit 或前往监控详情查看完整列表'] : [],
      };
    };

    const full = buildListResult(capped, false);
    if (fitsChatToolResultBudget('slide_get_db_snapshots', full, context.policyDecision)) return full;

    for (let len = capped.length - 1; len >= 1; len--) {
      const candidate = buildListResult(capped.slice(0, len), true);
      if (fitsChatToolResultBudget('slide_get_db_snapshots', candidate, context.policyDecision)) return candidate;
    }

    return buildOversizedChatToolResult(
      'slide_get_db_snapshots',
      'DB_SNAPSHOT_RESULT_TOO_LARGE',
      '数据库快照超出 16 KiB 工具返回上限',
      ['请调小 limit 后重试'],
      context.policyDecision,
    );
  },
};

export const databaseDiagnosticTools = [
  explainSqlTool,
  getSchemaObjectsTool,
  getDbSnapshotsTool,
];

toolCatalog.registerAll(databaseDiagnosticTools);
