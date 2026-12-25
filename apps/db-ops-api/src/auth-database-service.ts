import mysql from 'mysql2/promise';
import bcrypt from 'bcrypt';
import { createHash } from 'crypto';
import { dbConnection } from './db-connection';
import { isInvestigationServiceIdentity } from './auth/investigation-service-identity.js';
import { withTransaction } from './db/query-helper.js';

export interface UserDeletionResult { success: boolean; error?: string; code?: 'USER_HAS_RETAINED_RECORDS'; }
export interface User { id: number; username: string; email: string | null; status: 'active' | 'inactive' | 'locked'; last_login_at: Date | null; created_at: Date; }
export interface LoginLog { id: number; user_id: number; username: string; login_status: 'success' | 'failed'; ip_address: string | null; user_agent: string | null; failure_reason: string | null; created_at: Date; }
export interface ActionLog { id: number; user_id: number; username: string; action: string; resource_type: string | null; resource_id: string | null; details: any; ip_address: string | null; created_at: Date; }

const USER_PUBLIC_COLUMNS = 'id, username, email, status, last_login_at, created_at';

function userDeletionFailure(error: unknown): UserDeletionResult {
  if ((error as { code?: string })?.code === 'ER_ROW_IS_REFERENCED_2') {
    return { success: false, code: 'USER_HAS_RETAINED_RECORDS', error: '该用户存在审计或其他关联记录，不能删除。请在编辑用户中将状态设为“停用”，以保留历史身份和记录。' };
  }
  return { success: false, error: '删除用户失败，请稍后重试' };
}

export class AuthDatabaseService {
  constructor(private readonly poolProvider: () => mysql.Pool | null = () => dbConnection.getPool()) {}
  private getPool(): mysql.Pool | null { return this.poolProvider(); }

  private async getActiveUser(column: 'username' | 'id', value: string | number): Promise<User | null> {
    const pool = this.getPool();
    if (!pool) return null;
    try {
      const [rows] = await pool.execute(`SELECT ${USER_PUBLIC_COLUMNS} FROM users WHERE ${column} = ? AND status = "active"`, [value]) as any;
      return Array.isArray(rows) && rows.length > 0 ? (rows[0] as User) : null;
    } catch (err) { console.error('获取用户失败:', err); return null; }
  }

  private async mutateUserAndRevokeSessions(userId: number, sql: string, values: any[], revoke = true): Promise<{ success: boolean; error?: string }> {
    const pool = this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' };
    try {
      return await withTransaction(pool, async conn => {
        const [res] = await conn.execute(sql, values) as any;
        if (Number(res.affectedRows) === 0) return { success: false, error: '用户不存在' };
        if (revoke) await conn.execute('UPDATE refresh_tokens SET revoked = TRUE WHERE user_id = ?', [userId]);
        return { success: true };
      }, { shouldCommit: r => r.success });
    } catch (err: any) { return { success: false, error: err.message }; }
  }

  getUserByUsername(username: string): Promise<User | null> { return this.getActiveUser('username', username); }
  getUserById(id: number): Promise<User | null> { return this.getActiveUser('id', id); }

  async verifyPassword(username: string, pwd: string): Promise<boolean> {
    const pool = this.getPool();
    if (!pool) return false;
    try {
      const [rows] = await pool.execute('SELECT id, username, password_hash FROM users WHERE username = ? AND status = "active"', [username]) as any;
      if (!Array.isArray(rows) || !rows.length) return false;
      const hash: string = rows[0].password_hash;
      if (isInvestigationServiceIdentity(rows[0].username ?? username, hash)) return false;
      if (hash.startsWith('$2')) return await bcrypt.compare(pwd, hash);
      if (hash === createHash('sha256').update(pwd).digest('hex')) {
        this.migratePasswordToBcrypt(rows[0].id, hash, pwd).catch(console.error);
        return true;
      }
      return false;
    } catch (err) { console.error('验证密码失败:', err); return false; }
  }

  private async migratePasswordToBcrypt(userId: number, legacyHash: string, pwd: string): Promise<void> {
    try {
      const pool = this.getPool();
      if (!pool) return;
      const [res] = await pool.execute('UPDATE users SET password_hash = ? WHERE id = ? AND CAST(password_hash AS BINARY) = ?', [await bcrypt.hash(pwd, 10), userId, legacyHash]) as any;
      if (Number(res?.affectedRows) === 1) console.log(`[密码迁移] 用户 ${userId} 已迁移到 bcrypt`);
    } catch (err) { console.error('密码迁移失败:', err); }
  }

