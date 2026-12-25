import { platformLogs } from '../platform/structured-log-evidence-adapter.js';
import { publishSystemFailure } from '../platform/system-failure-publisher.js';
import { resolveInvestigationProfile, investigationProfileHash } from '../investigations/profiles.js';

export type WorkflowState = 'queued' | 'running' | 'retry' | 'completed' | 'dead_letter' | 'cancelled';
export interface ClaimedJob { id: string; type: string; payload: Record<string, unknown>; attempts: number; maxAttempts: number; fencingToken: number; queueWaitMs?: number; }
export interface QueueTypeObservation {
  jobType: string; queued: number; retry: number; scheduled: number; ready: number;
  running: number; deadLetter: number; expiredLeases: number; oldestReadyWaitMs: number | null;
}
export interface QueueObservation { schemaVersion: 1; generatedAt: string; persistence: 'mysql'; quality: 'good' | 'degraded' | 'unknown'; types: QueueTypeObservation[]; gaps: string[]; }
export interface ClaimFilter { types: readonly string[]; exclude: boolean; }
export interface WorkflowStore {
  claim(workerId: string, leaseSeconds: number, filter?: ClaimFilter): Promise<ClaimedJob | null>;
  heartbeat(jobId: string, workerId: string, fencingToken: number, leaseSeconds: number): Promise<boolean>;
  complete(jobId: string, workerId: string, fencingToken: number): Promise<boolean>;
  fail(job: ClaimedJob, workerId: string, error: Error, retryAt: Date | null): Promise<boolean>;
}
interface SqlPool { execute<T = unknown>(sql: string, values?: unknown[]): Promise<[T, unknown?]>; }
interface SqlConnection extends SqlPool { beginTransaction(): Promise<void>; commit(): Promise<void>; rollback(): Promise<void>; release(): void; destroy(): void; }
interface TransactionalSqlPool extends SqlPool { getConnection(): Promise<SqlConnection>; }
export type WorkflowJobInput = { id: string; type: string; schemaVersion: number; payload: Record<string, unknown>; idempotencyKey: string; maxAttempts?: number; availableAt?: Date };
export interface JobExecutionContext { readonly signal: AbortSignal; readonly workerId: string; readonly fencingToken: number; }

const notificationOrder = `(job_type <> 'notification.deliver' OR COALESCE(JSON_UNQUOTE(JSON_EXTRACT(payload, '$.transition.phase')), '') <> 'recovery' OR EXISTS (SELECT 1 FROM notification_delivery_states original_delivery WHERE original_delivery.business_key = CONCAT('notification:', JSON_UNQUOTE(JSON_EXTRACT(payload, '$.alertId')), ':', JSON_UNQUOTE(JSON_EXTRACT(payload, '$.channelId'))) AND original_delivery.state = 'sent'))`;
const supportedClaimTypes = () => (process.env.ANALYSIS_DISPATCH_ENABLED === 'false' ? " AND job_type <> 'analysis.dispatch'" : '') + " AND job_type NOT IN ('notification.dispatch', 'notification.deliver')";
const reportAttemptJoin = `LEFT JOIN workflow_attempts a ON j.job_type = 'report.occurrence' AND a.job_id = j.id AND a.attempt_number = j.attempts AND a.worker_id = j.lease_owner AND a.fencing_token = j.fencing_token AND a.state = 'running'`;

export class MysqlWorkflowStore implements WorkflowStore {
  constructor(private readonly poolProvider: () => SqlPool | TransactionalSqlPool | null) {}
  private pool(): SqlPool | TransactionalSqlPool { const p = this.poolProvider(); if (!p) throw new Error('WORKFLOW_STORE_UNAVAILABLE'); return p; }

