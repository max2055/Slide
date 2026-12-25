import { describe, expect, it, vi } from 'vitest';
import { AgentToolApprovalService } from './agent-tool-approval-service.js';

const hmacVal = 'fixture-hmac-val';

function store(failAt?: number, commitUnknown = false, rollbackFails = false) {
  let persisted: string[] = [], staged: string[] | undefined, updates = 0;
  const connection: any = {
    release: vi.fn(), destroy: vi.fn(),
    execute: vi.fn(async (sql: string, values?: unknown[]) => {
      if (sql === 'START TRANSACTION') { staged = []; return [{}]; }
      if (sql === 'ROLLBACK') { if (rollbackFails) throw new Error('rollback lost'); staged = undefined; return [{}]; }
      if (sql === 'COMMIT') { persisted.push(...(staged ?? [])); staged = undefined; if (commitUnknown) throw new Error('commit acknowledgement lost'); return [{}]; }
      if (sql.includes('SELECT id FROM')) {
        const all = [{ id: 41 }, { id: 42 }, { id: 43 }];
        if (sql.includes('AND id IN') && Array.isArray(values)) {
          const req = new Set(values.slice(1).map(String));
          return [all.filter(r => req.has(String(r.id)))];
        }
        return [all];
      }
      if (sql.includes('UPDATE agent_tool_approvals')) {
        if (++updates === failAt) throw new Error('write failed');
        (staged ?? persisted).push(String(values?.at(-1)));
        return [{ affectedRows: 1 }];
      }
      throw new Error('unexpected query');
    }),
  };
  Object.assign(connection, { beginTransaction: () => connection.execute('START TRANSACTION'), commit: () => connection.execute('COMMIT'), rollback: () => connection.execute('ROLLBACK') });
  return { connection, persisted: () => persisted, service: new AgentToolApprovalService(() => ({ ...connection, getConnection: async () => connection }) as any, hmacVal) };
}

describe('atomic batch reviews', () => {
  it.each([1, 2, 3])('rolls back all reviews on write failure at %i', async pos => {
    const t = store(pos);
    await expect(t.service.reviewPendingByTool('execute_code', 9, 'approve')).rejects.toThrow();
    expect(t.persisted()).toEqual([]); expect(t.connection.release).toHaveBeenCalledOnce();
  });

  it('handles legacy adapter isolation, commit ordering, unknown commit, failed rollback, and scoped IDs', async () => {
    const legacy = { execute: async () => [[]] as [any], release() {}, destroy() {} };
    await expect(new AgentToolApprovalService(() => ({ ...legacy, getConnection: async () => legacy }), hmacVal).reviewPendingByTool('operations_action_plan', 9, 'approve')).resolves.toEqual([]);

    const ok = store();
    await expect(ok.service.reviewPendingByTool('execute_code', 9, 'reject')).resolves.toEqual(['41', '42', '43']);
    expect(ok.persisted()).toEqual(['41', '42', '43']);
    expect(ok.connection.execute.mock.calls.at(-1)?.[0]).toBe('COMMIT');

    const unk = store(undefined, true);
    await expect(unk.service.reviewPendingByTool('execute_code', 9, 'approve')).rejects.toThrow('AGENT_APPROVAL_BATCH_REVIEW_OUTCOME_UNKNOWN');
    expect(unk.persisted()).toEqual(['41', '42', '43']);
    expect(unk.connection.execute.mock.calls.filter(([s]: [string]) => s.startsWith('UPDATE'))).toHaveLength(3);
    expect(unk.connection.destroy).toHaveBeenCalledOnce(); expect(unk.connection.release).not.toHaveBeenCalled();

    const rb = store(2, false, true);
    await expect(rb.service.reviewPendingByTool('execute_code', 9, 'approve')).rejects.toThrow();
    expect(rb.connection.destroy).toHaveBeenCalledOnce(); expect(rb.connection.release).not.toHaveBeenCalled();

    const scoped = store();
    await expect(scoped.service.reviewPendingByTool('execute_code', 9, 'approve', undefined, 'once', ['41', '42'])).resolves.toEqual(['41', '42']);
    expect(scoped.persisted()).toEqual(['41', '42']);
    const selectCall = scoped.connection.execute.mock.calls.find(([s]: [string]) => s.includes('SELECT id FROM'));
    expect(selectCall?.[0]).toContain('AND id IN (?, ?)'); expect(selectCall?.[1]).toEqual(['execute_code', '41', '42']);
  });
});
