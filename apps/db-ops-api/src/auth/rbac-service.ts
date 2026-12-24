/**
 * RBAC Service - Role/Permission/User/Instance CRUD + Permission Lookup
 */
import mysql from 'mysql2/promise';
import { dbConnection } from '../db-connection.js';
import { buildUpdateSet, withTransaction } from '../db/query-helper.js';

interface RoleRecord {
  id: number;
  name: string;
  description: string | null;
  is_system: boolean;
  created_at: string;
}

interface PermissionRecord {
  id: number;
  code: string;
  name: string;
  description: string | null;
  resource: string;
  action: string;
  created_at: string;
}

export class RbacService {
  private getPool(): mysql.Pool | null {
    return dbConnection.getPool();
  }

  private async runTx<T>(
    pool: mysql.Pool,
    fn: (connection: mysql.PoolConnection) => Promise<T>,
    options?: { shouldCommit?: (result: T) => boolean },
  ): Promise<T> {
    if (typeof (pool as any).getConnection !== 'function') {
      throw new Error('数据库事务不可用');
    }
    return withTransaction(pool, fn, options);
  }

  private async withPool<T>(fallback: T, label: string, fn: (pool: mysql.Pool) => Promise<T>): Promise<T> {
    const pool = this.getPool();
    if (!pool) return fallback;
    try {
      return await fn(pool);
    } catch (error) {
      console.error(`${label}失败:`, error);
      return fallback;
    }
  }

  private async runMutation<T extends { success: boolean; error?: string }>(
    label: string,
    fn: (pool: mysql.Pool) => Promise<T>,
  ): Promise<T> {
    const pool = this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' } as T;
    try {
      return await fn(pool);
    } catch (error: any) {
      console.error(`${label}失败:`, error);
      return { success: false, error: error.message } as T;
    }
  }

  private async queryOne<T>(sql: string, params: any[], label: string): Promise<T | null> {
    return this.withPool<T | null>(null, label, async (pool) => {
      const [rows] = await pool.execute(sql, params) as any;
      return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
    });
  }

  private async getActiveRoleUserIds(connection: mysql.PoolConnection, roleId: number): Promise<number[]> {
    const [rows] = await connection.execute(
      `SELECT DISTINCT user_id FROM user_roles
       WHERE role_id = ? AND (grant_expiry IS NULL OR grant_expiry > NOW()) FOR UPDATE`,
      [roleId],
    ) as any;
    return (rows as Array<{ user_id: number }>).map((row) => Number(row.user_id));
  }

  private async bumpAndRevokeUsers(connection: mysql.PoolConnection, userIds: number[]): Promise<void> {
    if (userIds.length === 0) return;
    const placeholders = userIds.map(() => '?').join(', ');
    await connection.execute(`UPDATE users SET session_version = session_version + 1 WHERE id IN (${placeholders})`, userIds);
    await connection.execute(`UPDATE refresh_tokens SET revoked = TRUE WHERE user_id IN (${placeholders})`, userIds);
  }

  private async mutateRoleAndRevokeSessions(
    pool: mysql.Pool,
    roleId: number,
    mutation: (connection: mysql.PoolConnection) => Promise<boolean>,
    permissionId?: number,
  ): Promise<void> {
    await this.runTx(pool, async (connection) => {
      if (permissionId !== undefined) {
        // Match deletePermission: lock the parent before any grant/session rows.
        const [permissions] = await connection.execute(
          'SELECT id FROM permissions WHERE id = ? FOR UPDATE',
          [permissionId],
        ) as any;
        if (permissions.length === 0) throw new Error('权限不存在');
      }
      const userIds = await this.getActiveRoleUserIds(connection, roleId);
      if (await mutation(connection)) {
        await this.bumpAndRevokeUsers(connection, userIds);
      }
    });
  }

  private async mutateUserRoleAndRevokeSessions(
    pool: mysql.Pool,
    userId: number,
    mutation: (connection: mysql.PoolConnection) => Promise<boolean>,
  ): Promise<void> {
    await this.runTx(pool, async (connection) => {
      await connection.execute('SELECT id FROM users WHERE id = ? FOR UPDATE', [userId]);
      if (await mutation(connection)) {
        await this.bumpAndRevokeUsers(connection, [userId]);
      }
    });
  }

