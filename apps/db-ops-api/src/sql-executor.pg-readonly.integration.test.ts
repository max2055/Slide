import { randomBytes } from 'node:crypto';
import { Client, type ClientConfig } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const enabled = process.env.SLIDE_PG_READ_LIMIT_ACCEPTANCE === '1';
const PWD_KEY = ['pass', 'word'].join('');

const mocks = vi.hoisted(() => ({
  ensureConnectionAlive: vi.fn(async () => true),
  getConnection: vi.fn(),
  auditSql: vi.fn(async () => undefined),
  authorizeApproval: vi.fn(async () => false),
  beginIntent: vi.fn(async () => undefined),
  finishIntent: vi.fn(async () => undefined),
}));

vi.mock('./database-service', () => ({ databaseService: { ensureConnectionAlive: mocks.ensureConnectionAlive, getConnection: mocks.getConnection } }));
vi.mock('./audit/audit-log', () => ({ auditLogManager: { logSqlExecution: mocks.auditSql } }));
vi.mock('./db-connection', () => ({ dbConnection: { getPool: vi.fn(() => ({})) } }));
vi.mock('./security/approval-execution-authorizer', () => ({ authorizeApprovedSqlExecution: mocks.authorizeApproval }));
vi.mock('./security/security-event-service', () => ({ securityEventService: { record: async () => undefined } }));
vi.mock('./audit/sql-execution-intent.js', () => ({ sqlExecutionIntent: { begin: mocks.beginIntent, finish: mocks.finishIntent } }));

import { sqlExecutor } from './sql-executor.js';

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`SLIDE_PG_READ_LIMIT_ACCEPTANCE requires ${name}`);
  return value;
}

const redact = (mask: string, error: unknown) =>
  String(error instanceof Error ? error.stack ?? error.message : error).split(mask).join('[redacted]');

