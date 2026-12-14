/**
 * SQL 审批服务
 * 高危 SQL 需 DBA 审批后才能执行，LLM 辅助风险评估
 */
import { dbConnection } from './db-connection';
import { databaseService } from './database-service.js';
import { llmService } from './llm-service';
import { sqlExecutor } from './sql-executor';
import { dispatchOrReuse } from './ai-agent-bridge.js';
import {
  hashApprovedSql,
  hashApprovalTargetIdentity,
  isSqlWorkbenchWriteEnabled,
  resolveEffectiveTargetDatabase,
  targetDatabaseMatches,
} from './security/approval-execution-authorizer.js';
import { actorContextService } from './auth/actor-context.js';
import { hasInstanceAccess } from './auth/require-instance-access.js';
import { hasPermission } from './auth/require-permission.js';

export { isSqlWorkbenchWriteEnabled };
import { classifySql, extractSqlReferencedDatabases, hasUnsafeWriteFeatures } from './sql-validator.js';
import { OperationRetryUnavailableError } from './operations/operation-service.js';
import type { Operation } from './operations/types.js';

interface ApprovalRequest {
  id: number;
  instance_id: number;
  sql_text: string;
  sql_hash: string;
  risk_level: 'low' | 'medium' | 'high' | 'critical';
  ai_recommendation: any;
  status: 'pending' | 'executing' | 'approved' | 'rejected' | 'executed' | 'execution_failed' | 'cancelled';
  submitted_by: number | null;
  reviewed_by: number | null;
  review_notes: string | null;
  execution_result: any;
  target_database: string | null;
  target_identity_hash?: string | null;
  authorization_source?: 'human_approval' | 'policy_low_risk';
  operation_id: string | null;
  created_at: string;
  updated_at: string;
}

interface ApprovalLifecycle {
  onClaimed?(request: ApprovalRequest): Promise<void>;
  onExecutionStarted?(request: ApprovalRequest): Promise<void>;
  onCompleted?(
    request: ApprovalRequest,
    result: { success: boolean; error?: string; auditStatus?: 'failed'; auditError?: string },
    executed: boolean,
  ): Promise<void>;
  onRejected?(requestId: number): Promise<void>;
}

interface ApprovalRetryConnection {
  query(sql: string, values?: unknown[]): Promise<[any, unknown?]>;
}

const HIGH_RISK_PATTERNS = [
  /\bDROP\b/i,
  /\bTRUNCATE\b/i,
  /\bALTER\s+(TABLE|DATABASE|SCHEMA)\b/i,
  /\bCREATE\s+(TABLE|DATABASE|SCHEMA|INDEX)\b/i,
  /\bGRANT\b/i,
  /\bREVOKE\b/i,
  /\bDELETE\b/i,
  /\bUPDATE\b/i,
  /\bINSERT\b/i,
  /\bRENAME\b/i,
];

export type ApprovalRiskLevel = 'low' | 'medium' | 'high' | 'critical';
export const SQL_WRITE_POLICY_VERSION = 'sql-write-policy-v1';

export interface SqlWritePolicyDecision {
  eligibleLowRiskPolicy: boolean;
  deterministicRisk: ApprovalRiskLevel;
  policyVersion: string;
  reason: string;
}

const RISK_RANK: Record<ApprovalRiskLevel, number> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
};

const MAX_LOW_RISK_INSERT_ROWS = 1;
const MAX_LOW_RISK_IN_LIST_ITEMS = 50;

/**
 * Strict scalar literal predicate for low-risk policy writes (deny-by-default).
 * Rejects functions, subqueries, column references, and arbitrary expressions.
 */
function isScalarLiteral(node: any): boolean {
  if (!node || typeof node !== 'object') return false;
  switch (node.type) {
    case 'number':
    case 'single_quote_string':
    case 'double_quote_string':
    case 'string':
    case 'bool':
    case 'null':
    case 'default':
      return true;
    case 'unary_expr':
      return (node.operator === '-' || node.operator === '+') && node.expr?.type === 'number';
    default:
      return false;
  }
}

/**
 * Strict column reference check supporting both MySQL (string column) and
 * PostgreSQL ({ expr: { value } }) node-sql-parser AST representations.
 */
function isColumnRef(node: any): boolean {
  if (!node || typeof node !== 'object' || node.type !== 'column_ref') return false;
  if (typeof node.column === 'string' && node.column.trim().length > 0) return true;
  if (typeof node.column?.expr?.value === 'string' && node.column.expr.value.trim().length > 0) return true;
  return false;
}

/**
 * Strict structural allowlist for bounded WHERE predicates in low-risk writes.
 * Only permits explicit AND-conjunctions of:
 *   - `<column_ref> = <scalar_literal>` (or `<scalar_literal> = <column_ref>`)
 *   - `<column_ref> IN (<1..50 scalar_literals>)`
 * Denies OR, !=, <>, NOT, IS NOT NULL, col=col, 1=1, subqueries, and function calls.
 */
function isBoundedWherePredicate(whereNode: any): boolean {
  if (!whereNode || typeof whereNode !== 'object' || whereNode.type !== 'binary_expr') return false;
  const op = String(whereNode.operator ?? '').toUpperCase();
  if (op === 'AND') {
    return isBoundedWherePredicate(whereNode.left) && isBoundedWherePredicate(whereNode.right);
  }
  if (op === '=') {
    return (isColumnRef(whereNode.left) && isScalarLiteral(whereNode.right))
      || (isScalarLiteral(whereNode.left) && isColumnRef(whereNode.right));
  }
  if (op === 'IN') {
    if (!isColumnRef(whereNode.left)) return false;
    const list = whereNode.right;
    if (!list || list.type !== 'expr_list' || !Array.isArray(list.value)) return false;
    if (list.value.length < 1 || list.value.length > MAX_LOW_RISK_IN_LIST_ITEMS) return false;
    return list.value.every((item: any) => isScalarLiteral(item));
  }
  return false;
}

/**
 * Deterministic SQL risk & low-risk write policy evaluator (§6.2).
 * - Safe read-only SELECT (even when string literals contain write keywords) => 'low'
 * - Hard-blocked statements (multi-statement, transaction/session/procedure, locking read,
 *   SELECT INTO, dangerous functions, unclassified, DDL) => 'high', policy ineligible
 * - Strict structural allowlist for policy-eligible low-risk writes:
 *   - Single-table INSERT ... VALUES (1..20 literal rows, no CTE, no ON DUPLICATE KEY UPDATE)
 *   - Single-table UPDATE (no JOIN, no CTE, literal SET values, strict bounded WHERE predicate)
 *   - Single-table DELETE (no JOIN, no CTE, strict bounded WHERE predicate)
 * - All other writes (unbounded/tautological WHERE, JOINs, subqueries, functions) => 'high', policy ineligible
 */