  // =========================================================================
  // Roles
  // =========================================================================

  async createRole(name: string, description?: string, isSystem?: boolean): Promise<{ success: boolean; roleId?: number; error?: string }> {
    return this.runMutation('创建角色', async (pool) => {
      const [result] = await pool.execute(
        'INSERT INTO roles (name, description, is_system) VALUES (?, ?, ?)',
        [name, description || null, isSystem || false],
      ) as any;
      return { success: true, roleId: result.insertId };
    });
  }

  async getRole(roleId: number): Promise<RoleRecord | null> {
    return this.queryOne<RoleRecord>('SELECT id, name, description, is_system, created_at FROM roles WHERE id = ?', [roleId], '获取角色');
  }

  async getRoleByName(name: string): Promise<RoleRecord | null> {
    return this.queryOne<RoleRecord>('SELECT id, name, description, is_system, created_at FROM roles WHERE name = ?', [name], '获取角色');
  }

  async listRoles(): Promise<RoleRecord[]> {
    return this.withPool<RoleRecord[]>([], '获取角色列表', async (pool) => {
      const [rows] = await pool.execute(
        `SELECT r.id, r.name, r.description, r.is_system, r.created_at,
                (SELECT COUNT(*) FROM role_permissions rp WHERE rp.role_id = r.id) AS permission_count,
                (SELECT COUNT(*) FROM user_roles ur WHERE ur.role_id = r.id) AS user_count
         FROM roles r ORDER BY r.created_at ASC`,
      ) as any;
      return rows as any[];
    });
  }

  async updateRole(roleId: number, updates: { name?: string; description?: string }): Promise<{ success: boolean; error?: string }> {
    return this.runMutation('更新角色', async (pool) => {
      const { sets, values } = buildUpdateSet(updates, [
        ['name', 'name'],
        ['description', 'description'],
      ]);
      if (sets.length === 0) return { success: false, error: '没有要更新的字段' };
      values.push(roleId);
      const sql = `UPDATE roles SET ${sets.join(', ')} WHERE id = ?`;
      if (updates.name !== undefined) {
        await this.mutateRoleAndRevokeSessions(pool, roleId, async (connection) => {
          const [result] = await connection.execute(sql, values) as any;
          return Number(result.affectedRows) > 0;
        });
      } else {
        await pool.execute(sql, values);
      }
      return { success: true };
    });
  }

  async deleteRole(roleId: number): Promise<{ success: boolean; error?: string }> {
    return this.runMutation('删除角色', (pool) => this.runTx(pool, async (connection) => {
      const [rows] = await connection.execute('SELECT is_system FROM roles WHERE id = ? FOR UPDATE', [roleId]) as any;
      if (!Array.isArray(rows) || rows.length === 0) return { success: false, error: '角色不存在' };
      if (rows[0].is_system) return { success: false, error: '系统角色不可删除' };
      const userIds = await this.getActiveRoleUserIds(connection, roleId);
      const [result] = await connection.execute('DELETE FROM roles WHERE id = ?', [roleId]) as any;
      if (Number(result.affectedRows) > 0) await this.bumpAndRevokeUsers(connection, userIds);
      return { success: true };
    }, { shouldCommit: (r) => r.success }));
  }

  // =========================================================================
  // Permissions
  // =========================================================================

  async createPermission(code: string, name: string, resource: string, action: string, description?: string): Promise<{ success: boolean; permissionId?: number; error?: string }> {
    return this.runMutation('创建权限', async (pool) => {
      const [result] = await pool.execute(
        'INSERT INTO permissions (code, name, description, resource, action) VALUES (?, ?, ?, ?, ?)',
        [code, name, description || null, resource, action],
      ) as any;
      return { success: true, permissionId: result.insertId };
    });
  }

  async getPermission(permissionId: number): Promise<PermissionRecord | null> {
    return this.queryOne<PermissionRecord>(
      'SELECT id, code, name, description, resource, action, created_at FROM permissions WHERE id = ?',
      [permissionId], '获取权限',
    );
  }

