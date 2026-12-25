import { afterEach, describe, expect, it, vi } from 'vitest';
import { CronExecutor } from './cron-executor.js';
import { AgentRunner } from '@slide/agent-core';
import { createCronToolRegistry, getPlatformTool } from '../adapter/get-agent-engine.js';
import { agentToolAuditService } from '../security/agent-tool-audit-service.js';
import { agentExecutionConfigService } from '../security/agent-execution-config-service.js';
import { actorContextService, type ActorContext } from '../auth/actor-context.js';
import { dbConnection } from '../db-connection.js';
import { cronJobService } from './cron-job-service.js';
import { CronAuthorityService } from './cron-authority.js';
import { CronManager } from './cron-manager.js';
import type { CronJobConfig } from './types.js';
import { instanceDatabaseService } from '../instance-database-service.js';

const actor: ActorContext = { userId: 7, username: 'limited', roles: ['operator'], permissions: ['instance:view', 'metric:view', 'alert:view'], sessionVersion: 1, instanceScopes: { 1: 'read-only' }, requestId: 'cron:7:run' };
afterEach(() => vi.restoreAllMocks());

async function fixture(overrides: Partial<CronJobConfig> = {}) {
  let current: ActorContext = { ...actor, permissions: [...actor.permissions, 'cron:manage'] }, active = true;
  const existing = new Set([1, 2]);
  const job = { id: 7, name: 'scope', task_type: 'agent', handler_key: null, enabled: true, target_instance_id: 1, owner_user_id: 7, principal_type: 'user', identity_status: 'bound', resource_scope: { version: 1, targetInstanceId: 1, instanceIds: [1], serverIds: [], networkDeviceIds: [] }, ...overrides } as CronJobConfig;
  vi.spyOn(actorContextService, 'loadActiveActor').mockImplementation(async (_id, _v, reqId) => { if (!active) throw new Error('Authentication failed'); return { ...current, requestId: reqId ?? current.requestId }; });
  vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute: async (_s: string, ids: number[]) => [ids.filter(id => existing.has(id)).map(id => ({ id }))] } as any);
  const persisted = vi.spyOn(cronJobService, 'getJobById').mockResolvedValue(job);
  vi.spyOn(agentExecutionConfigService, 'get').mockResolvedValue({ approvalEnabled: false } as any);
  vi.spyOn(agentToolAuditService, 'record').mockResolvedValue();
  return { authority: await new CronAuthorityService().authorize(job), job, existing, persisted, revoke: () => { current = { ...current, instanceScopes: {} }; }, disable: () => { active = false; }, setActor: (v: ActorContext) => { current = v; } };
}

