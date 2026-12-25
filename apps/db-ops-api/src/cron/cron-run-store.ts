import { createHash, randomUUID } from 'node:crypto';
import Ajv from 'ajv';
import { normalizeCronOutputSchema } from './cron-output-schema.js';
import { dbConnection } from '../db-connection.js';

export type CronRunStatus = 'queued' | 'running' | 'success' | 'partial' | 'failed' | 'unknown' | 'cancelled';
export interface CronCompletion { status: 'success' | 'failure' | 'partial'; summary: string; result?: Record<string, unknown>; details?: Record<string, unknown>; }
export interface CronRun {
  runId: string; jobId: number; triggeredBy: number | null; status: CronRunStatus;
  queuedAt: string; startedAt: string | null; runnerFinishedAt: string | null; completedAt: string | null;
  completion: CronCompletion | null; outputSchema: Record<string, unknown> | null; logId: number | null; errorCode: string | null;
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.entries(v).filter(([, x]) => x !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`).join(',')}}`;
  return JSON.stringify(v);
}
const hash = (v: unknown) => createHash('sha256').update(canonical(v)).digest('hex');
const json = (v: any) => (typeof v === 'string' ? JSON.parse(v) : v);

export class CronRunStore {
  private pool() { const pool = dbConnection.getPool(); if (!pool) throw new Error('CRON_RUN_STORE_UNAVAILABLE'); return pool; }

  async enqueue(jobId: number, triggeredBy: number | null, key: string, params: unknown, outputSchema: Record<string, unknown> | null): Promise<CronRun> {
    if (!key || key.length > 200) throw new Error('CRON_IDEMPOTENCY_KEY_INVALID');
    const requestKey = hash([triggeredBy, jobId, key]), requestHash = hash(params), runId = randomUUID();
    const c = await this.pool().getConnection();
    let released = false;
    try {
      await c.beginTransaction();
      await c.execute(`INSERT INTO cron_runs (run_id, job_id, triggered_by, request_key, request_hash, output_schema) VALUES (?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE run_id = run_id`,
        [runId, jobId, triggeredBy, requestKey, requestHash, outputSchema ? JSON.stringify(outputSchema) : null]);
      const [rows] = await c.execute<any[]>('SELECT run_id, request_hash FROM cron_runs WHERE request_key = ? FOR UPDATE', [requestKey]);
      if (rows[0].request_hash !== requestHash) throw new Error('CRON_IDEMPOTENCY_CONFLICT');
      const id = rows[0].run_id;
      await c.execute(`INSERT INTO workflow_jobs (id, job_type, schema_version, payload, idempotency_key, max_attempts) VALUES (?, 'cron.execute', 1, ?, ?, 1) ON DUPLICATE KEY UPDATE id = id`,
        [id, JSON.stringify({ runId: id }), `cron-run:${id}`]);
      await c.commit();
      c.release(); released = true;
      return (await this.get(id))!;
    } catch (error) { if (!released) await c.rollback().catch(() => undefined); throw error; }
    finally { if (!released) c.release(); }
  }

  async get(runId: string): Promise<CronRun | null> {
    const [rows] = await this.pool().execute<any[]>(
      `SELECT run_id AS runId, job_id AS jobId, triggered_by AS triggeredBy, status, queued_at AS queuedAt, started_at AS startedAt, runner_finished_at AS runnerFinishedAt, completed_at AS completedAt, completion, output_schema AS outputSchema, log_id AS logId, error_code AS errorCode FROM cron_runs WHERE run_id = ?`, [runId],
    );
    return rows[0] ? { ...rows[0], completion: json(rows[0].completion), outputSchema: json(rows[0].outputSchema) } : null;
  }

  async findRequest(jobId: number, triggeredBy: number, key: string): Promise<CronRun | null> {
    const [rows] = await this.pool().execute<any[]>('SELECT run_id FROM cron_runs WHERE request_key = ?', [hash([triggeredBy, jobId, key])]);
    return rows[0] ? this.get(rows[0].run_id) : null;
  }

