import mysql from 'mysql2/promise';
import { Client } from 'ssh2';
import { dbConnection, encryptData, decryptData, needsEncryptionMigration } from './db-connection';
import { assertCredentialUsable, CredentialRotationRequiredError } from './credential-rotation.js';
import { authorizeServerTarget, ServerTargetPolicyError } from './security/server-target-policy.js';
import { createCredentialSshHostVerifier, normalizeOptionalSshHostKeyFingerprint } from './security/ssh-host-key.js';
import { normalizeServerOs } from './server-os-profile.js';
import { hasActiveServerRelations } from './resources/resource-service.js';
import sshSessionPool from './ssh-session-pool.js';
import { withTransaction } from './db/query-helper.js';

export function revokeServerSshSessions(target: { host?: string | null; port?: number | null; credential_type?: string | null; host_key_fingerprint?: string | null }): number {
  const host = typeof target.host === 'string' ? target.host.trim() : '', port = Number(target.port);
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return 0;
  const criteria: Parameters<typeof sshSessionPool.revokeSessions>[0] = { host, port };
  const credType = typeof target.credential_type === 'string' ? target.credential_type.trim() : '';
  if (credType === 'password' || credType === 'key') criteria.credentialType = credType;
  if (typeof target.host_key_fingerprint === 'string' && target.host_key_fingerprint.trim().length > 0) {
    try { const norm = normalizeOptionalSshHostKeyFingerprint(target.host_key_fingerprint); if (norm) criteria.hostKeyFingerprint = norm; } catch { /* fallback */ }
  }
  try { return sshSessionPool.revokeSessions(criteria); } catch { return 0; }
}

export const SERVER_HAS_HISTORICAL_REPORTS = 'SERVER_HAS_HISTORICAL_REPORTS';
export const SERVER_HISTORICAL_REPORT_DELETE_ERROR = '该服务器仍有历史报表，删除已阻止。报表和原目标身份保持不变，访问权限不变，也不会重新采集。';
export const SERVER_ADDRESS_ALREADY_MANAGED = '该主机地址和端口已被纳管，请勿重复添加';
export const SERVER_UPDATE_FAILED = '更新服务器失败';
export const SERVER_DELETE_FAILED = '删除服务器失败';
const SERVER_ENVIRONMENTS = ['development', 'testing', 'staging', 'production'] as const;
type ServerEnvironment = typeof SERVER_ENVIRONMENTS[number];

const UPDATE_BUSINESS_ERRORS = new Set([
  'SSH_CREDENTIAL_TYPE_INVALID', 'SSH_TRUST_MODE_INVALID', 'SSH_HOST_KEY_FINGERPRINT_REQUIRED', 'SSH_TRUST_CONFIRMATION_REQUIRED',
  'HOST_OS_UNSUPPORTED', '服务器不存在', '更换认证方式时必须提供新的凭据值', '重新录入凭据时必须提供 SSH 用户名',
  '已导入服务器尚无保存的 SSH 凭据，修改用户名时须同时补录密码或私钥', 'MANAGED_MONITOR_IDENTITY_LOCKED', '数据库未连接', 'SERVER_CREDENTIALS_INVALID',
]);

const serverHostIdentity = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim().toLowerCase() : null);
function serverPortIdentity(v: unknown): number | null {
  if (typeof v !== 'number' && typeof v !== 'string') return null;
  const p = Number(v);
  return Number.isInteger(p) && p > 0 && p <= 65535 ? p : null;
}

function serverTargetUnchanged(existingHost: unknown, existingPort: unknown, patch: { host?: unknown; port?: unknown }): boolean {
  const sh = serverHostIdentity(existingHost), sp = serverPortIdentity(existingPort);
  if (sh === null || sp === null) return false;
  return (patch.host === undefined ? sh : serverHostIdentity(patch.host)) === sh && (patch.port === undefined ? sp : serverPortIdentity(patch.port)) === sp;
}

const duplicateServerAddress = (err: unknown): boolean => Boolean(err && typeof err === 'object' && ((err as any).code === 'ER_DUP_ENTRY' || (err as any).errno === 1062));
function isMysqlDriverError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const c = err as { code?: unknown; errno?: unknown; sqlMessage?: unknown; sql?: unknown };
  return typeof c.sqlMessage === 'string' || typeof c.sql === 'string' || typeof c.errno === 'number' || (typeof c.code === 'string' && c.code.startsWith('ER_'));
}