export function evaluateSqlWritePolicy(
  sql: string,
  dialect = 'mysql',
  expectedDatabase?: string | null,
): SqlWritePolicyDecision {
  const classification = classifySql(sql, dialect);
  if (classification.commandType === 'read' && classification.reasonCode === 'READ_ONLY') {
    return {
      eligibleLowRiskPolicy: false,
      deterministicRisk: 'low',
      policyVersion: SQL_WRITE_POLICY_VERSION,
      reason: 'READ_ONLY',
    };
  }
  if (
    classification.reasonCode === 'MULTI_STATEMENT'
    || classification.reasonCode === 'LOCKING_READ'
    || classification.reasonCode === 'SELECT_INTO'
    || classification.reasonCode === 'DANGEROUS_FUNCTION'
    || classification.reasonCode === 'SQL_TOO_LARGE'
    || classification.reasonCode === 'UNSUPPORTED_DIALECT'
    || classification.commandType === 'unknown'
    || classification.commandType === 'ddl'
    || ['transaction', 'session', 'procedure'].includes(classification.commandType)
  ) {
    return {
      eligibleLowRiskPolicy: false,
      deterministicRisk: 'high',
      policyVersion: SQL_WRITE_POLICY_VERSION,
      reason: classification.commandType === 'ddl'
        ? 'DDL_REQUIRES_CONFIRMATION'
        : `DISALLOWED_OR_HIGH_RISK_${classification.reasonCode === 'UNCLASSIFIED' ? classification.commandType.toUpperCase() : classification.reasonCode}`,
    };
  }

  const referencedDbs = extractSqlReferencedDatabases(sql, dialect);
  if (referencedDbs.length > 1) {
    return {
      eligibleLowRiskPolicy: false,
      deterministicRisk: 'high',
      policyVersion: SQL_WRITE_POLICY_VERSION,
      reason: 'MULTI_DATABASE_TARGET_REQUIRES_CONFIRMATION',
    };
  }
  if (referencedDbs.length === 1 && expectedDatabase !== undefined) {
    if (!expectedDatabase || !targetDatabaseMatches(dialect, referencedDbs[0], expectedDatabase)) {
      return {
        eligibleLowRiskPolicy: false,
        deterministicRisk: 'medium',
        policyVersion: SQL_WRITE_POLICY_VERSION,
        reason: 'QUALIFIED_TARGET_DATABASE_MISMATCH',
      };
    }
  } else if (referencedDbs.length === 0 && expectedDatabase === null) {
    return {
      eligibleLowRiskPolicy: false,
      deterministicRisk: 'medium',
      policyVersion: SQL_WRITE_POLICY_VERSION,
      reason: 'TARGET_DATABASE_UNRESOLVED',
    };
  }

  // classification.commandType === 'write'
  const astNode = Array.isArray(classification.ast) ? classification.ast[0] : classification.ast;
  const unsafeFeature = hasUnsafeWriteFeatures(astNode, sql, dialect);
  if (unsafeFeature) {
    return {
      eligibleLowRiskPolicy: false,
      deterministicRisk: 'high',
      policyVersion: SQL_WRITE_POLICY_VERSION,
      reason: `DISALLOWED_OR_HIGH_RISK_${unsafeFeature}`,
    };
  }

  const stmtType = String((astNode as any)?.type ?? '').toLowerCase();

  if (stmtType === 'insert') {
    const tables = (astNode as any)?.table;
    const values = (astNode as any)?.values;
    if ((astNode as any)?.with || (astNode as any)?.on_duplicate_update
      || !Array.isArray(tables) || tables.length !== 1) {
      return {
        eligibleLowRiskPolicy: false,
        deterministicRisk: 'high',
        policyVersion: SQL_WRITE_POLICY_VERSION,
        reason: 'UNSUPPORTED_INSERT_SHAPE',
      };
    }
    if (!values || values.type !== 'values' || !Array.isArray(values.values)) {
      return {
        eligibleLowRiskPolicy: false,
        deterministicRisk: 'high',
        policyVersion: SQL_WRITE_POLICY_VERSION,
        reason: 'BULK_INSERT_SELECT_REQUIRES_CONFIRMATION',
      };
    }
    const rows = values.values;
    const allLiteralRows = rows.length >= 1
      && rows.length <= 20
      && rows.every((row: any) => row?.type === 'expr_list' && Array.isArray(row.value) && row.value.length > 0 && row.value.every((cell: any) => isScalarLiteral(cell)));
    if (!allLiteralRows) {
      return {
        eligibleLowRiskPolicy: false,
        deterministicRisk: 'high',
        policyVersion: SQL_WRITE_POLICY_VERSION,
        reason: 'UNBOUNDED_OR_NON_LITERAL_INSERT',
      };
    }
    // Only a strictly bounded single-row literal INSERT is provably low risk.
    // Multi-row INSERTs remain medium risk and require human approval.
    if (rows.length > MAX_LOW_RISK_INSERT_ROWS) {
      return {
        eligibleLowRiskPolicy: false,
        deterministicRisk: 'medium',
        policyVersion: SQL_WRITE_POLICY_VERSION,
        reason: 'MULTI_ROW_INSERT_REQUIRES_CONFIRMATION',
      };
    }
    return {
      eligibleLowRiskPolicy: true,
      deterministicRisk: 'low',
      policyVersion: SQL_WRITE_POLICY_VERSION,
      reason: 'BOUNDED_SINGLE_INSERT',
    };
  }

  if (stmtType === 'update') {
    const tables = (astNode as any)?.table;
    const setClauses = (astNode as any)?.set;
    const whereNode = (astNode as any)?.where;
    if ((astNode as any)?.with || !Array.isArray(tables) || tables.length !== 1 || tables[0]?.join) {
      return {
        eligibleLowRiskPolicy: false,
        deterministicRisk: 'high',
        policyVersion: SQL_WRITE_POLICY_VERSION,
        reason: 'MULTI_TABLE_UPDATE_REQUIRES_CONFIRMATION',
      };
    }
    if (!Array.isArray(setClauses) || setClauses.length === 0 || !setClauses.every((item: any) => isScalarLiteral(item?.value))) {
      return {
        eligibleLowRiskPolicy: false,
        deterministicRisk: 'high',
        policyVersion: SQL_WRITE_POLICY_VERSION,
        reason: 'NON_LITERAL_UPDATE_REQUIRES_CONFIRMATION',
      };
    }
    if (!isBoundedWherePredicate(whereNode)) {
      return {
        eligibleLowRiskPolicy: false,
        deterministicRisk: 'high',
        policyVersion: SQL_WRITE_POLICY_VERSION,
        reason: 'UNBOUNDED_MUTATION_MISSING_WHERE',
      };
    }
    // Non-unique WHERE columns can match the entire table; static AST cannot prove
    // single-row scope, so bounded UPDATE stays medium risk and requires human approval.
    return {
      eligibleLowRiskPolicy: false,
      deterministicRisk: 'medium',
      policyVersion: SQL_WRITE_POLICY_VERSION,
      reason: 'BOUNDED_UPDATE_REQUIRES_CONFIRMATION',
    };
  }

  if (stmtType === 'delete') {
    const fromTables = (astNode as any)?.from;
    const targetTables = (astNode as any)?.table;
    const whereNode = (astNode as any)?.where;
    if ((astNode as any)?.with
      || !Array.isArray(fromTables) || fromTables.length !== 1 || fromTables[0]?.join
      || (Array.isArray(targetTables) && targetTables.length > 1)) {
      return {
        eligibleLowRiskPolicy: false,
        deterministicRisk: 'high',
        policyVersion: SQL_WRITE_POLICY_VERSION,
        reason: 'MULTI_TABLE_DELETE_REQUIRES_CONFIRMATION',
      };
    }
    if (!isBoundedWherePredicate(whereNode)) {
      return {
        eligibleLowRiskPolicy: false,
        deterministicRisk: 'high',
        policyVersion: SQL_WRITE_POLICY_VERSION,
        reason: 'UNBOUNDED_MUTATION_MISSING_WHERE',
      };
    }
    return {
      eligibleLowRiskPolicy: false,
      deterministicRisk: 'medium',
      policyVersion: SQL_WRITE_POLICY_VERSION,
      reason: 'BOUNDED_DELETE_REQUIRES_CONFIRMATION',
    };
  }

  return {
    eligibleLowRiskPolicy: false,
    deterministicRisk: 'high',
    policyVersion: SQL_WRITE_POLICY_VERSION,
    reason: 'UNSUPPORTED_WRITE_SHAPE',
  };
}

