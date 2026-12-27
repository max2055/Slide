import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../auth/actor-context.js';
import { agentManagementService } from '../agent-management-service.js';
import { registerAgentSecurityRoutes } from './agent-security-routes.js';
import { agentSecurityPolicyService, DEFAULT_AGENT_ID } from './agent-security-policy-service.js';
import { agentToolAuditService } from './agent-tool-audit-service.js';
import { sandboxClient } from './sandbox-client.js';
import { agentSandboxConfigService } from './agent-sandbox-config-service.js';
import { agentExecutionConfigService } from './agent-execution-config-service.js';
import { auditLogManager } from '../audit/audit-log.js';

const apps: ReturnType<typeof Fastify>[] = [];
const policy = {
  agentId: DEFAULT_AGENT_ID, toolAllowlist: null, skillAllowlist: null, allowedEffects: ['read'] as const,
  resourceScope: { instanceIds: null, serverIds: null }, version: 1, updatedBy: null, updatedAt: null,
};
// Keep non-admin so permission assertions test the requested permission rather than admin bypass.
const actor = (permissions: string[]): ActorContext => ({
  userId: 7, username: 'alice', roles: [], permissions, sessionVersion: 1, instanceScopes: {}, requestId: 'security-route-test',
});

async function appFor(permissions: string[]) {
  const app = Fastify();
  apps.push(app);
  await registerAgentSecurityRoutes(app, async (request) => { request.user = actor(permissions); });
  return app;
}

