import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

const cryptoMocks = vi.hoisted(() => ({
  encryptData: vi.fn((value: string) => `cipher:${value}`),
  decryptData: vi.fn((value: string) => value.replace(/^cipher:/, '')),
  dbConnection: { getPool: vi.fn(() => null) },
}));
vi.mock('../db-connection.js', () => cryptoMocks);

import {
  CONFIG_BACKUP_COMMANDS, CONFIG_BACKUP_MAX_BYTES, ConfigBackupError, ConfigBackupService, execOnClient, verifySshHostKey,
  type ConfigBackupConnection, type ConfigBackupServiceOptions, type ConfigBackupStore, type ConfigBackupSshTransport,
} from './config-backup-service.js';
import { auditLogManager } from '../audit/audit-log.js';

const target = { id: 7, host: '192.0.2.10', sshPort: 22 };
const fingerprint = `SHA256:${'A'.repeat(43)}`;
const credentials = { protocol: 'ssh' as const, username: 'readonly', credentialType: 'password' as const, credentialValue: 'ssh-secret', hostKeyFingerprint: fingerprint };
const configuration = [
  'sysname edge-1', 'snmp-agent community read cipher SuperSecret',
  'local-user readonly password irreversible-cipher PasswordSecret', 'interface GigabitEthernet0/0/1', ' description uplink',
].join('\n');
const savedRow = (overrides: Record<string, unknown> = {}) => ({
  id: 9, deviceId: 7, versionNo: 1, contentEncrypted: `cipher:${configuration}`,
  contentSha256: createHash('sha256').update(configuration).digest('hex'), sourceProtocol: 'ssh' as const,
  collectedAt: '2026-01-01T00:00:00.000Z', sizeBytes: Buffer.byteLength(configuration), redactionStatus: 'redacted' as const, ...overrides,
});

function connection(output = configuration): ConfigBackupConnection & { commands: string[] } {
  const commands: string[] = [];
  return { commands, exec: vi.fn(async (cmd: string) => { commands.push(cmd); return { stdout: cmd === CONFIG_BACKUP_COMMANDS[1] ? output : '', exitCode: 0 }; }), end: vi.fn() };
}

function store(overrides: Partial<ConfigBackupStore> = {}): ConfigBackupStore {
  return {
    list: vi.fn(async () => []), find: vi.fn(async () => null),
    insert: vi.fn(async (input) => ({ created: true, summary: { id: 9, deviceId: input.deviceId, versionNo: 1, contentSha256: input.contentSha256, sourceProtocol: 'ssh' as const, collectedAt: input.collectedAt.toISOString(), sizeBytes: input.sizeBytes, redactionStatus: input.redactionStatus } })),
    ...overrides,
  };
}

function options(overrides: Partial<ConfigBackupServiceOptions> = {}, active = connection()): ConfigBackupServiceOptions {
  return {
    deviceService: { getDeviceById: vi.fn(async () => target), getCredentials: vi.fn(async () => credentials) },
    store: store(), transport: { connect: vi.fn(async () => active) },
    authorizeTarget: vi.fn(async ({ host, port }) => ({ hostname: host, address: host, port } as any)),
    clock: () => new Date('2026-01-01T00:00:00.000Z'), ...overrides,
  };
}

afterEach(() => vi.restoreAllMocks());

