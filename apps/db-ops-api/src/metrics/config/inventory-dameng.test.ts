import { randomBytes } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { databaseService, type DatabaseConnection } from '../../database-service.js';
import { dbConnection, encryptData } from '../../db-connection.js';
import { authorizeDatabaseTarget } from '../../security/database-target-policy.js';
import { MysqlMetricStorage } from '../storage.js';
import { configurationInventory } from './inventory.js';

vi.mock('../../security/database-target-policy.js', () => ({ authorizeDatabaseTarget: vi.fn() }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each([
  { description: 'matching live connection', stored: null, expected: '8.1.3.62' },
  { description: 'stored version', stored: '8.2.0', expected: '8.2.0' },
  { description: 'rotated credential', stored: null, password: 'different', expected: undefined },
  { description: 'edited target', stored: null, host: 'changed.invalid', expected: undefined },
  { description: 'same hostname on another authorized address', stored: null, address: '192.0.2.8', expected: undefined },
  { description: 'target no longer authorized', stored: null, denied: true, expected: undefined },
  { description: 'handshake without a known address', stored: null, missingAddress: true, expected: undefined },
  { description: 'disconnected driver', stored: null, disconnected: true, expected: undefined },
  { description: 'missing handshake', stored: null, handshake: '', expected: undefined },
  { description: 'replaced connection', stored: null, replaced: true, expected: undefined },
])('uses trusted Dameng version metadata for $description', async ({
  stored, expected, password = 'fixture', host = 'dameng.invalid', disconnected, handshake, replaced,
  address = '192.0.2.7', missingAddress, denied,
}) => {
  vi.stubEnv('ENCRYPTION_KEY', randomBytes(32).toString('hex'));
  const live: DatabaseConnection = {
    id: 7, name: 'fixture', db_type: 'dameng', connected: !disconnected, damengServerVersion: handshake ?? '8.1.3.62',
    damengHandshakeAddress: missingAddress ? undefined : '192.0.2.7',
    config: { host: 'dameng.invalid', port: 5236, user: 'fixture', password: 'fixture' },
    pool: null, pgClient: null, oracleConnection: null, oraclePool: null, dmConnection: null,
  };
  const authorize = vi.mocked(authorizeDatabaseTarget);
  authorize.mockReset();
  if (denied) authorize.mockRejectedValue(new Error('DB_TARGET_ADDRESS_DENIED'));
  else authorize.mockResolvedValue({ hostname: host, address, port: 5236 });
  vi.spyOn(databaseService, 'getConnection').mockReturnValueOnce(live).mockReturnValue(replaced ? null : live);
  vi.spyOn(MysqlMetricStorage.prototype, 'inventory').mockResolvedValue({ attributes: {
    'db.version': { value: 'stale', observed_at: '2026-01-01T00:00:00.000Z', source: 'old-observation' },
  } } as never);
  const execute = vi.fn()
    .mockResolvedValueOnce([[{ db_type: 'dameng', db_version: stored }]])
    .mockResolvedValueOnce([[{ host, port: 5236, username: 'fixture', database_name: null,
      password_encrypted: encryptData(password) }]]);
  vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute } as never);

  const result = await configurationInventory({ type: 'instance', id: 7 });
  expect(result.attributes['db.version']?.value).toBe(expected);
  if (expected) expect(result.attributes['db.version']?.source).toBe(stored ? 'resource_configuration' : 'connection_handshake');
  if (stored || disconnected || handshake === '' || missingAddress) expect(execute).toHaveBeenCalledTimes(1);
  if (password !== 'fixture') expect(authorize).not.toHaveBeenCalled();
});
