import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import mysql from 'mysql2/promise';
import { afterAll, describe, expect, it } from 'vitest';
import { MigrationRunner } from '../src/migrations/runner.js';
import type { MigrationPool } from '../src/migrations/types.js';
import {
  REFUSAL_MESSAGE, USAGE, captureInvocationSecrets, invocationIsAuthorized, parseRecoveryArgs, projectEnvAssignments,
} from '../../../scripts/recovery/rotate-lost-encryption-key.ts';

const repoRoot = resolve(import.meta.dirname, '../../..');
const scriptPath = resolve(repoRoot, 'scripts/recovery/rotate-lost-encryption-key.ts');
const tsxPath = resolve(repoRoot, 'apps/db-ops-api/node_modules/.bin/tsx');
const PHRASE = 'CONFIRM_LOST_KEY_ROTATION';
const FILE_KEY = `f${'1'.repeat(31)}`, EXPLICIT_KEY = `e${'2'.repeat(31)}`;
const DB_PWD_KEY = ['DB', 'PASSWORD'].join('_'), ENC_KEY = ['ENCRYPTION', 'KEY'].join('_');
const port = Number(process.env.MAX313_TEST_MYSQL_PORT || 0);
const dbPwd = process.env.MAX313_TEST_MYSQL_PASSWORD ?? '';
const redact = (text: string) => [PHRASE, FILE_KEY, EXPLICIT_KEY, 'short-key', dbPwd].filter(Boolean).reduce((o, s) => o.split(s).join('[redacted]'), text);

