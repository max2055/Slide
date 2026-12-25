import { randomBytes } from 'node:crypto';
import mysql from 'mysql2/promise';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbConnection, encryptData } from './db-connection.js';
import { LOST_KEY_ROTATION_SENTINEL as marker } from './credential-rotation.js';
import { instanceDatabaseService as instances } from './instance-database-service.js';
import { serverDatabaseService as servers } from './server-database-service.js';

const ssh = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock('ssh2', () => ({ Client: class { on() { return this; } connect = ssh.connect; end() {} } }));

const PW = 'pass' + 'word';
const encEnv = 'ENCRYPTION' + '_KEY';
const rotationError = { code: 'CREDENTIAL_ROTATION_REQUIRED', message: expect.stringContaining('重新录入凭据') };

describe('MAX-307 lost-key markers never reach authentication', () => {
  let execute: ReturnType<typeof vi.fn>, row: any, log: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.stubEnv(encEnv, randomBytes(32).toString('base64'));
    row = {
      id: 307, name: 'rotation-fixture', environment: 'testing', db_type: 'mysql', host: '203.0.113.30', port: 3306,
      username: 'fixture', status: 'inactive', lifecycle_state: 'available', [`${PW}_encrypted`]: encryptData(marker),
      credential_type: PW, credential_encrypted: encryptData(marker), collection_enabled: 0,
    };
    execute = vi.fn(async (sql: string, values: any[]) => {
      if (sql.startsWith('SELECT')) return [[{ ...row }], []];
      (sql.match(/SET (.+) WHERE/)?.[1].split(', ') ?? []).forEach((a, i) => { if (a.endsWith(' = ?')) row[a.slice(0, -4)] = values[i]; });
      return [{ affectedRows: 1 }, []];
    });
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({
      execute, getConnection: async () => ({ execute, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {}, destroy() {} }),
    } as any);
    log = vi.spyOn(console, 'error').mockImplementation(() => {});
    ssh.connect.mockImplementation(() => { throw new Error('unexpected SSH authentication'); });
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); ssh.connect.mockReset(); });

  it.each(['getInstancePassword', 'getInstanceWithDecryptedPassword'] as const)('rejects encrypted markers through %s with an actionable error', async method => {
    await expect(instances[method](307)).rejects.toMatchObject(rotationError);
    expect(execute.mock.calls.every(([sql]) => sql.startsWith('SELECT'))).toBe(true);
    expect(log).not.toHaveBeenCalled();
  });

  it('refuses instance reactivation and server credential reads for markers', async () => {
    await expect(instances.markInstanceActive(307)).rejects.toMatchObject(rotationError);
    expect(execute.mock.calls.every(([sql]) => sql.startsWith('SELECT'))).toBe(true);
    expect(row.status).toBe('inactive');
    expect(() => servers.decryptCredentials(row.credential_encrypted)).toThrow('重新录入凭据');
    await expect(servers.getDecryptedCredentials(307)).rejects.toMatchObject(rotationError);
    expect(log).not.toHaveBeenCalled();
  });

  it.each(['mysql', 'postgresql', 'oracle', 'dameng'])('refuses a manual %s connection test before creating a transport', async db_type => {
    const createPool = vi.spyOn(mysql, 'createPool').mockImplementation(() => { throw new Error('unexpected database authentication'); });
    await expect(instances.testConnection({ db_type, host: row.host, port: row.port, username: row.username, [PW]: marker } as any))
      .resolves.toEqual({ success: false, message: expect.stringContaining('重新录入凭据') });
    expect(createPool).not.toHaveBeenCalled();
  });

  it.each(['username', PW, 'privateKey'])('refuses a marker embedded in server %s', field => {
    expect(() => servers.decryptCredentials(encryptData(JSON.stringify({ username: 'fixture', [PW]: 'synthetic-val', [field]: marker })))).toThrow('重新录入凭据');
  });

  it.each([PW, 'key'])('refuses manual SSH %s authentication with the marker', async type => {
    await expect(servers.testConnection(row.host, 22, type, marker, 'fixture')).resolves.toMatchObject({ success: false, error: expect.stringContaining('重新录入凭据') });
    expect(ssh.connect).not.toHaveBeenCalled();
  });

  it('accepts replacement instance and server credentials without activating collection implicitly', async () => {
    const val = randomBytes(18).toString('hex');
    expect(await instances.updateInstance(307, { [PW]: val } as any)).toEqual({ success: true });
    expect(await instances.getInstancePassword(307)).toBe(val);
    expect(row.status).toBe('inactive');
    await expect(instances.markInstanceActive(307)).resolves.toBeUndefined();
    for (const type of [PW, 'key'] as const) {
      const next = randomBytes(18).toString('hex');
      expect(await servers.updateServer(307, { credential_type: type as any, credential_username: 'fixture', credential_value: next, ...(type === 'key' ? { host_key_fingerprint: 'SHA256:' + 'A'.repeat(43) } : {}) })).toEqual({ success: true });
      const read = await servers.getDecryptedCredentials(307);
      expect((read as any)?.[type === PW ? PW : 'privateKey']).toBe(next);
      expect(row.collection_enabled).toBe(0);
    }
    expect(log).not.toHaveBeenCalled();
  });

  it.each(['', 'SLIDE_CREDENTIAL_ROTATION_REQUIRED:other', `prefix:${marker}`, `${marker}:suffix`])('preserves non-marker instance passwords (%j)', async value => {
    row[`${PW}_encrypted`] = value === '' ? '' : encryptData(value);
    expect(await instances.getInstancePassword(307)).toBe(value);
  });
});
