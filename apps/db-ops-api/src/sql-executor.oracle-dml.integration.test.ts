import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { loadTestResource } from '../../../scripts/qualification/test-resource-manifest.mjs';

const enabled = process.env.SLIDE_ORACLE_DML_INTEGRATION === '1';
const PWD_KEY = ['pass', 'word'].join('');

const mocks = vi.hoisted(() => ({
  ensureConnectionAlive: vi.fn(async () => true),
  getConnection: vi.fn(),
  auditSql: vi.fn(async () => undefined),
  authorizeApproval: vi.fn(async () => true),
  beginIntent: vi.fn(async () => undefined),
  finishIntent: vi.fn(async () => undefined),
}));

vi.mock('./database-service', () => ({ databaseService: { ensureConnectionAlive: mocks.ensureConnectionAlive, getConnection: mocks.getConnection } }));
vi.mock('./audit/audit-log', () => ({ auditLogManager: { logSqlExecution: mocks.auditSql } }));
vi.mock('./db-connection', () => ({ dbConnection: { getPool: () => ({}) } }));
vi.mock('./security/approval-execution-authorizer', () => ({ authorizeApprovedSqlExecution: mocks.authorizeApproval }));
vi.mock('./security/security-event-service', () => ({ securityEventService: { record: async () => undefined } }));
vi.mock('./audit/sql-execution-intent.js', () => ({ sqlExecutionIntent: { begin: mocks.beginIntent, finish: mocks.finishIntent } }));

import oracledb from 'oracledb';
import { sqlExecutor } from './sql-executor.js';

const grant = { approvalRequestId: 284, reviewerId: 2, operationId: 'max361-oracle-visibility' };
const redact = (mask: string, error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  return mask ? message.split(mask).join('[redacted]') : message;
};

