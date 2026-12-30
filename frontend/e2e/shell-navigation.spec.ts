import { expect, test, type Page } from '@playwright/test';
import { setupMockedShell } from './fixtures/app-fixture.ts';

test.beforeEach(async ({ page }) => {
  await setupMockedShell(page, { token: 'shell-navigation-fixture', routes: { '/api/version': { version: 'shell-fixture' } } });
});

async function routeInvestigation(page: Page, detail: Record<string, unknown>) {
  await page.route('**/api/investigations**', (route) => {
    const p = new URL(route.request().url()).pathname;
    const body = p === '/api/investigations' ? { items: [detail], authorizedCounts: { total: 1 }, nextCursor: null }
      : p === `/api/investigations/${detail.id}` ? detail
      : p.endsWith('/workflow') ? { receipts: [], resources: [], suggestions: [], nextBefore: null }
      : p.endsWith('/facts') ? { documents: [], nextBefore: null } : { items: [], nextBefore: null };
    return route.fulfill({ json: body });
  });
}

for (const width of [1366, 1440, 1920]) {
  test(`MAX-649 breadcrumb and MAX-653 history at ${width}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: width === 1366 ? 768 : width === 1440 ? 900 : 1080 });
    await page.goto('/feedback'); await expect(page.locator('feedback-page')).toBeVisible();
    const initialLength = await page.evaluate(() => history.length);
    const breadcrumb = page.locator('dashboard-header .dashboard-header__breadcrumb-link');
    if (width === 1440) { await breadcrumb.focus(); await page.keyboard.press('Enter'); } else await breadcrumb.click();
    await expect(page).toHaveURL(/\/dashboard\?tab=dashboard$/); await expect(page.locator('dashboard-page')).toBeVisible();
    expect(await page.evaluate(() => history.length)).toBe(initialLength + 1);
    await page.goBack(); await expect(page).toHaveURL(/\/feedback$/); await expect(page.locator('feedback-page')).toBeVisible();
    await page.goForward(); await expect(page.locator('dashboard-page')).toBeVisible();
    await page.locator('.sidebar-utility-group a[href="/feedback"]').click(); await expect(page.locator('feedback-page')).toBeVisible();
    await page.goBack(); await expect(page.locator('dashboard-page')).toBeVisible();
    await page.goForward(); await expect(page.locator('feedback-page')).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath(`shell-${width}.png`) });
  });
}

test('MAX-653 restores session without adding history or replacing the destination URL', async ({ page }) => {
  await page.goto('/feedback'); await expect(page.locator('feedback-page')).toBeVisible();
  await page.evaluate(() => { history.replaceState({}, '', '/feedback?session=restored-session'); history.pushState({}, '', '/health'); window.dispatchEvent(new PopStateEvent('popstate')); });
  await expect(page.locator('.sidebar-utility-group a[href="/health"]')).toHaveClass(/nav-item--active/);
  await page.goBack(); await expect(page.locator('feedback-page')).toBeVisible();
  expect(await page.locator('slide-app').evaluate((app: any) => app.sessionKey)).toBe('restored-session');
  await expect(page).toHaveURL(/\/feedback\?session=restored-session$/);
  await page.goForward(); await expect(page).toHaveURL(/\/health$/);
  await expect(page.locator('.sidebar-utility-group a[href="/health"]')).toHaveClass(/nav-item--active/);
});

test('permission revocation still hides restricted shell entries after breadcrumb navigation', async ({ page }) => {
  await page.goto('/feedback'); await expect(page.locator('feedback-page')).toBeVisible();
  await page.evaluate(() => {
    localStorage.setItem('permissions', JSON.stringify(['servers:view']));
    window.dispatchEvent(new CustomEvent('slide-permissions-loaded', { detail: { permissions: ['servers:view'] } }));
  });
  await page.locator('dashboard-header').getByRole('button', { name: 'Slide', exact: true }).click();
  await expect(page.locator('dashboard-page')).toBeVisible();
  await expect(page.locator('.sidebar-nav a[href="/audit"]')).toHaveCount(0);
  await expect(page.locator('.sidebar-nav a[href="/chat"]')).toHaveCount(0);
  await expect(page.locator('.sidebar-nav a[href="/dashboard"]')).toHaveClass(/nav-item--active/);
});

test('clicking sidebar AI 工作台 from an investigation resets query params back to /workbench home (#1161)', async ({ page }) => {
  const detail = { id: 'reset-check', sessionId: 'reset-session', title: '侧边栏重置验证调查', goal: '核对重置行为', profileId: 'ops', version: 1, lifecycle: 'open', problemStatus: 'unconfirmed', activeRequestId: null, resources: [], owner: { kind: 'user', id: 1 }, createdAt: '2026-12-15T00:00:00Z', updatedAt: '2026-12-15T00:00:00Z' };
  await routeInvestigation(page, detail);
  await page.route('**/api/operations/workspace-attention**', (r) => r.fulfill({ json: { items: [], nextCursor: null, unavailable: false } }));
  await page.route('**/api/monitoring/hertzbeat/events**', (r) => r.fulfill({ json: { enabled: true, upstreamStatus: 'fresh', lastSuccessAt: Date.now(), items: [], total: 0, nextOffset: null } }));
  await page.goto(`/workbench?investigation=${detail.id}`);
  await expect(page.getByRole('heading', { name: detail.title })).toBeVisible();
  await page.locator('.sidebar-nav a[href="/workbench"]').click();
  await expect(page).toHaveURL(/\/workbench$/);
  await expect(page.getByRole('heading', { name: 'AI 值班态势', exact: true })).toBeVisible();
  await expect(page.locator('investigation-attention')).toBeVisible();
});

for (const [width, height] of [[1440, 900], [1366, 768], [1920, 1080]]) {
  test(`investigation detail stays inside the shell when scrolling past the end at ${width}×${height}`, async ({ page }) => {
    const detail = { id: 'scroll-check', sessionId: 'scroll-session', title: '调查详情滚动验证', goal: Array.from({ length: 45 }, (_, i) => `核对采样记录 ${i + 1} 的时间、资源与证据来源。`).join('\n'), profileId: 'ops', version: 1, lifecycle: 'open', problemStatus: 'unconfirmed', activeRequestId: null, resources: [], owner: { kind: 'user', id: 1 }, createdAt: '2026-11-20T00:00:00Z', updatedAt: '2026-11-20T00:00:00Z' };
    await routeInvestigation(page, detail);
    await page.setViewportSize({ width, height });
    await page.goto(`/workbench?investigation=${detail.id}`);
    await expect(page.getByRole('heading', { name: detail.title })).toBeVisible();
    const main = page.locator('main.content'), goal = main.locator('details[aria-label="调查目标"]');
    await goal.locator('summary').click();
    const goalEndVisible = () => goal.locator('p').evaluate((p) => { const b = p.getBoundingClientRect().bottom, v = p.closest('main')!.getBoundingClientRect(); return b >= v.top && b <= v.bottom; });
    expect(await goalEndVisible()).toBe(false);
    const scrollAmount = await main.evaluate((el) => el.scrollHeight);
    await main.hover({ position: { x: 10, y: 50 } }); await page.mouse.wheel(0, scrollAmount);
    await expect.poll(() => main.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(1);
    await expect.poll(goalEndVisible).toBe(true);
    expect(Math.abs(await goal.evaluate((el) => { const c = el.closest('app-card')!, m = c.closest('main')!; return m.getBoundingClientRect().bottom - c.getBoundingClientRect().bottom - parseFloat(getComputedStyle(m).paddingBottom); }))).toBeLessThanOrEqual(1);
    for (const area of [main, page.locator('.shell-nav')]) {
      await area.hover({ position: { x: 5, y: 10 } }); await page.mouse.wheel(0, scrollAmount);
      await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
      expect(await page.locator('.shell').evaluate((el) => ({ windowY: scrollY, shellTop: el.getBoundingClientRect().top, shellBottom: el.getBoundingClientRect().bottom, documentHeight: document.scrollingElement!.scrollHeight, viewport: innerHeight })))
        .toEqual({ windowY: 0, shellTop: 0, shellBottom: height, documentHeight: height, viewport: height });
      await expect.poll(goalEndVisible).toBe(true);
    }
  });
}
