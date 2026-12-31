import { expect, test, type Page } from '@playwright/test';
import { mountHarness } from './fixtures/app-fixture.ts';
import { createCredentialProbeFixture } from '../../apps/db-ops-api/tests/fixtures/llm-credential-probe.js';

// Explicit authorized fixture session; restricted settings never rely on cache.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('token', 'settings-fixture-token'));
  await page.route('**/api/auth/permissions', route => route.fulfill({ json: ['llm:view'] }));
});

const openModels = (page: Page) => mountHarness(
  page, '/settings/ai/models?', '<settings-shell></settings-shell>',
  ['views/settings-shell', 'views/llm-config'], { gotoPath: '/settings/ai/models?view=providers' },
);

for (const [name, modelId] of [['deepseek', 'deepseek-flash'], ['stepfun', 'step-3.5-flash-2603'], ['mimo', 'mimo-v2-flash']]) {
  test(`${name} credential binding: rejected URL change, draft key, saved test`, async ({ page }, testInfo) => {
    const fixture = await createCredentialProbeFixture(name, modelId);
    const errors: string[] = []; page.on('pageerror', e => errors.push(e.message));
    await page.route('**/api/llm/**', async route => {
      const response = await fixture.app.inject({
        method: route.request().method() as any, url: new URL(route.request().url()).pathname,
        headers: { authorization: 'fake-manager', 'content-type': 'application/json' }, payload: route.request().postData() || undefined,
      });
      await route.fulfill({ status: response.statusCode, contentType: 'application/json', body: response.body });
    });
    try {
      await openModels(page);
      const key = page.locator('input[autocomplete="new-password"]');
      const loadBtn = page.getByRole('button', { name: '加载模型', exact: true });
      const testBtn = page.getByRole('button', { name: '测试连接', exact: true });
      const testResult = page.getByRole('status', { name: '连接测试结果' });
      await expect(key).toHaveValue('');
      await loadBtn.click();
      await expect(page.getByLabel('模型清单', { exact: true })).toContainText(modelId);
      await testBtn.click();
      await expect(testResult).toContainText('连接成功');
      expect(fixture.keyReads()).toBe(2);
      await page.getByLabel('Base URL', { exact: true }).fill(fixture.origin + '/draft/v1');
      await testBtn.click();
      await expect(testResult).toContainText('LLM_CREDENTIAL_DESTINATION_MISMATCH');
      await loadBtn.click();
      await expect(page.locator('.form-hint[role="status"]')).toContainText('LLM_CREDENTIAL_DESTINATION_MISMATCH');
      expect(fixture.keyReads()).toBe(2); expect(fixture.calls).toHaveLength(2);
      await key.fill('fake-draft-key');
      await loadBtn.click();
      await expect(page.locator('.form-hint[role="status"]')).toContainText('已加载 1 个模型');
      await testBtn.click();
      await expect(testResult).toContainText('连接成功');
      expect(fixture.keyReads()).toBe(2);
      await page.getByRole('button', { name: '保存配置', exact: true }).click();
      await expect(page.getByRole('button', { name: '✓ 已保存配置' })).toBeVisible();
      await expect(key).toHaveValue('');
      await testBtn.click();
      await expect(testResult).toContainText('连接成功');
      expect(fixture.keyReads()).toBe(3);
      expect(fixture.calls.slice(2).every(call => call.path.startsWith('/draft/v1/') && call.credential?.includes('fake-draft-key'))).toBe(true);
      expect(errors).toEqual([]);
      await page.screenshot({ path: testInfo.outputPath('credential-binding.png'), fullPage: true });
    } finally { await fixture.close(); }
  });
}

