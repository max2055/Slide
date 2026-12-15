import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { instanceDatabaseService } from '../../../instance-database-service.js';
import { credentialReferenceService } from '../../../security/credential-reference-service.js';
import { addDatabaseTool } from './add_database.js';
import { addDatabaseBatchTool } from './add_database_batch.js';

const visibleActor = {
  userId: 7, username: 'dba', roles: ['dba'], permissions: ['instance:*'], instanceScopes: {}, sessionVersion: 1, requestId: 'unit',
};
const hiddenActor = {
  userId: 8, username: 'operator', roles: ['operator'], permissions: ['instance:create', 'instance:update'], instanceScopes: {}, sessionVersion: 1, requestId: 'unit-hidden',
};

describe('slide_add_database', () => {
  afterEach(() => vi.restoreAllMocks());

  it('directs new database creation to the Slide resource form without creating or consuming credentials', async () => {
    vi.spyOn(instanceDatabaseService, 'listAvailableInstancesByNormalizedName').mockResolvedValue([]);
    const createInstance = vi.spyOn(instanceDatabaseService, 'createInstance');
    const consume = vi.spyOn(credentialReferenceService, 'consume');

    const result = await addDatabaseTool.handler({
      db_type: 'mysql',
      host: 'db.internal',
      port: 3306,
      username: 'slide',
      credential_ref: 'ref-once',
    }, {
      actor: visibleActor as any,
    } as any);

    expect(result).toMatchObject({
      success: false,
      status: 'error',
      errorCode: 'MANAGED_MONITOR_CREATE_REQUIRED',
    });
    expect(createInstance).not.toHaveBeenCalled();
    expect(consume).not.toHaveBeenCalled();
  });

  it('returns the existing instance id as a terminal result for duplicate names', async () => {
    vi.spyOn(instanceDatabaseService, 'listAvailableInstancesByNormalizedName').mockResolvedValue([{
      id: 73,
      name: 'mysql_db_internal_3306',
      environment: 'development',
    }]);

    const result = await addDatabaseTool.handler({
      db_type: 'mysql',
      host: 'db.internal',
      port: 3306,
      username: 'slide',
    }, { actor: visibleActor } as any);

    expect(result).toMatchObject({
      success: false,
      errorCode: 'INSTANCE_EXISTS',
      data: { instanceId: 73, connectionStatus: 'already_managed' },
      details: { terminal: true, retryable: false },
    });
  });

  it('rejects a hidden same-environment name without disclosing its identity or existence', async () => {
    vi.spyOn(instanceDatabaseService, 'listAvailableInstancesByNormalizedName').mockResolvedValue([{
      id: 73,
      name: 'hidden-orders',
      environment: 'development',
    }]);
    const createInstance = vi.spyOn(instanceDatabaseService, 'createInstance');
    const result = await addDatabaseTool.handler({
      db_type: 'mysql',
      name: 'hidden-orders',
      host: '192.0.2.77',
      port: 3306,
      username: 'slide',
    }, { actor: hiddenActor } as any);
    const packed = JSON.stringify(result);
    expect(result).toMatchObject({
      success: false,
      errorCode: 'INSTANCE_CREATE_DENIED',
      error: '无法完成纳管',
      details: { terminal: true, retryable: false },
    });
    expect(result.data).toBeUndefined();
    expect(result.details).not.toHaveProperty('instanceId');
    expect(packed).not.toContain('73');
    expect(packed).not.toContain('hidden-orders');
    expect(packed).not.toContain('已存在');
    expect(packed).not.toContain('INSTANCE_EXISTS');
    expect(createInstance).not.toHaveBeenCalled();
  });

  it('still discloses a duplicate when the caller can see that instance', async () => {
    vi.spyOn(instanceDatabaseService, 'listAvailableInstancesByNormalizedName').mockResolvedValue([{
      id: 73,
      name: 'orders',
      environment: 'development',
    }]);
    const scoped = { ...hiddenActor, instanceScopes: { 73: 'read-only' as const } };
    const result = await addDatabaseTool.handler({
      db_type: 'mysql', name: 'orders', host: '192.0.2.77', port: 3306, username: 'slide',
    }, { actor: scoped } as any);
    expect(result).toMatchObject({ errorCode: 'INSTANCE_EXISTS', data: { instanceId: 73 } });
  });

  it('hides an occupant outside the caller resource boundary even with global instance permission', async () => {
    vi.spyOn(instanceDatabaseService, 'listAvailableInstancesByNormalizedName').mockResolvedValue([{
      id: 73, name: 'orders', environment: 'development',
    }]);
    const bounded = { ...visibleActor, resourceBoundary: { instanceIds: [4], serverIds: [], networkDeviceIds: [] } };
    const result = await addDatabaseTool.handler({
      db_type: 'mysql', name: 'orders', host: '192.0.2.77', port: 3306, username: 'slide',
    }, { actor: bounded } as any);
    expect(JSON.stringify(result)).not.toContain('73');
    expect(result.errorCode).toBe('INSTANCE_CREATE_DENIED');
  });

  it('does not flag a same-name conflict in another environment before directing creation to the resource form', async () => {
    vi.spyOn(instanceDatabaseService, 'listAvailableInstancesByNormalizedName').mockResolvedValue([{
      id: 73,
      name: 'orders',
      environment: 'production',
    }]);
    const createInstance = vi.spyOn(instanceDatabaseService, 'createInstance');

    const result = await addDatabaseTool.handler({
      db_type: 'mysql',
      name: '  orders  ',
      host: '192.0.2.11',
      port: 3306,
      username: 'slide',
      environment: 'development',
    }, { actor: { userId: 7 } as any } as any);

    expect(result).toMatchObject({ success: false, errorCode: 'MANAGED_MONITOR_CREATE_REQUIRED' });
    expect(createInstance).not.toHaveBeenCalled();
  });

  it('rejects a blank name before enumeration or creation', async () => {
    const list = vi.spyOn(instanceDatabaseService, 'listAvailableInstancesByNormalizedName');
    const createInstance = vi.spyOn(instanceDatabaseService, 'createInstance');
    const result = await addDatabaseTool.handler({
      db_type: 'mysql',
      name: '   ',
      host: '192.0.2.11',
      port: 3306,
      username: 'slide',
    }, { actor: { userId: 7 } as any } as any);
    expect(result).toMatchObject({ success: false, errorCode: 'INVALID_ARGUMENTS' });
    expect(list).not.toHaveBeenCalled();
    expect(createInstance).not.toHaveBeenCalled();
  });

  it('restricts db_type schema and validation to creatable database types only', async () => {
    expect((addDatabaseTool.parameters.properties as any).db_type.enum).toEqual([
      'mysql',
      'postgresql',
      'oracle',
      'dameng',
    ]);
    for (const retiredType of ['mongodb', 'redis', 'elasticsearch']) {
      const result = await addDatabaseTool.handler({
        db_type: retiredType,
        host: '192.0.2.11',
        port: 27017,
        username: 'slide',
      }, { actor: visibleActor as any } as any);
      expect(result).toMatchObject({ success: false, errorCode: 'INVALID_ARGUMENTS' });
    }
  });
});

