import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { ModelCapabilities } from '@slide/agent-core';
import type { ActorContext } from '../auth/actor-context.js';
import { dbConnection } from '../db-connection.js';
import { llmDatabaseService } from '../llm-database-service.js';
import { resolveSceneModel } from '../llm/scene-routing.js';
import { configuredModelCapabilities } from '../adapter/llm-provider-factory.js';
import {
  InvestigationAdmissionPolicySchema, InvestigationProfileLimitsSchema, InvestigationRuntimeAllocationSchema,
  type InvestigationAdmissionPolicy, type InvestigationProfileLimits, type InvestigationRuntimeAllocation,
} from './effective-budget-contracts.js';
import { investigationBudgetConfiguration, type InvestigationBudgetConfiguration } from './budget-configuration.js';
import type { BudgetPolicy } from './budget-ledger.js';

export { INVESTIGATION_EFFECTIVE_BUDGET_LIMITS, InvestigationAdmissionPolicySchema, InvestigationProfileLimitsSchema, InvestigationRuntimeAllocationSchema } from './effective-budget-contracts.js';
export type { InvestigationAdmissionPolicy, InvestigationProfileLimits, InvestigationRuntimeAllocation } from './effective-budget-contracts.js';

const strict = { additionalProperties: false } as const;
const at = () => Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{3})?Z$' });
const int = (min: number, max: number) => Type.Integer({ minimum: min, maximum: max });
export const INVESTIGATION_EFFECTIVE_BUDGET_KEY = 'investigation.effective_budget.v1';

const StoredAdmissionPolicySchema = Type.Object({
  maxConcurrent: int(1, 64), manualReserved: int(0, 64), maxPerResourceConcurrent: int(1, 64),
  maxAutomaticRequestsPerHour: int(1, 1_000), maxAutomaticTokensPerDay: int(1, 1_000_000_000),
  maxTotalTokensPerDay: int(1, 1_000_000_000), maxCostMicrosPerDay: Type.Optional(int(1, 1_000_000_000_000)),
}, strict);
const StoredBudgetSchema = Type.Object({
  schemaVersion: Type.Literal(1), version: int(1, Number.MAX_SAFE_INTEGER),
  runtime: InvestigationRuntimeAllocationSchema, profileLimits: InvestigationProfileLimitsSchema,
  admission: Type.Optional(Type.Object({ revision: int(1, Number.MAX_SAFE_INTEGER), policy: StoredAdmissionPolicySchema }, strict)),
  updatedAt: at(), updatedBy: Type.Optional(int(1, Number.MAX_SAFE_INTEGER)),
}, strict);
export const InvestigationEffectiveAdmissionSchema = Type.Object({ revision: int(1, Number.MAX_SAFE_INTEGER), policy: InvestigationAdmissionPolicySchema }, strict);
export const InvestigationEffectiveBudgetSchema = Type.Object({
  schemaVersion: Type.Literal(1), version: int(1, Number.MAX_SAFE_INTEGER),
  runtime: InvestigationRuntimeAllocationSchema, profileLimits: InvestigationProfileLimitsSchema,
  admission: Type.Optional(InvestigationEffectiveAdmissionSchema), updatedAt: at(), updatedBy: Type.Optional(int(1, Number.MAX_SAFE_INTEGER)),
}, strict);
export const InvestigationEffectiveBudgetInputSchema = Type.Object({
  expectedVersion: int(0, Number.MAX_SAFE_INTEGER), runtime: InvestigationRuntimeAllocationSchema,
  profileLimits: InvestigationProfileLimitsSchema, admissionPolicy: InvestigationAdmissionPolicySchema,
}, strict);

export type InvestigationEffectiveAdmission = Static<typeof InvestigationEffectiveAdmissionSchema>;
export type InvestigationEffectiveBudget = Static<typeof InvestigationEffectiveBudgetSchema>;
export type InvestigationEffectiveBudgetInput = Static<typeof InvestigationEffectiveBudgetInputSchema>;
export interface InvestigationProviderCapacity { model: string; contextWindowTokens: number; maxOutputTokens?: number; preferredOutputTokens?: number; source: ModelCapabilities['source']; }
export interface InvestigationEffectiveBudgetView {
  schemaVersion: 1; source: 'settings' | 'defaults'; effective: InvestigationEffectiveBudget; defaults: InvestigationEffectiveBudget;
  provider: InvestigationProviderCapacity | null; capabilityVerified: boolean;
  admission: { domain: string; revision: number; source: 'settings' | 'defaults' };
}
export interface InvestigationAdmissionConfiguration { domain: string; policy: BudgetPolicy; revision: number; source: 'settings' | 'defaults'; }
export interface EffectiveBudgetAuditContext { clientIp?: string; userAgent?: string; }
export type EffectiveBudgetErrorCode =
  | 'INVESTIGATION_BUDGET_CONFIGURATION_INVALID' | 'INVESTIGATION_BUDGET_POLICY_INVALID'
  | 'INVESTIGATION_BUDGET_CAPABILITY_UNAVAILABLE' | 'INVESTIGATION_BUDGET_CAPABILITY_EXCEEDED'
  | 'INVESTIGATION_BUDGET_CONFLICT' | 'INVESTIGATION_BUDGET_UNAVAILABLE';
