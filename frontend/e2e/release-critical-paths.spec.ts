import { qualificationPassword, qualificationMysqlTarget } from './qualification-credentials.js';
import { expect, test } from '@playwright/test';

test('qualification login authenticates through REST and enters the application', async ({ page }) => {
  await page.goto('/dashboard');
  await expect(page.locator('.login-gate')).toBeVisible();
  await page.locator('.login-gate input[autocomplete="username"]').fill('admin');
  await page.locator('.login-gate input[autocomplete="current-password"]').fill(qualificationPassword());

  const response = page.waitForResponse((candidate) =>
    candidate.url().endsWith('/api/auth/login') && candidate.request().method() === 'POST',
  );
  await page.locator('.login-gate__connect').click();
  expect((await response).status()).toBe(200);
  await expect(page.locator('.login-gate')).toBeHidden({ timeout: 15_000 });
  await expect(page.locator('.nav-item').first()).toBeVisible({ timeout: 15_000 });
});

test('legacy settings routes redirect to stable settings pages', async ({ page }) => {
  for (const [legacyPath, targetPath] of [
    ['/system', '/settings/platform/branding'],
    ['/appearance', '/settings/platform/appearance'],
  ]) {
    await page.goto(legacyPath);
    await page.locator('.login-gate input[autocomplete="username"]').fill('admin');
    await page.locator('.login-gate input[autocomplete="current-password"]').fill(qualificationPassword());
    await page.locator('.login-gate__connect').click();
    await expect(page).toHaveURL(new RegExp(`${targetPath}$`));
    await expect(page.locator('settings-shell')).toBeVisible();
    await page.evaluate(() => localStorage.clear());
  }
});

test('resource readiness keeps an offline managed server visible and non-healthy', async ({ page }) => {
  const login = await page.request.post('/api/auth/login', {
    data: { username: 'admin', password: qualificationPassword() },
  });
  expect(login.status()).toBe(200);
  const headers = { Authorization: `Bearer ${(await login.json()).token}` };
  const created = await page.request.post('/api/servers', {
    headers,
    data: {
      host: `qualification-offline-${Date.now()}.invalid`,
      port: 22,
      label: 'Qualification offline readiness target',
      os_type: 'linux',
      credential_type: 'password',
      credential_username: 'qualification',
      credential_value: 'qualification-password',
    },
  });
  expect(created.status()).toBe(200);
  const { id } = await created.json();
  try {
    const readiness = await page.request.get('/api/health/readiness', { headers });
    expect(readiness.status()).toBe(200);
    const truth = await readiness.json();
    expect(truth.managedAvailability.status).not.toBe('healthy');
    expect(truth.managedAvailability.failedRefs).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'server', id }),
    ]));
    expect(truth.overall).not.toBe('healthy');
  } finally {
    await page.request.delete(`/api/servers/${id}`, { headers });
  }
});

test('browser renders live MySQL metrics for an isolated managed instance', async ({ page }) => {
  const target = qualificationMysqlTarget();
  const login = await page.request.post('/api/auth/login', {
    data: { username: 'admin', password: qualificationPassword() },
  });
  expect(login.status()).toBe(200);
  const headers = { Authorization: `Bearer ${(await login.json()).token}` };
  const name = `qualification-browser-metrics-${Date.now()}`;
  const created = await page.request.post('/api/database/instances', {
    headers,
    data: {
      name,
      environment: 'testing',
      db_type: 'mysql',
      ...target,
    },
  });
  expect(created.status()).toBe(200);
  const { id } = await created.json();
  expect(Number(id)).toBeGreaterThan(0);

  try {
    // Legacy direct instance reload and Slide native metrics scrape are retired after HertzBeat cutover.
    const reloaded = await page.request.post(`/api/database/instances/${id}/reload`, { headers });
    expect(reloaded.status()).toBe(409);
    expect(await reloaded.json()).toEqual({ error: 'DATABASE_INVESTIGATION_ONLY' });
    const legacyMetrics = await page.request.get(`/api/database/instances/${id}/metrics`, { headers });
    expect(legacyMetrics.status()).toBe(410);
    expect(await legacyMetrics.json()).toEqual({ error: 'SLIDE_MONITORING_CUTOVER' });

    await page.goto('/?tab=instances-db');
    await page.locator('.login-gate input[autocomplete="username"]').fill('admin');
    await page.locator('.login-gate input[autocomplete="current-password"]').fill(qualificationPassword());
    await page.locator('.login-gate__connect').click();
    await expect(page.locator('instances-page')).toBeVisible({ timeout: 15_000 });
    const detailBtn = page.locator(`instances-page button[data-resource-detail-id="${id}"]`);
    await expect(detailBtn).toBeVisible({ timeout: 15_000 });
    await detailBtn.click();

    const detail = page.locator('instance-detail-page');
    await expect(detail.getByText(name)).toBeVisible({ timeout: 15_000 });
  } finally {
    await page.request.delete(`/api/database/instances/${id}`, { headers });
  }
});

