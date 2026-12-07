import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const { authFetch } = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));
import './native-template-configuration.js';
import { nativeTrialPassed, resetIntentMemory } from './native-template-configuration.js';
import { collectionStatus } from './metric-test-fixtures.js';

const settle = () => new Promise(resolve => setTimeout(resolve, 15));
/** A signed session token: only its `userId` claim scopes the recovery key. */
const signedIn = (userId = 7) => {
  const payload = btoa(JSON.stringify({ userId, sessionVersion: 1 })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  localStorage.setItem('token', `header.${payload}.signature`);
  return `user-${userId}`;
};
beforeEach(() => { signedIn(); });
afterEach(() => { document.body.replaceChildren(); authFetch.mockReset(); sessionStorage.clear(); localStorage.clear(); resetIntentMemory(); vi.useRealTimers(); });

const hash = (character: string) => `sha256:${character.repeat(64)}`;
const binding = (overrides: Record<string, unknown> = {}) => ({
  source: 'template', revision: 5, template_pins: [{ template_id: 'tpl-mysql', version: 2, content_hash: hash('b') }],
  application: { status: 'pending', applied_revision: 4, reported_at: null, error_code: null },
  pending: { base_revision: 4, target_revision: 5, resolution_identity: hash('a'), decided_at: '2026-10-29T12:00:00.000Z',
    operation_key: 'op-5', plan: { settings: { enabled: true, interval_ms: 60000, timeout_ms: 5000, stale_after_ms: 120000,
      max_counter_gap_ms: 300000, max_rows: 100, max_concurrency: 1, max_series_per_resource: 100 }, parameters: [], releases: [], excluded: [] } },
  effective: { revision: 4, resolution_identity: hash('c') }, published_at: '2026-10-29T12:00:00.000Z', ...overrides,
});
const catalog = (next: string | null = null) => ({ next_cursor: next, templates: [
  { template_id: 'tpl-mysql', name: 'MySQL 基础监控', status: 'active', current_published_version: 2,
    versions: [{ version: 1, content_hash: hash('a'), status: 'published' }, { version: 2, content_hash: hash('b'), status: 'published' }] },
  { template_id: 'tpl-draft', name: '草稿模板', status: 'draft', current_published_version: null, versions: [] },
] });
const detail = (templateId = 'tpl-mysql', version = 2) => ({ template_id: templateId, version, status: 'published',
  content_hash: hash('b'), items: [{ item_id: 'uptime', version: 1, display_name: 'Uptime',
    canonical_metric: { id: 'db.uptime_seconds', semantic_version: '1.0.0' }, unit: 's', dimensions: {},
    collector_ref: { package_release: 'mysql-basic@1.0.0#sha256:' + 'c'.repeat(64), implementation_id: 'builtin:mysql.status.v1' } }],
  parameters: { schema: { timeout: { type: 'number', min: 1, max: 30 } }, defaults: { timeout: 5 } },
  source_chain: {}, published_at: '2026-10-29T12:00:00.000Z' });
const preview = () => ({ template: true, resource: { type: 'instance', id: 1 }, revision: 5, resolution_identity: hash('a'),
  executable: true, settings: { enabled: true, interval_ms: 60000, timeout_ms: 5000, stale_after_ms: 120000,
    max_counter_gap_ms: 300000, max_rows: 100, max_concurrency: 1, max_series_per_resource: 100 },
  parameters: [{ pin: { template_id: 'tpl-mysql', version: 2, content_hash: hash('b') },
    parameters: [{ name: 'timeout', type: 'number', default: 5, override: null, effective: 5, source: 'default' }] }],
  releases: [{ release: { id: 'mysql-basic', version: '1.0.0', digest: hash('c') }, release_ref: 'mysql-basic@1.0.0#' + hash('c'),
    interval_ms: 60000, timeout_ms: 5000, collector_ids: ['mysql-status'], metric_keys: ['db.uptime_seconds@1.0.0'],
    requests_per_hour_estimate: 60, applicability: [{ attribute: 'db.version', value: '8.4', supported_values: ['5.7', '8.0', '8.4'], status: 'supported' }] }],
  items: [{ template_id: 'tpl-mysql', item_id: 'uptime', item_version: 1,
    canonical_metric: { id: 'db.uptime_seconds', semantic_version: '1.0.0' }, unit: 's', dimensions: {},
    release: { id: 'mysql-basic', version: '1.0.0', digest: hash('c') }, release_ref: 'mysql-basic@1.0.0#' + hash('c'),
    collector_id: 'mysql-status', implementation_id: 'builtin:mysql.status.v1', enabled: true, decision: 'collect', capability: 'supported' }],
  excluded: [], budget: { estimated_series_upper_bound: 1, max_series_per_resource: 100, requests_per_hour_estimate: 60 },
  plan: {} });
const trial = () => ({ trial: true, persisted: false, decision: 'attempted', receipt_id: 'trial-1', expires_at: '2026-10-29T12:10:00.000Z',
  resolution_identity: hash('a'), items: [{ template_id: 'tpl-mysql', item_id: 'uptime', item_version: 1,
    phases: { read: true, transform: true, unit: true } }], optional_exclusions: [],
  samples: [{ template_id: 'tpl-mysql', item_id: 'uptime', item_version: 1, metric: { id: 'db.uptime_seconds', semantic_version: '1.0.0' },
    value: 78602, unit: 's', observed_at: '2026-10-29T12:00:01.000Z', quality: { status: 'good' },
    read: { collector_id: 'mysql-status', attempt_ids: ['a'], status: 'succeeded' }, transform: { version: '2' },
    unit_check: { input_unit: 's', output_unit: 's' } }], attempts: [{ collector_id: 'mysql-status', status: 'succeeded' }],
  releases: [{ release_ref: 'mysql-basic@1.0.0#' + hash('c'), decision: 'attempted' }] });

const routes = (overrides: Record<string, (url: string, init?: RequestInit) => unknown> = {}) => async (url: string, init?: RequestInit) => {
  const method = init?.method ?? 'GET';
  for (const [suffix, handler] of Object.entries(overrides)) {
    const matches = suffix === '/operations/' ? url.includes(suffix) : suffix.endsWith('?') ? url.includes(suffix) : url.endsWith(suffix);
    if (matches) return handler(url, init);
  }
  if (/\/template-bindings\/instance\/\d+\/operations\//.test(url)) return { ok: true, json: async () => ({ state: 'absent', operation: null }) };
  if (/\/template-bindings\/instance\/\d+$/.test(url) && method === 'GET') return { ok: true, json: async () => binding() };
  if (/\/config\/resources\/instance\/\d+\/status$/.test(url)) return { ok: true, json: async () => collectionStatus('unbound') };
  if (/\/config\/resources\/instance\/\d+\/recommendations$/.test(url)) return { ok: true,
    json: async () => ({ resource: { type: 'instance', id: 1 }, evaluated_at: '2026-10-29T12:00:00.000Z', packages: [] }) };
  if (url.includes('/policy/groups')) return { ok: true, json: async () => ({ groups: [] }) };
  const versionMatch = url.match(/\/templates\/([^/]+)\/versions\/(\d+)$/);
  if (versionMatch) return { ok: true, json: async () => detail(versionMatch[1], Number(versionMatch[2])) };
  if (url.includes('/templates')) return { ok: true, json: async () => catalog() };
  if (url.endsWith('/template-bindings/instance/1/preview')) return { ok: true, json: async () => preview() };
  if (url.endsWith('/template-bindings/instance/1/trial')) return { ok: true, json: async () => trial() };
  if (url.endsWith('/template-bindings/instance/1/apply')) return { ok: true, json: async () => ({ kind: 'committed', status: 'committed',
    persisted: true, committed: true, revision: 6, resolution_identity: hash('d'),
    operation: { key: 'k', caller_key: 'client-1', receipt_id: 'trial-1', status: 'committed' } }) };
  return { ok: false, status: 404, json: async () => ({ error: 'NOT_FOUND' }) };
};
const mount = async () => {
  const element = document.createElement('native-template-configuration') as any;
  element.resourceId = 1;
  document.body.append(element);
  for (let i = 0; i < 40 && !element.loaded; i++) await settle();
  return element;
};
const jsonOf = (suffix: string) => {
  const call = authFetch.mock.calls.find((entry: unknown[]) => String(entry[0]).endsWith(suffix));
  return call ? JSON.parse(String((call[1] as RequestInit).body)) : null;
};
const flowButton = (element: HTMLElement, label: string) => {
  const button = element.shadowRoot!.querySelector<HTMLButtonElement>('.flow-next');
  expect(button?.textContent?.trim()).toBe(label);
  return button!;
};
const collectionSwitch = (element: HTMLElement) => element.shadowRoot!
  .querySelector<HTMLInputElement>('.catalog-footer input[type="checkbox"]')!;
const disabledPreview = (retainPins = true) => {
  const base = preview();
  return { ...base, executable: false, settings: { ...base.settings, enabled: false }, releases: [],
    parameters: retainPins ? base.parameters : [],
    items: retainPins ? base.items.map(item => ({ ...item, enabled: false, decision: 'disabled' })) : [],
    budget: { ...base.budget, estimated_series_upper_bound: 0, requests_per_hour_estimate: 0 } };
};
const disabledTrial = (receiptId: string) => ({ ...trial(), decision: 'disabled', receipt_id: receiptId,
  items: [], samples: [], attempts: [], releases: [] });

it('MAX-738 checks a bound Dameng candidate again when the current revision has no capability evidence', async () => {
  const checked = preview();
  const item = checked.items[0];
  const missingEvidence = {
    ...checked, executable: false,
    releases: checked.releases.map(release => ({ ...release, applicability: [
      { attribute: 'db.engine', value: 'dameng', supported_values: ['dameng'], status: 'supported' },
    ] })),
    excluded: [{ pin: binding().template_pins[0], template_id: item.template_id, item_id: item.item_id,
      item_version: item.item_version, release: item.release, metric: item.canonical_metric,
      decision: 'capability_unknown', reason: 'capability_unknown', blocking: true }],
  };
  let probed = false;
  authFetch.mockImplementation(routes({
    '/preview': () => ({ ok: true, json: async () => probed ? checked : missingEvidence }),
    '/probe': () => { probed = true; return { ok: true, json: async () => ({ capabilities: [] }) }; },
  }));
  const element = await mount();
  await element.previewFlow();
  const calls = authFetch.mock.calls.filter(entry => /\/(preview|probe)$/.test(String(entry[0])));
  expect(calls.map(([url]) => String(url).split('/').at(-1))).toEqual(['preview', 'probe', 'preview']);
  expect(jsonOf('/probe')).toEqual(jsonOf('/preview'));
  expect(jsonOf('/probe').expected_revision).toBe(5);
  expect(element.binding.revision).toBe(5);
  expect(element.trialReady()).toBe(true);
  expect(jsonOf('/apply')).toBeNull();
});

it('MAX238 saves a pinned disabled draft only with a disabled receipt and leaves collection stopped', async () => {
  const current = binding();
  const candidate = { expected_revision: 5, template_pins: current.template_pins, overrides: { enabled: 'disable' }, group_id: null };
  let returnDisabledReceipt = false;
  let committed = false;
  authFetch.mockImplementation(routes({
    '/template-bindings/instance/1': () => ({ ok: true, json: async () => committed ? binding({
      revision: 6, configuration: { group_id: null, overrides: candidate.overrides },
      pending: { ...current.pending, base_revision: 5, target_revision: 6,
        plan: { ...current.pending.plan, settings: { ...current.pending.plan.settings, enabled: false } } },
    }) : current }),
    '/preview': () => ({ ok: true, json: async () => disabledPreview() }),
    '/trial': (_url, init) => {
      const { receipt_id } = JSON.parse(String(init?.body));
      return { ok: true, json: async () => returnDisabledReceipt ? disabledTrial(receipt_id) : { ...trial(), receipt_id } };
    },
    '/apply': () => {
      committed = true;
      return { ok: true, json: async () => ({ kind: 'committed', revision: 6 }) };
    },
  }));
  const element = await mount();
  expect(collectionSwitch(element).checked).toBe(true);
  collectionSwitch(element).click();
  await element.previewFlow(); await element.updateComplete;

  expect(jsonOf('/probe')).toBeNull();
  expect(jsonOf('/preview')).toEqual(candidate);
  expect(flowButton(element, '核对停用配置').disabled).toBe(false);
  expect(element.shadowRoot.querySelector('[role="alert"]')).toBeNull();

  await element.runTrial(); await element.updateComplete;
  expect(jsonOf('/trial')).toEqual({ ...candidate, receipt_id: expect.any(String) });
  expect(flowButton(element, '核对停用配置').disabled).toBe(false);
  await element.applyFlow();
  expect(jsonOf('/apply')).toBeNull();

  returnDisabledReceipt = true;
  await element.runTrial(); await element.updateComplete;
  expect(element.trial).toMatchObject({ decision: 'disabled', samples: [], attempts: [] });
  expect(flowButton(element, '保存但不启用').disabled).toBe(false);
  const receiptId = element.trial.receipt_id;
  await element.applyFlow(); await element.updateComplete;
  expect(jsonOf('/apply')).toEqual({ ...candidate, receipt_id: receiptId, caller_key: expect.any(String) });
  expect(element.selected).toEqual(candidate.template_pins);
  expect(element.shadowRoot.querySelector('.state-card app-badge').textContent).toContain('采集已停用');
  getButton(element.shadowRoot, '查看采集运行').click();
  await element.updateComplete;
  expect(getButton(element.shadowRoot, '立即采集').disabled).toBe(true);
});

const getButton = (root: ShadowRoot, name: string) => [...root.querySelectorAll('button')]
  .find(button => button.textContent?.trim() === name)!;
const setTemplate = (element: any, name: string, checked: boolean) => {
  const input = element.shadowRoot.querySelector(`input[aria-label="选择模板 ${name}"]`) as HTMLInputElement;
  input.checked = checked;
  input.dispatchEvent(new Event('change'));
};
const trialDialog = async (element: any): Promise<ShadowRoot> => {
  await element.updateComplete;
  getButton(element.shadowRoot, '查看试采结果').click();
  await element.updateComplete;
  const dialog = element.shadowRoot.querySelector('template-trial-result-dialog');
  await dialog.updateComplete;
  return dialog.shadowRoot;
};

it('MAX238 rebind sends canonically ordered pins regardless of selection order', async () => {
  authFetch.mockImplementation(routes());
  const element = await mount();
  element.selected = [
    { template_id: 'tpl-z', version: 1, content_hash: hash('a') },
    { template_id: 'tpl-a', version: 2, content_hash: hash('b') },
    { template_id: 'tpl-Z', version: 1, content_hash: hash('c') },
  ];
  await element.previewFlow();
  expect(jsonOf('/preview').template_pins.map((pin: any) => pin.template_id)).toEqual(['tpl-Z', 'tpl-a', 'tpl-z']);
  expect(element.selected.map((pin: any) => pin.template_id)).toEqual(['tpl-z', 'tpl-a', 'tpl-Z']);
});

it('MAX238 rebind probes the exact stopped revision before previewing an enabled draft', async () => {
  const stopped = binding();
  stopped.template_pins = [];
  stopped.application = { ...stopped.application, status: 'applied', applied_revision: 5 };
  stopped.pending.plan.settings.enabled = false;
  authFetch.mockImplementation(routes({
    '/template-bindings/instance/1': () => ({ ok: true, json: async () => stopped }),
    '/probe': () => ({ ok: true, json: async () => ({ probed: true }) }),
  }));
  const element = await mount();
  element.selected = binding().template_pins;
  element.settings = { enabled: 'enable' };
  await element.previewFlow();
  expect(jsonOf('/probe')).toEqual(jsonOf('/preview'));
  expect(jsonOf('/probe').expected_revision).toBe(5);
  const urls = authFetch.mock.calls.map(call => String(call[0]));
  expect(urls.findIndex(url => url.endsWith('/probe'))).toBeLessThan(urls.findIndex(url => url.endsWith('/preview')));
});

it('MAX238 re-enabling a saved disabled binding with pins requires a fresh probe and a good trial sample', async () => {
  const saved = binding({ configuration: { group_id: null, overrides: { enabled: 'disable' } } });
  saved.pending.plan.settings.enabled = false;
  let good = false;
  authFetch.mockImplementation(routes({
    '/template-bindings/instance/1': () => ({ ok: true, json: async () => saved }),
    '/probe': () => ({ ok: true, json: async () => ({ probed: true }) }),
    '/trial': (_url, init) => {
      const base = trial();
      const { receipt_id } = JSON.parse(String(init?.body));
      return { ok: true, json: async () => ({ ...base, receipt_id,
        samples: good ? base.samples : [{ ...base.samples[0], quality: { status: 'partial' } }],
      }) };
    },
  }));
  const element = await mount();
  expect(collectionSwitch(element).checked).toBe(false);
  collectionSwitch(element).click();
  await element.previewFlow(); await element.updateComplete;

  const candidate = { expected_revision: 5, template_pins: saved.template_pins, overrides: { enabled: 'enable' }, group_id: null };
  const checkRequests = authFetch.mock.calls.map(([url]) => String(url)).filter(url => /\/(?:probe|preview)$/.test(url));
  expect(checkRequests).toEqual(['/api/metrics/template-bindings/instance/1/probe', '/api/metrics/template-bindings/instance/1/preview']);
  expect(jsonOf('/probe')).toEqual(candidate);
  expect(jsonOf('/preview')).toEqual(candidate);
  expect(flowButton(element, '试采').disabled).toBe(false);

  await element.runTrial(); await element.updateComplete;
  expect(flowButton(element, '重新试采').disabled).toBe(false);
  await element.applyFlow();
  expect(jsonOf('/apply')).toBeNull();

  good = true;
  await element.runTrial(); await element.updateComplete;
  expect(flowButton(element, '应用并启用').disabled).toBe(false);
  const receiptId = element.trial.receipt_id;
  await element.applyFlow();
  expect(jsonOf('/apply')).toEqual({ ...candidate, receipt_id: receiptId, caller_key: expect.any(String) });
});

it.each([true, false])('rechecks an active binding with unverified metrics after one exact candidate probe (%s)', async probePassed => {
  const checked = preview();
  const item = checked.items[0];
  const unverified = { ...checked, executable: false, items: [{ ...item, decision: 'capability_unknown', capability: 'unknown' }],
    excluded: [{ pin: binding().template_pins[0], template_id: item.template_id, item_id: item.item_id, item_version: item.item_version,
      release: item.release, metric: item.canonical_metric, decision: 'capability_unknown', reason: 'capability_unknown', blocking: true }] };
  let probed = false;
  authFetch.mockImplementation(routes({
    '/preview': () => ({ ok: true, json: async () => probed ? checked : unverified }),
    '/probe': () => {
      probed = probePassed;
      return probePassed ? { ok: true, json: async () => ({}) }
        : { ok: false, status: 422, json: async () => ({ error: 'TEMPLATE_BINDING_PROBE_FAILED' }) };
    },
  }));
  const element = await mount();
  await element.previewFlow();
  const checkCalls = authFetch.mock.calls.filter(entry => /\/(preview|probe)$/.test(String(entry[0])));
  const methods = checkCalls.map(entry => String(entry[0]).split('/').at(-1));
  expect(methods).toEqual(probePassed ? ['preview', 'probe', 'preview'] : ['preview', 'probe']);
  const body = JSON.parse(String(checkCalls[0][1]?.body));
  expect(body.expected_revision).toBe(5);
  for (const [, init] of checkCalls) expect(JSON.parse(String(init?.body))).toEqual(body);
  expect(element.trialReady()).toBe(probePassed);
  expect(element.binding.revision).toBe(5);
  expect(jsonOf('/apply')).toBeNull();
});

it('refreshes expired candidate evidence once before trying the check again', async () => {
  let refreshed = false;
  authFetch.mockImplementation(routes({
    '/preview': () => refreshed ? { ok: true, json: async () => preview() }
      : { ok: false, status: 503, json: async () => ({ error: 'CAPABILITY_EVIDENCE_EXPIRED' }) },
    '/probe': () => { refreshed = true; return { ok: true, json: async () => ({}) }; },
  }));
  const element = await mount();
  await element.previewFlow();
  expect(authFetch.mock.calls.filter(entry => String(entry[0]).endsWith('/probe'))).toHaveLength(1);
  expect(authFetch.mock.calls.filter(entry => String(entry[0]).endsWith('/preview'))).toHaveLength(2);
  expect(element.trialReady()).toBe(true);
});

it('confirms a published removal only on apply and keeps the draft on cancel', async () => {
  const pin = binding().template_pins[0];
  authFetch.mockImplementation(routes({
    '/preview': () => ({ ok: true, json: async () => ({
      ...preview(), executable: false, settings: { ...preview().settings, enabled: false },
    }) }),
    '/trial': () => ({ ok: true, json: async () => ({ ...trial(), decision: 'disabled', items: [], samples: [] }) }),
    '/unbind-preview': () => ({ ok: true, json: async () => ({
      revision: 5, removed_pins: [pin], remaining_pins: [], removed_items: [], triggers: [], history: 'retained',
    }) }),
  }));
  const element = await mount();
  setTemplate(element, 'MySQL 基础监控', false);
  const draft = JSON.stringify(element.requestBody());
  expect(jsonOf('/unbind-preview')).toBeNull();
  expect(element.removalOpen).toBe(false);
  await element.previewFlow(); await element.runTrial();
  await element.beginApply(); await element.updateComplete;
  expect(jsonOf('/unbind-preview')).toEqual({ expected_revision: 5, expected_identity: hash('a'), remove_pins: [pin] });
  expect(element.removalOpen).toBe(true);
  expect(element.shadowRoot.textContent).toContain('按现有留存规则继续保留');
  getButton(element.shadowRoot, '返回编辑').click();
  expect(element.removalOpen).toBe(false);
  expect(JSON.stringify(element.requestBody())).toBe(draft);
  expect(jsonOf('/apply')).toBeNull();
  await element.beginApply(); await element.updateComplete;
  getButton(element.shadowRoot, '确认并应用').click();
  expect(jsonOf('/apply')).toMatchObject(JSON.parse(draft));
});

it('does not restore settled apply intents as unknown after a confirmed publication', async () => {
  authFetch.mockImplementation(routes());
  const element = await mount();
  await element.previewFlow(); await element.runTrial(); await element.applyFlow();
  await element.updateComplete;
  expect(element.applyResult).toMatchObject({ revision: 6, replayed: false });
  expect(element.unresolved).toEqual([]);
  expect(element.shadowRoot.querySelector('.state-card').textContent).not.toContain('上次发布结果尚未确认');
  expect(authFetch.mock.calls.some(entry => String(entry[0]).includes('/operations/'))).toBe(false);
});

it('rechecks a partial removal with overrides only for metrics and templates still provided', async () => {
  const remaining = binding().template_pins[0];
  const removed = { template_id: 'tpl-extra', version: 1, content_hash: hash('c') };
  const lostMetric = 'mysql.processlist.count';
  const sharedMetric = 'db.uptime_seconds';
  const item = (id: string) => ({
    ...detail().items[0], item_id: id, canonical_metric: { id, semantic_version: '1.0.0' },
  });
  authFetch.mockImplementation(routes({
    '/template-bindings/instance/1': () => ({ ok: true, json: async () => binding({ template_pins: [remaining, removed] }) }),
    '/templates/tpl-extra/versions/1': () => ({ ok: true, json: async () => ({
      ...detail(removed.template_id, removed.version), items: [item(lostMetric), item(sharedMetric)],
    }) }),
  }));
  const element = await mount();
  element.metricToggles = { [`${lostMetric}@1.0.0`]: 'disable', [`${sharedMetric}@1.0.0`]: 'disable' };
  element.parameters = { [remaining.template_id]: { timeout: 8 }, [removed.template_id]: { timeout: 9 } };
  setTemplate(element, 'tpl-extra', false);
  await element.previewFlow();
  expect(jsonOf('/preview')).toMatchObject({ template_pins: [remaining], overrides: {
    metrics: { [`${sharedMetric}@1.0.0`]: 'disable' }, template_parameters: { [remaining.template_id]: { timeout: 8 } },
  } });
  expect(jsonOf('/preview').overrides.metrics).toEqual({ [`${sharedMetric}@1.0.0`]: 'disable' });
});

it('discards a late unbind preview after changing resource or session', async () => {
  let resolve!: (value: unknown) => void;
  authFetch.mockImplementation(routes({ '/unbind-preview': () => new Promise(r => { resolve = r; }) }));
  const element = await mount();
  setTemplate(element, 'MySQL 基础监控', false);
  element.preview = { ...preview(), settings: { ...preview().settings, enabled: false } };
  element.trial = { ...trial(), decision: 'disabled' };
  const pending = element.beginApply();
  element.resourceId = 2; await element.updateComplete;
  signedIn(8);
  resolve({ ok: true, json: async () => ({ removed_items: [], remaining_pins: [], triggers: [] }) });
  await pending; await element.updateComplete;
  expect(element.unbindImpact).toBeNull();
  expect(element.unbindError).toBe('');
  expect(element.removalOpen).toBe(false);
});

it('does not preselect a template or a first-row default version', async () => {
  authFetch.mockImplementation(routes());
  const element = await mount();
  expect(element.selected).toEqual([{ template_id: 'tpl-mysql', version: 2, content_hash: hash('b') }]);
  // The binding's own pin is prefilled; with no binding the picker stays empty.
  const fresh = document.createElement('native-template-configuration') as any;
  authFetch.mockImplementation(routes({ '/template-bindings/instance/2': () => ({ ok: true, json: async () => binding({
    source: 'unbound', revision: 0, template_pins: [], pending: null, application: null, effective: null, published_at: null }) }) }));
  fresh.resourceId = 2; document.body.append(fresh);
  for (let i = 0; i < 40 && !fresh.loaded; i++) await settle();
  expect(fresh.selected).toEqual([]);
  expect(authFetch.mock.calls.some((entry: unknown[]) => String(entry[0]).includes('/template-bindings/instance/2/preview'))).toBe(false);
  expect(element.shadowRoot.textContent).toContain('草稿模板');
});

it('searches and pages the whole catalog instead of truncating to one page', async () => {
  let page = 0;
  authFetch.mockImplementation(routes({ '/templates?': (url: string) => {
    page += 1;
    return { ok: true, json: async () => page === 1 ? catalog('tpl-mysql') : catalog(null) };
  } }));
  const element = await mount();
  expect(element.nextCursor).toBe('tpl-mysql');
  await element.loadCatalog(false);
  expect(element.templates.map((entry: { template_id: string }) => entry.template_id)).toEqual(['tpl-mysql', 'tpl-draft']);
  expect(element.nextCursor).toBeNull();
  // Search is server-side and starts from the first page.
  element.searchCatalog('MySQL');
  await new Promise(resolve => setTimeout(resolve, 350));
  const call = authFetch.mock.calls.filter((entry: unknown[]) => String(entry[0]).includes('/templates?')).at(-1)!;
  expect(String(call[0])).toContain('query=MySQL');
  expect(String(call[0])).not.toContain('cursor=');
});

it('a draft template cannot be selected', async () => {
  authFetch.mockImplementation(routes());
  const element = await mount();
  element.toggleTemplate(element.templates[1], true);
  expect(element.selected).toHaveLength(1); // the binding pin survives, the draft is refused
  expect(element.error).toContain('尚未配置可用监控项');
});

it('MAX245 a template with a working draft can still be selected without version dropdowns', async () => {
  authFetch.mockImplementation(routes());
  const element=await mount();
  element.templates=element.templates.map((t:any)=>t.template_id==='tpl-mysql'?{...t,status:'draft'}:t);
  await element.updateComplete;
  expect(element.shadowRoot.querySelector('[aria-label="选择模板 MySQL 基础监控"]').disabled).toBe(false);
  expect(element.shadowRoot.querySelector('[aria-label="模板版本 MySQL 基础监控"]')).toBeNull();
});

it('selecting a template binds its current effective definition without exposing manual version selectors', async () => {
  authFetch.mockImplementation(routes({
    '/template-bindings/instance/1': () => ({ ok: true, json: async () => binding({
      source: 'unbound', revision: null, template_pins: [], pending: null, application: null, effective: null }) }),
  }));
  const element = await mount();
  expect(element.shadowRoot.querySelector('[aria-label="模板版本 MySQL 基础监控"]')).toBeNull();
  const checkbox = element.shadowRoot.querySelector('[aria-label="选择模板 MySQL 基础监控"]') as HTMLInputElement;
  checkbox.checked = true;
  checkbox.dispatchEvent(new Event('change'));
  await element.updateComplete;
  expect(element.selected).toEqual([{ template_id: 'tpl-mysql', version: 2, content_hash: hash('b') }]);
  expect(authFetch.mock.calls.some(([url]) => url.endsWith('/templates/tpl-mysql/versions/2'))).toBe(true);
  await element.previewFlow();
  expect(jsonOf('/preview')?.template_pins).toEqual([{ template_id: 'tpl-mysql', version: 2, content_hash: hash('b') }]);
});

it('an unbound resource can check the first binding at base revision 0', async () => {
  authFetch.mockImplementation(routes({
    '/template-bindings/instance/2': () => ({ ok: true, json: async () => binding({
      source: 'unbound', revision: null, template_pins: [], configuration: null,
      pending: null, application: null, effective: null, published_at: null }) }),
    '/template-bindings/instance/2/preview': () => ({ ok: true, json: async () => ({ ...preview(), revision: 0 }) }),
  }));
  const fresh = document.createElement('native-template-configuration') as any;
  fresh.resourceId = 2; document.body.append(fresh);
  for (let i = 0; i < 40 && !fresh.loaded; i++) await settle();
  fresh.toggleTemplate(fresh.templates[0], true);
  await fresh.previewFlow();
  const call = authFetch.mock.calls.find((entry: unknown[]) => String(entry[0]).endsWith('/preview'));
  expect(call).toBeTruthy();
  const body = JSON.parse(String((call[1] as RequestInit).body));
  expect(body.expected_revision).toBe(0);
  expect(fresh.preview).not.toBeNull();
  expect(getButton(fresh.shadowRoot, '试采').disabled).toBe(false);
});

it('preview carries the exact fixed version, parameters and settings; a change invalidates the trial', async () => {
  authFetch.mockImplementation(routes());
  const element = await mount();
  element.parameters = { 'tpl-mysql': { timeout: 9 } };
  element.settings = { enabled: 'enable' };
  await element.previewFlow();
  const body = jsonOf('/template-bindings/instance/1/preview');
  expect(body).toMatchObject({ expected_revision: 5, group_id: null,
    template_pins: [{ template_id: 'tpl-mysql', version: 2, content_hash: hash('b') }],
    overrides: { enabled: 'enable', template_parameters: { 'tpl-mysql': { timeout: 9 } } } });
  await element.runTrial();
  expect(nativeTrialPassed(element.trial)).toBe(true);
  element.changeSettings({ ...element.settings, enabled: 'disable' });
  expect(element.trial).toBeNull();
  expect(element.previewStale).toBe(true);
  await element.applyFlow();
  expect(authFetch.mock.calls.some((entry: unknown[]) => String(entry[0]).endsWith('/apply'))).toBe(false);
});

it('renders the encoded observation value, never "[object Object]"', async () => {
  authFetch.mockImplementation(routes({ '/trial': () => ({ ok: true, json: async () => ({ ...trial(),
    samples: [{ ...trial().samples[0], value: { encoding: 'float64', value: 78602 } }] }) }) }));
  const element = await mount();
  await element.previewFlow(); await element.runTrial();
  const root = await trialDialog(element);
  expect(root.querySelector('td:nth-child(3)')?.textContent).toBe('78,602');
  expect(root.querySelector('td:nth-child(4)')?.textContent).toBe('秒');
  expect(root.textContent).not.toContain('[object Object]');
});

it('shows each interface sample and its quality while one good dimension qualifies the item', async () => {
  const base = trial();
  const sample = base.samples[0];
  authFetch.mockImplementation(routes({ '/trial': () => ({ ok: true, json: async () => ({ ...base,
    samples: [
      { ...sample, dimensions: { if_index: '1' }, value: null, quality: { status: 'unknown', reason: 'source_error' } },
      { ...sample, dimensions: { if_index: '2' }, value: { encoding: 'float64', value: 0 } },
    ] }) }) }));
  const element = await mount();
  await element.previewFlow(); await element.runTrial();
  const root = await trialDialog(element);
  const rows = root.querySelectorAll('tbody tr');
  expect(rows).toHaveLength(2);
  expect(rows[0].querySelector('td:nth-child(3)')?.textContent).toBe('—');
  expect(rows[0].querySelector('td:last-child')?.textContent).toContain('数据源错误');
  expect(rows[1].querySelector('td:nth-child(3)')?.textContent).toBe('0');
  expect(nativeTrialPassed(element.trial)).toBe(true);
});

it('a failed or partial trial never authorizes applying', async () => {
  authFetch.mockImplementation(routes({ '/trial': () => ({ ok: true, json: async () => ({ ...trial(),
    items: [{ template_id: 'tpl-mysql', item_id: 'uptime', item_version: 1, phases: { read: true, transform: true, unit: false } }] }) }) }));
  const element = await mount();
  await element.previewFlow(); await element.runTrial();
  expect(nativeTrialPassed(element.trial)).toBe(false);
  const before = authFetch.mock.calls.length;
  await element.applyFlow();
  expect(authFetch.mock.calls).toHaveLength(before);
});

it('apply keeps one operation key for the same intent and releases it only on an absent journal', async () => {
  let applyCall = 0;
  authFetch.mockImplementation(routes({
    '/apply': () => { applyCall += 1;
      if (applyCall === 1) throw new Error('network lost');
      return { ok: true, json: async () => ({ kind: 'committed', status: 'committed', persisted: true, committed: true,
        revision: 6, resolution_identity: hash('d'), operation: { key: 'k', caller_key: 'c', receipt_id: 'trial-1', status: 'committed' } }) }; },
    '/operations/': () => ({ ok: true, json: async () => ({ state: 'absent', operation: null }) }),
  }));
  const element = await mount();
  await element.previewFlow(); await element.runTrial();
  await element.applyFlow();
  expect(applyCall).toBe(1);
  // The absent lookup proves the intent was never recorded: the key is released
  // and the original failure is still reported.
  expect(element.unresolved).toHaveLength(0);
  expect(element.error).toBeTruthy();
  const bodies = () => authFetch.mock.calls.filter((entry: unknown[]) => String(entry[0]).endsWith('/apply'))
    .map((entry: unknown[]) => JSON.parse(String((entry[1] as RequestInit).body)));
  await element.applyFlow();
  expect(applyCall).toBe(2);
  // The same configuration is the same intent, so the re-trial receipt never
  // turns it into a second write under a different key.
  expect(bodies()[1].caller_key).toBe(bodies()[0].caller_key);
  expect(element.applyResult).toMatchObject({ revision: 6 });
});

it('a commit-unknown intent survives an edit, a reload and a switch, and is only looked up', async () => {
  let applyCall = 0;
  authFetch.mockImplementation(routes({
    '/apply': () => { applyCall += 1;
      return { ok: true, json: async () => ({ kind: 'commit_unknown', status: 'unknown', persisted: 'unknown',
        committed: 'unknown', cause: 'connection', lookup: true, operation: { key: 'k', caller_key: 'c', status: 'unknown' } }) }; },
    '/operations/': () => ({ ok: true, json: async () => ({ state: 'pending', operation: null }) }),
  }));
  const element = await mount();
  await element.previewFlow(); await element.runTrial();
  await element.applyFlow();
  expect(applyCall).toBe(1);
  expect(element.unresolved).toHaveLength(1);
  const stored = JSON.parse(sessionStorage.getItem('slide.metric.native.apply.user-7.instance:1')!);
  expect(stored).toHaveLength(1);
  const key = stored[0].key;
  // An edit invalidates the trial but is not a draft: the unknown stays.
  element.changeSettings({ ...element.settings, enabled: 'enable' });
  expect(element.unresolved).toHaveLength(1);
  // "Reload" / "discard" must query the original key, never forget it.
  element.discardChanges();
  expect(element.unresolved).toHaveLength(1);
  await element.reloadAll();
  expect(element.unresolved).toHaveLength(1);
  const lookups = authFetch.mock.calls.filter((entry: unknown[]) => String(entry[0]).includes('/operations/'));
  expect(lookups.length).toBeGreaterThanOrEqual(2);
  expect(String(lookups.at(-1)![0])).toContain(`/operations/${key}`);
  expect(applyCall).toBe(1);
  expect(element.shadowRoot.textContent).toContain('上次发布结果尚未确认');
});

it('a late apply answer for a resource the user already left is not projected onto the new one', async () => {
  let release: (() => void) | null = null;
  const gate = new Promise<void>(resolve => { release = resolve; });
  authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/apply')) { await gate;
      return { ok: true, json: async () => ({ kind: 'committed', status: 'committed', persisted: true, committed: true,
        revision: 6, resolution_identity: hash('d'), operation: { key: 'k', caller_key: 'c', receipt_id: 'trial-1', status: 'committed' } }) }; }
    return routes()(url, init);
  });
  const element = await mount();
  await element.previewFlow(); await element.runTrial();
  const pending = element.applyFlow();
  element.resourceId = 2;
  release!();
  await pending;
  for (let i = 0; i < 40 && !element.loaded; i++) await settle();
  expect(element.applyResult).toBeNull();
  expect(element.preview).toBeNull();
});

