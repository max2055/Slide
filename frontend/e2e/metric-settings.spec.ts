import { expect, test, type Page } from '@playwright/test';

const at = '2026-11-21T00:00:00.000Z';

async function setup(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem('token', `fixture.${btoa(JSON.stringify({ userId:1,sessionVersion:1 }))}.fixture`);
    localStorage.setItem('permissions', '["*"]');
    localStorage.setItem('slide.i18n.locale', 'zh-CN');
  });
  await page.routeWebSocket('**/agent-ws', socket => socket.onMessage(message => {
    if (JSON.parse(String(message)).type === 'auth') socket.send(JSON.stringify({type:'auth_ok'}));
  }));
  await page.route('**/__slide/control-ui-config.json', route => route.fulfill({json:{}}));
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (!path.startsWith('/api/')) return route.fallback();
    if (path === '/api/auth/permissions') return route.fulfill({json:['*']});
    if (path === '/api/monitoring/hertzbeat/capabilities') return route.fulfill({ json: { managedPostgres: false, managedMysql84: false } });
    if (path === '/api/monitoring/hertzbeat/events') return route.fulfill({ json: {
      enabled: true, lastSuccessAt: Date.parse(at), upstreamStatus: 'fresh', nextOffset: null,
      items: [{ id: 7, kind: 'alert', title: 'HertzBeat 当前告警', status: 'firing', startedAt: Date.parse(at),
        endedAt: null, lastSeenAt: Date.parse(at), resource: { type: 'server', id: 8 }, severity: 'critical' }],
    } });
    if (path === '/api/platform/system-events') return route.fulfill({ json: { truncated: false, items: [{
      eventId: 'platform-fixture', component: 'api', occurredAt: at, summary: '待排查的平台异常',
      disposition: 'suppressed', investigationId: null,
    }] } });
    return route.fulfill({json:{}});
  });
}

test('HertzBeat monitoring retains current alerts and platform diagnostics while retiring the template menu', async ({ page }) => {
  await setup(page);
  const requested: string[] = [];
  page.on('request', request => requested.push(new URL(request.url()).pathname));
  await page.goto('/alerts');
  const center = page.locator('event-center-page');
  await expect(center.getByRole('link', { name: 'HertzBeat 当前告警' })).toBeVisible();
  await expect(center.getByRole('tab', { name: '平台异常' })).toHaveCount(0);
  await page.goto('/health?view=health&section=internal-events');
  await expect(page.getByRole('heading', { name: '内部异常记录' })).toBeVisible();
  await expect(page.locator('system-events-page').getByText('待排查的平台异常', { exact: true })).toBeVisible();
  await page.goto('/settings/monitoring/metrics');
  const settings = page.locator('settings-shell');
  await expect(settings.getByText('监控配置由监控系统管理')).toBeVisible();
  await expect(settings.getByRole('button', { name: '监控模板', exact: true })).toHaveCount(0);
  await expect(settings.getByRole('button', { name: '分析策略', exact: true })).toBeVisible();
  await page.goto('/metric-registry');
  await expect(page.locator('metric-settings').getByText('监控配置由监控系统管理')).toBeVisible();
  expect(requested).not.toContain('/api/metrics/templates/library');
});

for (const [width, height] of [[1366, 768], [1440, 900], [1920, 1080]]) {
  test(`retired monitoring settings page renders cleanly at ${width} × ${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await setup(page);
    const requested: string[] = [];
    page.on('request', request => requested.push(new URL(request.url()).pathname));
    await page.goto('/settings/monitoring/metrics?view=policies');
    await expect(page).toHaveURL(/\/settings\/monitoring\/metrics/);
    await expect(page.locator('metric-settings').getByText('监控配置由监控系统管理')).toBeVisible();
    await expect(page.locator('template-library')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '监控模板', exact: true })).toHaveCount(0);
    expect(requested).not.toContain('/api/metrics/templates/library');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}
