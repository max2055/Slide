import mysql from 'mysql2/promise';
import { databaseService } from './database-service.js';
import { isManagedMysqlEndpoint } from './monitoring/hertzbeat/database-snapshots.js';
import { DATABASE_PASSWORD_TOO_LONG, isDatabasePasswordWithinLimit } from './monitoring/hertzbeat/app-profiles.js';
import { isDatabaseIdentityChanged, normalizeNullableDatabaseName } from './monitoring/hertzbeat/database-identity.js';
import { instanceRemovalService } from './resources/instance-removal-service.js';
import { instanceAccessLifecycle } from './resources/instance-access-lifecycle.js';
import { dbConnection, encryptData, decryptData, needsEncryptionMigration } from './db-connection';
import { assertCredentialUsable, CredentialRotationRequiredError } from './credential-rotation.js';
import { assertCreatableDatabaseType } from './adapters/capability-matrix.js';
import { authorizeDatabaseTarget } from './security/database-target-policy.js';
import { canFallbackToOracleJdbcBridge, ensureOracleClientReady, formatOracleConnectionError, initializeOracleClient, isOracleClientError, shouldUseOracleJdbcBridge, supportsOracleCallTimeout } from './oracle-client.js';
import { createOracleJdbcPool, isOracle11gThinUnsupportedError } from './oracle-jdbc-bridge.js';
import { withTimeout } from './promise-timeout.js';
import { buildUpdateSet, parseJsonColumn } from './db/query-helper.js';

export { isDatabaseIdentityChanged, normalizeDatabaseHostIdentity, normalizeDatabaseNameIdentity, normalizeDatabasePortIdentity, normalizeDatabaseTypeIdentity, normalizeNullableDatabaseName, type DatabaseIdentityFields } from './monitoring/hertzbeat/database-identity.js';

initializeOracleClient();

export interface DatabaseInstance {
  id: number; name: string; environment: 'development' | 'staging' | 'production' | 'testing';
  db_type: 'mysql' | 'postgresql' | 'oracle' | 'dameng' | 'mongodb' | 'redis' | 'elasticsearch';
  host: string; port: number; username: string; password_encrypted: string; database_name: string | null;
  connection_string: string | null; max_connections: number; connection_timeout_ms: number;
  status: 'active' | 'inactive' | 'error'; lifecycle_state?: 'available' | 'deleting' | 'deleted';
  removal_requested_at?: Date | null; removed_at?: Date | null; removal_reasons?: string[] | null;
  health_score: number; health_status: 'healthy' | 'warning' | 'critical' | 'unknown' | 'error';
  last_health_check_at: Date | null; tags: any; description: string | null; created_by: number | null; created_at: Date; updated_at: Date;
  hertzbeat_monitor_id?: number | null; hertzbeat_app?: string | null;
  hertzbeat_sync_status?: 'none' | 'creating' | 'synced' | 'remote_missing' | 'sync_failed';
  hertzbeat_owner_key?: string | null; hertzbeat_monitor_host?: string | null; hertzbeat_monitor_port?: number | null;
  hertzbeat_collection_interval?: number; hertzbeat_bound_at_ms?: number | null; hertzbeat_last_error?: string | null;
}
export interface DecryptedInstance extends Omit<DatabaseInstance, 'password_encrypted'> { password: string; }
export interface DatabaseConnectionTestConfig { db_type: string; host: string; port: number; username?: string | null; password?: string | null; database?: string; }
export interface AvailableInstanceIdentity { id: number; name: string; environment: string; }
interface PhysicalOccupant { id: number; name: string; lifecycle_state: 'available' | 'deleting' | 'deleted' | string; }

