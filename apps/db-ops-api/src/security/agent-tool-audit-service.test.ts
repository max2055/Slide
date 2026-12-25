import { describe, expect, it } from 'vitest';
import type { ActorContext } from '../auth/actor-context.js';
import type { PolicyDecision } from '../tools/types.js';
import { AgentToolAuditService } from './agent-tool-audit-service.js';

const actor: ActorContext = {
  userId: 7, username: 'alice', roles: ['dba'], permissions: ['instance:update'],
  sessionVersion: 1, instanceScopes: { 12: 'read-write' }, requestId: 'audit-test',
};

const decision: PolicyDecision = {
  allow: true, reasonCode: 'ALLOW', actor: { userId: 7, username: 'alice', roles: ['dba'] },
  tool: 'slide_update_db_config', resource: { type: 'instance', instanceId: 12 }, requestId: 'audit-test',
};

function makeService(respond?: (sql: string, values: unknown[]) => unknown) {
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  const service = new AgentToolAuditService(() => ({
    execute: async (sql: string, values: unknown[] = []) => {
      calls.push({ sql, values });
      return [respond ? respond(sql, values) : (sql.startsWith('INSERT') ? { insertId: 1 } : []), undefined];
    },
  }) as any);
  return { service, calls };
}

describe('Agent tool audit persistence', () => {
  it('records a single discovery catalog without definitions, arguments, or an invocation pair', async () => {
    const { service, calls } = makeService();
    await service.recordDiscovery(actor, 'slide-db-ops', ['z_tool', 'a_tool', 'z_tool']);
    expect(calls[0].sql).toContain("'discovery'");
    expect(calls[0].sql).not.toContain('invocation_id');
    expect(calls[0].values).toEqual([7, 'slide-db-ops', 'audit-test', '{"actorSessionVersion":1}', '{"toolNames":["a_tool","z_tool"]}']);

    await service.list({ phase: 'discovery', toolName: 'a_tool' });
    expect(calls[1].sql).toContain("JSON_CONTAINS(a.result_redacted, JSON_QUOTE(?), '$.toolNames')");
    expect(calls[1].values).toEqual(['a_tool', 'a_tool', 'discovery']);
  });

  it('persists redacted inputs and outputs', async () => {
    const { service, calls } = makeService();
    await service.record({
      phase: 'result', actor, decision,
      args: { instance_id: 12, password: 'plain-text' },
      result: { success: false, details: { apiToken: 'secret-token' } },
    });
    const values = calls[0].values;
    expect(String(values[9])).not.toContain('plain-text');
    expect(String(values[10])).not.toContain('secret-token');
    expect(String(values[9])).toContain('[REDACTED]');
  });

  it('returns cursor-paginated summaries and redacted detail', async () => {
    const row = {
      id: 9, phase: 'result', actor_id: 7, actor_username: 'alice', agent_id: 'slide-db-ops',
      request_id: 'req-9', tool_name: 'slide_update_db_config', allowed: 1, reason_code: 'ALLOW',
      resource_json: '{"type":"instance","instanceId":12}', policy_snapshot: '{"agentPolicy":{"version":2}}',
      args_redacted: '{"password":"[REDACTED]"}', result_redacted: '{"success":true}',
      approval_id: null, created_at: '2026-01-01T00:00:00.000Z',
    };
    const { service, calls } = makeService((sql) => (sql.includes('a.*') ? [row] : [row, { ...row, id: 8 }]));

    const page = await service.list({ agentId: 'slide-db-ops', allowed: true, limit: 1 });
    expect(page.records).toHaveLength(1);
    expect(page.nextCursor).toBe(9);
    expect(page.records[0]).not.toHaveProperty('args');
    expect(page.records[0]).not.toHaveProperty('relatedRecordId');
    expect(calls[0].sql).toContain('a.agent_id = ?');
    expect(calls[0].values).toEqual(['slide-db-ops', true]);
    expect(calls[0].sql).toContain('LIMIT 2');

    expect(await service.detail(9)).toMatchObject({ id: 9, relatedRecordId: null, args: { password: '[REDACTED]' }, result: { success: true } });
  });

  it('never persists execute_code source, supporting content, or raw output', async () => {
    const { service, calls } = makeService();
    await service.record({
      phase: 'result', actor, decision: { ...decision, tool: 'execute_code', resource: { type: 'none' } },
      args: { runtime: 'node', code: 'const auditSecret = "source-secret"', timeoutMs: 2000, files: [{ path: 'input.txt', content: 'file-secret' }], approvalId: '42' },
      result: { success: true, data: { jobId: 'job-1', exitCode: 0, timedOut: false, outputTruncated: false, stdout: 'stdout-secret', stderr: 'stderr-secret' } },
    });
    const values = calls[0].values;
    const stored = `${values[9]} ${values[10]}`;
    for (const forbidden of ['source-secret', 'file-secret', 'stdout-secret', 'stderr-secret']) expect(stored).not.toContain(forbidden);
    expect(JSON.parse(String(values[9]))).toEqual({ runtime: 'node', codeBytes: 35, fileCount: 1, filesBytes: 11, timeoutMs: 2000 });
    expect(JSON.parse(String(values[10]))).toEqual({
      success: true, data: { jobId: 'job-1', exitCode: 0, timedOut: false, outputTruncated: false, stdoutBytes: 13, stderrBytes: 13 },
    });
  });

  it('persists execute_code risk classification in the policy snapshot', async () => {
    const { service, calls } = makeService();
    await service.record({
      phase: 'decision', actor,
      decision: { ...decision, tool: 'execute_code', resource: { type: 'none' }, riskLevel: 'medium', approvalScope: 'window' },
      args: { runtime: 'shell', code: 'echo report > report.txt' },
    });
    expect(JSON.parse(String(calls[0].values[8]))).toMatchObject({ riskLevel: 'medium', approvalScope: 'window' });
  });

  it('writes summary-only audit records for direct-connect SQL, DB diagnostic, and SSH tools without persisting raw rows or stdout', async () => {
    const { service, calls } = makeService();
    const instRes = { type: 'instance' as const, instanceId: 12 };
    const srvRes = { type: 'server' as const, serverId: 7 };
    const records: Array<[Parameters<typeof service.record>[0]]> = [
      [{ phase: 'result', actor, decision: { ...decision, tool: 'execute_sql_readonly', resource: instRes },
        args: { instance_id: 12, sql: "SELECT * FROM users WHERE token='sql-arg-secret'", maxRows: 50, timeoutMs: 10000 },
        result: { success: true, status: 'success', data: { instanceId: 12, dbType: 'mysql', columns: ['id', 'email'], rows: [{ id: 1, email: 'sensitive-row-payload@example.com' }], rowCount: 1, truncated: false, budgetTruncated: false, omittedRows: 0, durationMs: 15 } } }],
      [{ phase: 'result', actor, decision: { ...decision, tool: 'slide_explain_sql', resource: instRes },
        args: { instance_id: 12, sql: 'SELECT * FROM orders' },
        result: { success: true, data: { instanceId: 12, dbType: 'postgresql', plan: { Plan: { Filter: 'explain-secret-literal' } }, planBytes: 256, planTruncated: false, durationMs: 9 } } }],
      [{ phase: 'result', actor, decision: { ...decision, tool: 'slide_get_schema_objects', resource: instRes },
        args: { instance_id: 12, database: 'app', limit: 20, offset: 0 },
        result: { success: true, data: { instanceId: 12, total: 1, totalSchemas: 1, hasMore: false, truncated: false, columnsOmitted: false, durationMs: 12, items: [{ schema: 'app', table: 'secret_table_detail', columnCount: 2, columns: [{ name: 'col_secret', type: 'text', nullable: true }] }] } } }],
      [{ phase: 'result', actor, decision: { ...decision, tool: 'collect_server_diagnostics', resource: srvRes },
        args: { serverId: 7, section: 'systemLogs', maxRows: 20 },
        result: { success: true, data: { serverId: 7, osType: 'ubuntu', quality: 'good', truncated: false, budgetTruncated: false, sections: { systemLogs: { items: [{ message: 'raw-journal-line-must-not-persist' }] } }, sectionCounts: { systemLogs: 1 }, gaps: [], durationMs: 88 } } }],
      [{ phase: 'result', actor, decision: { ...decision, tool: 'execute_ssh_readonly', resource: srvRes },
        args: { serverId: 7, preset: 'journalctl_tail', unit: 'nginx.service', lines: 20 },
        result: { success: true, status: 'warning', data: { serverId: 7, preset: 'journalctl_tail', exitCode: 0, signal: null, stdout: 'raw-ssh-stdout-must-not-persist', stderr: 'raw-ssh-stderr-must-not-persist', stdoutBytes: 31, stderrBytes: 31, outputTruncated: false, durationMs: 44 } } }],
      [{ phase: 'decision', actor, decision: { ...decision, tool: 'execute_ssh_readonly', resource: srvRes },
        args: { serverId: 7, preset: `Authorization: Bearer audit-leaked-secret ${'A'.repeat(2000)}`, sort: 'secret-sort-leak', priority: 'secret-priority-leak' } }],
      [{ phase: 'decision', actor, decision: { ...decision, tool: 'collect_server_diagnostics', resource: srvRes }, args: { serverId: 7, section: 'secret-section-leak' } }],
      [{ phase: 'decision', actor, decision: { ...decision, tool: 'slide_get_schema_objects', resource: instRes }, args: { instance_id: 12, objectType: 'secret-objtype-leak' } }],
    ];
    for (const [entry] of records) await service.record(entry);

    const captured = calls.map((c) => ({ args: String(c.values[9]), result: String(c.values[10]) }));
    const combined = captured.slice(0, 5).map((c) => `${c.args} ${c.result}`).join('\n');
    for (const s of ['sql-arg-secret', 'sensitive-row-payload@example.com', 'explain-secret-literal', 'col_secret', 'raw-journal-line-must-not-persist', 'raw-ssh-stdout-must-not-persist', 'raw-ssh-stderr-must-not-persist']) {
      expect(combined).not.toContain(s);
    }
    expect(JSON.parse(captured[0].result)).toEqual({
      success: true, status: 'success',
      data: { instanceId: 12, dbType: 'mysql', rowCount: 1, columnCount: 2, truncated: false, budgetTruncated: false, omittedRows: 0, durationMs: 15 },
    });
    expect(JSON.parse(captured[4].result)).toEqual({
      success: true, status: 'warning',
      data: { serverId: 7, preset: 'journalctl_tail', exitCode: 0, signal: null, outputTruncated: false, stdoutBytes: 31, stderrBytes: 31, durationMs: 44 },
    });
    const decisionArgs = captured.slice(5).map((c) => c.args).join('\n');
    for (const s of ['audit-leaked-secret', 'secret-sort-leak', 'secret-priority-leak', 'secret-section-leak', 'secret-objtype-leak']) {
      expect(decisionArgs).not.toContain(s);
    }
    expect(JSON.parse(captured[5].args)).toMatchObject({ preset: 'invalid', sort: 'invalid', priority: 'invalid' });
    expect(JSON.parse(captured[6].args)).toMatchObject({ section: 'invalid' });
    expect(JSON.parse(captured[7].args)).toMatchObject({ objectType: 'invalid' });
  });
});
