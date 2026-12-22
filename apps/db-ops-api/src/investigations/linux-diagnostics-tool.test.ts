import { randomBytes } from 'node:crypto';
import type { Client } from 'ssh2';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../auth/actor-context.js';
import { actorContextService } from '../auth/actor-context.js';
import { CredentialRotationRequiredError } from '../credential-rotation.js';
import { selectHertzBeatInvestigationProfileVersion } from '../monitoring/hertzbeat/events-investigations.js';
import type { DecryptedCredentials, ServerRow } from '../server-database-service.js';
import type { ExecCommandResult } from '../ssh-session-pool.js';
import type { ToolExecutionContext } from '../tools/types.js';
import {
  createReadLinuxDiagnosticsTool,
  LINUX_DIAGNOSTIC_COMMANDS,
  parseLinuxFilesystems,
  parseLinuxInterfaceErrors,
  parseLinuxListeningPorts,
  parseLinuxOverview,
  parseLinuxRecentWarnings,
  parseLinuxServices,
  parseLinuxTopProcesses,
  type LinuxDiagnosticsServerStoreLike,
  type LinuxDiagnosticsSshPoolLike,
} from './linux-diagnostics-tool.js';

function makeActor(overrides: Partial<ActorContext> = {}): ActorContext {
  return {
    userId: 61,
    username: 'sre-linux',
    roles: ['operator'],
    requestId: 'req-linux-1248',
    principalKind: 'user',
    sessionVersion: 1,
    permissions: ['servers:view', 'servers:manage'],
    instanceScopes: {},
    resourceBoundary: {
      instanceIds: [],
      serverIds: [401],
      networkDeviceIds: [],
    },
    ...overrides,
  };
}

function makeContext(overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  return {
    sessionId: 'sess-1248',
    investigationId: 'inv-1248',
    actor: makeActor(),
    policyDecision: { allow: true, reasonCode: 'ALLOW' } as ToolExecutionContext['policyDecision'],
    ...overrides,
  };
}

function makeServer(overrides: Partial<ServerRow> = {}): ServerRow {
  return {
    id: 401,
    host: '10.40.0.21',
    port: 22,
    label: 'app-node-01',
    os_type: 'centos',
    credential_type: 'key',
    credential_encrypted: 'encrypted-blob',
    host_key_fingerprint: 'SHA256:abcdef1234567890',
    ssh_trust_mode: 'pinned',
    status: 'online',
    last_check_at: null,
    collection_enabled: 1,
    created_at: new Date(),
    updated_at: new Date(),
    ...overrides,
  };
}

function okExec(stdout: string, truncated = false): ExecCommandResult {
  return { stdout, stderr: '', exitCode: 0, signal: null, truncated };
}

function failExec(stderr = 'command failed', exitCode = 1): ExecCommandResult {
  return { stdout: '', stderr, exitCode, signal: null, truncated: false };
}

describe('LINUX_DIAGNOSTIC_COMMANDS security invariants', () => {
  it('enforces zero argv/cmdline exposure, no ss -p, no systemctl status, no raw /var/log reads, and preserves upstream exit codes before head', () => {
    const all = Object.values(LINUX_DIAGNOSTIC_COMMANDS);
    for (const cmd of all) {
      expect(cmd).not.toMatch(/ps\s+.*(?:args|cmdline|eww|aux)/i);
      expect(cmd).not.toMatch(/ss\s+-[a-z]*p/i);
      expect(cmd).not.toMatch(/systemctl\s+status/i);
      expect(cmd).not.toContain('/var/log');
      expect(cmd).not.toMatch(/\benv\b|\bprintenv\b/);
    }
    // Piped head commands must propagate upstream command exit status via POSIX sh `|| exit $?`
    expect(LINUX_DIAGNOSTIC_COMMANDS.servicesFailed).toContain('|| exit $?');
    expect(LINUX_DIAGNOSTIC_COMMANDS.servicesRunning).toContain('|| exit $?');
    expect(LINUX_DIAGNOSTIC_COMMANDS.topProcesses).toContain('|| exit $?');
  });
});

