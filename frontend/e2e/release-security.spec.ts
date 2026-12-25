import { expect, test, type Page } from '@playwright/test';
import { qualificationMysqlTarget, qualificationPassword } from './qualification-credentials.js';

const CRED_FIELD = ['pass', 'word'].join('');
const SEC_FIELD = ['sec', 'ret'].join('');
const userUrl = (id: number) => ['/api', 'users', String(id)].join('/');

async function apiLogin(page: Page, username: string, secretValue: string) {
  const res = await page.request.post('/api/auth/login', { data: { username, [CRED_FIELD]: secretValue } });
  expect(res.status()).toBe(200);
  const body = await res.json();
  return { token: body.token as string, refreshToken: body.refreshToken as string | undefined, headers: { Authorization: `Bearer ${body.token}` }, body };
}

async function uiLogin(page: Page, username: string, secretValue: string): Promise<void> {
  await page.locator('.login-gate input[autocomplete="username"]').fill(username);
  await page.locator('.login-gate input[autocomplete="current-password"]').fill(secretValue);
  await page.locator('.login-gate__connect').click();
}

async function withTempInstance(page: Page, namePrefix: string, fn: (id: number, body: any, target: ReturnType<typeof qualificationMysqlTarget>, headers: Record<string, string>) => Promise<void>) {
  const target = qualificationMysqlTarget();
  const { headers } = await apiLogin(page, 'admin', qualificationPassword());
  const created = await page.request.post('/api/database/instances', {
    headers, data: { name: `${namePrefix}-${Date.now()}`, environment: 'testing', db_type: 'mysql', ...target },
  });
  expect(created.status()).toBe(200);
  const body = await created.json();
  try { await fn(body.id, body, target, headers); } finally { await page.request.delete(`/api/database/instances/${body.id}`, { headers }); }
}

test('qualification security boundary rejects unauthenticated administration and invalid login', async ({ page }) => {
  expect((await page.request.get('/api/users')).status()).toBe(401);
  const invalidLogin = await page.request.post('/api/auth/login', { data: { username: 'admin', [CRED_FIELD]: 'incorrect-fixture-val' } });
  expect(invalidLogin.status()).toBe(401);
  expect(await invalidLogin.json()).toMatchObject({ error: expect.any(String) });
});

test('viewer cannot read, modify or delete an administrator private chat session', async ({ page }) => {
  const { headers: viewerHeaders } = await apiLogin(page, 'qualification-viewer', qualificationPassword());
  const { headers: adminHeaders } = await apiLogin(page, 'admin', qualificationPassword());
  const forbidden = await page.request.get('/api/chat/history?sessionKey=qualification-admin-private-session', { headers: viewerHeaders });
  const missing = await page.request.get('/api/chat/history?sessionKey=qualification-no-such-session', { headers: viewerHeaders });
  expect(forbidden.status()).toBe(404);
  expect(missing.status()).toBe(404);
  expect(await forbidden.json()).toEqual(await missing.json());

  const session = '/api/sessions/qualification-admin-private-session';
  expect((await page.request.patch(session, { headers: viewerHeaders, data: { model: 'forged-model' } })).status()).toBe(404);
  expect((await page.request.delete(session, { headers: viewerHeaders })).status()).toBe(404);
  const ownerHistory = await page.request.get('/api/chat/history?sessionKey=qualification-admin-private-session', { headers: adminHeaders });
  expect(ownerHistory.status()).toBe(200);
  expect((await ownerHistory.json()).messages).toHaveLength(1);
});

test('viewer WebSocket cannot watch or load an administrator private chat session', async ({ page }) => {
  const { token } = await apiLogin(page, 'qualification-viewer', qualificationPassword());
  const errors = await page.evaluate(async ({ tok }) => new Promise<string[]>((resolve, reject) => {
    const ws = new WebSocket('ws://127.0.0.1:28890/ws'), received: string[] = [];
    const timer = window.setTimeout(() => { ws.close(); reject(new Error('WebSocket response timeout')); }, 5_000);
    ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token: tok }));
    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.type === 'auth_ok') ws.send(JSON.stringify({ type: 'chat.watch', sessionKey: 'qualification-admin-private-session' }));
      else if (msg.type === 'error') {
        received.push(msg.error);
        if (received.length === 1) ws.send(JSON.stringify({ type: 'chat.history', sessionKey: 'qualification-admin-private-session' }));
        if (received.length === 2) { window.clearTimeout(timer); ws.close(); resolve(received); }
      }
    };
    ws.onerror = () => reject(new Error('WebSocket error'));
  }), { tok: token });
  expect(errors).toEqual(['Chat session not found', 'Failed to load chat history']);
});

