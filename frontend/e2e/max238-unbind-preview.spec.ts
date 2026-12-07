import { expect, test, type Locator, type Page } from '@playwright/test';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Actual Lit, Fastify and a controlled seeded snapshot in owned non-3306 MySQL.
const api = `http://127.0.0.1:${process.env.MAX238_API_PORT ?? 51869}`;
const handle = fileURLToPath(new URL(`.max238-unbind-handle-${process.env.MAX238_API_PORT ?? 51869}.json`, import.meta.url));
const fixture = '/e2e/fixtures/max238-collect-now.html';
const removalHost = (page: Page) => page.locator('app-dialog[title="解除模板关联"]');
const removalDialog = (page: Page) => removalHost(page).getByRole('dialog', { name: '解除模板关联', exact: true });
const discard = (page: Page) => page.locator('app-dialog[title="放弃未发布的修改？"]').getByRole('button', { name: '放弃修改并继续' });
const choices = (host: Locator) => host.getByRole('checkbox', { name: /^选择模板 preview-/ });
const impactResponse = (page: Page) => page.waitForResponse(response => response.url().endsWith('/unbind-preview'));

async function checkDisabledDraft(host: Locator) {
  await host.getByRole('button', { name: '检查配置', exact: true }).click();
  const trial = host.page().waitForResponse(response => response.url().endsWith('/trial'));
  await host.getByRole('button', { name: '核对停用配置', exact: true }).click();
  const response = await trial;
  expect(response.status(), await response.text()).toBe(200);
  const apply = host.getByRole('button', { name: '应用配置', exact: true });
  await expect(apply).toBeEnabled();
  return apply;
}

async function waitForDelayedImpact() {
  await expect.poll(async () => (await (await fetch(`${api}/__test/delay`)).json()).delayed).toBe(true);
}

test.afterAll(async () => {
  expect((await fetch(`${api}/__test/shutdown`, { method: 'POST' })).ok).toBe(true);
  await expect.poll(() => existsSync(handle), { timeout: 30000 }).toBe(false);
});

test('shows the applied policy group and resource overrides without changing a binding', async ({ page }) => {
  const before = await (await fetch(`${api}/__test/snapshot`)).json();
  const writes: string[] = [];
  page.on('request', request => {
    if (request.method() !== 'GET' && new URL(request.url()).pathname.startsWith('/api/metrics/')) writes.push(request.url());
  });
  await page.goto(fixture);
  const host = page.locator('native-template-configuration');
  const binding = page.waitForResponse(response => response.url().endsWith('/api/metrics/template-bindings/instance/3'));
  await host.evaluate(node => { (node as HTMLElement & { resourceId: number }).resourceId = 3; });
  expect(await (await binding).json()).toMatchObject({
    effective: { revision: 1, configuration: {
      group_id: 'applied-policy-group', settings: { interval_ms: 45000, timeout_ms: 2250 },
      setting_sources: { interval_ms: 'resource', timeout_ms: 'group' },
    } },
  });
  await host.getByRole('button', { name: '查看采集运行', exact: true }).click();
  const runtime = host.locator('app-dialog[title="采集运行"]');
  await expect(runtime.getByRole('heading', { name: '生效采集设置', exact: true })).toBeVisible();
  await expect(runtime.getByText('策略组 applied-policy-group · 生效配置 1', { exact: true })).toBeVisible();
  const settings = runtime.locator('app-data-table[aria-label="生效采集设置"]');
  const row = (label: string) => settings.getByRole('row').filter({ hasText: label });
  await expect(row('默认采集周期').getByRole('cell')).toHaveText(['默认采集周期', '45 秒', '本资源覆盖']);
  await expect(row('采集超时').getByRole('cell')).toHaveText(['采集超时', '2250 毫秒', '策略组 · applied-policy-group']);
  const overrides = runtime.getByRole('region', { name: '监控项与模板参数覆盖', exact: true });
  await expect(overrides.getByRole('row').filter({ hasText: 'sample_batch' }).getByRole('cell', { name: '25', exact: true })).toBeVisible();
  await expect(overrides.getByRole('cell', { name: '本资源覆盖 · 配置为启用', exact: true })).toBeVisible();
  await expect(runtime.locator('.policy-summary').locator('input, select, button')).toHaveCount(0);
  await runtime.getByRole('button', { name: '关闭', exact: true }).click();
  expect(writes).toEqual([]);
  expect(await (await fetch(`${api}/__test/snapshot`)).json()).toEqual(before);
});

