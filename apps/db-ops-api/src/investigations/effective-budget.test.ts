import { describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../auth/actor-context.js';
import {
  CONSERVATIVE_PROFILE_LIMITS, InvestigationEffectiveBudgetError, InvestigationEffectiveBudgetService,
  admissionDomain, resolveAdmissionConfiguration, type InvestigationProviderCapacity,
} from './effective-budget.js';
import type { BudgetPolicy } from './budget-ledger.js';

const capability: InvestigationProviderCapacity = { model: 'deepseek-v4-flash', contextWindowTokens: 1_000_000, maxOutputTokens: 393_216, preferredOutputTokens: 393_216, source: 'configuration' };
const actor = { userId: 7, username: 'admin', roles: ['admin'], permissions: ['ai:view', 'config:manage'], sessionVersion: 1, instanceScopes: {}, requestId: 'request-1' } as ActorContext;
const runtime = { contextWindowTokens: 1_000_000, outputTokens: 393_216, summaryOutputTokens: 393_216, maxExecutionTokens: 1_000_000 };
const policy: BudgetPolicy = { maxConcurrent: 4, manualReserved: 1, maxPerResourceConcurrent: 2, maxAutomaticRequestsPerHour: 20, maxAutomaticTokensPerDay: 5_000_000, maxTotalTokensPerDay: 5_000_000 };
const input = (change: Partial<BudgetPolicy> = {}) => ({ expectedVersion: 0, runtime, profileLimits: CONSERVATIVE_PROFILE_LIMITS, admissionPolicy: { ...policy, ...change } });
const now = () => '2026-10-25T00:00:00.000Z';

function fixture(initial?: unknown, source: 'configuration' | 'conservative-fallback' = 'configuration') {
  let stored = initial === undefined ? undefined : typeof initial === 'string' ? initial : JSON.stringify(initial);
  const audits: unknown[][] = [];
  const conn = {
    beginTransaction: vi.fn(async () => {}), commit: vi.fn(async () => {}), rollback: vi.fn(async () => {}), release: vi.fn(),
    execute: vi.fn(async (sql: string, params: unknown[]) => {
      if (sql.includes('SELECT config_value')) return [stored === undefined ? [] : [{ config_value: stored }]];
      if (sql.includes('REPLACE INTO system_config')) { stored = String(params[1]); return [{}]; }
      if (sql.includes('INSERT INTO audit_log_entries')) { audits.push(params); return [{}]; }
      return [{}];
    }),
  };
  const pool = { execute: vi.fn(async () => [stored === undefined ? [] : [{ config_value: stored }]]), getConnection: vi.fn(async () => conn) };
  const service = new InvestigationEffectiveBudgetService(
    () => pool as any, async () => source === 'configuration' ? capability : { ...capability, maxOutputTokens: undefined, source },
    now, () => ({ domain: 'investigation-v1', policy }),
  );
  return { service, audits };
}

describe('investigation effective budget', () => {
  it('derives defaults/view, enforces conservative fallback, saves versioned audits, and rotates domain only on admission policy changes', async () => {
    const f0 = fixture();
    expect(await f0.service.defaults()).toMatchObject({ schemaVersion: 1, version: 0, runtime, profileLimits: CONSERVATIVE_PROFILE_LIMITS, admission: { revision: 1, policy }, updatedAt: now() });
    expect(await f0.service.view()).toMatchObject({ source: 'defaults', capabilityVerified: true, admission: { domain: 'investigation-v1', revision: 1, source: 'defaults' }, provider: { model: 'deepseek-v4-flash', contextWindowTokens: 1_000_000, maxOutputTokens: 393_216 } });

    const fb = fixture(undefined, 'conservative-fallback');
    expect((await fb.service.defaults()).runtime).toEqual({ contextWindowTokens: 8192, outputTokens: 4096, summaryOutputTokens: 4096, maxExecutionTokens: 1_000_000 });
    await expect(fb.service.save(actor, input())).rejects.toMatchObject({ code: 'INVESTIGATION_BUDGET_CAPABILITY_UNAVAILABLE' });

    const saved = await f0.service.save(actor, { ...input(), profileLimits: { ...CONSERVATIVE_PROFILE_LIMITS, deadlineMs: 600_000 } }, { clientIp: '127.0.0.1', userAgent: 'vitest' });
    expect(saved).toMatchObject({ version: 1, runtime, updatedBy: 7, updatedAt: now(), admission: { revision: 1, policy } });
    expect([f0.audits.length, f0.audits[0][1], f0.audits[0][2], f0.audits[0][3]]).toEqual([1, '7', 'admin', 'admin']);
    expect(JSON.parse(String(f0.audits[0][4]))).toMatchObject({ previousVersion: 0, version: 1, previous: null, next: { runtime, admission: { revision: 1, policy } }, rotation: null });

    const edited = await f0.service.save(actor, { ...input(), expectedVersion: 1, runtime: { ...runtime, contextWindowTokens: 500_000, outputTokens: 100_000, summaryOutputTokens: 100_000 } });
    expect(edited.admission?.revision).toBe(1);
    const view = await f0.service.view();
    expect(view).toMatchObject({ source: 'settings', admission: { domain: 'investigation-v1', revision: 1, source: 'settings' } });
    expect(view.effective.admission?.policy).toEqual(policy);

    const rotated = await f0.service.save(actor, { ...input({ maxTotalTokensPerDay: 8_000_000, maxAutomaticTokensPerDay: 8_000_000 }), expectedVersion: 2 });
    expect(rotated.admission).toMatchObject({ revision: 2, policy: { maxTotalTokensPerDay: 8_000_000 } });
    expect(JSON.parse(String(f0.audits[2][4])).rotation).toMatchObject({ previousRevision: 1, revision: 2, previousDomain: 'investigation-v1', domain: 'investigation-v1:v2' });
    expect([admissionDomain('investigation-v1', 3), admissionDomain('investigation-v1', 1)]).toEqual(['investigation-v1:v3', 'investigation-v1']);
  });

  it('rejects conflicts/invalid policies/over-capacity/corrupt docs and migrates legacy docs cleanly', async () => {
    const f = fixture();
    for (const [payload, code] of [
      [input({ manualReserved: 9 }), 'INVESTIGATION_BUDGET_POLICY_INVALID'],
      [input({ maxAutomaticTokensPerDay: 6_000_000 }), 'INVESTIGATION_BUDGET_POLICY_INVALID'],
      [{ ...input(), runtime: { ...runtime, maxExecutionTokens: 1_000_000 }, admissionPolicy: { ...policy, maxTotalTokensPerDay: 500_000, maxAutomaticTokensPerDay: 500_000 } }, 'INVESTIGATION_BUDGET_POLICY_INVALID'],
      [{ ...input(), runtime: { ...runtime, contextWindowTokens: 2_000_000 } }, 'INVESTIGATION_BUDGET_CONFIGURATION_INVALID'],
      [{ ...input(), runtime: { ...runtime, outputTokens: 393_217, summaryOutputTokens: 393_217 } }, 'INVESTIGATION_BUDGET_CAPABILITY_EXCEEDED'],
      [{ ...input(), runtime: { ...runtime, maxExecutionTokens: 500_000 } }, 'INVESTIGATION_BUDGET_CONFIGURATION_INVALID'],
    ] as const) await expect(f.service.save(actor, payload)).rejects.toMatchObject({ code });
    await expect(f.service.save(actor, { ...input(), runtime: { ...runtime, contextWindowTokens: 393_216, outputTokens: 393_216, summaryOutputTokens: 393_216 } })).rejects.toBeInstanceOf(InvestigationEffectiveBudgetError);
    expect(f.audits).toHaveLength(0);

    const noAdm = { schemaVersion: 1, version: 4, runtime, profileLimits: CONSERVATIVE_PROFILE_LIMITS, updatedAt: now() };
    const fNoAdm = fixture(noAdm);
    expect(resolveAdmissionConfiguration(noAdm as any, { domain: 'investigation-v1', policy })).toMatchObject({ domain: 'investigation-v1', revision: 1, source: 'defaults', policy });
    expect((await fNoAdm.service.get()).budget.admission).toEqual({ revision: 1, policy });
    await expect(fNoAdm.service.save(actor, { ...input(), expectedVersion: 3 })).rejects.toMatchObject({ code: 'INVESTIGATION_BUDGET_CONFLICT' });
    expect(fNoAdm.audits).toHaveLength(0);
    expect((await fNoAdm.service.save(actor, { ...input(), expectedVersion: 4 })).admission?.revision).toBe(1);

    const legacyCost = { schemaVersion: 1, version: 3, runtime, profileLimits: CONSERVATIVE_PROFILE_LIMITS, admission: { revision: 2, policy: { ...policy, maxCostMicrosPerDay: 10_000_000 } }, updatedAt: now() };
    const fLeg = fixture(legacyCost);
    const loaded = await fLeg.service.get();
    expect([loaded.source, loaded.budget.admission, 'maxCostMicrosPerDay' in loaded.budget.admission!.policy]).toEqual(['settings', { revision: 2, policy }, false]);
    expect(resolveAdmissionConfiguration(loaded.budget, { domain: 'investigation-v1', policy })).toEqual({ domain: 'investigation-v1:v2', revision: 2, source: 'settings', policy });
    expect((await fLeg.service.save(actor, { ...input(), expectedVersion: 3, runtime: { ...runtime, outputTokens: 100_000, summaryOutputTokens: 100_000 } })).admission).toEqual({ revision: 2, policy });
    expect(JSON.parse(String(fLeg.audits[0][4])).rotation).toBeNull();
    expect((await fLeg.service.save(actor, { ...input({ maxAutomaticTokensPerDay: 4_000_000 }), expectedVersion: 4 })).admission?.revision).toBe(3);
    expect(JSON.parse(String(fLeg.audits[1][4])).rotation).toMatchObject({ previousRevision: 2, revision: 3, previousDomain: 'investigation-v1:v2', domain: 'investigation-v1:v3' });

    const persisted = { schemaVersion: 1, version: 2, runtime, profileLimits: CONSERVATIVE_PROFILE_LIMITS, admission: { revision: 2, policy }, updatedAt: now() };
    await expect(fixture(persisted).service.get()).resolves.toMatchObject({ source: 'settings', budget: persisted });
    await expect(fixture('{"schemaVersion":1,"version":2}').service.get()).rejects.toMatchObject({ code: 'INVESTIGATION_BUDGET_CONFIGURATION_INVALID' });
  });
});