describe('ConfigBackupService', () => {
  it('propagates creation/dedup decisions (MAX-600) and reports saved backup on audit failure (MAX-606)', async () => {
    const config = options();
    const insert = config.store!.insert as ReturnType<typeof vi.fn>;
    const service = new ConfigBackupService(config);
    expect((await service.collect(7)).deduplicated).toBe(false);
    const saved = await insert.mock.results[0].value;
    insert.mockResolvedValueOnce({ ...saved, created: false });
    expect(await service.capture(7)).toMatchObject({ success: true, duplicate: true, backup: { id: 9 } });
    expect(await service.capture(7)).toMatchObject({ success: true, duplicate: false });

    const audit = vi.fn().mockRejectedValueOnce(new Error('private audit error')).mockResolvedValue(undefined);
    const active = connection();
    const auditCfg = options({ audit }, active);
    const result = await new ConfigBackupService(auditCfg).capture(7);
    expect(result).toMatchObject({ success: false, error: 'CONFIG_BACKUP_SAVED_AUDIT_FAILED', backupSaved: true, retryable: false, backup: { id: 9 }, duplicate: false });
    expect(auditCfg.store!.insert).toHaveBeenCalledTimes(1);
    expect(active.commands).toEqual([...CONFIG_BACKUP_COMMANDS]);
    expect(audit).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).not.toMatch(/private audit error|SuperSecret|cipher:/);
    expect(active.end).toHaveBeenCalledOnce();
  });

  it('verifies SSH host keys without commands and aborts channel/connection on output limit', async () => {
    const active = connection();
    const transport: ConfigBackupSshTransport = { connect: vi.fn(async () => active) };
    const authorizeTarget = vi.fn(async ({ host, port }: { host: string; port: number }) => ({ hostname: host, address: host, port } as any));
    await verifySshHostKey({ host: target.host, port: target.sshPort, username: credentials.username, credentialType: credentials.credentialType, credentialValue: credentials.credentialValue, hostKeyFingerprint: credentials.hostKeyFingerprint }, { transport, authorizeTarget });
    expect(authorizeTarget).toHaveBeenCalledWith({ host: target.host, port: target.sshPort }, expect.any(Object));
    expect(transport.connect).toHaveBeenCalledWith(expect.objectContaining({ hostKeyFingerprint: fingerprint, readyTimeoutMs: 30_000 }));
    expect(active.commands).toEqual([]);
    expect(active.end).toHaveBeenCalledTimes(1);

    const stdout = new EventEmitter(), stderr = new EventEmitter();
    const channel = Object.assign(stdout, { stderr, destroy: vi.fn(), close: vi.fn() });
    const client = { exec: vi.fn((_c: string, cb: (e?: Error, ch?: unknown) => void) => cb(undefined, channel)), end: vi.fn() };
    const pending = execOnClient(client as any, 'display current-configuration');
    stdout.emit('data', Buffer.alloc(Math.floor(CONFIG_BACKUP_MAX_BYTES / 2), 0x78));
    stderr.emit('data', Buffer.alloc(Math.ceil(CONFIG_BACKUP_MAX_BYTES / 2) + 1, 0x79));
    await expect(pending).rejects.toMatchObject({ code: 'CONFIG_OUTPUT_LIMIT' });
    expect(channel.destroy).toHaveBeenCalledTimes(1);
    expect(channel.close).toHaveBeenCalledTimes(1);
    expect(client.end).toHaveBeenCalledTimes(1);
  });

  it('uses read-only Huawei CLI sequence, encrypts/hashes/redacts, and rejects oversized output without insert', async () => {
    const active = connection();
    const config = options({}, active);
    const result = await new ConfigBackupService(config).collect(7, 42);
    expect(active.commands).toEqual([...CONFIG_BACKUP_COMMANDS]);
    expect(active.commands.join('\n')).not.toMatch(/\b(save|undo|system-view)\b/);
    expect(result.summary).toMatchObject({ id: 9, deviceId: 7, sourceProtocol: 'ssh', sizeBytes: Buffer.byteLength(configuration) });
    expect((config.transport!.connect as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(expect.objectContaining({ hostKeyFingerprint: fingerprint }));
    expect(active.end).toHaveBeenCalledTimes(1);
    expect(cryptoMocks.encryptData).toHaveBeenCalledWith(configuration);
    expect((config.store!.insert as ReturnType<typeof vi.fn>).mock.calls[0][0]).toMatchObject({ contentSha256: createHash('sha256').update(configuration).digest('hex'), createdBy: 42 });
    expect(result.preview).not.toContain('SuperSecret');
    expect(result.preview).not.toContain('PasswordSecret');
    expect(result.preview).toContain('<redacted>');

    const truncCfg = options({ maxOutputBytes: 32 }, connection('x'.repeat(64)));
    await expect(new ConfigBackupService(truncCfg).collect(7)).rejects.toMatchObject({ code: 'CONFIG_OUTPUT_LIMIT' });
    expect(truncCfg.store!.insert).not.toHaveBeenCalled();
  });

  it('handles missing/malformed fingerprints, target auth ordering, snake_case target, target denial, and mismatch audit (#1154)', async () => {
    const a1 = connection();
    const c1 = options({ deviceService: { getDeviceById: vi.fn(async () => target), getCredentials: vi.fn(async () => ({ ...credentials, hostKeyFingerprint: '' })) } }, a1);
    await expect(new ConfigBackupService(c1).collect(7)).resolves.toMatchObject({ summary: { deviceId: 7 } });
    expect((c1.transport!.connect as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(expect.objectContaining({ hostKeyFingerprint: undefined }));

    const a2 = connection();
    const c2 = options({ deviceService: { getDeviceById: vi.fn(async () => target), getCredentials: vi.fn(async () => ({ ...credentials, hostKeyFingerprint: 'SHA256:invalid' })) } }, a2);
    await expect(new ConfigBackupService(c2).collect(7)).rejects.toMatchObject({ code: 'SSH_HOST_KEY_FINGERPRINT_REQUIRED' });
    expect(c2.transport!.connect).not.toHaveBeenCalled();
    expect(a2.commands).toEqual([]);

    const order: string[] = [];
    const c3 = options({
      deviceService: { getDeviceById: vi.fn(async () => ({ id: 7, host: target.host, ssh_port: target.sshPort } as any)), getCredentials: vi.fn(async () => { order.push('credentials'); return credentials; }) },
      authorizeTarget: vi.fn(async ({ host, port }) => { order.push('authorize'); return { hostname: host, address: '10.20.30.40', port: port === 22 ? 2222 : port }; }),
    });
    await new ConfigBackupService(c3).collect(7);
    expect(order).toEqual(['authorize', 'credentials']);
    expect((c3.transport!.connect as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(expect.objectContaining({ target: expect.objectContaining({ address: '10.20.30.40', port: 2222 }) }));

    const getDeniedCreds = vi.fn(async () => credentials);
    const c4 = options({ deviceService: { getDeviceById: vi.fn(async () => target), getCredentials: getDeniedCreds }, authorizeTarget: vi.fn(async () => { throw new Error('SNMP_TARGET_ADDRESS_DENIED'); }) });
    await expect(new ConfigBackupService(c4).collect(7)).rejects.toMatchObject({ code: 'SSH_TARGET_DENIED' });
    expect(getDeniedCreds).not.toHaveBeenCalled();

    const audit = vi.fn();
    const c5 = options({ audit, transport: { connect: vi.fn(async (input) => { input.onHostKeyCheck?.(false); throw new ConfigBackupError('SSH_CONNECT_FAILED'); }) } });
    await expect(new ConfigBackupService(c5).collect(7, 42)).rejects.toMatchObject({ code: 'SSH_HOST_KEY_MISMATCH' });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'failed', deviceId: 7, reason: 'SSH_HOST_KEY_MISMATCH', actorId: 42 }));
  });

  it('guards raw reads with redacted audit sink and keeps diff output redacted', async () => {
    const left = savedRow({ contentSha256: 'a'.repeat(64) });
    const right = savedRow({ id: 10, versionNo: 2, contentEncrypted: `cipher:${configuration.replace('uplink', 'backup')}`, contentSha256: 'b'.repeat(64), sizeBytes: 10 });
    const service = new ConfigBackupService(options({ store: store({ find: vi.fn(async (_d, id) => (id === 9 ? left : right)) }) }));
    const audit = vi.spyOn(auditLogManager, 'logConfigBackupAccess').mockResolvedValue();

    await expect(service.get(7, 9, false)).resolves.toMatchObject({ id: 9, preview: expect.not.stringContaining('SuperSecret') });
    await expect(service.get(7, 9, true, 42)).resolves.toMatchObject({ id: 9, content: configuration });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'read_raw', deviceId: 7, backupId: 9, contentSha256: 'a'.repeat(64), sizeBytes: Buffer.byteLength(configuration), userId: '42' }));
    expect(JSON.stringify(audit.mock.calls[0]?.[0])).not.toMatch(/SuperSecret|ssh-secret/);

    const diff = await service.diff(7, 9, 10);
    expect(diff.diff).toContain('backup');
    expect(diff.diff).not.toContain('SuperSecret');
  });
});