  async observeQueue(): Promise<QueueObservation> {
    const eligible = `state IN ('queued', 'retry', 'running') AND available_at <= NOW() AND (lease_expires_at IS NULL OR lease_expires_at < NOW()) AND ${notificationOrder}${supportedClaimTypes()}`;
    const [rows] = await this.pool().execute<Array<QueueTypeObservation>>(
      `SELECT job_type AS jobType, SUM(state = 'queued') AS queued, SUM(state = 'retry') AS retry,
        SUM(state IN ('queued', 'retry') AND available_at > NOW()) AS scheduled, SUM(${eligible}) AS ready,
        SUM(state = 'running') AS running, SUM(state = 'dead_letter') AS deadLetter,
        SUM(state = 'running' AND (lease_expires_at IS NULL OR lease_expires_at < NOW())) AS expiredLeases,
        MAX(CASE WHEN ${eligible} THEN GREATEST(0, TIMESTAMPDIFF(MICROSECOND, GREATEST(created_at, available_at), NOW(3)) / 1000) END) AS oldestReadyWaitMs
       FROM workflow_jobs WHERE state IN ('queued', 'retry', 'running', 'dead_letter') GROUP BY job_type ORDER BY job_type LIMIT 101`);
    const n = (v: unknown) => Math.max(0, Number(v));
    return {
      schemaVersion: 1, generatedAt: new Date().toISOString(), persistence: 'mysql',
      quality: rows.length > 100 ? 'degraded' : 'good', gaps: rows.length > 100 ? ['QUEUE_TYPES_TRUNCATED'] : [],
      types: rows.slice(0, 100).map(r => ({ jobType: r.jobType, queued: n(r.queued), retry: n(r.retry), scheduled: n(r.scheduled), ready: n(r.ready), running: n(r.running), deadLetter: n(r.deadLetter), expiredLeases: n(r.expiredLeases), oldestReadyWaitMs: r.oldestReadyWaitMs === null ? null : n(r.oldestReadyWaitMs) })),
    };
  }

  async enqueue(input: WorkflowJobInput): Promise<void> {
    if (!/^[a-z][a-z0-9_.-]{0,127}$/.test(input.type) || !input.idempotencyKey || JSON.stringify(input.payload).length > 64_000) throw new Error('WORKFLOW_JOB_INVALID');
    await this.pool().execute(
      `INSERT INTO workflow_jobs (id, job_type, schema_version, payload, idempotency_key, max_attempts, available_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE id = id`,
      [input.id, input.type, input.schemaVersion, JSON.stringify(input.payload), input.idempotencyKey, input.maxAttempts ?? 5, input.availableAt ?? new Date()]);
  }

  async isDeadLetter(jobId: string): Promise<boolean> {
    const [rows] = await this.pool().execute<Array<{ id: string }>>("SELECT id FROM workflow_jobs WHERE id = ? AND state = 'dead_letter' LIMIT 1", [jobId]);
    return rows.length === 1;
  }

  async listDeadLetters(limit = 50): Promise<Array<{ id: string; type: string; payload: Record<string, unknown>; attempts: number; lastError: string | null; createdAt: Date | string }>> {
    const safeLimit = Math.min(Math.max(Number.isFinite(limit) ? Math.floor(limit) : 50, 1), 200);
    const [rows] = await this.pool().execute<Array<any>>(
      `SELECT id, job_type AS type, payload, attempts, last_error AS lastError, created_at AS createdAt FROM workflow_jobs WHERE state = 'dead_letter' AND job_type IN ('notification.deliver', 'report.notify') ORDER BY (job_type = 'report.notify') DESC, updated_at DESC LIMIT ${safeLimit}`);
    return rows.map(r => ({ ...r, payload: typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload }));
  }

  async claim(workerId: string, leaseSeconds: number, filter?: ClaimFilter): Promise<ClaimedJob | null> {
    const pool = this.pool();
    const typeFilter = filter?.types.length ? `AND job_type ${filter.exclude ? 'NOT IN' : 'IN'} (${filter.types.map(() => '?').join(', ')})` : '';
    const [candidates] = await pool.execute<Array<{ id: string; type: string }>>(
      `SELECT id, job_type AS type FROM workflow_jobs WHERE state IN ('queued', 'retry', 'running') AND available_at <= NOW() AND (lease_expires_at IS NULL OR lease_expires_at < NOW()) AND ${notificationOrder}${supportedClaimTypes()} ${typeFilter} ORDER BY available_at, created_at, id LIMIT 1`,
      [...(filter?.types ?? [])]);
    const c = candidates[0];
    if (!c) return null;
    if (c.type === 'report.occurrence') {
      if (!('getConnection' in pool)) throw new Error('WORKFLOW_ATTEMPT_TRANSACTION_UNAVAILABLE');
      return this.claimReportAttempt(pool, c.id, workerId, leaseSeconds);
    }
    return (await this.acquireLease(pool, c.id, workerId, leaseSeconds)) ? this.readClaim(pool, c.id, workerId) : null;
  }

