import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as api from '../../../api/index.ts';
import { PlatformStatusPage } from './platform-status.js';
import './platform-status.js';
import { jsonResponse } from '../../../testing/test-harness.ts';

const children = 'health-center-page, platform-observations-page, agent-sandbox-status-page, system-events-page';
async function mount(perms: unknown = ['*'], view = 'health') {
  if (perms !== undefined) localStorage.setItem('permissions', JSON.stringify(perms));
  history.replaceState({}, '', `/health?view=${view}`);
  const page = document.createElement('platform-status-page') as PlatformStatusPage;
  document.body.append(page); await page.updateComplete; return page;
}
function setPerms(values: string[]) {
  localStorage.setItem('permissions', JSON.stringify(values));
  window.dispatchEvent(new CustomEvent('slide-permissions-loaded', { detail: { permissions: values } }));
}

beforeEach(() => localStorage.clear());
afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); });

describe('MAX-651/#436 & MAX-663/#667 platform status boundaries and history', () => {
  it('enforces permission mount boundaries, corrupt storage, valid grants, view intent, and revocation fallback', async () => {
    for (const bad of [[], null, {}, 'config:view', [42], ['CONFIG:VIEW'], ['config:viewer']]) {
      const p = await mount(bad);
      expect([p.shadowRoot!.querySelectorAll(children).length, p.shadowRoot!.querySelector('app-empty-state')?.getAttribute('title')]).toEqual([0, '无权限访问平台状态']);
      p.remove();
    }
    for (const [grant, tag] of [['config:view', 'health-center-page'], ['config:*', 'health-center-page'], ['audit:view', 'agent-sandbox-status-page'], ['audit:*', 'agent-sandbox-status-page'], ['*', 'health-center-page']] as const) {
      const p = await mount([grant]); expect(p.shadowRoot!.querySelector(tag)).not.toBeNull(); p.remove();
    }

    // Corrupt & missing storage denied
    localStorage.setItem('permissions', '{');
    const pc = document.createElement('platform-status-page') as PlatformStatusPage;
    document.body.append(pc); await pc.updateComplete; expect(pc.shadowRoot!.querySelectorAll(children)).toHaveLength(0);
    pc.remove(); localStorage.clear(); document.body.append(pc); await pc.updateComplete; expect(pc.shadowRoot!.querySelectorAll(children)).toHaveLength(0);
    pc.remove();

    // Preserves direct view intent while loading, then revokes & falls back
    const p1 = await mount(null, 'sandbox');
    expect([p1.shadowRoot!.querySelectorAll(children).length, location.search]).toEqual([0, '?view=sandbox']);
    setPerms(['config:view', 'audit:view']); await p1.updateComplete;
    expect(p1.shadowRoot!.querySelector('agent-sandbox-status-page')).not.toBeNull();
    setPerms(['config:view']); await p1.updateComplete;
    expect([p1.shadowRoot!.querySelector('health-center-page') !== null, location.search]).toEqual([true, '?view=health']);
    setPerms([]); await p1.updateComplete; expect(p1.shadowRoot!.querySelectorAll(children)).toHaveLength(0);
    setPerms(['audit:view']); await p1.updateComplete; expect(p1.shadowRoot!.querySelector('agent-sandbox-status-page')).not.toBeNull();
  });

  it('handles direct views, evidence back-link, popstate defaults, teardown safety, and listener pairing', async () => {
    for (const [view, label] of [['health', '运行状态'], ['observations', '运行状态'], ['sandbox', 'Agent 沙箱']] as const) {
      const p = await mount(['*'], view);
      expect(p.shadowRoot!.querySelector('[aria-selected="true"]')?.textContent?.trim()).toBe(label);
      p.remove();
    }
    const pEv = await mount(['config:view'], 'observations&section=evidence');
    expect([pEv.shadowRoot!.querySelector('health-center-page'), pEv.shadowRoot!.querySelector('platform-observations-page') !== null, pEv.shadowRoot!.querySelector('a.back-link')?.getAttribute('href')]).toEqual([null, true, '/health?view=health']);
    pEv.remove();

    const pPop = await mount(['*'], 'sandbox');
    for (const q of ['?view=observations', '', '?view=unknown']) {
      history.replaceState({}, '', `/health${q}`); window.dispatchEvent(new PopStateEvent('popstate')); await pPop.updateComplete;
      expect(pPop.shadowRoot!.querySelector(q.includes('observations') ? 'platform-observations-page' : 'health-center-page')).not.toBeNull();
    }
    history.replaceState({ kept: true }, '', '/settings/monitoring/metrics?view=audit');
    window.dispatchEvent(new PopStateEvent('popstate')); await pPop.updateComplete;
    expect([location.pathname + location.search, history.state]).toEqual(['/settings/monitoring/metrics?view=audit', { kept: true }]);
    pPop.remove();

    const add = vi.spyOn(window, 'addEventListener'), remove = vi.spyOn(window, 'removeEventListener');
    const pRe = await mount(['*']); pRe.remove();
    for (const ev of ['popstate', 'slide-permissions-loaded']) expect(remove).toHaveBeenCalledWith(ev, add.mock.calls.find(c => c[0] === ev)![1]);
    setPerms([]); history.replaceState({}, '', '/health?view=sandbox'); window.dispatchEvent(new PopStateEvent('popstate')); await pRe.updateComplete;
    expect(pRe.shadowRoot!.querySelector('health-center-page')).not.toBeNull();
    document.body.append(pRe); await pRe.updateComplete; expect(pRe.shadowRoot!.querySelectorAll(children)).toHaveLength(0);
  });

  it('gates internal-events records behind config:view + chat:view and retains deep links until granted', async () => {
    const fetch = vi.spyOn(api, 'authFetch').mockImplementation(async p => jsonResponse(p === '/api/platform/system-events' ? { items: [], truncated: false } : { system: { collection: { effective: false } } }));
    const p1 = await mount(['config:view'], 'observations&section=internal-events'); const r1 = p1.shadowRoot!;
    expect([r1.querySelector('system-events-page'), r1.querySelector('app-empty-state')?.getAttribute('title'), fetch.mock.calls.length]).toEqual([null, '无权读取内部异常记录', 0]);
    setPerms(['config:view', 'chat:view']);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/platform/system-events', expect.anything()));
    expect([r1.querySelector('[role="tablist"]'), r1.querySelector('system-events-page') !== null, r1.querySelector('nav[aria-label="平台排障"] [aria-current="page"]')?.textContent?.trim()]).toEqual([null, true, '内部异常记录']);
    setPerms(['config:view']); await p1.updateComplete;
    expect([r1.querySelector('nav a[href*="internal-events"]'), r1.querySelector('system-events-page'), r1.querySelector('app-empty-state')?.getAttribute('title')]).toEqual([null, null, '无权读取内部异常记录']);
    p1.remove(); fetch.mockClear();

    const evId = '8a3957d6-0fad-4ea8-8a74-3f5b5a8e7b44';
    const p2 = await mount(['audit:view'], `observations&section=internal-events&event=${evId}`);
    expect([p2.shadowRoot!.querySelector('agent-sandbox-status-page') !== null, new URL(location.href).searchParams.get('event'), fetch.mock.calls.length]).toEqual([true, evId, 0]);
    setPerms(['config:view', 'chat:view']);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/platform/system-events/' + evId, expect.anything()));
    expect(p2.shadowRoot!.querySelector('system-events-page')).not.toBeNull();
  });
});