// Single-use references are never consumed because creation is routed to the Slide database form.
describe('slide_add_database credential and error safety', () => {
  const secret = 'synthetic-secret-must-not-reach-model';
  const args = { db_type: 'mysql', host: 'db.internal', port: 3306, username: 'slide', credential_ref: 'ref-once' };
  const context = { actor: visibleActor as any };

  beforeEach(() => {
    vi.spyOn(instanceDatabaseService, 'listAvailableInstancesByNormalizedName').mockResolvedValue([]);
    vi.spyOn(instanceDatabaseService, 'testConnection').mockResolvedValue({ success: true, message: 'OK' });
    vi.spyOn(instanceDatabaseService, 'createInstance').mockResolvedValue({ success: true, instanceId: 41 });
    vi.spyOn(credentialReferenceService, 'consume').mockResolvedValueOnce(secret).mockResolvedValue(null);
  });
  afterEach(() => vi.restoreAllMocks());

  it('does not consume the reference for a duplicate name detected before creation', async () => {
    vi.mocked(instanceDatabaseService.listAvailableInstancesByNormalizedName).mockResolvedValue([{ id: 73, name: 'mysql_db_internal_3306', environment: 'development' }]);
    expect(await addDatabaseTool.handler(args, context)).toMatchObject({ errorCode: 'INSTANCE_EXISTS', data: { instanceId: 73 } });
    expect(credentialReferenceService.consume).not.toHaveBeenCalled();
    expect(instanceDatabaseService.createInstance).not.toHaveBeenCalled();
  });

  it('does not consume credentials or replay items in batch creation', async () => {
    const result = await addDatabaseBatchTool.handler({ databases: [args] }, context);
    expect(result).toMatchObject({
      success: true,
      details: { terminal: true, retryable: false },
      data: { results: [{ errorCode: 'MANAGED_MONITOR_CREATE_REQUIRED', retryable: false }] },
    });
    expect(credentialReferenceService.consume).not.toHaveBeenCalled();
    expect(instanceDatabaseService.testConnection).not.toHaveBeenCalled();
    expect(instanceDatabaseService.createInstance).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it('does not consume a reference when instance enumeration fails before any creation attempt', async () => {
    vi.mocked(instanceDatabaseService.listAvailableInstancesByNormalizedName).mockRejectedValue(new Error(secret));
    const result = await addDatabaseTool.handler(args, context);
    expect(result).toMatchObject({ errorCode: 'ADD_DATABASE_FAILED', details: { terminal: true, retryable: false } });
    expect(result.next_actions?.join(' ')).toContain('尚未消费');
    expect(credentialReferenceService.consume).not.toHaveBeenCalled();
    expect(instanceDatabaseService.createInstance).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(secret);
  });
});
