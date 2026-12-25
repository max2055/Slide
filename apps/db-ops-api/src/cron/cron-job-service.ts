import type mysql from 'mysql2/promise';
import { cronStorageError, validateCronPagination } from './cron-storage-error.js';
import { dbConnection } from '../db-connection';
import type { CronJobConfig, CronJobLog, CronJobParam } from './types';
import type { CronRun } from './cron-run-store.js';
import { validateCronTimeoutSeconds } from '../adapter/runtime-policy.js';
import { DATABASE_LOG_COLLECTION_DESCRIPTION, DATABASE_LOG_COLLECTION_HANDLER } from './database-log-collection.js';
import { isSlideMonitoringCronHandler } from '../monitoring/hertzbeat/cutover.js';

type CronCancellationReceipt = Pick<CronRun, 'runId' | 'triggeredBy' | 'startedAt' | 'runnerFinishedAt' | 'errorCode'>;
type JobUpdateData = Partial<Pick<CronJobConfig, 'name' | 'task_description' | 'cron_expr' | 'enabled' | 'task_type' | 'script_id' | 'script_binding' | 'target_instance_id' | 'timezone' | 'description' | 'timeout_seconds' | 'retry_count' | 'owner_user_id' | 'principal_type' | 'resource_scope' | 'identity_status' | 'identity_audit'>>;

const JOB_COLUMNS = `id, name, task_description, output_schema, cron_expr, enabled, task_type, handler_key, owner_user_id, principal_type, resource_scope, identity_status, identity_audit, script_id, script_binding, target_instance_id, timezone, description, last_run_at, next_run_at, last_result, timeout_seconds, retry_count, created_at, updated_at`;
const mapJob = (r: any): CronJobConfig => ({ ...r, enabled: Boolean(r.enabled) });

export class CronJobDatabaseService {
  private getPool(): mysql.Pool | null { return dbConnection.getPool(); }

  async getJobs(allowedInstanceIds: readonly number[] | null = null): Promise<CronJobConfig[]> {
    const pool = this.getPool();
    if (!pool) throw cronStorageError('getJobs');
    try {
      const scopeSql = allowedInstanceIds === null ? '' : allowedInstanceIds.length > 0 ? `WHERE target_instance_id IN (${allowedInstanceIds.map(() => '?').join(', ')})` : 'WHERE 1 = 0';
      const [rows] = await pool.execute(`SELECT ${JOB_COLUMNS} FROM cron_jobs ${scopeSql} ORDER BY name`, allowedInstanceIds === null ? [] : [...allowedInstanceIds]) as any;
      return (rows as any[]).map(mapJob);
    } catch (error) { throw cronStorageError('getJobs', error); }
  }

  async getEnabledJobs(): Promise<CronJobConfig[]> {
    const pool = this.getPool();
    if (!pool) throw cronStorageError('getEnabledJobs');
    try {
      const [rows] = await pool.execute(`SELECT ${JOB_COLUMNS} FROM cron_jobs WHERE enabled = 1 ORDER BY name`) as any;
      return (rows as any[]).map(mapJob);
    } catch (error) { throw cronStorageError('getEnabledJobs', error); }
  }

  async getJobById(id: number): Promise<CronJobConfig | null> {
    const pool = this.getPool();
    if (!pool) throw cronStorageError('getJobById');
    try {
      const [rows] = await pool.execute(`SELECT ${JOB_COLUMNS} FROM cron_jobs WHERE id = ?`, [id]) as any;
      return Array.isArray(rows) && rows.length > 0 ? mapJob(rows[0]) : null;
    } catch (error) { throw cronStorageError('getJobById', error); }
  }

