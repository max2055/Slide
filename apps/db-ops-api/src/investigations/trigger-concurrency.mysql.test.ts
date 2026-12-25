import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { Pool, ResultSetHeader } from 'mysql2/promise';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActorContextService, signAccessToken, type ActorContext } from '../auth/actor-context.js';
import { MigrationRunner } from '../migrations/runner.js';
import { OutboxService, type TransactionPool } from '../workflows/outbox-service.js';
import { createMysqlTestSchema, withPreMigrationUpgrade, type MysqlTestSchema } from '../../tests/helpers/index.js';
import { InvestigationAuthorization, provisionInvestigationServiceIdentity } from './authorization.js';
import { MysqlInvestigationBudgetLedger, type BudgetAdmission, type BudgetPolicy } from './budget-ledger.js';
import { validateOperationalEvent } from './contracts.js';
import { MysqlOperationalEventIngest } from './event-ingest.js';
import { INVESTIGATION_PROFILES } from './profiles.js';
import { InvestigationSessionBridge } from './session-bridge.js';
import { legacyTriggerPolicyHash, type EventInput, type TriggerBinding } from './trigger-policy.js';

const CLEAR_TABLES = [
  'investigation_event_links', 'operational_events', 'investigation_trigger_keys', 'investigation_trigger_cooldowns',
  'investigation_budget_resources', 'investigation_budget_ledger', 'investigation_budget_domains', 'investigation_create_keys',
  'investigation_admission_keys', 'investigation_requests', 'investigation_members', 'investigation_resources',
  'investigations', 'chat_messages', 'chat_sessions', 'workflow_jobs', 'outbox_events',
] as const;
const ALLOCATIONS = ['investigations', 'chat_sessions', 'investigation_requests', 'workflow_jobs', 'outbox_events', 'chat_messages', 'investigation_budget_ledger', 'investigation_event_links'] as const;

