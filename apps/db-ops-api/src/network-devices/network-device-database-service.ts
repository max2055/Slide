import { isCredentialRotationRequired } from '../credential-rotation.js';
import type { HertzBeatResourceSummary } from '../monitoring/hertzbeat/contract.js';
import { dbConnection, decryptData, encryptData, needsEncryptionMigration } from '../db-connection.js';
import { normalizeSshHostKeyFingerprint } from '../security/ssh-host-key.js';
import {
  parseNetworkDeviceCreateInput,
  parseNetworkDeviceUpdateInput,
  type NetworkDeviceCredentialProtocol,
  type NetworkDevicePublicDto,
  type NetworkDeviceRow,
  type NetworkDeviceUpdateInput,
  type SnmpV2CredentialInput,
  type SnmpV3CredentialInput,
  type SshCredentialInput,
} from '../resources/network-device-types.js';

interface SqlExecutor {
  execute<T = unknown>(sql: string, values?: unknown[]): Promise<[T, any?]>;
}

interface SqlConnection extends SqlExecutor {
  beginTransaction(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  release(): void;
}

interface SqlPool extends SqlExecutor {
  getConnection(): Promise<SqlConnection>;
}

export interface NetworkDeviceCredentials {
  protocol: NetworkDeviceCredentialProtocol;
  username: string;
  securityLevel?: SnmpV3CredentialInput['securityLevel'];
  authProtocol?: SnmpV3CredentialInput['authProtocol'];
  authSecret?: string;
  privacyProtocol?: SnmpV3CredentialInput['privacyProtocol'];
  privacySecret?: string;
  credentialType?: SshCredentialInput['credentialType'];
  credentialValue?: string;
  sshTrustMode?: string | null;
  hostKeyFingerprint?: string;
  community?: string;
}

const DEVICE_COLUMNS = `d.id, d.name, d.label, d.host, d.site, d.vendor, d.model, d.os_version, d.serial_number,
  d.snmp_port, d.ssh_port, d.status, d.last_check_at, d.collection_enabled, d.created_at, d.updated_at,
  d.hertzbeat_monitor_id, d.hertzbeat_app, d.hertzbeat_sync_status, d.hertzbeat_owner_key,
  d.hertzbeat_monitor_host, d.hertzbeat_monitor_port, d.hertzbeat_collection_interval,
  d.hertzbeat_bound_at_ms, d.hertzbeat_last_error`;

export class NetworkDeviceDatabaseService {
  constructor(private readonly poolProvider: () => SqlPool | null = () => dbConnection.getPool() as unknown as SqlPool | null) {}

  async getAllDevices(): Promise<NetworkDevicePublicDto[]> {
    const pool = this.pool();
    const [rows] = await pool.execute<Array<any>>(
      `SELECT ${DEVICE_COLUMNS},
              EXISTS (SELECT 1 FROM network_device_credentials c WHERE c.device_id = d.id AND c.protocol IN ('snmpv2c','snmpv3')) AS has_snmp_credential,
              (SELECT c.protocol FROM network_device_credentials c WHERE c.device_id=d.id AND c.protocol IN ('snmpv2c','snmpv3') ORDER BY c.protocol LIMIT 1) AS snmp_protocol,
              EXISTS (SELECT 1 FROM network_device_credentials c WHERE c.device_id = d.id AND c.protocol = 'ssh') AS has_ssh_credential,
              (SELECT c.credential_type FROM network_device_credentials c WHERE c.device_id=d.id AND c.protocol='ssh') AS ssh_credential_type,
              (SELECT c.ssh_trust_mode FROM network_device_credentials c WHERE c.device_id=d.id AND c.protocol='ssh') AS ssh_trust_mode,
              (SELECT c.host_key_fingerprint FROM network_device_credentials c WHERE c.device_id=d.id AND c.protocol='ssh') AS ssh_host_key_fingerprint
       FROM network_devices d WHERE d.lifecycle_state <> 'deleted' ORDER BY d.host, d.id`,
    );
    return rows.map((row) => this.publicDto(row));
  }

