import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolConnection } from 'mysql2/promise';
import { SLIDE_MONITORING_CUTOVER } from '../monitoring/hertzbeat/cutover.js';
import { actorContextService, type ActorContext } from '../auth/actor-context.js';
import { canReadResource, canManageResource } from '../resources/resource-service.js';
import { PolicyError, rule } from '../resources/policy-primitives.js';
import { dbConnection, encryptData, decryptData } from '../db-connection.js';
import type { NotificationChannel } from '../notification-database-service.js';
import type { ClaimedJob, JobExecutionContext } from './worker-runtime.js';

export interface DeliveryRequest { channel: NotificationChannel; message: unknown }
export interface DeliveryClaim { key: string; attemptId: string; request: DeliveryRequest; retryDeadline?: number }
export type DeliveryFinishState = 'sent' | 'unknown' | 'retryable' | 'skipped';
export interface DeliveryGate {
  skipDisabled(job: ClaimedJob, context: JobExecutionContext): Promise<void>;
  preflightFailed(job: ClaimedJob, context: JobExecutionContext): Promise<void>;
  snapshot(key: string): Promise<DeliveryRequest | null>;
  acquire(job: ClaimedJob, context: JobExecutionContext, request: DeliveryRequest | null): Promise<DeliveryClaim | null>;
  finish(job: ClaimedJob, context: JobExecutionContext, claim: DeliveryClaim, state: DeliveryFinishState, error?: string): Promise<void>;
}

const attemptTable = (kind: string) => (kind === 'notification' ? 'notification_delivery_attempts' : 'report_notification_deliveries');
const sourceColumn = (kind: string) => (kind === 'notification' ? 'alert_id' : 'report_id');
const hasNotifPerm = (actor: ActorContext, write = false) =>
  actor.permissions.includes('*') || actor.permissions.includes(write ? 'notification:manage' : 'notification:view') || actor.permissions.includes('admin:*');

export function deliveryIdentity(job: Pick<ClaimedJob, 'type' | 'payload'>) {
  const kind = job.type === 'notification.deliver' ? 'notification' : job.type === 'report.notify' ? 'report' : null;
  const sourceId = Number(kind === 'notification' ? job.payload.alertId : job.payload.reportId);
  const channelId = Number(job.payload.channelId);
  if (!kind || !Number.isSafeInteger(sourceId) || sourceId <= 0 || !Number.isSafeInteger(channelId) || channelId <= 0) throw new Error('DELIVERY_PAYLOAD_INVALID');
  const transition = kind === 'notification' ? job.payload.transition as import('./notification-dispatch.js').NotificationTransition | undefined : undefined;
  if (transition && (!['recovery', 'escalation'].includes(transition.phase) || !/^[a-z0-9-]{1,48}$/.test(transition.id) || !Number.isFinite(Date.parse(transition.at)))) throw new Error('DELIVERY_PAYLOAD_INVALID');
  if (transition?.cause !== undefined && (transition.cause !== 'manual' || transition.phase !== 'recovery')) throw new Error('DELIVERY_PAYLOAD_INVALID');
  return { key: `${kind}:${sourceId}:${channelId}${transition ? `:${transition.id}` : ''}`, kind, sourceId, channelId, transition };
}

export class MysqlDeliveryStore implements DeliveryGate {
  constructor(private readonly poolProvider: () => Pool | null = () => dbConnection.getPool()) {}
  private pool(): Pool { const p = this.poolProvider(); if (!p) throw new Error('DELIVERY_STORE_UNAVAILABLE'); return p; }
  private isUnrestrictedAdmin = (actor: ActorContext) => actor.permissions.includes('*') && !actor.resourceBoundary;
  private parsePositiveId = (v: unknown) => { const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : null; };
  private parseJobPayload(raw: unknown): Record<string, unknown> | null {
    try { const p = typeof raw === 'string' ? JSON.parse(raw) : raw; return p && typeof p === 'object' && !Array.isArray(p) ? p as Record<string, unknown> : null; }
    catch { return null; }
  }
  private anomalyReason(error: unknown): 'DELIVERY_PAYLOAD_INVALID' | 'DELIVERY_SOURCE_MISSING' | null {
    if (error instanceof Error && error.message === 'DELIVERY_PAYLOAD_INVALID') return 'DELIVERY_PAYLOAD_INVALID';
    return error instanceof PolicyError && error.code === 'DELIVERY_NOT_FOUND' ? 'DELIVERY_SOURCE_MISSING' : null;
  }

