import { expect, test, type Locator, type Page } from '@playwright/test';

const weights = { availability: 0.35, performance: 0.35, capacity: 0.2, security: 0.1 };
const job = { id: 7, name: '巡检任务', task_type: 'agent', cron_expr: '0 0 * * *', enabled: false };
const approval = (status: string) => ({
  id: 5, kind: 'sql', instance_id: 7, sql_text: 'SELECT 1', risk_level: 'low',
  status, created_at: '2026-11-22T00:00:00.000Z',
});

async function mount(page: Page, tag: string, module: string) {
  await page.route('**/settings-read-states', route => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: `<!doctype html><html lang="zh-CN" data-theme-mode="light"><head><meta charset="utf-8">
      <style>main { margin: 24px; }</style></head><body><main><${tag}></${tag}></main>
      <script type="module">import '/src/app/styles.css'; import '/src/app/ui/views/${module}.ts';</script></body></html>`,
  }));
  await page.goto('/settings-read-states');
  return page.locator(tag);
}

async function expectSkeleton(skeleton: Locator) {
  await expect(skeleton).toBeVisible();
  await expect(skeleton).toHaveCSS('background-image', /linear-gradient/);
}

test.use({ viewport: { width: 1440, height: 900 } });

test('scoring retries missing, invalid and failed reads without exposing a fallback form', async ({ page }) => {
  let response = { json: null as unknown, status: 200 };
  let release!: () => void;
  const firstRead = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/scoring/config', async route => {
    expect(route.request().method()).toBe('GET');
    await firstRead;
    await route.fulfill(response);
  });
  const view = await mount(page, 'scoring-settings-page', 'scoring-settings');
  const save = view.getByRole('button', { name: '保存配置' });
  const alert = view.getByRole('alert');
  const retry = view.getByRole('button', { name: '重试', exact: true });
  await expectSkeleton(view.getByRole('status', { name: '正在加载评分权重' }));
  await expect(save).toHaveCount(0);
  release();
  await expect(alert).toContainText('未读取到评分权重配置');
  await expect(view.getByRole('slider')).toHaveCount(0);

  response = { json: { ...weights, security: '0.1' }, status: 200 };
  await retry.press('Enter');
  await expect(alert).toContainText('不完整或无效');
  await expect(save).toHaveCount(0);

  response = { json: { error: '读取暂不可用' }, status: 503 };
  await retry.click();
  await expect(alert).toContainText('读取暂不可用');
  await expect(save).toHaveCount(0);

  response = { json: weights, status: 200 };
  await retry.click();
  await expect(view.getByRole('slider', { name: '可用性' })).toHaveAttribute('aria-valuetext', '35%');
  await expect(save).toBeEnabled();
  await expect(alert).toHaveCount(0);
});

test('cron distinguishes an empty list from a filter with no matches and restores focus', async ({ page }) => {
  let response = { status: 503, json: {} as unknown };
  let release!: () => void;
  const firstRead = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/cron/jobs', async route => {
    expect(route.request().method()).toBe('GET');
    await firstRead;
    await route.fulfill(response);
  });
  const view = await mount(page, 'cron-jobs-settings', 'cron-jobs-settings');
  const empty = view.getByText('暂无定时任务', { exact: true });
  const alert = view.getByRole('alert');
  const retry = view.getByRole('button', { name: '重试', exact: true });
  await expectSkeleton(view.getByRole('status', { name: '正在加载定时任务' }));
  release();
  await expect(alert).toContainText('加载定时任务失败');
  await expect(empty).toHaveCount(0);

  response = { status: 200, json: [job] };
  await retry.press('Enter');
  await expect(view.getByText(job.name, { exact: true })).toBeVisible();
  await expect(alert).toHaveCount(0);

  const filter = view.getByRole('combobox', { name: '筛选模式' });
  for (const viewport of [{ width: 1366, height: 768 }, { width: 1920, height: 1080 }]) {
    await page.setViewportSize(viewport);
    await filter.selectOption('script');
    await expect(view.getByText('当前模式下没有匹配的定时任务', { exact: true })).toBeVisible();
    await expect(view.getByText('任务名称', { exact: true })).toHaveCount(0);
    await expect(empty).toHaveCount(0);
    const reset = view.getByRole('button', { name: '查看全部任务' });
    await expect(reset).toBeInViewport();
    await reset.press('Enter');
    await expect(filter).toBeFocused();
    await expect(filter).toHaveValue('all');
    await expect(view.getByText(job.name, { exact: true })).toBeVisible();
  }
  response = { status: 200, json: [] };
  await page.reload();
  await expect(empty).toBeVisible();
  await expect(view.getByRole('button', { name: '查看全部任务' })).toHaveCount(0);
});

