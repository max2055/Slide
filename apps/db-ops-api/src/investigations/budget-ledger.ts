import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { OutboxService, type TransactionConnection, type TransactionPool } from '../workflows/outbox-service.js';
import { validateInvestigationProfile, type InvestigationProfile } from './contracts.js';
import { taskExecutionConfiguration, readExecutionAllocation, type FrozenExecutionAllocation, type TaskExecutionConfiguration } from './execution-allocation.js';
import { investigationProfileHash } from './profiles.js';

export interface BudgetPolicy {
  maxConcurrent: number; manualReserved: number; maxPerResourceConcurrent: number;
  maxAutomaticRequestsPerHour: number; maxAutomaticTokensPerDay: number; maxTotalTokensPerDay: number;
}
export interface LegacyBudgetPolicy extends BudgetPolicy { currency: string; maxCostMicrosPerDay: number; }
export const AUTOMATIC_ALERT_RESERVE_TOKENS = 32_000;
export interface BudgetUsage { inputTokens: number; cachedInputTokens: number; outputTokens: number; }
export interface BudgetReservationInput {
  requestId: string; operationId: string; domain: string; mode: 'automatic' | 'manual';
  profile: Readonly<InvestigationProfile>; reserveTokens: number; executionAllocation?: FrozenExecutionAllocation;
}
export type BudgetState = 'reserved' | 'sent' | 'unknown' | 'settled' | 'cancelled';
export interface BudgetReservation {
  id: string; requestId: string; operationId: string; domain: string; state: BudgetState;
  reservedTokens: number; chargedTokens: number; usage: BudgetUsage | null;
}
export type BudgetSuppression = 'GLOBAL_CONCURRENCY' | 'MANUAL_CAPACITY_RESERVED' | 'RESOURCE_CONCURRENCY'
  | 'REQUEST_ACTIVE' | 'REQUEST_TOKEN_LIMIT' | 'REQUEST_ATTEMPT_LIMIT' | 'AUTOMATIC_FREQUENCY' | 'AUTOMATIC_DAILY_TOKENS' | 'TOTAL_DAILY_TOKENS';
export type BudgetAdmission = { accepted: true; reused: boolean; reservation: BudgetReservation } | { accepted: false; reason: BudgetSuppression };
export class BudgetLedgerError extends Error {
  constructor(readonly code: 'BUDGET_INPUT_INVALID' | 'BUDGET_CONFLICT' | 'BUDGET_POLICY_CONFLICT'
    | 'BUDGET_REQUEST_INVALID' | 'BUDGET_NOT_FOUND' | 'BUDGET_TRANSITION_INVALID' | 'BUDGET_STORE_UNAVAILABLE') { super(code); }
}

const invalid = () => new BudgetLedgerError('BUDGET_INPUT_INVALID');
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const ACTIVE_SQL = "('reserved','sent','unknown')";
const integer = (v: unknown, min = 0): v is number => Number.isSafeInteger(v) && Number(v) >= min;
const key = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && Buffer.byteLength(v) <= 128;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const json = <T>(v: T | string): T => typeof v === 'string' ? JSON.parse(v) : v;
const exactNumber = (v: unknown): number => { const n = Number(v); if (!integer(n)) throw new BudgetLedgerError('BUDGET_STORE_UNAVAILABLE'); return n; };
const POLICY_KEYS = ['maxConcurrent', 'manualReserved', 'maxPerResourceConcurrent', 'maxAutomaticRequestsPerHour', 'maxAutomaticTokensPerDay', 'maxTotalTokensPerDay'] as const;
const LEGACY_POLICY_KEYS = ['currency', ...POLICY_KEYS, 'maxCostMicrosPerDay'] as const;
const LEGACY_RESERVATION_KEYS = new Set(['requestId', 'operationId', 'domain', 'mode', 'profile', 'reserveTokens', 'reserveCostMicros', 'prices', 'executionAllocation']);
const select = async (c: Pick<TransactionConnection, 'execute'>, sql: string, values: unknown[] = []) => (await c.execute(sql, values) as [RowDataPacket[], unknown])[0];