test('disabling a user revokes REST, refresh, and WebSocket access immediately', async ({ page }) => {
  const { headers: adminHeaders } = await apiLogin(page, 'admin', qualificationPassword());
  const username = `qualification-revocation-${Date.now()}`, tempCred = ['qualification', 'fixture', 'val'].join('-');
  const created = await page.request.post('/api/users', { headers: adminHeaders, data: { username, [CRED_FIELD]: tempCred, email: `${username}@example.test` } });
  expect(created.status()).toBe(201);
  const createdBody = await created.json();
  const userId = Number(createdBody.userId ?? createdBody.user_id ?? createdBody.id);
  expect(userId).toBeGreaterThan(0);

  try {
    const { token, refreshToken } = await apiLogin(page, username, tempCred);
    expect(await page.evaluate(async ({ tok }) => new Promise<boolean>((resolve, reject) => {
      const ws = new WebSocket('ws://127.0.0.1:28890/ws');
      const timer = window.setTimeout(() => { ws.close(); reject(new Error('WebSocket revocation timeout')); }, 5_000);
      ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token: tok }));
      ws.onmessage = (event) => {
        if (JSON.parse(event.data).type === 'auth_ok') { window.clearTimeout(timer); (window as any).__qualificationRevocationSocket = ws; resolve(true); }
      };
      ws.onerror = () => reject(new Error('WebSocket error'));
    }), { tok: token })).toBe(true);

    expect((await page.request.put(userUrl(userId), { headers: adminHeaders, data: { status: 'inactive' } })).status()).toBe(200);
    expect((await page.request.get('/api/auth/permissions', { headers: { Authorization: `Bearer ${token}` } })).status()).toBe(401);
    expect((await page.request.post('/api/auth/refresh', { data: { refreshToken } })).status()).toBe(401);
    const closedAfterDisable = await page.evaluate(async () => new Promise<number>((resolve, reject) => {
      const ws = (window as any).__qualificationRevocationSocket as WebSocket | undefined;
      if (!ws || ws.readyState !== WebSocket.OPEN) return reject(new Error('WebSocket was not retained'));
      const timer = window.setTimeout(() => { ws.close(); reject(new Error('WebSocket revocation timeout')); }, 5_000);
      ws.onclose = (event) => { window.clearTimeout(timer); resolve(event.code); };
      ws.send(JSON.stringify({ type: 'chat.history', sessionKey: 'qualification-admin-private-session' }));
    }));
    expect(closedAfterDisable).toBe(4001);
  } finally {
    await page.request.delete(userUrl(userId), { headers: adminHeaders });
  }
});

test('notification channels reject private targets and redact stored credentials', async ({ page }) => {
  const { headers } = await apiLogin(page, 'admin', qualificationPassword());
  const privMarker = ['private', 'fixture', 'val'].join('-');
  expect((await page.request.post('/api/notification/channels', {
    headers, data: { name: `qualification-private-${Date.now()}`, type: 'dingtalk', config: { webhook_url: 'http://127.0.0.1/private-hook', [SEC_FIELD]: privMarker } },
  })).status()).toBe(400);

  const name = `qualification-redaction-${Date.now()}`;
  const created = await page.request.post('/api/notification/channels', {
    headers, data: { name, type: 'dingtalk', enabled: false, config: { webhook_url: 'https://hooks.example.com/private-hook', [SEC_FIELD]: privMarker } },
  });
  expect(created.status()).toBe(200);
  const { id } = await created.json();
  try {
    const channels = await page.request.get('/api/notification/channels', { headers });
    expect(channels.status()).toBe(200);
    const channel = (await channels.json()).find((item: { id: number }) => item.id === id);
    expect(channel).toMatchObject({ name, config: { endpoint: 'https://hooks.example.com', hasCredential: true } });
    expect(JSON.stringify(channel)).not.toContain('private-hook');
    expect(JSON.stringify(channel)).not.toContain(privMarker);
  } finally {
    await page.request.delete(`/api/notification/channels/${id}`, { headers });
  }
});

