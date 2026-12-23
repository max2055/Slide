import { databaseService } from './database-service.js';
import { isManagedMysqlEndpoint } from './monitoring/hertzbeat/database-snapshots.js';
import { DATABASE_PASSWORD_TOO_LONG, isDatabasePasswordWithinLimit } from './monitoring/hertzbeat/app-profiles.js';
import {
  isDatabaseIdentityChanged,
  normalizeNullableDatabaseName,
} from './monitoring/hertzbeat/database-identity.js';
export {
  isDatabaseIdentityChanged,
  normalizeDatabaseHostIdentity,
  normalizeDatabaseNameIdentity,
  normalizeDatabasePortIdentity,
  normalizeDatabaseTypeIdentity,
  normalizeNullableDatabaseName,
  type DatabaseIdentityFields,
} from './monitoring/hertzbeat/database-identity.js';
import { instanceRemovalService } from './resources/instance-removal-service.js';
import { instanceAccessLifecycle } from './resources/instance-access-lifecycle.js';
/**
 * 数据库实例配置服务
 */
import mysql from 'mysql2/promise';
import { dbConnection, encryptData, decryptData, needsEncryptionMigration } from './db-connection';
import { assertCredentialUsable, CredentialRotationRequiredError } from './credential-rotation.js';
import { assertCreatableDatabaseType } from './adapters/capability-matrix.js';
import { authorizeDatabaseTarget } from './security/database-target-policy.js';
import {
  canFallbackToOracleJdbcBridge,
  ensureOracleClientReady,
  formatOracleConnectionError,
  initializeOracleClient,
  isOracleClientError,
  shouldUseOracleJdbcBridge,
  supportsOracleCallTimeout,
} from './oracle-client.js';
import {
  createOracleJdbcPool,
  isOracle11gThinUnsupportedError,
} from './oracle-jdbc-bridge.js';
import { withTimeout } from './promise-timeout.js';

initializeOracleClient();

export interface DatabaseInstance {
  id: number;
  name: string;
  environment: 'development' | 'staging' | 'production' | 'testing';
  db_type: 'mysql' | 'postgresql' | 'oracle' | 'dameng' | 'mongodb' | 'redis' | 'elasticsearch';
  host: string;
  port: number;
  username: string;
  password_encrypted: string;
  database_name: string | null;
  connection_string: string | null;
  max_connections: number;
  connection_timeout_ms: number;
  status: 'active' | 'inactive' | 'error';
  lifecycle_state?: 'available' | 'deleting' | 'deleted';
  removal_requested_at?: Date | null;
  removed_at?: Date | null;
  removal_reasons?: string[] | null;
  health_score: number;
  health_status: 'healthy' | 'warning' | 'critical' | 'unknown' | 'error';
  last_health_check_at: Date | null;
  tags: any;
  description: string | null;
  created_by: number | null;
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

export interface DecryptedInstance extends Omit<DatabaseInstance, 'password_encrypted'> {
  password: string;
}

export interface DatabaseConnectionTestConfig {
  db_type: string;
  host: string;
  port: number;
  username?: string | null;
  password?: string | null;
  database?: string;
}

const DATABASE_AUTH_ERROR_CODES = new Set([
  'ER_ACCESS_DENIED_ERROR',
  'ER_ACCESS_DENIED_NO_PASSWORD_ERROR',
  'ER_ACCOUNT_HAS_BEEN_LOCKED',
  'ER_USER_ACCESS_DENIED_FOR_USER_ACCOUNT_BLOCKED_BY_PASSWORD_LOCK',
  '1045',
  '1698',
  '3118',
  '3955',
  '28P01',
  '28P02',
  '28000',
  '28001',
  'ORA-01017',
  'ORA-28000',
  'ORA-28001',
  '-2501',
  '2501',
]);

function normalizeConnectionErrorCode(value: unknown, field?: string): string {
  const code = String(value ?? '').trim().toUpperCase();
  if (!code) return '';
  // node-oracledb exposes errorNum as a number while its message uses ORA-xxxxx.
  // Normalize positive numeric Oracle errorNum values to ORA-xxxxx so ORA-01045
  // (missing CREATE SESSION privilege) never collides with MySQL errno 1045 and
  // errorNum=0 on NJS/DPI client errors never produces a bogus ORA-00000 code.
  if (field === 'errorNum' && /^\d+$/.test(code)) {
    const numeric = Number(code);
    return numeric > 0 ? `ORA-${code.padStart(5, '0')}` : '';
  }
  return ['1017', '24415', '28000', '28001'].includes(code)
    ? `ORA-${code.padStart(5, '0')}`
    : code;
}

function getConnectionErrorText(error: unknown): { code: string; codes: string[]; message: string } {
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>;
    const codes = (['code', 'errCode', 'errorNum', 'errno', 'sqlState'] as const)
      .map((field) => normalizeConnectionErrorCode(record[field], field))
      .filter(Boolean);
    return {
      code: codes[0] ?? '',
      codes,
      message: typeof record.message === 'string' ? record.message : String(error),
    };
  }
  return { code: '', codes: [], message: String(error) };
}

const DATABASE_EXPLICIT_NON_AUTH_CODE_PATTERN =
  /^(?:NJS-5\d{2}|ORA-(?:01045|0311[34]|03135|12\d{3})|DPI-10(?:10|80)|DB_TARGET_[A-Z0-9_]+|ER_DBACCESS_DENIED_ERROR|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE)$/i;

const DATABASE_EXPLICIT_NON_AUTH_LEADING_MESSAGE_PATTERN =
  /^(?:连接失败[：:]\s*)?(?:NJS-5\d{2}|ORA-(?:01045|0311[34]|03135|12\d{3})|DPI-10(?:10|80)|DB_TARGET_[A-Z0-9_]+|ER_DBACCESS_DENIED_ERROR|(?:connect\s+)?(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE))(?=$|[\s:：,.)\]])/i;

const DATABASE_EXPLICIT_NON_AUTH_ERROR_PATTERN =
  /\b(?:NJS-5\d{2}|ORA-(?:01045|0311[34]|03135|12\d{3})|DPI-10(?:10|80)|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE)\b/i;

function hasExplicitNonAuthPrimaryCode(codes: readonly string[], message: string): boolean {
  if (codes.some((code) => DATABASE_EXPLICIT_NON_AUTH_CODE_PATTERN.test(code))) {
    return true;
  }
  return DATABASE_EXPLICIT_NON_AUTH_LEADING_MESSAGE_PATTERN.test(message.trim());
}

