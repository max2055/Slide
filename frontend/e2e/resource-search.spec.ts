import { expect, test, type Page } from '@playwright/test';
import { desktopViewport, includeLayoutMatrix } from './fixtures/browser-scope.ts';
import { createDeferred, expectNoOverflow, mountHarness, setupMockedShell } from './fixtures/app-fixture.ts';

const lists = [
  ['instances-page', 'instances-db', '/api/database/instances', 'instance'],
  ['servers-page', 'servers-page', '/api/servers', 'server'],
  ['network-devices-page', 'network-devices-page', '/api/network-devices', 'network_device'],
] as const;

const inventory = () => Array.from({ length: 25 }, (_, i) => ({
  id: 1001 + i, name: `${i < 3 ? 'Alpha' : 'Beta'}-${i}`, label: `${i < 3 ? 'Alpha' : 'Beta'}-${i}`,
  host: `192.0.2.${i + 1}`, port: 3306, db_type: 'mysql', db_version: '8.4.2', os_type: 'rhel', os_version: '9',
  model: 'C9300', site: i % 2 ? '西站' : '东站', status: i % 2 ? 'offline' : 'online', health_status: i % 2 ? 'warning' : 'healthy',
  last_health_check_at: new Date().toISOString(), hasCredential: true, username: 'readonly', vendor: 'cisco', snmp_port: 161, ssh_port: 22,
}));

async function mount(page: Page, list: typeof lists[number], menu?: string) {
  let entries = inventory(), forbidden = false;
  const permissions = ['instance:view', 'servers:view', 'network_devices:view'];
  const onApi = async (route: any, p: string) => {
    if (p === list[2]) { await route.fulfill({ json: entries }); return true; }
    if (p.endsWith('/monitoring-summary')) {
      if (forbidden) { await route.fulfill({ status: 403, json: {} }); return true; }
      await route.fulfill({ json: { items: route.request().postDataJSON().ids.map((id: number) => ({ id, source: 'hertzbeat', task: 'up', sample: 'fresh', sampleAt: Date.now() - 1000, alert: (id - 1001) % 2 ? 'firing' : 'clear' })) } });
      return true;
    }
    if (p === '/api/resources/overview') { await route.fulfill({ json: { items: entries.map((e) => ({ resource: { type: list[3], id: e.id }, status: e.health_status, gaps: [], unresolvedAlerts: 0, quality: 'good', freshness: 'fresh', observedAt: new Date().toISOString() })) } }); return true; }
    if (p.endsWith('/hosts')) { await route.fulfill({ json: { hosts: [] } }); return true; }
    if (p.endsWith('/access')) { await route.fulfill({ json: { can_manage: false } }); return true; }
    return false;
  };
  if (menu) {
    await setupMockedShell(page, { token: 'resource-inventory-fixture', permissions, themeMode: 'light', fallbackBody: [], onApi });
    await page.goto('/feedback');
    const link = page.locator('.shell-nav').getByRole('link', { name: menu, exact: true });
    const path = await link.getAttribute('href');
    await link.click(); await expect(page).toHaveURL((u) => u.pathname === path);
  } else {
    await page.addInitScript((p) => localStorage.setItem('permissions', JSON.stringify(p)), permissions);
    await page.route('**/api/**', async (route) => {
      const p = new URL(route.request().url()).pathname;
      if (!p.startsWith('/api/')) return route.fallback();
      if (p === '/api/auth/permissions') return route.fulfill({ json: permissions });
      if (p === '/api/user/preferences') return route.fulfill({ json: { preferences: { locale: 'zh-CN' } } });
      if (!(await onApi(route, p))) await route.fulfill({ json: [] });
    });
    await mountHarness(page, '/resource-search-fixture', `<${list[0]}></${list[0]}>`, `views/${list[1]}`, { head: '<meta name="viewport" content="width=device-width,initial-scale=1">' });
  }
  const host = page.locator(list[0]), input = host.locator('.resource-toolbar input'), table = host.locator('resource-metrics-table');
  const count = table.locator('.pages').last(), rows = table.locator('.desktop-resources tbody tr:not(:has(.data-table-empty))');
  await expect(rows).toHaveCount(20);
  await expect(host.getByRole('button', { name: '刷新', exact: true })).toBeEnabled();
  return { host, input, count, table, rows, setEntries: (next: typeof entries) => { entries = next; }, denyMetrics: () => { forbidden = true; } };
}

