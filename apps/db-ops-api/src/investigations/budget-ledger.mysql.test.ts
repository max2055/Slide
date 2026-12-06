import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import mysql, { type Pool, type PoolOptions, type RowDataPacket } from 'mysql2/promise';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadMigrations, MigrationRunner } from '../migrations/runner.js';
import { OutboxService, type TransactionConnection, type TransactionPool } from '../workflows/outbox-service.js';
import { investigationBudgetConfiguration } from './session-bridge.js';
import { INVESTIGATION_PROFILES, investigationProfileHash } from './profiles.js';
import { MysqlInvestigationBudgetLedger, type BudgetAdmission, type BudgetPolicy, type BudgetReservationInput } from './budget-ledger.js';

// Never skip a required real-MySQL gate. With no supplied isolated environment,
// provision a run-owned MySQL 8.4 and clean up only that exact container.
describe('durable investigation budget, real MySQL and formal migrations', () => {
  let admin: Pool;
  let pool: Pool;
  let options: PoolOptions;
  let container: string | undefined;
  const database = `budget_test_${process.pid}_${randomUUID().replaceAll('-', '')}`;
  const basePolicy: BudgetPolicy = { maxConcurrent: 4, manualReserved: 1, maxPerResourceConcurrent: 2,
    maxAutomaticRequestsPerHour: 20, maxAutomaticTokensPerDay: 1_000_000,
    maxTotalTokensPerDay: 2_000_000 };
  const ledger = (change: Partial<BudgetPolicy> = {}) => new MysqlInvestigationBudgetLedger(() => pool, { ...basePolicy, ...change });
  const count = async (table: string) => Number((await pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM ${table}`))[0][0].n);
  const accepted = (value: BudgetAdmission) => { expect(value.accepted).toBe(true); if (value.accepted === false) throw new Error(value.reason); return value.reservation; };

  beforeAll(async () => {
    let port = Number(process.env.BUDGET_TEST_MYSQL_PORT);
    if (!port) {
      container = `slide-budget-${process.pid}-${randomUUID()}`;
      execFileSync('docker', ['run', '--detach', '--rm', '--name', container, '--env', 'MYSQL_ALLOW_EMPTY_PASSWORD=yes',
        '--publish', '127.0.0.1::3306', 'mysql:8.4'], { stdio: 'pipe' });
      port = Number(execFileSync('docker', ['port', container, '3306/tcp'], { encoding: 'utf8' }).trim().split(':').at(-1));
    }
    options = { host: '127.0.0.1', port, user: 'root', password: container ? '' : process.env.BUDGET_TEST_MYSQL_PASSWORD ?? '', timezone: 'Z',
      connectionLimit: 16, supportBigNumbers: true, bigNumberStrings: true };
    admin = mysql.createPool(options);
    const deadline = Date.now() + 45_000;
    let connected = false;
    while (Date.now() < deadline) {
      try { await admin.query('SELECT 1'); connected = true; break; } catch { await new Promise(resolve => setTimeout(resolve, 500)); }
    }
    if (!connected) throw new Error('Isolated budget MySQL unavailable; gate has NOT passed');
    await admin.query(`CREATE DATABASE ${database}`);
    pool = mysql.createPool({ ...options, database });
    await new MigrationRunner(pool).run();
    await new MigrationRunner(pool).run();
    await pool.execute("INSERT IGNORE INTO users (id, username, password_hash, email) VALUES (1, 'budget-fixture', 'not-a-login-hash', 'budget@example.invalid')");
  }, 120_000);
  beforeEach(async () => {
    await pool.query('DROP TRIGGER IF EXISTS budget_injected_failure');
    for (const table of ['investigation_budget_resources', 'investigation_budget_ledger', 'investigation_budget_domains',
      'investigation_requests', 'investigation_resources', 'investigations', 'chat_sessions']) await pool.query(`DELETE FROM ${table}`);
  });
  afterAll(async () => {
    try {
      await pool?.end();
      if (admin) { await admin.query(`DROP DATABASE IF EXISTS ${database}`); await admin.end(); }
    } finally {
      if (container) execFileSync('docker', ['stop', '--time', '10', container], { stdio: 'pipe' });
    }
  }, 30_000);

  // Trusted persisted request/Profile fixture. No mocked MySQL or live ACL claim:
  // production authorization remains the T03 bridge and future T04 caller's job.
  async function input(resourceIds: number[] = [1], change: Partial<BudgetReservationInput> = {}): Promise<BudgetReservationInput> {
    const investigationId = randomUUID();
    const requestId = randomUUID();
    const profile = change.profile ?? INVESTIGATION_PROFILES.ops;
    const snapshot = { profileId: profile.id, profileVersion: profile.version, authority: { profileHash: investigationProfileHash(profile) } };
    await pool.execute("INSERT INTO chat_sessions (session_id, user_id, title) VALUES (?, 1, 'Budget fixture')", [investigationId]);
    await pool.execute(`INSERT INTO investigations (id, title, goal, profile_id, profile_version, session_id, owner_kind, owner_id, scope_version)
      VALUES (?, 'Budget', 'Read only', ?, ?, ?, 'user', 1, ?)`, [investigationId, profile.id, profile.version, investigationId, 'a'.repeat(64)]);
    for (const id of resourceIds) await pool.execute("INSERT INTO investigation_resources VALUES (?, 'instance', ?, 'primary')", [investigationId, id]);
    await pool.execute(`INSERT INTO investigation_requests (id, investigation_id, actor_kind, actor_id, idempotency_key,
      request_hash, request_snapshot, job_id, accepted_version) VALUES (?, ?, 'user', 1, ?, ?, ?, ?, 1)`,
    [requestId, investigationId, requestId, 'b'.repeat(64), JSON.stringify(snapshot), randomUUID()]);
    return { requestId, operationId: 'initial', domain: 'test-security-domain', mode: 'automatic', profile,
      reserveTokens: 1_000, ...change };
  }
  async function finish(service: MysqlInvestigationBudgetLedger, command: BudgetReservationInput, tokens = 600) {
    const reservation = accepted(await service.reserve(command));
    await service.markSent(reservation.id);
    return service.settle(reservation.id, { inputTokens: tokens, cachedInputTokens: 0, outputTokens: 0 });
  }

  afterEach(() => vi.unstubAllEnvs());
  it('uses the exact factory policy for a new automatic million allocation while preserving old domains', async () => {
    vi.stubEnv('INVESTIGATION_MAX_TOKENS', '1000000');
    vi.stubEnv('INVESTIGATION_AUTOMATIC_DAILY_TOKENS', '1000000');
    vi.stubEnv('INVESTIGATION_BUDGET_DOMAIN', undefined);
    const original = investigationBudgetConfiguration();
    const originalLedger = new MysqlInvestigationBudgetLedger(() => pool, original.policy, original.maxExecutionTokens);
    const command = await input([1], {domain:original.domain, reserveTokens:1000000});
    const { operationId: _unused, ...execution } = command;
    const first = accepted(await originalLedger.reserveExecution(execution));
    expect(first).toMatchObject({reservedTokens: 1000000, domain: original.domain});
    const second = await input([2], {domain:original.domain, reserveTokens:1000000});
    const { operationId: _second, ...secondExecution } = second;
    expect(await originalLedger.reserveExecution(secondExecution)).toEqual({accepted:false,reason:'AUTOMATIC_DAILY_TOKENS'});
    const oldDomain = (await pool.query<RowDataPacket[]>('SELECT * FROM investigation_budget_domains WHERE domain_key=?',[original.domain]))[0][0];
    vi.stubEnv('INVESTIGATION_AUTOMATIC_DAILY_TOKENS','2000000');
    // Changing the frozen old policy remains forbidden for a NEW allocation;
    // it requires a new domain revision.
    const changed = investigationBudgetConfiguration();
    await expect(new MysqlInvestigationBudgetLedger(() => pool, changed.policy, changed.maxExecutionTokens)
      .reserveExecution(secondExecution)).rejects.toMatchObject({code:'BUDGET_POLICY_CONFLICT'});
    // An admitted receipt in the old domain stays reusable under the new policy.
    await originalLedger.markSent(first.id);
    await originalLedger.settle(first.id, { inputTokens: 1000000, cachedInputTokens: 0, outputTokens: 0 });
    const reuseConnection = await pool.getConnection();
    try {
      await reuseConnection.beginTransaction();
      expect(await new MysqlInvestigationBudgetLedger(() => pool, changed.policy, changed.maxExecutionTokens)
        .reuseExecutionInTransaction(reuseConnection as unknown as TransactionConnection, command.requestId,
          {domain: original.domain, mode: 'automatic', profile: INVESTIGATION_PROFILES.ops})).toEqual({ ...first, state: 'settled',
          chargedTokens: 1000000,
          usage: { inputTokens: 1000000, cachedInputTokens: 0, outputTokens: 0 } });
      await reuseConnection.commit();
    } finally { await reuseConnection.rollback(); reuseConnection.release(); }
    vi.stubEnv('INVESTIGATION_BUDGET_DOMAIN','max207-investigation-1m-v1:v2');
    const configured = investigationBudgetConfiguration();
    const service = new MysqlInvestigationBudgetLedger(() => pool,configured.policy,configured.maxExecutionTokens);
    const freshCommand = await input([3],{domain:configured.domain,reserveTokens:1000000});
    const {operationId: _fresh, ...freshExecution} = freshCommand;
    const allocation = accepted(await service.reserveExecution(freshExecution));
    expect(allocation).toMatchObject({reservedTokens:1000000,domain:configured.domain});
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      expect(await new MysqlInvestigationBudgetLedger(() => pool,configured.policy,configured.maxExecutionTokens)
        .reuseExecutionInTransaction(connection as unknown as TransactionConnection,freshCommand.requestId,
          {domain:configured.domain,mode:'automatic',profile:INVESTIGATION_PROFILES.ops})).toEqual(allocation);
      await connection.commit();
    } finally {await connection.rollback();connection.release();}
    expect((await pool.query<RowDataPacket[]>('SELECT * FROM investigation_budget_domains WHERE domain_key=?',[original.domain]))[0][0]).toEqual(oldDomain);
    await service.markSent(allocation.id);
    await service.settle(allocation.id,null);
    // The rotated domain has the relaxed total headroom; old-domain charges are
    // neither copied into nor subtracted from the new domain.
    const next = await input([4],{mode:'manual',domain:configured.domain,reserveTokens:1});
    const {operationId: _next,...nextExecution}=next;
    expect(accepted(await service.reserveExecution(nextExecution))).toMatchObject({ reservedTokens: 1, domain: configured.domain });
    expect((await service.read(allocation.id)).chargedTokens).toBe(1000000);
  });

  it('persists and restores a million-token allocation without rewriting frozen authority', async () => {
    const command = await input([1], { mode: 'manual', operationId: 'unused', reserveTokens: 1000000 });
    const before = (await pool.query<RowDataPacket[]>('SELECT request_snapshot FROM investigation_requests WHERE id=?', [command.requestId]))[0][0].request_snapshot;
    const authority = (typeof before === 'string' ? JSON.parse(before) : before).authority;
    const service = new MysqlInvestigationBudgetLedger(() => pool, basePolicy, 1000000);
    const { operationId: _unused, ...execution } = command;
    const allocation = accepted(await service.reserveExecution(execution));
    expect(allocation.reservedTokens).toBe(1000000);
    const fresh = new MysqlInvestigationBudgetLedger(() => pool, basePolicy, 1000000);
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      expect(await fresh.reuseExecutionInTransaction(connection as unknown as TransactionConnection, command.requestId, { domain:command.domain,mode:command.mode,profile:command.profile })).toEqual(allocation);
      await connection.commit();
    } finally { connection.release(); }
    const after = (await pool.query<RowDataPacket[]>('SELECT request_snapshot FROM investigation_requests WHERE id=?', [command.requestId]))[0][0].request_snapshot;
    expect((typeof after === 'string' ? JSON.parse(after) : after).authority).toEqual(authority);
    expect(command.profile.budget.maxTokens).toBe(32000);
    await service.markSent(allocation.id);
    await service.settle(allocation.id, null);
    expect(await fresh.read(allocation.id)).toMatchObject({ state:'unknown',reservedTokens:1000000,chargedTokens:1000000 });
    expect(() => ledger().reserveExecution(execution)).toThrow('BUDGET_INPUT_INVALID');
  });

  it('preserves an existing 32000 receipt under the expanded deployment ceiling', async () => {
    const command = await input([1], { mode:'manual',reserveTokens:32000 });
    const { operationId: _unused, ...execution } = command;
    const allocation = accepted(await ledger().reserveExecution(execution));
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const expanded = new MysqlInvestigationBudgetLedger(() => pool, basePolicy, 1000000);
      const restored = await expanded.reuseExecutionInTransaction(connection as unknown as TransactionConnection, command.requestId,
        { domain:command.domain,mode:command.mode,profile:command.profile });
      expect(restored).toEqual(allocation);
      expect(restored.reservedTokens).toBe(32000);
      await connection.commit();
    } finally { connection.release(); }
  });

  it('formal migration is registered once and repeats with unchanged ledger', async () => {
    const before = await new MigrationRunner(pool).inspect();
    expect(before.filter(row => row.migration_id === '114_investigation_budget_ledger.sql')).toHaveLength(1);
    expect(before.find(row => row.migration_id === '114_investigation_budget_ledger.sql')?.status).toBe('completed');
    expect(before.filter(row => row.migration_id === '175_investigation_budget_cost_nullable.sql')).toHaveLength(1);
    expect(before.find(row => row.migration_id === '175_investigation_budget_cost_nullable.sql')?.status).toBe('completed');
    const reservation = accepted(await ledger().reserve(await input()));
    await new MigrationRunner(pool).run();
    expect(await new MigrationRunner(pool).inspect()).toEqual(before);
    expect((await ledger().read(reservation.id)).chargedTokens).toBe(1_000);
    const [raw] = await pool.query<RowDataPacket[]>('SELECT reserved_cost_micros, charged_cost_micros, cost_status FROM investigation_budget_ledger WHERE id = ?', [reservation.id]);
    expect(raw[0]).toEqual({ reserved_cost_micros: null, charged_cost_micros: null, cost_status: 'not_applicable' });
    const [columns] = await pool.query<RowDataPacket[]>(`SELECT COLUMN_COMMENT FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME LIKE 'investigation_budget_%'`, [database]);
    expect(columns.length).toBeGreaterThan(20);
    expect(columns.every(row => row.COLUMN_COMMENT)).toBe(true);
  });

  it('100 concurrent same-key reservations reuse exactly one persisted allocation', async () => {
    const command = await input();
    const values = await Promise.all(Array.from({ length: 100 }, () => ledger().reserve(command)));
    expect(new Set(values.map(value => accepted(value).id)).size).toBe(1);
    expect(values.filter(value => value.accepted && !value.reused)).toHaveLength(1);
    expect(await count('investigation_budget_ledger')).toBe(1);
    expect(await count('investigation_budget_resources')).toBe(1);
  }, 30_000);

  it('100 competing requests cannot oversell automatic slots; manual capacity survives', async () => {
    const commands = await Promise.all(Array.from({ length: 100 }, (_, index) => input([index + 1])));
    const values = await Promise.all(commands.map(command => ledger().reserve(command)));
    expect(values.filter(value => value.accepted)).toHaveLength(3);
    expect(values.filter(value => value.accepted === false && value.reason === 'MANUAL_CAPACITY_RESERVED')).toHaveLength(97);
    const manual = accepted(await ledger().reserve(await input([200], { mode: 'manual' })));
    expect(manual.state).toBe('reserved');
    expect(await ledger().reserve(await input([201], { mode: 'manual' }))).toEqual({ accepted: false, reason: 'GLOBAL_CONCURRENCY' });
    expect(await count('investigation_budget_ledger')).toBe(4);
  }, 30_000);

  it('all required resources enforce concurrency, irrespective of array order', async () => {
    const service = ledger({ maxConcurrent: 20, manualReserved: 0 });
    const commands = await Promise.all(Array.from({ length: 30 }, (_, index) => input(index % 2 ? [1, 2] : [2, 1])));
    const results = await Promise.all(commands.map(command => service.reserve(command)));
    expect(results.filter(value => value.accepted)).toHaveLength(2);
    expect(results.filter(value => value.accepted === false && value.reason === 'RESOURCE_CONCURRENCY')).toHaveLength(28);
    expect(await count('investigation_budget_resources')).toBe(4);
    expect((await service.reserve(await input([3]))).accepted).toBe(true);
  });

  it('simultaneous token allocations never oversell the daily token ceiling', async () => {
    const service = ledger({ maxConcurrent: 100, manualReserved: 0, maxAutomaticRequestsPerHour: 100, maxAutomaticTokensPerDay: 3_000 });
    const commands = await Promise.all(Array.from({ length: 50 }, (_, index) => input([index + 1])));
    const results = await Promise.all(commands.map(command => service.reserve(command)));
    expect(results.filter(value => value.accepted)).toHaveLength(3);
    expect(results.filter(value => value.accepted === false && value.reason === 'AUTOMATIC_DAILY_TOKENS')).toHaveLength(47);
  });

  it('frequency counts accepted requests including pre-dispatch cancellation', async () => {
    const service = ledger({ maxAutomaticRequestsPerHour: 2 });
    for (let index = 0; index < 2; index++) await service.cancelUnsent(accepted(await service.reserve(await input())).id);
    expect(await service.reserve(await input())).toEqual({ accepted: false, reason: 'AUTOMATIC_FREQUENCY' });
    expect((await service.reserve(await input([2], { mode: 'manual' }))).accepted).toBe(true);
  });

  it('distinct sequential execution operations of one request share its hourly frequency quota', async () => {
    const service = ledger({ maxAutomaticRequestsPerHour: 1 });
    const command = await input();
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
    const command = await input();
    const reservation = accepted(await service.reserve(command));
    await service.markSent(reservation.id);
    expect(await service.settle(reservation.id, null)).toMatchObject({ state: 'unknown', chargedTokens: 1_000, usage: null });
    expect(await service.settle(reservation.id, null)).toEqual(await service.read(reservation.id));
    await pool.execute("UPDATE investigation_budget_ledger SET budget_day = DATE_SUB(UTC_DATE(), INTERVAL 1 DAY), budget_hour = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 DAY) WHERE id = ?", [reservation.id]);
    expect(await service.reserve(await input([2]))).toEqual({ accepted: false, reason: 'AUTOMATIC_DAILY_TOKENS' });
    await expect(service.cancelUnsent(reservation.id)).rejects.toMatchObject({ code: 'BUDGET_TRANSITION_INVALID' });
    // A trusted late provider receipt can settle, without automatically replaying.
    expect(await service.settle(reservation.id, { inputTokens: 100, cachedInputTokens: 40, outputTokens: 20 })).toMatchObject({ state: 'settled', chargedTokens: 120 });
    const [raw] = await pool.query<RowDataPacket[]>('SELECT reserved_cost_micros, charged_cost_micros, cost_status FROM investigation_budget_ledger WHERE id = ?', [reservation.id]);
    expect(raw[0]).toEqual({ reserved_cost_micros: null, charged_cost_micros: null, cost_status: 'not_applicable' });
    expect((await service.reserve(await input([3]))).accepted).toBe(true);
  });

  it('sent but unsettled intent remains fully reserved after crossing a day', async () => {
    const service = ledger({ maxConcurrent: 1, manualReserved: 0 });
    const reservation = accepted(await service.reserve(await input()));
    await service.markSent(reservation.id);
    await pool.execute("UPDATE investigation_budget_ledger SET budget_day = DATE_SUB(UTC_DATE(), INTERVAL 1 DAY) WHERE id = ?", [reservation.id]);
    expect(await service.reserve(await input([2]))).toEqual({ accepted: false, reason: 'GLOBAL_CONCURRENCY' });
    expect(await service.read(reservation.id)).toMatchObject({ state: 'sent', chargedTokens: 1_000 });
  });

  it('known settlement succeeds without pricing configuration and never writes monetary values', async () => {
    const service = ledger({ maxAutomaticTokensPerDay: 2_000 });
    const result = await finish(service, await input([1]), 100);
    expect(result).toMatchObject({ state: 'settled', chargedTokens: 100 });
    const [raw] = await pool.query<RowDataPacket[]>('SELECT reserved_cost_micros, charged_cost_micros, cost_status FROM investigation_budget_ledger WHERE id = ?', [result.id]);
    expect(raw[0]).toEqual({ reserved_cost_micros: null, charged_cost_micros: null, cost_status: 'not_applicable' });
    await pool.execute('UPDATE investigation_budget_ledger SET budget_day = DATE_SUB(UTC_DATE(), INTERVAL 1 DAY)');
    expect((await service.reserve(await input([2]))).accepted).toBe(true);
  });

  it('known prior-day usage does not charge the new UTC day; exact request retry stays deduped', async () => {
    const service = ledger({ maxAutomaticTokensPerDay: 1_000, maxAutomaticRequestsPerHour: 1 });
    const command = await input();
    const original = await finish(service, command, 600);
    await pool.execute("UPDATE investigation_budget_ledger SET budget_day = DATE_SUB(UTC_DATE(), INTERVAL 1 DAY), budget_hour = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 DAY)");
    expect(await service.reserve(command)).toMatchObject({ accepted: true, reused: true, reservation: { id: original.id, state: 'settled' } });
    expect((await service.reserve(await input([2]))).accepted).toBe(true);
  });

  it('100 concurrent settlement receipts deduct once and conflicting receipts fail closed', async () => {
    const service = ledger();
    const reservation = accepted(await service.reserve(await input()));
    await service.markSent(reservation.id);
    const usage = { inputTokens: 400, cachedInputTokens: 100, outputTokens: 200 };
    const results = await Promise.all(Array.from({ length: 100 }, () => ledger().settle(reservation.id, usage)));
    expect(results.every(row => row.chargedTokens === 600 && row.state === 'settled')).toBe(true);
    expect(await count('investigation_budget_ledger')).toBe(1);
    await expect(service.settle(reservation.id, { ...usage, outputTokens: 201 })).rejects.toMatchObject({ code: 'BUDGET_CONFLICT' });
    expect((await service.read(reservation.id)).chargedTokens).toBe(600);
  });

  it('records real usage over the estimate without hiding overspend', async () => {
    const service = ledger({ maxAutomaticTokensPerDay: 1_000 });
    const result = await finish(service, await input(), 1_500);
    expect(result).toMatchObject({ chargedTokens: 1_500 });
    expect(await service.reserve(await input([2]))).toEqual({ accepted: false, reason: 'AUTOMATIC_DAILY_TOKENS' });
  });

  it('per-request Profile totals and provider attempts cannot reset with a new operation', async () => {
    const service = ledger();
    const command = await input();
    const first = accepted(await service.reserve(command));
    expect(await service.reserve({ ...command, operationId: 'next' })).toEqual({ accepted: false, reason: 'REQUEST_ACTIVE' });
    await service.markSent(first.id);
    await service.settle(first.id, { inputTokens: 600, cachedInputTokens: 0, outputTokens: 0 });
    expect(await service.reserve({ ...command, operationId: 'oversize', reserveTokens: 32_000 })).toEqual({ accepted: false, reason: 'REQUEST_TOKEN_LIMIT' });
    for (let index = 1; index < 8; index++) await finish(service, { ...command, operationId: String(index) }, 100);
    expect(await service.reserve({ ...command, operationId: 'ninth' })).toEqual({ accepted: false, reason: 'REQUEST_ATTEMPT_LIMIT' });
  });

  it('cancelling unsent is idempotent; a cancelled key never dispatches again', async () => {
    const service = ledger();
    const command = await input();
    const reservation = accepted(await service.reserve(command));
    const cancelled = await service.cancelUnsent(reservation.id);
    expect(cancelled).toMatchObject({ state: 'cancelled', chargedTokens: 0 });
    const [raw] = await pool.query<RowDataPacket[]>('SELECT reserved_cost_micros, charged_cost_micros, cost_status FROM investigation_budget_ledger WHERE id = ?', [reservation.id]);
    expect(raw[0]).toEqual({ reserved_cost_micros: null, charged_cost_micros: null, cost_status: 'not_applicable' });
    expect(await service.cancelUnsent(reservation.id)).toEqual(cancelled);
    expect(accepted(await service.reserve(command))).toEqual(cancelled);
    await expect(service.markSent(reservation.id)).rejects.toMatchObject({ code: 'BUDGET_TRANSITION_INVALID' });
    await expect(service.settle(reservation.id, null)).rejects.toMatchObject({ code: 'BUDGET_TRANSITION_INVALID' });
  });

  it('only one concurrent committed dispatch intent permits an external send', async () => {
    const reservation = accepted(await ledger().reserve(await input()));
    const intents = await Promise.all(Array.from({ length: 100 }, () => ledger().markSent(reservation.id)));
    expect(intents.filter(row => row.dispatchAllowed)).toHaveLength(1);
    expect(intents.every(row => row.state === 'sent')).toBe(true);
    await ledger().settle(reservation.id, null);
    expect(await ledger().markSent(reservation.id)).toMatchObject({ state: 'unknown', dispatchAllowed: false });
  });

  it('exact operation bytes and different request IDs do not accidentally merge', async () => {
    const service = ledger();
    const firstCommand = await input();
    const first = await finish(service, firstCommand, 100);
    const second = accepted(await service.reserve({ ...firstCommand, operationId: 'initial ' }));
    const other = accepted(await service.reserve(await input([2])));
    expect(new Set([first.id, second.id, other.id]).size).toBe(3);
  });

  it('changed request Profile, lane, domain or reservation payload cannot reuse the key', async () => {
    const service = ledger();
    const command = await input();
    await finish(service, command);
    for (const change of [{ reserveTokens: 999 }, { mode: 'manual' as const }, { domain: 'another-domain' }]) {
      await expect(service.reserve({ ...command, ...change })).rejects.toMatchObject({ code: 'BUDGET_CONFLICT' });
    }
    await expect(service.reserve({ ...command, operationId: 'new-domain-op', domain: 'another-domain' })).rejects.toMatchObject({ code: 'BUDGET_CONFLICT' });
    await expect(service.reserve({ ...command, profile: { ...command.profile, version: 2 } })).rejects.toMatchObject({ code: 'BUDGET_REQUEST_INVALID' });
  });

  it('different frozen Profile versions remain independent while missing authority fails closed', async () => {
    const service = ledger();
    const v1 = await input([1]);
    const v2 = await input([2], { profile: { ...INVESTIGATION_PROFILES.ops, version: 2 } });
    expect(accepted(await service.reserve(v1)).id).not.toBe(accepted(await service.reserve(v2)).id);
    const missing = await input([3]);
    await pool.execute("UPDATE investigation_requests SET request_snapshot = JSON_REMOVE(request_snapshot, '$.authority') WHERE id = ?", [missing.requestId]);
    await expect(service.reserve(missing)).rejects.toMatchObject({ code: 'BUDGET_REQUEST_INVALID' });
    expect(await count('investigation_budget_ledger')).toBe(2);
  });

  it('resource ceilings come from all persisted scopes, never a caller subset', async () => {
    const service = ledger({ maxPerResourceConcurrent: 1 });
    const command = await input([1, 2]);
    await finish(service, command);
    await pool.execute("INSERT INTO investigation_resources SELECT investigation_id, 'instance', 3, 'related' FROM investigation_requests WHERE id = ?", [command.requestId]);
    await expect(service.reserve(command)).rejects.toMatchObject({ code: 'BUDGET_CONFLICT' });
    await expect(service.reserve({ ...command, operationId: 'changed-scope' })).rejects.toMatchObject({ code: 'BUDGET_CONFLICT' });
    const other = await input([2, 4]);
    accepted(await service.reserve(other));
    expect(await service.reserve(await input([4, 5]))).toEqual({ accepted: false, reason: 'RESOURCE_CONCURRENCY' });
  });

  it('zero-resource System requests consume a durable platform component quota', async () => {
    const service = ledger({ maxPerResourceConcurrent: 1 });
    const first = await input([], { profile: INVESTIGATION_PROFILES.system });
    const second = await input([], { profile: INVESTIGATION_PROFILES.system });
    accepted(await service.reserve(first));
    expect(await service.reserve(second)).toEqual({ accepted: false, reason: 'RESOURCE_CONCURRENCY' });
    expect(await count('investigation_budget_resources')).toBe(1);
  });

  it('policy loosening fails closed but original reservations can still settle', async () => {
    const command = await input();
    const reservation = accepted(await ledger().reserve(command));
    const changed = ledger({ maxConcurrent: 100 });
    await expect(changed.reserve(await input([2]))).rejects.toMatchObject({ code: 'BUDGET_POLICY_CONFLICT' });
    await changed.markSent(reservation.id);
    expect(await changed.settle(reservation.id, { inputTokens: 1, cachedInputTokens: 0, outputTokens: 0 })).toMatchObject({ state: 'settled', chargedTokens: 1 });
  });

  it.each(['investigation_budget_ledger', 'investigation_budget_resources'])('SQL failure inserting %s rolls back entire reservation and permits retry', async table => {
    const command = await input();
    await pool.query(`CREATE TRIGGER budget_injected_failure BEFORE INSERT ON ${table} FOR EACH ROW
      SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'BUDGET_TEST_INJECTED_FAILURE'`);
    await expect(ledger().reserve(command)).rejects.toThrow('BUDGET_TEST_INJECTED_FAILURE');
    for (const name of ['investigation_budget_domains', 'investigation_budget_ledger', 'investigation_budget_resources']) expect(await count(name)).toBe(0);
    await pool.query('DROP TRIGGER budget_injected_failure');
    expect((await ledger().reserve(command)).accepted).toBe(true);
  });

  it('settlement SQL failure retains the sent reservation and retry records one charge', async () => {
    const service = ledger();
    const reservation = accepted(await service.reserve(await input()));
    await service.markSent(reservation.id);
    await pool.query(`CREATE TRIGGER budget_injected_failure BEFORE UPDATE ON investigation_budget_ledger FOR EACH ROW
      SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'BUDGET_TEST_INJECTED_FAILURE'`);
    const usage = { inputTokens: 100, cachedInputTokens: 0, outputTokens: 0 };
    await expect(service.settle(reservation.id, usage)).rejects.toThrow('BUDGET_TEST_INJECTED_FAILURE');
    expect(await service.read(reservation.id)).toMatchObject({ state: 'sent', chargedTokens: 1_000 });
    await pool.query('DROP TRIGGER budget_injected_failure');
    expect(await service.settle(reservation.id, usage)).toMatchObject({ state: 'settled', chargedTokens: 100 });
  });

  it('same transaction composition rolls back caller writes as well as the budget', async () => {
    const command = await input();
    await expect(new OutboxService(pool as unknown as TransactionPool).transaction(async connection => {
      await connection.execute('UPDATE investigations SET title = ? WHERE id = (SELECT investigation_id FROM investigation_requests WHERE id = ?)', ['changed', command.requestId]);
      accepted(await ledger().reserveInTransaction(connection, command));
      throw new Error('CALLER_ROLLBACK');
    })).rejects.toThrow('CALLER_ROLLBACK');
    expect(await count('investigation_budget_ledger')).toBe(0);
    expect((await pool.query<RowDataPacket[]>('SELECT title FROM investigations'))[0][0].title).toBe('Budget');
  });

  it('quota reads are current even after a caller establishes an older repeatable-read snapshot', async () => {
    const command = await input([1]);
    const competing = await input([2]);
    const service = ledger({ maxConcurrent: 1, manualReserved: 0 });
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      await connection.query('SELECT * FROM investigation_budget_ledger');
      accepted(await service.reserve(competing));
      expect(await service.reserveInTransaction(connection as unknown as TransactionConnection, command)).toEqual({ accepted: false, reason: 'GLOBAL_CONCURRENCY' });
      await connection.commit();
    } finally { await connection.rollback(); connection.release(); }
  });

  it('a new process and independent pool recover unknown reservation without spending again', async () => {
    const command = await input();
    const reservation = accepted(await ledger().reserve(command));
    await ledger().markSent(reservation.id);
    await ledger().settle(reservation.id, null);
    await pool.end();
    pool = mysql.createPool({ ...options, database });
    const source = new URL('./budget-ledger.ts', import.meta.url).href;
    const script = `import mysql from 'mysql2/promise';
      const { MysqlInvestigationBudgetLedger } = await import(${JSON.stringify(source)});
      const pool = mysql.createPool(JSON.parse(process.env.BUDGET_CHILD_DB));
      try { const ledger = new MysqlInvestigationBudgetLedger(() => pool, ${JSON.stringify(basePolicy)});
        console.log(JSON.stringify(await ledger.read(${JSON.stringify(reservation.id)}))); }
      finally { await pool.end(); }`;
    const output = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      encoding: 'utf8', env: { ...process.env, BUDGET_CHILD_DB: JSON.stringify({ ...options, database }) }, timeout: 20_000,
    });
    expect(JSON.parse(output)).toMatchObject({ id: reservation.id, state: 'unknown', chargedTokens: 1_000 });
    expect(await ledger().reserve(command)).toMatchObject({ accepted: true, reused: true, reservation: { id: reservation.id, state: 'unknown' } });
    expect(await count('investigation_budget_ledger')).toBe(1);
  });

  it('pre114 upgrade and application rollback preserve unknown records and block destructive deletion', async () => {
    const prior = await mkdtemp(join(tmpdir(), 'budget-pre114-'));
    const upgradeDatabase = `${database}_upgrade`;
    const migrations = await loadMigrations();
    for (const migration of migrations.filter(row => row.id < '114_')) await writeFile(join(prior, migration.id), migration.sql);
    await admin.query(`CREATE DATABASE ${upgradeDatabase}`);
    const upgraded = mysql.createPool({ ...options, database: upgradeDatabase });
    try {
      await new MigrationRunner(upgraded, prior).run();
      expect((await upgraded.query<RowDataPacket[]>("SHOW TABLES LIKE 'investigation_budget_ledger'"))[0]).toHaveLength(0);
      await new MigrationRunner(upgraded).run();
      await new MigrationRunner(upgraded).run();
      const [rows] = await upgraded.query<RowDataPacket[]>("SELECT status FROM app_schema_migrations WHERE migration_id = '114_investigation_budget_ledger.sql'");
      expect(rows).toMatchObject([{ status: 'completed' }]);
      const command = await input();
      const reservation = accepted(await ledger().reserve(command));
      await ledger().markSent(reservation.id);
      await ledger().settle(reservation.id, null);
      // Application rollback uses the old runner directory on the CURRENT DB.
      await new MigrationRunner(pool, prior).run();
      expect((await ledger().read(reservation.id)).state).toBe('unknown');
      await expect(pool.execute('DELETE FROM investigation_requests WHERE id = ?', [command.requestId])).rejects.toThrow();
      await new MigrationRunner(pool).run();
      expect(accepted(await ledger().reserve(command)).id).toBe(reservation.id);
    } finally { await upgraded.end(); await admin.query(`DROP DATABASE ${upgradeDatabase}`); await rm(prior, { recursive: true, force: true }); }
  }, 120_000);

  it('pre-175 legacy domain, historical costs, and in-flight receipts upgrade cleanly without domain rotation', async () => {
    const canonical = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(canonical);
      if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value as Record<string, unknown>)
          .filter(([, entry]) => entry !== undefined)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, entry]) => [key, canonical(entry)]));
      }
      return value;
    };
    const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');

    const prior = await mkdtemp(join(tmpdir(), 'budget-pre175-'));
    const upgradeDatabase = `${database}_pre175`;
    const migrations = await loadMigrations();
    for (const migration of migrations.filter(row => row.id < '175_')) await writeFile(join(prior, migration.id), migration.sql);
    await admin.query(`CREATE DATABASE ${upgradeDatabase}`);
    const upgraded = mysql.createPool({ ...options, database: upgradeDatabase });
    try {
      await new MigrationRunner(upgraded, prior).run();
      await upgraded.execute("INSERT IGNORE INTO users (id, username, password_hash, email) VALUES (1, 'legacy-fixture', 'not-a-login-hash', 'legacy@example.invalid')");

      const legacyDomain = 'legacy-upgrade-v1';
      const upgradedPolicy: BudgetPolicy = {
        maxConcurrent: 3, manualReserved: 1, maxPerResourceConcurrent: 2,
        maxAutomaticRequestsPerHour: 20, maxAutomaticTokensPerDay: 2_500, maxTotalTokensPerDay: 4_000,
      };
      const legacyDomainSnapshot = { currency: 'USD', ...upgradedPolicy, maxCostMicrosPerDay: 1_000_000 };
      await upgraded.execute(
        'INSERT INTO investigation_budget_domains (domain_key, policy_hash, policy_snapshot) VALUES (?, ?, ?)',
        [legacyDomain, sha(legacyDomainSnapshot), JSON.stringify(legacyDomainSnapshot)],
      );

      async function seedRequest(resourceId: number, mode: 'automatic' | 'manual') {
        const investigationId = randomUUID();
        const requestId = randomUUID();
        const profile = INVESTIGATION_PROFILES.ops;
        const snapshot = { profileId: profile.id, profileVersion: profile.version, authority: { profileHash: investigationProfileHash(profile) } };
        await upgraded.execute("INSERT INTO chat_sessions (session_id, user_id, title) VALUES (?, 1, 'Legacy')", [investigationId]);
        await upgraded.execute(`INSERT INTO investigations (id, title, goal, profile_id, profile_version, session_id, owner_kind, owner_id, scope_version)
          VALUES (?, 'Legacy', 'Read only', ?, ?, ?, 'user', 1, ?)`, [investigationId, profile.id, profile.version, investigationId, 'a'.repeat(64)]);
        await upgraded.execute("INSERT INTO investigation_resources VALUES (?, 'instance', ?, 'primary')", [investigationId, resourceId]);
        await upgraded.execute(`INSERT INTO investigation_requests (id, investigation_id, actor_kind, actor_id, idempotency_key,
          request_hash, request_snapshot, job_id, accepted_version) VALUES (?, ?, 'user', 1, ?, ?, ?, ?, 1)`,
        [requestId, investigationId, requestId, 'b'.repeat(64), JSON.stringify(snapshot), randomUUID()]);
        return { investigationId, requestId, profile, snapshot, resourceKey: `instance:${resourceId}`, mode };
      }

      const settledReq = await seedRequest(1, 'automatic');
      const unknownReq = await seedRequest(2, 'automatic');
      const inflightReq = await seedRequest(3, 'manual');
      const [clock] = await upgraded.query<RowDataPacket[]>("SELECT DATE_FORMAT(UTC_TIMESTAMP(3), '%Y-%m-%d') AS day, DATE_FORMAT(UTC_TIMESTAMP(3), '%Y-%m-%d %H:00:00') AS hour");
      const day = clock[0].day;
      const hour = clock[0].hour;

      // 1. Historical settled row with monetary cost
      const settledId = randomUUID();
      const settledSnap = {
        requestId: settledReq.requestId, operationId: `request:${settledReq.requestId}`, domain: legacyDomain,
        mode: 'automatic', profile: settledReq.profile, reserveTokens: 1_000, reserveCostMicros: 2_000,
        prices: { input: 1_000_000, cachedInput: 500_000, output: 2_000_000 },
      };
      await upgraded.execute(`INSERT INTO investigation_budget_ledger (id, request_id, operation_id, domain_key, mode,
        command_hash, request_budget_hash, reservation_snapshot, reserved_tokens, reserved_cost_micros,
        charged_tokens, charged_cost_micros, cost_status, usage_snapshot, settlement_hash, state, budget_day, budget_hour, sent_at, settled_at)
        VALUES (?, ?, ?, ?, 'automatic', ?, ?, ?, 1000, 2000, 1200, 1800, 'known', ?, ?, 'settled', ?, ?, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))`,
      [settledId, settledReq.requestId, settledSnap.operationId, legacyDomain, sha(settledSnap),
        sha({ domain: legacyDomain, mode: 'automatic', profile: settledReq.profile, resourceKeys: [settledReq.resourceKey] }),
        JSON.stringify(settledSnap), JSON.stringify({ inputTokens: 1000, cachedInputTokens: 0, outputTokens: 200 }),
        sha({ inputTokens: 1000, cachedInputTokens: 0, outputTokens: 200 }), day, hour]);

      // 2. Historical unknown row with monetary cost
      const unknownId = randomUUID();
      const unknownSnap = {
        requestId: unknownReq.requestId, operationId: `request:${unknownReq.requestId}`, domain: legacyDomain,
        mode: 'automatic', profile: unknownReq.profile, reserveTokens: 1_000, reserveCostMicros: 2_000,
      };
      await upgraded.execute(`INSERT INTO investigation_budget_ledger (id, request_id, operation_id, domain_key, mode,
        command_hash, request_budget_hash, reservation_snapshot, reserved_tokens, reserved_cost_micros,
        charged_tokens, charged_cost_micros, cost_status, state, budget_day, budget_hour, sent_at)
        VALUES (?, ?, ?, ?, 'automatic', ?, ?, ?, 1000, 2000, 1000, 2000, 'unknown', 'unknown', ?, ?, UTC_TIMESTAMP(3))`,
      [unknownId, unknownReq.requestId, unknownSnap.operationId, legacyDomain, sha(unknownSnap),
        sha({ domain: legacyDomain, mode: 'automatic', profile: unknownReq.profile, resourceKeys: [unknownReq.resourceKey] }),
        JSON.stringify(unknownSnap), day, hour]);
      await upgraded.execute('INSERT INTO investigation_budget_resources (reservation_id, resource_key) VALUES (?, ?)', [unknownId, unknownReq.resourceKey]);

      // 3. Pre-upgrade in-flight sent row with legacy prices & budgetReceipt
      const inflightId = randomUUID();
      const inflightSnap = {
        requestId: inflightReq.requestId, operationId: `request:${inflightReq.requestId}`, domain: legacyDomain,
        mode: 'manual', profile: inflightReq.profile, reserveTokens: 1_000, reserveCostMicros: 2_000,
        prices: { input: 2_000_000, cachedInput: 500_000, output: 8_000_000 },
      };
      const inflightCmdHash = sha(inflightSnap);
      await upgraded.execute(`INSERT INTO investigation_budget_ledger (id, request_id, operation_id, domain_key, mode,
        command_hash, request_budget_hash, reservation_snapshot, reserved_tokens, reserved_cost_micros,
        charged_tokens, charged_cost_micros, cost_status, state, budget_day, budget_hour, sent_at)
        VALUES (?, ?, ?, ?, 'manual', ?, ?, ?, 1000, 2000, 1000, 2000, 'reserved', 'sent', ?, ?, UTC_TIMESTAMP(3))`,
      [inflightId, inflightReq.requestId, inflightSnap.operationId, legacyDomain, inflightCmdHash,
        sha({ domain: legacyDomain, mode: 'manual', profile: inflightReq.profile, resourceKeys: [inflightReq.resourceKey] }),
        JSON.stringify(inflightSnap), day, hour]);
      await upgraded.execute('INSERT INTO investigation_budget_resources (reservation_id, resource_key) VALUES (?, ?)', [inflightId, inflightReq.resourceKey]);
      await upgraded.execute('UPDATE investigation_requests SET request_snapshot = ? WHERE id = ?', [JSON.stringify({
        ...inflightReq.snapshot,
        budgetReceipt: { schemaVersion: 1, requestId: inflightReq.requestId, reservationId: inflightId,
          operationId: inflightSnap.operationId, domain: legacyDomain, mode: 'manual', commandHash: inflightCmdHash },
      }), inflightReq.requestId]);

      // Apply Migration 175 and verify idempotency.
      await new MigrationRunner(upgraded).run();
      await new MigrationRunner(upgraded).run();
      const [mig175] = await upgraded.query<RowDataPacket[]>("SELECT status FROM app_schema_migrations WHERE migration_id = '175_investigation_budget_cost_nullable.sql'");
      expect(mig175).toMatchObject([{ status: 'completed' }]);

      // Historical monetary values stay intact untouched.
      const [hist] = await upgraded.query<RowDataPacket[]>('SELECT id, reserved_cost_micros, charged_cost_micros, cost_status FROM investigation_budget_ledger WHERE id IN (?, ?) ORDER BY id', [settledId, unknownId]);
      expect(hist.find(r => r.id === settledId)).toEqual({ id: settledId, reserved_cost_micros: '2000', charged_cost_micros: '1800', cost_status: 'known' });
      expect(hist.find(r => r.id === unknownId)).toEqual({ id: unknownId, reserved_cost_micros: '2000', charged_cost_micros: '2000', cost_status: 'unknown' });

      const service = new MysqlInvestigationBudgetLedger(() => upgraded, upgradedPolicy);

      // Existing today's automatic tokens (1200 + 1000 = 2200) still enforce maxAutomaticTokensPerDay (2500) in the same domain!
      const overAuto = await seedRequest(4, 'automatic');
      expect(await service.reserve({ requestId: overAuto.requestId, operationId: 'initial', domain: legacyDomain, mode: 'automatic',
        profile: overAuto.profile, reserveTokens: 400 })).toEqual({ accepted: false, reason: 'AUTOMATIC_DAILY_TOKENS' });

      // Smaller new automatic reservation succeeds in the same legacy domain without prices, writing NULL cost / not_applicable.
      const withinAuto = await seedRequest(5, 'automatic');
      const admitted = accepted(await service.reserve({ requestId: withinAuto.requestId, operationId: 'initial', domain: legacyDomain, mode: 'automatic',
        profile: withinAuto.profile, reserveTokens: 200 }));
      const [newRow] = await upgraded.query<RowDataPacket[]>('SELECT reserved_cost_micros, charged_cost_micros, cost_status FROM investigation_budget_ledger WHERE id = ?', [admitted.id]);
      expect(newRow[0]).toEqual({ reserved_cost_micros: null, charged_cost_micros: null, cost_status: 'not_applicable' });

      // Pre-upgrade in-flight receipt stays reusable via reuseExecutionInTransaction (legacy command_hash verified).
      const conn = await upgraded.getConnection();
      try {
        await conn.beginTransaction();
        const reused = await service.reuseExecutionInTransaction(conn as unknown as TransactionConnection, inflightReq.requestId,
          { domain: legacyDomain, mode: 'manual', profile: inflightReq.profile });
        expect(reused).toMatchObject({ id: inflightId, state: 'sent', reservedTokens: 1_000, chargedTokens: 1_000 });
        await conn.commit();
      } finally { await conn.rollback(); conn.release(); }

      // Settling the legacy in-flight row settles Tokens (100 in / 40 cached / 20 out => 120) without using legacy prices.
      const settled = await service.settle(inflightId, { inputTokens: 100, cachedInputTokens: 40, outputTokens: 20 });
      expect(settled).toMatchObject({ id: inflightId, state: 'settled', chargedTokens: 120 });
      const [settledRaw] = await upgraded.query<RowDataPacket[]>('SELECT reserved_cost_micros, charged_cost_micros, cost_status FROM investigation_budget_ledger WHERE id = ?', [inflightId]);
      expect(settledRaw[0]).toEqual({ reserved_cost_micros: '2000', charged_cost_micros: null, cost_status: 'not_applicable' });

      // Idempotent settle(unknownId, null) leaves historical unknown monetary fields untouched.
      await service.settle(unknownId, null);
      const [unknownAfter] = await upgraded.query<RowDataPacket[]>('SELECT reserved_cost_micros, charged_cost_micros, cost_status FROM investigation_budget_ledger WHERE id = ?', [unknownId]);
      expect(unknownAfter[0]).toEqual({ reserved_cost_micros: '2000', charged_cost_micros: '2000', cost_status: 'unknown' });

      // Mutating a retained Token/concurrency limit still throws BUDGET_POLICY_CONFLICT.
      const mutated = new MysqlInvestigationBudgetLedger(() => upgraded, { ...upgradedPolicy, maxAutomaticTokensPerDay: 9_999 });
      await expect(mutated.reserve({ requestId: (await seedRequest(6, 'manual')).requestId, operationId: 'initial', domain: legacyDomain,
        mode: 'manual', profile: INVESTIGATION_PROFILES.ops, reserveTokens: 10 })).rejects.toMatchObject({ code: 'BUDGET_POLICY_CONFLICT' });

      // Tampering legacy domain policy_hash still throws BUDGET_POLICY_CONFLICT.
      await upgraded.execute('UPDATE investigation_budget_domains SET policy_hash = ? WHERE domain_key = ?', ['0'.repeat(64), legacyDomain]);
      await expect(service.reserve({ requestId: (await seedRequest(7, 'manual')).requestId, operationId: 'initial', domain: legacyDomain,
        mode: 'manual', profile: INVESTIGATION_PROFILES.ops, reserveTokens: 10 })).rejects.toMatchObject({ code: 'BUDGET_POLICY_CONFLICT' });
    } finally {
      await upgraded.end();
      await admin.query(`DROP DATABASE ${upgradeDatabase}`);
      await rm(prior, { recursive: true, force: true });
    }
  }, 120_000);

  it.each([{ reserveTokens: 0 }, { reserveCostMicros: 0 }, { operationId: '' }, { domain: '' },
    { reserveTokens: 32_001 }, { prices: { input: -1, cachedInput: 0, output: 0 } },
    { prices: { input: 2_000_000, cachedInput: 1_000_000, output: 1_000_000 } }])('invalid reservation never writes facts: %j', async change => {
    await expect(ledger().reserve({ ...await input(), ...change } as BudgetReservationInput)).rejects.toMatchObject({ code: 'BUDGET_INPUT_INVALID' });
    expect(await count('investigation_budget_ledger')).toBe(0);
  });
});
