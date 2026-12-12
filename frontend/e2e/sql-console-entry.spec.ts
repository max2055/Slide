import { expect, test, type Response } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { qualificationMysqlTarget, qualificationPassword } from './qualification-credentials.js';

const atPath = (path: string) => (response: Response) => new URL(response.url()).pathname === path;

// The isolated qualification service receives real credentials when provisioning the target.
test.use({ trace: 'off', locale: 'zh-CN' });

test('SQL workbench editor enforces retired direct-SQL boundaries, permission denials, and audit surface across desktop viewports', async ({ page }) => {
  const nonce = randomUUID().replaceAll('-', '');
  const target = { ...qualificationMysqlTarget(), database_name: `qualification_editor_${nonce}` };
  const directQueryRequests: string[] = [];
  const pageErrors: string[] = [];
  await page.addInitScript(() => localStorage.setItem('slide.control.settings.v1:default', JSON.stringify({ locale: 'zh-CN' })));
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('request', request => {
    const pathname = new URL(request.url()).pathname;
    if (/^\/api\/(?:database\/instances\/\d+\/(?:execute|explain|reload|test-connection)|approval\/submit)$/.test(pathname)) {
      directQueryRequests.push(`${request.method()} ${pathname}`);
    }
  });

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
    expect(created.status(), '为 SQL 控制台退役验收注册隔离实例').toBe(200);
    const { id } = await created.json();
    instancePath = `/api/database/instances/${id}`;

    // Unauthenticated callers must fail at authentication (401) before hitting retired guards.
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

    // Viewers without write/query authority must still receive 403 rather than retired 409.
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

    // Authorized administrators receive deterministic 409 DATABASE_INVESTIGATION_ONLY on retired SQL paths.
    for (const [path, data] of [
      [`${instancePath}/reload`, undefined],
      [`${instancePath}/execute`, { sql: 'SELECT 1' }],
      [`${instancePath}/test-connection`, {}],
      ['/api/database/instances/test-connection', {}],
      ['/api/approval/submit', { instance_id: id, sql_text: 'UPDATE t SET a = 1', database_name: target.database_name }],
    ] as const) {
      const response = await page.request.post(path, { headers, ...(data ? { data } : {}) });
      expect(response.status(), `admin retired POST ${path}`).toBe(409);
      expect(await response.json()).toMatchObject({ error: 'DATABASE_INVESTIGATION_ONLY' });
    }

    const schemaObjects = await page.request.get(`${instancePath}/schema-objects`, { headers });
    expect(schemaObjects.status()).toBe(503);
    expect(await schemaObjects.json()).toEqual({ error: 'SOURCE_NOT_COLLECTED' });

    // Verify browser UI renders the retired notice without a live SQL editor and keeps SQL audit accessible.
    const navigation = page.locator('.sidebar-nav');
    const menu = navigation.getByRole('link', { name: 'SQL 工作台' });
    const workbench = page.locator('sql-console-page');
    await menu.click();
    await expect(workbench).toBeVisible();
    await expect(workbench).toContainText('数据库直连仅在 AI 调查中提供');
    await expect(workbench.locator('.cm-content[contenteditable="true"]')).toHaveCount(0);
    await expect(workbench.getByRole('button', { name: /^执行/ })).toHaveCount(0);
    await expect(workbench.getByRole('button', { name: '分析计划' })).toHaveCount(0);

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

    expect(directQueryRequests).toEqual([]);
    expect(pageErrors).toEqual([]);
  } finally {
    if (instancePath) {
      const removed = await page.request.delete(instancePath, { headers }).catch(() => undefined);
      expect.soft(removed?.status(), '清理隔离测试实例').toBe(200);
    }
  }
});
