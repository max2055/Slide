import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { APP_DEFINE_MAX_BYTES, HertzBeatClient, isSafeHertzBeatAppName } from './client.js';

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
    let bridgeState: 'missing' | 'wrong-type' | 'oversized' | 'ready' = 'missing';
    let loginCount = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = input instanceof URL ? input.pathname : String(input);
      if (url.endsWith('/slide-sso.html')) {
        bridgeCalls += 1;
        if (bridgeState === 'missing') return new Response('Not Found', { status: 404 });
        if (bridgeState === 'wrong-type') {
          return new Response('<!-- slide-hb-sso -->', { status: 200, headers: { 'content-type': 'application/json; note="text/html"' } });
        }
        if (bridgeState === 'oversized') {
          return new Response(`<!-- slide-hb-sso -->${'a'.repeat(70_000)}`, { status: 200, headers: { 'content-type': 'text/html' } });
        }
        return new Response('<!doctype html>\n<!-- slide-hb-sso -->\n', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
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
    bridgeState = 'wrong-type';
    expect(await client.hasSsoBridge()).toBe(false);
    bridgeState = 'oversized';
    expect(await client.hasSsoBridge()).toBe(false);
    bridgeState = 'ready';
    // Negative results are not cached so dropping the valid HTML file works immediately.
    expect(await client.hasSsoBridge()).toBe(true);
    expect(await client.hasSsoBridge()).toBe(true);
    expect(bridgeCalls).toBe(4);
    nowMs += 61_000;
    expect(await client.hasSsoBridge()).toBe(true);
    expect(bridgeCalls).toBe(5);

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

  it('validates slide-sso.html next redirect target and allowlists localStorage.user', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const html = readFileSync(resolve(here, '../../../../../deploy/hertzbeat/slide-sso.html'), 'utf8');
    expect(html).toContain('<meta name="referrer" content="no-referrer">');
    const match = html.match(/<script>([\s\S]*?)<\/script>/);
    expect(match).not.toBeNull();
    const script = match![1];

    const runBridge = (rawNext: string | null, hash: string, seedStorage: Record<string, string> = {}) => {
      const storage = new Map(Object.entries(seedStorage));
      const events: string[] = [];
      let redirectedTo: string | null = null;
      let replacedUrl: string | null = null;
      const search = rawNext === null ? '' : `?next=${encodeURIComponent(rawNext)}`;
      const location = {
        origin: 'http://localhost:1157',
        pathname: '/slide-sso.html',
        search,
        hash,
        replace: (url: string) => {
          events.push('location.replace');
          redirectedTo = url;
        },
      };
      const history = {
        replaceState: (_s: unknown, _t: string, url: string) => {
          events.push('history.replaceState');
          replacedUrl = url;
          location.hash = '';
        },
      };
      const localStorage = {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => { storage.set(k, String(v)); },
        removeItem: (k: string) => { storage.delete(k); },
      };
      vm.runInNewContext(script, { location, history, localStorage, URL, URLSearchParams });
      return { redirectedTo, replacedUrl, storage, events };
    };

    for (const badNext of [
      null,
      '/\t/evil.example',
      '/\t\\evil.example',
      '//evil.example',
      '///evil.example',
      '/\\evil.example',
      'javascript:alert(1)',
      'https://evil.example/x',
      '/slide-sso.html',
      '/./slide-sso.html',
      '/slide-sso.html?next=/',
      '/monitors/\u00001',
    ]) {
      expect(runBridge(badNext, '').redirectedTo, `rawNext=${JSON.stringify(badNext)}`).toBe('/');
    }

    expect(runBridge('/monitors', '').redirectedTo).toBe('/monitors');
    expect(runBridge('/monitors/202', '').redirectedTo).toBe('/monitors/202');
    expect(runBridge('/monitors/202?tab=1#top', '').redirectedTo).toBe('/monitors/202?tab=1#top');

    // Allowlists user keys, rejects unsafe avatar, and scrubs hash before redirect.
    const unsafeUser = JSON.stringify({
      name: 'admin',
      avatar: 'javascript:alert(1)',
      email: 'ops@example.com',
      role: '["admin"]',
      isAdmin: true,
      extra: 'drop-me',
    });
    const res1 = runBridge('/monitors/42', `#t=tok1&r=ref1&u=${encodeURIComponent(unsafeUser)}`);
    expect(res1.events).toEqual(['history.replaceState', 'location.replace']);
    expect(res1.replacedUrl).toBe('/slide-sso.html?next=%2Fmonitors%2F42');
    expect(res1.storage.get('Authorization')).toBe('tok1');
    expect(res1.storage.get('refresh-token')).toBe('ref1');
    expect(JSON.parse(res1.storage.get('user')!)).toEqual({
      name: 'admin',
      avatar: './assets/img/avatar.svg',
      email: 'ops@example.com',
      role: '["admin"]',
    });

    // Preserves safe relative avatar and string-filtered array role; rejects dot-dot avatar.
    const safeUser = JSON.stringify({ name: 'u', avatar: './assets/img/custom.svg', role: ['viewer', 123, null] });
    expect(JSON.parse(runBridge('/', `#t=tok2&u=${encodeURIComponent(safeUser)}`).storage.get('user')!)).toEqual({
      name: 'u',
      avatar: './assets/img/custom.svg',
      email: '',
      role: ['viewer'],
    });
    const traversalUser = JSON.stringify({ name: 'u', avatar: './../secret.svg', role: { nested: true } });
    expect(JSON.parse(runBridge('/', `#t=tok3&u=${encodeURIComponent(traversalUser)}`).storage.get('user')!)).toEqual({
      name: 'u',
      avatar: './assets/img/avatar.svg',
      email: '',
      role: null,
    });

    // Removes stale user and refresh-token when omitted or invalid JSON.
    const resNoUser = runBridge('/', '#t=tok4', { user: '{"name":"stale"}', 'refresh-token': 'old-ref' });
    expect(resNoUser.storage.get('Authorization')).toBe('tok4');
    expect(resNoUser.storage.has('user')).toBe(false);
    expect(resNoUser.storage.has('refresh-token')).toBe(false);

    const resBadJson = runBridge('/', '#t=tok5&u=%7Bbad', { user: '{"name":"stale"}' });
    expect(resBadJson.storage.get('Authorization')).toBe('tok5');
    expect(resBadJson.storage.has('user')).toBe(false);
  });

  it('validates getAppDefine app identifiers, sends Accept-Language zh-CN with redirect error, and bounds response size', async () => {
    const calls: Array<{ url: string; acceptLanguage: string | null; redirect: string | undefined }> = [];
    const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({ url, acceptLanguage: headers.get('accept-language'), redirect: init?.redirect });
      if (url.endsWith('/api/apps/oversized/define')) {
        return new Response(
          JSON.stringify({ code: 0, data: { app: 'oversized', pad: 'x'.repeat(APP_DEFINE_MAX_BYTES + 128) } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      const app = url.split('/')[5];
      return jsonResponse({ code: 0, data: { app, metrics: [] } });
    });

    const client = new HertzBeatClient({
      origin: 'http://127.0.0.1:1157',
      auth: { mode: 'token', token: 'fixture-val' },
      request: mockFetch,
    });

    for (const badApp of ['', '.', '..', '../monitor', 'mysql/../secret', 'a/b', 'a\\b', 'MySQL', 'a%2fb', 'a?x=1', 'a#x', '-mysql', '.mysql', 'a..b', 'a'.repeat(65)]) {
      expect(isSafeHertzBeatAppName(badApp), `badApp=${badApp}`).toBe(false);
      expect(await client.getAppDefine(badApp)).toEqual({ kind: 'upstream_unavailable', reason: 'INVALID_APP_NAME' });
    }
    expect(mockFetch).not.toHaveBeenCalled();

    // Non-Tier-1 safe identifiers are accepted at the client layer for Tier 2 (#1196) reuse.
    const tier1 = await client.getAppDefine('huawei_switch');
    const tier2 = await client.getAppDefine('spring-boot.v3');
    expect(tier1).toEqual({ kind: 'found', data: { app: 'huawei_switch', metrics: [] } });
    expect(tier2).toEqual({ kind: 'found', data: { app: 'spring-boot.v3', metrics: [] } });
    expect(calls[0]).toEqual({
      url: 'http://127.0.0.1:1157/api/apps/huawei_switch/define',
      acceptLanguage: 'zh-CN',
      redirect: 'error',
    });
    expect(calls[1].url).toBe('http://127.0.0.1:1157/api/apps/spring-boot.v3/define');

    // Oversized define responses are rejected without parsing.
    expect(await client.getAppDefine('oversized')).toEqual({ kind: 'upstream_unavailable', reason: 'BODY_UNREADABLE' });
  });

  it('fetches single pages via listMonitorsPage without forwarding search and normalizes pagination metadata', async () => {
    const seenUrls: string[] = [];
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      seenUrls.push(url.toString());
      if (url.searchParams.get('app') === 'redis') {
        return jsonResponse({
          code: 0,
          data: {
            content: [{ id: 101, app: 'redis', name: 'cache-1', status: 1 }],
            totalElements: 12,
            totalPages: 2,
            number: 0,
            size: 10,
            last: false,
          },
        });
      }
      return jsonResponse({
        code: 0,
        data: [{ id: 202, app: 'website', name: 'portal', status: 1 }],
      });
    });

    const client = new HertzBeatClient({
      origin: 'http://127.0.0.1:1157',
      auth: { mode: 'token', token: 'fixture-val' },
      request: mockFetch,
    });

    const pageRes = await client.listMonitorsPage({ app: 'redis', status: 1, pageIndex: 0, pageSize: 10 });
    expect(pageRes).toEqual({
      kind: 'found',
      data: {
        content: [{ id: 101, app: 'redis', name: 'cache-1', status: 1 }],
        totalElements: 12,
        totalPages: 2,
        number: 0,
        size: 10,
        last: false,
      },
    });
    expect(seenUrls[0]).toContain('app=redis');
    expect(seenUrls[0]).toContain('status=1');
    expect(seenUrls[0]).toContain('pageIndex=0');
    expect(seenUrls[0]).toContain('pageSize=10');
    expect(seenUrls[0]).not.toContain('search=');

    const arrayRes = await client.listMonitorsPage({ pageIndex: 0, pageSize: 20 });
    expect(arrayRes).toEqual({
      kind: 'found',
      data: {
        content: [{ id: 202, app: 'website', name: 'portal', status: 1 }],
        totalElements: 1,
        totalPages: 1,
        number: 0,
        size: 20,
        last: true,
      },
    });
  });

  it('defaults to undici pinned fetch when no custom request is injected, blocks rebinding, and closes cleanly (#1237)', async () => {
    let hits = 0;
    const server = http.createServer((req, res) => {
      hits += 1;
      if (req.url === '/slide-sso.html') {
        res.writeHead(200, { 'content-type': 'text/html', connection: 'close' });
        res.end('<!doctype html><!-- slide-hb-sso -->');
        return;
      }
      if (req.url === '/api/account/auth/form') {
        res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
        res.end(JSON.stringify({ code: 0, data: { token: 'jwt-live', role: '["admin"]' } }));
        return;
      }
      if (req.url === '/api/summary') {
        res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
        res.end(JSON.stringify({ code: 0, data: { apps: [{ app: 'mysql', size: 1 }] } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;

    let allowConnect = true;
    const secretPw = 'client-secret-pw-1237';
    const client = new HertzBeatClient({
      origin: `http://hb.internal:${port}`,
      auth: { mode: 'password', username: 'admin', password: secretPw },
      pinnedFetchOptions: {
        selfPorts: [3000, 28888],
        lookup: async () => (allowConnect ? [{ address: '127.0.0.1' }] : [{ address: '169.254.169.254' }]),
      },
    });

    try {
      expect(await client.hasSsoBridge()).toBe(true);
      expect(await client.summary()).toEqual({ kind: 'found', data: { apps: [{ app: 'mysql', size: 1 }] } });
      expect(hits).toBe(3);

      // Simulate DNS rebinding to cloud metadata IP on subsequent connections.
      allowConnect = false;
      const blockedSummary = await client.summary();
      expect(blockedSummary).toEqual({ kind: 'upstream_unavailable', reason: 'HERTZBEAT_ORIGIN_DENIED' });
      const blockedSso = await client.createSsoSession();
      expect(blockedSso).toEqual({ kind: 'upstream_unavailable', reason: 'HERTZBEAT_ORIGIN_DENIED' });
      expect(JSON.stringify({ blockedSummary, blockedSso })).not.toContain(secretPw);
      expect(hits).toBe(3);
    } finally {
      await client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('normalizes empty HertzBeat /api/summary { apps: null } to [] and rejects invalid summary payloads (#1276)', async () => {
    const payloads = [
      { code: 0, data: { apps: null } },
      { code: 0, data: null },
      { code: 0, data: {} },
      { code: 0, data: [] },
      { code: 0, data: { apps: 'invalid' } },
      { code: 0, data: { apps: 42 } },
      { code: 0, data: { apps: {} } },
    ];
    let idx = 0;
    const mockFetch = vi.fn<typeof fetch>(async () => jsonResponse(payloads[idx++]));
    const client = new HertzBeatClient({
      origin: 'http://127.0.0.1:1157',
      auth: { mode: 'token', token: 'fixture-empty-tok' },
      request: mockFetch,
    });

    expect(await client.summary()).toEqual({ kind: 'found', data: { apps: [] } });
    for (let i = 1; i < payloads.length; i += 1) {
      expect(await client.summary()).toEqual({ kind: 'upstream_unavailable', reason: 'SUMMARY_INVALID' });
    }
  });
});
