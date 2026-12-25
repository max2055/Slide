import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolRegistry } from '@slide/agent-core';
import type { ActorContext } from '../../auth/actor-context.js';
import { recordVerifiedCredential } from '../../auth/chat-credential.js';
import { ChatExecution, guardedChatTools, withChatExecution } from '../../auth/chat-execution.js';
import { instanceDatabaseService } from '../../instance-database-service.js';
import { sqlExecutor } from '../../sql-executor.js';
import { createTestActor } from '../../../tests/helpers/index.js';
import { decideToolPolicy } from '../policy.js';
import { MAX_CHAT_RESULT_BYTES } from '../tool-result-budget.js';
import { normalizeToolResult } from '../types.js';
import { createCronToolRegistry } from '../../adapter/get-agent-engine.js';
import { executeSqlReadonlyTool } from './execute_sql_readonly.js';

const adminActor = createTestActor({ userId: 5, username: 'ops-admin', roles: ['admin'], permissions: ['*'], requestId: 'req-sql-ro' });
const queryDba = createTestActor({ userId: 6, username: 'dba-ro', roles: ['dba'], permissions: ['instance:query'], instanceScopes: { 12: 'read-only' }, requestId: 'req-dba-ro' });

describe('execute_sql_readonly Agent tool', () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it('rejects credentials, service actors, unknown keys, invalid bounds, and unauthorized instances', async () => {
    const execSpy = vi.spyOn(sqlExecutor, 'executeSql');
    const serviceActor: ActorContext = { ...adminActor, principalKind: 'service' };
    expect(decideToolPolicy(serviceActor, executeSqlReadonlyTool, { instance_id: 12, sql: 'SELECT 1' })).toMatchObject({ allow: false, reasonCode: 'SERVICE_ACTOR_DENIED' });

    for (const [args, ctx, errorCode] of [
      [{ instance_id: 12, sql: 'SELECT 1', credential_ref: 'ref-1' }, { actor: adminActor }, 'PLAINTEXT_CREDENTIAL_DENIED'],
      [{ instance_id: 12, sql: 'SELECT 1', password: 'pw' }, { actor: adminActor }, 'PLAINTEXT_CREDENTIAL_DENIED'],
      [{ instance_id: 12, sql: 'SELECT 1' }, { actor: serviceActor }, 'SERVICE_ACTOR_DENIED'],
      [{ instance_id: 12, sql: 'SELECT 1', extra: true }, { actor: adminActor }, 'INVALID_ARGUMENTS'],
      [{ instance_id: 12, sql: 'SELECT 1', maxRows: 201 }, { actor: adminActor }, 'INVALID_ARGUMENTS'],
      [{ instance_id: 12, sql: 'SELECT 1', timeoutMs: 15_001 }, { actor: adminActor }, 'INVALID_ARGUMENTS'],
      [{ instance_id: 12, sql: 'SELECT 1', database: 'bad\ndb' }, { actor: adminActor }, 'INVALID_ARGUMENTS'],
      [{ instance_id: 12, sql: 'SELECT 1' }, { actor: adminActor, instanceId: 99 }, 'RESOURCE_MISMATCH'],
      [{ instance_id: 99, sql: 'SELECT 1' }, { actor: queryDba }, 'RESOURCE_FORBIDDEN'],
    ] as const) {
      expect(await executeSqlReadonlyTool.handler(args, ctx)).toMatchObject({ success: false, errorCode });
    }
    expect(execSpy).not.toHaveBeenCalled();
  });

  it('rejects unsupported legacy DB types and all non-SELECT / write / DDL / multi-statement / dangerous SQL before connecting', async () => {
    const execSpy = vi.spyOn(sqlExecutor, 'executeSql');
    const getInst = vi.spyOn(instanceDatabaseService, 'getInstanceById');
    getInst.mockResolvedValueOnce({ id: 12, name: 'legacy-mongo', db_type: 'mongodb', lifecycle_state: 'available' } as any);
    expect(await executeSqlReadonlyTool.handler({ instance_id: 12, sql: 'SELECT 1' }, { actor: adminActor })).toMatchObject({ success: false, errorCode: 'UNSUPPORTED_DATABASE_TYPE' });

    const forbidden: Array<[string, 'mysql' | 'postgresql' | 'oracle' | 'dameng', string]> = [
      ['mysql INSERT', 'mysql', "INSERT INTO users (name) VALUES ('a')"],
      ['mysql UPDATE', 'mysql', "UPDATE users SET name = 'a' WHERE id = 1"],
      ['mysql DELETE', 'mysql', 'DELETE FROM users WHERE id = 1'],
      ['mysql DROP', 'mysql', 'DROP TABLE users'],
      ['mysql ALTER', 'mysql', 'ALTER TABLE users ADD COLUMN x INT'],
      ['mysql TRUNCATE', 'mysql', 'TRUNCATE TABLE users'],
      ['mysql multi-statement', 'mysql', 'SELECT 1; DROP TABLE users'],
      ['mysql FOR UPDATE', 'mysql', 'SELECT * FROM users WHERE id = 1 FOR UPDATE'],
      ['mysql LOCK IN SHARE MODE', 'mysql', 'SELECT * FROM users WHERE id = 1 LOCK IN SHARE MODE'],
      ['mysql INTO OUTFILE', 'mysql', "SELECT * FROM users INTO OUTFILE '/tmp/out.txt'"],
      ['mysql SLEEP', 'mysql', 'SELECT SLEEP(10)'],
      ['mysql BENCHMARK', 'mysql', "SELECT BENCHMARK(1000000, MD5('a'))"],
      ['mysql LOAD_FILE', 'mysql', "SELECT LOAD_FILE('/etc/passwd')"],
      ['postgresql pg_sleep', 'postgresql', 'SELECT pg_sleep(5)'],
      ['postgresql DELETE', 'postgresql', 'DELETE FROM orders WHERE id = 1'],
      ['postgresql backslash-quote escape', 'postgresql', "SELECT 'x\\'; COMMIT; DROP TABLE users; --'"],
      ['postgresql backslash-quote pg_read_file', 'postgresql', "SELECT 'x\\' || pg_read_file(chr(47)) --'"],
      ['postgresql CR comment INTO', 'postgresql', 'SELECT id -- x\r INTO evil_table FROM users'],
      ['oracle DROP', 'oracle', 'DROP TABLE audit_log'],
      ['oracle backslash-quote UTL_HTTP', 'oracle', "SELECT 'x\\' || UTL_HTTP.REQUEST(CHR(104)) FROM DUAL --'"],
      ['dameng TRUNCATE', 'dameng', 'TRUNCATE TABLE t1'],
      ['dameng backslash-quote FOR UPDATE', 'dameng', "SELECT id FROM users WHERE name = 'x\\' FOR UPDATE --'"],
    ];
    for (const [label, dbType, sql] of forbidden) {
      getInst.mockResolvedValueOnce({ id: 12, name: 'db-12', db_type: dbType, lifecycle_state: 'available' } as any);
      expect(await executeSqlReadonlyTool.handler({ instance_id: 12, sql }, { actor: adminActor }), label).toMatchObject({ success: false, errorCode: 'SQL_READONLY_REJECTED' });
    }
    expect(execSpy).not.toHaveBeenCalled();
  });

  it('executes safe SELECT without approvalGrant, redacts secrets/cells, and enforces 16 KiB budget via row trimming', async () => {
    vi.spyOn(instanceDatabaseService, 'getInstanceById').mockResolvedValue({ id: 12, name: 'orders-mysql', db_type: 'mysql', lifecycle_state: 'available' } as any);
    const pw = 'dummy-val';
    const execSpy = vi.spyOn(sqlExecutor, 'executeSql').mockResolvedValueOnce({
      success: true, columns: ['id', 'password', 'note', 'long_text', 'blob_col'],
      rows: [{ id: 1, password: pw, note: 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9', long_text: 'x'.repeat(1200), blob_col: Buffer.from('raw-bytes') }],
      rowCount: 1, truncated: false, duration_ms: 14,
    });

    const res = await executeSqlReadonlyTool.handler({ instance_id: 12, sql: 'SELECT id, password, note, long_text, blob_col FROM accounts', maxRows: 25, timeoutMs: 5000 }, { actor: queryDba, instanceId: 12 });
    expect(execSpy).toHaveBeenCalledWith(12, 'SELECT id, password, note, long_text, blob_col FROM accounts', { userId: '6', username: 'dba-ro', ipAddress: 'agent-tool', database: undefined, timeoutMs: 5000, maxRows: 25, dialectHint: 'mysql' });
    expect(execSpy.mock.calls[0][2]).not.toHaveProperty('approvalGrant');
    expect(res).toMatchObject({ success: true, status: 'success', data: { rowCount: 1, dbType: 'mysql' } });
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain(pw);
    expect(serialized).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect((res.data as any).rows[0]).toMatchObject({ password: '[REDACTED]', note: expect.stringContaining('[REDACTED]'), long_text: expect.stringContaining('... [truncated]'), blob_col: '[binary 9 bytes]' });

    for (const sql of ['SELECT id FROM accounts LIMIT 5000000', 'SELECT id FROM accounts LIMIT 0, 500', 'SELECT id FROM t1 UNION ALL SELECT id FROM t2 LIMIT 5000000']) {
      expect(await executeSqlReadonlyTool.handler({ instance_id: 12, sql, maxRows: 50 }, { actor: queryDba, instanceId: 12 })).toMatchObject({ success: false, errorCode: 'SQL_LIMIT_EXCEEDS_MAX_ROWS' });
    }

    const protoRow: Record<string, unknown> = {};
    Object.defineProperty(protoRow, '__proto__', { value: { polluted: true }, enumerable: true });
    execSpy.mockResolvedValueOnce({ success: true, columns: ['__proto__'], rows: [protoRow], rowCount: 1, truncated: false, duration_ms: 5 });
    const protoRes = await executeSqlReadonlyTool.handler({ instance_id: 12, sql: 'SELECT 1 AS "__proto__"' }, { actor: queryDba, instanceId: 12 });
    expect(protoRes.success).toBe(true);
    expect(({} as any).polluted).toBeUndefined();
    expect(Object.getPrototypeOf((protoRes.data as any).rows[0])).toBe(Object.prototype);

    const wideRow = Object.fromEntries(Array.from({ length: 30 }, (_, c) => [`col_${c}`, 'v'.repeat(900)]));
    execSpy.mockResolvedValueOnce({ success: true, columns: Object.keys(wideRow), rows: [wideRow], rowCount: 1, truncated: false, duration_ms: 8 });
    expect(await executeSqlReadonlyTool.handler({ instance_id: 12, sql: 'SELECT * FROM super_wide_table' }, { actor: queryDba, instanceId: 12 })).toMatchObject({ success: false, errorCode: 'SQL_RESULT_TOO_LARGE' });

    const bigRows = Array.from({ length: 80 }, (_, idx) => ({ id: idx + 1, payload: `row-${idx}-${'a'.repeat(400)}` }));
    execSpy.mockResolvedValueOnce({ success: true, columns: ['id', 'payload'], rows: bigRows, rowCount: bigRows.length, truncated: false, duration_ms: 42 });

    const actor = recordVerifiedCredential(adminActor, 'fixture', Date.now() / 1000 + 60);
    const scope = new ChatExecution(actor, 'sess-sql', 'run-sql', async () => undefined);
    const registry = new ToolRegistry();
    registry.register({
      name: executeSqlReadonlyTool.name, description: executeSqlReadonlyTool.description, parameters: executeSqlReadonlyTool.parameters, readOnly: false, concurrencySafe: false, exclusive: false,
      execute: async (params) => normalizeToolResult(await executeSqlReadonlyTool.handler(params, { actor }), executeSqlReadonlyTool.name),
    });
    try {
      const chatRes = await withChatExecution(scope, () => guardedChatTools(registry).execute(executeSqlReadonlyTool.name, { instance_id: 12, sql: 'SELECT id, payload FROM big_table', maxRows: 80 }));
      expect(chatRes).toMatchObject({ success: true, status: 'warning', data: { truncated: true, budgetTruncated: true } });
      expect((chatRes as any).data.rowCount).toBeLessThan(80);
      expect((chatRes as any).data.omittedRows).toBeGreaterThan(0);
      expect(Buffer.byteLength(JSON.stringify(chatRes, null, 2), 'utf8')).toBeLessThanOrEqual(MAX_CHAT_RESULT_BYTES);
    } finally { scope.release(); }
  });

  it('is excluded from Cron tool registries', async () => {
    const cron = await createCronToolRegistry({ actor: adminActor, refreshActor: async () => adminActor });
    expect(cron.toolNames).not.toContain('execute_sql_readonly');
  });
});