test('approval retries the current tab and shows empty results only after a valid read', async ({ page }) => {
  let pending = { status: 503, json: {} as unknown };
  let processed = { status: 200, json: { items: [approval('approved')] } as unknown };
  let release!: () => void;
  const firstRead = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/approval/unified?status=*', async route => {
    expect(route.request().method()).toBe('GET');
    await firstRead;
    const status = new URL(route.request().url()).searchParams.get('status');
    await route.fulfill(status === 'pending' ? pending : processed);
  });
  const view = await mount(page, 'approval-dashboard', 'approval-dashboard');
  const pendingEmpty = view.getByText('暂无待审批请求', { exact: true });
  const alert = view.getByRole('alert');
  const retry = view.getByRole('button', { name: '重试', exact: true });
  await expectSkeleton(view.getByRole('status', { name: '正在加载待审批请求' }));
  release();
  await expect(alert).toContainText('审批表不可用');
  await expect(pendingEmpty).toHaveCount(0);

  pending = { status: 200, json: { items: [approval('pending')] } };
  await retry.press('Enter');
  await expect(view.getByText('SELECT 1', { exact: true })).toBeVisible();
  await expect(alert).toHaveCount(0);

  pending = { status: 200, json: { items: [] } };
  await view.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(pendingEmpty).toBeVisible();
  await view.getByRole('button', { name: '审批历史', exact: true }).click();
  await expect(view.getByRole('cell', { name: /^SELECT 1/ })).toBeVisible();
  await view.getByRole('searchbox', { name: '查找摘要或目标' }).fill('无匹配');
  await expect(view.getByText('没有符合条件的审批记录', { exact: true })).toBeVisible();

  processed = { status: 200, json: {} };
  await view.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(alert).toContainText('审批列表加载失败');
  await expect(view.getByText('没有符合条件的审批记录', { exact: true })).toHaveCount(0);
  await expect(view.getByText('暂无已审批记录', { exact: true })).toHaveCount(0);

  processed = { status: 200, json: { items: [] } };
  await retry.click();
  await expect(view.getByText('暂无已审批记录', { exact: true })).toBeVisible();
  await expect(alert).toHaveCount(0);
  await expect(view.getByRole('searchbox', { name: '查找摘要或目标' })).toHaveValue('无匹配');
});

const retryPages = [
  { path: '/cron-jobs', tag: 'cron-jobs-settings', api: '/api/cron/jobs', region: '定时任务结果',
    json: [job], successText: job.name },
  { path: '/scoring-settings', tag: 'scoring-settings-page', api: '/api/scoring/config', region: '评分权重结果',
    json: weights, successText: '保存配置' },
  { path: '/approval', tag: 'approval-dashboard', api: '/api/approval/unified', region: '待审批结果',
    json: { items: [] }, successText: '暂无待审批请求' },
  { path: '/approval', tag: 'approval-dashboard', api: '/api/approval/unified', region: '审批历史结果',
    history: true, json: { items: [] }, successText: '暂无已审批记录' },
];

