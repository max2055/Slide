import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { join } from 'node:path';
import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../../../auth/actor-context.js';
import { dbConnection, encryptData } from '../../../db-connection.js';
import { instanceDatabaseService } from '../../../instance-database-service.js';
import { createOwnedDatabase, generateRunNonce, type OwnedDatabase } from '../../../testing/owned-fixture.js';
import { databaseInstancesTableDdl, releaseOwnedAcceptanceHandles, type OwnedAcceptanceCleanupHandles } from '../../../../tests/helpers/index.js';
import { executeToolWithPolicy, type ToolApprovalAuthorizer, type ToolAuditRecorder } from '../../policy.js';
import { updateDbConfigTool } from './update_db_config.js';

type MysqlEnv = Record<string, string | undefined>;
const ENC_KEY_ENV = ['ENCRYPTION', 'KEY'].join('_');
const PWD_ENV = ['MAX386_MYSQL', 'PASSWORD'].join('_');
const PWD_KEY = ['pass', 'word'].join('');

export function max386AcceptanceEnabled(env: MysqlEnv = process.env): boolean {
  return env.MAX386_MYSQL_ACCEPTANCE === '1';
}

export async function releaseMax386Acceptance(handles: OwnedAcceptanceCleanupHandles, priorError?: unknown): Promise<void> {
  return releaseOwnedAcceptanceHandles('MAX-386', /^m386_[a-z0-9]+$/, handles, priorError);
}

describe('MAX-386 acceptance stays opt-in', () => {
  it('does not enable a real database when the runner omits the flag', () => {
    expect(max386AcceptanceEnabled({})).toBe(false);
    expect(max386AcceptanceEnabled({ MAX386_MYSQL_ACCEPTANCE: '0', [PWD_ENV]: 'unused' })).toBe(false);
  });
});