export class InvestigationEffectiveBudgetError extends Error {
  constructor(readonly code: EffectiveBudgetErrorCode) { super(code); this.name = 'InvestigationEffectiveBudgetError'; }
}

const invalid = () => new InvestigationEffectiveBudgetError('INVESTIGATION_BUDGET_CONFIGURATION_INVALID');
const CONSERVATIVE_RUNTIME: InvestigationRuntimeAllocation = Object.freeze({ contextWindowTokens: 8192, outputTokens: 4096, summaryOutputTokens: 4096, maxExecutionTokens: 1_000_000 });
export const CONSERVATIVE_PROFILE_LIMITS: InvestigationProfileLimits = Object.freeze({ deadlineMs: 600_000, maxToolCalls: 36, maxProviderAttempts: 8, maxRows: 200, maxBytes: 128_000, maxWindowMs: 3_600_000 });

function defaultRuntime(cap?: InvestigationProviderCapacity): InvestigationRuntimeAllocation {
  if (!cap || cap.source === 'conservative-fallback' || cap.maxOutputTokens === undefined) return { ...CONSERVATIVE_RUNTIME };
  const window = Math.min(cap.contextWindowTokens, 1_000_000), output = Math.max(1, Math.min(cap.maxOutputTokens, 1_000_000, window - 1025));
  return { contextWindowTokens: window, outputTokens: output, summaryOutputTokens: output, maxExecutionTokens: 1_000_000 };
}
const admissionPolicyFrom = (p: BudgetPolicy | Static<typeof StoredAdmissionPolicySchema>): InvestigationAdmissionPolicy => ({
  maxConcurrent: p.maxConcurrent, manualReserved: p.manualReserved, maxPerResourceConcurrent: p.maxPerResourceConcurrent,
  maxAutomaticRequestsPerHour: p.maxAutomaticRequestsPerHour, maxAutomaticTokensPerDay: p.maxAutomaticTokensPerDay, maxTotalTokensPerDay: p.maxTotalTokensPerDay,
});
const defaultAdmission = (p: BudgetPolicy): InvestigationEffectiveAdmission => ({ revision: 1, policy: admissionPolicyFrom(p) });

export function admissionDomain(base: string, revision: number): string {
  const domain = revision <= 1 ? base : `${base}:v${revision}`;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(domain)) throw invalid();
  return domain;
}
export function resolveAdmissionConfiguration(stored: InvestigationEffectiveBudget | undefined, base: InvestigationBudgetConfiguration = investigationBudgetConfiguration()): InvestigationAdmissionConfiguration {
  const adm = stored?.admission;
  return adm ? { domain: admissionDomain(base.domain, adm.revision), policy: { ...adm.policy }, revision: adm.revision, source: 'settings' }
    : { domain: base.domain, policy: { ...base.policy }, revision: 1, source: 'defaults' };
}
const withAdmission = (b: InvestigationEffectiveBudget, base: BudgetPolicy) => b.admission ? b : { ...b, admission: defaultAdmission(base) };
export const defaultEffectiveBudget = (cap?: InvestigationProviderCapacity, now = new Date().toISOString(), base: BudgetPolicy = investigationBudgetConfiguration().policy): InvestigationEffectiveBudget =>
  ({ schemaVersion: 1, version: 0, runtime: defaultRuntime(cap), profileLimits: { ...CONSERVATIVE_PROFILE_LIMITS }, admission: defaultAdmission(base), updatedAt: now });

