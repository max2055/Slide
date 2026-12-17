// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  authFetch: vi.fn(),
  toast: vi.fn(),
}));

vi.mock('../../../api/index.js', () => ({ authFetch: mocks.authFetch }));
vi.mock('../components/app-toast-container.js', () => ({ showToast: mocks.toast }));

import './runtime-settings.ts';
import type { RuntimeSettingsSnapshotDto } from './runtime-settings.ts';

type Page = HTMLElement & { permissions: Set<string> | null; updateComplete: Promise<boolean> };

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function baseSnapshot(overrides: Partial<RuntimeSettingsSnapshotDto> = {}): RuntimeSettingsSnapshotDto {
  return {
    overrides: {},
    hasStoredOverrides: false,
    effective: {
      memoryPipelineEnabled: false,
      memoryWorkspaceId: '',
      memoryRetrievalMaxCount: 5,
      memoryRetrievalMaxTokens: 4096,
      agentLongChat: false,
      agentChatRunTimeoutMs: null,
      agentRunTimeoutMs: null,
      agentMaxIterations: null,
      agentLoopThreshold: null,
      llmTimeoutS: null,
      streamIdleTimeoutS: null,
      sessionRetentionDays: 30,
      sessionMaxMessages: 2000,
    },
    sources: {
      memoryPipelineEnabled: 'default',
      memoryWorkspaceId: 'default',
      memoryRetrievalMaxCount: 'default',
      memoryRetrievalMaxTokens: 'default',
      agentLongChat: 'default',
      agentChatRunTimeoutMs: 'default',
      agentRunTimeoutMs: 'env',
      agentMaxIterations: 'default',
      agentLoopThreshold: 'default',
      llmTimeoutS: 'default',
      streamIdleTimeoutS: 'default',
      sessionRetentionDays: 'default',
      sessionMaxMessages: 'default',
    },
    ...overrides,
  };
}

async function flush(page: Page): Promise<void> {
  await page.updateComplete;
  await new Promise((r) => setTimeout(r, 0));
  await page.updateComplete;
}

describe('runtime-settings-page', () => {
  beforeEach(() => {
    mocks.authFetch.mockReset();
    mocks.toast.mockReset();
    document.body.innerHTML = '';
  });
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('renders read-only for config:view and hides save/reset controls', async () => {
    mocks.authFetch.mockResolvedValueOnce(jsonResponse(200, baseSnapshot()));
    const page = document.createElement('runtime-settings-page') as Page;
    page.permissions = new Set(['config:view']);
    document.body.append(page);
    await flush(page);
    const root = page.shadowRoot!;
    expect(root.querySelector('button[data-action="save"]')).toBeNull();
    expect(root.querySelector('button[data-action="reset"]')).toBeNull();
    expect(root.textContent).toContain('仅具查看权限');
    expect(root.querySelector<HTMLInputElement>('input[aria-label="会话保留天数"]')?.disabled).toBe(true);
  });

  it('submits only dirty fields and blocks enabling memory without workspace ID', async () => {
    mocks.authFetch.mockResolvedValueOnce(jsonResponse(200, baseSnapshot()));
    const page = document.createElement('runtime-settings-page') as Page;
    page.permissions = new Set(['config:manage']);
    document.body.append(page);
    await flush(page);
    const root = page.shadowRoot!;

    const retention = root.querySelector<HTMLInputElement>('input[aria-label="会话保留天数"]')!;
    retention.value = '60';
    retention.dispatchEvent(new Event('input'));

    const updated = baseSnapshot({ hasStoredOverrides: true, overrides: { sessionRetentionDays: 60 } });
    updated.effective.sessionRetentionDays = 60;
    updated.sources.sessionRetentionDays = 'db';
    mocks.authFetch.mockResolvedValueOnce(jsonResponse(200, updated));

    root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await flush(page);

    expect(mocks.authFetch).toHaveBeenCalledTimes(2);
    const [url, init] = mocks.authFetch.mock.calls[1] as [string, RequestInit];
    expect(url).toBe('/api/config/runtime-settings');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(String(init.body))).toEqual({ sessionRetentionDays: 60 });
    expect(mocks.toast).toHaveBeenCalledWith('运行参数已保存并生效', 'success');

    // Enabling memory without workspace ID shows client validation error without calling API
    const toggle = root.querySelector<HTMLInputElement>('input[aria-label="启用记忆管线"]')!;
    toggle.checked = true;
    toggle.dispatchEvent(new Event('change'));
    root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await flush(page);
    expect(mocks.authFetch).toHaveBeenCalledTimes(2);
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('工作区 ID');
  });
});
