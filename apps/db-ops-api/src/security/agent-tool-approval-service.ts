import { createHmac } from 'node:crypto';
import { dbConnection } from '../db-connection.js';
import type { ActorContext } from '../auth/actor-context.js';
import { getToolSecurityDefinition } from '../tools/security-catalog.js';
import type { AnyAgentTool, ToolPolicyResource } from '../tools/types.js';
import { redactSensitiveData, stableJson } from './sensitive-data.js';
import type { ExecuteCodeApprovalScope, ExecuteCodeRiskLevel } from './execute-code-risk.js';

// Reserved domain adapter. Generic Chat/tool approvals must never review or
// consume action plans, even before/without the operations tables installed.
const ACTION_APPROVAL_TOOL = 'operations_action_plan';

interface ApprovalExecutor {
  execute(sql: string, values?: unknown[]): Promise<[any, unknown?]>;
  getConnection?(): Promise<ApprovalConnection>;
}

interface ApprovalConnection extends ApprovalExecutor {
  beginTransaction?(): Promise<void>;
  commit?(): Promise<void>;
  rollback?(): Promise<void>;
  release(): void;
  destroy(): void;
}

export interface AgentToolPolicySnapshot {
  actorId: number;
  sessionVersion: number;
  roles: readonly string[];
  permissions: readonly string[];
  toolName: string;
  ownerOnly: boolean;
  requiredPermissions: readonly string[];
  security: ReturnType<typeof getToolSecurityDefinition>;
}

export interface AgentToolApprovalBinding {
  bindingHash: string;
  redactedArgs: unknown;
  policySnapshot: AgentToolPolicySnapshot;
}

export interface ApprovalRequestOptions {
  expiresInMs?: number;
  scope?: ExecuteCodeApprovalScope;
  sessionKey?: string;
  riskLevel?: ExecuteCodeRiskLevel;
  maxUses?: number;
}

export interface ApprovalConsumeOptions {
  sessionKey?: string;
  riskLevel?: ExecuteCodeRiskLevel;
}

export type ApprovalConsumeFailure =
  | 'APPROVAL_PENDING'
  | 'APPROVAL_REJECTED'
  | 'APPROVAL_EXPIRED'
  | 'APPROVAL_CONSUMED'
  | 'INVALID_APPROVAL';
export interface ApprovalConsumeResult {
  approved: boolean;
  failure?: ApprovalConsumeFailure;
}

function normalizeApprovalScope(
  requestedScope: ExecuteCodeApprovalScope | undefined,
  riskLevel: ExecuteCodeRiskLevel,
  sessionKey: string | undefined,
): Exclude<ExecuteCodeApprovalScope, 'none'> {
  // High-risk execution is always a one-shot approval. A session/window grant
  // would make a network or destructive command reusable after review.
  if (riskLevel === 'high') return 'once';
  if (riskLevel === 'medium' && (requestedScope === 'window' || requestedScope === 'session') && sessionKey) {
    return requestedScope;
  }
  return 'once';
}

function approvalArgs(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args).filter(([key]) => key !== 'approvalId'));
}

export function buildApprovalBinding(
  hmacKey: string,
  actor: ActorContext,
  tool: AnyAgentTool,
  args: Record<string, unknown>,
  resource: ToolPolicyResource,
): AgentToolApprovalBinding {
  if (tool.name === ACTION_APPROVAL_TOOL || tool.name === 'restart_demo_service'
    || args.kind === 'operations-action-plan-v1') throw new Error('ACTION_PLAN_APPROVAL_REQUIRED');
  const security = getToolSecurityDefinition(tool.name);
  if (!security) throw new Error('SECURITY_METADATA_MISSING');
  if (hmacKey.length < 8) throw new Error('AGENT_APPROVAL_HMAC_KEY_INVALID');

  const rawArgs = approvalArgs(args);
  const policySnapshot: AgentToolPolicySnapshot = Object.freeze({
    actorId: actor.userId,
    sessionVersion: actor.sessionVersion,
    roles: Object.freeze([...actor.roles].sort()),
    permissions: Object.freeze([...actor.permissions].sort()),
    toolName: tool.name,
    ownerOnly: Boolean(tool.ownerOnly),
    requiredPermissions: Object.freeze([
      ...new Set([...security.permissions, ...(tool.requiredPermissions ?? [])]),
    ].sort()),
    security,
  });
  // `on-risk` approvals authorize the reviewed tool/resource for this actor.
  // Keep the submitted arguments for operator visibility, but do not let an
  // Agent retry with expanded diagnostic flags create a second approval.
  const bindingArgs = security.approval === 'on-risk' ? {} : rawArgs;
  const bindingHash = createHmac('sha256', hmacKey)
    .update(stableJson({ toolName: tool.name, args: bindingArgs, resource, policySnapshot }))
    .digest('hex');

  return {
    bindingHash,
    redactedArgs: redactSensitiveData(rawArgs),
    policySnapshot,
  };
}

