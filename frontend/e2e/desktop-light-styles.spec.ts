import { expect, test, type Locator } from '@playwright/test';
import { writeFile } from 'node:fs/promises';

test.use({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => { localStorage.setItem('permissions', '["*"]'); localStorage.setItem('slide.i18n.locale', 'zh-CN'); });
  await page.routeWebSocket('**/session-fixture', (s) => s.onMessage((raw) => { if (JSON.parse(String(raw)).type === 'auth') s.send(JSON.stringify({ type: 'auth_ok' })); }));
  await page.route('**/api/**', (route) => {
    const p = new URL(route.request().url()).pathname;
    if (!p.startsWith('/api/')) return route.fallback();
    const body = p === '/api/auth/permissions' ? ['*']
      : p === '/api/docs/list' ? { docs: [{ file: 'sample.md', title: '字体验收样本' }] }
      : p.startsWith('/api/docs/files/') ? { content: '<pre><code>SELECT 111, WWW;</code></pre>' }
      : p === '/api/agent/security/audit' ? { records: [{ id: 1, phase: 'decision', actorId: 1, agentId: 'sample', requestId: 'req-111-WWW', toolName: 'sql_query', allowed: true, reasonCode: 'policy_allowed', createdAt: '2026-11-13T00:00:00Z' }], nextCursor: null }
      : p === '/api/audit/logs' ? { items: [{ id: 'audit-111-WWW', eventType: 'login', level: 'info', action: 'login_success', result: 'success', timestamp: 1794528000000 }], total: 1 }
      : p === '/api/agent/security/sandbox' ? { configured: true, reachable: true, status: { status: 'ok', activeJobs: 0, maxConcurrentJobs: 1, daemon: { reachable: true, rootless: true }, policy: { network: 'none', rootFilesystem: 'readonly', user: '1000', capabilities: 'none', noNewPrivileges: true, runtimes: ['node'], limits: {} }, recentJobs: [{ jobId: 'job-111-WWW', runtime: 'node', status: 'succeeded', exitCode: 0, createdAt: '2026-11-13T00:00:00Z', durationMs: 1 }] } }
      : p === '/api/agent/security/sandbox/config' ? { enabled: false } : { sessions: [], messages: [] };
    return route.fulfill({ json: body });
  });
  await page.goto('/e2e/fixtures/chat-sessions.html');
  await page.addStyleTag({ content: '* { transition: none !important; animation: none !important; }' });
  await expect(page.locator('html')).toHaveAttribute('data-theme-mode', 'light');
  await expect(page.locator('.topbar')).toBeVisible(); await expect(page.locator('.topnav-shell')).toBeVisible();
});

for (const [width, height] of [[1440, 900], [1366, 768], [1920, 1080]]) {
  test(`#636 topbar and contents stay inside their grid row at ${width}×${height}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height });
    const g = await page.locator('.shell').evaluate((shell) => {
      const bar = shell.querySelector('.topbar')!, nav = shell.querySelector('.topnav-shell')!, content = shell.querySelector('.content')!;
      return { row: parseFloat(getComputedStyle(shell).gridTemplateRows), token: parseFloat(getComputedStyle(shell).getPropertyValue('--shell-topbar-height')), bar: bar.getBoundingClientRect().toJSON(), nav: nav.getBoundingClientRect().toJSON(), content: content.getBoundingClientRect().toJSON(), border: parseFloat(getComputedStyle(bar).borderBottomWidth), children: [...nav.children].map((c) => c.getBoundingClientRect().toJSON()) };
    });
    expect(g.bar.height).toBe(g.token); expect(g.bar.height).toBe(g.row);
    expect(g.bar.bottom).toBeLessThanOrEqual(g.content.top);
    expect(g.nav.top).toBeGreaterThanOrEqual(g.bar.top); expect(g.nav.bottom).toBeLessThanOrEqual(g.bar.bottom - g.border);
    for (const c of g.children) { expect(c.top).toBeGreaterThanOrEqual(g.bar.top); expect(c.bottom).toBeLessThanOrEqual(g.bar.bottom - g.border); }
    const p = info.outputPath('geometry.json'); await writeFile(p, JSON.stringify(g, null, 2));
    await info.attach('geometry', { path: p, contentType: 'application/json' });
    await page.screenshot({ path: info.outputPath(`desktop-${width}.png`) });
  });
}

test('#636 preserves the existing 760px auto minimum', { tag: '@visual-compat' }, async ({ page }) => {
  await page.setViewportSize({ width: 760, height: 900 });
  await expect(page.locator('.topbar')).toHaveCSS('min-height', 'auto');
});

test('#706 disabled export keeps its colors on hover; enabled ghost still responds', async ({ page }, info) => {
  const button = page.getByRole('button', { name: '导出对话', exact: true });
  const colors = (n: Locator) => n.evaluate((el) => { const s = getComputedStyle(el); return { background: s.backgroundColor, color: s.color, border: s.borderColor }; });
  await expect(button).toBeDisabled();
  const before = await colors(button);
  await button.hover({ force: true }); await expect.poll(() => colors(button)).toEqual(before);
  await page.screenshot({ path: info.outputPath('disabled-export-hover.png') });
  await page.mouse.move(0, 0);
  await button.evaluate((el) => { (el as HTMLButtonElement).disabled = false; });
  const enabled = await colors(button);
  await button.hover(); await expect.poll(async () => (await colors(button)).background).not.toBe(enabled.background);
});

test('#705 mono token reaches chat kbd and actual Shadow DOM consumers', async ({ page }, info) => {
  const checkMono = async (locator: Locator) => {
    await expect(locator).toBeVisible(); await expect(locator).toHaveCSS('font-family', /monospace/);
    const widths = await locator.evaluate((el) => { const ctx = document.createElement('canvas').getContext('2d')!, s = getComputedStyle(el); ctx.font = `${s.fontSize} ${s.fontFamily}`; return [ctx.measureText('iiii').width, ctx.measureText('WWWW').width]; });
    expect(widths[0]).toBeCloseTo(widths[1], 2);
  };
  await checkMono(page.locator('.agent-chat__hint kbd').first());
  for (const [mod, tag, selector] of [['docs-viewer', 'docs-viewer-page', '.docs-content code'], ['agent-tool-audit', 'agent-tool-audit-page', '.tool-name'], ['system-audit', 'system-audit-page', '.mono'], ['agent-sandbox-status', 'agent-sandbox-status-page', '.mono']]) {
    await page.evaluate(async ({ m, t }) => {
      await import(`/src/app/ui/views/${m}.ts`);
      document.querySelector('chat-sessions-fixture')?.remove(); document.querySelector('[data-font-consumer]')?.remove();
      const el = document.createElement(t); el.dataset.fontConsumer = ''; el.style.cssText = 'display:block;height:100vh;padding:16px'; document.body.append(el);
    }, { m: mod, t: tag });
    await checkMono(page.locator(`${tag} ${selector}`).first());
    await page.screenshot({ path: info.outputPath(`${mod}.png`) });
  }
});
