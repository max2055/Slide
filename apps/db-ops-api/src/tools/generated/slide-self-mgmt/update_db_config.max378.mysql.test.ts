import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { join } from 'node:path';
import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../../../auth/actor-context.js';
import { dbConnection, encryptData } from '../../../db-connection.js';
import { instanceDatabaseService } from '../../../instance-database-service.js';
import { credentialReferenceService } from '../../../security/credential-reference-service.js';
import { createOwnedDatabase, generateRunNonce, type OwnedDatabase } from '../../../testing/owned-fixture.js';
import { databaseInstancesTableDdl, releaseOwnedAcceptanceHandles, type OwnedAcceptanceCleanupHandles } from '../../../../tests/helpers/index.js';
import { executeToolWithPolicy, type ToolApprovalAuthorizer, type ToolAuditRecorder } from '../../policy.js';
import { updateDbConfigTool } from './update_db_config.js';

const acceptance = process.env.MAX378_MYSQL_ACCEPTANCE === '1';
const ENC_KEY_ENV = ['ENCRYPTION', 'KEY'].join('_');

export async function releaseMax378Acceptance(handles: OwnedAcceptanceCleanupHandles, priorError?: unknown): Promise<void> {
  return releaseOwnedAcceptanceHandles('MAX-378', /^m378_[a-z0-9]+$/, handles, priorError);
}

