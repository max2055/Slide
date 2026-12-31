import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setFormatSettings } from '../format-config.js';
import { cleanupMounted, mountLit, settle } from '../../../testing/test-harness.ts';

const mocks = vi.hoisted(() => ({ get: vi.fn(), toast: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ apiClient: { get: mocks.get } }));
vi.mock('../components/app-toast-container.js', () => ({ showToast: mocks.toast }));
import './system-audit.js';

describe('system audit page', () => {
  beforeEach(() => {
    mocks.get.mockResolvedValue({
      items: [{
        id: 'audit-1', eventType: 'system_operation', level: 'info', userId: '7', username: 'alice',
        action: 'PATCH /api/users/:id', resourceType: 'users', resourceId: '42',
        details: { method: 'PATCH', statusCode: 204 }, clientIp: '127.0.0.1', result: 'success', timestamp: 1_788_000_000_000,
      }],
      total: 1,
    });
  });

  afterEach(() => {
    cleanupMounted(); localStorage.clear(); setFormatSettings({});
    vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.clearAllMocks();
  });

  async function renderPage() {
    const { el } = await mountLit('system-audit-page');
    await new Promise((r) => setTimeout(r, 0)); await settle(el as any);
    return el;
  }

  it('loads and renders system audit records with semantic event badges and unified detail trigger', async () => {
    mocks.get.mockResolvedValueOnce({
      items: [
        { id: 'audit-1', eventType: 'system_operation', level: 'info', userId: '7', username: 'alice', action: 'PATCH /api/users/:id', resourceType: 'users', resourceId: '42', details: { method: 'PATCH', statusCode: 204 }, clientIp: '127.0.0.1', result: 'success', timestamp: 1_788_000_000_000 },
        { id: 'audit-2', eventType: 'permission_denied', level: 'warning', userId: '8', username: 'bob', action: 'DELETE /api/instances/4', resourceType: 'instance', resourceId: '4', clientIp: '10.0.0.2', result: 'failure', timestamp: 1_788_000_001_000 },
      ],
      total: 2,
    });
    const page = await renderPage();
    expect(mocks.get).toHaveBeenCalledWith('/audit/logs', { params: expect.objectContaining({ limit: 50, offset: 0 }) });
    for (const text of ['PATCH /api/users/:id', 'alice', '127.0.0.1', '查看详情']) expect(page.shadowRoot?.textContent).toContain(text);
    const rows = page.shadowRoot!.querySelectorAll('tbody tr');
    expect(rows[0].querySelector('app-badge')?.getAttribute('variant')).toBe('muted');
    expect(rows[1].querySelector('app-badge')?.getAttribute('variant')).toBe('danger');
    expect(page.shadowRoot!.querySelector('thead th:last-child')?.textContent?.trim()).toBe('详情');
  });

  it('S03 uses display preferences while preserving the recorded audit instant', async () => {
    const instant = new Date(1_788_000_000_000), storageKey = 'slide.control.settings.v1:default';
    vi.spyOn(Date, 'now').mockReturnValue(instant.getTime() + 60 * 60_000);
    vi.stubGlobal('localStorage', window.localStorage);
    localStorage.setItem(storageKey, JSON.stringify({ defaultPageSize: 10 }));
    setFormatSettings({ locale: 'zh-CN', dateFormat: 'relative', timezone: 'Asia/Tokyo' });
    const page = await renderPage();
    const timeEl = () => page.shadowRoot!.querySelector('tbody td time');

    expect(mocks.get).toHaveBeenLastCalledWith('/audit/logs', { params: expect.objectContaining({ limit: 10, offset: 0 }) });
    expect([timeEl()?.textContent, timeEl()?.getAttribute('datetime'), timeEl()?.getAttribute('title')]).toEqual(['1小时前', instant.toISOString(), instant.toISOString()]);

    setFormatSettings({ locale: 'zh-CN', dateFormat: 'absolute', timezone: 'Asia/Tokyo' });
    window.dispatchEvent(new Event('slide-settings-applied'));
    await settle(page as any);
    expect(timeEl()?.textContent).toBe(instant.toLocaleString('zh-CN', { timeZone: 'Asia/Tokyo' }));
    expect(mocks.get).toHaveBeenCalledTimes(1);

    localStorage.setItem(storageKey, JSON.stringify({ defaultPageSize: 20 }));
    window.dispatchEvent(new Event('slide-settings-applied'));
    await settle(page as any);
    expect(mocks.get).toHaveBeenLastCalledWith('/audit/logs', { params: expect.objectContaining({ limit: 20, offset: 0 }) });
  });

  it('submits keyword, operation type, and time filters', async () => {
    const page = await renderPage(), root = page.shadowRoot!;
    const set = (el: HTMLInputElement | HTMLSelectElement, val: string, evt = 'input') => { el.value = val; el.dispatchEvent(new Event(evt)); };
    const dates = root.querySelectorAll<HTMLInputElement>('input[type="datetime-local"]');
    set(root.querySelector<HTMLInputElement>('input[type="search"]')!, 'alice');
    set(root.querySelector<HTMLSelectElement>('select')!, 'system_operation', 'change');
    set(dates[0], '2026-09-01T08:00'); set(dates[1], '2026-09-04T18:00');
    root.querySelector<HTMLButtonElement>('.btn-primary')!.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(mocks.get).toHaveBeenLastCalledWith('/audit/logs', { params: expect.objectContaining({
      keyword: 'alice', eventType: 'system_operation',
      startTime: new Date('2026-09-01T08:00').toISOString(), endTime: new Date('2026-09-04T18:00').toISOString(),
    }) });
  });
});