describe('Linux diagnostic parsers', () => {
  it('parses overview, services (abnormal first + bullet prefix), ports, top processes (with spaces in comm), filesystems, 64-bit net counters, and scrubbed journal warnings', () => {
    const secret = `ssh_${randomBytes(6).toString('hex')}`;

    const overview = parseLinuxOverview(
      ' 14:22:01 up 12 days,  3:14,  1 user,  load average: 1.25, 0.90, 0.72\n',
      [
        '              total        used        free      shared  buff/cache   available',
        'Mem:          16000        6400        3200         200        6400        9100',
        'Swap:          2048         128        1920',
      ].join('\n'),
      '1.25 0.90 0.72 3/512 98765\n',
    );
    expect(overview).toMatchObject({
      load_1m: 1.25,
      load_5m: 0.9,
      load_15m: 0.72,
      running_tasks: 3,
      total_tasks: 512,
      memory_total_mb: 16000,
      memory_used_mb: 6400,
      memory_available_mb: 9100,
      swap_total_mb: 2048,
      swap_used_mb: 128,
    });

    // Legacy procps-ng <= 3.3.9 header has `cached` in col 6 instead of `available` -> must NOT misreport as available
    const legacyOverview = parseLinuxOverview(
      ' 14:22:01 up 1 day, load average: 0.10, 0.10, 0.10\n',
      [
        '             total       used       free     shared    buffers     cached',
        'Mem:         16000       6400       3200        200        500       5900',
      ].join('\n'),
      '0.10 0.10 0.10 1/100 123\n',
    );
    expect(legacyOverview.memory_total_mb).toBe(16000);
    expect(legacyOverview.memory_available_mb).toBeNull();

    const services = parseLinuxServices(
      `● nginx.service loaded failed failed A high performance web server token=${secret}\n`,
      'sshd.service loaded active running OpenSSH Daemon\nnginx.service loaded failed failed dup\n',
    );
    expect(services.items).toHaveLength(2);
    expect(services.items[0]).toMatchObject({ name: 'nginx.service', active_state: 'failed', sub_state: 'failed' });
    expect(services.items[0]!.description).not.toContain(secret);
    expect(services.items[1]).toMatchObject({ name: 'sshd.service', active_state: 'active' });

    const ports = parseLinuxListeningPorts([
      'tcp LISTEN 0 4096 [::]:3306 [::]:*',
      'tcp LISTEN 0 128 0.0.0.0:22 0.0.0.0:*',
      'tcp LISTEN 0 128 0.0.0.0:22 0.0.0.0:*',
      'udp UNCONN 0 0 127.0.0.53%lo:53 0.0.0.0:*',
      // Local port wildcard with numeric peer port must NOT be misparsed from peer column
      'udp UNCONN 0 0 0.0.0.0:* 10.0.0.1:514',
    ].join('\n'));
    expect(ports.items).toEqual([
      { protocol: 'tcp', address: '0.0.0.0', port: 22 },
      { protocol: 'udp', address: '127.0.0.53%lo', port: 53 },
      { protocol: 'tcp', address: '::', port: 3306 },
    ]);

    const procs = parseLinuxTopProcesses([
      '  102 Web Content  45.2  8.1  02:14:09',
      '  204 mysqld       31.0 24.5 12-03:11:02',
    ].join('\n'));
    expect(procs.items).toEqual([
      { pid: 102, comm: 'Web Content', cpu_percent: 45.2, mem_percent: 8.1, elapsed: '02:14:09' },
      { pid: 204, comm: 'mysqld', cpu_percent: 31, mem_percent: 24.5, elapsed: '12-03:11:02' },
    ]);

    const filesystems = parseLinuxFilesystems(
      [
        'Filesystem 1B-blocks Used Available Capacity Mounted on',
        '/dev/sda1 100000000 50000000 50000000 50% /',
        '/dev/sdb1 200000000 184000000 16000000 92% /var/lib/mysql',
      ].join('\n'),
      [
        'Filesystem Inodes IUsed IFree IUse% Mounted on',
        '/dev/sda1 10000 1000 9000 10% /',
        '/dev/sdb1 20000 16000 4000 80% /var/lib/mysql',
      ].join('\n'),
    );
    expect(filesystems.items[0]).toMatchObject({ mount: '/var/lib/mysql', usage_percent: 92, inode_usage_percent: 80 });
    expect(filesystems.items[1]).toMatchObject({ mount: '/', usage_percent: 50, inode_usage_percent: 10 });

    const net = parseLinuxInterfaceErrors([
      'Inter-|   Receive                                                |  Transmit',
      ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
      '    lo: 1000 10 0 0 0 0 0 0 1000 10 0 0 0 0 0 0',
      '  eth0: 9007199254740999 999 42 5 0 0 0 0 8000000 500 3 1 0 0 0 0',
    ].join('\n'));
    expect(net.items[0]).toMatchObject({
      interface: 'eth0',
      rx_bytes: '9007199254740999',
      rx_errors: 42,
      rx_drops: 5,
      tx_errors: 3,
      tx_drops: 1,
    });

    const warnings = parseLinuxRecentWarnings([
      ...Array.from({ length: 22 }, (_, i) => JSON.stringify({
        __REALTIME_TIMESTAMP: String(1766380800000000 + i * 1_000_000),
        PRIORITY: '3',
        _SYSTEMD_UNIT: 'app.service',
        SYSLOG_IDENTIFIER: 'app',
        MESSAGE: i === 21
          ? ['latest auth failed Bearer ', secret, ' https://ops:', secret, '@db.internal/x'].join('')
          : `older warning #${i}`,
      })),
    ].join('\n'));
    expect(warnings.items).toHaveLength(20);
    expect(warnings.truncated).toBe(true);
    // Must retain the 20 MOST RECENT entries (dropping #0 and #1, keeping #21)
    expect(warnings.items[0]!.message).toBe('older warning #2');
    expect(warnings.items[19]!.severity).toBe('error');
    expect(warnings.items[19]!.message).toContain('latest auth failed');
    expect(warnings.items[19]!.message).not.toContain(secret);
  });
});