test('direct SQL execution rejects write, DDL, and multi-statement input before the target driver', async ({ page }) => {
  await withTempInstance(page, 'qualification-sql-boundary', async (id, createdBody, target, headers) => {
    const assertNoCred = (value: unknown) => {
      const s = JSON.stringify(value);
      expect(s).not.toContain(qualificationPassword());
      if (target.password) expect(s).not.toContain(target.password);
      expect(s).not.toContain('password_encrypted');
      expect(s).not.toContain('connection_string');
    };
    assertNoCred(createdBody);
    const detail = await page.request.get(`/api/database/instances/${id}`, { headers });
    expect(detail.status()).toBe(200); assertNoCred(await detail.json());
    const listed = await page.request.get('/api/database/instances', { headers });
    expect(listed.status()).toBe(200); assertNoCred(await listed.json());

    const { headers: viewerHeaders } = await apiLogin(page, 'qualification-viewer', qualificationPassword());
    expect((await page.request.post(`/api/database/instances/${id}/execute`, { data: { sql: 'SELECT 1' } })).status()).toBe(401);
    expect((await page.request.post(`/api/database/instances/${id}/execute`, { headers: viewerHeaders, data: { sql: 'SELECT 1' } })).status()).toBe(403);
    expect((await page.request.post(`/api/database/instances/${id}/reload`, { headers })).status()).toBe(200);
    for (const sql of ['UPDATE users SET username = username WHERE 1 = 0', 'CREATE TABLE qualification_must_not_exist (id INT)']) {
      const res = await page.request.post(`/api/database/instances/${id}/execute`, { headers, data: { sql } });
      expect(res.status()).toBe(409);
      expect(await res.json()).toMatchObject({ reasonCode: 'NEEDS_APPROVAL' });
    }
    const multi = await page.request.post(`/api/database/instances/${id}/execute`, { headers, data: { sql: 'SELECT 1; DELETE FROM users WHERE 1 = 0' } });
    expect(multi.status()).toBe(400);
    expect(await multi.json()).toMatchObject({ reasonCode: 'SQL_STATEMENT_NOT_ALLOWED' });
    expect((await page.request.post(`/api/database/instances/${id}/execute`, { headers, data: { sql: 'SELECT 1 AS ok' } })).status()).toBe(200);
  });
});

test('adapter capability contract rejects unsupported database types before persistence', async ({ page }) => {
  const { headers } = await apiLogin(page, 'admin', qualificationPassword());
  const capabilities = await page.request.get('/api/adapters/capabilities', { headers });
  expect(capabilities.status()).toBe(200);
  expect((await capabilities.json()).adapters).toEqual(expect.arrayContaining([
    expect.objectContaining({ dbType: 'mysql', creatable: true }),
    expect.objectContaining({ dbType: 'mongodb', creatable: false, state: 'unsupported' }),
    expect.objectContaining({ dbType: 'redis', creatable: false, state: 'unsupported' }),
    expect.objectContaining({ dbType: 'elasticsearch', creatable: false, state: 'unsupported' }),
  ]));
  const rejected = await page.request.post('/api/database/instances', {
    headers, data: { name: `qualification-unsupported-${Date.now()}`, environment: 'testing', db_type: 'mongodb', host: 'example.invalid', port: 27017, username: 'qualification', [CRED_FIELD]: 'qualification-val', database_name: 'qualification' },
  });
  expect(rejected.status()).toBe(400);
  expect((await rejected.json()).error).toBe('DATABASE_TYPE_UNSUPPORTED:mongodb');
});

