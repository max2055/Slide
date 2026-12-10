import { hertzBeatMonitoringCutoverEnabled } from '../monitoring/hertzbeat/cutover.js';
import { platformLogs } from '../platform/structured-log-evidence-adapter.js';
import { publishSystemFailure } from '../platform/system-failure-publisher.js';
import { resolveInvestigationProfile, investigationProfileHash } from '../investigations/profiles.js';

export type WorkflowState = 'queued' | 'running' | 'retry' | 'completed' | 'dead_letter' | 'cancelled';
export interface ClaimedJob { id: string; type: string; payload: Record<string, unknown>; attempts: number; maxAttempts: number; fencingToken: number; queueWaitMs?: number; }
export interface QueueTypeObservation {
  jobType: string; queued: number; retry: number; scheduled: number; ready: number;
  running: number; deadLetter: number; expiredLeases: number; oldestReadyWaitMs: number | null;
}
export interface QueueObservation {
  schemaVersion: 1; generatedAt: string; persistence: 'mysql';
  quality: 'good' | 'degraded' | 'unknown'; types: QueueTypeObservation[]; gaps: string[];
}
export interface ClaimFilter { types: readonly string[]; exclude: boolean; }
export interface WorkflowStore {
  claim(workerId: string, leaseSeconds: number, filter?: ClaimFilter): Promise<ClaimedJob | null>;
  heartbeat(jobId: string, workerId: string, fencingToken: number, leaseSeconds: number): Promise<boolean>;
  complete(jobId: string, workerId: string, fencingToken: number): Promise<boolean>;
  fail(job: ClaimedJob, workerId: string, error: Error, retryAt: Date | null): Promise<boolean>;
}
interface SqlPool { execute<T = unknown>(sql: string, values?: unknown[]): Promise<[T, unknown?]>; }
interface SqlConnection extends SqlPool {
  beginTransaction(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  release(): void;
  destroy(): void;
}
interface TransactionalSqlPool extends SqlPool { getConnection(): Promise<SqlConnection>; }
export type WorkflowJobInput = { id: string; type: string; schemaVersion: number; payload: Record<string, unknown>; idempotencyKey: string; maxAttempts?: number; availableAt?: Date };

// A recovery job is the durable intent. Waiting for the original confirmation
// must not consume attempts or block other jobs; sent is a terminal state.
const notificationOrder = `(job_type <> 'notification.deliver'
  OR COALESCE(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.transition.phase')), '') <> 'recovery'
  OR EXISTS (SELECT 1 FROM notification_delivery_states original_delivery
    WHERE original_delivery.business_key = CONCAT('notification:',
      JSON_UNQUOTE(JSON_EXTRACT(payload, '$.alertId')), ':',
      JSON_UNQUOTE(JSON_EXTRACT(payload, '$.channelId')))
    AND original_delivery.state = 'sent'))`;

function supportedClaimTypes() {
  return (process.env.ANALYSIS_DISPATCH_ENABLED === 'false' ? " AND job_type <> 'analysis.dispatch'" : '')
    + (hertzBeatMonitoringCutoverEnabled() ? " AND job_type NOT IN ('notification.dispatch', 'notification.deliver')" : '');
}

// Only report occurrences journal worker attempts. Other job types keep their
// existing lifecycle, including the separate notification delivery journal.
const reportAttemptJoin = `LEFT JOIN workflow_attempts a
  ON j.job_type = 'report.occurrence' AND a.job_id = j.id AND a.attempt_number = j.attempts
  AND a.worker_id = j.lease_owner AND a.fencing_token = j.fencing_token AND a.state = 'running'`;

export class MysqlWorkflowStore implements WorkflowStore {
  constructor(private readonly poolProvider: () => SqlPool | TransactionalSqlPool | null) {}
  /** Durable gauges, not throughput. Eligibility matches claim, including expired leases. */
  async observeQueue(): Promise<QueueObservation> {
    const eligible = "state IN ('queued', 'retry', 'running') AND available_at <= NOW() AND (lease_expires_at IS NULL OR lease_expires_at < NOW())"
      + ` AND ${notificationOrder}`
      + supportedClaimTypes();
    const [rows] = await this.pool().execute<Array<QueueTypeObservation>>(
      `SELECT job_type AS jobType,
        SUM(state = 'queued') AS queued, SUM(state = 'retry') AS retry,
        SUM(state IN ('queued', 'retry') AND available_at > NOW()) AS scheduled,
        SUM(${eligible}) AS ready, SUM(state = 'running') AS running,
        SUM(state = 'dead_letter') AS deadLetter,
        SUM(state = 'running' AND (lease_expires_at IS NULL OR lease_expires_at < NOW())) AS expiredLeases,
        MAX(CASE WHEN ${eligible} THEN GREATEST(0,
          TIMESTAMPDIFF(MICROSECOND, GREATEST(created_at, available_at), NOW(3)) / 1000) END) AS oldestReadyWaitMs
       FROM workflow_jobs WHERE state IN ('queued', 'retry', 'running', 'dead_letter')
       GROUP BY job_type ORDER BY job_type LIMIT 101`,
    );
    const count = (value: unknown) => Math.max(0, Number(value));
    const types = rows.slice(0, 100).map(row => ({
      jobType: row.jobType, queued: count(row.queued), retry: count(row.retry),
      scheduled: count(row.scheduled), ready: count(row.ready), running: count(row.running),
      deadLetter: count(row.deadLetter), expiredLeases: count(row.expiredLeases),
      oldestReadyWaitMs: row.oldestReadyWaitMs === null ? null : count(row.oldestReadyWaitMs),
    }));
    return { schemaVersion: 1, generatedAt: new Date().toISOString(), persistence: 'mysql',
      quality: rows.length > 100 ? 'degraded' : 'good', types,
      gaps: rows.length > 100 ? ['QUEUE_TYPES_TRUNCATED'] : [] };
  }
  async enqueue(input: WorkflowJobInput): Promise<void> {
    if (!/^[a-z][a-z0-9_.-]{0,127}$/.test(input.type) || !input.idempotencyKey || JSON.stringify(input.payload).length > 64_000) throw new Error('WORKFLOW_JOB_INVALID');
    await this.pool().execute(
      `INSERT INTO workflow_jobs (id, job_type, schema_version, payload, idempotency_key, max_attempts, available_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE id = id`,
      [input.id, input.type, input.schemaVersion, JSON.stringify(input.payload), input.idempotencyKey, input.maxAttempts ?? 5, input.availableAt ?? new Date()],
    );
  }
  async replayDeadLetter(jobId: string): Promise<boolean> {
    const [result] = await this.pool().execute<{ affectedRows: number }>(
      `UPDATE workflow_jobs SET state = 'queued', attempts = 0, available_at = NOW(),
       lease_owner = NULL, lease_expires_at = NULL, last_error = NULL
       WHERE id = ? AND state = 'dead_letter'
       AND job_type IN ('notification.deliver', 'report.notify')
       ${hertzBeatMonitoringCutoverEnabled() ? "AND job_type = 'report.notify'" : ''}
       AND NOT EXISTS (SELECT 1 FROM notification_delivery_states d
         WHERE d.business_key = CONCAT(IF(workflow_jobs.job_type = 'notification.deliver', 'notification:', 'report:'),
           JSON_UNQUOTE(JSON_EXTRACT(workflow_jobs.payload, IF(workflow_jobs.job_type = 'notification.deliver', '$.alertId', '$.reportId'))),
           ':', JSON_UNQUOTE(JSON_EXTRACT(workflow_jobs.payload, '$.channelId')),
           IF(JSON_EXTRACT(workflow_jobs.payload,'$.transition.id') IS NULL,'',CONCAT(':',JSON_UNQUOTE(JSON_EXTRACT(workflow_jobs.payload,'$.transition.id')))))
         AND d.state IN ('sending', 'unknown'))`, [jobId],
    );
    return Number(result.affectedRows) === 1;
  }
  async isDeadLetter(jobId: string): Promise<boolean> {
    const [rows] = await this.pool().execute<Array<{ id: string }>>(
      "SELECT id FROM workflow_jobs WHERE id = ? AND state = 'dead_letter' LIMIT 1", [jobId],
    );
    return rows.length === 1;
  }
  async listDeadLetters(limit = 50): Promise<Array<{ id: string; type: string; payload: Record<string, unknown>; attempts: number; lastError: string | null; createdAt: Date | string }>> {
    const safeLimit = Math.min(Math.max(Number.isFinite(limit) ? Math.floor(limit) : 50, 1), 200);
    const [rows] = await this.pool().execute<Array<any>>(
      `SELECT id, job_type AS type, payload, attempts, last_error AS lastError, created_at AS createdAt
       FROM workflow_jobs WHERE state = 'dead_letter' AND job_type IN ('notification.deliver', 'report.notify')
       ORDER BY ${hertzBeatMonitoringCutoverEnabled() ? "(job_type = 'report.notify') DESC, " : ''}updated_at DESC LIMIT ${safeLimit}`,
    );
    return rows.map((row) => ({ ...row, payload: typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload }));
  }
  async claim(workerId: string, leaseSeconds: number, filter?: ClaimFilter): Promise<ClaimedJob | null> {
    const pool = this.pool();
    const typeFilter = filter?.types.length ? `AND job_type ${filter.exclude ? 'NOT IN' : 'IN'} (${filter.types.map(() => '?').join(', ')})` : '';
    // A locking UPDATE over a queue scan acquires cross-lane gap locks and can
    // deadlock even when job types differ. Read an optimistic candidate, then
    // fence a primary-key-only update; a raced claimant simply returns idle.
    const [candidates] = await pool.execute<Array<{ id: string; type: string }>>(
      `SELECT id, job_type AS type FROM workflow_jobs WHERE state IN ('queued', 'retry', 'running')
       AND available_at <= NOW() AND (lease_expires_at IS NULL OR lease_expires_at < NOW())
       AND ${notificationOrder}
       ${supportedClaimTypes()}
       ${typeFilter} ORDER BY available_at, created_at, id LIMIT 1`, [...(filter?.types ?? [])],
    );
    const candidate = candidates[0];
    if (!candidate) return null;
    if (candidate.type === 'report.occurrence') {
      if (!('getConnection' in pool)) throw new Error('WORKFLOW_ATTEMPT_TRANSACTION_UNAVAILABLE');
      return this.claimReportAttempt(pool, candidate.id, workerId, leaseSeconds);
    }
    if (!await this.acquireLease(pool, candidate.id, workerId, leaseSeconds)) return null;
    return this.readClaim(pool, candidate.id, workerId);
  }
  private async acquireLease(pool: SqlPool, jobId: string, workerId: string, leaseSeconds: number): Promise<boolean> {
    const [result] = await pool.execute<{ affectedRows: number }>(
      `UPDATE workflow_jobs SET state = 'running', attempts = attempts + 1, lease_owner = ?,
       lease_expires_at = DATE_ADD(NOW(), INTERVAL ? SECOND), fencing_token = fencing_token + 1
       WHERE id = ? AND state IN ('queued', 'retry', 'running') AND available_at <= NOW()
       AND (lease_expires_at IS NULL OR lease_expires_at < NOW()) AND ${notificationOrder}`,
      [workerId, leaseSeconds, jobId],
    );
    return Number(result.affectedRows) === 1;
  }
  private async readClaim(pool: SqlPool, jobId: string, workerId: string): Promise<ClaimedJob | null> {
    const [rows] = await pool.execute<Array<any>>(
      `SELECT id, job_type AS type, payload, attempts, max_attempts AS maxAttempts, fencing_token AS fencingToken,
         GREATEST(0, TIMESTAMPDIFF(MICROSECOND, GREATEST(created_at, available_at), NOW(3)) / 1000) AS queueWaitMs
       FROM workflow_jobs WHERE id = ? AND lease_owner = ? AND state = 'running' AND lease_expires_at > NOW()
       LIMIT 1`, [jobId, workerId],
    );
    const row = rows[0];
    return row ? { id: row.id, type: row.type, payload: typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload, attempts: Number(row.attempts), maxAttempts: Number(row.maxAttempts), fencingToken: Number(row.fencingToken),
      ...(row.queueWaitMs !== undefined ? { queueWaitMs: Number(row.queueWaitMs) } : {}) } : null;
  }
  private async claimReportAttempt(pool: TransactionalSqlPool, jobId: string, workerId: string, leaseSeconds: number): Promise<ClaimedJob | null> {
    const connection = await pool.getConnection();
    let discardConnection = false;
    try {
      await connection.beginTransaction();
      if (!await this.acquireLease(connection, jobId, workerId, leaseSeconds)) {
        await connection.commit();
        return null;
      }
      await connection.execute(
        `UPDATE workflow_attempts a JOIN workflow_jobs j
         ON a.job_id = j.id AND a.attempt_number = j.attempts - 1 AND a.fencing_token = j.fencing_token - 1
         SET a.state = 'abandoned', a.finished_at = NOW(), a.error_message = 'WORKFLOW_LEASE_LOST'
         WHERE j.id = ? AND a.state = 'running'`,
        [jobId],
      );
      await connection.execute(
        `INSERT INTO workflow_attempts (job_id, attempt_number, worker_id, fencing_token, state)
         SELECT id, attempts, lease_owner, fencing_token, 'running' FROM workflow_jobs WHERE id = ?`,
        [jobId],
      );
      // The attempt writes may wait for a lock. Hand back only a lease that is
      // still current, without leaving a journal row if the claim rolls back.
      const job = await this.readClaim(connection, jobId, workerId);
      if (!job) throw new Error('WORKFLOW_ATTEMPT_CLAIM_NOT_READABLE');
      await connection.commit();
      return job;
    } catch (error) {
      try {
        await connection.rollback();
      } catch {
        // A failed rollback leaves the session unsafe for another borrower.
        discardConnection = true;
        try { connection.destroy(); } catch { /* Preserve the original error. */ }
      }
      throw error;
    } finally {
      if (!discardConnection) connection.release();
    }
  }
  /** Unknown/global handlers deliberately exclude every other resource. Never trust an added instanceId. */
  async resourcesFor(job: ClaimedJob, context?: Pick<JobExecutionContext, 'workerId'>): Promise<string[]> {
    if (job.type === 'investigation.execute') {
      if (!context) return ['*'];
      const [requests] = await this.pool().execute<Array<any>>(`SELECT q.request_snapshot AS snapshot,
        q.investigation_id AS investigationId, q.id AS requestId,
        i.profile_id AS profileId, i.profile_version AS profileVersion
        FROM investigation_requests q JOIN investigations i ON BINARY i.id=BINARY q.investigation_id
        JOIN workflow_jobs j ON BINARY j.id=BINARY q.job_id
        WHERE j.id=? AND j.job_type='investigation.execute' AND j.state='running'
        AND j.fencing_token=? AND j.lease_owner=? AND j.lease_expires_at>NOW(3)
        AND q.id=? AND q.investigation_id=? AND BINARY i.active_request_id=BINARY q.id AND q.cancel_requested_at IS NULL
        AND BINARY JSON_UNQUOTE(JSON_EXTRACT(j.payload,'$.requestId'))=BINARY q.id
        AND BINARY JSON_UNQUOTE(JSON_EXTRACT(j.payload,'$.investigationId'))=BINARY i.id`,
      [job.id, job.fencingToken, context.workerId, job.payload.requestId, job.payload.investigationId]);
      if (requests.length !== 1) return ['*'];
      try {
        const row = requests[0], s = typeof row.snapshot === 'string' ? JSON.parse(row.snapshot) : row.snapshot;
        const profile = resolveInvestigationProfile(s.profileId, s.profileVersion);
        if (s.id !== row.investigationId || row.requestId !== job.payload.requestId
          || s.profileId !== row.profileId || s.profileVersion !== Number(row.profileVersion)
          || !profile.readonly || s.authority?.profileHash !== investigationProfileHash(profile)
          || !Array.isArray(s.resources) || s.resources.length > 100
          || s.resources.some((r: any) => !['instance','server','network_device'].includes(r.type) || !Number.isSafeInteger(r.id) || r.id <= 0)) return ['*'];
        return [`investigation:${row.investigationId}`, ...s.resources.map((r: any) => `read:${r.type}:${r.id}`)];
      } catch { return ['*']; }
    }
    let rows: Array<{ instanceId: number | null; type?: string }> = [];
    if (job.type === 'report.occurrence') {
      [rows] = await this.pool().execute<typeof rows>(`SELECT JSON_UNQUOTE(JSON_EXTRACT(config_snapshot, '$.instance_id')) AS instanceId,
        JSON_UNQUOTE(JSON_EXTRACT(config_snapshot, '$.type')) AS type FROM report_schedule_occurrences
        WHERE config_id = ? AND occurrence_at = ? AND workflow_job_id = ?`,
        [job.payload.configId, new Date(String(job.payload.occurrenceAt)), job.id]);
      if (rows[0]?.type === 'server_health') return ['*'];
    } else if (job.type === 'notification.deliver' || job.type === 'report.notify') {
      const alert = job.type === 'notification.deliver';
      [rows] = await this.pool().execute<typeof rows>(`SELECT instance_id AS instanceId FROM ${alert ? 'alerts' : 'reports'} WHERE id = ?`,
        [alert ? job.payload.alertId : job.payload.reportId]);
    } else if (job.type === 'metrics.collect') {
      const resource = job.payload.resource as { type?: string; id?: number } | undefined;
      if (!context || !resource || !['instance','server','network_device'].includes(resource.type ?? '')
        || !Number.isSafeInteger(resource.id) || resource.id! <= 0 || !Number.isSafeInteger(job.payload.revision)) return ['*'];
      const key = `${resource.type}:${resource.id}`;
      const [schedules] = await this.pool().execute<Array<{ resourceKey: string; revision: number }>>(`SELECT s.resource_key AS resourceKey, s.revision
        FROM metric_schedule s JOIN workflow_jobs j ON BINARY j.id=BINARY s.job_id
        WHERE j.id=? AND j.job_type='metrics.collect' AND j.state='running'
        AND j.fencing_token=? AND j.lease_owner=? AND j.lease_expires_at>NOW(3)
        AND s.resource_key=? AND s.revision=?
        AND JSON_UNQUOTE(JSON_EXTRACT(j.payload,'$.resource.type'))=?
        AND JSON_UNQUOTE(JSON_EXTRACT(j.payload,'$.resource.id'))=?
        AND JSON_UNQUOTE(JSON_EXTRACT(j.payload,'$.revision'))=s.revision`,
      [job.id, job.fencingToken, context.workerId, key, job.payload.revision, resource.type, String(resource.id)]);
      return schedules.length === 1 && schedules[0].resourceKey === key && Number(schedules[0].revision) === job.payload.revision
        ? [`collection:${key}`, `read:${key}`] : ['*'];
    } else if (job.type === 'metrics.collect_now') {
      const resource = job.payload.resource as { type?: string; id?: number } | undefined;
      if (!context || !resource || !['instance','server','network_device'].includes(resource.type ?? '')
        || !Number.isSafeInteger(resource.id) || resource.id! <= 0 || !Number.isSafeInteger(job.payload.revision)
        || typeof job.payload.request_id !== 'string') return ['*'];
      const key = `${resource.type}:${resource.id}`;
      // Same resource key as the cadence path: a manual task and a scheduled job
      // never read one resource at the same time.
      const [tasks] = await this.pool().execute<Array<{ resourceKey: string; revision: number }>>(`SELECT r.resource_key AS resourceKey, r.revision
        FROM metric_collect_requests r JOIN workflow_jobs j ON BINARY j.id=BINARY r.job_id
        WHERE r.id=? AND r.job_id=? AND j.id=? AND j.job_type='metrics.collect_now' AND j.state='running'
        AND j.fencing_token=? AND j.lease_owner=? AND j.lease_expires_at>NOW(3)
        AND r.state IN ('accepted','running') AND r.resource_key=? AND r.revision=?
        AND JSON_UNQUOTE(JSON_EXTRACT(j.payload,'$.request_id'))=?
        AND JSON_UNQUOTE(JSON_EXTRACT(j.payload,'$.resource.type'))=?
        AND JSON_UNQUOTE(JSON_EXTRACT(j.payload,'$.resource.id'))=?
        AND JSON_UNQUOTE(JSON_EXTRACT(j.payload,'$.revision'))=r.revision`,
      [job.payload.request_id, job.id, job.id, job.fencingToken, context.workerId, key, job.payload.revision,
        job.payload.request_id, resource.type, String(resource.id)]);
      return tasks.length === 1 && tasks[0].resourceKey === key && Number(tasks[0].revision) === job.payload.revision
        ? [`collection:${key}`, `read:${key}`] : ['*'];
    }
    const id = Number(rows[0]?.instanceId);
    return Number.isSafeInteger(id) && id > 0 ? [`instance:${id}`] : ['*'];
  }
  async heartbeat(jobId: string, workerId: string, fencingToken: number, leaseSeconds: number): Promise<boolean> {
    const [result] = await this.pool().execute<{ affectedRows: number }>(
      `UPDATE workflow_jobs SET lease_expires_at = DATE_ADD(NOW(), INTERVAL ? SECOND)
       WHERE id = ? AND state = 'running' AND lease_owner = ? AND fencing_token = ? AND lease_expires_at > NOW()`,
      [leaseSeconds, jobId, workerId, fencingToken],
    );
    return Number(result.affectedRows) === 1;
  }
  async complete(jobId: string, workerId: string, fencingToken: number): Promise<boolean> {
    const [result] = await this.pool().execute<{ affectedRows: number }>(
      `UPDATE workflow_jobs j ${reportAttemptJoin}
       SET j.state = 'completed', j.completed_at = NOW(), j.lease_owner = NULL, j.lease_expires_at = NULL,
           a.state = 'succeeded', a.finished_at = NOW()
       WHERE j.id = ? AND j.state = 'running' AND j.lease_owner = ? AND j.fencing_token = ? AND j.lease_expires_at > NOW()`,
      [jobId, workerId, fencingToken],
    );
    return Number(result.affectedRows) > 0;
  }
  async fail(job: ClaimedJob, workerId: string, error: Error, retryAt: Date | null): Promise<boolean> {
    const state = retryAt ? 'retry' : 'dead_letter';
    const values = [state, retryAt ?? new Date(), error.message.slice(0, 4096), job.id, workerId, job.fencingToken];
    if (job.type === 'report.occurrence') {
      const [result] = await this.pool().execute<{ affectedRows: number }>(
        `UPDATE workflow_jobs j ${reportAttemptJoin}
         SET j.state = ?, j.available_at = ?, j.last_error = ?, j.lease_owner = NULL, j.lease_expires_at = NULL,
             a.state = 'failed', a.finished_at = NOW(), a.error_message = 'WORKFLOW_HANDLER_FAILED'
         WHERE j.id = ? AND j.state = 'running' AND j.lease_owner = ? AND j.fencing_token = ? AND j.lease_expires_at > NOW()`,
        values,
      );
      return Number(result.affectedRows) > 0;
    }
    const [result] = await this.pool().execute<{ affectedRows: number }>(
      `UPDATE workflow_jobs SET state = ?, available_at = ?, last_error = ?, lease_owner = NULL, lease_expires_at = NULL
       WHERE id = ? AND state = 'running' AND lease_owner = ? AND fencing_token = ? AND lease_expires_at > NOW()`,
      values,
    );
    return Number(result.affectedRows) === 1;
  }
  private pool(): SqlPool | TransactionalSqlPool { const pool = this.poolProvider(); if (!pool) throw new Error('WORKFLOW_STORE_UNAVAILABLE'); return pool; }
}
export interface JobExecutionContext { readonly signal: AbortSignal; readonly workerId: string; readonly fencingToken: number; }

export class WorkerRuntime {
  private runInFlight = false;
  private stopped = false;
  private controller?: AbortController;
  private activeRun?: Promise<void>;
  private pendingRenewal?: Promise<void>;

