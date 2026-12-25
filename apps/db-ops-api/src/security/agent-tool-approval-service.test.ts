import { describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../auth/actor-context.js';
import type { AnyAgentTool, ToolPolicyResource } from '../tools/types.js';
import { AgentToolApprovalService, buildApprovalBinding } from './agent-tool-approval-service.js';
import { createTestActor } from '../../tests/helpers/index.js';

const actor: ActorContext = Object.freeze(createTestActor({
  userId: 7, username: 'alice', roles: Object.freeze(['dba']), permissions: Object.freeze(['instance:update']),
  sessionVersion: 3, instanceScopes: Object.freeze({ 12: 'read-write' }), requestId: 'approval-test',
}));
const mkTool = (name: string): AnyAgentTool => ({ name, description: 'test', parameters: { type: 'object', properties: {} }, handler: async () => ({ success: true }) });
const tool = mkTool('slide_update_db_config'), checkStatusTool = mkTool('slide_check_status');
const resource: ToolPolicyResource = { type: 'instance', instanceId: 12 };
const future = () => new Date(Date.now() + 60_000);
const rowOf = (overrides: Record<string, unknown> = {}) => ({
  binding_hash: 'c'.repeat(64), status: 'approved', scope: 'once', session_key: null,
  risk_level: 'high', used_count: 0, max_uses: 1, expires_at: future(), ...overrides,
});

function submitStore(executor: { execute(sql: string, values?: unknown[]): Promise<any> }) {
  const connection = {
    execute: vi.fn(async (sql: string, values?: unknown[]) => {
      if (sql.includes('GET_LOCK')) return [[{ acquired: 1 }]];
      if (sql.includes('RELEASE_LOCK')) return [[{ released: 1 }]];
      return executor.execute(sql, values);
    }),
    release: vi.fn(), destroy: vi.fn(),
  };
  return { ...executor, getConnection: async () => connection, connection };
}

describe('persistent Agent tool approvals', () => {
  it('binds approval to canonical args/resource/actor and reuses on-risk approvals across arg changes', () => {
    const left = buildApprovalBinding('test-hmac-key', actor, tool, { password: 'secret', instance_id: 12 }, resource);
    const right = buildApprovalBinding('test-hmac-key', actor, tool, { instance_id: 12, password: 'secret' }, resource);
    const changed = buildApprovalBinding('test-hmac-key', actor, tool, { instance_id: 13, password: 'secret' }, resource);
    expect(left.bindingHash).toBe(right.bindingHash); expect(left.bindingHash).not.toBe(changed.bindingHash);
    expect(left.redactedArgs).toMatchObject({ password: '[REDACTED]' });
    expect(left.policySnapshot).toMatchObject({ actorId: 7, sessionVersion: 3, toolName: tool.name });

    const basic = buildApprovalBinding('test-hmac-key', actor, checkStatusTool, { include_details: true }, { type: 'none' });
    const expanded = buildApprovalBinding('test-hmac-key', actor, checkStatusTool, { include_details: true, test_db_connections: true, test_llm: true }, { type: 'none' });
    expect(expanded.bindingHash).toBe(basic.bindingHash);
    expect(expanded.redactedArgs).toMatchObject({ test_db_connections: true, test_llm: true });
  });

  it('consumes once atomically, enforces session/binding on reusable windows, and reports distinct failure codes', async () => {
    const hA = 'a'.repeat(64); let available = true;
    const sOnce = new AgentToolApprovalService(() => ({ execute: async (sql: string, values: unknown[]) => {
      if (sql.includes('SELECT binding_hash')) return [[rowOf({ binding_hash: hA, status: available ? 'approved' : 'consumed', used_count: available ? 0 : 1 })]] as [unknown];
      const ok = available && values[0] === hA ? 1 : 0; if (ok) available = false; return [{ affectedRows: ok }] as [unknown];
    } }) as any, 'test-hmac-key');
    await expect(sOnce.consumeApproved('42', hA, 7)).resolves.toBe(true);
    await expect(sOnce.consumeApproved('42', hA, 7)).resolves.toBe(false);

    const hB = 'b'.repeat(64); let usedCount = 1; const updVals: unknown[][] = [];
    const sWin = new AgentToolApprovalService(() => ({ execute: async (sql: string, values?: unknown[]) => {
      if (sql.includes('UPDATE agent_tool_approvals') && sql.includes('used_count')) {
        updVals.push(values ?? []);
        const ok = values?.includes('session-1') && values?.includes(hB);
        if (ok) usedCount += 1;
        return [{ affectedRows: ok ? 1 : 0 }] as [unknown];
      }
      return [[rowOf({ binding_hash: hB, scope: 'window', session_key: 'session-1', risk_level: 'medium', used_count: usedCount, max_uses: 5 })]] as [unknown];
    } }) as any, 'test-hmac-key');
    await expect(sWin.consumeApproved('42', hB, 7, { sessionKey: 'session-1', riskLevel: 'medium' })).resolves.toBe(true);
    await expect(sWin.consumeApproved('42', hB, 7, { sessionKey: 'other-session', riskLevel: 'medium' })).resolves.toBe(false);
    await expect(sWin.consumeApproved('42', 'c'.repeat(64), 7, { sessionKey: 'session-1', riskLevel: 'medium' })).resolves.toBe(false);
    expect(updVals).toHaveLength(2); expect(updVals[0]).toContain(hB); expect(updVals[1]).toContain('c'.repeat(64));

    for (const [status, failure] of [['pending', 'APPROVAL_PENDING'], ['rejected', 'APPROVAL_REJECTED'], ['expired', 'APPROVAL_EXPIRED'], ['consumed', 'APPROVAL_CONSUMED']] as const) {
      const svc = new AgentToolApprovalService(() => ({ execute: async () => [[rowOf({ status, used_count: status === 'consumed' ? 1 : 0 })]] as [unknown] }) as any, 'test-hmac-key');
      await expect(svc.consumeApprovedDetailed('44', 'c'.repeat(64), 7, { riskLevel: 'high' })).resolves.toEqual({ approved: false, failure });
    }

    const hD = 'd'.repeat(64);
    for (const badRow of [
      rowOf({ binding_hash: hD, scope: 'session', session_key: 's1', max_uses: 10, tool_name: 'execute_code' }),
      rowOf({ binding_hash: hD, risk_level: 'unexpected', tool_name: 'execute_code' }),
    ]) {
      const svc = new AgentToolApprovalService(() => ({ execute: async () => [[badRow]] as [unknown] }) as any, 'test-hmac-key');
      await expect(svc.consumeApprovedDetailed('45', hD, 7, { sessionKey: 's1', riskLevel: 'high' })).resolves.toEqual({ approved: false, failure: 'INVALID_APPROVAL' });
    }
  });

  it('deduplicates pending requests, lists pending with literal limit, normalizes high-risk/mandatory scopes, and reviews batches', async () => {
    const calls: string[] = [];
    const dedupStore = submitStore({ execute: async (sql) => { calls.push(sql); if (sql.includes('SELECT id, expires_at')) return [[{ id: 42, expires_at: future() }]]; throw new Error('no insert'); } });
    await expect(new AgentToolApprovalService(() => dedupStore, 'test-hmac-key').submit(actor, tool, { instance_id: 12 }, resource, { riskLevel: 'medium', scope: 'window', sessionKey: 'session-1' })).resolves.toMatchObject({ id: '42' });
    expect(calls).toHaveLength(1); expect(dedupStore.connection.release).toHaveBeenCalledOnce();

    let pendingSql = '';
    const sPending = new AgentToolApprovalService(() => ({ execute: async (sql: string, values?: unknown[]) => { pendingSql = sql; expect(values).toBeUndefined(); return [[{ id: 42, status: 'pending' }]] as [unknown]; } }) as any, 'test-hmac-key');
    await expect(sPending.pending(2)).resolves.toEqual([{ id: 42, status: 'pending' }]); expect(pendingSql).toContain('LIMIT 2');

    let insertValues: unknown[] = [];
    const sHigh = new AgentToolApprovalService(() => submitStore({ execute: async (sql, values) => sql.includes('SELECT id, expires_at') ? [[]] : ((insertValues = values ?? []), [{ insertId: 43 }]) }), 'test-hmac-key');
    await sHigh.submit(actor, tool, { instance_id: 12 }, resource, { scope: 'window', sessionKey: 'session-1', riskLevel: 'high' });
    expect(insertValues).toContain('once'); expect(insertValues).toContain('high');

    let reviewSql = '';
    await expect(new AgentToolApprovalService(() => ({ execute: async (sql: string) => { reviewSql = sql; return [{ affectedRows: 1 }] as [unknown]; } }) as any, 'test-hmac-key').review('43', 9, 'approve', undefined, 'window')).resolves.toBe(true);
    expect(reviewSql).toContain("WHEN risk_level = 'high' THEN 'once'");

    const reviewedIds: string[] = [];
    const batchExec: any = { execute: async (sql: string, values?: unknown[]) => sql.includes('SELECT id FROM agent_tool_approvals') ? [[{ id: 41 }, { id: 42 }]] : sql.includes('UPDATE agent_tool_approvals') ? (reviewedIds.push(String(values?.at(-1))), [{ affectedRows: 1 }]) : [[]] };
    batchExec.getConnection = async () => ({ ...batchExec, release() {}, destroy() {}, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {} });
    await expect(new AgentToolApprovalService(() => batchExec, 'test-hmac-key').reviewPendingByTool('slide_check_status', 9, 'approve', undefined, 'once')).resolves.toEqual(['41', '42']);
    expect(reviewedIds).toEqual(['41', '42']);

    const mandInserted: unknown[][] = [];
    const mandStore = submitStore({ execute: async (sql, values) => sql.includes('INSERT INTO agent_tool_approvals') ? (mandInserted.push(values ?? []), [{ insertId: 91 }]) : [[]] });
    const sMand = new AgentToolApprovalService(() => mandStore, 'test-hmac-key');
    const spy = vi.spyOn(sMand, 'binding').mockReturnValue({
      bindingHash: 'e'.repeat(64), redactedArgs: { instance_id: 12 },
      policySnapshot: { actorId: 7, sessionVersion: 3, roles: ['admin'], permissions: ['instance:delete'], toolName: 'slide_delete_database_fixture', ownerOnly: false, requiredPermissions: ['instance:delete'], security: { audience: 'actor', effect: 'write', resource: 'instance', permissions: ['instance:delete'], requiredInstanceLevel: 'admin', approval: 'mandatory', network: 'internal', credentials: 'none' } },
    });
    try {
      expect((await sMand.submit(actor, mkTool('slide_delete_database_fixture'), { instance_id: 12 }, resource, { riskLevel: 'medium', scope: 'session', sessionKey: 'session-1', maxUses: 100 })).id).toBe('91');
      expect(mandInserted[0][6]).toBe('once'); expect(mandInserted[0][8]).toBe('high'); expect(mandInserted[0][9]).toBe(1);
    } finally { spy.mockRestore(); }
  });

  it.each([0, null, 'error'])('fails closed on GET_LOCK=%s and discards connection on RELEASE_LOCK=%s', async (val) => {
    const exec1 = vi.fn(async () => [{ insertId: 99 }]), st1 = submitStore({ execute: exec1 });
    st1.connection.execute.mockImplementationOnce(async () => { if (val === 'error') throw new Error('connection lost'); return [[{ acquired: val }]]; });
    await expect(new AgentToolApprovalService(() => st1, 'test-hmac-key').submit(actor, tool, {}, resource)).rejects.toThrow();
    expect(exec1).not.toHaveBeenCalled(); expect(st1.connection.destroy).toHaveBeenCalledOnce(); expect(st1.connection.release).not.toHaveBeenCalled();

    const st2 = submitStore({ execute: async () => [[{ id: 42, expires_at: new Date() }]] });
    st2.connection.execute.mockImplementation(async sql => {
      if (sql.includes('GET_LOCK')) return [[{ acquired: 1 }]];
      if (sql.includes('RELEASE_LOCK')) { if (val === 'error') throw new Error('connection lost'); return [[{ released: val }]]; }
      return [[{ id: 42, expires_at: new Date() }]];
    });
    await expect(new AgentToolApprovalService(() => st2, 'test-hmac-key').submit(actor, tool, {}, resource)).resolves.toMatchObject({ id: '42' });
    expect(st2.connection.destroy).toHaveBeenCalledOnce(); expect(st2.connection.release).not.toHaveBeenCalled();
  });

  it('refuses submit without connection pinning and releases lock on read/insert failures', async () => {
    const exec = vi.fn();
    await expect(new AgentToolApprovalService(() => ({ execute: exec }), 'test-hmac-key').submit(actor, tool, {}, resource)).rejects.toThrow('AGENT_APPROVAL_STORE_UNAVAILABLE');
    expect(exec).not.toHaveBeenCalled();
    for (const stmt of ['SELECT id, expires_at', 'INSERT INTO']) {
      const store = submitStore({ execute: async sql => { if (sql.includes(stmt)) throw new Error('storage unavailable'); return [[]]; } });
      await expect(new AgentToolApprovalService(() => store, 'test-hmac-key').submit(actor, tool, {}, resource)).rejects.toThrow('storage unavailable');
      expect(store.connection.release).toHaveBeenCalledOnce(); expect(store.connection.destroy).not.toHaveBeenCalled();
      expect(store.connection.execute.mock.calls.at(-1)?.[0]).toContain('RELEASE_LOCK');
    }
  });
});
