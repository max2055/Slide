/**
 * SQL 审批服务
 * 高危 SQL 需 DBA 审批后才能执行，LLM 辅助风险评估
 */
import { dbConnection } from './db-connection';
import { databaseService } from './database-service.js';
import { llmService } from './llm-service';
import { sqlExecutor } from './sql-executor';
import { dispatchOrReuse } from './ai-agent-bridge.js';
import { hashApprovedSql } from './security/approval-execution-authorizer.js';
import { classifySql } from './sql-validator.js';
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
  operation_id: string | null;
  created_at: string;
  updated_at: string;
}

interface ApprovalLifecycle {
  onClaimed?(request: ApprovalRequest): Promise<void>;
  onExecutionStarted?(request: ApprovalRequest): Promise<void>;
  onCompleted?(request: ApprovalRequest, result: { success: boolean; error?: string }, executed: boolean): Promise<void>;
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

const RISK_RANK: Record<ApprovalRiskLevel, number> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
};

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

export function deterministicSqlRiskLevel(sql: string): ApprovalRiskLevel {
  const classification = classifySql(sql);
  if (isHighRisk(sql) || classification.commandType === 'ddl'
    || classification.commandType === 'unknown' || classification.reasonCode === 'MULTI_STATEMENT') {
    return 'high';
  }
  if (classification.commandType === 'write' || classification.commandType === 'procedure'
    || classification.commandType === 'session' || classification.commandType === 'transaction') {
    return 'medium';
  }
  return 'low';
}

function isHighRisk(sql: string): boolean {
  return HIGH_RISK_PATTERNS.some(p => p.test(sql));
}

class ApprovalService {
  private getPool() { return dbConnection.getPool(); }

  async createRollbackRetry(connection: ApprovalRetryConnection, previous: Operation, operationId: string): Promise<number> {
    const [result] = await connection.query(
      `INSERT INTO approval_requests
        (instance_id,sql_text,sql_hash,risk_level,ai_recommendation,status,submitted_by,target_database,operation_id)
       SELECT a.instance_id,a.sql_text,a.sql_hash,a.risk_level,a.ai_recommendation,'pending',a.submitted_by,a.target_database,?
       FROM approval_requests a
       JOIN database_instances d ON d.id = a.instance_id AND d.lifecycle_state = 'available'
       JOIN sql_execution_intents i ON i.approval_request_id = a.id
         AND CAST(i.operation_id AS BINARY) = CAST(a.operation_id AS BINARY)
         AND i.instance_id = a.instance_id AND i.reviewer_id = a.reviewed_by
         AND CAST(COALESCE(i.target_database, '') AS BINARY) = CAST(COALESCE(a.target_database, '') AS BINARY)
       WHERE a.id = ? AND a.operation_id = ? AND a.submitted_by = ? AND a.instance_id = ?
         AND a.status = 'execution_failed' AND i.state = 'rolled_back'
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
  }): Promise<{
    request_id?: number;
    risk_level: string;
    ai_recommendation?: any;
    requires_approval: boolean;
    auto_approved?: boolean;
  }> {
    const { instance_id, sql_text, submitted_by, target_database, operation_id } = data;
    const sqlHash = hashApprovedSql(sql_text);
    const isDangerous = isHighRisk(sql_text);

    // SELECT 直接放行
    if (!isDangerous && classifySql(sql_text).commandType === 'read') {
      return { requires_approval: false, auto_approved: true, risk_level: 'low' };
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

    const baseRiskLevel = deterministicSqlRiskLevel(sql_text);
    const riskLevel = resolveApprovalRiskLevel(baseRiskLevel, aiRecommendation?.risk_level);

    // 写入数据库
    const pool = this.getPool();
    if (!pool) return { requires_approval: true, risk_level: riskLevel, ai_recommendation: aiRecommendation };

    const [result] = await pool.execute(
      `INSERT INTO approval_requests (instance_id, sql_text, sql_hash, risk_level, ai_recommendation, status, submitted_by, target_database, operation_id)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
      [instance_id, sql_text, sqlHash, riskLevel, aiRecommendation ? JSON.stringify(aiRecommendation) : null, submitted_by || null, target_database || null, operation_id ?? null]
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
  }, lifecycle?: ApprovalLifecycle): Promise<{ success: boolean; error?: string; execution_result?: any }> {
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
        await this.writeEvent(requestId, 'approved', { execute_after_approve: true }, review.reviewed_by);
        if (execResult.success) {
          await this.writeEvent(requestId, 'executed', { rows: execResult.rowCount, duration: execResult.duration_ms }, review.reviewed_by);
        } else {
          await this.writeEvent(requestId, 'execution_failed', { error: execResult.error }, review.reviewed_by);
        }
      } else {
        stage = 'outcome_persistence';
        // 纯审批，不自动执行
        await pool.execute(
          'UPDATE approval_requests SET status = ?, reviewed_by = ?, review_notes = ? WHERE id = ?',
          ['approved', review.reviewed_by || null, review.notes || null, requestId]
        );
        terminalPersisted = true;
        await this.writeEvent(requestId, 'approved', { execute_after_approve: false }, review.reviewed_by);
      }

      const success = execResult ? execResult.success : true;
      stage = 'operation_completion';
      await lifecycle?.onCompleted?.(req, { success, error: execResult?.error }, review.execute_after_approve !== false);
      return { success, execution_result: execResult };
    } catch (error) {
      // Once the executor was entered, a thrown error is not proof that SQL was
      // never sent. Even a successful driver result needs reconciliation if its
      // terminal write failed. Never reopen the CAS gate or automatically retry.
      const message = error instanceof Error ? error.message : 'Approval lifecycle failed';
      const executionResult = {
        success: false,
        executionState: terminalPersisted
          ? execResult?.executionState ?? (execResult?.success ? 'succeeded' : 'not_started')
          : executorEntered ? 'unknown' : 'not_started',
        retryable: false,
        operationId: req.operation_id,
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
          // Preserve any committed terminal state when a completion hook fails.
          await pool.execute('UPDATE approval_requests SET execution_result = ? WHERE id = ?',
            [JSON.stringify(executionResult), requestId]);
        }
      } catch (persistenceError) {
        executionResult.persistenceError = persistenceError instanceof Error ? persistenceError.message : 'Outcome persistence failed';
      }
      await this.writeEvent(requestId, executorEntered || terminalPersisted || executionResult.persistenceError
        ? 'reconciliation_required' : 'execution_failed', executionResult, review.reviewed_by);
      return { success: false, error: message, execution_result: executionResult };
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

  /**
   * 写入审批事件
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
