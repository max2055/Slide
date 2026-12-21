/**
 * AI 分析数据库服务
 */
import mysql from 'mysql2/promise';
import { dbConnection } from './db-connection.js';
import type { ActorContext } from './auth/actor-context.js';
import type { EvidenceSnapshot } from './analysis/analysis-evidence.js';
import { analysisAuthorizationVersion } from './analysis/analysis-identity.js';
import { canReadResource } from './resources/resource-service.js';
import { hasPermission } from './auth/require-permission.js';
import { analysisAccessSql, canReadAnalysis } from './analysis/analysis-access.js';

export interface AiAnalysisRecord {
  id: number;
  analysis_type: 'topsql_analysis' | 'alert_rca' | 'fault_diagnosis' | 'capacity_prediction' | 'sql_audit';
  instance_id: number | null;
  target_type: 'instance' | 'server' | 'network_device';
  server_id: number | null;
  network_device_id: number | null;
  related_id: number | null;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'unknown';
  trigger_type: 'manual' | 'auto';
  cache_key: string | null;
  result: any;
  analysis_envelope?: unknown;
  error_message: string | null;
  usage: any;
  duration_ms: number | null;
  ttl_minutes: number;
  started_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
  updated_at: Date;
  instance_lifecycle_state?: 'available' | 'deleting' | 'deleted' | null;
  recovery_reason?: string | null;
  legacy_status?: string | null;
  request_state?: string | null;
  job_id?: string | null;
  attempt_number?: number;
  current_run_id?: string | null;
  request_actor_id?: number | null;
  authorization_version?: string | null;
  investigation_id?: string | null;
}

class AiAnalysisDatabaseService {
  /**
   * 获取数据库连接池
   */
  private getPool(): mysql.Pool | null {
    return dbConnection.getPool();
  }

  /**
   * 根据 ID 获取分析记录
   */
  async getAnalysisById(analysisId: number, connection?: Pick<mysql.Pool, 'execute'>): Promise<AiAnalysisRecord | null> {
    const pool = connection ?? this.getPool();
    if (!pool) {
      return null;
    }

    try {
      const [rows] = await pool.execute(
        `SELECT a.*, i.lifecycle_state AS instance_lifecycle_state, d.job_id, d.request_state, d.attempt_number, d.current_run_id, d.authorization_version,
         JSON_UNQUOTE(JSON_EXTRACT(d.request_snapshot, '$.actor.userId')) AS request_actor_id,
         (SELECT investigation_id FROM investigation_legacy_analysis_links WHERE analysis_id=a.id) AS investigation_id
         FROM ai_analysis a LEFT JOIN analysis_dispatches d ON d.analysis_id = a.id LEFT JOIN database_instances i ON i.id = a.instance_id WHERE a.id = ?`,
        [analysisId]
      ) as any;

      if (Array.isArray(rows) && rows.length > 0) {
        const row = rows[0];
        return this._parseRow(row);
      }
      return null;
    } catch (error) {
      console.error('获取分析记录失败:', error);
      return null;
    }
  }

  /** Snapshot data is never attached to generic result/list reads. */
  async getEvidenceSnapshot(analysisId: number, actor: ActorContext): Promise<EvidenceSnapshot | null> {
    if (!Number.isSafeInteger(analysisId) || analysisId <= 0 || !hasPermission(new Set(actor.permissions), 'ai:view')) return null;
    const pool = this.getPool();
    if (!pool) return null;
    const [rows] = await pool.execute<any[]>(`SELECT d.request_snapshot FROM analysis_dispatches d
      JOIN ai_analysis a ON a.id = d.analysis_id WHERE d.analysis_id = ?`, [analysisId]);
    if (!rows[0]?.request_snapshot) return null;
    const request = typeof rows[0].request_snapshot === 'string' ? JSON.parse(rows[0].request_snapshot) : rows[0].request_snapshot;
    if (!request.evidence || Number(request.actor?.userId) !== actor.userId
      || request.authorizationVersion !== analysisAuthorizationVersion(actor)
      || !canReadResource(actor, request.subject)) return null;
    return request.evidence;
  }

