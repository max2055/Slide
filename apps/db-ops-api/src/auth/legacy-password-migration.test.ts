import { createHash, randomUUID } from 'node:crypto';
import bcrypt from 'bcrypt';
import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthDatabaseService } from '../auth-database-service.js';
import { createDeferred } from '../../tests/helpers/index.js';

const OLD_PWD = 'legacy-password';
const NEW_PWD = 'replaced-password';
const CAS_SQL = 'CAST(password_hash AS BINARY) = ?';
const sha256 = (val: string) => createHash('sha256').update(val).digest('hex');

type UserRow = { id: number; username: string; password_hash: string; status: string; session_version: number };
type TokenRow = { user_id: number; revoked: number };

function createMemoryAuth() {
  const users: UserRow[] = [], tokens: TokenRow[] = [], casSql: string[] = [], casFinished: Promise<unknown>[] = [];
  let casHold: Promise<void> | null = null, entered = false;
  const casEntered = createDeferred<void>();
  const holdMigration = () => { const gate = createDeferred<void>(); casHold = gate.promise; return { entered: casEntered.promise, release: gate.resolve }; };

  async function execute(sql: string, params: unknown[] = []) {
    const text = sql.replace(/\s+/g, ' ').trim();
    if (text.startsWith('SELECT id, username, password_hash FROM users WHERE username = ?')) {
      return [users.filter(u => u.username === params[0] && u.status === 'active').map(u => ({ ...u }))];
    }
    if (text.includes(CAS_SQL)) {
      casSql.push(text);
      const task = (async () => {
        if (!entered) { entered = true; casEntered.resolve(); }
        if (casHold) await casHold;
        const [nextHash, id, expected] = params as [string, number, string];
        const user = users.find(i => i.id === id);
        if (!user || !Buffer.from(user.password_hash).equals(Buffer.from(expected))) return [{ affectedRows: 0 }];
        user.password_hash = nextHash; return [{ affectedRows: 1 }];
      })();
      casFinished.push(task); return task;
    }
    if (text === 'UPDATE users SET password_hash = ?, session_version = session_version + 1 WHERE id = ?') {
      const user = users.find(i => i.id === params[1]);
      if (!user) return [{ affectedRows: 0 }];
      user.password_hash = String(params[0]); user.session_version += 1; return [{ affectedRows: 1 }];
    }
    if (text === 'UPDATE refresh_tokens SET revoked = TRUE WHERE user_id = ?') {
      for (const t of tokens) if (t.user_id === params[0]) t.revoked = 1;
      return [{ affectedRows: 1 }];
    }
    if (text.startsWith('SELECT id FROM users WHERE username = ?')) return [users.filter(u => u.username === params[0]).map(u => ({ id: u.id }))];
    if (text.startsWith('UPDATE users SET ') && text.endsWith('WHERE username = ?')) {
      const user = users.find(i => i.username === params.at(-1));
      if (!user) return [{ affectedRows: 0 }];
      let idx = 0;
      if (text.includes('status = ?')) user.status = String(params[idx++]);
      if (text.includes('password_hash = ?')) user.password_hash = String(params[idx++]);
      user.session_version += 1; return [{ affectedRows: 1 }];
    }
    throw new Error(`unexpected sql: ${text}`);
  }
  const connection = { beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {}, execute };
  const service = new AuthDatabaseService(() => ({ execute, getConnection: async () => connection }) as never);
  return { users, tokens, service, holdMigration, casSql, casFinished };
}

function seed(auth: ReturnType<typeof createMemoryAuth>, hash: string, sessionVersion = 5) {
  auth.users.push({ id: 41, username: 'legacy-user', password_hash: hash, status: 'active', session_version: sessionVersion });
  auth.tokens.push({ user_id: 41, revoked: 0 });
}

async function settle(auth: ReturnType<typeof createMemoryAuth>, count = 1) {
  const deadline = Date.now() + 5000;
  while (auth.casFinished.length < count) {
    if (Date.now() > deadline) throw new Error(`expected ${count} migration attempts, saw ${auth.casFinished.length}`);
    await new Promise(r => setTimeout(r, 10));
  }
  await Promise.all(auth.casFinished);
}

