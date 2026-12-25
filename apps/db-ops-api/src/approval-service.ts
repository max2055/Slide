import { dbConnection } from './db-connection';
import { databaseService } from './database-service.js';
import { llmService } from './llm-service';
import { sqlExecutor } from './sql-executor';
import { hashApprovedSql, hashApprovalTargetIdentity, isSqlWorkbenchWriteEnabled, resolveEffectiveTargetDatabase, targetDatabaseMatches } from './security/approval-execution-authorizer.js';
import { actorContextService } from './auth/actor-context.js';
import { hasInstanceAccess } from './auth/require-instance-access.js';
import { hasPermission } from './auth/require-permission.js';
import { classifySql, extractSqlReferencedDatabases, hasUnsafeWriteFeatures } from './sql-validator.js';
import { OperationRetryUnavailableError } from './operations/operation-service.js';
import type { Operation } from './operations/types.js';

export { isSqlWorkbenchWriteEnabled };

interface ApprovalRequest {
  id: number; instance_id: number; sql_text: string; sql_hash: string;
  risk_level: 'low' | 'medium' | 'high' | 'critical'; ai_recommendation: any;
  status: 'pending' | 'executing' | 'approved' | 'rejected' | 'executed' | 'execution_failed' | 'cancelled';
  submitted_by: number | null; reviewed_by: number | null; review_notes: string | null; execution_result: any;
  target_database: string | null; target_identity_hash?: string | null;
  authorization_source?: 'human_approval' | 'policy_low_risk'; operation_id: string | null; created_at: string; updated_at: string;
}
interface ApprovalLifecycle {
  onClaimed?(request: ApprovalRequest): Promise<void>;
  onExecutionStarted?(request: ApprovalRequest): Promise<void>;
  onCompleted?(request: ApprovalRequest, result: { success: boolean; error?: string; auditStatus?: 'failed'; auditError?: string }, executed: boolean): Promise<void>;
  onRejected?(requestId: number): Promise<void>;
}
interface ApprovalRetryConnection { query(sql: string, values?: unknown[]): Promise<[any, unknown?]>; }

export type ApprovalRiskLevel = 'low' | 'medium' | 'high' | 'critical';
export const SQL_WRITE_POLICY_VERSION = 'sql-write-policy-v1';
export interface SqlWritePolicyDecision { eligibleLowRiskPolicy: boolean; deterministicRisk: ApprovalRiskLevel; policyVersion: string; reason: string; }

const HIGH_RISK_PATTERNS = [/\bDROP\b/i, /\bTRUNCATE\b/i, /\bALTER\s+(TABLE|DATABASE|SCHEMA)\b/i, /\bCREATE\s+(TABLE|DATABASE|SCHEMA|INDEX)\b/i, /\bGRANT\b/i, /\bREVOKE\b/i, /\bDELETE\b/i, /\bUPDATE\b/i, /\bINSERT\b/i, /\bRENAME\b/i];
const RISK_RANK: Record<ApprovalRiskLevel, number> = { low: 0, medium: 1, high: 2, critical: 3 };
const SCALAR_TYPES = new Set(['number', 'single_quote_string', 'double_quote_string', 'string', 'bool', 'null', 'default']);
const HARD_BLOCK_REASONS = new Set(['MULTI_STATEMENT', 'LOCKING_READ', 'SELECT_INTO', 'DANGEROUS_FUNCTION', 'SQL_TOO_LARGE', 'UNSUPPORTED_DIALECT']);

const isScalarLiteral = (node: any): boolean => Boolean(node && typeof node === 'object' && (SCALAR_TYPES.has(node.type)
  || (node.type === 'unary_expr' && (node.operator === '-' || node.operator === '+') && node.expr?.type === 'number')));
const isColumnRef = (node: any): boolean => Boolean(node?.type === 'column_ref'
  && ((typeof node.column === 'string' && node.column.trim().length > 0) || (typeof node.column?.expr?.value === 'string' && node.column.expr.value.trim().length > 0)));

function isBoundedWherePredicate(node: any): boolean {
  if (!node || typeof node !== 'object' || node.type !== 'binary_expr') return false;
  const op = String(node.operator ?? '').toUpperCase();
  if (op === 'AND') return isBoundedWherePredicate(node.left) && isBoundedWherePredicate(node.right);
  if (op === '=') return (isColumnRef(node.left) && isScalarLiteral(node.right)) || (isScalarLiteral(node.left) && isColumnRef(node.right));
  if (op === 'IN') {
    const list = node.right;
    return isColumnRef(node.left) && list?.type === 'expr_list' && Array.isArray(list.value)
      && list.value.length >= 1 && list.value.length <= 50 && list.value.every(isScalarLiteral);
  }
  return false;
}

const decision = (deterministicRisk: ApprovalRiskLevel, reason: string, eligibleLowRiskPolicy = false): SqlWritePolicyDecision =>
  ({ eligibleLowRiskPolicy, deterministicRisk, policyVersion: SQL_WRITE_POLICY_VERSION, reason });

