import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolSecurityDefinition } from '../tools/security-catalog.js';
import { agentExecutionConfigService } from './agent-execution-config-service.js';

const { approvalService, getPlatformToolMock, securityCatalogOverride } = vi.hoisted(() => ({
  approvalService: {
    reviewPendingByTool: vi.fn(),
    submit: vi.fn(),
  },
  getPlatformToolMock: vi.fn(),
  securityCatalogOverride: {
    current: undefined as ((name: string) => ToolSecurityDefinition | undefined) | undefined,
  },
}));

vi.mock('./agent-tool-approval-service.js', () => ({
  getAgentToolApprovalService: () => approvalService,
}));

vi.mock('../adapter/get-agent-engine.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../adapter/get-agent-engine.js')>();
  return {
    ...actual,
    getPlatformTool: (name: string) =>
      getPlatformToolMock.getMockImplementation() ? getPlatformToolMock(name) : actual.getPlatformTool(name),
  };
});

vi.mock('../tools/security-catalog.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../tools/security-catalog.js')>();
  return {
    ...actual,
    getToolSecurityDefinition: (name: string) =>
      securityCatalogOverride.current ? securityCatalogOverride.current(name) : actual.getToolSecurityDefinition(name),
  };
});

import { registerAgentToolApprovalRoutes } from './agent-tool-approval-routes.js';

beforeEach(() => {
  approvalService.reviewPendingByTool.mockReset();
  approvalService.submit.mockReset();
  getPlatformToolMock.mockReset();
  securityCatalogOverride.current = undefined;
});

afterEach(() => {
  securityCatalogOverride.current = undefined;
  vi.restoreAllMocks();
});

describe('Agent tool approval routes', () => {
  it('submits a high/once approval for a mandatory tool even when global approvals are disabled', async () => {
    const expiresAt = new Date('2026-12-21T08:00:00.000Z');
    approvalService.submit.mockResolvedValue({ id: '77', expiresAt });
    getPlatformToolMock.mockResolvedValue({
      name: 'slide_delete_database_fixture',
      description: 'fixture',
      parameters: { type: 'object', properties: {} },
      requiresApproval: true,
      handler: async () => ({ success: true }),
    });
    securityCatalogOverride.current = (name) => name === 'slide_delete_database_fixture'
      ? Object.freeze({
        audience: 'actor',
        effect: 'write',
        resource: 'instance',
        permissions: ['instance:delete'],
        requiredInstanceLevel: 'admin',
        approval: 'mandatory',
        network: 'internal',
        credentials: 'none',
      })
      : undefined;
    vi.spyOn(agentExecutionConfigService, 'get').mockResolvedValue({
      approvalEnabled: false,
      restrictedNetworkEnabled: false,
      reasonCode: 'EXECUTION_CONFIG_READY',
    });

    const app = Fastify();
    await registerAgentToolApprovalRoutes(app, async (request) => {
      (request as any).user = {
        userId: 9,
        username: 'admin',
        roles: ['admin'],
        permissions: ['*'],
        sessionVersion: 1,
        instanceScopes: { 12: 'admin' },
        requestId: 'mandatory-route-test',
      };
    });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/agent/approvals',
        payload: { toolName: 'slide_delete_database_fixture', args: { instance_id: 12 } },
      });
      expect(response.statusCode).toBe(201);
      expect(response.json()).toEqual({
        approvalId: '77',
        toolName: 'slide_delete_database_fixture',
        resource: { type: 'instance', instanceId: 12 },
        riskLevel: 'high',
        approvalScope: 'once',
        expiresAt: expiresAt.toISOString(),
      });
      expect(approvalService.submit).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 9 }),
        expect.objectContaining({ name: 'slide_delete_database_fixture' }),
        { instance_id: 12 },
        { type: 'instance', instanceId: 12 },
        { expiresInMs: undefined, scope: 'once', riskLevel: 'high' },
      );
    } finally {
      await app.close();
    }
  });

  it('rejects plaintext credential args before persisting any approval request', async () => {
    getPlatformToolMock.mockResolvedValue({
      name: 'slide_add_network_device',
      description: 'fixture',
      parameters: { type: 'object', properties: { name: { type: 'string' }, host: { type: 'string' } } },
      requiresApproval: true,
      handler: async () => ({ success: true }),
    });

    const app = Fastify();
    await registerAgentToolApprovalRoutes(app, async (request) => {
      (request as any).user = {
        userId: 9,
        username: 'admin',
        roles: ['admin'],
        permissions: ['*'],
        sessionVersion: 1,
        instanceScopes: {},
        requestId: 'plaintext-approval-block',
      };
    });
    try {
      for (const badArgs of [
        { name: 'sw-1', host: '10.0.0.1', snmp_community: 'public-fixture' },
        { name: 'sw-1', host: '10.0.0.1', auth_passphrase: 'pass-fixture' },
        { name: 'sw-1', host: '10.0.0.1', credential_ref: 'ref-not-allowed' },
      ]) {
        const response = await app.inject({
          method: 'POST',
          url: '/api/agent/approvals',
          payload: { toolName: 'slide_add_network_device', args: badArgs },
        });
        expect(response.statusCode).toBe(400);
        expect(response.json()).toEqual({ reasonCode: 'PLAINTEXT_CREDENTIAL_DENIED' });
      }
      expect(approvalService.submit).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('exposes an uncertain commit distinctly without leaking the storage error', async () => {
    approvalService.reviewPendingByTool.mockRejectedValue(new Error('AGENT_APPROVAL_BATCH_REVIEW_OUTCOME_UNKNOWN'));
    const app = Fastify();
    await registerAgentToolApprovalRoutes(app, async request => {
      (request as any).user = { userId: 9, permissions: ['approval:approve'], roles: ['admin'] };
    });
    try {
      const response = await app.inject({ method: 'POST', url: '/api/agent/approvals/batch-review',
        payload: { toolName: 'execute_code', action: 'approve' } });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({ reasonCode: 'AGENT_APPROVAL_BATCH_REVIEW_OUTCOME_UNKNOWN' });
      expect(approvalService.reviewPendingByTool).toHaveBeenCalledTimes(1);
    } finally { await app.close(); }
  });
  it('batch reviews all pending approvals for the requested tool', async () => {
    approvalService.reviewPendingByTool.mockResolvedValue(['41', '42']);
    const app = Fastify();
    await registerAgentToolApprovalRoutes(app, async (request) => {
      (request as any).user = {
        userId: 9,
        username: 'reviewer',
        roles: ['admin'],
        permissions: ['approval:approve'],
        sessionVersion: 1,
        instanceScopes: {},
        requestId: 'route-test',
      };
    });

    const response = await app.inject({
      method: 'POST',
      url: '/api/agent/approvals/batch-review',
      payload: { toolName: 'slide_check_status', action: 'approve', scope: 'once' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      success: true,
      toolName: 'slide_check_status',
      approvalIds: ['41', '42'],
      count: 2,
    });
    expect(approvalService.reviewPendingByTool).toHaveBeenCalledWith(
      'slide_check_status', 9, 'approve', undefined, 'once',
    );
    await app.close();
  });
});
