import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../../../auth/actor-context.js';
import { CredentialRotationRequiredError } from '../../../credential-rotation.js';

const mocks = vi.hoisted(() => ({
  createDatabaseInstance: vi.fn(),
  deleteInstanceInventory: vi.fn(),
  deleteInstanceDb: vi.fn(),
  getInstanceById: vi.fn(),
  probeInstanceOnDemand: vi.fn(),
  approvalEnabled: { current: false },
}));

vi.mock('../../../monitoring/hertzbeat/inventory-mutations.js', () => ({
  inventoryMutations: {
    createDatabaseInstance: mocks.createDatabaseInstance,
  },
}));
vi.mock('../../../monitoring/hertzbeat/inventory-service.js', () => ({
  managedInventoryService: {
    deleteInstance: mocks.deleteInstanceInventory,
  },
}));
vi.mock('../../../instance-database-service.js', () => ({
  instanceDatabaseService: {
    deleteInstance: mocks.deleteInstanceDb,
    getInstanceById: mocks.getInstanceById,
  },
}));
vi.mock('../../../on-demand-db.js', () => ({
  probeInstanceOnDemand: mocks.probeInstanceOnDemand,
}));
vi.mock('../../../security/agent-execution-config-service.js', () => ({
  agentExecutionConfigService: {
    get: async () => ({ approvalEnabled: mocks.approvalEnabled.current }),
  },
}));

import { addDatabaseTool, deleteDatabaseTool, probeDatabaseTool } from './database_crud_tools.js';
import { decideToolPolicy, executeToolWithPolicy } from '../../policy.js';
import { createCronToolRegistry } from '../../../adapter/get-agent-engine.js';

const adminActor: ActorContext = {
  userId: 7,
  username: 'ops-admin',
  roles: ['admin'],
  permissions: ['*'],
  instanceScopes: {},
  sessionVersion: 1,
  requestId: 'req-db-crud',
};

const scopedOperator: ActorContext = {
  userId: 12,
  username: 'dba-scoped',
  roles: ['dba'],
  permissions: ['instance:create', 'instance:delete', 'instance:manage', 'instance:view'],
  instanceScopes: { 50: 'read-write', 51: 'admin' },
  sessionVersion: 1,
  requestId: 'req-scoped',
};

