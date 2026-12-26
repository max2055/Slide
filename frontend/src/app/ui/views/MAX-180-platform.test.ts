import { afterEach, expect, it, vi } from 'vitest';
import { cleanupMounted, deferred, jsonResponse, mountLit } from '../../../testing/test-harness.ts';

const { authFetch } = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));
import './platform-observations.js';

const snapshot = {
  schemaVersion: 1, generatedAt: '2026-10-15T10:00:00Z', releaseId: 'release-MAX180', commitSha: 'a'.repeat(40), uptimeSeconds: 42,
  components: [{ component: 'api', quality: 'good', gaps: [], groups: [{ count: 3, failures: 0, lastObservedAt: '2026-10-15T09:59:00Z' }] }],
  logs: { quality: 'degraded', groups: [{ component: 'api', eventType: 'request.completed', count: 3, failures: 0, lastObservedAt: '2026-10-15T09:59:00Z' }], gaps: ['LOG_WINDOW_PRECEDES_PROCESS'], persistence: 'process-local' },
};
const settle = async (v: any) => { await new Promise((r) => setTimeout(r, 0)); await v.updateComplete; };
const mount = async () => { const { el } = await mountLit<any>('platform-observations-page'); await settle(el); return el; };

afterEach(() => { cleanupMounted(); authFetch.mockReset(); });

it('renders only actual log groups and preserves known release evidence', async () => {
  authFetch.mockResolvedValue(jsonResponse(snapshot));
  const root = (await mount()).shadowRoot;
  expect(root.querySelectorAll('tbody tr')).toHaveLength(1);
  expect(root.textContent).toContain('查询范围早于本进程启动');
  expect(root.querySelector('details.version').open).toBe(false);
  expect(root.querySelector('details.version').textContent).toContain('release-MAX180');
  expect(authFetch).toHaveBeenCalledTimes(1);
});

it.each([
  [{ schemaVersion: 1 }, '日志暂不可读'],
  [{ ...snapshot, logs: { groups: [], gaps: ['LOG_EVIDENCE_MISSING'] } }, '当前范围没有日志记录'],
])('does not fill an unknown or empty window with default values', async (response, text) => {
  authFetch.mockResolvedValue(jsonResponse(response));
  const view = await mount();
  expect(view.shadowRoot.querySelector('app-empty-state').getAttribute('title')).toBe(text);
  expect(view.shadowRoot.querySelector('tbody')).toBeNull();
});

it('refresh failure clears a prior healthy-looking snapshot and open details', async () => {
  authFetch.mockResolvedValueOnce(jsonResponse(snapshot)).mockResolvedValueOnce({ ok: false, status: 503 });
  const view = await mount();
  view.shadowRoot.querySelector('button').click(); await settle(view);
  expect(view.shadowRoot.textContent).toContain('HTTP 503');
  expect([view.shadowRoot.querySelector('tbody'), view.shadowRoot.querySelector('app-dialog')]).toEqual([null, null]);
});

it.each(['slide-permissions-loaded', 'slide-session-expired'])('clears evidence and ignores in-flight responses on %s', async (event) => {
  const gate = deferred<unknown>();
  authFetch.mockReturnValue(gate.promise);
  const view = await mount();
  window.dispatchEvent(new CustomEvent(event, { detail: { permissions: [] } }));
  gate.resolve(jsonResponse(snapshot)); await settle(view);
  expect(view.shadowRoot.querySelector('tbody')).toBeNull();
  expect(view.shadowRoot.textContent).toMatch(/已清理|已失效，日志已清理/);
});

it.each([401, 403])('does not display error JSON as evidence (%s)', async (status) => {
  authFetch.mockResolvedValue(jsonResponse(snapshot, status));
  const view = await mount();
  expect(view.shadowRoot.textContent).toContain('无权读取');
  expect(view.shadowRoot.querySelector('tbody')).toBeNull();
});

it('rejects malformed responses', async () => {
  authFetch.mockResolvedValue(jsonResponse([]));
  expect((await mount()).shadowRoot.textContent).toContain('响应不完整');
});
