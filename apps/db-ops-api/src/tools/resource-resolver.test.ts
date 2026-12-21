import { describe, expect, it, vi } from 'vitest';
import { resolveToolResource, resolveToolResourceFromArgs } from './resource-resolver.js';

describe('Agent tool resource resolver', () => {
  it('normalizes instance and server argument aliases into canonical resources', () => {
    expect(resolveToolResourceFromArgs('get_instance_summary', { instance_id: 12 }))
      .toMatchObject({ type: 'instance', instanceId: 12 });
    expect(resolveToolResourceFromArgs('get_server_metrics', { serverId: 8 }))
      .toMatchObject({ type: 'server', serverId: 8 });
    expect(resolveToolResourceFromArgs('get_server_alerts', { server_id: 9 }))
      .toMatchObject({ type: 'server', serverId: 9 });
  });

  it('resolves an instance name before authorization', async () => {
    const findInstanceIdByName = vi.fn().mockResolvedValue(21);
    await expect(resolveToolResource(
      'slide_update_db_config',
      { instance_name: 'orders-prod' },
      { findInstanceIdByName },
    )).resolves.toMatchObject({ type: 'instance', instanceId: 21 });
    expect(findInstanceIdByName).toHaveBeenCalledWith('orders-prod');
  });

  // GitHub #624: storage failures must not escape the policy boundary.
  it.each(['single-id', 'available-instances'])('contains %s lookup failures', async (path) => {
    const failure = new Error('SELECT failed: password=private-test-sentinel');
    const findInstanceIdByName = vi.fn().mockRejectedValue(failure);
    const listAvailableInstancesByNormalizedName = vi.fn().mockRejectedValue(failure);
    const resource = await resolveToolResource('slide_update_db_config', { instance_name: ' orders ' }, {
      findInstanceIdByName,
      ...(path === 'available-instances' ? { listAvailableInstancesByNormalizedName } : {}),
    });
    expect(resource).toEqual({ type: 'instance', error: 'RESOURCE_LOOKUP_UNAVAILABLE' });
    expect(path === 'single-id' ? findInstanceIdByName : listAvailableInstancesByNormalizedName)
      .toHaveBeenCalledExactlyOnceWith('orders');
    if (path === 'available-instances') expect(findInstanceIdByName).not.toHaveBeenCalled();
  });

  it('fails closed when a trimmed name is active in more than one environment', async () => {
    const actor = { username: 'dba', roles: ['dba'], permissions: ['instance:update'], instanceScopes: { 8: 'read-write', 9: 'admin' }, sessionVersion: 1, requestId: 'r' } as any;
    await expect(resolveToolResource('slide_update_db_config', { instance_name: ' orders ', environment: 'production' }, {
      findInstanceIdByName: async () => 8,
      listAvailableInstancesByNormalizedName: async () => [
        { id: 8, name: 'orders', environment: 'development' },
        { id: 9, name: 'orders', environment: 'staging' },
      ],
    }, actor)).resolves.toMatchObject({ type: 'instance', error: 'AMBIGUOUS_INSTANCE_NAME' });
  });

  it('does not reveal a second environment to a caller who can write only one', async () => {
    const actor = { username: 'dba', roles: ['dba'], permissions: ['instance:update'], instanceScopes: { 8: 'read-write' }, sessionVersion: 1, requestId: 'r' } as any;
    await expect(resolveToolResource('slide_update_db_config', { instance_name: 'orders' }, {
      findInstanceIdByName: async () => 8,
      listAvailableInstancesByNormalizedName: async () => [
        { id: 8, name: 'orders', environment: 'development' },
        { id: 9, name: 'orders', environment: 'staging' },
      ],
    }, actor)).resolves.toMatchObject({ type: 'instance', error: 'RESOURCE_NOT_FOUND' });
  });

  it('marks invalid and unknown resource references as resolution failures', async () => {
    expect(resolveToolResourceFromArgs('query_metrics', { instance_id: -1 }))
      .toMatchObject({ error: 'RESOURCE_INVALID' });
    await expect(resolveToolResource(
      'slide_update_db_config',
      { instance_name: 'missing' },
      { findInstanceIdByName: async () => null },
    )).resolves.toMatchObject({ error: 'RESOURCE_NOT_FOUND' });
  });

  it('binds cross-resource tool arguments to the concrete resource subject', () => {
    expect(resolveToolResourceFromArgs('diagnose_resource', { resourceType: 'network_device', resourceId: 17 }))
      .toMatchObject({ type: 'network_device', networkDeviceId: 17 });
    expect(resolveToolResourceFromArgs('diagnose_resource', { resourceType: 'server', resourceId: 0 }))
      .toMatchObject({ type: 'none', error: 'RESOURCE_INVALID' });
  });

  it('resolves Tier 1 CRUD and probe tool resource targets', () => {
    expect(resolveToolResourceFromArgs('slide_add_database', { host: '10.0.0.8', port: 3306 }))
      .toEqual({ type: 'database-target', databaseTarget: { host: '10.0.0.8', port: 3306 } });
    expect(resolveToolResourceFromArgs('slide_add_database', { host: '10.0.0.8' }))
      .toMatchObject({ type: 'database-target', error: 'RESOURCE_INVALID' });
    expect(resolveToolResourceFromArgs('slide_delete_database', { instance_id: 14 }))
      .toEqual({ type: 'instance', instanceId: 14 });
    expect(resolveToolResourceFromArgs('slide_probe_database', { instance_id: 14 }))
      .toEqual({ type: 'instance', instanceId: 14 });
    expect(resolveToolResourceFromArgs('slide_add_server', { host: '10.0.0.9', os_type: 'rhel' }))
      .toEqual({ type: 'server' });
    expect(resolveToolResourceFromArgs('slide_update_server', { server_id: 22 }))
      .toEqual({ type: 'server', serverId: 22 });
    expect(resolveToolResourceFromArgs('slide_delete_server', { server_id: 22 }))
      .toEqual({ type: 'server', serverId: 22 });
    expect(resolveToolResourceFromArgs('slide_update_network_device', { network_device_id: 31 }))
      .toEqual({ type: 'network_device', networkDeviceId: 31 });
    expect(resolveToolResourceFromArgs('slide_delete_network_device', { network_device_id: 31 }))
      .toEqual({ type: 'network_device', networkDeviceId: 31 });
  });

  it('resolves slide_adopt_monitor concrete targets for link mode and typed resources for create mode', () => {
    expect(resolveToolResourceFromArgs('slide_adopt_monitor', { monitorId: 10, mode: 'create', resourceKind: 'instance' }))
      .toEqual({ type: 'instance' });
    expect(resolveToolResourceFromArgs('slide_adopt_monitor', { monitorId: 10, mode: 'create', resourceKind: 'server' }))
      .toEqual({ type: 'server' });
    expect(resolveToolResourceFromArgs('slide_adopt_monitor', { monitorId: 10, mode: 'create', resourceKind: 'network-device' }))
      .toEqual({ type: 'network_device' });
    expect(resolveToolResourceFromArgs('slide_adopt_monitor', { monitorId: 10, mode: 'link', resourceKind: 'instance', resourceId: 99 }))
      .toEqual({ type: 'instance', instanceId: 99 });
    expect(resolveToolResourceFromArgs('slide_adopt_monitor', { monitorId: 10, mode: 'link', resourceKind: 'server', resourceId: 88 }))
      .toEqual({ type: 'server', serverId: 88 });
    expect(resolveToolResourceFromArgs('slide_adopt_monitor', { monitorId: 10, mode: 'link', resourceKind: 'network-device', resourceId: 77 }))
      .toEqual({ type: 'network_device', networkDeviceId: 77 });
    expect(resolveToolResourceFromArgs('slide_adopt_monitor', { monitorId: 10, mode: 'link', resourceKind: 'server' }))
      .toMatchObject({ type: 'none', error: 'RESOURCE_INVALID' });
    expect(resolveToolResourceFromArgs('slide_adopt_monitor', { monitorId: 10, mode: 'unknown', resourceKind: 'server' }))
      .toMatchObject({ type: 'none', error: 'RESOURCE_INVALID' });
  });
});