function updateClientError(err: unknown): string {
  if (duplicateServerAddress(err)) return SERVER_ADDRESS_ALREADY_MANAGED;
  if (err instanceof ServerTargetPolicyError) return err.reasonCode;
  if (isMysqlDriverError(err)) { console.error('更新服务器失败:', err); return SERVER_UPDATE_FAILED; }
  if (err instanceof Error && (UPDATE_BUSINESS_ERRORS.has(err.message) || (err as { code?: unknown }).code === 'CREDENTIAL_ROTATION_REQUIRED')) return err.message;
  console.error('更新服务器失败:', err);
  return SERVER_UPDATE_FAILED;
}

export interface ServerRow {
  id: number; host: string; port: number; label: string | null; environment?: ServerEnvironment | null;
  os_type: string; credential_type: 'password' | 'key'; credential_encrypted: string;
  host_key_fingerprint: string | null; ssh_trust_mode?: string | null;
  status: 'online' | 'offline' | 'error' | 'unreachable'; last_check_at: Date | null;
  collection_enabled: number; created_at: Date; updated_at: Date;
  hertzbeat_monitor_id?: number | null; hertzbeat_app?: string | null;
  hertzbeat_sync_status?: 'none' | 'creating' | 'synced' | 'remote_missing' | 'sync_failed';
  hertzbeat_owner_key?: string | null; hertzbeat_monitor_host?: string | null; hertzbeat_monitor_port?: number | null;
  hertzbeat_collection_interval?: number; hertzbeat_bound_at_ms?: number | null; hertzbeat_last_error?: string | null;
}
export interface DecryptedCredentials { username: string; password?: string; privateKey?: string; }
export interface ServerSqlExecutor { execute(statement: string, values?: any[]): Promise<any>; }
export interface ServerSshSessionTarget { host?: string | null; port?: number | null; credential_type?: string | null; host_key_fingerprint?: string | null; }

function translateSshError(raw: string, host: string, port: number): string {
  const l = raw.toLowerCase();
  if (l.includes('econnrefused')) return `无法连接到 ${host}:${port}（连接被拒绝，请检查主机地址和 SSH 端口是否正确）`;
  if (l.includes('timed out') || l.includes('timeout')) return `连接 ${host}:${port} 超时（主机不可达或网络不通）`;
  if (l.includes('enotfound') || l.includes('eai_again')) return `无法解析主机名 "${host}"（请检查 IP 或域名是否正确）`;
  if (l.includes('ehostunreach') || l.includes('enetunreach')) return `主机 ${host} 不可达（网络不通或目标网络不存在）`;
  if (l.includes('authentication failed') || l.includes('permission denied')) return 'SSH 认证失败（用户名或凭据错误）';
  if (l.includes('connection lost') || l.includes('handshake')) return `与 ${host}:${port} 的 SSH 连接在握手阶段断开`;
  if (l.includes('key exchange failed')) return `与 ${host}:${port} 的 SSH 密钥交换失败`;
  return `连接 ${host}:${port} 失败：${raw}`;
}

const SERVER_BASE_COLUMNS = 'id, host, port, label, os_type, credential_type, credential_encrypted, host_key_fingerprint, ssh_trust_mode, status, last_check_at, collection_enabled, created_at, updated_at';
const SERVER_FULL_COLUMNS = `${SERVER_BASE_COLUMNS}, environment, hertzbeat_monitor_id, hertzbeat_app, hertzbeat_sync_status, hertzbeat_owner_key, hertzbeat_monitor_host, hertzbeat_monitor_port, hertzbeat_collection_interval, hertzbeat_bound_at_ms, hertzbeat_last_error`;
const encryptSshCred = (username: string, type: 'password' | 'key', secret: string) =>
  encryptData(JSON.stringify({ username, [type === 'password' ? 'password' : 'privateKey']: secret }));

class ServerDatabaseService {
  private getPool(): mysql.Pool | null { return dbConnection.getPool(); }

