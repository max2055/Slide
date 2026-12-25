import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deferred } from '../../../testing/test-harness.ts';

const mocks = vi.hoisted(() => ({ get: vi.fn(), permissions: vi.fn(), put: vi.fn(), toast: vi.fn() }));
vi.mock('../../../api/index.js', () => ({
  apiClient: { get: mocks.get, put: mocks.put, getToken: () => localStorage.getItem('token'), getSessionContext: () => 1 },
}));
vi.mock('../components/app-toast-container.js', () => ({ showToast: mocks.toast }));

import './agent-sandbox-status.js';

type Page = HTMLElement & { updateComplete: Promise<unknown> };
const statusResponse = () => ({
  configured: true, reachable: true,
  status: {
    status: 'ok', activeJobs: 0, maxConcurrentJobs: 4,
    daemon: { checkedAt: new Date().toISOString(), reachable: true, rootless: true },
    policy: { network: 'none', rootFilesystem: 'read-only', user: '65532:65532', capabilities: 'none', noNewPrivileges: true, runtimes: ['node'], limits: {} },
    recentJobs: [],
  },
});
const tick = async (p: Page) => { await new Promise(r => setTimeout(r, 0)); await p.updateComplete; };

async function render(enabled = false, statusOnly = false, configReason?: string): Promise<Page> {
  mocks.get.mockImplementation(async (path: string) => {
    if (path === '/auth/permissions') return mocks.permissions();
    if (path.endsWith('/config')) return { enabled, reasonCode: configReason ?? (enabled ? 'SANDBOX_ENABLED' : 'SANDBOX_DISABLED') };
    return statusResponse();
  });
  const page = document.createElement('agent-sandbox-status-page') as Page;
  page.toggleAttribute('status-only', statusOnly);
  document.body.append(page); await page.updateComplete; await tick(page);
  return page;
}