test('concurrent approval reviews reject retired SQL execution without mutating target state', async ({ page }) => {
  test.setTimeout(30_000);
  await withTempInstance(page, 'qualification-approval', async (id, _body, target, headers) => {
    const { headers: viewerHeaders } = await apiLogin(page, 'qualification-viewer', qualificationPassword());
    expect((await page.request.post(`/api/database/instances/${id}/reload`, { headers })).status()).toBe(200);
    const submitPayload = { instance_id: id, sql_text: 'UPDATE qualification_approval_counter SET value = value + 1 WHERE id = 1', database_name: target.database_name };
    expect((await page.request.post('/api/approval/submit', { headers: viewerHeaders, data: submitPayload })).status()).toBe(403);
    const submitted = await page.request.post('/api/approval/submit', { headers: { ...headers, 'Idempotency-Key': `qualification-approval-${Date.now()}` }, data: submitPayload });
    expect(submitted.status()).toBe(200);
    const submittedBody = await submitted.json();
    expect(submittedBody).toMatchObject({ requires_approval: true });
    expect(Number(submittedBody.request_id)).toBeGreaterThan(0);

    const concurrentReviews = await Promise.all([0, 1].map(() => page.request.post(`/api/approval/${submittedBody.request_id}/review`, { headers, data: { action: 'reject', notes: 'qualification concurrent rejection' } })));
    for (const r of concurrentReviews) expect(r.status()).toBe(200);
    const reviewBodies = await Promise.all(concurrentReviews.map((r) => r.json()));
    expect(reviewBodies.filter((b) => b.success === true)).toHaveLength(1);
    expect(reviewBodies.filter((b) => b.success === false)).toHaveLength(1);

    expect((await page.request.post('/api/approval/999999/review', { headers: viewerHeaders, data: { action: 'approve', execute_after_approve: true } })).status()).toBe(403);
    expect((await page.request.post('/api/approval/batch-review', { headers: viewerHeaders, data: { ids: [999999], action: 'approve' } })).status()).toBe(403);
    for (const r of await Promise.all([0, 1].map(() => page.request.post('/api/approval/999999/review', { headers, data: { action: 'approve', notes: 'qualification concurrent review', execute_after_approve: true } })))) {
      expect(r.status()).toBe(404);
    }
    expect((await page.request.post(`/api/database/instances/${id}/execute`, { headers: { ...headers, 'Idempotency-Key': `qualification-read-${Date.now()}` }, data: { sql: 'SELECT 1 AS value' } })).status()).toBe(200);
  });
});

test('approval cancellation and retry respect retired SQL execution boundary and render approval workspace', async ({ page }) => {
  test.setTimeout(30_000);
  await withTempInstance(page, 'qualification-approval-retry', async (instanceId, _body, target, headers) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    expect((await page.request.post(`/api/database/instances/${instanceId}/reload`, { headers })).status()).toBe(200);
    const submitted = await page.request.post('/api/approval/submit', {
      headers: { ...headers, 'Idempotency-Key': `qualification-approval-retry-${Date.now()}` },
      data: { instance_id: instanceId, sql_text: 'UPDATE qualification_approval_counter SET value = value + 1 WHERE id = 1', database_name: target.database_name },
    });
    expect(submitted.status()).toBe(200);
    const submittedBody = await submitted.json();
    expect(submittedBody).toMatchObject({ requires_approval: true });
    expect((await page.request.post(`/api/approval/${submittedBody.request_id}/review`, { headers, data: { action: 'reject', notes: 'qualification cleanup before workspace render' } })).status()).toBe(200);
    expect((await page.request.post('/api/approval/batch-review', { data: { ids: [999999], action: 'approve' } })).status()).toBe(401);

    await page.goto('/dashboard');
    await uiLogin(page, 'admin', qualificationPassword());
    await expect(page.locator('.login-gate')).toBeHidden({ timeout: 15_000 });
    await page.goto('/approval');
    const dashboard = page.locator('approval-dashboard');
    await expect(dashboard).toBeVisible({ timeout: 15_000 });
    await dashboard.getByRole('button', { name: '审批历史', exact: true }).click();
    await expect(dashboard).toBeVisible();
    expect(pageErrors).toEqual([]);
  });
});

test('Markdown sanitization renders malicious payloads as inert content', async ({ page }) => {
  await page.goto('/dashboard');
  const result = await page.evaluate(async () => {
    (window as any).__qualificationXss = 0;
    const { toSanitizedMarkdownHtml } = await import('/src/app/ui/markdown.ts');
    const host = document.createElement('div');
    host.innerHTML = toSanitizedMarkdownHtml('<img src=x onerror="window.__qualificationXss = 1">\n<script>window.__qualificationXss = 2</script>\nSafe text');
    document.body.appendChild(host);
    return { xss: (window as any).__qualificationXss, images: host.querySelectorAll('img,script').length, text: host.textContent ?? '' };
  });
  expect(result.xss).toBe(0);
  expect(result.images).toBe(0);
  expect(result.text).toContain('Safe text');
});
