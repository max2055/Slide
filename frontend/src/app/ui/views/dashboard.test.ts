import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const { authFetch } = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));
import './dashboard.js';
import { t } from '../../i18n/index.js';
import { monitoringFilter, monitoringOptions, monitoringPresentation } from '../components/resource-monitoring-status.js';
import { collectionRisk, compareRisk, freshness, isRisk, latestMetric, runState, safeDashboardReturn, scopedItems, summarize, usableMetric, type OverviewItem } from './dashboard-model.js';
const now = Date.now();
function item(overrides: Partial<OverviewItem> = {}): OverviewItem {
  return { resource: { type: 'server', id: 1 }, label: 'host', status: 'online', quality: 'good', freshness: 'fresh', observedAt: new Date(now).toISOString(), unresolvedAlerts: 0, alertIds: [], impactScope: [], relationCount: 0, gaps: [], ...overrides };
}
const metric = (value: number | null, extra = {}) => ({ metricId: 'cpu_usage', value, quality: value === null ? 'unknown' : 'good', observedAt: new Date(now).toISOString(), validUntil: new Date(now + 300_000).toISOString(), ...extra });
beforeEach(() => { authFetch.mockReset(); localStorage.setItem('permissions', '["*"]'); });
afterEach(() => { document.body.replaceChildren(); history.replaceState({}, '', '/'); });

