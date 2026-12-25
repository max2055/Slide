import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { jsonResponse as mkJson } from '../../../testing/test-harness.ts';

const mocks = vi.hoisted(() => ({ authFetch: vi.fn(), toast: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch: mocks.authFetch }));
vi.mock('../components/app-toast-container.js', () => ({ showToast: mocks.toast }));

import './hertzbeat-alert-rule-bindings.ts';
import type { AlertRuleBindingsDto, HertzbeatAlertRuleBindings } from './hertzbeat-alert-rule-bindings.ts';
import {
  MAX_ALERT_RULE_BINDING_ITEMS, MAX_VERIFIED_FROM_MS,
  areAlertRuleBindingsEqual, canonicalizeAlertRuleBindings, extractMonitorHints,
  formatAlertRuleBindingsError, formatMsDisplay, formatMsForDateTimeLocal,
  getAlertMetricsForApp, isMetricKnownForApp, isValidAlertRuleBindingsDto,
  mergeMonitorHints, parseDateTimeLocalToMs, parsePositiveSafeInt,
  validateAlertRuleBindingDraft, validateAlertRuleBindingsList,
} from './hertzbeat-alert-rule-bindings-catalog.ts';

const jsonRes = (status: number, body: unknown) => mkJson(body, status);
const flush = async (el: HTMLElement & { updateComplete: Promise<unknown> }) => {
  await el.updateComplete; await new Promise(r => setTimeout(r, 0)); await el.updateComplete;
};
const sampleA = { ruleId: 10, monitorId: 101, metricId: 'mysql.availability', verifiedFromMs: 1_700_000_000_000 };
const sampleB = { ruleId: 2, monitorId: 102, metricId: 'linux.cpu.usage', verifiedFromMs: 1_710_000_000_000 };
const setVal = (el: HTMLInputElement | HTMLSelectElement, value: string, evt = 'input') => {
  el.value = value; el.dispatchEvent(new Event(evt));
};

