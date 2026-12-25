import { test, expect, type Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { expectNoOverflow, setupMockedShell } from './fixtures/app-fixture.ts';
import { INVESTIGATION_PROFILES, investigationProfileHash } from '../../apps/db-ops-api/src/investigations/profiles.js';

test.use({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });

const output = process.env.MAX157_OUTPUT_DIR ?? 'test-results/max157-ui-acceptance';
const policy = { maxConcurrent: 4, manualReserved: 1, maxPerResourceConcurrent: 1, maxAutomaticRequestsPerHour: 60, maxAutomaticTokensPerDay: 500000, maxTotalTokensPerDay: 1000000 };
const group = { state: 'settled', mode: 'manual', count: 2, knownUsageCount: 2, unknownUsageCount: 0, pendingUsageCount: 0, knownInputTokens: 12000, knownCachedInputTokens: 4000, knownOutputTokens: 6000, reservedTokens: 64000, outstandingTokens: 0, settledTokens: 18000 };
const groups = [group, { ...group, state: 'unknown', knownUsageCount: 0, unknownUsageCount: 2, knownInputTokens: 0, knownCachedInputTokens: 0, knownOutputTokens: 0, settledTokens: 0, outstandingTokens: 64000 }, ...(['sent', 'reserved', 'cancelled'] as const).map(state => ({ ...group, state })), { ...group, state: 'settled', mode: 'automatic' }];
const manifest = { releaseId: 'source-acceptance', commitSha: '8bdd8a3c09ae5d9f5e5436f6f26153bdcddb6737', treeDigest: 'a'.repeat(64), signature: 'acceptance-signature', repository: { origin: 'https://github.com', ref: 'main' }, completeness: 'partial', verification: { status: 'repository-unbound', reason: 'SOURCE_DEPLOYMENT_UNKNOWN' }, files: Array.from({ length: 1971 }, (_, i) => ({ path: `packages/agent-core/src/collectors/group-${Math.floor(i / 50) + 1}/resource-collector-${i + 1}.ts`, bytes: 1248 + i * 13, digest: 'b'.repeat(64) })), skippedFiles: Array.from({ length: 123 }, (_, i) => ({ path: `config/group-${i + 1}/config-${i + 1}.json`, reason: i % 2 ? 'SOURCE_BINARY_FILE' : 'SOURCE_SYMLINK_SKIPPED' })), warnings: [{ path: 'src/retained.ts', reason: 'SOURCE_LARGE_FILE' }] };
const coverage = (type: string, extra: Record<string, unknown> = {}) => ({ type, status: 'not_configured', configuredCount: 0, existingCount: 0, permittedCount: 0, typePermission: false, ...extra });
const policyFacts = (mode: string) => ({
  schemaVersion: 3, source: 'production_composition', originBoundary: 'investigation_engine_persist_only',
  policy: { id: 'database-alert-pilot', version: 1, profileId: 'ops', source: 'database-alert-engine', readonly: true },
  configurationStatus: mode === 'empty' ? 'not_configured' : 'configured',
  automaticAnalysisStatus: mode === 'empty' ? 'blocked' : 'available',
  masterSwitch: { source: mode === 'empty' ? 'defaults' : 'system_config', status: mode === 'empty' ? 'defaulted' : 'persisted', enabled: true, severityLevels: ['warning', 'error', 'critical'], timeWindowStart: '00:00', timeWindowEnd: '23:59', instanceWhitelistCount: 0 },
  investigationSwitch: { enabled: mode !== 'empty', manualEnabled: false, legacyEnabled: false, source: 'environment' },
  serviceIdentity: { status: mode === 'empty' ? 'not_configured' : 'ready', permissionsSufficient: mode !== 'empty', missingPermissions: [], instanceScopeSufficient: true },
  resourceCoverage: [coverage('database', mode === 'empty' ? {} : { status: 'covered', configuredCount: 1, existingCount: 1, permittedCount: 1, typePermission: true }), coverage('server'), coverage('network_device')],
  entry: mode === 'empty' ? { status: 'not_connected', observedReceiptCount: 0, lastObservedAt: null, witnessTypes: [] } : { status: 'connected', observedReceiptCount: 1, lastObservedAt: '2026-10-25T00:00:00.000Z', witnessTypes: ['database'] },
  receipts: mode === 'empty' ? { total: 0, accepted: 0, suppressed: 0, pending: 0, unknown: 0, lastStatus: null, lastReason: null, lastAttemptAt: null } : { total: 1, accepted: 1, suppressed: 0, pending: 0, unknown: 0, lastStatus: 'accepted', lastReason: null, lastAttemptAt: '2026-10-25T00:00:00.000Z' },
  execution: mode === 'empty' ? { observed: 0, accepted: 0, running: 0, completed: 0, failed: 0, partial: 0, timed_out: 0, cancelled: 0, suppressed: 0, unknown: 0, lastStatus: null, lastAt: null } : { observed: 1, accepted: 0, running: 0, completed: 1, failed: 0, partial: 0, timed_out: 0, cancelled: 0, suppressed: 0, unknown: 0, lastStatus: 'completed', lastAt: '2026-10-25T00:05:00.000Z' },
  budget: { status: mode === 'empty' ? 'uninitialized' : 'matching', quotaReached: false, capacityReached: false, reserveTokens: 32000, admissionReasons: [] },
  blockers: mode === 'empty' ? [
    { code: 'SERVICE_IDENTITY_NOT_CONFIGURED', layer: 'configuration', remediation: 'deployment_environment' },
    { code: 'RESOURCE_SCOPE_NOT_CONFIGURED', layer: 'configuration', remediation: 'deployment_environment' },
    { code: 'INVESTIGATION_SWITCH_DISABLED', layer: 'switch', remediation: 'deployment_environment' },
  ] : [],
});

async function fixture(page: Page, mode = 'normal', theme = 'light', accent = '#409eff') {
  let calls = 0;
  await setupMockedShell(page, {
    token: 'controlled-acceptance-token', refreshToken: 'controlled-refresh', themeMode: theme, navCollapsed: false,
    extraStorage: { 'slide.control.settings.v1:default': JSON.stringify({ locale: 'zh-CN', themeMode: theme, accentColor: accent, navCollapsed: false }) },
    async onApi(route, path, _method, url) {
      if (path === '/api/user/preferences') { await route.fulfill({ json: { preferences: { locale: 'zh-CN', themeMode: theme, accentColor: accent } } }); return true; }
      const affected = /\/api\/investigation-|\/api\/platform\/source\/manifest|\/evidence$/.test(path);
      if (mode === 'loading' && affected) await new Promise(r => setTimeout(r, 1500));
      if (affected && ['failed', 'forbidden'].includes(mode)) { await route.fulfill({ status: mode === 'failed' ? 503 : 403, json: { error: 'SOURCE_READ_FORBIDDEN' } }); return true; }
      let body: unknown;
      if (path === '/api/platform/source/config') body = { config: { provider: 'github', baseUrl: 'https://github.com', repositoryPath: 'slide/acceptance', allowedPaths: [], allowModelContent: false } };
      else if (path === '/api/platform/source/manifest') body = manifest;
      else if (path === '/api/investigation-profiles') body = { items: mode === 'empty' ? [] : Object.values(INVESTIGATION_PROFILES).map(p => ({ profile: p, profileHash: investigationProfileHash(p), toolAvailability: 'not_evaluated', outputSchemaId: 'InvestigationResult' })) };
      else if (path === '/api/investigation-policies') body = policyFacts(mode);
      else if (path === '/api/investigation-budget') body = { source: 'investigationBudgetConfiguration', policy, persistedPolicy: mode === 'empty' ? null : { ...policy, maxTotalTokensPerDay: mode === 'conflict' ? 800000 : policy.maxTotalTokensPerDay }, admissionStatus: mode === 'empty' ? 'uninitialized' : mode === 'conflict' ? 'conflict' : 'matching', automaticTriggerStatus: 'connected', domain: 'investigation-v1', admissionRevision: 1, policySource: 'configuration' };
      else if (path === '/api/investigation-budget/effective') {
        const runtime = { contextWindowTokens: 1000000, outputTokens: 16384, summaryOutputTokens: 16384, maxExecutionTokens: 1000000 };
        const profileLimits = { deadlineMs: 600000, maxToolCalls: 36, maxProviderAttempts: 8, maxRows: 200, maxBytes: 128000, maxWindowMs: 3600000 };
        const admission = { revision: 1, policy };
        const effective = { schemaVersion: 1, version: mode === 'empty' ? 0 : 3, runtime, profileLimits, admission, updatedAt: '2026-10-25T00:00:00.000Z' };
        body = { schemaVersion: 1, source: mode === 'empty' ? 'defaults' : 'settings', effective, defaults: { ...effective, version: 0 }, provider: { model: 'controlled-model', contextWindowTokens: 1000000, maxOutputTokens: 393216, preferredOutputTokens: 393216, source: 'configuration' }, capabilityVerified: true, admission: { domain: 'investigation-v1', revision: 1, source: mode === 'empty' ? 'defaults' : 'settings' } };
      } else if (path === '/api/investigation-usage') {
        const offset = Number(url.searchParams.get('offset') ?? 0), limit = Number(url.searchParams.get('limit') ?? 20);
        body = { total: mode === 'empty' ? 0 : 12, groupCount: mode === 'empty' ? 0 : 6, counts: { reserved: 2, sent: 2, settled: 4, unknown: 2, cancelled: 2 }, knownUsageCount: 4, unknownUsageCount: 2, pendingUsageCount: 2, reservedTokens: 384000, outstandingTokens: 192000, settledTokens: 36000, items: mode === 'empty' ? [] : groups.slice(offset, offset + limit), nextOffset: mode !== 'empty' && offset + limit < groups.length ? offset + limit : null };
      } else if (path === '/api/resources') body = { items: [{ resource: { type: 'instance', id: 1 }, label: '订单数据库', status: 'online', attributes: {} }] };
      else if (path.endsWith('/evidence')) body = { generatedAt: new Date().toISOString(), facts: mode === 'empty' ? [] : Array.from({ length: 4 }, (_, i) => ({ id: `evidence-${i}`, kind: 'observation', status: 'fact', quality: i === 3 ? 'degraded' : 'good', observedAt: i === 3 ? '2020-01-01T00:00:00Z' : new Date().toISOString(), validUntil: i === 3 ? '2020-01-01T01:00:00Z' : new Date(Date.now() + 300000).toISOString(), source: 'metrics', correlationId: 'controlled-correlation', payload: { metricId: ['cpu', 'disk_usage', 'connections', 'memory_usage'][i], value: i === 3 ? null : [92.4, 57.1, 410][i] } })), inferences: [], hypotheses: [], gaps: mode === 'empty' ? ['OBSERVATIONS_EMPTY'] : ['EVIDENCE_STALE'], truncated: mode === 'truncated' };
      else if (path.endsWith('/diagnose-agent')) { calls++; body = { analysisId: 42, status: 'queued' }; }
      else if (path.includes('/analyses/')) body = { analysisId: 42, status: mode === 'unknown' ? 'unknown' : mode === 'running' ? 'running' : 'completed', createdAt: new Date().toISOString(), completedAt: new Date().toISOString(), result: { verification: 'partial', evidenceSnapshot: { collectedAt: '2026-10-01T08:00:00Z' }, conclusions: ['CPU 超出配置范围，根因待人工验证'], recommendations: [{ action: '核对采集来源与业务负载' }] } };
      else if (path.endsWith('/evaluation')) body = { rulesVersion: 1, generatedAt: new Date().toISOString(), invariants: [], expectations: [], gaps: ['MISSING_INPUT'] };
      else return false;
      await route.fulfill({ json: body });
      return true;
    },
  });
  return () => calls;
}

async function capture(page: Page, name: string) {
  await mkdir(output, { recursive: true });
  await expectNoOverflow(page);
  await page.screenshot({ path: `${output}/${name}.png`, fullPage: true });
}

for (const width of [1440, 1280, 390]) for (const theme of width === 1440 ? ['light'] : ['dark', 'light']) {
  test(`R2 five product pages at ${width}px ${theme}`, { tag: width === 1440 ? [] : ['@visual-compat'] }, async ({ page }) => {
    const errors: string[] = []; page.on('pageerror', e => { errors.push(e.message); console.error('Acceptance page error:', e.message); });
    await page.setViewportSize({ width, height: width === 1440 ? 900 : 950 }); await fixture(page, 'normal', theme);
    for (const [name, path, selector] of [['source', '/settings/platform/source', 'source-settings'], ['profiles', '/settings/ai/profiles', 'investigation-profiles-page'], ['policies', '/settings/ai/policies', 'investigation-governance-page'], ['budget', '/settings/ai/budget', 'investigation-governance-page'], ['usage', '/settings/ai/usage', 'investigation-governance-page']]) {
      await page.goto(path); await expect(page.locator('html')).toHaveAttribute('data-theme-mode', theme);
      await expect(page.locator(selector).getByRole('heading').first()).toBeVisible();
      await expect(page.locator(selector).locator('app-data-table').first()).toBeVisible();
      await capture(page, `${name}-${width}-${theme}-controlled`);
      if (name === 'profiles') {
        const button = page.getByRole('button', { name: '查看资源调查 V1 预置详情 →', exact: true }); await button.click();
        await expect(page.locator('app-dialog').filter({ has: page.locator('dialog[open]') })).toContainText('执行限制');
        await capture(page, `profile-dialog-${width}-${theme}`);
        await page.keyboard.press('Escape'); await expect(button).toBeFocused();
      }
    }
    expect(errors).toEqual([]);
  });
}

test('snapshot large list uses bounded paging, filters, deep links and metadata focus restoration', async ({ page }) => {
  await fixture(page); await page.goto('/settings/platform/source');
  const view = page.locator('source-manifest'); await expect(view).not.toContainText(manifest.files[0].path);
  await view.getByRole('button', { name: '浏览快照 →' }).click(); await expect(page).toHaveURL(/sourceView=details/);
  await expect(view.locator('tbody tr')).toHaveCount(10); await view.getByRole('button', { name: '下一页', exact: true }).click(); await expect(page).toHaveURL(/sourcePage=1/);
  await view.getByRole('searchbox').fill('resource-collector-1971.ts'); await expect(view.locator('tbody tr')).toHaveCount(1); await expect(page).toHaveURL(/sourcePage=0/);
  await page.reload(); await expect(view.getByRole('searchbox')).toHaveValue('resource-collector-1971.ts');
  await view.getByRole('button', { name: '查看', exact: true }).click(); await expect(view.locator('app-dialog').filter({ has: page.locator('dialog[open]') })).toContainText('文件摘要'); await page.keyboard.press('Escape'); await expect(view.getByRole('button', { name: '查看', exact: true })).toBeFocused();
  await view.getByRole('searchbox').fill('no-matching-path'); await expect(view).toContainText('没有匹配的条目'); await expect(view.getByRole('button', { name: '下一页', exact: true })).toBeDisabled();
  await view.getByRole('tab', { name: /已跳过/ }).click(); await view.getByRole('combobox', { name: '筛选原因' }).selectOption('SOURCE_SYMLINK_SKIPPED'); await expect(view).toContainText('符号链接');
  await view.getByRole('combobox', { name: '每页文件数' }).selectOption('25'); await expect(view.locator('tbody tr')).toHaveCount(25);
  await view.getByRole('button', { name: '下一页', exact: true }).click(); await view.getByRole('button', { name: '返回源码仓库' }).click(); await expect(view).not.toContainText('config/group-51');
  await page.goBack(); await expect(view.getByRole('combobox', { name: '每页文件数' })).toHaveValue('25'); await expect(view).toContainText('2 / 3');
  await capture(page, 'source-detail-1440-light-controlled');
  const meta = view.getByRole('button', { name: '版本元数据', exact: true }); await meta.click(); await expect(view.locator('app-dialog').filter({ has: page.locator('dialog[open]') })).toContainText(manifest.commitSha); await page.keyboard.press('Escape'); await expect(meta).toBeFocused();
});

for (const mode of ['empty', 'failed', 'forbidden', 'loading', 'conflict']) test(`controlled state ${mode}`, async ({ page }) => {
  await fixture(page, mode);
  await page.goto(mode === 'conflict' ? '/settings/ai/budget' : '/settings/ai/usage');
  if (mode === 'loading') await expect(page.getByRole('status').filter({ hasText: '正在加载调查设置' })).toBeVisible();
  else if (mode === 'conflict') await expect(page.getByRole('alert')).toContainText('冲突');
  else if (mode === 'empty') await expect(page.getByText('暂无持久用量', { exact: true })).toBeVisible();
  else await expect(page.getByRole('alert')).toBeVisible();
  await capture(page, `${mode}-1440-light-controlled`);
});

test('usage unknown detail does not imply measured zero', async ({ page }) => {
  await fixture(page); await page.goto('/settings/ai/usage');
  await page.locator('[data-usage-group="unknown/manual"]').click(); await expect(page.locator('app-dialog').filter({ has: page.locator('dialog[open]') })).toContainText('未计量'); await capture(page, 'usage-unknown-detail-1440-light');
  await page.keyboard.press('Escape'); await page.getByRole('combobox', { name: '每页分组' }).selectOption('5'); await expect(page.locator('[data-usage-group]')).toHaveCount(5); await page.getByRole('button', { name: '下一组页' }).click(); await expect(page.locator('[data-usage-group]')).toHaveCount(1);
});

for (const mode of ['empty', 'loading', 'failed', 'forbidden']) test(`all four governance pages: ${mode}`, async ({ page }) => {
  await fixture(page, mode);
  for (const kind of ['profiles', 'policies', 'budget', 'usage']) {
    await page.goto(`/settings/ai/${kind}`);
    const view = page.locator(kind === 'profiles' ? 'investigation-profiles-page' : 'investigation-governance-page');
    if (mode === 'loading') await expect(view.getByRole('status')).toContainText('正在加载');
    else if (mode === 'empty') await expect(view).toContainText({ profiles: '尚未配置 Profiles', policies: '尚未配置专用服务身份', budget: '尚未初始化冻结预算', usage: '暂无持久用量' }[kind]!);
    else { await expect(view.getByRole('alert')).toBeVisible(); await expect(view.locator('app-data-table')).toHaveCount(0); }
    await capture(page, `${kind}-${mode}-1440-light-controlled`);
  }
});