export function budgetUsage(u: BudgetUsage): BudgetUsage {
  if (!u || ![u.inputTokens, u.cachedInputTokens, u.outputTokens].every(v => integer(v)) || u.cachedInputTokens > u.inputTokens || !integer(u.inputTokens + u.outputTokens)) throw invalid();
  return { inputTokens: u.inputTokens, cachedInputTokens: u.cachedInputTokens, outputTokens: u.outputTokens };
}
export function measuredBudget(u: BudgetUsage): { tokens: number } { const v = budgetUsage(u); return { tokens: v.inputTokens + v.outputTokens }; }

function policySnapshot(p: BudgetPolicy): BudgetPolicy {
  if (!p || ![p.maxConcurrent, p.maxPerResourceConcurrent, p.maxAutomaticRequestsPerHour, p.maxAutomaticTokensPerDay, p.maxTotalTokensPerDay].every(v => integer(v, 1))
    || !integer(p.manualReserved) || p.manualReserved > p.maxConcurrent || p.maxAutomaticTokensPerDay > p.maxTotalTokensPerDay) throw invalid();
  return {
    maxConcurrent: p.maxConcurrent, manualReserved: p.manualReserved, maxPerResourceConcurrent: p.maxPerResourceConcurrent,
    maxAutomaticRequestsPerHour: p.maxAutomaticRequestsPerHour, maxAutomaticTokensPerDay: p.maxAutomaticTokensPerDay, maxTotalTokensPerDay: p.maxTotalTokensPerDay,
  };
}

export function parseStoredDomainPolicy(value: unknown): { policy: BudgetPolicy; legacy: LegacyBudgetPolicy | null } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>, keys = Object.keys(r);
  const isCurr = keys.length === POLICY_KEYS.length && POLICY_KEYS.every(f => Object.hasOwn(r, f));
  const isLeg = keys.length === LEGACY_POLICY_KEYS.length && LEGACY_POLICY_KEYS.every(f => Object.hasOwn(r, f));
  if (!isCurr && !isLeg) return null;
  let tokenPolicy: BudgetPolicy;
  try { tokenPolicy = policySnapshot(r as unknown as BudgetPolicy); } catch { return null; }
  if (!isLeg) return { policy: tokenPolicy, legacy: null };
  if (typeof r.currency !== 'string' || !/^[A-Z]{3}$/.test(r.currency) || !integer(r.maxCostMicrosPerDay, 1)) return null;
  return { policy: tokenPolicy, legacy: { currency: r.currency, ...tokenPolicy, maxCostMicrosPerDay: r.maxCostMicrosPerDay } };
}

export function domainPolicyMatches(row: { policy_hash: string; policy_snapshot: unknown }, expected: BudgetPolicy): boolean {
  const p = parseStoredDomainPolicy(json(row.policy_snapshot));
  return Boolean(p && isDeepStrictEqual(p.policy, expected) && row.policy_hash === hash(p.legacy ?? p.policy));
}
export function verifiedLegacyDomainPolicy(row: { policy_hash: string; policy_snapshot: unknown } | undefined, expected: BudgetPolicy): LegacyBudgetPolicy | undefined {
  if (!row) return undefined;
  const p = parseStoredDomainPolicy(json(row.policy_snapshot));
  return p?.legacy && isDeepStrictEqual(p.policy, expected) && row.policy_hash === hash(p.legacy) ? p.legacy : undefined;
}
export async function loadVerifiedLegacyDomainPolicy(c: Pick<TransactionConnection, 'execute'>, domain: string, expected: BudgetPolicy): Promise<LegacyBudgetPolicy | undefined> {
  if (!key(domain)) return undefined;
  const [row] = await select(c, 'SELECT policy_hash, policy_snapshot FROM investigation_budget_domains WHERE domain_key = ?', [domain]);
  return verifiedLegacyDomainPolicy(row as { policy_hash: string; policy_snapshot: unknown } | undefined, expected);
}

