/**
 * 报表数据库服务
 */
import mysql from 'mysql2/promise';
import { dbConnection } from './db-connection';
import { reportAccessSql, type ReportAccessScope } from './report-access.js';
import { scheduledReportPersistence } from './workflows/scheduled-report-context.js';
import { requirePool, withTransaction } from './db/query-helper.js';

const REPORT_AVAILABLE_SQL = '(r.expires_at IS NULL OR r.expires_at > UTC_TIMESTAMP())';
const REPORT_SELECT_SQL = `SELECT r.id, r.name, r.type, r.format, r.instance_id, r.server_id,
        r.content, r.data, r.generated_by, r.status, r.created_at,
        i.name as instance_name,
        s.host as server_name
 FROM reports r
 LEFT JOIN database_instances i ON r.instance_id = i.id
 LEFT JOIN servers s ON r.server_id = s.id`;

export type ReportType = 'health' | 'performance' | 'slow_query' | 'capacity' | 'server_health';
export type ReportFormat = 'pdf' | 'html' | 'json' | 'csv';
export type ReportStatus = 'pending' | 'completed' | 'failed';

export interface Report {
  id: number;
  name: string;
  type: ReportType;
  format: ReportFormat;
  instance_id: number | null;
  server_id?: number | null;
  instance_name?: string;
  server_name?: string;
  content: string | null;
  data: any | null;
  generated_by: number | null;
  status: ReportStatus;
  created_at: string;
}

export interface CreateReportData {
  name: string;
  type: ReportType;
  format?: ReportFormat;
  instance_id?: number;
  server_id?: number;
  server_target_ids?: readonly number[];
  content?: string;
  data?: any;
  generated_by?: number;
  status?: ReportStatus;
}

export interface ReportFilters {
  type?: ReportType;
  instance_id?: number;
  server_id?: number;
  target_type?: 'instance' | 'server';
  status?: ReportStatus;
  date_from?: string;
  date_to?: string;
  limit?: number;
  offset?: number;
}

function mapReportRow(row: any): Report {
  if (row.data && typeof row.data === 'string') row.data = JSON.parse(row.data);
  return row as Report;
}

