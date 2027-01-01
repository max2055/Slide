import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { isSessionExpiryInProgress } = vi.hoisted(() => ({ isSessionExpiryInProgress: vi.fn(() => false) }));
vi.mock('../../../api/index.js', () => ({ isSessionExpiryInProgress }));
import { showToast, ToastContainer } from './app-toast-container.js';

const mount = async () => {
  const c = document.createElement('app-toast-container') as ToastContainer;
  document.body.append(c); await c.updateComplete; return c;
};
const msgs = (c: ToastContainer) => [...c.shadowRoot!.querySelectorAll('.toast__msg')].map(el => el.textContent);

beforeEach(() => { vi.useFakeTimers(); isSessionExpiryInProgress.mockReturnValue(false); });
afterEach(() => { document.body.replaceChildren(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('MAX-656 / #419 Toast lifecycle', () => {
  it('warns when unmounted, accepts pre-render toasts, isolates unmount/reconnect/rebuilt/multi-container routing, and ignores stale renders', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    showToast('尚未挂载');
    expect(warn).toHaveBeenCalledWith('showToast: app-toast-container not yet mounted'); expect(vi.getTimerCount()).toBe(0);

    const c0 = document.createElement('app-toast-container') as ToastContainer;
    document.body.append(c0); showToast('同步连接提示'); await c0.updateComplete;
    expect(msgs(c0)).toEqual(['同步连接提示']);

    const add0 = vi.spyOn(c0, 'addToast'); c0.remove(); warn.mockClear();
    showToast('卸载后提示'); expect([add0.mock.calls.length, warn.mock.calls.length, vi.getTimerCount()]).toEqual([0, 1, 0]);

    // Reconnect clears old notifications
    document.body.append(c0); showToast('重连通知'); await c0.updateComplete;
    expect(msgs(c0)).toEqual(['重连通知']); c0.remove();

    // Rebuilt container & multi-container fallback routing
    const c1 = await mount(); add0.mockClear();
    showToast('重建通知', 'success'); await c1.updateComplete;
    expect([msgs(c1), add0.mock.calls.length]).toEqual([['重建通知'], 0]);
    const c2 = await mount();
    showToast('第二容器'); await c2.updateComplete;
    expect([msgs(c1), msgs(c2)]).toEqual([['重建通知'], ['第二容器']]);
    c2.remove(); showToast('第一容器恢复'); await c1.updateComplete;
    expect(msgs(c1)).toContain('第一容器恢复');
    document.body.append(c2); c1.remove(); showToast('交替卸载'); await c2.updateComplete;
    expect(msgs(c2)).toEqual(['交替卸载']);
    c2.remove();

    // Older disconnect + delayed first render cannot replace newer reference
    const stale = document.createElement('app-toast-container') as ToastContainer;
    document.body.append(stale); stale.remove();
    const fresh = await mount(); await stale.updateComplete;
    showToast('新引用保留'); await fresh.updateComplete;
    expect(msgs(fresh)).toEqual(['新引用保留']);
  });

  it('clears auto/exit/manual timers, enforces 5-toast limit, and suppresses error toasts during session expiry', async () => {
    const c = await mount();
    showToast('等待自动关闭'); expect(vi.getTimerCount()).toBe(1);
    c.remove(); expect(vi.getTimerCount()).toBe(0);
    document.body.append(c); showToast('正在退出');
    await vi.advanceTimersByTimeAsync(3000);
    expect([c.shadowRoot!.querySelector('.toast--exit') !== null, vi.getTimerCount()]).toEqual([true, 1]);
    c.remove(); expect(vi.getTimerCount()).toBe(0);
    await vi.runAllTimersAsync(); await c.updateComplete; expect(msgs(c)).toEqual([]);
    c.addToast('断开时直接调用'); expect(vi.getTimerCount()).toBe(0);

    // Manual dismiss cancels auto-dismiss without extra timers
    document.body.append(c); showToast('手动关闭'); await c.updateComplete;
    const close = c.shadowRoot!.querySelector('button')!; close.click(); close.click();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(200); expect([msgs(c), vi.getTimerCount()]).toEqual([[], 0]);

    // 5-toast eviction cap + timer cleanup
    for (let i = 0; i < 7; i++) showToast(`通知 ${i}`);
    await c.updateComplete;
    expect([msgs(c), vi.getTimerCount()]).toEqual([['通知 6', '通知 5', '通知 4', '通知 3', '通知 2'], 5]);
    await vi.advanceTimersByTimeAsync(3200); expect([msgs(c), vi.getTimerCount()]).toEqual([[], 0]);

    // Session expiry suppresses error toasts only
    isSessionExpiryInProgress.mockReturnValue(true);
    showToast('会话错误', 'error'); showToast('仍可提示', 'info'); await c.updateComplete;
    expect(msgs(c)).toEqual(['仍可提示']);
  });

  it('does not leave exiting toasts stuck on hover/focus and keeps container clear of floating icon', async () => {
    const c = await mount();
    const cssText = c.shadowRoot!.querySelector('style')?.textContent ?? '';
    expect(cssText).toMatch(/\.toast-container\s*\{[^}]*bottom:\s*82px/);
    expect(cssText).toMatch(/\.toast--exit\s*\{[^}]*pointer-events:\s*none/);

    showToast('样式已切换', 'success');
    await c.updateComplete;
    await vi.advanceTimersByTimeAsync(3000);
    await c.updateComplete;

    const exiting = c.shadowRoot!.querySelector('.toast--exit')!;
    expect(exiting).not.toBeNull();
    exiting.dispatchEvent(new Event('mouseenter'));
    exiting.dispatchEvent(new Event('focusin', { bubbles: true }));
    exiting.dispatchEvent(new Event('mouseleave'));
    exiting.dispatchEvent(new Event('focusout', { bubbles: true }));
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(200);
    await c.updateComplete;
    expect(msgs(c)).toEqual([]);
    expect(c.shadowRoot!.querySelectorAll('.toast').length).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    // Also guard manual close followed by pointer enter/leave during exit
    showToast('手动退出提示', 'info');
    await c.updateComplete;
    c.shadowRoot!.querySelector('button')!.click();
    await c.updateComplete;
    const manualExit = c.shadowRoot!.querySelector('.toast--exit')!;
    expect(manualExit).not.toBeNull();
    manualExit.dispatchEvent(new Event('mouseenter'));
    manualExit.dispatchEvent(new Event('mouseleave'));
    await vi.advanceTimersByTimeAsync(200);
    await c.updateComplete;
    expect(c.shadowRoot!.querySelectorAll('.toast').length).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
