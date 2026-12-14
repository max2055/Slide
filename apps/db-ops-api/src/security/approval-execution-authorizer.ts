import { createHash, timingSafeEqual } from 'node:crypto';
import { getAdapterCapability } from '../adapters/capability-matrix.js';

export type SqlAuthorizationSource = 'human_approval' | 'policy_low_risk';

/**
 * Per-driver SQL Workbench write authorization (§4 3B, §6.2).
 * All four verified creatable SQL drivers (mysql, postgresql, oracle, dameng)
 * are write-authorized by default; production read-only isolation is enforced
 * by connecting managed databases with read-only DB accounts at the source,
 * combined with Slide RBAC (instance_permissions: read-write), exact target
 * binding, risk grading, and the approval workflow.
 *
 * Unsupported legacy types (mongodb, redis, elasticsearch, unknown) are always
 * denied. If `SLIDE_SQL_WORKBENCH_WRITE_DRIVERS` is explicitly set (e.g. `none`
 * or a subset such as `mysql`), it acts as an optional restrictive override.
 */
export function isSqlWorkbenchWriteEnabled(
  dbType: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const normalized = String(dbType || '').trim().toLowerCase();
  if (!normalized) return false;
  if (!getAdapterCapability(normalized)?.creatable) return false;
  const raw = env.SLIDE_SQL_WORKBENCH_WRITE_DRIVERS;
  if (!raw || !raw.trim()) return true;
  const allowed = raw
    .split(',')
    .map(v => v.trim().toLowerCase())
    .filter(Boolean);
  if (allowed.includes('none')) return false;
  return allowed.includes(normalized);
}

export { resolveEffectiveTargetDatabase, targetDatabaseMatches } from './sql-target-binding.js';

export interface ApprovalTargetIdentity {
  dbType: string;
  host: string;
  port: number | string;
  username: string;
  instanceDefaultDatabase: string | null;
  effectiveDatabase: string | null;
}

export interface ApprovalExecutionGrant {
  approvalRequestId: number;
  operationId: string;
  reviewerId: number;
  actorId?: number;
  authorizationSource?: SqlAuthorizationSource;
  policyVersion?: string | null;
}

interface ApprovalExecutionRow {
  id: number;
  instance_id: number;
  sql_hash: string;
  status: string;
  risk_level?: string | null;
  submitted_by?: number | null;
  operation_id: string | null;
  reviewed_by: number | null;
  target_database?: string | null;
  target_identity_hash?: string | null;
  authorization_source?: SqlAuthorizationSource | null;
  updated_at: string | Date;
}

export type ApprovalQueryExecutor = {
  execute(sql: string, values: unknown[]): Promise<[unknown, unknown?]>;
};

export function hashApprovedSql(sql: string): string {
  return createHash('sha256').update(sql, 'utf8').digest('hex');
}

export function hashApprovalTargetIdentity(identity: ApprovalTargetIdentity): string {
  const payload = JSON.stringify([
    String(identity.dbType || '').toLowerCase(),
    String(identity.host || ''),
    Number(identity.port || 0),
    String(identity.username || ''),
    identity.instanceDefaultDatabase || '',
    identity.effectiveDatabase || '',
  ]);
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

function equalHash(left: string, right: string): boolean {
  const a = Buffer.from(left, 'hex');
  const b = Buffer.from(right, 'hex');
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

export async function authorizeApprovedSqlExecution(
  executor: ApprovalQueryExecutor,
  grant: ApprovalExecutionGrant,
  command: { instanceId: number; sql: string; targetIdentityHash?: string | null; requireTargetBinding?: boolean },
  now = Date.now(),
): Promise<boolean> {
  const isPolicy = grant.authorizationSource === 'policy_low_risk';
  if (!Number.isInteger(grant.approvalRequestId) || grant.approvalRequestId <= 0 || !grant.operationId) {
    return false;
  }
  if (isPolicy) {
    const actorId = grant.actorId ?? grant.reviewerId;
    if (!Number.isInteger(actorId) || actorId <= 0 || !grant.policyVersion) return false;
  } else if (!Number.isInteger(grant.reviewerId) || grant.reviewerId <= 0) {
    return false;
  }

  const [rows] = await executor.execute(
    'SELECT * FROM approval_requests WHERE id = ?',
    [grant.approvalRequestId],
  );
  const row = Array.isArray(rows) ? rows[0] as ApprovalExecutionRow | undefined : undefined;
  if (!row || row.status !== 'executing' || Number(row.instance_id) !== command.instanceId ||
      row.operation_id !== grant.operationId) return false;

  const rowSource = row.authorization_source ?? 'human_approval';
  if (isPolicy) {
    const expectedActorId = grant.actorId ?? grant.reviewerId;
    if (rowSource !== 'policy_low_risk') return false;
    if (row.reviewed_by !== null && row.reviewed_by !== undefined) return false;
    if (Number(row.submitted_by) !== expectedActorId) return false;
    if (row.risk_level !== 'low') return false;
  } else {
    if (rowSource !== 'human_approval') return false;
    if (Number(row.reviewed_by) !== grant.reviewerId) return false;
  }

  if (row.target_identity_hash) {
    if (!command.targetIdentityHash || !equalHash(String(row.target_identity_hash), String(command.targetIdentityHash))) {
      return false;
    }
  } else if (command.requireTargetBinding) {
    return false;
  }

  const updatedAt = new Date(row.updated_at).getTime();
  if (!Number.isFinite(updatedAt) || now - updatedAt < 0 || now - updatedAt > 15 * 60_000) return false;
  return equalHash(String(row.sql_hash), hashApprovedSql(command.sql));
}
