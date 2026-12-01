import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { authFetch, showToast } = vi.hoisted(() => ({
  authFetch: vi.fn(),
  showToast: vi.fn(),
}));

vi.mock('../../../api/index.js', () => ({ authFetch }));
vi.mock('../components/app-toast-container.js', () => ({ showToast }));

import './reports.js';

const json = (body: unknown, ok = true, status = ok ? 200 : 400) => ({
  ok,
  status,
  json: async () => body,
});

async function settle(el: any) {
  await el.updateComplete;
  await new Promise((r) => setTimeout(r, 0));
  await el.updateComplete;
}

describe('reports-page scheduled report form target consistency & validation', () => {
  beforeEach(() => {
    authFetch.mockReset();
    showToast.mockReset();
  });

  afterEach(() => {
    document.body.replaceChildren();
    vi.restoreAllMocks();
  });

  async function mountWithTargets(
    instances: Array<{ id: number; name: string }>,
    servers: Array<{ id: number; host: string }>,
  ) {
    authFetch.mockImplementation(async (url: string, options?: RequestInit) => {
      if (url === '/api/database/instances') return json(instances);
      if (url === '/api/servers') return json(servers);
      if (url === '/api/reports/configs' && options?.method === 'POST') return json({ id: 99 });
      if (url === '/api/reports/configs') return json([]);
      if (url.startsWith('/api/notification/channels')) return json([]);
      if (url.startsWith('/api/reports/stats')) return json({ total: 0 });
      if (url.startsWith('/api/reports')) return json({ items: [], total: 0 });
      return json([]);
    });
    const el = document.createElement('reports-page') as any;
    document.body.append(el);
    await settle(el);
    return el;
  }

  it('0 targets: displays empty placeholder, refuses submission with Chinese field-specific message naming 数据库实例/服务器', async () => {
    const el = await mountWithTargets([], []);
    el._openCreateDialog();
    await settle(el);

    const instanceSelect = el.shadowRoot.querySelector('select[aria-label="定时报表数据库实例"]') as HTMLSelectElement;
    expect(instanceSelect.value).toBe('');

    el.configForm = { ...el.configForm, name: '周报', cron: '0 0 9 * * 1' };
    await el._saveConfig();

    expect(showToast).toHaveBeenCalledWith('请完善必填项：数据库实例', 'warning');
    expect(authFetch.mock.calls.some(([, opt]) => opt?.method === 'POST')).toBe(false);

    // Switch to server target with 0 servers
    const targetSelect = el.shadowRoot.querySelector('select[aria-label="定时报表目标类型"]') as HTMLSelectElement;
    targetSelect.value = 'server';
    targetSelect.dispatchEvent(new Event('change'));
    await settle(el);

    const serverSelect = el.shadowRoot.querySelector('select[aria-label="定时报表服务器"]') as HTMLSelectElement;
    expect(serverSelect.value).toBe('');

    showToast.mockReset();
    await el._saveConfig();
    expect(showToast).toHaveBeenCalledWith('请完善必填项：服务器', 'warning');
    expect(authFetch.mock.calls.some(([, opt]) => opt?.method === 'POST')).toBe(false);
  });

  it('1 target: initializes selected instance matching DOM value and submits without re-selecting', async () => {
    const el = await mountWithTargets(
      [{ id: 1, name: '审计资产 · 只读样本' }],
      [{ id: 10, host: '10.0.0.10' }],
    );
    el._openCreateDialog();
    await settle(el);

    const instanceSelect = el.shadowRoot.querySelector('select[aria-label="定时报表数据库实例"]') as HTMLSelectElement;
    expect(instanceSelect.value).toBe('1');

    el.configForm = { ...el.configForm, name: '每日健康', cron: '0 0 9 * * *' };
    await el._saveConfig();

    const postCall = authFetch.mock.calls.find(([url, opt]) => url === '/api/reports/configs' && opt?.method === 'POST');
    expect(postCall).toBeDefined();
    expect(JSON.parse(postCall![1].body)).toMatchObject({
      name: '每日健康',
      cron: '0 0 9 * * *',
      type: 'health',
      instance_id: 1,
      server_id: null,
    });
  });

  it('2 targets: switching target type and choosing second option submits the exact displayed selection', async () => {
    const el = await mountWithTargets(
      [{ id: 1, name: '主库' }, { id: 2, name: '备库' }],
      [{ id: 10, host: 'srv-a' }, { id: 20, host: 'srv-b' }],
    );
    el._openCreateDialog();
    await settle(el);

    const instanceSelect = el.shadowRoot.querySelector('select[aria-label="定时报表数据库实例"]') as HTMLSelectElement;
    expect(instanceSelect.value).toBe('1');
    instanceSelect.value = '2';
    instanceSelect.dispatchEvent(new Event('change'));
    await settle(el);
    expect(el.configForm.instance_id).toBe(2);

    // Switch to server -> defaults to first server (10), then pick second server (20)
    const targetSelect = el.shadowRoot.querySelector('select[aria-label="定时报表目标类型"]') as HTMLSelectElement;
    targetSelect.value = 'server';
    targetSelect.dispatchEvent(new Event('change'));
    await settle(el);

    const serverSelect = el.shadowRoot.querySelector('select[aria-label="定时报表服务器"]') as HTMLSelectElement;
    expect(serverSelect.value).toBe('10');
    serverSelect.value = '20';
    serverSelect.dispatchEvent(new Event('change'));
    await settle(el);

    el.configForm = { ...el.configForm, name: '服务器巡检', cron: '0 30 8 * * *' };
    await el._saveConfig();

    const postCall = authFetch.mock.calls.find(([url, opt]) => url === '/api/reports/configs' && opt?.method === 'POST');
    expect(postCall).toBeDefined();
    expect(JSON.parse(postCall![1].body)).toMatchObject({
      name: '服务器巡检',
      cron: '0 30 8 * * *',
      type: 'server_health',
      instance_id: null,
      server_id: 20,
    });
  });

  it('names missing 名称 and Cron 表达式 in Chinese when omitted', async () => {
    const el = await mountWithTargets([{ id: 1, name: '主库' }], []);
    el._openCreateDialog();
    await settle(el);

    await el._saveConfig();
    expect(showToast).toHaveBeenCalledWith('请完善必填项：名称、Cron 表达式', 'warning');
  });
});