for (const width of [390, 1280]) test(`loads models, applies parameters and saves the selected model at ${width}px`,
  { tag: width === 390 ? ['@visual-compat'] : [] }, async ({ page }, testInfo) => {
  await page.setViewportSize({ width, height: 900 });
  const errors: string[] = []; page.on('pageerror', e => errors.push(e.message));
  const model = { id: 'step-3.5-flash-2603', name: 'Step 3.5 Flash 2603', contextWindow: 256000, maxTokens: 256000, supportsFunctionCall: true, supportsVision: false, parameterProvider: 'stepfun', parameterSource: 'catalog' };
  const provider = { id: 11, name: 'step', display_name: 'StepFun', enabled: true, is_default: true,
    api_base_url: 'https://api.stepfun.com/step_plan/v1', default_model: model.id, context_window: 4096, max_tokens: 2048, supports_function_call: true, models_supported: [] as any[] };
  const writes: any[] = [];
  let fail = false;
  await page.route('**/api/llm/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/models')) {
      expect(route.request().method()).toBe('POST');
      expect(route.request().postDataJSON()).toMatchObject({ providerName: 'step', baseURL: provider.api_base_url });
      return route.fulfill(fail ? { status: 502, json: { error: 'MODEL_DISCOVERY_HTTP_401' } } : { json: { source: 'api', models: [model, { id: 'unknown-next', parameterSource: 'unknown' }] } });
    }
    if (route.request().method() === 'PUT') {
      const body = route.request().postDataJSON(); writes.push(body);
      Object.assign(provider, { context_window: body.contextWindow, default_model: body.model, supports_function_call: body.supportsFunctionCall, models_supported: body.modelsSupported });
      return route.fulfill({ json: { success: true } });
    }
    return route.fulfill({ json: path.endsWith('/configs') ? [provider] : [] });
  });
  await openModels(page);
  await expect(page.locator('llm-config-page .advanced')).toHaveCount(0);
  await expect(page.getByLabel('Max Tokens', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('上下文窗口', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('供应商参数目录', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '加载模型', exact: true }).click();
  const modelList = page.getByLabel('模型清单', { exact: true });
  await expect(modelList).toContainText(model.name);
  await expect(modelList).toContainText('256,000');
  await expect(modelList).toContainText('工具调用');
  await page.screenshot({ path: testInfo.outputPath('model-parameters.png'), fullPage: true });
  const listBox = await modelList.boundingBox(), panelBox = await page.locator('llm-config-page').boundingBox();
  expect(listBox!.x + listBox!.width).toBeLessThanOrEqual(panelBox!.x + panelBox!.width + 1);

  // Synced model specs stay locked until explicit manual override
  await page.getByRole('button', { name: `编辑模型 ${model.name}`, exact: true }).click();
  await expect(page.getByLabel('模型上下文窗口', { exact: true })).toBeDisabled();
  await page.getByRole('button', { name: '手动覆盖', exact: true }).click();
  await expect(page.getByLabel('模型上下文窗口', { exact: true })).toBeEnabled();
  await page.getByRole('button', { name: '恢复同步值', exact: true }).click();
  await expect(page.getByLabel('模型上下文窗口', { exact: true })).toBeDisabled();
  await page.getByRole('button', { name: '取消', exact: true }).click();

  await page.getByRole('button', { name: '保存配置', exact: true }).click();
  await expect(page.getByRole('button', { name: '✓ 已保存配置' })).toBeVisible();
  expect(writes.at(-1)).toMatchObject({ contextWindow: 256000, supportsFunctionCall: true, model: model.id });
  expect(writes.at(-1)).not.toHaveProperty('maxTokens');
  await page.reload();
  await expect(page.getByLabel('模型清单', { exact: true })).toContainText('256,000');
  fail = true;
  await page.getByRole('button', { name: '加载模型', exact: true }).click();
  await expect(page.locator('.form-hint[role="status"]')).toContainText('MODEL_DISCOVERY_HTTP_401');
  await page.getByRole('button', { name: '将 unknown-next 设为默认模型', exact: true }).click();
  await expect(page.locator('.form-hint[role="status"]')).toContainText('参数未知');
  await page.getByRole('button', { name: '保存配置', exact: true }).click();
  await expect(page.locator('.msg-err')).toContainText('上下文窗口');
  expect(writes).toHaveLength(1);
  expect(errors).toEqual([]);
});

