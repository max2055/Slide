import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../../../auth/actor-context.js';
import { serverDatabaseService } from '../../../server-database-service.js';
import { serverDiagnosticService } from '../../../server-diagnostic-service.js';
import sshSessionPool from '../../../ssh-session-pool.js';
import { createCronToolRegistry } from '../../../adapter/get-agent-engine.js';
import { decideToolPolicy } from '../../policy.js';
import { MAX_CHAT_RESULT_BYTES } from '../../tool-result-budget.js';
import {
  READONLY_SSH_PRESETS,
  buildReadonlySshCommand,
  collectServerDiagnosticsTool,
  executeSshReadonlyTool,
  sshReadonlyTools,
} from './ssh_readonly_tools.js';

const adminActor: ActorContext = {
  userId: 5,
  username: 'ops-admin',
  roles: ['admin'],
  permissions: ['*'],
  instanceScopes: {},
  sessionVersion: 1,
  requestId: 'req-ssh-ro',
};

const serverManager: ActorContext = {
  userId: 9,
  username: 'srv-ops',
  roles: ['operator'],
  permissions: ['servers:manage'],
  instanceScopes: {},
  sessionVersion: 1,
  requestId: 'req-srv-mgr',
};

const serverViewer: ActorContext = {
  userId: 10,
  username: 'srv-view',
  roles: ['viewer'],
  permissions: ['servers:view'],
  instanceScopes: {},
  sessionVersion: 1,
  requestId: 'req-srv-view',
};

describe('buildReadonlySshCommand allowlist & metacharacter defense', () => {
  it('generates deterministic, safe commands for all 9 presets without argv or arbitrary file exposure', () => {
    expect(buildReadonlySshCommand({ preset: 'uptime' })).toEqual({ ok: true, preset: 'uptime', command: 'LC_ALL=C LANG=C uptime', timeoutMs: 5000 });
    expect(buildReadonlySshCommand({ preset: 'uname' })).toEqual({ ok: true, preset: 'uname', command: 'LC_ALL=C LANG=C uname -a', timeoutMs: 5000 });
    expect(buildReadonlySshCommand({ preset: 'free' })).toEqual({ ok: true, preset: 'free', command: 'LC_ALL=C LANG=C free -m', timeoutMs: 5000 });
    expect(buildReadonlySshCommand({ preset: 'df' })).toEqual({ ok: true, preset: 'df', command: 'LC_ALL=C LANG=C df -hP', timeoutMs: 5000 });
    expect(buildReadonlySshCommand({ preset: 'vmstat' })).toEqual({ ok: true, preset: 'vmstat', command: 'LC_ALL=C LANG=C vmstat 1 2', timeoutMs: 5000 });

    const ss = buildReadonlySshCommand({ preset: 'ss_listen' });
    expect(ss).toEqual({ ok: true, preset: 'ss_listen', command: 'LC_ALL=C LANG=C ss -lntH', timeoutMs: 5000 });
    expect((ss as any).command).not.toContain('-p');

    const ps = buildReadonlySshCommand({ preset: 'ps_top', sort: 'mem', lines: 10 });
    expect(ps).toEqual({
      ok: true,
      preset: 'ps_top',
      command: 'LC_ALL=C LANG=C ps -eo pid=,comm=,pcpu=,pmem=,etime= --sort=-pmem | head -n 10',
      timeoutMs: 5000,
    });
    expect((ps as any).command).not.toMatch(/\b(args|cmd|eww)\b/);

    const sysctl = buildReadonlySshCommand({ preset: 'systemctl_status', unit: 'mysqld.service' });
    expect(sysctl).toEqual({
      ok: true,
      preset: 'systemctl_status',
      command: "LC_ALL=C LANG=C systemctl show --no-pager --property=Id,Description,LoadState,ActiveState,SubState,UnitFileState,MainPID,ExecMainStartTimestamp,Result,NRestarts -- 'mysqld.service'",
      timeoutMs: 5000,
    });
    expect((sysctl as any).command).not.toContain('systemctl status');

    // Default journalctl_tail enforces --priority=info so debug logs are excluded
    expect(buildReadonlySshCommand({ preset: 'journalctl_tail' })).toEqual({
      ok: true,
      preset: 'journalctl_tail',
      command: 'LC_ALL=C LANG=C journalctl --no-pager --quiet --since="-15 minutes" --lines=50 --priority=info',
      timeoutMs: 5000,
    });

    expect(buildReadonlySshCommand({
      preset: 'journalctl_tail',
      unit: 'nginx@prod.service',
      priority: 'err',
      since_minutes: 30,
      lines: 40,
      timeoutMs: 8000,
    })).toEqual({
      ok: true,
      preset: 'journalctl_tail',
      command: `LC_ALL=C LANG=C journalctl --no-pager --quiet --since="-30 minutes" --lines=40 --priority=err --unit='nginx@prod.service'`,
      timeoutMs: 8000,
    });

    expect(READONLY_SSH_PRESETS).toHaveLength(9);
  });

  it('rejects non-whitelisted presets, shell metacharacters, flag injection, and out-of-range bounds', () => {
    for (const badPreset of ['cat', 'env', 'find', 'sh', 'bash', 'ps_eww', 'rm', '']) {
      expect(buildReadonlySshCommand({ preset: badPreset }), badPreset)
        .toMatchObject({ ok: false, errorCode: 'SSH_PRESET_INVALID' });
    }

    const maliciousUnits = [
      'nginx; id',
      '$(whoami)',
      '`id`',
      'nginx | cat /etc/shadow',
      'nginx && rm -rf /',
      "nginx' || true",
      'nginx"test',
      'nginx\nid',
      '-f',
      '--root=/',
      '../etc/passwd',
      '1234',
      'system.slice',
      'user.slice',
      'init.scope',
      'boot.mount',
      '.',
      '@',
      'nginx service',
      '',
      'a'.repeat(129),
    ];
    for (const unit of maliciousUnits) {
      expect(buildReadonlySshCommand({ preset: 'systemctl_status', unit }), `systemctl:${unit}`)
        .toMatchObject({ ok: false, errorCode: 'SSH_UNIT_INVALID' });
      expect(buildReadonlySshCommand({ preset: 'journalctl_tail', unit }), `journalctl:${unit}`)
        .toMatchObject({ ok: false, errorCode: 'SSH_UNIT_INVALID' });
    }

    // Cross-preset & bounds rejections
    expect(buildReadonlySshCommand({ preset: 'uptime', unit: 'nginx' })).toMatchObject({ ok: false, errorCode: 'INVALID_ARGUMENTS' });
    expect(buildReadonlySshCommand({ preset: 'df', lines: 10 })).toMatchObject({ ok: false, errorCode: 'INVALID_ARGUMENTS' });
    expect(buildReadonlySshCommand({ preset: 'ps_top', lines: 31 })).toMatchObject({ ok: false, errorCode: 'INVALID_ARGUMENTS' });
    expect(buildReadonlySshCommand({ preset: 'journalctl_tail', lines: 101 })).toMatchObject({ ok: false, errorCode: 'INVALID_ARGUMENTS' });
    expect(buildReadonlySshCommand({ preset: 'journalctl_tail', since_minutes: 61 })).toMatchObject({ ok: false, errorCode: 'INVALID_ARGUMENTS' });
    expect(buildReadonlySshCommand({ preset: 'uptime', timeoutMs: 10_001 })).toMatchObject({ ok: false, errorCode: 'INVALID_ARGUMENTS' });
    expect(buildReadonlySshCommand({ preset: 'uptime', timeoutMs: 999 })).toMatchObject({ ok: false, errorCode: 'INVALID_ARGUMENTS' });
  });
});