function isMissingUsernameError(error: unknown): boolean {
  const { codes, message } = getConnectionErrorText(error);
  if (codes.includes('ORA-24415')) return true;
  if (hasExplicitNonAuthPrimaryCode(codes, message)) return false;
  return /missing\s+or\s+null\s+username/i.test(message);
}

const DATABASE_EXPLICIT_AUTH_MESSAGE_PATTERN =
  /access\s+denied\s+for\s+user[\s\S]*using\s+password|password\s+authentication\s+failed|authentication\s+failed|invalid\s+(?:credentials|username\/password|user(?:name)?\s*\/\s*password)|(?:ora-(?:01017|28000|28001)|28p0[12]|er_access_denied(?:_no_password)?_error|er_account_has_been_locked|er_user_access_denied_for_user_account_blocked_by_password_lock)|用户名或密码错误|认证失败|登录失败/i;

const DATABASE_NUMERIC_AUTH_MESSAGE_PATTERN =
  /(?:^|[\[(]|(?:sqlstate|errno|error|err|code)\s*[:=#]?\s*)(?:2800[01]|3118|3955|1698|1045)(?=$|[\]):,\s])/i;

function isDatabaseAuthenticationError(error: unknown): boolean {
  const { codes, message } = getConnectionErrorText(error);
  if (codes.some((code) => DATABASE_AUTH_ERROR_CODES.has(code))) return true;
  if (hasExplicitNonAuthPrimaryCode(codes, message)) return false;
  if (DATABASE_EXPLICIT_AUTH_MESSAGE_PATTERN.test(message) || /(?:^|[^\d])-2501(?:\D|$)/i.test(message)) {
    return true;
  }
  if (DATABASE_EXPLICIT_NON_AUTH_ERROR_PATTERN.test(message)) {
    return false;
  }
  return DATABASE_NUMERIC_AUTH_MESSAGE_PATTERN.test(message);
}

function isBlankStoredCredential(value: unknown): boolean {
  return typeof value !== 'string' || value.trim().length === 0;
}

const NAME_ENVIRONMENT_CONFLICT = '该环境下实例名称已存在';
const IDENTITY_CONFLICT = '实例身份冲突，未保存重复目标';

interface PhysicalOccupant {
  id: number;
  name: string;
  lifecycle_state: 'available' | 'deleting' | 'deleted' | string;
}

export interface AvailableInstanceIdentity {
  id: number;
  name: string;
  environment: string;
}

function physicalDatabaseKey(value: string | null | undefined): string {
  return value == null || value.length === 0 ? '' : value;
}

function physicalConflictError(occupant: PhysicalOccupant): string {
  const identity = `"${occupant.name}" (ID: ${occupant.id})`;
  if (occupant.lifecycle_state === 'deleting') {
    return `该地址已被实例 ${identity} 占用，该实例正在删除，不能重复纳管`;
  }
  return `该地址已被实例 ${identity} 纳管，请勿重复添加`;
}

function isDuplicateEntry(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: string; errno?: number };
  return candidate.code === 'ER_DUP_ENTRY' || candidate.errno === 1062;
}

function duplicateKeyText(error: unknown): string {
  if (!error || typeof error !== 'object') return '';
  const candidate = error as { sqlMessage?: string; message?: string };
  return candidate.sqlMessage || candidate.message || '';
}

export function formatDatabaseConnectionError(error: unknown, dbType: string, hasUsername: boolean): string {
  if (dbType === 'oracle' && isOracleClientError(error)) return formatOracleConnectionError(error);
  if (isMissingUsernameError(error)) return hasUsername ? '用户名或密码错误' : '请输入用户名';
  if (isDatabaseAuthenticationError(error)) return '用户名或密码错误';
  return dbType === 'oracle' ? formatOracleConnectionError(error) : getConnectionErrorText(error).message;
}

class InstanceDatabaseService {
  private readonly pendingDeferredCleanups = new Set<Promise<void>>();

  private trackDeferredCleanup(cleanup: Promise<void>): void {
    this.pendingDeferredCleanups.add(cleanup);
    const release = () => {
      this.pendingDeferredCleanups.delete(cleanup);
    };
    cleanup.then(release, release);
  }

  /** @internal Exposed for regression tests verifying deferred teardown completes without leaking handles. */
  getPendingDeferredCleanupCount(): number {
    return this.pendingDeferredCleanups.size;
  }

  /** @internal Exposed for regression tests awaiting deferred teardown after a late driver unwind. */
  async waitForDeferredCleanups(): Promise<void> {
    while (this.pendingDeferredCleanups.size > 0) {
      await Promise.allSettled([...this.pendingDeferredCleanups]);
    }
  }

  /**
   * 获取数据库连接池
   */
  private getPool(): mysql.Pool | null {
    return dbConnection.getPool();
  }

  /**
   * 检查数据库是否已连接
   */
  private isConnected(): boolean {
    return dbConnection.isConnected();
  }

  private async findNameEnvironmentConflict(
    pool: Pick<mysql.Pool, 'execute'>,
    name: string,
    environment: string,
    excludeId?: number,
  ): Promise<boolean> {
    const params: Array<string | number> = [name, environment];
    let sql = 'SELECT id FROM database_instances WHERE name = ? AND environment = ?';
    if (excludeId != null) {
      sql += ' AND id <> ?';
      params.push(excludeId);
    }
    sql += ' LIMIT 1';
    const [rows] = await pool.execute(sql, params) as any;
    return Array.isArray(rows) && rows.length > 0;
  }

  private async findPhysicalOccupant(
    pool: Pick<mysql.Pool, 'execute'>,
    host: string,
    port: number,
    databaseName: string | null | undefined,
    excludeId?: number,
  ): Promise<PhysicalOccupant | null> {
    const params: Array<string | number> = [host, Number(port), physicalDatabaseKey(databaseName)];
    let sql = `SELECT id, name, lifecycle_state
      FROM database_instances
      WHERE host = ? AND port = ? AND IFNULL(database_name, '') = ? AND lifecycle_state <> 'deleted'`;
    if (excludeId != null) {
      sql += ' AND id <> ?';
      params.push(excludeId);
    }
    sql += ' LIMIT 1';
    const [rows] = await pool.execute(sql, params) as any;
    if (!Array.isArray(rows) || rows.length === 0) return null;
    return rows[0] as PhysicalOccupant;
  }

  private async mapIdentityConflict(
    pool: Pick<mysql.Pool, 'execute'>,
    error: unknown,
    target: {
      name?: string;
      environment?: string;
      host: string;
      port: number;
      databaseName: string | null | undefined;
      excludeId?: number;
      includeInstanceId: boolean;
    },
  ): Promise<{ success: false; error: string; instanceId?: number } | null> {
    if (!isDuplicateEntry(error)) return null;
    const keyText = duplicateKeyText(error);
    try {
      if (keyText.includes('idx_name_environment') && !keyText.includes('uk_instance_physical_occupancy')) {
        return { success: false, error: NAME_ENVIRONMENT_CONFLICT };
      }
      const occupant = await this.findPhysicalOccupant(pool, target.host, target.port, target.databaseName, target.excludeId);
      if (occupant) {
        return {
          success: false,
          error: physicalConflictError(occupant),
          instanceId: target.includeInstanceId && occupant.lifecycle_state !== 'deleting' ? Number(occupant.id) : undefined,
        };
      }
      if (target.name != null && target.environment != null && await this.findNameEnvironmentConflict(pool, target.name, target.environment, target.excludeId)) {
        return { success: false, error: NAME_ENVIRONMENT_CONFLICT };
      }
    } catch (lookupError) {
      console.error('解析实例身份冲突失败:', lookupError);
    }
    return { success: false, error: IDENTITY_CONFLICT };
  }

  /**
   * 获取所有实例
   */
  async getAllInstances(): Promise<DatabaseInstance[]> {
    const pool = this.getPool();
    if (!pool) {
      throw new Error('INSTANCE_ENUMERATION_UNAVAILABLE');
    }

    try {
      const [rows] = await pool.execute(
        `SELECT id, name, environment, db_type, host, port, username,
                password_encrypted, database_name, connection_string,
                max_connections, connection_timeout_ms, status, lifecycle_state, removal_requested_at, removed_at, removal_reasons,
                health_score, health_status, last_health_check_at,
                db_version, data_size_gb,
                hertzbeat_monitor_id, hertzbeat_app, hertzbeat_sync_status, hertzbeat_owner_key,
                hertzbeat_monitor_host, hertzbeat_monitor_port, hertzbeat_collection_interval,
                hertzbeat_bound_at_ms, hertzbeat_last_error,
                tags, description, created_by, created_at, updated_at
         FROM database_instances
         WHERE status = 'active' AND lifecycle_state = 'available'
         ORDER BY name`
      ) as any;

      return rows as DatabaseInstance[];
    } catch (error) {
      throw new Error('INSTANCE_ENUMERATION_UNAVAILABLE', { cause: error });
    }
  }

  async listActiveInstanceIds(): Promise<number[]> {
    const pool = this.getPool();
    if (!pool) throw new Error('INSTANCE_ENUMERATION_UNAVAILABLE');
    try {
      const [rows] = await pool.execute(
        `SELECT id
         FROM database_instances
         WHERE status = 'active' AND lifecycle_state = 'available'
         ORDER BY id`,
      ) as any;
      return (Array.isArray(rows) ? rows : [])
        .map((row: any) => Number(row.id))
        .filter((id: number) => Number.isSafeInteger(id) && id > 0);
    } catch (error) {
      throw new Error('INSTANCE_ENUMERATION_UNAVAILABLE', { cause: error });
    }
  }

  /**
   * 获取管理列表中的全部实例，包括已停用和连接异常的实例。
   */
  async getManagedInstances(): Promise<DatabaseInstance[]> {
    const pool = this.getPool();
    if (!pool) {
      throw new Error('INSTANCE_ENUMERATION_UNAVAILABLE');
    }

    try {
      const [rows] = await pool.execute(
        `SELECT id, name, environment, db_type, host, port, username,
                password_encrypted, database_name, connection_string,
                max_connections, connection_timeout_ms, status, lifecycle_state, removal_requested_at, removed_at, removal_reasons,
                health_score, health_status, last_health_check_at,
                db_version, data_size_gb,
                hertzbeat_monitor_id, hertzbeat_app, hertzbeat_sync_status, hertzbeat_owner_key,
                hertzbeat_monitor_host, hertzbeat_monitor_port, hertzbeat_collection_interval,
                hertzbeat_bound_at_ms, hertzbeat_last_error,
                tags, description, created_by, created_at, updated_at
         FROM database_instances
         WHERE lifecycle_state <> 'deleted'
         ORDER BY name`
      ) as any;

      return rows as DatabaseInstance[];
    } catch (error) {
      throw new Error('INSTANCE_ENUMERATION_UNAVAILABLE', { cause: error });
    }
  }

  /**
   * 根据 ID 获取实例
   */
  async getInstanceById(id: number): Promise<DatabaseInstance | null> {
    const pool = this.getPool();
    if (!pool) {
      return null;
    }

    try {
      const [rows] = await pool.execute(
        `SELECT id, name, environment, db_type, host, port, username,
                password_encrypted, database_name, connection_string,
                max_connections, connection_timeout_ms, status, lifecycle_state, removal_requested_at, removed_at, removal_reasons,
                health_score, health_status, last_health_check_at,
                db_version, data_size_gb,
                hertzbeat_monitor_id, hertzbeat_app, hertzbeat_sync_status, hertzbeat_owner_key,
                hertzbeat_monitor_host, hertzbeat_monitor_port, hertzbeat_collection_interval,
                hertzbeat_bound_at_ms, hertzbeat_last_error,
                tags, description, created_by, created_at, updated_at
         FROM database_instances
         WHERE id = ?`,
        [id]
      ) as any;

      if (Array.isArray(rows) && rows.length > 0) {
        return rows[0] as DatabaseInstance;
      }
      return null;
    } catch (error) {
      console.error('获取实例失败:', error);
      return null;
    }
  }

  /** Resolve a canonical instance id without loading credential-bearing columns.
   *  Compatibility: still returns one id for any lifecycle, or null. It is not
   *  an authorization decision and does not express cross-environment ambiguity.
   */
  async findInstanceIdByName(name: string): Promise<number | null> {
    const pool = this.getPool();
    if (!pool || !name.trim()) return null;
    try {
      const [rows] = await pool.execute(
        'SELECT id FROM database_instances WHERE name = ? LIMIT 1',
        [name.trim()],
      ) as any;
      return Array.isArray(rows) && rows.length > 0 ? Number(rows[0].id) : null;
    } catch (error) {
      console.error('解析实例名称失败:', error);
      return null;
    }
  }

  /** Active available identities whose stored name trims to `name`.
   *  Selects id, name, and environment only. A length other than 1 is unresolved;
   *  callers must not pick a row. Does not change physical occupancy or removal.
   */
  async listAvailableInstancesByNormalizedName(name: string): Promise<AvailableInstanceIdentity[]> {
    const normalized = typeof name === 'string' ? name.trim() : '';
    if (!normalized) return [];
    const pool = this.getPool();
    if (!pool) throw new Error('INSTANCE_ENUMERATION_UNAVAILABLE');
    try {
      const [rows] = await pool.execute(
        `SELECT id, name, environment
         FROM database_instances
         WHERE status = 'active' AND lifecycle_state = 'available' AND TRIM(name) = ?
         ORDER BY id`,
        [normalized],
      ) as any;
      return (Array.isArray(rows) ? rows : []).map((row: any) => ({
        id: Number(row.id),
        name: String(row.name),
        environment: String(row.environment),
      })).filter((row: AvailableInstanceIdentity) => Number.isSafeInteger(row.id) && row.id > 0);
    } catch (error) {
      throw new Error('INSTANCE_ENUMERATION_UNAVAILABLE', { cause: error });
    }
  }

  /** Load connection metadata without selecting encrypted secrets or connection strings. */
  async getPublicConnectionMetadata(id: number): Promise<Pick<DatabaseInstance,
    'id' | 'name' | 'db_type' | 'host' | 'port' | 'username' | 'database_name' | 'health_status' | 'environment'
  > | null> {
    const pool = this.getPool();
    if (!pool || !Number.isSafeInteger(id) || id <= 0) return null;
    try {
      const [rows] = await pool.execute(
        `SELECT id, name, db_type, host, port, username, database_name,
                health_status, environment
         FROM database_instances WHERE id = ? LIMIT 1`,
        [id],
      ) as any;
      return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
    } catch (error) {
      console.error('获取实例公开连接元数据失败:', error);
      return null;
    }
  }

  /**
   * 获取实例密码（解密后）
   */
  async getInstancePassword(id: number): Promise<string | null> {
    await instanceAccessLifecycle.assertAvailable(id);
    const instance = await this.getInstanceById(id);
    if (!instance) {
      return null;
    }
    if (isBlankStoredCredential(instance.password_encrypted)) {
      return '';
    }
    try {
      const password = decryptData(instance.password_encrypted);
      assertCredentialUsable(password);
      if (needsEncryptionMigration(instance.password_encrypted)) {
        await this.getPool()?.execute(
          'UPDATE database_instances SET password_encrypted = ? WHERE id = ? AND password_encrypted = ?',
          [encryptData(password), id, instance.password_encrypted],
        );
      }
      return password;
    } catch (error) {
      if (error instanceof CredentialRotationRequiredError) throw error;
      console.error('解密密码失败:', error);
      return null;
    }
  }

  /**
   * 获取实例（带解密密码）
   */
  async getInstanceWithDecryptedPassword(id: number): Promise<DecryptedInstance | null> {
    await instanceAccessLifecycle.assertAvailable(id);
    const instance = await this.getInstanceById(id);
    if (!instance) {
      return null;
    }

    const encryptedPassword = instance.password_encrypted;
    if (isBlankStoredCredential(encryptedPassword)) {
      const { password_encrypted: _ignored, ...rest } = instance;
      return { ...rest, password: '' } as DecryptedInstance;
    }

    try {
      const password = decryptData(encryptedPassword);
      assertCredentialUsable(password);
      if (needsEncryptionMigration(instance.password_encrypted)) {
        await this.getPool()?.execute(
          'UPDATE database_instances SET password_encrypted = ? WHERE id = ? AND password_encrypted = ?',
          [encryptData(password), id, instance.password_encrypted],
        );
      }
      const { password_encrypted: _ignored, ...rest } = instance;
      return { ...rest, password } as DecryptedInstance;
    } catch (error) {
      if (error instanceof CredentialRotationRequiredError) throw error;
      console.error('解密密码失败:', error);
      return null;
    }
  }

  /**
   * 创建实例
   */
  async createInstance(data: {
    name: string;
    environment: string;
    db_type: string;
    host: string;
    port: number;
    username: string;
    password?: string | null;
    database_name?: string | null;
    max_connections?: number;
    connection_timeout_ms?: number;
    description?: string;
    tags?: any;
    created_by?: number;
  }, executor?: Pick<mysql.Pool, 'execute'>): Promise<{ success: boolean; instanceId?: number; error?: string }> {
    const pool = executor ?? this.getPool();
    if (!pool) {
      return { success: false, error: '数据库未连接' };
    }

    try {
      const authorizedTarget = await authorizeDatabaseTarget({ host: data.host, port: Number(data.port), dbType: data.db_type });
      if (!executor && data.db_type === 'mysql' && await isManagedMysqlEndpoint(authorizedTarget.address, authorizedTarget.port)) {
        return { success: false, error: 'MANAGED_MONITOR_TARGET_CONFLICT' };
      }
      assertCreatableDatabaseType(data.db_type);
      const databaseName = normalizeNullableDatabaseName(data.database_name);
      if (await this.findNameEnvironmentConflict(pool, data.name, data.environment)) {
        return { success: false, error: NAME_ENVIRONMENT_CONFLICT };
      }

      // available 与 deleting 占用物理地址；deleted 只保留墓碑，不阻止新资源。
      const occupant = await this.findPhysicalOccupant(pool, data.host, data.port, databaseName);
      if (occupant) {
        return {
          success: false,
          error: physicalConflictError(occupant),
          instanceId: occupant.lifecycle_state === 'deleting' ? undefined : Number(occupant.id),
        };
      }

      // An empty password represents a pending-credentials instance. Do not
      // encrypt it into a non-empty ciphertext, otherwise public DTOs would
      // incorrectly report hasCredential=true.
      const password = typeof data.password === 'string' ? data.password : '';
      if (password.trim().length > 0 && !isDatabasePasswordWithinLimit(password)) {
        return { success: false, error: DATABASE_PASSWORD_TOO_LONG };
      }
      const encryptedPassword = password.trim().length > 0
        ? encryptData(password)
        : '';

      const [result] = await pool.execute(
        `INSERT INTO database_instances
         (name, environment, db_type, host, port, username, password_encrypted,
          health_score, health_status, database_name, max_connections,
          connection_timeout_ms, tags, description, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          data.name,
          data.environment,
          data.db_type,
          data.host,
          data.port,
          data.username,
          encryptedPassword,
          0,
          'unknown',
          databaseName,
          data.max_connections || 100,
          data.connection_timeout_ms || 30000,
          data.tags ? JSON.stringify(data.tags) : null,
          data.description || null,
          data.created_by || null,
        ]
      ) as any;

      return { success: true, instanceId: result.insertId };
    } catch (error: unknown) {
      const conflict = await this.mapIdentityConflict(pool, error, {
        name: data.name,
        environment: data.environment,
        host: data.host,
        port: Number(data.port),
        databaseName: normalizeNullableDatabaseName(data.database_name),
        includeInstanceId: true,
      });
      if (conflict) return conflict;
      console.error('创建实例失败:', error);
      return { success: false, error: error instanceof Error ? error.message : '创建实例失败' };
    }
  }

  /**
   * 更新实例
   */
  async updateInstance(
    id: number,
    data: {
      name?: string;
      host?: string;
      port?: number;
      username?: string;
      password?: string | null;
      database_name?: string | null;
      max_connections?: number;
      connection_timeout_ms?: number;
      description?: string;
      tags?: any;
      environment?: string;
      db_type?: string;
    },
    executor?: Pick<mysql.Pool, 'execute'>,
  ): Promise<{ success: boolean; error?: string }> {
    const pool = executor ?? this.getPool();
    if (!pool) {
      return { success: false, error: '数据库未连接' };
    }

    let identity: {
      name: string;
      environment: string;
      host: string;
      port: number;
      databaseName: string | null;
    } | null = null;
    try {
      let current: DatabaseInstance | null;
      if (executor) {
        const [rows] = await executor.execute(
          "SELECT * FROM database_instances WHERE id = ? AND lifecycle_state = 'available' FOR UPDATE",
          [id],
        ) as any;
        current = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
      } else {
        await instanceAccessLifecycle.assertAvailable(id);
        current = await this.getInstanceById(id);
      }
      if (!current) return { success: false, error: '实例不存在' };
      const identityChanged = isDatabaseIdentityChanged(current, data);
      if (identityChanged && (
        (current.hertzbeat_sync_status !== undefined && current.hertzbeat_sync_status !== 'none')
        || (!executor && current.db_type === 'mysql' && await isManagedMysqlEndpoint(current.host, Number(current.port)))
      )) {
        return { success: false, error: 'MANAGED_MONITOR_IDENTITY_LOCKED' };
      }
      const currentDatabaseName = normalizeNullableDatabaseName(current.database_name);
      const hostChanged = data.host !== undefined && isDatabaseIdentityChanged(current, { host: data.host });
      const portChanged = data.port !== undefined && isDatabaseIdentityChanged(current, { port: data.port });
      const dbTypeChanged = data.db_type !== undefined && isDatabaseIdentityChanged(current, { db_type: data.db_type });
      const dbNameChanged = data.database_name !== undefined && isDatabaseIdentityChanged(current, { database_name: data.database_name });
      const nextHost = hostChanged ? (data.host ?? current.host) : current.host;
      const nextPort = portChanged ? Number(data.port ?? current.port) : Number(current.port);
      const nextDbType = dbTypeChanged ? (data.db_type ?? current.db_type) : current.db_type;
      const nextDatabaseName = data.database_name !== undefined
        ? (dbNameChanged ? normalizeNullableDatabaseName(data.database_name) : currentDatabaseName)
        : currentDatabaseName;
      identity = {
        name: data.name ?? current.name,
        environment: data.environment ?? current.environment,
        host: nextHost,
        port: nextPort,
        databaseName: nextDatabaseName,
      };
      await authorizeDatabaseTarget({
        host: nextHost,
        port: nextPort,
        dbType: nextDbType,
      });
      if (data.db_type !== undefined) assertCreatableDatabaseType(nextDbType);
      if (data.name !== undefined || data.environment !== undefined) {
        const nameTaken = await this.findNameEnvironmentConflict(pool, identity.name, identity.environment, id);
        if (nameTaken) return { success: false, error: NAME_ENVIRONMENT_CONFLICT };
      }
      if (data.host !== undefined || data.port !== undefined || data.database_name !== undefined) {
        const occupant = await this.findPhysicalOccupant(pool, nextHost, nextPort, nextDatabaseName, id);
        if (occupant) return { success: false, error: physicalConflictError(occupant) };
      }
      const updates: string[] = [];
      const values: any[] = [];

      if (data.name !== undefined) {
        updates.push('name = ?');
        values.push(data.name);
      }
      if (data.host !== undefined) {
        updates.push('host = ?');
        values.push(nextHost);
      }
      if (data.port !== undefined) {
        updates.push('port = ?');
        values.push(nextPort);
      }
      if (data.username !== undefined) {
        updates.push('username = ?');
        values.push(data.username);
      }
      // 只在密码非空时更新密码
      if (typeof data.password === 'string' && data.password.trim().length > 0) {
        if (!isDatabasePasswordWithinLimit(data.password)) {
          return { success: false, error: DATABASE_PASSWORD_TOO_LONG };
        }
        updates.push('password_encrypted = ?');
        values.push(encryptData(data.password));
      }
      if (data.database_name !== undefined) {
        updates.push('database_name = ?');
        values.push(nextDatabaseName);
      }
      if (data.max_connections !== undefined) {
        updates.push('max_connections = ?');
        values.push(data.max_connections);
      }
      if (data.connection_timeout_ms !== undefined) {
        updates.push('connection_timeout_ms = ?');
        values.push(data.connection_timeout_ms);
      }
      if (data.description !== undefined) {
        updates.push('description = ?');
        values.push(data.description);
      }
      if (data.tags !== undefined) {
        updates.push('tags = ?');
        values.push(JSON.stringify(data.tags));
      }
      if (data.environment !== undefined) {
        updates.push('environment = ?');
        values.push(data.environment);
      }
      if (data.db_type !== undefined) {
        updates.push('db_type = ?');
        values.push(nextDbType);
      }

      if (updates.length === 0) {
        return { success: true };
      }

      values.push(id);

      const [result] = await pool.execute(
        `UPDATE database_instances SET ${updates.join(', ')} WHERE id = ? AND lifecycle_state = 'available'`,
        values
      ) as any;

      if (result.affectedRows === 0) {
        return { success: false, error: '实例不存在' };
      }

      return { success: true };
    } catch (error: unknown) {
      if (isDuplicateEntry(error)) {
        if (!identity) return { success: false, error: IDENTITY_CONFLICT };
        const conflict = await this.mapIdentityConflict(pool, error, {
          ...identity,
          excludeId: id,
          includeInstanceId: false,
        });
        if (conflict) return { success: false, error: conflict.error };
      }
      console.error('更新实例失败:', error);
      return { success: false, error: error instanceof Error ? error.message : '更新实例失败' };
    }
  }

  async markInstanceActive(id: number): Promise<void> {
    await instanceAccessLifecycle.assertAvailable(id);
    await this.getInstancePassword(id);
    const pool = this.getPool();
    if (!pool) return;

    await pool.execute(
      `UPDATE database_instances
       SET status = 'active', health_status = 'unknown', updated_at = NOW()
       WHERE id = ? AND lifecycle_state = 'available'`,
      [id]
    );
  }

  /**
   * 测试数据库连接
   */
  async testConnection(config: DatabaseConnectionTestConfig, instanceId?: number): Promise<{ success: boolean; message: string }> {
    if (instanceId === undefined) return this.performConnectionTest(config);
    return this.withConnectionTestLifecycle(instanceId, () => this.performConnectionTest(config, instanceId));
  }

  async testRegisteredConnection(instanceId: number, password: string): Promise<{ success: boolean; message: string } | null> {
    const instance = await this.getPublicConnectionMetadata(instanceId);
    if (!instance) return null;
    const allowManagedLoopback = instance.db_type === 'mysql' && instance.host.trim().toLowerCase() === 'localhost';
    return this.withConnectionTestLifecycle(instanceId, () => this.performConnectionTest({
      db_type: instance.db_type, host: instance.host, port: instance.port,
      username: instance.username, database: instance.database_name ?? undefined, password,
    }, instanceId, allowManagedLoopback));
  }

  private withConnectionTestLifecycle<T>(instanceId: number, perform: () => Promise<T>): Promise<T> {
    return instanceAccessLifecycle.track(instanceId, async () => {
      await instanceAccessLifecycle.assertAvailable(instanceId);
      const result = await perform();
      await instanceAccessLifecycle.assertAvailable(instanceId);
      return result;
    });
  }

  private directConnectionTestsDisabled = false;

  disableDirectConnectionTests(): void {
    this.directConnectionTestsDisabled = true;
  }

  private async performConnectionTest(config: DatabaseConnectionTestConfig, instanceId?: number, allowManagedLoopback = false): Promise<{ success: boolean; message: string }> {
    if (this.directConnectionTestsDisabled) return { success: false, message: '连接验证由监控任务执行，请使用监控试采。' };
    assertCreatableDatabaseType(config.db_type);
    const onDemandDirect = databaseService.isOnDemandMode();

    try {
      assertCredentialUsable(config.password);
    } catch (error) {
      if (error instanceof CredentialRotationRequiredError) return { success: false, message: error.message };
      throw error;
    }

    if (typeof config.username !== 'string' || config.username.trim().length === 0) {
      return { success: false, message: '请输入用户名' };
    }
    if (typeof config.password !== 'string' || config.password.trim().length === 0) {
      return { success: false, message: '请输入密码' };
    }

    const cleanups: Array<() => Promise<void>> = [];
    const own = (close: () => Promise<void>) => {
      const cleanup = instanceId === undefined ? close : instanceAccessLifecycle.ownTemporary(instanceId, close);
      cleanups.unshift(cleanup);
      return cleanup;
    };
    const guard = <T extends object>(driver: T): T => instanceId === undefined ? driver : instanceAccessLifecycle.guardDriver(instanceId, driver);
    try {
      if (instanceId !== undefined) await instanceAccessLifecycle.assertAvailable(instanceId);
      const target = await authorizeDatabaseTarget(
        { host: config.host, port: config.port, dbType: config.db_type },
        { allowManagedLoopback },
      );
      if (instanceId !== undefined) await instanceAccessLifecycle.assertAvailable(instanceId);
      const pinnedHost = target.address;
      if (config.db_type === 'mysql') {
        if (!onDemandDirect && await isManagedMysqlEndpoint(pinnedHost, config.port)) return { success: false, message: '该实例的试采由监控服务执行。' };
        const pool = guard(mysql.createPool({
          host: pinnedHost,
          port: config.port,
          user: config.username,
          password: config.password,
          database: config.database || undefined,
          connectionLimit: 1,
          waitForConnections: true,
          connectTimeout: 5000,
        }));
        own(() => pool.end());

        // 测试连接
        const connection = await pool.getConnection();
        try { await connection.ping(); } finally { connection.release(); }

        return { success: true, message: `连接成功：${config.host}:${config.port}` };
      }

      if (config.db_type === 'postgresql') {
        // 动态导入 pg 以避免未使用时的依赖
        const { Client } = await import('pg');
        const client = guard(new Client({
          host: pinnedHost,
          port: config.port,
          user: config.username,
          password: config.password,
          database: config.database || 'postgres',
          connectionTimeoutMillis: 5000,
        }));
        own(() => client.end());

        // 测试连接
        await client.connect();
        await client.query('SELECT 1');


        return { success: true, message: `连接成功：${config.host}:${config.port}` };
      }

      if (config.db_type === 'oracle') {
        ensureOracleClientReady();
        // 动态导入 oracledb
        const oracledbMod = await import('oracledb');
        const oracledb = oracledbMod.default;

        // D-13: TCPS 加密连接
        const serviceName = config.database?.trim() || 'ORCL';
        const connectString = `(DESCRIPTION=(CONNECT_TIMEOUT=10)(TRANSPORT_CONNECT_TIMEOUT=5)(ADDRESS=(PROTOCOL=TCP)(HOST=${pinnedHost})(PORT=${config.port}))(CONNECT_DATA=(SERVICE_NAME=${serviceName})))`;

        type TestPoolLike = {
          isJdbcBridgePool?: boolean;
          getConnection: () => Promise<{
            callTimeout?: number;
            execute: (sql: string) => Promise<unknown>;
            close: () => Promise<void>;
            breakExecution?: () => Promise<void>;
            break?: () => Promise<void>;
          }>;
          close: (drainTime?: number) => Promise<void>;
        };

        const { username: user, password } = config;
        let testPool: TestPoolLike = shouldUseOracleJdbcBridge()
          ? guard(createOracleJdbcPool({
              user,
              password,
              connectString,
              connectTimeoutMs: 10_000,
            }))
          : guard(await oracledb.createPool({
              user,
              password,
              connectString,
              poolMin: 0,
              poolMax: 1,
              poolTimeout: 10,
            }));

        let connection: {
          callTimeout?: number;
          execute: (sql: string) => Promise<unknown>;
          close: () => Promise<void>;
          breakExecution?: () => Promise<void>;
          break?: () => Promise<void>;
        } | undefined;
        let probeSettled = true;
        let probeFinished: Promise<void> = Promise.resolve();
        let connectionClosed = false;
        let poolClosed = false;

        // Keep Oracle session and pool teardown strictly ordered (connection -> pool)
        // and gated on any active execute() settling so node-oracledb's serialized
        // close() lock cannot deadlock or close the pool ahead of the session.
        const closeOracle = own(async () => {
          if (!probeSettled) {
            await probeFinished;
          }
          let closeError: unknown;
          if (connection && !connectionClosed) {
            try {
              await connection.close();
              connectionClosed = true;
            } catch (error) {
              closeError = error;
            }
          }
          if (!poolClosed) {
            try {
              await testPool.close(0);
              poolClosed = true;
            } catch (error) {
              closeError ??= error;
            }
          }
          if (closeError !== undefined) throw closeError;
        });

        try {
          connection = await testPool.getConnection();
        } catch (connectErr) {
          if (!testPool.isJdbcBridgePool && isOracle11gThinUnsupportedError(connectErr) && canFallbackToOracleJdbcBridge()) {
            await testPool.close(0).catch(() => undefined);
            testPool = guard(createOracleJdbcPool({
              user,
              password,
              connectString,
              connectTimeoutMs: 10_000,
            }));
            connection = await testPool.getConnection();
          } else {
            throw connectErr;
          }
        }
        if (testPool.isJdbcBridgePool || supportsOracleCallTimeout(oracledb)) {
          connection.callTimeout = 5_000;
          await connection.execute('SELECT 1 FROM DUAL');
        } else {
          // Pre-18.1 Oracle Thick clients (e.g. 12.2) cannot assign callTimeout
          // without throwing DPI-1050; bound the probe externally and break OCI
          // execution on timeout. If break hangs or rejects while execute() still
          // holds node-oracledb's per-connection serialization lock, detach
          // synchronous teardown so the HTTP response stays bounded and recycle
          // connection -> pool once execute() finally settles.
          const probePromise = connection.execute('SELECT 1 FROM DUAL');
          probeSettled = false;
          probeFinished = probePromise.then(
            () => { probeSettled = true; },
            () => { probeSettled = true; },
          );
          try {
            await withTimeout(
              probePromise,
              5_000,
              'Oracle connection probe timed out',
            );
          } catch (error) {
            if (error instanceof Error && error.message === 'Oracle connection probe timed out') {
              const breakFn = connection.breakExecution ?? connection.break;
              let breakFailed = !breakFn;
              const breakFinished = breakFn
                ? Promise.resolve()
                  .then(() => breakFn.call(connection))
                  .then(
                    () => undefined,
                    () => { breakFailed = true; },
                  )
                : Promise.resolve();

              // Always detach synchronous finally teardown on probe timeout and start
              // the single ordered cleanup chain (wait probeFinished -> connection.close()
              // -> testPool.close(0)) under tracking so the HTTP response stays bounded
              // within the 7s budget (5s probe + 2s teardown grace) even when execute(),
              // connection.close(), or testPool.close(0) stalls.
              const cleanupIndex = cleanups.indexOf(closeOracle);
              if (cleanupIndex >= 0) cleanups.splice(cleanupIndex, 1);

              const runOrderedCleanup = async () => {
                try {
                  await closeOracle();
                } catch {
                  // Best-effort deferred teardown; ownTemporary retains failed handles
                  // for removal retry while avoiding unhandledRejection.
                }
              };
              const trackedCleanup = instanceId === undefined
                ? runOrderedCleanup()
                : instanceAccessLifecycle.track(instanceId, runOrderedCleanup);
              this.trackDeferredCleanup(trackedCleanup);

              let graceTimer: ReturnType<typeof setTimeout> | undefined;
              try {
                await Promise.race([
                  trackedCleanup,
                  breakFinished.then(() => (
                    breakFailed && !probeSettled
                      ? undefined
                      : new Promise<void>(() => undefined)
                  )),
                  new Promise<void>((resolve) => {
                    graceTimer = setTimeout(resolve, 2_000);
                    graceTimer.unref?.();
                  }),
                ]);
              } finally {
                if (graceTimer) clearTimeout(graceTimer);
              }
            }
            throw error;
          }
        }

        return { success: true, message: `连接成功：${config.host}:${config.port}` };
      }

      if (config.db_type === 'dameng') {
        // 达梦数据库使用官方 dmdb 驱动
        const dmdb = (await import('dmdb')).default;
        if (instanceId !== undefined) await instanceAccessLifecycle.assertAvailable(instanceId);

        const host = pinnedHost;
        const nativeConnection = await withTimeout(dmdb.getConnection({
          user: config.username,
          password: config.password,
          connectString: `${host}:${config.port}`,
          schema: config.database || undefined,
          connectTimeout: 5000,
          socketTimeout: 5_000,
          loginEncrypt: false,
        }), 10_000, 'Dameng connection timed out', lateConnection => {
          const closeLateConnection = () => lateConnection.close();
          const cleanup = instanceId === undefined
            ? closeLateConnection()
            : instanceAccessLifecycle.track(instanceId, instanceAccessLifecycle.ownTemporary(instanceId, closeLateConnection));
          void cleanup.catch(() => undefined);
        });
        const connection = guard(nativeConnection);
        own(() => connection.close());

        await withTimeout(connection.execute('SELECT 1 FROM DUAL'), 5_000, 'Dameng connection probe timed out');


        return { success: true, message: `连接成功：${config.host}:${config.port}` };
      }

      // 其他数据库类型暂不支持
      return { success: false, message: `暂不支持 ${config.db_type} 数据库的测试连接` };
    } catch (error: unknown) {
      const message = formatDatabaseConnectionError(
        error,
        config.db_type,
        typeof config.username === 'string' && config.username.trim().length > 0,
      );
      return { success: false, message: `连接失败：${message}` };
    } finally {
      let failed = false;
      for (const close of cleanups) { try { await close(); } catch { failed = true; } }
      if (failed) throw new Error('TEMPORARY_CONNECTION_CLEANUP_PENDING');
    }
  }

  /**
   * 删除实例
   */
  async deleteInstance(id: number) {
    return instanceRemovalService.remove(id);
  }

  /**
   * 记录连接目标实际报告的版本；未连上或读不到版本时保持未知，不猜测。
   */
  async recordDetectedVersion(id: number, version: string | null, connectedEngine: string): Promise<void> {
    const pool = this.getPool();
    const value = version?.trim();
    if (!pool) return;
    try {
      if (!value || value.length > 64) {
        // A successful vendor reconnect without full release metadata cannot
        // qualify a template based on the previous connection's version.
        if (version === null && (connectedEngine === 'oracle' || connectedEngine === 'dameng')) {
          await pool.execute(
            "UPDATE database_instances SET db_version = NULL WHERE id = ? AND db_type = ? AND lifecycle_state = 'available' AND db_version IS NOT NULL",
            [id, connectedEngine]
          );
        }
        return;
      }
      await pool.execute(
        "UPDATE database_instances SET db_version = ? WHERE id = ? AND db_type = ? AND lifecycle_state = 'available' AND (db_version IS NULL OR db_version <> ?)",
        [value, id, connectedEngine, value]
      );
    } catch (error) {
      // Version metadata must not fail the connection it was read from.
      console.warn('记录数据库版本失败:', error);
    }
  }

  /**
   * 更新健康状态
   */
  async updateHealthStatus(
    id: number,
    healthScore: number,
    healthStatus: 'healthy' | 'warning' | 'critical' | 'unknown' | 'error',
    dbVersion?: string | null,
    dataSizeGB?: number | null,
  ): Promise<void> {
    const pool = this.getPool();
    if (!pool) {
      return;
    }

    try {
      const fields: string[] = ['health_score = ?', 'health_status = ?', 'last_health_check_at = NOW()'];
      const values: any[] = [healthScore, healthStatus];
      if (dbVersion !== undefined) { fields.push('db_version = ?'); values.push(dbVersion); }
      if (dataSizeGB !== undefined) { fields.push('data_size_gb = ?'); values.push(dataSizeGB); }
      values.push(id);
      await pool.execute(
        `UPDATE database_instances SET ${fields.join(', ')} WHERE id = ? AND lifecycle_state = 'available'`,
        values
      );
    } catch (error) {
      console.error('更新健康状态失败:', error);
    }
  }

  /**
   * 记录健康检查历史
   */
  async recordHealthCheck(
    instanceId: number,
    healthScore: number,
    healthStatus: 'healthy' | 'warning' | 'critical' | 'unknown',
    checks: any[],
    issues: any[],
    dimensions?: Record<string, number>
  ): Promise<void> {
    const pool = this.getPool();
    if (!pool) {
      return;
    }

    try {
      await pool.execute(
        'INSERT INTO health_check_history (instance_id, health_score, status, dimensions, checks, issues) VALUES (?, ?, ?, ?, ?, ?)',
        [instanceId, healthScore, healthStatus, dimensions ? JSON.stringify(dimensions) : null, JSON.stringify(checks), JSON.stringify(issues)]
      );
    } catch (error) {
      console.error('记录健康检查历史失败:', error);
    }
  }

  /**
   * 获取健康检查历史
   */
  async getHealthCheckHistory(instanceId: number, days: number = 7): Promise<any[]> {
    const pool = this.getPool();
    if (!pool) {
      return [];
    }

    try {
      const [rows] = await pool.execute(
        `SELECT health_score, status, created_at
         FROM health_check_history
         WHERE instance_id = ? AND created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
         ORDER BY created_at DESC`,
        [instanceId, days]
      ) as any;

      return rows;
    } catch (error) {
      console.error('获取健康检查历史失败:', error);
      return [];
    }
  }

  /**
   * 获取健康检查历史（含 checks JSON）
   *
   * 返回 health_score, status, checks, issues, created_at
   * checks JSON 字符串已解析为对象
   *
   * @param instanceId - 实例 ID
   * @param days - 最近天数（默认 7，最大 90）
   */
  async getHealthCheckHistoryWithChecks(instanceId: number, days: number = 7): Promise<any> {
    const pool = this.getPool();
    if (!pool) {
      return [];
    }

    const safeDays = Math.min(Math.max(1, days), 90);

    try {
      const [rows] = await pool.execute(
        `SELECT health_score, status, checks, issues, created_at
         FROM health_check_history
         WHERE instance_id = ? AND created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
         ORDER BY created_at DESC`,
        [instanceId, safeDays]
      ) as any;

      return (rows as any[]).map((row: any) => ({
        ...row,
        checks: typeof row.checks === 'string' ? JSON.parse(row.checks) : row.checks,
        issues: row.issues ? (typeof row.issues === 'string' ? JSON.parse(row.issues) : row.issues) : null,
      }));
    } catch (error) {
      console.error('获取健康检查历史（含 checks）失败:', error);
      return [];
    }
  }

  /**
   * 获取最新一次健康检查的 checks
   *
   * @param instanceId - 实例 ID
   * @returns 最近一条 health_check_history 的 checks 数组
   */
  async getLatestHealthChecks(instanceId: number): Promise<any> {
    const pool = this.getPool();
    if (!pool) {
      return null;
    }

    try {
      const [rows] = await pool.execute(
        `SELECT checks, status, created_at
         FROM health_check_history
         WHERE instance_id = ?
         ORDER BY created_at DESC
         LIMIT 1`,
        [instanceId]
      ) as any;

      if (Array.isArray(rows) && rows.length > 0) {
        const row = rows[0];
        return {
          checks: typeof row.checks === 'string' ? JSON.parse(row.checks) : row.checks,
          status: row.status,
          created_at: row.created_at,
        };
      }
      return null;
    } catch (error) {
      console.error('获取最新健康检查失败:', error);
      return null;
    }
  }

  /**
   * 获取健康评分时间序列数据（趋势图用）
   *
   * 返回按时间 ASC 排列的健康评分历史
   *
   * @param instanceId - 实例 ID
   * @param days - 最近天数（默认 7，最大 90）
   */
  async getHealthScoreHistory(instanceId: number, days: number = 7): Promise<any[]> {
    const pool = this.getPool();
    if (!pool) {
      return [];
    }

    const safeDays = Math.min(Math.max(1, days), 90);

    try {
      const [rows] = await pool.execute(
        `SELECT health_score, status, dimensions, created_at
         FROM health_check_history
         WHERE instance_id = ? AND created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
         ORDER BY created_at ASC`,
        [instanceId, safeDays]
      ) as any;

      return (rows as any[]).map((row: any) => ({
        ...row,
        dimensions: row.dimensions
          ? (typeof row.dimensions === 'string' ? JSON.parse(row.dimensions) : row.dimensions)
          : null,
      }));
    } catch (error) {
      console.error('获取健康评分历史失败:', error);
      return [];
    }
  }
}

// 单例
export const instanceDatabaseService = new InstanceDatabaseService();
