import { describe, expect, it, vi } from 'vitest';
import { HertzBeatClient } from './client.js';

function makeJwt(expSeconds: number, marker: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ sub: marker, exp: expSeconds })).toString('base64url');
  return `${header}.${payload}.sig`;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('HertzBeatClient', () => {
  it('coalesces concurrent 401 refreshes via refreshIfMatches and retries once', async () => {
    const nowMs = 1_700_000_000_000;
    const first = makeJwt(Math.floor(nowMs / 1000) + 600, 'u1');
    const second = makeJwt(Math.floor(nowMs / 1000) + 1200, 'u2');
    let logins = 0;
    const seenAuth: string[] = [];

    const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/account/auth/form') {
        logins += 1;
        await new Promise((r) => setTimeout(r, 15));
        return jsonResponse({ code: 0, data: { token: logins === 1 ? first : second } });
      }
      const authHeader = new Headers(init?.headers).get('authorization') ?? '';
      seenAuth.push(authHeader);
      if (authHeader === `Bearer ${first}`) {
        return new Response('expired', { status: 401 });
      }
      return jsonResponse({ code: 0, data: { apps: [] } });
    });

    const cred = 'fixture-val-a';
    const client = new HertzBeatClient({
      origin: 'http://127.0.0.1:1157',
      auth: { mode: 'password', username: 'admin', password: cred },
      request: mockFetch,
      now: () => nowMs,
    });

    const [a, b, c] = await Promise.all([client.summary(), client.summary(), client.summary()]);
    expect(a).toEqual({ kind: 'found', data: { apps: [] } });
    expect(b).toEqual({ kind: 'found', data: { apps: [] } });
    expect(c).toEqual({ kind: 'found', data: { apps: [] } });
    expect(logins).toBe(2);
    expect(seenAuth.filter((h) => h === `Bearer ${second}`)).toHaveLength(3);
  });

  it('maps HTTP 200 code=3 and HTTP 404 to not_found, 5xx to upstream_unavailable, and 401 in bearer mode to auth_failed', async () => {
    const bearerVal = 'fixture-static-val';
    const responses = [
      jsonResponse({ code: 3, data: null, msg: 'Monitor not exist.' }),
      new Response('missing', { status: 404 }),
      new Response('oops', { status: 503 }),
      new Response('denied', { status: 401 }),
    ];
    let idx = 0;
    const mockFetch = vi.fn<typeof fetch>(async () => responses[idx++]);
    const client = new HertzBeatClient({
      origin: 'http://127.0.0.1:1157',
      auth: { mode: 'token', token: bearerVal },
      request: mockFetch,
    });

    expect(await client.getMonitor(1)).toEqual({ kind: 'not_found' });
    expect(await client.getMonitor(2)).toEqual({ kind: 'not_found' });
    expect(await client.getMonitor(3)).toEqual({ kind: 'upstream_unavailable', reason: 'HTTP_503' });
    expect(await client.getMonitor(4)).toEqual({ kind: 'auth_failed' });
  });

  it('resolves created monitor ID via owner_key lookup when POST /api/monitor returns data: null', async () => {
    const owner = '11111111-2222-3333-4444-555555555555';
    const expectedName = `slide-db-orders-${owner.slice(0, 12)}`;
    const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/monitor' && init?.method === 'POST') {
        return jsonResponse({ code: 0, data: null });
      }
      if (url.pathname === '/api/monitors' && url.searchParams.get('app') === 'mysql') {
        return jsonResponse({
          code: 0,
          data: {
            last: true,
            content: [
              { id: 88, app: 'mysql', name: 'other', labels: { slide_owner: 'other' } },
              { id: 99, app: 'mysql', name: expectedName, labels: { slide_owner: owner } },
            ],
          },
        });
      }
      return new Response('unexpected', { status: 500 });
    });

    const client = new HertzBeatClient({
      origin: 'http://127.0.0.1:1157',
      auth: { mode: 'token', token: 'fixture-val' },
      request: mockFetch,
    });

    const res = await client.createMonitor('mysql', { monitor: { app: 'mysql', name: expectedName }, params: [] }, owner, expectedName);
    expect(res).toEqual({ kind: 'found', data: 99 });

    // Renamed monitor or missing name still matches uniquely by slide_owner label (P1-9).
    const renamed = await client.findMonitorByOwnerKey('mysql', owner, 'totally-different-name');
    expect(renamed).toMatchObject({ kind: 'found', data: { id: 99 } });
  });

  it('passes query param ids on DELETE /api/monitors in chunks of 50 with no JSON body', async () => {
    const calls: Array<{ method: string | undefined; ids: string | null; body: unknown }> = [];
    const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      calls.push({ method: init?.method, ids: url.searchParams.get('ids'), body: init?.body });
      return jsonResponse({ code: 0, data: null });
    });
    const client = new HertzBeatClient({
      origin: 'http://127.0.0.1:1157',
      auth: { mode: 'token', token: 'fixture-val' },
      request: mockFetch,
    });
    const ids = Array.from({ length: 52 }, (_, i) => i + 1);
    const res = await client.deleteMonitors([...ids, 1, 2]);
    expect(res).toEqual({ kind: 'found', data: true });
    expect(calls).toHaveLength(2);
    expect(calls[0].method).toBe('DELETE');
    expect(calls[0].body).toBeUndefined();
    expect(calls[0].ids?.split(',')).toHaveLength(50);
    expect(calls[1].ids).toBe('51,52');
  });

  it('does not abort shared login when a single caller cancels before login completes', async () => {
    const nowMs = 1_700_000_000_000;
    const jwt = makeJwt(Math.floor(nowMs / 1000) + 600, 'u1');
    let loginCount = 0;
    const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/account/auth/form') {
        loginCount += 1;
        expect(init?.signal).toBeDefined();
        await new Promise((r) => setTimeout(r, 25));
        expect(init?.signal?.aborted).toBe(false);
        return jsonResponse({ code: 0, data: { token: jwt } });
      }
      if (init?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      return jsonResponse({ code: 0, data: { apps: [] } });
    });
    const loginVal = 'fixture-login-val';
    const client = new HertzBeatClient({
      origin: 'http://127.0.0.1:1157',
      auth: { mode: 'password', username: 'admin', password: loginVal },
      request: mockFetch,
      now: () => nowMs,
    });
    const ac = new AbortController();
    const p1 = client.summary(ac.signal);
    const p2 = client.summary();
    ac.abort();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.kind).toBe('upstream_unavailable');
    expect(r2).toEqual({ kind: 'found', data: { apps: [] } });
    expect(loginCount).toBe(1);
  });

  it('uses a longer default write timeout for createMonitor/updateMonitor while honoring explicit timeoutMs', async () => {
    const spy = vi.spyOn(AbortSignal, 'timeout');
    try {
      const mockFetch = vi.fn<typeof fetch>(async () => jsonResponse({ code: 0, data: 42 }));
      const defaultClient = new HertzBeatClient({
        origin: 'http://127.0.0.1:1157',
        auth: { mode: 'token', token: 'tok' },
        request: mockFetch,
      });
      await defaultClient.createMonitor('huawei_switch', { monitor: {} }, 'owner-1');
      await defaultClient.updateMonitor({ monitor: { id: 42 } });
      await defaultClient.getMonitor(42);
      expect(spy.mock.calls.map((c) => c[0])).toEqual([25_000, 25_000, 8_500]);

      spy.mockClear();
      const customClient = new HertzBeatClient({
        origin: 'http://127.0.0.1:1157',
        auth: { mode: 'token', token: 'tok' },
        request: mockFetch,
        timeoutMs: 1_234,
      });
      await customClient.createMonitor('huawei_switch', { monitor: {} }, 'owner-2');
      expect(spy.mock.calls.map((c) => c[0])).toEqual([1_234]);
    } finally {
      spy.mockRestore();
    }
  });

  it('detects and caches positive slide-sso.html bridge checks and issues isolated password-mode SSO sessions', async () => {
    let nowMs = 1_000;
    let bridgeCalls = 0;
    let bridgeReady = false;
    let loginCount = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = input instanceof URL ? input.pathname : String(input);
      if (url.endsWith('/slide-sso.html')) {
        bridgeCalls += 1;
        return bridgeReady
          ? new Response('<!doctype html>\n<!-- slide-hb-sso -->\n', { status: 200, headers: { 'content-type': 'text/html' } })
          : new Response('Not Found', { status: 404 });
      }
      if (url.endsWith('/api/account/auth/form')) {
        loginCount += 1;
        return new Response(JSON.stringify({
          code: 0,
          data: { token: `jwt-${loginCount}`, refreshToken: `ref-${loginCount}`, role: '["admin"]' },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.endsWith('/api/monitors/42')) {
        return new Response(JSON.stringify({ code: 0, data: { monitor: { id: 42 }, params: [] } }), { status: 200 });
      }
      throw new Error(`unexpected url: ${url}`);
    };

    const client = new HertzBeatClient({
      origin: 'http://127.0.0.1:1157',
      auth: { mode: 'password', username: 'admin', password: 'pw' },
      request: mockFetch,
      now: () => nowMs,
    });
    expect(client.authMode).toBe('password');
    expect(await client.hasSsoBridge()).toBe(false);
    bridgeReady = true;
    // Negative result is not cached so dropping the file works immediately.
    expect(await client.hasSsoBridge()).toBe(true);
    expect(await client.hasSsoBridge()).toBe(true);
    expect(bridgeCalls).toBe(2);
    nowMs += 61_000;
    expect(await client.hasSsoBridge()).toBe(true);
    expect(bridgeCalls).toBe(3);

    // Populate backend cachedToken first (jwt-1), then mint an SSO session (jwt-2).
    await client.getMonitor(42);
    const sso = await client.createSsoSession();
    expect(sso).toEqual({
      kind: 'found',
      data: {
        token: 'jwt-2',
        refreshToken: 'ref-2',
        user: { name: 'admin', avatar: './assets/img/avatar.svg', email: 'administrator', role: '["admin"]' },
      },
    });
    expect((client as unknown as { cachedToken: string | null }).cachedToken).toBe('jwt-1');

    const tokenClient = new HertzBeatClient({
      origin: 'http://127.0.0.1:1157',
      auth: { mode: 'token', token: 'static-tok' },
      request: mockFetch,
    });
    expect(tokenClient.authMode).toBe('token');
    expect(await tokenClient.createSsoSession()).toEqual({ kind: 'not_found' });
  });
});
