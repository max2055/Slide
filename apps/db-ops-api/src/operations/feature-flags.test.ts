import { describe, expect, it } from 'vitest';
import { operationsFlags, assertOperationsEnabled } from './feature-flags.js';

describe('operations feature gates', () => {
  it('defaults closed and rejects ambiguous configuration', () => {
    expect(operationsFlags({})).toEqual({ cases: false });
    expect(() => operationsFlags({ OPERATIONS_CASES_ENABLED: 'yes' })).toThrow('OPERATIONS_FLAG_INVALID');
    expect(() => assertOperationsEnabled(operationsFlags({}), 'cases')).toThrow('OPERATIONS_FEATURE_DISABLED');
  });

  it('enables knowledge cases only when explicitly set to true', () => {
    expect(operationsFlags({ OPERATIONS_CASES_ENABLED: 'true' })).toEqual({ cases: true });
    expect(() => assertOperationsEnabled(operationsFlags({ OPERATIONS_CASES_ENABLED: 'true' }), 'cases')).not.toThrow();
  });
});
