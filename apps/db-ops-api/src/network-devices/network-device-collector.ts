import type { Pool } from 'mysql2/promise';
import { dbConnection } from '../db-connection.js';
import { authorizeNetworkDeviceTarget } from '../security/network-device-target-policy.js';
import { HuaweiAdapter, type HuaweiInterfaceSnapshot, type HuaweiMetricObservation } from './huawei-adapter.js';
import { networkDeviceDatabaseService, type NetworkDeviceCredentials } from './network-device-database-service.js';
import { SnmpClient } from './snmp-client.js';
import type { SnmpConfig, SnmpV3Config } from './snmp-types.js';

export interface NetworkDeviceCollectionTarget {
  id: number; host: string; snmpPort: number; model?: string | null; osVersion?: string | null; collectionEnabled: boolean;
}
export interface NetworkDeviceCollectionStore {
  getDevice(id: number): Promise<NetworkDeviceCollectionTarget | null>;
  getCollectionEnabledDevices?(): Promise<NetworkDeviceCollectionTarget[]>;
  getCredentials(id: number): Promise<NetworkDeviceCredentials | null>;
  updateStatus(id: number, status: 'online' | 'error' | 'unreachable'): Promise<void>;
  upsertInterface(id: number, snapshot: HuaweiInterfaceSnapshot, observedAt: Date): Promise<void>;
  insertObservations(id: number, observations: HuaweiMetricObservation[]): Promise<void>;
  legacySourceActive?(id: number): Promise<boolean>;
}
export interface NetworkDeviceCollectorOptions {
  heartbeatMs?: number; maxFailuresBeforeUnreachable?: number; commandTimeoutMs?: number;
  authorizeTarget?: typeof authorizeNetworkDeviceTarget;
  targetPolicy?: { allowedCidrs?: string; allowedPorts?: readonly number[]; production?: boolean; lookup?: (hostname: string) => Promise<Array<{ address: string }>> };
}

const LOCAL_ERROR_CODES = new Set(['SNMP_TARGET_DENIED', 'SNMP_AUTH_FAILED', 'SNMP_UNSUPPORTED_SECURITY']);
function stableError(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error ? String((error as any).code) : '';
  if (/^SNMP_[A-Z0-9_]+$/.test(code)) return code;
  const reason = error && typeof error === 'object' && 'reasonCode' in error ? String((error as any).reasonCode) : '';
  if (reason === 'SNMP_TARGET_POLICY_NOT_CONFIGURED') return reason;
  if (reason.startsWith('SNMP_TARGET_')) return 'SNMP_TARGET_DENIED';
  const msg = error instanceof Error ? error.message : String(error);
  return /timeout/i.test(msg) ? 'SNMP_TIMEOUT' : /auth|usm|security/i.test(msg) ? 'SNMP_AUTH_FAILED' : 'SNMP_RESPONSE_INVALID';
}

export function toSnmpConfig(target: NetworkDeviceCollectionTarget, credentials: NetworkDeviceCredentials, authorizedHost = target.host): SnmpConfig {
  const fail = (code: string): never => { throw Object.assign(new Error(code), { code }); };
  if (credentials.protocol === 'snmpv2c') {
    if (!credentials.community) fail('SNMP_AUTH_FAILED');
    return { version: 2, host: authorizedHost, port: target.snmpPort, community: credentials.community! };
  }
  if (credentials.protocol !== 'snmpv3' || !credentials.username || !credentials.securityLevel) fail('SNMP_AUTH_FAILED');
  if ((credentials.authProtocol && !['SHA', 'MD5'].includes(credentials.authProtocol)) || (credentials.privacyProtocol && !['AES', 'DES'].includes(credentials.privacyProtocol))) fail('SNMP_UNSUPPORTED_SECURITY');
  return {
    host: authorizedHost, port: target.snmpPort, username: credentials.username, securityLevel: credentials.securityLevel!,
    authProtocol: credentials.authProtocol as SnmpV3Config['authProtocol'], authSecret: credentials.authSecret,
    privacyProtocol: credentials.privacyProtocol as SnmpV3Config['privacyProtocol'], privacySecret: credentials.privacySecret,
  };
}

export class NetworkDeviceCollector {
  constructor(private readonly store: NetworkDeviceCollectionStore, private readonly adapter: Pick<HuaweiAdapter, 'probe' | 'collectSystemMetrics' | 'collectInterfaces'>, private readonly options: NetworkDeviceCollectorOptions = {}) {}
  start(): void {}
  stop(): void {}

