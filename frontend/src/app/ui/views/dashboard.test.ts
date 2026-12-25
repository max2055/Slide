import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deferred } from '../../../testing/test-harness.ts';

const { authFetch } = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));
import './dashboard.js';
import { t } from '../../i18n/index.js';
import { monitoringFilter, monitoringOptions, monitoringPresentation } from '../components/resource-monitoring-status.js';
import { compareRisk, freshness, isRisk, latestMetric, runState, safeDashboardReturn, scopedItems, summarize, usableMetric, type OverviewItem } from './dashboard-model.js';

const now = Date.now();
const item = (overrides: Partial<OverviewItem> = {}): OverviewItem => ({
  resource: { type: 'server', id: 1 }, label: 'host', status: 'online', quality: 'good', freshness: 'fresh',
  observedAt: new Date(now).toISOString(), unresolvedAlerts: 0, alertIds: [], impactScope: [], relationCount: 0, gaps: [], ...overrides,
});
const metric = (value: number | null, extra = {}) => ({
  metricId: 'cpu_usage', value, quality: value === null ? 'unknown' : 'good',
  observedAt: new Date(now).toISOString(), validUntil: new Date(now + 300_000).toISOString(), ...extra,
});
const okJson = (body: unknown) => ({ ok: true, json: async () => body });

async function mountDashboard() {
  const el = document.createElement('dashboard-page') as any;
  document.body.append(el);
  await new Promise(r => setTimeout(r, 0));
  await el.updateComplete;
  return el;
}

beforeEach(() => { authFetch.mockReset(); localStorage.setItem('permissions', '["*"]'); });
afterEach(() => { document.body.replaceChildren(); history.replaceState({}, '', '/'); });