describe('operations overview semantics', () => {
  it('combines monitoring details into four filters and keeps the reasons available', () => {
    expect(monitoringOptions(false).map(([, label]) => label)).toEqual(['全部监控状态', '采集正常', '有告警', '待检查', '未监控']);
    expect(monitoringFilter('stale', false)).toBe('unknown');
    expect(monitoringFilter('paused', false)).toBe('unbound');
    const summary = { id: 1, source: 'hertzbeat', task: 'up', sample: 'fresh', sampleAt: now, alert: 'unknown' } as const;
    expect(monitoringPresentation(summary)).toMatchObject({ label: '采集正常', reason: expect.stringContaining('告警状态未知') });
    expect(monitoringPresentation({ ...summary, task: 'down' })).toMatchObject({ label: '待检查', reason: expect.stringContaining('任务异常') });
    expect(monitoringPresentation({ ...summary, sample: 'stale' })).toMatchObject({ label: '待检查', reason: expect.stringContaining('样本已过期') });
    expect(monitoringPresentation({ ...summary, task: 'paused' })).toMatchObject({ label: '未监控', reason: '任务已暂停' });
    expect(monitoringPresentation({ ...summary, task: 'paused', alert: 'firing' }).label).toBe('有告警');
  });

  it('derives unified 4-state Zabbix-aligned observation health without a separate unavailable state', () => {
    for (const resource of [
      item({ freshness: 'stale' }),
      item({ observedAt: null, freshness: 'missing' }),
      item({ gaps: ['OBSERVATIONS_UNAVAILABLE'] }),
      item({ quality: 'partial' }),
      item({ attributes: { collectionEnabled: false } }),
    ]) {
      expect(runState(resource)).toBe('unknown'); expect(isRisk(resource)).toBe(true);
    }
    // Unchecked offline server with fresh good observations and no warning+ alerts -> normal
    expect(runState(item({ status: 'offline', freshness: 'fresh', quality: 'good' }))).toBe('normal');
    // Offline server without fresh observations or alerts -> unknown (待确认), not unavailable
    const offlineNoData = item({ status: 'offline', freshness: 'missing', observedAt: null });
    expect(runState(offlineNoData)).toBe('unknown');
    expect(summarize([offlineNoData]).unknown).toBe(1);
    // Future observation -> unknown
    expect(runState(item({ observedAt: new Date(now + 60_000).toISOString() }))).toBe('unknown');
    // Info-only alert does not downgrade normal; warning/critical take precedence even when stale
    expect(runState(item({ unresolvedAlerts: 1, alertSeverity: 'info' }))).toBe('normal');
    expect(runState(item({ unresolvedAlerts: 1, alertSeverity: 'warning', freshness: 'stale' }))).toBe('warning');
    expect(runState(item({ unresolvedAlerts: 2, alertSeverity: 'critical', freshness: 'missing', observedAt: null }))).toBe('critical');
    expect(runState(item({ unresolvedAlerts: 1, alertSeverity: 'p0', freshness: 'stale' }))).toBe('critical');
    // Unbound template or stopped collection stays unknown even with legacy unresolved alerts
    expect(runState(item({ unresolvedAlerts: 1, alertSeverity: 'p0', attributes: { bindingState: 'unbound', templateBound: false } }))).toBe('unknown');
    expect(runState(item({ unresolvedAlerts: 1, alertSeverity: 'critical', attributes: { bindingState: 'stopped', templateBound: false } }))).toBe('unknown');
    expect(runState(item({ unresolvedAlerts: 1, alertSeverity: 'p0', attributes: { collectionEnabled: false } }))).toBe('unknown');
  });
  it('deduplicates resource and alert IDs while retaining acknowledged unresolved counts', () => {
    const db = item({ resource: { type: 'instance', id: 1 }, unresolvedAlerts: 2, alertSeverity: 'warning', alertIds: ['10', '11'], attributes: { dbType: 'mysql' } });
    const server = item({ unresolvedAlerts: 1, alertSeverity: 'critical', alertIds: ['10'] });
    const overview = { collectedAt: '', dataQuality: 'complete', items: [db, server, db] };
    expect(summarize(scopedItems(overview, 'all'))).toMatchObject({ total: 2, alerts: 2, abnormal: 2, critical: 1, warning: 1 });
    expect(summarize(scopedItems(overview, 'server'))).toMatchObject({ total: 1, alerts: 1, critical: 1 });
    expect(scopedItems(overview, 'instance', '', 'postgresql')).toHaveLength(0);
    expect(scopedItems(overview, 'all', 'host')).toHaveLength(2);
  });
  it('marks truncated and failed alert counts as incomplete rather than exact zero', () => {
    expect(summarize([item({ alertsTruncated: true })]).alertsIncomplete).toBe(true);
    expect(summarize([item({ gaps: ['ALERTS_UNAVAILABLE'] })]).alertsUnavailable).toBe(true);
  });
  it('preserves zero, missing, unsupported, expired and newest invalid values separately', () => {
    expect(usableMetric(metric(0))).toBe(true);
    expect(usableMetric(metric(null))).toBe(false);
    expect(usableMetric(metric(0, { reason: 'unsupported_metric', quality: 'unknown' }))).toBe(false);
    expect(usableMetric(metric(42, { validUntil: new Date(now - 1).toISOString() }))).toBe(false);
    const resource = item({ observations: [metric(4, { observedAt: new Date(now - 1000).toISOString() }), metric(null)] });
    expect(latestMetric(resource, 'cpu_usage')?.value).toBeNull();
    expect(freshness(item({ observedAt: new Date(now - 600_000).toISOString() }))).toBe('stale');
  });
  it('prioritizes critical alerts over warning alerts and missing observations', () => {
    const crit = item({ resource: { type: 'network_device', id: 2 }, unresolvedAlerts: 1, alertSeverity: 'critical', freshness: 'missing', observedAt: null });
    const warn = item({ resource: { type: 'server', id: 3 }, unresolvedAlerts: 1, alertSeverity: 'warning' });
    const missing = item({ freshness: 'missing', observedAt: null });
    expect(runState(crit)).toBe('critical');
    expect(runState(warn)).toBe('warning');
    expect(compareRisk(crit, warn)).toBeLessThan(0);
    expect(compareRisk(warn, missing)).toBeLessThan(0);
  });
  it('only accepts same-origin dashboard return targets', () => {
    expect(safeDashboardReturn('/dashboard?scope=server&page=2')).toBe('/dashboard?scope=server&page=2');
    expect(safeDashboardReturn('https://evil.example/dashboard')).toBeNull();
    expect(safeDashboardReturn('//evil.example/dashboard')).toBeNull();
    expect(safeDashboardReturn('/settings')).toBeNull();
  });
});