function reservationInput(input: BudgetReservationInput, limit?: number): BudgetReservationInput {
  const raw = input as BudgetReservationInput & { reserveCostMicros?: unknown; prices?: unknown };
  if (!input || raw.reserveCostMicros !== undefined || raw.prices !== undefined || !uuid.test(input.requestId) || !key(input.operationId) || !key(input.domain)
    || !['automatic', 'manual'].includes(input.mode) || !validateInvestigationProfile(input.profile).ok || !integer(input.reserveTokens, 1)
    || input.reserveTokens > (limit ?? input.profile.budget.maxTokens) || Object.values(input.profile.budget).some(v => !integer(v, 1))) throw invalid();
  return {
    requestId: input.requestId, operationId: input.operationId, domain: input.domain, mode: input.mode,
    profile: structuredClone(input.profile), reserveTokens: input.reserveTokens, ...(input.executionAllocation ? { executionAllocation: input.executionAllocation } : {}),
  };
}

function verifyExistingCommandHash(existing: RowDataPacket, input: BudgetReservationInput): string {
  const curHash = hash(input);
  if (existing.command_hash === curHash) return curHash;
  const stored = json<Record<string, unknown>>(existing.reservation_snapshot);
  if (!stored || typeof stored !== 'object' || Array.isArray(stored) || !Object.hasOwn(stored, 'reserveCostMicros')
    || Object.keys(stored).some(f => !LEGACY_RESERVATION_KEYS.has(f)) || !integer(stored.reserveCostMicros, 1)
    || stored.requestId !== input.requestId || stored.operationId !== input.operationId || stored.domain !== input.domain || stored.mode !== input.mode
    || !isDeepStrictEqual(stored.profile, input.profile) || stored.reserveTokens !== input.reserveTokens
    || !isDeepStrictEqual(stored.executionAllocation ?? undefined, input.executionAllocation ?? undefined)) throw new BudgetLedgerError('BUDGET_CONFLICT');
  let prices: { input: number; cachedInput: number; output: number } | undefined;
  if (stored.prices !== undefined) {
    const rp = stored.prices as Record<string, unknown>;
    if (!rp || typeof rp !== 'object' || Array.isArray(rp) || Object.keys(rp).length !== 3 || !integer(rp.input) || !integer(rp.cachedInput) || !integer(rp.output)) throw new BudgetLedgerError('BUDGET_CONFLICT');
    prices = { input: rp.input, cachedInput: rp.cachedInput, output: rp.output };
  }
  const legacyHash = hash({
    requestId: input.requestId, operationId: input.operationId, domain: input.domain, mode: input.mode, profile: input.profile,
    reserveTokens: input.reserveTokens, reserveCostMicros: stored.reserveCostMicros, ...(prices ? { prices } : {}),
    ...(input.executionAllocation ? { executionAllocation: input.executionAllocation } : {}),
  });
  if (existing.command_hash !== legacyHash) throw new BudgetLedgerError('BUDGET_CONFLICT');
  return legacyHash;
}

const record = (row: RowDataPacket): BudgetReservation => ({
  id: row.id, requestId: row.request_id, operationId: row.operation_id.toString(), domain: row.domain_key.toString(), state: row.state,
  reservedTokens: exactNumber(row.reserved_tokens), chargedTokens: exactNumber(row.charged_tokens),
  usage: row.usage_snapshot == null ? null : json(row.usage_snapshot),
});