describe('operations overview semantics', () => {
  it('combines monitoring details, derives 4-state health, deduplicates alerts, checks metrics, ranks risks, and validates return targets', () => {
    expect(monitoringOptions().map(([, l]) => l)).toEqual(['监控状态', '采集正常', '有告警', '待检查', '未监控']);
    expect([monitoringFilter('stale'), monitoringFilter('paused')]).toEqual(['unknown', 'unbound']);
    const s = { id: 1, source: 'hertzbeat', task: 'up', sample: 'fresh', sampleAt: now, alert: 'unknown' } as const;
    expect(monitoringPresentation(s)).toMatchObject({ label: '采集正常', reason: expect.stringContaining('告警状态未知') });
    expect(monitoringPresentation({ ...s, task: 'down' })).toMatchObject({ label: '待检查', reason: expect.stringContaining('任务异常') });
    expect(monitoringPresentation({ ...s, sample: 'stale' })).toMatchObject({ label: '待检查', reason: expect.stringContaining('样本已过期') });
    expect(monitoringPresentation({ ...s, task: 'paused' })).toMatchObject({ label: '未监控', reason: '任务已暂停' });
    expect(monitoringPresentation({ ...s, task: 'paused', alert: 'firing' }).label).toBe('有告警');

    for (const r of [
      item({ freshness: 'stale' }), item({ observedAt: null, freshness: 'missing' }),
      item({ gaps: ['OBSERVATIONS_UNAVAILABLE'] }), item({ quality: 'partial' }), item({ attributes: { collectionEnabled: false } }),
    ]) { expect(runState(r)).toBe('unknown'); expect(isRisk(r)).toBe(true); }

    expect(runState(item({ status: 'offline', freshness: 'fresh', quality: 'good' }))).toBe('normal');
    const offlineNoData = item({ status: 'offline', freshness: 'missing', observedAt: null });
    expect(runState(offlineNoData)).toBe('unknown');
    expect(summarize([offlineNoData]).unknown).toBe(1);
    expect(runState(item({ observedAt: new Date(now + 60_000).toISOString() }))).toBe('unknown');
    expect(runState(item({ unresolvedAlerts: 1, alertSeverity: 'info' }))).toBe('normal');
    expect(runState(item({ unresolvedAlerts: 1, alertSeverity: 'warning', freshness: 'stale' }))).toBe('warning');
    expect(runState(item({ unresolvedAlerts: 2, alertSeverity: 'critical', freshness: 'missing', observedAt: null }))).toBe('critical');
    expect(runState(item({ unresolvedAlerts: 1, alertSeverity: 'p0', freshness: 'stale' }))).toBe('critical');
    for (const attrs of [{ bindingState: 'unbound', templateBound: false }, { bindingState: 'stopped', templateBound: false }, { collectionEnabled: false }]) {
      expect(runState(item({ unresolvedAlerts: 1, alertSeverity: 'p0', attributes: attrs }))).toBe('unknown');
    }

    const db = item({ resource: { type: 'instance', id: 1 }, unresolvedAlerts: 2, alertSeverity: 'warning', alertIds: ['10', '11'], attributes: { dbType: 'mysql' } });
    const srv = item({ unresolvedAlerts: 1, alertSeverity: 'critical', alertIds: ['10'] });
    const ov = { collectedAt: '', dataQuality: 'complete', items: [db, srv, db] };
    expect(summarize(scopedItems(ov, 'all'))).toMatchObject({ total: 2, alerts: 2, abnormal: 2, critical: 1, warning: 1 });
    expect(summarize(scopedItems(ov, 'server'))).toMatchObject({ total: 1, alerts: 1, critical: 1 });
    expect(scopedItems(ov, 'instance', '', 'postgresql')).toHaveLength(0);
    expect(scopedItems(ov, 'all', 'host')).toHaveLength(2);
    expect(summarize([item({ alertsTruncated: true })]).alertsIncomplete).toBe(true);
    expect(summarize([item({ gaps: ['ALERTS_UNAVAILABLE'] })]).alertsUnavailable).toBe(true);

    expect([usableMetric(metric(0)), usableMetric(metric(null)), usableMetric(metric(0, { reason: 'unsupported_metric', quality: 'unknown' })), usableMetric(metric(42, { validUntil: new Date(now - 1).toISOString() }))]).toEqual([true, false, false, false]);
    expect(latestMetric(item({ observations: [metric(4, { observedAt: new Date(now - 1000).toISOString() }), metric(null)] }), 'cpu_usage')?.value).toBeNull();
    expect(freshness(item({ observedAt: new Date(now - 600_000).toISOString() }))).toBe('stale');

    const crit = item({ resource: { type: 'network_device', id: 2 }, unresolvedAlerts: 1, alertSeverity: 'critical', freshness: 'missing', observedAt: null });
    const warn = item({ resource: { type: 'server', id: 3 }, unresolvedAlerts: 1, alertSeverity: 'warning' });
    const missing = item({ freshness: 'missing', observedAt: null });
    expect(compareRisk(crit, warn)).toBeLessThan(0);
    expect(compareRisk(warn, missing)).toBeLessThan(0);

    expect(safeDashboardReturn('/dashboard?scope=server&page=2')).toBe('/dashboard?scope=server&page=2');
    for (const bad of ['https://evil.example/dashboard', '//evil.example/dashboard', '/settings']) expect(safeDashboardReturn(bad)).toBeNull();
  });
});

