import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { qualificationMysqlTarget, qualificationPassword } from './qualification-credentials.js';
import { apiLogin, expectNoOverflow, uiLogin } from './fixtures/app-fixture.ts';

test.use({ trace: 'off', locale: 'zh-CN' });

test('SQL workbench editor enforces permission denials and renders minimalist single-view query surface across desktop viewports', async ({ page }) => {
  const nonce = randomUUID().replaceAll('-', '');
  const target = { ...qualificationMysqlTarget(), database_name: `qualification_editor_${nonce}` };
  const pageErrors: string[] = [];
  await page.addInitScript(() => localStorage.setItem('slide.control.settings.v1:default', JSON.stringify({ locale: 'zh-CN' })));
  page.on('pageerror', (e) => pageErrors.push(e.message));

  await page.setViewportSize({ width: 1440, height: 900 }); await page.goto('/dashboard');
  const [login] = await Promise.all([page.waitForResponse((r) => new URL(r.url()).pathname === '/api/auth/login'), uiLogin(page, 'admin', qualificationPassword())]);
  expect(login.status()).toBe(200);
  const headers = { Authorization: `Bearer ${(await login.json()).token}` };
  const { headers: viewerHeaders } = await apiLogin(page, 'qualification-viewer', qualificationPassword());

  let instancePath: string | undefined;
  try {
    const created = await page.request.post('/api/database/instances', { headers, data: { name: `qualification-sql-editor-${nonce}`, environment: 'testing', db_type: 'mysql', ...target } });
    expect(created.status(), '为 SQL 工作台验收注册隔离实例').toBe(200);
    const { id } = await created.json();
    instancePath = `/api/database/instances/${id}`;

    const postCases = [[`${instancePath}/reload`, undefined], [`${instancePath}/execute`, { sql: 'SELECT 1' }], [`${instancePath}/test-connection`, {}], ['/api/database/instances/test-connection', {}], ['/api/approval/submit', { instance_id: id, sql_text: 'UPDATE t SET a = 1', database_name: target.database_name }]] as const;
    expect((await page.request.get(`${instancePath}/schema-objects`)).status(), `unauth GET ${instancePath}/schema-objects`).toBe(401);
    for (const [path, data] of postCases) {
      expect((await page.request.post(path, data ? { data } : undefined)).status(), `unauth POST ${path}`).toBe(401);
      expect((await page.request.post(path, { headers: viewerHeaders, ...(data ? { data } : {}) })).status(), `viewer POST ${path}`).toBe(403);
    }

    const highRisk = await page.request.post(`${instancePath}/execute`, { headers, data: { sql: 'DROP TABLE nonexistent_guard_table', policy_write: true } });
    expect(highRisk.status()).toBe(409);
    expect(await highRisk.json()).toMatchObject({ reasonCode: 'NEEDS_APPROVAL', riskLevel: 'high', policyEligible: false });

    const workbench = page.locator('sql-console-page');
    await page.locator('.sidebar-nav').getByRole('link', { name: 'SQL 工作台' }).click();
    await expect(workbench).toBeVisible();
    await expect(workbench.locator('.cm-content[contenteditable="true"]')).toBeVisible();
    await expect(workbench.getByRole('button', { name: /^执行/ })).toBeVisible();
    await expect(workbench.getByRole('button', { name: /分析计划/ })).toBeVisible();
    await expect(workbench.getByRole('link', { name: 'SQL 审核' })).toHaveCount(0);
    await expect(workbench.locator('sql-audit-tab')).toHaveCount(0);

    for (const [width, height] of [[1440, 900], [1366, 768], [1920, 1080]]) { await page.setViewportSize({ width, height }); await expectNoOverflow(page); }
    expect(pageErrors).toEqual([]);
  } finally {
    if (instancePath) expect.soft((await page.request.delete(instancePath, { headers }).catch(() => undefined))?.status(), '清理隔离测试实例').toBe(200);
  }
});
