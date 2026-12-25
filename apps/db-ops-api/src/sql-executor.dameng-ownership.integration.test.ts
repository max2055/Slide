import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { afterAll, describe, expect, it, vi } from 'vitest';

const enabled = process.env.SLIDE_DAMENG_OWNERSHIP_INTEGRATION === '1';

export function resolveDamengOwnershipProfile(env: NodeJS.ProcessEnv): string | null {
  if (env.SLIDE_DAMENG_OWNERSHIP_INTEGRATION !== '1') return null;
  const profilePath = env.SLIDE_CONNECTION_PROFILES;
  if (!profilePath) throw new Error('SLIDE_DAMENG_OWNERSHIP_INTEGRATION=1 requires SLIDE_CONNECTION_PROFILES to name the credential profile file. Default collection does not read credentials.');
  return profilePath;
}

const mocks = vi.hoisted(() => ({
  authorizeApproval: vi.fn(async () => true),
  beginIntent: vi.fn(async () => undefined),
  finishIntent: vi.fn(async () => undefined),
}));

vi.mock('./db-connection', () => ({ dbConnection: { getPool: () => ({}) } }));
vi.mock('./security/approval-execution-authorizer', () => ({ authorizeApprovedSqlExecution: mocks.authorizeApproval }));
vi.mock('./security/security-event-service', () => ({ securityEventService: { record: async () => undefined } }));
vi.mock('./audit/sql-execution-intent.js', () => ({ sqlExecutionIntent: { begin: mocks.beginIntent, finish: mocks.finishIntent } }));

import dmdb from 'dmdb';
import mysql from 'mysql2/promise';
import { auditLogManager, DatabaseAuditLogStore, memoryAuditLogStore } from './audit/audit-log.js';
import { databaseService } from './database-service.js';
import { sqlExecutor } from './sql-executor.js';

const grant = { approvalRequestId: 385, reviewerId: 2, operationId: 'max367-dameng-visibility' };
const instanceId = 36701;
const PWD_KEY = ['pass', 'word'].join('');

export type OwnedObject = { drop: string; existsSql: string };
export function registeredDropStatements(created: readonly OwnedObject[]): string[] {
  return [...created].reverse().map(i => i.drop);
}
export async function dropRegisteredStatements(statements: readonly string[], execute: (sql: string) => Promise<void>): Promise<void> {
  const failures: string[] = [];
  for (const sql of statements) {
    try { await execute(sql); }
    catch (err) { failures.push(`${sql}: ${err instanceof Error ? err.message : String(err)}`); }
  }
  if (failures.length) throw new Error(failures.join('; '));
}

const roundToken = () => `M367${Date.now().toString(36)}${randomBytes(3).toString('hex')}`.toUpperCase();
const redact = (cred: string, err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  return cred ? msg.split(cred).join('[redacted]') : msg;
};

describe('MAX-367 cleanup ownership', () => {
  it('reports a drop failure and does not drop an unregistered sentinel', async () => {
    const created: OwnedObject[] = [{ drop: 'DROP TABLE OWNED_A', existsSql: '' }, { drop: 'DROP TABLE OWNED_B', existsSql: '' }];
    const dropped: string[] = [];
    await expect(dropRegisteredStatements(registeredDropStatements(created), async sql => {
      dropped.push(sql);
      if (sql === 'DROP TABLE OWNED_B') throw new Error('controlled drop failure');
    })).rejects.toThrow(/controlled drop failure/);
    expect(dropped).toEqual(['DROP TABLE OWNED_B', 'DROP TABLE OWNED_A']);
    expect(dropped).not.toContain('DROP TABLE SENTINEL');
  });

  it('omits an object whose create did not succeed', () => {
    const created: OwnedObject[] = [];
    const record = (ok: boolean, drop: string) => { if (ok) created.push({ drop, existsSql: '' }); };
    record(true, 'DROP TABLE OWNED');
    record(false, 'DROP TABLE NOT_CREATED');
    expect(registeredDropStatements(created)).toEqual(['DROP TABLE OWNED']);
    expect(registeredDropStatements(created)).not.toContain('DROP TABLE SENTINEL');
  });
});

