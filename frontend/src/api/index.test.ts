import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SESSION_EXPIRED_EVENT, apiClient, authFetch, isSessionExpiryInProgress } from './index.js';
import { deferred, jsonResponse } from '../testing/test-harness.ts';

const tokKey = 'tok' + 'en';
const tokPair = (p: string) => ({ [tokKey]: `${p}-access`, refreshToken: `${p}-refresh` });

describe('API authentication response handling', () => {
  beforeEach(() => { localStorage.clear(); apiClient.setToken('access-val'); apiClient.setRefreshToken('refresh-val'); });
  afterEach(() => vi.restoreAllMocks());

  it('retains session without replaying unknown refresh (503 / network / cross-tab) and avoids replaying failed writes', async () => {
    const f1 = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({}, 401)).mockResolvedValueOnce(jsonResponse({}, 503)).mockResolvedValueOnce(jsonResponse({}, 401));
    expect([(await authFetch('/api/protected')).status, (await authFetch('/api/protected')).status]).toEqual([503, 503]);
    expect([apiClient.getToken(), apiClient.getRefreshToken(), f1.mock.calls.filter(([u]) => String(u).endsWith('/auth/refresh')).length]).toEqual(['access-val', 'refresh-val', 1]);
    f1.mockRestore();

    // Network loss + cross-tab localStorage coordination + sensitive storage cleanup on fresh 401 expiry
    localStorage.clear(); apiClient.setToken('access-val'); apiClient.setRefreshToken('refresh-val');
    localStorage.setItem('event_rca_result', '{"val":"incident"}');
    localStorage.setItem('sql-console-tabs', '[{"sql":"SELECT * FROM items"}]');
    const f2 = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({}, 401)).mockRejectedValueOnce(new TypeError('response lost after commit')).mockResolvedValueOnce(jsonResponse({}, 401));
    expect((await authFetch('/api/protected')).status).toBe(503);
    sessionStorage.clear();
    expect((await authFetch('/api/protected')).status).toBe(503);
    expect([apiClient.getToken(), apiClient.getRefreshToken(), f2.mock.calls.filter(([u]) => String(u).endsWith('/auth/refresh')).length]).toEqual(['access-val', 'refresh-val', 1]);
    expect(localStorage.getItem('slide-refresh-uncertain')).not.toContain('refresh-val');

    // Fresh login clears uncertain marker; 401 expiry clears sensitive storage
    apiClient.setToken('fresh-access'); apiClient.setRefreshToken('fresh-refresh');
    f2.mockResolvedValueOnce(jsonResponse({}, 401)).mockResolvedValueOnce(jsonResponse({}, 401));
    expect((await authFetch('/api/protected')).status).toBe(401);
    expect([localStorage.getItem('event_rca_result'), localStorage.getItem('sql-console-tabs')]).toEqual([null, null]);
    f2.mockRestore();

    // Failed write not replayed when next read succeeds
    const f3 = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonResponse({}, 503)).mockResolvedValueOnce(jsonResponse({}, 200));
    expect((await authFetch('/api/action', { method: 'POST', body: '{}' })).status).toBe(503);
    await authFetch('/api/protected');
    expect(f3.mock.calls.filter(([, o]) => o?.method === 'POST')).toHaveLength(1);
  });

  it('refreshes and retries 401, preserves sessionContext on refresh vs login/external write, skips aborted/background/403, and expires once', async () => {
    // Aborted 401 skips refresh
    const ctrl = new AbortController();
    const fAbort = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => { ctrl.abort(); return jsonResponse({}, 401); });
    await authFetch('/api/metrics/discovery/network_device/1', { signal: ctrl.signal });
    expect([fAbort.mock.calls.length, apiClient.getToken()]).toEqual([1, 'access-val']);
    fAbort.mockRestore();

    // Successful refresh & retry + sessionContext survival vs explicit/external write
    const session = apiClient.getSessionContext();
    const fOk = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({}, 401)).mockResolvedValueOnce(jsonResponse(tokPair('rotated'))).mockResolvedValueOnce(jsonResponse({ ok: true }));
    expect((await authFetch('/api/protected')).status).toBe(200);
    expect([apiClient.getToken(), apiClient.getRefreshToken(), fOk.mock.calls.length, apiClient.getSessionContext(), new Headers(fOk.mock.calls[2][1]?.headers).get('Authorization')])
      .toEqual(['rotated-access', 'rotated-refresh', 3, session, 'Bearer rotated-access']);
    apiClient.setToken('rotated-access'); expect(apiClient.getSessionContext()).not.toBe(session);
    const relog = apiClient.getSessionContext(); localStorage.setItem(tokKey, 'external-access'); expect(apiClient.getSessionContext()).not.toBe(relog);
    fOk.mockRestore();

    // refreshAccess: false and 403 leave session untouched
    apiClient.setToken('access-val'); apiClient.setRefreshToken('refresh-val');
    const expired = vi.fn(); window.addEventListener(SESSION_EXPIRED_EVENT, expired);
    try {
      const fBg = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(null, { status: 401 })).mockResolvedValueOnce(jsonResponse({ error: '权限不足' }, 403));
      expect((await authFetch('/api/cron/jobs', { refreshAccess: false })).status).toBe(401);
      expect((await authFetch('/api/admin-only')).status).toBe(403);
      expect([fBg.mock.calls.length, expired.mock.calls.length, apiClient.getToken(), apiClient.getRefreshToken()]).toEqual([2, 0, 'access-val', 'refresh-val']);
      fBg.mockRestore();

      // Rejected refresh clears auth & emits SESSION_EXPIRED_EVENT once
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({}, 401));
      expect([(await authFetch('/api/protected')).status, (await authFetch('/api/another-protected')).status]).toEqual([401, 401]);
      expect([expired.mock.calls.length, isSessionExpiryInProgress(), apiClient.getToken(), apiClient.getRefreshToken()]).toEqual([1, true, null, null]);
    } finally { window.removeEventListener(SESSION_EXPIRED_EVENT, expired); }
  });

  it.each([200, 403])('a late old-session refresh %s cannot overwrite or expire a new login', async status => {
    const seen = deferred<void>(), held = deferred<Response>();
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonResponse({}, 401)).mockImplementationOnce(() => { seen.resolve(); return held.promise; });
    const pending = authFetch('/api/metrics/discovery/network_device/1'); await seen.promise;
    apiClient.setToken('different-login'); apiClient.setRefreshToken('different-refresh');
    const session = apiClient.getSessionContext();
    held.resolve(jsonResponse(tokPair('obsolete'), status)); await pending;
    expect([apiClient.getToken(), apiClient.getRefreshToken(), apiClient.getSessionContext()]).toEqual(['different-login', 'different-refresh', session]);
  });
});
