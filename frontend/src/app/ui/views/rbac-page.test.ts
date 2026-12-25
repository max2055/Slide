import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../../../api/index.js';
import { RoleManagementTab, InstancePermissionsTab } from './rbac-page.ts';
import { deferred, renderTpl } from '../../../testing/test-harness.ts';

// MAX-354 / MAX-356: the API commits each write independently.
describe.each(['role', 'instance'] as const)('%s permission save recovery', kind => {
  afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); });

  async function setup(initial = [1, 2]) {
    vi.restoreAllMocks();
    const role = kind === 'role';
    const view: any = role ? new RoleManagementTab() : new InstancePermissionsTab();
    const items = [1, 2, 3, 4].map(id => ({ id, name: `对象${id}`, resource: 'db', code: `db.${id}` }));
    const server = new Set(initial);
    const endpoint = role ? '/v1/rbac/roles/9/permissions' : ['/v1/rbac', 'users', '9', 'instances'].join('/');
    const selected = role ? 'checkedPermIds' : 'grantedInstanceIds';
    const baseline = role ? 'savedPermIds' : 'savedGrantedIds';
    const error = role ? 'permError' : 'saveError';
    const open = () => role ? view._openPermModal({ id: 9, name: '测试角色' }) : view._openModal({ id: 9, username: '测试用户' });
    const save = () => role ? view._savePermissions() : view._saveInstancePerms();
    const close = () => role ? view._closePermModal() : view._closeModal();
    const get = vi.spyOn(apiClient, 'get').mockImplementation(async (u: string) => u === endpoint ? (role ? items.filter(i => server.has(i.id)) : [...server]) : items);
    const post = vi.spyOn(apiClient, 'post').mockImplementation(async (_u: string, b: any) => { server.add(b[role ? 'permissionId' : 'instanceId']); return {}; });
    const del = vi.spyOn(apiClient, 'delete').mockImplementation(async (u: string) => { server.delete(Number(u.split('/').pop())); return {}; });
    view._loadRoles = vi.fn(); view._loadUsers = vi.fn();
    await open();
    const dom = () => renderTpl(role ? view._renderPermModal() : view._renderModal());
    return { view, server, endpoint, selected, baseline, error, open, save, close, get, post, del, dom };
  }

  it('reconciles mid-grant, mid-revoke, lost-response, and failed-reconcile/reopen flows', async () => {
    // Mid-grant failure reconciles confirmed server state
    const h1 = await setup(); h1.view[h1.selected] = new Set([2, 3, 4]);
    h1.post.mockImplementationOnce(async () => { h1.server.add(3); return {}; }).mockRejectedValueOnce(new Error('授权失败'));
    await h1.save();
    expect([[...h1.view[h1.selected]].sort(), h1.view[h1.baseline], h1.del.mock.calls.length]).toEqual([[1, 2, 3], h1.view[h1.selected], 0]);
    expect(h1.dom().textContent).toMatch(/新增授权：对象3.*已重新加载|已重新加载.*新增授权：对象3/s);
    h1.close(); await h1.open();
    expect([...h1.dom().querySelectorAll<HTMLInputElement>('input[type=checkbox]:checked')].map(i => Number(i.id.split('-')[1]))).toEqual([1, 2, 3]);

    // Mid-revoke failure then retry only remaining diffs
    const h2 = await setup(); h2.view[h2.selected] = new Set([3]);
    h2.del.mockImplementationOnce(async () => { h2.server.delete(1); return {}; }).mockRejectedValueOnce(new Error('回收失败'));
    await h2.save();
    expect(h2.view[h2.selected]).toEqual(new Set([2, 3]));
    expect(h2.dom().textContent).toMatch(/新增授权：对象3.*撤销授权：对象1|撤销授权：对象1.*新增授权：对象3/s);
    h2.view[h2.selected] = new Set([3]); await h2.save();
    expect([h2.server, h2.post.mock.calls.length, h2.del.mock.calls.map(c => c[0])]).toEqual([new Set([3]), 1, [`${h2.endpoint}/1`, `${h2.endpoint}/2`, `${h2.endpoint}/2`]]);

    // Committed write losing response adopts server state
    const h3 = await setup(); h3.view[h3.selected] = new Set([1, 2, 3]);
    h3.post.mockImplementationOnce(async () => { h3.server.add(3); throw new Error('连接断开'); });
    await h3.save();
    expect([h3.view[h3.selected], h3.dom().textContent?.includes('新增授权：对象3')]).toEqual([new Set([1, 2, 3]), true]);

    // Failed reconciliation blocks save until reopen; failed reopen blocks stale save
    const h4 = await setup(); h4.view[h4.selected] = new Set([1, 2, 3, 4]);
    h4.post.mockImplementationOnce(async () => { h4.server.add(3); return {}; }).mockRejectedValueOnce(new Error('写入失败'));
    h4.get.mockRejectedValueOnce(new Error('读取失败'));
    await h4.save();
    expect(h4.dom().textContent).toMatch(/重新加载失败.*对象3|对象3.*重新加载失败/s);
    expect(h4.dom().querySelector<HTMLButtonElement>('.btn-primary')!.disabled).toBe(true);
    await h4.save(); expect(h4.post).toHaveBeenCalledTimes(2);
    h4.close(); await h4.open();
    expect([h4.view[h4.selected], h4.dom().querySelector<HTMLButtonElement>('.btn-primary')!.disabled]).toEqual([new Set([1, 2, 3]), false]);

    h4.close(); h4.get.mockRejectedValue(new Error('不可用')); await h4.open();
    expect(h4.dom().querySelector<HTMLButtonElement>('.btn-primary')!.disabled).toBe(true);
    h4.post.mockClear(); h4.del.mockClear(); await h4.save();
    expect([h4.post.mock.calls.length, h4.del.mock.calls.length]).toEqual([0, 0]);
  });

  it('saves grants/revokes cleanly, keeps editor locked while saving, and parses instance_id payloads', async () => {
    const h1 = await setup(); h1.view[h1.selected] = new Set([2, 3]);
    await h1.save(); await h1.open();
    expect([h1.server, h1.view[h1.selected], h1.view[h1.error]]).toEqual([new Set([2, 3]), new Set([2, 3]), null]);

    const h2 = await setup(); h2.view[h2.selected] = new Set([1, 2, 3]);
    const d = deferred<Record<string, unknown>>();
    h2.post.mockImplementationOnce(() => d.promise);
    const pend = h2.save(); h2.close();
    const snap = h2.dom();
    expect([snap.querySelector('app-dialog') !== null, [...snap.querySelectorAll<HTMLInputElement>('input[type=checkbox]')].every(i => i.disabled)]).toEqual([true, true]);
    await h2.save(); expect(h2.post).toHaveBeenCalledTimes(1);
    h2.server.add(3); d.resolve({}); await pend;

    if (kind === 'instance') {
      const h3 = await setup();
      h3.get.mockImplementation(async (u: string) => u === h3.endpoint ? [...h3.server].map(instance_id => ({ instance_id, access_level: 'read-only' })) : [1, 2, 3].map(id => ({ id, name: `对象${id}` })));
      await h3.open(); expect(h3.view[h3.selected]).toEqual(new Set([1, 2]));
      h3.view[h3.selected] = new Set([1, 2, 3]);
      h3.post.mockImplementationOnce(async () => { h3.server.add(3); throw new Error('回执丢失'); });
      await h3.save(); expect(h3.view[h3.selected]).toEqual(new Set([1, 2, 3]));
    }
  });
});

it('#625: clears a role description with an explicit empty value', async () => {
  const view: any = new RoleManagementTab();
  Object.assign(view, { editingRole: { id: 9, name: 'custom', description: 'before' }, formName: 'custom', formDescription: '   ', _loadRoles: vi.fn() });
  const put = vi.spyOn(apiClient, 'put').mockResolvedValue({ success: true });
  try { await view._saveRole(); expect(put).toHaveBeenCalledWith('/v1/rbac/roles/9', { name: 'custom', description: '' }); }
  finally { vi.restoreAllMocks(); }
});