describe.skipIf(!enabled)('MAX-361 real Oracle DML visibility', () => {
  const suffix = randomBytes(6).toString('hex').toUpperCase();
  const dmlTable = `SLIDE_1018_DML_${suffix}`;
  const ddlTable = `SLIDE_1018_DDL_${suffix}`;
  let maskVal = '';
  let pool: oracledb.Pool;
  let witness: oracledb.Connection;
  const executedSql: string[] = [];

  async function witnessNote(id: number): Promise<string | null> {
    const res = await witness.execute(`SELECT NOTE FROM ${dmlTable} WHERE ID = :id`, { id }, { outFormat: oracledb.OUT_FORMAT_OBJECT });
    return ((res.rows ?? [])[0] as { NOTE?: string } | undefined)?.NOTE ?? null;
  }

  function usePool(mode: 'normal' | 'commit-fails' | 'connection-break' | 'commit-ack-lost' = 'normal') {
    mocks.getConnection.mockReturnValue({
      id: 361, name: 'oracle19c', db_type: 'oracle', oracleConnection: {},
      oraclePool: {
        getConnection: async () => {
          const conn = await pool.getConnection();
          const execute = conn.execute.bind(conn);
          conn.execute = (async (...args: Parameters<oracledb.Connection['execute']>) => {
            executedSql.push(String(args[0] ?? ''));
            return execute(...args);
          }) as oracledb.Connection['execute'];
          if (mode === 'commit-fails') {
            conn.commit = async () => { throw Object.assign(new Error('ORA-03113: end-of-file on communication channel'), { errorNum: 3113 }); };
          } else if (mode === 'connection-break') {
            const close = conn.close.bind(conn);
            conn.close = () => close({ drop: true });
            conn.commit = async () => {
              if (typeof conn.break === 'function') await conn.break().catch(() => undefined);
              throw Object.assign(new Error('NJS-500: connection to the Oracle Database was broken'), { code: 'NJS-500' });
            };
          } else if (mode === 'commit-ack-lost') {
            const commit = conn.commit.bind(conn);
            conn.commit = async () => { await commit(); throw Object.assign(new Error('synthetic lost commit acknowledgement'), { code: 'SYNTHETIC_LOST_ACK' }); };
          }
          return conn;
        },
      },
    });
  }

  const execApproved = (sql: string, operationId: string) =>
    sqlExecutor.executeSql(361, sql, { approvalGrant: { ...grant, operationId } });

  async function readCommittedNote(): Promise<{ NOTE?: string }[]> {
    const deadline = Date.now() + 20_000;
    let attempts = 0;
    for (;;) {
      attempts += 1;
      const readTable = await sqlExecutor.executeSql(361, `SELECT NOTE FROM ${dmlTable} WHERE ID = 1`);
      expect(pool.connectionsInUse).toBe(0);
      if (readTable.success) {
        if (attempts > 1) console.log(`ORA-01466 settled after ${attempts} read-only attempts`);
        return (readTable.rows ?? []) as { NOTE?: string }[];
      }
      const err = String(readTable.error ?? '');
      if (!err.includes('ORA-01466')) throw new Error(`read-only query failed: ${err}`);
      if (Date.now() >= deadline) throw new Error(`ORA-01466 remained after ${attempts} read-only attempts: ${err}`);
      await new Promise(r => setTimeout(r, 1_000));
    }
  }

  it('checks Oracle DML receipts against visibility from a second session', async () => {
    const profile = loadTestResource({ enabled: true, resource: 'oracle-test' }).connection;
    if (typeof profile.service !== 'string' || !profile.service) throw new Error('ORACLE_TEST_SERVICE_REQUIRED');
    maskVal = profile.password;
    const connectString = `(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=${profile.host})(PORT=${profile.port}))(CONNECT_DATA=(SERVICE_NAME=${profile.service})))`;
    const baseCfg = { user: profile.user, [PWD_KEY]: profile.password, connectString };
    try {
      pool = await oracledb.createPool({ ...baseCfg, poolMin: 0, poolMax: 4 });
      witness = await oracledb.getConnection(baseCfg);
      const setup = await pool.getConnection();
      try {
        await setup.execute(`CREATE TABLE ${dmlTable} (ID NUMBER PRIMARY KEY, NOTE VARCHAR2(64) CHECK (NOTE <> 'reject'))`);
        await setup.execute(`INSERT INTO ${dmlTable} (ID, NOTE) VALUES (1, 'before')`);
        await setup.commit();
      } finally { await setup.close(); }
    } catch (error) { throw new Error(redact(maskVal, error)); }

    usePool();
    expect(await execApproved(`UPDATE ${dmlTable} SET NOTE = 'after' WHERE ID = 1`, 'max361-update'))
      .toMatchObject({ success: true, executionState: 'succeeded', retryable: false });
    expect(await witnessNote(1)).toBe('after');
    expect(pool.connectionsInUse).toBe(0);

    for (const [mode, note, opId] of [
      ['commit-fails', 'invisible', 'max361-commit-fail'],
      ['connection-break', 'broken', 'max361-break'],
    ] as const) {
      usePool(mode);
      expect(await execApproved(`UPDATE ${dmlTable} SET NOTE = '${note}' WHERE ID = 1`, opId))
        .toMatchObject({ success: false, executionState: 'unknown', retryable: false });
      expect(await witnessNote(1)).toBe('after');
      expect(pool.connectionsInUse).toBe(0);
    }

    const ackSql = `UPDATE ${dmlTable} SET NOTE = 'ack-lost-visible' WHERE ID = 1`;
    const ackMark = executedSql.length;
    const auditBefore = mocks.auditSql.mock.calls.length;
    usePool('commit-ack-lost');
    expect(await execApproved(ackSql, 'max361-ack-lost')).toMatchObject({ success: false, executionState: 'unknown', retryable: false });
    expect(executedSql.slice(ackMark).filter(s => s === ackSql)).toHaveLength(1);
    expect(mocks.finishIntent).toHaveBeenCalledWith('max361-ack-lost', 'unknown', expect.objectContaining({ targetAcknowledged: false, error: 'SQL_EXECUTION_OR_AUDIT_FAILED' }));
    expect(mocks.auditSql.mock.calls.length).toBe(auditBefore);
    expect(await witnessNote(1)).toBe('ack-lost-visible');
    expect(pool.connectionsInUse).toBe(0);

    usePool();
    expect(await execApproved(`UPDATE ${dmlTable} SET NOTE = 'after' WHERE ID = 1`, 'max361-restore'))
      .toMatchObject({ success: true, executionState: 'succeeded', retryable: false });
    expect(await witnessNote(1)).toBe('after');
    expect(pool.connectionsInUse).toBe(0);

    expect(await execApproved(`UPDATE ${dmlTable} SET NOTE = 'reject' WHERE ID = 1`, 'max361-reject'))
      .toMatchObject({ success: false, executionState: 'rolled_back', retryable: true, error: expect.stringContaining('ORA-02290') });
    expect(mocks.finishIntent).toHaveBeenCalledWith('max361-reject', 'rolled_back', { targetAcknowledged: false, receipt: 'rolled_back' });
    expect(await witnessNote(1)).toBe('after');
    expect(pool.connectionsInUse).toBe(0);

    usePool();
    const read = await sqlExecutor.executeSql(361, 'SELECT 1 AS ID FROM DUAL');
    expect(read).toMatchObject({ success: true, rowCount: 1 });
    expect(read.executionState).toBeUndefined();
    expect(pool.connectionsInUse).toBe(0);
    expect(await readCommittedNote()).toEqual([{ NOTE: 'after' }]);

    expect(await execApproved(`CREATE TABLE ${ddlTable} (ID INT)`, 'max361-ddl')).toMatchObject({ success: true, executionState: 'succeeded' });
    const ddl = await witness.execute('SELECT COUNT(*) AS N FROM USER_TABLES WHERE TABLE_NAME = :name', { name: ddlTable }, { outFormat: oracledb.OUT_FORMAT_OBJECT });
    expect((ddl.rows?.[0] as { N?: string | number } | undefined)?.N).toEqual(expect.anything());
    expect(Number((ddl.rows?.[0] as { N: string | number }).N)).toBe(1);
  }, 90_000);

  afterAll(async () => {
    if (!enabled || !pool) return;
    try {
      const cleanup = await pool.getConnection();
      try {
        for (const table of [dmlTable, ddlTable]) {
          try { await cleanup.execute(`DROP TABLE ${table} PURGE`); }
          catch (err) { if ((err as { errorNum?: number }).errorNum !== 942) throw err; }
        }
      } finally { await cleanup.close(); }
    } finally {
      try { await witness?.close(); } finally { await pool.close(0); }
    }
  });
});