describe('dashboard behavior', () => {
  it('uses the same current monitoring facts for status, risk, alert counts and a reversible detail filter', async () => {
    history.replaceState({}, '', '/dashboard?scope=all&q=host&hours=168&page=2');
    const base = { task: 'up', sample: 'fresh', sampleAt: now, alertCount: null, alertSeverity: null, alertId: null } as const;
    const monitored = (type: OverviewItem['resource']['type'], id: number, monitoring: OverviewItem['monitoring']) =>
      item({ resource: { type, id }, label: `host ${type} ${id}`, monitoring,
        status: 'inactive', observedAt: null, freshness: 'missing',
        attributes: { templateBound: false }, unresolvedAlerts: 99, alertIds: ['99'] });
    const snapshot = [
      monitored('instance', 1, { ...base, alertCount: 1, alertSeverity: 'warning', alertId: 26 }),
      monitored('server', 1, base),
      monitored('network_device', 1, { ...base, alertCount: 0, alertsPartial: true }),
      monitored('instance', 2, { ...base, task: 'unbound', sample: 'empty', sampleAt: null, alertCount: 0 }),
      monitored('instance', 3, { ...base, task: 'down', sample: 'stale', alertCount: 0 }),
    ];
    authFetch.mockResolvedValue({ ok: true, json: async () => ({
      collectedAt: new Date(now).toISOString(), monitoringCutover: true, items: snapshot,
    }) });
    const dashboard = document.createElement('dashboard-page');
    document.body.append(dashboard);
    const root = dashboard.shadowRoot!;
    const details = () => root.querySelector('#resource-details')?.textContent;
    await vi.waitFor(() => expect(details()).toContain(`${t('operationsOverview.details')} · 5`));
    expect(root.querySelector('.risk-panel')?.textContent).toContain(`${t('operationsOverview.riskQueue')} · 2`);
    expect(root.querySelector('.health-footer')?.textContent?.replace(/\s+/g, ' ')).toContain('3/5');
    expect([...root.querySelectorAll('[role="button"]')].map(node => node.getAttribute('aria-label'))).toEqual(expect.arrayContaining([
      `${t('operationsOverview.alertingResources')} 1`,
      `${t('operationsOverview.activeAlerts')} 1`,
    ]));
    const alertCells = [...root.querySelectorAll('#resource-details tbody tr td:nth-child(3)')].map(cell => cell.textContent?.trim());
    expect(alertCells).toEqual(['1', '0', '0', '0', '—']);
    expect(root.querySelector('#resource-details tbody [title="' + t('operationsOverview.activeAlertsUnavailable') + '"]')?.textContent).toBe('—');
    const status = monitoringPresentation({ id: 1, source: 'hertzbeat', task: 'up', sample: 'fresh', sampleAt: now, alert: 'firing' });
    const unboundStatus = monitoringPresentation({ id: 2, source: 'none' });
    const warning = [...root.querySelectorAll<HTMLButtonElement>('.health-count-btn')].find(button => button.textContent?.trim() === `${status.label} 1`)!;
    const unbound = [...root.querySelectorAll<HTMLButtonElement>('.health-count-btn')].find(button => button.textContent?.trim() === `${unboundStatus.label} 1`)!;
    expect(warning).toBeTruthy();
    expect(unbound).toBeTruthy();
    expect(root.querySelector('#overview-panel > .notice')).toBeNull();
    expect(details()).toContain(t('operationsOverview.monitoringState'));
    expect(details()).not.toContain(t('operationsOverview.collected'));
    expect(root.querySelector('#resource-details tbody app-badge')?.textContent?.trim().startsWith(status.label)).toBe(true);
    expect([...root.querySelectorAll('.health-count-btn')].filter(button => button.textContent?.trim() === '采集正常 1')).toHaveLength(2);
    expect(root.querySelector('#resource-details app-badge[title*="任务异常"]')?.textContent).toContain('待检查');
    expect(root.querySelector('.health-footer')?.textContent).toContain(t('operationsOverview.monitoringIssues'));
    expect(root.querySelector('.risk-row[data-resource="instance:1"] .risk-next')?.getAttribute('href')).toContain('hertzbeat=alert%3A26');
    warning.click();
    await vi.waitFor(() => expect(details()).toContain(`${t('operationsOverview.details')} · 1`));
    expect(warning.getAttribute('aria-pressed')).toBe('true');
    expect(new URL(location.href).searchParams.get('detailType')).toBe('instance');
    expect(new URL(location.href).searchParams.has('page')).toBe(false);
    warning.click();
    await vi.waitFor(() => expect(details()).toContain(`${t('operationsOverview.details')} · 5`));
    const url = new URL(location.href);
    expect(warning.getAttribute('aria-pressed')).toBe('false');
    expect(url.searchParams.has('state')).toBe(false);
    expect(url.searchParams.has('detailType')).toBe(false);
    expect(url.searchParams.get('q')).toBe('host');
  });

  it('ranks one known database engine at a time and shows one empty result for stale observations', async () => {
    history.replaceState({}, '', '/dashboard?scope=instance');
    const database = (id: number, dbType: string, observations: OverviewItem['observations']) => item({
      resource: { type: 'instance', id }, label: `${dbType}-${id}`, attributes: { dbType }, observations,
    });
    const snapshot = [
      database(1, 'mysql', [metric(25)]),
      database(2, 'mysql', [metric(70)]),
      database(3, 'mysql', [metric(55)]),
      database(4, 'mysql', [metric(15)]),
      database(5, 'mysql', [metric(24)]),
      database(6, 'mysql', [metric(65)]),
      database(7, 'mysql', [metric(95, { observedAt: new Date(now - 1_000).toISOString() }), metric(null)]),
      database(8, 'mysql', [metric(99, { reason: 'unsupported_metric' })]),
      database(9, 'postgresql', [metric(0)]),
      database(10, 'oracle', [metric(99, { validUntil: new Date(now - 1_000).toISOString() })]),
      database(11, 'unknown', [metric(100)]),
    ];
    authFetch.mockImplementation(async (url: string) => ({
      ok: true,
      json: async () => url === '/api/resources/overview'
        ? { collectedAt: new Date(now).toISOString(), items: snapshot }
        : { trend: [] },
    }));
    const dashboard = document.createElement('dashboard-page');
    document.body.append(dashboard);
    const rank = () => dashboard.shadowRoot!.querySelector('.metric-ranking')!;
    const rankRows = () => [...rank().querySelectorAll<HTMLTableRowElement>('tbody tr')];
    await vi.waitFor(() => expect(rankRows().map(row => [
      row.cells[0].textContent?.trim(), row.querySelector('a')?.textContent, row.querySelector('strong')?.textContent,
    ])).toEqual([['1', 'mysql-2', '70%'], ['2', 'mysql-6', '65%'], ['3', 'mysql-3', '55%'], ['4', 'mysql-1', '25%'], ['5', 'mysql-5', '24%']]));
    expect(rankRows()[0].querySelector('time')?.dateTime).toBe(new Date(now).toISOString());
    const detailUrl = new URL(rankRows()[0].querySelector('a')!.href);
    expect(detailUrl.pathname).toBe('/instance-detail');
    expect(detailUrl.searchParams.get('id')).toBe('2');
    expect(detailUrl.searchParams.get('returnTo')).toBe('/dashboard?scope=instance');
    const selector = rank().querySelector<HTMLSelectElement>('select')!;
    expect([...selector.options].map(option => option.value)).toEqual(['mysql', 'postgresql', 'oracle']);
    const chooseEngine = (value: string) => {
      selector.value = value;
      selector.dispatchEvent(new Event('change', { bubbles: true }));
    };
    chooseEngine('postgresql');
    await vi.waitFor(() => expect(rankRows().map(row => row.querySelector('strong')?.textContent)).toEqual(['0%']));
    expect(location.search).toBe('?scope=instance');
    chooseEngine('oracle');
    await vi.waitFor(() => expect(rank().querySelectorAll('.rank-empty')).toHaveLength(1));
    expect(rank().querySelector('.rank-empty')?.textContent).toBe(t('operationsOverview.noEngineMetric'));
    expect(rankRows()).toHaveLength(0);
  });

  it('expires an open MySQL overview without a network refresh and stops aging after detach', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    try {
      const mysql = item({ resource: { type: 'instance', id: 7 }, label: 'MySQL example', status: 'healthy',
        attributes: { dbType: 'mysql' }, observedAt: new Date(now - 290_000).toISOString() });
      authFetch.mockResolvedValue({ ok: true, json: async () => ({ collectedAt: new Date(now).toISOString(), items: [mysql] }) });
      const dashboard = document.createElement('dashboard-page') as any;
      document.body.append(dashboard);
      await vi.advanceTimersByTimeAsync(0);
      await dashboard.updateComplete;
      const badge = () => dashboard.shadowRoot.querySelector('app-badge[title]')?.getAttribute('variant');
      expect(badge()).toBe('ok');
      await vi.advanceTimersByTimeAsync(30_000);
      await dashboard.updateComplete;
      expect(badge()).toBe('muted');
      expect(authFetch).toHaveBeenCalledTimes(1);
      dashboard.remove();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      document.body.replaceChildren();
      vi.useRealTimers();
    }
  });
  it('refreshes read data on recovery while retaining a date draft and cleans up on detach', async () => {
    authFetch.mockResolvedValue({ ok: true, json: async () => ({ collectedAt: new Date().toISOString(), items: [] }) });
    const dashboard = document.createElement('dashboard-page') as any;
    document.body.append(dashboard);
    await dashboard.updateComplete;
    dashboard.startDate = '2026-10-01';
    const load = vi.spyOn(dashboard, 'loadDashboardData');
    window.dispatchEvent(new CustomEvent('slide-service-recovered'));
    expect(load).toHaveBeenCalledOnce();
    expect(dashboard.startDate).toBe('2026-10-01');
    dashboard.remove();
    window.dispatchEvent(new CustomEvent('slide-service-recovered'));
    expect(load).toHaveBeenCalledOnce();
  });
  it('preserves the last successful snapshot after refresh failure', async () => {
    const dashboard = document.createElement('dashboard-page') as any;
    const snapshot = { collectedAt: new Date().toISOString(), items: [item()] };
    dashboard.resourceOverview = snapshot;
    authFetch.mockResolvedValue({ ok: false, status: 500 });
    await dashboard.loadDashboardData();
    expect(dashboard.resourceOverview).toBe(snapshot); expect(dashboard.error).not.toBe('');
  });
  it('ignores an older snapshot response after a newer refresh', async () => {
    let resolve!: (response: unknown) => void;
    authFetch.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    authFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ items: [item({ label: 'new' })] }) });
    const dashboard = document.createElement('dashboard-page') as any;
    const first = dashboard.loadDashboardData(); await dashboard.loadDashboardData();
    resolve({ ok: true, json: async () => ({ items: [item({ label: 'old' })] }) }); await first;
    expect(dashboard.resourceOverview.items[0].label).toBe('new');
  });
  it('restores safe URL scope and only requests database history on demand', async () => {
    history.replaceState({}, '', '/dashboard?scope=server&page=2&hours=banana');
    authFetch.mockResolvedValue({ ok: true, json: async () => ({ items: [item()] }) });
    const dashboard = document.createElement('dashboard-page') as any;
    document.body.append(dashboard); await new Promise(done => setTimeout(done, 0)); await dashboard.updateComplete;
    expect(dashboard.resourceScope).toBe('server'); expect(dashboard.selectedHours).toBe(168);
    expect(authFetch.mock.calls.map(([url]) => url)).toEqual(['/api/resources/overview']);
    expect(dashboard.shadowRoot.querySelectorAll('stat-card')).toHaveLength(4);
    expect(dashboard.shadowRoot.querySelector('.trend-chart-container')).toBeNull();
    expect(dashboard._formatBytes(2.71)).toBe('2.71 GB');
  });
  it('KPI filters do not alter baseline counts or trigger analysis requests', async () => {
    authFetch.mockResolvedValue({ ok: true, json: async () => ({ items: [item(), item({ resource: { type: 'server', id: 2 }, unresolvedAlerts: 1, alertSeverity: 'critical', alertIds: ['1'] })] }) });
    const dashboard = document.createElement('dashboard-page') as any;
    document.body.append(dashboard); await new Promise(done => setTimeout(done, 0)); await dashboard.updateComplete;
    dashboard.selectDetail('critical'); await dashboard.updateComplete;
    expect(dashboard._visibleResourceItems()).toHaveLength(2);
    expect(dashboard.shadowRoot.querySelector('app-data-table').rows).toHaveLength(1);
    expect(authFetch.mock.calls.every(([, options]) => !options?.method)).toBe(true);
    const href = dashboard.shadowRoot.querySelector('a[href*="server-detail"]').getAttribute('href');
    expect(href).toContain('id=2'); expect(href).toContain('returnTo=');
  });
});

