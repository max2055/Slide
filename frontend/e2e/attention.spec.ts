import { test as base, expect, type Page } from '@playwright/test';
import { startInvestigationServer } from './fixtures/investigation-server.ts';
import { createDeferred, expectNoOverflow, seedAuthSession } from './fixtures/app-fixture.ts';

const test = base.extend<{ cachePermissions: boolean }>({ cachePermissions: [true, { option: true }] });
let env: Awaited<ReturnType<typeof startInvestigationServer>>;
const hertzBeatEventsPath = '**/api/monitoring/hertzbeat/events?*';
const emptyEvents = () => ({ enabled: true, upstreamStatus: 'fresh', lastSuccessAt: Date.now(), items: [], nextOffset: null });

test.beforeAll(async () => { env = await startInvestigationServer({ attentionPilot: true }); });
test.afterAll(async () => { if (env) { try { expect(env.counts()).toEqual({ toolCalls: 0, providerCalls: 0 }); } finally { await env.close(); } } });
test.beforeEach(async ({ page, cachePermissions }) => {
  await env.pool.query('DELETE FROM alert_events');
  await seedAuthSession(page, { token: env.token(), userId: 101, username: 't06-owner', permissions: cachePermissions ? env.owner.permissions : null, navCollapsed: true, skipSessionToken: true });
});

async function capture(page: Page, name: string) {
  await expectNoOverflow(page);
  await page.screenshot({ path: test.info().outputPath(`${name}.png`), fullPage: true, animations: 'disabled' });
}
const noEmpty = (page: Page) => expect(page.locator('hertzbeat-event-list app-empty-state')).toHaveCount(0);

function trackRequests(page: Page) {
  const writes: string[] = [], legacyCalls: string[] = [];
  page.on('request', (req) => {
    const p = new URL(req.url()).pathname;
    if (req.method() !== 'GET' && /\/api\/(alerts|investigations|operations)\b/.test(p)) writes.push(req.url());
    if (p === '/api/alerts/events' || p.startsWith('/api/metrics/template-events')) legacyCalls.push(p);
  });
  return { writes, legacyCalls };
}

const seedInv = (title: string, goal: string, extraContext: Record<string, unknown> = {}) => {
  const resources = [{ type: 'instance' as const, id: 101, role: 'primary' as const }];
  return env.bridge.create(env.owner, {
    title, goal, profileId: 'ops', profileVersion: 1, resources,
    context: { subject: { kind: 'resource', resource: { type: 'instance', id: 101 } }, ...extraContext },
    idempotencyKey: crypto.randomUUID(),
  }).then((r) => r.investigation);
};

test('workbench home, expanded attention and deep-link navigation on real HTTP', async ({ page }) => {
  const investigation = await seedInv('工作台深链验收调查', '核对原调查记录');
  const { writes, legacyCalls } = trackRequests(page);
  const workbench = page.locator('workbench-page'), sidebar = page.locator('.shell-nav');
  const entry = sidebar.getByRole('link', { name: 'AI 工作台', exact: true });
  const home = workbench.getByRole('heading', { name: 'AI 值班态势', exact: true });
  const attention = workbench.locator('investigation-attention'), url = `${env.url}/workbench`;
  await page.goto(url);
  await expect(home).toBeVisible();
  await expect(workbench.getByRole('button', { name: '新建调查', exact: true })).toBeVisible();
  await expect(attention).toBeVisible(); await expect(attention).toContainText('工作台深链验收调查');
  await expect(workbench.locator('workbench-active-alerts')).toBeVisible();
  expect(legacyCalls).toEqual([]);

  await workbench.getByRole('tab', { name: '调查', exact: true }).click();
  await entry.click(); await expect(page).toHaveURL(url); await expect(home).toBeVisible();
  await sidebar.getByRole('link', { name: '问题反馈', exact: true }).click(); await expect(page).toHaveURL(/\/feedback/);
  await entry.click(); await expect(page).toHaveURL(url); await expect(home).toBeVisible();

  await page.goto(`${env.url}/investigations?investigation=${investigation.id}`);
  const title = workbench.locator('.investigation-detail-title');
  await expect(page).toHaveURL(`${url}?investigation=${investigation.id}`);
  await page.reload(); await expect(title).toContainText('工作台深链验收调查');
  await entry.click(); await expect(page).toHaveURL(url); await expect(home).toBeVisible();
  await page.goBack(); await expect(title).toContainText('工作台深链验收调查');
  await page.goForward(); await expect(home).toBeVisible();

  for (const [width, height] of [[1366, 768], [1440, 900], [1920, 1080]]) {
    await page.setViewportSize({ width, height });
    await expect(home).toBeVisible(); await expect(attention).toBeVisible();
    await capture(page, `workbench-home-${width}`);
  }
  expect(legacyCalls).toEqual([]); expect(writes).toEqual([]);
});