describe('Tier 1 database CRUD & probe tools', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.approvalEnabled.current = false;
  });

  afterEach(() => vi.restoreAllMocks());

  describe('slide_add_database', () => {
    it('rejects plaintext password variants including nested keys before any service call', async () => {
      for (const badArgs of [
        { name: 'db1', db_type: 'mysql', host: '10.0.0.1', port: 3306, password: 'secret' },
        { name: 'db1', db_type: 'mysql', host: '10.0.0.1', port: 3306, dbPassword: 'secret' },
        { name: 'db1', db_type: 'mysql', host: '10.0.0.1', port: 3306, meta: { jdbc_url: 'jdbc:mysql://x' } },
      ]) {
        const res = await addDatabaseTool.handler(badArgs, { actor: adminActor });
        expect(res).toMatchObject({ success: false, errorCode: 'PLAINTEXT_CREDENTIAL_DENIED' });
      }
      expect(mocks.createDatabaseInstance).not.toHaveBeenCalled();
    });

    it('rejects service actors and resourceBoundary sessions', async () => {
      const serviceRes = await addDatabaseTool.handler(
        { name: 'db1', db_type: 'mysql', host: '10.0.0.1', port: 3306 },
        { actor: { ...adminActor, principalKind: 'service' } },
      );
      expect(serviceRes).toMatchObject({ success: false, errorCode: 'SERVICE_ACTOR_DENIED' });

      const boundedRes = await addDatabaseTool.handler(
        { name: 'db1', db_type: 'mysql', host: '10.0.0.1', port: 3306 },
        { actor: { ...adminActor, resourceBoundary: { instanceIds: [1], serverIds: [], networkDeviceIds: [] } } },
      );
      expect(boundedRes).toMatchObject({ success: false, errorCode: 'RESOURCE_BOUNDARY_DENIED' });
    });

    it('creates pending-credentials instance and auto-grants admin scope for scoped operators', async () => {
      mocks.createDatabaseInstance.mockResolvedValue({
        success: true,
        instanceId: 91,
        hertzbeat: { synced: false, syncStatus: 'none', warning: 'CREDENTIAL_REQUIRED_FOR_MONITOR' },
      });

      const res = await addDatabaseTool.handler(
        { name: 'pg-dev', db_type: 'postgresql', host: '10.0.0.5', port: 5432, environment: 'development' },
        { actor: scopedOperator },
      );

      expect(res).toMatchObject({
        success: true,
        data: {
          instanceId: 91,
          name: 'pg-dev',
          db_type: 'postgresql',
          credentialStatus: 'pending_credentials',
          hertzbeat: { synced: false, syncStatus: 'none', warning: 'CREDENTIAL_REQUIRED_FOR_MONITOR' },
        },
        artifacts: { instanceId: 91 },
      });
      expect(mocks.createDatabaseInstance).toHaveBeenCalledWith(expect.objectContaining({
        autoGrantAdminUserId: 12,
        createdBy: 12,
        credentialRef: undefined,
      }));
    });

    it('requires username when credential_ref is supplied and passes credentialRef binding to shared mutations', async () => {
      const missingUser = await addDatabaseTool.handler(
        { name: 'db1', db_type: 'mysql', host: '10.0.0.5', port: 3306, credential_ref: 'ref-1' },
        { actor: adminActor },
      );
      expect(missingUser).toMatchObject({ success: false, errorCode: 'INVALID_ARGUMENTS' });
      expect(mocks.createDatabaseInstance).not.toHaveBeenCalled();

      mocks.createDatabaseInstance.mockResolvedValue({
        success: true,
        instanceId: 92,
        hertzbeat: { synced: true, syncStatus: 'synced', monitorId: 400 },
      });
      const ok = await addDatabaseTool.handler(
        { name: 'db1', db_type: 'mysql', host: '10.0.0.5', port: 3306, username: 'ops', credential_ref: 'ref-1' },
        { actor: adminActor },
      );
      expect(ok).toMatchObject({
        success: true,
        data: { instanceId: 92, credentialStatus: 'configured', hertzbeat: { synced: true, monitorId: 400 } },
      });
      expect(mocks.createDatabaseInstance).toHaveBeenCalledWith(expect.objectContaining({
        credentialRef: { ref: 'ref-1', ownerId: 7, toolName: 'slide_add_database' },
        autoGrantAdminUserId: undefined,
      }));
    });

    it('conceals existingInstanceId when the actor has no access to the conflicting instance', async () => {
      mocks.createDatabaseInstance.mockResolvedValue({
        success: false,
        statusCode: 400,
        error: '该数据库地址已被实例 "secret-prod" (ID: 999) 纳管',
        existingInstanceId: 999,
      });

      const res = await addDatabaseTool.handler(
        { name: 'new-db', db_type: 'mysql', host: '10.0.0.9', port: 3306 },
        { actor: scopedOperator },
      );

      expect(res).toMatchObject({ success: false, errorCode: 'DATABASE_INSTANCE_EXISTS' });
      expect(JSON.stringify(res)).not.toContain('999');
      expect(JSON.stringify(res)).not.toContain('secret-prod');
    });

    it('reveals existingInstanceId when the actor can access the conflicting instance', async () => {
      mocks.createDatabaseInstance.mockResolvedValue({
        success: false,
        statusCode: 400,
        error: 'conflict',
        existingInstanceId: 50,
      });

      const res = await addDatabaseTool.handler(
        { name: 'new-db', db_type: 'mysql', host: '10.0.0.9', port: 3306 },
        { actor: scopedOperator },
      );

      expect(res).toMatchObject({
        success: false,
        errorCode: 'DATABASE_INSTANCE_EXISTS',
        data: { instanceId: 50 },
      });
    });

    it('preserves DB_TARGET_* target policy errors and marks rolled-back policy denials non-retryable', async () => {
      mocks.createDatabaseInstance.mockResolvedValue({
        success: false,
        statusCode: 400,
        error: 'DB_TARGET_ADDRESS_DENIED',
        credentialOutcome: 'rolled_back',
      });
      const res = await addDatabaseTool.handler(
        { name: 'blocked', db_type: 'postgresql', host: '127.0.0.1', port: 5432, username: 'ops', credential_ref: 'ref-1' },
        { actor: adminActor },
      );
      expect(res).toMatchObject({
        success: false,
        errorCode: 'DB_TARGET_ADDRESS_DENIED',
        details: { retryable: false, credentialConsumed: false },
      });
    });
  });

  describe('slide_delete_database', () => {
    it('enforces mandatory approval even when global approvalEnabled=false and requires admin instance level', async () => {
      // Policy check: read-write actor on instance 50 must be denied INSTANCE_SCOPE_LEVEL_DENIED.
      const rwDecision = decideToolPolicy(scopedOperator, deleteDatabaseTool, { instance_id: 50 }, { type: 'instance', instanceId: 50 }, true);
      expect(rwDecision).toMatchObject({ allow: false, reasonCode: 'INSTANCE_SCOPE_LEVEL_DENIED' });

      // Admin-scoped actor on instance 51 without approvalId MUST still trigger APPROVAL_REQUIRED even with approvalEnabled=false.
      const submit = vi.fn().mockResolvedValue({ id: 'apr-1', expiresAt: new Date(Date.now() + 60_000) });
      const { decision, result } = await executeToolWithPolicy(
        scopedOperator,
        deleteDatabaseTool,
        { instance_id: 51 },
        async () => ({ type: 'instance', instanceId: 51 }),
        { consume: async () => false },
        { record: async () => {} },
        undefined,
        { approvalRequester: { submit } },
      );
      expect(decision).toMatchObject({ allow: false, reasonCode: 'APPROVAL_REQUIRED', riskLevel: 'high', approvalScope: 'once' });
      expect(result).toMatchObject({ success: false, errorCode: 'APPROVAL_REQUIRED', data: { approvalId: 'apr-1', riskLevel: 'high', approvalScope: 'once' } });
      expect(submit).toHaveBeenCalledWith(
        scopedOperator,
        deleteDatabaseTool,
        { instance_id: 51 },
        { type: 'instance', instanceId: 51 },
        expect.objectContaining({ scope: 'once', riskLevel: 'high' }),
      );
    });

    it('delegates deletion to managedInventoryService.deleteInstance and surfaces forceLocalAllowed', async () => {
      mocks.deleteInstanceInventory.mockResolvedValueOnce({
        success: false,
        statusCode: 409,
        error: 'HERTZBEAT_REMOTE_DELETE_FAILED',
        state: 'available',
        reasons: ['HERTZBEAT_REMOTE_DELETE_FAILED'],
        forceLocalAllowed: true,
      });

      const failed = await deleteDatabaseTool.handler({ instance_id: 51 }, { actor: adminActor, instanceId: 51 });
      expect(failed).toMatchObject({
        success: false,
        errorCode: 'HERTZBEAT_REMOTE_DELETE_FAILED',
        data: { instanceId: 51, lifecycleState: 'available', forceLocalAllowed: true },
      });
      expect(mocks.deleteInstanceInventory).toHaveBeenCalledWith(51, { deleteRemote: true, forceLocal: false }, expect.any(Function));

      mocks.deleteInstanceInventory.mockResolvedValueOnce({ success: true, state: 'deleted' });
      const ok = await deleteDatabaseTool.handler({ instance_id: 51, force_local: true }, { actor: adminActor, instanceId: 51 });
      expect(ok).toMatchObject({
        success: true,
        data: { instanceId: 51, deleted: true, lifecycleState: 'deleted', deleteRemote: true, forceLocal: true },
      });
    });

    it('rejects credential_ref and plaintext credentials on delete', async () => {
      const res = await deleteDatabaseTool.handler({ instance_id: 51, credential_ref: 'ref-x' }, { actor: adminActor });
      expect(res).toMatchObject({ success: false, errorCode: 'PLAINTEXT_CREDENTIAL_DENIED' });
    });
  });

  describe('slide_probe_database', () => {
    it('probes only registered instance_id via probeInstanceOnDemand without requiring approval', async () => {
      mocks.getInstanceById.mockResolvedValue({ id: 50, name: 'orders-mysql', db_type: 'mysql', lifecycle_state: 'available' });
      mocks.probeInstanceOnDemand.mockResolvedValue({ connected: true, version: '8.4.4', dbType: 'mysql' });

      const decision = decideToolPolicy(scopedOperator, probeDatabaseTool, { instance_id: 50 }, { type: 'instance', instanceId: 50 }, false);
      expect(decision).toMatchObject({ allow: true, reasonCode: 'ALLOW' });

      const res = await probeDatabaseTool.handler({ instance_id: 50 }, { actor: scopedOperator, instanceId: 50 });
      expect(res).toMatchObject({
        success: true,
        data: { instanceId: 50, name: 'orders-mysql', dbType: 'mysql', connected: true, version: '8.4.4' },
      });
    });

    it('maps INSTANCE_PASSWORD_MISSING and excludes slide_probe_database from Cron registry', async () => {
      mocks.getInstanceById.mockResolvedValue({ id: 50, name: 'orders-mysql', db_type: 'mysql', lifecycle_state: 'available' });
      mocks.probeInstanceOnDemand.mockRejectedValue(new Error('INSTANCE_PASSWORD_MISSING'));

      const res = await probeDatabaseTool.handler({ instance_id: 50 }, { actor: scopedOperator, instanceId: 50 });
      expect(res).toMatchObject({ success: false, errorCode: 'INSTANCE_PASSWORD_MISSING' });

      mocks.probeInstanceOnDemand.mockRejectedValueOnce(new CredentialRotationRequiredError());
      const rotated = await probeDatabaseTool.handler({ instance_id: 50 }, { actor: scopedOperator, instanceId: 50 });
      expect(rotated).toMatchObject({ success: false, errorCode: 'CREDENTIAL_ROTATION_REQUIRED' });

      const cronRegistry = await createCronToolRegistry({
        actor: adminActor,
        refreshActor: async () => adminActor,
      });
      expect(cronRegistry.toolNames).not.toContain('slide_probe_database');
      expect(cronRegistry.toolNames).not.toContain('slide_add_database');
      expect(cronRegistry.toolNames).not.toContain('slide_delete_database');
    });
  });
});
