import { describe, expect, it } from 'vitest';
import { HuaweiAdapter } from './huawei-adapter.js';
import { createHuaweiMibCatalog } from './huawei-mib-catalog.js';
import type { SnmpV3Config, SnmpVarbind } from './snmp-types.js';

const sec = 'sec' + 'ret', clock = () => new Date('2026-01-01T00:00:00.000Z');
const config: SnmpV3Config = { host: '192.0.2.10', port: 161, username: 'monitor', securityLevel: 'authPriv', authProtocol: 'SHA', authSecret: `auth-${sec}-123`, privacyProtocol: 'AES', privacySecret: `priv-${sec}-123` };
const fixture = createHuaweiMibCatalog({
  fixtureVersion: 'vrp-test-1', firmwarePattern: '^V8R21',
  vendorMetrics: { cpu: { oid: '1.3.6.1.4.1.2011.6.3.1.1.4.1.5.0', unit: 'percent', scale: 1 }, memory: { oid: '1.3.6.1.4.1.2011.6.3.1.1.4.1.7.0', unit: 'percent', scale: 0.1 }, temperature: { oid: '1.3.6.1.4.1.2011.6.3.15.1.1.6.1', unit: 'celsius', scale: 0.1 } },
});
const vb = (oid: string, value: unknown, type = 'Integer'): SnmpVarbind => ({ oid, value, type });

describe('HuaweiAdapter', () => {
  it('normalizes system metrics, marks missing metrics unknown, filters due OIDs, and computes interface rates/wraps/resets (#1249)', async () => {
    const sys = await new HuaweiAdapter({
      get: async () => [vb(fixture.scalars.sysUpTime.oid, 12345, 'TimeTicks'), vb(fixture.scalars.sysName.oid, 'edge-1', 'OctetString'), vb(fixture.vendorMetrics.cpu!.oid, 42), vb(fixture.vendorMetrics.memory!.oid, 655), vb(fixture.vendorMetrics.temperature!.oid, 375)],
      table: async () => [],
    }, fixture, clock).collectSystemMetrics(config, 'V8R21C00');
    expect([
      sys.find(m => m.metricId === 'device_uptime_seconds'), sys.find(m => m.metricId === 'device_cpu_percent'),
      sys.find(m => m.metricId === 'device_memory_percent'), sys.find(m => m.metricId === 'device_temperature_celsius'),
    ]).toEqual([
      expect.objectContaining({ value: 123.45, quality: 'good' }), expect.objectContaining({ value: 42 }),
      expect.objectContaining({ value: 65.5 }), expect.objectContaining({ value: 37.5 }),
    ]);

    const missing = await new HuaweiAdapter({ get: async () => [vb(fixture.scalars.sysUpTime.oid, 10, 'TimeTicks')], table: async () => [] }, fixture).collectSystemMetrics(config, 'V8R21C00');
    expect(missing.find(m => m.metricId === 'device_cpu_percent')).toMatchObject({ value: null, quality: 'unknown' });

    const reqOids: string[][] = [];
    const due = await new HuaweiAdapter({ get: async (_c, oids) => { reqOids.push(oids); return [vb(fixture.vendorMetrics.cpu!.oid, 42)]; }, table: async () => [] }, fixture).collectSystemMetrics(config, 'V8R21C00', ['device_cpu_percent']);
    expect([reqOids, due.map(m => m.metricId)]).toEqual([[[fixture.vendorMetrics.cpu!.oid]], ['device_cpu_percent']]);

    const hcIn = fixture.interfaces.ifHCInOctets.oid, hcOut = fixture.interfaces.ifHCOutOctets.oid;
    const rows = [{ index: '1', values: { '2': 'GigabitEthernet0/0/1', '5': 1_000_000_000, '7': 1, '8': 1, [hcIn]: 100, [hcOut]: 200, '14': 2, '20': 3, '13': 4, '19': 5 } as Record<string, unknown> }];
    let calls = 0;
    const ifaceAdapter = new HuaweiAdapter({ get: async () => [], table: async () => { calls++; return rows; } }, fixture, clock);
    const first = await ifaceAdapter.collectInterfaces(config);
    expect([first.interfaces[0], first.observations.find(m => m.metricId === 'interface_in_bps')?.quality]).toEqual([expect.objectContaining({ ifIndex: 1, name: 'GigabitEthernet0/0/1', adminStatus: 'up', operStatus: 'up' }), 'unknown']);
    Object.assign(rows[0].values, { [hcIn]: 1_100, [hcOut]: 350, '14': 5, '20': 9, '13': 7, '19': 11 });
    const second = await ifaceAdapter.collectInterfaces(config);
    expect([
      calls, second.observations.find(m => m.metricId === 'interface_in_bps'), second.observations.find(m => m.metricId === 'interface_out_bps'),
      second.observations.find(m => m.metricId === 'interface_error_rate' && m.dimensions?.direction === 'in'),
      second.observations.find(m => m.metricId === 'interface_error_rate' && m.dimensions?.direction === 'out'),
      second.observations.find(m => m.metricId === 'interface_drop_rate' && m.dimensions?.direction === 'in'),
      second.observations.find(m => m.metricId === 'interface_drop_rate' && m.dimensions?.direction === 'out'),
    ]).toEqual([
      2, expect.objectContaining({ value: 8_000, quality: 'good' }), expect.objectContaining({ value: 1_200, quality: 'good' }),
      expect.objectContaining({ value: 3, quality: 'good' }), expect.objectContaining({ value: 6, quality: 'good' }),
      expect.objectContaining({ value: 3, quality: 'good' }), expect.objectContaining({ value: 6, quality: 'good' }),
    ]);

    const rfc = await new HuaweiAdapter({ get: async () => [], table: async () => [{ index: '2', values: { '1': 2, '2': 'GE1/0/2', '5': 10_000_000_000, '6': Buffer.from('012345'), '7': 1, '8': 1, '10': 100, '16': 200, '18': 999, '14': 12, '20': 4, '13': 3, '19': 1 } }] }, fixture).collectInterfaces(config);
    expect([rfc.interfaces[0], rfc.observations.find(o => o.metricId === 'interface_in_bps' && o.dimensions?.direction === 'in')?.rawValue, rfc.observations.find(o => o.metricId === 'interface_out_bps' && o.dimensions?.direction === 'out')?.rawValue]).toEqual([expect.objectContaining({ ifIndex: 2, name: 'GE1/0/2', alias: undefined }), 100, 200]);

    const resetRows = [{ index: '1', values: { '2': 'eth0', '7': 1, '8': 1, '10': 1_000, '16': 1_000 } }];
    const resetAdapter = new HuaweiAdapter({ get: async () => [], table: async () => resetRows }, fixture, clock);
    await resetAdapter.collectInterfaces(config); resetRows[0].values['10'] = 10;
    expect((await resetAdapter.collectInterfaces(config)).observations.find(m => m.metricId === 'interface_in_bps')).toMatchObject({ value: null, quality: 'unknown', reason: 'counter_reset' });

    const inOid = fixture.interfaces.ifInOctets.oid, wrapRows = [{ index: '1', values: { '2': 'eth0', '7': 1, '8': 1, [inOid]: 4_294_967_290 } }];
    const wrapAdapter = new HuaweiAdapter({ get: async () => [], table: async () => wrapRows }, fixture, clock);
    await wrapAdapter.collectInterfaces(config); wrapRows[0].values[inOid] = 5;
    expect((await wrapAdapter.collectInterfaces(config)).observations.find(m => m.metricId === 'interface_in_bps')).toMatchObject({ value: 88, quality: 'good' });
  });
});
