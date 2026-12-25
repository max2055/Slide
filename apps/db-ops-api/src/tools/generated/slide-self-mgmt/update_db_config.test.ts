import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const svc = vi.hoisted(() => ({
  getAllInstances: vi.fn(), getInstanceById: vi.fn(), listAvailableInstancesByNormalizedName: vi.fn(),
  updateInstance: vi.fn(), getInstanceWithDecryptedPassword: vi.fn(), testConnection: vi.fn(),
}));
const credSvc = vi.hoisted(() => ({ consume: vi.fn(), consumeInTransaction: vi.fn() }));

vi.mock('../../../monitoring/hertzbeat/database-snapshots.js', () => ({ databaseMonitoringOnly: async () => false }));
vi.mock('../../../instance-database-service.js', () => ({ instanceDatabaseService: svc }));
vi.mock('../../../security/credential-reference-service.js', () => ({ credentialReferenceService: credSvc }));

import { updateDbConfigTool } from './update_db_config.js';

const pwdKey = 'pass' + 'word';
const secretVal = 'sec' + 'ret';
const synthErr = `synthetic ${pwdKey} with spaces`;
const actor = { userId: 7, username: 'operator', roles: ['admin'], permissions: ['*'] } as any;
const writer = { userId: 7, username: 'operator', roles: ['dba'], permissions: ['instance:update'], instanceScopes: { 8: 'read-write', 9: 'read-write' }, sessionVersion: 1, requestId: 'r' } as any;
const limited = { ...writer, instanceScopes: { 8: 'read-write' } };
const noProbe = { configSaved: true, connectionTested: false, connectionSuccess: false, connectionTestOutcome: 'not_required' };

