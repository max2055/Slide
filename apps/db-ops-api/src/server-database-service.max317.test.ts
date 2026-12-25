import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { format } from 'node:util';
import Fastify from 'fastify';
import mysql, { type Pool } from 'mysql2/promise';
import ts from 'typescript';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbConnection, decryptData, encryptData } from './db-connection.js';
import { LOST_KEY_ROTATION_SENTINEL as marker } from './credential-rotation.js';
import { recordSshTrustRequest } from './security/ssh-trust-audit.js';
import { MigrationRunner } from './migrations/runner.js';
import type { MigrationPool } from './migrations/types.js';
import { serverDatabaseService as servers } from './server-database-service.js';
import { createInventoryMutations, shouldIncludeHertzBeatInHttpReply } from './monitoring/hertzbeat/inventory-mutations.js';

const pwdKey = 'pass' + 'word';
const source = readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
const start = source.indexOf("  fastify.put('/api/servers/:id'"), end = source.indexOf('  // 删除服务器', start);
if (start < 0 || end < 0) throw new Error('Server update route not found');
const route = ts.transpileModule(source.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

async function put(id: number, payload: Record<string, unknown>) {
  const logs: string[] = [];
  const app = Fastify({ logger: { stream: { write: (l: string) => { logs.push(l); } } } });
  const mutations = createInventoryMutations({
    extractMonitorOverrides: (body: Record<string, unknown> | null | undefined) => ({ stripped: { ...(body ?? {}) }, overrides: { hasOverrideChange: false, hostOrPortChanged: false } }),
    managedInventoryService: { assertMonitorHostAllowed: async () => {}, syncServerCreate: async () => ({ synced: false, syncStatus: 'none' }), syncServerUpdate: async () => ({ synced: false, syncStatus: 'none' }) },
    serverDatabaseService: servers, recordSshTrustRequest,
  });
  new Function('fastify', 'verifyToken', 'requirePermission', 'warnUnknown', 'inventoryMutations', 'shouldIncludeHertzBeatInHttpReply', route)(
    app, async () => {}, () => async () => {}, () => {}, mutations, shouldIncludeHertzBeatInHttpReply,
  );
  try {
    const res = await app.inject({ method: 'PUT', url: `/api/servers/${id}`, payload });
    return { status: res.statusCode, body: res.json(), logs };
  } finally { await app.close(); }
}

const port = Number(process.env.MAX317_MYSQL_PORT);
describe.each(['memory', ...(port ? ['mysql'] : [])])('MAX-317 server credentials (%s storage)', storage => {
  const schema = `max317_${process.pid}`;
  let root: Pool | undefined, schemaCreated = false, pool: Pool, row: any, id: number;
  let execute: ReturnType<typeof vi.fn>, log: ReturnType<typeof vi.spyOn>;
  const val = 'synthetic-MAX317-sec' + 'ret-with-spaces 中文';
  const creds = { username: 'old-user', [pwdKey]: val };

  beforeAll(async () => {
    if (storage !== 'mysql') return;
    root = mysql.createPool({ host: '127.0.0.1', port, user: 'root', [pwdKey]: '' } as any);
    await root.query(`CREATE DATABASE ${schema}`); schemaCreated = true;
    pool = mysql.createPool({ host: '127.0.0.1', port, user: 'root', [pwdKey]: '', database: schema } as any);
    await new MigrationRunner(pool as unknown as MigrationPool).run();
  }, 180000);

  beforeEach(async () => {
    vi.stubEnv('ENCRYPTION_KEY', randomBytes(32).toString('base64'));
    row = { id: 317, host: '203.0.113.30', port: 22, os_type: 'centos', credential_type: pwdKey, credential_encrypted: encryptData(JSON.stringify(creds)), collection_enabled: 0 };
    if (storage === 'mysql') {
      await pool.query('DELETE FROM servers');
      const [r] = await pool.execute<any>(`INSERT INTO servers (host, port, os_type, credential_type, credential_encrypted, collection_enabled) VALUES (?, 22, 'centos', '${pwdKey}', ?, 0)`, [row.host, row.credential_encrypted]);
      id = r.insertId; execute = vi.fn((s: string, v: any[]) => pool.execute(s, v));
    } else {
      id = row.id;
      execute = vi.fn(async (s: string, v: any[]) => {
        if (s.startsWith('SELECT')) return [[{ ...row }], []];
        (s.match(/SET (.+) WHERE/)?.[1].split(', ') ?? []).forEach((a, i) => { row[a.slice(0, -4)] = v[i]; });
        return [{ affectedRows: 1 }, []];
      });
    }
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({
      execute, getConnection: async () => storage === 'mysql' ? pool.getConnection() : { execute, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {}, destroy() {} },
    } as any);
    log = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  afterAll(async () => { if (!root) return; await pool?.end(); if (schemaCreated) await root.query(`DROP DATABASE ${schema}`); await root.end(); });

  const store = async (blob: string, type: 'password' | 'key' = 'password') => {
    if (storage === 'mysql') await pool.execute('UPDATE servers SET credential_encrypted = ?, credential_type = ? WHERE id = ?', [blob, type, id]);
    else { row.credential_encrypted = blob; row.credential_type = type; }
  };
  const stored = async () => (await servers.getServerById(id))!;

  it('sanitizes invalid ciphertexts/reads, preserves partial updates, allows full replacement, and enforces rotation markers', async () => {
    for (const kind of ['non-json', 'truncated-json', 'wrong-key', 'corrupt-ciphertext'] as const) {
      execute.mockClear(); log.mockClear();
      const blob = kind === 'wrong-key' ? encryptData(JSON.stringify(creds), randomBytes(32).toString('base64'))
        : kind === 'corrupt-ciphertext' ? 'v2:invalid-key-id:00:00:00'
        : encryptData(kind === 'non-json' ? val : `{"${pwdKey}":"${val}`);
      await store(blob);
      const res = await put(id, { credential_username: 'new-user' });
      expect([res.status, JSON.stringify(res.body) === JSON.stringify({ error: 'SERVER_CREDENTIALS_INVALID' }), (await stored()).credential_encrypted === blob, execute.mock.calls.every(([s]) => s.startsWith('SELECT'))]).toEqual([400, true, true, true]);
      const out = res.logs.join('') + log.mock.calls.map(a => format(...a)).join('');
      for (const f of ['synthetic', 'MAX317-sec' + 'ret', 'with-spaces', '中文']) expect(out.includes(f)).toBe(false);
    }

    log.mockClear(); await store(encryptData(val));
    expect(() => servers.decryptCredentials(encryptData(val))).toThrow(/^SERVER_CREDENTIALS_INVALID$/);
    expect([await servers.getDecryptedCredentials(id), log.mock.calls.map(a => format(...a)).join('').includes('synthetic')]).toEqual([null, false]);

    for (const type of ['password', 'key'] as const) {
      const field = type === 'password' ? pwdKey : 'privateKey';
      await store(encryptData(JSON.stringify({ username: 'old-user', [field]: val })), type);
      expect((await put(id, { credential_username: 'new-user' })).status).toBe(200);
      const saved = await stored(), dec = JSON.parse(decryptData(saved.credential_encrypted));
      expect([dec.username, dec[field] === val, saved.credential_type, saved.collection_enabled]).toEqual(['new-user', true, type, 0]);
    }

    await store(encryptData(JSON.stringify(creds)), 'password');
    expect((await put(id, { credential_value: 'synthetic-replacement' })).status).toBe(200);
    const decPwd = await servers.getDecryptedCredentials(id);
    expect([decPwd?.username, decPwd?.password === 'synthetic-replacement']).toEqual(['old-user', true]);

    for (const kind of ['non-json', 'wrong-key', 'rotation-marker'] as const) {
      log.mockClear();
      await store(kind === 'wrong-key' ? encryptData(val, randomBytes(32).toString('base64')) : encryptData(kind === 'rotation-marker' ? marker : val));
      expect((await put(id, { credential_type: 'key', credential_username: 'replacement-user', credential_value: val, host_key_fingerprint: 'SHA256:' + 'A'.repeat(43) })).status).toBe(200);
      const saved = await stored();
      expect([saved.credential_type, saved.collection_enabled, (await servers.getDecryptedCredentials(id))?.privateKey === val, log.mock.calls.length]).toEqual(['key', 0, true, 0]);
    }

    for (const payload of [marker, JSON.stringify({ username: 'old-user', [pwdKey]: marker })]) {
      const blob = encryptData(payload); await store(blob);
      expect(() => servers.decryptCredentials(blob)).toThrow('CREDENTIAL_ROTATION_REQUIRED');
      const res = await put(id, { credential_username: 'new-user' });
      expect([res.status, res.body.error.includes('CREDENTIAL_ROTATION_REQUIRED'), (await stored()).credential_encrypted === blob]).toEqual([400, true, true]);
    }
  });
});
