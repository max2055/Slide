import { taskExecutionConfiguration, readExecutionAllocation, type FrozenExecutionAllocation, type TaskExecutionConfiguration } from './execution-allocation.js';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { OutboxService, type TransactionConnection, type TransactionPool } from '../workflows/outbox-service.js';
import { validateInvestigationProfile, type InvestigationProfile } from './contracts.js';
import { investigationProfileHash } from './profiles.js';

/** Internal trusted service ports only: caller owns live authority, lease/fence
 * and dispatch. No HTTP/model may supply a domain, policy, Profile or lane. */
export interface BudgetPolicy {
  maxConcurrent: number;
  manualReserved: number;
  maxPerResourceConcurrent: number;
  maxAutomaticRequestsPerHour: number;
  maxAutomaticTokensPerDay: number;
  maxTotalTokensPerDay: number;
}
/** Legacy persisted domain snapshot written before monetary accounting retired.
 * Read/verification only; never written for new domains or used for settlement. */
export interface LegacyBudgetPolicy extends BudgetPolicy {
  currency: string;
  maxCostMicrosPerDay: number;
}
/** Tokens a single automatic alert admission reserves up front. Read-side
 * readiness uses this same value, never a second, rosier policy. */
export const AUTOMATIC_ALERT_RESERVE_TOKENS = 32_000;
export interface BudgetUsage { inputTokens: number; cachedInputTokens: number; outputTokens: number }
export interface BudgetReservationInput {
  requestId: string;
  /** Stable whole-execution allocation, NOT a refundable per-turn model slot.
   * Caller bounds Runtime tokens to reserveTokens and settles only at execution
   * terminal with aggregate usage; any unknown attempt means usage = null. */
  operationId: string;
  domain: string;
  mode: 'automatic' | 'manual';
  profile: Readonly<InvestigationProfile>;
  reserveTokens: number;
  executionAllocation?: FrozenExecutionAllocation;
}
export type BudgetState = 'reserved' | 'sent' | 'unknown' | 'settled' | 'cancelled';
export interface BudgetReservation {
  id: string; requestId: string; operationId: string; domain: string; state: BudgetState;
  reservedTokens: number; chargedTokens: number;
  usage: BudgetUsage | null;
}
export type BudgetSuppression = 'GLOBAL_CONCURRENCY' | 'MANUAL_CAPACITY_RESERVED' | 'RESOURCE_CONCURRENCY'
  | 'REQUEST_ACTIVE' | 'REQUEST_TOKEN_LIMIT' | 'REQUEST_ATTEMPT_LIMIT' | 'AUTOMATIC_FREQUENCY'
  | 'AUTOMATIC_DAILY_TOKENS' | 'TOTAL_DAILY_TOKENS';
export type BudgetAdmission = { accepted: true; reused: boolean; reservation: BudgetReservation }
  | { accepted: false; reason: BudgetSuppression };
export class BudgetLedgerError extends Error {
  constructor(readonly code: 'BUDGET_INPUT_INVALID' | 'BUDGET_CONFLICT' | 'BUDGET_POLICY_CONFLICT'
    | 'BUDGET_REQUEST_INVALID' | 'BUDGET_NOT_FOUND' | 'BUDGET_TRANSITION_INVALID' | 'BUDGET_STORE_UNAVAILABLE') { super(code); }
}

const invalid = () => new BudgetLedgerError('BUDGET_INPUT_INVALID');
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const active = "('reserved','sent','unknown')";
const integer = (value: unknown, min = 0): value is number => Number.isSafeInteger(value) && Number(value) >= min;
const key = (value: unknown): value is string => typeof value === 'string' && !!value.trim() && Buffer.byteLength(value) <= 128;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const json = <T>(value: T | string): T => typeof value === 'string' ? JSON.parse(value) : value;
const exactNumber = (value: unknown): number => {
  const number = Number(value);
  if (!integer(number)) throw new BudgetLedgerError('BUDGET_STORE_UNAVAILABLE');
  return number;
};
const POLICY_KEYS = ['maxConcurrent', 'manualReserved', 'maxPerResourceConcurrent',
  'maxAutomaticRequestsPerHour', 'maxAutomaticTokensPerDay', 'maxTotalTokensPerDay'] as const;
const LEGACY_POLICY_KEYS = ['currency', ...POLICY_KEYS, 'maxCostMicrosPerDay'] as const;
const LEGACY_RESERVATION_KEYS = new Set(['requestId', 'operationId', 'domain', 'mode', 'profile',
  'reserveTokens', 'reserveCostMicros', 'prices', 'executionAllocation']);

