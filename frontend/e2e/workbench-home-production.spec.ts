import { expect, test, type Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { parseEntryContext } from '../../apps/db-ops-api/src/investigations/entry-contracts.ts';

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
const INV_RUNNING_ID = '33333333-3333-4333-8333-333333333355';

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
    latestOutcome: {
      resultId: 'res-db-1',
      resultVersion: 1,
      summary: 'orders 库存在长事务持有行锁导致后续写入阻塞。',
      gaps: ['确认事务 8841 来源应用节点及提交超时设置'],
    },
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

  const runningInvestigation = () => ({
    id: INV_RUNNING_ID,
    sessionId: 'sess-run-55',
    title: 'MySQL 主库连接数突发打满',
    goal: '核查当前活跃连接与慢查询堆积来源',
    profileId: 'ops',
    version: 3,
    lifecycle: 'open',
    problemStatus: 'unconfirmed',
    activeRequestId: 'req-live-55',
    resources: [{ type: 'instance', id: 7, role: 'primary' }],
    owner: { kind: 'user', id: 10 },
    canOperate: true,
    derivedRunState: 'running',
    latestOutcome: {
      resultId: 'res-run-0',
      resultVersion: 1,
      summary: '旧轮次摘要（不应用于运行中行）',
      gaps: ['待补齐当前活跃会话分组'],
    },
    createdAt: '2026-12-15T09:15:00.000Z',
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
      unresolvedQuestions: ['确认事务 8841 来源应用节点及提交超时设置'],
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
      const isRunning = parsed.id === INV_RUNNING_ID;
      socket.send(JSON.stringify({
        type: 'investigation.snapshot',
        investigationId: parsed.id,
        watermark: 1,
        documents: [],
        metadata: {
          version: isDb ? 4 : isRunning ? 3 : noResultVersion,
          lifecycle: isDb ? 'open' : isRunning ? 'open' : noResultLifecycle,
          problemStatus: 'unconfirmed',
        },
        runs: isRunning ? [{ runId: 'run-live-55', state: 'running', requestId: 'req-live-55' }] : [],
        projection: isRunning
          ? {
            runs: {
              'run-live-55': {
                runId: 'run-live-55',
                sessionId: 'sess-run-55',
                phase: 'tools',
                parts: [
                  {
                    seq: 1,
                    part: {
                      type: 'tool_call',
                      call: { id: 'tc-live-0', function: { name: 'query_metrics', arguments: '{}' } },
                      tool: { name: 'query_metrics', phase: 'persisted' },
                    },
                  },
                  {
                    seq: 2,
                    part: {
                      type: 'tool_call',
                      call: { id: 'tc-live-1', function: { name: 'read_mysql_activity', arguments: '{}' } },
                      tool: { name: 'read_mysql_activity', phase: 'running' },
                    },
                  },
                ],
              },
            },
            documents: [],
          }
          : { runs: {}, documents: [] },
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
      const all = [dbInvestigation(), runningInvestigation(), noResultInvestigation()];
      const filtered = resourceParam === 'instance:7'
        ? all.filter(item => item.lifecycle === 'open')
        : all;
      return route.fulfill({ json: { items: filtered, authorizedCounts: { total: filtered.length }, nextCursor: null } });
    }

    if (path === '/api/investigations/entry-facts' && method === 'POST') {
      let validated;
      try {
        validated = parseEntryContext(route.request().postDataJSON());
      } catch {
        return route.fulfill({ status: 400, json: { error: 'INVESTIGATION_INPUT_INVALID' } });
      }
      return route.fulfill({
        json: {
          context: validated,
          modelInvoked: false,
          facts: [
            {
              resource: validated.resourceRefs[0],
              source: 'hertzbeat',
              metrics: [
                {
                  id: 'mysql.threads_connected',
                  label: 'MySQL 活跃连接数',
                  status: 'available',
                  series: [{ points: [{ time: now - 180_000, value: 380 }, { time: now - 60_000, value: 412 }] }],
                },
                {
                  id: 'mysql.innodb.lock_wait_time',
                  label: 'InnoDB 锁等待时长',
                  status: 'available',
                  series: [{ points: [{ time: now - 180_000, value: 12 }, { time: now - 60_000, value: 35 }] }],
                },
              ],
            },
          ],
        },
      });
    }

    if (path === '/api/operations/actions/plans') {
      const canActions = permissions.includes('*') || permissions.includes('operations:actions:view');
      if (!canActions) {
        return route.fulfill({ status: 404, json: { error: 'OPERATIONS_NOT_FOUND' } });
      }
      return route.fulfill({ json: { items: [], partial: false, nextCursor: null } });
    }
    if (path === '/api/approval/unified') {
      return route.fulfill({ json: { items: [] } });
    }

    if (path === `/api/investigations/${INV_DB_ID}`) {
      return route.fulfill({ json: dbInvestigation() });
    }
    if (path === `/api/investigations/${INV_RUNNING_ID}`) {
      return route.fulfill({ json: runningInvestigation() });
    }
    if (path === `/api/investigations/${INV_RUNNING_ID}/results`) {
      return route.fulfill({ json: { items: [], nextBefore: null } });
    }
    if (path === `/api/investigations/${INV_RUNNING_ID}/workflow`) {
      return route.fulfill({ json: { investigationId: INV_RUNNING_ID, version: 3, scopeVersion: 's-run', resources: [{ type: 'instance', id: 7, role: 'primary' }], suggestions: [], partial: false, receipts: [], nextBefore: null } });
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

    await expect(page.getByRole('heading', { name: '待处理', exact: true })).toBeVisible();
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
  await page.getByRole('tab', { name: '处置与复测' }).click();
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
  await expect(page.getByRole('heading', { name: '待处理', exact: true })).toBeVisible();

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

async function capture1162(page: Page, name: string) {
  const dir = process.env.WORKBENCH_1162_SCREENSHOT_DIR;
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  await page.screenshot({ path: join(dir, `${name}.png`), fullPage: false, animations: 'disabled' });
}

test('workbench IA & UX upgrades: tabs, friendly names, running progress, unified continue, handoff dialog & isolated entry (#1162)', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  const tracker = await setupProductionWorkbenchFixture(page);

  // 1. On-Duty Home across desktop viewports (1440, 1366, 1920)
  for (const [width, height] of [[1440, 900], [1366, 768], [1920, 1080]]) {
    await page.setViewportSize({ width, height });
    await page.goto('/workbench');
    await expect(page.getByRole('heading', { name: '待处理', exact: true })).toBeVisible();
    await expect(page.getByRole('tablist', { name: '工作台页签' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await capture1162(page, `01-home-${width}x${height}`);
  }

  // 2. Keyboard tab switch to「调查」+ col 4 summary/gap + friendly resource names + local filters + per-tab filter persistence
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/workbench');
  const homeTab = page.getByRole('tab', { name: '待处理', exact: true });
  await homeTab.focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('tab', { name: '调查', exact: true })).toBeFocused();
  await page.getByRole('tab', { name: '调查', exact: true }).click();
  await expect(page).toHaveURL(/workspaceTab=investigations/);
  await expect(page.getByRole('heading', { name: '调查', exact: true })).toBeVisible();
  const table = page.locator('investigations-page table');
  await expect(table).toContainText('结论与缺口摘要');
  await expect(table).toContainText('mysql-prod-1');
  await expect(table).not.toContainText('instance:7');
  await expect(table).toContainText('orders 库存在长事务持有行锁');
  await expect(table).not.toContainText('旧轮次摘要（不应用于运行中行）');
  await capture1162(page, '02-investigations-list-1440x900');

  // Filter by execution state & verify tab-switch preserves filter without page reload
  await page.getByRole('combobox', { name: '执行态筛选', exact: true }).selectOption('running');
  await expect(page.locator('button[data-investigation]')).toHaveCount(1);
  await expect(page.locator('button[data-investigation]').first()).toHaveAttribute('data-investigation', INV_RUNNING_ID);
  await expect(table).toContainText('MySQL 主库连接数突发打满');
  await page.getByRole('tab', { name: '待处理', exact: true }).click();
  await expect(page.getByRole('heading', { name: '待处理', exact: true })).toBeVisible();
  await page.getByRole('tab', { name: '调查', exact: true }).click();
  await expect(page).toHaveURL(/exec=running/);
  await expect(page.locator('button[data-investigation]')).toHaveCount(1);

  // 3. Running investigation detail: live Hero progress + 查看过程 → + friendly resource names
  // Also verify P2-8: navigating list(exec=running) -> detail -> 待处理 -> 调查 retains exec=running!
  await page.locator('button[data-investigation]').first().click();
  await expect(page).toHaveURL(new RegExp(`investigation=${INV_RUNNING_ID}`));
  await expect(page.locator('.inv-banner--info')).toContainText('read_mysql_activity');
  await expect(page.locator('.inv-meta')).toContainText('mysql-prod-1');
  await expect(page.locator('.inv-meta')).not.toContainText('instance:7');
  await capture1162(page, '03-detail-running-1440x900');
  await page.locator('.inv-banner--info').getByRole('button', { name: /查看过程/ }).click();
  await expect(page.getByRole('tab', { name: /^执行过程/ })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('tab', { name: '待处理', exact: true }).click();
  await expect(page.getByRole('heading', { name: '待处理', exact: true })).toBeVisible();
  await page.getByRole('tab', { name: '调查', exact: true }).click();
  await expect(page).toHaveURL(/exec=running/);
  await expect(page.locator('button[data-investigation]')).toHaveCount(1);

  // 4. Completed DB detail: cleaned Tab 2「处置与复测」, unified Tab 3「继续排查」, Hero「交接草案」dialog
  await page.goto(`/workbench?investigation=${INV_DB_ID}`);
  await expect(page.getByRole('heading', { name: 'MySQL 主库锁等待飙升' })).toBeVisible();
  await expect(page.locator('.inv-title-row .inv-state-chip').nth(0)).toContainText('本轮');
  await expect(page.locator('.inv-title-row app-badge').nth(0)).toHaveText('已完成', { useInnerText: true });
  await expect(page.locator('.inv-title-row .inv-state-chip').nth(1)).toContainText('调查');
  await expect(page.locator('.inv-title-row app-badge').nth(1)).toHaveText('进行中', { useInnerText: true });
  await expect(page.locator('.inv-meta')).toContainText('mysql-prod-1');
  await capture1162(page, '04-detail-evidence-1440x900');

  await page.getByRole('tab', { name: '处置与复测', exact: true }).click();
  await expect(page.locator('investigation-workflow')).toBeVisible();
  await expect(page.locator('investigation-handoff')).toHaveCount(0);
  await expect(page.locator('investigation-operation-context')).toHaveCount(0);
  await capture1162(page, '05-detail-tab2-workflow-1440x900');

  // Unified Tab 3「继续排查」+ embedded gap supplement
  await page.getByRole('tab', { name: /^补充与协作/ }).click();
  await expect(page.locator('.inv-continue-card')).toHaveCount(1);
  await expect(page.locator('investigation-supplement')).toHaveCount(0);
  await capture1162(page, '06-detail-tab3-continue-1440x900');
  await page.getByRole('button', { name: /^针对缺口补充/ }).click();
  await expect(page.locator('investigation-supplement')).toBeVisible();
  await page.setViewportSize({ width: 1366, height: 768 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await capture1162(page, '07-detail-tab3-gap-1366x768');

  // Hero「交接草案」auto-loading dialog (without operations:actions:view -> skips plans API, zero 404)
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator('.inv-hero-actions').getByRole('button', { name: '交接草案', exact: true }).click();
  const handoffDialog = page.locator('app-dialog[title="交接草案"]');
  await expect(handoffDialog).toContainText('orders 库存在长事务持有行锁');
  await expect(handoffDialog).toContainText('当前账号无历史行动查看权限');
  await expect(handoffDialog).not.toContainText('记录不可访问');
  await capture1162(page, '08-detail-handoff-dialog-1440x900');
  await page.keyboard.press('Escape');

  // 5. Isolated ?entry= confirmation mode (strict InvestigationEntryContextSchema, friendly resource name, dual actions)
  const entryPayload = encodeURIComponent(JSON.stringify({
    schemaVersion: 1,
    resourceRefs: [{ type: 'instance', id: 7, role: 'primary' }],
    sourceEventIds: [],
    from: '2026-12-15T08:00:00.000Z',
    to: '2026-12-15T09:00:00.000Z',
    returnTo: '/dashboard?scope=instance',
  }));
  await page.goto(`/workbench?entry=${entryPayload}`);
  const entryEl = page.locator('investigation-entry');
  await expect(entryEl).toContainText('mysql-prod-1');
  await expect(entryEl).not.toContainText('instance:7');
  await expect(entryEl.getByRole('button', { name: '保存并开始分析', exact: true })).toBeVisible();
  await expect(entryEl.getByRole('button', { name: '仅保存草案（不调模型）', exact: true })).toBeVisible();
  await expect(page.locator('form[aria-label="调查筛选"]')).toHaveCount(0);
  await expect(page.locator('button[data-investigation]')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await capture1162(page, '09-entry-isolated-1440x900');

  expect(tracker.legacyCalls).toEqual([]);
  expect(tracker.apiErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test('review #1176 regressions: offline fail-closed, scope drift guard, 503 draft recovery, /resource-diagnosis entry, reconnect scroll & SPA action links', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  const perms = [...STANDARD_OPS_PERMISSIONS, 'operations:actions:view'];
  const tracker = await setupProductionWorkbenchFixture(page, perms);

  // Override WS & specific API endpoints to test disconnect race, scroll restore, scope drift, 503 detail, diagnosis entry, and SPA plan links
  let wsServer: { send: (msg: string) => void; close: (opts?: { code?: number }) => void } | null = null;
  let detailCalls = 0;
  let failDetail503 = false;
  let runStarts = 0;
  let draftMode: 'widened' | 'fail503' | 'fresh' = 'widened';
  const WIDENED_ID = '44444444-4444-4444-8444-444444444401';
  const FAIL503_ID = '55555555-5555-4555-8555-555555555502';
  const DIAG_DRAFT_ID = '66666666-6666-4666-8666-666666666603';
  const isoNow = new Date().toISOString();

  await page.routeWebSocket('**/agent-ws', socket => {
    wsServer = { send: msg => socket.send(msg), close: opts => socket.close(opts) };
    socket.onMessage(message => {
      const parsed = JSON.parse(String(message));
      if (parsed.type === 'auth') {
        socket.send(JSON.stringify({ type: 'auth_ok' }));
      } else if (parsed.type === 'investigation.watch') {
        socket.send(JSON.stringify({
          type: 'investigation.snapshot',
          investigationId: parsed.id,
          watermark: 1,
          documents: [],
          metadata: { version: 4, lifecycle: 'open', problemStatus: 'unconfirmed' },
          runs: [],
          projection: { runs: {}, documents: [] },
          evidenceIds: parsed.id === INV_DB_ID ? ['ev-orig-1'] : [],
          truncated: false,
          nextBefore: null,
        }));
      }
    });
  });

  await page.route(`**/api/investigations/${INV_DB_ID}/feedback`, async route => {
    // Provide enough historical feedback rows so Tab 3 scrolls cleanly on 1366x768
    const items = Array.from({ length: 10 }, (_, idx) => ({
      id: `fb-scroll-${idx + 1}`,
      createdAt: isoNow,
      actorId: 10,
      command: { kind: 'handling', resultId: 'res-db-1', resultVersion: 1, note: `第 ${idx + 1} 条人工复核记录，确认长事务来源并跟踪锁等待回落情况。` },
      references: [],
      staleResult: false,
      staleVerification: false,
    }));
    await route.fulfill({ json: { items, nextBefore: null } });
  });

  const spaPlanRecord = {
    id: 'plan-spa-1',
    investigationId: INV_DB_ID,
    version: 1,
    contentHash: 'h'.repeat(64),
    state: 'approved',
    targetName: 'mysql-prod-1',
    executions: [],
    updatedAt: isoNow,
    content: {
      investigationId: INV_DB_ID,
      resultVersion: 1,
      target: { type: 'instance', id: 7 },
      tool: { name: 'restart_demo_service', version: '1', hash: 't'.repeat(64) },
      parameters: { unit: 'demo.service' },
      impact: '历史只读演练计划',
      risk: 'medium',
      validFrom: isoNow,
      validUntil: new Date(Date.now() + 3_600_000).toISOString(),
      author: { kind: 'user', id: 10 },
      requester: { kind: 'user', id: 10 },
      evidence: [],
      relations: [],
      baselines: [],
      preconditions: [{ kind: 'readiness', expected: '服务可达' }],
      verifier: { beforeSeconds: 60, readinessSeconds: 30, observationSeconds: 120, intervalSeconds: 15, maxExtraRestarts: 0, requireAllHealthy: true },
      rollback: { capability: 'manual', description: '演练动作已停用，仅保留历史回执供核验。' },
    },
  };

  await page.route('**/api/operations/actions/plans**', async route => {
    const reqUrl = new URL(route.request().url());
    if (reqUrl.pathname === '/api/operations/actions/plans') {
      return route.fulfill({
        json: {
          items: [spaPlanRecord],
          partial: false,
          authorizedCounts: { total: 1 },
          nextCursor: null,
        },
      });
    }
    if (reqUrl.pathname === '/api/operations/actions/plans/plan-spa-1') {
      return route.fulfill({
        json: {
          plan: spaPlanRecord,
          reportReference: null,
        },
      });
    }
    return route.fallback();
  });

  await page.route('**/api/investigations/drafts', async route => {
    let validated;
    try {
      validated = parseEntryContext(route.request().postDataJSON());
    } catch {
      return route.fulfill({ status: 400, json: { error: 'INVESTIGATION_INPUT_INVALID' } });
    }
    const id = draftMode === 'widened' ? WIDENED_ID : draftMode === 'fail503' ? FAIL503_ID : DIAG_DRAFT_ID;
    return route.fulfill({ json: { id, context: validated, modelInvoked: false } });
  });

  await page.route(`**/api/investigations/${WIDENED_ID}**`, async route => {
    const p = new URL(route.request().url()).pathname;
    if (p.endsWith('/runs')) { runStarts++; return route.fulfill({ status: 202, json: { id: WIDENED_ID, requestId: 'req-bad' } }); }
    if (p.endsWith('/results') || p.endsWith('/feedback')) return route.fulfill({ json: { items: [], nextBefore: null } });
    if (p.endsWith('/facts')) return route.fulfill({ json: { documents: [], nextBefore: null } });
    if (p.endsWith('/workflow')) return route.fulfill({ json: { investigationId: WIDENED_ID, version: 2, scopeVersion: 's2', resources: [{ type: 'instance', id: 7, role: 'primary' }, { type: 'instance', id: 9, role: 'related' }], suggestions: [], partial: false, receipts: [], nextBefore: null } });
    return route.fulfill({
      json: {
        id: WIDENED_ID, sessionId: 'sess-widened', title: '资源只读调查', goal: '核对所选资源与时间窗口内的授权事实，保留证据与缺口。',
        profileId: 'ops', version: 2, lifecycle: 'open', problemStatus: 'unconfirmed', activeRequestId: null,
        resources: [{ type: 'instance', id: 7, role: 'primary' }, { type: 'instance', id: 9, role: 'related' }],
        owner: { kind: 'user', id: 10 }, canOperate: true, derivedRunState: null, createdAt: isoNow, updatedAt: isoNow,
      },
    });
  });

  await page.route(`**/api/investigations/${FAIL503_ID}**`, async route => {
    const p = new URL(route.request().url()).pathname;
    if (p.endsWith('/runs')) { runStarts++; return route.fulfill({ status: 202, json: { id: FAIL503_ID, requestId: 'req-503' } }); }
    if (failDetail503) return route.fulfill({ status: 503, json: { error: 'TEMP_UNAVAILABLE' } });
    if (p.endsWith('/results') || p.endsWith('/feedback')) return route.fulfill({ json: { items: [], nextBefore: null } });
    if (p.endsWith('/facts')) return route.fulfill({ json: { documents: [], nextBefore: null } });
    if (p.endsWith('/workflow')) return route.fulfill({ json: { investigationId: FAIL503_ID, version: 1, scopeVersion: 's1', resources: [{ type: 'instance', id: 7, role: 'primary' }], suggestions: [], partial: false, receipts: [], nextBefore: null } });
    return route.fulfill({
      json: {
        id: FAIL503_ID, sessionId: 'sess-503', title: '资源只读调查', goal: '核对所选资源与时间窗口内的授权事实，保留证据与缺口。',
        profileId: 'ops', version: 1, lifecycle: 'open', problemStatus: 'unconfirmed', activeRequestId: null,
        resources: [{ type: 'instance', id: 7, role: 'primary' }],
        owner: { kind: 'user', id: 10 }, canOperate: true, derivedRunState: null, createdAt: isoNow, updatedAt: isoNow,
      },
    });
  });

  await page.route(`**/api/investigations/${DIAG_DRAFT_ID}**`, async route => {
    const p = new URL(route.request().url()).pathname;
    if (p.endsWith('/runs')) { runStarts++; return route.fulfill({ status: 202, json: { id: DIAG_DRAFT_ID, requestId: 'req-diag' } }); }
    if (p.endsWith('/results') || p.endsWith('/feedback')) return route.fulfill({ json: { items: [], nextBefore: null } });
    if (p.endsWith('/facts')) return route.fulfill({ json: { documents: [], nextBefore: null } });
    if (p.endsWith('/workflow')) return route.fulfill({ json: { investigationId: DIAG_DRAFT_ID, version: 1, scopeVersion: 's-diag', resources: [{ type: 'instance', id: 7, role: 'primary' }], suggestions: [], partial: false, receipts: [], nextBefore: null } });
    return route.fulfill({
      json: {
        id: DIAG_DRAFT_ID, sessionId: 'sess-diag', title: '资源只读调查', goal: '核对所选资源与时间窗口内的授权事实，保留证据与缺口。',
        profileId: 'ops', version: 1, lifecycle: 'open', problemStatus: 'unconfirmed', activeRequestId: null,
        resources: [{ type: 'instance', id: 7, role: 'primary' }],
        owner: { kind: 'user', id: 10 }, canOperate: true, derivedRunState: null, createdAt: isoNow, updatedAt: isoNow,
      },
    });
  });

  await page.route('**/api/resources/instance/7/evidence*', route => route.fulfill({
    json: { generatedAt: isoNow, facts: [{ id: 'f-1', kind: 'observation', status: 'fact', quality: 'good', observedAt: isoNow, validUntil: isoNow, source: 'hertzbeat', correlationId: 'c1', provenance: {}, payload: { metricId: 'connections', value: 412 } }], inferences: [], hypotheses: [], gaps: [], truncated: false },
  }));

  // 1. Scenario I (P1-1): queued refreshAgain during disconnect MUST NOT republish detail while offline
  let releaseHold!: () => void;
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.route(`**/api/investigations/${INV_DB_ID}`, async route => {
    detailCalls++;
    if (detailCalls === 2) {
      await new Promise<void>(resolve => { releaseHold = resolve; });
    }
    await route.fallback();
  });
  await page.goto(`/workbench?investigation=${INV_DB_ID}`);
  await expect.poll(() => typeof releaseHold).toBe('function');
  // Queue a second refresh via investigation.event, then drop WS while first refresh is in flight
  wsServer!.send(JSON.stringify({
    type: 'investigation.event',
    event: { investigationId: INV_DB_ID, sequence: 2, type: 'investigation.changed', payload: { version: 4, lifecycle: 'open', problemStatus: 'unconfirmed' } },
  }));
  await page.evaluate(() => {
    const pageEl = document.querySelector('investigations-page') as any;
    pageEl.controller.receive({ type: 'investigation.disconnected', revoked: false }, pageEl.controller.generation);
  });
  await expect(page.locator('.workspace-error[role="alert"]')).toContainText('连接中断');
  await expect(page.locator('.investigation-detail-title')).toHaveCount(0);
  const callsBeforeRelease = detailCalls;
  releaseHold();
  await page.waitForTimeout(250);
  // Still offline -> zero new HTTP detail fetches and sensitive detail stays hidden!
  expect(detailCalls).toBe(callsBeforeRelease);
  await expect(page.locator('.investigation-detail-title')).toHaveCount(0);

  // Restore via fresh authorized snapshot
  wsServer!.send(JSON.stringify({
    type: 'investigation.snapshot',
    investigationId: INV_DB_ID,
    watermark: 2,
    documents: [],
    metadata: { version: 4, lifecycle: 'open', problemStatus: 'unconfirmed' },
    runs: [],
    projection: { runs: {}, documents: [] },
    evidenceIds: ['ev-orig-1'],
    truncated: false,
    nextBefore: null,
  }));
  await expect(page.locator('.investigation-detail-title')).toBeVisible();

  // 2. Scenario H (P2-7): scroll Tab 3 to 435px on 1366x768, consecutive disconnects, restore exact tab & scrollTop
  await page.getByRole('tab', { name: /^补充与协作/ }).click();
  await expect(page.locator('investigation-feedback')).toContainText('第 10 条人工复核记录');
  const targetScroll = await page.evaluate(() => {
    const main = document.querySelector<HTMLElement>('main.content')!;
    const maxScroll = Math.max(0, main.scrollHeight - main.clientHeight);
    const want = Math.min(435, maxScroll);
    main.scrollTop = want;
    return main.scrollTop;
  });
  expect(targetScroll).toBeGreaterThan(200);
  await page.evaluate(() => {
    const pageEl = document.querySelector('investigations-page') as any;
    const gen = pageEl.controller.generation;
    // Two consecutive disconnects before restore must NOT overwrite bookmark with 0
    pageEl.controller.receive({ type: 'investigation.disconnected', revoked: false }, gen);
    pageEl.controller.receive({ type: 'investigation.disconnected', revoked: false }, gen);
  });
  await expect(page.locator('.investigation-detail-title')).toHaveCount(0);
  wsServer!.send(JSON.stringify({
    type: 'investigation.snapshot',
    investigationId: INV_DB_ID,
    watermark: 3,
    documents: [],
    metadata: { version: 4, lifecycle: 'open', problemStatus: 'unconfirmed' },
    runs: [],
    projection: { runs: {}, documents: [] },
    evidenceIds: ['ev-orig-1'],
    truncated: false,
    nextBefore: null,
  }));
  await expect(page.getByRole('tab', { name: /^补充与协作/ })).toHaveAttribute('aria-selected', 'true');
  await expect.poll(async () => page.evaluate(() => Math.round(document.querySelector<HTMLElement>('main.content')?.scrollTop ?? 0)))
    .toBeGreaterThanOrEqual(targetScroll - 4);

  // 3. Scenario D (P2-8): clicking concrete historical action plan in Tab 2 uses SPA navigation (zero document reload)
  await page.getByRole('tab', { name: '处置与复测', exact: true }).click();
  await expect(page.locator('investigation-action-list')).toContainText('历史只读演练计划');
  await page.evaluate(() => { (window as any).__spaMarker1162 = 'alive'; });
  await page.locator('investigation-action-list a').first().click();
  await expect(page).toHaveURL(/workspaceTab=actions&plan=plan-spa-1/);
  await expect(page.locator('operations-actions')).toContainText('历史只读演练计划');
  expect(await page.evaluate(() => (window as any).__spaMarker1162)).toBe('alive');

  // 4. Scenario F (P1-2): save-and-start with widened existing draft refuses auto /runs and shows warning banner
  draftMode = 'widened';
  const strictEntry = encodeURIComponent(JSON.stringify({
    schemaVersion: 1,
    resourceRefs: [{ type: 'instance', id: 7, role: 'primary' }],
    sourceEventIds: [],
    from: '2026-12-15T08:00:00.000Z',
    to: '2026-12-15T09:00:00.000Z',
    returnTo: '/dashboard?scope=instance',
  }));
  await page.goto(`/workbench?entry=${strictEntry}`);
  await page.locator('investigation-entry').getByRole('button', { name: '保存并开始分析', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`investigation=${WIDENED_ID}`));
  await expect(page.locator('.inv-banner--warn')).toContainText('本次未自动调用模型');
  expect(runStarts).toBe(0);

  // 5. Scenario C (P1-4): draft saved ok -> detail GET 503 -> shows explicit recovery card (NOT silent list), retry restores read-only
  draftMode = 'fail503';
  failDetail503 = true;
  const entry503 = encodeURIComponent(JSON.stringify({
    schemaVersion: 1,
    resourceRefs: [{ type: 'instance', id: 7, role: 'primary' }],
    sourceEventIds: [],
    from: '2026-12-15T08:10:00.000Z',
    to: '2026-12-15T09:10:00.000Z',
    returnTo: '/dashboard?scope=instance',
  }));
  await page.goto(`/workbench?entry=${entry503}`);
  await page.locator('investigation-entry').getByRole('button', { name: '保存并开始分析', exact: true }).click();
  await expect(page.locator('investigations-page')).toContainText('调查草案已保存，等待读取详情');
  await expect(page.locator('investigations-page [role="alert"]')).toContainText('尚未启动模型分析');
  expect(runStarts).toBe(0);
  failDetail503 = false;
  await page.getByRole('button', { name: '重试读取该调查', exact: true }).click();
  await expect(page.locator('.investigation-detail-title')).toBeVisible();
  expect(runStarts).toBe(0);

  // 6. Scenario E (P1-3): /resource-diagnosis -> 开始只读诊断 passes real parseEntryContext and saves draft
  draftMode = 'fresh';
  await page.goto('/resource-diagnosis?resourceType=instance&resourceId=7');
  await expect(page.locator('resource-diagnosis-page')).toBeVisible();
  await page.locator('resource-diagnosis-page').getByRole('button', { name: '开始只读诊断', exact: true }).click();
  await expect(page).toHaveURL(/\/workbench\?entry=/);
  const diagEntry = page.locator('investigation-entry');
  await expect(diagEntry).toContainText('mysql-prod-1');
  await expect(diagEntry.getByRole('link', { name: '返回来源', exact: true })).toHaveAttribute('href', /\/resource-diagnosis\?/);
  await expect(diagEntry.getByRole('button', { name: '保存并开始分析', exact: true })).toBeEnabled();
  await diagEntry.getByRole('button', { name: '仅保存草案（不调模型）', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`investigation=${DIAG_DRAFT_ID}`));
  await expect(page.locator('.investigation-detail-title')).toBeVisible();

  expect(tracker.legacyCalls).toEqual([]);
  expect(pageErrors).toEqual([]);
});
