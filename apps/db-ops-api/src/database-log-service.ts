import mysql from 'mysql2/promise';
import { dbConnection } from './db-connection.js';
import { databaseService } from './database-service.js';
import { instanceDatabaseService } from './instance-database-service.js';
import { instanceAccessLifecycle } from './resources/instance-access-lifecycle.js';

export interface DatabaseLogCollectionResult {
  succeeded: number; unavailable: number; failed: number;
  reason?: 'PLATFORM_STORAGE_UNAVAILABLE' | 'INSTANCE_ENUMERATION_UNAVAILABLE' | 'NO_SUPPORTED_INSTANCES';
}
export interface DatabaseLogAvailability {
  hasHistory: boolean; source: 'mysql_error' | 'pg_log' | null;
  sourceStatus: 'available' | 'not-configured' | 'connection-unavailable' | 'source-forbidden' | 'source-unavailable' | 'unknown';
}
export interface DetectedPattern { pattern: string; severity: 'warning' | 'error' | 'critical'; message: string; }
export interface DatabaseLog {
  id: number; instance_id: number; log_level: 'info' | 'warning' | 'error' | 'critical';
  source: 'mysql_slow' | 'mysql_error' | 'pg_log' | 'other'; message: string; raw_content: string;
  detected_patterns: DetectedPattern[] | null; collected_at: Date; created_at: Date;
}
interface PostgreSQLLogStats {
  xact_rollback: number; deadlocks: number; temp_files: number; blk_read_time: number; blk_write_time: number; stats_reset: string | null;
}

const LOG_PATTERNS: ReadonlyArray<{ regex: RegExp; pattern: string; severity: 'warning' | 'error' | 'critical'; message: string }> = [
  { regex: /OUT\s+OF\s+MEMORY|OOM/, pattern: 'OUT_OF_MEMORY', severity: 'critical', message: '内存不足 (OOM)' },
  { regex: /DISK\s+FULL|NO\s+SPACE\s+LEFT/, pattern: 'DISK_FULL', severity: 'critical', message: '磁盘空间不足' },
  { regex: /TABLE.*FULL/, pattern: 'TABLE_FULL', severity: 'critical', message: '表空间已满' },
  { regex: /CONNECTION\s+REFUSED|CONNECTION\s+TIMEOUT/, pattern: 'CONNECTION_ERROR', severity: 'error', message: '连接被拒绝或超时' },
  { regex: /TOO\s+MANY\s+CONNECTIONS/, pattern: 'TOO_MANY_CONNECTIONS', severity: 'error', message: '连接数过多' },
  { regex: /REPLICATION.*(ERROR|STOPPED|BROKEN)/, pattern: 'REPLICATION_ERROR', severity: 'error', message: '复制异常' },
  { regex: /LOCK\s+WAIT\s+TIMEOUT/, pattern: 'LOCK_TIMEOUT', severity: 'warning', message: '锁等待超时' },
  { regex: /AUTHENTICATION\s+FAILURE/, pattern: 'AUTH_FAILURE', severity: 'warning', message: '认证失败' },
  { regex: /DEADLOCK/, pattern: 'DEADLOCK', severity: 'warning', message: '死锁检测' },
  { regex: /I\/O.*延迟|IO.*LATENCY|TEMP.*FILE.*异常/, pattern: 'IO_LATENCY', severity: 'warning', message: 'I/O 延迟升高' },
  { regex: /事务回滚.*异常|TRANSACTION.*ROLLBACK/, pattern: 'TRANSACTION_ROLLBACK', severity: 'warning', message: '事务回滚异常' },
];

class DatabaseLogService {
  private lastCollectTime = new Map<number, Date>();
  private pgLastStats = new Map<number, Map<string, PostgreSQLLogStats>>();
  private mysqlCollecting = new Set<number>();
  private getPool(): mysql.Pool | null { return dbConnection.getPool(); }

  async collectLogs(signal?: AbortSignal): Promise<DatabaseLogCollectionResult> {
    signal?.throwIfAborted();
    const result: DatabaseLogCollectionResult = { succeeded: 0, unavailable: 0, failed: 0 };
    if (!this.getPool()) return { ...result, reason: 'PLATFORM_STORAGE_UNAVAILABLE' };
    let instances;
    try { instances = await instanceDatabaseService.getAllInstances(); }
    catch { signal?.throwIfAborted(); return { ...result, reason: 'INSTANCE_ENUMERATION_UNAVAILABLE' }; }
    for (const inst of instances) {
      signal?.throwIfAborted();
      if (inst.db_type !== 'mysql' && inst.db_type !== 'postgresql') continue;
      try {
        const ok = await instanceAccessLifecycle.track(inst.id, () =>
          inst.db_type === 'mysql' ? this.collectMySQLErrorLogs(inst, signal) : this.collectPostgreSQLLogs(inst, signal));
        result[ok ? 'succeeded' : 'unavailable']++;
      } catch (error) {
        signal?.throwIfAborted(); result.failed++;
        console.error(`[日志] 采集实例 ${inst.name} 日志失败:`, error);
      }
    }
    signal?.throwIfAborted();
    if (!result.succeeded && !result.unavailable && !result.failed) result.reason = 'NO_SUPPORTED_INSTANCES';
    return result;
  }

