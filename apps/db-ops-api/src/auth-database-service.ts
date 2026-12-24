/**
 * 用户认证数据库服务
 */
import mysql from 'mysql2/promise';
import bcrypt from 'bcrypt';
import { createHash } from 'crypto';
import { dbConnection } from './db-connection';
import { isInvestigationServiceIdentity } from './auth/investigation-service-identity.js';
import { withTransaction } from './db/query-helper.js';

export interface UserDeletionResult {
  success: boolean;
  error?: string;
  code?: 'USER_HAS_RETAINED_RECORDS';
}

function userDeletionFailure(error: unknown): UserDeletionResult {
  if ((error as { code?: string })?.code === 'ER_ROW_IS_REFERENCED_2') {
    return {
      success: false,
      code: 'USER_HAS_RETAINED_RECORDS',
      error: '该用户存在审计或其他关联记录，不能删除。请在编辑用户中将状态设为“停用”，以保留历史身份和记录。',
    };
  }
  return { success: false, error: '删除用户失败，请稍后重试' };
}

export interface User {
  id: number;
  username: string;
  email: string | null;
  status: 'active' | 'inactive' | 'locked';
  last_login_at: Date | null;
  created_at: Date;
}

export interface LoginLog {
  id: number;
  user_id: number;
  username: string;
  login_status: 'success' | 'failed';
  ip_address: string | null;
  user_agent: string | null;
  failure_reason: string | null;
  created_at: Date;
}

export interface ActionLog {
  id: number;
  user_id: number;
  username: string;
  action: string;
  resource_type: string | null;
  resource_id: string | null;
  details: any;
  ip_address: string | null;
  created_at: Date;
}

const USER_PUBLIC_COLUMNS = 'id, username, email, status, last_login_at, created_at';

export class AuthDatabaseService {
  constructor(private readonly poolProvider: () => mysql.Pool | null = () => dbConnection.getPool()) {}

  private getPool(): mysql.Pool | null {
    return this.poolProvider();
  }

  private async getActiveUser(column: 'username' | 'id', value: string | number): Promise<User | null> {
    const pool = this.getPool();
    if (!pool) return null;
    try {
      const [rows] = await pool.execute(
        `SELECT ${USER_PUBLIC_COLUMNS} FROM users WHERE ${column} = ? AND status = "active"`,
        [value],
      ) as any;
      return Array.isArray(rows) && rows.length > 0 ? (rows[0] as User) : null;
    } catch (error) {
      console.error('获取用户失败:', error);
      return null;
    }
  }

  private async mutateUserAndRevokeSessions(
    userId: number,
    sql: string,
    values: any[],
    revokeSessions = true,
  ): Promise<{ success: boolean; error?: string }> {
    const pool = this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' };

    try {
      return await withTransaction(
        pool,
        async (connection) => {
          const [result] = await connection.execute(sql, values) as any;
          if (Number(result.affectedRows) === 0) return { success: false, error: '用户不存在' };
          if (revokeSessions) {
            await connection.execute('UPDATE refresh_tokens SET revoked = TRUE WHERE user_id = ?', [userId]);
          }
          return { success: true };
        },
        { shouldCommit: (res) => res.success },
      );
    } catch (error: any) {
      return { success: false, error: error.message };
    }
  }

  getUserByUsername(username: string): Promise<User | null> {
    return this.getActiveUser('username', username);
  }

  getUserById(id: number): Promise<User | null> {
    return this.getActiveUser('id', id);
  }

  /** 验证用户密码（支持 bcrypt 和 SHA-256 向后兼容并平滑迁移）。 */
  async verifyPassword(username: string, password: string): Promise<boolean> {
    const pool = this.getPool();
    if (!pool) return false;
    try {
      const [rows] = await pool.execute(
        'SELECT id, username, password_hash FROM users WHERE username = ? AND status = "active"',
        [username],
      ) as any;
      if (!Array.isArray(rows) || rows.length === 0) return false;
      const passwordHash: string = rows[0].password_hash;
      if (isInvestigationServiceIdentity(rows[0].username ?? username, passwordHash)) return false;

      if (passwordHash.startsWith('$2')) {
        return await bcrypt.compare(password, passwordHash);
      }
      if (passwordHash === createHash('sha256').update(password).digest('hex')) {
        this.migratePasswordToBcrypt(rows[0].id, passwordHash, password).catch(console.error);
        return true;
      }
      return false;
    } catch (error) {
      console.error('验证密码失败:', error);
      return false;
    }
  }

  private async migratePasswordToBcrypt(userId: number, legacyHash: string, password: string): Promise<void> {
    try {
      const bcryptHash = await bcrypt.hash(password, 10);
      const pool = this.getPool();
      if (!pool) return;
      const [result] = await pool.execute(
        'UPDATE users SET password_hash = ? WHERE id = ? AND CAST(password_hash AS BINARY) = ?',
        [bcryptHash, userId, legacyHash],
      ) as any;
      if (Number(result?.affectedRows) === 1) {
        console.log(`[密码迁移] 用户 ${userId} 已迁移到 bcrypt`);
      }
    } catch (error) {
      console.error('密码迁移失败:', error);
    }
  }