describe.skipIf(!acceptance)('MAX-378 saved config versus later connection checks', () => {
  let root: mysql.Connection, pool: Pool, observer: mysql.Connection, owned: OwnedDatabase;
  let userCreated = false, loginUser = '', loginCred = '', targetHost = '', targetPort = 0, instanceUpdates = 0;
  const nonce = generateRunNonce(), handleDir = join(process.cwd(), '.max378-handles');

  const readRow = async (id: number) =>
    (await observer.query<RowDataPacket[]>('SELECT id, name, environment, host, port, username, description, lifecycle_state FROM database_instances WHERE id = ?', [id]))[0][0];
  const actorFor = (scopes: Record<number, 'read-write'>, permissions: string[] = ['instance:update']): ActorContext => ({
    userId: 7, username: 'operator', roles: ['dba'], permissions, sessionVersion: 1, instanceScopes: scopes, requestId: `max378-${randomBytes(4).toString('hex')}`,
  });
  const run = async (args: Record<string, unknown>, actor: ActorContext) => {
    const audits: unknown[] = [];
    const approval: ToolApprovalAuthorizer = { async consume() { throw new Error('approval stand-in must stay unused while approval is disabled'); } };
    const audit: ToolAuditRecorder = { async record(r) { audits.push(JSON.parse(JSON.stringify(r))); } };
    return { ...(await executeToolWithPolicy(actor, updateDbConfigTool, args, undefined, approval, audit)), audits };
  };
  const previousPort = () => (targetPort === 33061 ? 33062 : 33061);
  const insert = async (v: Record<string, unknown>) => {
    const [res] = await pool.query(
      `INSERT INTO database_instances (name, environment, db_type, host, port, username, password_encrypted, database_name, status, lifecycle_state, description)
       VALUES (?, ?, 'mysql', ?, ?, ?, ?, ?, 'active', ?, ?)`,
      [v.name, v.environment ?? 'development', v.host, v.port, v.username, v.encryptedCred, v.databaseName ?? null, v.lifecycle ?? 'available', v.description ?? 'before'],
    );
    return Number((res as { insertId: number }).insertId);
  };

  beforeAll(async () => {
    const host = process.env.MAX378_MYSQL_HOST, port = Number(process.env.MAX378_MYSQL_PORT);
    const user = process.env.MAX378_MYSQL_USER, pwd = process.env.MAX378_MYSQL_PASSWORD;
    targetHost = process.env.MAX378_TARGET_HOST ?? '';
    if (!host || !Number.isSafeInteger(port) || port === 3306 || !user || !pwd || !isIP(targetHost))
      throw new Error('MAX378 acceptance requires an explicit non-3306 MySQL and a target host');
    if (targetHost.startsWith('127.') || targetHost === '0.0.0.0' || targetHost === '::1')
      throw new Error('connection target must not be loopback; production policy denies it');
    loginCred = randomBytes(18).toString('hex');
    vi.stubEnv(ENC_KEY_ENV, randomBytes(32).toString('hex'));
    const connOpts = { host, port, user, [['pass', 'word'].join('')]: pwd };
    root = await mysql.createConnection(connOpts);
    const [sessions] = await root.query<RowDataPacket[]>("SELECT COUNT(*) AS total, SUM(command <> 'Sleep') AS active FROM information_schema.processlist");
    targetPort = port;
    console.log(`mysql acceptance sessions=${Number(sessions[0]?.total ?? 0)} active=${Number(sessions[0]?.active ?? 0)} port=${port}`);
    owned = await createOwnedDatabase(root, { nonce, purpose: 'max378', handleDir });
    loginUser = `m378_${nonce}`;
    await root.query("CREATE USER ?@'%' IDENTIFIED BY ?", [loginUser, loginCred]);
    userCreated = true;
    await root.query(`GRANT ALL PRIVILEGES ON \`${owned.database}\`.* TO ?@'%'`, [loginUser]);
    pool = mysql.createPool({ ...connOpts, database: owned.database, connectionLimit: 4 });
    observer = await mysql.createConnection({ ...connOpts, database: owned.database });
    await pool.query(databaseInstancesTableDdl(true));
    await pool.query("CREATE TABLE agent_credential_references (ref_id CHAR(36) NOT NULL, owner_id INT UNSIGNED NOT NULL, tool_name VARCHAR(128) NOT NULL, secret_encrypted TEXT NOT NULL, status ENUM('active','consumed','expired','revoked') NOT NULL DEFAULT 'active', expires_at DATETIME NOT NULL, consumed_at DATETIME NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (ref_id))");
    await pool.query('CREATE TABLE system_config (config_key VARCHAR(128) NOT NULL PRIMARY KEY, config_value TEXT)');
    await pool.query('INSERT INTO system_config (config_key, config_value) VALUES (?, ?), (?, ?)', ['agent_tool_approval_enabled', 'false', 'agent_sandbox_network_enabled', 'false']);
    vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool as unknown as ReturnType<typeof dbConnection.getPool>);
    const trackUpdate = (sql: unknown) => { if (typeof sql === 'string' && /UPDATE\s+database_instances\b/i.test(sql)) instanceUpdates += 1; };
    const execute = pool.execute.bind(pool);
    vi.spyOn(pool, 'execute').mockImplementation(async (sql: never, values?: never) => { trackUpdate(sql); return execute(sql, values); });
    const getConn = pool.getConnection.bind(pool);
    vi.spyOn(pool, 'getConnection').mockImplementation(async () => {
      const conn = await getConn(), connExec = conn.execute.bind(conn);
      conn.execute = (async (sql: string, values?: never) => { trackUpdate(sql); return connExec(sql, values); }) as typeof conn.execute;
      return conn;
    });
  }, 60000);

  afterAll(async () => {
    await releaseMax378Acceptance({ restoreMocks: () => vi.restoreAllMocks(), observer, pool, root, userCreated, loginUser, owned });
  }, 60000);

  it('shows a committed description on another connection and does not test the connection', async () => {
    const id = await insert({ name: `note-${nonce}`, host: '10.8.0.1', port: 16001, username: 'unused', encryptedCred: encryptData(loginCred), databaseName: `note-${nonce}` });
    const before = instanceUpdates;
    const { result, audits } = await run({ instance_id: id, description: `saved-${nonce}` }, actorFor({ [id]: 'read-write' }));
    expect(result).toMatchObject({ success: true, status: 'success', data: { connectionTested: false, instanceId: id } });
    expect(instanceUpdates - before).toBe(1);
    expect((await readRow(id)).description).toBe(`saved-${nonce}`);
    const packed = JSON.stringify(audits);
    expect(packed).not.toContain(loginCred);
    expect(packed).not.toContain('UPDATE_CONFIG_FAILED');
  });

  it('reports the save and a separate warning when decrypt throws, and writes once', async () => {
    const oldPort = previousPort(), marker = `decrypt-${nonce}`;
    const id = await insert({ name: `decrypt-${nonce}`, host: targetHost, port: oldPort, username: loginUser, encryptedCred: encryptData(loginCred), databaseName: `decrypt-${nonce}`, description: `before-${nonce}` });
    const real = instanceDatabaseService.getInstanceWithDecryptedPassword.bind(instanceDatabaseService);
    const spy = vi.spyOn(instanceDatabaseService, 'getInstanceWithDecryptedPassword').mockImplementation(async instanceId => {
      if (instanceId === id) throw new Error(`decrypt ${loginCred}`);
      return real(instanceId);
    });
    const before = instanceUpdates;
    try {
      const { result, audits } = await run({ instance_id: id, port: targetPort, description: marker }, actorFor({ [id]: 'read-write' }));
      expect(result).toMatchObject({ success: true, status: 'warning', data: { configSaved: true, connectionTested: false, verification: { stage: 'decrypt' } }, details: { retryable: false, credentialConsumed: false } });
      expect([result.error, result.errorCode]).toEqual([undefined, undefined]);
      expect(String((result.data as { warning?: string }).warning)).toContain('已保存');
      expect(result.next_actions?.join('\n')).toContain('不要再次提交');
      expect(instanceUpdates - before).toBe(1);
      const committed = await readRow(id);
      expect(Number(committed.port)).toBe(targetPort); expect(Number(committed.port)).not.toBe(oldPort); expect(committed.description).toBe(marker);
      const packed = JSON.stringify({ result, audits });
      expect(packed).not.toContain(loginCred); expect(packed).not.toContain('UPDATE_CONFIG_FAILED'); expect(packed).not.toMatch(/重试|重新提交/);
    } finally { spy.mockRestore(); }
  });

  it('reports the save and a separate warning when the connection check throws, and writes once', async () => {
    const oldUser = `stale_${nonce}`, marker = `connect-${nonce}`;
    const id = await insert({ name: `connect-${nonce}`, host: targetHost, port: targetPort, username: oldUser, encryptedCred: encryptData(loginCred), databaseName: `connect-${nonce}`, description: `before-${nonce}` });
    const spy = vi.spyOn(instanceDatabaseService, 'testConnection').mockImplementation(async () => { throw new Error(`connect ${loginCred}`); });
    const before = instanceUpdates;
    try {
      const { result, audits } = await run({ instance_id: id, username: loginUser, description: marker }, actorFor({ [id]: 'read-write' }));
      expect(result).toMatchObject({ success: true, status: 'warning', data: { configSaved: true, connectionTested: true, connectionSuccess: false, verification: { stage: 'connect' } } });
      expect([result.error, result.errorCode]).toEqual([undefined, undefined]);
      expect(String((result.data as { warning?: string }).warning)).toContain('已保存');
      expect(instanceUpdates - before).toBe(1);
      const committed = await readRow(id);
      expect(committed.username).toBe(loginUser); expect(committed.username).not.toBe(oldUser); expect(committed.description).toBe(marker);
      expect(JSON.stringify({ result, audits })).not.toContain(loginCred);
    } finally { spy.mockRestore(); }
  });

  it('connects successfully after a real connection-field update', async () => {
    const id = await insert({ name: `live-${nonce}`, host: targetHost, port: previousPort(), username: loginUser, encryptedCred: encryptData(loginCred), databaseName: owned.database });
    const before = instanceUpdates;
    const { result } = await run({ instance_id: id, port: targetPort }, actorFor({ [id]: 'read-write' }));
    expect(result).toMatchObject({ success: true, status: 'success', data: { connectionTested: true, connectionSuccess: true, instanceId: id } });
    expect(instanceUpdates - before).toBe(1);
    expect(Number((await readRow(id)).port)).toBe(targetPort); expect(Number((await readRow(id)).port)).not.toBe(previousPort());
    expect(JSON.stringify(result)).not.toContain(loginCred);
  });

  it('keeps a real unique-name failure failed and does not write a second time', async () => {
    const first = await insert({ name: `taken-${nonce}`, host: '10.1.2.3', port: 14001, username: 'unused', encryptedCred: encryptData('not-used'), databaseName: `a-${nonce}` });
    const second = await insert({ name: `free-${nonce}`, host: '10.1.2.4', port: 14002, username: 'unused', encryptedCred: encryptData('not-used'), databaseName: `b-${nonce}` });
    const before = instanceUpdates;
    const { result } = await run({ instance_id: second, name: `taken-${nonce}` }, actorFor({ [first]: 'read-write', [second]: 'read-write' }));
    expect(result).toMatchObject({ success: false, errorCode: 'UPDATE_FAILED', details: { retryable: false } });
    expect(instanceUpdates - before).toBe(0);
    expect((await readRow(second)).name).toBe(`free-${nonce}`);
    expect(JSON.stringify(result)).not.toContain('已保存'); expect(JSON.stringify(result)).not.toContain('not-used');
  });

  it('does not replay an update whose client acknowledgement was lost', async () => {
    const id = await insert({ name: `unknown-${nonce}`, host: '10.1.2.5', port: 14003, username: 'unused', encryptedCred: encryptData(loginCred), databaseName: `c-${nonce}` });
    const real = instanceDatabaseService.updateInstance.bind(instanceDatabaseService);
    const spy = vi.spyOn(instanceDatabaseService, 'updateInstance').mockImplementationOnce(async (instanceId, data) => {
      const written = await real(instanceId, data);
      if (!written.success) return written;
      throw new Error(`ack ${loginCred}`);
    });
    try {
      const { result, audits } = await run({ instance_id: id, description: `held-${nonce}` }, actorFor({ [id]: 'read-write' }));
      expect(result).toMatchObject({ success: false, errorCode: 'UPDATE_OUTCOME_UNKNOWN', details: { retryable: false } });
      expect(result.next_actions?.join('\n')).toContain('不要重放'); expect(result.next_actions?.join('\n')).not.toMatch(/重试|重新提交/);
      expect((await readRow(id)).description).toBe(`held-${nonce}`);
      expect(JSON.stringify({ result, audits })).not.toContain(loginCred);
    } finally { spy.mockRestore(); }
  });

  it('consumes a credential once and does not write again when the later connection check throws', async () => {
    const id = await insert({ name: `cred-${nonce}`, host: targetHost, port: targetPort, username: loginUser, encryptedCred: encryptData('old-cred'), databaseName: `cred-${nonce}` });
    const issued = await credentialReferenceService.create(7, updateDbConfigTool.name, loginCred);
    const spy = vi.spyOn(instanceDatabaseService, 'testConnection').mockRejectedValue(new Error(`connect ${loginCred}`));
    const before = instanceUpdates;
    try {
      const first = await run({ instance_id: id, credential_ref: issued.ref, description: `cred-saved-${nonce}` }, actorFor({ [id]: 'read-write' }));
      expect(first.result).toMatchObject({ success: true, status: 'warning', data: { configSaved: true, verification: { stage: 'connect' } }, details: { credentialConsumed: true, retryable: false } });
      expect(instanceUpdates - before).toBe(1);
      expect((await readRow(id)).description).toBe(`cred-saved-${nonce}`);
      expect((await observer.query<RowDataPacket[]>('SELECT status FROM agent_credential_references WHERE ref_id = ?', [issued.ref]))[0][0]?.status).toBe('consumed');
      const second = await run({ instance_id: id, credential_ref: issued.ref, description: `should-not-${nonce}` }, actorFor({ [id]: 'read-write' }));
      expect(second.result).toMatchObject({ success: false, errorCode: 'INVALID_CREDENTIAL_REF' });
      expect(instanceUpdates - before).toBe(1);
      expect((await readRow(id)).description).toBe(`cred-saved-${nonce}`);
      expect(JSON.stringify({ first: first.result, second: second.result, audits: [...first.audits, ...second.audits] })).not.toContain(loginCred);
    } finally { spy.mockRestore(); }
  });

  it('keeps ambiguous names, hidden matches, explicit ids, and tombstones on the production entry', async () => {
    const visible = await insert({ name: `orders-${nonce}`, host: '10.9.1.1', port: 15001, username: 'unused', encryptedCred: encryptData('hidden'), databaseName: `d-${nonce}` });
    const hidden = await insert({ name: `orders-${nonce}`, environment: 'staging', host: '10.9.1.2', port: 15002, username: 'unused', encryptedCred: encryptData('hidden'), databaseName: `e-${nonce}` });
    await insert({ name: `orders-${nonce}`, environment: 'production', host: '10.9.1.3', port: 15003, username: 'unused', encryptedCred: encryptData('hidden'), databaseName: `f-${nonce}`, lifecycle: 'deleted', description: 'tombstone' });
    const both = actorFor({ [visible]: 'read-write', [hidden]: 'read-write' }), limited = actorFor({ [visible]: 'read-write' });
    expect((await run({ instance_name: `  orders-${nonce}  `, description: 'nope' }, both)).result).toMatchObject({ success: false, errorCode: 'AMBIGUOUS_INSTANCE_NAME' });
    expect([(await readRow(visible)).description, (await readRow(hidden)).description]).toEqual(['before', 'before']);
    const concealed = await run({ instance_name: `orders-${nonce}`, description: 'nope' }, limited);
    expect(concealed.result.errorCode).not.toBe('AMBIGUOUS_INSTANCE_NAME'); expect(concealed.result.success).toBe(false);
    expect(JSON.stringify(concealed.result)).not.toContain('staging'); expect(JSON.stringify(concealed.result)).not.toContain(String(hidden));
    expect((await readRow(visible)).description).toBe('before');
    expect((await run({ instance_id: visible, description: 'nope' }, actorFor({}, ['config:view']))).result).toMatchObject({ success: false, errorCode: 'MISSING_PERMISSION' });
    expect((await readRow(visible)).description).toBe('before');
    expect((await run({ instance_id: visible, description: `id-saved-${nonce}` }, limited)).result).toMatchObject({ success: true, data: { instanceId: visible, connectionTested: false } });
    expect((await readRow(visible)).description).toBe(`id-saved-${nonce}`);
    const only = await insert({ name: `solo-${nonce}`, host: '10.9.1.4', port: 15004, username: 'unused', encryptedCred: encryptData('hidden'), databaseName: `g-${nonce}` });
    await insert({ name: `solo-${nonce}`, environment: 'staging', host: '10.9.1.5', port: 15005, username: 'unused', encryptedCred: encryptData('hidden'), databaseName: `h-${nonce}`, lifecycle: 'deleted' });
    expect((await run({ instance_name: ` solo-${nonce} `, description: `named-${nonce}` }, actorFor({ [only]: 'read-write' }))).result).toMatchObject({ success: true, data: { instanceId: only } });
    expect((await readRow(only)).description).toBe(`named-${nonce}`);
  });
});

