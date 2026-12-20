import { ActorAuthenticationError, type ActorContext } from '../../auth/actor-context.js';
import { dbConnection } from '../../db-connection.js';
import { openBoundMetrics } from './bound-metrics.js';
import { HertzBeatAccessChanged } from './metrics.js';
import type { RowDataPacket } from 'mysql2/promise';

export type ManagedDatabaseApp = 'postgresql' | 'mysql';

export async function isManagedMysqlEndpoint(host: string, port: number): Promise<boolean> {
  const pool = dbConnection.getPool();
  if (!pool) throw new Error('PLATFORM_UNAVAILABLE');
  const [[colRow]] = await pool.execute<RowDataPacket[]>(
    `SELECT id FROM database_instances
      WHERE db_type = 'mysql' AND lifecycle_state <> 'deleted' AND hertzbeat_sync_status <> 'none'
        AND COALESCE(hertzbeat_monitor_host, host) = ? AND COALESCE(hertzbeat_monitor_port, port) = ?
      LIMIT 1`,
    [host, port],
  );
  return Boolean(colRow);
}

export async function databaseMonitoringApp(
  id: number, executor?: { execute(sql: string, values: unknown[]): Promise<unknown> }, activeOnly = false,
): Promise<ManagedDatabaseApp | undefined> {
  const pool = executor ?? dbConnection.getPool();
  if (!pool) throw new Error('PLATFORM_UNAVAILABLE');
  const [[row]] = await pool.execute(
    'SELECT db_type, hertzbeat_sync_status, hertzbeat_monitor_id FROM database_instances WHERE id=?',
    [id],
  ) as [RowDataPacket[]];
  const has188 = row?.hertzbeat_sync_status !== undefined && row.hertzbeat_sync_status !== 'none';
  const active188 = row?.hertzbeat_sync_status === 'synced' && row.hertzbeat_monitor_id != null;
  if (row?.db_type === 'postgresql' && (activeOnly ? active188 : has188)) return 'postgresql';
  if (row?.db_type === 'mysql' && (activeOnly ? active188 : has188)) return 'mysql';
}

export const databaseMonitoringOnly = async (id: number, executor?: Parameters<typeof databaseMonitoringApp>[1]) =>
  Boolean(await databaseMonitoringApp(id, executor));

type SnapshotKind = 'sessions' | 'topsql' | 'capacity';

export const databaseSnapshotErrors = {
  SOURCE_NOT_BOUND: '未关联监控任务',
  SOURCE_NOT_COLLECTED: '当前监控模板未采集此项',
  SOURCE_STALE: '监控样本已过期',
  SOURCE_UNAVAILABLE: '暂未取得有效的监控样本',
} as const;

type SnapshotError = keyof typeof databaseSnapshotErrors;

export function databaseSnapshotError(error: unknown): SnapshotError {
  if (error instanceof Error && Object.hasOwn(databaseSnapshotErrors, error.message))
    return error.message as SnapshotError;
  return 'SOURCE_UNAVAILABLE';
}

export async function readDatabaseSnapshot(id: number, kind: SnapshotKind, actor?: ActorContext) {
  try {
    const { binding, reader, reauthorize } = await openBoundMetrics({ type: 'instance', id }, actor);
    const { app } = binding;
    const groupId = kind === 'capacity' && app === 'oracle' ? 'tablespace'
      : { sessions: 'session-snapshot', topsql: 'workload-rank', capacity: 'database-size' }[kind];
    const profile = await reader.catalog(binding, reauthorize, { approvedOnly: true });
    const group = profile.groups?.find(group => group.id === groupId);
    if (!group) throw new Error('SOURCE_NOT_COLLECTED');
    const sample = await reader.query(binding, {
      operation: 'latest-group', metricId: groupId, catalogRevision: profile.catalogRevision,
    }, reauthorize, { approvedOnly: true });
    if (sample?.operation !== 'latest-group' || !sample.time || sample.status !== 'available' || !sample.rows.length) {
      throw new Error(sample?.status === 'stale' ? 'SOURCE_STALE' : 'SOURCE_UNAVAILABLE');
    }
    const rows = sample.rows.map(row => Object.fromEntries(group.columns.map((column, index) => [column.id, row.values[index]])));
    if (rows.some(row => row['session-id'] === 'unavailable' || row['statement-id'] === 'unavailable')) {
      throw new Error('SOURCE_UNAVAILABLE');
    }
    return { app, observedAt: sample.time, rows, group, dimensions: sample.rows.map(row => row.dimension) };
  } catch (error) {
    if (error instanceof ActorAuthenticationError) throw error;
    if (error instanceof HertzBeatAccessChanged) throw new Error('RESOURCE_FORBIDDEN');
    const code = error instanceof Error ? error.message : '';
    if (['RESOURCE_FORBIDDEN', 'HERTZBEAT_FORBIDDEN'].includes(code)) throw new Error('RESOURCE_FORBIDDEN');
    if (code === 'HERTZBEAT_NOT_BOUND') throw new Error('SOURCE_NOT_BOUND');
    throw new Error(databaseSnapshotError(error));
  }
}

