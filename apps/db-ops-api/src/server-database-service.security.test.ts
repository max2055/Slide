import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fingerprintSshHostKey } from './security/ssh-host-key.js';

const mocks = vi.hoisted(() => ({
  authorizeTarget: vi.fn(),
  connectConfigs: [] as any[],
}));

vi.mock('./db-connection', () => ({
  dbConnection: { getPool: vi.fn(() => null), isConnected: vi.fn(() => false) },
  encryptData: vi.fn((value: string) => value),
  decryptData: vi.fn((value: string) => value),
  needsEncryptionMigration: vi.fn(() => false),
}));

vi.mock('./security/server-target-policy', () => ({
  authorizeServerTarget: mocks.authorizeTarget,
}));

vi.mock('ssh2', () => ({
  Client: class {
    private handlers: Record<string, (...args: any[]) => void> = {};
    on(event: string, handler: (...args: any[]) => void) {
      this.handlers[event] = handler;
      return this;
    }
    connect(config: any) {
      mocks.connectConfigs.push(config);
      queueMicrotask(() => this.handlers.ready?.());
    }
    end() {}
  },
}));

import { dbConnection } from './db-connection.js';
import { serverDatabaseService } from './server-database-service.js';

describe('ServerDatabaseService SSH security', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.connectConfigs.length = 0;
    mocks.authorizeTarget.mockResolvedValue({
      hostname: 'ssh.internal.example',
      address: '10.20.30.40',
      port: 22,
    });
  });

  it('connects only to the policy-pinned address and verifies the expected host key', async () => {
    const hostKey = Buffer.from('known-host-key');
    const result = await serverDatabaseService.testConnection(
      'ssh.internal.example',
      22,
      'password',
      'secret',
      'operator',
      fingerprintSshHostKey(hostKey),
    );

    expect(result.success).toBe(true);
    expect(mocks.authorizeTarget).toHaveBeenCalledWith({ host: 'ssh.internal.example', port: 22 });
    expect(mocks.connectConfigs[0]).toMatchObject({ host: '10.20.30.40', port: 22, username: 'operator' });
    expect(mocks.connectConfigs[0].hostVerifier(hostKey)).toBe(true);
    expect(mocks.connectConfigs[0].hostVerifier(Buffer.from('wrong-key'))).toBe(false);
  });

  it('connects without installing a host verifier when the fingerprint is omitted', async () => {
    const result = await serverDatabaseService.testConnection(
      'ssh.internal.example', 22, 'password', 'secret', 'operator', '',
    );

    expect(result.success).toBe(true);
    expect(mocks.connectConfigs).toHaveLength(1);
    expect(mocks.connectConfigs[0]).not.toHaveProperty('hostVerifier');
  });

  it('stores a server with a null host-key fingerprint during enrollment', async () => {
    const execute = vi.fn()
      .mockResolvedValueOnce([[], []])
      .mockResolvedValueOnce([{ insertId: 9 }, []]);
    vi.mocked(dbConnection.getPool).mockReturnValue({ execute } as any);

    const result = await serverDatabaseService.createServer({
      host: 'ssh.internal.example',
      os_type: 'centos',
      credential_type: 'password',
      credential_username: 'operator',
      credential_value: 'secret',
    });

    expect(result).toEqual({ success: true, serverId: 9 });
    expect(execute.mock.calls[1][1]).toEqual([
      'ssh.internal.example', 22, null, 'centos', 'password', expect.any(String), null, null, null,
    ]);
  });

  it('#1188 revokes pooled SSH sessions on credential rotation via updateServer and rotateKey, but not on label-only edits', async () => {
    const sshMod = await import('./ssh-session-pool.js');
    const revokeSpy = vi.spyOn(sshMod.default, 'revokeSessions').mockReturnValue(1);
    const prevKey = process.env.ENCRYPTION_KEY;
    process.env.ENCRYPTION_KEY = prevKey || '0'.repeat(64);
    try {
      const serverRow = {
        id: 15,
        host: '192.0.2.15',
        port: 2200,
        label: 'srv-15',
        os_type: 'centos',
        credential_type: 'password',
        credential_encrypted: '',
        host_key_fingerprint: null,
        ssh_trust_mode: null,
        status: 'online',
        last_check_at: null,
        collection_enabled: 1,
        created_at: new Date(),
        updated_at: new Date(),
        hertzbeat_sync_status: 'none',
      };
      const conn = {
        beginTransaction: vi.fn(async () => {}),
        execute: vi.fn(async (sql: string) => (sql.startsWith('SELECT') ? [[serverRow], []] : [{ affectedRows: 1 }, []])),
        commit: vi.fn(async () => {}),
        rollback: vi.fn(async () => {}),
        release: vi.fn(),
        destroy: vi.fn(),
      };
      vi.mocked(dbConnection.getPool).mockReturnValue({
        getConnection: vi.fn(async () => conn),
        execute: vi.fn(async (sql: string) => (sql.startsWith('SELECT') ? [[serverRow], []] : [{ affectedRows: 1 }, []])),
      } as any);

      // Label-only update must not disrupt active SSH sessions.
      expect(await serverDatabaseService.updateServer(15, { label: 'srv-15-renamed' })).toEqual({ success: true });
      expect(revokeSpy).not.toHaveBeenCalled();

      // Credential update revokes old SSH sessions without passing undefined hostKeyFingerprint.
      expect(await serverDatabaseService.updateServer(15, {
        credential_username: 'ops',
        credential_value: 'rotated-secret',
      })).toEqual({ success: true });
      expect(revokeSpy).toHaveBeenCalledWith({
        host: '192.0.2.15',
        port: 2200,
        credentialType: 'password',
      });

      revokeSpy.mockClear();
      expect(await serverDatabaseService.rotateKey(15, 'password', 'ops', 'rotated-secret-2')).toMatchObject({ success: true });
      expect(conn.beginTransaction).toHaveBeenCalled();
      expect(conn.execute).toHaveBeenCalledWith(
        expect.stringContaining('FOR UPDATE'),
        [15],
      );
      expect(conn.commit).toHaveBeenCalled();
      expect(revokeSpy).toHaveBeenCalledWith({
        host: '192.0.2.15',
        port: 2200,
        credentialType: 'password',
      });

      // Legacy/malformed stored fingerprint and non-allowlisted credential_type fall back safely without throwing.
      revokeSpy.mockClear();
      const { revokeServerSshSessions } = await import('./server-database-service.js');
      revokeServerSshSessions({ host: '192.0.2.15', port: 2200, credential_type: '  key  ', host_key_fingerprint: 'malformed-fp' });
      expect(revokeSpy).toHaveBeenCalledWith({
        host: '192.0.2.15',
        port: 2200,
        credentialType: 'key',
      });

      revokeSpy.mockClear();
      revokeServerSshSessions({ host: '192.0.2.15', port: 2200, credential_type: 'UNKNOWN' });
      expect(revokeSpy).toHaveBeenCalledWith({
        host: '192.0.2.15',
        port: 2200,
      });

      // Unexpected pool errors never escape best-effort post-commit revocation.
      revokeSpy.mockImplementationOnce(() => { throw new Error('pool-revoke-failure'); });
      expect(revokeServerSshSessions({ host: '192.0.2.15', port: 2200, credential_type: 'key' })).toBe(0);

      // Failed rollback in rotateKey destroys the connection instead of returning a dirty session to the pool.
      const brokenConn = {
        beginTransaction: vi.fn(async () => {}),
        execute: vi.fn(async (sql: string) => {
          if (sql.startsWith('SELECT')) return [[serverRow], []];
          throw new Error('update-failed');
        }),
        commit: vi.fn(async () => {}),
        rollback: vi.fn(async () => { throw new Error('rollback-failed'); }),
        release: vi.fn(),
        destroy: vi.fn(),
      };
      vi.mocked(dbConnection.getPool).mockReturnValueOnce({
        getConnection: vi.fn(async () => brokenConn),
      } as any);
      expect(await serverDatabaseService.rotateKey(15, 'password', 'ops', 'rotated-secret-3')).toMatchObject({ success: false });
      expect(brokenConn.destroy).toHaveBeenCalledTimes(1);
      expect(brokenConn.release).not.toHaveBeenCalled();

      // Pool checkout failure in rotateKey resolves { success: false } rather than throwing unhandled.
      vi.mocked(dbConnection.getPool).mockReturnValueOnce({
        getConnection: vi.fn(async () => { throw new Error('pool-exhausted'); }),
      } as any);
      expect(await serverDatabaseService.rotateKey(15, 'password', 'ops', 'rotated-secret-4')).toEqual({
        success: false,
        message: '密钥轮换失败：pool-exhausted',
      });
    } finally {
      revokeSpy.mockRestore();
      if (prevKey === undefined) delete process.env.ENCRYPTION_KEY;
      else process.env.ENCRYPTION_KEY = prevKey;
    }
  });
});