for (const routeCase of retryPages) {
  test(`keyboard retry manages focus in ${routeCase.region}`, async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('token', 'controlled-read-states');
      localStorage.setItem('slide.control.session_token.v1', 'controlled-read-states');
      localStorage.setItem('slide.control.settings.v1:default', JSON.stringify({ locale: 'zh-CN', themeMode: 'light' }));
    });
    await page.routeWebSocket('**/agent-ws', socket => socket.onMessage(message => {
      if (JSON.parse(String(message)).type === 'auth') socket.send(JSON.stringify({ type: 'auth_ok' }));
    }));
    await page.route('**/__slide/control-ui-config.json', route => route.fulfill({ json: {} }));
    await page.route(url => url.pathname.startsWith('/api/'), route => route.fulfill({ json: {} }));
    await page.route('**/api/auth/permissions', route => route.fulfill({ json: ['*'] }));
    await page.route('**/api/user/preferences', route => route.fulfill({ json: { preferences: {} } }));

    const failed = { status: 503, json: { error: '读取暂不可用' } };
    let response: Promise<{ status: number; json: unknown }> = Promise.resolve(failed);
    await page.route(url => url.pathname === routeCase.api, async route => {
      expect(route.request().method()).toBe('GET');
      await route.fulfill(await response);
    });

    const view = page.locator(routeCase.tag);
    const region = view.getByRole('region', { name: routeCase.region, exact: true });
    const retry = view.getByRole('button', { name: '重试', exact: true });
    const success = view.getByText(routeCase.successText, { exact: true });
    const successFocus = routeCase.path === '/cron-jobs' ? region.getByRole('combobox', { name: '筛选模式' })
      : routeCase.path === '/scoring-settings' ? region.getByRole('slider', { name: '可用性' }) : region;

    async function openFailure() {
      response = Promise.resolve(failed);
      await page.goto(routeCase.path);
      if (routeCase.history) await view.getByRole('button', { name: '审批历史', exact: true }).click();
      await expect(retry).toBeVisible();
    }

    async function runRetry(succeeds: boolean, moveFocus = false) {
      const pending = Promise.withResolvers<{ status: number; json: unknown }>();
      response = pending.promise;
      const result = succeeds ? { status: 200, json: routeCase.json } : failed;
      try {
        await retry.press('Enter');
        await expect(retry).toHaveCount(0);
        await expect(region).toBeFocused();
        await expect(region).toHaveAttribute('aria-busy', 'true');
        await expect(region).toBeInViewport();
        await expect.poll(() => region.evaluate(el => el.matches(':focus-visible'))).toBe(true);

        if (moveFocus) {
          await page.keyboard.press('Shift+Tab');
          await expect(region).not.toBeFocused();
          const moved = await page.evaluateHandle(() => {
            let active = document.activeElement;
            while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
            if (!active || active === document.body) throw new Error('The keyboard did not reach another control');
            return active;
          });
          try {
            pending.resolve(result);
            await expect(succeeds ? success : retry).toBeVisible();
            await expect(region).toHaveAttribute('aria-busy', 'false');
            expect(await moved.evaluate(element => element.matches(':focus'))).toBe(true);
          } finally {
            await moved.dispose();
          }
        } else {
          pending.resolve(result);
          await expect(succeeds ? success : retry).toBeVisible();
          await expect(succeeds ? successFocus : retry).toBeFocused();
        }
      } finally {
        pending.resolve(result);
      }
    }

    await openFailure();
    await runRetry(false);
    await runRetry(false, true);
    await runRetry(true);
    if (routeCase.history) {
      await page.keyboard.press('Tab');
      await expect(view.getByRole('searchbox', { name: '查找摘要或目标' })).toBeFocused();
    }
    await openFailure();
    await runRetry(true, true);
  });
}

const sampleHertzBeatConfig = {
  enabled: true,
  sourceId: 'hertzbeat-local',
  apiOrigin: 'http://127.0.0.1:1157',
  uiOrigin: 'http://localhost:1157',
  authMode: 'password',
  username: 'admin',
  hasPassword: true,
  hasToken: false,
  passwordUnusable: false,
  tokenUnusable: false,
  allowedMonitorHosts: [],
  hasHistoricalEvents: false,
};

const envAlertBinding = {
  ruleId: 10,
  monitorId: 101,
  metricId: 'mysql.availability',
  verifiedFromMs: 1_700_000_000_000,
};

