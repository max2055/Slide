import { randomBytes } from 'node:crypto';
import type { Client } from 'ssh2';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestActor } from '../../tests/helpers/index.js';
import type { ActorContext } from '../auth/actor-context.js';
import { actorContextService } from '../auth/actor-context.js';
import { CredentialRotationRequiredError } from '../credential-rotation.js';
import { selectHertzBeatInvestigationProfileVersion } from '../monitoring/hertzbeat/events-investigations.js';
import type { ServerRow } from '../server-database-service.js';
import type { ExecCommandResult } from '../ssh-session-pool.js';
import type { ToolExecutionContext } from '../tools/types.js';
import {
  buildDiskHotspotDuCommand, createReadLinuxDiagnosticsTool, DEFAULT_LINUX_DIAGNOSTIC_SECTIONS,
  isSafeHotspotMountPath, LINUX_DIAGNOSTIC_COMMANDS, LINUX_DIAGNOSTIC_SECTIONS,
  parseLinuxDeletedOpenFiles, parseLinuxDiskHotspotDu, parseLinuxFilesystems,
  parseLinuxInterfaceErrors, parseLinuxListeningPorts, parseLinuxOverview,
  parseLinuxRecentWarnings, parseLinuxServices, parseLinuxTopProcesses,
  selectDiskHotspotMounts,
  type LinuxDiagnosticsServerStoreLike, type LinuxDiagnosticsSshPoolLike,
} from './linux-diagnostics-tool.js';

const mkActor = (ov: Partial<ActorContext> = {}): ActorContext => createTestActor({
  userId: 61, username: 'sre-linux', roles: ['operator'], requestId: 'req-linux-1248',
  permissions: ['servers:view', 'servers:manage'], instanceScopes: {},
  resourceBoundary: { instanceIds: [], serverIds: [401], networkDeviceIds: [] }, ...ov,
});

const mkCtx = (ov: Partial<ToolExecutionContext> = {}): ToolExecutionContext => ({
  sessionId: 'sess-1248', investigationId: 'inv-1248', actor: mkActor(),
  policyDecision: { allow: true, reasonCode: 'ALLOW' } as ToolExecutionContext['policyDecision'], ...ov,
});

const mkServer = (ov: Partial<ServerRow> = {}): ServerRow => ({
  id: 401, host: '10.40.0.21', port: 22, label: 'app-node-01', os_type: 'centos', credential_type: 'key',
  credential_encrypted: 'encrypted-blob', host_key_fingerprint: 'SHA256:abcdef1234567890', ssh_trust_mode: 'pinned',
  status: 'online', last_check_at: null, collection_enabled: 1, created_at: new Date(), updated_at: new Date(), ...ov,
});

const okExec = (stdout: string, truncated = false): ExecCommandResult => ({ stdout, stderr: '', exitCode: 0, signal: null, truncated });
const failExec = (stderr = 'command failed', exitCode = 1): ExecCommandResult => ({ stdout: '', stderr, exitCode, signal: null, truncated: false });