function assertRelations(rt: InvestigationRuntimeAllocation, adm?: InvestigationEffectiveAdmission) {
  if (rt.contextWindowTokens < Math.max(rt.outputTokens, rt.summaryOutputTokens) + 1024 || rt.maxExecutionTokens < rt.contextWindowTokens) throw invalid();
  if (!adm) return;
  const p = adm.policy;
  if (p.manualReserved > p.maxConcurrent || p.maxAutomaticTokensPerDay > p.maxTotalTokensPerDay || rt.maxExecutionTokens > p.maxTotalTokensPerDay) {
    throw new InvestigationEffectiveBudgetError('INVESTIGATION_BUDGET_POLICY_INVALID');
  }
}
export function assertEffectiveBudget(value: unknown): InvestigationEffectiveBudget {
  if (!Value.Check(StoredBudgetSchema, value)) throw invalid();
  const s = value as Static<typeof StoredBudgetSchema>;
  const budget: InvestigationEffectiveBudget = {
    schemaVersion: s.schemaVersion, version: s.version, runtime: { ...s.runtime }, profileLimits: { ...s.profileLimits },
    ...(s.admission ? { admission: { revision: s.admission.revision, policy: admissionPolicyFrom(s.admission.policy) } } : {}),
    updatedAt: s.updatedAt, ...(s.updatedBy !== undefined ? { updatedBy: s.updatedBy } : {}),
  };
  assertRelations(budget.runtime, budget.admission);
  return budget;
}
export function assertEffectiveBudgetInput(value: unknown): InvestigationEffectiveBudgetInput {
  if (!Value.Check(InvestigationEffectiveBudgetInputSchema, value)) throw invalid();
  const input = value as InvestigationEffectiveBudgetInput;
  assertRelations(input.runtime, { revision: 1, policy: input.admissionPolicy });
  return input;
}
function assertCapability(rt: InvestigationRuntimeAllocation, cap?: InvestigationProviderCapacity) {
  if (!cap || cap.source === 'conservative-fallback' || cap.maxOutputTokens === undefined) throw new InvestigationEffectiveBudgetError('INVESTIGATION_BUDGET_CAPABILITY_UNAVAILABLE');
  if (rt.contextWindowTokens > cap.contextWindowTokens || rt.outputTokens > cap.maxOutputTokens || rt.summaryOutputTokens > cap.maxOutputTokens) throw new InvestigationEffectiveBudgetError('INVESTIGATION_BUDGET_CAPABILITY_EXCEEDED');
}
async function resolveProviderCapacity(): Promise<InvestigationProviderCapacity | undefined> {
  const { provider, model } = await resolveSceneModel(llmDatabaseService, 'fault_diagnosis', { requiresFunctionCall: true });
  const c = configuredModelCapabilities(provider, model);
  return { model, contextWindowTokens: c.contextWindowTokens, maxOutputTokens: c.maxOutputTokens, preferredOutputTokens: c.preferredOutputTokens, source: c.source };
}
const parseStored = (v: unknown): InvestigationEffectiveBudget => { try { return assertEffectiveBudget(typeof v === 'string' ? JSON.parse(v) : v); } catch { throw invalid(); } };

export class InvestigationEffectiveBudgetService {
  constructor(private readonly poolProvider: () => Pool | null = () => dbConnection.getPool(),
    private readonly capabilityResolver: () => Promise<InvestigationProviderCapacity | undefined> = resolveProviderCapacity,
    private readonly now: () => string = () => new Date().toISOString(),
    private readonly baseConfiguration: () => InvestigationBudgetConfiguration = investigationBudgetConfiguration) {}

