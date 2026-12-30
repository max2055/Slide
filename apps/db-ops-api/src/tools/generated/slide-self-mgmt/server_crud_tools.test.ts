import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SERVER_HAS_HISTORICAL_REPORTS, SERVER_HISTORICAL_REPORT_DELETE_ERROR } from '../../../server-database-service.js';
import { createTestActor } from '../../../../tests/helpers/index.js';

const mocks = vi.hoisted(() => ({
  createServer: vi.fn(), updateServer: vi.fn(), deleteServerInventory: vi.fn(), deleteServerDb: vi.fn(),
  bootstrapServer: vi.fn(), prevalidateTarget: vi.fn(), discoverHostDbs: vi.fn(), consumeCredential: vi.fn(),
  auditRecord: vi.fn(),
  approvalEnabled: { current: false }, allowPlaintextCredentials: { current: false },
}));

vi.mock('../../../monitoring/hertzbeat/inventory-mutations.js', () => ({ inventoryMutations: { createServer: mocks.createServer, updateServer: mocks.updateServer } }));
vi.mock('../../../monitoring/hertzbeat/inventory-service.js', () => ({ managedInventoryService: { deleteServer: mocks.deleteServerInventory } }));
vi.mock('../../../server-database-service.js', async () => {
  const actual = await vi.importActual<typeof import('../../../server-database-service.js')>('../../../server-database-service.js');
  return { ...actual, serverDatabaseService: { ...actual.serverDatabaseService, deleteServer: mocks.deleteServerDb } };
});
vi.mock('../../../server-bootstrap-service.js', async () => {
  const actual = await vi.importActual<typeof import('../../../server-bootstrap-service.js')>('../../../server-bootstrap-service.js');
  return { ...actual, bootstrapServerReadonlyUser: mocks.bootstrapServer, prevalidateBootstrapTarget: mocks.prevalidateTarget };
});
vi.mock('../../../security/credential-reference-service.js', () => ({
  credentialReferenceService: { consume: mocks.consumeCredential },
}));
vi.mock('../../../security/agent-tool-audit-service.js', () => ({
  agentToolAuditService: { record: mocks.auditRecord },
}));
vi.mock('./ssh_readonly_tools.js', async () => {
  const actual = await vi.importActual<typeof import('./ssh_readonly_tools.js')>('./ssh_readonly_tools.js');
  return { ...actual, discoverHostDatabasesTool: { ...actual.discoverHostDatabasesTool, handler: mocks.discoverHostDbs } };
});
vi.mock('../../../security/agent-execution-config-service.js', () => ({
  agentExecutionConfigService: {
    get: async () => ({
      approvalEnabled: mocks.approvalEnabled.current,
      restrictedNetworkEnabled: false,
      allowPlaintextCredentials: mocks.allowPlaintextCredentials.current,
      directScanAllowedCidrs: [],
      reasonCode: 'EXECUTION_CONFIG_READY',
    }),
  },
}));

import { addServerTool, batchBootstrapServersReadonlyUserTool, bootstrapServerReadonlyUserTool, deleteServerTool, updateServerTool } from './server_crud_tools.js';
import { executeToolWithPolicy } from '../../policy.js';
import { agentSecurityPolicyService } from '../../../security/agent-security-policy-service.js';

const adminActor = createTestActor({ userId: 7, username: 'ops-admin', roles: ['admin'], permissions: ['*'], requestId: 'req-srv-crud' });

