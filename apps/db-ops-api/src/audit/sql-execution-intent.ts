import type { Pool, PoolConnection } from 'mysql2/promise';
import { dbConnection } from '../db-connection.js';
import { actorContextService } from '../auth/actor-context.js';
import { hasInstanceAccess } from '../auth/require-instance-access.js';
import { hasPermission } from '../auth/require-permission.js';
import { extractSqlReferencedDatabases } from '../sql-validator.js';
import {
  authorizeApprovedSqlExecution, hashApprovalTargetIdentity, isSqlWorkbenchWriteEnabled,
  resolveEffectiveTargetDatabase, targetDatabaseMatches, type ApprovalExecutionGrant,
} from '../security/approval-execution-authorizer.js';

const RECEIPT_STATES = new Set(['rolled_back', 'not_executed']);

export function sqlIntentEnumAccepts(columnType: string, state: string): boolean {
  const match = /^enum\((.*)\)$/i.exec(columnType.trim());
  if (!match) return false;
  const body = match[1], members: string[] = [];
  let i = 0;
  while (i < body.length) {
    if (body[i] === ' ' || body[i] === ',') { i++; continue; }
    if (body[i] !== "'") return false;
    i++;
    let value = '';
    while (i < body.length) {
      if (body[i] === '\\' && i + 1 < body.length) { value += body[i + 1]; i += 2; continue; }
      if (body[i] === "'") { if (body[i + 1] === "'") { value += "'"; i += 2; continue; } i++; break; }
      value += body[i++];
    }
    members.push(value);
  }
  return members.includes(state);
}

export class SqlExecutionIntentStore {
  constructor(private readonly getPool: () => Pool | null = () => dbConnection.getPool()) {}
  private pool(): Pool { const p = this.getPool(); if (!p) throw new Error('SQL_INTENT_STORAGE_UNAVAILABLE'); return p; }