  async updateJob(id: number, data: JobUpdateData): Promise<boolean> {
    if (data.timeout_seconds !== undefined) validateCronTimeoutSeconds(data.timeout_seconds);
    if (data.name !== undefined && (typeof data.name !== 'string' || !data.name.trim() || [...data.name].length > 100)) throw new Error('CRON_INVALID_JOB_NAME');
    const pool = this.getPool();
    if (!pool) throw new Error('数据库未连接');
    try {
      const updates: string[] = [], values: any[] = [];
      for (const f of ['name', 'task_description', 'cron_expr', 'task_type', 'script_id', 'target_instance_id', 'timezone', 'description', 'timeout_seconds', 'retry_count', 'owner_user_id', 'principal_type', 'identity_status'] as const) {
        if (data[f] !== undefined) { updates.push(`${f} = ?`); values.push(data[f]); }
      }
      if (data.enabled !== undefined) {
        updates.push('enabled = ?'); values.push(data.enabled ? 1 : 0);
        if (!data.enabled) { updates.push('next_run_at = ?'); values.push(null); }
      }
      for (const f of ['script_binding', 'resource_scope', 'identity_audit'] as const) {
        if (data[f] !== undefined) { updates.push(`${f} = ?`); values.push(data[f] === null ? null : JSON.stringify(data[f])); }
      }
      if (!updates.length) return false;
      values.push(id);
      const [result] = await pool.execute(`UPDATE cron_jobs SET ${updates.join(', ')} WHERE id = ?`, values) as any;
      return result.affectedRows > 0;
    } catch (error: any) {
      if (data.name !== undefined && error?.code === 'ER_DUP_ENTRY') throw new Error('CRON_JOB_NAME_CONFLICT');
      console.error('更新定时任务失败:', error); throw error;
    }
  }

  async ensureSeedData(): Promise<void> {
    const pool = this.getPool();
    if (!pool) return;
    try {
      const [rows] = await pool.execute('SELECT COUNT(*) as cnt FROM cron_jobs') as any;
      if (rows[0].cnt > 0) return;
      const defaults = [
        { name: '故障自动诊断', cron_expr: '0 * * * * *', handler_key: 'fault.diagnose-unhealthy', task_description: 'Every 60 seconds, diagnose database instances that are reporting unhealthy status. For each affected instance, run comprehensive diagnostics: health check, performance analysis, connection check. Generate a diagnostic report. Call slide_complete_cron when diagnosis is complete.', description: '自动诊断不健康实例', enabled: false },
        { name: '数据库日志采集', cron_expr: '0 */5 * * * *', handler_key: DATABASE_LOG_COLLECTION_HANDLER, task_description: DATABASE_LOG_COLLECTION_DESCRIPTION, description: DATABASE_LOG_COLLECTION_DESCRIPTION, enabled: false },
      ];
      for (const d of defaults) {
        const defaultEnabled = d.enabled ?? (Boolean(d.handler_key) && !isSlideMonitoringCronHandler(d.handler_key));
        await pool.execute(
          'INSERT INTO cron_jobs (name, task_description, cron_expr, handler_key, timezone, description, timeout_seconds, enabled, principal_type, identity_status, resource_scope, identity_audit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [d.name, d.task_description, d.cron_expr, d.handler_key ?? null, 'Asia/Shanghai', d.description || null, 300, defaultEnabled, d.handler_key ? 'system-maintenance' : 'user', d.handler_key ? 'bound' : 'owner-required', JSON.stringify({ version: 1, targetInstanceId: null, instanceIds: [], serverIds: [], networkDeviceIds: [] }), JSON.stringify({ source: 'trusted-seed', capability: d.handler_key ?? null })],
        );
      }
      console.log(`[CronJobService] Seeded ${defaults.length} default cron jobs`);
    } catch (err: any) { console.warn('[CronJobService] Seed check failed (non-fatal):', err.message); }
  }

