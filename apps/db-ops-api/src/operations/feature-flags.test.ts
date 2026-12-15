import { describe, expect, it } from 'vitest';
import { operationsFlags, assertOperationsEnabled, assertDemoActionAllowed } from './feature-flags.js';

describe('operations feature gates', () => {
  it('defaults closed and rejects ambiguous configuration', () => {
    expect(operationsFlags({})).toEqual({ context: false, cases: false, baselines: false, attention: false,
      plans: false, dispatch: false, allowDemoAction: false });
    expect(() => operationsFlags({ OPERATIONS_ACTION_DISPATCH_ENABLED: 'yes' })).toThrow('OPERATIONS_FLAG_INVALID');
    expect(() => operationsFlags({ OPERATIONS_STOP_NEW_DISPATCH: 'yes' })).toThrow('OPERATIONS_FLAG_INVALID');
    expect(() => assertOperationsEnabled(operationsFlags({}), 'dispatch')).toThrow('OPERATIONS_FEATURE_DISABLED');
  });
  it('dispatch requires the plan gate and stop is independent of retained evidence', () => {
    const env = { OPERATIONS_ACTION_PLANS_ENABLED: 'true', OPERATIONS_ACTION_DISPATCH_ENABLED: 'true' };
    expect(operationsFlags(env).dispatch).toBe(true);
    expect(operationsFlags({ ...env, OPERATIONS_ACTION_PLANS_ENABLED: 'false' }).dispatch).toBe(false);
    expect(operationsFlags({ ...env, OPERATIONS_STOP_NEW_DISPATCH: 'true' })).toMatchObject({ plans: true, dispatch: false });
  });
  it('locks restart_demo_service strictly to isolated test environments even when OPERATIONS_ALLOW_DEMO_ACTION=true', () => {
    expect(operationsFlags({ NODE_ENV: 'production', OPERATIONS_ALLOW_DEMO_ACTION: 'true' }).allowDemoAction).toBe(false);
    expect(operationsFlags({ NODE_ENV: 'development', OPERATIONS_ALLOW_DEMO_ACTION: 'true' }).allowDemoAction).toBe(false);
    expect(operationsFlags({ NODE_ENV: '', OPERATIONS_ALLOW_DEMO_ACTION: 'true' }).allowDemoAction).toBe(false);
    expect(operationsFlags({ NODE_ENV: 'test', OPERATIONS_ALLOW_DEMO_ACTION: 'true' }).allowDemoAction).toBe(true);
    expect(() => assertDemoActionAllowed(
      operationsFlags({ NODE_ENV: 'production', OPERATIONS_ALLOW_DEMO_ACTION: 'true' }),
      'restart_demo_service',
    )).toThrow('OPERATIONS_FEATURE_DISABLED');
    const baseFlags = { context: false, cases: false, baselines: false, attention: false, plans: true, dispatch: true };
    // Omitted (undefined) and false must both fail closed even when NODE_ENV=test.
    expect(() => assertDemoActionAllowed(baseFlags, 'restart_demo_service')).toThrow('OPERATIONS_FEATURE_DISABLED');
    expect(() => assertDemoActionAllowed({ ...baseFlags, allowDemoAction: undefined }, 'restart_demo_service'))
      .toThrow('OPERATIONS_FEATURE_DISABLED');
    expect(() => assertDemoActionAllowed({ ...baseFlags, allowDemoAction: false }, 'restart_demo_service'))
      .toThrow('OPERATIONS_FEATURE_DISABLED');
    expect(() => assertDemoActionAllowed({ ...baseFlags, allowDemoAction: true }, 'restart_demo_service')).not.toThrow();
    expect(() => assertDemoActionAllowed(baseFlags, 'other_future_tool')).not.toThrow();
    const originalNodeEnv = process.env.NODE_ENV;
    try {
      for (const nonTestEnv of ['production', 'development', '']) {
        process.env.NODE_ENV = nonTestEnv;
        expect(() => assertDemoActionAllowed({ ...baseFlags, allowDemoAction: true }, 'restart_demo_service'))
          .toThrow('OPERATIONS_FEATURE_DISABLED');
      }
      delete process.env.NODE_ENV;
      expect(() => assertDemoActionAllowed({ ...baseFlags, allowDemoAction: true }, 'restart_demo_service'))
        .toThrow('OPERATIONS_FEATURE_DISABLED');
    } finally {
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
    }
  });
});
