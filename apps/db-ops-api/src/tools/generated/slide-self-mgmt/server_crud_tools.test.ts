import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../../../auth/actor-context.js';
import { SERVER_HAS_HISTORICAL_REPORTS, SERVER_HISTORICAL_REPORT_DELETE_ERROR } from '../../../server-database-service.js';

const mocks = vi.hoisted(() => ({
  createServer: vi.fn(),
  updateServer: vi.fn(),
  deleteServerInventory: vi.fn(),
  deleteServerDb: vi.fn(),
  approvalEnabled: { current: false },
}));

vi.mock('../../../monitoring/hertzbeat/inventory-mutations.js', () => ({
  inventoryMutations: {
    createServer: mocks.createServer,
    updateServer: mocks.updateServer,
  },
}));
vi.mock('../../../monitoring/hertzbeat/inventory-service.js', () => ({
  managedInventoryService: {
    deleteServer: mocks.deleteServerInventory,
  },
}));
vi.mock('../../../server-database-service.js', async () => {
  const actual = await vi.importActual<typeof import('../../../server-database-service.js')>('../../../server-database-service.js');
  return {
    ...actual,
    serverDatabaseService: {
      ...actual.serverDatabaseService,
      deleteServer: mocks.deleteServerDb,
    },
  };
});
vi.mock('../../../security/agent-execution-config-service.js', () => ({
  agentExecutionConfigService: {
    get: async () => ({ approvalEnabled: mocks.approvalEnabled.current }),
  },
}));

import { addServerTool, deleteServerTool, updateServerTool } from './server_crud_tools.js';
import { executeToolWithPolicy } from '../../policy.js';

const adminActor: ActorContext = {
  userId: 7,
  username: 'ops-admin',
  roles: ['admin'],
  permissions: ['*'],
  instanceScopes: {},
  sessionVersion: 1,
  requestId: 'req-srv-crud',
};