  private async transaction<T>(work: (c: PoolConnection) => Promise<T>): Promise<T> {
    const c = await this.pool().getConnection();
    try { await c.beginTransaction(); const r = await work(c); await c.commit(); return r; }
    catch (error) { await c.rollback(); throw error; }
    finally { c.release(); }
  }

  private async owned(c: PoolConnection, job: ClaimedJob, context: JobExecutionContext) {
    context.signal.throwIfAborted();
    const [rows] = await c.execute<any[]>(`SELECT id FROM workflow_jobs WHERE id = ? AND state = 'running' AND lease_owner = ? AND fencing_token = ? AND lease_expires_at > NOW() FOR UPDATE`, [job.id, context.workerId, context.fencingToken]);
    if (!rows.length || job.fencingToken !== context.fencingToken) throw new Error('DELIVERY_LEASE_LOST');
  }

  private async attemptResult(c: PoolConnection, row: any, state: string, error: string | null) {
    await c.execute(`UPDATE ${attemptTable(row.kind)} SET status = ?, error_code = ?, finished_at = NOW() WHERE workflow_job_id = ? AND attempt_number = ? AND status = 'started'`, [state, error, row.workflow_job_id, row.fencing_token]);
  }

  async snapshot(key: string): Promise<DeliveryRequest | null> {
    const [rows] = await this.pool().execute<any[]>('SELECT request_encrypted FROM notification_delivery_states WHERE business_key = ?', [key]);
    return rows[0]?.request_encrypted ? JSON.parse(decryptData(rows[0].request_encrypted)) : null;
  }

  async preflightFailed(job: ClaimedJob, context: JobExecutionContext): Promise<void> {
    const id = deliveryIdentity(job);
    await this.transaction(async c => {
      await this.owned(c, job, context);
      await c.execute(`INSERT INTO notification_delivery_states (business_key,kind,source_id,channel_id,state,workflow_job_id,fencing_token,error_code) VALUES (?,?,?,?,'retryable',?,?,'DELIVERY_PREPARATION_FAILED') ON DUPLICATE KEY UPDATE business_key = business_key`,
        [id.key, id.kind, id.sourceId, id.channelId, job.id, job.fencingToken]);
      await c.execute(`INSERT INTO ${attemptTable(id.kind)} (workflow_job_id,${sourceColumn(id.kind)},channel_id,attempt_number,status,error_code,finished_at) VALUES (?,?,?,?,'failed','DELIVERY_PREPARATION_FAILED',NOW())`,
        [job.id, id.sourceId, id.channelId, job.fencingToken]);
    });
  }

  async skipDisabled(job: ClaimedJob, context: JobExecutionContext): Promise<void> {
    const { key } = deliveryIdentity(job);
    await this.transaction(async c => {
      await this.owned(c, job, context);
      const [rows] = await c.execute<any[]>('SELECT * FROM notification_delivery_states WHERE business_key = ? FOR UPDATE', [key]);
      const row = rows[0];
      if (!row) throw new Error('DELIVERY_SNAPSHOT_MISSING');
      if (['sent', 'skipped', 'failed', 'unknown'].includes(row.state)) return;
      if (row.state === 'sending') {
        const [owners] = await c.execute<any[]>(`SELECT id FROM workflow_jobs WHERE id = ? AND state = 'running' AND fencing_token = ? AND lease_expires_at > NOW()`, [row.workflow_job_id, row.fencing_token]);
        if (owners.length) return;
        await this.attemptResult(c, row, 'unknown', 'DELIVERY_INTERRUPTED');
        await c.execute("UPDATE notification_delivery_states SET state = 'unknown', version = version + 1, error_code = 'DELIVERY_INTERRUPTED' WHERE business_key = ?", [key]);
        return;
      }
      await c.execute("UPDATE notification_delivery_states SET state = 'skipped', version = version + 1, error_code = 'DELIVERY_CHANNEL_DISABLED' WHERE business_key = ?", [key]);
    });
  }

