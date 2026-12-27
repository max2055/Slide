import { describe, expect, it, vi } from 'vitest';
import {
  expandDirectScanHosts,
  isBlockedDirectScanIp,
  parseMysqlHandshakeVersion,
  runDirectDatabaseScan,
} from './direct-database-scanner.js';
import { DatabaseNetworkScanService } from './database-network-scan-service.js';

describe('direct-database-scanner (Phase 2)', () => {
  it('expands /32, /30, rejects overly broad/misaligned CIDRs, and blocks loopback, cloud metadata, and multicast IPs', () => {
    expect(expandDirectScanHosts('10.17.104.64/32')).toEqual(['10.17.104.64']);
    expect(expandDirectScanHosts('10.17.104.64/30')).toEqual(['10.17.104.65', '10.17.104.66']);
    expect(expandDirectScanHosts('169.254.169.0/24')).toEqual([]);
    expect(expandDirectScanHosts('127.0.0.0/24')).toEqual([]);
    expect(expandDirectScanHosts('100.100.100.200/32')).toEqual([]);
    expect(expandDirectScanHosts('168.63.129.16/32')).toEqual([]);
    expect(expandDirectScanHosts('192.0.0.192/32')).toEqual([]);
    expect(() => expandDirectScanHosts('10.0.0.0/8')).toThrow('SCAN_CIDR_TOO_BROAD');
    expect(() => expandDirectScanHosts('10.0.0.5/24')).toThrow('SCAN_CIDR_INVALID');
    expect(isBlockedDirectScanIp((127 << 24) + 1)).toBe(true);
    expect(isBlockedDirectScanIp((169 << 24) + (254 << 16) + (169 << 8) + 254)).toBe(true);
    expect(isBlockedDirectScanIp((100 << 24) + (100 << 16) + (100 << 8) + 200)).toBe(true);
    expect(isBlockedDirectScanIp((168 << 24) + (63 << 16) + (129 << 8) + 16)).toBe(true);
    expect(isBlockedDirectScanIp((192 << 24) + 192)).toBe(true);
    expect(isBlockedDirectScanIp((224 << 24) + 1)).toBe(true);
    expect(isBlockedDirectScanIp((10 << 24) + 1)).toBe(false);
  });

  it('parses MySQL v10 initial handshake version safely and rejects malformed payloads', () => {
    const valid = Buffer.concat([
      Buffer.from([0x20, 0x00, 0x00, 0x00, 0x0a]),
      Buffer.from('8.4.3\0', 'ascii'),
      Buffer.from([0x01, 0x02, 0x03]),
    ]);
    expect(parseMysqlHandshakeVersion(valid)).toBe('8.4.3');

    const badControl = Buffer.concat([
      Buffer.from([0x20, 0x00, 0x00, 0x00, 0x0a]),
      Buffer.from('8.4.3;rm -rf\0', 'ascii'),
    ]);
    expect(parseMysqlHandshakeVersion(badControl)).toBeNull();
    expect(parseMysqlHandshakeVersion(Buffer.from([0x01, 0x02]))).toBeNull();
  });

  it('probes open endpoints with bounded concurrency and sorts deterministic results', async () => {
    const prober = vi.fn(async (host: string, port: number) => {
      if (host === '10.17.104.65' && port === 3306) {
        return { open: true, databaseType: 'mysql', protocolVerified: true, version: '8.4.3' };
      }
      if (host === '10.17.104.66' && port === 5432) {
        return { open: true, databaseType: 'postgresql', protocolVerified: true, version: null };
      }
      return { open: false, databaseType: 'unknown' };
    });

    const result = await runDirectDatabaseScan(
      { cidr: '10.17.104.64/30', profile: 'common_databases', ports: [3306, 5432] },
      { prober, concurrency: 4 },
    );

    expect(result).toMatchObject({
      scanMode: 'direct',
      status: 'completed',
      cidr: '10.17.104.64/30',
      hostsScanned: 2,
      hostsWithOpenPorts: 2,
      openPorts: 2,
      results: [
        { host: '10.17.104.65', port: 3306, databaseType: 'mysql', state: 'open', protocolVerified: true, version: '8.4.3' },
        { host: '10.17.104.66', port: 5432, databaseType: 'postgresql', state: 'open', protocolVerified: true },
      ],
    });
  });

  it('falls back to direct scan only when SLIDE_AGENT_DIRECT_SCAN_ALLOWED_CIDRS authorizes the target CIDR', async () => {
    const sandboxDisabled = { get: vi.fn().mockResolvedValue({ enabled: false, reasonCode: 'SANDBOX_DISABLED' }) };
    const sandboxUnused = {
      configured: vi.fn().mockReturnValue(false),
      status: vi.fn(),
      scanDatabaseEndpoints: vi.fn(),
    };
    const execDisabled = { get: vi.fn().mockResolvedValue({ restrictedNetworkEnabled: false, reasonCode: 'EXECUTION_CONFIG_READY' }) };
    const directProber = vi.fn(async (host: string, port: number) => (
      host === '10.17.104.64' && port === 3306
        ? { open: true, databaseType: 'mysql', protocolVerified: true, version: '8.4.2' }
        : { open: false, databaseType: 'unknown' }
    ));

    const service = new DatabaseNetworkScanService(sandboxDisabled, sandboxUnused, execDisabled, {
      directProber,
      envProvider: () => ({ SLIDE_AGENT_DIRECT_SCAN_ALLOWED_CIDRS: '10.17.104.0/24' }),
    });

    const allowed = await service.scan({ cidr: '10.17.104.64/32', profile: 'common_databases' });
    expect(allowed).toMatchObject({
      success: true,
      data: {
        scanMode: 'direct',
        openPorts: 1,
        results: [{ host: '10.17.104.64', port: 3306, databaseType: 'mysql', version: '8.4.2' }],
      },
    });

    const denied = await service.scan({ cidr: '10.99.0.0/24', profile: 'common_databases' });
    expect(denied).toMatchObject({ success: false, errorCode: 'SCAN_CIDR_DENIED' });
  });

  it('never downgrades to direct scan when sandbox is enabled but restricted network is disabled or sandbox security check fails', async () => {
    const directProber = vi.fn().mockResolvedValue({ open: true, databaseType: 'mysql' });
    const sandboxEnabled = { get: vi.fn().mockResolvedValue({ enabled: true, reasonCode: 'SANDBOX_ENABLED' }) };
    const sandboxReady = {
      configured: vi.fn().mockReturnValue(true),
      status: vi.fn().mockResolvedValue({ status: 'ok', daemon: { reachable: true, rootless: false }, policy: { network: 'restricted' } }),
      scanDatabaseEndpoints: vi.fn(),
    };
    const netDisabled = { get: vi.fn().mockResolvedValue({ restrictedNetworkEnabled: false, reasonCode: 'EXECUTION_CONFIG_READY' }) };
    const netEnabled = { get: vi.fn().mockResolvedValue({ restrictedNetworkEnabled: true, reasonCode: 'EXECUTION_CONFIG_READY' }) };
    const envOpt = { directProber, allowedCidrs: ['10.17.104.0/24'], envProvider: () => ({ SLIDE_AGENT_DIRECT_SCAN_ALLOWED_CIDRS: '10.17.104.0/24' }) };

    const killed = await new DatabaseNetworkScanService(sandboxEnabled, sandboxReady, netDisabled, envOpt).scan({ cidr: '10.17.104.64/32', profile: 'common_databases' });
    expect(killed).toMatchObject({ success: false, errorCode: 'SANDBOX_NETWORK_DISABLED' });

    const notRootless = await new DatabaseNetworkScanService(sandboxEnabled, sandboxReady, netEnabled, envOpt).scan({ cidr: '10.17.104.64/32', profile: 'common_databases' });
    expect(notRootless).toMatchObject({ success: false, errorCode: 'SANDBOX_NETWORK_NOT_READY' });
    expect(directProber).not.toHaveBeenCalled();
  });

  it('stops probing early when AbortSignal is aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    const prober = vi.fn().mockResolvedValue({ open: true, databaseType: 'mysql' });
    const res = await runDirectDatabaseScan(
      { cidr: '10.17.104.64/30', profile: 'common_databases', ports: [3306] },
      { prober, signal: ac.signal },
    );
    expect(prober).not.toHaveBeenCalled();
    expect(res.outputTruncated).toBe(true);
  });

  it('supports DB-configured directScanAllowedCidrs, databases_and_ssh profile, custom ports, and vmIsolated sandbox daemon', async () => {
    const sandboxDisabled = { get: vi.fn().mockResolvedValue({ enabled: false, reasonCode: 'SANDBOX_DISABLED' }) };
    const sandboxUnused = { configured: vi.fn().mockReturnValue(false), status: vi.fn(), scanDatabaseEndpoints: vi.fn() };
    const execWithCidrs = {
      get: vi.fn().mockResolvedValue({
        restrictedNetworkEnabled: false,
        directScanAllowedCidrs: ['10.17.104.0/24'],
        reasonCode: 'EXECUTION_CONFIG_READY',
      }),
    };
    const directProber = vi.fn(async (host: string, port: number) => (
      host === '10.17.104.64' && (port === 22 || port === 3307)
        ? { open: true, databaseType: port === 22 ? 'ssh' : 'unknown', protocolVerified: port === 22, version: port === 22 ? 'OpenSSH_9.6' : null }
        : { open: false, databaseType: 'unknown' }
    ));

    const svc = new DatabaseNetworkScanService(sandboxDisabled, sandboxUnused, execWithCidrs, {
      directProber,
      envProvider: () => ({}),
    });
    const res = await svc.scan({ cidr: '10.17.104.64/32', profile: 'databases_and_ssh', ports: [3307] });
    expect(res).toMatchObject({
      success: true,
      data: {
        scanMode: 'direct',
        profile: 'databases_and_ssh',
        openPorts: 2,
        results: [
          { host: '10.17.104.64', port: 22, databaseType: 'ssh', protocolVerified: true, version: 'OpenSSH_9.6' },
          { host: '10.17.104.64', port: 3307, databaseType: 'unknown' },
        ],
      },
    });

    const sandboxEnabled = { get: vi.fn().mockResolvedValue({ enabled: true, reasonCode: 'SANDBOX_ENABLED' }) };
    const sandboxVm = {
      configured: vi.fn().mockReturnValue(true),
      status: vi.fn().mockResolvedValue({ status: 'ok', daemon: { reachable: true, rootless: false, vmIsolated: true }, policy: { network: 'restricted' } }),
      scanDatabaseEndpoints: vi.fn().mockResolvedValue({ jobId: 'job-vm-1', exitCode: 0, timedOut: false, outputTruncated: false, stdout: 'Host: 10.17.104.64 ()\tPorts: 22/open/tcp//ssh///\n', stderr: '' }),
    };
    const netEnabled = { get: vi.fn().mockResolvedValue({ restrictedNetworkEnabled: true, reasonCode: 'EXECUTION_CONFIG_READY' }) };
    const vmRes = await new DatabaseNetworkScanService(sandboxEnabled, sandboxVm, netEnabled).scan({ cidr: '10.17.104.64/32', profile: 'databases_and_ssh' });
    expect(vmRes).toMatchObject({
      success: true,
      data: { scanMode: 'sandbox', openPorts: 1, results: [{ host: '10.17.104.64', port: 22, databaseType: 'ssh', state: 'open' }] },
    });
  });
});