  async createUser(username: string, password: string, email?: string): Promise<{ success: boolean; userId?: number; error?: string }> {
    const pool = this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' };
    try {
      const [existing] = await pool.execute('SELECT id FROM users WHERE username = ?', [username]) as any;
      if (existing?.length > 0) return { success: false, error: '用户名已存在' };
      const passwordHash = await bcrypt.hash(password, 10);
      const [result] = await pool.execute(
        'INSERT INTO users (username, password_hash, email, status) VALUES (?, ?, ?, "active")',
        [username, passwordHash, email || null],
      ) as any;
      return { success: true, userId: result.insertId };
    } catch (error: any) {
      console.error('创建用户失败:', error);
      return { success: false, error: error.message };
    }
  }

  async deleteUser(username: string): Promise<UserDeletionResult> {
    const pool = this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' };
    if (username === 'admin') return { success: false, error: '不能删除管理员账户' };
    try {
      await pool.execute('DELETE FROM users WHERE username = ?', [username]);
      return { success: true };
    } catch (error: any) {
      return userDeletionFailure(error);
    }
  }

  async getAllUsers(): Promise<User[]> {
    const pool = this.getPool();
    if (!pool) return [];
    try {
      const [rows] = await pool.execute(`SELECT ${USER_PUBLIC_COLUMNS} FROM users ORDER BY created_at DESC`) as any;
      return rows as User[];
    } catch (error) {
      console.error('获取用户列表失败:', error);
      return [];
    }
  }

  async changePassword(userId: number, newPassword: string): Promise<{ success: boolean; error?: string }> {
    try {
      const passwordHash = await bcrypt.hash(newPassword, 10);
      return await this.mutateUserAndRevokeSessions(
        userId,
        'UPDATE users SET password_hash = ?, session_version = session_version + 1 WHERE id = ?',
        [passwordHash, userId],
      );
    } catch (error: any) {
      console.error('修改密码失败:', error);
      return { success: false, error: error.message };
    }
  }

  async updateUser(
    username: string,
    updates: { status?: string; newPassword?: string },
  ): Promise<{ success: boolean; error?: string }> {
    const pool = this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' };

    try {
      return await withTransaction(
        pool,
        async (connection) => {
          const [userRows] = await connection.execute('SELECT id FROM users WHERE username = ? FOR UPDATE', [username]) as any;
          if (!Array.isArray(userRows) || userRows.length === 0) return { success: false, error: '用户不存在' };

          const fields: string[] = [];
          const values: any[] = [];
          if (updates.status) { fields.push('status = ?'); values.push(updates.status); }
          if (updates.newPassword) { fields.push('password_hash = ?'); values.push(await bcrypt.hash(updates.newPassword, 10)); }
          if (fields.length === 0) return { success: false, error: '没有要更新的字段' };

          fields.push('session_version = session_version + 1');
          values.push(username);
          await connection.execute(`UPDATE users SET ${fields.join(', ')} WHERE username = ?`, values);
          await connection.execute('UPDATE refresh_tokens SET revoked = TRUE WHERE user_id = ?', [userRows[0].id]);
          return { success: true };
        },
        { shouldCommit: (res) => res.success },
      );
    } catch (error: any) {
      console.error('更新用户失败:', error);
      return { success: false, error: error.message };
    }
  }

  async updateUserById(id: number, updates: { status?: string; email?: string }): Promise<{ success: boolean; error?: string }> {
    const pool = this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' };
    try {
      const fields: string[] = [];
      const values: string[] = [];
      if (updates.status) { fields.push('status = ?'); values.push(updates.status); }
      if (updates.email !== undefined) { fields.push('email = ?'); values.push(updates.email); }
      if (fields.length === 0) return { success: false, error: '没有要更新的字段' };
      if (updates.status) fields.push('session_version = session_version + 1');
      return await this.mutateUserAndRevokeSessions(
        id,
        `UPDATE users SET ${fields.join(', ')} WHERE id = ?`,
        [...values, id],
        Boolean(updates.status),
      );
    } catch (error: any) {
      console.error('更新用户失败:', error);
      return { success: false, error: error.message };
    }
  }

  async deleteUserById(id: number): Promise<UserDeletionResult> {
    const pool = this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' };
    try {
      const [rows] = await pool.execute<mysql.RowDataPacket[]>('SELECT id, username FROM users WHERE id = ?', [id]);
      const user = rows[0];
      if (!user) return { success: false, error: '用户不存在' };
      if (user.username === 'admin') return { success: false, error: '不能删除管理员账户' };
      await pool.execute('DELETE FROM users WHERE id = ?', [id]);
      return { success: true };
    } catch (error: any) {
      return userDeletionFailure(error);
    }
  }
}

export const authDatabaseService = new AuthDatabaseService();
