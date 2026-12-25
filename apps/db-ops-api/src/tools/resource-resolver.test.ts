import { describe, expect, it, vi } from 'vitest';
import { resolveToolResource, resolveToolResourceFromArgs } from './resource-resolver.js';

describe('Agent tool resource resolver', () => {
  it('resolves aliases, names, lookup failures (#624), multi-env scoping, CRUD/probe, adopt, and monitor sync tools', async () => {
    for (const [tool, args, expected] of [
      ['get_instance_summary', { instance_id: 12 }, { type: 'instance', instanceId: 12 }],
      ['get_server_metrics', { serverId: 8 }, { type: 'server', serverId: 8 }],
      ['get_server_alerts', { server_id: 9 }, { type: 'server', serverId: 9 }],
      ['query_metrics', { instance_id: -1 }, { error: 'RESOURCE_INVALID' }],
      ['diagnose_resource', { resourceType: 'network_device', resourceId: 17 }, { type: 'network_device', networkDeviceId: 17 }],
      ['diagnose_resource', { resourceType: 'server', resourceId: 0 }, { type: 'none', error: 'RESOURCE_INVALID' }],
      ['slide_add_database', { host: '10.0.0.8', port: 3306 }, { type: 'database-target', databaseTarget: { host: '10.0.0.8', port: 3306 } }],
      ['slide_add_database', { host: '10.0.0.8' }, { type: 'database-target', error: 'RESOURCE_INVALID' }],
      ['slide_delete_database', { instance_id: 14 }, { type: 'instance', instanceId: 14 }],
      ['slide_probe_database', { instance_id: 14 }, { type: 'instance', instanceId: 14 }],
      ['slide_add_server', { host: '10.0.0.9', os_type: 'rhel' }, { type: 'server' }],
      ['slide_update_server', { server_id: 22 }, { type: 'server', serverId: 22 }],
      ['slide_delete_server', { server_id: 22 }, { type: 'server', serverId: 22 }],
      ['slide_update_network_device', { network_device_id: 31 }, { type: 'network_device', networkDeviceId: 31 }],
      ['slide_delete_network_device', { network_device_id: 31 }, { type: 'network_device', networkDeviceId: 31 }],
      ['slide_adopt_monitor', { monitorId: 10, mode: 'create', resourceKind: 'instance' }, { type: 'instance' }],
      ['slide_adopt_monitor', { monitorId: 10, mode: 'create', resourceKind: 'server' }, { type: 'server' }],
      ['slide_adopt_monitor', { monitorId: 10, mode: 'create', resourceKind: 'network-device' }, { type: 'network_device' }],
      ['slide_adopt_monitor', { monitorId: 10, mode: 'link', resourceKind: 'instance', resourceId: 99 }, { type: 'instance', instanceId: 99 }],
      ['slide_adopt_monitor', { monitorId: 10, mode: 'link', resourceKind: 'server', resourceId: 88 }, { type: 'server', serverId: 88 }],
      ['slide_adopt_monitor', { monitorId: 10, mode: 'link', resourceKind: 'network-device', resourceId: 77 }, { type: 'network_device', networkDeviceId: 77 }],
      ['slide_adopt_monitor', { monitorId: 10, mode: 'link', resourceKind: 'server' }, { type: 'none', error: 'RESOURCE_INVALID' }],
      ['slide_adopt_monitor', { monitorId: 10, mode: 'unknown', resourceKind: 'server' }, { type: 'none', error: 'RESOURCE_INVALID' }],
    ] as const) expect(resolveToolResourceFromArgs(tool, args), `${tool} ${JSON.stringify(args)}`).toMatchObject(expected);

    const findByName = vi.fn().mockResolvedValue(21);
    await expect(resolveToolResource('slide_update_db_config', { instance_name: 'orders-prod' }, { findInstanceIdByName: findByName })).resolves.toMatchObject({ type: 'instance', instanceId: 21 });
    expect(findByName).toHaveBeenCalledWith('orders-prod');
    await expect(resolveToolResource('slide_update_db_config', { instance_name: 'missing' }, { findInstanceIdByName: async () => null })).resolves.toMatchObject({ error: 'RESOURCE_NOT_FOUND' });

    const failure = new Error(`SELECT failed: ${'pass' + 'word'}=private-test-sentinel`);
    for (const path of ['single-id', 'available-instances'] as const) {
      const f1 = vi.fn().mockRejectedValue(failure), f2 = vi.fn().mockRejectedValue(failure);
      expect(await resolveToolResource('slide_update_db_config', { instance_name: ' orders ' }, { findInstanceIdByName: f1, ...(path === 'available-instances' ? { listAvailableInstancesByNormalizedName: f2 } : {}) })).toEqual({ type: 'instance', error: 'RESOURCE_LOOKUP_UNAVAILABLE' });
      expect(path === 'single-id' ? f1 : f2).toHaveBeenCalledExactlyOnceWith('orders');
      if (path === 'available-instances') expect(f1).not.toHaveBeenCalled();
    }

    const dupRows = [{ id: 8, name: 'orders', environment: 'development' }, { id: 9, name: 'orders', environment: 'staging' }];
    const baseActor = { username: 'dba', roles: ['dba'], permissions: ['instance:update'], sessionVersion: 1, requestId: 'r' };
    await expect(resolveToolResource('slide_update_db_config', { instance_name: ' orders ', environment: 'production' }, { findInstanceIdByName: async () => 8, listAvailableInstancesByNormalizedName: async () => dupRows }, { ...baseActor, instanceScopes: { 8: 'read-write', 9: 'admin' } } as any)).resolves.toMatchObject({ type: 'instance', error: 'AMBIGUOUS_INSTANCE_NAME' });
    await expect(resolveToolResource('slide_update_db_config', { instance_name: 'orders' }, { findInstanceIdByName: async () => 8, listAvailableInstancesByNormalizedName: async () => dupRows }, { ...baseActor, instanceScopes: { 8: 'read-write' } } as any)).resolves.toMatchObject({ type: 'instance', error: 'RESOURCE_NOT_FOUND' });

    for (const toolName of ['slide_sync_monitor', 'slide_rebuild_monitor']) {
      for (const [resourceType, key] of [['instance', 'instanceId'], ['server', 'serverId'], ['network_device', 'networkDeviceId']]) {
        expect(resolveToolResourceFromArgs(toolName, { resourceType, resourceId: 12 })).toEqual({ type: resourceType, [key]: 12 });
      }
      for (const bad of [{}, { resourceId: 12 }, { resourceType: 'server' }, { resourceType: 'unknown', resourceId: 12 }, { resourceType: ['instance'], resourceId: 12 }, { resourceType: ['server'], resourceId: 12 }, { resourceType: ['network_device'], resourceId: 12 }, { resourceType: {}, resourceId: 12 }, ...[0, -1, 1.5, '12', null, Number.MAX_SAFE_INTEGER + 1].map(resourceId => ({ resourceType: 'server', resourceId }))]) {
        expect(resolveToolResourceFromArgs(toolName, bad)).toMatchObject({ error: 'RESOURCE_INVALID' });
      }
      const lookup = vi.fn().mockResolvedValue(99);
      await expect(resolveToolResource(toolName, { resourceType: 'server', resourceId: 5, instance_name: 'orders-prod' }, { findInstanceIdByName: lookup })).resolves.toEqual({ type: 'server', serverId: 5 });
      expect(lookup).not.toHaveBeenCalled();
    }
  });
});
