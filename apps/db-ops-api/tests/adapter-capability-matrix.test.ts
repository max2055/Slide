import { describe, expect, it } from 'vitest';
import {
  assertCreatableDatabaseType,
  getAdapterCapability,
  listAdapterCapabilities,
  type DatabaseType,
} from '../src/adapters/capability-matrix.js';

const expectedDirectVerified = {
  connect: 'verified',
  query: 'verified',
  explain: 'verified',
  metrics: 'declared',
  health: 'declared',
  alerts: 'declared',
  reports: 'declared',
  writeApproval: 'verified',
} as const;

describe('adapter capability matrix', () => {
  it('is exhaustive and marks only implemented adapters creatable', () => {
    expect(listAdapterCapabilities()).toHaveLength(7);
    for (const [dbType, driver] of [
      ['mysql', 'mysql2'],
      ['postgresql', 'pg'],
      ['oracle', 'oracledb'],
      ['dameng', 'dmdb'],
    ] as const satisfies ReadonlyArray<readonly [DatabaseType, string]>) {
      expect(getAdapterCapability(dbType)).toMatchObject({
        dbType,
        driver,
        state: 'declared',
        creatable: true,
        capabilities: expectedDirectVerified,
      });
    }
    for (const dbType of ['mongodb', 'redis', 'elasticsearch'] as const) {
      expect(getAdapterCapability(dbType)).toMatchObject({
        dbType,
        driver: null,
        state: 'unsupported',
        creatable: false,
      });
    }
  });

  it('rejects unsupported and unknown database types at the common creation boundary', () => {
    expect(() => assertCreatableDatabaseType('redis')).toThrow('DATABASE_TYPE_UNSUPPORTED:redis');
    expect(() => assertCreatableDatabaseType('mongodb')).toThrow('DATABASE_TYPE_UNSUPPORTED:mongodb');
    expect(() => assertCreatableDatabaseType('elasticsearch')).toThrow('DATABASE_TYPE_UNSUPPORTED:elasticsearch');
    expect(() => assertCreatableDatabaseType('made-up')).toThrow('DATABASE_TYPE_UNSUPPORTED:made-up');
  });
});
