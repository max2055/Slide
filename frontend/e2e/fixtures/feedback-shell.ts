import { expect, type Page } from '@playwright/test';
import { setupMockedShell } from './app-fixture.ts';

export async function openFeedbackFromSidebar(page: Page, token = 'feedback-fixture', permissions = ['*']) {
  await setupMockedShell(page, { token, permissions, themeMode: 'light', skipApi: true });
  await page.route((u) => u.pathname.startsWith('/api/') && !u.pathname.startsWith('/api/feedback'), (r) =>
    r.fulfill({ json: new URL(r.request().url()).pathname === '/api/auth/permissions' ? permissions : {} }));
  await page.goto('/dashboard');
  await page.locator('.sidebar-utility-group').getByRole('link', { name: '问题反馈', exact: true }).click();
  await expect(page).toHaveURL(/\/feedback(?:\?|$)/);
  return page.locator('feedback-page');
}