it('shows a first sample only for the newly applied revision', async () => {
  const timestamp = '2026-10-29T12:01:00.000Z';
  const effective = { revision: 4, resolution_identity: hash('c'),
    template_pins: [{ template_id: 'tpl-retained', version: 1, content_hash: hash('a') }], interval_ms: 60000 };
  let storedBinding = binding({ effective });
  const status = collectionStatus();
  Object.assign(status.binding, { published_revision: 4, applied_revision: 4 });
  Object.assign(status.formal_visibility, { first_observed_at: '2026-10-29T11:59:00.000Z',
    last_observed_at: '2026-10-29T11:59:00.000Z', source: 'semantic' });
  authFetch.mockImplementation(routes({
    '/template-bindings/instance/1': () => ({ ok: true, json: async () => storedBinding }),
    '/config/resources/instance/1/status': () => ({ ok: true, json: async () => status }),
  }));
  const element = await mount();
  const current = () => element.shadowRoot.querySelector('.state-card');
  expect(current().textContent).toContain('配置已发布，等待应用');
  expect(current().textContent).toContain('tpl-retained');
  expect(current().querySelector('time')).toBeNull();
  expect(element.terminal(status)).toBe(false);

  storedBinding = binding({ effective: null, application: { status: 'applied', applied_revision: 5 } });
  Object.assign(status.binding, { published_revision: 5, applied_revision: 5 });
  Object.assign(status.formal_visibility, { first_observed_at: null, last_observed_at: null, state: 'pending' });
  await element.refreshStatus(); await element.updateComplete;
  expect(current().textContent).toContain('等待第一批正式数据');
  expect(current().querySelector('time')).toBeNull();

  Object.assign(status.formal_visibility, { first_observed_at: timestamp, last_observed_at: timestamp, state: 'available' });
  await element.refreshStatus(); await element.updateComplete;
  expect(current().textContent).toContain('已收到正式样本');
  expect(current().querySelector('time').getAttribute('datetime')).toBe(timestamp);
});

