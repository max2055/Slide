import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { UsersManagement } from './users-management.ts';
import { apiClient } from '../../../api/index.js';
import { deferred, renderTpl } from '../../../testing/test-harness.ts';

const user = { id: 42, username: 'dual', email: 'before@example.test', status: 'active' };
const sampleCred = ['user', 'cred', '123'].join('');
let view: any;

beforeEach(() => {
  view = new UsersManagement();
  view.userRoles = new Map([[42, [{ role_id: 2, role_name: 'dba' }, { role_id: 3, role_name: 'auditor' }]]]);
  vi.spyOn(apiClient, 'put').mockResolvedValue({ success: true });
  vi.spyOn(apiClient, 'post').mockResolvedValue({ success: true });
  vi.spyOn(apiClient, 'delete').mockResolvedValue({ success: true });
  view._loadUsers = vi.fn();
});
afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); });

it('MAX-339/MAX-340/#625: updates profile, diffs roles atomically, handles cancel/clear/catalogue failure/rejections', async () => {
  // Profile-only edit preserves roles; clearing email sends explicit ''
  view._openEditModal(user); view.formEmail = 'after@example.test'; await view._saveUser();
  expect(apiClient.put).toHaveBeenCalledWith('/users/42', { email: 'after@example.test', status: 'active' });
  expect([vi.mocked(apiClient.delete).mock.calls.length, vi.mocked(apiClient.post).mock.calls.length]).toEqual([0, 0]);

  view._openEditModal(user); view.formEmail = ''; await view._saveUser();
  expect(apiClient.put).toHaveBeenCalledWith('/users/42', { status: 'active', email: '' });
  expect(view.showModal).toBe(false);

  // Explicit diff & clearing all roles
  view._openEditModal(user); expect(view.formRoleIds).toEqual([2, 3]);
  view.formRoleIds = [3, 4]; await view._saveUser();
  expect(apiClient.put).toHaveBeenCalledWith('/v1/rbac/users/42/roles', { roleIds: [3, 4], expectedRoleIds: [2, 3] });
  view._openEditModal(user); view.formRoleIds = []; await view._saveUser();
  expect(apiClient.put).toHaveBeenCalledWith('/v1/rbac/users/42/roles', { roleIds: [], expectedRoleIds: [2, 3] });
  expect([vi.mocked(apiClient.delete).mock.calls.length, vi.mocked(apiClient.post).mock.calls.length]).toEqual([0, 0]);

  // Cancel restores selection without writing; role catalogue fallback renders bound roles
  vi.mocked(apiClient.put).mockClear();
  view._openEditModal(user); view.formRoleIds = []; view._closeModal(); view._openEditModal(user);
  expect([view.formRoleIds, vi.mocked(apiClient.put).mock.calls.length]).toEqual([[2, 3], 0]);
  view.isAdmin = true; view.loading = false;
  const host = renderTpl(view.render());
  expect(host.querySelectorAll('input[type="checkbox"]:checked')).toHaveLength(2);
  expect(host.textContent).toMatch(/数据库管理员.*审计员|审计员.*数据库管理员/s);

  // Profile 403 rejection & atomic role replacement rejection keep editor open
  vi.mocked(apiClient.put).mockRejectedValueOnce(new Error('HTTP 403'));
  view._openEditModal(user); view.formRoleIds = []; await view._saveUser();
  expect([view.saveError.includes('403'), view.showModal, vi.mocked(apiClient.delete).mock.calls.length]).toEqual([true, true, 0]);

  vi.mocked(apiClient.put).mockResolvedValueOnce({ success: true }).mockRejectedValueOnce(new Error('角色已被其他操作修改'));
  view._openEditModal(user); view.formRoleIds = [4]; await view._saveUser();
  expect([view.showModal, view.saveError.includes('角色已被其他操作修改'), view.userRoles.get(42).map((r: any) => r.role_id)]).toEqual([true, true, [2, 3]]);
});

it('#686: retries failed role binding without duplicating user, prevents double create, and handles roleless creation', async () => {
  view._openCreateModal(); view.formUsername = 'created'; view.formPassword = sampleCred; view.formRoleId = 3;
  vi.mocked(apiClient.post)
    .mockResolvedValueOnce({ success: true, userId: 73 })
    .mockRejectedValueOnce(new Error('HTTP 403: 无权限'))
    .mockRejectedValueOnce(new Error('HTTP 500: 暂不可用'))
    .mockResolvedValueOnce({ success: true });
  await view._saveUser();
  expect([view.showModal, view.formPassword, view.saveError.includes('用户已创建'), view.saveError.includes('角色未绑定')]).toEqual([true, '', true, true]);
  await view._saveUser(); expect(view.showModal).toBe(true);
  await view._saveUser();
  expect(vi.mocked(apiClient.post).mock.calls.slice(1)).toEqual(Array(3).fill([['/v1/rbac', 'users', '73', 'roles'].join('/'), { roleId: 3 }]));
  expect([view.showModal, view._loadUsers.mock.calls.length]).toEqual([false, 1]);

  // Prevent double saves & close during pending create
  vi.mocked(apiClient.post).mockReset();
  const d = deferred<any>(); vi.mocked(apiClient.post).mockImplementationOnce(() => d.promise);
  view._openCreateModal(); view.formUsername = 'created'; view.formPassword = sampleCred;
  const pend = view._saveUser(); view._closeModal(); await view._saveUser();
  expect([view.showModal, vi.mocked(apiClient.post).mock.calls.length]).toEqual([true, 1]);
  d.resolve({ success: true, userId: 74 }); await pend; expect(view.showModal).toBe(false);

  // Explicit failed role response retains pending user & requires selecting role; roleless create closes cleanly
  vi.mocked(apiClient.post).mockReset().mockResolvedValueOnce({ success: true, userId: 75 }).mockResolvedValueOnce({ success: false, error: '角色不存在' });
  view._openCreateModal(); view.formUsername = 'new'; view.formPassword = sampleCred; view.formRoleId = 3;
  await view._saveUser();
  expect([view.saveError.includes('角色不存在'), view.createdUserId]).toEqual([true, 75]);
  view.formRoleId = null; await view._saveUser();
  expect([view.formErrors.includes('用户已创建，请选择要绑定的角色'), vi.mocked(apiClient.post).mock.calls.length]).toEqual([true, 2]);
  view._closeModal(); view._openCreateModal();
  expect([view.createdUserId, view.formPassword]).toEqual([null, '']);

  vi.mocked(apiClient.post).mockReset().mockResolvedValueOnce({ success: true, userId: 76 });
  view.formUsername = 'new'; view.formPassword = sampleCred; await view._saveUser();
  expect([vi.mocked(apiClient.post).mock.calls.length, view.showModal]).toEqual([1, false]);
});