test('MAX-720 distinguishes same-name investigations at the same second and timestamp', async ({ page }) => {
  const [inserted] = await env.pool.query("INSERT INTO alert_events(event_id,instance_id,title,severity,status) VALUES(UUID(),101,'合成同秒事件','warning','open')");
  const eventId = inserted.insertId, title = '同一事件的合成调查', samples = [];
  const from = '2026-11-19T00:00:00.000Z', to = '2026-11-19T00:05:00.000Z';
  const resources = [{ type: 'instance' as const, id: 101, role: 'primary' as const }];
  for (const fraction of ['100', '800', '800']) {
    const { id } = await seedInv(title, '核对已保存的事件调查', { from, to, entry: { schemaVersion: 1, resourceRefs: resources, from, to, sourceEventIds: [eventId], returnTo: '/events' } });
    const ts = `2026-11-19 00:00:00.${fraction}`;
    await env.pool.query('UPDATE investigations SET created_at=?, updated_at=? WHERE id=?', [ts, ts, id]);
    samples.push({ id, fraction });
  }
  const { writes } = trackRequests(page);
  await page.goto(`${env.url}/feedback`);
  await page.locator('.shell-nav').getByRole('link', { name: 'AI 工作台', exact: true }).click();
  await page.getByRole('tab', { name: '调查', exact: true }).click();
  const rows = page.getByRole('region', { name: '调查记录表' }).getByRole('row').filter({ hasText: `事件 #${eventId}` });
  await expect(rows).toHaveCount(3);
  for (const { id, fraction } of samples) {
    const row = rows.filter({ has: page.locator(`[data-investigation="${id}"]`) });
    await expect(row.getByText(title, { exact: true })).toBeVisible();
    await expect(row).toContainText(`记录 #${id.slice(0, 8)}`); await expect(row).toContainText(`.${fraction}`);
    const open = row.getByRole('button', { name: `查看调查 ${id}`, exact: true });
    await open.focus(); await page.keyboard.press('Enter');
    await expect(page).toHaveURL(new RegExp(`investigation=${id}`));
    await expect(page.locator('.investigation-detail-title')).toContainText(title);
    await page.getByRole('link', { name: '返回来源页面', exact: true }).click();
    await expect(open).toBeFocused();
  }
  expect(writes).toEqual([]); expect(env.counts()).toEqual({ toolCalls: 0, providerCalls: 0 });
});

