import { describe, expect, it } from 'vitest';
import {
  assertCreatableDatabaseType, getAdapterCapability, listAdapterCapabilities,
  type AdapterCapability, type CapabilityState, type DatabaseType,
} from '../src/adapters/capability-matrix.js';

const expectedAllVerified: Record<AdapterCapability, CapabilityState> = {
  connect: 'verified', query: 'verified', explain: 'verified', metrics: 'verified',
  health: 'verified', alerts: 'verified', reports: 'verified', writeApproval: 'verified',
};

describe('adapter capability matrix', () => {
  it('is exhaustive and reflects verified vs declared states per engine', () => {
    expect(listAdapterCapabilities()).toHaveLength(7);
    const implemented: ReadonlyArray<[DatabaseType, string]> = [
      ['mysql', 'mysql2'], ['postgresql', 'pg'], ['oracle', 'oracledb'], ['dameng', 'dmdb'],
    ];
    for (const [dbType, driver] of implemented) {
      const row = getAdapterCapability(dbType);
      expect(row).toMatchObject({ dbType, driver, state: 'verified', creatable: true, capabilities: expectedAllVerified });
      expect(row!.state === 'verified').toBe(Object.values(row!.capabilities).every(cell => cell === 'verified'));
    }
    for (const dbType of ['mongodb', 'redis', 'elasticsearch'] as const) {
      expect(getAdapterCapability(dbType)).toMatchObject({ dbType, driver: null, state: 'unsupported', creatable: false });
    }
  });

  it('rejects unsupported and unknown database types at the common creation boundary', () => {
    for (const dbType of ['redis', 'mongodb', 'elasticsearch', 'made-up']) {
      expect(() => assertCreatableDatabaseType(dbType)).toThrow(`DATABASE_TYPE_UNSUPPORTED:${dbType}`);
    }
  });
});