/**
 * Deterministic risk rules establish a non-downgradeable floor.
 * Model recommendations may escalate risk (e.g. low -> medium/high/critical),
 * never lower a deterministic risk classification.
 */
export function resolveApprovalRiskLevel(
  baseRisk: ApprovalRiskLevel,
  modelRisk: unknown,
): ApprovalRiskLevel {
  const normalized = typeof modelRisk === 'string' ? modelRisk.trim().toLowerCase() : '';
  if (normalized === 'low' || normalized === 'medium' || normalized === 'high' || normalized === 'critical') {
    return RISK_RANK[normalized] > RISK_RANK[baseRisk] ? normalized : baseRisk;
  }
  return baseRisk;
}

export function deterministicSqlRiskLevel(sql: string, dialect = 'mysql'): ApprovalRiskLevel {
  const policy = evaluateSqlWritePolicy(sql, dialect);
  if (policy.reason === 'READ_ONLY') return 'low';
  if (policy.deterministicRisk === 'high') return 'high';
  if (isHighRisk(sql) && policy.eligibleLowRiskPolicy === false) return 'high';
  return policy.deterministicRisk;
}

function isHighRisk(sql: string): boolean {
  return HIGH_RISK_PATTERNS.some(p => p.test(sql));
}

class ApprovalService {
  private getPool() { return dbConnection.getPool(); }

  async createRollbackRetry(connection: ApprovalRetryConnection, previous: Operation, operationId: string): Promise<number> {
    const [prevRows] = await connection.query(
      `SELECT a.instance_id, a.target_database, a.target_identity_hash,
              d.db_type, d.host, d.port, d.username, d.database_name, d.lifecycle_state
       FROM approval_requests a
       JOIN database_instances d ON d.id = a.instance_id AND d.lifecycle_state = 'available'
       WHERE a.id = ? AND a.operation_id = ? AND a.submitted_by = ? AND a.instance_id = ? AND a.status = 'execution_failed'`,
      [previous.approvalId, previous.id, previous.actorId, Number(previous.resource.id)],
    );
    const prev = Array.isArray(prevRows) ? prevRows[0] : undefined;
    if (!prev || !prev.target_identity_hash) {
      throw new OperationRetryUnavailableError('Approval retry requires bound target identity');
    }
    const liveHash = hashApprovalTargetIdentity({
      dbType: prev.db_type,
      host: prev.host ?? '',
      port: prev.port ?? 0,
      username: prev.username ?? '',
      instanceDefaultDatabase: prev.database_name || null,
      effectiveDatabase: resolveEffectiveTargetDatabase(prev.db_type, prev.database_name, prev.username, prev.target_database),
    });
    if (liveHash !== String(prev.target_identity_hash)) {
      throw new OperationRetryUnavailableError('Approval retry target identity drifted');
    }
    const [result] = await connection.query(
      `INSERT INTO approval_requests
        (instance_id,sql_text,sql_hash,risk_level,ai_recommendation,status,submitted_by,target_database,target_identity_hash,authorization_source,operation_id)
       SELECT a.instance_id,a.sql_text,a.sql_hash,a.risk_level,a.ai_recommendation,'pending',a.submitted_by,a.target_database,a.target_identity_hash,'human_approval',?
       FROM approval_requests a
       JOIN database_instances d ON d.id = a.instance_id AND d.lifecycle_state = 'available'
       JOIN sql_execution_intents i ON i.approval_request_id = a.id
         AND CAST(i.operation_id AS BINARY) = CAST(a.operation_id AS BINARY)
         AND i.instance_id = a.instance_id AND i.reviewer_id = a.reviewed_by
         AND CAST(COALESCE(i.target_database, '') AS BINARY) = CAST(COALESCE(a.target_database, '') AS BINARY)
       WHERE a.id = ? AND a.operation_id = ? AND a.submitted_by = ? AND a.instance_id = ?
         AND a.status = 'execution_failed' AND a.target_identity_hash IS NOT NULL AND i.state = 'rolled_back'
         AND CAST(i.sql_text AS BINARY) = CAST(a.sql_text AS BINARY)`,
      [operationId, previous.approvalId, previous.id, previous.actorId, Number(previous.resource.id)],
    );
    const approvalId = Number(result.insertId);
    if (Number(result.affectedRows) !== 1 || !Number.isSafeInteger(approvalId) || approvalId <= 0) {
      throw new OperationRetryUnavailableError('Approval retry requires confirmed rollback');
    }
    await connection.query(
      "INSERT INTO approval_events (request_id,event_type,event_data,created_by) VALUES (?,'submitted',?,?)",
      [approvalId, JSON.stringify({ previousApprovalId: previous.approvalId, previousOperationId: previous.id }), previous.actorId],
    );
    return approvalId;
  }

