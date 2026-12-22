import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../auth/actor-context.js';
import { actorContextService } from '../auth/actor-context.js';
import { selectHertzBeatInvestigationProfileVersion } from '../monitoring/hertzbeat/events-investigations.js';
import { HuaweiAdapter, type HuaweiSnmpTransport } from '../network-devices/huawei-adapter.js';
import type { NetworkDeviceCredentials } from '../network-devices/network-device-database-service.js';
import { SnmpClientError } from '../network-devices/snmp-client.js';
import type { SnmpConfig } from '../network-devices/snmp-types.js';
import type { NetworkDevicePublicDto } from '../resources/network-device-types.js';
import { NetworkDeviceTargetPolicyError } from '../security/network-device-target-policy.js';
import type { ToolExecutionContext } from '../tools/types.js';
import {
  createReadNetworkDeviceStatusTool,
  summarizeNetworkInterfaces,
  type NetworkDeviceReadonlyStoreLike,
  type NetworkDeviceSnmpAdapterLike,
} from './network-device-status-tool.js';

function makeActor(overrides: Partial<ActorContext> = {}): ActorContext {
  return {
    userId: 71,
    username: 'netops-eng',
    roles: ['operator'],
    requestId: 'req-net-1249',
    principalKind: 'user',
    sessionVersion: 1,
    permissions: ['network_devices:view', 'network_devices:manage'],
    instanceScopes: {},
    resourceBoundary: {
      instanceIds: [],
      serverIds: [],
      networkDeviceIds: [501],
    },
    ...overrides,
  };
}

function makeContext(overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  return {
    sessionId: 'sess-1249',
    investigationId: 'inv-1249',
    actor: makeActor(),
    policyDecision: { allow: true, reasonCode: 'ALLOW' } as ToolExecutionContext['policyDecision'],
    ...overrides,
  };
}

function makeDevice(overrides: Partial<NetworkDevicePublicDto> = {}): NetworkDevicePublicDto {
  return {
    id: 501,
    name: 'core-sw-01',
    label: 'DC1 Core Switch',
    host: '10.50.0.10',
    site: 'DC1',
    vendor: 'huawei',
    model: 'CE6857-48S6CQ',
    os_version: 'VRP V200R019C10',
    serial_number: 'SN123456',
    snmp_port: 161,
    ssh_port: 22,
    status: 'online',
    last_check_at: null,
    collection_enabled: true,
    created_at: new Date(),
    updated_at: new Date(),
    snmpVersion: 3,
    hasSnmpCredential: true,
    hasSshCredential: false,
    ...overrides,
  };
}

