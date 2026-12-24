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