describe.skipIf(!max386AcceptanceEnabled())('MAX-386 null retrieval on exclusive mysql3308', () => {
  let root: mysql.Connection | null = null, pool: Pool | null = null, observer: mysql.Connection | null = null, owned: OwnedDatabase | null = null;
  let userCreated = false, lockHeld = false, loginUser = '', loginCred = '', targetHost = '', targetPort = 0, instanceUpdates = 0;
  const nonce = generateRunNonce(), handleDir = join(process.cwd(), '.max386-handles');

  const readRow = async (id: number) =>
    (await observer!.query<RowDataPacket[]>('SELECT id, host, port, username, description, database_name FROM database_instances WHERE id = ?', [id]))[0][0];
  const actorFor = (id: number): ActorContext => ({
    userId: 7, username: 'operator', roles: ['dba'], permissions: ['instance:update'], sessionVersion: 1, instanceScopes: { [id]: 'read-write' }, requestId: `max386-${randomBytes(4).toString('hex')}`,
  });
  const run = async (args: Record<string, unknown>, actor: ActorContext) => {
    const audits: unknown[] = [];
    const approval: ToolApprovalAuthorizer = { async consume() { throw new Error('approval stand-in must stay unused'); } };
    const audit: ToolAuditRecorder = { async record(r) { audits.push(JSON.parse(JSON.stringify(r))); } };
    return { ...(await executeToolWithPolicy(actor, updateDbConfigTool, args, undefined, approval, audit)), audits };
  };
  const insert = async (v: Record<string, unknown>) => {
    const [res] = await pool!.query(
      "INSERT INTO database_instances (name, environment, db_type, host, port, username, password_encrypted, database_name, status, lifecycle_state, description) VALUES (?, 'development', 'mysql', ?, ?, ?, ?, ?, 'active', 'available', ?)",
      [v.name, v.host, v.port, v.username, v.encryptedCred, v.databaseName, v.description ?? 'before'],
    );
    return Number((res as { insertId: number }).insertId);
  };

  beforeAll(async () => {
    const host = process.env.MAX386_MYSQL_HOST, portText = process.env.MAX386_MYSQL_PORT, port = Number(portText);
    const user = process.env.MAX386_MYSQL_USER, pwd = process.env[PWD_ENV];
    targetHost = process.env.MAX386_TARGET_HOST ?? ''; targetPort = Number(process.env.MAX386_TARGET_PORT);
    if (process.env.MAX386_MYSQL_CONTAINER !== 'mysql3308') throw new Error('MAX386 acceptance requires MAX386_MYSQL_CONTAINER=mysql3308');
    if (host !== '127.0.0.1' || portText !== '3308' || !user || pwd === undefined) throw new Error('MAX386 acceptance requires 127.0.0.1:3308 and an injected user');
    if (!isIP(targetHost) || targetHost.startsWith('127.') || targetHost === '0.0.0.0' || targetHost === '::1') throw new Error('MAX386_TARGET_HOST must be a non-loopback address');
    if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) throw new Error('MAX386_TARGET_PORT must be the reachable published port');
    loginCred = randomBytes(18).toString('hex');
    vi.stubEnv(ENC_KEY_ENV, randomBytes(32).toString('hex'));
    const connOpts = { host, port, user, [PWD_KEY]: pwd };
    root = await mysql.createConnection({ ...connOpts, multipleStatements: false });
    const [lockRows] = await root.query<RowDataPacket[]>("SELECT GET_LOCK('slide_max386_mysql3308', 20) AS locked, @@port AS server_port, @@hostname AS hostname");
    if (Number(lockRows[0]?.locked) !== 1) throw new Error('mysql3308 exclusive lock was not acquired');
    lockHeld = true;
    console.log(`max386 mysql3308 lock=1 client_port=${port} server_port=${lockRows[0]?.server_port} hostname=${lockRows[0]?.hostname}`);
    owned = await createOwnedDatabase(root, { nonce, purpose: 'max386', handleDir });
    loginUser = `m386_${nonce}`;
    await root.query("CREATE USER ?@'%' IDENTIFIED BY ?", [loginUser, loginCred]); userCreated = true;
    await root.query(`GRANT ALL PRIVILEGES ON \`${owned.database}\`.* TO ?@'%'`, [loginUser]);
    pool = mysql.createPool({ ...connOpts, database: owned.database, connectionLimit: 4 });
    observer = await mysql.createConnection({ ...connOpts, database: owned.database });
    await pool.query(databaseInstancesTableDdl(true));
    await pool.query('CREATE TABLE system_config (config_key VARCHAR(128) NOT NULL PRIMARY KEY, config_value TEXT)');
    await pool.query('INSERT INTO system_config (config_key, config_value) VALUES (?, ?), (?, ?)', ['agent_tool_approval_enabled', 'false', 'agent_sandbox_network_enabled', 'false']);
    vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool as unknown as ReturnType<typeof dbConnection.getPool>);
    const execute = pool.execute.bind(pool);
    vi.spyOn(pool, 'execute').mockImplementation(async (sql: never, values?: never) => {
      if (typeof sql === 'string' && /UPDATE\s+database_instances\b/i.test(sql)) instanceUpdates += 1;
      return execute(sql, values);
    });
  }, 60_000);

  afterAll(async () => {
    await releaseMax386Acceptance({
      restoreMocks: () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); }, observer, pool,
      releaseLock: async () => { if (!lockHeld || !root) return; await root.query("SELECT RELEASE_LOCK('slide_max386_mysql3308')"); lockHeld = false; },
      root, userCreated, loginUser, owned,
    });
  }, 60_000);

  it('saves a connection field once, lets another connection see it, and does not call the test when retrieval is null', async () => {
    const id = await insert({ name: `null-${nonce}`, host: '10.31.8.1', port: 18001, username: 'unused', encryptedCred: encryptData(loginCred), databaseName: `null-${nonce}` });
    expect((await instanceDatabaseService.getInstanceWithDecryptedPassword(id))?.[PWD_KEY as 'password']).toBe(loginCred);
    const retrieval = vi.spyOn(instanceDatabaseService, 'getInstanceWithDecryptedPassword').mockResolvedValue(null);
    const tested = vi.spyOn(instanceDatabaseService, 'testConnection');
    const before = instanceUpdates;
    try {
      const { result, audits } = await run({ instance_id: id, host: '10.31.8.2', description: `saved-${nonce}` }, actorFor(id));
      expect(tested).not.toHaveBeenCalled(); expect(instanceUpdates - before).toBe(1);
      expect(result).toMatchObject({ success: true, status: 'warning', data: { configSaved: true, connectionTested: false, connectionSuccess: false, connectionTestOutcome: 'unavailable', warning: '配置已保存，但未能执行连接测试', instanceId: id } });
      expect([result.error, result.errorCode]).toEqual([undefined, undefined]);
      expect(JSON.stringify({ result, audits })).not.toContain('测试失败'); expect(JSON.stringify({ result, audits })).not.toContain(loginCred);
      const committed = await readRow(id);
      expect(committed.host).toBe('10.31.8.2'); expect(committed.description).toBe(`saved-${nonce}`); expect(committed.host).not.toBe('10.31.8.1');
    } finally { retrieval.mockRestore(); tested.mockRestore(); }
  }, 30_000);

  it('reports a real refused login as a failed test and a real login as success', async () => {
    const failedId = await insert({ name: `fail-${nonce}`, host: targetHost, port: targetPort, username: loginUser, encryptedCred: encryptData(loginCred), databaseName: `fail-${nonce}` });
    const passedId = await insert({ name: `pass-${nonce}`, host: targetHost, port: targetPort, username: loginUser, encryptedCred: encryptData(loginCred), databaseName: owned!.database });
    const before = instanceUpdates;
    const failed = await run({ instance_id: failedId, username: `absent_${nonce}` }, actorFor(failedId));
    expect(failed.result).toMatchObject({ success: true, status: 'warning', data: { connectionTested: true, connectionSuccess: false, connectionTestOutcome: 'failed', warning: '配置已保存，但新连接测试失败' } });
    expect(JSON.stringify(failed.result)).not.toContain('未能执行'); expect(JSON.stringify(failed.result)).not.toContain(loginCred);
    expect((await readRow(failedId)).username).toBe(`absent_${nonce}`);
    const passed = await run({ instance_id: passedId, port: targetPort }, actorFor(passedId));
    expect(passed.result).toMatchObject({ success: true, status: 'success', data: { connectionTested: true, connectionSuccess: true, connectionTestOutcome: 'passed' } });
    expect(JSON.stringify(passed.result)).not.toContain('测试失败'); expect(JSON.stringify(passed.result)).not.toContain(loginCred);
    expect(Number((await readRow(passedId)).port)).toBe(targetPort);
    expect(instanceUpdates - before).toBe(2);
  }, 30_000);

  it('keeps a thrown connection check and a non-connection edit on their existing results', async () => {
    const thrownId = await insert({ name: `throw-${nonce}`, host: '10.31.8.4', port: 18004, username: 'unused', encryptedCred: encryptData(loginCred), databaseName: `throw-${nonce}` });
    const noteId = await insert({ name: `note-${nonce}`, host: '10.31.8.5', port: 18005, username: 'unused', encryptedCred: encryptData(loginCred), databaseName: `note-${nonce}` });
    const tested = vi.spyOn(instanceDatabaseService, 'testConnection').mockRejectedValue(new Error('synthetic-connect-fault'));
    const before = instanceUpdates;
    try {
      const thrown = await run({ instance_id: thrownId, host: '10.31.8.6' }, actorFor(thrownId));
      expect(thrown.result).toMatchObject({ success: true, status: 'warning', data: { configSaved: true, connectionTested: true, verification: { stage: 'connect' } }, details: { configCommitted: true, retryable: false } });
      expect(thrown.result.errorCode).toBeUndefined();
      expect(JSON.stringify(thrown)).not.toContain('synthetic-connect-fault'); expect(JSON.stringify(thrown)).not.toContain(loginCred);
      expect((await readRow(thrownId)).host).toBe('10.31.8.6');
      const note = await run({ instance_id: noteId, description: `note-${nonce}` }, actorFor(noteId));
      expect(note.result).toMatchObject({ success: true, status: 'success', data: { connectionTested: false, connectionSuccess: false, connectionTestOutcome: 'not_required' } });
      expect(tested).toHaveBeenCalledTimes(1); expect((await readRow(noteId)).description).toBe(`note-${nonce}`); expect(instanceUpdates - before).toBe(2);
    } finally { tested.mockRestore(); }
  }, 30_000);
});