describe('partial inventory refresh', () => {
  it('retains only the failed type from the previous successful snapshot', async () => {
    const dashboard = document.createElement('dashboard-page') as any;
    dashboard.resourceOverview = { items: [item({ label: 'old server' })] };
    authFetch.mockResolvedValue({ ok: true, json: async () => ({ items: [], unavailableTypes: ['server'], dataQuality: 'partial' }) });
    await dashboard.loadDashboardData();
    expect(dashboard.resourceOverview.items[0].label).toBe('old server');
    expect(dashboard.error).not.toBe('');
  });
});

describe('failure and truncation regressions', () => {
  it('does not confirm healthy when a previously firing alert lookup fails', async () => {
    const dashboard = document.createElement('dashboard-page') as any;
    dashboard.resourceOverview = { items: [item({ unresolvedAlerts: 1, alertIds: ['critical'], alertsObservedAt: new Date().toISOString() })] };
    authFetch.mockResolvedValue({ ok: true, json: async () => ({ items: [item({ gaps: ['ALERTS_UNAVAILABLE'] })] }) });
    await dashboard.loadDashboardData();
    const resource = dashboard.resourceOverview.items[0];
    expect(resource.unresolvedAlerts).toBe(1); expect(runState(resource)).toBe('unknown'); expect(isRisk(resource)).toBe(true);
    expect(summarize([resource]).alertsUnavailable).toBe(true);
  });
  it.each([
    { scenario: 'a truncated sample omitted servers', truncated: true, view: true, manage: true, onboard: false, title: /当前样本未包含服务器|No Servers? in the current sample/i },
    { scenario: 'a complete server inventory is empty', truncated: false, view: true, manage: true, onboard: true, title: /尚未纳管 服务器|No managed Servers?/i },
    { scenario: 'a read-only server inventory is empty', truncated: false, view: true, manage: false, onboard: false, title: /尚未纳管 服务器|No managed Servers?/i },
    { scenario: 'a truncated sample with no server access', truncated: true, view: false, manage: false, onboard: false, title: /当前账号无此类资源查看权限|You do not have permission to view this resource type/ },
  ])('separates the inventory link from onboarding when $scenario', async ({ truncated, view, manage, onboard, title }) => {
    const permissions = [...(view ? ['servers:view'] : []), ...(manage ? ['servers:manage'] : [])];
    localStorage.setItem('permissions', JSON.stringify(permissions));
    history.replaceState({}, '', '/dashboard?scope=server');
    const items = truncated ? [item({ resource: { type: 'instance', id: 1 } })] : [];
    authFetch.mockResolvedValue({ ok: true, json: async () => ({ truncated, items }) });
    const dashboard = document.createElement('dashboard-page') as any;
    document.body.append(dashboard);
    await new Promise(done => setTimeout(done, 0));
    await dashboard.updateComplete;

    const root = dashboard.shadowRoot as ShadowRoot;
    expect(root.querySelector('app-empty-state')?.getAttribute('title')).toMatch(title);
    expect(root.querySelector('.notice')?.textContent ?? '').toMatch(truncated ? /数据不完整|Incomplete bounded snapshot/ : /^$/);
    const list = root.querySelector('.scope-toolbar a[href="/servers"]');
    const onboarding = root.querySelector('.inventory-empty a[href="/servers"]');
    if (view) expect(list?.textContent?.trim()).toMatch(/^服务器管理$|^Manage servers$/);
    else expect(list).toBeNull();
    if (onboard) expect(onboarding?.textContent?.trim()).toMatch(/^纳管资源$|^Manage resources$/);
    else expect(onboarding).toBeNull();
  });

  it('bounds a filter miss to the current sample when the global snapshot was truncated', async () => {
    history.replaceState({}, '', '/dashboard?scope=server&q=does-not-match');
    authFetch.mockResolvedValue({ ok: true, json: async () => ({ truncated: true, items: [item()] }) });
    const dashboard = document.createElement('dashboard-page') as any;
    document.body.append(dashboard);
    await new Promise(done => setTimeout(done, 0));
    await dashboard.updateComplete;
    const root = dashboard.shadowRoot as ShadowRoot;
    expect(root.querySelector('app-empty-state')?.getAttribute('title')).toMatch(/当前样本中无筛选结果|No matches in the current sample/);
    expect(root.querySelector('.scope-toolbar a[href="/servers"]')).not.toBeNull();
  });
});