it('a read-only user cannot select or write', async () => {
  authFetch.mockImplementation(routes());
  authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/config/resources/instance/1/status')) return { ok: true, json: async () => ({ ...collectionStatus('unbound'), can_manage: false }) };
    return routes()(url, init);
  });
  const element = await mount();
  expect(element.canManage).toBe(false);
  expect(element.shadowRoot.textContent).toContain('只读');
});

it('seeds every stored override and sends an unedited setting back unchanged', async () => {
  const configuration = { group_id: 'web', overrides: {
    enabled: { mode: 'set', value: false },
    interval_ms: { mode: 'set', value: 30000 },
    metrics: { 'db.uptime_seconds@1.0.0': 'disable' },
    template_parameters: { 'tpl-mysql': { timeout: 9 } } } };
  authFetch.mockImplementation(routes({
    '/template-bindings/instance/1': () => ({ ok: true, json: async () => binding({ configuration }) }),
  }));
  const element = await mount();
  expect(element.settings).toEqual({ enabled: { mode: 'set', value: false }, interval_ms: { mode: 'set', value: 30000 } });
  expect(element.metricToggles).toEqual({ 'db.uptime_seconds@1.0.0': 'disable' });
  expect(element.parameters).toEqual({ 'tpl-mysql': { timeout: 9 } });
  expect(element.groupId).toBe('web');

  // "Discard" returns to the published configuration; it never blanks the overrides.
  element.settings = {}; element.metricToggles = {}; element.parameters = {}; element.groupId = ''; element.dirty = true;
  element.discardChanges();
  expect(element.settings).toEqual({ enabled: { mode: 'set', value: false }, interval_ms: { mode: 'set', value: 30000 } });
  expect(element.metricToggles).toEqual({ 'db.uptime_seconds@1.0.0': 'disable' });
  expect(element.parameters).toEqual({ 'tpl-mysql': { timeout: 9 } });
  expect(element.groupId).toBe('web');

  // Opening the read-only settings and rechecking the association keeps all stored values.
  getButton(element.shadowRoot, '查看采集运行').click();
  await element.updateComplete;
  await element.previewFlow();
  const previews = authFetch.mock.calls.filter((entry: unknown[]) => String(entry[0]).endsWith('/preview'));
  const body = JSON.parse(String((previews.at(-1)![1] as RequestInit).body));
  expect(body.group_id).toBe('web');
  expect(body.overrides).toEqual({
    enabled: { mode: 'set', value: false }, interval_ms: { mode: 'set', value: 30000 },
    metrics: { 'db.uptime_seconds@1.0.0': 'disable' },
    template_parameters: { 'tpl-mysql': { timeout: 9 } },
  });
});