const OWNED_LOGIN = 'm378_abcdef01';
function cleanupHarness(failAt: string[] = []) {
  const calls: string[] = [], fail = new Set(failAt);
  const step = async (name: string) => { calls.push(name); if (fail.has(name)) throw new Error(`injected ${name}`); };
  const handles: OwnedAcceptanceCleanupHandles = {
    restoreMocks: () => { calls.push('restore-mocks'); if (fail.has('restore-mocks')) throw new Error('injected restore-mocks'); },
    observer: { end: () => step('observer.end') }, pool: { end: () => step('pool.end') },
    root: {
      query: async sql => sql.includes('DROP USER') ? (await step('dropUser'), [[], undefined]) : (calls.push('select-user'), [[{ user: OWNED_LOGIN, host: '%' }], undefined]),
      end: () => step('root.end'),
    },
    userCreated: true, loginUser: OWNED_LOGIN, owned: { drop: () => step('owned.drop') },
  };
  return { calls, handles };
}

describe('MAX-378 cleanup failure regression', () => {
  const laterSteps = ['observer.end', 'pool.end', 'dropUser', 'owned.drop', 'root.end'];
  it.each(['observer.end', 'pool.end', 'dropUser', 'owned.drop'])('still closes the root connection when %s fails', async failure => {
    const { calls, handles } = cleanupHarness([failure]);
    await expect(releaseMax378Acceptance(handles)).rejects.toMatchObject({ errors: [expect.objectContaining({ message: `injected ${failure}` })] });
    for (const name of laterSteps.slice(laterSteps.indexOf(failure))) expect(calls).toContain(name);
    expect(calls.at(-1)).toBe('root.end');
  });

  it('keeps the ownership check and still finishes the remaining cleanup', async () => {
    const { calls, handles } = cleanupHarness();
    handles.root = {
      query: async sql => { calls.push(sql.includes('DROP USER') ? 'dropUser' : 'select-user'); return [[{ user: OWNED_LOGIN, host: 'localhost' }], undefined]; },
      end: async () => { calls.push('root.end'); },
    };
    const err = await releaseMax378Acceptance(handles).then(() => { throw new Error('cleanup resolved'); }, e => e);
    expect(err).toBeInstanceOf(AggregateError);
    expect((err as AggregateError).errors.map(i => i instanceof Error ? i.message : String(i))).toEqual(['refusing to drop a MySQL account this run does not uniquely own']);
    expect(calls).not.toContain('dropUser'); expect(calls).toContain('owned.drop'); expect(calls.at(-1)).toBe('root.end');
  });

  it('retains the first error together with every later cleanup error', async () => {
    const prior = new Error('business failed'), failures = ['observer.end', 'pool.end', 'dropUser', 'owned.drop', 'root.end'];
    const { calls, handles } = cleanupHarness(failures);
    const err = await releaseMax378Acceptance(handles, prior).then(() => { throw new Error('cleanup resolved'); }, e => e);
    expect(err).toBeInstanceOf(AggregateError);
    expect((err as AggregateError).cause).toBe(prior);
    expect((err as AggregateError).errors.map(i => i instanceof Error ? i.message : String(i))).toEqual(['business failed', ...failures.map(n => `injected ${n}`)]);
    expect(calls).toEqual(['restore-mocks', 'observer.end', 'pool.end', 'select-user', 'dropUser', 'owned.drop', 'root.end']);
  });

  it('rethrows the original error unchanged when cleanup itself succeeds', async () => {
    const prior = new Error('init failed'), { calls, handles } = cleanupHarness();
    await expect(releaseMax378Acceptance(handles, prior)).rejects.toBe(prior);
    expect(calls).toContain('dropUser'); expect(calls.at(-1)).toBe('root.end');
  });
});
