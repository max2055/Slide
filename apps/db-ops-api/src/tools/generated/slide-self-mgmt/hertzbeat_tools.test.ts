import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../../../auth/actor-context.js';
import {
  ALERT_RULE_BINDINGS_CONFIG_KEY,
  AlertRuleBindingsError,
} from '../../../monitoring/hertzbeat/alert-rule-bindings-service.js';
import { HertzBeatConfigError } from '../../../monitoring/hertzbeat/config-service.js';
import { InventoryActionError } from '../../../monitoring/hertzbeat/inventory-service.js';

const mocks = vi.hoisted(() => ({
  listUnclaimed: vi.fn(),
  getUnclaimedCounts: vi.fn(),
  adoptMonitor: vi.fn(),
  deleteUnclaimedMonitor: vi.fn(),
  syncResource: vi.fn(),
  rebuildResource: vi.fn(),
  getPublicConfig: vi.fn(),
  getPublicBindings: vi.fn(),
  saveBindings: vi.fn(),
  logConfigChange: vi.fn(),
  approvalEnabled: { current: false },
}));

vi.mock('../../../monitoring/hertzbeat/inventory-service.js', async () => {
  const actual = await vi.importActual<typeof import('../../../monitoring/hertzbeat/inventory-service.js')>(
    '../../../monitoring/hertzbeat/inventory-service.js',
  );
  return {
    ...actual,
    managedInventoryService: {
      listUnclaimed: mocks.listUnclaimed,
      getUnclaimedCounts: mocks.getUnclaimedCounts,
      adoptMonitor: mocks.adoptMonitor,
      deleteUnclaimedMonitor: mocks.deleteUnclaimedMonitor,
      syncResource: mocks.syncResource,
      rebuildResource: mocks.rebuildResource,
    },
  };
});

vi.mock('../../../monitoring/hertzbeat/config-service.js', async () => {
  const actual = await vi.importActual<typeof import('../../../monitoring/hertzbeat/config-service.js')>(
    '../../../monitoring/hertzbeat/config-service.js',
  );
  return {
    ...actual,
    hertzBeatConfigService: Object.assign(
      Object.create(Object.getPrototypeOf(actual.hertzBeatConfigService)),
      actual.hertzBeatConfigService,
      { getPublic: mocks.getPublicConfig },
    ),
  };
});

vi.mock('../../../monitoring/hertzbeat/alert-rule-bindings-service.js', async () => {
  const actual = await vi.importActual<typeof import('../../../monitoring/hertzbeat/alert-rule-bindings-service.js')>(
    '../../../monitoring/hertzbeat/alert-rule-bindings-service.js',
  );
  return {
    ...actual,
    alertRuleBindingsService: Object.assign(
      Object.create(Object.getPrototypeOf(actual.alertRuleBindingsService)),
      actual.alertRuleBindingsService,
      {
        getPublic: mocks.getPublicBindings,
        save: mocks.saveBindings,
      },
    ),
  };
});

vi.mock('../../../audit/audit-log.js', () => ({
  auditLogManager: {
    logConfigChange: mocks.logConfigChange,
  },
}));

vi.mock('../../../security/agent-execution-config-service.js', () => ({
  agentExecutionConfigService: {
    get: async () => ({ approvalEnabled: mocks.approvalEnabled.current }),
  },
}));

import {
  adoptMonitorTool,
  deleteUnclaimedMonitorTool,
  getAlertRuleBindingsTool,
  getHertzBeatConfigTool,
  hertzbeatTools,
  listUnclaimedMonitorsTool,
  rebuildMonitorTool,
  syncMonitorTool,
  updateAlertRuleBindingsTool,
} from './hertzbeat_tools.js';
import { canActorDiscoverTool, decideToolPolicy, executeToolWithPolicy } from '../../policy.js';
import { createCronToolRegistry } from '../../../adapter/get-agent-engine.js';
import { agentSecurityPolicyService } from '../../../security/agent-security-policy-service.js';

const adminActor: ActorContext = {
  userId: 7,
  username: 'ops-admin',
  roles: ['admin'],
  permissions: ['*'],
  instanceScopes: {},
  sessionVersion: 1,
  requestId: 'req-hb-tools',
};

const serverOperator: ActorContext = {
  userId: 11,
  username: 'srv-ops',
  roles: ['operator'],
  permissions: ['servers:manage'],
  instanceScopes: {},
  sessionVersion: 1,
  requestId: 'req-srv-ops',
};