it('shows the applied policy read-only while a different revision is waiting to apply', async () => {
  const pin = binding().template_pins[0];
  const effective = {
    revision: 4, resolution_identity: hash('c'), template_pins: [pin], interval_ms: 45000,
    configuration: {
      group_id: 'applied-group',
      settings: { ...preview().settings, interval_ms: 45000, timeout_ms: 2250 },
      setting_sources: { interval_ms: 'resource', timeout_ms: 'group' },
      metrics: [{ metric: { id: 'db.uptime_seconds', semantic_version: '1.0.0' }, decision: 'disabled', override: 'disable' }],
      parameters: [{ pin, parameters: [{ name: 'timeout', type: 'number', default: 5, override: 9, effective: 9, source: 'override' }] }],
    },
  };
  authFetch.mockImplementation(routes({
    '/template-bindings/instance/1': () => ({ ok: true, json: async () => binding({
      configuration: { group_id: 'pending-group', overrides: {} }, effective,
    }) }),
  }));
  const element = await mount();
  const root = element.shadowRoot as ShadowRoot;
  expect(root.textContent).not.toContain('资源高级设置');
  expect(root.textContent).not.toContain('高级参数');
  getButton(root, '查看采集运行').click();
  await element.updateComplete;
  const policy = root.querySelector('.policy-summary')!;
  expect(policy.textContent).toContain('applied-group');
  expect(policy.textContent).not.toContain('pending-group');
  const settingRow = (name: string) => [...policy.querySelectorAll('tbody tr')]
    .find(row => row.firstElementChild?.textContent?.trim() === name);
  expect(settingRow('默认采集周期')?.textContent).toMatch(/45 秒\s*本资源覆盖/);
  expect(settingRow('采集超时')?.textContent).toMatch(/2250 毫秒\s*策略组 · applied-group/);
  expect(settingRow('样本过期阈值')?.textContent).toContain('来源待确认');
  expect(policy.textContent).toContain('MySQL 基础监控 · timeout');
  expect(policy.textContent).toContain('本资源覆盖 · 配置为停用');
  expect(policy.querySelectorAll('input, select, button')).toHaveLength(0);
  expect(authFetch.mock.calls.some(entry => entry[1]?.method === 'POST')).toBe(false);
});

