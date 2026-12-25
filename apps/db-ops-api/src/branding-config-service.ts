import mysql from 'mysql2/promise';
import { dbConnection } from './db-connection.js';

export interface BrandingConfig { cli_name: string; product_name: string; env_prefix: string; state_dir: string; }
export const DEFAULTS: BrandingConfig = { cli_name: 'slide', product_name: 'Slide', env_prefix: 'SLIDE', state_dir: '.slide' };

const CONFIG_KEY = 'branding.config';
const CLI_NAME_REGEX = /^[a-z][a-z0-9-]*$/, ENV_PREFIX_REGEX = /^[A-Z][A-Z0-9_]*$/;
const FIELDS = Object.keys(DEFAULTS) as (keyof BrandingConfig)[];

function validatePatch(value: unknown): Partial<BrandingConfig> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('品牌配置必须是对象');
  const patch: Partial<BrandingConfig> = {};
  for (const field of Object.keys(value)) {
    if (!FIELDS.includes(field as keyof BrandingConfig)) throw new Error(`未知品牌配置字段: ${field}`);
    const key = field as keyof BrandingConfig, val = (value as Record<string, unknown>)[key];
    if (typeof val !== 'string') throw new Error(`${key} 必须是字符串`);
    if (!val.trim()) throw new Error(`${key} 不能为空`);
    if (key === 'cli_name' && !CLI_NAME_REGEX.test(val)) throw new Error('cli_name 只允许小写字母开头，包含小写字母、数字和连字符');
    if (key === 'env_prefix' && !ENV_PREFIX_REGEX.test(val)) throw new Error('env_prefix 只允许大写字母开头，包含大写字母、数字和下划线');
    patch[key] = val;
  }
  return patch;
}

function parseStored(value: unknown): BrandingConfig {
  try { return { ...DEFAULTS, ...validatePatch(typeof value === 'string' ? JSON.parse(value) : value) }; }
  catch { throw new Error('已存品牌配置无效，请修复存储后重试'); }
}

class BrandingConfigService {
  private getPool(): mysql.Pool | null { return dbConnection.getPool(); }

  async getBranding(): Promise<BrandingConfig> {
    const pool = this.getPool();
    if (!pool) return { ...DEFAULTS };
    try {
      const [rows] = await pool.execute('SELECT config_key, config_value FROM system_config WHERE config_key = ?', [CONFIG_KEY]) as any;
      return Array.isArray(rows) && rows.length > 0 ? parseStored(rows[0].config_value) : { ...DEFAULTS };
    } catch (err) { console.error('获取品牌配置失败:', err); return { ...DEFAULTS }; }
  }

  async saveBranding(config: Partial<BrandingConfig>): Promise<{ success: boolean; error?: string }> {
    let patch: Partial<BrandingConfig>;
    try {
      patch = validatePatch(config);
      if (!Object.keys(patch).length) return { success: false, error: '至少需要提供一个配置字段' };
    } catch (err) { return { success: false, error: (err as Error).message }; }
    const pool = this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' };

    let conn: mysql.PoolConnection | undefined;
    try {
      conn = await pool.getConnection();
      await conn.beginTransaction();
      await conn.execute('INSERT INTO system_config (config_key, config_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE config_key = config_key', [CONFIG_KEY, JSON.stringify(DEFAULTS)]);
      const [rows] = await conn.execute<mysql.RowDataPacket[]>('SELECT config_value FROM system_config WHERE config_key = ? FOR UPDATE', [CONFIG_KEY]);
      if (rows.length !== 1) throw new Error('品牌配置读取失败');
      await conn.execute('UPDATE system_config SET config_value = ? WHERE config_key = ?', [JSON.stringify({ ...parseStored(rows[0].config_value), ...patch }), CONFIG_KEY]);
      await conn.commit();
      return { success: true };
    } catch (err) {
      if (conn) { try { await conn.rollback(); } catch (rbErr) { conn.destroy(); conn = undefined; console.error('回滚品牌配置失败:', rbErr); } }
      console.error('保存品牌配置失败:', err);
      return { success: false, error: (err as Error).message };
    } finally { conn?.release(); }
  }
}

export const brandingConfigService = new BrandingConfigService();
