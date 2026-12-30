import { chromium, expect, test, type BrowserContext } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startInvestigationServer } from './fixtures/investigation-server.ts';
import { uiLogin } from './fixtures/app-fixture.ts';

const channel = process.env.SLIDE_TLS_BROWSER_CHANNEL;

test('trusted HTTPS same-origin WSS authenticates, resumes without replay and withdraws revoked content', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'slide-investigation-tls-'));
  let env: Awaited<ReturnType<typeof startInvestigationServer>> | undefined, context: BrowserContext | undefined;
  const cmd = (file: string, args: string[]) => execFileSync(file, args, { cwd: directory, stdio: 'pipe' });
  try {
    cmd('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=Slide isolated test CA', '-addext', 'basicConstraints=critical,CA:TRUE', '-keyout', 'ca.key', '-out', 'ca.crt']);
    cmd('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=127.0.0.1', '-keyout', 'server.key', '-out', 'server.csr']);
    await writeFile(join(directory, 'extensions'), 'subjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n');
    cmd('openssl', ['x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '1', '-extfile', 'extensions', '-out', 'server.crt']);
    env = await startInvestigationServer({ syntheticPromptTokens: 20, tls: { key: await readFile(join(directory, 'server.key')), cert: await readFile(join(directory, 'server.crt')) } });

    const nss = async (name: string, withCa: boolean) => {
      const home = join(directory, name), db = join(home, '.pki', 'nssdb');
      await mkdir(db, { recursive: true });
      cmd('certutil', ['-N', '--empty-password', '-d', `sql:${db}`]);
      if (withCa) cmd('certutil', ['-A', '-d', `sql:${db}`, '-n', 'Slide isolated test CA', '-t', 'C,,', '-i', 'ca.crt']);
      return home;
    };
    const launch = (profile: string, home: string) => chromium.launchPersistentContext(join(directory, profile), {
      headless: true, timeout: 20_000, ignoreHTTPSErrors: false, ...(channel ? { channel } : {}), env: { ...process.env, HOME: home, NSS_DEFAULT_DB_TYPE: 'sql' },
    });

    context = await launch('untrusted-profile', await nss('untrusted', false));
    await expect((await context.newPage()).goto(env.url)).rejects.toThrow(/ERR_CERT_AUTHORITY_INVALID|SEC_ERROR_UNKNOWN_ISSUER|SSL|certificate/i);
    await context.close(); context = undefined;

    context = await launch('trusted-profile', await nss('trusted', true));
    await context.addInitScript(() => localStorage.setItem('slide.control.settings.v1:default', JSON.stringify({ locale: 'zh-CN', navCollapsed: true })));
    const page = await context.newPage(), errors: string[] = [], sockets: Array<{ url: string; sent: number; received: number }> = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('websocket', (s) => { const r = { url: s.url(), sent: 0, received: 0 }; sockets.push(r); s.on('framesent', () => r.sent++); s.on('framereceived', () => r.received++); });

    const session = await (await import('../../apps/db-ops-api/src/chat-database-service.js')).chatDatabaseService.createSession(env.owner, { title: '可信 TLS 普通对话' });
    await page.goto(env.url);
    expect(page.url()).toMatch(/^https:\/\//); expect(await page.evaluate(() => isSecureContext)).toBe(true);
    const loginRes = page.waitForResponse((r) => r.url().endsWith('/api/auth/login') && r.request().method() === 'POST');
    await uiLogin(page, 't06-owner', env.ownerPassword);
    expect((await loginRes).status()).toBe(200);
    await expect(page.locator('.login-gate')).toBeHidden({ timeout: 15_000 });
    await expect(page.locator('.nav-item').first()).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => page.evaluate(() => localStorage.getItem('permissions'))).not.toBeNull();
    const originalToken = (await page.evaluate(() => localStorage.getItem('token')))!; expect(originalToken).toBeTruthy();

    const identity = await page.evaluate(() => ({ userAgent: navigator.userAgent, brands: ((navigator as any).userAgentData?.brands ?? []).map((b: any) => b.brand as string) }));
    if (channel === 'msedge') { expect(identity.userAgent).toMatch(/Edg\//); if (identity.brands.length) expect(identity.brands).toContain('Microsoft Edge'); }

    await page.goto(`${env.url}/chat?session=${session.session_id}`);
    await page.locator('.agent-chat__input textarea').fill('验证可信 WSS 普通对话');
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await expect(page.getByRole('log')).toContainText('普通对话合成回答');

    await page.goto(`${env.url}/investigations`); expect(await page.evaluate(() => isSecureContext)).toBe(true);
    await page.getByRole('button', { name: '+ 新建调查', exact: true }).click();
    await page.getByText('自定义标题（选填）', { exact: true }).click();
    await page.getByRole('textbox', { name: '调查标题', exact: true }).fill('可信 TLS 调查');
    await page.getByLabel('常见场景', { exact: true }).selectOption('custom');
    await page.getByRole('textbox', { name: '调查目标', exact: true }).fill('读取合成只读指标');
    if (!(await page.getByRole('textbox', { name: '资源标识', exact: true }).isVisible())) await page.getByText('高级：按资源标识补充', { exact: true }).click();
    await page.getByRole('textbox', { name: '资源标识', exact: true }).fill('instance:101');
    await page.getByRole('button', { name: '提交调查', exact: true }).click();
    await expect(page.locator('[aria-label="调查闭环进度"] .inv-step--done').filter({ hasText: '形成结论' })).toBeVisible();
    const id = new URL(page.url()).searchParams.get('investigation')!; expect(id).toBeTruthy();
    const online = () => page.evaluate(() => (document.querySelector('investigations-page') as any)?.controller?.online === true);
    const resultCount = async () => Number((await env!.pool.query('SELECT COUNT(*) n FROM investigation_results WHERE investigation_id=?', [id]))[0][0].n);
    await expect.poll(online).toBe(true); await expect.poll(resultCount).toBe(1);

    const callsBeforeReconnect = env.counts(), priorSockets = sockets.length;
    await context.setOffline(true); env.disconnectObservers(); await expect.poll(online).toBe(false);
    await new Promise((r) => setTimeout(r, 5_000));
    await context.setOffline(false); await expect.poll(online, { timeout: 30_000 }).toBe(true);
    await expect.poll(() => sockets.length).toBeGreaterThan(priorSockets);
    expect(env.counts()).toEqual(callsBeforeReconnect); expect(await resultCount()).toBe(1);

    await page.getByRole('tab', { name: /补充与协作/ }).click();
    await page.getByRole('textbox', { name: '继续调查', exact: true }).fill('再次读取合成指标');
    await page.getByRole('button', { name: '提交新一轮分析', exact: true }).click();
    await expect.poll(resultCount).toBe(2);
    const fetchStatus = () => page.evaluate(async ({ i, tok }) => (await fetch(`/api/investigations/${i}`, { headers: { Authorization: `Bearer ${tok}` } })).status, { i: id, tok: originalToken });
    expect(await fetchStatus()).toBe(200);
    const agentSockets = sockets.filter((s) => new URL(s.url).pathname === '/agent-ws');
    const bidirectional = agentSockets.filter((s) => s.sent > 0 && s.received > 0);
    expect(bidirectional.length).toBeGreaterThanOrEqual(2);
    for (const s of agentSockets) expect(s.url).toBe(`${env.url.replace('https:', 'wss:')}/agent-ws`);

    await env.pool.query('DELETE FROM instance_permissions WHERE user_id=101 AND instance_id=101');
    await expect(page.getByRole('textbox', { name: '继续调查', exact: true })).toHaveCount(0);
    expect(await fetchStatus()).toBe(404);
    expect(errors).toEqual([]); expect(env.workerErrors).toEqual([]); expect(env.observationErrors).toEqual([]);
    await writeFile(test.info().outputPath('trusted-tls.json'), JSON.stringify({
      browser: { channel: channel ?? 'bundled-chromium', userAgent: identity.userAgent, edgeBrand: identity.brands.includes('Microsoft Edge') },
      login: 'REST /api/auth/login 200 from the login gate; real user row, bcrypt and JWT',
      trust: 'isolated NSS CA in per-profile HOME; certificate errors enabled; untrusted profile rejected',
      secureContext: true, sameOriginWssConnections: bidirectional.length, attemptedConnections: agentSockets.length,
      ordinaryChatReply: true, completedResults: 2, offlineSeconds: 5, reconnectReplayed: false, sameJwtRevokedHttpStatus: 404,
      provider: 'synthetic; zero real model calls',
      topology: channel === 'msedge' ? 'Microsoft Edge (msedge channel) → Vite TLS proxy → real Fastify/MySQL and DirectAdapter; not a production deployment' : 'Bundled Chromium → Vite TLS proxy → real Fastify/MySQL and DirectAdapter; not production Edge qualification',
    }, null, 2));
  } finally {
    try { await context?.close(); } finally { try { await env?.close(); } finally { await rm(directory, { recursive: true, force: true }); } }
  }
});
