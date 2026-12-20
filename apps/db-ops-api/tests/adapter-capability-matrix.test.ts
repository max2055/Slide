import { describe, expect, it } from 'vitest';
import {
  assertCreatableDatabaseType,
  getAdapterCapability,
  listAdapterCapabilities,
  type AdapterCapability,
  type CapabilityState,
  type DatabaseType,
} from '../src/adapters/capability-matrix.js';

const expectedAllVerified: Record<AdapterCapability, CapabilityState> = {
  connect: 'verified',
  query: 'verified',
  explain: 'verified',
  metrics: 'verified',
  health: 'verified',
  alerts: 'verified',
  reports: 'verified',
  writeApproval: 'verified',
};

describe('adapter capability matrix', () => {
  it('is exhaustive and reflects verified vs declared states per engine', () => {
    expect(listAdapterCapabilities()).toHaveLength(7);

    const expectedImplemented: ReadonlyArray<{
      dbType: DatabaseType;
      driver: string;
      state: CapabilityState;
      capabilities: Record<AdapterCapability, CapabilityState>;
    }> = [
      {
        dbType: 'mysql',
        driver: 'mysql2',
        state: 'verified',
        capabilities: expectedAllVerified,
      },
      {
        dbType: 'postgresql',
        driver: 'pg',
        state: 'verified',
        capabilities: expectedAllVerified,
      },
      {
        dbType: 'oracle',
        driver: 'oracledb',
        state: 'declared',
        capabilities: {
          ...expectedAllVerified,
          alerts: 'declared',
          reports: 'declared',
        },
      },
      {
        dbType: 'dameng',
        driver: 'dmdb',
        state: 'declared',
        capabilities: {
          ...expectedAllVerified,
          reports: 'declared',
        },
      },
    ];

    for (const expected of expectedImplemented) {
      const row = getAdapterCapability(expected.dbType);
      expect(row).toMatchObject({
        dbType: expected.dbType,
        driver: expected.driver,
        state: expected.state,
        creatable: true,
        capabilities: expected.capabilities,
      });
      // Row-level state may only be 'verified' when every single capability cell is 'verified'.
      const allCellsVerified = Object.values(row!.capabilities).every((cell) => cell === 'verified');
      expect(row!.state === 'verified').toBe(allCellsVerified);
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