  private async capability(safe: boolean): Promise<InvestigationProviderCapacity | undefined> {
    try { return await this.capabilityResolver(); } catch (e) { if (safe) return undefined; throw e; }
  }
  async defaults(): Promise<InvestigationEffectiveBudget> { return defaultEffectiveBudget(await this.capability(true), this.now(), this.baseConfiguration().policy); }
  async readStored(): Promise<InvestigationEffectiveBudget | undefined> { const p = this.poolProvider(); return p ? this.readStoredFrom(p) : undefined; }
  async readStoredFrom(c: { execute: (sql: string, values?: any) => Promise<any> }): Promise<InvestigationEffectiveBudget | undefined> {
    const [rows] = await c.execute('SELECT config_value FROM system_config WHERE config_key = ?', [INVESTIGATION_EFFECTIVE_BUDGET_KEY]);
    return rows.length ? parseStored(rows[0].config_value) : undefined;
  }
  async get(): Promise<{ budget: InvestigationEffectiveBudget; source: 'settings' | 'defaults' }> {
    const stored = await this.readStored(), base = this.baseConfiguration();
    return stored ? { budget: withAdmission(stored, base.policy), source: 'settings' } : { budget: await this.defaults(), source: 'defaults' };
  }
  async view(): Promise<InvestigationEffectiveBudgetView> {
    const base = this.baseConfiguration(), [stored, cap] = await Promise.all([this.readStored(), this.capability(true)]);
    const defaults = defaultEffectiveBudget(cap, this.now(), base.policy), active = resolveAdmissionConfiguration(stored, base);
    return {
      schemaVersion: 1, source: stored ? 'settings' : 'defaults', effective: stored ? withAdmission(stored, base.policy) : defaults, defaults, provider: cap ?? null,
      capabilityVerified: !!cap && cap.source !== 'conservative-fallback' && cap.maxOutputTokens !== undefined,
      admission: { domain: active.domain, revision: active.revision, source: active.source },
    };
  }
  async save(actor: ActorContext, input: unknown, context: EffectiveBudgetAuditContext = {}): Promise<InvestigationEffectiveBudget> {
    const parsed = assertEffectiveBudgetInput(input), pool = this.poolProvider();
    if (!pool) throw new InvestigationEffectiveBudgetError('INVESTIGATION_BUDGET_UNAVAILABLE');
    const c = await pool.getConnection();
    try { await c.beginTransaction(); const saved = await this.saveInTransaction(c, actor, parsed, context); await c.commit(); return saved; }
    catch (e) { await c.rollback(); throw e; }
    finally { c.release(); }
  }
  async saveInTransaction(c: PoolConnection, actor: ActorContext, input: unknown, context: EffectiveBudgetAuditContext = {}, cap?: InvestigationProviderCapacity): Promise<InvestigationEffectiveBudget> {
    const parsed = assertEffectiveBudgetInput(input);
    const [rows] = await c.execute<RowDataPacket[]>('SELECT config_value FROM system_config WHERE config_key = ? FOR UPDATE', [INVESTIGATION_EFFECTIVE_BUDGET_KEY]);
    const prev = rows.length ? parseStored(rows[0].config_value) : undefined;
    if (parsed.expectedVersion !== (prev?.version ?? 0)) throw new InvestigationEffectiveBudgetError('INVESTIGATION_BUDGET_CONFLICT');
    const runtimeChanged = !prev || !isDeepStrictEqual(prev.runtime, parsed.runtime);
    const verified = runtimeChanged ? cap ?? await this.capability(false) : undefined;
    if (runtimeChanged) assertCapability(parsed.runtime, verified);
    const base = this.baseConfiguration(), prevAdm = prev?.admission ?? defaultAdmission(base.policy);
    const rotated = !isDeepStrictEqual(prevAdm.policy, parsed.admissionPolicy);
    const admission: InvestigationEffectiveAdmission = { revision: rotated ? prevAdm.revision + 1 : prevAdm.revision, policy: { ...parsed.admissionPolicy } };
    const budget: InvestigationEffectiveBudget = { schemaVersion: 1, version: (prev?.version ?? 0) + 1, runtime: { ...parsed.runtime }, profileLimits: { ...parsed.profileLimits }, admission, updatedAt: this.now(), updatedBy: actor.userId };
    await c.execute(`REPLACE INTO system_config (config_key, config_value, value_type, updated_by) VALUES (?, ?, 'json', ?)`, [INVESTIGATION_EFFECTIVE_BUDGET_KEY, JSON.stringify(budget), actor.userId]);
    const audited = cap ?? verified ?? await this.capability(true);
    await c.execute(`INSERT INTO audit_log_entries (id, event_type, level, user_id, username, user_role, action, resource_type, resource_id, details_json, client_ip, user_agent, result, timestamp_ms)
      VALUES (?, 'config_change', 'info', ?, ?, ?, 'investigation.effective_budget.update', 'investigation_budget', 'effective_budget_v1', ?, ?, ?, 'success', ?)`,
      [randomUUID(), String(actor.userId), actor.username, actor.roles[0] ?? null, JSON.stringify({
        previousVersion: prev?.version ?? 0, version: budget.version,
        previous: prev ? { runtime: prev.runtime, profileLimits: prev.profileLimits, admission: prev.admission ?? null } : null,
        next: { runtime: budget.runtime, profileLimits: budget.profileLimits, admission: budget.admission },
        rotation: rotated ? { previousRevision: prevAdm.revision, revision: admission.revision, previousDomain: admissionDomain(base.domain, prevAdm.revision), domain: admissionDomain(base.domain, admission.revision) } : null,
        provider: audited ? { model: audited.model, contextWindowTokens: audited.contextWindowTokens, maxOutputTokens: audited.maxOutputTokens, source: audited.source } : null,
      }), context.clientIp ?? null, context.userAgent ?? null, Date.now()]);
    return budget;
  }
}

export const investigationEffectiveBudget = new InvestigationEffectiveBudgetService();