function configuredHmacKey(): string {
  const key = process.env.AGENT_APPROVAL_HMAC_KEY || process.env.JWT_SECRET_KEY || '';
  if (key.length < 32) throw new Error('AGENT_APPROVAL_HMAC_KEY_INVALID');
  return key;
}

export class AgentToolApprovalService {
  constructor(
    private readonly executorProvider: () => ApprovalExecutor | null = () => dbConnection.getPool() as ApprovalExecutor | null,
    private readonly hmacKey: string = configuredHmacKey(),
  ) {}

  binding(
    actor: ActorContext,
    tool: AnyAgentTool,
    args: Record<string, unknown>,
    resource: ToolPolicyResource,
  ): AgentToolApprovalBinding {
    return buildApprovalBinding(this.hmacKey, actor, tool, args, resource);
  }

  async submit(
    actor: ActorContext,
    tool: AnyAgentTool,
    args: Record<string, unknown>,
    resource: ToolPolicyResource,
    expiresInOrOptions: number | ApprovalRequestOptions = {},
  ): Promise<{ id: string; expiresAt: Date }> {
    const executor = this.executor();
    const binding = this.binding(actor, tool, args, resource);
    const options: ApprovalRequestOptions = typeof expiresInOrOptions === 'number'
      ? { expiresInMs: expiresInOrOptions }
      : expiresInOrOptions;
    const mandatory = binding.policySnapshot.security?.approval === 'mandatory';
    const riskLevel = mandatory ? 'high' : (options.riskLevel ?? 'high');
    const scope = mandatory ? 'once' : normalizeApprovalScope(options.scope, riskLevel, options.sessionKey);
    const maxUses = mandatory ? 1 : Math.min(Math.max(Math.trunc(options.maxUses ?? (scope === 'once' ? 1 : 100)), 1), 1000);
    const defaultExpiry = scope === 'window' ? 5 * 60_000 : scope === 'session' ? 30 * 60_000 : 30 * 60_000;
    const expiresInMs = options.expiresInMs ?? defaultExpiry;
    const expiresAt = new Date(Date.now() + Math.min(Math.max(expiresInMs, 60_000), 24 * 60 * 60_000));
    expiresAt.setMilliseconds(0); // Match the stored DATETIME for the first caller and retries.
    const sessionKey = options.sessionKey ?? null;
    // GET_LOCK is connection-scoped: never run this critical section on pool.execute.
    // Include the schema and exact grant identity; no permanent uniqueness prevents reapplication.
    if (!executor.getConnection) throw new Error('AGENT_APPROVAL_STORE_UNAVAILABLE');
    const connection = await executor.getConnection();
    const lockKey = stableJson([actor.userId, tool.name, binding.bindingHash, scope, sessionKey, riskLevel, maxUses]);
    const lockNameSql = "SHA2(CONCAT('slide:approval:', DATABASE(), ':', ?), 256)";
    let locked = false;
    try {
      const [locks] = await connection.execute(`SELECT GET_LOCK(${lockNameSql}, 10) AS acquired`, [lockKey]);
      if (Number(locks[0]?.acquired) !== 1) throw new Error('AGENT_APPROVAL_LOCK_UNAVAILABLE');
      locked = true;
      const [pendingRows] = await connection.execute(
        `SELECT id, expires_at
         FROM agent_tool_approvals
         WHERE requester_id = ? AND tool_name = ? AND binding_hash = ?
           AND scope = ? AND CAST(session_key AS BINARY) <=> CAST(? AS BINARY)
           AND risk_level = ? AND max_uses = ?
           AND status = 'pending' AND expires_at > NOW()
         ORDER BY id DESC LIMIT 1`,
        [actor.userId, tool.name, binding.bindingHash, scope, sessionKey, riskLevel, maxUses],
      );
      const pending = Array.isArray(pendingRows) ? pendingRows[0] : undefined;
      if (pending?.id !== undefined) {
        return { id: String(pending.id), expiresAt: new Date(pending.expires_at) };
      }
      const [result] = await connection.execute(
        `INSERT INTO agent_tool_approvals
         (tool_name, requester_id, binding_hash, args_redacted, resource_json, policy_snapshot,
          status, scope, session_key, risk_level, max_uses, used_count, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, 0, ?)`,
        [
          tool.name,
          actor.userId,
          binding.bindingHash,
          JSON.stringify(binding.redactedArgs),
          JSON.stringify(resource),
          JSON.stringify(binding.policySnapshot),
          scope,
          sessionKey,
          riskLevel,
          maxUses,
          expiresAt,
        ],
      );
      if (!result?.insertId) throw new Error('AGENT_APPROVAL_CREATE_FAILED');
      return { id: String(result.insertId), expiresAt };
    } finally {
      let released = false;
      if (locked) {
        try {
          const [rows] = await connection.execute(`SELECT RELEASE_LOCK(${lockNameSql}) AS released`, [lockKey]);
          released = Number(rows[0]?.released) === 1;
        } catch { /* Discard a connection whose lock ownership is uncertain. */ }
      }
      if (released) connection.release();
      else connection.destroy();
    }
  }

