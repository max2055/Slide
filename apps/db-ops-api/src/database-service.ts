import { isManagedMysqlEndpoint } from './monitoring/hertzbeat/database-snapshots.js';
import { instanceAccessLifecycle, cleanupDeadline } from './resources/instance-access-lifecycle.js';
/**
 * 数据库服务模块 - 真实的数据库连接和数据采集
 */
import mysql, { RowDataPacket } from 'mysql2/promise';
import { Client as PgClient } from 'pg';
import oracledb from 'oracledb';
import dmdb from 'dmdb';
import { calculateDimensionScores } from './scoring-service.js';
import { scoringConfigService } from './scoring-config-service.js';
import { withTimeout } from './promise-timeout.js';
import { authorizeDatabaseTarget } from './security/database-target-policy.js';
import { classifySql, stripPostgresTrailingTerminator } from './sql-validator.js';
import {
  canFallbackToOracleJdbcBridge,
  ensureOracleClientReady,
  formatOracleConnectionError,
  initializeOracleClient,
  shouldUseOracleJdbcBridge,
} from './oracle-client.js';
import {
  createOracleJdbcPool,
  isOracle11gThinUnsupportedError,
  shutdownOracleJdbcBridge,
} from './oracle-jdbc-bridge.js';
import { getDamengServerVersion, observeDamengServerVersions } from './dameng-server-version.js';
import { withInstanceExecutionLock } from './instance-execution-lock.js';

initializeOracleClient();

const EXPLAIN_TIMEOUT_MS = 15_000;

export interface DatabaseConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  database?: string;
  db_type?: string;  // 数据库类型
}

export interface DatabaseConnection {
  id: number;
  name: string;
  config: DatabaseConfig;
  pool: mysql.Pool | null;
  pgClient: PgClient | null;  // PostgreSQL 客户端
  oracleConnection: oracledb.Connection | null;  // Oracle 连接 (persistent from pool)
  oraclePool: oracledb.Pool | null;  // Oracle 连接池
  dmConnection: dmdb.Connection | null;  // 达梦数据库连接
  damengServerVersion?: string;
  damengHandshakeAddress?: string;
  connected: boolean;
  db_type: string;  // 数据库类型
  collectorDeltaCounters?: Record<string, { value: number; timestamp: number }>;
}

export type QueryReadIssue = 'not-connected' | 'source-unavailable' | 'source-forbidden' | 'read-failed';

function classifyQuerySourceIssue(error: unknown): QueryReadIssue {
  const failure = error as { code?: unknown; errorNum?: number } | null;
  const code = typeof failure?.code === 'string' ? failure.code : undefined;
  if (code === 'ER_TABLEACCESS_DENIED_ERROR' || code === 'ER_DBACCESS_DENIED_ERROR' ||
      code === 'ER_COLUMNACCESS_DENIED_ERROR' || code === '42501' || failure?.errorNum === 1031) return 'source-forbidden';
  if (code === 'ER_NO_SUCH_TABLE' || code === '42P01' || code === '55000' || failure?.errorNum === 942) return 'source-unavailable';
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'PROTOCOL_CONNECTION_LOST' ||
      code === 'EHOSTUNREACH' || code?.startsWith('08')) return 'not-connected';
  return 'read-failed';
}

const qanConnectionErrors = new Set([
  'ORA-00028', 'ORA-01012', 'ORA-03113', 'ORA-03114', 'ORA-03135', 'ORA-12170',
  'NJS-003', 'NJS-500', 'NJS-501', 'NJS-510', 'NJS-511', 'NJS-518', 'DPI-1010', 'DPI-1080',
  'ETIMEDOUT', 'EPIPE', 'ENOTFOUND',
]);

function classifyQanReadError(error: unknown): QueryReadIssue {
  const driver = error as { errCode?: number; code?: string; errorNum?: number } | null;
  let code = driver?.code;
  if (!code && typeof driver?.errorNum === 'number') code = `ORA-${String(driver.errorNum).padStart(5, '0')}`;
  if (!code && error instanceof Error) code = error.message.match(/^(ORA-\d{5}|NJS-\d{3}|DPI-\d{4})\b/)?.[1];
  if (driver?.errCode === -5504 || driver?.errCode === -551 || code === 'ORA-01031') return 'source-forbidden';
  if (driver?.errCode === -2106 || driver?.errCode === 6001 || driver?.errCode === 6060 ||
      code === 'ORA-00942' || qanConnectionErrors.has(code) || /^ORA-125\d{2}$/.test(code ?? '')) return 'source-unavailable';
  const issue = classifyQuerySourceIssue(error);
  // The driver was reached. A lost connection is a source failure on this read.
  return issue === 'not-connected' ? 'source-unavailable' : issue;
}

export interface RealtimeMetrics {
  cpu_usage: number;
  memory_usage: number | null;
  disk_usage: number;
  connections: number;
  max_connections?: number;
  qps: number;
  tps: number;
  active_transactions: number;
  slow_queries: number;
  db_type?: string;  // 数据库类型
  // MySQL 特有指标
  innodb_buffer_pool_hit_rate?: number;  // InnoDB 缓冲池命中率
  innodb_row_lock_time_avg?: number;     // 行锁等待平均时间 (ms)
  innodb_deadlocks?: number;              // 死锁数量
  tmp_table_on_disk?: number;             // 磁盘临时表数量
  thread_cache_hit_rate?: number;         // 线程缓存命中率
  replication_lag?: number;               // 复制延迟 (秒)
  replication_status?: 'running' | 'stopped' | 'error';  // 复制状态
  uptime_seconds?: number;                // 运行时间
  version?: string;                       // 数据库版本
  // PostgreSQL 特有指标
  cache_hit_rate?: number;                // 缓存命中率
  xact_commit?: number;                   // 事务提交数
  xact_rollback?: number;                 // 事务回滚数
  tup_returned?: number;                  // 返回行数
  tup_fetched?: number;                   // 抓取行数
  tup_inserted?: number;                  // 插入行数
  tup_updated?: number;                   // 更新行数
  tup_deleted?: number;                   // 删除行数
  blk_read?: number;                      // 磁盘读取块数
  blk_hit?: number;                       // 缓存命中块数
  temp_files?: number;                    // 临时文件数量
  deadlock_count?: number;                // 死锁数量
  lock_wait_count?: number;               // 锁等待数量
  // Oracle 特有指标
  pga_cache_hit_rate?: number;            // PGA 缓存命中率
  library_cache_hit_rate?: number;        // 库缓存命中率
  shared_pool_hit_rate?: number;          // 共享池命中率
  enqueue_deadlocks?: number;             // 队列死锁数量
  tablespace_usage_percent?: number;      // 表空间使用率
  active_sessions?: number;               // 活动会话数
  sga_size_mb?: number;                   // SGA 大小 (MB)
  pga_size_mb?: number;                   // PGA 大小 (MB)
  // 达梦特有指标
  dm_buffer_hit_rate?: number;            // 缓冲池命中率
  dm_lock_wait?: number;                  // 锁等待数量
  dm_deadlock_count?: number;             // 死锁数量
  dm_paged_memory_usage?: number;         // 页内存使用
  dm_os_memory_usage?: number;            // 操作系统内存使用
  // MySQL 扩增指标
  table_open_cache_hit_rate?: number;
  buffer_pool_hit_rate?: number;
  cache_hit_ratio?: number;
  handler_read_rnd_next?: number;
  handler_read_rnd_next_rate?: number;
  key_blocks_usage?: number;
  open_files?: number;
  aborted_connects?: number;
  aborted_connects_rate?: number;
  // PostgreSQL 扩增指标
  idx_scan_ratio?: number;
  dead_tuples?: number;
  connections_used?: number;
  connections_max?: number;
  vacuum_count?: number;
  autovacuum_count?: number;
  replication_lag_seconds?: number;
  // 通用
  data_size_gb?: number;
  is_estimated?: boolean;
  // 累计值（用于 delta 计算）
  queries_total?: number;
  commits_total?: number;
  rollbacks_total?: number;
  [key: string]: any;
}

export interface SlowQuery {
  id: string;
  sql_text: string;
  avg_time_ms: number;
  max_time_ms: number | null;
  /** Missing source extrema are unknown, never inferred from averages. */
  min_time_ms?: number | null;
  total_time_ms?: number;
  execution_count: number;
  first_seen: string | null;
  last_seen: string | null;
}

export interface HealthCheckResult {
  health_score: number;
  status: 'healthy' | 'warning' | 'critical' | 'unknown';
  checks: { name: string; status: string; score: number; message?: string }[];
  db_version?: string | null;
  data_size_gb?: number | null;
  dimensions?: Record<string, number>;
}

class DatabaseService {
  private connections: Map<number, DatabaseConnection> = new Map();
  private closing = new Map<number, Promise<void>>();
  private driverCloses = new WeakMap<object, Promise<void>>();
  private opening = new Map<number, Promise<boolean>>();
  private readonly explainQueues = new Map<number, Promise<void>>();
  private instanceConfigLoader: ((id: number) => Promise<{ name: string; config: DatabaseConfig } | null>) | null = null;
  private pendingRegisteredConnections = new Map<number, Promise<boolean>>();
  private persistentConnectionsDisabled = false;
  private onDemandMode = false;
  private activeLeases = new Map<number, number>();
  private leaseDrains = new Map<number, Promise<void>>();

  disablePersistentConnections(): void {
    this.persistentConnectionsDisabled = true;
    this.onDemandMode = false;
    this.instanceConfigLoader = null;
  }

  enableOnDemandConnections(
    loader: (id: number) => Promise<{ name: string; config: DatabaseConfig } | null>,
  ): void {
    this.persistentConnectionsDisabled = false;
    this.onDemandMode = true;
    this.instanceConfigLoader = loader;
  }

  isOnDemandMode(): boolean {
    return this.onDemandMode;
  }

  isPersistentConnectionsDisabled(): boolean {
    return this.persistentConnectionsDisabled;
  }

  setInstanceConfigLoader(
    loader: ((id: number) => Promise<{ name: string; config: DatabaseConfig } | null>) | null,
  ): void {
    this.instanceConfigLoader = loader;
  }

