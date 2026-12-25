import type { Pool, PoolConnection } from 'mysql2/promise';
import { dbConnection } from '../db-connection.js';
import { cleanupDeadline, instanceAccessLifecycle, type InstanceAccessLifecycle } from './instance-access-lifecycle.js';

export type RemovalLifecycle = 'available' | 'deleting' | 'deleted';
export class RemovalIntentUncommittedError extends Error {
  constructor(cause?: unknown) { super('INSTANCE_REMOVAL_INTENT_UNCOMMITTED', cause === undefined ? undefined : { cause }); this.name = 'RemovalIntentUncommittedError'; }
}
export class RemovalIntentUnknownError extends Error {
  constructor(cause?: unknown) { super('INSTANCE_REMOVAL_INTENT_UNKNOWN', cause === undefined ? undefined : { cause }); this.name = 'RemovalIntentUnknownError'; }
}
export interface RemovalStore {
  begin(id: number): Promise<'deleting' | 'deleted' | null>;
  observe(id: number): Promise<RemovalLifecycle | null>;
  detach(id: number): Promise<void>;
  record(id: number, reasons: string[]): Promise<void>;
  complete(id: number): Promise<void>;
}
export interface RemovalRuntime {
  stopTasks(id: number): Promise<void>; stopCollection(id: number): Promise<void>; closeConnections(id: number): Promise<void>;
}
export type RemovalResult = { success: boolean; state: 'deleting' | 'deleted'; statusCode?: 400 | 404 | 409 | 503; error?: string; reasons?: string[] };

const DELETED: RemovalResult = { success: true, state: 'deleted' };
const INTENT_FAILED: RemovalResult = { success: false, state: 'deleting', statusCode: 503, error: 'INSTANCE_REMOVAL_INTENT_FAILED' };
const NOT_FOUND: RemovalResult = { success: false, state: 'deleting', statusCode: 404, error: 'INSTANCE_NOT_FOUND' };

export class InstanceRemovalService {
  private pending = new Map<number, Promise<RemovalResult>>();
  constructor(private store: RemovalStore, private access: InstanceAccessLifecycle, private runtime?: RemovalRuntime, private deadlineMs = 5000) {}
  configure(runtime: RemovalRuntime): void { this.runtime = runtime; }

  remove(id: number): Promise<RemovalResult> {
    if (!Number.isSafeInteger(id) || id <= 0) return Promise.resolve({ success: false, state: 'deleting', statusCode: 400, error: 'INVALID_INSTANCE_ID' });
    const existing = this.pending.get(id);
    if (existing) return existing;
    const pending = this.perform(id).finally(() => this.pending.delete(id));
    this.pending.set(id, pending);
    return pending;
  }

  private async perform(id: number): Promise<RemovalResult> {
    if (!this.runtime) {
      try { if (await this.store.observe(id) === 'deleted') return DELETED; } catch { /* unconfirmed */ }
      return { success: false, state: 'deleting', statusCode: 503, error: 'INSTANCE_CLEANUP_UNAVAILABLE' };
    }
    const fence = this.access.hold(id), covered = this.access.unresolvedSnapshot(id);
    let state: 'deleting' | 'deleted' | null;
    try { state = await this.store.begin(id); } catch (error) { return this.recoverFailedIntent(id, fence, error); }
    if (!state) return this.missingInstance(id, fence, covered);
    this.access.revoke(id);
    return state === 'deleted' ? DELETED : this.finishRemoval(id);
  }

  private async reconcileObserved(id: number, tokens: readonly number[], fallback: RemovalResult): Promise<RemovalResult | null> {
    let observed: RemovalLifecycle | null;
    try { observed = await this.store.observe(id); } catch { return fallback; }
    this.access.resolveVerified(id, tokens);
    if (observed === 'deleted') { this.access.revoke(id); return DELETED; }
    if (observed === 'deleting') { this.access.revoke(id); return this.finishRemoval(id); }
    return this.access.hasUnresolved(id) ? fallback : null;
  }

  private async missingInstance(id: number, fence: number, covered: readonly number[]): Promise<RemovalResult> {
    if (covered.length || this.access.hasUnresolved(id)) {
      const settled = await this.reconcileObserved(id, covered, NOT_FOUND);
      if (settled) return settled;
    }
    if (this.access.hasUnresolved(id)) return NOT_FOUND;
    this.access.forgetMissing(id, fence);
    return NOT_FOUND;
  }

