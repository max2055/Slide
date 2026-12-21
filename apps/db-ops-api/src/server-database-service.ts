/**
 * Server Database Service
 *
 * CRUD for SSH servers, encrypted credential storage,
 * SSH connection test, and key rotation.
 *
 * Requires: SRV-01, SRV-02, SRV-03, SRV-06
 */
import mysql from 'mysql2/promise';
import { dbConnection, encryptData, decryptData, needsEncryptionMigration } from './db-connection';
import { assertCredentialUsable, CredentialRotationRequiredError } from './credential-rotation.js';
import { Client } from 'ssh2';
import { authorizeServerTarget, ServerTargetPolicyError } from './security/server-target-policy.js';
import { createCredentialSshHostVerifier, normalizeOptionalSshHostKeyFingerprint } from './security/ssh-host-key.js';
import { normalizeServerOs } from './server-os-profile.js';
import { hasActiveServerRelations } from './resources/resource-service.js';
import sshSessionPool from './ssh-session-pool.js';

/** Revoke pooled and in-flight SSH sessions for a deleted or rotated server (#1188 F4). */
export function revokeServerSshSessions(target: {
  host?: string | null;
  port?: number | null;
  credential_type?: string | null;
  host_key_fingerprint?: string | null;
}): number {
  const host = typeof target.host === 'string' ? target.host.trim() : '';
  const port = Number(target.port);
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return 0;
  const criteria: Parameters<typeof sshSessionPool.revokeSessions>[0] = { host, port };
  const normalizedCredentialType = typeof target.credential_type === 'string' ? target.credential_type.trim() : '';
  if (normalizedCredentialType === 'password' || normalizedCredentialType === 'key') {
    criteria.credentialType = normalizedCredentialType;
  }
  if (typeof target.host_key_fingerprint === 'string' && target.host_key_fingerprint.trim().length > 0) {
    try {
      const normalized = normalizeOptionalSshHostKeyFingerprint(target.host_key_fingerprint);
      if (normalized) criteria.hostKeyFingerprint = normalized;
    } catch {
      // Legacy/malformed stored fingerprint: fall back to host+port(+credentialType) revocation without throwing.
    }
  }
  try {
    return sshSessionPool.revokeSessions(criteria);
  } catch {
    // Post-commit pool revocation is best-effort and must never turn a committed DB mutation into failure.
    return 0;
  }
}

/** Stable refusal when deleting a server would drop historical reports. */
export const SERVER_HAS_HISTORICAL_REPORTS = 'SERVER_HAS_HISTORICAL_REPORTS';
/** Shown by the delete route. The service itself returns the stable code. */
export const SERVER_HISTORICAL_REPORT_DELETE_ERROR =
  '该服务器仍有历史报表，删除已阻止。报表和原目标身份保持不变，访问权限不变，也不会重新采集。';
/** Shared by create and update when MySQL rejects a duplicate host/port. */
export const SERVER_ADDRESS_ALREADY_MANAGED = '该主机地址和端口已被纳管，请勿重复添加';
/** Client text for an unexpected update failure. Driver details stay in the server log. */
export const SERVER_UPDATE_FAILED = '更新服务器失败';
/** Client text for an unexpected delete failure. Driver details stay in the server log. */
export const SERVER_DELETE_FAILED = '删除服务器失败';
const SERVER_ENVIRONMENTS = ['development', 'testing', 'staging', 'production'] as const;
type ServerEnvironment = typeof SERVER_ENVIRONMENTS[number];

const UPDATE_BUSINESS_ERRORS = new Set([
  'SSH_CREDENTIAL_TYPE_INVALID',
  'SSH_TRUST_MODE_INVALID',
  'SSH_HOST_KEY_FINGERPRINT_REQUIRED',
  'SSH_TRUST_CONFIRMATION_REQUIRED',
  'HOST_OS_UNSUPPORTED',
  '服务器不存在',
  '更换认证方式时必须提供新的凭据值',
  '重新录入凭据时必须提供 SSH 用户名',
  '已导入服务器尚无保存的 SSH 凭据，修改用户名时须同时补录密码或私钥',
  'MANAGED_MONITOR_IDENTITY_LOCKED',
  '数据库未连接',
  'SERVER_CREDENTIALS_INVALID',
]);

function serverHostIdentity(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const hostname = value.trim().toLowerCase();
  return hostname.length > 0 ? hostname : null;
}

function serverPortIdentity(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const port = Number(value);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return port;
}

