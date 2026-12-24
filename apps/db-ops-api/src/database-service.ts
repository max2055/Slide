import { isManagedMysqlEndpoint } from './monitoring/hertzbeat/database-snapshots.js';
import { instanceAccessLifecycle, cleanupDeadline } from './resources/instance-access-lifecycle.js';
/**
 * 数据库服务模块 - 真实的数据库连接和数据采集
 */
import mysql, { RowDataPacket } from 'mysql2/promise';
import { Client as PgClient } from 'pg';
import oracledb from 'oracledb';
import dmdb from 'dmdb';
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

const CONN_ERROR_PATTERNS = [
  'ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH', 'PROTOCOL_CONNECTION_LOST',
  'read ECONNRESET', 'Cannot enqueue', 'Connection lost', 'closed connection',
  'ORA-03113', 'ORA-03135', 'ORA-00028', 'socket', 'not connected',
] as const;

type SchemaColumn = { name: string; type: string; nullable: boolean };
type SchemaObjectEntry = { schema: string; tables: Array<{ name: string; columns: SchemaColumn[] }> };

function createConnectionRecord(
  id: number,
  name: string,
  config: DatabaseConfig,
  db_type: string,
  handles: Partial<DatabaseConnection> = {},
): DatabaseConnection {
  return {
    id, name, config,
    pool: null, pgClient: null, oracleConnection: null, oraclePool: null, dmConnection: null,
    connected: true, db_type,
    ...handles,
  };
}

function buildSchemaTree(
  columns: Iterable<{ s: string; t: string; c: string; type: string; nullable: boolean }>,
  initialTables?: Iterable<{ s: string; t: string }>,
): SchemaObjectEntry[] {
  const schemaMap = new Map<string, Map<string, SchemaColumn[]>>();
  if (initialTables) {
    for (const { s, t } of initialTables) {
      if (!schemaMap.has(s)) schemaMap.set(s, new Map());
      schemaMap.get(s)!.set(t, []);
    }
  }
  for (const col of columns) {
    if (initialTables) {
      schemaMap.get(col.s)?.get(col.t)?.push({ name: col.c, type: col.type, nullable: col.nullable });
    } else {
      if (!schemaMap.has(col.s)) schemaMap.set(col.s, new Map());
      const tables = schemaMap.get(col.s)!;
      if (!tables.has(col.t)) tables.set(col.t, []);
      tables.get(col.t)!.push({ name: col.c, type: col.type, nullable: col.nullable });
    }
  }
  return [...schemaMap].map(([schema, tables]) => ({
    schema,
    tables: [...tables].map(([name, cols]) => ({ name, columns: cols })),
  }));
}

async function readCurrentSchema(conn: { execute: (...args: any[]) => Promise<any> }, autoCommit: boolean): Promise<string | null> {
  const current = await conn.execute(
    "SELECT SYS_CONTEXT('USERENV','CURRENT_SCHEMA') FROM DUAL",
    [],
    { maxRows: 1, autoCommit },
  );
  const firstRow = current?.rows?.[0];
  const val = Array.isArray(firstRow) ? firstRow[0] : firstRow ? Object.values(firstRow)[0] : null;
  return typeof val === 'string' && val.trim() ? val.trim() : null;
}

const quoteDoubleIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;
const extractStringCol = (rows: any[] | undefined, col: string): string[] =>
  (rows || []).map((r: any) => String(Array.isArray(r) ? r[0] : r[col])).filter(Boolean);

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
        this.connections.set(id, createConnectionRecord(id, name, config, 'postgresql', { pgClient }));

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
        this.connections.set(id, createConnectionRecord(id, name, config, 'oracle', {
          oracleConnection: connection,
          oraclePool: pool,
        }));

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
        this.connections.set(id, createConnectionRecord(id, name, config, 'dameng', {
          dmConnection,
          damengServerVersion: getDamengServerVersion(driverConnection),
          damengHandshakeAddress: target.address,
        }));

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
        this.connections.set(id, createConnectionRecord(id, name, config, 'mysql', { pool }));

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
          return buildSchemaTree(
            cols.map((c: any) => ({ s: c.s, t: c.t, c: c.c, type: c.type, nullable: c.n === 'YES' })),
            tables,
          );
        } else if (conn.db_type === 'postgresql' && conn.pgClient) {
          const result = await conn.pgClient.query(
            `SELECT table_schema as s, table_name as t,
                    column_name as c, data_type as type, is_nullable as n
             FROM information_schema.columns
             WHERE table_schema NOT IN ('pg_catalog','information_schema')
             ORDER BY table_schema, table_name, ordinal_position`
          );
          return buildSchemaTree(
            result.rows.map((r: any) => ({ s: r.s, t: r.t, c: r.c, type: r.type, nullable: r.n === 'YES' })),
          );
        } else if (conn.db_type === 'dameng' && conn.dmConnection) {
          const result = await conn.dmConnection.execute(`
            SELECT owner as s, table_name as t, column_name as c, data_type as type, nullable as n
            FROM ALL_TAB_COLUMNS
            WHERE owner NOT IN ('SYS', 'SYSDBA', 'SYSAUDITOR')
            ORDER BY owner, table_name, column_id
          `);
          return buildSchemaTree(
            (result.rows || []).map((row: any) => ({ s: row[0] as string, t: row[1] as string, c: row[2] as string, type: row[3] as string, nullable: row[4] === 'Y' || row[4] === 'YES' })),
          );
        } else if (conn.db_type === 'oracle' && conn.oracleConnection) {
          const result = await conn.oracleConnection.execute(`
            SELECT owner as s, table_name as t, column_name as c, data_type as type, nullable as n
            FROM ALL_TAB_COLUMNS
            WHERE owner NOT IN ('SYS', 'SYSTEM', 'OUTLN', 'DBSNMP', 'XDB', 'APPQOSSYS', 'ORACLE_OCM', 'GSMADMIN_INTERNAL')
            ORDER BY owner, table_name, column_id
          `);
          return buildSchemaTree(
            (result.rows || []).map((row: any) => ({ s: String(row[0] || ''), t: String(row[1] || ''), c: String(row[2] || ''), type: String(row[3] || ''), nullable: String(row[4] || '') === 'Y' || String(row[4] || '') === 'YES' })),
          );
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
            restoreSchema = await readCurrentSchema(connection, false);
            if (!restoreSchema || restoreSchema.toUpperCase() !== selectedDatabase.toUpperCase()) {
              await connection.execute(`ALTER SESSION SET CURRENT_SCHEMA = ${quoteDoubleIdent(selectedDatabase)}`, [], { autoCommit: false });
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
            await connection.execute(`ALTER SESSION SET CURRENT_SCHEMA = ${quoteDoubleIdent(restoreSchema)}`, [], { autoCommit: false }).catch(() => undefined);
          }
          if (conn.oraclePool) await connection.close().catch(() => undefined);
        }
      } else if (dbType === 'dameng' && conn.dmConnection) {
        let restoreSchema: string | null = null;
        try {
          if (selectedDatabase) {
            if (/[\0\r\n]/.test(selectedDatabase)) throw new Error('Schema 名称无效');
            restoreSchema = await readCurrentSchema(conn.dmConnection, true);
            await conn.dmConnection.execute(`SET SCHEMA ${quoteDoubleIdent(selectedDatabase)}`, [], { autoCommit: true });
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
            await conn.dmConnection.execute(`SET SCHEMA ${quoteDoubleIdent(restoreSchema)}`, [], { autoCommit: true }).catch(() => undefined);
          }
        }
      }

      return { plan: { error: `EXPLAIN JSON 不支持此数据库类型: ${dbType}` }, db_type: dbType };
    }, 'getExplainPlanJson');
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
        return extractStringCol(res.rows, 'USERNAME');
      }
      if (conn.db_type === 'dameng' && conn.dmConnection) {
        try {
          return extractStringCol((await conn.dmConnection.execute("SELECT NAME FROM SYS.SYSOBJECTS WHERE TYPE$='SCH' ORDER BY NAME")).rows, 'NAME');
        } catch {
          // Non-DBA Dameng accounts lack SELECT on SYS.SYSOBJECTS ([-5504]); fall back to ALL_USERS / CURRENT_SCHEMA (S3-DM-02).
          try {
            const names = extractStringCol((await conn.dmConnection.execute('SELECT USERNAME AS NAME FROM ALL_USERS ORDER BY USERNAME')).rows, 'NAME');
            if (names.length > 0) return names;
          } catch { /* fall through to current schema */ }
          return extractStringCol((await conn.dmConnection.execute("SELECT SYS_CONTEXT('USERENV','CURRENT_SCHEMA') AS NAME FROM DUAL")).rows, 'NAME');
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
      const isConnError = error instanceof Error && CONN_ERROR_PATTERNS.some((p) => error.message.includes(p));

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
