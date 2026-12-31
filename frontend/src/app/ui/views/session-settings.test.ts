import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupMounted, mountLit, settle } from '../../../testing/test-harness.ts';

const mocks = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn(), toast: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ apiClient: { get: mocks.get, put: mocks.put } }));
vi.mock('../components/app-toast-container.js', () => ({ showToast: mocks.toast }));
import './session-settings.js';

const POLICY = { idleTimeoutMinutes: 10_080, minIdleTimeoutMinutes: 5, maxIdleTimeoutMinutes: 43_200 };

async function renderPage() {
  mocks.get.mockResolvedValueOnce(POLICY);
  const { el } = await mountLit('session-settings-page');
  await new Promise((r) => setTimeout(r, 0));
  await settle(el as any);
  return el;
}

const setMinutes = (page: HTMLElement, val: string) => {
  const input = page.shadowRoot!.querySelector<HTMLInputElement>('input')!;
  input.value = val;
  input.dispatchEvent(new Event('input'));
  return input;
};

describe('session settings', () => {
  beforeEach(() => { mocks.get.mockReset(); mocks.put.mockReset(); mocks.toast.mockReset(); });
  afterEach(() => cleanupMounted());

  it('shows the persisted inactivity policy and compatibility note', async () => {
    const page = await renderPage();
    expect(mocks.get).toHaveBeenCalledWith('/auth/session-config');
    expect(page.shadowRoot?.querySelector<HTMLInputElement>('input[type="number"]')?.value).toBe('10080');
    expect(page.shadowRoot?.textContent).toContain('下一次成功续期后使用新设置');
  });

  it('keeps a failed load visible and retries with the server policy', async () => {
    mocks.get.mockRejectedValueOnce(new Error('unavailable'));
    const page = await renderPage();
    expect(page.shadowRoot?.querySelector('[role="alert"]')?.textContent).toContain('加载登录安全设置失败');
    const retry = page.shadowRoot!.querySelector<HTMLButtonElement>('button')!;
    retry.click(); retry.click();
    await new Promise((r) => setTimeout(r, 0)); await settle(page as any);
    expect(mocks.get).toHaveBeenCalledTimes(2);
    expect(page.shadowRoot?.querySelector<HTMLInputElement>('input')?.value).toBe('10080');
  });

  it('preserves loaded limits and edits after a failed save', async () => {
    mocks.put.mockRejectedValue(new Error('unavailable'));
    const page = await renderPage(), input = setMinutes(page, '120');
    const save = page.shadowRoot!.querySelector<HTMLButtonElement>('button[slot="footer"]')!;
    save.click(); save.click();
    await new Promise((r) => setTimeout(r, 0)); await settle(page as any);
    expect(mocks.put).toHaveBeenCalledTimes(1);
    expect([input.value, input.min, input.max, input.disabled]).toEqual(['120', '5', '43200', false]);
    expect(mocks.toast).toHaveBeenCalledWith('保存登录安全设置失败', 'error');
  });

  it('validates the server-provided range before saving', async () => {
    const page = await renderPage();
    setMinutes(page, '4');
    page.shadowRoot?.querySelector<HTMLButtonElement>('button[slot="footer"]')?.click();
    await settle(page as any);
    expect(mocks.put).not.toHaveBeenCalled();
    expect((page.shadowRoot?.querySelector('app-form-field') as HTMLElement & { error: string }).error).toBe('请输入 5 到 43200 之间的整数');
  });

  it('saves an integer timeout and renders the authoritative response', async () => {
    mocks.put.mockResolvedValue({ ...POLICY, idleTimeoutMinutes: 120 });
    const page = await renderPage(), input = setMinutes(page, '120');
    page.shadowRoot?.querySelector<HTMLButtonElement>('button[slot="footer"]')?.click();
    await new Promise((r) => setTimeout(r, 0)); await settle(page as any);
    expect(mocks.put).toHaveBeenCalledWith('/auth/session-config', { idleTimeoutMinutes: 120 });
    expect(input.value).toBe('120');
    expect(mocks.toast).toHaveBeenCalledWith('登录安全设置已保存', 'success');
  });
});
