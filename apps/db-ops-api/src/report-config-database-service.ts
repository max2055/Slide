/**
 * 定时报表配置数据库服务
 */
import mysql from 'mysql2/promise';
import { dbConnection } from './db-connection';
import { reportAccessSql, type ReportAccessScope } from './report-access.js';
import { assertReportCron } from './report-cron.js';
import { buildUpdateSet, parseJsonColumn, requirePool } from './db/query-helper.js';

export interface ReportConfig {
  id: number;
  name: string;
  cron: string;
  type: string;
  instance_id: number | null;
  server_id?: number | null;
  notification_channel_ids: number[];
  format: string;
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

export interface CreatedReportConfig {
  id: number;
}

/** SQL may have committed before a transport failure. Never replay automatically. */
export class ReportConfigCreateOutcomeUnknownError extends Error {
  constructor(cause: unknown) {
    super('创建结果未确认，请刷新配置列表核对，勿重复提交', { cause });
    this.name = 'ReportConfigCreateOutcomeUnknownError';
  }
}

export class ReportConfigTargetConflictError extends Error {
  constructor() {
    super('报表计划的类型或目标已变化，请重新读取后再编辑。');
    this.name = 'ReportConfigTargetConflictError';
  }
}

export interface CreateReportConfigData {
  name: string;
  cron: string;
  type: string;
  instance_id: number | null;
  server_id?: number;
  notification_channel_ids?: number[];
  format?: string;
  enabled?: boolean;
}

export interface UpdateReportConfigData {
  name?: string;
  cron?: string;
  type?: string;
  instance_id?: number | null;
  server_id?: number | null;
  notification_channel_ids?: number[];
  format?: string;
  enabled?: boolean;
}

const CONFIG_SELECT_SQL = `SELECT id, name, cron, type, instance_id, server_id, format, notification_channel_ids, enabled, created_at, updated_at FROM report_configs`;

function parseChannelIds(value: unknown): number[] {
  const raw = parseJsonColumn<unknown>(value, []);
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((id): id is number => Number.isSafeInteger(id) && id > 0))];
}

function mapConfigRow(row: any): ReportConfig {
  return { ...row, notification_channel_ids: parseChannelIds(row.notification_channel_ids) } as ReportConfig;
}

const UPDATE_COLUMNS = [
  ['name', 'name'],
  ['cron', 'cron'],
  ['type', 'type'],
  ['instance_id', 'instance_id'],
  ['server_id', 'server_id'],
  ['format', 'format'],
  ['notification_channel_ids', 'notification_channel_ids', (v: number[]) => JSON.stringify(parseChannelIds(v))],
  ['enabled', 'enabled'],
] as const;

class ReportConfigDatabaseService {
  private assertSingleTarget(instanceId: number | null | undefined, serverId: number | null | undefined): void {
    if ((instanceId == null) === (serverId == null)) throw new Error('REPORT_CONFIG_TARGET_INVALID');
  }

  async getConfigs(scope?: ReportAccessScope): Promise<ReportConfig[]> {
    const pool = requirePool('REPORT_CONFIG_LIST_UNAVAILABLE');
    try {
      const access = reportAccessSql(scope, 'report_configs');
      const [rows] = await pool.execute(`${CONFIG_SELECT_SQL} WHERE ${access.sql} ORDER BY created_at DESC`, access.params) as any;
      return rows.map(mapConfigRow);
    } catch (error) {
      console.error('查询报表配置列表失败:', error);
      throw new Error('REPORT_CONFIG_LIST_UNAVAILABLE');
    }
  }

  async getConfigById(id: number, scope?: ReportAccessScope): Promise<ReportConfig | null> {
    const pool = dbConnection.getPool();
    if (!pool) return null;
    try {
      const access = reportAccessSql(scope, 'report_configs');
      const [rows] = await pool.execute(`${CONFIG_SELECT_SQL} WHERE id = ? AND ${access.sql}`, [id, ...access.params]) as any;
      return Array.isArray(rows) && rows.length > 0 ? mapConfigRow(rows[0]) : null;
    } catch (error) {
      console.error('查询报表配置失败:', error);
      return null;
    }
  }