export class MysqlInvestigationBudgetLedger {
  private readonly policy: BudgetPolicy;
  private readonly taskExecution?: Readonly<TaskExecutionConfiguration>;
  constructor(private readonly poolProvider: () => Pool | null, policy: BudgetPolicy,
    private readonly executionTokenLimit?: number, taskExecution?: Readonly<TaskExecutionConfiguration>) {
    if (executionTokenLimit !== undefined && (!integer(executionTokenLimit, 1) || executionTokenLimit > 1_000_000)) throw invalid();
    this.policy = Object.freeze(policySnapshot(policy));
    this.taskExecution = taskExecution && taskExecutionConfiguration(taskExecution, taskExecution.authority?.domain ?? 'qualification.max222.ledger', this.policy);
  }

  private input(v: BudgetReservationInput, limit = this.executionTokenLimit, legacy?: LegacyBudgetPolicy): BudgetReservationInput {
    const alloc = v.executionAllocation && readExecutionAllocation(v.executionAllocation, { requestId: v.requestId, investigationId: v.executionAllocation.investigationId, domain: v.domain, mode: v.mode, profile: v.profile }, this.policy, this.taskExecution, legacy);
    if (alloc && v.reserveTokens !== alloc.configuration.maxTotalTokens) throw invalid();
    return reservationInput({ ...v, ...(alloc ? { executionAllocation: alloc } : {}) }, alloc?.configuration.maxTotalTokens ?? limit);
  }

  async prepareDomainInTransaction(c: TransactionConnection, domain: string): Promise<void> {
    if (!key(domain)) throw invalid();
    const row = await this.lockDomain(c, domain, true);
    if (!domainPolicyMatches(row as { policy_hash: string; policy_snapshot: unknown }, this.policy)) throw new BudgetLedgerError('BUDGET_POLICY_CONFLICT');
  }

  async reserveExecutionInTransaction(c: TransactionConnection, v: Omit<BudgetReservationInput, 'operationId'>, limit = this.executionTokenLimit): Promise<BudgetAdmission> {
    return this._reserveExecutionInTransaction(c, v, limit);
  }

  private async _reserveExecutionInTransaction(c: TransactionConnection, v: Omit<BudgetReservationInput, 'operationId'>, limit = this.executionTokenLimit, legacyDomainPolicy?: LegacyBudgetPolicy): Promise<BudgetAdmission> {
    const legacy = legacyDomainPolicy ?? (v.executionAllocation ? await loadVerifiedLegacyDomainPolicy(c, v.domain, this.policy) : undefined);
    const input = this.input({ ...v, operationId: `request:${v.requestId}` }, limit, legacy);
    await select(c, 'SELECT id FROM investigation_requests WHERE id = ? FOR UPDATE', [input.requestId]);
    const out = await this._reserveInTransaction(c, input, limit, legacy);
    if (!out.admission.accepted) return out.admission;
    const [req] = await select(c, 'SELECT request_snapshot FROM investigation_requests WHERE id = ? FOR UPDATE', [input.requestId]);
    const snap = json<Record<string, unknown>>(req.request_snapshot);
    const receipt = {
      schemaVersion: 1, requestId: input.requestId, reservationId: out.admission.reservation.id, operationId: input.operationId,
      domain: input.domain, mode: input.mode, commandHash: out.commandHash, ...(input.executionAllocation ? { executionAllocationHash: input.executionAllocation.hash } : {}),
    };
    if (snap.budgetReceipt) {
      const prev = snap.budgetReceipt as typeof receipt;
      if (Object.keys(prev).length !== Object.keys(receipt).length || Object.entries(receipt).some(([f, val]) => prev[f as keyof typeof receipt] !== val)) throw new BudgetLedgerError('BUDGET_CONFLICT');
    } else await c.execute('UPDATE investigation_requests SET request_snapshot = ? WHERE id = ?', [JSON.stringify({ ...snap, budgetReceipt: receipt }), input.requestId]);
    return out.admission;
  }

  reserveExecution(v: Omit<BudgetReservationInput, 'operationId'>, limit = this.executionTokenLimit): Promise<BudgetAdmission> {
    const input = this.input({ ...v, operationId: `request:${v.requestId}` }, limit);
    return this.transaction(c => this.reserveExecutionInTransaction(c, input, limit));
  }

