import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { jsonResponse, settle } from '../../../testing/test-harness.ts';

const mocks = vi.hoisted(() => ({ authFetch: vi.fn(), toast: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch: mocks.authFetch }));
vi.mock('../components/app-toast-container.js', () => ({ showToast: mocks.toast }));

import './hertzbeat-settings.ts';
import type { HertzBeatConfigDto } from './hertzbeat-settings.ts';
import type { AlertRuleBindingsDto } from './hertzbeat-alert-rule-bindings.ts';

type Page = HTMLElement & { permissions: Set<string> | null; updateComplete: Promise<unknown> };
const baseDto = (overrides: Partial<HertzBeatConfigDto> = {}): HertzBeatConfigDto => ({
  enabled: false, sourceId: 'hertzbeat-local-final', apiOrigin: '', uiOrigin: null,
  authMode: 'password', username: '', hasPassword: false, hasToken: false,
  passwordUnusable: false, tokenUnusable: false, allowedMonitorHosts: [], hasHistoricalEvents: true, ...overrides,
});

async function renderPage(
  permissions: string[],
  dto: Partial<HertzBeatConfigDto> = {},
  options: { bindingsDto?: Partial<AlertRuleBindingsDto>; onPutConfig?: (b: Record<string, unknown>) => Response; onTestConfig?: (b: Record<string, unknown>) => Response } = {},
): Promise<Page> {
  mocks.authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url === '/api/monitoring/hertzbeat/config' && method === 'GET') return jsonResponse(baseDto(dto));
    if (url === '/api/monitoring/hertzbeat/config/test' && method === 'POST') return options.onTestConfig ? options.onTestConfig(body) : jsonResponse({ ok: true, latencyMs: 10 });
    if (url === '/api/monitoring/hertzbeat/config' && method === 'PUT') return options.onPutConfig ? options.onPutConfig(body) : jsonResponse(baseDto(dto));
    if (url === '/api/monitoring/hertzbeat/alert-rule-bindings' && method === 'GET') return jsonResponse({ items: [], source: 'none', hasDbOverride: false, ...options.bindingsDto });
    if (url === '/api/monitoring/hertzbeat/unclaimed/counts' && method === 'GET') return jsonResponse({ instance: { total: 1, paused: 0 }, server: { total: 0, paused: 0 }, 'network-device': { total: 0, paused: 0 } });
    return jsonResponse({ error: 'NOT_FOUND' }, 404);
  });
  const page = document.createElement('hertzbeat-settings-page') as Page;
  page.permissions = new Set(permissions);
  document.body.append(page);
  await settle(page);
  return page;
}

