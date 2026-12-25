import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { startHertzBeatStub } from '../../../tests/helpers/index.js';
import { APP_DEFINE_MAX_BYTES, HertzBeatClient, isSafeHertzBeatAppName } from './client.js';

const makeJwt = (expSeconds: number, marker: string) =>
  `${Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')}.${Buffer.from(JSON.stringify({ sub: marker, exp: expSeconds })).toString('base64url')}.sig`;
const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const okData = (data: unknown) => jsonRes({ code: 0, data });
const mkTokClient = (request: typeof fetch, extra: Partial<ConstructorParameters<typeof HertzBeatClient>[0]> = {}) =>
  new HertzBeatClient({ origin: 'http://127.0.0.1:1157', auth: { mode: 'token', token: 'fixture-val' }, request, ...extra });

describe('HertzBeatClient', () => {
  it('coalesces concurrent 401 refreshes via refreshIfMatches and retries once', async () => {
    const nowMs = 1_700_000_000_000;
    const [first, second] = [makeJwt(Math.floor(nowMs / 1000) + 600, 'u1'), makeJwt(Math.floor(nowMs / 1000) + 1200, 'u2')];
    let logins = 0;
    const seenAuth: string[] = [];
    const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
      if (new URL(String(input)).pathname === '/api/account/auth/form') {
        logins += 1;
        await new Promise((r) => setTimeout(r, 15));
        return okData({ token: logins === 1 ? first : second });
      }
      const authHdr = new Headers(init?.headers).get('authorization') ?? '';
      seenAuth.push(authHdr);
      return authHdr === `Bearer ${first}` ? new Response('expired', { status: 401 }) : okData({ apps: [] });
    });

    const cred = 'fixture-val-a';
    const client = new HertzBeatClient({ origin: 'http://127.0.0.1:1157', auth: { mode: 'password', username: 'admin', password: cred }, request: mockFetch, now: () => nowMs });
    const [a, b, c] = await Promise.all([client.summary(), client.summary(), client.summary()]);
    expect([a, b, c]).toEqual([{ kind: 'found', data: { apps: [] } }, { kind: 'found', data: { apps: [] } }, { kind: 'found', data: { apps: [] } }]);
    expect(logins).toBe(2);
    expect(seenAuth.filter((h) => h === `Bearer ${second}`)).toHaveLength(3);
  });

  it('maps HTTP 200 code=3 and HTTP 404 to not_found, 5xx to upstream_unavailable, and 401 in bearer mode to auth_failed', async () => {
    const responses = [jsonRes({ code: 3, data: null, msg: 'Monitor not exist.' }), new Response('missing', { status: 404 }), new Response('oops', { status: 503 }), new Response('denied', { status: 401 })];
    let idx = 0;
    const client = mkTokClient(vi.fn<typeof fetch>(async () => responses[idx++]), { auth: { mode: 'token', token: 'fixture-static-val' } });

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
      if (url.pathname === '/api/monitor' && init?.method === 'POST') return okData(null);
      if (url.pathname === '/api/monitors' && url.searchParams.get('app') === 'mysql') {
        return okData({ last: true, content: [{ id: 88, app: 'mysql', name: 'other', labels: { slide_owner: 'other' } }, { id: 99, app: 'mysql', name: expectedName, labels: { slide_owner: owner } }] });
      }
      return new Response('unexpected', { status: 500 });
    });

    const client = mkTokClient(mockFetch);
    expect(await client.createMonitor('mysql', { monitor: { app: 'mysql', name: expectedName }, params: [] }, owner, expectedName)).toEqual({ kind: 'found', data: 99 });
    expect(await client.findMonitorByOwnerKey('mysql', owner, 'totally-different-name')).toMatchObject({ kind: 'found', data: { id: 99 } });
  });

  it('passes query param ids on DELETE /api/monitors in chunks of 50 with no JSON body', async () => {
    const calls: Array<{ method: string | undefined; ids: string | null; body: unknown }> = [];
    const client = mkTokClient(vi.fn<typeof fetch>(async (input, init) => {
      calls.push({ method: init?.method, ids: new URL(String(input)).searchParams.get('ids'), body: init?.body });
      return okData(null);
    }));
    const res = await client.deleteMonitors([...Array.from({ length: 52 }, (_, i) => i + 1), 1, 2]);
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
      if (new URL(String(input)).pathname === '/api/account/auth/form') {
        loginCount += 1;
        expect(init?.signal).toBeDefined();
        await new Promise((r) => setTimeout(r, 25));
        expect(init?.signal?.aborted).toBe(false);
        return okData({ token: jwt });
      }
      if (init?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      return okData({ apps: [] });
    });
    const loginVal = 'fixture-login-val';
    const client = new HertzBeatClient({ origin: 'http://127.0.0.1:1157', auth: { mode: 'password', username: 'admin', password: loginVal }, request: mockFetch, now: () => nowMs });
    const ac = new AbortController();
    const [p1, p2] = [client.summary(ac.signal), client.summary()];
    ac.abort();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.kind).toBe('upstream_unavailable');
    expect(r2).toEqual({ kind: 'found', data: { apps: [] } });
    expect(loginCount).toBe(1);
  });

  it('uses a longer default write timeout for createMonitor/updateMonitor while honoring explicit timeoutMs', async () => {
    const spy = vi.spyOn(AbortSignal, 'timeout');
    try {
      const mockFetch = vi.fn<typeof fetch>(async () => okData(42));
      const defaultClient = mkTokClient(mockFetch, { auth: { mode: 'token', token: 'tok' } });
      await defaultClient.createMonitor('huawei_switch', { monitor: {} }, 'owner-1');
      await defaultClient.updateMonitor({ monitor: { id: 42 } });
      await defaultClient.getMonitor(42);
      expect(spy.mock.calls.map((c) => c[0])).toEqual([25_000, 25_000, 8_500]);

      spy.mockClear();
      const customClient = mkTokClient(mockFetch, { auth: { mode: 'token', token: 'tok' }, timeoutMs: 1_234 });
      await customClient.createMonitor('huawei_switch', { monitor: {} }, 'owner-2');
      expect(spy.mock.calls.map((c) => c[0])).toEqual([1_234]);
    } finally { spy.mockRestore(); }
  });

  it('detects and caches positive slide-sso.html bridge checks and issues isolated password-mode SSO sessions', async () => {
    let [nowMs, bridgeCalls, loginCount] = [1_000, 0, 0];
    let bridgeState: 'missing' | 'wrong-type' | 'oversized' | 'ready' = 'missing';
    const mockFetch: typeof fetch = async (input) => {
      const url = input instanceof URL ? input.pathname : String(input);
      if (url.endsWith('/slide-sso.html')) {
        bridgeCalls += 1;
        if (bridgeState === 'missing') return new Response('Not Found', { status: 404 });
        if (bridgeState === 'wrong-type') return new Response('<!-- slide-hb-sso -->', { status: 200, headers: { 'content-type': 'application/json; note="text/html"' } });
        if (bridgeState === 'oversized') return new Response(`<!-- slide-hb-sso -->${'a'.repeat(70_000)}`, { status: 200, headers: { 'content-type': 'text/html' } });
        return new Response('<!doctype html>\n<!-- slide-hb-sso -->\n', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
      }
      if (url.endsWith('/api/account/auth/form')) { loginCount += 1; return okData({ token: `jwt-${loginCount}`, refreshToken: `ref-${loginCount}`, role: '["admin"]' }); }
      if (url.endsWith('/api/monitors/42')) return okData({ monitor: { id: 42 }, params: [] });
      throw new Error(`unexpected url: ${url}`);
    };

    const client = new HertzBeatClient({ origin: 'http://127.0.0.1:1157', auth: { mode: 'password', username: 'admin', password: 'pw' }, request: mockFetch, now: () => nowMs });
    expect(client.authMode).toBe('password');
    for (const st of ['missing', 'wrong-type', 'oversized'] as const) { bridgeState = st; expect(await client.hasSsoBridge()).toBe(false); }
    bridgeState = 'ready';
    expect(await client.hasSsoBridge()).toBe(true);
    expect(await client.hasSsoBridge()).toBe(true);
    expect(bridgeCalls).toBe(4);
    nowMs += 61_000;
    expect(await client.hasSsoBridge()).toBe(true);
    expect(bridgeCalls).toBe(5);

    await client.getMonitor(42);
    expect(await client.createSsoSession()).toEqual({
      kind: 'found',
      data: { token: 'jwt-2', refreshToken: 'ref-2', user: { name: 'admin', avatar: './assets/img/avatar.svg', email: 'administrator', role: '["admin"]' } },
    });
    expect((client as unknown as { cachedToken: string | null }).cachedToken).toBe('jwt-1');

    const tokenClient = mkTokClient(mockFetch, { auth: { mode: 'token', token: 'static-tok' } });
    expect(tokenClient.authMode).toBe('token');
    expect(await tokenClient.createSsoSession()).toEqual({ kind: 'not_found' });
  });

  it('validates slide-sso.html next redirect target and allowlists localStorage.user', () => {
    const html = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../../../../deploy/hertzbeat/slide-sso.html'), 'utf8');
    expect(html).toContain('<meta name="referrer" content="no-referrer">');
    const match = html.match(/<script>([\s\S]*?)<\/script>/);
    expect(match).not.toBeNull();
    const script = match![1];

    const runBridge = (rawNext: string | null, hash: string, seedStorage: Record<string, string> = {}) => {
      const storage = new Map(Object.entries(seedStorage));
      const events: string[] = [];
      let [redirectedTo, replacedUrl]: [string | null, string | null] = [null, null];
      const location = { origin: 'http://localhost:1157', pathname: '/slide-sso.html', search: rawNext === null ? '' : `?next=${encodeURIComponent(rawNext)}`, hash, replace: (u: string) => { events.push('location.replace'); redirectedTo = u; } };
      const history = { replaceState: (_s: unknown, _t: string, u: string) => { events.push('history.replaceState'); replacedUrl = u; location.hash = ''; } };
      const localStorage = { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => { storage.set(k, String(v)); }, removeItem: (k: string) => { storage.delete(k); } };
      vm.runInNewContext(script, { location, history, localStorage, URL, URLSearchParams });
      return { redirectedTo, replacedUrl, storage, events };
    };

    for (const badNext of [null, '/\t/evil.example', '/\t\\evil.example', '//evil.example', '///evil.example', '/\\evil.example', 'javascript:alert(1)', 'https://evil.example/x', '/slide-sso.html', '/./slide-sso.html', '/slide-sso.html?next=/', '/monitors/\u00001']) {
      expect(runBridge(badNext, '').redirectedTo, `rawNext=${JSON.stringify(badNext)}`).toBe('/');
    }
    for (const okNext of ['/monitors', '/monitors/202', '/monitors/202?tab=1#top']) expect(runBridge(okNext, '').redirectedTo).toBe(okNext);

    const unsafeUser = JSON.stringify({ name: 'admin', avatar: 'javascript:alert(1)', email: 'ops@example.com', role: '["admin"]', isAdmin: true, extra: 'drop-me' });
    const res1 = runBridge('/monitors/42', `#t=tok1&r=ref1&u=${encodeURIComponent(unsafeUser)}`);
    expect(res1.events).toEqual(['history.replaceState', 'location.replace']);
    expect(res1.replacedUrl).toBe('/slide-sso.html?next=%2Fmonitors%2F42');
    expect(res1.storage.get('Authorization')).toBe('tok1');
    expect(res1.storage.get('refresh-token')).toBe('ref1');
    expect(JSON.parse(res1.storage.get('user')!)).toEqual({ name: 'admin', avatar: './assets/img/avatar.svg', email: 'ops@example.com', role: '["admin"]' });

    const safeUser = JSON.stringify({ name: 'u', avatar: './assets/img/custom.svg', role: ['viewer', 123, null] });
    expect(JSON.parse(runBridge('/', `#t=tok2&u=${encodeURIComponent(safeUser)}`).storage.get('user')!)).toEqual({ name: 'u', avatar: './assets/img/custom.svg', email: '', role: ['viewer'] });
    const traversalUser = JSON.stringify({ name: 'u', avatar: './../secret.svg', role: { nested: true } });
    expect(JSON.parse(runBridge('/', `#t=tok3&u=${encodeURIComponent(traversalUser)}`).storage.get('user')!)).toEqual({ name: 'u', avatar: './assets/img/avatar.svg', email: '', role: null });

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
      calls.push({ url, acceptLanguage: new Headers(init?.headers).get('accept-language'), redirect: init?.redirect });
      if (url.endsWith('/api/apps/oversized/define')) return okData({ app: 'oversized', pad: 'x'.repeat(APP_DEFINE_MAX_BYTES + 128) });
      return okData({ app: url.split('/')[5], metrics: [] });
    });

    const client = mkTokClient(mockFetch);
    for (const badApp of ['', '.', '..', '../monitor', 'mysql/../secret', 'a/b', 'a\\b', 'MySQL', 'a%2fb', 'a?x=1', 'a#x', '-mysql', '.mysql', 'a..b', 'a'.repeat(65)]) {
      expect(isSafeHertzBeatAppName(badApp), `badApp=${badApp}`).toBe(false);
      expect(await client.getAppDefine(badApp)).toEqual({ kind: 'upstream_unavailable', reason: 'INVALID_APP_NAME' });
    }
    expect(mockFetch).not.toHaveBeenCalled();

    expect(await client.getAppDefine('huawei_switch')).toEqual({ kind: 'found', data: { app: 'huawei_switch', metrics: [] } });
    expect(await client.getAppDefine('spring-boot.v3')).toEqual({ kind: 'found', data: { app: 'spring-boot.v3', metrics: [] } });
    expect(calls[0]).toEqual({ url: 'http://127.0.0.1:1157/api/apps/huawei_switch/define', acceptLanguage: 'zh-CN', redirect: 'error' });
    expect(calls[1].url).toBe('http://127.0.0.1:1157/api/apps/spring-boot.v3/define');
    expect(await client.getAppDefine('oversized')).toEqual({ kind: 'upstream_unavailable', reason: 'BODY_UNREADABLE' });
  });

  it('fetches single pages via listMonitorsPage without forwarding search and normalizes pagination metadata', async () => {
    const seenUrls: string[] = [];
    const client = mkTokClient(vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      seenUrls.push(url.toString());
      return url.searchParams.get('app') === 'redis'
        ? okData({ content: [{ id: 101, app: 'redis', name: 'cache-1', status: 1 }], totalElements: 12, totalPages: 2, number: 0, size: 10, last: false })
        : okData([{ id: 202, app: 'website', name: 'portal', status: 1 }]);
    }));

    expect(await client.listMonitorsPage({ app: 'redis', status: 1, pageIndex: 0, pageSize: 10 })).toEqual({
      kind: 'found', data: { content: [{ id: 101, app: 'redis', name: 'cache-1', status: 1 }], totalElements: 12, totalPages: 2, number: 0, size: 10, last: false },
    });
    for (const part of ['app=redis', 'status=1', 'pageIndex=0', 'pageSize=10']) expect(seenUrls[0]).toContain(part);
    expect(seenUrls[0]).not.toContain('search=');

    expect(await client.listMonitorsPage({ pageIndex: 0, pageSize: 20 })).toEqual({
      kind: 'found', data: { content: [{ id: 202, app: 'website', name: 'portal', status: 1 }], totalElements: 1, totalPages: 1, number: 0, size: 20, last: true },
    });
  });

  it('defaults to undici pinned fetch when no custom request is injected, blocks rebinding, and closes cleanly (#1237)', async () => {
    const stub = await startHertzBeatStub({
      'GET /slide-sso.html': { headers: { 'content-type': 'text/html', connection: 'close' }, body: '<!doctype html><!-- slide-hb-sso -->' },
      'POST /api/account/auth/form': { headers: { connection: 'close' }, body: { code: 0, data: { token: 'jwt-live', role: '["admin"]' } } },
      'GET /api/summary': { headers: { connection: 'close' }, body: { code: 0, data: { apps: [{ app: 'mysql', size: 1 }] } } },
    });
    let allowConnect = true;
    const credPw = 'client-secret-pw-1237';
    const client = new HertzBeatClient({
      origin: `http://hb.internal:${stub.port}`,
      auth: { mode: 'password', username: 'admin', password: credPw },
      pinnedFetchOptions: { selfPorts: [3000, 28888], lookup: async () => (allowConnect ? [{ address: '127.0.0.1' }] : [{ address: '169.254.169.254' }]) },
    });
    try {
      expect(await client.hasSsoBridge()).toBe(true);
      expect(await client.summary()).toEqual({ kind: 'found', data: { apps: [{ app: 'mysql', size: 1 }] } });
      expect(stub.requests).toHaveLength(3);

      allowConnect = false;
      const [blockedSummary, blockedSso] = [await client.summary(), await client.createSsoSession()];
      expect(blockedSummary).toEqual({ kind: 'upstream_unavailable', reason: 'HERTZBEAT_ORIGIN_DENIED' });
      expect(blockedSso).toEqual({ kind: 'upstream_unavailable', reason: 'HERTZBEAT_ORIGIN_DENIED' });
      expect(JSON.stringify({ blockedSummary, blockedSso })).not.toContain(credPw);
      expect(stub.requests).toHaveLength(3);
    } finally {
      await client.close();
      await stub.close();
    }
  });

  it('normalizes empty HertzBeat /api/summary { apps: null } to [] and rejects invalid summary payloads (#1276)', async () => {
    const payloads = [{ code: 0, data: { apps: null } }, { code: 0, data: null }, { code: 0, data: {} }, { code: 0, data: [] }, { code: 0, data: { apps: 'invalid' } }, { code: 0, data: { apps: 42 } }, { code: 0, data: { apps: {} } }];
    let idx = 0;
    const client = mkTokClient(vi.fn<typeof fetch>(async () => jsonRes(payloads[idx++])), { auth: { mode: 'token', token: 'fixture-empty-tok' } });

    expect(await client.summary()).toEqual({ kind: 'found', data: { apps: [] } });
    for (let i = 1; i < payloads.length; i += 1) expect(await client.summary()).toEqual({ kind: 'upstream_unavailable', reason: 'SUMMARY_INVALID' });
  });
});