for (const width of [390, 1280]) test(`scene assignments persist and report invalid bindings at ${width}px`,
  { tag: width === 390 ? ['@visual-compat'] : [] }, async ({ page }, testInfo) => {
  await page.setViewportSize({ width, height: 900 });
  const errors: string[] = []; page.on('pageerror', e => errors.push(e.message));
  const providers = [{ id: 1, name: 'primary', display_name: 'Primary', enabled: true, is_default: true, default_model: 'base', models_supported: [{ id: 'fast' }], supports_function_call: true }];
  let binding: { provider_id: number; model: string } | null = null, invalid = false;
  const writes: unknown[] = [];
  await page.route('**/api/llm/**', async route => {
    if (route.request().method() === 'PUT') {
      const body = route.request().postDataJSON(); writes.push(body);
      binding = body.provider_id === null ? null : body;
      return route.fulfill({ json: { success: true } });
    }
    if (route.request().url().endsWith('/configs')) return route.fulfill({ json: providers });
    return route.fulfill({ json: ['default', 'chat', 'sql_analysis', 'fault_diagnosis', 'health_check'].map(scene => ({
      scene, binding: scene === 'chat' ? binding : null,
      effective: invalid && scene === 'chat' ? null : { provider_id: 1, provider_name: 'Primary', model: scene === 'chat' && binding ? binding.model : 'base', source: scene === 'chat' && binding ? 'scene' : 'default' },
      error: invalid && scene === 'chat' ? 'LLM 配置错误：绑定提供商已禁用' : null,
    })) });
  });
  await openModels(page);
  const sceneTab = page.getByRole('tab', { name: '场景分配', exact: true });
  await expect(page.getByRole('tab', { name: '模型提供商', exact: true })).toHaveAttribute('aria-selected', 'true');
  const displayInput = page.getByLabel('显示名称', { exact: true });
  await expect(displayInput).toHaveValue('Primary');
  await displayInput.fill('Primary Draft');
  await sceneTab.click();
  await expect(page.locator('.sidebar')).toHaveCount(0);
  await page.getByRole('tab', { name: '模型提供商', exact: true }).click();
  await expect(displayInput).toHaveValue('Primary Draft');
  await page.screenshot({ path: testInfo.outputPath('models.png'), fullPage: true });
  await sceneTab.click();
  const chat = page.locator('app-card').filter({ has: page.getByText('智能对话', { exact: true }) });
  await expect(chat).toContainText('Primary / base（全局默认）');
  await page.getByLabel('智能对话提供商', { exact: true }).selectOption('1');
  await page.getByLabel('智能对话模型', { exact: true }).selectOption('fast');
  await chat.getByRole('button', { name: '保存分配' }).click();
  await expect(chat).toContainText('Primary / fast');
  expect(writes.at(-1)).toEqual({ provider_id: 1, model: 'fast' });
  await page.reload(); await sceneTab.click();
  await expect(page.getByLabel('智能对话模型', { exact: true })).toHaveValue('fast');
  invalid = true;
  await page.reload(); await sceneTab.click();
  await expect(chat).toContainText('绑定提供商已禁用');
  await page.screenshot({ path: testInfo.outputPath('scenes.png'), fullPage: true });
  const selectBox = await page.getByLabel('智能对话提供商', { exact: true }).boundingBox();
  expect(selectBox!.width).toBeGreaterThan(200);
  expect(selectBox!.x + selectBox!.width).toBeLessThanOrEqual(width);
  invalid = false;
  await page.getByLabel('智能对话提供商', { exact: true }).selectOption('');
  await chat.getByRole('button', { name: '保存分配' }).click();
  await expect(chat).toContainText('Primary / base（全局默认）');
  expect(writes.at(-1)).toEqual({ provider_id: null });
  expect(errors).toEqual([]);
});
