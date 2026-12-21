import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildHertzBeatJumpPath,
  buildHertzBeatTargetJumpPath,
  isHertzBeatJumpPath,
  normalizeJumpBasePath,
  parseHertzBeatJumpTarget,
  parseHertzBeatMonitorId,
} from './hertzbeat-jump-path.js';
import { runHertzBeatJump } from './hertzbeat-jump.js';
import type { HertzBeatCapabilitiesState } from './components/hertzbeat-resource-helpers.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeFakeWindow(search: string, basePath?: string): Window {
  const doc = document.implementation.createHTMLDocument('Slide');
  doc.body.appendChild(doc.createElement('slide-app'));
  return {
    document: doc,
    location: { search, replace: vi.fn(), reload: vi.fn() },
    ...(basePath !== undefined ? { __SLIDE_CONTROL_UI_BASE_PATH__: basePath } : {}),
  } as unknown as Window;
}

const okCaps = (uiOrigin: string | null = 'http://localhost:1157'): HertzBeatCapabilitiesState => ({
  ok: true,
  configured: true,
  managedInventory: true,
  uiOrigin,
});

describe('hertzbeat-jump-path', () => {
  it('matches /hertzbeat-jump paths with optional basePath and trailing slash', () => {
    expect(isHertzBeatJumpPath('/hertzbeat-jump')).toBe(true);
    expect(isHertzBeatJumpPath('/hertzbeat-jump/')).toBe(true);
    expect(isHertzBeatJumpPath('/HertzBeat-Jump')).toBe(true);
    expect(isHertzBeatJumpPath('/ops/hertzbeat-jump', '/ops')).toBe(true);
    expect(isHertzBeatJumpPath('/ops/hertzbeat-jump/', 'ops/')).toBe(true);
    expect(isHertzBeatJumpPath('/hertzbeat-jump', '/ops')).toBe(false);
    expect(isHertzBeatJumpPath('/hertzbeat-jump/extra')).toBe(false);
    expect(isHertzBeatJumpPath('/instance-detail')).toBe(false);
  });

  it('normalizes basePath by collapsing repeated leading and trailing slashes', () => {
    expect(normalizeJumpBasePath(undefined)).toBe('');
    expect(normalizeJumpBasePath('')).toBe('');
    expect(normalizeJumpBasePath('   ')).toBe('');
    expect(normalizeJumpBasePath('/')).toBe('');
    expect(normalizeJumpBasePath('//')).toBe('');
    expect(normalizeJumpBasePath('///')).toBe('');
    expect(normalizeJumpBasePath('ops')).toBe('/ops');
    expect(normalizeJumpBasePath('//ops')).toBe('/ops');
    expect(normalizeJumpBasePath('  ///ops/sub///  ')).toBe('/ops/sub');
    expect(normalizeJumpBasePath('//evil.example')).toBe('/evil.example');
    expect(isHertzBeatJumpPath('/ops/hertzbeat-jump', '//ops//')).toBe(true);
    expect(isHertzBeatJumpPath('/hertzbeat-jump', '///')).toBe(true);
    expect(buildHertzBeatJumpPath(42, null, '//ops///')).toBe('/ops/hertzbeat-jump?monitorId=42');
    expect(buildHertzBeatJumpPath(42, null, '///')).toBe('/hertzbeat-jump?monitorId=42');
  });

  it('validates positive safe-integer monitor IDs', () => {
    expect(parseHertzBeatMonitorId('1')).toBe(1);
    expect(parseHertzBeatMonitorId('714731185463808')).toBe(714731185463808);
    expect(parseHertzBeatMonitorId(String(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);
    for (const bad of [null, '', '0', '-1', '012', '12 ', ' 12', '1.5', '12abc', '9007199254740992']) {
      expect(parseHertzBeatMonitorId(bad), `raw=${String(bad)}`).toBeNull();
    }
  });

  it('builds jump path and drops unsafe expectedOrigin values', () => {
    expect(buildHertzBeatJumpPath(42, 'http://localhost:1157/')).toBe(
      '/hertzbeat-jump?monitorId=42&expectedOrigin=http%3A%2F%2Flocalhost%3A1157',
    );
    expect(buildHertzBeatJumpPath(42, 'javascript:alert(1)', '/ops')).toBe('/ops/hertzbeat-jump?monitorId=42');
    expect(buildHertzBeatJumpPath(42, null)).toBe('/hertzbeat-jump?monitorId=42');
  });

  it('validates and builds allowlisted target=monitors jump paths', () => {
    expect(parseHertzBeatJumpTarget('monitors')).toBe('monitors');
    for (const bad of [null, '', 'monitor', '/monitors', 'alerts', 'admin']) {
      expect(parseHertzBeatJumpTarget(bad), `raw=${String(bad)}`).toBeNull();
    }
    expect(buildHertzBeatTargetJumpPath('monitors', 'http://localhost:1157/')).toBe(
      '/hertzbeat-jump?target=monitors&expectedOrigin=http%3A%2F%2Flocalhost%3A1157',
    );
    expect(buildHertzBeatTargetJumpPath('monitors', 'javascript:alert(1)', '/ops')).toBe('/ops/hertzbeat-jump?target=monitors');
    expect(buildHertzBeatTargetJumpPath('monitors', null)).toBe('/hertzbeat-jump?target=monitors');
  });
});

describe('runHertzBeatJump', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('mints an SSO session and redirects via slide-sso.html with fragment tokens', async () => {
    const win = makeFakeWindow('?monitorId=714731185463808&expectedOrigin=http%3A%2F%2Flocalhost%3A1157');
    const fetchFn = vi.fn(async () => jsonResponse({
      token: 'tok-1',
      refreshToken: 'ref-1',
      uiOrigin: 'http://localhost:1157',
      user: { name: 'admin', role: '["admin"]' },
    }));
    const fetchCapabilities = vi.fn(async () => okCaps());
    const navigate = vi.fn();

    await runHertzBeatJump(win, { fetchFn, fetchCapabilities, navigate });

    expect(win.document.head.querySelector('meta[name="referrer"]')?.getAttribute('content')).toBe('no-referrer');
    expect(win.document.querySelector('slide-app')).toBeNull();
    expect(fetchFn).toHaveBeenCalledWith(
      '/api/monitoring/hertzbeat/sso-session',
      expect.objectContaining({ method: 'POST', body: '{}' }),
    );
    expect(fetchCapabilities).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledTimes(1);
    const target = new URL(navigate.mock.calls[0][0]);
    expect(target.origin).toBe('http://localhost:1157');
    expect(target.pathname).toBe('/slide-sso.html');
    expect(target.searchParams.get('next')).toBe('/monitors/714731185463808');
    const hash = new URLSearchParams(target.hash.slice(1));
    expect(hash.get('t')).toBe('tok-1');
    expect(hash.get('r')).toBe('ref-1');
    expect(JSON.parse(hash.get('u')!)).toEqual({ name: 'admin', role: '["admin"]' });
  });

  it('allows omitting expectedOrigin and uses the server-returned uiOrigin', async () => {
    const win = makeFakeWindow('?monitorId=202');
    const navigate = vi.fn();
    await runHertzBeatJump(win, {
      fetchFn: vi.fn(async () => jsonResponse({ token: 'tok-2', uiOrigin: 'https://hb.internal:1157' })),
      navigate,
    });
    expect(navigate.mock.calls[0][0]).toBe('https://hb.internal:1157/slide-sso.html?next=%2Fmonitors%2F202#t=tok-2');
  });

  it('rejects invalid monitorId, invalid target, mutually exclusive params, arbitrary next, or invalid expectedOrigin before issuing any request', async () => {
    for (const search of [
      '',
      '?monitorId=abc',
      '?monitorId=0',
      '?monitorId=1&expectedOrigin=javascript:alert(1)',
      '?target=other',
      '?target=/monitors',
      '?monitorId=42&target=monitors',
      '?next=/monitors',
      '?target=monitors&next=/evil',
      '?monitorId=42&next=/monitors',
      '?target=monitors&target=evil',
      '?monitorId=42&monitorId=99',
      '?target=monitors&foo=bar',
      '?monitorId=42&expectedOrigin=http%3A%2F%2Fa&expectedOrigin=http%3A%2F%2Fb',
    ]) {
      const win = makeFakeWindow(search);
      const fetchFn = vi.fn();
      const navigate = vi.fn();
      await runHertzBeatJump(win, { fetchFn, navigate });
      expect(fetchFn, search).not.toHaveBeenCalled();
      expect(navigate, search).not.toHaveBeenCalled();
      expect(win.document.querySelector('[role="alert"]')?.textContent).toContain('参数无效');
    }
  });

  it('supports target=monitors for both SSO bridge navigation and direct fallback', async () => {
    const winSso = makeFakeWindow('?target=monitors&expectedOrigin=http%3A%2F%2Flocalhost%3A1157');
    const navSso = vi.fn();
    await runHertzBeatJump(winSso, {
      fetchFn: vi.fn(async () => jsonResponse({ token: 'tok-m', uiOrigin: 'http://localhost:1157' })),
      navigate: navSso,
    });
    expect(navSso).toHaveBeenCalledWith('http://localhost:1157/slide-sso.html?next=%2Fmonitors#t=tok-m');

    const winFallback = makeFakeWindow('?target=monitors');
    const navFallback = vi.fn();
    await runHertzBeatJump(winFallback, {
      fetchFn: vi.fn(async () => jsonResponse({ error: 'HERTZBEAT_SSO_BRIDGE_UNAVAILABLE' }, 409)),
      fetchCapabilities: vi.fn(async () => okCaps('http://localhost:1157')),
      navigate: navFallback,
    });
    expect(navFallback).toHaveBeenCalledWith('http://localhost:1157/monitors');
  });

  it('blocks navigation and never leaks mintedOrigin or navigates to expectedOrigin on mismatch', async () => {
    const win = makeFakeWindow('?monitorId=202&expectedOrigin=https%3A%2F%2Fevil.example');
    const navigate = vi.fn();
    await runHertzBeatJump(win, {
      fetchFn: vi.fn(async () => jsonResponse({ token: 'tok-secret', uiOrigin: 'http://hb-real.internal:1157' })),
      navigate,
    });
    expect(navigate).not.toHaveBeenCalled();
    const alertText = win.document.querySelector('[role="alert"]')?.textContent ?? '';
    expect(alertText).toContain('地址已变更');
    expect(alertText).not.toContain('hb-real.internal');
    expect(alertText).not.toContain('tok-secret');
  });

  it('falls back to direct monitor URL via capabilities on 409 bridge unavailable, and blocks on fallback mismatch', async () => {
    const win = makeFakeWindow('?monitorId=202&expectedOrigin=http%3A%2F%2Flocalhost%3A1157');
    const navigate = vi.fn();
    await runHertzBeatJump(win, {
      fetchFn: vi.fn(async () => jsonResponse({ error: 'HERTZBEAT_SSO_BRIDGE_UNAVAILABLE' }, 409)),
      fetchCapabilities: vi.fn(async () => okCaps('http://localhost:1157')),
      navigate,
    });
    expect(navigate).toHaveBeenCalledWith('http://localhost:1157/monitors/202');

    const winMismatch = makeFakeWindow('?monitorId=202&expectedOrigin=http%3A%2F%2Fhb-old%3A1157');
    const navMismatch = vi.fn();
    await runHertzBeatJump(winMismatch, {
      fetchFn: vi.fn(async () => jsonResponse({ error: 'HERTZBEAT_SSO_BRIDGE_UNAVAILABLE' }, 409)),
      fetchCapabilities: vi.fn(async () => okCaps('http://hb-new:1157')),
      navigate: navMismatch,
    });
    expect(navMismatch).not.toHaveBeenCalled();
    expect(winMismatch.document.querySelector('[role="alert"]')?.textContent).toContain('地址已变更');
  });

  it('handles 401, 403, HERTZBEAT_NOT_ENABLED, and SESSION_REFRESH_UNCONFIRMED without calling capabilities', async () => {
    const cases: Array<[number, unknown, string]> = [
      [401, { error: 'UNAUTHORIZED' }, '请先登录'],
      [403, { error: 'FORBIDDEN' }, '无权访问'],
      [409, { error: 'HERTZBEAT_NOT_ENABLED' }, '未启用'],
      [503, { error: 'SESSION_REFRESH_UNCONFIRMED' }, '待确认'],
    ];
    for (const [status, body, expectedText] of cases) {
      const win = makeFakeWindow('?monitorId=202');
      const fetchCapabilities = vi.fn();
      const navigate = vi.fn();
      await runHertzBeatJump(win, {
        fetchFn: vi.fn(async () => jsonResponse(body, status)),
        fetchCapabilities,
        navigate,
      });
      expect(fetchCapabilities, `${status}`).not.toHaveBeenCalled();
      expect(navigate, `${status}`).not.toHaveBeenCalled();
      expect(win.document.querySelector('[role="alert"]')?.textContent).toContain(expectedText);
    }
  });

  it('falls back to direct URL when 200 omits token, and shows retry/back link on network failure', async () => {
    const winNoTok = makeFakeWindow('?monitorId=202');
    const navNoTok = vi.fn();
    await runHertzBeatJump(winNoTok, {
      fetchFn: vi.fn(async () => jsonResponse({ uiOrigin: 'http://localhost:1157' })),
      navigate: navNoTok,
    });
    expect(navNoTok).toHaveBeenCalledWith('http://localhost:1157/monitors/202');

    const winErr = makeFakeWindow('?monitorId=202', '/ops');
    const reload = vi.fn();
    await runHertzBeatJump(winErr, {
      fetchFn: vi.fn(async () => { throw new Error('offline'); }),
      reload,
    });
    const retryBtn = winErr.document.querySelector<HTMLButtonElement>('button')!;
    expect(retryBtn.textContent).toBe('重试');
    retryBtn.click();
    expect(reload).toHaveBeenCalledOnce();
    expect(winErr.document.querySelector('a')?.getAttribute('href')).toBe('/ops/');
  });
});