  async reuseExecutionInTransaction(c: TransactionConnection, requestId: string, expected: Pick<BudgetReservationInput, 'domain' | 'mode' | 'profile'>, limit = this.executionTokenLimit): Promise<BudgetReservation> {
    if (!uuid.test(requestId)) throw invalid();
    const ceiling = structuredClone(expected);
    const [req] = await select(c, 'SELECT request_snapshot FROM investigation_requests WHERE id = ? FOR UPDATE', [requestId]);
    const snap = req && json<{ budgetReceipt?: { reservationId: string; operationId: string; domain: string; mode: string; commandHash: string } }>(req.request_snapshot);
    if (!snap?.budgetReceipt) throw new BudgetLedgerError('BUDGET_REQUEST_INVALID');
    if (snap.budgetReceipt.domain !== ceiling.domain || snap.budgetReceipt.mode !== ceiling.mode) throw new BudgetLedgerError('BUDGET_CONFLICT');
    const legacy = verifiedLegacyDomainPolicy(await this.lockDomain(c, ceiling.domain) as { policy_hash: string; policy_snapshot: unknown }, this.policy);
    const [row] = await select(c, 'SELECT * FROM investigation_budget_ledger WHERE id = ? AND request_id = ? FOR UPDATE', [snap.budgetReceipt.reservationId, requestId]);
    if (!row) throw new BudgetLedgerError('BUDGET_REQUEST_INVALID');
    const stored = json<Record<string, unknown>>(row.reservation_snapshot);
    if (!stored || stored.domain !== ceiling.domain || stored.mode !== ceiling.mode || !isDeepStrictEqual(stored.profile, ceiling.profile)
      || stored.operationId !== `request:${requestId}` || stored.requestId !== requestId || !integer(stored.reserveTokens, 1)) throw new BudgetLedgerError('BUDGET_CONFLICT');
    const res = await this._reserveExecutionInTransaction(c, {
      requestId, domain: ceiling.domain, mode: ceiling.mode, profile: ceiling.profile, reserveTokens: stored.reserveTokens,
      ...(stored.executionAllocation !== undefined ? { executionAllocation: stored.executionAllocation as FrozenExecutionAllocation } : {}),
    }, Math.max(limit ?? 0, stored.reserveTokens), legacy);
    if (res.accepted === false || !res.reused || res.reservation.id !== row.id) throw new BudgetLedgerError('BUDGET_CONFLICT');
    return res.reservation;
  }

  async reserveInTransaction(c: TransactionConnection, v: BudgetReservationInput, limit = this.executionTokenLimit): Promise<BudgetAdmission> {
    const legacy = v.executionAllocation ? await loadVerifiedLegacyDomainPolicy(c, v.domain, this.policy) : undefined;
    return (await this._reserveInTransaction(c, v, limit, legacy)).admission;
  }

