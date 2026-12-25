import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildHertzBeatJumpPath, buildHertzBeatTargetJumpPath, isHertzBeatJumpPath,
  normalizeJumpBasePath, parseHertzBeatJumpTarget, parseHertzBeatMonitorId,
} from './hertzbeat-jump-path.js';
import { runHertzBeatJump } from './hertzbeat-jump.js';
import type { HertzBeatCapabilitiesState } from './components/hertzbeat-resource-helpers.js';
import { jsonResponse } from '../../testing/test-harness.ts';

function makeFakeWindow(search: string, basePath?: string): Window {
  const doc = document.implementation.createHTMLDocument('Slide');
  doc.body.appendChild(doc.createElement('slide-app'));
  return {
    document: doc, location: { search, replace: vi.fn(), reload: vi.fn() },
    ...(basePath !== undefined ? { __SLIDE_CONTROL_UI_BASE_PATH__: basePath } : {}),
  } as unknown as Window;
}
const okCaps = (uiOrigin: string | null = 'http://localhost:1157'): HertzBeatCapabilitiesState =>
  ({ ok: true, configured: true, managedInventory: true, uiOrigin });

describe('hertzbeat-jump-path', () => {
  it('matches paths, normalizes basePath, validates monitorId/target, and builds safe jump paths', () => {
    for (const [p, base, expected] of [
      ['/hertzbeat-jump', undefined, true], ['/hertzbeat-jump/', undefined, true], ['/HertzBeat-Jump', undefined, true],
      ['/ops/hertzbeat-jump', '/ops', true], ['/ops/hertzbeat-jump/', 'ops/', true],
      ['/hertzbeat-jump', '/ops', false], ['/hertzbeat-jump/extra', undefined, false], ['/instance-detail', undefined, false],
      ['/ops/hertzbeat-jump', '//ops//', true], ['/hertzbeat-jump', '///', true],
    ] as const) expect(isHertzBeatJumpPath(p, base)).toBe(expected);

    for (const [raw, norm] of [
      [undefined, ''], ['', ''], ['   ', ''], ['/', ''], ['//', ''], ['///', ''],
      ['ops', '/ops'], ['//ops', '/ops'], ['  ///ops/sub///  ', '/ops/sub'], ['//evil.example', '/evil.example'],
    ] as const) expect(normalizeJumpBasePath(raw)).toBe(norm);

    expect([parseHertzBeatMonitorId('1'), parseHertzBeatMonitorId('714731185463808'), parseHertzBeatMonitorId(String(Number.MAX_SAFE_INTEGER))])
      .toEqual([1, 714731185463808, Number.MAX_SAFE_INTEGER]);
    for (const bad of [null, '', '0', '-1', '012', '12 ', ' 12', '1.5', '12abc', '9007199254740992']) expect(parseHertzBeatMonitorId(bad), String(bad)).toBeNull();

    expect(buildHertzBeatJumpPath(42, 'http://localhost:1157/')).toBe('/hertzbeat-jump?monitorId=42&expectedOrigin=http%3A%2F%2Flocalhost%3A1157');
    expect(buildHertzBeatJumpPath(42, 'javascript:alert(1)', '/ops')).toBe('/ops/hertzbeat-jump?monitorId=42');
    expect(buildHertzBeatJumpPath(42, null)).toBe('/hertzbeat-jump?monitorId=42');
    expect(buildHertzBeatJumpPath(42, null, '//ops///')).toBe('/ops/hertzbeat-jump?monitorId=42');
    expect(buildHertzBeatJumpPath(42, null, '///')).toBe('/hertzbeat-jump?monitorId=42');

    expect(parseHertzBeatJumpTarget('monitors')).toBe('monitors');
    for (const bad of [null, '', 'monitor', '/monitors', 'alerts', 'admin']) expect(parseHertzBeatJumpTarget(bad), String(bad)).toBeNull();
    expect(buildHertzBeatTargetJumpPath('monitors', 'http://localhost:1157/')).toBe('/hertzbeat-jump?target=monitors&expectedOrigin=http%3A%2F%2Flocalhost%3A1157');
    expect(buildHertzBeatTargetJumpPath('monitors', 'javascript:alert(1)', '/ops')).toBe('/ops/hertzbeat-jump?target=monitors');
    expect(buildHertzBeatTargetJumpPath('monitors', null)).toBe('/hertzbeat-jump?target=monitors');
  });
});