describe('LINUX_DIAGNOSTIC_COMMANDS security invariants', () => {
  it('enforces zero argv/cmdline exposure, no ss -p, no systemctl status, no raw /var/log reads, and preserves upstream exit codes before head', () => {
    for (const cmd of Object.values(LINUX_DIAGNOSTIC_COMMANDS)) {
      expect(cmd).not.toMatch(/ps\s+.*(?:args|cmdline|eww|aux)/i); expect(cmd).not.toMatch(/ss\s+-[a-z]*p/i);
      expect(cmd).not.toMatch(/systemctl\s+status/i); expect(cmd).not.toContain('/var/log'); expect(cmd).not.toMatch(/\benv\b|\bprintenv\b/);
    }
    expect(LINUX_DIAGNOSTIC_COMMANDS.servicesFailed).toContain('|| exit $?');
    expect(LINUX_DIAGNOSTIC_COMMANDS.servicesRunning).toContain('|| exit $?');
    expect(LINUX_DIAGNOSTIC_COMMANDS.topProcesses).toContain('|| exit $?');
    // disk_hotspots is opt-in only and lsof omits filenames (-F pcs, no 'n') and cmdline
    expect(LINUX_DIAGNOSTIC_SECTIONS).toContain('disk_hotspots');
    expect(DEFAULT_LINUX_DIAGNOSTIC_SECTIONS).not.toContain('disk_hotspots');
    expect(LINUX_DIAGNOSTIC_COMMANDS.deletedOpenFiles).toContain('lsof +L1 -nP -F pcs');
    expect(LINUX_DIAGNOSTIC_COMMANDS.deletedOpenFiles).not.toMatch(/-F\s+[a-z]*n/i);
  });

  it('rejects mount path injection, traversal, spaces, quotes, and virtual/overlay filesystems for disk_hotspots', () => {
    for (const safe of ['/', '/tpdata', '/var/lib/mysql', '/data-01', '/opt/app_2.0+a']) {
      expect(isSafeHotspotMountPath(safe)).toBe(true);
      const duCmd = buildDiskHotspotDuCommand(safe);
      expect(duCmd).toContain('du -x -B1 --max-depth=2 -- "$1"');
      expect(duCmd).not.toContain('/var/log');
    }
    for (const hostile of [
      '', 'relative/path', '/mnt/my disk', '/data;id', '/data`id`', '/data$(id)', '/data|cat',
      "/data'x", '/data"x', '/data\nid', '/data/../etc', '/./root', '/data&whoami', `/${'a'.repeat(100)}`,
    ]) {
      expect(isSafeHotspotMountPath(hostile)).toBe(false);
      expect(() => buildDiskHotspotDuCommand(hostile)).toThrow('UNSAFE_MOUNT_PATH');
    }

    const selection = selectDiskHotspotMounts([
      { mount: '/dev', device: 'devtmpfs', size_bytes: 100, used_bytes: 100, available_bytes: 0, usage_percent: 100, inode_usage_percent: 1 },
      { mount: '/run', device: 'tmpfs', size_bytes: 100, used_bytes: 99, available_bytes: 1, usage_percent: 99, inode_usage_percent: 1 },
      { mount: '/var/lib/docker/overlay2/abc/merged', device: 'overlay', size_bytes: 100, used_bytes: 95, available_bytes: 5, usage_percent: 95, inode_usage_percent: 1 },
      { mount: '/mnt/evil;id', device: '/dev/sde1', size_bytes: 100, used_bytes: 96, available_bytes: 4, usage_percent: 96, inode_usage_percent: 1 },
      { mount: '/boot', device: '/dev/sda1', size_bytes: 100, used_bytes: 69, available_bytes: 31, usage_percent: 69, inode_usage_percent: 1 },
      { mount: '/data3', device: '/dev/sdd1', size_bytes: 100, used_bytes: 72, available_bytes: 28, usage_percent: 72, inode_usage_percent: 2 },
      { mount: '/tpdata', device: '/dev/sdb1', size_bytes: 200, used_bytes: 160, available_bytes: 40, usage_percent: 80, inode_usage_percent: 3 },
      { mount: '/', device: '/dev/mapper/rootvg-root', size_bytes: 100, used_bytes: 85, available_bytes: 15, usage_percent: 85, inode_usage_percent: 6 },
    ]);
    expect(selection.selected.map(m => m.mount)).toEqual(['/', '/tpdata']);
    expect(selection.skippedUnsafe).toBe(1);
    expect(selection.omittedCount).toBe(1);
  });

  it('parses disk_hotspots du and lsof outputs with prefix containment, token scrubbing, partial flag, and zero cmdline/filename fields', () => {
    const tok = `tok_${randomBytes(6).toString('hex')}`;
    const du = parseLinuxDiskHotspotDu('/', [
      '__DU_RC__=1',
      '67408715776\t/',
      '44238163968\t/var/log',
      `10737418240\t/opt/app_token=${tok}`,
      '99999999999\t../escape',
      '88888888888\t/var/../../etc',
      '5368709120\t/usr/share',
    ].join('\n'));
    expect(du.partial).toBe(true);
    expect(du.items).toHaveLength(3);
    expect(du.items[0]).toEqual({ path: '/var/log', size_bytes: 44238163968 });
    expect(JSON.stringify(du.items)).not.toContain(tok);
    expect(du.items.some(d => d.path === '/' || d.path.includes('escape') || d.path.includes('..'))).toBe(false);

    const del = parseLinuxDeletedOpenFiles([
      '__LSOF_UID__=0',
      'p5491',
      'cobserver',
      's10737418240',
      's2684354560',
      'p120',
      `cworker_password=${tok}`,
      's1048576',
    ].join('\n'));
    expect(del.truncated).toBe(false);
    expect(del.scope).toBe('host');
    expect(del.items).toEqual([
      { pid: 5491, comm: 'observer', deleted_bytes: 13421772800, deleted_count: 2 },
      expect.objectContaining({ pid: 120, deleted_bytes: 1048576, deleted_count: 1 }),
    ]);
    expect(JSON.stringify(del.items)).not.toContain(tok);
    expect(Object.keys(del.items[0]!)).toEqual(['pid', 'comm', 'deleted_bytes', 'deleted_count']);
    // Non-root UID is flagged as self_only (never silently presented as full host visibility)
    const nonRootDel = parseLinuxDeletedOpenFiles('__LSOF_UID__=1001\n');
    expect(nonRootDel).toEqual({ items: [], scope: 'self_only', truncated: false });
  });
});