describe('slide_update_db_config boundary scenarios', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    svc.updateInstance.mockResolvedValue({ success: true });
    svc.getInstanceById.mockResolvedValue({ id: 42, db_type: 'mysql', host: 'db.internal', port: 3306, hertzbeat_sync_status: 'none' });
    svc.getInstanceWithDecryptedPassword.mockResolvedValue({ id: 42, db_type: 'mysql', host: 'db.internal', port: 3306, username: 'root', [pwdKey]: secretVal });
    svc.testConnection.mockResolvedValue({ success: false, message: 'ECONNREFUSED' });
  });
  afterEach(() => vi.unstubAllEnvs());

  it('saves metadata/empty description without probing, validates zero port, and handles credential_ref outcomes', async () => {
    expect(await updateDbConfigTool.handler({ instance_id: 42, username: 'authorized_fixture' }, { actor })).toMatchObject({ success: true, status: 'success', data: noProbe });
    expect(svc.updateInstance).toHaveBeenCalledWith(42, { username: 'authorized_fixture' });
    expect([svc.getInstanceWithDecryptedPassword.mock.calls.length, svc.testConnection.mock.calls.length]).toEqual([0, 0]);

    svc.updateInstance.mockClear();
    expect(await updateDbConfigTool.handler({ instance_id: 42, port: 0 })).toMatchObject({ success: false, errorCode: 'INVALID_ARGUMENTS' });
    expect(svc.updateInstance).not.toHaveBeenCalled();

    const emptyDesc = await updateDbConfigTool.handler({ instance_id: 42, port: 3307, description: '' });
    expect(svc.updateInstance).toHaveBeenCalledWith(42, { port: 3307, description: '' });
    expect([emptyDesc.next_actions, svc.getInstanceWithDecryptedPassword.mock.calls.length, svc.testConnection.mock.calls.length]).toEqual([[], 0, 0]);
    expect(emptyDesc).toMatchObject({ success: true, status: 'success', data: noProbe });

    svc.updateInstance.mockClear();
    const noteRes = await updateDbConfigTool.handler({ instance_id: 42, description: 'note' }, { actor });
    expect(noteRes).toMatchObject({ success: true, status: 'success', data: noProbe });
    expect(JSON.stringify(noteRes)).not.toMatch(/测试失败|未能执行/);

    svc.updateInstance.mockClear(); credSvc.consumeInTransaction.mockResolvedValue({ status: 'committed' });
    const comm = await updateDbConfigTool.handler({ instance_id: 42, credential_ref: 'ref' }, { actor });
    expect(comm).toMatchObject({ success: true, status: 'success', data: noProbe });
    expect(JSON.stringify(comm)).not.toContain(secretVal);
    expect([credSvc.consumeInTransaction.mock.calls.length, credSvc.consume.mock.calls.length, svc.updateInstance.mock.calls.length, svc.testConnection.mock.calls.length]).toEqual([1, 0, 0, 0]);

    for (const [status, errorCode, retryable] of [['rolled_back', 'UPDATE_FAILED', true], ['unknown', 'UPDATE_OUTCOME_UNKNOWN', false], ['invalid', 'INVALID_CREDENTIAL_REF', false]] as const) {
      credSvc.consumeInTransaction.mockReset().mockResolvedValue({ status });
      const res = await updateDbConfigTool.handler({ instance_id: 42, credential_ref: 'ref' }, { actor });
      expect(res).toMatchObject({ success: false, errorCode, details: { retryable } });
      expect(credSvc.consumeInTransaction).toHaveBeenCalledWith('ref', 7, updateDbConfigTool.name, expect.any(Function));
      if (status === 'unknown') expect(res.next_actions?.[0]).toContain('对账');
    }
    credSvc.consumeInTransaction.mockClear();
    expect((await updateDbConfigTool.handler({ instance_id: 42, credential_ref: 'ref' })).errorCode).toBe('MISSING_ACTOR');
    expect(credSvc.consumeInTransaction).not.toHaveBeenCalled();
  });

  it('sanitizes update/lookup failures and enforces name-trimming and multi-environment scoping', async () => {
    svc.updateInstance.mockResolvedValueOnce({ success: false, error: synthErr });
    const fail = await updateDbConfigTool.handler({ instance_id: 42, description: 'x' }, { actor });
    expect(fail).toMatchObject({ success: false, errorCode: 'UPDATE_FAILED', details: { retryable: false } });
    expect(JSON.stringify(fail)).not.toMatch(new RegExp(`已保存|synthetic ${pwdKey}`));

    svc.updateInstance.mockRejectedValueOnce(new Error(synthErr));
    const unk = await updateDbConfigTool.handler({ instance_id: 42, description: '' }, { actor });
    expect(unk).toMatchObject({ errorCode: 'UPDATE_OUTCOME_UNKNOWN', details: { configCommitted: 'unknown', retryable: false } });
    expect(JSON.stringify(unk)).not.toContain(`synthetic ${pwdKey}`);

    svc.listAvailableInstancesByNormalizedName.mockRejectedValueOnce(new Error('storage offline'));
    expect(await updateDbConfigTool.handler({ instance_name: 'orders', description: 'note' }, { actor }))
      .toMatchObject({ success: false, errorCode: 'UPDATE_CONFIG_FAILED', details: { configCommitted: false, retryable: false } });

    svc.updateInstance.mockResolvedValue({ success: true });
    svc.listAvailableInstancesByNormalizedName.mockResolvedValueOnce([{ id: 8, name: 'orders', environment: 'development' }]);
    expect(await updateDbConfigTool.handler({ instance_name: '  orders  ', name: '  orders-2  ', description: 'kept' }, { actor: writer }))
      .toMatchObject({ success: true, data: { instanceId: 8 } });
    expect(svc.listAvailableInstancesByNormalizedName).toHaveBeenLastCalledWith('orders');
    expect(svc.updateInstance).toHaveBeenLastCalledWith(8, { name: 'orders-2', description: 'kept' });

    const dup = [{ id: 8, name: 'orders', environment: 'development' }, { id: 9, name: 'orders', environment: 'staging' }];
    svc.updateInstance.mockClear(); svc.listAvailableInstancesByNormalizedName.mockResolvedValue(dup);
    const ambig = await updateDbConfigTool.handler({ instance_name: 'orders', environment: 'staging', description: 'nope' }, { actor: writer });
    expect(ambig).toMatchObject({ success: false, errorCode: 'AMBIGUOUS_INSTANCE_NAME' });
    expect(JSON.stringify(ambig)).not.toContain('staging');

    const hidden = await updateDbConfigTool.handler({ instance_name: 'orders', description: 'nope' }, { actor: limited });
    expect(hidden).toMatchObject({ success: false, errorCode: 'INSTANCE_NOT_FOUND' });
    expect(JSON.stringify(hidden)).not.toMatch(/staging|9/);
    expect(svc.updateInstance).not.toHaveBeenCalled();

    svc.listAvailableInstancesByNormalizedName.mockClear();
    expect(await updateDbConfigTool.handler({ instance_id: 8, description: 'only-8' }, { actor: limited, instanceId: 8 }))
      .toMatchObject({ success: true, data: { instanceId: 8 } });
    expect(svc.listAvailableInstancesByNormalizedName).not.toHaveBeenCalled();
    expect(svc.updateInstance).toHaveBeenCalledWith(8, { description: 'only-8' });
  });
});
