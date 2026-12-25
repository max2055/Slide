import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import mysql from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getPlatformTool } from '../src/adapter/get-agent-engine.js';
import { actorContextService, signAccessToken, type ActorContext } from '../src/auth/actor-context.js';
import { dbConnection } from '../src/db-connection.js';
import { instanceDatabaseService } from '../src/instance-database-service.js';
import { executeToolWithPolicy, type ToolApprovalAuthorizer, type ToolApprovalRequester } from '../src/tools/policy.js';
import type { AnyAgentTool } from '../src/tools/types.js';
import { databaseInstancesTableDdl, requireMysql3308Env } from './helpers/index.js';

type MysqlEnv = Record<string, string | undefined>;
const acceptanceEnabled = (env: MysqlEnv = process.env) => env.MAX377_MYSQL_ACCEPTANCE === '1';
const mysqlTestConfig = (env: MysqlEnv = process.env) => requireMysql3308Env('MAX377', env);
const SCHEMA_NAME = /^[A-Za-z0-9_]+$/;
const PWD_ENV = ['MAX377_MYSQL', 'PASSWORD'].join('_');

function isConfirmedCreateDatabaseReceipt(receipt: unknown): boolean {
  const pkt = Array.isArray(receipt) ? receipt[0] : receipt;
  if (!pkt || typeof pkt !== 'object') return false;
  const r = pkt as { fieldCount?: unknown; affectedRows?: unknown; serverStatus?: unknown; warningStatus?: unknown };
  return r.fieldCount === 0 && typeof r.affectedRows === 'number' && Number.isFinite(r.affectedRows) && typeof r.serverStatus === 'number' && typeof r.warningStatus === 'number';
}

type SqlExecutor = { query: (sql: string) => Promise<unknown> };
async function createOwnedDatabase(executor: SqlExecutor, name: string, owned: Set<string>): Promise<void> {
  if (!SCHEMA_NAME.test(name)) throw new Error('INVALID_SCHEMA_NAME');
  if (!isConfirmedCreateDatabaseReceipt(await executor.query(`CREATE DATABASE \`${name}\``))) throw new Error('CREATE_DATABASE_RECEIPT_UNKNOWN');
  owned.add(name);
}
async function dropOwnedDatabases(executor: SqlExecutor, owned: Set<string>): Promise<void> {
  const failed: string[] = [];
  for (const name of [...owned]) {
    if (!SCHEMA_NAME.test(name)) { failed.push(name); continue; }
    try { await executor.query(`DROP DATABASE \`${name}\``); owned.delete(name); } catch { failed.push(name); }
  }
  if (failed.length) throw new Error(`CLEANUP_ERROR ${failed.join(',')}`);
}
const cleanupReplacesInit = (initError: unknown, cleanupError: unknown) => cleanupError != null && initError == null;

describe('MAX-377 injected mysql acceptance config', () => {
  it('stays disabled until this task explicitly enables real acceptance', () => {
    expect(acceptanceEnabled({})).toBe(false);
    expect(acceptanceEnabled({ MAX377_MYSQL_ACCEPTANCE: '0' })).toBe(false);
  });

  it('fails when real acceptance is enabled without the injected 3308 endpoint', () => {
    expect(() => mysqlTestConfig({ MAX377_MYSQL_ACCEPTANCE: '1' })).toThrow(/MAX377_MYSQL_PORT=3308/);
    expect(() => mysqlTestConfig({ MAX377_MYSQL_ACCEPTANCE: '1', MAX377_MYSQL_HOST: '127.0.0.1', MAX377_MYSQL_PORT: '3306', MAX377_MYSQL_USER: 'root', [PWD_ENV]: 'injected' })).toThrow(/MAX377_MYSQL_PORT=3308/);
  });

  it('grants drop rights only after a confirmed create receipt', async () => {
    const dropped: string[] = [], owned = new Set<string>();
    const executor: SqlExecutor = {
      async query(sql) {
        if (sql.includes('`exists`')) throw new Error("Can't create database 'exists'; database exists");
        if (sql.includes('`unknown`')) return { unexpected: true };
        if (sql.startsWith('CREATE')) return [{ fieldCount: 0, affectedRows: 1, serverStatus: 2, warningStatus: 0 }];
        if (sql.startsWith('DROP')) { dropped.push(sql); return []; }
        throw new Error(`unexpected sql ${sql}`);
      },
    };
    await expect(createOwnedDatabase(executor, 'exists', owned)).rejects.toThrow(/database exists/);
    await expect(createOwnedDatabase(executor, 'unknown', owned)).rejects.toThrow(/CREATE_DATABASE_RECEIPT_UNKNOWN/);
    expect(owned.size).toBe(0);
    expect(isConfirmedCreateDatabaseReceipt(undefined)).toBe(false);
    expect(isConfirmedCreateDatabaseReceipt({ affectedRows: 1, serverStatus: 2, warningStatus: 0 })).toBe(false);
    await dropOwnedDatabases(executor, owned); expect(dropped).toEqual([]);
    await createOwnedDatabase(executor, 'owned_ok', owned);
    await dropOwnedDatabases(executor, owned);
    expect(dropped).toEqual(['DROP DATABASE `owned_ok`']); expect(owned.size).toBe(0);
    expect(cleanupReplacesInit(new Error('init'), new Error('CLEANUP_ERROR'))).toBe(false);
    expect(cleanupReplacesInit(undefined, new Error('CLEANUP_ERROR'))).toBe(true);
  });
});