for (const [list, menu, width, height] of [[lists[0], '数据库', 1440, 900], [lists[1], '服务器', 1366, 768], [lists[2], '网络设备', 1440, 900]] as const) {
  test(`MAX-717 ${menu}切换授权范围后拒绝旧清单响应`, async ({ page }, info) => {
    await page.setViewportSize({ width, height });
    const { host, input, rows } = await mount(page, list, menu);
    const [revoked, allowed] = inventory();
    await input.fill('Alpha'); await expect(rows).toHaveCount(3);
    const oldGate = createDeferred(); let reads = 0;
    await page.route(`**${list[2]}`, async (route) => {
      expect(route.request().method()).toBe('GET');
      if (++reads === 1) { await oldGate.promise; return route.fulfill({ json: [revoked, allowed] }); }
      return route.fulfill({ json: [allowed] });
    });
    try {
      await host.getByRole('button', { name: '刷新', exact: true }).click();
      await expect.poll(() => reads).toBe(1);
      await page.evaluate((p) => { localStorage.setItem('permissions', JSON.stringify(p)); window.dispatchEvent(new CustomEvent('slide-permissions-loaded', { detail: { permissions: p } })); }, ['instance:view', 'servers:view', 'network_devices:view']);
      await expect.poll(() => reads).toBe(2); await expect(rows).toHaveCount(1);
      const response = page.waitForResponse(`**${list[2]}`);
      oldGate.resolve(); await (await response).finished();
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      await expect(rows).toHaveCount(1); await expect(rows.first()).toContainText(allowed.name);
      await expect(host.getByText(revoked.host, { exact: true })).toHaveCount(0); await expect(input).toHaveValue('Alpha');
      await page.screenshot({ path: info.outputPath('inventory-after-revocation.png') });
    } finally { oldGate.resolve(); }
  });
}

