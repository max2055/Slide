import { randomUUID } from 'node:crypto';
import type { Pool } from 'mysql2/promise';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../auth/actor-context.js';
import { dbConnection } from '../db-connection.js';
import { executeToolWithPolicy } from '../tools/policy.js';
import type { AnyAgentTool } from '../tools/types.js';
import { agentExecutionConfigService } from './agent-execution-config-service.js';
import { agentSecurityPolicyService } from './agent-security-policy-service.js';
import { AgentToolApprovalExecution } from './agent-tool-approval-execution.js';
import { AgentToolApprovalService } from './agent-tool-approval-service.js';
import { AgentToolAuditService } from './agent-tool-audit-service.js';
import { applyMigrationFiles, createMysqlTestSchema, type MysqlTestSchema } from '../../tests/helpers/mysql-test-harness.js';

const port = Number(process.env.APPROVAL_TEST_MYSQL_PORT);
const HMAC_ENV = ['AGENT', 'APPROVAL', 'HMAC', 'KEY'].join('_');

describe.skipIf(!port)('approval dispatch: real MySQL transactions', () => {
  let schema: MysqlTestSchema, pool: Pool, service: AgentToolApprovalService, audit: AgentToolAuditService;
  let actor: ActorContext, args: Record<string, unknown>, handler: ReturnType<typeof vi.fn<AnyAgentTool['handler']>>, tool: AnyAgentTool;
  const hmacVal = 'approval-test-hmac-key-32-characters';
  const resource = { type: 'none' as const };
  const store = {
    execute: (sql: string, values?: unknown[]) => pool.execute(sql, values as any[]),
    getConnection: async () => {
      const c = await pool.getConnection();
      return {
        execute: (sql: string, values?: unknown[]) => c.execute(sql, values as any[]),
        beginTransaction: () => c.beginTransaction(), commit: () => c.commit(),
        rollback: () => c.rollback(), release: () => c.release(), destroy: () => c.destroy(),
      };
    },
  };

  beforeAll(async () => {
    schema = await createMysqlTestSchema({
      host: process.env.APPROVAL_TEST_MYSQL_HOST ?? '127.0.0.1', port,
      user: process.env.APPROVAL_TEST_MYSQL_USER ?? 'root', passwordEnv: 'APPROVAL_TEST_MYSQL_PASSWORD',
      prefix: 'approval_test', connectionLimit: 8, schemaMode: 'none',
    });
    pool = schema.pool;
    await pool.query('CREATE TABLE IF NOT EXISTS users (id INT UNSIGNED PRIMARY KEY, username VARCHAR(100))');
    await pool.query("INSERT IGNORE INTO users VALUES (7, 'admin')");
    await applyMigrationFiles(pool, ['054_agent_tool_approvals', '055_agent_tool_audit', '068_agent_tool_approval_scopes', '094_agent_tool_execution_intents']);
    await pool.query("ALTER TABLE agent_tool_audit ADD agent_id VARCHAR(128) NOT NULL DEFAULT 'slide-db-ops'");
    await applyMigrationFiles(pool, ['167_agent_tool_audit_invocation']);
    service = new AgentToolApprovalService(() => store, hmacVal);
    audit = new AgentToolAuditService(() => store);
  });

  afterAll(async () => { await schema?.close(); });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  beforeEach(async () => {
    await schema.clearTables(['agent_tool_audit', 'agent_tool_execution_intents', 'agent_tool_approvals']);
    vi.stubEnv(HMAC_ENV, hmacVal);
    vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool);
    vi.spyOn(agentExecutionConfigService, 'get').mockResolvedValue({ approvalEnabled: true, restrictedNetworkEnabled: false, reasonCode: 'EXECUTION_CONFIG_READY' });
    actor = { userId: 7, username: 'admin', roles: ['admin'], permissions: [], instanceScopes: {}, sessionVersion: 1, requestId: randomUUID() };
    handler = vi.fn(async () => ({ success: true }));
    tool = { name: 'execute_code', description: 'test', parameters: { type: 'object', properties: {} }, handler };
    args = { runtime: 'shell', code: 'curl https://example.com' };
    const req = await service.submit(actor, tool, args, resource);
    await service.review(req.id, 7, 'approve');
    args.approvalId = req.id;
  });

  const execute = (recorder = audit, signal?: AbortSignal) =>
    executeToolWithPolicy(actor, tool, args, async () => resource, undefined, recorder, 'slide-db-ops', { signal });

  const state = async () => {
    const [rows] = await schema.rows<any>('SELECT status, used_count FROM agent_tool_approvals WHERE id = ?', [args.approvalId]);
    const intents = await schema.rows<any>('SELECT state FROM agent_tool_execution_intents WHERE approval_id = ?', [args.approvalId]);
    return { ...rows, intents: intents.map(row => row.state) };
  };

  it('commits one consumption, allow audit and handler execution under a concurrent once replay', async () => {
    const results = await Promise.all([execute(), execute()]);
    expect(results.filter(r => r.result.success)).toHaveLength(1);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(await state()).toEqual({ status: 'consumed', used_count: 0, intents: ['finished'] });
    const audits = await schema.rows<any>('SELECT id, phase, allowed FROM agent_tool_audit');
    expect(audits.filter(r => r.phase === 'decision').map(r => r.allowed).sort()).toEqual([0, 1]);
    const allowed = audits.find(r => r.phase === 'decision' && r.allowed);
    const rejected = audits.find(r => r.phase === 'decision' && !r.allowed);
    const result = audits.find(r => r.phase === 'result');
    expect(await audit.detail(allowed.id)).toMatchObject({ relatedRecordId: result.id });
    expect(await audit.detail(result.id)).toMatchObject({ relatedRecordId: allowed.id });
    expect(await audit.detail(rejected.id)).toMatchObject({ relatedRecordId: null });
  });

  it('GitHub #621: preserves the call request ID through approval submission, retry and audit', async () => {
    delete args.approvalId;
    const requested = await execute();
    const approvalId = requested.decision.approvalId;
    expect(approvalId).toBeDefined();
    expect(approvalId).not.toBe(actor.requestId);
    expect(requested.decision).toMatchObject({ allow: false, reasonCode: 'APPROVAL_REQUIRED', requestId: actor.requestId });
    expect(requested.result.data).toMatchObject({ approvalId });
    expect(handler).not.toHaveBeenCalled();
    expect(await schema.rows('SELECT status FROM agent_tool_approvals WHERE id = ?', [approvalId])).toMatchObject([{ status: 'pending' }]);
    expect(await schema.rows('SELECT request_id, approval_id FROM agent_tool_audit WHERE request_id = ?', [actor.requestId]))
      .toMatchObject([{ request_id: actor.requestId, approval_id: null }]);

    await service.review(approvalId!, 7, 'approve');
    args.approvalId = approvalId;
    actor = { ...actor, requestId: randomUUID() };
    expect((await execute()).decision).toMatchObject({ allow: true, requestId: actor.requestId, approvalId });
    expect(handler).toHaveBeenCalledOnce();
    expect(await schema.rows('SELECT phase, request_id, approval_id FROM agent_tool_audit WHERE approval_id = ? ORDER BY id', [approvalId])).toMatchObject([
      { phase: 'decision', request_id: actor.requestId, approval_id: Number(approvalId) },
      { phase: 'result', request_id: actor.requestId, approval_id: Number(approvalId) },
    ]);
  });

  it('rolls back consumption and intent when the real audit INSERT fails', async () => {
    const failingAudit = new AgentToolAuditService(() => store);
    vi.spyOn(failingAudit, 'record').mockImplementation((record, connection) =>
      audit.record({ ...record, actor: { ...record.actor, userId: 99999 } }, connection));
    expect((await execute(failingAudit)).result.errorCode).toBe('AUDIT_UNAVAILABLE');
    expect(handler).not.toHaveBeenCalled();
    expect(await state()).toEqual({ status: 'approved', used_count: 0, intents: [] });
    expect((await execute()).result.success).toBe(true);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it.each(['APPROVAL_PENDING', 'APPROVAL_REJECTED', 'APPROVAL_EXPIRED', 'INVALID_APPROVAL'])('rejects %s without execution', async failure => {
    if (failure === 'INVALID_APPROVAL') args.code = 'curl https://other.example.com';
    else if (failure === 'APPROVAL_EXPIRED') await pool.query('UPDATE agent_tool_approvals SET expires_at = NOW() - INTERVAL 1 SECOND');
    else await pool.query('UPDATE agent_tool_approvals SET status = ?', [failure === 'APPROVAL_PENDING' ? 'pending' : 'rejected']);
    expect((await execute()).result.errorCode).toBe(failure);
    expect(handler).not.toHaveBeenCalled();
    expect((await state()).intents).toEqual([]);
  });

  it('agent policy denial does not consume a valid approval', async () => {
    vi.spyOn(agentSecurityPolicyService, 'evaluateTool').mockReturnValue({ allowed: false, reasonCode: 'AGENT_TOOL_DENIED' });
    expect((await execute()).decision.reasonCode).toBe('AGENT_TOOL_DENIED');
    expect(handler).not.toHaveBeenCalled();
    expect(await state()).toEqual({ status: 'approved', used_count: 0, intents: [] });
  });

  it('reports expiry before review without creating an execution intent', async () => {
    await pool.query("UPDATE agent_tool_approvals SET status = 'pending', expires_at = NOW() - INTERVAL 1 SECOND");
    expect((await execute()).result.errorCode).toBe('APPROVAL_EXPIRED');
    expect(handler).not.toHaveBeenCalled();
    expect(await state()).toEqual({ status: 'pending', used_count: 0, intents: [] });
  });

  it('cancellation during audit rolls back; cancellation after commit refunds before dispatch', async () => {
    const controller = new AbortController();
    const cancellingAudit = new AgentToolAuditService(() => store);
    vi.spyOn(cancellingAudit, 'record').mockImplementation(async (record, connection) => {
      await audit.record(record, connection);
      controller.abort();
    });
    expect((await execute(cancellingAudit, controller.signal)).result.errorCode).toBe('TOOL_EXECUTION_CANCELLED');
    expect(await state()).toEqual({ status: 'approved', used_count: 0, intents: [] });

    const afterCommit = new AbortController();
    const authorize = AgentToolApprovalExecution.prototype.authorize;
    vi.spyOn(AgentToolApprovalExecution.prototype, 'authorize').mockImplementation(async function (...params) {
      const receipt = await authorize.apply(this, params);
      afterCommit.abort();
      return receipt;
    });
    expect((await execute(audit, afterCommit.signal)).result.errorCode).toBe('TOOL_EXECUTION_CANCELLED');
    expect(handler).not.toHaveBeenCalled();
    expect(await state()).toEqual({ status: 'approved', used_count: 0, intents: ['released'] });
    vi.restoreAllMocks();
  });

  it('does not refund a handler throw after a possible side effect', async () => {
    handler.mockRejectedValue(new Error('after side effect'));
    expect((await execute()).result.errorCode).toBe('TOOL_EXECUTION_FAILED');
    expect((await execute()).result.errorCode).toBe('APPROVAL_CONSUMED');
    expect(handler).toHaveBeenCalledTimes(1);
    expect(await state()).toEqual({ status: 'consumed', used_count: 0, intents: ['finished'] });
  });

  it('result-audit failure leaves durable dispatch evidence and cannot replay', async () => {
    const failingAudit = new AgentToolAuditService(() => store);
    vi.spyOn(failingAudit, 'record').mockImplementation(async (record, connection) => {
      if (record.phase === 'result') throw new Error('result unavailable');
      await audit.record(record, connection);
    });
    expect((await execute(failingAudit)).result.errorCode).toBe('AUDIT_UNAVAILABLE');
    expect(await state()).toEqual({ status: 'consumed', used_count: 0, intents: ['finished'] });
    expect((await execute()).result.errorCode).toBe('APPROVAL_CONSUMED');
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it.each(
    ['execute_code', 'list_database_instances'].flatMap(name =>
      [false, true].flatMap(handlerFails =>
        [false, true].flatMap(auditFails =>
          [false, true].map(finishFails => ({ name, handlerFails, auditFails, finishFails }))))),
  )('result settlement in MySQL: $name handler=$handlerFails audit=$auditFails finish=$finishFails', async ({ name, handlerFails, auditFails, finishFails }) => {
    tool = { ...tool, name, requiresApproval: true };
    args = { runtime: 'shell', code: 'curl https://example.com' };
    const req = await service.submit(actor, tool, args, resource);
    await service.review(req.id, 7, 'approve');
    args.approvalId = req.id;
    handler.mockImplementation(async () => {
      if (handlerFails) throw new Error('handler after side effect');
      return { success: true, data: { output: 'execution output' } };
    });
    if (finishFails) {
      await pool.query("CREATE TRIGGER max353_finish_failure BEFORE UPDATE ON agent_tool_execution_intents FOR EACH ROW BEGIN IF NEW.state = 'finished' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'injected finish failure'; END IF; END");
    }
    const recorder = new AgentToolAuditService(() => store);
    vi.spyOn(recorder, 'record').mockImplementation((record, connection) => audit.record(
      record.phase === 'result' && auditFails ? { ...record, actor: { ...actor, userId: 99999 } } : record, connection,
    ));
    try {
      const outcome = await execute(recorder);
      expect(await state()).toEqual({ status: 'consumed', used_count: 0, intents: [finishFails ? 'dispatching' : 'finished'] });
      const rows = await schema.rows<any>('SELECT phase, request_id, approval_id FROM agent_tool_audit WHERE approval_id = ? ORDER BY id', [args.approvalId]);
      expect(rows.map(r => r.phase)).toEqual(auditFails ? ['decision'] : ['decision', 'result']);
      expect(rows.every(r => r.request_id === actor.requestId && String(r.approval_id) === String(args.approvalId))).toBe(true);
      expect(outcome.decision.requestId).toBe(actor.requestId);
      if (auditFails || finishFails) {
        expect(outcome.result.details).toMatchObject({ resultAudit: auditFails ? 'unavailable' : 'persisted', approvalExecution: finishFails ? 'unavailable' : 'finished' });
        if (name === 'execute_code') {
          expect(outcome.result.errorCode).toBe('AUDIT_UNAVAILABLE');
          expect(JSON.stringify(outcome.result)).not.toContain('execution output');
        } else {
          expect(outcome.result.success).toBe(!handlerFails);
          expect(outcome.result.status).toBe(handlerFails ? 'error' : 'warning');
        }
      } else expect(outcome.result.success).toBe(!handlerFails);
      expect((await execute()).result.errorCode).toBe('APPROVAL_CONSUMED');
      expect(handler).toHaveBeenCalledTimes(1);
    } finally {
      if (finishFails) await pool.query('DROP TRIGGER max353_finish_failure');
    }
  });

  it('an ambiguous commit keeps the intent and forbids replay without running the handler', async () => {
    const getConnection = pool.getConnection.bind(pool);
    vi.spyOn(pool, 'getConnection').mockImplementation(async () => {
      const conn = await getConnection();
      const commit = conn.commit.bind(conn);
      conn.commit = async () => { await commit(); throw new Error('lost commit acknowledgement'); };
      return conn;
    });
    expect((await execute()).result.errorCode).toBe('AUDIT_UNAVAILABLE');
    expect(handler).not.toHaveBeenCalled();
    expect(await state()).toEqual({ status: 'consumed', used_count: 0, intents: ['dispatching'] });
  });

  it('a failed refund reports explicit recovery and never invokes the handler', async () => {
    const controller = new AbortController();
    const authorize = AgentToolApprovalExecution.prototype.authorize;
    vi.spyOn(AgentToolApprovalExecution.prototype, 'authorize').mockImplementation(async function (...params) {
      const receipt = await authorize.apply(this, params);
      controller.abort();
      receipt.releaseBeforeHandler = async () => { throw new Error('offline'); };
      return receipt;
    });
    expect((await execute(audit, controller.signal)).result).toMatchObject({
      errorCode: 'AUDIT_UNAVAILABLE', data: { handlerStarted: false, recovery: 'reconcile-before-new-approval' },
    });
    expect(handler).not.toHaveBeenCalled();
    expect(await state()).toEqual({ status: 'consumed', used_count: 0, intents: ['dispatching'] });
  });

  it('refund is idempotent and never reinstates a revoked approval', async () => {
    const binding = service.binding(actor, tool, args, resource);
    const receipt = await new AgentToolApprovalExecution(store).authorize(String(args.approvalId), binding.bindingHash, 7, actor.requestId, undefined, async () => {});
    await pool.query("UPDATE agent_tool_approvals SET status = 'rejected'");
    await Promise.all([receipt.releaseBeforeHandler!(), receipt.releaseBeforeHandler!()]);
    expect(await state()).toEqual({ status: 'rejected', used_count: 0, intents: ['released'] });
    expect((await execute()).result.errorCode).toBe('APPROVAL_REJECTED');
    expect(handler).not.toHaveBeenCalled();
  });

  it('a reusable receipt refunds only its own use, preserving binding and session checks', async () => {
    await pool.query("UPDATE agent_tool_approvals SET scope = 'session', risk_level = 'medium', session_key = 's', max_uses = 3");
    const binding = service.binding(actor, tool, args, resource);
    const auth = new AgentToolApprovalExecution(store);
    const consume = (hash = binding.bindingHash, sessionKey = 's', riskLevel: 'medium' | 'high' = 'medium') =>
      auth.authorize(String(args.approvalId), hash, 7, actor.requestId, { sessionKey, riskLevel }, async () => {});
    expect((await consume(binding.bindingHash, 'wrong')).approved).toBe(false);
    expect((await consume(binding.bindingHash, 's', 'high')).approved).toBe(false);
    const [first, second] = await Promise.all([consume(), consume()]);
    expect(first.approved && second.approved).toBe(true);
    expect((await consume('b'.repeat(64))).approved).toBe(false);
    await Promise.all([first.releaseBeforeHandler!(), first.releaseBeforeHandler!()]);
    await second.finish!();
    await second.releaseBeforeHandler!();
    expect(await state()).toMatchObject({ status: 'approved', used_count: 1 });
  });
});
