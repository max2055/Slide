/** One-shot SNMP reachability probe tests for NetworkDeviceCollector. */
import { describe, expect, it, vi } from 'vitest';
import { MysqlNetworkDeviceCollectionStore, NetworkDeviceCollector, type NetworkDeviceCollectionStore } from './network-device-collector.js';
import type { HuaweiInterfaceCollection, HuaweiMetricObservation, HuaweiProbeResult } from './huawei-adapter.js';
import type { SnmpV3Config } from './snmp-types.js';

const target = { id: 7, host: '10.20.30.40', snmpPort: 161, collectionEnabled: true };
const credentials = {
  protocol: 'snmpv3' as const, username: 'monitor', securityLevel: 'authPriv' as const,
  authProtocol: 'SHA' as const, authSecret: 'auth-secret-123', privacyProtocol: 'AES' as const, privacySecret: 'priv-secret-123',
};

function store(overrides: Partial<NetworkDeviceCollectionStore> = {}): NetworkDeviceCollectionStore {
  return {
    getDevice: vi.fn(async () => target),
    getCredentials: vi.fn(async () => credentials),
    updateStatus: vi.fn(async () => undefined),
    upsertInterface: vi.fn(async () => undefined),
    insertObservations: vi.fn(async () => undefined),
    ...overrides,
  };
}

function adapter(overrides: Partial<{
  probe: (config: SnmpV3Config) => Promise<HuaweiProbeResult>;
  collectSystemMetrics: (config: SnmpV3Config) => Promise<HuaweiMetricObservation[]>;
  collectInterfaces: (config: SnmpV3Config) => Promise<HuaweiInterfaceCollection>;
}> = {}) {
  return {
    probe: vi.fn(async () => ({ reachable: true, uptimeSeconds: 10, observedAt: new Date(), quality: 'good' as const })),
    collectSystemMetrics: vi.fn(async () => []),
    collectInterfaces: vi.fn(async () => ({ interfaces: [], observations: [], observedAt: new Date() })),
    ...overrides,
  };
}

describe('NetworkDeviceCollector (one-shot SNMP probe)', () => {
  it('compatibility start never starts an independent polling loop', async () => {
    vi.useFakeTimers();
    const snmp = adapter(), collector = new NetworkDeviceCollector(store(), snmp);
    try {
      collector.start();
      await vi.advanceTimersByTimeAsync(3600000);
      expect(snmp.probe).not.toHaveBeenCalled();
    } finally {
      collector.stop();
      vi.useRealTimers();
    }
  });

  it('fails closed on a denied target before reading credentials or opening SNMP', async () => {
    const persistence = store();
    const snmp = adapter();
    const authorizeTarget = vi.fn(async () => {
      throw Object.assign(new Error('target denied'), { reasonCode: 'SNMP_TARGET_ADDRESS_DENIED' });
    });
    const collector = new NetworkDeviceCollector(persistence, snmp as any, {
      authorizeTarget,
      targetPolicy: { allowedCidrs: '10.0.0.0/8', allowedPorts: [161], production: true },
    });

    await expect(collector.collectDevice(7)).resolves.toEqual({ success: false, error: 'SNMP_TARGET_DENIED' });
    expect(persistence.getCredentials).not.toHaveBeenCalled();
    expect(snmp.probe).not.toHaveBeenCalled();
    expect(persistence.updateStatus).toHaveBeenCalledWith(7, 'error');
  });

  it('probes an authorized SNMPv3 or SNMPv2c target and updates status to online', async () => {
    const persistence = store();
    const snmp = adapter();
    const authorizeTarget = vi.fn(async () => ({ address: target.host, hostname: target.host, port: target.snmpPort }));
    const collector = new NetworkDeviceCollector(persistence, snmp as any, { authorizeTarget, commandTimeoutMs: 12_000 });
    await expect(collector.collectDevice(7)).resolves.toEqual({ success: true, succeededMetricIds: [] });
    expect(snmp.probe).toHaveBeenCalledWith(expect.objectContaining({ host: target.host, port: target.snmpPort, timeoutMs: 12_000 }));
    expect(persistence.updateStatus).toHaveBeenCalledWith(7, 'online');
  });

  it('rejects legacy metric history inserts cleanly', async () => {
    const persistence = new MysqlNetworkDeviceCollectionStore(() => null);
    await expect(persistence.insertObservations(7, [])).rejects.toThrow('METRIC_HISTORY_READ_ONLY');
  });
});
