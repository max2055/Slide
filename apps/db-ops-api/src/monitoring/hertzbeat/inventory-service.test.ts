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
    expect(() => extractMonitorOverrides({ hertzbeat_monitor_port: 70000 })).toThrow('MONITOR_PORT_INVALID');
    expect(() => extractMonitorOverrides({ hertzbeat_monitor_host: 'bad/host' })).toThrow('MONITOR_HOST_INVALID');
  });
});

describe('ManagedInventoryService', () => {
  it('rejects service principals and resource-bounded actors on inventory routes', async () => {
    const svc = new ManagedInventoryService({ resolve: async () => null }, () => null);
    const serviceActor: ActorContext = { ...adminActor, principalKind: 'service' };
    const boundedActor: ActorContext = { ...adminActor, resourceBoundary: { kind: 'instance', id: 1 } as never };
    await expect(svc.listUnclaimed(serviceActor)).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    await expect(svc.adoptMonitor(boundedActor, { monitorId: 1, mode: 'create', resourceKind: 'instance' }))
      .rejects.toBeInstanceOf(InventoryActionError);
  });

  it('validates optional string fields and environment on adoptMonitor before any remote call', async () => {
    const resolve = vi.fn(async () => null);
    const svc = new ManagedInventoryService({ resolve }, () => null);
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
      { resolve: async () => ({ mode: 'db', client: { getMonitor, deleteMonitors } } as never) },
      () => pool,
      () => ({ SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS: JSON.stringify([{ ruleId: 1, monitorId: 42 }]) }),
    );
    const boundRes = await svcBound.deleteNetworkDevice(3);
    expect(boundRes).toMatchObject({ success: false, statusCode: 409, error: 'HERTZBEAT_ALERT_RULE_BOUND' });
    expect(getMonitor).not.toHaveBeenCalled();

    const svcWebsite = new ManagedInventoryService(
      { resolve: async () => ({ mode: 'db', client: { getMonitor, deleteMonitors } } as never) },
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
      { resolve: async () => ({ mode: 'db', client: { getMonitor, deleteMonitors } } as never) },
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
    expect(blocked).toMatchObject({ success: false, statusCode: 409, error: 'HERTZBEAT_REMOTE_DELETE_FAILED', forceLocalAllowed: true });

    const forced = await svc.deleteInstance(5, { deleteRemote: true, forceLocal: true }, async () => ({ success: true, state: 'deleted' }));
    expect(forced).toMatchObject({ success: true, state: 'deleted' });
  });
});
