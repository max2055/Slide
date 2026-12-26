import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../../../auth/actor-context.js';
import { ALERT_RULE_BINDINGS_CONFIG_KEY, AlertRuleBindingsError } from '../../../monitoring/hertzbeat/alert-rule-bindings-service.js';
import { HertzBeatConfigError } from '../../../monitoring/hertzbeat/config-service.js';
import { InventoryActionError } from '../../../monitoring/hertzbeat/inventory-service.js';
import { createTestActor } from '../../../../tests/helpers/index.js';

const mocks = vi.hoisted(() => ({
  listUnclaimed: vi.fn(), getUnclaimedCounts: vi.fn(), adoptMonitor: vi.fn(), deleteUnclaimedMonitor: vi.fn(),
  syncResource: vi.fn(), rebuildResource: vi.fn(), getPublicConfig: vi.fn(), getPublicBindings: vi.fn(),
  saveBindings: vi.fn(), logConfigChange: vi.fn(), checkHertzBeatHealth: vi.fn(), reconcileHertzBeatInventory: vi.fn(), approvalEnabled: { current: false },
}));

vi.mock('../../../monitoring/hertzbeat/inventory-service.js', async () => {
  const actual = await vi.importActual<typeof import('../../../monitoring/hertzbeat/inventory-service.js')>('../../../monitoring/hertzbeat/inventory-service.js');
  return { ...actual, managedInventoryService: { listUnclaimed: mocks.listUnclaimed, getUnclaimedCounts: mocks.getUnclaimedCounts, adoptMonitor: mocks.adoptMonitor, deleteUnclaimedMonitor: mocks.deleteUnclaimedMonitor, syncResource: mocks.syncResource, rebuildResource: mocks.rebuildResource } };
});
vi.mock('../../../monitoring/hertzbeat/config-service.js', async () => {
  const actual = await vi.importActual<typeof import('../../../monitoring/hertzbeat/config-service.js')>('../../../monitoring/hertzbeat/config-service.js');
  return { ...actual, hertzBeatConfigService: Object.assign(Object.create(Object.getPrototypeOf(actual.hertzBeatConfigService)), actual.hertzBeatConfigService, { getPublic: mocks.getPublicConfig }) };
});
vi.mock('../../../monitoring/hertzbeat/alert-rule-bindings-service.js', async () => {
  const actual = await vi.importActual<typeof import('../../../monitoring/hertzbeat/alert-rule-bindings-service.js')>('../../../monitoring/hertzbeat/alert-rule-bindings-service.js');
  return { ...actual, alertRuleBindingsService: Object.assign(Object.create(Object.getPrototypeOf(actual.alertRuleBindingsService)), actual.alertRuleBindingsService, { getPublic: mocks.getPublicBindings, save: mocks.saveBindings }) };
});
vi.mock('../../../audit/audit-log.js', () => ({ auditLogManager: { logConfigChange: mocks.logConfigChange } }));
vi.mock('../../../monitoring/hertzbeat/inventory-diagnostics.js', async () => {
  const actual = await vi.importActual<typeof import('../../../monitoring/hertzbeat/inventory-diagnostics.js')>('../../../monitoring/hertzbeat/inventory-diagnostics.js');
  return { ...actual, checkHertzBeatHealth: mocks.checkHertzBeatHealth, reconcileHertzBeatInventory: mocks.reconcileHertzBeatInventory };
});
vi.mock('../../../security/agent-execution-config-service.js', () => ({ agentExecutionConfigService: { get: async () => ({ approvalEnabled: mocks.approvalEnabled.current }) } }));

import {
  adoptMonitorTool, checkHertzBeatHealthTool, deleteUnclaimedMonitorTool, getAlertRuleBindingsTool, getHertzBeatConfigTool,
  hertzbeatTools, listUnclaimedMonitorsTool, reconcileHertzBeatInventoryTool, rebuildMonitorTool, syncMonitorTool, updateAlertRuleBindingsTool,
} from './hertzbeat_tools.js';
import { canActorDiscoverTool, decideToolPolicy, executeToolWithPolicy } from '../../policy.js';
import { createCronToolRegistry } from '../../../adapter/get-agent-engine.js';
import { agentSecurityPolicyService } from '../../../security/agent-security-policy-service.js';

