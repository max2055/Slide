/** Real MySQL statement timeout for MAX-373 / GitHub #598 (opt-in 127.0.0.1:3308). */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import mysql, { type RowDataPacket } from 'mysql2/promise';
import { afterAll, describe, expect, it, vi } from 'vitest';

const enabled = process.env.SLIDE_MYSQL_STATEMENT_TIMEOUT_INTEGRATION === '1';

export function resolveMysqlTimeoutProfile(env: NodeJS.ProcessEnv): string | null {
  if (env.SLIDE_MYSQL_STATEMENT_TIMEOUT_INTEGRATION !== '1') return null;
  const profilePath = env.SLIDE_CONNECTION_PROFILES;
  if (!profilePath) throw new Error('SLIDE_MYSQL_STATEMENT_TIMEOUT_INTEGRATION=1 requires SLIDE_CONNECTION_PROFILES to name the credential profile file. Default collection does not read credentials.');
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

import { auditLogManager } from './audit/audit-log.js';
import { databaseService } from './database-service.js';
import { sqlExecutor } from './sql-executor.js';

const instanceId = 3_730_000_000 + (process.pid % 100_000);
const redact = (s: string, err: unknown) => { const m = err instanceof Error ? err.message : String(err); return s ? m.split(s).join('[redacted]') : m; };
const successorSql = (marker: string) => `UPDATE s SET note = '${marker}' WHERE id = 1`;
const execCtx = (operationId: string, timeoutMs = 5000) => ({ approvalGrant: { approvalRequestId: 598, reviewerId: 9, operationId }, timeoutMs, userId: '9', username: 'max373' });

type StatementWatch = {
  overlap: number; samples: number; originalSeenAtMs: number | null; stopEvidenceAtMs: number | null; successorSeenAtMs: number | null;
  transitions: Array<{ atMs: number; original: boolean; successor: boolean; originalTrx: boolean }>;
  statementTimers: { originalEnd: string; successorStart: string; ordered: boolean } | { unavailable: string } | null;
};

function loadMysql3308Profile() {
  const path = resolveMysqlTimeoutProfile(process.env);
  if (!path) throw new Error('integration started without SLIDE_MYSQL_STATEMENT_TIMEOUT_INTEGRATION=1');
  const p = (JSON.parse(fs.readFileSync(path, 'utf8')) as { 'mysql-test'?: { host?: string; port?: number; user?: string; password?: string } })['mysql-test'];
  if (!p?.host || !p.user || !p.password) throw new Error('mysql-test profile is incomplete');
  if (p.host !== '127.0.0.1' || Number(p.port) !== 3308) throw new Error('mysql-test profile must target 127.0.0.1:3308');
  return { host: p.host, port: Number(p.port), user: p.user, secret: p.password };
}

async function holdSideRow(conn: mysql.Connection) {
  await conn.query('ROLLBACK').catch(() => undefined);
  await conn.beginTransaction();
  await conn.query('SELECT note FROM s WHERE id = 1 FOR UPDATE');
}

async function visibleThreads(conn: mysql.Connection, marker: string): Promise<number[]> {
  const [rows] = await conn.query<RowDataPacket[]>('SELECT ID AS id, INFO AS info FROM information_schema.processlist');
  return rows.filter(r => { const info = String(r.info ?? ''); return info.includes(marker) && !info.includes('information_schema.processlist'); }).map(r => Number(r.id));
}

async function waitForMarker(conn: mysql.Connection, marker: string): Promise<number[]> {
  const deadline = Date.now() + 4_000;
  while (Date.now() < deadline) {
    const ids = await visibleThreads(conn, marker);
    if (ids.length) return ids;
    await new Promise(r => setTimeout(r, 40));
  }
  throw new Error(`timed out waiting for ${marker}`);
}

async function watchStatementOrder<T>(watcher: mysql.Connection, originalMarker: string, successorMarker: string, work: Promise<T>, onSuccessorVisible?: () => Promise<void>): Promise<StatementWatch & { value: T }> {
  const started = Date.now(), transitions: StatementWatch['transitions'] = [];
  let overlap = 0, samples = 0, originalSeenAtMs: number | null = null, stopEvidenceAtMs: number | null = null, successorSeenAtMs: number | null = null, closed = false, released = false, previous = '';
  const loop = (async () => {
    while (!closed) {
      let releaseNow = false;
      try {
        const [rows] = await watcher.query<RowDataPacket[]>('SELECT INFO AS info FROM information_schema.processlist');
        const atMs = Date.now() - started, infos = rows.map(r => String(r.info ?? ''));
        const original = infos.some(i => i.includes(originalMarker) && !i.includes('information_schema.processlist'));
        const successor = infos.some(i => i.includes(successorMarker) && !i.includes('information_schema.processlist'));
        samples++;
        if (original && originalSeenAtMs === null) originalSeenAtMs = atMs;
        if (successor && successorSeenAtMs === null) successorSeenAtMs = atMs;
        if (original && successor) overlap++;
        if (originalSeenAtMs !== null && !original && stopEvidenceAtMs === null) stopEvidenceAtMs = atMs;
        if (successor && !released) { released = true; releaseNow = true; }
        const key = `${original}:${successor}`;
        if (key !== previous) { transitions.push({ atMs, original, successor, originalTrx: false }); previous = key; }
      } catch { /* watcher closing */ }
      if (releaseNow && onSuccessorVisible) await onSuccessorVisible();
      if (!closed) await new Promise(r => setTimeout(r, 10));
    }
  })();
  let value: T;
  try { value = await work; } finally { closed = true; await loop; }
  let statementTimers: StatementWatch['statementTimers'] = null;
  try {
    const [history] = await watcher.query<RowDataPacket[]>(
      `SELECT SQL_TEXT AS sqlText, TIMER_START AS timerStart, TIMER_END AS timerEnd FROM performance_schema.events_statements_history_long
       WHERE SQL_TEXT LIKE ? OR SQL_TEXT LIKE ? ORDER BY TIMER_START`, [`%${originalMarker}%`, `%${successorMarker}%`]);
    const usable = history.filter(r => { const t = String(r.sqlText ?? ''); return !t.includes('events_statements_history') && !t.includes('information_schema.processlist'); });
    const orig = usable.filter(r => String(r.sqlText).includes(originalMarker) && !String(r.sqlText).includes(successorMarker));
    const succ = usable.filter(r => String(r.sqlText).includes(successorMarker));
    if (!orig.length || !succ.length) statementTimers = { unavailable: `history rows original=${orig.length} successor=${succ.length}` };
    else {
      const originalEnd = BigInt(String(orig.at(-1)?.timerEnd ?? '0')), successorStart = BigInt(String(succ.at(-1)?.timerStart ?? '0'));
      statementTimers = { originalEnd: originalEnd.toString(), successorStart: successorStart.toString(), ordered: successorStart > originalEnd };
    }
  } catch (err) { statementTimers = { unavailable: err instanceof Error ? err.message : String(err) }; }
  return { value, overlap, samples, originalSeenAtMs, stopEvidenceAtMs, successorSeenAtMs, transitions, statementTimers };
}

const statementConsumers = ['events_statements_current', 'events_statements_history', 'events_statements_history_long'];
async function enableStatementHistory(conn: mysql.Connection): Promise<() => Promise<void>> {
  const ph = statementConsumers.map(() => '?').join(',');
  const [consumers] = await conn.query<RowDataPacket[]>(`SELECT NAME AS name, ENABLED AS enabled FROM performance_schema.setup_consumers WHERE NAME IN (${ph})`, statementConsumers);
  const [instruments] = await conn.query<RowDataPacket[]>("SELECT NAME AS name, ENABLED AS enabled, TIMED AS timed FROM performance_schema.setup_instruments WHERE NAME LIKE 'statement/%' AND (ENABLED <> 'YES' OR TIMED <> 'YES')");
  await conn.query(`UPDATE performance_schema.setup_consumers SET ENABLED = 'YES' WHERE NAME IN (${ph})`, statementConsumers);
  await conn.query("UPDATE performance_schema.setup_instruments SET ENABLED = 'YES', TIMED = 'YES' WHERE NAME LIKE 'statement/%'");
  return async () => {
    for (const r of consumers) await conn.query('UPDATE performance_schema.setup_consumers SET ENABLED = ? WHERE NAME = ?', [r.enabled, r.name]);
    for (const r of instruments) await conn.query('UPDATE performance_schema.setup_instruments SET ENABLED = ?, TIMED = ? WHERE NAME = ?', [r.enabled, r.timed, r.name]);
  };
}

function expectStopBeforeSuccessor(order: StatementWatch) {
  expect(order.overlap, JSON.stringify(order.transitions)).toBe(0);
  expect(order.samples).toBeGreaterThan(0);
  expect(order.originalSeenAtMs).not.toBeNull();
  expect(order.stopEvidenceAtMs).not.toBeNull();
  expect(order.successorSeenAtMs).not.toBeNull();
  expect(order.successorSeenAtMs!).toBeGreaterThanOrEqual(order.stopEvidenceAtMs!);
}

async function seedTimeoutSchema(admin: mysql.Connection, schema: string, targetId: number, name: string, p: ReturnType<typeof loadMysql3308Profile>) {
  await admin.query(`CREATE DATABASE \`${schema}\``);
  await admin.query(`CREATE TABLE \`${schema}\`.t (id INT PRIMARY KEY, note VARCHAR(64)) ENGINE=InnoDB`);
  await admin.query(`INSERT INTO \`${schema}\`.t (id, note) VALUES (1, 'original')`);
  await admin.query(`CREATE TABLE \`${schema}\`.s (id INT PRIMARY KEY, note VARCHAR(64)) ENGINE=InnoDB`);
  await admin.query(`INSERT INTO \`${schema}\`.s (id, note) VALUES (1, 'side')`);
  const opened = await databaseService.addConnection(targetId, name, { host: p.host, port: p.port, user: p.user, password: p.secret, database: schema, db_type: 'mysql' });
  if (!opened) throw new Error('MySQL addConnection failed');
}

async function runWatchedCase(opts: {
  id: number; admin: mysql.Connection; gate: mysql.Connection; watcher: mysql.Connection; schema: string;
  marker: string; followMarker: string; opId: string; followOpId: string; sql: string; timeoutMs: number;
}) {
  await holdSideRow(opts.gate);
  const started = Date.now();
  const update = sqlExecutor.executeSql(opts.id, opts.sql, execCtx(opts.opId, opts.timeoutMs));
  const threads = await waitForMarker(opts.admin, opts.marker);
  const watched = await watchStatementOrder(opts.watcher, opts.marker, opts.followMarker, (async () => {
    let followFinishedFirst = false, done = false;
    const follow = sqlExecutor.executeSql(opts.id, successorSql(opts.followMarker), execCtx(opts.followOpId)).then(r => { if (!done) followFinishedFirst = true; return r; });
    const result = await update;
    done = true;
    return { result, follow: await follow, followFinishedFirst };
  })(), async () => { await opts.gate.query('ROLLBACK'); });
  expectStopBeforeSuccessor(watched);
  const elapsedMs = Date.now() - started;
  const [side] = await opts.admin.query<RowDataPacket[]>(`SELECT note FROM \`${opts.schema}\`.s WHERE id = 1`);
  expect(side[0]?.note).toBe(opts.followMarker);
  expect(watched.value.followFinishedFirst).toBe(false);
  expect(watched.value.follow).toMatchObject({ success: true, executionState: 'succeeded', retryable: false });
  return { ...watched, ...watched.value, threads, elapsedMs };
}

describe('MAX-373 credential injection', () => {
  it('does not resolve a credential path when the integration flag is off', () => {
    expect(resolveMysqlTimeoutProfile({})).toBeNull();
    expect(resolveMysqlTimeoutProfile({ SLIDE_CONNECTION_PROFILES: 'task-owned/profile.json' })).toBeNull();
  });
  it('fails clearly when the integration flag is set without a profile path', () => {
    expect(() => resolveMysqlTimeoutProfile({ SLIDE_MYSQL_STATEMENT_TIMEOUT_INTEGRATION: '1' })).toThrow(/SLIDE_CONNECTION_PROFILES/);
  });
  it('uses only the injected profile path', () => {
    expect(resolveMysqlTimeoutProfile({ SLIDE_MYSQL_STATEMENT_TIMEOUT_INTEGRATION: '1', SLIDE_CONNECTION_PROFILES: 'task-owned/profile.json' })).toBe('task-owned/profile.json');
  });
});

describe.skipIf(!enabled)('MAX-373 real MySQL change timeout', () => {
  const schema = `slide_max373_${process.pid}_${randomBytes(3).toString('hex')}`;
  let secret = '', created = false;
  let admin: mysql.Connection | null = null, holder: mysql.Connection | null = null, gate: mysql.Connection | null = null, watcher: mysql.Connection | null = null;
  let restoreHistory: (() => Promise<void>) | null = null;

  afterAll(async () => {
    for (const [c, sql] of [[holder, 'ROLLBACK'], [holder, 'UNLOCK TABLES'], [gate, 'ROLLBACK']] as const) await c?.query(sql).catch(() => undefined);
    await Promise.all([holder, gate, watcher].map(c => c?.end().catch(() => undefined)));
    if (restoreHistory && admin) await restoreHistory().catch(() => undefined);
    if (created && admin) await admin.query(`DROP DATABASE IF EXISTS \`${schema}\``);
    await admin?.end().catch(() => undefined);
    await databaseService.removeConnection(instanceId).catch(() => undefined);
  });

  it('cancels row locks, metadata locks and a running write, then serves the next statement', async () => {
    const p = loadMysql3308Profile();
    secret = p.secret;
    const connect = () => mysql.createConnection({ host: p.host, port: p.port, user: p.user, password: p.secret, multipleStatements: false });
    try {
      admin = await connect();
      await seedTimeoutSchema(admin, schema, instanceId, 'max373-mysql-timeout', p);
      created = true;
      holder = await connect(); await holder.query(`USE \`${schema}\``);
      gate = await connect(); await gate.query(`USE \`${schema}\``);
      watcher = await connect();
      restoreHistory = await enableStatementHistory(admin);
    } catch (err) { if (err instanceof Error) err.message = redact(secret, err); throw err; }

    const rowMarker = 'max373_row_wait', runMarker = 'max373_run_wait', mdlMarker = 'max373_mdl_col';
    const phases: Record<string, unknown> = {};

    await holder.beginTransaction();
    await holder.query('SELECT note FROM t WHERE id = 1 FOR UPDATE');
    const rowRun = await runWatchedCase({
      id: instanceId, admin, gate, watcher, schema, marker: rowMarker, followMarker: 'max373_follow_row',
      opId: 'max373-row', followOpId: 'max373-follow-row', sql: `UPDATE t SET note = '${rowMarker}' WHERE id = 1`, timeoutMs: 800,
    });
    const remainingRow = await visibleThreads(admin, rowMarker);
    phases.row = { elapsedMs: rowRun.elapsedMs, threads: rowRun.threads, remaining: remainingRow, error: rowRun.result.error, executionState: rowRun.result.executionState, retryable: rowRun.result.retryable, follow: rowRun.follow.success, followFinishedFirst: rowRun.followFinishedFirst, overlap: rowRun.overlap, originalSeenAtMs: rowRun.originalSeenAtMs, stopEvidenceAtMs: rowRun.stopEvidenceAtMs, successorSeenAtMs: rowRun.successorSeenAtMs, transitions: rowRun.transitions, statementTimers: rowRun.statementTimers };
    expect(rowRun.result).toMatchObject({ success: false, executionState: 'unknown', retryable: false });
    expect(rowRun.result.error).toContain('MYSQL_STATEMENT_TIMEOUT');
    expect(rowRun.result.error).toContain('outcome may be unknown');
    expect(rowRun.result.error?.toLowerCase()).not.toContain('rolled back');
    expect(remainingRow).toEqual([]);
    expect(rowRun.threads).toHaveLength(1);
    expect(rowRun.elapsedMs).toBeLessThan(8_000);
    expect((await holder.query<RowDataPacket[]>('SELECT note FROM t WHERE id = 1'))[0][0]?.note).toBe('original');
    await holder.query('ROLLBACK');

    const runStarted = Date.now();
    const runResult = await sqlExecutor.executeSql(instanceId, `UPDATE t SET note = '${runMarker}' WHERE id = 1 AND SLEEP(5) = 0`, execCtx('max373-run', 800));
    const [afterRun] = await admin.query<RowDataPacket[]>(`SELECT note FROM \`${schema}\`.t WHERE id = 1`);
    phases.run = { elapsedMs: Date.now() - runStarted, remaining: await visibleThreads(admin, runMarker), note: afterRun[0]?.note, error: runResult.error, executionState: runResult.executionState };
    expect(runResult).toMatchObject({ success: false, executionState: 'unknown', retryable: false });
    expect(runResult.error).toContain('MYSQL_STATEMENT_TIMEOUT');
    expect(Date.now() - runStarted).toBeLessThan(8_000);
    expect(afterRun[0]?.note).toBe('original');
    expect(phases.run).toMatchObject({ remaining: [] });

    await holder.query('LOCK TABLES t WRITE');
    const mdlStarted = Date.now();
    const mdlResult = await sqlExecutor.executeSql(instanceId, `ALTER TABLE t ADD COLUMN ${mdlMarker} INT NULL`, execCtx('max373-mdl', 800));
    const mdlThreads = await visibleThreads(admin, mdlMarker);
    const [columns] = await admin.query<RowDataPacket[]>('SELECT COLUMN_NAME AS name FROM information_schema.columns WHERE table_schema = ? AND table_name = ? AND column_name = ?', [schema, 't', mdlMarker]);
    phases.mdl = { elapsedMs: Date.now() - mdlStarted, remaining: mdlThreads, columnAdded: columns.length, error: mdlResult.error, executionState: mdlResult.executionState };
    expect(mdlResult).toMatchObject({ success: false, executionState: 'unknown', retryable: false });
    expect(mdlResult.error).toContain('MYSQL_STATEMENT_TIMEOUT');
    expect(Date.now() - mdlStarted).toBeLessThan(8_000);
    expect(columns).toEqual([]); expect(mdlThreads).toEqual([]);
    await holder.query('UNLOCK TABLES');
    await admin.query(`CREATE VIEW \`${schema}\`.max373_slow_read AS SELECT SLEEP(5) AS slept`);

    const pool = databaseService.getConnection(instanceId)?.pool;
    if (!pool) throw new Error('MySQL pool missing after timeout');
    const checked = await pool.getConnection();
    try {
      const [limits] = await checked.query<RowDataPacket[]>(`SELECT @@SESSION.innodb_lock_wait_timeout AS session_innodb, @@GLOBAL.innodb_lock_wait_timeout AS global_innodb, @@SESSION.lock_wait_timeout AS session_mdl, @@GLOBAL.lock_wait_timeout AS global_mdl, @@SESSION.max_execution_time AS session_select`);
      phases.session = limits[0];
      expect(Number(limits[0]?.session_innodb)).toBe(Number(limits[0]?.global_innodb));
      expect(Number(limits[0]?.session_mdl)).toBe(Number(limits[0]?.global_mdl));
      expect(Number(limits[0]?.session_select)).toBe(0);
    } finally { checked.release(); }

    const readStarted = Date.now();
    const slowRead = await sqlExecutor.executeSql(instanceId, 'SELECT slept FROM max373_slow_read', { timeoutMs: 1000, userId: '9', username: 'max373' });
    const nextRead = await sqlExecutor.executeSql(instanceId, 'SELECT note FROM t', { timeoutMs: 2000, userId: '9', username: 'max373' });
    phases.read = { elapsedMs: Date.now() - readStarted, error: slowRead.error, next: nextRead.success, remaining: await visibleThreads(admin, 'max373_slow_read') };
    expect(slowRead.success).toBe(false);
    expect(slowRead.error).not.toContain('MYSQL_STATEMENT_TIMEOUT');
    expect(String(slowRead.error)).toMatch(/maximum statement execution time|Query execution was interrupted/i);
    expect(Date.now() - readStarted).toBeLessThan(8_000);
    expect(nextRead).toMatchObject({ success: true, rows: [{ note: 'original' }] });
    expect(phases.read).toMatchObject({ remaining: [] });

    const audits = await auditLogManager.query({ eventType: 'sql_execution', search: 'max373_', limit: 20 });
    const timeoutAudits = audits.entries.filter(e => String(e.details && (e.details as { errorMessage?: string }).errorMessage).includes('MYSQL_STATEMENT_TIMEOUT'));
    phases.audit = { timeoutRows: timeoutAudits.length, results: timeoutAudits.map(e => e.result), intents: (mocks.finishIntent.mock.calls as unknown as unknown[][]).map(c => [c[0], c[1]]) };
    expect(timeoutAudits.length).toBeGreaterThanOrEqual(3);
    expect(timeoutAudits.every(e => e.result === 'failure')).toBe(true);
    expect((mocks.finishIntent.mock.calls as unknown as unknown[][]).map(c => c[1])).toEqual(['unknown', 'succeeded', 'unknown', 'unknown']);
    expect(mocks.beginIntent).toHaveBeenCalledTimes(4);

    const [trx] = await admin.query<RowDataPacket[]>('SELECT trx_mysql_thread_id AS id FROM information_schema.innodb_trx WHERE trx_query LIKE ?', ['%max373_%']);
    expect(trx).toEqual([]);
    phases.transactions = trx.length;
    if (process.env.MAX373_EVIDENCE_DIR) fs.writeFileSync(`${process.env.MAX373_EVIDENCE_DIR}/phases.json`, `${JSON.stringify(phases, null, 2)}\n`);
    expect(phases.row).toBeTruthy();
  }, 60_000);

  it('stops a real statement when no killer is available and when KILL has no receipt', async () => {
    const p = loadMysql3308Profile();
    const isolatedId = instanceId + 50, isolatedSchema = `slide_max373i_${process.pid}_${randomBytes(3).toString('hex')}`;
    const connect = () => mysql.createConnection({ host: p.host, port: p.port, user: p.user, password: p.secret, multipleStatements: false });
    let localAdmin: mysql.Connection | null = null, localHolder: mysql.Connection | null = null, localGate: mysql.Connection | null = null, orderWatcher: mysql.Connection | null = null;
    let restoreIso: (() => Promise<void>) | undefined, restorePool: (() => void) | undefined, isoCreated = false;
    let small: mysql.Pool | null = null, hanging: mysql.Pool | null = null, transportPool: mysql.Pool | null = null, transportConn: mysql.PoolConnection | null = null;
    const phases: Record<string, unknown> = {};
    const trxCount = async (marker: string) => (await localAdmin!.query<RowDataPacket[]>('SELECT trx_mysql_thread_id AS id FROM information_schema.innodb_trx WHERE trx_query LIKE ?', [`%${marker}%`]))[0].length;

    try {
      localAdmin = await connect();
      await seedTimeoutSchema(localAdmin, isolatedSchema, isolatedId, 'max373-mysql-isolate', p);
      isoCreated = true;
      const record = databaseService.getConnection(isolatedId);
      if (!record?.pool) throw new Error('MySQL pool missing');
      const original = record.pool;
      restorePool = () => { record.pool = original; };
      small = mysql.createPool({ host: p.host, port: p.port, user: p.user, password: p.secret, database: isolatedSchema, connectionLimit: 1, waitForConnections: true });
      record.pool = small;
      localHolder = await connect(); await localHolder.query(`USE \`${isolatedSchema}\``);
      localGate = await connect(); await localGate.query(`USE \`${isolatedSchema}\``);
      orderWatcher = await connect();
      restoreIso = await enableStatementHistory(localAdmin);

      // 1. Row-lock timeout with connectionLimit=1 (no spare killer)
      await localHolder.beginTransaction();
      await localHolder.query('SELECT note FROM t WHERE id = 1 FOR UPDATE');
      const lockRun = await runWatchedCase({ id: isolatedId, admin: localAdmin, gate: localGate, watcher: orderWatcher, schema: isolatedSchema, marker: 'max373_iso_lock', followMarker: 'max373_follow_iso_lock', opId: 'max373-iso-lock', followOpId: 'max373-follow-iso-lock', sql: "UPDATE t SET note = 'max373_iso_lock' WHERE id = 1", timeoutMs: 400 });
      const [lockedNote] = await localHolder.query<RowDataPacket[]>('SELECT note FROM t WHERE id = 1');
      phases.lock = { elapsedMs: lockRun.elapsedMs, remaining: (await visibleThreads(localAdmin, 'max373_iso_lock')).length, transactions: await trxCount('max373_iso_lock'), note: lockedNote[0]?.note, error: lockRun.result.error, executionState: lockRun.result.executionState, retryable: lockRun.result.retryable, followFinishedFirst: lockRun.followFinishedFirst, follow: lockRun.follow.success, overlap: lockRun.overlap, originalSeenAtMs: lockRun.originalSeenAtMs, stopEvidenceAtMs: lockRun.stopEvidenceAtMs, successorSeenAtMs: lockRun.successorSeenAtMs, transitions: lockRun.transitions, statementTimers: lockRun.statementTimers };
      expect(lockRun.result).toMatchObject({ success: false, executionState: 'unknown', retryable: false });
      expect(lockRun.result.error).toContain('MYSQL_STATEMENT_TIMEOUT');
      expect(lockRun.result.error).toContain('outcome may be unknown');
      expect(lockedNote[0]?.note).toBe('original');
      expect(phases.lock).toMatchObject({ remaining: 0, transactions: 0 });
      expect(lockRun.elapsedMs).toBeLessThan(8_000);
      await localHolder.query('ROLLBACK');

      // 2. Running SLEEP write with connectionLimit=1, then 3. Hanging KILL
      for (const [phaseKey, marker, followMarker, opId, followOpId, setupHang] of [
        ['run', 'max373_iso_run', 'max373_follow_iso_run', 'max373-iso-run', 'max373-follow-iso-run', false],
        ['kill', 'max373_iso_kill', 'max373_follow_iso_kill', 'max373-iso-kill', 'max373-follow-iso-kill', true],
      ] as const) {
        if (setupHang) {
          await small?.end(); small = null;
          hanging = mysql.createPool({ host: p.host, port: p.port, user: p.user, password: p.secret, database: isolatedSchema, connectionLimit: 2, waitForConnections: true });
          record.pool = {
            pool: hanging.pool,
            async getConnection() {
              const conn = await hanging!.getConnection();
              return { get threadId() { return conn.threadId; }, query(sql: string, values?: unknown[]) { return String(sql).startsWith('KILL ') ? new Promise(() => undefined) : values === undefined ? conn.query(sql) : conn.query(sql, values); }, ping: () => conn.ping(), release: () => conn.release(), destroy: () => conn.destroy() };
            },
          } as unknown as typeof record.pool;
        }
        const run = await runWatchedCase({ id: isolatedId, admin: localAdmin, gate: localGate, watcher: orderWatcher, schema: isolatedSchema, marker, followMarker, opId, followOpId, sql: `UPDATE t SET note = '${marker}' WHERE id = 1 AND SLEEP(15) = 0`, timeoutMs: 400 });
        await new Promise(r => setTimeout(r, 300));
        const [note] = await localAdmin.query<RowDataPacket[]>(`SELECT note FROM \`${isolatedSchema}\`.t WHERE id = 1`);
        phases[phaseKey] = { elapsedMs: run.elapsedMs, remaining: (await visibleThreads(localAdmin, marker)).length, transactions: await trxCount(marker), note: note[0]?.note, error: run.result.error, executionState: run.result.executionState, retryable: run.result.retryable, followFinishedFirst: run.followFinishedFirst, follow: run.follow.success, overlap: run.overlap, originalSeenAtMs: run.originalSeenAtMs, stopEvidenceAtMs: run.stopEvidenceAtMs, successorSeenAtMs: run.successorSeenAtMs, transitions: run.transitions, statementTimers: run.statementTimers };
        expect(run.result).toMatchObject({ success: false, executionState: 'unknown', retryable: false });
        expect(run.result.error).toContain('MYSQL_STATEMENT_TIMEOUT');
        expect(run.result.error).not.toContain('server stop was not confirmed');
        expect(run.elapsedMs).toBeGreaterThanOrEqual(1_200);
        expect(run.elapsedMs).toBeLessThan(8_000);
        expect(note[0]?.note).toBe('original');
        expect(phases[phaseKey]).toMatchObject({ remaining: 0, transactions: 0 });
      }

      // 4. Controlled client PROTOCOL_CONNECTION_LOST while real 3308 lock-wait stays running
      const transportMarker = 'max373_iso_transport';
      let rejectTransport: ((err: Error) => void) | undefined, workerDestroyed = false, workerReleased = false;
      transportPool = mysql.createPool({ host: p.host, port: p.port, user: p.user, password: p.secret, database: isolatedSchema, connectionLimit: 2, waitForConnections: true });
      record.pool = {
        pool: transportPool.pool,
        async getConnection() {
          const conn = await transportPool!.getConnection();
          const worker = { current: false };
          return {
            get threadId() { return conn.threadId; }, ping: () => conn.ping(),
            query(sql: string, values?: unknown[]) {
              const text = String(sql);
              if (text.includes(transportMarker)) { worker.current = true; transportConn = conn; void conn.query(text).catch(() => undefined); return new Promise<never>((_, rej) => { rejectTransport = rej; }); }
              if (text.startsWith('KILL ')) { rejectTransport?.(Object.assign(new Error('Connection lost'), { code: 'PROTOCOL_CONNECTION_LOST', fatal: true })); return Promise.resolve([[], []]); }
              return values === undefined ? conn.query(text) : conn.query(text, values);
            },
            release() { if (worker.current) workerReleased = true; conn.release(); },
            destroy() { if (worker.current) { workerDestroyed = true; return; } conn.destroy(); },
          };
        },
      } as unknown as typeof record.pool;

      const intentsBefore = mocks.beginIntent.mock.calls.length;
      await localHolder.query('ROLLBACK').catch(() => undefined);
      await localHolder.beginTransaction();
      await localHolder.query('SELECT note FROM t WHERE id = 1 FOR UPDATE');
      const transportUpdate = sqlExecutor.executeSql(isolatedId, `UPDATE t SET note = '${transportMarker}' WHERE id = 1`, execCtx('max373-iso-transport', 30_000));
      const transportSeen = Date.now(), visibleDeadline = Date.now() + 4_000;
      let transportRunning = 0;
      while (Date.now() < visibleDeadline) {
        transportRunning = (await visibleThreads(localAdmin, transportMarker)).length;
        if (transportRunning && transportConn?.threadId && rejectTransport) break;
        await new Promise(r => setTimeout(r, 20));
      }
      if (!transportRunning || !transportConn?.threadId || !rejectTransport) throw new Error('transport statement did not reach processlist');
      await new Promise(r => setTimeout(r, 250));
      const trxLook = await connect();
      let transportTransactions = 0;
      try {
        const trxDeadline = Date.now() + 2_000;
        while (Date.now() < trxDeadline) {
          const [rows] = await trxLook.query<RowDataPacket[]>(`SELECT COUNT(*) AS transactions FROM information_schema.innodb_trx WHERE trx_mysql_thread_id = ${Number(transportConn.threadId)}`);
          if ((transportTransactions = Number(rows[0]?.transactions ?? 0)) > 0) break;
          await new Promise(r => setTimeout(r, 50));
        }
      } finally { await trxLook.end().catch(() => undefined); }
      if (transportTransactions < 1) throw new Error('transport statement was not waiting in a transaction');

      rejectTransport(Object.assign(new Error('Connection lost'), { code: 'PROTOCOL_CONNECTION_LOST', fatal: true }));
      const transportResult = await transportUpdate;
      const transportFollow = await sqlExecutor.executeSql(isolatedId, successorSql('max373_follow_iso_transport'), execCtx('max373-follow-iso-transport'));
      const transportStill = (await visibleThreads(localAdmin, transportMarker)).length;
      const transportSuccessor = (await visibleThreads(localAdmin, 'max373_follow_iso_transport')).length;
      expect(transportResult).toMatchObject({ success: false, executionState: 'unknown', retryable: false });
      expect(transportResult.error).toContain('server stop was not confirmed');
      expect(transportResult.error).not.toContain('Connection lost');
      expect(transportFollow).toMatchObject({ success: false, executionState: 'not_started', retryable: false });
      expect(transportFollow.error).toContain('MYSQL_INSTANCE_ISOLATED');
      expect(transportFollow.error).toContain('was not sent');
      expect(transportStill).toBeGreaterThan(0); expect(transportSuccessor).toBe(0);
      expect(transportTransactions).toBeGreaterThan(0); expect(workerDestroyed).toBe(true); expect(workerReleased).toBe(false);
      const [transportNote] = await localAdmin.query<RowDataPacket[]>(`SELECT note FROM \`${isolatedSchema}\`.t WHERE id = 1`);
      expect(transportNote[0]?.note).toBe('original');

      const threadId = Number(transportConn.threadId);
      const holderId = Number((await localHolder.query<RowDataPacket[]>('SELECT CONNECTION_ID() AS id'))[0][0]?.id);
      await localHolder.query('ROLLBACK').catch(() => undefined);
      await localAdmin.query(`KILL CONNECTION ${threadId}`);
      if (Number.isInteger(holderId) && holderId > 0) await localAdmin.query(`KILL CONNECTION ${holderId}`).catch(() => undefined);
      const stuck = transportConn; transportConn = null;
      try { stuck.destroy(); } catch { /* already closed */ }
      await new Promise(r => setTimeout(r, 1_500));
      const clearLook = await connect();
      try {
        const [[cmdRow]] = await clearLook.query<RowDataPacket[]>(`SELECT COMMAND AS command FROM information_schema.processlist WHERE ID = ${threadId}`);
        const [[trxRow]] = await clearLook.query<RowDataPacket[]>(`SELECT COUNT(*) AS transactions FROM information_schema.innodb_trx WHERE trx_mysql_thread_id = ${threadId}`);
        const clearCommand = String(cmdRow?.command ?? 'absent'), clearTrx = Number(trxRow?.transactions ?? 0);
        if (clearTrx !== 0 || (clearCommand !== 'absent' && clearCommand.toLowerCase() !== 'sleep')) throw new Error(`transport session did not stop after KILL (command=${clearCommand}, trx=${clearTrx})`);
      } finally { await clearLook.end().catch(() => undefined); }

      const recovered = await sqlExecutor.executeSql(isolatedId, "UPDATE t SET note = 'max373_transport_recovered' WHERE id = 1", execCtx('max373-iso-transport-recovered', 400));
      const [recoveredNote] = await localAdmin.query<RowDataPacket[]>(`SELECT note FROM \`${isolatedSchema}\`.t WHERE id = 1`);
      const transportAudits = await auditLogManager.query({ eventType: 'sql_execution', search: transportMarker, limit: 10 });
      phases.transport = { fault: 'controlled client PROTOCOL_CONNECTION_LOST after the real lock-wait was visible; socket left open', server: 'real 3308 processlist Query and innodb_trx before the follow; KILL CONNECTION only after that refusal', elapsedMs: Date.now() - transportSeen, transactions: transportTransactions, stillRunningWhenFollowReturned: transportStill, successorThreads: transportSuccessor, noteBeforeRecovery: transportNote[0]?.note, noteAfterRecovery: recoveredNote[0]?.note, error: transportResult.error, follow: transportFollow.error, recovered: recovered.success, workerDestroyed, workerReleased, audits: transportAudits.entries.map(e => e.result) };
      expect(recovered).toMatchObject({ success: true, executionState: 'succeeded', retryable: false });
      expect(recoveredNote[0]?.note).toBe('max373_transport_recovered');
      expect(transportAudits.entries.some(e => e.result === 'failure')).toBe(true);
      expect((mocks.beginIntent.mock.calls as unknown as Array<[unknown, { operationId: string }]>).slice(intentsBefore).map(c => c[1].operationId)).toEqual(['max373-iso-transport', 'max373-iso-transport-recovered']);
      expect(mocks.finishIntent).toHaveBeenCalledWith('max373-iso-transport', 'unknown', expect.anything());
      expect(mocks.finishIntent).not.toHaveBeenCalledWith('max373-iso-transport', 'succeeded', expect.anything());
      await transportPool.end(); transportPool = null;
      record.pool = original;
      if (process.env.MAX373_EVIDENCE_DIR) fs.writeFileSync(`${process.env.MAX373_EVIDENCE_DIR}/isolate-phases.json`, `${JSON.stringify(phases, null, 2)}\n`);
    } catch (err) { if (err instanceof Error) err.message = redact(p.secret, err); throw err; } finally {
      if (localAdmin) await restoreIso?.().catch(() => undefined);
      restorePool?.();
      for (const c of [localHolder, localGate]) await c?.query('ROLLBACK').catch(() => undefined);
      await Promise.all([localHolder, localGate, orderWatcher].map(c => c?.end().catch(() => undefined)));
      if (isoCreated && localAdmin) await localAdmin.query(`DROP DATABASE IF EXISTS \`${isolatedSchema}\``).catch(() => undefined);
      if (transportConn && localAdmin) {
        const stuckId = Number(transportConn.threadId);
        if (Number.isInteger(stuckId) && stuckId > 0) await localAdmin.query(`KILL QUERY ${stuckId}`).catch(() => undefined);
        try { transportConn.destroy(); } catch { /* closing */ }
      }
      await Promise.all([localAdmin, small, hanging, transportPool].map(x => x?.end().catch(() => undefined)));
      await databaseService.removeConnection(isolatedId).catch(() => undefined);
    }
  }, 60_000);
});