async function select(connection: Pick<TransactionConnection, 'execute'>, sql: string, values: unknown[] = []): Promise<RowDataPacket[]> {
  return (await connection.execute(sql, values) as [RowDataPacket[], unknown])[0];
}
export function budgetUsage(usage: BudgetUsage): BudgetUsage {
  if (!usage || ![usage.inputTokens, usage.cachedInputTokens, usage.outputTokens].every(value => integer(value))
    || usage.cachedInputTokens > usage.inputTokens || !integer(usage.inputTokens + usage.outputTokens)) throw invalid();
  return { inputTokens: usage.inputTokens, cachedInputTokens: usage.cachedInputTokens, outputTokens: usage.outputTokens };
}
export function measuredBudget(usage: BudgetUsage): { tokens: number } {
  const value = budgetUsage(usage);
  return { tokens: value.inputTokens + value.outputTokens };
}
function policySnapshot(policy: BudgetPolicy): BudgetPolicy {
  if (!policy || ![policy.maxConcurrent, policy.maxPerResourceConcurrent, policy.maxAutomaticRequestsPerHour,
    policy.maxAutomaticTokensPerDay, policy.maxTotalTokensPerDay].every(value => integer(value, 1))
    || !integer(policy.manualReserved) || policy.manualReserved > policy.maxConcurrent
    || policy.maxAutomaticTokensPerDay > policy.maxTotalTokensPerDay) throw invalid();
  return { maxConcurrent: policy.maxConcurrent, manualReserved: policy.manualReserved,
    maxPerResourceConcurrent: policy.maxPerResourceConcurrent, maxAutomaticRequestsPerHour: policy.maxAutomaticRequestsPerHour,
    maxAutomaticTokensPerDay: policy.maxAutomaticTokensPerDay, maxTotalTokensPerDay: policy.maxTotalTokensPerDay };
}
export function parseStoredDomainPolicy(value: unknown): { policy: BudgetPolicy; legacy: LegacyBudgetPolicy | null } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  const isCurrent = keys.length === POLICY_KEYS.length && POLICY_KEYS.every(field => Object.hasOwn(record, field));
  const isLegacy = keys.length === LEGACY_POLICY_KEYS.length && LEGACY_POLICY_KEYS.every(field => Object.hasOwn(record, field));
  if (!isCurrent && !isLegacy) return null;
  let tokenPolicy: BudgetPolicy;
  try { tokenPolicy = policySnapshot(record as unknown as BudgetPolicy); }
  catch { return null; }
  if (!isLegacy) return { policy: tokenPolicy, legacy: null };
  if (typeof record.currency !== 'string' || !/^[A-Z]{3}$/.test(record.currency) || !integer(record.maxCostMicrosPerDay, 1))
    return null;
  // Reconstruct the exact pre-MAX-741 key order so hash verification stays
  // stable after MySQL JSON normalizes stored object keys.
  const legacy: LegacyBudgetPolicy = {
    currency: record.currency,
    maxConcurrent: tokenPolicy.maxConcurrent,
    manualReserved: tokenPolicy.manualReserved,
    maxPerResourceConcurrent: tokenPolicy.maxPerResourceConcurrent,
    maxAutomaticRequestsPerHour: tokenPolicy.maxAutomaticRequestsPerHour,
    maxAutomaticTokensPerDay: tokenPolicy.maxAutomaticTokensPerDay,
    maxTotalTokensPerDay: tokenPolicy.maxTotalTokensPerDay,
    maxCostMicrosPerDay: record.maxCostMicrosPerDay,
  };
  return { policy: tokenPolicy, legacy };
}
export function domainPolicyMatches(row: { policy_hash: string; policy_snapshot: unknown }, expected: BudgetPolicy): boolean {
  const parsed = parseStoredDomainPolicy(json(row.policy_snapshot));
  if (!parsed || !isDeepStrictEqual(parsed.policy, expected)) return false;
  return row.policy_hash === hash(parsed.legacy ?? parsed.policy);
}
export function verifiedLegacyDomainPolicy(
  row: { policy_hash: string; policy_snapshot: unknown } | undefined,
  expected: BudgetPolicy,
): LegacyBudgetPolicy | undefined {
  if (!row) return undefined;
  const parsed = parseStoredDomainPolicy(json(row.policy_snapshot));
  if (!parsed?.legacy || !isDeepStrictEqual(parsed.policy, expected)) return undefined;
  return row.policy_hash === hash(parsed.legacy) ? parsed.legacy : undefined;
}
export async function loadVerifiedLegacyDomainPolicy(
  connection: Pick<TransactionConnection, 'execute'>,
  domain: string,
  expected: BudgetPolicy,
): Promise<LegacyBudgetPolicy | undefined> {
  if (!key(domain)) return undefined;
  const [row] = await select(connection, 'SELECT policy_hash, policy_snapshot FROM investigation_budget_domains WHERE domain_key = ?', [domain]);
  return verifiedLegacyDomainPolicy(row as { policy_hash: string; policy_snapshot: unknown } | undefined, expected);
}
function reservationInput(input: BudgetReservationInput, executionTokenLimit?: number): BudgetReservationInput {
  const raw = input as BudgetReservationInput & { reserveCostMicros?: unknown; prices?: unknown };
  if (!input || raw.reserveCostMicros !== undefined || raw.prices !== undefined
    || !uuid.test(input.requestId) || !key(input.operationId) || !key(input.domain)
    || !['automatic', 'manual'].includes(input.mode) || !validateInvestigationProfile(input.profile).ok
    || !integer(input.reserveTokens, 1) || input.reserveTokens > (executionTokenLimit ?? input.profile.budget.maxTokens)) throw invalid();
  for (const value of Object.values(input.profile.budget)) if (!integer(value, 1)) throw invalid();
  // Copy before the first await: caller mutation cannot change a frozen command.
  return { requestId: input.requestId, operationId: input.operationId, domain: input.domain, mode: input.mode,
    profile: structuredClone(input.profile), reserveTokens: input.reserveTokens,
    ...(input.executionAllocation ? { executionAllocation: input.executionAllocation } : {}) };
}
function verifyExistingCommandHash(existing: RowDataPacket, input: BudgetReservationInput): string {
  const currentHash = hash(input);
  if (existing.command_hash === currentHash) return currentHash;
  // Historical receipts written before MAX-741 included reserveCostMicros and
  // optional prices in command_hash. Verify their exact pre-upgrade hash for
  // reuse only; legacy prices never participate in new settlements.
  const stored = json<Record<string, unknown>>(existing.reservation_snapshot);
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)
    || !Object.hasOwn(stored, 'reserveCostMicros')
    || Object.keys(stored).some(field => !LEGACY_RESERVATION_KEYS.has(field))
    || !integer(stored.reserveCostMicros, 1)) throw new BudgetLedgerError('BUDGET_CONFLICT');
  if (stored.requestId !== input.requestId || stored.operationId !== input.operationId
    || stored.domain !== input.domain || stored.mode !== input.mode
    || !isDeepStrictEqual(stored.profile, input.profile)
    || stored.reserveTokens !== input.reserveTokens
    || !isDeepStrictEqual(stored.executionAllocation ?? undefined, input.executionAllocation ?? undefined))
    throw new BudgetLedgerError('BUDGET_CONFLICT');
  let prices: { input: number; cachedInput: number; output: number } | undefined;
  if (stored.prices !== undefined) {
    const rawPrices = stored.prices as Record<string, unknown>;
    if (!rawPrices || typeof rawPrices !== 'object' || Array.isArray(rawPrices)
      || Object.keys(rawPrices).length !== 3
      || !integer(rawPrices.input) || !integer(rawPrices.cachedInput) || !integer(rawPrices.output))
      throw new BudgetLedgerError('BUDGET_CONFLICT');
    prices = { input: rawPrices.input, cachedInput: rawPrices.cachedInput, output: rawPrices.output };
    const maximum = (BigInt(input.reserveTokens) * BigInt(Math.max(prices.input, prices.cachedInput, prices.output)) + 999_999n) / 1_000_000n;
    if (maximum > BigInt(stored.reserveCostMicros)) throw new BudgetLedgerError('BUDGET_CONFLICT');
  }
  const legacyCanonical = {
    requestId: input.requestId,
    operationId: input.operationId,
    domain: input.domain,
    mode: input.mode,
    profile: input.profile,
    reserveTokens: input.reserveTokens,
    reserveCostMicros: stored.reserveCostMicros,
    ...(prices ? { prices } : {}),
    ...(input.executionAllocation ? { executionAllocation: input.executionAllocation } : {}),
  };
  const legacyHash = hash(legacyCanonical);
  if (existing.command_hash !== legacyHash) throw new BudgetLedgerError('BUDGET_CONFLICT');
  return legacyHash;
}
function record(row: RowDataPacket): BudgetReservation {
  return { id: row.id, requestId: row.request_id, operationId: row.operation_id.toString(), domain: row.domain_key.toString(), state: row.state,
    reservedTokens: exactNumber(row.reserved_tokens),
    chargedTokens: exactNumber(row.charged_tokens),
    usage: row.usage_snapshot == null ? null : json(row.usage_snapshot) };
}