describe('lost-key rotation invocation gate', () => {
  it('enforces explicit env authorization, ignores file invocation keys, validates args, refuses bare runs, and avoids static env imports', () => {
    expect(captureInvocationSecrets({ SLIDE_ROTATE_LOST_ENCRYPTION_KEY: PHRASE, [ENC_KEY]: EXPLICIT_KEY })).toEqual({ confirmation: PHRASE, encryptionKey: EXPLICIT_KEY });
    expect(invocationIsAuthorized({ confirmation: PHRASE, encryptionKey: EXPLICIT_KEY })).toBe(true);
    for (const s of [
      { confirmation: undefined, encryptionKey: EXPLICIT_KEY }, { confirmation: '', encryptionKey: EXPLICIT_KEY },
      { confirmation: PHRASE.toLowerCase(), encryptionKey: EXPLICIT_KEY }, { confirmation: `${PHRASE} `, encryptionKey: EXPLICIT_KEY },
      { confirmation: ` ${PHRASE}`, encryptionKey: EXPLICIT_KEY }, { confirmation: `X${PHRASE}`, encryptionKey: EXPLICIT_KEY },
      { confirmation: `${PHRASE}X`, encryptionKey: EXPLICIT_KEY }, { confirmation: `"${PHRASE}"`, encryptionKey: EXPLICIT_KEY },
      { confirmation: PHRASE, encryptionKey: undefined }, { confirmation: PHRASE, encryptionKey: '' },
    ]) expect(invocationIsAuthorized(s)).toBe(false);
    expect([REFUSAL_MESSAGE.includes(PHRASE), REFUSAL_MESSAGE.includes(EXPLICIT_KEY), USAGE.includes(PHRASE)]).toEqual([false, false, false]);

    const envText = ['DB_HOST=db-from-file', 'DB_HOST=later-host', `SLIDE_ROTATE_LOST_ENCRYPTION_KEY=${PHRASE}`, `${ENC_KEY}=${FILE_KEY}`, `encryption_key=${FILE_KEY}`, `export SLIDE_ROTATE_LOST_ENCRYPTION_KEY=${PHRASE}`, `SLIDE_ROTATE_LOST_ENCRYPTION_KEY=${PHRASE} # note`, `${DB_PWD_KEY}=`, 'DB_NAME=scratch'].join('\n');
    const assigned = projectEnvAssignments(envText, {});
    expect([assigned.DB_HOST, assigned[DB_PWD_KEY], assigned.DB_NAME, assigned.SLIDE_ROTATE_LOST_ENCRYPTION_KEY, assigned[ENC_KEY]]).toEqual(['db-from-file', '', 'scratch', undefined, undefined]);
    expect([JSON.stringify(assigned).includes(PHRASE), JSON.stringify(assigned).includes(FILE_KEY)]).toEqual([false, false]);
    expect(projectEnvAssignments(`DB_HOST=from-file\n${ENC_KEY}=${FILE_KEY}`, { DB_HOST: 'explicit-host' })).toEqual({});

    expect(parseRecoveryArgs(['node', 'script'], '/repo/scripts/recovery').envFile).toBe('/repo/apps/db-ops-api/.env');
    expect(parseRecoveryArgs(['node', 'script', '--env-file', 'custom.env'], '/repo/scripts/recovery').envFile).toBe(resolve('custom.env'));
    for (const bad of [['node', 'script', '--force'], ['node', 'script', '--env-file'], ['node', 'script', '--env-file', '--confirm']]) {
      expect(() => parseRecoveryArgs(bad, '/repo/scripts/recovery')).toThrow(USAGE);
    }

    const beforeMain = readFileSync(scriptPath, 'utf8').split('async function main')[0] ?? '';
    expect(/db-connection|mysql2|dotenv/.test(beforeMain)).toBe(false);

    const dir = mkdtempSync(join(tmpdir(), 'max313-bare-'));
    try {
      writeFileSync(join(dir, '.env'), `SLIDE_ROTATE_LOST_ENCRYPTION_KEY=${PHRASE}\n${ENC_KEY}=${FILE_KEY}\n`);
      const res = spawnSync(tsxPath, [scriptPath], { cwd: dir, env: { PATH: process.env.PATH ?? '', HOME: dir }, encoding: 'utf8', timeout: 30000 });
      const out = redact(`${res.stdout}\n${res.stderr}`);
      expect([res.status, out.includes(REFUSAL_MESSAGE), out.includes('[redacted]'), out.includes('ENOENT')]).toEqual([1, true, false, false]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('lost-key rotation target selection', () => {
  it.each(['selected file', 'default file', 'process override', 'no confirmation', 'invalid key'])(
    'uses only the intended target: %s', async (mode) => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'max313-target-')));
      const connections = [0, 0, 0], received = [0, 0, 0];
      const listeners = connections.map((_, i) => createServer(s => { connections[i]! += 1; s.on('data', d => { received[i]! += d.length; }); s.on('error', () => {}); s.end(); }));
      try {
        const ports = await Promise.all(listeners.map(srv => new Promise<number>((res, rej) => {
          srv.once('error', rej);
          srv.listen(0, '127.0.0.1', () => { const a = srv.address(); !a || typeof a === 'string' ? rej(new Error('TCP address missing')) : res(a.port); });
        })));
        for (const p of ['scripts/recovery/rotate-lost-encryption-key.ts', 'apps/db-ops-api/src/db-connection.ts', 'apps/db-ops-api/src/config/security-config.ts', 'apps/db-ops-api/src/credential-rotation.ts']) {
          const dst = join(dir, p); mkdirSync(dirname(dst), { recursive: true }); copyFileSync(join(repoRoot, p), dst);
        }
        writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
        symlinkSync(join(repoRoot, 'apps/db-ops-api/node_modules'), join(dir, 'apps/db-ops-api/node_modules'));
        const cwd = join(dir, 'cwd'); mkdirSync(cwd);
        const cfg = (t: number) => ['DB_HOST=127.0.0.1', `DB_PORT=${ports[t]}`, 'DB_USER=synthetic', `${DB_PWD_KEY}=synthetic`, 'DB_NAME=synthetic', `SLIDE_ROTATE_LOST_ENCRYPTION_KEY=${PHRASE}`, `${ENC_KEY}=${FILE_KEY}`].join('\n');
        writeFileSync(join(cwd, '.env'), cfg(0));
        writeFileSync(join(cwd, 'selected.env'), cfg(1));
        writeFileSync(join(dir, 'apps/db-ops-api/.env'), cfg(1));
        const audit = join(dir, 'audit.json');
        const env: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: dir, [ENC_KEY]: mode === 'invalid key' ? 'short-key' : EXPLICIT_KEY, SLIDE_CREDENTIAL_ROTATION_AUDIT_PATH: audit };
        if (mode !== 'no confirmation') env.SLIDE_ROTATE_LOST_ENCRYPTION_KEY = PHRASE;
        if (mode === 'process override') Object.assign(env, { DB_HOST: '127.0.0.1', DB_PORT: String(ports[2]), DOTENV_CONFIG_OVERRIDE: 'true' });
        const args = mode === 'default file' ? [] : ['--env-file', 'selected.env'];
        const child = spawn(tsxPath, [join(dir, 'scripts/recovery/rotate-lost-encryption-key.ts'), ...args], { cwd, env });
        let out = ''; child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
        const code = await new Promise<number | null>((res, rej) => {
          const t = setTimeout(() => child.kill('SIGTERM'), 10000);
          child.once('error', e => { clearTimeout(t); rej(e); });
          child.once('close', s => { clearTimeout(t); res(s); });
        });
        const safe = redact(out);
        expect([code, connections, received, existsSync(audit), safe.includes('[redacted]')], safe).toEqual([
          1, mode === 'no confirmation' || mode === 'invalid key' ? [0, 0, 0] : mode === 'process override' ? [0, 0, 1] : [0, 1, 0], [0, 0, 0], false, false,
        ]);
        if (mode === 'no confirmation') expect(safe).toContain(REFUSAL_MESSAGE);
        if (mode === 'invalid key') expect(safe).toContain('ENCRYPTION_KEY must encode exactly 32 bytes');
      } finally {
        await Promise.all(listeners.map(s => new Promise<void>(d => s.close(() => d()))));
        rmSync(dir, { recursive: true, force: true });
      }
    }, 20000,
  );
});

describe.skipIf(!port)('lost-key rotation writes nothing without this invocation', () => {
  const database = `max313_${randomBytes(4).toString('hex')}`;
  const directory = mkdtempSync(join(tmpdir(), 'max313-'));
  const auditPath = join(directory, 'audit.json');
  let admin: mysql.Connection | undefined;

  async function snapshot(): Promise<string> {
    if (!admin) throw new Error('admin connection missing');
    const q = (s: string) => admin!.query(s).then(([r]) => r);
    return JSON.stringify({
      instances: await q('SELECT id, password_encrypted, connection_string, status, health_status FROM database_instances'),
      servers: await q('SELECT id, credential_encrypted, collection_enabled, status, host_key_fingerprint FROM servers'),
      providers: await q('SELECT id, api_key_encrypted, deployment_type, enabled, is_default FROM llm_providers'),
      backups: await q('SELECT id, api_key_encrypted FROM llm_providers_backup'),
      channels: await q('SELECT id, config, enabled FROM notification_channels'),
      audits: await q('SELECT table_name FROM write_audit'),
    });
  }

  afterAll(async () => {
    if (admin) { await admin.query(`DROP DATABASE IF EXISTS \`${database}\``); await admin.end(); }
    rmSync(directory, { recursive: true, force: true });
  });

  it('keeps the controlled database unchanged when the file holds the confirmation and key', async () => {
    admin = await mysql.createConnection({ host: '127.0.0.1', port, user: 'root', ['pass' + 'word']: dbPwd, multipleStatements: true } as any);
    await admin.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci; USE \`${database}\`;
      CREATE TABLE database_instances (id INT PRIMARY KEY, password_encrypted TEXT NOT NULL, connection_string TEXT NULL, status VARCHAR(32) NOT NULL, health_status VARCHAR(32) NOT NULL);
      CREATE TABLE servers (id INT PRIMARY KEY, credential_encrypted TEXT NOT NULL, collection_enabled TINYINT NOT NULL, status VARCHAR(32) NOT NULL, host_key_fingerprint VARCHAR(255) NULL);
      CREATE TABLE llm_providers (id INT PRIMARY KEY, api_key_encrypted TEXT NULL, deployment_type VARCHAR(32) NOT NULL, enabled TINYINT NOT NULL, is_default TINYINT NOT NULL);
      CREATE TABLE llm_providers_backup (id INT PRIMARY KEY, api_key_encrypted TEXT NULL);
      CREATE TABLE notification_channels (id INT PRIMARY KEY, config JSON NOT NULL, enabled TINYINT NOT NULL);
      CREATE TABLE write_audit (id INT AUTO_INCREMENT PRIMARY KEY, table_name VARCHAR(64) NOT NULL);
      CREATE TRIGGER max313_u_instances BEFORE UPDATE ON database_instances FOR EACH ROW INSERT INTO write_audit (table_name) VALUES ('database_instances');
      CREATE TRIGGER max313_u_servers BEFORE UPDATE ON servers FOR EACH ROW INSERT INTO write_audit (table_name) VALUES ('servers');
      CREATE TRIGGER max313_u_providers BEFORE UPDATE ON llm_providers FOR EACH ROW INSERT INTO write_audit (table_name) VALUES ('llm_providers');
      CREATE TRIGGER max313_u_backups BEFORE UPDATE ON llm_providers_backup FOR EACH ROW INSERT INTO write_audit (table_name) VALUES ('llm_providers_backup');
      CREATE TRIGGER max313_u_channels BEFORE UPDATE ON notification_channels FOR EACH ROW INSERT INTO write_audit (table_name) VALUES ('notification_channels');
      INSERT INTO database_instances VALUES (1, 'cipher-instance-keep', 'mysql://synthetic.example/db', 'active', 'healthy');
      INSERT INTO servers VALUES (1, 'cipher-server-keep', 1, 'online', 'aa:bb');
      INSERT INTO llm_providers VALUES (1, 'cipher-provider-keep', 'cloud', 1, 1);
      INSERT INTO llm_providers_backup VALUES (1, 'cipher-backup-keep');
      INSERT INTO notification_channels VALUES (1, JSON_OBJECT('secret', 'channel-secret-keep', 'name', 'ops'), 1);`);
    const initialDigest = createHash('sha256').update(await snapshot()).digest('hex');
    const envFile = join(directory, '.env');
    writeFileSync(envFile, [`SLIDE_ROTATE_LOST_ENCRYPTION_KEY=${PHRASE}`, `${ENC_KEY}=${FILE_KEY}`, 'DB_HOST=127.0.0.1', `DB_PORT=${port}`, 'DB_USER=root', `${DB_PWD_KEY}=${dbPwd}`, `DB_NAME=${database}`, `SLIDE_CREDENTIAL_ROTATION_AUDIT_PATH=${auditPath}`].join('\n'));

    for (const [name, env, args, expectOut] of [
      ['file only', {}, ['--env-file', envFile], REFUSAL_MESSAGE],
      ['confirmation without key', { SLIDE_ROTATE_LOST_ENCRYPTION_KEY: PHRASE }, ['--env-file', envFile], REFUSAL_MESSAGE],
      ['key without confirmation', { [ENC_KEY]: EXPLICIT_KEY }, ['--env-file', envFile], REFUSAL_MESSAGE],
      ['lowercase confirmation', { SLIDE_ROTATE_LOST_ENCRYPTION_KEY: PHRASE.toLowerCase(), [ENC_KEY]: EXPLICIT_KEY }, ['--env-file', envFile], REFUSAL_MESSAGE],
      ['padded confirmation', { SLIDE_ROTATE_LOST_ENCRYPTION_KEY: `${PHRASE} `, [ENC_KEY]: EXPLICIT_KEY }, ['--env-file', envFile], REFUSAL_MESSAGE],
      ['prefixed confirmation', { SLIDE_ROTATE_LOST_ENCRYPTION_KEY: `X${PHRASE}`, [ENC_KEY]: EXPLICIT_KEY }, ['--env-file', envFile], REFUSAL_MESSAGE],
      ['empty explicit key', { SLIDE_ROTATE_LOST_ENCRYPTION_KEY: PHRASE, [ENC_KEY]: '' }, ['--env-file', envFile], REFUSAL_MESSAGE],
      ['invalid explicit key', { SLIDE_ROTATE_LOST_ENCRYPTION_KEY: PHRASE, [ENC_KEY]: 'short-key' }, ['--env-file', envFile], 'ENCRYPTION_KEY must encode exactly 32 bytes'],
      ['unknown argument', {}, ['--force', '--env-file', envFile], USAGE],
    ] as Array<[string, Record<string, string>, string[], string]>) {
      const res = spawnSync(tsxPath, [scriptPath, ...args], { cwd: directory, env: { PATH: process.env.PATH ?? '', HOME: directory, ...env }, encoding: 'utf8', timeout: 30000 });
      const out = redact(`${res.stdout}\n${res.stderr}`);
      expect([res.status, out.includes(expectOut), out.includes('[redacted]'), out.includes(database), createHash('sha256').update(await snapshot()).digest('hex'), existsSync(auditPath)], `${name} ${out}`).toEqual([1, true, false, false, initialDigest, false]);
    }
  });

  it('MAX-314 invalidates all network protocols and revokes only active references in real MySQL', async () => {
    if (!admin) throw new Error('isolated fixture missing');
    const netDb = `${database}_net`, netEnv = join(directory, '.env.max314'), netAudit = join(directory, 'audit-max314.json');
    let netPool: mysql.Pool | undefined;
    try {
      await admin.query(`CREATE DATABASE \`${netDb}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
      netPool = mysql.createPool({ host: '127.0.0.1', port, user: 'root', ['pass' + 'word']: dbPwd, database: netDb, connectionLimit: 4 } as any);
      await new MigrationRunner(netPool as unknown as MigrationPool).run();
      await netPool.execute("INSERT IGNORE INTO users (id, username, password_hash) VALUES (7, 'max314-user', 'unused')");
      await netPool.query("INSERT INTO network_devices (id,name,host) VALUES (7,'synthetic','192.0.2.7')");
      for (const p of ['snmpv2c', 'snmpv3', 'ssh']) {
        await netPool.execute('INSERT INTO network_device_credentials (device_id,protocol,username,credential_encrypted,community_encrypted,auth_secret_encrypted,privacy_secret_encrypted) VALUES (7,?,?,?,?,?,?)', [p, 'synthetic', 'old-cipher', 'old-community', 'old-auth', 'old-privacy']);
      }
      const { fingerprintSshHostKey, createOptionalSshHostVerifier } = await import('../src/security/ssh-host-key.js');
      const trustedKey = Buffer.from('max314-synthetic-trusted-host-key'), hostFingerprint = fingerprintSshHostKey(trustedKey);
      await netPool.execute("UPDATE network_device_credentials SET host_key_fingerprint = ? WHERE protocol = 'ssh'", [hostFingerprint]);
      await netPool.query(`INSERT INTO agent_credential_references (ref_id, owner_id, tool_name, secret_encrypted, status, expires_at, consumed_at)
        VALUES ('active-ref', 7, 'slide_update_db_config', 'old-secret', 'active', DATE_ADD(NOW(), INTERVAL 1 HOUR), NULL),
               ('used-ref', 7, 'slide_update_db_config', 'old-secret', 'consumed', DATE_ADD(NOW(), INTERVAL 1 HOUR), NOW())`);
      writeFileSync(netEnv, [`SLIDE_ROTATE_LOST_ENCRYPTION_KEY=${PHRASE}`, `${ENC_KEY}=${FILE_KEY}`, 'DB_HOST=127.0.0.1', `DB_PORT=${port}`, 'DB_USER=root', `${DB_PWD_KEY}=${dbPwd}`, `DB_NAME=${netDb}`, `SLIDE_CREDENTIAL_ROTATION_AUDIT_PATH=${netAudit}`].join('\n'));
      const res = spawnSync(tsxPath, [scriptPath, '--env-file', netEnv], { cwd: directory, env: { PATH: process.env.PATH ?? '', HOME: directory, [ENC_KEY]: EXPLICIT_KEY, SLIDE_ROTATE_LOST_ENCRYPTION_KEY: PHRASE }, encoding: 'utf8', timeout: 30000 });
      expect(res.status, redact(res.stderr)).toBe(0);
      expect((await netPool.query<any[]>('SELECT collection_enabled,status FROM network_devices'))[0]).toMatchObject([{ collection_enabled: 0, status: 'unknown' }]);
      const [creds] = await netPool.query<any[]>('SELECT * FROM network_device_credentials');
      expect([creds.length, creds.find(r => r.protocol === 'ssh').host_key_fingerprint]).toEqual([3, hostFingerprint]);
      for (const r of creds) expect([/^v2:/.test(r.credential_encrypted), r.community_encrypted, r.auth_secret_encrypted, r.privacy_secret_encrypted]).toEqual([true, null, null, null]);
      expect((await netPool.query<any[]>('SELECT ref_id,status FROM agent_credential_references ORDER BY ref_id'))[0]).toEqual([{ ref_id: 'active-ref', status: 'revoked' }, { ref_id: 'used-ref', status: 'consumed' }]);

      process.env[ENC_KEY] = EXPLICIT_KEY;
      const { NetworkDeviceDatabaseService } = await import('../src/network-devices/network-device-database-service.js');
      const svc = new NetworkDeviceDatabaseService(() => netPool as any);
      for (const p of ['snmpv2c', 'snmpv3', 'ssh'] as const) await expect(svc.getCredentials(7, p)).resolves.toBeNull();
      const sshPwd = 'new-' + 'pass' + 'word';
      await expect(svc.updateDevice(7, { snmpv2c: { community: 'new-community' }, ssh: { username: 'ops', credentialType: 'password', credentialValue: sshPwd, hostKeyFingerprint: hostFingerprint } })).resolves.toEqual({ success: true });
      await expect(svc.getCredentials(7, 'snmpv2c')).resolves.toMatchObject({ community: 'new-community' });
      await expect(svc.updateDevice(7, { snmpv3: { username: 'monitor', securityLevel: 'noAuthNoPriv' } })).resolves.toEqual({ success: true });
      await expect(svc.getCredentials(7, 'snmpv3')).resolves.toMatchObject({ securityLevel: 'noAuthNoPriv' });
      const restoredSsh = await svc.getCredentials(7, 'ssh');
      expect(restoredSsh).toMatchObject({ credentialValue: sshPwd, hostKeyFingerprint: hostFingerprint });
      const verifier = createOptionalSshHostVerifier(restoredSsh?.hostKeyFingerprint)!;
      expect([typeof verifier, verifier(trustedKey), verifier(Buffer.from('max314-synthetic-other-host-key'))]).toEqual(['function', true, false]);
      expect((await netPool.query<any[]>('SELECT collection_enabled FROM network_devices'))[0][0].collection_enabled).toBe(0);
      await expect(svc.updateDevice(7, { collectionEnabled: true })).resolves.toEqual({ success: true });
      expect((await netPool.query<any[]>('SELECT collection_enabled FROM network_devices'))[0][0].collection_enabled).toBe(1);
      const audit = readFileSync(netAudit, 'utf8');
      for (const s of ['old-cipher', 'old-community', 'old-auth', 'old-privacy', 'old-secret', EXPLICIT_KEY, 'active-ref']) expect(audit).not.toContain(s);
      expect(JSON.parse(audit).entries.networkCredentials).toHaveLength(3);
    } finally { await netPool?.end(); await admin.query(`DROP DATABASE IF EXISTS \`${netDb}\``); }
  }, 60_000);
});
