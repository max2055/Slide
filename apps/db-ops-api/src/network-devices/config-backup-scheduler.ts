import type { PoolConnection } from 'mysql2/promise';
import { dbConnection } from '../db-connection.js';
import { CONFIG_BACKUP_RESULT_UNCONFIRMED, ConfigBackupError, configBackupService } from './config-backup-service.js';

export const BACKUP_TIME_ZONE = 'Asia/Shanghai';
export interface BackupScheduleInput { enabled: boolean; dailyTime: string; }
export interface BackupSchedule extends BackupScheduleInput {
  timeZone: typeof BACKUP_TIME_ZONE;
  lastRun: { date: string; status: 'running' | 'success' | 'failed'; errorCode: string | null } | null;
}
interface BackupTarget extends BackupScheduleInput { deviceId: number; }
export interface BackupScheduleStore {
  get(deviceId: number): Promise<BackupSchedule>; save(deviceId: number, input: BackupScheduleInput): Promise<void>;
  targets(): Promise<BackupTarget[]>; claim(target: BackupTarget, date: string): Promise<boolean>;
  finish(deviceId: number, date: string, errorCode: string | null): Promise<void>; expire(): Promise<void>;
}

export function parseBackupSchedule(value: unknown): BackupScheduleInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('CONFIG_BACKUP_SCHEDULE_INVALID');
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some((k) => k !== 'enabled' && k !== 'dailyTime') || typeof input.enabled !== 'boolean'
    || typeof input.dailyTime !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(input.dailyTime)) throw new Error('CONFIG_BACKUP_SCHEDULE_INVALID');
  return { enabled: input.enabled, dailyTime: input.dailyTime };
}

export function beijingDateTime(now: Date): { date: string; time: string } {
  const local = new Date(now.getTime() + 8 * 60 * 60 * 1000).toISOString();
  return { date: local.slice(0, 10), time: local.slice(11, 16) };
}

interface SqlPool {
  execute<T = unknown>(sql: string, values?: unknown[]): Promise<[T, unknown?]>;
  getConnection(): Promise<PoolConnection>;
}

export class MysqlBackupScheduleStore implements BackupScheduleStore {
  constructor(private readonly poolProvider: () => SqlPool | null = () => dbConnection.getPool() as unknown as SqlPool | null) {}
  private pool(): SqlPool { const p = this.poolProvider(); if (!p) throw new Error('CONFIG_BACKUP_STORE_UNAVAILABLE'); return p; }

