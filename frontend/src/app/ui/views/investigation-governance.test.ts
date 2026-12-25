import { afterEach, expect, it, vi } from 'vitest';
import { authFetch } from '../../../api/index.ts';
import { InvestigationGovernancePage } from './investigation-governance.ts';
import { canAccessSettingsItem, settingsItemById } from '../settings-navigation.ts';
import { showToast } from '../components/app-toast-container.js';
import { deferred, jsonResponse } from '../../../testing/test-harness.ts';

vi.mock('../../../api/index.ts', () => ({ authFetch: vi.fn() }));
vi.mock('../components/app-toast-container.js', () => ({ showToast: vi.fn() }));
afterEach(() => { document.body.replaceChildren(); history.replaceState({}, '', '/'); vi.resetAllMocks(); });

const coverage = (type: 'database' | 'server' | 'network_device', extra: Record<string, unknown> = {}) =>
  ({ type, status: 'not_configured', configuredCount: 0, existingCount: 0, permittedCount: 0, typePermission: false, ...extra });
const policies = {
  schemaVersion: 3, source: 'production_composition', originBoundary: 'investigation_engine_persist_only',
  policy: { id: 'database-alert-pilot', version: 1, profileId: 'ops', source: 'database-alert-engine', readonly: true },
  configurationStatus: 'not_configured',
  masterSwitch: { source: 'defaults', status: 'defaulted', enabled: true, severityLevels: ['critical', 'error', 'warning'], timeWindowStart: '00:00', timeWindowEnd: '23:59', instanceWhitelistCount: 0 },
  investigationSwitch: { enabled: false, manualEnabled: false, legacyEnabled: false, source: 'environment' },
  serviceIdentity: { status: 'not_configured', permissionsSufficient: false, missingPermissions: [], instanceScopeSufficient: true },
  resourceCoverage: [coverage('database'), coverage('server'), coverage('network_device')],
  entry: { status: 'not_connected', observedReceiptCount: 0, lastObservedAt: null, witnessTypes: [] },
  receipts: { total: 0, accepted: 0, suppressed: 0, pending: 0, unknown: 0, lastStatus: null, lastReason: null, lastAttemptAt: null },
  execution: { observed: 0, accepted: 0, running: 0, completed: 0, failed: 0, partial: 0, timed_out: 0, cancelled: 0, suppressed: 0, unknown: 0, lastStatus: null, lastAt: null },
  budget: { status: 'uninitialized', quotaReached: false, capacityReached: false, reserveTokens: 32000, admissionReasons: [] },
  automaticAnalysisStatus: 'blocked',
  blockers: [
    { code: 'SERVICE_IDENTITY_NOT_CONFIGURED', layer: 'configuration', remediation: 'deployment_environment' },
    { code: 'RESOURCE_SCOPE_NOT_CONFIGURED', layer: 'configuration', remediation: 'deployment_environment' },
    { code: 'INVESTIGATION_SWITCH_DISABLED', layer: 'switch', remediation: 'deployment_environment' },
    { code: 'BUDGET_UNINITIALIZED', layer: 'budget', remediation: 'budget_settings' },
  ],
} as const;
const unwired = {
  ...policies, configurationStatus: 'configured', automaticAnalysisStatus: 'unverified',
  masterSwitch: { ...policies.masterSwitch, source: 'system_config', status: 'persisted' },
  investigationSwitch: { ...policies.investigationSwitch, enabled: true },
  serviceIdentity: { ...policies.serviceIdentity, status: 'ready', permissionsSufficient: true },
  resourceCoverage: [coverage('database', { status: 'covered', configuredCount: 1, existingCount: 1, permittedCount: 1, typePermission: true }), coverage('server'), coverage('network_device')],
  entry: { status: 'unverified', observedReceiptCount: 0, lastObservedAt: null, witnessTypes: [] },
  budget: { ...policies.budget, status: 'matching' },
  blockers: [{ code: 'ENTRY_NOT_OBSERVED', layer: 'wiring', remediation: 'alert_engine' }],
};
const wired = {
  ...unwired, automaticAnalysisStatus: 'available',
  entry: { status: 'connected', observedReceiptCount: 2, lastObservedAt: '2026-10-26T00:00:00.000Z', witnessTypes: ['database'] },
  receipts: { total: 3, accepted: 1, suppressed: 2, pending: 0, unknown: 0, lastStatus: 'accepted', lastReason: null, lastAttemptAt: '2026-10-26T00:00:00.000Z' },
  execution: { observed: 2, accepted: 0, running: 0, completed: 1, failed: 0, partial: 0, timed_out: 0, cancelled: 1, suppressed: 1, unknown: 0, lastStatus: 'cancelled', lastAt: '2026-10-26T00:01:00.000Z' },
  budget: { ...unwired.budget, capacityReached: false, admissionReasons: [] }, blockers: [],
};

