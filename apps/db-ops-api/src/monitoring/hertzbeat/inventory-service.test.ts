import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'mysql2/promise';
import { auditLogManager } from '../../audit/audit-log.js';
import type { ActorContext } from '../../auth/actor-context.js';
import { instanceDatabaseService } from '../../instance-database-service.js';
import { networkDeviceDatabaseService } from '../../network-devices/network-device-database-service.js';
import { serverDatabaseService } from '../../server-database-service.js';
import { createTestActor } from '../../../tests/helpers/index.js';
import { AsyncKeyMutex, extractMonitorOverrides, InventoryActionError, ManagedInventoryService } from './inventory-service.js';

const adminActor: ActorContext = createTestActor({ userId: 1, username: 'admin', roles: ['admin'], permissions: ['admin:*'], requestId: 'req-1' });
const mkActor = (overrides: Partial<ActorContext>): ActorContext => ({ ...adminActor, userId: 20, username: 'ops', roles: ['operator'], permissions: [], ...overrides });
const okFound = <T,>(data: T) => ({ kind: 'found' as const, data });
const mkPool = (
  exec: (sql: string, params?: unknown[]) => Promise<unknown> = async () => [[], []],
  conn?: Record<string, unknown>,
) => ({ execute: vi.fn(exec), ...(conn ? { getConnection: vi.fn(async () => conn) } : {}) }) as unknown as Pool;
const mkConn = (exec: (sql: string, params?: unknown[]) => Promise<unknown>) => ({
  beginTransaction: vi.fn(async () => undefined),
  execute: vi.fn(exec),
  commit: vi.fn(async () => undefined),
  rollback: vi.fn(async () => undefined),
  release: vi.fn(),
});
const mkSvc = (opts: {
  client?: Record<string, unknown>;
  pool?: Pool | null;
  state?: 'enabled' | 'disabled' | 'absent' | 'error';
  env?: Record<string, string>;
  sourceId?: string | (() => string);
  allowedMonitorHosts?: string[];
  onChange?: (listener: () => void) => () => void;
  now?: () => number;
  deps?: Record<string, unknown>;
  resolve?: () => Promise<unknown>;
} = {}) => new ManagedInventoryService(
  {
    resolve: (opts.resolve ?? (opts.client
      ? async () => ({
        mode: 'db',
        sourceId: typeof opts.sourceId === 'function' ? opts.sourceId() : (opts.sourceId ?? 'default'),
        allowedMonitorHosts: opts.allowedMonitorHosts ?? [],
        client: opts.client,
      })
      : async () => null)) as never,
    inspectConfigState: async () => opts.state ?? (opts.client ? 'enabled' : 'absent'),
    ...(opts.onChange ? { onChange: opts.onChange } : {}),
  },
  () => (opts.pool === undefined ? mkPool() : opts.pool),
  () => opts.env ?? {},
  opts.now,
  opts.deps as never,
);
const mkParam = (id: number, monitorId: number, field: string, type: number, paramValue: string | null) => ({ id, monitorId, field, type, paramValue });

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
    const res = extractMonitorOverrides({ name: 'db1', hertzbeat_collection_interval: 120, hertzbeat_monitor_host: '[2001:db8::1]', hertzbeat_monitor_port: '3307' });
    expect(res.stripped).toEqual({ name: 'db1' });
    expect(res.overrides).toEqual({ collectionInterval: 120, monitorHost: '2001:db8::1', monitorPort: 3307, hasOverrideChange: true, hostOrPortChanged: true });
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
    const svc = mkSvc({ pool: null });
    await expect(svc.listUnclaimed({ ...adminActor, principalKind: 'service' })).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    await expect(svc.adoptMonitor({ ...adminActor, resourceBoundary: { kind: 'instance', id: 1 } as never }, { monitorId: 1, mode: 'create', resourceKind: 'instance' }))
      .rejects.toBeInstanceOf(InventoryActionError);
  });

  it('enforces RBAC before resolveDbRuntime and blocks developer/cross-host link escalation (P0-1)', async () => {
    const resolve = vi.fn(async () => null);
    const svc = mkSvc({ resolve, pool: null });
    const viewer = mkActor({ userId: 9, username: 'viewer', roles: ['viewer'], permissions: ['instance:view'] });
    const fakeAdminPerm = mkActor({ userId: 10, username: 'ops2', permissions: ['admin:*'] });
    const dev = mkActor({ userId: 11, username: 'dev', roles: ['developer'], permissions: ['instance:update'], instanceScopes: { 5: 'read-write' } });

    await expect(svc.listUnclaimed(viewer)).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    await expect(svc.listUnclaimed(fakeAdminPerm)).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    await expect(svc.adoptMonitor(dev, { monitorId: 1, mode: 'link', resourceKind: 'instance', resourceId: 5 }))
      .rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    expect(resolve).not.toHaveBeenCalled();

    const scopedMgr = mkActor({ userId: 12, username: 'mgr', permissions: ['instance:manage'], instanceScopes: { 5: 'read-write' } });
    const pool = mkPool(async (sql) => (sql.includes('FROM database_instances') && !sql.includes('UNION ALL') ? [[{ host: '192.0.2.5', port: 3306 }], []] : [[], []]));
    const svcLink = mkSvc({
      pool,
      allowedMonitorHosts: ['192.0.2.99'],
      client: {
        getMonitor: async () => okFound({
          monitor: { id: 88, app: 'mysql', name: 'prod', instance: '192.0.2.99:3306', status: 1, intervals: 60 },
          params: [{ field: 'host', paramValue: '192.0.2.99' }, { field: 'port', paramValue: '3306' }],
        }),
      },
    });
    await expect(svcLink.adoptMonitor(scopedMgr, { monitorId: 88, mode: 'link', resourceKind: 'instance', resourceId: 5 }))
      .rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
  });

  it('validates optional string fields and environment on adoptMonitor before any remote call', async () => {
    const resolve = vi.fn(async () => null);
    const svc = mkSvc({ resolve, pool: null });
    await expect(svc.adoptMonitor(adminActor, { monitorId: 1, mode: 'create', resourceKind: 'instance', name: 123 as unknown as string }))
      .rejects.toMatchObject({ status: 400, code: 'HERTZBEAT_ADOPT_INVALID' });
    await expect(svc.adoptMonitor(adminActor, { monitorId: 1, mode: 'create', resourceKind: 'instance', environment: 'invalid' as never }))
      .rejects.toMatchObject({ status: 400, code: 'HERTZBEAT_ADOPT_INVALID' });
    expect(resolve).not.toHaveBeenCalled();
  });

  it('blocks deletion with 409 HERTZBEAT_ALERT_RULE_BOUND and never deletes non-whitelisted app (website)', async () => {
    const getMonitor = vi.fn(async () => okFound({ monitor: { id: 42, app: 'website', name: 'probe' }, params: [] }));
    const deleteMonitors = vi.fn(async () => okFound(true as const));
    const client = { getMonitor, deleteMonitors };
    const mkNetPool = (onSysCfg?: () => unknown) => mkPool(async (sql) => {
      if (sql.includes('FROM network_devices')) return [[{ id: 3, hertzbeat_monitor_id: 42 }], []];
      if (sql.includes('FROM system_config') && onSysCfg) return onSysCfg();
      return [[], []];
    });
    const pool = mkNetPool();

    const boundRes = await mkSvc({
      client,
      pool,
      env: { SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS: JSON.stringify([{ ruleId: 1, monitorId: 42, metricId: 'huawei_switch.availability', verifiedFromMs: 1 }]) },
    }).deleteNetworkDevice(3);
    expect(boundRes).toMatchObject({ success: false, statusCode: 409, error: 'HERTZBEAT_ALERT_RULE_BOUND' });
    expect(getMonitor).not.toHaveBeenCalled();

    const dbBoundPool = mkNetPool(() => [[{ config_value: JSON.stringify([{ ruleId: 2, monitorId: 42, metricId: 'huawei_switch.availability', verifiedFromMs: 1 }]) }], []]);
    expect(await mkSvc({ client, pool: dbBoundPool }).deleteNetworkDevice(3)).toMatchObject({ success: false, statusCode: 409, error: 'HERTZBEAT_ALERT_RULE_BOUND' });

    const dbErrPool = mkNetPool(() => { throw new Error('db down'); });
    expect(await mkSvc({ client, pool: dbErrPool }).deleteNetworkDevice(3)).toMatchObject({ success: false, statusCode: 409, error: 'HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE' });

    expect(await mkSvc({ client, pool, env: { SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS: '{bad-json' } }).deleteNetworkDevice(3))
      .toMatchObject({ success: false, statusCode: 409, error: 'HERTZBEAT_ALERT_RULE_CONFIG_INVALID' });

    const webRes = await mkSvc({ client, pool }).deleteNetworkDevice(3);
    expect(webRes).toMatchObject({ success: false, statusCode: 409, error: 'HERTZBEAT_APP_NOT_DELETABLE' });
    expect(deleteMonitors).not.toHaveBeenCalled();
  });

  it('unbinds instance columns before calling deleteLocal when deleteRemote=false and allows forceLocal on upstream outage', async () => {
    const calls: string[] = [];
    const pool = mkPool(async (sql) => {
      if (sql.includes('SELECT id, lifecycle_state')) return [[{ id: 5, lifecycle_state: 'available', hertzbeat_monitor_id: 55 }], []];
      if (sql.includes('UPDATE database_instances SET')) { calls.push('unbind'); return [{ affectedRows: 1 }, []]; }
      return [[], []];
    });
    const deleteMonitors = vi.fn();
    const getMonitor = vi.fn(async () => ({ kind: 'upstream_unavailable' as const, reason: 'HTTP_503' }));
    const svc = mkSvc({ client: { getMonitor, deleteMonitors }, pool });
    const delOk = async () => ({ success: true, state: 'deleted' as const });

    const unbindRes = await svc.deleteInstance(5, { deleteRemote: false }, async () => { calls.push('deleteLocal'); return delOk(); });
    expect(unbindRes).toMatchObject({ success: true, state: 'deleted' });
    expect(calls).toEqual(['unbind', 'deleteLocal']);
    expect(getMonitor).not.toHaveBeenCalled();
    expect(deleteMonitors).not.toHaveBeenCalled();

    const blockedExpect = { success: false, statusCode: 409, error: 'HERTZBEAT_REMOTE_DELETE_FAILED', state: 'available', reasons: ['HERTZBEAT_REMOTE_DELETE_FAILED'], forceLocalAllowed: true };
    expect(await svc.deleteInstance(5, { deleteRemote: true, forceLocal: false }, delOk)).toMatchObject(blockedExpect);
    expect(await svc.deleteInstance(5, { deleteRemote: true, forceLocal: true }, delOk)).toMatchObject({ success: true, state: 'deleted' });

    const svcDisabled = mkSvc({ state: 'disabled', pool });
    expect(await svcDisabled.deleteInstance(5, { deleteRemote: true, forceLocal: false }, delOk)).toMatchObject(blockedExpect);
    expect(await svcDisabled.deleteInstance(5, { deleteRemote: true, forceLocal: true }, delOk)).toMatchObject({ success: true, state: 'deleted' });
  });

  it('reports actual DB lifecycle_state when deleteInstance pre-check rejects or monitor binding changes (#1184)', async () => {
    const makePool = (state: 'available' | 'deleting', failBindings = false) => mkPool(async (sql) => {
      if (sql.includes('SELECT id, lifecycle_state')) return [[{ id: 9, lifecycle_state: state, hertzbeat_monitor_id: 99 }], []];
      if (failBindings && sql.includes('FROM system_config')) throw new Error('db unavailable');
      return [[], []];
    });
    const client = { getMonitor: vi.fn(), deleteMonitors: vi.fn() };
    const boundEnv = { SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS: JSON.stringify([{ ruleId: 1, monitorId: 99, metricId: 'mysql.availability', verifiedFromMs: 1 }]) };
    const deleteLocal = vi.fn(async () => ({ success: true, state: 'deleted' as const }));

    expect(await mkSvc({ client, pool: makePool('available'), env: boundEnv }).deleteInstance(9, {}, deleteLocal))
      .toMatchObject({ success: false, statusCode: 409, error: 'HERTZBEAT_ALERT_RULE_BOUND', state: 'available', reasons: ['HERTZBEAT_ALERT_RULE_BOUND'] });
    expect(await mkSvc({ client, pool: makePool('deleting'), env: boundEnv }).deleteInstance(9, {}, deleteLocal))
      .toMatchObject({ success: false, statusCode: 409, error: 'HERTZBEAT_ALERT_RULE_BOUND', state: 'deleting', reasons: ['HERTZBEAT_ALERT_RULE_BOUND'] });
    expect(await mkSvc({ client, pool: makePool('available', true) }).deleteInstance(9, {}, deleteLocal))
      .toMatchObject({ success: false, statusCode: 409, error: 'HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE', state: 'available', reasons: ['HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE'] });

    let readCount = 0;
    const shiftingPool = mkPool(async () => [[{ id: 9, lifecycle_state: 'available', hertzbeat_monitor_id: 100 + (++readCount) }], []]);
    expect(await mkSvc({ client, pool: shiftingPool }).deleteInstance(9, {}, deleteLocal))
      .toEqual({ success: false, statusCode: 409, error: 'RESOURCE_STATE_CHANGED', state: 'available', reasons: ['RESOURCE_STATE_CHANGED'] });
    expect(deleteLocal).not.toHaveBeenCalled();
  });

  it('re-pushes credentials on syncResource retry when CREDENTIAL_ error or Slide-owned (P1-4)', async () => {
    const pool = mkPool(async (sql) => {
      if (sql.includes('SELECT id, hertzbeat_monitor_id')) return [[{ id: 7, hertzbeat_monitor_id: 77 }], []];
      if (sql.includes('SELECT * FROM servers')) return [[{ id: 7, hertzbeat_monitor_id: 77, hertzbeat_sync_status: 'sync_failed', hertzbeat_owner_key: null, hertzbeat_last_error: 'CREDENTIAL_HTTP_503' }], []];
      return [[], []];
    });
    const svc = mkSvc({ pool, client: { getMonitor: async () => okFound({ monitor: { id: 77, status: 1, app: 'linux' }, params: [] }) } });
    const spy = vi.spyOn(svc, 'syncServerUpdate').mockResolvedValue({ synced: true, syncStatus: 'synced', monitorId: 77 });
    await svc.syncResource(adminActor, 'server', 7);
    expect(spy).toHaveBeenCalledWith(7, { monitorRelevantChanged: true, credentialsChanged: true });
  });

  it('rejects adoptMonitor create for network-device pointing at loopback/metadata (P1-2)', async () => {
    const svc = mkSvc({
      client: {
        getMonitor: async () => okFound({
          monitor: { id: 12, app: 'huawei_switch', name: 'bad-sw', instance: '169.254.169.254:161', status: 1, intervals: 60 },
          params: [{ field: 'host', paramValue: '169.254.169.254' }, { field: 'port', paramValue: '161' }],
        }),
      },
    });
    await expect(svc.adoptMonitor(adminActor, { monitorId: 12, mode: 'create', resourceKind: 'network-device', vendor: 'huawei' })).rejects.toMatchObject({ status: 400 });
  });

  it('sends detected: false on create and attaches monitorId to newly added params on update', async () => {
    const pool = mkPool(async () => [{ affectedRows: 1 }, []]);
    const createMonitor = vi.fn(async () => okFound(77));
    const getMonitor = vi.fn(async () => okFound({
      monitor: { id: 77, app: 'huawei_switch', name: 'sw', instance: '192.0.2.10:161', status: 1, intervals: 60 },
      params: [mkParam(1, 77, 'host', 1, '192.0.2.10')],
    }));
    const updateMonitor = vi.fn(async () => okFound(undefined));
    const client = { findMonitorByOwnerKey: vi.fn(async () => okFound(null)), createMonitor, getMonitor, updateMonitor };
    const svc = mkSvc({ client, pool });

    const created = await (svc as any).pushCreateOrDedup(pool, client, 'network-device', 4, 'sw', 'owner-4', 'huawei_switch', '192.0.2.10', 161, 60, [{ field: 'host', type: 1, paramValue: '192.0.2.10' }]);
    expect(created).toMatchObject({ synced: true, monitorId: 77 });
    expect(createMonitor).toHaveBeenCalledWith('huawei_switch', expect.objectContaining({ detected: false }), 'owner-4', expect.any(String));

    const updated = await (svc as any).pushUpdateExisting(
      pool, client, 'network-device', 4, 77, '192.0.2.10', 161,
      [{ field: 'host', type: 1, paramValue: '192.0.2.10' }, { field: 'username', type: 1, paramValue: 'snmp-v3-user' }],
      true,
    );
    expect(updated).toMatchObject({ synced: true, monitorId: 77 });
    expect(updateMonitor).toHaveBeenCalledWith(expect.objectContaining({
      params: expect.arrayContaining([expect.objectContaining({ field: 'username', monitorId: 77, paramValue: 'snmp-v3-user' })]),
    }));
  });

  it('clears omitted huawei_switch type=1 SNMP fields to null on syncNetworkDeviceUpdate and keeps null rows on non-credential edits', async () => {
    const deviceRow = {
      id: 4, name: 'sw-core-1', host: '192.0.2.1', vendor: 'huawei', snmp_port: 161, lifecycle_state: 'available',
      hertzbeat_monitor_id: 77, hertzbeat_app: 'huawei_switch', hertzbeat_sync_status: 'synced', hertzbeat_owner_key: 'owner-4',
      hertzbeat_collection_interval: 60, hertzbeat_monitor_host: null, hertzbeat_monitor_port: null,
    };
    const pool = mkPool(async (sql) => (sql.includes('SELECT * FROM network_devices') ? [[deviceRow], []] : [{ affectedRows: 1 }, []]));
    let remoteParams = [
      mkParam(1, 77, 'host', 1, '192.0.2.1'), mkParam(2, 77, 'port', 0, '161'), mkParam(3, 77, 'timeout', 0, '6000'),
      mkParam(4, 77, 'snmpVersion', 1, '3'), mkParam(5, 77, 'username', 1, 'dummy-snmp-user'),
      mkParam(6, 77, 'authPasswordEncryption', 1, '1'), mkParam(7, 77, 'authPassphrase', 1, 'dummy-auth-val-1'),
      mkParam(8, 77, 'privPasswordEncryption', 1, '1'), mkParam(9, 77, 'privPassphrase', 1, 'dummy-priv-val-1'),
    ];
    const getMonitor = vi.fn(async () => okFound({
      monitor: { id: 77, app: 'huawei_switch', name: 'sw-core-1', instance: '192.0.2.1:161', status: 0, intervals: 60 },
      params: remoteParams.map((p) => ({ ...p })),
    }));
    const updateMonitor = vi.fn(async (payload: { params: typeof remoteParams }) => {
      remoteParams = payload.params.map((p, idx) => ({ ...p, id: p.id ?? 100 + idx }));
      return okFound(true as const);
    });
    const svc = mkSvc({ client: { getMonitor, updateMonitor }, pool });
    const credSpy = vi.spyOn(networkDeviceDatabaseService, 'getCredentials');
    try {
      credSpy.mockImplementation(async (_id, protocol) => (protocol === 'snmpv2c' ? { protocol: 'snmpv2c', username: '', community: 'dummy-comm-1' } : null));
      expect(await svc.syncNetworkDeviceUpdate(4, { credentialsChanged: true })).toMatchObject({ synced: true, syncStatus: 'synced', monitorId: 77 });
      expect(updateMonitor.mock.calls[0][0].params).toEqual(expect.arrayContaining([
        mkParam(1, 77, 'host', 1, '192.0.2.1'), mkParam(2, 77, 'port', 0, '161'), mkParam(3, 77, 'timeout', 0, '6000'),
        mkParam(4, 77, 'snmpVersion', 1, '1'), mkParam(5, 77, 'username', 1, null), mkParam(6, 77, 'authPasswordEncryption', 1, null),
        mkParam(7, 77, 'authPassphrase', 1, null), mkParam(8, 77, 'privPasswordEncryption', 1, null),
        mkParam(9, 77, 'privPassphrase', 1, null), { monitorId: 77, field: 'community', type: 1, paramValue: 'dummy-comm-1' },
      ]));

      credSpy.mockImplementation(async (_id, protocol) => (protocol === 'snmpv2c' ? { protocol: 'snmpv2c', username: '', community: 'should-not-replace' } : null));
      expect(await svc.syncNetworkDeviceUpdate(4, {
        credentialsChanged: false,
        overrides: { monitorPort: 1161, hasOverrideChange: true, hostOrPortChanged: true },
      })).toMatchObject({ synced: true, syncStatus: 'synced', monitorId: 77, bindingKeyRotated: true });
      expect(updateMonitor.mock.calls[1][0].params).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 2, monitorId: 77, field: 'port', type: 0, paramValue: '1161' }),
        expect.objectContaining({ id: 7, monitorId: 77, field: 'authPassphrase', type: 1, paramValue: null }),
        expect.objectContaining({ id: 9, monitorId: 77, field: 'privPassphrase', type: 1, paramValue: null }),
        expect.objectContaining({ monitorId: 77, field: 'community', type: 1, paramValue: 'dummy-comm-1' }),
      ]));
    } finally {
      credSpy.mockRestore();
    }
  });

  it('preserves HertzBeat schedule (custom intervals & cron), collector tuning params, and custom JDBC URLs across updates (#1265)', async () => {
    const pool = mkPool(async () => [{ affectedRows: 1 }, []]);
    const paramMap = (payload: any) => new Map<string, any>(payload.params.map((p: any) => [p.field, p]));

    // 1. Adopted MySQL with 300s interval, timeout=15000, SSH tunnel enabled, custom SSL JDBC URL
    const mysqlRow: Record<string, any> = {
      id: 10, name: 'prod-mysql', db_type: 'mysql', host: '192.0.2.10', port: 3306, database_name: 'appdb', username: 'mon',
      lifecycle_state: 'available', hertzbeat_monitor_id: 201, hertzbeat_app: 'mysql', hertzbeat_sync_status: 'synced',
      hertzbeat_owner_key: null, hertzbeat_collection_interval: 60, hertzbeat_monitor_host: null, hertzbeat_monitor_port: null,
    };
    const customMysqlUrl = 'jdbc:mysql://192.0.2.10:3306/appdb?useSSL=true&requireSSL=true&serverTimezone=UTC';
    const mysqlRemoteDetail = {
      monitor: { id: 201, app: 'mysql', name: 'prod-mysql', instance: '192.0.2.10:3306', status: 1, intervals: 300, scheduleType: 'interval', cronExpression: null as string | null, labels: { env: 'prod' } as Record<string, string>, annotations: {} as Record<string, string> },
      params: [
        mkParam(1, 201, 'host', 1, '192.0.2.10'), mkParam(2, 201, 'port', 0, '3306'), mkParam(3, 201, 'timeout', 0, '15000'),
        mkParam(4, 201, 'enableSshTunnel', 1, 'true'), mkParam(5, 201, 'sshShareConnection', 1, 'true'),
        mkParam(6, 201, 'database', 1, 'appdb'), mkParam(7, 201, 'url', 1, customMysqlUrl),
        mkParam(8, 201, 'username', 1, 'mon'), mkParam(9, 201, 'password', 2, '******'),
      ],
    };
    const getMonitor = vi.fn(async () => okFound({ monitor: { ...mysqlRemoteDetail.monitor }, params: mysqlRemoteDetail.params.map((p) => ({ ...p })) }));
    const updateMonitor = vi.fn(async (_payload: any) => okFound(true as const));
    const svc = mkSvc({ pool, allowedMonitorHosts: ['host.docker.internal'], client: { getMonitor, updateMonitor } });

    const getInstSpy = vi.spyOn(instanceDatabaseService, 'getInstanceById').mockImplementation(async () => ({ ...mysqlRow }) as any);
    const getPwSpy = vi.spyOn(instanceDatabaseService, 'getInstancePassword').mockResolvedValue('rotated-db-val');
    try {
      expect(await svc.syncInstanceUpdate(10, { credentialsChanged: true, monitorRelevantChanged: true })).toEqual({ synced: true, syncStatus: 'synced', monitorId: 201 });
      const pwPayload = updateMonitor.mock.calls[0][0];
      expect(pwPayload.monitor).toMatchObject({ intervals: 300, scheduleType: 'interval', cronExpression: null, instance: '192.0.2.10:3306' });
      const pwParams = paramMap(pwPayload);
      expect(pwParams.get('timeout')).toMatchObject({ id: 3, paramValue: '15000' });
      expect(pwParams.get('enableSshTunnel')).toMatchObject({ id: 4, paramValue: 'true' });
      expect(pwParams.get('sshShareConnection')).toMatchObject({ id: 5, paramValue: 'true' });
      expect(pwParams.get('url')).toMatchObject({ id: 7, paramValue: customMysqlUrl });
      expect(pwParams.get('password')).toMatchObject({ id: 9, paramValue: 'rotated-db-val' });

      expect(await svc.syncInstanceUpdate(10, {
        credentialsChanged: false, monitorRelevantChanged: true,
        overrides: { monitorHost: 'host.docker.internal', monitorPort: 13306, hasOverrideChange: true, hostOrPortChanged: true },
      })).toEqual({ synced: true, syncStatus: 'synced', monitorId: 201, bindingKeyRotated: true });
      const ovPayload = updateMonitor.mock.calls[1][0];
      expect(ovPayload.monitor).toMatchObject({ intervals: 300, scheduleType: 'interval', instance: 'host.docker.internal:13306' });
      const ovParams = paramMap(ovPayload);
      expect(ovParams.get('host')).toMatchObject({ id: 1, paramValue: 'host.docker.internal' });
      expect(ovParams.get('port')).toMatchObject({ id: 2, paramValue: '13306' });
      expect(ovParams.get('timeout')).toMatchObject({ id: 3, paramValue: '15000' });
      expect(ovParams.get('enableSshTunnel')).toMatchObject({ id: 4, paramValue: 'true' });
      expect(ovParams.get('url')).toMatchObject({ id: 7, paramValue: 'jdbc:mysql://host.docker.internal:13306/appdb?useSSL=true&requireSSL=true&serverTimezone=UTC' });
      expect(ovParams.get('password')).toBeUndefined();

      updateMonitor.mockClear();
      (pool.execute as any).mockClear();
      expect(await svc.syncInstanceUpdate(10, {
        credentialsChanged: false, monitorRelevantChanged: false,
        overrides: { collectionInterval: 180, hasOverrideChange: true, hostOrPortChanged: false },
      })).toEqual({ synced: false, syncStatus: 'synced', monitorId: 201 });
      expect(updateMonitor).not.toHaveBeenCalled();
      expect(pool.execute).not.toHaveBeenCalled();

      // 2. Adopted Oracle with Cron schedule, reuseConnection=false, timeout=20000, and SID format URL
      const oracleRow = { ...mysqlRow, id: 11, name: 'prod-oracle', db_type: 'oracle', host: '192.0.2.20', port: 1521, database_name: 'ORCL', hertzbeat_monitor_id: 202, hertzbeat_app: 'oracle' };
      getInstSpy.mockImplementation(async () => ({ ...oracleRow }) as any);
      getMonitor.mockResolvedValue(okFound({
        monitor: { id: 202, app: 'oracle', name: 'prod-oracle', instance: '192.0.2.20:1521', status: 1, intervals: 60, scheduleType: 'cron', cronExpression: '0 */5 * * * ?', labels: {}, annotations: {} },
        params: [
          mkParam(1, 202, 'host', 1, '192.0.2.20'), mkParam(2, 202, 'port', 0, '1521'), mkParam(3, 202, 'timeout', 0, '20000'),
          mkParam(4, 202, 'reuseConnection', 1, 'false'), mkParam(5, 202, 'database', 1, 'ORCL'),
          mkParam(6, 202, 'url', 1, 'jdbc:oracle:thin:@192.0.2.20:1521:ORCL'), mkParam(7, 202, 'username', 1, 'mon'), mkParam(8, 202, 'password', 2, '******'),
        ],
      }));
      await svc.syncInstanceUpdate(11, { credentialsChanged: true, monitorRelevantChanged: true });
      const oraPwPayload = updateMonitor.mock.calls[0][0];
      expect(oraPwPayload.monitor).toMatchObject({ scheduleType: 'cron', cronExpression: '0 */5 * * * ?', intervals: 60 });
      const oraPwParams = paramMap(oraPwPayload);
      expect(oraPwParams.get('timeout')).toMatchObject({ id: 3, paramValue: '20000' });
      expect(oraPwParams.get('reuseConnection')).toMatchObject({ id: 4, paramValue: 'false' });
      expect(oraPwParams.get('url')).toMatchObject({ id: 6, paramValue: 'jdbc:oracle:thin:@192.0.2.20:1521:ORCL' });

      await svc.syncInstanceUpdate(11, {
        credentialsChanged: false, monitorRelevantChanged: true,
        overrides: { monitorHost: 'host.docker.internal', monitorPort: 11521, hasOverrideChange: true, hostOrPortChanged: true },
      });
      const oraMovePayload = updateMonitor.mock.calls[1][0];
      expect(oraMovePayload.monitor).toMatchObject({ scheduleType: 'cron', cronExpression: '0 */5 * * * ?', instance: 'host.docker.internal:11521' });
      expect(oraMovePayload.params.find((p: any) => p.field === 'url')).toMatchObject({ id: 6, paramValue: 'jdbc:oracle:thin:@host.docker.internal:11521:ORCL' });
    } finally {
      getInstSpy.mockRestore();
      getPwSpy.mockRestore();
    }

    // 3. Server with custom 15s interval, useProxy=true, reuseConnection=false, missing timeout
    const srvGetSpy = vi.spyOn(serverDatabaseService, 'getServerById').mockResolvedValue({
      id: 21, host: '192.0.2.30', port: 22, label: 'srv-proxy', os_type: 'rhel', credential_type: 'password',
      hertzbeat_monitor_id: 301, hertzbeat_app: 'linux', hertzbeat_sync_status: 'synced', hertzbeat_owner_key: 'srv-owner',
      hertzbeat_collection_interval: 60, hertzbeat_monitor_host: null, hertzbeat_monitor_port: null,
    } as any);
    const fixtureVal = 'fixture-srv-val';
    const srvCredSpy = vi.spyOn(serverDatabaseService, 'getDecryptedCredentials').mockResolvedValue({ username: 'ops', password: fixtureVal, credentialType: 'password' } as any);
    updateMonitor.mockClear();
    getMonitor.mockResolvedValue(okFound({
      monitor: { id: 301, app: 'linux', name: 'srv-proxy', instance: '192.0.2.30:22', status: 1, intervals: 15, scheduleType: 'interval', cronExpression: null, labels: {}, annotations: {} },
      params: [
        mkParam(1, 301, 'host', 1, '192.0.2.30'), mkParam(2, 301, 'port', 0, '22'), mkParam(3, 301, 'reuseConnection', 1, 'false'),
        mkParam(4, 301, 'useProxy', 1, 'true'), mkParam(5, 301, 'username', 1, 'ops'), mkParam(6, 301, 'password', 2, '******'),
      ],
    }));
    try {
      expect(await svc.syncServerUpdate(21, { credentialsChanged: true, monitorRelevantChanged: true })).toEqual({ synced: true, syncStatus: 'synced', monitorId: 301 });
      const srvPayload = updateMonitor.mock.calls[0][0];
      expect(srvPayload.monitor).toMatchObject({ intervals: 15, scheduleType: 'interval' });
      const srvParams = paramMap(srvPayload);
      expect(srvParams.get('reuseConnection')).toMatchObject({ id: 3, paramValue: 'false' });
      expect(srvParams.get('useProxy')).toMatchObject({ id: 4, paramValue: 'true' });
      expect(srvParams.get('timeout')).toMatchObject({ monitorId: 301, paramValue: '6000' });
      expect(srvParams.get('password')).toMatchObject({ id: 6, paramValue: fixtureVal });
    } finally {
      srvGetSpy.mockRestore();
      srvCredSpy.mockRestore();
    }

    // 4. Network device with custom 7200s interval & timeout=12000 preserves both on SNMP rotation
    const netPool = mkPool(async (sql) => (sql.includes('SELECT * FROM network_devices')
      ? [[{ id: 31, name: 'sw-7200', host: '192.0.2.40', vendor: 'huawei', snmp_port: 161, lifecycle_state: 'available', hertzbeat_monitor_id: 401, hertzbeat_app: 'huawei_switch', hertzbeat_sync_status: 'synced', hertzbeat_owner_key: null, hertzbeat_collection_interval: 60, hertzbeat_monitor_host: null, hertzbeat_monitor_port: null }], []]
      : [{ affectedRows: 1 }, []]));
    const netUpdateMonitor = vi.fn(async (_payload: any) => okFound(true as const));
    const netGetMonitor = vi.fn(async () => okFound({
      monitor: { id: 401, app: 'huawei_switch', name: 'sw-7200', instance: '192.0.2.40:161', status: 1, intervals: 7200, scheduleType: 'interval', cronExpression: null, labels: {}, annotations: {} },
      params: [mkParam(1, 401, 'host', 1, '192.0.2.40'), mkParam(2, 401, 'port', 0, '161'), mkParam(3, 401, 'timeout', 0, '12000'), mkParam(4, 401, 'snmpVersion', 1, '1'), mkParam(5, 401, 'community', 1, 'old-comm')],
    }));
    const netSvc = mkSvc({ pool: netPool, client: { getMonitor: netGetMonitor, updateMonitor: netUpdateMonitor } });
    const netCredSpy = vi.spyOn(networkDeviceDatabaseService, 'getCredentials').mockImplementation(async (_id, proto) => (
      proto === 'snmpv2c' ? { protocol: 'snmpv2c', username: '', community: 'rotated-comm' } : null
    ));
    try {
      expect(await netSvc.syncNetworkDeviceUpdate(31, { credentialsChanged: true, monitorRelevantChanged: true })).toEqual({ synced: true, syncStatus: 'synced', monitorId: 401 });
      const netPayload = netUpdateMonitor.mock.calls[0][0];
      expect(netPayload.monitor).toMatchObject({ intervals: 7200, scheduleType: 'interval' });
      const netParams = paramMap(netPayload);
      expect(netParams.get('timeout')).toMatchObject({ id: 3, paramValue: '12000' });
      expect(netParams.get('community')).toMatchObject({ id: 5, paramValue: 'rotated-comm' });
    } finally {
      netCredSpy.mockRestore();
    }

    // 5. Initial create still populates initial interval and defaults
    const createMonitor = vi.fn(async (_app: string, _payload: any) => okFound(501));
    const createSvc = mkSvc({ pool, client: { findMonitorByOwnerKey: vi.fn(async () => okFound(null)), createMonitor } });
    const createInstSpy = vi.spyOn(instanceDatabaseService, 'getInstanceById').mockResolvedValue({
      id: 41, name: 'fresh-mysql', db_type: 'mysql', host: '192.0.2.50', port: 3306, database_name: 'billing', username: 'mon',
      lifecycle_state: 'available', hertzbeat_monitor_id: null, hertzbeat_sync_status: 'none', hertzbeat_owner_key: null,
      hertzbeat_collection_interval: 120, hertzbeat_monitor_host: null, hertzbeat_monitor_port: null,
    } as any);
    const createPwSpy = vi.spyOn(instanceDatabaseService, 'getInstancePassword').mockResolvedValue('init-db-val');
    try {
      expect(await createSvc.syncInstanceCreate(41, { collectionInterval: 120, hasOverrideChange: true, hostOrPortChanged: false }))
        .toEqual({ synced: true, syncStatus: 'synced', monitorId: 501 });
      const createdPayload = createMonitor.mock.calls[0][1];
      expect(createdPayload.monitor).toMatchObject({ intervals: 120, scheduleType: 'interval', instance: '192.0.2.50:3306' });
      const createdParams = paramMap(createdPayload);
      expect(createdParams.get('timeout')).toMatchObject({ paramValue: '6000' });
      expect(createdParams.get('enableSshTunnel')).toMatchObject({ paramValue: 'false' });
      expect(createdParams.get('url')).toMatchObject({ paramValue: 'jdbc:mysql://192.0.2.50:3306/billing' });
    } finally {
      createInstSpy.mockRestore();
      createPwSpy.mockRestore();
    }

    // 6. adoptMonitor does not clamp remote intervals to [30, 3600] and handles cron cleanly
    const auditSpy = vi.spyOn(auditLogManager, 'logConfigChange').mockResolvedValue();
    const insertedIntervals: number[] = [];
    const adoptConn = mkConn(async (sql, params) => {
      if (sql.includes('INSERT INTO servers')) {
        insertedIntervals.push(Number(params?.[params.length - 1]));
        return [{ insertId: 70 + insertedIntervals.length }, []];
      }
      return [[], []];
    });
    const adoptPool = mkPool(async () => [[], []], adoptConn);
    const mkAdoptRes = (id: number, name: string, ip: string, extra: Record<string, unknown>) => okFound({
      monitor: { id, app: 'linux', name, instance: `${ip}:22`, status: 1, ...extra },
      params: [{ field: 'host', paramValue: ip }, { field: 'port', paramValue: '22' }],
    });
    const adoptGetMonitor = vi.fn()
      .mockResolvedValueOnce(mkAdoptRes(601, 'fast-15s', '192.0.2.61', { scheduleType: 'interval', intervals: 15 }))
      .mockResolvedValueOnce(mkAdoptRes(602, 'slow-7200s', '192.0.2.62', { scheduleType: 'interval', intervals: 7200 }))
      .mockResolvedValueOnce(mkAdoptRes(603, 'cron-srv', '192.0.2.63', { scheduleType: 'cron', cronExpression: '0 */5 * * * ?', intervals: 15 }));
    const adoptSvc = mkSvc({ pool: adoptPool, client: { getMonitor: adoptGetMonitor } });
    try {
      for (const monitorId of [601, 602, 603]) await adoptSvc.adoptMonitor(adminActor, { monitorId, mode: 'create', resourceKind: 'server' });
      expect(insertedIntervals).toEqual([15, 7200, 60]);
    } finally {
      auditSpy.mockRestore();
    }
  });
});

