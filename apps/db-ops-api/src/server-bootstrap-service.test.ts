import { describe, expect, it, vi } from 'vitest';
import {
  bootstrapServerReadonlyUser,
  detectSupportedOsFromOsRelease,
  generateStrongReadonlyPassword,
  validateReadonlyUsername,
} from './server-bootstrap-service.js';

describe('server-bootstrap-service (Phase 3)', () => {
  it('validates readonly usernames strictly and rejects privileged/shell-unsafe names', () => {
    expect(validateReadonlyUsername('slide_ro')).toBe(true);
    expect(validateReadonlyUsername('ops-monitor_1')).toBe(true);
    for (const bad of ['root', 'sudo', 'wheel', 'admin', 'sshd', 'mysql', 'kylin', 'centos', 'ubuntu', 'debian', 'rocky', 'almalinux', 'openeuler', 'anolis', 'adm', 'chrony', 'nginx', 'SlideRo', 'a', 'ro;id', 'ro$(id)', 'ro user']) {
      expect(validateReadonlyUsername(bad), `should reject ${bad}`).toBe(false);
    }
  });

  it('generates strong random passwords compatible with chpasswd stdin and HertzBeat length limits', () => {
    const pwd = generateStrongReadonlyPassword();
    expect(pwd.length).toBe(24);
    expect(Buffer.byteLength(pwd, 'utf8')).toBeLessThanOrEqual(90);
    expect(pwd).toMatch(/[A-Z]/);
    expect(pwd).toMatch(/[a-z]/);
    expect(pwd).toMatch(/[0-9]/);
    expect(pwd).not.toMatch(/[:\s'"]/);
  });

  it('detects supported Linux distros from /etc/os-release and rejects unsupported ones', () => {
    expect(detectSupportedOsFromOsRelease('ID="kylin"\nNAME="Kylin Linux Advanced Server"\n')).toBe('kylin');
    expect(detectSupportedOsFromOsRelease('ID="rhel"\nVERSION_ID="8.9"\n')).toBe('rhel');
    expect(detectSupportedOsFromOsRelease('ID="centos"\nNAME="CentOS Linux"\n')).toBe('centos');
    expect(detectSupportedOsFromOsRelease('ID=alpine\nNAME="Alpine Linux"\n')).toBeNull();
  });

  it('checks target policy and existing server BEFORE consuming credential_ref', async () => {
    const consumeCredential = vi.fn();
    const denied = await bootstrapServerReadonlyUser(
      {
        host: '169.254.169.254',
        port: 22,
        bootstrapUsername: 'root',
        bootstrapAuthType: 'password',
        credentialRef: 'ref-root-1',
        readonlyUsername: 'slide_ro',
        actorUserId: 7,
        toolName: 'slide_bootstrap_server_readonly_user',
      },
      {
        authorizeTarget: vi.fn().mockRejectedValue(new Error('SERVER_TARGET_DENIED')),
        consumeCredential,
      },
    );
    expect(denied).toMatchObject({ success: false, errorCode: 'SERVER_TARGET_DENIED', credentialConsumed: false });
    expect(consumeCredential).not.toHaveBeenCalled();

    const exists = await bootstrapServerReadonlyUser(
      {
        host: '10.17.104.64',
        port: 22,
        bootstrapUsername: 'root',
        bootstrapAuthType: 'password',
        credentialRef: 'ref-root-1',
        readonlyUsername: 'slide_ro',
        actorUserId: 7,
        toolName: 'slide_bootstrap_server_readonly_user',
      },
      {
        authorizeTarget: vi.fn().mockResolvedValue({ host: '10.17.104.64', address: '10.17.104.64', port: 22 } as any),
        findExistingServer: vi.fn().mockResolvedValue({ id: 42 }),
        consumeCredential,
      },
    );
    expect(exists).toMatchObject({ success: false, errorCode: 'SERVER_EXISTS', existingServerId: 42, credentialConsumed: false });
    expect(consumeCredential).not.toHaveBeenCalled();
  });

  it('creates readonly user via stdin chpasswd, verifies SSH login, registers server, closes root session, and never leaks secrets', async () => {
    const rootSecret = 'Root-Bootstrap-Secret-99!';
    const generatedSecret = 'Gen-ReadOnly-Pass-2026!#';
    const rootClient = { id: 'root-client' } as any;
    const roClient = { id: 'ro-client' } as any;
    const getConnection = vi.fn()
      .mockResolvedValueOnce(rootClient)
      .mockResolvedValueOnce(roClient);
    const closeConnection = vi.fn();
    const execCommands = vi.fn(async (client: any, commands: string[], options?: any) => {
      if (client === rootClient) {
        if (commands[0].includes('/etc/os-release')) {
          return [{ stdout: 'ID="kylin"\nNAME="Kylin Linux Advanced Server V10"\n', stderr: '', exitCode: 0, signal: null, truncated: false }];
        }
        if (commands[0].includes('id -u')) {
          return [{ stdout: '', stderr: '', exitCode: 0, signal: null, truncated: false }];
        }
        if (commands[0].includes('useradd')) {
          return [{ stdout: '', stderr: '', exitCode: 0, signal: null, truncated: false }];
        }
        if (commands[0].includes('systemd-journal')) {
          return [{ stdout: '', stderr: '', exitCode: 0, signal: null, truncated: false }];
        }
        if (commands[0].includes('chpasswd')) {
          expect(commands[0]).not.toContain(generatedSecret);
          expect(options?.stdin).toBe(`slide_ro:${generatedSecret}\n`);
          return [{ stdout: '', stderr: '', exitCode: 0, signal: null, truncated: false }];
        }
      }
      if (client === roClient) {
        return [{ stdout: '1005\nLinux\n', stderr: '', exitCode: 0, signal: null, truncated: false }];
      }
      throw new Error(`unexpected command: ${commands.join(',')}`);
    });
    const createServer = vi.fn().mockResolvedValue({
      success: true,
      serverId: 88,
      hertzbeat: { synced: true, syncStatus: 'synced', monitorId: 501 },
    });

    const result = await bootstrapServerReadonlyUser(
      {
        host: '10.17.104.64',
        port: 22,
        bootstrapUsername: 'root',
        bootstrapAuthType: 'password',
        credentialRef: 'ref-root-ok',
        readonlyUsername: 'slide_ro',
        environment: 'testing',
        actorUserId: 7,
        toolName: 'slide_bootstrap_server_readonly_user',
      },
      {
        authorizeTarget: vi.fn().mockResolvedValue({ host: '10.17.104.64', address: '10.17.104.64', port: 22 } as any),
        findExistingServer: vi.fn().mockResolvedValue(null),
        consumeCredential: vi.fn().mockResolvedValue(rootSecret),
        sshPool: { getConnection, execCommands, closeConnection },
        createServer,
        generatePassword: () => generatedSecret,
      },
    );

    expect(result).toMatchObject({
      success: true,
      serverId: 88,
      host: '10.17.104.64',
      port: 22,
      osType: 'kylin',
      readonlyUsername: 'slide_ro',
      userCreated: true,
      sshVerified: true,
      hertzbeat: { synced: true, syncStatus: 'synced', monitorId: 501 },
    });
    expect(closeConnection).toHaveBeenCalledWith(rootClient);
    expect(closeConnection).toHaveBeenCalledWith(roClient);
    expect(createServer).toHaveBeenCalledWith(expect.objectContaining({
      body: expect.objectContaining({
        host: '10.17.104.64',
        os_type: 'kylin',
        credential_username: 'slide_ro',
        credential_value: generatedSecret,
      }),
    }));
    expect(JSON.stringify(result)).not.toContain(rootSecret);
    expect(JSON.stringify(result)).not.toContain(generatedSecret);
  });

  it('refuses when target readonly account already has UID 0', async () => {
    const rootClient = { id: 'root-client' } as any;
    const closeConnection = vi.fn();
    const res = await bootstrapServerReadonlyUser(
      {
        host: '10.17.104.64',
        port: 22,
        bootstrapUsername: 'root',
        bootstrapAuthType: 'password',
        credentialRef: 'ref-root-uid0',
        readonlyUsername: 'slide_ro',
        actorUserId: 7,
        toolName: 'slide_bootstrap_server_readonly_user',
      },
      {
        authorizeTarget: vi.fn().mockResolvedValue({ host: '10.17.104.64', address: '10.17.104.64', port: 22 } as any),
        findExistingServer: vi.fn().mockResolvedValue(null),
        consumeCredential: vi.fn().mockResolvedValue('root-secret'),
        sshPool: {
          getConnection: vi.fn().mockResolvedValue(rootClient),
          execCommands: vi.fn()
            .mockResolvedValueOnce([{ stdout: 'ID="centos"\n', stderr: '', exitCode: 0, signal: null, truncated: false }])
            .mockResolvedValueOnce([{ stdout: '0\n', stderr: '', exitCode: 0, signal: null, truncated: false }]),
          closeConnection,
        },
      },
    );
    expect(res).toMatchObject({ success: false, errorCode: 'READONLY_USER_PRIVILEGED' });
    expect(closeConnection).toHaveBeenCalledWith(rootClient);
  });

  it('refuses pre-existing non-Slide accounts, privileged groups, and ssh_trust_mode=pinned without fingerprint before consuming credential_ref', async () => {
    const consumeCredential = vi.fn();
    const pinnedMissingFp = await bootstrapServerReadonlyUser(
      {
        host: '10.17.104.64', port: 22, bootstrapUsername: 'root', bootstrapAuthType: 'password',
        credentialRef: 'ref-root-pinned', readonlyUsername: 'slide_ro', sshTrustMode: 'pinned',
        actorUserId: 7, toolName: 'slide_bootstrap_server_readonly_user',
      },
      { consumeCredential },
    );
    expect(pinnedMissingFp).toMatchObject({ success: false, errorCode: 'SSH_HOST_KEY_FINGERPRINT_REQUIRED', credentialConsumed: false });

    const pendingMode = await bootstrapServerReadonlyUser(
      {
        host: '10.17.104.64', port: 22, bootstrapUsername: 'root', bootstrapAuthType: 'password',
        credentialRef: 'ref-root-pending', readonlyUsername: 'slide_ro', sshTrustMode: 'pending',
        actorUserId: 7, toolName: 'slide_bootstrap_server_readonly_user',
      },
      { consumeCredential },
    );
    expect(pendingMode).toMatchObject({ success: false, errorCode: 'SSH_TRUST_CONFIRMATION_REQUIRED', credentialConsumed: false });
    expect(consumeCredential).not.toHaveBeenCalled();

    // Pre-existing non-Slide operator account (UID >= 1000, non-Slide GECOS) must NOT have its password overwritten.
    const rootClient = { id: 'root-client' } as any;
    const closeConnection = vi.fn();
    const execCommands = vi.fn()
      .mockResolvedValueOnce([{ stdout: 'ID="kylin"\n', stderr: '', exitCode: 0, signal: null, truncated: false }])
      .mockResolvedValueOnce([{ stdout: '1001\n', stderr: '', exitCode: 0, signal: null, truncated: false }])
      .mockResolvedValueOnce([
        { stdout: 'ops_user:x:1001:1001:Human Operator:/var/empty:/bin/bash\n', stderr: '', exitCode: 0, signal: null, truncated: false },
        { stdout: 'ops_user wheel\n', stderr: '', exitCode: 0, signal: null, truncated: false },
      ]);
    const takeoverRes = await bootstrapServerReadonlyUser(
      {
        host: '10.17.104.64', port: 22, bootstrapUsername: 'root', bootstrapAuthType: 'password',
        credentialRef: 'ref-root-takeover', readonlyUsername: 'ops_user',
        actorUserId: 7, toolName: 'slide_bootstrap_server_readonly_user',
      },
      {
        authorizeTarget: vi.fn().mockResolvedValue({ host: '10.17.104.64', address: '10.17.104.64', port: 22 } as any),
        findExistingServer: vi.fn().mockResolvedValue(null),
        consumeCredential: vi.fn().mockResolvedValue('root-secret'),
        sshPool: { getConnection: vi.fn().mockResolvedValue(rootClient), execCommands, closeConnection },
      },
    );
    expect(takeoverRes).toMatchObject({ success: false, errorCode: 'READONLY_USER_ALREADY_EXISTS' });
    expect(execCommands).toHaveBeenCalledTimes(3); // never reached chpasswd
    expect(closeConnection).toHaveBeenCalledWith(rootClient);

    // Pre-existing Slide-tagged user added to wheel must still be rejected.
    const execPriv = vi.fn()
      .mockResolvedValueOnce([{ stdout: 'ID="kylin"\n', stderr: '', exitCode: 0, signal: null, truncated: false }])
      .mockResolvedValueOnce([{ stdout: '1002\n', stderr: '', exitCode: 0, signal: null, truncated: false }])
      .mockResolvedValueOnce([
        { stdout: 'slide_ro:x:1002:1002:slide-readonly-managed:/var/empty:/bin/bash\n', stderr: '', exitCode: 0, signal: null, truncated: false },
        { stdout: 'slide_ro wheel\n', stderr: '', exitCode: 0, signal: null, truncated: false },
      ]);
    const privGroupRes = await bootstrapServerReadonlyUser(
      {
        host: '10.17.104.64', port: 22, bootstrapUsername: 'root', bootstrapAuthType: 'password',
        credentialRef: 'ref-root-privgrp', readonlyUsername: 'slide_ro',
        actorUserId: 7, toolName: 'slide_bootstrap_server_readonly_user',
      },
      {
        authorizeTarget: vi.fn().mockResolvedValue({ host: '10.17.104.64', address: '10.17.104.64', port: 22 } as any),
        findExistingServer: vi.fn().mockResolvedValue(null),
        consumeCredential: vi.fn().mockResolvedValue('root-secret'),
        sshPool: { getConnection: vi.fn().mockResolvedValue(rootClient), execCommands: execPriv, closeConnection },
      },
    );
    expect(privGroupRes).toMatchObject({ success: false, errorCode: 'READONLY_USER_PRIVILEGED' });
  });

  it('audits key+insecure bootstrap fail-closed and reports credentialConsumed=false on direct bootstrapSecret failures', async () => {
    const consumeCredential = vi.fn();
    const recordSshTrust = vi.fn().mockRejectedValueOnce(new Error('SSH_TRUST_AUDIT_UNAVAILABLE'));
    const auditDenied = await bootstrapServerReadonlyUser(
      {
        host: '10.17.104.64', port: 22, bootstrapUsername: 'root', bootstrapAuthType: 'key',
        credentialRef: 'ref-key-insecure', readonlyUsername: 'slide_ro', sshTrustMode: 'insecure',
        actorUserId: 7, toolName: 'slide_bootstrap_server_readonly_user',
      },
      {
        authorizeTarget: vi.fn().mockResolvedValue({ host: '10.17.104.64', address: '10.17.104.64', port: 22 } as any),
        findExistingServer: vi.fn().mockResolvedValue(null),
        consumeCredential,
        recordSshTrust,
      },
    );
    expect(auditDenied).toMatchObject({ success: false, errorCode: 'SSH_TRUST_AUDIT_UNAVAILABLE', credentialConsumed: false });
    expect(recordSshTrust).toHaveBeenCalledWith(7, 'server_bootstrap', '10.17.104.64', 'insecure');
    expect(consumeCredential).not.toHaveBeenCalled();

    const directFail = await bootstrapServerReadonlyUser(
      {
        host: '10.17.104.64', port: 22, bootstrapUsername: 'root', bootstrapAuthType: 'password',
        bootstrapSecret: 'direct-root-secret', readonlyUsername: 'slide_ro',
        actorUserId: 7, toolName: 'slide_bootstrap_server_readonly_user',
      },
      {
        authorizeTarget: vi.fn().mockResolvedValue({ host: '10.17.104.64', address: '10.17.104.64', port: 22 } as any),
        findExistingServer: vi.fn().mockResolvedValue(null),
        sshPool: {
          getConnection: vi.fn().mockRejectedValue(new Error('SSH_CONNECT_FAILED')),
          execCommands: vi.fn(),
          closeConnection: vi.fn(),
        },
      },
    );
    expect(directFail).toMatchObject({ success: false, errorCode: 'SSH_CONNECT_FAILED', credentialConsumed: false });
  });
});