  async createJob(data: {
    name: string; task_description: string; cron_expr: string; enabled?: boolean; task_type?: 'script' | 'agent';
    script_id?: number; script_binding?: CronJobConfig['script_binding']; target_instance_id?: number; timezone?: string;
    description?: string; timeout_seconds?: number; retry_count?: number; owner_user_id?: number | null;
    resource_scope?: CronJobConfig['resource_scope']; identity_audit?: Record<string, unknown>;
  }): Promise<number> {
    validateCronTimeoutSeconds(data.timeout_seconds === undefined ? 300 : data.timeout_seconds);
    const pool = this.getPool();
    if (!pool) throw new Error('数据库未连接');
    try {
      const [result] = await pool.execute(
        `INSERT INTO cron_jobs (name, task_description, cron_expr, task_type, script_id, script_binding, target_instance_id, timezone, description, timeout_seconds, owner_user_id, principal_type, resource_scope, identity_status, identity_audit, enabled)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'user', ?, ?, ?, ?)`,
        [data.name, data.task_description, data.cron_expr, data.task_type || 'agent', data.script_id || null,
          data.script_binding ? JSON.stringify(data.script_binding) : null, data.target_instance_id || null,
          data.timezone || 'Asia/Shanghai', data.description || null, data.timeout_seconds ?? 300, data.owner_user_id ?? null,
          data.resource_scope ? JSON.stringify(data.resource_scope) : null, data.owner_user_id ? 'bound' : 'owner-required',
          data.identity_audit ? JSON.stringify(data.identity_audit) : null, data.owner_user_id ? (data.enabled === false ? 0 : 1) : 0],
      ) as any;
      return result.insertId;
    } catch (error: any) { console.error('创建定时任务失败:', error); throw error; }
  }

  async toggleJob(id: number, enabled: boolean): Promise<boolean> {
    const pool = this.getPool();
    if (!pool) throw new Error('数据库未连接');
    try { const [r] = await pool.execute('UPDATE cron_jobs SET enabled = ? WHERE id = ?', [enabled ? 1 : 0, id]) as any; return r.affectedRows > 0; }
    catch (error: any) { console.error('启停定时任务失败:', error); throw error; }
  }

  async deleteJob(id: number): Promise<boolean> {
    const pool = this.getPool();
    if (!pool) return false;
    try { const [r] = await pool.execute('DELETE FROM cron_jobs WHERE id = ?', [id]) as any; return r.affectedRows > 0; }
    catch (error) { console.error('删除定时任务失败:', error); return false; }
  }

  async updateRunResult(id: number, status: string, _summary?: string): Promise<boolean> {
    const pool = this.getPool();
    if (!pool) return false;
    try { const [r] = await pool.execute('UPDATE cron_jobs SET last_run_at = NOW(), last_result = ? WHERE id = ?', [status, id]) as any; return r.affectedRows > 0; }
    catch (error) { console.error('更新任务执行结果失败:', error); return false; }
  }

  async updateNextRun(id: number, nextRunAt: Date | null): Promise<boolean> {
    const pool = this.getPool();
    if (!pool) return false;
    try { const [r] = await pool.execute('UPDATE cron_jobs SET next_run_at = ? WHERE id = ?', [nextRunAt, id]) as any; return r.affectedRows > 0; }
    catch (error) { console.error('更新下次执行时间失败:', error); return false; }
  }

  async startLog(jobId: number): Promise<number> {
    const pool = this.getPool();
    if (!pool) throw new Error('数据库未连接');
    try { const [r] = await pool.execute("INSERT INTO cron_job_logs (job_id, started_at, status) VALUES (?, NOW(), 'running')", [jobId]) as any; return r.insertId; }
    catch (error: any) { console.error('创建执行日志失败:', error); throw error; }
  }

  async recordExecutionAuthority(logId: number, audit: Record<string, unknown>): Promise<boolean> {
    const pool = this.getPool();
    if (!pool) return false;
    const [r] = await pool.execute("UPDATE cron_job_logs SET execution_authority = ? WHERE id = ? AND status = 'running'", [JSON.stringify(audit), logId]) as any;
    return r.affectedRows === 1;
  }