  async acquire(job: ClaimedJob, context: JobExecutionContext, request: DeliveryRequest | null): Promise<DeliveryClaim | null> {
    const id = deliveryIdentity(job), serialized = request ? JSON.stringify(request) : null, started = Date.now();
    let uncertain = false;
    const result = await this.transaction(async c => {
      await this.owned(c, job, context);
      await c.execute(
        `INSERT INTO notification_delivery_states (business_key,kind,source_id,channel_id,state,workflow_job_id,fencing_token,request_encrypted,request_digest)
         VALUES (?,?,?,?,'ready',?,?,?,?)
         ON DUPLICATE KEY UPDATE request_encrypted = IF(state = 'retryable' AND request_encrypted IS NULL, VALUES(request_encrypted), request_encrypted),
         request_digest = IF(state = 'retryable' AND request_digest IS NULL, VALUES(request_digest), request_digest)`,
        [id.key, id.kind, id.sourceId, id.channelId, job.id, job.fencingToken, serialized ? encryptData(serialized) : null, serialized ? createHash('sha256').update(serialized).digest('hex') : null]);
      const [rows] = await c.execute<any[]>('SELECT *, idempotent_until > NOW(3) AS can_retry, TIMESTAMPDIFF(MICROSECOND,NOW(3),idempotent_until) DIV 1000 AS retry_remaining_ms FROM notification_delivery_states WHERE business_key = ? FOR UPDATE', [id.key]);
      const row = rows[0];
      if (!id.transition && ['ready', 'retryable'].includes(row.state) && !row.attempt_id && row.error_code !== 'RECOVERY_RETRY') {
        const [legacy] = await c.execute<any[]>(`SELECT status FROM ${attemptTable(id.kind)} WHERE ${sourceColumn(id.kind)} = ? AND channel_id = ? AND COALESCE(error_code, '') <> 'DELIVERY_PREPARATION_FAILED' ORDER BY id DESC LIMIT 1`, [id.sourceId, id.channelId]);
        let legacyState = legacy[0] ? (legacy[0].status === 'sent' ? 'sent' : 'unknown') : null;
        if (id.kind === 'notification') {
          const [sent] = await c.execute<any[]>("SELECT id FROM notification_records WHERE alert_id = ? AND channel_id = ? AND status = 'sent' LIMIT 1", [id.sourceId, id.channelId]);
          if (sent.length) legacyState = 'sent';
        }
        if (legacyState) {
          await c.execute('UPDATE notification_delivery_states SET state = ?, version = version + 1, error_code = ? WHERE business_key = ?', [legacyState, 'LEGACY_DELIVERY', id.key]);
          row.state = legacyState;
        }
      }
      if (['sent', 'skipped', 'failed'].includes(row.state)) return null;
      if (row.state === 'sending') {
        const [owner] = await c.execute<any[]>(`SELECT id FROM workflow_jobs WHERE id = ? AND state = 'running' AND fencing_token = ? AND lease_expires_at > NOW()`, [row.workflow_job_id, row.fencing_token]);
        if (owner.length) throw new Error('DELIVERY_IN_FLIGHT');
        await this.attemptResult(c, row, 'unknown', 'DELIVERY_INTERRUPTED');
        await c.execute("UPDATE notification_delivery_states SET state = 'unknown', version = version + 1, error_code = 'DELIVERY_INTERRUPTED' WHERE business_key = ?", [id.key]);
        row.state = 'unknown';
      }
      if (row.state === 'unknown' && !row.can_retry) { uncertain = true; return null; }
      if (!row.request_encrypted) {
        await c.execute("UPDATE notification_delivery_states SET state = 'skipped', version = version + 1, error_code = 'DELIVERY_SOURCE_UNAVAILABLE' WHERE business_key = ?", [id.key]);
        return null;
      }
      const frozen: DeliveryRequest = JSON.parse(decryptData(row.request_encrypted));
      const retention = frozen.channel.type === 'webhook' && frozen.channel.config.idempotency_contract === 'receiver-deduplicates' ? frozen.channel.config.idempotency_retention_seconds : undefined;
      const attemptId = randomUUID();
      context.signal.throwIfAborted();
      await c.execute(`UPDATE notification_delivery_states SET state = 'sending', version = version + 1, workflow_job_id = ?, fencing_token = ?, attempt_id = ?, error_code = NULL, idempotent_until = COALESCE(idempotent_until, IF(? > 0, DATE_ADD(NOW(3), INTERVAL ? SECOND), NULL)) WHERE business_key = ?`,
        [job.id, job.fencingToken, attemptId, retention ?? 0, retention ?? 0, id.key]);
      await c.execute(`INSERT INTO ${attemptTable(id.kind)} (workflow_job_id,${sourceColumn(id.kind)},channel_id,attempt_number,status) VALUES (?,?,?,?,'started')`, [job.id, id.sourceId, id.channelId, job.fencingToken]);
      return { key: id.key, attemptId, request: frozen, retryDeadline: row.state === 'unknown' ? started + Number(row.retry_remaining_ms) : undefined };
    });
    if (uncertain) throw new Error('DELIVERY_RECONCILIATION_REQUIRED');
    return result;
  }