const admissionPolicy = { maxConcurrent: 4, manualReserved: 1, maxPerResourceConcurrent: 2, maxAutomaticRequestsPerHour: 20, maxAutomaticTokensPerDay: 5000000, maxTotalTokensPerDay: 5000000 };
const budgetFacts = { schemaVersion: 1, source: 'investigationBudgetConfiguration', policy: { ...admissionPolicy }, persistedPolicy: null, admissionStatus: 'uninitialized', automaticTriggerStatus: 'not_connected', window: 'UTC_admission_day_and_hour', profileLimitsSource: '/api/investigation-profiles', domain: 'investigation-v1:v2', admissionRevision: 2, policySource: 'settings' };
const runtime = { contextWindowTokens: 1000000, outputTokens: 393216, summaryOutputTokens: 393216, maxExecutionTokens: 1000000 };
const profileLimits = { deadlineMs: 600000, maxToolCalls: 36, maxProviderAttempts: 8, maxRows: 200, maxBytes: 128000, maxWindowMs: 3600000 };
const effectiveView = {
  schemaVersion: 1, source: 'settings',
  effective: { schemaVersion: 1, version: 3, runtime, profileLimits, admission: { revision: 2, policy: admissionPolicy }, updatedAt: '2026-10-25T00:00:00.000Z' },
  defaults: { schemaVersion: 1, version: 0, runtime, profileLimits, admission: { revision: 2, policy: admissionPolicy }, updatedAt: '2026-10-25T00:00:00.000Z' },
  provider: { model: 'deepseek-v4-flash', contextWindowTokens: 1000000, maxOutputTokens: 393216, preferredOutputTokens: 393216, source: 'configuration' },
  capabilityVerified: true, admission: { domain: 'investigation-v1:v2', revision: 2, source: 'settings' },
};

async function mount(kind: 'policies' | 'budget' | 'usage' = 'policies', permissions = ['ai:view', 'config:manage']) {
  const el = new InvestigationGovernancePage(); el.kind = kind; el.permissions = new Set(permissions);
  document.body.append(el); await el.updateComplete;
  return el;
}
async function mountPolicies(body: unknown) {
  vi.mocked(authFetch).mockResolvedValue(jsonResponse(body));
  const el = await mount();
  await vi.waitFor(() => expect((el as any).facts).not.toBeNull());
  await el.updateComplete;
  return el;
}
async function mountedBudget() {
  vi.mocked(authFetch).mockImplementation(async (url: any) => jsonResponse(String(url).includes('/effective') ? effectiveView : budgetFacts));
  const el = await mount('budget');
  await vi.waitFor(() => expect((el as any).budget).not.toBeNull());
  await el.updateComplete;
  return el;
}