it('a plain reload keeps the stored override set instead of clearing it', async () => {
  const configuration = { group_id: 'web', overrides: {
    metrics: { 'db.uptime_seconds@1.0.0': 'enable' }, template_parameters: { 'tpl-mysql': { timeout: 9 } } } };
  authFetch.mockImplementation(routes({
    '/template-bindings/instance/1': () => ({ ok: true, json: async () => binding({ configuration }) }),
  }));
  const element = await mount();
  element.settings = { interval_ms: { mode: 'set', value: 5000 } };
  await element.reloadAll();
  expect(element.settings).toEqual({});
  expect(element.metricToggles).toEqual({ 'db.uptime_seconds@1.0.0': 'enable' });
  expect(element.parameters).toEqual({ 'tpl-mysql': { timeout: 9 } });
  expect(element.groupId).toBe('web');
  await element.previewFlow();
  const previews = authFetch.mock.calls.filter((entry: unknown[]) => String(entry[0]).endsWith('/preview'));
  expect(JSON.parse(String((previews.at(-1)![1] as RequestInit).body)).overrides).toEqual(configuration.overrides);
});

/* --- R2 counterexamples: storage loss and late preview -------------------- */

it('R3: an intent that cannot be made durable is never sent, and the draft is kept', async () => {
  let applies = 0;
  authFetch.mockImplementation(routes({
    '/apply': () => { applies++; return { ok: true, json: async () => ({ kind: 'commit_unknown' }) }; },
    '/operations/': () => ({ ok: true, json: async () => ({ state: 'pending', operation: null }) }),
  }));
  const element = await mount();
  element.settings = { interval_ms: { mode: 'set', value: 70000 } };
  await element.previewFlow(); await element.runTrial();
  const dirty = element.dirty;
  const fail = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('quota', 'QuotaExceededError');
  });
  try {
    await element.applyFlow();
    // No durable record means no recoverable request: nothing may be sent.
    expect(applies).toBe(0);
    expect(authFetch.mock.calls.some((entry: unknown[]) => String(entry[0]).endsWith('/apply'))).toBe(false);
    expect(element.unresolved).toHaveLength(0);
    expect(element.intentStorageLimited).toBe(true);
    expect(element.dirty).toBe(dirty);
    expect(element.settings).toEqual({ interval_ms: { mode: 'set', value: 70000 } });
    expect(element.shadowRoot.textContent).toContain('拒绝本次发布');
  } finally { fail.mockRestore(); }
});