export function projectDatabaseCapacity(snapshot: Awaited<ReturnType<typeof readDatabaseSnapshot>>) {
  const { app, group, rows, dimensions, observedAt } = snapshot;
  const oracle = app === 'oracle';
  const id = oracle ? 'bytes' : 'size-bytes';
  const unit = oracle ? 'MB' : 'B';
  if (!group.columns.some(column => column.id === id && column.type === 'number' && column.unit === unit))
    return null;
  if (oracle) {
    if (dimensions.includes(null) || new Set(dimensions).size !== rows.length
      || !['file-id', 'tablespace-name'].every(key => group.columns.some(column =>
        column.id === key && column.type === 'text' && column.unit === null))) return null;
  } else if (rows.length !== 1 || dimensions[0] !== null) return null;
  let size = 0;
  for (const row of rows) {
    const value = snapshotNumber(row[id]);
    if (value === undefined) return null;
    size += value;
  }
  if (!Number.isFinite(size)) return null;
  const scope = app === 'mysql' ? '监控账号可见的业务库表及索引'
    : oracle ? `已采集的 ${rows.length} 个永久数据文件分配量合计`
    : app === 'dm' ? '当前数据库永久数据文件分配量'
    : '监控账号当前连接的数据库';
  return { total_size_gb: size / (oracle ? 1024 : 1024 ** 3), observed_at: new Date(observedAt).toISOString(),
    scope, source: '监控采样', details_unavailable: true, top_tables: [] };
}

export function snapshotNumber(value: unknown): number | undefined {
  const number = typeof value === 'number' ? value
    : typeof value === 'string' && /^\d+(?:\.\d+)?$/u.test(value) ? Number(value) : NaN;
  return Number.isFinite(number) && number >= 0 ? number : undefined;
}

export function projectDatabaseSessions(rows: Awaited<ReturnType<typeof readDatabaseSnapshot>>['rows']) {
  return rows.flatMap(row => {
    if (row['session-id'] === 'none') return [];
    const pid = snapshotNumber(row['session-id']);
    const seconds = snapshotNumber(row['duration-seconds']);
    if (pid === undefined || !Number.isSafeInteger(pid) || pid < 1 || seconds === undefined)
      throw new Error('SOURCE_UNAVAILABLE');
    return [{
      id: pid,
      database: typeof row['database-name'] === 'string' ? row['database-name'] : '',
      state: typeof row['activity-state'] === 'string' ? row['activity-state'] : '',
      wait_kind: typeof row['wait-kind'] === 'string' ? row['wait-kind'] : '',
      time_seconds: Math.round(seconds * 10) / 10,
      query: null,
    }];
  });
}

// Accepted non-SQL statement fingerprints:
// - PostgreSQL queryid: signed 64-bit integer (-?[0-9]{1,20})
// - MySQL performance_schema DIGEST: 64-char hex ([a-fA-F0-9]{64})
// - Dameng DM8 V$SQL_HISTORY MD5 digest: 32-char hex ([a-fA-F0-9]{32})
// - Oracle v$sqlstats SQL_ID: 13-char lowercase Base32 excluding e/i/l/o ([0-9a-df-hj-km-np-z]{13})
const STATEMENT_FINGERPRINT_PATTERN = /^(?:-?[0-9]{1,20}|[a-fA-F0-9]{64}|[a-fA-F0-9]{32}|[0-9a-df-hj-km-np-z]{13})$/u;

export function projectDatabaseRanking(rows: Awaited<ReturnType<typeof readDatabaseSnapshot>>['rows']) {
  return rows.flatMap(row => {
    const id = row['statement-id'];
    if (id === 'none') return [];
    const calls = snapshotNumber(row.calls);
    const avg = snapshotNumber(row['avg-time-ms']);
    const total = snapshotNumber(row['total-time-ms']);
    if (typeof id !== 'string' || !STATEMENT_FINGERPRINT_PATTERN.test(id)
      || calls === undefined || !Number.isSafeInteger(calls) || calls <= 0
      || avg === undefined || total === undefined) throw new Error('SOURCE_UNAVAILABLE');
    return [{ id, sql_text: '指纹 ' + id, execution_count: calls, avg_time_ms: avg, total_time_ms: total,
      min_time_ms: null, max_time_ms: null, first_seen: null, last_seen: null }];
  }).sort((a, b) => b.total_time_ms - a.total_time_ms);
}
