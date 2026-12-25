import type { DatabaseConnection } from './database-service.js';
import { withOnDemandDatabaseConnection } from './on-demand-db.js';
import { instanceDatabaseService } from './instance-database-service.js';
import { dbConnection, decryptData } from './db-connection.js';
import { withTransaction } from './db/query-helper.js';
import { indexDatabaseService, type IndexEntry, type IndexRow, type RedundantIndexReport } from './index-database-service.js';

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
  evidence: { status: 'available' | 'no-evidence' | 'no-snapshot' | 'unsupported'; source?: IndexUsageSource; observedAt?: string; covered?: number };
};

const indexIdentity = (r: IndexUsageKey) => JSON.stringify([r.table_name, r.index_name]);
const knownCounter = (r: IndexUsageCounter) => r.usage_count != null && r.usage_count !== '' && Number.isFinite(Number(r.usage_count)) && Number(r.usage_count) >= 0;

export class IndexUsageReadError extends Error { constructor() { super('索引使用统计读取失败'); } }

class IndexService {
  async collectIndexes(instanceId: number): Promise<{ collected: number; indexes: number; tables: number } | { error: string }> {
    try {
      const instance = await instanceDatabaseService.getInstanceById(instanceId);
      if (!instance) return { error: '实例不存在' };
      const collected = await withOnDemandDatabaseConnection(instanceId, async conn => {
        let entries: IndexEntry[];
        if (conn.db_type === 'mysql') {
          if (!instance.database_name) return { error: '实例未配置 database_name' };
          if (!conn.pool) return { error: '实例连接池未初始化' };
          entries = await this.collectMySQLIndexes(conn.pool, instance.database_name);
        } else if (conn.db_type === 'postgresql') entries = await this.collectAllPGIndexes(instance);
        else if (conn.db_type === 'dameng') {
          if (!conn.dmConnection) return { error: '达梦连接未初始化' };
          entries = await this.collectOracleStyleIndexes(conn.dmConnection, instance.username, true);
        } else if (conn.db_type === 'oracle') {
          if (!conn.oracleConnection) return { error: 'Oracle 连接未初始化' };
          entries = await this.collectOracleStyleIndexes(conn.oracleConnection, instance.username, false);
        } else return { error: `不支持的数据库类型: ${conn.db_type}` };

        const res = await indexDatabaseService.saveIndexData(instanceId, entries);
        if (!res.success) return { error: res.error || '保存索引数据失败' };
        return { collected: entries.length, indexes: new Set(entries.map(e => `${e.table_name}.${e.index_name}`)).size, tables: new Set(entries.map(e => e.table_name)).size };
      }, { destroyOnError: true });
      return collected ?? { error: '实例连接不存在，请先连接数据库实例' };
    } catch (err: any) { console.error('采集索引失败:', err); return { error: err.message || '采集索引时发生未知错误' }; }
  }