function serverTargetUnchanged(
  existingHost: unknown,
  existingPort: unknown,
  patch: { host?: unknown; port?: unknown },
): boolean {
  const storedHost = serverHostIdentity(existingHost);
  const storedPort = serverPortIdentity(existingPort);
  if (storedHost === null || storedPort === null) return false;
  const nextHost = patch.host === undefined ? storedHost : serverHostIdentity(patch.host);
  const nextPort = patch.port === undefined ? storedPort : serverPortIdentity(patch.port);
  return nextHost === storedHost && nextPort === storedPort;
}

function duplicateServerAddress(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; errno?: unknown };
  return candidate.code === 'ER_DUP_ENTRY' || candidate.errno === 1062;
}

function isMysqlDriverError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; errno?: unknown; sqlMessage?: unknown; sql?: unknown };
  if (typeof candidate.sqlMessage === 'string' || typeof candidate.sql === 'string' || typeof candidate.errno === 'number') {
    return true;
  }
  return typeof candidate.code === 'string' && candidate.code.startsWith('ER_');
}

function updateClientError(error: unknown): string {
  if (duplicateServerAddress(error)) return SERVER_ADDRESS_ALREADY_MANAGED;
  if (error instanceof ServerTargetPolicyError) return error.reasonCode;
  if (isMysqlDriverError(error)) {
    console.error('更新服务器失败:', error);
    return SERVER_UPDATE_FAILED;
  }
  if (error instanceof Error && (UPDATE_BUSINESS_ERRORS.has(error.message) || (error as { code?: unknown }).code === 'CREDENTIAL_ROTATION_REQUIRED')) {
    return error.message;
  }
  console.error('更新服务器失败:', error);
  return SERVER_UPDATE_FAILED;
}

export interface ServerRow {
  id: number;
  host: string;
  port: number;
  label: string | null;
  environment?: ServerEnvironment | null;
  os_type: string;
  credential_type: 'password' | 'key';
  credential_encrypted: string;
  host_key_fingerprint: string | null;
  ssh_trust_mode?: string | null;
  status: 'online' | 'offline' | 'error' | 'unreachable';
  last_check_at: Date | null;
  collection_enabled: number;
  created_at: Date;
  updated_at: Date;
  hertzbeat_monitor_id?: number | null;
  hertzbeat_app?: string | null;
  hertzbeat_sync_status?: 'none' | 'creating' | 'synced' | 'remote_missing' | 'sync_failed';
  hertzbeat_owner_key?: string | null;
  hertzbeat_monitor_host?: string | null;
  hertzbeat_monitor_port?: number | null;
  hertzbeat_collection_interval?: number;
  hertzbeat_bound_at_ms?: number | null;
  hertzbeat_last_error?: string | null;
}

export interface DecryptedCredentials {
  username: string;
  password?: string;
  privateKey?: string;
}

function translateSshError(rawMessage: string, host: string, port: number): string {
  const lower = rawMessage.toLowerCase();
  if (lower.includes('econnrefused'))
    return `无法连接到 ${host}:${port}（连接被拒绝，请检查主机地址和 SSH 端口是否正确）`;
  if (lower.includes('timed out') || lower.includes('timeout'))
    return `连接 ${host}:${port} 超时（主机不可达或网络不通）`;
  if (lower.includes('enotfound') || lower.includes('eai_again'))
    return `无法解析主机名 "${host}"（请检查 IP 或域名是否正确）`;
  if (lower.includes('ehostunreach') || lower.includes('enetunreach'))
    return `主机 ${host} 不可达（网络不通或目标网络不存在）`;
  if (lower.includes('authentication failed') || lower.includes('permission denied'))
    return `SSH 认证失败（用户名或凭据错误）`;
  if (lower.includes('connection lost') || lower.includes('handshake'))
    return `与 ${host}:${port} 的 SSH 连接在握手阶段断开`;
  if (lower.includes('key exchange failed'))
    return `与 ${host}:${port} 的 SSH 密钥交换失败`;
  return `连接 ${host}:${port} 失败：${rawMessage}`;
}

export interface ServerSqlExecutor {
  execute(statement: string, values?: any[]): Promise<any>;
}

export interface ServerSshSessionTarget {
  host?: string | null;
  port?: number | null;
  credential_type?: string | null;
  host_key_fingerprint?: string | null;
}

class ServerDatabaseService {
  /**
   * Get database connection pool
   */
  private getPool(): mysql.Pool | null {
    return dbConnection.getPool();
  }

  /**
   * Check if database is connected
   */
  private isConnected(): boolean {
    return dbConnection.isConnected();
  }

