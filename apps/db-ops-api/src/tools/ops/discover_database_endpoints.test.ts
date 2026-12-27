import { describe, expect, it, vi } from 'vitest';
import { discoverDatabaseEndpointsTool } from './discover_database_endpoints.js';
import { canActorDiscoverTool, decideToolPolicy } from '../policy.js';

describe('discover_database_endpoints tool', () => {
  it('exposes only the fixed scan profile and delegates typed input', async () => {
    expect(discoverDatabaseEndpointsTool.requiredPermissions).toEqual(['network:discover']);
    expect(discoverDatabaseEndpointsTool.requiresApproval).toBe(true);
    expect(discoverDatabaseEndpointsTool.parameters.properties.profile.enum).toEqual(['common_databases', 'databases_and_ssh']);
    expect(discoverDatabaseEndpointsTool.parameters.properties).not.toHaveProperty('command');
    expect(discoverDatabaseEndpointsTool.parameters.properties).not.toHaveProperty('image');
  });

  it('accepts the approval id returned by the first call so an approved retry can execute', () => {
    expect(discoverDatabaseEndpointsTool.parameters.properties).toHaveProperty('approvalId');
    expect(discoverDatabaseEndpointsTool.parameters.required).not.toContain('approvalId');
  });

  it('does not allow a caller to inject command or image fields', async () => {
    const service = await import('../../security/database-network-scan-service.js');
    const scan = vi.spyOn(service.databaseNetworkScanService, 'scan').mockResolvedValue({ success: true, data: {} });
    await discoverDatabaseEndpointsTool.handler({ cidr: '10.17.12.0/24', profile: 'common_databases', command: 'rm -rf /', image: 'evil' });
    expect(scan).toHaveBeenCalledWith({ cidr: '10.17.12.0/24', profile: 'common_databases' });
    scan.mockRestore();
  });

  it('annotates alreadyManaged endpoints strictly scoped to actor visibility', async () => {
    const scanService = await import('../../security/database-network-scan-service.js');
    const instanceService = await import('../../instance-database-service.js');
    const scan = vi.spyOn(scanService.databaseNetworkScanService, 'scan').mockResolvedValue({
      success: true,
      data: {
        scanId: 'direct-1',
        results: [
          { host: '10.17.12.21', port: 3306, databaseType: 'mysql', state: 'open' },
          { host: '10.17.12.22', port: 5432, databaseType: 'postgresql', state: 'open' },
        ],
      },
    });
    const list = vi.spyOn(instanceService.instanceDatabaseService, 'getManagedInstances').mockResolvedValue([
      { id: 10, name: 'visible-mysql', host: '10.17.12.21', port: 3306, db_type: 'mysql' } as any,
      { id: 20, name: 'hidden-pg', host: '10.17.12.22', port: 5432, db_type: 'postgresql' } as any,
    ]);

    const res = await discoverDatabaseEndpointsTool.handler(
      { cidr: '10.17.12.0/24', profile: 'common_databases' },
      {
        actor: {
          userId: 5, username: 'scoped', roles: ['operator'], permissions: ['network:discover', 'instance:view'],
          instanceScopes: { 10: 'read-only' }, sessionVersion: 1, requestId: 'req-1',
        },
      },
    );
    expect(res).toMatchObject({
      success: true,
      data: {
        managedCount: 1,
        unmanagedCount: 1,
        results: [
          expect.objectContaining({ host: '10.17.12.21', port: 3306, alreadyManaged: true, managedInstanceId: 10 }),
          expect.objectContaining({ host: '10.17.12.22', port: 5432, alreadyManaged: false }),
        ],
      },
    });
    expect(JSON.stringify(res)).not.toContain('hidden-pg');
    scan.mockRestore();
    list.mockRestore();
  });

  it('denies service actors and resourceBoundary sessions in both policy and handler', async () => {
    const baseActor = {
      userId: 5, username: 'ops', roles: ['admin'], permissions: ['*'],
      instanceScopes: {}, sessionVersion: 1, requestId: 'req-scan-scope',
    };
    const serviceActor = { ...baseActor, principalKind: 'service' as const };
    const boundedActor = { ...baseActor, resourceBoundary: { instanceIds: [1], serverIds: [], networkDeviceIds: [] } };

    expect(canActorDiscoverTool(serviceActor, discoverDatabaseEndpointsTool)).toBe(false);
    expect(canActorDiscoverTool(boundedActor, discoverDatabaseEndpointsTool)).toBe(false);
    expect(decideToolPolicy(serviceActor, discoverDatabaseEndpointsTool, { cidr: '10.17.12.0/24', profile: 'common_databases' })).toMatchObject({ allow: false, reasonCode: 'SERVICE_ACTOR_DENIED' });
    expect(decideToolPolicy(boundedActor, discoverDatabaseEndpointsTool, { cidr: '10.17.12.0/24', profile: 'common_databases' })).toMatchObject({ allow: false, reasonCode: 'RESOURCE_BOUNDARY_DENIED' });
    expect(await discoverDatabaseEndpointsTool.handler({ cidr: '10.17.12.0/24', profile: 'common_databases' }, { actor: serviceActor })).toMatchObject({ success: false, errorCode: 'SERVICE_ACTOR_DENIED' });
    expect(await discoverDatabaseEndpointsTool.handler({ cidr: '10.17.12.0/24', profile: 'common_databases' }, { actor: boundedActor })).toMatchObject({ success: false, errorCode: 'RESOURCE_BOUNDARY_DENIED' });
  });
});