describe('Linux diagnostic parsers', () => {
  it('parses overview, services (abnormal first + bullet prefix), ports, top processes (with spaces in comm), filesystems, 64-bit net counters, and scrubbed journal warnings', () => {
    const sens = `ssh_${randomBytes(6).toString('hex')}`;
    expect(parseLinuxOverview(
      ' 14:22:01 up 12 days,  3:14,  1 user,  load average: 1.25, 0.90, 0.72\n',
      '              total        used        free      shared  buff/cache   available\nMem:          16000        6400        3200         200        6400        9100\nSwap:          2048         128        1920',
      '1.25 0.90 0.72 3/512 98765\n',
    )).toMatchObject({ load_1m: 1.25, load_5m: 0.9, load_15m: 0.72, running_tasks: 3, total_tasks: 512, memory_total_mb: 16000, memory_used_mb: 6400, memory_available_mb: 9100, swap_total_mb: 2048, swap_used_mb: 128 });

    const legacyOverview = parseLinuxOverview(' 14:22:01 up 1 day, load average: 0.10, 0.10, 0.10\n', '             total       used       free     shared    buffers     cached\nMem:         16000       6400       3200        200        500       5900', '0.10 0.10 0.10 1/100 123\n');
    expect(legacyOverview.memory_total_mb).toBe(16000); expect(legacyOverview.memory_available_mb).toBeNull();

    const services = parseLinuxServices(`● nginx.service loaded failed failed A high performance web server token=${sens}\n`, 'sshd.service loaded active running OpenSSH Daemon\nnginx.service loaded failed failed dup\n');
    expect(services.items).toHaveLength(2); expect(services.items[0]).toMatchObject({ name: 'nginx.service', active_state: 'failed', sub_state: 'failed' });
    expect(services.items[0]!.description).not.toContain(sens); expect(services.items[1]).toMatchObject({ name: 'sshd.service', active_state: 'active' });

    const ports = parseLinuxListeningPorts('tcp LISTEN 0 4096 [::]:3306 [::]:*\ntcp LISTEN 0 128 0.0.0.0:22 0.0.0.0:*\ntcp LISTEN 0 128 0.0.0.0:22 0.0.0.0:*\nudp UNCONN 0 0 127.0.0.53%lo:53 0.0.0.0:*\nudp UNCONN 0 0 0.0.0.0:* 10.0.0.1:514');
    expect(ports.items).toEqual([{ protocol: 'tcp', address: '0.0.0.0', port: 22 }, { protocol: 'udp', address: '127.0.0.53%lo', port: 53 }, { protocol: 'tcp', address: '::', port: 3306 }]);

    expect(parseLinuxTopProcesses('  102 Web Content  45.2  8.1  02:14:09\n  204 mysqld       31.0 24.5 12-03:11:02').items).toEqual([
      { pid: 102, comm: 'Web Content', cpu_percent: 45.2, mem_percent: 8.1, elapsed: '02:14:09' }, { pid: 204, comm: 'mysqld', cpu_percent: 31, mem_percent: 24.5, elapsed: '12-03:11:02' },
    ]);

    const filesystems = parseLinuxFilesystems(
      'Filesystem 1B-blocks Used Available Capacity Mounted on\n/dev/sda1 100000000 50000000 50000000 50% /\n/dev/sdb1 200000000 184000000 16000000 92% /var/lib/mysql',
      'Filesystem Inodes IUsed IFree IUse% Mounted on\n/dev/sda1 10000 1000 9000 10% /\n/dev/sdb1 20000 16000 4000 80% /var/lib/mysql',
    );
    expect(filesystems.items[0]).toMatchObject({ mount: '/var/lib/mysql', usage_percent: 92, inode_usage_percent: 80 });
    expect(filesystems.items[1]).toMatchObject({ mount: '/', usage_percent: 50, inode_usage_percent: 10 });

    const net = parseLinuxInterfaceErrors('Inter-|   Receive                                                |  Transmit\n face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n    lo: 1000 10 0 0 0 0 0 0 1000 10 0 0 0 0 0 0\n  eth0: 9007199254740999 999 42 5 0 0 0 0 8000000 500 3 1 0 0 0 0');
    expect(net.items[0]).toMatchObject({ interface: 'eth0', rx_bytes: '9007199254740999', rx_errors: 42, rx_drops: 5, tx_errors: 3, tx_drops: 1 });

    const warnings = parseLinuxRecentWarnings(Array.from({ length: 22 }, (_, i) => JSON.stringify({
      __REALTIME_TIMESTAMP: String(1766380800000000 + i * 1_000_000), PRIORITY: '3', _SYSTEMD_UNIT: 'app.service', SYSLOG_IDENTIFIER: 'app',
      MESSAGE: i === 21 ? ['latest auth failed Bearer ', sens, ' https://ops:', sens, '@db.internal/x'].join('') : `older warning #${i}`,
    })).join('\n'));
    expect(warnings.items).toHaveLength(20); expect(warnings.truncated).toBe(true); expect(warnings.items[0]!.message).toBe('older warning #2');
    expect(warnings.items[19]!.severity).toBe('error'); expect(warnings.items[19]!.message).toContain('latest auth failed'); expect(warnings.items[19]!.message).not.toContain(sens);
  });
});