  async getPermissionByCode(code: string): Promise<PermissionRecord | null> {
    return this.queryOne<PermissionRecord>(
      'SELECT id, code, name, description, resource, action, created_at FROM permissions WHERE code = ?',
      [code], '获取权限',
    );
  }

  async listPermissions(resource?: string): Promise<PermissionRecord[]> {
    return this.withPool<PermissionRecord[]>([], '获取权限列表', async (pool) => {
      const sql = resource
        ? 'SELECT id, code, name, description, resource, action, created_at FROM permissions WHERE resource = ? ORDER BY resource, action'
        : 'SELECT id, code, name, description, resource, action, created_at FROM permissions ORDER BY resource, action';
      const [rows] = await pool.execute(sql, resource ? [resource] : []) as any;
      return rows as PermissionRecord[];
    });
  }

  async deletePermission(permissionId: number): Promise<{ success: boolean; error?: string }> {
    return this.runMutation('删除权限', (pool) => this.runTx(pool, async (connection) => {
      await connection.execute('SELECT id FROM permissions WHERE id = ? FOR UPDATE', [permissionId]);
      // Current read after the parent lock sees grants committed while we waited.
      const [refs] = await connection.execute(
        'SELECT role_id FROM role_permissions WHERE permission_id = ? FOR UPDATE',
        [permissionId],
      ) as any;
      if (refs.length > 0) return { success: false, error: `权限被 ${refs.length} 个角色引用，无法删除` };
      await connection.execute('DELETE FROM permissions WHERE id = ?', [permissionId]);
      return { success: true };
    }, { shouldCommit: (r) => r.success }));
  }

  // =========================================================================
  // Role-Permission assignment
  // =========================================================================

  async assignPermissionToRole(roleId: number, permissionId: number): Promise<{ success: boolean; error?: string }> {
    return this.runMutation('分配权限到角色', async (pool) => {
      await this.mutateRoleAndRevokeSessions(pool, roleId, async (connection) => {
        const [result] = await connection.execute(
          'INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)',
          [roleId, permissionId],
        ) as any;
        return Number(result.affectedRows) > 0;
      }, permissionId);
      return { success: true };
    });
  }

  async revokePermissionFromRole(roleId: number, permissionId: number): Promise<{ success: boolean; error?: string }> {
    return this.runMutation('撤销权限', async (pool) => {
      await this.mutateRoleAndRevokeSessions(pool, roleId, async (connection) => {
        const [result] = await connection.execute(
          'DELETE FROM role_permissions WHERE role_id = ? AND permission_id = ?',
          [roleId, permissionId],
        ) as any;
        return Number(result.affectedRows) > 0;
      });
      return { success: true };
    });
  }

  async getRolePermissions(roleId: number, options: { strict?: boolean } = {}): Promise<Array<{ id: number; code: string; name: string; resource: string; action: string }>> {
    const pool = this.getPool();
    if (!pool) {
      if (options.strict) throw new Error('角色权限读取失败');
      return [];
    }
    try {
      const [rows] = await pool.execute(
        `SELECT p.id, p.code, p.name, p.resource, p.action
         FROM role_permissions rp JOIN permissions p ON rp.permission_id = p.id
         WHERE rp.role_id = ? ORDER BY p.resource, p.action`,
        [roleId],
      ) as any;
      return rows as any[];
    } catch (error) {
      console.error('获取角色权限失败:', error);
      if (options.strict) throw new Error('角色权限读取失败');
      return [];
    }
  }

  async getRolePermissionCodes(roleId: number): Promise<string[]> {
    return this.withPool<string[]>([], '获取角色权限代码', async (pool) => {
      const [rows] = await pool.execute(
        'SELECT p.code FROM role_permissions rp JOIN permissions p ON rp.permission_id = p.id WHERE rp.role_id = ?',
        [roleId],
      ) as any;
      return (rows as any[]).map((r: any) => r.code);
    });
  }

  // =========================================================================
  // User-Role assignment
  // =========================================================================

