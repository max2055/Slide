import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanupMounted, deferred, jsonResponse, mountLit } from '../../../testing/test-harness.ts';

const { authFetch, showToast } = vi.hoisted(() => ({ authFetch: vi.fn(), showToast: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));
vi.mock('../components/app-toast-container.js', () => ({ showToast }));
import './servers-page.js';

const server = { id: 391001, label: 'MAX391独占样本', os_type: 'unrecognized-os', host: '192.0.2.87', port: 3306, username: 'test' };
const settle = async (p: any) => { await p.updateComplete; await new Promise((r) => setTimeout(r, 0)); await p.updateComplete; };
const deletes = () => authFetch.mock.calls.filter(([, o]) => o?.method === 'DELETE');

async function mount() {
  const { el } = await mountLit<any>('servers-page');
  await settle(el); el._confirmDelete(server); await settle(el);
  return el;
}

beforeEach(() => {
  authFetch.mockReset(); showToast.mockReset();
  localStorage.setItem('permissions', JSON.stringify(['servers:view', 'servers:manage']));
  authFetch.mockResolvedValue(jsonResponse([]));
});
afterEach(() => { cleanupMounted(); localStorage.clear(); vi.restoreAllMocks(); });

it('MAX391: delayed duplicate events send one DELETE and cannot switch or close the target', async () => {
  const page = await mount(); authFetch.mockClear();
  const gate = deferred<unknown>();
  authFetch.mockImplementation((_u, o) => (o?.method === 'DELETE' ? gate.promise : Promise.resolve(jsonResponse([]))));
  const pending = page._handleDelete(); void page._handleDelete();
  expect(deletes()).toHaveLength(1);
  await settle(page);
  expect([page.shadowRoot.querySelector('app-dialog button.danger').disabled, page.shadowRoot.querySelector('app-dialog').closable]).toEqual([true, false]);
  page._confirmDelete({ ...server, id: 391002 }); page._closeDeleteDialog();
  expect([page._deletingServer.id, page._showDeleteDialog]).toEqual([server.id, true]);
  gate.resolve(jsonResponse([])); await pending; await settle(page);
  expect([page._showDeleteDialog, page._isDeleting]).toEqual([false, false]);
  expect(showToast).toHaveBeenCalledWith('服务器已删除', 'success');
  expect(authFetch.mock.calls.filter(([u, o]) => u === '/api/servers' && !o?.method)).toHaveLength(1);
  page._confirmDelete({ ...server, id: 391002 }); await settle(page);
  expect([page._deletingServer.id, page.shadowRoot.querySelector('app-dialog button.danger').disabled]).toEqual([391002, false]);
});

it.each(['http', 'network', 'invalid-json'])('MAX391: %s failure retains target, clears busy and retries only on explicit confirmation', async (failure) => {
  const page = await mount(); authFetch.mockClear();
  authFetch.mockImplementation(async (_u, o) => {
    if (o?.method !== 'DELETE') return jsonResponse([]);
    if (failure === 'network') throw new Error('网络中断');
    if (failure === 'invalid-json') return { ok: false, json: async () => { throw new Error('bad JSON'); } };
    return jsonResponse({ error: '服务器仍在使用' }, 500);
  });
  await page._handleDelete(); await settle(page);
  expect([page._showDeleteDialog, page._deletingServer.id, page._isDeleting, page.shadowRoot.querySelector('app-dialog button.danger').disabled]).toEqual([true, server.id, false, false]);
  expect(showToast.mock.calls[0][0]).toMatch(/^删除失败：/);
  expect(page.shadowRoot.querySelector('[role="alert"]').textContent).toContain('删除失败');
  expect(deletes()).toHaveLength(1);
  authFetch.mockResolvedValue(jsonResponse([]));
  await page._handleDelete(); await settle(page);
  expect([deletes().length, page._showDeleteDialog]).toEqual([2, false]);
  expect(showToast).toHaveBeenLastCalledWith('服务器已删除', 'success');
});

it('MAX391: cancellation before submission sends nothing and a later target has no old error', async () => {
  const page = await mount(); authFetch.mockClear();
  page._closeDeleteDialog(); await page._handleDelete(); expect(deletes()).toHaveLength(0);
  page._confirmDelete(server);
  authFetch.mockResolvedValue(jsonResponse({ error: '服务器仍在使用' }, 500));
  await page._handleDelete(); expect(page._deleteError).toContain('服务器仍在使用');
  page._closeDeleteDialog(); page._confirmDelete({ ...server, id: 391002 }); expect(page._deleteError).toBe('');
  authFetch.mockResolvedValue(jsonResponse([])); await page._handleDelete();
  expect(deletes().map(([u]) => u)).toEqual(['/api/servers/391001', '/api/servers/391002']);
});

it('MAX391: a late failure belongs to the locked target and a close event is vetoed before rerender', async () => {
  const page = await mount(); authFetch.mockClear();
  const gate = deferred<unknown>();
  authFetch.mockImplementation((_u, o) => (o?.method === 'DELETE' ? gate.promise : Promise.resolve(jsonResponse([]))));
  const pending = page._handleDelete();
  const event = new Event('app-dialog-close', { cancelable: true });
  page.shadowRoot.querySelector('app-dialog').dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  page._confirmDelete({ ...server, id: 391002 });
  gate.reject(new Error('结果未知')); await pending; await settle(page);
  expect([page._deletingServer.id, page._showDeleteDialog, page._isDeleting, deletes().length]).toEqual([server.id, true, false, 1]);
  expect(page._deleteError).toContain('刷新列表核对后再重试');
});
