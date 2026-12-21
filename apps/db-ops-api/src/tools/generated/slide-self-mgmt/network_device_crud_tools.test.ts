import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../../../auth/actor-context.js';

const mocks = vi.hoisted(() => ({
  updateNetworkDevice: vi.fn(),
  deleteNetworkDeviceInventory: vi.fn(),
  deleteDeviceDb: vi.fn(),
  approvalEnabled: { current: false },
}));

vi.mock('../../../monitoring/hertzbeat/inventory-mutations.js', () => ({
  inventoryMutations: {
    updateNetworkDevice: mocks.updateNetworkDevice,
  },
}));
vi.mock('../../../monitoring/hertzbeat/inventory-service.js', () => ({
  managedInventoryService: {
    deleteNetworkDevice: mocks.deleteNetworkDeviceInventory,
  },
}));
vi.mock('../../../network-devices/network-device-database-service.js', () => ({
  networkDeviceDatabaseService: {
    deleteDevice: mocks.deleteDeviceDb,
  },
}));
vi.mock('../../../security/agent-execution-config-service.js', () => ({
  agentExecutionConfigService: {
    get: async () => ({ approvalEnabled: mocks.approvalEnabled.current }),
  },
}));

import { deleteNetworkDeviceTool, updateNetworkDeviceTool } from './network_device_crud_tools.js';
import { executeToolWithPolicy } from '../../policy.js';

const adminActor: ActorContext = {
  userId: 7,
  username: 'ops-admin',
  roles: ['admin'],
  permissions: ['*'],
  instanceScopes: {},
  sessionVersion: 1,
  requestId: 'req-net-crud',
};

describe('Tier 1 network device update & delete tools', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.approvalEnabled.current = false;
  });

  afterEach(() => vi.restoreAllMocks());

  describe('slide_update_network_device', () => {
    it('rejects all credential fields including credential_ref and snmpv3 secrets', async () => {
      for (const bad of [
        { network_device_id: 10, credential_ref: 'ref-1' },
        { network_device_id: 10, community: 'public' },
        { network_device_id: 10, snmpv3: { authSecret: 'secret' } },
      ]) {
        const res = await updateNetworkDeviceTool.handler(bad, { actor: adminActor });
        expect(res).toMatchObject({ success: false, errorCode: 'PLAINTEXT_CREDENTIAL_DENIED' });
      }
      expect(mocks.updateNetworkDevice).not.toHaveBeenCalled();
    });

    it('updates non-secret metadata and HertzBeat overrides via shared mutations', async () => {
      mocks.updateNetworkDevice.mockResolvedValue({
        success: true,
        hertzbeat: { synced: true, syncStatus: 'synced', monitorId: 901 },
      });

      const res = await updateNetworkDeviceTool.handler(
        {
          network_device_id: 10,
          site: 'dc-east',
          model: 'S5735',
          hertzbeat_collection_interval: 120,
        },
        { actor: adminActor },
      );

      expect(res).toMatchObject({
        success: true,
        data: {
          networkDeviceId: 10,
          updatedFields: ['site', 'model', 'hertzbeat_collection_interval'],
          hertzbeat: { synced: true, syncStatus: 'synced', monitorId: 901 },
        },
      });
      expect(mocks.updateNetworkDevice).toHaveBeenCalledWith({
        id: 10,
        body: { site: 'dc-east', model: 'S5735', hertzbeat_collection_interval: 120 },
        actorUserId: 7,
      });
    });

    it('rejects service actors and out-of-boundary devices', async () => {
      const svc = await updateNetworkDeviceTool.handler(
        { network_device_id: 10, site: 'dc-a' },
        { actor: { ...adminActor, principalKind: 'service' } },
      );
      expect(svc).toMatchObject({ success: false, errorCode: 'SERVICE_ACTOR_DENIED' });

      const bounded = await updateNetworkDeviceTool.handler(
        { network_device_id: 10, site: 'dc-a' },
        { actor: { ...adminActor, resourceBoundary: { instanceIds: [], serverIds: [], networkDeviceIds: [20] } } },
      );
      expect(bounded).toMatchObject({ success: false, errorCode: 'RESOURCE_FORBIDDEN' });
    });
  });

  describe('slide_delete_network_device', () => {
    it('enforces mandatory approval even when global approvalEnabled=false', async () => {
      const submit = vi.fn().mockResolvedValue({ id: 'apr-net-1', expiresAt: new Date(Date.now() + 60_000) });
      const { decision } = await executeToolWithPolicy(
        adminActor,
        deleteNetworkDeviceTool,
        { network_device_id: 10 },
        async () => ({ type: 'network_device', networkDeviceId: 10 }),
        { consume: async () => false },
        { record: async () => {} },
        undefined,
        { approvalRequester: { submit } },
      );
      expect(decision).toMatchObject({ allow: false, reasonCode: 'APPROVAL_REQUIRED', riskLevel: 'high', approvalScope: 'once' });
    });

    it('delegates to managedInventoryService.deleteNetworkDevice with removedBy and surfaces relations/forceLocalAllowed', async () => {
      mocks.deleteNetworkDeviceInventory.mockResolvedValueOnce({
        success: false,
        statusCode: 409,
        error: 'NETWORK_DEVICE_HAS_RELATIONS',
      });
      const blocked = await deleteNetworkDeviceTool.handler({ network_device_id: 10 }, { actor: adminActor });
      expect(blocked).toMatchObject({ success: false, errorCode: 'NETWORK_DEVICE_HAS_RELATIONS' });

      mocks.deleteNetworkDeviceInventory.mockImplementationOnce(async (id, _opts, deleteLocal) => {
        await deleteLocal(id);
        return { success: true };
      });
      mocks.deleteDeviceDb.mockResolvedValueOnce({ success: true });

      const ok = await deleteNetworkDeviceTool.handler({ network_device_id: 10 }, { actor: adminActor });
      expect(ok).toMatchObject({ success: true, data: { networkDeviceId: 10, deleted: true, deleteRemote: true, forceLocal: false } });
      expect(mocks.deleteDeviceDb).toHaveBeenCalledWith(10, 7);
    });
  });
});
