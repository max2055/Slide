import { expect, test, type Page, type Route } from '@playwright/test';
import { mountHarness } from './fixtures/app-fixture.ts';

const literal = `<img src=x onerror="window.pwned=1"> a < b > c & "quote" 'single'`;
const result = { summary: literal, [literal]: [literal, { [literal]: literal }, 7, null], object: { [literal]: literal }, scalar: literal };
const DRAFT_ID = '11111111-1111-4111-8111-111111111111';

async function fixture(page: Page) {
  let legacyPosts = 0, draftPosts = 0;
  const observations: Route[] = [], entryContexts: any[] = [];
  await page.clock.install({ time: new Date('2026-11-13T01:00:00Z') });
  await page.clock.pauseAt(new Date('2026-11-13T01:00:00Z'));
  await page.route('**/api/**', async (route) => {
    const req = route.request(), path = new URL(req.url()).pathname;
    if (!path.startsWith('/api/')) return route.fallback();
    if (path === '/api/logs/analysis/42') { observations.push(route); return; }
    if (path === '/api/logs/analyze') { legacyPosts++; return route.fulfill({ status: 410, json: { error: 'LEGACY_AI_ANALYSIS_RETIRED' } }); }
    if (path === '/api/logs') return route.fulfill({ json: { logs: [{ id: 1, instance_id: 1, log_level: 'error', source: 'mysql_error', message: '受控日志', collected_at: '2026-11-13T00:58:30.000Z' }], total: 1 } });
    if (path === '/api/investigations/entry-facts') {
      const ctx = req.postDataJSON(); entryContexts.push(ctx);
      const validReturn = /^\/instance-detail(?:\?|$)/.test(ctx?.returnTo ?? '') && !/%(?:2f|5c)/i.test(ctx?.returnTo ?? '');
      const validWindow = Date.parse(ctx?.from) < Date.parse(ctx?.to) && Date.parse(ctx?.to) <= Date.parse('2026-11-13T01:00:00.000Z');
      if (!validReturn || !validWindow) return route.fulfill({ status: 400, json: { error: 'INVESTIGATION_INPUT_INVALID' } });
      return route.fulfill({ json: { context: ctx, facts: [{ source: 'hertzbeat', resource: { type: 'instance', id: 1 }, metrics: [] }], modelInvoked: false } });
    }
    if (path === '/api/investigations/drafts') { draftPosts++; return route.fulfill({ json: { id: DRAFT_ID, context: req.postDataJSON(), modelInvoked: false } }); }
    if (path === `/api/investigations/${DRAFT_ID}/context-facts`) return route.fulfill({ json: { context: entryContexts.at(-1), facts: [{ source: 'hertzbeat', resource: { type: 'instance', id: 1 }, metrics: [] }], modelInvoked: false } });
    return route.fulfill({ json: { total: 1, by_level: { error: 1 } } });
  });
  await mountHarness(page, '/instance-detail', '<database-log-tab instanceId="1"></database-log-tab><div id="workbench-slot"></div>', ['views/database-log-tab', 'components/investigation-entry'], {
    head: '<title>日志分析与正式调查验收</title>', gotoPath: '/instance-detail?id=1&returnTo=%2Fdashboard',
    script: `window.addEventListener('popstate', () => { const s = document.getElementById('workbench-slot'); if (!s) return; if (location.pathname === '/workbench') s.replaceChildren(document.createElement('investigation-entry')); else s.replaceChildren(); });`,
  });
  const view = page.locator('database-log-tab');
  await expect(view.getByRole('button', { name: 'AI 分析 (0)', exact: true })).toHaveCount(0);
  await view.getByRole('checkbox', { name: '选择日志 1', exact: true }).check();
  const tick = (ms: number) => page.clock.runFor(ms);
  const reply = async (index: number, body: unknown, status = 200) => {
    await expect.poll(() => observations.length).toBeGreaterThan(index);
    await observations[index].fulfill({ json: body, status });
    await expect.poll(() => view.evaluate((el: any) => el.pollController === null)).toBe(true);
  };
  const startHistoricalObservation = async () => {
    await view.evaluate((el: any) => { el.analysisId = 42; el._startPolling(42); });
    await expect(view.getByRole('status')).toContainText('最多观察 5 分钟');
  };
  return { view, tick, reply, observations, startHistoricalObservation, legacyPosts: () => legacyPosts, draftPosts: () => draftPosts, entryContexts: () => entryContexts };
}

