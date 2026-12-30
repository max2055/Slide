import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../../../auth/actor-context.js';

const mocks = vi.hoisted(() => ({
  consumeCredential: vi.fn(),
  createDatabaseInstance: vi.fn(),
  probeInstanceOnDemand: vi.fn(),
}));

vi.mock('../../../security/credential-reference-service.js', () => ({
  credentialReferenceService: {
    consume: mocks.consumeCredential,
  },
}));

vi.mock('../../../monitoring/hertzbeat/inventory-mutations.js', () => ({
  inventoryMutations: {
    createDatabaseInstance: mocks.createDatabaseInstance,
  },
}));

vi.mock('../../../on-demand-db.js', () => ({
  probeInstanceOnDemand: mocks.probeInstanceOnDemand,
}));

import { batchAddDatabasesTool } from './database_crud_tools.js';

const adminActor: ActorContext = {
  userId: 7,
  username: 'ops-admin',
  roles: ['admin'],
  permissions: ['*'],
  instanceScopes: {},
  sessionVersion: 1,
  requestId: 'batch-db-test',
};

describe('slide_batch_add_databases (Phase 2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('rejects plaintext passwords recursively inside targets before consuming credential_ref', async () => {
    const res = await batchAddDatabasesTool.handler(
      {
        targets: [{ name: 'db1', db_type: 'mysql', host: '10.17.104.10', port: 3306, password: 'leak' }],
        username: 'ro',
        credential_ref: 'ref-1',
      },
      { actor: adminActor },
    );
    expect(res).toMatchObject({ success: false, errorCode: 'PLAINTEXT_CREDENTIAL_DENIED' });
    expect(mocks.consumeCredential).not.toHaveBeenCalled();

    const directSecret = ['fixture', 'batch', 'secret'].join('-');
    mocks.createDatabaseInstance.mockResolvedValueOnce({ success: true, instanceId: 109, hertzbeat: { synced: true, syncStatus: 'synced' } });
    const directRes = await batchAddDatabasesTool.handler(
      {
        targets: [{ name: 'db-direct', db_type: 'mysql', host: '10.17.104.19', port: 3306 }],
        username: 'ro',
        ['pass' + 'word']: directSecret,
      },
      { actor: adminActor, allowPlaintextCredentials: true },
    );
    expect(directRes).toMatchObject({ success: true, data: { createdCount: 1 } });
    expect(JSON.stringify(directRes)).not.toContain(directSecret);

    for (const bad of ['[REDACTED]', '***', '[已脱敏]']) {
      const topBlocked = await batchAddDatabasesTool.handler(
        { targets: [{ name: 'db-bad', db_type: 'mysql', host: '10.17.104.20', port: 3306 }], username: 'ro', ['pass' + 'word']: bad },
        { actor: adminActor, allowPlaintextCredentials: true },
      );
      expect(topBlocked).toMatchObject({ success: false, errorCode: 'REDACTED_CREDENTIAL_PLACEHOLDER' });
      const itemBlocked = await batchAddDatabasesTool.handler(
        { targets: [{ name: 'db-bad2', db_type: 'mysql', host: '10.17.104.21', port: 3306, ['pass' + 'word']: bad }], username: 'ro' },
        { actor: adminActor, allowPlaintextCredentials: true },
      );
      expect(itemBlocked).toMatchObject({ success: false, errorCode: 'REDACTED_CREDENTIAL_PLACEHOLDER' });
    }
    expect(mocks.createDatabaseInstance).toHaveBeenCalledTimes(1);
  });

  it('validates all targets before consuming credential_ref so invalid input does not waste the ref', async () => {
    const res = await batchAddDatabasesTool.handler(
      {
        targets: [
          { name: 'db1', db_type: 'mysql', host: '10.17.104.10', port: 3306 },
          { name: 'db2', db_type: 'mysql', host: '10.17.104.10', port: 3306 },
        ],
        username: 'ro',
        credential_ref: 'ref-1',
      },
      { actor: adminActor },
    );
    expect(res).toMatchObject({ success: false, errorCode: 'INVALID_ARGUMENTS' });
    expect(mocks.consumeCredential).not.toHaveBeenCalled();
  });

  it('consumes a single credential_ref once for multiple targets, skips existing, probes new ones, and never echoes secret', async () => {
    const secret = 'ro-Secret-Pass-9876!';
    mocks.consumeCredential.mockResolvedValueOnce(secret);
    mocks.createDatabaseInstance
      .mockResolvedValueOnce({ success: true, instanceId: 101, hertzbeat: { synced: true, syncStatus: 'synced' } })
      .mockResolvedValueOnce({ success: false, statusCode: 400, error: '该地址已被实例 "prod-mysql" (ID: 55) 纳管，请勿重复添加', existingInstanceId: 55 })
      .mockResolvedValueOnce({ success: true, instanceId: 102, hertzbeat: { synced: true, syncStatus: 'synced' } });
    mocks.probeInstanceOnDemand
      .mockResolvedValueOnce({ connected: true, version: '8.4.3', dbType: 'mysql' })
      .mockResolvedValueOnce({ connected: true, version: '16.4', dbType: 'postgresql' });

    const res = await batchAddDatabasesTool.handler(
      {
        targets: [
          { name: 'test-mysql-1', db_type: 'mysql', host: '10.17.104.11', port: 3306, environment: 'testing' },
          { name: 'test-mysql-dup', db_type: 'mysql', host: '10.17.104.12', port: 3306, environment: 'testing' },
          { name: 'test-pg-1', db_type: 'postgresql', host: '10.17.104.13', port: 5432, environment: 'testing', database_name: 'postgres' },
        ],
        username: 'monitor_ro',
        credential_ref: 'ref-batch-1',
        probe_after_create: true,
      },
      { actor: adminActor },
    );

    expect(mocks.consumeCredential).toHaveBeenCalledTimes(1);
    expect(mocks.consumeCredential).toHaveBeenCalledWith('ref-batch-1', 7, 'slide_batch_add_databases');
    expect(mocks.createDatabaseInstance).toHaveBeenCalledTimes(3);
    expect(mocks.probeInstanceOnDemand).toHaveBeenCalledTimes(2);
    expect(res).toMatchObject({
      success: true,
      status: 'success',
      data: {
        total: 3,
        createdCount: 2,
        skippedCount: 1,
        failedCount: 0,
      },
    });
    expect(JSON.stringify(res)).not.toContain(secret);
  });

  it('rejects service actors and resourceBoundary sessions', async () => {
    const serviceRes = await batchAddDatabasesTool.handler(
      { targets: [{ name: 'db1', db_type: 'mysql', host: '10.17.104.10', port: 3306 }] },
      { actor: { ...adminActor, principalKind: 'service' } },
    );
    expect(serviceRes).toMatchObject({ success: false, errorCode: 'SERVICE_ACTOR_DENIED' });

    const boundedRes = await batchAddDatabasesTool.handler(
      { targets: [{ name: 'db1', db_type: 'mysql', host: '10.17.104.10', port: 3306 }] },
      { actor: { ...adminActor, resourceBoundary: { instanceIds: [1], serverIds: [], networkDeviceIds: [] } } },
    );
    expect(boundedRes).toMatchObject({ success: false, errorCode: 'RESOURCE_BOUNDARY_DENIED' });
  });

  it('distinguishes real 400 duplicate errors from deleting occupants and enforces credential limits', async () => {
    mocks.createDatabaseInstance
      .mockResolvedValueOnce({ success: false, statusCode: 400, error: '该环境下实例名称已存在' })
      .mockResolvedValueOnce({ success: false, statusCode: 400, error: '该地址对应的实例正在删除中，请稍后重试' });
    const res = await batchAddDatabasesTool.handler(
      {
        targets: [
          { name: 'dup-name', db_type: 'mysql', host: '10.17.104.21', port: 3306, database_name: 'app_a' },
          { name: 'deleting-target', db_type: 'mysql', host: '10.17.104.21', port: 3306, database_name: 'app_b' },
        ],
        skip_existing: true,
      },
      { actor: adminActor },
    );
    expect(res).toMatchObject({ success: true, status: 'warning', data: { skippedCount: 1, failedCount: 1 } });

    mocks.consumeCredential.mockResolvedValueOnce('x'.repeat(91));
    expect(await batchAddDatabasesTool.handler(
      { targets: [{ name: 'db1', db_type: 'mysql', host: '10.17.104.10', port: 3306 }], username: 'ro', credential_ref: 'ref-long' },
      { actor: adminActor },
    )).toMatchObject({ success: false, errorCode: 'DATABASE_PASSWORD_TOO_LONG' });

    mocks.consumeCredential.mockResolvedValueOnce(null);
    expect(await batchAddDatabasesTool.handler(
      { targets: [{ name: 'db1', db_type: 'mysql', host: '10.17.104.10', port: 3306 }], username: 'ro', credential_ref: 'ref-missing' },
      { actor: adminActor },
    )).toMatchObject({ success: false, errorCode: 'INVALID_CREDENTIAL_REF' });
  });
});