  async getAllServers(options: { strict?: boolean } = {}): Promise<ServerRow[]> {
    const pool = this.getPool();
    if (!pool) { if (options.strict) throw new Error('SERVER_ENUMERATION_UNAVAILABLE'); return []; }
    try {
      const [rows] = await pool.execute(`SELECT ${SERVER_FULL_COLUMNS} FROM servers WHERE lifecycle_state <> 'deleted' ORDER BY host`) as any;
      return rows as ServerRow[];
    } catch (error) {
      if (options.strict) throw new Error('SERVER_ENUMERATION_UNAVAILABLE', { cause: error });
      console.error('获取服务器列表失败:', error);
      return [];
    }
  }

  async getServerById(id: number): Promise<ServerRow | null> {
    const pool = this.getPool();
    if (!pool) return null;
    try {
      const [rows] = await pool.execute(`SELECT ${SERVER_FULL_COLUMNS} FROM servers WHERE id = ? AND lifecycle_state <> 'deleted'`, [id]) as any;
      return Array.isArray(rows) && rows.length > 0 ? (rows[0] as ServerRow) : null;
    } catch (error) { console.error('获取服务器失败:', error); return null; }
  }

  async getCollectionEnabledServers(): Promise<ServerRow[]> {
    const pool = this.getPool();
    if (!pool) return [];
    try {
      const [rows] = await pool.execute(`SELECT ${SERVER_BASE_COLUMNS} FROM servers WHERE collection_enabled = 1 AND lifecycle_state <> 'deleted' ORDER BY host`) as any;
      return rows as ServerRow[];
    } catch (error) { console.error('获取启用采集的服务器列表失败:', error); return []; }
  }

  async createServer(data: {
    host: string; port?: number; label?: string; environment?: ServerEnvironment | null; os_type: string;
    credential_type?: 'password' | 'key'; credential_username?: string; credential_value?: string;
    ssh_trust_mode?: string | null; host_key_fingerprint?: string | null; created_by?: number;
  }, options?: { allowPendingCredentials?: boolean; executor?: ServerSqlExecutor }): Promise<{
    success: boolean; serverId?: number; error?: string; errorCode?: 'SERVER_EXISTS'; existingServerId?: number;
  }> {
    const pool = options?.executor ?? this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' };
    try {
      const canonicalOs = normalizeServerOs(data.os_type);
      if (!canonicalOs) return { success: false, error: 'HOST_OS_UNSUPPORTED' };
      if (data.environment != null && !SERVER_ENVIRONMENTS.includes(data.environment)) return { success: false, error: 'SERVER_ENVIRONMENT_INVALID' };
      const allowPending = options?.allowPendingCredentials === true;
      const credType = data.credential_type ?? (allowPending ? 'password' : undefined);
      if (credType !== 'password' && credType !== 'key') return { success: false, error: 'SSH_CREDENTIAL_TYPE_INVALID' };
      const hasVal = typeof data.credential_value === 'string' && data.credential_value.trim() !== '';
      const hasUser = typeof data.credential_username === 'string' && data.credential_username.trim() !== '';
      const target = await authorizeServerTarget({ host: data.host, port: data.port || 22 });
      const pendingNoSecret = allowPending && !hasVal;
      if (credType === 'key' && data.ssh_trust_mode === null) throw new Error('SSH_TRUST_MODE_INVALID');
      if (pendingNoSecret) {
        if (hasUser) return { success: false, error: '提供 SSH 用户名时必须同时提供密码或私钥，或留空以无凭据模式登记' };
        if (credType === 'key' && (data.host_key_fingerprint != null || (data.ssh_trust_mode != null && data.ssh_trust_mode !== 'pending'))) {
          createCredentialSshHostVerifier('key', data.host_key_fingerprint, data.ssh_trust_mode);
        }
      } else createCredentialSshHostVerifier(credType, data.host_key_fingerprint, data.ssh_trust_mode);
      const fp = normalizeOptionalSshHostKeyFingerprint(data.host_key_fingerprint) ?? null;

      const [existing] = await pool.execute("SELECT id, host, label FROM servers WHERE host = ? AND port = ? AND lifecycle_state <> 'deleted'", [target.hostname, target.port]) as any;
      if (existing?.length > 0) {
        const dup = existing[0];
        return { success: false, error: `该地址已被服务器 "${dup.label || dup.host}" (ID: ${dup.id}) 纳管，请勿重复添加`, errorCode: 'SERVER_EXISTS', existingServerId: Number(dup.id) };
      }

      let encrypted = '';
      if (!pendingNoSecret) {
        if (!hasUser) return { success: false, error: 'SSH 用户名不能为空' };
        if (!hasVal) return { success: false, error: 'SSH密码或私钥不能为空' };
        encrypted = encryptSshCred(data.credential_username!.trim(), credType, data.credential_value!);
      }
      const persistedTrustMode = credType === 'key' ? (data.ssh_trust_mode ?? (fp ? 'pinned' : 'insecure')) : null;
      const [result] = await pool.execute(
        `INSERT INTO servers (host, port, label, os_type, credential_type, credential_encrypted, host_key_fingerprint, ssh_trust_mode, collection_enabled, environment)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ${pendingNoSecret ? 0 : 1}, ?)`,
        [target.hostname, target.port, data.label || null, canonicalOs, credType, encrypted, fp, persistedTrustMode, data.environment ?? null],
      ) as any;
      return { success: true, serverId: result.insertId };
    } catch (error: any) {
      if (duplicateServerAddress(error)) return { success: false, error: SERVER_ADDRESS_ALREADY_MANAGED, errorCode: 'SERVER_EXISTS' };
      console.error('创建服务器失败:', error);
      return { success: false, error: error.message };
    }
  }