describe('hertzbeat-alert-rule-bindings-catalog', () => {
  it('exposes exact alert metrics, validates drafts/lists/DTOs, formats errors, and merges hints', () => {
    expect(getAlertMetricsForApp('mysql').map(m => m.id)).toEqual(['mysql.availability', 'mysql.threads.connected', 'mysql.threads.running']);
    expect(getAlertMetricsForApp('ubuntu').map(m => m.id)).toEqual(['ubuntu.availability', 'linux.disk.usage-by-mount', 'linux.cpu.usage', 'linux.memory.usage']);
    expect(getAlertMetricsForApp('centos').map(m => m.id)).toEqual(['centos.availability', 'linux.disk.usage-by-mount', 'linux.cpu.usage', 'linux.memory.usage']);
    expect(getAlertMetricsForApp('huawei_switch').map(m => m.id)).toContain('huawei_switch.availability');
    expect(getAlertMetricsForApp('snmp_if_mib').map(m => m.id)).toContain('snmp.if-mib.interface-oper-state');
    expect([isMetricKnownForApp('ubuntu', 'ubuntu.availability'), isMetricKnownForApp('ubuntu', 'mysql.availability'), isMetricKnownForApp('unknown_app', 'anything.custom')]).toEqual([true, false, true]);

    expect(parsePositiveSafeInt('1')).toBe(1);
    for (const bad of ['0', '-5', '1.5', '01', '999999999999999999999']) expect(parsePositiveSafeInt(bad)).toBeNull();

    const bad = validateAlertRuleBindingDraft({ ruleId: '0', monitorId: 'abc', metricId: 'INVALID_UPPER', verifiedFromMs: String(MAX_VERIFIED_FROM_MS + 1) }, []);
    expect(bad.item).toBeNull();
    expect(Object.keys(bad.errors).sort()).toEqual(['metricId', 'monitorId', 'ruleId', 'verifiedFromMs']);

    const dup = validateAlertRuleBindingDraft({ ruleId: '10', monitorId: '101', metricId: 'mysql.threads.connected', verifiedFromMs: '1700000000000' }, [sampleA]);
    expect(dup.item).toBeNull(); expect(dup.errors.duplicate).toContain('ruleId: 10');

    expect(validateAlertRuleBindingDraft({ ruleId: '10', monitorId: '101', metricId: 'mysql.threads.connected', verifiedFromMs: '1700000000000' }, [sampleA], 0).item)
      .toEqual({ ruleId: 10, monitorId: 101, metricId: 'mysql.threads.connected', verifiedFromMs: 1_700_000_000_000 });

    expect(canonicalizeAlertRuleBindings([sampleA, sampleB])).toEqual([sampleB, sampleA]);
    expect(areAlertRuleBindingsEqual([sampleA, sampleB], [sampleB, sampleA])).toBe(true);
    expect(areAlertRuleBindingsEqual([sampleA], [])).toBe(false);

    const tooMany = Array.from({ length: MAX_ALERT_RULE_BINDING_ITEMS + 1 }, (_, i) => ({ ruleId: i + 1, monitorId: 100, metricId: 'mysql.availability', verifiedFromMs: 1 }));
    expect(validateAlertRuleBindingsList(tooMany)).toContain('最多支持 100 条');
    expect(validateAlertRuleBindingsList([sampleA, sampleA])).toContain('重复');
    expect(isValidAlertRuleBindingsDto({ items: [sampleA], source: 'db', hasDbOverride: true })).toBe(true);
    expect(isValidAlertRuleBindingsDto({ items: [], source: 'invalid', hasDbOverride: false })).toBe(false);
    expect(isValidAlertRuleBindingsDto({ items: [{ ...sampleA, ruleId: 0 }], source: 'db', hasDbOverride: true })).toBe(false);
    expect(isValidAlertRuleBindingsDto(null)).toBe(false);

    for (const [code, status, op, sub] of [
      ['HERTZBEAT_ALERT_RULE_BINDINGS_INVALID', 400, 'save', '格式无效'],
      ['HERTZBEAT_ALERT_RULE_BINDINGS_INVALID', 503, 'load', '损坏'],
      ['HERTZBEAT_ALERT_RULE_BINDINGS_INVALID', 503, 'reset', 'SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS'],
      ['HERTZBEAT_ALERT_RULE_BINDINGS_INVALID', 503, 'save', 'SLIDE_HERTZBEAT_PLATFORM_ALERTS'],
      ['HERTZBEAT_ALERT_RULE_BINDINGS_DUPLICATE', 400, 'save', '重复'],
      ['HERTZBEAT_ALERT_RULE_METRIC_INVALID', 400, 'save', '应用类型'],
      ['HERTZBEAT_ALERT_RULE_BINDINGS_CONFLICT', 400, 'save', '冲突'],
      ['HERTZBEAT_ALERT_RULE_BINDINGS_MONITOR_UNKNOWN', 400, 'save', 'monitorId'],
      ['HERTZBEAT_ALERT_RULE_BINDINGS_METRIC_UNKNOWN', 400, 'save', 'metricId'],
      ['HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE', 503, 'load', '存储'],
      ['FORBIDDEN', 403, 'save', '无权'],
      [undefined, 429, 'save', '频繁'],
    ] as const) {
      expect(formatAlertRuleBindingsError(code, status, op)).toContain(sub);
    }

    const dt = formatMsForDateTimeLocal(1_700_000_000_000);
    expect(dt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
    expect(parseDateTimeLocalToMs(dt)).toBe(1_700_000_000_000);
    expect(formatMsDisplay(1_700_000_000_000)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

    const merged = mergeMonitorHints([
      extractMonitorHints([
        { id: 1, name: 'prod-mysql', host: '10.0.0.1', port: 3306, hertzbeat: { monitorId: 101, app: 'mysql', syncStatus: 'synced' } },
        { id: 2, name: 'unbound', host: '10.0.0.9', port: 3306, hertzbeat: { monitorId: null, app: 'mysql', syncStatus: 'none' } },
      ], 'instance'),
      extractMonitorHints([{ id: 3, label: 'web-01', host: '10.0.0.2', port: 22, hertzbeat: { monitorId: 102, app: 'ubuntu', syncStatus: 'synced' } }], 'server'),
    ]);
    expect(merged.map(m => m.monitorId)).toEqual([101, 102]);
    expect([merged[0].endpoint, merged[1].app]).toEqual(['10.0.0.1:3306', 'ubuntu']);
  });
});

describe('hertzbeat-alert-rule-bindings component', () => {
  beforeEach(() => { mocks.authFetch.mockReset(); mocks.toast.mockReset(); document.body.innerHTML = ''; });
  afterEach(() => { document.body.innerHTML = ''; });

  function setupRoutes(h: {
    getBindings?: () => Promise<Response> | Response; putBindings?: (body: unknown) => Promise<Response> | Response;
    deleteBindings?: () => Promise<Response> | Response; instances?: unknown[]; servers?: unknown[]; devices?: unknown[];
  }) {
    mocks.authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      const m = (init?.method ?? 'GET').toUpperCase();
      if (url === '/api/monitoring/hertzbeat/alert-rule-bindings') {
        if (m === 'GET') return h.getBindings ? h.getBindings() : jsonRes(200, { items: [], source: 'none', hasDbOverride: false });
        if (m === 'PUT') {
          const parsed = init?.body ? JSON.parse(String(init.body)) : null;
          return h.putBindings ? h.putBindings(parsed) : jsonRes(200, { items: parsed?.items ?? [], source: 'db', hasDbOverride: true });
        }
        if (m === 'DELETE') return h.deleteBindings ? h.deleteBindings() : jsonRes(200, { items: [], source: 'none', hasDbOverride: false });
      }
      if (url === '/api/database/instances') return jsonRes(200, h.instances ?? []);
      if (url === '/api/servers') return jsonRes(200, h.servers ?? []);
      if (url === '/api/network-devices') return jsonRes(200, h.devices ?? []);
      return jsonRes(404, { error: 'NOT_FOUND' });
    });
  }

  async function mountPanel(permissions: string[]): Promise<HertzbeatAlertRuleBindings> {
    const el = document.createElement('hertzbeat-alert-rule-bindings') as HertzbeatAlertRuleBindings;
    el.permissions = new Set(permissions);
    document.body.append(el); await flush(el); return el;
  }

  it('renders read-only view for config:view without edit/reset actions and skips resource calls', async () => {
    setupRoutes({ getBindings: () => jsonRes(200, { items: [sampleA], source: 'env', hasDbOverride: false } satisfies AlertRuleBindingsDto) });
    const root = (await mountPanel(['config:view'])).shadowRoot!;
    expect(root.textContent).toMatch(/环境变量回退.*hasDbOverride = false.*mysql\.availability/s);
    for (const act of ['add-binding', 'edit-binding', 'delete-binding', 'save-bindings', 'reset-bindings']) {
      expect(root.querySelector(`button[data-action="${act}"]`)).toBeNull();
    }
    expect(mocks.authFetch.mock.calls.map(([u]) => String(u))).toEqual(['/api/monitoring/hertzbeat/alert-rule-bindings']);
  });

  it('loads hints, validates duplicates, supports add/edit/save, empty-array override, and confirm-reset', async () => {
    let savedPayload: unknown = null;
    setupRoutes({
      getBindings: () => jsonRes(200, { items: [sampleA], source: 'db', hasDbOverride: true }),
      putBindings: body => { savedPayload = body; return jsonRes(200, { items: canonicalizeAlertRuleBindings((body as any).items), source: 'db', hasDbOverride: true }); },
      instances: [{ id: 1, name: 'prod-mysql', host: '10.0.0.1', port: 3306, hertzbeat: { monitorId: 101, app: 'mysql', syncStatus: 'synced' } }],
      servers: [{ id: 2, label: 'app-node-1', host: '10.0.0.2', port: 22, hertzbeat: { monitorId: 102, app: 'ubuntu', syncStatus: 'synced' } }],
    });

    const panel = await mountPanel(['config:manage', 'instance:view', 'servers:view']);
    const root = panel.shadowRoot!;
    expect(root.textContent).toContain('数据库覆盖'); expect(root.textContent).toContain('prod-mysql');

    root.querySelector<HTMLButtonElement>('button[data-action="add-binding"]')!.click(); await panel.updateComplete;
    setVal(root.querySelector<HTMLSelectElement>('select[aria-label="快捷选择监控任务"]')!, '102', 'change');
    await panel.updateComplete;
    expect(root.querySelector<HTMLInputElement>('input[aria-label="监控任务 ID"]')!.value).toBe('102');
    expect(root.querySelector<HTMLInputElement>('input[aria-label="指标 ID"]')!.value).toBe('ubuntu.availability');

    const ruleInput = root.querySelector<HTMLInputElement>('input[aria-label="告警规则 ID"]')!;
    const monInput = root.querySelector<HTMLInputElement>('input[aria-label="监控任务 ID"]')!;
    setVal(ruleInput, '10'); setVal(monInput, '101'); await panel.updateComplete;
    root.querySelector<HTMLButtonElement>('button[data-action="confirm-edit"]')!.click(); await panel.updateComplete;
    expect(root.textContent).toContain('已存在相同的绑定组合');

    setVal(ruleInput, '2'); setVal(monInput, '102');
    setVal(root.querySelector<HTMLSelectElement>('select[aria-label="快捷选择常用指标"]')!, 'linux.cpu.usage', 'change');
    setVal(root.querySelector<HTMLInputElement>('input[aria-label="生效起始时间戳（ms）"]')!, '1710000000000');
    await panel.updateComplete;
    root.querySelector<HTMLButtonElement>('button[data-action="confirm-edit"]')!.click(); await panel.updateComplete;
    expect(root.querySelectorAll('tbody tr')).toHaveLength(2);

    root.querySelectorAll<HTMLButtonElement>('button[data-action="edit-binding"]')[0]!.click(); await panel.updateComplete;
    setVal(root.querySelector<HTMLInputElement>('input[aria-label="指标 ID"]')!, 'ubuntu.availability'); await panel.updateComplete;
    root.querySelector<HTMLButtonElement>('button[data-action="confirm-edit"]')!.click(); await panel.updateComplete;

    root.querySelector<HTMLButtonElement>('button[data-action="save-bindings"]')!.click(); await flush(panel);
    expect(savedPayload).toEqual({ items: [{ ruleId: 2, monitorId: 102, metricId: 'ubuntu.availability', verifiedFromMs: 1_710_000_000_000 }, sampleA] });
    expect(mocks.toast).toHaveBeenCalledWith('告警规则绑定已保存（共 2 条）', 'success');
    panel.remove();

    // Empty-array save + two-step confirm reset via DELETE
    let putBody: unknown = null, deleteCount = 0;
    setupRoutes({
      getBindings: () => jsonRes(200, { items: [sampleA], source: 'env', hasDbOverride: false }),
      putBindings: b => { putBody = b; return jsonRes(200, { items: [], source: 'db', hasDbOverride: true }); },
      deleteBindings: () => { deleteCount += 1; return jsonRes(200, { items: [sampleA], source: 'env', hasDbOverride: false }); },
    });
    const p2 = await mountPanel(['admin:*']);
    const r2 = p2.shadowRoot!;
    expect(r2.querySelector<HTMLButtonElement>('button[data-action="reset-bindings"]')!.disabled).toBe(true);
    r2.querySelector<HTMLButtonElement>('button[data-action="clear-draft"]')!.click(); await p2.updateComplete;
    const saveBtn = r2.querySelector<HTMLButtonElement>('button[data-action="save-bindings"]')!;
    expect(saveBtn.textContent).toContain('保存空列表覆盖'); expect(saveBtn.disabled).toBe(false);
    saveBtn.click(); await flush(p2);
    expect(putBody).toEqual({ items: [] });
    expect(r2.textContent).toContain('已配置数据库空列表覆盖');
    expect(mocks.toast).toHaveBeenCalledWith('已保存数据库空列表覆盖（环境变量回退已停用）', 'success');

    const resetBtn = r2.querySelector<HTMLButtonElement>('button[data-action="reset-bindings"]')!;
    expect(resetBtn.disabled).toBe(false);
    resetBtn.click(); await p2.updateComplete;
    expect(r2.querySelector('app-dialog')?.getAttribute('title')).toBe('确认恢复环境变量回退');
    r2.querySelector<HTMLButtonElement>('button[data-action="cancel-reset"]')!.click(); await p2.updateComplete;
    expect(deleteCount).toBe(0);

    resetBtn.click(); await p2.updateComplete;
    r2.querySelector<HTMLButtonElement>('button[data-action="confirm-reset"]')!.click(); await flush(p2);
    expect(deleteCount).toBe(1);
    expect(r2.textContent).toContain('环境变量回退');
    expect(r2.querySelectorAll('tbody tr')).toHaveLength(1);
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
    setupRoutes({
      getBindings: () => jsonRes(200, { items: [sampleA], source: 'env', hasDbOverride: false }),
      putBindings: () => jsonRes(status, { error: code }),
    });
    const panel = await mountPanel(['config:manage']);
    const root = panel.shadowRoot!;
    root.querySelector<HTMLButtonElement>('button[data-action="save-bindings"]')!.click(); await flush(panel);
    expect(root.querySelector('[role="alert"]')?.textContent).toContain(expected);
    expect(root.querySelectorAll('tbody tr')).toHaveLength(1);
  });

  it('handles GET 503 failure & corrupt recovery, invalid inputs, app mismatch note, 100-item cap, discard, and DELETE 503', async () => {
    let phase: 'unavailable' | 'corrupt' = 'unavailable', recoveredEmpty = false;
    setupRoutes({
      getBindings: () => jsonRes(503, { error: phase === 'unavailable' ? 'HERTZBEAT_ALERT_RULE_BINDINGS_UNAVAILABLE' : 'HERTZBEAT_ALERT_RULE_BINDINGS_INVALID' }),
      putBindings: b => { recoveredEmpty = JSON.stringify(b) === JSON.stringify({ items: [] }); return jsonRes(200, { items: [], source: 'db', hasDbOverride: true }); },
    });
    const p1 = await mountPanel(['admin:*']); const r1 = p1.shadowRoot!;
    expect(r1.querySelector('[role="alert"]')?.textContent).toContain('无法访问告警规则绑定存储');
    expect(r1.querySelector('app-empty-state')).toBeNull();
    expect(r1.querySelector('button[data-action="recover-empty"]')).toBeNull();

    phase = 'corrupt';
    r1.querySelector<HTMLButtonElement>('button[data-action="retry-bindings"]')!.click(); await flush(p1);
    expect(r1.querySelector('[role="alert"]')?.textContent).toContain('格式损坏');
    r1.querySelector<HTMLButtonElement>('button[data-action="recover-empty"]')!.click(); await p1.updateComplete;
    r1.querySelector<HTMLButtonElement>('button[data-action="confirm-recover-empty"]')!.click(); await flush(p1);
    expect(recoveredEmpty).toBe(true); expect(r1.textContent).toContain('已配置数据库空列表覆盖');
    p1.remove();

    // Cap, validation, fill-now, discard, DELETE 503
    const ninetyNine = Array.from({ length: 99 }, (_, i) => ({ ruleId: i + 1, monitorId: 101, metricId: 'mysql.availability', verifiedFromMs: 1_700_000_000_000 }));
    setupRoutes({
      getBindings: () => jsonRes(200, { items: ninetyNine, source: 'db', hasDbOverride: true }),
      deleteBindings: () => jsonRes(503, { error: 'HERTZBEAT_ALERT_RULE_BINDINGS_INVALID' }),
      instances: [{ id: 1, name: 'prod-mysql', host: '10.0.0.1', port: 3306, hertzbeat: { monitorId: 101, app: 'mysql', syncStatus: 'synced' } }],
    });
    const p2 = await mountPanel(['*']); const r2 = p2.shadowRoot!;
    r2.querySelector<HTMLButtonElement>('button[data-action="add-binding"]')!.click(); await p2.updateComplete;
    const ruleIn = r2.querySelector<HTMLInputElement>('input[aria-label="告警规则 ID"]')!;
    const monIn = r2.querySelector<HTMLInputElement>('input[aria-label="监控任务 ID"]')!;
    const metIn = r2.querySelector<HTMLInputElement>('input[aria-label="指标 ID"]')!;
    const tsIn = r2.querySelector<HTMLInputElement>('input[aria-label="生效起始时间戳（ms）"]')!;
    setVal(ruleIn, '0'); setVal(monIn, '-2'); setVal(metIn, 'BAD_METRIC'); setVal(tsIn, 'not-a-number');
    await p2.updateComplete;
    r2.querySelector<HTMLButtonElement>('button[data-action="confirm-edit"]')!.click(); await p2.updateComplete;
    expect(r2.querySelector('app-dialog')).not.toBeNull();
    expect(r2.textContent).toContain('正整数告警规则 ID');

    setVal(ruleIn, '100'); setVal(monIn, '101'); setVal(metIn, 'linux.cpu.usage');
    r2.querySelector<HTMLButtonElement>('button[data-action="fill-now"]')!.click(); await p2.updateComplete;
    expect(r2.textContent).toContain('当前匹配任务应用类型为 mysql');
    expect(Number(tsIn.value)).toBeGreaterThan(1_700_000_000_000);

    r2.querySelector<HTMLButtonElement>('button[data-action="confirm-edit"]')!.click(); await p2.updateComplete;
    expect(r2.querySelectorAll('tbody tr')).toHaveLength(100);
    expect(r2.querySelector<HTMLButtonElement>('button[data-action="add-binding"]')!.disabled).toBe(true);

    r2.querySelector<HTMLButtonElement>('button[data-action="discard-draft"]')!.click(); await p2.updateComplete;
    expect(r2.querySelectorAll('tbody tr')).toHaveLength(99);
    expect(r2.querySelector<HTMLButtonElement>('button[data-action="add-binding"]')!.disabled).toBe(false);

    r2.querySelector<HTMLButtonElement>('button[data-action="reset-bindings"]')!.click(); await p2.updateComplete;
    r2.querySelector<HTMLButtonElement>('button[data-action="confirm-reset"]')!.click(); await flush(p2);
    expect(r2.querySelector('[role="alert"]')?.textContent).toContain('SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS');
    expect(r2.querySelectorAll('tbody tr')).toHaveLength(99);
  });
});