  /**
   * Get all servers
   */
  async getAllServers(options: { strict?: boolean } = {}): Promise<ServerRow[]> {
    const pool = this.getPool();
    if (!pool) {
      if (options.strict) throw new Error('SERVER_ENUMERATION_UNAVAILABLE');
      return [];
    }

    try {
      const [rows] = await pool.execute(
        `SELECT id, host, port, label, os_type, credential_type,
                credential_encrypted, host_key_fingerprint, ssh_trust_mode, status,
                last_check_at, collection_enabled, created_at, updated_at, environment,
                hertzbeat_monitor_id, hertzbeat_app, hertzbeat_sync_status, hertzbeat_owner_key,
                hertzbeat_monitor_host, hertzbeat_monitor_port, hertzbeat_collection_interval,
                hertzbeat_bound_at_ms, hertzbeat_last_error
         FROM servers
         WHERE lifecycle_state <> 'deleted'
         ORDER BY host`
      ) as any;

      return rows as ServerRow[];
    } catch (error) {
      if (options.strict) throw new Error('SERVER_ENUMERATION_UNAVAILABLE', { cause: error });
      console.error('获取服务器列表失败:', error);
      return [];
    }
  }

  /**
   * Get server by ID
   */
  async getServerById(id: number): Promise<ServerRow | null> {
    const pool = this.getPool();
    if (!pool) {
      return null;
    }

    try {
      const [rows] = await pool.execute(
        `SELECT id, host, port, label, os_type, credential_type,
                credential_encrypted, host_key_fingerprint, ssh_trust_mode, status,
                last_check_at, collection_enabled, created_at, updated_at, environment,
                hertzbeat_monitor_id, hertzbeat_app, hertzbeat_sync_status, hertzbeat_owner_key,
                hertzbeat_monitor_host, hertzbeat_monitor_port, hertzbeat_collection_interval,
                hertzbeat_bound_at_ms, hertzbeat_last_error
         FROM servers
         WHERE id = ? AND lifecycle_state <> 'deleted'`,
        [id]
      ) as any;

      if (Array.isArray(rows) && rows.length > 0) {
        return rows[0] as ServerRow;
      }
      return null;
    } catch (error) {
      console.error('获取服务器失败:', error);
      return null;
    }
  }

  /**
   * Get servers with collection enabled
   */
  async getCollectionEnabledServers(): Promise<ServerRow[]> {
    const pool = this.getPool();
    if (!pool) {
      return [];
    }

    try {
      const [rows] = await pool.execute(
        `SELECT id, host, port, label, os_type, credential_type,
                credential_encrypted, host_key_fingerprint, ssh_trust_mode, status,
                last_check_at, collection_enabled, created_at, updated_at
         FROM servers
         WHERE collection_enabled = 1 AND lifecycle_state <> 'deleted'
         ORDER BY host`
      ) as any;

      return rows as ServerRow[];
    } catch (error) {
      console.error('获取启用采集的服务器列表失败:', error);
      return [];
    }
  }

  /**
   * Update server status and last_check_at timestamp
   */
  async updateServerStatus(
    id: number,
    status: 'online' | 'offline' | 'error' | 'unreachable'
  ): Promise<{ success: boolean; error?: string }> {
    const pool = this.getPool();
    if (!pool) {
      return { success: false, error: '数据库未连接' };
    }

    try {
      const [result] = await pool.execute(
        `UPDATE servers SET status = ?, last_check_at = NOW() WHERE id = ? AND lifecycle_state <> 'deleted'`,
        [status, id]
      ) as any;

      if (result.affectedRows === 0) {
        return { success: false, error: '服务器不存在' };
      }

      return { success: true };
    } catch (error: any) {
      return { success: false, error: error.message };
    }
  }

