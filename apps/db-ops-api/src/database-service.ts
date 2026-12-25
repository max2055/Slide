import mysql, { RowDataPacket } from 'mysql2/promise';
import { Client as PgClient } from 'pg';
import oracledb from 'oracledb';
import dmdb from 'dmdb';
import { isManagedMysqlEndpoint } from './monitoring/hertzbeat/database-snapshots.js';
import { instanceAccessLifecycle, cleanupDeadline } from './resources/instance-access-lifecycle.js';
import { withTimeout } from './promise-timeout.js';
import { authorizeDatabaseTarget } from './security/database-target-policy.js';
import { classifySql, stripPostgresTrailingTerminator } from './sql-validator.js';
import { canFallbackToOracleJdbcBridge, ensureOracleClientReady, formatOracleConnectionError, initializeOracleClient, shouldUseOracleJdbcBridge } from './oracle-client.js';
import { createOracleJdbcPool, isOracle11gThinUnsupportedError, shutdownOracleJdbcBridge } from './oracle-jdbc-bridge.js';
import { getDamengServerVersion, observeDamengServerVersions } from './dameng-server-version.js';
import { withInstanceExecutionLock } from './instance-execution-lock.js';

initializeOracleClient();

const EXPLAIN_TIMEOUT_MS = 15_000;
const CONN_ERROR_PATTERNS = ['ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH', 'PROTOCOL_CONNECTION_LOST', 'read ECONNRESET', 'Cannot enqueue', 'Connection lost', 'closed connection', 'ORA-03113', 'ORA-03135', 'ORA-00028', 'socket', 'not connected'] as const;

export interface DatabaseConfig { host: string; port: number; user: string; password: string; database?: string; db_type?: string; }
export interface DatabaseConnection {
  id: number; name: string; config: DatabaseConfig; pool: mysql.Pool | null; pgClient: PgClient | null;
  oracleConnection: oracledb.Connection | null; oraclePool: oracledb.Pool | null; dmConnection: dmdb.Connection | null;
  damengServerVersion?: string; damengHandshakeAddress?: string; connected: boolean; db_type: string;
  collectorDeltaCounters?: Record<string, { value: number; timestamp: number }>;
}
export type QueryReadIssue = 'not-connected' | 'source-unavailable' | 'source-forbidden' | 'read-failed';
type SchemaColumn = { name: string; type: string; nullable: boolean };
type SchemaObjectEntry = { schema: string; tables: Array<{ name: string; columns: SchemaColumn[] }> };

function createConnectionRecord(id: number, name: string, config: DatabaseConfig, db_type: string, handles: Partial<DatabaseConnection> = {}): DatabaseConnection {
  return { id, name, config, pool: null, pgClient: null, oracleConnection: null, oraclePool: null, dmConnection: null, connected: true, db_type, ...handles };
}

function buildSchemaTree(columns: Iterable<{ s: string; t: string; c: string; type: string; nullable: boolean }>, initialTables?: Iterable<{ s: string; t: string }>): SchemaObjectEntry[] {
  const schemaMap = new Map<string, Map<string, SchemaColumn[]>>();
  if (initialTables) {
    for (const { s, t } of initialTables) {
      if (!schemaMap.has(s)) schemaMap.set(s, new Map());
      schemaMap.get(s)!.set(t, []);
    }
  }
  for (const col of columns) {
    if (initialTables) schemaMap.get(col.s)?.get(col.t)?.push({ name: col.c, type: col.type, nullable: col.nullable });
    else {
      if (!schemaMap.has(col.s)) schemaMap.set(col.s, new Map());
      const tables = schemaMap.get(col.s)!;
      if (!tables.has(col.t)) tables.set(col.t, []);
      tables.get(col.t)!.push({ name: col.c, type: col.type, nullable: col.nullable });
    }
  }
  return [...schemaMap].map(([schema, tables]) => ({ schema, tables: [...tables].map(([name, cols]) => ({ name, columns: cols })) }));
}

async function readCurrentSchema(conn: { execute: (...args: any[]) => Promise<any> }, autoCommit: boolean): Promise<string | null> {
  const r0 = (await conn.execute("SELECT SYS_CONTEXT('USERENV','CURRENT_SCHEMA') FROM DUAL", [], { maxRows: 1, autoCommit }))?.rows?.[0];
  const val = Array.isArray(r0) ? r0[0] : r0 ? Object.values(r0)[0] : null;
  return typeof val === 'string' && val.trim() ? val.trim() : null;
}

const quoteDoubleIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;
const extractStringCol = (rows: any[] | undefined, col: string): string[] => (rows || []).map((r: any) => String(Array.isArray(r) ? r[0] : r[col])).filter(Boolean);

