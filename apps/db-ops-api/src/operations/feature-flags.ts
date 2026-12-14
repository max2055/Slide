import { OperationsError } from './contracts.js';

export interface OperationsFlags {
  context: boolean; cases: boolean; baselines: boolean; attention: boolean; plans: boolean; dispatch: boolean;
  /** Demo restart_demo_service action is retired by default (§9.1); only explicit test/opt-in enables new creation/dispatch. */
  allowDemoAction?: boolean;
}
const keys = { context: 'OPERATIONS_CONTEXT_ENABLED', cases: 'OPERATIONS_CASES_ENABLED',
  baselines: 'OPERATIONS_BASELINES_ENABLED', attention: 'OPERATIONS_ATTENTION_ENABLED',
  plans: 'OPERATIONS_ACTION_PLANS_ENABLED', dispatch: 'OPERATIONS_ACTION_DISPATCH_ENABLED',
  allowDemoAction: 'OPERATIONS_ALLOW_DEMO_ACTION' } as const;
/** Read at point of use, not module startup. P10 supplies live configuration.
 * Flags only gate new work; retained records, audit, receipt reconciliation and
 * read-only in-flight verification must remain available through their ACLs. */
export function operationsFlags(env: Readonly<Record<string, string | undefined>> = process.env): Readonly<OperationsFlags> {
  const enabled = (key: string): boolean => {
    const value = env[key];
    if (value === undefined || value === 'false') return false;
    if (value === 'true') return true;
    throw new Error('OPERATIONS_FLAG_INVALID');
  };
  const flags = Object.fromEntries(Object.entries(keys).map(([name, key]) => [name, enabled(key)])) as unknown as OperationsFlags;
  const stopNewDispatch = enabled('OPERATIONS_STOP_NEW_DISPATCH');
  flags.dispatch = flags.dispatch && flags.plans && !stopNewDispatch;
  // Demo restart_demo_service action is permanently retired outside isolated test
  // environments (§9.1). Production configuration can never re-enable creation or
  // dispatch; retained historical records remain read-only through their ACLs.
  const isTestEnv = (env.NODE_ENV ?? process.env.NODE_ENV) === 'test';
  flags.allowDemoAction = isTestEnv && Boolean(flags.allowDemoAction);
  return Object.freeze(flags);
}
export function assertOperationsEnabled(flags: Readonly<OperationsFlags>, feature: keyof OperationsFlags): void {
  if (flags[feature] !== true) throw new OperationsError('OPERATIONS_FEATURE_DISABLED');
}
export function assertDemoActionAllowed(flags: Readonly<OperationsFlags>, toolName: string): void {
  if (toolName !== 'restart_demo_service') return;
  if (process.env.NODE_ENV !== 'test' || flags.allowDemoAction === false) {
    throw new OperationsError('OPERATIONS_FEATURE_DISABLED');
  }
}