  /**
   * 提交 SQL 审批
   */
  async submitForApproval(data: {
    instance_id: number;
    sql_text: string;
    submitted_by?: number;
    target_database?: string;
    operation_id?: string;
    dialect?: string;
  }): Promise<{
    request_id?: number;
    risk_level: string;
    ai_recommendation?: any;
    requires_approval: boolean;
    auto_approved?: boolean;
    target_database?: string | null;
    target_identity_hash?: string;
  }> {
    const { instance_id, sql_text, submitted_by, target_database, operation_id, dialect = 'mysql' } = data;
    const sqlHash = hashApprovedSql(sql_text);

    // SELECT 直接放行（AST 证实为安全单条只读查询，即使字符串常量含写入关键字也不误判）
    const classification = classifySql(sql_text, dialect);
    if (classification.commandType === 'read' && classification.reasonCode === 'READ_ONLY') {
      return { requires_approval: false, auto_approved: true, risk_level: 'low' };
    }

    // Freeze target identity BEFORE any slow LLM risk evaluation so mid-submission
    // default-database changes cannot silently bind or execute against a different DB.
    const pool = this.getPool();
    let initialTarget: {
      effectiveDatabase: string | null;
      identityHash: string;
      dbType: string;
      instanceDefaultDatabase: string | null;
    } | null = null;
    let effectiveTargetArg = target_database;
    if (pool) {
      initialTarget = await this.resolveTargetBinding(pool, instance_id, target_database);
      if (!initialTarget) {
        throw new Error('SQL_TARGET_IDENTITY_UNAVAILABLE');
      }
      if (
        initialTarget.dbType.toLowerCase() === 'postgresql'
        && target_database
        && initialTarget.instanceDefaultDatabase
        && target_database !== initialTarget.instanceDefaultDatabase
      ) {
        throw new Error('SQL_TARGET_DATABASE_MISMATCH');
      }
      const referencedDbs = extractSqlReferencedDatabases(sql_text, initialTarget.dbType || dialect);
      if (referencedDbs.length > 1) {
        throw new Error('SQL_TARGET_DATABASE_MISMATCH');
      }
      if (referencedDbs.length === 1) {
        const qualifiedDb = referencedDbs[0];
        if (target_database && !targetDatabaseMatches(initialTarget.dbType, qualifiedDb, target_database)) {
          throw new Error('SQL_TARGET_DATABASE_MISMATCH');
        }
        if (
          !target_database
          && (!initialTarget.effectiveDatabase || !targetDatabaseMatches(initialTarget.dbType, qualifiedDb, initialTarget.effectiveDatabase))
        ) {
          if (
            initialTarget.dbType.toLowerCase() === 'postgresql'
            && initialTarget.instanceDefaultDatabase
            && qualifiedDb !== initialTarget.instanceDefaultDatabase
          ) {
            throw new Error('SQL_TARGET_DATABASE_MISMATCH');
          }
          effectiveTargetArg = qualifiedDb;
          initialTarget = await this.resolveTargetBinding(pool, instance_id, qualifiedDb);
          if (!initialTarget) {
            throw new Error('SQL_TARGET_IDENTITY_UNAVAILABLE');
          }
        }
      }
    }

    // LLM 风险评估
    let aiRecommendation = null;
    try {
      const llmResult = await llmService.chatWithTracking(
        [{ role: 'user', content: sql_text }],
        { purpose: 'sql_approval', temperature: 0.1, maxTokens: 4096, system: '你是数据库安全审核专家。评估以下 SQL 的风险等级（low/medium/high/critical），给出建议（approve/reject）和理由。只返回 JSON: {"risk_level":"...","recommendation":"...","reasoning":"..."}' },
      );
      if (llmResult?.content) {
        const jsonMatch = llmResult.content.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          try {
            aiRecommendation = JSON.parse(jsonMatch[0]);
          } catch {
            console.warn('LLM 返回了无效 JSON，降级为模式匹配风险判断');
          }
        }
      }
    } catch (err) {
      console.warn('LLM 不可用，降级为模式匹配风险判断:', err);
    }

    const baseRiskLevel = deterministicSqlRiskLevel(sql_text, initialTarget?.dbType || dialect);
    const riskLevel = resolveApprovalRiskLevel(baseRiskLevel, aiRecommendation?.risk_level);

    // 写入数据库
    if (!pool || !initialTarget) return { requires_approval: true, risk_level: riskLevel, ai_recommendation: aiRecommendation };

    // Re-verify target binding after slow LLM evaluation: if instance default DB
    // or connection metadata drifted during evaluation, fail closed and force re-evaluation.
    const postEvalTarget = await this.resolveTargetBinding(pool, instance_id, effectiveTargetArg);
    if (!postEvalTarget) {
      throw new Error('SQL_TARGET_IDENTITY_UNAVAILABLE');
    }
    if (
      postEvalTarget.identityHash !== initialTarget.identityHash
      || (postEvalTarget.effectiveDatabase || '') !== (initialTarget.effectiveDatabase || '')
    ) {
      throw new Error('SQL_TARGET_IDENTITY_DRIFT');
    }
    const persistedTargetDb = initialTarget.effectiveDatabase;
    const targetIdentityHash = initialTarget.identityHash;

    const [result] = await pool.execute(
      `INSERT INTO approval_requests (instance_id, sql_text, sql_hash, risk_level, ai_recommendation, status, submitted_by, target_database, target_identity_hash, authorization_source, operation_id)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, 'human_approval', ?)`,
      [instance_id, sql_text, sqlHash, riskLevel, aiRecommendation ? JSON.stringify(aiRecommendation) : null, submitted_by || null, persistedTargetDb, targetIdentityHash, operation_id ?? null],
    ) as any;

    const requestId = (result as any).insertId;

    // 写入提交审批事件
    if (requestId) {
      await this.writeEvent(requestId, 'submitted', {}, submitted_by || null);

      // 如果 AI 分析完成，写入 AI 风险评估事件
      if (aiRecommendation) {
        await this.writeEvent(requestId, 'ai_reviewed', {
          risk_level: riskLevel,
          recommendation: aiRecommendation.recommendation,
          reasoning: aiRecommendation.reasoning,
        }, submitted_by || null);
      }
    }

