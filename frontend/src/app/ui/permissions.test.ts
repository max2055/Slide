import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient, notifySessionExpired, SESSION_EXPIRED_EVENT } from '../../api/index.ts';
import { cleanupMounted, deferred, jsonResponse, renderTpl } from '../../testing/test-harness.ts';
import { loadPermissions, readCachedPermissions, renderPermissionsError, type PermissionsState } from './permissions.ts';

describe('permission loading and recovery', () => {
  beforeEach(() => { localStorage.clear(); apiClient.setToken('test-token'); });
  afterEach(() => { cleanupMounted(); vi.restoreAllMocks(); });

  it.each([{ permissions: [] }, { permissions: ['servers:view', 'users:manage'] }])('caches validated permissions $permissions and updates the view', async ({ permissions }) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(permissions));
    const listener = vi.fn(); window.addEventListener('slide-permissions-loaded', listener);
    try {
      const state: PermissionsState = {};
      await loadPermissions(state);
      expect(JSON.parse(localStorage.getItem('permissions')!)).toEqual(permissions);
      expect([state.userPermissions, listener.mock.calls.length, state.permissionsError]).toEqual([new Set(permissions), 1, null]);
    } finally { window.removeEventListener('slide-permissions-loaded', listener); }
  });

  it.each(['{}', 'null', '"users:manage"', '[42]', '{'])('discards corrupt cache %s', (raw) => {
    localStorage.setItem('permissions', raw);
    expect([readCachedPermissions(), localStorage.getItem('permissions')]).toEqual([null, null]);
  });

  it('preserves a valid empty cache', () => {
    localStorage.setItem('permissions', '[]');
    expect([readCachedPermissions(), localStorage.getItem('permissions')]).toEqual([new Set(), '[]']);
  });

  it('recovers through the visible button, deduplicates clicks and removes the error', async () => {
    const gate = deferred<Response>();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('network failure')).mockImplementationOnce(() => gate.promise);
    const state: PermissionsState = {};
    await loadPermissions(state);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const container = renderTpl(renderPermissionsError(state));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('权限加载失败');
    container.querySelector('button')!.click(); container.querySelector('button')!.click();
    renderTpl(renderPermissionsError(state), container);
    expect([container.querySelector('button')!.disabled, fetchSpy.mock.calls.length]).toEqual([true, 2]);
    gate.resolve(jsonResponse(['servers:view']));
    await vi.waitFor(() => expect(state.permissionsLoading).toBe(false));
    expect([state.userPermissions?.has('servers:view'), localStorage.getItem('permissions')]).toEqual([true, '["servers:view"]']);
    renderTpl(renderPermissionsError(state), container);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('keeps existing 401 session expiry handling and ignores late responses after logout', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonResponse({}, 401));
    const expired = vi.fn(); window.addEventListener(SESSION_EXPIRED_EVENT, expired);
    try {
      const state: PermissionsState = {};
      await loadPermissions(state);
      expect([expired.mock.calls.length, localStorage.getItem('token'), localStorage.getItem('permissions'), state.permissionsError]).toEqual([1, null, null, undefined]);
    } finally { window.removeEventListener(SESSION_EXPIRED_EVENT, expired); }

    const gate = deferred<Response>();
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(() => gate.promise);
    const state: PermissionsState = {};
    const pending = loadPermissions(state);
    notifySessionExpired();
    gate.resolve(jsonResponse(['users:manage']));
    await pending;
    expect([localStorage.getItem('permissions'), state.userPermissions]).toEqual([null, undefined]);
  });
});
