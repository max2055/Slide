import { afterEach, expect, it, vi } from 'vitest';
import { cleanupMounted, deferred, jsonResponse, mountLit } from '../../../testing/test-harness.ts';

const { authFetch } = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));
import type { HealthCenterPage } from './health-center.js';
import './health-center.js';

const checkedAt = Date.parse('2026-12-10T04:00:00Z'), probe = { state: 'up', checkedAt, lastSuccessAt: checkedAt };
const status = {
  liveness: probe, readiness: probe, agent: { state: 'running', checkedAt }, websocket: { state: 'listening', checkedAt },
  queue: { state: 'idle', checkedAt, ready: 0, deadLetter: 0, expiredLeases: 0, oldestReadyWaitMs: null },
  sync: { state: 'fresh', checkedAt, lastSuccessAt: checkedAt, lagMs: 11 },
};
const checks = { checkedAt: new Date(checkedAt).toISOString(), checks: [
  { id: 'rbac', label: 'RBAC 悬空记录', category: 'rbac', status: 'pass', severity: 'info', summary: '无悬空记录' },
  { id: 'legacy', label: '告警规则指标引用', category: 'alert', status: 'deferred', severity: 'info', summary: '旧表检查已停用' },
  { id: 'cron', label: '定时任务状态检查', category: 'cron', status: 'warn', severity: 'minor', summary: '发现超时任务' },
] };

const mount = async () => (await mountLit<HealthCenterPage>('health-center-page')).el.shadowRoot!;
const button = (root: ShadowRoot, name: string) => [...root.querySelectorAll('button')].find((e) => e.textContent?.trim() === name)!;

afterEach(() => { cleanupMounted(); authFetch.mockReset(); });

it('loads the six live statuses with their source times before the user acts', async () => {
  authFetch.mockResolvedValueOnce(jsonResponse(status));
  const root = await mount();
  await vi.waitFor(() => expect(root.querySelectorAll('.status-grid app-card')).toHaveLength(6));
  await vi.waitFor(() => expect(root.querySelectorAll('.status-grid time')).toHaveLength(6));
  expect(authFetch.mock.calls).toEqual([['/api/platform/status']]);
  for (const s of ['已就绪', '运行中', '监听中']) expect(root.textContent).toContain(s);
  expect([...root.querySelectorAll('.status-details p')].map((i) => i.textContent).join(' ')).not.toMatch(/\d+%/);
  expect(root.textContent).not.toContain('纳管资源');
});

it('shows one expanded check table with warnings first and omits deferred rows', async () => {
  authFetch.mockResolvedValueOnce(jsonResponse(status)).mockResolvedValueOnce(jsonResponse(checks));
  const root = await mount();
  button(root, '运行自检').click();
  await vi.waitFor(() => expect(root.textContent).toContain('1 项待处理'));
  expect(authFetch).toHaveBeenLastCalledWith('/api/platform/self-check');
  const tables = root.querySelectorAll('[aria-label="自检结果"] app-data-table');
  expect(tables).toHaveLength(1);
  expect([...tables[0].querySelectorAll('tbody tr')].map((r) => r.querySelector('.check-name')?.textContent?.trim())).toEqual(['定时任务状态检查', 'RBAC 悬空记录']);
  expect(root.querySelector('details')).toBeNull();
  expect(tables[0].textContent).not.toContain('告警规则指标引用');
});

it('keeps unavailable sources unknown without masking the successful ones', async () => {
  authFetch.mockResolvedValueOnce(jsonResponse({
    ...status, liveness: { state: 'down', checkedAt: null, lastSuccessAt: checkedAt },
    queue: { ...status.queue, state: 'unknown', ready: null, deadLetter: null, expiredLeases: null },
  }));
  const root = await mount();
  await vi.waitFor(() => expect(root.textContent).toContain('同步正常'));
  const [liveness, readiness, , , queue] = root.querySelectorAll('.status-grid app-card');
  expect(liveness.textContent).toContain('最近检查 —'); expect(liveness.textContent).toContain('最近成功');
  expect(readiness.textContent).toContain('已就绪');
  expect(queue.textContent).toContain('待确认'); expect(queue.textContent).not.toContain('待执行 0');
});

it('clears the previous snapshot on refresh failure', async () => {
  authFetch.mockResolvedValueOnce(jsonResponse(status)).mockResolvedValueOnce(jsonResponse({}, 503));
  const root = await mount();
  await vi.waitFor(() => expect(root.textContent).toContain('同步正常'));
  button(root, '刷新状态').click();
  await vi.waitFor(() => expect(root.querySelector('[role="alert"]')?.textContent).toContain('暂时无法读取'));
  expect(root.querySelectorAll('.status-grid time')).toHaveLength(0);
  expect(root.textContent).not.toContain('同步正常');
});

it.each(['slide-permissions-loaded', 'slide-session-expired'])('ignores a late self-check after %s', async (event) => {
  const gate = deferred<Response>();
  authFetch.mockResolvedValueOnce(jsonResponse(status)).mockImplementationOnce(() => gate.promise);
  const root = await mount();
  button(root, '运行自检').click();
  window.dispatchEvent(new CustomEvent(event, { detail: { permissions: [] } }));
  gate.resolve(jsonResponse(checks));
  await vi.waitFor(() => expect(root.querySelector('[role="alert"]')).not.toBeNull());
  expect(root.querySelectorAll('.status-grid, app-data-table')).toHaveLength(0);
  expect(root.textContent).not.toContain('RBAC 悬空记录');
});