describe('Tier 1 server CRUD tools', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.approvalEnabled.current = false;
  });

  afterEach(() => vi.restoreAllMocks());

  describe('slide_add_server', () => {
    it('rejects plaintext credentials including credential_value and sshPassword', async () => {
      for (const bad of [
        { host: '10.0.0.2', os_type: 'rhel', credential_value: 'secret' },
        { host: '10.0.0.2', os_type: 'rhel', password: 'secret' },
        { host: '10.0.0.2', os_type: 'rhel', ssh_private_key: '-----BEGIN...' },
      ]) {
        const res = await addServerTool.handler(bad, { actor: adminActor });
        expect(res).toMatchObject({ success: false, errorCode: 'PLAINTEXT_CREDENTIAL_DENIED' });
      }
      expect(mocks.createServer).not.toHaveBeenCalled();
    });

    it('registers server in pending_credentials mode when credential_ref is omitted', async () => {
      mocks.createServer.mockResolvedValue({
        success: true,
        serverId: 33,
        hertzbeat: { synced: false, syncStatus: 'none', warning: 'CREDENTIAL_REQUIRED_FOR_MONITOR' },
      });

      const res = await addServerTool.handler(
        { host: '10.0.0.20', os_type: 'rhel', label: 'app-01' },
        { actor: adminActor },
      );

      expect(res).toMatchObject({
        success: true,
        data: { serverId: 33, credentialStatus: 'pending_credentials' },
        artifacts: { serverId: 33 },
      });
      expect(mocks.createServer).toHaveBeenCalledWith(expect.objectContaining({
        allowPendingCredentials: true,
        credentialRef: undefined,
        actorUserId: 7,
      }));
    });

    it('requires username paired with credential_ref and surfaces SSH_KEY_AUTO_MONITOR_UNSUPPORTED honestly', async () => {
      const missingUser = await addServerTool.handler(
        { host: '10.0.0.21', os_type: 'centos', credential_ref: 'ref-srv' },
        { actor: adminActor },
      );
      expect(missingUser).toMatchObject({ success: false, errorCode: 'INVALID_ARGUMENTS' });

      const userWithoutRef = await addServerTool.handler(
        { host: '10.0.0.21', os_type: 'centos', username: 'root' },
        { actor: adminActor },
      );
      expect(userWithoutRef).toMatchObject({ success: false, errorCode: 'INVALID_ARGUMENTS' });

      mocks.createServer.mockResolvedValue({
        success: true,
        serverId: 34,
        hertzbeat: { synced: false, syncStatus: 'none', warning: 'SSH_KEY_AUTO_MONITOR_UNSUPPORTED' },
      });
      const keyRes = await addServerTool.handler(
        {
          host: '10.0.0.21',
          os_type: 'centos',
          auth_type: 'key',
          username: 'ops',
          credential_ref: 'ref-key',
          ssh_trust_mode: 'insecure',
        },
        { actor: adminActor },
      );
      expect(keyRes).toMatchObject({
        success: true,
        data: {
          serverId: 34,
          credentialStatus: 'configured',
          hertzbeat: { synced: false, syncStatus: 'none', warning: 'SSH_KEY_AUTO_MONITOR_UNSUPPORTED' },
        },
      });
      expect(keyRes.next_actions?.[0]).toContain('SSH 私钥');
      expect(mocks.createServer).toHaveBeenCalledWith(expect.objectContaining({
        allowPendingCredentials: false,
        credentialRef: { ref: 'ref-key', ownerId: 7, toolName: 'slide_add_server' },
      }));
    });
  });

  describe('slide_update_server', () => {
    it('updates metadata, overrides, and optional credential_ref while enforcing resourceBoundary', async () => {
      const bounded = await updateServerTool.handler(
        { server_id: 34, label: 'nope' },
        { actor: { ...adminActor, resourceBoundary: { instanceIds: [], serverIds: [99], networkDeviceIds: [] } } },
      );
      expect(bounded).toMatchObject({ success: false, errorCode: 'RESOURCE_FORBIDDEN' });

      mocks.updateServer.mockResolvedValue({
        success: true,
        hertzbeat: { synced: true, syncStatus: 'synced', monitorId: 801 },
      });

      const res = await updateServerTool.handler(
        {
          server_id: 34,
          label: 'app-01-prod',
          username: 'ops',
          credential_ref: 'ref-upd',
          hertzbeat_collection_interval: 90,
        },
        { actor: adminActor },
      );

      expect(res).toMatchObject({
        success: true,
        data: {
          serverId: 34,
          updatedFields: ['label', 'username', 'hertzbeat_collection_interval', 'credential'],
          hertzbeat: { synced: true, syncStatus: 'synced', monitorId: 801 },
        },
      });
      expect(mocks.updateServer).toHaveBeenCalledWith({
        id: 34,
        body: {
          label: 'app-01-prod',
          credential_username: 'ops',
          hertzbeat_collection_interval: 90,
        },
        credentialRef: { ref: 'ref-upd', ownerId: 7, toolName: 'slide_update_server' },
        actorUserId: 7,
      });
    });
  });

  describe('slide_delete_server', () => {
    it('cannot bypass mandatory approval even when global approvalEnabled=false', async () => {
      const submit = vi.fn().mockResolvedValue({ id: 'apr-srv-1', expiresAt: new Date(Date.now() + 60_000) });
      const { decision } = await executeToolWithPolicy(
        adminActor,
        deleteServerTool,
        { server_id: 34 },
        async () => ({ type: 'server', serverId: 34 }),
        { consume: async () => false },
        { record: async () => {} },
        undefined,
        { approvalRequester: { submit } },
      );
      expect(decision).toMatchObject({ allow: false, reasonCode: 'APPROVAL_REQUIRED', riskLevel: 'high', approvalScope: 'once' });
    });

    it('passes actor.userId as removedBy and preserves historical-report conflict message', async () => {
      mocks.deleteServerInventory.mockResolvedValueOnce({
        success: false,
        statusCode: 409,
        error: SERVER_HAS_HISTORICAL_REPORTS,
      });

      const blocked = await deleteServerTool.handler({ server_id: 34 }, { actor: adminActor });
      expect(blocked).toMatchObject({
        success: false,
        errorCode: SERVER_HAS_HISTORICAL_REPORTS,
        error: SERVER_HISTORICAL_REPORT_DELETE_ERROR,
      });

      mocks.deleteServerInventory.mockResolvedValueOnce({
        success: false,
        statusCode: 400,
        error: "Table 'prod.servers' doesn't exist; private-driver-detail",
      });
      const driverFail = await deleteServerTool.handler({ server_id: 34 }, { actor: adminActor });
      expect(driverFail).toMatchObject({
        success: false,
        errorCode: 'DELETE_SERVER_FAILED',
        error: '删除服务器失败',
      });
      expect(JSON.stringify(driverFail)).not.toContain('private-driver-detail');
      expect(JSON.stringify(driverFail)).not.toContain('prod.servers');

      mocks.deleteServerInventory.mockImplementationOnce(async (id, opts, deleteLocal) => {
        await deleteLocal(id);
        return { success: true };
      });
      mocks.deleteServerDb.mockResolvedValueOnce({ success: true });

      const ok = await deleteServerTool.handler({ server_id: 34, delete_remote: false }, { actor: adminActor });
      expect(ok).toMatchObject({ success: true, data: { serverId: 34, deleted: true, deleteRemote: false, forceLocal: false } });
      expect(mocks.deleteServerDb).toHaveBeenCalledWith(34, 7);
    });
  });
});