  async updateServer(
    id: number,
    data: {
      host?: string; port?: number; label?: string; environment?: ServerEnvironment | null; os_type?: string;
      credential_type?: 'password' | 'key'; credential_username?: string; credential_value?: string;
      collection_enabled?: number; ssh_trust_mode?: string | null; host_key_fingerprint?: string | null;
    },
    options?: { executor?: ServerSqlExecutor },
  ): Promise<{ success: boolean; error?: string; sshTargetToRevoke?: ServerSshSessionTarget }> {
    const pool = options?.executor ? null : this.getPool();
    if (!options?.executor && !pool) return { success: false, error: '数据库未连接' };
    if (data.environment != null && !SERVER_ENVIRONMENTS.includes(data.environment)) return { success: false, error: 'SERVER_ENVIRONMENT_INVALID' };

    let sshTargetToRevoke: ServerSshSessionTarget | null = null;
    const apply = async (sql: ServerSqlExecutor) => {
      const [rows] = await sql.execute(
        `SELECT ${SERVER_BASE_COLUMNS}, hertzbeat_sync_status FROM servers WHERE id = ? AND lifecycle_state <> 'deleted' FOR UPDATE`,
        [id],
      ) as [ServerRow[], unknown];
      const existing = Array.isArray(rows) ? rows[0] : undefined;
      if (!existing) return { success: false, error: '服务器不存在' };
      const osUnchanged = data.os_type !== undefined && data.os_type.trim().toLowerCase() === String(existing.os_type ?? '').trim().toLowerCase();
      const canonicalOs = data.os_type === undefined ? undefined : osUnchanged ? existing.os_type : normalizeServerOs(data.os_type);
      if (data.os_type !== undefined && !canonicalOs) return { success: false, error: 'HOST_OS_UNSUPPORTED' };
      const targetUnchanged = serverTargetUnchanged(existing.host, existing.port, data);
      if (!targetUnchanged && existing.hertzbeat_sync_status !== undefined && existing.hertzbeat_sync_status !== 'none') return { success: false, error: 'MANAGED_MONITOR_IDENTITY_LOCKED' };
      const target = targetUnchanged ? null : await authorizeServerTarget({ host: data.host !== undefined ? data.host : existing.host, port: data.port !== undefined ? Number(data.port) : existing.port });

      const updates: string[] = [], values: any[] = [];
      const add = (col: string, val: unknown) => { updates.push(`${col} = ?`); values.push(val); };
      if (target) { add('host', target.hostname); add('port', target.port); }
      else if (data.host !== undefined) { const h = serverHostIdentity(data.host); if (h && h !== existing.host) add('host', h); }
      if (data.label !== undefined) add('label', data.label);
      if (data.environment !== undefined) add('environment', data.environment);
      if (data.os_type !== undefined) add('os_type', canonicalOs);
      if (data.credential_type !== undefined) {
        if ((data.credential_value === undefined || data.credential_value === '') && existing.credential_type !== data.credential_type) {
          return { success: false, error: '更换认证方式时必须提供新的凭据值' };
        }
        add('credential_type', data.credential_type);
      }
      const hasUser = data.credential_username !== undefined && data.credential_username !== '';
      const hasVal = data.credential_value !== undefined && data.credential_value !== '';
      if (hasUser || hasVal) {
        if (hasVal) {
          const actualType = data.credential_type || existing.credential_type;
          const username = data.credential_username || (() => { try { return this.decryptCredentials(existing.credential_encrypted).username; } catch { return ''; } })();
          if (!username) return { success: false, error: '重新录入凭据时必须提供 SSH 用户名' };
          add('credential_encrypted', encryptSshCred(username, actualType, data.credential_value!));
        } else {
          if (!existing.credential_encrypted) return { success: false, error: '已导入服务器尚无保存的 SSH 凭据，修改用户名时须同时补录密码或私钥' };
          const dec = this.decryptCredentials(existing.credential_encrypted);
          const payload: Record<string, string> = { username: data.credential_username || dec.username };
          if (dec.password) payload.password = dec.password;
          if (dec.privateKey) payload.privateKey = dec.privateKey;
          add('credential_encrypted', encryptData(JSON.stringify(payload)));
        }
      }
      if (data.collection_enabled !== undefined) add('collection_enabled', data.collection_enabled);

      const effectiveType = data.credential_type ?? existing.credential_type;
      if (effectiveType === 'key' && data.ssh_trust_mode === null) throw new Error('SSH_TRUST_MODE_INVALID');
      const effectiveFpInput = data.host_key_fingerprint === undefined ? existing.host_key_fingerprint : data.host_key_fingerprint;
      const changesToKey = effectiveType === 'key' && existing.credential_type !== 'key';
      let persistedKeyTrustMode: string | undefined;
      if (data.ssh_trust_mode !== undefined || data.host_key_fingerprint !== undefined || data.credential_type !== undefined) {
        const promotesPendingWithPin = data.ssh_trust_mode === undefined
          && effectiveType === 'key'
          && existing.ssh_trust_mode === 'pending'
          && data.host_key_fingerprint !== undefined
          && typeof data.host_key_fingerprint === 'string'
          && data.host_key_fingerprint.trim().length > 0;
        const effectiveTrustMode = data.ssh_trust_mode !== undefined
          ? data.ssh_trust_mode
          : changesToKey
            ? undefined
            : promotesPendingWithPin
              ? 'pinned'
              : existing.ssh_trust_mode;
        createCredentialSshHostVerifier(effectiveType, effectiveFpInput, effectiveTrustMode);
        if (data.ssh_trust_mode === undefined && changesToKey) {
          persistedKeyTrustMode = normalizeOptionalSshHostKeyFingerprint(effectiveFpInput) ? 'pinned' : 'insecure';
        } else if (promotesPendingWithPin) {
          persistedKeyTrustMode = 'pinned';
        }
      }
      if (data.ssh_trust_mode !== undefined) add('ssh_trust_mode', data.ssh_trust_mode);
      else if (persistedKeyTrustMode !== undefined) add('ssh_trust_mode', persistedKeyTrustMode);
      if (data.host_key_fingerprint !== undefined) add('host_key_fingerprint', normalizeOptionalSshHostKeyFingerprint(data.host_key_fingerprint) ?? null);
      if (!updates.length) return { success: true };

      if (Boolean(target) || data.credential_type !== undefined || hasUser || hasVal || data.ssh_trust_mode !== undefined || data.host_key_fingerprint !== undefined) {
        sshTargetToRevoke = { host: existing.host, port: existing.port, credential_type: existing.credential_type, host_key_fingerprint: existing.host_key_fingerprint };
      }
      const [res] = await sql.execute(`UPDATE servers SET ${updates.join(', ')} WHERE id = ? AND lifecycle_state <> 'deleted'`, [...values, id]) as [{ affectedRows?: number }, unknown];
      return !res || res.affectedRows === 0 ? { success: false, error: '服务器不存在' } : { success: true };
    };

    if (options?.executor) {
      try {
        const res = await apply(options.executor);
        return res.success && sshTargetToRevoke ? { ...res, sshTargetToRevoke } : res;
      } catch (err) { return { success: false, error: updateClientError(err) }; }
    }
    try {
      const res = await withTransaction(pool!, connection => apply(connection), {
        shouldCommit: r => r.success, onRollbackError: err => console.error('更新服务器回滚失败:', err),
      });
      if (res.success && sshTargetToRevoke) revokeServerSshSessions(sshTargetToRevoke);
      return res;
    } catch (err) { return { success: false, error: updateClientError(err) }; }
  }

