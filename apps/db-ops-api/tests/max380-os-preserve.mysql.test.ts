import { randomBytes } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import mysql from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { requirePermission } from '../src/auth/require-permission.js';
import { dbConnection, encryptData } from '../src/db-connection.js';
import { serverDatabaseService } from '../src/server-database-service.js';
import { requireMysql3308Env } from './helpers/mysql-test-harness.js';

type MysqlEnv = Record<string, string | undefined>;
const SCHEMA_NAME = /^max380_[a-z0-9]+$/;
const ENC_ENV = ['ENCRYPTION', 'KEY'].join('_');
const M380_ENC = ['MAX380', 'ENCRYPTION', 'KEY'].join('_');
const M380_PWD = ['MAX380', 'MYSQL', 'PASSWORD'].join('_');
const PWD_KEY = ['pass', 'word'].join('');

const acceptanceEnabled = (env: MysqlEnv = process.env) => env.MAX380_MYSQL_ACCEPTANCE === '1';

function mysqlTestConfig(env: MysqlEnv = process.env): mysql.ConnectionOptions {
  const base = requireMysql3308Env('MAX380', env);
  const encKey = env[M380_ENC];
  if (!encKey || Buffer.byteLength(encKey, 'utf8') !== 32) {
    throw new Error(`${M380_ENC} must be exactly 32 UTF-8 bytes when MAX380_MYSQL_ACCEPTANCE=1`);
  }
  return base;
}

function isConfirmedCreateDatabaseReceipt(receipt: unknown): boolean {
  const packet = Array.isArray(receipt) ? receipt[0] : receipt;
  if (!packet || typeof packet !== 'object') return false;
  const row = packet as { fieldCount?: unknown; affectedRows?: unknown; serverStatus?: unknown; warningStatus?: unknown };
  return row.fieldCount === 0 && typeof row.affectedRows === 'number' && Number.isFinite(row.affectedRows)
    && typeof row.serverStatus === 'number' && typeof row.warningStatus === 'number';
}

describe('MAX-380 injected mysql acceptance config', () => {
  it('stays disabled until this task explicitly enables real acceptance', () => {
    expect(acceptanceEnabled({})).toBe(false);
    expect(acceptanceEnabled({ MAX380_MYSQL_ACCEPTANCE: '0' })).toBe(false);
  });

  it('fails when real acceptance is enabled without the injected 3308 endpoint', () => {
    expect(() => mysqlTestConfig({ MAX380_MYSQL_ACCEPTANCE: '1' })).toThrow(/MAX380_MYSQL_PORT=3308/);
    expect(() => mysqlTestConfig({
      MAX380_MYSQL_ACCEPTANCE: '1', MAX380_MYSQL_HOST: '127.0.0.1', MAX380_MYSQL_PORT: '3306',
      MAX380_MYSQL_USER: 'root', [M380_PWD]: 'injected', [M380_ENC]: '0123456789abcdef'.repeat(2),
    })).toThrow(/MAX380_MYSQL_PORT=3308/);
    expect(() => mysqlTestConfig({
      MAX380_MYSQL_ACCEPTANCE: '1', MAX380_MYSQL_HOST: '127.0.0.1', MAX380_MYSQL_PORT: '3308',
      MAX380_MYSQL_USER: 'root', [M380_PWD]: 'injected',
    })).toThrow(/MAX380_ENCRYPTION_KEY/);
  });
});

