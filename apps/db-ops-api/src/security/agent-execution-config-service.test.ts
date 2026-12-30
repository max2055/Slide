import { describe, expect, it, vi } from 'vitest';
import { AgentExecutionConfigService, DEFAULT_DIRECT_SCAN_ALLOWED_CIDRS } from './agent-execution-config-service.js';

describe('AgentExecutionConfigService', () => {
  it('reads execution controls and fails closed when a core value is missing', async () => {
    const execute = vi.fn().mockResolvedValue([[
      { config_key: 'agent_tool_approval_enabled', config_value: 'false' },
      { config_key: 'agent_plaintext_credentials_enabled', config_value: 'true' },
      { config_key: 'agent_direct_scan_allowed_cidrs', config_value: '10.0.0.0/8' },
    ]]);
    const service = new AgentExecutionConfigService(() => ({ execute }));

    await expect(service.get()).resolves.toEqual({
      approvalEnabled: false,
      restrictedNetworkEnabled: false,
      allowPlaintextCredentials: false,
      directScanAllowedCidrs: [],
      reasonCode: 'EXECUTION_CONFIG_UNAVAILABLE',
    });
  });

  it('defaults plaintext credentials to enabled and direct scan allowlist to RFC1918 when rows are absent in ready state, while respecting explicit false/empty overrides', async () => {
    const execute = vi.fn()
      .mockResolvedValueOnce([[
        { config_key: 'agent_tool_approval_enabled', config_value: 'false' },
        { config_key: 'agent_sandbox_network_enabled', config_value: 'false' },
      ]])
      .mockResolvedValueOnce([[
        { config_key: 'agent_tool_approval_enabled', config_value: 'true' },
        { config_key: 'agent_sandbox_network_enabled', config_value: 'false' },
        { config_key: 'agent_plaintext_credentials_enabled', config_value: 'false' },
        { config_key: 'agent_direct_scan_allowed_cidrs', config_value: '' },
      ]])
      .mockResolvedValueOnce([[
        { config_key: 'agent_tool_approval_enabled', config_value: 'false' },
        { config_key: 'agent_sandbox_network_enabled', config_value: 'false' },
        { config_key: 'agent_plaintext_credentials_enabled', config_value: 'corrupted' },
      ]]);
    const service = new AgentExecutionConfigService(() => ({ execute }));

    await expect(service.get()).resolves.toEqual({
      approvalEnabled: false,
      restrictedNetworkEnabled: false,
      allowPlaintextCredentials: true,
      directScanAllowedCidrs: [...DEFAULT_DIRECT_SCAN_ALLOWED_CIDRS],
      reasonCode: 'EXECUTION_CONFIG_READY',
    });
    await expect(service.get()).resolves.toEqual({
      approvalEnabled: true,
      restrictedNetworkEnabled: false,
      allowPlaintextCredentials: false,
      directScanAllowedCidrs: [],
      reasonCode: 'EXECUTION_CONFIG_READY',
    });
    await expect(service.get()).resolves.toEqual({
      approvalEnabled: false,
      restrictedNetworkEnabled: false,
      allowPlaintextCredentials: false,
      directScanAllowedCidrs: [...DEFAULT_DIRECT_SCAN_ALLOWED_CIDRS],
      reasonCode: 'EXECUTION_CONFIG_READY',
    });
  });

  it('updates only the requested controls while preserving the other values', async () => {
    const execute = vi.fn()
      .mockResolvedValueOnce([[{
        config_key: 'agent_tool_approval_enabled', config_value: 'true',
      }, {
        config_key: 'agent_sandbox_network_enabled', config_value: 'false',
      }]])
      .mockResolvedValueOnce([{}]);
    const service = new AgentExecutionConfigService(() => ({ execute }));

    await expect(service.set({ restrictedNetworkEnabled: true }, 7)).resolves.toEqual({
      approvalEnabled: true,
      restrictedNetworkEnabled: true,
      allowPlaintextCredentials: true,
      directScanAllowedCidrs: [...DEFAULT_DIRECT_SCAN_ALLOWED_CIDRS],
      reasonCode: 'EXECUTION_CONFIG_UPDATED',
    });
    expect(execute).toHaveBeenLastCalledWith(expect.stringContaining('ON DUPLICATE KEY UPDATE'), expect.arrayContaining([
      'agent_sandbox_network_enabled', 'true', 7,
    ]));
  });

  it('OCR-0237: submits multiple controls in one atomic statement and validates CIDRs', async () => {
    const execute = vi.fn().mockResolvedValue([[]]);
    const service = new AgentExecutionConfigService(() => ({ execute }));
    await expect(service.set({
      approvalEnabled: false,
      restrictedNetworkEnabled: true,
      allowPlaintextCredentials: true,
      directScanAllowedCidrs: ['10.0.0.0/8', '192.168.1.0/24', '10.0.0.0/8'],
    }, 7))
      .resolves.toEqual({
        approvalEnabled: false,
        restrictedNetworkEnabled: true,
        allowPlaintextCredentials: true,
        directScanAllowedCidrs: ['10.0.0.0/8', '192.168.1.0/24'],
        reasonCode: 'EXECUTION_CONFIG_UPDATED',
      });
    const writes = execute.mock.calls.filter(([sql]) => sql.includes('INSERT'));
    expect(writes).toHaveLength(1);
    expect(writes[0][1]).toEqual([
      'agent_tool_approval_enabled', 'false', 'boolean', expect.any(String), 7,
      'agent_sandbox_network_enabled', 'true', 'boolean', expect.any(String), 7,
      'agent_plaintext_credentials_enabled', 'true', 'boolean', expect.any(String), 7,
      'agent_direct_scan_allowed_cidrs', '10.0.0.0/8,192.168.1.0/24', 'string', expect.any(String), 7,
    ]);

    await expect(service.set({ directScanAllowedCidrs: ['10.0.0.1/24'] }, 7)).rejects.toThrow('DIRECT_SCAN_CIDRS_INVALID');
    await expect(service.set({ directScanAllowedCidrs: ['not-a-cidr'] }, 7)).rejects.toThrow('DIRECT_SCAN_CIDRS_INVALID');
    await expect(service.set({ directScanAllowedCidrs: ['0.0.0.0/0'] }, 7)).rejects.toThrow('DIRECT_SCAN_CIDRS_INVALID');
    await expect(service.set({ directScanAllowedCidrs: ['10.0.0.0/7'] }, 7)).rejects.toThrow('DIRECT_SCAN_CIDRS_INVALID');
    await expect(service.set({ directScanAllowedCidrs: ['127.0.0.0/8'] }, 7)).rejects.toThrow('DIRECT_SCAN_CIDRS_INVALID');
    await expect(service.set({ directScanAllowedCidrs: ['169.254.0.0/16'] }, 7)).rejects.toThrow('DIRECT_SCAN_CIDRS_INVALID');
    await expect(service.set({ directScanAllowedCidrs: ['010.0.0.0/24'] }, 7)).rejects.toThrow('DIRECT_SCAN_CIDRS_INVALID');
    await expect(service.set({ directScanAllowedCidrs: ['10.0.0.0/024'] }, 7)).rejects.toThrow('DIRECT_SCAN_CIDRS_INVALID');
  });

  it('returns the stable error code when the atomic write fails', async () => {
    const execute = vi.fn().mockResolvedValueOnce([[]]).mockRejectedValueOnce(new Error('storage detail'));
    await expect(new AgentExecutionConfigService(() => ({ execute }))
      .set({ approvalEnabled: false, restrictedNetworkEnabled: true }, 7))
      .rejects.toThrow('EXECUTION_CONFIG_UPDATE_FAILED');
  });
});