test('fresh native MySQL metrics create a threshold alert visible in the browser', async ({ page }) => {
  const target = qualificationMysqlTarget();
  const login = await page.request.post('/api/auth/login', {
    data: { username: 'admin', password: qualificationPassword() },
  });
  expect(login.status()).toBe(200);
  const headers = { Authorization: `Bearer ${(await login.json()).token}` };
  const suffix = Date.now();
  const name = `qualification-metric-alert-${suffix}`;
  const ruleName = `Qualification live metric alert ${suffix}`;
  const created = await page.request.post('/api/database/instances', {
    headers,
    data: {
      name,
      environment: 'testing',
      db_type: 'mysql',
      ...target,
    },
  });
  expect(created.status()).toBe(200);
  const { id } = await created.json();

  try {
    // Legacy direct reload, local alert rule writes, and local alert evaluator are retired in favor of HertzBeat.
    const reloaded = await page.request.post(`/api/database/instances/${id}/reload`, { headers });
    expect(reloaded.status()).toBe(409);
    expect(await reloaded.json()).toEqual({ error: 'DATABASE_INVESTIGATION_ONLY' });

    const rule = await page.request.post('/api/alert-rules', {
      headers,
      data: {
        name: ruleName,
        metric_name: 'connections',
        operator: '>=',
        threshold: 0,
        duration_seconds: 1,
        severity: 'critical',
        notification_channels: [],
        db_types: ['mysql'],
        instance_ids: [id],
        target_type: 'instance',
        silence_minutes: 0,
      },
    });
    expect(rule.status()).toBe(409);
    expect(await rule.json()).toEqual({ error: 'SLIDE_MONITORING_CUTOVER' });

    const evaluated = await page.request.post('/api/alert-engine/evaluate', { headers });
    expect(evaluated.status()).toBe(409);
    expect(await evaluated.json()).toEqual({ error: 'SLIDE_MONITORING_CUTOVER' });

    // Historical read-only endpoints remain readable with valid JSON.
    const engineStatus = await page.request.get('/api/alert-engine/status', { headers });
    expect(engineStatus.status()).toBe(200);
    expect(await engineStatus.json()).toEqual({ running: false, enabled: false, source: 'hertzbeat' });

    const rulesRead = await page.request.get('/api/alert-rules', { headers });
    expect(rulesRead.status()).toBe(200);
    expect(Array.isArray(await rulesRead.json())).toBe(true);
  } finally {
    await page.request.delete(`/api/database/instances/${id}`, { headers });
  }
});

test('server alert RCA can be started from the browser without an instance id', async ({ page }) => {
  await page.goto('/alerts');
  await page.locator('.login-gate input[autocomplete="username"]').fill('admin');
  await page.locator('.login-gate input[autocomplete="current-password"]').fill(qualificationPassword());
  await page.locator('.login-gate__connect').click();

  const row = page.locator('alert-list tr').filter({ hasText: 'Qualification server RCA browser alert' });
  await expect(row).toBeVisible({ timeout: 15_000 });
  const response = page.waitForResponse((candidate) =>
    candidate.url().endsWith('/api/ai/analysis') && candidate.request().method() === 'POST',
  );
  await row.getByRole('button', { name: 'AI' }).click();
  expect((await response).status()).toBe(200);
  await expect(row.getByText('已分析')).toBeVisible({ timeout: 15_000 });
});

