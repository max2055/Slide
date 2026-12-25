import { describe, expect, it, vi } from 'vitest';
import { authorizeDatabaseTarget, DatabaseTargetPolicyError } from './database-target-policy.js';

const lookup = async (hostname: string) => {
  const entries: Record<string, string[]> = {
    'db.internal.example': ['10.20.30.40'],
    'mixed.internal.example': ['10.20.30.40', '127.0.0.1'],
    'public.example': ['203.0.113.10'],
    'metadata.example': ['169.254.169.254'],
  };
  if (!entries[hostname]) throw new Error('not found');
  return entries[hostname].map(address => ({ address }));
};

describe('database target policy', () => {
  it('authorizes allowed private, public, and non-standard port targets', async () => {
    await expect(authorizeDatabaseTarget({ host: 'db.internal.example', port: 3306, dbType: 'mysql' }, { allowedCidrs: '10.20.0.0/16', lookup }))
      .resolves.toEqual({ hostname: 'db.internal.example', address: '10.20.30.40', port: 3306 });
    await expect(authorizeDatabaseTarget({ host: 'public.example', port: 3306, dbType: 'mysql' }, { lookup }))
      .resolves.toMatchObject({ address: '203.0.113.10', port: 3306 });
    for (const production of [false, true]) {
      await expect(authorizeDatabaseTarget({ host: '10.20.30.40', port: 3308, dbType: 'mysql' }, { allowedCidrs: '10.20.0.0/16', production }))
        .resolves.toMatchObject({ port: 3308 });
    }
  });

  it.each([
    [{ host: 'localhost', port: 3306, dbType: 'mysql' }, 'DB_TARGET_INVALID_HOST'],
    [{ host: '127.0.0.1', port: 3306, dbType: 'mysql' }, 'DB_TARGET_ADDRESS_DENIED'],
    [{ host: '169.254.169.254', port: 3306, dbType: 'mysql' }, 'DB_TARGET_ADDRESS_DENIED'],
    [{ host: 'db.internal.example', port: 0, dbType: 'mysql' }, 'DB_TARGET_INVALID_PORT'],
    [{ host: 'mixed.internal.example', port: 3306, dbType: 'mysql' }, 'DB_TARGET_ADDRESS_DENIED'],
    [{ host: 'missing.example', port: 3306, dbType: 'mysql' }, 'DB_TARGET_DNS_FAILED'],
  ])('rejects an unauthorized target with a stable reason code', async (target, reasonCode) => {
    await expect(authorizeDatabaseTarget(target, { allowedCidrs: '10.20.0.0/16', lookup }))
      .rejects.toMatchObject({ name: DatabaseTargetPolicyError.name, reasonCode });
  });

  it('reports an unresolved database target within five seconds', async () => {
    vi.useFakeTimers();
    try {
      const assertion = expect(authorizeDatabaseTarget({ host: 'unresolved.example', port: 5236, dbType: 'dameng' }, { lookup: () => new Promise(() => undefined) }))
        .rejects.toMatchObject({ reasonCode: 'DB_TARGET_DNS_FAILED' });
      await vi.advanceTimersByTimeAsync(5_000);
      await assertion;
    } finally { vi.useRealTimers(); }
  });

  it('enforces managed loopback boundaries across non-production and production', async () => {
    await expect(authorizeDatabaseTarget({ host: 'localhost', port: 3306, dbType: 'mysql' },
      { allowedCidrs: '10.20.0.0/16', allowManagedLoopback: true, production: false, lookup: async () => [{ address: '::1' }, { address: '127.0.0.1' }] }))
      .resolves.toMatchObject({ address: '127.0.0.1' });
    await expect(authorizeDatabaseTarget({ host: '127.0.0.1', port: 3306, dbType: 'mysql' },
      { allowedCidrs: '127.0.0.0/8', allowedPorts: [3306], allowManagedLoopback: true, production: true }))
      .rejects.toMatchObject({ reasonCode: 'DB_TARGET_ADDRESS_DENIED' });
    const prodLookup = vi.fn(async () => [{ address: '127.0.0.1' }]);
    await expect(authorizeDatabaseTarget({ host: 'localhost', port: 3306, dbType: 'mysql' },
      { allowManagedLoopback: true, production: true, lookup: prodLookup })).rejects.toMatchObject({ reasonCode: 'DB_TARGET_INVALID_HOST' });
    expect(prodLookup).not.toHaveBeenCalled();
    await expect(authorizeDatabaseTarget({ host: '::1', port: 5432, dbType: 'postgresql' },
      { allowManagedLoopback: true, production: false })).resolves.toMatchObject({ address: '::1', port: 5432 });
    await expect(authorizeDatabaseTarget({ host: '::1', port: 5432, dbType: 'postgresql' },
      { allowManagedLoopback: true, production: true })).rejects.toMatchObject({ reasonCode: 'DB_TARGET_ADDRESS_DENIED' });
    for (const production of [false, true]) {
      await expect(authorizeDatabaseTarget({ host: '169.254.169.254', port: 3306, dbType: 'mysql' },
        { allowManagedLoopback: true, production })).rejects.toMatchObject({ reasonCode: 'DB_TARGET_ADDRESS_DENIED' });
    }
    await expect(authorizeDatabaseTarget({ host: 'localhost', port: 3306, dbType: 'mysql' },
      { allowManagedLoopback: true, production: false, lookup: async () => [{ address: '127.0.0.1' }, { address: '192.0.2.1' }] }))
      .rejects.toMatchObject({ reasonCode: 'DB_TARGET_ADDRESS_DENIED' });
  });
});