const adminActor = createTestActor({ userId: 7, username: 'ops-admin', roles: ['admin'], permissions: ['*'], requestId: 'req-hb-tools' });
const serverOperator = createTestActor({ userId: 11, username: 'srv-ops', roles: ['operator'], permissions: ['servers:manage'], requestId: 'req-srv-ops' });
const viewerActor = createTestActor({ userId: 12, username: 'viewer', roles: ['viewer'], permissions: ['instance:view', 'servers:view'], instanceScopes: { 5: 'read-only' }, requestId: 'req-viewer' });
const mkUnclaimed = (o: Record<string, unknown> = {}) => ({
  monitorId: 101, app: 'mysql', resourceKind: 'instance', name: 'orders-mysql', instance: '10.0.0.10:3306', status: 1, intervals: 60, hasSlideOwner: false, candidates: [], ...o,
});
const sampleBinding = { ruleId: 10, monitorId: 200, metricId: 'mysql.connections', verifiedFromMs: 1700000000000 };

describe('HertzBeat inventory lifecycle & alert-rule-binding Agent tools', () => {
  beforeEach(() => { vi.clearAllMocks(); mocks.approvalEnabled.current = false; mocks.logConfigChange.mockResolvedValue(undefined); });
  afterEach(() => vi.restoreAllMocks());

  it('blocks service actors, resourceBoundary sessions, and credential parameters across all 8 tools', async () => {
    const serviceActor: ActorContext = { ...adminActor, principalKind: 'service' };
    const boundedActor: ActorContext = { ...adminActor, resourceBoundary: { instanceIds: [1], serverIds: [2], networkDeviceIds: [3] } };
    for (const tool of hertzbeatTools) {
      expect(await tool.handler({ credential_ref: 'ref-not-allowed' }, { actor: adminActor }), `${tool.name}:credential_ref`).toMatchObject({ success: false, errorCode: 'PLAINTEXT_CREDENTIAL_DENIED' });
      expect(await tool.handler({ password: 'secret' }, { actor: adminActor }), `${tool.name}:password`).toMatchObject({ success: false, errorCode: 'PLAINTEXT_CREDENTIAL_DENIED' });
      expect(await tool.handler({}, { actor: serviceActor }), `${tool.name}:service`).toMatchObject({ success: false, errorCode: 'SERVICE_ACTOR_DENIED' });
      expect(await tool.handler({}, { actor: boundedActor }), `${tool.name}:resourceBoundary`).toMatchObject({ success: false, errorCode: 'RESOURCE_BOUNDARY_DENIED' });
    }
  });

  it('excludes all 8 HertzBeat tools from Cron and enforces actor discovery permissions', async () => {
    const cronRegistry = await createCronToolRegistry({ actor: adminActor, refreshActor: async () => adminActor });
    for (const tool of hertzbeatTools) {
      expect(cronRegistry.toolNames).not.toContain(tool.name);
      expect(canActorDiscoverTool(viewerActor, tool), `viewer:${tool.name}`).toBe(false);
    }
    for (const t of [listUnclaimedMonitorsTool, adoptMonitorTool, deleteUnclaimedMonitorTool, syncMonitorTool, rebuildMonitorTool]) expect(canActorDiscoverTool(serverOperator, t)).toBe(true);
    for (const t of [getHertzBeatConfigTool, getAlertRuleBindingsTool, updateAlertRuleBindingsTool]) expect(canActorDiscoverTool(serverOperator, t)).toBe(false);

    const manageOnly: ActorContext = { ...viewerActor, permissions: ['instance:manage'] };
    expect(canActorDiscoverTool(manageOnly, syncMonitorTool)).toBe(false);
    expect(canActorDiscoverTool(manageOnly, rebuildMonitorTool)).toBe(false);
  });

  it('rejects invalid or oversized payloads before creating any pending approval across all 5 approval-gated tools', async () => {
    mocks.approvalEnabled.current = true;
    const submit = vi.fn().mockResolvedValue({ id: 'should-never-be-created', expiresAt: new Date(Date.now() + 60_000) });
    const invalidCases: Array<[string, typeof adoptMonitorTool, Record<string, unknown>]> = [
      ['delete_unclaimed:missing_id', deleteUnclaimedMonitorTool, {}],
      ['delete_unclaimed:negative_id', deleteUnclaimedMonitorTool, { monitorId: -1 }],
      ['delete_unclaimed:unknown_key', deleteUnclaimedMonitorTool, { monitorId: 10, extra: true }],
      ['adopt:missing_monitorId', adoptMonitorTool, { mode: 'create', resourceKind: 'server' }],
      ['adopt:unknown_key', adoptMonitorTool, { monitorId: 10, mode: 'create', resourceKind: 'server', extra: 1 }],
      ['adopt:link_server_missing_resourceId', adoptMonitorTool, { monitorId: 10, mode: 'link', resourceKind: 'server' }],
      ['adopt:link_net_missing_resourceId', adoptMonitorTool, { monitorId: 10, mode: 'link', resourceKind: 'network-device' }],
      ['sync:unknown_key', syncMonitorTool, { resourceType: 'server', resourceId: 1, extra: 1 }],
      ['rebuild:invalid_id', rebuildMonitorTool, { resourceType: 'server', resourceId: 0 }],
      ['bindings:reset_key', updateAlertRuleBindingsTool, { items: [], reset: true }],
      ['bindings:too_many_items', updateAlertRuleBindingsTool, { items: Array.from({ length: 101 }, (_, i) => ({ ...sampleBinding, ruleId: i + 1 })) }],
    ];
    for (const [label, tool, args] of invalidCases) {
      const { decision } = await executeToolWithPolicy(adminActor, tool, args, undefined, { consume: async () => false }, { record: async () => {} }, undefined, { approvalRequester: { submit } });
      expect(decision.allow, label).toBe(false);
      expect(decision.reasonCode, label).toBe('RESOURCE_INVALID');
    }
    expect(submit).not.toHaveBeenCalled();
  });

  describe('slide_list_unclaimed_monitors', () => {
    it('returns paginated unclaimed items + counts while stripping any unexpected params field', async () => {
      mocks.listUnclaimed.mockResolvedValue([
        mkUnclaimed({ candidates: [{ id: 8, name: 'orders', host: '10.0.0.10', port: 3306 }], params: [{ field: 'password', paramValue: 'must-not-leak' }] }),
        mkUnclaimed({ monitorId: 102, app: 'linux', resourceKind: 'server', name: 'web-01', instance: '10.0.0.20:22', status: 0, hasSlideOwner: true }),
      ]);
      mocks.getUnclaimedCounts.mockResolvedValue({ instance: { total: 1, paused: 0 }, server: { total: 1, paused: 1 } });

      const res = await listUnclaimedMonitorsTool.handler({ include_paused: true, limit: 1, offset: 0 }, { actor: adminActor });
      expect(res).toMatchObject({ success: true, data: { total: 2, limit: 1, offset: 0, hasMore: true, includePaused: true, counts: { instance: { total: 1, paused: 0 }, server: { total: 1, paused: 1 } } } });
      expect((res.data as any).items).toHaveLength(1);
      expect(JSON.stringify(res)).not.toContain('must-not-leak');
      expect((res.data as any).items[0]).not.toHaveProperty('params');
    });

    it('maps InventoryActionError cleanly without leaking internals', async () => {
      mocks.listUnclaimed.mockRejectedValue(new InventoryActionError(409, 'HERTZBEAT_NOT_ENABLED'));
      mocks.getUnclaimedCounts.mockRejectedValue(new InventoryActionError(409, 'HERTZBEAT_NOT_ENABLED'));
      expect(await listUnclaimedMonitorsTool.handler({}, { actor: adminActor })).toMatchObject({ success: false, errorCode: 'HERTZBEAT_NOT_ENABLED' });
    });

    it('filters by resource_kind and rejects invalid pagination parameters', async () => {
      mocks.listUnclaimed.mockResolvedValue([mkUnclaimed(), mkUnclaimed({ monitorId: 102, app: 'linux', resourceKind: 'server', name: 'web-01', instance: '10.0.0.20:22' })]);
      mocks.getUnclaimedCounts.mockResolvedValue({ instance: { total: 1, paused: 0 }, server: { total: 1, paused: 0 } });

      const filtered = await listUnclaimedMonitorsTool.handler({ resource_kind: 'server' }, { actor: adminActor });
      expect(filtered).toMatchObject({ success: true, data: { total: 1, hasMore: false } });
      expect((filtered.data as any).items[0].monitorId).toBe(102);

      for (const bad of [{ limit: 101 }, { offset: -1 }, { resource_kind: 'unknown' }]) {
        expect(await listUnclaimedMonitorsTool.handler(bad, { actor: adminActor })).toMatchObject({ success: false, errorCode: 'INVALID_ARGUMENTS' });
      }
    });

    it('fails closed instead of masking unauthorized resource_kind as total=0 and aligns counts to listable kinds', async () => {
      expect(await listUnclaimedMonitorsTool.handler({ resource_kind: 'instance' }, { actor: serverOperator })).toMatchObject({ success: false, errorCode: 'FORBIDDEN' });
      expect(decideToolPolicy(serverOperator, listUnclaimedMonitorsTool, { resource_kind: 'instance' })).toMatchObject({ allow: false, reasonCode: 'MISSING_PERMISSION' });
      expect(mocks.listUnclaimed).not.toHaveBeenCalled();

      const manageOnlyActor: ActorContext = { ...viewerActor, permissions: ['instance:manage'] };
      expect(await listUnclaimedMonitorsTool.handler({}, { actor: manageOnlyActor })).toMatchObject({ success: false, errorCode: 'FORBIDDEN' });
      expect(decideToolPolicy(manageOnlyActor, listUnclaimedMonitorsTool, {})).toMatchObject({ allow: false, reasonCode: 'MISSING_PERMISSION' });

      const partialActor: ActorContext = { ...viewerActor, permissions: ['instance:manage', 'servers:manage'] };
      mocks.listUnclaimed.mockResolvedValueOnce([mkUnclaimed({ monitorId: 201, app: 'linux', resourceKind: 'server', name: 'srv-1', instance: '10.0.0.21:22' })]);
      mocks.getUnclaimedCounts.mockResolvedValueOnce({ instance: { total: 4, paused: 0 }, server: { total: 1, paused: 0 } });
      const partialRes = await listUnclaimedMonitorsTool.handler({}, { actor: partialActor });
      expect(partialRes).toMatchObject({ success: true, data: { total: 1, counts: { server: { total: 1, paused: 0 } } } });
      expect((partialRes.data as any).counts).not.toHaveProperty('instance');
    });

    it('strips 5xx error.extra and sanitizes raw SQL messages in InventoryActionError', async () => {
      mocks.listUnclaimed.mockRejectedValueOnce(new InventoryActionError(503, 'HERTZBEAT_UPSTREAM_UNAVAILABLE', { upstreamDetail: 'internal-host-stack-trace', statusCode: 200 }));
      mocks.getUnclaimedCounts.mockRejectedValueOnce(new InventoryActionError(503, 'HERTZBEAT_UPSTREAM_UNAVAILABLE'));
      const res503 = await listUnclaimedMonitorsTool.handler({}, { actor: adminActor });
      expect(res503).toMatchObject({ success: false, errorCode: 'HERTZBEAT_UPSTREAM_UNAVAILABLE', details: { statusCode: 503 } });
      expect(JSON.stringify(res503)).not.toContain('internal-host-stack-trace');

      mocks.adoptMonitor.mockRejectedValueOnce(new InventoryActionError(409, "Duplicate entry 'orders' for key 'uk_name'"));
      const res409 = await adoptMonitorTool.handler({ monitorId: 101, mode: 'create', resourceKind: 'instance' }, { actor: adminActor });
      expect(res409).toMatchObject({ success: false, errorCode: 'RESOURCE_CREATE_CONFLICT' });
      expect(JSON.stringify(res409)).not.toContain('Duplicate entry');
    });
  });

  describe('slide_adopt_monitor', () => {
    it('enforces ALLOWED_ADOPT_KEYS whitelist and delegates valid adopt to managedInventoryService', async () => {
      for (const [args, errorCode] of [
        [{ monitorId: 101, mode: 'create', resourceKind: 'server', extraKey: 'nope' }, 'HERTZBEAT_ADOPT_INVALID'],
        [{ monitorId: 101, mode: 'invalid', resourceKind: 'server' }, 'ADOPT_MODE_INVALID'],
        [{ monitorId: 101, mode: 'create', resourceKind: 'invalid' }, 'RESOURCE_KIND_INVALID'],
        [{ monitorId: 101, mode: 'link', resourceKind: 'server' }, 'RESOURCE_ID_INVALID'],
      ] as const) {
        expect(await adoptMonitorTool.handler(args, { actor: adminActor })).toMatchObject({ success: false, errorCode });
      }
      expect(mocks.adoptMonitor).not.toHaveBeenCalled();

      mocks.adoptMonitor.mockResolvedValue({ resourceKind: 'server', resourceId: 44, monitorId: 101, app: 'linux' });
      expect(await adoptMonitorTool.handler({ monitorId: 101, mode: 'create', resourceKind: 'server', label: 'web-01', approvalId: 'apr-1' }, { actor: adminActor })).toMatchObject({
        success: true, data: { resourceKind: 'server', resourceId: 44, monitorId: 101, app: 'linux', mode: 'create' }, artifacts: { monitorId: 101, serverId: 44 },
      });
      expect(mocks.adoptMonitor).toHaveBeenCalledWith(adminActor, { monitorId: 101, mode: 'create', resourceKind: 'server', label: 'web-01' }, 'agent-tool');
    });

    it('blocks cross-kind adopt attempts in policy before approval submission', () => {
      expect(decideToolPolicy(serverOperator, adoptMonitorTool, { monitorId: 101, mode: 'create', resourceKind: 'instance' })).toMatchObject({ allow: false, reasonCode: 'MISSING_PERMISSION' });
      const roDba = createTestActor({ userId: 13, username: 'dba', roles: ['dba'], permissions: ['instance:manage'], instanceScopes: { 5: 'read-only' }, requestId: 'r' });
      expect(decideToolPolicy(roDba, adoptMonitorTool, { monitorId: 101, mode: 'link', resourceKind: 'instance', resourceId: 5 })).toMatchObject({ allow: false, reasonCode: 'INSTANCE_SCOPE_LEVEL_DENIED' });
    });

    it('enforces agentSecurityPolicyService.resourceScope on link-mode adopt across all 3 resource kinds and rejects instance context mismatch', async () => {
      vi.spyOn(agentSecurityPolicyService, 'get').mockReturnValue({
        agentId: 'default', version: 1, toolAllowlist: null, skillAllowlist: null, allowedEffects: ['read', 'write', 'execute'],
        resourceScope: { instanceIds: [1], serverIds: [2], networkDeviceIds: [3] }, updatedAt: new Date().toISOString(), updatedBy: 1,
      });
      for (const args of [
        { monitorId: 500, mode: 'link', resourceKind: 'instance', resourceId: 99 },
        { monitorId: 501, mode: 'link', resourceKind: 'server', resourceId: 88 },
        { monitorId: 502, mode: 'link', resourceKind: 'network-device', resourceId: 77 },
      ]) {
        const { decision } = await executeToolWithPolicy(adminActor, adoptMonitorTool, args, undefined, { consume: async () => true }, { record: async () => {} }, 'default');
        expect(decision).toMatchObject({ allow: false, reasonCode: 'AGENT_RESOURCE_DENIED' });
      }
      expect(await adoptMonitorTool.handler({ monitorId: 500, mode: 'link', resourceKind: 'instance', resourceId: 99 }, { actor: adminActor, instanceId: 1 })).toMatchObject({ success: false, errorCode: 'RESOURCE_MISMATCH' });
    });
  });

  describe('slide_delete_unclaimed_monitor', () => {
    it('enforces mandatory approval even when global approvalEnabled=false', async () => {
      const submit = vi.fn().mockResolvedValue({ id: 'apr-hb-del-1', expiresAt: new Date(Date.now() + 60_000) });
      const { decision, result } = await executeToolWithPolicy(adminActor, deleteUnclaimedMonitorTool, { monitorId: 301 }, async () => ({ type: 'none' }), { consume: async () => false }, { record: async () => {} }, undefined, { approvalRequester: { submit } });
      expect(decision).toMatchObject({ allow: false, reasonCode: 'APPROVAL_REQUIRED', riskLevel: 'high', approvalScope: 'once' });
      expect(result).toMatchObject({ success: false, errorCode: 'APPROVAL_REQUIRED', data: { approvalId: 'apr-hb-del-1', riskLevel: 'high', approvalScope: 'once' } });
      expect(submit).toHaveBeenCalledWith(adminActor, deleteUnclaimedMonitorTool, { monitorId: 301 }, { type: 'none' }, expect.objectContaining({ scope: 'once', riskLevel: 'high' }));
    });

    it('reuses deleteUnclaimedMonitor guards (already bound, alert rule bound, 9-app whitelist) and succeeds on orphan', async () => {
      for (const code of ['MONITOR_ALREADY_BOUND', 'HERTZBEAT_ALERT_RULE_BOUND', 'HERTZBEAT_APP_NOT_DELETABLE'] as const) {
        mocks.deleteUnclaimedMonitor.mockRejectedValueOnce(new InventoryActionError(409, code));
        expect(await deleteUnclaimedMonitorTool.handler({ monitorId: 301 }, { actor: adminActor })).toMatchObject({ success: false, errorCode: code });
      }
      mocks.deleteUnclaimedMonitor.mockResolvedValueOnce({ deleted: true, monitorId: 301, app: 'mysql', resourceKind: 'instance' });
      expect(await deleteUnclaimedMonitorTool.handler({ monitorId: 301 }, { actor: adminActor })).toMatchObject({ success: true, data: { deleted: true, monitorId: 301, app: 'mysql', resourceKind: 'instance' }, artifacts: { monitorId: 301 } });
      expect(mocks.deleteUnclaimedMonitor).toHaveBeenLastCalledWith(adminActor, 301, 'agent-tool');
    });
  });

  describe('slide_sync_monitor & slide_rebuild_monitor', () => {
    it('maps network_device -> network-device and calls syncResource / rebuildResource', async () => {
      mocks.syncResource.mockResolvedValue({ synced: true, syncStatus: 'synced', monitorId: 501, taskStatus: 'up' });
      expect(await syncMonitorTool.handler({ resourceType: 'network_device', resourceId: 18 }, { actor: adminActor })).toMatchObject({
        success: true, data: { resourceType: 'network_device', resourceId: 18, synced: true, syncStatus: 'synced', monitorId: 501, taskStatus: 'up' },
      });
      expect(mocks.syncResource).toHaveBeenCalledWith(adminActor, 'network-device', 18);

      mocks.rebuildResource.mockRejectedValueOnce(new InventoryActionError(409, 'REBUILD_REQUIRES_REMOTE_MISSING'));
      expect(await rebuildMonitorTool.handler({ resourceType: 'instance', resourceId: 9 }, { actor: adminActor, instanceId: 9 })).toMatchObject({ success: false, errorCode: 'REBUILD_REQUIRES_REMOTE_MISSING' });

      mocks.rebuildResource.mockResolvedValueOnce({ synced: true, syncStatus: 'synced', monitorId: 502 });
      expect(await rebuildMonitorTool.handler({ resourceType: 'instance', resourceId: 9 }, { actor: adminActor, instanceId: 9 })).toMatchObject({ success: true, data: { resourceType: 'instance', resourceId: 9, synced: true, syncStatus: 'synced', monitorId: 502 } });
      expect(mocks.rebuildResource).toHaveBeenLastCalledWith(adminActor, 'instance', 9);

      expect(await syncMonitorTool.handler({ resourceType: 'instance', resourceId: 9 }, { actor: adminActor, instanceId: 10 })).toMatchObject({ success: false, errorCode: 'RESOURCE_MISMATCH' });

      mocks.rebuildResource.mockResolvedValueOnce({ synced: false, syncStatus: 'sync_failed', warning: 'HERTZBEAT_UPSTREAM_TIMEOUT' });
      expect(await rebuildMonitorTool.handler({ resourceType: 'server', resourceId: 3 }, { actor: adminActor })).toMatchObject({ success: false, errorCode: 'HERTZBEAT_UPSTREAM_TIMEOUT' });

      mocks.syncResource.mockResolvedValueOnce({ synced: false, syncStatus: 'remote_missing', monitorId: 501, warning: 'MONITOR_NOT_FOUND' });
      const remoteMissing = await syncMonitorTool.handler({ resourceType: 'server', resourceId: 3 }, { actor: adminActor });
      expect(remoteMissing).toMatchObject({ success: false, status: 'warning', errorCode: 'MONITOR_NOT_FOUND' });
      expect(remoteMissing.summary).not.toContain('✅');
      expect(remoteMissing.next_actions?.[0]).toContain('slide_rebuild_monitor');

      mocks.syncResource.mockResolvedValueOnce({ synced: false, syncStatus: 'sync_failed', monitorId: 501, warning: 'HERTZBEAT_AUTH_FAILED', taskStatus: 'unknown' });
      const authFailed = await syncMonitorTool.handler({ resourceType: 'server', resourceId: 3 }, { actor: adminActor });
      expect(authFailed).toMatchObject({ success: false, status: 'error', errorCode: 'HERTZBEAT_AUTH_FAILED' });
      expect(authFailed.summary).not.toContain('✅');
    });

    it('fails closed in decideToolPolicy when resolvedResource.type is none for sync/rebuild', () => {
      expect(decideToolPolicy(adminActor, syncMonitorTool, { resourceType: 'server', resourceId: 3 }, { type: 'none' })).toMatchObject({ allow: false, reasonCode: 'RESOURCE_INVALID' });
    });

    it('rejects cross-resource permission mismatch and read-only instance scope in policy before approval', () => {
      expect(decideToolPolicy(serverOperator, syncMonitorTool, { resourceType: 'instance', resourceId: 9 })).toMatchObject({ allow: false, reasonCode: 'MISSING_PERMISSION' });
      const roDba = createTestActor({ userId: 14, username: 'dba-ro', roles: ['dba'], permissions: ['instance:update'], instanceScopes: { 9: 'read-only' }, requestId: 'r-ro' });
      expect(decideToolPolicy(roDba, syncMonitorTool, { resourceType: 'instance', resourceId: 9 })).toMatchObject({ allow: false, reasonCode: 'INSTANCE_SCOPE_LEVEL_DENIED' });
      expect(decideToolPolicy(roDba, rebuildMonitorTool, { resourceType: 'instance', resourceId: 9 })).toMatchObject({ allow: false, reasonCode: 'INSTANCE_SCOPE_LEVEL_DENIED' });
    });
  });

  describe('slide_get_hertzbeat_config & alert rule bindings tools', () => {
    it('projects only redacted public config fields and strips any secret fields', async () => {
      mocks.getPublicConfig.mockResolvedValue({
        enabled: true, sourceId: 'default', apiOrigin: 'http://hertzbeat.internal:1157', uiOrigin: 'http://hertzbeat.internal:1157',
        authMode: 'password', username: 'admin', hasPassword: true, hasToken: false, passwordUnusable: false, tokenUnusable: false,
        allowedMonitorHosts: ['db.internal'], hasHistoricalEvents: true, passwordEncrypted: 'must-not-leak',
      });
      const res = await getHertzBeatConfigTool.handler({}, { actor: adminActor });
      expect(res).toMatchObject({ success: true, data: { enabled: true, sourceId: 'default', authMode: 'password', hasPassword: true, hasToken: false } });
      expect(JSON.stringify(res)).not.toContain('must-not-leak');
      expect(res.data as any).not.toHaveProperty('passwordEncrypted');

      mocks.getPublicConfig.mockRejectedValueOnce(new HertzBeatConfigError('HERTZBEAT_CONFIG_UNAVAILABLE', 503));
      expect(await getHertzBeatConfigTool.handler({}, { actor: adminActor })).toMatchObject({ success: false, errorCode: 'HERTZBEAT_CONFIG_UNAVAILABLE' });
    });

    it('reads alert rule bindings with filter & pagination and audits updates', async () => {
      mocks.getPublicBindings.mockResolvedValue({ items: [sampleBinding, { ruleId: 11, monitorId: 201, metricId: 'linux.cpu', verifiedFromMs: 1700000000000 }], source: 'db', hasDbOverride: true });
      expect(await getAlertRuleBindingsTool.handler({ monitor_id: 200, limit: 10, offset: 0 }, { actor: adminActor })).toMatchObject({
        success: true, data: { total: 1, totalAll: 2, hasMore: false, source: 'db', items: [sampleBinding] },
      });

      mocks.saveBindings.mockResolvedValueOnce({ bindings: { items: [sampleBinding], source: 'db', hasDbOverride: true }, changed: true, count: 1 });
      expect(await updateAlertRuleBindingsTool.handler({ items: [sampleBinding] }, { actor: adminActor })).toMatchObject({ success: true, data: { changed: true, count: 1 } });
      expect(mocks.saveBindings).toHaveBeenCalledWith({ items: [sampleBinding] }, 7);
      expect(mocks.logConfigChange).toHaveBeenCalledWith(expect.objectContaining({ userId: '7', username: 'ops-admin', configKey: ALERT_RULE_BINDINGS_CONFIG_KEY, newValue: { count: 1 }, clientIp: 'agent-tool' }));

      mocks.saveBindings.mockRejectedValueOnce(new AlertRuleBindingsError('HERTZBEAT_ALERT_RULE_METRIC_INVALID', 400));
      expect(await updateAlertRuleBindingsTool.handler({ items: [{ ...sampleBinding, metricId: 'bad.metric' }] }, { actor: adminActor })).toMatchObject({ success: false, errorCode: 'HERTZBEAT_ALERT_RULE_METRIC_INVALID' });
      expect(mocks.logConfigChange).toHaveBeenLastCalledWith(expect.objectContaining({ configKey: ALERT_RULE_BINDINGS_CONFIG_KEY, result: 'failure', errorMessage: 'HERTZBEAT_ALERT_RULE_METRIC_INVALID' }));

      mocks.saveBindings.mockClear();
      for (const bad of [{ items: [], reset: true }, { items: [{ ...sampleBinding, extra: 1 }] }, { items: Array.from({ length: 101 }, (_, i) => ({ ...sampleBinding, ruleId: i + 1 })) }]) {
        expect(await updateAlertRuleBindingsTool.handler(bad, { actor: adminActor })).toMatchObject({ success: false, errorCode: 'HERTZBEAT_ALERT_RULE_BINDINGS_INVALID' });
      }
      expect(mocks.saveBindings).not.toHaveBeenCalled();

      mocks.logConfigChange.mockClear();
      mocks.saveBindings.mockResolvedValueOnce({ bindings: { items: [], source: 'db', hasDbOverride: true }, changed: false, count: 0 });
      expect(await updateAlertRuleBindingsTool.handler({ items: [] }, { actor: adminActor })).toMatchObject({ success: true, data: { changed: false, count: 0 } });
      expect(mocks.logConfigChange).not.toHaveBeenCalled();
    });
  });

  describe('slide_check_hertzbeat_health & slide_reconcile_hertzbeat_inventory', () => {
    it('returns live health diagnostics and enforces zero-credential + human-unbounded guard', async () => {
      mocks.checkHertzBeatHealth.mockResolvedValueOnce({
        enabled: true, sourceId: 'hb-main', apiOrigin: 'http://hb.internal:1157', authMode: 'password', configStatus: 'ready',
        apiReachable: true, authOk: true, warehouseAvailable: true, overallStatus: 'healthy',
        summaryByApp: [{ app: 'mysql', category: 'db', total: 2, available: 2, unavailable: 0, unManaged: 0 }],
        totals: { total: 2, available: 2, unavailable: 0, unManaged: 0 },
        eventSync: { upstreamStatus: 'fresh', scanStatus: 'complete', lastSuccessAt: null, lastCompleteAt: null },
        issues: [], checkedAt: '2026-12-24T12:00:00.000Z',
      });
      const res = await checkHertzBeatHealthTool.handler({}, { actor: adminActor });
      expect(res).toMatchObject({ success: true, status: 'success', details: { overallStatus: 'healthy' } });
      expect(res.summary).toContain('共 2 个监控任务');
      expect(await checkHertzBeatHealthTool.handler({ password: 'bad' }, { actor: adminActor })).toMatchObject({ success: false, errorCode: 'PLAINTEXT_CREDENTIAL_DENIED' });
    });

    it('reconciles Slide vs HertzBeat inventory with permission filtering and drift summary', async () => {
      mocks.reconcileHertzBeatInventory.mockResolvedValueOnce({
        sourceId: 'hb-main', checkedAt: '2026-12-24T12:00:00.000Z', resourceKindFilter: 'instance',
        includePaused: true, onlyDrift: true, inSync: false,
        counts: { slideTotal: 3, hertzbeatTotal: 3, matchedHealthy: 1, matchedUnhealthy: 1, slideOnly: 1, hertzbeatOnly: 1, skippedPausedUnclaimed: 0 },
        matchedHealthy: [], matchedUnhealthy: [{ resourceKind: 'instance', resourceId: 2, monitorId: 202 }],
        slideOnly: [{ resourceKind: 'instance', resourceId: 3, reason: 'UNBOUND' }], hertzbeatOnly: [{ monitorId: 203, app: 'mysql', resourceKind: 'instance' }],
        truncated: { matchedHealthy: false, matchedUnhealthy: false, slideOnly: false, hertzbeatOnly: false },
        nextActions: ['发现 1 个未认领的 HertzBeat 监控任务'],
      });
      const res = await reconcileHertzBeatInventoryTool.handler({ resource_kind: 'instance', only_drift: true, limit: 20 }, { actor: adminActor });
      expect(res).toMatchObject({ success: true, status: 'warning', details: { inSync: false } });
      expect(mocks.reconcileHertzBeatInventory).toHaveBeenCalledWith(adminActor, { resourceKind: 'instance', includePaused: true, onlyDrift: true, limit: 20 });
      expect(await reconcileHertzBeatInventoryTool.handler({ resource_kind: 'invalid' }, { actor: adminActor })).toMatchObject({ success: false, errorCode: 'INVALID_ARGUMENTS' });
      expect(await reconcileHertzBeatInventoryTool.handler({ credential_ref: 'ref-1' }, { actor: adminActor })).toMatchObject({ success: false, errorCode: 'PLAINTEXT_CREDENTIAL_DENIED' });
    });
  });
});
