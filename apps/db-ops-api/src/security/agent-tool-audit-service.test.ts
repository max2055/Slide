import { describe, expect, it } from 'vitest';
import type { ActorContext } from '../auth/actor-context.js';
import type { PolicyDecision } from '../tools/types.js';
import { AgentToolAuditService } from './agent-tool-audit-service.js';

const actor: ActorContext = {
  userId: 7, username: 'alice', roles: ['dba'], permissions: ['instance:update'],
  sessionVersion: 1, instanceScopes: { 12: 'read-write' }, requestId: 'audit-test',
};

const decision: PolicyDecision = {
  allow: true,
  reasonCode: 'ALLOW',
  actor: { userId: 7, username: 'alice', roles: ['dba'] },
  tool: 'slide_update_db_config',
  resource: { type: 'instance', instanceId: 12 },
  requestId: 'audit-test',
};

describe('Agent tool audit persistence', () => {
  it('records a single discovery catalog without definitions, arguments, or an invocation pair', async () => {
    const calls: Array<{ sql: string; values: unknown[] }> = [];
    const service = new AgentToolAuditService(() => ({ execute: async (sql, values = []) => {
      calls.push({ sql, values });
      return [sql.startsWith('INSERT') ? { insertId: 1 } : [], undefined];
    } }));

    await service.recordDiscovery(actor, 'slide-db-ops', ['z_tool', 'a_tool', 'z_tool']);
    expect(calls[0].sql).toContain("'discovery'");
    expect(calls[0].sql).not.toContain('invocation_id');
    expect(calls[0].values).toEqual([7, 'slide-db-ops', 'audit-test', '{"actorSessionVersion":1}', '{"toolNames":["a_tool","z_tool"]}']);

    await service.list({ phase: 'discovery', toolName: 'a_tool' });
    expect(calls[1].sql).toContain("JSON_CONTAINS(a.result_redacted, JSON_QUOTE(?), '$.toolNames')");
    expect(calls[1].values).toEqual(['a_tool', 'a_tool', 'discovery']);
  });

  it('persists redacted inputs and outputs', async () => {
    let values: unknown[] = [];
    const service = new AgentToolAuditService(() => ({
      execute: async (_sql: string, input: unknown[]) => {
        values = input;
        return [{ insertId: 1 }];
      },
    } as any));

    await service.record({
      phase: 'result',
      actor,
      decision,
      args: { instance_id: 12, password: 'plain-text' },
      result: { success: false, details: { apiToken: 'secret-token' } },
    });

    expect(String(values[9])).not.toContain('plain-text');
    expect(String(values[10])).not.toContain('secret-token');
    expect(String(values[9])).toContain('[REDACTED]');
  });

  it('returns cursor-paginated summaries and redacted detail', async () => {
    const calls: Array<{ sql: string; values: unknown[] }> = [];
    const row = {
      id: 9, phase: 'result', actor_id: 7, actor_username: 'alice', agent_id: 'slide-db-ops',
      request_id: 'req-9', tool_name: 'slide_update_db_config', allowed: 1, reason_code: 'ALLOW',
      resource_json: '{"type":"instance","instanceId":12}', policy_snapshot: '{"agentPolicy":{"version":2}}',
      args_redacted: '{"password":"[REDACTED]"}', result_redacted: '{"success":true}',
      approval_id: null, created_at: '2026-01-01T00:00:00.000Z',
    };
    const service = new AgentToolAuditService(() => ({
      execute: async (sql: string, values: unknown[]) => {
        calls.push({ sql, values });
        return [sql.includes('a.*') ? [row] : [row, { ...row, id: 8 }]];
      },
    } as any));

    const page = await service.list({ agentId: 'slide-db-ops', allowed: true, limit: 1 });
    expect(page.records).toHaveLength(1);
    expect(page.nextCursor).toBe(9);
    expect(page.records[0]).not.toHaveProperty('args');
    expect(page.records[0]).not.toHaveProperty('relatedRecordId');
    expect(calls[0].sql).toContain('a.agent_id = ?');
    expect(calls[0].values).toEqual(['slide-db-ops', true]);
    expect(calls[0].sql).toContain('LIMIT 2');

    const detail = await service.detail(9);
    expect(detail).toMatchObject({ id: 9, relatedRecordId: null, args: { password: '[REDACTED]' }, result: { success: true } });
  });

  it('never persists execute_code source, supporting content, or raw output', async () => {
    let values: unknown[] = [];
    const service = new AgentToolAuditService(() => ({
      execute: async (_sql: string, input: unknown[]) => {
        values = input;
        return [{ insertId: 1 }];
      },
    } as any));

    await service.record({
      phase: 'result',
      actor,
      decision: { ...decision, tool: 'execute_code', resource: { type: 'none' } },
      args: {
        runtime: 'node', code: 'const auditSecret = "source-secret"', timeoutMs: 2000,
        files: [{ path: 'input.txt', content: 'file-secret' }], approvalId: '42',
      },
      result: {
        success: true,
        data: {
          jobId: 'job-1', exitCode: 0, timedOut: false, outputTruncated: false,
          stdout: 'stdout-secret', stderr: 'stderr-secret',
        },
      },
    });

    const stored = `${values[9]} ${values[10]}`;
    expect(stored).not.toContain('source-secret');
    expect(stored).not.toContain('file-secret');
    expect(stored).not.toContain('stdout-secret');
    expect(stored).not.toContain('stderr-secret');
    expect(JSON.parse(String(values[9]))).toEqual({
      runtime: 'node', codeBytes: 35, fileCount: 1, filesBytes: 11, timeoutMs: 2000,
    });
    expect(JSON.parse(String(values[10]))).toEqual({
      success: true,
      data: {
        jobId: 'job-1', exitCode: 0, timedOut: false, outputTruncated: false,
        stdoutBytes: 13, stderrBytes: 13,
      },
    });
  });

  it('persists execute_code risk classification in the policy snapshot', async () => {
    let values: unknown[] = [];
    const service = new AgentToolAuditService(() => ({
      execute: async (_sql: string, input: unknown[]) => {
        values = input;
        return [{ insertId: 1 }];
      },
    } as any));

    await service.record({
      phase: 'decision',
      actor,
      decision: {
        ...decision,
        tool: 'execute_code',
        resource: { type: 'none' },
        riskLevel: 'medium',
        approvalScope: 'window',
      },
      args: { runtime: 'shell', code: 'echo report > report.txt' },
    });

    expect(JSON.parse(String(values[8]))).toMatchObject({ riskLevel: 'medium', approvalScope: 'window' });
  });

  it('writes summary-only audit records for direct-connect SQL, DB diagnostic, and SSH tools without persisting raw rows or stdout', async () => {
    const captured: Array<{ tool: string; args: string; result: string }> = [];
    const service = new AgentToolAuditService(() => ({
      execute: async (_sql: string, input: unknown[]) => {
        captured.push({ tool: String(input[4]), args: String(input[9]), result: String(input[10]) });
        return [{ insertId: 1 }];
      },
    } as any));

    await service.record({
      phase: 'result',
      actor,
      decision: { ...decision, tool: 'execute_sql_readonly', resource: { type: 'instance', instanceId: 12 } },
      args: { instance_id: 12, sql: "SELECT * FROM users WHERE token='sql-arg-secret'", maxRows: 50, timeoutMs: 10000 },
      result: {
        success: true,
        status: 'success',
        data: {
          instanceId: 12,
          dbType: 'mysql',
          columns: ['id', 'email'],
          rows: [{ id: 1, email: 'sensitive-row-payload@example.com' }],
          rowCount: 1,
          truncated: false,
          budgetTruncated: false,
          omittedRows: 0,
          durationMs: 15,
        },
      },
    });

    await service.record({
      phase: 'result',
      actor,
      decision: { ...decision, tool: 'slide_explain_sql', resource: { type: 'instance', instanceId: 12 } },
      args: { instance_id: 12, sql: 'SELECT * FROM orders' },
      result: {
        success: true,
        data: { instanceId: 12, dbType: 'postgresql', plan: { Plan: { Filter: 'explain-secret-literal' } }, planBytes: 256, planTruncated: false, durationMs: 9 },
      },
    });

    await service.record({
      phase: 'result',
      actor,
      decision: { ...decision, tool: 'slide_get_schema_objects', resource: { type: 'instance', instanceId: 12 } },
      args: { instance_id: 12, database: 'app', limit: 20, offset: 0 },
      result: {
        success: true,
        data: {
          instanceId: 12, total: 1, totalSchemas: 1, hasMore: false, truncated: false, columnsOmitted: false, durationMs: 12,
          items: [{ schema: 'app', table: 'secret_table_detail', columnCount: 2, columns: [{ name: 'col_secret', type: 'text', nullable: true }] }],
        },
      },
    });

    await service.record({
      phase: 'result',
      actor,
      decision: { ...decision, tool: 'collect_server_diagnostics', resource: { type: 'server', serverId: 7 } },
      args: { serverId: 7, section: 'systemLogs', maxRows: 20 },
      result: {
        success: true,
        data: {
          serverId: 7, osType: 'ubuntu', quality: 'good', truncated: false, budgetTruncated: false,
          sections: { systemLogs: { items: [{ message: 'raw-journal-line-must-not-persist' }] } },
          sectionCounts: { systemLogs: 1 }, gaps: [], durationMs: 88,
        },
      },
    });

    await service.record({
      phase: 'result',
      actor,
      decision: { ...decision, tool: 'execute_ssh_readonly', resource: { type: 'server', serverId: 7 } },
      args: { serverId: 7, preset: 'journalctl_tail', unit: 'nginx.service', lines: 20 },
      result: {
        success: true,
        status: 'warning',
        data: {
          serverId: 7, preset: 'journalctl_tail', exitCode: 0, signal: null,
          stdout: 'raw-ssh-stdout-must-not-persist', stderr: 'raw-ssh-stderr-must-not-persist',
          stdoutBytes: 31, stderrBytes: 31, outputTruncated: false, durationMs: 44,
        },
      },
    });

    const combined = captured.map((c) => `${c.args} ${c.result}`).join('\n');
    expect(combined).not.toContain('sql-arg-secret');
    expect(combined).not.toContain('sensitive-row-payload@example.com');
    expect(combined).not.toContain('explain-secret-literal');
    expect(combined).not.toContain('col_secret');
    expect(combined).not.toContain('raw-journal-line-must-not-persist');
    expect(combined).not.toContain('raw-ssh-stdout-must-not-persist');
    expect(combined).not.toContain('raw-ssh-stderr-must-not-persist');

    expect(JSON.parse(captured[0]!.result)).toEqual({
      success: true,
      status: 'success',
      data: {
        instanceId: 12, dbType: 'mysql', rowCount: 1, columnCount: 2,
        truncated: false, budgetTruncated: false, omittedRows: 0, durationMs: 15,
      },
    });
    expect(JSON.parse(captured[4]!.result)).toEqual({
      success: true,
      status: 'warning',
      data: {
        serverId: 7, preset: 'journalctl_tail', exitCode: 0, signal: null,
        outputTruncated: false, stdoutBytes: 31, stderrBytes: 31, durationMs: 44,
      },
    });

    // Decision phase with hostile/unbounded enum arguments must record 'invalid' and never leak secrets
    await service.record({
      phase: 'decision',
      actor,
      decision: { ...decision, tool: 'execute_ssh_readonly', resource: { type: 'server', serverId: 7 } },
      args: {
        serverId: 7,
        preset: `Authorization: Bearer audit-leaked-secret ${'A'.repeat(2000)}`,
        sort: 'secret-sort-leak',
        priority: 'secret-priority-leak',
      },
    });
    await service.record({
      phase: 'decision',
      actor,
      decision: { ...decision, tool: 'collect_server_diagnostics', resource: { type: 'server', serverId: 7 } },
      args: { serverId: 7, section: 'secret-section-leak' },
    });
    await service.record({
      phase: 'decision',
      actor,
      decision: { ...decision, tool: 'slide_get_schema_objects', resource: { type: 'instance', instanceId: 12 } },
      args: { instance_id: 12, objectType: 'secret-objtype-leak' },
    });
    const decisionArgs = captured.slice(5).map((c) => c.args).join('\n');
    expect(decisionArgs).not.toContain('audit-leaked-secret');
    expect(decisionArgs).not.toContain('secret-sort-leak');
    expect(decisionArgs).not.toContain('secret-priority-leak');
    expect(decisionArgs).not.toContain('secret-section-leak');
    expect(decisionArgs).not.toContain('secret-objtype-leak');
    expect(JSON.parse(captured[5]!.args)).toMatchObject({ preset: 'invalid', sort: 'invalid', priority: 'invalid' });
    expect(JSON.parse(captured[6]!.args)).toMatchObject({ section: 'invalid' });
    expect(JSON.parse(captured[7]!.args)).toMatchObject({ objectType: 'invalid' });
  });
});