  /**
   * 获取分析列表（支持过滤和分页）
   */
  async getAnalysisList(options?: {
    analysis_type?: string;
    target_type?: string;
    instance_id?: number;
    server_id?: number;
    network_device_id?: number;
    status?: string;
    related_id?: number;
    cache_key?: string;
    limit?: number;
    offset?: number;
  }, actor?: ActorContext): Promise<AiAnalysisRecord[]> {
    const pool = this.getPool();
    if (!pool) {
      return [];
    }

    try {
      let sql = `
        SELECT ai_analysis.*, (SELECT lifecycle_state FROM database_instances WHERE id = ai_analysis.instance_id) AS instance_lifecycle_state FROM ai_analysis WHERE 1=1
      `;
      const params: any[] = [];

      // Actor-less callers are trusted internal workflows. HTTP callers must
      // supply the current actor so unauthorized rows never consume a page.
      if (actor) {
        const access = analysisAccessSql(actor);
        sql += ` AND ${access.sql}`;
        params.push(...access.params);
      }
      for (const field of ['target_type', 'server_id', 'network_device_id'] as const) {
        if (options?.[field] !== undefined) {
          sql += ` AND ${field} = ?`;
          params.push(options[field]);
        }
      }
      if (options?.analysis_type) {
        sql += ' AND analysis_type = ?';
        params.push(options.analysis_type);
      }
      if (options?.instance_id !== undefined) {
        sql += ' AND instance_id = ?';
        params.push(options.instance_id);
      }
      if (options?.status) {
        sql += ' AND status = ?';
        params.push(options.status);
      }
      if (options?.related_id !== undefined) {
        sql += ' AND related_id = ?';
        params.push(options.related_id);
      }
      if (options?.cache_key) {
        sql += ' AND cache_key = ?';
        params.push(options.cache_key);
      }

      sql += ' ORDER BY created_at DESC, id DESC';

      if (options?.limit !== undefined) {
        sql += ` LIMIT ${Math.floor(options.limit)}`;
      }
      if (options?.offset !== undefined) {
        sql += ` OFFSET ${Math.floor(options.offset)}`;
      }

      const [rows] = await pool.execute(sql, params) as any;
      return rows.filter((row: AiAnalysisRecord) => !actor || canReadAnalysis(actor, row))
        .map((row: any) => this._parseRow(row));
    } catch (error) {
      console.error('获取分析列表失败:', error);
      return [];
    }
  }

  /**
   * 删除分析记录
   */
  async deleteAnalysis(analysisId: number): Promise<{ success: boolean; error?: string }> {
    const pool = this.getPool();
    if (!pool) {
      return { success: false, error: '数据库未连接' };
    }

    let connection: mysql.PoolConnection | undefined;
    let discardConnection = false;
    try {
      connection = await pool.getConnection();
      await connection.beginTransaction();
      // Serialize with dispatch lifecycle writers before deciding whether deletion is safe.
      const [rows] = await connection.execute<mysql.RowDataPacket[]>(
        'SELECT status FROM ai_analysis WHERE id = ? FOR UPDATE', [analysisId]);
      if (!rows.length) {
        await connection.rollback();
        return { success: false, error: '分析记录不存在' };
      }
      const [dispatches] = await connection.execute<mysql.RowDataPacket[]>(
        'SELECT analysis_id FROM analysis_dispatches WHERE analysis_id = ? FOR UPDATE', [analysisId]);
      if (dispatches.length && ['pending', 'running', 'unknown'].includes(rows[0].status)) {
        await connection.rollback();
        return { success: false, error: '分析记录仍在处理中或结果未知，不能删除' };
      }
      // Explicit deletion is the retention boundary for request snapshots and attempts.
      // Queue/outbox records contain only the analysis identity and remain for queue audit.
      await connection.execute('DELETE FROM analysis_dispatch_keys WHERE analysis_id = ?', [analysisId]);
      await connection.execute('DELETE FROM analysis_dispatch_attempts WHERE analysis_id = ?', [analysisId]);
      await connection.execute('DELETE FROM analysis_dispatches WHERE analysis_id = ?', [analysisId]);
      await connection.execute('DELETE FROM ai_analysis WHERE id = ?', [analysisId]);
      // A rejected COMMIT can mean its acknowledgement was lost after persistence.
      discardConnection = true;
      await connection.commit();
      discardConnection = false;
      return { success: true };
    } catch (error: any) {
      if (connection) {
        if (discardConnection) console.error('删除分析记录提交结果未确认，不自动重放:', error);
        try {
          await connection.rollback();
        } catch (rollbackError) {
          discardConnection = true;
          console.error('删除分析记录回滚失败，事务结果未确认:', rollbackError);
        }
      }
      console.error('删除分析记录失败:', error);
      return { success: false, error: error.message };
    } finally {
      if (discardConnection) connection?.destroy();
      else connection?.release();
    }
  }

  /**
   * 解析行数据，处理 JSON 字段
   */
  private _parseRow(row: any): AiAnalysisRecord {
    // result: stored as JSON string (old format) or raw string (new format)
    if (typeof row.result === 'string') {
      try {
        row.result = JSON.parse(row.result);
      } catch {
        // Not JSON — store as-is (raw Markdown string)
      }
    }

    try {
      if (typeof row.usage === 'string') {
        row.usage = JSON.parse(row.usage);
      }
    } catch {
      row.usage = null;
    }

    if (typeof row.analysis_envelope === 'string') {
      try { row.analysis_envelope = JSON.parse(row.analysis_envelope); } catch { row.analysis_envelope = null; }
    }

    return row as AiAnalysisRecord;
  }
}

// 单例
export const aiAnalysisDatabaseService = new AiAnalysisDatabaseService();
