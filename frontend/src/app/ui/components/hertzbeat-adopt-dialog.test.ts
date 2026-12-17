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
});