for (const list of lists) {
  test(`MAX389/MAX390 复现 ${list[3]}`, async ({ page }, info) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const { host, input, count, rows } = await mount(page, list);
    const icon = host.locator('.resource-toolbar .search-icon'); await expect(icon).toBeVisible();
    const r = (await icon.boundingBox())!; await page.mouse.click(r.x + r.width / 2, r.y + r.height / 2);
    const focused = await input.evaluate((el) => (el.getRootNode() as ShadowRoot).activeElement === el);
    await input.fill('aLpHa'); await expect(rows).toHaveCount(3);
    await info.attach('observed', { body: JSON.stringify({ focused, count: await count.innerText(), rows: await rows.count() }), contentType: 'application/json' });
    await page.screenshot({ path: info.outputPath('search.png'), fullPage: true });
    expect.soft(focused).toBe(true); await expect(count).toContainText('筛选结果 3 /');
  });
  for (const [width, height] of [[1440, 900], [1366, 768], [1920, 1080]]) {
    const fullSearch = width === desktopViewport.width || includeLayoutMatrix;
    const scenario = fullSearch ? '搜索过滤、分页、刷新' : width === 1366 ? '资源搜索主操作可达' : '资源搜索宽屏表格布局';
    test(`${scenario} ${list[3]} ${width}x${height}`, async ({ page }, info) => {
      await page.setViewportSize({ width, height });
      const errors: string[] = []; page.on('pageerror', (e) => errors.push(e.message));
      const f = await mount(page, list);
      if (!fullSearch) {
        await expect(f.input).toBeInViewport(); await expect(f.host.getByRole('button', { name: '刷新', exact: true })).toBeInViewport();
        if (width === 1366) {
          await f.table.getByRole('button', { name: '下一页', exact: true }).press('Enter'); await expect(f.rows).toHaveCount(5);
          const icon = f.host.locator('.resource-toolbar .search-icon'); await icon.scrollIntoViewIfNeeded(); await expect(icon).toBeInViewport();
          const box = (await icon.boundingBox())!; await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
          await expect(f.input).toBeFocused(); await page.keyboard.type('aLpHa');
          await expect(f.rows).toHaveCount(3); await expect(f.count).toContainText('筛选结果 3 /');
        } else {
          await expect(f.rows.first()).toBeInViewport();
          await expect.poll(() => f.table.locator('.desktop-resources .scroll').evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
        }
        expect(errors).toEqual([]); await expectNoOverflow(page); return;
      }
      const check = async (n: number, visible = n) => { await expect(f.rows).toHaveCount(visible); if (await f.table.count()) await expect(f.count).toContainText(`筛选结果 ${n} /`); };
      await check(25, 20);
      await f.table.getByRole('button', { name: '下一页', exact: true }).click(); await check(25, 5);
      const icon = (await f.host.locator('.resource-toolbar .search-icon').boundingBox())!, input = (await f.input.boundingBox())!;
      for (const x of [icon.x + icon.width / 2, input.x + 3, icon.x + icon.width + 2]) { await f.input.blur(); await page.mouse.click(x, input.y + input.height / 2); await expect(f.input).toBeFocused(); }
      await page.keyboard.type('aLpHa'); await check(3); await expect(f.table.locator('.pages').last()).toContainText('第 1 页');
      await page.keyboard.press('Shift+Tab'); await page.keyboard.press('Tab'); await expect(f.input).toBeFocused();
      await page.screenshot({ path: info.outputPath('focused-search.png'), fullPage: true });
      for (const q of ['ALPHA 192.0.2.', list[3] === 'instance' ? 'alpha mysql' : list[3] === 'server' ? 'alpha rhel' : 'alpha C9300']) { await f.input.fill(q); await check(3); }
      if (list[3] === 'network_device') {
        await f.input.fill('alpha 东站'); await check(2); await f.host.getByLabel('站点筛选').selectOption('西站'); await check(0);
        await f.input.fill(''); await check(12); await f.host.getByLabel('连接状态筛选').selectOption('online'); await check(0);
        await f.host.getByLabel('站点筛选').selectOption('all'); await check(13); await f.input.fill('alpha'); await check(2);
      } else if (list[3] === 'server') {
        await f.host.getByLabel('连接状态筛选', { exact: true }).selectOption('online'); await f.input.fill('alpha'); await check(2); await f.input.fill(''); await check(13);
      } else {
        await f.host.getByLabel('监控状态筛选').selectOption('normal'); await f.input.fill('alpha'); await check(2); await f.input.fill(''); await check(13);
      }
      await f.input.fill('no-match-不存在'); await check(0); await page.screenshot({ path: info.outputPath('no-match.png'), fullPage: true });
      await f.host.getByRole('button', { name: '重置筛选', exact: true }).click(); await check(25, 20);
      await f.input.fill('   '); await check(25, 20);
      await f.input.fill('采集正常'); await check(13); await f.input.fill('待检查'); await check(0);
      f.denyMetrics(); await f.host.getByRole('button', { name: '刷新', exact: true }).click();
      await expect(f.host.getByRole('button', { name: '刷新', exact: true })).toBeEnabled(); await check(25, 20);
      await f.input.fill('采集正常'); await check(0); await f.input.fill('alpha'); await check(3);
      f.setEntries(inventory().slice(0, 1)); await f.host.getByRole('button', { name: '刷新', exact: true }).click(); await check(1);
      f.setEntries([]); await expect(f.host.getByRole('button', { name: '刷新', exact: true })).toBeEnabled();
      await f.host.getByRole('button', { name: '刷新', exact: true }).click();
      if (list[3] === 'server') { await expect(f.host.locator('app-empty-state[title="暂无服务器"]')).toBeVisible(); await expect(f.table).toHaveCount(0); }
      else if (list[3] === 'network_device') { await expect(f.host.locator('app-empty-state[title="暂无网络设备"]')).toBeVisible(); await expect(f.table).toHaveCount(0); }
      else await expect(f.count).toContainText('筛选结果 0 /');
      await expect(f.rows).toHaveCount(0); expect(errors).toEqual([]); await expectNoOverflow(page);
    });
  }
}