  async finish(job: ClaimedJob, context: JobExecutionContext, claim: DeliveryClaim, state: DeliveryFinishState, error?: string): Promise<void> {
    await this.transaction(async c => {
      await this.owned(c, job, context);
      const [rows] = await c.execute<any[]>('SELECT * FROM notification_delivery_states WHERE business_key = ? FOR UPDATE', [claim.key]);
      const row = rows[0];
      if (!row || row.state !== 'sending' || row.attempt_id !== claim.attemptId || row.workflow_job_id !== job.id || Number(row.fencing_token) !== job.fencingToken) throw new Error('DELIVERY_ATTEMPT_STALE');
      if (state === 'sent' && row.kind === 'notification') await c.execute("INSERT INTO notification_records (alert_id,channel_id,status,sent_at) VALUES (?,?,'sent',NOW())", [row.source_id, row.channel_id]);
      await c.execute('UPDATE notification_delivery_states SET state = ?, error_code = ?, version = version + 1 WHERE business_key = ?', [state, error ?? null, claim.key]);
      await this.attemptResult(c, row, state === 'retryable' ? 'failed' : state, error ?? null);
      if (state === 'skipped' && error === 'MANUAL_SILENCE_SUPPRESSED' && row.kind === 'notification' && !deliveryIdentity(job).transition) {
        const recoveryKey = claim.key + ':recovery';
        const [recoveries] = await c.execute<any[]>(
          `SELECT id,fencing_token FROM workflow_jobs WHERE job_type='notification.deliver' AND idempotency_key=? AND state='queued' AND attempts=0 AND NOT EXISTS (SELECT 1 FROM notification_delivery_states WHERE business_key=?) FOR UPDATE`,
          [recoveryKey, recoveryKey]);
        if (recoveries.length) {
          await c.execute(`INSERT INTO notification_delivery_states (business_key,kind,source_id,channel_id,state,workflow_job_id,fencing_token,error_code) VALUES (?,'notification',?,?,'skipped',?,?,'MANUAL_SILENCE_SUPPRESSED')`,
            [recoveryKey, row.source_id, row.channel_id, recoveries[0].id, recoveries[0].fencing_token]);
          await c.execute("UPDATE workflow_jobs SET state='completed',completed_at=NOW() WHERE id=?", [recoveries[0].id]);
        }
      }
    });
  }