  private async collectMySQLErrorLogs(instance: any, signal?: AbortSignal): Promise<boolean> {
    const conn = databaseService.getConnection(instance.id);
    if (!conn?.connected || !conn.pool || this.mysqlCollecting.has(instance.id)) return false;
    this.mysqlCollecting.add(instance.id);
    const newLogs: DatabaseLog[] = [];
    try {
      const pool = this.getPool();
      if (!pool) throw new Error('系统数据库未连接');
      const [check] = await (conn.pool as mysql.Pool).query<mysql.RowDataPacket[]>(
        `SELECT COUNT(*) as cnt FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'performance_schema' AND TABLE_NAME = 'error_log'`,
      );
      if (!check[0]?.cnt) { console.warn(`[日志] [${instance.name}] performance_schema.error_log 不可用，跳过`); return false; }

      signal?.throwIfAborted();
      const [posRows] = await pool.execute<mysql.RowDataPacket[]>(
        `SELECT MAX(source_position) AS position FROM database_logs WHERE instance_id = ? AND source = 'mysql_error'`, [instance.id],
      );
      const lastPos = posRows[0]?.position;
      const [rows] = await (conn.pool as mysql.Pool).query<mysql.RowDataPacket[]>(
        `SELECT CAST(UNIX_TIMESTAMP(LOGGED) AS CHAR) AS source_position, ERROR_CODE AS ERROR_NUMBER, PRIO AS ERROR_SEVERITY, DATA AS ERROR_DATA
         FROM performance_schema.error_log ${lastPos == null ? '' : 'WHERE LOGGED > FROM_UNIXTIME(CAST(? AS DECIMAL(20,6)))'} ORDER BY LOGGED ASC LIMIT 200`,
        lastPos == null ? [] : [lastPos],
      );
      await instanceAccessLifecycle.assertAvailable(instance.id);
      for (const row of rows) {
        signal?.throwIfAborted();
        if (instanceAccessLifecycle.isRevoked(instance.id)) return false;
        const pos = row.source_position;
        if (typeof pos !== 'string' || !/^\d{1,14}\.\d{6}$/.test(pos)) throw new Error('MySQL 日志源水位无效');
        const message = row.ERROR_DATA ? String(row.ERROR_DATA).substring(0, 1000) : `[${row.ERROR_NUMBER}] ${row.ERROR_SEVERITY}`;
        const patterns = this.detectPatterns(message);
        const log: DatabaseLog = {
          id: 0, instance_id: instance.id, source: 'mysql_error', log_level: this.mapMySQLSeverity(row.ERROR_SEVERITY),
          message, raw_content: String(row.ERROR_DATA || '').substring(0, 5000), detected_patterns: patterns.length ? patterns : null,
          collected_at: new Date(Number(pos) * 1000), created_at: new Date(),
        };
        if (await this.insertLog(log, pos)) newLogs.push(log);
      }
      return true;
    } finally {
      this.mysqlCollecting.delete(instance.id);
      if (newLogs.length && !signal?.aborted && !instanceAccessLifecycle.isRevoked(instance.id)) console.log(`[日志] [${instance.name}] 采集 ${newLogs.length} 条 MySQL 错误日志`);
    }
  }