export function evaluateSqlWritePolicy(sql: string, dialect = 'mysql', expectedDatabase?: string | null): SqlWritePolicyDecision {
  const cls = classifySql(sql, dialect);
  if (cls.commandType === 'read' && cls.reasonCode === 'READ_ONLY') return decision('low', 'READ_ONLY');
  if (HARD_BLOCK_REASONS.has(cls.reasonCode) || ['unknown', 'ddl', 'transaction', 'session', 'procedure'].includes(cls.commandType)) {
    return decision('high', cls.commandType === 'ddl' ? 'DDL_REQUIRES_CONFIRMATION'
      : `DISALLOWED_OR_HIGH_RISK_${cls.reasonCode === 'UNCLASSIFIED' ? cls.commandType.toUpperCase() : cls.reasonCode}`);
  }
  const refDbs = extractSqlReferencedDatabases(sql, dialect);
  if (refDbs.length > 1) return decision('high', 'MULTI_DATABASE_TARGET_REQUIRES_CONFIRMATION');
  if (refDbs.length === 1 && expectedDatabase !== undefined) {
    if (!expectedDatabase || !targetDatabaseMatches(dialect, refDbs[0], expectedDatabase)) return decision('medium', 'QUALIFIED_TARGET_DATABASE_MISMATCH');
  } else if (refDbs.length === 0 && expectedDatabase === null) return decision('medium', 'TARGET_DATABASE_UNRESOLVED');

  const ast = Array.isArray(cls.ast) ? cls.ast[0] : cls.ast;
  const unsafe = hasUnsafeWriteFeatures(ast, sql, dialect);
  if (unsafe) return decision('high', `DISALLOWED_OR_HIGH_RISK_${unsafe}`);

  const stmt = String((ast as any)?.type ?? '').toLowerCase();
  if (stmt === 'insert') {
    const tables = (ast as any)?.table, values = (ast as any)?.values;
    if ((ast as any)?.with || (ast as any)?.on_duplicate_update || !Array.isArray(tables) || tables.length !== 1) return decision('high', 'UNSUPPORTED_INSERT_SHAPE');
    if (values?.type !== 'values' || !Array.isArray(values.values)) return decision('high', 'BULK_INSERT_SELECT_REQUIRES_CONFIRMATION');
    const rows = values.values;
    const allLiteral = rows.length >= 1 && rows.length <= 20
      && rows.every((r: any) => r?.type === 'expr_list' && Array.isArray(r.value) && r.value.length > 0 && r.value.every(isScalarLiteral));
    if (!allLiteral) return decision('high', 'UNBOUNDED_OR_NON_LITERAL_INSERT');
    return rows.length > 1 ? decision('medium', 'MULTI_ROW_INSERT_REQUIRES_CONFIRMATION') : decision('low', 'BOUNDED_SINGLE_INSERT', true);
  }
  if (stmt === 'update') {
    const tables = (ast as any)?.table, sets = (ast as any)?.set;
    if ((ast as any)?.with || !Array.isArray(tables) || tables.length !== 1 || tables[0]?.join) return decision('high', 'MULTI_TABLE_UPDATE_REQUIRES_CONFIRMATION');
    if (!Array.isArray(sets) || !sets.length || !sets.every((s: any) => isScalarLiteral(s?.value))) return decision('high', 'NON_LITERAL_UPDATE_REQUIRES_CONFIRMATION');
    return isBoundedWherePredicate((ast as any)?.where) ? decision('medium', 'BOUNDED_UPDATE_REQUIRES_CONFIRMATION') : decision('high', 'UNBOUNDED_MUTATION_MISSING_WHERE');
  }
  if (stmt === 'delete') {
    const from = (ast as any)?.from, target = (ast as any)?.table;
    if ((ast as any)?.with || !Array.isArray(from) || from.length !== 1 || from[0]?.join || (Array.isArray(target) && target.length > 1))
      return decision('high', 'MULTI_TABLE_DELETE_REQUIRES_CONFIRMATION');
    return isBoundedWherePredicate((ast as any)?.where) ? decision('medium', 'BOUNDED_DELETE_REQUIRES_CONFIRMATION') : decision('high', 'UNBOUNDED_MUTATION_MISSING_WHERE');
  }
  return decision('high', 'UNSUPPORTED_WRITE_SHAPE');
}

export function resolveApprovalRiskLevel(baseRisk: ApprovalRiskLevel, modelRisk: unknown): ApprovalRiskLevel {
  const n = typeof modelRisk === 'string' ? modelRisk.trim().toLowerCase() : '';
  return (n === 'low' || n === 'medium' || n === 'high' || n === 'critical') && RISK_RANK[n] > RISK_RANK[baseRisk] ? n : baseRisk;
}

export function deterministicSqlRiskLevel(sql: string, dialect = 'mysql'): ApprovalRiskLevel {
  const policy = evaluateSqlWritePolicy(sql, dialect);
  if (policy.reason === 'READ_ONLY') return 'low';
  if (policy.deterministicRisk === 'high' || (HIGH_RISK_PATTERNS.some(p => p.test(sql)) && !policy.eligibleLowRiskPolicy)) return 'high';
  return policy.deterministicRisk;
}

const notStarted = (error: string) => ({
  success: false as const, error,
  execution_result: { success: false as const, executionState: 'not_started' as const, retryable: false, error },
});
const scopeClause = (ids: readonly number[] | null) =>
  ids === null ? '' : ids.length > 0 ? ` AND instance_id IN (${ids.map(() => '?').join(', ')})` : ' AND 1 = 0';