describe('Agent security routes', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(apps.splice(0).map((a) => a.close()));
  });

  it('enforces read, audit, and admin permissions at route boundaries', async () => {
    vi.spyOn(agentManagementService, 'listTools').mockResolvedValue([]);
    vi.spyOn(agentManagementService, 'listSkills').mockReturnValue([]);
    vi.spyOn(agentSecurityPolicyService, 'get').mockReturnValue(policy as any);
    const app = await appFor(['ai:view']);

    expect((await app.inject({ method: 'GET', url: '/api/agent/security/policies' })).statusCode).toBe(200);
    for (const req of [
      { method: 'GET' as const, url: '/api/agent/security/audit' },
      { method: 'GET' as const, url: '/api/agent/security/sandbox' },
      { method: 'GET' as const, url: '/api/agent/security/sandbox/config' },
      { method: 'PUT' as const, url: '/api/agent/security/sandbox/config', payload: { enabled: true } },
      { method: 'PUT' as const, url: `/api/agent/security/policies/${DEFAULT_AGENT_ID}`, payload: { toolAllowlist: null, skillAllowlist: null, allowedEffects: ['read'], resourceScope: { instanceIds: null, serverIds: null }, changeNote: 'test' } },
      { method: 'GET' as const, url: '/api/agent/security/config' },
      { method: 'PUT' as const, url: '/api/agent/security/config', payload: { approvalEnabled: false } },
    ]) {
      expect((await app.inject(req)).statusCode).toBe(403);
    }
  });

  it('validates audit filters before querying storage', async () => {
    const list = vi.spyOn(agentToolAuditService, 'list').mockResolvedValue({ records: [], nextCursor: null });
    const app = await appFor(['audit:view']);
    for (const query of ['limit=0', 'actorId=1.5', 'phase=other', 'allowed=yes', 'from=invalid', 'from=2026-02-02&to=2026-01-01']) {
      expect((await app.inject({ method: 'GET', url: `/api/agent/security/audit?${query}` })).statusCode).toBe(400);
    }
    expect(list).not.toHaveBeenCalled();
  });

  it('returns status without leaking controller errors', async () => {
    vi.spyOn(sandboxClient, 'configured').mockReturnValue(true);
    vi.spyOn(sandboxClient, 'status').mockRejectedValue(new Error('internal address'));
    const response = await (await appFor(['audit:view'])).inject({ method: 'GET', url: '/api/agent/security/sandbox' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ configured: true, reachable: false });
  });

  it('returns the authoritative global config to administrators', async () => {
    vi.spyOn(agentSandboxConfigService, 'get').mockResolvedValue({ enabled: false, reasonCode: 'SANDBOX_DISABLED' });
    const response = await (await appFor(['admin:*'])).inject({ method: 'GET', url: '/api/agent/security/sandbox/config' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ enabled: false, reasonCode: 'SANDBOX_DISABLED' });
  });

  it('returns and updates the independent approval and restricted-network controls', async () => {
    vi.spyOn(agentExecutionConfigService, 'get').mockResolvedValue({ approvalEnabled: true, restrictedNetworkEnabled: false, reasonCode: 'EXECUTION_CONFIG_READY' });
    const set = vi.spyOn(agentExecutionConfigService, 'set').mockResolvedValue({ approvalEnabled: false, restrictedNetworkEnabled: true, reasonCode: 'EXECUTION_CONFIG_UPDATED' });
    vi.spyOn(sandboxClient, 'configured').mockReturnValue(true);
    vi.spyOn(sandboxClient, 'status').mockResolvedValue({ status: 'ok', daemon: { reachable: true, rootless: true }, policy: { network: 'restricted' } });
    const audit = vi.spyOn(auditLogManager, 'logConfigChange').mockResolvedValue();
    const app = await appFor(['admin:*']);

    expect((await app.inject({ method: 'GET', url: '/api/agent/security/config' })).json()).toEqual({ approvalEnabled: true, restrictedNetworkEnabled: false, reasonCode: 'EXECUTION_CONFIG_READY' });
    const response = await app.inject({ method: 'PUT', url: '/api/agent/security/config', payload: { approvalEnabled: false, restrictedNetworkEnabled: true } });
    expect(response.statusCode).toBe(200);
    expect(set).toHaveBeenCalledWith({ approvalEnabled: false, restrictedNetworkEnabled: true }, 7);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ configKey: 'agent_tool_approval_enabled', newValue: false }));
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ configKey: 'agent_sandbox_network_enabled', newValue: true }));
  });

  // MAX-348 / #562: every submitted control must leave a failure record.
  it.each([{ approvalEnabled: false }, { restrictedNetworkEnabled: false }, { approvalEnabled: false, restrictedNetworkEnabled: false }])(
    'audits failed persistence for %j',
    async (payload) => {
      vi.spyOn(agentExecutionConfigService, 'get').mockResolvedValue({ approvalEnabled: true, restrictedNetworkEnabled: true, reasonCode: 'EXECUTION_CONFIG_READY' });
      vi.spyOn(agentExecutionConfigService, 'set').mockRejectedValue(new Error('EXECUTION_CONFIG_UPDATE_FAILED'));
      const audit = vi.spyOn(auditLogManager, 'logConfigChange').mockResolvedValue();
      const response = await (await appFor(['admin:*'])).inject({ method: 'PUT', url: '/api/agent/security/config', payload });
      expect(response.statusCode).toBe(500);
      expect(response.json()).toEqual({ reasonCode: 'EXECUTION_CONFIG_UPDATE_FAILED' });
      expect(audit).toHaveBeenCalledTimes(Object.keys(payload).length);
      for (const [field, configKey] of [['approvalEnabled', 'agent_tool_approval_enabled'], ['restrictedNetworkEnabled', 'agent_sandbox_network_enabled']] as const) {
        if (field in payload) {
          expect(audit).toHaveBeenCalledWith({
            userId: '7', username: 'alice', configKey, oldValue: true, newValue: false,
            clientIp: '127.0.0.1', result: 'failure', errorMessage: 'EXECUTION_CONFIG_UPDATE_FAILED',
          });
        }
      }
    },
  );

  it.each(['internal password=secret', 'PRIVATE_INTERNAL_SECRET'])('keeps errors safe when both audit writes fail (%s)', async (message) => {
    vi.spyOn(agentExecutionConfigService, 'get').mockResolvedValue({ approvalEnabled: true, restrictedNetworkEnabled: true, reasonCode: 'EXECUTION_CONFIG_READY' });
    vi.spyOn(agentExecutionConfigService, 'set').mockRejectedValue(new Error(message));
    const audit = vi.spyOn(auditLogManager, 'logConfigChange').mockRejectedValue(new Error('audit password=secret'));
    const response = await (await appFor(['admin:*'])).inject({ method: 'PUT', url: '/api/agent/security/config', payload: { approvalEnabled: false, restrictedNetworkEnabled: false } });
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ reasonCode: 'EXECUTION_CONFIG_UPDATE_FAILED' });
    expect(audit).toHaveBeenCalledTimes(2);
    expect(audit.mock.calls.every(([entry]) => entry.errorMessage === 'EXECUTION_CONFIG_UPDATE_FAILED')).toBe(true);
  });

  it.each([{}, { enabled: 'true' }, { enabled: 1 }, { enabled: true, fallback: 'host' }])('rejects invalid config mutation body %j', async (payload) => {
    const set = vi.spyOn(agentSandboxConfigService, 'set');
    const response = await (await appFor(['admin:*'])).inject({ method: 'PUT', url: '/api/agent/security/sandbox/config', payload });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ reasonCode: 'SANDBOX_CONFIG_UPDATE_INVALID' });
    expect(set).not.toHaveBeenCalled();
  });

  it.each([
    [false, undefined],
    [true, { status: 'ok', daemon: { reachable: false, rootless: true }, policy: { runtimes: ['node'] } }],
    [true, { status: 'ok', daemon: { reachable: true, rootless: false }, policy: { runtimes: ['node'] } }],
    [true, { status: 'ok', daemon: { reachable: true, rootless: true }, policy: { runtimes: ['ruby'] } }],
  ] as const)('fails closed when controller is unconfigured or readiness is insufficient (configured=%s)', async (configured, status) => {
    vi.spyOn(agentSandboxConfigService, 'get').mockResolvedValue({ enabled: false, reasonCode: 'SANDBOX_DISABLED' });
    const set = vi.spyOn(agentSandboxConfigService, 'set');
    vi.spyOn(sandboxClient, 'configured').mockReturnValue(configured);
    if (status) vi.spyOn(sandboxClient, 'status').mockResolvedValue(status as any);
    const response = await (await appFor(['admin:*'])).inject({ method: 'PUT', url: '/api/agent/security/sandbox/config', payload: { enabled: true } });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ reasonCode: 'SANDBOX_NOT_READY' });
    expect(set).not.toHaveBeenCalled();
  });

  it('enables only after readiness and audits the change', async () => {
    vi.spyOn(agentSandboxConfigService, 'get').mockResolvedValue({ enabled: false, reasonCode: 'SANDBOX_DISABLED' });
    vi.spyOn(agentSandboxConfigService, 'set').mockResolvedValue({ enabled: true, reasonCode: 'SANDBOX_ENABLED' });
    vi.spyOn(sandboxClient, 'configured').mockReturnValue(true);
    vi.spyOn(sandboxClient, 'status').mockResolvedValue({ status: 'ok', daemon: { reachable: true, rootless: true }, policy: { runtimes: ['node'] } });
    const audit = vi.spyOn(auditLogManager, 'logConfigChange').mockResolvedValue();
    const response = await (await appFor(['admin:*'])).inject({ method: 'PUT', url: '/api/agent/security/sandbox/config', payload: { enabled: true } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ enabled: true, reasonCode: 'SANDBOX_ENABLED' });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ configKey: 'agent_sandbox_enabled', oldValue: false, newValue: true }));
  });

  it('disables without contacting an unavailable controller and audits failures', async () => {
    vi.spyOn(agentSandboxConfigService, 'get').mockResolvedValue({ enabled: true, reasonCode: 'SANDBOX_ENABLED' });
    const set = vi.spyOn(agentSandboxConfigService, 'set').mockResolvedValueOnce({ enabled: false, reasonCode: 'SANDBOX_DISABLED' }).mockRejectedValueOnce(new Error('SANDBOX_CONFIG_UPDATE_FAILED'));
    const status = vi.spyOn(sandboxClient, 'status');
    const audit = vi.spyOn(auditLogManager, 'logConfigChange').mockResolvedValue();
    const app = await appFor(['admin:*']);

    expect((await app.inject({ method: 'PUT', url: '/api/agent/security/sandbox/config', payload: { enabled: false } })).statusCode).toBe(200);
    expect(status).not.toHaveBeenCalled();

    const failed = await app.inject({ method: 'PUT', url: '/api/agent/security/sandbox/config', payload: { enabled: false } });
    expect(failed.statusCode).toBe(500);
    expect(failed.json()).toEqual({ reasonCode: 'SANDBOX_CONFIG_UPDATE_FAILED' });
    expect(set).toHaveBeenCalledTimes(2);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      configKey: 'agent_sandbox_enabled', oldValue: true, newValue: false, result: 'failure', errorMessage: 'SANDBOX_CONFIG_UPDATE_FAILED',
    }));
  });

  it('updates allowPlaintextCredentials and directScanAllowedCidrs, validates CIDRs, and accepts vmIsolated sandbox daemon', async () => {
    vi.spyOn(agentExecutionConfigService, 'get').mockResolvedValue({
      approvalEnabled: false, restrictedNetworkEnabled: false, allowPlaintextCredentials: false, directScanAllowedCidrs: [], reasonCode: 'EXECUTION_CONFIG_READY',
    });
    const set = vi.spyOn(agentExecutionConfigService, 'set').mockResolvedValueOnce({
      approvalEnabled: false, restrictedNetworkEnabled: false, allowPlaintextCredentials: true, directScanAllowedCidrs: ['10.0.0.0/8', '192.168.0.0/16'], reasonCode: 'EXECUTION_CONFIG_UPDATED',
    }).mockRejectedValueOnce(new Error('DIRECT_SCAN_CIDRS_INVALID'));
    const audit = vi.spyOn(auditLogManager, 'logConfigChange').mockResolvedValue();
    const app = await appFor(['admin:*']);

    const ok = await app.inject({ method: 'PUT', url: '/api/agent/security/config', payload: { allowPlaintextCredentials: true, directScanAllowedCidrs: ['10.0.0.0/8', '192.168.0.0/16'] } });
    expect(ok.statusCode).toBe(200);
    expect(set).toHaveBeenCalledWith({ allowPlaintextCredentials: true, directScanAllowedCidrs: ['10.0.0.0/8', '192.168.0.0/16'] }, 7);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ configKey: 'agent_plaintext_credentials_enabled', newValue: true }));
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ configKey: 'agent_direct_scan_allowed_cidrs', newValue: ['10.0.0.0/8', '192.168.0.0/16'] }));

    const bad = await app.inject({ method: 'PUT', url: '/api/agent/security/config', payload: { directScanAllowedCidrs: ['bad-cidr'] } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toEqual({ reasonCode: 'DIRECT_SCAN_CIDRS_INVALID' });

    vi.spyOn(agentSandboxConfigService, 'get').mockResolvedValue({ enabled: false, reasonCode: 'SANDBOX_DISABLED' });
    vi.spyOn(agentSandboxConfigService, 'set').mockResolvedValue({ enabled: true, reasonCode: 'SANDBOX_ENABLED' });
    vi.spyOn(sandboxClient, 'configured').mockReturnValue(true);
    vi.spyOn(sandboxClient, 'status').mockResolvedValue({ status: 'ok', daemon: { reachable: true, rootless: false, vmIsolated: true }, policy: { runtimes: ['shell', 'python', 'node'] } });
    const vmRes = await app.inject({ method: 'PUT', url: '/api/agent/security/sandbox/config', payload: { enabled: true } });
    expect(vmRes.statusCode).toBe(200);
  });
});
