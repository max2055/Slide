import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const instanceService = vi.hoisted(() => ({
  getInstanceWithDecryptedPassword: vi.fn(),
  testConnection: vi.fn(),
  formatDatabaseConnectionError: vi.fn(),
}));
const databaseService = vi.hoisted(() => ({ getConnection: vi.fn() }));
const credentialService = vi.hoisted(() => ({ consume: vi.fn() }));

vi.mock('../../../instance-database-service.js', () => ({
  instanceDatabaseService: instanceService,
  formatDatabaseConnectionError: instanceService.formatDatabaseConnectionError,
}));
vi.mock('../../../database-service.js', () => ({ databaseService }));
vi.mock('../../../security/credential-reference-service.js', () => ({ credentialReferenceService: credentialService }));

import { testConnectionTool } from './test_connection.js';

const actor = { userId: 7, username: 'operator', roles: ['admin'], permissions: ['*'] } as any;

describe('slide_test_connection boundary scenarios', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    databaseService.getConnection.mockReturnValue(null);
    instanceService.testConnection.mockResolvedValue({ success: true });
    instanceService.formatDatabaseConnectionError.mockReturnValue('用户名或密码错误');
  });

  afterEach(() => vi.unstubAllEnvs());

  it.each([
    { instance_id: 42 },
    { db_type: 'mysql', host: 'db.internal', port: 3306, username: 'root', credential_ref: 'cred-1' },
    { host: 'db.internal' },
    { instance_id: 1, host: 'db.internal', port: 3306, db_type: 'mysql', username: 'root', credential_ref: 'cred-1' },
  ])('always blocks legacy connection probes before loading or consuming credentials', async args => {
    expect(await testConnectionTool.handler(args, { actor })).toMatchObject({
      success: false,
      errorCode: 'DATABASE_INVESTIGATION_ONLY',
    });
    expect(databaseService.getConnection).not.toHaveBeenCalled();
    expect(instanceService.getInstanceWithDecryptedPassword).not.toHaveBeenCalled();
    expect(credentialService.consume).not.toHaveBeenCalled();
    expect(instanceService.testConnection).not.toHaveBeenCalled();
  });

  it('still rejects plaintext passwords explicitly', async () => {
    expect(await testConnectionTool.handler({ instance_id: 42, password: 'secret' }, { actor })).toMatchObject({
      success: false,
      errorCode: 'PLAINTEXT_CREDENTIAL_DENIED',
    });
  });

  it('strips retired non-creatable database types from db_type enum', () => {
    expect((testConnectionTool.parameters.properties as any).db_type.enum).toEqual([
      'mysql',
      'postgresql',
      'oracle',
      'dameng',
    ]);
  });
});
