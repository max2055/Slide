import { cronStorageError } from './cron-storage-error.js';
import mysql from 'mysql2/promise';
import { hasInstanceAccess, hasUnrestrictedInstanceAccess } from '../auth/require-instance-access.js';
import { dbConnection } from '../db-connection';
import { buildUpdateSet } from '../db/query-helper.js';
import { CronScript, CreateScriptInput, UpdateScriptInput } from './types';

type ScriptActor = Parameters<typeof hasInstanceAccess>[0];
const SCRIPT_COLS = 'id, name, description, script_type, content, target_db_type, created_at, updated_at';

export class ScriptService {
  private getPool(): mysql.Pool | null { return dbConnection.getPool(); }

  async getAllScripts(): Promise<CronScript[]> {
    const pool = this.getPool();
    if (!pool) throw cronStorageError('getAllScripts');
    try { return ((await pool.execute(`SELECT ${SCRIPT_COLS} FROM cron_scripts ORDER BY name`)) as any)[0] as CronScript[]; }
    catch (error) { throw cronStorageError('getAllScripts', error); }
  }

  async getScriptById(id: number): Promise<CronScript | null> {
    const pool = this.getPool();
    if (!pool) throw cronStorageError('getScriptById');
    try {
      const [rows] = await pool.execute(`SELECT ${SCRIPT_COLS} FROM cron_scripts WHERE id = ?`, [id]) as any;
      return Array.isArray(rows) && rows.length > 0 ? rows[0] as CronScript : null;
    } catch (error) { throw cronStorageError('getScriptById', error); }
  }

  async createScript(data: CreateScriptInput): Promise<number> {
    const pool = this.getPool();
    if (!pool) throw new Error('数据库未连接');
    try {
      const [result] = await pool.execute('INSERT INTO cron_scripts (name, description, script_type, content, target_db_type) VALUES (?, ?, ?, ?, ?)',
        [data.name, data.description || null, data.script_type || 'sql', data.content, data.target_db_type]) as any;
      return result.insertId;
    } catch (error: any) { console.error('创建脚本失败:', error); throw error; }
  }

  private async assertReferencesAccessible(id: number, actor: ScriptActor): Promise<void> {
    const pool = this.getPool();
    if (!pool) throw new Error('数据库未连接');
    const [rows] = await pool.execute('SELECT target_instance_id FROM cron_jobs WHERE script_id = ?', [id]);
    for (const row of rows as Array<{ target_instance_id: number | null }>) {
      if (!(row.target_instance_id === null ? hasUnrestrictedInstanceAccess(actor) : hasInstanceAccess(actor, row.target_instance_id, 'read-write'))) {
        throw new Error('CRON_SCRIPT_ACCESS_DENIED');
      }
    }
  }

  async updateScript(id: number, data: UpdateScriptInput, actor: ScriptActor): Promise<boolean> {
    const pool = this.getPool();
    if (!pool) throw new Error('数据库未连接');
    try {
      await this.assertReferencesAccessible(id, actor);
      const { sets, values } = buildUpdateSet(data, [['name', 'name'], ['description', 'description'], ['content', 'content'], ['target_db_type', 'target_db_type'], ['script_type', 'script_type']]);
      if (!sets.length) return false;
      values.push(id);
      const [result] = await pool.execute(`UPDATE cron_scripts SET ${sets.join(', ')} WHERE id = ?`, values) as any;
      return result.affectedRows > 0;
    } catch (error: any) { console.error('更新脚本失败:', error); throw error; }
  }

  async deleteScript(id: number, actor: ScriptActor): Promise<boolean> {
    const pool = this.getPool();
    if (!pool) throw cronStorageError('deleteScript');
    try {
      await this.assertReferencesAccessible(id, actor);
      const [result] = await pool.execute('DELETE FROM cron_scripts WHERE id = ?', [id]) as any;
      return result.affectedRows > 0;
    } catch (error) {
      if (error instanceof Error && error.message === 'CRON_SCRIPT_ACCESS_DENIED') throw error;
      throw cronStorageError('deleteScript', error);
    }
  }
}

export const scriptService = new ScriptService();