  async get(deviceId: number): Promise<BackupSchedule> {
    const [rows] = await this.pool().execute<Array<{ enabled: number; daily_time: string }>>('SELECT enabled, daily_time FROM network_config_backup_schedules WHERE device_id = ?', [deviceId]);
    const [runs] = await this.pool().execute<Array<{ scheduled_date: string; status: 'running' | 'success' | 'failed'; error_code: string | null }>>('SELECT scheduled_date, status, error_code FROM network_config_backup_runs WHERE device_id = ? ORDER BY scheduled_date DESC LIMIT 1', [deviceId]);
    return {
      enabled: rows[0] ? Boolean(rows[0].enabled) : true, dailyTime: rows[0]?.daily_time ?? '00:00', timeZone: BACKUP_TIME_ZONE,
      lastRun: runs[0] ? { date: runs[0].scheduled_date, status: runs[0].status, errorCode: runs[0].error_code } : null,
    };
  }
  async save(deviceId: number, input: BackupScheduleInput): Promise<void> {
    await this.pool().execute(
      `INSERT INTO network_config_backup_schedules (device_id, enabled, daily_time) SELECT d.id, ?, ? FROM network_devices d WHERE d.id = ? AND d.lifecycle_state <> 'deleted' FOR SHARE
       ON DUPLICATE KEY UPDATE enabled = VALUES(enabled), daily_time = VALUES(daily_time)`, [input.enabled ? 1 : 0, input.dailyTime, deviceId],
    );
  }
  async targets(): Promise<BackupTarget[]> {
    const [rows] = await this.pool().execute<Array<{ id: number; daily_time: string }>>(
      `SELECT d.id, COALESCE(s.daily_time, '00:00') AS daily_time FROM network_devices d LEFT JOIN network_config_backup_schedules s ON s.device_id = d.id
       WHERE d.lifecycle_state <> 'deleted' AND COALESCE(s.enabled, 1) = 1 AND EXISTS (SELECT 1 FROM network_device_credentials c WHERE c.device_id = d.id AND c.protocol = 'ssh')`,
    );
    return rows.map((r) => ({ deviceId: r.id, dailyTime: r.daily_time, enabled: true }));
  }
  async claim(target: BackupTarget, date: string): Promise<boolean> {
    const [result] = await this.pool().execute<{ affectedRows: number }>(
      `INSERT IGNORE INTO network_config_backup_runs (device_id, scheduled_date, status)
       SELECT d.id, ?, 'running' FROM network_devices d LEFT JOIN network_config_backup_schedules s ON s.device_id = d.id
       WHERE d.id = ? AND d.lifecycle_state <> 'deleted' AND COALESCE(s.enabled, 1) = 1 AND COALESCE(s.daily_time, '00:00') = ?
         AND EXISTS (SELECT 1 FROM network_device_credentials c WHERE c.device_id = d.id AND c.protocol = 'ssh')`,
      [date, target.deviceId, target.dailyTime],
    );
    return result.affectedRows === 1;
  }
  async finish(deviceId: number, date: string, errorCode: string | null): Promise<void> {
    const conn = await this.pool().getConnection();
    try {
      await conn.beginTransaction();
      const [rows] = await conn.execute<any[]>(
        `SELECT status, error_code, finished_at, backup_id, EXISTS (SELECT 1 FROM audit_log_entries a WHERE a.id = r.backup_audit_id) AS audit_saved
         FROM network_config_backup_runs r WHERE device_id = ? AND scheduled_date = ? FOR UPDATE`, [deviceId, date],
      );
      const row = rows[0], expired = row?.status === 'failed' && (row.error_code === CONFIG_BACKUP_RESULT_UNCONFIRMED || row.error_code === 'CONFIG_BACKUP_INTERRUPTED');
      if (!row || (row.status !== 'running' && !expired)) { await conn.commit(); return; }
      if (row.finished_at === null || expired) {
        const outcome = row.audit_saved ? null : row.backup_id !== null && errorCode === 'CONFIG_BACKUP_STORE_UNAVAILABLE' ? CONFIG_BACKUP_RESULT_UNCONFIRMED : errorCode;
        await conn.execute(`UPDATE network_config_backup_runs SET status = 'running', error_code = ?, finished_at = CURRENT_TIMESTAMP WHERE device_id = ? AND scheduled_date = ?`, [outcome, deviceId, date]);
      }
      await conn.commit();
    } catch (error) { await conn.rollback().catch(() => undefined); throw error; }
    finally { conn.release(); }
    await this.pool().execute(`UPDATE network_config_backup_runs SET status = IF(error_code IS NULL, 'success', 'failed') WHERE device_id = ? AND scheduled_date = ? AND status = 'running' AND finished_at IS NOT NULL`, [deviceId, date]);
  }
  async expire(): Promise<void> {
    await this.pool().execute(`UPDATE network_config_backup_runs SET status = IF(error_code IS NULL, 'success', 'failed') WHERE status = 'running' AND finished_at IS NOT NULL`);
    await this.pool().execute(
      `UPDATE network_config_backup_runs r LEFT JOIN audit_log_entries a ON a.id = r.backup_audit_id
       SET r.status = IF(a.id IS NULL, 'failed', 'success'), r.error_code = IF(a.id IS NULL, ?, NULL), r.finished_at = CURRENT_TIMESTAMP
       WHERE (r.status = 'running' AND r.finished_at IS NULL AND (a.id IS NOT NULL OR r.started_at < DATE_SUB(CURRENT_TIMESTAMP, INTERVAL 10 MINUTE)))
         OR (r.status = 'failed' AND r.error_code = ? AND a.id IS NOT NULL)`,
      [CONFIG_BACKUP_RESULT_UNCONFIRMED, CONFIG_BACKUP_RESULT_UNCONFIRMED],
    );
  }
}

export class ConfigBackupScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running: Promise<void> | null = null;
  private stopped = false;
  private readonly pending = new Map<string, { deviceId: number; date: string; errorCode: string | null }>();
  constructor(private readonly store: BackupScheduleStore, private readonly collect: (deviceId: number, scheduledDate: string) => Promise<unknown>, private readonly clock: () => Date = () => new Date()) {}

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    const run = () => { void this.tick().catch(() => console.error('[ConfigBackupScheduler] CONFIG_BACKUP_SCHEDULE_FAILED')); };
    this.timer = setInterval(run, 30_000);
    run();
  }
  async stop(): Promise<void> { this.stopped = true; if (this.timer) clearInterval(this.timer); this.timer = null; await this.running; }
  tick(): Promise<void> { return (this.running ??= this.run().finally(() => { this.running = null; })); }

  private async flushResults(): Promise<void> {
    for (const [key, res] of this.pending) {
      for (let i = 0; i < 3; i++) {
        try { await this.store.finish(res.deviceId, res.date, res.errorCode); this.pending.delete(key); break; }
        catch { if (i === 2) console.error(`[ConfigBackupScheduler] device #${res.deviceId}: CONFIG_BACKUP_RESULT_PERSIST_FAILED`); }
      }
    }
  }
  private async run(): Promise<void> {
    await this.flushResults();
    await this.store.expire();
    for (const target of await this.store.targets()) {
      if (this.stopped) break;
      const local = beijingDateTime(this.clock());
      if (!target.enabled || local.time < target.dailyTime) continue;
      try {
        if (!await this.store.claim(target, local.date)) continue;
        let errorCode: string | null = null;
        try { await this.collect(target.deviceId, local.date); } catch (e) { errorCode = e instanceof ConfigBackupError ? e.code : 'CONFIG_BACKUP_FAILED'; }
        this.pending.set(`${target.deviceId}:${local.date}`, { deviceId: target.deviceId, date: local.date, errorCode });
        await this.flushResults();
      } catch { console.error(`[ConfigBackupScheduler] device #${target.deviceId}: CONFIG_BACKUP_SCHEDULE_FAILED`); }
    }
  }
}

export const backupScheduleStore = new MysqlBackupScheduleStore();
export const configBackupScheduler = new ConfigBackupScheduler(backupScheduleStore, (id, date) => configBackupService.collect(id, null, date));
