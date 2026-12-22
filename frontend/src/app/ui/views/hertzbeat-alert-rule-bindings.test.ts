import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  authFetch: vi.fn(),
  toast: vi.fn(),
}));

vi.mock('../../../api/index.js', () => ({ authFetch: mocks.authFetch }));
vi.mock('../components/app-toast-container.js', () => ({ showToast: mocks.toast }));

import './hertzbeat-alert-rule-bindings.ts';
import type { AlertRuleBindingsDto, HertzbeatAlertRuleBindings } from './hertzbeat-alert-rule-bindings.ts';
import {
  MAX_ALERT_RULE_BINDING_ITEMS,
  MAX_VERIFIED_FROM_MS,
  areAlertRuleBindingsEqual,
  canonicalizeAlertRuleBindings,
  extractMonitorHints,
  formatAlertRuleBindingsError,
  formatMsDisplay,
  formatMsForDateTimeLocal,
  getAlertMetricsForApp,
  isMetricKnownForApp,
  isValidAlertRuleBindingsDto,
  mergeMonitorHints,
  parseDateTimeLocalToMs,
  parsePositiveSafeInt,
  validateAlertRuleBindingDraft,
  validateAlertRuleBindingsList,
} from './hertzbeat-alert-rule-bindings-catalog.ts';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function flush(el: HTMLElement & { updateComplete: Promise<unknown> }): Promise<void> {
  await el.updateComplete;
  await new Promise((resolve) => setTimeout(resolve, 0));
  await el.updateComplete;
}

const sampleA = { ruleId: 10, monitorId: 101, metricId: 'mysql.availability', verifiedFromMs: 1_700_000_000_000 };
const sampleB = { ruleId: 2, monitorId: 102, metricId: 'linux.cpu.usage', verifiedFromMs: 1_710_000_000_000 };