for (const width of [1366, 1440, 1920]) {
  test(`MAX-431/444/449 formal handoff, historical observation and literal result at ${width}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: width === 1366 ? 768 : width === 1440 ? 900 : 1080 });
    const h = await fixture(page);
    await expect(h.view.getByRole('button', { name: 'AI 分析 (1)', exact: true })).toHaveCount(0);
    await h.view.getByRole('button', { name: '前往正式调查 (1)', exact: true }).click();
    await expect.poll(() => new URL(page.url()).pathname).toBe('/workbench');
    const entryEl = page.locator('investigation-entry');
    await expect(entryEl).toContainText('数据库实例 #1（主资源）');
    expect(h.entryContexts()).toHaveLength(1); expect(h.entryContexts()[0].returnTo).toBe('/instance-detail?id=1&detailTab=logs'); expect(h.legacyPosts()).toBe(0);

    const saveDraft = entryEl.getByRole('button', { name: '仅保存草案（不调模型）' });
    await expect(saveDraft).toBeEnabled(); await saveDraft.click();
    await expect.poll(() => h.draftPosts()).toBe(1);
    await expect(entryEl).toContainText('调查来源与授权事实');
    await expect(entryEl.locator('a[href="/instance-detail?id=1&detailTab=logs"]')).toBeVisible();

    await page.evaluate(() => window.dispatchEvent(new Event('slide-permissions-loaded')));
    await expect(entryEl).toContainText('权限已变化'); await expect(h.view).toContainText('权限或登录状态已变更');

    await page.goto('/instance-detail?id=1&detailTab=logs');
    await h.view.getByRole('checkbox', { name: '选择日志 1', exact: true }).check();
    await h.startHistoricalObservation();
    await h.tick(3000); await h.reply(0, {}, 503); await expect(h.view.getByRole('status')).toContainText('6 秒后重试');
    await h.tick(5999); expect(h.observations).toHaveLength(1);
    await h.tick(1); await h.reply(1, {}, 503); await expect(h.view.getByRole('status')).toContainText('12 秒后重试');
    await h.tick(12000); await expect.poll(() => h.observations.length).toBe(3);
    await h.tick(279_000);
    await expect(h.view.getByRole('status')).toContainText('状态未知');
    await expect(h.view.getByRole('button', { name: '前往正式调查 (1)', exact: true })).toBeDisabled();
    await h.tick(60_000); expect(h.observations).toHaveLength(3); expect(h.legacyPosts()).toBe(0);

    const resume = h.view.getByRole('button', { name: '继续查询', exact: true });
    await resume.focus(); await page.keyboard.press('Enter');
    await h.tick(3000); await h.reply(3, { status: 'completed', result });
    await expect(h.view.locator('p').filter({ hasText: literal })).toHaveText(literal);
    await expect(h.view.locator('ul')).toContainText(`${literal}: ${literal}`);
    await expect(h.view.locator('pre')).toHaveText(JSON.stringify(result.object, null, 2));
    await expect(h.view.locator('img,script')).toHaveCount(0);
    expect(await page.evaluate(() => (window as any).pwned)).toBeUndefined(); expect(h.legacyPosts()).toBe(0);
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`result-${width}.png`), fullPage: true });
    await page.evaluate(() => document.body.replaceChildren());
  });
}

test('MAX-431 slow response serializes GETs and completed/failed stop observing', async ({ page }) => {
  const h = await fixture(page); await h.startHistoricalObservation();
  await h.tick(30_000); await expect.poll(() => h.observations.length).toBe(1);
  await h.reply(0, { status: 'running' });
  await h.tick(2999); expect(h.observations).toHaveLength(1);
  await h.tick(1); await h.reply(1, { status: 'failed', error_message: '受控任务失败' });
  await expect(h.view).toContainText('AI 分析失败: 受控任务失败');
  await h.tick(300_000); expect(h.observations).toHaveLength(2); expect(h.legacyPosts()).toBe(0);
});

for (const action of ['instance', 'unmount', 'permission']) {
  test(`MAX-431 ${action} aborts active observation and clears its context`, async ({ page }) => {
    const h = await fixture(page); await h.startHistoricalObservation();
    await h.tick(3000); await expect.poll(() => h.observations.length).toBe(1);
    await page.evaluate((act) => {
      const view = document.querySelector('database-log-tab') as any; (window as any).oldLogView = view;
      if (act === 'instance') view.instanceId = 2;
      if (act === 'unmount') view.remove();
      if (act === 'permission') window.dispatchEvent(new Event('slide-permissions-loaded'));
    }, action);
    await expect.poll(() => page.evaluate(() => (window as any).oldLogView.analysisId)).toBeNull();
    await h.tick(300_000); expect(h.observations).toHaveLength(1); expect(h.legacyPosts()).toBe(0);
    if (action === 'permission') await expect(h.view).toContainText('权限或登录状态已变更');
    await page.evaluate(() => document.body.replaceChildren());
  });
}