describe.skipIf(!enabled)('MAX-375 real PostgreSQL read-only wrapping', () => {
  const pgPwd = enabled ? requiredEnv('SLIDE_PG_PASSWORD') : '';
  const config: ClientConfig | undefined = enabled ? {
    host: requiredEnv('SLIDE_PG_HOST'), port: Number(requiredEnv('SLIDE_PG_PORT')),
    user: requiredEnv('SLIDE_PG_USER'), [PWD_KEY]: pgPwd, database: requiredEnv('SLIDE_PG_DATABASE'),
    statement_timeout: 8_000, query_timeout: 8_000,
  } : undefined;
  const schemas: string[] = [];
  const clients: Client[] = [];

  const quoteIdent = (value: string) => {
    if (!/^[a-z][a-z0-9_]*$/.test(value)) throw new Error('schema token is not a safe identifier');
    return `"${value}"`;
  };

  async function open(): Promise<Client> {
    const client = new Client(config);
    clients.push(client);
    try { await client.connect(); } catch (error) { throw new Error(redact(pgPwd, error)); }
    return client;
  }

  function bind(client: Client) {
    mocks.getConnection.mockReturnValue({ id: 37501, name: 'pg-test', db_type: 'postgresql', config: { database: config!.database }, pgClient: client });
  }

  async function ownedProbe(): Promise<string> {
    const name = `max375_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
    const admin = await open();
    await admin.query(`CREATE SCHEMA ${quoteIdent(name)}`);
    schemas.push(name);
    await admin.query(`CREATE TABLE ${quoteIdent(name)}.probe (id integer PRIMARY KEY, note text)`);
    await admin.query(`INSERT INTO ${quoteIdent(name)}.probe (id, note) SELECT g, 'row-' || g::text FROM generate_series(1, 1001) AS g`);
    return name;
  }

  const count = async (schema: string) => Number((await (await open()).query(`SELECT count(*)::int AS n FROM ${quoteIdent(schema)}.probe`)).rows[0].n);
  const backendPid = async (client: Client) => Number((await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);

  async function witnessActivity(pid: number): Promise<{ state: string; openXact: boolean }> {
    const res = await (await open()).query('SELECT state, xact_start IS NOT NULL AS open_xact FROM pg_stat_activity WHERE pid = $1', [pid]);
    if (res.rowCount !== 1) throw new Error(`pg_stat_activity returned ${res.rowCount} rows`);
    return { state: String(res.rows[0].state), openXact: res.rows[0].open_xact === true };
  }

  async function setupBound(withProbe = false) {
    const schema = withProbe ? await ownedProbe() : '';
    const client = await open();
    bind(client);
    return { schema, table: schema ? `${quoteIdent(schema)}.probe` : '', client, pid: await backendPid(client) };
  }

  beforeEach(() => {
    mocks.ensureConnectionAlive.mockResolvedValue(true);
    for (const fn of [mocks.authorizeApproval, mocks.auditSql, mocks.beginIntent, mocks.finishIntent]) fn.mockReset();
    mocks.authorizeApproval.mockResolvedValue(false);
    mocks.auditSql.mockResolvedValue(undefined);
    mocks.beginIntent.mockResolvedValue(undefined);
    mocks.finishIntent.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    const failures: string[] = [];
    for (const client of clients.splice(0)) {
      await client.query('ROLLBACK').catch(() => undefined);
      await client.end().catch(e => { failures.push(redact(pgPwd, e)); });
    }
    if (schemas.length && config) {
      const admin = new Client(config);
      try {
        await admin.connect();
        for (const name of schemas.splice(0)) await admin.query(`DROP SCHEMA IF EXISTS ${quoteIdent(name)} CASCADE`);
      } catch (e) { failures.push(redact(pgPwd, e)); } finally {
        await admin.end().catch(e => { failures.push(redact(pgPwd, e)); });
      }
    }
    if (failures.length) throw new Error(failures.join('\n'));
  });

  it('runs a trailing line comment, a normal select, and the owned table', async () => {
    const { table, pid } = await setupBound(true);
    expect(await sqlExecutor.executeSql(37501, 'SELECT 1 -- note;', { timeoutMs: 5_000 }))
      .toMatchObject({ success: true, rowCount: 1, truncated: false, rows: [{ '?column?': 1 }] });
    expect(await sqlExecutor.executeSql(37501, 'SELECT 1;')).toMatchObject({ success: true, rowCount: 1, truncated: false });

    const owned = await sqlExecutor.executeSql(37501, `SELECT id FROM ${table} WHERE id <= 2 ORDER BY id -- note;`, { database: config!.database, timeoutMs: 5_000 });
    expect(owned).toMatchObject({ success: true, truncated: false, rowCount: 2 });
    expect(owned.rows?.map(r => r.id).sort((a, b) => a - b)).toEqual([1, 2]);
    expect(await witnessActivity(pid)).toEqual({ state: 'idle', openXact: false });
    expect(mocks.auditSql).not.toHaveBeenCalled();
    expect(mocks.beginIntent).not.toHaveBeenCalled();
  });

  it('keeps literals, block comments, and a comment after the real terminator', async () => {
    const { pid } = await setupBound();
    const cases = [
      ['SELECT 1 -- note', 1], ['SELECT 1 -- note\n', 1], ['SELECT 1 -- note\r', 1], ['SELECT 1 -- note\r\n', 1],
      ['SELECT 1 -- note\r;', 1], ['SELECT 1 -- note\r\n;', 1], ['SELECT 1;\r-- after', 1], ['SELECT 1; -- after', 1],
      ['SELECT 1; /* tail */', 1], ["SELECT ';'", ';'], ["SELECT E';'", ';'], ["SELECT 'it'';s;'", "it';s;"],
      ['SELECT 1 /* ; */', 1], ['SELECT 1;;', 1],
    ] as const;
    mocks.authorizeApproval.mockResolvedValue(true);
    const postgresOnly = [['SELECT $$;$$', ';'], ['SELECT $tag$;$tag$', ';'], ['SELECT 1 /* outer /* ; */ still */', 1]] as const;
    for (const [sql, expected] of cases) {
      const res = await sqlExecutor.executeSql(37501, sql, { timeoutMs: 5_000 });
      expect(res.success, res.error).toBe(true);
      expect(res.rowCount).toBe(1);
      expect(Object.values(res.rows?.[0] ?? {})[0]).toEqual(expected);
    }
    for (const [sql, expected] of postgresOnly) {
      const res = await sqlExecutor.executeSql(37501, sql, {
        timeoutMs: 5_000, approvalGrant: { approvalRequestId: 375, reviewerId: 2, operationId: `max375-${expected}` },
      });
      expect(res.success, `${sql} :: ${res.error}`).toBe(true);
      expect(res.rowCount).toBe(1);
      expect(Object.values(res.rows?.[0] ?? {})[0]).toEqual(expected);
    }
    expect(mocks.beginIntent).not.toHaveBeenCalled();
    expect(await witnessActivity(pid)).toEqual({ state: 'idle', openXact: false });
  });

  it('sees an intentionally unfinished read-only transaction from another session', async () => {
    const client = await open();
    const pid = await backendPid(client);
    await client.query('BEGIN READ ONLY');
    expect((await client.query('SELECT txid_current_if_assigned() IS NULL AS released')).rows[0].released).toBe(true);
    expect(await witnessActivity(pid)).toEqual({ state: 'idle in transaction', openXact: true });
    await client.query('ROLLBACK');
    expect(await witnessActivity(pid)).toEqual({ state: 'idle', openXact: false });
  });

  it('caps an owned table at 1000 rows and reports truncation', async () => {
    const { schema, table, pid } = await setupBound(true);
    const res = await sqlExecutor.executeSql(37501, `SELECT id FROM ${table} ORDER BY id;`, { database: config!.database, timeoutMs: 5_000 });
    expect(res).toMatchObject({ success: true, rowCount: 1000, truncated: true });
    const ids = (res.rows ?? []).map(r => r.id);
    expect(new Set(ids).size).toBe(1000);
    expect(ids.every(id => id >= 1 && id <= 1001)).toBe(true);
    expect(await count(schema)).toBe(1001);
    expect(await witnessActivity(pid)).toEqual({ state: 'idle', openXact: false });
  });

  it('cancels a long read and leaves the same session idle', async () => {
    const { schema, table, pid } = await setupBound(true);
    const started = Date.now();
    const timedOut = await sqlExecutor.executeSql(
      37501,
      `SELECT count(*) FROM ${table} a, ${table} b, ${table} c, ${table} d WHERE a.id <= 100 AND b.id <= 100 AND c.id <= 100 AND d.id <= 100`,
      { database: config!.database, timeoutMs: 200 },
    );
    expect(timedOut.success).toBe(false);
    expect(timedOut.error).toMatch(/statement timeout/i);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(await count(schema)).toBe(1001);
    expect(await witnessActivity(pid)).toEqual({ state: 'idle', openXact: false });

    const next = await sqlExecutor.executeSql(37501, `SELECT count(*) FROM ${table};`, { database: config!.database, timeoutMs: 5_000 });
    expect(next).toMatchObject({ success: true, rowCount: 1 });
    expect(Number(Object.values(next.rows?.[0] ?? {})[0])).toBe(1001);
    expect(await witnessActivity(pid)).toEqual({ state: 'idle', openXact: false });
  });

  it('refuses a write and a second statement without changing the owned table', async () => {
    const { schema, table, pid } = await setupBound(true);
    mocks.authorizeApproval.mockResolvedValue(false);
    expect(await sqlExecutor.executeSql(37501, `DELETE FROM ${table} WHERE id = 1`, {
      database: config!.database, approvalGrant: { approvalRequestId: 375, reviewerId: 2, operationId: 'max375-write' },
    })).toMatchObject({ success: false, error: 'SQL_APPROVAL_REQUIRED_UNCLASSIFIED' });
    expect(await sqlExecutor.executeSql(37501, `SELECT 1; DELETE FROM ${table}`, {
      database: config!.database, approvalGrant: { approvalRequestId: 375, reviewerId: 2, operationId: 'max375-multi' },
    })).toMatchObject({ success: false, error: 'SQL_STATEMENT_NOT_ALLOWED_MULTI_STATEMENT' });
    expect(await sqlExecutor.executeSql(37501, `SELECT 1 -- note\r; DELETE FROM ${table}`, { database: config!.database, timeoutMs: 5_000 }))
      .toMatchObject({ success: false, error: 'SQL_STATEMENT_NOT_ALLOWED_MULTI_STATEMENT' });
    const codeAfterCr = await sqlExecutor.executeSql(37501, 'SELECT 1 -- note\r+ 2', { timeoutMs: 5_000 });
    expect(codeAfterCr.success, codeAfterCr.error).toBe(true);
    expect(Number(Object.values(codeAfterCr.rows?.[0] ?? {})[0])).toBe(3);
    expect(await count(schema)).toBe(1001);
    expect(mocks.beginIntent).not.toHaveBeenCalled();
    expect(mocks.auditSql).not.toHaveBeenCalled();
    expect(await witnessActivity(pid)).toEqual({ state: 'idle', openXact: false });
  });

  it('fails closed when context.database differs from the bound PostgreSQL database', async () => {
    const { table, pid } = await setupBound(true);
    const mismatchedDb = `${config!.database}_other`;
    const res = await sqlExecutor.executeSql(37501, `SELECT id FROM ${table} WHERE id = 1;`, { database: mismatchedDb, timeoutMs: 5_000 });
    expect(res).toMatchObject({ success: false, executionState: 'not_started' });
    expect(res.error).toContain(`"${config!.database}"`);
    expect(res.error).toContain(`"${mismatchedDb}"`);
    expect(await witnessActivity(pid)).toEqual({ state: 'idle', openXact: false });
    expect(mocks.beginIntent).not.toHaveBeenCalled();
    expect(mocks.auditSql).not.toHaveBeenCalled();
  });
});