describe('MAX-367 credential injection', () => {
  it('does not resolve a credential path when the integration flag is off', () => {
    expect(resolveDamengOwnershipProfile({})).toBeNull();
    expect(resolveDamengOwnershipProfile({ SLIDE_CONNECTION_PROFILES: 'task-owned/profile.json' })).toBeNull();
  });
  it('fails clearly when the integration flag is set without a profile path', () => {
    expect(() => resolveDamengOwnershipProfile({ SLIDE_DAMENG_OWNERSHIP_INTEGRATION: '1' })).toThrow(/SLIDE_CONNECTION_PROFILES/);
  });
  it('uses only the injected profile path', () => {
    expect(resolveDamengOwnershipProfile({ SLIDE_DAMENG_OWNERSHIP_INTEGRATION: '1', SLIDE_CONNECTION_PROFILES: 'task-owned/profile.json' })).toBe('task-owned/profile.json');
  });
});

describe.skipIf(!enabled)('MAX-367 real Dameng execution ownership', () => {
  let cred = '', session: dmdb.Connection, witness: dmdb.Connection;

  afterAll(async () => {
    await session?.close().catch(() => undefined);
    await witness?.close().catch(() => undefined);
    await databaseService.removeConnection(instanceId).catch(() => undefined);
  });

  it('serializes one session, cancels by the driver session timeout, and does not replay a timed-out write', async () => {
    const profilePath = resolveDamengOwnershipProfile(process.env);
    if (!profilePath) throw new Error('Dameng ownership integration started without SLIDE_DAMENG_OWNERSHIP_INTEGRATION=1');
    const profiles = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
    const tag = roundToken();
    const [burn, hold, holdB, slowView, dml, r1, rebuild, schema, vis, sentinel, auditMark] =
      ['BURN', 'HOLD', 'HOLD_B', 'SLOW', 'DML', 'R1', 'REBUILD', 'SCH', 'VIS', 'SENTINEL', 'AUDIT'].map(s => `${tag}_${s}`);
    const auditUser = `u${tag.toLowerCase()}`, auditSql = `SELECT 3 AS ${auditMark} FROM DUAL`, owner = '(SELECT USER FROM DUAL)';
    const created: OwnedObject[] = [], inflight: Promise<unknown>[] = [], ownedHistoryIds: number[] = [], marks: { sql: string; at: number }[] = [];
    const track = <T>(p: Promise<T>): Promise<T> => { inflight.push(p); return p; };
    let pauseAfterSql = '', pausedSql = '', releasePause: (() => void) | null = null;
    let platformPool: mysql.Pool | null = null, sentinelHistoryId = 0, sentinelReady = false, bodyError: unknown;
    const startedAt = Date.now();
    const releaseHeldPause = () => { const rel = releasePause; releasePause = null; pauseAfterSql = ''; rel?.(); };
    const witnessRows = async (sql: string) => ((await witness.execute(sql, [], { maxRows: 20, autoCommit: true })).rows ?? []) as unknown[][];
    const createOwned = async (createSql: string, obj: OwnedObject) => { await session.execute(createSql); created.push(obj); };
    const waitPaused = async (sql: string) => {
      const t0 = Date.now();
      while (pausedSql !== sql && Date.now() - t0 < 5_000) await new Promise(r => setTimeout(r, 20));
      expect(pausedSql).toBe(sql);
    };

    try {
      const dameng = profiles['dameng-test'];
      cred = String(dameng[PWD_KEY]);
      try {
        witness = await dmdb.getConnection({
          user: dameng.user, [PWD_KEY]: dameng[PWD_KEY], connectString: `${dameng.host}:${dameng.port}`,
          connectTimeout: 5000, loginEncrypt: false, sessionTimeout: 15, socketTimeout: 30_000,
        } as any);
        const opened = await databaseService.addConnection(instanceId, 'max367-dameng', {
          host: dameng.host, port: Number(dameng.port), user: dameng.user, [PWD_KEY]: dameng[PWD_KEY], db_type: 'dameng',
        } as any);
        const stored = databaseService.getConnection(instanceId);
        if (!opened || !stored?.dmConnection) throw new Error('Dameng addConnection failed');
        session = stored.dmConnection;
      } catch (err) { throw new Error(redact(cred, err)); }

      const driverSession = session as dmdb.Connection & { conn_prop_sessionTimeout?: number; conn_prop_socketTimeout?: number };
      expect(driverSession.conn_prop_sessionTimeout).toBe(15);

      const origExec = session.execute.bind(session), origRollback = session.rollback.bind(session), origCommit = session.commit.bind(session), origClose = session.close.bind(session);
      session.execute = (async (...args: Parameters<dmdb.Connection['execute']>) => {
        const text = String(args[0] ?? '');
        marks.push({ sql: text.slice(0, 160), at: Date.now() - startedAt });
        const res = await origExec(...args);
        if (pauseAfterSql && text === pauseAfterSql) { pausedSql = text; await new Promise<void>(r => { releasePause = r; }); }
        return res;
      }) as dmdb.Connection['execute'];
      session.rollback = (async () => { marks.push({ sql: 'rollback', at: Date.now() - startedAt }); return origRollback(); }) as dmdb.Connection['rollback'];
      session.commit = (async () => { marks.push({ sql: 'commit', at: Date.now() - startedAt }); return origCommit(); }) as dmdb.Connection['commit'];
      session.close = (async () => { marks.push({ sql: 'close', at: Date.now() - startedAt }); return origClose(); }) as dmdb.Connection['close'];

      await witness.execute(`CREATE TABLE ${sentinel}(ID INT)`); sentinelReady = true;
      await witness.execute(`INSERT INTO ${sentinel}(ID) VALUES (1)`, [], { autoCommit: true });
      expect(await witnessRows(`SELECT ID FROM ${sentinel}`)).toEqual([[1]]);

      const owned = (name: string, ownerSql = owner) => `SELECT OBJECT_NAME FROM ALL_OBJECTS WHERE OBJECT_NAME = '${name}' AND OWNER = ${ownerSql}`;
      await createOwned(`CREATE OR REPLACE FUNCTION ${burn}(N INT) RETURN INT IS I INT := 0; X INT := 0; BEGIN WHILE I < N LOOP X := X + 1; I := I + 1; END LOOP; RETURN X; END`, { drop: `DROP FUNCTION ${burn}`, existsSql: owned(burn) });
      for (const [view, count] of [[hold, 12000000], [holdB, 12000000], [slowView, 40000000]] as const)
        await createOwned(`CREATE VIEW ${view} AS SELECT ${burn}(${count}) AS ID FROM DUAL`, { drop: `DROP VIEW ${view}`, existsSql: owned(view) });
      await createOwned(`CREATE TABLE ${dml}(ID INT, NOTE VARCHAR(40))`, { drop: `DROP TABLE ${dml}`, existsSql: owned(dml) });
      await createOwned(`CREATE SCHEMA ${schema}`, { drop: `DROP SCHEMA ${schema}`, existsSql: `SELECT USERNAME FROM ALL_USERS WHERE USERNAME = '${schema}'` });
      await createOwned(`CREATE TABLE ${schema}.${vis}(ID INT)`, { drop: `DROP TABLE ${schema}.${vis}`, existsSql: owned(vis, `'${schema}'`) });
      await session.execute(`INSERT INTO ${schema}.${vis}(ID) VALUES (7)`);

      const slow = `SELECT ID FROM ${hold}`, slowNext = `SELECT ID FROM ${holdB}`;
      const first = track(sqlExecutor.executeSql(instanceId, slow, { timeoutMs: 15_000, userId: '367', username: auditUser }));
      await new Promise(r => setTimeout(r, 50));
      const second = track(sqlExecutor.executeSql(instanceId, slowNext, { timeoutMs: 15_000, userId: '367', username: auditUser }));
      expect((await Promise.all([first, second])).map(i => i.success)).toEqual([true, true]);
      const firstSql = marks.findIndex(m => m.sql === slow);
      const firstRollback = marks.findIndex((m, i) => i > firstSql && m.sql === 'rollback');
      const secondSql = marks.findIndex(m => m.sql === slowNext);
      expect(firstSql).toBeGreaterThanOrEqual(0); expect(firstRollback).toBeGreaterThan(firstSql); expect(secondSql).toBeGreaterThan(firstRollback);
      expect(marks[secondSql].at).toBeGreaterThanOrEqual(marks[firstRollback].at);
      expect(marks.some(m => m.sql === 'SET TRANSACTION READ ONLY')).toBe(true);
      const probeAt = marks.map((m, i) => (m.sql === 'SELECT 1 FROM DUAL' ? i : -1)).filter(i => i >= 0);
      expect(probeAt.length).toBeGreaterThanOrEqual(2); expect(probeAt[1]).toBeGreaterThan(firstRollback);

      const timed = Date.now();
      const timeout = await track(sqlExecutor.executeSql(instanceId, `SELECT ID FROM ${slowView}`, { timeoutMs: 1000, userId: '367', username: auditUser }));
      expect(timeout.success).toBe(false); expect(timeout.error).toContain('请求执行超时');
      expect(Date.now() - timed).toBeLessThan(8_000); expect(driverSession.conn_prop_sessionTimeout).toBe(15);
      expect(await track(sqlExecutor.executeSql(instanceId, `SELECT 1 AS ${auditMark} FROM DUAL`, { timeoutMs: 15_000, userId: '367', username: auditUser }))).toMatchObject({ success: true, rowCount: 1 });

      expect((await track(sqlExecutor.executeSql(instanceId, `SELECT ID FROM ${tag}_MISSING`, { timeoutMs: 1000, userId: '367', username: auditUser }))).success).toBe(false);
      expect((await track(sqlExecutor.executeSql(instanceId, 'SELECT 2 FROM DUAL', { timeoutMs: 1000 }))).success).toBe(true);

      const committed = await track(sqlExecutor.executeSql(instanceId, `INSERT INTO ${dml}(ID, NOTE) SELECT 1, 'committed' FROM DUAL`, { approvalGrant: { ...grant, operationId: `${tag}-committed` }, timeoutMs: 15_000, userId: '367', username: auditUser }));
      expect(committed).toMatchObject({ success: true, executionState: 'succeeded', retryable: false });
      expect(await witnessRows(`SELECT NOTE FROM ${dml} WHERE NOTE = 'committed'`)).toEqual([['committed']]);

      const lost = await track(sqlExecutor.executeSql(instanceId, `INSERT INTO ${dml}(ID, NOTE) SELECT ${burn}(40000000), 'slow' FROM DUAL`, { approvalGrant: { ...grant, operationId: `${tag}-timeout` }, timeoutMs: 1000, userId: '367', username: auditUser }));
      expect(lost).toMatchObject({ success: false, executionState: 'unknown', retryable: false, operationId: `${tag}-timeout` });
      expect(lost.executionState).not.toBe('not_started');
      expect(mocks.finishIntent).toHaveBeenCalledWith(`${tag}-timeout`, 'unknown', expect.objectContaining({ targetAcknowledged: false }));
      expect(await witnessRows(`SELECT NOTE FROM ${dml} WHERE NOTE = 'slow'`)).toEqual([]);
      expect(marks.filter(m => m.sql.includes("'slow'"))).toHaveLength(1);

      expect(await track(sqlExecutor.executeSql(instanceId, `SELECT ID FROM ${vis}`, { database: schema, timeoutMs: 5000 }))).toMatchObject({ success: true, rows: [{ ID: 7 }] });
      expect((await track(sqlExecutor.executeSql(instanceId, `SELECT ID FROM ${vis}`, { timeoutMs: 5000 }))).success).toBe(false);
      expect([driverSession.conn_prop_sessionTimeout, driverSession.conn_prop_socketTimeout]).toEqual([15, 30_000]);

      await createOwned(`CREATE TABLE ${r1}(ID INT)`, { drop: `DROP TABLE ${r1}`, existsSql: owned(r1) });
      await session.execute(`INSERT INTO ${r1}(ID) VALUES (1)`, [], { autoCommit: true });
      expect(await witnessRows(`SELECT ID FROM ${r1}`)).toEqual([[1]]);
      const updateSql = `UPDATE ${r1} SET ID = 2`;
      pauseAfterSql = updateSql;
      const probeBaseline = marks.filter(m => m.sql === 'SELECT 1 FROM DUAL').length;
      const updating = track(sqlExecutor.executeSql(instanceId, updateSql, { approvalGrant: { ...grant, operationId: `${tag}-r1` }, timeoutMs: 15_000 }));
      let overlapping: Promise<unknown> | undefined;
      try {
        await waitPaused(updateSql);
        expect(await witnessRows(`SELECT ID FROM ${r1}`)).toEqual([[1]]);
        overlapping = track(sqlExecutor.executeSql(instanceId, `SELECT ID FROM ${r1}`, { timeoutMs: 15_000 }));
        await new Promise(r => setTimeout(r, 300));
        expect(marks.filter(m => m.sql === 'SELECT 1 FROM DUAL')).toHaveLength(probeBaseline + 1);
        expect(await witnessRows(`SELECT ID FROM ${r1}`)).toEqual([[1]]);
      } finally { releaseHeldPause(); }
      expect(await updating).toMatchObject({ success: true, executionState: 'succeeded', retryable: false });
      expect(await witnessRows(`SELECT ID FROM ${r1}`)).toEqual([[2]]);
      if (!overlapping) throw new Error('overlapping read did not start');
      expect(await overlapping).toMatchObject({ success: true });
      expect(marks.filter(m => m.sql === 'SELECT 1 FROM DUAL').length).toBeGreaterThan(probeBaseline + 1);

      const audited = await auditLogManager.query({ eventType: 'sql_execution', userId: '367', limit: 50 });
      expect(audited.entries.some(e => String(e.details?.sql ?? '').includes(auditMark) && e.result === 'success')).toBe(true);
      expect(audited.entries.some(e => String(e.details?.sql ?? '').includes(`${tag}_MISSING`) && e.result === 'failure')).toBe(true);

      const platform = profiles['slide-platform'];
      platformPool = mysql.createPool({ host: platform.host, port: platform.port, user: platform.user, [PWD_KEY]: platform[PWD_KEY], database: platform.database, connectionLimit: 1 } as any);
      const [sentinelIns] = await platformPool.query(
        "INSERT INTO sql_execution_history (user_id, username, instance_id, instance_name, db_type, sql_text, status, duration_ms, row_count) VALUES (?, ?, ?, ?, 'dameng', ?, 'success', 0, 0)",
        [367, auditUser, instanceId, 'max367-dameng', `${auditSql} -- sentinel`],
      );
      sentinelHistoryId = Number((sentinelIns as { insertId?: number }).insertId);
      if (!sentinelHistoryId) throw new Error('sentinel audit insert returned no id');
      auditLogManager.setPersistentStore(new DatabaseAuditLogStore(platformPool));
      try {
        expect((await track(sqlExecutor.executeSql(instanceId, auditSql, { timeoutMs: 5000, userId: '367', username: auditUser }))).success).toBe(true);
        const [rows] = await platformPool.query('SELECT id, db_type, status, sql_text FROM sql_execution_history WHERE username = ? AND sql_text = ?', [auditUser, auditSql]);
        const found = rows as Array<{ id: number; db_type: string; status: string; sql_text: string }>;
        expect(found.length).toBeGreaterThan(0);
        expect(found.every(r => r.id !== sentinelHistoryId)).toBe(true);
        expect(found[0]).toMatchObject({ db_type: 'dameng', status: 'success', sql_text: auditSql });
        for (const r of found) ownedHistoryIds.push(r.id);
      } finally { auditLogManager.setPersistentStore(memoryAuditLogStore); }

      await createOwned(`CREATE TABLE ${rebuild}(ID INT)`, { drop: `DROP TABLE ${rebuild}`, existsSql: owned(rebuild) });
      await session.execute(`INSERT INTO ${rebuild}(ID) VALUES (1)`, [], { autoCommit: true });
      expect(await witnessRows(`SELECT ID FROM ${rebuild}`)).toEqual([[1]]);
      const rebuildSql = `UPDATE ${rebuild} SET ID = 2`;
      pauseAfterSql = rebuildSql;
      const rebuilding = track(sqlExecutor.executeSql(instanceId, rebuildSql, { approvalGrant: { ...grant, operationId: `${tag}-rebuild` }, timeoutMs: 15_000 }));
      let ensured: Promise<boolean> | undefined, checked: Promise<boolean> | undefined, reconnected: Promise<boolean> | undefined;
      try {
        await waitPaused(rebuildSql);
        const closesAtPause = marks.filter(m => m.sql === 'close').length;
        const probesAtPause = marks.filter(m => m.sql === 'SELECT 1 FROM DUAL').length;
        const held = databaseService.getConnection(instanceId);
        if (!held) throw new Error('Dameng session missing while the owner is running');
        held.connected = false;
        ensured = track(databaseService.ensureConnectionAlive(instanceId));
        checked = track(databaseService.checkConnectionAlive(instanceId));
        reconnected = track(databaseService.reconnect(instanceId));
        await new Promise(r => setTimeout(r, 300));
        expect(marks.filter(m => m.sql === 'close')).toHaveLength(closesAtPause);
        expect(marks.filter(m => m.sql === 'SELECT 1 FROM DUAL')).toHaveLength(probesAtPause);
        expect(await witnessRows(`SELECT ID FROM ${rebuild}`)).toEqual([[1]]);
      } finally { releaseHeldPause(); }
      expect(await rebuilding).toMatchObject({ success: true, executionState: 'succeeded', retryable: false });
      expect(await witnessRows(`SELECT ID FROM ${rebuild}`)).toEqual([[2]]);
      if (!ensured || !checked || !reconnected) throw new Error('production reconnect probes did not start');
      expect([await ensured, await checked, await reconnected]).toEqual([true, true, true]);
      const commitAt = marks.map(m => m.sql).lastIndexOf('commit'), closeAt = marks.findIndex(m => m.sql === 'close');
      expect(commitAt).toBeGreaterThanOrEqual(0); expect(closeAt).toBeGreaterThan(commitAt);
      expect(await witnessRows(`SELECT ID FROM ${sentinel}`)).toEqual([[1]]);
    } catch (err) {
      bodyError = err;
    } finally {
      releaseHeldPause();
      await Promise.allSettled(inflight);
      const problems: string[] = [];
      try {
        if (witness) {
          await dropRegisteredStatements(registeredDropStatements(created), async sql => { await witness.execute(sql, [], { autoCommit: true }); });
          for (const item of created) if ((await witnessRows(item.existsSql)).length) throw new Error(`cleanup left ${item.drop}`);
        }
        if (sentinelReady) {
          let sentinelErr = '';
          try {
            const sr = await witnessRows(`SELECT ID FROM ${sentinel}`);
            if (sr.length !== 1 || String(sr[0][0]) !== '1') throw new Error('sentinel table was removed');
          } catch (err) { sentinelErr = redact(cred, err); }
          await witness.execute(`DROP TABLE ${sentinel}`, [], { autoCommit: true });
          if ((await witnessRows(`SELECT OBJECT_NAME FROM ALL_OBJECTS WHERE OBJECT_NAME = '${sentinel}' AND OWNER = (SELECT USER FROM DUAL)`)).length) throw new Error('sentinel table cleanup failed');
          if (sentinelErr) throw new Error(sentinelErr);
        }
      } catch (err) { problems.push(redact(cred, err)); }
      if (platformPool) {
        const pool = platformPool;
        try {
          for (const id of ownedHistoryIds) await pool.query('DELETE FROM sql_execution_history WHERE id = ? AND username = ?', [id, auditUser]);
          if (ownedHistoryIds.length && ((await pool.query(`SELECT id FROM sql_execution_history WHERE id IN (${ownedHistoryIds.map(() => '?').join(',')})`, ownedHistoryIds))[0] as unknown[]).length) throw new Error('owned audit rows remain');
          if (sentinelHistoryId) {
            if (((await pool.query('SELECT id FROM sql_execution_history WHERE id = ?', [sentinelHistoryId]))[0] as unknown[]).length !== 1) throw new Error('sentinel audit row was deleted');
            await pool.query('DELETE FROM sql_execution_history WHERE id = ? AND username = ?', [sentinelHistoryId, auditUser]);
            if (((await pool.query('SELECT id FROM sql_execution_history WHERE id = ?', [sentinelHistoryId]))[0] as unknown[]).length) throw new Error('sentinel audit cleanup failed');
          }
        } catch (err) { problems.push(redact(cred, err)); }
        finally { auditLogManager.setPersistentStore(memoryAuditLogStore); await pool.end(); platformPool = null; }
      }
      if (bodyError || problems.length) throw new Error([bodyError ? redact(cred, bodyError) : '', problems.length ? `cleanup: ${problems.join('; ')}` : ''].filter(Boolean).join(' | '));
    }
  }, 90_000);
});