async function setupHertzBeatShellRoutes(page: Page, permissions: string[]) {
  await page.addInitScript((perms) => {
    localStorage.setItem('token', 'controlled-hertzbeat-bindings');
    localStorage.setItem('slide.control.session_token.v1', 'controlled-hertzbeat-bindings');
    localStorage.setItem('slide.control.settings.v1:default', JSON.stringify({ locale: 'zh-CN', themeMode: 'light' }));
    localStorage.setItem('slide.i18n.locale', 'zh-CN');
    localStorage.setItem('permissions', JSON.stringify(perms));
  }, permissions);
  await page.routeWebSocket('**/agent-ws', socket => socket.onMessage(message => {
    if (JSON.parse(String(message)).type === 'auth') socket.send(JSON.stringify({ type: 'auth_ok' }));
  }));
  await page.route('**/__slide/control-ui-config.json', route => route.fulfill({ json: {} }));
  await page.route(url => url.pathname.startsWith('/api/'), route => route.fulfill({ json: {} }));
  await page.route('**/api/auth/permissions', route => route.fulfill({ json: permissions }));
  await page.route('**/api/user/preferences', route => route.fulfill({ json: { preferences: {} } }));
  await page.route('**/api/monitoring/hertzbeat/config', route => route.fulfill({ json: sampleHertzBeatConfig }));
}

test('hertzbeat alert rule bindings honors read failure states, keyboard retry, and config:view read-only boundary', async ({ page }) => {
  await setupHertzBeatShellRoutes(page, ['config:view']);
  let resourceReads = 0;
  for (const path of ['**/api/database/instances', '**/api/servers', '**/api/network-devices']) {
    await page.route(path, async route => {
      resourceReads += 1;
      await route.fulfill({ status: 403, json: { error: 'FORBIDDEN' } });
    });
  }

  let release!: () => void;
  const firstRead = new Promise<void>(resolve => { release = resolve; });
  let bindingResponse: { status: number; json: unknown } = {
    status: 503,
    json: { error: 'HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE' },
  };
  await page.route('**/api/monitoring/hertzbeat/alert-rule-bindings', async route => {
    expect(route.request().method()).toBe('GET');
    await firstRead;
    await route.fulfill(bindingResponse);
  });

  await page.goto('/settings/monitoring/hertzbeat');
  const bindings = page.locator('hertzbeat-alert-rule-bindings');
  await expectSkeleton(bindings.getByRole('status', { name: '正在加载告警规则绑定' }));
  await expect(bindings.locator('app-empty-state')).toHaveCount(0);

  release();
  await expect(bindings.getByRole('alert')).toContainText('无法访问告警规则绑定存储');
  await expect(bindings.locator('app-empty-state')).toHaveCount(0);
  await expect(bindings.getByRole('button', { name: /保存/ })).toHaveCount(0);

  bindingResponse = {
    status: 200,
    json: { items: [envAlertBinding], source: 'env', hasDbOverride: false },
  };
  const retry = bindings.getByRole('button', { name: '重试', exact: true });
  await retry.focus();
  await page.keyboard.press('Enter');

  await expect(bindings.locator('app-badge', { hasText: '环境变量回退' })).toBeVisible();
  await expect(bindings.getByText('mysql.availability', { exact: true })).toBeVisible();
  await expect(bindings.getByRole('button', { name: /新增绑定/ })).toHaveCount(0);
  await expect(bindings.getByRole('button', { name: /保存/ })).toHaveCount(0);
  await expect(bindings.getByRole('button', { name: '恢复环境变量回退', exact: true })).toHaveCount(0);
  expect(resourceReads).toBe(0);
});

