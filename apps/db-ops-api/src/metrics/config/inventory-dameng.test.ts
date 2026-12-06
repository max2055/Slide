import { randomBytes } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { databaseService, type DatabaseConnection } from '../../database-service.js';
import { dbConnection, encryptData } from '../../db-connection.js';
import { MysqlMetricStorage } from '../storage.js';
import { configurationInventory } from './inventory.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each([
  { description: 'matching live connection', stored: null, expected: '8.1.3.62' },
  { description: 'stored version', stored: '8.2.0', expected: '8.2.0' },
  { description: 'rotated credential', stored: null, password: 'different', expected: undefined },
  { description: 'edited target', stored: null, host: 'changed.invalid', expected: undefined },
  { description: 'disconnected driver', stored: null, disconnected: true, expected: undefined },
  { description: 'missing handshake', stored: null, handshake: '', expected: undefined },
  { description: 'replaced connection', stored: null, replaced: true, expected: undefined },
])('uses trusted Dameng version metadata for $description', async ({
  stored, expected, password = 'fixture', host = 'dameng.invalid', disconnected, handshake, replaced,
}) => {
  vi.stubEnv('ENCRYPTION_KEY', randomBytes(32).toString('hex'));
  const live: DatabaseConnection = {
    id: 7, name: 'fixture', db_type: 'dameng', connected: !disconnected, damengServerVersion: handshake ?? '8.1.3.62',
    config: { host: 'dameng.invalid', port: 5236, user: 'fixture', password: 'fixture' },
    pool: null, pgClient: null, oracleConnection: null, oraclePool: null, dmConnection: null,
  };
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
  if (stored || disconnected || handshake === '') expect(execute).toHaveBeenCalledTimes(1);
});