test('real page previews and cancels without changing the binding or history', async ({ page }) => {
  const before = await (await fetch(`${api}/__test/snapshot`)).json();
  expect(before.metric_observations).toHaveLength(1);
  expect(before.alert_events).toHaveLength(1);
  for (const path of ['/api/metrics/template-bindings/instance/1', '/api/metrics/config/resources/instance/1/status']) {
    const response = await fetch(`${api}${path}`);
    expect(response.status, `${path}: ${await response.text()}`).toBe(200);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(fixture);
  const host = page.locator('native-template-configuration');
  const selected = choices(host);
  await expect(selected).toHaveCount(2);
  await expect(selected.first()).toBeChecked();
  await expect(selected.last()).toBeChecked();

  const { pins, identity } = await (await fetch(`${api}/__test/pins`)).json();
  const partial = await fetch(`${api}/api/metrics/template-bindings/instance/1/unbind-preview`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ expected_revision: 1, expected_identity: identity, remove_pins: [pins[0]] }),
  });
  expect(partial.status).toBe(200);
  expect(await partial.json()).toMatchObject({
    removed_items: [{ snapshot_decision: 'unknown', loses_provider: false, remaining_providers: [{ snapshot_decision: 'unknown' }] }],
    configuration: { group_id: 'preview-group', overrides: { template_parameters: expect.any(Object) } },
  });

  await selected.first().uncheck();
  await selected.last().uncheck();
  const apply = await checkDisabledDraft(host);
  const pending = impactResponse(page);
  await apply.click();
  const response = await pending;
  expect(response.status()).toBe(200);
  expect(await response.json()).toMatchObject({
    history: 'retained', removed_items: [{ loses_provider: true }, { loses_provider: true }],
  });
  await expect(removalDialog(page)).toBeVisible();
  const dialog = removalHost(page);
  await expect(dialog.getByText('停止此资源采集，并清空当前策略组及覆盖设置。')).toBeVisible();
  await expect(dialog.getByText('按现有留存规则继续保留。')).toBeVisible();
  for (const viewport of [{ width: 1366, height: 768 }, { width: 1920, height: 1080 }]) {
    await page.setViewportSize(viewport);
    await expect(dialog.getByRole('button', { name: '返回编辑' })).toBeVisible();
  }
  await dialog.getByRole('button', { name: '返回编辑' }).click();
  await expect(removalDialog(page)).toHaveCount(0);
  await expect(apply).toBeFocused();
  await expect(selected.first()).not.toBeChecked();
  await expect(selected.last()).not.toBeChecked();
  expect(await (await fetch(`${api}/__test/snapshot`)).json()).toEqual(before);
});

test('late real response cannot restore a cancelled selection', async ({ page }) => {
  await page.goto(fixture);
  const host = page.locator('native-template-configuration');
  const selected = choices(host);
  await expect(selected).toHaveCount(2);
  await selected.first().uncheck();
  await selected.last().uncheck();
  const apply = await checkDisabledDraft(host);
  expect((await fetch(`${api}/__test/delay`, { method: 'POST' })).ok).toBe(true);
  const response = impactResponse(page);
  await apply.click();
  await waitForDelayedImpact();
  try {
    await host.evaluate(node => {
      const editor = node as HTMLElement & { resourceId: number; confirmDiscard(action: () => void): void };
      editor.confirmDiscard(() => {
        const replacement = document.createElement('native-template-configuration') as typeof editor;
        replacement.resourceId = editor.resourceId;
        editor.replaceWith(replacement);
      });
    });
    await discard(page).click();
  } finally {
    expect((await fetch(`${api}/__test/resume`, { method: 'POST' })).ok).toBe(true);
  }
  expect((await response).status()).toBe(200);
  await expect(selected.first()).toBeChecked();
  await expect(selected.last()).toBeChecked();
  await expect(removalDialog(page)).toHaveCount(0);

  await selected.first().uncheck();
  await selected.last().uncheck();
  const applyOther = await checkDisabledDraft(host);
  expect((await fetch(`${api}/__test/delay`, { method: 'POST' })).ok).toBe(true);
  const otherResponse = impactResponse(page);
  await applyOther.click();
  await waitForDelayedImpact();
  try {
    await host.evaluate(node => { (node as HTMLElement & { resourceId: number }).resourceId = 2; });
  } finally {
    expect((await fetch(`${api}/__test/resume`, { method: 'POST' })).ok).toBe(true);
  }
  expect((await otherResponse).status()).toBe(200);
  await expect(removalDialog(page)).toHaveCount(0);
});