  private async acquireLease(pool: SqlPool, jobId: string, workerId: string, leaseSeconds: number): Promise<boolean> {
    const [result] = await pool.execute<{ affectedRows: number }>(
      `UPDATE workflow_jobs SET state = 'running', attempts = attempts + 1, lease_owner = ?, lease_expires_at = DATE_ADD(NOW(), INTERVAL ? SECOND), fencing_token = fencing_token + 1
       WHERE id = ? AND state IN ('queued', 'retry', 'running') AND available_at <= NOW() AND (lease_expires_at IS NULL OR lease_expires_at < NOW()) AND ${notificationOrder}`,
      [workerId, leaseSeconds, jobId]);
    return Number(result.affectedRows) === 1;
  }

  private async readClaim(pool: SqlPool, jobId: string, workerId: string): Promise<ClaimedJob | null> {
    const [rows] = await pool.execute<Array<any>>(
      `SELECT id, job_type AS type, payload, attempts, max_attempts AS maxAttempts, fencing_token AS fencingToken, GREATEST(0, TIMESTAMPDIFF(MICROSECOND, GREATEST(created_at, available_at), NOW(3)) / 1000) AS queueWaitMs
       FROM workflow_jobs WHERE id = ? AND lease_owner = ? AND state = 'running' AND lease_expires_at > NOW() LIMIT 1`, [jobId, workerId]);
    const r = rows[0];
    return r ? { id: r.id, type: r.type, payload: typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload, attempts: Number(r.attempts), maxAttempts: Number(r.maxAttempts), fencingToken: Number(r.fencingToken), ...(r.queueWaitMs !== undefined ? { queueWaitMs: Number(r.queueWaitMs) } : {}) } : null;
  }

  private async claimReportAttempt(pool: TransactionalSqlPool, jobId: string, workerId: string, leaseSeconds: number): Promise<ClaimedJob | null> {
    const conn = await pool.getConnection();
    let discard = false;
    try {
      await conn.beginTransaction();
      if (!await this.acquireLease(conn, jobId, workerId, leaseSeconds)) { await conn.commit(); return null; }
      await conn.execute(`UPDATE workflow_attempts a JOIN workflow_jobs j ON a.job_id = j.id AND a.attempt_number = j.attempts - 1 AND a.fencing_token = j.fencing_token - 1 SET a.state = 'abandoned', a.finished_at = NOW(), a.error_message = 'WORKFLOW_LEASE_LOST' WHERE j.id = ? AND a.state = 'running'`, [jobId]);
      await conn.execute(`INSERT INTO workflow_attempts (job_id, attempt_number, worker_id, fencing_token, state) SELECT id, attempts, lease_owner, fencing_token, 'running' FROM workflow_jobs WHERE id = ?`, [jobId]);
      const job = await this.readClaim(conn, jobId, workerId);
      if (!job) throw new Error('WORKFLOW_ATTEMPT_CLAIM_NOT_READABLE');
      await conn.commit();
      return job;
    } catch (error) {
      try { await conn.rollback(); } catch { discard = true; try { conn.destroy(); } catch { /* preserve error */ } }
      throw error;
    } finally { if (!discard) conn.release(); }
  }