it('R3: a same-tab reload keeps the queryable intent when it was durably recorded', async () => {
  let applies = 0;
  authFetch.mockImplementation(routes({
    '/apply': () => { applies++; return { ok: true, json: async () => ({ kind: 'commit_unknown' }) }; },
    '/operations/': () => ({ ok: true, json: async () => ({ state: 'pending', operation: null }) }),
  }));
  const element = await mount();
  await element.previewFlow(); await element.runTrial();
  await element.applyFlow();
  expect(applies).toBe(1);
  expect(element.unresolved).toHaveLength(1);
  const stored = JSON.parse(sessionStorage.getItem('slide.metric.native.apply.user-7.instance:1')!);
  expect(stored).toHaveLength(1);
  await element.reloadAll();
  // Same tab: the exact key is still known and is looked up, never resent.
  expect(element.unresolved).toHaveLength(1);
  expect(applies).toBe(1);
  expect(authFetch.mock.calls.filter((entry: unknown[]) => String(entry[0]).includes('/operations/')).at(-1)![0])
    .toContain(`/operations/${stored[0].key}`);
});

it('R3: a corrupt stored intent array blocks writes instead of silently dropping the bad entry', async () => {
  let applies = 0;
  authFetch.mockImplementation(routes({
    '/apply': () => { applies++; return { ok: true, json: async () => ({ kind: 'committed', revision: 6,
      resolution_identity: hash('d') }) }; },
  }));
  const element = await mount();
  await element.previewFlow(); await element.runTrial();
  sessionStorage.setItem('slide.metric.native.apply.user-7.instance:1', JSON.stringify([
    { key: 'k1', intent: '{"resource":"instance:1"}', pending: true },
    { key: 'k2', pending: 'not-a-boolean' },
  ]));
  resetIntentMemory();
  await element.reloadAll();
  await element.previewFlow(); await element.runTrial();
  await element.applyFlow();
  expect(applies).toBe(0);
  expect(element.intentStorageError).toContain('损坏');
  expect(element.shadowRoot.textContent).toContain('损坏');
});

it('R3: a committed answer for an old intent never clears edits made before the query', async () => {
  let lookups = 0;
  authFetch.mockImplementation(routes({
    '/apply': () => ({ ok: true, json: async () => ({ kind: 'commit_unknown' }) }),
    '/operations/': () => {
      lookups += 1;
      return { ok: true, json: async () => lookups === 1
        ? { state: 'pending', operation: null }
        : { state: 'committed', operation: { target_revision: 6 } } };
    },
  }));
  const element = await mount();
  await element.previewFlow(); await element.runTrial();
  await element.applyFlow();
  expect(element.unresolved).toHaveLength(1);
  // A new edit that exists *before* the recovery query starts.
  element.changeSettings({ enabled: 'enable' });
  expect(element.dirty).toBe(true);
  // "Query the publication result" for the old key.
  const record = JSON.parse(JSON.stringify(element.unresolved[0]));
  await element.lookup(record.key, element.generation, null, true);
  // The old committed row only settles the old intent: the newer draft survives.
  expect(element.settings).toEqual({ enabled: 'enable' });
  expect(element.dirty).toBe(true);
  expect(element.unresolved).toHaveLength(0);
  expect(element.applyResult).toBeNull();
});

it('R3: an edit made while the recovery query is in flight is preserved too', async () => {
  let releaseLookup!: () => void;
  const lookupGate = new Promise<void>(resolve => { releaseLookup = resolve; });
  let lookups = 0;
  authFetch.mockImplementation(routes({
    '/apply': () => ({ ok: true, json: async () => ({ kind: 'commit_unknown' }) }),
    '/operations/': async () => {
      lookups += 1;
      if (lookups === 1) return { ok: true, json: async () => ({ state: 'pending', operation: null }) };
      await lookupGate;
      return { ok: true, json: async () => ({ state: 'committed', operation: { target_revision: 6 } }) };
    },
  }));
  const element = await mount();
  await element.previewFlow(); await element.runTrial();
  await element.applyFlow();
  const record = JSON.parse(JSON.stringify(element.unresolved[0]));
  const pending = element.lookup(record.key, element.generation, null, true);
  element.changeSettings({ interval_ms: { mode: 'set', value: 70000 } });
  releaseLookup();
  await pending;
  expect(element.settings).toEqual({ interval_ms: { mode: 'set', value: 70000 } });
  expect(element.dirty).toBe(true);
});

it('R2: a late preview for an edited draft can never enable the trial', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  authFetch.mockImplementation(routes({
    '/preview': async () => { await gate; return { ok: true, json: async () => preview() }; },
  }));
  const element = await mount();
  const pending = element.previewFlow();
  element.changeSettings({ interval_ms: { mode: 'set', value: 70000 } });
  release(); await pending;
  expect(element.trialReady()).toBe(false);
  expect(element.preview).toBeNull();
  expect(element.previewStale).toBe(false);
});

/* --- R4 counterexamples: unreadable principal, remount draft collision ----- */

it('R4: a corrupt cached profile does not change the signed principal, so a remount recovers the same key', async () => {
  let applies = 0;
  authFetch.mockImplementation(routes({
    '/apply': () => { applies += 1; return { ok: true, json: async () => ({ kind: 'commit_unknown' }) }; },
    '/operations/': () => ({ ok: true, json: async () => ({ state: 'pending', operation: null }) }),
  }));
  // `localStorage.user` is a cache, not the session: unreadable is not "no principal".
  localStorage.setItem('user', '{not json');
  const element = await mount();
  await element.previewFlow(); await element.runTrial();
  await element.applyFlow();
  expect(applies).toBe(1);
  expect(element.unresolved).toHaveLength(1);
  const key = element.unresolved[0].key;
  // A full remount of the component (same tab, same signed session) must find it.
  document.body.replaceChildren();
  const rebuilt = await mount();
  for (let i = 0; i < 40 && !rebuilt.loaded; i++) await settle();
  const lookups = authFetch.mock.calls.filter((entry: unknown[]) => String(entry[0]).includes('/operations/'));
  expect(lookups.some((entry: unknown[]) => String(entry[0]).includes(`/operations/${key}`))).toBe(true);
  expect(rebuilt.unresolved).toHaveLength(1);
  expect(applies).toBe(1);
});

it('R4: without a signed session no apply is sent, and the draft is kept with a readable reason', async () => {
  let applies = 0;
  authFetch.mockImplementation(routes({
    '/apply': () => { applies += 1; return { ok: true, json: async () => ({ kind: 'commit_unknown' }) }; },
  }));
  localStorage.clear();
  localStorage.setItem('user', '{not json');
  const element = await mount();
  element.settings = { interval_ms: { mode: 'set', value: 70000 } };
  await element.previewFlow(); await element.runTrial();
  await element.applyFlow();
  expect(applies).toBe(0);
  expect(authFetch.mock.calls.some((entry: unknown[]) => String(entry[0]).endsWith('/apply'))).toBe(false);
  expect(element.settings).toEqual({ interval_ms: { mode: 'set', value: 70000 } });
  expect(element.shadowRoot.textContent).toContain('无法确认当前登录主体');
});