describe('legacy password migration compare-and-swap (in-memory)', () => {
  it('upgrades unchanged SHA-256 hash without touching session_version/tokens, and skips wrong/bcrypt hashes', async () => {
    const auth = createMemoryAuth(); seed(auth, sha256(OLD_PWD));
    await expect(auth.service.verifyPassword('legacy-user', OLD_PWD)).resolves.toBe(true);
    await settle(auth);
    const user = auth.users[0];
    expect(user.password_hash.startsWith('$2')).toBe(true);
    expect(await bcrypt.compare(OLD_PWD, user.password_hash)).toBe(true);
    expect(await bcrypt.compare(NEW_PWD, user.password_hash)).toBe(false);
    expect(user.session_version).toBe(5); expect(auth.tokens[0].revoked).toBe(0);
    expect(auth.casSql).toHaveLength(1); expect(auth.casSql[0]).not.toContain('session_version');
    auth.casFinished.length = 0;
    await expect(auth.service.verifyPassword('legacy-user', OLD_PWD)).resolves.toBe(true);
    expect(auth.casFinished).toHaveLength(0); expect(user.session_version).toBe(5);

    const a2 = createMemoryAuth(); seed(a2, sha256(OLD_PWD));
    await expect(a2.service.verifyPassword('legacy-user', 'wrong-password')).resolves.toBe(false);
    expect(a2.casFinished).toHaveLength(0); expect(a2.users[0].password_hash).toBe(sha256(OLD_PWD));
    a2.users[0].password_hash = await bcrypt.hash(OLD_PWD, 4);
    await expect(a2.service.verifyPassword('legacy-user', OLD_PWD)).resolves.toBe(true);
    expect(a2.casFinished).toHaveLength(0); expect(a2.users[0].session_version).toBe(5);
  });

  it.each(['change', 'reset'] as const)('keeps concurrent %s and its session_version', async (kind) => {
    const auth = createMemoryAuth(); seed(auth, sha256(OLD_PWD));
    const gate = auth.holdMigration();
    const login = auth.service.verifyPassword('legacy-user', OLD_PWD);
    await gate.entered;
    await expect(kind === 'change' ? auth.service.changePassword(41, NEW_PWD) : auth.service.updateUser('legacy-user', { newPassword: NEW_PWD })).resolves.toEqual({ success: true });
    gate.release(); await expect(login).resolves.toBe(true); await settle(auth);
    expect(await bcrypt.compare(NEW_PWD, auth.users[0].password_hash)).toBe(true);
    expect(await bcrypt.compare(OLD_PWD, auth.users[0].password_hash)).toBe(false);
    expect(auth.users[0].session_version).toBe(6); expect(auth.tokens[0].revoked).toBe(1);
  });

  it('handles two concurrent legacy logins and skips migration when observed hash changes only by letter case', async () => {
    const auth = createMemoryAuth(); seed(auth, sha256(OLD_PWD), 2);
    expect(await Promise.all([auth.service.verifyPassword('legacy-user', OLD_PWD), auth.service.verifyPassword('legacy-user', OLD_PWD)])).toEqual([true, true]);
    await settle(auth, 2);
    expect(auth.users[0].password_hash.startsWith('$2')).toBe(true);
    expect(await bcrypt.compare(OLD_PWD, auth.users[0].password_hash)).toBe(true);
    expect(auth.users[0].session_version).toBe(2); expect(auth.tokens[0].revoked).toBe(0); expect(auth.casSql).toHaveLength(2);

    const a2 = createMemoryAuth(), legacy = sha256(OLD_PWD); seed(a2, legacy);
    const gate = a2.holdMigration();
    const login = a2.service.verifyPassword('legacy-user', OLD_PWD);
    await gate.entered; a2.users[0].password_hash = legacy.toUpperCase(); gate.release();
    await expect(login).resolves.toBe(true); await settle(a2);
    expect(a2.users[0].password_hash).toBe(legacy.toUpperCase()); expect(a2.users[0].session_version).toBe(5); expect(a2.tokens[0].revoked).toBe(0);
  });
});