  async review(
    id: string,
    reviewerId: number,
    action: 'approve' | 'reject',
    note?: string,
    scope?: Exclude<ExecuteCodeApprovalScope, 'none'>,
  ): Promise<boolean> {
    if (!/^\d+$/.test(id) || !Number.isSafeInteger(reviewerId) || reviewerId <= 0) return false;
    return this.reviewWithExecutor(this.executor(), id, reviewerId, action, note, scope);
  }

  private async reviewWithExecutor(
    executor: ApprovalExecutor,
    id: string,
    reviewerId: number,
    action: 'approve' | 'reject',
    note?: string,
    scope?: Exclude<ExecuteCodeApprovalScope, 'none'>,
  ): Promise<boolean> {
    if (action === 'reject') {
      const [result] = await executor.execute(
        `UPDATE agent_tool_approvals
         SET status = 'rejected', reviewer_id = ?, review_note = ?, reviewed_at = NOW()
         WHERE id = ? AND status = 'pending' AND expires_at > NOW() AND tool_name <> 'operations_action_plan'`,
        [reviewerId, note?.slice(0, 1000) ?? null, id],
      );
      return Number(result?.affectedRows) === 1;
    }
    const [result] = await executor.execute(
      `UPDATE agent_tool_approvals
       SET status = 'approved', reviewer_id = ?, review_note = ?, reviewed_at = NOW(),
           scope = CASE
             WHEN risk_level = 'high' THEN 'once'
             WHEN risk_level = 'medium' AND ? = 'window' AND session_key IS NOT NULL THEN 'window'
             WHEN risk_level = 'medium' AND ? = 'session' AND session_key IS NOT NULL AND scope = 'session' THEN 'session'
             ELSE 'once'
           END,
           expires_at = CASE
             WHEN risk_level = 'medium' AND ? = 'window' AND session_key IS NOT NULL
               THEN LEAST(expires_at, DATE_ADD(NOW(), INTERVAL 5 MINUTE))
             ELSE expires_at
           END,
           max_uses = CASE WHEN risk_level = 'high' OR ? = 'once' THEN 1 ELSE max_uses END
       WHERE id = ? AND status = 'pending' AND expires_at > NOW() AND tool_name <> 'operations_action_plan'`,
      [reviewerId, note?.slice(0, 1000) ?? null, scope ?? 'once', scope ?? 'once', scope ?? 'once', scope ?? 'once', id],
    );
    return Number(result?.affectedRows) === 1;
  }