it('R4: a remount collision in the local edit counter cannot let an old committed row clear a new draft', async () => {
  let lookups = 0;
  let releaseLookup!: () => void;
  const gate = new Promise<void>(resolve => { releaseLookup = resolve; });
  authFetch.mockImplementation(routes({
    '/apply': () => ({ ok: true, json: async () => ({ kind: 'commit_unknown' }) }),
    '/operations/': async () => {
      lookups += 1;
      if (lookups === 1) return { ok: true, json: async () => ({ state: 'pending', operation: null }) };
      await gate;
      return { ok: true, json: async () => ({ state: 'committed', operation: { target_revision: 6 } }) };
    },
  }));
  const first = await mount();
  first.changeSettings({ interval_ms: { mode: 'set', value: 60000 } });
  await first.previewFlow(); await first.runTrial();
  await first.applyFlow();
  expect(first.unresolved).toHaveLength(1);
  const key = first.unresolved[0].key;
  // Rebuild: the new instance's edit counter starts from zero again.
  document.body.replaceChildren();
  const rebuilt = document.createElement('native-template-configuration') as any;
  rebuilt.resourceId = 1; document.body.append(rebuilt);
  for (let i = 0; i < 40 && lookups < 2; i++) await settle();
  expect(lookups).toBeGreaterThanOrEqual(2);
  // Edit to a different configuration while the recovery query is in flight.
  rebuilt.changeSettings({ interval_ms: { mode: 'set', value: 70000 } });
  releaseLookup();
  for (let i = 0; i < 20; i++) await settle();
  expect(rebuilt.settings).toEqual({ interval_ms: { mode: 'set', value: 70000 } });
  expect(rebuilt.dirty).toBe(true);
  expect(rebuilt.applyResult).toBeNull();
  expect(authFetch.mock.calls.some((entry: unknown[]) => String(entry[0]).includes(`/operations/${key}`))).toBe(true);
});


/* --- immediate collection ------------------------------------------------ */

const collectTask = (overrides: Record<string, unknown> = {}) => ({
  id: 'task-0001', job_id: 'job-0001', state: 'accepted', revision: 5,
  resolution_identity: hash('a'), outcome: null, error_code: null,
  created_at: '2026-10-29T12:00:00.000Z', started_at: null, finished_at: null, ...overrides,
});
const collectAnswer = (state: string, overrides: Record<string, unknown> = {}) => ({
  collect: true, resource: { type: 'instance', id: 1 }, caller_key: 'stored-key', state,
  task: collectTask({ state, outcome: state === 'completed' ? 'sampled' : null }),
  samples: state === 'completed' ? [{
    id: 'sample-1', metric: { id: 'db.uptime_seconds', semantic_version: '1.0.0' }, unit: 's',
    value: 78602, observed_at: '2026-10-29T12:00:01.000Z', quality: { status: 'good' }, attempt_ids: ['a'],
  }] : [],
  attempts: state === 'completed' ? [{ id: 'a', collector_id: 'mysql-status', status: 'succeeded' }] : [],
  ...overrides,
});
const collectButton = (element: any, text = '立即采集') =>
  [...element.shadowRoot.querySelectorAll('button')].find((button: HTMLButtonElement) => button.textContent?.trim() === text) as HTMLButtonElement | undefined;

it('a late failed collection lookup cannot install its key on another resource', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let lookupStarted = false;
  // Match dynamic caller keys while leaving all other routes unchanged.
  const base = routes({ '/collect': () => ({ ok: false, status: 503, json: async () => ({ error: 'unavailable' }) }) });
  authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (/\/instance\/1\/collect\/[^/]+$/.test(url)) { lookupStarted = true; await gate; return { ok: false, status: 503, json: async () => ({ error: 'unavailable' }) }; }
    return base(url, init);
  });
  const element = await mount();
  const action = element.collectNow();
  for (let i = 0; i < 40 && !lookupStarted; i++) await settle();
  expect(lookupStarted).toBe(true);
  element.resourceId = 2;
  for (let i = 0; i < 40 && (!element.loaded || element.collectPendingKey); i++) await settle();
  release(); await action;
  expect(element.collectPendingKey).toBeNull();
  expect(sessionStorage.getItem('slide.metric-collect.v1:user-7:instance:1')).not.toBeNull();
  expect(sessionStorage.getItem('slide.metric-collect.v1:user-7:instance:2')).toBeNull();
});

it('a late lookup for the previous principal cannot overwrite a new principal request', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let lookupStarted = false;
  const base = routes({ '/collect': () => ({ ok: false, status: 503, json: async () => ({ error: 'unavailable' }) }) });
  authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (/\/instance\/1\/collect\/[^/]+$/.test(url)) { lookupStarted = true; await gate; return { ok: false, status: 503, json: async () => ({ error: 'unavailable' }) }; }
    return base(url, init);
  });
  const element = await mount();
  const action = element.collectNow();
  for (let i = 0; i < 40 && !lookupStarted; i++) await settle();
  expect(lookupStarted).toBe(true);
  signedIn(8);
  element.collectPendingKey = 'new-key';
  sessionStorage.setItem('slide.metric-collect.v1:user-8:instance:1', JSON.stringify({ key: 'new-key', revision: 5 }));
  release(); await action;
  expect(element.collectPendingKey).toBe('new-key');
  expect(JSON.parse(sessionStorage.getItem('slide.metric-collect.v1:user-8:instance:1') ?? '{}').key).toBe('new-key');
});

it('refuses to send an in-memory key that has no durable intent', async () => {
  authFetch.mockImplementation(routes());
  const element = await mount();
  element.collectPendingKey = 'orphan-key';
  await element.collectNow();
  expect(authFetch.mock.calls.some(entry => String(entry[0]).endsWith('/collect') && entry[1]?.method === 'POST')).toBe(false);
  expect(element.collectStorageError).toBeTruthy();
});

it('keeps the original collection intent when its task is unknown', async () => {
  const storageKey = 'slide.metric-collect.v1:user-7:instance:1';
  window.sessionStorage.setItem(storageKey, JSON.stringify({ key: 'stored-key', revision: 5 }));
  authFetch.mockImplementation(routes({
    '/collect/stored-key': () => ({ ok: true, json: async () => collectAnswer('unknown') }),
  }));
  const element = await mount();
  for (let i = 0; i < 40 && element.collectResult?.state !== 'unknown'; i++) await settle();
  expect(element.collectPendingKey).toBe('stored-key');
  expect(JSON.parse(window.sessionStorage.getItem(storageKey) ?? '{}')).toEqual({ key: 'stored-key', revision: 5 });
});

it('does not send a collection after an unresolved lookup fails', async () => {
  window.sessionStorage.setItem('slide.metric-collect.v1:user-7:instance:1', JSON.stringify({ key: 'stored-key', revision: 5 }));
  let posts = 0;
  authFetch.mockImplementation(routes({
    '/collect/stored-key': () => ({ ok: false, status: 503, json: async () => ({ error: 'unavailable' }) }),
    '/collect': () => { posts++; return { ok: true, json: async () => collectAnswer('accepted') }; },
  }));
  const element = await mount();
  await settle();
  await element.collectNow();
  expect(posts).toBe(0);
  expect(element.collectPendingKey).toBe('stored-key');
});

it('retries an authoritatively absent intent with its original revision', async () => {
  window.sessionStorage.setItem('slide.metric-collect.v1:user-7:instance:1', JSON.stringify({ key: 'stored-key', revision: 4 }));
  let body: { caller_key: string; expected_revision: number } | undefined;
  authFetch.mockImplementation(routes({
    '/collect/stored-key': () => ({ ok: true, json: async () => collectAnswer('absent', { task: null }) }),
    '/collect': (_url: string, init?: RequestInit) => {
      body = JSON.parse(String(init?.body));
      return { ok: true, json: async () => collectAnswer('accepted') };
    },
  }));
  const element = await mount();
  for (let i = 0; i < 40 && element.collectResult?.state !== 'absent'; i++) await settle();
  await element.collectNow();
  expect(body).toEqual({ caller_key: 'stored-key', expected_revision: 4 });
  element.stopCollectPolling();
});

it('manual collection sends the published revision and shows only this task\'s samples', async () => {
  let polls = 0;
  let key = '';
  const base = routes();
  authFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (url.endsWith('/collect') && method === 'POST') {
      const body = JSON.parse(String(init?.body));
      expect(body.expected_revision).toBe(5);
      key = body.caller_key;
      expect(key).toMatch(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
      // The key is persisted before the request reaches the server.
      expect(JSON.parse(window.sessionStorage.getItem('slide.metric-collect.v1:user-7:instance:1') ?? '{}').key).toBe(key);
      return { ok: true, json: async () => collectAnswer('accepted', { caller_key: key }) };
    }
    if (key && url.endsWith(`/collect/${key}`)) {
      polls += 1;
      return { ok: true, json: async () => collectAnswer('completed', { caller_key: key }) };
    }
    return base(url, init);
  });
  const element = await mount();
  getButton(element.shadowRoot, '查看采集运行').click();
  await element.collectNow();
  for (let i = 0; i < 30 && element.collectResult?.state !== 'completed'; i++) await new Promise(resolve => setTimeout(resolve, 100));
  expect(polls).toBeGreaterThan(0);
  expect(element.collectResult.state).toBe('completed');
  const text = element.shadowRoot.textContent;
  expect(text).toContain('任务已完成');
  expect(text).toContain('已写入本次正式样本');
  expect(text).toContain('78602');
  // The key was cleared once the outcome settled.
  expect(window.sessionStorage.getItem('slide.metric-collect.v1:user-7:instance:1')).toBeNull();
});