  async deleteServer(id: number, removedBy: number | null = null): Promise<{ success: boolean; error?: string }> {
    const pool = this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' };
    let deletedServer: ServerSshSessionTarget | null = null;
    try {
      const outcome = await withTransaction(pool, async connection => {
        const [servers] = await connection.execute("SELECT id, host, port, credential_type, host_key_fingerprint FROM servers WHERE id = ? AND lifecycle_state <> 'deleted' FOR UPDATE", [id]) as any;
        if (!Array.isArray(servers) || !servers.length) return { success: false, error: '服务器不存在' };
        deletedServer = servers[0];
        if (await hasActiveServerRelations(connection, id)) return { success: false, error: 'SERVER_HAS_INSTANCE_RELATIONS' };
        const [reports] = await connection.execute('SELECT id FROM reports WHERE server_id = ? LIMIT 1 FOR UPDATE', [id]) as any;
        if (Array.isArray(reports) && reports.length > 0) return { success: false, error: SERVER_HAS_HISTORICAL_REPORTS };

        const actorId = typeof removedBy === 'number' && Number.isSafeInteger(removedBy) && removedBy > 0 ? removedBy : null;
        const [result] = await connection.execute(
          `UPDATE servers SET lifecycle_state = 'deleted', removal_requested_at = COALESCE(removal_requested_at, NOW(6)), removed_at = NOW(6), removed_by = ?,
              credential_encrypted = '', host_key_fingerprint = NULL, ssh_trust_mode = NULL, collection_enabled = 0,
              hertzbeat_monitor_id = NULL, hertzbeat_app = NULL, hertzbeat_sync_status = 'none',
              hertzbeat_owner_key = NULL, hertzbeat_monitor_host = NULL, hertzbeat_monitor_port = NULL, hertzbeat_bound_at_ms = NULL, hertzbeat_last_error = NULL
            WHERE id = ? AND lifecycle_state <> 'deleted'`,
          [actorId, id],
        ) as any;
        if (result.affectedRows === 0) return { success: false, error: '服务器不存在' };
        await connection.execute(`UPDATE resource_capabilities SET state = 'unsupported', reason = 'SERVER_REMOVED', valid_until = NOW(6) WHERE resource_type = 'server' AND resource_id = ?`, [id]);
        await connection.execute('UPDATE report_configs SET enabled = 0 WHERE server_id = ? AND enabled = 1', [id]);
        return { success: true };
      }, { shouldCommit: r => r.success });
      if (outcome.success && deletedServer) revokeServerSshSessions(deletedServer);
      return outcome;
    } catch (error: any) {
      if (error?.errno === 1451 || error?.code === 'ER_ROW_IS_REFERENCED_2') return { success: false, error: SERVER_HAS_HISTORICAL_REPORTS };
      console.error('删除服务器失败:', error);
      return { success: false, error: SERVER_DELETE_FAILED };
    }
  }

