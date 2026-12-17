import { dbConnection } from '../../db-connection.js';
import type { RowDataPacket } from 'mysql2/promise';
import { readHertzBeatBindings, type HertzBeatBinding } from './bindings.js';

export type ManagedMonitorState = 'creating' | 'active' | 'retiring' | 'retired';

export interface ManagedMonitorRow extends RowDataPacket {
  instance_id: number;
  source_id: string;
  owner_key: string;
  state: ManagedMonitorState;
  monitor_id: number | null;
  binding: HertzBeatBinding | null;
  collection_interval: number;
}

export type ManagedDatabaseApp = 'postgresql' | 'mysql';
export const managedDatabaseApps = ['postgresql', 'mysql'] as const;
export const managedPostgresEnabled = () => process.env.SLIDE_HERTZBEAT_MANAGED_POSTGRES === 'true';
export const managedMysql84Enabled = () => process.env.SLIDE_HERTZBEAT_MANAGED_MYSQL84 === 'true';
export const managedDatabasesEnabled = () => managedPostgresEnabled() || managedMysql84Enabled();
export const managedAppEnabled = (app: string): app is ManagedDatabaseApp =>
  app === 'postgresql' ? managedPostgresEnabled() : app === 'mysql' && managedMysql84Enabled();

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
  if (colRow) return true;
  if (!managedDatabasesEnabled()) return false;
  const [[row]] = await pool.execute<RowDataPacket[]>(`SELECT m.instance_id FROM hertzbeat_managed_monitors m
    JOIN database_instances i ON i.id=m.instance_id WHERE m.monitor_endpoint=? AND i.db_type='mysql' LIMIT 1`, [`${host}:${port}`]);
  return Boolean(row);
}

export async function loadManagedBindings(
  pool: { execute(sql: string): Promise<unknown> }, configured: readonly HertzBeatBinding[] = readHertzBeatBindings(),
): Promise<readonly HertzBeatBinding[]> {
  const [rows] = await pool.execute(
    "SELECT binding FROM hertzbeat_managed_monitors WHERE state IN ('active', 'retiring', 'retired') AND binding IS NOT NULL ORDER BY instance_id",
  ) as [ManagedMonitorRow[]];
  const values = [...configured, ...rows.map(row => row.binding)];
  const validated = readHertzBeatBindings({ SLIDE_HERTZBEAT_BINDINGS: JSON.stringify(values) });
  if (validated.length !== values.length) throw new Error('HERTZBEAT_MANAGED_BINDINGS_INVALID');
  return [...configured, ...validated.slice(configured.length)];
}

export async function platformManagedBindings(configured = readHertzBeatBindings(), executor?: Parameters<typeof loadManagedBindings>[0]) {
  if (!managedDatabasesEnabled()) return configured;
  const pool = executor ?? dbConnection.getPool();
  if (!pool) throw new Error('PLATFORM_UNAVAILABLE');
  return loadManagedBindings(pool, configured);
}

export async function isManagedMonitor(id: number): Promise<boolean> {
  if (!managedDatabasesEnabled()) return false;
  const pool = dbConnection.getPool();
  if (!pool) throw new Error('PLATFORM_UNAVAILABLE');
  const [[row]] = await pool.execute<RowDataPacket[]>('SELECT instance_id FROM hertzbeat_managed_monitors WHERE instance_id=?', [id]);
  return Boolean(row);
}
