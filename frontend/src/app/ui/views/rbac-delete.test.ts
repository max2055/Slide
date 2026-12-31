import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../../../api/index.js';
import { PermissionManagementTab, RoleManagementTab } from './rbac-page.ts';
import { showToast } from '../components/app-toast-container.ts';

vi.mock('../components/app-toast-container.ts', () => ({ showToast: vi.fn() }));

async function settleView(view: HTMLElement & { updateComplete: Promise<unknown> }) {
  await view.updateComplete;
  await new Promise((r) => setTimeout(r, 0));
  await view.updateComplete;
  const table = view.shadowRoot?.querySelector('app-data-table') as (HTMLElement & { updateComplete?: Promise<unknown> }) | null;
  if (table?.updateComplete) await table.updateComplete;
}

// MAX-359 / #670: a failed delete must leave the loaded list usable.
for (const kind of ['roles', 'permissions'] as const) {
  describe(`${kind} delete recovery`, () => {
    afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); vi.clearAllMocks(); });

    async function setup() {
      const item = { id: 9, name: '测试对象', code: 'db:read', resource: 'db', action: 'read', description: null };
      const get = vi.spyOn(apiClient, 'get').mockResolvedValue([item]);
      const del = vi.spyOn(apiClient, 'delete').mockResolvedValue({});
      const view = kind === 'roles' ? new RoleManagementTab() : new PermissionManagementTab();
      document.body.append(view);
      await settleView(view);
      const root = () => view.shadowRoot!;
      const openDeleteDialog = async () => {
        root().querySelector<HTMLButtonElement>('button.danger')!.click();
        await settleView(view);
      };
      const confirmDelete = async () => {
        const action = kind === 'roles' ? 'confirm-delete-role' : 'confirm-delete-permission';
        root().querySelector<HTMLButtonElement>(`button[data-action="${action}"]`)!.click();
        await settleView(view);
      };
      const cancelDelete = async () => {
        const dialog = root().querySelector('app-dialog')!;
        [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === '取消')!.click();
        await settleView(view);
      };
      return { get, del, root, openDeleteDialog, confirmDelete, cancelDelete };
    }

    it('keeps the row and actions after failure and allows a successful retry', async () => {
      const h = await setup();
      h.del.mockRejectedValueOnce(new Error('对象仍被引用'));
      await h.openDeleteDialog();
      await h.confirmDelete();
      expect(h.root().querySelector('tbody')?.textContent).toContain('测试对象');
      expect(h.root().querySelector<HTMLButtonElement>('button.danger')?.disabled).toBe(false);
      expect(h.root().querySelector('.error-msg')).toBeNull();
      expect(showToast).toHaveBeenCalledExactlyOnceWith('删除失败：对象仍被引用', 'error');
      expect(h.get).toHaveBeenCalledTimes(1);

      h.get.mockResolvedValueOnce([]);
      await h.openDeleteDialog();
      await h.confirmDelete();
      expect(h.del).toHaveBeenNthCalledWith(2, `/v1/rbac/${kind}/9`);
      expect(h.root().querySelector('app-empty-state')).not.toBeNull();
      expect(showToast).toHaveBeenCalledWith(expect.stringContaining('已删除'), 'success');
    });

    it('does not send a delete or display an error when confirmation is cancelled', async () => {
      const h = await setup();
      await h.openDeleteDialog();
      await h.cancelDelete();
      expect(h.del).not.toHaveBeenCalled();
      expect(showToast).not.toHaveBeenCalled();
      expect(h.root().querySelector('tbody')?.textContent).toContain('测试对象');
    });

    it('retains the page error for a failed initial load', async () => {
      vi.spyOn(apiClient, 'get').mockRejectedValueOnce(new Error('服务不可用'));
      const view = kind === 'roles' ? new RoleManagementTab() : new PermissionManagementTab();
      document.body.append(view);
      await settleView(view);
      expect(view.shadowRoot!.querySelector('.error-msg')?.textContent).toContain('加载失败：服务不可用');
      expect(view.shadowRoot!.querySelector('tbody')).toBeNull();
      expect(showToast).not.toHaveBeenCalled();
    });
  });
}