  private async _reserveInTransaction(c: TransactionConnection, v: BudgetReservationInput, limit = this.executionTokenLimit, legacy?: LegacyBudgetPolicy): Promise<{ admission: BudgetAdmission; commandHash: string }> {
    const input = this.input(v, limit, legacy);
    const [req] = await select(c, 'SELECT investigation_id, request_snapshot, execution_domain FROM investigation_requests WHERE id = ? FOR SHARE', [input.requestId]);
    if (!req) throw new BudgetLedgerError('BUDGET_REQUEST_INVALID');
    const snap = json<{ executionAllocation?: FrozenExecutionAllocation; profileId?: string; profileVersion?: number; authority?: { profileHash?: string }; context?: { subject?: { component?: string } } }>(req.request_snapshot);
    if (snap.profileId !== input.profile.id || snap.profileVersion !== input.profile.version || snap.authority?.profileHash !== investigationProfileHash(input.profile)) throw new BudgetLedgerError('BUDGET_REQUEST_INVALID');
    const alloc = readExecutionAllocation(snap.executionAllocation, { requestId: input.requestId, investigationId: req.investigation_id, domain: input.domain, executionDomain: req.execution_domain?.toString() ?? null, mode: input.mode, profile: input.profile }, this.policy, this.taskExecution, legacy);
    if (!isDeepStrictEqual(alloc, input.executionAllocation)) throw new BudgetLedgerError('BUDGET_CONFLICT');
    const resources = await select(c, `SELECT resource_type, resource_id FROM investigation_resources WHERE investigation_id = ? ORDER BY resource_type, resource_id FOR SHARE`, [req.investigation_id]);
    if ((input.profile.id === 'ops' && !resources.length) || (input.profile.id === 'system' && resources.length)) throw new BudgetLedgerError('BUDGET_REQUEST_INVALID');
    const resKeys = resources.length ? resources.map(r => `${r.resource_type}:${r.resource_id}`).sort() : [`platform:${hash({ component: snap.context?.subject?.component ?? 'platform' })}`];
    const reqHash = hash({ domain: input.domain, mode: input.mode, profile: input.profile, resourceKeys: resKeys });
    const domainRow = await this.lockDomain(c, input.domain, true);
    const [existing] = await select(c, 'SELECT * FROM investigation_budget_ledger WHERE request_id = ? AND operation_id = ? FOR UPDATE', [input.requestId, input.operationId]);
    const commandHash = hash(input);
    if (existing) {
      if (existing.request_budget_hash !== reqHash) throw new BudgetLedgerError('BUDGET_CONFLICT');
      return { admission: { accepted: true, reused: true, reservation: record(existing) }, commandHash: verifyExistingCommandHash(existing, input) };
    }
    if (!domainPolicyMatches(domainRow as { policy_hash: string; policy_snapshot: unknown }, this.policy)) throw new BudgetLedgerError('BUDGET_POLICY_CONFLICT');
    const prev = await select(c, 'SELECT * FROM investigation_budget_ledger WHERE request_id = ? FOR UPDATE', [input.requestId]);
    if (prev.some(r => r.request_budget_hash !== reqHash)) throw new BudgetLedgerError('BUDGET_CONFLICT');
    const refuse = (reason: BudgetSuppression) => ({ admission: { accepted: false as const, reason }, commandHash });
    if (prev.some(r => ['reserved', 'sent', 'unknown'].includes(r.state))) return refuse('REQUEST_ACTIVE');
    if (prev.length >= input.profile.budget.maxProviderAttempts) return refuse('REQUEST_ATTEMPT_LIMIT');
    if (prev.reduce((s, r) => s + BigInt(r.charged_tokens), 0n) + BigInt(input.reserveTokens) > BigInt(input.executionAllocation?.configuration.maxTotalTokens ?? limit ?? input.profile.budget.maxTokens)) return refuse('REQUEST_TOKEN_LIMIT');

    const [time] = await select(c, "SELECT DATE_FORMAT(UTC_TIMESTAMP(3), '%Y-%m-%d') AS day, DATE_FORMAT(UTC_TIMESTAMP(3), '%Y-%m-%d %H:00:00') AS hour");
    const rows = await select(c, `SELECT request_id, mode, state, budget_day, budget_hour, charged_tokens, DATE_FORMAT(budget_day, '%Y-%m-%d') AS day, DATE_FORMAT(budget_hour, '%Y-%m-%d %H:00:00') AS hour FROM investigation_budget_ledger WHERE domain_key = ? AND (state IN ${ACTIVE_SQL} OR budget_day = ?) FOR UPDATE`, [input.domain, time.day]);
    const running = rows.filter(r => ['reserved', 'sent', 'unknown'].includes(r.state));
    if (running.length >= this.policy.maxConcurrent) return refuse('GLOBAL_CONCURRENCY');
    if (input.mode === 'automatic' && running.filter(r => r.mode === 'automatic').length >= this.policy.maxConcurrent - this.policy.manualReserved) return refuse('MANUAL_CAPACITY_RESERVED');
    for (const rk of resKeys) {
      if ((await select(c, `SELECT l.id FROM investigation_budget_resources r JOIN investigation_budget_ledger l ON l.id = r.reservation_id WHERE l.domain_key = ? AND l.state IN ${ACTIVE_SQL} AND r.resource_key = ? FOR UPDATE`, [input.domain, rk])).length >= this.policy.maxPerResourceConcurrent) return refuse('RESOURCE_CONCURRENCY');
    }
    const hourly = new Set(rows.filter(r => r.mode === 'automatic' && r.hour === time.hour).map(r => r.request_id));
    if (input.mode === 'automatic' && !hourly.has(input.requestId) && hourly.size >= this.policy.maxAutomaticRequestsPerHour) return refuse('AUTOMATIC_FREQUENCY');
    const tokenRows = rows.filter(r => r.day === time.day || ['reserved', 'sent', 'unknown'].includes(r.state));
    const sumTokens = (lane?: string) => tokenRows.filter(r => !lane || r.mode === lane).reduce((s, r) => s + BigInt(r.charged_tokens), 0n);
    if (input.mode === 'automatic' && sumTokens('automatic') + BigInt(input.reserveTokens) > BigInt(this.policy.maxAutomaticTokensPerDay)) return refuse('AUTOMATIC_DAILY_TOKENS');
    if (sumTokens() + BigInt(input.reserveTokens) > BigInt(this.policy.maxTotalTokensPerDay)) return refuse('TOTAL_DAILY_TOKENS');

    const id = randomUUID();
    await c.execute(`INSERT INTO investigation_budget_ledger (id, request_id, operation_id, domain_key, mode, command_hash, request_budget_hash, reservation_snapshot, reserved_tokens, reserved_cost_micros, charged_tokens, charged_cost_micros, cost_status, budget_day, budget_hour) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, 'not_applicable', ?, ?)`,
      [id, input.requestId, input.operationId, input.domain, input.mode, commandHash, reqHash, JSON.stringify(input), input.reserveTokens, input.reserveTokens, time.day, time.hour]);
    for (const rk of resKeys) await c.execute('INSERT INTO investigation_budget_resources (reservation_id, resource_key) VALUES (?, ?)', [id, rk]);
    return { admission: { accepted: true, reused: false, reservation: await this.readInTransaction(c, id) }, commandHash };
  }

