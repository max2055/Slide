import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { authFetch, showToast } = vi.hoisted(() => ({ authFetch: vi.fn(), showToast: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));
vi.mock('./app-toast-container.js', () => ({ showToast }));

import './hertzbeat-adopt-dialog.js';
import type { HertzbeatAdoptDialog } from './hertzbeat-adopt-dialog.js';

const jsonRes = (body: unknown, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

describe('hertzbeat-adopt-dialog', () => {
  beforeEach(() => {
    authFetch.mockReset();
    showToast.mockReset();
  });
  afterEach(() => {
    document.body.replaceChildren();
  });

  it('loads unclaimed monitors for the target resource kind and defaults to link mode when a candidate exists', async () => {
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/monitoring/hertzbeat/unclaimed')) {
        return jsonRes({
          items: [
            { monitorId: 10, app: 'mysql', resourceKind: 'instance', name: 'mysql3306', instance: 'host.docker.internal:3306', status: 1, intervals: 60, candidates: [{ id: 3, name: '本地MySQL', host: '192.168.1.5', port: 3306 }] },
            { monitorId: 11, app: 'linux', resourceKind: 'server', name: 'web-1', instance: '10.0.0.2:22', status: 1, intervals: 60, candidates: [] },
          ],
        });
      }
      if (url === '/api/monitoring/hertzbeat/adopt' && init?.method === 'POST') {
        return jsonRes({ resourceKind: 'instance', resourceId: 3, monitorId: 10, app: 'mysql' });
      }
      return jsonRes({}, 404);
    });

    const el = document.createElement('hertzbeat-adopt-dialog') as HertzbeatAdoptDialog;
    el.resourceKind = 'instance';
    el.existingResources = [{ id: 3, name: '本地MySQL', host: '192.168.1.5', port: 3306, dbType: 'mysql', bound: false }];
    const adopted = vi.fn();
    el.addEventListener('adopted', adopted);
    document.body.append(el);

    el.open = true;
    await vi.waitFor(() => expect(el.shadowRoot?.textContent).toContain('mysql3306'));
    expect(el.shadowRoot?.textContent).not.toContain('web-1');
    expect(el.shadowRoot?.textContent).toContain('匹配到已有资源');

    const submitBtn = [...el.shadowRoot!.querySelectorAll('button')].find((b) => b.textContent?.includes('确认导入'))!;
    submitBtn.click();
    await vi.waitFor(() => expect(adopted).toHaveBeenCalledTimes(1));
    const adoptCall = authFetch.mock.calls.find(([url]) => url === '/api/monitoring/hertzbeat/adopt')!;
    expect(JSON.parse(String(adoptCall[1]?.body))).toEqual({
      monitorId: 10,
      mode: 'link',
      resourceKind: 'instance',
      resourceId: 3,
    });
  });

  it('requires vendor for network-device create adopt and displays Docker alias hint', async () => {
    authFetch.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/monitoring/hertzbeat/unclaimed')) {
        return jsonRes({
          items: [
            { monitorId: 20, app: 'snmp_if_mib', resourceKind: 'network-device', name: 'sw-1', instance: 'host.docker.internal:1161', status: 1, intervals: 60, candidates: [] },
          ],
        });
      }
      if (url === '/api/monitoring/hertzbeat/adopt') {
        return jsonRes({ error: 'MONITOR_ALREADY_BOUND' }, 409);
      }
      return jsonRes({}, 404);
    });

    const el = document.createElement('hertzbeat-adopt-dialog') as HertzbeatAdoptDialog;
    el.resourceKind = 'network-device';
    el.existingResources = [];
    document.body.append(el);
    el.open = true;

    await vi.waitFor(() => expect(el.shadowRoot?.textContent).toContain('sw-1'));
    const vendorSelect = el.shadowRoot?.querySelector<HTMLSelectElement>('select[aria-label="厂商"]');
    expect(vendorSelect).not.toBeNull();
    expect(vendorSelect?.value).toBe('');
    expect(el.shadowRoot?.querySelector('app-form-field[label*="主机地址覆盖"]')?.getAttribute('hint')).toContain('Docker/回环别名');

    const submitBtn = [...el.shadowRoot!.querySelectorAll('button')].find((b) => b.textContent?.includes('确认导入')) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    vendorSelect!.value = 'cisco';
    vendorSelect!.dispatchEvent(new Event('change', { bubbles: true }));
    await el.updateComplete;
    expect(submitBtn.disabled).toBe(false);

    submitBtn.click();
    await vi.waitFor(() => expect(el.shadowRoot?.querySelector('[role="alert"]')?.textContent).toContain('已关联到其他资源'));
  });

  it('merges concurrently created server candidates into the link dropdown', async () => {
    authFetch.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/monitoring/hertzbeat/unclaimed')) {
        return jsonRes({
          items: [
            { monitorId: 30, app: 'linux', resourceKind: 'server', name: 'new-srv', instance: '10.0.0.9:22', status: 1, intervals: 60, candidates: [{ id: 99, name: '并发新建服务器', host: '10.0.0.9', port: 22 }] },
          ],
        });
      }
      return jsonRes({});
    });
    const el = document.createElement('hertzbeat-adopt-dialog') as HertzbeatAdoptDialog;
    el.resourceKind = 'server';
    el.existingResources = [];
    document.body.append(el);
    el.open = true;

    await vi.waitFor(() => expect(el.shadowRoot?.textContent).toContain('并发新建服务器'));
    const select = el.shadowRoot?.querySelector<HTMLSelectElement>('select[aria-label="选择已有服务器"]');
    expect(select?.value).toBe('99');
  });

  it('confirms remote orphan deletion, shows slide_owner remnant notice, toasts, emits event, and refreshes list', async () => {
    let items = [
      { monitorId: 41, app: 'mysql', resourceKind: 'instance', name: 'orphan-db', instance: '10.0.0.8:3306', status: 0, intervals: 60, hasSlideOwner: true, candidates: [] },
      { monitorId: 42, app: 'mysql', resourceKind: 'instance', name: 'keep-db', instance: '10.0.0.9:3306', status: 1, intervals: 60, hasSlideOwner: false, candidates: [] },
    ];
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/monitoring/hertzbeat/unclaimed')) {
        if (init?.method === 'DELETE' && url === '/api/monitoring/hertzbeat/unclaimed/41') {
          items = items.filter((i) => i.monitorId !== 41);
          return jsonRes({ deleted: true, monitorId: 41, app: 'mysql', resourceKind: 'instance' });
        }
        return jsonRes({ items });
      }
      return jsonRes({}, 404);
    });

    const el = document.createElement('hertzbeat-adopt-dialog') as HertzbeatAdoptDialog;
    el.resourceKind = 'instance';
    const closed = vi.fn();
    const deleted = vi.fn();
    el.addEventListener('close', closed);
    el.addEventListener('unclaimed-deleted', deleted);
    document.body.append(el);
    el.open = true;

    await vi.waitFor(() => expect(el.shadowRoot?.textContent).toContain('orphan-db'));
    const deleteButtons = [...el.shadowRoot!.querySelectorAll<HTMLButtonElement>('button.monitor-delete-btn')];
    expect(deleteButtons).toHaveLength(2);
    expect(deleteButtons[0].classList.contains('btn-danger-outline')).toBe(true);
    expect(deleteButtons[0].classList.contains('btn-primary')).toBe(false);

    // Open for non-remnant item first: no slide_owner warning
    deleteButtons[1].click();
    await el.updateComplete;
    let confirmDialog = el.shadowRoot!.querySelector('app-dialog[data-testid="hertzbeat-delete-unclaimed-dialog"]')!;
    expect(confirmDialog).toBeTruthy();
    expect(confirmDialog.textContent).toContain('#42');
    expect(confirmDialog.textContent).toContain('keep-db');
    expect(confirmDialog.textContent).toContain('mysql');
    expect(confirmDialog.textContent).toContain('10.0.0.9:3306');
    expect(confirmDialog.textContent).toContain('仅删除 HertzBeat 中的监控任务，不可撤销');
    expect(confirmDialog.textContent).not.toContain('slide_owner');

    // Cancel keeps adopt dialog open and does not call DELETE
    const cancelBtn = [...confirmDialog.querySelectorAll('button')].find((b) => b.textContent?.trim() === '取消')!;
    cancelBtn.click();
    await el.updateComplete;
    expect(el.shadowRoot!.querySelector('app-dialog[data-testid="hertzbeat-delete-unclaimed-dialog"]')).toBeNull();
    expect(closed).not.toHaveBeenCalled();
    expect(authFetch.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);

    // Open for slide_owner item: shows remnant notice and deletes on confirm
    deleteButtons[0].click();
    await el.updateComplete;
    confirmDialog = el.shadowRoot!.querySelector('app-dialog[data-testid="hertzbeat-delete-unclaimed-dialog"]')!;
    expect(confirmDialog.textContent).toContain('#41');
    expect(confirmDialog.textContent).toContain('slide_owner');
    expect(confirmDialog.textContent).toContain('疑似历史残留');

    const confirmBtn = [...confirmDialog.querySelectorAll('button')].find((b) => b.textContent?.includes('确认删除远端'))!;
    confirmBtn.click();
    await vi.waitFor(() => expect(deleted).toHaveBeenCalledTimes(1));
    expect((deleted.mock.calls[0][0] as CustomEvent).detail).toEqual({ monitorId: 41 });
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining('#41'), 'success');
    await vi.waitFor(() => expect(el.shadowRoot?.textContent).not.toContain('orphan-db'));
    expect(el.shadowRoot?.textContent).toContain('keep-db');
    expect(closed).not.toHaveBeenCalled();
  });

  it('displays backend error reason when remote deletion fails (e.g. 409 alert rule bound)', async () => {
    authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/monitoring/hertzbeat/unclaimed/55' && init?.method === 'DELETE') {
        return jsonRes({ error: 'HERTZBEAT_ALERT_RULE_BOUND' }, 409);
      }
      if (url.startsWith('/api/monitoring/hertzbeat/unclaimed')) {
        return jsonRes({
          items: [
            { monitorId: 55, app: 'linux', resourceKind: 'server', name: 'busy-srv', instance: '10.0.0.5:22', status: 1, intervals: 60, candidates: [] },
          ],
        });
      }
      return jsonRes({}, 404);
    });

    const el = document.createElement('hertzbeat-adopt-dialog') as HertzbeatAdoptDialog;
    el.resourceKind = 'server';
    const deleted = vi.fn();
    el.addEventListener('unclaimed-deleted', deleted);
    document.body.append(el);
    el.open = true;

    await vi.waitFor(() => expect(el.shadowRoot?.textContent).toContain('busy-srv'));
    el.shadowRoot!.querySelector<HTMLButtonElement>('button.monitor-delete-btn')!.click();
    await el.updateComplete;
    const confirmDialog = el.shadowRoot!.querySelector('app-dialog[data-testid="hertzbeat-delete-unclaimed-dialog"]')!;
    const confirmBtn = [...confirmDialog.querySelectorAll('button')].find((b) => b.textContent?.includes('确认删除远端'))!;
    confirmBtn.click();

    await vi.waitFor(() => expect(confirmDialog.querySelector('[role="alert"]')?.textContent).toContain('告警规则绑定'));
    expect(deleted).not.toHaveBeenCalled();
    expect(showToast).not.toHaveBeenCalled();
  });
});
