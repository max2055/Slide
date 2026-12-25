import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reportLifecycleSteps } from './deep-smoke.js';
import { workflow } from './test-kit.js';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const callsOf = (mock: ReturnType<typeof vi.fn>) => mock.mock.calls.map(([url, init]: any) => `${init?.method ?? 'GET'} ${new URL(String(url)).pathname}`);

describe('deep smoke report detail id & workflow path template contract', () => {
  beforeEach(() => vi.spyOn(console, 'log').mockImplementation(() => {}));
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it('fetches the created report id instead of historical id 1 and fails on detail id mismatch', async () => {
    for (const [createdId, hasHist, detailId, shouldPass] of [[42, true, 42, true], [77, false, 77, true], [42, false, 1, false]] as const) {
      const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
        const path = new URL(url).pathname, method = init?.method ?? 'GET';
        if (method === 'POST' && path === '/api/reports/generate') return json({ id: createdId, status: 'completed' });
        if (method === 'GET' && path === '/api/reports') return json(hasHist ? [{ id: 1 }, { id: createdId }] : [{ id: createdId }]);
        if (method === 'GET' && path === `/api/reports/${createdId}`) return json({ id: detailId, name: detailId === createdId ? 'created' : 'historical' });
        if (method === 'GET' && path === '/api/reports/1') return hasHist ? json({ id: 1, name: 'historical' }) : new Response('missing', { status: 404 });
        return new Response('missing', { status: 404 });
      });
      vi.stubGlobal('fetch', fetchMock);
      const res = await workflow('report-lifecycle', reportLifecycleSteps());
      expect(reportLifecycleSteps()[3]?.path).toBe('/api/reports/${{id}}');
      expect(res.passed).toBe(shouldPass);
      if (shouldPass) {
        expect(res.stepResults.map(s => s.passed)).toEqual([true, true, true, true]);
        expect(callsOf(fetchMock)).toContain(`GET /api/reports/${createdId}`);
        expect(callsOf(fetchMock).some(c => c.endsWith('/api/reports/1'))).toBe(false);
      } else {
        expect(res.stepResults[3]).toMatchObject({ name: '4. GET report detail', passed: false, status: 200 });
      }
    }
  });

  it('substitutes path & top-level body tokens and rejects nested, missing, or non-scalar templates before fetch', async () => {
    const okFetch = vi.fn(async () => json({ id: 42 })).mockResolvedValueOnce(json({ id: 42 })).mockResolvedValueOnce(json({ id: 42, ok: true }));
    vi.stubGlobal('fetch', okFetch);
    const ok = await workflow('probe', [
      { name: 'extract', method: 'POST', path: '/create', extract: 'id' },
      { name: 'use', method: 'POST', path: '/fixtures/${{id}}', body: { id: '${{id}}', nested: { label: 'kept' } }, assert: (_r, body: any, vars) => body.id === 42 && body.ok === true && vars.id === 42 },
    ]);
    expect([ok.passed, callsOf(okFetch)[1], JSON.parse(String((okFetch.mock.calls[1][1] as RequestInit).body))]).toEqual([true, 'POST /fixtures/42', { id: 42, nested: { label: 'kept' } }]);

    const nestedFetch = vi.fn(async () => json({ id: 42 }));
    vi.stubGlobal('fetch', nestedFetch);
    const nested = await workflow('nested', [
      { name: 'extract', method: 'POST', path: '/create', extract: 'id' },
      { name: 'bad', method: 'POST', path: '/fixtures/${{id}}', body: { nested: { id: '${{id}}' }, items: ['${{id}}'] } },
    ]);
    expect([nested.passed, nested.stepResults[1], callsOf(nestedFetch)]).toEqual([false, expect.objectContaining({ passed: false, status: 0, error: 'nested template is outside the supported contract at nested.id' }), ['POST /create']]);

    const missingFetch = vi.fn(); vi.stubGlobal('fetch', missingFetch);
    const missing = await workflow('missing', [{ name: 'detail', method: 'GET', path: '/api/reports/${{id}}' }]);
    expect([missingFetch.mock.calls.length, missing.stepResults[0]?.error]).toEqual([0, 'unresolved path template ${{id}}']);

    const scalarFetch = vi.fn(async () => json({ id: { raw: 42 } })); vi.stubGlobal('fetch', scalarFetch);
    const scalar = await workflow('scalar', [{ name: 'create', method: 'POST', path: '/create', extract: 'id' }, { name: 'detail', method: 'GET', path: '/api/reports/${{id}}' }]);
    expect([scalarFetch.mock.calls.length, scalar.stepResults[1]?.error]).toEqual([1, 'path template ${{id}} is not a scalar']);

    const bodyFetch = vi.fn(); vi.stubGlobal('fetch', bodyFetch);
    const bodyRes = await workflow('body', [{ name: 'use', method: 'POST', path: '/fixtures', body: { id: '${{id}}' } }]);
    expect([bodyFetch.mock.calls.length, bodyRes.stepResults[0]?.error]).toEqual([0, 'unresolved body template ${{id}}']);
  });
});
