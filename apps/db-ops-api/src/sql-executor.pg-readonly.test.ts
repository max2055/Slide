import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ ensureConnectionAlive: vi.fn(), getConnection: vi.fn(), auditSql: vi.fn(), authorizeApproval: vi.fn(), beginIntent: vi.fn(), finishIntent: vi.fn() }));
vi.mock('./database-service', () => ({ databaseService: { ensureConnectionAlive: mocks.ensureConnectionAlive, getConnection: mocks.getConnection } }));
vi.mock('./audit/audit-log', () => ({ auditLogManager: { logSqlExecution: mocks.auditSql } }));
vi.mock('./db-connection', () => ({ dbConnection: { getPool: vi.fn(() => ({})) } }));
vi.mock('./security/approval-execution-authorizer', () => ({ authorizeApprovedSqlExecution: mocks.authorizeApproval }));
vi.mock('./security/security-event-service', () => ({ securityEventService: { record: vi.fn(async () => undefined) } }));
vi.mock('./audit/sql-execution-intent.js', () => ({ sqlExecutionIntent: { begin: mocks.beginIntent, finish: mocks.finishIntent } }));

import { sqlExecutor } from './sql-executor.js';

const WRAP_TAIL = ') AS slide_read_limit LIMIT 1001';

describe('PostgreSQL read-only wrapping keeps comments and literals', () => {
  let query: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.ensureConnectionAlive.mockResolvedValue(true);
    mocks.authorizeApproval.mockResolvedValue(false);
    mocks.beginIntent.mockResolvedValue(undefined); mocks.finishIntent.mockResolvedValue(undefined); mocks.auditSql.mockResolvedValue(undefined);
    query = vi.fn(async (text: string) => text.startsWith('SELECT * FROM (')
      ? { rows: Array.from({ length: text.includes('LIMIT 1001') ? 1001 : 1 }, (_, id) => ({ id })), fields: [{ name: 'id' }] }
      : { rows: [], fields: [] });
    mocks.getConnection.mockReturnValue({ id: 375, name: 'pg', db_type: 'postgresql', pgClient: { query, escapeIdentifier: (v: string) => `"${v.replace(/"/g, '""')}"` } });
  });

  it('wraps comments/literals/PG syntax safely, enforces row cap & timeout, rolls back on failure, and blocks rejected SQL', async () => {
    for (const [sql, inner] of [
      ['SELECT 1 -- note;', 'SELECT 1 -- note;\n'], ['SELECT 1 -- note', 'SELECT 1 -- note\n'],
      ['SELECT 1 -- note\n', 'SELECT 1 -- note\n'], ['SELECT 1 -- note\r;', 'SELECT 1 -- note\r'],
      ['SELECT 1 -- note\r', 'SELECT 1 -- note\n'], ['SELECT 1 -- note\r\n', 'SELECT 1 -- note\n'],
      ['SELECT 1 -- note\r\n;', 'SELECT 1 -- note\r\n'], ['SELECT 1 -- note\r, 2', 'SELECT 1 -- note\r, 2'],
      ['SELECT 1; -- note', 'SELECT 1'], ['SELECT 1;\n-- note', 'SELECT 1'], ['SELECT 1;\r-- note', 'SELECT 1'],
      ['SELECT 1;\r\n-- note', 'SELECT 1'], ['SELECT 1; /* tail */', 'SELECT 1'], ['SELECT 1;', 'SELECT 1'],
      ['SELECT 1;;', 'SELECT 1'], ['SELECT 1', 'SELECT 1'], ["SELECT ';'", "SELECT ';'"], ["SELECT ';';", "SELECT ';'"],
      ["SELECT 'a;b' -- note", "SELECT 'a;b' -- note\n"], ["SELECT 'it'';s;'", "SELECT 'it'';s;'"],
      ["SELECT E';'", "SELECT E';'"], ['SELECT 1 /* ; */', 'SELECT 1 /* ; */'], ['SELECT "a;b"', 'SELECT "a;b"'],
    ] as const) {
      query.mockClear();
      const res = await sqlExecutor.executeSql(375, sql);
      const stmt = query.mock.calls.map(([t]) => t).find((t: string) => t.startsWith('SELECT * FROM (')) as string;
      const expected = `SELECT * FROM (${inner}) AS slide_read_limit LIMIT 1001`;
      expect([res.success, stmt, stmt.endsWith(WRAP_TAIL), query.mock.calls.map(([t]) => t)], sql)
        .toEqual([true, expected, true, ['BEGIN READ ONLY', 'SET LOCAL statement_timeout = 15000', expected, 'COMMIT']]);
    }

    for (const [sql, inner] of [['SELECT $$;$$', 'SELECT $$;$$'], ['SELECT $tag$;$tag$', 'SELECT $tag$;$tag$'], ['SELECT 1 /* outer /* ; */ still */', 'SELECT 1 /* outer /* ; */ still */']] as const) {
      query.mockClear(); mocks.beginIntent.mockClear(); mocks.authorizeApproval.mockResolvedValue(true);
      const res = await sqlExecutor.executeSql(375, sql, { approvalGrant: { approvalRequestId: 375, reviewerId: 2, operationId: 'max375-pg-literal' } });
      expect([res.success, query.mock.calls[2][0], mocks.beginIntent.mock.calls.length]).toEqual([true, `SELECT * FROM (${inner}) AS slide_read_limit LIMIT 1001`, 0]);
    }

    query.mockClear(); mocks.authorizeApproval.mockResolvedValue(false);
    const capped = await sqlExecutor.executeSql(375, 'SELECT 1;');
    expect([query.mock.calls[2][0], capped.success, capped.rowCount, capped.truncated, capped.rows?.length]).toEqual(['SELECT * FROM (SELECT 1) AS slide_read_limit LIMIT 1001', true, 1000, true, 1000]);

    await sqlExecutor.executeSql(375, 'SELECT 1 -- note;', { timeoutMs: 250 });
    expect(query).toHaveBeenCalledWith('SET LOCAL statement_timeout = 250');

    query.mockImplementation(async (t: string) => { if (t.startsWith('SELECT * FROM (')) throw new Error('canceling statement due to statement timeout'); return { rows: [], fields: [] }; });
    expect(await sqlExecutor.executeSql(375, 'SELECT 1 -- note;', { timeoutMs: 250 })).toMatchObject({ success: false, error: expect.stringContaining('statement timeout') });
    expect(query.mock.calls.map(([t]) => t)).toContain('ROLLBACK');
    query.mockImplementation(async (t: string) => t.startsWith('SELECT * FROM (') ? { rows: [{ id: 1 }], fields: [{ name: 'id' }] } : { rows: [], fields: [] });
    expect(await sqlExecutor.executeSql(375, 'SELECT 1;')).toMatchObject({ success: true, rowCount: 1, truncated: false });

    for (const [sql, error, approved] of [
      ['SELECT 1; SELECT 2', 'SQL_STATEMENT_NOT_ALLOWED_MULTI_STATEMENT', true],
      ['SELECT 1 -- note;\nSELECT 2', 'SQL_STATEMENT_NOT_ALLOWED_unknown', true],
      ['SELECT 1 -- note\r; SELECT 2', 'SQL_STATEMENT_NOT_ALLOWED_MULTI_STATEMENT', false],
      ['SELECT 1 -- note\r;SELECT 2', 'SQL_STATEMENT_NOT_ALLOWED_MULTI_STATEMENT', false],
      ['SELECT 1 -- note\r\n; SELECT 2', 'SQL_STATEMENT_NOT_ALLOWED_MULTI_STATEMENT', false],
      ['DELETE FROM probe', 'SQL_APPROVAL_REQUIRED_UNCLASSIFIED', false],
      ['UPDATE probe SET id = 1', 'SQL_APPROVAL_REQUIRED_UNCLASSIFIED', false],
    ] as const) {
      query.mockClear(); mocks.beginIntent.mockClear(); mocks.authorizeApproval.mockResolvedValue(approved);
      const res = await sqlExecutor.executeSql(375, sql, approved ? { approvalGrant: { approvalRequestId: 375, reviewerId: 2, operationId: 'max375-reject' } } : undefined);
      expect([res.success, res.error, query.mock.calls.length, mocks.beginIntent.mock.calls.length], sql).toEqual([false, error, 0, 0]);
    }
  });
});