  /** Bounded drain. A non-cooperative handler remains quarantined until it settles. */
  async shutdown(timeoutMs = 5_000): Promise<boolean> {
    this.stopped = true;
    this.controller?.abort(new Error('WORKFLOW_SHUTDOWN'));
    if (!this.activeRun && !this.pendingRenewal) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.all([this.activeRun, this.pendingRenewal]).then(() => true),
        new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  constructor(private readonly store: WorkflowStore, readonly workerId: string, private readonly leaseSeconds = 30) {}
  async claim(): Promise<ClaimedJob | null> { return this.store.claim(this.workerId, this.leaseSeconds); }
  async heartbeat(job: ClaimedJob): Promise<boolean> { return this.store.heartbeat(job.id, this.workerId, job.fencingToken, this.leaseSeconds); }
  async runOnce(handler: (job: ClaimedJob, context: JobExecutionContext) => Promise<void>, now = Date.now()): Promise<'idle' | WorkflowState> {
    if (this.stopped) return 'cancelled';
    if (this.runInFlight || this.pendingRenewal) return 'running';
    this.runInFlight = true;
    const controller = new AbortController();
    this.controller = controller;
    let release!: () => void;
    this.activeRun = new Promise<void>(resolve => { release = resolve; });
    try {
      const job = await this.claim();
      if (controller.signal.aborted) return 'cancelled';
      if (!job) return 'idle';
      const startedAt = performance.now();
      const durationMs = () => Math.max(0, performance.now() - startedAt);
      platformLogs.record({ component: 'queue', eventType: 'job.claimed', status: 'ok', correlationId: job.id, jobType: job.type });
      if (Number.isFinite(job.queueWaitMs) && job.queueWaitMs! >= 0) {
        platformLogs.record({ component: 'queue', eventType: 'job.wait', status: 'ok', correlationId: job.id, jobType: job.type, durationMs: job.queueWaitMs });
      }

      let heartbeatStopped = false;
      let heartbeatInFlight: Promise<void> | null = null;
      let leaseLost = false;
      let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
      const heartbeatIntervalMs = Math.max(1, Math.floor(this.leaseSeconds * 1_000 / 3));
      const heartbeatTimeoutMs = Math.max(1, Math.floor(heartbeatIntervalMs / 2));
      const markLeaseLost = () => {
        if (leaseLost) return;
        leaseLost = true;
        controller.abort(new Error('WORKFLOW_LEASE_LOST'));
        platformLogs.record({ component: 'queue', eventType: 'job.lease_lost', status: 'unknown', correlationId: job.id, jobType: job.type, errorCode: 'WORKFLOW_LEASE_LOST' });
        heartbeatStopped = true;
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        console.error(`[WorkerRuntime] WORKFLOW_LEASE_LOST:${job.id}`);
      };
      const stopHeartbeat = () => {
        heartbeatStopped = true;
        if (heartbeatTimer) clearInterval(heartbeatTimer);
      };
      controller.signal.addEventListener('abort', stopHeartbeat, { once: true });
      const heartbeat = () => {
        if (heartbeatStopped || heartbeatInFlight) return;
        let heartbeatTimeoutTimer: ReturnType<typeof setTimeout> | undefined;
        let onAbort!: () => void;
        const cancelled = new Promise<boolean>(resolve => {
          onAbort = () => resolve(true);
          controller.signal.addEventListener('abort', onAbort, { once: true });
        });
        const heartbeatTimeout = new Promise<boolean>((resolve) => {
          heartbeatTimeoutTimer = setTimeout(() => resolve(false), heartbeatTimeoutMs);
          heartbeatTimeoutTimer.unref?.();
        });
        const renewal = this.heartbeat(job);
        // The DB driver cannot cancel this request. Keep the runtime quarantined
        // after timeout until it settles, rather than accumulating pending queries.
        this.pendingRenewal = renewal.then(() => {}, () => {}).finally(() => { this.pendingRenewal = undefined; });
        heartbeatInFlight = Promise.race([renewal, heartbeatTimeout, cancelled])
          .then((renewed) => { if (!renewed && !controller.signal.aborted) markLeaseLost(); })
          .catch(() => { if (!controller.signal.aborted) markLeaseLost(); })
          .finally(() => {
            if (heartbeatTimeoutTimer) clearTimeout(heartbeatTimeoutTimer);
            controller.signal.removeEventListener('abort', onAbort);
            heartbeatInFlight = null;
          });
      };

      try {
        heartbeatTimer = setInterval(heartbeat, heartbeatIntervalMs);
        heartbeatTimer.unref?.();

        let handlerFailed = false;
        let handlerError: unknown;
        try {
          await handler(job, { signal: controller.signal, workerId: this.workerId, fencingToken: job.fencingToken });
        } catch (error) {
          handlerFailed = true;
          handlerError = error;
        }
        platformLogs.record({ component: 'queue', eventType: 'job.executed', status: controller.signal.aborted ? 'unknown' : handlerFailed ? 'failed' : 'ok',
          correlationId: job.id, jobType: job.type, durationMs: durationMs() });

        heartbeatStopped = true;
        clearInterval(heartbeatTimer);
        const pendingHeartbeat = heartbeatInFlight;
        if (pendingHeartbeat) await pendingHeartbeat;
        if (controller.signal.aborted) {
          if (!leaseLost) platformLogs.record({ component: 'queue', eventType: 'job.cancelled', status: 'unknown', correlationId: job.id, jobType: job.type });
          return leaseLost ? 'retry' : 'cancelled';
        }

        if (!handlerFailed) {
          const complete = await this.store.complete(job.id, this.workerId, job.fencingToken);
          platformLogs.record({ component: 'queue', eventType: complete ? 'job.completed' : 'job.lease_lost', status: complete ? 'ok' : 'unknown',
            correlationId: job.id, jobType: job.type, durationMs: durationMs(), errorCode: complete ? undefined : 'WORKFLOW_LEASE_LOST' });
          return complete ? 'completed' : 'retry';
        }
        const retryAt = job.attempts >= job.maxAttempts ? null : new Date(now + Math.min(60_000, 1_000 * 2 ** Math.max(0, job.attempts - 1)));
        const recorded = await this.store.fail(job, this.workerId, handlerError instanceof Error ? handlerError : new Error(String(handlerError)), retryAt);
        // An intake failure already retains its original durable queue fact.
        // Enqueuing another intake job here would recurse when ingest is down.
        if (recorded && job.type !== 'system.event.ingest') publishSystemFailure({ component: 'queue', sourceEventId: `${job.id}:${job.fencingToken}`, correlationId: job.id,
          occurredAt: new Date().toISOString(), stableErrorCode: 'WORKFLOW_HANDLER_FAILED', callsite: `workflow:${job.type}`,
          origin: job.type.startsWith('investigation.') || job.type === 'system.event.ingest' ? 'investigation_engine' : 'workflow',
          facts: { jobId: job.id, jobType: job.type, attempt: job.attempts, fencingToken: job.fencingToken, outcome: retryAt ? 'retry' : 'dead_letter' },
          releaseId: process.env.SLIDE_RELEASE_ID,
          commitSha: /^[a-f0-9]{40}$/.test(process.env.SLIDE_COMMIT_SHA ?? '') ? process.env.SLIDE_COMMIT_SHA : undefined });
        platformLogs.record({ component: 'queue', eventType: recorded ? retryAt ? 'job.retry' : 'job.dead_letter' : 'job.lease_lost', status: recorded ? 'failed' : 'unknown',
          correlationId: job.id, jobType: job.type, durationMs: durationMs(), errorCode: recorded ? 'WORKFLOW_HANDLER_FAILED' : 'WORKFLOW_LEASE_LOST' });
        return !recorded || retryAt ? 'retry' : 'dead_letter';
      } finally {
        stopHeartbeat();
        controller.signal.removeEventListener('abort', stopHeartbeat);
      }
    } catch (error) {
      platformLogs.record({ component: 'queue', eventType: 'worker.error', status: 'failed', errorCode: 'WORKFLOW_STORE_OR_HANDLER_ERROR' });
      throw error;
    } finally {
      this.runInFlight = false;
      this.controller = undefined;
      this.activeRun = undefined;
      release();
    }
  }
}