describe('read_linux_diagnostics tool handler', () => {
  const secretKey = `priv-key-${randomBytes(8).toString('hex')}`;
  const leakedLogSecret = `jwt-${randomBytes(6).toString('hex')}`;

  function createFixture(
    execImpl: (command: string) => Promise<ExecCommandResult>,
    serverOverrides: Partial<ServerRow> = {},
  ) {
    const fakeClient = {} as Client;
    const executedCommands: string[] = [];
    const sshPool: LinuxDiagnosticsSshPoolLike = {
      getConnection: vi.fn(async () => fakeClient),
      execCommands: vi.fn(async (_client, commands) => {
        const out: ExecCommandResult[] = [];
        for (const cmd of commands) {
          executedCommands.push(cmd);
          out.push(await execImpl(cmd));
        }
        return out;
      }),
      releaseConnection: vi.fn(),
      closeConnection: vi.fn(),
    };
    const serverStore: LinuxDiagnosticsServerStoreLike = {
      getServerById: vi.fn(async () => makeServer(serverOverrides)),
      getDecryptedCredentials: vi.fn(async () => ({
        username: 'slide-ro',
        privateKey: secretKey,
      })),
    };
    const authorizeTarget = vi.fn(async () => ({ hostname: '10.40.0.21', address: '10.40.0.21', port: 22 }));
    return { sshPool, serverStore, authorizeTarget, executedCommands, fakeClient };
  }

  beforeEach(() => {
    vi.spyOn(actorContextService, 'revalidateActor').mockImplementation(async (actor) => actor);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('collects all requested sections read-only via sshPool, releases healthy connection, and redacts secrets', async () => {
    const { sshPool, serverStore, authorizeTarget, executedCommands } = createFixture(async (cmd) => {
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.uname) return okExec('Linux\n');
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.uptime) return okExec(' 14:22:01 up 5 days, load average: 0.40, 0.30, 0.25\n');
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.free) return okExec('Mem: 8192 2048 4096 100 2048 5900\nSwap: 1024 0 1024\n');
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.loadavg) return okExec('0.40 0.30 0.25 1/128 999\n');
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.servicesFailed) return okExec('● redis.service loaded failed failed Redis Server\n');
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.servicesRunning) return okExec('sshd.service loaded active running OpenSSH\n');
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.listeningPorts) return okExec('tcp LISTEN 0 128 0.0.0.0:22 0.0.0.0:*\n');
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.topProcesses) return okExec('  120 java 88.5 34.2 04:12:00\n');
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.dfBytes) return okExec('Filesystem 1B-blocks Used Available Capacity Mounted on\n/dev/vda1 100000 85000 15000 85% /\n');
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.dfInodes) return okExec('Filesystem Inodes IUsed IFree IUse% Mounted on\n/dev/vda1 1000 200 800 20% /\n');
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.netDev) return okExec('Inter-|\n face |\n eth0: 1000 10 2 1 0 0 0 0 2000 20 0 0 0 0 0 0\n');
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.recentWarnings) {
        return okExec(JSON.stringify({
          __REALTIME_TIMESTAMP: '1766380800000000',
          PRIORITY: '4',
          _SYSTEMD_UNIT: 'redis.service',
          SYSLOG_IDENTIFIER: 'redis',
          MESSAGE: ['auth error pass', 'word=', leakedLogSecret].join(''),
        }));
      }
      return failExec();
    });

    const tool = createReadLinuxDiagnosticsTool({ sshPool, serverStore, authorizeTarget });
    const res = await tool.handler({
      serverId: 401,
      sections: ['overview', 'services', 'listening_ports', 'top_processes', 'filesystems', 'interface_errors', 'recent_warnings'],
    }, makeContext());

    expect(res.success).toBe(true);
    expect(sshPool.releaseConnection).toHaveBeenCalledTimes(1);
    expect(sshPool.closeConnection).not.toHaveBeenCalled();
    expect(executedCommands[0]).toBe(LINUX_DIAGNOSTIC_COMMANDS.uname);

    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain(secretKey);
    expect(serialized).not.toContain(leakedLogSecret);
    expect(res.data).toMatchObject({
      serverId: 401,
      os_type: 'centos',
      source: 'ssh_direct',
      truncated: false,
      overview: { load_1m: 0.4, memory_total_mb: 8192 },
      services: [{ name: 'redis.service', active_state: 'failed' }, { name: 'sshd.service', active_state: 'active' }],
      listening_ports: [{ protocol: 'tcp', address: '0.0.0.0', port: 22 }],
      top_processes: [{ pid: 120, comm: 'java', cpu_percent: 88.5 }],
      filesystems: [{ mount: '/', usage_percent: 85, inode_usage_percent: 20 }],
      interface_errors: {
        counter_semantics: 'cumulative_snapshot_not_rate',
        items: [{ interface: 'eth0', rx_errors: 2, rx_drops: 1 }],
      },
      recent_warnings: [{ unit: 'redis.service', severity: 'warning' }],
    });
  });

  it('records degraded_sections honestly on full failure, partial services failure, and empty/unparseable top_processes (review #1248)', async () => {
    const { sshPool, serverStore, authorizeTarget } = createFixture(async (cmd) => {
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.uname) return okExec('Linux\n');
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.dfBytes) return okExec('Filesystem 1B-blocks Used Available Capacity Mounted on\n/dev/vda1 100000 50000 50000 50% /\n');
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.topProcesses) return okExec('');
      return failExec('not found', 127);
    });

    const tool = createReadLinuxDiagnosticsTool({ sshPool, serverStore, authorizeTarget });
    const res = await tool.handler({
      serverId: 401,
      sections: ['services', 'top_processes', 'filesystems', 'recent_warnings'],
    }, makeContext());

    expect(res.success).toBe(true);
    expect(res.data).toMatchObject({
      services: null,
      top_processes: null,
      filesystems: [{ mount: '/', usage_percent: 50, inode_usage_percent: null }],
      recent_warnings: null,
      degraded_sections: [
        { section: 'services', reason: 'SYSTEMD_UNAVAILABLE' },
        { section: 'top_processes', reason: 'PS_PARSE_FAILED' },
        { section: 'filesystems_inodes', reason: 'DF_INODES_UNAVAILABLE' },
        { section: 'recent_warnings', reason: 'JOURNALCTL_UNAVAILABLE' },
      ],
    });

    // Partial services failure: servicesFailed fails while servicesRunning succeeds -> must record services_abnormal
    const partialAbnormal = createFixture(async (cmd) => {
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.uname) return okExec('Linux\n');
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.servicesFailed) return failExec('dbus error', 1);
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.servicesRunning) return okExec('sshd.service loaded active running OpenSSH\n');
      return failExec();
    });
    const partialAbnormalRes = await createReadLinuxDiagnosticsTool(partialAbnormal).handler(
      { serverId: 401, sections: ['services'] },
      makeContext(),
    );
    expect(partialAbnormalRes.success).toBe(true);
    expect(partialAbnormalRes.data).toMatchObject({
      services: [{ name: 'sshd.service', active_state: 'active' }],
      degraded_sections: [{ section: 'services_abnormal', reason: 'SYSTEMD_SUBCOMMAND_FAILED' }],
    });

    // Partial services failure: servicesRunning fails while servicesFailed succeeds -> must record services_running
    const partialRunning = createFixture(async (cmd) => {
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.uname) return okExec('Linux\n');
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.servicesFailed) return okExec('● nginx.service loaded failed failed Nginx\n');
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.servicesRunning) return failExec('dbus error', 1);
      return failExec();
    });
    const partialRunningRes = await createReadLinuxDiagnosticsTool(partialRunning).handler(
      { serverId: 401, sections: ['services'] },
      makeContext(),
    );
    expect(partialRunningRes.success).toBe(true);
    expect(partialRunningRes.data).toMatchObject({
      services: [{ name: 'nginx.service', active_state: 'failed' }],
      degraded_sections: [{ section: 'services_running', reason: 'SYSTEMD_SUBCOMMAND_FAILED' }],
    });
  });

  it('closes SSH connection on fatal timeout, skips remaining sections, and closes late connections on abort', async () => {
    const { sshPool, serverStore, authorizeTarget } = createFixture(async (cmd) => {
      if (cmd === LINUX_DIAGNOSTIC_COMMANDS.uname) return okExec('Linux\n');
      throw Object.assign(new Error('SSH_COMMAND_TIMEOUT'), { code: 'SSH_COMMAND_TIMEOUT' });
    });

    const tool = createReadLinuxDiagnosticsTool({ sshPool, serverStore, authorizeTarget });
    const res = await tool.handler({
      serverId: 401,
      sections: ['top_processes', 'filesystems', 'interface_errors'],
    }, makeContext());

    expect(res.success).toBe(true);
    expect(sshPool.closeConnection).toHaveBeenCalledTimes(1);
    expect(sshPool.releaseConnection).not.toHaveBeenCalled();
    expect(res.data).toMatchObject({
      top_processes: null,
      filesystems: null,
      interface_errors: null,
      degraded_sections: [
        { section: 'top_processes', reason: 'SSH_COMMAND_TIMEOUT' },
        { section: 'filesystems', reason: 'SSH_COMMAND_TIMEOUT' },
        { section: 'interface_errors', reason: 'SSH_COMMAND_TIMEOUT' },
      ],
    });

    // Late connect after abort must close the late client without leaking
    let resolveLate!: (c: Client) => void;
    const lateClient = { id: 'late' } as unknown as Client;
    const abortPool: LinuxDiagnosticsSshPoolLike = {
      getConnection: vi.fn(() => new Promise<Client>((resolve) => { resolveLate = resolve; })),
      execCommands: vi.fn(),
      releaseConnection: vi.fn(),
      closeConnection: vi.fn(),
    };
    const abortTool = createReadLinuxDiagnosticsTool({ sshPool: abortPool, serverStore, authorizeTarget, connectTimeoutMs: 5_000 });
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('INVESTIGATION_CANCELLED')), 20);
    const abortRes = await abortTool.handler({ serverId: 401 }, makeContext({ signal: controller.signal }));
    expect(abortRes).toMatchObject({ success: false, errorCode: 'LINUX_INVESTIGATION_UNAVAILABLE' });
    resolveLate(lateClient);
    await new Promise(r => setTimeout(r, 20));
    expect(abortPool.closeConnection).toHaveBeenCalledWith(lateClient);
  });

  it('rejects non-Linux uname kernel, unsupported os_type, and credential rotation errors fail-closed', async () => {
    const { sshPool, serverStore, authorizeTarget } = createFixture(async () => okExec('Darwin\n'));
    const tool = createReadLinuxDiagnosticsTool({ sshPool, serverStore, authorizeTarget });
    expect(await tool.handler({ serverId: 401 }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'HOST_OS_UNSUPPORTED' });

    const unsupported = createFixture(async () => okExec('Linux\n'), { os_type: 'Other' });
    expect(await createReadLinuxDiagnosticsTool(unsupported).handler({ serverId: 401 }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'HOST_OS_UNSUPPORTED' });

    const rotation = createFixture(async () => okExec('Linux\n'));
    (rotation.serverStore.getDecryptedCredentials as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new CredentialRotationRequiredError(),
    );
    expect(await createReadLinuxDiagnosticsTool(rotation).handler({ serverId: 401 }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'CREDENTIAL_ROTATION_REQUIRED' });
  });

  it('fails closed on viewer (servers:view only), service actor, out-of-boundary serverId, unknown args, plaintext creds, bad sections, SSRF, TOCTOU drift, and post-SSH revocation', async () => {
    const { sshPool, serverStore, authorizeTarget } = createFixture(async () => okExec('Linux\n'));
    const tool = createReadLinuxDiagnosticsTool({ sshPool, serverStore, authorizeTarget });

    // Viewer with servers:view only MUST be denied (user-confirmed boundary #2: requires servers:manage)
    expect(await tool.handler({ serverId: 401 }, makeContext({ actor: makeActor({ permissions: ['servers:view'] }) })))
      .toMatchObject({ success: false, errorCode: 'LINUX_INVESTIGATION_FORBIDDEN' });

    // Even username='admin' without servers:manage permission must fail closed (no username shortcut)
    expect(await tool.handler({ serverId: 401 }, makeContext({ actor: makeActor({ username: 'admin', roles: ['admin'], permissions: ['servers:view'] }) })))
      .toMatchObject({ success: false, errorCode: 'LINUX_INVESTIGATION_FORBIDDEN' });

    // Service actor denied
    expect(await tool.handler({ serverId: 401 }, makeContext({ actor: makeActor({ principalKind: 'service' }) })))
      .toMatchObject({ success: false, errorCode: 'LINUX_INVESTIGATION_FORBIDDEN' });

    // Out-of-boundary serverId denied
    expect(await tool.handler({ serverId: 999 }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'LINUX_INVESTIGATION_FORBIDDEN' });

    // Unknown / command injection args denied
    expect(await tool.handler({ serverId: 401, command: 'cat /etc/shadow' }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'LINUX_INVESTIGATION_FORBIDDEN' });

    // Invalid or duplicate sections denied
    expect(await tool.handler({ serverId: 401, sections: [] }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'LINUX_INVESTIGATION_FORBIDDEN' });
    expect(await tool.handler({ serverId: 401, sections: ['overview', 'overview'] }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'LINUX_INVESTIGATION_FORBIDDEN' });
    expect(await tool.handler({ serverId: 401, sections: ['shell'] }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'LINUX_INVESTIGATION_FORBIDDEN' });

    // Plaintext credential & credential_ref rejected
    expect(await tool.handler({ serverId: 401, password: secretKey }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'PLAINTEXT_CREDENTIAL_DENIED' });
    expect(await tool.handler({ serverId: 401, credential_ref: 'ref-1' }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'PLAINTEXT_CREDENTIAL_DENIED' });

    // SSRF / target policy rejection
    (authorizeTarget as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('SERVER_TARGET_DENIED'));
    expect(await tool.handler({ serverId: 401 }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'LINUX_TARGET_DENIED' });

    // TOCTOU server host drift between first read and connect read
    (serverStore.getServerById as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(makeServer({ host: '10.40.0.21' }))
      .mockResolvedValueOnce(makeServer({ host: '10.40.0.99' }));
    expect(await tool.handler({ serverId: 401 }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'LINUX_INVESTIGATION_FORBIDDEN' });

    // Post-SSH actor revocation denied
    const actor = makeActor();
    vi.spyOn(actorContextService, 'revalidateActor')
      .mockResolvedValueOnce(actor)
      .mockResolvedValueOnce(actor)
      .mockResolvedValueOnce({ ...actor, permissions: ['servers:view'] });
    expect(await tool.handler({ serverId: 401, sections: ['top_processes'] }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'LINUX_INVESTIGATION_FORBIDDEN' });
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
