import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestActor } from '../../tests/helpers/index.js';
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
  createReadNetworkDeviceStatusTool, summarizeNetworkInterfaces,
  type NetworkDeviceReadonlyStoreLike, type NetworkDeviceSnmpAdapterLike,
} from './network-device-status-tool.js';

const mkActor = (ov: Partial<ActorContext> = {}): ActorContext => createTestActor({
  userId: 71, username: 'netops-eng', roles: ['operator'], requestId: 'req-net-1249',
  permissions: ['network_devices:view', 'network_devices:manage'], instanceScopes: {},
  resourceBoundary: { instanceIds: [], serverIds: [], networkDeviceIds: [501] }, ...ov,
});

const mkCtx = (ov: Partial<ToolExecutionContext> = {}): ToolExecutionContext => ({
  sessionId: 'sess-1249', investigationId: 'inv-1249', actor: mkActor(),
  policyDecision: { allow: true, reasonCode: 'ALLOW' } as ToolExecutionContext['policyDecision'], ...ov,
});

const mkDevice = (ov: Partial<NetworkDevicePublicDto> = {}): NetworkDevicePublicDto => ({
  id: 501, name: 'core-sw-01', label: 'DC1 Core Switch', host: '10.50.0.10', site: 'DC1',
  vendor: 'huawei', model: 'CE6857-48S6CQ', os_version: 'VRP V200R019C10', serial_number: 'SN123456',
  snmp_port: 161, ssh_port: 22, status: 'online', last_check_at: null, collection_enabled: true,
  created_at: new Date(), updated_at: new Date(), snmpVersion: 3, hasSnmpCredential: true, hasSshCredential: false, ...ov,
});

describe('summarizeNetworkInterfaces', () => {
  it('partitions interface statuses cleanly, prioritizes unexpected down and error/discard ports, and honors include_healthy_interfaces', () => {
    const now = new Date('2026-12-22T04:00:00.000Z');
    const leaked = `comm_${randomBytes(6).toString('hex')}`;
    const obs = (metricId: string, rawValue: number, iface: string, if_index: string, direction: string) => ({
      metricId, value: null, rawValue, dimensions: { interface: iface, if_index, direction },
      observedAt: now, quality: 'unknown' as const, source: 'snmpv3' as const, reason: 'counter_baseline',
    });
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
        obs('interface_in_bps', 900_000, 'GE1/0/1', '1', 'in'),
        obs('interface_error_rate', 18, 'GE1/0/3', '3', 'in'),
        obs('interface_drop_rate', 7, 'GE1/0/3', '3', 'out'),
      ],
    };

    const abnormalOnly = summarizeNetworkInterfaces(collection, false);
    expect(abnormalOnly.summary).toEqual({
      total: 5, oper_up: 2, oper_down: 1, admin_down: 1, testing: 0, unknown: 1,
      interfaces_with_errors_or_discards: 1, healthy_interfaces_omitted: 1, counter_semantics: 'cumulative_snapshot_not_rate',
    });
    expect(abnormalOnly.interfaces.map(i => i.if_index)).toEqual([2, 5, 3, 4]);
    expect(abnormalOnly.interfaces[0]!.alias).not.toContain(leaked);
    expect(abnormalOnly.interfaces[2]).toMatchObject({ if_index: 3, in_errors: 18, out_discards: 7, out_errors: null, in_discards: null });

    const allIncluded = summarizeNetworkInterfaces(collection, true);
    expect(allIncluded.summary.healthy_interfaces_omitted).toBe(0);
    expect(allIncluded.interfaces.map(i => i.if_index)).toEqual([2, 5, 3, 4, 1]);
  });
});

