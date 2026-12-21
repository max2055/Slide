import { describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../auth/actor-context.js';
import type { AnyAgentTool, ToolPolicyResource } from '../tools/types.js';
import { AgentToolApprovalService, buildApprovalBinding } from './agent-tool-approval-service.js';

const actor: ActorContext = Object.freeze({
  userId: 7,
  username: 'alice',
  roles: Object.freeze(['dba']),
  permissions: Object.freeze(['instance:update']),
  sessionVersion: 3,
  instanceScopes: Object.freeze({ 12: 'read-write' }),
  requestId: 'approval-test',
});

const tool: AnyAgentTool = {
  name: 'slide_update_db_config',
  description: 'test',
  parameters: { type: 'object', properties: {} },
  handler: async () => ({ success: true }),
};

const resource: ToolPolicyResource = { type: 'instance', instanceId: 12 };
const checkStatusTool: AnyAgentTool = {
  name: 'slide_check_status',
  description: 'test',
  parameters: { type: 'object', properties: {} },
  handler: async () => ({ success: true }),
};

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
  it('binds approval to canonical args, resource, actor snapshot, and operator policy', () => {
    const left = buildApprovalBinding('test-hmac-key', actor, tool, { password: 'secret', instance_id: 12 }, resource);
    const right = buildApprovalBinding('test-hmac-key', actor, tool, { instance_id: 12, password: 'secret' }, resource);
    const changed = buildApprovalBinding('test-hmac-key', actor, tool, { instance_id: 13, password: 'secret' }, resource);

    expect(left.bindingHash).toBe(right.bindingHash);
    expect(left.bindingHash).not.toBe(changed.bindingHash);
    expect(left.redactedArgs).toMatchObject({ password: '[REDACTED]' });
    expect(left.policySnapshot).toMatchObject({ actorId: 7, sessionVersion: 3, toolName: tool.name });
  });

  it('reuses an on-risk approval across argument changes for the same actor, tool, and resource', () => {
    const statusResource: ToolPolicyResource = { type: 'none' };
    const basic = buildApprovalBinding('test-hmac-key', actor, checkStatusTool, {
      include_details: true,
    }, statusResource);
    const expanded = buildApprovalBinding('test-hmac-key', actor, checkStatusTool, {
      include_details: true,
      test_db_connections: true,
      test_llm: true,
    }, statusResource);

    expect(expanded.bindingHash).toBe(basic.bindingHash);
    expect(expanded.redactedArgs).toMatchObject({ test_db_connections: true, test_llm: true });
  });

  it('atomically consumes an approved binding exactly once', async () => {
    const bindingHash = 'a'.repeat(64);
    let available = true;
    const executor = {
      execute: async (sql: string, values: unknown[]) => {
        if (sql.includes('SELECT binding_hash')) {
          return [[{
            binding_hash: bindingHash,
            status: available ? 'approved' : 'consumed',
            scope: 'once',
            session_key: null,
            risk_level: 'high',
            used_count: available ? 0 : 1,
            max_uses: 1,
            expires_at: new Date(Date.now() + 60_000),
          }]] as [unknown];
        }
        const expectedHash = values[0];
        const affectedRows = available && expectedHash === bindingHash ? 1 : 0;
        if (affectedRows) available = false;
        return [{ affectedRows }] as [unknown];
      },
    };
    const service = new AgentToolApprovalService(() => executor as any, 'test-hmac-key');

    await expect(service.consumeApproved('42', bindingHash, 7)).resolves.toBe(true);
    await expect(service.consumeApproved('42', bindingHash, 7)).resolves.toBe(false);
  });

  it('deduplicates a repeated pending request for the same binding', async () => {
    const calls: Array<{ sql: string; values?: unknown[] }> = [];
    const executor = {
      execute: async (sql: string, values?: unknown[]) => {
        calls.push({ sql, values });
        if (sql.includes('SELECT id, expires_at')) return [[{ id: 42, expires_at: new Date(Date.now() + 60_000) }]];
        throw new Error('INSERT should not run when a pending request exists');
      },
    };
    const store = submitStore(executor);
    const service = new AgentToolApprovalService(() => store, 'test-hmac-key');

    await expect(service.submit(actor, tool, { instance_id: 12 }, resource, { riskLevel: 'medium', scope: 'window', sessionKey: 'session-1' })).resolves.toMatchObject({ id: '42' });
    expect(calls).toHaveLength(1);
    expect(store.connection.release).toHaveBeenCalledOnce();
  });

  it('loads pending approvals with a MySQL-compatible literal limit', async () => {
    let query = '';
    const executor = {
      execute: async (sql: string, values?: unknown[]) => {
        query = sql;
        expect(values).toBeUndefined();
        return [[{ id: 42, status: 'pending' }]] as [unknown];
      },
    };
    const service = new AgentToolApprovalService(() => executor as any, 'test-hmac-key');

    await expect(service.pending(2)).resolves.toEqual([{ id: 42, status: 'pending' }]);
    expect(query).toContain('LIMIT 2');
  });

  it('allows a reviewed window approval to be reused only in its session and risk ceiling', async () => {
    const executor = {
      execute: async (sql: string, values?: unknown[]) => {
        if (sql.includes('UPDATE agent_tool_approvals') && sql.includes('used_count')) {
          return [{ affectedRows: values?.includes('session-1') ? 1 : 0 }] as [unknown];
        }
        return [[{ scope: 'window', session_key: 'session-1', risk_level: 'medium', used_count: 1, max_uses: 5, status: 'approved', expires_at: new Date(Date.now() + 60_000) }]] as [unknown];
      },
    };
    const service = new AgentToolApprovalService(() => executor as any, 'test-hmac-key');

    await expect(service.consumeApproved('42', 'b'.repeat(64), 7, {
      sessionKey: 'session-1',
      riskLevel: 'medium',
    })).resolves.toBe(true);
    await expect(service.consumeApproved('42', 'b'.repeat(64), 7, {
      sessionKey: 'other-session',
      riskLevel: 'medium',
    })).resolves.toBe(false);
  });

  it('keeps a reusable approval bound to the reviewed arguments after first use', async () => {
    const approvedBinding = 'b'.repeat(64);
    let usedCount = 1;
    const updateValues: unknown[][] = [];
    const executor = {
      execute: async (sql: string, values?: unknown[]) => {
        if (sql.includes('UPDATE agent_tool_approvals') && sql.includes('used_count')) {
          updateValues.push(values ?? []);
          const matchesBinding = values?.includes(approvedBinding);
          if (matchesBinding) usedCount += 1;
          return [{ affectedRows: matchesBinding ? 1 : 0 }] as [unknown];
        }
        return [[{
          binding_hash: approvedBinding,
          scope: 'window',
          session_key: 'session-1',
          risk_level: 'medium',
          used_count: usedCount,
          max_uses: 5,
          status: 'approved',
          expires_at: new Date(Date.now() + 60_000),
        }]] as [unknown];
      },
    };
    const service = new AgentToolApprovalService(() => executor as any, 'test-hmac-key');

    await expect(service.consumeApproved('42', approvedBinding, 7, {
      sessionKey: 'session-1',
      riskLevel: 'medium',
    })).resolves.toBe(true);
    await expect(service.consumeApproved('42', 'c'.repeat(64), 7, {
      sessionKey: 'session-1',
      riskLevel: 'medium',
    })).resolves.toBe(false);
    expect(updateValues).toHaveLength(2);
    expect(updateValues[0]).toContain(approvedBinding);
    expect(updateValues[1]).toContain('c'.repeat(64));
  });

  it('normalizes high-risk requests to one-time scope even when a caller asks for a window', async () => {
    let insertValues: unknown[] = [];
    const executor = {
      execute: async (sql: string, values?: unknown[]) => {
        if (sql.includes('SELECT id, expires_at')) return [[]] as [unknown];
        insertValues = values ?? [];
        return [{ insertId: 43 }] as [unknown];
      },
    };
    const service = new AgentToolApprovalService(() => submitStore(executor), 'test-hmac-key');

    await service.submit(actor, tool, { instance_id: 12 }, resource, {
      scope: 'window', sessionKey: 'session-1', riskLevel: 'high',
    });

    expect(insertValues).toContain('once');
    expect(insertValues).toContain('high');
  });

  it.each([0, null, 'error'])('fails closed when lock acquisition returns %s', async acquired => {
    const execute = vi.fn(async () => [{ insertId: 99 }]);
    const store = submitStore({ execute });
    store.connection.execute.mockImplementationOnce(async () => {
      if (acquired === 'error') throw new Error('connection lost');
      return [[{ acquired }]];
    });
    const service = new AgentToolApprovalService(() => store, 'test-hmac-key');
    await expect(service.submit(actor, tool, {}, resource)).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
    expect(store.connection.destroy).toHaveBeenCalledOnce();
    expect(store.connection.release).not.toHaveBeenCalled();
  });

  it('refuses submit on an executor that cannot pin a connection', async () => {
    const execute = vi.fn();
    const service = new AgentToolApprovalService(() => ({ execute }), 'test-hmac-key');
    await expect(service.submit(actor, tool, {}, resource)).rejects.toThrow('AGENT_APPROVAL_STORE_UNAVAILABLE');
    expect(execute).not.toHaveBeenCalled();
  });

  it('releases the lock when the pending read or insert fails', async () => {
    for (const failingStatement of ['SELECT id, expires_at', 'INSERT INTO']) {
      const store = submitStore({ execute: async sql => {
        if (sql.includes(failingStatement)) throw new Error('storage unavailable');
        return [[]];
      } });
      const service = new AgentToolApprovalService(() => store, 'test-hmac-key');
      await expect(service.submit(actor, tool, {}, resource)).rejects.toThrow('storage unavailable');
      expect(store.connection.release).toHaveBeenCalledOnce();
      expect(store.connection.destroy).not.toHaveBeenCalled();
      expect(store.connection.execute.mock.calls.at(-1)?.[0]).toContain('RELEASE_LOCK');
    }
  });

  it.each([0, null, 'error'])('discards the connection when lock release returns %s', async released => {
    const store = submitStore({ execute: async () => [[{ id: 42, expires_at: new Date() }]] });
    store.connection.execute.mockImplementation(async sql => {
      if (sql.includes('GET_LOCK')) return [[{ acquired: 1 }]];
      if (sql.includes('RELEASE_LOCK')) {
        if (released === 'error') throw new Error('connection lost');
        return [[{ released }]];
      }
      return [[{ id: 42, expires_at: new Date() }]];
    });
    const service = new AgentToolApprovalService(() => store, 'test-hmac-key');
    await expect(service.submit(actor, tool, {}, resource)).resolves.toMatchObject({ id: '42' });
    expect(store.connection.destroy).toHaveBeenCalledOnce();
    expect(store.connection.release).not.toHaveBeenCalled();
  });

  it('keeps high-risk review one-time regardless of a requested reusable scope', async () => {
    let updateSql = '';
    const executor = {
      execute: async (sql: string) => {
        updateSql = sql;
        return [{ affectedRows: 1 }] as [unknown];
      },
    };
    const service = new AgentToolApprovalService(() => executor as any, 'test-hmac-key');

    await expect(service.review('43', 9, 'approve', undefined, 'window')).resolves.toBe(true);
    expect(updateSql).toContain("WHEN risk_level = 'high' THEN 'once'");
  });

  it('reports a pending approval distinctly from an invalid approval id', async () => {
    const executor = {
      execute: async () => [[{
        binding_hash: 'c'.repeat(64), status: 'pending', scope: 'once', session_key: null,
        risk_level: 'high', used_count: 0, max_uses: 1, expires_at: new Date(Date.now() + 60_000),
      }]] as [unknown],
    };
    const service = new AgentToolApprovalService(() => executor as any, 'test-hmac-key');

    await expect(service.consumeApprovedDetailed('44', 'c'.repeat(64), 7, { riskLevel: 'high' }))
      .resolves.toEqual({ approved: false, failure: 'APPROVAL_PENDING' });
  });

  it.each([
    ['rejected', 'APPROVAL_REJECTED'],
    ['expired', 'APPROVAL_EXPIRED'],
    ['consumed', 'APPROVAL_CONSUMED'],
  ] as const)('reports a %s approval with a distinct reason code', async (status, failure) => {
    const executor = {
      execute: async () => [[{
        binding_hash: 'c'.repeat(64), status, scope: 'once', session_key: null,
        risk_level: 'high', used_count: status === 'consumed' ? 1 : 0, max_uses: 1,
        expires_at: new Date(Date.now() + 60_000),
      }]] as [unknown],
    };
    const service = new AgentToolApprovalService(() => executor as any, 'test-hmac-key');

    await expect(service.consumeApprovedDetailed('44', 'c'.repeat(64), 7))
      .resolves.toEqual({ approved: false, failure });
  });

  it('reviews all pending requests for one tool in a single batch', async () => {
    const reviewedIds: string[] = [];
    const executor = {
      execute: async (sql: string, values?: unknown[]) => {
        if (sql.includes('SELECT id FROM agent_tool_approvals')) return [[{ id: 41 }, { id: 42 }]] as [unknown];
        if (sql.includes('UPDATE agent_tool_approvals')) {
          reviewedIds.push(String(values?.at(-1)));
          return [{ affectedRows: 1 }] as [unknown];
        }
        return [[]] as [unknown];
      },
    };
    Object.assign(executor, { getConnection: async () => ({ ...executor, release() {}, destroy() {}, async beginTransaction() {}, async commit() {}, async rollback() {} }) });
    const service = new AgentToolApprovalService(() => executor as any, 'test-hmac-key');

    await expect(service.reviewPendingByTool('slide_check_status', 9, 'approve', undefined, 'once'))
      .resolves.toEqual(['41', '42']);
    expect(reviewedIds).toEqual(['41', '42']);
  });

  it('clamps mandatory tool submissions to high/once/1 regardless of caller options', async () => {
    const inserted: unknown[][] = [];
    const executor = {
      execute: async (sql: string, values?: unknown[]) => {
        if (sql.includes('GET_LOCK')) return [[{ acquired: 1 }]] as [unknown];
        if (sql.includes('RELEASE_LOCK')) return [[{ released: 1 }]] as [unknown];
        if (sql.includes('INSERT INTO agent_tool_approvals')) {
          inserted.push(values ?? []);
          return [{ insertId: 91 }] as [unknown];
        }
        return [[]] as [unknown];
      },
    };
    Object.assign(executor, { getConnection: async () => ({ ...executor, release() {}, destroy() {} }) });
    const service = new AgentToolApprovalService(() => executor as any, 'test-hmac-key');
    const bindingSpy = vi.spyOn(service, 'binding').mockReturnValue({
      bindingHash: 'e'.repeat(64),
      redactedArgs: { instance_id: 12 },
      policySnapshot: {
        actorId: 7,
        sessionVersion: 3,
        roles: ['admin'],
        permissions: ['instance:delete'],
        toolName: 'slide_delete_database_fixture',
        ownerOnly: false,
        requiredPermissions: ['instance:delete'],
        security: {
          audience: 'actor',
          effect: 'write',
          resource: 'instance',
          permissions: ['instance:delete'],
          requiredInstanceLevel: 'admin',
          approval: 'mandatory',
          network: 'internal',
          credentials: 'none',
        },
      },
    });
    try {
      const created = await service.submit(
        actor,
        { ...tool, name: 'slide_delete_database_fixture' },
        { instance_id: 12 },
        resource,
        { riskLevel: 'medium', scope: 'session', sessionKey: 'session-1', maxUses: 100 },
      );
      expect(created.id).toBe('91');
      expect(inserted).toHaveLength(1);
      // VALUES (tool_name, requester_id, binding_hash, args_redacted, resource_json, policy_snapshot,
      //         'pending', scope, session_key, risk_level, max_uses, 0, expires_at)
      expect(inserted[0][6]).toBe('once');
      expect(inserted[0][8]).toBe('high');
      expect(inserted[0][9]).toBe(1);
    } finally {
      bindingSpy.mockRestore();
    }
  });

  it('rejects non-once rows or unknown risk_level for high-risk approval consumption', async () => {
    const bindingHash = 'd'.repeat(64);
    for (const row of [
      { binding_hash: bindingHash, status: 'approved', scope: 'session', session_key: 's1', risk_level: 'high', used_count: 0, max_uses: 10, expires_at: new Date(Date.now() + 60_000), tool_name: 'execute_code' },
      { binding_hash: bindingHash, status: 'approved', scope: 'once', session_key: null, risk_level: 'unexpected', used_count: 0, max_uses: 1, expires_at: new Date(Date.now() + 60_000), tool_name: 'execute_code' },
    ]) {
      const executor = { execute: async () => [[row]] as [unknown] };
      const service = new AgentToolApprovalService(() => executor as any, 'test-hmac-key');
      await expect(service.consumeApprovedDetailed('45', bindingHash, 7, { sessionKey: 's1', riskLevel: 'high' }))
        .resolves.toEqual({ approved: false, failure: 'INVALID_APPROVAL' });
    }
  });
});