describe('summarizeNetworkInterfaces', () => {
  it('partitions interface statuses cleanly, prioritizes unexpected down and error/discard ports, and honors include_healthy_interfaces', () => {
    const now = new Date('2026-12-22T04:00:00.000Z');
    const leaked = `comm_${randomBytes(6).toString('hex')}`;
    const collection = {
      observedAt: now,
      interfaces: [
        { ifIndex: 1, name: 'GE1/0/1', alias: 'uplink-ok', speedBps: 1_000_000_000, adminStatus: 'up' as const, operStatus: 'up' as const },
        { ifIndex: 2, name: 'GE1/0/2', alias: ['trunk token=', leaked].join(''), speedBps: 10_000_000_000, adminStatus: 'up' as const, operStatus: 'down' as const },
        { ifIndex: 3, name: 'GE1/0/3', alias: 'crc-errors', speedBps: 1_000_000_000, adminStatus: 'up' as const, operStatus: 'up' as const },
        { ifIndex: 4, name: 'GE1/0/4', alias: 'shutdown-port', speedBps: 1_000_000_000, adminStatus: 'down' as const, operStatus: 'down' as const },
        { ifIndex: 5, name: 'GE1/0/5', alias: 'sensor-unknown', speedBps: null, adminStatus: 'up' as const, operStatus: 'unknown' as const },
      ],
      observations: [
        { metricId: 'interface_in_bps', value: null, rawValue: 900_000, dimensions: { interface: 'GE1/0/1', if_index: '1', direction: 'in' }, observedAt: now, quality: 'unknown' as const, source: 'snmpv3' as const, reason: 'counter_baseline' },
        { metricId: 'interface_error_rate', value: null, rawValue: 18, dimensions: { interface: 'GE1/0/3', if_index: '3', direction: 'in' }, observedAt: now, quality: 'unknown' as const, source: 'snmpv3' as const, reason: 'counter_baseline' },
        { metricId: 'interface_drop_rate', value: null, rawValue: 7, dimensions: { interface: 'GE1/0/3', if_index: '3', direction: 'out' }, observedAt: now, quality: 'unknown' as const, source: 'snmpv3' as const, reason: 'counter_baseline' },
      ],
    };

    const abnormalOnly = summarizeNetworkInterfaces(collection, false);
    expect(abnormalOnly.summary).toEqual({
      total: 5,
      oper_up: 2,
      oper_down: 1,
      admin_down: 1,
      testing: 0,
      unknown: 1,
      interfaces_with_errors_or_discards: 1,
      healthy_interfaces_omitted: 1,
      counter_semantics: 'cumulative_snapshot_not_rate',
    });
    expect(abnormalOnly.interfaces.map(i => i.if_index)).toEqual([2, 5, 3, 4]);
    expect(abnormalOnly.interfaces[0]!.alias).not.toContain(leaked);
    expect(abnormalOnly.interfaces[2]).toMatchObject({
      if_index: 3,
      in_errors: 18,
      out_discards: 7,
      out_errors: null,
      in_discards: null,
    });

    const allIncluded = summarizeNetworkInterfaces(collection, true);
    expect(allIncluded.summary.healthy_interfaces_omitted).toBe(0);
    expect(allIncluded.interfaces.map(i => i.if_index)).toEqual([2, 5, 3, 4, 1]);
  });
});