class ReportDatabaseService {
  async createReport(data: CreateReportData): Promise<Report> {
    const scheduled = scheduledReportPersistence.getStore();
    if (scheduled) return scheduled.create(data);
    const pool = requirePool();

    const insertSql = `INSERT INTO reports
         (name, type, format, instance_id, server_id, content, data, generated_by, status, server_target_ids)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
    const insertValues = [
      data.name,
      data.type,
      data.format || 'html',
      data.instance_id || null,
      data.server_id || null,
      data.content || null,
      data.data ? JSON.stringify(data.data) : null,
      data.generated_by || null,
      data.status || 'pending',
      data.server_target_ids === undefined ? null : JSON.stringify(data.server_target_ids),
    ];

    try {
      const insertId = data.server_id != null
        ? await withTransaction(pool, async (connection) => {
            const [liveServers] = await connection.execute(
              "SELECT id FROM servers WHERE id = ? AND lifecycle_state <> 'deleted' FOR SHARE",
              [data.server_id],
            ) as any;
            if (!Array.isArray(liveServers) || liveServers.length === 0) {
              throw new Error(`REPORT_SERVER_NOT_FOUND:${data.server_id}`);
            }
            const [result] = await connection.execute(insertSql, insertValues) as any;
            return Number(result.insertId);
          })
        : Number(((await pool.execute(insertSql, insertValues)) as any)[0].insertId);
      return (await this.getReportById(insertId))!;
    } catch (error: any) {
      console.error('创建报表记录失败:', error);
      throw error;
    }
  }

  async getReportById(id: number, scope?: ReportAccessScope): Promise<Report | null> {
    const pool = dbConnection.getPool();
    if (!pool) {
      if (scope) throw new Error('REPORT_DETAIL_UNAVAILABLE');
      return null;
    }
    try {
      const access = reportAccessSql(scope, 'reports', 'r.');
      const [rows] = await pool.execute(
        `${REPORT_SELECT_SQL} WHERE r.id = ? AND ${REPORT_AVAILABLE_SQL} AND ${access.sql}`,
        [id, ...access.params],
      ) as any;
      return Array.isArray(rows) && rows.length > 0 ? mapReportRow(rows[0]) : null;
    } catch (error) {
      if (scope) throw new Error('REPORT_DETAIL_UNAVAILABLE', { cause: error });
      console.error('查询报表失败:', error);
      return null;
    }
  }

  async getReportsByFilters(filters: ReportFilters = {}, scope?: ReportAccessScope): Promise<Report[]> {
    const pool = requirePool('REPORT_LIST_UNAVAILABLE');
    try {
      const access = reportAccessSql(scope, 'reports', 'r.');
      const conditions = [REPORT_AVAILABLE_SQL, access.sql];
      const params: (string | number)[] = [...access.params];
      const add = (clause: string, value: string | number | undefined) => {
        if (value) { conditions.push(clause); params.push(value); }
      };
      add('r.type = ?', filters.type);
      add('r.instance_id = ?', filters.instance_id);
      add('r.server_id = ?', filters.server_id);
      if (filters.target_type === 'server') conditions.push('(r.server_id IS NOT NULL OR r.server_target_ids IS NOT NULL)');
      else if (filters.target_type === 'instance') conditions.push('r.server_id IS NULL AND r.server_target_ids IS NULL');
      add('r.status = ?', filters.status);
      add('r.created_at >= ?', filters.date_from);
      add('r.created_at <= ?', filters.date_to);

      const [rows] = await pool.query(
        `${REPORT_SELECT_SQL} WHERE ${conditions.join(' AND ')} ORDER BY r.created_at DESC, r.id DESC LIMIT ? OFFSET ?`,
        [...params, filters.limit || 50, filters.offset || 0],
      ) as any;
      return rows.map(mapReportRow);
    } catch (error) {
      throw new Error('REPORT_LIST_UNAVAILABLE', { cause: error });
    }
  }

  async updateReportStatus(id: number, status: ReportStatus, content?: string, data?: any): Promise<void> {
    const scheduled = scheduledReportPersistence.getStore();
    if (scheduled) return scheduled.update(id, status, content, data);
    const pool = requirePool();
    try {
      const updates = ['status = ?'];
      const values: any[] = [status];
      if (content !== undefined) { updates.push('content = ?'); values.push(content); }
      if (data !== undefined) { updates.push('data = ?'); values.push(JSON.stringify(data)); }
      values.push(id);
      await pool.execute(`UPDATE reports SET ${updates.join(', ')} WHERE id = ?`, values);
    } catch (error: any) {
      console.error('更新报表状态失败:', error);
      throw error;
    }
  }

  async deleteReport(id: number, scope: ReportAccessScope): Promise<boolean> {
    const pool = requirePool();
    try {
      const access = reportAccessSql(scope, 'reports');
      const [result] = await pool.execute<mysql.ResultSetHeader>(
        `DELETE FROM reports WHERE id = ? AND ${access.sql}`,
        [id, ...access.params],
      );
      return result.affectedRows > 0;
    } catch (error: any) {
      console.error('删除报表失败:', error);
      throw error;
    }
  }

  async recordNotificationDelivery(data: {
    jobId: string;
    reportId: number;
    channelId: number;
    attemptNumber: number;
    status: 'started' | 'sent' | 'failed' | 'skipped';
    errorCode?: string;
    errorMessage?: string;
  }): Promise<void> {
    const pool = requirePool('REPORT_DELIVERY_AUDIT_UNAVAILABLE');
    await pool.execute(
      `INSERT INTO report_notification_deliveries
       (workflow_job_id, report_id, channel_id, attempt_number, status, error_code, error_message, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, IF(? IN ('sent', 'failed', 'skipped'), NOW(), NULL))
       ON DUPLICATE KEY UPDATE status = VALUES(status), error_code = VALUES(error_code),
       error_message = VALUES(error_message), finished_at = VALUES(finished_at)`,
      [
        data.jobId, data.reportId, data.channelId, data.attemptNumber, data.status,
        data.errorCode ?? null, data.errorMessage?.slice(0, 1024) ?? null, data.status,
      ],
    );
  }

  async getNotificationDeliveries(reportId: number): Promise<Array<Record<string, unknown>>> {
    const pool = dbConnection.getPool();
    if (!pool) return [];
    const [rows] = await pool.execute(
      `SELECT workflow_job_id AS workflowJobId, channel_id AS channelId, attempt_number AS attemptNumber,
              status, error_code AS errorCode, error_message AS errorMessage, created_at AS createdAt, finished_at AS finishedAt
       FROM report_notification_deliveries WHERE report_id = ? ORDER BY created_at DESC`,
      [reportId],
    ) as any;
    return rows;
  }

  async getReportStats(
    allowedInstanceIds: readonly number[] | null = null,
    allowedServerIds: readonly number[] | null = [],
  ): Promise<{ total: number; completed: number; running: number; failed: number }> {
    const empty = { total: 0, completed: 0, running: 0, failed: 0 };
    const pool = dbConnection.getPool();
    if (!pool) return empty;
    try {
      const access = reportAccessSql({ instanceIds: allowedInstanceIds, serverIds: allowedServerIds }, 'reports', 'r.');
      const [rows] = await pool.execute(`
        SELECT COUNT(*) as total,
               SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) as completed,
               SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) as running,
               SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as failed
        FROM reports r WHERE ${REPORT_AVAILABLE_SQL} AND ${access.sql}`, access.params) as any;
      return {
        total: rows[0]?.total || 0,
        completed: rows[0]?.completed || 0,
        running: rows[0]?.running || 0,
        failed: rows[0]?.failed || 0,
      };
    } catch (error) {
      console.error('获取报表统计失败:', error);
      return empty;
    }
  }
}

export const reportDatabaseService = new ReportDatabaseService();
