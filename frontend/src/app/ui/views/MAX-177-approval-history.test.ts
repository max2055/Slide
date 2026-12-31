import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deferred } from '../../../testing/test-harness.ts';

const { authFetch } = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));
import { ApprovalDashboard, approvalDecision, approvalExecution } from './approval-dashboard.ts';

const res = (body: unknown, status = 200) => ({ ok: status === 200, status, json: async () => body });
const row = (id: number, status = 'approved', execution_result: unknown = null) =>
  ({ id, kind: 'sql', instance_id: 7, sql_text: `SELECT ${id}`, risk_level: 'high', status, execution_result, created_at: '2026-10-15T00:00:00Z' });
const reconciliation = {
  success: false, executionState: 'unknown', retryable: false,
  error: 'SQL_OUTCOME_REQUIRES_RECONCILIATION: SQL may have committed; do not retry; inspect durable intent and target database',
};
const flush = async (s: ApprovalDashboard) => { await new Promise(r => setTimeout(r, 0)); await s.updateComplete; };

async function history(items: unknown[]) {
  authFetch.mockResolvedValue(res({ items }));
  const subject = document.createElement('approval-dashboard') as ApprovalDashboard;
  document.body.append(subject); await flush(subject);
  (subject as any).switchFilter('processed'); await flush(subject);
  return subject;
}

beforeEach(() => { document.body.replaceChildren(); sessionStorage.clear(); vi.stubGlobal('localStorage', window.localStorage); localStorage.clear(); authFetch.mockReset(); });