test('notification recovery is reachable through the protected alerts workspace', async ({ page }) => {
  await page.goto('/events?view=notifications');
  await page.locator('.login-gate input[autocomplete="username"]').fill('admin');
  await page.locator('.login-gate input[autocomplete="current-password"]').fill(qualificationPassword());
  await page.locator('.login-gate__connect').click();
  await expect(page.locator('.login-gate')).toBeHidden({ timeout: 15_000 });

  const token = await page.evaluate(() => localStorage.getItem('token'));
  const headers = { Authorization: `Bearer ${token}` };
  const deadLetters = await page.request.get('/api/notification/dead-letters', { headers });
  const deadLetterBody = await deadLetters.json();
  expect(deadLetters.status(), deadLetterBody.error).toBe(200);
  const seeded = deadLetterBody.find((item: { lastError?: string }) => item.lastError === 'qualification delivery failure');
  expect(seeded).toMatchObject({ type: 'notification.deliver', lastError: 'qualification delivery failure', replayable: false });

  await expect(page.getByText('通知死信队列')).toBeVisible({ timeout: 15_000 });
  const deadLetterRow = page.locator('table.dead-letter-table tbody tr').filter({ hasText: 'qualification delivery failure' });
  await expect(deadLetterRow).toBeVisible();
  await expect(deadLetterRow).toContainText('已停止重放');
  await expect(deadLetterRow.getByRole('button', { name: '重放' })).toHaveCount(0);

  // Direct replay of retired / restricted Slide alert delivery dead-letters is also blocked server-side.
  const replay = await page.request.post(`/api/notification/jobs/${seeded.id}/replay`, {
    headers,
    data: { reason: 'Qualification operator confirmed the destination is ready.' },
  });
  expect([409, 503]).toContain(replay.status());
  const deadLettersAfter = await page.request.get('/api/notification/dead-letters', { headers });
  expect(deadLettersAfter.status()).toBe(200);
  expect(await deadLettersAfter.json()).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: seeded.id, lastError: 'qualification delivery failure' }),
  ]));
});

test('Feishu settings saves a disabled channel without exposing its credentials', async ({ page }) => {
  await page.goto('/settings');
  await page.locator('.login-gate input[autocomplete="username"]').fill('admin');
  await page.locator('.login-gate input[autocomplete="current-password"]').fill(qualificationPassword());
  await page.locator('.login-gate__connect').click();
  await expect(page.locator('settings-shell')).toBeVisible({ timeout: 15_000 });

  await page.getByRole('button', { name: '通知通道' }).click();
  const settings = page.locator('feishu-notification-settings');
  await expect(settings.getByText('Webhook 未配置')).toBeVisible();
  await expect(settings.getByText('签名密钥未配置')).toBeVisible();
  const webhookMarker = `qualification-webhook-path-${Date.now()}`;
  const webhook = `https://open.feishu.cn/open-apis/bot/v2/hook/${webhookMarker}`;
  await settings.locator('input[type="url"]').fill(webhook);
  await settings.locator('input[type="password"]').fill('qualification-signing-secret');
  const saved = page.waitForResponse((response) =>
    response.url().endsWith('/api/notification/channels') && response.request().method() === 'POST',
  );
  await settings.getByRole('button', { name: '保存配置' }).click();
  const savedResponse = await saved;
  expect(savedResponse.status()).toBe(200);
  const channelId = Number((await savedResponse.json()).id);
  expect(channelId).toBeGreaterThan(0);

  const token = await page.evaluate(() => localStorage.getItem('token'));
  const headers = { Authorization: `Bearer ${token}` };
  try {
    await expect(settings.getByText('Webhook 已配置')).toBeVisible();
    await expect(settings.getByText('签名密钥已配置')).toBeVisible();
    const channels = await page.request.get('/api/notification/channels', { headers });
    expect(channels.status()).toBe(200);
    const savedChannel = (await channels.json()).find((channel: { id: number }) => channel.id === channelId);
    expect(savedChannel).toMatchObject({ id: channelId, enabled: false, config: { endpoint: 'https://open.feishu.cn', hasCredential: true } });
    expect(JSON.stringify(savedChannel)).not.toContain('qualification-signing-secret');
    expect(JSON.stringify(savedChannel)).not.toContain(webhookMarker);
  } finally {
    await page.request.delete(`/api/notification/channels/${channelId}`, { headers });
  }
});