it('a fresh collection persists its key before the request is sent', async () => {
  let persistedAtSend: string | null = null;
  authFetch.mockImplementation(routes({
    '/collect': (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      persistedAtSend = window.sessionStorage.getItem('slide.metric-collect.v1:user-7:instance:1');
      expect(JSON.parse(persistedAtSend ?? '{}').key).toBe(body.caller_key);
      return { ok: true, json: async () => collectAnswer('accepted', { caller_key: body.caller_key }) };
    },
  }));
  const element = await mount();
  await element.collectNow();
  expect(persistedAtSend).not.toBeNull();
  expect(element.collectResult.state).toBe('accepted');
  // The request is not settled, so its key remains recoverable after a refresh.
  expect(window.sessionStorage.length).toBe(1);
  element.stopCollectPolling();
});

it('a refresh queries the stored key instead of starting a second collection', async () => {
  window.sessionStorage.setItem(`slide.metric-collect.v1:user-7:instance:1`,
    JSON.stringify({ key: 'stored-key', revision: 5 }));
  authFetch.mockImplementation(routes({
    '/collect/stored-key': () => ({ ok: true, json: async () => collectAnswer('completed') }),
  }));
  const element = await mount();
  for (let i = 0; i < 40 && element.collectResult?.state !== 'completed'; i++) await settle();
  expect(element.collectResult?.state).toBe('completed');
  expect(authFetch.mock.calls.some(entry => String(entry[0]).endsWith('/collect') && entry[1]?.method === 'POST')).toBe(false);
  expect(authFetch.mock.calls.some(entry => String(entry[0]).endsWith('/collect/stored-key'))).toBe(true);
  expect(window.sessionStorage.length).toBe(0);
});

it('a failed storage write refuses the request before it is sent', async () => {
  authFetch.mockImplementation(routes());
  const element = await mount();
  getButton(element.shadowRoot, '查看采集运行').click();
  const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('QuotaExceededError'); });
  try {
    await element.collectNow();
    expect(authFetch.mock.calls.some(entry => String(entry[0]).endsWith('/collect') && entry[1]?.method === 'POST')).toBe(false);
    expect(element.shadowRoot.textContent).toContain('会话存储');
  } finally { setItem.mockRestore(); }
});

it('an unconfirmed collection response is resolved by querying the same key, never resent blindly', async () => {
  let posts = 0;
  const key = 'collect-recovered';
  authFetch.mockImplementation(routes({
    [`/collect/${key}`]: () => ({ ok: true, json: async () => collectAnswer('completed') }),
    '/collect': () => { posts += 1; return { ok: false, status: 503, json: async () => ({ error: 'COLLECT_STORE_UNAVAILABLE' }) }; },
  }));
  const element = await mount();
  // The same key is used by the recovery query and by any retry of this action.
  window.sessionStorage.setItem(`slide.metric-collect.v1:user-7:instance:1`, JSON.stringify({ key, revision: 5 }));
  element.collectPendingKey = key;
  await element.collectNow();
  expect(posts).toBe(0);
  expect(element.collectResult?.state).toBe('completed');
  expect(element.collectPendingKey).toBeNull();
});

it('MAX238 unchecking the last template checks the stopped draft without writing before confirmation', async () => {
  const pin = binding().template_pins[0];
  authFetch.mockImplementation(routes({
    '/preview': () => ({ ok: true, json: async () => disabledPreview(false) }),
    '/trial': (_url, init) => ({ ok: true, json: async () => ({
      ...disabledTrial(JSON.parse(String(init?.body)).receipt_id), decision: 'unsupported',
    }) }),
    '/unbind-preview': () => ({ ok: true, json: async () => ({
      revision: 5, removed_pins: [pin], remaining_pins: [], removed_items: [], triggers: [], history: 'retained',
    }) }),
  }));
  const element = await mount();
  setTemplate(element, 'MySQL 基础监控', false);
  const candidate = { expected_revision: 5, template_pins: [], overrides: { enabled: 'disable' }, group_id: null };
  expect(element.requestBody()).toEqual(candidate);
  expect(element.trial).toBeNull();
  expect(element.preview).toBeNull();
  expect(jsonOf('/unbind-preview')).toBeNull();
  expect(jsonOf('/apply')).toBeNull();

  await element.previewFlow(); await element.updateComplete;
  expect(jsonOf('/probe')).toBeNull();
  expect(jsonOf('/preview')).toEqual(candidate);
  expect(flowButton(element, '核对停用配置').disabled).toBe(false);
  await element.runTrial(); await element.updateComplete;
  expect(flowButton(element, '应用配置').disabled).toBe(false);
  const receiptId = element.trial.receipt_id;
  await element.beginApply(); await element.updateComplete;
  expect(element.removalOpen).toBe(true);
  expect(jsonOf('/apply')).toBeNull();
  getButton(element.shadowRoot, '确认并应用').click();
  expect(jsonOf('/apply')).toEqual({ ...candidate, receipt_id: receiptId, caller_key: expect.any(String) });
});

it('MAX238 labels a stopped binding separately from the previous collection generation', async () => {
  const stopped = binding(); stopped.template_pins = [];
  stopped.application = { ...stopped.application, status: 'applied', applied_revision: 5 };
  stopped.pending.plan.settings.enabled = false;
  const status = collectionStatus();
  Object.assign(status.binding, { published_revision: 5, applied_revision: 5 });
  Object.assign(status.formal_visibility, { first_observed_at: '2026-10-29T11:59:00.000Z', last_observed_at: '2026-10-29T11:59:00.000Z' });
  authFetch.mockImplementation(routes({
    '/template-bindings/instance/1': () => ({ ok: true, json: async () => stopped }),
    '/config/resources/instance/1/status': () => ({ ok: true, json: async () => status }),
  }));
  const element = await mount(); await element.updateComplete;
  const current = element.shadowRoot.querySelector('.state-card');
  expect(current.textContent).toContain('采集已停用');
  expect(current.querySelector('time')).toBeNull();
});

it('distinguishes matched, unrecognized, and other resource templates and orders matched first when showing all', async () => {
  const allTemplates = {
    templates: [
      { template_id: 'tpl-oracle', name: 'Oracle 11g by ODBC', status: 'active', current_published_version: 1, resource_types: ['instance'], versions: [{ version: 1, content_hash: `sha256:${'1'.repeat(64)}`, status: 'published' }] },
      { template_id: 'tpl-unknown', name: 'Custom Draftless', status: 'active', current_published_version: 1, resource_types: [], versions: [{ version: 1, content_hash: `sha256:${'2'.repeat(64)}`, status: 'published' }] },
      { template_id: 'tpl-linux', name: 'Linux by Zabbix agent', status: 'active', current_published_version: 1, resource_types: ['server'], versions: [{ version: 1, content_hash: `sha256:${'3'.repeat(64)}`, status: 'published' }] },
    ],
    next_cursor: null,
  };
  authFetch.mockImplementation(routes({
    '/template-bindings/server/1': () => ({ ok: true, json: async () => binding({ template_pins: [] }) }),
    '/config/resources/server/1/status': () => ({ ok: true, json: async () => collectionStatus('unbound') }),
    '/config/resources/server/1/recommendations': () => ({ ok: true, json: async () => ({ resource: { type: 'server', id: 1 }, evaluated_at: '2026-10-29T12:00:00.000Z', packages: [] }) }),
    '/metrics/templates?': (url: string) => ({
      ok: true,
      json: async () => url.includes('resource_type=server')
        ? { templates: [allTemplates.templates[2]], next_cursor: null }
        : allTemplates,
    }),
  }));
  const element = document.createElement('native-template-configuration') as any;
  element.resourceType = 'server';
  element.resourceId = 1;
  document.body.append(element);
  for (let i = 0; i < 40 && !element.loaded; i++) await settle();
  await element.updateComplete;
  const rowsBefore = [...element.shadowRoot.querySelectorAll('.table-name')].map((el: any) => el.textContent);
  expect(rowsBefore).toEqual(['Linux by Zabbix agent']);

  const toggle = element.shadowRoot.querySelector('input[aria-label="显示全部授权模板"]') as HTMLInputElement;
  toggle.checked = true;
  toggle.dispatchEvent(new Event('change'));
  await new Promise(resolve => setTimeout(resolve, 0));
  await element.updateComplete;

  const rowsAfter = [...element.shadowRoot.querySelectorAll('.table-name')].map((el: any) => el.textContent);
  expect(rowsAfter).toEqual(['Linux by Zabbix agent', 'Custom Draftless', 'Oracle 11g by ODBC']);
  const text = element.shadowRoot.textContent;
  expect(text).toContain('类型未识别');
  expect(text).toContain('其他资源：数据库');
});
