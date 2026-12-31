import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupMounted, mountLit } from '../../../testing/test-harness.ts';

const mocks = vi.hoisted(() => ({ get: vi.fn(), toast: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ apiClient: { get: mocks.get } }));
vi.mock('../components/app-toast-container.js', () => ({ showToast: mocks.toast }));
import './audit-center.js';

async function renderAt(path: string) {
  window.history.replaceState({}, '', path);
  const { el } = await mountLit<HTMLElement & { updateComplete: Promise<unknown> }>('audit-center-page');
  await new Promise((r) => setTimeout(r, 0));
  return el;
}

describe('audit center & navigation regressions', () => {
  beforeEach(() => {
    mocks.get.mockImplementation(async (p: string) => (p === '/agent/security/audit' ? { records: [], nextCursor: null } : { items: [], total: 0 }));
  });
  afterEach(() => { cleanupMounted(); window.history.replaceState({}, '', '/'); vi.restoreAllMocks(); vi.clearAllMocks(); });

  it('opens system audit by default, switches to Agent audit, and restores sub-tab from URL', async () => {
    const page = await renderAt('/audit');
    const tabs = page.shadowRoot!.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    expect([...tabs].map((t) => t.textContent?.trim())).toEqual(['系统审计', 'Agent 审计']);
    expect(page.shadowRoot!.querySelector('system-audit-page')).not.toBeNull();
    tabs[1].click(); await page.updateComplete;
    expect(new URL(window.location.href).searchParams.get('view')).toBe('agent');
    expect(page.shadowRoot!.querySelector('agent-tool-audit-page')).not.toBeNull();

    cleanupMounted();
    const restored = await renderAt('/audit?view=agent');
    expect(restored.shadowRoot!.querySelector('.tab.active')?.textContent?.trim()).toBe('Agent 审计');
  });

  it('MAX-447 restores default content for missing or invalid view on popstate', async () => {
    const page = await renderAt('/audit?view=agent');
    for (const path of ['/audit', '/audit?view=unknown']) {
      window.history.replaceState({}, '', path);
      window.dispatchEvent(new PopStateEvent('popstate'));
      await page.updateComplete;
      expect(page.shadowRoot!.querySelector('system-audit-page')).not.toBeNull();
      expect(page.shadowRoot!.querySelector('[aria-selected="true"]')?.textContent).toContain('系统审计');
    }
  });

  it('MAX-450 only pushes history for a changed view', async () => {
    const page = await renderAt('/audit');
    const push = vi.spyOn(window.history, 'pushState');
    const tabs = page.shadowRoot!.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    tabs[0].click(); tabs[1].click(); tabs[1].click();
    expect(push).toHaveBeenCalledTimes(1);
  });

  it('hosts a single refresh button in the tab bar that refreshes the active embedded audit view', async () => {
    const page = await renderAt('/audit');
    const refreshBtn = page.shadowRoot!.querySelector<HTMLButtonElement>('.center-tabs-row .btn-refresh')!;
    const sysView = page.shadowRoot!.querySelector('system-audit-page')!;
    expect(refreshBtn).not.toBeNull();
    expect(sysView.shadowRoot!.querySelector('.btn-refresh')).toBeNull();
    mocks.get.mockClear();
    refreshBtn.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(mocks.get).toHaveBeenCalledWith('/audit/logs', expect.anything());

    page.shadowRoot!.querySelectorAll<HTMLButtonElement>('[role="tab"]')[1].click();
    await page.updateComplete; await new Promise((r) => setTimeout(r, 0));
    const agentView = page.shadowRoot!.querySelector('agent-tool-audit-page')!;
    expect(agentView.shadowRoot!.querySelector('.btn-refresh')).toBeNull();
    mocks.get.mockClear();
    refreshBtn.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(mocks.get).toHaveBeenCalledWith('/agent/security/audit', expect.anything());
  });
});
