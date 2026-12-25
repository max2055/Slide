import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'lit';
import '../sql-console.js';
import { authFetch } from '../../../../api/index.js';
import { deferred, jsonResponse, renderTpl } from '../../../../testing/test-harness.ts';

vi.mock('../../../../api/index.js', () => ({ authFetch: vi.fn() }));
const fetchHistory = vi.mocked(authFetch);
const res = (items: any[] = [], total = items.length) => jsonResponse({ items, total });
function subject(): any {
  const Ctor = customElements.get('sql-console-page')!;
  const el: any = new Ctor();
  Object.assign(el, { sidebarView: 'history', instances: [{ id: 1, name: '一号库' }, { id: 2, name: '二号库' }], historyInstanceFilter: 1 });
  return el;
}

describe('MAX-561/#684 and MAX-562/#685 history', () => {
  beforeEach(() => { fetchHistory.mockReset(); localStorage.clear(); });
  afterEach(() => { document.body.replaceChildren(); });

  it('scopes all-instances cleanly, preserves pagination on failure, invalidates pending searches, and decouples history filter from toolbar', async () => {
    const e1 = subject(); e1.historyInstanceFilter = 0; await e1._loadHistory(true);
    expect(fetchHistory).not.toHaveBeenCalled();
    const h1 = renderTpl(e1.render());
    expect(h1.textContent).toContain('当前不支持跨实例查看查询历史'); expect(h1.textContent).not.toContain('暂无查询记录');
    expect(h1.querySelector('.btn-execute')).not.toBeNull(); expect(h1.textContent).not.toContain('数据库直连仅在 AI 调查中提供');

    // Failed pagination preserves rows & cursor, blocks duplicate scroll retries, retries same offset
    const e2 = subject(); e2.historyItems = [{ id: 1, sql: 'SELECT 1' }]; e2.historyOffset = 1;
    fetchHistory.mockResolvedValueOnce(jsonResponse({}, 500));
    await e2._loadHistory(); await e2._loadHistory();
    expect([fetchHistory.mock.calls.length, e2.historyItems.length, e2.historyOffset]).toEqual([1, 1, 1]);
    e2.historyError = ''; fetchHistory.mockResolvedValueOnce(res([{ id: 2 }], 2));
    await e2._loadHistory();
    expect(fetchHistory.mock.calls[1][0]).toContain('offset=1');
    expect(e2.historyItems.map((r: any) => r.id)).toEqual([1, 2]);

    // Switching to all-instances invalidates pending search
    fetchHistory.mockReset();
    const e3 = subject(); const dOld = deferred<Response>(); fetchHistory.mockReturnValueOnce(dOld.promise);
    const old = e3._loadHistory(true);
    e3.historyInstanceFilter = 0; await e3._loadHistory(true);
    dOld.resolve(res([{ id: 1 }])); await old;
    expect([e3.historyItems, e3.historyLoading, e3.historyHasMore]).toEqual([[], false, false]);

    // Select display follows history filter independently of toolbar selection
    fetchHistory.mockReset();
    const e4 = subject(); e4.selectedId = 2; const h4 = renderTpl(e4.render());
    const sel = h4.querySelector<HTMLSelectElement>('.history-instance-filter')!;
    expect(sel.value).toBe('1');
    e4.selectedId = 1; render(e4.render(), h4); expect(sel.value).toBe('1');
    sel.value = '0'; sel.dispatchEvent(new Event('change')); await Promise.resolve();
    expect([e4.historyInstanceFilter, fetchHistory.mock.calls.length]).toEqual([0, 0]);
    render(e4.render(), h4); expect(sel.value).toBe('0');
  });

  it.each(['http', 'network', 'json', 'shape'])('distinguishes %s failure from empty success and supports retry', async kind => {
    const el = subject();
    if (kind === 'network') fetchHistory.mockRejectedValueOnce(new Error('offline'));
    else if (kind === 'shape') fetchHistory.mockResolvedValueOnce(jsonResponse({ total: 0 }));
    else fetchHistory.mockResolvedValueOnce(kind === 'http' ? jsonResponse({}, 500) : { ok: true, json: async () => { throw new Error('bad json'); } } as unknown as Response);
    await el._loadHistory(true);
    const host = renderTpl(el.render());
    expect(host.querySelector('[role=alert]')?.textContent).toContain('查询历史加载失败');
    expect(host.textContent).not.toContain('暂无查询记录');
    fetchHistory.mockResolvedValueOnce(res());
    host.querySelector<HTMLButtonElement>('.btn-refresh')!.click();
    await vi.waitFor(() => expect(el.historyLoading).toBe(false));
    expect([el.historyError, renderTpl(el.render()).textContent?.includes('暂无查询记录')]).toEqual(['', true]);
  });

  it.each(['success', 'failure'])('ignores late %s from a previous instance while the new request is loading', async kind => {
    const el = subject();
    const dOld = deferred<Response>(), dNew = deferred<Response>();
    fetchHistory.mockReturnValueOnce(dOld.promise).mockReturnValueOnce(dNew.promise);
    const old = el._loadHistory(true);
    el.historyInstanceFilter = 2; const curr = el._loadHistory(true);
    if (kind === 'success') dOld.resolve(res([{ id: 1 }], 100)); else dOld.reject(new Error('old error'));
    await old;
    expect([el.historyLoading, el.historyError, el.historyItems]).toEqual([true, '', []]);
    dNew.resolve(res([{ id: 2 }])); await curr;
    expect([el.historyItems, el.historyOffset]).toEqual([[{ id: 2 }], 1]);
  });

  it('renders minimalist single-view workbench without SQL audit on ?view=audit and denies access when canQuery is false', async () => {
    const prev = location.href;
    history.replaceState(null, '', '/sql-console?view=audit&instanceId=2&returnTo=%2Finstance-detail%3Fid%3D2');
    fetchHistory.mockImplementation(async u => jsonResponse(String(u) === '/api/database/instances' ? [{ id: 2, name: '二号库', db_type: 'oracle', host: '10.0.0.2', port: 1521 }] : []));
    const e1 = subject(); e1.canQuery = true; vi.spyOn(e1, '_switchTab').mockImplementation(() => {}); document.body.append(e1);
    try {
      await vi.waitFor(() => expect(e1.shadowRoot.querySelector('#sql-instance')?.value).toBe('2'));
      expect([e1.shadowRoot.querySelector('sql-audit-tab'), e1.shadowRoot.textContent.includes('SQL 审核')]).toEqual([null, false]);
      const execBtn = e1.shadowRoot.querySelector('.toolbar-actions .btn-primary.btn-execute') as HTMLButtonElement;
      expect([execBtn.textContent?.trim(), execBtn.querySelector('.shortcut')]).toEqual(['执行', null]);
      const spy = vi.spyOn(e1, '_execute').mockResolvedValue(undefined);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true }));
      expect(spy).not.toHaveBeenCalled();
      expect([e1.shadowRoot.querySelector('.toolbar-context .dialect-badge')?.textContent?.trim(), e1.shadowRoot.querySelector('.editor-area > .tab-bar') !== null, e1.shadowRoot.querySelector('.toolbar-context a')?.getAttribute('href')]).toEqual(['ORACLE', true, '/instance-detail?id=2']);
    } finally { e1.remove(); history.replaceState(null, '', prev); }

    fetchHistory.mockReset();
    const e2 = subject(); e2.canQuery = false; document.body.append(e2); await e2.updateComplete;
    expect([fetchHistory.mock.calls.length, e2.shadowRoot.querySelector('.btn-execute, sql-audit-tab')]).toEqual([0, null]);
    expect(e2.shadowRoot.textContent).toContain('没有权限访问 SQL 工作台');
  });
});
