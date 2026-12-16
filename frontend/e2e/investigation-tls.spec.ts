import { test, expect, chromium, type BrowserContext } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startInvestigationServer } from './fixtures/investigation-server.ts';

// The Edge critical-path config sets this so the trusted scenario runs in
// Microsoft Edge itself; unset keeps the default browser matrix on Chromium.
const channel = process.env.SLIDE_TLS_BROWSER_CHANNEL;

test('trusted HTTPS same-origin WSS authenticates, resumes without replay and withdraws revoked content', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'slide-investigation-tls-'));
  let env: Awaited<ReturnType<typeof startInvestigationServer>> | undefined;
  let context: BrowserContext | undefined;
  const command = (file: string, args: string[]) => execFileSync(file, args, { cwd: directory, stdio: 'pipe' });
  try {
    // Keys and NSS databases stay outside uploaded test artifacts.
    command('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=Slide isolated test CA', '-addext', 'basicConstraints=critical,CA:TRUE',
      '-keyout', 'ca.key', '-out', 'ca.crt']);
    command('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=127.0.0.1',
      '-keyout', 'server.key', '-out', 'server.csr']);
    await writeFile(join(directory, 'extensions'), 'subjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n');
    command('openssl', ['x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key',
      '-CAcreateserial', '-days', '1', '-extfile', 'extensions', '-out', 'server.crt']);
    env = await startInvestigationServer({ syntheticPromptTokens: 20,
      tls: { key: await readFile(join(directory, 'server.key')), cert: await readFile(join(directory, 'server.crt')) } });
    // Chromium-family browsers on Linux (including Edge) read NSS from
    // $HOME/.pki/nssdb. Give each profile its own HOME; never disable
    // certificate checks.
    const nss = async (name: string, withCa: boolean) => {
      const home = join(directory, name);
      const database = join(home, '.pki', 'nssdb');
      await mkdir(database, { recursive: true });
      command('certutil', ['-N', '--empty-password', '-d', `sql:${database}`]);
      if (withCa) command('certutil', ['-A', '-d', `sql:${database}`, '-n', 'Slide isolated test CA', '-t', 'C,,', '-i', 'ca.crt']);
      return { home, database };
    };
    const launch = (profile: string, home: string) => chromium.launchPersistentContext(join(directory, profile), {
      headless: true, timeout: 20_000, ignoreHTTPSErrors: false,
      ...(channel ? { channel } : {}),
      env: { ...process.env, HOME: home, NSS_DEFAULT_DB_TYPE: 'sql' },
    });
    // Negative control: same browser and endpoint, no imported CA.
    const untrustedProfile = await nss('untrusted', false);
    context = await launch('untrusted-profile', untrustedProfile.home);
    const untrusted = await context.newPage();
    await expect(untrusted.goto(env.url)).rejects.toThrow(/ERR_CERT_AUTHORITY_INVALID|SEC_ERROR_UNKNOWN_ISSUER|SSL|certificate/i);
    await context.close(); context = undefined;
    const trustedProfile = await nss('trusted', true);
    context = await launch('trusted-profile', trustedProfile.home);
    await context.addInitScript(() => {
      localStorage.setItem('slide.control.settings.v1:default', JSON.stringify({ locale: 'zh-CN', navCollapsed: true }));
    });
    const page = await context.newPage(), errors: string[] = [];
    const sockets: Array<{ url: string; sent: number; received: number }> = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('websocket', socket => {
      const record = { url: socket.url(), sent: 0, received: 0 }; sockets.push(record);
      socket.on('framesent', () => record.sent++); socket.on('framereceived', () => record.received++);
    });
    const session = await (await import('../../apps/db-ops-api/src/chat-database-service.js')).chatDatabaseService
      .createSession(env.owner, { title: '可信 TLS 普通对话' });
    // Real REST login in the browser over the trusted https origin: the login
    // gate exchanges the fixture user's password for a JWT, which the app then
    // presents to the same-origin WSS endpoint.
    await page.goto(env.url);
    expect(page.url()).toMatch(/^https:\/\//);
    expect(await page.evaluate(() => isSecureContext)).toBe(true);
    await page.locator('.login-gate input[autocomplete="username"]').fill('t06-owner');
    await page.locator('.login-gate input[autocomplete="current-password"]').fill(env.ownerPassword);
    const loginResponse = page.waitForResponse(response =>
      response.url().endsWith('/api/auth/login') && response.request().method() === 'POST');
    await page.locator('.login-gate__connect').click();
    expect((await loginResponse).status()).toBe(200);
    await expect(page.locator('.login-gate')).toBeHidden({ timeout: 15_000 });
    await expect(page.locator('.nav-item').first()).toBeVisible({ timeout: 15_000 });
    // The gate resolves permissions asynchronously; navigation must not race it.
    await expect.poll(() => page.evaluate(() => localStorage.getItem('permissions'))).not.toBeNull();
    // Keep the JWT issued to the browser even when WS authority revocation clears browser auth.
    const originalToken = (await page.evaluate(() => localStorage.getItem('token')))!;
    expect(originalToken).toBeTruthy();
    // An Edge project label alone would still run bundled Chromium; prove the engine.
    const identity = await page.evaluate(() => ({
      userAgent: navigator.userAgent,
      brands: ((navigator as any).userAgentData?.brands ?? []).map((brand: any) => brand.brand as string),
    }));
    if (channel === 'msedge') {
      expect(identity.userAgent).toMatch(/Edg\//);
      if (identity.brands.length) expect(identity.brands).toContain('Microsoft Edge');
    }
    await page.goto(`${env.url}/chat?session=${session.session_id}`);
    await page.locator('.agent-chat__input textarea').fill('验证可信 WSS 普通对话');
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await expect(page.getByRole('log')).toContainText('普通对话合成回答');
    await page.goto(`${env.url}/investigations`);
    expect(await page.evaluate(() => isSecureContext)).toBe(true);
    await page.getByRole('button', { name: '+ 新建调查', exact: true }).click();
    await page.getByText('自定义标题（选填）', { exact: true }).click();
    await page.getByRole('textbox', { name: '调查标题', exact: true }).fill('可信 TLS 调查');
    await page.getByLabel('常见场景', { exact: true }).selectOption('custom');
    await page.getByRole('textbox', { name: '调查目标', exact: true }).fill('读取合成只读指标');
    if (!await page.getByRole('textbox', { name: '资源标识', exact: true }).isVisible()) {
      await page.getByText('高级：按资源标识补充', { exact: true }).click();
    }
    await page.getByRole('textbox', { name: '资源标识', exact: true }).fill('instance:101');
    await page.getByRole('button', { name: '提交调查', exact: true }).click();
    await expect(page.locator('.inv-title-row')).toContainText('已完成');
    const id = new URL(page.url()).searchParams.get('investigation')!; expect(id).toBeTruthy();
    const online = () => page.evaluate(() => (document.querySelector('investigations-page') as any)?.controller?.online === true);
    await expect.poll(online).toBe(true);
    const resultCount = async () => Number((await env!.pool.query('SELECT COUNT(*) n FROM investigation_results WHERE investigation_id=?', [id]))[0][0].n);
    await expect.poll(resultCount).toBe(1);
    const callsBeforeReconnect = env.counts();
    const priorSockets = sockets.length;
    await context.setOffline(true);
    // Offline emulation alone need not close an already established TCP socket.
    env.disconnectObservers();
    await expect.poll(online).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 5_000));
    await context.setOffline(false);
    await expect.poll(online, { timeout: 30_000 }).toBe(true);
    await expect.poll(() => sockets.length).toBeGreaterThan(priorSockets);
    expect(env.counts()).toEqual(callsBeforeReconnect); expect(await resultCount()).toBe(1);
    await page.getByRole('tab', { name: /补充与协作/ }).click();
    await page.getByRole('textbox', { name: '继续调查', exact: true }).fill('再次读取合成指标');
    await page.getByRole('button', { name: '提交新一轮分析', exact: true }).click();
    await expect.poll(resultCount).toBe(2);
    expect(await page.evaluate(async ({ id, token }) => (await fetch(`/api/investigations/${id}`, {
      headers: { Authorization: `Bearer ${token}` },
    })).status, { id, token: originalToken })).toBe(200);
    const agentSockets = sockets.filter(s => new URL(s.url).pathname === '/agent-ws');
    const bidirectional = agentSockets.filter(s => s.sent > 0 && s.received > 0);
    expect(bidirectional.length).toBeGreaterThanOrEqual(2);
    for (const socket of agentSockets) {
      expect(socket.url).toBe(`${env.url.replace('https:', 'wss:')}/agent-ws`);
    }
    await env.pool.query('DELETE FROM instance_permissions WHERE user_id=101 AND instance_id=101');
    await expect(page.getByRole('textbox', { name: '继续调查', exact: true })).toHaveCount(0);
    expect(await page.evaluate(async ({ id, token }) => (await fetch(`/api/investigations/${id}`, {
      headers: { Authorization: `Bearer ${token}` },
    })).status, { id, token: originalToken })).toBe(404);
    expect(errors).toEqual([]); expect(env.workerErrors).toEqual([]); expect(env.observationErrors).toEqual([]);
    await writeFile(test.info().outputPath('trusted-tls.json'), JSON.stringify({
      browser: { channel: channel ?? 'bundled-chromium', userAgent: identity.userAgent,
        edgeBrand: identity.brands.includes('Microsoft Edge') },
      login: 'REST /api/auth/login 200 from the login gate; real user row, bcrypt and JWT',
      trust: 'isolated NSS CA in per-profile HOME; certificate errors enabled; untrusted profile rejected',
      secureContext: true, sameOriginWssConnections: bidirectional.length, attemptedConnections: agentSockets.length,
      ordinaryChatReply: true,
      completedResults: 2, offlineSeconds: 5, reconnectReplayed: false,
      sameJwtRevokedHttpStatus: 404, provider: 'synthetic; zero real model calls',
      topology: channel === 'msedge'
        ? 'Microsoft Edge (msedge channel) → Vite TLS proxy → real Fastify/MySQL and DirectAdapter; not a production deployment'
        : 'Bundled Chromium → Vite TLS proxy → real Fastify/MySQL and DirectAdapter; not production Edge qualification',
    }, null, 2));
  } finally {
    try { await context?.close(); } finally {
      try { await env?.close(); } finally { await rm(directory, { recursive: true, force: true }); }
    }
  }
});