  async getDeviceById(id: number): Promise<NetworkDevicePublicDto | null> {
    const pool = this.pool();
    const [rows] = await pool.execute<Array<any>>(
      `SELECT ${DEVICE_COLUMNS},
              EXISTS (SELECT 1 FROM network_device_credentials c WHERE c.device_id = d.id AND c.protocol IN ('snmpv2c','snmpv3')) AS has_snmp_credential,
              (SELECT c.protocol FROM network_device_credentials c WHERE c.device_id=d.id AND c.protocol IN ('snmpv2c','snmpv3') ORDER BY c.protocol LIMIT 1) AS snmp_protocol,
              EXISTS (SELECT 1 FROM network_device_credentials c WHERE c.device_id = d.id AND c.protocol = 'ssh') AS has_ssh_credential,
              (SELECT c.credential_type FROM network_device_credentials c WHERE c.device_id=d.id AND c.protocol='ssh') AS ssh_credential_type,
              (SELECT c.ssh_trust_mode FROM network_device_credentials c WHERE c.device_id=d.id AND c.protocol='ssh') AS ssh_trust_mode,
              (SELECT c.host_key_fingerprint FROM network_device_credentials c WHERE c.device_id=d.id AND c.protocol='ssh') AS ssh_host_key_fingerprint
       FROM network_devices d WHERE d.id = ? AND d.lifecycle_state <> 'deleted' LIMIT 1`, [id],
    );
    return rows[0] ? this.publicDto(rows[0]) : null;
  }

  /** Internal collector-only credential read. This method is intentionally not used by DTO routes. */
  async getCredentials(id: number, protocol?: NetworkDeviceCredentialProtocol): Promise<NetworkDeviceCredentials | null> {
    const pool = this.pool();
    const values: unknown[] = [id];
    const where = protocol ? ' AND c.protocol = ?' : " AND c.protocol IN ('snmpv2c','snmpv3')";
    if (protocol) values.push(protocol);
    const [rows] = await pool.execute<Array<any>>(
      `SELECT c.protocol, c.username, c.security_level, c.auth_protocol, c.privacy_protocol,
              c.auth_secret_encrypted, c.privacy_secret_encrypted, c.community_encrypted, c.credential_type,
              c.credential_encrypted, c.host_key_fingerprint, c.ssh_trust_mode
       FROM network_device_credentials c
       INNER JOIN network_devices d ON d.id = c.device_id AND d.lifecycle_state <> 'deleted'
       WHERE c.device_id = ?${where} ORDER BY c.protocol`, values,
    );
    const row = rows[0];
    if (!row) return null;
    if (row.credential_encrypted && isCredentialRotationRequired(this.decryptSecret(row.credential_encrypted))) return null;
    if (row.protocol === 'snmpv3') {
      const authSecret = row.auth_secret_encrypted ? this.decryptSecret(row.auth_secret_encrypted) : undefined;
      const privacySecret = row.privacy_secret_encrypted ? this.decryptSecret(row.privacy_secret_encrypted) : undefined;
      if ((authSecret && isCredentialRotationRequired(authSecret)) || (privacySecret && isCredentialRotationRequired(privacySecret))) {
        return null;
      }
      return {
        protocol: 'snmpv3', username: row.username, securityLevel: row.security_level,
        authProtocol: row.auth_protocol ?? undefined, privacyProtocol: row.privacy_protocol ?? undefined,
        authSecret,
        privacySecret,
      };
    }
    if (row.protocol === 'snmpv2c') {
      const community = row.community_encrypted ? this.decryptSecret(row.community_encrypted) : undefined;
      if (community && isCredentialRotationRequired(community)) return null;
      return { protocol: 'snmpv2c', username: '', community };
    }
    const encrypted = row.credential_encrypted;
    const value = encrypted ? this.decryptSecret(encrypted) : undefined;
    return {
      protocol: 'ssh', username: row.username, credentialType: row.credential_type,
      credentialValue: value, sshTrustMode: row.ssh_trust_mode, hostKeyFingerprint: row.host_key_fingerprint ?? undefined,
    };
  }

