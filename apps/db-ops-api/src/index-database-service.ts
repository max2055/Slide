import mysql from 'mysql2/promise';
import { dbConnection } from './db-connection';
import { batchInsert, requirePool, withTransaction, type SqlTransactionalConnection } from './db/query-helper.js';

export interface IndexEntry {
  table_name: string; index_name: string; column_name: string; seq_in_index: number; non_unique: number;
  cardinality: number; sub_part: number | null; nullable: string; index_type: string; comment: string | null;
}
export interface RedundantIndexReport { instance_id: number; table_name: string; redundant_index: string; covered_by_index: string; reason: string; }
export interface IndexRow extends IndexEntry { id: number; collected_at: Date; is_unused: boolean; }
export interface RedundancyReportRow { id: number; table_name: string; redundant_index: string; covered_by_index: string; reason: string; created_at: Date; }

const INDEX_SELECT_SQL = 'SELECT id, table_name, index_name, column_name, seq_in_index, non_unique, cardinality, sub_part, nullable, index_type, comment, collected_at, is_unused FROM index_info';
const INDEX_INSERT_COLUMNS = ['instance_id', 'table_name', 'index_name', 'column_name', 'seq_in_index', 'non_unique', 'cardinality', 'sub_part', 'nullable', 'index_type', 'comment', 'collected_at'] as const;
const REDUNDANCY_INSERT_COLUMNS = ['instance_id', 'table_name', 'redundant_index', 'covered_by_index', 'reason'] as const;

class IndexDatabaseService {
  private async replaceSnapshot(instanceId: number, write: (conn: SqlTransactionalConnection) => Promise<void>): Promise<void> {
    const pool = requirePool('索引存储暂不可用');
    try {
      await withTransaction(pool, async conn => {
        const [rows] = await conn.execute<mysql.RowDataPacket[]>('SELECT id FROM database_instances WHERE id = ? FOR UPDATE', [instanceId]);
        if (!rows.length) throw new Error('实例不存在');
        await write(conn);
      });
    } catch { throw new Error('索引存储更新失败'); }
  }

  private async queryIndexRows(whereSql: string, orderBySql: string, params: any[], errLabel: string): Promise<IndexRow[]> {
    try {
      const [rows] = await requirePool('索引存储暂不可用').execute(`${INDEX_SELECT_SQL} WHERE ${whereSql} ORDER BY ${orderBySql}`, params) as any;
      return rows as IndexRow[];
    } catch (err) { console.error(`${errLabel}:`, err); throw new Error('索引存储暂不可用'); }
  }

  async saveIndexData(instanceId: number, entries: IndexEntry[]): Promise<{ success: boolean; count: number; error?: string }> {
    if (!dbConnection.getPool()) return { success: false, count: 0, error: '数据库未连接' };
    try {
      const collectedAt = new Date();
      await this.replaceSnapshot(instanceId, async conn => {
        await conn.execute('DELETE FROM index_info WHERE instance_id = ?', [instanceId]);
        await batchInsert(conn, 'index_info', INDEX_INSERT_COLUMNS, entries.map(e => [
          instanceId, e.table_name, e.index_name, e.column_name, e.seq_in_index || 0, e.non_unique ?? 1, e.cardinality || 0, e.sub_part, e.nullable || 'YES', e.index_type || 'BTREE', e.comment, collectedAt,
        ]));
      });
      return { success: true, count: entries.length };
    } catch (err) { console.error('保存索引数据失败:', err); return { success: false, count: 0, error: '索引存储更新失败' }; }
  }

  getIndexesByInstance(instanceId: number): Promise<IndexRow[]> { return this.queryIndexRows('instance_id = ?', 'table_name, index_name, seq_in_index', [instanceId], '获取实例索引失败'); }
  getIndexesByTable(instanceId: number, tableName: string): Promise<IndexRow[]> { return this.queryIndexRows('instance_id = ? AND table_name = ?', 'index_name, seq_in_index', [instanceId, tableName], '获取表索引失败'); }
  getUnusedIndexes(instanceId: number): Promise<IndexRow[]> { return this.queryIndexRows('instance_id = ? AND is_unused = TRUE', 'table_name, index_name, seq_in_index', [instanceId], '获取未使用索引失败'); }

  async getRedundancyReport(instanceId: number): Promise<RedundancyReportRow[]> {
    try {
      const [rows] = await requirePool('索引存储暂不可用').execute(
        'SELECT id, table_name, redundant_index, covered_by_index, reason, created_at FROM index_redundancy_report WHERE instance_id = ? ORDER BY table_name, redundant_index', [instanceId],
      ) as any;
      return rows as RedundancyReportRow[];
    } catch (err) { console.error('获取冗余报告失败:', err); throw new Error('索引存储暂不可用'); }
  }

  async saveRedundancyReport(instanceId: number, reports: RedundantIndexReport[]): Promise<{ success: boolean; count: number; error?: string }> {
    if (!dbConnection.getPool()) return { success: false, count: 0, error: '数据库未连接' };
    if (reports.some(r => r.instance_id !== instanceId)) return { success: false, count: 0, error: '报告实例不匹配' };
    try {
      await this.replaceSnapshot(instanceId, async conn => {
        await conn.execute('DELETE FROM index_redundancy_report WHERE instance_id = ?', [instanceId]);
        await batchInsert(conn, 'index_redundancy_report', REDUNDANCY_INSERT_COLUMNS, reports.map(r => [r.instance_id, r.table_name, r.redundant_index, r.covered_by_index, r.reason]));
      });
      return { success: true, count: reports.length };
    } catch (err) { console.error('保存冗余报告失败:', err); return { success: false, count: 0, error: '索引存储更新失败' }; }
  }
}

export const indexDatabaseService = new IndexDatabaseService();