describe('collect_server_diagnostics & execute_ssh_readonly handlers', () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it('rejects credentials, service actors, non-manage permissions, out-of-boundary servers, and Cron exposure', async () => {
    const serviceActor: ActorContext = { ...adminActor, principalKind: 'service' };
    const boundedActor: ActorContext = {
      ...serverManager,
      resourceBoundary: { instanceIds: [], serverIds: [1], networkDeviceIds: [] },
    };

    for (const tool of sshReadonlyTools) {
      const baseArgs = tool.name === 'execute_ssh_readonly' ? { serverId: 1, preset: 'uptime' } : { serverId: 1 };
      const outArgs = tool.name === 'execute_ssh_readonly' ? { serverId: 2, preset: 'uptime' } : { serverId: 2 };
      expect(await tool.handler({ ...baseArgs, credential_ref: 'ref-1' }, { actor: adminActor }), tool.name)
        .toMatchObject({ success: false, errorCode: 'PLAINTEXT_CREDENTIAL_DENIED' });
      expect(decideToolPolicy(serviceActor, tool, baseArgs), tool.name)
        .toMatchObject({ allow: false, reasonCode: 'SERVICE_ACTOR_DENIED' });
      expect(await tool.handler(baseArgs, { actor: serviceActor }), tool.name)
        .toMatchObject({ success: false, errorCode: 'SERVICE_ACTOR_DENIED' });
      expect(await tool.handler(baseArgs, { actor: serverViewer }), tool.name)
        .toMatchObject({ success: false, errorCode: 'RESOURCE_FORBIDDEN' });
      expect(await tool.handler(outArgs, { actor: boundedActor }), tool.name)
        .toMatchObject({ success: false, errorCode: 'RESOURCE_FORBIDDEN' });
    }

    const cron = await createCronToolRegistry({
      actor: adminActor,
      refreshActor: async () => adminActor,
    });
    expect(cron.toolNames).not.toContain('collect_server_diagnostics');
    expect(cron.toolNames).not.toContain('execute_ssh_readonly');
  });

  it('collects fixed server diagnostics and fits oversized outputs within 16 KiB', async () => {
    const now = new Date().toISOString();
    const makeSection = <T,>(items: T[]) => ({
      source: ['test'], collectedAt: now, expiresAt: now, validForMs: 300_000,
      quality: 'good' as const, truncated: false, items,
    });
    vi.spyOn(serverDiagnosticService, 'collectDiagnostics').mockResolvedValueOnce({
      schemaVersion: 1,
      serverId: 7,
      osType: 'rhel',
      collectedAt: now,
      expiresAt: now,
      validForMs: 300_000,
      quality: 'good',
      truncated: false,
      sections: {
        services: makeSection(Array.from({ length: 40 }, (_, i) => ({
          name: `svc-${i}.service`, loadState: 'loaded', activeState: 'active', subState: 'running', description: 'd'.repeat(180),
        }))),
        listeningPorts: makeSection([]),
        topProcesses: makeSection([]),
        systemLogs: makeSection(Array.from({ length: 40 }, (_, i) => ({
          timestamp: now, severity: 'warning', unit: 'nginx.service', identifier: 'nginx', message: `log-${i}-${'m'.repeat(300)}`,
        }))),
        interfaceErrors: makeSection([]),
      },
      serviceStatus: makeSection([]),
      listeningPorts: makeSection([]),
      topProcesses: makeSection([]),
      recentSystemLogs: makeSection([]),
      interfaceErrors: makeSection([]),
      gaps: [],
    });

    const res = await collectServerDiagnosticsTool.handler(
      { serverId: 7, maxRows: 40 },
      { actor: serverManager },
    );
    expect(res).toMatchObject({
      success: true,
      status: 'warning',
      data: { serverId: 7, osType: 'rhel', truncated: true, budgetTruncated: true },
    });
    expect(Buffer.byteLength(JSON.stringify(res, null, 2), 'utf8')).toBeLessThanOrEqual(MAX_CHAT_RESULT_BYTES);
  });

  it('runs allowlisted SSH commands via sshSessionPool, redacts secrets, caps output to 16 KiB, and manages pool lifecycle', async () => {
    const fakeClient = {} as any;
    const getServerSpy = vi.spyOn(serverDatabaseService, 'getServerById').mockResolvedValue({
      id: 7,
      host: '10.0.0.7',
      port: 22,
      os_type: 'rhel',
      credential_type: 'password',
      host_key_fingerprint: 'SHA256:testfp',
      ssh_trust_mode: 'strict',
    } as any);
    const pw = 'dummy-ssh';
    vi.spyOn(serverDatabaseService, 'getDecryptedCredentials').mockResolvedValue({
      username: 'ops',
      password: pw,
    });

    // Unsupported OS profile fails closed without connecting
    getServerSpy.mockResolvedValueOnce({ id: 7, host: '10.0.0.7', port: 22, os_type: 'windows' } as any);
    expect(await executeSshReadonlyTool.handler(
      { serverId: 7, preset: 'uptime' },
      { actor: serverManager },
    )).toMatchObject({ success: false, errorCode: 'HOST_OS_UNSUPPORTED' });

    const getConn = vi.spyOn(sshSessionPool, 'getConnection').mockResolvedValue(fakeClient);
    const releaseConn = vi.spyOn(sshSessionPool, 'releaseConnection').mockImplementation(() => {});
    const closeConn = vi.spyOn(sshSessionPool, 'closeConnection').mockImplementation(() => {});
    const execCmds = vi.spyOn(sshSessionPool, 'execCommands').mockResolvedValueOnce([
      {
        stdout: `Active: inactive (dead)\nAuthorization: Bearer top-secret-token\n${'line '.repeat(5000)}`,
        stderr: 'password=inline-secret',
        exitCode: 3,
        signal: null,
        truncated: false,
      },
    ]);

    const res = await executeSshReadonlyTool.handler(
      { serverId: 7, preset: 'systemctl_status', unit: 'nginx.service', timeoutMs: 4000 },
      { actor: serverManager },
    );

    expect(getConn).toHaveBeenCalledWith('10.0.0.7', 22, 'ops', 'password', pw, 'SHA256:testfp', 'strict');
    expect(execCmds).toHaveBeenCalledWith(
      fakeClient,
      ["LC_ALL=C LANG=C systemctl show --no-pager --property=Id,Description,LoadState,ActiveState,SubState,UnitFileState,MainPID,ExecMainStartTimestamp,Result,NRestarts -- 'nginx.service'"],
      { timeoutMs: 4000, maxOutputBytes: 32 * 1024 },
    );
    expect(releaseConn).toHaveBeenCalledWith(fakeClient);
    expect(closeConn).not.toHaveBeenCalled();
    expect(res).toMatchObject({
      success: true,
      status: 'warning',
      data: { serverId: 7, preset: 'systemctl_status', exitCode: 3, outputTruncated: true },
    });
    const serialized = JSON.stringify(res, null, 2);
    expect(serialized).not.toContain('top-secret-token');
    expect(serialized).not.toContain('inline-secret');
    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(MAX_CHAT_RESULT_BYTES);

    // Fatal SSH error closes connection instead of releasing it
    execCmds.mockRejectedValueOnce(new Error('SSH_COMMAND_TIMEOUT'));
    const failed = await executeSshReadonlyTool.handler(
      { serverId: 7, preset: 'uptime' },
      { actor: serverManager },
    );
    expect(failed).toMatchObject({ success: false, errorCode: 'SSH_COMMAND_TIMEOUT' });
    expect(closeConn).toHaveBeenCalledWith(fakeClient);
  });
});
