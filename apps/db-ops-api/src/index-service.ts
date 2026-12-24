/**
 * 索引管理服务 — 从 managed database 采集索引信息，检测冗余和未使用索引
 */
import type { DatabaseConnection } from './database-service.js';
import { withOnDemandDatabaseConnection } from './on-demand-db.js';
import { instanceDatabaseService } from './instance-database-service.js';
import { dbConnection, decryptData } from './db-connection.js';
import { withTransaction } from './db/query-helper.js';
import {
  indexDatabaseService,
  type IndexEntry,
  type IndexRow,
  type RedundantIndexReport,
} from './index-database-service.js';

export interface RedundantIndex {
  redundant: { tableName: string; indexName: string; columns: string[]; nonUnique: boolean };
  coveredBy: { tableName: string; indexName: string; columns: string[]; nonUnique: boolean };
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
  async collectIndexes(
    instanceId: number,
  ): Promise<{ collected: number; indexes: number; tables: number } | { error: string }> {
    try {
      const instance = await instanceDatabaseService.getInstanceById(instanceId);
      if (!instance) return { error: '实例不存在' };

      const collected = await withOnDemandDatabaseConnection(instanceId, async (conn) => {
        let indexEntries: IndexEntry[];
        if (conn.db_type === 'mysql') {
          if (!instance.database_name) return { error: '实例未配置 database_name' };
          if (!conn.pool) return { error: '实例连接池未初始化' };
          indexEntries = await this.collectMySQLIndexes(conn.pool, instance.database_name);
        } else if (conn.db_type === 'postgresql') {
          indexEntries = await this.collectAllPGIndexes(instance);
        } else if (conn.db_type === 'dameng') {
          if (!conn.dmConnection) return { error: '达梦连接未初始化' };
          indexEntries = await this.collectOracleStyleIndexes(conn.dmConnection, instance.username, true);
        } else if (conn.db_type === 'oracle') {
          if (!conn.oracleConnection) return { error: 'Oracle 连接未初始化' };
          indexEntries = await this.collectOracleStyleIndexes(conn.oracleConnection, instance.username, false);
        } else {
          return { error: `不支持的数据库类型: ${conn.db_type}` };
        }

        const result = await indexDatabaseService.saveIndexData(instanceId, indexEntries);
        if (!result.success) return { error: result.error || '保存索引数据失败' };

        const distinctIndexes = new Set(indexEntries.map(e => `${e.table_name}.${e.index_name}`));
        const distinctTables = new Set(indexEntries.map(e => e.table_name));
        return { collected: indexEntries.length, indexes: distinctIndexes.size, tables: distinctTables.size };
      }, { destroyOnError: true });
      return collected ?? { error: '实例连接不存在，请先连接数据库实例' };
    } catch (error: any) {
      console.error('采集索引失败:', error);
      return { error: error.message || '采集索引时发生未知错误' };
    }
  }