const mysqlPort = Number(process.env.MAX304_TEST_MYSQL_PORT);
describe.skipIf(!mysqlPort)('legacy password migration compare-and-swap (real MySQL)', () => {
  const database = `max304_cas_${process.pid}_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const options = { host: '127.0.0.1', port: mysqlPort, user: process.env.MAX304_TEST_MYSQL_USER ?? 'root', password: process.env.MAX304_TEST_MYSQL_PASSWORD ?? '' };
  let admin: Pool, pool: Pool;

  beforeAll(async () => {
    admin = mysql.createPool(options);
    await admin.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    pool = mysql.createPool({ ...options, database, connectionLimit: 8 });
    await pool.query(`CREATE TABLE users (id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, username VARCHAR(50) NOT NULL, password_hash VARCHAR(255) NOT NULL, status VARCHAR(20) NOT NULL DEFAULT 'active', session_version BIGINT UNSIGNED NOT NULL DEFAULT 1) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    await pool.query(`CREATE TABLE refresh_tokens (id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, user_id INT UNSIGNED NOT NULL, revoked BOOLEAN NOT NULL DEFAULT FALSE) ENGINE=InnoDB`);
  });
  afterAll(async () => { await pool?.end().catch(() => {}); if (admin) { try { await admin.query(`DROP DATABASE IF EXISTS \`${database}\``); } finally { await admin.end(); } } });

  const readUser = async (id: number) => (await pool.execute<RowDataPacket[]>('SELECT password_hash, session_version FROM users WHERE id = ?', [id]))[0][0] as { password_hash: string; session_version: number };
  const readRevoked = async (id: number) => Number((await pool.execute<RowDataPacket[]>('SELECT revoked FROM refresh_tokens WHERE user_id = ?', [id]))[0][0].revoked);
  async function insertLegacy(username: string) {
    const [res] = await pool.execute('INSERT INTO users (username, password_hash, session_version) VALUES (?, ?, 5)', [username, sha256(OLD_PWD)]) as [{ insertId: number }, unknown];
    await pool.execute('INSERT INTO refresh_tokens (user_id, revoked) VALUES (?, FALSE)', [res.insertId]);
    return res.insertId;
  }
  function pausingPool(real: Pool) {
    const entered = createDeferred<void>(), release = createDeferred<void>(), finished: Promise<unknown>[] = [];
    let seen = false;
    const proxied = {
      execute: async (sql: string, params?: unknown[]) => {
        if (sql.includes(CAS_SQL)) { if (!seen) { seen = true; entered.resolve(); } await release.promise; const t = real.execute(sql, params as never); finished.push(t); return t; }
        return real.execute(sql, params as never);
      },
      getConnection: () => real.getConnection(),
    };
    return { pool: proxied, entered: entered.promise, release: release.resolve, finished };
  }

  it('enforces binary CAS equality, protects concurrent resets/logins, and skips case-changed hashes', async () => {
    const legacy = sha256(OLD_PWD);
    await pool.execute('INSERT INTO users (username, password_hash, session_version) VALUES (?, ?, 5)', ['case-probe', legacy.toUpperCase()]);
    expect(((await pool.execute('UPDATE users SET password_hash = ? WHERE username = ? AND password_hash = ?', ['loose-match', 'case-probe', legacy]))[0] as any).affectedRows).toBe(1);
    await pool.execute('UPDATE users SET password_hash = ? WHERE username = ?', [legacy.toUpperCase(), 'case-probe']);
    expect(((await pool.execute('UPDATE users SET password_hash = ? WHERE username = ? AND CAST(password_hash AS BINARY) = ?', ['strict-match', 'case-probe', legacy]))[0] as any).affectedRows).toBe(0);
    expect((await pool.execute<RowDataPacket[]>('SELECT password_hash FROM users WHERE username = ?', ['case-probe']))[0][0].password_hash).toBe(legacy.toUpperCase());

    for (const [username, reset] of [['change-user', 'change'], ['reset-user', 'reset']] as const) {
      const userId = await insertLegacy(username), paused = pausingPool(pool), service = new AuthDatabaseService(() => paused.pool as never);
      const login = service.verifyPassword(username, OLD_PWD);
      await paused.entered;
      await expect(reset === 'change' ? service.changePassword(userId, NEW_PWD) : service.updateUser(username, { newPassword: NEW_PWD })).resolves.toEqual({ success: true });
      paused.release(); await expect(login).resolves.toBe(true); await Promise.all(paused.finished);
      const user = await readUser(userId);
      expect(await bcrypt.compare(NEW_PWD, user.password_hash)).toBe(true); expect(await bcrypt.compare(OLD_PWD, user.password_hash)).toBe(false);
      expect(Number(user.session_version)).toBe(6); expect(await readRevoked(userId)).toBe(1);
    }

    for (const [uname, calls] of [['quiet-user', 1], ['race-user', 2]] as const) {
      const uid = await insertLegacy(uname), svc = new AuthDatabaseService(() => pool);
      expect(await Promise.all(Array.from({ length: calls }, () => svc.verifyPassword(uname, OLD_PWD)))).toEqual(Array(calls).fill(true));
      let row = await readUser(uid); const dl = Date.now() + 15000;
      while (!row.password_hash.startsWith('$2') && Date.now() < dl) { await new Promise(r => setTimeout(r, 25)); row = await readUser(uid); }
      expect(row.password_hash.startsWith('$2')).toBe(true); expect(await bcrypt.compare(OLD_PWD, row.password_hash)).toBe(true);
      expect(Number(row.session_version)).toBe(5); expect(await readRevoked(uid)).toBe(0);
    }

    const cid = await insertLegacy('case-user'), paused = pausingPool(pool), svc = new AuthDatabaseService(() => paused.pool as never);
    const login = svc.verifyPassword('case-user', OLD_PWD);
    await paused.entered; const upper = sha256(OLD_PWD).toUpperCase();
    await pool.execute('UPDATE users SET password_hash = ? WHERE id = ?', [upper, cid]);
    paused.release(); await expect(login).resolves.toBe(true); await Promise.all(paused.finished);
    const u = await readUser(cid);
    expect(u.password_hash).toBe(upper); expect(Number(u.session_version)).toBe(5); expect(await readRevoked(cid)).toBe(0);
  });
});
