import { beforeEach, expect, it, vi } from 'vitest';
import type { DatabaseConnection } from '../../database-service.js';
import { trialDatabaseTransport } from './database-transport.js';
import { databaseReads } from '../database/catalog.js';

const native = vi.hoisted(() => ({ open: vi.fn(), authorize: vi.fn(), version: vi.fn() }));
vi.mock('../../security/database-target-policy.js', () => ({ authorizeDatabaseTarget: native.authorize }));
vi.mock('../../dameng-server-version.js', () => ({ getDamengServerVersion: native.version }));
vi.mock('../../resources/instance-access-lifecycle.js', () => ({ instanceAccessLifecycle: {
  track: (_id: number, run: () => unknown) => run(), assertAvailable: async () => {},
  ownTemporary: (_id: number, close: () => unknown) => close,
} }));
vi.mock('dmdb', () => ({ default: { getConnection: native.open } }));

beforeEach(() => {
  vi.resetAllMocks();
  native.authorize.mockResolvedValue({ address: '192.0.2.7', port: 5236 });
});

it.each(['oracle', 'dameng'] as const)('MAX-237 review: %s default factory retains counter lifecycle across temporary sessions', async engine => {
  const execute = vi.fn(async (sql: string) => ({ rows: sql === 'SET TRANSACTION READ ONLY' ? []
    : [['42', '2026-11-02 08:00:00', 'native-instance', ...(engine === 'oracle' ? ['CDB$ROOT'] : [])]] }));
  const close = vi.fn(async () => {});
  const open = vi.fn(async () => ({ execute, close }));
  native.open.mockImplementation(open);
  const connection = { id: 901, db_type: engine, config: {}, oraclePool: engine === 'oracle' ? { getConnection: open } : null } as unknown as DatabaseConnection;
  const sql = databaseReads.find(r => r.engine === engine && r.name === 'transactions')!.sql;
  const first = await (trialDatabaseTransport(connection) as any).counterQuery({ sql, timeout: 1000 });
  const second = await (trialDatabaseTransport(connection) as any).counterQuery({ sql, timeout: 1000 });
  expect(first.counter).toEqual(second.counter);
  expect(open).toHaveBeenCalledTimes(2); expect(close).toHaveBeenCalledTimes(2);
  expect(execute.mock.calls.map(c => c[0]).filter(s => s === 'SET TRANSACTION READ ONLY')).toHaveLength(2);
  execute.mockRejectedValueOnce(Object.assign(Error('denied'), { code: 'ORA-01031' }));
  await expect((trialDatabaseTransport(connection) as any).counterQuery({ sql, timeout: 1000 })).rejects.toMatchObject({ code: 'ORA-01031' });
  expect(close).toHaveBeenCalledTimes(3); expect(execute).toHaveBeenCalledTimes(5);
});

it.each([
  { description: 'same address and session version', address: '192.0.2.7', sessionVersion: '8.1.3.62', allowed: true },
  { description: 'same hostname and a changed address', address: '192.0.2.8', sessionVersion: '8.1.3.62', allowed: false },
  { description: 'same address and a different session version', address: '192.0.2.7', sessionVersion: '8.2.0.0', allowed: false },
  { description: 'same address and no session version', address: '192.0.2.7', sessionVersion: undefined, allowed: false },
])('MAX-738: gates Dameng trial SQL on $description', async ({ address, sessionVersion, allowed }) => {
  const execute = vi.fn(async () => ({ rows: [] }));
  const close = vi.fn(async () => {});
  native.authorize.mockResolvedValue({ address, port: 5236 });
  native.open.mockResolvedValue({ execute, close });
  native.version.mockReturnValue(sessionVersion);
  const connection = { id: 901, db_type: 'dameng', config: { host: 'dameng.invalid', port: 5236 },
    damengHandshakeAddress: '192.0.2.7', damengServerVersion: '8.1.3.62' } as DatabaseConnection;
  const transport = trialDatabaseTransport(connection, undefined,
    { address: '192.0.2.7', version: '8.1.3.62', isConnected: () => true });
  if (transport.method !== 'sql') throw new Error('Expected a SQL transport');
  const query = transport.pool.query({ sql: 'SELECT 1 FROM DUAL', timeout: 1000 });

  if (allowed) {
    await query;
    expect(execute.mock.calls).toEqual([['SET TRANSACTION READ ONLY'], ['SELECT 1 FROM DUAL']]);
  } else {
    await expect(query).rejects.toThrow('connection_error');
    expect(execute).not.toHaveBeenCalled();
  }
  if (address === connection.damengHandshakeAddress) {
    expect(native.open).toHaveBeenCalledWith(expect.objectContaining({ connectString: '192.0.2.7:5236' }));
    expect(close).toHaveBeenCalledOnce();
  } else {
    expect(native.open).not.toHaveBeenCalled();
  }
});
