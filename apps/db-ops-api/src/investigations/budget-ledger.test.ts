import { describe, expect, it } from 'vitest';
import { measuredBudget, MysqlInvestigationBudgetLedger, type BudgetPolicy } from './budget-ledger.js';
import { INVESTIGATION_PROFILES } from './profiles.js';

const testBudgetPolicy: BudgetPolicy = { maxConcurrent: 4, manualReserved: 1, maxPerResourceConcurrent: 2,
  maxAutomaticRequestsPerHour: 20, maxAutomaticTokensPerDay: 1_000_000, maxTotalTokensPerDay: 2_000_000 };

describe('budget token usage accounting', () => {
  it('counts cached input as an input subset without monetary conversion', () => {
    expect(measuredBudget({ inputTokens: 100, cachedInputTokens: 40, outputTokens: 20 })).toEqual({ tokens: 120 });
    expect(measuredBudget({ inputTokens: 1_000, cachedInputTokens: 400, outputTokens: 200 })).toEqual({ tokens: 1_200 });
  });
  it('keeps actual zero token usage explicit and distinct from invalid inputs', () => {
    expect(measuredBudget({ inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 })).toEqual({ tokens: 0 });
  });
  it.each([
    { inputTokens: -1, cachedInputTokens: 0, outputTokens: 1 },
    { inputTokens: 1, cachedInputTokens: 2, outputTokens: 1 },
    { inputTokens: 1.5, cachedInputTokens: 0, outputTokens: 1 },
    { inputTokens: NaN, cachedInputTokens: 0, outputTokens: 1 },
    { inputTokens: Number.MAX_SAFE_INTEGER, cachedInputTokens: 0, outputTokens: 1 },
  ])('rejects invalid or unmeasurable usage %j', usage => {
    expect(() => measuredBudget(usage)).toThrow('BUDGET_INPUT_INVALID');
  });
  it.each([{ maxConcurrent: 0 }, { manualReserved: 5 },
    { maxTotalTokensPerDay: 100 }, { maxAutomaticRequestsPerHour: 0 }])('fails closed for invalid policy %j', change => {
    expect(() => new MysqlInvestigationBudgetLedger(() => null, { ...testBudgetPolicy, ...change })).toThrow('BUDGET_INPUT_INVALID');
  });
  it('rejects legacy monetary fields on new reservations', async () => {
    const ledger = new MysqlInvestigationBudgetLedger(() => null, testBudgetPolicy);
    const base = { requestId: '00000000-0000-0000-0000-000000000001', operationId: 'op-1', domain: 'test',
      mode: 'manual' as const, profile: INVESTIGATION_PROFILES.ops, reserveTokens: 1_000 };
    await expect(ledger.reserve({ ...base, reserveCostMicros: 1_000 } as any))
      .rejects.toMatchObject({ code: 'BUDGET_INPUT_INVALID' });
    await expect(ledger.reserve({ ...base, prices: { input: 1, cachedInput: 1, output: 1 } } as any))
      .rejects.toMatchObject({ code: 'BUDGET_INPUT_INVALID' });
  });
  it('does not silently operate without durable storage', async () => {
    await expect(new MysqlInvestigationBudgetLedger(() => null, testBudgetPolicy).read('00000000-0000-0000-0000-000000000001'))
      .rejects.toMatchObject({ code: 'BUDGET_STORE_UNAVAILABLE' });
  });
});