describe('runHertzBeatJump', () => {
  beforeEach(() => { vi.restoreAllMocks(); });

  it('mints SSO sessions for monitorId and target=monitors (with/without expectedOrigin) and falls back cleanly', async () => {
    const win = makeFakeWindow('?monitorId=714731185463808&expectedOrigin=http%3A%2F%2Flocalhost%3A1157');
    const fetchFn = vi.fn(async () => jsonResponse({ token: 'tok-1', refreshToken: 'ref-1', uiOrigin: 'http://localhost:1157', user: { name: 'admin', role: '["admin"]' } }));
    const fetchCapabilities = vi.fn(async () => okCaps()), navigate = vi.fn();
    await runHertzBeatJump(win, { fetchFn, fetchCapabilities, navigate });
    expect([win.document.head.querySelector('meta[name="referrer"]')?.getAttribute('content'), win.document.querySelector('slide-app')]).toEqual(['no-referrer', null]);
    expect(fetchFn).toHaveBeenCalledWith('/api/monitoring/hertzbeat/sso-session', expect.objectContaining({ method: 'POST', body: '{}' }));
    expect(fetchCapabilities).not.toHaveBeenCalled();
    const target = new URL(navigate.mock.calls[0][0]);
    const hash = new URLSearchParams(target.hash.slice(1));
    expect([target.origin, target.pathname, target.searchParams.get('next'), hash.get('t'), hash.get('r'), JSON.parse(hash.get('u')!)])
      .toEqual(['http://localhost:1157', '/slide-sso.html', '/monitors/714731185463808', 'tok-1', 'ref-1', { name: 'admin', role: '["admin"]' }]);

    const runOne = async (search: string, res: Response, caps?: HertzBeatCapabilitiesState) => {
      const w = makeFakeWindow(search), nav = vi.fn();
      await runHertzBeatJump(w, { fetchFn: vi.fn(async () => res), ...(caps ? { fetchCapabilities: vi.fn(async () => caps) } : {}), navigate: nav });
      return { w, nav };
    };
    expect((await runOne('?monitorId=202', jsonResponse({ token: 'tok-2', uiOrigin: 'https://hb.internal:1157' }))).nav)
      .toHaveBeenCalledWith('https://hb.internal:1157/slide-sso.html?next=%2Fmonitors%2F202#t=tok-2');
    expect((await runOne('?target=monitors&expectedOrigin=http%3A%2F%2Flocalhost%3A1157', jsonResponse({ token: 'tok-m', uiOrigin: 'http://localhost:1157' }))).nav)
      .toHaveBeenCalledWith('http://localhost:1157/slide-sso.html?next=%2Fmonitors#t=tok-m');
    expect((await runOne('?target=monitors', jsonResponse({ error: 'HERTZBEAT_SSO_BRIDGE_UNAVAILABLE' }, 409), okCaps())).nav)
      .toHaveBeenCalledWith('http://localhost:1157/monitors');
    expect((await runOne('?monitorId=202&expectedOrigin=http%3A%2F%2Flocalhost%3A1157', jsonResponse({ error: 'HERTZBEAT_SSO_BRIDGE_UNAVAILABLE' }, 409), okCaps())).nav)
      .toHaveBeenCalledWith('http://localhost:1157/monitors/202');
    expect((await runOne('?monitorId=202', jsonResponse({ uiOrigin: 'http://localhost:1157' }))).nav)
      .toHaveBeenCalledWith('http://localhost:1157/monitors/202');
  });

  it('rejects invalid query parameters before issuing any request', async () => {
    for (const search of [
      '', '?monitorId=abc', '?monitorId=0', '?monitorId=1&expectedOrigin=javascript:alert(1)',
      '?target=other', '?target=/monitors', '?monitorId=42&target=monitors', '?next=/monitors',
      '?target=monitors&next=/evil', '?monitorId=42&next=/monitors', '?target=monitors&target=evil',
      '?monitorId=42&monitorId=99', '?target=monitors&foo=bar', '?monitorId=42&expectedOrigin=http%3A%2F%2Fa&expectedOrigin=http%3A%2F%2Fb',
    ]) {
      const win = makeFakeWindow(search), fetchFn = vi.fn(), navigate = vi.fn();
      await runHertzBeatJump(win, { fetchFn, navigate });
      expect(fetchFn, search).not.toHaveBeenCalled();
      expect(navigate, search).not.toHaveBeenCalled();
      expect(win.document.querySelector('[role="alert"]')?.textContent).toContain('参数无效');
    }
  });

  it('blocks origin mismatches without leaking origin/token, handles HTTP errors, and renders retry on network failure', async () => {
    const wMis = makeFakeWindow('?monitorId=202&expectedOrigin=https%3A%2F%2Fevil.example'), nav1 = vi.fn();
    await runHertzBeatJump(wMis, { fetchFn: vi.fn(async () => jsonResponse({ token: 'tok-secret', uiOrigin: 'http://hb-real.internal:1157' })), navigate: nav1 });
    expect(nav1).not.toHaveBeenCalled();
    const alert1 = wMis.document.querySelector('[role="alert"]')?.textContent ?? '';
    expect(alert1).toContain('地址已变更'); expect(alert1).not.toMatch(/hb-real\.internal|tok-secret/);

    const wFbMis = makeFakeWindow('?monitorId=202&expectedOrigin=http%3A%2F%2Fhb-old%3A1157'), nav2 = vi.fn();
    await runHertzBeatJump(wFbMis, { fetchFn: vi.fn(async () => jsonResponse({ error: 'HERTZBEAT_SSO_BRIDGE_UNAVAILABLE' }, 409)), fetchCapabilities: vi.fn(async () => okCaps('http://hb-new:1157')), navigate: nav2 });
    expect(nav2).not.toHaveBeenCalled();
    expect(wFbMis.document.querySelector('[role="alert"]')?.textContent).toContain('地址已变更');

    for (const [status, body, expected] of [
      [401, { error: 'UNAUTHORIZED' }, '请先登录'], [403, { error: 'FORBIDDEN' }, '无权访问'],
      [409, { error: 'HERTZBEAT_NOT_ENABLED' }, '未启用'], [503, { error: 'SESSION_REFRESH_UNCONFIRMED' }, '待确认'],
    ] as Array<[number, unknown, string]>) {
      const w = makeFakeWindow('?monitorId=202'), fetchCapabilities = vi.fn(), navigate = vi.fn();
      await runHertzBeatJump(w, { fetchFn: vi.fn(async () => jsonResponse(body, status)), fetchCapabilities, navigate });
      expect(fetchCapabilities, `${status}`).not.toHaveBeenCalled();
      expect(navigate, `${status}`).not.toHaveBeenCalled();
      expect(w.document.querySelector('[role="alert"]')?.textContent).toContain(expected);
    }

    const wErr = makeFakeWindow('?monitorId=202', '/ops'), reload = vi.fn();
    await runHertzBeatJump(wErr, { fetchFn: vi.fn(async () => { throw new Error('offline'); }), reload });
    const btn = wErr.document.querySelector<HTMLButtonElement>('button')!;
    expect(btn.textContent).toBe('重试'); btn.click();
    expect(reload).toHaveBeenCalledOnce();
    expect(wErr.document.querySelector('a')?.getAttribute('href')).toBe('/ops/');
  });
});