describe('dashboard behavior', () => {
  it('uses unified monitoring facts for status, risk, alert counts, and reversible detail filter', async () => {
    history.replaceState({}, '', '/dashboard?scope=all&q=host&hours=168&page=2');
    const base = { task: 'up', sample: 'fresh', sampleAt: now, alertCount: null, alertSeverity: null, alertId: null } as const;
    const mon = (type: OverviewItem['resource']['type'], id: number, monitoring: OverviewItem['monitoring']) =>
      item({ resource: { type, id }, label: `host ${type} ${id}`, monitoring, status: 'inactive', observedAt: null, freshness: 'missing', attributes: { templateBound: false }, unresolvedAlerts: 99, alertIds: ['99'] });
    authFetch.mockResolvedValue(okJson({
      collectedAt: new Date(now).toISOString(),
      items: [
        mon('instance', 1, { ...base, alertCount: 1, alertSeverity: 'warning', alertId: 26 }),
        mon('server', 1, base),
        mon('network_device', 1, { ...base, alertCount: 0, alertsPartial: true }),
        mon('instance', 2, { ...base, task: 'unbound', sample: 'empty', sampleAt: null, alertCount: 0 }),
        mon('instance', 3, { ...base, task: 'down', sample: 'stale', alertCount: 0 }),
      ],
    }));
    const dashboard = document.createElement('dashboard-page');
    document.body.append(dashboard);
    const root = dashboard.shadowRoot!;
    const details = () => root.querySelector('#resource-details')?.textContent;
    await vi.waitFor(() => expect(details()).toContain(`${t('operationsOverview.details')} · 5`));
    expect(root.querySelector('.risk-panel')?.textContent).toContain(`${t('operationsOverview.riskQueue')} · 2`);
    expect(root.querySelector('.health-footer')?.textContent?.replace(/\s+/g, ' ')).toContain('3/5');
    expect([...root.querySelectorAll('[role="button"]')].map(n => n.getAttribute('aria-label'))).toEqual(expect.arrayContaining([
      `${t('operationsOverview.alertingResources')} 1`, `${t('operationsOverview.activeAlerts')} 1`,
    ]));
    expect([...root.querySelectorAll('#resource-details tbody tr td:nth-child(3)')].map(c => c.textContent?.trim())).toEqual(['1', '0', '0', '0', '—']);
    expect(root.querySelector(`#resource-details tbody [title="${t('operationsOverview.activeAlertsUnavailable')}"]`)?.textContent).toBe('—');

    const status = monitoringPresentation({ id: 1, source: 'hertzbeat', task: 'up', sample: 'fresh', sampleAt: now, alert: 'firing' });
    const unboundStatus = monitoringPresentation({ id: 2, source: 'none' });
    const warning = [...root.querySelectorAll<HTMLButtonElement>('.health-count-btn')].find(b => b.textContent?.trim() === `${status.label} 1`)!;
    expect(warning).toBeTruthy();
    expect([...root.querySelectorAll<HTMLButtonElement>('.health-count-btn')].find(b => b.textContent?.trim() === `${unboundStatus.label} 1`)).toBeTruthy();
    expect(root.querySelector('#overview-panel > .notice')).toBeNull();
    expect(details()).toContain(t('operationsOverview.monitoringState'));
    expect(details()).not.toContain(t('operationsOverview.collected'));
    expect(root.querySelector('#resource-details tbody app-badge')?.textContent?.trim().startsWith(status.label)).toBe(true);
    expect([...root.querySelectorAll('.health-count-btn')].filter(b => b.textContent?.trim() === '采集正常 1')).toHaveLength(2);
    expect(root.querySelector('#resource-details app-badge[title*="任务异常"]')?.textContent).toContain('待检查');
    expect(root.querySelector('.health-footer')?.textContent).toContain(t('operationsOverview.monitoringIssues'));
    expect(root.querySelector('.risk-row[data-resource="instance:1"] .risk-next')?.getAttribute('href')).toContain('hertzbeat=alert%3A26');

    warning.click();
    await vi.waitFor(() => expect(details()).toContain(`${t('operationsOverview.details')} · 1`));
    expect([warning.getAttribute('aria-pressed'), new URL(location.href).searchParams.get('detailType'), new URL(location.href).searchParams.has('page')]).toEqual(['true', 'instance', false]);
    warning.click();
    await vi.waitFor(() => expect(details()).toContain(`${t('operationsOverview.details')} · 5`));
    const url = new URL(location.href);
    expect([warning.getAttribute('aria-pressed'), url.searchParams.has('state'), url.searchParams.has('detailType'), url.searchParams.get('q')]).toEqual(['false', false, false, 'host']);
  });

  it('omits legacy metric ranking, stops aging timers on detach, handles recovery, stale responses, failure, and partial/revoked snapshots', async () => {
    vi.useFakeTimers(); vi.setSystemTime(now);
    try {
      authFetch.mockResolvedValue(okJson({ collectedAt: new Date(now).toISOString(), items: [item({ resource: { type: 'instance', id: 7 }, label: 'MySQL', status: 'healthy', attributes: { dbType: 'mysql' }, monitoring: { task: 'up', sample: 'fresh', sampleAt: now, alertCount: 0, alertSeverity: null, alertId: null } })] }));
      const d1 = document.createElement('dashboard-page') as any;
      document.body.append(d1); await vi.advanceTimersByTimeAsync(0); await d1.updateComplete;
      expect(d1.shadowRoot.querySelector('.metric-ranking')).toBeNull();
      expect(d1.shadowRoot.querySelector('#resource-details app-badge')?.getAttribute('variant')).toBe('ok');
      expect(authFetch).toHaveBeenCalledTimes(1);
      d1.remove(); expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }

    // Recovery refresh preserves date draft & detaches cleanly
    authFetch.mockResolvedValue(okJson({ collectedAt: new Date(now).toISOString(), items: [] }));
    const d2 = document.createElement('dashboard-page') as any;
    document.body.append(d2); await d2.updateComplete;
    d2.startDate = '2026-10-01';
    const loadSpy = vi.spyOn(d2, 'loadDashboardData');
    window.dispatchEvent(new CustomEvent('slide-service-recovered'));
    expect(loadSpy).toHaveBeenCalledOnce(); expect(d2.startDate).toBe('2026-10-01');
    d2.remove(); window.dispatchEvent(new CustomEvent('slide-service-recovered'));
    expect(loadSpy).toHaveBeenCalledOnce();

    // Preserves last snapshot on 500, ignores stale older response, drops stale rows on partial/403, keeps alertCount null on ALERTS_UNAVAILABLE
    const d3 = document.createElement('dashboard-page') as any;
    const snap = { collectedAt: new Date(now).toISOString(), items: [item()] };
    d3.resourceOverview = snap;
    authFetch.mockResolvedValueOnce({ ok: false, status: 500 });
    await d3.loadDashboardData();
    expect(d3.resourceOverview).toBe(snap); expect(d3.error).not.toBe('');

    const slow = deferred<unknown>();
    authFetch.mockReturnValueOnce(slow.promise).mockResolvedValueOnce(okJson({ items: [item({ label: 'new' })] }));
    const first = d3.loadDashboardData(); await d3.loadDashboardData();
    slow.resolve(okJson({ items: [item({ label: 'old' })] })); await first;
    expect(d3.resourceOverview.items[0].label).toBe('new');

    authFetch.mockResolvedValueOnce(okJson({ items: [], unavailableTypes: ['server'], dataQuality: 'partial' }));
    await d3.loadDashboardData();
    expect(d3.resourceOverview.items).toEqual([]); expect(d3.error).not.toBe('');

    authFetch.mockResolvedValueOnce(okJson({ items: [item({ gaps: ['ALERTS_UNAVAILABLE'] })] }));
    await d3.loadDashboardData();
    expect(d3.resourceOverview.items[0].monitoring?.alertCount).toBeNull();
    expect(summarize([d3.resourceOverview.items[0]]).alertsUnavailable).toBe(true);

    authFetch.mockResolvedValueOnce({ ok: false, status: 403 });
    await d3.loadDashboardData();
    expect(d3.resourceOverview).toBeNull(); expect(d3.error).not.toBe('');
  });

  it('restores safe URL scope, keeps KPI filters non-destructive, handles capacity trend scope, risk clearing, semantic KPIs, and evidence hierarchy', async () => {
    history.replaceState({}, '', '/dashboard?scope=server&page=2&hours=banana');
    const okMon = { task: 'up', sample: 'fresh', sampleAt: now, alertCount: 0, alertSeverity: null, alertId: null } as const;
    const alertMon = { task: 'up', sample: 'fresh', sampleAt: now, alertCount: 1, alertSeverity: 'critical', alertId: 1 } as const;
    authFetch.mockResolvedValue(okJson({ items: [item({ monitoring: okMon }), item({ resource: { type: 'server', id: 2 }, monitoring: alertMon })] }));
    const d1 = await mountDashboard();
    expect([d1.resourceScope, d1.selectedHours]).toEqual(['server', 168]);
    expect(authFetch.mock.calls.map(([u]) => u)).toEqual(['/api/resources/overview']);
    expect(d1.shadowRoot.querySelectorAll('stat-card')).toHaveLength(4);
    expect(d1.shadowRoot.querySelector('.trend-chart-container')).toBeNull();
    expect(d1._formatBytes(2.71)).toBe('2.71 GB');

    d1.selectDetail('warning'); await d1.updateComplete;
    expect(d1._visibleResourceItems()).toHaveLength(2);
    expect(d1.shadowRoot.querySelector('app-data-table').rows).toHaveLength(1);
    expect(authFetch.mock.calls.every(([, o]) => !o?.method)).toBe(true);
    const href = d1.shadowRoot.querySelector('a[href*="server-detail"]').getAttribute('href');
    expect(href).toMatch(/id=2.*returnTo=|returnTo=.*id=2/);
    d1.remove();

    // Selected risk clearing & capacity total scope
    const d2 = document.createElement('dashboard-page') as any;
    d2.selectedRisk = 'server:1';
    d2.resourceOverview = { items: [item({ unresolvedAlerts: 1, alertSeverity: 'critical', alertIds: ['1'] })] };
    d2.normalizeSelection(); expect(d2.selectedRisk).toBe('server:1');
    authFetch.mockResolvedValueOnce(okJson({ items: [item()] }));
    await d2.loadDashboardData();
    expect(d2.selectedRisk).toBe(''); expect(location.search).not.toContain('risk=');
    d2.resourceScope = 'instance'; d2.engine = 'postgresql'; d2.selectedRisk = 'instance:1';
    d2.resourceOverview = { items: [item({ resource: { type: 'instance', id: 1 }, unresolvedAlerts: 1, alertSeverity: 'critical', attributes: { dbType: 'mysql' } })] };
    d2.normalizeSelection(); expect(d2.selectedRisk).toBe('');

    d2.engine = '';
    d2.resourceOverview = { items: [1, 2].map(id => item({ resource: { type: 'instance', id }, label: `db-${id}` })) };
    authFetch.mockResolvedValue(okJson({ trend: [] }));
    d2.normalizeSelection(); expect(d2.selectedInstanceId).toBeNull();
    await d2.loadTrend(); expect(authFetch.mock.lastCall?.[0]).toContain('instance_ids=1%2C2');
    d2.search = 'db-2'; await d2.loadTrend(); expect(authFetch.mock.lastCall?.[0]).toContain('instance_ids=2');
    d2.selectedInstanceId = 2; await d2.loadTrend(); expect(authFetch.mock.lastCall?.[0]).toContain('instance_id=2');
    d2.search = 'absent'; d2.normalizeSelection(); authFetch.mockClear(); await d2.loadTrend(); expect(authFetch).not.toHaveBeenCalled();

    // Semantic KPI variants + evidence hierarchy + chat:view diagnosis gating
    history.replaceState({}, '', '/');
    authFetch.mockResolvedValue(okJson({ items: [
      item({ resource: { type: 'server', id: 1 }, monitoring: alertMon, status: 'offline', freshness: 'stale', impactScope: [{ type: 'instance', id: 9 }] }),
      item({ resource: { type: 'server', id: 2 }, monitoring: { task: 'down', sample: 'stale', sampleAt: now, alertCount: 0, alertSeverity: null, alertId: null } }),
    ] }));
    const d3 = await mountDashboard();
    const cards = d3.shadowRoot.querySelectorAll('stat-card');
    expect([...cards].map((c: any) => c.variant)).toEqual(['info', 'danger', 'warn', 'warn']);
    cards[2].click(); await d3.updateComplete; expect(cards[2].getAttribute('aria-pressed')).toBe('true');

    const root = d3.shadowRoot;
    expect(root.querySelector('#resource-details').parentElement.id).toBe('overview-panel');
    const risk = root.querySelector('.risk-row');
    expect(risk.querySelectorAll('a')).toHaveLength(2);
    expect(risk.querySelector('.risk-next').href).toContain('/events?view=active');
    expect(risk.querySelector('time').title).toBe(new Date(now).toISOString());
    expect(risk.querySelector('details')).toBeNull();
    risk.querySelector('.relation-select').click(); await d3.updateComplete;
    expect(root.querySelector('#risk-relations').textContent).toContain('#9');
    const tbl = root.querySelector('app-data-table'); await tbl.updateComplete;
    const menu = root.getElementById(tbl.querySelector('button[popovertarget]').getAttribute('popovertarget'));
    expect(menu.getAttribute('popover')).toBe('auto');
    expect(menu.querySelector('a').href).toContain('/server-detail?');
    expect(menu.querySelector('a:last-child').href).toContain('/workbench?entry=');

    d3.resourceOverview = { items: [item({ monitoring: { task: 'unknown', sample: 'unknown', sampleAt: null, alertCount: null, alertSeverity: null, alertId: null } })] };
    await d3.updateComplete;
    expect([cards[2].variant, cards[2].value]).toEqual([undefined, '—']);
    d3.remove();

    // chat:view gating
    history.replaceState({}, '', '/');
    authFetch.mockResolvedValue(okJson({ collectedAt: new Date(now).toISOString(), items: [item({ resource: { type: 'instance', id: 5 }, label: 'mysql-5', monitoring: okMon })] }));
    for (const [perms, canDiag] of [[['view_dashboard', 'chat:view'], true], [['view_dashboard'], false]] as const) {
      localStorage.setItem('permissions', JSON.stringify(perms));
      const d = await mountDashboard();
      const pop = d.shadowRoot.querySelector('[popover="auto"]') as Element;
      expect(Boolean(pop.querySelector('a[href*="/workbench?entry="]'))).toBe(canDiag);
      if (!canDiag) expect(pop.querySelector('button[disabled][title*="chat:view"]')).not.toBeNull();
      d.remove();
    }
  });

  it.each([
    { scenario: 'truncated omitted servers', truncated: true, view: true, manage: true, onboard: false, title: /当前样本未包含服务器|No Servers? in the current sample/i },
    { scenario: 'complete empty servers', truncated: false, view: true, manage: true, onboard: true, title: /尚未纳管 服务器|No managed Servers?/i },
    { scenario: 'read-only empty servers', truncated: false, view: true, manage: false, onboard: false, title: /尚未纳管 服务器|No managed Servers?/i },
    { scenario: 'truncated without access', truncated: true, view: false, manage: false, onboard: false, title: /当前账号无此类资源查看权限|You do not have permission to view this resource type/ },
  ])('separates inventory link from onboarding when $scenario', async ({ truncated, view, manage, onboard, title }) => {
    localStorage.setItem('permissions', JSON.stringify([...(view ? ['servers:view'] : []), ...(manage ? ['servers:manage'] : [])]));
    history.replaceState({}, '', '/dashboard?scope=server');
    authFetch.mockResolvedValue(okJson({ truncated, items: truncated ? [item({ resource: { type: 'instance', id: 1 } })] : [] }));
    const root = (await mountDashboard()).shadowRoot as ShadowRoot;
    expect(root.querySelector('app-empty-state')?.getAttribute('title')).toMatch(title);
    expect(root.querySelector('.notice')?.textContent ?? '').toMatch(truncated ? /数据不完整|Incomplete bounded snapshot/ : /^$/);
    const list = root.querySelector('.scope-toolbar a[href="/servers"]');
    const onboarding = root.querySelector('.inventory-empty a[href="/servers"]');
    if (view) expect(list?.textContent?.trim()).toMatch(/^服务器管理$|^Manage servers$/); else expect(list).toBeNull();
    if (onboard) expect(onboarding?.textContent?.trim()).toMatch(/^纳管资源$|^Manage resources$/); else expect(onboarding).toBeNull();
  });

  it('bounds a filter miss to the current sample when the global snapshot was truncated', async () => {
    history.replaceState({}, '', '/dashboard?scope=server&q=does-not-match');
    authFetch.mockResolvedValue(okJson({ truncated: true, items: [item()] }));
    const root = (await mountDashboard()).shadowRoot as ShadowRoot;
    expect(root.querySelector('app-empty-state')?.getAttribute('title')).toMatch(/当前样本中无筛选结果|No matches in the current sample/);
    expect(root.querySelector('.scope-toolbar a[href="/servers"]')).not.toBeNull();
  });
});