  async resourcesFor(job: ClaimedJob, context?: Pick<JobExecutionContext, 'workerId'>): Promise<string[]> {
    if (job.type === 'investigation.execute') {
      if (!context) return ['*'];
      const [requests] = await this.pool().execute<Array<any>>(
        `SELECT q.request_snapshot AS snapshot, q.investigation_id AS investigationId, q.id AS requestId, i.profile_id AS profileId, i.profile_version AS profileVersion
         FROM investigation_requests q JOIN investigations i ON BINARY i.id=BINARY q.investigation_id JOIN workflow_jobs j ON BINARY j.id=BINARY q.job_id
         WHERE j.id=? AND j.job_type='investigation.execute' AND j.state='running' AND j.fencing_token=? AND j.lease_owner=? AND j.lease_expires_at>NOW(3)
         AND q.id=? AND q.investigation_id=? AND BINARY i.active_request_id=BINARY q.id AND q.cancel_requested_at IS NULL
         AND BINARY JSON_UNQUOTE(JSON_EXTRACT(j.payload,'$.requestId'))=BINARY q.id AND BINARY JSON_UNQUOTE(JSON_EXTRACT(j.payload,'$.investigationId'))=BINARY i.id`,
        [job.id, job.fencingToken, context.workerId, job.payload.requestId, job.payload.investigationId]);
      if (requests.length !== 1) return ['*'];
      try {
        const row = requests[0], s = typeof row.snapshot === 'string' ? JSON.parse(row.snapshot) : row.snapshot;
        const profile = resolveInvestigationProfile(s.profileId, s.profileVersion);
        if (s.id !== row.investigationId || row.requestId !== job.payload.requestId || s.profileId !== row.profileId || s.profileVersion !== Number(row.profileVersion)
          || !profile.readonly || s.authority?.profileHash !== investigationProfileHash(profile) || !Array.isArray(s.resources) || s.resources.length > 100
          || s.resources.some((r: any) => !['instance', 'server', 'network_device'].includes(r.type) || !Number.isSafeInteger(r.id) || r.id <= 0)) return ['*'];
        return [`investigation:${row.investigationId}`, ...s.resources.map((r: any) => `read:${r.type}:${r.id}`)];
      } catch { return ['*']; }
    }
    if (job.type === 'metrics.collect' || job.type === 'metrics.collect_now') {
      const resource = job.payload.resource as { type?: string; id?: number } | undefined;
      const isNow = job.type === 'metrics.collect_now';
      if (!context || !resource || !['instance', 'server', 'network_device'].includes(resource.type ?? '') || !Number.isSafeInteger(resource.id) || resource.id! <= 0 || !Number.isSafeInteger(job.payload.revision) || (isNow && typeof job.payload.request_id !== 'string')) return ['*'];
      const key = `${resource.type}:${resource.id}`;
      const [rows] = isNow
        ? await this.pool().execute<Array<{ resourceKey: string; revision: number }>>(
          `SELECT r.resource_key AS resourceKey, r.revision FROM metric_collect_requests r JOIN workflow_jobs j ON BINARY j.id=BINARY r.job_id WHERE r.id=? AND r.job_id=? AND j.id=? AND j.job_type='metrics.collect_now' AND j.state='running' AND j.fencing_token=? AND j.lease_owner=? AND j.lease_expires_at>NOW(3) AND r.state IN ('accepted','running') AND r.resource_key=? AND r.revision=? AND JSON_UNQUOTE(JSON_EXTRACT(j.payload,'$.request_id'))=? AND JSON_UNQUOTE(JSON_EXTRACT(j.payload,'$.resource.type'))=? AND JSON_UNQUOTE(JSON_EXTRACT(j.payload,'$.resource.id'))=? AND JSON_UNQUOTE(JSON_EXTRACT(j.payload,'$.revision'))=r.revision`,
          [job.payload.request_id, job.id, job.id, job.fencingToken, context.workerId, key, job.payload.revision, job.payload.request_id, resource.type, String(resource.id)])
        : await this.pool().execute<Array<{ resourceKey: string; revision: number }>>(
          `SELECT s.resource_key AS resourceKey, s.revision FROM metric_schedule s JOIN workflow_jobs j ON BINARY j.id=BINARY s.job_id WHERE j.id=? AND j.job_type='metrics.collect' AND j.state='running' AND j.fencing_token=? AND j.lease_owner=? AND j.lease_expires_at>NOW(3) AND s.resource_key=? AND s.revision=? AND JSON_UNQUOTE(JSON_EXTRACT(j.payload,'$.resource.type'))=? AND JSON_UNQUOTE(JSON_EXTRACT(j.payload,'$.resource.id'))=? AND JSON_UNQUOTE(JSON_EXTRACT(j.payload,'$.revision'))=s.revision`,
          [job.id, job.fencingToken, context.workerId, key, job.payload.revision, resource.type, String(resource.id)]);
      return rows.length === 1 && rows[0].resourceKey === key && Number(rows[0].revision) === job.payload.revision ? [`collection:${key}`, `read:${key}`] : ['*'];
    }
    let rows: Array<{ instanceId: number | null; type?: string }> = [];
    if (job.type === 'report.occurrence') {
      [rows] = await this.pool().execute<typeof rows>(`SELECT JSON_UNQUOTE(JSON_EXTRACT(config_snapshot, '$.instance_id')) AS instanceId, JSON_UNQUOTE(JSON_EXTRACT(config_snapshot, '$.type')) AS type FROM report_schedule_occurrences WHERE config_id = ? AND occurrence_at = ? AND workflow_job_id = ?`, [job.payload.configId, new Date(String(job.payload.occurrenceAt)), job.id]);
      if (rows[0]?.type === 'server_health') return ['*'];
    } else if (job.type === 'notification.deliver' || job.type === 'report.notify') {
      const alert = job.type === 'notification.deliver';
      [rows] = await this.pool().execute<typeof rows>(`SELECT instance_id AS instanceId FROM ${alert ? 'alerts' : 'reports'} WHERE id = ?`, [alert ? job.payload.alertId : job.payload.reportId]);
    }
    const id = Number(rows[0]?.instanceId);
    return Number.isSafeInteger(id) && id > 0 ? [`instance:${id}`] : ['*'];
  }