  /**
   * Create a server
   */
  async createServer(data: {
    host: string;
    port?: number;
    label?: string;
    environment?: ServerEnvironment | null;
    os_type: string;
    credential_type?: 'password' | 'key';
    credential_username?: string;
    credential_value?: string;
    ssh_trust_mode?: string | null;
    host_key_fingerprint?: string | null;
    created_by?: number;
  }, options?: {
    allowPendingCredentials?: boolean;
    executor?: ServerSqlExecutor;
  }): Promise<{
    success: boolean;
    serverId?: number;
    error?: string;
    errorCode?: 'SERVER_EXISTS';
    existingServerId?: number;
  }> {
    const pool = options?.executor ?? this.getPool();
    if (!pool) {
      return { success: false, error: '数据库未连接' };
    }

    try {
      const canonicalOs = normalizeServerOs(data.os_type);
      if (!canonicalOs) return { success: false, error: 'HOST_OS_UNSUPPORTED' };
      if (data.environment != null && !SERVER_ENVIRONMENTS.includes(data.environment)) {
        return { success: false, error: 'SERVER_ENVIRONMENT_INVALID' };
      }
      const allowPending = options?.allowPendingCredentials === true;
      const credentialType = data.credential_type ?? (allowPending ? 'password' : undefined);
      if (credentialType !== 'password' && credentialType !== 'key') {
        return { success: false, error: 'SSH_CREDENTIAL_TYPE_INVALID' };
      }
      const hasCredentialValue = typeof data.credential_value === 'string' && data.credential_value.trim() !== '';
      const hasCredentialUsername = typeof data.credential_username === 'string' && data.credential_username.trim() !== '';
      const target = await authorizeServerTarget({ host: data.host, port: data.port || 22 });
      const pendingWithoutSecret = allowPending && !hasCredentialValue;
      if (pendingWithoutSecret) {
        if (hasCredentialUsername) {
          return { success: false, error: '提供 SSH 用户名时必须同时提供密码或私钥，或留空以无凭据模式登记' };
        }
        if (credentialType === 'key' && (data.host_key_fingerprint != null || (data.ssh_trust_mode != null && data.ssh_trust_mode !== 'pending'))) {
          createCredentialSshHostVerifier('key', data.host_key_fingerprint, data.ssh_trust_mode);
        }
      } else {
        createCredentialSshHostVerifier(credentialType, data.host_key_fingerprint, data.ssh_trust_mode);
      }
      const hostKeyFingerprint = normalizeOptionalSshHostKeyFingerprint(data.host_key_fingerprint) ?? null;
      // Check for duplicate host+port
      const [existing] = await pool.execute(
        "SELECT id, host, label FROM servers WHERE host = ? AND port = ? AND lifecycle_state <> 'deleted'",
        [target.hostname, target.port]
      ) as any;

      if (existing && existing.length > 0) {
        const dup = existing[0];
        return {
          success: false,
          error: `该地址已被服务器 "${dup.label || dup.host}" (ID: ${dup.id}) 纳管，请勿重复添加`,
          errorCode: 'SERVER_EXISTS',
          existingServerId: Number(dup.id),
        };
      }

      let encrypted = '';
      if (!pendingWithoutSecret) {
        if (!hasCredentialUsername) {
          return { success: false, error: 'SSH 用户名不能为空' };
        }
        if (!hasCredentialValue) {
          return { success: false, error: 'SSH密码或私钥不能为空' };
        }
        // Encrypt credentials
        const credentialPayload: Record<string, string> = { username: data.credential_username!.trim() };
        if (credentialType === 'password') {
          credentialPayload.password = data.credential_value!;
        } else {
          credentialPayload.privateKey = data.credential_value!;
        }
        encrypted = encryptData(JSON.stringify(credentialPayload));
      }

      const persistedTrustMode = credentialType === 'key'
        ? (data.ssh_trust_mode ?? (pendingWithoutSecret && !hostKeyFingerprint ? 'pending' : null))
        : null;
      const collectionEnabledLiteral = pendingWithoutSecret ? 0 : 1;

      const [result] = await pool.execute(
        `INSERT INTO servers
         (host, port, label, os_type, credential_type, credential_encrypted, host_key_fingerprint, ssh_trust_mode, collection_enabled, environment)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ${collectionEnabledLiteral}, ?)`,
        [
          target.hostname,
          target.port,
          data.label || null,
          canonicalOs,
          credentialType,
          encrypted,
          hostKeyFingerprint,
          persistedTrustMode,
          data.environment ?? null,
        ]
      ) as any;

      return { success: true, serverId: result.insertId };
    } catch (error: any) {
      // Handle duplicate entry from UNIQUE INDEX uk_server_physical_occupancy (TOCTOU race fallback)
      if (duplicateServerAddress(error)) {
        return { success: false, error: SERVER_ADDRESS_ALREADY_MANAGED, errorCode: 'SERVER_EXISTS' };
      }
      console.error('创建服务器失败:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Update a server
   */
  async updateServer(
    id: number,
    data: {
      host?: string;
      port?: number;
      label?: string;
      environment?: ServerEnvironment | null;
      os_type?: string;
      credential_type?: 'password' | 'key';
      credential_username?: string;
      credential_value?: string;
      collection_enabled?: number;
      ssh_trust_mode?: string | null;
      host_key_fingerprint?: string | null;
    },
    options?: {
      executor?: ServerSqlExecutor;
    },
  ): Promise<{ success: boolean; error?: string; sshTargetToRevoke?: ServerSshSessionTarget }> {
    const pool = options?.executor ? null : this.getPool();
    if (!options?.executor && !pool) {
      return { success: false, error: '数据库未连接' };
    }
    if (data.environment != null && !SERVER_ENVIRONMENTS.includes(data.environment)) {
      return { success: false, error: 'SERVER_ENVIRONMENT_INVALID' };
    }

    let sshTargetToRevoke: ServerSshSessionTarget | null = null;

    const apply = async (sql: { execute(statement: string, values?: any[]): Promise<any> }) => {
      const [rows] = await sql.execute(
        `SELECT id, host, port, label, os_type, credential_type,
                credential_encrypted, host_key_fingerprint, ssh_trust_mode, status,
                last_check_at, collection_enabled, created_at, updated_at, hertzbeat_sync_status
         FROM servers WHERE id = ? AND lifecycle_state <> 'deleted' FOR UPDATE`,
        [id],
      ) as [ServerRow[], unknown];
      const existingServer = Array.isArray(rows) ? rows[0] : undefined;
      if (!existingServer) return { success: false, error: '服务器不存在' };
      const osUnchanged = data.os_type !== undefined
        && data.os_type.trim().toLowerCase() === String(existingServer.os_type ?? '').trim().toLowerCase();
      const canonicalOs = data.os_type === undefined
        ? undefined
        : osUnchanged ? existingServer.os_type : normalizeServerOs(data.os_type);
      if (data.os_type !== undefined && !canonicalOs) {
        return { success: false, error: 'HOST_OS_UNSUPPORTED' };
      }
      const targetUnchanged = serverTargetUnchanged(existingServer.host, existingServer.port, data);
      if (!targetUnchanged && existingServer.hertzbeat_sync_status !== undefined && existingServer.hertzbeat_sync_status !== 'none') {
        return { success: false, error: 'MANAGED_MONITOR_IDENTITY_LOCKED' };
      }
      const target = targetUnchanged ? null : await authorizeServerTarget({
        host: data.host !== undefined ? data.host : existingServer.host,
        port: data.port !== undefined ? Number(data.port) : existingServer.port,
      });
      const updates: string[] = [];
      const values: any[] = [];
      if (target) {
        updates.push('host = ?', 'port = ?');
        values.push(target.hostname, target.port);
      } else if (data.host !== undefined) {
        const canonicalHost = serverHostIdentity(data.host);
        if (canonicalHost && canonicalHost !== existingServer.host) {
          updates.push('host = ?');
          values.push(canonicalHost);
        }
      }

      if (data.label !== undefined) {
        updates.push('label = ?');
        values.push(data.label);
      }
      if (data.environment !== undefined) {
        updates.push('environment = ?');
        values.push(data.environment);
      }
      if (data.os_type !== undefined) {
        updates.push('os_type = ?');
        values.push(canonicalOs);
      }
      if (data.credential_type !== undefined) {
        // When credential_type changes, require new credential_value to avoid payload/type mismatch
        if (data.credential_value === undefined || data.credential_value === '') {
          if (existingServer.credential_type !== data.credential_type) {
            return { success: false, error: '更换认证方式时必须提供新的凭据值' };
          }
        }
        updates.push('credential_type = ?');
        values.push(data.credential_type);
      }
      // Re-encrypt if credential username or value provided (non-empty)
      if ((data.credential_username !== undefined && data.credential_username !== '')
          || (data.credential_value !== undefined && data.credential_value !== '')) {
        // A new credential is a complete replacement. Do not decrypt the
        // old blob first: this is the recovery path for records encrypted
        // with a rotated/lost application key (for example server 3).
        if (data.credential_value !== undefined && data.credential_value !== '') {
          const actualType = data.credential_type || existingServer.credential_type;
          const username = data.credential_username || (() => {
            try { return this.decryptCredentials(existingServer.credential_encrypted).username; } catch { return ''; }
          })();
          if (!username) return { success: false, error: '重新录入凭据时必须提供 SSH 用户名' };
          const credPayload: Record<string, string> = { username };
          credPayload[actualType === 'password' ? 'password' : 'privateKey'] = data.credential_value;
          updates.push('credential_encrypted = ?');
          values.push(encryptData(JSON.stringify(credPayload)));
        } else {
          if (!existingServer.credential_encrypted) {
            return { success: false, error: '已导入服务器尚无保存的 SSH 凭据，修改用户名时须同时补录密码或私钥' };
          }
          const decrypted = this.decryptCredentials(existingServer.credential_encrypted);
          const credPayload: Record<string, string> = {
            username: data.credential_username || decrypted.username,
          };
          if (decrypted.password) credPayload.password = decrypted.password;
          if (decrypted.privateKey) credPayload.privateKey = decrypted.privateKey;
          updates.push('credential_encrypted = ?');
          values.push(encryptData(JSON.stringify(credPayload)));
        }
      }
      if (data.collection_enabled !== undefined) {
        updates.push('collection_enabled = ?');
        values.push(data.collection_enabled);
      }
      const effectiveType = data.credential_type ?? existingServer.credential_type;
      const changesTarget = target !== null
        && (target.hostname !== existingServer.host || target.port !== existingServer.port);
      const changesToKey = effectiveType === 'key' && existingServer.credential_type !== 'key';
      if ((changesTarget || changesToKey) && effectiveType === 'key' && data.ssh_trust_mode === undefined) {
        updates.push('ssh_trust_mode = ?');
        values.push('pending');
      }
      if (data.ssh_trust_mode !== undefined || data.host_key_fingerprint !== undefined || data.credential_type !== undefined) {
        createCredentialSshHostVerifier(data.credential_type ?? existingServer.credential_type,
          data.host_key_fingerprint === undefined ? existingServer.host_key_fingerprint : data.host_key_fingerprint,
          data.ssh_trust_mode === undefined ? (changesToKey || changesTarget ? 'pending' : existingServer.ssh_trust_mode) : data.ssh_trust_mode);
      }
      if (data.ssh_trust_mode !== undefined) {
        updates.push('ssh_trust_mode = ?');
        values.push(data.ssh_trust_mode);
      }
      if (data.host_key_fingerprint !== undefined) {
        updates.push('host_key_fingerprint = ?');
        values.push(normalizeOptionalSshHostKeyFingerprint(data.host_key_fingerprint) ?? null);
      }

      if (updates.length === 0) {
        return { success: true };
      }

      const sshIdentityChanged = Boolean(target)
        || data.credential_type !== undefined
        || (data.credential_username !== undefined && data.credential_username !== '')
        || (data.credential_value !== undefined && data.credential_value !== '')
        || data.ssh_trust_mode !== undefined
        || data.host_key_fingerprint !== undefined;
      if (sshIdentityChanged) {
        sshTargetToRevoke = {
          host: existingServer.host,
          port: existingServer.port,
          credential_type: existingServer.credential_type,
          host_key_fingerprint: existingServer.host_key_fingerprint,
        };
      }

      values.push(id);
      const [result] = await sql.execute(
        `UPDATE servers SET ${updates.join(', ')} WHERE id = ? AND lifecycle_state <> 'deleted'`,
        values,
      ) as [{ affectedRows?: number }, unknown];
      if (!result || result.affectedRows === 0) {
        return { success: false, error: '服务器不存在' };
      }
      return { success: true };
    };

    if (options?.executor) {
      try {
        const result = await apply(options.executor);
        return result.success && sshTargetToRevoke
          ? { ...result, sshTargetToRevoke }
          : result;
      } catch (error) {
        return { success: false, error: updateClientError(error) };
      }
    }

    try {
      const connection = await pool!.getConnection();
      let reusable = false;
      // One rollback attempt. mysql2 release() does not roll back, and the next
      // BEGIN implicitly commits a session that still has an open transaction.
      const destroyAfterFailedRollback = (cleanupError: unknown) => {
        console.error('更新服务器回滚失败:', cleanupError);
        try {
          connection.destroy();
        } catch (destroyError) {
          console.error('更新服务器连接销毁失败:', destroyError);
        }
      };
      const rollbackOrDestroy = async () => {
        try {
          await connection.rollback();
          reusable = true;
        } catch (cleanupError) {
          destroyAfterFailedRollback(cleanupError);
        }
      };
      try {
        await connection.beginTransaction();
        const result = await apply(connection);
        if (result.success) {
          await connection.commit();
          reusable = true;
          if (sshTargetToRevoke) revokeServerSshSessions(sshTargetToRevoke);
          return result;
        }
        try {
          await connection.rollback();
          reusable = true;
        } catch (cleanupError) {
          destroyAfterFailedRollback(cleanupError);
        }
        return result;
      } catch (error) {
        if (!reusable) await rollbackOrDestroy();
        throw error;
      } finally {
        if (reusable) connection.release();
      }
    } catch (error) {
      return { success: false, error: updateClientError(error) };
    }
  }

  /**
   * Soft-delete a server (preserves tombstone for historical references while releasing host:port).
   */
  async deleteServer(id: number, removedBy: number | null = null): Promise<{ success: boolean; error?: string }> {
    const pool = this.getPool();
    if (!pool) {
      return { success: false, error: '数据库未连接' };
    }

    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const [servers] = await connection.execute(
        "SELECT id, host, port, credential_type, host_key_fingerprint FROM servers WHERE id = ? AND lifecycle_state <> 'deleted' FOR UPDATE",
        [id],
      ) as any;
      if (!Array.isArray(servers) || servers.length === 0) {
        await connection.rollback();
        return { success: false, error: '服务器不存在' };
      }
      const deletedServer = servers[0];
      if (await hasActiveServerRelations(connection, id)) {
        await connection.rollback();
        return { success: false, error: 'SERVER_HAS_INSTANCE_RELATIONS' };
      }
      // The server row lock is already held. Report writers take FOR SHARE on the
      // same server row before inserting (checking lifecycle_state <> 'deleted'),
      // so a concurrent report either commits before this lock (and is caught below)
      // or observes lifecycle_state = 'deleted' after this transaction commits.
      // fk_report_server_restrict remains ON DELETE RESTRICT against raw deletes.
      const [reports] = await connection.execute(
        'SELECT id FROM reports WHERE server_id = ? LIMIT 1 FOR UPDATE',
        [id],
      ) as any;
      if (Array.isArray(reports) && reports.length > 0) {
        await connection.rollback();
        return { success: false, error: SERVER_HAS_HISTORICAL_REPORTS };
      }
      const actorId = typeof removedBy === 'number' && Number.isSafeInteger(removedBy) && removedBy > 0 ? removedBy : null;
      const [result] = await connection.execute(
        `UPDATE servers
            SET lifecycle_state = 'deleted',
                removal_requested_at = COALESCE(removal_requested_at, NOW(6)),
                removed_at = NOW(6),
                removed_by = ?,
                credential_encrypted = '',
                host_key_fingerprint = NULL,
                ssh_trust_mode = NULL,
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
      ) as any;
      if (result.affectedRows === 0) {
        await connection.rollback();
        return { success: false, error: '服务器不存在' };
      }
      await connection.execute(
        `UPDATE resource_capabilities SET state = 'unsupported', reason = 'SERVER_REMOVED',
           valid_until = NOW(6) WHERE resource_type = 'server' AND resource_id = ?`,
        [id],
      );
      await connection.execute('UPDATE report_configs SET enabled = 0 WHERE server_id = ? AND enabled = 1', [id]);
      await connection.commit();
      revokeServerSshSessions(deletedServer);
      return { success: true };
    } catch (error: any) {
      await connection.rollback().catch(() => undefined);
      if (error?.errno === 1451 || error?.code === 'ER_ROW_IS_REFERENCED_2') {
        return { success: false, error: SERVER_HAS_HISTORICAL_REPORTS };
      }
      console.error('删除服务器失败:', error);
      return { success: false, error: SERVER_DELETE_FAILED };
    } finally {
      connection.release();
    }
  }

  /**
   * Test SSH connection to a server
   */
  async testConnection(
    host: string,
    port: number,
    credentialType: string,
    credentialValue: string,
    username: string,
    hostKeyFingerprint?: string | null,
    sshTrustMode?: string | null,
  ): Promise<{ success: boolean; error?: string; message?: string }> {
    try {
      assertCredentialUsable(credentialValue);
      assertCredentialUsable(username);
      const target = await authorizeServerTarget({ host, port });
      const hostVerifier = createCredentialSshHostVerifier(credentialType, hostKeyFingerprint, sshTrustMode);
      return new Promise((resolve) => {
        const client = new Client();
        let settled = false;
        const finish = (result: { success: boolean; error?: string; message?: string }) => {
          if (settled) return;
          // Mark completion before cleanup: end/destroy may emit more events.
          settled = true;
          if (result.success) client.end();
          else client.destroy();
          resolve(result);
        };

        client.on('ready', () => {
          finish({ success: true, message: `连接成功：${host}:${port}` });
        });

        client.on('error', (err: Error) => {
          finish({ success: false, error: translateSshError(err.message, host, port) });
        });
        const disconnected = () => finish({
          success: false,
          error: translateSshError('Connection lost before handshake', host, port),
        });
        client.on('end', disconnected);
        client.on('close', disconnected);

        const connectConfig: any = {
          host: target.address,
          port: target.port,
          username,
          readyTimeout: 10000,
          ...(hostVerifier ? { hostVerifier } : {}),
        };

        if (credentialType === 'password') {
          connectConfig.password = credentialValue;
        } else {
          connectConfig.privateKey = credentialValue;
        }

        try {
          client.connect(connectConfig);
        } catch (error: any) {
          finish({ success: false, error: translateSshError(error.message, host, port) });
        }
      });
    } catch (error: any) {
      return { success: false, error: translateSshError(error.message, host, port) };
    }
  }

  /**
   * Rotate SSH key for a server
   */
  async rotateKey(
    serverId: number,
    newCredentialType: 'password' | 'key',
    newCredentialUsername: string,
    newCredentialValue: string
  ): Promise<{ success: boolean; message: string }> {
    const pool = this.getPool();
    if (!pool) {
      return { success: false, message: '数据库未连接' };
    }

    try {
      const connection = await pool.getConnection();
      let reusable = false;
      const destroyAfterFailedRollback = (cleanupError: unknown) => {
        console.error('密钥轮换回滚失败:', cleanupError);
        try {
          connection.destroy();
        } catch (destroyError) {
          console.error('密钥轮换连接销毁失败:', destroyError);
        }
      };
      const rollbackOrDestroy = async () => {
        try {
          await connection.rollback();
          reusable = true;
        } catch (cleanupError) {
          destroyAfterFailedRollback(cleanupError);
        }
      };
      try {
        await connection.beginTransaction();
        const [rows] = await connection.execute(
          `SELECT id, host, port, credential_type, host_key_fingerprint
             FROM servers
            WHERE id = ? AND lifecycle_state <> 'deleted'
            FOR UPDATE`,
          [serverId]
        ) as [any[], unknown];
        const server = rows[0];
        if (!server) {
          await rollbackOrDestroy();
          return { success: false, message: '服务器不存在' };
        }

        // Re-encrypt credentials with new key
        const credentialPayload: Record<string, string> = { username: newCredentialUsername };
        if (newCredentialType === 'password') {
          credentialPayload.password = newCredentialValue;
        } else {
          credentialPayload.privateKey = newCredentialValue;
        }
        const encrypted = encryptData(JSON.stringify(credentialPayload));

        // Credential rotation must not change the independently trusted host key.
        const [updated] = await connection.execute(
          `UPDATE servers SET credential_encrypted = ?, credential_type = ? WHERE id = ? AND lifecycle_state <> 'deleted'`,
          [encrypted, newCredentialType, serverId]
        ) as [{ affectedRows?: number }, unknown];
        if (!updated?.affectedRows) {
          await rollbackOrDestroy();
          return { success: false, message: '服务器不存在' };
        }
        await connection.commit();
        reusable = true;
        revokeServerSshSessions(server);

        return { success: true, message: '密钥轮换成功' };
      } catch (error) {
        if (!reusable) await rollbackOrDestroy();
        throw error;
      } finally {
        if (reusable) connection.release();
      }
    } catch (error: any) {
      console.error('密钥轮换失败:', error);
      return { success: false, message: `密钥轮换失败：${error.message}` };
    }
  }

  /**
   * Decrypt stored credentials JSON
   */
  decryptCredentials(encryptedData: string): DecryptedCredentials {
    try {
      const decrypted = decryptData(encryptedData);
      assertCredentialUsable(decrypted);
      const credentials = JSON.parse(decrypted) as DecryptedCredentials;
      assertCredentialUsable(credentials.username);
      assertCredentialUsable(credentials.password);
      assertCredentialUsable(credentials.privateKey);
      return credentials;
    } catch (error) {
      if (error instanceof CredentialRotationRequiredError) throw error;
      // Parser/crypto errors can contain credential fragments. Do not retain
      // their message or cause: callers may return or log this error.
      throw new Error('SERVER_CREDENTIALS_INVALID');
    }
  }

  /**
   * Get decrypted credentials for a server (internal use)
   */
  async getDecryptedCredentials(serverId: number): Promise<DecryptedCredentials | null> {
    const server = await this.getServerById(serverId);
    if (!server || !server.credential_encrypted) {
      return null;
    }

    try {
      const credentials = this.decryptCredentials(server.credential_encrypted);
      if (needsEncryptionMigration(server.credential_encrypted)) {
        try {
          await this.getPool()?.execute(
            "UPDATE servers SET credential_encrypted = ? WHERE id = ? AND credential_encrypted = ? AND lifecycle_state <> 'deleted'",
            [encryptData(JSON.stringify(credentials)), serverId, server.credential_encrypted],
          );
        } catch {
          // Migration is best-effort; driver errors may contain credentials or SQL.
          console.error('服务器凭据迁移失败', { serverId, code: 'SERVER_CREDENTIAL_MIGRATION_FAILED' });
        }
      }
      return credentials;
    } catch (error) {
      if (error instanceof CredentialRotationRequiredError) throw error;
      console.error('解密凭据失败:', error);
      return null;
    }
  }
}

// Singleton
export const serverDatabaseService = new ServerDatabaseService();