  private async collectPostgreSQLLogs(instance: any, signal?: AbortSignal): Promise<boolean> {
    const conn = databaseService.getConnection(instance.id);
    if (!conn?.connected || !conn.pgClient) return false;
    const prevStats = this.pgLastStats.get(instance.id);
    try {
      const result = await conn.pgClient.query(
        `SELECT datname, xact_commit, xact_rollback, deadlocks, temp_files, temp_bytes, blk_read_time, blk_write_time, stats_reset
         FROM pg_stat_database WHERE datname NOT IN ('template0', 'template1')`,
      );
      const newLogs: DatabaseLog[] = [], statsCache = new Map<string, PostgreSQLLogStats>();
      const pushSignal = (level: 'warning' | 'error', msg: string, raw: Record<string, unknown>, fallback: DetectedPattern) => {
        const patterns = this.detectPatterns(msg);
        newLogs.push({
          id: 0, instance_id: instance.id, log_level: level, source: 'pg_log', message: msg,
          raw_content: JSON.stringify(raw), detected_patterns: patterns.length ? patterns : [fallback],
          collected_at: new Date(), created_at: new Date(),
        });
      };

      for (const row of result.rows) {
        const cur: PostgreSQLLogStats = {
          xact_rollback: Number(row.xact_rollback) || 0, deadlocks: Number(row.deadlocks) || 0, temp_files: Number(row.temp_files) || 0,
          blk_read_time: Number(row.blk_read_time) || 0, blk_write_time: Number(row.blk_write_time) || 0,
          stats_reset: row.stats_reset instanceof Date ? row.stats_reset.toISOString() : row.stats_reset ?? null,
        };
        statsCache.set(row.datname, cur);
        const prev = prevStats?.get(row.datname);
        if (!prev || prev.stats_reset !== cur.stats_reset || cur.xact_rollback < prev.xact_rollback || cur.deadlocks < prev.deadlocks
          || cur.temp_files < prev.temp_files || cur.blk_read_time < prev.blk_read_time || cur.blk_write_time < prev.blk_write_time) continue;

        const rbDelta = cur.xact_rollback - prev.xact_rollback;
        if (cur.xact_rollback > 0 && rbDelta > 10) pushSignal(rbDelta > 50 ? 'error' : 'warning', `[${row.datname}] 事务回滚异常增多：+${rbDelta} 次`, { datname: row.datname, xact_rollback: cur.xact_rollback, delta: rbDelta }, { pattern: 'TRANSACTION_ROLLBACK', severity: 'warning', message: '事务回滚异常' });
        const dlDelta = cur.deadlocks - prev.deadlocks;
        if (cur.deadlocks > 0 && dlDelta > 0) pushSignal('warning', `[${row.datname}] 检测到死锁：+${dlDelta}`, { datname: row.datname, deadlocks: cur.deadlocks, delta: dlDelta }, { pattern: 'DEADLOCK', severity: 'warning', message: '死锁检测' });
        const tfDelta = cur.temp_files - prev.temp_files;
        if (cur.temp_files > 100 && tfDelta > 10) pushSignal('warning', `[${row.datname}] 临时文件使用异常：+${tfDelta} 个`, { datname: row.datname, temp_files: cur.temp_files, delta: tfDelta }, { pattern: 'TEMP_FILE_SPIKE', severity: 'warning', message: '临时文件使用异常' });

        for (const [dir, label, counter] of [['read', '读', 'blk_read_time'], ['write', '写', 'blk_write_time']] as const) {
          const total = cur[counter], delta = total - prev[counter];
          if (total > 1000 && delta > 500) pushSignal('warning', `[${row.datname}] I/O 延迟升高：${label} +${delta.toFixed(2)} ms（累计 ${total} ms）`, { datname: row.datname, direction: dir, [counter]: total, delta }, { pattern: 'IO_LATENCY', severity: 'warning', message: 'I/O 延迟升高' });
        }
      }

      await instanceAccessLifecycle.assertAvailable(instance.id);
      signal?.throwIfAborted();
      if (newLogs.length > 0) {
        const pool = this.getPool();
        if (!pool) throw new Error('系统数据库未连接');
        await pool.execute(
          `INSERT INTO database_logs (instance_id, log_level, source, message, raw_content, detected_patterns, collected_at) VALUES ${newLogs.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ')}`,
          newLogs.flatMap(l => [l.instance_id, l.log_level, l.source, l.message, l.raw_content, JSON.stringify(l.detected_patterns), l.collected_at]),
        );
      }
      this.pgLastStats.set(instance.id, statsCache);
      this.lastCollectTime.set(instance.id, new Date());
      if (newLogs.length > 0 && !signal?.aborted && !instanceAccessLifecycle.isRevoked(instance.id)) console.log(`[日志] [${instance.name}] 采集 ${newLogs.length} 条 PostgreSQL 异常信号`);
      return true;
    } catch (error) { throw new Error('PostgreSQL 日志采集异常', { cause: error }); }
  }