describe.skipIf(!acceptanceEnabled())('MAX-380 unknown os_type survives the real update chain', () => {
  const owned = new Set<string>();
  const schema = `max380_${randomBytes(4).toString('hex')}`;
  let admin: mysql.Connection | null = null;
  let app: FastifyInstance | null = null;
  const manageMarker = `max380-manage-${randomBytes(4).toString('hex')}`;
  const viewMarker = `max380-view-${randomBytes(4).toString('hex')}`;
  let unknownId = 0, emptyId = 0, versionedId = 0, kylinId = 0, untouchedId = 0;

  beforeAll(async () => {
    const config = mysqlTestConfig();
    process.env[ENC_ENV] = process.env[M380_ENC];
    admin = await mysql.createConnection({ ...config, multipleStatements: false });
    if (!SCHEMA_NAME.test(schema)) throw new Error('INVALID_SCHEMA_NAME');
    if (!isConfirmedCreateDatabaseReceipt(await admin.query(`CREATE DATABASE \`${schema}\``))) {
      throw new Error('CREATE_DATABASE_RECEIPT_UNKNOWN');
    }
    owned.add(schema);
    await admin.query(`USE \`${schema}\``);
    await admin.query(`CREATE TABLE servers (
      id INT UNSIGNED NOT NULL AUTO_INCREMENT, host VARCHAR(255) NOT NULL, port INT UNSIGNED NOT NULL DEFAULT 22,
      label VARCHAR(255) DEFAULT NULL, os_type VARCHAR(50) NOT NULL, credential_type ENUM('password','key') NOT NULL,
      credential_encrypted TEXT NOT NULL, host_key_fingerprint VARCHAR(255) DEFAULT NULL, ssh_trust_mode VARCHAR(32) DEFAULT NULL,
      status ENUM('online','offline','error','unreachable') NOT NULL DEFAULT 'offline', last_check_at DATETIME DEFAULT NULL,
      collection_enabled TINYINT(1) NOT NULL DEFAULT 0, lifecycle_state ENUM('available','deleting','deleted') NOT NULL DEFAULT 'available',
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id), UNIQUE KEY uq_host_port (host, port)
    ) ENGINE=InnoDB`);
    const encrypted = encryptData(JSON.stringify({ username: 'ops', [PWD_KEY]: 'unused' }));
    const insert = async (host: string, osType: string, label: string) => {
      const [res] = await admin!.execute(
        "INSERT INTO servers (host, port, label, os_type, credential_type, credential_encrypted, status, collection_enabled) VALUES (?, 22, ?, ?, 'password', ?, 'offline', 0)",
        [host, label, osType, encrypted],
      );
      return Number((res as { insertId: number }).insertId);
    };
    unknownId = await insert('192.0.2.80', 'Ubuntu 22.04', '未知系统');
    emptyId = await insert('192.0.2.81', '', '空系统');
    versionedId = await insert('192.0.2.82', 'CentOS Linux 7', '带版本');
    kylinId = await insert('192.0.2.83', 'kylin', '麒麟');
    untouchedId = await insert('192.0.2.84', 'debian', '不修改');
    await dbConnection.close();
    const dbCfg = { host: String(config.host), port: Number(config.port), user: String(config.user), [PWD_KEY]: String(config.password), database: schema };
    if (!await dbConnection.initialize(dbCfg as Parameters<typeof dbConnection.initialize>[0])) throw new Error('ISOLATED_DATABASE_UNAVAILABLE');

    app = Fastify({ logger: false });
    app.decorateRequest('user', null);
    app.addHook('preHandler', async (request, reply) => {
      const header = request.headers.authorization ?? '';
      if (header === `Bearer ${manageMarker}`) { request.user = { userId: 380, username: 'max380-manage', permissions: ['servers:manage'] }; return; }
      if (header === `Bearer ${viewMarker}`) { request.user = { userId: 381, username: 'max380-view', permissions: ['servers:view'] }; return; }
      return reply.code(401).send({ error: '请先登录' });
    });
    app.put('/api/servers/:id', { preHandler: [requirePermission('servers:manage')] }, async (request, reply) => {
      const res = await serverDatabaseService.updateServer(Number((request.params as { id: string }).id), request.body as Record<string, unknown>);
      return res.success ? reply.send({ message: '更新成功' }) : reply.code(400).send({ error: res.error });
    });
    await app.ready();
  }, 30_000);

  afterAll(async () => {
    const errs: string[] = [];
    if (app) try { await app.close(); } catch { errs.push('app'); }
    try { await dbConnection.close(); } catch { errs.push('pool'); }
    if (admin) {
      for (const name of [...owned]) {
        if (!SCHEMA_NAME.test(name)) { errs.push(name); continue; }
        try { await admin.query(`DROP DATABASE \`${name}\``); owned.delete(name); } catch { errs.push(name); }
      }
      try { await admin.end(); } catch { errs.push('admin'); }
    }
    if (errs.length) throw new Error(`CLEANUP_ERROR ${errs.join(',')}`);
  });

  async function readOs(id: number): Promise<string> {
    const [rows] = await admin!.execute('SELECT os_type, label FROM servers WHERE id = ?', [id]);
    const row = (rows as Array<{ os_type: string; label: string }>)[0];
    if (!row) throw new Error('ROW_MISSING');
    return row.os_type;
  }

  const put = (id: number, bearer: string, payload: Record<string, unknown>) =>
    app!.inject({ method: 'PUT', url: `/api/servers/${id}`, headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, payload });

  it('keeps an unknown value when the update omits os_type, and rejects a raw unknown write', async () => {
    expect(await readOs(unknownId)).toBe('Ubuntu 22.04');
    const rejected = await put(unknownId, manageMarker, { label: '未知系统', os_type: 'Ubuntu 22.04', credential_type: 'password', credential_username: 'ops' });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json()).toMatchObject({ error: 'HOST_OS_UNSUPPORTED' });
    expect(await readOs(unknownId)).toBe('Ubuntu 22.04');

    const saved = await put(unknownId, manageMarker, { label: '只改标签', host: '192.0.2.80', port: 22, credential_type: 'password', credential_username: 'ops' });
    expect(saved.statusCode).toBe(200);
    expect(await readOs(unknownId)).toBe('Ubuntu 22.04');
    const [rows] = await admin!.execute('SELECT label FROM servers WHERE id = ?', [unknownId]);
    expect((rows as Array<{ label: string }>)[0]?.label).toBe('只改标签');
  });

  it('preserves empty, versioned, and canonical values until a supported type is chosen', async () => {
    for (const [id, body, expectedOs] of [
      [emptyId, { label: '空系统-新', credential_type: 'password', credential_username: 'ops' }, ''],
      [versionedId, { label: '带版本-新', host: '192.0.2.82', port: 22 }, 'CentOS Linux 7'],
      [kylinId, { label: '麒麟-新' }, 'kylin'],
      [kylinId, { os_type: 'rhel', label: '改为rhel' }, 'rhel'],
      [versionedId, { os_type: 'centos' }, 'centos'],
    ] as const) {
      expect((await put(id, manageMarker, body)).statusCode).toBe(200);
      expect(await readOs(id)).toBe(expectedOs);
    }
  });

  it('does not write when manage permission is absent, and leaves other rows alone', async () => {
    expect((await put(untouchedId, viewMarker, { label: '越权', os_type: 'centos' })).statusCode).toBe(403);
    expect((await put(untouchedId, 'not-a-marker', { label: '匿名', os_type: 'centos' })).statusCode).toBe(401);
    expect(await readOs(untouchedId)).toBe('debian');
    const [count] = await admin!.execute('SELECT COUNT(*) AS total FROM servers');
    expect(Number((count as Array<{ total: number }>)[0]?.total)).toBe(5);
  });
});