function classifyQuerySourceIssue(error: unknown): QueryReadIssue {
  const f = error as { code?: unknown; errorNum?: number } | null;
  const code = typeof f?.code === 'string' ? f.code : undefined;
  if (['ER_TABLEACCESS_DENIED_ERROR', 'ER_DBACCESS_DENIED_ERROR', 'ER_COLUMNACCESS_DENIED_ERROR', '42501'].includes(code ?? '') || f?.errorNum === 1031) return 'source-forbidden';
  if (['ER_NO_SUCH_TABLE', '42P01', '55000'].includes(code ?? '') || f?.errorNum === 942) return 'source-unavailable';
  if (['ECONNREFUSED', 'ECONNRESET', 'PROTOCOL_CONNECTION_LOST', 'EHOSTUNREACH'].includes(code ?? '') || code?.startsWith('08')) return 'not-connected';
  return 'read-failed';
}

class DatabaseService {
  private connections = new Map<number, DatabaseConnection>();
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

  disablePersistentConnections() { this.persistentConnectionsDisabled = true; this.onDemandMode = false; this.instanceConfigLoader = null; }
  enableOnDemandConnections(loader: (id: number) => Promise<{ name: string; config: DatabaseConfig } | null>) { this.persistentConnectionsDisabled = false; this.onDemandMode = true; this.instanceConfigLoader = loader; }
  isOnDemandMode() { return this.onDemandMode; }
  isPersistentConnectionsDisabled() { return this.persistentConnectionsDisabled; }
  setInstanceConfigLoader(loader: ((id: number) => Promise<{ name: string; config: DatabaseConfig } | null>) | null) { this.instanceConfigLoader = loader; }