  async testConnection(host: string, port: number, credentialType: string, credentialValue: string, username: string, hostKeyFingerprint?: string | null, sshTrustMode?: string | null): Promise<{ success: boolean; error?: string; message?: string }> {
    try {
      assertCredentialUsable(credentialValue);
      assertCredentialUsable(username);
      const target = await authorizeServerTarget({ host, port });
      const hostVerifier = createCredentialSshHostVerifier(credentialType, hostKeyFingerprint, sshTrustMode);
      return await new Promise(resolve => {
        const client = new Client();
        let settled = false;
        const finish = (res: { success: boolean; error?: string; message?: string }) => {
          if (settled) return;
          settled = true;
          if (res.success) client.end(); else client.destroy();
          resolve(res);
        };
        const disconnected = () => finish({ success: false, error: translateSshError('Connection lost before handshake', host, port) });
        client.on('ready', () => finish({ success: true, message: `连接成功：${host}:${port}` }));
        client.on('error', (err: Error) => finish({ success: false, error: translateSshError(err.message, host, port) }));
        client.on('end', disconnected);
        client.on('close', disconnected);
        try {
          client.connect({
            host: target.address, port: target.port, username, readyTimeout: 10000,
            ...(hostVerifier ? { hostVerifier } : {}),
            [credentialType === 'password' ? 'password' : 'privateKey']: credentialValue,
          });
        } catch (err: any) { finish({ success: false, error: translateSshError(err.message, host, port) }); }
      });
    } catch (err: any) { return { success: false, error: translateSshError(err.message, host, port) }; }
  }

