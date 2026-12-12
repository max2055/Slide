import { beforeEach, describe, expect, it, vi } from 'vitest';

const instanceService = vi.hoisted(() => ({
  getInstanceById: vi.fn(),
  getAllInstances: vi.fn(),
}));

vi.mock('../../instance-database-service.js', () => ({ instanceDatabaseService: instanceService }));
vi.mock('../../auth/rbac-service.js', () => ({
  RbacService: class {
    getUserInstanceAccess = vi.fn().mockResolvedValue([]);
  },
}));

import { getInstanceSummaryTool } from './get_instance_summary.js';

describe('get_instance_summary health readiness', () => {
  beforeEach(() => vi.clearAllMocks());

  it('omits legacy Slide health fields and returns clean inventory metadata', async () => {
    instanceService.getInstanceById.mockResolvedValue({
      id: 29,
      name: 'dameng-pending',
      db_type: 'dameng',
      status: 'active',
      host: '203.0.113.29',
      port: 5236,
      health_status: 'unknown',
      health_score: 100,
      password_encrypted: '',
    });

    const result = await getInstanceSummaryTool.handler({ instance_id: 29 }, { actor: { permissions: ['*'], instanceScopes: {}, roles: [] } as any });

    expect(result).toMatchObject({
      success: true,
      data: { instances: [{ id: 29, name: 'dameng-pending', db_type: 'dameng', host: '203.0.113.29', port: 5236 }] },
    });
    expect((result.data as any).instances[0]).not.toHaveProperty('health_status');
    expect((result.data as any).instances[0]).not.toHaveProperty('health_score');
  });

  it('returns only authorized inventory fields when querying all instances', async () => {
    instanceService.getAllInstances.mockResolvedValue([
      {
        id: 30,
        name: 'dameng-unusable',
        db_type: 'dameng',
        status: 'active',
        host: '203.0.113.30',
        port: 5236,
        username: 'monquery',
        health_status: 'healthy',
        health_score: 100,
        password_encrypted: 'opaque-ciphertext',
      },
    ]);

    const result = await getInstanceSummaryTool.handler({}, { actor: { permissions: ['*'], instanceScopes: {}, roles: [] } as any });

    expect(result).toMatchObject({
      success: true,
      data: { count: 1, instances: [{ id: 30, name: 'dameng-unusable', db_type: 'dameng', host: '203.0.113.30', port: 5236 }] },
    });
    expect(JSON.stringify(result)).not.toContain('opaque-ciphertext');
  });
});
