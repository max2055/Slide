import { describe, expect, it, vi } from 'vitest';
import { readHertzBeatBindings, type HertzBeatBinding } from './bindings.js';
import { createHertzBeatMetricReader } from './metrics.js';
import { hasHertzBeatResourceEndpoint, hasHertzBeatResourceGrant } from './resource-access.js';
import type { HertzBeatReader } from './transport.js';

const now = 1787000000000;
const monitoredAt = now - 15_000;
const postgres: HertzBeatBinding = {
  sourceId: 'test-source', resourceKind: 'instance', resourceId: 7, app: 'postgresql',
  resourceHost: 'postgres.test', resourcePort: 5432, monitorId: 100,
  monitorHost: 'postgres.internal', monitorPort: 5432, monitorInstance: 'postgres-monitor:5432',
  monitorRevision: '2026-08-17T12:14:11.704739', verifiedFromMs: now - 60_000,
  historyFromMs: now - 30 * 60 * 1000,
};
const linux: HertzBeatBinding = {
  ...postgres, resourceKind: 'server', app: 'linux', resourcePort: 22, monitorPort: 22, monitorId: 101,
};
const huawei: HertzBeatBinding = {
  ...postgres, resourceKind: 'network-device', app: 'huawei_switch', resourcePort: 161, monitorPort: 161, monitorId: 102,
};
const ifMib: HertzBeatBinding = {
  ...huawei, app: 'snmp_if_mib', monitorId: 106,
};
const mysql: HertzBeatBinding = {
  ...postgres, app: 'mysql', resourcePort: 3306, monitorPort: 3306, monitorId: 103,
};
const oracle: HertzBeatBinding = {
  ...postgres, app: 'oracle', resourcePort: 1521, monitorPort: 1521, monitorId: 104, database: 'ORCL',
};
const dm: HertzBeatBinding = {
  ...postgres, app: 'dm', resourcePort: 5236, monitorPort: 5236, monitorId: 105,
};
const latest = { operation: 'latest', metricId: 'postgresql.connections.by-database' } as const;
const history = { operation: 'history', metricId: 'postgresql.connections.by-database', range: '1h' } as const;

const monitor = (binding: HertzBeatBinding) => ({
  monitor: {
    id: binding.monitorId, app: binding.app, instance: binding.monitorInstance, type: 0, scrape: 'static',
    status: 1, intervals: 60, scheduleType: 'interval', gmtUpdate: binding.monitorRevision,
  },
  params: [
    { field: 'host', paramValue: binding.monitorHost }, { field: 'port', paramValue: String(binding.monitorPort) },
    ...(binding.database ? [{ field: 'database', paramValue: binding.database }] : []),
  ],
});
const numeric = (name: string, unit?: string) => ({ name, label: false, type: 0, unit });
const label = (name: string) => ({ name, label: true, type: 1 });
const nonNumeric = (name: string) => ({ name, label: false, type: 1 });
const dbField = label('db_name');
const origin = (value: unknown) => ({ origin: value });
const postgresRows = [{
  labels: { db_name: 'postgres', hostname: 'secret-excluded' },
  values: [origin('0'), origin('secret-excluded'), origin('postgres')],
}];
const pgLatest = () => ({
  id: postgres.monitorId, app: postgres.app, metrics: 'connection_db', time: monitoredAt,
  fields: [numeric('active'), nonNumeric('excluded'), dbField], valueRows: postgresRows,
});

function fixture(binding: HertzBeatBinding = postgres) {
  const detail = monitor(binding);
  const entries = [{ id: binding.monitorId, app: binding.app, instance: binding.monitorInstance }];
  const read = vi.fn<HertzBeatReader['read']>().mockImplementation(async (operation) => {
    if (operation === 'monitor') return detail;
    if (operation === 'monitorsByApp') return entries;
    if (operation === 'latest') return pgLatest();
    return {
      instance: binding.monitorInstance, metrics: 'connection_db', field: numeric('active'), values: {},
    };
  });
  const reader = createHertzBeatMetricReader({ read } as HertzBeatReader, () => now);
  return { reader, read, detail, entries, granted: vi.fn(async () => true) };
}