  private async authorize(c: Pool | PoolConnection, job: { type: string; payload: any }, actor: ActorContext, write = false, lock = false) {
    const live = await actorContextService.revalidateActorOn(c as any, actor, actor.requestId, lock);
    rule(hasNotifPerm(live, write), 'DELIVERY_FORBIDDEN', 403);
    const id = deliveryIdentity(job);
    const [rows] = await c.execute<any[]>(`SELECT * FROM ${id.kind === 'notification' ? 'alerts' : 'reports'} WHERE id=?`, [id.sourceId]);
    rule(rows.length, 'DELIVERY_NOT_FOUND', 404);
    const a = rows[0];
    const ref = a.instance_id ? { type: 'instance' as const, id: Number(a.instance_id) } : a.server_id ? { type: 'server' as const, id: Number(a.server_id) } : a.network_device_id ? { type: 'network_device' as const, id: Number(a.network_device_id) } : null;
    rule(ref ? (write ? canManageResource(live, ref) : canReadResource(live, ref)) : this.isUnrestrictedAdmin(live), 'DELIVERY_FORBIDDEN', 403);
    return ref;
  }

  async replay(jobId: string, actor: ActorContext, reason: string) {
    rule(typeof reason === 'string' && reason.trim().length > 0 && reason.length <= 512, 'DELIVERY_RECOVERY_INVALID');
    return this.transaction(async c => {
      const [jobs] = await c.execute<any[]>('SELECT job_type AS type,payload,state FROM workflow_jobs WHERE id=? FOR UPDATE', [jobId]);
      rule(jobs.length, 'DELIVERY_NOT_FOUND', 404);
      const job = jobs[0]; job.payload = typeof job.payload === 'string' ? JSON.parse(job.payload) : job.payload;
      await this.authorize(c, job, actor, true);
      rule(job.state === 'dead_letter', 'DELIVERY_RECOVERY_CONFLICT', 409);
      const id = deliveryIdentity(job);
      rule(id.kind !== 'notification', SLIDE_MONITORING_CUTOVER, 409);
      const [states] = await c.execute<any[]>('SELECT state FROM notification_delivery_states WHERE business_key=? FOR UPDATE', [id.key]);
      rule(!states.length || !['unknown', 'sending', 'sent', 'skipped', 'failed'].includes(states[0].state), 'DELIVERY_RECOVERY_CONFLICT', 409);
      await c.execute('INSERT INTO notification_delivery_replays(workflow_job_id,actor_id,reason) VALUES(?,?,?)', [jobId, actor.userId, reason.trim()]);
      await c.execute("UPDATE workflow_jobs SET state='queued',attempts=0,available_at=NOW(),lease_owner=NULL,lease_expires_at=NULL,last_error=NULL WHERE id=?", [jobId]);
      await this.authorize(c, job, actor, true, true);
      return { success: true, job_id: jobId, state: 'queued' };
    });
  }

