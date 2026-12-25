import { describe, it, expect, beforeEach, vi } from 'vitest';
import { RbacService } from './rbac-service.js';

vi.mock('../db-connection.js', () => ({ dbConnection: { getPool: vi.fn(), isConnected: vi.fn(() => true) } }));
import { dbConnection } from '../db-connection.js';

function useTransaction(execute: ReturnType<typeof vi.fn>) {
  const connection = { beginTransaction: vi.fn(), execute, commit: vi.fn(), rollback: vi.fn(), release: vi.fn() };
  (dbConnection.getPool as any).mockReturnValue({ getConnection: vi.fn().mockResolvedValue(connection) });
  return connection;
}

describe('RbacService', () => {
  let service: RbacService;
  let mockExecute: any;
  beforeEach(() => { service = new RbacService(); mockExecute = vi.fn(); (dbConnection.getPool as any).mockReturnValue({ execute: mockExecute }); });

  it('handles role CRUD and protects system roles from deletion', async () => {
    mockExecute.mockResolvedValueOnce([{ insertId: 1 }]);
    expect(await service.createRole('test_role', 'Test role description')).toMatchObject({ success: true, roleId: 1 });
    expect(mockExecute).toHaveBeenCalledWith('INSERT INTO roles (name, description, is_system) VALUES (?, ?, ?)', ['test_role', 'Test role description', false]);

    const adminRole = { id: 1, name: 'admin', description: 'Admin', is_system: true, created_at: '2026-01-01T00:00:00.000Z' };
    mockExecute.mockResolvedValueOnce([[adminRole, { ...adminRole, id: 2, name: 'viewer', description: 'Viewer' }]]);
    const roles = await service.listRoles();
    expect(roles).toHaveLength(2); expect(roles[0].name).toBe('admin');

    mockExecute.mockResolvedValueOnce([[adminRole]]).mockResolvedValueOnce([[adminRole]]);
    expect((await service.getRole(1))!.name).toBe('admin');
    expect((await service.getRoleByName('admin'))!.name).toBe('admin');

    mockExecute.mockResolvedValueOnce([{ affectedRows: 1 }]);
    expect((await service.updateRole(1, { description: 'Updated description' })).success).toBe(true);
    expect(mockExecute).toHaveBeenCalledWith('UPDATE roles SET description = ? WHERE id = ?', ['Updated description', 1]);

    useTransaction(vi.fn().mockResolvedValueOnce([[{ is_system: true }]]));
    expect(await service.deleteRole(1)).toMatchObject({ success: false, error: '系统角色不可删除' });

    useTransaction(vi.fn().mockResolvedValueOnce([[{ is_system: false }]]).mockResolvedValueOnce([[]]).mockResolvedValueOnce([{ affectedRows: 1 }]));
    expect((await service.deleteRole(2)).success).toBe(true);
  });

  it('handles permission CRUD, filtering, and blocks deleting referenced permissions', async () => {
    mockExecute.mockResolvedValueOnce([{ insertId: 10 }]);
    expect(await service.createPermission('test:view', 'Test View', 'test', 'view', 'Test permission')).toMatchObject({ success: true, permissionId: 10 });

    const perm = { id: 1, code: 'instance:view', name: '查看实例', description: null, resource: 'instance', action: 'view', created_at: '2026-01-01T00:00:00.000Z' };
    mockExecute.mockResolvedValueOnce([[perm]]).mockResolvedValueOnce([[perm]]).mockResolvedValueOnce([[perm, { ...perm, id: 2, code: 'instance:create', action: 'create' }]]);
    expect((await service.getPermission(1))!.code).toBe('instance:view');
    expect((await service.getPermissionByCode('instance:view'))!.resource).toBe('instance');
    expect(await service.listPermissions()).toHaveLength(2);

    mockExecute.mockResolvedValueOnce([[]]);
    expect(await service.listPermissions('alert')).toHaveLength(0);
    expect(mockExecute).toHaveBeenCalledWith('SELECT id, code, name, description, resource, action, created_at FROM permissions WHERE resource = ? ORDER BY resource, action', ['alert']);

    const c1 = useTransaction(mockExecute);
    mockExecute.mockResolvedValueOnce([[{ id: 5 }]]).mockResolvedValueOnce([[]]).mockResolvedValueOnce([{ affectedRows: 1 }]);
    expect((await service.deletePermission(5)).success).toBe(true);
    expect(c1.commit).toHaveBeenCalledOnce(); expect(c1.release).toHaveBeenCalledOnce();

    const c2 = useTransaction(mockExecute);
    mockExecute.mockResolvedValueOnce([[{ id: 5 }]]).mockResolvedValueOnce([[{ role_id: 1 }, { role_id: 2 }]]);
    expect(await service.deletePermission(5)).toMatchObject({ success: false, error: expect.stringContaining('2 个角色引用') });
    expect(c2.rollback).toHaveBeenCalledOnce(); expect(c2.commit).not.toHaveBeenCalled(); expect(c2.release).toHaveBeenCalledOnce();
  });

  it('handles role-permission and user-role assignments including #496 expired renewal', async () => {
    const tx1 = vi.fn().mockResolvedValueOnce([[{ id: 2 }]]).mockResolvedValueOnce([[]]).mockResolvedValueOnce([{ affectedRows: 1 }]);
    useTransaction(tx1);
    expect((await service.assignPermissionToRole(1, 2)).success).toBe(true);
    expect(tx1).toHaveBeenCalledWith('INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)', [1, 2]);

    useTransaction(vi.fn().mockResolvedValueOnce([[]]).mockResolvedValueOnce([{ affectedRows: 1 }]));
    expect((await service.revokePermissionFromRole(1, 2)).success).toBe(true);

    (dbConnection.getPool as any).mockReturnValue({ execute: mockExecute });
    mockExecute.mockResolvedValueOnce([[{ id: 1, code: 'instance:view' }, { id: 3, code: 'alert:view' }]]).mockResolvedValueOnce([[{ code: 'instance:view' }, { code: 'alert:view' }]]);
    expect(await service.getRolePermissions(1)).toHaveLength(2);
    expect(await service.getRolePermissionCodes(1)).toEqual(['instance:view', 'alert:view']);

    useTransaction(vi.fn().mockResolvedValue([{ affectedRows: 1 }]));
    expect((await service.assignRoleToUser(1, 2)).success).toBe(true);
    expect((await service.revokeRoleFromUser(1, 2)).success).toBe(true);

    const renewExec = vi.fn().mockResolvedValueOnce([[{ id: 1 }]]).mockResolvedValueOnce([{ affectedRows: 0 }]).mockResolvedValueOnce([{ affectedRows: 1 }]).mockResolvedValue([{ affectedRows: 1 }]);
    const cRenew = useTransaction(renewExec);
    expect(await service.assignRoleToUser(1, 2)).toEqual({ success: true });
    expect(renewExec).toHaveBeenNthCalledWith(3, expect.stringMatching(/UPDATE user_roles SET grant_expiry = NULL[\s\S]*grant_expiry <= NOW\(\)/), [1, 2]);
    expect(renewExec).toHaveBeenNthCalledWith(4, expect.stringContaining('UPDATE users SET session_version'), [1]);
    expect(renewExec).toHaveBeenNthCalledWith(5, expect.stringContaining('UPDATE refresh_tokens SET revoked'), [1]);
    expect(cRenew.commit).toHaveBeenCalledOnce(); expect(cRenew.release).toHaveBeenCalledOnce();

    const activeExec = vi.fn().mockResolvedValue([{ affectedRows: 0 }]);
    const cActive = useTransaction(activeExec);
    expect(await service.assignRoleToUser(1, 2)).toEqual({ success: true });
    expect(activeExec).toHaveBeenCalledTimes(3); expect(cActive.commit).toHaveBeenCalledOnce();

    (dbConnection.getPool as any).mockReturnValue({ execute: mockExecute });
    mockExecute.mockResolvedValueOnce([[{ id: 1, role_id: 1, role_name: 'admin' }, { id: 2, role_id: 3, role_name: 'developer' }]]).mockResolvedValueOnce([[{ role_id: 1 }, { role_id: 3 }]]);
    expect((await service.getUserRoles(1))[0].role_name).toBe('admin');
    expect(await service.getUserRoleIds(1)).toEqual([1, 3]);
  });

  it.each(['read-write', 'admin', undefined])('#317 atomically grants or updates instance access level %s', async (level) => {
    mockExecute.mockResolvedValue([{ affectedRows: 1 }]);
    expect(await service.grantInstanceAccess(1, 5, level)).toEqual({ success: true });
    expect(mockExecute).toHaveBeenCalledExactlyOnceWith(
      'INSERT INTO instance_permissions (user_id, instance_id, access_level) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE access_level = ?',
      [1, 5, level || 'read-only', level || 'read-only'],
    );
  });

  it('handles instance access queries and user permission lookups', async () => {
    mockExecute
      .mockResolvedValueOnce([{ affectedRows: 1 }])
      .mockResolvedValueOnce([[{ instance_id: 1, access_level: 'read-only' }, { instance_id: 3, access_level: 'read-write' }]])
      .mockResolvedValueOnce([[{ user_id: 1, access_level: 'admin' }, { user_id: 2, access_level: 'read-only' }]])
      .mockResolvedValueOnce([[{ cnt: 1 }]]).mockResolvedValueOnce([[{ cnt: 0 }]])
      .mockResolvedValueOnce([[{ access_level: 'read-write' }]]).mockResolvedValueOnce([[]]);
    expect((await service.revokeInstanceAccess(1, 5)).success).toBe(true);
    expect(await service.getUserInstanceAccess(1)).toEqual([{ instance_id: 1, access_level: 'read-only' }, { instance_id: 3, access_level: 'read-write' }]);
    expect(await service.getUsersWithInstanceAccess(5)).toEqual([{ user_id: 1, access_level: 'admin' }, { user_id: 2, access_level: 'read-only' }]);
    expect(await service.checkInstanceAccess(1, 5)).toBe(true);
    expect(await service.checkInstanceAccess(1, 99)).toBe(false);
    expect(await service.checkInstanceAccessLevel(1, 5)).toBe('read-write');
    expect(await service.checkInstanceAccessLevel(1, 99)).toBeNull();

    for (const [rows, expected] of [
      [[{ code: 'instance:view' }, { code: 'alert:view' }], ['instance:view', 'alert:view']],
      [[], []],
      [[{ code: '*' }], ['*']],
      [[{ code: 'instance:view' }, { code: 'alert:view' }, { code: 'config:view' }], ['instance:view', 'alert:view', 'config:view']],
    ] as const) {
      mockExecute.mockResolvedValueOnce([rows]);
      const perms = await service.getUserPermissions(1);
      expect(perms).toBeInstanceOf(Set);
      expect([...perms]).toEqual(expected);
    }
  });

  it.each(['DELETE FROM user_roles', 'INSERT INTO user_roles', 'UPDATE refresh_tokens'])('MAX-340 rolls back replaceUserRoles on %s failure', async (failure) => {
    const execute = vi.fn(async (sql: string) => {
      if (sql.startsWith(failure)) throw new Error('injected failure');
      return sql.startsWith('SELECT role_id') ? [[{ role_id: 2 }]] : [[{ id: 1 }]];
    });
    const connection = useTransaction(execute);
    expect((await new RbacService().replaceUserRoles(7, [3], [2])).success).toBe(false);
    expect(connection.rollback).toHaveBeenCalledOnce(); expect(connection.commit).not.toHaveBeenCalled(); expect(connection.release).toHaveBeenCalledOnce();
  });

  it('MAX-340 rejects stale snapshots before writes', async () => {
    const execute = vi.fn(async (sql: string) => sql.startsWith('SELECT role_id') ? [[{ role_id: 4 }]] : [[{ id: 7 }]]);
    const connection = useTransaction(execute);
    expect(await new RbacService().replaceUserRoles(7, [3], [2])).toMatchObject({ success: false, conflict: true });
    expect(execute.mock.calls.every(([sql]) => sql.startsWith('SELECT'))).toBe(true);
    expect(connection.rollback).toHaveBeenCalledOnce();
  });
});
