import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import Fastify from 'fastify';
import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise';
import ts from 'typescript';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDeferred } from '../tests/helpers/index.js';
import { requirePermission } from './auth/require-permission.js';
import { dbConnection, encryptData } from './db-connection.js';
import { MigrationRunner } from './migrations/runner.js';
import type { MigrationPool } from './migrations/types.js';
import { SERVER_ADDRESS_ALREADY_MANAGED, SERVER_HAS_HISTORICAL_REPORTS, SERVER_UPDATE_FAILED, serverDatabaseService as servers } from './server-database-service.js';
import { createInventoryMutations, shouldIncludeHertzBeatInHttpReply } from './monitoring/hertzbeat/inventory-mutations.js';

const policy = vi.hoisted(() => ({ authorizeServerTarget: vi.fn() }));
vi.mock('./security/server-target-policy.js', async () => {
  const actual = await vi.importActual<typeof import('./security/server-target-policy.js')>('./security/server-target-policy.js');
  policy.authorizeServerTarget.mockImplementation(actual.authorizeServerTarget);
  return { ...actual, authorizeServerTarget: policy.authorizeServerTarget };
});

type ActualPolicy = typeof import('./security/server-target-policy.js');
let actualPolicy: ActualPolicy;

const serverSource = readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
const updateRoute = serverSource.slice(serverSource.indexOf("  fastify.put('/api/servers/:id'"), serverSource.indexOf('  // 删除服务器'));
const routeJs = ts.transpileModule(updateRoute, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;

type MemoryRow = {
  id: number; host: string; port: number; label: string | null; os_type: string; credential_type: 'password' | 'key';
  credential_encrypted: string; host_key_fingerprint: string | null; ssh_trust_mode: string | null;
  status: 'offline'; last_check_at: null; collection_enabled: number; created_at: Date; updated_at: Date;
};

const driverError = (code: string, errno: number, message: string) =>
  Object.assign(new Error(message), { code, errno, sqlMessage: message, sql: "UPDATE servers SET host = '192.0.2.10' WHERE id = 1" });

function createMemoryPool(opts: { checkUnique?: boolean; reuseIdle?: boolean; statementErrMsg?: string } = {}) {
  const rows: MemoryRow[] = [], events: string[] = [];
  let nextId = 1, failStmt = false, failCommit = false, failRollback = false, idle: Connection | null = null, chain: Promise<void> = Promise.resolve();
  const acquire = () => { const gate = createDeferred(), prev = chain; chain = gate.promise; return prev.then(() => gate.resolve); };

  class Connection {
    private draft: MemoryRow[] | null = null;
    private pending = false;
    private releaseLock: (() => void) | null = null;
    destroyed = false;
    private unlock() { this.releaseLock?.(); this.releaseLock = null; }
    async beginTransaction() {
      events.push('begin');
      if (this.pending && this.draft) { events.push('implicit-commit'); rows.splice(0, rows.length, ...this.draft); }
      this.releaseLock = await acquire(); this.draft = rows.map(row => ({ ...row })); this.pending = true;
    }
    async execute(sql: string, values: unknown[] = []) {
      const table = this.draft ?? rows;
      if (sql.startsWith('SELECT')) return [table.filter(r => r.id === Number(values[0])).map(r => ({ ...r })), []];
      if (!sql.startsWith('UPDATE servers SET ')) throw new Error(`unexpected sql ${sql}`);
      if (failStmt) throw driverError('ER_NO_SUCH_TABLE', 1146, opts.statementErrMsg ?? "Table 'max371.servers' doesn't exist; marker max371-driver-secret");
      const assignments = sql.slice('UPDATE servers SET '.length).replace(/ WHERE id = \?(?: AND lifecycle_state <> 'deleted')?$/, '').split(', ');
      const id = Number(values[values.length - 1]), row = table.find(item => item.id === id);
      if (!row) return [{ affectedRows: 0 }, []];
      const next = { ...row };
      assignments.forEach((a, i) => { (next as Record<string, unknown>)[a.replace(' = ?', '')] = values[i]; });
      next.port = Number(next.port);
      if (opts.checkUnique && table.some(o => o.id !== id && o.host === next.host && Number(o.port) === next.port)) {
        throw driverError('ER_DUP_ENTRY', 1062, "Duplicate entry '192.0.2.10-22' for key 'servers.uq_host_port'");
      }
      Object.assign(row, next);
      return [{ affectedRows: 1 }, []];
    }
    async commit() {
      if (failCommit) { events.push('commit-not-sent'); throw new Error('commit-not-sent'); }
      if (this.draft) rows.splice(0, rows.length, ...this.draft);
      this.pending = false; this.draft = null; this.unlock(); events.push('commit');
    }
    async rollback() {
      if (failRollback) { events.push('rollback-failed'); throw new Error('rollback-failed'); }
      this.pending = false; this.draft = null; this.unlock(); events.push('rollback');
    }
    release() { events.push('release-to-pool'); this.unlock(); if (opts.reuseIdle && !this.destroyed) idle = this; }
    destroy() { events.push('destroy'); this.destroyed = true; this.pending = false; this.draft = null; this.unlock(); if (idle === this) idle = null; }
  }

  return {
    rows, events,
    setFaults(f: { statement?: boolean; commit?: boolean; rollback?: boolean }) { failStmt = f.statement === true; failCommit = f.commit === true; failRollback = f.rollback === true; },
    insert(patch: Partial<MemoryRow> & Pick<MemoryRow, 'host' | 'port'>): MemoryRow {
      const row: MemoryRow = {
        id: nextId++, host: patch.host, port: patch.port, label: patch.label ?? null, os_type: patch.os_type ?? 'centos',
        credential_type: patch.credential_type ?? 'password', credential_encrypted: patch.credential_encrypted ?? 'stored-secret',
        host_key_fingerprint: patch.host_key_fingerprint ?? null, ssh_trust_mode: patch.ssh_trust_mode ?? null,
        status: 'offline', last_check_at: null, collection_enabled: patch.collection_enabled ?? 1, created_at: new Date(), updated_at: new Date(),
      };
      rows.push(row); return row;
    },
    reset() { rows.length = 0; events.length = 0; failStmt = failCommit = failRollback = false; idle = null; chain = Promise.resolve(); },
    getConnection: async () => {
      if (opts.reuseIdle && idle && !idle.destroyed) { const reused = idle; idle = null; events.push('reuse'); return reused; }
      events.push('new-connection'); return new Connection();
    },
    async execute() { throw new Error('update must use the locked connection'); },
  };
}

let currentUser: { permissions?: string[]; username?: string } | undefined;

async function put(id: number, payload: Record<string, unknown>) {
  const app = Fastify();
  const mutations = createInventoryMutations({
    extractMonitorOverrides: (body: Record<string, unknown> | null | undefined) => ({ stripped: { ...(body ?? {}) }, overrides: { hasOverrideChange: false, hostOrPortChanged: false } }),
    managedInventoryService: { assertMonitorHostAllowed: async () => {}, syncServerCreate: async () => ({ synced: false, syncStatus: 'none' }), syncServerUpdate: async () => ({ synced: false, syncStatus: 'none' }) },
    serverDatabaseService: servers, recordSshTrustRequest: async () => {},
  });
  new Function('fastify', 'verifyToken', 'requirePermission', 'warnUnknown', 'inventoryMutations', 'shouldIncludeHertzBeatInHttpReply', routeJs)(
    app, async (req: { user?: unknown }) => { req.user = currentUser; }, requirePermission, () => {}, mutations, shouldIncludeHertzBeatInHttpReply,
  );
  try { const r = await app.inject({ method: 'PUT', url: `/api/servers/${id}`, payload }); return { status: r.statusCode, body: r.json() }; }
  finally { await app.close(); }
}

const assertNoDriverLeak = (payload: unknown, markers: string[]) => { const text = JSON.stringify(payload); for (const m of markers) expect(text).not.toContain(m); };

describe('MAX-371 / MAX-372 server edit target and duplicate response', () => {
  const pool = createMemoryPool({ checkUnique: true });
  const calls: Array<{ host: string; port: number }> = [];

  beforeAll(async () => {
    actualPolicy = await vi.importActual<ActualPolicy>('./security/server-target-policy.js');
    vi.stubEnv('ENCRYPTION_KEY', randomBytes(32).toString('base64'));
  });
  beforeEach(() => {
    pool.reset(); calls.length = 0; currentUser = { permissions: ['servers:manage'], username: 'max371-manager' };
    policy.authorizeServerTarget.mockImplementation(async (input: { host: string; port: number }) => {
      calls.push({ host: input.host, port: Number(input.port) });
      if (String(input.host).includes('dns-fail.example')) throw new actualPolicy.ServerTargetPolicyError('SERVER_TARGET_DNS_FAILED');
      if (String(input.host).includes('denied-name.example')) throw new actualPolicy.ServerTargetPolicyError('SERVER_TARGET_ADDRESS_DENIED');
      return actualPolicy.authorizeServerTarget(input);
    });
    vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool as never);
  });
  afterAll(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it('keeps the production permission hook and the fixed duplicate contract', () => {
    for (const s of ["requirePermission('servers:manage')", 'verifyToken', 'result.error']) expect(updateRoute).toContain(s);
    expect(updateRoute).not.toContain('error.sqlMessage');
    const service = readFileSync(new URL('./server-database-service.ts', import.meta.url), 'utf8');
    const update = service.slice(service.indexOf('async updateServer('), service.indexOf('async deleteServer'));
    const remove = service.slice(service.indexOf('async deleteServer'), service.indexOf('async testConnection'));
    const queryHelper = readFileSync(new URL('./db/query-helper.ts', import.meta.url), 'utf8');
    for (const s of ['serverTargetUnchanged', 'FOR UPDATE', 'updateClientError', 'withTransaction(']) expect(update).toContain(s);
    expect(queryHelper).toContain('connection.destroy?.()');
    for (const s of ['typeof pool.getConnection', '.catch(() => undefined)', 'error.message']) expect(update).not.toContain(s);
    expect(service).toContain(`export const SERVER_ADDRESS_ALREADY_MANAGED = '该主机地址和端口已被纳管，请勿重复添加'`);
    expect(remove).toContain('SELECT id FROM reports WHERE server_id = ? LIMIT 1 FOR UPDATE');
    expect(remove).toContain('ER_ROW_IS_REFERENCED_2');
  });

  it.each([['omitted', {}], ['explicit same', { host: 'Example.COM', port: 22 }], ['normalized', { host: '  example.com  ', port: '22' }]] as const)(
    'updates label, collection, and OS when host and port are %s despite injected DNS and policy failures',
    async (_name, address) => {
      const row = pool.insert({ host: 'Example.COM', port: 22, label: 'old', collection_enabled: 1, os_type: 'centos' });
      expect(await servers.updateServer(row.id, { ...(address as { host?: string; port?: number }), label: 'renamed', collection_enabled: 0, os_type: 'RHEL 9' })).toEqual({ success: true });
      expect(calls).toEqual([]); expect(pool.rows[0]).toMatchObject({ label: 'renamed', collection_enabled: 0, os_type: 'rhel', port: 22 });
      expect(pool.rows[0].host === 'Example.COM' || pool.rows[0].host === 'example.com').toBe(true);
    },
  );

  it('persists the canonical host for an equivalent submitted value and still skips DNS', async () => {
    const row = pool.insert({ host: 'Example.COM', port: 22 });
    expect(await servers.updateServer(row.id, { host: ' example.com ' })).toEqual({ success: true });
    expect(calls).toEqual([]); expect(pool.rows[0]).toMatchObject({ host: 'example.com', port: 22 });
  });

  it.each([
    ['host', { host: '192.0.2.50' }, { host: '192.0.2.50', port: 22 }],
    ['port', { port: 2222 }, { host: '192.0.2.10', port: 2222 }],
    ['both', { host: '192.0.2.51', port: 2223 }, { host: '192.0.2.51', port: 2223 }],
  ] as const)('authorizes and stores the changed %s pair', async (_name, patch, expected) => {
    const row = pool.insert({ host: '192.0.2.10', port: 22, label: 'keep' });
    expect(await servers.updateServer(row.id, patch as { host?: string; port?: number })).toEqual({ success: true });
    expect(calls).toEqual([expected]); expect(pool.rows[0]).toMatchObject({ ...expected, label: 'keep' });
  });

  it('does not let an omitted field, empty value, or near-miss comparison skip a real target change', async () => {
    const row = pool.insert({ host: '192.0.2.10', port: 22, label: 'before' });
    expect(await servers.updateServer(row.id, { port: 2222, host: undefined as unknown as string, label: 'nope' })).toEqual({ success: true });
    expect(calls.at(-1)).toEqual({ host: '192.0.2.10', port: 2222 });
    expect((await servers.updateServer(row.id, { host: '', label: 'empty-host' })).error).toBe('SERVER_TARGET_INVALID_HOST');
    expect((await servers.updateServer(row.id, { port: '' as unknown as number, label: 'empty-port' })).error).toBe('SERVER_TARGET_INVALID_PORT');
    expect(await servers.updateServer(row.id, { host: '192.0.2.100', label: 'near' })).toEqual({ success: true });
    expect((await servers.updateServer(row.id, { host: '127.0.0.1', label: 'loop' })).error).toBe('SERVER_TARGET_ADDRESS_DENIED');
    expect((await servers.updateServer(row.id, { host: 'dns-fail.example', label: 'dns' })).error).toBe('SERVER_TARGET_DNS_FAILED');
    expect(await servers.updateServer(row.id, { label: 'still-safe' })).toEqual({ success: true });
    expect(pool.rows[0]).toMatchObject({ host: '192.0.2.100', port: 2222, label: 'still-safe' });
    expect(pool.rows[0].label).not.toBe('loop');
  });

  it('keeps an in-flight target change serialized with a later host change', async () => {
    const row = pool.insert({ host: '192.0.2.10', port: 22 }), gate = createDeferred();
    policy.authorizeServerTarget.mockImplementation(async (input: { host: string; port: number }) => {
      calls.push({ host: input.host, port: Number(input.port) });
      if (Number(input.port) === 2222 && input.host === '192.0.2.10') await gate.promise;
      return actualPolicy.authorizeServerTarget(input);
    });
    const first = servers.updateServer(row.id, { port: 2222 });
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const second = servers.updateServer(row.id, { host: '192.0.2.11' });
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(calls).toHaveLength(1); gate.resolve();
    expect(await first).toEqual({ success: true }); expect(await second).toEqual({ success: true });
    expect(calls[1]).toEqual({ host: '192.0.2.11', port: 2222 }); expect(pool.rows[0]).toMatchObject({ host: '192.0.2.11', port: 2222 });
  });

  it('returns the create duplicate message and hides non-duplicate driver text', async () => {
    const first = pool.insert({ host: '192.0.2.10', port: 22, label: 'one' }), second = pool.insert({ host: '192.0.2.11', port: 22, label: 'two' });
    const duplicate = await servers.updateServer(second.id, { host: '192.0.2.10', port: 22, label: 'collided' });
    expect(duplicate).toEqual({ success: false, error: SERVER_ADDRESS_ALREADY_MANAGED });
    assertNoDriverLeak(duplicate, ['uq_host_port', 'Duplicate entry', 'ER_DUP_ENTRY', 'max371-driver-secret']);
    expect(pool.rows.find(r => r.id === second.id)).toMatchObject({ host: '192.0.2.11', label: 'two' });
    expect(pool.rows.find(r => r.id === first.id)?.label).toBe('one');

    pool.setFaults({ statement: true });
    const broken = await servers.updateServer(second.id, { label: 'should-not-stick' });
    expect(broken).toEqual({ success: false, error: SERVER_UPDATE_FAILED });
    assertNoDriverLeak(broken, ['max371-driver-secret', 'ER_NO_SUCH_TABLE', "doesn't exist"]);
    expect(pool.rows.find(r => r.id === second.id)?.label).toBe('two');
  });

  it('preserves designed business errors and the HTTP permission boundary', async () => {
    const row = pool.insert({ host: '192.0.2.10', port: 22, credential_type: 'password' });
    expect(await servers.updateServer(row.id, { os_type: 'not-an-os' })).toEqual({ success: false, error: 'HOST_OS_UNSUPPORTED' });
    expect(await servers.updateServer(999, { label: 'missing' })).toEqual({ success: false, error: '服务器不存在' });
    expect(await servers.updateServer(row.id, { credential_type: 'key', credential_value: 'new-key', credential_username: 'root', ssh_trust_mode: 'pending' })).toEqual({ success: false, error: 'SSH_TRUST_CONFIRMATION_REQUIRED' });
    expect(await servers.updateServer(row.id, { credential_type: 'key', credential_value: 'new-key', credential_username: 'root', ssh_trust_mode: 'pinned' })).toEqual({ success: false, error: 'SSH_HOST_KEY_FINGERPRINT_REQUIRED' });
    expect(pool.rows[0].credential_encrypted).toBe('stored-secret');
    const switchedToKey = pool.insert({ host: '192.0.2.15', port: 22, credential_type: 'password' });
    expect(await servers.updateServer(switchedToKey.id, { credential_type: 'key', credential_value: 'new-key', credential_username: 'root' })).toEqual({ success: true });
    expect(pool.rows.find(r => r.id === switchedToKey.id)).toMatchObject({ credential_type: 'key', ssh_trust_mode: 'insecure' });
    const pendingKey = pool.insert({ host: '192.0.2.16', port: 22, credential_type: 'key', ssh_trust_mode: 'pending' });
    expect(await servers.updateServer(pendingKey.id, { ssh_trust_mode: null })).toEqual({ success: false, error: 'SSH_TRUST_MODE_INVALID' });
    expect(pool.rows.find(r => r.id === pendingKey.id)?.ssh_trust_mode).toBe('pending');

    currentUser = undefined; expect((await put(row.id, { label: 'anon' })).status).toBe(401);
    currentUser = { permissions: ['servers:view'], username: 'reader' }; expect((await put(row.id, { label: 'denied' })).status).toBe(403);
    currentUser = { permissions: ['servers:manage'], username: 'max371-manager' };
    expect((await put(row.id, { label: 'from-http' })).status).toBe(200); expect(pool.rows[0].label).toBe('from-http');
    const conflict = await put(pool.insert({ host: '192.0.2.12', port: 22 }).id, { host: '192.0.2.10', port: 22 });
    expect(conflict).toMatchObject({ status: 400, body: { error: SERVER_ADDRESS_ALREADY_MANAGED } });
    assertNoDriverLeak(conflict.body, ['uq_host_port', 'Duplicate entry']);
  });
});

describe('MAX-371 failed update connection lifecycle', () => {
  const pool = createMemoryPool({ reuseIdle: true, statementErrMsg: 'max371-r1-statement' });
  beforeEach(() => { pool.reset(); vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool as never); });
  afterEach(() => { vi.restoreAllMocks(); });

  it('releases after success and after a business refusal', async () => {
    const row = pool.insert({ host: '192.0.2.10', port: 22, label: 'before' });
    expect(await servers.updateServer(row.id, { label: 'after' })).toEqual({ success: true });
    expect(pool.rows[0].label).toBe('after'); expect(pool.events).toEqual(expect.arrayContaining(['commit', 'release-to-pool'])); expect(pool.events).not.toContain('destroy');
    pool.events.length = 0;
    expect(await servers.updateServer(999, { label: 'missing' })).toEqual({ success: false, error: '服务器不存在' });
    expect(pool.rows[0].label).toBe('after'); expect(pool.events).toEqual(expect.arrayContaining(['rollback', 'release-to-pool'])); expect(pool.events).not.toContain('destroy');
  });

  it('keeps the business error when rollback fails and discards the session', async () => {
    pool.insert({ host: '192.0.2.10', port: 22, label: 'before' }); pool.setFaults({ rollback: true });
    const logged: string[] = []; vi.spyOn(console, 'error').mockImplementation((m?: unknown) => { logged.push(String(m)); });
    expect(await servers.updateServer(999, { label: 'missing' })).toEqual({ success: false, error: '服务器不存在' });
    expect(pool.rows[0].label).toBe('before'); expect(pool.events).toEqual(['new-connection', 'begin', 'rollback-failed', 'destroy']); expect(logged).toEqual(['更新服务器回滚失败:']);
  });

  it.each([
    ['statement', { statement: true }, ['rollback', 'release-to-pool']],
    ['commit', { commit: true }, ['commit-not-sent', 'rollback', 'release-to-pool']],
    ['rollback', { commit: true, rollback: true }, ['commit-not-sent', 'rollback-failed', 'destroy']],
  ] as const)('a %s failure cannot be committed by the next borrower', async (name, faults, expectedEvents) => {
    const row = pool.insert({ host: '192.0.2.10', port: 22, label: 'before' }), logged: string[] = [];
    pool.setFaults(faults); vi.spyOn(console, 'error').mockImplementation((m?: unknown) => { logged.push(String(m)); });
    const failed = await servers.updateServer(row.id, { label: 'should-not-commit' });
    expect(failed).toEqual({ success: false, error: SERVER_UPDATE_FAILED });
    assertNoDriverLeak(failed, ['should-not-commit', 'commit-not-sent', 'rollback-failed', 'max371-r1-statement']);
    expect(pool.rows[0].label).toBe('before');
    for (const event of expectedEvents) expect(pool.events).toContain(event);
    if (name === 'rollback') { expect(pool.events).not.toContain('release-to-pool'); expect(logged).toEqual(expect.arrayContaining(['更新服务器回滚失败:', '更新服务器失败:'])); }
    else { expect(pool.events).not.toContain('destroy'); expect(logged).not.toContain('更新服务器回滚失败:'); }

    pool.setFaults({});
    const borrowed = await pool.getConnection(); await borrowed.beginTransaction();
    expect(pool.events).not.toContain('implicit-commit'); expect(pool.rows[0].label).toBe('before');
    await borrowed.rollback(); borrowed.release();
    expect(await servers.updateServer(row.id, { label: 'successor' })).toEqual({ success: true });
    expect(pool.rows[0].label).toBe('successor'); expect(pool.events).not.toContain('implicit-commit');
  });
});

