import { OperationsError } from './contracts.js';

export interface OperationsFlags {
  cases: boolean;
}
const keys = { cases: 'OPERATIONS_CASES_ENABLED' } as const;

/** Read at point of use, not module startup. Flags only gate new writes;
 * retained records and read-only lookups remain protected through their ACLs. */
export function operationsFlags(env: Readonly<Record<string, string | undefined>> = process.env): Readonly<OperationsFlags> {
  const enabled = (key: string): boolean => {
    const value = env[key];
    if (value === undefined || value === 'false') return false;
    if (value === 'true') return true;
    throw new Error('OPERATIONS_FLAG_INVALID');
  };
  return Object.freeze({ cases: enabled(keys.cases) });
}

export function assertOperationsEnabled(flags: Readonly<OperationsFlags>, feature: keyof OperationsFlags): void {
  if (flags[feature] !== true) throw new OperationsError('OPERATIONS_FEATURE_DISABLED');
}
