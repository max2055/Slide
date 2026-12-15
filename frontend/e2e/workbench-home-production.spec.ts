import { expect, test, type Page } from '@playwright/test';

const STANDARD_OPS_PERMISSIONS = [
  'chat:view',
  'alert:view',
  'instance:query',
  'index:view',
  'instance:view',
  'view_dashboard',
];

const INV_DB_ID = '11111111-1111-4111-8111-111111111142';
const INV_NO_RESULT_ID = '22222222-2222-4222-8222-222222222299';

async function setupProductionWorkbenchFixture(page: Page, permissions: string[] = STANDARD_OPS_PERMISSIONS) {
  const now = Date.now();
  const isoNow = new Date(now).toISOString();
  const futureIso = new Date(now + 3_600_000).toISOString();
  const apiErrors: Array<{ url: string; status: number }> = [];
  const legacyCalls: string[] = [];
  const indexCalls: string[] = [];
  const patchCalls: Array<{ path: string; body: unknown }> = [];
  let noResultLifecycle: 'open' | 'closed' = 'open';
  let noResultVersion = 2;

  const dbInvestigation = () => ({
    id: INV_DB_ID,
    sessionId: 'sess-db-42',
    title: 'MySQL 主库锁等待飙升',
    goal: '定位 orders 库锁等待根因并确认恢复',
    profileId: 'ops',
    version: 4,
    lifecycle: 'open',
    problemStatus: 'unconfirmed',
    activeRequestId: null,
    resources: [{ type: 'instance', id: 7, role: 'primary' }],
    owner: { kind: 'user', id: 10 },
    canOperate: true,
    derivedRunState: 'completed',
    createdAt: '2026-12-15T09:00:00.000Z',
    updatedAt: isoNow,
    hertzBeatSource: {
      kind: 'alert',
      eventId: 42,
      capturedAt: now - 120_000,
      returnTo: '/events?view=active&hertzbeat=alert:42',
      members: [{
        eventId: 42,
        historical: {
          metricId: 'mysql.innodb.lock_wait_time',
          startMs: now - 300_000,
          endMs: now - 120_000,
          status: 'available',
          series: [{ points: [[now - 240_000, 12], [now - 180_000, 35]] }],
        },
      }],
    },
  });

  const noResultInvestigation = () => ({
    id: INV_NO_RESULT_ID,
    sessionId: 'sess-empty-99',
    title: '临时排查草稿（尚未执行分析）',
    goal: '手工核对临时告警',
    profileId: 'ops',
    version: noResultVersion,
    lifecycle: noResultLifecycle,
    problemStatus: 'unconfirmed',
    activeRequestId: null,
    resources: [{ type: 'instance', id: 7, role: 'primary' }],
    owner: { kind: 'user', id: 10 },
    canOperate: true,
    derivedRunState: null,
    createdAt: '2026-12-15T09:30:00.000Z',
    updatedAt: isoNow,
  });

  const dbResult = {
    id: 'res-db-1',
    version: 1,
    requestId: 'req-db-1',
    runId: 'run-db-1',
    result: {
      schemaVersion: 2,
      subject: { kind: 'resource', resource: { type: 'instance', id: 7 } },
      summary: 'orders 库存在长事务持有行锁导致后续写入阻塞。',
      facts: [{ statement: 'INNODB_TRX 显示事务 8841 持锁超过 45 秒', evidenceIds: ['ev-orig-1'] }],
      claims: [{ statement: '长事务未提交引起锁等待链', kind: 'inference', supportingEvidenceIds: ['ev-orig-1'], contradictingEvidenceIds: [] }],
      hypotheses: [],
      unresolvedQuestions: [],
      recommendations: [{ action: '前往 SQL 工作台核对阻塞会话并执行受控处置', priority: 'high' }],
      problemStatus: 'unconfirmed',
      rootCauseVerification: { status: 'unverified' },
      execution: { state: 'completed', stopReason: 'completed', reasonCode: 'RUNTIME_RESPONSE_READY', source: 'runtime' },
      provenance: { modelVersion: 'deepseek-chat', promptVersion: 'ops@1', toolVersions: {}, usageStatus: 'available' },
      createdAt: '2026-12-15T09:05:00.000Z',
    },
  };

  await page.addInitScript((perms) => {
    localStorage.setItem('token', 'prod-ops-fixture-token');
    localStorage.setItem('refreshToken', 'prod-ops-fixture-refresh');
    localStorage.setItem('user', JSON.stringify({ id: 10, username: 'ops-oncall' }));
    localStorage.setItem('permissions', JSON.stringify(perms));
    localStorage.setItem('slide.i18n.locale', 'zh-CN');
    localStorage.setItem('slide.control.session_token.v1', 'prod-ops-fixture-token');
    localStorage.setItem('slide.control.settings.v1:default', JSON.stringify({ locale: 'zh-CN' }));
  }, permissions);

  await page.route('**/__slide/control-ui-config.json', route => route.fulfill({ json: {} }));
  await page.routeWebSocket('**/agent-ws', socket => socket.onMessage(message => {
    const parsed = JSON.parse(String(message));
    if (parsed.type === 'auth') {
      socket.send(JSON.stringify({ type: 'auth_ok' }));
    } else if (parsed.type === 'investigation.watch') {
      const isDb = parsed.id === INV_DB_ID;
      socket.send(JSON.stringify({
        type: 'investigation.snapshot',
        investigationId: parsed.id,
        watermark: 1,
        documents: [],
        metadata: {
          version: isDb ? 4 : noResultVersion,
          lifecycle: isDb ? 'open' : noResultLifecycle,
          problemStatus: 'unconfirmed',
        },
        runs: [],
        projection: { runs: {}, documents: [] },
        evidenceIds: isDb ? ['ev-orig-1', 'ev-retest-99'] : [],
        truncated: false,
        nextBefore: null,
      }));
    }
  }));

  page.on('response', response => {
    const url = response.url();
    if (url.includes('/api/') && response.status() >= 400) {
      apiErrors.push({ url, status: response.status() });
    }
  });

  await page.route('**/api/**', async route => {
    const reqUrl = new URL(route.request().url());
    const path = reqUrl.pathname;
    const method = route.request().method();
    if (!path.startsWith('/api/')) return route.fallback();

    if (path.startsWith('/api/alerts/events') || path.startsWith('/api/metrics/template-events')) {
      legacyCalls.push(path);
      return route.fulfill({ status: 404, json: { error: 'RETIRED_ENDPOINT' } });
    }
    if (path.startsWith('/api/indexes')) {
      indexCalls.push(`${method} ${path}`);
      if (path.endsWith('/redundancy')) return route.fulfill({ json: { groups: [] } });
      if (path.endsWith('/unused')) return route.fulfill({ json: { indexes: [] } });
      return route.fulfill({ json: { indexes: [], lastCollectedAt: isoNow } });
    }

    if (path === '/api/auth/permissions') return route.fulfill({ json: permissions });
    if (path === '/api/version') return route.fulfill({ json: { version: 'prod-fixture' } });
    if (path === '/api/user/preferences') return route.fulfill({ json: { preferences: { locale: 'zh-CN' } } });
    if (path === '/api/branding/config') return route.fulfill({ json: {} });

    if (path === '/api/operations/workspace-attention') {
      return route.fulfill({
        json: {
          items: [{
            investigationId: INV_DB_ID,
            investigationVersion: 4,
            scopeVersion: 'scope-1',
            resultId: 'res-db-1',
            resultVersion: 1,
            title: 'MySQL 主库锁等待飙升',
            updatedAt: isoNow,
            kind: 'continue',
            planId: null,
            planVersion: null,
            planHash: null,
            approvalId: null,
            executionId: null,
          }],
          unavailable: false,
          nextCursor: null,
        },
      });
    }

    if (path === '/api/monitoring/hertzbeat/events') {
      return route.fulfill({
        json: {
          enabled: true,
          upstreamStatus: 'fresh',
          lastSuccessAt: now,
          total: 1,
          nextOffset: null,
          items: [{
            id: 42,
            kind: 'alert',
            status: 'firing',
            severity: 'critical',
            title: 'MySQL 主库锁等待飙升',
            resource: { type: 'instance', id: 7 },
            startedAt: now - 300_000,
            endedAt: null,
            lastSeenAt: now,
          }],
        },
      });
    }

    if (path === '/api/monitoring/hertzbeat/events/alert/42/investigation' && method === 'POST') {
      return route.fulfill({ status: 202, json: { investigationId: INV_DB_ID } });
    }

    if (path === '/api/investigations') {
      const resourceParam = reqUrl.searchParams.get('resource');
      const all = [dbInvestigation(), noResultInvestigation()];
      const filtered = resourceParam === 'instance:7'
        ? all.filter(item => item.lifecycle === 'open')
        : all;
      return route.fulfill({ json: { items: filtered, authorizedCounts: { total: filtered.length }, nextCursor: null } });
    }

    if (path === `/api/investigations/${INV_DB_ID}`) {
      return route.fulfill({ json: dbInvestigation() });
    }
    if (path === `/api/investigations/${INV_NO_RESULT_ID}`) {
      if (method === 'PATCH') {
        const body = route.request().postDataJSON();
        patchCalls.push({ path, body });
        noResultLifecycle = 'closed';
        noResultVersion += 1;
        return route.fulfill({ json: noResultInvestigation() });
      }
      return route.fulfill({ json: noResultInvestigation() });
    }
    if (path === `/api/investigations/${INV_DB_ID}/results`) {
      return route.fulfill({ json: { items: [dbResult], nextBefore: null } });
    }
    if (path === `/api/investigations/${INV_NO_RESULT_ID}/results`) {
      return route.fulfill({ json: { items: [], nextBefore: null } });
    }
    const evidenceById: Record<string, unknown> = {
      'ev-orig-1': {
        id: 'ev-orig-1', investigationId: INV_DB_ID, requestId: 'req-db-1', runId: 'run-db-1',
        source: 'tool:mysql_innodb', summary: '长事务 8841 持锁', resources: [{ type: 'instance', id: 7 }],
        observedFrom: '2026-12-15T09:00:00.000Z', observedTo: '2026-12-15T09:05:00.000Z',
        collectedAt: '2026-12-15T09:05:00.000Z', contentHash: 'a'.repeat(64), expiresAt: futureIso, status: 'available',
      },
      'ev-retest-99': {
        id: 'ev-retest-99', investigationId: INV_DB_ID, requestId: 'req-retest-1', runId: 'run-retest-1',
        source: 'retest', summary: '处置后锁等待恢复为 0', resources: [{ type: 'instance', id: 7 }],
        observedFrom: '2026-12-15T09:20:00.000Z', observedTo: '2026-12-15T09:25:00.000Z',
        collectedAt: '2026-12-15T09:25:05.000Z', contentHash: 'b'.repeat(64), expiresAt: futureIso, status: 'available',
      },
    };
    if (path.startsWith(`/api/investigations/${INV_DB_ID}/evidence/`)) {
      const eid = path.split('/').pop() ?? '';
      return route.fulfill({ json: evidenceById[eid] ?? evidenceById['ev-orig-1'] });
    }
    if (path === `/api/investigations/${INV_DB_ID}/evidence`) {
      return route.fulfill({
        json: {
          items: Object.values(evidenceById),
          nextBefore: null,
        },
      });
    }
    if (path.endsWith('/facts')) {
      return route.fulfill({ json: { documents: [], nextBefore: null } });
    }
    if (path.endsWith('/evidence') || path.endsWith('/history') || path.endsWith('/feedback')) {
      return route.fulfill({ json: { items: [], nextBefore: null } });
    }
    if (path === `/api/investigations/${INV_DB_ID}/workflow`) {
      return route.fulfill({
        json: {
          investigationId: INV_DB_ID,
          version: 4,
          scopeVersion: 'scope-1',
          resources: [{ type: 'instance', id: 7, role: 'primary' }],
          suggestions: [],
          partial: false,
          disposalCandidates: [],
          receipts: [{
            id: 'rcpt-rec-99',
            kind: 'retest',
            version: 4,
            scopeVersion: 'scope-1',
            conclusion: 'recovered',
            from: '2026-12-15T09:20:00.000Z',
            to: '2026-12-15T09:25:00.000Z',
            createdAt: '2026-12-15T09:25:10.000Z',
            observations: [{ time: now - 60_000, value: 0 }],
            disposalOperationId: 'op-sql-700',
            evidenceId: 'ev-retest-99',
          }],
          nextBefore: null,
        },
      });
    }
    if (path.endsWith('/workflow')) {
      return route.fulfill({ json: { investigationId: INV_NO_RESULT_ID, version: noResultVersion, scopeVersion: 's', resources: [], suggestions: [], partial: false, receipts: [], nextBefore: null } });
    }
    if (path === '/api/resources') {
      return route.fulfill({
        json: {
          items: [{ resource: { type: 'instance', id: 7 }, label: 'mysql-prod-1', status: 'online', attributes: { dbType: 'mysql' } }],
        },
      });
    }
    if (path === '/api/database/instances') {
      return route.fulfill({
        json: [
          { id: 7, name: 'mysql-prod-1', db_type: 'mysql', host: '10.0.0.7', port: 3306, database_name: 'orders', status: 'online' },
        ],
      });
    }
    if (path === '/api/database/instances/7/databases') {
      return route.fulfill({ json: ['orders'] });
    }
    if (path === '/api/database/instances/7/schema-objects') {
      return route.fulfill({ json: [] });
    }
    if (path === '/api/database/instances/7/query-history') {
      return route.fulfill({ json: { items: [], total: 0 } });
    }
    if (path === '/api/resources/overview') {
      return route.fulfill({
        json: {
          collectedAt: isoNow,
          dataQuality: 'complete',
          truncated: false,
          items: [{
            resource: { type: 'instance', id: 7 },
            label: 'mysql-prod-1',
            status: 'online',
            quality: 'good',
            freshness: 'fresh',
            observedAt: isoNow,
            unresolvedAlerts: 0,
            alertIds: [],
            impactScope: [],
            relationCount: 0,
            gaps: [],
            attributes: { dbType: 'mysql', host: '10.0.0.7' },
            monitoring: { task: 'up', sample: 'fresh', sampleAt: now, alertCount: 0, alertSeverity: null, alertId: null },
          }],
        },
      });
    }
    return route.fulfill({ json: {} });
  });

  return {
    apiErrors,
    legacyCalls,
    indexCalls,
    patchCalls,
  };
}