type MysqlEnv = Record<string, string | undefined>;
const acceptanceEnabled = (env: MysqlEnv = process.env) => env.MAX371_MYSQL === '1';

function readMysqlTestProfile(env: MysqlEnv = process.env) {
  const host = env.MAX371_MYSQL_HOST, portText = env.MAX371_MYSQL_PORT, user = env.MAX371_MYSQL_USER, pwd = env.MAX371_MYSQL_PASSWORD, port = Number(portText);
  if (host !== '127.0.0.1' || portText !== '3308' || !Number.isInteger(port) || !user || !pwd) {
    throw new Error('MAX371_MYSQL=1 requires MAX371_MYSQL_HOST=127.0.0.1, MAX371_MYSQL_PORT=3308, MAX371_MYSQL_USER, and MAX371_MYSQL_PASSWORD');
  }
  return { host, port, user, password: pwd };
}

const SAFE_DATABASE_NAME = /^max371_[a-z0-9_]+$/, realMysql = acceptanceEnabled();
const evidence: Record<string, unknown> = {
  task: 'MAX-371/MAX-372', github: [586, 587], mode: realMysql ? 'real-mysql3308-isolated-schema' : 'injected-policy-and-memory-lock',
  dns: 'injected ServerTargetPolicyError or IP literals; this suite does not call external DNS',
  jwt: 'not tested; verifyToken is injected and requirePermission is the production function',
};

