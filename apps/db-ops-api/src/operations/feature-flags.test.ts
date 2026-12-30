import { describe, expect, it } from 'vitest';
import { operationsFlags, assertOperationsEnabled } from './feature-flags.js';

describe('operations feature gates', () => {
  it('defaults enabled, honors explicit false, and rejects ambiguous configuration', () => {
    expect(operationsFlags({})).toEqual({ cases: true });
    expect(() => assertOperationsEnabled(operationsFlags({}), 'cases')).not.toThrow();
    expect(operationsFlags({ OPERATIONS_CASES_ENABLED: 'false' })).toEqual({ cases: false });
    expect(() => assertOperationsEnabled(operationsFlags({ OPERATIONS_CASES_ENABLED: 'false' }), 'cases')).toThrow('OPERATIONS_FEATURE_DISABLED');
    expect(() => operationsFlags({ OPERATIONS_CASES_ENABLED: 'yes' })).toThrow('OPERATIONS_FLAG_INVALID');
  });

  it('accepts explicit true for knowledge cases', () => {
    expect(operationsFlags({ OPERATIONS_CASES_ENABLED: 'true' })).toEqual({ cases: true });
    expect(() => assertOperationsEnabled(operationsFlags({ OPERATIONS_CASES_ENABLED: 'true' }), 'cases')).not.toThrow();
  });
});