class ApprovalService {
  private getPool() { return dbConnection.getPool(); }

  async createRollbackRetry(connection: ApprovalRetryConnection, previous: Operation, operationId: string): Promise<number> {
    const [prevRows] = await connection.query(
      `SELECT a.instance_id, a.target_database, a.target_identity_hash, d.db_type, d.host, d.port, d.username, d.database_name, d.lifecycle_state
       FROM approval_requests a JOIN database_instances d ON d.id = a.instance_id AND d.lifecycle_state = 'available'
       WHERE a.id = ? AND a.operation_id = ? AND a.submitted_by = ? AND a.instance_id = ? AND a.status = 'execution_failed'`,
      [previous.approvalId, previous.id, previous.actorId, Number(previous.resource.id)],
    );
    const prev = Array.isArray(prevRows) ? prevRows[0] : undefined;
    if (!prev?.target_identity_hash) throw new OperationRetryUnavailableError('Approval retry requires bound target identity');
    const liveHash = hashApprovalTargetIdentity({
      dbType: prev.db_type, host: prev.host ?? '', port: prev.port ?? 0, username: prev.username ?? '',
      instanceDefaultDatabase: prev.database_name || null,
      effectiveDatabase: resolveEffectiveTargetDatabase(prev.db_type, prev.database_name, prev.username, prev.target_database),
    });
    if (liveHash !== String(prev.target_identity_hash)) throw new OperationRetryUnavailableError('Approval retry target identity drifted');
    const [result] = await connection.query(
      `INSERT INTO approval_requests (instance_id,sql_text,sql_hash,risk_level,ai_recommendation,status,submitted_by,target_database,target_identity_hash,authorization_source,operation_id)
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
    if (Number(result.affectedRows) !== 1 || !Number.isSafeInteger(approvalId) || approvalId <= 0)
      throw new OperationRetryUnavailableError('Approval retry requires confirmed rollback');
    await connection.query("INSERT INTO approval_events (request_id,event_type,event_data,created_by) VALUES (?,'submitted',?,?)",
      [approvalId, JSON.stringify({ previousApprovalId: previous.approvalId, previousOperationId: previous.id }), previous.actorId]);
    return approvalId;
  }

  async submitForApproval(data: {
    instance_id: number; sql_text: string; submitted_by?: number; target_database?: string; operation_id?: string; dialect?: string;
  }): Promise<{ request_id?: number; risk_level: string; ai_recommendation?: any; requires_approval: boolean; auto_approved?: boolean; target_database?: string | null; target_identity_hash?: string }> {
    const { instance_id, sql_text, submitted_by, target_database, operation_id, dialect = 'mysql' } = data;
    const sqlHash = hashApprovedSql(sql_text);
    const cls = classifySql(sql_text, dialect);
    if (cls.commandType === 'read' && cls.reasonCode === 'READ_ONLY') return { requires_approval: false, auto_approved: true, risk_level: 'low' };

    const pool = this.getPool();
    let initialTarget: { effectiveDatabase: string | null; identityHash: string; dbType: string; instanceDefaultDatabase: string | null } | null = null;
    let effectiveTargetArg = target_database;
    if (pool) {
      initialTarget = await this.resolveTargetBinding(pool, instance_id, target_database);
      if (!initialTarget) throw new Error('SQL_TARGET_IDENTITY_UNAVAILABLE');
      if (initialTarget.dbType.toLowerCase() === 'postgresql' && target_database && initialTarget.instanceDefaultDatabase && target_database !== initialTarget.instanceDefaultDatabase)
        throw new Error('SQL_TARGET_DATABASE_MISMATCH');
      const refDbs = extractSqlReferencedDatabases(sql_text, initialTarget.dbType || dialect);
      if (refDbs.length > 1) throw new Error('SQL_TARGET_DATABASE_MISMATCH');
      if (refDbs.length === 1) {
        const qdb = refDbs[0];
        if (target_database && !targetDatabaseMatches(initialTarget.dbType, qdb, target_database)) throw new Error('SQL_TARGET_DATABASE_MISMATCH');
        if (!target_database && (!initialTarget.effectiveDatabase || !targetDatabaseMatches(initialTarget.dbType, qdb, initialTarget.effectiveDatabase))) {
          if (initialTarget.dbType.toLowerCase() === 'postgresql' && initialTarget.instanceDefaultDatabase && qdb !== initialTarget.instanceDefaultDatabase)
            throw new Error('SQL_TARGET_DATABASE_MISMATCH');
          effectiveTargetArg = qdb;
          initialTarget = await this.resolveTargetBinding(pool, instance_id, qdb);
          if (!initialTarget) throw new Error('SQL_TARGET_IDENTITY_UNAVAILABLE');
        }
      }
    }

    let aiRecommendation: any = null;
    try {
      const llmResult = await llmService.chatWithTracking([{ role: 'user', content: sql_text }], {
        purpose: 'sql_approval', temperature: 0.1, maxTokens: 4096,
        system: '你是数据库安全审核专家。评估以下 SQL 的风险等级（low/medium/high/critical），给出建议（approve/reject）和理由。只返回 JSON: {"risk_level":"...","recommendation":"...","reasoning":"..."}',
      });
      const jsonMatch = llmResult?.content?.match(/\{[\s\S]*\}/);
      if (jsonMatch) { try { aiRecommendation = JSON.parse(jsonMatch[0]); } catch { console.warn('LLM 返回了无效 JSON，降级为模式匹配风险判断'); } }
    } catch (err) { console.warn('LLM 不可用，降级为模式匹配风险判断:', err); }

    const riskLevel = resolveApprovalRiskLevel(deterministicSqlRiskLevel(sql_text, initialTarget?.dbType || dialect), aiRecommendation?.risk_level);
    if (!pool || !initialTarget) return { requires_approval: true, risk_level: riskLevel, ai_recommendation: aiRecommendation };

    const postEval = await this.resolveTargetBinding(pool, instance_id, effectiveTargetArg);
    if (!postEval) throw new Error('SQL_TARGET_IDENTITY_UNAVAILABLE');
    if (postEval.identityHash !== initialTarget.identityHash || (postEval.effectiveDatabase || '') !== (initialTarget.effectiveDatabase || ''))
      throw new Error('SQL_TARGET_IDENTITY_DRIFT');

    const [result] = await pool.execute(
      `INSERT INTO approval_requests (instance_id, sql_text, sql_hash, risk_level, ai_recommendation, status, submitted_by, target_database, target_identity_hash, authorization_source, operation_id)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, 'human_approval', ?)`,
      [instance_id, sql_text, sqlHash, riskLevel, aiRecommendation ? JSON.stringify(aiRecommendation) : null, submitted_by || null, initialTarget.effectiveDatabase, initialTarget.identityHash, operation_id ?? null],
    ) as any;
    const requestId = result.insertId;
    if (requestId) {
      await this.writeEvent(requestId, 'submitted', {}, submitted_by || null);
      if (aiRecommendation) await this.writeEvent(requestId, 'ai_reviewed', { risk_level: riskLevel, recommendation: aiRecommendation.recommendation, reasoning: aiRecommendation.reasoning }, submitted_by || null);
    }
    return { request_id: requestId, risk_level: riskLevel, ai_recommendation: aiRecommendation, requires_approval: true, target_database: initialTarget.effectiveDatabase, target_identity_hash: initialTarget.identityHash };
  }

  async reviewRequest(requestId: number, review: { action: 'approve' | 'reject'; reviewed_by?: number; notes?: string; execute_after_approve?: boolean },
    lifecycle?: ApprovalLifecycle): Promise<{ success: boolean; error?: string; auditStatus?: 'failed'; auditError?: string; execution_result?: any }> {
    const pool = this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' };

    if (review.action === 'reject') {
      const [res] = await pool.execute('UPDATE approval_requests SET status = ?, reviewed_by = ?, review_notes = ? WHERE id = ? AND status = ?',
        ['rejected', review.reviewed_by || null, review.notes || null, requestId, 'pending']) as any;
      if (res.affectedRows === 0) return { success: false, error: '审批请求不存在或已处理' };
      await this.writeEvent(requestId, 'rejected', { notes: review.notes }, review.reviewed_by);
      await lifecycle?.onRejected?.(requestId);
      return { success: true };
    }

    const executeAfter = review.execute_after_approve !== false;
    if (executeAfter && databaseService.isPersistentConnectionsDisabled()) return { success: false, error: 'DATABASE_INVESTIGATION_ONLY' };

    const [rows] = await pool.execute('SELECT * FROM approval_requests WHERE id = ? AND status = ?', [requestId, 'pending']) as any;
    const req = rows[0] as ApprovalRequest;
    if (!req) return { success: false, error: '审批请求不存在或已处理' };

    let liveTarget: { effectiveDatabase: string | null; identityHash: string; dbType: string } | null = null;
    if (executeAfter) {
      if (!req.target_identity_hash) return notStarted('SQL_TARGET_BINDING_REQUIRED');
      try { liveTarget = await this.resolveTargetBinding(pool, req.instance_id, req.target_database || undefined); }
      catch { return notStarted('SQL_TARGET_IDENTITY_UNAVAILABLE'); }
      if (!liveTarget || liveTarget.identityHash !== req.target_identity_hash) return notStarted('SQL_TARGET_IDENTITY_DRIFT');
      if (!isSqlWorkbenchWriteEnabled(liveTarget.dbType)) return notStarted('SQL_WORKBENCH_WRITE_DISABLED');
      if (!review.reviewed_by || !(await this.hasLiveActorWritePermission(review.reviewed_by, req.instance_id, 'approval:approve'))) return notStarted('INSTANCE_SCOPE_REVOKED');
    }

    const [claim] = await pool.execute('UPDATE approval_requests SET status = ?, reviewed_by = ?, review_notes = ? WHERE id = ? AND status = ?',
      ['executing', review.reviewed_by || null, review.notes || null, requestId, 'pending']) as any;
    if (claim.affectedRows === 0) return { success: false, error: '审批请求不存在或已被认领' };

    let stage = 'operation_claim', executorEntered = false, terminalPersisted = false;
    let execResult: Awaited<ReturnType<typeof sqlExecutor.executeSql>> | null = null;
    try {
      await this.writeEvent(requestId, 'claimed', { execute_after_approve: executeAfter }, review.reviewed_by);
      await lifecycle?.onClaimed?.(req);
      if (executeAfter) {
        stage = 'operation_start';
        await lifecycle?.onExecutionStarted?.(req);
        const gateReason = !liveTarget || !isSqlWorkbenchWriteEnabled(liveTarget.dbType) ? 'SQL_WORKBENCH_WRITE_DISABLED'
          : (!review.reviewed_by || !(await this.hasLiveActorWritePermission(review.reviewed_by, req.instance_id, 'approval:approve'))) ? 'INSTANCE_SCOPE_REVOKED' : null;
        if (gateReason) execResult = { success: false, executionState: 'not_started', retryable: false, error: gateReason };
        else {
          stage = 'sql_execution'; executorEntered = true;
          execResult = await sqlExecutor.executeSql(req.instance_id, req.sql_text, {
            userId: String(review.reviewed_by || ''), username: 'dba-approver', database: req.target_database || undefined,
            approvalGrant: { approvalRequestId: requestId, operationId: req.operation_id || '', reviewerId: Number(review.reviewed_by || 0) },
          });
        }
        stage = 'outcome_persistence';
        if (execResult.executionState === 'unknown') {
          await pool.execute('UPDATE approval_requests SET execution_result = ? WHERE id = ?', [JSON.stringify(execResult), requestId]);
          await this.writeEvent(requestId, 'reconciliation_required', execResult, review.reviewed_by);
          return { success: false, error: execResult.error, execution_result: execResult };
        }
        const rollbackInfo = { available: false, executed_at: new Date().toISOString(), reason: 'ROLLBACK_SQL_NOT_PROVIDED' };
        await pool.execute('UPDATE approval_requests SET status = ?, reviewed_by = ?, review_notes = ?, execution_result = ?, rollback_info = ? WHERE id = ?',
          [execResult.success ? 'executed' : 'execution_failed', review.reviewed_by || null, review.notes || null, JSON.stringify(execResult), JSON.stringify(rollbackInfo), requestId]);
        terminalPersisted = true;

        let auditFailed = false, auditError: string | undefined;
        const postEv = async (eventType: string, eventData: unknown) => {
          const ev = await this.writeEventChecked(requestId, eventType, eventData, review.reviewed_by);
          if (!ev.ok) { auditFailed = true; const d = `${eventType}:${ev.error || 'APPROVAL_EVENT_WRITE_FAILED'}`; auditError = auditError ? `${auditError}; ${d}` : d; }
        };
        await postEv('approved', { execute_after_approve: true });
        await postEv(execResult.success ? 'executed' : 'execution_failed', execResult.success ? { rows: execResult.rowCount, duration: execResult.duration_ms } : { error: execResult.error });

        let finalExec: Record<string, any> = execResult;
        if (auditFailed) {
          finalExec = { ...execResult, auditStatus: 'failed' as const, auditError, reconciliationRequired: true };
          await pool.execute('UPDATE approval_requests SET execution_result = ? WHERE id = ?', [JSON.stringify(finalExec), requestId]).catch(() => undefined);
          await this.writeEvent(requestId, 'reconciliation_required', finalExec, review.reviewed_by);
        }
        stage = 'operation_completion';
        await lifecycle?.onCompleted?.(req, { success: execResult.success, error: execResult.error, ...(auditFailed ? { auditStatus: 'failed', auditError } : {}) }, true);
        return { success: execResult.success, ...(execResult.success ? {} : { error: execResult.error }), ...(auditFailed ? { auditStatus: 'failed' as const, auditError } : {}), execution_result: finalExec };
      }

      stage = 'outcome_persistence';
      await pool.execute('UPDATE approval_requests SET status = ?, reviewed_by = ?, review_notes = ? WHERE id = ?', ['approved', review.reviewed_by || null, review.notes || null, requestId]);
      terminalPersisted = true;
      const approvedEv = await this.writeEventChecked(requestId, 'approved', { execute_after_approve: false }, review.reviewed_by);
      const auditFailed = !approvedEv.ok, auditError = approvedEv.ok ? undefined : `approved:${approvedEv.error || 'APPROVAL_EVENT_WRITE_FAILED'}`;
      if (auditFailed) await this.writeEvent(requestId, 'reconciliation_required', { auditStatus: 'failed', auditError }, review.reviewed_by);
      stage = 'operation_completion';
      await lifecycle?.onCompleted?.(req, { success: true, ...(auditFailed ? { auditStatus: 'failed', auditError } : {}) }, false);
      return { success: true, ...(auditFailed ? { auditStatus: 'failed' as const, auditError } : {}), execution_result: execResult };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Approval lifecycle failed';
      const targetCommitted = Boolean(execResult?.success && execResult?.executionState === 'succeeded');
      const executionResult = {
        success: targetCommitted,
        executionState: targetCommitted ? 'succeeded' : terminalPersisted ? (execResult?.executionState ?? (execResult?.success ? 'succeeded' : 'not_started')) : executorEntered ? 'unknown' : 'not_started',
        retryable: false, operationId: req.operation_id,
        ...(targetCommitted ? { auditStatus: 'failed' as const, auditError: message } : {}),
        error: message, stage, observedResult: execResult,
        ...(executorEntered || terminalPersisted ? { reconciliationRequired: true } : {}),
        persistenceError: undefined as string | undefined,
      };
      try {
        if (!executorEntered && !terminalPersisted)
          await pool.execute('UPDATE approval_requests SET status = ?, execution_result = ? WHERE id = ? AND status = ?', ['execution_failed', JSON.stringify(executionResult), requestId, 'executing']);
        else await pool.execute('UPDATE approval_requests SET execution_result = ? WHERE id = ?', [JSON.stringify(executionResult), requestId]);
      } catch (pe) { executionResult.persistenceError = pe instanceof Error ? pe.message : 'Outcome persistence failed'; }
      await this.writeEvent(requestId, executorEntered || terminalPersisted || executionResult.persistenceError ? 'reconciliation_required' : 'execution_failed', executionResult, review.reviewed_by);
      if (targetCommitted && stage !== 'operation_completion') {
        try { await lifecycle?.onCompleted?.(req, { success: true, auditStatus: 'failed', auditError: message }, executeAfter); }
        catch (ce) { executionResult.auditError = `${message}; ${ce instanceof Error ? ce.message : 'operation_completion_failed'}`; }
      }
      return { success: targetCommitted, error: message, ...(targetCommitted ? { auditStatus: 'failed' as const, auditError: executionResult.auditError ?? message } : {}), execution_result: executionResult };
    }
  }

  async getPendingRequests(allowedInstanceIds: readonly number[] | null = null): Promise<ApprovalRequest[]> {
    const pool = this.getPool();
    if (!pool) return [];
    const [rows] = await pool.execute(`SELECT * FROM approval_requests WHERE status = ?${scopeClause(allowedInstanceIds)} ORDER BY created_at DESC`, ['pending', ...(allowedInstanceIds ?? [])]) as any;
    return rows;
  }

  async getProcessedRequests(limit = 50, allowedInstanceIds: readonly number[] | null = null): Promise<ApprovalRequest[]> {
    const pool = this.getPool();
    if (!pool) return [];
    const [rows] = await pool.query(`SELECT * FROM approval_requests WHERE status IN ('executing','approved','rejected','executed','execution_failed')${scopeClause(allowedInstanceIds)} ORDER BY updated_at DESC LIMIT ?`,
      [...(allowedInstanceIds ?? []), Math.min(Math.max(1, limit), 200)]) as any;
    return rows;
  }

  async getRequestById(id: number): Promise<ApprovalRequest | null> {
    const pool = this.getPool();
    if (!pool) return null;
    const [rows] = await pool.execute('SELECT * FROM approval_requests WHERE id = ?', [id]) as any;
    return rows[0] || null;
  }

  private async hasLiveActorWritePermission(actorId: number, instanceId: number, perm: 'approval:approve' | 'instance:query'): Promise<boolean> {
    if (!Number.isInteger(actorId) || actorId <= 0) return false;
    try {
      const live = await actorContextService.loadActiveActor(actorId);
      return Boolean(live && hasPermission(new Set(live.permissions), perm) && hasInstanceAccess(live, instanceId, 'read-write'));
    } catch { return false; }
  }

  private async resolveTargetBinding(pool: ReturnType<ApprovalService['getPool']>, instanceId: number, explicitTargetDatabase?: string) {
    if (!pool || typeof (pool as any).query !== 'function') throw new Error('SQL_TARGET_IDENTITY_UNAVAILABLE');
    let res: any;
    try { res = await (pool as any).query('SELECT id, db_type, host, port, username, database_name, lifecycle_state FROM database_instances WHERE id = ?', [instanceId]); }
    catch { throw new Error('SQL_TARGET_IDENTITY_UNAVAILABLE'); }
    const inst = Array.isArray(res?.[0]) ? res[0][0] : undefined;
    if (!inst?.db_type || (inst.lifecycle_state && inst.lifecycle_state !== 'available')) return null;
    const instanceDefaultDatabase = inst.database_name ? String(inst.database_name) : null;
    const effectiveDatabase = resolveEffectiveTargetDatabase(inst.db_type, instanceDefaultDatabase, inst.username, explicitTargetDatabase);
    const identityHash = hashApprovalTargetIdentity({
      dbType: inst.db_type, host: inst.host ?? '', port: inst.port ?? 0, username: inst.username ?? '', instanceDefaultDatabase, effectiveDatabase,
    });
    return { effectiveDatabase, identityHash, dbType: String(inst.db_type), instanceDefaultDatabase };
  }

  private async insertEvent(requestId: number, eventType: string, eventData?: any, userId?: number) {
    const pool = this.getPool();
    if (!pool) throw new Error('APPROVAL_AUDIT_STORAGE_UNAVAILABLE');
    const [res] = await pool.execute('INSERT INTO approval_events (request_id, event_type, event_data, created_by, created_at) VALUES (?, ?, ?, ?, NOW())',
      [requestId, eventType, eventData ? JSON.stringify(eventData) : null, userId || null]) as any;
    if (Number(res?.warningStatus ?? 0) > 0) throw new Error(`APPROVAL_EVENT_TRUNCATED:${eventType}`);
  }

  async writeEvent(requestId: number, eventType: string, eventData?: any, userId?: number): Promise<void> {
    if (!this.getPool()) return;
    try { await this.getPool()!.execute('INSERT INTO approval_events (request_id, event_type, event_data, created_by, created_at) VALUES (?, ?, ?, ?, NOW())', [requestId, eventType, eventData ? JSON.stringify(eventData) : null, userId || null]); }
    catch (err) { console.error('写入审批事件失败:', err); }
  }

  private async writeEventChecked(requestId: number, eventType: string, eventData?: any, userId?: number): Promise<{ ok: boolean; error?: string }> {
    try { await this.insertEvent(requestId, eventType, eventData, userId); return { ok: true }; }
    catch (err: any) {
      if (err?.message !== 'APPROVAL_AUDIT_STORAGE_UNAVAILABLE' && !String(err?.message).startsWith('APPROVAL_EVENT_TRUNCATED:')) console.error('写入审批事件失败:', err);
      return { ok: false, error: err instanceof Error ? err.message : 'APPROVAL_EVENT_WRITE_FAILED' };
    }
  }

  async writeEventStrict(requestId: number, eventType: string, eventData?: any, userId?: number): Promise<void> {
    await this.insertEvent(requestId, eventType, eventData, userId);
  }

  async getApprovalEvents(requestId: number): Promise<any[]> {
    const pool = this.getPool();
    if (!pool) return [];
    const [rows] = await pool.execute('SELECT * FROM approval_events WHERE request_id = ? ORDER BY created_at ASC', [requestId]) as any;
    return rows.map((r: any) => ({ ...r, event_data: typeof r.event_data === 'string' ? JSON.parse(r.event_data) : r.event_data }));
  }

  async executePolicyAuthorizedWrite(data: {
    instance_id: number; db_type: string; sql_text: string; actor_id: number; username: string; ip_address?: string; target_database?: string; operation_id: string;
  }): Promise<{
    success: boolean; error?: string; request_id?: number; policy_version?: string; authorization_source?: 'policy_low_risk';
    auditStatus?: 'failed'; auditError?: string;
    execution_result?: Omit<Awaited<ReturnType<typeof sqlExecutor.executeSql>>, 'auditError'> & { auditStatus?: 'failed'; auditError?: string; reconciliationRequired?: boolean };
  }> {
    if (databaseService.isPersistentConnectionsDisabled()) return { success: false, error: 'DATABASE_INVESTIGATION_ONLY' };
    if (!isSqlWorkbenchWriteEnabled(data.db_type)) return { success: false, error: `SQL_WORKBENCH_WRITE_DISABLED:${data.db_type}` };
    const pool = this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' };

    let resolved: { effectiveDatabase: string | null; identityHash: string; dbType: string; instanceDefaultDatabase: string | null } | null;
    try { resolved = await this.resolveTargetBinding(pool, data.instance_id, data.target_database); } catch { return notStarted('SQL_TARGET_IDENTITY_UNAVAILABLE'); }
    if (!resolved) return notStarted('SQL_TARGET_IDENTITY_UNAVAILABLE');
    if (!isSqlWorkbenchWriteEnabled(resolved.dbType)) return notStarted(`SQL_WORKBENCH_WRITE_DISABLED:${resolved.dbType}`);
    if (resolved.dbType.toLowerCase() === 'postgresql' && data.target_database && resolved.instanceDefaultDatabase && data.target_database !== resolved.instanceDefaultDatabase)
      return notStarted('SQL_TARGET_DATABASE_MISMATCH');

    const policy = evaluateSqlWritePolicy(data.sql_text, resolved.dbType, resolved.effectiveDatabase);
    if (!policy.eligibleLowRiskPolicy || policy.deterministicRisk !== 'low') {
      return notStarted(policy.reason === 'QUALIFIED_TARGET_DATABASE_MISMATCH' || policy.reason === 'MULTI_DATABASE_TARGET_REQUIRES_CONFIRMATION'
        ? 'SQL_TARGET_DATABASE_MISMATCH' : `POLICY_WRITE_DENIED:${policy.reason}`);
    }
    if (!(await this.hasLiveActorWritePermission(data.actor_id, data.instance_id, 'instance:query'))) return notStarted('INSTANCE_SCOPE_REVOKED');

    const policyMeta = { authorization_source: 'policy_low_risk', policy_version: policy.policyVersion, reason: policy.reason, actor_id: data.actor_id };
    const [inserted] = await pool.execute(
      `INSERT INTO approval_requests (instance_id, sql_text, sql_hash, risk_level, ai_recommendation, status, submitted_by, reviewed_by, review_notes, target_database, target_identity_hash, authorization_source, operation_id)
       VALUES (?, ?, ?, 'low', ?, 'executing', ?, NULL, ?, ?, ?, 'policy_low_risk', ?)`,
      [data.instance_id, data.sql_text, hashApprovedSql(data.sql_text), JSON.stringify(policyMeta), data.actor_id, `POLICY_LOW_RISK:${policy.policyVersion}`, resolved.effectiveDatabase, resolved.identityHash, data.operation_id],
    ) as any;
    const requestId = Number(inserted?.insertId);
    if (!Number.isSafeInteger(requestId) || requestId <= 0) return { success: false, error: '无法持久化策略授权记录' };
    const meta = { request_id: requestId, policy_version: policy.policyVersion, authorization_source: 'policy_low_risk' as const };

    try { await this.writeEventStrict(requestId, 'policy_authorized', policyMeta, data.actor_id); }
    catch (err: any) {
      const pre = { success: false, executionState: 'not_started' as const, retryable: false, error: err?.message || 'POLICY_AUDIT_EVENT_PERSIST_FAILED' };
      await pool.execute('UPDATE approval_requests SET status = ?, execution_result = ? WHERE id = ?', ['execution_failed', JSON.stringify(pre), requestId]).catch(() => undefined);
      return { success: false, error: pre.error, ...meta, execution_result: pre };
    }

    let execResult: Awaited<ReturnType<typeof sqlExecutor.executeSql>>;
    try {
      execResult = await sqlExecutor.executeSql(data.instance_id, data.sql_text, {
        userId: String(data.actor_id), username: data.username, ipAddress: data.ip_address, database: resolved.effectiveDatabase || undefined,
        approvalGrant: { approvalRequestId: requestId, operationId: data.operation_id, reviewerId: 0, actorId: data.actor_id, authorizationSource: 'policy_low_risk', policyVersion: policy.policyVersion },
      });
    } catch (err: any) {
      const unk = { success: false, executionState: 'unknown' as const, error: err?.message || '策略授权 SQL 执行异常，回执未知，需人工核实' };
      await pool.execute('UPDATE approval_requests SET execution_result = ? WHERE id = ?', [JSON.stringify(unk), requestId]).catch(() => undefined);
      await this.writeEvent(requestId, 'reconciliation_required', unk, data.actor_id).catch(() => undefined);
      return { success: false, error: unk.error, ...meta, execution_result: unk };
    }

    if (execResult.executionState === 'unknown') {
      await pool.execute('UPDATE approval_requests SET execution_result = ? WHERE id = ?', [JSON.stringify(execResult), requestId]).catch(() => undefined);
      await this.writeEvent(requestId, 'reconciliation_required', execResult, data.actor_id).catch(() => undefined);
      return { success: false, error: execResult.error, ...meta, execution_result: execResult };
    }

    let auditFailed = false, auditError: string | undefined;
    const addAuditErr = (d: string) => { auditFailed = true; auditError = auditError ? `${auditError}; ${d}` : d; };
    try {
      await pool.execute('UPDATE approval_requests SET status = ?, execution_result = ? WHERE id = ?', [execResult.success ? 'executed' : 'execution_failed', JSON.stringify(execResult), requestId]);
    } catch (pe: any) { addAuditErr(`status_update:${pe?.message || 'persistence error'}`); }
    const evType = execResult.success ? 'executed' : 'execution_failed';
    const postEv = await this.writeEventChecked(requestId, evType,
      execResult.success ? { rows: execResult.rowCount, duration: execResult.duration_ms, authorization_source: 'policy_low_risk' } : { error: execResult.error, authorization_source: 'policy_low_risk' }, data.actor_id);
    if (!postEv.ok) addAuditErr(`${evType}:${postEv.error || 'APPROVAL_EVENT_WRITE_FAILED'}`);

    if (auditFailed) {
      const finalAuditError = auditError || 'AUDIT_LOG_FAILED';
      const auditFailedRes = {
        ...execResult, auditStatus: 'failed' as const, auditError: finalAuditError, reconciliationRequired: true,
        error: execResult.success ? `SQL 已提交执行，但审批/审计记录回写失败（${finalAuditError}），请核对审计记录` : (execResult.error || finalAuditError),
      };
      await pool.execute('UPDATE approval_requests SET execution_result = ? WHERE id = ?', [JSON.stringify(auditFailedRes), requestId]).catch(() => undefined);
      await this.writeEvent(requestId, 'reconciliation_required', auditFailedRes, data.actor_id).catch(() => undefined);
      return { success: execResult.success, error: auditFailedRes.error, auditStatus: 'failed', auditError: finalAuditError, ...meta, execution_result: auditFailedRes };
    }
    return { success: execResult.success, error: execResult.error, ...meta, execution_result: execResult };
  }

  async batchReview(data: { items: Array<{ id: number; action: 'approve' | 'reject'; execute_after_approve: boolean }>; reviewed_by: number; notes: string },
    lifecycleFactory?: (item: { id: number; action: 'approve' | 'reject'; execute_after_approve: boolean }) => ApprovalLifecycle) {
    const results: Array<{ id: number; success: boolean; error?: string; execution_result?: any }> = [];
    for (const item of data.items) {
      try { results.push({ id: item.id, ...(await this.reviewRequest(item.id, { action: item.action, reviewed_by: data.reviewed_by, notes: data.notes, execute_after_approve: item.execute_after_approve }, lifecycleFactory?.(item))) }); }
      catch (e: any) { results.push({ id: item.id, success: false, error: e.message }); }
    }
    return results;
  }
}

export const approvalService = new ApprovalService();