    return {
      request_id: result.insertId,
      risk_level: riskLevel,
      ai_recommendation: aiRecommendation,
      requires_approval: true,
      target_database: persistedTargetDb,
      target_identity_hash: targetIdentityHash,
    };
  }

  /**
   * 审批人审核
   */
  async reviewRequest(requestId: number, review: {
    action: 'approve' | 'reject';
    reviewed_by?: number;
    notes?: string;
    execute_after_approve?: boolean;
  }, lifecycle?: ApprovalLifecycle): Promise<{
    success: boolean;
    error?: string;
    auditStatus?: 'failed';
    auditError?: string;
    execution_result?: any;
  }> {
    const pool = this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' };

    if (review.action === 'reject') {
      const [result] = await pool.execute(
        'UPDATE approval_requests SET status = ?, reviewed_by = ?, review_notes = ? WHERE id = ? AND status = ?',
        ['rejected', review.reviewed_by || null, review.notes || null, requestId, 'pending']
      ) as any;
      if (result.affectedRows === 0) return { success: false, error: '审批请求不存在或已处理' };
      await this.writeEvent(requestId, 'rejected', { notes: review.notes }, review.reviewed_by);
      await lifecycle?.onRejected?.(requestId);
      return { success: true };
    }

    if (review.execute_after_approve !== false && databaseService.isPersistentConnectionsDisabled()) {
      return { success: false, error: 'DATABASE_INVESTIGATION_ONLY' };
    }

    // This read supplies the command text only. It does not authorize work;
    // the following compare-and-swap is the only side-effect gate.
    const [rows] = await pool.execute('SELECT * FROM approval_requests WHERE id = ? AND status = ?', [requestId, 'pending']) as any;
    const req = rows[0] as ApprovalRequest;
    if (!req) return { success: false, error: '审批请求不存在或已处理' };

    // Before claiming or dispatching, enforce fail-closed target binding,
    // real-time per-driver write gate, and live reviewer write permission.
    let liveTarget: { effectiveDatabase: string | null; identityHash: string; dbType: string } | null = null;
    if (review.execute_after_approve !== false) {
      if (!req.target_identity_hash) {
        return {
          success: false,
          error: 'SQL_TARGET_BINDING_REQUIRED',
          execution_result: { success: false, executionState: 'not_started', retryable: false, error: 'SQL_TARGET_BINDING_REQUIRED' },
        };
      }
      try {
        liveTarget = await this.resolveTargetBinding(pool, req.instance_id, req.target_database || undefined);
      } catch {
        return {
          success: false,
          error: 'SQL_TARGET_IDENTITY_UNAVAILABLE',
          execution_result: { success: false, executionState: 'not_started', retryable: false, error: 'SQL_TARGET_IDENTITY_UNAVAILABLE' },
        };
      }
      if (!liveTarget || liveTarget.identityHash !== req.target_identity_hash) {
        return {
          success: false,
          error: 'SQL_TARGET_IDENTITY_DRIFT',
          execution_result: { success: false, executionState: 'not_started', retryable: false, error: 'SQL_TARGET_IDENTITY_DRIFT' },
        };
      }
      if (!isSqlWorkbenchWriteEnabled(liveTarget.dbType)) {
        return {
          success: false,
          error: 'SQL_WORKBENCH_WRITE_DISABLED',
          execution_result: { success: false, executionState: 'not_started', retryable: false, error: 'SQL_WORKBENCH_WRITE_DISABLED' },
        };
      }
      if (!review.reviewed_by || !(await this.hasLiveActorWritePermission(review.reviewed_by, req.instance_id, 'approval:approve'))) {
        return {
          success: false,
          error: 'INSTANCE_SCOPE_REVOKED',
          execution_result: { success: false, executionState: 'not_started', retryable: false, error: 'INSTANCE_SCOPE_REVOKED' },
        };
      }
    }

    // Atomically claim pending work before an external side effect. Only the
    // request that changes one row is allowed to invoke the target driver.
    const [claim] = await pool.execute(
      'UPDATE approval_requests SET status = ?, reviewed_by = ?, review_notes = ? WHERE id = ? AND status = ?',
      ['executing', review.reviewed_by || null, review.notes || null, requestId, 'pending'],
    ) as any;
    if (claim.affectedRows === 0) return { success: false, error: '审批请求不存在或已被认领' };
    let stage = 'operation_claim';
    let executorEntered = false;
    let terminalPersisted = false;
    let execResult: Awaited<ReturnType<typeof sqlExecutor.executeSql>> | null = null;
    try {
      await this.writeEvent(requestId, 'claimed', { execute_after_approve: review.execute_after_approve !== false }, review.reviewed_by);
      await lifecycle?.onClaimed?.(req);
      if (review.execute_after_approve !== false) {
        stage = 'operation_start';
        await lifecycle?.onExecutionStarted?.(req);
        const gateReason = !liveTarget || !isSqlWorkbenchWriteEnabled(liveTarget.dbType)
          ? 'SQL_WORKBENCH_WRITE_DISABLED'
          : (!review.reviewed_by || !(await this.hasLiveActorWritePermission(review.reviewed_by, req.instance_id, 'approval:approve')))
            ? 'INSTANCE_SCOPE_REVOKED'
            : null;
        if (gateReason) {
          execResult = { success: false, executionState: 'not_started', retryable: false, error: gateReason };
        } else {
          stage = 'sql_execution';
          executorEntered = true;
          execResult = await sqlExecutor.executeSql(req.instance_id, req.sql_text, {
            userId: String(review.reviewed_by || ''),
            username: 'dba-approver',
            database: req.target_database || undefined,
            approvalGrant: {
              approvalRequestId: requestId,
              operationId: req.operation_id || '',
              reviewerId: Number(review.reviewed_by || 0),
            },
          });
        }
        stage = 'outcome_persistence';
        if (execResult.executionState === 'unknown') {
          // Keep approval and operation claimed. A failed audit is not a rollback.
          await pool.execute('UPDATE approval_requests SET execution_result = ? WHERE id = ?',
            [JSON.stringify(execResult), requestId]);
          await this.writeEvent(requestId, 'reconciliation_required', execResult, review.reviewed_by);
          return { success: false, error: execResult.error, execution_result: execResult };
        }
        const status = execResult.success ? 'executed' : 'execution_failed';
        const rollbackInfo = {
          available: false,
          executed_at: new Date().toISOString(),
          reason: 'ROLLBACK_SQL_NOT_PROVIDED',
        };
        await pool.execute(
          'UPDATE approval_requests SET status = ?, reviewed_by = ?, review_notes = ?, execution_result = ?, rollback_info = ? WHERE id = ?',
          [status, review.reviewed_by || null, review.notes || null,
           JSON.stringify(execResult), JSON.stringify(rollbackInfo), requestId]
        );
        terminalPersisted = true;
        let auditFailed = false;
        let auditError: string | undefined;
        const recordPostCommitEvent = async (eventType: string, eventData: unknown) => {
          const ev = await this.writeEventChecked(requestId, eventType, eventData, review.reviewed_by);
          if (!ev.ok) {
            const detail = ev.error || 'APPROVAL_EVENT_WRITE_FAILED';
            auditFailed = true;
            auditError = auditError ? `${auditError}; ${eventType}:${detail}` : `${eventType}:${detail}`;
          }
        };
        await recordPostCommitEvent('approved', { execute_after_approve: true });
        if (execResult.success) {
          await recordPostCommitEvent('executed', { rows: execResult.rowCount, duration: execResult.duration_ms });
        } else {
          await recordPostCommitEvent('execution_failed', { error: execResult.error });
        }
        let finalExecResult: Record<string, any> = execResult;
        if (auditFailed) {
          finalExecResult = {
            ...execResult,
            auditStatus: 'failed' as const,
            auditError,
            reconciliationRequired: true,
          };
          await pool.execute(
            'UPDATE approval_requests SET execution_result = ? WHERE id = ?',
            [JSON.stringify(finalExecResult), requestId],
          ).catch(() => undefined);
          await this.writeEvent(requestId, 'reconciliation_required', finalExecResult, review.reviewed_by);
        }
        const success = execResult.success;
        stage = 'operation_completion';
        await lifecycle?.onCompleted?.(
          req,
          { success, error: execResult?.error, ...(auditFailed ? { auditStatus: 'failed', auditError } : {}) },
          true,
        );
        return {
          success,
          ...(success ? {} : { error: execResult?.error }),
          ...(auditFailed ? { auditStatus: 'failed' as const, auditError } : {}),
          execution_result: finalExecResult,
        };
      } else {
        stage = 'outcome_persistence';
        // 纯审批，不自动执行
        await pool.execute(
          'UPDATE approval_requests SET status = ?, reviewed_by = ?, review_notes = ? WHERE id = ?',
          ['approved', review.reviewed_by || null, review.notes || null, requestId]
        );
        terminalPersisted = true;
        const approvedEv = await this.writeEventChecked(requestId, 'approved', { execute_after_approve: false }, review.reviewed_by);
        const auditFailed = !approvedEv.ok;
        const auditError = approvedEv.ok ? undefined : `approved:${approvedEv.error || 'APPROVAL_EVENT_WRITE_FAILED'}`;
        if (auditFailed) {
          await this.writeEvent(requestId, 'reconciliation_required', { auditStatus: 'failed', auditError }, review.reviewed_by);
        }
        stage = 'operation_completion';
        await lifecycle?.onCompleted?.(
          req,
          { success: true, ...(auditFailed ? { auditStatus: 'failed', auditError } : {}) },
          false,
        );
        return {
          success: true,
          ...(auditFailed ? { auditStatus: 'failed' as const, auditError } : {}),
          execution_result: execResult,
        };
      }
    } catch (error) {
      // Once the executor was entered, a thrown error is not proof that SQL was
      // never sent. Distinguish a confirmed target commit whose approval/audit
      // writeback failed (§6.3: keep succeeded fact, mark audit failed, forbid
      // replay) from an unknown target outcome.
      const message = error instanceof Error ? error.message : 'Approval lifecycle failed';
      const targetCommitted = Boolean(execResult?.success && execResult?.executionState === 'succeeded');
      const executionResult = {
        success: targetCommitted,
        executionState: targetCommitted
          ? 'succeeded'
          : terminalPersisted
            ? execResult?.executionState ?? (execResult?.success ? 'succeeded' : 'not_started')
            : executorEntered ? 'unknown' : 'not_started',
        retryable: false,
        operationId: req.operation_id,
        ...(targetCommitted ? { auditStatus: 'failed' as const, auditError: message } : {}),
        error: message,
        stage,
        observedResult: execResult,
        ...(executorEntered || terminalPersisted ? { reconciliationRequired: true } : {}),
        persistenceError: undefined as string | undefined,
      };
      try {
        if (!executorEntered && !terminalPersisted) {
          await pool.execute(
            'UPDATE approval_requests SET status = ?, execution_result = ? WHERE id = ? AND status = ?',
            ['execution_failed', JSON.stringify(executionResult), requestId, 'executing'],
          );
        } else {
          // Preserve any committed terminal state when a completion hook or
          // terminal writeback fails.
          await pool.execute('UPDATE approval_requests SET execution_result = ? WHERE id = ?',
            [JSON.stringify(executionResult), requestId]);
        }
      } catch (persistenceError) {
        executionResult.persistenceError = persistenceError instanceof Error ? persistenceError.message : 'Outcome persistence failed';
      }
      await this.writeEvent(requestId, executorEntered || terminalPersisted || executionResult.persistenceError
        ? 'reconciliation_required' : 'execution_failed', executionResult, review.reviewed_by);
      // When target commit is confirmed succeeded but approval status persistence failed,
      // still settle the operation to succeeded with auditStatus='failed' so readers do not
      // observe a permanently running operation after a committed database write (§6.3).
      if (targetCommitted && stage !== 'operation_completion') {
        try {
          await lifecycle?.onCompleted?.(
            req,
            { success: true, auditStatus: 'failed', auditError: message },
            review.execute_after_approve !== false,
          );
        } catch (completionErr) {
          const compMsg = completionErr instanceof Error ? completionErr.message : 'operation_completion_failed';
          executionResult.auditError = `${message}; ${compMsg}`;
        }
      }
      return {
        success: targetCommitted,
        error: message,
        ...(targetCommitted ? { auditStatus: 'failed' as const, auditError: executionResult.auditError ?? message } : {}),
        execution_result: executionResult,
      };
    }
  }

  /**
   * 获取待审批列表
   */
  async getPendingRequests(allowedInstanceIds: readonly number[] | null = null): Promise<ApprovalRequest[]> {
    const pool = this.getPool();
    if (!pool) return [];
    const scopeSql = allowedInstanceIds === null
      ? ''
      : allowedInstanceIds.length > 0
        ? ` AND instance_id IN (${allowedInstanceIds.map(() => '?').join(', ')})`
        : ' AND 1 = 0';
    const [rows] = await pool.execute(
      `SELECT * FROM approval_requests WHERE status = ?${scopeSql} ORDER BY created_at DESC`,
      ['pending', ...(allowedInstanceIds ?? [])]
    ) as any;
    return rows;
  }

  /**
   * 获取已处理的审批历史
   */
  async getProcessedRequests(limit = 50, allowedInstanceIds: readonly number[] | null = null): Promise<ApprovalRequest[]> {
    const pool = this.getPool();
    if (!pool) return [];
    const safeLimit = Math.min(Math.max(1, limit), 200);
    const scopeSql = allowedInstanceIds === null
      ? ''
      : allowedInstanceIds.length > 0
        ? ` AND instance_id IN (${allowedInstanceIds.map(() => '?').join(', ')})`
        : ' AND 1 = 0';
    const [rows] = await pool.query(
      `SELECT * FROM approval_requests WHERE status IN ('executing','approved','rejected','executed','execution_failed')${scopeSql} ORDER BY updated_at DESC LIMIT ?`,
      [...(allowedInstanceIds ?? []), safeLimit]
    ) as any;
    return rows;
  }

  /**
   * 获取审批请求详情
   */
  async getRequestById(id: number): Promise<ApprovalRequest | null> {
    const pool = this.getPool();
    if (!pool) return null;
    const [rows] = await pool.execute(
      'SELECT * FROM approval_requests WHERE id = ?', [id]
    ) as any;
    return rows[0] || null;
  }

  private async hasLiveActorWritePermission(
    actorId: number,
    instanceId: number,
    requiredPerm: 'approval:approve' | 'instance:query',
  ): Promise<boolean> {
    if (!Number.isInteger(actorId) || actorId <= 0) return false;
    try {
      const liveActor = await actorContextService.loadActiveActor(actorId);
      if (!liveActor) return false;
      const perms = new Set(liveActor.permissions);
      return hasPermission(perms, requiredPerm) && hasInstanceAccess(liveActor, instanceId, 'read-write');
    } catch {
      return false;
    }
  }

  private async resolveTargetBinding(
    pool: ReturnType<ApprovalService['getPool']>,
    instanceId: number,
    explicitTargetDatabase?: string,
  ): Promise<{
    effectiveDatabase: string | null;
    identityHash: string;
    dbType: string;
    instanceDefaultDatabase: string | null;
  } | null> {
    if (!pool || typeof (pool as any).query !== 'function') {
      throw new Error('SQL_TARGET_IDENTITY_UNAVAILABLE');
    }
    let res: any;
    try {
      res = await (pool as any).query(
        'SELECT id, db_type, host, port, username, database_name, lifecycle_state FROM database_instances WHERE id = ?',
        [instanceId],
      );
    } catch {
      throw new Error('SQL_TARGET_IDENTITY_UNAVAILABLE');
    }
    const inst = Array.isArray(res?.[0]) ? res[0][0] : undefined;
    if (!inst || !inst.db_type) return null;
    if (inst.lifecycle_state && inst.lifecycle_state !== 'available') return null;
    const instanceDefaultDatabase = inst.database_name ? String(inst.database_name) : null;
    const effectiveDatabase = resolveEffectiveTargetDatabase(
      inst.db_type,
      instanceDefaultDatabase,
      inst.username,
      explicitTargetDatabase,
    );
    const identityHash = hashApprovalTargetIdentity({
      dbType: inst.db_type,
      host: inst.host ?? '',
      port: inst.port ?? 0,
      username: inst.username ?? '',
      instanceDefaultDatabase,
      effectiveDatabase,
    });
    return { effectiveDatabase, identityHash, dbType: String(inst.db_type), instanceDefaultDatabase };
  }

  /**
   * 写入审批事件（非阻断，用于次要补充事件）
   */
  async writeEvent(requestId: number, eventType: string, eventData?: any, userId?: number): Promise<void> {
    const pool = this.getPool();
    if (!pool) return;
    try {
      await pool.execute(
        `INSERT INTO approval_events (request_id, event_type, event_data, created_by, created_at)
         VALUES (?, ?, ?, ?, NOW())`,
        [requestId, eventType, eventData ? JSON.stringify(eventData) : null, userId || null],
      );
    } catch (err) {
      console.error('写入审批事件失败:', err);
    }
  }

  /**
   * 写入审批事件并返回是否成功，用于已提交后可观测审计缺口（§6.3）
   */
  private async writeEventChecked(
    requestId: number,
    eventType: string,
    eventData?: any,
    userId?: number,
  ): Promise<{ ok: boolean; error?: string }> {
    const pool = this.getPool();
    if (!pool) return { ok: false, error: 'APPROVAL_AUDIT_STORAGE_UNAVAILABLE' };
    try {
      const [res] = await pool.execute(
        `INSERT INTO approval_events (request_id, event_type, event_data, created_by, created_at)
         VALUES (?, ?, ?, ?, NOW())`,
        [requestId, eventType, eventData ? JSON.stringify(eventData) : null, userId || null],
      ) as any;
      if (Number(res?.warningStatus ?? 0) > 0) {
        return { ok: false, error: `APPROVAL_EVENT_TRUNCATED:${eventType}` };
      }
      return { ok: true };
    } catch (err: any) {
      console.error('写入审批事件失败:', err);
      return { ok: false, error: err instanceof Error ? err.message : 'APPROVAL_EVENT_WRITE_FAILED' };
    }
  }

  /**
   * 严格写入审批事件（派发前必需记录失败或发生 ENUM 截断警告时强制中止）
   */
  async writeEventStrict(requestId: number, eventType: string, eventData?: any, userId?: number): Promise<void> {
    const pool = this.getPool();
    if (!pool) throw new Error('APPROVAL_AUDIT_STORAGE_UNAVAILABLE');
    const [res] = await pool.execute(
      `INSERT INTO approval_events (request_id, event_type, event_data, created_by, created_at)
       VALUES (?, ?, ?, ?, NOW())`,
      [requestId, eventType, eventData ? JSON.stringify(eventData) : null, userId || null],
    ) as any;
    if (Number(res?.warningStatus ?? 0) > 0) {
      throw new Error(`APPROVAL_EVENT_TRUNCATED:${eventType}`);
    }
  }

  /**
   * 获取审批事件列表
   */
  async getApprovalEvents(requestId: number): Promise<any[]> {
    const pool = this.getPool();
    if (!pool) return [];
    const [rows] = await pool.execute(
      'SELECT * FROM approval_events WHERE request_id = ? ORDER BY created_at ASC',
      [requestId],
    ) as any;
    return rows.map((row: any) => ({
      ...row,
      event_data: typeof row.event_data === 'string' ? JSON.parse(row.event_data) : row.event_data,
    }));
  }

  /**
   * 策略授权低风险写入（§6.2 / §6.3）：
   * 仅允许确定性规则判定的受限低风险 DML（单表 INSERT...VALUES 或带有效 WHERE 的 UPDATE/DELETE），
   * 记录明确标记的策略授权（policy_low_risk + policy_version），绝不伪造人工审批事件，
   * 并沿用 091/154/183 意图账本与未知结果对账语义。
   */
  async executePolicyAuthorizedWrite(data: {
    instance_id: number;
    db_type: string;
    sql_text: string;
    actor_id: number;
    username: string;
    ip_address?: string;
    target_database?: string;
    operation_id: string;
  }): Promise<{
    success: boolean;
    error?: string;
    request_id?: number;
    policy_version?: string;
    authorization_source?: 'policy_low_risk';
    auditStatus?: 'failed';
    auditError?: string;
    execution_result?: Omit<Awaited<ReturnType<typeof sqlExecutor.executeSql>>, 'auditError'> & {
      auditStatus?: 'failed';
      auditError?: string;
      reconciliationRequired?: boolean;
    };
  }> {
    if (databaseService.isPersistentConnectionsDisabled()) {
      return { success: false, error: 'DATABASE_INVESTIGATION_ONLY' };
    }
    if (!isSqlWorkbenchWriteEnabled(data.db_type)) {
      return { success: false, error: `SQL_WORKBENCH_WRITE_DISABLED:${data.db_type}` };
    }
    const pool = this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' };

    let resolvedTarget: {
      effectiveDatabase: string | null;
      identityHash: string;
      dbType: string;
      instanceDefaultDatabase: string | null;
    } | null = null;
    try {
      resolvedTarget = await this.resolveTargetBinding(pool, data.instance_id, data.target_database);
    } catch {
      return {
        success: false,
        error: 'SQL_TARGET_IDENTITY_UNAVAILABLE',
        execution_result: { success: false, executionState: 'not_started', retryable: false, error: 'SQL_TARGET_IDENTITY_UNAVAILABLE' },
      };
    }
    if (!resolvedTarget) {
      return {
        success: false,
        error: 'SQL_TARGET_IDENTITY_UNAVAILABLE',
        execution_result: { success: false, executionState: 'not_started', retryable: false, error: 'SQL_TARGET_IDENTITY_UNAVAILABLE' },
      };
    }
    if (!isSqlWorkbenchWriteEnabled(resolvedTarget.dbType)) {
      return {
        success: false,
        error: `SQL_WORKBENCH_WRITE_DISABLED:${resolvedTarget.dbType}`,
        execution_result: { success: false, executionState: 'not_started', retryable: false, error: 'SQL_WORKBENCH_WRITE_DISABLED' },
      };
    }
    if (
      resolvedTarget.dbType.toLowerCase() === 'postgresql'
      && data.target_database
      && resolvedTarget.instanceDefaultDatabase
      && data.target_database !== resolvedTarget.instanceDefaultDatabase
    ) {
      return {
        success: false,
        error: 'SQL_TARGET_DATABASE_MISMATCH',
        execution_result: { success: false, executionState: 'not_started', retryable: false, error: 'SQL_TARGET_DATABASE_MISMATCH' },
      };
    }
    const policy = evaluateSqlWritePolicy(data.sql_text, resolvedTarget.dbType, resolvedTarget.effectiveDatabase);
    if (!policy.eligibleLowRiskPolicy || policy.deterministicRisk !== 'low') {
      const errCode = policy.reason === 'QUALIFIED_TARGET_DATABASE_MISMATCH' || policy.reason === 'MULTI_DATABASE_TARGET_REQUIRES_CONFIRMATION'
        ? 'SQL_TARGET_DATABASE_MISMATCH'
        : `POLICY_WRITE_DENIED:${policy.reason}`;
      return {
        success: false,
        error: errCode,
        execution_result: { success: false, executionState: 'not_started', retryable: false, error: errCode },
      };
    }
    if (!(await this.hasLiveActorWritePermission(data.actor_id, data.instance_id, 'instance:query'))) {
      return {
        success: false,
        error: 'INSTANCE_SCOPE_REVOKED',
        execution_result: { success: false, executionState: 'not_started', retryable: false, error: 'INSTANCE_SCOPE_REVOKED' },
      };
    }
    const persistedTargetDb = resolvedTarget.effectiveDatabase;
    const targetIdentityHash = resolvedTarget.identityHash;

    const sqlHash = hashApprovedSql(data.sql_text);
    const policyMeta = {
      authorization_source: 'policy_low_risk',
      policy_version: policy.policyVersion,
      reason: policy.reason,
      actor_id: data.actor_id,
    };
    const [inserted] = await pool.execute(
      `INSERT INTO approval_requests
        (instance_id, sql_text, sql_hash, risk_level, ai_recommendation, status, submitted_by, reviewed_by, review_notes, target_database, target_identity_hash, authorization_source, operation_id)
       VALUES (?, ?, ?, 'low', ?, 'executing', ?, NULL, ?, ?, ?, 'policy_low_risk', ?)`,
      [
        data.instance_id,
        data.sql_text,
        sqlHash,
        JSON.stringify(policyMeta),
        data.actor_id,
        `POLICY_LOW_RISK:${policy.policyVersion}`,
        persistedTargetDb,
        targetIdentityHash,
        data.operation_id,
      ],
    ) as any;
    const requestId = Number(inserted?.insertId);
    if (!Number.isSafeInteger(requestId) || requestId <= 0) {
      return { success: false, error: '无法持久化策略授权记录' };
    }

    try {
      await this.writeEventStrict(requestId, 'policy_authorized', policyMeta, data.actor_id);
    } catch (auditErr: any) {
      const preDispatchFailure = {
        success: false,
        executionState: 'not_started' as const,
        retryable: false,
        error: auditErr?.message || 'POLICY_AUDIT_EVENT_PERSIST_FAILED',
      };
      await pool.execute(
        'UPDATE approval_requests SET status = ?, execution_result = ? WHERE id = ?',
        ['execution_failed', JSON.stringify(preDispatchFailure), requestId],
      ).catch(() => undefined);
      return {
        success: false,
        error: preDispatchFailure.error,
        request_id: requestId,
        policy_version: policy.policyVersion,
        authorization_source: 'policy_low_risk',
        execution_result: preDispatchFailure,
      };
    }

    let execResult: Awaited<ReturnType<typeof sqlExecutor.executeSql>>;
    try {
      execResult = await sqlExecutor.executeSql(data.instance_id, data.sql_text, {
        userId: String(data.actor_id),
        username: data.username,
        ipAddress: data.ip_address,
        database: persistedTargetDb || undefined,
        approvalGrant: {
          approvalRequestId: requestId,
          operationId: data.operation_id,
          reviewerId: 0,
          actorId: data.actor_id,
          authorizationSource: 'policy_low_risk',
          policyVersion: policy.policyVersion,
        },
      });
    } catch (execError: any) {
      const unknownResult = {
        success: false,
        executionState: 'unknown' as const,
        error: execError?.message || '策略授权 SQL 执行异常，回执未知，需人工核实',
      };
      await pool.execute('UPDATE approval_requests SET execution_result = ? WHERE id = ?',
        [JSON.stringify(unknownResult), requestId]).catch(() => undefined);
      await this.writeEvent(requestId, 'reconciliation_required', unknownResult, data.actor_id).catch(() => undefined);
      return {
        success: false,
        error: unknownResult.error,
        request_id: requestId,
        policy_version: policy.policyVersion,
        authorization_source: 'policy_low_risk',
        execution_result: unknownResult,
      };
    }

    if (execResult.executionState === 'unknown') {
      await pool.execute('UPDATE approval_requests SET execution_result = ? WHERE id = ?',
        [JSON.stringify(execResult), requestId]).catch(() => undefined);
      await this.writeEvent(requestId, 'reconciliation_required', execResult, data.actor_id).catch(() => undefined);
      return {
        success: false,
        error: execResult.error,
        request_id: requestId,
        policy_version: policy.policyVersion,
        authorization_source: 'policy_low_risk',
        execution_result: execResult,
      };
    }

    const status = execResult.success ? 'executed' : 'execution_failed';
    let auditFailed = false;
    let auditError: string | undefined;
    const appendAuditError = (detail: string) => {
      auditFailed = true;
      auditError = auditError ? `${auditError}; ${detail}` : detail;
    };
    try {
      await pool.execute(
        'UPDATE approval_requests SET status = ?, execution_result = ? WHERE id = ?',
        [status, JSON.stringify(execResult), requestId],
      );
    } catch (persistError: any) {
      appendAuditError(`status_update:${persistError?.message || 'persistence error'}`);
    }
    const postEventType = execResult.success ? 'executed' : 'execution_failed';
    const postEvent = await this.writeEventChecked(
      requestId,
      postEventType,
      execResult.success
        ? { rows: execResult.rowCount, duration: execResult.duration_ms, authorization_source: 'policy_low_risk' }
        : { error: execResult.error, authorization_source: 'policy_low_risk' },
      data.actor_id,
    );
    if (!postEvent.ok) {
      appendAuditError(`${postEventType}:${postEvent.error || 'APPROVAL_EVENT_WRITE_FAILED'}`);
    }
    if (auditFailed) {
      // Preserve known committed outcome instead of downgrading a confirmed execution to unknown.
      const finalAuditError = auditError || 'AUDIT_LOG_FAILED';
      const auditFailedResult = {
        ...execResult,
        auditStatus: 'failed' as const,
        auditError: finalAuditError,
        reconciliationRequired: true,
        error: execResult.success
          ? `SQL 已提交执行，但审批/审计记录回写失败（${finalAuditError}），请核对审计记录`
          : (execResult.error || finalAuditError),
      };
      await pool.execute(
        'UPDATE approval_requests SET execution_result = ? WHERE id = ?',
        [JSON.stringify(auditFailedResult), requestId],
      ).catch(() => undefined);
      await this.writeEvent(requestId, 'reconciliation_required', auditFailedResult, data.actor_id).catch(() => undefined);
      return {
        success: execResult.success,
        error: auditFailedResult.error,
        auditStatus: 'failed' as const,
        auditError: finalAuditError,
        request_id: requestId,
        policy_version: policy.policyVersion,
        authorization_source: 'policy_low_risk',
        execution_result: auditFailedResult,
      };
    }
    return {
      success: execResult.success,
      error: execResult.error,
      request_id: requestId,
      policy_version: policy.policyVersion,
      authorization_source: 'policy_low_risk',
      execution_result: execResult,
    };
  }

  /**
   * 批量审批
   */
  async batchReview(data: {
    items: Array<{ id: number; action: 'approve' | 'reject'; execute_after_approve: boolean }>;
    reviewed_by: number;
    notes: string;
  }, lifecycleFactory?: (item: { id: number; action: 'approve' | 'reject'; execute_after_approve: boolean }) => ApprovalLifecycle): Promise<Array<{ id: number; success: boolean; error?: string; execution_result?: any }>> {
    const results: Array<{ id: number; success: boolean; error?: string; execution_result?: any }> = [];
    for (const item of data.items) {
      try {
        const result = await this.reviewRequest(item.id, {
          action: item.action,
          reviewed_by: data.reviewed_by,
          notes: data.notes,
          execute_after_approve: item.execute_after_approve,
        }, lifecycleFactory?.(item));
        results.push({ id: item.id, ...result });
      } catch (e: any) {
        results.push({ id: item.id, success: false, error: e.message });
      }
    }
    return results;
  }
}

export const approvalService = new ApprovalService();