it('renders policy states (unconfigured, unwired, wired, non-completed terminals, blocked reserve) and routes remediation links', async () => {
  const p1 = await mountPolicies(policies);
  const t1 = p1.shadowRoot!.textContent!;
  for (const s of ['尚未配置', '尚未接入', '尚未配置专用服务身份', '数据库', '服务器', '网络设备']) expect(t1).toContain(s);
  expect(p1.shadowRoot!.querySelectorAll('[data-blocker]')).toHaveLength(4);
  expect(p1.shadowRoot!.querySelector('app-data-table')).not.toBeNull();
  const navigated = vi.fn(); window.addEventListener('popstate', navigated, { once: true });
  p1.shadowRoot!.querySelector<HTMLButtonElement>('[data-remediation="analysis_settings"]')!.click();
  expect([location.pathname, navigated.mock.calls.length]).toEqual(['/settings/ai/policies', 1]);
  p1.shadowRoot!.querySelector<HTMLButtonElement>('[data-remediation="budget_settings"]')!.click();
  expect(location.pathname).toBe('/settings/ai/budget');
  p1.remove();

  const p2 = await mountPolicies(unwired);
  expect([...p2.shadowRoot!.querySelectorAll('stat-card')].map((c: any) => c.value)).toContain('待验证入口');
  expect(p2.shadowRoot!.textContent).toMatch(/自动分析待验证入口.*未观察到持久入口证据/s);
  expect(p2.shadowRoot!.textContent).not.toContain('自动分析已就绪');
  expect(p2.shadowRoot!.querySelector('[data-blocker="ENTRY_NOT_OBSERVED"]')).not.toBeNull();
  p2.remove();

  const p3 = await mountPolicies(wired);
  for (const s of ['已确认入口接线', '历史回执（全部告警）', '最近执行结果', '已完成', '已取消', '准入抑制', '数据库']) expect(p3.shadowRoot!.textContent).toContain(s);
  expect(p3.shadowRoot!.querySelectorAll('[data-blocker]')).toHaveLength(0);
  p3.remove();

  const p4 = await mountPolicies({ ...wired, execution: { ...wired.execution, completed: 0, partial: 1, timed_out: 1, lastStatus: 'timed_out', lastAt: '2026-10-26T00:02:00.000Z' } });
  for (const s of ['执行超时', '部分完成', '工作流任务完成不代表调查成功']) expect(p4.shadowRoot!.textContent).toContain(s);
  p4.remove();

  const p5 = await mountPolicies({
    ...wired, automaticAnalysisStatus: 'blocked',
    budget: { ...wired.budget, quotaReached: true, capacityReached: true, admissionReasons: ['AUTOMATIC_DAILY_TOKENS', 'GLOBAL_CONCURRENCY'] },
    blockers: [{ code: 'BUDGET_QUOTA_REACHED', layer: 'budget', remediation: 'budget_settings' }, { code: 'BUDGET_CAPACITY_REACHED', layer: 'budget', remediation: 'budget_settings' }],
  });
  for (const s of ['32,000', '余额不足以容纳一次预留', '全局并发当前已满（瞬时）']) expect(p5.shadowRoot!.textContent).toContain(s);
  expect(p5.shadowRoot!.querySelector('[data-blocker="BUDGET_CAPACITY_REACHED"]')).not.toBeNull();
});

it.each(['budget', 'usage'] as const)('%s requires BOTH permissions for navigation and direct component access', async kind => {
  for (const codes of [[], ['ai:view'], ['config:manage']]) {
    expect(canAccessSettingsItem(settingsItemById(kind)!, new Set(codes))).toBe(false);
    const el = await mount(kind, codes); await el.updateComplete;
    expect(vi.mocked(authFetch)).not.toHaveBeenCalled(); el.remove();
  }
  expect(canAccessSettingsItem(settingsItemById(kind)!, new Set(['ai:view', 'config:manage']))).toBe(true);
  expect(canAccessSettingsItem(settingsItemById(kind)!, new Set(['admin:*']))).toBe(true);
  expect(canAccessSettingsItem(settingsItemById(kind)!, null)).toBe(false);
});

