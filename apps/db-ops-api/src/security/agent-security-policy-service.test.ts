import { describe, expect, it } from 'vitest';
import { AgentSecurityPolicyService, validateAgentSecurityPolicyUpdate } from './agent-security-policy-service.js';

const row = (overrides: Record<string, unknown> = {}) => ({
  agent_id: 'slide-db-ops', tool_allowlist: '["query_metrics"]', skill_allowlist: '["health-check"]',
  allowed_effects: '["read"]', resource_scope: '{"instanceIds":[12],"serverIds":null,"networkDeviceIds":null}',
  version: 3, updated_by: 7, updated_at: '2026-01-01T00:00:00.000Z', ...overrides,
});
const baseUpdate = (overrides: Record<string, unknown> = {}) => ({
  toolAllowlist: null, skillAllowlist: null, allowedEffects: ['read'],
  resourceScope: { instanceIds: null, serverIds: null, networkDeviceIds: null }, changeNote: 'x', ...overrides,
});

describe('AgentSecurityPolicyService', () => {
  it('enforces tool, effect, and resource restrictions from the cached policy', async () => {
    const svc = new AgentSecurityPolicyService(() => ({ execute: async () => [[row()]] } as any));
    await svc.initialize();
    expect(svc.evaluateTool('slide-db-ops', 'query_metrics', 'read', { type: 'instance', instanceId: 12 }).allowed).toBe(true);
    expect(svc.evaluateTool('slide-db-ops', 'other', 'read').reasonCode).toBe('AGENT_TOOL_DENIED');
    expect(svc.evaluateTool('slide-db-ops', 'query_metrics', 'write').reasonCode).toBe('AGENT_EFFECT_DENIED');
    expect(svc.evaluateTool('slide-db-ops', 'query_metrics', 'read', { type: 'instance', instanceId: 13 }).reasonCode).toBe('AGENT_RESOURCE_DENIED');
    expect(svc.evaluateTool('slide-db-ops', 'query_metrics', 'read', { type: 'network_device', networkDeviceId: 17 }).allowed).toBe(true);
    expect([...svc.skillAllowlist('slide-db-ops')!]).toEqual(['health-check']);
    const restricted = new AgentSecurityPolicyService(() => ({ execute: async () => [[row({ resource_scope: '{"instanceIds":null,"serverIds":null,"networkDeviceIds":[18]}' })]] } as any));
    await restricted.initialize();
    expect(restricted.evaluateTool('slide-db-ops', 'query_metrics', 'read', { type: 'network_device', networkDeviceId: 17 }).reasonCode).toBe('AGENT_RESOURCE_DENIED');
    expect(restricted.evaluateTool('slide-db-ops', 'query_metrics', 'read', { type: 'network_device', networkDeviceId: 18 }).allowed).toBe(true);
  });

  it('writes the current policy and immutable history in one transaction', async () => {
    const calls: string[] = [];
    const connection = {
      beginTransaction: async () => { calls.push('begin'); }, commit: async () => { calls.push('commit'); },
      rollback: async () => { calls.push('rollback'); }, release: () => { calls.push('release'); },
      execute: async (sql: string) => { calls.push(sql); return sql.startsWith('SELECT version') ? [[row()]] : [{ affectedRows: 1 }]; },
    };
    const svc = new AgentSecurityPolicyService(() => ({ execute: async () => [[row()]], getConnection: async () => connection } as any));
    await svc.initialize();
    const updated = await svc.update('slide-db-ops', { ...baseUpdate({ toolAllowlist: [], resourceScope: { instanceIds: null, serverIds: [], networkDeviceIds: null }, changeNote: 'restrict tools' }) } as any, 7);
    expect(updated.version).toBe(4);
    expect(calls.some(s => s.includes('agent_security_policy_history'))).toBe(true);
    expect(calls.indexOf('commit')).toBeGreaterThan(calls.findIndex(s => s.includes('agent_security_policy_history')));
    expect(svc.evaluateTool('slide-db-ops', 'query_metrics', 'read').reasonCode).toBe('AGENT_TOOL_DENIED');
  });

  it('rejects empty effects, invalid scopes, and preserves legacy omission', () => {
    for (const [input, err] of [
      [baseUpdate({ allowedEffects: [] }), 'AGENT_ALLOWED_EFFECTS_INVALID'],
      [baseUpdate({ resourceScope: { instanceIds: [0], serverIds: null, networkDeviceIds: null } }), 'AGENT_INSTANCE_SCOPE_INVALID'],
      [baseUpdate({ resourceScope: { instanceIds: null, serverIds: null, networkDeviceIds: [0] } }), 'AGENT_NETWORK_DEVICE_SCOPE_INVALID'],
      [baseUpdate({ resourceScope: undefined }), 'AGENT_RESOURCE_SCOPE_INVALID'],
      [null, 'AGENT_RESOURCE_SCOPE_INVALID'],
    ] as const) expect(() => validateAgentSecurityPolicyUpdate(input as any)).toThrow(err);
    const legacy = validateAgentSecurityPolicyUpdate(baseUpdate({ resourceScope: { instanceIds: null, serverIds: null }, changeNote: 'legacy client' }) as any);
    expect(Object.hasOwn(legacy.resourceScope, 'networkDeviceIds')).toBe(false);
    expect(Object.hasOwn(validateAgentSecurityPolicyUpdate(legacy).resourceScope, 'networkDeviceIds')).toBe(false);
  });

  it.each([
    { stored: [1], submitted: {}, expected: [1], allowed: false },
    { stored: [], submitted: {}, expected: [], allowed: false },
    { stored: [1], submitted: { networkDeviceIds: null }, expected: null, allowed: true },
    { stored: [1], submitted: { networkDeviceIds: [] }, expected: [], allowed: false },
    { stored: [1], submitted: { networkDeviceIds: [2, 2] }, expected: [2], allowed: true },
    { stored: undefined, submitted: {}, expected: null, allowed: true },
    { stored: null, submitted: {}, expected: null, allowed: true },
  ])('preserves or explicitly replaces network scope: %j', async ({ stored, submitted, expected, allowed }) => {
    const storedRow = row({ resource_scope: JSON.stringify({ instanceIds: null, serverIds: null, networkDeviceIds: stored }) });
    const writes = new Map<string, unknown[]>();
    const connection = {
      beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {},
      execute: async (sql: string, values: unknown[]) => {
        if (sql.startsWith('SELECT version')) return [[storedRow]];
        writes.set(sql.includes('agent_security_policy_history') ? 'history' : 'current', values);
        return [{ affectedRows: 1 }];
      },
    };
    const svc = new AgentSecurityPolicyService(() => ({ execute: async () => [[row()]], getConnection: async () => connection } as any));
    await svc.initialize();
    const updated = await svc.update('slide-db-ops', baseUpdate({ resourceScope: { instanceIds: null, serverIds: null, ...submitted }, changeNote: 'update other fields' }) as any, 7);
    expect(updated.resourceScope.networkDeviceIds).toEqual(expected);
    expect(JSON.parse(writes.get('current')![4] as string).networkDeviceIds).toEqual(expected);
    expect(JSON.parse(writes.get('history')![2] as string).resourceScope.networkDeviceIds).toEqual(expected);
    expect(svc.evaluateTool('slide-db-ops', 'query_metrics', 'read', { type: 'network_device', networkDeviceId: 2 })).toEqual(allowed ? { allowed: true } : { allowed: false, reasonCode: 'AGENT_RESOURCE_DENIED' });
  });

  it.each([undefined, '1', [0], [-1], [1.5], [Number.MAX_SAFE_INTEGER + 1], [1, '2'], {}])('rejects explicitly invalid network scope %j', networkDeviceIds => {
    expect(() => validateAgentSecurityPolicyUpdate(baseUpdate({ resourceScope: { instanceIds: null, serverIds: null, networkDeviceIds }, changeNote: 'invalid' }) as any)).toThrow('AGENT_NETWORK_DEVICE_SCOPE_INVALID');
  });
});