  private async insertLog(log: DatabaseLog, position: string): Promise<boolean> {
    const pool = this.getPool();
    if (!pool) throw new Error('系统数据库未连接');
    try {
      await pool.execute(
        `INSERT INTO database_logs (instance_id, log_level, source, message, raw_content, detected_patterns, collected_at, source_position) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [log.instance_id, log.log_level, log.source, log.message, log.raw_content, log.detected_patterns ? JSON.stringify(log.detected_patterns) : null, log.collected_at, position],
      );
      return true;
    } catch (error: any) {
      if (error.code !== 'ER_DUP_ENTRY') throw error;
      const [existing] = await pool.execute<mysql.RowDataPacket[]>(`SELECT id FROM database_logs WHERE instance_id = ? AND source = ? AND source_position = ?`, [log.instance_id, log.source, position]);
      if (!existing.length) throw error;
      return false;
    }
  }

  private mapMySQLSeverity(sev: string | number): 'info' | 'warning' | 'error' | 'critical' {
    if (typeof sev === 'string') {
      const u = sev.toUpperCase();
      return u.includes('CRIT') || u.includes('FATAL') || u.includes('EMERG') ? 'critical' : u.includes('ERR') ? 'error' : u.includes('WARN') ? 'warning' : 'info';
    }
    return typeof sev === 'number' ? (sev >= 3 ? 'critical' : sev === 2 ? 'error' : sev === 1 ? 'warning' : 'info') : 'info';
  }

  detectPatterns(message: string): DetectedPattern[] {
    const upper = message.toUpperCase();
    return LOG_PATTERNS.filter(p => p.regex.test(upper) || p.regex.test(message)).map(({ pattern, severity, message: msg }) => ({ pattern, severity, message: msg }));
  }

  async getAvailability(instanceId: number): Promise<DatabaseLogAvailability> {
    const pool = this.getPool();
    if (!pool) throw new Error('LOGS_UNAVAILABLE');
    const [rows] = await pool.execute<mysql.RowDataPacket[]>(
      `SELECT db_type, status, lifecycle_state, EXISTS(SELECT 1 FROM database_logs WHERE instance_id = i.id) AS has_history FROM database_instances i WHERE i.id = ?`, [instanceId],
    );
    const inst = rows[0];
    const result: DatabaseLogAvailability = { hasHistory: Number(inst?.has_history) === 1, source: null, sourceStatus: 'not-configured' };
    if (!inst || inst.status !== 'active' || inst.lifecycle_state !== 'available') return result;
    const source = inst.db_type === 'mysql' ? 'mysql_error' : inst.db_type === 'postgresql' ? 'pg_log' : null;
    if (!source) return result;
    result.source = source;
    result.sourceStatus = await this.checkSource(instanceId, source);
    return result;
  }

  private async probeSourceConnection(conn: any, source: NonNullable<DatabaseLogAvailability['source']>): Promise<DatabaseLogAvailability['sourceStatus']> {
    try {
      if (source === 'mysql_error' && conn.pool) await conn.pool.query({ sql: 'SELECT LOGGED, ERROR_CODE, PRIO, DATA FROM performance_schema.error_log LIMIT 0', timeout: 3000 });
      else if (source === 'pg_log' && conn.pgClient) await conn.pgClient.query({ text: 'SELECT datname, xact_commit, xact_rollback, deadlocks, temp_files, temp_bytes, blk_read_time, blk_write_time, stats_reset FROM pg_stat_database LIMIT 0', query_timeout: 3000 });
      else return 'connection-unavailable';
      return 'available';
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code && ['ER_TABLEACCESS_DENIED_ERROR', 'ER_DBACCESS_DENIED_ERROR', 'ER_COLUMNACCESS_DENIED_ERROR', '42501'].includes(code)) return 'source-forbidden';
      if (code && ['ER_NO_SUCH_TABLE', 'ER_BAD_FIELD_ERROR', '42P01', '42703'].includes(code)) return 'source-unavailable';
      if (code && (code.startsWith('08') || ['ECONNRESET', 'ECONNREFUSED', 'PROTOCOL_CONNECTION_LOST'].includes(code))) return 'connection-unavailable';
      return 'unknown';
    }
  }

  private async checkSource(instanceId: number, source: NonNullable<DatabaseLogAvailability['source']>): Promise<DatabaseLogAvailability['sourceStatus']> {
    return instanceAccessLifecycle.track(instanceId, async () => {
      if (instanceAccessLifecycle.isRevoked(instanceId)) return 'not-configured';
      const existing = databaseService.getConnection(instanceId);
      if (existing?.connected) {
        const status = await this.probeSourceConnection(existing, source);
        return instanceAccessLifecycle.isRevoked(instanceId) ? 'not-configured' : (status ?? 'connection-unavailable');
      }
      if (typeof databaseService.withConnection !== 'function') return 'connection-unavailable';
      try {
        const status = await databaseService.withConnection(instanceId, async conn => {
          if (instanceAccessLifecycle.isRevoked(instanceId)) return 'not-configured' as const;
          return !conn?.connected ? 'connection-unavailable' as const : this.probeSourceConnection(conn, source);
        });
        return instanceAccessLifecycle.isRevoked(instanceId) ? 'not-configured' : (status ?? 'connection-unavailable');
      } catch { return instanceAccessLifecycle.isRevoked(instanceId) ? 'not-configured' : 'connection-unavailable'; }
    });
  }

  async getLogs(instanceId: number, options?: { level?: string; startTime?: string; endTime?: string; limit?: number; offset?: number; strict?: boolean }): Promise<{ logs: DatabaseLog[]; total: number }> {
    const pool = this.getPool();
    if (!pool) { if (options?.strict) throw new Error('LOGS_UNAVAILABLE'); return { logs: [], total: 0 }; }
    try {
      let where = 'WHERE instance_id = ?';
      const params: any[] = [instanceId];
      if (options?.level) { where += ' AND log_level = ?'; params.push(options.level); }
      if (options?.startTime) { where += ' AND collected_at >= ?'; params.push(options.startTime); }
      if (options?.endTime) { where += ' AND collected_at <= ?'; params.push(options.endTime); }
      const [countRows] = await pool.execute(`SELECT COUNT(*) as cnt FROM database_logs ${where}`, params) as any;
      const [rows] = await pool.execute(
        `SELECT id, instance_id, log_level, source, message, raw_content, detected_patterns, collected_at, created_at FROM database_logs ${where} ORDER BY collected_at DESC LIMIT ? OFFSET ?`,
        [...params, options?.limit ?? 50, options?.offset ?? 0],
      ) as any;
      return { logs: rows.map((r: any) => this.parseRow(r)), total: countRows[0]?.cnt || 0 };
    } catch (error) {
      console.error('[日志] 查询日志列表失败:', error);
      if (options?.strict) throw new Error('LOGS_QUERY_FAILED', { cause: error });
      return { logs: [], total: 0 };
    }
  }

  async getLogsStats(instanceId: number, hours = 24): Promise<any> {
    const pool = this.getPool();
    if (!pool) return null;
    try {
      const since = new Date(Date.now() - hours * 3600_000);
      const [levelRows] = await pool.execute(
        `SELECT COUNT(*) as total, SUM(CASE WHEN log_level = 'info' THEN 1 ELSE 0 END) as info, SUM(CASE WHEN log_level = 'warning' THEN 1 ELSE 0 END) as warning,
                SUM(CASE WHEN log_level = 'error' THEN 1 ELSE 0 END) as error, SUM(CASE WHEN log_level = 'critical' THEN 1 ELSE 0 END) as critical
         FROM database_logs WHERE instance_id = ? AND collected_at >= ?`,
        [instanceId, since],
      ) as any;
      const l = levelRows[0] ?? {};
      const [patternRows] = await pool.execute(
        `SELECT detected_patterns FROM database_logs WHERE instance_id = ? AND collected_at >= ? AND detected_patterns IS NOT NULL`, [instanceId, since],
      ) as any;
      const counts: Record<string, number> = {};
      for (const r of patternRows) {
        try {
          const list = typeof r.detected_patterns === 'string' ? JSON.parse(r.detected_patterns) : r.detected_patterns;
          if (Array.isArray(list)) for (const p of list) counts[p.pattern] = (counts[p.pattern] || 0) + 1;
        } catch { /* ignore */ }
      }
      const [trendRows] = await pool.execute(
        `SELECT DATE_FORMAT(collected_at, '%Y-%m-%d %H:00:00') as time_slot, COUNT(*) as cnt FROM database_logs WHERE instance_id = ? AND collected_at >= ? GROUP BY time_slot ORDER BY time_slot ASC`,
        [instanceId, since],
      ) as any;
      return {
        total: l.total || 0,
        by_level: { info: l.info || 0, warning: l.warning || 0, error: l.error || 0, critical: l.critical || 0 },
        by_pattern: Object.entries(counts).map(([pattern, count]) => ({ pattern, count })).sort((a, b) => b.count - a.count).slice(0, 20),
        trend: trendRows.map((r: any) => ({ time: r.time_slot, count: Number(r.cnt) })),
      };
    } catch (error) { console.error('[日志] 获取日志统计失败:', error); return null; }
  }

  private parseRow(row: any): DatabaseLog {
    if (row.detected_patterns && typeof row.detected_patterns === 'string') {
      try { row.detected_patterns = JSON.parse(row.detected_patterns); } catch { row.detected_patterns = null; }
    }
    return row as DatabaseLog;
  }
}

export const databaseLogService = new DatabaseLogService();
