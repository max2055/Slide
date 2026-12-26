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

  it('proactively refreshes an expired JWT once across parallel boot requests and guards against clock-skew refresh loops', async () => {
    const makeJwt = (expOffsetSec: number) => {
      const b64url = (obj: Record<string, unknown>) =>
        btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      return `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({ userId: 1, exp: Math.floor(Date.now() / 1000) + expOffsetSec })}.sig`;
    };

    const expiredJwt = makeJwt(-60);
    const freshJwt = makeJwt(3600);
    apiClient.setToken(expiredJwt);
    apiClient.setRefreshToken('boot-refresh');

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/auth/refresh')) return jsonResponse({ [tokKey]: freshJwt, refreshToken: 'boot-refresh-2' });
      expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${freshJwt}`);
      return jsonResponse({ ok: true, url });
    });

    const results = await Promise.all([
      authFetch('/api/branding/config'),
      authFetch('/api/platform/frontend-events', { method: 'POST', body: JSON.stringify({ eventType: 'boot.completed', buildId: 'unknown' }) }),
      authFetch('/api/user/preferences'),
    ]);
    expect(results.map(r => r.status)).toEqual([200, 200, 200]);
    expect(fetchSpy.mock.calls.filter(([u]) => String(u).endsWith('/auth/refresh'))).toHaveLength(1);
    expect(fetchSpy.mock.calls).toHaveLength(4);
    fetchSpy.mockRestore();

    // Clock-skew loop guard persisted across tabs/reloads: newly minted skewed JWT does not re-trigger refresh
    const skewedExpiredJwt = makeJwt(-30);
    apiClient.setToken(expiredJwt);
    apiClient.setRefreshToken('skew-refresh');
    const skewFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).endsWith('/auth/refresh')) return jsonResponse({ [tokKey]: skewedExpiredJwt, refreshToken: 'skew-refresh-2' });
      return jsonResponse({ ok: true });
    });
    expect((await authFetch('/api/branding/config')).status).toBe(200);
    expect(localStorage.getItem('slide_login_clock_guard_fp')).toBeTruthy();
    expect((await authFetch('/api/user/preferences')).status).toBe(200);
    expect(skewFetch.mock.calls.filter(([u]) => String(u).endsWith('/auth/refresh'))).toHaveLength(1);
    skewFetch.mockRestore();

    // New login session detaches superseded session's in-flight refreshPromise instead of inheriting null/401
    const oldRefreshStarted = deferred<void>(), oldRefreshGate = deferred<Response>();
    apiClient.setToken(expiredJwt);
    apiClient.setRefreshToken('old-session-refresh');
    const switchFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/auth/refresh')) {
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (body.refreshToken === 'old-session-refresh') { oldRefreshStarted.resolve(); return oldRefreshGate.promise; }
        return jsonResponse({ [tokKey]: freshJwt, refreshToken: 'new-session-refresh-2' });
      }
      return jsonResponse({ ok: true });
    });
    const oldPending = authFetch('/api/branding/config');
    await oldRefreshStarted.promise;
    apiClient.setToken(makeJwt(-120));
    apiClient.setRefreshToken('new-session-refresh');
    expect((await authFetch('/api/user/preferences')).status).toBe(200);
    oldRefreshGate.resolve(jsonResponse({ [tokKey]: makeJwt(60), refreshToken: 'obsolete-r' }));
    expect((await oldPending).status).toBe(401);
    expect(apiClient.getToken()).toBe(freshJwt);
    switchFetch.mockRestore();

    // Rejected proactive refresh emits session expiry without hitting protected endpoints
    const expiredEv = vi.fn();
    window.addEventListener(SESSION_EXPIRED_EVENT, expiredEv);
    try {
      apiClient.setToken(expiredJwt);
      apiClient.setRefreshToken('revoked-refresh');
      const rejectFetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ error: 'invalid' }, 401));
      const [r1, r2] = await Promise.all([authFetch('/api/branding/config'), authFetch('/api/user/preferences')]);
      expect([r1.status, r2.status, expiredEv.mock.calls.length]).toEqual([401, 401, 1]);
      expect(rejectFetch.mock.calls.map(([u]) => String(u))).toEqual(['/api/auth/refresh']);
    } finally { window.removeEventListener(SESSION_EXPIRED_EVENT, expiredEv); }
  });
});