for (const [width, height] of [[1366, 768], [1440, 900], [1920, 1080]]) {
  test(`production /workbench On-Duty Home at ${width}×${height} has zero 404/409 and clean light layout (#1161)`, async ({ page }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    const tracker = await setupProductionWorkbenchFixture(page);

    await page.setViewportSize({ width, height });
    await page.goto('/workbench');

    await expect(page.getByRole('heading', { name: '运维工作台', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '新建调查', exact: true })).toBeVisible();
    await expect(page.locator('investigation-attention')).toBeVisible();
    await expect(page.locator('details investigation-attention')).toHaveCount(0);
    await expect(page.locator('workbench-active-alerts')).toContainText('MySQL 主库锁等待飙升');
    await expect(page.locator('workbench-event-queue')).toHaveCount(0);

    // Zero horizontal overflow, zero legacy calls, zero HTTP 4xx/5xx, zero page errors
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(tracker.legacyCalls).toEqual([]);
    expect(tracker.apiErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });
}

test('standard ops end-to-end loop: /workbench -> DB investigation -> SQL Workbench -> Tab-2 one-click recovery close & no-result top-bar close (#1161)', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  const tracker = await setupProductionWorkbenchFixture(page);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/workbench');

  // 1. Launch investigation from live HertzBeat alert on /workbench home
  const alerts = page.locator('workbench-active-alerts');
  await expect(alerts).toContainText('MySQL 主库锁等待飙升');
  await alerts.getByRole('button', { name: '发起调查', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`investigation=${INV_DB_ID}`));
  await expect(page.getByRole('heading', { name: 'MySQL 主库锁等待飙升' })).toBeVisible();

  // 2. Unified HertzBeat source event in header + NO retired action-plan CTAs + DB -> SQL Workbench CTA
  await expect(page.locator('.inv-meta')).toContainText('告警 #42');
  await expect(page.getByText('创建行动计划')).toHaveCount(0);
  await expect(page.getByText('整理行动计划')).toHaveCount(0);
  const sqlLink = page.locator('.inv-hero-actions a[href^="/sql-console?"]').first();
  await expect(sqlLink).toContainText('前往 SQL 工作台处置');
  await sqlLink.click();

  // 3. SQL Workbench shows return banner, active investigations, and on-demand index diagnostics without auto-polling
  await expect(page).toHaveURL(/\/sql-console\?instanceId=7&returnTo=/);
  const sqlConsole = page.locator('sql-console-page');
  await expect(sqlConsole.getByRole('link', { name: /返回调查继续复测与关单/ })).toBeVisible();
  await expect(sqlConsole).toContainText('MySQL 主库锁等待飙升');
  expect(tracker.indexCalls).toEqual([]);

  await sqlConsole.getByRole('button', { name: '索引诊断' }).click();
  await expect(sqlConsole.getByRole('dialog', { name: /索引按需诊断/ })).toBeVisible();
  await page.keyboard.press('Escape');

  // Return to investigation from SQL Workbench banner
  await sqlConsole.getByRole('link', { name: /返回调查继续复测与关单/ }).click();
  await expect(page).toHaveURL(new RegExp(`investigation=${INV_DB_ID}`));

  // 4. Tab 2 recovered retest -> one-click prefill into Tab 3 recovery close
  await page.getByRole('tab', { name: '行动计划与验证' }).click();
  const workflow = page.locator('investigation-workflow');
  await workflow.getByRole('button', { name: '基于本次复测确认恢复并关闭' }).first().click();
  const feedback = page.locator('investigation-feedback');
  await expect(feedback).toBeVisible();
  await expect(feedback.locator('select[aria-label="记录类型"]')).toHaveValue('close');
  await expect(feedback.locator('select[aria-label="业务问题状态"]')).toHaveValue('resolved');
  await expect(feedback.locator('select[aria-label="验证证据"]')).toHaveValue('ev-retest-99');

  // 5. No-result investigation closes cleanly via top-bar 关闭调查 (PATCH lifecycle=closed)
  await page.goto(`/workbench?investigation=${INV_NO_RESULT_ID}`);
  await expect(page.getByRole('heading', { name: '临时排查草稿（尚未执行分析）' })).toBeVisible();
  await page.locator('.inv-hero-actions').getByRole('button', { name: '关闭调查', exact: true }).click();
  const closeDialog = page.getByRole('dialog', { name: '关闭调查' });
  await expect(closeDialog).toBeVisible();
  await page.locator('app-dialog[title="关闭调查"]').getByRole('button', { name: '确认关闭调查', exact: true }).click();
  await expect.poll(() => tracker.patchCalls.length).toBe(1);
  expect(tracker.patchCalls[0]).toEqual({
    path: `/api/investigations/${INV_NO_RESULT_ID}`,
    body: { expectedVersion: 2, lifecycle: 'closed' },
  });
  await expect(page.locator('.inv-hero-actions').getByRole('button', { name: '关闭调查', exact: true })).toHaveCount(0);

  // 6. Clicking sidebar AI 工作台 resets back to /workbench home
  await page.locator('.sidebar-nav a[href="/workbench"]').click();
  await expect(page).toHaveURL(/\/workbench$/);
  await expect(page.getByRole('heading', { name: '运维工作台', exact: true })).toBeVisible();

  // 7. Permission alignment: dashboard 只读诊断 enabled with chat:view (no ai:manage); /chat hidden without chat:view
  await page.goto('/dashboard');
  const dashboard = page.locator('dashboard-page');
  await expect(dashboard.locator('#resource-details tbody tr')).toHaveCount(1);
  await dashboard.locator('.action-trigger').first().click();
  await expect(dashboard.locator('.resource-action-popover a[href*="/workbench?entry="]')).toBeVisible();

  await page.evaluate(() => {
    localStorage.setItem('permissions', JSON.stringify(['view_dashboard']));
    window.dispatchEvent(new CustomEvent('slide-permissions-loaded', { detail: { permissions: ['view_dashboard'] } }));
  });
  await expect(page.locator('.sidebar-nav a[href="/chat"]')).toHaveCount(0);

  expect(tracker.legacyCalls).toEqual([]);
  expect(tracker.apiErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});