  async createDevice(raw: unknown): Promise<{ success: boolean; deviceId?: number; error?: string; errorCode?: 'NETWORK_DEVICE_EXISTS' }> {
    let connection: SqlConnection | null = null;
    try {
      const input = parseNetworkDeviceCreateInput(raw);
      const pool = this.pool();
      const executor = connection = await pool.getConnection();
      await connection.beginTransaction();
      const [result] = await executor.execute<any>(
        `INSERT INTO network_devices
          (name, label, host, site, vendor, model, os_version, serial_number, snmp_port, ssh_port, collection_enabled)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [input.name, input.label ?? null, input.host, input.site ?? null, input.vendor, input.model ?? null,
          input.osVersion ?? null, input.serialNumber ?? null, input.snmpPort, input.sshPort, input.collectionEnabled === false ? 0 : 1],
      );
      const id = Number(result.insertId);
      if (input.snmpv3) await this.saveSnmpCredentials(executor, id, input.snmpv3);
      if (input.snmpv2c) await this.saveSnmpV2Credentials(executor, id, input.snmpv2c);
      if (input.ssh) await this.saveSshCredentials(executor, id, input.ssh);
      if (connection) await connection.commit();
      return { success: true, deviceId: id };
    } catch (error: any) {
      if (connection) await connection.rollback().catch(() => undefined);
      if (error?.code === 'ER_DUP_ENTRY') return { success: false, error: '该网络设备地址和 SNMP 端口已被纳管', errorCode: 'NETWORK_DEVICE_EXISTS' };
      return { success: false, error: this.safeError(error) };
    } finally { connection?.release(); }
  }

  async updateDevice(id: number, raw: unknown): Promise<{ success: boolean; error?: string }> {
    let connection: SqlConnection | null = null;
    try {
      const input = parseNetworkDeviceUpdateInput(raw);
      const pool = this.pool();
      const executor = connection = await pool.getConnection();
      await connection.beginTransaction();
      // Lock the parent even for credential-only updates: concurrent switches must serialize.
      const [devices] = await executor.execute<Array<{ id: number; host: string; snmp_port: number; vendor: string; hertzbeat_sync_status?: string }>>(
        "SELECT id, host, snmp_port, vendor, hertzbeat_sync_status FROM network_devices WHERE id = ? AND lifecycle_state <> 'deleted' FOR UPDATE",
        [id],
      );
      if (!devices.length) { await connection.rollback(); return { success: false, error: '网络设备不存在' }; }
      const existing = devices[0];
      if (existing.hertzbeat_sync_status !== undefined && existing.hertzbeat_sync_status !== 'none') {
        const hostChanged = input.host !== undefined && input.host.trim().toLowerCase() !== String(existing.host ?? '').trim().toLowerCase();
        const portChanged = input.snmpPort !== undefined && Number(input.snmpPort) !== Number(existing.snmp_port);
        const vendorChanged = input.vendor !== undefined
          && input.vendor.trim().toLowerCase() !== String(existing.vendor ?? '').trim().toLowerCase();
        if (hostChanged || portChanged || vendorChanged) {
          await connection.rollback();
          return { success: false, error: 'MANAGED_MONITOR_IDENTITY_LOCKED' };
        }
      }
      const updates: string[] = [];
      const values: unknown[] = [];
      const fields: Array<[keyof NetworkDeviceUpdateInput, string]> = [
        ['name', 'name'], ['label', 'label'], ['host', 'host'], ['site', 'site'], ['vendor', 'vendor'],
        ['model', 'model'], ['osVersion', 'os_version'], ['serialNumber', 'serial_number'], ['snmpPort', 'snmp_port'], ['sshPort', 'ssh_port'],
      ];
      for (const [key, column] of fields) {
        if ((input as any)[key] !== undefined) { updates.push(`${column} = ?`); values.push((input as any)[key] ?? null); }
      }
      if (input.collectionEnabled !== undefined) { updates.push('collection_enabled = ?'); values.push(input.collectionEnabled ? 1 : 0); }
      if (updates.length > 0) {
        values.push(id);
        await executor.execute(`UPDATE network_devices SET ${updates.join(', ')} WHERE id = ? AND lifecycle_state <> 'deleted'`, values);
      }
      if (input.snmpv3) await this.saveSnmpCredentials(executor, id, input.snmpv3);
      if (input.snmpv2c) await this.saveSnmpV2Credentials(executor, id, input.snmpv2c);
      if (input.sshTrust) {
        const [rows] = await executor.execute<any[]>('SELECT credential_type FROM network_device_credentials WHERE device_id=? AND protocol=\'ssh\' FOR UPDATE', [id]);
        if (rows[0]?.credential_type !== 'key' || input.ssh) throw new Error('SSH_TRUST_TARGET_INVALID');
        await executor.execute("UPDATE network_device_credentials SET ssh_trust_mode=?,host_key_fingerprint=? WHERE device_id=? AND protocol='ssh'", [input.sshTrust.mode, input.sshTrust.fingerprint ?? null, id]);
      }
      if ((input.host !== undefined || input.sshPort !== undefined) && !input.ssh && !input.sshTrust) {
        await executor.execute("UPDATE network_device_credentials SET ssh_trust_mode='pending' WHERE device_id=? AND protocol='ssh' AND credential_type='key' AND ssh_trust_mode='insecure'", [id]);
      }
      if (input.ssh) await this.saveSshCredentials(executor, id, input.ssh);
      if (connection) await connection.commit();
      return { success: true };
    } catch (error: any) {
      if (connection) await connection.rollback().catch(() => undefined);
      if (error?.code === 'ER_DUP_ENTRY') return { success: false, error: '该网络设备地址和 SNMP 端口已被纳管' };
      return { success: false, error: this.safeError(error) };
    } finally { connection?.release(); }
  }

  async deleteDevice(id: number, removedBy: number | null = null): Promise<{ success: boolean; error?: string }> {
    const pool = this.pool();
    if (!pool.getConnection) throw new Error('RESOURCE_STORE_UNAVAILABLE');
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const [devices] = await connection.execute<Array<{ id: number }>>("SELECT id FROM network_devices WHERE id = ? AND lifecycle_state <> 'deleted' FOR UPDATE", [id]);
      if (!devices.length) { await connection.rollback(); return { success: false, error: '网络设备不存在' }; }
      const [relations] = await connection.execute<Array<{ id: number }>>(
        `SELECT id FROM resource_relations
         WHERE ((source_type = 'network_device' AND source_id = ?) OR (target_type = 'network_device' AND target_id = ?))
           AND (valid_until IS NULL OR valid_until > NOW(6)) LIMIT 1`, [id, id],
      );
      if (relations.length) { await connection.rollback(); return { success: false, error: 'NETWORK_DEVICE_HAS_RELATIONS' }; }
      const actorId = typeof removedBy === 'number' && Number.isSafeInteger(removedBy) && removedBy > 0 ? removedBy : null;
      const [updated] = await connection.execute<{ affectedRows?: number }>(
        `UPDATE network_devices
            SET lifecycle_state = 'deleted',
                removal_requested_at = COALESCE(removal_requested_at, NOW(6)),
                removed_at = NOW(6),
                removed_by = ?,
                collection_enabled = 0,
                hertzbeat_monitor_id = NULL,
                hertzbeat_app = NULL,
                hertzbeat_sync_status = 'none',
                hertzbeat_owner_key = NULL,
                hertzbeat_monitor_host = NULL,
                hertzbeat_monitor_port = NULL,
                hertzbeat_bound_at_ms = NULL,
                hertzbeat_last_error = NULL
          WHERE id = ? AND lifecycle_state <> 'deleted'`,
        [actorId, id],
      );
      if (!updated?.affectedRows) { await connection.rollback(); return { success: false, error: '网络设备不存在' }; }
      await connection.execute('DELETE FROM network_device_credentials WHERE device_id = ?', [id]);
      await connection.execute(
        `UPDATE resource_capabilities SET state = 'unsupported', reason = 'NETWORK_DEVICE_REMOVED',
           valid_until = NOW(6) WHERE resource_type = 'network_device' AND resource_id = ?`,
        [id],
      );
      await connection.execute('UPDATE report_configs SET enabled = 0 WHERE network_device_id = ? AND enabled = 1', [id]);
      await connection.commit();
      return { success: true };
    } catch (error: any) {
      await connection.rollback().catch(() => undefined);
      return { success: false, error: this.safeError(error) };
    } finally { connection.release(); }
  }

  async updateStatus(id: number, status: NetworkDeviceRow['status']): Promise<void> {
    await this.pool().execute("UPDATE network_devices SET status = ?, last_check_at = NOW() WHERE id = ? AND lifecycle_state <> 'deleted'", [status, id]);
  }

  private async exists(id: number): Promise<boolean> {
    const [rows] = await this.pool().execute<Array<{ id: number }>>("SELECT id FROM network_devices WHERE id = ? AND lifecycle_state <> 'deleted' LIMIT 1", [id]);
    return rows.length > 0;
  }

  private async saveSnmpCredentials(pool: SqlExecutor, id: number, input: SnmpV3CredentialInput): Promise<void> {
    await pool.execute(
      `INSERT INTO network_device_credentials
       (device_id, protocol, security_level, username, auth_protocol, privacy_protocol, auth_secret_encrypted, privacy_secret_encrypted)
       VALUES (?, 'snmpv3', ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE credential_encrypted = NULL, security_level = VALUES(security_level), username = VALUES(username), auth_protocol = VALUES(auth_protocol),
         privacy_protocol = VALUES(privacy_protocol), auth_secret_encrypted = VALUES(auth_secret_encrypted), privacy_secret_encrypted = VALUES(privacy_secret_encrypted)`,
      [id, input.securityLevel, input.username, input.authProtocol ?? null, input.privacyProtocol ?? null,
        input.authSecret ? encryptData(input.authSecret) : null, input.privacySecret ? encryptData(input.privacySecret) : null],
    );
    await pool.execute("DELETE FROM network_device_credentials WHERE device_id = ? AND protocol = 'snmpv2c'", [id]);
  }

  private async saveSnmpV2Credentials(pool: SqlExecutor, id: number, input: SnmpV2CredentialInput): Promise<void> {
    await pool.execute(
      `INSERT INTO network_device_credentials
       (device_id, protocol, username, community_encrypted)
       VALUES (?, 'snmpv2c', '', ?)
       ON DUPLICATE KEY UPDATE credential_encrypted = NULL, username = VALUES(username), community_encrypted = VALUES(community_encrypted),
         security_level = NULL, auth_protocol = NULL, privacy_protocol = NULL, auth_secret_encrypted = NULL, privacy_secret_encrypted = NULL`,
      [id, encryptData(input.community)],
    );
    await pool.execute("DELETE FROM network_device_credentials WHERE device_id = ? AND protocol = 'snmpv3'", [id]);
  }

  private async saveSshCredentials(pool: SqlExecutor, id: number, input: SshCredentialInput): Promise<void> {
    const fingerprint = input.hostKeyFingerprint
      ? normalizeSshHostKeyFingerprint(input.hostKeyFingerprint)
      : null;
    await pool.execute(
      `INSERT INTO network_device_credentials
       (device_id, protocol, credential_type, username, credential_encrypted, host_key_fingerprint, ssh_trust_mode)
       VALUES (?, 'ssh', ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE credential_type = VALUES(credential_type), username = VALUES(username), credential_encrypted = VALUES(credential_encrypted), host_key_fingerprint = COALESCE(VALUES(host_key_fingerprint), host_key_fingerprint), ssh_trust_mode = VALUES(ssh_trust_mode)`,
      [id, input.credentialType, input.username, encryptData(input.credentialValue), fingerprint, input.credentialType === 'key' ? input.sshTrustMode ?? null : null],
    );
  }

  private decryptSecret(value: string): string {
    const decrypted = decryptData(value);
    if (needsEncryptionMigration(value)) {
      // Credential reads are intentionally best-effort; callers still receive the plaintext
      // for the current probe while migration is handled by the next write path.
    }
    return decrypted;
  }

  private projectHertzBeat(row: Record<string, any>): HertzBeatResourceSummary | undefined {
    if (!Object.prototype.hasOwnProperty.call(row, 'hertzbeat_sync_status')
      && !Object.prototype.hasOwnProperty.call(row, 'hertzbeat_monitor_id')) {
      return undefined;
    }
    const rawId = row.hertzbeat_monitor_id != null ? Number(row.hertzbeat_monitor_id) : null;
    const monitorId = rawId !== null && Number.isSafeInteger(rawId) && rawId > 0 ? rawId : null;
    const hasOwner = typeof row.hertzbeat_owner_key === 'string' && row.hertzbeat_owner_key.trim().length > 0;
    const rawPort = row.hertzbeat_monitor_port != null ? Number(row.hertzbeat_monitor_port) : null;
    const rawInterval = row.hertzbeat_collection_interval != null ? Number(row.hertzbeat_collection_interval) : 60;
    return {
      monitorId,
      app: typeof row.hertzbeat_app === 'string' && row.hertzbeat_app ? row.hertzbeat_app : null,
      syncStatus: row.hertzbeat_sync_status ?? 'none',
      ownership: hasOwner ? 'managed' : monitorId !== null ? 'adopted' : 'none',
      collectionInterval: Number.isInteger(rawInterval) && rawInterval >= 1 && rawInterval <= 86_400 ? rawInterval : 60,
      monitorHost: typeof row.hertzbeat_monitor_host === 'string' && row.hertzbeat_monitor_host ? row.hertzbeat_monitor_host : null,
      monitorPort: rawPort !== null && Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65_535 ? rawPort : null,
      lastError: typeof row.hertzbeat_last_error === 'string' && row.hertzbeat_last_error ? row.hertzbeat_last_error : null,
    };
  }

  private publicDto(row: Record<string, any>): NetworkDevicePublicDto {
    const hertzbeat = this.projectHertzBeat(row);
    return {
      id: Number(row.id), name: row.name, label: row.label ?? null, host: row.host, site: row.site ?? null,
      vendor: row.vendor, model: row.model ?? null, os_version: row.os_version ?? null, serial_number: row.serial_number ?? null,
      snmp_port: Number(row.snmp_port), ssh_port: Number(row.ssh_port), status: row.status,
      last_check_at: row.last_check_at ?? null, collection_enabled: Boolean(row.collection_enabled),
      created_at: row.created_at, updated_at: row.updated_at,
      sshCredentialType: row.ssh_credential_type ?? null, sshTrustMode: row.ssh_trust_mode ?? null, hostKeyFingerprint: row.ssh_host_key_fingerprint ?? null,
      snmpVersion: row.snmp_protocol === 'snmpv2c' ? 2 : row.snmp_protocol === 'snmpv3' ? 3 : null,
      hasSnmpCredential: Boolean(row.has_snmp_credential), hasSshCredential: Boolean(row.has_ssh_credential),
      ...(hertzbeat ? { hertzbeat } : {}),
    };
  }

  private pool(): SqlPool {
    const pool = this.poolProvider();
    if (!pool) throw new Error('RESOURCE_STORE_UNAVAILABLE');
    return pool;
  }

  private safeError(error: unknown): string {
    if (error instanceof Error && /^[A-Z][A-Z0-9_]{2,}$/.test(error.message)) return error.message;
    const code = error && typeof error === 'object' && 'code' in error ? String((error as any).code) : '';
    return code.startsWith('NETWORK_') ? code : 'NETWORK_DEVICE_OPERATION_FAILED';
  }
}

export const networkDeviceDatabaseService = new NetworkDeviceDatabaseService();