  async withConnection<T>(id: number, fn: (conn: DatabaseConnection) => Promise<T>, options?: { signal?: AbortSignal; destroyOnError?: boolean }): Promise<T | null> {
    if (options?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (this.persistentConnectionsDisabled) return null;
    try { await instanceAccessLifecycle.assertAvailable(id); } catch { return null; }
    if (!this.onDemandMode) {
      let conn = this.getConnection(id);
      if (!conn?.connected) { if (!(await this.ensureConnectionAlive(id))) return null; conn = this.getConnection(id); if (!conn) return null; }
      return fn(conn);
    }
    const draining = this.leaseDrains.get(id);
    if (draining) await draining.catch(() => undefined);
    if (options?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    this.activeLeases.set(id, (this.activeLeases.get(id) ?? 0) + 1);
    let dirty = false;
    try {
      if (!(await this.ensureConnectionAlive(id))) return null;
      const conn = this.getConnection(id);
      if (!conn) return null;
      try { return await fn(conn); }
      catch (err) { if (options?.destroyOnError || options?.signal?.aborted) dirty = true; throw err; }
    } finally {
      const rem = (this.activeLeases.get(id) ?? 1) - 1;
      if (rem <= 0) {
        this.activeLeases.delete(id);
        const drain = this.removeConnection(id).catch(() => undefined);
        this.leaseDrains.set(id, drain);
        try { await drain; } finally { if (this.leaseDrains.get(id) === drain) this.leaseDrains.delete(id); }
      } else {
        this.activeLeases.set(id, rem);
        if (dirty) { const c = this.connections.get(id); if (c) c.connected = false; }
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
      try { const loaded = await this.instanceConfigLoader?.(id); return loaded ? await this.addConnection(id, loaded.name, loaded.config) : false; }
      catch { return false; }
    })();
    this.pendingRegisteredConnections.set(id, task);
    try { return await task; } finally { if (this.pendingRegisteredConnections.get(id) === task) this.pendingRegisteredConnections.delete(id); }
  }

  private validateExplainSql(sql: string, dbType: string): string | null {
    const cls = classifySql(sql, dbType);
    if (cls.commandType !== 'read' || cls.reasonCode !== 'READ_ONLY') return null;
    if (dbType === 'postgresql') { const s = stripPostgresTrailingTerminator(sql); return s.multiple ? null : s.sql; }
    return sql.trim().replace(/;+\s*$/, '');
  }

  private async serializeExplain<T>(instanceId: number, action: () => Promise<T>): Promise<T> {
    const prev = this.explainQueues.get(instanceId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const queued = prev.catch(() => undefined).then(() => gate);
    this.explainQueues.set(instanceId, queued);
    await prev.catch(() => undefined);
    try { return await action(); }
    finally { release(); if (this.explainQueues.get(instanceId) === queued) this.explainQueues.delete(instanceId); }
  }

  async addConnection(id: number, name: string, config: DatabaseConfig): Promise<boolean> {
    const prev = this.opening.get(id) ?? Promise.resolve(false);
    const pending = instanceAccessLifecycle.track(id, async () => {
      await prev.catch(() => false);
      try { await instanceAccessLifecycle.assertAvailable(id); await this.removeConnection(id); } catch { return false; }
      return this.openConnection(id, name, config);
    });
    this.opening.set(id, pending);
    try { return await pending; } finally { if (this.opening.get(id) === pending) this.opening.delete(id); }
  }

  private async openConnection(id: number, name: string, config: DatabaseConfig): Promise<boolean> {
    if (this.persistentConnectionsDisabled) return false;
    const dbType = config.db_type || 'mysql';
    let candidate: Partial<DatabaseConnection> | undefined;
    try {
      const target = await authorizeDatabaseTarget({ host: config.host, port: config.port, dbType }, { allowManagedLoopback: true, allowManagedPort: true });
      if (!this.onDemandMode && dbType === 'mysql' && await isManagedMysqlEndpoint(target.address, target.port)) return false;
      await instanceAccessLifecycle.assertAvailable(id);
      const host = target.address;
      if (dbType === 'postgresql') {
        const pgClient = instanceAccessLifecycle.guardDriver(id, new PgClient({ host, port: config.port, user: config.user, password: config.password, database: config.database || 'postgres', connectionTimeoutMillis: 5000 }));
        candidate = { pgClient };
        await pgClient.connect(); await pgClient.query('SELECT 1');
        await instanceAccessLifecycle.assertAvailable(id);
        this.connections.set(id, createConnectionRecord(id, name, config, 'postgresql', { pgClient }));
        console.log(`✅ PostgreSQL 连接成功：${name} (${config.host}:${config.port})`);
        return true;
      }
      if (dbType === 'oracle') {
        ensureOracleClientReady();
        const connectString = `(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=${host})(PORT=${config.port}))(CONNECT_DATA=(SERVICE_NAME=${config.database || 'ORCL'})))`;
        const openViaJdbcBridge = async () => {
          const jdbcPool = instanceAccessLifecycle.guardDriver(id, createOracleJdbcPool({ user: config.user, password: config.password, connectString }) as unknown as oracledb.Pool);
          candidate = { oraclePool: jdbcPool };
          const jdbcConn = await jdbcPool.getConnection();
          candidate.oracleConnection = jdbcConn;
          await jdbcConn.execute('SELECT 1 FROM DUAL');
          return { pool: jdbcPool, connection: jdbcConn };
        };
        let pool: oracledb.Pool, connection: oracledb.Connection;
        if (shouldUseOracleJdbcBridge()) {
          console.log('[Oracle] Java ojdbc8 subprocess mode');
          ({ pool, connection } = await openViaJdbcBridge());
        } else {
          console.log(oracledb.oracleClientVersion ? `[Oracle] Thick mode (oracleClientVersion=${oracledb.oracleClientVersion})` : '[Oracle] Thin mode — 适用于 Oracle 12c+');
          const nativePool = instanceAccessLifecycle.guardDriver(id, await (oracledb.createPool({
            user: config.user, password: config.password, connectString, fetchAsString: [oracledb.NUMBER], fetchAsBuffer: [oracledb.CLOB],
            poolMax: 4, poolMin: 0, poolTimeout: 60, queueRequests: 1, queueMax: 500, queueTimeout: 60000,
          } as any) as unknown as Promise<oracledb.Pool>));
          candidate = { oraclePool: nativePool };
          try {
            const nativeConn = await nativePool.getConnection();
            candidate.oracleConnection = nativeConn;
            await nativeConn.execute('SELECT 1 FROM DUAL');
            pool = nativePool; connection = nativeConn;
          } catch (nativeErr) {
            if (isOracle11gThinUnsupportedError(nativeErr) && canFallbackToOracleJdbcBridge()) {
              await nativePool.close(0).catch(() => undefined); candidate = {};
              console.log('[Oracle] Oracle 11g detected (NJS-138); switching to internal Java ojdbc8 subprocess');
              ({ pool, connection } = await openViaJdbcBridge());
            } else throw nativeErr;
          }
        }
        await instanceAccessLifecycle.assertAvailable(id);
        this.connections.set(id, createConnectionRecord(id, name, config, 'oracle', { oracleConnection: connection, oraclePool: pool }));
        console.log(`✅ Oracle 连接成功：${name} (${config.host}:${config.port})`);
        return true;
      }
      if (dbType === 'dameng') {
        observeDamengServerVersions();
        const driverConn = await withTimeout(instanceAccessLifecycle.track(id, () => dmdb.getConnection({
          user: config.user, password: config.password, connectString: `${host}:${config.port}`, schema: config.database || undefined,
          connectTimeout: 5000, sessionTimeout: 15, socketTimeout: 30_000, loginEncrypt: false,
        })), 10_000, 'Dameng connection timed out after 10000ms', late => {
          void instanceAccessLifecycle.track(id, instanceAccessLifecycle.ownTemporary(id, () => late.close())).catch(() => undefined);
        });
        const dmConnection = instanceAccessLifecycle.guardDriver(id, driverConn);
        candidate = { dmConnection };
        try { await withTimeout(dmConnection.execute('SELECT 1 FROM DUAL'), 5_000, 'Dameng health probe timed out after 5000ms'); }
        catch (err) { await dmConnection.close().catch(() => undefined); throw err; }
        await instanceAccessLifecycle.assertAvailable(id);
        this.connections.set(id, createConnectionRecord(id, name, config, 'dameng', {
          dmConnection, oracleConnection: null, damengServerVersion: getDamengServerVersion(driverConn), damengHandshakeAddress: target.address,
        }));
        console.log(`✅ 达梦数据库连接成功：${name} (${config.host}:${config.port})`);
        return true;
      }
      if (dbType === 'mysql') {
        const pool = instanceAccessLifecycle.guardDriver(id, mysql.createPool({
          host, port: config.port, user: config.user, password: config.password, database: config.database || undefined,
          connectionLimit: 5, waitForConnections: true, timezone: '+08:00', enableKeepAlive: true, keepAliveInitialDelay: 10000,
        }));
        candidate = { pool };
        const conn = await pool.getConnection(); await conn.ping(); conn.release();
        await instanceAccessLifecycle.assertAvailable(id);
        this.connections.set(id, createConnectionRecord(id, name, config, 'mysql', { pool }));
        console.log(`✅ MySQL 连接成功：${name} (${config.host}:${config.port})`);
        return true;
      }
      console.log(`⚠️ 暂不支持 ${dbType} 数据库的自动连接`);
      return false;
    } catch (error: any) {
      if (candidate) {
        this.connections.set(id, { ...candidate, id, name, config, connected: false, db_type: dbType } as DatabaseConnection);
        await this.removeConnection(id).catch(() => undefined);
      }
      const label = dbType === 'postgresql' ? 'PostgreSQL' : dbType === 'oracle' ? 'Oracle' : dbType === 'dameng' ? '达梦' : 'MySQL';
      console.error(`❌ ${label} 连接失败：${name}`, dbType === 'oracle' ? formatOracleConnectionError(error) : error);
      return false;
    }
  }

  getConnection(id: number): DatabaseConnection | null {
    return this.persistentConnectionsDisabled || instanceAccessLifecycle.isRevoked(id) ? null : this.connections.get(id) || null;
  }

  async detectVersion(id: number): Promise<string | null> {
    const conn = this.getConnection(id);
    if (!conn?.connected) return null;
    try {
      if (conn.db_type === 'mysql' && conn.pool) {
        const [rows] = await conn.pool.query<RowDataPacket[]>('SELECT VERSION() AS version');
        return typeof rows[0]?.version === 'string' && rows[0].version.trim() ? rows[0].version.trim() : null;
      }
      if (conn.db_type === 'postgresql' && conn.pgClient) {
        const v = (await conn.pgClient.query("SELECT current_setting('server_version') AS version")).rows[0]?.version;
        return typeof v === 'string' && v.trim() ? v.trim() : null;
      }
      const v = (conn.db_type === 'oracle' ? conn.oracleConnection?.oracleServerVersionString : conn.damengServerVersion)?.trim();
      return v && v.length <= 64 && /^\d+(?:\.\d+)+$/.test(v) ? v : null;
    } catch { return null; }
  }

  async removeConnection(id: number): Promise<void> {
    const cur = this.closing.get(id);
    if (cur) return cur;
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
    for (const key of ['pool', 'pgClient', 'oracleConnection', 'oraclePool', 'dmConnection'] as const) {
      const handle = conn[key];
      if (!handle) continue;
      try {
        let closing = this.driverCloses.get(handle);
        if (!closing) {
          closing = Promise.resolve().then(() => key === 'pool' || key === 'pgClient' ? (handle as any).end()
            : key === 'oraclePool' ? (handle as any).close(0) : (handle as any).close()).then(() => { if (conn[key] === handle) conn[key] = null; });
          this.driverCloses.set(handle, closing);
          const done = () => this.driverCloses.delete(handle);
          closing.then(done, done);
        }
        await cleanupDeadline(closing);
      } catch { errors.push(key); }
    }
    if (errors.length) throw new Error('DRIVER_CLOSE_PENDING:' + errors.join(','));
    if (this.connections.get(id) === conn) this.connections.delete(id);
  }

  async getSchemaObjects(id: number, onUnavailable?: (issue: QueryReadIssue) => void): Promise<SchemaObjectEntry[] | null> {
    let issue: QueryReadIssue = 'not-connected';
    const objects = await this._withAutoReconnect(id, async (conn) => {
      issue = 'source-unavailable';
      try {
        if (conn.db_type === 'mysql' && conn.pool) {
          const [tables] = await conn.pool.query<any[]>("SELECT TABLE_SCHEMA as s, TABLE_NAME as t FROM information_schema.TABLES WHERE TABLE_SCHEMA NOT IN ('information_schema','mysql','performance_schema','sys') ORDER BY TABLE_SCHEMA, TABLE_NAME");
          const [cols] = await conn.pool.query<any[]>("SELECT TABLE_SCHEMA as s, TABLE_NAME as t, COLUMN_NAME as c, COLUMN_TYPE as type, IS_NULLABLE as n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA NOT IN ('information_schema','mysql','performance_schema','sys') ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION");
          return buildSchemaTree(cols.map((c: any) => ({ s: c.s, t: c.t, c: c.c, type: c.type, nullable: c.n === 'YES' })), tables);
        }
        if (conn.db_type === 'postgresql' && conn.pgClient) {
          const r = await conn.pgClient.query("SELECT table_schema as s, table_name as t, column_name as c, data_type as type, is_nullable as n FROM information_schema.columns WHERE table_schema NOT IN ('pg_catalog','information_schema') ORDER BY table_schema, table_name, ordinal_position");
          return buildSchemaTree(r.rows.map((row: any) => ({ s: row.s, t: row.t, c: row.c, type: row.type, nullable: row.n === 'YES' })));
        }
        if (conn.db_type === 'dameng' && conn.dmConnection) {
          const r = await conn.dmConnection.execute("SELECT owner as s, table_name as t, column_name as c, data_type as type, nullable as n FROM ALL_TAB_COLUMNS WHERE owner NOT IN ('SYS', 'SYSDBA', 'SYSAUDITOR') ORDER BY owner, table_name, column_id");
          return buildSchemaTree((r.rows || []).map((row: any) => ({ s: row[0] as string, t: row[1] as string, c: row[2] as string, type: row[3] as string, nullable: row[4] === 'Y' || row[4] === 'YES' })));
        }
        if (conn.db_type === 'oracle' && conn.oracleConnection) {
          const r = await conn.oracleConnection.execute("SELECT owner as s, table_name as t, column_name as c, data_type as type, nullable as n FROM ALL_TAB_COLUMNS WHERE owner NOT IN ('SYS', 'SYSTEM', 'OUTLN', 'DBSNMP', 'XDB', 'APPQOSSYS', 'ORACLE_OCM', 'GSMADMIN_INTERNAL') ORDER BY owner, table_name, column_id");
          return buildSchemaTree((r.rows || []).map((row: any) => ({ s: String(row[0] || ''), t: String(row[1] || ''), c: String(row[2] || ''), type: String(row[3] || ''), nullable: String(row[4] || '') === 'Y' || String(row[4] || '') === 'YES' })));
        }
        return null;
      } catch (error) { issue = classifyQuerySourceIssue(error); console.error(`获取结构目录失败：${id}`, issue); return null; }
    }, 'getSchemaObjects');
    if (objects === null) onUnavailable?.(issue);
    return objects;
  }

  async getExplainPlanJson(id: number, sql: string, database?: string): Promise<{ plan: any; db_type: string } | null> {
    return this._withAutoReconnect(id, async (conn) => {
      const dbType = conn.db_type, safeSql = this.validateExplainSql(sql, dbType);
      if (!safeSql) return null;
      const selDb = typeof database === 'string' && database.trim() ? database.trim() : undefined;
      if (dbType === 'mysql' && conn.pool) {
        const c = await conn.pool.getConnection();
        let discard = false;
        const drop = () => { discard = true; if (typeof c.destroy === 'function') c.destroy(); else c.release(); };
        try {
          if (selDb) { if (/[\0\r\n]/.test(selDb)) throw new Error('数据库名称无效'); await c.query('USE `' + selDb.replace(/`/g, '``') + '`'); }
          await c.query(`SET SESSION max_execution_time = ${EXPLAIN_TIMEOUT_MS}`);
          const [res] = await c.query<RowDataPacket[]>(`EXPLAIN FORMAT=JSON ${safeSql}`);
          const raw = (res as any[])[0]?.EXPLAIN;
          return { plan: typeof raw === 'string' ? JSON.parse(raw) : raw, db_type: 'mysql' };
        } catch (error: any) { console.error(`获取 MySQL EXPLAIN JSON 失败：${conn.id}`, error); return { plan: { error: error.message }, db_type: 'mysql' }; }
        finally {
          await c.query('SET SESSION max_execution_time = 0').catch(() => undefined);
          const defDb = conn.config?.database;
          if (!discard && selDb && selDb !== defDb) {
            if (!defDb) drop(); else try { await c.query('USE `' + defDb.replace(/`/g, '``') + '`'); } catch { drop(); }
          }
          if (!discard) c.release();
        }
      }
      if (dbType === 'postgresql' && conn.pgClient) {
        if (selDb && conn.config?.database && selDb !== conn.config.database)
          return { plan: { error: `PostgreSQL 当前连接已固定到数据库 "${conn.config.database}"，不支持直接切换到 "${selDb}" 执行 EXPLAIN，请使用目标数据库对应的实例配置` }, db_type: 'postgresql' };
        return this.serializeExplain(conn.id, async () => {
          let tx = false;
          try {
            await conn.pgClient!.query('BEGIN READ ONLY'); tx = true;
            await conn.pgClient!.query(`SET LOCAL statement_timeout = ${EXPLAIN_TIMEOUT_MS}`);
            const r = await conn.pgClient!.query(`EXPLAIN (FORMAT JSON) ${safeSql}`);
            await conn.pgClient!.query('COMMIT'); tx = false;
            return { plan: r.rows[0]?.['QUERY PLAN'] || [], db_type: 'postgresql' };
          } catch (error: any) {
            if (tx) await conn.pgClient!.query('ROLLBACK').catch(() => undefined);
            console.error(`获取 PG EXPLAIN JSON 失败：${conn.id}`, error);
            return { plan: { error: error.message }, db_type: 'postgresql' };
          }
        });
      }
      if (dbType === 'oracle' && conn.oracleConnection) {
        let restore: string | null = null;
        const oc = conn.oraclePool ? await conn.oraclePool.getConnection() : conn.oracleConnection;
        try {
          if (selDb) {
            if (/[\0\r\n]/.test(selDb)) throw new Error('Schema 名称无效');
            restore = await readCurrentSchema(oc, false);
            if (!restore || restore.toUpperCase() !== selDb.toUpperCase())
              await oc.execute(`ALTER SESSION SET CURRENT_SCHEMA = ${quoteDoubleIdent(selDb)}`, [], { autoCommit: false });
          }
          const textPlan = await this.getOracleExplainPlan({ ...conn, oracleConnection: oc, oraclePool: undefined }, safeSql);
          if (!textPlan || textPlan.startsWith('获取执行计划失败：') || textPlan.startsWith('执行计划无法生成：'))
            return { plan: { error: textPlan || '获取 Oracle 执行计划失败' }, db_type: 'oracle' };
          return { plan: { query_plan: { operation: 'EXPLAIN', text: textPlan } }, db_type: 'oracle' };
        } catch (error: any) { return { plan: { error: error.message }, db_type: 'oracle' }; }
        finally {
          if (restore && selDb && restore.toUpperCase() !== selDb.toUpperCase())
            await oc.execute(`ALTER SESSION SET CURRENT_SCHEMA = ${quoteDoubleIdent(restore)}`, [], { autoCommit: false }).catch(() => undefined);
          if (conn.oraclePool) await oc.close().catch(() => undefined);
        }
      }
      if (dbType === 'dameng' && conn.dmConnection) {
        let restore: string | null = null;
        try {
          if (selDb) {
            if (/[\0\r\n]/.test(selDb)) throw new Error('Schema 名称无效');
            restore = await readCurrentSchema(conn.dmConnection, true);
            await conn.dmConnection.execute(`SET SCHEMA ${quoteDoubleIdent(selDb)}`, [], { autoCommit: true });
          }
          const textPlan = await this.getDamengExplainPlan(conn, safeSql);
          if (!textPlan || textPlan.startsWith('获取执行计划失败：') || textPlan.startsWith('执行计划仅支持'))
            return { plan: { error: textPlan || '获取达梦执行计划失败' }, db_type: 'dameng' };
          return { plan: { query_plan: { operation: 'EXPLAIN', text: String(textPlan) } }, db_type: 'dameng' };
        } catch (error: any) { return { plan: { error: error.message }, db_type: 'dameng' }; }
        finally { if (restore) await conn.dmConnection.execute(`SET SCHEMA ${quoteDoubleIdent(restore)}`, [], { autoCommit: true }).catch(() => undefined); }
      }
      return { plan: { error: `EXPLAIN JSON 不支持此数据库类型: ${dbType}` }, db_type: dbType };
    }, 'getExplainPlanJson');
  }

  private async getOracleExplainPlan(conn: DatabaseConnection, sql: string): Promise<string | null> {
    if (!conn.oracleConnection) return null;
    return this.serializeExplain(conn.id, async () => {
      const oc = conn.oraclePool ? await conn.oraclePool.getConnection() : conn.oracleConnection!;
      const prev = oc.callTimeout;
      try {
        oc.callTimeout = EXPLAIN_TIMEOUT_MS;
        const planId = `P${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`.replace(/[^A-Za-z0-9_]/g, '');
        try {
          await oc.execute('DELETE FROM PLAN_TABLE WHERE STATEMENT_ID = :id', [planId]);
          await oc.execute(`EXPLAIN PLAN SET STATEMENT_ID = '${planId}' FOR ${sql}`);
        } catch (e) {
          const msg = (e as Error).message || '';
          if (msg.includes('ORA-00942') || msg.includes('PLAN_TABLE') || msg.includes('table or view does not exist'))
            return '执行计划无法生成：PLAN_TABLE 不存在。\n请 DBA 运行 @$ORACLE_HOME/rdbms/admin/utlxplan.sql 创建 PLAN_TABLE。\n\n或者使用 DBMS_XPLAN.DISPLAY_CURSOR 查看最近执行计划：\nSELECT * FROM TABLE(DBMS_XPLAN.DISPLAY_CURSOR());';
          throw e;
        }
        const res = await oc.execute("SELECT * FROM TABLE(DBMS_XPLAN.DISPLAY(null, :id, 'ALL'))", [planId]);
        let out = `Oracle 执行计划:\n${'='.repeat(80)}\n`;
        for (const row of res.rows) { const line = (row[0] as string) || (row as any).PLAN_TABLE_OUTPUT; if (line) out += `${line}\n`; }
        return out;
      } catch (error) {
        console.error(`获取 Oracle 执行计划失败：${conn.id}`, error);
        return `获取执行计划失败：${error instanceof Error ? error.message : '未知错误'}`;
      } finally {
        await oc.rollback().catch(() => undefined); oc.callTimeout = prev;
        if (conn.oraclePool) await oc.close().catch(() => undefined);
      }
    });
  }

  private async getDamengExplainPlan(conn: DatabaseConnection, sql: string): Promise<string | null> {
    if (!conn.dmConnection) return null;
    return this.serializeExplain(conn.id, async () => {
      try {
        const up = sql.trim().toUpperCase();
        if ((!/^SELECT\s/.test(up) && !/^WITH\s/.test(up)) || /[;]/.test(sql) || /\b(DROP\s|DELETE\s|INSERT\s|UPDATE\s|ALTER\s|CREATE\s|TRUNCATE\s)/i.test(sql))
          return '执行计划仅支持 SELECT / WITH 查询';
        const dm = conn.dmConnection as any, res = await conn.dmConnection!.execute(`EXPLAIN ${sql}`);
        const wire = typeof dm?.lastExecInfo?.explain === 'string' ? dm.lastExecInfo.explain.trim() : '';
        let out = `达梦数据库执行计划:\n${'='.repeat(80)}\n`;
        if (wire) return `${out}${wire}\n`;
        if (Array.isArray(res?.rows) && res.rows.length > 0) {
          for (const row of res.rows) {
            const line = Array.isArray(row) ? row.filter(v => v != null).map(String).join(' ') : (row as any).PLAN_TABLE_OUTPUT || Object.values(row as Record<string, unknown>).map(String).join(' ');
            if (line) out += `${line}\n`;
          }
          return out;
        }
        return '获取执行计划失败：达梦未返回执行计划文本';
      } catch (error) {
        console.error(`获取达梦执行计划失败：${conn.id}`, error);
        return `获取执行计划失败：${error instanceof Error ? error.message : '未知错误'}`;
      } finally { await conn.dmConnection!.rollback().catch(() => undefined); }
    });
  }

  getAllConnections(): DatabaseConnection[] {
    return this.persistentConnectionsDisabled ? [] : [...this.connections.values()].filter(c => !instanceAccessLifecycle.isRevoked(c.id));
  }

  async ensureConnectionAlive(id: number): Promise<boolean> {
    if (this.persistentConnectionsDisabled) return false;
    try { await instanceAccessLifecycle.assertAvailable(id); } catch { return false; }
    let conn = this.connections.get(id);
    if (!conn) { if (!(await this.ensureRegisteredConnection(id))) return false; conn = this.connections.get(id); if (!conn) return false; }
    if (conn.db_type === 'dameng') return withInstanceExecutionLock(id, () => this.ensureDamengSession(id));
    if (!conn.connected) return this.reconnect(id);
    return (await this.checkConnectionAlive(id)) || this.reconnect(id);
  }

  private async ensureDamengSession(id: number): Promise<boolean> {
    const c = this.connections.get(id);
    if (!c || c.db_type !== 'dameng') return false;
    return (c.connected && c.dmConnection && await this.probeDamengSession(id)) ? true : this.reconnect(id);
  }

  private async probeDamengSession(id: number): Promise<boolean> {
    const c = this.connections.get(id);
    if (!c?.dmConnection || c.db_type !== 'dameng') return false;
    try { await c.dmConnection.execute('SELECT 1 FROM DUAL'); c.connected = true; return true; }
    catch (error) { c.connected = false; console.error(`[checkConnectionAlive] 实例 ${id} (${c.name}) 连接不可用:`, error); return false; }
  }

  async checkConnectionAlive(id: number): Promise<boolean> {
    try { await instanceAccessLifecycle.assertAvailable(id); } catch { return false; }
    const conn = this.connections.get(id);
    if (!conn) return false;
    try {
      if (conn.db_type === 'mysql' && conn.pool) {
        const c = await conn.pool.getConnection(); try { await c.ping(); } finally { c.release(); }
      } else if (conn.db_type === 'postgresql' && conn.pgClient) await conn.pgClient.query('SELECT 1');
      else if (conn.db_type === 'oracle' && conn.oracleConnection) await conn.oracleConnection.execute('SELECT 1 FROM DUAL');
      else if (conn.db_type === 'dameng' && conn.dmConnection) return withInstanceExecutionLock(id, () => this.probeDamengSession(id));
      else return false;
      conn.connected = true; return true;
    } catch (error) { conn.connected = false; console.error(`[checkConnectionAlive] 实例 ${id} (${conn.name}) 连接不可用:`, error); return false; }
  }

  async reconnect(id: number, fallbackName?: string, fallbackConfig?: DatabaseConfig): Promise<boolean> {
    if (this.persistentConnectionsDisabled) return false;
    try { await instanceAccessLifecycle.assertAvailable(id); } catch { return false; }
    const cur = this.connections.get(id);
    const ownsDm = cur ? cur.db_type === 'dameng' : fallbackConfig?.db_type === 'dameng';
    return ownsDm ? withInstanceExecutionLock(id, () => this.replaceConnection(id, fallbackName, fallbackConfig)) : this.replaceConnection(id, fallbackName, fallbackConfig);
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
    await this.removeConnection(id);
    const ok = await this.addConnection(id, fallbackName || name, fallbackConfig || config);
    if (ok) console.log(`[reconnect] 实例 ${id} (${name}) 重连成功`); else console.error(`[reconnect] 实例 ${id} (${name}) 重连失败`);
    return ok;
  }

  async listDatabases(id: number): Promise<string[] | null> {
    return this._withAutoReconnect(id, async (conn) => {
      if (conn.db_type === 'postgresql' && conn.pgClient)
        return ((await conn.pgClient.query('SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname')).rows || []).map((r: any) => String(r.datname));
      if (conn.db_type === 'mysql' && conn.pool)
        return (((await conn.pool.query('SHOW DATABASES')) as any)[0] || []).map((r: any) => String(r.Database));
      if (conn.db_type === 'oracle' && conn.oracleConnection)
        return extractStringCol((await conn.oracleConnection.execute('SELECT USERNAME FROM ALL_USERS ORDER BY USERNAME')).rows, 'USERNAME');
      if (conn.db_type === 'dameng' && conn.dmConnection) {
        try { return extractStringCol((await conn.dmConnection.execute("SELECT NAME FROM SYS.SYSOBJECTS WHERE TYPE$='SCH' ORDER BY NAME")).rows, 'NAME'); }
        catch {
          try { const n = extractStringCol((await conn.dmConnection.execute('SELECT USERNAME AS NAME FROM ALL_USERS ORDER BY USERNAME')).rows, 'NAME'); if (n.length) return n; } catch { /* fall through */ }
          return extractStringCol((await conn.dmConnection.execute("SELECT SYS_CONTEXT('USERENV','CURRENT_SCHEMA') AS NAME FROM DUAL")).rows, 'NAME');
        }
      }
      return [];
    }, 'listDatabases');
  }

  private async _withAutoReconnect<T>(id: number, fn: (conn: DatabaseConnection) => Promise<T | null>, methodName: string): Promise<T | null> {
    if (this.onDemandMode) {
      return this.withConnection(id, async conn => { try { return await fn(conn); } catch (e) { console.error(`[${methodName}] 实例 ${id} 按需查询失败:`, e); return null; } }, { destroyOnError: true });
    }
    try { await instanceAccessLifecycle.assertAvailable(id); } catch { return null; }
    let conn = this.connections.get(id);
    if (!conn) { if (!(await this.ensureRegisteredConnection(id))) return null; conn = this.connections.get(id); if (!conn) return null; }
    if (!conn.connected) {
      console.log(`[_withAutoReconnect] 实例 ${id} connected=false，尝试重连`);
      await this.reconnect(id); conn = this.connections.get(id);
      if (!conn?.connected) return null;
    }
    try { return await fn(conn); }
    catch (error) {
      if (!(error instanceof Error && CONN_ERROR_PATTERNS.some(p => error.message.includes(p)))) {
        console.error(`[${methodName}] 实例 ${id} 查询失败（非连接错误）:`, error);
        return null;
      }
      console.error(`[_withAutoReconnect] 实例 ${id} 连接错误，尝试重连后重试:`, error);
      conn.connected = false; await this.reconnect(id); conn = this.connections.get(id);
      if (!conn?.connected) return null;
      try { return await fn(conn); } catch (retryErr) { console.error(`[${methodName}] 实例 ${id} 重连后重试仍失败:`, retryErr); return null; }
    }
  }
}

export const databaseService = new DatabaseService();