  async createConfig(data: CreateReportConfigData): Promise<CreatedReportConfig> {
    assertReportCron(data.cron);
    const pool = requirePool();
    this.assertSingleTarget(data.instance_id, data.server_id);
    try {
      const [result] = await pool.execute<mysql.ResultSetHeader>(
        `INSERT INTO report_configs (name, cron, type, instance_id, server_id, format, notification_channel_ids, enabled)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          data.name, data.cron, data.type, data.instance_id ?? null, data.server_id || null,
          data.format || 'html', JSON.stringify(parseChannelIds(data.notification_channel_ids)),
          data.enabled !== undefined ? data.enabled : true,
        ],
      );
      if (result.affectedRows !== 1 || !Number.isSafeInteger(result.insertId) || result.insertId <= 0) {
        throw new Error('REPORT_CONFIG_INSERT_RECEIPT_INVALID');
      }
      return { id: result.insertId };
    } catch (error: unknown) {
      throw new ReportConfigCreateOutcomeUnknownError(error);
    }
  }

  async updateConfig(
    id: number,
    data: UpdateReportConfigData,
    scope?: ReportAccessScope,
    original?: Pick<ReportConfig, 'type' | 'instance_id' | 'server_id' | 'cron'>,
  ): Promise<boolean> {
    if (data.cron !== undefined) assertReportCron(data.cron);
    const pool = requirePool();
    try {
      const current = original ?? await this.getConfigById(id, scope);
      if (!current) return false;
      if (data.enabled) assertReportCron(data.cron ?? current.cron);
      this.assertSingleTarget(
        data.instance_id === undefined ? current.instance_id : data.instance_id,
        data.server_id === undefined ? current.server_id : data.server_id,
      );
      const { sets, values } = buildUpdateSet(data as Record<string, unknown>, UPDATE_COLUMNS as any);
      if (sets.length === 0) return false;

      const access = reportAccessSql(scope, 'report_configs');
      const [result] = await pool.execute<mysql.ResultSetHeader>(
        `UPDATE report_configs SET ${sets.join(', ')}
         WHERE id = ? AND (${access.sql})
           AND type = ? AND instance_id <=> ? AND server_id <=> ?`,
        [...values, id, ...access.params, current.type, current.instance_id, current.server_id ?? null],
      );
      if (result.affectedRows === 0) throw new ReportConfigTargetConflictError();
      return true;
    } catch (error: any) {
      if (!(error instanceof ReportConfigTargetConflictError)) console.error('更新报表配置失败:', error);
      throw error;
    }
  }

  async deleteConfig(id: number, scope: ReportAccessScope): Promise<boolean> {
    const pool = requirePool();
    try {
      const access = reportAccessSql(scope, 'report_configs');
      const [result] = await pool.execute<mysql.ResultSetHeader>(
        `DELETE FROM report_configs WHERE id = ? AND ${access.sql}`,
        [id, ...access.params],
      );
      return result.affectedRows > 0;
    } catch (error: any) {
      console.error('删除报表配置失败:', error);
      throw error;
    }
  }

  async getEnabledConfigs(): Promise<ReportConfig[]> {
    const pool = requirePool('REPORT_SCHEDULE_STORE_UNAVAILABLE');
    try {
      const [rows] = await pool.execute(`${CONFIG_SELECT_SQL} WHERE enabled = 1 ORDER BY created_at DESC`) as any;
      return rows.map(mapConfigRow);
    } catch (error) {
      console.error('查询已启用报表配置失败:', error);
      throw error;
    }
  }
}

export const reportConfigService = new ReportConfigDatabaseService();