  /** Compare and replace under the same user lock used by individual grants. */
  async replaceUserRoles(userId: number, roleIds: number[], expectedRoleIds: number[]): Promise<{ success: boolean; error?: string; conflict?: boolean }> {
    const pool = this.getPool();
    if (!pool) return { success: false, error: '数据库未连接' };
    try {
      await this.mutateUserRoleAndRevokeSessions(pool, userId, async (connection) => {
        const [users] = await connection.execute('SELECT id FROM users WHERE id = ?', [userId]) as any;
        if (!users.length) throw new Error('用户不存在');
        const [rows] = await connection.execute('SELECT role_id FROM user_roles WHERE user_id = ? FOR UPDATE', [userId]) as any;
        const current = rows.map((r: any) => Number(r.role_id)).sort((a: number, b: number) => a - b);
        const expected = [...expectedRoleIds].sort((a, b) => a - b);
        if (JSON.stringify(current) !== JSON.stringify(expected)) throw new Error('角色已被其他操作修改，请刷新后重试');
        // Validate every destination before deleting anything; FK locks also guard role deletion.
        for (const roleId of [...roleIds].sort((a, b) => a - b)) {
          const [roles] = await connection.execute('SELECT id FROM roles WHERE id = ? FOR UPDATE', [roleId]) as any;
          if (!roles.length) throw new Error('角色不存在');
        }
        const removed = current.filter((id: number) => !roleIds.includes(id));
        const added = roleIds.filter(id => !current.includes(id));
        for (const id of removed) await connection.execute('DELETE FROM user_roles WHERE user_id = ? AND role_id = ?', [userId, id]);
        for (const id of added) await connection.execute('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)', [userId, id]);
        return removed.length + added.length > 0;
      });
      return { success: true };
    } catch (error: any) {
      return { success: false, error: error.message, conflict: error.message === '角色已被其他操作修改，请刷新后重试' };
    }
  }

  async assignRoleToUser(userId: number, roleId: number): Promise<{ success: boolean; error?: string }> {
    return this.runMutation('分配角色到用户', async (pool) => {
      await this.mutateUserRoleAndRevokeSessions(pool, userId, async (connection) => {
        const [inserted] = await connection.execute(
          'INSERT IGNORE INTO user_roles (user_id, role_id) VALUES (?, ?)',
          [userId, roleId],
        ) as any;
        if (Number(inserted.affectedRows) > 0) return true;
        // Renew expired rows only, preserving active temporary grants and avoiding needless session invalidation.
        const [renewed] = await connection.execute(
          'UPDATE user_roles SET grant_expiry = NULL WHERE user_id = ? AND role_id = ? AND grant_expiry <= NOW()',
          [userId, roleId],
        ) as any;
        return Number(renewed.affectedRows) > 0;
      });
      return { success: true };
    });
  }

  async revokeRoleFromUser(userId: number, roleId: number): Promise<{ success: boolean; error?: string }> {
    return this.runMutation('撤销用户角色', async (pool) => {
      await this.mutateUserRoleAndRevokeSessions(pool, userId, async (connection) => {
        const [result] = await connection.execute(
          'DELETE FROM user_roles WHERE user_id = ? AND role_id = ?',
          [userId, roleId],
        ) as any;
        return Number(result.affectedRows) > 0;
      });
      return { success: true };
    });
  }

  async getUserRoles(userId: number): Promise<Array<{ id: number; role_id: number; role_name: string }>> {
    return this.withPool([], '获取用户角色', async (pool) => {
      const [rows] = await pool.execute(
        'SELECT ur.id, ur.role_id, r.name as role_name FROM user_roles ur JOIN roles r ON ur.role_id = r.id WHERE ur.user_id = ?',
        [userId],
      ) as any;
      return rows as any[];
    });
  }

  async getUserRoleIds(userId: number): Promise<number[]> {
    return this.withPool([], '获取用户角色 ID ', async (pool) => {
      const [rows] = await pool.execute('SELECT role_id FROM user_roles WHERE user_id = ?', [userId]) as any;
      return (rows as any[]).map((r: any) => r.role_id);
    });
  }