  async collectDevice(id: number): Promise<{ success: boolean; error?: string; succeededMetricIds?: string[] }> {
    const target = await this.store.getDevice(id);
    if (!target) return { success: false, error: 'NETWORK_DEVICE_NOT_FOUND' };
    if (!target.collectionEnabled) return { success: false, error: 'COLLECTION_DISABLED' };
    let snmpConfig: SnmpConfig;
    try {
      const authorized = await (this.options.authorizeTarget ?? authorizeNetworkDeviceTarget)({ host: target.host, port: target.snmpPort }, this.options.targetPolicy ?? {});
      const credentials = await this.store.getCredentials(id);
      if (!credentials) { await this.store.updateStatus(id, 'error').catch(() => undefined); return { success: false, error: 'SNMP_AUTH_FAILED' }; }
      snmpConfig = toSnmpConfig(target, credentials, authorized.address);
    } catch (error) {
      const code = stableError(error);
      if (LOCAL_ERROR_CODES.has(code)) await this.store.updateStatus(id, 'error').catch(() => undefined);
      return { success: false, error: code };
    }
    let probe: Awaited<ReturnType<typeof this.adapter.probe>>;
    try { probe = await this.adapter.probe({ ...snmpConfig, timeoutMs: this.options.commandTimeoutMs ?? 15000 }); }
    catch (error) {
      const code = stableError(error);
      await this.store.updateStatus(id, LOCAL_ERROR_CODES.has(code) ? 'error' : 'unreachable').catch(() => undefined);
      return { success: false, error: code };
    }
    if (!probe.reachable) { await this.store.updateStatus(id, 'unreachable').catch(() => undefined); return { success: false, error: 'SNMP_RESPONSE_INVALID' }; }
    try { await this.store.updateStatus(id, 'online'); } catch { return { success: false, error: 'RESOURCE_STORE_UNAVAILABLE' }; }
    return { success: true, succeededMetricIds: [] };
  }
}

export class MysqlNetworkDeviceCollectionStore implements NetworkDeviceCollectionStore {
  constructor(private readonly poolProvider: () => Pool | null = () => dbConnection.getPool()) {}
  private pool(): Pool { const p = this.poolProvider(); if (!p) throw new Error('RESOURCE_STORE_UNAVAILABLE'); return p; }
  private mapTarget = (r: any): NetworkDeviceCollectionTarget => ({ ...r, id: Number(r.id), snmpPort: Number(r.snmpPort), collectionEnabled: Boolean(r.collectionEnabled) });

  async getDevice(id: number): Promise<NetworkDeviceCollectionTarget | null> {
    const [rows] = await this.pool().execute<any[]>("SELECT id, host, snmp_port AS snmpPort, model, os_version AS osVersion, collection_enabled AS collectionEnabled FROM network_devices WHERE id = ? AND lifecycle_state <> 'deleted' LIMIT 1", [id]);
    return rows[0] ? this.mapTarget(rows[0]) : null;
  }
  async getCollectionEnabledDevices(): Promise<NetworkDeviceCollectionTarget[]> {
    const [rows] = await this.pool().execute<any[]>("SELECT id, host, snmp_port AS snmpPort, model, os_version AS osVersion, collection_enabled AS collectionEnabled FROM network_devices WHERE collection_enabled = 1 AND lifecycle_state <> 'deleted' ORDER BY id");
    return rows.map((r) => ({ ...this.mapTarget(r), collectionEnabled: true }));
  }
  getCredentials(id: number) { return networkDeviceDatabaseService.getCredentials(id); }
  updateStatus(id: number, status: 'online' | 'error' | 'unreachable') { return networkDeviceDatabaseService.updateStatus(id, status); }
  async upsertInterface(id: number, s: HuaweiInterfaceSnapshot, observedAt: Date): Promise<void> {
    await this.pool().execute(
      `INSERT INTO network_device_interfaces (device_id, if_index, if_name, if_alias, speed_bps, admin_status, oper_status, last_seen_at)
       SELECT d.id, ?, ?, ?, ?, ?, ?, ? FROM network_devices d WHERE d.id = ? AND d.lifecycle_state <> 'deleted' FOR SHARE
       ON DUPLICATE KEY UPDATE if_name = VALUES(if_name), if_alias = VALUES(if_alias), speed_bps = VALUES(speed_bps), admin_status = VALUES(admin_status), oper_status = VALUES(oper_status), last_seen_at = VALUES(last_seen_at)`,
      [s.ifIndex, s.name, s.alias ?? null, s.speedBps, s.adminStatus, s.operStatus, observedAt, id],
    );
  }
  async insertObservations(_id: number, _observations: HuaweiMetricObservation[]): Promise<void> { throw new Error('METRIC_HISTORY_READ_ONLY'); }
}

export const networkDeviceCollector = new NetworkDeviceCollector(new MysqlNetworkDeviceCollectionStore(), new HuaweiAdapter(new SnmpClient()));
