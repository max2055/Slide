import { describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../../auth/actor-context.js';
import type { Pool } from 'mysql2/promise';
import { AsyncKeyMutex, extractMonitorOverrides, InventoryActionError, ManagedInventoryService } from './inventory-service.js';

const adminActor: ActorContext = {
  userId: 1,
  username: 'admin',
  roles: ['admin'],
  permissions: ['admin:*'],
  instanceScopes: {},
  sessionVersion: 1,
  requestId: 'req-1',
};

describe('AsyncKeyMutex', () => {
  it('acquires monitor:* locks before resource:* locks in sorted order without deadlocking', async () => {
    const mutex = new AsyncKeyMutex();
    const order: string[] = [];
    await Promise.all([
      mutex.runExclusive(['resource:instance:2', 'monitor:10'], async () => {
        order.push('a-start');
        await new Promise((r) => setTimeout(r, 15));
        order.push('a-end');
      }),
      mutex.runExclusive(['monitor:10', 'resource:instance:2'], async () => {
        order.push('b-start');
        await new Promise((r) => setTimeout(r, 10));
        order.push('b-end');
      }),
    ]);
    expect(order).toEqual(['a-start', 'a-end', 'b-start', 'b-end']);
  });
});

describe('extractMonitorOverrides', () => {
  it('strips and validates override fields, unbracketing IPv6 and rejecting invalid values', () => {
    const res = extractMonitorOverrides({
      name: 'db1',
      hertzbeat_collection_interval: 120,
      hertzbeat_monitor_host: '[2001:db8::1]',
      hertzbeat_monitor_port: '3307',
    });
    expect(res.stripped).toEqual({ name: 'db1' });
    expect(res.overrides).toEqual({
      collectionInterval: 120,
      monitorHost: '2001:db8::1',
      monitorPort: 3307,
      hasOverrideChange: true,
      hostOrPortChanged: true,
    });
    expect(() => extractMonitorOverrides({ hertzbeat_collection_interval: 5 })).toThrow('MONITOR_INTERVAL_INVALID');
    expect(() => extractMonitorOverrides({ hertzbeat_collection_interval: [60] })).toThrow('MONITOR_INTERVAL_INVALID');
    expect(() => extractMonitorOverrides({ hertzbeat_monitor_port: 70000 })).toThrow('MONITOR_PORT_INVALID');
    expect(() => extractMonitorOverrides({ hertzbeat_monitor_port: true })).toThrow('MONITOR_PORT_INVALID');
    expect(() => extractMonitorOverrides({ hertzbeat_monitor_host: 'bad/host' })).toThrow('MONITOR_HOST_INVALID');
    expect(() => extractMonitorOverrides({ hertzbeat_monitor_host: '[]' })).toThrow('MONITOR_HOST_INVALID');
  });
});

describe('ManagedInventoryService', () => {
  it('rejects service principals and resource-bounded actors on inventory routes', async () => {
    const svc = new ManagedInventoryService({ resolve: async () => null, inspectConfigState: async () => 'absent' }, () => null);
    const serviceActor: ActorContext = { ...adminActor, principalKind: 'service' };
    const boundedActor: ActorContext = { ...adminActor, resourceBoundary: { kind: 'instance', id: 1 } as never };
    await expect(svc.listUnclaimed(serviceActor)).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    await expect(svc.adoptMonitor(boundedActor, { monitorId: 1, mode: 'create', resourceKind: 'instance' }))
      .rejects.toBeInstanceOf(InventoryActionError);
  });

  it('enforces RBAC before resolveDbRuntime and blocks developer/cross-host link escalation (P0-1)', async () => {
    const resolve = vi.fn(async () => null);
    const svc = new ManagedInventoryService({ resolve, inspectConfigState: async () => 'absent' }, () => null);
    const viewer: ActorContext = { ...adminActor, userId: 9, username: 'viewer', roles: ['viewer'], permissions: ['instance:view'] };
    const fakeAdminPerm: ActorContext = { ...adminActor, userId: 10, username: 'ops2', roles: ['operator'], permissions: ['admin:*'] };
    const dev: ActorContext = { ...adminActor, userId: 11, username: 'dev', roles: ['developer'], permissions: ['instance:update'], instanceScopes: { 5: 'read-write' } };

    await expect(svc.listUnclaimed(viewer)).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    await expect(svc.listUnclaimed(fakeAdminPerm)).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    await expect(svc.adoptMonitor(dev, { monitorId: 1, mode: 'link', resourceKind: 'instance', resourceId: 5 }))
      .rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    expect(resolve).not.toHaveBeenCalled();

    const scopedMgr: ActorContext = { ...adminActor, userId: 12, username: 'mgr', roles: ['operator'], permissions: ['instance:manage'], instanceScopes: { 5: 'read-write' } };
    const pool = {
      execute: vi.fn(async (sql: string) => {
        if (sql.includes('UNION ALL')) return [[], []];
        if (sql.includes('FROM database_instances')) return [[{ host: '192.0.2.5', port: 3306 }], []];
        return [[], []];
      }),
    } as unknown as Pool;
    const svcLink = new ManagedInventoryService({
      resolve: async () => ({
        mode: 'db',
        sourceId: 'default',
        allowedMonitorHosts: ['192.0.2.99'],
        client: {
          getMonitor: async () => ({
            kind: 'found',
            data: {
              monitor: { id: 88, app: 'mysql', name: 'prod', instance: '192.0.2.99:3306', status: 1, intervals: 60 },
              params: [{ field: 'host', paramValue: '192.0.2.99' }, { field: 'port', paramValue: '3306' }],
            },
          }),
        },
      } as never),
      inspectConfigState: async () => 'enabled',
    }, () => pool);
    await expect(svcLink.adoptMonitor(scopedMgr, { monitorId: 88, mode: 'link', resourceKind: 'instance', resourceId: 5 }))
      .rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
  });

  it('validates optional string fields and environment on adoptMonitor before any remote call', async () => {
    const resolve = vi.fn(async () => null);
    const svc = new ManagedInventoryService({ resolve, inspectConfigState: async () => 'absent' }, () => null);
    await expect(svc.adoptMonitor(adminActor, {
      monitorId: 1, mode: 'create', resourceKind: 'instance', name: 123 as unknown as string,
    })).rejects.toMatchObject({ status: 400, code: 'HERTZBEAT_ADOPT_INVALID' });
    await expect(svc.adoptMonitor(adminActor, {
      monitorId: 1, mode: 'create', resourceKind: 'instance', environment: 'invalid' as never,
    })).rejects.toMatchObject({ status: 400, code: 'HERTZBEAT_ADOPT_INVALID' });
    expect(resolve).not.toHaveBeenCalled();
  });

  it('blocks deletion with 409 HERTZBEAT_ALERT_RULE_BOUND and never deletes non-whitelisted app (website)', async () => {
    const getMonitor = vi.fn(async () => ({
      kind: 'found' as const,
      data: { monitor: { id: 42, app: 'website', name: 'probe' }, params: [] },
    }));
    const deleteMonitors = vi.fn(async () => ({ kind: 'found' as const, data: true as const }));
    const pool = {
      execute: vi.fn(async (sql: string) => {
        if (sql.includes('FROM network_devices')) return [[{ id: 3, hertzbeat_monitor_id: 42 }], []];
        return [[], []];
      }),
    } as unknown as Pool;

    const svcBound = new ManagedInventoryService(
      { resolve: async () => ({ mode: 'db', client: { getMonitor, deleteMonitors } } as never), inspectConfigState: async () => 'enabled' },
      () => pool,
      () => ({
        SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS: JSON.stringify([
          { ruleId: 1, monitorId: 42, metricId: 'huawei_switch.availability', verifiedFromMs: 1 },
        ]),
      }),
    );
    const boundRes = await svcBound.deleteNetworkDevice(3);
    expect(boundRes).toMatchObject({ success: false, statusCode: 409, error: 'HERTZBEAT_ALERT_RULE_BOUND' });
    expect(getMonitor).not.toHaveBeenCalled();

    const dbBoundPool = {
      execute: vi.fn(async (sql: string) => {
        if (sql.includes('FROM network_devices')) return [[{ id: 3, hertzbeat_monitor_id: 42 }], []];
        if (sql.includes('FROM system_config')) {
          return [[{ config_value: JSON.stringify([{ ruleId: 2, monitorId: 42, metricId: 'huawei_switch.availability', verifiedFromMs: 1 }]) }], []];
        }
        return [[], []];
      }),
    } as unknown as Pool;
    const svcDbBound = new ManagedInventoryService(
      { resolve: async () => ({ mode: 'db', client: { getMonitor, deleteMonitors } } as never), inspectConfigState: async () => 'enabled' },
      () => dbBoundPool,
      () => ({}),
    );
    expect(await svcDbBound.deleteNetworkDevice(3)).toMatchObject({ success: false, statusCode: 409, error: 'HERTZBEAT_ALERT_RULE_BOUND' });

    const dbErrPool = {
      execute: vi.fn(async (sql: string) => {
        if (sql.includes('FROM network_devices')) return [[{ id: 3, hertzbeat_monitor_id: 42 }], []];
        if (sql.includes('FROM system_config')) throw new Error('db down');
        return [[], []];
      }),
    } as unknown as Pool;
    const svcDbErr = new ManagedInventoryService(
      { resolve: async () => ({ mode: 'db', client: { getMonitor, deleteMonitors } } as never), inspectConfigState: async () => 'enabled' },
      () => dbErrPool,
      () => ({}),
    );
    expect(await svcDbErr.deleteNetworkDevice(3)).toMatchObject({ success: false, statusCode: 409, error: 'HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE' });

    const svcMalformed = new ManagedInventoryService(
      { resolve: async () => ({ mode: 'db', client: { getMonitor, deleteMonitors } } as never), inspectConfigState: async () => 'enabled' },
      () => pool,
      () => ({ SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS: '{bad-json' }),
    );
    expect(await svcMalformed.deleteNetworkDevice(3)).toMatchObject({ success: false, statusCode: 409, error: 'HERTZBEAT_ALERT_RULE_CONFIG_INVALID' });

    const svcWebsite = new ManagedInventoryService(
      { resolve: async () => ({ mode: 'db', client: { getMonitor, deleteMonitors } } as never), inspectConfigState: async () => 'enabled' },
      () => pool,
      () => ({}),
    );
    const webRes = await svcWebsite.deleteNetworkDevice(3);
    expect(webRes).toMatchObject({ success: false, statusCode: 409, error: 'HERTZBEAT_APP_NOT_DELETABLE' });
    expect(deleteMonitors).not.toHaveBeenCalled();
  });

  it('unbinds instance columns before calling deleteLocal when deleteRemote=false and allows forceLocal on upstream outage', async () => {
    const calls: string[] = [];
    const pool = {
      execute: vi.fn(async (sql: string) => {
        if (sql.includes('SELECT id, lifecycle_state')) return [[{ id: 5, lifecycle_state: 'available', hertzbeat_monitor_id: 55 }], []];
        if (sql.includes('UPDATE database_instances SET')) {
          calls.push('unbind');
          return [{ affectedRows: 1 }, []];
        }
        return [[], []];
      }),
    } as unknown as Pool;
    const deleteMonitors = vi.fn();
    const getMonitor = vi.fn(async () => ({ kind: 'upstream_unavailable' as const, reason: 'HTTP_503' }));
    const svc = new ManagedInventoryService(
      { resolve: async () => ({ mode: 'db', client: { getMonitor, deleteMonitors } } as never), inspectConfigState: async () => 'enabled' },
      () => pool,
      () => ({}),
    );

    const unbindRes = await svc.deleteInstance(5, { deleteRemote: false }, async () => {
      calls.push('deleteLocal');
      return { success: true, state: 'deleted' };
    });
    expect(unbindRes).toMatchObject({ success: true, state: 'deleted' });
    expect(calls).toEqual(['unbind', 'deleteLocal']);
    expect(getMonitor).not.toHaveBeenCalled();
    expect(deleteMonitors).not.toHaveBeenCalled();

    const blocked = await svc.deleteInstance(5, { deleteRemote: true, forceLocal: false }, async () => ({ success: true, state: 'deleted' }));
    expect(blocked).toMatchObject({ success: false, statusCode: 409, error: 'HERTZBEAT_REMOTE_DELETE_FAILED', state: 'available', reasons: ['HERTZBEAT_REMOTE_DELETE_FAILED'], forceLocalAllowed: true });

    const forced = await svc.deleteInstance(5, { deleteRemote: true, forceLocal: true }, async () => ({ success: true, state: 'deleted' }));
    expect(forced).toMatchObject({ success: true, state: 'deleted' });

    const svcDisabled = new ManagedInventoryService(
      { resolve: async () => null, inspectConfigState: async () => 'disabled' },
      () => pool,
      () => ({}),
    );
    expect(await svcDisabled.deleteInstance(5, { deleteRemote: true, forceLocal: false }, async () => ({ success: true, state: 'deleted' })))
      .toMatchObject({ success: false, statusCode: 409, error: 'HERTZBEAT_REMOTE_DELETE_FAILED', state: 'available', reasons: ['HERTZBEAT_REMOTE_DELETE_FAILED'], forceLocalAllowed: true });
    expect(await svcDisabled.deleteInstance(5, { deleteRemote: true, forceLocal: true }, async () => ({ success: true, state: 'deleted' })))
      .toMatchObject({ success: true, state: 'deleted' });
  });

  it('reports actual DB lifecycle_state when deleteInstance pre-check rejects or monitor binding changes (#1184)', async () => {
    const makePool = (state: 'available' | 'deleting', failBindings = false) => ({
      execute: vi.fn(async (sql: string) => {
        if (sql.includes('SELECT id, lifecycle_state')) return [[{ id: 9, lifecycle_state: state, hertzbeat_monitor_id: 99 }], []];
        if (failBindings && sql.includes('FROM system_config')) throw new Error('db unavailable');
        return [[], []];
      }),
    }) as unknown as Pool;
    const runtime = { resolve: async () => ({ mode: 'db', client: { getMonitor: vi.fn(), deleteMonitors: vi.fn() } } as never), inspectConfigState: async () => 'enabled' as const };
    const boundEnv = () => ({
      SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS: JSON.stringify([{ ruleId: 1, monitorId: 99, metricId: 'mysql.availability', verifiedFromMs: 1 }]),
    });

    const deleteLocal = vi.fn(async () => ({ success: true, state: 'deleted' as const }));
    const availableBound = await new ManagedInventoryService(runtime, () => makePool('available'), boundEnv).deleteInstance(9, {}, deleteLocal);
    expect(availableBound).toMatchObject({ success: false, statusCode: 409, error: 'HERTZBEAT_ALERT_RULE_BOUND', state: 'available', reasons: ['HERTZBEAT_ALERT_RULE_BOUND'] });

    const deletingBound = await new ManagedInventoryService(runtime, () => makePool('deleting'), boundEnv).deleteInstance(9, {}, deleteLocal);
    expect(deletingBound).toMatchObject({ success: false, statusCode: 409, error: 'HERTZBEAT_ALERT_RULE_BOUND', state: 'deleting', reasons: ['HERTZBEAT_ALERT_RULE_BOUND'] });

    const unavailableBindings = await new ManagedInventoryService(runtime, () => makePool('available', true), () => ({})).deleteInstance(9, {}, deleteLocal);
    expect(unavailableBindings).toMatchObject({ success: false, statusCode: 409, error: 'HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE', state: 'available', reasons: ['HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE'] });

    let readCount = 0;
    const shiftingPool = {
      execute: vi.fn(async () => [[{ id: 9, lifecycle_state: 'available', hertzbeat_monitor_id: 100 + (++readCount) }], []]),
    } as unknown as Pool;
    const changed = await new ManagedInventoryService(runtime, () => shiftingPool, () => ({})).deleteInstance(9, {}, deleteLocal);
    expect(changed).toEqual({ success: false, statusCode: 409, error: 'RESOURCE_STATE_CHANGED', state: 'available', reasons: ['RESOURCE_STATE_CHANGED'] });
    expect(deleteLocal).not.toHaveBeenCalled();
  });

  it('re-pushes credentials on syncResource retry when CREDENTIAL_ error or Slide-owned (P1-4)', async () => {
    const pool = {
      execute: vi.fn(async (sql: string) => {
        if (sql.includes('SELECT id, hertzbeat_monitor_id')) return [[{ id: 7, hertzbeat_monitor_id: 77 }], []];
        if (sql.includes('SELECT * FROM servers')) return [[{ id: 7, hertzbeat_monitor_id: 77, hertzbeat_sync_status: 'sync_failed', hertzbeat_owner_key: null, hertzbeat_last_error: 'CREDENTIAL_HTTP_503' }], []];
        return [[], []];
      }),
    } as unknown as Pool;
    const svc = new ManagedInventoryService({
      resolve: async () => ({
        mode: 'db',
        client: { getMonitor: async () => ({ kind: 'found', data: { monitor: { id: 77, status: 1, app: 'linux' }, params: [] } }) },
      } as never),
      inspectConfigState: async () => 'enabled',
    }, () => pool);
    const spy = vi.spyOn(svc, 'syncServerUpdate').mockResolvedValue({ synced: true, syncStatus: 'synced', monitorId: 77 });
    await svc.syncResource(adminActor, 'server', 7);
    expect(spy).toHaveBeenCalledWith(7, { monitorRelevantChanged: true, credentialsChanged: true });
  });

  it('rejects adoptMonitor create for network-device pointing at loopback/metadata (P1-2)', async () => {
    const pool = {
      execute: vi.fn(async () => [[], []]),
    } as unknown as Pool;
    const svc = new ManagedInventoryService({
      resolve: async () => ({
        mode: 'db',
        sourceId: 'default',
        allowedMonitorHosts: [],
        client: {
          getMonitor: async () => ({
            kind: 'found',
            data: {
              monitor: { id: 12, app: 'huawei_switch', name: 'bad-sw', instance: '169.254.169.254:161', status: 1, intervals: 60 },
              params: [{ field: 'host', paramValue: '169.254.169.254' }, { field: 'port', paramValue: '161' }],
            },
          }),
        },
      } as never),
      inspectConfigState: async () => 'enabled',
    }, () => pool);
    await expect(svc.adoptMonitor(adminActor, { monitorId: 12, mode: 'create', resourceKind: 'network-device', vendor: 'huawei' }))
      .rejects.toMatchObject({ status: 400 });
  });

  it('sends detected: false on create and attaches monitorId to newly added params on update', async () => {
    const pool = { execute: vi.fn(async () => [{ affectedRows: 1 }, []]) } as unknown as Pool;
    const createMonitor = vi.fn(async () => ({ kind: 'found', data: 77 }));
    const getMonitor = vi.fn(async () => ({
      kind: 'found',
      data: {
        monitor: { id: 77, app: 'huawei_switch', name: 'sw', instance: '192.0.2.10:161', status: 1, intervals: 60 },
        params: [{ id: 1, monitorId: 77, field: 'host', type: 1, paramValue: '192.0.2.10' }],
      },
    }));
    const updateMonitor = vi.fn(async () => ({ kind: 'found', data: undefined }));
    const client = {
      findMonitorByOwnerKey: vi.fn(async () => ({ kind: 'found', data: null })),
      createMonitor,
      getMonitor,
      updateMonitor,
    };
    const svc = new ManagedInventoryService({
      resolve: async () => ({ mode: 'db', sourceId: 'default', allowedMonitorHosts: [], client } as never),
      inspectConfigState: async () => 'enabled',
    }, () => pool);

    const created = await (svc as any).pushCreateOrDedup(
      pool, client, 'network-device', 4, 'sw', 'owner-4', 'huawei_switch', '192.0.2.10', 161, 60,
      [{ field: 'host', type: 1, paramValue: '192.0.2.10' }],
    );
    expect(created).toMatchObject({ synced: true, monitorId: 77 });
    expect(createMonitor).toHaveBeenCalledWith('huawei_switch', expect.objectContaining({ detected: false }), 'owner-4', expect.any(String));

    const updated = await (svc as any).pushUpdateExisting(
      pool, client, 'network-device', 4, 77, '192.0.2.10', 161, 60,
      [
        { field: 'host', type: 1, paramValue: '192.0.2.10' },
        { field: 'username', type: 1, paramValue: 'snmp-v3-user' },
      ],
      true,
    );
    expect(updated).toMatchObject({ synced: true, monitorId: 77 });
    expect(updateMonitor).toHaveBeenCalledWith(expect.objectContaining({
      params: expect.arrayContaining([
        expect.objectContaining({ field: 'username', monitorId: 77, paramValue: 'snmp-v3-user' }),
      ]),
    }));
  });
});