  // =========================================================================
  // Instance-Permission assignment
  // =========================================================================

  async grantInstanceAccess(userId: number, instanceId: number, accessLevel?: string): Promise<{ success: boolean; error?: string }> {
    return this.runMutation('授予实例访问', async (pool) => {
      const level = accessLevel || 'read-only';
      await pool.execute(
        'INSERT INTO instance_permissions (user_id, instance_id, access_level) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE access_level = ?',
        [userId, instanceId, level, level],
      );
      return { success: true };
    });
  }

  async revokeInstanceAccess(userId: number, instanceId: number): Promise<{ success: boolean; error?: string }> {
    return this.runMutation('撤销实例访问', async (pool) => {
      await pool.execute('DELETE FROM instance_permissions WHERE user_id = ? AND instance_id = ?', [userId, instanceId]);
      return { success: true };
    });
  }

  async getUserInstanceAccess(userId: number, options: { strict?: boolean } = {}): Promise<Array<{ instance_id: number; access_level: string }>> {
    const pool = this.getPool();
    if (!pool) {
      if (options.strict) throw new Error('用户实例权限读取失败');
      return [];
    }
    try {
      const [rows] = await pool.execute(
        'SELECT instance_id, access_level FROM instance_permissions WHERE user_id = ? AND (grant_expiry IS NULL OR grant_expiry > NOW())',
        [userId],
      ) as any;
      return rows as { instance_id: number; access_level: string }[];
    } catch (error) {
      console.error('获取用户实例访问失败:', error);
      if (options.strict) throw new Error('用户实例权限读取失败');
      return [];
    }
  }

  async getUsersWithInstanceAccess(instanceId: number): Promise<Array<{ user_id: number; access_level: string }>> {
    return this.withPool([], '获取实例访问用户', async (pool) => {
      const [rows] = await pool.execute(
        'SELECT user_id, access_level FROM instance_permissions WHERE instance_id = ? AND (grant_expiry IS NULL OR grant_expiry > NOW())',
        [instanceId],
      ) as any;
      return rows as { user_id: number; access_level: string }[];
    });
  }

  // =========================================================================
  // Permission lookup (used by middleware)
  // =========================================================================

  async getUserPermissions(userId: number): Promise<Set<string>> {
    return this.withPool(new Set<string>(), '获取用户权限', async (pool) => {
      const [rows] = await pool.execute(
        `SELECT DISTINCT p.code
         FROM user_roles ur
         JOIN role_permissions rp ON ur.role_id = rp.role_id
         JOIN permissions p ON rp.permission_id = p.id
         WHERE ur.user_id = ? AND (ur.grant_expiry IS NULL OR ur.grant_expiry > NOW())`,
        [userId],
      ) as any;
      return new Set((rows as any[]).map((r: any) => r.code));
    });
  }

  async checkInstanceAccess(userId: number, instanceId: number): Promise<boolean> {
    return this.withPool(false, '检查实例访问', async (pool) => {
      const [rows] = await pool.execute(
        'SELECT COUNT(*) as cnt FROM instance_permissions WHERE user_id = ? AND instance_id = ? AND (grant_expiry IS NULL OR grant_expiry > NOW())',
        [userId, instanceId],
      ) as any;
      return rows[0].cnt > 0;
    });
  }

  async checkInstanceAccessLevel(userId: number, instanceId: number): Promise<string | null> {
    const row = await this.queryOne<{ access_level: string }>(
      'SELECT access_level FROM instance_permissions WHERE user_id = ? AND instance_id = ? AND (grant_expiry IS NULL OR grant_expiry > NOW())',
      [userId, instanceId], '检查实例访问级别',
    );
    return row ? row.access_level : null;
  }

  async cleanupExpiredRefreshTokens(): Promise<number> {
    return this.withPool(0, '清理过期 refresh token ', async (pool) => {
      const [result] = await pool.execute('DELETE FROM refresh_tokens WHERE expires_at < NOW() - INTERVAL 30 DAY') as any;
      return result.affectedRows || 0;
    });
  }
}
