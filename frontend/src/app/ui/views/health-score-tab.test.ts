import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { jsonResponse } from '../../../testing/test-harness.ts';

const { authFetch } = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));
vi.mock('../components/metric-chart.js', () => {
  if (!customElements.get('metric-chart')) customElements.define('metric-chart', class extends HTMLElement {});
  return {};
});
import './health-score-tab.js';

const nowIso = new Date().toISOString();
const healthyChecks = { checks: [{ name: '连接状态', status: 'ok', score: 100 }], status: 'healthy', created_at: nowIso };
const historyRows = [{ health_score: 100, created_at: '2026-08-30T00:00:00.000Z' }];
const settle = async (el: any) => { await el.updateComplete; await new Promise(r => setTimeout(r, 0)); await el.updateComplete; };

function mockResponses(map: Record<string, unknown>) {
  authFetch.mockImplementation(async (u?: string) => {
    const s = String(u ?? '');
    const key = s.endsWith('/status') ? '/status' : s.endsWith('/overview') ? '/overview'
      : s.includes('/health-history') ? '/health-history?days=7' : s.includes('/health-checks') ? '/health-checks' : '/instance';
    const v = map[key]; return typeof v === 'function' ? v() : v;
  });
}
async function mountTab(map: Record<string, unknown> = { '/health-history?days=7': jsonResponse(historyRows), '/health-checks': jsonResponse(healthyChecks) }) {
  mockResponses(map);
  const el = document.createElement('health-score-tab') as any;
  el.instanceId = 7; document.body.append(el); await settle(el);
  return el;
}

describe('health-score-tab read-only history handling', () => {
  beforeEach(() => authFetch.mockReset());
  afterEach(() => document.body.replaceChildren());

  it('renders unknown checks honestly, only queries history endpoints, withholds check scores, and handles refresh/malformed errors', async () => {
    // Unknown checks never appear as zero/healthy
    const e1 = await mountTab({ '/health-history?days=7': jsonResponse([]), '/health-checks': jsonResponse({ status: 'unknown', created_at: nowIso, checks: [{ name: '表空间使用率', status: 'unknown', score: 0, message: '权限不足' }] }) });
    e1.expandedChecks = true; await settle(e1);
    expect([e1.shadowRoot.textContent.includes('当前证据不足以展示检查评分'), e1.shadowRoot.querySelector('.check-score'), e1.shadowRoot.querySelector('.score-status')?.textContent])
      .toEqual([true, null, '未知']);
    e1.remove(); authFetch.mockReset();

    // Compact unknown state, history-only endpoints, withheld check scores
    const e2 = await mountTab();
    expect([e2.shadowRoot.querySelector('.score-status')?.textContent, e2.shadowRoot.querySelector('metric-chart')?.getAttribute('title')?.includes('历史')]).toEqual(['未知', true]);
    expect(e2.shadowRoot.textContent).not.toMatch(/采集能力状态|采集：|正式观测：/);
    expect(authFetch.mock.calls.map(([u]) => u)).toEqual(['/api/database/instances/7/health-history?days=7', '/api/database/instances/7/health-checks']);
    e2.expandedChecks = true; await settle(e2);
    expect(e2.shadowRoot.querySelector('.check-score')).toBeNull();

    // Refresh failure clears chart
    mockResponses({ '/health-history?days=7': jsonResponse({ error: 'unavailable' }, 503), '/health-checks': jsonResponse({ error: 'unavailable' }, 503) });
    const refresh = e2._loadData(); expect(e2._getLatestScore()).toBeNull(); await refresh; await settle(e2);
    expect([e2.shadowRoot.querySelector('.score-status')?.textContent, e2.shadowRoot.querySelector('metric-chart')]).toEqual(['未知', null]);

    // Malformed health-checks still keeps history chart readable
    mockResponses({ '/health-history?days=7': jsonResponse(historyRows), '/health-checks': { ok: true, status: 200, json: async () => { throw new Error('invalid checks payload'); } } });
    await e2._loadData(); await settle(e2);
    expect([Boolean(e2.shadowRoot.querySelector('metric-chart')), e2._getLatestScore(), e2.shadowRoot.querySelector('.score-status')?.textContent]).toEqual([true, null, '未知']);
  });
});
