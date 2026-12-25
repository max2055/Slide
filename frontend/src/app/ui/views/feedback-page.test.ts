import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppDataTable } from '../components/app-data-table.js';
import { deferred, jsonResponse } from '../../../testing/test-harness.ts';

const mocks = vi.hoisted(() => ({ read: vi.fn(), getSessionContext: vi.fn(), getToken: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() }));
vi.mock('../../../api/index.js', async orig => ({ ...await orig<typeof import('../../../api/index.js')>(), apiClient: mocks, authFetch: mocks.read }));
import './feedback-page.js';

const feedback = {
  id: 3, title: '连接页报错',
  description: '用户在连接页保存配置时看到错误提示，重新加载页面后配置仍未保存，并且连续重试会重复出现相同错误，需要开发者检查保存接口。',
  source: 'agent', status: 'pending', createdBy: 7, createdByUsername: 'alice',
  createdAt: '2026-09-04T00:00:00.000Z', updatedAt: '2026-09-04T01:00:00.000Z',
};

async function renderPage() {
  const el = document.createElement('feedback-page'); document.body.append(el);
  await vi.waitFor(() => expect(mocks.read).toHaveBeenCalledWith('/api/feedback', expect.objectContaining({ cache: 'no-store' })));
  await vi.waitFor(() => expect(el.shadowRoot?.querySelector('[data-read-results]')?.getAttribute('aria-busy')).toBe('false'));
  await el.shadowRoot?.querySelector<AppDataTable>('app-data-table')?.updateComplete;
  return el;
}

