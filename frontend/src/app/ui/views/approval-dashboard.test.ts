import { beforeEach, describe, expect, it, vi } from 'vitest';

const { authFetch } = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('../../../api/index.js', () => ({ authFetch }));

import { agentApprovalsLoadError } from './approval-dashboard.ts';
import './approval-dashboard.ts';

function response(body: unknown, ok = true, status = 200): Response {
  return { ok, status, json: async () => body } as Response;
}

beforeEach(() => {
  document.body.replaceChildren();
  authFetch.mockReset();
});

describe('approval dashboard visibility', () => {
  it('distinguishes permission failures from unavailable approval storage', () => {
    expect(agentApprovalsLoadError(403)).toContain('权限');
    expect(agentApprovalsLoadError(503)).toContain('迁移');
  });

  it('renders SQL and Agent approvals together without a type filter tab', async () => {
    authFetch.mockResolvedValue(response({
      items: [
        {
          id: 1,
          kind: 'sql',
          instance_id: 7,
          sql_text: 'SELECT 1',
          risk_level: 'low',
          status: 'pending',
          created_at: '2026-08-28T00:00:00.000Z',
        },
        {
          id: 'agent-1',
          kind: 'agent',
          tool_name: 'discover_database_endpoints',
          requester_id: 9,
          args_redacted: { cidr: '10.17.12.0/24' },
          resource_json: { type: 'instance', instanceId: 7 },
          status: 'pending',
          risk_level: 'high',
          created_at: '2026-08-28T00:00:00.000Z',
        },
      ],
    }));

    const subject = document.createElement('approval-dashboard');
    document.body.append(subject);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await (subject as any).updateComplete;

    expect(subject.shadowRoot?.querySelectorAll('.tabs')).toHaveLength(1);
    expect(subject.shadowRoot?.querySelector('[aria-label="审批类型"]')).toBeNull();
    expect(subject.shadowRoot?.textContent).toContain('discover_database_endpoints');
    expect(subject.shadowRoot?.textContent).toContain('SELECT 1');
    const root = subject.shadowRoot!;
    const trigger = root.querySelector<HTMLButtonElement>('button[aria-label^="查看完整证据：Agent #agent-1"]')!;
    const card = trigger.closest('app-card');
    expect(card?.textContent).toContain('申请人 9');
    expect(card?.textContent).toContain('instance #7');
    trigger.click();
    await (subject as any).updateComplete;
    const dialog = root.querySelector('app-dialog')!;
    expect(dialog.textContent).toContain('Agent #agent-1');
    expect(dialog.textContent).toContain('申请人9');
    expect(dialog.textContent).toContain('10.17.12.0/24');
    expect(dialog.textContent).toContain('关联 Operation未提供');
    expect(authFetch).toHaveBeenCalledTimes(1);
    dialog.querySelector<HTMLButtonElement>('button[slot="footer"]')!.click();
    await (subject as any).updateComplete;
    await vi.waitFor(() => expect(root.activeElement).toBe(trigger));
    trigger.click();
    await (subject as any).updateComplete;
    window.dispatchEvent(new CustomEvent('slide-permissions-loaded'));
    await (subject as any).updateComplete;
    expect(root.querySelector('app-dialog')).toBeNull();
    expect(root.textContent).not.toContain('10.17.12.0/24');
  });

  it('shows the Agent evidence gaps when the existing receipt omits target and parameters', async () => {
    authFetch.mockResolvedValue(response({ items: [{ id: '12', kind: 'agent', tool_name: 'fixture_tool', status: 'pending' }] }));
    const subject = document.createElement('approval-dashboard');
    document.body.append(subject);
    const root = subject.shadowRoot!;
    const selector = 'button[aria-label^="查看完整证据：Agent #12"]';
    await vi.waitFor(() => expect(root.querySelector(selector)).not.toBeNull());
    expect(root.textContent).toContain('申请人 未提供');
    expect(root.textContent).toContain('未提供目标资源');
    expect(root.textContent).toContain('风险：未提供');
    root.querySelector<HTMLButtonElement>(selector)!.click();
    await (subject as any).updateComplete;
    const dialog = root.querySelector('app-dialog');
    expect(dialog?.textContent).toContain('未提供脱敏参数');
    expect(dialog?.textContent).toContain('关联 Operation未提供');
  });

  it('batch approves pending requests for the same Agent tool with preview confirmation and explicit approvalIds', async () => {
    const pending = {
      tool_name: 'slide_check_status',
      requester_id: 9,
      args_redacted: { include_details: true },
      resource_json: { type: 'none' },
      status: 'pending',
      risk_level: 'high',
      created_at: '2026-08-28T00:00:00.000Z',
      expires_at: '2026-08-28T00:30:00.000Z',
      kind: 'agent',
    };
    authFetch
      .mockResolvedValueOnce(response({ items: [{ ...pending, id: 'agent-1' }, { ...pending, id: 'agent-2' }] }))
      .mockResolvedValueOnce(response({
        success: true,
        count: 2,
        approvalIds: ['agent-1', 'agent-2'],
        results: [{ id: 'agent-1', success: true }, { id: 'agent-2', success: true }],
      }))
      .mockResolvedValueOnce(response({ items: [] }));

    const subject = document.createElement('approval-dashboard');
    document.body.append(subject);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await (subject as any).updateComplete;

    const button = subject.shadowRoot?.querySelector<HTMLButtonElement>('.agent-batch-approve');
    expect(button?.textContent).toContain('同工具全部通过 (2)');
    button?.click();
    await (subject as any).updateComplete;

    // Preview confirmation lists the exact snapshotted records before submitting.
    const confirmBtn = subject.shadowRoot?.querySelector<HTMLButtonElement>('.agent-batch-confirm');
    expect(confirmBtn?.textContent).toContain('确认通过这 2 项');
    expect(subject.shadowRoot?.textContent).toContain('#agent-1');
    expect(subject.shadowRoot?.textContent).toContain('#agent-2');
    expect(authFetch).toHaveBeenCalledTimes(1);

    confirmBtn?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await (subject as any).updateComplete;

    expect(authFetch).toHaveBeenNthCalledWith(2, '/api/agent/approvals/batch-review', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        toolName: 'slide_check_status',
        action: 'approve',
        scope: 'once',
        approvalIds: ['agent-1', 'agent-2'],
      }),
    }));
    expect(subject.shadowRoot?.textContent).toContain('#agent-1 · 已通过');
    expect(subject.shadowRoot?.textContent).toContain('#agent-2 · 已通过');
  });

  it('omits retired action-plan top banner and obsolete SQL auto-execute retirement copy', async () => {
    authFetch.mockResolvedValueOnce(response({
      items: [
        { id: 10, kind: 'sql', instance_id: 7, db_type: 'mysql', sql_text: 'UPDATE orders SET status = 1 WHERE id = 1', risk_level: 'medium', status: 'pending', created_at: '2026-08-28T00:00:00.000Z' },
      ],
    }));

    const subject = document.createElement('approval-dashboard') as any;
    document.body.append(subject);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await subject.updateComplete;

    expect(subject.shadowRoot?.querySelector('a[href="/workbench?workspaceTab=actions"]')).toBeNull();
    expect(subject.shadowRoot?.textContent).not.toContain('行动计划与独立审批');
    expect(subject.shadowRoot?.textContent).not.toContain('SQL 直连自动执行已下线');
  });

  it.each(['mysql', 'postgresql', 'oracle', 'dameng'] as const)(
    'supports safe approve-only default and single approve-and-execute for %s approvals',
    async (dbType) => {
      const pending = [
        {
          id: 21,
          kind: 'sql',
          instance_id: 7,
          instance_name: `${dbType}-prod`,
          db_type: dbType,
          sql_text: 'UPDATE orders SET status = 1 WHERE id = 1',
          risk_level: 'medium',
          status: 'pending',
          created_at: '2026-08-28T00:00:00.000Z',
        },
      ];
      authFetch
        .mockResolvedValueOnce(response({ items: pending }))
        .mockResolvedValueOnce(response([{ id: 21, success: true }]))
        .mockResolvedValueOnce(response({ items: pending }))
        .mockResolvedValueOnce(response([{ id: 21, success: true, execution_result: { success: true, rowCount: 1 } }]))
        .mockResolvedValueOnce(response({ items: [] }));

      const subject = document.createElement('approval-dashboard') as any;
      document.body.append(subject);
      await new Promise((resolve) => setTimeout(resolve, 0));
      await subject.updateComplete;

      const root = subject.shadowRoot as ShadowRoot;
      const checkbox = root.querySelector<HTMLInputElement>('#exec-21')!;
      expect(checkbox).not.toBeNull();
      expect(checkbox.disabled).toBe(false);
      // Safe default: unchecked (approve-only) until reviewer opts in.
      expect(checkbox.checked).toBe(false);

      const approveBtn = root.querySelector<HTMLButtonElement>('.approval-card .actions .btn-success')!;
      expect(approveBtn.textContent?.trim()).toBe('通过');
      approveBtn.click();
      await subject.updateComplete;

      let dialog = root.querySelector('app-dialog')!;
      expect(dialog.getAttribute('title')).toBe('确认通过（仅审批）');
      expect(dialog.textContent).toContain('共 1 项 SQL 申请：仅审批 1 项，审批并执行 0 项');
      expect(dialog.textContent).toContain('确认通过（仅审批）');
      dialog.querySelector<HTMLButtonElement>('.btn-success')!.click();
      await vi.waitFor(() => expect(authFetch).toHaveBeenCalledTimes(3));
      await vi.waitFor(() => expect(subject.loading).toBe(false));
      await subject.updateComplete;
      expect(JSON.parse(authFetch.mock.calls[1][1].body)).toMatchObject({
        ids: [21],
        action: 'approve',
        execute_ids: [],
      });

      const execCheckbox = root.querySelector<HTMLInputElement>('#exec-21')!;
      expect(execCheckbox).not.toBeNull();
      expect(execCheckbox.checked).toBe(false);
      execCheckbox.click();
      await subject.updateComplete;
      expect(execCheckbox.checked).toBe(true);

      const execApproveBtn = root.querySelector<HTMLButtonElement>('.approval-card .actions .btn-success')!;
      expect(execApproveBtn.textContent?.trim()).toBe('通过并执行');
      execApproveBtn.click();
      await subject.updateComplete;

      dialog = root.querySelector('app-dialog')!;
      expect(dialog.getAttribute('title')).toBe('确认通过并执行');
      expect(dialog.textContent).toContain('共 1 项 SQL 申请：仅审批 0 项，审批并执行 1 项');
      expect(dialog.textContent).toContain('审批并执行');
      expect(dialog.textContent).toContain('确认通过并执行');
      dialog.querySelector<HTMLButtonElement>('.btn-success')!.click();
      await vi.waitFor(() => expect(authFetch.mock.calls.filter(([url]) => url === '/api/approval/batch-review')).toHaveLength(2));
      expect(JSON.parse(authFetch.mock.calls[3][1].body)).toMatchObject({
        ids: [21],
        action: 'approve',
        execute_ids: [21],
      });
    },
  );

  it('supports mixed batch execute_ids selection, dialog toggle, and disables legacy non-writable drivers', async () => {
    const pending = [
      { id: 10, kind: 'sql', instance_id: 7, db_type: 'mysql', sql_text: 'UPDATE orders SET status = 1 WHERE id = 1', risk_level: 'medium', status: 'pending', created_at: '2026-08-28T00:00:00.000Z' },
      { id: 11, kind: 'sql', instance_id: 8, db_type: 'postgresql', sql_text: 'DELETE FROM archive WHERE id = 2', risk_level: 'high', status: 'pending', created_at: '2026-08-28T00:00:00.000Z' },
      { id: 12, kind: 'sql', instance_id: 9, db_type: 'mongodb', sql_text: 'db.logs.deleteMany({})', risk_level: 'high', status: 'pending', created_at: '2026-08-28T00:00:00.000Z' },
    ];
    authFetch
      .mockResolvedValueOnce(response({ items: pending }))
      .mockResolvedValueOnce(response([{ id: 10, success: true }, { id: 11, success: true }, { id: 12, success: true }]))
      .mockResolvedValueOnce(response({ items: [] }));

    const subject = document.createElement('approval-dashboard') as any;
    document.body.append(subject);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await subject.updateComplete;

    const root = subject.shadowRoot as ShadowRoot;
    expect(root.querySelector<HTMLInputElement>('#exec-12')!.disabled).toBe(true);
    expect(root.textContent).toContain('当前数据库类型不支持工作台写入');

    // Select all 3 items and open batch "通过并执行 (2)" (only mysql + postgresql eligible).
    root.querySelectorAll<HTMLInputElement>('input[aria-label^="选择审批"]').forEach((input) => input.click());
    await subject.updateComplete;
    const batchExecBtn = [...root.querySelectorAll<HTMLButtonElement>('.batch-bar button')]
      .find((btn) => btn.textContent?.includes('通过并执行'))!;
    expect(batchExecBtn.textContent).toContain('通过并执行 (2)');
    batchExecBtn.click();
    await subject.updateComplete;

    const dialog = root.querySelector('app-dialog')!;
    expect(dialog.textContent).toContain('共 3 项 SQL 申请：仅审批 1 项，审批并执行 2 项');
    expect(dialog.textContent).toContain('确认通过（含 2 项执行）');

    // Uncheck #11 inside confirmation dialog to switch to execute only #10.
    const item11Checkbox = dialog.querySelector<HTMLInputElement>('input[aria-label="审批 #11 后自动执行"]')!;
    expect(item11Checkbox.checked).toBe(true);
    item11Checkbox.click();
    await subject.updateComplete;
    expect(dialog.textContent).toContain('共 3 项 SQL 申请：仅审批 2 项，审批并执行 1 项');
    expect(dialog.textContent).toContain('确认通过（含 1 项执行）');

    await subject._confirmBatch();
    const submission = authFetch.mock.calls.find(([url]) => url === '/api/approval/batch-review');
    expect(JSON.parse(submission![1].body)).toMatchObject({
      ids: [10, 11, 12],
      action: 'approve',
      execute_ids: [10],
    });
  });

  it('handles SQL_WORKBENCH_WRITE_DISABLED (403) and lets reviewer switch to approve-only', async () => {
    const pending = [
      { id: 30, kind: 'sql', instance_id: 7, db_type: 'mysql', sql_text: 'UPDATE cfg SET v = 2 WHERE id = 1', risk_level: 'medium', status: 'pending', created_at: '2026-08-28T00:00:00.000Z' },
    ];
    authFetch
      .mockResolvedValueOnce(response({ items: pending }))
      .mockResolvedValueOnce(response({
        reasonCode: 'SQL_WORKBENCH_WRITE_DISABLED',
        error: '当前数据库类型（mysql）尚未开放工作台写入，拒绝执行审批单 #30',
      }, false, 403))
      .mockResolvedValueOnce(response([{ id: 30, success: true }]))
      .mockResolvedValueOnce(response({ items: [] }));

    const subject = document.createElement('approval-dashboard') as any;
    document.body.append(subject);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await subject.updateComplete;

    const root = subject.shadowRoot as ShadowRoot;
    root.querySelector<HTMLInputElement>('#exec-30')!.click();
    await subject.updateComplete;
    root.querySelector<HTMLButtonElement>('.approval-card .actions .btn-success')!.click();
    await subject.updateComplete;

    await subject._confirmBatch();
    await subject.updateComplete;

    const dialog = root.querySelector('app-dialog')!;
    const alert = dialog.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain('当前数据库类型（mysql）尚未开放工作台写入，拒绝执行审批单 #30');
    expect(alert.textContent).toContain('取消勾选「审批后自动执行」');
    expect(alert.textContent).not.toContain('SQL 直连自动执行已下线');

    // Uncheck execution inside dialog and retry approve-only.
    dialog.querySelector<HTMLInputElement>('input[aria-label="审批 #30 后自动执行"]')!.click();
    await subject.updateComplete;
    await subject._confirmBatch();
    await subject.updateComplete;

    const batchCalls = authFetch.mock.calls.filter(([url]) => url === '/api/approval/batch-review');
    expect(batchCalls).toHaveLength(2);
    expect(JSON.parse(batchCalls[0][1].body).execute_ids).toEqual([30]);
    expect(JSON.parse(batchCalls[1][1].body).execute_ids).toEqual([]);
    expect(root.querySelector('app-dialog')).toBeNull();
  });

  it('surfaces audit writeback failure and unknown execution receipts without silently closing', async () => {
    const pending = [
      { id: 41, kind: 'sql', instance_id: 7, db_type: 'mysql', sql_text: 'UPDATE t SET a = 1', risk_level: 'high', status: 'pending', created_at: '2026-08-28T00:00:00.000Z' },
      { id: 42, kind: 'sql', instance_id: 7, db_type: 'oracle', sql_text: 'UPDATE t SET a = 2', risk_level: 'high', status: 'pending', created_at: '2026-08-28T00:00:00.000Z' },
      { id: 43, kind: 'sql', instance_id: 7, db_type: 'dameng', sql_text: 'UPDATE t SET a = 3', risk_level: 'high', status: 'pending', created_at: '2026-08-28T00:00:00.000Z' },
    ];
    authFetch
      .mockResolvedValueOnce(response({ items: pending }))
      .mockResolvedValueOnce(response([
        {
          id: 41,
          success: true,
          auditStatus: 'failed',
          auditError: 'approved:EVENT_WRITE_FAILED',
          execution_result: { success: true, auditStatus: 'failed', reconciliationRequired: true },
        },
        {
          id: 42,
          success: false,
          error: 'SQL_OUTCOME_REQUIRES_RECONCILIATION',
          execution_result: { success: false, executionState: 'unknown', retryable: false },
        },
        {
          id: 43,
          success: false,
          error: 'SQL_WORKBENCH_WRITE_DISABLED',
          execution_result: { success: false, executionState: 'not_started', retryable: false, error: 'SQL_WORKBENCH_WRITE_DISABLED' },
        },
      ]))
      .mockResolvedValueOnce(response({ items: [] }));

    const subject = document.createElement('approval-dashboard') as any;
    document.body.append(subject);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await subject.updateComplete;

    subject._openBatchDialog([41, 42, 43], 'approve', true);
    await subject.updateComplete;
    await subject._confirmBatch();
    await subject.updateComplete;

    const statusText = subject.shadowRoot?.querySelector('app-dialog [role="status"]')?.textContent ?? '';
    expect(statusText).toContain('#41 · 已完成（审计写入失败，需人工对账，请勿重试）');
    expect(statusText).toContain('approved:EVENT_WRITE_FAILED');
    expect(statusText).toContain('#42 · 执行结果未知（SQL 可能已提交，请勿重试');
    expect(statusText).toContain('#43 · 未完成 · 当前实例未开放 SQL 工作台写入');
  });

  it('shows both SQL batch outcomes and refreshes while keeping the receipt available', async () => {
    const pending = [4, 5].map(id => ({
      id, kind: 'sql', instance_id: 7, sql_text: `UPDATE counter SET value = 1 WHERE id = ${id}`,
      risk_level: 'high', status: 'pending', created_at: '2026-08-28T00:00:00.000Z',
    }));
    let completeRefresh!: (value: Response) => void;
    const refresh = new Promise<Response>(resolve => { completeRefresh = resolve; });
    authFetch
      .mockResolvedValueOnce(response({ items: pending }))
      .mockResolvedValueOnce(response([
        { id: 4, success: false, error: '审批请求不存在或已处理' },
        { id: 5, success: true },
      ]))
      .mockReturnValueOnce(refresh);
    const subject = document.createElement('approval-dashboard');
    document.body.append(subject);
    const root = subject.shadowRoot!;
    await vi.waitFor(() => expect(root.querySelectorAll('.approval-card')).toHaveLength(2));
    root.querySelectorAll<HTMLInputElement>('input[aria-label^="选择审批"]').forEach(input => input.click());
    await vi.waitFor(() => expect(root.querySelector('.batch-bar')?.textContent).toContain('通过 (2)'));
    root.querySelector<HTMLButtonElement>('.batch-bar .btn-success')!.click();
    await vi.waitFor(() => expect(root.querySelector('app-dialog .btn-success')?.textContent).toContain('确认通过'));
    const confirm = root.querySelector<HTMLButtonElement>('app-dialog .btn-success')!;
    confirm.click();
    confirm.click();

    await vi.waitFor(() => expect(root.querySelector('app-dialog [role="status"]')?.textContent).toContain('#5 · 已完成'));
    expect(root.querySelector('app-dialog [role="status"]')?.textContent).toContain('#4 · 未完成 · 审批请求不存在或已处理');
    expect(root.querySelector('app-dialog .btn-success')).toBeNull();
    expect(authFetch.mock.calls.map(([path]) => path)).toEqual([
      '/api/approval/unified?status=pending', '/api/approval/batch-review', '/api/approval/unified?status=pending',
    ]);

    completeRefresh(response({ items: [] }));
    await vi.waitFor(() => expect(root.querySelector('app-empty-state')).not.toBeNull());
    expect(root.querySelectorAll('app-dialog li')).toHaveLength(2);
    root.querySelector<HTMLButtonElement>('app-dialog button[slot="footer"]')!.click();
    await vi.waitFor(() => expect(root.querySelector('app-dialog')).toBeNull());
  });
});