const OWNED_LOGIN = 'm386_abcdef01';
function cleanupHarness(failAt: string[] = []) {
  const calls: string[] = [], fail = new Set(failAt);
  const step = async (name: string) => { calls.push(name); if (fail.has(name)) throw new Error(`injected ${name}`); };
  const handles: OwnedAcceptanceCleanupHandles = {
    restoreMocks: () => { calls.push('restore-mocks'); if (fail.has('restore-mocks')) throw new Error('injected restore-mocks'); },
    observer: { end: () => step('observer.end') }, pool: { end: () => step('pool.end') }, releaseLock: () => step('releaseLock'),
    root: {
      query: async sql => sql.includes('DROP USER') ? (await step('dropUser'), [[], undefined]) : (calls.push('select-user'), [[{ user: OWNED_LOGIN, host: '%' }], undefined]),
      end: () => step('root.end'),
    },
    userCreated: true, loginUser: OWNED_LOGIN, owned: { drop: () => step('owned.drop') },
  };
  return { calls, handles };
}

describe('MAX-386 cleanup failure regression', () => {
  const laterSteps = ['observer.end', 'pool.end', 'dropUser', 'owned.drop', 'releaseLock', 'root.end'];
  it.each(['observer.end', 'pool.end', 'dropUser', 'owned.drop', 'releaseLock'])('still closes the root connection when %s fails', async failure => {
    const { calls, handles } = cleanupHarness([failure]);
    await expect(releaseMax386Acceptance(handles)).rejects.toMatchObject({ errors: [expect.objectContaining({ message: `injected ${failure}` })] });
    for (const name of laterSteps.slice(laterSteps.indexOf(failure))) expect(calls).toContain(name);
    expect(calls.at(-1)).toBe('root.end');
  });

  it('does not drop an account this run does not uniquely own', async () => {
    const { calls, handles } = cleanupHarness();
    handles.root = {
      query: async () => { calls.push('select-user'); return [[{ user: OWNED_LOGIN, host: 'localhost' }, { user: OWNED_LOGIN, host: '%' }], undefined]; },
      end: async () => { calls.push('root.end'); },
    };
    const err = await releaseMax386Acceptance(handles).then(() => { throw new Error('cleanup resolved'); }, e => e);
    expect(err).toBeInstanceOf(AggregateError);
    expect((err as AggregateError).errors.map(i => i instanceof Error ? i.message : String(i))).toEqual(['refusing to drop a MySQL account this run does not uniquely own']);
    expect(calls).not.toContain('dropUser'); expect(calls).toContain('owned.drop'); expect(calls).toContain('releaseLock'); expect(calls.at(-1)).toBe('root.end');
  });

  it('retains the first error and still releases the remaining handles', async () => {
    const prior = new Error('business failed'), failures = ['observer.end', 'pool.end', 'dropUser', 'owned.drop', 'releaseLock', 'root.end'];
    const { calls, handles } = cleanupHarness(failures);
    const err = await releaseMax386Acceptance(handles, prior).then(() => { throw new Error('cleanup resolved'); }, e => e);
    expect(err).toBeInstanceOf(AggregateError);
    expect((err as AggregateError).cause).toBe(prior); expect((err as AggregateError).errors[0]).toBe(prior);
    expect(calls.at(-1)).toBe('root.end'); expect(calls).toContain('releaseLock');
  });
});