  private async recoverFailedIntent(id: number, fence: number, error: unknown): Promise<RemovalResult> {
    if (!(error instanceof RemovalIntentUncommittedError)) this.access.retainUnresolved(id, fence);
    if (error instanceof RemovalIntentUncommittedError && !this.access.hasUnresolved(id)) {
      this.access.releaseIfCurrent(id, fence);
      return INTENT_FAILED;
    }
    const settled = await this.reconcileObserved(id, this.access.unresolvedSnapshot(id), INTENT_FAILED);
    if (settled) return settled;
    this.access.releaseIfCurrent(id, fence);
    return INTENT_FAILED;
  }

  private async finishRemoval(id: number): Promise<RemovalResult> {
    const reasons: string[] = [];
    const attempt = async (code: string, action: () => Promise<void>) => {
      try { await cleanupDeadline(Promise.resolve().then(action), this.deadlineMs); } catch { reasons.push(code); }
    };
    await attempt('TASK_CLEANUP_PENDING', () => this.runtime!.stopTasks(id));
    await attempt('COLLECTION_CLEANUP_PENDING', () => this.runtime!.stopCollection(id));
    await attempt('TEMPORARY_CONNECTION_CLEANUP_PENDING', () => this.access.closeTemporary(id));
    await attempt('CONNECTION_CLEANUP_PENDING', () => this.runtime!.closeConnections(id));
    await attempt('INFLIGHT_CLEANUP_PENDING', () => this.access.drain(id));
    if (!reasons.length) {
      await attempt('TEMPORARY_CONNECTION_CLEANUP_PENDING', () => this.access.closeTemporary(id));
      await attempt('CONNECTION_CLEANUP_PENDING', () => this.runtime!.closeConnections(id));
    }
    await attempt('RELATION_CLEANUP_PENDING', () => this.store.detach(id));
    if (!reasons.length) await attempt('TOMBSTONE_COMMIT_FAILED', () => this.store.complete(id));
    if (!reasons.length) return DELETED;
    try { if (await this.store.observe(id) === 'deleted') return DELETED; } catch { /* unconfirmed */ }
    try { await this.store.record(id, reasons); } catch { reasons.push('CLEANUP_RECORD_FAILED'); }
    return { success: false, state: 'deleting', statusCode: 409, error: 'INSTANCE_REMOVAL_PENDING', reasons };
  }
}

export class MysqlInstanceRemovalStore implements RemovalStore {
  constructor(private poolProvider: () => Pool | null = () => dbConnection.getPool()) {}
  private pool(): Pool { const p = this.poolProvider(); if (!p) throw new Error('INSTANCE_REMOVAL_STORE_UNAVAILABLE'); return p; }
  private isolate(c: PoolConnection): void { try { c.destroy(); } catch { /* already gone */ } }

  async begin(id: number): Promise<'deleting' | 'deleted' | null> {
    let connection: PoolConnection;
    try { connection = await this.pool().getConnection(); } catch (error) { throw new RemovalIntentUncommittedError(error); }
    let isolate = false;
    try {
      await connection.beginTransaction();
      const [rows] = await connection.execute<any[]>('SELECT lifecycle_state FROM database_instances WHERE id = ? FOR UPDATE', [id]);
      if (!rows.length) { await connection.rollback(); return null; }
      await connection.execute(`UPDATE database_instances SET lifecycle_state = 'deleting', status = 'inactive', removal_requested_at = COALESCE(removal_requested_at, NOW(6)) WHERE id = ? AND lifecycle_state <> 'deleted'`, [id]);
      try { await connection.commit(); } catch (error) { isolate = true; throw new RemovalIntentUnknownError(error); }
      return rows[0].lifecycle_state === 'deleted' ? 'deleted' : 'deleting';
    } catch (error) {
      if (error instanceof RemovalIntentUnknownError) throw error;
      try { await connection.rollback(); } catch (rbErr) { isolate = true; throw new RemovalIntentUnknownError(rbErr); }
      throw new RemovalIntentUncommittedError(error);
    } finally {
      if (isolate) this.isolate(connection);
      else { try { connection.release(); } catch { this.isolate(connection); } }
    }
  }

