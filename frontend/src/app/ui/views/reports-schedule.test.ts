import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { jsonResponse } from '../../../testing/test-harness.ts';

const { authFetch, showToast } = vi.hoisted(() => ({ authFetch: vi.fn(), showToast: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));
vi.mock('../components/app-toast-container.js', () => ({ showToast }));
import './reports.js';

const settle = async (el: any) => { await el.updateComplete; await new Promise(r => setTimeout(r, 0)); await el.updateComplete; };
async function mountWithTargets(instances: Array<{ id: number; name: string }>, servers: Array<{ id: number; host: string }>) {
  authFetch.mockImplementation(async (u: string, o?: RequestInit) => {
    if (u === '/api/database/instances') return jsonResponse(instances);
    if (u === '/api/servers') return jsonResponse(servers);
    if (u === '/api/reports/configs' && o?.method === 'POST') return jsonResponse({ id: 99 });
    if (u.startsWith('/api/reports/stats')) return jsonResponse({ total: 0 });
    if (u.startsWith('/api/reports') && !u.includes('/configs')) return jsonResponse({ items: [], total: 0 });
    return jsonResponse([]);
  });
  const el = document.createElement('reports-page') as any;
  document.body.append(el); await settle(el); el._openCreateDialog(); await settle(el);
  return el;
}

describe('reports-page scheduled report form target consistency & validation', () => {
  beforeEach(() => { authFetch.mockReset(); showToast.mockReset(); });
  afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks(); });

  it('validates 0-target and omitted required fields with Chinese messages, and submits 1-target and 2-target selections accurately', async () => {
    // 0 targets: database & server validation
    const e0 = await mountWithTargets([], []);
    const sel = (el: any, label: string) => el.shadowRoot.querySelector(`select[aria-label="${label}"]`) as HTMLSelectElement;
    expect(sel(e0, '定时报表数据库实例').value).toBe('');
    e0.configForm = { ...e0.configForm, name: '周报', cron: '0 0 9 * * 1' };
    await e0._saveConfig();
    expect(showToast).toHaveBeenCalledWith('请完善必填项：数据库实例', 'warning');
    expect(authFetch.mock.calls.some(([, o]) => o?.method === 'POST')).toBe(false);

    sel(e0, '定时报表目标类型').value = 'server'; sel(e0, '定时报表目标类型').dispatchEvent(new Event('change')); await settle(e0);
    expect(sel(e0, '定时报表服务器').value).toBe('');
    showToast.mockReset(); await e0._saveConfig();
    expect(showToast).toHaveBeenCalledWith('请完善必填项：服务器', 'warning');
    expect(authFetch.mock.calls.some(([, o]) => o?.method === 'POST')).toBe(false);
    e0.remove();

    // Missing name & cron + 1 target auto-initialized
    authFetch.mockReset(); showToast.mockReset();
    const e1 = await mountWithTargets([{ id: 1, name: '审计资产 · 只读样本' }], [{ id: 10, host: '10.0.0.10' }]);
    await e1._saveConfig();
    expect(showToast).toHaveBeenCalledWith('请完善必填项：名称、Cron 表达式', 'warning');
    expect(sel(e1, '定时报表数据库实例').value).toBe('1');
    e1.configForm = { ...e1.configForm, name: '每日健康', cron: '0 0 9 * * *' };
    await e1._saveConfig();
    expect(JSON.parse(authFetch.mock.calls.find(([u, o]) => u === '/api/reports/configs' && o?.method === 'POST')![1].body))
      .toMatchObject({ name: '每日健康', cron: '0 0 9 * * *', type: 'health', instance_id: 1, server_id: null });
    e1.remove();

    // 2 targets: switching instance & server submits exact displayed selection
    authFetch.mockReset();
    const e2 = await mountWithTargets([{ id: 1, name: '主库' }, { id: 2, name: '备库' }], [{ id: 10, host: 'srv-a' }, { id: 20, host: 'srv-b' }]);
    const instSel = sel(e2, '定时报表数据库实例');
    expect(instSel.value).toBe('1'); instSel.value = '2'; instSel.dispatchEvent(new Event('change')); await settle(e2);
    expect(e2.configForm.instance_id).toBe(2);
    const tgtSel = sel(e2, '定时报表目标类型');
    tgtSel.value = 'server'; tgtSel.dispatchEvent(new Event('change')); await settle(e2);
    const srvSel = sel(e2, '定时报表服务器');
    expect(srvSel.value).toBe('10'); srvSel.value = '20'; srvSel.dispatchEvent(new Event('change')); await settle(e2);
    e2.configForm = { ...e2.configForm, name: '服务器巡检', cron: '0 30 8 * * *' };
    await e2._saveConfig();
    expect(JSON.parse(authFetch.mock.calls.find(([u, o]) => u === '/api/reports/configs' && o?.method === 'POST')![1].body))
      .toMatchObject({ name: '服务器巡检', cron: '0 30 8 * * *', type: 'server_health', instance_id: null, server_id: 20 });
  });
});