describe('Agent Sandbox global setting', () => {
  beforeEach(() => {
    mocks.get.mockReset(); mocks.put.mockReset(); mocks.toast.mockReset();
    mocks.permissions.mockReset().mockImplementation(async () => JSON.parse(localStorage.getItem('permissions') ?? '[]'));
    localStorage.setItem('permissions', JSON.stringify(['*']));
    localStorage.setItem('token', 'sandbox-test-session');
  });
  afterEach(() => { document.body.replaceChildren(); localStorage.clear(); });

  it('loads state, requires confirmation to enable, disables directly, and handles update/503 errors', async () => {
    const dSave = deferred<unknown>();
    mocks.put.mockImplementationOnce(() => dSave.promise);
    const p1 = await render(false); const r1 = p1.shadowRoot!;
    const t1 = r1.querySelector<HTMLInputElement>('[data-action="sandbox-toggle"]')!;
    expect(mocks.get).toHaveBeenCalledWith('/agent/security/sandbox/config');
    expect(r1.textContent).toMatch(/Agent 沙箱代码执行.*不会直接运行在宿主机/s);
    expect([t1.checked, t1.disabled]).toEqual([false, false]);

    t1.click(); await p1.updateComplete;
    expect(mocks.put).not.toHaveBeenCalled();
    expect(r1.querySelector<HTMLElement & { open: boolean }>('app-dialog')?.open).toBe(true);
    const confirm = r1.querySelector<HTMLButtonElement>('[data-action="confirm-enable"]')!;
    confirm.click(); r1.querySelector<HTMLButtonElement>('.btn-refresh')!.click(); confirm.click();
    expect(mocks.put).toHaveBeenCalledExactlyOnceWith('/agent/security/sandbox/config', { enabled: true });
    expect(mocks.get.mock.calls.filter(([p]) => p === '/agent/security/sandbox')).toHaveLength(2);
    expect(mocks.permissions).toHaveBeenCalledTimes(1);
    dSave.resolve({ enabled: true, reasonCode: 'SANDBOX_ENABLED' });
    await vi.waitFor(() => expect(t1.checked).toBe(true));
    p1.remove();

    // Disable immediately without confirmation
    mocks.put.mockReset().mockResolvedValue({ enabled: false, reasonCode: 'SANDBOX_DISABLED' });
    const p2 = await render(true);
    const t2 = p2.shadowRoot!.querySelector<HTMLInputElement>('[data-action="sandbox-toggle"]')!;
    t2.click(); await tick(p2);
    expect(mocks.put).toHaveBeenCalledWith('/agent/security/sandbox/config', { enabled: false });
    expect([p2.shadowRoot!.querySelector('app-dialog'), t2.checked]).toEqual([null, false]);
    p2.remove();

    // Update error retains state; 503 readiness reports reason
    mocks.put.mockRejectedValueOnce(new Error('HTTP detail'));
    const p3 = await render(true);
    const t3 = p3.shadowRoot!.querySelector<HTMLInputElement>('[data-action="sandbox-toggle"]')!;
    t3.click(); await tick(p3);
    expect(t3.checked).toBe(true);
    expect(mocks.toast).toHaveBeenCalledWith('更新 Agent Sandbox 设置失败', 'error');
    p3.remove();

    mocks.put.mockRejectedValueOnce(new Error('HTTP 503: {"reasonCode":"SANDBOX_NOT_READY"}'));
    const p4 = await render(false);
    p4.shadowRoot!.querySelector<HTMLInputElement>('[data-action="sandbox-toggle"]')!.click(); await p4.updateComplete;
    p4.shadowRoot!.querySelector<HTMLButtonElement>('[data-action="confirm-enable"]')!.click(); await tick(p4);
    expect(mocks.toast).toHaveBeenCalledWith('Sandbox Controller 未就绪，请检查 Controller 地址、rootless Docker 和运行时镜像', 'error');
  });

  it('gates controls for non-admins, links status-only view, refreshes live grants, and discards stale config/grant reads (#MAX-732)', async () => {
    localStorage.setItem('permissions', JSON.stringify(['audit:view']));
    const pNon = await render(false);
    expect(mocks.get).not.toHaveBeenCalledWith('/agent/security/sandbox/config');
    expect(pNon.shadowRoot?.querySelector('[data-action="sandbox-toggle"]')).toBeNull();
    pNon.remove();

    // status-only links to config route & reacts to permission event
    localStorage.setItem('permissions', JSON.stringify(['*'])); mocks.get.mockReset();
    const pStat = await render(false, true); const rStat = pStat.shadowRoot!;
    expect(rStat.querySelector('a')?.getAttribute('href')).toBe('/settings/ai/security?view=sandbox');
    expect(mocks.get).not.toHaveBeenCalledWith('/agent/security/sandbox/config');
    window.dispatchEvent(new CustomEvent('slide-permissions-loaded', { detail: { permissions: ['audit:view'] } }));
    await pStat.updateComplete;
    expect(rStat.querySelector('a')).toBeNull(); expect(rStat.textContent).toContain('执行环境');
    expect(mocks.get).toHaveBeenCalledTimes(2);
    pStat.remove();

    // Uses current grants on entry & refresh
    mocks.get.mockReset(); mocks.permissions.mockReset().mockResolvedValue(['audit:view']);
    const pLive = await render(false, true); const rLive = pLive.shadowRoot!;
    const refLive = rLive.querySelector<HTMLButtonElement>('.btn-refresh')!;
    expect(rLive.querySelector('a')).toBeNull(); expect(rLive.textContent).toContain('执行环境');
    mocks.permissions.mockResolvedValueOnce(['audit:view', 'admin:*']);
    refLive.click(); await vi.waitFor(() => expect(rLive.querySelector('a')).not.toBeNull());
    refLive.click(); await vi.waitFor(() => expect(rLive.querySelector('a')).toBeNull());
    expect(mocks.permissions).toHaveBeenCalledTimes(3);
    expect(mocks.get).not.toHaveBeenCalledWith('/agent/security/sandbox/config');
    pLive.remove();

    // MAX-732: discards pending config read after revocation
    mocks.get.mockReset(); mocks.permissions.mockReset().mockImplementation(async () => JSON.parse(localStorage.getItem('permissions') ?? '[]'));
    const pRev = await render(); const rRev = pRev.shadowRoot!;
    const dCfg = deferred<unknown>();
    mocks.get.mockImplementation(async (path: string) => path === '/auth/permissions' ? mocks.permissions() : path.endsWith('/config') ? dCfg.promise : statusResponse());
    const refRev = rRev.querySelector<HTMLButtonElement>('.btn-refresh')!;
    refRev.click(); await vi.waitFor(() => expect(rRev.textContent).toContain('正在读取全局设置'));
    mocks.permissions.mockResolvedValue(['audit:view']);
    refRev.click(); await vi.waitFor(() => expect(mocks.permissions).toHaveBeenCalledTimes(3));
    expect(rRev.querySelector('.config-card')).toBeNull();
    dCfg.resolve({ enabled: false, reasonCode: 'SANDBOX_DISABLED' }); await tick(pRev);
    expect([rRev.querySelector('.config-card'), rRev.querySelector('[data-action="sandbox-toggle"]'), rRev.querySelector('app-dialog')]).toEqual([null, null, null]);
    expect(rRev.textContent).toContain('运行状态');
    expect(mocks.get.mock.calls.filter(([p]) => p === '/agent/security/sandbox')).toHaveLength(3);
    pRev.remove();

    // Permission reread failure hides management & ignores older grant
    mocks.permissions.mockReset(); const dGrant = deferred<string[]>();
    mocks.permissions.mockImplementationOnce(() => dGrant.promise);
    const pFail = await render(false, true); const rFail = pFail.shadowRoot!;
    expect(rFail.querySelector('a')).toBeNull();
    mocks.permissions.mockRejectedValueOnce(new Error('HTTP 503: unavailable'));
    rFail.querySelector<HTMLButtonElement>('.btn-refresh')!.click();
    await vi.waitFor(() => expect(mocks.permissions).toHaveBeenCalledTimes(2));
    dGrant.resolve(['audit:view', 'admin:*']); await tick(pFail);
    expect(rFail.querySelector('a')).toBeNull(); expect(rFail.textContent).toContain('执行环境');
  });

  it('distinguishes unreadable vs unreachable vs unconfigured status, keeps runtime evidence on config error, and dismisses dialog on revocation', async () => {
    const p1 = await render(false, true); const r1 = p1.shadowRoot!;
    const ref1 = r1.querySelector<HTMLButtonElement>('.btn-refresh')!;
    expect(r1.querySelector('.metric')?.textContent).toContain('就绪');
    mocks.get.mockRejectedValueOnce(new Error('HTTP 503: unavailable'));
    ref1.click(); await vi.waitFor(() => expect(r1.querySelector('app-empty-state')?.getAttribute('title')).toBe('暂时无法读取沙箱状态'));
    expect(r1.textContent).not.toContain('Controller 未配置');
    mocks.get.mockResolvedValueOnce({ configured: true, reachable: false });
    ref1.click(); await vi.waitFor(() => expect(r1.querySelector('app-empty-state')?.getAttribute('title')).toBe('Sandbox Controller 不可达'));
    mocks.get.mockResolvedValueOnce({ configured: false, reachable: false });
    ref1.click(); await vi.waitFor(() => expect(r1.querySelector('app-empty-state')?.getAttribute('title')).toBe('Sandbox Controller 未配置'));
    p1.remove();

    const p2 = await render(false, false, 'SANDBOX_CONFIG_UNAVAILABLE');
    expect(p2.shadowRoot?.textContent).toMatch(/暂时无法读取全局设置.*运行状态|运行状态.*暂时无法读取全局设置/s);
    expect(p2.shadowRoot?.querySelector('[data-action="sandbox-toggle"]')).toBeNull();
    p2.remove();

    const p3 = await render(); const r3 = p3.shadowRoot!;
    r3.querySelector<HTMLInputElement>('[data-action="sandbox-toggle"]')!.click(); await p3.updateComplete;
    const confirm = r3.querySelector<HTMLButtonElement>('[data-action="confirm-enable"]')!;
    window.dispatchEvent(new CustomEvent('slide-permissions-loaded', { detail: { permissions: ['audit:view'] } }));
    confirm.click(); await p3.updateComplete;
    expect(mocks.put).not.toHaveBeenCalled();
    expect([r3.querySelector('app-dialog'), r3.querySelector('[data-action="sandbox-toggle"]')]).toEqual([null, null]);
    expect(r3.textContent).toContain('执行环境');
  });
});
