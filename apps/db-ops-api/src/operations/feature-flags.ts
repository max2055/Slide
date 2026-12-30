import { OperationsError } from './contracts.js';

export interface OperationsFlags {
  cases: boolean;
}
const keys = { cases: 'OPERATIONS_CASES_ENABLED' } as const;

/** Read at point of use, not module startup. Trusted ops knowledge cases are enabled
 * by default; set OPERATIONS_CASES_ENABLED=false to disable new API work while keeping
 * governed withdrawals and direct detail lookups protected through their ACLs. */
export function operationsFlags(env: Readonly<Record<string, string | undefined>> = process.env): Readonly<OperationsFlags> {
  const enabled = (key: string): boolean => {
    const value = env[key];
    if (value === undefined || value === 'true') return true;
    if (value === 'false') return false;
    throw new Error('OPERATIONS_FLAG_INVALID');
  };
  return Object.freeze({ cases: enabled(keys.cases) });
}

export function assertOperationsEnabled(flags: Readonly<OperationsFlags>, feature: keyof OperationsFlags): void {
  if (flags[feature] !== true) throw new OperationsError('OPERATIONS_FEATURE_DISABLED');
}