  async start(runId: string, executor?: { execute: (sql: string, values?: any) => Promise<[any, any]> }): Promise<boolean> {
    const [result] = await (executor ?? this.pool()).execute("UPDATE cron_runs SET status = 'running', started_at = NOW(3) WHERE run_id = ? AND status = 'queued'", [runId]);
    return result.affectedRows === 1;
  }

  async bindLog(runId: string, logId: number): Promise<void> {
    const c = await this.pool().getConnection();
    try {
      await c.beginTransaction();
      await c.execute('UPDATE cron_runs SET log_id = ? WHERE run_id = ?', [logId, runId]);
      await c.execute('UPDATE cron_job_logs SET run_id = ? WHERE id = ?', [runId, logId]);
      await c.commit();
    } catch (error) { await c.rollback().catch(() => { c.destroy(); }); throw error; } finally { c.release(); }
  }

  async saveCompletion(runId: string, completion: CronCompletion): Promise<void> {
    const c = await this.pool().getConnection();
    try {
      await c.beginTransaction();
      const [rows] = await c.execute<any[]>('SELECT status, completion_hash, output_schema FROM cron_runs WHERE run_id = ? FOR UPDATE', [runId]);
      const row = rows[0], digest = hash(completion);
      if (!row) throw new Error('CRON_RUN_NOT_FOUND');
      if (!['success', 'failure', 'partial'].includes(completion.status) || typeof completion.summary !== 'string' || !completion.summary.trim()) throw new Error('CRON_COMPLETION_INVALID');
      if (row.completion_hash) { if (row.completion_hash !== digest) throw new Error('CRON_COMPLETION_CONFLICT'); }
      else {
        const schema = json(row.output_schema);
        if (schema && !new Ajv({ strict: false, allErrors: true }).compile(normalizeCronOutputSchema(schema))(completion.result)) throw new Error('CRON_OUTPUT_SCHEMA_INVALID');
        if (row.status !== 'running') throw new Error('CRON_RUN_NOT_RUNNING');
        await c.execute(`UPDATE cron_runs SET completion = ?, completion_hash = ?, completed_at = NOW(3), status = ? WHERE run_id = ?`,
          [JSON.stringify(completion), digest, completion.status === 'failure' ? 'failed' : completion.status, runId]);
      }
      await c.commit();
    } catch (error) { await c.rollback(); throw error; } finally { c.release(); }
  }

  async finish(runId: string, status: CronRunStatus, errorCode?: string, executor?: { execute: (sql: string, values?: any) => Promise<[any, any]> }): Promise<void> {
    await (executor ?? this.pool()).execute(`UPDATE cron_runs SET runner_finished_at = NOW(3), status = IF(completion_hash IS NULL, ?, status), error_code = ? WHERE run_id = ? AND started_at IS NOT NULL`, [status, errorCode ?? null, runId]);
  }

  async recover(): Promise<void> {
    await this.pool().execute(`UPDATE cron_runs r LEFT JOIN workflow_jobs w ON BINARY w.id = BINARY r.run_id SET r.status = IF(r.completion_hash IS NULL, 'unknown', r.status), r.runner_finished_at = NOW(3), r.error_code = 'CRON_RESTART_INTERRUPTED' WHERE r.started_at IS NOT NULL AND r.runner_finished_at IS NULL AND (w.id IS NULL OR w.state <> 'running' OR w.lease_owner IS NULL OR w.lease_expires_at IS NULL OR w.lease_expires_at <= NOW())`);
    await this.pool().execute(`UPDATE cron_job_logs l JOIN cron_runs r ON r.run_id = l.run_id SET l.status = IF(r.status = 'failed', 'error', r.status), l.finished_at = r.runner_finished_at, l.structured_result = COALESCE(r.completion, l.structured_result), l.error_message = r.error_code WHERE l.status = 'running' AND r.runner_finished_at IS NOT NULL`);
  }
}

export const cronRunStore = new CronRunStore();
