/**
 * 索引管理服务 — 从 managed database 采集索引信息，检测冗余和未使用索引
 */
import { databaseService, type DatabaseConnection } from './database-service.js';
import { withOnDemandDatabaseConnection } from './on-demand-db.js';
import { instanceDatabaseService } from './instance-database-service.js';
import { dbConnection, decryptData } from './db-connection.js';
import {
  indexDatabaseService,
  type IndexEntry,
  type IndexRow,
  type RedundantIndexReport,
} from './index-database-service.js';

export interface RedundantIndex {
  redundant: {
    tableName: string;
    indexName: string;
    columns: string[];
    nonUnique: boolean;
  };
  coveredBy: {
    tableName: string;
    indexName: string;
    columns: string[];
    nonUnique: boolean;
  };
  reason: string;
}

type IndexUsageSource = 'mysql-performance-schema' | 'postgresql-pg-stat-user-indexes';
type IndexUsageKey = Pick<IndexRow, 'table_name' | 'index_name'>;
type IndexUsageCounter = IndexUsageKey & { usage_count: number | string | null };
type IndexUsageObservation = {
  rows: IndexRow[];
  evidence: {
    status: 'available' | 'no-evidence' | 'no-snapshot' | 'unsupported';
    source?: IndexUsageSource;
    observedAt?: string;
    covered?: number;
  };
};

const indexIdentity = (row: IndexUsageKey) => JSON.stringify([row.table_name, row.index_name]);
const knownCounter = (row: IndexUsageCounter) =>
  row.usage_count != null && row.usage_count !== '' && Number.isFinite(Number(row.usage_count)) && Number(row.usage_count) >= 0;

export class IndexUsageReadError extends Error {
  constructor() { super('索引使用统计读取失败'); }
}

class IndexService {
  /**
   * 采集指定实例的索引信息
   * PostgreSQL: 自动发现所有用户数据库，逐个库采集
   */
  async collectIndexes(
    instanceId: number
  ): Promise<{ collected: number; indexes: number; tables: number } | { error: string }> {
    try {
      const instance = await instanceDatabaseService.getInstanceById(instanceId);
      if (!instance) {
        return { error: '实例不存在' };
      }

      const collected = await withOnDemandDatabaseConnection(instanceId, async (conn) => {
        let indexEntries: IndexEntry[];

        if (conn.db_type === 'mysql') {
          const dbName = instance.database_name;
          if (!dbName) return { error: '实例未配置 database_name' };
          if (!conn.pool) return { error: '实例连接池未初始化' };
          indexEntries = await this.collectMySQLIndexes(conn.pool, dbName);
        } else if (conn.db_type === 'postgresql') {
          indexEntries = await this.collectAllPGIndexes(instance);
        } else if (conn.db_type === 'dameng') {
          if (!conn.dmConnection) return { error: '达梦连接未初始化' };
          indexEntries = await this.collectDamengIndexes(conn.dmConnection, instance.username);
        } else if (conn.db_type === 'oracle') {
          if (!conn.oracleConnection) return { error: 'Oracle 连接未初始化' };
          indexEntries = await this.collectOracleIndexes(conn.oracleConnection, instance.username);
        } else {
          return { error: `不支持的数据库类型: ${conn.db_type}` };
        }

        // 保存到数据库
        const result = await indexDatabaseService.saveIndexData(instanceId, indexEntries);
        if (!result.success) {
          return { error: result.error || '保存索引数据失败' };
        }

        const distinctIndexes = new Set<string>();
        const distinctTables = new Set<string>();
        for (const entry of indexEntries) {
          distinctIndexes.add(`${entry.table_name}.${entry.index_name}`);
          distinctTables.add(entry.table_name);
        }

        return {
          collected: indexEntries.length,
          indexes: distinctIndexes.size,
          tables: distinctTables.size,
        };
      }, { destroyOnError: true });
      return collected ?? { error: '实例连接不存在，请先连接数据库实例' };
    } catch (error: any) {
      console.error('采集索引失败:', error);
      return { error: error.message || '采集索引时发生未知错误' };
    }
  }

