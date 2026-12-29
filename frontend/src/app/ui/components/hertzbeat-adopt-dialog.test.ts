import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { jsonResponse } from '../../../testing/test-harness.ts';

const { authFetch, showToast } = vi.hoisted(() => ({ authFetch: vi.fn(), showToast: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));
vi.mock('./app-toast-container.js', () => ({ showToast }));
import './hertzbeat-adopt-dialog.js';
import type { HertzbeatAdoptDialog } from './hertzbeat-adopt-dialog.js';

const openDialog = (kind: HertzbeatAdoptDialog['resourceKind'], existing: any[] = []) => {
  const el = document.createElement('hertzbeat-adopt-dialog') as HertzbeatAdoptDialog;
  el.resourceKind = kind; el.existingResources = existing; document.body.append(el); el.open = true;
  return el;
};

describe('hertzbeat-adopt-dialog', () => {
  beforeEach(() => { authFetch.mockReset(); showToast.mockReset(); });
  afterEach(() => { document.body.replaceChildren(); });

  it('defaults to link mode for candidates, validates network-device vendor/409, and merges concurrent server candidates', async () => {
    authFetch.mockImplementation(async (u: string, i?: RequestInit) => {
      if (u.startsWith('/api/monitoring/hertzbeat/unclaimed')) return jsonResponse({ items: [
        { monitorId: 10, app: 'mysql', resourceKind: 'instance', name: 'mysql3306', instance: 'host.docker.internal:3306', status: 1, intervals: 60, candidates: [{ id: 3, name: '本地MySQL', host: '192.168.1.5', port: 3306 }] },
        { monitorId: 11, app: 'linux', resourceKind: 'server', name: 'web-1', instance: '10.0.0.2:22', status: 1, intervals: 60, candidates: [] },
      ] });
      if (u === '/api/monitoring/hertzbeat/adopt' && i?.method === 'POST') return jsonResponse({ resourceKind: 'instance', resourceId: 3, monitorId: 10, app: 'mysql' });
      return jsonResponse({}, 404);
    });
    const el1 = openDialog('instance', [{ id: 3, name: '本地MySQL', host: '192.168.1.5', port: 3306, dbType: 'mysql', bound: false }]);
    const adopted = vi.fn(); el1.addEventListener('adopted', adopted);
    await vi.waitFor(() => expect(el1.shadowRoot?.textContent).toContain('mysql3306'));
    expect(el1.shadowRoot?.textContent).not.toContain('web-1');
    expect(el1.shadowRoot?.textContent).toContain('匹配到已有资源');
    [...el1.shadowRoot!.querySelectorAll('button')].find(b => b.textContent?.includes('确认导入'))!.click();
    await vi.waitFor(() => expect(adopted).toHaveBeenCalledTimes(1));
    expect(JSON.parse(String(authFetch.mock.calls.find(([u]) => u === '/api/monitoring/hertzbeat/adopt')![1]?.body)))
      .toEqual({ monitorId: 10, mode: 'link', resourceKind: 'instance', resourceId: 3 });
    el1.remove();

    // Network-device vendor required + Docker alias hint + 409 conflict
    authFetch.mockImplementation(async (u: string) => u.startsWith('/api/monitoring/hertzbeat/unclaimed')
      ? jsonResponse({ items: [{ monitorId: 20, app: 'snmp_if_mib', resourceKind: 'network-device', name: 'sw-1', instance: 'host.docker.internal:1161', status: 1, intervals: 60, candidates: [] }] })
      : u === '/api/monitoring/hertzbeat/adopt' ? jsonResponse({ error: 'MONITOR_ALREADY_BOUND' }, 409) : jsonResponse({}, 404));
    const el2 = openDialog('network-device');
    await vi.waitFor(() => expect(el2.shadowRoot?.textContent).toContain('sw-1'));
    const vendor = el2.shadowRoot!.querySelector<HTMLSelectElement>('select[aria-label="厂商"]')!;
    const submit2 = [...el2.shadowRoot!.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('确认导入'))!;
    expect([vendor.value, submit2.disabled]).toEqual(['', true]);
    expect(el2.shadowRoot!.querySelector('app-form-field[label*="主机地址覆盖"]')?.getAttribute('hint')).toContain('Docker/回环别名');
    vendor.value = 'cisco'; vendor.dispatchEvent(new Event('change', { bubbles: true })); await el2.updateComplete;
    expect(submit2.disabled).toBe(false); submit2.click();
    await vi.waitFor(() => expect(el2.shadowRoot?.querySelector('[role="alert"]')?.textContent).toContain('已关联到其他资源'));
    el2.remove();

    // Concurrently created server candidate merged into link dropdown
    authFetch.mockImplementation(async (u: string) => jsonResponse(u.startsWith('/api/monitoring/hertzbeat/unclaimed')
      ? { items: [{ monitorId: 30, app: 'linux', resourceKind: 'server', name: 'new-srv', instance: '10.0.0.9:22', status: 1, intervals: 60, candidates: [{ id: 99, name: '并发新建服务器', host: '10.0.0.9', port: 22 }] }] } : {}));
    const el3 = openDialog('server');
    await vi.waitFor(() => expect(el3.shadowRoot?.textContent).toContain('并发新建服务器'));
    expect(el3.shadowRoot?.querySelector<HTMLSelectElement>('select[aria-label="选择已有服务器"]')?.value).toBe('99');
  });

  it('confirms remote orphan deletion with slide_owner notice, refreshes list, and surfaces 409 alert-rule-bound errors', async () => {
    let items = [
      { monitorId: 41, app: 'mysql', resourceKind: 'instance', name: 'orphan-db', instance: '10.0.0.8:3306', status: 0, intervals: 60, hasSlideOwner: true, candidates: [] },
      { monitorId: 42, app: 'mysql', resourceKind: 'instance', name: 'keep-db', instance: '10.0.0.9:3306', status: 1, intervals: 60, hasSlideOwner: false, candidates: [] },
    ];
    authFetch.mockImplementation(async (u: string, i?: RequestInit) => {
      if (i?.method === 'DELETE' && u === '/api/monitoring/hertzbeat/unclaimed/41') { items = items.filter(x => x.monitorId !== 41); return jsonResponse({ deleted: true, monitorId: 41, app: 'mysql', resourceKind: 'instance' }); }
      return u.startsWith('/api/monitoring/hertzbeat/unclaimed') ? jsonResponse({ items }) : jsonResponse({}, 404);
    });
    const el = openDialog('instance');
    const closed = vi.fn(), deleted = vi.fn();
    el.addEventListener('close', closed); el.addEventListener('unclaimed-deleted', deleted);
    await vi.waitFor(() => expect(el.shadowRoot?.textContent).toContain('orphan-db'));
    const delBtns = [...el.shadowRoot!.querySelectorAll<HTMLButtonElement>('button.monitor-delete-btn')];
    expect([delBtns.length, delBtns[0].classList.contains('btn-danger-outline'), delBtns[0].classList.contains('btn-primary')]).toEqual([2, true, false]);

    // Non-remnant cancel
    delBtns[1].click(); await el.updateComplete;
    let confirmDlg = el.shadowRoot!.querySelector('app-dialog[data-testid="hertzbeat-delete-unclaimed-dialog"]')!;
    for (const s of ['#42', 'keep-db', 'mysql', '10.0.0.9:3306', '仅删除 HertzBeat 中的监控任务，不可撤销']) expect(confirmDlg.textContent).toContain(s);
    expect(confirmDlg.textContent).not.toContain('slide_owner');
    [...confirmDlg.querySelectorAll('button')].find(b => b.textContent?.trim() === '取消')!.click(); await el.updateComplete;
    expect([el.shadowRoot!.querySelector('app-dialog[data-testid="hertzbeat-delete-unclaimed-dialog"]'), closed.mock.calls.length, authFetch.mock.calls.some(([, i]) => i?.method === 'DELETE')]).toEqual([null, 0, false]);

    // Remnant confirm delete
    delBtns[0].click(); await el.updateComplete;
    confirmDlg = el.shadowRoot!.querySelector('app-dialog[data-testid="hertzbeat-delete-unclaimed-dialog"]')!;
    expect(confirmDlg.textContent).toMatch(/#41.*slide_owner.*疑似历史残留|slide_owner.*疑似历史残留/s);
    [...confirmDlg.querySelectorAll('button')].find(b => b.textContent?.includes('确认删除远端'))!.click();
    await vi.waitFor(() => expect(deleted).toHaveBeenCalledTimes(1));
    expect((deleted.mock.calls[0][0] as CustomEvent).detail).toEqual({ monitorId: 41 });
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining('#41'), 'success');
    await vi.waitFor(() => expect(el.shadowRoot?.textContent).not.toContain('orphan-db'));
    expect([el.shadowRoot?.textContent?.includes('keep-db'), closed.mock.calls.length]).toEqual([true, 0]);
    el.remove(); showToast.mockReset();

    // 409 non-deletable app
    authFetch.mockImplementation(async (u: string, i?: RequestInit) => u === '/api/monitoring/hertzbeat/unclaimed/55' && i?.method === 'DELETE'
      ? jsonResponse({ error: 'HERTZBEAT_APP_NOT_DELETABLE' }, 409)
      : u.startsWith('/api/monitoring/hertzbeat/unclaimed') ? jsonResponse({ items: [{ monitorId: 55, app: 'linux', resourceKind: 'server', name: 'busy-srv', instance: '10.0.0.5:22', status: 1, intervals: 60, candidates: [] }] }) : jsonResponse({}, 404));
    const el2 = openDialog('server'); const del2 = vi.fn(); el2.addEventListener('unclaimed-deleted', del2);
    await vi.waitFor(() => expect(el2.shadowRoot?.textContent).toContain('busy-srv'));
    el2.shadowRoot!.querySelector<HTMLButtonElement>('button.monitor-delete-btn')!.click(); await el2.updateComplete;
    const dlg2 = el2.shadowRoot!.querySelector('app-dialog[data-testid="hertzbeat-delete-unclaimed-dialog"]')!;
    [...dlg2.querySelectorAll('button')].find(b => b.textContent?.includes('确认删除远端'))!.click();
    await vi.waitFor(() => expect(dlg2.querySelector('[role="alert"]')?.textContent).toContain('允许自动删除'));
    expect([del2.mock.calls.length, showToast.mock.calls.length]).toEqual([0, 0]);
  });
});
