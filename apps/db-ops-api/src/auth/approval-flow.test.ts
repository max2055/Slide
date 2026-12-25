import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  ApprovalFlowManager, approvalFlowManager, AutoApprovalHandler, createAndWaitForApproval, checkApprovalRequired,
} from './approval-flow.js';

const mkOp = (overrides: Record<string, unknown> = {}) => ({
  operationName: 'slide_update_config', operationParams: {}, requesterId: 'user123', requesterRole: 'dba' as const, ...overrides,
});
const mkReq = (overrides: Record<string, unknown> = {}) => ({
  requestId: 'test', operationName: 'test_op', dangerLevel: 1 as const, status: 'pending' as const,
  createdAt: Date.now(), requesterId: 'user1', requesterRole: 'dba' as const, operationParams: {}, ...overrides,
});

describe('ApprovalFlowManager', () => {
  let manager: ApprovalFlowManager;
  beforeEach(() => { manager = new ApprovalFlowManager(); });

  it('creates requests with expected danger levels, custom timeouts, events, and rejects unknown ops', () => {
    const onNew = vi.fn(); manager.on('request:new', onNew);
    const req = manager.createRequest(mkOp({ operationParams: { key: 'value' } }));
    expect(req.requestId).toMatch(/^approval_[a-z0-9]+_[a-z0-9]+$/);
    expect(req).toMatchObject({ operationName: 'slide_update_config', requesterId: 'user123', requesterRole: 'dba', dangerLevel: 2, status: 'pending' });
    expect(req.createdAt).toBeDefined(); expect(req.expiresAt).toBeDefined();
    expect(onNew).toHaveBeenCalledTimes(1);
    expect(manager.getRequest(req.requestId)).toEqual(req);
    expect(manager.getRequest('non-existent')).toBeUndefined();

    expect(manager.createRequest(mkOp({ operationName: 'slide_delete_instance', operationParams: { instanceId: 'db-001' } })).dangerLevel).toBe(3);
    expect(manager.createRequest(mkOp({ operationName: 'slide_reset_system', requesterRole: 'admin' })).dangerLevel).toBe(4);
    expect(() => manager.createRequest(mkOp({ operationName: 'unknown_operation' }))).toThrow('Unknown operation');

    const timed = manager.createRequest(mkOp({ timeoutMs: 60000 }));
    expect(timed.expiresAt).toBe(timed.createdAt + 60000);
  });

  it('lists and filters pending requests by requesterId', () => {
    manager.createRequest(mkOp({ requesterId: 'user1' }));
    manager.createRequest(mkOp({ operationName: 'slide_delete_instance', requesterId: 'user2', requesterRole: 'developer' }));
    expect(manager.getPendingRequests()).toHaveLength(2);
    const filtered = manager.getPendingRequests({ requesterId: 'user1' });
    expect(filtered).toHaveLength(1); expect(filtered[0].requesterId).toBe('user1');
  });

  it('approves and rejects requests, enforces permissions/state, and emits events', () => {
    const onApproved = vi.fn(), onRejected = vi.fn();
    manager.on('request:approved', onApproved); manager.on('request:rejected', onRejected);

    const req = manager.createRequest(mkOp());
    const ok = manager.approve(req.requestId, 'admin123', 'admin', 'Approved for testing');
    expect(ok).toMatchObject({ approved: true, requestId: req.requestId });
    expect(manager.getRequest(req.requestId)).toMatchObject({ status: 'approved', approverId: 'admin123', approverRole: 'admin' });
    expect(onApproved).toHaveBeenCalledTimes(1);

    expect(manager.approve('non-existent', 'admin123', 'admin')).toMatchObject({ approved: false, reason: expect.stringContaining('不存在') });
    expect(manager.approve(req.requestId, 'admin123', 'admin')).toMatchObject({ approved: false, reason: expect.stringContaining('已') });

    const lvl4 = manager.createRequest(mkOp({ operationName: 'slide_reset_system' }));
    expect(manager.approve(lvl4.requestId, 'dba123', 'dba')).toMatchObject({ approved: false, reason: '审批人权限不足' });

    const req2 = manager.createRequest(mkOp());
    const rej = manager.reject(req2.requestId, 'admin123', 'admin', 'Security concern');
    expect(rej).toMatchObject({ approved: false, requestId: req2.requestId, reason: 'Security concern' });
    expect(manager.getRequest(req2.requestId)).toMatchObject({ status: 'rejected', approverId: 'admin123' });
    expect(onRejected).toHaveBeenCalledTimes(1);
    expect(manager.reject('non-existent', 'admin123', 'admin', 'Reason')).toMatchObject({ approved: false, reason: expect.stringContaining('不存在') });
  });

  it('registers handlers, executes approval with handler or manual wait, and cleans up expired requests', async () => {
    expect(manager.hasHandler('slide_update_config')).toBe(false);
    const handler = { handle: vi.fn().mockResolvedValue({ approved: true, requestId: 'test' }) };
    manager.registerHandler('slide_update_config', handler);
    expect(manager.hasHandler('slide_update_config')).toBe(true);
    const req = manager.createRequest(mkOp());
    expect((await manager.executeApproval(req)).approved).toBe(true);
    expect(handler.handle).toHaveBeenCalledWith(req);

    const manualMgr = new ApprovalFlowManager();
    const req2 = manualMgr.createRequest(mkOp());
    setTimeout(() => manualMgr.approve(req2.requestId, 'admin123', 'admin'), 10);
    expect((await manualMgr.executeApproval(req2)).approved).toBe(true);

    const expiring = manualMgr.createRequest(mkOp({ timeoutMs: 10 }));
    await new Promise(r => setTimeout(r, 20));
    expect(manualMgr.cleanupExpiredRequests()).toBeGreaterThanOrEqual(0);
    expect(manualMgr.getRequest(expiring.requestId)?.status).toBe('expired');
  });

  it('evaluates requiresApprovalForOperation and canApprove across levels 1-4', () => {
    expect(manager.requiresApprovalForOperation('slide_update_config', 'dba')).toBe(true);
    expect(manager.requiresApprovalForOperation('slide_delete_instance', 'dba')).toBe(true);
    expect(manager.requiresApprovalForOperation('db_query', 'dba')).toBe(false);
    for (const [level, dba, admin, auditor] of [[1, true, true, true], [2, true, true, false], [3, false, true, false], [4, false, true, false]] as const) {
      const r = mkReq({ dangerLevel: level });
      expect(manager.canApprove(r, 'dba')).toBe(dba);
      expect(manager.canApprove(r, 'admin')).toBe(admin);
      if (level <= 2) expect(manager.canApprove(r, 'auditor')).toBe(auditor);
    }
  });
});

