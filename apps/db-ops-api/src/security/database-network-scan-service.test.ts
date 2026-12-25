import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatabaseNetworkScanService, databaseNetworkScanService } from './database-network-scan-service.js';
import { agentSandboxConfigService } from './agent-sandbox-config-service.js';
import { agentExecutionConfigService } from './agent-execution-config-service.js';
import { sandboxClient } from './sandbox-client.js';

const scanReq = { cidr: '10.17.12.0/24', profile: 'common_databases' as const };
const sandbox = (overrides: Record<string, unknown> = {}) => ({
  configured: vi.fn().mockReturnValue(true),
  status: vi.fn().mockResolvedValue({ status: 'ok', daemon: { reachable: true, rootless: true }, policy: { network: 'restricted' } }),
  scanDatabaseEndpoints: vi.fn().mockResolvedValue({ jobId: 'scan-1', exitCode: 0, timedOut: false, outputTruncated: false, stdout: 'Starting Nmap\nHost: 10.17.12.21 ()\tPorts: 3306/open/tcp//mysql///\n', stderr: '' }),
  ...overrides,
});
const enabled = () => ({ get: vi.fn().mockResolvedValue({ enabled: true, reasonCode: 'SANDBOX_ENABLED' }) });
const netEnabled = () => ({ get: vi.fn().mockResolvedValue({ restrictedNetworkEnabled: true, reasonCode: 'EXECUTION_CONFIG_READY' }) });

describe('DatabaseNetworkScanService', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it.each(['ready', 'sandbox_disabled', 'network_disabled', 'unavailable', 'not_ready'] as const)('preserves the production singleton sandbox constraints: %s', async state => {
    vi.stubEnv('NODE_ENV', 'production');
    const config = vi.spyOn(agentSandboxConfigService, 'get').mockResolvedValue({ enabled: state !== 'sandbox_disabled', reasonCode: 'SANDBOX_DISABLED' } as any);
    const execution = vi.spyOn(agentExecutionConfigService, 'get').mockResolvedValue({ restrictedNetworkEnabled: state !== 'network_disabled', reasonCode: 'EXECUTION_CONFIG_READY' } as any);
    vi.spyOn(sandboxClient, 'configured').mockReturnValue(state !== 'unavailable');
    const status = vi.spyOn(sandboxClient, 'status').mockResolvedValue({ status: 'ok', daemon: { reachable: true, rootless: state !== 'not_ready' }, policy: { network: 'restricted' } });
    const scan = vi.spyOn(sandboxClient, 'scanDatabaseEndpoints').mockResolvedValue({ jobId: 'production-fixture', exitCode: 0, timedOut: false, outputTruncated: false, stdout: '', stderr: '' });
    const result = await databaseNetworkScanService.scan(scanReq);
    expect(config).toHaveBeenCalledOnce();
    if (state === 'ready') {
      expect(result).toMatchObject({ success: true, data: { scanId: 'production-fixture' } });
      expect(execution).toHaveBeenCalledOnce(); expect(status).toHaveBeenCalledOnce();
      expect(scan).toHaveBeenCalledWith(scanReq, expect.any(AbortSignal));
    } else {
      const reasons = { sandbox_disabled: 'SANDBOX_DISABLED', network_disabled: 'SANDBOX_NETWORK_DISABLED', unavailable: 'SANDBOX_UNAVAILABLE', not_ready: 'SANDBOX_NETWORK_NOT_READY' };
      expect(result).toMatchObject({ success: false, errorCode: reasons[state] });
      expect(scan).not.toHaveBeenCalled();
    }
  });

  it('validates input, checks restricted sandbox readiness, returns structured endpoints, and handles failures', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const cfg = enabled(), ctrl = sandbox();
    await expect(new DatabaseNetworkScanService(cfg, ctrl, netEnabled(), { production: true }).scan(scanReq)).resolves.toMatchObject({ success: false, errorCode: 'SCAN_POLICY_NOT_CONFIGURED' });
    expect(cfg.get).not.toHaveBeenCalled(); expect(ctrl.scanDatabaseEndpoints).not.toHaveBeenCalled();

    const okCtrl = sandbox();
    await expect(new DatabaseNetworkScanService(enabled(), okCtrl as any, netEnabled(), { allowedCidrs: ['10.17.12.0/24'], production: true }).scan(scanReq)).resolves.toEqual({
      success: true, data: expect.objectContaining({ scanId: 'scan-1', status: 'completed', results: [{ host: '10.17.12.21', port: 3306, databaseType: 'mysql', state: 'open' }] }),
    });
    expect(okCtrl.scanDatabaseEndpoints).toHaveBeenCalledWith(scanReq, expect.any(AbortSignal));

    const disCtrl = sandbox();
    await expect(new DatabaseNetworkScanService(enabled(), disCtrl as any, { get: vi.fn().mockResolvedValue({ restrictedNetworkEnabled: false }) }, { allowedCidrs: ['10.17.12.0/24'], production: true }).scan(scanReq)).resolves.toMatchObject({ success: false, errorCode: 'SANDBOX_NETWORK_DISABLED' });
    expect(disCtrl.status).not.toHaveBeenCalled();

    const failCtrl = sandbox({ scanDatabaseEndpoints: vi.fn().mockResolvedValue({ jobId: 'scan-1', exitCode: 1, timedOut: false, outputTruncated: false, stdout: '', stderr: 'failed' }) });
    await expect(new DatabaseNetworkScanService(enabled(), failCtrl as any, netEnabled(), { allowedCidrs: ['10.17.12.0/24'], production: true }).scan(scanReq)).resolves.toMatchObject({ success: false, errorCode: 'NETWORK_SCAN_FAILED' });
  });

  it.each([
    { allowedCidrs: ['10.17.12.0/25'], production: true, reason: 'SCAN_CIDR_DENIED' },
    { allowedCidrs: ['192.0.2.0/24'], production: false, reason: 'SCAN_CIDR_DENIED' },
    { allowedCidrs: [], production: true, reason: 'SCAN_CIDR_DENIED' },
    { production: true, reason: 'SCAN_POLICY_NOT_CONFIGURED' },
    { allowedCidrs: ['invalid'], production: false, reason: 'SCAN_POLICY_NOT_CONFIGURED' },
  ])('rejects policy before configuration reads or controller calls: $reason', async ({ reason, ...policy }) => {
    const ctrl = sandbox(), cfg = enabled(), exec = netEnabled();
    await expect(new DatabaseNetworkScanService(cfg, ctrl, exec, policy).scan(scanReq)).resolves.toMatchObject({ success: false, errorCode: reason });
    expect(cfg.get).not.toHaveBeenCalled(); expect(exec.get).not.toHaveBeenCalled();
    expect(ctrl.configured).not.toHaveBeenCalled(); expect(ctrl.status).not.toHaveBeenCalled(); expect(ctrl.scanDatabaseEndpoints).not.toHaveBeenCalled();
  });
});