describe('HertzBeat metric reader', () => {
  it.each([
    [postgres, 'postgresql.connections.total', 'connection', numeric('active'), '3', 3],
    [mysql, 'mysql.threads.connected', 'status', numeric('threads_connected'), '9', 9],
    [mysql, 'mysql.threads.running', 'status', numeric('threads_running'), '0', 0],
    [linux, 'linux.cpu.usage', 'cpu', numeric('usage', '%'), '5.25', 5.25],
    [linux, 'linux.memory.usage', 'memory', numeric('usage', '%'), '23.1', 23.1],
    [huawei, 'snmp.huawei.response-time', 'system', numeric('responseTime', 'ms'), '2.20', 2.2],
    [oracle, 'oracle.sessions.total', 'total_sessions', numeric('count'), '101', 101],
    [oracle, 'oracle.processes.total', 'process', numeric('process_count'), '24', 24],
    [dm, 'dm.threads.sql', 'thread', numeric('dm_sql_thd'), '12', 12],
    [dm, 'dm.instance.state', 'status', nonNumeric('status'), 'OPEN', 'OPEN'],
  ] as const)('reads mapped scalar metrics for %j as %s', async (binding, metricId, group, field, raw, value) => {
    const { reader, read, detail, granted } = fixture(binding);
    read.mockResolvedValueOnce(detail).mockResolvedValueOnce({
      id: binding.monitorId, app: binding.app, metrics: group, time: monitoredAt,
      fields: [field, nonNumeric('excluded')], valueRows: [{ values: [origin(raw), origin('secret-excluded')] }],
    });
    expect(await reader.query(binding, { operation: 'latest', metricId }, granted)).toEqual({
      operation: 'latest', status: 'available', metricId, time: monitoredAt, staleAfterMs: 180_000,
      rows: [{ dimension: null, value }],
    });
    expect(read.mock.calls.map(([method, params]) => [method, params])).toEqual([
      ['monitor', { monitorId: binding.monitorId }], ['latest', { monitorId: binding.monitorId, group }],
      ['monitor', { monitorId: binding.monitorId }],
    ]);
  });

  it.each([
    [postgres, 'postgresql.connections.by-state', 'connection_state', 'state', numeric('num'), 'active', '1', 1],
    [linux, 'linux.disk.usage-by-mount', 'disk_free', 'mounted', numeric('usage', '%'), '/var/lib', '102%', 102],
    [huawei, 'snmp.huawei.interface-oper-state', 'interfaces', 'descr', nonNumeric('oper_status'), 'Ethernet1', '7', 'lowerLayerDown'],
    [ifMib, 'snmp.if-mib.interface-oper-state', 'interfaces', 'ifIndex', numeric('ifOperStatus'), '2', '1', 'up'],
  ] as const)('reads only the approved labeled field for %s', async (binding, metricId, metrics, dimension, field, tag, raw, value) => {
    const { reader, read, detail, granted } = fixture(binding);
    read.mockResolvedValueOnce(detail).mockResolvedValueOnce({
      id: binding.monitorId, app: binding.app, metrics, time: monitoredAt, fields: [label(dimension), field],
      valueRows: [{ labels: { [dimension]: tag, secret: 'secret-excluded' }, values: [origin(tag), origin(raw)] }],
    });
    expect(await reader.query(binding, { operation: 'latest', metricId }, granted)).toMatchObject({
      status: 'available', rows: [{ dimension: tag, value }],
    });
  });

  it('drops private values, makes zero distinct from empty, and rechecks access before each upstream read', async () => {
    const { reader, read, granted } = fixture();
    const result = await reader.query(postgres, latest, granted);
    expect(result).toMatchObject({ status: 'available', rows: [{ dimension: 'postgres', value: 0 }] });
    expect(JSON.stringify(result)).not.toContain('secret-excluded');
    expect(granted).toHaveBeenCalledTimes(4);
    expect(read).toHaveBeenLastCalledWith('monitor', { monitorId: postgres.monitorId });
    read.mockResolvedValueOnce(monitor(postgres)).mockResolvedValueOnce(undefined);
    expect(await reader.query(postgres, latest, granted)).toMatchObject({ status: 'empty', time: null, rows: [] });
  });

  it.each([[0, 'stale'], [2, 'stale'], [3, 'unknown']] as const)('preserves the last sample and marks status %s', async (status, expected) => {
    const { reader, detail, granted } = fixture();
    detail.monitor.status = status;
    expect(await reader.query(postgres, latest, granted)).toMatchObject({
      status: expected, time: monitoredAt, rows: [{ value: 0 }],
    });
  });

  it('discards latest data when the downstream monitor target changes during the read', async () => {
    const { reader, read, detail, granted } = fixture();
    read.mockResolvedValueOnce(detail).mockResolvedValueOnce(pgLatest()).mockResolvedValueOnce({
      ...detail, params: [{ field: 'host', paramValue: 'other.internal' }, detail.params[1]],
    });
    await expect(reader.query(postgres, latest, granted)).rejects.toThrow('HERTZBEAT_UPSTREAM_UNAVAILABLE');
  });

  it('refuses an altered monitor revision even if the endpoint matches again', async () => {
    const { reader, read, detail, granted } = fixture();
    read.mockResolvedValueOnce(detail).mockResolvedValueOnce(pgLatest()).mockResolvedValueOnce({
      ...detail, monitor: { ...detail.monitor, gmtUpdate: '2026-08-17T12:14:12.704739' },
    });
    await expect(reader.query(postgres, latest, granted)).rejects.toThrow('HERTZBEAT_UPSTREAM_UNAVAILABLE');
    expect(read).toHaveBeenCalledTimes(3);
  });

  it.each([undefined, 1, '2026-08-17T12:14:10.704739'])('rejects an unverified native revision %j', async gmtUpdate => {
    const { reader, read, detail, granted } = fixture();
    read.mockResolvedValueOnce({ ...detail, monitor: { ...detail.monitor, gmtUpdate } });
    await expect(reader.query(postgres, latest, granted)).rejects.toThrow('HERTZBEAT_UPSTREAM_UNAVAILABLE');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('rejects latest cache from the prior target while keeping historically verified scope independent', async () => {
    const { reader, read, detail, entries, granted } = fixture();
    const older = postgres.verifiedFromMs - 1;
    read.mockResolvedValueOnce(detail).mockResolvedValueOnce({ ...pgLatest(), time: older });
    await expect(reader.query(postgres, latest, granted)).rejects.toThrow('HERTZBEAT_UPSTREAM_UNAVAILABLE');

    read.mockResolvedValueOnce(detail).mockResolvedValueOnce(entries).mockResolvedValueOnce({
      instance: postgres.monitorInstance, metrics: 'connection_db', field: numeric('active'),
      values: { '{"db_name":"postgres"}': [{ time: older, origin: '3' }] },
    });
    expect(await reader.query(postgres, history, granted)).toMatchObject({
      status: 'available', series: [{ dimension: 'postgres', points: [{ time: older, value: 3 }] }],
    });
  });

  it('rejects source-side target overrides before querying samples', async () => {
    const { reader, read, detail, granted } = fixture(linux);
    detail.params.push({ field: 'useProxy', paramValue: 'true' });
    await expect(reader.query(linux, { ...latest, metricId: 'linux.disk.usage-by-mount' }, granted)).rejects
      .toThrow('HERTZBEAT_UPSTREAM_UNAVAILABLE');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it.each([mysql, oracle])("accepts only the restricted reader's verified direct JDBC marker (%j)", async binding => {
    const { reader, detail, read } = fixture(binding);
    detail.params.push({ field: 'url', paramValue: 'verified' });
    await expect(reader.assertBoundMonitor(binding)).resolves.toBeUndefined();
    for (const unverified of ['configured', 'jdbc:mysql://other.internal:3306/app']) {
      detail.params.at(-1)!.paramValue = unverified;
      await expect(reader.assertBoundMonitor(binding)).rejects.toThrow('HERTZBEAT_UPSTREAM_UNAVAILABLE');
    }
    expect(read.mock.calls.every(([operation]) => operation === 'monitor')).toBe(true);
  });

  it('rejects a raw verified-looking parameter from the legacy PostgreSQL monitor', async () => {
    const { reader, detail } = fixture(postgres);
    detail.params.push({ field: 'url', paramValue: 'verified' });
    await expect(reader.assertBoundMonitor(postgres)).rejects.toThrow('HERTZBEAT_UPSTREAM_UNAVAILABLE');
  });

  it('blocks non-default SNMP context and cumulative/history reads on the live IF-MIB profile', async () => {
    const { reader, read, detail, granted } = fixture(ifMib);
    const metricId = 'snmp.if-mib.interface-oper-state';
    expect(await reader.query(ifMib, { ...history, metricId }, granted)).toBeUndefined();
    expect(await reader.query(ifMib, { ...latest, metricId: 'ifHCInOctets' }, granted)).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    detail.params.push({ field: 'contextName', paramValue: 'configured' });
    await expect(reader.query(ifMib, { ...latest, metricId }, granted)).rejects.toThrow('HERTZBEAT_UPSTREAM_UNAVAILABLE');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('requires exclusive history before and after reads, projects approved tags and discards outside-window samples', async () => {
    const { reader, read, detail, entries, granted } = fixture();
    const data = {
      instance: postgres.monitorInstance, metrics: 'connection_db', field: numeric('active'),
      values: {
        '{"db_name":"postgres","secret":"secret-excluded"}': [
          { time: monitoredAt, origin: '0' }, { time: monitoredAt - 5_000, origin: '' },
          { time: postgres.historyFromMs! - 1, origin: '9' }, { time: now + 1, origin: '8' },
        ],
      },
    };
    read.mockResolvedValueOnce(detail).mockResolvedValueOnce(entries).mockResolvedValueOnce(data);
    expect(await reader.query(postgres, history, granted)).toEqual({
      operation: 'history', status: 'available', metricId: history.metricId,
      series: [{ dimension: 'postgres', points: [{ time: monitoredAt - 5_000, value: null }, { time: monitoredAt, value: 0 }] }],
    });
    expect(read.mock.calls.map(([operation]) => operation)).toEqual(['monitor', 'monitorsByApp', 'history', 'monitor', 'monitorsByApp']);

    read.mockResolvedValueOnce(detail).mockResolvedValueOnce(entries).mockResolvedValueOnce(data).mockResolvedValueOnce(detail)
      .mockResolvedValueOnce([...entries, { ...entries[0], id: 200 }]);
    await expect(reader.query(postgres, history, granted)).rejects.toThrow('HERTZBEAT_UPSTREAM_UNAVAILABLE');
  });

  it('skips unapproved metrics and refuses evidence outside the verified binding window', async () => {
    const { reader, read, granted } = fixture();
    expect(await reader.query(postgres, { ...latest, metricId: 'mysql.threads.connected' }, granted)).toBeUndefined();
    expect(await reader.query({ ...postgres, historyFromMs: undefined }, history, granted)).toBeUndefined();
    expect(await reader.evidence(postgres, latest.metricId, postgres.historyFromMs! - 10000, now, granted)).toMatchObject({
      status: 'unsupported', coverage: 'unsupported', reason: 'HERTZBEAT_WINDOW_OUTSIDE_BINDING',
    });
    expect(read).not.toHaveBeenCalled();
  });

  it('preserves raw timestamps and explicit evidence coverage for an authorized absolute window', async () => {
    const { reader, read, detail, entries, granted } = fixture();
    const startMs = now - 17_000;
    const endMs = now - 10_000;
    const data = {
      coverage: 'partial', instance: postgres.monitorInstance, app: 'postgresql',
      metrics: 'connection_db', field: numeric('active'),
      values: {
        '{"db_name":"postgres"}': [
          { time: monitoredAt, origin: '0' }, { time: startMs - 1, origin: '3' }, { time: endMs + 1, origin: '2' },
        ],
      },
    };
    read.mockResolvedValueOnce(detail).mockResolvedValueOnce(entries).mockResolvedValueOnce(data);
    expect(await reader.evidence(postgres, latest.metricId, startMs, endMs, granted)).toEqual({
      status: 'partial', coverage: 'partial', reason: 'HERTZBEAT_ABSOLUTE_WINDOW_PARTIAL',
      sourceId: postgres.sourceId, monitorId: postgres.monitorId, metricId: latest.metricId, unit: '个', startMs, endMs,
      series: [{ dimension: 'postgres', points: [{ time: monitoredAt, value: 0 }] }],
    });
    expect(read.mock.calls.map(([operation]) => operation)).toEqual([
      'monitor', 'monitorsByApp', 'historyWindow', 'monitor', 'monitorsByApp',
    ]);
    expect(read.mock.calls[2]).toEqual(['historyWindow', {
      app: 'postgresql', instance: postgres.monitorInstance, monitorId: postgres.monitorId,
      group: 'connection_db', field: 'active', startMs, endMs,
    }]);
  });
});

describe('HertzBeat resource configuration', () => {
  const parse = (bindings: object[]) => readHertzBeatBindings({ SLIDE_HERTZBEAT_BINDINGS: JSON.stringify(bindings) });
  it('rejects duplicates, type mismatches, raw query paths and Oracle without an exact service', () => {
    expect(parse([postgres, linux, ifMib])).toHaveLength(3);
    expect(parse([postgres, { ...postgres, resourceId: 9, monitorId: 777 }])).toEqual([]);
    expect(parse([postgres, { ...postgres, monitorInstance: 'other:5432' }])).toEqual([]);
    expect(parse([{ ...postgres, resourceKind: 'server' }])).toEqual([]);
    expect(parse([{ ...postgres, monitorInstance: 'host/../other' }])).toEqual([]);
    expect(parse([{ ...oracle, database: undefined }])).toEqual([]);
    expect(parse([{ ...postgres, monitorRevision: undefined }])).toEqual([]);
    expect(parse([{ ...postgres, monitorRevision: '2026-08-17T12:14:11.704739\n' }])).toEqual([]);
    expect(parse([{ ...postgres, verifiedFromMs: undefined }])).toEqual([]);
    expect(parse([{ ...postgres, verifiedFromMs: '1787000000000' }])).toEqual([]);
    expect(parse([{ ...postgres, resourceHost: 'localhost\\r' }])).toEqual([]);
    expect(Object.isFrozen(parse([postgres])[0])).toBe(true);
  });

  it('checks the actual endpoint, template and Oracle service within the held transaction', async () => {
    const execute = vi.fn().mockResolvedValueOnce([[{ host: oracle.resourceHost, port: 1521, type: 'oracle', database_name: 'OTHER' }]])
      .mockResolvedValueOnce([[{ host: oracle.resourceHost, port: 1521, type: 'oracle', database_name: oracle.database }]])
      .mockResolvedValueOnce([[{ host: huawei.resourceHost, port: 162, type: 'huawei' }]])
      .mockResolvedValueOnce([[{ host: huawei.resourceHost, port: 161, type: 'cisco' }]])
      .mockResolvedValueOnce([[{ host: huawei.resourceHost, port: 161, type: 'huawei' }]])
      .mockResolvedValueOnce([[{ host: linux.resourceHost, port: 22, type: 'kylin' }]])
      .mockResolvedValueOnce([[{ host: ifMib.resourceHost, port: 161, type: 'cisco' }]]);
    for (const [binding, allowed] of [
      [oracle, false], [oracle, true], [huawei, false], [huawei, false], [huawei, true], [linux, true], [ifMib, true],
    ] as const) {
      expect(await hasHertzBeatResourceEndpoint(binding, { execute })).toBe(allowed);
    }
    const queries = execute.mock.calls.map(([sql]) => sql);
    expect(queries[0]).toContain("database_instances WHERE id = ? AND lifecycle_state = 'available'");
    expect(queries[2]).toContain('snmp_port AS port');
    expect(queries[5]).toContain('FROM servers WHERE id = ?');
    expect(queries.every(sql => sql.endsWith(' FOR SHARE'))).toBe(true);
  });

  it('uses the session resource boundary and the existing per-kind view permissions', () => {
    const actor = {
      userId: 1, username: 'fixture', roles: [], permissions: ['instance:view', 'servers:view', 'network_devices:view'],
      instanceScopes: { 7: 'read-only' } as const, sessionVersion: 1, requestId: 'fixture',
      resourceBoundary: { instanceIds: [7], serverIds: [8], networkDeviceIds: [7] },
    };
    expect(hasHertzBeatResourceGrant(actor, postgres)).toBe(true);
    expect(hasHertzBeatResourceGrant(actor, linux)).toBe(false);
    expect(hasHertzBeatResourceGrant(actor, huawei)).toBe(true);
    expect(hasHertzBeatResourceGrant({ ...actor, permissions: ['servers:view'] }, huawei)).toBe(false);
    expect(hasHertzBeatResourceGrant({ ...actor, principalKind: 'service' }, huawei)).toBe(false);
    expect(hasHertzBeatResourceGrant({ ...actor, principalKind: 'service' }, huawei, { allowService: true })).toBe(true);
    expect(hasHertzBeatResourceGrant({ ...actor, principalKind: 'service' }, linux, { allowService: true })).toBe(false);
    expect(hasHertzBeatResourceGrant({ ...actor, principalKind: 'service', permissions: ['servers:view'] }, huawei, { allowService: true })).toBe(false);
  });
});