describe('ManagedInventoryService unclaimed counts & deletion (#1194)', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('marks hasSlideOwner on listUnclaimed and ignores mismatched/non-allowlist app entries', async () => {
    const listMonitorsByApp = vi.fn(async (app: string) => okFound(app === 'mysql'
      ? [
        { id: 1, app: 'mysql', name: 'm-obj', instance: '10.0.0.1:3306', status: 1, intervals: 60, labels: { slide_owner: 'uuid-1' } },
        { id: 2, app: 'mysql', name: 'm-arr', instance: '10.0.0.2:3306', status: 0, intervals: 60, labels: [{ name: 'slide_owner', value: 'uuid-2' }] },
        { id: 3, app: 'mysql', name: 'm-none', instance: '10.0.0.3:3306', status: 1, intervals: 60, labels: { env: 'prod', slide_owner: '  ' } },
        { id: 4, app: 'website', name: 'web-probe', instance: 'https://example.com', status: 1, intervals: 60 },
      ]
      : []));
    const items = await mkSvc({ sourceId: 'hb-1', client: { listMonitorsByApp } }).listUnclaimed(adminActor, { includePaused: true });
    expect(items.map((i) => ({ id: i.monitorId, hasSlideOwner: i.hasSlideOwner }))).toEqual([
      { id: 1, hasSlideOwner: true }, { id: 2, hasSlideOwner: true }, { id: 3, hasSlideOwner: false },
    ]);
  });

  it('enforces RBAC before resolve and returns only permitted resourceKind counts including paused', async () => {
    const map: Record<string, unknown[]> = {
      mysql: [{ id: 10, app: 'mysql', status: 1 }, { id: 11, app: 'mysql', status: 0 }, { id: 99, app: 'mysql', status: 1 }, { id: 100, app: 'website', status: 1 }],
      postgresql: [{ id: 12, app: 'postgresql', status: 2 }],
      linux: [{ id: 20, app: 'linux', status: 0 }],
      huawei_switch: [{ id: 30, app: 'huawei_switch', status: 1 }],
    };
    const resolve = vi.fn(async () => ({ mode: 'db', sourceId: 'hb-1', client: { listMonitorsByApp: vi.fn(async (app: string) => okFound(map[app] ?? [])) } }));
    const svc = mkSvc({ resolve, state: 'enabled', pool: mkPool(async () => [[{ mid: 99 }], []]) });

    for (const actor of [
      { ...adminActor, principalKind: 'service' as const },
      { ...adminActor, resourceBoundary: { instanceIds: [1], serverIds: [], networkDeviceIds: [] } },
      mkActor({ permissions: ['instance:view'] }),
      mkActor({ permissions: ['admin:*'] }),
    ]) {
      await expect(svc.getUnclaimedCounts(actor)).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    }
    expect(resolve).not.toHaveBeenCalled();

    expect(await svc.getUnclaimedCounts(mkActor({ permissions: ['instance:manage'] }))).toEqual({ instance: { total: 3, paused: 1 } });
    expect(await svc.getUnclaimedCounts(mkActor({ permissions: ['servers:manage'] }))).toEqual({ server: { total: 1, paused: 1 } });
    expect(await svc.getUnclaimedCounts(mkActor({ permissions: ['network_devices:manage'] }))).toEqual({ 'network-device': { total: 1, paused: 0 } });
    expect(await svc.getUnclaimedCounts(adminActor)).toEqual({
      instance: { total: 3, paused: 1 }, server: { total: 1, paused: 1 }, 'network-device': { total: 1, paused: 0 },
    });
  });

  it('never fakes 0 when HertzBeat is disabled, unreadable, auth fails, or upstream is unavailable', async () => {
    await expect(mkSvc({ state: 'disabled' }).getUnclaimedCounts(adminActor)).rejects.toMatchObject({ status: 409, code: 'HERTZBEAT_NOT_ENABLED' });
    await expect(mkSvc({ state: 'error' }).getUnclaimedCounts(adminActor)).rejects.toMatchObject({ status: 503, code: 'HERTZBEAT_CONFIG_UNAVAILABLE' });
    await expect(mkSvc({ sourceId: 'hb-1', client: {}, pool: null }).getUnclaimedCounts(adminActor)).rejects.toMatchObject({ status: 503, code: 'HERTZBEAT_INVENTORY_UNAVAILABLE' });

    let mode: 'unavail' | 'auth' | 'throw' | 'ok' = 'unavail';
    const listMonitorsByApp = vi.fn(async (app: string) => {
      if (mode === 'unavail') return { kind: 'upstream_unavailable' as const, reason: 'TIMEOUT' };
      if (mode === 'auth') return { kind: 'auth_failed' as const };
      if (mode === 'throw') throw new Error('ECONNREFUSED');
      return okFound(app === 'linux' ? [{ id: 5, app: 'linux', status: 1 }] : []);
    });
    const svc = mkSvc({ sourceId: 'hb-1', client: { listMonitorsByApp } });
    const srvActor = mkActor({ permissions: ['servers:manage'] });
    await expect(svc.getUnclaimedCounts(srvActor)).rejects.toMatchObject({ status: 503, code: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' });
    mode = 'auth';
    await expect(svc.getUnclaimedCounts(srvActor)).rejects.toMatchObject({ status: 502, code: 'HERTZBEAT_AUTH_FAILED' });
    mode = 'throw';
    await expect(svc.getUnclaimedCounts(srvActor)).rejects.toMatchObject({ status: 503, code: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' });
    mode = 'ok';
    await expect(svc.getUnclaimedCounts(srvActor)).resolves.toEqual({ server: { total: 1, paused: 0 } });
  });

  it('caches counts within TTL, expires afterwards, and invalidates on config change, delete, create, and adopt', async () => {
    vi.spyOn(auditLogManager, 'logConfigChange').mockResolvedValue();
    let now = 1_000_000;
    let sourceId = 'hb-1';
    let onChangeListener: (() => void) | undefined;
    let linuxMonitors = [{ id: 50, app: 'linux', name: 'srv-50', status: 1 }];
    const listMonitorsByApp = vi.fn(async (app: string) => okFound(app === 'linux' ? [...linuxMonitors] : []));
    const client = {
      listMonitorsByApp,
      getMonitor: vi.fn(async () => okFound({ monitor: { id: 50, app: 'linux', name: 'srv-50' }, params: [] })),
      deleteMonitors: vi.fn(async () => { linuxMonitors = []; return okFound(true as const); }),
      findMonitorByOwnerKey: vi.fn(async () => okFound(null)),
      createMonitor: vi.fn(async () => okFound(60)),
    };
    const conn = mkConn(async (sql) => (sql.includes('INSERT INTO servers') ? [{ insertId: 7 }, []] : [[], []]));
    const pool = mkPool(async (sql) => (sql.includes('SELECT id, hertzbeat_monitor_id') && sql.includes('FROM servers') ? [[{ id: 7, hertzbeat_monitor_id: 60 }], []] : [[], []]), conn);
    const svc = mkSvc({
      sourceId: () => sourceId, allowedMonitorHosts: ['192.0.2.10'], client, pool,
      onChange: (l) => { onChangeListener = l; return () => { onChangeListener = undefined; }; },
      now: () => now,
      deps: { readBoundMonitorIdsStrict: async () => ({ ok: true, ids: new Set() }) },
    });

    const srvActor = mkActor({ permissions: ['servers:manage'] });
    expect(await svc.getUnclaimedCounts(srvActor)).toEqual({ server: { total: 1, paused: 0 } });
    expect(listMonitorsByApp.mock.calls.length).toBe(3);

    now += 10_000;
    expect(await svc.getUnclaimedCounts(srvActor)).toEqual({ server: { total: 1, paused: 0 } });
    expect(listMonitorsByApp.mock.calls.length).toBe(3);

    expect(await svc.getUnclaimedCounts(adminActor)).toEqual({ instance: { total: 0, paused: 0 }, server: { total: 1, paused: 0 }, 'network-device': { total: 0, paused: 0 } });
    expect(listMonitorsByApp.mock.calls.length).toBe(9);
    listMonitorsByApp.mockClear();

    now += 11_000;
    await svc.getUnclaimedCounts(srvActor);
    expect(listMonitorsByApp.mock.calls.length).toBe(3);

    onChangeListener?.();
    await svc.getUnclaimedCounts(srvActor);
    expect(listMonitorsByApp.mock.calls.length).toBe(6);

    sourceId = 'hb-2';
    await svc.getUnclaimedCounts(srvActor);
    expect(listMonitorsByApp.mock.calls.length).toBe(9);

    await svc.deleteUnclaimedMonitor(srvActor, 50, '10.1.1.1');
    expect(await svc.getUnclaimedCounts(srvActor)).toEqual({ server: { total: 0, paused: 0 } });
    expect(listMonitorsByApp.mock.calls.length).toBe(12);

    await (svc as any).pushCreateOrDedup(pool, client, 'server', 7, 's', 'owner-7', 'linux', '192.0.2.10', 22, 60, []);
    await svc.getUnclaimedCounts(srvActor);
    expect(listMonitorsByApp.mock.calls.length).toBe(15);

    await svc.deleteServer(7, { deleteRemote: false }, async () => ({ success: true }));
    await svc.getUnclaimedCounts(srvActor);
    expect(listMonitorsByApp.mock.calls.length).toBe(18);

    client.getMonitor.mockResolvedValueOnce(okFound({
      monitor: { id: 51, app: 'linux', name: 'srv-51', instance: '192.0.2.10:22', status: 1, intervals: 60 },
      params: [{ field: 'host', paramValue: '192.0.2.10' }, { field: 'port', paramValue: '22' }],
    }) as never);
    await svc.adoptMonitor(adminActor, { monitorId: 51, mode: 'create', resourceKind: 'server', name: 'srv-51' });
    await svc.getUnclaimedCounts(srvActor);
    expect(listMonitorsByApp.mock.calls.length).toBe(21);
  });

  it('does not repopulate cache from an in-flight getUnclaimedCounts after invalidation', async () => {
    let releaseFirst!: () => void;
    let firstCall = true;
    const listMonitorsByApp = vi.fn(async (app: string) => {
      if (app === 'linux' && firstCall) {
        firstCall = false;
        await new Promise<void>((r) => { releaseFirst = r; });
        return okFound([{ id: 1, app: 'linux', status: 1 }]);
      }
      return okFound([]);
    });
    const svc = mkSvc({ sourceId: 'hb-1', client: { listMonitorsByApp } });
    const srvActor = mkActor({ permissions: ['servers:manage'] });
    const pending = svc.getUnclaimedCounts(srvActor);
    await vi.waitFor(() => expect(releaseFirst).toBeTypeOf('function'));
    svc.invalidateUnclaimedCountsCache();
    releaseFirst();
    await pending;
    expect(await svc.getUnclaimedCounts(srvActor)).toEqual({ server: { total: 0, paused: 0 } });
  });

  it('enforces deletion guards in order: auth, allowlist, per-kind perm, 3-table binding, alert rules fail-closed', async () => {
    const deleteMonitors = vi.fn(async () => okFound(true as const));
    const getMonitor = vi.fn();
    let boundHit = false;
    const executedSql: string[] = [];
    const pool = mkPool(async (sql) => {
      executedSql.push(sql);
      return [sql.includes('UNION ALL') && boundHit ? [{ hit: 1 }] : [], []];
    });
    const readBoundMonitorIdsStrict = vi.fn(async () => ({ ok: true as const, ids: new Set<number>() }));
    const resolve = vi.fn(async () => ({ mode: 'db', sourceId: 'hb-prod', client: { getMonitor, deleteMonitors } }));
    const svc = mkSvc({ resolve, state: 'enabled', pool, deps: { readBoundMonitorIdsStrict } });

    await expect(svc.deleteUnclaimedMonitor({ ...adminActor, principalKind: 'service' }, 10)).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    await expect(svc.deleteUnclaimedMonitor({ ...adminActor, resourceBoundary: { instanceIds: [1], serverIds: [], networkDeviceIds: [] } }, 10)).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    await expect(svc.deleteUnclaimedMonitor(adminActor, 0)).rejects.toMatchObject({ status: 400, code: 'MONITOR_ID_INVALID' });
    await expect(svc.deleteUnclaimedMonitor(mkActor({ permissions: ['instance:view'] }), 10)).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    expect(resolve).not.toHaveBeenCalled();

    getMonitor.mockResolvedValueOnce({ kind: 'not_found' });
    await expect(svc.deleteUnclaimedMonitor(adminActor, 10)).rejects.toMatchObject({ status: 404, code: 'MONITOR_NOT_FOUND' });

    for (const app of ['website', 'api', 'redis']) {
      getMonitor.mockResolvedValueOnce(okFound({ monitor: { id: 10, app, name: 'x' }, params: [] }));
      await expect(svc.deleteUnclaimedMonitor(adminActor, 10)).rejects.toMatchObject({ status: 409, code: 'HERTZBEAT_APP_NOT_DELETABLE' });
    }
    expect(executedSql).toHaveLength(0);

    getMonitor.mockResolvedValueOnce(okFound({ monitor: { id: 10, app: 'mysql', name: 'db' }, params: [] }));
    await expect(svc.deleteUnclaimedMonitor(mkActor({ permissions: ['servers:manage'] }), 10)).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    expect(executedSql).toHaveLength(0);

    boundHit = true;
    getMonitor.mockResolvedValueOnce(okFound({ monitor: { id: 10, app: 'mysql', name: 'db' }, params: [] }));
    await expect(svc.deleteUnclaimedMonitor(mkActor({ permissions: ['instance:manage'] }), 10)).rejects.toMatchObject({ status: 409, code: 'MONITOR_ALREADY_BOUND' });
    for (const kw of ['database_instances', 'servers', 'network_devices', "lifecycle_state <> 'deleted'"]) expect(executedSql[0]).toContain(kw);
    expect(readBoundMonitorIdsStrict).not.toHaveBeenCalled();

    boundHit = false;
    getMonitor.mockResolvedValue(okFound({ monitor: { id: 10, app: 'mysql', name: 'db' }, params: [] }));
    readBoundMonitorIdsStrict.mockResolvedValueOnce({ ok: true, ids: new Set([10]) });
    await expect(svc.deleteUnclaimedMonitor(adminActor, 10)).rejects.toMatchObject({ status: 409, code: 'HERTZBEAT_ALERT_RULE_BOUND' });

    readBoundMonitorIdsStrict.mockResolvedValueOnce({ ok: false, reason: 'unavailable' } as never);
    await expect(svc.deleteUnclaimedMonitor(adminActor, 10)).rejects.toMatchObject({ status: 409, code: 'HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE' });

    readBoundMonitorIdsStrict.mockResolvedValueOnce({ ok: false, reason: 'invalid' } as never);
    await expect(svc.deleteUnclaimedMonitor(adminActor, 10)).rejects.toMatchObject({ status: 409, code: 'HERTZBEAT_ALERT_RULE_CONFIG_INVALID' });
    expect(deleteMonitors).not.toHaveBeenCalled();
  });

  it('writes audit log without credentials and serializes concurrent deletion on monitor:${id}', async () => {
    const auditSpy = vi.spyOn(auditLogManager, 'logConfigChange').mockResolvedValue();
    let releaseDelete!: () => void;
    let exists = true;
    const getMonitor = vi.fn(async () => (!exists ? { kind: 'not_found' as const } : okFound({
      monitor: { id: 77, app: 'huawei_switch', name: 'orphan-sw', labels: { slide_owner: 'owner-secret-uuid' } },
      params: [
        { field: 'community', paramValue: 'super-secret-community' },
        { field: 'authPassphrase', paramValue: 'super-secret-auth' },
        { field: 'privPassphrase', paramValue: 'super-secret-priv' },
      ],
    })));
    const deleteMonitors = vi.fn(async () => {
      await new Promise<void>((r) => { releaseDelete = r; });
      exists = false;
      return okFound(true as const);
    });
    const svc = mkSvc({
      sourceId: 'hb-main',
      client: { getMonitor, deleteMonitors },
      deps: { readBoundMonitorIdsStrict: async () => ({ ok: true, ids: new Set() }) },
    });

    const netActor = mkActor({ userId: 42, username: 'netops', permissions: ['network_devices:manage'] });
    const first = svc.deleteUnclaimedMonitor(netActor, 77, '192.0.2.55');
    await vi.waitFor(() => expect(releaseDelete).toBeTypeOf('function'));

    const second = svc.deleteUnclaimedMonitor(netActor, 77, '192.0.2.56');
    await Promise.resolve();
    expect(getMonitor).toHaveBeenCalledTimes(1);

    releaseDelete();
    await expect(first).resolves.toEqual({ deleted: true, monitorId: 77, app: 'huawei_switch', resourceKind: 'network-device' });
    await expect(second).rejects.toMatchObject({ status: 404, code: 'MONITOR_NOT_FOUND' });
    expect(deleteMonitors).toHaveBeenCalledTimes(1);
    expect(deleteMonitors).toHaveBeenCalledWith([77]);

    expect(auditSpy).toHaveBeenCalledTimes(1);
    const entry = auditSpy.mock.calls[0][0];
    expect(entry).toMatchObject({
      userId: '42', username: 'netops', configKey: 'hertzbeat.unclaimed.delete.network-device', oldValue: null,
      newValue: { monitorId: 77, app: 'huawei_switch', name: 'orphan-sw', sourceId: 'hb-main', resourceKind: 'network-device' },
      clientIp: '192.0.2.55',
    });
    const serialized = JSON.stringify(entry);
    for (const leaked of ['super-secret-community', 'super-secret-auth', 'super-secret-priv', 'owner-secret-uuid']) {
      expect(serialized).not.toContain(leaked);
    }
  });

  it('#1188 deleteServer revokes pooled SSH sessions after commit and blocks non-runs_on active relations before remote delete', async () => {
    const sshMod = await import('../../ssh-session-pool.js');
    const revokeSpy = vi.spyOn(sshMod.default, 'revokeSessions').mockReturnValue(1);
    try {
      const deleteMonitors = vi.fn(async () => okFound(true as const));
      let relationRows: unknown[] = [{ id: 88 }];
      const fp = 'SHA256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
      const pool = mkPool(async (sql) => {
        if (sql.includes('FROM servers')) return [[{ id: 7, hertzbeat_monitor_id: 501, host: '192.0.2.77', port: 2222, credential_type: 'key', host_key_fingerprint: fp }], []];
        if (sql.includes('FROM resource_relations')) {
          expect(sql).not.toContain("relation_type = 'runs_on'");
          expect(sql).toContain("source_type = 'server'");
          expect(sql).toContain("target_type = 'server'");
          return [relationRows, []];
        }
        return [[], []];
      });
      const svc = mkSvc({ sourceId: 'hb-1', client: { deleteMonitors }, pool });

      expect(await svc.deleteServer(7, { deleteRemote: true }, async () => ({ success: true }))).toEqual({ success: false, statusCode: 409, error: 'SERVER_HAS_INSTANCE_RELATIONS' });
      expect(deleteMonitors).not.toHaveBeenCalled();
      expect(revokeSpy).not.toHaveBeenCalled();

      relationRows = [];
      expect(await svc.deleteServer(7, { deleteRemote: false }, async () => ({ success: true }))).toEqual({ success: true });
      expect(revokeSpy).toHaveBeenCalledWith({ host: '192.0.2.77', port: 2222, credentialType: 'key', hostKeyFingerprint: fp });
    } finally {
      revokeSpy.mockRestore();
    }
  });

  it('returns SSH_KEY_AUTO_MONITOR_UNSUPPORTED on syncResource for unbound SSH-key servers without decrypting credentials (#1267)', async () => {
    const getServerSpy = vi.spyOn(serverDatabaseService, 'getServerById').mockResolvedValue({
      id: 44, host: '192.0.2.44', port: 22, label: 'key-srv', os_type: 'rhel', credential_type: 'key', hertzbeat_monitor_id: null, hertzbeat_sync_status: 'none',
    } as never);
    const decryptSpy = vi.spyOn(serverDatabaseService, 'getDecryptedCredentials').mockResolvedValue(null);
    const createMonitor = vi.fn();
    try {
      const svc = mkSvc({
        sourceId: 'hb-1',
        client: { createMonitor },
        pool: mkPool(async () => [[{ id: 44, hertzbeat_monitor_id: null, hertzbeat_sync_status: 'none' }], []]),
      });
      expect(await svc.syncResource(adminActor, 'server', 44)).toEqual({ synced: false, syncStatus: 'none', warning: 'SSH_KEY_AUTO_MONITOR_UNSUPPORTED' });
      expect(decryptSpy).not.toHaveBeenCalled();
      expect(createMonitor).not.toHaveBeenCalled();
    } finally {
      getServerSpy.mockRestore();
      decryptSpy.mockRestore();
    }
  });
});