  async rotateKey(serverId: number, newCredentialType: 'password' | 'key', newCredentialUsername: string, newCredentialValue: string): Promise<{ success: boolean; message: string }> {
    const pool = this.getPool();
    if (!pool) return { success: false, message: '数据库未连接' };
    let targetToRevoke: ServerSshSessionTarget | null = null;
    try {
      const outcome = await withTransaction(pool, async connection => {
        const [rows] = await connection.execute(`SELECT id, host, port, credential_type, host_key_fingerprint FROM servers WHERE id = ? AND lifecycle_state <> 'deleted' FOR UPDATE`, [serverId]) as [any[], unknown];
        const server = rows[0];
        if (!server) return { success: false, message: '服务器不存在' };
        const [updated] = await connection.execute(`UPDATE servers SET credential_encrypted = ?, credential_type = ? WHERE id = ? AND lifecycle_state <> 'deleted'`, [encryptSshCred(newCredentialUsername, newCredentialType, newCredentialValue), newCredentialType, serverId]) as [{ affectedRows?: number }, unknown];
        if (!updated?.affectedRows) return { success: false, message: '服务器不存在' };
        targetToRevoke = server;
        return { success: true, message: '密钥轮换成功' };
      }, { shouldCommit: r => r.success, onRollbackError: err => console.error('密钥轮换回滚失败:', err) });
      if (outcome.success && targetToRevoke) revokeServerSshSessions(targetToRevoke);
      return outcome;
    } catch (error: any) { console.error('密钥轮换失败:', error); return { success: false, message: `密钥轮换失败：${error.message}` }; }
  }

  decryptCredentials(encryptedData: string): DecryptedCredentials {
    try {
      const decrypted = decryptData(encryptedData);
      assertCredentialUsable(decrypted);
      const creds = JSON.parse(decrypted) as DecryptedCredentials;
      assertCredentialUsable(creds.username); assertCredentialUsable(creds.password); assertCredentialUsable(creds.privateKey);
      return creds;
    } catch (error) {
      if (error instanceof CredentialRotationRequiredError) throw error;
      throw new Error('SERVER_CREDENTIALS_INVALID');
    }
  }

  async getDecryptedCredentials(serverId: number): Promise<DecryptedCredentials | null> {
    const server = await this.getServerById(serverId);
    if (!server || !server.credential_encrypted) return null;
    try {
      const creds = this.decryptCredentials(server.credential_encrypted);
      if (needsEncryptionMigration(server.credential_encrypted)) {
        try {
          await this.getPool()?.execute("UPDATE servers SET credential_encrypted = ? WHERE id = ? AND credential_encrypted = ? AND lifecycle_state <> 'deleted'", [encryptData(JSON.stringify(creds)), serverId, server.credential_encrypted]);
        } catch { console.error('服务器凭据迁移失败', { serverId, code: 'SERVER_CREDENTIAL_MIGRATION_FAILED' }); }
      }
      return creds;
    } catch (error) {
      if (error instanceof CredentialRotationRequiredError) throw error;
      console.error('解密凭据失败:', error);
      return null;
    }
  }
}

export const serverDatabaseService = new ServerDatabaseService();