  /**
   * Shared on-demand connection scope:
   * - In on-demand mode: opens a connection only when leased, reuses it across
   *   nested/concurrent leases on the same instance, and closes it immediately
   *   when the last active lease releases (zero idle persistent pools).
   * - In legacy/unit-test mode (onDemandMode === false): uses any registered or
   *   mocked connection without tearing it down on release.
   */
  async withConnection<T>(
    id: number,
    fn: (conn: DatabaseConnection) => Promise<T>,
    options?: { signal?: AbortSignal; destroyOnError?: boolean },
  ): Promise<T | null> {
    if (options?.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (this.persistentConnectionsDisabled) return null;
    try { await instanceAccessLifecycle.assertAvailable(id); } catch { return null; }

    if (!this.onDemandMode) {
      let conn = this.getConnection(id);
      if (!conn || !conn.connected) {
        const alive = await this.ensureConnectionAlive(id);
        if (!alive) return null;
        conn = this.getConnection(id);
        if (!conn) return null;
      }
      return fn(conn);
    }

    const draining = this.leaseDrains.get(id);
    if (draining) await draining.catch(() => undefined);
    if (options?.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    this.activeLeases.set(id, (this.activeLeases.get(id) ?? 0) + 1);
    let dirty = false;
    try {
      const alive = await this.ensureConnectionAlive(id);
      if (!alive) return null;
      const conn = this.getConnection(id);
      if (!conn) return null;
      try {
        return await fn(conn);
      } catch (error) {
        if (options?.destroyOnError || options?.signal?.aborted) dirty = true;
        throw error;
      }
    } finally {
      const remaining = (this.activeLeases.get(id) ?? 1) - 1;
      if (remaining <= 0) {
        this.activeLeases.delete(id);
        const drain = this.removeConnection(id).catch(() => undefined);
        this.leaseDrains.set(id, drain);
        try {
          await drain;
        } finally {
          if (this.leaseDrains.get(id) === drain) this.leaseDrains.delete(id);
        }
      } else {
        this.activeLeases.set(id, remaining);
        if (dirty) {
          const current = this.connections.get(id);
          if (current) current.connected = false;
        }
      }
    }
  }

  private async ensureRegisteredConnection(id: number): Promise<boolean> {
    if (this.connections.has(id)) return true;
    if (!this.instanceConfigLoader) return false;
    try { await instanceAccessLifecycle.assertAvailable(id); } catch { return false; }
    const existing = this.pendingRegisteredConnections.get(id);
    if (existing) return existing;
    const task = (async () => {
      try {
        const loaded = await this.instanceConfigLoader?.(id);
        if (!loaded) return false;
        return await this.addConnection(id, loaded.name, loaded.config);
      } catch {
        return false;
      }
    })();
    this.pendingRegisteredConnections.set(id, task);
    try {
      return await task;
    } finally {
      if (this.pendingRegisteredConnections.get(id) === task) {
        this.pendingRegisteredConnections.delete(id);
      }
    }
  }

  private validateExplainSql(sql: string, dbType: string): string | null {
    const classification = classifySql(sql, dbType);
    if (classification.commandType !== 'read' || classification.reasonCode !== 'READ_ONLY') return null;
    if (dbType === 'postgresql') {
      const stripped = stripPostgresTrailingTerminator(sql);
      if (stripped.multiple) return null;
      return stripped.sql;
    }
    return sql.trim().replace(/;+\s*$/, '');
  }

  private async serializeExplain<T>(instanceId: number, action: () => Promise<T>): Promise<T> {
    const previous = this.explainQueues.get(instanceId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const queued = previous.catch(() => undefined).then(() => gate);
    this.explainQueues.set(instanceId, queued);
    await previous.catch(() => undefined);
    try {
      return await action();
    } finally {
      release();
      if (this.explainQueues.get(instanceId) === queued) this.explainQueues.delete(instanceId);
    }
  }

  /**
   * 添加数据库连接
   */
  async addConnection(id: number, name: string, config: DatabaseConfig): Promise<boolean> {
    const previous = this.opening.get(id) ?? Promise.resolve(false);
    const pending = instanceAccessLifecycle.track(id, async () => {
      await previous.catch(() => false);
      try {
        await instanceAccessLifecycle.assertAvailable(id);
        await this.removeConnection(id);
      } catch { return false; }
      return this.openConnection(id, name, config);
    });
    this.opening.set(id, pending);
    try { return await pending; } finally { if (this.opening.get(id) === pending) this.opening.delete(id); }
  }

  private async openConnection(
    id: number,
    name: string,
    config: DatabaseConfig
  ): Promise<boolean> {
    if (this.persistentConnectionsDisabled) return false;
    const dbType = config.db_type || 'mysql';
    let candidate: Partial<DatabaseConnection> | undefined;
    try {
      const target = await authorizeDatabaseTarget(
        { host: config.host, port: config.port, dbType },
        { allowManagedLoopback: true, allowManagedPort: true },
      );
      if (!this.onDemandMode && dbType === 'mysql' && await isManagedMysqlEndpoint(target.address, target.port)) return false;
      await instanceAccessLifecycle.assertAvailable(id);
      const connectionConfig = { ...config, host: target.address };
      if (dbType === 'postgresql') {
        // PostgreSQL 连接
        const pgClient = instanceAccessLifecycle.guardDriver(id, new PgClient({
          host: connectionConfig.host,
          port: config.port,
          user: config.user,
          password: config.password,
          database: config.database || 'postgres',
          connectionTimeoutMillis: 5000,
        }));
        candidate = { pgClient };

        await pgClient.connect();
        await pgClient.query('SELECT 1');

        await instanceAccessLifecycle.assertAvailable(id);
        this.connections.set(id, {
          id,
          name,
          config,
          pool: null,
          pgClient,
          oracleConnection: null,
          oraclePool: null,
          dmConnection: null,
          connected: true,
          db_type: 'postgresql',
        });

        console.log(`✅ PostgreSQL 连接成功：${name} (${config.host}:${config.port})`);
        return true;
      } else if (dbType === 'oracle') {
        ensureOracleClientReady();
        const connectString = `(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=${connectionConfig.host})(PORT=${config.port}))(CONNECT_DATA=(SERVICE_NAME=${config.database || 'ORCL'})))`;

        const { user, password } = config;
        const openViaJdbcBridge = async () => {
          const jdbcPool = instanceAccessLifecycle.guardDriver(
            id,
            createOracleJdbcPool({
              user,
              password,
              connectString,
            }) as unknown as oracledb.Pool,
          );
          candidate = { oraclePool: jdbcPool };
          const jdbcConn = await jdbcPool.getConnection();
          candidate.oracleConnection = jdbcConn;
          await jdbcConn.execute('SELECT 1 FROM DUAL');
          return { pool: jdbcPool, connection: jdbcConn };
        };

        let pool: oracledb.Pool;
        let connection: oracledb.Connection;
        if (shouldUseOracleJdbcBridge()) {
          console.log(`[Oracle] Java ojdbc8 subprocess mode`);
          ({ pool, connection } = await openViaJdbcBridge());
        } else {
          // D-19: 检测 oracledb 版本 — Thin mode 支持 12c+, 11g 自动回退到内置 Java ojdbc8 子进程（或显式 Thick mode）
          if (oracledb.oracleClientVersion === 0 || oracledb.oracleClientVersion == null) {
            console.log(`[Oracle] Thin mode — 适用于 Oracle 12c+`);
          } else {
            console.log(`[Oracle] Thick mode (oracleClientVersion=${oracledb.oracleClientVersion})`);
          }
          // D-18: NLS_LANG 默认 AMERICAN_AMERICA.AL32UTF8 (oracledb 默认值)
          const nativePool = instanceAccessLifecycle.guardDriver(id, await (oracledb.createPool({
            user,
            password,
            connectString,
            fetchAsString: [oracledb.NUMBER],
            fetchAsBuffer: [oracledb.CLOB],
            poolMax: 4,
            poolMin: 0,
            poolTimeout: 60,
            queueRequests: 1,
            queueMax: 500,
            queueTimeout: 60000,
          } as any) as unknown as Promise<oracledb.Pool>));
          candidate = { oraclePool: nativePool };
          try {
            const nativeConn = await nativePool.getConnection();
            candidate.oracleConnection = nativeConn;
            await nativeConn.execute('SELECT 1 FROM DUAL');
            pool = nativePool;
            connection = nativeConn;
          } catch (nativeErr) {
            if (isOracle11gThinUnsupportedError(nativeErr) && canFallbackToOracleJdbcBridge()) {
              await nativePool.close(0).catch(() => undefined);
              candidate = {};
              console.log(`[Oracle] Oracle 11g detected (NJS-138); switching to internal Java ojdbc8 subprocess`);
              ({ pool, connection } = await openViaJdbcBridge());
            } else {
              throw nativeErr;
            }
          }
        }

        await instanceAccessLifecycle.assertAvailable(id);
        this.connections.set(id, {
          id,
          name,
          config,
          pool: null,
          pgClient: null,
          oracleConnection: connection,
          oraclePool: pool,
          dmConnection: null,
          connected: true,
          db_type: 'oracle',
        });

        console.log(`✅ Oracle 连接成功：${name} (${config.host}:${config.port})`);
        return true;
      } else if (dbType === 'dameng') {
        // 达梦数据库连接 - 使用官方 dmdb 驱动
        // 强制 IPv4：Docker 容器通常只绑定 0.0.0.0，localhost 解析到 ::1 会导致 ETIMEDOUT
        const host = connectionConfig.host;
        observeDamengServerVersions();
        const driverConnection = await withTimeout(instanceAccessLifecycle.track(id, () => dmdb.getConnection({
          user: config.user,
          password: config.password,
          connectString: `${host}:${config.port}`,
          schema: config.database || undefined,
          connectTimeout: 5000,
          sessionTimeout: 15,
          socketTimeout: 30_000,
          loginEncrypt: false,
        })), 10_000, `Dameng connection timed out after 10000ms`, (lateConnection) => {
          const close = instanceAccessLifecycle.ownTemporary(id, () => lateConnection.close());
          void instanceAccessLifecycle.track(id, close).catch(() => undefined);
        });
        const dmConnection = instanceAccessLifecycle.guardDriver(id, driverConnection);
        candidate = { dmConnection };

        try {
          await withTimeout(dmConnection.execute('SELECT 1 FROM DUAL'), 5_000, 'Dameng health probe timed out after 5000ms');
        } catch (error) {
          await dmConnection.close().catch(() => undefined);
          throw error;
        }

        await instanceAccessLifecycle.assertAvailable(id);
        this.connections.set(id, {
          id,
          name,
          config,
          pool: null,
          pgClient: null,
          oracleConnection: null,
          oraclePool: null,
          dmConnection,
          damengServerVersion: getDamengServerVersion(driverConnection),
          damengHandshakeAddress: target.address,
          connected: true,
          db_type: 'dameng',
        });

        console.log(`✅ 达梦数据库连接成功：${name} (${config.host}:${config.port})`);
        return true;
      } else if (dbType === 'mysql') {
        // MySQL 连接
        const pool = instanceAccessLifecycle.guardDriver(id, mysql.createPool({
          host: connectionConfig.host,
          port: config.port,
          user: config.user,
          password: config.password,
          database: config.database || undefined,
          connectionLimit: 5,
          waitForConnections: true,
          timezone: '+08:00',
          enableKeepAlive: true,
          keepAliveInitialDelay: 10000,
        }));
        candidate = { pool };

        // 测试连接
        const connection = await pool.getConnection();
        await connection.ping();
        connection.release();

        await instanceAccessLifecycle.assertAvailable(id);
        this.connections.set(id, {
          id,
          name,
          config,
          pool,
          pgClient: null,
          oracleConnection: null,
          oraclePool: null,
          dmConnection: null,
          connected: true,
          db_type: 'mysql',
        });

        console.log(`✅ MySQL 连接成功：${name} (${config.host}:${config.port})`);
        return true;
      } else {
        console.log(`⚠️ 暂不支持 ${dbType} 数据库的自动连接`);
        return false;
      }
    } catch (error: any) {
      if (candidate) {
        // Retain unsuccessful closes so a later removal can retry them.
        this.connections.set(id, { ...candidate, id, name, config, connected: false, db_type: dbType } as DatabaseConnection);
        await this.removeConnection(id).catch(() => undefined);
      }
      const connectionError = dbType === 'oracle' ? formatOracleConnectionError(error) : error;
      console.error(`❌ ${dbType === 'postgresql' ? 'PostgreSQL' : dbType === 'oracle' ? 'Oracle' : dbType === 'dameng' ? '达梦' : 'MySQL'} 连接失败：${name}`, connectionError);
      return false;
    }
  }

  /**
   * 获取连接
   */
  getConnection(id: number): DatabaseConnection | null {
    return this.persistentConnectionsDisabled || instanceAccessLifecycle.isRevoked(id) ? null : this.connections.get(id) || null;
  }

  /**
   * The version the connected target reports, so a new resource can be matched
   * to template capability without a person typing an internal field. No live
   * connection or no readable version stays unknown; it is never guessed.
   */
  async detectVersion(id: number): Promise<string | null> {
    const conn = this.getConnection(id);
    return conn?.connected ? this.readVersion(conn) : null;
  }

  private async readVersion(conn: DatabaseConnection): Promise<string | null> {
    try {
      if (conn.db_type === 'mysql' && conn.pool) {
        const [rows] = await conn.pool.query<RowDataPacket[]>('SELECT VERSION() AS version');
        const version = rows[0]?.version;
        return typeof version === 'string' && version.trim() ? version.trim() : null;
      }
      if (conn.db_type === 'postgresql' && conn.pgClient) {
        const result = await conn.pgClient.query("SELECT current_setting('server_version') AS version");
        const version = result.rows[0]?.version;
        return typeof version === 'string' && version.trim() ? version.trim() : null;
      }
      const version = conn.db_type === 'oracle' ? conn.oracleConnection?.oracleServerVersionString : conn.damengServerVersion;
      const normalized = version?.trim();
      return normalized && normalized.length <= 64 && /^\d+(?:\.\d+)+$/.test(normalized) ? normalized : null;
    } catch { /* A metadata probe never fails the connection that just succeeded. */ }
    return null;
  }

  /**
   * 删除连接
   */
  async removeConnection(id: number): Promise<void> {
    const current = this.closing.get(id);
    if (current) return current;
    const pending = this.closeConnection(id).finally(() => this.closing.delete(id));
    this.closing.set(id, pending);
    return pending;
  }

  async closeAllConnections(): Promise<void> {
    await Promise.all([...this.connections.keys()].map(id => this.removeConnection(id)));
    await shutdownOracleJdbcBridge().catch(() => undefined);
  }

  private async closeConnection(id: number): Promise<void> {
    const conn = this.connections.get(id);
    if (!conn) return;
    conn.connected = false;
    const errors: string[] = [];
    // Close the persistent Oracle session before its pool. Independent failures
    // never prevent the remaining drivers from being attempted.
    for (const key of ['pool', 'pgClient', 'oracleConnection', 'oraclePool', 'dmConnection'] as const) {
      const handle = conn[key];
      if (!handle) continue;
      try {
        let closing = this.driverCloses.get(handle);
        if (!closing) {
          closing = Promise.resolve().then(() => {
            if (key === 'pool' || key === 'pgClient') return (handle as any).end();
            return key === 'oraclePool' ? (handle as any).close(0) : (handle as any).close();
          }).then(() => { if (conn[key] === handle) conn[key] = null; });
          this.driverCloses.set(handle, closing);
          const finish = () => this.driverCloses.delete(handle);
          closing.then(finish, finish);
        }
        await cleanupDeadline(closing);
      } catch { errors.push(key); }
    }
    if (errors.length) throw new Error('DRIVER_CLOSE_PENDING:' + errors.join(','));
    if (this.connections.get(id) === conn) this.connections.delete(id);
  }

  /**
   * 获取实时指标
   */
  async getRealtimeMetrics(id: number): Promise<Partial<RealtimeMetrics> | null> {
    // Compatibility entry point backed by HertzBeat resource monitoring.
    // Missing/incompatible fields stay absent; the envelope retains exact values and quality.
    const { resourceMetricRead } = await import('./monitoring/hertzbeat/resource-metric-read.js');
    const actor = { userId: 0, username: 'database-metric-reader', roles: [], permissions: ['instance:view', 'metric:view'],
      instanceScopes: { [id]: 'read-only' as const }, sessionVersion: 0, requestId: `database-metric-reader:${id}` };
    return resourceMetricRead(actor, { type: 'instance', id }, {}) as Promise<Partial<RealtimeMetrics> | null>;
  }

  /**
   * 获取慢查询列表
   */
  async getSlowQueries(id: number, limit: number = 10, onSource?: (source: string) => void,
    onUnavailable?: (issue: QueryReadIssue) => void): Promise<SlowQuery[] | null> {
    let issue: QueryReadIssue = 'not-connected';
    const report = (failure: QueryReadIssue) => { issue = failure; };
    const rows = await this._withAutoReconnect(id, async (conn) => {
      report('source-unavailable');
      if (conn.db_type === 'postgresql' && conn.pgClient) {
        return this.getPostgreSQLSlowQueries(conn, limit, onSource, report);
      } else if (conn.db_type === 'mysql' && conn.pool) {
        return this.getMySQLSlowQueries(conn, limit, onSource, report);
      } else if (conn.db_type === 'oracle' && conn.oraclePool) {
        return this.getOracleSlowQueries(conn, limit, onSource, report);
      } else if (conn.db_type === 'dameng' && conn.dmConnection) {
        return this.getDamengSlowQueries(conn, limit, onSource, report);
      }
      return null;
    }, 'getSlowQueries');
    if (rows === null) onUnavailable?.(issue);
    return rows;
  }

  /**
   * 获取 MySQL 慢查询
   */
  private async getMySQLSlowQueries(conn: DatabaseConnection, limit: number, onSource: ((source: string) => void) | undefined,
    report: (issue: QueryReadIssue) => void): Promise<SlowQuery[] | null> {
    if (!conn.pool) return null;

    try {
      // 从 performance_schema 获取慢查询
      const [result] = await conn.pool.query<RowDataPacket[]>(`
        SELECT
          DIGEST_TEXT as sql_text,
          AVG_TIMER_WAIT / 1000000000 as avg_time_ms,
          MAX_TIMER_WAIT / 1000000000 as max_time_ms,
          MIN_TIMER_WAIT / 1000000000 as min_time_ms,
          SUM_TIMER_WAIT / 1000000000 as total_time_ms,
          COUNT_STAR as execution_count,
          FIRST_SEEN,
          LAST_SEEN
        FROM performance_schema.events_statements_summary_by_digest
        WHERE DIGEST_TEXT IS NOT NULL
          AND AVG_TIMER_WAIT > 1000000000000  -- 平均执行时间 > 1 秒
        ORDER BY AVG_TIMER_WAIT DESC
        LIMIT ?
      `, [limit]);

      onSource?.('mysql-performance-schema');
      return result.map((row: any) => ({
        id: `sq-${row.sql_text.substring(0, 10)}`,
        sql_text: row.sql_text,
        avg_time_ms: Number(row.avg_time_ms),
        max_time_ms: row.max_time_ms == null ? null : Number(row.max_time_ms),
        min_time_ms: row.min_time_ms == null ? null : Number(row.min_time_ms),
        total_time_ms: Number(row.total_time_ms),
        execution_count: row.execution_count,
        first_seen: row.FIRST_SEEN,
        last_seen: row.LAST_SEEN,
      }));
    } catch (error) {
      console.error(`获取 MySQL 慢查询失败：${conn.id}`, error);
      // 如果 performance_schema 不可用，尝试从 slow_log 表
      try {
        const [result] = await conn.pool.query<RowDataPacket[]>(
          'SELECT *, TIME_TO_SEC(query_time) * 1000 as query_time_ms FROM mysql.slow_log ORDER BY start_time DESC LIMIT ?',
          [limit]
        );
        onSource?.('mysql-slow-log');
        return result.map((row: any) => ({
          id: `sq-${row.sql_text?.substring(0, 10) || 'unknown'}`,
          sql_text: row.sql_text || '',
          avg_time_ms: Number(row.query_time_ms),
          max_time_ms: Number(row.query_time_ms),
          min_time_ms: Number(row.query_time_ms),
          total_time_ms: Number(row.query_time_ms),
          execution_count: 1,
          first_seen: row.start_time,
          last_seen: row.start_time,
        }));
      } catch (fallbackError) {
        const primary = classifyQuerySourceIssue(error);
        const fallback = classifyQuerySourceIssue(fallbackError);
        // Missing primary stats make the fallback's failure the meaningful result.
        report(primary === 'source-unavailable' ? fallback : primary);
        return null;
      }
    }
  }

  /**
   * 获取 PostgreSQL 慢查询
   */
  private async getPostgreSQLSlowQueries(conn: DatabaseConnection, limit: number, onSource: ((source: string) => void) | undefined,
    report: (issue: QueryReadIssue) => void): Promise<SlowQuery[] | null> {
    if (!conn.pgClient) return null;

    try {
      // 首先检查是否安装了 pg_stat_statements 扩展
      const extResult = await conn.pgClient.query(`
        SELECT 1 FROM pg_extension WHERE extname = 'pg_stat_statements'
      `);

      if (extResult.rows.length === 0) {
        console.warn(`⚠️  实例 ${conn.id} 未安装 pg_stat_statements 扩展，无法获取慢查询`);
        return null;
      }

      // 检测可用列
      const colCheck = await conn.pgClient.query(`
        SELECT column_name FROM information_schema.columns
        WHERE table_name = 'pg_stat_statements'
      `);
      const availCols = new Set(colCheck.rows.map((r: any) => r.column_name.toLowerCase()));

      // 新版 pg_stat_statements 用 total_exec_time，旧版用 total_time
      const timeCol = availCols.has('total_exec_time') ? 'total_exec_time' : (availCols.has('total_time') ? 'total_time' : null);
      const maxTimeCol = availCols.has('max_exec_time') ? 'max_exec_time' : (availCols.has('max_time') ? 'max_time' : null);
      const minTimeCol = availCols.has('min_exec_time') ? 'min_exec_time' : (availCols.has('min_time') ? 'min_time' : null);
      const hasCalls = availCols.has('calls');
      const hasQueryid = availCols.has('queryid');
      const hasRowsExamined = availCols.has('shared_blks_hit');

      if (!timeCol) {
        console.warn(`⚠️  pg_stat_statements 缺少时间列，无法获取慢查询`);
        return null;
      }

      const result = await conn.pgClient.query(`
        SELECT
          ${hasQueryid ? 'queryid::text as queryid' : "NULL as queryid"},
          query as sql_text,
          ${timeCol} / NULLIF(${hasCalls ? 'calls' : '1'}, 0) as avg_time_ms,
          ${maxTimeCol || 'NULL'} as max_time_ms,
          ${timeCol} as total_time_ms,
          ${hasCalls ? 'calls as execution_count' : '1 as execution_count'},
          ${minTimeCol || 'NULL'} as min_time_ms,
          ${hasRowsExamined ? 'shared_blks_hit as rows_examined' : 'NULL as rows_examined'},
          ${availCols.has('rows') ? 'rows as rows_sent' : 'NULL as rows_sent'},
          ${availCols.has('shared_blks_read') ? 'shared_blks_read as blocks_read' : 'NULL as blocks_read'}
        FROM pg_stat_statements
        WHERE ${timeCol} > 1000
        ORDER BY ${timeCol} DESC
        LIMIT $1
      `, [limit]);

      onSource?.('pg-stat-statements');
      return result.rows.map((row: any) => ({
        id: `sq-${row.queryid || 'unknown'}`,
        sql_text: row.sql_text,
        avg_time_ms: Number(row.avg_time_ms || 0),
        max_time_ms: row.max_time_ms == null ? null : Number(row.max_time_ms),
        min_time_ms: row.min_time_ms == null ? null : Number(row.min_time_ms),
        total_time_ms: Number(row.total_time_ms),
        execution_count: row.execution_count || 1,
        first_seen: null,
        last_seen: null,
        rows_examined: row.rows_examined || 0,
        rows_sent: row.rows_sent || 0,
      }));
    } catch (error) {
      console.error(`获取 PostgreSQL 慢查询失败：${conn.id}`, error);
      report(classifyQuerySourceIssue(error));
      return null;
    }
  }

  /**
   * 获取 Oracle 慢查询
   */
  private async getOracleSlowQueries(conn: DatabaseConnection, limit: number, onSource: ((source: string) => void) | undefined,
    report: (issue: QueryReadIssue) => void): Promise<SlowQuery[] | null> {
    if (!conn.oracleConnection) return null;

    try {
      // 从 V$SQLAREA 获取慢查询
      const result = await conn.oracleConnection.execute(`
        SELECT * FROM (
          SELECT
            sql_id,
            sql_text,
            elapsed_time / executions / 1000 as avg_time_ms,
            elapsed_time / 1000 as total_time_ms,
            executions,
            first_load_time,
            last_load_time
          FROM V$SQLAREA
          WHERE executions > 0
            AND elapsed_time / executions > 1000000  -- 平均执行时间 > 1 秒 (微秒)
          ORDER BY elapsed_time DESC
        ) WHERE ROWNUM <= :limit
      `, { limit });

      onSource?.('oracle-sqlarea');
      return result.rows.map((row: any) => ({
        id: `sq-${row[0] as string}`,
        sql_text: row[1] as string,
        // SQL aliases are already milliseconds; V$SQLAREA has no per-execution extrema.
        avg_time_ms: Number(row[2]),
        total_time_ms: Number(row[3]),
        max_time_ms: null,
        min_time_ms: null,
        execution_count: row[4] as number,
        first_seen: this._safeDate(row[5]),
        last_seen: this._safeDate(row[6]),
      }));
    } catch (error) {
      console.error(`获取 Oracle 慢查询失败：${conn.id}`, error);
      report(classifyQuerySourceIssue(error));
      return null;
    }
  }

  /**
   * 获取达梦数据库慢查询
   */
  private async getDamengSlowQueries(conn: DatabaseConnection, limit: number, onSource: ((source: string) => void) | undefined,
    report: (issue: QueryReadIssue) => void): Promise<SlowQuery[] | null> {
    if (!conn.dmConnection) return null;

    try {
      // 达梦数据库使用 V$SQL_HISTORY (V$SQLAREA 在 DM8 中不可用)
      const result = await conn.dmConnection.execute(`
        SELECT
          SQL_ID as sql_id,
          TOP_SQL_TEXT as sql_text,
          TIME_USED / 1000 as avg_time_ms,
          TIME_USED / 1000 as total_time_ms,
          1 as executions,
          START_TIME as first_load_time,
          START_TIME as last_load_time
        FROM V$SQL_HISTORY
        WHERE TIME_USED > 1000000
        ORDER BY TIME_USED DESC
        FETCH FIRST :limit ROWS ONLY
      `, { limit });

      onSource?.('dameng-sql-history');
      return result.rows.map((row: any) => ({
        id: `sq-${row[0] as string}`,
        sql_text: row[1] as string,
        avg_time_ms: row[2] as number,
        max_time_ms: row[2] as number,
        min_time_ms: row[2] as number,
        total_time_ms: row[3] as number,
        execution_count: row[4] as number || 1,
        first_seen: this._safeDate(row[5]),
        last_seen: this._safeDate(row[6]),
      }));
    } catch (error) {
      console.error(`获取达梦慢查询失败：${conn.id}`, error);
      report(classifyQuerySourceIssue(error));
      return null;
    }
  }

  /**
   * Oracle QAN — V$SQLAREA query analytics
   */
  private async getOracleQueryAnalytics(conn: DatabaseConnection, limit: number): Promise<any[] | null> {
    if (!conn.oracleConnection) return null;
    const result = await conn.oracleConnection.execute(
      `SELECT * FROM (
         SELECT
           sql_text as fingerprint,
           executions as calls,
           ROUND(elapsed_time / NULLIF(executions, 0) / 1000, 2) as avg_time_ms,
           ROUND(elapsed_time / 1000, 2) as total_time_ms,
           buffer_gets as rows_examined
         FROM V$SQLAREA
         WHERE executions > 0 AND sql_text IS NOT NULL
         ORDER BY elapsed_time DESC
       ) WHERE ROWNUM <= :limit`,
      [limit]
    );
    if (!Array.isArray(result.rows)) throw new Error('QAN_ROWS_MISSING');
    return result.rows.map((r: any) => ({
      fingerprint: (r[0] || '').substring(0, 200),
      calls: r[1] || 0,
      avg_time_ms: r[2] || 0,
      max_time_ms: 0,
      total_time_ms: r[3] || 0,
      rows_examined: r[4] || 0,
    }));
  }

  /**
   * 获取达梦查询性能分析（QAN）
   */
  private async getDamengQueryAnalytics(conn: DatabaseConnection, limit: number): Promise<any[] | null> {
    if (!conn.dmConnection) return null;
    const result = await conn.dmConnection.execute(`
      SELECT
        TOP_SQL_TEXT as fingerprint,
        COUNT(*) as calls,
        ROUND(AVG(TIME_USED) / 1000, 2) as avg_time_ms,
        ROUND(MAX(TIME_USED) / 1000, 2) as max_time_ms,
        ROUND(SUM(TIME_USED) / 1000, 2) as total_time_ms,
        0 as rows_examined
      FROM V$SQL_HISTORY
      WHERE TIME_USED > 0 AND TOP_SQL_TEXT IS NOT NULL
      GROUP BY TOP_SQL_TEXT
      ORDER BY SUM(TIME_USED) DESC
      FETCH FIRST :limit ROWS ONLY
    `, { limit });
    if (!Array.isArray(result.rows)) throw new Error('QAN_ROWS_MISSING');
    return result.rows.map((r: any) => ({
      fingerprint: (r[0] || '').substring(0, 200),
      calls: r[1] || 0,
      avg_time_ms: r[2] || 0,
      max_time_ms: r[3] || 0,
      total_time_ms: r[4] || 0,
      rows_examined: r[5] || 0,
    }));
  }

  /**
   * 执行健康检查
   */
  async checkHealth(id: number): Promise<HealthCheckResult | null> {
    const result = await this._withAutoReconnect(id, async (conn) => {
      let healthResult: HealthCheckResult | null = null;
      if (conn.db_type === 'postgresql' && conn.pgClient) {
        healthResult = await this.checkPostgreSQLHealth(conn);
      } else if (conn.db_type === 'mysql' && conn.pool) {
        healthResult = await this.checkMySQLHealth(conn);
      } else if (conn.db_type === 'oracle' && conn.oraclePool) {
        healthResult = await this.checkOracleHealth(conn);
      } else if (conn.db_type === 'dameng' && conn.dmConnection) {
        healthResult = await this.checkDamengHealth(conn);
      }
      if (healthResult) {
        // 通过评分服务计算四维度加权评分
        try {
          const weights = await scoringConfigService.getWeights();
          const { dimensions, total, checks: scoredChecks } = calculateDimensionScores(healthResult.checks, conn.db_type, weights);
          // No successful connectivity observation means no evidence for a
          // weighted health score, even when availability has zero weight.
          const available = scoredChecks.some(check => check.dimension === 'availability' && check.score > 0);
          const score = available ? total : 0;
          healthResult.health_score = score;
          const incomplete = scoredChecks.some(check => check.status === 'unknown' && (!check.dimension || weights[check.dimension] > 0));
          const connectionFailed = scoredChecks.some(check => check.dimension === 'availability' && check.status === 'critical' && check.score === 0);
          healthResult.status = connectionFailed ? 'critical' : !available || incomplete ? 'unknown' : score >= 80 ? 'healthy' : score >= 60 ? 'warning' : 'critical';
          healthResult.dimensions = dimensions;
          healthResult.checks = scoredChecks;
        } catch (error) {
          console.error(`评分计算失败（实例 #${conn.id}）:`, error);
        }
      }
      return healthResult;
    }, 'checkHealth');
    if (result === null) {
      return {
        health_score: 0,
        status: 'critical',
        checks: [
          { name: '连接状态', status: 'critical', score: 0, message: '实例未连接或重连失败' },
        ],
      };
    }
    return result;
  }

  /**
   * PostgreSQL 健康检查
   */
  private async checkPostgreSQLHealth(conn: DatabaseConnection): Promise<HealthCheckResult> {
    const checks = [];
    let totalScore = 100;

    // 检查连接状态
    try {
      await conn.pgClient!.query('SELECT 1');
      checks.push({
        name: '连接状态',
        status: 'ok',
        score: 100,
        message: '连接正常',
      });
    } catch (e) {
      checks.push({
        name: '连接状态',
        status: 'critical',
        score: 0,
        message: '无法连接',
      });
      totalScore -= 100;
    }

    // 获取数据库版本
    let dbVersion: string | null = null;
    try {
      const verResult = await conn.pgClient!.query<{ version: string }>('SELECT version()');
      dbVersion = verResult.rows[0]?.version?.match(/PostgreSQL ([\d.]+)/)?.[1] || verResult.rows[0]?.version?.split(',')[0]?.replace('PostgreSQL ', '') || null;
    } catch { /* ignore */ }

    // 获取数据总大小
    let dataSizeGB: number | null = null;
    try {
      const sizeResult = await conn.pgClient!.query<{ size_gb: string }>(
        `SELECT COALESCE(ROUND(SUM(pg_database_size(datname)) / 1024 / 1024 / 1024, 2), 0) as size_gb
         FROM pg_database WHERE datistemplate = false`
      );
      dataSizeGB = sizeResult.rows[0]?.size_gb ? parseFloat(sizeResult.rows[0].size_gb) : null;
    } catch { /* ignore */ }

    // 检查连接数使用率
    const maxConnResult = await conn.pgClient!.query<{ setting: string }>("SHOW max_connections");
    const connResult = await conn.pgClient!.query<{ count: string }>('SELECT COUNT(*) FROM pg_stat_activity');
    const maxConnections = parseInt(maxConnResult.rows[0]?.setting || '100');
    const currentConnections = parseInt(connResult.rows[0]?.count || '0');
    const usagePercent = (currentConnections / maxConnections) * 100;

    let connStatus = 'ok';
    let connScore = 100;
    let connMessage = '连接数正常';
    if (usagePercent > 80) {
      connStatus = 'critical';
      connScore = 40;
      connMessage = `连接数使用率过高：${usagePercent.toFixed(1)}%`;
      totalScore -= 30;
    } else if (usagePercent > 60) {
      connStatus = 'warning';
      connScore = 70;
      connMessage = `连接数使用率较高：${usagePercent.toFixed(1)}%`;
      totalScore -= 15;
    }

    checks.push({
      name: '连接数使用率',
      status: connStatus,
      score: connScore,
      message: connMessage,
    });

    // 检查缓存命中率 - 动态检测可用列
    const colCheck = await conn.pgClient!.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'pg_catalog' AND table_name = 'pg_stat_database'
    `);
    const availCols = new Set(colCheck.rows.map((r: any) => r.column_name));
    const readCol = availCols.has('blks_read') ? 'blks_read' : (availCols.has('blk_read') ? 'blk_read' : null);
    const hitCol = availCols.has('blks_hit') ? 'blks_hit' : (availCols.has('blk_hit') ? 'blk_hit' : null);

    const dbStatsResult = await conn.pgClient!.query(`
      SELECT
        ${readCol ? `SUM(${readCol}) as blk_read` : '0 as blk_read'},
        ${hitCol ? `SUM(${hitCol}) as blk_hit` : '0 as blk_hit'}
      FROM pg_stat_database
      WHERE datname = current_database()
    `);
    const blkRead = parseInt(dbStatsResult.rows[0]?.blk_read || '0');
    const blkHit = parseInt(dbStatsResult.rows[0]?.blk_hit || '0');
    const totalBlk = blkRead + blkHit;
    const cacheHitRate = totalBlk > 0 ? (blkHit / totalBlk * 100) : 100;

    let cacheStatus = 'ok';
    let cacheScore = 100;
    let cacheMessage = `缓存命中率：${cacheHitRate.toFixed(2)}%`;
    if (cacheHitRate < 80) {
      cacheStatus = 'critical';
      cacheScore = 40;
      cacheMessage = `缓存命中率过低：${cacheHitRate.toFixed(2)}%`;
      totalScore -= 30;
    } else if (cacheHitRate < 90) {
      cacheStatus = 'warning';
      cacheScore = 70;
      cacheMessage = `缓存命中率较低：${cacheHitRate.toFixed(2)}%`;
      totalScore -= 15;
    }

    checks.push({
      name: '缓存命中率',
      status: cacheStatus,
      score: cacheScore,
      message: cacheMessage,
    });

    // 检查死锁
    const deadlocksResult = await conn.pgClient!.query(`
      SELECT SUM(deadlocks) as deadlocks FROM pg_stat_database WHERE datname = current_database()
    `);
    const deadlocks = parseInt(deadlocksResult.rows[0]?.deadlocks || '0');

    let deadlockStatus = 'ok';
    let deadlockScore = 100;
    let deadlockMessage = '无死锁';
    if (deadlocks > 10) {
      deadlockStatus = 'warning';
      deadlockScore = 70;
      deadlockMessage = `存在 ${deadlocks} 次死锁`;
      totalScore -= 15;
    }

    checks.push({
      name: '死锁检测',
      status: deadlockStatus,
      score: deadlockScore,
      message: deadlockMessage,
    });

    totalScore = Math.max(0, totalScore);

    return {
      health_score: totalScore,
      status: totalScore >= 80 ? 'healthy' : totalScore >= 60 ? 'warning' : 'critical',
      checks,
    };
  }

  /**
   * MySQL 健康检查
   */
  private async checkMySQLHealth(conn: DatabaseConnection): Promise<HealthCheckResult> {
    const checks = [];
    let totalScore = 100;

    // 检查连接状态
    try {
      const [result] = await conn.pool!.query<RowDataPacket[]>('SELECT 1');
      checks.push({
        name: '连接状态',
        status: 'ok',
        score: 100,
        message: '连接正常',
      });
    } catch (e) {
      checks.push({
        name: '连接状态',
        status: 'critical',
        score: 0,
        message: '无法连接',
      });
      totalScore -= 100;
    }

    // 获取数据库版本
    let dbVersion: string | null = null;
    try {
      const [verRows] = await conn.pool!.query<RowDataPacket[]>('SELECT VERSION() as version');
      dbVersion = verRows[0]?.version || null;
    } catch { /* ignore */ }

    // 获取数据总大小
    let dataSizeGB: number | null = null;
    try {
      const [sizeRows] = await conn.pool!.query<RowDataPacket[]>(
        `SELECT COALESCE(ROUND(SUM(data_length + index_length) / 1024 / 1024 / 1024, 2), 0) as size_gb
         FROM information_schema.TABLES WHERE table_schema NOT IN ('information_schema','mysql','performance_schema','sys')`
      );
      dataSizeGB = sizeRows[0]?.size_gb || null;
    } catch { /* ignore */ }

    // 检查连接数使用率
    const [maxConn] = await conn.pool!.query<RowDataPacket[]>(
      "SHOW VARIABLES LIKE 'max_connections'"
    );
    const [processlist] = await conn.pool!.query<RowDataPacket[]>(
      'SELECT COUNT(*) as count FROM information_schema.PROCESSLIST'
    );
    const maxConnections = maxConn[0]?.Value || 151;
    const currentConnections = processlist[0]?.count || 0;
    const usagePercent = (currentConnections / maxConnections) * 100;

    let connStatus = 'ok';
    let connScore = 100;
    let connMessage = '连接数正常';
    if (usagePercent > 80) {
      connStatus = 'critical';
      connScore = 40;
      connMessage = `连接数使用率过高：${usagePercent.toFixed(1)}%`;
      totalScore -= 30;
    } else if (usagePercent > 60) {
      connStatus = 'warning';
      connScore = 70;
      connMessage = `连接数使用率较高：${usagePercent.toFixed(1)}%`;
      totalScore -= 15;
    }

    checks.push({
      name: '连接数使用率',
      status: connStatus,
      score: connScore,
      message: connMessage,
    });

    // Metric availability is independent of connectivity. A missing binding or
    // formal store failure must not turn a successful SQL connection into an outage.
    checks.push({ name: '慢查询', status: 'unknown', score: 0,
      message: '慢查询数值须由正式指标定义与来源提供，连接检查不补读或补零' });

    totalScore = Math.max(0, totalScore);

    return {
      health_score: totalScore,
      status: totalScore >= 80 ? 'healthy' : totalScore >= 60 ? 'warning' : 'critical',
      checks,
      db_version: dbVersion,
      data_size_gb: dataSizeGB,
    };
  }

  /**
   * Oracle 健康检查
   */
  private async checkOracleHealth(conn: DatabaseConnection): Promise<HealthCheckResult> {
    const checks = [];
    let totalScore = 100;

    if (!conn.oracleConnection) {
      return {
        health_score: 0,
        status: 'critical',
        checks: [{ name: 'Oracle 检查', status: 'critical', score: 0, message: '未连接' }],
      };
    }

    try {
      // 检查连接状态
      try {
        await conn.oracleConnection.execute('SELECT 1 FROM DUAL');
        checks.push({
          name: '连接状态',
          status: 'ok',
          score: 100,
          message: '连接正常',
        });
      } catch (e) {
        checks.push({
          name: '连接状态',
          status: 'critical',
          score: 0,
          message: '无法连接',
        });
        totalScore -= 100;
      }

      // 检查连接数使用率
      let connStatus = 'ok';
      let connScore = 100;
      let connMessage = '连接数正常';
      try {
        const maxConnResult = await conn.oracleConnection.execute(
          "SELECT VALUE FROM V$PARAMETER WHERE NAME = 'processes'"
        );
        const connResult = await conn.oracleConnection.execute(
          'SELECT COUNT(*) as count FROM V$SESSION'
        );
        const maxConnections = maxConnResult.rows[0]?.[0] as number || 300;
        const currentConnections = connResult.rows[0]?.[0] as number || 0;
        const usagePercent = (currentConnections / maxConnections) * 100;

        if (usagePercent > 80) {
          connStatus = 'critical';
          connScore = 40;
          connMessage = `连接数使用率过高：${usagePercent.toFixed(1)}%`;
          totalScore -= 30;
        } else if (usagePercent > 60) {
          connStatus = 'warning';
          connScore = 70;
          connMessage = `连接数使用率较高：${usagePercent.toFixed(1)}%`;
          totalScore -= 15;
        }
      } catch {
        console.warn(`[OracleHealth] V$PARAMETER/V$SESSION 查询失败，连接数检查跳过`);
        connStatus = 'unknown';
        connScore = 0;
        connMessage = '连接数使用率：不可用（V$ 视图权限不足）';
      }

      checks.push({
        name: '连接数使用率',
        status: connStatus,
        score: connScore,
        message: connMessage,
      });

      // 检查表空间使用率
      let tablespaceUsage = null;
      try {
        const tablespaceResult = await conn.oracleConnection.execute(`
          SELECT MAX(usage_percent) FROM (
            SELECT ROUND((1 - NVL(fs.free_bytes, 0) / NULLIF(SUM(df.bytes), 0)) * 100, 2) as usage_percent
            FROM DBA_DATA_FILES df
            LEFT JOIN (
              SELECT tablespace_name, SUM(bytes) as free_bytes
              FROM DBA_FREE_SPACE GROUP BY tablespace_name
            ) fs ON fs.tablespace_name = df.tablespace_name
            WHERE df.tablespace_name NOT IN ('SYSTEM', 'SYSAUX')
            GROUP BY df.tablespace_name, fs.free_bytes
          )
        `);
        tablespaceUsage = tablespaceResult.rows[0]?.[0] as number ?? null;
      } catch {
        console.warn(`[OracleHealth] DBA 视图权限不足，表空间使用率不可用`);
        tablespaceUsage = null;
      }

      let tsStatus = 'ok';
      let tsScore = 100;
      let tsMessage: string;
      if (tablespaceUsage === null) {
        tsStatus = 'unknown';
        tsScore = 0;
        tsMessage = '表空间使用率：不可用（DBA 权限不足）';
      } else {
        tsMessage = `表空间使用率：${tablespaceUsage.toFixed(1)}%`;
        if (tablespaceUsage > 90) {
          tsStatus = 'critical';
          tsScore = 40;
          tsMessage = `表空间使用率过高：${tablespaceUsage.toFixed(1)}%`;
          totalScore -= 30;
        } else if (tablespaceUsage > 80) {
          tsStatus = 'warning';
          tsScore = 70;
          tsMessage = `表空间使用率较高：${tablespaceUsage.toFixed(1)}%`;
          totalScore -= 15;
        }
      }

      checks.push({
        name: '表空间使用率',
        status: tsStatus,
        score: tsScore,
        message: tsMessage,
      });

      // 检查库缓存命中率
      let libraryCacheHitRate: number | null = null;
      try {
        const libraryCacheResult = await conn.oracleConnection.execute(`
          SELECT ROUND(SUM(pinhits) / NULLIF(SUM(pins), 0) * 100, 2) as hit_rate
          FROM V$LIBRARYCACHE
        `);
        libraryCacheHitRate = (libraryCacheResult.rows[0]?.[0] as number | null) ?? null;
      } catch {
        console.warn(`[OracleHealth] V$LIBRARYCACHE 查询失败，库缓存检查跳过`);
        libraryCacheHitRate = null;
      }

      let cacheStatus = 'ok';
      let cacheScore = 100;
      let cacheMessage = libraryCacheHitRate === null ? '库缓存命中率：不可用' : `库缓存命中率：${libraryCacheHitRate.toFixed(2)}%`;
      if (libraryCacheHitRate === null) {
        cacheStatus = 'unknown';
        cacheScore = 0;
      } else if (libraryCacheHitRate < 80) {
        cacheStatus = 'critical';
        cacheScore = 40;
        cacheMessage = `库缓存命中率过低：${libraryCacheHitRate.toFixed(2)}%`;
        totalScore -= 30;
      } else if (libraryCacheHitRate < 90) {
        cacheStatus = 'warning';
        cacheScore = 70;
        cacheMessage = `库缓存命中率较低：${libraryCacheHitRate.toFixed(2)}%`;
        totalScore -= 15;
      }

      checks.push({
        name: '库缓存命中率',
        status: cacheStatus,
        score: cacheScore,
        message: cacheMessage,
      });

      // 检查死锁
      let enqueueDeadlocks: number | null = null;
      try {
        const deadlockResult = await conn.oracleConnection.execute(
          "SELECT COUNT(*) as count FROM V$LOCK WHERE BLOCK = 1"
        );
        enqueueDeadlocks = (deadlockResult.rows[0]?.[0] as number | null) ?? null;
      } catch {
        console.warn(`[OracleHealth] V$LOCK 查询失败，死锁检查跳过`);
      }

      let deadlockStatus = 'ok';
      let deadlockScore = 100;
      let deadlockMessage = '无死锁';
      if (enqueueDeadlocks === null) {
        deadlockStatus = 'unknown';
        deadlockScore = 0;
        deadlockMessage = '死锁检测：不可用';
      } else if (enqueueDeadlocks > 10) {
        deadlockStatus = 'warning';
        deadlockScore = 70;
        deadlockMessage = `存在 ${enqueueDeadlocks} 次死锁`;
        totalScore -= 15;
      }

      checks.push({
        name: '死锁检测',
        status: deadlockStatus,
        score: deadlockScore,
        message: deadlockMessage,
      });

      totalScore = Math.max(0, totalScore);

      const dbVersion = await this.readVersion(conn);

      let dataSizeGB: number | null = null;
      try {
        dataSizeGB = await this._queryOracleTablespaceUsage(conn);
      } catch {
        // DBA_DATA_FILES 可能无权限 — 优雅降级
        dataSizeGB = null;
      }

      return {
        health_score: totalScore,
        status: totalScore >= 80 ? 'healthy' : totalScore >= 60 ? 'warning' : 'critical',
        checks,
        db_version: dbVersion,
        data_size_gb: dataSizeGB,
      };
    } catch (error) {
      console.error(`Oracle 健康检查失败：${conn.id}`, error);
      return {
        health_score: 0,
        status: 'unknown',
        checks: [
          ...checks,
          {
            name: 'Oracle 检查',
            status: 'unknown',
            score: 0,
            message: `检查失败：${error instanceof Error ? error.message : '未知错误'}`,
          },
        ],
      };
    }
  }

  /**
   * 达梦数据库健康检查
   */
  private async checkDamengHealth(conn: DatabaseConnection): Promise<HealthCheckResult> {
    const checks = [];
    let totalScore = 100;

    if (!conn.dmConnection) {
      return {
        health_score: 0,
        status: 'critical',
        checks: [{ name: '达梦检查', status: 'critical', score: 0, message: '未连接' }],
      };
    }

    try {
      // 检查连接状态
      try {
        await conn.dmConnection.execute('SELECT 1 FROM DUAL');
        checks.push({
          name: '连接状态',
          status: 'ok',
          score: 100,
          message: '连接正常',
        });
      } catch (e) {
        checks.push({
          name: '连接状态',
          status: 'critical',
          score: 0,
          message: '无法连接',
        });
        totalScore -= 100;
      }

      // 检查连接数使用率
      const maxConnResult = await conn.dmConnection.execute(
        "SELECT VALUE FROM V$PARAMETER WHERE NAME = 'max_sessions'"
      );
      const connResult = await conn.dmConnection.execute(
        'SELECT COUNT(*) as count FROM V$SESSIONS'
      );
      const maxConnections = maxConnResult.rows[0]?.[0] as number || 500;
      const currentConnections = connResult.rows[0]?.[0] as number || 0;
      const usagePercent = (currentConnections / maxConnections) * 100;

      let connStatus = 'ok';
      let connScore = 100;
      let connMessage = '连接数正常';
      if (usagePercent > 80) {
        connStatus = 'critical';
        connScore = 40;
        connMessage = `连接数使用率过高：${usagePercent.toFixed(1)}%`;
        totalScore -= 30;
      } else if (usagePercent > 60) {
        connStatus = 'warning';
        connScore = 70;
        connMessage = `连接数使用率较高：${usagePercent.toFixed(1)}%`;
        totalScore -= 15;
      }

      checks.push({
        name: '连接数使用率',
        status: connStatus,
        score: connScore,
        message: connMessage,
      });

      // 检查缓冲池命中率 (Dameng uses V$BUFFERPOOL with RAT_HIT column)
      const bufferResult = await conn.dmConnection.execute(`
        SELECT NVL(RAT_HIT, 0) * 100 as hit_rate
        FROM V$BUFFERPOOL
        WHERE ID = 0
      `);
      const bufferHitRate = (bufferResult.rows[0]?.[0] as number | null) ?? null;

      let bufferStatus = 'ok';
      let bufferScore = 100;
      let bufferMessage = bufferHitRate === null ? '缓冲池命中率：不可用' : `缓冲池命中率：${bufferHitRate.toFixed(2)}%`;
      if (bufferHitRate === null) {
        bufferStatus = 'unknown';
        bufferScore = 0;
      } else if (bufferHitRate < 80) {
        bufferStatus = 'critical';
        bufferScore = 40;
        bufferMessage = `缓冲池命中率过低：${bufferHitRate.toFixed(2)}%`;
        totalScore -= 30;
      } else if (bufferHitRate < 90) {
        bufferStatus = 'warning';
        bufferScore = 70;
        bufferMessage = `缓冲池命中率较低：${bufferHitRate.toFixed(2)}%`;
        totalScore -= 15;
      }

      checks.push({
        name: '缓冲池命中率',
        status: bufferStatus,
        score: bufferScore,
        message: bufferMessage,
      });

      // 检查锁等待
      let lockWaitCount: number | null = null;
      try {
        const lockWaitResult = await conn.dmConnection.execute(
          "SELECT COUNT(*) as count FROM V$LOCK WHERE BLOCK = 1"
        );
        lockWaitCount = lockWaitResult.rows[0]?.[0] as number || 0;
      } catch {
        try {
          const lockResult = await conn.dmConnection.execute(
            "SELECT COUNT(*) as count FROM V$LOCK"
          );
          lockWaitCount = lockResult.rows[0]?.[0] as number || 0;
        } catch {
          lockWaitCount = null;
        }
      }

      let lockStatus = 'ok';
      let lockScore = 100;
      let lockMessage = '无锁等待';
      if (lockWaitCount === null) {
        lockStatus = 'unknown';
        lockScore = 0;
        lockMessage = '锁等待检测：不可用';
      } else if (lockWaitCount > 5) {
        lockStatus = 'warning';
        lockScore = 70;
        lockMessage = `存在 ${lockWaitCount} 次锁等待`;
        totalScore -= 15;
      }

      checks.push({
        name: '锁等待检测',
        status: lockStatus,
        score: lockScore,
        message: lockMessage,
      });

      // 检查死锁
      try {
        const deadlockResult = await conn.dmConnection.execute(
          "SELECT COUNT(*) as count FROM V$DEADLOCK_HISTORY"
        );
        const deadlockCount = deadlockResult.rows[0]?.[0] as number || 0;

        let deadlockStatus = 'ok';
        let deadlockScore = 100;
        let deadlockMessage = '无死锁';
        if (deadlockCount > 0) {
          deadlockStatus = 'warning';
          deadlockScore = 70;
          deadlockMessage = `存在 ${deadlockCount} 次未解决死锁`;
          totalScore -= 15;
        }

        checks.push({
          name: '死锁检测',
          status: deadlockStatus,
          score: deadlockScore,
          message: deadlockMessage,
        });
      } catch (e) {
        // V$DEADLOCK_HISTORY 可能不存在，跳过此检查
        checks.push({
          name: '死锁检测',
          status: 'unknown',
          score: 0,
          message: '无法获取死锁信息',
        });
      }

      totalScore = Math.max(0, totalScore);

      const dbVersion = await this.readVersion(conn);

      let dataSizeGB: number | null = null;
      try {
        const sizeResult = await conn.dmConnection.execute(
          "SELECT ROUND(SUM(BYTES) * 1.0 / 1024 / 1024 / 1024, 2) as size_gb FROM DBA_DATA_FILES"
        );
        dataSizeGB = sizeResult.rows[0]?.[0] as number || null;
      } catch { /* ignore */ }

      return {
        health_score: totalScore,
        status: totalScore >= 80 ? 'healthy' : totalScore >= 60 ? 'warning' : 'critical',
        checks,
        db_version: dbVersion,
        data_size_gb: dataSizeGB,
      };
    } catch (error) {
      console.error(`达梦数据库健康检查失败：${conn.id}`, error);
      return {
        health_score: 0,
        status: 'unknown',
        checks: [
          ...checks,
          {
            name: '达梦检查',
            status: 'unknown',
            score: 0,
            message: `检查失败：${error instanceof Error ? error.message : '未知错误'}`,
          },
        ],
      };
    }
  }

  /**
   * 获取数据库 schema 对象树（用于 SQL 控制台浏览器）
   */
  async getSchemaObjects(id: number, onUnavailable?: (issue: QueryReadIssue) => void): Promise<Array<{
    schema: string;
    tables: Array<{ name: string; columns: Array<{ name: string; type: string; nullable: boolean }> }>;
  }> | null> {
    let issue: QueryReadIssue = 'not-connected';
    const objects = await this._withAutoReconnect(id, async (conn) => {
      issue = 'source-unavailable';
      try {
        if (conn.db_type === 'mysql' && conn.pool) {
          const [tables] = await conn.pool.query<any[]>(
            `SELECT TABLE_SCHEMA as s, TABLE_NAME as t
             FROM information_schema.TABLES
             WHERE TABLE_SCHEMA NOT IN ('information_schema','mysql','performance_schema','sys')
             ORDER BY TABLE_SCHEMA, TABLE_NAME`
          );
          const [cols] = await conn.pool.query<any[]>(
            `SELECT TABLE_SCHEMA as s, TABLE_NAME as t, COLUMN_NAME as c, COLUMN_TYPE as type, IS_NULLABLE as n
             FROM information_schema.COLUMNS
             WHERE TABLE_SCHEMA NOT IN ('information_schema','mysql','performance_schema','sys')
             ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION`
          );
          const schemaMap = new Map<string, Map<string, Array<{ name: string; type: string; nullable: boolean }>>>();
          for (const t of tables) {
            if (!schemaMap.has(t.s)) schemaMap.set(t.s, new Map());
            schemaMap.get(t.s)!.set(t.t, []);
          }
          for (const c of cols) {
            const tables = schemaMap.get(c.s);
            if (tables?.has(c.t)) {
              tables.get(c.t)!.push({ name: c.c, type: c.type, nullable: c.n === 'YES' });
            }
          }
          return [...schemaMap].map(([schema, tables]) => ({
            schema,
            tables: [...tables].map(([name, columns]) => ({ name, columns })),
          }));
        } else if (conn.db_type === 'postgresql' && conn.pgClient) {
          const result = await conn.pgClient.query(
            `SELECT table_schema as s, table_name as t,
                    column_name as c, data_type as type, is_nullable as n
             FROM information_schema.columns
             WHERE table_schema NOT IN ('pg_catalog','information_schema')
             ORDER BY table_schema, table_name, ordinal_position`
          );
          const schemaMap = new Map<string, Map<string, Array<{ name: string; type: string; nullable: boolean }>>>();
          for (const row of result.rows) {
            if (!schemaMap.has(row.s)) schemaMap.set(row.s, new Map());
            if (!schemaMap.get(row.s)!.has(row.t)) schemaMap.get(row.s)!.set(row.t, []);
            schemaMap.get(row.s)!.get(row.t)!.push({ name: row.c, type: row.type, nullable: row.n === 'YES' });
          }
          return [...schemaMap].map(([schema, tables]) => ({
            schema,
            tables: [...tables].map(([name, columns]) => ({ name, columns })),
          }));
        } else if (conn.db_type === 'dameng' && conn.dmConnection) {
          const result = await conn.dmConnection.execute(`
            SELECT owner as s, table_name as t, column_name as c, data_type as type, nullable as n
            FROM ALL_TAB_COLUMNS
            WHERE owner NOT IN ('SYS', 'SYSDBA', 'SYSAUDITOR')
            ORDER BY owner, table_name, column_id
          `);
          const schemaMap = new Map<string, Map<string, Array<{ name: string; type: string; nullable: boolean }>>>();
          for (const row of (result.rows || [])) {
            const s = row[0] as string;
            const t = row[1] as string;
            const c = row[2] as string;
            const type = row[3] as string;
            const n = row[4] as string;
            if (!schemaMap.has(s)) schemaMap.set(s, new Map());
            if (!schemaMap.get(s)!.has(t)) schemaMap.get(s)!.set(t, []);
            schemaMap.get(s)!.get(t)!.push({ name: c, type, nullable: n === 'Y' || n === 'YES' });
          }
          return [...schemaMap].map(([schema, tables]) => ({
            schema,
            tables: [...tables].map(([name, columns]) => ({ name, columns })),
          }));
        } else if (conn.db_type === 'oracle' && conn.oracleConnection) {
          const result = await conn.oracleConnection.execute(`
            SELECT owner as s, table_name as t, column_name as c, data_type as type, nullable as n
            FROM ALL_TAB_COLUMNS
            WHERE owner NOT IN ('SYS', 'SYSTEM', 'OUTLN', 'DBSNMP', 'XDB', 'APPQOSSYS', 'ORACLE_OCM', 'GSMADMIN_INTERNAL')
            ORDER BY owner, table_name, column_id
          `);
          const schemaMap = new Map<string, Map<string, Array<{ name: string; type: string; nullable: boolean }>>>();
          for (const row of (result.rows || [])) {
            const s = String(row[0] || '');
            const t = String(row[1] || '');
            const c = String(row[2] || '');
            const type = String(row[3] || '');
            const n = String(row[4] || '');
            if (!schemaMap.has(s)) schemaMap.set(s, new Map());
            if (!schemaMap.get(s)!.has(t)) schemaMap.get(s)!.set(t, []);
            schemaMap.get(s)!.get(t)!.push({ name: c, type, nullable: n === 'Y' || n === 'YES' });
          }
          return [...schemaMap].map(([schema, tables]) => ({
            schema,
            tables: [...tables].map(([name, columns]) => ({ name, columns })),
          }));
        }
        return null;
      } catch (error) {
        issue = classifyQuerySourceIssue(error);
        console.error(`获取结构目录失败：${id}`, issue);
        return null;
      }
    }, 'getSchemaObjects');
    if (objects === null) onUnavailable?.(issue);
    return objects;
  }

  /**
   * 查询性能分析（QAN）— 按指纹聚合的 TOP N 查询
   */
  async getQueryAnalytics(id: number, limit: number = 20, onReadError?: (issue: QueryReadIssue) => void): Promise<Array<{
    fingerprint: string;
    sql_text?: string | null;
    calls: number;
    avg_time_ms: number;
    max_time_ms: number;
    total_time_ms: number;
    rows_examined: number;
  }> | null> {
    return this._withAutoReconnect(id, async (conn) => {
      try {
        if (conn.db_type === 'mysql' && conn.pool) {
          // Samples must be complete and refer to the connection's current schema.
          // DIGEST_TEXT is normalized and cannot be used as executable SQL.
          const sample = `IF(OCTET_LENGTH(QUERY_SAMPLE_TEXT) < @@performance_schema_max_sql_text_length
                    AND (SCHEMA_NAME <=> DATABASE()), QUERY_SAMPLE_TEXT, NULL)`;
          const query = (sampleExpression: string) => conn.pool!.query<RowDataPacket[]>(
            `SELECT DIGEST_TEXT as fingerprint, ${sampleExpression} as sql_text, COUNT_STAR as calls,
                    ROUND(AVG_TIMER_WAIT/1000000000, 2) as avg_time_ms,
                    ROUND(MAX_TIMER_WAIT/1000000000, 2) as max_time_ms,
                    ROUND(SUM_TIMER_WAIT/1000000000, 2) as total_time_ms,
                    SUM_ROWS_EXAMINED as rows_examined
             FROM performance_schema.events_statements_summary_by_digest
             WHERE DIGEST_TEXT IS NOT NULL AND SCHEMA_NAME NOT IN ('mysql','sys','performance_schema')
             ORDER BY SUM_TIMER_WAIT DESC LIMIT ?`,
            [limit]
          );
          let rows: RowDataPacket[];
          try {
            [rows] = await query(sample);
          } catch (error: any) {
            // MySQL versions without QUERY_SAMPLE_TEXT still provide statistics.
            if (error.code !== 'ER_BAD_FIELD_ERROR' && error.code !== 'ER_UNKNOWN_SYSTEM_VARIABLE') throw error;
            [rows] = await query('NULL');
          }
          const hasPlaceholder = (node: any): boolean => {
            if (!node || typeof node !== 'object') return false;
            if (node.type === 'origin' && node.value === '?') return true;
            return Object.values(node).some(hasPlaceholder);
          };
          return rows.map(r => {
            const classification = typeof r.sql_text === 'string' ? classifySql(r.sql_text, 'mysql') : null;
            return { ...r, fingerprint: r.fingerprint || '', sql_text:
              classification?.commandType === 'read' && !hasPlaceholder(classification.ast) ? r.sql_text : null,
            };
          }) as any;
        } else if (conn.db_type === 'postgresql' && conn.pgClient) {
          const result = await conn.pgClient.query(
            `SELECT query as fingerprint, calls,
                    ROUND(mean_exec_time::numeric, 2) as avg_time_ms,
                    ROUND(max_exec_time::numeric, 2) as max_time_ms,
                    ROUND(total_exec_time::numeric, 2) as total_time_ms,
                    rows as rows_examined
             FROM pg_stat_statements
             WHERE query NOT LIKE '%pg_stat%'
             ORDER BY total_exec_time DESC LIMIT $1`,
            [limit]
          );
          // pg_stat_statements contains normalized SQL with unbound $n parameters.
          return result.rows.map(r => ({ ...r, fingerprint: r.fingerprint || '', sql_text: null }));
        } else if (conn.db_type === 'oracle' && conn.oracleConnection) {
          return await this.getOracleQueryAnalytics(conn, limit);
        } else if (conn.db_type === 'dameng' && conn.dmConnection) {
          return await this.getDamengQueryAnalytics(conn, limit);
        }
        onReadError?.('source-unavailable');
        return null;
      } catch (error) {
        const issue = classifyQanReadError(error);
        console.error(`获取 QAN 数据失败：${id}`, issue);
        onReadError?.(issue);
        return null;
      }
    }, 'getQueryAnalytics');
  }

  /**
   * 获取 SQL 执行计划
   */
  async getExplainPlan(id: number, sql: string): Promise<string | null> {
    return this._withAutoReconnect(id, async (conn) => {
      const safeSql = this.validateExplainSql(sql, conn.db_type);
      if (!safeSql) return null;
      if (conn.db_type === 'mysql' && conn.pool) {
        return this.getMySQLExplainPlan(conn, safeSql);
      } else if (conn.db_type === 'postgresql' && conn.pgClient) {
        return this.getPostgreSQLExplainPlan(conn, safeSql);
      } else if (conn.db_type === 'oracle' && conn.oraclePool) {
        return this.getOracleExplainPlan(conn, safeSql);
      } else if (conn.db_type === 'dameng' && conn.dmConnection) {
        return this.getDamengExplainPlan(conn, safeSql);
      }
      return null;
    }, 'getExplainPlan');
  }

  /**
   * 获取 SQL 执行计划（JSON 格式）
   */
  async getExplainPlanJson(id: number, sql: string, database?: string): Promise<{ plan: any; db_type: string } | null> {
    return this._withAutoReconnect(id, async (conn) => {
      const dbType = conn.db_type;
      const safeSql = this.validateExplainSql(sql, dbType);
      if (!safeSql) return null;
      const selectedDatabase = typeof database === 'string' && database.trim() ? database.trim() : undefined;

      if (dbType === 'mysql' && conn.pool) {
        const connection = await conn.pool.getConnection();
        let discard = false;
        const discardConnection = () => {
          discard = true;
          if (typeof connection.destroy === 'function') connection.destroy();
          else connection.release();
        };
        try {
          if (selectedDatabase) {
            if (/[\0\r\n]/.test(selectedDatabase)) throw new Error('数据库名称无效');
            await connection.query('USE `' + selectedDatabase.replace(/`/g, '``') + '`');
          }
          await connection.query(`SET SESSION max_execution_time = ${EXPLAIN_TIMEOUT_MS}`);
          const [result] = await connection.query<RowDataPacket[]>(`EXPLAIN FORMAT=JSON ${safeSql}`);
          // MySQL returns [{ "EXPLAIN": "{...json...}" }] — parse the nested JSON string
          const raw = (result as any[])[0]?.EXPLAIN;
          return { plan: typeof raw === 'string' ? JSON.parse(raw) : raw, db_type: 'mysql' };
        } catch (error: any) {
          console.error(`获取 MySQL EXPLAIN JSON 失败：${conn.id}`, error);
          return { plan: { error: error.message }, db_type: 'mysql' };
        } finally {
          await connection.query('SET SESSION max_execution_time = 0').catch(() => undefined);
          const defaultDatabase = conn.config?.database;
          if (!discard && selectedDatabase && selectedDatabase !== defaultDatabase) {
            if (!defaultDatabase) {
              discardConnection();
            } else {
              try {
                await connection.query('USE `' + defaultDatabase.replace(/`/g, '``') + '`');
              } catch {
                discardConnection();
              }
            }
          }
          if (!discard) connection.release();
        }
      } else if (dbType === 'postgresql' && conn.pgClient) {
        if (selectedDatabase && conn.config?.database && selectedDatabase !== conn.config.database) {
          return {
            plan: {
              error: `PostgreSQL 当前连接已固定到数据库 "${conn.config.database}"，不支持直接切换到 "${selectedDatabase}" 执行 EXPLAIN，请使用目标数据库对应的实例配置`,
            },
            db_type: 'postgresql',
          };
        }
        return this.serializeExplain(conn.id, async () => {
          let transactionStarted = false;
          try {
            await conn.pgClient!.query('BEGIN READ ONLY');
            transactionStarted = true;
            await conn.pgClient!.query(`SET LOCAL statement_timeout = ${EXPLAIN_TIMEOUT_MS}`);
            const result = await conn.pgClient!.query(`EXPLAIN (FORMAT JSON) ${safeSql}`);
            await conn.pgClient!.query('COMMIT');
            transactionStarted = false;
            return { plan: result.rows[0]?.['QUERY PLAN'] || [], db_type: 'postgresql' };
          } catch (error: any) {
            if (transactionStarted) await conn.pgClient!.query('ROLLBACK').catch(() => undefined);
            console.error(`获取 PG EXPLAIN JSON 失败：${conn.id}`, error);
            return { plan: { error: error.message }, db_type: 'postgresql' };
          }
        });
      } else if (dbType === 'oracle' && conn.oracleConnection) {
        let restoreSchema: string | null = null;
        const connection = conn.oraclePool ? await conn.oraclePool.getConnection() : conn.oracleConnection;
        try {
          if (selectedDatabase) {
            if (/[\0\r\n]/.test(selectedDatabase)) throw new Error('Schema 名称无效');
            const current = await connection.execute(
              "SELECT SYS_CONTEXT('USERENV','CURRENT_SCHEMA') FROM DUAL",
              [],
              { maxRows: 1, autoCommit: false },
            );
            const firstRow = current?.rows?.[0];
            const currentVal = Array.isArray(firstRow) ? firstRow[0] : firstRow ? Object.values(firstRow)[0] : null;
            restoreSchema = typeof currentVal === 'string' && currentVal.trim() ? currentVal.trim() : null;
            if (!restoreSchema || restoreSchema.toUpperCase() !== selectedDatabase.toUpperCase()) {
              await connection.execute(`ALTER SESSION SET CURRENT_SCHEMA = "${selectedDatabase.replace(/"/g, '""')}"`, [], { autoCommit: false });
            }
          }
          const textPlan = await this.getOracleExplainPlan({ ...conn, oracleConnection: connection, oraclePool: undefined }, safeSql);
          if (!textPlan || textPlan.startsWith('获取执行计划失败：') || textPlan.startsWith('执行计划无法生成：')) {
            return { plan: { error: textPlan || '获取 Oracle 执行计划失败' }, db_type: 'oracle' };
          }
          return { plan: { query_plan: { operation: 'EXPLAIN', text: textPlan } }, db_type: 'oracle' };
        } catch (error: any) {
          return { plan: { error: error.message }, db_type: 'oracle' };
        } finally {
          if (restoreSchema && selectedDatabase && restoreSchema.toUpperCase() !== selectedDatabase.toUpperCase()) {
            await connection.execute(`ALTER SESSION SET CURRENT_SCHEMA = "${restoreSchema.replace(/"/g, '""')}"`, [], { autoCommit: false }).catch(() => undefined);
          }
          if (conn.oraclePool) await connection.close().catch(() => undefined);
        }
      } else if (dbType === 'dameng' && conn.dmConnection) {
        let restoreSchema: string | null = null;
        try {
          if (selectedDatabase) {
            if (/[\0\r\n]/.test(selectedDatabase)) throw new Error('Schema 名称无效');
            const current = await conn.dmConnection.execute(
              "SELECT SYS_CONTEXT('USERENV','CURRENT_SCHEMA') FROM DUAL",
              [],
              { maxRows: 1, autoCommit: true },
            );
            const firstRow = current?.rows?.[0];
            const currentVal = Array.isArray(firstRow) ? firstRow[0] : firstRow ? Object.values(firstRow)[0] : null;
            restoreSchema = typeof currentVal === 'string' && currentVal.trim() ? currentVal.trim() : null;
            await conn.dmConnection.execute(`SET SCHEMA "${selectedDatabase.replace(/"/g, '""')}"`, [], { autoCommit: true });
          }
          const textPlan = await this.getDamengExplainPlan(conn, safeSql);
          if (!textPlan || textPlan.startsWith('获取执行计划失败：') || textPlan.startsWith('执行计划仅支持')) {
            return { plan: { error: textPlan || '获取达梦执行计划失败' }, db_type: 'dameng' };
          }
          return { plan: { query_plan: { operation: 'EXPLAIN', text: String(textPlan) } }, db_type: 'dameng' };
        } catch (error: any) {
          return { plan: { error: error.message }, db_type: 'dameng' };
        } finally {
          if (restoreSchema) {
            await conn.dmConnection.execute(`SET SCHEMA "${restoreSchema.replace(/"/g, '""')}"`, [], { autoCommit: true }).catch(() => undefined);
          }
        }
      }

      return { plan: { error: `EXPLAIN JSON 不支持此数据库类型: ${dbType}` }, db_type: dbType };
    }, 'getExplainPlanJson');
  }

  /**
   * 获取 MySQL 执行计划
   */
  private async getMySQLExplainPlan(conn: DatabaseConnection, sql: string): Promise<string | null> {
    if (!conn.pool) return null;

    const connection = await conn.pool.getConnection();
    try {
      await connection.query(`SET SESSION max_execution_time = ${EXPLAIN_TIMEOUT_MS}`);
      const [result] = await connection.query<RowDataPacket[]>(`EXPLAIN ${sql}`);

      // 格式化为文本格式
      let output = 'MySQL 执行计划:\n';
      output += '='.repeat(80) + '\n';

      for (const row of result) {
        output += `ID: ${row.id || 'N/A'}\n`;
        output += `  表：${row.table || 'N/A'}\n`;
        output += `  类型：${row.type || row.access_type || 'N/A'}\n`;
        output += `  可能的键：${row.possible_keys || 'N/A'}\n`;
        output += `  使用的键：${row.key || 'N/A'}\n`;
        output += `  键长度：${row.key_len || 'N/A'}\n`;
        output += `  引用：${row.ref || 'N/A'}\n`;
        output += `  行数：${row.rows || 'N/A'}\n`;
        output += `  额外信息：${row.Extra || 'N/A'}\n`;
        output += '-'.repeat(40) + '\n';
      }

      return output;
    } catch (error) {
      console.error(`获取 MySQL 执行计划失败：${conn.id}`, error);
      return `获取执行计划失败：${error instanceof Error ? error.message : '未知错误'}`;
    } finally {
      await connection.query('SET SESSION max_execution_time = 0').catch(() => undefined);
      connection.release();
    }
  }

  /**
   * 获取 PostgreSQL 执行计划
   */
  private async getPostgreSQLExplainPlan(conn: DatabaseConnection, sql: string): Promise<string | null> {
    if (!conn.pgClient) return null;

    return this.serializeExplain(conn.id, async () => {
      let transactionStarted = false;
      try {
        await conn.pgClient!.query('BEGIN READ ONLY');
        transactionStarted = true;
        await conn.pgClient!.query(`SET LOCAL statement_timeout = ${EXPLAIN_TIMEOUT_MS}`);
        const result = await conn.pgClient!.query(`EXPLAIN ${sql}`);

        // PostgreSQL 返回的是文本格式的执行计划
        let output = 'PostgreSQL 执行计划:\n';
        output += '='.repeat(80) + '\n';

        for (const row of result.rows) {
          output += row['QUERY PLAN'] || row.query_plan || JSON.stringify(row) + '\n';
        }

        await conn.pgClient!.query('COMMIT');
        transactionStarted = false;
        return output;
      } catch (error) {
        if (transactionStarted) await conn.pgClient!.query('ROLLBACK').catch(() => undefined);
        console.error(`获取 PostgreSQL 执行计划失败：${conn.id}`, error);
        return `获取执行计划失败：${error instanceof Error ? error.message : '未知错误'}`;
      }
    });
  }

  /**
   * 获取 Oracle 执行计划
   */
  private async getOracleExplainPlan(conn: DatabaseConnection, sql: string): Promise<string | null> {
    if (!conn.oracleConnection) return null;
    return this.serializeExplain(conn.id, async () => {
      const connection = conn.oraclePool ? await conn.oraclePool.getConnection() : conn.oracleConnection!;
      const previousCallTimeout = connection.callTimeout;
      try {
        connection.callTimeout = EXPLAIN_TIMEOUT_MS;
        const planId = `P${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`.replace(/[^A-Za-z0-9_]/g, '');

        try {
          await connection.execute(`DELETE FROM PLAN_TABLE WHERE STATEMENT_ID = :id`, [planId]);
          // Oracle forbids bind variables in EXPLAIN PLAN SET STATEMENT_ID = '...' (ORA-01036).
          // planId is internally generated and strictly alphanumeric.
          await connection.execute(`EXPLAIN PLAN SET STATEMENT_ID = '${planId}' FOR ${sql}`);
        } catch (planTableError) {
          const msg = (planTableError as Error).message || '';
          if (msg.includes('ORA-00942') || msg.includes('PLAN_TABLE') || msg.includes('table or view does not exist')) {
            return `执行计划无法生成：PLAN_TABLE 不存在。\n请 DBA 运行 @$ORACLE_HOME/rdbms/admin/utlxplan.sql 创建 PLAN_TABLE。\n\n或者使用 DBMS_XPLAN.DISPLAY_CURSOR 查看最近执行计划：\nSELECT * FROM TABLE(DBMS_XPLAN.DISPLAY_CURSOR());`;
          }
          throw planTableError;
        }

        const result = await connection.execute(`
          SELECT * FROM TABLE(DBMS_XPLAN.DISPLAY(null, :id, 'ALL'))
        `, [planId]);

        let output = 'Oracle 执行计划:\n';
        output += '='.repeat(80) + '\n';
        for (const row of result.rows) {
          const planLine = row[0] as string || (row as any).PLAN_TABLE_OUTPUT as string;
          if (planLine) output += planLine + '\n';
        }
        return output;
      } catch (error) {
        console.error(`获取 Oracle 执行计划失败：${conn.id}`, error);
        return `获取执行计划失败：${error instanceof Error ? error.message : '未知错误'}`;
      } finally {
        await connection.rollback().catch(() => undefined);
        connection.callTimeout = previousCallTimeout;
        if (conn.oraclePool) await connection.close().catch(() => undefined);
      }
    });
  }

  /**
   * 获取达梦数据库执行计划
   */
  private async getDamengExplainPlan(conn: DatabaseConnection, sql: string): Promise<string | null> {
    if (!conn.dmConnection) return null;

    return this.serializeExplain(conn.id, async () => {
      try {
        // 验证 SQL 为 SELECT 或 WITH 查询（防止 SQL 注入）
        const normalized = sql.trim().toUpperCase();
        if (!/^SELECT\s/.test(normalized) && !/^WITH\s/.test(normalized)) {
          return '执行计划仅支持 SELECT / WITH 查询';
        }
        // 防御性检查：拒绝包含分号或 DML/DDL 关键字的 SQL
        if (/[;]/.test(sql) || /\b(DROP\s|DELETE\s|INSERT\s|UPDATE\s|ALTER\s|CREATE\s|TRUNCATE\s)/i.test(sql)) {
          return '执行计划仅支持 SELECT / WITH 查询';
        }

        // DM8 natively executes `EXPLAIN <query>` and returns the formatted plan string
        // in dmdb's wire-protocol `lastExecInfo.explain` (or `result.rows` in future versions)
        // without requiring Oracle's PLAN_TABLE / STATEMENT_ID / DBMS_XPLAN (S3-DM-01).
        const dmConn = conn.dmConnection as any;
        const result = await conn.dmConnection.execute(`EXPLAIN ${sql}`);
        const wireExplain = typeof dmConn?.lastExecInfo?.explain === 'string'
          ? dmConn.lastExecInfo.explain.trim()
          : '';

        let output = '达梦数据库执行计划:\n';
        output += '='.repeat(80) + '\n';

        if (wireExplain) {
          output += wireExplain + '\n';
        } else if (Array.isArray(result?.rows) && result.rows.length > 0) {
          for (const row of result.rows) {
            const planLine = Array.isArray(row)
              ? row.filter((v: unknown) => v !== null && v !== undefined).map(String).join(' ')
              : (row as any).PLAN_TABLE_OUTPUT || Object.values(row as Record<string, unknown>).map(String).join(' ');
            if (planLine) {
              output += planLine + '\n';
            }
          }
        } else {
          return '获取执行计划失败：达梦未返回执行计划文本';
        }

        return output;
      } catch (error) {
        console.error(`获取达梦执行计划失败：${conn.id}`, error);
        return `获取执行计划失败：${error instanceof Error ? error.message : '未知错误'}`;
      } finally {
        await conn.dmConnection!.rollback().catch(() => undefined);
      }
    });
  }

  /**
   * 获取活动会话列表
   */
  async getActiveSessions(id: number, onUnavailable?: (issue: QueryReadIssue) => void): Promise<any[] | null> {
    let issue: QueryReadIssue = 'not-connected';
    const rows = await this._withAutoReconnect(id, async (conn) => {
      issue = 'source-unavailable';
      try {
        if (conn.db_type === 'mysql') {
          return await this.getMySQLActiveSessions(conn);
        } else if (conn.db_type === 'postgresql') {
          return await this.getPostgreSQLActiveSessions(conn);
        } else if (conn.db_type === 'oracle' && conn.oraclePool) {
          return await this.getOracleActiveSessions(conn);
        } else if (conn.db_type === 'dameng' && conn.dmConnection) {
          return await this.getDamengActiveSessions(conn);
        }
        return null;
      } catch (error) {
        console.error(`获取活动会话失败：${id}`, error);
        issue = classifyQuerySourceIssue(error);
        return null;
      }
    }, 'getActiveSessions');
    if (rows === null) onUnavailable?.(issue);
    return rows;
  }

  /**
   * 获取 MySQL 活动会话
   */
  private async getMySQLActiveSessions(conn: DatabaseConnection): Promise<any[] | null> {
    if (!conn.pool) return null;

    const [rows] = await conn.pool.execute<RowDataPacket[]>(`
      SELECT
        ID as id,
        USER as \`user\`,
        HOST as host,
        DB as \`database\`,
        COMMAND as command,
        TIME as time_seconds,
        STATE as state,
        INFO as query
      FROM information_schema.PROCESSLIST
      WHERE COMMAND != 'Sleep'
        AND ID != CONNECTION_ID()
      ORDER BY TIME DESC
      LIMIT 50
    `);

    return rows.map((row: any) => ({
      id: row.id,
      user: row.user,
      host: row.host,
      database: row.database || null,
      command: row.command,
      time_seconds: Number(row.time_seconds) || 0,
      state: row.state,
      query: row.query?.substring(0, 200) || null,
    }));
  }

  /**
   * 获取 PostgreSQL 活动会话
   */
  private async getPostgreSQLActiveSessions(conn: DatabaseConnection): Promise<any[] | null> {
    if (!conn.pgClient) return null;

    const result = await conn.pgClient.query(`
      SELECT
        pid as id,
        usename as user,
        client_addr as host,
        datname as db,
        state,
        extract(epoch from (now() - query_start))::int as time_seconds,
        left(query, 200) as query
      FROM pg_stat_activity
      WHERE state = 'active'
        AND pid != pg_backend_pid()
      ORDER BY query_start ASC
      LIMIT 50
    `);

    return result.rows.map((row: any) => ({
      id: row.id,
      user: row.user,
      host: row.host,
      database: row.db,
      command: row.state,
      time_seconds: row.time_seconds || 0,
      state: row.state,
      query: row.query,
    }));
  }

  /**
   * 获取 Oracle/Dameng 活动会话
   */
  private async getOracleActiveSessions(conn: DatabaseConnection): Promise<any[] | null> {
    if (!conn.oracleConnection) return null;

    const result = await conn.oracleConnection.execute(`
        SELECT * FROM (
          SELECT
            s.sid as id,
            s.serial# as serial_num,
            s.username,
            s.machine as host,
            s.program,
            s.status as state,
            s.sql_id,
            NULL as query,
            s.last_call_et as time_seconds
          FROM V$SESSION s
          WHERE s.status = 'ACTIVE'
            AND s.type = 'USER'
          ORDER BY s.last_call_et DESC
        ) WHERE ROWNUM <= 50
    `);

    return (result.rows || []).map((row: any) => ({
      id: row[0],
      serial_num: row[1],
      user: row[2],
      host: row[3],
      program: row[4],
      command: row[5],
      time_seconds: row[8] || 0,
      state: row[5],
      query: row[7]?.substring(0, 200) || null,
    }));
  }

  /**
   * 获取达梦活动会话 - 使用 conn.dmConnection 查询 V$SESSIONS
   */
  private async getDamengActiveSessions(conn: DatabaseConnection): Promise<any[] | null> {
    if (!conn.dmConnection) return null;

    const result = await conn.dmConnection.execute(`
      SELECT
        s.SESS_ID as id,
        s.USER_NAME as username,
        s.CLNT_HOST as host,
        s.APPNAME as program,
        s.STATE as state,
        s.SQL_TEXT as query,
        DATEDIFF(SECOND, s.LAST_SEND_TIME, SYSDATE) as time_seconds
      FROM V$SESSIONS s
      WHERE s.STATE = 'ACTIVE'
        AND s.SESS_ID != SESSID()
      ORDER BY s.LAST_SEND_TIME DESC NULLS LAST
      FETCH FIRST 50 ROWS ONLY
    `);

    return (result.rows || []).map((row: any) => ({
      id: row[0],
      serial_num: null,
      user: row[1],
      username: row[1],
      host: row[2],
      program: row[3],
      state: row[4],
      sql_id: null,
      query: row[5],
      time_seconds: row[6],
    }));
  }

  /**
   * 获取容量信息
   */
  async getCapacityInfo(id: number, onUnavailable?: (issue: QueryReadIssue) => void): Promise<any | null> {
    let issue: QueryReadIssue = 'not-connected';
    const capacity = await this._withAutoReconnect(id, async (conn) => {
      issue = 'source-unavailable';
      try {
        if (conn.db_type === 'mysql') {
          return await this.getMySQLCapacity(conn);
        } else if (conn.db_type === 'postgresql') {
          return await this.getPostgreSQLCapacity(conn);
        } else if (conn.db_type === 'oracle' && conn.oraclePool) {
          return await this.getOracleCapacity(conn);
        } else if (conn.db_type === 'dameng' && conn.dmConnection) {
          return await this.getDamengCapacity(conn);
        }
        return null;
      } catch (error) {
        issue = classifyQuerySourceIssue(error);
        console.error(`获取容量信息失败：${id}`, issue);
        return null;
      }
    }, 'getCapacityInfo');
    if (capacity === null) onUnavailable?.(issue);
    return capacity;
  }

  /**
   * 获取 MySQL 容量信息
   */
  private async getMySQLCapacity(conn: DatabaseConnection): Promise<any> {
    if (!conn.pool) return null;

    let dbSizeRows: RowDataPacket[] | undefined;
    try {
      [dbSizeRows] = await conn.pool.execute<RowDataPacket[]>(`
        SELECT table_schema AS db_name,
               ROUND(SUM(data_length + index_length) / 1073741824, 2) AS size_gb,
               SUM(data_length + index_length) AS size_bytes, COUNT(*) AS table_count
        FROM information_schema.tables
        WHERE table_schema NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')
        GROUP BY table_schema
        ORDER BY size_gb DESC
      `);
    } catch {
      // Top tables are read separately so a failure does not erase successful details.
    }

    let tableRows: RowDataPacket[] = [];
    let detailsUnavailable = false;
    try {
      [tableRows] = await conn.pool.execute<RowDataPacket[]>(`
        SELECT table_name AS name, table_schema AS db_name,
               ROUND((data_length + index_length) / 1073741824, 2) AS size_gb, table_rows AS row_count
        FROM information_schema.tables
        WHERE table_schema NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')
        ORDER BY (data_length + index_length) DESC
        LIMIT 20
      `);
    } catch {
      detailsUnavailable = true;
    }

    // 获取最大的表
    const totalBytes = dbSizeRows?.reduce((sum, row) => sum + Number(row.size_bytes || 0), 0);

    return {
      observed_at: new Date().toISOString(),
      source: 'MySQL information_schema.TABLES（实时读取，统计值可能为估算）',
      scope: '当前账号可见的全部非系统库；包含表/视图元数据；总量含数据与索引，Top 20 为子集',
      ...(detailsUnavailable ? { details_unavailable: true } : {}),
      ...(totalBytes === undefined ? {} : { total_size_gb: Math.round(totalBytes / 1073741824 * 100) / 100 }),
      databases: (dbSizeRows ?? []).map((row: any) => ({
        name: row.db_name,
        size_gb: Number(row.size_gb),
        table_count: Number(row.table_count),
      })),
      top_tables: tableRows.map((row: any) => ({
        name: row.name,
        size_gb: Number(row.size_gb),
        row_count: Number(row.row_count),
      })),
    };
  }

  /**
   * 获取 PostgreSQL 容量信息
   */
  private async getPostgreSQLCapacity(conn: DatabaseConnection): Promise<any> {
    if (!conn.pgClient) return null;

    const capacity = {
      observed_at: new Date().toISOString(),
      source: 'PostgreSQL pg_database_size(current_database())',
      scope: '当前连接数据库的物理文件；最大表为当前库内观测子集',
    };
    let database: { name: string; size: string; size_gb: string } | undefined;
    try {
      const result = await conn.pgClient.query(`
        SELECT current_database() AS name,
               pg_size_pretty(pg_database_size(current_database())) AS size,
               ROUND(pg_database_size(current_database()) / 1073741824.0, 2) AS size_gb
      `);
      database = result.rows[0];
    } catch {
      // Table details may still be readable independently.
    }
    let tableCount: number | undefined;
    let tables: Array<{ name: string; size_gb: number; pretty_size: string; row_count: number }> = [];
    let detailsUnavailable = false;
    try {
      const result = await conn.pgClient.query(`
        SELECT COUNT(*) AS tc FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname NOT IN ('pg_catalog', 'pg_toast', 'information_schema') AND c.relkind = 'r'
      `);
      tableCount = Number(result.rows[0]?.tc);
    } catch {
      detailsUnavailable = true;
    }
    try {
      const result = await conn.pgClient.query(`
        SELECT schemaname || '.' || relname AS name, pg_size_pretty(pg_total_relation_size(relid)) AS size,
               ROUND(pg_total_relation_size(relid) / 1073741824.0, 2) AS size_gb, n_live_tup AS row_count
        FROM pg_stat_user_tables
        ORDER BY pg_total_relation_size(relid) DESC
        LIMIT 20
      `);
      tables = result.rows.map(row => ({
        name: row.name, size_gb: Number(row.size_gb), pretty_size: row.size, row_count: Number(row.row_count),
      }));
    } catch {
      detailsUnavailable = true;
    }
    return {
      ...capacity,
      ...(database ? { total_size_gb: Number(database.size_gb) } : {}),
      ...(detailsUnavailable ? { details_unavailable: true } : {}),
      databases: database ? [{
        name: database.name, size_gb: Number(database.size_gb), pretty_size: database.size, table_count: tableCount,
      }] : [],
      top_tables: tables,
    };
  }

  /**
   * 查询 Oracle 所有表空间（含系统）的实际用量总和
   * = 数据文件总大小 - 空闲空间
   * 统一口径，所有消费者共用此方法
   */
  private async _queryOracleTablespaceUsage(conn: DatabaseConnection): Promise<number | null> {
    if (!conn.oracleConnection) return null;
    try {
      const result = await conn.oracleConnection.execute(`
        SELECT ROUND((SUM(df.bytes) - NVL(SUM(fs.free_bytes), 0)) / 1024 / 1024 / 1024, 2)
        FROM DBA_DATA_FILES df
        LEFT JOIN (
          SELECT tablespace_name, SUM(bytes) as free_bytes
          FROM DBA_FREE_SPACE GROUP BY tablespace_name
        ) fs ON fs.tablespace_name = df.tablespace_name
      `);
      return (result.rows?.[0]?.[0] as number) ?? null;
    } catch {
      return null;
    }
  }

  /**
   * 获取 Oracle/Dameng 容量信息
   */
  private async getOracleCapacity(conn: DatabaseConnection): Promise<any> {
    if (!conn.oracleConnection) return null;

    return this.getVendorCapacity(conn.oracleConnection, 'Oracle', false);
  }

  /** 达梦容量来自当前数据库的永久数据文件。 */
  private async getDamengCapacity(conn: DatabaseConnection): Promise<any> {
    if (!conn.dmConnection) return null;
    return this.getVendorCapacity(conn.dmConnection, '达梦', true);
  }

  private async getVendorCapacity(
    connection: { execute: (sql: string) => Promise<{ rows?: any[] }> },
    engine: 'Oracle' | '达梦', ownedSegmentsOnly: boolean,
  ) {
    const toGiB = (bytes: number) => Math.round(bytes / 1073741824 * 100) / 100;
    let tablespaces: Array<{ name: string; size_gb: number; max_size_gb: number; usage_percent: number; size_bytes: number }> = [];
    let totalBytes: number | undefined;
    try {
      const result = await connection.execute(`
        SELECT TABLESPACE_NAME, SUM(BYTES) AS allocated_bytes,
               SUM(CASE WHEN AUTOEXTENSIBLE = 'YES' AND MAXBYTES > BYTES THEN MAXBYTES ELSE BYTES END) AS max_bytes
        FROM DBA_DATA_FILES
        GROUP BY TABLESPACE_NAME
        ORDER BY allocated_bytes DESC
      `);
      tablespaces = (result.rows ?? []).map(row => {
        const allocated = Number(row[1]);
        const maximum = Number(row[2]);
        return {
          name: row[0], size_bytes: allocated, size_gb: toGiB(allocated), max_size_gb: toGiB(maximum),
          usage_percent: maximum > 0 ? Math.round(allocated / maximum * 1000) / 10 : 0,
        };
      });
      totalBytes = tablespaces.reduce((sum, row) => sum + row.size_bytes, 0);
    } catch {
      // Missing file metadata means unknown even if segment details are readable.
    }

    let topTables: Array<{ name: string; size_gb: number; type: string }> = [];
    let detailsUnavailable = false;
    try {
      const segments = `
        SELECT OWNER || '.' || SEGMENT_NAME, SEGMENT_TYPE,
               ROUND(SUM(BYTES) * 1.0 / 1073741824, 2) AS size_gb
        FROM DBA_SEGMENTS
        WHERE SEGMENT_TYPE IN ('TABLE','INDEX') ${ownedSegmentsOnly ? 'AND OWNER = USER' : ''}
        GROUP BY OWNER, SEGMENT_NAME, SEGMENT_TYPE
        ORDER BY size_gb DESC
      `;
      // Oracle 11g applies ROWNUM to the ordered result.
      const result = await connection.execute(engine === 'Oracle'
        ? `SELECT * FROM (${segments}) WHERE ROWNUM <= 20 ORDER BY size_gb DESC`
        : `${segments} FETCH FIRST 20 ROWS ONLY`);
      topTables = (result.rows ?? []).map(row => ({ name: row[0], type: row[1], size_gb: Number(row[2]) }));
    } catch {
      detailsUnavailable = true;
    }
    return {
      observed_at: new Date().toISOString(),
      source: `${engine} DBA_DATA_FILES 永久数据文件分配空间`,
      scope: ownedSegmentsOnly ? '当前数据库，含系统表空间；段明细限当前账号所属对象'
        : '当前连接容器，含系统表空间；段明细为账号可见的表或索引',
      ...(totalBytes === undefined ? {} : { total_size_gb: toGiB(totalBytes) }),
      ...(detailsUnavailable ? { details_unavailable: true } : {}),
      tablespaces,
      top_tables: topTables,
    };
  }

  /**
   * 安全日期解析 — 兼容 Oracle/MySQL 各种日期格式
   */
  private _safeDate(val: unknown): string {
    if (!val) return new Date().toISOString();
    const d = new Date(String(val));
    return isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
  }

  /**
   * 获取所有连接
   */
  getAllConnections(): DatabaseConnection[] {
    if (this.persistentConnectionsDisabled) return [];
    return Array.from(this.connections.values()).filter(conn => !instanceAccessLifecycle.isRevoked(conn.id));
  }

  /**
   * 确保连接可用 — 对 connected=false 的连接先尝试重连；
   * 对 connected=true 的连接执行一次存活探测，不可达时触发重连
   */
  async ensureConnectionAlive(id: number): Promise<boolean> {
    if (this.persistentConnectionsDisabled) return false;
    try { await instanceAccessLifecycle.assertAvailable(id); } catch { return false; }
    let conn = this.connections.get(id);
    if (!conn) {
      const established = await this.ensureRegisteredConnection(id);
      if (!established) return false;
      conn = this.connections.get(id);
      if (!conn) return false;
    }
    // Dameng has one shared session. A disconnected flag, a failed probe and the
    // rebuild that follows stay in one ownership so a waiter cannot enter between them.
    if (conn.db_type === 'dameng') {
      return withInstanceExecutionLock(id, () => this.ensureDamengSession(id));
    }
    if (!conn.connected) {
      return this.reconnect(id);
    }
    // connected=true 但需验证连接真的还活着
    const alive = await this.checkConnectionAlive(id);
    if (alive) return true;
    // 连接标记为 alive 但实际已死，尝试重连
    return this.reconnect(id);
  }

  private async ensureDamengSession(id: number): Promise<boolean> {
    const conn = this.connections.get(id);
    if (!conn || conn.db_type !== 'dameng') return false;
    if (conn.connected && conn.dmConnection) {
      if (await this.probeDamengSession(id)) return true;
    }
    return this.reconnect(id);
  }

  private async probeDamengSession(id: number): Promise<boolean> {
    const current = this.connections.get(id);
    if (!current?.dmConnection || current.db_type !== 'dameng') return false;
    try {
      await current.dmConnection.execute('SELECT 1 FROM DUAL');
      current.connected = true;
      return true;
    } catch (error) {
      current.connected = false;
      console.error(`[checkConnectionAlive] 实例 ${id} (${current.name}) 连接不可用:`, error);
      return false;
    }
  }

  /**
   * 检查数据库连接是否存活 — 对每种 DB 类型实际执行一次探测查询
   */
  async checkConnectionAlive(id: number): Promise<boolean> {
    try { await instanceAccessLifecycle.assertAvailable(id); } catch { return false; }
    const conn = this.connections.get(id);
    if (!conn) return false;

    try {
      if (conn.db_type === 'mysql' && conn.pool) {
        const connection = await conn.pool.getConnection();
        try {
          await connection.ping();
        } finally {
          connection.release();
        }
      } else if (conn.db_type === 'postgresql' && conn.pgClient) {
        await conn.pgClient.query('SELECT 1');
      } else if (conn.db_type === 'oracle' && conn.oracleConnection) {
        await conn.oracleConnection.execute('SELECT 1 FROM DUAL');
      } else if (conn.db_type === 'dameng' && conn.dmConnection) {
        // The shared session's default autoCommit commits an open transaction.
        // Wait for the SQL owner, then probe whatever session is current.
        return withInstanceExecutionLock(id, () => this.probeDamengSession(id));
      } else {
        return false;
      }

      conn.connected = true;
      return true;
    } catch (error) {
      conn.connected = false;
      console.error(`[checkConnectionAlive] 实例 ${id} (${conn.name}) 连接不可用:`, error);
      return false;
    }
  }

  /**
   * 重建断开的数据库连接 — 先清理旧连接资源，再重建
   * 当不存在旧连接 entry 时，可通过 fallbackName + fallbackConfig 从头建连
   */
  async reconnect(id: number, fallbackName?: string, fallbackConfig?: DatabaseConfig): Promise<boolean> {
    if (this.persistentConnectionsDisabled) return false;
    try { await instanceAccessLifecycle.assertAvailable(id); } catch { return false; }
    // removeConnection drops the entry before addConnection installs the new session.
    // Monitor tryReconnect then calls back with fallbackConfig while that entry is gone.
    // Locking only when an entry is already Dameng lets that fallback close the session
    // the owner still holds. A live non-Dameng entry stays on the unlocked path.
    if (this.damengRebuildOwnsSession(fallbackConfig, this.connections.get(id))) {
      return withInstanceExecutionLock(id, () => this.replaceConnection(id, fallbackName, fallbackConfig));
    }
    return this.replaceConnection(id, fallbackName, fallbackConfig);
  }

  private damengRebuildOwnsSession(fallbackConfig: DatabaseConfig | undefined, current: DatabaseConnection | undefined): boolean {
    if (current) return current.db_type === 'dameng';
    return fallbackConfig?.db_type === 'dameng';
  }

  private async replaceConnection(id: number, fallbackName?: string, fallbackConfig?: DatabaseConfig): Promise<boolean> {
    try { await instanceAccessLifecycle.assertAvailable(id); } catch { return false; }
    const oldConn = this.connections.get(id);

    if (!oldConn) {
      if (!fallbackName || !fallbackConfig) return false;
      console.log(`[reconnect] 实例 ${id} (${fallbackName}) 无旧连接，尝试从头建连`);
      return this.addConnection(id, fallbackName, fallbackConfig);
    }

    const { name, config } = oldConn;

    // 先彻底清理旧连接
    await this.removeConnection(id);

    // 重建连接
    const success = await this.addConnection(id, fallbackName || name, fallbackConfig || config);
    if (success) {
      console.log(`[reconnect] 实例 ${id} (${name}) 重连成功`);
    } else {
      console.error(`[reconnect] 实例 ${id} (${name}) 重连失败`);
    }
    return success;
  }

  async listDatabases(id: number): Promise<string[] | null> {
    return this._withAutoReconnect(id, async (conn) => {
      if (conn.db_type === 'postgresql' && conn.pgClient) {
        const res = await conn.pgClient.query('SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname');
        return (res.rows || []).map((r: any) => String(r.datname));
      }
      if (conn.db_type === 'mysql' && conn.pool) {
        const [rows] = await conn.pool.query('SHOW DATABASES') as any;
        return (rows || []).map((r: any) => String(r.Database));
      }
      if (conn.db_type === 'oracle' && conn.oracleConnection) {
        const res = await conn.oracleConnection.execute('SELECT USERNAME FROM ALL_USERS ORDER BY USERNAME');
        return (res.rows || []).map((r: any) => String(Array.isArray(r) ? r[0] : r.USERNAME)).filter(Boolean);
      }
      if (conn.db_type === 'dameng' && conn.dmConnection) {
        try {
          const res = await conn.dmConnection.execute("SELECT NAME FROM SYS.SYSOBJECTS WHERE TYPE$='SCH' ORDER BY NAME");
          return (res.rows || []).map((r: any) => String(Array.isArray(r) ? r[0] : r.NAME)).filter(Boolean);
        } catch {
          // Non-DBA Dameng accounts lack SELECT on SYS.SYSOBJECTS ([-5504]); fall back to ALL_USERS / CURRENT_SCHEMA (S3-DM-02).
          try {
            const res = await conn.dmConnection.execute('SELECT USERNAME AS NAME FROM ALL_USERS ORDER BY USERNAME');
            const names = (res.rows || []).map((r: any) => String(Array.isArray(r) ? r[0] : r.NAME)).filter(Boolean);
            if (names.length > 0) return names;
          } catch { /* fall through to current schema */ }
          const cur = await conn.dmConnection.execute("SELECT SYS_CONTEXT('USERENV','CURRENT_SCHEMA') AS NAME FROM DUAL");
          return (cur.rows || []).map((r: any) => String(Array.isArray(r) ? r[0] : r.NAME)).filter(Boolean);
        }
      }
      return [];
    }, 'listDatabases');
  }

  /**
   * 自动重连包装器 — 所有公开查询方法的统一入口
   * 自动处理"连接已死→重连→重试"周期；按需模式下执行完毕立即释放连接。
   */
  private async _withAutoReconnect<T>(
    id: number,
    fn: (conn: DatabaseConnection) => Promise<T | null>,
    methodName: string
  ): Promise<T | null> {
    if (this.onDemandMode) {
      return this.withConnection(id, async (conn) => {
        try {
          return await fn(conn);
        } catch (error) {
          console.error(`[${methodName}] 实例 ${id} 按需查询失败:`, error);
          return null;
        }
      }, { destroyOnError: true });
    }
    try { await instanceAccessLifecycle.assertAvailable(id); } catch { return null; }
    let conn = this.connections.get(id);
    if (!conn) {
      const established = await this.ensureRegisteredConnection(id);
      if (!established) return null;
      conn = this.connections.get(id);
      if (!conn) return null;
    }

    // 第一步：如果 connected 标记为 false，尝试一次重连
    if (!conn.connected) {
      console.log(`[_withAutoReconnect] 实例 ${id} connected=false，尝试重连`);
      await this.reconnect(id);
      conn = this.connections.get(id);
      if (!conn || !conn.connected) return null;
    }

    // 第二步：执行实际查询
    try {
      return await fn(conn);
    } catch (error) {
      // 判断是否为连接相关错误
      const isConnError =
        (error instanceof Error && (
          error.message.includes('ECONNREFUSED') ||
          error.message.includes('ETIMEDOUT') ||
          error.message.includes('EHOSTUNREACH') ||
          error.message.includes('PROTOCOL_CONNECTION_LOST') ||
          error.message.includes('read ECONNRESET') ||
          error.message.includes('Cannot enqueue') ||
          error.message.includes('Connection lost') ||
          error.message.includes('closed connection') ||
          error.message.includes('ORA-03113') ||     // Oracle: end-of-file on communication channel
          error.message.includes('ORA-03135') ||     // Oracle: connection lost contact
          error.message.includes('ORA-00028') ||     // Oracle: your session has been killed
          error.message.includes('socket') ||         // 通用 socket 错误
          error.message.includes('not connected')     // pg: no connection
        ));

      if (!isConnError) {
        // 不是连接错误，如实记录并返回 null
        console.error(`[${methodName}] 实例 ${id} 查询失败（非连接错误）:`, error);
        return null;
      }

      // 是连接错误：标记 disconnected，重连，重试一次
      console.error(`[_withAutoReconnect] 实例 ${id} 连接错误，尝试重连后重试:`, error);
      conn.connected = false;
      await this.reconnect(id);
      conn = this.connections.get(id);
      if (!conn || !conn.connected) return null;

      try {
        return await fn(conn);
      } catch (retryError) {
        console.error(`[${methodName}] 实例 ${id} 重连后重试仍失败:`, retryError);
        return null;
      }
    }
  }
}

// 单例
export const databaseService = new DatabaseService();