describe('Cron execution authority', () => {
  it('enforces scope/audit gates, refreshed #305 decisions, result-audit latching, isolation, and maintenance capabilities', async () => {
    vi.spyOn(agentExecutionConfigService, 'get').mockResolvedValue({ approvalEnabled: false } as any);
    const audit = vi.spyOn(agentToolAuditService, 'record').mockResolvedValue();
    const summaryTool = (await getPlatformTool('get_instance_summary'))!;
    const handler = vi.spyOn(summaryTool, 'handler').mockResolvedValue({ success: true, data: { ['sec' + 'ret']: 'B' } });
    const reg = await createCronToolRegistry({ actor, refreshActor: async () => actor });
    const provider = { getDefaultModel: () => 'fixture', chat: vi.fn(async (msgs: any[]) => msgs.some(m => m.role === 'tool') ? { content: 'done', finishReason: 'stop', usage: {}, toolCalls: [], hasToolCalls: false, shouldExecuteTools: false } : { content: null, finishReason: 'tool_calls', usage: {}, hasToolCalls: true, shouldExecuteTools: true, toolCalls: [{ id: 'B', name: 'get_instance_summary', arguments: { instance_id: 2 } }] }) };
    expect((await new CronExecutor(new AgentRunner(provider as any), reg, provider as any).execute(7, 'read B')).toolsUsed).toContain('get_instance_summary');
    expect(handler).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ phase: 'decision', actor: expect.objectContaining({ userId: 7 }), decision: expect.objectContaining({ allow: false, reasonCode: 'INSTANCE_SCOPE_DENIED' }) }));

    for (const change of ['scope', 'permission', 'boundary', 'unchanged'] as const) {
      let cur = actor; handler.mockClear(); audit.mockReset().mockImplementation(async rec => {
        if (rec.phase !== 'decision' || !rec.decision.allow) return;
        if (change === 'scope') cur = { ...actor, instanceScopes: {} };
        if (change === 'permission') cur = { ...actor, permissions: [] };
        if (change === 'boundary') cur = { ...actor, resourceBoundary: { instanceIds: [], serverIds: [], networkDeviceIds: [] } };
      });
      const r = await (await createCronToolRegistry({ actor, refreshActor: async () => cur })).execute('get_instance_summary', { instance_id: 1 });
      const allow = change === 'unchanged', reasonCode = allow ? 'ALLOW' : change === 'permission' ? 'MISSING_PERMISSION' : 'INSTANCE_SCOPE_DENIED';
      expect(r).toMatchObject({ success: allow, policyDecision: { allow, reasonCode }, ...(!allow ? { errorCode: reasonCode, error: 'Tool access denied' } : {}) });
      expect(handler).toHaveBeenCalledTimes(allow ? 1 : 0);
      const recs = audit.mock.calls.map(([rec]) => rec);
      expect(recs[0]).toMatchObject({ phase: 'decision', decision: { allow: true, reasonCode: 'ALLOW' } });
      expect(recs.at(-1)).toMatchObject({ phase: 'result', actor: cur, decision: { allow, reasonCode }, result: { success: allow } });
      if (!allow) { expect([recs.length, recs[1], recs.at(-1)?.result]).toEqual([3, expect.objectContaining({ phase: 'decision', actor: cur, decision: expect.objectContaining({ allow: false, reasonCode }) }), expect.objectContaining({ errorCode: reasonCode })]); }
    }

    handler.mockClear(); audit.mockReset().mockRejectedValue(new Error('audit unavailable'));
    expect(String(await (await createCronToolRegistry({ actor, refreshActor: async () => actor })).execute('get_instance_summary', { instance_id: 1 }))).toContain('AUDIT_UNAVAILABLE');
    expect(handler).not.toHaveBeenCalled();

    handler.mockClear(); audit.mockReset().mockImplementation(async rec => { if (rec.phase === 'result') throw new Error('result audit failed'); });
    const latchReg = await createCronToolRegistry({ actor, refreshActor: async () => actor });
    expect(String(await latchReg.execute('get_instance_summary', { instance_id: 1 }))).toContain('AUDIT_UNAVAILABLE');
    expect(String(await latchReg.execute('get_instance_summary', { instance_id: 1 }))).toContain('AUDIT_UNAVAILABLE');
    expect(String(await latchReg.execute('slide_complete_cron', { status: 'success', summary: 'must fail' }))).toContain('AUDIT_UNAVAILABLE');
    expect(handler).toHaveBeenCalledTimes(1);

    handler.mockClear(); audit.mockReset().mockResolvedValue();
    const b = { ...actor, userId: 8, instanceScopes: { 2: 'read-only' as const }, requestId: 'cron:8' };
    const [aTools, bTools] = await Promise.all([createCronToolRegistry({ actor, refreshActor: async () => actor }), createCronToolRegistry({ actor: b, refreshActor: async () => b })]);
    expect(await aTools.execute('get_instance_summary', { instance_id: 2 })).toMatchObject({ errorCode: 'INSTANCE_SCOPE_DENIED' });
    expect(await bTools.execute('get_instance_summary', { instance_id: 2 })).toMatchObject({ success: true });
    expect([handler.mock.calls.length, handler.mock.calls[0][1]?.actor?.userId, aTools !== bTools]).toEqual([1, 8, true]);
    for (const forbidden of ['list_server_instances', 'list_resources', 'execute_code']) expect(aTools.toolNames).not.toContain(forbidden);
    const metrics = vi.spyOn((await getPlatformTool('query_metrics'))!, 'handler').mockResolvedValue({ success: true });
    for (const resourceType of ['server', 'network_device']) expect(await aTools.execute('query_metrics', { resourceType, resourceId: 2 })).toMatchObject({ success: false });
    expect(metrics).not.toHaveBeenCalled();

    for (const mode of ['user', 'arbitrary-handler', 'audit-failure', 'trusted'] as const) {
      const job = { id: 4, enabled: true, principal_type: mode === 'user' ? 'user' : 'system-maintenance', identity_status: 'bound', handler_key: mode === 'arbitrary-handler' ? 'arbitrary' : 'baseline.cleanup' } as CronJobConfig;
      const svc = { getJobById: async () => job, startLog: async () => 10, recordExecutionAuthority: vi.fn(async () => mode !== 'audit-failure'), completeLog: vi.fn(async () => true), updateRunResult: vi.fn() };
      const wf = { enqueue: vi.fn(async () => {}) };
      await new CronManager(svc as any, {} as any, wf).executeJob(job);
      expect(wf.enqueue).toHaveBeenCalledTimes(mode === 'trusted' ? 1 : 0);
      if (mode === 'trusted') expect(svc.recordExecutionAuthority).toHaveBeenCalledWith(10, { principal_type: 'system-maintenance', capability: 'baseline.cleanup', triggered_by: null });
    }
  });

  it('rechecks live state between calls, caps admin collections to task ceiling, and honors mid-audit revocation', async () => {
    for (const change of ['revoked', 'disabled', 'target-deleted', 'job-deleted', 'rebound', 'target-nulled', 'suspended'] as const) {
      vi.restoreAllMocks();
      const f = await fixture(), handler = vi.spyOn((await getPlatformTool('get_instance_summary'))!, 'handler').mockResolvedValue({ success: true });
      const reg = await createCronToolRegistry(f.authority);
      expect(await reg.execute('get_instance_summary', { instance_id: 1 })).toMatchObject({ success: true });
      if (change === 'revoked') f.revoke();
      if (change === 'disabled') f.disable();
      if (change === 'target-deleted') f.existing.delete(1);
      if (change === 'job-deleted') f.persisted.mockResolvedValue(null);
      if (change === 'target-nulled') f.persisted.mockResolvedValue({ ...f.job, target_instance_id: null });
      if (change === 'suspended') f.persisted.mockResolvedValue({ ...f.job, enabled: false });
      if (change === 'rebound') f.persisted.mockResolvedValue({ ...f.job, owner_user_id: 8 });
      expect(String(await reg.execute('get_instance_summary', { instance_id: 1 }))).toContain('Error');
      expect(handler).toHaveBeenCalledTimes(1);
    }

    vi.restoreAllMocks();
    const fAdmin = await fixture();
    fAdmin.setActor({ ...actor, username: 'admin', roles: ['admin'], permissions: ['*'] });
    vi.spyOn(instanceDatabaseService, 'getAllInstances').mockResolvedValue([{ id: 1, name: 'A' }, { id: 2, name: 'B' }] as any);
    const adminReg = await createCronToolRegistry(fAdmin.authority);
    expect(await adminReg.execute('list_database_instances', {})).toMatchObject({ data: [{ id: 1 }] });
    expect(await adminReg.execute('get_instance_summary', {})).toMatchObject({ data: { count: 1, instances: [{ id: 1 }] } });
    const h2 = vi.spyOn((await getPlatformTool('get_instance_summary'))!, 'handler').mockResolvedValue({ success: true });
    expect(await adminReg.execute('get_instance_summary', { instance_id: 2 })).toMatchObject({ errorCode: 'INSTANCE_SCOPE_DENIED' });
    expect(h2).not.toHaveBeenCalled();

    vi.restoreAllMocks();
    const fMid = await fixture();
    vi.spyOn(agentToolAuditService, 'record').mockImplementation(async rec => { if (rec.phase === 'decision') fMid.revoke(); });
    const h3 = vi.spyOn((await getPlatformTool('get_instance_summary'))!, 'handler').mockResolvedValue({ success: true });
    expect(String(await (await createCronToolRegistry(fMid.authority)).execute('get_instance_summary', { instance_id: 1 }))).toContain('CRON_TARGET_ACCESS_REVOKED');
    expect(h3).not.toHaveBeenCalled();
  });
});
