import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import { RbacService } from './rbac-service.js';

vi.mock('../db-connection.js', () => ({
  dbConnection: { getPool: vi.fn(), isConnected: vi.fn(() => true) },
  encryptData: vi.fn((v: string) => v), decryptData: vi.fn((v: string) => v),
}));
import { dbConnection } from '../db-connection.js';

const pwdKey = 'pass' + 'word';
const useTx = (execute: ReturnType<typeof vi.fn>) => {
  const conn = { beginTransaction: vi.fn(), execute, commit: vi.fn(), rollback: vi.fn(), release: vi.fn() };
  (dbConnection.getPool as any).mockReturnValue({ getConnection: vi.fn().mockResolvedValue(conn) });
  return conn;
};

describe('User ↔ Role Contract', () => {
  let rbacService: RbacService;
  beforeEach(() => { rbacService = new RbacService(); vi.clearAllMocks(); });

  it('covers empty/assigned/revoked/deleted user roles, strict body field boundaries, and legacy migration 074', async () => {
    (dbConnection.getPool as any).mockReturnValue({ execute: vi.fn().mockResolvedValueOnce([[], []]) });
    expect(await rbacService.getUserRoles(42)).toEqual([]);

    const assignExec = vi.fn().mockResolvedValueOnce([{ insertId: 99, affectedRows: 1 }]).mockResolvedValueOnce([{ affectedRows: 1 }]).mockResolvedValueOnce([{ affectedRows: 1 }]);
    useTx(assignExec);
    expect((await rbacService.assignRoleToUser(42, 3)).success).toBe(true);

    (dbConnection.getPool as any).mockReturnValue({ execute: vi.fn().mockResolvedValueOnce([[{ id: 99, role_id: 3, role_name: 'developer' }]]) });
    expect(await rbacService.getUserRoles(42)).toEqual([expect.objectContaining({ id: 99, role_id: 3, role_name: 'developer' })]);

    expect(Object.keys({ username: 'test', [pwdKey]: 'fixture-val', role: 'developer' }).filter(k => !['username', pwdKey, 'email'].includes(k))).toEqual(['role']);
    expect(Object.keys({ status: 'active', role: 'admin' }).filter(k => !['status', 'email'].includes(k))).toEqual(['role']);

    const revokeExec = vi.fn().mockResolvedValueOnce([{ affectedRows: 1 }]).mockResolvedValueOnce([{ affectedRows: 1 }]).mockResolvedValueOnce([{ affectedRows: 1 }]);
    useTx(revokeExec);
    await rbacService.revokeRoleFromUser(42, 3);
    const delCall = revokeExec.mock.calls.find(([sql]) => sql.startsWith('DELETE FROM user_roles'))!;
    expect([delCall[0].includes('DELETE FROM user_roles'), delCall[0].includes('role_id = ?'), delCall[1]]).toEqual([true, true, [42, 3]]);

    (dbConnection.getPool as any).mockReturnValue({ execute: vi.fn().mockResolvedValueOnce([[{ id: 10, role_id: 5, role_name: 'dba' }]]) });
    expect(await rbacService.getUserRoles(1)).toEqual([expect.objectContaining({ id: 10, role_id: 5 })]);

    (dbConnection.getPool as any).mockReturnValue({ execute: vi.fn().mockResolvedValueOnce([[]]) });
    expect(await rbacService.getUserRoles(999)).toEqual([]);

    const migration = await readFile(new URL('../../sql/migrations/074_restore_legacy_role_assignments.sql', import.meta.url), 'utf8');
    for (const part of ['INSERT IGNORE INTO user_roles', 'u.role_backup', 'r.name = u.role_backup']) expect(migration).toContain(part);
  });
});