describe('read_network_device_status tool handler', () => {
  const snmpAuthSecret = `auth-${randomBytes(8).toString('hex')}`;
  const snmpPrivSecret = `priv-${randomBytes(8).toString('hex')}`;
  const snmpCommunity = `comm-${randomBytes(8).toString('hex')}`;
  const leakedDescrSecret = `tok-${randomBytes(6).toString('hex')}`;

  function makeV3Credentials(): NetworkDeviceCredentials {
    return {
      protocol: 'snmpv3',
      username: 'slide_snmp_ro',
      securityLevel: 'authPriv',
      authProtocol: 'SHA',
      authSecret: snmpAuthSecret,
      privacyProtocol: 'AES',
      privacySecret: snmpPrivSecret,
    };
  }

  function makeFixture(
    transport: HuaweiSnmpTransport,
    options: {
      device?: Partial<NetworkDevicePublicDto>;
      credentials?: NetworkDeviceCredentials | null;
    } = {},
  ) {
    const deviceStore: NetworkDeviceReadonlyStoreLike = {
      getDeviceById: vi.fn(async () => makeDevice(options.device)),
      getCredentials: vi.fn(async () => (options.credentials === undefined ? makeV3Credentials() : options.credentials)),
    };
    const authorizeTarget = vi.fn(async () => ({
      hostname: '10.50.0.10',
      address: '10.50.0.10',
      port: 161,
    }));
    const createAdapter = () => new HuaweiAdapter(transport);
    return { deviceStore, authorizeTarget, createAdapter };
  }

  beforeEach(() => {
    vi.spyOn(actorContextService, 'revalidateActor').mockImplementation(async (actor) => actor);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('performs pure read-only SNMPv3 snapshot via HuaweiAdapter, surfaces mib_unsupported honestly, pins resolved IP, and leaks zero secrets', async () => {
    const seenConfigs: SnmpConfig[] = [];
    const transport: HuaweiSnmpTransport = {
      get: vi.fn(async (cfg, oids) => {
        seenConfigs.push(cfg);
        return oids.map((oid) => {
          if (oid === '1.3.6.1.2.1.1.3.0') return { oid, value: 360_000 }; // 3600s
          if (oid === '1.3.6.1.2.1.1.5.0') return { oid, value: 'core-sw-01' };
          if (oid === '1.3.6.1.2.1.1.1.0') return { oid, value: ['Huawei VRP pass', 'word=', leakedDescrSecret].join('') };
          return { oid, value: null };
        });
      }),
      table: vi.fn(async (cfg) => {
        seenConfigs.push(cfg);
        return [
          {
            index: '1',
            values: {
              '1': 1, '2': 'GE1/0/1', '5': 1_000_000_000, '7': 1, '8': 1,
              '10': 500_000, '16': 400_000, '14': 0, '20': 0, '13': 0, '19': 0,
            },
          },
          {
            index: '2',
            values: {
              '1': 2, '2': 'GE1/0/2', '5': 10_000_000_000,
              '6': Buffer.from('012345'), // ifPhysAddress (must NOT collide with ifHCInOctets)
              '7': 1, '8': 2,
              '10': 100, '16': 200, // ifInOctets=100, ifOutOctets=200 (must NOT collide!)
              '18': 999, // ifOutNUcastPkts (must NOT become alias)
              '14': 12, '20': 4, '13': 3, '19': 0,
            },
          },
        ];
      }),
    };

    const { deviceStore, authorizeTarget, createAdapter } = makeFixture(transport);
    const tool = createReadNetworkDeviceStatusTool({ deviceStore, authorizeTarget, createAdapter });
    const res = await tool.handler({ networkDeviceId: 501 }, makeContext());

    expect(res.success).toBe(true);
    expect(seenConfigs.length).toBeGreaterThanOrEqual(3);
    for (const cfg of seenConfigs) {
      expect(cfg.host).toBe('10.50.0.10');
      expect(cfg.port).toBe(161);
      expect(cfg.timeoutMs).toBeGreaterThanOrEqual(250);
    }

    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain(snmpAuthSecret);
    expect(serialized).not.toContain(snmpPrivSecret);
    expect(serialized).not.toContain(leakedDescrSecret);
    expect(serialized).not.toContain('slide_snmp_ro');

    expect(res.data).toMatchObject({
      networkDeviceId: 501,
      vendor: 'huawei',
      source: 'snmp_direct',
      snmp_protocol: 'snmpv3',
      probe: {
        reachable: true,
        sys_name: 'core-sw-01',
        uptime_seconds: 3600,
        quality: 'good',
      },
      system_metrics: [
        { metric_id: 'device_uptime_seconds', value: 3600, quality: 'good' },
        { metric_id: 'device_cpu_percent', value: null, quality: 'unknown', reason: 'mib_unsupported' },
        { metric_id: 'device_memory_percent', value: null, quality: 'unknown', reason: 'mib_unsupported' },
        { metric_id: 'device_temperature_celsius', value: null, quality: 'unknown', reason: 'mib_unsupported' },
      ],
      interface_summary: {
        total: 2,
        oper_up: 1,
        oper_down: 1,
        admin_down: 0,
        interfaces_with_errors_or_discards: 1,
        healthy_interfaces_omitted: 1,
        counter_semantics: 'cumulative_snapshot_not_rate',
      },
      interfaces: [{
        if_index: 2,
        name: 'GE1/0/2',
        alias: null,
        admin_status: 'up',
        oper_status: 'down',
        in_octets: 100,
        out_octets: 200,
        in_errors: 12,
        out_errors: 4,
        in_discards: 3,
        out_discards: 0,
      }],
      truncated: false,
    });
  });

  it('degrades gracefully when ifTable exceeds SNMP_RESPONSE_LIMIT while preserving probe and system_metrics', async () => {
    const transport: HuaweiSnmpTransport = {
      get: vi.fn(async (_cfg, oids) => oids.map((oid) => ({
        oid,
        value: oid === '1.3.6.1.2.1.1.3.0' ? 10_000 : 'edge-sw-02',
      }))),
      table: vi.fn(async () => {
        throw new SnmpClientError('SNMP_RESPONSE_LIMIT', 'SNMP table response exceeded 64 KiB');
      }),
    };
    const { deviceStore, authorizeTarget, createAdapter } = makeFixture(transport, {
      credentials: { protocol: 'snmpv2c', username: '', community: snmpCommunity },
    });
    const tool = createReadNetworkDeviceStatusTool({ deviceStore, authorizeTarget, createAdapter });
    const res = await tool.handler({ networkDeviceId: 501 }, makeContext());

    expect(res.success).toBe(true);
    expect(JSON.stringify(res)).not.toContain(snmpCommunity);
    expect(res.data).toMatchObject({
      snmp_protocol: 'snmpv2c',
      probe: { reachable: true, uptime_seconds: 100 },
      interface_summary: null,
      interfaces: null,
      degraded_sections: [{ section: 'interfaces', reason: 'SNMP_RESPONSE_LIMIT' }],
    });
  });

  it('short-circuits interfaces when system_metrics times out and fails closed when probe is unreachable/auth-failed', async () => {
    const adapter: NetworkDeviceSnmpAdapterLike = {
      probe: vi.fn(async () => ({
        reachable: true,
        sysName: 'sw-timeout',
        uptimeSeconds: 90,
        observedAt: new Date(),
        quality: 'good' as const,
      })),
      collectSystemMetrics: vi.fn(async () => {
        throw new SnmpClientError('SNMP_TIMEOUT', 'SNMP request timed out');
      }),
      collectInterfaces: vi.fn(async () => ({ interfaces: [], observations: [], observedAt: new Date() })),
    };
    const deviceStore: NetworkDeviceReadonlyStoreLike = {
      getDeviceById: vi.fn(async () => makeDevice()),
      getCredentials: vi.fn(async () => makeV3Credentials()),
    };
    const authorizeTarget = vi.fn(async () => ({ hostname: '10.50.0.10', address: '10.50.0.10', port: 161 }));
    const tool = createReadNetworkDeviceStatusTool({ deviceStore, authorizeTarget, createAdapter: () => adapter });

    const res = await tool.handler({ networkDeviceId: 501 }, makeContext());
    expect(res.success).toBe(true);
    expect(adapter.collectInterfaces).not.toHaveBeenCalled();
    expect(res.data).toMatchObject({
      system_metrics: null,
      interface_summary: null,
      interfaces: null,
      degraded_sections: [
        { section: 'system_metrics', reason: 'SNMP_TIMEOUT' },
        { section: 'interfaces', reason: 'SNMP_TIMEOUT' },
      ],
    });

    // Probe auth failure fails closed with zero secret leakage
    (adapter.probe as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error(`USM auth failed for ${snmpAuthSecret}`),
    );
    const authFail = await tool.handler({ networkDeviceId: 501 }, makeContext());
    expect(authFail).toMatchObject({ success: false, errorCode: 'SNMP_AUTH_FAILED' });
    expect(JSON.stringify(authFail)).not.toContain(snmpAuthSecret);

    // Abort during probe with non-'abort' reason triggers callConfig.signal abort and returns INVESTIGATION_ABORTED (review #1249)
    let capturedSignal: AbortSignal | undefined;
    (adapter.probe as ReturnType<typeof vi.fn>).mockImplementationOnce((cfg: SnmpConfig) => {
      capturedSignal = cfg.signal;
      return new Promise(() => { /* hangs until aborted */ });
    });
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('cancelled')), 20);
    const abortFail = await tool.handler({ networkDeviceId: 501 }, makeContext({ signal: controller.signal }));
    expect(abortFail).toMatchObject({ success: false, errorCode: 'INVESTIGATION_ABORTED' });
    expect(capturedSignal?.aborted).toBe(true);
  });

  it('fails closed on viewer (network_devices:view only), service actor, out-of-boundary ID, unknown args, plaintext creds, SSH-only creds, SSRF, TOCTOU drift, and post-SNMP revocation', async () => {
    const transport: HuaweiSnmpTransport = {
      get: vi.fn(async (_cfg, oids) => oids.map((oid) => ({ oid, value: 100 }))),
      table: vi.fn(async () => []),
    };
    const { deviceStore, authorizeTarget, createAdapter } = makeFixture(transport);
    const tool = createReadNetworkDeviceStatusTool({ deviceStore, authorizeTarget, createAdapter });

    // Viewer with network_devices:view only denied
    expect(await tool.handler({ networkDeviceId: 501 }, makeContext({ actor: makeActor({ permissions: ['network_devices:view'] }) })))
      .toMatchObject({ success: false, errorCode: 'NETWORK_DEVICE_INVESTIGATION_FORBIDDEN' });

    // Admin username without network_devices:manage denied (zero username shortcut)
    expect(await tool.handler({ networkDeviceId: 501 }, makeContext({ actor: makeActor({ username: 'admin', roles: ['admin'], permissions: ['network_devices:view'] }) })))
      .toMatchObject({ success: false, errorCode: 'NETWORK_DEVICE_INVESTIGATION_FORBIDDEN' });

    // Service actor denied
    expect(await tool.handler({ networkDeviceId: 501 }, makeContext({ actor: makeActor({ principalKind: 'service' }) })))
      .toMatchObject({ success: false, errorCode: 'NETWORK_DEVICE_INVESTIGATION_FORBIDDEN' });

    // Out-of-boundary device ID denied
    expect(await tool.handler({ networkDeviceId: 999 }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'NETWORK_DEVICE_INVESTIGATION_FORBIDDEN' });

    // Unknown arg / non-boolean include_healthy_interfaces denied
    expect(await tool.handler({ networkDeviceId: 501, command: 'display current-configuration' }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'NETWORK_DEVICE_INVESTIGATION_FORBIDDEN' });
    expect(await tool.handler({ networkDeviceId: 501, include_healthy_interfaces: 'yes' }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'NETWORK_DEVICE_INVESTIGATION_FORBIDDEN' });
    expect(await tool.handler({ networkDeviceId: 501, include_healthy_interfaces: null }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'NETWORK_DEVICE_INVESTIGATION_FORBIDDEN' });

    // Plaintext credential & credential_ref rejected
    expect(await tool.handler({ networkDeviceId: 501, community: snmpCommunity }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'PLAINTEXT_CREDENTIAL_DENIED' });
    expect(await tool.handler({ networkDeviceId: 501, credential_ref: 'ref-1' }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'PLAINTEXT_CREDENTIAL_DENIED' });

    // Missing or SSH-only credentials denied (never falls back to SSH CLI)
    (deviceStore.getCredentials as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null);
    expect(await tool.handler({ networkDeviceId: 501 }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'SNMP_CREDENTIAL_UNAVAILABLE' });
    (deviceStore.getCredentials as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      protocol: 'ssh', username: 'netops', credentialType: 'password', credentialValue: 'unused',
    });
    expect(await tool.handler({ networkDeviceId: 501 }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'SNMP_CREDENTIAL_UNAVAILABLE' });

    // SSRF / target policy rejection
    (authorizeTarget as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new NetworkDeviceTargetPolicyError('SNMP_TARGET_ADDRESS_DENIED'),
    );
    expect(await tool.handler({ networkDeviceId: 501 }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'SNMP_TARGET_DENIED' });

    // TOCTOU device host drift
    (deviceStore.getDeviceById as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(makeDevice({ host: '10.50.0.10' }))
      .mockResolvedValueOnce(makeDevice({ host: '10.50.0.99' }));
    expect(await tool.handler({ networkDeviceId: 501 }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'NETWORK_DEVICE_INVESTIGATION_FORBIDDEN' });

    // Post-SNMP actor revocation denied
    const actor = makeActor();
    vi.spyOn(actorContextService, 'revalidateActor')
      .mockResolvedValueOnce(actor)
      .mockResolvedValueOnce(actor)
      .mockResolvedValueOnce({ ...actor, permissions: ['network_devices:view'] });
    expect(await tool.handler({ networkDeviceId: 501 }, makeContext()))
      .toMatchObject({ success: false, errorCode: 'NETWORK_DEVICE_INVESTIGATION_FORBIDDEN' });
  });
});

describe('selectHertzBeatInvestigationProfileVersion (Network devices)', () => {
  it('selects ops v6 for huawei_switch and snmp_if_mib alerts', () => {
    expect(selectHertzBeatInvestigationProfileVersion({ memberApps: new Set(['huawei_switch']) })).toBe(6);
    expect(selectHertzBeatInvestigationProfileVersion({ memberApps: new Set(['snmp_if_mib']) })).toBe(6);
    expect(selectHertzBeatInvestigationProfileVersion({ memberApps: new Set(['mysql', 'huawei_switch']), primaryApp: 'mysql' })).toBe(6);
  });
});