  private async collectMySQLIndexes(pool: any, dbName: string): Promise<IndexEntry[]> {
    const [rows] = await pool.execute(
      `SELECT TABLE_NAME, INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME,
              CARDINALITY, SUB_PART, NULLABLE, INDEX_TYPE, COMMENT
       FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = ?
       ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
      [dbName],
    ) as any;
    if (!Array.isArray(rows) || rows.length === 0) return [];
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

  private async withPgClient<T>(instance: any, database: string, password: string, closeWarn: string, fn: (client: any) => Promise<T>): Promise<T> {
    const PgClient = (await import('pg')).Client;
    const client = new PgClient({
      host: instance.host, port: instance.port, user: instance.username, password, database, connectionTimeoutMillis: 5000,
    });
    try {
      await client.connect();
      return await fn(client);
    } finally {
      try { await client.end(); } catch { console.warn(closeWarn); }
    }
  }

  private async collectAllPGIndexes(instance: any): Promise<IndexEntry[]> {
    let password: string;
    try { password = instance.password_encrypted ? decryptData(instance.password_encrypted) : ''; }
    catch { throw new Error('实例密码解密失败，请检查密文和 ENCRYPTION_KEY'); }

    const databases = await this.withPgClient(instance, instance.database_name || 'postgres', password, '[PG] 索引发现连接关闭失败', async (client) => {
      const dbResult = await client.query(`
        SELECT datname FROM pg_database WHERE datistemplate = false AND datname NOT IN ('postgres') ORDER BY datname
      `);
      return new Set<string>([instance.database_name || 'postgres', ...dbResult.rows.map((r: any) => r.datname)]);
    });

    const allIndexes: IndexEntry[] = [];
    const errors: string[] = [];
    for (const dbName of databases) {
      try {
        const indexes = await this.withPgClient(instance, dbName, password, '[PG] 索引采集连接关闭失败', (c) => this.collectPGDatabaseIndexes(c, dbName));
        allIndexes.push(...indexes);
        if (indexes.length > 0) {
          console.log(`📇 [PG/${dbName}] 采集 ${new Set(indexes.map(i => i.table_name)).size} 张表，${new Set(indexes.map(i => i.index_name)).size} 个索引`);
        }
      } catch (e: any) {
        errors.push(`${dbName}: ${e.message}`);
        console.error(`[PG/${dbName}] 索引采集失败:`, e.message);
      }
    }
    if (allIndexes.length === 0 && errors.length > 0) throw new Error('所有数据库索引采集失败: ' + errors.join('; '));
    return allIndexes;
  }

  private async collectPGDatabaseIndexes(client: any, dbName: string): Promise<IndexEntry[]> {
    const idxRows = await client.query(`
      SELECT n.nspname as schema_name, t.relname as table_name, i.relname as index_name,
             ix.indisunique as non_unique, a.attname as column_name, ix.indisvalid as is_valid,
             am.amname as index_type, a.attnum as ordinal_position,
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
    return (idxRows.rows || []).map((row: any) => ({
      table_name: `${dbName}.${row.schema_name}.${row.table_name}`,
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

  async detectRedundantIndexes(instanceId: number): Promise<RedundantIndex[] | { error: string }> {
    try {
      const indexRows = await indexDatabaseService.getIndexesByInstance(instanceId);
      const tableMap = new Map<string, Map<string, { columns: string[]; nonUnique: number; subParts: (number | null)[] }>>();
      for (const row of indexRows) {
        if (!tableMap.has(row.table_name)) tableMap.set(row.table_name, new Map());
        const indexMap = tableMap.get(row.table_name)!;
        if (!indexMap.has(row.index_name)) indexMap.set(row.index_name, { columns: [], nonUnique: row.non_unique, subParts: [] });
        const idx = indexMap.get(row.index_name)!;
        idx.columns[row.seq_in_index - 1] = row.column_name;
        idx.subParts[row.seq_in_index - 1] = row.sub_part;
      }

      const redundantList: RedundantIndex[] = [];
      for (const [tableName, indexMap] of tableMap) {
        const indexes = Array.from(indexMap.entries()).map(([indexName, data]) => ({
          indexName, tableName, columns: data.columns.filter(Boolean), nonUnique: data.nonUnique, subParts: data.subParts,
        }));
        for (let i = 0; i < indexes.length; i++) {
          const a = indexes[i];
          if (a.indexName === 'PRIMARY' || a.nonUnique === 0) continue;
          for (let j = 0; j < indexes.length; j++) {
            const b = indexes[j];
            if (i === j || b.nonUnique === 0 || a.columns.length >= b.columns.length) continue;
            if (!this.isPrefixWithSubPart(a.columns, b.columns, a.subParts, b.subParts)) continue;
            if (redundantList.some(r => r.redundant.tableName === tableName && r.redundant.indexName === a.indexName && r.coveredBy.indexName === b.indexName)) continue;
            redundantList.push({
              redundant: { tableName, indexName: a.indexName, columns: a.columns, nonUnique: a.nonUnique === 1 },
              coveredBy: { tableName, indexName: b.indexName, columns: b.columns, nonUnique: b.nonUnique === 1 },
              reason: `索引 \`${a.indexName}\` (${a.columns.join(', ')}) 的列是 \`${b.indexName}\` (${b.columns.join(', ')}) 的前缀，可以被覆盖`,
            });
          }
        }
      }

      const reports: RedundantIndexReport[] = redundantList.map(r => ({
        instance_id: instanceId,
        table_name: r.redundant.tableName,
        redundant_index: r.redundant.indexName,
        covered_by_index: r.coveredBy.indexName,
        reason: r.reason,
      }));
      const saved = await indexDatabaseService.saveRedundancyReport(instanceId, reports);
      return saved.success ? redundantList : { error: saved.error || '冗余报告保存失败' };
    } catch (error: any) {
      console.error('冗余检测失败:', error);
      return { error: error.message || '冗余检测时发生未知错误' };
    }
  }

  private isPrefixWithSubPart(shorter: string[], longer: string[], shorterSubParts: (number | null)[], longerSubParts: (number | null)[]): boolean {
    if (shorter.length >= longer.length) return false;
    return shorter.every((col, i) => col === longer[i] && shorterSubParts[i] === longerSubParts[i]);
  }

  async readUnusedIndexObservation(instanceId: number): Promise<IndexUsageObservation> {
    const snapshot = await indexDatabaseService.getIndexesByInstance(instanceId);
    if (!snapshot.length) return { rows: [], evidence: { status: 'no-snapshot' } };

    const instance = await instanceDatabaseService.getInstanceById(instanceId);
    const source: IndexUsageSource | undefined = instance?.db_type === 'mysql' ? 'mysql-performance-schema'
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
      try { return await this.readIndexUsageCounters(conn, database); }
      catch { throw new IndexUsageReadError(); }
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
    return { rows, evidence: { status: covered.size ? 'available' : 'no-evidence', source, observedAt, covered: covered.size } };
  }

  private async readIndexUsageCounters(conn: DatabaseConnection, database: string): Promise<IndexUsageCounter[]> {
    if (conn.db_type === 'mysql' && conn.pool) {
      const [rows] = await conn.pool.execute(
        `SELECT object_name AS table_name, index_name, count_star AS usage_count
         FROM performance_schema.table_io_waits_summary_by_index_usage
         WHERE object_schema = ? AND index_name IS NOT NULL AND index_name <> 'PRIMARY'
           AND @@GLOBAL.performance_schema = 1
           AND EXISTS (SELECT 1 FROM performance_schema.setup_instruments WHERE NAME = 'wait/io/table/sql/handler' AND ENABLED = 'YES')`,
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
         WHERE current_setting('track_counts')::boolean AND NOT idx.indisprimary AND idx.indisvalid`,
        [database],
      );
      return result.rows;
    }
    throw new IndexUsageReadError();
  }

  async detectUnusedIndexes(instanceId: number): Promise<IndexUsageKey[] | { error: string }> {
    try {
      const instance = await instanceDatabaseService.getInstanceById(instanceId);
      if (!instance) return { error: '实例不存在' };
      const dbName = instance.database_name;
      if (!dbName) return { error: '实例未配置 database_name' };

      const detected = await withOnDemandDatabaseConnection(instanceId, async (conn) => {
        if (conn.db_type === 'oracle' || conn.db_type === 'dameng') return { error: '当前数据库没有未使用索引统计' };
        const counters = await this.readIndexUsageCounters(conn, dbName);
        const unusedIndexes = counters
          .filter(row => knownCounter(row) && Number(row.usage_count) === 0)
          .map(({ table_name, index_name }) => ({ table_name, index_name }));
        await this.markUnusedIndexes(instanceId, unusedIndexes);
        return unusedIndexes;
      }, { destroyOnError: true });
      return detected ?? { error: '实例连接不存在，请先连接数据库实例' };
    } catch {
      return { error: '未使用索引检测或保存失败' };
    }
  }

  private async markUnusedIndexes(instanceId: number, unusedIndexes: IndexUsageKey[]): Promise<void> {
    const pool = dbConnection.getPool();
    if (!pool) throw new Error('索引标记保存失败');
    try {
      await withTransaction(pool, async (conn) => {
        await conn.execute('UPDATE index_info SET is_unused = FALSE WHERE instance_id = ?', [instanceId]);
        for (const idx of unusedIndexes) {
          await conn.execute(
            'UPDATE index_info SET is_unused = TRUE WHERE instance_id = ? AND table_name = ? AND index_name = ?',
            [instanceId, idx.table_name, idx.index_name],
          );
        }
      });
    } catch {
      throw new Error('索引标记保存失败');
    }
  }

  /** Oracle / 达梦共用 ALL_INDEXES + ALL_IND_COLUMNS 采集（达梦探测 DBA_SEGMENTS 权限自动降级） */
  private async collectOracleStyleIndexes(connection: any, username: string, withDamengStats: boolean): Promise<IndexEntry[]> {
    const owner = username.toUpperCase();
    let hasDbaSegments = false;
    try {
      await connection.execute('SELECT 1 FROM DBA_SEGMENTS WHERE ROWNUM = 1');
      hasDbaSegments = true;
    } catch {
      hasDbaSegments = false;
    }

    const sql = withDamengStats && hasDbaSegments
      ? `SELECT i.TABLE_NAME, i.INDEX_NAME, i.INDEX_TYPE, i.UNIQUENESS, c.COLUMN_NAME, c.COLUMN_POSITION,
                NVL(i.NUM_ROWS, 0) as num_rows, NVL(s.BYTES, 0) as index_size
         FROM ALL_INDEXES i
         JOIN ALL_IND_COLUMNS c ON c.INDEX_OWNER = i.OWNER AND c.INDEX_NAME = i.INDEX_NAME AND c.TABLE_NAME = i.TABLE_NAME
         LEFT JOIN DBA_SEGMENTS s ON s.OWNER = i.OWNER AND s.SEGMENT_NAME = i.INDEX_NAME AND s.SEGMENT_TYPE = 'INDEX'
         WHERE i.OWNER = :owner ORDER BY i.TABLE_NAME, i.INDEX_NAME, c.COLUMN_POSITION`
      : `SELECT i.TABLE_NAME, i.INDEX_NAME, i.INDEX_TYPE, i.UNIQUENESS, c.COLUMN_NAME, c.COLUMN_POSITION,
                ${withDamengStats ? 'NVL(i.NUM_ROWS, 0) as num_rows, 0 as index_size' : '0 as num_rows'}
         FROM ALL_INDEXES i
         JOIN ALL_IND_COLUMNS c ON c.INDEX_OWNER = i.OWNER AND c.INDEX_NAME = i.INDEX_NAME AND c.TABLE_NAME = i.TABLE_NAME
         WHERE i.OWNER = :owner ORDER BY i.TABLE_NAME, i.INDEX_NAME, c.COLUMN_POSITION`;

    const result = await connection.execute(sql, [owner]);
    return (result.rows || []).map((row: any) => {
      const isUnique = row[3] === 'UNIQUE' ? 0 : 1;
      return {
        table_name: `${owner}.${row[0]}`,
        index_name: row[1] as string,
        column_name: row[4] as string,
        seq_in_index: Number(row[5]) || 1,
        non_unique: isUnique,
        cardinality: withDamengStats ? Number(row[6]) || 0 : 0,
        sub_part: null,
        nullable: 'YES',
        index_type: row[2] as string,
        comment: isUnique === 0 ? 'UNIQUE' : null,
      };
    });
  }
}

export const indexService = new IndexService();