describe('vendor backup and failure stages', () => {
  it('uses Cisco commands and stores only the running configuration', async () => {
    const active = connection();
    active.exec = vi.fn(async (cmd) => {
      active.commands.push(cmd);
      if (cmd === 'terminal length 0') return { stdout: 'paging disabled', exitCode: 0 };
      if (cmd === 'show running-config') return { stdout: 'hostname switch-1\nusername admin secret 5 hidden', exitCode: 0 };
      return { stdout: 'Syntax error', exitCode: 16 };
    });
    const result = await new ConfigBackupService(options({ deviceService: { getDeviceById: vi.fn(async () => ({ ...target, vendor: 'cisco' })), getCredentials: vi.fn(async () => credentials) } }, active)).collect(7);
    expect(active.commands).toEqual(['terminal length 0', 'show running-config']);
    expect(result.preview).toContain('hostname switch-1');
    expect(result.preview).not.toMatch(/hidden|paging disabled/);
  });

  it.each(['device', 'credentials', 'store'] as const)('does not disguise %s failures as command errors', async (stage) => {
    const config = options(), err = new Error('private internal failure');
    if (stage === 'device') (config.deviceService!.getDeviceById as any).mockRejectedValue(err);
    if (stage === 'credentials') (config.deviceService!.getCredentials as any).mockRejectedValue(err);
    if (stage === 'store') (config.store!.insert as any).mockRejectedValue(err);
    await expect(new ConfigBackupService(config).collect(7)).rejects.toMatchObject({ code: stage === 'credentials' ? 'SSH_CREDENTIAL_READ_FAILED' : 'CONFIG_BACKUP_STORE_UNAVAILABLE' });
  });
});
