import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { authFetch } = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));
vi.mock('../components/metric-chart.js', () => {
  if (!customElements.get('metric-chart')) {
    customElements.define('metric-chart', class extends HTMLElement {});
  }
  return {};
});

import './health-score-tab.js';

const response = (body: unknown, ok = true, status = ok ? 200 : 503) => ({
  ok,
  status,
  json: async () => body,
});

const healthyInstance = {
  id: 7,
  health_status: 'healthy',
  health_score: 100,
  hasCredential: true,
  status: 'active',
  last_health_check_at: new Date().toISOString(),
};

const healthyChecks = {
  checks: [{ name: '连接状态', status: 'ok', score: 100 }],
  status: 'healthy',
  created_at: healthyInstance.last_health_check_at,
};

function successfulLoadResponses() {
  return {
    '/health-history?days=7': response([{ health_score: 100, created_at: '2026-08-30T00:00:00.000Z' }]),
    '/health-checks': response(healthyChecks),
    '/collection-capabilities': response([]),
    '/status': response({ effective_enabled: { enabled: true } }),
    '/api/resources/instance/7/overview': response({ item: { resource: {type: 'instance', id: 7}, status: 'healthy', quality: 'good', freshness: 'fresh', observedAt: healthyInstance.last_health_check_at, gaps: [], unresolvedAlerts: 0 } }),
    '/api/database/instances/7': response(healthyInstance),
  };
}

function mockResponses(responses: Record<string, ReturnType<typeof response> | (() => unknown)>) {
  authFetch.mockImplementation(async (url: string | undefined) => {
    const requestUrl = String(url ?? '');
    const key = requestUrl.endsWith('/status') ? '/status' : requestUrl.endsWith('/overview') ? '/api/resources/instance/7/overview' : requestUrl.includes('/health-history')
      ? '/health-history?days=7'
      : requestUrl.includes('/health-checks')
        ? '/health-checks'
        : requestUrl.includes('/collection-capabilities')
          ? '/collection-capabilities'
          : '/api/database/instances/7';
    const value = responses[key];
    if (typeof value === 'function') return value();
    return value;
  });
}

async function settle(element: HTMLElement & { updateComplete: Promise<unknown> }) {
  await element.updateComplete;
  await new Promise((resolve) => setTimeout(resolve, 0));
  await element.updateComplete;
}

async function renderHistoryTab() {
  mockResponses(successfulLoadResponses());
  const element = document.createElement('health-score-tab') as HTMLElement & {
    instanceId: number;
    updateComplete: Promise<unknown>;
  };
  element.instanceId = 7;
  document.body.append(element);
  await settle(element);
  expect(element.shadowRoot?.querySelector('.score-status')?.textContent).toBe('未知');
  return element;
}

describe('health-score-tab read-only history handling', () => {
  beforeEach(() => authFetch.mockReset());

  afterEach(() => {
    document.body.replaceChildren();
  });

  it('shows historical checks without presenting unknown checks as zero or healthy', async () => {
    const at = new Date().toISOString();
    mockResponses({
      '/health-history?days=7': response([]),
      '/health-checks': response({ status: 'unknown', created_at: at, checks: [{ name: '表空间使用率', status: 'unknown', score: 0, message: '权限不足' }] }),
    });
    const element = document.createElement('health-score-tab') as any;
    element.instanceId = 7;
    document.body.append(element);
    await settle(element);
    element.expandedChecks = true;
    await settle(element);
    expect(element.shadowRoot?.textContent).toContain('当前证据不足以展示检查评分');
    expect(element.shadowRoot?.querySelector('.check-score')).toBeNull();
    expect(element.shadowRoot?.querySelector('.score-status')?.textContent).toBe('未知');
  });

  it('shows a compact unknown state and only reads historical health endpoints', async () => {
    const element = await renderHistoryTab();

    expect(element.shadowRoot?.querySelector('.score-status')?.textContent).toBe('未知');
    expect(element.shadowRoot?.textContent).not.toMatch(/采集能力状态|采集：|正式观测：/);
    expect(element.shadowRoot?.querySelector('metric-chart')?.getAttribute('title')).toContain('历史');
    expect(authFetch.mock.calls.map(([url]) => url)).toEqual([
      '/api/database/instances/7/health-history?days=7',
      '/api/database/instances/7/health-checks',
    ]);
  });

  it('clears history chart when refresh responses are not OK', async () => {
    const element = await renderHistoryTab();
    mockResponses({
      '/health-history?days=7': response({ error: 'unavailable' }, false),
      '/health-checks': response({ error: 'unavailable' }, false),
    });

    const refresh = (element as any)._loadData();
    expect((element as any)._getLatestScore()).toBeNull();
    await refresh;
    await settle(element);

    expect(element.shadowRoot?.querySelector('.score-status')?.textContent).toBe('未知');
    expect(element.shadowRoot?.querySelector('metric-chart')).toBeNull();
  });

  it('keeps history readable when health-checks response is malformed', async () => {
    const element = await renderHistoryTab();
    mockResponses({
      '/health-history?days=7': response([{ health_score: 100, created_at: '2026-08-30T00:00:00.000Z' }]),
      '/health-checks': {
        ok: true,
        status: 200,
        json: async () => { throw new Error('invalid checks payload'); },
      },
    });

    await (element as any)._loadData();
    await settle(element);

    expect(element.shadowRoot?.querySelector('metric-chart')).toBeTruthy();
    expect((element as any)._getLatestScore()).toBeNull();
    expect(element.shadowRoot?.querySelector('.score-status')?.textContent).toBe('未知');
  });

  it('withholds current check scores when current health status is unknown', async () => {
    mockResponses({
      '/health-history?days=7': response([{ health_score: 100, created_at: '2026-08-30T00:00:00.000Z' }]),
      '/health-checks': response(healthyChecks),
    });

    const element = document.createElement('health-score-tab') as HTMLElement & {
      instanceId: number;
      updateComplete: Promise<unknown>;
    };
    element.instanceId = 7;
    document.body.append(element);
    await settle(element);

    (element as any).expandedChecks = true;
    await settle(element);
    expect(element.shadowRoot?.querySelector('.score-status')?.textContent).toBe('未知');
    expect(element.shadowRoot?.querySelector('metric-chart')?.getAttribute('title')).toContain('历史');
    expect(element.shadowRoot?.querySelector('.check-score')).toBeNull();
  });
});