describe('hertzbeat-alert-rule-bindings-catalog', () => {
  it('exposes exact alert metrics for all 9 Tier 1 apps including ubuntu/centos availability', () => {
    expect(getAlertMetricsForApp('mysql').map((m) => m.id)).toEqual([
      'mysql.availability',
      'mysql.threads.connected',
      'mysql.threads.running',
    ]);
    expect(getAlertMetricsForApp('ubuntu').map((m) => m.id)).toEqual([
      'ubuntu.availability',
      'linux.disk.usage-by-mount',
      'linux.cpu.usage',
      'linux.memory.usage',
    ]);
    expect(getAlertMetricsForApp('centos').map((m) => m.id)).toEqual([
      'centos.availability',
      'linux.disk.usage-by-mount',
      'linux.cpu.usage',
      'linux.memory.usage',
    ]);
    expect(getAlertMetricsForApp('huawei_switch').map((m) => m.id)).toContain('huawei_switch.availability');
    expect(getAlertMetricsForApp('snmp_if_mib').map((m) => m.id)).toContain('snmp.if-mib.interface-oper-state');
    expect(isMetricKnownForApp('ubuntu', 'ubuntu.availability')).toBe(true);
    expect(isMetricKnownForApp('ubuntu', 'mysql.availability')).toBe(false);
    expect(isMetricKnownForApp('unknown_app', 'anything.custom')).toBe(true);
  });

  it('validates positive integers, metricId syntax, timestamp bounds, and duplicates', () => {
    expect(parsePositiveSafeInt('1')).toBe(1);
    expect(parsePositiveSafeInt('0')).toBeNull();
    expect(parsePositiveSafeInt('-5')).toBeNull();
    expect(parsePositiveSafeInt('1.5')).toBeNull();
    expect(parsePositiveSafeInt('01')).toBeNull();
    expect(parsePositiveSafeInt('999999999999999999999')).toBeNull();

    const bad = validateAlertRuleBindingDraft(
      { ruleId: '0', monitorId: 'abc', metricId: 'INVALID_UPPER', verifiedFromMs: String(MAX_VERIFIED_FROM_MS + 1) },
      [],
    );
    expect(bad.item).toBeNull();
    expect(bad.errors.ruleId).toBeTruthy();
    expect(bad.errors.monitorId).toBeTruthy();
    expect(bad.errors.metricId).toBeTruthy();
    expect(bad.errors.verifiedFromMs).toBeTruthy();

    const dup = validateAlertRuleBindingDraft(
      { ruleId: '10', monitorId: '101', metricId: 'mysql.threads.connected', verifiedFromMs: '1700000000000' },
      [sampleA],
    );
    expect(dup.item).toBeNull();
    expect(dup.errors.duplicate).toContain('ruleId: 10');

    // Editing the same row keeps its own (ruleId, monitorId) valid.
    const selfEdit = validateAlertRuleBindingDraft(
      { ruleId: '10', monitorId: '101', metricId: 'mysql.threads.connected', verifiedFromMs: '1700000000000' },
      [sampleA],
      0,
    );
    expect(selfEdit.item).toEqual({
      ruleId: 10,
      monitorId: 101,
      metricId: 'mysql.threads.connected',
      verifiedFromMs: 1_700_000_000_000,
    });
  });

  it('canonicalizes order, checks equality, enforces 100-item cap, and validates DTO shape', () => {
    expect(canonicalizeAlertRuleBindings([sampleA, sampleB])).toEqual([sampleB, sampleA]);
    expect(areAlertRuleBindingsEqual([sampleA, sampleB], [sampleB, sampleA])).toBe(true);
    expect(areAlertRuleBindingsEqual([sampleA], [])).toBe(false);

    const tooMany = Array.from({ length: MAX_ALERT_RULE_BINDING_ITEMS + 1 }, (_, i) => ({
      ruleId: i + 1,
      monitorId: 100,
      metricId: 'mysql.availability',
      verifiedFromMs: 1,
    }));
    expect(validateAlertRuleBindingsList(tooMany)).toContain('最多支持 100 条');
    expect(validateAlertRuleBindingsList([sampleA, sampleA])).toContain('重复');

    expect(isValidAlertRuleBindingsDto({ items: [sampleA], source: 'db', hasDbOverride: true })).toBe(true);
    expect(isValidAlertRuleBindingsDto({ items: [], source: 'invalid', hasDbOverride: false })).toBe(false);
    expect(isValidAlertRuleBindingsDto({ items: [{ ...sampleA, ruleId: 0 }], source: 'db', hasDbOverride: true })).toBe(false);
    expect(isValidAlertRuleBindingsDto(null)).toBe(false);
  });

  it('maps all backend error codes and status-specific invalid variants', () => {
    expect(formatAlertRuleBindingsError('HERTZBEAT_ALERT_RULE_BINDINGS_INVALID', 400, 'save')).toContain('格式无效');
    expect(formatAlertRuleBindingsError('HERTZBEAT_ALERT_RULE_BINDINGS_INVALID', 503, 'load')).toContain('损坏');
    expect(formatAlertRuleBindingsError('HERTZBEAT_ALERT_RULE_BINDINGS_INVALID', 503, 'reset')).toContain('SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS');
    expect(formatAlertRuleBindingsError('HERTZBEAT_ALERT_RULE_BINDINGS_INVALID', 503, 'save')).toContain('SLIDE_HERTZBEAT_PLATFORM_ALERTS');
    expect(formatAlertRuleBindingsError('HERTZBEAT_ALERT_RULE_BINDINGS_DUPLICATE', 400, 'save')).toContain('重复');
    expect(formatAlertRuleBindingsError('HERTZBEAT_ALERT_RULE_METRIC_INVALID', 400, 'save')).toContain('应用类型');
    expect(formatAlertRuleBindingsError('HERTZBEAT_ALERT_RULE_BINDINGS_CONFLICT', 400, 'save')).toContain('冲突');
    expect(formatAlertRuleBindingsError('HERTZBEAT_ALERT_RULE_BINDINGS_MONITOR_UNKNOWN', 400, 'save')).toContain('monitorId');
    expect(formatAlertRuleBindingsError('HERTZBEAT_ALERT_RULE_BINDINGS_METRIC_UNKNOWN', 400, 'save')).toContain('metricId');
    expect(formatAlertRuleBindingsError('HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE', 503, 'load')).toContain('存储');
    expect(formatAlertRuleBindingsError('FORBIDDEN', 403, 'save')).toContain('无权');
    expect(formatAlertRuleBindingsError(undefined, 429, 'save')).toContain('频繁');
  });

  it('converts timestamps and extracts/merges managed monitor hints', () => {
    const dt = formatMsForDateTimeLocal(1_700_000_000_000);
    expect(dt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
    expect(parseDateTimeLocalToMs(dt)).toBe(1_700_000_000_000);
    expect(formatMsDisplay(1_700_000_000_000)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

    const dbHints = extractMonitorHints([
      { id: 1, name: 'prod-mysql', host: '10.0.0.1', port: 3306, hertzbeat: { monitorId: 101, app: 'mysql', syncStatus: 'synced' } },
      { id: 2, name: 'unbound', host: '10.0.0.9', port: 3306, hertzbeat: { monitorId: null, app: 'mysql', syncStatus: 'none' } },
    ], 'instance');
    const srvHints = extractMonitorHints([
      { id: 3, label: 'web-01', host: '10.0.0.2', port: 22, hertzbeat: { monitorId: 102, app: 'ubuntu', syncStatus: 'synced' } },
    ], 'server');
    const merged = mergeMonitorHints([dbHints, srvHints]);
    expect(merged.map((m) => m.monitorId)).toEqual([101, 102]);
    expect(merged[0].endpoint).toBe('10.0.0.1:3306');
    expect(merged[1].app).toBe('ubuntu');
  });
});

describe('hertzbeat-alert-rule-bindings component', () => {
  beforeEach(() => {
    mocks.authFetch.mockReset();
    mocks.toast.mockReset();
    document.body.innerHTML = '';
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  function setupRouteMock(handlers: {
    getBindings?: () => Promise<Response> | Response;
    putBindings?: (body: unknown) => Promise<Response> | Response;
    deleteBindings?: () => Promise<Response> | Response;
    instances?: unknown[];
    servers?: unknown[];
    devices?: unknown[];
  }) {
    mocks.authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url === '/api/monitoring/hertzbeat/alert-rule-bindings') {
        if (method === 'GET') {
          return handlers.getBindings
            ? handlers.getBindings()
            : jsonResponse(200, { items: [], source: 'none', hasDbOverride: false });
        }
        if (method === 'PUT') {
          const parsed = init?.body ? JSON.parse(String(init.body)) : null;
          return handlers.putBindings
            ? handlers.putBindings(parsed)
            : jsonResponse(200, { items: parsed?.items ?? [], source: 'db', hasDbOverride: true });
        }
        if (method === 'DELETE') {
          return handlers.deleteBindings
            ? handlers.deleteBindings()
            : jsonResponse(200, { items: [], source: 'none', hasDbOverride: false });
        }
      }
      if (url === '/api/database/instances') return jsonResponse(200, handlers.instances ?? []);
      if (url === '/api/servers') return jsonResponse(200, handlers.servers ?? []);
      if (url === '/api/network-devices') return jsonResponse(200, handlers.devices ?? []);
      return jsonResponse(404, { error: 'NOT_FOUND' });
    });
  }

  async function mountPanel(permissions: string[]): Promise<HertzbeatAlertRuleBindings> {
    const el = document.createElement('hertzbeat-alert-rule-bindings') as HertzbeatAlertRuleBindings;
    el.permissions = new Set(permissions);
    document.body.append(el);
    await flush(el);
    return el;
  }

  it('renders read-only view for config:view without edit/reset actions and skips resource calls without resource perms', async () => {
    setupRouteMock({
      getBindings: () => jsonResponse(200, { items: [sampleA], source: 'env', hasDbOverride: false } satisfies AlertRuleBindingsDto),
    });
    const panel = await mountPanel(['config:view']);
    const root = panel.shadowRoot!;

    expect(root.textContent).toContain('环境变量回退');
    expect(root.textContent).toContain('hasDbOverride = false');
    expect(root.textContent).toContain('mysql.availability');
    expect(root.querySelector('button[data-action="add-binding"]')).toBeNull();
    expect(root.querySelector('button[data-action="edit-binding"]')).toBeNull();
    expect(root.querySelector('button[data-action="delete-binding"]')).toBeNull();
    expect(root.querySelector('button[data-action="save-bindings"]')).toBeNull();
    expect(root.querySelector('button[data-action="reset-bindings"]')).toBeNull();

    const calledUrls = mocks.authFetch.mock.calls.map(([u]) => String(u));
    expect(calledUrls).toEqual(['/api/monitoring/hertzbeat/alert-rule-bindings']);
  });

  it('loads managed monitor hints when resource permissions exist, enriches table, and supports add/edit/delete/save', async () => {
    let savedPayload: unknown = null;
    setupRouteMock({
      getBindings: () => jsonResponse(200, { items: [sampleA], source: 'db', hasDbOverride: true }),
      putBindings: (body) => {
        savedPayload = body;
        const items = (body as { items: typeof sampleA[] }).items;
        return jsonResponse(200, { items: canonicalizeAlertRuleBindings(items), source: 'db', hasDbOverride: true });
      },
      instances: [
        { id: 1, name: 'prod-mysql', host: '10.0.0.1', port: 3306, hertzbeat: { monitorId: 101, app: 'mysql', syncStatus: 'synced' } },
      ],
      servers: [
        { id: 2, label: 'app-node-1', host: '10.0.0.2', port: 22, hertzbeat: { monitorId: 102, app: 'ubuntu', syncStatus: 'synced' } },
      ],
    });

    const panel = await mountPanel(['config:manage', 'instance:view', 'servers:view']);
    const root = panel.shadowRoot!;
    expect(root.textContent).toContain('数据库覆盖');
    expect(root.textContent).toContain('prod-mysql');

    // Open Add dialog and use quick-select monitor -> auto fills ubuntu.availability
    root.querySelector<HTMLButtonElement>('button[data-action="add-binding"]')!.click();
    await panel.updateComplete;

    const monitorSelect = root.querySelector<HTMLSelectElement>('select[aria-label="快捷选择监控任务"]')!;
    monitorSelect.value = '102';
    monitorSelect.dispatchEvent(new Event('change'));
    await panel.updateComplete;

    expect(root.querySelector<HTMLInputElement>('input[aria-label="监控任务 ID"]')!.value).toBe('102');
    expect(root.querySelector<HTMLInputElement>('input[aria-label="指标 ID"]')!.value).toBe('ubuntu.availability');

    // Attempt duplicate (ruleId=10, monitorId=101) validation first
    const ruleInput = root.querySelector<HTMLInputElement>('input[aria-label="告警规则 ID"]')!;
    const monitorInput = root.querySelector<HTMLInputElement>('input[aria-label="监控任务 ID"]')!;
    ruleInput.value = '10';
    ruleInput.dispatchEvent(new Event('input'));
    monitorInput.value = '101';
    monitorInput.dispatchEvent(new Event('input'));
    await panel.updateComplete;
    root.querySelector<HTMLButtonElement>('button[data-action="confirm-edit"]')!.click();
    await panel.updateComplete;
    expect(root.textContent).toContain('已存在相同的绑定组合');

    // Fix to valid new item (ruleId=2, monitorId=102, metricId=linux.cpu.usage)
    ruleInput.value = '2';
    ruleInput.dispatchEvent(new Event('input'));
    monitorInput.value = '102';
    monitorInput.dispatchEvent(new Event('input'));
    const metricSelect = root.querySelector<HTMLSelectElement>('select[aria-label="快捷选择常用指标"]')!;
    metricSelect.value = 'linux.cpu.usage';
    metricSelect.dispatchEvent(new Event('change'));
    const tsInput = root.querySelector<HTMLInputElement>('input[aria-label="生效起始时间戳（ms）"]')!;
    tsInput.value = '1710000000000';
    tsInput.dispatchEvent(new Event('input'));
    await panel.updateComplete;

    root.querySelector<HTMLButtonElement>('button[data-action="confirm-edit"]')!.click();
    await panel.updateComplete;
    expect(root.querySelectorAll('tbody tr')).toHaveLength(2);

    // Edit first row (ruleId=2) metric to ubuntu.availability
    root.querySelectorAll<HTMLButtonElement>('button[data-action="edit-binding"]')[0]!.click();
    await panel.updateComplete;
    const editMetric = root.querySelector<HTMLInputElement>('input[aria-label="指标 ID"]')!;
    editMetric.value = 'ubuntu.availability';
    editMetric.dispatchEvent(new Event('input'));
    await panel.updateComplete;
    root.querySelector<HTMLButtonElement>('button[data-action="confirm-edit"]')!.click();
    await panel.updateComplete;

    // Save PUT
    root.querySelector<HTMLButtonElement>('button[data-action="save-bindings"]')!.click();
    await flush(panel);
    expect(savedPayload).toEqual({
      items: [
        { ruleId: 2, monitorId: 102, metricId: 'ubuntu.availability', verifiedFromMs: 1_710_000_000_000 },
        sampleA,
      ],
    });
    expect(mocks.toast).toHaveBeenCalledWith('告警规则绑定已保存（共 2 条）', 'success');
  });

  it('supports explicit empty-array save {"items":[]} to override env fallback and two-step confirm reset via DELETE', async () => {
    let putBody: unknown = null;
    let deleteCount = 0;
    setupRouteMock({
      getBindings: () => jsonResponse(200, { items: [sampleA], source: 'env', hasDbOverride: false }),
      putBindings: (body) => {
        putBody = body;
        return jsonResponse(200, { items: [], source: 'db', hasDbOverride: true });
      },
      deleteBindings: () => {
        deleteCount += 1;
        return jsonResponse(200, { items: [sampleA], source: 'env', hasDbOverride: false });
      },
    });

    const panel = await mountPanel(['admin:*']);
    const root = panel.shadowRoot!;

    // Reset button is disabled when hasDbOverride is false
    expect(root.querySelector<HTMLButtonElement>('button[data-action="reset-bindings"]')!.disabled).toBe(true);

    // Clear draft -> shows dirty empty override banner and button "保存空列表覆盖"
    root.querySelector<HTMLButtonElement>('button[data-action="clear-draft"]')!.click();
    await panel.updateComplete;
    const saveBtn = root.querySelector<HTMLButtonElement>('button[data-action="save-bindings"]')!;
    expect(saveBtn.textContent).toContain('保存空列表覆盖');
    expect(saveBtn.disabled).toBe(false);

    saveBtn.click();
    await flush(panel);
    expect(putBody).toEqual({ items: [] });
    expect(root.textContent).toContain('空列表覆盖');
    expect(root.textContent).toContain('已配置数据库空列表覆盖');
    expect(mocks.toast).toHaveBeenCalledWith('已保存数据库空列表覆盖（环境变量回退已停用）', 'success');

    // Now reset button is enabled -> click opens confirm dialog; cancel sends NO DELETE
    const resetBtn = root.querySelector<HTMLButtonElement>('button[data-action="reset-bindings"]')!;
    expect(resetBtn.disabled).toBe(false);
    resetBtn.click();
    await panel.updateComplete;
    expect(root.querySelector('app-dialog')?.getAttribute('title')).toBe('确认恢复环境变量回退');
    root.querySelector<HTMLButtonElement>('button[data-action="cancel-reset"]')!.click();
    await panel.updateComplete;
    expect(deleteCount).toBe(0);

    // Re-open and confirm DELETE
    resetBtn.click();
    await panel.updateComplete;
    root.querySelector<HTMLButtonElement>('button[data-action="confirm-reset"]')!.click();
    await flush(panel);
    expect(deleteCount).toBe(1);
    expect(root.textContent).toContain('环境变量回退');
    expect(root.querySelectorAll('tbody tr')).toHaveLength(1);
    expect(mocks.toast).toHaveBeenCalledWith('已清除数据库覆盖，恢复环境变量回退', 'success');
  });

  it.each([
    { code: 'HERTZBEAT_ALERT_RULE_BINDINGS_INVALID', status: 400, expected: '格式无效' },
    { code: 'HERTZBEAT_ALERT_RULE_BINDINGS_DUPLICATE', status: 400, expected: '重复' },
    { code: 'HERTZBEAT_ALERT_RULE_METRIC_INVALID', status: 400, expected: '应用类型' },
    { code: 'HERTZBEAT_ALERT_RULE_BINDINGS_CONFLICT', status: 400, expected: '冲突' },
    { code: 'HERTZBEAT_ALERT_RULE_BINDINGS_MONITOR_UNKNOWN', status: 400, expected: 'monitorId' },
    { code: 'HERTZBEAT_ALERT_RULE_BINDINGS_METRIC_UNKNOWN', status: 400, expected: 'metricId' },
    { code: 'HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE', status: 503, expected: '存储' },
    { code: 'FORBIDDEN', status: 403, expected: '无权' },
  ])('maps backend save error $code ($status) honestly without clearing draft', async ({ code, status, expected }) => {
    setupRouteMock({
      getBindings: () => jsonResponse(200, { items: [sampleA], source: 'env', hasDbOverride: false }),
      putBindings: () => jsonResponse(status, { error: code }),
    });
    const panel = await mountPanel(['config:manage']);
    const root = panel.shadowRoot!;

    root.querySelector<HTMLButtonElement>('button[data-action="save-bindings"]')!.click();
    await flush(panel);

    const alert = root.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain(expected);
    // Draft stays intact so operator can fix and retry
    expect(root.querySelectorAll('tbody tr')).toHaveLength(1);
  });

  it('never disguises GET failure as empty state, supports retry, and offers guarded recovery for 503 invalid JSON', async () => {
    let phase: 'unavailable' | 'corrupt' | 'ok' = 'unavailable';
    let recoveredEmpty = false;
    setupRouteMock({
      getBindings: () => {
        if (phase === 'unavailable') return jsonResponse(503, { error: 'HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE' });
        if (phase === 'corrupt') return jsonResponse(503, { error: 'HERTZBEAT_ALERT_RULE_BINDINGS_INVALID' });
        return jsonResponse(200, { items: [], source: 'none', hasDbOverride: false });
      },
      putBindings: (body) => {
        recoveredEmpty = JSON.stringify(body) === JSON.stringify({ items: [] });
        return jsonResponse(200, { items: [], source: 'db', hasDbOverride: true });
      },
    });

    const panel = await mountPanel(['admin:*']);
    const root = panel.shadowRoot!;

    // 503 unavailable -> shows alert, NO empty-state, NO save button, NO recovery box
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('无法访问告警规则绑定存储');
    expect(root.querySelector('app-empty-state')).toBeNull();
    expect(root.querySelector('button[data-action="save-bindings"]')).toBeNull();
    expect(root.querySelector('button[data-action="recover-empty"]')).toBeNull();

    // Retry with 503 corrupt -> shows corrupt alert AND guarded recovery actions for admin
    phase = 'corrupt';
    root.querySelector<HTMLButtonElement>('button[data-action="retry-bindings"]')!.click();
    await flush(panel);
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('格式损坏');
    expect(root.querySelector('app-empty-state')).toBeNull();
    expect(root.querySelector('button[data-action="recover-empty"]')).not.toBeNull();

    // Confirm recover empty -> sends PUT {"items":[]} and restores clean DB empty override
    root.querySelector<HTMLButtonElement>('button[data-action="recover-empty"]')!.click();
    await panel.updateComplete;
    root.querySelector<HTMLButtonElement>('button[data-action="confirm-recover-empty"]')!.click();
    await flush(panel);
    expect(recoveredEmpty).toBe(true);
    expect(root.textContent).toContain('已配置数据库空列表覆盖');
  });

  it('validates invalid dialog inputs, supports fill-now/discard/app-metric warning, enforces 100-item cap, and handles DELETE 503 malformed env', async () => {
    const ninetyNine = Array.from({ length: 99 }, (_, i) => ({
      ruleId: i + 1,
      monitorId: 101,
      metricId: 'mysql.availability',
      verifiedFromMs: 1_700_000_000_000,
    }));
    setupRouteMock({
      getBindings: () => jsonResponse(200, { items: ninetyNine, source: 'db', hasDbOverride: true }),
      deleteBindings: () => jsonResponse(503, { error: 'HERTZBEAT_ALERT_RULE_BINDINGS_INVALID' }),
      instances: [
        { id: 1, name: 'prod-mysql', host: '10.0.0.1', port: 3306, hertzbeat: { monitorId: 101, app: 'mysql', syncStatus: 'synced' } },
      ],
    });

    const panel = await mountPanel(['*']);
    const root = panel.shadowRoot!;

    // Open Add dialog and submit invalid fields
    root.querySelector<HTMLButtonElement>('button[data-action="add-binding"]')!.click();
    await panel.updateComplete;
    const ruleInput = root.querySelector<HTMLInputElement>('input[aria-label="告警规则 ID"]')!;
    const monitorInput = root.querySelector<HTMLInputElement>('input[aria-label="监控任务 ID"]')!;
    const metricInput = root.querySelector<HTMLInputElement>('input[aria-label="指标 ID"]')!;
    const tsInput = root.querySelector<HTMLInputElement>('input[aria-label="生效起始时间戳（ms）"]')!;

    ruleInput.value = '0';
    ruleInput.dispatchEvent(new Event('input'));
    monitorInput.value = '-2';
    monitorInput.dispatchEvent(new Event('input'));
    metricInput.value = 'BAD_METRIC';
    metricInput.dispatchEvent(new Event('input'));
    tsInput.value = 'not-a-number';
    tsInput.dispatchEvent(new Event('input'));
    await panel.updateComplete;

    root.querySelector<HTMLButtonElement>('button[data-action="confirm-edit"]')!.click();
    await panel.updateComplete;
    expect(root.querySelector('app-dialog')).not.toBeNull();
    expect(root.textContent).toContain('正整数告警规则 ID');

    // Fill monitorId=101 (mysql) with linux.cpu.usage -> shows non-blocking app mismatch note
    ruleInput.value = '100';
    ruleInput.dispatchEvent(new Event('input'));
    monitorInput.value = '101';
    monitorInput.dispatchEvent(new Event('input'));
    metricInput.value = 'linux.cpu.usage';
    metricInput.dispatchEvent(new Event('input'));
    root.querySelector<HTMLButtonElement>('button[data-action="fill-now"]')!.click();
    await panel.updateComplete;
    expect(root.textContent).toContain('当前匹配任务应用类型为 mysql');
    expect(Number(tsInput.value)).toBeGreaterThan(1_700_000_000_000);

    // Confirm adds 100th item -> Add button now disabled at cap
    root.querySelector<HTMLButtonElement>('button[data-action="confirm-edit"]')!.click();
    await panel.updateComplete;
    expect(root.querySelectorAll('tbody tr')).toHaveLength(100);
    expect(root.querySelector<HTMLButtonElement>('button[data-action="add-binding"]')!.disabled).toBe(true);

    // Discard reverts back to 99 saved rows
    root.querySelector<HTMLButtonElement>('button[data-action="discard-draft"]')!.click();
    await panel.updateComplete;
    expect(root.querySelectorAll('tbody tr')).toHaveLength(99);
    expect(root.querySelector<HTMLButtonElement>('button[data-action="add-binding"]')!.disabled).toBe(false);

    // DELETE returning 503 HERTZBEAT_ALERT_RULE_BINDINGS_INVALID reports malformed env and preserves DB items
    root.querySelector<HTMLButtonElement>('button[data-action="reset-bindings"]')!.click();
    await panel.updateComplete;
    root.querySelector<HTMLButtonElement>('button[data-action="confirm-reset"]')!.click();
    await flush(panel);
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS');
    expect(root.querySelectorAll('tbody tr')).toHaveLength(99);
  });
});