  async filterDeadLetters<T extends { id: string; type: string; payload: unknown; attempts: number; lastError: string | null; createdAt: Date | string }>(
    jobs: T[], actor: ActorContext,
  ): Promise<Array<T & { payload: Record<string, unknown>; restricted?: boolean; restriction_reason?: string; replayable?: boolean }>> {
    const initial = await actorContextService.revalidateActor(actor);
    rule(hasNotifPerm(initial), 'DELIVERY_FORBIDDEN', 403);
    const refs = new Map<string, { type: 'instance' | 'server' | 'network_device'; id: number } | null>();
    const visible: Array<T & { payload: Record<string, unknown>; restricted?: boolean; restriction_reason?: string; replayable?: boolean }> = [];
    for (const j of jobs) {
      const payload = this.parseJobPayload(j.payload);
      if (payload === null) {
        if (this.isUnrestrictedAdmin(initial)) { refs.set(j.id, null); visible.push({ ...j, payload: {}, restricted: true, restriction_reason: 'DELIVERY_PAYLOAD_INVALID', replayable: false }); }
        continue;
      }
      try {
        const ref = await this.authorize(this.pool(), { type: j.type, payload }, actor);
        if (await this.inspect(j.id, actor)) {
          refs.set(j.id, ref);
          visible.push({ ...j, payload, ...(j.type === 'notification.deliver' ? { replayable: false, restriction_reason: SLIDE_MONITORING_CUTOVER } : {}) });
        }
      } catch (e) {
        if (e instanceof PolicyError && e.status === 403) continue;
        const reason = this.anomalyReason(e);
        if (reason) {
          if (this.isUnrestrictedAdmin(await actorContextService.revalidateActor(actor))) {
            refs.set(j.id, null); visible.push({ ...j, payload, restricted: true, restriction_reason: reason, replayable: false });
          }
          continue;
        }
        throw e;
      }
    }
    const final = await actorContextService.revalidateActor(actor);
    rule(hasNotifPerm(final), 'DELIVERY_FORBIDDEN', 403);
    return visible.filter(job => { const ref = refs.get(job.id); return ref ? canReadResource(final, ref) : this.isUnrestrictedAdmin(final); });
  }