describe('compact overview selection', () => {
  it('clears a selected risk when a refreshed snapshot or engine filter hides it', async () => {
    const dashboard = document.createElement('dashboard-page') as any;
    dashboard.selectedRisk = 'server:1';
    dashboard.resourceOverview = { items: [item({ unresolvedAlerts: 1, alertSeverity: 'critical', alertIds: ['1'] })] };
    dashboard.normalizeSelection(); expect(dashboard.selectedRisk).toBe('server:1');
    authFetch.mockResolvedValue({ ok: true, json: async () => ({ items: [item()] }) });
    await dashboard.loadDashboardData();
    expect(dashboard.selectedRisk).toBe(''); expect(location.search).not.toContain('risk=');
    dashboard.resourceScope = 'instance'; dashboard.engine = 'postgresql'; dashboard.selectedRisk = 'instance:1';
    dashboard.resourceOverview = { items: [item({ resource: { type: 'instance', id: 1 }, unresolvedAlerts: 1, alertSeverity: 'critical', attributes: { dbType: 'mysql' } })] };
    dashboard.normalizeSelection(); expect(dashboard.selectedRisk).toBe('');
  });
  it('uses semantic KPI variants only for known nonzero risk and reflects detail selection', async () => {
    authFetch.mockResolvedValue({ ok: true, json: async () => ({ items: [item({ freshness: 'stale', unresolvedAlerts: 1, alertSeverity: 'critical', alertIds: ['1'] })] }) });
    const dashboard = document.createElement('dashboard-page') as any;
    document.body.append(dashboard); await new Promise(done => setTimeout(done, 0)); await dashboard.updateComplete;
    const cards = dashboard.shadowRoot.querySelectorAll('stat-card');
    expect([...cards].map((card: any) => card.variant)).toEqual(['info', 'danger', 'warn', 'warn']);
    cards[2].click(); await dashboard.updateComplete;
    expect(cards[2].getAttribute('aria-pressed')).toBe('true');
    dashboard.resourceOverview = { items: [item({ gaps: ['ALERTS_UNAVAILABLE'] })] }; await dashboard.updateComplete;
    expect(cards[2].variant).toBeUndefined(); expect(cards[2].value).toBe('—');
  });
});