  async reviewPendingByTool(
    toolName: string,
    reviewerId: number,
    action: 'approve' | 'reject',
    note?: string,
    scope?: Exclude<ExecuteCodeApprovalScope, 'none'>,
    requestedIds?: readonly string[],
  ): Promise<string[]> {
    if (!toolName || toolName === ACTION_APPROVAL_TOOL || toolName.length > 128
      || !Number.isSafeInteger(reviewerId) || reviewerId <= 0) return [];
    const normalizedRequestedIds = requestedIds === undefined
      ? undefined
      : Array.from(new Set(requestedIds.filter((id) => /^\d+$/.test(id))));
    if (normalizedRequestedIds !== undefined && (normalizedRequestedIds.length === 0 || normalizedRequestedIds.length > 100)) {
      return [];
    }
    const executor = this.executor();
    if (!executor.getConnection) throw new Error('AGENT_APPROVAL_STORE_UNAVAILABLE');
    const connection = await executor.getConnection();
    let reusable = false;
    let committing = false;
    try {
      if (!connection.beginTransaction || !connection.commit || !connection.rollback) {
        throw new Error('AGENT_APPROVAL_STORE_UNAVAILABLE');
      }
      await connection.beginTransaction();
      const [rows] = normalizedRequestedIds
        ? await connection.execute(
          `SELECT id FROM agent_tool_approvals
           WHERE tool_name = ? AND tool_name <> 'operations_action_plan' AND status = 'pending' AND expires_at > NOW()
             AND id IN (${normalizedRequestedIds.map(() => '?').join(', ')})
           ORDER BY id ASC LIMIT 100 FOR UPDATE`,
          [toolName, ...normalizedRequestedIds],
        )
        : await connection.execute(
          `SELECT id FROM agent_tool_approvals
           WHERE tool_name = ? AND tool_name <> 'operations_action_plan' AND status = 'pending' AND expires_at > NOW()
           ORDER BY id ASC LIMIT 100 FOR UPDATE`,
          [toolName],
        );
      const ids = Array.isArray(rows)
        ? rows.map((row) => String(row.id)).filter((id) => /^\d+$/.test(id))
        : [];
      const reviewed: string[] = [];
      for (const id of ids) {
        if (await this.reviewWithExecutor(connection, id, reviewerId, action, note, scope)) reviewed.push(id);
      }
      committing = true;
      await connection.commit();
      reusable = true;
      return reviewed;
    } catch (error) {
      // A COMMIT may have reached MySQL even when its acknowledgement was lost.
      // Never retry it or claim a rollback; callers must reconcile stored state.
      if (committing) throw new Error('AGENT_APPROVAL_BATCH_REVIEW_OUTCOME_UNKNOWN');
      try {
        await connection.rollback!();
        reusable = true;
      } catch { /* Closing the pinned connection aborts an unfinished transaction. */ }
      throw error;
    } finally {
      if (reusable) connection.release();
      else connection.destroy();
    }
  }

  async consumeApproved(
    id: string,
    bindingHash: string,
    requesterId: number,
    options?: ApprovalConsumeOptions,
  ): Promise<boolean> {
    return (await this.consumeApprovedDetailed(id, bindingHash, requesterId, options)).approved;
  }