  async createUser(username: string, pwd: string, email?: string): Promise<{ success: boolean; userId?: number; error?: string }> {
    const pool = this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' };
    try {
      const [existing] = await pool.execute('SELECT id FROM users WHERE username = ?', [username]) as any;
      if (existing?.length > 0) return { success: false, error: '用户名已存在' };
      const [res] = await pool.execute('INSERT INTO users (username, password_hash, email, status) VALUES (?, ?, ?, "active")', [username, await bcrypt.hash(pwd, 10), email || null]) as any;
      return { success: true, userId: res.insertId };
    } catch (err: any) { console.error('创建用户失败:', err); return { success: false, error: err.message }; }
  }

  async deleteUser(username: string): Promise<UserDeletionResult> {
    const pool = this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' };
    if (username === 'admin') return { success: false, error: '不能删除管理员账户' };
    try { await pool.execute('DELETE FROM users WHERE username = ?', [username]); return { success: true }; }
    catch (err) { return userDeletionFailure(err); }
  }

  async getAllUsers(): Promise<User[]> {
    const pool = this.getPool();
    if (!pool) return [];
    try { const [rows] = await pool.execute(`SELECT ${USER_PUBLIC_COLUMNS} FROM users ORDER BY created_at DESC`) as any; return rows as User[]; }
    catch (err) { console.error('获取用户列表失败:', err); return []; }
  }

  async changePassword(userId: number, newPassword: string): Promise<{ success: boolean; error?: string }> {
    try {
      return await this.mutateUserAndRevokeSessions(userId, 'UPDATE users SET password_hash = ?, session_version = session_version + 1 WHERE id = ?', [await bcrypt.hash(newPassword, 10), userId]);
    } catch (err: any) { console.error('修改密码失败:', err); return { success: false, error: err.message }; }
  }

  async updateUser(username: string, updates: { status?: string; newPassword?: string }): Promise<{ success: boolean; error?: string }> {
    const pool = this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' };
    try {
      return await withTransaction(pool, async conn => {
        const [rows] = await conn.execute('SELECT id FROM users WHERE username = ? FOR UPDATE', [username]) as any;
        if (!Array.isArray(rows) || !rows.length) return { success: false, error: '用户不存在' };
        const fields: string[] = [], values: any[] = [];
        if (updates.status) { fields.push('status = ?'); values.push(updates.status); }
        if (updates.newPassword) { fields.push('password_hash = ?'); values.push(await bcrypt.hash(updates.newPassword, 10)); }
        if (!fields.length) return { success: false, error: '没有要更新的字段' };
        fields.push('session_version = session_version + 1');
        await conn.execute(`UPDATE users SET ${fields.join(', ')} WHERE username = ?`, [...values, username]);
        await conn.execute('UPDATE refresh_tokens SET revoked = TRUE WHERE user_id = ?', [rows[0].id]);
        return { success: true };
      }, { shouldCommit: r => r.success });
    } catch (err: any) { console.error('更新用户失败:', err); return { success: false, error: err.message }; }
  }

  async updateUserById(id: number, updates: { status?: string; email?: string }): Promise<{ success: boolean; error?: string }> {
    const pool = this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' };
    try {
      const fields: string[] = [], values: string[] = [];
      if (updates.status) { fields.push('status = ?'); values.push(updates.status); }
      if (updates.email !== undefined) { fields.push('email = ?'); values.push(updates.email); }
      if (!fields.length) return { success: false, error: '没有要更新的字段' };
      if (updates.status) fields.push('session_version = session_version + 1');
      return await this.mutateUserAndRevokeSessions(id, `UPDATE users SET ${fields.join(', ')} WHERE id = ?`, [...values, id], Boolean(updates.status));
    } catch (err: any) { console.error('更新用户失败:', err); return { success: false, error: err.message }; }
  }

  async deleteUserById(id: number): Promise<UserDeletionResult> {
    const pool = this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' };
    try {
      const [rows] = await pool.execute<mysql.RowDataPacket[]>('SELECT id, username FROM users WHERE id = ?', [id]);
      if (!rows[0]) return { success: false, error: '用户不存在' };
      if (rows[0].username === 'admin') return { success: false, error: '不能删除管理员账户' };
      await pool.execute('DELETE FROM users WHERE id = ?', [id]);
      return { success: true };
    } catch (err) { return userDeletionFailure(err); }
  }
}

export const authDatabaseService = new AuthDatabaseService();
