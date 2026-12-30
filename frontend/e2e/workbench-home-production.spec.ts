import { expect, test, type Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { parseEntryContext } from '../../apps/db-ops-api/src/investigations/entry-contracts.ts';
import { createDeferred, expectNoOverflow, setupMockedShell } from './fixtures/app-fixture.ts';

const STANDARD_OPS_PERMISSIONS = ['chat:view', 'alert:view', 'instance:query', 'index:view', 'instance:view', 'view_dashboard'];
const INV_DB_ID = '11111111-1111-4111-8111-111111111142';
const INV_NO_RESULT_ID = '22222222-2222-4222-8222-222222222299';
const INV_RUNNING_ID = '33333333-3333-4333-8333-333333333355';
const PRIMARY_RES = [{ type: 'instance', id: 7, role: 'primary' }];

const mkSnapshot = (investigationId: string, watermark: number, overrides: Record<string, unknown> = {}) => JSON.stringify({
  type: 'investigation.snapshot', investigationId, watermark, documents: [],
  metadata: { version: 4, lifecycle: 'open', problemStatus: 'unconfirmed' },
  runs: [], projection: { runs: {}, documents: [] },
  evidenceIds: investigationId === INV_DB_ID ? ['ev-orig-1'] : [], truncated: false, nextBefore: null, ...overrides,
});

const mkDraftMeta = (id: string, sessionId: string, version: number, resources: unknown[], isoNow: string) => ({
  id, sessionId, title: '资源只读调查', goal: '核对所选资源与时间窗口内的授权事实，保留证据与缺口。',
  profileId: 'ops', version, lifecycle: 'open', problemStatus: 'unconfirmed', activeRequestId: null,
  resources, owner: { kind: 'user', id: 10 }, canOperate: true, derivedRunState: null, createdAt: isoNow, updatedAt: isoNow,
});

const mkEntryUrl = (from: string, to: string) => `/workbench?entry=${encodeURIComponent(JSON.stringify({
  schemaVersion: 1, resourceRefs: PRIMARY_RES, sourceEventIds: [], from, to, returnTo: '/dashboard?scope=instance',
}))}`;

async function setupProductionWorkbenchFixture(page: Page, permissions: string[] = STANDARD_OPS_PERMISSIONS) {
  const now = Date.now(), isoNow = new Date(now).toISOString(), futureIso = new Date(now + 3_600_000).toISOString();
  const apiErrors: Array<{ url: string; status: number }> = [], legacyCalls: string[] = [], indexCalls: string[] = [];
  const patchCalls: Array<{ path: string; body: unknown }> = [];
  let noResultLifecycle: 'open' | 'closed' = 'open', noResultVersion = 2;

  const dbInvestigation = () => ({
    id: INV_DB_ID, sessionId: 'sess-db-42', title: 'MySQL 主库锁等待飙升', goal: '定位 orders 库锁等待根因并确认恢复',
    profileId: 'ops', version: 4, lifecycle: 'open', problemStatus: 'unconfirmed', activeRequestId: null,
    resources: PRIMARY_RES, owner: { kind: 'user', id: 10 }, canOperate: true, derivedRunState: 'completed',
    latestOutcome: { resultId: 'res-db-1', resultVersion: 1, summary: 'orders 库存在长事务持有行锁导致后续写入阻塞。', gaps: ['确认事务 8841 来源应用节点及提交超时设置'] },
    createdAt: '2026-12-15T09:00:00.000Z', updatedAt: isoNow,
    hertzBeatSource: {
      kind: 'alert', eventId: 42, capturedAt: now - 120_000, returnTo: '/events?view=active&hertzbeat=alert:42',
      members: [{ eventId: 42, historical: { metricId: 'mysql.innodb.lock_wait_time', startMs: now - 300_000, endMs: now - 120_000, status: 'available', series: [{ points: [[now - 240_000, 12], [now - 180_000, 35]] }] } }],
    },
  });
  const noResultInvestigation = () => ({
    id: INV_NO_RESULT_ID, sessionId: 'sess-empty-99', title: '临时排查草稿（尚未执行分析）', goal: '手工核对临时告警',
    profileId: 'ops', version: noResultVersion, lifecycle: noResultLifecycle, problemStatus: 'unconfirmed', activeRequestId: null,
    resources: PRIMARY_RES, owner: { kind: 'user', id: 10 }, canOperate: true, derivedRunState: null, createdAt: '2026-12-15T09:30:00.000Z', updatedAt: isoNow,
  });
  const runningInvestigation = () => ({
    id: INV_RUNNING_ID, sessionId: 'sess-run-55', title: 'MySQL 主库连接数突发打满', goal: '核查当前活跃连接与慢查询堆积来源',
    profileId: 'ops', version: 3, lifecycle: 'open', problemStatus: 'unconfirmed', activeRequestId: 'req-live-55',
    resources: PRIMARY_RES, owner: { kind: 'user', id: 10 }, canOperate: true, derivedRunState: 'running',
    latestOutcome: { resultId: 'res-run-0', resultVersion: 1, summary: '旧轮次摘要（不应用于运行中行）', gaps: ['待补齐当前活跃会话分组'] },
    createdAt: '2026-12-15T09:15:00.000Z', updatedAt: isoNow,
  });
  const dbResult = {
    id: 'res-db-1', version: 1, requestId: 'req-db-1', runId: 'run-db-1',
    result: {
      schemaVersion: 2, subject: { kind: 'resource', resource: { type: 'instance', id: 7 } },
      summary: 'orders 库存在长事务持有行锁导致后续写入阻塞。',
      facts: [{ statement: 'INNODB_TRX 显示事务 8841 持锁超过 45 秒', evidenceIds: ['ev-orig-1'] }],
      claims: [{ statement: '长事务未提交引起锁等待链', kind: 'inference', supportingEvidenceIds: ['ev-orig-1'], contradictingEvidenceIds: [] }],
      hypotheses: [], unresolvedQuestions: ['确认事务 8841 来源应用节点及提交超时设置'],
      recommendations: [{ action: '前往 SQL 工作台核对阻塞会话并执行受控处置', priority: 'high' }],
      problemStatus: 'unconfirmed', rootCauseVerification: { status: 'unverified' },
      execution: { state: 'completed', stopReason: 'completed', reasonCode: 'RUNTIME_RESPONSE_READY', source: 'runtime' },
      provenance: { modelVersion: 'deepseek-chat', promptVersion: 'ops@1', toolVersions: {}, usageStatus: 'available' },
      createdAt: '2026-12-15T09:05:00.000Z',
    },
  };
  const evidenceById: Record<string, unknown> = {
    'ev-orig-1': {
      id: 'ev-orig-1', investigationId: INV_DB_ID, requestId: 'req-db-1', runId: 'run-db-1', source: 'tool:mysql_innodb', summary: '长事务 8841 持锁',
      resources: [{ type: 'instance', id: 7 }], observedFrom: '2026-12-15T09:00:00.000Z', observedTo: '2026-12-15T09:05:00.000Z',
      collectedAt: '2026-12-15T09:05:00.000Z', contentHash: 'a'.repeat(64), expiresAt: futureIso, status: 'available',
    },
    'ev-retest-99': {
      id: 'ev-retest-99', investigationId: INV_DB_ID, requestId: 'req-retest-1', runId: 'run-retest-1', source: 'retest', summary: '处置后锁等待恢复为 0',
      resources: [{ type: 'instance', id: 7 }], observedFrom: '2026-12-15T09:20:00.000Z', observedTo: '2026-12-15T09:25:00.000Z',
      collectedAt: '2026-12-15T09:25:05.000Z', contentHash: 'b'.repeat(64), expiresAt: futureIso, status: 'available',
    },
  };

  page.on('response', (r) => { if (r.url().includes('/api/') && r.status() >= 400) apiErrors.push({ url: r.url(), status: r.status() }); });

  await setupMockedShell(page, {
    token: 'prod-ops-fixture-token', refreshToken: 'prod-ops-fixture-refresh', userId: 10, username: 'ops-oncall', permissions,
    onWsMessage: (socket, parsed) => {
      if (parsed.type !== 'investigation.watch') return;
      const isDb = parsed.id === INV_DB_ID, isRun = parsed.id === INV_RUNNING_ID;
      socket.send(mkSnapshot(parsed.id, 1, {
        metadata: { version: isDb ? 4 : isRun ? 3 : noResultVersion, lifecycle: isDb || isRun ? 'open' : noResultLifecycle, problemStatus: 'unconfirmed' },
        runs: isRun ? [{ runId: 'run-live-55', state: 'running', requestId: 'req-live-55' }] : [],
        projection: isRun ? {
          runs: {
            'run-live-55': {
              runId: 'run-live-55', sessionId: 'sess-run-55', phase: 'tools',
              parts: [
                { seq: 1, part: { type: 'tool_call', call: { id: 'tc-live-0', function: { name: 'query_metrics', arguments: '{}' } }, tool: { name: 'query_metrics', phase: 'persisted' } } },
                { seq: 2, part: { type: 'tool_call', call: { id: 'tc-live-1', function: { name: 'read_mysql_activity', arguments: '{}' } }, tool: { name: 'read_mysql_activity', phase: 'running' } } },
              ],
            },
          },
          documents: [],
        } : { runs: {}, documents: [] },
        evidenceIds: isDb ? ['ev-orig-1', 'ev-retest-99'] : [],
      }));
      return true;
    },
    onApi: async (route, path, method, reqUrl) => {
      const ok = async (json: unknown, status = 200) => { await route.fulfill({ status, json }); return true; };
      if (path.startsWith('/api/alerts/events') || path.startsWith('/api/metrics/template-events')) { legacyCalls.push(path); return ok({ error: 'RETIRED_ENDPOINT' }, 404); }
      if (path.startsWith('/api/indexes')) {
        indexCalls.push(`${method} ${path}`);
        return ok(path.endsWith('/redundancy') ? { groups: [] } : path.endsWith('/unused') ? { indexes: [] } : { indexes: [], lastCollectedAt: isoNow });
      }
      if (path === '/api/version') return ok({ version: 'prod-fixture' });
      if (path === '/api/operations/workspace-attention') return ok({
        items: [{ investigationId: INV_DB_ID, investigationVersion: 4, scopeVersion: 'scope-1', resultId: 'res-db-1', resultVersion: 1, title: 'MySQL 主库锁等待飙升', updatedAt: isoNow, kind: 'continue', planId: null, planVersion: null, planHash: null, approvalId: null, executionId: null }],
        unavailable: false, nextCursor: null,
      });
      if (path === '/api/monitoring/hertzbeat/events') return ok({
        enabled: true, upstreamStatus: 'fresh', lastSuccessAt: now, total: 1, nextOffset: null,
        items: [{ id: 42, kind: 'alert', status: 'firing', severity: 'critical', title: 'MySQL 主库锁等待飙升', resource: { type: 'instance', id: 7 }, startedAt: now - 300_000, endedAt: null, lastSeenAt: now }],
      });
      if (path === '/api/monitoring/hertzbeat/events/alert/42/investigation' && method === 'POST') return ok({ investigationId: INV_DB_ID }, 202);
      if (path === '/api/investigations') {
        const all = [dbInvestigation(), runningInvestigation(), noResultInvestigation()];
        const filtered = reqUrl.searchParams.get('resource') === 'instance:7' ? all.filter((item) => item.lifecycle === 'open') : all;
        return ok({ items: filtered, authorizedCounts: { total: filtered.length }, nextCursor: null });
      }
      if (path === '/api/investigations/entry-facts' && method === 'POST') {
        let validated;
        try { validated = parseEntryContext(route.request().postDataJSON()); } catch { return ok({ error: 'INVESTIGATION_INPUT_INVALID' }, 400); }
        return ok({
          context: validated, modelInvoked: false,
          facts: [{
            resource: validated.resourceRefs[0], source: 'hertzbeat',
            metrics: [
              { id: 'mysql.threads_connected', label: 'MySQL 活跃连接数', status: 'available', series: [{ points: [{ time: now - 180_000, value: 380 }, { time: now - 60_000, value: 412 }] }] },
              { id: 'mysql.innodb.lock_wait_time', label: 'InnoDB 锁等待时长', status: 'available', series: [{ points: [{ time: now - 180_000, value: 12 }, { time: now - 60_000, value: 35 }] }] },
            ],
          }],
        });
      }
      if (path === '/api/approval/unified') return ok({ items: [] });
      if (path === `/api/investigations/${INV_DB_ID}`) return ok(dbInvestigation());
      if (path === `/api/investigations/${INV_RUNNING_ID}`) return ok(runningInvestigation());
      if (path === `/api/investigations/${INV_RUNNING_ID}/results` || path === `/api/investigations/${INV_NO_RESULT_ID}/results`) return ok({ items: [], nextBefore: null });
      if (path === `/api/investigations/${INV_RUNNING_ID}/workflow`) return ok({ investigationId: INV_RUNNING_ID, version: 3, scopeVersion: 's-run', resources: PRIMARY_RES, suggestions: [], partial: false, receipts: [], nextBefore: null });
      if (path === `/api/investigations/${INV_NO_RESULT_ID}`) {
        if (method === 'PATCH') { patchCalls.push({ path, body: route.request().postDataJSON() }); noResultLifecycle = 'closed'; noResultVersion += 1; }
        return ok(noResultInvestigation());
      }
      if (path === `/api/investigations/${INV_DB_ID}/results`) return ok({ items: [dbResult], nextBefore: null });
      if (path.startsWith(`/api/investigations/${INV_DB_ID}/evidence/`)) return ok(evidenceById[path.split('/').pop() ?? ''] ?? evidenceById['ev-orig-1']);
      if (path === `/api/investigations/${INV_DB_ID}/evidence`) return ok({ items: Object.values(evidenceById), nextBefore: null });
      if (path.endsWith('/facts')) return ok({ documents: [], nextBefore: null });
      if (path.endsWith('/evidence') || path.endsWith('/history') || path.endsWith('/feedback')) return ok({ items: [], nextBefore: null });
      if (path === `/api/investigations/${INV_DB_ID}/workflow`) return ok({
        investigationId: INV_DB_ID, version: 4, scopeVersion: 'scope-1', resources: PRIMARY_RES, suggestions: [], partial: false, disposalCandidates: [],
        receipts: [{ id: 'rcpt-rec-99', kind: 'retest', version: 4, scopeVersion: 'scope-1', conclusion: 'recovered', from: '2026-12-15T09:20:00.000Z', to: '2026-12-15T09:25:00.000Z', createdAt: '2026-12-15T09:25:10.000Z', observations: [{ time: now - 60_000, value: 0 }], disposalOperationId: 'op-sql-700', evidenceId: 'ev-retest-99' }],
        nextBefore: null,
      });
      if (path.endsWith('/workflow')) return ok({ investigationId: INV_NO_RESULT_ID, version: noResultVersion, scopeVersion: 's', resources: [], suggestions: [], partial: false, receipts: [], nextBefore: null });
      if (path === '/api/resources') return ok({ items: [{ resource: { type: 'instance', id: 7 }, label: 'mysql-prod-1', status: 'online', attributes: { dbType: 'mysql' } }] });
      if (path === '/api/database/instances') return ok([{ id: 7, name: 'mysql-prod-1', db_type: 'mysql', host: '10.0.0.7', port: 3306, database_name: 'orders', status: 'online' }]);
      if (path === '/api/database/instances/7/databases') return ok(['orders']);
      if (path === '/api/database/instances/7/schema-objects') return ok([]);
      if (path === '/api/database/instances/7/query-history') return ok({ items: [], total: 0 });
      if (path === '/api/resources/overview') return ok({
        collectedAt: isoNow, dataQuality: 'complete', truncated: false,
        items: [{ resource: { type: 'instance', id: 7 }, label: 'mysql-prod-1', status: 'online', quality: 'good', freshness: 'fresh', observedAt: isoNow, unresolvedAlerts: 0, alertIds: [], impactScope: [], relationCount: 0, gaps: [], attributes: { dbType: 'mysql', host: '10.0.0.7' }, monitoring: { task: 'up', sample: 'fresh', sampleAt: now, alertCount: 0, alertSeverity: null, alertId: null } }],
      });
      return false;
    },
  });

  return { apiErrors, legacyCalls, indexCalls, patchCalls };
}

for (const [width, height] of [[1366, 768], [1440, 900], [1920, 1080]]) {
  test(`production /workbench On-Duty Home at ${width}×${height} has zero 404/409 and clean light layout (#1161)`, async ({ page }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    const tracker = await setupProductionWorkbenchFixture(page);
    await page.setViewportSize({ width, height });
    await page.goto('/workbench');
    await expect(page.getByRole('heading', { name: 'AI 值班态势', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '新建调查', exact: true })).toBeVisible();
    await expect(page.locator('investigation-attention')).toBeVisible();
    await expect(page.locator('details investigation-attention')).toHaveCount(0);
    await expect(page.locator('workbench-active-alerts')).toContainText('MySQL 主库锁等待飙升');
    await expect(page.locator('workbench-event-queue')).toHaveCount(0);
    await expectNoOverflow(page);
    expect(tracker.legacyCalls).toEqual([]);
    expect(tracker.apiErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });
}

test('standard ops end-to-end loop: /workbench -> DB investigation -> SQL Workbench -> Tab-2 one-click recovery close & no-result top-bar close (#1161)', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  const tracker = await setupProductionWorkbenchFixture(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/workbench');

  const alerts = page.locator('workbench-active-alerts');
  await expect(alerts).toContainText('MySQL 主库锁等待飙升');
  await alerts.getByRole('button', { name: '发起调查', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`investigation=${INV_DB_ID}`));
  await expect(page.getByRole('heading', { name: 'MySQL 主库锁等待飙升' })).toBeVisible();

  await expect(page.locator('.inv-meta')).toContainText('告警 #42');
  await expect(page.getByText('创建行动计划')).toHaveCount(0);
  await expect(page.getByText('整理行动计划')).toHaveCount(0);
  const sqlLinks = page.locator('a[href^="/sql-console?"]', { hasText: '前往 SQL 工作台处置' });
  await expect(sqlLinks).toHaveCount(1);
  const sqlLink = page.locator('.inv-next-box a[href^="/sql-console?"]').first();
  await expect(sqlLink).toContainText('前往 SQL 工作台处置');
  await sqlLink.click();

  await expect(page).toHaveURL(/\/sql-console\?instanceId=7&returnTo=/);
  const sqlConsole = page.locator('sql-console-page');
  await expect(sqlConsole.getByRole('link', { name: /返回调查继续复测与关单/ })).toBeVisible();
  await expect(sqlConsole).toContainText('MySQL 主库锁等待飙升');
  expect(tracker.indexCalls).toEqual([]);
  await sqlConsole.getByRole('button', { name: '索引诊断' }).click();
  await expect(sqlConsole.getByRole('dialog', { name: /索引按需诊断/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await sqlConsole.getByRole('link', { name: /返回调查继续复测与关单/ }).click();
  await expect(page).toHaveURL(new RegExp(`investigation=${INV_DB_ID}`));

  await page.getByRole('tab', { name: '处置与复测' }).click();
  await page.locator('investigation-workflow').getByRole('button', { name: '基于本次复测确认恢复并关闭' }).first().click();
  const feedback = page.locator('investigation-feedback');
  await expect(feedback).toBeVisible();
  await expect(feedback.locator('select[aria-label="记录类型"]')).toHaveValue('close');
  await expect(feedback.locator('select[aria-label="业务问题状态"]')).toHaveValue('resolved');
  await expect(feedback.locator('select[aria-label="验证证据"]')).toHaveValue('ev-retest-99');

  await page.goto(`/workbench?investigation=${INV_NO_RESULT_ID}`);
  await expect(page.getByRole('heading', { name: '临时排查草稿（尚未执行分析）' })).toBeVisible();
  await page.locator('.inv-hero-actions').getByRole('button', { name: '关闭调查', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '关闭调查' })).toBeVisible();
  await page.locator('app-dialog[title="关闭调查"]').getByRole('button', { name: '确认关闭调查', exact: true }).click();
  await expect.poll(() => tracker.patchCalls.length).toBe(1);
  expect(tracker.patchCalls[0]).toEqual({ path: `/api/investigations/${INV_NO_RESULT_ID}`, body: { expectedVersion: 2, lifecycle: 'closed' } });
  await expect(page.locator('.inv-hero-actions').getByRole('button', { name: '关闭调查', exact: true })).toHaveCount(0);

  await page.locator('.sidebar-nav a[href="/workbench"]').click();
  await expect(page).toHaveURL(/\/workbench$/);
  await expect(page.getByRole('heading', { name: 'AI 值班态势', exact: true })).toBeVisible();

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
  page.on('pageerror', (e) => pageErrors.push(e.message));
  const tracker = await setupProductionWorkbenchFixture(page);

  for (const [width, height] of [[1440, 900], [1366, 768], [1920, 1080]]) {
    await page.setViewportSize({ width, height });
    await page.goto('/workbench');
    await expect(page.getByRole('heading', { name: 'AI 值班态势', exact: true })).toBeVisible();
    await expect(page.getByRole('tablist', { name: '工作台页签' })).toBeVisible();
    await expectNoOverflow(page);
    await capture1162(page, `01-home-${width}x${height}`);
  }

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/workbench');
  await page.getByRole('tab', { name: '待处理', exact: true }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('tab', { name: '调查', exact: true })).toBeFocused();
  await page.getByRole('tab', { name: '调查', exact: true }).click();
  await expect(page).toHaveURL(/workspaceTab=investigations/);
  await expect(page.getByRole('heading', { name: '调查档案与闭环总览', exact: true })).toBeVisible();
  const table = page.locator('investigations-page table');
  await expect(table).toContainText('结论与缺口摘要');
  await expect(table).toContainText('mysql-prod-1');
  await expect(table).not.toContainText('instance:7');
  await expect(table).toContainText('orders 库存在长事务持有行锁');
  await expect(table).not.toContainText('旧轮次摘要（不应用于运行中行）');
  await capture1162(page, '02-investigations-list-1440x900');

  await page.locator('.workspace-advanced-toggle').click();
  await page.getByRole('combobox', { name: '执行态筛选', exact: true }).selectOption('running');
  await expect(page.locator('button[data-investigation]')).toHaveCount(1);
  await expect(page.locator('button[data-investigation]').first()).toHaveAttribute('data-investigation', INV_RUNNING_ID);
  await expect(table).toContainText('MySQL 主库连接数突发打满');
  await page.getByRole('tab', { name: '待处理', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'AI 值班态势', exact: true })).toBeVisible();
  await page.getByRole('tab', { name: '调查', exact: true }).click();
  await expect(page).toHaveURL(/exec=running/);
  await expect(page.locator('button[data-investigation]')).toHaveCount(1);

  await page.locator('button[data-investigation]').first().click();
  await expect(page).toHaveURL(new RegExp(`investigation=${INV_RUNNING_ID}`));
  await expect(page.locator('.inv-banner--info')).toContainText('read_mysql_activity');
  await expect(page.locator('.inv-meta')).toContainText('mysql-prod-1');
  await expect(page.locator('.inv-meta')).not.toContainText('instance:7');
  await capture1162(page, '03-detail-running-1440x900');
  await page.locator('.inv-banner--info').getByRole('button', { name: /查看过程/ }).click();
  await expect(page.getByRole('tab', { name: /^执行过程/ })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('tab', { name: '待处理', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'AI 值班态势', exact: true })).toBeVisible();
  await page.getByRole('tab', { name: '调查', exact: true }).click();
  await expect(page).toHaveURL(/exec=running/);
  await expect(page.locator('button[data-investigation]')).toHaveCount(1);

  await page.goto(`/workbench?investigation=${INV_DB_ID}`);
  await expect(page.getByRole('heading', { name: 'MySQL 主库锁等待飙升' })).toBeVisible();
  await expect(page.locator('.inv-title-row app-badge')).toHaveCount(0);
  await expect(page.locator('[aria-label="调查闭环进度"] .inv-step--done').filter({ hasText: '证据采集' })).toBeVisible();
  await expect(page.locator('[aria-label="调查闭环进度"] .inv-step--done').filter({ hasText: '形成结论' })).toBeVisible();
  await expect(page.locator('.inv-meta')).toContainText('mysql-prod-1');
  await capture1162(page, '04-detail-evidence-1440x900');

  await page.getByRole('tab', { name: '处置与复测', exact: true }).click();
  await expect(page.locator('investigation-workflow')).toBeVisible();
  await expect(page.locator('investigation-handoff')).toHaveCount(0);
  await expect(page.locator('investigation-operation-context')).toHaveCount(0);
  await capture1162(page, '05-detail-tab2-workflow-1440x900');

  await page.getByRole('tab', { name: /^补充与协作/ }).click();
  await expect(page.locator('.inv-continue-card')).toHaveCount(1);
  await expect(page.locator('investigation-supplement')).toHaveCount(0);
  await capture1162(page, '06-detail-tab3-continue-1440x900');
  await page.getByRole('button', { name: /^针对缺口补充/ }).click();
  await expect(page.locator('investigation-supplement')).toBeVisible();
  await page.setViewportSize({ width: 1366, height: 768 });
  await expectNoOverflow(page);
  await capture1162(page, '07-detail-tab3-gap-1366x768');

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator('.inv-hero-actions .inv-more-trigger').click();
  await page.locator('.inv-hero-actions').getByRole('button', { name: '交接草案', exact: true }).click();
  const handoffDialog = page.locator('app-dialog[title="交接草案"]');
  await expect(handoffDialog).toContainText('orders 库存在长事务持有行锁');
  await expect(handoffDialog).toContainText('retest');
  await expect(handoffDialog).not.toContainText('记录不可访问');
  await capture1162(page, '08-detail-handoff-dialog-1440x900');
  await page.keyboard.press('Escape');

  await page.goto(mkEntryUrl('2026-12-15T08:00:00.000Z', '2026-12-15T09:00:00.000Z'));
  const entryEl = page.locator('investigation-entry');
  await expect(entryEl).toContainText('mysql-prod-1');
  await expect(entryEl).not.toContainText('instance:7');
  await expect(entryEl.getByRole('button', { name: '保存并开始分析', exact: true })).toBeVisible();
  await expect(entryEl.getByRole('button', { name: '仅保存草案（不调模型）', exact: true })).toBeVisible();
  await expect(page.locator('form[aria-label="调查筛选"]')).toHaveCount(0);
  await expect(page.locator('button[data-investigation]')).toHaveCount(0);
  await expectNoOverflow(page);
  await capture1162(page, '09-entry-isolated-1440x900');
  expect(tracker.legacyCalls).toEqual([]);
  expect(tracker.apiErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test('review #1176 regressions: offline fail-closed, scope drift guard, 503 draft recovery, /resource-diagnosis entry & reconnect scroll', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  const tracker = await setupProductionWorkbenchFixture(page, [...STANDARD_OPS_PERMISSIONS]);

  let wsServer: { send: (msg: string) => void; close: (opts?: { code?: number }) => void } | null = null;
  let detailCalls = 0, failDetail503 = false, runStarts = 0;
  let draftMode: 'widened' | 'fail503' | 'fresh' = 'widened';
  const WIDENED_ID = '44444444-4444-4444-8444-444444444401', FAIL503_ID = '55555555-5555-4555-8555-555555555502', DIAG_DRAFT_ID = '66666666-6666-4666-8666-666666666603';
  const isoNow = new Date().toISOString();

  await page.routeWebSocket('**/agent-ws', (socket) => {
    wsServer = { send: (m) => socket.send(m), close: (o) => socket.close(o) };
    socket.onMessage((raw) => {
      const parsed = JSON.parse(String(raw));
      if (parsed.type === 'auth') socket.send(JSON.stringify({ type: 'auth_ok' }));
      else if (parsed.type === 'investigation.watch') socket.send(mkSnapshot(parsed.id, 1));
    });
  });

  await page.route(`**/api/investigations/${INV_DB_ID}/feedback`, (route) => route.fulfill({
    json: {
      items: Array.from({ length: 10 }, (_, idx) => ({
        id: `fb-scroll-${idx + 1}`, createdAt: isoNow, actorId: 10,
        command: { kind: 'handling', resultId: 'res-db-1', resultVersion: 1, note: `第 ${idx + 1} 条人工复核记录，确认长事务来源并跟踪锁等待回落情况。` },
        references: [], staleResult: false, staleVerification: false,
      })),
      nextBefore: null,
    },
  }));

  await page.route('**/api/investigations/drafts', (route) => {
    let validated;
    try { validated = parseEntryContext(route.request().postDataJSON()); } catch { return route.fulfill({ status: 400, json: { error: 'INVESTIGATION_INPUT_INVALID' } }); }
    return route.fulfill({ json: { id: draftMode === 'widened' ? WIDENED_ID : draftMode === 'fail503' ? FAIL503_ID : DIAG_DRAFT_ID, context: validated, modelInvoked: false } });
  });

  for (const cfg of [
    { id: WIDENED_ID, sess: 'sess-widened', ver: 2, scope: 's2', reqId: 'req-bad', res: [...PRIMARY_RES, { type: 'instance', id: 9, role: 'related' }], canFail: false },
    { id: FAIL503_ID, sess: 'sess-503', ver: 1, scope: 's1', reqId: 'req-503', res: PRIMARY_RES, canFail: true },
    { id: DIAG_DRAFT_ID, sess: 'sess-diag', ver: 1, scope: 's-diag', reqId: 'req-diag', res: PRIMARY_RES, canFail: false },
  ]) {
    await page.route(`**/api/investigations/${cfg.id}**`, (route) => {
      const p = new URL(route.request().url()).pathname;
      if (p.endsWith('/runs')) { runStarts++; return route.fulfill({ status: 202, json: { id: cfg.id, requestId: cfg.reqId } }); }
      if (cfg.canFail && failDetail503) return route.fulfill({ status: 503, json: { error: 'TEMP_UNAVAILABLE' } });
      if (p.endsWith('/results') || p.endsWith('/feedback')) return route.fulfill({ json: { items: [], nextBefore: null } });
      if (p.endsWith('/facts')) return route.fulfill({ json: { documents: [], nextBefore: null } });
      if (p.endsWith('/workflow')) return route.fulfill({ json: { investigationId: cfg.id, version: cfg.ver, scopeVersion: cfg.scope, resources: cfg.res, suggestions: [], partial: false, receipts: [], nextBefore: null } });
      return route.fulfill({ json: mkDraftMeta(cfg.id, cfg.sess, cfg.ver, cfg.res, isoNow) });
    });
  }

  await page.route('**/api/resources/instance/7/evidence*', (route) => route.fulfill({
    json: { generatedAt: isoNow, facts: [{ id: 'f-1', kind: 'observation', status: 'fact', quality: 'good', observedAt: isoNow, validUntil: isoNow, source: 'hertzbeat', correlationId: 'c1', provenance: {}, payload: { metricId: 'connections', value: 412 } }], inferences: [], hypotheses: [], gaps: [], truncated: false },
  }));

  const hold = createDeferred();
  let holdStarted = false;
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.route(`**/api/investigations/${INV_DB_ID}`, async (route) => {
    if (++detailCalls === 2) { holdStarted = true; await hold.promise; }
    await route.fallback();
  });
  await page.goto(`/workbench?investigation=${INV_DB_ID}`);
  await expect.poll(() => holdStarted).toBe(true);
  wsServer!.send(JSON.stringify({ type: 'investigation.event', event: { investigationId: INV_DB_ID, sequence: 2, type: 'investigation.changed', payload: { version: 4, lifecycle: 'open', problemStatus: 'unconfirmed' } } }));
  await page.evaluate(() => { const p = document.querySelector('investigations-page') as any; p.controller.receive({ type: 'investigation.disconnected', revoked: false }, p.controller.generation); });
  await expect(page.locator('.workspace-error[role="alert"]')).toContainText('连接中断');
  await expect(page.locator('.investigation-detail-title')).toHaveCount(0);
  const callsBeforeRelease = detailCalls;
  hold.resolve();
  await page.waitForTimeout(250);
  expect(detailCalls).toBe(callsBeforeRelease);
  await expect(page.locator('.investigation-detail-title')).toHaveCount(0);

  wsServer!.send(mkSnapshot(INV_DB_ID, 2));
  await expect(page.locator('.investigation-detail-title')).toBeVisible();

  await page.getByRole('tab', { name: /^补充与协作/ }).click();
  await expect(page.locator('investigation-feedback')).toContainText('第 10 条人工复核记录');
  const targetScroll = await page.evaluate(() => {
    const main = document.querySelector<HTMLElement>('main.content')!;
    main.scrollTop = Math.min(435, Math.max(0, main.scrollHeight - main.clientHeight));
    return main.scrollTop;
  });
  expect(targetScroll).toBeGreaterThan(200);
  await page.evaluate(() => {
    const p = document.querySelector('investigations-page') as any;
    p.controller.receive({ type: 'investigation.disconnected', revoked: false }, p.controller.generation);
    p.controller.receive({ type: 'investigation.disconnected', revoked: false }, p.controller.generation);
  });
  await expect(page.locator('.investigation-detail-title')).toHaveCount(0);
  wsServer!.send(mkSnapshot(INV_DB_ID, 3));
  await expect(page.getByRole('tab', { name: /^补充与协作/ })).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => page.evaluate(() => Math.round(document.querySelector<HTMLElement>('main.content')?.scrollTop ?? 0))).toBeGreaterThanOrEqual(targetScroll - 4);

  draftMode = 'widened';
  await page.goto(mkEntryUrl('2026-12-15T08:00:00.000Z', '2026-12-15T09:00:00.000Z'));
  await page.locator('investigation-entry').getByRole('button', { name: '保存并开始分析', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`investigation=${WIDENED_ID}`));
  await expect(page.locator('.inv-banner--warn')).toContainText('本次未自动调用模型');
  expect(runStarts).toBe(0);

  draftMode = 'fail503'; failDetail503 = true;
  await page.goto(mkEntryUrl('2026-12-15T08:10:00.000Z', '2026-12-15T09:10:00.000Z'));
  await page.locator('investigation-entry').getByRole('button', { name: '保存并开始分析', exact: true }).click();
  await expect(page.locator('investigations-page')).toContainText('调查草案已保存，等待读取详情');
  await expect(page.locator('investigations-page [role="alert"]')).toContainText('尚未启动模型分析');
  expect(runStarts).toBe(0);
  failDetail503 = false;
  await page.getByRole('button', { name: '重试读取该调查', exact: true }).click();
  await expect(page.locator('.investigation-detail-title')).toBeVisible();
  expect(runStarts).toBe(0);
  expect(tracker.legacyCalls).toEqual([]);
  expect(pageErrors).toEqual([]);
});
