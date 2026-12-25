import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolSecurityDefinition } from '../tools/security-catalog.js';
import { agentExecutionConfigService } from './agent-execution-config-service.js';
import { createTestApp } from '../../tests/helpers/index.js';

const { approvalService, getPlatformToolMock, securityCatalogOverride } = vi.hoisted(() => ({
  approvalService: { reviewPendingByTool: vi.fn(), submit: vi.fn() },
  getPlatformToolMock: vi.fn(),
  securityCatalogOverride: { current: undefined as ((n: string) => ToolSecurityDefinition | undefined) | undefined },
}));
vi.mock('./agent-tool-approval-service.js', () => ({ getAgentToolApprovalService: () => approvalService }));
vi.mock('../adapter/get-agent-engine.js', async orig => ({ ...(await orig<any>()), getPlatformTool: (n: string) => getPlatformToolMock.getMockImplementation() ? getPlatformToolMock(n) : orig<any>().then((a: any) => a.getPlatformTool(n)) }));
vi.mock('../tools/security-catalog.js', async orig => ({ ...(await orig<any>()), getToolSecurityDefinition: (n: string) => securityCatalogOverride.current ? securityCatalogOverride.current(n) : undefined }));

import { registerAgentToolApprovalRoutes } from './agent-tool-approval-routes.js';
import { getToolSecurityDefinition as realGetDef } from '../tools/security-catalog.js';

describe('Agent tool approval routes', () => {
  beforeEach(() => { approvalService.reviewPendingByTool.mockReset(); approvalService.submit.mockReset(); getPlatformToolMock.mockReset(); securityCatalogOverride.current = undefined; });
  afterEach(() => { securityCatalogOverride.current = undefined; vi.restoreAllMocks(); });

  it('submits mandatory approvals, rejects plaintext credentials, and handles batch review success & uncertain commits', async () => {
    const expiresAt = new Date('2026-12-21T08:00:00.000Z');
    approvalService.submit.mockResolvedValue({ id: '77', expiresAt });
    getPlatformToolMock.mockResolvedValue({ name: 'slide_delete_database_fixture', description: 'fixture', parameters: { type: 'object', properties: {} }, requiresApproval: true, handler: async () => ({ success: true }) });
    securityCatalogOverride.current = n => n === 'slide_delete_database_fixture' ? Object.freeze({ audience: 'actor', effect: 'write', resource: 'instance', permissions: ['instance:delete'], requiredInstanceLevel: 'admin', approval: 'mandatory', network: 'internal', credentials: 'none' }) : undefined;
    vi.spyOn(agentExecutionConfigService, 'get').mockResolvedValue({ approvalEnabled: false, restrictedNetworkEnabled: false, reasonCode: 'EXECUTION_CONFIG_READY' });

    const h1 = await createTestApp((app, verifyToken) => registerAgentToolApprovalRoutes(app, verifyToken as any), { actor: { userId: 9, username: 'admin', roles: ['admin'], permissions: ['*'], instanceScopes: { 12: 'admin' } } });
    try {
      const rSub = await h1.app.inject({ method: 'POST', url: '/api/agent/approvals', payload: { toolName: 'slide_delete_database_fixture', args: { instance_id: 12 } } });
      expect([rSub.statusCode, rSub.json()]).toEqual([201, { approvalId: '77', toolName: 'slide_delete_database_fixture', resource: { type: 'instance', instanceId: 12 }, riskLevel: 'high', approvalScope: 'once', expiresAt: expiresAt.toISOString() }]);
      expect(approvalService.submit).toHaveBeenCalledWith(expect.objectContaining({ userId: 9 }), expect.objectContaining({ name: 'slide_delete_database_fixture' }), { instance_id: 12 }, { type: 'instance', instanceId: 12 }, { expiresInMs: undefined, scope: 'once', riskLevel: 'high' });

      // Plaintext credential rejection
      approvalService.submit.mockReset();
      const origCatalog = await vi.importActual<typeof import('../tools/security-catalog.js')>('../tools/security-catalog.js');
      securityCatalogOverride.current = n => origCatalog.getToolSecurityDefinition(n);
      getPlatformToolMock.mockResolvedValue({ name: 'slide_add_network_device', description: 'fixture', parameters: { type: 'object', properties: { name: { type: 'string' }, host: { type: 'string' } } }, requiresApproval: true, handler: async () => ({ success: true }) });
      const authPassKey = 'auth_' + 'passphrase';
      for (const badArgs of [{ name: 'sw-1', host: '10.0.0.1', snmp_community: 'public-fixture' }, { name: 'sw-1', host: '10.0.0.1', [authPassKey]: 'pass-fixture' }, { name: 'sw-1', host: '10.0.0.1', credential_ref: 'ref-not-allowed' }]) {
        const r = await h1.app.inject({ method: 'POST', url: '/api/agent/approvals', payload: { toolName: 'slide_add_network_device', args: badArgs } });
        expect([r.statusCode, r.json()]).toEqual([400, { reasonCode: 'PLAINTEXT_CREDENTIAL_DENIED' }]);
      }
      expect(approvalService.submit).not.toHaveBeenCalled();

      // Batch review unknown outcome & success
      approvalService.reviewPendingByTool.mockRejectedValueOnce(new Error('AGENT_APPROVAL_BATCH_REVIEW_OUTCOME_UNKNOWN'));
      const rUnk = await h1.app.inject({ method: 'POST', url: '/api/agent/approvals/batch-review', payload: { toolName: 'execute_code', action: 'approve' } });
      expect([rUnk.statusCode, rUnk.json(), approvalService.reviewPendingByTool.mock.calls.length]).toEqual([503, { reasonCode: 'AGENT_APPROVAL_BATCH_REVIEW_OUTCOME_UNKNOWN' }, 1]);

      approvalService.reviewPendingByTool.mockResolvedValueOnce(['41', '42']);
      const rOk = await h1.app.inject({ method: 'POST', url: '/api/agent/approvals/batch-review', payload: { toolName: 'slide_check_status', action: 'approve', scope: 'once' } });
      expect([rOk.statusCode, rOk.json()]).toEqual([200, expect.objectContaining({ success: true, toolName: 'slide_check_status', approvalIds: ['41', '42'], count: 2 })]);
      expect(approvalService.reviewPendingByTool).toHaveBeenLastCalledWith('slide_check_status', 9, 'approve', undefined, 'once');
      expect(realGetDef).toBeDefined();
    } finally { await h1.close(); }
  });
});
