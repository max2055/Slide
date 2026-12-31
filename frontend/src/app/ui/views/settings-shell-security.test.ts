import { afterEach, describe, expect, it, vi } from 'vitest';
import './settings-shell.js';
import { SettingsShell } from './settings-shell.js';
import { apiClient } from '../../../api/index.ts';
import { canAccessSettingsItem, canAccessSettingsView, permissionMatches, settingsItemById, visibleSettingsViews } from '../settings-navigation.ts';
import { deferred, jsonResponse } from '../../../testing/test-harness.ts';

const flush = async (el: { updateComplete: Promise<unknown> }) => { await new Promise(r => setTimeout(r, 0)); await el.updateComplete; };

describe('settings navigation and routing', () => {
  afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); localStorage.clear(); history.replaceState({}, '', '/'); });

  async function renderAt(path: string, permissions: string[]) {
    history.replaceState({}, '', path);
    localStorage.setItem('permissions', JSON.stringify(permissions));
    const el = new SettingsShell();
    apiClient.setToken('test-token');
    vi.spyOn(apiClient, 'fetchResponseWithAuth').mockImplementation(async p => p === '/api/auth/permissions' ? jsonResponse(permissions) : new Response(null, { status: 503 }));
    document.body.append(el); await flush(el); return el;
  }

  it('evaluates permission matching and fail-closed navigation matrices (#423)', () => {
    expect([permissionMatches(null, 'admin:*'), permissionMatches(null), permissionMatches(new Set(['*']), 'admin:*'), permissionMatches(new Set(['ai:*']), 'ai:view')]).toEqual([false, true, true, true]);
    for (const [grants, users, policy, budget] of [
      [null, false, false, false], [[], false, false, false], [['ai:view'], false, true, false],
      [['admin:*'], true, false, true], [['*'], true, true, true],
    ] as const) {
      const perms = grants === null ? null : new Set<string>(grants);
      expect([canAccessSettingsItem(settingsItemById('users')!, perms), visibleSettingsViews(settingsItemById('security')!, perms).some(v => v.id === 'policy'), canAccessSettingsView('investigation', 'budget', perms), permissionMatches(perms, 'admin:*')]).toEqual([users, policy, budget, users]);
    }
  });

  it.each([null, '{', '{}', '[1]', '["*"]'])('does not mount restricted views from cache %s before a real response', async cache => {
    history.replaceState({}, '', '/settings/access/users?view=accounts');
    if (cache !== null) localStorage.setItem('permissions', cache);
    vi.spyOn(apiClient, 'getToken').mockReturnValue('test-token');
    const d = deferred<Response>(); vi.spyOn(apiClient, 'fetchResponseWithAuth').mockReturnValue(d.promise);
    const el = document.createElement('settings-shell') as HTMLElement & { updateComplete: Promise<unknown> };
    document.body.append(el); await el.updateComplete;
    expect([el.shadowRoot!.querySelector('users-management'), el.shadowRoot!.querySelector('app-empty-state')?.getAttribute('title')]).toEqual([null, '权限加载中']);
    d.resolve(jsonResponse(['admin:*'])); await flush(el);
    expect(el.shadowRoot!.querySelector('users-management')).not.toBeNull();
    window.dispatchEvent(new CustomEvent('slide-permissions-loaded', { detail: { permissions: [] } }));
    await el.updateComplete;
    expect(el.shadowRoot!.querySelector('users-management, rbac-admin-page')).toBeNull();
  });

  it.each(['revoke', 'disconnect', 'session'])('discards late permission responses after %s', async change => {
    history.replaceState({}, '', '/settings/access/users');
    vi.spyOn(apiClient, 'getToken').mockReturnValue('test-token');
    const d = deferred<Response>(); vi.spyOn(apiClient, 'fetchResponseWithAuth').mockReturnValue(d.promise);
    const el = document.createElement('settings-shell') as HTMLElement & { updateComplete: Promise<unknown> };
    document.body.append(el); await el.updateComplete;
    if (change === 'revoke') window.dispatchEvent(new CustomEvent('slide-permissions-loaded', { detail: { permissions: [] } }));
    if (change === 'disconnect') el.remove();
    if (change === 'session') window.dispatchEvent(new Event('slide-session-expired'));
    d.resolve(jsonResponse(['admin:*'])); await flush(el);
    expect(el.shadowRoot!.querySelector('users-management')).toBeNull();
  });

  it('keeps failed permission loads closed with retry, and clears views on revocation/malformed updates/expiry', async () => {
    history.replaceState({}, '', '/settings/access/users'); localStorage.setItem('permissions', '["*"]');
    vi.spyOn(apiClient, 'getToken').mockReturnValue('test-token');
    vi.spyOn(apiClient, 'fetchResponseWithAuth').mockImplementation(async () => new Response(null, { status: 503 }))
      .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(jsonResponse(['admin:*']));
    const e1 = document.createElement('settings-shell') as HTMLElement & { updateComplete: Promise<unknown> };
    document.body.append(e1); await flush(e1);
    expect([e1.shadowRoot!.querySelector('users-management'), e1.shadowRoot!.querySelector('app-empty-state')?.getAttribute('title')]).toEqual([null, '权限不可用']);
    e1.shadowRoot!.querySelector<HTMLButtonElement>('main button')!.click(); await flush(e1);
    expect(e1.shadowRoot!.querySelector('users-management')).not.toBeNull();
    e1.remove(); vi.restoreAllMocks();

    const e2 = await renderAt('/settings/ai/security?view=sandbox', ['audit:view', 'ai:view']);
    expect(e2.shadowRoot!.querySelector('agent-sandbox-status-page')).not.toBeNull();
    window.dispatchEvent(new CustomEvent('slide-permissions-loaded', { detail: { permissions: ['ai:view'] } })); await e2.updateComplete;
    expect([e2.shadowRoot!.querySelector('agent-sandbox-status-page'), e2.shadowRoot!.querySelector('agent-security-policy-page') !== null]).toEqual([null, true]);
    window.dispatchEvent(new CustomEvent('slide-permissions-loaded', { detail: { permissions: ['*', 1] } })); await e2.updateComplete;
    expect(e2.shadowRoot!.querySelector('agent-security-policy-page')).toBeNull();
    window.dispatchEvent(new CustomEvent('slide-permissions-loaded', { detail: { permissions: ['ai:view'] } })); await e2.updateComplete;
    window.dispatchEvent(new Event('slide-session-expired')); await e2.updateComplete;
    expect(e2.shadowRoot!.querySelector('agent-security-policy-page')).toBeNull();
  });

  it('renders 3 non-clickable groups, redirects root & legacy routes, filters tabs/groups, gates profiles, and syncs popstate', async () => {
    const e1 = await renderAt('/settings?source=menu', ['*']);
    expect([...e1.shadowRoot!.querySelectorAll('.settings-group__label')].map(n => n.textContent)).toEqual(['平台设置', 'AI 与 Agent', '访问与安全']);
    expect([e1.shadowRoot!.querySelectorAll('.settings-group__label button').length, location.pathname, new URL(location.href).searchParams.get('source')]).toEqual([0, '/settings/platform/branding', 'menu']);
    expect(e1.shadowRoot!.querySelector('nav')!.textContent).toContain('HertzBeat 集成');
    expect(e1.shadowRoot!.querySelector('nav')!.textContent).not.toContain('评分权重');
    e1.remove();

    const e2 = await renderAt('/settings/monitoring/hertzbeat', ['config:view']);
    expect(location.pathname).toBe('/settings/platform/hertzbeat');
    expect(e2.shadowRoot!.querySelector('nav')!.textContent).toContain('HertzBeat 集成');
    expect(e2.shadowRoot!.querySelector('nav')!.textContent).not.toMatch(/评分权重|监控模板/);
    expect(e2.shadowRoot!.querySelector('scoring-settings-page, metric-settings, template-library')).toBeNull();
    e2.remove();

    const e3 = await renderAt('/scoring-settings?instance=42', ['config:view']);
    expect([location.pathname, new URL(location.href).searchParams.get('instance'), new URL(location.href).searchParams.get('view')]).toEqual(['/settings/platform/hertzbeat', '42', null]);
    e3.remove();

    const e4 = await renderAt('/agent-sessions?source=legacy', ['ai:view']);
    window.dispatchEvent(new CustomEvent('slide-permissions-loaded', { detail: { permissions: ['ai:view'] } })); await e4.updateComplete;
    expect([location.pathname, new URL(location.href).searchParams.get('source'), e4.shadowRoot!.querySelector('agent-sessions-page') !== null]).toEqual(['/settings/ai/sessions', 'legacy', true]);
    expect([...e4.shadowRoot!.querySelectorAll('.settings-item')].some(n => n.textContent?.includes('Agent 会话'))).toBe(true);
    e4.remove();

    const e5 = await renderAt('/settings/ai/security?view=policy', ['ai:view']);
    expect([new URL(location.href).searchParams.get('view'), e5.shadowRoot!.querySelector('agent-security-policy-page') !== null]).toEqual(['policy', true]);
    expect(e5.shadowRoot!.textContent).not.toMatch(/沙箱配置|用户与权限|登录安全|Agent 审计/);
    e5.remove();

    const e6 = await renderAt('/settings/ai/profiles', ['chat:view']);
    expect([e6.shadowRoot!.querySelector('investigation-profiles-page'), e6.shadowRoot!.querySelector('app-empty-state')?.getAttribute('title')]).toEqual([null, '无权访问']);
    e6.remove();

    const e6b = await renderAt('/settings/ai/budget', ['ai:view']);
    expect([e6b.shadowRoot!.querySelector('investigation-governance-page'), e6b.shadowRoot!.querySelector('app-empty-state')?.getAttribute('title')]).toEqual([null, '无权访问']);
    e6b.remove();

    const e6c = await renderAt('/settings/ai/budget', ['ai:view', 'config:manage']);
    expect([location.pathname, new URL(location.href).searchParams.get('view'), e6c.shadowRoot!.querySelector('investigation-governance-page')?.getAttribute('kind') ?? (e6c.shadowRoot!.querySelector('investigation-governance-page') as any)?.kind]).toEqual(['/settings/ai/investigation', 'budget', 'budget']);
    e6c.remove();

    const e7 = await renderAt('/settings/ai/capabilities?view=skills', ['ai:view']);
    [...e7.shadowRoot!.querySelectorAll<HTMLButtonElement>('.content-tab')].find(b => b.textContent?.trim() === '工具')!.click(); await e7.updateComplete;
    expect(new URL(location.href).searchParams.get('view')).toBe('tools');
    history.replaceState({}, '', '/settings/ai/capabilities?view=skills');
    window.dispatchEvent(new PopStateEvent('popstate')); await e7.updateComplete;
    expect(e7.shadowRoot!.querySelector('.content-tab.active')?.textContent?.trim()).toBe('技能');
  });
});