describe('MAX-177 result evidence', () => {
  it.each([reconciliation, JSON.stringify(reconciliation)])('preserves formal unknown receipt %j through filtering and complete evidence', async receipt => {
    const source = row(1, 'executing', receipt);
    expect(approvalExecution(source)).toBe('unknown');
    const s = await history([source, row(2, 'execution_failed', { success: false, error: 'definite failure' }), row(3), row(4, 'executed', { success: true })]);
    (s as any).changeHistoryFilter('executionFilter', 'failed'); await flush(s);
    expect([s.shadowRoot!.querySelectorAll('tbody tr').length, s.shadowRoot!.querySelector('tbody')!.textContent]).toEqual([1, expect.stringContaining('SELECT 2')]);
    (s as any).changeHistoryFilter('executionFilter', 'unknown'); await flush(s);
    expect([s.shadowRoot!.querySelectorAll('tbody tr').length, s.shadowRoot!.querySelector('tbody')!.textContent]).toEqual([1, expect.stringContaining('结果未知')]);
    authFetch.mockImplementation(async (u: string) => res(u.endsWith('/events') ? [] : source));
    (s as any).openDetail(source); await flush(s);
    const dialog = s.shadowRoot!.querySelector('app-dialog')!;
    expect(dialog.querySelector('.evidence-meta')!.textContent).toContain('结果未知');
    for (const txt of ['SQL 可能已提交', '请勿重试', '对账', reconciliation.error, '"retryable":' + (typeof receipt === 'string' ? 'false' : ' false')]) expect(dialog.textContent).toContain(txt);
    expect(dialog.textContent).not.toContain('执行失败');
    expect([...dialog.querySelectorAll('button')].some(b => b.textContent?.includes('重试'))).toBe(false);
  });

  it('classifies approvalDecision and approvalExecution across conflicts, edge payloads, and Agent consumption', () => {
    for (const status of ['executed', 'execution_failed', 'rejected']) expect(approvalExecution({ status, execution_result: reconciliation })).toBe('conflict');
    for (const [status, execution_result, expected] of [
      ['approved', null, 'unconfirmed'], ['rejected', 'null', 'none'], ['execution_failed', null, 'unconfirmed'],
      ['approved', '{"success":false,"error":"timeout"}', 'failed'], ['approved', '{}', 'unconfirmed'],
      ['approved', 'malformed-json', 'unconfirmed'], ['executed', null, 'unconfirmed'],
      ['execution_failed', { success: false, executionState: 'not_started' }, 'none'],
      ['rejected', { success: true }, 'conflict'], ['executed', { success: false }, 'conflict'],
      ['approved', { success: true, error: 'ambiguous' }, 'conflict'], ['future', null, 'unconfirmed'],
    ] as const) expect(approvalExecution({ status, execution_result })).toBe(expected);
    expect([approvalDecision('consumed'), approvalExecution({ status: 'consumed' }, true), approvalExecution({ status: 'expired', used_count: 1 }, true)])
      .toEqual(['approved', 'unconfirmed', 'unconfirmed']);
  });

  it('filters decisions/execution independently, persists across remount, preserves complete originals, rejects stale tabs, and shows 403 error', async () => {
    localStorage.setItem('slide.control.settings.v1:default', JSON.stringify({ defaultPageSize: 6 }));
    const s = await history([...Array.from({ length: 8 }, (_, i) => row(i + 1)), row(9, 'execution_failed', { error: 'LONG_ERROR'.repeat(1000) }), row(10, 'rejected')]);
    expect(s.shadowRoot!.querySelectorAll('tbody tr')).toHaveLength(6);
    expect(s.shadowRoot!.querySelector('tbody')!.textContent).toContain('高');
    (s as any).historyPage = 1; await flush(s);
    await (s as any).loadRequests(); await flush(s); expect((s as any).historyPage).toBe(1);
    (s as any).changeHistoryFilter('decisionFilter', 'approved');
    (s as any).changeHistoryFilter('executionFilter', 'failed'); await flush(s);
    expect([(s as any).historyPage, s.shadowRoot!.querySelectorAll('tbody tr').length]).toEqual([0, 1]);
    expect(s.shadowRoot!.querySelector('tbody')!.textContent).toContain('执行失败');
    expect(s.shadowRoot!.querySelector('tbody')!.textContent).not.toContain('LONG_ERROR');
    expect(s.shadowRoot!.textContent).toContain('不代表全部历史');
    s.remove();

    const restored = document.createElement('approval-dashboard') as ApprovalDashboard;
    document.body.append(restored); await flush(restored);
    expect([(restored as any).executionFilter, (restored as any).filter]).toEqual(['failed', 'processed']);
    expect([...restored.shadowRoot!.querySelectorAll<HTMLSelectElement>('.history-toolbar select')].map(f => f.value)).toEqual(['approved', 'failed']);
    expect(restored.shadowRoot!.querySelectorAll('tbody tr')).toHaveLength(1);
    expect(restored.shadowRoot!.querySelector('tbody')!.textContent).toContain('执行失败');
    const resetBtn = [...restored.shadowRoot!.querySelectorAll<HTMLButtonElement>('.history-toolbar button')].find(b => b.textContent?.trim() === '重置')!;
    expect(resetBtn.disabled).toBe(false);
    resetBtn.click(); await flush(restored);
    expect(restored.shadowRoot!.querySelectorAll('tbody tr')).toHaveLength(6);
    localStorage.setItem('slide.control.settings.v1:default', JSON.stringify({ defaultPageSize: 10 }));
    window.dispatchEvent(new Event('slide-settings-applied')); await flush(restored);
    expect(restored.shadowRoot!.querySelectorAll('tbody tr')).toHaveLength(10);
    restored.remove(); sessionStorage.clear(); localStorage.clear();

    // Complete SQL/analysis/error originals + partial events
    const big = { ...row(1, 'execution_failed', 'raw-error'.repeat(1000)), sql_text: 'SELECT 1;\n'.repeat(1000), ai_recommendation: '{"reasoning":"full-reason"}' };
    const s2 = await history([big]);
    authFetch.mockImplementation(async (u: string) => u.endsWith('/events') ? res({}, 503) : res(big));
    (s2 as any).openDetail(big); await flush(s2);
    const dlg = s2.shadowRoot!.querySelector('app-dialog')!;
    for (const txt of [big.sql_text, big.execution_result, big.ai_recommendation, '证据不完整']) expect(dlg.textContent).toContain(txt);
    s2.remove(); sessionStorage.clear();

    // Stale list response rejected after tab switch + 403 permission error
    const late = deferred<unknown>();
    authFetch.mockReset().mockReturnValueOnce(late.promise).mockResolvedValue(res({ items: [row(2)] }));
    const s3 = document.createElement('approval-dashboard') as ApprovalDashboard; document.body.append(s3);
    (s3 as any).switchFilter('processed'); await flush(s3);
    late.resolve(res({ items: [row(1, 'pending')] })); await flush(s3);
    expect((s3 as any).requests.map((i: any) => i.id)).toEqual([2]);

    authFetch.mockResolvedValue(res({}, 403));
    await (s3 as any).loadRequests(); await flush(s3);
    expect(s3.shadowRoot!.querySelector('[role="alert"]')!.textContent).toContain('权限');
    expect(s3.shadowRoot!.querySelector('app-data-table')).toBeNull();
  });

  it.each([
    ['rejected', null, '未执行'], ['approved', null, '结果待确认'],
    ['executed', { success: true, rowCount: 0, duration_ms: 24 }, '执行成功'],
  ])('summarizes %s readably and preserves the raw receipt', async (status, receipt, label) => {
    const source = { ...row(1, status, receipt), review_notes: null, ai_recommendation: JSON.stringify({ reasoning: '按审批时的规则核对目标库。', recommendation: 'reject' }) };
    const s = await history([source]);
    authFetch.mockImplementation(async (u: string) => res(u.endsWith('/events') ? [] : source));
    (s as any).openDetail(source); await flush(s);
    const dialog = s.shadowRoot!.querySelector('app-dialog')!;
    const facts = dialog.querySelector('.evidence-facts')!;
    expect(dialog.querySelector('.evidence-meta')!.textContent).toContain(label);
    expect(facts.textContent).toMatch(/未填写.*按审批时的规则核对目标库。|按审批时的规则核对目标库。.*未填写/s);
    expect(facts.textContent).not.toContain('null');
    if (receipt) expect(facts.textContent).toContain('影响 0 行 · 耗时 24 ms');
    const raw = dialog.querySelector('details')!;
    expect([raw.open, raw.textContent?.includes('"execution_result": ' + (receipt ? '{' : 'null')), raw.textContent?.includes(source.ai_recommendation)]).toEqual([false, true, true]);
  });

  it.each([
    ['matching', [{ request_id: 1, created_by: 2 }], '未执行'],
    ['another request', [{ request_id: 3, created_by: 2 }], '结果待确认'],
    ['another reviewer', [{ request_id: 1, created_by: 3 }], '结果待确认'],
    ['contradictory execution', [{ request_id: 1, created_by: 2 }, { request_id: 1, event_type: 'executed' }], '结果待确认'],
  ])('uses only consistent approved-only detail evidence (%s)', async (_c, events, label) => {
    const source = { ...row(1), reviewed_by: 2 };
    const s = await history([source]);
    authFetch.mockImplementation(async (u: string) => res(u.endsWith('/events')
      ? events.map(e => ({ event_type: 'approved', event_data: { execute_after_approve: false }, ...e })) : source));
    s.shadowRoot!.querySelector<HTMLButtonElement>('.history-detail')!.click(); await flush(s);
    expect(s.shadowRoot!.querySelector('.evidence-meta')!.textContent).toContain(label);
    expect(s.shadowRoot!.querySelector('tbody')!.textContent).toContain('结果待确认');
  });

  it.each(['/api/approval/1', '/api/approval/1/events'])('clears old approvals as soon as %s is denied and rereads on retry', async deniedPath => {
    const source = row(1);
    const s = await history([source]);
    const lateList = deferred<unknown>(), lateDetail = deferred<unknown>();
    authFetch.mockImplementation((u: string) => u === deniedPath ? Promise.resolve(res({}, 403)) : u.includes('/unified') ? lateList.promise : lateDetail.promise);
    void (s as any).loadRequests();
    s.shadowRoot!.querySelector<HTMLButtonElement>('.history-detail')!.click(); await flush(s);
    expect(s.shadowRoot!.querySelector('[role="alert"]')!.textContent).toContain('无权查看审批');
    expect(s.shadowRoot!.querySelector('app-data-table, app-dialog')).toBeNull();
    lateList.resolve(res({ items: [source] })); lateDetail.resolve(res(deniedPath.endsWith('/events') ? source : [])); await flush(s);
    expect(s.shadowRoot!.querySelector('app-data-table, app-dialog')).toBeNull();
    authFetch.mockResolvedValue(res({ items: [row(2)] }));
    s.shadowRoot!.querySelector<HTMLButtonElement>('[data-read-retry]')!.click(); await flush(s);
    expect(authFetch.mock.calls.at(-1)?.[0]).toBe('/api/approval/unified?status=processed');
    expect(s.shadowRoot!.querySelector('tbody')!.textContent).toContain('SELECT 2');
    expect(s.shadowRoot!.textContent).not.toContain('SELECT 1');
  });

  it('handles per-item batch failures, manual retry after 400, and child approval audit reread after 503 retry', async () => {
    const s1 = await history([]); (s1 as any)._openBatchDialog([1], 'approve');
    authFetch.mockResolvedValueOnce(res([{ id: 1, success: false, error: '权限已撤回' }])).mockResolvedValueOnce(res({ items: [] }));
    await (s1 as any)._confirmBatch(); await flush(s1);
    expect(s1.shadowRoot!.querySelector('app-dialog [role="status"]')?.textContent).toContain('#1 · 未完成 · 权限已撤回');
    expect(JSON.parse(authFetch.mock.calls.find(([u]) => u === '/api/approval/batch-review')![1].body)).toMatchObject({ ids: [1], action: 'approve', execute_ids: [] });
    s1.remove(); authFetch.mockReset();

    const s2 = await history([]); const d2 = s2 as any; d2._openBatchDialog([17], 'approve');
    authFetch.mockResolvedValueOnce(res({ error: '请求未受理' }, 400)).mockResolvedValueOnce(res([{ id: 17, success: true }]));
    await d2._confirmBatch(); await flush(s2);
    expect(s2.shadowRoot?.querySelector('app-dialog [role="alert"]')?.textContent).toContain('请求未受理');
    expect(s2.shadowRoot?.querySelector('app-dialog .btn-success')).not.toBeNull();
    await d2._confirmBatch(); await flush(s2);
    expect(s2.shadowRoot?.querySelector('app-dialog')).toBeNull();
    expect(authFetch.mock.calls.filter(([u]) => u === '/api/approval/batch-review')).toHaveLength(2);
    s2.remove(); authFetch.mockReset();

    const source = { ...row(1, 'execution_failed', { success: false, executionState: 'rolled_back' }), operation_id: 'op-original' };
    const s3 = await history([source]); const d3 = s3 as any; let committed = false;
    authFetch.mockImplementation(async (u: string, o?: RequestInit) => {
      if (o?.method === 'POST') { committed = true; return res({}, 503); }
      if (u === '/api/operations/op-original/events') return res({ events: committed ? [{ reasonCode: 'RETRY_CREATED', metadata: { retryApprovalId: 21, retryAttempt: 2 } }] : [] });
      if (u === '/api/operations/op-original') return res({ state: 'failed' });
      return res(u.endsWith('/events') ? [] : source);
    });
    d3.openDetail(source); await flush(s3); await d3._retryOperation(); await flush(s3);
    expect(s3.shadowRoot!.querySelector('app-dialog [role="alert"]')?.textContent).toContain('回执待确认');
    expect(s3.shadowRoot!.querySelector('app-dialog .actions button')).toBeNull();
    await d3._retryOperation(); await d3._loadDetail(1); await flush(s3);
    expect(s3.shadowRoot!.querySelector('app-dialog [role="status"]')?.textContent).toContain('#21');
    expect(authFetch.mock.calls.filter(([u]) => u === '/api/operations/op-original/retry')).toHaveLength(1);
  });

  it.each(['permissions', 'history', 'disconnected'])('ignores a late batch response after %s invalidates its view', async reason => {
    const s = await history([]); const draw = s as any;
    draw.switchFilter('pending'); await flush(s); draw._openBatchDialog([17], 'approve');
    const body = deferred<unknown>(); const readBody = vi.fn(() => body.promise);
    authFetch.mockResolvedValueOnce({ ok: true, status: 200, json: readBody });
    const pending = draw._confirmBatch(); await vi.waitFor(() => expect(readBody).toHaveBeenCalledOnce());
    if (reason === 'permissions') window.dispatchEvent(new Event('slide-permissions-loaded'));
    else if (reason === 'history') draw.switchFilter('processed');
    else s.remove();
    const lastRead = authFetch.mock.calls.length;
    body.resolve([{ id: 17, success: true }]); await pending;
    if (reason !== 'disconnected') await flush(s);
    expect([draw.batchDialogOpen, draw.batchLoading, authFetch.mock.calls.length]).toEqual([false, false, lastRead]);
    if (reason === 'permissions') expect(s.shadowRoot?.textContent).toContain('权限已变更');
  });

  it.each(['malformed JSON', 'missing item', 'transport failure', 'server failure'])('does not submit again after %s leaves batch outcome unknown', async failure => {
    const s = await history([]); const draw = s as any;
    draw.switchFilter('pending'); await flush(s); draw._openBatchDialog([17, 18], 'approve');
    if (failure === 'malformed JSON') authFetch.mockResolvedValueOnce({ ...res({}), json: async () => { throw new SyntaxError('bad body'); } });
    else if (failure === 'missing item') authFetch.mockResolvedValueOnce(res([{ id: 17, success: true }]));
    else if (failure === 'server failure') authFetch.mockResolvedValueOnce(res({ error: 'unavailable' }, 503));
    else authFetch.mockRejectedValueOnce(new TypeError('disconnected'));
    await draw._confirmBatch(); await flush(s);
    expect(s.shadowRoot?.querySelector('app-dialog [role="alert"]')?.textContent).toContain('结果待确认');
    expect(s.shadowRoot?.querySelector('app-dialog .btn-success')).toBeNull();
    await draw._confirmBatch();
    expect(authFetch.mock.calls.filter(([u]) => u === '/api/approval/batch-review')).toHaveLength(1);
    s.shadowRoot?.querySelector<HTMLButtonElement>('app-dialog button[slot="footer"]')!.click(); await flush(s);
    expect(s.shadowRoot?.querySelector('app-dialog')).toBeNull();
    expect(authFetch.mock.lastCall?.[0]).toBe('/api/approval/unified?status=pending');
  });
});
