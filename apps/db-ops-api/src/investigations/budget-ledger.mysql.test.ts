import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MigrationRunner } from '../migrations/runner.js';
import { OutboxService, type TransactionConnection, type TransactionPool } from '../workflows/outbox-service.js';
import { createMysqlTestSchema, withPreMigrationUpgrade, type MysqlTestSchema } from '../../tests/helpers/index.js';
import { MysqlInvestigationBudgetLedger, type BudgetAdmission, type BudgetPolicy, type BudgetReservationInput } from './budget-ledger.js';
import { INVESTIGATION_PROFILES, investigationProfileHash } from './profiles.js';
import { investigationBudgetConfiguration } from './session-bridge.js';

const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

describe('durable investigation budget, real MySQL and formal migrations', () => {
  let schema: MysqlTestSchema, pool: Pool;
  const basePolicy: BudgetPolicy = {
    maxConcurrent: 4, manualReserved: 1, maxPerResourceConcurrent: 2,
    maxAutomaticRequestsPerHour: 20, maxAutomaticTokensPerDay: 1_000_000, maxTotalTokensPerDay: 2_000_000,
  };
  const ledger = (change: Partial<BudgetPolicy> = {}) => new MysqlInvestigationBudgetLedger(() => pool, { ...basePolicy, ...change });
  const count = (table: string) => schema.count(table);
  const accepted = (value: BudgetAdmission) => {
    expect(value.accepted).toBe(true);
    if (value.accepted === false) throw new Error(value.reason);
    return value.reservation;
  };
  const costCols = async (id: string, target: Pool = pool) =>
    (await target.query<RowDataPacket[]>('SELECT reserved_cost_micros, charged_cost_micros, cost_status FROM investigation_budget_ledger WHERE id = ?', [id]))[0][0];

  async function seedRequestRow(target: Pool, resourceIds: number[], profile = INVESTIGATION_PROFILES.ops) {
    const investigationId = randomUUID(), requestId = randomUUID();
    const snapshot = { profileId: profile.id, profileVersion: profile.version, authority: { profileHash: investigationProfileHash(profile) } };
    await target.execute("INSERT INTO chat_sessions (session_id, user_id, title) VALUES (?, 1, 'Budget fixture')", [investigationId]);
    await target.execute(
      `INSERT INTO investigations (id, title, goal, profile_id, profile_version, session_id, owner_kind, owner_id, scope_version)
       VALUES (?, 'Budget', 'Read only', ?, ?, ?, 'user', 1, ?)`,
      [investigationId, profile.id, profile.version, investigationId, 'a'.repeat(64)],
    );
    for (const id of resourceIds) await target.execute("INSERT INTO investigation_resources VALUES (?, 'instance', ?, 'primary')", [investigationId, id]);
    await target.execute(
      `INSERT INTO investigation_requests (id, investigation_id, actor_kind, actor_id, idempotency_key, request_hash, request_snapshot, job_id, accepted_version)
       VALUES (?, ?, 'user', 1, ?, ?, ?, ?, 1)`,
      [requestId, investigationId, requestId, 'b'.repeat(64), JSON.stringify(snapshot), randomUUID()],
    );
    return { investigationId, requestId, profile, snapshot };
  }

  async function input(resourceIds: number[] = [1], change: Partial<BudgetReservationInput> = {}): Promise<BudgetReservationInput> {
    const profile = change.profile ?? INVESTIGATION_PROFILES.ops;
    const { requestId } = await seedRequestRow(pool, resourceIds, profile);
    return { requestId, operationId: 'initial', domain: 'test-security-domain', mode: 'automatic', profile, reserveTokens: 1_000, ...change };
  }

  async function finish(service: MysqlInvestigationBudgetLedger, command: BudgetReservationInput, tokens = 600) {
    const reservation = accepted(await service.reserve(command));
    await service.markSent(reservation.id);
    return service.settle(reservation.id, { inputTokens: tokens, cachedInputTokens: 0, outputTokens: 0 });
  }

  async function reuseInTx(target: Pool, service: MysqlInvestigationBudgetLedger, requestId: string, opts: { domain: string; mode: 'automatic' | 'manual'; profile: typeof INVESTIGATION_PROFILES.ops }) {
    const conn = await target.getConnection();
    try {
      await conn.beginTransaction();
      const reused = await service.reuseExecutionInTransaction(conn as unknown as TransactionConnection, requestId, opts);
      await conn.commit();
      return reused;
    } catch (e) { await conn.rollback().catch(() => undefined); throw e; }
    finally { conn.release(); }
  }

  beforeAll(async () => {
    schema = await createMysqlTestSchema({
      port: Number(process.env.BUDGET_TEST_MYSQL_PORT),
      passwordEnv: 'BUDGET_TEST_MYSQL_PASSWORD',
      prefix: 'budget_test', connectionLimit: 16, supportBigNumbers: true, bigNumberStrings: true,
      schemaMode: 'fixture-verify', dockerFallback: true, dockerNamePrefix: 'slide-budget',
    });
    pool = schema.pool;
    await pool.execute("INSERT IGNORE INTO users (id, username, password_hash, email) VALUES (1, 'budget-fixture', 'not-a-login-hash', 'budget@example.invalid')");
  }, 120_000);

  beforeEach(async () => {
    await pool.query('DROP TRIGGER IF EXISTS budget_injected_failure');
    await schema.clearTables(['investigation_budget_resources', 'investigation_budget_ledger', 'investigation_budget_domains', 'investigation_requests', 'investigation_resources', 'investigations', 'chat_sessions']);
  });

  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => { await schema?.close(); }, 30_000);

  it('uses the exact factory policy for a new automatic million allocation while preserving old domains', async () => {
    vi.stubEnv('INVESTIGATION_MAX_TOKENS', '1000000');
    vi.stubEnv('INVESTIGATION_AUTOMATIC_DAILY_TOKENS', '1000000');
    vi.stubEnv('INVESTIGATION_BUDGET_DOMAIN', undefined);
    const original = investigationBudgetConfiguration();
    const originalLedger = new MysqlInvestigationBudgetLedger(() => pool, original.policy, original.maxExecutionTokens);
    const { operationId: _u1, ...exec1 } = await input([1], { domain: original.domain, reserveTokens: 1000000 });
    const first = accepted(await originalLedger.reserveExecution(exec1));
    expect(first).toMatchObject({ reservedTokens: 1000000, domain: original.domain });
    const { operationId: _u2, ...exec2 } = await input([2], { domain: original.domain, reserveTokens: 1000000 });
    expect(await originalLedger.reserveExecution(exec2)).toEqual({ accepted: false, reason: 'AUTOMATIC_DAILY_TOKENS' });
    const [oldDomain] = await schema.rows('SELECT * FROM investigation_budget_domains WHERE domain_key=?', [original.domain]);

    vi.stubEnv('INVESTIGATION_AUTOMATIC_DAILY_TOKENS', '2000000');
    const changed = investigationBudgetConfiguration();
    const changedLedger = new MysqlInvestigationBudgetLedger(() => pool, changed.policy, changed.maxExecutionTokens);
    await expect(changedLedger.reserveExecution(exec2)).rejects.toMatchObject({ code: 'BUDGET_POLICY_CONFLICT' });
    await originalLedger.markSent(first.id);
    await originalLedger.settle(first.id, { inputTokens: 1000000, cachedInputTokens: 0, outputTokens: 0 });
    expect(await reuseInTx(pool, changedLedger, exec1.requestId, { domain: original.domain, mode: 'automatic', profile: INVESTIGATION_PROFILES.ops }))
      .toEqual({ ...first, state: 'settled', chargedTokens: 1000000, usage: { inputTokens: 1000000, cachedInputTokens: 0, outputTokens: 0 } });

    vi.stubEnv('INVESTIGATION_BUDGET_DOMAIN', 'max207-investigation-1m-v1:v2');
    const configured = investigationBudgetConfiguration();
    const service = new MysqlInvestigationBudgetLedger(() => pool, configured.policy, configured.maxExecutionTokens);
    const { operationId: _u3, ...freshExec } = await input([3], { domain: configured.domain, reserveTokens: 1000000 });
    const allocation = accepted(await service.reserveExecution(freshExec));
    expect(allocation).toMatchObject({ reservedTokens: 1000000, domain: configured.domain });
    expect(await reuseInTx(pool, new MysqlInvestigationBudgetLedger(() => pool, configured.policy, configured.maxExecutionTokens), freshExec.requestId, { domain: configured.domain, mode: 'automatic', profile: INVESTIGATION_PROFILES.ops })).toEqual(allocation);
    expect((await schema.rows('SELECT * FROM investigation_budget_domains WHERE domain_key=?', [original.domain]))[0]).toEqual(oldDomain);
    await service.markSent(allocation.id);
    await service.settle(allocation.id, null);
    const { operationId: _u4, ...nextExec } = await input([4], { mode: 'manual', domain: configured.domain, reserveTokens: 1 });
    expect(accepted(await service.reserveExecution(nextExec))).toMatchObject({ reservedTokens: 1, domain: configured.domain });
    expect((await service.read(allocation.id)).chargedTokens).toBe(1000000);
  });

  it('persists and restores a million-token allocation without rewriting frozen authority', async () => {
    const command = await input([1], { mode: 'manual', operationId: 'unused', reserveTokens: 1000000 });
    const readAuthority = async () => {
      const snap = (await schema.rows('SELECT request_snapshot FROM investigation_requests WHERE id=?', [command.requestId]))[0].request_snapshot;
      return (typeof snap === 'string' ? JSON.parse(snap) : snap).authority;
    };
    const authority = await readAuthority();
    const service = new MysqlInvestigationBudgetLedger(() => pool, basePolicy, 1000000);
    const { operationId: _u, ...execution } = command;
    const allocation = accepted(await service.reserveExecution(execution));
    expect(allocation.reservedTokens).toBe(1000000);
    const fresh = new MysqlInvestigationBudgetLedger(() => pool, basePolicy, 1000000);
    expect(await reuseInTx(pool, fresh, command.requestId, { domain: command.domain, mode: command.mode, profile: command.profile })).toEqual(allocation);
    expect(await readAuthority()).toEqual(authority);
    expect(command.profile.budget.maxTokens).toBe(32000);
    await service.markSent(allocation.id);
    await service.settle(allocation.id, null);
    expect(await fresh.read(allocation.id)).toMatchObject({ state: 'unknown', reservedTokens: 1000000, chargedTokens: 1000000 });
    expect(() => ledger().reserveExecution(execution)).toThrow('BUDGET_INPUT_INVALID');
  });

  it('preserves an existing 32000 receipt under the expanded deployment ceiling', async () => {
    const { operationId: _u, ...execution } = await input([1], { mode: 'manual', reserveTokens: 32000 });
    const allocation = accepted(await ledger().reserveExecution(execution));
    const expanded = new MysqlInvestigationBudgetLedger(() => pool, basePolicy, 1000000);
    const restored = await reuseInTx(pool, expanded, execution.requestId, { domain: execution.domain, mode: execution.mode, profile: execution.profile });
    expect(restored).toEqual(allocation);
    expect(restored.reservedTokens).toBe(32000);
  });

  it('formal migration is registered once and repeats with unchanged ledger', async () => {
    const before = await new MigrationRunner(pool).inspect();
    for (const id of ['114_investigation_budget_ledger.sql', '175_investigation_budget_cost_nullable.sql']) {
      expect(before.filter(r => r.migration_id === id)).toHaveLength(1);
      expect(before.find(r => r.migration_id === id)?.status).toBe('completed');
    }
    const reservation = accepted(await ledger().reserve(await input()));
    await new MigrationRunner(pool).run();
    expect(await new MigrationRunner(pool).inspect()).toEqual(before);
    expect((await ledger().read(reservation.id)).chargedTokens).toBe(1_000);
    expect(await costCols(reservation.id)).toEqual({ reserved_cost_micros: null, charged_cost_micros: null, cost_status: 'not_applicable' });
    const columns = await schema.rows("SELECT COLUMN_COMMENT FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME LIKE 'investigation_budget_%'", [schema.database]);
    expect(columns.length).toBeGreaterThan(20);
    expect(columns.every(r => r.COLUMN_COMMENT)).toBe(true);
  });

  it('100 concurrent same-key reservations reuse exactly one persisted allocation', async () => {
    const command = await input();
    const values = await Promise.all(Array.from({ length: 100 }, () => ledger().reserve(command)));
    expect(new Set(values.map(v => accepted(v).id)).size).toBe(1);
    expect(values.filter(v => v.accepted && !v.reused)).toHaveLength(1);
    expect(await count('investigation_budget_ledger')).toBe(1);
    expect(await count('investigation_budget_resources')).toBe(1);
  }, 30_000);

  it('100 competing requests cannot oversell automatic slots; manual capacity survives', async () => {
    const commands = await Promise.all(Array.from({ length: 100 }, (_, i) => input([i + 1])));
    const values = await Promise.all(commands.map(c => ledger().reserve(c)));
    expect(values.filter(v => v.accepted)).toHaveLength(3);
    expect(values.filter(v => v.accepted === false && v.reason === 'MANUAL_CAPACITY_RESERVED')).toHaveLength(97);
    expect(accepted(await ledger().reserve(await input([200], { mode: 'manual' }))).state).toBe('reserved');
    expect(await ledger().reserve(await input([201], { mode: 'manual' }))).toEqual({ accepted: false, reason: 'GLOBAL_CONCURRENCY' });
    expect(await count('investigation_budget_ledger')).toBe(4);
  }, 30_000);

  it('all required resources enforce concurrency, irrespective of array order', async () => {
    const service = ledger({ maxConcurrent: 20, manualReserved: 0 });
    const commands = await Promise.all(Array.from({ length: 30 }, (_, i) => input(i % 2 ? [1, 2] : [2, 1])));
    const results = await Promise.all(commands.map(c => service.reserve(c)));
    expect(results.filter(v => v.accepted)).toHaveLength(2);
    expect(results.filter(v => v.accepted === false && v.reason === 'RESOURCE_CONCURRENCY')).toHaveLength(28);
    expect(await count('investigation_budget_resources')).toBe(4);
    expect((await service.reserve(await input([3]))).accepted).toBe(true);
  });

  it('simultaneous token allocations never oversell the daily token ceiling', async () => {
    const service = ledger({ maxConcurrent: 100, manualReserved: 0, maxAutomaticRequestsPerHour: 100, maxAutomaticTokensPerDay: 3_000 });
    const commands = await Promise.all(Array.from({ length: 50 }, (_, i) => input([i + 1])));
    const results = await Promise.all(commands.map(c => service.reserve(c)));
    expect(results.filter(v => v.accepted)).toHaveLength(3);
    expect(results.filter(v => v.accepted === false && v.reason === 'AUTOMATIC_DAILY_TOKENS')).toHaveLength(47);
  });

  it('frequency counts accepted requests including pre-dispatch cancellation', async () => {
    const service = ledger({ maxAutomaticRequestsPerHour: 2 });
    for (let i = 0; i < 2; i++) await service.cancelUnsent(accepted(await service.reserve(await input())).id);
    expect(await service.reserve(await input())).toEqual({ accepted: false, reason: 'AUTOMATIC_FREQUENCY' });
    expect((await service.reserve(await input([2], { mode: 'manual' }))).accepted).toBe(true);
  });

  it('distinct sequential execution operations of one request share its hourly frequency quota', async () => {
    const service = ledger({ maxAutomaticRequestsPerHour: 1 }), command = await input();
    await finish(service, command, 100);
    expect((await service.reserve({ ...command, operationId: 'next' })).accepted).toBe(true);
    expect(await service.reserve(await input([2]))).toEqual({ accepted: false, reason: 'AUTOMATIC_FREQUENCY' });
  });

  it.each([
    { policy: { maxAutomaticTokensPerDay: 1_000 }, mode: 'automatic', reason: 'AUTOMATIC_DAILY_TOKENS' },
    { policy: { maxAutomaticTokensPerDay: 1_000, maxTotalTokensPerDay: 1_000 }, mode: 'manual', reason: 'TOTAL_DAILY_TOKENS' },
  ] as const)('known settlement participates in %s limits', async ({ policy, mode, reason }) => {
    const service = ledger(policy);
    await finish(service, await input([1], { mode }), 600);
    expect(await service.reserve(await input([2], { mode }))).toEqual({ accepted: false, reason });
  });

  it('unknown dispatch cannot release tokens or slot and survives UTC day changes', async () => {
    const service = ledger({ maxConcurrent: 10, manualReserved: 0, maxAutomaticTokensPerDay: 1_000 });
    const reservation = accepted(await service.reserve(await input()));
    await service.markSent(reservation.id);
    expect(await service.settle(reservation.id, null)).toMatchObject({ state: 'unknown', chargedTokens: 1_000, usage: null });
    expect(await service.settle(reservation.id, null)).toEqual(await service.read(reservation.id));
    await pool.execute('UPDATE investigation_budget_ledger SET budget_day = DATE_SUB(UTC_DATE(), INTERVAL 1 DAY), budget_hour = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 DAY) WHERE id = ?', [reservation.id]);
    expect(await service.reserve(await input([2]))).toEqual({ accepted: false, reason: 'AUTOMATIC_DAILY_TOKENS' });
    await expect(service.cancelUnsent(reservation.id)).rejects.toMatchObject({ code: 'BUDGET_TRANSITION_INVALID' });
    expect(await service.settle(reservation.id, { inputTokens: 100, cachedInputTokens: 40, outputTokens: 20 })).toMatchObject({ state: 'settled', chargedTokens: 120 });
    expect(await costCols(reservation.id)).toEqual({ reserved_cost_micros: null, charged_cost_micros: null, cost_status: 'not_applicable' });
    expect((await service.reserve(await input([3]))).accepted).toBe(true);
  });

  it('sent but unsettled intent remains fully reserved after crossing a day', async () => {
    const service = ledger({ maxConcurrent: 1, manualReserved: 0 });
    const reservation = accepted(await service.reserve(await input()));
    await service.markSent(reservation.id);
    await pool.execute('UPDATE investigation_budget_ledger SET budget_day = DATE_SUB(UTC_DATE(), INTERVAL 1 DAY) WHERE id = ?', [reservation.id]);
    expect(await service.reserve(await input([2]))).toEqual({ accepted: false, reason: 'GLOBAL_CONCURRENCY' });
    expect(await service.read(reservation.id)).toMatchObject({ state: 'sent', chargedTokens: 1_000 });
  });

  it('known settlement succeeds without pricing configuration and never writes monetary values', async () => {
    const service = ledger({ maxAutomaticTokensPerDay: 2_000 });
    const result = await finish(service, await input([1]), 100);
    expect(result).toMatchObject({ state: 'settled', chargedTokens: 100 });
    expect(await costCols(result.id)).toEqual({ reserved_cost_micros: null, charged_cost_micros: null, cost_status: 'not_applicable' });
    await pool.execute('UPDATE investigation_budget_ledger SET budget_day = DATE_SUB(UTC_DATE(), INTERVAL 1 DAY)');
    expect((await service.reserve(await input([2]))).accepted).toBe(true);
  });

  it('known prior-day usage does not charge the new UTC day; exact request retry stays deduped', async () => {
    const service = ledger({ maxAutomaticTokensPerDay: 1_000, maxAutomaticRequestsPerHour: 1 }), command = await input();
    const original = await finish(service, command, 600);
    await pool.execute('UPDATE investigation_budget_ledger SET budget_day = DATE_SUB(UTC_DATE(), INTERVAL 1 DAY), budget_hour = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 DAY)');
    expect(await service.reserve(command)).toMatchObject({ accepted: true, reused: true, reservation: { id: original.id, state: 'settled' } });
    expect((await service.reserve(await input([2]))).accepted).toBe(true);
  });

  it('100 concurrent settlement receipts deduct once and conflicting receipts fail closed', async () => {
    const service = ledger(), reservation = accepted(await service.reserve(await input()));
    await service.markSent(reservation.id);
    const usage = { inputTokens: 400, cachedInputTokens: 100, outputTokens: 200 };
    const results = await Promise.all(Array.from({ length: 100 }, () => ledger().settle(reservation.id, usage)));
    expect(results.every(r => r.chargedTokens === 600 && r.state === 'settled')).toBe(true);
    expect(await count('investigation_budget_ledger')).toBe(1);
    await expect(service.settle(reservation.id, { ...usage, outputTokens: 201 })).rejects.toMatchObject({ code: 'BUDGET_CONFLICT' });
    expect((await service.read(reservation.id)).chargedTokens).toBe(600);
  });

  it('records real usage over the estimate without hiding overspend', async () => {
    const service = ledger({ maxAutomaticTokensPerDay: 1_000 });
    expect(await finish(service, await input(), 1_500)).toMatchObject({ chargedTokens: 1_500 });
    expect(await service.reserve(await input([2]))).toEqual({ accepted: false, reason: 'AUTOMATIC_DAILY_TOKENS' });
  });

  it('per-request Profile totals and provider attempts cannot reset with a new operation', async () => {
    const service = ledger(), command = await input();
    const first = accepted(await service.reserve(command));
    expect(await service.reserve({ ...command, operationId: 'next' })).toEqual({ accepted: false, reason: 'REQUEST_ACTIVE' });
    await service.markSent(first.id);
    await service.settle(first.id, { inputTokens: 600, cachedInputTokens: 0, outputTokens: 0 });
    expect(await service.reserve({ ...command, operationId: 'oversize', reserveTokens: 32_000 })).toEqual({ accepted: false, reason: 'REQUEST_TOKEN_LIMIT' });
    for (let i = 1; i < 8; i++) await finish(service, { ...command, operationId: String(i) }, 100);
    expect(await service.reserve({ ...command, operationId: 'ninth' })).toEqual({ accepted: false, reason: 'REQUEST_ATTEMPT_LIMIT' });
  });

  it('cancelling unsent is idempotent; a cancelled key never dispatches again', async () => {
    const service = ledger(), command = await input(), reservation = accepted(await service.reserve(command));
    const cancelled = await service.cancelUnsent(reservation.id);
    expect(cancelled).toMatchObject({ state: 'cancelled', chargedTokens: 0 });
    expect(await costCols(reservation.id)).toEqual({ reserved_cost_micros: null, charged_cost_micros: null, cost_status: 'not_applicable' });
    expect(await service.cancelUnsent(reservation.id)).toEqual(cancelled);
    expect(accepted(await service.reserve(command))).toEqual(cancelled);
    await expect(service.markSent(reservation.id)).rejects.toMatchObject({ code: 'BUDGET_TRANSITION_INVALID' });
    await expect(service.settle(reservation.id, null)).rejects.toMatchObject({ code: 'BUDGET_TRANSITION_INVALID' });
  });

  it('only one concurrent committed dispatch intent permits an external send', async () => {
    const reservation = accepted(await ledger().reserve(await input()));
    const intents = await Promise.all(Array.from({ length: 100 }, () => ledger().markSent(reservation.id)));
    expect(intents.filter(r => r.dispatchAllowed)).toHaveLength(1);
    expect(intents.every(r => r.state === 'sent')).toBe(true);
    await ledger().settle(reservation.id, null);
    expect(await ledger().markSent(reservation.id)).toMatchObject({ state: 'unknown', dispatchAllowed: false });
  });

  it('exact operation bytes and different request IDs do not accidentally merge', async () => {
    const service = ledger(), firstCmd = await input();
    const first = await finish(service, firstCmd, 100);
    const second = accepted(await service.reserve({ ...firstCmd, operationId: 'initial ' }));
    const other = accepted(await service.reserve(await input([2])));
    expect(new Set([first.id, second.id, other.id]).size).toBe(3);
  });

  it('changed request Profile, lane, domain or reservation payload cannot reuse the key', async () => {
    const service = ledger(), command = await input();
    await finish(service, command);
    for (const change of [{ reserveTokens: 999 }, { mode: 'manual' as const }, { domain: 'another-domain' }])
      await expect(service.reserve({ ...command, ...change })).rejects.toMatchObject({ code: 'BUDGET_CONFLICT' });
    await expect(service.reserve({ ...command, operationId: 'new-domain-op', domain: 'another-domain' })).rejects.toMatchObject({ code: 'BUDGET_CONFLICT' });
    await expect(service.reserve({ ...command, profile: { ...command.profile, version: 2 } })).rejects.toMatchObject({ code: 'BUDGET_REQUEST_INVALID' });
  });

  it('different frozen Profile versions remain independent while missing authority fails closed', async () => {
    const service = ledger();
    const v1 = await input([1]), v2 = await input([2], { profile: { ...INVESTIGATION_PROFILES.ops, version: 2 } });
    expect(accepted(await service.reserve(v1)).id).not.toBe(accepted(await service.reserve(v2)).id);
    const missing = await input([3]);
    await pool.execute("UPDATE investigation_requests SET request_snapshot = JSON_REMOVE(request_snapshot, '$.authority') WHERE id = ?", [missing.requestId]);
    await expect(service.reserve(missing)).rejects.toMatchObject({ code: 'BUDGET_REQUEST_INVALID' });
    expect(await count('investigation_budget_ledger')).toBe(2);
  });

  it('resource ceilings come from all persisted scopes, never a caller subset', async () => {
    const service = ledger({ maxPerResourceConcurrent: 1 }), command = await input([1, 2]);
    await finish(service, command);
    await pool.execute("INSERT INTO investigation_resources SELECT investigation_id, 'instance', 3, 'related' FROM investigation_requests WHERE id = ?", [command.requestId]);
    await expect(service.reserve(command)).rejects.toMatchObject({ code: 'BUDGET_CONFLICT' });
    await expect(service.reserve({ ...command, operationId: 'changed-scope' })).rejects.toMatchObject({ code: 'BUDGET_CONFLICT' });
    accepted(await service.reserve(await input([2, 4])));
    expect(await service.reserve(await input([4, 5]))).toEqual({ accepted: false, reason: 'RESOURCE_CONCURRENCY' });
  }, 15_000);

  it('zero-resource System requests consume a durable platform component quota', async () => {
    const service = ledger({ maxPerResourceConcurrent: 1 });
    accepted(await service.reserve(await input([], { profile: INVESTIGATION_PROFILES.system })));
    expect(await service.reserve(await input([], { profile: INVESTIGATION_PROFILES.system }))).toEqual({ accepted: false, reason: 'RESOURCE_CONCURRENCY' });
    expect(await count('investigation_budget_resources')).toBe(1);
  });

  it('policy loosening fails closed but original reservations can still settle', async () => {
    const reservation = accepted(await ledger().reserve(await input()));
    const changed = ledger({ maxConcurrent: 100 });
    await expect(changed.reserve(await input([2]))).rejects.toMatchObject({ code: 'BUDGET_POLICY_CONFLICT' });
    await changed.markSent(reservation.id);
    expect(await changed.settle(reservation.id, { inputTokens: 1, cachedInputTokens: 0, outputTokens: 0 })).toMatchObject({ state: 'settled', chargedTokens: 1 });
  });

  it.each(['investigation_budget_ledger', 'investigation_budget_resources'])('SQL failure inserting %s rolls back entire reservation and permits retry', async table => {
    const command = await input();
    await pool.query(`CREATE TRIGGER budget_injected_failure BEFORE INSERT ON ${table} FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'BUDGET_TEST_INJECTED_FAILURE'`);
    await expect(ledger().reserve(command)).rejects.toThrow('BUDGET_TEST_INJECTED_FAILURE');
    for (const name of ['investigation_budget_domains', 'investigation_budget_ledger', 'investigation_budget_resources']) expect(await count(name)).toBe(0);
    await pool.query('DROP TRIGGER budget_injected_failure');
    expect((await ledger().reserve(command)).accepted).toBe(true);
  });

  it('settlement SQL failure retains the sent reservation and retry records one charge', async () => {
    const service = ledger(), reservation = accepted(await service.reserve(await input()));
    await service.markSent(reservation.id);
    await pool.query("CREATE TRIGGER budget_injected_failure BEFORE UPDATE ON investigation_budget_ledger FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'BUDGET_TEST_INJECTED_FAILURE'");
    const usage = { inputTokens: 100, cachedInputTokens: 0, outputTokens: 0 };
    await expect(service.settle(reservation.id, usage)).rejects.toThrow('BUDGET_TEST_INJECTED_FAILURE');
    expect(await service.read(reservation.id)).toMatchObject({ state: 'sent', chargedTokens: 1_000 });
    await pool.query('DROP TRIGGER budget_injected_failure');
    expect(await service.settle(reservation.id, usage)).toMatchObject({ state: 'settled', chargedTokens: 100 });
  });

  it('same transaction composition rolls back caller writes as well as the budget', async () => {
    const command = await input();
    await expect(new OutboxService(pool as unknown as TransactionPool).transaction(async conn => {
      await conn.execute('UPDATE investigations SET title = ? WHERE id = (SELECT investigation_id FROM investigation_requests WHERE id = ?)', ['changed', command.requestId]);
      accepted(await ledger().reserveInTransaction(conn, command));
      throw new Error('CALLER_ROLLBACK');
    })).rejects.toThrow('CALLER_ROLLBACK');
    expect(await count('investigation_budget_ledger')).toBe(0);
    expect((await schema.rows('SELECT title FROM investigations'))[0].title).toBe('Budget');
  });

  it('quota reads are current even after a caller establishes an older repeatable-read snapshot', async () => {
    const command = await input([1]), competing = await input([2]), service = ledger({ maxConcurrent: 1, manualReserved: 0 });
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query('SELECT * FROM investigation_budget_ledger');
      accepted(await service.reserve(competing));
      expect(await service.reserveInTransaction(conn as unknown as TransactionConnection, command)).toEqual({ accepted: false, reason: 'GLOBAL_CONCURRENCY' });
      await conn.commit();
    } finally { await conn.rollback(); conn.release(); }
  });

  it('a new process and independent pool recover unknown reservation without spending again', async () => {
    const command = await input(), reservation = accepted(await ledger().reserve(command));
    await ledger().markSent(reservation.id);
    await ledger().settle(reservation.id, null);
    await pool.end();
    pool = mysql.createPool(schema.options);
    schema.pool = pool;
    const source = new URL('./budget-ledger.ts', import.meta.url).href;
    const script = `import mysql from 'mysql2/promise';
      const { MysqlInvestigationBudgetLedger } = await import(${JSON.stringify(source)});
      const pool = mysql.createPool(JSON.parse(process.env.BUDGET_CHILD_DB));
      try { console.log(JSON.stringify(await new MysqlInvestigationBudgetLedger(() => pool, ${JSON.stringify(basePolicy)}).read(${JSON.stringify(reservation.id)}))); }
      finally { await pool.end(); }`;
    const output = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      encoding: 'utf8', env: { ...process.env, BUDGET_CHILD_DB: JSON.stringify(schema.options) }, timeout: 20_000,
    });
    expect(JSON.parse(output)).toMatchObject({ id: reservation.id, state: 'unknown', chargedTokens: 1_000 });
    expect(await ledger().reserve(command)).toMatchObject({ accepted: true, reused: true, reservation: { id: reservation.id, state: 'unknown' } });
    expect(await count('investigation_budget_ledger')).toBe(1);
  });

  it('pre114 upgrade and application rollback preserve unknown records and block destructive deletion', async () => {
    await withPreMigrationUpgrade(schema.admin, schema.options, 'budget_pre114', id => id < '114_', async ({ pool: upgraded, priorDir }) => {
      await new MigrationRunner(upgraded, priorDir).run();
      expect((await upgraded.query<RowDataPacket[]>("SHOW TABLES LIKE 'investigation_budget_ledger'"))[0]).toHaveLength(0);
      await new MigrationRunner(upgraded).run();
      await new MigrationRunner(upgraded).run();
      expect((await upgraded.query<RowDataPacket[]>("SELECT status FROM app_schema_migrations WHERE migration_id = '114_investigation_budget_ledger.sql'"))[0]).toMatchObject([{ status: 'completed' }]);
      const command = await input(), reservation = accepted(await ledger().reserve(command));
      await ledger().markSent(reservation.id);
      await ledger().settle(reservation.id, null);
      await new MigrationRunner(pool, priorDir).run();
      expect((await ledger().read(reservation.id)).state).toBe('unknown');
      await expect(pool.execute('DELETE FROM investigation_requests WHERE id = ?', [command.requestId])).rejects.toThrow();
      await new MigrationRunner(pool).run();
      expect(accepted(await ledger().reserve(command)).id).toBe(reservation.id);
    });
  }, 120_000);

  it('pre-175 legacy domain, historical costs, and in-flight receipts upgrade cleanly without domain rotation', async () => {
    await withPreMigrationUpgrade(schema.admin, schema.options, 'budget_pre175', id => id < '175_', async ({ pool: upgraded, priorDir }) => {
      await new MigrationRunner(upgraded, priorDir).run();
      await upgraded.execute("INSERT IGNORE INTO users (id, username, password_hash, email) VALUES (1, 'legacy-fixture', 'not-a-login-hash', 'legacy@example.invalid')");
      const legacyDomain = 'legacy-upgrade-v1';
      const upgradedPolicy: BudgetPolicy = { maxConcurrent: 3, manualReserved: 1, maxPerResourceConcurrent: 2, maxAutomaticRequestsPerHour: 20, maxAutomaticTokensPerDay: 2_500, maxTotalTokensPerDay: 4_000 };
      const legacySnap = { currency: 'USD', ...upgradedPolicy, maxCostMicrosPerDay: 1_000_000 };
      await upgraded.execute('INSERT INTO investigation_budget_domains (domain_key, policy_hash, policy_snapshot) VALUES (?, ?, ?)', [legacyDomain, sha(legacySnap), JSON.stringify(legacySnap)]);

      const seed = async (rid: number) => ({ ...(await seedRequestRow(upgraded, [rid])), resourceKey: `instance:${rid}` });
      const settledReq = await seed(1), unknownReq = await seed(2), inflightReq = await seed(3);
      const [[clock]] = await upgraded.query<RowDataPacket[]>("SELECT DATE_FORMAT(UTC_TIMESTAMP(3), '%Y-%m-%d') AS day, DATE_FORMAT(UTC_TIMESTAMP(3), '%Y-%m-%d %H:00:00') AS hour");
      const insertLegacy = async (req: Awaited<ReturnType<typeof seed>>, mode: 'automatic' | 'manual', state: 'settled' | 'unknown' | 'sent', chargedTokens: number, chargedCost: number, costStatus: string, extraSnap: object, usage?: object) => {
        const id = randomUUID(), snap = { requestId: req.requestId, operationId: `request:${req.requestId}`, domain: legacyDomain, mode, profile: req.profile, reserveTokens: 1_000, reserveCostMicros: 2_000, ...extraSnap };
        const cmdHash = sha(snap), reqHash = sha({ domain: legacyDomain, mode, profile: req.profile, resourceKeys: [req.resourceKey] });
        await upgraded.execute(
          `INSERT INTO investigation_budget_ledger (id, request_id, operation_id, domain_key, mode, command_hash, request_budget_hash, reservation_snapshot, reserved_tokens, reserved_cost_micros, charged_tokens, charged_cost_micros, cost_status, usage_snapshot, settlement_hash, state, budget_day, budget_hour, sent_at, settled_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1000, 2000, ?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(3), ${state === 'settled' ? 'UTC_TIMESTAMP(3)' : 'NULL'})`,
          [id, req.requestId, snap.operationId, legacyDomain, mode, cmdHash, reqHash, JSON.stringify(snap), chargedTokens, chargedCost, costStatus, usage ? JSON.stringify(usage) : null, usage ? sha(usage) : null, state, clock.day, clock.hour],
        );
        if (state !== 'settled') await upgraded.execute('INSERT INTO investigation_budget_resources (reservation_id, resource_key) VALUES (?, ?)', [id, req.resourceKey]);
        return { id, snap, cmdHash };
      };
      const prices = { input: 1_000_000, cachedInput: 500_000, output: 2_000_000 };
      const settledRow = await insertLegacy(settledReq, 'automatic', 'settled', 1200, 1800, 'known', { prices }, { inputTokens: 1000, cachedInputTokens: 0, outputTokens: 200 });
      const unknownRow = await insertLegacy(unknownReq, 'automatic', 'unknown', 1000, 2000, 'unknown', {});
      const inflightRow = await insertLegacy(inflightReq, 'manual', 'sent', 1000, 2000, 'reserved', { prices });
      await upgraded.execute('UPDATE investigation_requests SET request_snapshot = ? WHERE id = ?', [JSON.stringify({
        ...inflightReq.snapshot,
        budgetReceipt: { schemaVersion: 1, requestId: inflightReq.requestId, reservationId: inflightRow.id, operationId: inflightRow.snap.operationId, domain: legacyDomain, mode: 'manual', commandHash: inflightRow.cmdHash },
      }), inflightReq.requestId]);

      await new MigrationRunner(upgraded).run();
      await new MigrationRunner(upgraded).run();
      expect((await upgraded.query<RowDataPacket[]>("SELECT status FROM app_schema_migrations WHERE migration_id = '175_investigation_budget_cost_nullable.sql'"))[0]).toMatchObject([{ status: 'completed' }]);
      expect(await costCols(settledRow.id, upgraded)).toEqual({ reserved_cost_micros: '2000', charged_cost_micros: '1800', cost_status: 'known' });
      expect(await costCols(unknownRow.id, upgraded)).toEqual({ reserved_cost_micros: '2000', charged_cost_micros: '2000', cost_status: 'unknown' });

      const service = new MysqlInvestigationBudgetLedger(() => upgraded, upgradedPolicy);
      const overAuto = await seed(4);
      expect(await service.reserve({ requestId: overAuto.requestId, operationId: 'initial', domain: legacyDomain, mode: 'automatic', profile: overAuto.profile, reserveTokens: 400 })).toEqual({ accepted: false, reason: 'AUTOMATIC_DAILY_TOKENS' });
      const withinAuto = await seed(5);
      const admitted = accepted(await service.reserve({ requestId: withinAuto.requestId, operationId: 'initial', domain: legacyDomain, mode: 'automatic', profile: withinAuto.profile, reserveTokens: 200 }));
      expect(await costCols(admitted.id, upgraded)).toEqual({ reserved_cost_micros: null, charged_cost_micros: null, cost_status: 'not_applicable' });

      expect(await reuseInTx(upgraded, service, inflightReq.requestId, { domain: legacyDomain, mode: 'manual', profile: inflightReq.profile }))
        .toMatchObject({ id: inflightRow.id, state: 'sent', reservedTokens: 1_000, chargedTokens: 1_000 });
      expect(await service.settle(inflightRow.id, { inputTokens: 100, cachedInputTokens: 40, outputTokens: 20 })).toMatchObject({ id: inflightRow.id, state: 'settled', chargedTokens: 120 });
      expect(await costCols(inflightRow.id, upgraded)).toEqual({ reserved_cost_micros: '2000', charged_cost_micros: '2000', cost_status: 'reserved' });
      await service.settle(unknownRow.id, null);
      expect(await costCols(unknownRow.id, upgraded)).toEqual({ reserved_cost_micros: '2000', charged_cost_micros: '2000', cost_status: 'unknown' });

      const mutated = new MysqlInvestigationBudgetLedger(() => upgraded, { ...upgradedPolicy, maxAutomaticTokensPerDay: 3_000 });
      await expect(mutated.reserve({ requestId: (await seed(6)).requestId, operationId: 'initial', domain: legacyDomain, mode: 'manual', profile: INVESTIGATION_PROFILES.ops, reserveTokens: 10 })).rejects.toMatchObject({ code: 'BUDGET_POLICY_CONFLICT' });
      await upgraded.execute('UPDATE investigation_budget_domains SET policy_hash = ? WHERE domain_key = ?', ['0'.repeat(64), legacyDomain]);
      await expect(service.reserve({ requestId: (await seed(7)).requestId, operationId: 'initial', domain: legacyDomain, mode: 'manual', profile: INVESTIGATION_PROFILES.ops, reserveTokens: 10 })).rejects.toMatchObject({ code: 'BUDGET_POLICY_CONFLICT' });
    });
  }, 120_000);

  it.each([
    { reserveTokens: 0 }, { reserveCostMicros: 0 }, { operationId: '' }, { domain: '' }, { reserveTokens: 32_001 },
    { prices: { input: -1, cachedInput: 0, output: 0 } }, { prices: { input: 2_000_000, cachedInput: 1_000_000, output: 1_000_000 } },
  ])('invalid reservation never writes facts: %j', async change => {
    await expect(ledger().reserve({ ...(await input()), ...change } as BudgetReservationInput)).rejects.toMatchObject({ code: 'BUDGET_INPUT_INVALID' });
    expect(await count('investigation_budget_ledger')).toBe(0);
  });
});
