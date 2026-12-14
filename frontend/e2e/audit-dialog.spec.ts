import { expect, test } from '@playwright/test';

async function fixture(page: import('@playwright/test').Page) {
  await page.route('**/audit-dialog-fixture', route => route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><body>
    <button id="trigger">Open dialog</button><button id="background">Background</button>
    <app-dialog id="outer" title="Outer"><input aria-label="Slotted input"><div id="nested-control"></div>
      <app-dialog id="inner" title="Inner"><input aria-label="Inner input"></app-dialog>
      <button slot="footer" id="last">Last action</button>
    </app-dialog>
    <script type="module">
      import '/src/app/styles.css';
      import '/src/app/ui/components/app-dialog.ts';
      const outer = document.querySelector('#outer'); const inner = document.querySelector('#inner');
      document.querySelector('#trigger').onclick = () => { outer.open = true; };
      const shadow = document.querySelector('#nested-control').attachShadow({mode:'open'});
      shadow.innerHTML = '<button>Nested control</button>';
      shadow.querySelector('button').onclick = () => { inner.open = true; };
    </script></body></html>` }));
  await page.goto('/audit-dialog-fixture');
  await page.getByRole('button', { name: 'Open dialog' }).click();
  await expect(page.locator('#outer').getByRole('dialog', { name: 'Outer', exact: true })).toBeVisible();
}

for (const theme of ['light', 'dark']) for (const width of [390, 1280, 1440]) {
  const tag = width === 1440 && theme === 'light' ? [] : ['@visual-compat'];
  test(`modal contains keyboard focus and fits ${theme} ${width}`, { tag }, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 800 }); await fixture(page);
    await page.evaluate(t => document.documentElement.dataset.themeMode = t, theme);
    const outer = page.locator('#outer'); const first = outer.getByRole('button', { name: 'Close dialog', exact: true }).first();
    await expect(first).toBeFocused();
    await page.keyboard.press('Tab'); await expect(page.getByLabel('Slotted input')).toBeFocused();
    await page.keyboard.press('Tab'); await expect(page.getByRole('button', { name: 'Nested control' })).toBeFocused();
    await page.keyboard.press('Tab'); await expect(page.getByRole('button', { name: 'Last action' })).toBeFocused();
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => { let el: Element | null = document.activeElement; while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement; return el?.id === 'background' || el?.id === 'trigger'; })).toBe(false);
    await first.focus(); await page.keyboard.press('Shift+Tab'); await expect(page.getByRole('button', { name: 'Last action' })).toBeFocused();
    const rect = await outer.locator('.dialog').boundingBox(); expect(rect!.width).toBeLessThanOrEqual(width); expect(rect!.x).toBeGreaterThanOrEqual(0); expect(rect!.x + rect!.width).toBeLessThanOrEqual(width);
    await page.screenshot({ path: testInfo.outputPath('dialog.png') });
    await page.keyboard.press('Escape'); await expect(outer.getByRole('dialog')).toBeHidden(); await expect(page.locator('#trigger')).toBeFocused();
  });
}

test('nested dialogs restore deep focus and closable=false blocks Escape', async ({ page }) => {
  await fixture(page); await page.getByRole('button', { name: 'Nested control' }).click();
  const inner = page.locator('#inner'); await expect(inner.getByRole('dialog')).toBeVisible();
  await inner.evaluate(el => { (el as any).closable = false; });
  await page.keyboard.press('Escape'); await expect(inner.getByRole('dialog')).toBeVisible();
  await inner.evaluate(el => { (el as any).closable = true; });
  await page.keyboard.press('Escape'); await expect(inner.getByRole('dialog')).toBeHidden(); await expect(page.getByRole('button', { name: 'Nested control' })).toBeFocused();
  await page.locator('#outer').evaluate(el => el.remove()); await expect(page.locator('#trigger')).toBeFocused();
});

test('maintenance-windows shared dialog preserves validation, submission and close behavior', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('token', `fixture.${btoa(JSON.stringify({ userId: 1, sessionVersion: 1 }))}.fixture`));
  const writes: Array<{ url: string; body: any }> = [];
  await page.route('**/api/**', route => {
    if (!new URL(route.request().url()).pathname.startsWith('/api/')) return route.fallback();
    if (route.request().method() === 'POST') writes.push({ url: new URL(route.request().url()).pathname, body: route.request().postDataJSON() });
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/maintenance-windows/resources') return route.fulfill({ json: [{ type: 'instance', id: 7, name: 'test-db' }] });
    if (path === '/api/maintenance-windows' && route.request().method() === 'POST') {
      const body = route.request().postDataJSON();
      if (!body.value.name) return route.fulfill({ status: 422, json: { error: '名称不能为空' } });
      return route.fulfill({ json: { id: 1, revision: 1 } });
    }
    return route.fulfill({ json: path.includes('/database/instances') ? [{ id: 7, name: 'test-db', db_type: 'mysql' }] : [] });
  });
  await page.route('**/alerts-dialog-fixture', route => route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><body>
    <maintenance-windows></maintenance-windows>
    <script type="module">import '/src/app/styles.css'; import '/src/app/ui/components/maintenance-windows.ts';</script>
    </body></html>` }));
  await page.goto('/alerts-dialog-fixture');
  await page.getByRole('button', { name: '新建维护窗口', exact: true }).click();
  const modal = page.locator('app-dialog').filter({ has: page.getByRole('dialog', { name: '新建维护窗口' }) });
  await modal.getByRole('button', { name: '检查影响', exact: true }).click();
  await expect(modal.getByRole('status')).toContainText('继续采集并记录问题，抑制通知');
  await modal.getByRole('button', { name: '确认保存', exact: true }).click();
  await expect(modal.getByText('名称不能为空')).toBeVisible();
  await modal.getByLabel('名称', { exact: true }).fill('一次维护');
  await modal.getByLabel('原因', { exact: true }).fill('受控验收');
  await modal.getByLabel('资源范围', { exact: true }).selectOption(JSON.stringify({ type: 'instance', id: 7 }));
  await modal.getByRole('button', { name: '检查影响', exact: true }).click();
  await modal.getByRole('button', { name: '确认保存', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
  expect(writes.at(-1)).toMatchObject({ url: '/api/maintenance-windows', body: { operation_key: expect.any(String), expected_revision: 0,
    value: { name: '一次维护', reason: '受控验收', timezone: 'Asia/Shanghai', resources: [{ type: 'instance', id: 7 }], starts_at: expect.any(String), ends_at: expect.any(String) } } });
});