describe('hertzbeat-settings-page', () => {
  beforeEach(() => { mocks.authFetch.mockReset(); mocks.toast.mockReset(); document.body.innerHTML = ''; });
  afterEach(() => { document.body.innerHTML = ''; });

  it('renders read-only for config:view, locks historical sourceId until unlocked, and refreshes all sections', async () => {
    const p1 = await renderPage(['config:view'], {}, { bindingsDto: { items: [{ ruleId: 10, monitorId: 101, metricId: 'mysql.availability', verifiedFromMs: 1_700_000_000_000 }], source: 'env' } });
    const r1 = p1.shadowRoot!;
    expect([r1.querySelector('button[data-action="save"]'), r1.querySelector('button[data-action="test"]')]).toEqual([null, null]);
    const refreshBtn = r1.querySelector<HTMLButtonElement>('button.btn-refresh')!;
    expect([refreshBtn.querySelector('svg'), refreshBtn.getAttribute('aria-busy')]).toEqual([null, 'false']);
    expect(r1.querySelector<HTMLInputElement>('input[aria-label="API 地址"]')!.disabled).toBe(true);
    expect(r1.textContent).toContain('仅具查看权限');
    const bindings = r1.querySelector('hertzbeat-alert-rule-bindings')!.shadowRoot!;
    expect(bindings.textContent).toContain('环境变量回退');
    expect(bindings.querySelector('button[data-action="save-bindings"]')).toBeNull();
    p1.remove();

    const p2 = await renderPage(['admin:*'], { enabled: true, apiOrigin: 'http://127.0.0.1:1157', username: 'admin', hasPassword: true });
    const r2 = p2.shadowRoot!;
    const sourceInput = r2.querySelector<HTMLInputElement>('input[aria-label="实例标识"]')!;
    expect([sourceInput.value, sourceInput.disabled]).toEqual(['hertzbeat-local-final', true]);
    const unlock = r2.querySelector<HTMLInputElement>('input[aria-label="解锁修改实例标识"]')!;
    unlock.checked = true; unlock.dispatchEvent(new Event('change')); await p2.updateComplete;
    expect(sourceInput.disabled).toBe(false);

    const apiInput = r2.querySelector<HTMLInputElement>('input[aria-label="API 地址"]')!;
    apiInput.value = 'http://10.0.0.2:1157'; apiInput.dispatchEvent(new Event('input')); await p2.updateComplete;
    expect(r2.textContent).toContain('已修改 API 地址');

    const getCount = (path: string) => mocks.authFetch.mock.calls.filter(([u, o]) => u === path && (!o?.method || o.method === 'GET')).length;
    const paths = ['/api/monitoring/hertzbeat/config', '/api/monitoring/hertzbeat/alert-rule-bindings', '/api/monitoring/hertzbeat/unclaimed/counts'];
    const before = paths.map(getCount);
    r2.querySelector<HTMLButtonElement>('button.btn-refresh')!.click(); await settle(p2);
    expect(paths.map(getCount)).toEqual(before.map(n => n + 1));
  });

  it('tests connection, omits blank password on same-origin save, and drops inactive credential when switching authMode', async () => {
    let saved: Record<string, unknown> | null = null;
    const dto = { enabled: true, apiOrigin: 'http://127.0.0.1:1157', username: 'admin', hasPassword: true, hasHistoricalEvents: false };
    const p1 = await renderPage(['config:manage'], dto, {
      onTestConfig: () => jsonResponse({ ok: true, totalMonitors: 15, appsCount: 9, warehouseAvailable: true, latencyMs: 42 }),
      onPutConfig: b => { saved = b; return jsonResponse(baseDto({ ...dto, uiOrigin: 'http://localhost:1157' })); },
    });
    const r1 = p1.shadowRoot!;
    r1.querySelector<HTMLButtonElement>('button[data-action="test"]')!.click(); await settle(p1);
    expect(mocks.authFetch).toHaveBeenCalledWith('/api/monitoring/hertzbeat/config/test', expect.objectContaining({ method: 'POST' }));
    expect(r1.textContent).toMatch(/共 15 个监控任务.*时序存储正常|时序存储正常.*共 15 个监控任务/s);
    const uiInput = r1.querySelector<HTMLInputElement>('input[aria-label="浏览器跳转地址"]')!;
    uiInput.value = 'http://localhost:1157'; uiInput.dispatchEvent(new Event('input')); await p1.updateComplete;
    r1.querySelector<HTMLFormElement>('form')!.dispatchEvent(new Event('submit', { cancelable: true })); await settle(p1);
    expect(saved).not.toHaveProperty('password');
    expect(saved!.uiOrigin).toBe('http://localhost:1157');
    expect(mocks.toast).toHaveBeenCalledWith('HertzBeat 配置已加密保存', 'success');
    p1.remove();

    saved = null;
    const p2 = await renderPage(['admin:*'], { enabled: true, apiOrigin: 'HTTP://127.0.0.1:1157', authMode: 'password', username: 'admin', hasHistoricalEvents: false }, {
      onPutConfig: b => { saved = b; return jsonResponse(baseDto({ enabled: true, apiOrigin: 'http://127.0.0.1:1157', authMode: 'token', hasToken: true, hasHistoricalEvents: false })); },
    });
    const r2 = p2.shadowRoot!;
    expect(r2.textContent).toContain('当前使用 HTTP');
    const pw = r2.querySelector<HTMLInputElement>('input[aria-label="密码"]')!;
    pw.value = 'typed-before-switch'; pw.dispatchEvent(new Event('input')); await p2.updateComplete;
    const mode = r2.querySelector<HTMLSelectElement>('select[aria-label="认证方式"]')!;
    mode.value = 'token'; mode.dispatchEvent(new Event('change')); await p2.updateComplete;
    const tok = r2.querySelector<HTMLInputElement>('input[aria-label="API Token"]')!;
    tok.value = 'val-after-switch'; tok.dispatchEvent(new Event('input')); await p2.updateComplete;
    r2.querySelector<HTMLFormElement>('form')!.dispatchEvent(new Event('submit', { cancelable: true })); await settle(p2);
    expect(saved).toMatchObject({ authMode: 'token', token: 'val-after-switch' });
    expect(saved).not.toHaveProperty('password');
  });
});