  async reserve(input: BudgetReservationInput): Promise<BudgetAdmission> { const copy = this.input(input); return this.transaction(c => this.reserveInTransaction(c, copy)); }
  async markSent(id: string): Promise<BudgetReservation & { dispatchAllowed: boolean }> {
    let dispatchAllowed = false;
    const reservation = await this.mutate(id, async (c, row) => {
      if (row.state === 'reserved') { await c.execute("UPDATE investigation_budget_ledger SET state = 'sent', sent_at = UTC_TIMESTAMP(3) WHERE id = ?", [id]); dispatchAllowed = true; }
      else if (!['sent', 'unknown'].includes(row.state)) throw new BudgetLedgerError('BUDGET_TRANSITION_INVALID');
    });
    return { ...reservation, dispatchAllowed };
  }
  cancelUnsent(id: string): Promise<BudgetReservation> { return this.transaction(c => this.cancelUnsentInTransaction(c, id)); }
  cancelUnsentInTransaction(c: TransactionConnection, id: string): Promise<BudgetReservation> {
    return this.mutateInTransaction(c, id, async (conn, row) => {
      if (row.state === 'cancelled') return;
      if (row.state !== 'reserved') throw new BudgetLedgerError('BUDGET_TRANSITION_INVALID');
      await conn.execute(`UPDATE investigation_budget_ledger SET state = 'cancelled', charged_tokens = 0, settled_at = UTC_TIMESTAMP(3) WHERE id = ?`, [row.id]);
    });
  }
  retainUnknownInTransaction(c: TransactionConnection, id: string): Promise<BudgetReservation> {
    return this.mutateInTransaction(c, id, async (conn, row) => {
      if (['settled', 'cancelled', 'unknown'].includes(row.state)) return;
      if (!['reserved', 'sent'].includes(row.state)) throw new BudgetLedgerError('BUDGET_TRANSITION_INVALID');
      await conn.execute("UPDATE investigation_budget_ledger SET state = 'unknown' WHERE id = ?", [id]);
    });
  }
  async settle(id: string, usage: BudgetUsage | null): Promise<BudgetReservation> {
    const value = usage === null ? null : budgetUsage(usage);
    return this.mutate(id, async (c, row) => {
      const sh = hash(value);
      if (row.state === 'settled') { if (row.settlement_hash !== sh) throw new BudgetLedgerError('BUDGET_CONFLICT'); return; }
      if (!['sent', 'unknown'].includes(row.state)) throw new BudgetLedgerError('BUDGET_TRANSITION_INVALID');
      if (value === null) { if (row.state !== 'unknown') await c.execute("UPDATE investigation_budget_ledger SET state = 'unknown' WHERE id = ?", [id]); return; }
      await c.execute(`UPDATE investigation_budget_ledger SET state = 'settled', charged_tokens = ?, usage_snapshot = ?, settlement_hash = ?, settled_at = UTC_TIMESTAMP(3) WHERE id = ?`, [measuredBudget(value).tokens, JSON.stringify(value), sh, id]);
    });
  }
  async read(id: string): Promise<BudgetReservation> { if (!uuid.test(id)) throw invalid(); return this.transaction(c => this.readInTransaction(c, id)); }
  private async readInTransaction(c: TransactionConnection, id: string): Promise<BudgetReservation> {
    const [row] = await select(c, 'SELECT * FROM investigation_budget_ledger WHERE id = ?', [id]);
    if (!row) throw new BudgetLedgerError('BUDGET_NOT_FOUND');
    return record(row);
  }
  private async lockDomain(c: TransactionConnection, domain: string, create = false): Promise<RowDataPacket> {
    if (create) await c.execute(`INSERT INTO investigation_budget_domains (domain_key, policy_hash, policy_snapshot) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE domain_key = domain_key`, [domain, hash(this.policy), JSON.stringify(this.policy)]);
    const [row] = await select(c, 'SELECT policy_hash, policy_snapshot FROM investigation_budget_domains WHERE domain_key = ? FOR UPDATE', [domain]);
    if (!row) throw new BudgetLedgerError('BUDGET_NOT_FOUND');
    return row;
  }
  private mutate(id: string, work: (c: TransactionConnection, row: RowDataPacket) => Promise<void>) { return this.transaction(c => this.mutateInTransaction(c, id, work)); }
  private async mutateInTransaction(c: TransactionConnection, id: string, work: (c: TransactionConnection, row: RowDataPacket) => Promise<void>): Promise<BudgetReservation> {
    if (!uuid.test(id)) throw invalid();
    const [loc] = await select(c, 'SELECT domain_key FROM investigation_budget_ledger WHERE id = ?', [id]);
    if (!loc) throw new BudgetLedgerError('BUDGET_NOT_FOUND');
    await this.lockDomain(c, loc.domain_key.toString());
    const [row] = await select(c, 'SELECT * FROM investigation_budget_ledger WHERE id = ? FOR UPDATE', [id]);
    if (!row) throw new BudgetLedgerError('BUDGET_NOT_FOUND');
    await work(c, row);
    return record((await select(c, 'SELECT * FROM investigation_budget_ledger WHERE id = ? FOR UPDATE', [id]))[0]);
  }
  private transaction<T>(work: (c: TransactionConnection) => Promise<T>): Promise<T> {
    const pool = this.poolProvider();
    if (!pool) throw new BudgetLedgerError('BUDGET_STORE_UNAVAILABLE');
    return new OutboxService(pool as unknown as TransactionPool).transaction(work);
  }
}