  async consumeApprovedDetailed(
    id: string,
    bindingHash: string,
    requesterId: number,
    options?: ApprovalConsumeOptions,
  ): Promise<ApprovalConsumeResult> {
    if (!/^\d+$/.test(id) || !/^[a-f0-9]{64}$/.test(bindingHash) || !Number.isSafeInteger(requesterId)) {
      return { approved: false, failure: 'INVALID_APPROVAL' };
    }
    const [rows] = await this.executor().execute(
      `SELECT binding_hash, status, scope, session_key, risk_level, used_count, max_uses, expires_at, tool_name
       FROM agent_tool_approvals WHERE id = ? AND requester_id = ? LIMIT 1`,
      [id, requesterId],
    );
    const row = Array.isArray(rows) ? rows[0] : undefined;
    if (!row || row.tool_name === ACTION_APPROVAL_TOOL || row.tool_name === 'restart_demo_service') return { approved: false, failure: 'INVALID_APPROVAL' };
    const expired = new Date(row.expires_at).getTime() <= Date.now();
    if (row.status === 'pending') return { approved: false, failure: expired ? 'APPROVAL_EXPIRED' : 'APPROVAL_PENDING' };
    if (row.status === 'rejected') return { approved: false, failure: 'APPROVAL_REJECTED' };
    if (row.status === 'consumed' || Number(row.used_count ?? 0) >= Number(row.max_uses ?? 1)) {
      return { approved: false, failure: 'APPROVAL_CONSUMED' };
    }
    if (row.status === 'expired' || expired) {
      return { approved: false, failure: 'APPROVAL_EXPIRED' };
    }
    if (row.status !== 'approved') return { approved: false, failure: 'INVALID_APPROVAL' };

    if (options) {
      const riskRank: Record<ExecuteCodeRiskLevel, number> = { low: 1, medium: 2, high: 3 };
      const storedRisk = riskRank[row.risk_level as ExecuteCodeRiskLevel] ?? 0;
      const requestedRisk = riskRank[options.riskLevel ?? 'high'] ?? 3;
      if (requestedRisk > storedRisk) return { approved: false, failure: 'INVALID_APPROVAL' };
      if (requestedRisk >= 3 && row.scope !== 'once') return { approved: false, failure: 'INVALID_APPROVAL' };
      if (row.scope === 'once') {
        if (row.binding_hash !== bindingHash) return { approved: false, failure: 'INVALID_APPROVAL' };
        const [result] = await this.executor().execute(
          `UPDATE agent_tool_approvals SET status = 'consumed', consumed_at = NOW()
           WHERE id = ? AND requester_id = ? AND binding_hash = ? AND status = 'approved' AND expires_at > NOW()`,
          [id, requesterId, bindingHash],
        );
        return Number(result?.affectedRows) === 1
          ? { approved: true }
          : { approved: false, failure: 'INVALID_APPROVAL' };
      }
      if (!options.sessionKey || !row.session_key || options.sessionKey !== row.session_key) {
        return { approved: false, failure: 'INVALID_APPROVAL' };
      }
      if (Number(row.used_count ?? 0) === 0 && row.binding_hash !== bindingHash) {
        return { approved: false, failure: 'INVALID_APPROVAL' };
      }
      const [result] = await this.executor().execute(
        `UPDATE agent_tool_approvals SET used_count = used_count + 1, consumed_at = NOW()
         WHERE id = ? AND requester_id = ? AND binding_hash = ? AND status = 'approved' AND session_key = ?
           AND used_count < max_uses AND expires_at > NOW()`,
        [id, requesterId, bindingHash, options.sessionKey],
      );
      return Number(result?.affectedRows) === 1
        ? { approved: true }
        : { approved: false, failure: 'APPROVAL_CONSUMED' };
    }
    if (row.scope !== 'once' || row.binding_hash !== bindingHash) {
      return { approved: false, failure: 'INVALID_APPROVAL' };
    }
    const [result] = await this.executor().execute(
      `UPDATE agent_tool_approvals
       SET status = 'consumed', consumed_at = NOW()
       WHERE binding_hash = ? AND id = ? AND requester_id = ?
         AND status = 'approved' AND expires_at > NOW()`,
      [bindingHash, id, requesterId],
    );
    return Number(result?.affectedRows) === 1
      ? { approved: true }
      : { approved: false, failure: 'APPROVAL_CONSUMED' };
  }

  async list(status: 'pending' | 'processed' = 'pending', limit = 100): Promise<unknown[]> {
    const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 200);
    const statusSql = status === 'pending'
      ? "status = 'pending' AND expires_at > NOW()"
      : "status IN ('approved', 'rejected', 'consumed', 'expired')";
    const [rows] = await this.executor().execute(
      `SELECT id, tool_name, requester_id, args_redacted, resource_json, policy_snapshot,
              status, scope, session_key, risk_level, max_uses, used_count, expires_at, created_at
       FROM agent_tool_approvals
       WHERE ${statusSql}
       ORDER BY ${status === 'pending' ? 'created_at ASC' : 'updated_at DESC'} LIMIT ${safeLimit}`,
    );
    return Array.isArray(rows) ? rows : [];
  }

  async pending(limit = 100): Promise<unknown[]> {
    return this.list('pending', limit);
  }

  private executor(): ApprovalExecutor {
    const executor = this.executorProvider();
    if (!executor) throw new Error('AGENT_APPROVAL_STORE_UNAVAILABLE');
    return executor;
  }
}

let singleton: AgentToolApprovalService | undefined;

export function getAgentToolApprovalService(): AgentToolApprovalService {
  singleton ??= new AgentToolApprovalService();
  return singleton;
}