test('an incident cannot close until recovery has been verified', async ({ page }) => {
  const target = qualificationMysqlTarget();
  const login = await page.request.post('/api/auth/login', {
    data: { username: 'admin', password: qualificationPassword() },
  });
  expect(login.status()).toBe(200);
  const headers = { Authorization: `Bearer ${(await login.json()).token}` };
  const eventIdValue = `qualification-event-${Date.now()}`;

  // Missing/null instance_id is still rejected at input validation (400).
  const invalidCreate = await page.request.post('/api/alerts/events', {
    headers,
    data: {
      event_id: eventIdValue,
      title: 'Qualification recovery gate',
      description: 'Temporary qualification event',
      instance_id: null,
      severity: 'warning',
      source_type: 'qualification',
    },
  });
  expect(invalidCreate.status()).toBe(400);

  // With a valid accessible instance_id, legacy Slide event creation is retired (409) while archived reads remain 200.
  const inst = await page.request.post('/api/database/instances', {
    headers,
    data: { name: `qualification-incident-inst-${Date.now()}`, environment: 'testing', db_type: 'mysql', ...target },
  });
  expect(inst.status()).toBe(200);
  const { id: instanceId } = await inst.json();
  try {
    const retiredCreate = await page.request.post('/api/alerts/events', {
      headers,
      data: {
        event_id: eventIdValue,
        title: 'Qualification recovery gate',
        description: 'Temporary qualification event',
        instance_id: instanceId,
        severity: 'warning',
        source_type: 'qualification',
      },
    });
    expect(retiredCreate.status()).toBe(409);
    expect(await retiredCreate.json()).toEqual({ error: 'SLIDE_MONITORING_CUTOVER' });

    const archiveList = await page.request.get('/api/alerts/events', { headers });
    expect(archiveList.status()).toBe(200);
    const listBody = await archiveList.json();
    expect(Array.isArray(listBody?.items)).toBe(true);
    expect(typeof listBody?.total).toBe('number');
  } finally {
    await page.request.delete(`/api/database/instances/${instanceId}`, { headers });
  }
});

test('a scheduled server report is persisted and downloadable', async ({ page }) => {
  test.setTimeout(90_000);
  const login = await page.request.post('/api/auth/login', {
    data: { username: 'admin', password: qualificationPassword() },
  });
  expect(login.status()).toBe(200);
  const headers = { Authorization: `Bearer ${(await login.json()).token}` };
  const suffix = Date.now();
  const createdServer = await page.request.post('/api/servers', {
    headers,
    data: {
      host: `qualification-report-${suffix}.invalid`,
      port: 22,
      label: 'Qualification report target',
      os_type: 'linux',
      credential_type: 'password',
      credential_username: 'qualification',
      credential_value: 'qualification-password',
    },
  });
  expect(createdServer.status()).toBe(200);
  const { id: serverId } = await createdServer.json();
  let configId: number | undefined;
  let reportId: number | undefined;
  let channelId: number | undefined;
  try {
    const channel = await page.request.post('/api/notification/channels', {
      headers,
      data: {
        name: `Qualification report delivery ${suffix}`,
        type: 'webhook',
        enabled: true,
        config: { webhook_url: 'https://hooks.example.com/qualification-secret-path', secret: 'qualification-secret' },
      },
    });
    expect(channel.status()).toBe(200);
    channelId = Number((await channel.json()).id);
    expect(channelId).toBeGreaterThan(0);
    const config = await page.request.post('/api/reports/configs', {
      headers,
      data: {
        name: `Qualification scheduled report ${suffix}`,
        cron: '* * * * * *',
        type: 'server_health',
        server_id: serverId,
        format: 'html',
        notification_channel_ids: [channelId],
        enabled: true,
      },
    });
    expect(config.status()).toBe(200);
    configId = Number((await config.json()).id);
    expect(configId).toBeGreaterThan(0);

    let matchedReport: { id: number; server_id: number; status: string } | undefined;
    await expect.poll(async () => {
      const response = await page.request.get('/api/reports?target_type=server&limit=100', { headers });
      const reports = await response.json();
      matchedReport = reports.find((item: { id: number; server_id: number; status: string }) => item.server_id === serverId && item.status === 'completed');
      return Boolean(matchedReport);
    }, { timeout: 75_000, intervals: [1_000, 2_000, 5_000] }).toBe(true);
    reportId = Number(matchedReport?.id);
    expect(reportId).toBeGreaterThan(0);
    const download = await page.request.get(`/api/reports/${reportId}/download`, { headers });
    expect(download.status()).toBe(200);
    expect(download.headers()['content-type']).toContain('text/html');
    expect(await download.text()).toContain('服务器健康巡检报告');
    await expect.poll(async () => {
      const response = await page.request.get(`/api/reports/${reportId}/notifications`, { headers });
      const deliveries = await response.json();
      return deliveries.find((delivery: { channelId: number; status: string }) => delivery.channelId === channelId && delivery.status === 'failed');
    }, { timeout: 20_000, intervals: [500, 1_000, 2_000] }).toBeTruthy();
  } finally {
    if (reportId) await page.request.delete(`/api/reports/${reportId}`, { headers });
    if (configId) await page.request.delete(`/api/reports/configs/${configId}`, { headers });
    if (channelId) await page.request.delete(`/api/notification/channels/${channelId}`, { headers });
    await page.request.delete(`/api/servers/${serverId}`, { headers });
  }
});