const extraTables = [
  'CREATE TABLE users (id INT UNSIGNED NOT NULL PRIMARY KEY, username VARCHAR(100) NOT NULL, status VARCHAR(20) NOT NULL, password_hash VARCHAR(255) NULL, session_version INT NOT NULL)',
  'CREATE TABLE roles (id INT UNSIGNED NOT NULL PRIMARY KEY, name VARCHAR(100) NOT NULL)',
  'CREATE TABLE permissions (id INT UNSIGNED NOT NULL PRIMARY KEY, code VARCHAR(100) NOT NULL)',
  'CREATE TABLE user_roles (user_id INT UNSIGNED NOT NULL, role_id INT UNSIGNED NOT NULL, grant_expiry DATETIME NULL)',
  'CREATE TABLE role_permissions (role_id INT UNSIGNED NOT NULL, permission_id INT UNSIGNED NOT NULL)',
  "CREATE TABLE instance_permissions (user_id INT UNSIGNED NOT NULL, instance_id INT UNSIGNED NOT NULL, access_level ENUM('read-only', 'read-write', 'admin') NOT NULL, grant_expiry DATETIME NULL)",
  "CREATE TABLE agent_tool_audit (id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT, phase ENUM('decision','result') NOT NULL, actor_id INT UNSIGNED NOT NULL, agent_id VARCHAR(64) NOT NULL DEFAULT 'slide-db-ops', request_id VARCHAR(128) NOT NULL, tool_name VARCHAR(128) NOT NULL, allowed BOOLEAN NOT NULL, reason_code VARCHAR(64) NOT NULL, resource_json JSON NOT NULL, policy_snapshot JSON NOT NULL, args_redacted JSON NOT NULL, result_redacted JSON NULL, approval_id BIGINT UNSIGNED NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (id))",
];

