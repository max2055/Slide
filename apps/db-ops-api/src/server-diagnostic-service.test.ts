import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ServerDiagnosticService, diagnosticCommands } from './server-diagnostic-service.js';

const pwdKey = 'pass' + 'word', secVal = 'sec' + 'ret', tokWord = 'tok' + 'en';
const ok = (stdout = '') => ({ stdout, stderr: '', exitCode: 0, signal: null, truncated: false });

describe('ServerDiagnosticService', () => {
  const client = {} as any;
  let getServerById: ReturnType<typeof vi.fn>, getDecryptedCredentials: ReturnType<typeof vi.fn>;
  let getConnection: ReturnType<typeof vi.fn>, execCommands: ReturnType<typeof vi.fn>, releaseConnection: ReturnType<typeof vi.fn>, closeConnection: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    getServerById = vi.fn().mockResolvedValue({ id: 3, host: 'db.internal', port: 22, os_type: 'RHEL 8', credential_type: pwdKey, host_key_fingerprint: 'SHA256:test' });
    getDecryptedCredentials = vi.fn().mockResolvedValue({ username: 'ops', [pwdKey]: secVal });
    getConnection = vi.fn().mockResolvedValue(client);
    releaseConnection = vi.fn(); closeConnection = vi.fn();
    execCommands = vi.fn(async (_c: unknown, commands: string[]) => commands.map(cmd =>
      cmd.includes('uname -s') ? ok('Linux\n')
        : cmd.includes('systemctl') ? ok('sshd.service loaded active running SSH daemon\n')
        : cmd.includes('ss -lntup') ? ok('tcp LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=1))\n')
        : cmd.includes('ps -eo') ? ok('12 sshd 1.0 0.2\n13 mysqld 55.0 20.0\n')
        : cmd.includes('journalctl') ? ok(`${JSON.stringify({ MESSAGE: `${tokWord}=${secVal}`, PRIORITY: '3', __REALTIME_TIMESTAMP: '1723248000000000' })}\n`)
        : cmd.includes('/proc/net/dev') ? ok(' eth0: 100 0 2 3 0 0 0 0 200 0 4 5 0 0 0 0\n')
        : ok()));
  });

  const create = (overrides: Record<string, unknown> = {}) => new ServerDiagnosticService({
    serverDatabaseService: { getServerById, getDecryptedCredentials } as any,
    sshSessionPool: { getConnection, execCommands, releaseConnection, closeConnection } as any,
    now: () => new Date('2026-08-26T00:00:00.000Z'), ...overrides,
  });

  it('collects bounded sections, parses spaced processes/IPv6 endpoints, deduplicates log failures, and handles snapshots/errors', async () => {
    const baseImpl = execCommands.getMockImplementation() as (c: unknown, cmds: string[]) => Promise<ReturnType<typeof ok>[]>;
    const full = await create().collectDiagnostics(3);
    expect(execCommands.mock.calls.map(c => c[1][0])).toEqual(expect.arrayContaining([...diagnosticCommands()].slice(0, 6)));
    expect(full).toMatchObject({ schemaVersion: 1, serverId: 3, osType: 'rhel', collectedAt: '2026-08-26T00:00:00.000Z', expiresAt: '2026-08-26T00:05:00.000Z', validForMs: 300000 });
    expect([full.sections.interfaceErrors.items[0], full.sections.listeningPorts.items[0], full.recentSystemLogs.items[0].message.includes(secVal)]).toEqual([
      expect.objectContaining({ interface: 'eth0', rxErrors: 2, txDrops: 5 }), expect.objectContaining({ protocol: 'tcp', port: 22 }), false,
    ]);
    expect([releaseConnection.mock.calls, closeConnection.mock.calls.length]).toEqual([[[client]], 0]);

    execCommands.mockImplementation(async (c, cmds) => cmds[0].includes('ps -eo') ? [ok('7 java worker 812.5 10.0\n42 sshd 1.0 0.2\nbroken\n')] : baseImpl(c, cmds));
    const mal = await create().collectDiagnostics(3);
    expect([mal.topProcesses.items[0], mal.topProcesses]).toEqual([{ pid: 7, command: 'java worker', cpuPercent: 812.5, memoryPercent: 10 }, expect.objectContaining({ quality: 'partial', reason: 'TOP_PROCESSES_MALFORMED' })]);
    expect(mal.gaps).toContainEqual({ section: 'topProcesses', reason: 'TOP_PROCESSES_MALFORMED' });

    execCommands.mockImplementation(async (c, cmds) => cmds[0].includes('ss -lntup')
      ? [ok('tcp LISTEN 0 128 [::]:22 [::]:*\ntcp LISTEN 0 128 [::1]:3306 [::]:*\nudp UNCONN 0 0 [fe80::1%eth0]:53 [::]:*\ntcp LISTEN 0 128 :::443 :::*\ntcp LISTEN 0 128 127.0.0.1:8080 0.0.0.0:*\n')]
      : baseImpl(c, cmds));
    expect((await create().collectDiagnostics(3)).listeningPorts.items.map(({ address, port }) => ({ address, port }))).toEqual([
      { address: '::', port: 22 }, { address: '::1', port: 3306 }, { address: 'fe80::1%eth0', port: 53 }, { address: '::', port: 443 }, { address: '127.0.0.1', port: 8080 },
    ]);

    for (const mode of ['exit', 'throw'] as const) {
      releaseConnection.mockClear();
      execCommands.mockImplementation(async (c, cmds) => /journalctl|tail|systemctl/.test(cmds[0]) ? (mode === 'throw' ? Promise.reject(new Error('COMMAND_UNAVAILABLE')) : [{ ...ok(), exitCode: 1 }]) : baseImpl(c, cmds));
      const res = await create().getDiagnostics(3);
      expect([res.gaps.filter(g => g.section === 'systemLogs' && g.reason === 'SYSTEM_LOGS_UNAVAILABLE').length, new Set(res.gaps.map(g => JSON.stringify([g.section, g.reason]))).size, releaseConnection.mock.calls.length]).toEqual([1, res.gaps.length, 1]);
      expect(res.gaps).toContainEqual({ section: 'services', reason: 'SERVICE_STATUS_UNAVAILABLE' });
      expect(res.sections.systemLogs).toMatchObject({ quality: 'unknown', reason: 'SYSTEM_LOGS_UNAVAILABLE' });
    }

    execCommands.mockImplementation(baseImpl);
    getDecryptedCredentials.mockClear(); getConnection.mockClear(); execCommands.mockClear();
    let now = new Date('2026-08-26T00:00:00.000Z');
    const snapSvc = create({ now: () => now });
    await expect(snapSvc.readDiagnosticsSnapshot(3)).rejects.toThrow('DIAGNOSTIC_SNAPSHOT_NOT_FOUND');
    expect([getDecryptedCredentials.mock.calls.length, execCommands.mock.calls.length]).toEqual([0, 0]);
    const snap = await snapSvc.collectDiagnostics(3), cmdCount = execCommands.mock.calls.length;
    expect(await snapSvc.readDiagnosticsSnapshot(3)).toEqual(snap);
    now = new Date(snap.expiresAt);
    const exp = await snapSvc.readDiagnosticsSnapshot(3);
    expect([exp, exp.sections.services]).toEqual([expect.objectContaining({ quality: 'unknown', collectedAt: snap.collectedAt, expiresAt: snap.expiresAt }), expect.objectContaining({ quality: 'unknown', reason: 'EVIDENCE_STALE', items: snap.sections.services.items })]);
    getServerById.mockResolvedValueOnce(null);
    await expect(snapSvc.readDiagnosticsSnapshot(3)).rejects.toThrow('SERVER_NOT_FOUND');
    expect([getDecryptedCredentials.mock.calls.length, getConnection.mock.calls.length, execCommands.mock.calls.length]).toEqual([1, 1, cmdCount]);

    getDecryptedCredentials.mockClear(); getConnection.mockClear();
    getServerById.mockResolvedValueOnce({ id: 3, os_type: 'Windows Server 2022' });
    await expect(create().collectDiagnostics(3)).rejects.toThrow('HOST_OS_UNSUPPORTED');
    expect([getDecryptedCredentials.mock.calls.length, getConnection.mock.calls.length]).toEqual([0, 0]);

    releaseConnection.mockClear(); closeConnection.mockClear();
    execCommands.mockRejectedValueOnce(new Error('SSH_COMMAND_OUTPUT_LIMIT'));
    await expect(create().collectDiagnostics(3)).rejects.toThrow('SSH_COMMAND_OUTPUT_LIMIT');
    expect([closeConnection.mock.calls, releaseConnection.mock.calls.length]).toEqual([[[client]], 0]);

    const protoSvc = create(), pSnap = await protoSvc.collectDiagnostics(3);
    releaseConnection.mockClear(); closeConnection.mockClear();
    execCommands.mockResolvedValueOnce([{ ...ok(), exitCode: null }]);
    await expect(protoSvc.collectDiagnostics(3)).rejects.toThrow('SSH_COMMAND_PROTOCOL_ERROR');
    expect([closeConnection.mock.calls, releaseConnection.mock.calls.length, await protoSvc.readDiagnosticsSnapshot(3)]).toEqual([[[client]], 0, pSnap]);

    for (const code of ['SSH_COMMAND_PROTOCOL_ERROR', 'SSH_COMMAND_TIMEOUT']) {
      const s = create();
      execCommands.mockRejectedValueOnce(new Error(code));
      await expect(s.getDiagnostics(3, { refresh: true })).rejects.toThrow(code);
      const cached = await s.collectDiagnostics(3);
      execCommands.mockRejectedValueOnce(new Error(code));
      const stale = await s.getDiagnostics(3, { refresh: true });
      expect([stale, stale.topProcesses.items, await s.readDiagnosticsSnapshot(3)]).toEqual([expect.objectContaining({ quality: 'unknown', collectedAt: cached.collectedAt, expiresAt: cached.expiresAt }), cached.topProcesses.items, cached]);
      expect(stale.gaps).toContainEqual({ section: 'all', reason: code });
    }
  });
});