// GitHub #623 / OCR-1364 / #1186: all evidence tools must carry a concrete policy subject.
describe.each([
  'get_evidence_bundle',
  'get_evidence_item',
  'evaluate_evidence',
  'record_evidence_decision',
  'verify_operation_recovery',
  'slide_sync_monitor',
  'slide_rebuild_monitor',
])('%s resource scope', (toolName) => {
  it.each([
    ['instance', 'instanceId'], ['server', 'serverId'], ['network_device', 'networkDeviceId'],
  ])('resolves %s', (resourceType, key) => {
    expect(resolveToolResourceFromArgs(toolName, { resourceType, resourceId: 12 }))
      .toEqual({ type: resourceType, [key]: 12 });
  });
  it.each([
    {}, { resourceId: 12 }, { resourceType: 'server' },
    { resourceType: 'unknown', resourceId: 12 },
    { resourceType: ['instance'], resourceId: 12 },
    { resourceType: ['server'], resourceId: 12 },
    { resourceType: ['network_device'], resourceId: 12 },
    { resourceType: {}, resourceId: 12 },
    ...[0, -1, 1.5, '12', null, Number.MAX_SAFE_INTEGER + 1].map(resourceId => ({ resourceType: 'server', resourceId })),
  ])('rejects invalid or missing reference %j', (args) => {
    expect(resolveToolResourceFromArgs(toolName, args)).toMatchObject({ error: 'RESOURCE_INVALID' });
  });

  it('ignores extraneous instance_name on resolved server or network_device subjects', async () => {
    const findInstanceIdByName = vi.fn().mockResolvedValue(99);
    await expect(resolveToolResource(
      toolName,
      { resourceType: 'server', resourceId: 5, instance_name: 'orders-prod' },
      { findInstanceIdByName },
    )).resolves.toEqual({ type: 'server', serverId: 5 });
    expect(findInstanceIdByName).not.toHaveBeenCalled();
  });
});
