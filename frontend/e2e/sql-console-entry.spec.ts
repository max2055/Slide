import { expect, test, type Response } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { qualificationMysqlTarget, qualificationPassword } from './qualification-credentials.js';

const atPath = (path: string) => (response: Response) => new URL(response.url()).pathname === path;

// The isolated qualification service receives real credentials when provisioning the target.
test.use({ trace: 'off', locale: 'zh-CN' });

test('SQL workbench editor enforces permission denials and restores live on-demand query and audit surfaces across desktop viewports', async ({ page }) => {
  const nonce = randomUUID().replaceAll('-', '');
  const target = { ...qualificationMysqlTarget(), database_name: `qualification_editor_${nonce}` };
  const pageErrors: string[] = [];
  await page.addInitScript(() => localStorage.setItem('slide.control.settings.v1:default', JSON.stringify({ locale: 'zh-CN' })));
  page.on('pageerror', error => pageErrors.push(error.message));

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/dashboard');
  await page.locator('.login-gate input[autocomplete="username"]').fill('admin');
  await page.locator('.login-gate input[autocomplete="current-password"]').fill(qualificationPassword());
  const [login] = await Promise.all([
    page.waitForResponse(atPath('/api/auth/login')),
    page.locator('.login-gate__connect').click(),
  ]);
  expect(login.status()).toBe(200);
  const { token } = await login.json();
  const headers = { Authorization: `Bearer ${token}` };

  const viewerLogin = await page.request.post('/api/auth/login', {
    data: { username: 'qualification-viewer', password: qualificationPassword() },
  });
  expect(viewerLogin.status()).toBe(200);
  const viewerHeaders = { Authorization: `Bearer ${(await viewerLogin.json()).token}` };

  let instancePath: string | undefined;
  try {
    const instanceName = `qualification-sql-editor-${nonce}`;
    const created = await page.request.post('/api/database/instances', {
      headers,
      data: { name: instanceName, environment: 'testing', db_type: 'mysql', ...target },
    });
    expect(created.status(), '为 SQL 工作台验收注册隔离实例').toBe(200);
    const { id } = await created.json();
    instancePath = `/api/database/instances/${id}`;

    // Unauthenticated callers must fail at authentication (401).
    for (const [method, path, data] of [
      ['post', `${instancePath}/reload`, undefined],
      ['post', `${instancePath}/execute`, { sql: 'SELECT 1' }],
      ['post', `${instancePath}/test-connection`, {}],
      ['post', '/api/database/instances/test-connection', {}],
      ['post', '/api/approval/submit', { instance_id: id, sql_text: 'UPDATE t SET a = 1', database_name: target.database_name }],
      ['get', `${instancePath}/schema-objects`, undefined],
    ] as const) {
      const response = method === 'get'
        ? await page.request.get(path)
        : await page.request.post(path, data ? { data } : undefined);
      expect(response.status(), `unauth ${method.toUpperCase()} ${path}`).toBe(401);
    }

    // Viewers without write/query authority must still receive 403.
    for (const [path, data] of [
      [`${instancePath}/reload`, undefined],
      [`${instancePath}/execute`, { sql: 'SELECT 1' }],
      [`${instancePath}/test-connection`, {}],
      ['/api/database/instances/test-connection', {}],
      ['/api/approval/submit', { instance_id: id, sql_text: 'UPDATE t SET a = 1', database_name: target.database_name }],
    ] as const) {
      const response = await page.request.post(path, { headers: viewerHeaders, ...(data ? { data } : {}) });
      expect(response.status(), `viewer POST ${path}`).toBe(403);
    }

    // On-demand read-only SQL works while high-risk DDL/DML still requires human approval (409 NEEDS_APPROVAL) even with policy_write=true.
    const highRisk = await page.request.post(`${instancePath}/execute`, {
      headers,
      data: { sql: 'DROP TABLE nonexistent_guard_table', policy_write: true },
    });
    expect(highRisk.status()).toBe(409);
    expect(await highRisk.json()).toMatchObject({ reasonCode: 'NEEDS_APPROVAL', riskLevel: 'high', policyEligible: false });

    // Verify browser UI renders the live SQL editor, toolbar actions, and SQL audit link.
    const navigation = page.locator('.sidebar-nav');
    const menu = navigation.getByRole('link', { name: 'SQL 工作台' });
    const workbench = page.locator('sql-console-page');
    await menu.click();
    await expect(workbench).toBeVisible();
    await expect(workbench.locator('.cm-content[contenteditable="true"]')).toBeVisible();
    await expect(workbench.getByRole('button', { name: /^执行/ })).toBeVisible();
    await expect(workbench.getByRole('button', { name: /分析计划/ })).toBeVisible();

    const auditLink = workbench.getByRole('link', { name: 'SQL 审核' });
    await expect(auditLink).toBeVisible();
    await auditLink.click();
    const auditSelect = workbench.locator('.toolbar select').first();
    await expect(auditSelect).toBeVisible();
    await auditSelect.selectOption(String(id));
    await expect(workbench.locator('sql-audit-tab')).toBeVisible();

    for (const viewport of [
      { width: 1440, height: 900 },
      { width: 1366, height: 768 },
      { width: 1920, height: 1080 },
    ]) {
      await page.setViewportSize(viewport);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }

    expect(pageErrors).toEqual([]);
  } finally {
    if (instancePath) {
      const removed = await page.request.delete(instancePath, { headers }).catch(() => undefined);
      expect.soft(removed?.status(), '清理隔离测试实例').toBe(200);
    }
  }
});