it.each([401, 403, 503])('HTTP %s clears old facts instead of showing fake current totals', async status => {
  const el = await mountPolicies(policies);
  vi.mocked(authFetch).mockResolvedValue(jsonResponse({}, status));
  await (el as any).load(); await el.updateComplete;
  expect((el as any).facts).toBeNull();
  expect(el.shadowRoot!.textContent).toContain(status === 401 ? '登录已失效' : status === 403 ? '无权访问' : '暂不可用');
});

it('edits effective budget with version/domain rotation, validates inputs, handles 409 conflicts, and discards expired late saves', async () => {
  const setField = async (el: InvestigationGovernancePage, idx: number, val: string) => {
    const inp = el.shadowRoot!.querySelectorAll<HTMLInputElement>('app-form-field input')[idx];
    inp.value = val; inp.dispatchEvent(new Event('input', { bubbles: true })); await el.updateComplete;
  };

  // Save runtime edit with expectedVersion
  const b1 = await mountedBudget();
  expect(b1.shadowRoot!.textContent).toContain('有效预算（可编辑）');
  expect(b1.shadowRoot!.querySelectorAll<HTMLInputElement>('app-form-field input')[0].value).toBe('1000000');
  await setField(b1, 0, '500000');
  vi.mocked(authFetch).mockImplementation(async (_u, init: any) => {
    expect(JSON.parse(init.body)).toMatchObject({ expectedVersion: 3, runtime: { contextWindowTokens: 500000 }, admissionPolicy });
    return jsonResponse({ ...effectiveView, effective: { ...effectiveView.effective, version: 4, runtime: { ...runtime, contextWindowTokens: 500000 } } });
  });
  await (b1 as any).saveBudget();
  expect((b1 as any).budget.effective.version).toBe(4);
  expect(showToast).toHaveBeenCalledWith(expect.stringContaining('有效预算已保存'), 'success');
  b1.remove();

  // Admission-only edit rotates ledger domain
  vi.resetAllMocks();
  const b2 = await mountedBudget();
  await setField(b2, 15, '8000000');
  expect(b2.shadowRoot!.textContent).toContain('保存后轮换账本域');
  vi.mocked(authFetch).mockImplementation(async (_u, init: any) => {
    expect(JSON.parse(init.body).admissionPolicy).toMatchObject({ maxTotalTokensPerDay: 8000000, maxAutomaticTokensPerDay: 5000000 });
    return jsonResponse({ ...effectiveView, effective: { ...effectiveView.effective, version: 4, admission: { revision: 3, policy: { ...admissionPolicy, maxTotalTokensPerDay: 8000000 } } }, admission: { domain: 'investigation-v1:v3', revision: 3, source: 'settings' } });
  });
  await (b2 as any).saveBudget();
  expect((b2 as any).budget.admission).toEqual({ domain: 'investigation-v1:v3', revision: 3, source: 'settings' });
  expect(showToast).toHaveBeenCalledWith(expect.stringContaining('investigation-v1:v3'), 'success');
  b2.remove();

  // Client validation (conflicting admission & invalid window) + 409 conflict + duplicate/late save after session expiry
  vi.resetAllMocks();
  const b3 = await mountedBudget();
  await setField(b3, 11, '9'); await (b3 as any).saveBudget();
  expect((b3 as any).budgetFieldErrors.manualReserved).toContain('全局并发');
  await setField(b3, 11, '1'); await setField(b3, 0, '100'); await (b3 as any).saveBudget();
  expect((b3 as any).budgetFieldErrors.contextWindowTokens).toContain('1024');
  expect([vi.mocked(authFetch).mock.calls.length, (b3 as any).budget.effective.version]).toEqual([2, 3]);
  await setField(b3, 0, '1000000');
  vi.mocked(authFetch).mockResolvedValueOnce(jsonResponse({ error: 'INVESTIGATION_BUDGET_CONFLICT' }, 409));
  await (b3 as any).saveBudget();
  expect((b3 as any).budgetError).toContain('已被他人修改');
  expect((b3 as any).budget.effective.version).toBe(3);

  const d = deferred<Response>();
  vi.mocked(authFetch).mockImplementation(() => d.promise);
  const saving = (b3 as any).saveBudget(); await (b3 as any).saveBudget();
  expect(vi.mocked(authFetch)).toHaveBeenCalledTimes(4);
  window.dispatchEvent(new Event('slide-session-expired'));
  d.resolve(jsonResponse(effectiveView)); await saving; await b3.updateComplete;
  expect([b3.shadowRoot!.querySelector('[data-budget="editor"]'), (b3 as any).budget]).toEqual([null, null]);
  expect(showToast).not.toHaveBeenCalled();
});