  private async collectMySQLIndexes(pool: any, dbName: string): Promise<IndexEntry[]> {
    const [rows] = await pool.execute(
      `SELECT TABLE_NAME, INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME, CARDINALITY, SUB_PART, NULLABLE, INDEX_TYPE, COMMENT
       FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
      [dbName],
    ) as any;
    return Array.isArray(rows) ? rows.map((r: any) => ({
      table_name: r.TABLE_NAME, index_name: r.INDEX_NAME, column_name: r.COLUMN_NAME, seq_in_index: Number(r.SEQ_IN_INDEX) || 0,
      non_unique: Number(r.NON_UNIQUE) ?? 1, cardinality: Number(r.CARDINALITY) || 0, sub_part: r.SUB_PART ? Number(r.SUB_PART) : null,
      nullable: r.NULLABLE || 'YES', index_type: r.INDEX_TYPE || 'BTREE', comment: r.COMMENT || null,
    })) : [];
  }

  private async withPgClient<T>(instance: any, database: string, pwd: string, closeWarn: string, fn: (client: any) => Promise<T>): Promise<T> {
    const PgClient = (await import('pg')).Client;
    const client = new PgClient({ host: instance.host, port: instance.port, user: instance.username, password: pwd, database, connectionTimeoutMillis: 5000 });
    try { await client.connect(); return await fn(client); }
    finally { try { await client.end(); } catch { console.warn(closeWarn); } }
  }

  private async collectAllPGIndexes(instance: any): Promise<IndexEntry[]> {
    let pwd: string;
    try { pwd = instance.password_encrypted ? decryptData(instance.password_encrypted) : ''; }
    catch { throw new Error('实例密码解密失败，请检查密文和 ENCRYPTION_KEY'); }

    const databases = await this.withPgClient(instance, instance.database_name || 'postgres', pwd, '[PG] 索引发现连接关闭失败', async c => {
      const r = await c.query(`SELECT datname FROM pg_database WHERE datistemplate = false AND datname NOT IN ('postgres') ORDER BY datname`);
      return new Set<string>([instance.database_name || 'postgres', ...r.rows.map((row: any) => row.datname)]);
    });

    const all: IndexEntry[] = [], errors: string[] = [];
    for (const dbName of databases) {
      try {
        const list = await this.withPgClient(instance, dbName, pwd, '[PG] 索引采集连接关闭失败', c => this.collectPGDatabaseIndexes(c, dbName));
        all.push(...list);
        if (list.length) console.log(`📇 [PG/${dbName}] 采集 ${new Set(list.map(i => i.table_name)).size} 张表，${new Set(list.map(i => i.index_name)).size} 个索引`);
      } catch (e: any) { errors.push(`${dbName}: ${e.message}`); console.error(`[PG/${dbName}] 索引采集失败:`, e.message); }
    }
    if (!all.length && errors.length) throw new Error(`所有数据库索引采集失败: ${errors.join('; ')}`);
    return all;
  }

  private async collectPGDatabaseIndexes(client: any, dbName: string): Promise<IndexEntry[]> {
    const res = await client.query(`
      SELECT n.nspname as schema_name, t.relname as table_name, i.relname as index_name, ix.indisunique as non_unique, a.attname as column_name,
             ix.indisvalid as is_valid, am.amname as index_type, a.attnum as ordinal_position,
             array_position(ix.indkey, a.attnum) - array_lower(ix.indkey, 1) + 1 AS seq
      FROM pg_index ix JOIN pg_class t ON t.oid = ix.indrelid JOIN pg_class i ON i.oid = ix.indexrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(ix.indkey)
      JOIN pg_am am ON am.oid = i.relam WHERE n.nspname NOT IN ('pg_catalog', 'pg_toast', 'information_schema')
      ORDER BY n.nspname, t.relname, i.relname, seq`);
    return (res.rows || []).map((r: any) => ({
      table_name: `${dbName}.${r.schema_name}.${r.table_name}`, index_name: r.index_name, column_name: r.column_name,
      seq_in_index: r.seq || 1, non_unique: r.non_unique ? 0 : 1, cardinality: 0, sub_part: null,
      nullable: 'YES', index_type: r.index_type || 'btree', comment: r.is_valid ? null : 'invalid',
    }));
  }

  async detectRedundantIndexes(instanceId: number): Promise<RedundantIndex[] | { error: string }> {
    try {
      const indexRows = await indexDatabaseService.getIndexesByInstance(instanceId);
      const tableMap = new Map<string, Map<string, { columns: string[]; nonUnique: number; subParts: (number | null)[] }>>();
      for (const r of indexRows) {
        let idxMap = tableMap.get(r.table_name);
        if (!idxMap) { idxMap = new Map(); tableMap.set(r.table_name, idxMap); }
        let idx = idxMap.get(r.index_name);
        if (!idx) { idx = { columns: [], nonUnique: r.non_unique, subParts: [] }; idxMap.set(r.index_name, idx); }
        idx.columns[r.seq_in_index - 1] = r.column_name;
        idx.subParts[r.seq_in_index - 1] = r.sub_part;
      }

      const redundantList: RedundantIndex[] = [];
      for (const [tableName, idxMap] of tableMap) {
        const indexes = Array.from(idxMap.entries()).map(([indexName, d]) => ({ indexName, tableName, columns: d.columns.filter(Boolean), nonUnique: d.nonUnique, subParts: d.subParts }));
        for (let i = 0; i < indexes.length; i++) {
          const a = indexes[i];
          if (a.indexName === 'PRIMARY' || a.nonUnique === 0) continue;
          for (let j = 0; j < indexes.length; j++) {
            const b = indexes[j];
            if (i === j || b.nonUnique === 0 || a.columns.length >= b.columns.length) continue;
            if (!a.columns.every((col, k) => col === b.columns[k] && a.subParts[k] === b.subParts[k])) continue;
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
        instance_id: instanceId, table_name: r.redundant.tableName, redundant_index: r.redundant.indexName, covered_by_index: r.coveredBy.indexName, reason: r.reason,
      }));
      const saved = await indexDatabaseService.saveRedundancyReport(instanceId, reports);
      return saved.success ? redundantList : { error: saved.error || '冗余报告保存失败' };
    } catch (err: any) { console.error('冗余检测失败:', err); return { error: err.message || '冗余检测时发生未知错误' }; }
  }

  async readUnusedIndexObservation(instanceId: number): Promise<IndexUsageObservation> {
    const snapshot = await indexDatabaseService.getIndexesByInstance(instanceId);
    if (!snapshot.length) return { rows: [], evidence: { status: 'no-snapshot' } };
    const inst = await instanceDatabaseService.getInstanceById(instanceId);
    if (!inst) throw new IndexUsageReadError();
    const source: IndexUsageSource | undefined = inst.db_type === 'mysql' ? 'mysql-performance-schema' : inst.db_type === 'postgresql' ? 'postgresql-pg-stat-user-indexes' : undefined;
    if (!source) return { rows: [], evidence: { status: 'unsupported' } };
    if (!inst.database_name) return { rows: [], evidence: { status: 'no-evidence', source } };

    const counters = await withOnDemandDatabaseConnection(instanceId, async conn => {
      if (conn.db_type !== inst.db_type || conn.config.database !== inst.database_name || conn.config.host !== inst.host || conn.config.port !== inst.port || conn.config.user !== inst.username) throw new IndexUsageReadError();
      try { return await this.readIndexUsageCounters(conn, inst.database_name!); } catch { throw new IndexUsageReadError(); }
    }, { destroyOnError: true });
    if (!counters) throw new IndexUsageReadError();

    const observedAt = new Date().toISOString(), observed = new Map(counters.filter(knownCounter).map(r => [indexIdentity(r), Number(r.usage_count)])), covered = new Set<string>();
    const rows = snapshot.filter(r => { const id = indexIdentity(r); if (observed.has(id)) covered.add(id); return observed.get(id) === 0; }).map(r => ({ ...r, is_unused: true }));
    return { rows, evidence: { status: covered.size ? 'available' : 'no-evidence', source, observedAt, covered: covered.size } };
  }

  private async readIndexUsageCounters(conn: DatabaseConnection, database: string): Promise<IndexUsageCounter[]> {
    if (conn.db_type === 'mysql' && conn.pool) {
      const [rows] = await conn.pool.execute(
        `SELECT object_name AS table_name, index_name, count_star AS usage_count FROM performance_schema.table_io_waits_summary_by_index_usage
         WHERE object_schema = ? AND index_name IS NOT NULL AND index_name <> 'PRIMARY' AND @@GLOBAL.performance_schema = 1
           AND EXISTS (SELECT 1 FROM performance_schema.setup_instruments WHERE NAME = 'wait/io/table/sql/handler' AND ENABLED = 'YES')`,
        [database],
      );
      return rows as IndexUsageCounter[];
    }
    if (conn.db_type === 'postgresql' && conn.pgClient) {
      const res = await conn.pgClient.query(
        `SELECT $1::text || '.' || stats.schemaname || '.' || stats.relname AS table_name, stats.indexrelname AS index_name, stats.idx_scan AS usage_count
         FROM pg_stat_user_indexes stats JOIN pg_index idx ON idx.indexrelid = stats.indexrelid
         WHERE current_setting('track_counts')::boolean AND NOT idx.indisprimary AND idx.indisvalid`,
        [database],
      );
      return res.rows;
    }
    throw new IndexUsageReadError();
  }

  async detectUnusedIndexes(instanceId: number): Promise<IndexUsageKey[] | { error: string }> {
    try {
      const inst = await instanceDatabaseService.getInstanceById(instanceId);
      if (!inst) return { error: '实例不存在' };
      if (!inst.database_name) return { error: '实例未配置 database_name' };
      const detected = await withOnDemandDatabaseConnection(instanceId, async conn => {
        if (conn.db_type === 'oracle' || conn.db_type === 'dameng') return { error: '当前数据库没有未使用索引统计' };
        const unused = (await this.readIndexUsageCounters(conn, inst.database_name!))
          .filter(r => knownCounter(r) && Number(r.usage_count) === 0).map(({ table_name, index_name }) => ({ table_name, index_name }));
        const pool = dbConnection.getPool();
        if (!pool) throw new Error('索引标记保存失败');
        try {
          await withTransaction(pool, async tx => {
            await tx.execute('UPDATE index_info SET is_unused = FALSE WHERE instance_id = ?', [instanceId]);
            for (const idx of unused) await tx.execute('UPDATE index_info SET is_unused = TRUE WHERE instance_id = ? AND table_name = ? AND index_name = ?', [instanceId, idx.table_name, idx.index_name]);
          });
        } catch { throw new Error('索引标记保存失败'); }
        return unused;
      }, { destroyOnError: true });
      return detected ?? { error: '实例连接不存在，请先连接数据库实例' };
    } catch { return { error: '未使用索引检测或保存失败' }; }
  }

  private async collectOracleStyleIndexes(connection: any, username: string, withDamengStats: boolean): Promise<IndexEntry[]> {
    const owner = username.toUpperCase();
    let hasDba = false;
    try { await connection.execute('SELECT 1 FROM DBA_SEGMENTS WHERE ROWNUM = 1'); hasDba = true; } catch { hasDba = false; }
    const sql = withDamengStats && hasDba
      ? `SELECT i.TABLE_NAME, i.INDEX_NAME, i.INDEX_TYPE, i.UNIQUENESS, c.COLUMN_NAME, c.COLUMN_POSITION, NVL(i.NUM_ROWS, 0) as num_rows, NVL(s.BYTES, 0) as index_size
         FROM ALL_INDEXES i JOIN ALL_IND_COLUMNS c ON c.INDEX_OWNER = i.OWNER AND c.INDEX_NAME = i.INDEX_NAME AND c.TABLE_NAME = i.TABLE_NAME
         LEFT JOIN DBA_SEGMENTS s ON s.OWNER = i.OWNER AND s.SEGMENT_NAME = i.INDEX_NAME AND s.SEGMENT_TYPE = 'INDEX'
         WHERE i.OWNER = :owner ORDER BY i.TABLE_NAME, i.INDEX_NAME, c.COLUMN_POSITION`
      : `SELECT i.TABLE_NAME, i.INDEX_NAME, i.INDEX_TYPE, i.UNIQUENESS, c.COLUMN_NAME, c.COLUMN_POSITION, ${withDamengStats ? 'NVL(i.NUM_ROWS, 0) as num_rows, 0 as index_size' : '0 as num_rows'}
         FROM ALL_INDEXES i JOIN ALL_IND_COLUMNS c ON c.INDEX_OWNER = i.OWNER AND c.INDEX_NAME = i.INDEX_NAME AND c.TABLE_NAME = i.TABLE_NAME
         WHERE i.OWNER = :owner ORDER BY i.TABLE_NAME, i.INDEX_NAME, c.COLUMN_POSITION`;
    const res = await connection.execute(sql, [owner]);
    return (res.rows || []).map((r: any) => ({
      table_name: `${owner}.${r[0]}`, index_name: r[1] as string, column_name: r[4] as string, seq_in_index: Number(r[5]) || 1,
      non_unique: r[3] === 'UNIQUE' ? 0 : 1, cardinality: withDamengStats ? Number(r[6]) || 0 : 0,
      sub_part: null, nullable: 'YES', index_type: r[2] as string, comment: r[3] === 'UNIQUE' ? 'UNIQUE' : null,
    }));
  }
}

export const indexService = new IndexService();