  async recordScriptAuthorization(logId: number, audit: Record<string, unknown>): Promise<boolean> {
    const pool = this.getPool();
    if (!pool) return false;
    const [r] = await pool.execute("UPDATE cron_job_logs SET structured_result = ? WHERE id = ? AND status = 'running'", [JSON.stringify(audit), logId]) as any;
    return r.affectedRows === 1;
  }

  async completeLog(logId: number, status: string, summary?: string, errorMessage?: string, structuredResult?: Record<string, unknown> | null,
    trace?: { tools_used?: string[]; tool_events?: any[]; usage?: Record<string, number>; stop_reason?: string; duration_ms?: number; partial_trace?: string; error_trace?: string }): Promise<boolean> {
    const pool = this.getPool();
    if (!pool) return false;
    try {
      const [r] = await pool.execute(
        `UPDATE cron_job_logs SET finished_at = NOW(), status = ?, result_summary = ?, error_message = ?, structured_result = COALESCE(?, structured_result), tools_used = ?, tool_events = ?, \`usage\` = ?, stop_reason = ?, duration_ms = ?, partial_trace = ?, error_trace = ? WHERE id = ?`,
        [status, summary || null, errorMessage || null, structuredResult ? JSON.stringify(structuredResult) : null,
          trace?.tools_used ? JSON.stringify(trace.tools_used) : null, trace?.tool_events ? JSON.stringify(trace.tool_events) : null,
          trace?.usage ? JSON.stringify(trace.usage) : null, trace?.stop_reason || null, trace?.duration_ms || null,
          trace?.partial_trace || null, trace?.error_trace || null, logId],
      ) as any;
      return r.affectedRows > 0;
    } catch (error) { console.error('更新执行日志失败:', error); return false; }
  }

  async getLogs(jobId: number, limit = 20, offset = 0): Promise<{ logs: CronJobLog[]; total: number; cancellations?: CronCancellationReceipt[] }> {
    validateCronPagination(limit, offset);
    const pool = this.getPool();
    if (!pool) throw cronStorageError('getLogs');
    try {
      const [countResult] = await pool.execute('SELECT COUNT(*) AS total FROM cron_job_logs WHERE job_id = ?', [jobId]) as any;
      const [rows] = await pool.execute(
        `SELECT id, job_id, started_at, finished_at, status, result_summary, error_message, result, run_id, structured_result, execution_authority, tools_used, tool_events, \`usage\`, stop_reason, duration_ms, error_trace, partial_trace
         FROM cron_job_logs WHERE job_id = ? ORDER BY started_at DESC, id DESC LIMIT ${Number(limit)} OFFSET ${Number(offset)}`, [jobId]) as any;
      const [cancellations] = await pool.execute<(mysql.RowDataPacket & CronCancellationReceipt)[]>(
        `SELECT run_id AS runId, triggered_by AS triggeredBy, started_at AS startedAt, runner_finished_at AS runnerFinishedAt, error_code AS errorCode
         FROM cron_runs WHERE job_id = ? AND status = 'cancelled' AND log_id IS NULL ORDER BY started_at DESC, run_id DESC LIMIT ${Number(limit)} OFFSET ${Number(offset)}`, [jobId]);
      return { logs: rows as CronJobLog[], total: countResult[0]?.total || 0, ...(cancellations.length ? { cancellations } : {}) };
    } catch (error) { throw cronStorageError('getLogs', error); }
  }

  async getParams(jobId: number): Promise<CronJobParam[]> {
    const pool = this.getPool();
    if (!pool) return [];
    try { const [rows] = await pool.execute('SELECT id, job_id, param_key, param_value FROM cron_job_params WHERE job_id = ?', [jobId]) as any; return rows as CronJobParam[]; }
    catch (error) { console.error('查询任务参数失败:', error); return []; }
  }
}

export const cronJobService = new CronJobDatabaseService();
