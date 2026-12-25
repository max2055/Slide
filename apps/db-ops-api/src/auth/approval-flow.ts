import { EventEmitter } from 'node:events';
import { getOperationDangerLevel, requiresApproval, isOperationInApprovalList, type DangerLevel, type SystemRole } from './role-permissions.js';

export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'cancelled' | 'expired';

export interface ApprovalRequest {
  requestId: string; operationName: string; operationParams: Record<string, unknown>;
  requesterId: string; requesterRole: SystemRole; dangerLevel: DangerLevel;
  createdAt: number; expiresAt?: number; status: ApprovalStatus;
  reason?: string; approverId?: string; approverRole?: SystemRole; approvedAt?: number; approvalNote?: string;
}

export interface ApprovalResult { approved: boolean; requestId?: string; reason?: string; modifiedParams?: Record<string, unknown>; }
export interface ApprovalHandler { handle(request: ApprovalRequest): Promise<ApprovalResult>; }
export interface ApprovalEvents {
  'request:new': (request: ApprovalRequest) => void;
  'request:approved': (request: ApprovalRequest) => void;
  'request:rejected': (request: ApprovalRequest) => void;
  'request:expired': (request: ApprovalRequest) => void;
}

export class ApprovalFlowManager extends EventEmitter {
  private requests = new Map<string, ApprovalRequest>();
  private handlers = new Map<string, ApprovalHandler>();
  private defaultTimeoutMs = 30 * 60 * 1000;

  createRequest(params: { operationName: string; operationParams: Record<string, unknown>; requesterId: string; requesterRole: SystemRole; timeoutMs?: number }): ApprovalRequest {
    const dangerLevel = getOperationDangerLevel(params.operationName);
    if (dangerLevel === undefined) throw new Error(`Unknown operation: ${params.operationName}`);
    const now = Date.now();
    const requestId = `approval_${now.toString(36)}_${Math.random().toString(36).substring(2, 8)}`;
    const request: ApprovalRequest = {
      requestId, operationName: params.operationName, operationParams: params.operationParams,
      requesterId: params.requesterId, requesterRole: params.requesterRole, dangerLevel,
      createdAt: now, expiresAt: now + (params.timeoutMs ?? this.defaultTimeoutMs), status: 'pending',
    };
    this.requests.set(requestId, request);
    this.emit('request:new', request);
    const delay = request.expiresAt! - Date.now();
    if (delay > 0) setTimeout(() => { this.cleanupExpiredRequests(); }, delay);
    return request;
  }

  getRequest(requestId: string): ApprovalRequest | undefined { return this.requests.get(requestId); }

  getPendingRequests(filter?: { requesterId?: string; approverRole?: SystemRole }): ApprovalRequest[] {
    return [...this.requests.values()].filter(r => r.status === 'pending' && (!filter?.requesterId || r.requesterId === filter.requesterId));
  }

  approve(requestId: string, approverId: string, approverRole: SystemRole, note?: string, modifiedParams?: Record<string, unknown>): ApprovalResult {
    const req = this.requests.get(requestId);
    if (!req) return { approved: false, reason: '审批请求不存在' };
    if (req.status !== 'pending') return { approved: false, reason: `审批请求状态已是 ${req.status}` };
    if (!this.canApprove(req, approverRole)) return { approved: false, reason: '审批人权限不足' };
    Object.assign(req, { status: 'approved', approverId, approverRole, approvedAt: Date.now(), approvalNote: note });
    this.requests.set(requestId, req);
    this.emit('request:approved', req);
    return { approved: true, requestId, modifiedParams };
  }

  reject(requestId: string, approverId: string, approverRole: SystemRole, reason: string): ApprovalResult {
    const req = this.requests.get(requestId);
    if (!req) return { approved: false, reason: '审批请求不存在' };
    if (req.status !== 'pending') return { approved: false, reason: `审批请求状态已是 ${req.status}` };
    Object.assign(req, { status: 'rejected', approverId, approverRole, approvedAt: Date.now(), reason });
    this.requests.set(requestId, req);
    this.emit('request:rejected', req);
    return { approved: false, requestId, reason };
  }

  registerHandler(operationName: string, handler: ApprovalHandler): void { this.handlers.set(operationName, handler); }
  hasHandler(operationName: string): boolean { return this.handlers.has(operationName); }

  async executeApproval(request: ApprovalRequest): Promise<ApprovalResult> {
    const handler = this.handlers.get(request.operationName);
    if (handler) return handler.handle(request);
    return new Promise(resolve => {
      const check = () => {
        const updated = this.requests.get(request.requestId);
        if (!updated || updated.status === 'pending') { setTimeout(check, 1000); return; }
        resolve(updated.status === 'approved' ? { approved: true, requestId: updated.requestId } : { approved: false, reason: updated.reason || '审批被拒绝' });
      };
      check();
    });
  }

  requiresApprovalForOperation(operationName: string, roleName: SystemRole): boolean {
    return requiresApproval(operationName, roleName) || isOperationInApprovalList(operationName, roleName);
  }

  canApprove(request: ApprovalRequest, approverRole: SystemRole): boolean {
    if (request.dangerLevel === 1) return ['dba', 'admin', 'auditor'].includes(approverRole);
    if (request.dangerLevel === 2) return ['dba', 'admin'].includes(approverRole);
    return (request.dangerLevel === 3 || request.dangerLevel === 4) && approverRole === 'admin';
  }

  cleanupExpiredRequests(): number {
    const now = Date.now();
    let count = 0;
    for (const req of this.requests.values()) {
      if (req.status === 'pending' && req.expiresAt && now > req.expiresAt) {
        req.status = 'expired';
        this.requests.set(req.requestId, req);
        this.emit('request:expired', req);
        count++;
      }
    }
    return count;
  }

  clear(): void { this.requests.clear(); this.handlers.clear(); }
}

export class AutoApprovalHandler implements ApprovalHandler {
  private autoApproveOperations: Set<string>;
  constructor(autoApproveOperations: string[] = []) { this.autoApproveOperations = new Set(autoApproveOperations); }
  async handle(request: ApprovalRequest): Promise<ApprovalResult> {
    return this.autoApproveOperations.has(request.operationName)
      ? { approved: true, requestId: request.requestId }
      : { approved: false, reason: '需要人工审批' };
  }
}

export const approvalFlowManager = new ApprovalFlowManager();

export function createAndWaitForApproval(params: { operationName: string; operationParams: Record<string, unknown>; requesterId: string; requesterRole: SystemRole; timeoutMs?: number }): Promise<ApprovalResult> {
  return approvalFlowManager.executeApproval(approvalFlowManager.createRequest(params));
}

export function checkApprovalRequired(operationName: string, roleName: SystemRole): { requiresApproval: boolean; dangerLevel?: DangerLevel } {
  const dangerLevel = getOperationDangerLevel(operationName);
  return dangerLevel === undefined ? { requiresApproval: false } : { requiresApproval: requiresApproval(operationName, roleName), dangerLevel };
}