it('renders token-only usage groups and single-request reconciliation without monetary fields', async () => {
  vi.mocked(authFetch).mockResolvedValue(jsonResponse({
    schemaVersion: 1, total: 3, groupCount: 2,
    counts: { reserved: 0, sent: 0, settled: 2, unknown: 1, cancelled: 0 },
    knownUsageCount: 2, unknownUsageCount: 1, pendingUsageCount: 0,
    reservedTokens: 3000, outstandingTokens: 1000, settledTokens: 120,
    items: [
      { state: 'settled', mode: 'manual', count: 2, knownUsageCount: 2, unknownUsageCount: 0, pendingUsageCount: 0, knownInputTokens: 100, knownCachedInputTokens: 40, knownOutputTokens: 20, reservedTokens: 2000, outstandingTokens: 0, settledTokens: 120 },
      { state: 'unknown', mode: 'automatic', count: 1, knownUsageCount: 0, unknownUsageCount: 1, pendingUsageCount: 0, knownInputTokens: 0, knownCachedInputTokens: 0, knownOutputTokens: 0, reservedTokens: 1000, outstandingTokens: 1000, settledTokens: 0 },
    ],
    nextOffset: null,
    reconciliation: {
      requestId: '00000000-0000-4000-8000-000000000001', operationId: 'request:00000000-0000-4000-8000-000000000001',
      state: 'settled', mode: 'manual', reservedTokens: 1000, chargedTokens: 120, usageStatus: 'available',
      knownUsage: { inputTokens: 100, cachedInputTokens: 40, outputTokens: 20 }, providerPending: false, pendingOperationId: null,
      settledAt: '2026-10-25T00:01:00.000Z', createdAt: '2026-10-25T00:00:00.000Z',
    },
  }));
  const el = await mount('usage');
  await vi.waitFor(() => expect((el as any).facts).not.toBeNull());
  await el.updateComplete;
  const text = el.shadowRoot!.textContent!;
  expect(text).toContain('120'); expect(text).toContain('1,000');
  expect(text).not.toContain('精确成本值'); expect(text).not.toContain('缺费率');
  expect(el.shadowRoot!.querySelector('[data-usage-group="settled/manual"]')).not.toBeNull();
  expect(el.shadowRoot!.querySelector('[data-usage-group="unknown/automatic"]')).not.toBeNull();
});

it.each(['slide-session-expired', 'slide-permissions-loaded', 'disconnect', 'kind', 'refresh'] as const)('%s rejects a delayed successful read', async boundary => {
  const deliveries: Array<(response: Response) => void> = [];
  vi.mocked(authFetch).mockImplementation(() => new Promise(resolve => deliveries.push(resolve)));
  const el = await mount(); await vi.waitFor(() => expect(deliveries.length).toBe(1));
  if (boundary === 'disconnect') el.remove();
  else if (boundary === 'kind') { el.kind = 'budget'; await el.updateComplete; }
  else if (boundary === 'refresh') void (el as any).load();
  else window.dispatchEvent(new CustomEvent(boundary, { detail: { permissions: [] } }));
  deliveries[0](jsonResponse(policies)); await new Promise(r => setTimeout(r, 0)); await el.updateComplete;
  expect((el as any).facts).toBeNull();
  for (const deliver of deliveries.slice(1)) deliver(jsonResponse({}, 503));
});