describe('read_network_device_status tool handler', () => {
  const authCred = `auth-${randomBytes(8).toString('hex')}`;
  const privCred = `priv-${randomBytes(8).toString('hex')}`;
  const snmpComm = `comm-${randomBytes(8).toString('hex')}`;
  const descrTok = `tok-${randomBytes(6).toString('hex')}`;

  const mkV3Creds = (): NetworkDeviceCredentials => ({
    protocol: 'snmpv3', username: 'slide_snmp_ro', securityLevel: 'authPriv',
    authProtocol: 'SHA', authSecret: authCred, privacyProtocol: 'AES', privacySecret: privCred,
  });

  function mkFixture(transport: HuaweiSnmpTransport, opts: { device?: Partial<NetworkDevicePublicDto>; credentials?: NetworkDeviceCredentials | null } = {}) {
    const deviceStore: NetworkDeviceReadonlyStoreLike = {
      getDeviceById: vi.fn(async () => mkDevice(opts.device)),
      getCredentials: vi.fn(async () => (opts.credentials === undefined ? mkV3Creds() : opts.credentials)),
    };
    const authorizeTarget = vi.fn(async () => ({ hostname: '10.50.0.10', address: '10.50.0.10', port: 161 }));
    return { deviceStore, authorizeTarget, createAdapter: () => new HuaweiAdapter(transport) };
  }

  beforeEach(() => { vi.spyOn(actorContextService, 'revalidateActor').mockImplementation(async (actor) => actor); });
  afterEach(() => { vi.restoreAllMocks(); });

  it('performs pure read-only SNMPv3 snapshot via HuaweiAdapter, surfaces mib_unsupported honestly, pins resolved IP, and leaks zero secrets', async () => {
    const seenConfigs: SnmpConfig[] = [];
    const transport: HuaweiSnmpTransport = {
      get: vi.fn(async (cfg, oids) => {
        seenConfigs.push(cfg);
        return oids.map((oid) => ({
          oid,
          value: oid === '1.3.6.1.2.1.1.3.0' ? 360_000 : oid === '1.3.6.1.2.1.1.5.0' ? 'core-sw-01'
            : oid === '1.3.6.1.2.1.1.1.0' ? ['Huawei VRP pass', 'word=', descrTok].join('') : null,
        }));
      }),
      table: vi.fn(async (cfg) => {
        seenConfigs.push(cfg);
        return [
          { index: '1', values: { '1': 1, '2': 'GE1/0/1', '5': 1_000_000_000, '7': 1, '8': 1, '10': 500_000, '16': 400_000, '14': 0, '20': 0, '13': 0, '19': 0 } },
          { index: '2', values: { '1': 2, '2': 'GE1/0/2', '5': 10_000_000_000, '6': Buffer.from('012345'), '7': 1, '8': 2, '10': 100, '16': 200, '18': 999, '14': 12, '20': 4, '13': 3, '19': 0 } },
        ];
      }),
    };

    const res = await createReadNetworkDeviceStatusTool(mkFixture(transport)).handler({ networkDeviceId: 501 }, mkCtx());
    expect(res.success).toBe(true);
    expect(seenConfigs.length).toBeGreaterThanOrEqual(3);
    for (const cfg of seenConfigs) {
      expect(cfg.host).toBe('10.50.0.10');
      expect(cfg.port).toBe(161);
      expect(cfg.timeoutMs).toBeGreaterThanOrEqual(250);
    }

    const serialized = JSON.stringify(res);
    for (const s of [authCred, privCred, descrTok, 'slide_snmp_ro']) expect(serialized).not.toContain(s);
    expect(res.data).toMatchObject({
      networkDeviceId: 501, vendor: 'huawei', source: 'snmp_direct', snmp_protocol: 'snmpv3', truncated: false,
      probe: { reachable: true, sys_name: 'core-sw-01', uptime_seconds: 3600, quality: 'good' },
      system_metrics: [
        { metric_id: 'device_uptime_seconds', value: 3600, quality: 'good' },
        { metric_id: 'device_cpu_percent', value: null, quality: 'unknown', reason: 'mib_unsupported' },
        { metric_id: 'device_memory_percent', value: null, quality: 'unknown', reason: 'mib_unsupported' },
        { metric_id: 'device_temperature_celsius', value: null, quality: 'unknown', reason: 'mib_unsupported' },
      ],
      interface_summary: {
        total: 2, oper_up: 1, oper_down: 1, admin_down: 0,
        interfaces_with_errors_or_discards: 1, healthy_interfaces_omitted: 1, counter_semantics: 'cumulative_snapshot_not_rate',
      },
      interfaces: [{
        if_index: 2, name: 'GE1/0/2', alias: null, admin_status: 'up', oper_status: 'down',
        in_octets: 100, out_octets: 200, in_errors: 12, out_errors: 4, in_discards: 3, out_discards: 0,
      }],
    });
  });

  it('degrades gracefully when ifTable exceeds SNMP_RESPONSE_LIMIT while preserving probe and system_metrics', async () => {
    const transport: HuaweiSnmpTransport = {
      get: vi.fn(async (_cfg, oids) => oids.map((oid) => ({ oid, value: oid === '1.3.6.1.2.1.1.3.0' ? 10_000 : 'edge-sw-02' }))),
      table: vi.fn(async () => { throw new SnmpClientError('SNMP_RESPONSE_LIMIT', 'SNMP table response exceeded 64 KiB'); }),
    };
    const res = await createReadNetworkDeviceStatusTool(mkFixture(transport, { credentials: { protocol: 'snmpv2c', username: '', community: snmpComm } }))
      .handler({ networkDeviceId: 501 }, mkCtx());

    expect(res.success).toBe(true);
    expect(JSON.stringify(res)).not.toContain(snmpComm);
    expect(res.data).toMatchObject({
      snmp_protocol: 'snmpv2c', probe: { reachable: true, uptime_seconds: 100 },
      interface_summary: null, interfaces: null,
      degraded_sections: [{ section: 'interfaces', reason: 'SNMP_RESPONSE_LIMIT' }],
    });
  });

  it('short-circuits interfaces when system_metrics times out and fails closed when probe is unreachable/auth-failed', async () => {
    const adapter: NetworkDeviceSnmpAdapterLike = {
      probe: vi.fn(async () => ({ reachable: true, sysName: 'sw-timeout', uptimeSeconds: 90, observedAt: new Date(), quality: 'good' as const })),
      collectSystemMetrics: vi.fn(async () => { throw new SnmpClientError('SNMP_TIMEOUT', 'SNMP request timed out'); }),
      collectInterfaces: vi.fn(async () => ({ interfaces: [], observations: [], observedAt: new Date() })),
    };
    const deviceStore: NetworkDeviceReadonlyStoreLike = {
      getDeviceById: vi.fn(async () => mkDevice()),
      getCredentials: vi.fn(async () => mkV3Creds()),
    };
    const authorizeTarget = vi.fn(async () => ({ hostname: '10.50.0.10', address: '10.50.0.10', port: 161 }));
    const tool = createReadNetworkDeviceStatusTool({ deviceStore, authorizeTarget, createAdapter: () => adapter });

    const res = await tool.handler({ networkDeviceId: 501 }, mkCtx());
    expect(res.success).toBe(true);
    expect(adapter.collectInterfaces).not.toHaveBeenCalled();
    expect(res.data).toMatchObject({
      system_metrics: null, interface_summary: null, interfaces: null,
      degraded_sections: [{ section: 'system_metrics', reason: 'SNMP_TIMEOUT' }, { section: 'interfaces', reason: 'SNMP_TIMEOUT' }],
    });

    (adapter.probe as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error(`USM auth failed for ${authCred}`));
    const authFail = await tool.handler({ networkDeviceId: 501 }, mkCtx());
    expect(authFail).toMatchObject({ success: false, errorCode: 'SNMP_AUTH_FAILED' });
    expect(JSON.stringify(authFail)).not.toContain(authCred);

    let capturedSignal: AbortSignal | undefined;
    (adapter.probe as ReturnType<typeof vi.fn>).mockImplementationOnce((cfg: SnmpConfig) => { capturedSignal = cfg.signal; return new Promise(() => {}); });
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('cancelled')), 20);
    expect(await tool.handler({ networkDeviceId: 501 }, mkCtx({ signal: controller.signal }))).toMatchObject({ success: false, errorCode: 'INVESTIGATION_ABORTED' });
    expect(capturedSignal?.aborted).toBe(true);
  });

  it('fails closed on viewer (network_devices:view only), service actor, out-of-boundary ID, unknown args, plaintext creds, SSH-only creds, SSRF, TOCTOU drift, and post-SNMP revocation', async () => {
    const fx = mkFixture({
      get: vi.fn(async (_cfg, oids) => oids.map((oid) => ({ oid, value: 100 }))),
      table: vi.fn(async () => []),
    });
    const tool = createReadNetworkDeviceStatusTool(fx);
    const forbidden = { success: false, errorCode: 'NETWORK_DEVICE_INVESTIGATION_FORBIDDEN' };

    for (const [args, ctxOv, expected] of [
      [{ networkDeviceId: 501 }, { actor: mkActor({ permissions: ['network_devices:view'] }) }, forbidden],
      [{ networkDeviceId: 501 }, { actor: mkActor({ username: 'admin', roles: ['admin'], permissions: ['network_devices:view'] }) }, forbidden],
      [{ networkDeviceId: 501 }, { actor: mkActor({ principalKind: 'service' }) }, forbidden],
      [{ networkDeviceId: 999 }, {}, forbidden],
      [{ networkDeviceId: 501, command: 'display current-configuration' }, {}, forbidden],
      [{ networkDeviceId: 501, include_healthy_interfaces: 'yes' }, {}, forbidden],
      [{ networkDeviceId: 501, include_healthy_interfaces: null }, {}, forbidden],
      [{ networkDeviceId: 501, community: snmpComm }, {}, { success: false, errorCode: 'PLAINTEXT_CREDENTIAL_DENIED' }],
      [{ networkDeviceId: 501, credential_ref: 'ref-1' }, {}, { success: false, errorCode: 'PLAINTEXT_CREDENTIAL_DENIED' }],
    ] as Array<[Record<string, unknown>, Partial<ToolExecutionContext>, Record<string, unknown>]>) {
      expect(await tool.handler(args, mkCtx(ctxOv))).toMatchObject(expected);
    }

    (fx.deviceStore.getCredentials as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null);
    expect(await tool.handler({ networkDeviceId: 501 }, mkCtx())).toMatchObject({ success: false, errorCode: 'SNMP_CREDENTIAL_UNAVAILABLE' });
    (fx.deviceStore.getCredentials as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ protocol: 'ssh', username: 'netops', credentialType: 'password', credentialValue: 'unused' });
    expect(await tool.handler({ networkDeviceId: 501 }, mkCtx())).toMatchObject({ success: false, errorCode: 'SNMP_CREDENTIAL_UNAVAILABLE' });

    (fx.authorizeTarget as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new NetworkDeviceTargetPolicyError('SNMP_TARGET_ADDRESS_DENIED'));
    expect(await tool.handler({ networkDeviceId: 501 }, mkCtx())).toMatchObject({ success: false, errorCode: 'SNMP_TARGET_DENIED' });

    (fx.deviceStore.getDeviceById as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(mkDevice({ host: '10.50.0.10' }))
      .mockResolvedValueOnce(mkDevice({ host: '10.50.0.99' }));
    expect(await tool.handler({ networkDeviceId: 501 }, mkCtx())).toMatchObject(forbidden);

    const actor = mkActor();
    vi.spyOn(actorContextService, 'revalidateActor')
      .mockResolvedValueOnce(actor).mockResolvedValueOnce(actor)
      .mockResolvedValueOnce({ ...actor, permissions: ['network_devices:view'] });
    expect(await tool.handler({ networkDeviceId: 501 }, mkCtx())).toMatchObject(forbidden);
  });
});

describe('selectHertzBeatInvestigationProfileVersion (Network devices)', () => {
  it('selects ops v6 for huawei_switch and snmp_if_mib alerts', () => {
    expect(selectHertzBeatInvestigationProfileVersion({ memberApps: new Set(['huawei_switch']) })).toBe(6);
    expect(selectHertzBeatInvestigationProfileVersion({ memberApps: new Set(['snmp_if_mib']) })).toBe(6);
    expect(selectHertzBeatInvestigationProfileVersion({ memberApps: new Set(['mysql', 'huawei_switch']), primaryApp: 'mysql' })).toBe(6);
  });
});