describe.skipIf(!acceptanceEnabled())('MAX-377/MAX-379 name identity on isolated mysql3308', () => {
  const suffix = randomBytes(4).toString('hex'), schema = `max377_${suffix}`, jwtKey = randomBytes(32).toString('hex'), hiddenMarker = `hidden-${suffix}`;
  let admin: mysql.Connection, pool: mysql.Pool, initError: unknown, updateTool: AnyAgentTool;
  let writer: ActorContext, limited: ActorContext, noscope: ActorContext, noperm: ActorContext, approvalSeq = 0;
  const ownedSchemas = new Set<string>(), granted: Array<{ id: string; tool: string; resource: unknown }> = [];

  const approvalRequester: ToolApprovalRequester = {
    async submit(_actor, tool, _args, resource) {
      const id = String(++approvalSeq); granted.push({ id, tool: tool.name, resource });
      return { id, expiresAt: new Date(Date.now() + 60_000) };
    },
  };
  const approvalAuthorizer: ToolApprovalAuthorizer = {
    async authorize(_actor, tool, args, resource, _opts, audit) {
      const id = typeof args.approvalId === 'string' ? args.approvalId : '';
      const prior = granted.find(i => i.id === id && i.tool === tool.name);
      const outcome = prior && JSON.stringify(prior.resource) === JSON.stringify(resource)
        ? { approved: true as const } : { approved: false as const, failure: 'INVALID_APPROVAL' as const };
      await audit(outcome);
      return outcome;
    },
    async consume() { return { approved: false, failure: 'INVALID_APPROVAL' }; },
  };
  const login = (userId: number) => actorContextService.authenticateAccessToken(
    signAccessToken({ userId, username: 'pending', roles: [], permissions: [], sessionVersion: 1, instanceScopes: {}, requestId: 'issue' }, jwtKey), jwtKey,
  );
  const instances = async () => (await pool.query<mysql.RowDataPacket[]>('SELECT id, name, environment, host, port, database_name, description FROM database_instances ORDER BY id'))[0];
  const run = async (tool: AnyAgentTool, actor: ActorContext, args: Record<string, unknown>) => {
    const blocked = await executeToolWithPolicy(actor, tool, args, undefined, approvalAuthorizer, undefined, undefined, { approvalRequester });
    return blocked.decision.reasonCode === 'APPROVAL_REQUIRED'
      ? executeToolWithPolicy(actor, tool, { ...args, approvalId: blocked.decision.approvalId }, undefined, approvalAuthorizer, undefined, undefined, { approvalRequester })
      : blocked;
  };

  beforeAll(async () => {
    try {
      vi.spyOn(instanceDatabaseService, 'testConnection').mockImplementation(async () => { throw new Error('CONNECTION_PROBE_NOT_PART_OF_THIS_ACCEPTANCE'); });
      admin = await mysql.createConnection(mysqlTestConfig());
      await createOwnedDatabase(admin, schema, ownedSchemas);
      pool = mysql.createPool({ ...mysqlTestConfig(), database: schema, connectionLimit: 8 });
      await pool.query(databaseInstancesTableDdl(true));
      for (const stmt of extraTables) await pool.query(stmt);
      await pool.query(await readFile(new URL('../sql/migrations/167_agent_tool_audit_invocation.sql', import.meta.url), 'utf8'));
      await pool.query("INSERT INTO roles (id, name) VALUES (1, 'dba'), (2, 'operator'), (3, 'viewer')");
      await pool.query("INSERT INTO permissions (id, code) VALUES (1, 'instance:create'), (2, 'instance:update'), (3, 'instance:*'), (4, 'instance:view')");
      await pool.query("INSERT INTO users (id, username, status, password_hash, session_version) VALUES (21, 'max377-writer', 'active', NULL, 1), (22, 'max377-limited', 'active', NULL, 1), (23, 'max377-noscope', 'active', NULL, 1), (24, 'max377-noperm', 'active', NULL, 1)");
      await pool.query('INSERT INTO user_roles (user_id, role_id) VALUES (21, 1), (22, 2), (23, 2), (24, 3)');
      await pool.query('INSERT INTO role_permissions (role_id, permission_id) VALUES (1, 1), (1, 2), (1, 3), (2, 1), (2, 2), (3, 4)');
      vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool as unknown as ReturnType<typeof dbConnection.getPool>);
      updateTool = (await getPlatformTool('slide_update_db_config'))!;
      [writer, limited, noscope, noperm] = await Promise.all([login(21), login(22), login(23), login(24)]);
      await pool.query(
        `INSERT INTO database_instances (name, environment, db_type, host, port, username, password_encrypted, database_name, lifecycle_state, description)
         VALUES ('orders', 'development', 'mysql', '192.0.2.40', 3306, 'slide', '', 'app-a', 'available', 'dev-row'),
                ('orders', 'production', 'mysql', '192.0.2.41', 3306, 'slide', '', 'app-b', 'available', ?)`,
        [hiddenMarker],
      );
    } catch (err) { initError = err; throw err; }
  }, 60_000);

  afterAll(async () => {
    let cleanupError: unknown;
    for (const step of [
      async () => vi.restoreAllMocks(),
      async () => { if (pool) await pool.end(); },
      async () => { if (admin) await dropOwnedDatabases(admin, ownedSchemas); },
      async () => { if (admin) await admin.end(); },
    ]) { try { await step(); } catch (err) { cleanupError = cleanupError ?? err; } }
    if (!cleanupReplacesInit(initError, cleanupError)) {
      if (cleanupError) console.error(JSON.stringify({ phase: 'cleanup', separatedFrom: 'init' }));
      return;
    }
    throw cleanupError;
  });

  it('rejects an ambiguous name without changing either environment', async () => {
    const before = await instances();
    const res = await run(updateTool, writer, { instance_name: ' orders ', environment: 'production', description: 'should-not-write' });
    expect(res.decision.reasonCode).toBe('AMBIGUOUS_INSTANCE_NAME'); expect(res.decision.resource.instanceId).toBeUndefined();
    expect(res.result).toMatchObject({ success: false, errorCode: 'AMBIGUOUS_INSTANCE_NAME' }); expect(res.result.error).toContain('实例 ID');
    expect(JSON.stringify(res.result)).not.toContain(hiddenMarker); expect(JSON.stringify(res.decision.resource)).not.toContain(hiddenMarker);
    expect(await instances()).toEqual(before);
    const [audits] = await pool.query<mysql.RowDataPacket[]>("SELECT reason_code, allowed, result_redacted FROM agent_tool_audit WHERE tool_name = 'slide_update_db_config' AND reason_code = 'AMBIGUOUS_INSTANCE_NAME'");
    expect(audits.length).toBeGreaterThan(0); expect(JSON.stringify(audits)).not.toContain(hiddenMarker);
  });

  it('updates only the instance selected by id', async () => {
    const rows = await instances(), target = rows.find(r => r.environment === 'development')!, other = rows.find(r => r.environment === 'production')!;
    expect(target.id).toBeTruthy();
    expect((await run(updateTool, writer, { instance_id: Number(target.id), description: 'id-updated' })).result).toMatchObject({ success: true, data: { instanceId: Number(target.id) } });
    const after = await instances();
    expect(after.find(r => r.id === target.id)?.description).toBe('id-updated');
    expect(after.find(r => r.id === other.id)?.description).toBe(hiddenMarker);
  });

  it('updates a unique padded name and leaves the other environment unchanged', async () => {
    await pool.query("INSERT INTO database_instances (name, environment, db_type, host, port, username, password_encrypted, database_name, lifecycle_state) VALUES ('ledger', 'staging', 'mysql', '192.0.2.50', 3306, 'slide', '', 'ledger', 'available')");
    const before = await instances();
    expect((await run(updateTool, writer, { instance_name: ' ledger ', description: 'ledger-updated' })).result).toMatchObject({ success: true });
    const after = await instances();
    expect(after.find(r => r.name === 'ledger')?.description).toBe('ledger-updated');
    expect(after.find(r => r.environment === 'production')?.description).toBe(hiddenMarker);
    expect(after.find(r => r.environment === 'development')?.description).toBe(before.find(r => r.environment === 'development')?.description);
  });

  it('does not reveal or modify an environment the caller cannot write', async () => {
    const visible = (await instances()).find(r => r.environment === 'development')!;
    await pool.query("INSERT INTO instance_permissions (user_id, instance_id, access_level) VALUES (22, ?, 'read-write')", [visible.id]);
    limited = await login(22);
    const before = await instances();
    const hidden = await run(updateTool, limited, { instance_name: 'orders', description: 'limited-write' });
    expect(hidden.decision.reasonCode).toBe('RESOURCE_NOT_FOUND'); expect(hidden.decision.resource.instanceId).toBeUndefined();
    expect(JSON.stringify(hidden)).not.toContain(hiddenMarker); expect(JSON.stringify(hidden)).not.toContain('production');
    expect((await run(updateTool, noscope, { instance_id: Number(visible.id), description: 'noscope' })).decision.reasonCode).toBe('INSTANCE_SCOPE_DENIED');
    expect((await run(updateTool, noperm, { instance_id: Number(visible.id), description: 'noperm' })).decision.reasonCode).toBe('MISSING_PERMISSION');
    expect(await instances()).toEqual(before);
  });

  it('keeps a preexisting database when create fails or the receipt is unknown', async () => {
    const preexisting = `max377_pre_${suffix}`, created = `max377_owned_${suffix}`, probeOwned = new Set<string>();
    let preexistingCreated = false;
    try {
      await admin.query(`CREATE DATABASE \`${preexisting}\``); preexistingCreated = true;
      await admin.query(`CREATE TABLE \`${preexisting}\`.marker (id INT PRIMARY KEY)`);
      await admin.query(`INSERT INTO \`${preexisting}\`.marker VALUES (1)`);
      await expect(createOwnedDatabase(admin, preexisting, probeOwned)).rejects.toThrow(/database exists/);
      expect(probeOwned.has(preexisting)).toBe(false);
      await expect(createOwnedDatabase({ async query() { return { unexpected: true }; } }, created, probeOwned)).rejects.toThrow(/CREATE_DATABASE_RECEIPT_UNKNOWN/);
      expect(probeOwned.has(created)).toBe(false);
      await dropOwnedDatabases(admin, probeOwned);
      expect((await admin.query<mysql.RowDataPacket[]>(`SELECT id FROM \`${preexisting}\`.marker`))[0]).toEqual([{ id: 1 }]);
      await createOwnedDatabase(admin, created, probeOwned);
      await dropOwnedDatabases(admin, probeOwned);
      expect((await admin.query<mysql.RowDataPacket[]>('SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?', [created]))[0]).toHaveLength(0);
      expect((await admin.query<mysql.RowDataPacket[]>(`SELECT id FROM \`${preexisting}\`.marker`))[0]).toEqual([{ id: 1 }]);
    } finally {
      if (probeOwned.has(created)) await admin.query(`DROP DATABASE \`${created}\``);
      if (preexistingCreated) await admin.query(`DROP DATABASE \`${preexisting}\``);
    }
  });

  it('does not select a tombstone or the wrong environment when the candidate set changes', async () => {
    const marker = `tomb-${suffix}`, tombVal = ['tomb', 'secret'].join('-');
    await pool.query("INSERT INTO database_instances (name, environment, db_type, host, port, username, password_encrypted, database_name, lifecycle_state, description) VALUES (?, 'staging', 'mysql', '192.0.2.60', 3306, 'slide', '', 'app-tomb', 'deleted', ?)", [marker, tombVal]);
    const deleted = (await instances()).find(r => r.name === marker)!;
    expect((await run(updateTool, writer, { instance_name: marker, description: 'should-not-touch-tomb' })).decision.reasonCode).toBe('RESOURCE_NOT_FOUND');
    expect((await instances()).find(r => r.id === deleted.id)?.description).toBe(tombVal);
    await pool.query("INSERT INTO database_instances (name, environment, db_type, host, port, username, password_encrypted, database_name, lifecycle_state) VALUES ('orders', 'testing', 'mysql', '192.0.2.63', 3306, 'slide', '', 'app-del', 'deleting')");
    const original = instanceDatabaseService.listAvailableInstancesByNormalizedName.bind(instanceDatabaseService);
    let calls = 0;
    const spy = vi.spyOn(instanceDatabaseService, 'listAvailableInstancesByNormalizedName').mockImplementation(async name => {
      const rows = await original(name);
      if (name.trim() !== 'orders') return rows;
      calls += 1;
      return calls <= 2 ? rows.filter(r => r.environment === 'development') : calls === 3 ? rows.filter(r => r.environment === 'production') : rows;
    });
    const beforeOrders = await instances();
    try {
      const shifted = await run(updateTool, writer, { instance_name: ' orders ', description: 'wrong-environment' });
      expect(shifted.result).toMatchObject({ success: false, errorCode: 'INSTANCE_NOT_FOUND' });
      expect(shifted.decision.resource.instanceId).toBe(beforeOrders.find(r => r.environment === 'development')?.id);
      expect((await instances()).map(r => [r.id, r.description])).toEqual(beforeOrders.map(r => [r.id, r.description]));
    } finally { spy.mockRestore(); }
  });
});
