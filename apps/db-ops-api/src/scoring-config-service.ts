import mysql from 'mysql2/promise';
import { dbConnection } from './db-connection.js';

export const DEFAULT_WEIGHTS: Record<string, number> = { availability: 0.35, performance: 0.35, capacity: 0.20, security: 0.10 };
const CONFIG_KEY = 'scoring.weights', VALID_DIMENSIONS = ['availability', 'performance', 'capacity', 'security'], WEIGHT_SUM_TOLERANCE = 0.01;

class ScoringConfigService {
  private getPool(): mysql.Pool | null { return dbConnection.getPool(); }

  private async readStoredWeights(pool: mysql.Pool): Promise<unknown> {
    const [rows] = await pool.execute<mysql.RowDataPacket[]>('SELECT config_key, config_value FROM system_config WHERE config_key = ?', [CONFIG_KEY]);
    if (!rows.length) return undefined;
    const raw = rows[0].config_value;
    return typeof raw === 'string' && raw ? JSON.parse(raw) : raw ?? null;
  }

  async getConfiguredWeights(): Promise<Record<string, number>> {
    const pool = this.getPool();
    if (!pool) throw new Error('SCORING_STORAGE_UNAVAILABLE');
    const stored = await this.readStoredWeights(pool);
    if (stored === undefined) return { ...DEFAULT_WEIGHTS };
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) throw new Error('SCORING_WEIGHTS_INVALID');
    const values = stored as Record<string, unknown>, weights: Record<string, number> = {};
    let sum = 0;
    for (const dim of VALID_DIMENSIONS) {
      const v = values[dim];
      if (!Object.hasOwn(values, dim) || typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) throw new Error('SCORING_WEIGHTS_INVALID');
      weights[dim] = v; sum += v;
    }
    if (Math.abs(sum - 1) > WEIGHT_SUM_TOLERANCE) throw new Error('SCORING_WEIGHTS_INVALID');
    return weights;
  }

  async getWeights(): Promise<Record<string, number>> {
    const pool = this.getPool();
    if (!pool) return { ...DEFAULT_WEIGHTS };
    try { return { ...DEFAULT_WEIGHTS, ...(await this.readStoredWeights(pool) as Record<string, number> | undefined) }; }
    catch (err) { console.error('获取评分权重失败:', err); return { ...DEFAULT_WEIGHTS }; }
  }

  async saveWeights(weights: unknown): Promise<{ success: boolean; error?: string; statusCode?: 400 | 500 }> {
    if (weights === null || typeof weights !== 'object' || Array.isArray(weights)) return { success: false, error: '评分权重必须是对象' };
    const values = weights as Record<string, unknown>;
    for (const dim of VALID_DIMENSIONS) if (!Object.hasOwn(values, dim) || values[dim] == null) return { success: false, error: `缺少维度: ${dim}` };
    for (const dim of VALID_DIMENSIONS) {
      const val = values[dim];
      if (typeof val !== 'number' || isNaN(val)) return { success: false, error: `${dim} 必须是数字` };
      if (val < 0 || val > 1) return { success: false, error: `${dim} 必须在 0.0 到 1.0 之间（当前值: ${val}）` };
    }
    const sum = VALID_DIMENSIONS.reduce((s, d) => s + (values[d] as number), 0);
    if (Math.abs(sum - 1.0) > WEIGHT_SUM_TOLERANCE) return { success: false, error: `所有权重之和必须约等于 1.0（当前之和: ${sum.toFixed(4)}）` };
    const pool = this.getPool();
    if (!pool) return { success: false, error: '数据库未连接', statusCode: 500 };
    try {
      await pool.execute(`INSERT INTO system_config (config_key, config_value, value_type) VALUES (?, ?, 'json') ON DUPLICATE KEY UPDATE config_value = VALUES(config_value), value_type = 'json'`, [CONFIG_KEY, JSON.stringify(weights)]);
      return { success: true };
    } catch (err) { console.error('保存评分权重失败:', err); return { success: false, error: '保存评分权重失败', statusCode: 500 }; }
  }
}

export const scoringConfigService = new ScoringConfigService();