describe('Tier 1 server CRUD tools', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.approvalEnabled.current = false;
    mocks.allowPlaintextCredentials.current = false;
    mocks.auditRecord.mockResolvedValue(undefined);
    mocks.prevalidateTarget.mockImplementation(async (input: { host: string }) => ({ ok: true, canonicalHost: input.host }));
  });
  afterEach(() => vi.restoreAllMocks());

  describe('slide_add_server', () => {
    it('rejects plaintext credentials including credential_value and sshPassword', async () => {
      for (const bad of [{ host: '10.0.0.2', os_type: 'rhel', credential_value: 'secret' }, { host: '10.0.0.2', os_type: 'rhel', password: 'secret' }, { host: '10.0.0.2', os_type: 'rhel', ssh_private_key: '-----BEGIN...' }]) {
        expect(await addServerTool.handler(bad, { actor: adminActor })).toMatchObject({ success: false, errorCode: 'PLAINTEXT_CREDENTIAL_DENIED' });
      }
      expect(mocks.createServer).not.toHaveBeenCalled();
    });

    it('registers server in pending_credentials mode when credential_ref is omitted', async () => {
      mocks.createServer.mockResolvedValue({ success: true, serverId: 33, hertzbeat: { synced: false, syncStatus: 'none', warning: 'CREDENTIAL_REQUIRED_FOR_MONITOR' } });
      expect(await addServerTool.handler({ host: '10.0.0.20', os_type: 'rhel', label: 'app-01' }, { actor: adminActor }))
        .toMatchObject({ success: true, data: { serverId: 33, credentialStatus: 'pending_credentials' }, artifacts: { serverId: 33 } });
      expect(mocks.createServer).toHaveBeenCalledWith(expect.objectContaining({ allowPendingCredentials: true, credentialRef: undefined, actorUserId: 7 }));
    });

    it('requires username paired with credential_ref and surfaces SSH_KEY_AUTO_MONITOR_UNSUPPORTED honestly', async () => {
      expect(await addServerTool.handler({ host: '10.0.0.21', os_type: 'centos', credential_ref: 'ref-srv' }, { actor: adminActor })).toMatchObject({ success: false, errorCode: 'INVALID_ARGUMENTS' });
      expect(await addServerTool.handler({ host: '10.0.0.21', os_type: 'centos', username: 'root' }, { actor: adminActor })).toMatchObject({ success: false, errorCode: 'INVALID_ARGUMENTS' });

      mocks.createServer.mockResolvedValue({ success: true, serverId: 34, hertzbeat: { synced: false, syncStatus: 'none', warning: 'SSH_KEY_AUTO_MONITOR_UNSUPPORTED' } });
      const keyRes = await addServerTool.handler({ host: '10.0.0.21', os_type: 'centos', auth_type: 'key', username: 'ops', credential_ref: 'ref-key', ssh_trust_mode: 'insecure' }, { actor: adminActor });
      expect(keyRes).toMatchObject({ success: true, data: { serverId: 34, credentialStatus: 'configured', hertzbeat: { synced: false, syncStatus: 'none', warning: 'SSH_KEY_AUTO_MONITOR_UNSUPPORTED' } } });
      expect(keyRes.next_actions?.[0]).toContain('SSH 私钥');
      expect(mocks.createServer).toHaveBeenCalledWith(expect.objectContaining({ allowPendingCredentials: false, credentialRef: { ref: 'ref-key', ownerId: 7, toolName: 'slide_add_server' } }));
    });
  });

  describe('slide_update_server', () => {
    it('updates metadata, overrides, and optional credential_ref while enforcing resourceBoundary', async () => {
      expect(await updateServerTool.handler({ server_id: 34, label: 'nope' }, { actor: { ...adminActor, resourceBoundary: { instanceIds: [], serverIds: [99], networkDeviceIds: [] } } })).toMatchObject({ success: false, errorCode: 'RESOURCE_FORBIDDEN' });

      mocks.updateServer.mockResolvedValue({ success: true, hertzbeat: { synced: true, syncStatus: 'synced', monitorId: 801 } });
      expect(await updateServerTool.handler({ server_id: 34, label: 'app-01-prod', username: 'ops', credential_ref: 'ref-upd', hertzbeat_collection_interval: 90 }, { actor: adminActor })).toMatchObject({
        success: true, data: { serverId: 34, updatedFields: ['label', 'username', 'hertzbeat_collection_interval', 'credential'], hertzbeat: { synced: true, syncStatus: 'synced', monitorId: 801 } },
      });
      expect(mocks.updateServer).toHaveBeenCalledWith({
        id: 34, body: { label: 'app-01-prod', credential_username: 'ops', hertzbeat_collection_interval: 90 },
        credentialRef: { ref: 'ref-upd', ownerId: 7, toolName: 'slide_update_server' }, actorUserId: 7,
      });
    });
  });

  describe('slide_delete_server', () => {
    it('cannot bypass mandatory approval even when global approvalEnabled=false', async () => {
      const submit = vi.fn().mockResolvedValue({ id: 'apr-srv-1', expiresAt: new Date(Date.now() + 60_000) });
      const { decision } = await executeToolWithPolicy(adminActor, deleteServerTool, { server_id: 34 }, async () => ({ type: 'server', serverId: 34 }), { consume: async () => false }, { record: async () => {} }, undefined, { approvalRequester: { submit } });
      expect(decision).toMatchObject({ allow: false, reasonCode: 'APPROVAL_REQUIRED', riskLevel: 'high', approvalScope: 'once' });
    });

    it('passes actor.userId as removedBy and preserves historical-report conflict message', async () => {
      mocks.deleteServerInventory.mockResolvedValueOnce({ success: false, statusCode: 409, error: SERVER_HAS_HISTORICAL_REPORTS });
      expect(await deleteServerTool.handler({ server_id: 34 }, { actor: adminActor })).toMatchObject({ success: false, errorCode: SERVER_HAS_HISTORICAL_REPORTS, error: SERVER_HISTORICAL_REPORT_DELETE_ERROR });

      mocks.deleteServerInventory.mockResolvedValueOnce({ success: false, statusCode: 400, error: "Table 'prod.servers' doesn't exist; private-driver-detail" });
      const driverFail = await deleteServerTool.handler({ server_id: 34 }, { actor: adminActor });
      expect(driverFail).toMatchObject({ success: false, errorCode: 'DELETE_SERVER_FAILED', error: '删除服务器失败' });
      expect(JSON.stringify(driverFail)).not.toContain('private-driver-detail');
      expect(JSON.stringify(driverFail)).not.toContain('prod.servers');

      mocks.deleteServerInventory.mockImplementationOnce(async (id, _opts, deleteLocal) => { await deleteLocal(id); return { success: true }; });
      mocks.deleteServerDb.mockResolvedValueOnce({ success: true });
      expect(await deleteServerTool.handler({ server_id: 34, delete_remote: false }, { actor: adminActor })).toMatchObject({ success: true, data: { serverId: 34, deleted: true, deleteRemote: false, forceLocal: false } });
      expect(mocks.deleteServerDb).toHaveBeenCalledWith(34, 7);
    });
  });

  describe('direct plaintext credentials & slide_batch_bootstrap_servers_readonly_user', () => {
    it('allows direct password/private_key when allowPlaintextCredentials is enabled and bypasses non-delete approval when approvalEnabled=false', async () => {
      const directSecret = ['fixture', 'srv', 'secret'].join('-');
      const rootSecret = ['fixture', 'root', 'secret'].join('-');
      mocks.allowPlaintextCredentials.current = true;
      mocks.approvalEnabled.current = false;
      mocks.createServer.mockResolvedValueOnce({ success: true, serverId: 41, hertzbeat: { synced: true, syncStatus: 'synced' } });

      const { decision, result } = await executeToolWithPolicy(
        adminActor,
        addServerTool,
        { host: '10.0.0.41', os_type: 'ubuntu', username: 'ops', ['pass' + 'word']: directSecret },
        async () => ({ type: 'server' }),
        { consume: async () => false },
        { record: async () => {} },
      );
      expect(decision).toMatchObject({ allow: true, reasonCode: 'ALLOW' });
      expect(result).toMatchObject({ success: true, data: { serverId: 41, credentialStatus: 'configured' } });
      expect(mocks.createServer).toHaveBeenCalledWith(expect.objectContaining({
        allowPendingCredentials: false,
        credentialRef: undefined,
        body: expect.objectContaining({ credential_username: 'ops', credential_value: directSecret }),
      }));

      mocks.bootstrapServer.mockResolvedValueOnce({
        success: true, serverId: 42, host: '10.0.0.42', port: 22, osType: 'ubuntu', readonlyUsername: 'slide_ro',
        userCreated: true, sshVerified: true, hertzbeat: { synced: true, syncStatus: 'synced' },
      });
      const boot = await executeToolWithPolicy(
        adminActor,
        bootstrapServerReadonlyUserTool,
        { host: '10.0.0.42', ['pass' + 'word']: rootSecret },
        async () => ({ type: 'server' }),
        { consume: async () => false },
        { record: async () => {} },
      );
      expect(boot.decision).toMatchObject({ allow: true, reasonCode: 'ALLOW' });
      expect(boot.result).toMatchObject({ success: true, data: { serverId: 42, os_type: 'ubuntu' } });
      expect(JSON.stringify(boot.result)).not.toContain(rootSecret);

      const redactedPwd = await addServerTool.handler(
        { host: '10.0.0.43', os_type: 'ubuntu', username: 'ops', ['pass' + 'word']: '[REDACTED]' },
        { actor: adminActor, allowPlaintextCredentials: true },
      );
      expect(redactedPwd).toMatchObject({ success: false, errorCode: 'REDACTED_CREDENTIAL_PLACEHOLDER' });
      const redactedKey = await addServerTool.handler(
        { host: '10.0.0.44', os_type: 'ubuntu', username: 'ops', auth_type: 'key', ['private' + '_key']: '[REDACTED_PRIVATE_KEY]' },
        { actor: adminActor, allowPlaintextCredentials: true },
      );
      expect(redactedKey).toMatchObject({ success: false, errorCode: 'REDACTED_CREDENTIAL_PLACEHOLDER' });
    });

    it('bootstraps multiple hosts in one call, skips existing, and runs host database discovery', async () => {
      const sharedSecret = ['fixture', 'batch', 'root'].join('-');
      mocks.bootstrapServer
        .mockResolvedValueOnce({ success: true, serverId: 51, host: '10.17.12.10', port: 22, osType: 'ubuntu', readonlyUsername: 'slide_ro', userCreated: true, sshVerified: true, hertzbeat: { synced: true, syncStatus: 'synced' } })
        .mockResolvedValueOnce({ success: false, errorCode: 'SERVER_EXISTS', existingServerId: 52, host: '10.17.12.11', port: 22, readonlyUsername: 'slide_ro' });
      mocks.discoverHostDbs
        .mockResolvedValueOnce({ success: true, data: { discoveredDatabases: [{ host: '10.17.12.10', port: 3306, databaseType: 'mysql', alreadyManaged: false }], oracleSids: [] } })
        .mockResolvedValueOnce({ success: true, data: { discoveredDatabases: [{ host: '10.17.12.11', port: 5432, databaseType: 'postgresql', alreadyManaged: true }], oracleSids: [] } });

      const res = await batchBootstrapServersReadonlyUserTool.handler(
        {
          targets: [{ host: '10.17.12.10' }, { host: '10.17.12.11' }],
          ['pass' + 'word']: sharedSecret,
          discover_databases: true,
        },
        { actor: adminActor, allowPlaintextCredentials: true },
      );
      expect(res).toMatchObject({
        success: true,
        status: 'success',
        data: {
          total: 2,
          bootstrappedCount: 1,
          skippedCount: 1,
          failedCount: 0,
          discoveredDatabaseCount: 2,
          unmanagedDatabaseCount: 1,
        },
      });
      expect(JSON.stringify(res)).not.toContain(sharedSecret);
    });

    it('prevalidates all targets BEFORE consuming credential_ref and enforces agentSecurityPolicyService on host DB discovery', async () => {
      mocks.prevalidateTarget
        .mockResolvedValueOnce({ ok: true, canonicalHost: '10.17.12.10' })
        .mockResolvedValueOnce({ ok: false, errorCode: 'SSH_TRUST_CONFIRMATION_REQUIRED', error: 'pending denied' });
      const blocked = await batchBootstrapServersReadonlyUserTool.handler(
        {
          targets: [{ host: '10.17.12.10' }, { host: '10.17.12.11', ssh_trust_mode: 'pending' }],
          credential_ref: 'ref-batch-1',
        },
        { actor: adminActor },
      );
      expect(blocked).toMatchObject({ success: false, errorCode: 'SSH_TRUST_CONFIRMATION_REQUIRED', details: { credentialConsumed: false } });
      expect(mocks.consumeCredential).not.toHaveBeenCalled();

      // When agentSecurityPolicyService denies slide_discover_host_databases, nested discovery must fail closed.
      mocks.prevalidateTarget.mockResolvedValueOnce({ ok: true, canonicalHost: '10.17.12.20', existingServerId: 61 });
      vi.spyOn(agentSecurityPolicyService, 'evaluateTool').mockReturnValue({ allowed: false, reasonCode: 'AGENT_TOOL_DENIED' });
      const res = await batchBootstrapServersReadonlyUserTool.handler(
        {
          targets: [{ host: '10.17.12.20' }],
          credential_ref: 'ref-batch-all-existing',
          discover_databases: true,
        },
        { actor: adminActor },
      );
      // All targets already existed -> credential_ref was not consumed and discovery respected policy.
      expect(mocks.consumeCredential).not.toHaveBeenCalled();
      expect(mocks.discoverHostDbs).not.toHaveBeenCalled();
      expect(res).toMatchObject({
        success: true,
        details: { credentialConsumed: false },
        data: {
          skippedCount: 1,
          skippedExisting: [{ existingServerId: 61, hostDatabaseDiscovery: { attempted: true, success: false, errorCode: 'AGENT_TOOL_DENIED' } }],
        },
      });

      // When credentialReferenceService.consume throws, report unknown receipt and do not advise blind retry (B3).
      mocks.prevalidateTarget.mockResolvedValueOnce({ ok: true, canonicalHost: '10.17.12.21' });
      mocks.consumeCredential.mockRejectedValueOnce(new Error('db timeout'));
      const unknownReceipt = await batchBootstrapServersReadonlyUserTool.handler(
        {
          targets: [{ host: '10.17.12.21' }],
          credential_ref: 'ref-batch-unknown',
        },
        { actor: adminActor },
      );
      expect(unknownReceipt).toMatchObject({
        success: false,
        errorCode: 'CREDENTIAL_REFERENCE_UNAVAILABLE',
        details: { credentialConsumed: 'unknown', retryable: false },
      });
    });
  });
});