describe('T07-B durable event/admission concurrency, real MySQL', () => {
  let schema: MysqlTestSchema, pool: Pool, actor: ActorContext, contexts: ActorContextService;
  let authorization: InvestigationAuthorization, bridge: InvestigationSessionBridge, serviceId: number, roleId: number;
  const quota: BudgetPolicy = { maxConcurrent: 100, manualReserved: 1, maxPerResourceConcurrent: 100, maxAutomaticRequestsPerHour: 100, maxAutomaticTokensPerDay: 1_000_000, maxTotalTokensPerDay: 2_000_000 };

  const ledger = (change: Partial<BudgetPolicy> = {}) => new MysqlInvestigationBudgetLedger(() => pool, { ...quota, ...change });
  const binding = (change: Partial<TriggerBinding['policy']> = {}, sourceChange: Partial<Omit<TriggerBinding, 'policy'>> = {}): TriggerBinding => ({
    source: 't07b-collector', verified: true, allowedOrigins: ['collector', 'investigation_engine', 'workflow', 'user_operation'], ...sourceChange,
    policy: { id: 'latency', version: 1, domain: 'isolated-t07b-domain', actor, profileId: 'ops', profileVersion: 1, resources: [{ type: 'instance', id: 101, role: 'primary' }], kinds: ['failure'], threshold: 3, windowMs: 300_000, cooldownMs: 600_000, criticalSingle: true, reserveTokens: 100, ...change },
  });
  const ingest = (change: Partial<TriggerBinding['policy']> = {}, svc = ledger(), sourceChange: Partial<Omit<TriggerBinding, 'policy'>> = {}) =>
    new MysqlOperationalEventIngest(() => pool, binding(change, sourceChange), svc, authorization, bridge);
  const event = (change: Partial<EventInput> = {}): EventInput => ({
    schemaVersion: 1, sourceEventId: randomUUID(), kind: 'failure', subject: { kind: 'resource', resource: { type: 'instance', id: 101 } },
    occurredAt: '2026-10-12T12:00:00Z', severity: 'critical', summary: 'Isolated read-only latency', origin: 'collector', stableErrorCode: 'TIMEOUT', callsite: 'collector.ts:read', ...change,
  });
  const all = (table: string) => schema.rows(`SELECT * FROM ${table}`);
  const count = (table: string) => schema.count(table);
  const accepted = (res: BudgetAdmission) => { if (res.accepted === false) throw new Error(res.reason); return res.reservation; };
  const subject = (id: number): EventInput['subject'] => ({ kind: 'resource', resource: { type: 'instance', id } });
  const expireCooldown = () => pool.query("UPDATE investigation_trigger_cooldowns SET cooldown_until = '1970-01-01'");

  beforeAll(async () => {
    schema = await createMysqlTestSchema({
      port: Number(process.env.TRIGGER_TEST_MYSQL_PORT), passwordEnv: 'TRIGGER_TEST_MYSQL_PASSWORD',
      prefix: 't07b', connectionLimit: 16, supportBigNumbers: true, bigNumberStrings: true,
      schemaMode: 'migrate', dockerFallback: true, dockerNamePrefix: 'slide-trigger',
    });
    pool = schema.pool;
    serviceId = await new OutboxService(pool as unknown as TransactionPool).transaction(c => provisionInvestigationServiceIdentity(c, 't07b-test'));
    const [role] = await pool.execute<ResultSetHeader>("INSERT INTO roles (name) VALUES ('t07b-readonly')"); roleId = Number(role.insertId);
    await pool.execute("INSERT INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE code IN ('chat:view','instance:view','metric:view','alert:view','servers:view','network_devices:view','config:view')", [roleId]);
    await pool.execute('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)', [serviceId, roleId]);
    await pool.execute("INSERT INTO database_instances (id, name, host, port, database_name, username, password_encrypted) VALUES (101, 'fixture-1', 'fixture.invalid', 3306, 'trigger-101', 'fixture', 'unused'), (102, 'fixture-2', 'fixture.invalid', 3306, 'trigger-102', 'fixture', 'unused')");
    await pool.execute("INSERT INTO servers (id, label, host, os_type, credential_type, credential_encrypted) VALUES (201, 'fixture-server', 'fixture.invalid', 'Other', 'password', 'unused')");
    await pool.execute("INSERT INTO network_devices (id, name, host) VALUES (301, 'fixture-network', 'fixture.invalid')");
    contexts = new ActorContextService(() => pool as never);
    authorization = new InvestigationAuthorization(contexts); bridge = new InvestigationSessionBridge(() => pool, authorization);
  }, 120_000);

  beforeEach(async () => {
    await pool.query('DROP TRIGGER IF EXISTS event_injected_failure');
    await schema.clearTables(CLEAR_TABLES);
    await pool.execute("UPDATE users SET status = 'active', session_version = 1 WHERE id = ?", [serviceId]);
    await pool.execute('DELETE FROM instance_permissions WHERE user_id = ?', [serviceId]);
    await pool.execute("INSERT INTO instance_permissions (user_id, instance_id, access_level) VALUES (?, 101, 'read-only'), (?, 102, 'read-only')", [serviceId, serviceId]);
    actor = await new OutboxService(pool as unknown as TransactionPool).transaction(async c => ({
      ...(await contexts.loadInvestigationActorFrom(c, serviceId, 'service', 1)),
      resourceBoundary: { instanceIds: [101, 102], serverIds: [201], networkDeviceIds: [301] },
    }));
  });

  afterAll(async () => { await schema?.close(); }, 30_000);

  it('10,000 unique same-fingerprint events create one open investigation and initial request/job/message/receipt', async () => {
    const port = ingest(); let acceptedCount = 0;
    for (let s = 0; s < 10_000; s += 100) acceptedCount += (await Promise.all(Array.from({ length: 100 }, () => port.ingest(event())))).filter(r => r.disposition === 'accepted').length;
    expect(acceptedCount).toBe(1); expect([await count('operational_events'), await count('investigation_event_links')]).toEqual([10_000, 10_000]);
    for (const t of ALLOCATIONS.filter(t => t !== 'investigation_event_links')) expect(await count(t)).toBe(1);
    expect(Number((await all('investigation_trigger_keys'))[0].event_count)).toBe(10_000);
    expect(await all('agent_runs')).toHaveLength(0);
  }, 300_000);

  it('100 exact-source retries are byte-sensitive and immutable payload conflicts never increment facts', async () => {
    const port = ingest(), input = event({ sourceEventId: 'delivery-A' });
    const results = await Promise.all(Array.from({ length: 100 }, () => port.ingest(input)));
    expect(new Set(results.map(v => v.eventId)).size).toBe(1); expect(results.filter(v => !v.duplicate)).toHaveLength(1);
    await expect(port.ingest({ ...input, summary: 'changed' })).rejects.toMatchObject({ code: 'EVENT_DELIVERY_CONFLICT' });
    expect(await count('operational_events')).toBe(1); expect(Number((await all('investigation_trigger_keys'))[0].event_count)).toBe(1);
    const another = await port.ingest({ ...input, sourceEventId: 'delivery-a' });
    expect(another.disposition).toBe('linked'); expect(another.eventId).not.toBe(results[0].eventId);
  }, 30_000);

  it('open aggregation survives window boundaries; closed creates a new linked predecessor after cooldown', async () => {
    const port = ingest(), first = await port.ingest(event());
    await pool.query('UPDATE investigation_trigger_keys SET window_started_at = DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 10 MINUTE)');
    const linked = await port.ingest(event());
    expect([linked.investigationId, linked.disposition]).toEqual([first.investigationId, 'linked']); expect(await count('investigations')).toBe(1);
    await pool.execute("UPDATE investigations SET active_request_id = NULL, lifecycle = 'closed' WHERE id = ?", [first.investigationId]);
    expect((await port.ingest(event())).suppressionReason).toBe('COOLDOWN');
    await expireCooldown();
    const next = await port.ingest(event());
    expect(next.disposition).toBe('accepted'); expect(next.investigationId).not.toBe(first.investigationId); expect(next.previousInvestigationId).toBe(first.investigationId);
    expect(await count('investigations')).toBe(2);
  });

  it('resources, policy versions, releases, callsites and all-required scopes never merge', async () => {
    const first = await ingest().ingest(event()); await expireCooldown();
    const v2 = await ingest({ version: 2 }).ingest(event()); await expireCooldown();
    const release = await ingest().ingest(event({ releaseId: 'release-2' })); await expireCooldown();
    const other = await ingest({ resources: [{ type: 'instance', id: 102, role: 'primary' }] }).ingest(event({ subject: subject(102) })); await expireCooldown();
    const callsite = await ingest().ingest(event({ callsite: 'other:callsite' })); await expireCooldown();
    const scope = await ingest({ resources: [{ type: 'instance', id: 101, role: 'primary' }, { type: 'instance', id: 102, role: 'related' }] }).ingest(event());
    expect(new Set([first, v2, release, other, callsite, scope].map(v => v.investigationId)).size).toBe(6);
    expect(await count('investigation_trigger_keys')).toBe(6);
  });

  it('threshold uses database receipt time; retries do not reach threshold and expired windows restart', async () => {
    const port = ingest(), input = event({ severity: 'error', occurredAt: '2020-01-01T00:00:00Z' });
    expect((await port.ingest(input)).suppressionReason).toBe('BELOW_THRESHOLD');
    await port.ingest(input); expect((await port.ingest(event({ severity: 'error' }))).suppressionReason).toBe('BELOW_THRESHOLD');
    await pool.query('UPDATE investigation_trigger_keys SET window_started_at = DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 10 MINUTE)');
    expect((await port.ingest(event({ severity: 'error' }))).suppressionReason).toBe('BELOW_THRESHOLD');
    await port.ingest(event({ severity: 'error' }));
    expect((await port.ingest(event({ severity: 'error' }))).disposition).toBe('accepted');
    expect(await count('investigation_requests')).toBe(1);
  });

  it('resource cooldown also suppresses distinct fingerprints and concurrent policy versions', async () => {
    const results = await Promise.all(Array.from({ length: 30 }, (_, i) => ingest({ version: i + 1 }).ingest(event())));
    expect(results.filter(v => v.disposition === 'accepted')).toHaveLength(1);
    expect(results.filter(v => v.suppressionReason === 'COOLDOWN')).toHaveLength(29);
    expect([await count('operational_events'), await count('investigation_requests')]).toEqual([30, 1]);
  }, 30_000);

  it.each([['manual capacity', { maxConcurrent: 1, manualReserved: 1 }, 'MANUAL_CAPACITY_RESERVED'], ['daily tokens', { maxAutomaticTokensPerDay: 50 }, 'AUTOMATIC_DAILY_TOKENS']] as const)(
    '%s refusal persists queryable event without orphan allocations', async (_n, limits, reason) => {
      const port = ingest({}, ledger(limits)), res = await port.ingest(event());
      expect(res.suppressionReason).toBe(reason);
      const persisted = await port.get(res.eventId);
      expect(persisted?.suppressionReason).toBe(reason); expect(validateOperationalEvent(persisted?.envelope).ok).toBe(true);
      expect(await count('operational_events')).toBe(1);
      for (const t of [...ALLOCATIONS, 'investigation_create_keys', 'investigation_admission_keys']) expect(await count(t)).toBe(0);
    },
  );

  it('automatic and manual whole-execution receipts share global/resource quota without repeated reserve or active rejection', async () => {
    const svc = ledger({ maxConcurrent: 2, manualReserved: 1 }), first = await ingest({}, svc).ingest(event());
    const input = { requestId: first.requestId!, domain: binding().policy.domain, mode: 'automatic' as const, profile: INVESTIGATION_PROFILES.ops, reserveTokens: 100 };
    const copies = await Promise.all(Array.from({ length: 100 }, () => svc.reserveExecution(input)));
    expect(copies.every(r => r.accepted && r.reused)).toBe(true);
    expect(new Set(copies.map(v => accepted(v).id)).size).toBe(1); expect(await count('investigation_budget_ledger')).toBe(1);
    const outbox = new OutboxService(pool as unknown as TransactionPool);
    expect((await outbox.transaction(c => svc.reuseExecutionInTransaction(c, input.requestId, { domain: input.domain, mode: input.mode, profile: input.profile }))).id).toBe(accepted(copies[0]).id);
    await expect(outbox.transaction(c => svc.reuseExecutionInTransaction(c, input.requestId, { domain: input.domain, mode: 'manual', profile: input.profile }))).rejects.toMatchObject({ code: 'BUDGET_CONFLICT' });
    for (const change of [{ mode: 'manual' }, { reserveTokens: 99 }, { domain: 'another-domain' }])
      await expect(svc.reserveExecution({ ...input, ...change } as typeof input)).rejects.toMatchObject({ code: 'BUDGET_CONFLICT' });
    await expireCooldown();
    expect((await ingest({ version: 2, resources: [{ type: 'instance', id: 102, role: 'primary' }] }, svc).ingest(event({ subject: subject(102) }))).suppressionReason).toBe('MANUAL_CAPACITY_RESERVED');
    const manual = await bridge.create(actor, { idempotencyKey: 'manual', title: 'Manual fixture', goal: 'read only', profileId: 'ops', profileVersion: 1, resources: [{ type: 'instance', id: 102, role: 'primary' }] }, { idempotencyKey: 'manual', message: 'read only' });
    expect((await svc.reserveExecution({ ...input, requestId: manual.acceptance!.requestId, mode: 'manual' })).accepted).toBe(true);
    expect((await ingest({ version: 3 }, svc).ingest(event({ callsite: 'new-problem' }))).suppressionReason).toBe('GLOBAL_CONCURRENCY');
    expect(await count('investigation_budget_ledger')).toBe(2);
  }, 30_000);

  it('concurrent distinct-resource admissions cannot oversell the shared global slot; refusal has no orphan', async () => {
    const svc = ledger({ maxConcurrent: 1, manualReserved: 0 });
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => {
      const id = i % 2 ? 101 : 102;
      return ingest({ version: i + 1, resources: [{ type: 'instance', id, role: 'primary' }] }, svc).ingest(event({ subject: subject(id) }));
    }));
    expect(results.filter(v => v.disposition === 'accepted')).toHaveLength(1);
    expect(results.filter(v => v.suppressionReason === 'GLOBAL_CONCURRENCY')).toHaveLength(10);
    expect(await count('operational_events')).toBe(20);
    for (const t of ALLOCATIONS) expect(await count(t)).toBe(1);
  }, 30_000);

  it('resource quota rejection after cooldown retains event and original allocation only', async () => {
    const svc = ledger({ maxPerResourceConcurrent: 1 });
    await ingest({}, svc).ingest(event()); await expireCooldown();
    const port = ingest({ version: 2 }, svc), res = await port.ingest(event());
    expect(res.suppressionReason).toBe('RESOURCE_CONCURRENCY'); expect((await port.get(res.eventId))?.disposition).toBe('suppressed');
    for (const t of ALLOCATIONS) expect(await count(t)).toBe(1);
  });

  it('tampered receipt or allocation cannot be reused, and missing receipt never allocates', async () => {
    const first = await ingest().ingest(event());
    const consumer = () => new OutboxService(pool as unknown as TransactionPool).transaction(c => ledger().reuseExecutionInTransaction(c, first.requestId!, { domain: binding().policy.domain, mode: 'automatic', profile: INVESTIGATION_PROFILES.ops }));
    await pool.execute("UPDATE investigation_requests SET request_snapshot = JSON_SET(request_snapshot, '$.budgetReceipt.commandHash', ?) WHERE id = ?", ['0'.repeat(64), first.requestId]);
    await expect(consumer()).rejects.toMatchObject({ code: 'BUDGET_CONFLICT' });
    await pool.execute("UPDATE investigation_requests SET request_snapshot = JSON_REMOVE(request_snapshot, '$.budgetReceipt') WHERE id = ?", [first.requestId]);
    await expect(consumer()).rejects.toMatchObject({ code: 'BUDGET_REQUEST_INVALID' });
    expect(await count('investigation_budget_ledger')).toBe(1);
  });

  it('same policy version mutation fails closed; another source shares the same problem without choosing an actor', async () => {
    const first = await ingest().ingest(event());
    await expect(ingest({ reserveTokens: 90 }).ingest(event())).rejects.toMatchObject({ code: 'TRIGGER_POLICY_CONFLICT' });
    expect(await count('operational_events')).toBe(1);
    const linked = await ingest({}, ledger(), { source: 't07b-workflow' }).ingest(event({ origin: 'workflow' }));
    expect([linked.disposition, linked.investigationId]).toEqual(['linked', first.investigationId]);
    expect(await ingest().get(linked.eventId)).toBeNull();
  });

  it('platform components use a bounded system Profile and release-specific aggregation', async () => {
    const port = ingest({ profileId: 'system', profileVersion: 1, resources: [], component: 'isolated-api' });
    const subj: EventInput['subject'] = { kind: 'platform', component: 'isolated-api', releaseId: 'r1' };
    const res = await port.ingest(event({ subject: subj, releaseId: 'r1' }));
    expect(res.disposition).toBe('accepted'); expect((await port.get(res.eventId))?.envelope.subject).toEqual(subj);
    expect((await all('investigation_budget_resources'))[0].resource_key.toString()).toMatch(/^platform:/);
    expect((await all('investigation_requests'))[0].request_snapshot.authority.resourceBoundary.instanceIds).toEqual([]);
  });

  it('hourly frequency survives known settlement and cooldown expiry', async () => {
    const svc = ledger({ maxAutomaticRequestsPerHour: 1 }), first = await ingest({}, svc).ingest(event());
    const [res] = await all('investigation_budget_ledger');
    await svc.markSent(res.id); await svc.settle(res.id, { inputTokens: 40, cachedInputTokens: 20, outputTokens: 10 });
    await expireCooldown();
    expect(first.disposition).toBe('accepted');
    expect((await ingest({ version: 2 }, svc).ingest(event())).suppressionReason).toBe('AUTOMATIC_FREQUENCY');
    expect(await count('investigation_requests')).toBe(1); expect((await svc.read(res.id)).chargedTokens).toBe(50);
  });

  it('unknown usage holds nonzero allowance and receipt after service/process restart; repeated settlement is idempotent', async () => {
    const first = await ingest().ingest(event()), [res] = await all('investigation_budget_ledger');
    await ledger().markSent(res.id); await ledger().settle(res.id, null);
    expect((await new MysqlOperationalEventIngest(() => pool, binding(), ledger(), authorization).get(first.eventId))?.requestId).toBe(first.requestId);
    const code = `import mysql from 'mysql2/promise';
      import { MysqlInvestigationBudgetLedger } from './src/investigations/budget-ledger.ts';
      import { MysqlOperationalEventIngest } from './src/investigations/event-ingest.ts';
      const c = JSON.parse(process.env.T07_CHILD), pool = mysql.createPool(c.options);
      try { const l = new MysqlInvestigationBudgetLedger(() => pool, c.quota), e = new MysqlOperationalEventIngest(() => pool, c.binding, l);
        console.log(JSON.stringify({ event: await e.get(c.eventId), reservation: await l.read(c.reservationId) })); } finally { await pool.end(); }`;
    const output = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
      encoding: 'utf8', env: { ...process.env, T07_CHILD: JSON.stringify({ options: schema.options, quota, binding: binding(), eventId: first.eventId, reservationId: res.id }) },
    });
    const child = JSON.parse(output.trim().split('\n').at(-1)!);
    expect(child.event.requestId).toBe(first.requestId); expect(child.reservation).toMatchObject({ state: 'unknown', chargedTokens: 100 });
    expect((await Promise.all(Array.from({ length: 20 }, () => ledger().markSent(res.id)))).every(v => !v.dispatchAllowed)).toBe(true);
    await Promise.all(Array.from({ length: 20 }, () => ledger().settle(res.id, { inputTokens: 40, cachedInputTokens: 20, outputTokens: 10 })));
    expect((await ledger().read(res.id)).chargedTokens).toBe(50);
  }, 30_000);

  it.each(['investigation_requests', 'chat_messages', 'workflow_jobs', 'outbox_events', 'investigation_budget_ledger', 'investigation_event_links'])(
    'transaction fault at %s rolls back event and all allocations; same delivery recovers', async table => {
      await pool.query(`CREATE TRIGGER event_injected_failure BEFORE INSERT ON ${table} FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'T07B_INJECTED'`);
      const input = event(); await expect(ingest().ingest(input)).rejects.toBeDefined();
      for (const name of ['operational_events', 'investigation_trigger_keys', ...ALLOCATIONS]) expect(await count(name)).toBe(0);
      await pool.query('DROP TRIGGER event_injected_failure');
      expect((await ingest().ingest(input)).disposition).toBe('accepted');
    },
  );

  it('all required resource scopes, live revocation and service disabled-login are enforced before admission and queries', async () => {
    const port = ingest({ resources: [{ type: 'instance', id: 101, role: 'primary' }, { type: 'instance', id: 102, role: 'related' }, { type: 'server', id: 201, role: 'related' }, { type: 'network_device', id: 301, role: 'related' }] });
    const original = event(), first = await port.ingest(original); expect(first.disposition).toBe('accepted');
    expect(() => signAccessToken(actor, randomUUID())).toThrow();
    await expect(contexts.loadActiveActor(serviceId)).rejects.toBeDefined();
    await pool.execute('DELETE FROM instance_permissions WHERE user_id = ? AND instance_id = 102', [serviceId]);
    expect((await port.ingest(event())).suppressionReason).toBe('AUTHORITY_DENIED');
    await expect(port.get(first.eventId)).rejects.toMatchObject({ code: 'INVESTIGATION_NOT_FOUND' });
    await expect(port.ingest(original)).rejects.toMatchObject({ code: 'INVESTIGATION_NOT_FOUND' });
    expect(await count('investigation_event_links')).toBe(1);
    await pool.execute("UPDATE users SET status = 'inactive' WHERE id = ?", [serviceId]);
    expect((await ingest({ version: 2 }).ingest(event())).suppressionReason).toBe('AUTHORITY_DENIED');
    expect(await count('investigation_requests')).toBe(1);
    const snap = (await all('investigation_requests'))[0].request_snapshot;
    expect(snap.authority.actor).toEqual({ id: serviceId, kind: 'service' });
    expect(snap.authority.permissions).not.toContain('*'); expect(snap.authority.resourceBoundary.instanceIds).toEqual([101, 102]);
  });

  it('unverified, recursive, HTTP 403 and unsupported scope facts persist without model/admission', async () => {
    for (const [port, input, reason] of [
      [ingest(), event({ origin: 'investigation_engine' }), 'ORIGIN_LOOP'],
      [ingest({}, ledger(), { verified: false }), event(), 'UNVERIFIED_SOURCE'],
      [ingest(), event({ httpStatus: 403 }), 'STATUS_EXCLUDED'],
      [ingest(), event({ subject: subject(102) }), 'SCOPE_UNSUPPORTED'],
    ] as const) expect((await port.ingest(input)).suppressionReason).toBe(reason);
    expect(await count('operational_events')).toBe(4);
    for (const name of ALLOCATIONS) expect(await count(name)).toBe(0);
  });

  it('pre-MAX-741 legacy trigger keys accept same-fingerprint events without TRIGGER_POLICY_CONFLICT while rejecting real mutations', async () => {
    const port = ingest(), firstDelivery = event({ sourceEventId: 'legacy-delivery-1' }), first = await port.ingest(firstDelivery);
    expect(first.disposition).toBe('accepted');
    const legacyPrices = { input: 1_000_000, cachedInput: 500_000, output: 2_000_000 };
    const legacyHash = legacyTriggerPolicyHash(binding(), { reserveCostMicros: 100, prices: legacyPrices });
    const [ledgerRow] = await all('investigation_budget_ledger');
    const prevSnap = typeof ledgerRow.reservation_snapshot === 'string' ? JSON.parse(ledgerRow.reservation_snapshot) : ledgerRow.reservation_snapshot;
    await pool.execute('UPDATE investigation_budget_ledger SET reservation_snapshot = ?, reserved_cost_micros = 100, charged_cost_micros = 100, cost_status = ? WHERE id = ?', [JSON.stringify({ ...prevSnap, reserveCostMicros: 100, prices: legacyPrices }), 'reserved', ledgerRow.id]);
    await pool.execute('UPDATE investigation_trigger_keys SET policy_hash = ?', [legacyHash]);

    expect(await port.ingest(firstDelivery)).toMatchObject({ duplicate: true, investigationId: first.investigationId });
    expect(await port.ingest(event())).toMatchObject({ disposition: 'linked', investigationId: first.investigationId });
    expect(await count('workflow_jobs')).toBe(1);
    await expect(ingest({ reserveTokens: 90 }).ingest(event())).rejects.toMatchObject({ code: 'TRIGGER_POLICY_CONFLICT' });

    await pool.execute("UPDATE investigations SET active_request_id = NULL, lifecycle = 'closed' WHERE id = ?", [first.investigationId]);
    expect((await port.ingest(event())).suppressionReason).toBe('COOLDOWN');
    await expireCooldown();
    const successor = await port.ingest(event());
    expect(successor).toMatchObject({ disposition: 'accepted', previousInvestigationId: first.investigationId });
    expect(await count('investigations')).toBe(2);
    expect(await port.ingest(event())).toMatchObject({ disposition: 'linked', investigationId: successor.investigationId });
    expect(await count('workflow_jobs')).toBe(2);
    expect((await all('investigation_trigger_keys'))[0]).toMatchObject({ policy_hash: legacyHash, token_policy_hash: expect.any(String) });
    await expect(ingest({ reserveTokens: 90 }).ingest(event())).rejects.toMatchObject({ code: 'TRIGGER_POLICY_CONFLICT' });
  });

  it.each([1_000_000, 847_000])('upgrades a legacy below-threshold key without an admission receipt (old reserve %i)', async reserveCostMicros => {
    const port = ingest();
    expect((await port.ingest(event({ severity: 'error' }))).suppressionReason).toBe('BELOW_THRESHOLD');
    expect((await port.ingest(event({ severity: 'error' }))).suppressionReason).toBe('BELOW_THRESHOLD');
    const legacyHash = legacyTriggerPolicyHash(binding(), { reserveCostMicros });
    await pool.execute('UPDATE investigation_trigger_keys SET policy_hash = ?', [legacyHash]);
    expect((await all('investigation_trigger_keys'))[0]).toMatchObject({ first_request_id: null, token_policy_hash: null });
    const third = event({ severity: 'error' });
    vi.stubEnv('INVESTIGATION_RESERVED_COST_MICROS', undefined);
    try {
      if (reserveCostMicros !== 1_000_000) {
        await expect(port.ingest(third)).rejects.toMatchObject({ code: 'TRIGGER_POLICY_CONFLICT' });
        expect(await count('operational_events')).toBe(2);
        vi.stubEnv('INVESTIGATION_RESERVED_COST_MICROS', String(reserveCostMicros));
      }
      const admitted = await port.ingest(third);
      expect(admitted.disposition).toBe('accepted');
      expect((await all('investigation_trigger_keys'))[0]).toMatchObject({ policy_hash: legacyHash, token_policy_hash: expect.any(String) });
      vi.stubEnv('INVESTIGATION_RESERVED_COST_MICROS', undefined);
      expect(await ingest().ingest(event({ severity: 'error' }))).toMatchObject({ disposition: 'linked', investigationId: admitted.investigationId });
      await expect(ingest({ reserveTokens: 90 }).ingest(event({ severity: 'error' }))).rejects.toMatchObject({ code: 'TRIGGER_POLICY_CONFLICT' });
      expect(await count('workflow_jobs')).toBe(1);
    } finally { vi.unstubAllEnvs(); }
  });

  it('formal fresh/repeat/pre116 upgrade and retained application rollback preserve events and unknown receipts', async () => {
    const result = await ingest().ingest(event()), [res] = await all('investigation_budget_ledger');
    await ledger().markSent(res.id); await ledger().settle(res.id, null);
    const before = await new MigrationRunner(pool).inspect();
    expect(before.filter(r => r.migration_id === '116_operational_events.sql')).toHaveLength(1);
    await new MigrationRunner(pool).run(); expect(await new MigrationRunner(pool).inspect()).toEqual(before);
    await withPreMigrationUpgrade(schema.admin, schema.options, 't07b_mig', id => id < '116_', async ({ pool: upgrade, priorDir }) => {
      await new MigrationRunner(pool, priorDir).run();
      expect((await ingest().get(result.eventId))?.disposition).toBe('accepted');
      expect((await ledger().read(res.id)).state).toBe('unknown');
      await new MigrationRunner(upgrade, priorDir).run();
      await new MigrationRunner(upgrade).run();
      await new MigrationRunner(upgrade).run();
      expect((await new MigrationRunner(upgrade).inspect()).find(r => r.migration_id === '116_operational_events.sql')?.status).toBe('completed');
      const cols = await schema.rows("SELECT COLUMN_COMMENT FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN ('operational_events','investigation_trigger_keys','investigation_trigger_cooldowns','investigation_event_links')", [schema.database]);
      expect(cols.every(r => r.COLUMN_COMMENT)).toBe(true);
    });
  }, 120_000);
});