  async list(actor: ActorContext, options?: { limit?: number; offset?: number }) {
    const initial = await actorContextService.revalidateActor(actor);
    rule(hasNotifPerm(initial), 'DELIVERY_FORBIDDEN', 403);
    const limit = Number.isSafeInteger(options?.limit) && (options?.limit ?? 0) > 0 ? Math.min(options!.limit!, 200) : 200;
    const offset = Number.isSafeInteger(options?.offset) && (options?.offset ?? 0) >= 0 ? options!.offset! : 0;
    const targetCount = offset + limit, batchSize = 200, result: any[] = [], refs = new Map<string, any>();
    let cursorCreatedAt: string | Date | null = null, cursorId: string | null = null;
    for (let batch = 0; batch < 50 && result.length < targetCount; batch++) {
      const [jobs] = cursorId === null
        ? await this.pool().execute<any[]>("SELECT id,job_type AS type,payload,state,attempts,last_error,created_at FROM workflow_jobs WHERE job_type='notification.deliver' ORDER BY created_at DESC, id DESC LIMIT ?", [batchSize])
        : await this.pool().execute<any[]>("SELECT id,job_type AS type,payload,state,attempts,last_error,created_at FROM workflow_jobs WHERE job_type='notification.deliver' AND (created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT ?", [cursorCreatedAt, cursorCreatedAt, cursorId, batchSize]);
      if (!jobs.length) break;
      for (const j of jobs) {
        const payload = this.parseJobPayload(j.payload);
        if (payload === null) {
          if (this.isUnrestrictedAdmin(initial)) {
            refs.set(j.id, null);
            result.push({ id: j.id, alert_id: null, channel_id: null, phase: 'problem', job_state: j.state, error_code: j.last_error ?? 'DELIVERY_PAYLOAD_INVALID', delivery: null, attempts: [], decisions: [], restricted: true, restriction_reason: 'DELIVERY_PAYLOAD_INVALID' });
            if (result.length >= targetCount) break;
          }
          continue;
        }
        j.payload = payload;
        try {
          refs.set(j.id, await this.authorize(this.pool(), j, actor));
          const state = await this.inspect(j.id, actor);
          if (!state) continue;
          result.push({ id: j.id, alert_id: payload.alertId, channel_id: payload.channelId, phase: (payload.transition as any)?.phase ?? 'problem', job_state: j.state, attempts: j.attempts, error_code: j.last_error, ...state });
          if (result.length >= targetCount) break;
        } catch (e) {
          if ((e as any)?.code === 'DELIVERY_FORBIDDEN') continue;
          const reason = this.anomalyReason(e);
          if (reason) {
            if (this.isUnrestrictedAdmin(await actorContextService.revalidateActor(actor))) {
              const rawPhase = payload.transition && typeof payload.transition === 'object' ? (payload.transition as Record<string, unknown>).phase : undefined;
              refs.set(j.id, null);
              result.push({ id: j.id, alert_id: this.parsePositiveId(payload.alertId), channel_id: this.parsePositiveId(payload.channelId), phase: rawPhase === 'recovery' || rawPhase === 'escalation' ? rawPhase : 'problem', job_state: j.state, error_code: j.last_error ?? reason, delivery: null, attempts: [], decisions: [], restricted: true, restriction_reason: reason });
              if (result.length >= targetCount) break;
            }
            continue;
          }
          throw e;
        }
      }
      if (jobs.length < batchSize) break;
      cursorCreatedAt = jobs[jobs.length - 1].created_at; cursorId = jobs[jobs.length - 1].id;
    }
    const final = await actorContextService.revalidateActor(actor);
    rule(hasNotifPerm(final), 'DELIVERY_FORBIDDEN', 403);
    const paged = result.filter(r => { const ref = refs.get(r.id); return ref ? canReadResource(final, ref) : this.isUnrestrictedAdmin(final); }).slice(offset, offset + limit);
    if (paged.length) {
      const fetchLabels = async (ids: number[], table: string, col: string) => {
        const map = new Map<number, string>();
        if (!ids.length) return map;
        try {
          const [rows] = await this.pool().execute<any[]>(`SELECT id, ${col} FROM ${table} WHERE id IN (${ids.map(() => '?').join(', ')})`, ids);
          for (const row of rows) if (typeof row[col] === 'string' && row[col].trim()) map.set(Number(row.id), row[col].trim());
        } catch { /* optional display label */ }
        return map;
      };
      const [alertTitles, channelNames] = await Promise.all([
        fetchLabels([...new Set(paged.map(r => Number(r.alert_id)).filter(n => Number.isSafeInteger(n) && n > 0))], 'alerts', 'title'),
        fetchLabels([...new Set(paged.map(r => Number(r.channel_id)).filter(n => Number.isSafeInteger(n) && n > 0))], 'notification_channels', 'name'),
      ]);
      for (const row of paged) {
        const t = alertTitles.get(Number(row.alert_id)), c = channelNames.get(Number(row.channel_id));
        if (t) row.alert_title = t;
        if (c) row.channel_name = c;
      }
    }
    return paged;
  }

  async inspect(jobId: string, actor?: ActorContext) {
    const [jobs] = await this.pool().execute<any[]>('SELECT job_type AS type, payload FROM workflow_jobs WHERE id = ?', [jobId]);
    if (!jobs.length) return null;
    const job = jobs[0]; job.payload = typeof job.payload === 'string' ? JSON.parse(job.payload) : job.payload;
    if (actor) await this.authorize(this.pool(), job, actor);
    const id = deliveryIdentity(job);
    const [rows] = await this.pool().execute<any[]>(`SELECT d.business_key, d.kind, d.source_id, d.channel_id, IF(d.state = 'sending' AND NOT EXISTS (SELECT 1 FROM workflow_jobs j WHERE j.id = d.workflow_job_id AND j.state = 'running' AND j.fencing_token = d.fencing_token AND j.lease_expires_at > NOW()), 'unknown', d.state) AS state, d.version, d.workflow_job_id, d.attempt_id, d.request_digest, d.idempotent_until, d.error_code, d.updated_at FROM notification_delivery_states d WHERE d.business_key = ?`, [id.key]);
    const [attempts] = await this.pool().execute<any[]>(`SELECT workflow_job_id, attempt_number, status, error_code, created_at, finished_at FROM ${attemptTable(id.kind)} WHERE workflow_job_id = ? ORDER BY id DESC LIMIT 100`, [jobId]);
    const [decisions] = await this.pool().execute<any[]>('SELECT actor_id, reason, state_version, decision, reconciliation, created_at FROM notification_delivery_replays WHERE business_key = ? ORDER BY id DESC LIMIT 100', [id.key]);
    if (actor) await this.authorize(this.pool(), job, actor);
    return { delivery: rows[0] ?? null, attempts, decisions };
  }

