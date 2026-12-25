// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { jsonResponse } from '../../../testing/test-harness.ts';

const mocks = vi.hoisted(() => ({ authFetch: vi.fn(), toast: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch: mocks.authFetch }));
vi.mock('../components/app-toast-container.js', () => ({ showToast: mocks.toast }));

import './runtime-settings.ts';
import type { RuntimeSettingsSnapshotDto } from './runtime-settings.ts';

type Page = HTMLElement & { permissions: Set<string> | null; updateComplete: Promise<boolean>; sessionRetentionDays?: string };
const baseSnapshot = (overrides: Partial<RuntimeSettingsSnapshotDto> = {}): RuntimeSettingsSnapshotDto => ({
  overrides: {}, hasStoredOverrides: false,
  effective: { memoryPipelineEnabled: false, memoryWorkspaceId: '', memoryRetrievalMaxCount: 5, memoryRetrievalMaxTokens: 4096, agentLongChat: false, agentChatRunTimeoutMs: null, agentRunTimeoutMs: null, agentMaxIterations: null, agentLoopThreshold: null, llmTimeoutS: null, streamIdleTimeoutS: null, sessionRetentionDays: 30, sessionMaxMessages: 2000 },
  sources: { memoryPipelineEnabled: 'default', memoryWorkspaceId: 'default', memoryRetrievalMaxCount: 'default', memoryRetrievalMaxTokens: 'default', agentLongChat: 'default', agentChatRunTimeoutMs: 'default', agentRunTimeoutMs: 'env', agentMaxIterations: 'default', agentLoopThreshold: 'default', llmTimeoutS: 'default', streamIdleTimeoutS: 'default', sessionRetentionDays: 'default', sessionMaxMessages: 'default' },
  ...overrides,
});
const flush = async (p: Page) => { await p.updateComplete; await new Promise(r => setTimeout(r, 0)); await p.updateComplete; };
async function mount(perms: string[], snap = baseSnapshot()) {
  mocks.authFetch.mockResolvedValueOnce(jsonResponse(snap));
  const p = document.createElement('runtime-settings-page') as Page;
  p.permissions = new Set(perms); document.body.append(p); await flush(p);
  return { p, root: p.shadowRoot! };
}

describe('runtime-settings-page', () => {
  beforeEach(() => { mocks.authFetch.mockReset(); mocks.toast.mockReset(); document.body.innerHTML = ''; });
  afterEach(() => { document.body.innerHTML = ''; });

  it('enforces config:view read-only, submits only dirty fields, and blocks memory without workspace ID', async () => {
    const r0 = await mount(['config:view']);
    expect([r0.root.querySelector('button[data-action="save"]'), r0.root.querySelector('button[data-action="reset"]'), r0.root.querySelector<HTMLInputElement>('input[aria-label="会话保留天数"]')?.disabled]).toEqual([null, null, true]);
    expect(r0.root.textContent).toContain('仅具查看权限');
    r0.p.remove();

    mocks.authFetch.mockReset();
    const { p, root } = await mount(['config:manage']);
    const ret = root.querySelector<HTMLInputElement>('input[aria-label="会话保留天数"]')!;
    ret.value = '60'; ret.dispatchEvent(new Event('input'));
    const updated = baseSnapshot({ hasStoredOverrides: true, overrides: { sessionRetentionDays: 60 } });
    updated.effective.sessionRetentionDays = 60; updated.sources.sessionRetentionDays = 'db';
    mocks.authFetch.mockResolvedValueOnce(jsonResponse(updated));
    root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true })); await flush(p);
    expect(mocks.authFetch).toHaveBeenCalledTimes(2);
    expect([mocks.authFetch.mock.calls[1][0], mocks.authFetch.mock.calls[1][1].method, JSON.parse(String(mocks.authFetch.mock.calls[1][1].body))]).toEqual(['/api/config/runtime-settings', 'PUT', { sessionRetentionDays: 60 }]);
    expect(mocks.toast).toHaveBeenCalledWith('运行参数已保存并生效', 'success');

    const toggle = root.querySelector<HTMLInputElement>('input[aria-label="启用记忆管线"]')!;
    toggle.checked = true; toggle.dispatchEvent(new Event('change'));
    root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true })); await flush(p);
    expect(mocks.authFetch).toHaveBeenCalledTimes(2);
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('工作区 ID');
  });

  it('guards novalidate, badInput numeric drafts, maxIterations > 200 without longChat, and single-field clear (P1-1/P1-5/P2-1)', async () => {
    const snap = baseSnapshot(); snap.effective.agentChatRunTimeoutMs = 172_800_000; snap.sources.agentChatRunTimeoutMs = 'env';
    const m1 = await mount(['config:manage'], snap);
    const form = m1.root.querySelector('form')!;
    expect(form.hasAttribute('novalidate')).toBe(true);
    const llmIn = m1.root.querySelector<HTMLInputElement>('input[aria-label="模型请求超时（秒）"]')!;
    Object.defineProperty(llmIn, 'validity', { configurable: true, value: { badInput: true } });
    llmIn.value = ''; llmIn.dispatchEvent(new Event('input'));
    form.dispatchEvent(new Event('submit', { cancelable: true })); await flush(m1.p);
    expect([mocks.authFetch.mock.calls.length, m1.root.querySelector('[role="alert"]')?.textContent?.includes('非负整数')]).toEqual([1, true]);

    Object.defineProperty(llmIn, 'validity', { configurable: true, value: { badInput: false } });
    llmIn.value = '120'; llmIn.dispatchEvent(new Event('input'));
    const maxIter = m1.root.querySelector<HTMLInputElement>('input[aria-label="最大迭代步数"]')!;
    maxIter.value = '250'; maxIter.dispatchEvent(new Event('input'));
    form.dispatchEvent(new Event('submit', { cancelable: true })); await flush(m1.p);
    expect([mocks.authFetch.mock.calls.length, m1.root.querySelector('[role="alert"]')?.textContent?.includes('200')]).toEqual([1, true]);
    m1.p.remove();

    // Clear single override preserves other dirty edits + badInput preserves draft
    const snap2 = baseSnapshot({ hasStoredOverrides: true, overrides: { llmTimeoutS: 180 } });
    snap2.effective.llmTimeoutS = 180; snap2.sources.llmTimeoutS = 'db';
    const m2 = await mount(['config:manage'], snap2);
    const ret = m2.root.querySelector<HTMLInputElement>('input[aria-label="会话保留天数"]')!;
    ret.value = '77'; ret.dispatchEvent(new Event('input'));
    mocks.authFetch.mockResolvedValueOnce(jsonResponse(baseSnapshot()));
    m2.root.querySelector<HTMLButtonElement>('button[data-clear="llmTimeoutS"]')!.click(); await flush(m2.p);
    expect([ret.value, m2.root.querySelector<HTMLInputElement>('input[aria-label="模型请求超时（秒）"]')!.value]).toEqual(['77', '']);

    ret.value = '1'; ret.dispatchEvent(new Event('input')); await flush(m2.p);
    expect(m2.p.sessionRetentionDays).toBe('1');
    Object.defineProperty(ret, 'validity', { configurable: true, value: { badInput: true } });
    Object.defineProperty(ret, 'value', { configurable: true, get: () => '', set: () => {} });
    ret.dispatchEvent(new Event('input')); await flush(m2.p);
    expect(m2.p.sessionRetentionDays).toBe('1');
  });
});