describe('capacity total scope', () => {
  it('uses all filtered instance IDs by default and preserves explicit instance selection', async () => {
    const dashboard = document.createElement('dashboard-page') as any;
    dashboard.resourceScope = 'instance';
    dashboard.resourceOverview = { items: [1, 2].map(id => item({ resource: { type: 'instance', id }, label: `db-${id}` })) };
    authFetch.mockResolvedValue({ ok: true, json: async () => ({ trend: [] }) });
    dashboard.normalizeSelection(); expect(dashboard.selectedInstanceId).toBeNull();
    await dashboard.loadTrend(); expect(authFetch.mock.lastCall?.[0]).toContain('instance_ids=1%2C2');
    dashboard.search = 'db-2'; await dashboard.loadTrend(); expect(authFetch.mock.lastCall?.[0]).toContain('instance_ids=2');
    dashboard.selectedInstanceId = 2; await dashboard.loadTrend(); expect(authFetch.mock.lastCall?.[0]).toContain('instance_id=2');
    dashboard.search = 'absent'; dashboard.normalizeSelection(); authFetch.mockClear(); await dashboard.loadTrend(); expect(authFetch).not.toHaveBeenCalled();
  });
});

describe('overview evidence hierarchy', () => {
  it('keeps expired risks actionable with observation provenance and full-width details', async () => {
    authFetch.mockResolvedValue({ ok: true, json: async () => ({ items: [item({ status: 'offline', freshness: 'stale', unresolvedAlerts: 2, alertIds: ['1', '2'], impactScope: [{ type: 'instance', id: 9 }] })] }) });
    const dashboard = document.createElement('dashboard-page') as any;
    document.body.append(dashboard); await new Promise(done => setTimeout(done, 0)); await dashboard.updateComplete;
    const root = dashboard.shadowRoot;
    expect(root.querySelector('#resource-details').parentElement.id).toBe('overview-panel');
    const risk = root.querySelector('.risk-row');
    expect(risk.querySelectorAll('a')).toHaveLength(2);
    expect(risk.querySelector('.risk-next').href).toContain('/events?view=aggregate&resource=server%3A1');
    expect(risk.querySelector('time').title).toBe(item().observedAt);
    expect(risk.querySelector('details')).toBeNull();
    risk.querySelector('.relation-select').click(); await dashboard.updateComplete;
    expect(root.querySelector('#risk-relations').textContent).toContain('#9');
    const table = root.querySelector('app-data-table'); await table.updateComplete;
    const trigger = table.querySelector('button[popovertarget]');
    const menu = root.getElementById(trigger.getAttribute('popovertarget'));
    expect(menu.getAttribute('popover')).toBe('auto');
    expect(menu.querySelector('a').href).toContain('/server-detail?');
    expect(menu.querySelector('a:last-child').href).toContain('/workbench?entry=');
  });
  it('clears resource content on a revoked overview response', async () => {
    const dashboard = document.createElement('dashboard-page') as any;
    dashboard.resourceOverview = { items: [item({ status: 'offline' })] };
    authFetch.mockResolvedValue({ ok: false, status: 403 });
    await dashboard.loadDashboardData();
    expect(dashboard.resourceOverview).toBeNull();
    expect(dashboard.error).not.toBe('');
  });
});