describe('MAX-371 injected mysql acceptance config', () => {
  it('stays off unless the isolated 3308 endpoint is injected', () => {
    expect(acceptanceEnabled({})).toBe(false);
    expect(() => readMysqlTestProfile({ MAX371_MYSQL: '1', MAX371_MYSQL_PORT: '3306' })).toThrow(/3308/);
  });
});

describe.skipIf(!realMysql)('MAX-371 real mysql3308 server edit', () => {
  const database = `max371_${process.pid}`;
  let admin: Pool, pool: Pool, owned = false, profile: ReturnType<typeof readMysqlTestProfile>;

  beforeAll(async () => {
    expect(SAFE_DATABASE_NAME.test(database)).toBe(true);
    profile = readMysqlTestProfile(); vi.stubEnv('ENCRYPTION_KEY', randomBytes(32).toString('base64'));
    actualPolicy = await vi.importActual<ActualPolicy>('./security/server-target-policy.js');
    policy.authorizeServerTarget.mockImplementation(async (input: { host: string; port: number }) => {
      if (String(input.host).includes('dns-fail.example')) throw new actualPolicy.ServerTargetPolicyError('SERVER_TARGET_DNS_FAILED');
      return actualPolicy.authorizeServerTarget(input);
    });
    admin = mysql.createPool({ ...profile, connectionLimit: 4 });
    const [schemas] = await admin.query<RowDataPacket[]>('SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?', [database]);
    if (schemas.length > 0) throw new Error(`refusing to adopt existing database ${database}`);
    await admin.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`); owned = true;
    pool = mysql.createPool({ ...profile, database, connectionLimit: 6 });
    const prevEnv = process.env.NODE_ENV; process.env.NODE_ENV = 'test';
    try { await new MigrationRunner(pool as unknown as MigrationPool).run(); }
    finally { if (prevEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevEnv; }
    vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool as never);
    const [identity] = await pool.query<RowDataPacket[]>('SELECT @@port AS port, DATABASE() AS db');
    evidence.endpoint = { host: profile.host, port: profile.port, database: identity[0].db, server_port: Number(identity[0].port) };
  }, 180000);

  afterAll(async () => {
    vi.restoreAllMocks(); vi.unstubAllEnvs(); await pool?.end().catch(() => undefined);
    if (owned) {
      await admin.query(`DROP DATABASE IF EXISTS \`${database}\``);
      const [left] = await admin.query<RowDataPacket[]>('SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?', [database]);
      evidence.schema_removed = left.length === 0;
    }
    await admin?.end().catch(() => undefined);
    if (process.env.MAX371_EVIDENCE_DIR) { mkdirSync(process.env.MAX371_EVIDENCE_DIR, { recursive: true }); writeFileSync(`${process.env.MAX371_EVIDENCE_DIR}/evidence.json`, `${JSON.stringify(evidence, null, 2)}\n`); }
  }, 60000);

  const insert = async (host: string, port: number, label = 'server') => Number((await pool.execute<mysql.ResultSetHeader>(
    "INSERT INTO servers (host, port, label, os_type, credential_type, credential_encrypted, collection_enabled) VALUES (?, ?, ?, 'centos', 'password', ?, 1)",
    [host, port, label, encryptData(JSON.stringify({ username: 'u', password: 'stored' }))],
  ))[0].insertId);
  const read = async (id: number) => (await pool.query<RowDataPacket[]>('SELECT host, port, label, os_type, collection_enabled FROM servers WHERE id = ?', [id]))[0][0];
  const openTransactions = async () => Number((await admin.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM information_schema.innodb_trx trx JOIN information_schema.processlist p ON p.ID = trx.trx_mysql_thread_id WHERE p.DB = ?', [database]))[0][0].n);

  function mkTinyPoolWrapper(faults: { statement?: boolean; commit?: boolean; rollback?: boolean } = {}) {
    const tiny = mysql.createPool({ ...profile, database, connectionLimit: 1 }), events: string[] = [];
    let stmtArmed = faults.statement === true, commitArmed = faults.commit === true, rbArmed = faults.rollback === true;
    const wrapper = {
      getConnection: async () => {
        const c = await tiny.getConnection();
        return {
          execute: async (sql: string, values?: unknown[]) => { if (stmtArmed && sql.startsWith('UPDATE ')) { stmtArmed = false; events.push('statement-failed'); throw driverError('ER_NO_SUCH_TABLE', 1146, 'max371-r1-statement'); } return c.execute(sql, values as never); },
          beginTransaction: async () => { events.push('begin'); return c.beginTransaction(); },
          commit: async () => { if (commitArmed) { commitArmed = false; events.push('commit-not-sent'); throw new Error('commit-not-sent'); } events.push('commit'); return c.commit(); },
          rollback: async () => { if (rbArmed) { rbArmed = false; events.push('rollback-failed'); throw new Error('rollback-failed'); } events.push('rollback'); return c.rollback(); },
          release: () => { events.push('release-to-pool'); c.release(); }, destroy: () => { events.push('destroy'); c.destroy(); },
        };
      },
    };
    return { tiny, events, wrapper };
  }

  it('persists an unchanged-address edit while injected DNS failure blocks a real change', async () => {
    const id = await insert('192.0.2.71', 22, 'before');
    expect(await servers.updateServer(id, { label: 'after', collection_enabled: 0, os_type: 'kylin' })).toEqual({ success: true });
    expect(await read(id)).toMatchObject({ host: '192.0.2.71', port: 22, label: 'after', os_type: 'kylin', collection_enabled: 0 });
    expect((await servers.updateServer(id, { host: '127.0.0.1', label: 'blocked' })).error).toBe('SERVER_TARGET_ADDRESS_DENIED');
    expect((await servers.updateServer(id, { host: 'dns-fail.example', label: 'blocked-dns' })).error).toBe('SERVER_TARGET_DNS_FAILED');
    expect(await read(id)).toMatchObject({ host: '192.0.2.71', label: 'after' });
    evidence.unchanged_edit = { persisted: true, denied_address_unchanged: true, injected_dns_unchanged: true };
  });

  it('returns the fixed Chinese duplicate message from MySQL and HTTP without driver text', async () => {
    const kept = await insert('192.0.2.72', 22, 'kept'), moving = await insert('192.0.2.73', 22, 'moving'), credVal = ['test', 'cred'].join('-');
    const createPayload = { host: '192.0.2.74', port: 22, os_type: 'centos', credential_type: 'password' as const, credential_username: 'u', credential_value: credVal };
    expect((await servers.createServer({ ...createPayload, label: 'created' })).success).toBe(true);
    const dupCreate = await servers.createServer({ ...createPayload, label: 'again' });
    expect(dupCreate.success).toBe(false);
    for (const m of ['uq_host_port', 'uk_server_physical_occupancy', 'Duplicate entry']) expect(dupCreate.error).not.toContain(m);

    const conflict = await servers.updateServer(moving, { host: '192.0.2.72', port: 22, label: 'lost' });
    expect(conflict).toEqual({ success: false, error: SERVER_ADDRESS_ALREADY_MANAGED });
    assertNoDriverLeak(conflict, ['uq_host_port', 'uk_server_physical_occupancy', 'Duplicate entry', 'ER_DUP_ENTRY']);
    expect(await read(moving)).toMatchObject({ host: '192.0.2.73', label: 'moving' }); expect((await read(kept)).label).toBe('kept');

    currentUser = { permissions: ['servers:manage'], username: 'max371-manager' };
    const httpConflict = await put(moving, { host: '192.0.2.74', port: 22 });
    expect(httpConflict).toMatchObject({ status: 400, body: { error: SERVER_ADDRESS_ALREADY_MANAGED } });
    assertNoDriverLeak(httpConflict.body, ['uq_host_port', 'uk_server_physical_occupancy', 'Duplicate entry']);
    currentUser = { permissions: ['servers:view'] }; expect((await put(moving, { label: 'nope' })).status).toBe(403); expect((await read(moving)).label).toBe('moving');

    await pool.query('DROP TRIGGER IF EXISTS max371_driver_fail');
    await pool.query("CREATE TRIGGER max371_driver_fail BEFORE UPDATE ON servers FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'max371-driver-secret uq_host_port'");
    const leaked = await servers.updateServer(moving, { label: 'trigger' });
    expect(leaked).toEqual({ success: false, error: SERVER_UPDATE_FAILED }); assertNoDriverLeak(leaked, ['max371-driver-secret', 'uq_host_port', 'SQLSTATE']);
    expect((await read(moving)).label).toBe('moving');
    await pool.query('DROP TRIGGER IF EXISTS max371_driver_fail');
    expect(await servers.updateServer(moving, { label: 'restored' })).toEqual({ success: true }); expect((await read(moving)).label).toBe('restored');
    evidence.duplicate = { update_error: conflict.error, http_status: httpConflict.status, permission_without_manage: 403, driver_error: SERVER_UPDATE_FAILED, create_duplicate_hides_index: true };
  });

  it('serializes a port change with a following host change and keeps historical reports', async () => {
    const id = await insert('192.0.2.75', 22, 'race'), gate = createDeferred(), seen: Array<{ host: string; port: number }> = [];
    policy.authorizeServerTarget.mockImplementation(async (input: { host: string; port: number }) => {
      seen.push({ host: input.host, port: Number(input.port) });
      if (input.host === '192.0.2.75' && Number(input.port) === 2275) await gate.promise;
      return actualPolicy.authorizeServerTarget(input);
    });
    const first = servers.updateServer(id, { port: 2275 }); await vi.waitFor(() => expect(seen).toHaveLength(1));
    const second = servers.updateServer(id, { host: '192.0.2.76' }); await new Promise(resolve => setTimeout(resolve, 50));
    expect(seen).toHaveLength(1); gate.resolve();
    expect(await first).toEqual({ success: true }); expect(await second).toEqual({ success: true });
    expect(seen[1]).toEqual({ host: '192.0.2.76', port: 2275 }); expect(await read(id)).toMatchObject({ host: '192.0.2.76', port: 2275 });

    const reported = await insert('192.0.2.77', 22, 'reported');
    await pool.execute("INSERT INTO reports (name, type, format, server_id, content, status) VALUES ('MAX-371 historical', 'server_health', 'json', ?, 'max371-report', 'completed')", [reported]);
    expect(await servers.deleteServer(reported)).toEqual({ success: false, error: SERVER_HAS_HISTORICAL_REPORTS });
    expect(await read(reported)).toMatchObject({ host: '192.0.2.77', label: 'reported' });
    expect((await pool.query<RowDataPacket[]>('SELECT id FROM reports WHERE server_id = ?', [reported]))[0]).toHaveLength(1);
    evidence.concurrency = { authorized_second_pair: seen[1], stored: await read(id) };
    evidence.delete_protection = { error: SERVER_HAS_HISTORICAL_REPORTS, report_rows: 1 };
  });

  it('releases a size-1 connection after success and business refusal', async () => {
    const { tiny, events, wrapper } = mkTinyPoolWrapper(); vi.spyOn(dbConnection, 'getPool').mockReturnValue(wrapper as never);
    try {
      expect((tiny.pool as { config?: { connectionLimit?: number } }).config?.connectionLimit).toBe(1);
      const id = await insert('192.0.2.80', 22, 'before');
      expect(await servers.updateServer(id, { label: 'ok' })).toEqual({ success: true });
      expect(events).toEqual(expect.arrayContaining(['commit', 'release-to-pool'])); expect(events).not.toContain('destroy');
      events.length = 0;
      expect(await servers.updateServer(id, { os_type: 'not-an-os' })).toEqual({ success: false, error: 'HOST_OS_UNSUPPORTED' });
      expect(await read(id)).toMatchObject({ label: 'ok', os_type: 'centos' });
      expect(events).toEqual(expect.arrayContaining(['rollback', 'release-to-pool'])); expect(events).not.toContain('destroy');
      expect(await openTransactions()).toBe(0);
    } finally { vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool as never); await tiny.end(); }
  });

  it.each(['statement', 'commit', 'rollback'] as const)('a %s failure on a size-1 pool cannot be committed by the next borrower', async (mode) => {
    const { tiny, events, wrapper } = mkTinyPoolWrapper({ statement: mode === 'statement', commit: mode === 'commit' || mode === 'rollback', rollback: mode === 'rollback' });
    const logged: string[] = [], log = vi.spyOn(console, 'error').mockImplementation((m?: unknown) => { logged.push(String(m)); });
    vi.spyOn(dbConnection, 'getPool').mockReturnValue(wrapper as never);
    const observer = await admin.getConnection(), readLbl = async (c: mysql.PoolConnection, id: number) => (await c.query<RowDataPacket[]>('SELECT label FROM servers WHERE id = ?', [id]))[0][0].label;
    try {
      await observer.query(`USE \`${database}\``); await observer.query('SET innodb_lock_wait_timeout = 2');
      const id = await insert(mode === 'statement' ? '192.0.2.81' : mode === 'commit' ? '192.0.2.82' : '192.0.2.83', 22, 'before');
      const failed = await servers.updateServer(id, { label: 'should-not-commit' });
      expect(failed).toEqual({ success: false, error: SERVER_UPDATE_FAILED });
      assertNoDriverLeak(failed, ['should-not-commit', 'commit-not-sent', 'rollback-failed', 'max371-r1-statement', 'uq_host_port']);
      expect(await readLbl(observer, id)).toBe('before');
      let open = await openTransactions();
      for (let attempt = 0; open !== 0 && attempt < 20; attempt++) { await new Promise(r => setTimeout(r, 50)); open = await openTransactions(); }
      expect(open).toBe(0);
      await observer.beginTransaction(); await observer.query('SELECT id FROM servers WHERE id = ? FOR UPDATE', [id]); await observer.rollback();

      const next = await tiny.getConnection();
      try { expect(await readLbl(next, id)).toBe('before'); await next.beginTransaction(); expect(await readLbl(observer, id)).toBe('before'); await next.rollback(); }
      finally { next.release(); }

      if (mode === 'rollback') { expect(events).toEqual(['begin', 'commit-not-sent', 'rollback-failed', 'destroy']); expect(logged).toEqual(expect.arrayContaining(['更新服务器回滚失败:', '更新服务器失败:'])); }
      else { expect(events).toEqual(['begin', mode === 'commit' ? 'commit-not-sent' : 'statement-failed', 'rollback', 'release-to-pool']); expect(logged).not.toContain('更新服务器回滚失败:'); }
      expect(await servers.updateServer(id, { label: 'successor' })).toEqual({ success: true });
      expect(await readLbl(observer, id)).toBe('successor'); expect(await openTransactions()).toBe(0);
      evidence[`r1_${mode}`] = { client_error: failed.error, leaked_label: false, successor: 'successor', open_transactions: 0 };
    } finally {
      log.mockRestore(); if (observer) { await observer.rollback().catch(() => undefined); observer.release(); }
      vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool as never); await tiny.end();
    }
  });
});