export class MysqlInvestigationBudgetLedger {
  private readonly policy: BudgetPolicy;
  private readonly taskExecution?: Readonly<TaskExecutionConfiguration>;
  constructor(private readonly poolProvider: () => Pool | null, policy: BudgetPolicy,
    // Trusted deployment allocation ceiling; authority Profile/hash stays fixed.
    // A stored receipt retains its original reserveTokens across configuration changes.
    private readonly executionTokenLimit?: number,
    taskExecution?: Readonly<TaskExecutionConfiguration>) {
    if (executionTokenLimit !== undefined && (!integer(executionTokenLimit, 1) || executionTokenLimit > 1_000_000)) throw invalid();
    this.policy = Object.freeze(policySnapshot(policy));
    this.taskExecution = taskExecution && taskExecutionConfiguration(taskExecution, taskExecution.authority?.domain ?? 'qualification.max222.ledger', this.policy);
  }
  private input(value: BudgetReservationInput, executionTokenLimit = this.executionTokenLimit,
    legacyDomainPolicy?: LegacyBudgetPolicy): BudgetReservationInput {
    const allocation = value.executionAllocation && readExecutionAllocation(value.executionAllocation, {
      requestId: value.requestId, investigationId: value.executionAllocation.investigationId,
      domain: value.domain, mode: value.mode, profile: value.profile,
    }, this.policy, this.taskExecution, legacyDomainPolicy);
    if (allocation && value.reserveTokens !== allocation.configuration.maxTotalTokens) throw invalid();
    return reservationInput({ ...value, ...(allocation ? { executionAllocation: allocation } : {}) },
      allocation?.configuration.maxTotalTokens ?? executionTokenLimit);
  }
  /** Trusted ingress may retain the stable domain lock/configuration across an
   * admission savepoint rollback. This creates no allocation and charges nothing. */
  async prepareDomainInTransaction(connection: TransactionConnection, domain: string): Promise<void> {
    if (!key(domain)) throw invalid();
    const row = await this.lockDomain(connection, domain, true);
    if (!domainPolicyMatches(row as { policy_hash: string; policy_snapshot: unknown }, this.policy))
      throw new BudgetLedgerError('BUDGET_POLICY_CONFLICT');
  }
  /** Shared admission/executor contract. Both manual and automatic consumers
   * use this SAME request operation, never execution:<runId>. Live authority,
   * lease and Runtime limits remain the consumer's responsibility. */
  async reserveExecutionInTransaction(connection: TransactionConnection,
    value: Omit<BudgetReservationInput, 'operationId'>, executionTokenLimit = this.executionTokenLimit): Promise<BudgetAdmission> {
    return this._reserveExecutionInTransaction(connection, value, executionTokenLimit);
  }
  private async _reserveExecutionInTransaction(connection: TransactionConnection,
    value: Omit<BudgetReservationInput, 'operationId'>, executionTokenLimit = this.executionTokenLimit,
    legacyDomainPolicy?: LegacyBudgetPolicy): Promise<BudgetAdmission> {
    const legacy = legacyDomainPolicy ?? (value.executionAllocation
      ? await loadVerifiedLegacyDomainPolicy(connection, value.domain, this.policy) : undefined);
    const input = this.input({ ...value, operationId: `request:${value.requestId}` }, executionTokenLimit, legacy);
    await select(connection, 'SELECT id FROM investigation_requests WHERE id = ? FOR UPDATE', [input.requestId]);
    const outcome = await this._reserveInTransaction(connection, input, executionTokenLimit, legacy);
    if (!outcome.admission.accepted) return outcome.admission;
    const [request] = await select(connection, 'SELECT request_snapshot FROM investigation_requests WHERE id = ? FOR UPDATE', [input.requestId]);
    const snapshot = json<Record<string, unknown>>(request.request_snapshot);
    const receipt = { schemaVersion: 1, requestId: input.requestId, reservationId: outcome.admission.reservation.id,
      operationId: input.operationId, domain: input.domain, mode: input.mode, commandHash: outcome.commandHash,
      ...(input.executionAllocation ? { executionAllocationHash: input.executionAllocation.hash } : {}) };
    if (snapshot.budgetReceipt) {
      const previous = snapshot.budgetReceipt as typeof receipt;
      if (Object.keys(previous).length !== Object.keys(receipt).length
        || Object.entries(receipt).some(([field, expectedValue]) => previous[field as keyof typeof receipt] !== expectedValue))
        throw new BudgetLedgerError('BUDGET_CONFLICT');
    }
    if (!snapshot.budgetReceipt) await connection.execute('UPDATE investigation_requests SET request_snapshot = ? WHERE id = ?',
      [JSON.stringify({ ...snapshot, budgetReceipt: receipt }), input.requestId]);
    return outcome.admission;
  }
  reserveExecution(value: Omit<BudgetReservationInput, 'operationId'>, executionTokenLimit = this.executionTokenLimit): Promise<BudgetAdmission> {
    const input = this.input({ ...value, operationId: `request:${value.requestId}` }, executionTokenLimit);
    return this.transaction(connection => this.reserveExecutionInTransaction(connection, input, executionTokenLimit));
  }
  /** Executor reads the durable ingress allocation, validates the independently
   * selected domain/lane/Profile and reuses its original request operation.
   * Never creates a missing receipt or guesses a new Run allocation. */
  async reuseExecutionInTransaction(connection: TransactionConnection, requestId: string,
    expected: Pick<BudgetReservationInput, 'domain' | 'mode' | 'profile'>, executionTokenLimit = this.executionTokenLimit): Promise<BudgetReservation> {
    if (!uuid.test(requestId)) throw invalid();
    const ceiling = structuredClone(expected);
    const [request] = await select(connection, 'SELECT request_snapshot FROM investigation_requests WHERE id = ? FOR UPDATE', [requestId]);
    const snapshot = request && json<{ budgetReceipt?: { reservationId: string; operationId: string; domain: string; mode: string; commandHash: string } }>(request.request_snapshot);
    if (!snapshot?.budgetReceipt) throw new BudgetLedgerError('BUDGET_REQUEST_INVALID');
    if (snapshot.budgetReceipt.domain !== ceiling.domain || snapshot.budgetReceipt.mode !== ceiling.mode) throw new BudgetLedgerError('BUDGET_CONFLICT');
    const domainRow = await this.lockDomain(connection, ceiling.domain);
    const legacyPolicy = verifiedLegacyDomainPolicy(domainRow as { policy_hash: string; policy_snapshot: unknown }, this.policy);
    const [row] = await select(connection, 'SELECT * FROM investigation_budget_ledger WHERE id = ? AND request_id = ? FOR UPDATE',
      [snapshot.budgetReceipt.reservationId, requestId]);
    if (!row) throw new BudgetLedgerError('BUDGET_REQUEST_INVALID');
    const stored = json<Record<string, unknown>>(row.reservation_snapshot);
    if (!stored || stored.domain !== ceiling.domain || stored.mode !== ceiling.mode || !isDeepStrictEqual(stored.profile, ceiling.profile)
      || stored.operationId !== `request:${requestId}` || stored.requestId !== requestId || !integer(stored.reserveTokens, 1))
      throw new BudgetLedgerError('BUDGET_CONFLICT');
    // A stored receipt was admitted under its original configuration. A later
    // ceiling change must not invalidate settlement; the exact stored command
    // hash (current or legacy) still has to match.
    const limit = Math.max(executionTokenLimit ?? 0, stored.reserveTokens);
    const result = await this._reserveExecutionInTransaction(connection, {
      requestId,
      domain: ceiling.domain,
      mode: ceiling.mode,
      profile: ceiling.profile,
      reserveTokens: stored.reserveTokens,
      ...(stored.executionAllocation !== undefined ? { executionAllocation: stored.executionAllocation as FrozenExecutionAllocation } : {}),
    }, limit, legacyPolicy);
    if (result.accepted === false || !result.reused || result.reservation.id !== row.id) throw new BudgetLedgerError('BUDGET_CONFLICT');
    return result.reservation;
  }
  /** Compose after request/authority locks in the existing store transaction.
   * No model dispatch or nested transaction; caller persists suppressions. */
  async reserveInTransaction(connection: TransactionConnection, value: BudgetReservationInput,
    executionTokenLimit = this.executionTokenLimit): Promise<BudgetAdmission> {
    const legacy = value.executionAllocation
      ? await loadVerifiedLegacyDomainPolicy(connection, value.domain, this.policy) : undefined;
    return (await this._reserveInTransaction(connection, value, executionTokenLimit, legacy)).admission;
  }
  private async _reserveInTransaction(connection: TransactionConnection, value: BudgetReservationInput,
    executionTokenLimit = this.executionTokenLimit, legacyDomainPolicy?: LegacyBudgetPolicy): Promise<{ admission: BudgetAdmission; commandHash: string }> {
    const input = this.input(value, executionTokenLimit, legacyDomainPolicy);
    const [request] = await select(connection, 'SELECT investigation_id, request_snapshot, execution_domain FROM investigation_requests WHERE id = ? FOR SHARE', [input.requestId]);
    if (!request) throw new BudgetLedgerError('BUDGET_REQUEST_INVALID');
    const snapshot = json<{ executionAllocation?: FrozenExecutionAllocation; profileId?: string; profileVersion?: number; authority?: { profileHash?: string };
      context?: { subject?: { component?: string } } }>(request.request_snapshot);
    if (snapshot.profileId !== input.profile.id || snapshot.profileVersion !== input.profile.version
      || snapshot.authority?.profileHash !== investigationProfileHash(input.profile)) throw new BudgetLedgerError('BUDGET_REQUEST_INVALID');
    const allocation = readExecutionAllocation(snapshot.executionAllocation, { requestId: input.requestId,
      investigationId: request.investigation_id, domain: input.domain, executionDomain: request.execution_domain?.toString() ?? null, mode: input.mode, profile: input.profile },
    this.policy, this.taskExecution, legacyDomainPolicy);
    if (!isDeepStrictEqual(allocation, input.executionAllocation)) throw new BudgetLedgerError('BUDGET_CONFLICT');
    const resources = await select(connection, `SELECT resource_type, resource_id FROM investigation_resources
      WHERE investigation_id = ? ORDER BY resource_type, resource_id FOR SHARE`, [request.investigation_id]);
    if ((input.profile.id === 'ops' && !resources.length) || (input.profile.id === 'system' && resources.length)) throw new BudgetLedgerError('BUDGET_REQUEST_INVALID');
    const resourceKeys = resources.length ? resources.map(row => `${row.resource_type}:${row.resource_id}`).sort()
      : [`platform:${hash({ component: snapshot.context?.subject?.component ?? 'platform' })}`];
    const requestHash = hash({ domain: input.domain, mode: input.mode, profile: input.profile, resourceKeys });
    const domainRow = await this.lockDomain(connection, input.domain, true);
    const [existing] = await select(connection, 'SELECT * FROM investigation_budget_ledger WHERE request_id = ? AND operation_id = ? FOR UPDATE', [input.requestId, input.operationId]);
    const commandHash = hash(input);
    if (existing) {
      if (existing.request_budget_hash !== requestHash) throw new BudgetLedgerError('BUDGET_CONFLICT');
      const verifiedCommandHash = verifyExistingCommandHash(existing, input);
      // A stored receipt keeps its original domain policy: settlement/retry
      // remains possible after a rotation, which never rewrites old charges.
      return { admission: { accepted: true, reused: true, reservation: record(existing) }, commandHash: verifiedCommandHash };
    }
    // Only a NEW allocation must match the frozen domain policy. A rotated
    // policy uses a new domain; the old domain stays read-only, never rewritten.
    if (!domainPolicyMatches(domainRow as { policy_hash: string; policy_snapshot: unknown }, this.policy))
      throw new BudgetLedgerError('BUDGET_POLICY_CONFLICT');
    const previous = await select(connection, 'SELECT * FROM investigation_budget_ledger WHERE request_id = ? FOR UPDATE', [input.requestId]);
    if (previous.some(row => row.request_budget_hash !== requestHash)) throw new BudgetLedgerError('BUDGET_CONFLICT');
    const refuse = (reason: BudgetSuppression): { admission: BudgetAdmission; commandHash: string } =>
      ({ admission: { accepted: false, reason }, commandHash });
    if (previous.some(row => ['reserved', 'sent', 'unknown'].includes(row.state))) return refuse('REQUEST_ACTIVE');
    if (previous.length >= input.profile.budget.maxProviderAttempts) return refuse('REQUEST_ATTEMPT_LIMIT');
    if (previous.reduce((sum, row) => sum + BigInt(row.charged_tokens), 0n) + BigInt(input.reserveTokens) > BigInt(input.executionAllocation?.configuration.maxTotalTokens ?? executionTokenLimit ?? input.profile.budget.maxTokens)) return refuse('REQUEST_TOKEN_LIMIT');
    const [time] = await select(connection, "SELECT DATE_FORMAT(UTC_TIMESTAMP(3), '%Y-%m-%d') AS day, DATE_FORMAT(UTC_TIMESTAMP(3), '%Y-%m-%d %H:00:00') AS hour");
    // Domain lock serializes every mutation. FOR UPDATE is a current read, even
    // when this caller already established an earlier REPEATABLE READ snapshot.
    const rows = await select(connection, `SELECT request_id, mode, state, budget_day, budget_hour,
      charged_tokens, DATE_FORMAT(budget_day, '%Y-%m-%d') AS day,
      DATE_FORMAT(budget_hour, '%Y-%m-%d %H:00:00') AS hour FROM investigation_budget_ledger
      WHERE domain_key = ? AND (state IN ${active} OR budget_day = ?) FOR UPDATE`, [input.domain, time.day]);
    const running = rows.filter(row => ['reserved', 'sent', 'unknown'].includes(row.state));
    if (running.length >= this.policy.maxConcurrent) return refuse('GLOBAL_CONCURRENCY');
    if (input.mode === 'automatic' && running.filter(row => row.mode === 'automatic').length >= this.policy.maxConcurrent - this.policy.manualReserved) return refuse('MANUAL_CAPACITY_RESERVED');
    for (const resourceKey of resourceKeys) {
      const occupied = await select(connection, `SELECT l.id FROM investigation_budget_resources r
        JOIN investigation_budget_ledger l ON l.id = r.reservation_id
        WHERE l.domain_key = ? AND l.state IN ${active} AND r.resource_key = ? FOR UPDATE`, [input.domain, resourceKey]);
      if (occupied.length >= this.policy.maxPerResourceConcurrent) return refuse('RESOURCE_CONCURRENCY');
    }
    const hourly = new Set(rows.filter(row => row.mode === 'automatic' && row.hour === time.hour).map(row => row.request_id));
    if (input.mode === 'automatic' && !hourly.has(input.requestId) && hourly.size >= this.policy.maxAutomaticRequestsPerHour) return refuse('AUTOMATIC_FREQUENCY');
    const tokenRows = rows.filter(row => row.day === time.day || ['reserved', 'sent', 'unknown'].includes(row.state));
    const tokens = (lane?: string) => tokenRows.filter(row => !lane || row.mode === lane).reduce((sum, row) => sum + BigInt(row.charged_tokens), 0n);
    if (input.mode === 'automatic' && tokens('automatic') + BigInt(input.reserveTokens) > BigInt(this.policy.maxAutomaticTokensPerDay)) return refuse('AUTOMATIC_DAILY_TOKENS');
    if (tokens() + BigInt(input.reserveTokens) > BigInt(this.policy.maxTotalTokensPerDay)) return refuse('TOTAL_DAILY_TOKENS');
    const id = randomUUID();
    await connection.execute(`INSERT INTO investigation_budget_ledger (id, request_id, operation_id, domain_key, mode,
      command_hash, request_budget_hash, reservation_snapshot, reserved_tokens, reserved_cost_micros,
      charged_tokens, charged_cost_micros, cost_status, budget_day, budget_hour)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, 'not_applicable', ?, ?)`,
    [id, input.requestId, input.operationId, input.domain, input.mode, commandHash, requestHash, JSON.stringify(input),
      input.reserveTokens, input.reserveTokens, time.day, time.hour]);
    for (const resourceKey of resourceKeys) await connection.execute('INSERT INTO investigation_budget_resources (reservation_id, resource_key) VALUES (?, ?)', [id, resourceKey]);
    return { admission: { accepted: true, reused: false, reservation: await this.readInTransaction(connection, id) }, commandHash };
  }
  async reserve(input: BudgetReservationInput): Promise<BudgetAdmission> {
    // Validate/copy synchronously before transaction acquisition.
    const copy = this.input(input);
    return this.transaction(connection => this.reserveInTransaction(connection, copy));
  }
  /** Commit intent BEFORE any external call. Restart never automatically replays sent. */
  async markSent(id: string): Promise<BudgetReservation & { dispatchAllowed: boolean }> {
    let dispatchAllowed = false;
    const reservation = await this.mutate(id, async (connection, row) => {
      if (row.state === 'reserved') {
        await connection.execute("UPDATE investigation_budget_ledger SET state = 'sent', sent_at = UTC_TIMESTAMP(3) WHERE id = ?", [id]);
        dispatchAllowed = true;
      }
      else if (!['sent', 'unknown'].includes(row.state)) throw new BudgetLedgerError('BUDGET_TRANSITION_INVALID');
    });
    return { ...reservation, dispatchAllowed };
  }
  cancelUnsent(id: string): Promise<BudgetReservation> {
    return this.transaction(connection => this.cancelUnsentInTransaction(connection, id));
  }
  /** Same-connection port. Caller proves no durable execution could have sent.
   * Domain/row locks serialize this transition against markSent. */
  cancelUnsentInTransaction(connection: TransactionConnection, id: string): Promise<BudgetReservation> {
    return this.mutateInTransaction(connection, id, (c, row) => this.cancelReserved(c, row));
  }
  /** Cancellation of an unowned retry is NOT proof of unsent execution. Keep
   * original token/concurrency allowance until a trusted terminal receipt resolves it.
   * Known settlements and previous cancellations are immutable here. */
  retainUnknownInTransaction(connection: TransactionConnection, id: string): Promise<BudgetReservation> {
    return this.mutateInTransaction(connection, id, async (c, row) => {
      if (['settled', 'cancelled', 'unknown'].includes(row.state)) return;
      if (!['reserved', 'sent'].includes(row.state)) throw new BudgetLedgerError('BUDGET_TRANSITION_INVALID');
      await c.execute("UPDATE investigation_budget_ledger SET state = 'unknown', charged_cost_micros = NULL, cost_status = 'not_applicable' WHERE id = ?", [id]);
    });
  }
  private async cancelReserved(connection: TransactionConnection, row: RowDataPacket): Promise<void> {
    if (row.state === 'cancelled') return;
    if (row.state !== 'reserved') throw new BudgetLedgerError('BUDGET_TRANSITION_INVALID');
    await connection.execute(`UPDATE investigation_budget_ledger SET state = 'cancelled', charged_tokens = 0,
      charged_cost_micros = NULL, cost_status = 'not_applicable', settled_at = UTC_TIMESTAMP(3) WHERE id = ?`, [row.id]);
  }
  /** Trusted terminal receipt only. A per-provider-turn receipt must NOT release
   * an execution's concurrency slot or remaining allocation. */
  async settle(id: string, usage: BudgetUsage | null): Promise<BudgetReservation> {
    const value = usage === null ? null : budgetUsage(usage);
    return this.mutate(id, async (connection, row) => {
      const settlementHash = hash(value);
      if (row.state === 'settled') {
        if (row.settlement_hash !== settlementHash) throw new BudgetLedgerError('BUDGET_CONFLICT');
        return;
      }
      if (!['sent', 'unknown'].includes(row.state)) throw new BudgetLedgerError('BUDGET_TRANSITION_INVALID');
      if (value === null) {
        if (row.state === 'unknown') return;
        await connection.execute("UPDATE investigation_budget_ledger SET state = 'unknown', charged_cost_micros = NULL, cost_status = 'not_applicable' WHERE id = ?", [id]);
        return;
      }
      const measured = measuredBudget(value);
      await connection.execute(`UPDATE investigation_budget_ledger SET state = 'settled', charged_tokens = ?,
        charged_cost_micros = NULL, cost_status = 'not_applicable', usage_snapshot = ?, settlement_hash = ?, settled_at = UTC_TIMESTAMP(3) WHERE id = ?`,
      [measured.tokens, JSON.stringify(value), settlementHash, id]);
    });
  }
  async read(id: string): Promise<BudgetReservation> {
    if (!uuid.test(id)) throw invalid();
    return this.transaction(connection => this.readInTransaction(connection, id));
  }
  private async readInTransaction(connection: TransactionConnection, id: string): Promise<BudgetReservation> {
    const [row] = await select(connection, 'SELECT * FROM investigation_budget_ledger WHERE id = ?', [id]);
    if (!row) throw new BudgetLedgerError('BUDGET_NOT_FOUND');
    return record(row);
  }
  private async lockDomain(connection: TransactionConnection, domain: string, create = false): Promise<RowDataPacket> {
    if (create) await connection.execute(`INSERT INTO investigation_budget_domains (domain_key, policy_hash, policy_snapshot)
      VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE domain_key = domain_key`, [domain, hash(this.policy), JSON.stringify(this.policy)]);
    const [row] = await select(connection, 'SELECT policy_hash, policy_snapshot FROM investigation_budget_domains WHERE domain_key = ? FOR UPDATE', [domain]);
    if (!row) throw new BudgetLedgerError('BUDGET_NOT_FOUND');
    // Settlement must remain possible after config changes; the caller decides
    // whether a NEW allocation needs the policy hash check, while an existing
    // receipt stays reusable in its own domain.
    return row;
  }
  private async mutate(id: string, work: (connection: TransactionConnection, row: RowDataPacket) => Promise<void>): Promise<BudgetReservation> {
    return this.transaction(connection => this.mutateInTransaction(connection, id, work));
  }
  private async mutateInTransaction(connection: TransactionConnection, id: string,
    work: (connection: TransactionConnection, row: RowDataPacket) => Promise<void>): Promise<BudgetReservation> {
    if (!uuid.test(id)) throw invalid();
    const [location] = await select(connection, 'SELECT domain_key FROM investigation_budget_ledger WHERE id = ?', [id]);
    if (!location) throw new BudgetLedgerError('BUDGET_NOT_FOUND');
    await this.lockDomain(connection, location.domain_key.toString());
    const [row] = await select(connection, 'SELECT * FROM investigation_budget_ledger WHERE id = ? FOR UPDATE', [id]);
    if (!row) throw new BudgetLedgerError('BUDGET_NOT_FOUND');
    await work(connection, row);
    const [updated] = await select(connection, 'SELECT * FROM investigation_budget_ledger WHERE id = ? FOR UPDATE', [id]);
    return record(updated);
  }
  private async transaction<T>(work: (connection: TransactionConnection) => Promise<T>): Promise<T> {
    const pool = this.poolProvider();
    if (!pool) throw new BudgetLedgerError('BUDGET_STORE_UNAVAILABLE');
    return new OutboxService(pool as unknown as TransactionPool).transaction(work);
  }
}