describe('read_linux_diagnostics tool handler', () => {
  const privCred = `priv-key-${randomBytes(8).toString('hex')}`, logTok = `jwt-${randomBytes(6).toString('hex')}`;

  function createFixture(execImpl: (command: string) => Promise<ExecCommandResult>, serverOverrides: Partial<ServerRow> = {}) {
    const fakeClient = {} as Client, executedCommands: string[] = [];
    const sshPool: LinuxDiagnosticsSshPoolLike = {
      getConnection: vi.fn(async () => fakeClient),
      execCommands: vi.fn(async (_client, commands) => { const out: ExecCommandResult[] = []; for (const cmd of commands) { executedCommands.push(cmd); out.push(await execImpl(cmd)); } return out; }),
      releaseConnection: vi.fn(), closeConnection: vi.fn(),
    };
    const serverStore: LinuxDiagnosticsServerStoreLike = {
      getServerById: vi.fn(async () => mkServer(serverOverrides)),
      getDecryptedCredentials: vi.fn(async () => ({ username: 'slide-ro', privateKey: privCred })),
    };
    const authorizeTarget = vi.fn(async () => ({ hostname: '10.40.0.21', address: '10.40.0.21', port: 22 }));
    return { sshPool, serverStore, authorizeTarget, executedCommands, fakeClient };
  }

  beforeEach(() => { vi.spyOn(actorContextService, 'revalidateActor').mockImplementation(async (actor) => actor); });
  afterEach(() => { vi.restoreAllMocks(); });

  it('collects all requested sections read-only via sshPool, releases healthy connection, and redacts secrets', async () => {
    const outputs = new Map<string, string>([
      [LINUX_DIAGNOSTIC_COMMANDS.uname, 'Linux\n'], [LINUX_DIAGNOSTIC_COMMANDS.uptime, ' 14:22:01 up 5 days, load average: 0.40, 0.30, 0.25\n'],
      [LINUX_DIAGNOSTIC_COMMANDS.free, 'Mem: 8192 2048 4096 100 2048 5900\nSwap: 1024 0 1024\n'], [LINUX_DIAGNOSTIC_COMMANDS.loadavg, '0.40 0.30 0.25 1/128 999\n'],
      [LINUX_DIAGNOSTIC_COMMANDS.servicesFailed, '● redis.service loaded failed failed Redis Server\n'], [LINUX_DIAGNOSTIC_COMMANDS.servicesRunning, 'sshd.service loaded active running OpenSSH\n'],
      [LINUX_DIAGNOSTIC_COMMANDS.listeningPorts, 'tcp LISTEN 0 128 0.0.0.0:22 0.0.0.0:*\n'], [LINUX_DIAGNOSTIC_COMMANDS.topProcesses, '  120 java 88.5 34.2 04:12:00\n'],
      [LINUX_DIAGNOSTIC_COMMANDS.dfBytes, 'Filesystem 1B-blocks Used Available Capacity Mounted on\n/dev/vda1 100000 85000 15000 85% /\n'],
      [LINUX_DIAGNOSTIC_COMMANDS.dfInodes, 'Filesystem Inodes IUsed IFree IUse% Mounted on\n/dev/vda1 1000 200 800 20% /\n'],
      [LINUX_DIAGNOSTIC_COMMANDS.netDev, 'Inter-|\n face |\n eth0: 1000 10 2 1 0 0 0 0 2000 20 0 0 0 0 0 0\n'],
      [LINUX_DIAGNOSTIC_COMMANDS.recentWarnings, JSON.stringify({ __REALTIME_TIMESTAMP: '1766380800000000', PRIORITY: '4', _SYSTEMD_UNIT: 'redis.service', SYSLOG_IDENTIFIER: 'redis', MESSAGE: ['auth error pass', 'word=', logTok].join('') })],
    ]);
    const fx = createFixture(async (cmd) => outputs.has(cmd) ? okExec(outputs.get(cmd)!) : failExec());
    const res = await createReadLinuxDiagnosticsTool(fx).handler({ serverId: 401, sections: ['overview', 'services', 'listening_ports', 'top_processes', 'filesystems', 'interface_errors', 'recent_warnings'] }, mkCtx());

    expect(res.success).toBe(true); expect(fx.sshPool.releaseConnection).toHaveBeenCalledTimes(1); expect(fx.sshPool.closeConnection).not.toHaveBeenCalled();
    expect(fx.executedCommands[0]).toBe(LINUX_DIAGNOSTIC_COMMANDS.uname);
    const serialized = JSON.stringify(res); expect(serialized).not.toContain(privCred); expect(serialized).not.toContain(logTok);
    expect(res.data).toMatchObject({
      serverId: 401, os_type: 'centos', source: 'ssh_direct', truncated: false,
      overview: { load_1m: 0.4, memory_total_mb: 8192 }, services: [{ name: 'redis.service', active_state: 'failed' }, { name: 'sshd.service', active_state: 'active' }],
      listening_ports: [{ protocol: 'tcp', address: '0.0.0.0', port: 22 }], top_processes: [{ pid: 120, comm: 'java', cpu_percent: 88.5 }],
      filesystems: [{ mount: '/', usage_percent: 85, inode_usage_percent: 20 }],
      interface_errors: { counter_semantics: 'cumulative_snapshot_not_rate', items: [{ interface: 'eth0', rx_errors: 2, rx_drops: 1 }] },
      recent_warnings: [{ unit: 'redis.service', severity: 'warning' }],
    });
  });

  it('records degraded_sections honestly on full failure, partial services failure, and empty/unparseable top_processes (review #1248)', async () => {
    const fx = createFixture(async (cmd) => {
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.uname) return okExec('Linux\n');
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.dfBytes) return okExec('Filesystem 1B-blocks Used Available Capacity Mounted on\n/dev/vda1 100000 50000 50000 50% /\n');
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.topProcesses) return okExec('');
      return failExec('not found', 127);
    });
    const res = await createReadLinuxDiagnosticsTool(fx).handler({ serverId: 401, sections: ['services', 'top_processes', 'filesystems', 'recent_warnings'] }, mkCtx());
    expect(res.success).toBe(true);
    expect(res.data).toMatchObject({
      services: null, top_processes: null, filesystems: [{ mount: '/', usage_percent: 50, inode_usage_percent: null }], recent_warnings: null,
      degraded_sections: [{ section: 'services', reason: 'SYSTEMD_UNAVAILABLE' }, { section: 'top_processes', reason: 'PS_PARSE_FAILED' }, { section: 'filesystems_inodes', reason: 'DF_INODES_UNAVAILABLE' }, { section: 'recent_warnings', reason: 'JOURNALCTL_UNAVAILABLE' }],
    });

    for (const [okCmd, okOut, degradedSection, expectedSvc] of [
      [LINUX_DIAGNOSTIC_COMMANDS.servicesRunning, 'sshd.service loaded active running OpenSSH\n', 'services_abnormal', { name: 'sshd.service', active_state: 'active' }],
      [LINUX_DIAGNOSTIC_COMMANDS.servicesFailed, '● nginx.service loaded failed failed Nginx\n', 'services_running', { name: 'nginx.service', active_state: 'failed' }],
    ] as const) {
      const partial = createFixture(async (cmd) => (cmd === LINUX_DIAGNOSTIC_COMMANDS.uname ? okExec('Linux\n') : cmd === okCmd ? okExec(okOut) : failExec('dbus error', 1)));
      const pRes = await createReadLinuxDiagnosticsTool(partial).handler({ serverId: 401, sections: ['services'] }, mkCtx());
      expect(pRes.success).toBe(true); expect(pRes.data).toMatchObject({ services: [expectedSvc], degraded_sections: [{ section: degradedSection, reason: 'SYSTEMD_SUBCOMMAND_FAILED' }] });
    }
  });

  it('closes SSH connection on fatal timeout, skips remaining sections, and closes late connections on abort', async () => {
    const fx = createFixture(async (cmd) => { if (cmd === LINUX_DIAGNOSTIC_COMMANDS.uname) return okExec('Linux\n'); throw Object.assign(new Error('SSH_COMMAND_TIMEOUT'), { code: 'SSH_COMMAND_TIMEOUT' }); });
    const res = await createReadLinuxDiagnosticsTool(fx).handler({ serverId: 401, sections: ['top_processes', 'filesystems', 'interface_errors'] }, mkCtx());
    expect(res.success).toBe(true); expect(fx.sshPool.closeConnection).toHaveBeenCalledTimes(1); expect(fx.sshPool.releaseConnection).not.toHaveBeenCalled();
    expect(res.data).toMatchObject({
      top_processes: null, filesystems: null, interface_errors: null,
      degraded_sections: [{ section: 'top_processes', reason: 'SSH_COMMAND_TIMEOUT' }, { section: 'filesystems', reason: 'SSH_COMMAND_TIMEOUT' }, { section: 'interface_errors', reason: 'SSH_COMMAND_TIMEOUT' }],
    });

    let resolveLate!: (c: Client) => void;
    const lateClient = { id: 'late' } as unknown as Client;
    const abortPool: LinuxDiagnosticsSshPoolLike = { getConnection: vi.fn(() => new Promise<Client>((resolve) => { resolveLate = resolve; })), execCommands: vi.fn(), releaseConnection: vi.fn(), closeConnection: vi.fn() };
    const controller = new AbortController(); setTimeout(() => controller.abort(new Error('INVESTIGATION_CANCELLED')), 20);
    expect(await createReadLinuxDiagnosticsTool({ sshPool: abortPool, serverStore: fx.serverStore, authorizeTarget: fx.authorizeTarget, connectTimeoutMs: 5_000 }).handler({ serverId: 401 }, mkCtx({ signal: controller.signal })))
      .toMatchObject({ success: false, errorCode: 'LINUX_INVESTIGATION_UNAVAILABLE' });
    resolveLate(lateClient); await new Promise(r => setTimeout(r, 20)); expect(abortPool.closeConnection).toHaveBeenCalledWith(lateClient);
  });

  it('rejects non-Linux uname kernel, unsupported os_type, and credential rotation errors fail-closed', async () => {
    expect(await createReadLinuxDiagnosticsTool(createFixture(async () => okExec('Darwin\n'))).handler({ serverId: 401 }, mkCtx())).toMatchObject({ success: false, errorCode: 'HOST_OS_UNSUPPORTED' });
    expect(await createReadLinuxDiagnosticsTool(createFixture(async () => okExec('Linux\n'), { os_type: 'Other' })).handler({ serverId: 401 }, mkCtx())).toMatchObject({ success: false, errorCode: 'HOST_OS_UNSUPPORTED' });
    const rotation = createFixture(async () => okExec('Linux\n'));
    (rotation.serverStore.getDecryptedCredentials as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new CredentialRotationRequiredError());
    expect(await createReadLinuxDiagnosticsTool(rotation).handler({ serverId: 401 }, mkCtx())).toMatchObject({ success: false, errorCode: 'CREDENTIAL_ROTATION_REQUIRED' });
  });

  it('fails closed on viewer (servers:view only), service actor, out-of-boundary serverId, unknown args, plaintext creds, bad sections, SSRF, TOCTOU drift, and post-SSH revocation', async () => {
    const fx = createFixture(async () => okExec('Linux\n')), tool = createReadLinuxDiagnosticsTool(fx), forbidden = { success: false, errorCode: 'LINUX_INVESTIGATION_FORBIDDEN' };
    for (const [args, ctxOv, expected] of [
      [{ serverId: 401 }, { actor: mkActor({ permissions: ['servers:view'] }) }, forbidden],
      [{ serverId: 401 }, { actor: mkActor({ username: 'admin', roles: ['admin'], permissions: ['servers:view'] }) }, forbidden],
      [{ serverId: 401 }, { actor: mkActor({ principalKind: 'service' }) }, forbidden],
      [{ serverId: 999 }, {}, forbidden], [{ serverId: 401, command: 'cat /etc/shadow' }, {}, forbidden],
      [{ serverId: 401, sections: [] }, {}, forbidden], [{ serverId: 401, sections: ['overview', 'overview'] }, {}, forbidden],
      [{ serverId: 401, sections: ['shell'] }, {}, forbidden],
      [{ serverId: 401, password: privCred }, {}, { success: false, errorCode: 'PLAINTEXT_CREDENTIAL_DENIED' }],
      [{ serverId: 401, credential_ref: 'ref-1' }, {}, { success: false, errorCode: 'PLAINTEXT_CREDENTIAL_DENIED' }],
    ] as Array<[Record<string, unknown>, Partial<ToolExecutionContext>, Record<string, unknown>]>) expect(await tool.handler(args, mkCtx(ctxOv))).toMatchObject(expected);

    (fx.authorizeTarget as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('SERVER_TARGET_DENIED'));
    expect(await tool.handler({ serverId: 401 }, mkCtx())).toMatchObject({ success: false, errorCode: 'LINUX_TARGET_DENIED' });

    (fx.serverStore.getServerById as ReturnType<typeof vi.fn>).mockResolvedValueOnce(mkServer({ host: '10.40.0.21' })).mockResolvedValueOnce(mkServer({ host: '10.40.0.99' }));
    expect(await tool.handler({ serverId: 401 }, mkCtx())).toMatchObject(forbidden);

    const actor = mkActor();
    vi.spyOn(actorContextService, 'revalidateActor').mockResolvedValueOnce(actor).mockResolvedValueOnce(actor).mockResolvedValueOnce({ ...actor, permissions: ['servers:view'] });
    expect(await tool.handler({ serverId: 401, sections: ['top_processes'] }, mkCtx())).toMatchObject(forbidden);
  });

  it('collects disk_hotspots programmatically from df without accepting model path args and degrades cleanly on remote timeout or missing lsof', async () => {
    const dfOut = [
      'Filesystem 1B-blocks Used Available Capacity Mounted on',
      'tmpfs 1000000 950000 50000 95% /run',
      '/dev/mapper/rootvg-root 87958855680 67408715776 16034971648 81% /',
      '/dev/sdb1 200000000000 138000000000 62000000000 69% /tpdata',
      '/dev/sdc1 100000000 88000000 12000000 88% /mnt/bad;id',
    ].join('\n');
    const duRootCmd = buildDiskHotspotDuCommand('/');
    const fx = createFixture(async (cmd) => {
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.uname) return okExec('Linux\n');
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.dfBytes) return okExec(dfOut);
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.dfInodes) return okExec('Filesystem Inodes IUsed IFree IUse% Mounted on\n/dev/mapper/rootvg-root 1000 60 940 6% /\n');
      if (cmd === duRootCmd) return okExec('__DU_RC__=0\n67408715776\t/\n44238163968\t/var/log\n8589934592\t/opt/observer\n');
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.deletedOpenFiles) return okExec('__LSOF_UID__=0\np5491\ncobserver\ns13314398617\n');
      return failExec();
    });
    const tool = createReadLinuxDiagnosticsTool(fx);
    // Rejects any model-supplied mount/path/command argument
    expect(await tool.handler({ serverId: 401, sections: ['disk_hotspots'], mount: '/' }, mkCtx())).toMatchObject({ success: false, errorCode: 'LINUX_INVESTIGATION_FORBIDDEN' });
    expect(await tool.handler({ serverId: 401, sections: ['disk_hotspots'], path: '/var/log' }, mkCtx())).toMatchObject({ success: false, errorCode: 'LINUX_INVESTIGATION_FORBIDDEN' });

    const res = await tool.handler({ serverId: 401, sections: ['filesystems', 'disk_hotspots'] }, mkCtx());
    expect(res.success).toBe(true);
    expect(fx.sshPool.releaseConnection).toHaveBeenCalledTimes(1);
    expect(fx.sshPool.closeConnection).not.toHaveBeenCalled();
    // Reuses df from filesystems (executed once) and never runs du on /run, /tpdata (<70%), or /mnt/bad;id
    expect(fx.executedCommands.filter(c => c === LINUX_DIAGNOSTIC_COMMANDS.dfBytes)).toHaveLength(1);
    expect(fx.executedCommands.filter(c => c.includes('du -x'))).toEqual([duRootCmd]);
    expect(res.data).toMatchObject({
      disk_hotspots: {
        threshold_percent: 70,
        max_mounts: 2,
        omitted_high_usage_mounts: 0,
        mounts: [{
          mount: '/', usage_percent: 81, available_bytes: 16034971648, partial: false, truncated: false,
          top_directories: [{ path: '/var/log', size_bytes: 44238163968 }, { path: '/opt/observer', size_bytes: 8589934592 }],
        }],
        deleted_open_files: [{ pid: 5491, comm: 'observer', deleted_bytes: 13314398617, deleted_count: 1 }],
        deleted_open_files_scope: 'host',
      },
      degraded_sections: [{ section: 'disk_hotspots_mount_skipped', reason: 'UNSAFE_MOUNT_PATH' }],
    });

    // §2.2 regression: raw df validation rejects query-smuggled, >96-char, and control-escaped mounts BEFORE sanitization;
    // skips 26x 100% squashfs mounts & duplicate rootfs so real '/' still runs once; non-root lsof flags LSOF_NON_ROOT_SCOPE;
    // inner try/catch preserves mount #1 even if mount #2 throws SSH_COMMAND_TIMEOUT.
    const squashLines = Array.from({ length: 26 }, (_, i) => `/dev/loop${i} 10000 10000 0 100% /snap/pkg${i}`);
    const hostileDf = [
      'Filesystem 1B-blocks Used Available Capacity Mounted on',
      ...squashLines,
      'rootfs 87958855680 67408715776 16034971648 81% /',
      '/dev/mapper/rootvg-root 87958855680 67408715776 16034971648 81% /',
      '/dev/sdb1 200000000000 156000000000 44000000000 78% /tpdata',
      '/dev/sdc1 100000000 90000000 10000000 90% /etc?evil;id',
      `/dev/sdd1 100000000 91000000 9000000 91% /${'a'.repeat(100)}`,
      '/dev/sde1 100000000 92000000 8000000 92% /data\\012evil',
    ].join('\n');
    const duTpdataCmd = buildDiskHotspotDuCommand('/tpdata');
    const advFx = createFixture(async (cmd) => {
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.uname) return okExec('Linux\n');
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.dfBytes) return okExec(hostileDf);
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.dfInodes) return okExec('Filesystem Inodes IUsed IFree IUse% Mounted on\n/dev/mapper/rootvg-root 1000 60 940 6% /\n');
      if (cmd === duRootCmd) return okExec('__DU_RC__=0\n67408715776\t/\n44238163968\t/var/log\n');
      if (cmd === duTpdataCmd) throw Object.assign(new Error('SSH_COMMAND_TIMEOUT'), { code: 'SSH_COMMAND_TIMEOUT' });
      return failExec();
    });
    const advRes = await createReadLinuxDiagnosticsTool(advFx).handler({ serverId: 401, sections: ['filesystems', 'disk_hotspots'] }, mkCtx());
    expect(advRes.success).toBe(true);
    // Neither /etc nor truncated /aaa... nor /data was ever passed to du; / was scanned once (not twice via rootfs)
    expect(advFx.executedCommands.filter(c => c.includes('du -x'))).toEqual([duRootCmd, duTpdataCmd]);
    expect(advRes.data).toMatchObject({
      disk_hotspots: {
        mounts: [
          { mount: '/', top_directories: [{ path: '/var/log', size_bytes: 44238163968 }], partial: false },
          { mount: '/tpdata', top_directories: null, partial: true, reason: 'SSH_COMMAND_TIMEOUT' },
        ],
        deleted_open_files: null,
      },
      degraded_sections: expect.arrayContaining([
        { section: 'disk_hotspots_mount_skipped', reason: 'UNSAFE_MOUNT_PATH' },
        { section: 'disk_hotspots_du', reason: 'SSH_COMMAND_TIMEOUT' },
        { section: 'disk_hotspots_deleted_files', reason: 'SSH_COMMAND_TIMEOUT' },
      ]),
    });

    // Non-root lsof (__LSOF_UID__=1001) surfaces LSOF_NON_ROOT_SCOPE; lsof rc>1 (e.g. 126) surfaces LSOF_FAILED
    const nonRootFx = createFixture(async (cmd) => {
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.uname) return okExec('Linux\n');
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.dfBytes) return okExec('Filesystem 1B-blocks Used Available Capacity Mounted on\n/dev/vda1 100000 50000 50000 50% /\n');
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.deletedOpenFiles) return okExec('__LSOF_UID__=1001\n');
      return failExec();
    });
    const nonRootRes = await createReadLinuxDiagnosticsTool(nonRootFx).handler({ serverId: 401, sections: ['disk_hotspots'] }, mkCtx());
    expect(nonRootRes.success).toBe(true);
    expect(nonRootRes.data).toMatchObject({
      disk_hotspots: { mounts: [], deleted_open_files: [], deleted_open_files_scope: 'self_only' },
      degraded_sections: [{ section: 'disk_hotspots_deleted_files_partial', reason: 'LSOF_NON_ROOT_SCOPE' }],
    });

    const lsofErrFx = createFixture(async (cmd) => {
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.uname) return okExec('Linux\n');
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.dfBytes) return okExec('Filesystem 1B-blocks Used Available Capacity Mounted on\n/dev/vda1 100000 50000 50000 50% /\n');
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.deletedOpenFiles) return failExec('permission denied', 126);
      return failExec();
    });
    const lsofErrRes = await createReadLinuxDiagnosticsTool(lsofErrFx).handler({ serverId: 401, sections: ['disk_hotspots'] }, mkCtx());
    expect(lsofErrRes.success).toBe(true);
    expect(lsofErrRes.data).toMatchObject({
      disk_hotspots: { mounts: [], deleted_open_files: null },
      degraded_sections: [{ section: 'disk_hotspots_deleted_files', reason: 'LSOF_FAILED' }],
    });

    // Remote timeout (exitCode 124) and missing lsof (exitCode 127) degrade honestly without killing healthy SSH pool connection
    const degFx = createFixture(async (cmd) => {
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.uname) return okExec('Linux\n');
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.dfBytes) return okExec('Filesystem 1B-blocks Used Available Capacity Mounted on\n/dev/vda1 100000 85000 15000 85% /\n');
      if (cmd === duRootCmd) return failExec('timed out', 124);
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.deletedOpenFiles) return failExec('lsof missing', 127);
      return failExec();
    });
    const degRes = await createReadLinuxDiagnosticsTool(degFx).handler({ serverId: 401, sections: ['disk_hotspots'] }, mkCtx());
    expect(degRes.success).toBe(true);
    expect(degFx.sshPool.releaseConnection).toHaveBeenCalledTimes(1);
    expect(degFx.sshPool.closeConnection).not.toHaveBeenCalled();
    expect(degRes.data).toMatchObject({
      disk_hotspots: {
        mounts: [{ mount: '/', top_directories: null, partial: true, reason: 'DU_TIMEOUT' }],
        deleted_open_files: null,
      },
      degraded_sections: [
        { section: 'disk_hotspots_du', reason: 'DU_TIMEOUT' },
        { section: 'disk_hotspots_deleted_files', reason: 'LSOF_UNAVAILABLE' },
      ],
    });
  });
});

describe('selectHertzBeatInvestigationProfileVersion (Linux servers)', () => {
  it('selects ops v6 for linux, ubuntu, and centos server alerts', () => {
    expect(selectHertzBeatInvestigationProfileVersion({ memberApps: new Set(['linux']) })).toBe(6);
    expect(selectHertzBeatInvestigationProfileVersion({ memberApps: new Set(['ubuntu']) })).toBe(6);
    expect(selectHertzBeatInvestigationProfileVersion({ memberApps: new Set(['centos']) })).toBe(6);
    expect(selectHertzBeatInvestigationProfileVersion({ memberApps: new Set(['mysql', 'linux']), primaryApp: 'mysql' })).toBe(6);
  });
});