  async heartbeat(jobId: string, workerId: string, fencingToken: number, leaseSeconds: number): Promise<boolean> {
    const [r] = await this.pool().execute<{ affectedRows: number }>(`UPDATE workflow_jobs SET lease_expires_at = DATE_ADD(NOW(), INTERVAL ? SECOND) WHERE id = ? AND state = 'running' AND lease_owner = ? AND fencing_token = ? AND lease_expires_at > NOW()`, [leaseSeconds, jobId, workerId, fencingToken]);
    return Number(r.affectedRows) === 1;
  }

  async complete(jobId: string, workerId: string, fencingToken: number): Promise<boolean> {
    const [r] = await this.pool().execute<{ affectedRows: number }>(
      `UPDATE workflow_jobs j ${reportAttemptJoin} SET j.state = 'completed', j.completed_at = NOW(), j.lease_owner = NULL, j.lease_expires_at = NULL, a.state = 'succeeded', a.finished_at = NOW()
       WHERE j.id = ? AND j.state = 'running' AND j.lease_owner = ? AND j.fencing_token = ? AND j.lease_expires_at > NOW()`, [jobId, workerId, fencingToken]);
    return Number(r.affectedRows) > 0;
  }

  async fail(job: ClaimedJob, workerId: string, error: Error, retryAt: Date | null): Promise<boolean> {
    const values = [retryAt ? 'retry' : 'dead_letter', retryAt ?? new Date(), error.message.slice(0, 4096), job.id, workerId, job.fencingToken];
    if (job.type === 'report.occurrence') {
      const [r] = await this.pool().execute<{ affectedRows: number }>(
        `UPDATE workflow_jobs j ${reportAttemptJoin} SET j.state = ?, j.available_at = ?, j.last_error = ?, j.lease_owner = NULL, j.lease_expires_at = NULL, a.state = 'failed', a.finished_at = NOW(), a.error_message = 'WORKFLOW_HANDLER_FAILED'
         WHERE j.id = ? AND j.state = 'running' AND j.lease_owner = ? AND j.fencing_token = ? AND j.lease_expires_at > NOW()`, values);
      return Number(r.affectedRows) > 0;
    }
    const [r] = await this.pool().execute<{ affectedRows: number }>(
      `UPDATE workflow_jobs SET state = ?, available_at = ?, last_error = ?, lease_owner = NULL, lease_expires_at = NULL WHERE id = ? AND state = 'running' AND lease_owner = ? AND fencing_token = ? AND lease_expires_at > NOW()`, values);
    return Number(r.affectedRows) === 1;
  }
}