const viewerActor: ActorContext = {
  userId: 12,
  username: 'viewer',
  roles: ['viewer'],
  permissions: ['instance:view', 'servers:view'],
  instanceScopes: { 5: 'read-only' },
  sessionVersion: 1,
  requestId: 'req-viewer',
};

describe('HertzBeat inventory lifecycle & alert-rule-binding Agent tools', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.approvalEnabled.current = false;
    mocks.logConfigChange.mockResolvedValue(undefined);
  });

  afterEach(() => vi.restoreAllMocks());

  it('blocks service actors, resourceBoundary sessions, and credential parameters across all 8 tools', async () => {
    const serviceActor: ActorContext = { ...adminActor, principalKind: 'service' };
    const boundedActor: ActorContext = {
      ...adminActor,
      resourceBoundary: { instanceIds: [1], serverIds: [2], networkDeviceIds: [3] },
    };

    for (const tool of hertzbeatTools) {
      expect(
        await tool.handler({ credential_ref: 'ref-not-allowed' }, { actor: adminActor }),
        `${tool.name}:credential_ref`,
      ).toMatchObject({ success: false, errorCode: 'PLAINTEXT_CREDENTIAL_DENIED' });

      expect(
        await tool.handler({ password: 'secret' }, { actor: adminActor }),
        `${tool.name}:password`,
      ).toMatchObject({ success: false, errorCode: 'PLAINTEXT_CREDENTIAL_DENIED' });

      expect(
        await tool.handler({}, { actor: serviceActor }),
        `${tool.name}:service`,
      ).toMatchObject({ success: false, errorCode: 'SERVICE_ACTOR_DENIED' });

      expect(
        await tool.handler({}, { actor: boundedActor }),
        `${tool.name}:resourceBoundary`,
      ).toMatchObject({ success: false, errorCode: 'RESOURCE_BOUNDARY_DENIED' });
    }
  });

  it('excludes all 8 HertzBeat tools from Cron and enforces actor discovery permissions', async () => {
    const cronRegistry = await createCronToolRegistry({
      actor: adminActor,
      refreshActor: async () => adminActor,
    });
    for (const tool of hertzbeatTools) {
      expect(cronRegistry.toolNames).not.toContain(tool.name);
    }

    // Viewer with no manage/config permissions discovers none of the 8 tools.
    for (const tool of hertzbeatTools) {
      expect(canActorDiscoverTool(viewerActor, tool), `viewer:${tool.name}`).toBe(false);
    }

    // Server operator discovers the 5 inventory tools but not config/alert-rule tools.
    expect(canActorDiscoverTool(serverOperator, listUnclaimedMonitorsTool)).toBe(true);
    expect(canActorDiscoverTool(serverOperator, adoptMonitorTool)).toBe(true);
    expect(canActorDiscoverTool(serverOperator, deleteUnclaimedMonitorTool)).toBe(true);
    expect(canActorDiscoverTool(serverOperator, syncMonitorTool)).toBe(true);
    expect(canActorDiscoverTool(serverOperator, rebuildMonitorTool)).toBe(true);
    expect(canActorDiscoverTool(serverOperator, getHertzBeatConfigTool)).toBe(false);
    expect(canActorDiscoverTool(serverOperator, getAlertRuleBindingsTool)).toBe(false);
    expect(canActorDiscoverTool(serverOperator, updateAlertRuleBindingsTool)).toBe(false);

    // Actor with only instance:manage (without instance:update) does NOT discover sync/rebuild.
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
      ['bindings:too_many_items', updateAlertRuleBindingsTool, {
        items: Array.from({ length: 101 }, (_, i) => ({
          ruleId: i + 1, monitorId: 200, metricId: 'mysql.connections', verifiedFromMs: 1700000000000,
        })),
      }],
    ];

    for (const [label, tool, args] of invalidCases) {
      const { decision } = await executeToolWithPolicy(
        adminActor,
        tool,
        args,
        undefined,
        { consume: async () => false },
        { record: async () => {} },
        undefined,
        { approvalRequester: { submit } },
      );
      expect(decision.allow, label).toBe(false);
      expect(decision.reasonCode, label).toBe('RESOURCE_INVALID');
    }
    expect(submit).not.toHaveBeenCalled();
  });

  describe('slide_list_unclaimed_monitors', () => {
    it('returns paginated unclaimed items + counts while stripping any unexpected params field', async () => {
      mocks.listUnclaimed.mockResolvedValue([
        {
          monitorId: 101,
          app: 'mysql',
          resourceKind: 'instance',
          name: 'orders-mysql',
          instance: '10.0.0.10:3306',
          status: 1,
          intervals: 60,
          hasSlideOwner: false,
          candidates: [{ id: 8, name: 'orders', host: '10.0.0.10', port: 3306 }],
          params: [{ field: 'password', paramValue: 'must-not-leak' }],
        },
        {
          monitorId: 102,
          app: 'linux',
          resourceKind: 'server',
          name: 'web-01',
          instance: '10.0.0.20:22',
          status: 0,
          intervals: 60,
          hasSlideOwner: true,
          candidates: [],
        },
      ]);
      mocks.getUnclaimedCounts.mockResolvedValue({
        instance: { total: 1, paused: 0 },
        server: { total: 1, paused: 1 },
      });

      const res = await listUnclaimedMonitorsTool.handler(
        { include_paused: true, limit: 1, offset: 0 },
        { actor: adminActor },
      );

      expect(res).toMatchObject({
        success: true,
        data: {
          total: 2,
          limit: 1,
          offset: 0,
          hasMore: true,
          includePaused: true,
          counts: { instance: { total: 1, paused: 0 }, server: { total: 1, paused: 1 } },
        },
      });
      expect((res.data as any).items).toHaveLength(1);
      expect(JSON.stringify(res)).not.toContain('must-not-leak');
      expect((res.data as any).items[0]).not.toHaveProperty('params');
    });

    it('maps InventoryActionError cleanly without leaking internals', async () => {
      mocks.listUnclaimed.mockRejectedValue(new InventoryActionError(409, 'HERTZBEAT_NOT_ENABLED'));
      mocks.getUnclaimedCounts.mockRejectedValue(new InventoryActionError(409, 'HERTZBEAT_NOT_ENABLED'));

      const res = await listUnclaimedMonitorsTool.handler({}, { actor: adminActor });
      expect(res).toMatchObject({ success: false, errorCode: 'HERTZBEAT_NOT_ENABLED' });
    });

    it('filters by resource_kind and rejects invalid pagination parameters', async () => {
      mocks.listUnclaimed.mockResolvedValue([
        {
          monitorId: 101,
          app: 'mysql',
          resourceKind: 'instance',
          name: 'orders-mysql',
          instance: '10.0.0.10:3306',
          status: 1,
          intervals: 60,
          hasSlideOwner: false,
          candidates: [],
        },
        {
          monitorId: 102,
          app: 'linux',
          resourceKind: 'server',
          name: 'web-01',
          instance: '10.0.0.20:22',
          status: 1,
          intervals: 60,
          hasSlideOwner: false,
          candidates: [],
        },
      ]);
      mocks.getUnclaimedCounts.mockResolvedValue({ instance: { total: 1, paused: 0 }, server: { total: 1, paused: 0 } });

      const filtered = await listUnclaimedMonitorsTool.handler(
        { resource_kind: 'server' },
        { actor: adminActor },
      );
      expect(filtered).toMatchObject({ success: true, data: { total: 1, hasMore: false } });
      expect((filtered.data as any).items[0].monitorId).toBe(102);

      expect(await listUnclaimedMonitorsTool.handler({ limit: 101 }, { actor: adminActor }))
        .toMatchObject({ success: false, errorCode: 'INVALID_ARGUMENTS' });
      expect(await listUnclaimedMonitorsTool.handler({ offset: -1 }, { actor: adminActor }))
        .toMatchObject({ success: false, errorCode: 'INVALID_ARGUMENTS' });
      expect(await listUnclaimedMonitorsTool.handler({ resource_kind: 'unknown' }, { actor: adminActor }))
        .toMatchObject({ success: false, errorCode: 'INVALID_ARGUMENTS' });
    });

    it('fails closed instead of masking unauthorized resource_kind as total=0 and aligns counts to listable kinds', async () => {
      // Server operator asking for instance kind fails closed (FORBIDDEN / MISSING_PERMISSION), never total=0
      expect(await listUnclaimedMonitorsTool.handler({ resource_kind: 'instance' }, { actor: serverOperator }))
        .toMatchObject({ success: false, errorCode: 'FORBIDDEN' });
      expect(decideToolPolicy(serverOperator, listUnclaimedMonitorsTool, { resource_kind: 'instance' }))
        .toMatchObject({ allow: false, reasonCode: 'MISSING_PERMISSION' });
      expect(mocks.listUnclaimed).not.toHaveBeenCalled();

      // Actor with only instance:manage (missing instance:create) fails closed cleanly
      const manageOnlyActor: ActorContext = { ...viewerActor, permissions: ['instance:manage'] };
      expect(await listUnclaimedMonitorsTool.handler({}, { actor: manageOnlyActor }))
        .toMatchObject({ success: false, errorCode: 'FORBIDDEN' });
      expect(decideToolPolicy(manageOnlyActor, listUnclaimedMonitorsTool, {}))
        .toMatchObject({ allow: false, reasonCode: 'MISSING_PERMISSION' });

      // Actor with instance:manage + servers:manage (no instance:create): omits instance from counts so counts never contradicts items
      const partialActor: ActorContext = { ...viewerActor, permissions: ['instance:manage', 'servers:manage'] };
      mocks.listUnclaimed.mockResolvedValueOnce([
        {
          monitorId: 201, app: 'linux', resourceKind: 'server', name: 'srv-1',
          instance: '10.0.0.21:22', status: 1, intervals: 60, hasSlideOwner: false, candidates: [],
        },
      ]);
      mocks.getUnclaimedCounts.mockResolvedValueOnce({
        instance: { total: 4, paused: 0 },
        server: { total: 1, paused: 0 },
      });
      const partialRes = await listUnclaimedMonitorsTool.handler({}, { actor: partialActor });
      expect(partialRes).toMatchObject({
        success: true,
        data: { total: 1, counts: { server: { total: 1, paused: 0 } } },
      });
      expect((partialRes.data as any).counts).not.toHaveProperty('instance');
    });

    it('strips 5xx error.extra and sanitizes raw SQL messages in InventoryActionError', async () => {
      mocks.listUnclaimed.mockRejectedValueOnce(new InventoryActionError(503, 'HERTZBEAT_UPSTREAM_UNAVAILABLE', {
        upstreamDetail: 'internal-host-stack-trace',
        statusCode: 200,
      }));
      mocks.getUnclaimedCounts.mockRejectedValueOnce(new InventoryActionError(503, 'HERTZBEAT_UPSTREAM_UNAVAILABLE'));
      const res503 = await listUnclaimedMonitorsTool.handler({}, { actor: adminActor });
      expect(res503).toMatchObject({
        success: false,
        errorCode: 'HERTZBEAT_UPSTREAM_UNAVAILABLE',
        details: { statusCode: 503 },
      });
      expect(JSON.stringify(res503)).not.toContain('internal-host-stack-trace');

      mocks.adoptMonitor.mockRejectedValueOnce(new InventoryActionError(409, "Duplicate entry 'orders' for key 'uk_name'"));
      const res409 = await adoptMonitorTool.handler(
        { monitorId: 101, mode: 'create', resourceKind: 'instance' },
        { actor: adminActor },
      );
      expect(res409).toMatchObject({ success: false, errorCode: 'RESOURCE_CREATE_CONFLICT' });
      expect(JSON.stringify(res409)).not.toContain('Duplicate entry');
    });
  });

  describe('slide_adopt_monitor', () => {
    it('enforces ALLOWED_ADOPT_KEYS whitelist and delegates valid adopt to managedInventoryService', async () => {
      const unknown = await adoptMonitorTool.handler(
        { monitorId: 101, mode: 'create', resourceKind: 'server', extraKey: 'nope' },
        { actor: adminActor },
      );
      expect(unknown).toMatchObject({ success: false, errorCode: 'HERTZBEAT_ADOPT_INVALID' });
      expect(mocks.adoptMonitor).not.toHaveBeenCalled();

      expect(await adoptMonitorTool.handler(
        { monitorId: 101, mode: 'invalid', resourceKind: 'server' },
        { actor: adminActor },
      )).toMatchObject({ success: false, errorCode: 'ADOPT_MODE_INVALID' });

      expect(await adoptMonitorTool.handler(
        { monitorId: 101, mode: 'create', resourceKind: 'invalid' },
        { actor: adminActor },
      )).toMatchObject({ success: false, errorCode: 'RESOURCE_KIND_INVALID' });

      expect(await adoptMonitorTool.handler(
        { monitorId: 101, mode: 'link', resourceKind: 'server' },
        { actor: adminActor },
      )).toMatchObject({ success: false, errorCode: 'RESOURCE_ID_INVALID' });

      mocks.adoptMonitor.mockResolvedValue({
        resourceKind: 'server',
        resourceId: 44,
        monitorId: 101,
        app: 'linux',
      });
      const ok = await adoptMonitorTool.handler(
        { monitorId: 101, mode: 'create', resourceKind: 'server', label: 'web-01', approvalId: 'apr-1' },
        { actor: adminActor },
      );
      expect(ok).toMatchObject({
        success: true,
        data: { resourceKind: 'server', resourceId: 44, monitorId: 101, app: 'linux', mode: 'create' },
        artifacts: { monitorId: 101, serverId: 44 },
      });
      expect(mocks.adoptMonitor).toHaveBeenCalledWith(
        adminActor,
        { monitorId: 101, mode: 'create', resourceKind: 'server', label: 'web-01' },
        'agent-tool',
      );
    });

    it('blocks cross-kind adopt attempts in policy before approval submission', () => {
      const denied = decideToolPolicy(
        serverOperator,
        adoptMonitorTool,
        { monitorId: 101, mode: 'create', resourceKind: 'instance' },
      );
      expect(denied).toMatchObject({ allow: false, reasonCode: 'MISSING_PERMISSION' });

      const linkScopedOut = decideToolPolicy(
        {
          userId: 13,
          username: 'dba',
          roles: ['dba'],
          permissions: ['instance:manage'],
          instanceScopes: { 5: 'read-only' },
          sessionVersion: 1,
          requestId: 'r',
        },
        adoptMonitorTool,
        { monitorId: 101, mode: 'link', resourceKind: 'instance', resourceId: 5 },
      );
      expect(linkScopedOut).toMatchObject({ allow: false, reasonCode: 'INSTANCE_SCOPE_LEVEL_DENIED' });
    });

    it('enforces agentSecurityPolicyService.resourceScope on link-mode adopt across all 3 resource kinds and rejects instance context mismatch', async () => {
      vi.spyOn(agentSecurityPolicyService, 'get').mockReturnValue({
        agentId: 'default',
        version: 1,
        toolAllowlist: null,
        skillAllowlist: null,
        allowedEffects: ['read', 'write', 'execute'],
        resourceScope: { instanceIds: [1], serverIds: [2], networkDeviceIds: [3] },
        updatedAt: new Date().toISOString(),
        updatedBy: 1,
      });

      const outOfScopeCases: Array<Record<string, unknown>> = [
        { monitorId: 500, mode: 'link', resourceKind: 'instance', resourceId: 99 },
        { monitorId: 501, mode: 'link', resourceKind: 'server', resourceId: 88 },
        { monitorId: 502, mode: 'link', resourceKind: 'network-device', resourceId: 77 },
      ];
      for (const args of outOfScopeCases) {
        const { decision } = await executeToolWithPolicy(
          adminActor,
          adoptMonitorTool,
          args,
          undefined,
          { consume: async () => true },
          { record: async () => {} },
          'default',
        );
        expect(decision).toMatchObject({ allow: false, reasonCode: 'AGENT_RESOURCE_DENIED' });
      }

      // Context mismatch check in handler
      expect(await adoptMonitorTool.handler(
        { monitorId: 500, mode: 'link', resourceKind: 'instance', resourceId: 99 },
        { actor: adminActor, instanceId: 1 },
      )).toMatchObject({ success: false, errorCode: 'RESOURCE_MISMATCH' });
    });
  });

  describe('slide_delete_unclaimed_monitor', () => {
    it('enforces mandatory approval even when global approvalEnabled=false', async () => {
      const submit = vi.fn().mockResolvedValue({ id: 'apr-hb-del-1', expiresAt: new Date(Date.now() + 60_000) });
      const { decision, result } = await executeToolWithPolicy(
        adminActor,
        deleteUnclaimedMonitorTool,
        { monitorId: 301 },
        async () => ({ type: 'none' }),
        { consume: async () => false },
        { record: async () => {} },
        undefined,
        { approvalRequester: { submit } },
      );
      expect(decision).toMatchObject({ allow: false, reasonCode: 'APPROVAL_REQUIRED', riskLevel: 'high', approvalScope: 'once' });
      expect(result).toMatchObject({ success: false, errorCode: 'APPROVAL_REQUIRED', data: { approvalId: 'apr-hb-del-1', riskLevel: 'high', approvalScope: 'once' } });
      expect(submit).toHaveBeenCalledWith(
        adminActor,
        deleteUnclaimedMonitorTool,
        { monitorId: 301 },
        { type: 'none' },
        expect.objectContaining({ scope: 'once', riskLevel: 'high' }),
      );
    });

    it('reuses deleteUnclaimedMonitor guards (already bound, alert rule bound, 9-app whitelist) and succeeds on orphan', async () => {
      for (const code of ['MONITOR_ALREADY_BOUND', 'HERTZBEAT_ALERT_RULE_BOUND', 'HERTZBEAT_APP_NOT_DELETABLE'] as const) {
        mocks.deleteUnclaimedMonitor.mockRejectedValueOnce(new InventoryActionError(409, code));
        const res = await deleteUnclaimedMonitorTool.handler({ monitorId: 301 }, { actor: adminActor });
        expect(res).toMatchObject({ success: false, errorCode: code });
      }

      mocks.deleteUnclaimedMonitor.mockResolvedValueOnce({
        deleted: true,
        monitorId: 301,
        app: 'mysql',
        resourceKind: 'instance',
      });
      const ok = await deleteUnclaimedMonitorTool.handler({ monitorId: 301 }, { actor: adminActor });
      expect(ok).toMatchObject({
        success: true,
        data: { deleted: true, monitorId: 301, app: 'mysql', resourceKind: 'instance' },
        artifacts: { monitorId: 301 },
      });
      expect(mocks.deleteUnclaimedMonitor).toHaveBeenLastCalledWith(adminActor, 301, 'agent-tool');
    });
  });

  describe('slide_sync_monitor & slide_rebuild_monitor', () => {
    it('maps network_device -> network-device and calls syncResource / rebuildResource', async () => {
      mocks.syncResource.mockResolvedValue({
        synced: true,
        syncStatus: 'synced',
        monitorId: 501,
        taskStatus: 'up',
      });
      const synced = await syncMonitorTool.handler(
        { resourceType: 'network_device', resourceId: 18 },
        { actor: adminActor },
      );
      expect(synced).toMatchObject({
        success: true,
        data: { resourceType: 'network_device', resourceId: 18, synced: true, syncStatus: 'synced', monitorId: 501, taskStatus: 'up' },
      });
      expect(mocks.syncResource).toHaveBeenCalledWith(adminActor, 'network-device', 18);

      mocks.rebuildResource.mockRejectedValueOnce(new InventoryActionError(409, 'REBUILD_REQUIRES_REMOTE_MISSING'));
      const deniedRebuild = await rebuildMonitorTool.handler(
        { resourceType: 'instance', resourceId: 9 },
        { actor: adminActor, instanceId: 9 },
      );
      expect(deniedRebuild).toMatchObject({ success: false, errorCode: 'REBUILD_REQUIRES_REMOTE_MISSING' });

      mocks.rebuildResource.mockResolvedValueOnce({ synced: true, syncStatus: 'synced', monitorId: 502 });
      const rebuilt = await rebuildMonitorTool.handler(
        { resourceType: 'instance', resourceId: 9 },
        { actor: adminActor, instanceId: 9 },
      );
      expect(rebuilt).toMatchObject({
        success: true,
        data: { resourceType: 'instance', resourceId: 9, synced: true, syncStatus: 'synced', monitorId: 502 },
      });
      expect(mocks.rebuildResource).toHaveBeenLastCalledWith(adminActor, 'instance', 9);

      // Context mismatch protection when instanceId is pinned on execution context
      expect(await syncMonitorTool.handler(
        { resourceType: 'instance', resourceId: 9 },
        { actor: adminActor, instanceId: 10 },
      )).toMatchObject({ success: false, errorCode: 'RESOURCE_MISMATCH' });

      // Rebuild returning synced: false surfaces explicit error instead of fake success
      mocks.rebuildResource.mockResolvedValueOnce({
        synced: false,
        syncStatus: 'sync_failed',
        warning: 'HERTZBEAT_UPSTREAM_TIMEOUT',
      });
      expect(await rebuildMonitorTool.handler(
        { resourceType: 'server', resourceId: 3 },
        { actor: adminActor },
      )).toMatchObject({ success: false, errorCode: 'HERTZBEAT_UPSTREAM_TIMEOUT' });

      // Sync returning remote_missing or upstream failure must never report success=true or ✅
      mocks.syncResource.mockResolvedValueOnce({
        synced: false,
        syncStatus: 'remote_missing',
        monitorId: 501,
        warning: 'MONITOR_NOT_FOUND',
      });
      const remoteMissing = await syncMonitorTool.handler(
        { resourceType: 'server', resourceId: 3 },
        { actor: adminActor },
      );
      expect(remoteMissing).toMatchObject({
        success: false,
        status: 'warning',
        errorCode: 'MONITOR_NOT_FOUND',
      });
      expect(remoteMissing.summary).not.toContain('✅');
      expect(remoteMissing.next_actions?.[0]).toContain('slide_rebuild_monitor');

      mocks.syncResource.mockResolvedValueOnce({
        synced: false,
        syncStatus: 'sync_failed',
        monitorId: 501,
        warning: 'HERTZBEAT_AUTH_FAILED',
        taskStatus: 'unknown',
      });
      const authFailed = await syncMonitorTool.handler(
        { resourceType: 'server', resourceId: 3 },
        { actor: adminActor },
      );
      expect(authFailed).toMatchObject({
        success: false,
        status: 'error',
        errorCode: 'HERTZBEAT_AUTH_FAILED',
      });
      expect(authFailed.summary).not.toContain('✅');
    });

    it('fails closed in decideToolPolicy when resolvedResource.type is none for sync/rebuild', () => {
      expect(decideToolPolicy(
        adminActor,
        syncMonitorTool,
        { resourceType: 'server', resourceId: 3 },
        { type: 'none' },
      )).toMatchObject({ allow: false, reasonCode: 'RESOURCE_INVALID' });
    });

    it('rejects cross-resource permission mismatch and read-only instance scope in policy before approval', () => {
      // Server operator cannot sync an instance.
      expect(decideToolPolicy(
        serverOperator,
        syncMonitorTool,
        { resourceType: 'instance', resourceId: 9 },
      )).toMatchObject({ allow: false, reasonCode: 'MISSING_PERMISSION' });

      // DBA with read-only instance scope cannot sync or rebuild that instance.
      const roDba: ActorContext = {
        userId: 14,
        username: 'dba-ro',
        roles: ['dba'],
        permissions: ['instance:update'],
        instanceScopes: { 9: 'read-only' },
        sessionVersion: 1,
        requestId: 'r-ro',
      };
      expect(decideToolPolicy(roDba, syncMonitorTool, { resourceType: 'instance', resourceId: 9 }))
        .toMatchObject({ allow: false, reasonCode: 'INSTANCE_SCOPE_LEVEL_DENIED' });
      expect(decideToolPolicy(roDba, rebuildMonitorTool, { resourceType: 'instance', resourceId: 9 }))
        .toMatchObject({ allow: false, reasonCode: 'INSTANCE_SCOPE_LEVEL_DENIED' });
    });
  });

  describe('slide_get_hertzbeat_config & alert rule bindings tools', () => {
    it('projects only redacted public config fields and strips any secret fields', async () => {
      mocks.getPublicConfig.mockResolvedValue({
        enabled: true,
        sourceId: 'default',
        apiOrigin: 'http://hertzbeat.internal:1157',
        uiOrigin: 'http://hertzbeat.internal:1157',
        authMode: 'password',
        username: 'admin',
        hasPassword: true,
        hasToken: false,
        passwordUnusable: false,
        tokenUnusable: false,
        allowedMonitorHosts: ['db.internal'],
        hasHistoricalEvents: true,
        passwordEncrypted: 'must-not-leak',
      });

      const res = await getHertzBeatConfigTool.handler({}, { actor: adminActor });
      expect(res).toMatchObject({
        success: true,
        data: {
          enabled: true,
          sourceId: 'default',
          authMode: 'password',
          hasPassword: true,
          hasToken: false,
        },
      });
      expect(JSON.stringify(res)).not.toContain('must-not-leak');
      expect((res.data as any)).not.toHaveProperty('passwordEncrypted');

      mocks.getPublicConfig.mockRejectedValueOnce(new HertzBeatConfigError('HERTZBEAT_CONFIG_UNAVAILABLE', 503));
      expect(await getHertzBeatConfigTool.handler({}, { actor: adminActor }))
        .toMatchObject({ success: false, errorCode: 'HERTZBEAT_CONFIG_UNAVAILABLE' });
    });

    it('reads alert rule bindings with filter & pagination and audits updates', async () => {
      mocks.getPublicBindings.mockResolvedValue({
        items: [
          { ruleId: 10, monitorId: 200, metricId: 'mysql.connections', verifiedFromMs: 1700000000000 },
          { ruleId: 11, monitorId: 201, metricId: 'linux.cpu', verifiedFromMs: 1700000000000 },
        ],
        source: 'db',
        hasDbOverride: true,
      });

      const readRes = await getAlertRuleBindingsTool.handler({ monitor_id: 200, limit: 10, offset: 0 }, { actor: adminActor });
      expect(readRes).toMatchObject({
        success: true,
        data: {
          total: 1,
          totalAll: 2,
          hasMore: false,
          source: 'db',
          items: [{ ruleId: 10, monitorId: 200, metricId: 'mysql.connections', verifiedFromMs: 1700000000000 }],
        },
      });

      mocks.saveBindings.mockResolvedValueOnce({
        bindings: {
          items: [{ ruleId: 10, monitorId: 200, metricId: 'mysql.connections', verifiedFromMs: 1700000000000 }],
          source: 'db',
          hasDbOverride: true,
        },
        changed: true,
        count: 1,
      });

      const saveRes = await updateAlertRuleBindingsTool.handler(
        { items: [{ ruleId: 10, monitorId: 200, metricId: 'mysql.connections', verifiedFromMs: 1700000000000 }] },
        { actor: adminActor },
      );
      expect(saveRes).toMatchObject({ success: true, data: { changed: true, count: 1 } });
      expect(mocks.saveBindings).toHaveBeenCalledWith(
        { items: [{ ruleId: 10, monitorId: 200, metricId: 'mysql.connections', verifiedFromMs: 1700000000000 }] },
        7,
      );
      expect(mocks.logConfigChange).toHaveBeenCalledWith(expect.objectContaining({
        userId: '7',
        username: 'ops-admin',
        configKey: ALERT_RULE_BINDINGS_CONFIG_KEY,
        newValue: { count: 1 },
        clientIp: 'agent-tool',
      }));

      mocks.saveBindings.mockRejectedValueOnce(new AlertRuleBindingsError('HERTZBEAT_ALERT_RULE_METRIC_INVALID', 400));
      const failedSave = await updateAlertRuleBindingsTool.handler(
        { items: [{ ruleId: 10, monitorId: 200, metricId: 'bad.metric', verifiedFromMs: 1700000000000 }] },
        { actor: adminActor },
      );
      expect(failedSave).toMatchObject({ success: false, errorCode: 'HERTZBEAT_ALERT_RULE_METRIC_INVALID' });
      expect(mocks.logConfigChange).toHaveBeenLastCalledWith(expect.objectContaining({
        configKey: ALERT_RULE_BINDINGS_CONFIG_KEY,
        result: 'failure',
        errorMessage: 'HERTZBEAT_ALERT_RULE_METRIC_INVALID',
      }));

      // Unknown top-level key, unknown item key, and >100 items are rejected before service call
      mocks.saveBindings.mockClear();
      expect(await updateAlertRuleBindingsTool.handler(
        { items: [], reset: true },
        { actor: adminActor },
      )).toMatchObject({ success: false, errorCode: 'HERTZBEAT_ALERT_RULE_BINDINGS_INVALID' });
      expect(await updateAlertRuleBindingsTool.handler(
        { items: [{ ruleId: 10, monitorId: 200, metricId: 'mysql.connections', verifiedFromMs: 1700000000000, extra: 1 }] },
        { actor: adminActor },
      )).toMatchObject({ success: false, errorCode: 'HERTZBEAT_ALERT_RULE_BINDINGS_INVALID' });
      expect(await updateAlertRuleBindingsTool.handler(
        { items: Array.from({ length: 101 }, (_, i) => ({ ruleId: i + 1, monitorId: 200, metricId: 'mysql.connections', verifiedFromMs: 1700000000000 })) },
        { actor: adminActor },
      )).toMatchObject({ success: false, errorCode: 'HERTZBEAT_ALERT_RULE_BINDINGS_INVALID' });
      expect(mocks.saveBindings).not.toHaveBeenCalled();

      // When changed=false, audit log is not written
      mocks.logConfigChange.mockClear();
      mocks.saveBindings.mockResolvedValueOnce({
        bindings: { items: [], source: 'db', hasDbOverride: true },
        changed: false,
        count: 0,
      });
      const unchanged = await updateAlertRuleBindingsTool.handler({ items: [] }, { actor: adminActor });
      expect(unchanged).toMatchObject({ success: true, data: { changed: false, count: 0 } });
      expect(mocks.logConfigChange).not.toHaveBeenCalled();
    });
  });
});
