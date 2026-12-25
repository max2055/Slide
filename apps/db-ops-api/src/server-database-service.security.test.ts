import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fingerprintSshHostKey } from './security/ssh-host-key.js';

const mocks = vi.hoisted(() => ({ authorizeTarget: vi.fn(), connectConfigs: [] as any[] }));
vi.mock('./db-connection', () => ({ dbConnection: { getPool: vi.fn(() => null), isConnected: vi.fn(() => false) }, encryptData: vi.fn((v: string) => v), decryptData: vi.fn((v: string) => v), needsEncryptionMigration: vi.fn(() => false) }));
vi.mock('./security/server-target-policy', () => ({ authorizeServerTarget: mocks.authorizeTarget }));
vi.mock('ssh2', () => ({
  Client: class {
    private handlers: Record<string, (...a: any[]) => void> = {};
    on(e: string, h: (...a: any[]) => void) { this.handlers[e] = h; return this; }
    connect(c: any) { mocks.connectConfigs.push(c); queueMicrotask(() => this.handlers.ready?.()); }
    end() {}
  },
}));

import { dbConnection } from './db-connection.js';
import { revokeServerSshSessions, serverDatabaseService } from './server-database-service.js';

describe('ServerDatabaseService SSH security', () => {
  beforeEach(() => {
    vi.clearAllMocks(); mocks.connectConfigs.length = 0;
    mocks.authorizeTarget.mockResolvedValue({ hostname: 'ssh.internal.example', address: '10.20.30.40', port: 22 });
  });

  it('pins target address, verifies optional host key, enrolls null fingerprint, and revokes SSH sessions on credential rotation (#1188)', async () => {
    const hostKey = Buffer.from('known-host-key');
    expect((await serverDatabaseService.testConnection('ssh.internal.example', 22, 'password', 'fixture', 'operator', fingerprintSshHostKey(hostKey))).success).toBe(true);
    expect(mocks.authorizeTarget).toHaveBeenCalledWith({ host: 'ssh.internal.example', port: 22 });
    expect([mocks.connectConfigs[0], mocks.connectConfigs[0].hostVerifier(hostKey), mocks.connectConfigs[0].hostVerifier(Buffer.from('wrong-key'))]).toEqual([expect.objectContaining({ host: '10.20.30.40', port: 22, username: 'operator' }), true, false]);

    mocks.connectConfigs.length = 0;
    expect((await serverDatabaseService.testConnection('ssh.internal.example', 22, 'password', 'fixture', 'operator', '')).success).toBe(true);
    expect([mocks.connectConfigs.length, 'hostVerifier' in mocks.connectConfigs[0]]).toEqual([1, false]);

    const execCreate = vi.fn().mockResolvedValueOnce([[], []]).mockResolvedValueOnce([{ insertId: 9 }, []]);
    vi.mocked(dbConnection.getPool).mockReturnValue({ execute: execCreate } as any);
    expect(await serverDatabaseService.createServer({ host: 'ssh.internal.example', os_type: 'centos', credential_type: 'password', credential_username: 'operator', credential_value: 'fixture' })).toEqual({ success: true, serverId: 9 });
    expect(execCreate.mock.calls[1][1]).toEqual(['ssh.internal.example', 22, null, 'centos', 'password', expect.any(String), null, null, null]);

    // #1188 SSH session revocation on updateServer & rotateKey
    const sshMod = await import('./ssh-session-pool.js'), revokeSpy = vi.spyOn(sshMod.default, 'revokeSessions').mockReturnValue(1);
    const prevKey = process.env.ENCRYPTION_KEY; process.env.ENCRYPTION_KEY = prevKey || '0'.repeat(64);
    try {
      const serverRow = { id: 15, host: '192.0.2.15', port: 2200, label: 'srv-15', os_type: 'centos', credential_type: 'password', credential_encrypted: '', host_key_fingerprint: null, ssh_trust_mode: null, status: 'online', last_check_at: null, collection_enabled: 1, created_at: new Date(), updated_at: new Date(), hertzbeat_sync_status: 'none' };
      const conn = { beginTransaction: vi.fn(async () => {}), execute: vi.fn(async (s: string) => s.startsWith('SELECT') ? [[serverRow], []] : [{ affectedRows: 1 }, []]), commit: vi.fn(async () => {}), rollback: vi.fn(async () => {}), release: vi.fn(), destroy: vi.fn() };
      vi.mocked(dbConnection.getPool).mockReturnValue({ getConnection: vi.fn(async () => conn), execute: vi.fn(async (s: string) => s.startsWith('SELECT') ? [[serverRow], []] : [{ affectedRows: 1 }, []]) } as any);

      expect([await serverDatabaseService.updateServer(15, { label: 'srv-15-renamed' }), revokeSpy.mock.calls.length]).toEqual([{ success: true }, 0]);
      expect(await serverDatabaseService.updateServer(15, { credential_username: 'ops', credential_value: 'rotated-1' })).toEqual({ success: true });
      expect(revokeSpy).toHaveBeenCalledWith({ host: '192.0.2.15', port: 2200, credentialType: 'password' });

      revokeSpy.mockClear(); conn.beginTransaction.mockClear(); conn.commit.mockClear();
      expect(await serverDatabaseService.rotateKey(15, 'password', 'ops', 'rotated-2')).toMatchObject({ success: true });
      expect([conn.beginTransaction.mock.calls.length, conn.commit.mock.calls.length]).toEqual([1, 1]);
      expect(conn.execute).toHaveBeenCalledWith(expect.stringContaining('FOR UPDATE'), [15]);
      expect(revokeSpy).toHaveBeenCalledWith({ host: '192.0.2.15', port: 2200, credentialType: 'password' });

      revokeSpy.mockClear(); revokeServerSshSessions({ host: '192.0.2.15', port: 2200, credential_type: '  key  ', host_key_fingerprint: 'malformed-fp' });
      expect(revokeSpy).toHaveBeenCalledWith({ host: '192.0.2.15', port: 2200, credentialType: 'key' });
      revokeSpy.mockClear(); revokeServerSshSessions({ host: '192.0.2.15', port: 2200, credential_type: 'UNKNOWN' });
      expect(revokeSpy).toHaveBeenCalledWith({ host: '192.0.2.15', port: 2200 });
      revokeSpy.mockImplementationOnce(() => { throw new Error('pool-revoke-failure'); });
      expect(revokeServerSshSessions({ host: '192.0.2.15', port: 2200, credential_type: 'key' })).toBe(0);

      const broken = { beginTransaction: vi.fn(async () => {}), execute: vi.fn(async (s: string) => { if (s.startsWith('SELECT')) return [[serverRow], []]; throw new Error('update-failed'); }), commit: vi.fn(), rollback: vi.fn(async () => { throw new Error('rollback-failed'); }), release: vi.fn(), destroy: vi.fn() };
      vi.mocked(dbConnection.getPool).mockReturnValueOnce({ getConnection: vi.fn(async () => broken) } as any);
      expect([(await serverDatabaseService.rotateKey(15, 'password', 'ops', 'rotated-3')).success, broken.destroy.mock.calls.length, broken.release.mock.calls.length]).toEqual([false, 1, 0]);

      vi.mocked(dbConnection.getPool).mockReturnValueOnce({ getConnection: vi.fn(async () => { throw new Error('pool-exhausted'); }) } as any);
      expect(await serverDatabaseService.rotateKey(15, 'password', 'ops', 'rotated-4')).toEqual({ success: false, message: '密钥轮换失败：pool-exhausted' });
    } finally { revokeSpy.mockRestore(); if (prevKey === undefined) delete process.env.ENCRYPTION_KEY; else process.env.ENCRYPTION_KEY = prevKey; }
  });
});
