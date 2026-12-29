import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../../testing/test-harness.ts";

const { post, get, put, remove } = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn(), put: vi.fn(), remove: vi.fn() }));
vi.mock("../../../api/index.js", () => ({ apiClient: { post, get, put, delete: remove } }));

import "./llm-config.js";

async function mountPage() {
  const el = document.createElement('llm-config-page') as any;
  document.body.append(el);
  await el._load();
  await el.updateComplete;
  return el;
}

afterEach(() => {
  document.querySelectorAll('llm-config-page').forEach(el => el.remove());
  vi.useRealTimers();
});

describe('model loading and parameter selection', () => {
  const model = { id: 'step-3.5-flash-2603', name: 'Step 3.5 Flash 2603', contextWindow: 256000, maxTokens: 256000, supportsFunctionCall: true, supportsVision: false, parameterSource: 'catalog' };
  beforeEach(() => {
    get.mockReset(); put.mockReset(); post.mockReset();
    get.mockImplementation(async (url: string) => url === '/llm/configs' ? [{ id: 11, name: 'step', default_model: model.id, context_window: 4096, max_tokens: 2048, supports_function_call: false, models_supported: [] }] : []);
    post.mockResolvedValue({ models: [model], source: 'api' });
    put.mockResolvedValue({ success: true });
  });

  it('loads using unsaved draft, omits provider-level Max Tokens, supports per-model lock/override & non-chat cleanup, and persists manual models', async () => {
    const el = await mountPage();
    expect(el.shadowRoot.querySelector('input[aria-label="Max Tokens"]')).toBeNull();
    expect(el.shadowRoot.querySelector('input[aria-label="上下文窗口"]')).toBeNull();
    expect(el.shadowRoot.querySelector('select[aria-label="选择模型"]')).toBeNull();
    expect(el.shadowRoot.querySelector('.advanced')).toBeNull();

    el.form = { ...el.form, api_base_url: 'https://api.stepfun.com/v1', api_key: 'draft-key' };
    await el.updateComplete;
    const load = el.shadowRoot.querySelector('[data-testid="load-models"]');
    expect(load).not.toBeNull();
    post.mockResolvedValueOnce({
      models: [model, { id: 'stepaudio-2.5-tts', name: 'stepaudio-2.5-tts', parameterSource: 'unknown' }],
      source: 'api',
    });
    const notifySpy = vi.fn();
    window.addEventListener('slide-llm-configs-updated', notifySpy);
    try {
      load.click();
      await vi.waitFor(() => expect(post).toHaveBeenCalled());
      await vi.waitFor(() => expect(el.form.models).toHaveLength(2));
      await el.updateComplete;
      expect(post).toHaveBeenCalledWith('/llm/models', expect.objectContaining({ providerName: 'step', baseURL: 'https://api.stepfun.com/v1', apiKey: 'draft-key' }));
      expect(el.form.api_key).toBe('draft-key');
      expect(el.shadowRoot.querySelector('.model-list').textContent).toContain('256,000');
      expect(el.shadowRoot.querySelector('.model-list').textContent).toContain('工具调用');

      // Remove detected non-chat model with one click
      const nonChatBtn = Array.from<HTMLButtonElement>(el.shadowRoot.querySelectorAll('button')).find(b => b.textContent?.includes('移除非对话模型'));
      expect(nonChatBtn).toBeTruthy();
      nonChatBtn!.click();
      await el.updateComplete;
      expect(el.form.models).toHaveLength(1);

      // Auto-synced model specs are locked read-only until explicit override, and can restore synced values
      el.shadowRoot.querySelector('button[aria-label="编辑模型 Step 3.5 Flash 2603"]').click();
      await el.updateComplete;
      const ctxInput = el.shadowRoot.querySelector('input[aria-label="模型上下文窗口"]');
      expect(ctxInput.disabled).toBe(true);
      const unlockBtn = Array.from<HTMLButtonElement>(el.shadowRoot.querySelectorAll('button')).find(b => b.textContent?.trim() === '手动覆盖');
      expect(unlockBtn).toBeTruthy();
      unlockBtn!.click();
      await el.updateComplete;
      expect(el.shadowRoot.querySelector('input[aria-label="模型上下文窗口"]').disabled).toBe(false);
      ctxInput.value = '128000';
      ctxInput.dispatchEvent(new Event('input'));
      await el.updateComplete;
      expect(el.modelDraft.parameterSource).toBe('manual');
      const restoreBtn = Array.from<HTMLButtonElement>(el.shadowRoot.querySelectorAll('button')).find(b => b.textContent?.trim() === '恢复同步值');
      expect(restoreBtn).toBeTruthy();
      restoreBtn!.click();
      await el.updateComplete;
      expect(el.modelDraft.contextWindow).toBe(256000);
      expect(el.modelDraft.parameterSource).toBe('catalog');
      el.modelDraft = null;
      await el.updateComplete;

      await el._save();
      const savePayload = put.mock.calls.at(-1)?.[1];
      expect(savePayload).toMatchObject({ contextWindow: 256000, supportsFunctionCall: true, modelsSupported: [model], apiKey: 'draft-key' });
      expect(savePayload).not.toHaveProperty('maxTokens');
      expect(el.form.api_key).toBe('');
      expect(notifySpy).toHaveBeenCalled();

      // Manual custom proxy params via per-model list
      el.form = { ...el.form, provider_type: 'mimo', default_model: 'custom-id', context_window: 64000, supports_function_call: true, models: [] };
      await el._save();
      expect(put).toHaveBeenLastCalledWith('/llm/configs/11', expect.objectContaining({
        modelsSupported: [expect.objectContaining({ id: 'custom-id', contextWindow: 64000, supportsFunctionCall: true, parameterProvider: 'mimo', parameterSource: 'manual' })],
      }));
    } finally {
      window.removeEventListener('slide-llm-configs-updated', notifySpy);
    }
  });

  it.each(['名'.repeat(51), '名'.repeat(100), '😀'.repeat(100)])('#300 saves the full supported display name', async displayName => {
    const el = await mountPage();
    el.form = { ...el.form, display_name: displayName };
    await el.updateComplete;
    expect(el.shadowRoot.querySelector('#provider-display').value).toBe(displayName);
    expect(el.shadowRoot.querySelector('#provider-display-hint').textContent).toContain('100');
    await el._save();
    expect(put).toHaveBeenCalledWith('/llm/configs/11', expect.objectContaining({ displayName }));
  });

  it('#300 blocks overlong names, surfaces load failures, ignores late discovery, and validates unknown models', async () => {
    const el = await mountPage();
    el.form = { ...el.form, display_name: '名'.repeat(101) };
    await el._save(); await el.updateComplete;
    expect(put).not.toHaveBeenCalled();
    expect(el.form.display_name).toHaveLength(101);
    expect(el.shadowRoot.textContent).toContain('显示名称最多 100 个字符');

    // Load failure preserves draft
    el.form = { ...el.form, display_name: 'ok', api_base_url: 'https://api.stepfun.com/v1', models: [model], api_key: 'draft-key' };
    post.mockRejectedValueOnce(new Error('MODEL_DISCOVERY_HTTP_401'));
    await el._fetchModels(); await el.updateComplete;
    expect(el.shadowRoot.textContent).toContain('MODEL_DISCOVERY_HTTP_401');
    expect(el.form.models).toEqual([model]); expect(el.form.api_key).toBe('draft-key');

    // Unknown model without contextWindow blocked
    el.form = { ...el.form, models: [{ id: 'unknown', parameterSource: 'unknown' }] };
    el._selectModel('unknown');
    await el._save(); await el.updateComplete;
    expect(put).not.toHaveBeenCalled();
    expect(el.shadowRoot.textContent).toContain('上下文窗口');

    // Late discovery response ignored after provider switch
    const d = deferred<any>();
    post.mockReturnValueOnce(d.promise);
    const pending = el._fetchModels();
    el._selectProvider({ id: 5, name: 'deepseek', default_model: 'deepseek-v4-flash', context_window: 128000, max_tokens: 2048 });
    d.resolve({ models: [model], source: 'api' }); await pending;
    expect(el.form.name).toBe('deepseek'); expect(el.form.models).toEqual([]);
  });

  it('edits per-model reasoning protocol and custom levels in the model dialog', async () => {
    const el = await mountPage();
    el._selectProvider({
      id: 5, name: 'deepseek', default_model: 'deepseek-flash', context_window: 1048576, max_tokens: 4096,
      models_supported: [{ id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash', contextWindow: 1048576, maxTokens: 393216 }],
    });
    await el.updateComplete;
    el.shadowRoot.querySelector('button[aria-label="编辑模型 DeepSeek-V4.1-Flash"]').click();
    await el.updateComplete;

    const protocolSel = el.shadowRoot.querySelector('select[aria-label="推理控制协议"]');
    protocolSel.value = 'deepseek_thinking';
    protocolSel.dispatchEvent(new Event('change'));
    await el.updateComplete;

    const levelsInput = el.shadowRoot.querySelector('input[aria-label="允许的推理档位"]');
    expect(levelsInput.value).toBe('none, low, high, max');
    levelsInput.value = 'none, low, high, max, ultra';
    levelsInput.dispatchEvent(new Event('input'));
    await el.updateComplete;

    put.mockResolvedValueOnce({ success: true });
    await el._saveModel();
    expect(put).toHaveBeenCalledWith('/llm/configs/5', expect.objectContaining({
      modelsSupported: [expect.objectContaining({
        id: 'deepseek-flash',
        reasoning: { protocol: 'deepseek_thinking', levels: ['none', 'low', 'high', 'max', 'ultra'], defaultLevel: 'low' },
      })],
    }));
  });
});

describe('connection test feedback lifecycle', () => {
  const providers = [
    { id: 1, name: 'deepseek', default_model: 'base', api_base_url: 'https://example.test/v1', enabled: true },
    { id: 2, name: 'step', default_model: 'other', enabled: true },
  ];
  beforeEach(() => {
    get.mockReset(); post.mockReset();
    get.mockImplementation(async (url: string) => url === '/llm/configs' ? providers : []);
    post.mockResolvedValue({ success: true, message: '连接成功' });
  });

  it('sends unsaved draft, renders persistent polite result region, keeps errors >8s, and prevents timer races', async () => {
    const el = await mountPage(), kSnake = 'api_' + 'key', kCamel = 'api' + 'Key';
    el.form = { ...el.form, name: 'deepseek', [kSnake]: 'new-unsaved-key', api_base_url: 'https://example.test/v1', default_model: 'deepseek-chat-new', api_format: 'openai-completions', deployment_type: 'api' };
    const resp = deferred<any>(); post.mockReturnValueOnce(resp.promise);
    const run = el._test(el.editing); await el.updateComplete;
    expect(post).toHaveBeenCalledWith('/llm/test', {
      providerName: 'deepseek', [kCamel]: 'new-unsaved-key', baseURL: 'https://example.test/v1',
      model: 'deepseek-chat-new', apiFormat: 'openai-completions', deploymentType: 'api',
    });
    const region = el.shadowRoot.querySelector('[aria-label="连接测试结果"]');
    expect(region.previousElementSibling.className).toBe('actions-bar');
    expect(region.getAttribute('aria-live')).toBe('polite');
    expect(region.textContent).toContain('正在测试连接');
    resp.resolve({ success: true, message: '连接成功' }); await run; await el.updateComplete;
    expect(region.textContent).toContain('连接成功');
    expect(el.shadowRoot.querySelectorAll('[aria-label="连接测试结果"]')).toHaveLength(1);
    vi.useFakeTimers(); await vi.advanceTimersByTimeAsync(9000); await el.updateComplete;
    expect(region.textContent).toContain('连接成功');

    // Diagnostic errors stay readable >8s & network rejection shows locally
    for (const err of ['认证失败：401', '余额不足：402', '网络失败：ECONNRESET']) {
      post.mockResolvedValueOnce({ success: false, error: err });
      await el._test(el.editing); await el.updateComplete;
      await vi.advanceTimersByTimeAsync(9000); await el.updateComplete;
      expect(el.shadowRoot.querySelector('[aria-label="连接测试结果"]').textContent).toContain(err);
    }
    post.mockRejectedValueOnce(new Error('Failed to fetch'));
    await el._test(el.editing); await el.updateComplete;
    expect(el.shadowRoot.querySelector('[aria-label="连接测试结果"]').textContent).toContain('Failed to fetch');

    // Previous timer does not clear newer result
    post.mockResolvedValueOnce({ success: true, message: '连接成功' });
    await el._test(el.editing); await vi.advanceTimersByTimeAsync(4000);
    post.mockResolvedValueOnce({ success: true, message: '最新结果' });
    await el._test(el.editing); await vi.advanceTimersByTimeAsync(5000); await el.updateComplete;
    expect(el.shadowRoot.textContent).toContain('最新结果');
  });

  it.each(['resolve', 'reject'] as const)('ignores late %s after switching away and back, without ending the newer request', async outcome => {
    const el = await mountPage(); const old = deferred<any>(), current = deferred<any>();
    post.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
    const first = el._test(el.editing);
    el._selectProvider(providers[1]); el._selectProvider(providers[0]);
    const second = el._test(el.editing);
    if (outcome === 'resolve') old.resolve({ success: true, message: '旧结果' }); else old.reject(new Error('旧错误'));
    await first; await el.updateComplete;
    expect(el.shadowRoot.querySelector('[aria-label="连接测试结果"]').textContent).toContain('正在测试连接');
    expect(el.shadowRoot.querySelector('.actions-bar button').disabled).toBe(true);
    current.resolve({ success: true, message: '新结果' }); await second; await el.updateComplete;
    expect(el.shadowRoot.textContent).toContain('新结果');
    expect(el.shadowRoot.textContent).not.toMatch(/旧结果|旧错误/);
  });

  it('invalidates feedback on draft edits, model selection, picker open, or disconnect', async () => {
    const el = await mountPage(); const resp = deferred<any>(); post.mockReturnValueOnce(resp.promise);
    const run = el._test(el.editing);
    const input = el.shadowRoot.querySelector('input[aria-label="Base URL"]');
    input.value = 'https://changed.test/v1'; input.dispatchEvent(new Event('input', { bubbles: true }));
    input.value = providers[0].api_base_url; input.dispatchEvent(new Event('input', { bubbles: true }));
    resp.resolve({ success: true, message: '旧草稿结果' }); await run; await el.updateComplete;
    expect(el.shadowRoot.textContent).not.toContain('旧草稿结果');
    expect(el.shadowRoot.querySelector('.actions-bar button').disabled).toBe(false);

    post.mockResolvedValueOnce({ success: true, message: '连接成功' });
    await el._test(el.editing); await el.updateComplete;
    el._selectModel('changed'); await el.updateComplete;
    expect(el.shadowRoot.textContent).not.toContain('连接成功');
    for (const leave of [() => el._openAddPicker(), () => el.remove()]) {
      el._selectProvider(providers[0]); const d = deferred<any>(); post.mockReturnValueOnce(d.promise);
      const r = el._test(el.editing); leave(); d.resolve({ success: true, message: '离开后的结果' }); await r;
      expect(el.testResult).toBeNull(); expect(el.testing).toBe(false);
    }
  });
});

describe('scene assignments, initial selection, and historical protocol', () => {
  const providers = [{ id: 1, name: 'primary', display_name: 'Primary', enabled: true, is_default: true, default_model: 'base', models_supported: [{ id: 'fast' }] }];
  const scenes = [{ scene: 'chat', binding: null, effective: { provider_id: 1, provider_name: 'Primary', model: 'base', source: 'default' }, error: null }];

  it('edits scene references, displays dangling bindings, and preserves draft on save failure', async () => {
    get.mockReset(); put.mockReset();
    get.mockImplementation(async (url: string) => url === '/llm/configs' ? providers : scenes);
    put.mockResolvedValue({ success: true });
    const el = await mountPage();
    el.activeTab = 'scenes'; await el.updateComplete;
    expect(el.shadowRoot.textContent).toContain('Primary / base（全局默认）');
    const sel = el.shadowRoot.querySelector('select'); sel.value = '1'; sel.dispatchEvent(new Event('change')); await el.updateComplete;
    const mod = el.shadowRoot.querySelectorAll('select')[1]; mod.value = 'fast'; mod.dispatchEvent(new Event('change')); await el.updateComplete;
    await el._saveScene('chat');
    expect(put).toHaveBeenCalledWith('/llm/scenes/chat', { provider_id: 1, model: 'fast' });
    await el._saveScene('chat');
    expect(put).toHaveBeenLastCalledWith('/llm/scenes/chat', { provider_id: null });
    el.remove();

    get.mockImplementation(async (url: string) => url === '/llm/configs' ? providers : [{ scene: 'chat', binding: { provider_id: 99, model: 'gone' }, effective: null, error: '提供商已删除' }]);
    const el2 = await mountPage();
    el2.activeTab = 'scenes'; await el2.updateComplete;
    expect(el2.shadowRoot.textContent).toContain('提供商已删除');
    expect(el2.shadowRoot.querySelector('select').value).toBe('99');
    put.mockRejectedValueOnce(new Error('保存失败'));
    await el2._saveScene('chat'); await el2.updateComplete;
    expect(el2.shadowRoot.querySelector('[role="alert"]').textContent).toContain('保存失败');
    expect(el2.sceneDrafts.chat.provider_id).toBe(99);
  });

  it.each([
    [[{ id: 1, enabled: true }, { id: 2, enabled: true, is_default: true }], 2],
    [[{ id: 1, enabled: false }, { id: 2, enabled: true }], 2],
    [[{ id: 1, enabled: false }], 1],
    [[], null],
  ])('opens default or available provider for %j', async (rows, selectedId) => {
    get.mockImplementation(async (url: string) => url === '/llm/configs' ? rows.map(r => ({ ...r, name: 'provider', default_model: 'base' })) : []);
    const el = document.createElement('llm-config-page') as any;
    await el._load();
    expect(el.selectedId).toBe(selectedId);
    expect(el.viewMode).toBe(selectedId === null ? 'picker' : 'form');
    if (selectedId !== null) expect(el.form.default_model).toBe('base');
  });

  it('#471 keeps unsupported historical protocol visible and blocks saving until migrated', async () => {
    put.mockReset(); get.mockResolvedValue([]);
    const el = await mountPage();
    el._selectProvider({ id: 1, name: 'google', api_format: 'google-generative-ai', enabled: true, context_window: 64000, max_tokens: 2048, default_model: 'gemini' });
    await el.updateComplete;
    const select = el.shadowRoot.querySelector('#api-format');
    expect(select.value).toBe('google-generative-ai');
    expect(select.selectedOptions[0].disabled).toBe(true);
    expect(el.shadowRoot.textContent).toContain('迁移');
    await el._save();
    expect(put).not.toHaveBeenCalled();
    expect(el.form.api_format).toBe('google-generative-ai');
  });
});

describe('save outcome separates persistence from runtime application & refresh ordering (#665)', () => {
  const provider = {
    id: 11, name: 'step', display_name: 'Step', enabled: true, is_default: true,
    api_base_url: 'https://example.test/v1', default_model: 'model', context_window: 64000, max_tokens: 2048,
    models_supported: [{ id: 'model', contextWindow: 64000, maxTokens: 2048 }],
  };
  const warning = (el: any) => el.shadowRoot.querySelector('[aria-label="运行时应用结果"]');
  const confirmed = (el: any) => el.shadowRoot.querySelector('[aria-label="操作结果"]');

  beforeEach(() => {
    get.mockReset(); put.mockReset(); post.mockReset(); remove.mockReset();
    get.mockImplementation(async (url: string) => url === '/llm/configs' ? [provider] : []);
  });

  it('distinguishes unapplied saves, sanitizes reloadError, retries runtime application, and clears stale warnings/errors', async () => {
    const el = await mountPage();

    // Unapplied save
    put.mockResolvedValueOnce({ success: true, applied: false, reloadError: 'LLM_CONFIGURATION_UNAVAILABLE' });
    await el._save(); await el.updateComplete;
    expect(el.savedOk).toBe(false);
    expect(warning(el).textContent).toMatch(/已保存.*尚未应用.*LLM_CONFIGURATION_UNAVAILABLE/s);
    expect(el.shadowRoot.querySelector('.btn-primary').textContent).not.toContain('已保存配置');

    // Retry from warning succeeds
    put.mockResolvedValueOnce({ success: true, applied: true });
    warning(el).querySelector('button').click();
    await vi.waitFor(() => expect(el.savedOk).toBe(true)); await el.updateComplete;
    expect(warning(el)).toBeNull();
    expect(el.shadowRoot.querySelector('.btn-primary').textContent).toContain('已保存配置');

    // Free-form reloadError sanitized
    put.mockResolvedValueOnce({ success: true, applied: false, reloadError: 'upstream said key sk-ant-secret rejected' });
    await el._save(); await el.updateComplete;
    expect(el.shadowRoot.textContent).not.toContain('sk-ant-secret');
    expect(warning(el).textContent).toContain('尚未应用');

    // Following applied toggle clears prior save warning
    post.mockResolvedValueOnce({ success: true, applied: true });
    await el._toggle(el.editing); await el.updateComplete;
    expect(warning(el)).toBeNull();
    expect(confirmed(el).textContent).toContain('已应用到运行时');

    // Rejected save reports alert
    put.mockRejectedValueOnce(new Error('保存失败'));
    await el._save(); await el.updateComplete;
    expect(el.savedOk).toBe(false);
    expect(warning(el)).toBeNull();
    expect(el.shadowRoot.querySelector('[role="alert"]').textContent).toContain('保存失败');

    // Unapplied toggle drops earlier savedOk
    put.mockResolvedValueOnce({ success: true, applied: true });
    await el._save(); await el.updateComplete;
    expect(el.savedOk).toBe(true);
    post.mockResolvedValueOnce({ success: true, applied: false, reloadError: 'LLM_CONFIGURATION_UNAVAILABLE' });
    await el._toggle(el.editing); await el.updateComplete;
    expect(el.savedOk).toBe(false);
    expect(el.shadowRoot.querySelector('.btn-primary').textContent).not.toContain('已保存配置');
    expect(warning(el).textContent).toContain('启用状态已保存');
    expect(confirmed(el)).toBeNull();

    // Create provider unapplied
    el._openCustomForm();
    el.form = { ...el.form, name: 'new-provider', default_model: 'new-model', context_window: 64000 };
    post.mockResolvedValueOnce({ success: true, providerId: 12, applied: false, reloadError: 'LLM_CONFIGURATION_UNAVAILABLE' });
    await el._save(); await el.updateComplete;
    expect(post).toHaveBeenCalledWith('/llm/configs', expect.objectContaining({ name: 'new-provider' }));
    expect(el.savedOk).toBe(false);
    expect(warning(el).textContent).toContain('尚未应用');
  });

  it.each([
    ['启停', (el: any) => el._toggle(el.editing), '/llm/configs/11/toggle', '启用状态'],
    ['默认切换', (el: any) => el._setDefault(el.editing), '/llm/configs/11/default', '默认提供商'],
  ])('handles unapplied outcome and error->success replacement for %s', async (label, action, endpoint, subject) => {
    const el = await mountPage();
    post.mockResolvedValueOnce({ success: true, applied: false, reloadError: 'LLM_CONFIGURATION_UNAVAILABLE' });
    await action(el); await el.updateComplete;
    expect(post).toHaveBeenCalledWith(endpoint);
    expect(warning(el).textContent).toContain('LLM_CONFIGURATION_UNAVAILABLE');

    post.mockRejectedValueOnce(new Error(`${label}失败`));
    await action(el); await el.updateComplete;
    expect(el.shadowRoot.querySelector('[role="alert"]').textContent).toContain(`${label}失败`);

    post.mockResolvedValueOnce({ success: true, applied: true });
    await action(el); await el.updateComplete;
    expect(el.formMsg).toBeNull();
    expect(el.shadowRoot.querySelector('[role="alert"]')).toBeNull();
    expect(warning(el)).toBeNull();
    expect(confirmed(el).textContent).toMatch(new RegExp(`${subject}.*已应用到运行时`));
  });

  it.each(['启停', '删除'])('retries runtime application after %s without repeating the mutation', async (action) => {
    const el = await mountPage();
    const unapplied = { success: true, applied: false, reloadError: 'LLM_CONFIGURATION_UNAVAILABLE' };
    if (action === '删除') {
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
      remove.mockResolvedValueOnce(unapplied); get.mockResolvedValue([]);
      try { await el._delete(el.editing); } finally { confirm.mockRestore(); }
      expect(remove).toHaveBeenCalledExactlyOnceWith('/llm/configs/11');
      expect(el.viewMode).toBe('picker');
    } else {
      post.mockResolvedValueOnce(unapplied);
      await el._toggle(el.editing);
    }
    await el.updateComplete;
    post.mockResolvedValueOnce({ applied: true });
    warning(el).querySelector('button').click();
    await vi.waitFor(() => expect(warning(el)).toBeNull());
    expect(post.mock.calls).toEqual(action === '删除' ? [['/llm/configs/reload']] : [['/llm/configs/11/toggle'], ['/llm/configs/reload']]);
    expect(confirmed(el).textContent).toContain('已应用到运行时');
  });

  it.each(['resolve', 'reject'])('#665 ignores an old %s after a newer refresh and preserves scene drafts', async outcome => {
    get.mockResolvedValue([]);
    const el = document.createElement('llm-config-page') as any;
    const old = deferred<any>();
    const current = { id: 1, name: 'primary', enabled: true, is_default: true };
    el._selectProvider(current);
    get.mockReturnValueOnce(old.promise).mockResolvedValueOnce([current]);
    const first = el._load();
    await el._load(true);
    el.sceneDrafts = { chat: { provider_id: 1, model: 'unsaved' } };
    const draft = el.sceneDrafts;
    if (outcome === 'resolve') old.resolve([{ ...current, enabled: false, is_default: false }]);
    else old.reject(new Error('stale failure'));
    await first;
    expect(el).toMatchObject({ providers: [current], editing: current, sceneDrafts: draft, error: null, loading: false });
    expect(el.form).toMatchObject({ enabled: true, is_default: true });
  });

  it('#665 drops superseded scene reads and preserves concurrent scene drafts', async () => {
    const el = document.createElement('llm-config-page') as any;
    const s1 = deferred<any>();
    get.mockResolvedValueOnce([{ id: 1, name: 'old' }]).mockReturnValueOnce(s1.promise);
    const first = el._load(); await Promise.resolve();
    get.mockResolvedValueOnce([{ id: 2, name: 'new' }]).mockResolvedValueOnce([]);
    await el._load(true);
    s1.resolve([{ scene: 'chat', binding: { provider_id: 1, model: 'old' } }]);
    await first;
    expect(el.providers[0].id).toBe(2); expect(el.editing.id).toBe(2); expect(el.sceneDrafts).toEqual({});

    const p = { id: 1, name: 'primary', enabled: true, is_default: true };
    get.mockResolvedValueOnce([p]).mockResolvedValueOnce([{ scene: 'chat', binding: null }, { scene: 'health_check', binding: null }]);
    await el._load();
    const delayed = deferred<any>();
    get.mockResolvedValueOnce([p]).mockReturnValueOnce(delayed.promise);
    const refresh = el._load(true); await Promise.resolve();
    el.sceneDrafts = { ...el.sceneDrafts, chat: { provider_id: 1, model: 'unsaved' } };
    delayed.resolve([{ scene: 'chat', binding: null }, { scene: 'health_check', binding: { provider_id: 1, model: 'persisted' } }]);
    await refresh;
    expect(el.sceneDrafts).toEqual({ chat: { provider_id: 1, model: 'unsaved' }, health_check: { provider_id: 1, model: 'persisted' } });
  });
});