test('stale preview displays an error and can be refreshed without applying', async ({ page }) => {
  await page.goto(fixture);
  const host = page.locator('native-template-configuration');
  const selected = choices(host);
  await expect(selected).toHaveCount(2);
  await selected.first().uncheck();
  await selected.last().uncheck();
  const apply = await checkDisabledDraft(host);
  try {
    expect((await fetch(`${api}/__test/revision/2`, { method: 'POST' })).ok).toBe(true);
    const before = await (await fetch(`${api}/__test/snapshot`)).json();
    const stale = impactResponse(page);
    await apply.click();
    expect((await stale).status()).toBe(409);
    await expect(host.getByRole('alert').filter({ hasText: '无法确认移除模板的影响' })).toBeVisible();
    await expect(removalDialog(page)).toHaveCount(0);
    await host.getByRole('button', { name: '放弃修改', exact: true }).click();
    await discard(page).click();
    await expect(selected.first()).toBeChecked();
    await expect(selected.last()).toBeChecked();
    await selected.first().uncheck();
    await selected.last().uncheck();
    const refreshedApply = await checkDisabledDraft(host);
    const refreshed = impactResponse(page);
    await refreshedApply.click();
    expect((await refreshed).status()).toBe(200);
    expect((await (await refreshed).json()).revision).toBe(2);
    await removalHost(page).getByRole('button', { name: '返回编辑' }).click();
    expect(await (await fetch(`${api}/__test/snapshot`)).json()).toEqual(before);
  } finally { await fetch(`${api}/__test/revision/1`, { method: 'POST' }); }
});

test('real handler rejects stale revision, revocation during lock wait and missing or retired pins', async () => {
  const { pins, identity } = await (await fetch(`${api}/__test/pins`)).json();
  const call = (revision: number) => fetch(`${api}/api/metrics/template-bindings/instance/1/unbind-preview`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ expected_revision: revision, expected_identity: identity, remove_pins: [pins[0]] }),
  });
  const before = await (await fetch(`${api}/__test/snapshot`)).json();
  expect((await call(2)).status).toBe(409);
  const wrongPin = { ...pins[0], content_hash: `sha256:${'f'.repeat(64)}` };
  const mismatch = await fetch(`${api}/api/metrics/template-bindings/instance/1/unbind-preview`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ expected_revision: 1, expected_identity: identity, remove_pins: [wrongPin] }),
  });
  expect(mismatch.status).toBe(409);
  const wrongResource = await fetch(`${api}/api/metrics/template-bindings/instance/2/unbind-preview`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ expected_revision: 1, expected_identity: identity, remove_pins: [pins[0]] }),
  });
  expect(wrongResource.status).toBe(404);
  expect((await fetch(`${api}/__test/hold`, { method: 'POST' })).ok).toBe(true);
  let released = false;
  try {
    const pending = call(1);
    await expect.poll(async () => (await (await fetch(`${api}/__test/waiters/policy`)).json()).count).toBeGreaterThan(0);
    expect((await fetch(`${api}/__test/session/2`, { method: 'POST' })).ok).toBe(true);
    expect((await fetch(`${api}/__test/release`, { method: 'POST' })).ok).toBe(true); released = true;
    expect((await pending).status).toBe(401);
  } finally {
    if (!released) await fetch(`${api}/__test/release`, { method: 'POST' });
    await fetch(`${api}/__test/session/1`, { method: 'POST' });
  }
  expect(await (await fetch(`${api}/__test/snapshot`)).json()).toEqual(before);
  expect((await fetch(`${api}/__test/hold-version`, { method: 'POST' })).ok).toBe(true);
  released = false;
  try {
    const pending = call(1);
    await expect.poll(async () => (await (await fetch(`${api}/__test/waiters/version`)).json()).count).toBeGreaterThan(0);
    const revoke = fetch(`${api}/__test/session/2`, { method: 'POST' });
    await expect.poll(async () => (await (await fetch(`${api}/__test/waiters/user`)).json()).count).toBeGreaterThan(0);
    expect((await fetch(`${api}/__test/release`, { method: 'POST' })).ok).toBe(true); released = true;
    expect((await pending).status).toBe(200);
    expect((await revoke).ok).toBe(true);
  } finally {
    if (!released) await fetch(`${api}/__test/release`, { method: 'POST' });
    await fetch(`${api}/__test/session/1`, { method: 'POST' });
  }
  expect(await (await fetch(`${api}/__test/snapshot`)).json()).toEqual(before);
  expect((await fetch(`${api}/__test/version/retire`, { method: 'POST' })).ok).toBe(true);
  expect((await call(1)).status).toBe(422);
  expect((await fetch(`${api}/__test/version/remove`, { method: 'POST' })).ok).toBe(true);
  expect((await call(1)).status).toBe(409);
  expect(await (await fetch(`${api}/__test/snapshot`)).json()).toEqual(before);
});