test('hertzbeat alert rule bindings desktop workflow, empty override, reset confirm and focus restoration across desktop sizes', async ({ page }, info) => {
  await setupHertzBeatShellRoutes(page, ['*']);
  await page.route('**/api/database/instances', route => route.fulfill({
    json: [
      { id: 1, name: 'prod-mysql', host: '10.0.0.1', port: 3306, hertzbeat: { monitorId: 101, app: 'mysql', syncStatus: 'synced' } },
    ],
  }));
  await page.route('**/api/servers', route => route.fulfill({
    json: [
      { id: 2, label: 'app-node-1', host: '10.0.0.2', port: 22, hertzbeat: { monitorId: 102, app: 'ubuntu', syncStatus: 'synced' } },
    ],
  }));
  await page.route('**/api/network-devices', route => route.fulfill({ json: [] }));

  let state: { items: Array<typeof envAlertBinding>; source: 'db' | 'env' | 'none'; hasDbOverride: boolean } = {
    items: [envAlertBinding],
    source: 'env',
    hasDbOverride: false,
  };
  let failNextPut = true;
  let deleteCalls = 0;
  const putPayloads: unknown[] = [];

  await page.route('**/api/monitoring/hertzbeat/alert-rule-bindings', async route => {
    const method = route.request().method();
    if (method === 'GET') {
      await route.fulfill({ json: state });
      return;
    }
    if (method === 'PUT') {
      const payload = route.request().postDataJSON();
      putPayloads.push(payload);
      if (failNextPut) {
        failNextPut = false;
        await route.fulfill({ status: 400, json: { error: 'HERTZBEAT_ALERT_RULE_METRIC_INVALID' } });
        return;
      }
      state = { items: payload.items, source: 'db', hasDbOverride: true };
      await route.fulfill({ json: state });
      return;
    }
    if (method === 'DELETE') {
      deleteCalls += 1;
      state = { items: [envAlertBinding], source: 'env', hasDbOverride: false };
      await route.fulfill({ json: state });
      return;
    }
    await route.fallback();
  });

  await page.goto('/settings/monitoring/hertzbeat');
  const bindings = page.locator('hertzbeat-alert-rule-bindings');
  await expect(bindings.locator('app-badge', { hasText: '环境变量回退' })).toBeVisible();
  await expect(bindings.getByText(/prod-mysql/)).toBeVisible();

  // Check responsive layout, no horizontal page overflow, and primary actions reachable on all 3 target desktop sizes
  for (const [width, height] of [[1440, 900], [1366, 768], [1920, 1080]] as const) {
    await page.setViewportSize({ width, height });
    const addBtn = bindings.getByRole('button', { name: /新增绑定/ });
    const saveBtn = bindings.getByRole('button', { name: /保存为数据库覆盖/ });
    await addBtn.scrollIntoViewIfNeeded();
    await expect(addBtn).toBeInViewport();
    await saveBtn.scrollIntoViewIfNeeded();
    await expect(saveBtn).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`hertzbeat-bindings-${width}x${height}.png`) });
  }

  await page.setViewportSize({ width: 1366, height: 768 });

  // Keyboard open dialog -> Escape closes & restores focus to trigger button
  const addBtn = bindings.getByRole('button', { name: /新增绑定/ });
  await addBtn.scrollIntoViewIfNeeded();
  await addBtn.focus();
  await page.keyboard.press('Enter');
  const editorDialog = bindings.getByRole('dialog', { name: '新增告警规则绑定', exact: true });
  await expect(editorDialog).toBeVisible();
  await expect(bindings.getByRole('textbox', { name: '告警规则 ID', exact: true })).toBeFocused();
  // Ensure dialog stays fully inside 1366x768 viewport without clipping
  const dialogBox = await editorDialog.locator('.dialog').boundingBox();
  expect(dialogBox).not.toBeNull();
  expect(dialogBox!.y).toBeGreaterThanOrEqual(0);
  expect(dialogBox!.x).toBeGreaterThanOrEqual(0);
  expect(dialogBox!.y + dialogBox!.height).toBeLessThanOrEqual(768);
  expect(dialogBox!.x + dialogBox!.width).toBeLessThanOrEqual(1366);
  await page.screenshot({ path: info.outputPath('hertzbeat-bindings-dialog-1366x768.png') });

  await page.keyboard.press('Escape');
  await expect(editorDialog).toBeHidden();
  await expect(addBtn).toBeFocused();

  // Re-open, select managed monitor hint -> auto fills ubuntu.availability, test duplicate rejection, then add
  await page.keyboard.press('Enter');
  await expect(editorDialog).toBeVisible();
  await bindings.getByRole('combobox', { name: '快捷选择监控任务', exact: true }).selectOption('102');
  await expect(bindings.getByRole('textbox', { name: '监控任务 ID', exact: true })).toHaveValue('102');
  await expect(bindings.getByRole('textbox', { name: '指标 ID', exact: true })).toHaveValue('ubuntu.availability');

  // Duplicate check against (10, 101)
  await bindings.getByRole('textbox', { name: '告警规则 ID', exact: true }).fill('10');
  await bindings.getByRole('textbox', { name: '监控任务 ID', exact: true }).fill('101');
  await bindings.getByRole('button', { name: '添加到列表', exact: true }).click();
  await expect(bindings.getByRole('alert')).toContainText('已存在相同的绑定组合');

  // Fix to valid (20, 102)
  await bindings.getByRole('textbox', { name: '告警规则 ID', exact: true }).fill('20');
  await bindings.getByRole('textbox', { name: '监控任务 ID', exact: true }).fill('102');
  await bindings.getByRole('button', { name: '填入当前时间', exact: true }).click();
  await bindings.getByRole('button', { name: '添加到列表', exact: true }).click();
  await expect(editorDialog).toBeHidden();
  await expect(bindings.locator('tbody tr')).toHaveCount(2);

  // First PUT returns 400 HERTZBEAT_ALERT_RULE_METRIC_INVALID -> mapped error shown, draft intact
  const saveBtn = bindings.getByRole('button', { name: /保存为数据库覆盖/ });
  await saveBtn.click();
  await expect(bindings.getByRole('alert')).toContainText('指标 ID 不适用于对应监控任务的应用类型');
  await expect(bindings.locator('tbody tr')).toHaveCount(2);

  // Second PUT succeeds -> switches to DB override
  await saveBtn.click();
  await expect(bindings.locator('app-badge', { hasText: '数据库覆盖' })).toBeVisible();
  await expect(bindings.getByRole('button', { name: '恢复环境变量回退', exact: true })).toBeEnabled();

  // Clear list and save explicit empty-array override {"items":[]}
  await bindings.getByRole('button', { name: '清空列表', exact: true }).click();
  const saveEmptyBtn = bindings.getByRole('button', { name: /保存空列表覆盖/ });
  await saveEmptyBtn.click();
  expect(putPayloads.at(-1)).toEqual({ items: [] });
  await expect(bindings.locator('app-badge', { hasText: '空列表覆盖' })).toBeVisible();
  await expect(bindings.getByText('已配置数据库空列表覆盖', { exact: true })).toBeVisible();

  // Keyboard open reset confirm -> cancel via Escape restores focus and skips DELETE
  const resetBtn = bindings.getByRole('button', { name: '恢复环境变量回退', exact: true });
  await resetBtn.focus();
  await page.keyboard.press('Enter');
  const resetDialog = bindings.getByRole('dialog', { name: '确认恢复环境变量回退', exact: true });
  await expect(resetDialog).toBeVisible();
  await expect(bindings.getByRole('button', { name: '取消', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(resetDialog).toBeHidden();
  await expect(resetBtn).toBeFocused();
  expect(deleteCalls).toBe(0);

  // Confirm reset -> executes DELETE and restores env fallback
  await page.keyboard.press('Enter');
  await expect(resetDialog).toBeVisible();
  await bindings.getByRole('button', { name: '确认恢复', exact: true }).click();
  await expect(resetDialog).toBeHidden();
  expect(deleteCalls).toBe(1);
  await expect(bindings.locator('app-badge', { hasText: '环境变量回退' })).toBeVisible();
  await expect(bindings.locator('tbody tr')).toHaveCount(1);
  await expect(resetBtn).toBeDisabled();
});
