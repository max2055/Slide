import { expect, test } from '@playwright/test';

// Retired snapshot write routes must not render or POST; historical read-only views
// and permission-gated live schema links remain accessible across desktop widths.
for (const [width, height] of [[1440, 900], [1366, 768], [1920, 1080]]) {
  test(`retired snapshot writes stay absent while historical read and live link work ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height });
    await page.addInitScript(() => {
      localStorage.setItem('token', 'max401-controlled');
      localStorage.setItem('permissions', '["instance:view","schema:view","instance:query"]');
      localStorage.setItem('app-theme-mode', 'light');
    });
    let retiredWrites = 0;
    await page.route('**/__slide/**', route => route.fulfill({ json: {} }));
    await page.routeWebSocket('**/agent-ws', () => {});
    await page.route('**/api/**', async route => {
      const path = new URL(route.request().url()).pathname;
      if (!path.startsWith('/api/')) return route.fallback();
      if ((path.startsWith('/api/schema/collect/') || path.startsWith('/api/schema/changes/')) && route.request().method() === 'POST') {
        retiredWrites++;
        return route.fulfill({ status: 410, json: { error: 'SCHEMA_SNAPSHOT_COLLECTION_RETIRED' } });
      }
      let data: unknown = [];
      if (path === '/api/auth/permissions') data = ['instance:view', 'schema:view', 'instance:query'];
      if (path === '/api/auth/me') data = { id: 1, username: 'max401' };
      if (path === '/api/database/instances') data = [{ id: 1, name: '受控实例', db_type: 'mysql', database_name: 'fixture' }];
      if (path === '/api/schema/snapshot/1') data = { tables: [{ table_name: 'existing_table', table_rows: 1, data_length: 10, column_count: 2 }] };
      if (path === '/api/schema/changes/1') data = { changes: [] };
      return route.fulfill({ json: data });
    });
    await page.goto('/schema');
    const view = page.locator('schema-management-page');
    await expect(view).toContainText('existing_table');
    await expect(view).toContainText('持续表结构快照采集与历史变更检测写入已退役');
    await expect(view.getByRole('button', { name: '采集快照', exact: true })).toHaveCount(0);
    await expect(view.getByRole('button', { name: '检测变更', exact: true })).toHaveCount(0);

    const liveLink = view.getByRole('link', { name: '查看实时表结构', exact: true });
    await expect(liveLink).toBeVisible();
    await liveLink.focus();
    await expect(liveLink).toBeFocused();
    const box = await liveLink.boundingBox();
    expect(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= height).toBe(true);
    expect(retiredWrites).toBe(0);
    await page.screenshot({ path: info.outputPath('retired-readonly.png') });
  });
}

// #558: unknown allocation must not be presented as measured zero.
for (const [width, height] of [[1440, 900], [1366, 768], [1920, 1080]]) {
  test(`Oracle allocation unavailable, zero and measured bytes ${width}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height });
    await page.addInitScript(() => {
      localStorage.setItem('token', 'max543-controlled');
      localStorage.setItem('permissions', '["instance:view","schema:view"]');
      localStorage.setItem('app-theme-mode', 'light');
    });
    await page.route('**/__slide/**', route => route.fulfill({ json: {} }));
    await page.routeWebSocket('**/agent-ws', () => {});
    await page.route('**/api/**', route => {
      const path = new URL(route.request().url()).pathname;
      if (!path.startsWith('/api/')) return route.fallback();
      let data: unknown = [];
      if (path === '/api/auth/permissions') data = ['instance:view', 'schema:view'];
      if (path === '/api/auth/me') data = { id: 1, username: 'max543' };
      if (path === '/api/database/instances') data = [{ id: 1, name: 'Oracle 结构大小', db_type: 'oracle' }];
      if (path === '/api/schema/snapshot/1') data = { tables: [
        { table_name: 'APP.UNKNOWN', table_rows: 0, data_length: null, column_count: 1 },
        { table_name: 'APP.EMPTY', table_rows: 0, data_length: 0, column_count: 1 },
        { table_name: 'APP.ITEMS', table_rows: 1, data_length: 196608, column_count: 1 },
      ] };
      if (path === '/api/schema/changes/1') data = { changes: [] };
      return route.fulfill({ json: data });
    });
    await page.goto('/schema');
    const view = page.locator('schema-management-page');
    await expect(view).toContainText('APP.UNKNOWN');
    await expect(view.locator('tr.table-row').filter({ hasText: 'APP.UNKNOWN' })).toContainText('不可用');
    await expect(view.locator('tr.table-row').filter({ hasText: 'APP.EMPTY' })).toContainText('0 B');
    await expect(view.locator('tr.table-row').filter({ hasText: 'APP.ITEMS' })).toContainText('192 KB');
    // Without instance:query, the live schema link must not be rendered.
    await expect(view.getByRole('link', { name: '查看实时表结构', exact: true })).toHaveCount(0);
    await expect(view.getByRole('button', { name: '刷新', exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath('oracle-allocation.png') });
  });
}