test('MAX-720 opens expanded attention item from workbench home and returns cleanly', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  const investigation = await seedInv('合成待处理事项定位调查', '核对工作台待处理事项进入与返回');
  const { writes, legacyCalls } = trackRequests(page);
  await page.goto(`${env.url}/feedback`);
  await page.locator('.shell-nav').getByRole('link', { name: 'AI 工作台', exact: true }).click();
  const workbench = page.locator('workbench-page'), attention = workbench.locator('investigation-attention');
  await expect(attention).toContainText('合成待处理事项定位调查');
  const link = attention.locator(`a[href*="investigation=${investigation.id}"]`).first();
  await expect(link).toBeVisible(); await link.click();
  await expect(page).toHaveURL(new RegExp(`investigation=${investigation.id}`));
  await expect(page.locator('.investigation-detail-title')).toContainText('合成待处理事项定位调查');
  await page.getByRole('link', { name: '返回来源页面', exact: true }).click();
  await expect(workbench.getByRole('tab', { name: '待处理', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(attention).toContainText('合成待处理事项定位调查');
  expect(legacyCalls).toEqual([]); expect(writes).toEqual([]); expect(env.counts()).toEqual({ toolCalls: 0, providerCalls: 0 });
});

test('legacy attention redirects to HertzBeat aggregate event center and supports controlled loading, failure, recovery, and revocation', async ({ page }) => {
  const gate = createDeferred();
  await page.route(hertzBeatEventsPath, async (r) => { await gate.promise; await r.fulfill({ status: 503, json: {} }); });
  try {
    await page.goto(`${env.url}/attention`);
    await expect(page).toHaveURL(/\/events\?view=aggregate&eventList=active/);
    const feed = page.locator('event-center-page hertzbeat-event-list'), refresh = feed.getByRole('button', { name: '刷新', exact: true });
    await expect(refresh).toBeDisabled(); await noEmpty(page); await capture(page, 'loading-controlled');
    gate.resolve(); await expect(feed.getByRole('alert')).toBeVisible(); await noEmpty(page); await capture(page, 'failure-controlled');
    await page.unroute(hertzBeatEventsPath); await page.route(hertzBeatEventsPath, (r) => r.fulfill({ json: {} }));
    await refresh.click(); await expect(feed.getByRole('alert')).toContainText('响应无效'); await noEmpty(page);
    await page.unroute(hertzBeatEventsPath); await page.route(hertzBeatEventsPath, (r) => r.fulfill({ json: emptyEvents() }));
    await refresh.focus(); await page.keyboard.press('Enter');
    await expect(feed.locator('app-empty-state[title="暂无活跃事件"]')).toBeVisible(); await expect(feed.getByRole('alert')).toHaveCount(0);
  } finally { gate.resolve(); }
});

test('controlled expired session and late data cannot display an empty result or restored facts', async ({ page }) => {
  await page.route(hertzBeatEventsPath, (r) => r.fulfill({ json: emptyEvents() }));
  await page.goto(`${env.url}/events?view=aggregate`);
  const view = page.locator('event-center-page'), feed = view.locator('hertzbeat-event-list'), refresh = feed.getByRole('button', { name: '刷新', exact: true });
  await expect(feed.locator('app-empty-state[title="暂无活跃事件"]')).toBeVisible();
  const gate = createDeferred();
  await page.unroute(hertzBeatEventsPath);
  await page.route(hertzBeatEventsPath, async (r) => {
    await gate.promise;
    await r.fulfill({ json: { ...emptyEvents(), items: [{ kind: 'group', id: 999, title: '迟到的敏感事项', severity: 'critical', status: 'firing', startedAt: Date.now(), endedAt: null, lastSeenAt: Date.now(), resource: null }] } });
  });
  try {
    await refresh.click(); await expect(refresh).toBeDisabled();
    await page.evaluate(() => window.dispatchEvent(new Event('slide-session-expired')));
    await expect(page.getByRole('alert')).toContainText('登录已超时'); gate.resolve();
    await expect(view).toHaveCount(0); await noEmpty(page); await expect(page.getByText('迟到的敏感事项')).toHaveCount(0);
    await capture(page, 'expired-controlled');
  } finally { gate.resolve(); }
});

test.describe('without cached grants', () => {
  test.use({ cachePermissions: false });
  test('controlled permission hydration and denial show explicit states', async ({ page }) => {
    const gate = createDeferred();
    await page.route('**/api/auth/permissions', async (r) => { await gate.promise; await r.fulfill({ json: [] }); });
    const req = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/auth/permissions');
    const eventReads: string[] = [];
    page.on('request', (r) => { if (new URL(r.url()).pathname === '/api/monitoring/hertzbeat/events') eventReads.push(r.method()); });
    try {
      await page.goto(`${env.url}/attention`); await req;
      const view = page.locator('event-center-page');
      await expect(page.locator('main app-empty-state[title="正在确认页面访问权限"]')).toBeVisible();
      await expect(view).toHaveCount(0); await noEmpty(page); await capture(page, 'permission-loading-controlled');
      gate.resolve();
      await expect(page.locator('main app-empty-state[title="当前账号无权访问此页面"]')).toBeVisible();
      await expect(view).toHaveCount(0); await noEmpty(page); expect(eventReads).toEqual([]);
      await capture(page, 'permission-denied-controlled');
    } finally { gate.resolve(); }
  });
});

test('isolated event center denies reads before grants and after revocation', async ({ page }) => {
  const context = `${env.url}/events?view=aggregate`, reads: string[] = [];
  await page.route(hertzBeatEventsPath, (r) => { reads.push(r.request().method()); return r.fulfill({ json: emptyEvents() }); });
  await page.route('**/api/monitoring/hertzbeat/integration-incidents?*', (r) => r.fulfill({ json: { enabled: true, sourceId: 'hb-main', activeCount: 0, resolvedCount: 0, total: 0, items: [], nextOffset: null } }));
  await page.route(context, (r) => r.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="zh-CN"><body><event-center-page></event-center-page><script type="module">import "/src/app/ui/views/event-center.ts";</script></body></html>' }));
  const applyPermissions = (permissions: string[]) => page.evaluate((p) => window.dispatchEvent(new CustomEvent('slide-permissions-loaded', { detail: { permissions: p } })), permissions);
  await page.goto(context); const view = page.locator('event-center-page');
  await expect(view.getByRole('status')).toContainText('正在确认访问权限'); await noEmpty(page); expect(reads).toEqual([]);
  await applyPermissions([]); await expect(view.locator('app-empty-state[title="无访问权限"]')).toBeVisible(); await noEmpty(page); expect(reads).toEqual([]);
  await applyPermissions(['alert:view']); await expect(view.locator('hertzbeat-event-list app-empty-state[title="暂无活跃事件"]')).toBeVisible(); expect(reads).toEqual(['GET']);
  await applyPermissions([]); await expect(view.locator('app-empty-state[title="无访问权限"]')).toBeVisible(); await noEmpty(page); expect(reads).toEqual(['GET']);
  await capture(page, 'permission-revoked-controlled');
});