  /**
   * MySQL 索引采集
   */
  private async collectMySQLIndexes(pool: any, dbName: string): Promise<IndexEntry[]> {
    const [rows] = await pool.execute(
      `SELECT TABLE_NAME, INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME,
              CARDINALITY, SUB_PART, NULLABLE, INDEX_TYPE, COMMENT
       FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = ?
       ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
      [dbName]
    ) as any;

    if (!Array.isArray(rows) || rows.length === 0) {
      return [];
    }

    return rows.map((row: any) => ({
      table_name: row.TABLE_NAME,
      index_name: row.INDEX_NAME,
      column_name: row.COLUMN_NAME,
      seq_in_index: Number(row.SEQ_IN_INDEX) || 0,
      non_unique: Number(row.NON_UNIQUE) ?? 1,
      cardinality: Number(row.CARDINALITY) || 0,
      sub_part: row.SUB_PART ? Number(row.SUB_PART) : null,
      nullable: row.NULLABLE || 'YES',
      index_type: row.INDEX_TYPE || 'BTREE',
      comment: row.COMMENT || null,
    }));
  }

  /**
   * PostgreSQL 多库索引采集
   */
  private async collectAllPGIndexes(instance: any): Promise<IndexEntry[]> {
    const PgClient = (await import('pg')).Client;
    const allIndexes: IndexEntry[] = [];
    const errors: string[] = [];
    let password: string;
    try {
      password = instance.password_encrypted ? decryptData(instance.password_encrypted) : '';
    } catch {
      throw new Error('实例密码解密失败，请检查密文和 ENCRYPTION_KEY');
    }

    // 发现所有用户数据库
    const discoverClient = new PgClient({
      host: instance.host,
      port: instance.port,
      user: instance.username,
      password,
      database: instance.database_name || 'postgres',
      connectionTimeoutMillis: 5000,
    });
    let databases: Set<string>;
    try {
      await discoverClient.connect();
      const dbResult = await discoverClient.query(`
      SELECT datname FROM pg_database
      WHERE datistemplate = false
        AND datname NOT IN ('postgres')
      ORDER BY datname
      `);
      databases = new Set([instance.database_name || 'postgres', ...dbResult.rows.map((r: any) => r.datname)]);
    } finally {
      try {
        await discoverClient.end();
      } catch {
        console.warn('[PG] 索引发现连接关闭失败');
      }
    }

    for (const dbName of databases) {
      try {
        const client = new PgClient({
          host: instance.host,
          port: instance.port,
          user: instance.username,
          password,
          database: dbName,
          connectionTimeoutMillis: 5000,
        });
        let indexes: IndexEntry[];
        try {
          await client.connect();
          indexes = await this.collectPGDatabaseIndexes(client, dbName);
        } finally {
          try {
            await client.end();
          } catch {
            console.warn('[PG] 索引采集连接关闭失败');
          }
        }
        allIndexes.push(...indexes);

        if (indexes.length > 0) {
          const tableCount = new Set(indexes.map(i => i.table_name)).size;
          const idxCount = new Set(indexes.map(i => i.index_name)).size;
          console.log(`📇 [PG/${dbName}] 采集 ${tableCount} 张表，${idxCount} 个索引`);
        }
      } catch (e: any) {
        errors.push(`${dbName}: ${e.message}`);
        console.error(`[PG/${dbName}] 索引采集失败:`, e.message);
      }
    }

    if (allIndexes.length === 0 && errors.length > 0) {
      throw new Error('所有数据库索引采集失败: ' + errors.join('; '));
    }

    return allIndexes;
  }

  /**
   * 采集单个 PG 数据库的索引
   */
  private async collectPGDatabaseIndexes(client: any, dbName: string): Promise<IndexEntry[]> {
    const idxRows = await client.query(`
      SELECT
        n.nspname as schema_name,
        t.relname as table_name,
        i.relname as index_name,
        ix.indisunique as non_unique,
        a.attname as column_name,
        ix.indisvalid as is_valid,
        am.amname as index_type,
        a.attnum as ordinal_position,
        array_position(ix.indkey, a.attnum) - array_lower(ix.indkey, 1) + 1 AS seq
      FROM pg_index ix
      JOIN pg_class t ON t.oid = ix.indrelid
      JOIN pg_class i ON i.oid = ix.indexrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(ix.indkey)
      JOIN pg_am am ON am.oid = i.relam
      WHERE n.nspname NOT IN ('pg_catalog', 'pg_toast', 'information_schema')
      ORDER BY n.nspname, t.relname, i.relname, seq
    `);

    if (!idxRows.rows || idxRows.rows.length === 0) {
      return [];
    }

    return idxRows.rows.map((row: any) => ({
      table_name: dbName + '.' + row.schema_name + '.' + row.table_name,
      index_name: row.index_name,
      column_name: row.column_name,
      seq_in_index: row.seq || 1,
      non_unique: row.non_unique ? 0 : 1,
      cardinality: 0,
      sub_part: null,
      nullable: 'YES',
      index_type: row.index_type || 'btree',
      comment: row.is_valid ? null : 'invalid',
    }));
  }

  /**
   * 冗余索引检测 — 识别前缀包含关系
   */
  async detectRedundantIndexes(
    instanceId: number
  ): Promise<RedundantIndex[] | { error: string }> {
    try {
      const indexRows = await indexDatabaseService.getIndexesByInstance(instanceId);

      // 按 table_name 分组
      const tableMap = new Map<string, Map<string, { columns: string[]; nonUnique: number; subParts: (number | null)[] }>>();

      for (const row of indexRows) {
        if (!tableMap.has(row.table_name)) {
          tableMap.set(row.table_name, new Map());
        }
        const indexMap = tableMap.get(row.table_name)!;
        if (!indexMap.has(row.index_name)) {
          indexMap.set(row.index_name, { columns: [], nonUnique: row.non_unique, subParts: [] });
        }
        const idx = indexMap.get(row.index_name)!;
        idx.columns[row.seq_in_index - 1] = row.column_name;
        idx.subParts[row.seq_in_index - 1] = row.sub_part;
      }

      const redundantList: RedundantIndex[] = [];

      for (const [tableName, indexMap] of tableMap) {
        const indexes = Array.from(indexMap.entries()).map(([name, data]) => ({
          indexName: name,
          tableName,
          columns: data.columns.filter(Boolean),
          nonUnique: data.nonUnique,
          subParts: data.subParts,
        }));

        // 对每个索引对做前缀匹配检测
        for (let i = 0; i < indexes.length; i++) {
          for (let j = 0; j < indexes.length; j++) {
            if (i === j) continue;

            const a = indexes[i];
            const b = indexes[j];

            // 排除 PRIMARY KEY 和 UNIQUE 索引作为被冗余的目标
            if (a.indexName === 'PRIMARY' || a.nonUnique === 0) continue;

            // 跳过 UNIQUE 索引作为覆盖者（不认为 UNIQUE 覆盖普通索引是冗余）
            if (b.nonUnique === 0) continue;

            // a 的列数必须少于 b 的列数
            if (a.columns.length >= b.columns.length) continue;

            // 检查前缀匹配 + SUB_PART 匹配
            if (
              this.isPrefixWithSubPart(a.columns, b.columns, a.subParts, b.subParts)
            ) {
              // 检查是否已经记录过这个冗余对
              const alreadyExists = redundantList.some(
                (r) =>
                  r.redundant.tableName === tableName &&
                  r.redundant.indexName === a.indexName &&
                  r.coveredBy.indexName === b.indexName
              );

              if (!alreadyExists) {
                const aCols = a.columns.join(', ');
                const bCols = b.columns.join(', ');
                redundantList.push({
                  redundant: {
                    tableName,
                    indexName: a.indexName,
                    columns: a.columns,
                    nonUnique: a.nonUnique === 1,
                  },
                  coveredBy: {
                    tableName,
                    indexName: b.indexName,
                    columns: b.columns,
                    nonUnique: b.nonUnique === 1,
                  },
                  reason: `索引 \`${a.indexName}\` (${aCols}) 的列是 \`${b.indexName}\` (${bCols}) 的前缀，可以被覆盖`,
                });
              }
            }
          }
        }
      }

      // 保存结果到 index_redundancy_report 表
      {
        const reports: RedundantIndexReport[] = redundantList.map((r) => ({
          instance_id: instanceId,
          table_name: r.redundant.tableName,
          redundant_index: r.redundant.indexName,
          covered_by_index: r.coveredBy.indexName,
          reason: r.reason,
        }));

        const saved = await indexDatabaseService.saveRedundancyReport(instanceId, reports);
        if (!saved.success) return { error: saved.error || '冗余报告保存失败' };
      }

      return redundantList;
    } catch (error: any) {
      console.error('冗余检测失败:', error);
      return { error: error.message || '冗余检测时发生未知错误' };
    }
  }

  /**
   * 检查较短列数组是否是较长列数组的前缀，同时考虑 SUB_PART
   */
  private isPrefixWithSubPart(
    shorter: string[],
    longer: string[],
    shorterSubParts: (number | null)[],
    longerSubParts: (number | null)[]
  ): boolean {
    if (shorter.length >= longer.length) return false;

    for (let i = 0; i < shorter.length; i++) {
      if (shorter[i] !== longer[i]) return false;

      // 检查 SUB_PART：只有前缀长度匹配或都是完整列索引才算冗余
      const sSub = shorterSubParts[i];
      const lSub = longerSubParts[i];
      if (sSub !== null || lSub !== null) {
        // 如果任一有前缀索引长度，必须相等才算冗余
        if (sSub !== lSub) return false;
      }
    }

    return true;
  }

  /**
   * Compare configured native counters with collected index identities without changing either database.
   * Index rows keep their existing shape. The observation describes only the counters actually read.
   */
  async readUnusedIndexObservation(instanceId: number): Promise<IndexUsageObservation> {
    const snapshot = await indexDatabaseService.getIndexesByInstance(instanceId);
    if (!snapshot.length) return { rows: [], evidence: { status: 'no-snapshot' } };

    const instance = await instanceDatabaseService.getInstanceById(instanceId);
    const source = instance?.db_type === 'mysql' ? 'mysql-performance-schema'
      : instance?.db_type === 'postgresql' ? 'postgresql-pg-stat-user-indexes' : undefined;
    if (!instance) throw new IndexUsageReadError();
    if (!source) return { rows: [], evidence: { status: 'unsupported' } };

    const database = instance.database_name;
    if (!database) return { rows: [], evidence: { status: 'no-evidence', source } };

    const counters = await withOnDemandDatabaseConnection(instanceId, async (conn) => {
      if (conn.db_type !== instance.db_type || conn.config.database !== database ||
          conn.config.host !== instance.host || conn.config.port !== instance.port || conn.config.user !== instance.username) {
        throw new IndexUsageReadError();
      }
      try {
        return await this.readIndexUsageCounters(conn, database);
      } catch {
        throw new IndexUsageReadError();
      }
    }, { destroyOnError: true });
    if (!counters) throw new IndexUsageReadError();

    const observedAt = new Date().toISOString();
    const observed = new Map(counters.filter(knownCounter).map(row => [indexIdentity(row), Number(row.usage_count)]));
    const covered = new Set<string>();
    const rows = snapshot.filter(row => {
      const identity = indexIdentity(row);
      if (observed.has(identity)) covered.add(identity);
      return observed.get(identity) === 0;
    }).map(row => ({ ...row, is_unused: true }));
    return {
      rows,
      evidence: { status: covered.size ? 'available' : 'no-evidence', source, observedAt, covered: covered.size },
    };
  }

  private async readIndexUsageCounters(conn: DatabaseConnection, database: string): Promise<IndexUsageCounter[]> {
    if (conn.db_type === 'mysql' && conn.pool) {
      const [rows] = await conn.pool.execute(
        `SELECT object_name AS table_name, index_name, count_star AS usage_count
         FROM performance_schema.table_io_waits_summary_by_index_usage
         WHERE object_schema = ?
           AND index_name IS NOT NULL
           AND index_name <> 'PRIMARY'
           AND @@GLOBAL.performance_schema = 1
           AND EXISTS (
             SELECT 1 FROM performance_schema.setup_instruments
             WHERE NAME = 'wait/io/table/sql/handler' AND ENABLED = 'YES'
           )`,
        [database],
      );
      return rows as IndexUsageCounter[];
    }
    if (conn.db_type === 'postgresql' && conn.pgClient) {
      const result = await conn.pgClient.query(
        `SELECT $1::text || '.' || stats.schemaname || '.' || stats.relname AS table_name,
                stats.indexrelname AS index_name, stats.idx_scan AS usage_count
         FROM pg_stat_user_indexes stats
         JOIN pg_index idx ON idx.indexrelid = stats.indexrelid
         WHERE current_setting('track_counts')::boolean
           AND NOT idx.indisprimary AND idx.indisvalid`,
        [database],
      );
      return result.rows;
    }
    throw new IndexUsageReadError();
  }

  /**
   * Detect and persist unused marks for callers explicitly requesting a write.
   */
  async detectUnusedIndexes(instanceId: number): Promise<IndexUsageKey[] | { error: string }> {
    try {
      const instance = await instanceDatabaseService.getInstanceById(instanceId);
      if (!instance) return { error: '实例不存在' };

      const dbName = instance.database_name;
      if (!dbName) return { error: '实例未配置 database_name' };

      const detected = await withOnDemandDatabaseConnection(instanceId, async (conn) => {
        if (conn.db_type === 'oracle' || conn.db_type === 'dameng') {
          return { error: '当前数据库没有未使用索引统计' };
        }
        const counters = await this.readIndexUsageCounters(conn, dbName);
        const unusedIndexes = counters.filter(row => knownCounter(row) && Number(row.usage_count) === 0)
          .map(({ table_name, index_name }) => ({ table_name, index_name }));
        await this.markUnusedIndexes(instanceId, unusedIndexes);
        return unusedIndexes;
      }, { destroyOnError: true });
      return detected ?? { error: '实例连接不存在，请先连接数据库实例' };
    } catch {
      return { error: '未使用索引检测或保存失败' };
    }
  }

  /**
   * 标记未使用索引
   */
  private async markUnusedIndexes(
    instanceId: number,
    unusedIndexes: { table_name: string; index_name: string }[]
  ): Promise<void> {
    const pool = dbConnection.getPool();
    if (!pool) throw new Error('索引标记保存失败');

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      // 先将该实例的所有索引标记为未未使用
      await conn.execute(
        'UPDATE index_info SET is_unused = FALSE WHERE instance_id = ?',
        [instanceId]
      );

      // 再将未使用的索引标记为 TRUE
      if (unusedIndexes.length > 0) {
        for (const idx of unusedIndexes) {
          await conn.execute(
            `UPDATE index_info SET is_unused = TRUE
             WHERE instance_id = ? AND table_name = ? AND index_name = ?`,
            [instanceId, idx.table_name, idx.index_name]
          );
        }
      }
      await conn.commit();
    } catch (error) {
      try { await conn.rollback(); } catch { conn.destroy(); }
      throw new Error('索引标记保存失败');
    } finally {
      conn.release();
    }
  }

  /**
   * 达梦索引采集 — 使用 ALL_INDEXES / ALL_IND_COLUMNS（无 DBA_SEGMENTS 权限时自动降级）
   */
  private async collectDamengIndexes(dmConnection: any, username: string): Promise<IndexEntry[]> {
    const owner = username.toUpperCase();
    const entries: IndexEntry[] = [];

    let hasDbaSegments = false;
    try {
      await dmConnection.execute('SELECT 1 FROM DBA_SEGMENTS WHERE ROWNUM = 1');
      hasDbaSegments = true;
    } catch {
      hasDbaSegments = false;
    }

    const sql = hasDbaSegments
      ? `
        SELECT
          i.TABLE_NAME, i.INDEX_NAME, i.INDEX_TYPE, i.UNIQUENESS,
          c.COLUMN_NAME, c.COLUMN_POSITION,
          NVL(i.NUM_ROWS, 0) as num_rows,
          NVL(s.BYTES, 0) as index_size
        FROM ALL_INDEXES i
        JOIN ALL_IND_COLUMNS c ON c.INDEX_OWNER = i.OWNER AND c.INDEX_NAME = i.INDEX_NAME AND c.TABLE_NAME = i.TABLE_NAME
        LEFT JOIN DBA_SEGMENTS s ON s.OWNER = i.OWNER AND s.SEGMENT_NAME = i.INDEX_NAME AND s.SEGMENT_TYPE = 'INDEX'
        WHERE i.OWNER = :owner
        ORDER BY i.TABLE_NAME, i.INDEX_NAME, c.COLUMN_POSITION
      `
      : `
        SELECT
          i.TABLE_NAME, i.INDEX_NAME, i.INDEX_TYPE, i.UNIQUENESS,
          c.COLUMN_NAME, c.COLUMN_POSITION,
          NVL(i.NUM_ROWS, 0) as num_rows,
          0 as index_size
        FROM ALL_INDEXES i
        JOIN ALL_IND_COLUMNS c ON c.INDEX_OWNER = i.OWNER AND c.INDEX_NAME = i.INDEX_NAME AND c.TABLE_NAME = i.TABLE_NAME
        WHERE i.OWNER = :owner
        ORDER BY i.TABLE_NAME, i.INDEX_NAME, c.COLUMN_POSITION
      `;

    const result = await dmConnection.execute(sql, [owner]);

    for (const row of result.rows) {
      const isUnique = row[3] === 'UNIQUE' ? 0 : 1;
      entries.push({
        table_name: `${owner}.${row[0]}`,
        index_name: row[1] as string,
        column_name: row[4] as string,
        seq_in_index: Number(row[5]) || 1,
        non_unique: isUnique,
        cardinality: Number(row[6]) || 0,
        sub_part: null,
        nullable: 'YES',
        index_type: row[2] as string,
        comment: isUnique === 0 ? 'UNIQUE' : null,
      });
    }

    return entries;
  }

  /**
   * Oracle 索引采集 — 使用 ALL_INDEXES + ALL_IND_COLUMNS
   */
  private async collectOracleIndexes(oracleConnection: any, username: string): Promise<IndexEntry[]> {
    const owner = username.toUpperCase();
    const entries: IndexEntry[] = [];

    // DBA_SEGMENTS 可能无权限，降级查询
    let indexSizeSql: string;
    try {
      await oracleConnection.execute('SELECT 1 FROM DBA_SEGMENTS WHERE ROWNUM = 1');
      indexSizeSql = `LEFT JOIN DBA_SEGMENTS s ON s.OWNER = i.OWNER AND s.SEGMENT_NAME = i.INDEX_NAME AND s.SEGMENT_TYPE = 'INDEX'`;
    } catch {
      indexSizeSql = '';  // 无 DBA 权限时不查询索引大小
    }

    const result = await oracleConnection.execute(`
      SELECT
        i.TABLE_NAME, i.INDEX_NAME, i.INDEX_TYPE, i.UNIQUENESS,
        c.COLUMN_NAME, c.COLUMN_POSITION,
        0 as num_rows
      FROM ALL_INDEXES i
      JOIN ALL_IND_COLUMNS c ON c.INDEX_OWNER = i.OWNER AND c.INDEX_NAME = i.INDEX_NAME AND c.TABLE_NAME = i.TABLE_NAME
      WHERE i.OWNER = :owner
      ORDER BY i.TABLE_NAME, i.INDEX_NAME, c.COLUMN_POSITION
    `, [owner]);

    for (const row of result.rows) {
      const isUnique = row[3] === 'UNIQUE' ? 0 : 1;
      entries.push({
        table_name: `${owner}.${row[0]}`,
        index_name: row[1] as string,
        column_name: row[4] as string,
        seq_in_index: Number(row[5]) || 1,
        non_unique: isUnique,
        cardinality: 0,
        sub_part: null,
        nullable: 'YES',
        index_type: row[2] as string,
        comment: isUnique === 0 ? 'UNIQUE' : null,
      });
    }

    return entries;
  }
}

// 单例
export const indexService = new IndexService();
