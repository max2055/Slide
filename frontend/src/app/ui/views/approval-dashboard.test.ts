import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deferred } from '../../../testing/test-harness.ts';

const { authFetch } = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));

import { agentApprovalsLoadError } from './approval-dashboard.ts';
import './approval-dashboard.ts';

const res = (body: unknown, ok = true, status = 200) => ({ ok, status, json: async () => body }) as Response;
const sqlItem = (id: number, overrides: Record<string, unknown> = {}) => ({
  id, kind: 'sql', instance_id: 7, db_type: 'mysql', sql_text: 'UPDATE orders SET status = 1 WHERE id = 1',
  risk_level: 'medium', status: 'pending', created_at: '2026-08-28T00:00:00.000Z', ...overrides,
});

async function mountDashboard() {
  const el = document.createElement('approval-dashboard') as any;
  document.body.append(el);
  await new Promise(r => setTimeout(r, 0));
  await el.updateComplete;
  return { el, root: el.shadowRoot as ShadowRoot };
}

beforeEach(() => { document.body.replaceChildren(); authFetch.mockReset(); });

describe('approval dashboard visibility', () => {
  it('distinguishes load errors, renders unified SQL + Agent cards with evidence dialog & revocation clear, and shows evidence gaps', async () => {
    expect(agentApprovalsLoadError(403)).toContain('权限');
    expect(agentApprovalsLoadError(503)).toContain('迁移');

    authFetch.mockResolvedValue(res({
      items: [
        sqlItem(1, { sql_text: 'SELECT 1', risk_level: 'low' }),
        { id: 'agent-1', kind: 'agent', tool_name: 'discover_database_endpoints', requester_id: 9, args_redacted: { cidr: '10.17.12.0/24' }, resource_json: { type: 'instance', instanceId: 7 }, status: 'pending', risk_level: 'high', created_at: '2026-08-28T00:00:00.000Z' },
      ],
    }));
    const { el, root } = await mountDashboard();
    expect(root.querySelectorAll('.tabs')).toHaveLength(1);
    expect(root.querySelector('[aria-label="审批类型"]')).toBeNull();
    expect(root.querySelector('a[href="/workbench?workspaceTab=actions"]')).toBeNull();
    expect(root.textContent).not.toContain('行动计划与独立审批');
    expect(root.textContent).not.toContain('SQL 直连自动执行已下线');
    expect(root.textContent).toContain('discover_database_endpoints');
    expect(root.textContent).toContain('SELECT 1');

    const trigger = root.querySelector<HTMLButtonElement>('button[aria-label^="查看完整证据：Agent #agent-1"]')!;
    expect(trigger.closest('app-card')?.textContent).toMatch(/申请人 9.*instance #7/s);
    trigger.click(); await el.updateComplete;
    const dialog = root.querySelector('app-dialog')!;
    for (const s of ['Agent #agent-1', '申请人9', '10.17.12.0/24', '关联 Operation未提供']) expect(dialog.textContent).toContain(s);
    expect(authFetch).toHaveBeenCalledTimes(1);
    dialog.querySelector<HTMLButtonElement>('button[slot="footer"]')!.click();
    await el.updateComplete;
    await vi.waitFor(() => expect(root.activeElement).toBe(trigger));

    trigger.click(); await el.updateComplete;
    window.dispatchEvent(new CustomEvent('slide-permissions-loaded'));
    await el.updateComplete;
    expect(root.querySelector('app-dialog')).toBeNull();
    expect(root.textContent).not.toContain('10.17.12.0/24');
    el.remove();

    // Evidence gaps when fields omitted
    authFetch.mockResolvedValue(res({ items: [{ id: '12', kind: 'agent', tool_name: 'fixture_tool', status: 'pending' }] }));
    const { el: el2, root: r2 } = await mountDashboard();
    const sel = 'button[aria-label^="查看完整证据：Agent #12"]';
    await vi.waitFor(() => expect(r2.querySelector(sel)).not.toBeNull());
    for (const s of ['申请人 未提供', '未提供目标资源', '风险：未提供']) expect(r2.textContent).toContain(s);
    r2.querySelector<HTMLButtonElement>(sel)!.click(); await el2.updateComplete;
    expect(r2.querySelector('app-dialog')?.textContent).toContain('未提供脱敏参数');
    expect(r2.querySelector('app-dialog')?.textContent).toContain('关联 Operation未提供');
  });

  it('batch approves pending Agent requests for the same tool with preview confirmation and explicit approvalIds', async () => {
    const pending = { tool_name: 'slide_check_status', requester_id: 9, args_redacted: { include_details: true }, resource_json: { type: 'none' }, status: 'pending', risk_level: 'high', created_at: '2026-08-28T00:00:00.000Z', expires_at: '2026-08-28T00:30:00.000Z', kind: 'agent' };
    authFetch
      .mockResolvedValueOnce(res({ items: [{ ...pending, id: 'agent-1' }, { ...pending, id: 'agent-2' }] }))
      .mockResolvedValueOnce(res({ success: true, count: 2, approvalIds: ['agent-1', 'agent-2'], results: [{ id: 'agent-1', success: true }, { id: 'agent-2', success: true }] }))
      .mockResolvedValueOnce(res({ items: [] }));

    const { el, root } = await mountDashboard();
    const btn = root.querySelector<HTMLButtonElement>('.agent-batch-approve')!;
    expect(btn.textContent).toContain('同工具全部通过 (2)');
    btn.click(); await el.updateComplete;

    const confirmBtn = root.querySelector<HTMLButtonElement>('.agent-batch-confirm')!;
    expect(confirmBtn.textContent).toContain('确认通过这 2 项');
    expect(root.textContent).toContain('#agent-1'); expect(root.textContent).toContain('#agent-2');
    expect(authFetch).toHaveBeenCalledTimes(1);

    confirmBtn.click(); await new Promise(r => setTimeout(r, 0)); await el.updateComplete;
    expect(authFetch).toHaveBeenNthCalledWith(2, '/api/agent/approvals/batch-review', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ toolName: 'slide_check_status', action: 'approve', scope: 'once', approvalIds: ['agent-1', 'agent-2'] }),
    }));
    expect(root.textContent).toContain('#agent-1 · 已通过');
    expect(root.textContent).toContain('#agent-2 · 已通过');
  });

  it.each(['mysql', 'postgresql', 'oracle', 'dameng'] as const)('supports approve-only default and approve-and-execute for %s', async (dbType) => {
    const pending = [sqlItem(21, { instance_name: `${dbType}-prod`, db_type: dbType })];
    authFetch
      .mockResolvedValueOnce(res({ items: pending }))
      .mockResolvedValueOnce(res([{ id: 21, success: true }]))
      .mockResolvedValueOnce(res({ items: pending }))
      .mockResolvedValueOnce(res([{ id: 21, success: true, execution_result: { success: true, rowCount: 1 } }]))
      .mockResolvedValueOnce(res({ items: [] }));

    const { el, root } = await mountDashboard();
    const cb = root.querySelector<HTMLInputElement>('#exec-21')!;
    expect([cb.disabled, cb.checked]).toEqual([false, false]);
    const approveBtn = root.querySelector<HTMLButtonElement>('.approval-card .actions .btn-success')!;
    expect(approveBtn.textContent?.trim()).toBe('通过');
    approveBtn.click(); await el.updateComplete;

    let dialog = root.querySelector('app-dialog')!;
    expect(dialog.getAttribute('title')).toBe('确认通过（仅审批）');
    expect(dialog.textContent).toContain('共 1 项 SQL 申请：仅审批 1 项，审批并执行 0 项');
    dialog.querySelector<HTMLButtonElement>('.btn-success')!.click();
    await vi.waitFor(() => expect(authFetch).toHaveBeenCalledTimes(3));
    await vi.waitFor(() => expect(el.loading).toBe(false)); await el.updateComplete;
    expect(JSON.parse(authFetch.mock.calls[1][1].body)).toMatchObject({ ids: [21], action: 'approve', execute_ids: [] });

    const cb2 = root.querySelector<HTMLInputElement>('#exec-21')!;
    expect(cb2.checked).toBe(false); cb2.click(); await el.updateComplete;
    expect(cb2.checked).toBe(true);
    const execBtn = root.querySelector<HTMLButtonElement>('.approval-card .actions .btn-success')!;
    expect(execBtn.textContent?.trim()).toBe('通过并执行');
    execBtn.click(); await el.updateComplete;

    dialog = root.querySelector('app-dialog')!;
    expect(dialog.getAttribute('title')).toBe('确认通过并执行');
    expect(dialog.textContent).toContain('共 1 项 SQL 申请：仅审批 0 项，审批并执行 1 项');
    dialog.querySelector<HTMLButtonElement>('.btn-success')!.click();
    await vi.waitFor(() => expect(authFetch.mock.calls.filter(([u]) => u === '/api/approval/batch-review')).toHaveLength(2));
    expect(JSON.parse(authFetch.mock.calls[3][1].body)).toMatchObject({ ids: [21], action: 'approve', execute_ids: [21] });
  });

  it('handles mixed batch execute_ids, 403 write-disabled fallback, audit/unknown receipts, and partial batch outcomes', async () => {
    // Mixed batch + mongodb disabled
    authFetch
      .mockResolvedValueOnce(res({ items: [sqlItem(10), sqlItem(11, { instance_id: 8, db_type: 'postgresql', risk_level: 'high' }), sqlItem(12, { instance_id: 9, db_type: 'mongodb', risk_level: 'high' })] }))
      .mockResolvedValueOnce(res([{ id: 10, success: true }, { id: 11, success: true }, { id: 12, success: true }]))
      .mockResolvedValueOnce(res({ items: [] }));
    const { el: e1, root: r1 } = await mountDashboard();
    expect(r1.querySelector<HTMLInputElement>('#exec-12')!.disabled).toBe(true);
    expect(r1.textContent).toContain('当前数据库类型不支持工作台写入');
    r1.querySelectorAll<HTMLInputElement>('input[aria-label^="选择审批"]').forEach(i => i.click()); await e1.updateComplete;
    const batchBtn = [...r1.querySelectorAll<HTMLButtonElement>('.batch-bar button')].find(b => b.textContent?.includes('通过并执行'))!;
    expect(batchBtn.textContent).toContain('通过并执行 (2)'); batchBtn.click(); await e1.updateComplete;
    const d1 = r1.querySelector('app-dialog')!;
    expect(d1.textContent).toContain('共 3 项 SQL 申请：仅审批 1 项，审批并执行 2 项');
    d1.querySelector<HTMLInputElement>('input[aria-label="审批 #11 后自动执行"]')!.click(); await e1.updateComplete;
    expect(d1.textContent).toContain('共 3 项 SQL 申请：仅审批 2 项，审批并执行 1 项');
    await e1._confirmBatch();
    expect(JSON.parse(authFetch.mock.calls.find(([u]) => u === '/api/approval/batch-review')![1].body)).toMatchObject({ ids: [10, 11, 12], action: 'approve', execute_ids: [10] });
    e1.remove();

    // 403 SQL_WORKBENCH_WRITE_DISABLED fallback to approve-only
    authFetch.mockReset()
      .mockResolvedValueOnce(res({ items: [sqlItem(30)] }))
      .mockResolvedValueOnce(res({ reasonCode: 'SQL_WORKBENCH_WRITE_DISABLED', error: '当前数据库类型（mysql）尚未开放工作台写入，拒绝执行审批单 #30' }, false, 403))
      .mockResolvedValueOnce(res([{ id: 30, success: true }]))
      .mockResolvedValueOnce(res({ items: [] }));
    const { el: e2, root: r2 } = await mountDashboard();
    r2.querySelector<HTMLInputElement>('#exec-30')!.click(); await e2.updateComplete;
    r2.querySelector<HTMLButtonElement>('.approval-card .actions .btn-success')!.click(); await e2.updateComplete;
    await e2._confirmBatch(); await e2.updateComplete;
    const alert = r2.querySelector('app-dialog [role="alert"]')!;
    expect(alert.textContent).toContain('拒绝执行审批单 #30');
    expect(alert.textContent).toContain('取消勾选「审批后自动执行」');
    r2.querySelector<HTMLInputElement>('app-dialog input[aria-label="审批 #30 后自动执行"]')!.click(); await e2.updateComplete;
    await e2._confirmBatch(); await e2.updateComplete;
    const calls = authFetch.mock.calls.filter(([u]) => u === '/api/approval/batch-review');
    expect(calls.map(([, o]) => JSON.parse(o.body).execute_ids)).toEqual([[30], []]);
    expect(r2.querySelector('app-dialog')).toBeNull();
    e2.remove();

    // Audit failure + unknown receipt + write disabled per item
    authFetch.mockReset()
      .mockResolvedValueOnce(res({ items: [sqlItem(41, { risk_level: 'high' }), sqlItem(42, { db_type: 'oracle', risk_level: 'high' }), sqlItem(43, { db_type: 'dameng', risk_level: 'high' })] }))
      .mockResolvedValueOnce(res([
        { id: 41, success: true, auditStatus: 'failed', auditError: 'approved:EVENT_WRITE_FAILED', execution_result: { success: true, auditStatus: 'failed', reconciliationRequired: true } },
        { id: 42, success: false, error: 'SQL_OUTCOME_REQUIRES_RECONCILIATION', execution_result: { success: false, executionState: 'unknown', retryable: false } },
        { id: 43, success: false, error: 'SQL_WORKBENCH_WRITE_DISABLED', execution_result: { success: false, executionState: 'not_started', retryable: false, error: 'SQL_WORKBENCH_WRITE_DISABLED' } },
      ]))
      .mockResolvedValueOnce(res({ items: [] }));
    const { el: e3, root: r3 } = await mountDashboard();
    e3._openBatchDialog([41, 42, 43], 'approve', true); await e3.updateComplete;
    await e3._confirmBatch(); await e3.updateComplete;
    const st = r3.querySelector('app-dialog [role="status"]')?.textContent ?? '';
    expect(st).toContain('#41 · 已完成（审计写入失败，需人工对账，请勿重试）');
    expect(st).toContain('approved:EVENT_WRITE_FAILED');
    expect(st).toContain('#42 · 执行结果未知（SQL 可能已提交，请勿重试');
    expect(st).toContain('#43 · 未完成 · 当前实例未开放 SQL 工作台写入');
    e3.remove();

    // Partial batch outcome kept available during refresh & double-click safe
    const refresh = deferred<Response>();
    authFetch.mockReset()
      .mockResolvedValueOnce(res({ items: [sqlItem(4, { risk_level: 'high' }), sqlItem(5, { risk_level: 'high' })] }))
      .mockResolvedValueOnce(res([{ id: 4, success: false, error: '审批请求不存在或已处理' }, { id: 5, success: true }]))
      .mockReturnValueOnce(refresh.promise);
    const { root: r4 } = await mountDashboard();
    await vi.waitFor(() => expect(r4.querySelectorAll('.approval-card')).toHaveLength(2));
    r4.querySelectorAll<HTMLInputElement>('input[aria-label^="选择审批"]').forEach(i => i.click());
    await vi.waitFor(() => expect(r4.querySelector('.batch-bar')?.textContent).toContain('通过 (2)'));
    r4.querySelector<HTMLButtonElement>('.batch-bar .btn-success')!.click();
    await vi.waitFor(() => expect(r4.querySelector('app-dialog .btn-success')?.textContent).toContain('确认通过'));
    const confirm = r4.querySelector<HTMLButtonElement>('app-dialog .btn-success')!;
    confirm.click(); confirm.click();
    await vi.waitFor(() => expect(r4.querySelector('app-dialog [role="status"]')?.textContent).toContain('#5 · 已完成'));
    expect(r4.querySelector('app-dialog [role="status"]')?.textContent).toContain('#4 · 未完成 · 审批请求不存在或已处理');
    expect(r4.querySelector('app-dialog .btn-success')).toBeNull();
    expect(authFetch.mock.calls.map(([p]) => p)).toEqual(['/api/approval/unified?status=pending', '/api/approval/batch-review', '/api/approval/unified?status=pending']);
    refresh.resolve(res({ items: [] }));
    await vi.waitFor(() => expect(r4.querySelector('app-empty-state')).not.toBeNull());
    expect(r4.querySelectorAll('app-dialog li')).toHaveLength(2);
    r4.querySelector<HTMLButtonElement>('app-dialog button[slot="footer"]')!.click();
    await vi.waitFor(() => expect(r4.querySelector('app-dialog')).toBeNull());
  });
});
