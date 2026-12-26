import { expect, test } from '@playwright/test';
import { createServer as createHttpServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createViteServer } from 'vite';

const requests: string[] = [], pending = new Map<string, ServerResponse>();
let http: ReturnType<typeof createHttpServer>, frontend: ReturnType<typeof createHttpServer>;
let vite: Awaited<ReturnType<typeof createViteServer>>, origin: string, viteCacheDir: string | undefined;

test.beforeAll(async () => {
  http = createHttpServer((req, res) => {
    if (req.url !== '/api/chat/greeting') return void res.writeHead(404).end();
    const id = req.headers.authorization?.replace('Bearer ', '') ?? '';
    requests.push(id); res.setHeader('Content-Type', 'application/json'); res.setHeader('Cache-Control', 'no-store');
    if (id.startsWith('pending')) { res.flushHeaders(); pending.set(id, res); return; }
    if (id.startsWith('failure')) res.writeHead(503).end('{}');
    else if (id.startsWith('empty')) res.end('{"greeting":""}');
    else if (id.startsWith('invalid')) res.end('{');
    else res.end(JSON.stringify({ greeting: `你好 ${id}` }));
  });
  http.listen(0, '127.0.0.1'); await once(http, 'listening');
  const port = (http.address() as { port: number }).port;
  viteCacheDir = await mkdtemp(join(tmpdir(), 'slide-chat-greeting-vite-'));
  vite = await createViteServer({ cacheDir: viteCacheDir, server: { middlewareMode: true, hmr: false, proxy: { '/api': { target: `http://127.0.0.1:${port}` } } } });
  frontend = createHttpServer(vite.middlewares); frontend.listen(0, '127.0.0.1'); await once(frontend, 'listening');
  origin = `http://127.0.0.1:${(frontend.address() as { port: number }).port}`;
});

test.afterEach(async ({ page }) => {
  await page.goto('about:blank');
  for (const res of pending.values()) res.destroy();
  pending.clear(); requests.length = 0;
});
test.afterAll(async () => {
  try {
    if (frontend) await new Promise<void>((r, j) => frontend.close(e => e ? j(e) : r()));
    await vite?.close();
    if (http) await new Promise<void>((r, j) => http.close(e => e ? j(e) : r()));
  } finally { if (viteCacheDir) await rm(viteCacheDir, { recursive: true, force: true }); }
});

for (const [mode, width, height] of [['failure', 1440, 900], ['empty', 1366, 768], ['invalid', 1920, 1080]] as const) {
  test(`MAX-642 ${mode}: one HTTP request, working keyboard/composer at ${width}`, async ({ page }, info) => {
    const id = `${mode}-${width}`;
    await page.setViewportSize({ width, height });
    await page.goto(`${origin}/e2e/fixtures/chat-greeting.html?identity=${id}`);
    await expect.poll(() => requests.filter(v => v === id).length).toBe(1);
    await expect.poll(() => page.evaluate(() => (window as any).greetingFixture.updates)).toBeGreaterThanOrEqual(2);
    await expect(page.getByText('可以开始对话', { exact: true })).toBeVisible();
    for (let i = 0; i < 5; i++) await page.evaluate(() => (window as any).greetingFixture.update());
    const suggestion = page.getByRole('button', { name: '数据库连接数有异常吗？', exact: true });
    await suggestion.focus(); await page.keyboard.press('Enter');
    const input = page.locator('textarea');
    await expect(input).toBeEnabled(); await expect(input).toHaveValue('数据库连接数有异常吗？'); await expect(input).toBeFocused();
    expect(await page.evaluate(() => (window as any).greetingFixture.sent)).toEqual([]);
    expect(await input.getAttribute('aria-label') || await input.getAttribute('placeholder')).toBeTruthy();
    await input.fill('欢迎语失败后仍可提问'); await input.press('Enter');
    await expect.poll(() => page.evaluate(() => (window as any).greetingFixture.sent)).toEqual(['欢迎语失败后仍可提问']);
    await page.waitForTimeout(200);
    expect(requests.filter(v => v === id)).toHaveLength(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`welcome-${mode}-${width}.png`) });
    await page.evaluate(() => (window as any).greetingFixture.switchIdentity('success-current'));
    await expect(page.locator('.agent-chat__greeting')).toContainText('你好 success-current');
    for (let i = 0; i < 5; i++) await page.evaluate(() => (window as any).greetingFixture.update());
    expect(requests.filter(v => v === 'success-current')).toHaveLength(1);
  });
}

test('MAX-642 old identity HTTP completion cannot expose text or restart the new request', async ({ page }) => {
  await page.route('**/*', route => route.continue());
  await page.goto(`${origin}/e2e/fixtures/chat-greeting.html?identity=pending-old`);
  await expect.poll(() => pending.has('pending-old')).toBe(true);
  await page.evaluate(() => (window as any).greetingFixture.switchIdentity('pending-new'));
  await expect.poll(() => [...pending.keys()]).toContain('pending-new');
  pending.get('pending-old')!.end('{"greeting":"旧身份私有欢迎语"}'); pending.delete('pending-old');
  await expect.poll(() => page.evaluate(() => (window as any).greetingFixture.updates)).toBeGreaterThanOrEqual(3);
  await page.evaluate(() => (window as any).greetingFixture.update());
  expect(requests.filter(v => v === 'pending-new')).toHaveLength(1);
  await expect(page.locator('body')).not.toContainText('旧身份私有欢迎语');
  pending.get('pending-new')!.end('{"greeting":"当前身份欢迎语"}'); pending.delete('pending-new');
  await expect(page.locator('.agent-chat__greeting')).toContainText('当前身份欢迎语');
  await page.evaluate(() => (window as any).greetingFixture.update());
  expect(requests.filter(v => v === 'pending-new')).toHaveLength(1);
});

test('MAX-642 aborted browser transport does not retry on re-render', async ({ page }) => {
  let attempts = 0;
  await page.route('**/api/chat/greeting', async route => { attempts++; await route.abort('failed'); });
  await page.goto(`${origin}/e2e/fixtures/chat-greeting.html?identity=network-failure`);
  await expect.poll(() => page.evaluate(() => (window as any).greetingFixture.updates)).toBeGreaterThanOrEqual(2);
  await expect(page.getByText('可以开始对话', { exact: true })).toBeVisible();
  for (let i = 0; i < 5; i++) await page.evaluate(() => (window as any).greetingFixture.update());
  await page.waitForTimeout(200); expect(attempts).toBe(1);
});
