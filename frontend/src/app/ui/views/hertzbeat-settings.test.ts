import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  authFetch: vi.fn(),
  toast: vi.fn(),
}));

vi.mock('../../../api/index.js', () => ({ authFetch: mocks.authFetch }));
vi.mock('../components/app-toast-container.js', () => ({ showToast: mocks.toast }));

import './hertzbeat-settings.ts';
import type { HertzBeatConfigDto } from './hertzbeat-settings.ts';

type Page = HTMLElement & { permissions: Set<string> | null; updateComplete: Promise<unknown> };

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function baseDto(overrides: Partial<HertzBeatConfigDto> = {}): HertzBeatConfigDto {
  return {
    enabled: false,
    sourceId: 'hertzbeat-local-final',
    apiOrigin: '',
    uiOrigin: null,
    authMode: 'password',
    username: '',
    hasPassword: false,
    hasToken: false,
    passwordUnusable: false,
    tokenUnusable: false,
    allowedMonitorHosts: [],
    legacyEnvActive: false,
    hasHistoricalEvents: true,
    ...overrides,
  };
}

async function flush(page: Page): Promise<void> {
  await page.updateComplete;
  await new Promise((resolve) => setTimeout(resolve, 0));
  await page.updateComplete;
}

async function renderPage(permissions: string[], dto: Partial<HertzBeatConfigDto> = {}): Promise<Page> {
  mocks.authFetch.mockResolvedValueOnce(jsonResponse(200, baseDto(dto)));
  const page = document.createElement('hertzbeat-settings-page') as Page;
  page.permissions = new Set(permissions);
  document.body.append(page);
  await flush(page);
  return page;
}

describe('hertzbeat-settings-page', () => {
  beforeEach(() => {
    mocks.authFetch.mockReset();
    mocks.toast.mockReset();
    document.body.innerHTML = '';
  });
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('renders read-only when actor only holds config:view', async () => {
    const page = await renderPage(['config:view']);
    const root = page.shadowRoot!;
    expect(root.querySelector('button[data-action="save"]')).toBeNull();
    expect(root.querySelector('button[data-action="test"]')).toBeNull();
    const refreshBtn = root.querySelector<HTMLButtonElement>('button.btn-refresh')!;
    expect(refreshBtn.querySelector('svg')).toBeNull();
    expect(refreshBtn.getAttribute('aria-busy')).toBe('false');
    const apiInput = root.querySelector<HTMLInputElement>('input[aria-label="API 地址"]')!;
    expect(apiInput.disabled).toBe(true);
    expect(root.textContent).toContain('仅具查看权限');
  });

  it('locks sourceId when historical events exist until unlocked, and allows admin:* editing', async () => {
    const page = await renderPage(['admin:*'], {
      enabled: true,
      apiOrigin: 'http://127.0.0.1:1157',
      username: 'admin',
      hasPassword: true,
    });
    const root = page.shadowRoot!;
    const sourceInput = root.querySelector<HTMLInputElement>('input[aria-label="实例标识"]')!;
    expect(sourceInput.value).toBe('hertzbeat-local-final');
    expect(sourceInput.disabled).toBe(true);

    const unlock = root.querySelector<HTMLInputElement>('input[aria-label="解锁修改实例标识"]')!;
    unlock.checked = true;
    unlock.dispatchEvent(new Event('change'));
    await page.updateComplete;
    expect(sourceInput.disabled).toBe(false);

    // Changing apiOrigin warns that credentials must be re-entered
    const apiInput = root.querySelector<HTMLInputElement>('input[aria-label="API 地址"]')!;
    apiInput.value = 'http://10.0.0.2:1157';
    apiInput.dispatchEvent(new Event('input'));
    await page.updateComplete;
    expect(root.textContent).toContain('已修改 API 地址');
  });

  it('omits blank password on same-origin save, clears password after submit, and runs connection test', async () => {
    const page = await renderPage(['config:manage'], {
      enabled: true,
      apiOrigin: 'http://127.0.0.1:1157',
      username: 'admin',
      hasPassword: true,
      hasHistoricalEvents: false,
      legacyEnvActive: false,
    });
    const root = page.shadowRoot!;

    mocks.authFetch.mockResolvedValueOnce(jsonResponse(200, {
      ok: true,
      totalMonitors: 15,
      appsCount: 9,
      warehouseAvailable: true,
      latencyMs: 42,
    }));
    root.querySelector<HTMLButtonElement>('button[data-action="test"]')!.click();
    await flush(page);
    expect(mocks.authFetch).toHaveBeenLastCalledWith('/api/monitoring/hertzbeat/config/test', expect.objectContaining({
      method: 'POST',
    }));
    expect(root.textContent).toContain('共 15 个监控任务');
    expect(root.textContent).toContain('时序存储正常');

    const updated = baseDto({
      enabled: true,
      apiOrigin: 'http://127.0.0.1:1157',
      uiOrigin: 'http://localhost:1157',
      username: 'admin',
      hasPassword: true,
      hasHistoricalEvents: false,
      legacyEnvActive: false,
    });
    mocks.authFetch.mockResolvedValueOnce(jsonResponse(200, updated));
    const uiInput = root.querySelector<HTMLInputElement>('input[aria-label="浏览器跳转地址"]')!;
    uiInput.value = 'http://localhost:1157';
    uiInput.dispatchEvent(new Event('input'));
    await page.updateComplete;

    root.querySelector<HTMLFormElement>('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await flush(page);
    const [, init] = mocks.authFetch.mock.calls[2] as [string, RequestInit];
    const sent = JSON.parse(String(init.body));
    expect(sent).not.toHaveProperty('password');
    expect(sent.uiOrigin).toBe('http://localhost:1157');
    expect(mocks.toast).toHaveBeenCalledWith('HertzBeat 配置已加密保存', 'success');
  });

  // PR 1 independent review P1-6 regression
  it('clears and omits inactive credential when switching authMode before submit', async () => {
    const page = await renderPage(['admin:*'], {
      enabled: true,
      apiOrigin: 'HTTP://127.0.0.1:1157',
      authMode: 'password',
      username: 'admin',
      hasHistoricalEvents: false,
      legacyEnvActive: false,
    });
    const root = page.shadowRoot!;
    expect(root.textContent).toContain('当前使用 HTTP');

    const pwInput = root.querySelector<HTMLInputElement>('input[aria-label="密码"]')!;
    pwInput.value = 'typed-before-switch';
    pwInput.dispatchEvent(new Event('input'));
    await page.updateComplete;

    const modeSelect = root.querySelector<HTMLSelectElement>('select[aria-label="认证方式"]')!;
    modeSelect.value = 'token';
    modeSelect.dispatchEvent(new Event('change'));
    await page.updateComplete;

    const tokInput = root.querySelector<HTMLInputElement>('input[aria-label="API Token"]')!;
    tokInput.value = 'val-after-switch';
    tokInput.dispatchEvent(new Event('input'));
    await page.updateComplete;

    mocks.authFetch.mockResolvedValueOnce(jsonResponse(200, baseDto({
      enabled: true,
      apiOrigin: 'http://127.0.0.1:1157',
      authMode: 'token',
      hasToken: true,
      hasHistoricalEvents: false,
      legacyEnvActive: false,
    })));
    root.querySelector<HTMLFormElement>('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await flush(page);
    const [, init] = mocks.authFetch.mock.calls[1] as [string, RequestInit];
    const sent = JSON.parse(String(init.body));
    expect(sent.authMode).toBe('token');
    expect(sent.token).toBe('val-after-switch');
    expect(sent).not.toHaveProperty('password');
  });
});