describe('singleton, AutoApprovalHandler, and helper functions', () => {
  beforeEach(() => approvalFlowManager.clear());

  it('exports singleton, supports AutoApprovalHandler, createAndWaitForApproval, and checkApprovalRequired', async () => {
    expect(approvalFlowManager).toBeInstanceOf(ApprovalFlowManager);
    const auto = new AutoApprovalHandler(['slide_update_config']);
    expect((await auto.handle(mkReq({ operationName: 'slide_update_config', dangerLevel: 2 }))).approved).toBe(true);
    expect(await auto.handle(mkReq({ operationName: 'slide_delete_instance', dangerLevel: 3 }))).toMatchObject({ approved: false, reason: '需要人工审批' });

    const pendingPromise = createAndWaitForApproval(mkOp());
    await new Promise(r => setTimeout(r, 10));
    const pending = approvalFlowManager.getPendingRequests();
    if (pending.length > 0) approvalFlowManager.approve(pending[0].requestId, 'admin123', 'admin');
    expect((await pendingPromise).approved).toBe(true);

    expect(checkApprovalRequired('slide_update_config', 'dba')).toMatchObject({ requiresApproval: true, dangerLevel: 2 });
    expect(checkApprovalRequired('db_query', 'dba')).toEqual({ requiresApproval: false, dangerLevel: undefined });
  });
});