  async observe(id: number): Promise<RemovalLifecycle | null> {
    const conn = await this.pool().getConnection();
    try {
      await conn.reset();
      await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED, READ ONLY');
      await conn.beginTransaction();
      const [rows] = await conn.execute<any[]>('SELECT lifecycle_state FROM database_instances WHERE id = ?', [id]);
      if (!rows.length) return null;
      const state = rows[0].lifecycle_state;
      if (state === 'available' || state === 'deleting' || state === 'deleted') return state;
      throw new Error('INSTANCE_REMOVAL_STATE_UNKNOWN');
    } finally { this.isolate(conn); }
  }

  async detach(id: number): Promise<void> {
    const c = await this.pool().getConnection();
    try {
      await c.beginTransaction();
      await c.execute(`UPDATE cron_jobs SET enabled = 0, next_run_at = NULL WHERE target_instance_id = ? OR (NOT (COALESCE(task_type, 'agent') = 'script' AND target_instance_id IS NULL) AND JSON_CONTAINS(resource_scope, CAST(? AS JSON), '$.instanceIds'))`, [id, String(id)]);
      await c.execute(`UPDATE cron_runs r JOIN cron_jobs j ON j.id = r.job_id SET r.status = 'cancelled', r.error_code = 'INSTANCE_REMOVED' WHERE r.status = 'queued' AND (j.target_instance_id = ? OR (NOT (COALESCE(j.task_type, 'agent') = 'script' AND j.target_instance_id IS NULL) AND JSON_CONTAINS(j.resource_scope, CAST(? AS JSON), '$.instanceIds')))`, [id, String(id)]);
      await c.execute(`UPDATE workflow_jobs w JOIN cron_runs r ON BINARY r.run_id = BINARY w.id SET w.state = 'cancelled', w.last_error = 'INSTANCE_REMOVED' WHERE w.job_type = 'cron.execute' AND w.state IN ('queued','retry') AND r.status = 'cancelled' AND r.error_code = 'INSTANCE_REMOVED'`);
      await c.execute(`UPDATE workflow_jobs SET state = 'cancelled', last_error = 'INSTANCE_REMOVED' WHERE job_type = 'metrics.collect' AND state IN ('queued','retry') AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.resource.type')) = 'instance' AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.resource.id')) = ?`, [String(id)]);
      await c.execute('UPDATE report_configs SET enabled = 0 WHERE instance_id = ?', [id]);
      await c.execute(`UPDATE resource_relations SET valid_until = GREATEST(valid_from, NOW(6)) WHERE ((source_type = 'instance' AND source_id = ?) OR (target_type = 'instance' AND target_id = ?)) AND (valid_until IS NULL OR valid_until > NOW(6))`, [id, id]);
      await c.execute(`UPDATE resource_capabilities SET state = 'unsupported', reason = 'INSTANCE_REMOVED', valid_until = NOW(6) WHERE resource_type = 'instance' AND resource_id = ?`, [id]);
      await c.commit();
    } catch (error) { await c.rollback().catch(() => {}); throw error; } finally { c.release(); }
  }

  async record(id: number, reasons: string[]): Promise<void> {
    await this.pool().execute(`UPDATE database_instances SET removal_reasons = ? WHERE id = ? AND lifecycle_state = 'deleting'`, [JSON.stringify(reasons), id]);
  }
  async complete(id: number): Promise<void> {
    await this.pool().execute(`UPDATE database_instances SET lifecycle_state = 'deleted', status = 'inactive', removed_at = COALESCE(removed_at, NOW(6)), removal_reasons = NULL,
      password_encrypted = '', connection_string = NULL, hertzbeat_monitor_id = NULL, hertzbeat_app = NULL, hertzbeat_sync_status = 'none',
      hertzbeat_owner_key = NULL, hertzbeat_monitor_host = NULL, hertzbeat_monitor_port = NULL, hertzbeat_bound_at_ms = NULL, hertzbeat_last_error = NULL WHERE id = ?`, [id]);
  }
  async available(id: number): Promise<boolean> {
    const [rows] = await this.pool().execute<any[]>(`SELECT id FROM database_instances WHERE id = ? AND lifecycle_state = 'available'`, [id]);
    return rows.length === 1;
  }
  async pendingIds(): Promise<number[]> {
    const [rows] = await this.pool().execute<any[]>(`SELECT id FROM database_instances WHERE lifecycle_state = 'deleting' ORDER BY id`);
    return rows.map((r) => Number(r.id));
  }
}
export const instanceRemovalStore = new MysqlInstanceRemovalStore();
export const instanceRemovalService = new InstanceRemovalService(instanceRemovalStore, instanceAccessLifecycle);