describe('feedback-page', () => {
  beforeEach(() => {
    document.body.innerHTML = ''; vi.resetAllMocks();
    mocks.getSessionContext.mockReturnValue(1); mocks.getToken.mockReturnValue('feedback-fixture');
    mocks.read.mockImplementation(() => Promise.resolve(jsonResponse({ feedback: [feedback] })));
    mocks.post.mockResolvedValue({ feedback });
    mocks.put.mockResolvedValue({ feedback: { ...feedback, status: 'accepted' } });
    mocks.delete.mockResolvedValue({ success: true });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn().mockResolvedValue(undefined) } });
  });

  it('handles empty/malformed responses, permission-change aborts, and 401/403/503 scope clearing', async () => {
    mocks.read.mockResolvedValueOnce(jsonResponse({ feedback: [] }));
    const r1 = (await renderPage()).shadowRoot!;
    expect(r1.querySelector('app-empty-state')?.getAttribute('title')).toBe('暂无问题反馈');
    mocks.read.mockResolvedValueOnce(jsonResponse({}));
    r1.querySelector<HTMLButtonElement>('.header-actions .btn-refresh')!.click();
    await vi.waitFor(() => expect(r1.querySelector('[role="alert"]')?.textContent).toContain('响应格式无效'));
    expect([r1.querySelector('app-empty-state'), r1.querySelector('app-data-table')]).toEqual([null, null]);
    document.body.innerHTML = '';

    for (const res of [jsonResponse({}, 401), jsonResponse({}, 403), jsonResponse({ error: 'SESSION_REFRESH_UNCONFIRMED' }, 503)]) {
      const r = (await renderPage()).shadowRoot!; expect(r.textContent).toContain(feedback.title);
      mocks.read.mockResolvedValueOnce(res);
      r.querySelector<HTMLButtonElement>('.header-actions .btn-refresh')!.click();
      await vi.waitFor(() => expect(r.querySelector('[role="alert"]')?.textContent).toContain('访问权限'));
      expect(r.textContent).not.toContain(feedback.title); expect(r.querySelector('time')).toBeNull();
      document.body.innerHTML = '';
    }

    const r3 = (await renderPage()).shadowRoot!;
    const oldRead = deferred<Response>(); mocks.read.mockReturnValueOnce(oldRead.promise);
    r3.querySelector<HTMLButtonElement>('.header-actions .btn-refresh')!.click();
    const signal = mocks.read.mock.lastCall?.[1].signal as AbortSignal;
    mocks.read.mockResolvedValueOnce(jsonResponse({}, 503));
    window.dispatchEvent(new CustomEvent('slide-permissions-loaded', { detail: { permissions: [] } }));
    expect(signal.aborted).toBe(true);
    await vi.waitFor(() => expect(r3.querySelector('[role="alert"]')?.textContent).toContain('HTTP 503'));
    oldRead.resolve(jsonResponse({ feedback: [feedback] })); await oldRead.promise;
    await vi.waitFor(() => expect(r3.querySelector('[role="alert"]')?.textContent).toContain('HTTP 503'));
    expect(r3.textContent).not.toContain(feedback.title); expect(r3.querySelector('time')).toBeNull();
  });

  it('renders Agent feedback, copies, updates status with provenance tracking, and executes create/edit/delete CRUD', async () => {
    const el = await renderPage(); const root = el.shadowRoot!;
    for (const s of ['问题反馈', '连接页报错', 'Agent', '未接收']) expect(root.textContent).toContain(s);
    expect(root.querySelector('.serial')?.textContent).toBe('3');
    const headers = [...root.querySelectorAll('app-data-table thead th')].map(h => h.textContent?.trim());
    expect(headers.indexOf('创建时间')).toBeGreaterThan(-1);
    expect(headers.indexOf('创建时间')).toBeLessThan(headers.indexOf('更新时间'));
    const cells = [...root.querySelectorAll('app-data-table tbody tr td')];
    expect(cells[6]?.textContent).toContain('2026'); expect(cells[6]?.textContent).not.toBe(cells[7]?.textContent);
    expect(root.querySelector('button[aria-label="编辑 连接页报错"]')).not.toBeNull();
    expect(root.querySelector('button[aria-label="删除 连接页报错"]')).not.toBeNull();

    // Copy + status update + provenance across 503 list refresh
    root.querySelector<HTMLButtonElement>('button[aria-label="复制 连接页报错 的问题描述"]')!.click();
    await vi.waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith(feedback.description));
    const status = root.querySelector<HTMLSelectElement>('select[aria-label="更新 连接页报错 的状态"]')!;
    status.value = 'accepted'; status.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(mocks.put).toHaveBeenCalledWith('/feedback/3', { title: feedback.title, description: feedback.description, status: 'accepted' }));
    await vi.waitFor(() => expect(root.querySelector('select.status-select--accepted')).not.toBeNull());

    const refresh = () => root.querySelector<HTMLButtonElement>('.header-actions .btn-refresh')!.click();
    mocks.read.mockResolvedValueOnce(jsonResponse({}, 503)); refresh();
    await vi.waitFor(() => expect(root.querySelector('.status-provenance')?.textContent).toBe('读取后已保存'));
    expect(root.querySelector('.status-provenance')?.closest('td')?.textContent).toContain('已接收');
    mocks.read.mockResolvedValueOnce(jsonResponse({ feedback: [{ ...feedback, status: 'accepted' }] }));
    root.querySelector<HTMLButtonElement>('[data-read-retry]')!.click();
    await vi.waitFor(() => expect(root.querySelector('select.status-select--accepted')).not.toBeNull());
    mocks.read.mockResolvedValueOnce(jsonResponse({}, 503)); refresh();
    await vi.waitFor(() => expect(root.querySelector('[role="alert"]')?.textContent).toContain('显示上次读取成功的记录'));
    expect([root.querySelector('.status-provenance'), mocks.put.mock.calls.length]).toEqual([null, 1]);
    el.remove();

    // Create + edit + delete
    mocks.read.mockClear();
    const el2 = await renderPage(); const r2 = el2.shadowRoot!;
    r2.querySelector<HTMLButtonElement>('.page-header .btn-primary')!.click(); await el2.updateComplete;
    const fields = r2.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('.field');
    fields[0].value = '新问题'; fields[0].dispatchEvent(new Event('input'));
    fields[1].value = '用户在报表页导出时没有收到文件。'; fields[1].dispatchEvent(new Event('input'));
    await el2.updateComplete; r2.querySelector<HTMLButtonElement>('app-dialog button.btn-primary')!.click();
    await vi.waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/feedback', { title: '新问题', description: '用户在报表页导出时没有收到文件。' }));
    expect(mocks.read).toHaveBeenCalledTimes(2);
    el2.remove();

    mocks.read.mockClear(); mocks.put.mockClear();
    const el3 = await renderPage(); const r3 = el3.shadowRoot!;
    r3.querySelector<HTMLButtonElement>('button[aria-label="编辑 连接页报错"]')!.click(); await el3.updateComplete;
    const title = r3.querySelector<HTMLInputElement>('input.field')!;
    title.value = '连接页仍然报错'; title.dispatchEvent(new Event('input')); await el3.updateComplete;
    r3.querySelector<HTMLButtonElement>('app-dialog button.btn-primary')!.click();
    await vi.waitFor(() => expect(mocks.put).toHaveBeenCalledWith('/feedback/3', expect.objectContaining({ title: '连接页仍然报错' })));
    const delBtn = await vi.waitFor(() => {
      const b = r3.querySelector<HTMLButtonElement>('button[aria-label="删除 连接页报错"]')!;
      expect(b).not.toBeNull(); expect(r3.querySelector<HTMLButtonElement>('.header-actions .btn-refresh')?.disabled).toBe(false);
      return b;
    });
    expect(mocks.read).toHaveBeenCalledTimes(2);
    delBtn.click(); await el3.updateComplete;
    r3.querySelectorAll('app-dialog')[1].querySelector<HTMLButtonElement>('.btn-danger')!.click();
    await vi.waitFor(() => expect(mocks.delete).toHaveBeenCalledWith('/feedback/3'));
  });

  it.each(['HTTP拒绝', '网络失败'])('MAX-430: restores confirmed status after %s and blocks duplicate writes', async () => {
    const dPut = deferred<unknown>(); mocks.put.mockImplementationOnce(() => dPut.promise);
    const el = await renderPage();
    const status = el.shadowRoot!.querySelector<HTMLSelectElement>('select.status-select')!;
    status.value = 'resolved'; status.dispatchEvent(new Event('change')); await el.updateComplete;
    expect(status.disabled).toBe(true);
    status.dispatchEvent(new Event('change')); expect(mocks.put).toHaveBeenCalledTimes(1);
    dPut.reject(new Error('request failed'));
    await vi.waitFor(() => expect(status.disabled).toBe(false));
    expect(status.value).toBe('pending');
    status.value = 'resolved'; status.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(status.value).toBe('accepted'));
    expect(mocks.put).toHaveBeenCalledTimes(2);
  });
});