  async begin(command: { instanceId: number; sql: string; database?: string; userId?: string; liveTargetDatabase?: string | null }, grant: ApprovalExecutionGrant): Promise<void> {
    const conn = await this.pool().getConnection();
    try {
      await conn.execute('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await conn.beginTransaction();
      const [rows] = await conn.execute<any[]>('SELECT * FROM approval_requests WHERE id = ? FOR UPDATE', [grant.approvalRequestId]);
      if (!rows.length || (rows[0].target_database || '') !== (command.database || '')) throw new Error('SQL_INTENT_APPROVAL_INVALID');
      if (!rows[0].target_identity_hash) throw new Error('SQL_TARGET_BINDING_REQUIRED');
      const [instRows] = await conn.execute<any[]>('SELECT db_type, host, port, username, database_name, lifecycle_state FROM database_instances WHERE id = ? FOR SHARE', [command.instanceId]);
      const inst = instRows[0];
      if (!inst || (inst.lifecycle_state && inst.lifecycle_state !== 'available')) throw new Error('SQL_TARGET_IDENTITY_DRIFT');
      if (!isSqlWorkbenchWriteEnabled(String(inst.db_type || ''))) throw new Error('SQL_WORKBENCH_WRITE_DISABLED');
      const effectiveDatabase = resolveEffectiveTargetDatabase(inst.db_type, inst.database_name, inst.username, command.database);
      if (command.liveTargetDatabase && effectiveDatabase && !targetDatabaseMatches(inst.db_type, command.liveTargetDatabase, effectiveDatabase)) throw new Error('SQL_TARGET_IDENTITY_DRIFT');
      const referencedDbs = extractSqlReferencedDatabases(command.sql, String(inst.db_type || 'mysql'));
      if (referencedDbs.length > 1 || (referencedDbs.length === 1 && (!effectiveDatabase || !targetDatabaseMatches(inst.db_type, referencedDbs[0], effectiveDatabase)))) {
        throw new Error('SQL_TARGET_DATABASE_MISMATCH');
      }
      const liveIdentityHash = hashApprovalTargetIdentity({
        dbType: inst.db_type, host: inst.host, port: inst.port, username: inst.username,
        instanceDefaultDatabase: inst.database_name || null, effectiveDatabase,
      });
      if (liveIdentityHash !== String(rows[0].target_identity_hash)) throw new Error('SQL_TARGET_IDENTITY_DRIFT');
      const isPolicy = grant.authorizationSource === 'policy_low_risk';
      const effectiveActorId = isPolicy ? (grant.actorId ?? grant.reviewerId) : grant.reviewerId;
      if (!Number.isInteger(effectiveActorId) || effectiveActorId <= 0) throw new Error('INSTANCE_SCOPE_REVOKED');
      let liveActor: Awaited<ReturnType<typeof actorContextService.loadActiveActorOn>>;
      try { liveActor = await actorContextService.loadActiveActorOn(conn as any, effectiveActorId); } catch { throw new Error('INSTANCE_SCOPE_REVOKED'); }
      if (!hasPermission(new Set<string>(liveActor.permissions), isPolicy ? 'instance:query' : 'approval:approve') || !hasInstanceAccess(liveActor, command.instanceId, 'read-write')) {
        throw new Error('INSTANCE_SCOPE_REVOKED');
      }
      if (!await authorizeApprovedSqlExecution({ execute: (sql, values) => conn.execute(sql, values as (string | number | null)[]) }, grant, { instanceId: command.instanceId, sql: command.sql, targetIdentityHash: liveIdentityHash, requireTargetBinding: true })) {
        throw new Error('SQL_INTENT_APPROVAL_INVALID');
      }
      const persistedReviewerId = isPolicy ? 0 : grant.reviewerId;
      const persistedActorId = command.userId || String(grant.actorId ?? grant.reviewerId);
      const withPolicyCols = isPolicy || Boolean(grant.policyVersion);
      await conn.execute(
        withPolicyCols
          ? `INSERT INTO sql_execution_intents (operation_id, approval_request_id, instance_id, target_database, sql_text, reviewer_id, actor_id, authorization_source, policy_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          : `INSERT INTO sql_execution_intents (operation_id, approval_request_id, instance_id, target_database, sql_text, reviewer_id, actor_id) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        withPolicyCols
          ? [grant.operationId, grant.approvalRequestId, command.instanceId, effectiveDatabase, command.sql, persistedReviewerId, persistedActorId, grant.authorizationSource ?? 'human_approval', grant.policyVersion ?? null]
          : [grant.operationId, grant.approvalRequestId, command.instanceId, effectiveDatabase, command.sql, persistedReviewerId, persistedActorId],
      );
      await conn.commit();
    } catch (error: any) {
      await conn.rollback().catch(() => undefined);
      if (error.code === 'ER_DUP_ENTRY') throw new Error('SQL_OPERATION_ALREADY_RECORDED_RECONCILE_DO_NOT_RETRY');
      throw error;
    } finally { conn.release(); }
  }

  async finish(operationId: string, state: 'succeeded' | 'unknown' | 'rolled_back' | 'not_executed', result: unknown): Promise<void> {
    const conn = await this.pool().getConnection();
    let started = false;
    try {
      if (RECEIPT_STATES.has(state) && !await this.receiptColumnAccepts(conn, state)) throw new Error('SQL_INTENT_STATE_UNSUPPORTED');
      await conn.beginTransaction(); started = true;
      const [updated] = await conn.execute<any>(`UPDATE sql_execution_intents SET state = ?, result_json = ? WHERE operation_id = ? AND state = 'unknown' AND reconciliation_json IS NULL`, [state, JSON.stringify(result), operationId]);
      if (updated.affectedRows !== 1) throw new Error('SQL_INTENT_RESULT_NOT_RECORDED');
      if (RECEIPT_STATES.has(state)) {
        const [rows] = await conn.execute<any[]>('SELECT state FROM sql_execution_intents WHERE operation_id = ?', [operationId]);
        if (rows[0]?.state !== state) throw new Error('SQL_INTENT_STATE_UNSUPPORTED');
      }
      await conn.commit(); started = false;
    } catch (error) {
      if (started) await conn.rollback().catch(() => undefined);
      throw error;
    } finally { conn.release(); }
  }

  private async receiptColumnAccepts(conn: PoolConnection, state: string): Promise<boolean> {
    const [rows] = await conn.query<any[]>(`SELECT COLUMN_TYPE AS column_type FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sql_execution_intents' AND COLUMN_NAME = 'state'`);
    return sqlIntentEnumAccepts(String(rows[0]?.column_type ?? ''), state);
  }

  async inspect(operationId: string): Promise<unknown> {
    const [rows] = await this.pool().execute<any[]>('SELECT * FROM sql_execution_intents WHERE operation_id = ?', [operationId]);
    return rows[0] ?? null;
  }

  async reconcile(operationId: string, applied: boolean, operator: string, evidence: string): Promise<void> {
    if (!operator.trim() || !evidence.trim()) throw new Error('SQL_RECONCILIATION_EVIDENCE_REQUIRED');
    const [updated] = await this.pool().execute<any>(
      `UPDATE sql_execution_intents SET state = ?, reconciliation_json = ? WHERE operation_id = ? AND state = 'unknown' AND reconciliation_json IS NULL`,
      [applied ? 'reconciled_applied' : 'reconciled_not_applied', JSON.stringify({ operator, evidence }), operationId]);
    if (updated.affectedRows !== 1) throw new Error('SQL_INTENT_NOT_RECONCILABLE');
  }
}

export const sqlExecutionIntent = new SqlExecutionIntentStore();