const DATABASE_AUTH_ERROR_CODES = new Set([
  'ER_ACCESS_DENIED_ERROR', 'ER_ACCESS_DENIED_NO_PASSWORD_ERROR', 'ER_ACCOUNT_HAS_BEEN_LOCKED',
  'ER_USER_ACCESS_DENIED_FOR_USER_ACCOUNT_BLOCKED_BY_PASSWORD_LOCK', '1045', '1698', '3118', '3955',
  '28P01', '28P02', '28000', '28001', 'ORA-01017', 'ORA-28000', 'ORA-28001', '-2501', '2501',
]);
const NON_AUTH_CODE_RE = /^(?:NJS-5\d{2}|ORA-(?:01045|0311[34]|03135|12\d{3})|DPI-10(?:10|80)|DB_TARGET_[A-Z0-9_]+|ER_DBACCESS_DENIED_ERROR|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE)$/i;
const NON_AUTH_LEADING_RE = /^(?:连接失败[：:]\s*)?(?:NJS-5\d{2}|ORA-(?:01045|0311[34]|03135|12\d{3})|DPI-10(?:10|80)|DB_TARGET_[A-Z0-9_]+|ER_DBACCESS_DENIED_ERROR|(?:connect\s+)?(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE))(?=$|[\s:：,.)\]])/i;
const NON_AUTH_MSG_RE = /\b(?:NJS-5\d{2}|ORA-(?:01045|0311[34]|03135|12\d{3})|DPI-10(?:10|80)|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE)\b/i;
const AUTH_MSG_RE = /access\s+denied\s+for\s+user[\s\S]*using\s+password|password\s+authentication\s+failed|authentication\s+failed|invalid\s+(?:credentials|username\/password|user(?:name)?\s*\/\s*password)|(?:ora-(?:01017|28000|28001)|28p0[12]|er_access_denied(?:_no_password)?_error|er_account_has_been_locked|er_user_access_denied_for_user_account_blocked_by_password_lock)|用户名或密码错误|认证失败|登录失败/i;
const NUM_AUTH_MSG_RE = /(?:^|[\[(]|(?:sqlstate|errno|error|err|code)\s*[:=#]?\s*)(?:2800[01]|3118|3955|1698|1045)(?=$|[\]):,\s])/i;

const NAME_ENVIRONMENT_CONFLICT = '该环境下实例名称已存在';
const IDENTITY_CONFLICT = '实例身份冲突，未保存重复目标';
const INSTANCE_SELECT_COLUMNS = `id, name, environment, db_type, host, port, username, password_encrypted, database_name, connection_string,
  max_connections, connection_timeout_ms, status, lifecycle_state, removal_requested_at, removed_at, removal_reasons,
  health_score, health_status, last_health_check_at, db_version, data_size_gb, hertzbeat_monitor_id, hertzbeat_app,
  hertzbeat_sync_status, hertzbeat_owner_key, hertzbeat_monitor_host, hertzbeat_monitor_port, hertzbeat_collection_interval,
  hertzbeat_bound_at_ms, hertzbeat_last_error, tags, description, created_by, created_at, updated_at`;

function normalizeErrorCode(value: unknown, field?: string): string {
  const code = String(value ?? '').trim().toUpperCase();
  if (!code) return '';
  if (field === 'errorNum' && /^\d+$/.test(code)) return Number(code) > 0 ? `ORA-${code.padStart(5, '0')}` : '';
  return ['1017', '24415', '28000', '28001'].includes(code) ? `ORA-${code.padStart(5, '0')}` : code;
}

function getConnErrorText(error: unknown) {
  if (error && typeof error === 'object') {
    const rec = error as Record<string, unknown>;
    const codes = (['code', 'errCode', 'errorNum', 'errno', 'sqlState'] as const).map(f => normalizeErrorCode(rec[f], f)).filter(Boolean);
    return { codes, message: typeof rec.message === 'string' ? rec.message : String(error) };
  }
  return { codes: [] as string[], message: String(error) };
}

const hasNonAuthCode = (codes: readonly string[], msg: string) =>
  codes.some(c => NON_AUTH_CODE_RE.test(c)) || NON_AUTH_LEADING_RE.test(msg.trim());
const isMissingUsernameError = (e: unknown) => {
  const { codes, message } = getConnErrorText(e);
  return codes.includes('ORA-24415') || (!hasNonAuthCode(codes, message) && /missing\s+or\s+null\s+username/i.test(message));
};
function isDatabaseAuthError(e: unknown): boolean {
  const { codes, message } = getConnErrorText(e);
  if (codes.some(c => DATABASE_AUTH_ERROR_CODES.has(c))) return true;
  if (hasNonAuthCode(codes, message)) return false;
  if (AUTH_MSG_RE.test(message) || /(?:^|[^\d])-2501(?:\D|$)/i.test(message)) return true;
  return !NON_AUTH_MSG_RE.test(message) && NUM_AUTH_MSG_RE.test(message);
}

const isBlank = (v: unknown) => typeof v !== 'string' || !v.trim();
const isDuplicateEntry = (e: unknown) => Boolean(e && typeof e === 'object' && ((e as any).code === 'ER_DUP_ENTRY' || (e as any).errno === 1062));
const physicalConflictError = (o: PhysicalOccupant) =>
  o.lifecycle_state === 'deleting' ? `该地址已被实例 "${o.name}" (ID: ${o.id}) 占用，该实例正在删除，不能重复纳管` : `该地址已被实例 "${o.name}" (ID: ${o.id}) 纳管，请勿重复添加`;

export function formatDatabaseConnectionError(error: unknown, dbType: string, hasUsername: boolean): string {
  if (dbType === 'oracle' && isOracleClientError(error)) return formatOracleConnectionError(error);
  if (isMissingUsernameError(error)) return hasUsername ? '用户名或密码错误' : '请输入用户名';
  if (isDatabaseAuthError(error)) return '用户名或密码错误';
  return dbType === 'oracle' ? formatOracleConnectionError(error) : getConnErrorText(error).message;
}

class InstanceDatabaseService {
  private readonly pendingDeferredCleanups = new Set<Promise<void>>();
  private trackDeferredCleanup(c: Promise<void>) {
    this.pendingDeferredCleanups.add(c);
    const done = () => { this.pendingDeferredCleanups.delete(c); };
    c.then(done, done);
  }
  getPendingDeferredCleanupCount() { return this.pendingDeferredCleanups.size; }
  async waitForDeferredCleanups() { while (this.pendingDeferredCleanups.size > 0) await Promise.allSettled([...this.pendingDeferredCleanups]); }
  private getPool(): mysql.Pool | null { return dbConnection.getPool(); }

  private async findNameEnvConflict(pool: Pick<mysql.Pool, 'execute'>, name: string, env: string, excludeId?: number): Promise<boolean> {
    const [rows] = await pool.execute(`SELECT id FROM database_instances WHERE name = ? AND environment = ?${excludeId != null ? ' AND id <> ?' : ''} LIMIT 1`,
      excludeId != null ? [name, env, excludeId] : [name, env]) as any;
    return Array.isArray(rows) && rows.length > 0;
  }

  private async findPhysicalOccupant(pool: Pick<mysql.Pool, 'execute'>, host: string, port: number, dbName: string | null | undefined, excludeId?: number): Promise<PhysicalOccupant | null> {
    const params: Array<string | number> = [host, Number(port), dbName || ''];
    if (excludeId != null) params.push(excludeId);
    const [rows] = await pool.execute(`SELECT id, name, lifecycle_state FROM database_instances WHERE host = ? AND port = ? AND IFNULL(database_name, '') = ? AND lifecycle_state <> 'deleted'${excludeId != null ? ' AND id <> ?' : ''} LIMIT 1`, params) as any;
    return Array.isArray(rows) && rows.length > 0 ? (rows[0] as PhysicalOccupant) : null;
  }

  private async mapIdentityConflict(pool: Pick<mysql.Pool, 'execute'>, error: unknown, target: {
    name?: string; environment?: string; host: string; port: number; databaseName: string | null | undefined; excludeId?: number; includeInstanceId: boolean;
  }): Promise<{ success: false; error: string; instanceId?: number } | null> {
    if (!isDuplicateEntry(error)) return null;
    const keyText = (error as { sqlMessage?: string; message?: string })?.sqlMessage || (error as { message?: string })?.message || '';
    try {
      if (keyText.includes('idx_name_environment') && !keyText.includes('uk_instance_physical_occupancy')) return { success: false, error: NAME_ENVIRONMENT_CONFLICT };
      const occ = await this.findPhysicalOccupant(pool, target.host, target.port, target.databaseName, target.excludeId);
      if (occ) return { success: false, error: physicalConflictError(occ), instanceId: target.includeInstanceId && occ.lifecycle_state !== 'deleting' ? Number(occ.id) : undefined };
      if (target.name != null && target.environment != null && await this.findNameEnvConflict(pool, target.name, target.environment, target.excludeId))
        return { success: false, error: NAME_ENVIRONMENT_CONFLICT };
    } catch (e) { console.error('解析实例身份冲突失败:', e); }
    return { success: false, error: IDENTITY_CONFLICT };
  }

  getAllInstances() { return this.listInstancesWhere("status = 'active' AND lifecycle_state = 'available'"); }
  getManagedInstances() { return this.listInstancesWhere("lifecycle_state <> 'deleted'"); }

  async listActiveInstanceIds(): Promise<number[]> {
    const pool = this.getPool();
    if (!pool) throw new Error('INSTANCE_ENUMERATION_UNAVAILABLE');
    try {
      const [rows] = await pool.execute(`SELECT id FROM database_instances WHERE status = 'active' AND lifecycle_state = 'available' ORDER BY id`) as any;
      return (Array.isArray(rows) ? rows : []).map((r: any) => Number(r.id)).filter((id: number) => Number.isSafeInteger(id) && id > 0);
    } catch (error) { throw new Error('INSTANCE_ENUMERATION_UNAVAILABLE', { cause: error }); }
  }

  private async listInstancesWhere(whereSql: string): Promise<DatabaseInstance[]> {
    const pool = this.getPool();
    if (!pool) throw new Error('INSTANCE_ENUMERATION_UNAVAILABLE');
    try {
      const [rows] = await pool.execute(`SELECT ${INSTANCE_SELECT_COLUMNS} FROM database_instances WHERE ${whereSql} ORDER BY name`) as any;
      return rows as DatabaseInstance[];
    } catch (error) { throw new Error('INSTANCE_ENUMERATION_UNAVAILABLE', { cause: error }); }
  }

  async getInstanceById(id: number): Promise<DatabaseInstance | null> {
    const pool = this.getPool();
    if (!pool) return null;
    try {
      const [rows] = await pool.execute(`SELECT ${INSTANCE_SELECT_COLUMNS} FROM database_instances WHERE id = ?`, [id]) as any;
      return Array.isArray(rows) && rows.length > 0 ? (rows[0] as DatabaseInstance) : null;
    } catch (error) { console.error('获取实例失败:', error); return null; }
  }

  async findInstanceIdByName(name: string): Promise<number | null> {
    const pool = this.getPool();
    if (!pool || !name.trim()) return null;
    try {
      const [rows] = await pool.execute('SELECT id FROM database_instances WHERE name = ? LIMIT 1', [name.trim()]) as any;
      return Array.isArray(rows) && rows.length > 0 ? Number(rows[0].id) : null;
    } catch (error) { console.error('解析实例名称失败:', error); return null; }
  }

  async listAvailableInstancesByNormalizedName(name: string): Promise<AvailableInstanceIdentity[]> {
    const norm = typeof name === 'string' ? name.trim() : '';
    if (!norm) return [];
    const pool = this.getPool();
    if (!pool) throw new Error('INSTANCE_ENUMERATION_UNAVAILABLE');
    try {
      const [rows] = await pool.execute(`SELECT id, name, environment FROM database_instances WHERE status = 'active' AND lifecycle_state = 'available' AND TRIM(name) = ? ORDER BY id`, [norm]) as any;
      return (Array.isArray(rows) ? rows : []).map((r: any) => ({ id: Number(r.id), name: String(r.name), environment: String(r.environment) })).filter((r: AvailableInstanceIdentity) => Number.isSafeInteger(r.id) && r.id > 0);
    } catch (error) { throw new Error('INSTANCE_ENUMERATION_UNAVAILABLE', { cause: error }); }
  }

  async getPublicConnectionMetadata(id: number): Promise<Pick<DatabaseInstance, 'id' | 'name' | 'db_type' | 'host' | 'port' | 'username' | 'database_name' | 'health_status' | 'environment'> | null> {
    const pool = this.getPool();
    if (!pool || !Number.isSafeInteger(id) || id <= 0) return null;
    try {
      const [rows] = await pool.execute('SELECT id, name, db_type, host, port, username, database_name, health_status, environment FROM database_instances WHERE id = ? LIMIT 1', [id]) as any;
      return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
    } catch (error) { console.error('获取实例公开连接元数据失败:', error); return null; }
  }

  private async decryptStoredPassword(id: number, instance: DatabaseInstance): Promise<string | null> {
    if (isBlank(instance.password_encrypted)) return '';
    try {
      const pwd = decryptData(instance.password_encrypted);
      assertCredentialUsable(pwd);
      if (needsEncryptionMigration(instance.password_encrypted)) {
        await this.getPool()?.execute('UPDATE database_instances SET password_encrypted = ? WHERE id = ? AND password_encrypted = ?', [encryptData(pwd), id, instance.password_encrypted]);
      }
      return pwd;
    } catch (error) {
      if (error instanceof CredentialRotationRequiredError) throw error;
      console.error('解密密码失败:', error);
      return null;
    }
  }

  async getInstancePassword(id: number): Promise<string | null> {
    await instanceAccessLifecycle.assertAvailable(id);
    const inst = await this.getInstanceById(id);
    return inst ? this.decryptStoredPassword(id, inst) : null;
  }

  async getInstanceWithDecryptedPassword(id: number): Promise<DecryptedInstance | null> {
    await instanceAccessLifecycle.assertAvailable(id);
    const inst = await this.getInstanceById(id);
    if (!inst) return null;
    const pwd = await this.decryptStoredPassword(id, inst);
    if (pwd === null) return null;
    const { password_encrypted: _ignored, ...rest } = inst;
    return { ...rest, password: pwd } as DecryptedInstance;
  }

  async createInstance(data: {
    name: string; environment: string; db_type: string; host: string; port: number; username: string; password?: string | null;
    database_name?: string | null; max_connections?: number; connection_timeout_ms?: number; description?: string; tags?: any; created_by?: number;
  }, executor?: Pick<mysql.Pool, 'execute'>): Promise<{ success: boolean; instanceId?: number; error?: string }> {
    const pool = executor ?? this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' };
    try {
      const target = await authorizeDatabaseTarget({ host: data.host, port: Number(data.port), dbType: data.db_type });
      if (!executor && data.db_type === 'mysql' && await isManagedMysqlEndpoint(target.address, target.port)) return { success: false, error: 'MANAGED_MONITOR_TARGET_CONFLICT' };
      assertCreatableDatabaseType(data.db_type);
      const dbName = normalizeNullableDatabaseName(data.database_name);
      if (await this.findNameEnvConflict(pool, data.name, data.environment)) return { success: false, error: NAME_ENVIRONMENT_CONFLICT };
      const occ = await this.findPhysicalOccupant(pool, data.host, data.port, dbName);
      if (occ) return { success: false, error: physicalConflictError(occ), instanceId: occ.lifecycle_state === 'deleting' ? undefined : Number(occ.id) };
      const rawPwd = typeof data.password === 'string' ? data.password : '';
      if (rawPwd.trim().length > 0 && !isDatabasePasswordWithinLimit(rawPwd)) return { success: false, error: DATABASE_PASSWORD_TOO_LONG };
      const [result] = await pool.execute(
        `INSERT INTO database_instances (name, environment, db_type, host, port, username, password_encrypted, health_score, health_status, database_name, max_connections, connection_timeout_ms, tags, description, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [data.name, data.environment, data.db_type, data.host, data.port, data.username, rawPwd.trim() ? encryptData(rawPwd) : '', 0, 'unknown', dbName, data.max_connections || 100, data.connection_timeout_ms || 30000, data.tags ? JSON.stringify(data.tags) : null, data.description || null, data.created_by || null],
      ) as any;
      return { success: true, instanceId: result.insertId };
    } catch (error: unknown) {
      const conflict = await this.mapIdentityConflict(pool, error, { name: data.name, environment: data.environment, host: data.host, port: Number(data.port), databaseName: normalizeNullableDatabaseName(data.database_name), includeInstanceId: true });
      if (conflict) return conflict;
      console.error('创建实例失败:', error);
      return { success: false, error: error instanceof Error ? error.message : '创建实例失败' };
    }
  }

  async updateInstance(id: number, data: {
    name?: string; host?: string; port?: number; username?: string; password?: string | null; database_name?: string | null;
    max_connections?: number; connection_timeout_ms?: number; description?: string; tags?: any; environment?: string; db_type?: string;
  }, executor?: Pick<mysql.Pool, 'execute'>): Promise<{ success: boolean; error?: string }> {
    const pool = executor ?? this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' };
    let identity: { name: string; environment: string; host: string; port: number; databaseName: string | null } | null = null;
    try {
      let current: DatabaseInstance | null;
      if (executor) {
        const [rows] = await executor.execute("SELECT * FROM database_instances WHERE id = ? AND lifecycle_state = 'available' FOR UPDATE", [id]) as any;
        current = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
      } else { await instanceAccessLifecycle.assertAvailable(id); current = await this.getInstanceById(id); }
      if (!current) return { success: false, error: '实例不存在' };
      if (isDatabaseIdentityChanged(current, data) && ((current.hertzbeat_sync_status !== undefined && current.hertzbeat_sync_status !== 'none')
        || (!executor && current.db_type === 'mysql' && await isManagedMysqlEndpoint(current.host, Number(current.port)))))
        return { success: false, error: 'MANAGED_MONITOR_IDENTITY_LOCKED' };
      const curDb = normalizeNullableDatabaseName(current.database_name);
      const nextHost = data.host !== undefined && isDatabaseIdentityChanged(current, { host: data.host }) ? (data.host ?? current.host) : current.host;
      const nextPort = data.port !== undefined && isDatabaseIdentityChanged(current, { port: data.port }) ? Number(data.port ?? current.port) : Number(current.port);
      const nextDbType = data.db_type !== undefined && isDatabaseIdentityChanged(current, { db_type: data.db_type }) ? (data.db_type ?? current.db_type) : current.db_type;
      const nextDbName = data.database_name !== undefined && isDatabaseIdentityChanged(current, { database_name: data.database_name }) ? normalizeNullableDatabaseName(data.database_name) : curDb;
      identity = { name: data.name ?? current.name, environment: data.environment ?? current.environment, host: nextHost, port: nextPort, databaseName: nextDbName };
      await authorizeDatabaseTarget({ host: nextHost, port: nextPort, dbType: nextDbType });
      if (data.db_type !== undefined) assertCreatableDatabaseType(nextDbType);
      if ((data.name !== undefined || data.environment !== undefined) && await this.findNameEnvConflict(pool, identity.name, identity.environment, id))
        return { success: false, error: NAME_ENVIRONMENT_CONFLICT };
      if (data.host !== undefined || data.port !== undefined || data.database_name !== undefined) {
        const occ = await this.findPhysicalOccupant(pool, nextHost, nextPort, nextDbName, id);
        if (occ) return { success: false, error: physicalConflictError(occ) };
      }
      const { sets: updates, values } = buildUpdateSet({
        name: data.name, host: data.host !== undefined ? nextHost : undefined, port: data.port !== undefined ? nextPort : undefined,
        username: data.username, database_name: data.database_name !== undefined ? nextDbName : undefined, max_connections: data.max_connections,
        connection_timeout_ms: data.connection_timeout_ms, description: data.description, tags: data.tags, environment: data.environment,
        db_type: data.db_type !== undefined ? nextDbType : undefined,
      }, [['name', 'name'], ['host', 'host'], ['port', 'port'], ['username', 'username'], ['database_name', 'database_name'], ['max_connections', 'max_connections'],
        ['connection_timeout_ms', 'connection_timeout_ms'], ['description', 'description'], ['tags', 'tags', (v: unknown) => JSON.stringify(v)], ['environment', 'environment'], ['db_type', 'db_type']]);
      if (typeof data.password === 'string' && data.password.trim().length > 0) {
        if (!isDatabasePasswordWithinLimit(data.password)) return { success: false, error: DATABASE_PASSWORD_TOO_LONG };
        updates.push('password_encrypted = ?'); values.push(encryptData(data.password));
      }
      if (!updates.length) return { success: true };
      const [res] = await pool.execute(`UPDATE database_instances SET ${updates.join(', ')} WHERE id = ? AND lifecycle_state = 'available'`, [...values, id]) as any;
      return res.affectedRows === 0 ? { success: false, error: '实例不存在' } : { success: true };
    } catch (error: unknown) {
      if (isDuplicateEntry(error)) {
        if (!identity) return { success: false, error: IDENTITY_CONFLICT };
        const conflict = await this.mapIdentityConflict(pool, error, { ...identity, excludeId: id, includeInstanceId: false });
        if (conflict) return { success: false, error: conflict.error };
      }
      console.error('更新实例失败:', error);
      return { success: false, error: error instanceof Error ? error.message : '更新实例失败' };
    }
  }

  async markInstanceActive(id: number): Promise<void> {
    await instanceAccessLifecycle.assertAvailable(id);
    await this.getInstancePassword(id);
    await this.getPool()?.execute("UPDATE database_instances SET status = 'active', health_status = 'unknown', updated_at = NOW() WHERE id = ? AND lifecycle_state = 'available'", [id]);
  }

  async testConnection(config: DatabaseConnectionTestConfig, instanceId?: number): Promise<{ success: boolean; message: string }> {
    return instanceId === undefined ? this.performConnectionTest(config) : this.withConnectionTestLifecycle(instanceId, () => this.performConnectionTest(config, instanceId));
  }

  async testRegisteredConnection(instanceId: number, pwd: string): Promise<{ success: boolean; message: string } | null> {
    const inst = await this.getPublicConnectionMetadata(instanceId);
    if (!inst) return null;
    return this.withConnectionTestLifecycle(instanceId, () => this.performConnectionTest({
      db_type: inst.db_type, host: inst.host, port: inst.port, username: inst.username, database: inst.database_name ?? undefined, password: pwd,
    }, instanceId, inst.db_type === 'mysql' && inst.host.trim().toLowerCase() === 'localhost'));
  }

  private withConnectionTestLifecycle<T>(instanceId: number, perform: () => Promise<T>): Promise<T> {
    return instanceAccessLifecycle.track(instanceId, async () => {
      await instanceAccessLifecycle.assertAvailable(instanceId);
      const res = await perform();
      await instanceAccessLifecycle.assertAvailable(instanceId);
      return res;
    });
  }

  private async performConnectionTest(config: DatabaseConnectionTestConfig, instanceId?: number, allowManagedLoopback = false): Promise<{ success: boolean; message: string }> {
    assertCreatableDatabaseType(config.db_type);
    const onDemandDirect = databaseService.isOnDemandMode();
    try { assertCredentialUsable(config.password); } catch (e) { if (e instanceof CredentialRotationRequiredError) return { success: false, message: e.message }; throw e; }
    if (isBlank(config.username)) return { success: false, message: '请输入用户名' };
    if (isBlank(config.password)) return { success: false, message: '请输入密码' };

    const cleanups: Array<() => Promise<void>> = [];
    const own = (close: () => Promise<void>) => { const fn = instanceId === undefined ? close : instanceAccessLifecycle.ownTemporary(instanceId, close); cleanups.unshift(fn); return fn; };
    const guard = <T extends object>(driver: T): T => instanceId === undefined ? driver : instanceAccessLifecycle.guardDriver(instanceId, driver);
    try {
      if (instanceId !== undefined) await instanceAccessLifecycle.assertAvailable(instanceId);
      const target = await authorizeDatabaseTarget({ host: config.host, port: config.port, dbType: config.db_type }, { allowManagedLoopback });
      if (instanceId !== undefined) await instanceAccessLifecycle.assertAvailable(instanceId);
      const pinnedHost = target.address;

      if (config.db_type === 'mysql') {
        if (!onDemandDirect && await isManagedMysqlEndpoint(pinnedHost, config.port)) return { success: false, message: '该实例的试采由监控服务执行。' };
        const pool = guard(mysql.createPool({ host: pinnedHost, port: config.port, user: config.username!, password: config.password!, database: config.database || undefined, connectionLimit: 1, waitForConnections: true, connectTimeout: 5000 }));
        own(() => pool.end());
        const conn = await pool.getConnection();
        try { await conn.ping(); } finally { conn.release(); }
        return { success: true, message: `连接成功：${config.host}:${config.port}` };
      }

      if (config.db_type === 'postgresql') {
        const { Client } = await import('pg');
        const client = guard(new Client({ host: pinnedHost, port: config.port, user: config.username!, password: config.password!, database: config.database || 'postgres', connectionTimeoutMillis: 5000 }));
        own(() => client.end());
        await client.connect(); await client.query('SELECT 1');
        return { success: true, message: `连接成功：${config.host}:${config.port}` };
      }

      if (config.db_type === 'oracle') {
        ensureOracleClientReady();
        const oracledb = (await import('oracledb')).default;
        const connectString = `(DESCRIPTION=(CONNECT_TIMEOUT=10)(TRANSPORT_CONNECT_TIMEOUT=5)(ADDRESS=(PROTOCOL=TCP)(HOST=${pinnedHost})(PORT=${config.port}))(CONNECT_DATA=(SERVICE_NAME=${config.database?.trim() || 'ORCL'})))`;
        type TestConn = { callTimeout?: number; execute: (sql: string) => Promise<unknown>; close: () => Promise<void>; breakExecution?: () => Promise<void>; break?: () => Promise<void> };
        type TestPool = { isJdbcBridgePool?: boolean; getConnection: () => Promise<TestConn>; close: (drainTime?: number) => Promise<void> };
        const user = config.username!, secret = config.password!;
        let testPool: TestPool = shouldUseOracleJdbcBridge()
          ? guard(createOracleJdbcPool({ user, password: secret, connectString, connectTimeoutMs: 10_000 }))
          : guard(await oracledb.createPool({ user, password: secret, connectString, poolMin: 0, poolMax: 1, poolTimeout: 10 }));
        let connection: TestConn | undefined, probeSettled = true, probeFinished: Promise<void> = Promise.resolve(), connClosed = false, poolClosed = false;
        const closeOracle = own(async () => {
          if (!probeSettled) await probeFinished;
          let closeErr: unknown;
          if (connection && !connClosed) { try { await connection.close(); connClosed = true; } catch (e) { closeErr = e; } }
          if (!poolClosed) { try { await testPool.close(0); poolClosed = true; } catch (e) { closeErr ??= e; } }
          if (closeErr !== undefined) throw closeErr;
        });
        try { connection = await testPool.getConnection(); }
        catch (err) {
          if (!testPool.isJdbcBridgePool && isOracle11gThinUnsupportedError(err) && canFallbackToOracleJdbcBridge()) {
            await testPool.close(0).catch(() => undefined);
            testPool = guard(createOracleJdbcPool({ user, password: secret, connectString, connectTimeoutMs: 10_000 }));
            connection = await testPool.getConnection();
          } else throw err;
        }
        if (testPool.isJdbcBridgePool || supportsOracleCallTimeout(oracledb)) {
          connection.callTimeout = 5_000;
          await connection.execute('SELECT 1 FROM DUAL');
        } else {
          const probe = connection.execute('SELECT 1 FROM DUAL');
          probeSettled = false;
          probeFinished = probe.then(() => { probeSettled = true; }, () => { probeSettled = true; });
          try { await withTimeout(probe, 5_000, 'Oracle connection probe timed out'); }
          catch (error) {
            if (error instanceof Error && error.message === 'Oracle connection probe timed out') {
              const breakFn = connection.breakExecution ?? connection.break;
              let breakFailed = !breakFn;
              const breakDone = breakFn ? Promise.resolve().then(() => breakFn.call(connection)).then(() => undefined, () => { breakFailed = true; }) : Promise.resolve();
              const idx = cleanups.indexOf(closeOracle); if (idx >= 0) cleanups.splice(idx, 1);
              const runCleanup = async () => { try { await closeOracle(); } catch { /* deferred */ } };
              const tracked = instanceId === undefined ? runCleanup() : instanceAccessLifecycle.track(instanceId, runCleanup);
              this.trackDeferredCleanup(tracked);
              let graceTimer: ReturnType<typeof setTimeout> | undefined;
              try {
                await Promise.race([
                  tracked,
                  breakDone.then(() => breakFailed && !probeSettled ? undefined : new Promise<void>(() => undefined)),
                  new Promise<void>(r => { graceTimer = setTimeout(r, 2_000); graceTimer.unref?.(); }),
                ]);
              } finally { if (graceTimer) clearTimeout(graceTimer); }
            }
            throw error;
          }
        }
        return { success: true, message: `连接成功：${config.host}:${config.port}` };
      }

      if (config.db_type === 'dameng') {
        const dmdb = (await import('dmdb')).default;
        if (instanceId !== undefined) await instanceAccessLifecycle.assertAvailable(instanceId);
        const nativeConn = await withTimeout(dmdb.getConnection({
          user: config.username!, password: config.password!, connectString: `${pinnedHost}:${config.port}`,
          schema: config.database || undefined, connectTimeout: 5000, socketTimeout: 5_000, loginEncrypt: false,
        }), 10_000, 'Dameng connection timed out', late => {
          const close = () => late.close();
          void (instanceId === undefined ? close() : instanceAccessLifecycle.track(instanceId, instanceAccessLifecycle.ownTemporary(instanceId, close))).catch(() => undefined);
        });
        const connection = guard(nativeConn);
        own(() => connection.close());
        await withTimeout(connection.execute('SELECT 1 FROM DUAL'), 5_000, 'Dameng connection probe timed out');
        return { success: true, message: `连接成功：${config.host}:${config.port}` };
      }

      return { success: false, message: `暂不支持 ${config.db_type} 数据库的测试连接` };
    } catch (error: unknown) {
      return { success: false, message: `连接失败：${formatDatabaseConnectionError(error, config.db_type, !isBlank(config.username))}` };
    } finally {
      let failed = false;
      for (const close of cleanups) { try { await close(); } catch { failed = true; } }
      if (failed) throw new Error('TEMPORARY_CONNECTION_CLEANUP_PENDING');
    }
  }

  deleteInstance(id: number) { return instanceRemovalService.remove(id); }

  async recordDetectedVersion(id: number, version: string | null, engine: string): Promise<void> {
    const pool = this.getPool(), value = version?.trim();
    if (!pool) return;
    try {
      if (!value || value.length > 64) {
        if (version === null && (engine === 'oracle' || engine === 'dameng'))
          await pool.execute("UPDATE database_instances SET db_version = NULL WHERE id = ? AND db_type = ? AND lifecycle_state = 'available' AND db_version IS NOT NULL", [id, engine]);
        return;
      }
      await pool.execute("UPDATE database_instances SET db_version = ? WHERE id = ? AND db_type = ? AND lifecycle_state = 'available' AND (db_version IS NULL OR db_version <> ?)", [value, id, engine, value]);
    } catch (error) { console.warn('记录数据库版本失败:', error); }
  }

  async getLatestHealthChecks(instanceId: number): Promise<any> {
    const pool = this.getPool();
    if (!pool) return null;
    try {
      const [rows] = await pool.execute('SELECT checks, status, created_at FROM health_check_history WHERE instance_id = ? ORDER BY created_at DESC LIMIT 1', [instanceId]) as any;
      if (!Array.isArray(rows) || !rows.length) return null;
      const row = rows[0];
      return { checks: typeof row.checks === 'string' ? JSON.parse(row.checks) : row.checks, status: row.status, created_at: row.created_at };
    } catch (error) { console.error('获取最新健康检查失败:', error); return null; }
  }

  async getHealthScoreHistory(instanceId: number, days = 7): Promise<any[]> {
    const pool = this.getPool();
    if (!pool) return [];
    try {
      const [rows] = await pool.execute('SELECT health_score, status, dimensions, created_at FROM health_check_history WHERE instance_id = ? AND created_at >= DATE_SUB(NOW(), INTERVAL ? DAY) ORDER BY created_at ASC',
        [instanceId, Math.min(Math.max(1, days), 90)]) as any;
      return (rows as any[]).map(row => ({ ...row, dimensions: parseJsonColumn(row.dimensions, null) }));
    } catch (error) { console.error('获取健康评分历史失败:', error); return []; }
  }
}

export const instanceDatabaseService = new InstanceDatabaseService();
