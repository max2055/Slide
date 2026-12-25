import { expect, test } from '@playwright/test';
import { createDeferred } from './fixtures/app-fixture.ts';
import { createRealAppHarness } from './fixtures/real-app-harness.ts';

// Opt-in real Fastify/JWT/MySQL acceptance. Never mutates the source schema.
test.skip(process.env.MAX338_REAL !== '1', 'Requires authorized local MySQL access');
const h = createRealAppHarness({
  outputDir: '../outputs/max338-followup',
  schemaPrefix: 'db_ops_ai_qualification_max338',
  adminUsername: 'max338-test',
  ports: { api: 3198, agent: 28998, vite: 5199 },
});

test.beforeAll(async () => { test.setTimeout(180000); await h.setup(); });
test.afterAll(async () => { await h.teardown(); });

test('real login, delayed live permissions, failure recovery and database revocation', async ({ page }) => {
  test.setTimeout(60000);
  page.setDefaultTimeout(15000);
  await page.addInitScript(() => localStorage.setItem('slide.i18n.locale', 'zh-CN'));
  page.on('pageerror', error => console.log('browser error:', error.message));
  await page.goto(`${h.origin}/settings/access/users`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('textbox', { name: '用户名', exact: true }).fill('max338-test');
  await page.getByLabel('密码', { exact: true }).fill(h.cred);
  const login = page.waitForResponse(r => r.url().endsWith('/api/auth/login') && r.request().method() === 'POST');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  expect((await login).status()).toBe(200);
  h.report.checks.push('real browser login 200');

  const gate = createDeferred();
  await page.route('**/api/auth/permissions', async route => {
    const response = await route.fetch(); await gate.promise; await route.fulfill({ response });
  });
  await page.goto(`${h.origin}/settings/access/users`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('settings-shell app-empty-state')).toHaveAttribute('title', '权限加载中');
  await expect(page.locator('users-management')).toHaveCount(0);
  gate.resolve();
  await expect(page.locator('users-management')).toHaveCount(1);
  h.report.checks.push('real delayed permissions: deny before response, mount after response');

  await page.unroute('**/api/auth/permissions');
  await page.route('**/api/auth/permissions', route => route.abort('connectionfailed'));
  await page.goto(`${h.origin}/settings/access/users`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('settings-shell app-empty-state')).toHaveAttribute('title', '权限不可用');
  await expect(page.locator('users-management')).toHaveCount(0);
  await page.unroute('**/api/auth/permissions');
  await page.getByRole('button', { name: '重试加载权限', exact: true }).last().click();
  await expect(page.locator('users-management')).toHaveCount(1);
  h.report.checks.push('network failure denies; real HTTP retry recovers');

  await h.db.execute('DELETE FROM user_roles WHERE user_id=?', [h.adminId]);
  await page.evaluate(async () => {
    const { loadPermissions } = await import('/src/app/ui/permissions.ts');
    await loadPermissions(document.querySelector('slide-app') as any);
  });
  await expect(page.locator('users-management')).toHaveCount(0);
  await expect(page.locator('settings-shell app-empty-state')).toHaveAttribute('title', '无权访问');
  h.report.checks.push('DB revoke → real application loadPermissions → restricted page removed');

  const status = await page.evaluate(async () => {
    const { apiClient } = await import('/src/api/index.ts');
    return (await apiClient.fetchResponseWithAuth(['/api', 'users'].join('/'))).status;
  });
  expect(status).toBe(403);
  h.report.checks.push('backend /api/users independently denies revoked user: 403');
});