export class WorkerRuntime {
  private runInFlight = false;
  private stopped = false;
  private controller?: AbortController;
  private activeRun?: Promise<void>;
  private pendingRenewal?: Promise<void>;

  constructor(private readonly store: WorkflowStore, readonly workerId: string, private readonly leaseSeconds = 30) {}
  claim(): Promise<ClaimedJob | null> { return this.store.claim(this.workerId, this.leaseSeconds); }
  heartbeat(job: ClaimedJob): Promise<boolean> { return this.store.heartbeat(job.id, this.workerId, job.fencingToken, this.leaseSeconds); }

  async shutdown(timeoutMs = 5_000): Promise<boolean> {
    this.stopped = true;
    this.controller?.abort(new Error('WORKFLOW_SHUTDOWN'));
    if (!this.activeRun && !this.pendingRenewal) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([Promise.all([this.activeRun, this.pendingRenewal]).then(() => true), new Promise<boolean>(r => { timer = setTimeout(() => r(false), timeoutMs); })]); }
    finally { if (timer) clearTimeout(timer); }
  }

  async runOnce(handler: (job: ClaimedJob, context: JobExecutionContext) => Promise<void>, now?: number): Promise<'idle' | WorkflowState> {
    if (this.stopped) return 'cancelled';
    if (this.runInFlight || this.pendingRenewal) return 'running';
    this.runInFlight = true;
    const controller = new AbortController(); this.controller = controller;
    let release!: () => void;
    this.activeRun = new Promise<void>(r => { release = r; });
    try {
      const job = await this.claim();
      if (controller.signal.aborted) return 'cancelled';
      if (!job) return 'idle';
      const startedAt = performance.now(), durationMs = () => Math.max(0, performance.now() - startedAt);
      platformLogs.record({ component: 'queue', eventType: 'job.claimed', status: 'ok', correlationId: job.id, jobType: job.type });
      if (Number.isFinite(job.queueWaitMs) && job.queueWaitMs! >= 0) platformLogs.record({ component: 'queue', eventType: 'job.wait', status: 'ok', correlationId: job.id, jobType: job.type, durationMs: job.queueWaitMs });

      let heartbeatStopped = false, heartbeatInFlight: Promise<void> | null = null, leaseLost = false, heartbeatTimer: ReturnType<typeof setInterval> | undefined;
      const hbMs = Math.max(1, Math.floor(this.leaseSeconds * 1_000 / 3)), hbTimeoutMs = Math.max(1, Math.floor(hbMs / 2));
      const stopHeartbeat = () => { heartbeatStopped = true; if (heartbeatTimer) clearInterval(heartbeatTimer); };
      const markLeaseLost = () => {
        if (leaseLost) return;
        leaseLost = true; controller.abort(new Error('WORKFLOW_LEASE_LOST'));
        platformLogs.record({ component: 'queue', eventType: 'job.lease_lost', status: 'unknown', correlationId: job.id, jobType: job.type, errorCode: 'WORKFLOW_LEASE_LOST' });
        stopHeartbeat(); console.error(`[WorkerRuntime] WORKFLOW_LEASE_LOST:${job.id}`);
      };
      controller.signal.addEventListener('abort', stopHeartbeat, { once: true });
      const doHeartbeat = () => {
        if (heartbeatStopped || heartbeatInFlight) return;
        let t: ReturnType<typeof setTimeout> | undefined, onAbort!: () => void;
        const cancelled = new Promise<boolean>(r => { onAbort = () => r(true); controller.signal.addEventListener('abort', onAbort, { once: true }); });
        const timedOut = new Promise<boolean>(r => { t = setTimeout(() => r(false), hbTimeoutMs); t.unref?.(); });
        const renewal = this.heartbeat(job);
        this.pendingRenewal = renewal.then(() => {}, () => {}).finally(() => { this.pendingRenewal = undefined; });
        heartbeatInFlight = Promise.race([renewal, timedOut, cancelled])
          .then(ok => { if (!ok && !controller.signal.aborted) markLeaseLost(); })
          .catch(() => { if (!controller.signal.aborted) markLeaseLost(); })
          .finally(() => { if (t) clearTimeout(t); controller.signal.removeEventListener('abort', onAbort); heartbeatInFlight = null; });
      };

      try {
        heartbeatTimer = setInterval(doHeartbeat, hbMs); heartbeatTimer.unref?.();
        let handlerFailed = false, handlerError: unknown;
        try { await handler(job, { signal: controller.signal, workerId: this.workerId, fencingToken: job.fencingToken }); }
        catch (err) { handlerFailed = true; handlerError = err; }
        platformLogs.record({ component: 'queue', eventType: 'job.executed', status: controller.signal.aborted ? 'unknown' : handlerFailed ? 'failed' : 'ok', correlationId: job.id, jobType: job.type, durationMs: durationMs() });
        stopHeartbeat();
        if (heartbeatInFlight) await heartbeatInFlight;
        if (controller.signal.aborted) {
          if (!leaseLost) platformLogs.record({ component: 'queue', eventType: 'job.cancelled', status: 'unknown', correlationId: job.id, jobType: job.type });
          return leaseLost ? 'retry' : 'cancelled';
        }
        if (!handlerFailed) {
          const ok = await this.store.complete(job.id, this.workerId, job.fencingToken);
          platformLogs.record({ component: 'queue', eventType: ok ? 'job.completed' : 'job.lease_lost', status: ok ? 'ok' : 'unknown', correlationId: job.id, jobType: job.type, durationMs: durationMs(), errorCode: ok ? undefined : 'WORKFLOW_LEASE_LOST' });
          return ok ? 'completed' : 'retry';
        }
        const retryAt = job.attempts >= job.maxAttempts ? null : new Date((now ?? Date.now()) + Math.min(60_000, 1_000 * 2 ** Math.max(0, job.attempts - 1)));
        const recorded = await this.store.fail(job, this.workerId, handlerError instanceof Error ? handlerError : new Error(String(handlerError)), retryAt);
        if (recorded && job.type !== 'system.event.ingest') {
          publishSystemFailure({
            component: 'queue', sourceEventId: `${job.id}:${job.fencingToken}`, correlationId: job.id, occurredAt: new Date().toISOString(),
            stableErrorCode: 'WORKFLOW_HANDLER_FAILED', callsite: `workflow:${job.type}`,
            origin: job.type.startsWith('investigation.') || job.type === 'system.event.ingest' ? 'investigation_engine' : 'workflow',
            facts: { jobId: job.id, jobType: job.type, attempt: job.attempts, fencingToken: job.fencingToken, outcome: retryAt ? 'retry' : 'dead_letter' },
            releaseId: process.env.SLIDE_RELEASE_ID, commitSha: /^[a-f0-9]{40}$/.test(process.env.SLIDE_COMMIT_SHA ?? '') ? process.env.SLIDE_COMMIT_SHA : undefined,
          });
        }
        platformLogs.record({ component: 'queue', eventType: recorded ? (retryAt ? 'job.retry' : 'job.dead_letter') : 'job.lease_lost', status: recorded ? 'failed' : 'unknown', correlationId: job.id, jobType: job.type, durationMs: durationMs(), errorCode: recorded ? 'WORKFLOW_HANDLER_FAILED' : 'WORKFLOW_LEASE_LOST' });
        return !recorded || retryAt ? 'retry' : 'dead_letter';
      } finally { stopHeartbeat(); controller.signal.removeEventListener('abort', stopHeartbeat); }
    } catch (error) {
      platformLogs.record({ component: 'queue', eventType: 'worker.error', status: 'failed', errorCode: 'WORKFLOW_STORE_OR_HANDLER_ERROR' });
      throw error;
    } finally { this.runInFlight = false; this.controller = undefined; this.activeRun = undefined; release(); }
  }
}