  async recover(jobId: string, actorId: number, input: { version: number; decision: 'sent' | 'abandon' | 'retry'; reason: string; reconciliation: string; acceptDuplicateRisk?: boolean }, actor?: ActorContext) {
    if (!Number.isSafeInteger(actorId) || actorId < 1 || !Number.isSafeInteger(input.version) || input.version < 1 || !['sent', 'abandon', 'retry'].includes(input.decision)
      || typeof input.reason !== 'string' || !input.reason.trim() || input.reason.length > 512
      || typeof input.reconciliation !== 'string' || !input.reconciliation.trim() || input.reconciliation.length > 1024
      || (input.decision === 'retry' && input.acceptDuplicateRisk !== true)) throw new Error('DELIVERY_RECOVERY_INVALID');
    return this.transaction(async c => {
      const [jobs] = await c.execute<any[]>('SELECT *, lease_expires_at > NOW() AS active FROM workflow_jobs WHERE id = ? FOR UPDATE', [jobId]);
      if (!jobs.length) throw new Error('DELIVERY_NOT_FOUND');
      const job = jobs[0], authJob = { type: job.job_type, payload: typeof job.payload === 'string' ? JSON.parse(job.payload) : job.payload };
      if (actor) await this.authorize(c, authJob, actor, true);
      const id = deliveryIdentity(authJob);
      rule(input.decision !== 'retry' || id.kind !== 'notification', SLIDE_MONITORING_CUTOVER, 409);
      const [rows] = await c.execute<any[]>('SELECT * FROM notification_delivery_states WHERE business_key = ? FOR UPDATE', [id.key]);
      const row = rows[0];
      if (!row || Number(row.version) !== input.version || !['unknown', 'sending'].includes(row.state) || row.workflow_job_id !== jobId || (job.state === 'running' && job.active)) throw new Error('DELIVERY_RECOVERY_CONFLICT');
      await this.attemptResult(c, row, 'unknown', 'DELIVERY_RECONCILED');
      await c.execute(`INSERT INTO notification_delivery_replays (workflow_job_id,actor_id,reason,business_key,state_version,decision,reconciliation) VALUES (?,?,?,?,?,?,?)`,
        [jobId, actorId, input.reason.trim(), id.key, input.version, input.decision, input.reconciliation.trim()]);
      const state = input.decision === 'sent' ? 'sent' : input.decision === 'abandon' ? 'failed' : 'retryable';
      await c.execute('UPDATE notification_delivery_states SET state = ?, version = version + 1, error_code = ? WHERE business_key = ?', [state, `RECOVERY_${input.decision.toUpperCase()}`, id.key]);
      if (input.decision === 'retry') {
        await c.execute(`UPDATE workflow_jobs SET state = 'queued', attempts = 0, available_at = NOW(), lease_owner = NULL, lease_expires_at = NULL, last_error = NULL WHERE id = ?`, [jobId]);
      } else {
        await c.execute(`UPDATE workflow_jobs SET state = ?, lease_owner = NULL, lease_expires_at = NULL, completed_at = IF(? = 'sent', NOW(), completed_at), last_error = ? WHERE id = ?`,
          [input.decision === 'sent' ? 'completed' : 'cancelled', input.decision, `RECOVERY_${input.decision.toUpperCase()}`, jobId]);
      }
      if (actor) await this.authorize(c, authJob, actor, true, true);
      return { state, version: input.version + 1 };
    });
  }
}

export const deliveryStore = new MysqlDeliveryStore();
