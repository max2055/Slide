import mysql from 'mysql2/promise';
import { dbConnection } from './db-connection.js';

export interface UserPreferences {
  fontDensity: 'compact' | 'standard' | 'comfortable'; sidebarPosition: 'left' | 'right'; reduceAnimations: boolean;
  accentColor: string; borderRadius: number; defaultTab: string; visibleTabs: string[]; visibleTabsConfigured?: boolean;
  navWidth: number; defaultPageSize: number; dateFormat: 'relative' | 'absolute'; timezone: string;
  autoRefreshEnabled: boolean; autoRefreshInterval: number; notificationEnabled: boolean; notifySeverity: string[];
  defaultModel: string; chatFocusMode: boolean; chatShowThinking: boolean; chatShowToolCalls: boolean;
  theme: string; themeMode: string; locale: string; btnPalette?: Record<string, string>;
  floatingAssistantSkin?: string;
  floatingAssistantPosition?: { x: number; y: number } | null;
}

export const DEFAULT_PREFERENCES: UserPreferences = {
  fontDensity: 'standard', sidebarPosition: 'left', reduceAnimations: false, accentColor: '#265f99', borderRadius: 50,
  defaultTab: 'dashboard', visibleTabs: [], navWidth: 220, defaultPageSize: 50, dateFormat: 'absolute', timezone: '',
  autoRefreshEnabled: true, autoRefreshInterval: 30, notificationEnabled: true, notifySeverity: ['critical', 'warning'], defaultModel: '',
  chatFocusMode: false, chatShowThinking: true, chatShowToolCalls: true, theme: 'claw', themeMode: 'system', locale: '',
  floatingAssistantSkin: 'squircle5', floatingAssistantPosition: null,
};

class UserPreferenceService {
  private getPool(): mysql.Pool | null { return dbConnection.getPool(); }

  async getPreferences(userId: number): Promise<Partial<UserPreferences> | null> {
    const pool = this.getPool();
    if (!pool) return null;
    try {
      const [rows] = (await pool.execute('SELECT preferences FROM user_preferences WHERE user_id = ?', [userId])) as any;
      if (!Array.isArray(rows) || !rows.length) return null;
      const prefs = typeof rows[0].preferences === 'string' ? JSON.parse(rows[0].preferences) : rows[0].preferences;
      return prefs && typeof prefs === 'object' ? prefs : null;
    } catch (err) { console.error('获取用户偏好失败:', err); return null; }
  }

  async savePreferences(userId: number, preferences: Partial<UserPreferences>): Promise<{ success: boolean; error?: string }> {
    const pool = this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' };
    for (let attempt = 0; attempt < 3; attempt++) {
      let conn: mysql.PoolConnection | undefined;
      try {
        conn = await pool.getConnection();
        await conn.beginTransaction();
        await conn.execute(`INSERT INTO user_preferences (user_id, preferences) VALUES (?, ?) ON DUPLICATE KEY UPDATE user_id = VALUES(user_id)`, [userId, JSON.stringify(DEFAULT_PREFERENCES)]);
        const [rows] = await conn.execute<mysql.RowDataPacket[]>('SELECT preferences FROM user_preferences WHERE user_id = ? FOR UPDATE', [userId]);
        if (rows.length !== 1) throw new Error('读取用户偏好失败');
        let existing: unknown;
        try { existing = typeof rows[0].preferences === 'string' ? JSON.parse(rows[0].preferences) : rows[0].preferences; }
        catch { throw new Error('用户偏好数据损坏：必须是 JSON 对象'); }
        if (!existing || typeof existing !== 'object' || Array.isArray(existing)) throw new Error('用户偏好数据损坏：必须是 JSON 对象');
        await conn.execute('UPDATE user_preferences SET preferences = ? WHERE user_id = ?', [JSON.stringify({ ...DEFAULT_PREFERENCES, ...existing, ...preferences }), userId]);
        await conn.commit();
        return { success: true };
      } catch (err: any) {
        let rolledBack = false;
        if (conn) {
          try { await conn.rollback(); rolledBack = true; }
          catch (rbErr) { console.error('回滚用户偏好失败:', rbErr); conn.destroy(); conn = undefined; }
        }
        if (err.code === 'ER_LOCK_DEADLOCK' && rolledBack && attempt < 2) continue;
        console.error('保存用户偏好失败:', err);
        return { success: false, error: err.message };
      } finally { conn?.release(); }
    }
    return { success: false, error: '保存用户偏好失败' };
  }
}

export const userPreferenceService = new UserPreferenceService();
