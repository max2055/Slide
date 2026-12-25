import { createHash, randomUUID } from 'node:crypto';
import { Value } from '@sinclair/typebox/value';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Pool, ResultSetHeader } from 'mysql2/promise';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AgentRunService } from '../adapter/agent-run-service.js';
import { CanonicalStore } from '../adapter/canonical-store.js';
import { createVerifyToken } from '../auth-middleware.js';
import { ActorContextService, signAccessToken, type ActorContext } from '../auth/actor-context.js';
import { buildClientTypes, buildOpenApiDocument } from '../contracts/generate-public-api.js';
import { MysqlWorkflowStore } from '../workflows/worker-runtime.js';
import { createMysqlTestSchema, type MysqlTestSchema } from '../../tests/helpers/index.js';
import { InvestigationAuthorization, provisionInvestigationServiceIdentity, type AuthorityExecutor } from './authorization.js';
import { MysqlInvestigationBudgetLedger } from './budget-ledger.js';
import { INVESTIGATION_EFFECTIVE_BUDGET_KEY, InvestigationEffectiveBudgetService } from './effective-budget.js';
import { InvestigationGovernanceSchemas, type InvestigationPoliciesResponse, type InvestigationUsageResponse } from './governance-contracts.js';
import { registerInvestigationGovernanceRoutes } from './governance-routes.js';
import { InvestigationGovernanceStore } from './governance-store.js';
import { INVESTIGATION_PROFILES, INVESTIGATION_PROMPTS, investigationProfileHash } from './profiles.js';
import { InvestigationSessionBridge, investigationBudgetConfiguration } from './session-bridge.js';

const port = Number(process.env.AUTH_TEST_MYSQL_PORT);
const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const CLEAR_TABLES = [
  'investigation_event_links', 'investigation_results', 'investigation_evidence', 'investigation_stream_events',
  'investigation_stream_heads', 'investigation_observed_sources', 'investigation_admission_keys', 'investigation_create_keys',
  'investigation_members', 'agent_canonical_facts', 'agent_runs', 'chat_messages', 'investigation_budget_resources',
  'investigation_budget_ledger', 'investigation_budget_domains', 'investigation_requests', 'investigation_resources',
  'investigations', 'chat_sessions', 'workflow_jobs', 'outbox_events', 'operational_events',
] as const;
const SNAPSHOT_TABLES = [
  'investigation_budget_domains', 'investigation_budget_ledger', 'investigation_budget_resources',
  'investigation_alert_owners', 'investigation_requests', 'investigations', 'investigation_resources', 'chat_sessions',
  'chat_messages', 'agent_runs', 'investigation_results', 'workflow_jobs', 'outbox_events', 'operational_events',
] as const;

describe.skipIf(!port)('T07-C real migration/ledger/JWT/TCP governance facts', () => {
  const jwtKey = randomUUID();
  let schema: MysqlTestSchema, pool: Pool, contexts: ActorContextService, authorization: InvestigationAuthorization;
  let store: InvestigationGovernanceStore, app: FastifyInstance, address: string, authJwt: string;
  let roleId: number, serviceId: number;
  let currentConfig = investigationBudgetConfiguration();

  const rows = (sql: string, values: unknown[] = []) => schema.rows(sql, values);
  const read = (kind = 'usage', query = '', jwt = authJwt) =>
    fetch(`${address}/api/investigation-${kind}${query}`, { headers: jwt ? { authorization: `Bearer ${jwt}` } : {} });
  const denied = async (status: number, kind = 'usage', jwt = authJwt, query = '') => {
    const res = await read(kind, query, jwt);
    expect(res.status).toBe(status);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(await res.json()).toEqual({ error: expect.any(String) });
  };
  const grant = async (targetRoleId: number, ...codes: string[]) => {
    await pool.execute('DELETE FROM role_permissions WHERE role_id = ?', [targetRoleId]);
    for (const code of codes) await pool.execute('INSERT INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE code = ?', [targetRoleId, code]);
  };
  const snapshot = async () => {
    const out: Record<string, unknown> = {};
    for (const t of SNAPSHOT_TABLES) out[t] = await rows(`SELECT * FROM ${t}`);
    return out;
  };
  const readTerminal = async (invId: string) => (await rows(
    `SELECT i.active_request_id, j.state AS job_state, r.state AS run_state FROM investigations i
     JOIN investigation_requests q ON q.investigation_id = i.id
     JOIN workflow_jobs j ON j.id COLLATE utf8mb4_unicode_ci = q.job_id
     JOIN agent_runs r ON r.idempotency_key = CONCAT('investigation:', q.id) WHERE i.id = ?`, [invId],
  ))[0];

  beforeAll(async () => {
    schema = await createMysqlTestSchema({
      port, prefix: 't07c', password: process.env.AUTH_TEST_MYSQL_PASSWORD ?? '',
      connectionLimit: 6, supportBigNumbers: true, bigNumberStrings: true, schemaMode: 'migrate-twice',
    });
    pool = schema.pool;
    await pool.execute("INSERT IGNORE INTO permissions (code, name, resource, action) VALUES ('ai:view', 'AI settings read', 'ai', 'view')");
    await pool.execute("INSERT INTO users (id, username, password_hash) VALUES (101, 'governance-manager', 'not-a-login-hash'), (102, 'private-owner', 'not-a-login-hash')");
    const [role] = await pool.execute<ResultSetHeader>("INSERT INTO roles (name) VALUES ('t07c-reader')");
    roleId = Number(role.insertId);
    serviceId = await provisionInvestigationServiceIdentity(pool as unknown as AuthorityExecutor, 't07c');
    contexts = new ActorContextService(() => pool as never);
    authorization = new InvestigationAuthorization(contexts);
    store = new InvestigationGovernanceStore(
      () => pool, () => currentConfig, contexts,
      new InvestigationEffectiveBudgetService(
        () => pool,
        async () => ({ model: 'fixture-model', contextWindowTokens: 1_000_000, maxOutputTokens: 393_216, preferredOutputTokens: 393_216, source: 'configuration' }),
        () => '2026-10-25T00:00:00.000Z',
        () => currentConfig,
      ),
    );
    app = Fastify();
    await registerInvestigationGovernanceRoutes(app, createVerifyToken(jwtKey, contexts), store);
    address = await app.listen({ host: '127.0.0.1', port: 0 });
  }, 120_000);

  beforeEach(async () => {
    currentConfig = investigationBudgetConfiguration();
    await pool.execute("UPDATE users SET status = 'active', session_version = 1 WHERE id = 101");
    await pool.execute('DELETE FROM user_roles WHERE user_id = 101');
    await grant(roleId, 'ai:view', 'config:manage');
    await pool.execute('INSERT INTO user_roles (user_id, role_id) VALUES (101, ?)', [roleId]);
    authJwt = signAccessToken(await contexts.loadActiveActor(101), jwtKey);
    await pool.execute('DELETE FROM investigation_alert_owners');
    await pool.execute('DELETE FROM alerts WHERE id >= 9500');
    await schema.clearTables(CLEAR_TABLES);
    await pool.execute('DELETE FROM system_config WHERE config_key IN (?, ?)', [INVESTIGATION_EFFECTIVE_BUDGET_KEY, 'auto_analysis_config']);
    await pool.execute("DELETE FROM audit_log_entries WHERE action = 'investigation.effective_budget.update'");
    for (const k of ['INVESTIGATION_OPS_AUTO_ENABLED', 'INVESTIGATION_OPS_SERVICE_USER_ID', 'INVESTIGATION_OPS_INSTANCE_IDS', 'INVESTIGATION_OPS_SERVER_IDS', 'INVESTIGATION_OPS_NETWORK_DEVICE_IDS'])
      delete process.env[k];
  });

  afterAll(async () => { await app?.close(); await schema?.close(); });

  async function reserve(
    state: 'reserved' | 'sent' | 'unknown' | 'settled' | 'cancelled',
    domainOverride?: string, mode: 'manual' | 'automatic' = 'manual', resourceId = 9181,
    usage = { inputTokens: 100, cachedInputTokens: 40, outputTokens: 50 },
  ) {
    const investigation = randomUUID(), request = randomUUID(), config = investigationBudgetConfiguration();
    const ledger = new MysqlInvestigationBudgetLedger(() => pool, config.policy);
    const hiddenKey = ['sec', 'ret'].join('');
    await pool.execute("INSERT INTO chat_sessions (session_id, user_id, title) VALUES (?, 102, ?)", [investigation, `private-prompt-${hiddenKey}`]);
    await pool.execute(
      `INSERT INTO investigations (id, title, goal, profile_id, profile_version, session_id, owner_kind, owner_id, scope_version)
       VALUES (?, ?, ?, 'ops', 1, ?, 'user', 102, ?)`,
      [investigation, `private-resource-${hiddenKey}`, `event-request-${hiddenKey}`, investigation, 'a'.repeat(64)],
    );
    await pool.execute("INSERT INTO investigation_resources VALUES (?, 'instance', ?, 'primary'), (?, 'server', ?, 'related')", [investigation, resourceId, investigation, resourceId + 1]);
    await pool.execute(
      `INSERT INTO investigation_requests (id, investigation_id, actor_kind, actor_id, idempotency_key, request_hash, request_snapshot, job_id, accepted_version)
       VALUES (?, ?, 'user', 102, ?, ?, ?, ?, 1)`,
      [request, investigation, request, 'b'.repeat(64), JSON.stringify({
        profileId: 'ops', profileVersion: 1, authority: { profileHash: investigationProfileHash(INVESTIGATION_PROFILES.ops) },
        [hiddenKey]: `request-snapshot-${hiddenKey}`,
      }), randomUUID()],
    );
    const alloc = await ledger.reserve({ requestId: request, operationId: 'fixture', domain: domainOverride ?? config.domain, mode, profile: INVESTIGATION_PROFILES.ops, reserveTokens: 1000 });
    expect(alloc.accepted).toBe(true);
    if (alloc.accepted === false) throw new Error(alloc.reason);
    if (state === 'cancelled') await ledger.cancelUnsent(alloc.reservation.id);
    if (['sent', 'unknown', 'settled'].includes(state)) await ledger.markSent(alloc.reservation.id);
    if (state === 'unknown') await ledger.settle(alloc.reservation.id, null);
    if (state === 'settled') await ledger.settle(alloc.reservation.id, usage);
    return { reservationId: alloc.reservation.id, requestId: request, investigationId: investigation };
  }

  async function autoExecution(alertId: number, instanceId: number, terminal: 'completed' | 'failed' | 'partial' | 'timed_out' | 'cancelled') {
    const actor = { ...(await contexts.loadInvestigationActorFrom(pool as never, serviceId, 'service')), resourceBoundary: { instanceIds: [instanceId], serverIds: [], networkDeviceIds: [] } };
    const bridge = new InvestigationSessionBridge(() => pool, authorization);
    const created = await bridge.create(actor, {
      idempotencyKey: randomUUID(), title: 'auto alert', goal: 'auto goal', profileId: 'ops', profileVersion: 1,
      resources: [{ type: 'instance', id: instanceId, role: 'primary' }],
      context: { subject: { kind: 'resource', resource: { type: 'instance', id: instanceId } } },
    }, { message: 'auto alert', idempotencyKey: randomUUID() });
    const acceptance = created.acceptance!, jobs = new MysqlWorkflowStore(() => pool as never);
    const job = await jobs.claim('t07c-terminal', 60, { types: ['investigation.execute'], exclude: false });
    const [req] = await rows('SELECT message_id, job_id FROM investigation_requests WHERE id = ?', [acceptance.requestId]);
    if (!job || job.id !== req.job_id) throw new Error('TERMINAL_JOB_CLAIM_MISMATCH');
    const runs = new AgentRunService(() => pool as never, authorization), canonical = new CanonicalStore(() => pool as never, authorization);
    const { run } = await runs.claim(actor.userId, created.investigation.sessionId, req.message_id, `investigation:${acceptance.requestId}`);
    const binding = { investigationId: created.investigation.id, requestId: acceptance.requestId, runId: run.id, jobId: job.id, workerId: 't07c-terminal', fencingToken: job.fencingToken };
    if (terminal === 'completed') {
      await schema.tx(c => runs.stageInvestigationCompletion(c as any, canonical, actor, binding, { type: 'complete', stopReason: 'completed', finalContent: 'Terminal proof answer.' }));
      await schema.tx(c => runs.recoverInvestigationCompletion(c as any, canonical, actor, binding));
    } else await schema.tx(c => runs.terminateInvestigation(c as any, actor, binding, terminal, `FIXTURE_${terminal.toUpperCase()}`));
    await jobs.complete(job.id, 't07c-terminal', job.fencingToken);
    await pool.execute("INSERT INTO investigation_alert_owners (alert_id, lane, command_snapshot, investigation_id) VALUES (?, 'investigation', ?, ?)", [alertId, JSON.stringify({ trigger: 'auto' }), created.investigation.id]);
    return { investigation: created.investigation.id, request: acceptance.requestId, run: run.id, job: job.id };
  }

  async function clearExecution(record: { investigation: string; job: string }) {
    for (const [table, col] of [
      ['investigation_alert_owners', 'investigation_id'], ['investigation_results', 'investigation_id'], ['investigation_evidence', 'investigation_id'],
      ['investigation_stream_events', 'investigation_id'], ['investigation_stream_heads', 'investigation_id'], ['investigation_observed_sources', 'investigation_id'],
      ['agent_canonical_facts', 'session_id'], ['agent_runs', 'session_id'], ['chat_messages', 'session_id'],
    ]) await pool.execute(`DELETE FROM ${table} WHERE ${col} = ?`, [record.investigation]);
    const reqIds = (await rows('SELECT id FROM investigation_requests WHERE investigation_id = ?', [record.investigation])).map(r => String(r.id));
    if (reqIds.length) {
      const marks = reqIds.map(() => '?').join(', ');
      await pool.execute(`DELETE FROM investigation_budget_resources WHERE reservation_id IN (SELECT id FROM investigation_budget_ledger WHERE request_id IN (${marks}))`, reqIds);
      await pool.execute(`DELETE FROM investigation_budget_ledger WHERE request_id IN (${marks})`, reqIds);
      await pool.execute(`DELETE FROM investigation_admission_keys WHERE request_id IN (${marks})`, reqIds);
    }
    for (const [table, col, val] of [
      ['investigation_requests', 'investigation_id', record.investigation], ['investigation_resources', 'investigation_id', record.investigation],
      ['investigations', 'id', record.investigation], ['chat_sessions', 'session_id', record.investigation],
      ['workflow_jobs', 'id', record.job], ['outbox_events', 'aggregate_id', record.investigation],
    ]) await pool.execute(`DELETE FROM ${table} WHERE ${col} = ?`, [val]);
  }

  it('reports no production policy registration rather than fake presets; reading initializes nothing', async () => {
    const before = await snapshot();
    await grant(roleId, 'ai:view');
    const res = await read('policies');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('etag')).toBeNull();
    const body = await res.json() as InvestigationPoliciesResponse;
    expect(Value.Check(InvestigationGovernanceSchemas.InvestigationPoliciesResponse, body)).toBe(true);
    expect(body).toMatchObject({
      schemaVersion: 3, configurationStatus: 'not_configured', automaticAnalysisStatus: 'blocked',
      policy: { id: 'database-alert-pilot', version: 1, profileId: 'ops', source: 'database-alert-engine', readonly: true },
      masterSwitch: { source: 'defaults', status: 'defaulted', enabled: true, instanceWhitelistCount: 0 },
      investigationSwitch: { enabled: false, manualEnabled: false, legacyEnabled: false, source: 'environment' },
      serviceIdentity: { status: 'not_configured', permissionsSufficient: false, missingPermissions: [], instanceScopeSufficient: true },
      entry: { status: 'not_connected', observedReceiptCount: 0, lastObservedAt: null, witnessTypes: [] },
      receipts: { total: 0, accepted: 0, suppressed: 0, pending: 0, unknown: 0, lastStatus: null, lastReason: null, lastAttemptAt: null },
      execution: { observed: 0, accepted: 0, running: 0, completed: 0, failed: 0, cancelled: 0, suppressed: 0, unknown: 0, lastStatus: null, lastAt: null },
      budget: { status: 'uninitialized', quotaReached: false, capacityReached: false, reserveTokens: 32_000, admissionReasons: [] },
      resourceCoverage: ['database', 'server', 'network_device'].map(type => ({ type, status: 'not_configured', configuredCount: 0, existingCount: 0, permittedCount: 0, typePermission: false })),
    });
    expect(body.blockers.map(b => b.code)).toEqual(expect.arrayContaining(['SERVICE_IDENTITY_NOT_CONFIGURED', 'RESOURCE_SCOPE_NOT_CONFIGURED', 'INVESTIGATION_SWITCH_DISABLED', 'BUDGET_UNINITIALIZED']));
    expect(body.blockers.map(b => b.code)).not.toContain('ENTRY_NOT_OBSERVED');
    expect(await snapshot()).toEqual(before);
  });

  it('separates configuration, switches, durable wiring, receipts and execution without writes', async () => {
    const serviceRole = Number((await pool.execute<ResultSetHeader>("INSERT INTO roles (name) VALUES ('t07c-pilot-service')"))[0].insertId);
    await pool.execute('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)', [serviceId, serviceRole]);
    const servicePermissions = ['chat:view', 'instance:view', 'servers:view', 'network_devices:view'];
    await grant(serviceRole, ...servicePermissions);
    await pool.execute("INSERT INTO database_instances (id, name, host, port, username, password_encrypted) VALUES (9181, 'pilot-db', 'pilot.invalid', 3306, 'fixture', 'unused')");
    await pool.execute("INSERT INTO instance_permissions (user_id, instance_id, access_level) VALUES (?, 9181, 'read-only')", [serviceId]);
    await pool.execute("INSERT INTO servers (id, host, label, port, os_type, credential_type, credential_encrypted, status) VALUES (9182, 'pilot-server.invalid', 'pilot server', 22, 'linux', 'password', 'unused', 'online')");
    await pool.execute("INSERT INTO network_devices (id, name, host, vendor, status) VALUES (9183, 'pilot-net', 'pilot-net.invalid', 'huawei', 'online')");
    for (const [k, v] of [['INVESTIGATION_OPS_AUTO_ENABLED', 'true'], ['INVESTIGATION_OPS_SERVICE_USER_ID', String(serviceId)], ['INVESTIGATION_OPS_INSTANCE_IDS', '9181'], ['INVESTIGATION_OPS_SERVER_IDS', '9182'], ['INVESTIGATION_OPS_NETWORK_DEVICE_IDS', '9183']] as const)
      process.env[k] = v;
    const insertAlert = (id: number) => pool.execute(
      "INSERT INTO alerts (id, instance_id, alert_type, level, title, message, source, tags) VALUES (?, 9181, 'performance', 'warning', 'pilot alert', 'fixture', 'alert-engine', ?)",
      [id, JSON.stringify({ auto_analysis: { status: 'accepted', reason: null, attemptedAt: '2026-10-25T00:00:00.000Z' } })],
    );
    try {
      await pool.execute("REPLACE INTO system_config (config_key, config_value) VALUES ('auto_analysis_config', ?)", [JSON.stringify({
        enabled: true, cronExpression: '*/30 * * * *', severityLevels: ['warning', 'error', 'critical'], instanceWhitelist: [], timeWindowStart: '00:00', timeWindowEnd: '23:59',
      })]);
      await reserve('settled');
      const execution = await autoExecution(9501, 9181, 'completed');
      await insertAlert(9501);
      expect(await readTerminal(execution.investigation)).toMatchObject({ active_request_id: null, job_state: 'completed', run_state: 'completed' });
      const before = await snapshot(), alertsBefore = await rows('SELECT * FROM alerts ORDER BY id');
      const res = await read('policies');
      expect(res.status).toBe(200);
      const body = await res.json() as InvestigationPoliciesResponse;
      expect(Value.Check(InvestigationGovernanceSchemas.InvestigationPoliciesResponse, body)).toBe(true);
      expect(body).toMatchObject({
        schemaVersion: 3, configurationStatus: 'configured', automaticAnalysisStatus: 'available', blockers: [],
        serviceIdentity: { status: 'ready', permissionsSufficient: true, missingPermissions: [], instanceScopeSufficient: true },
        entry: { status: 'connected', observedReceiptCount: 1, lastObservedAt: '2026-10-25T00:00:00.000Z', witnessTypes: ['database'] },
        receipts: { total: 1, accepted: 1, suppressed: 0, pending: 0, unknown: 0, lastStatus: 'accepted', lastReason: null, lastAttemptAt: '2026-10-25T00:00:00.000Z' },
        execution: { observed: 1, accepted: 0, running: 0, completed: 1, failed: 0, partial: 0, timed_out: 0, cancelled: 0, suppressed: 0, unknown: 0, lastStatus: 'completed' },
        budget: { status: 'matching', quotaReached: false, capacityReached: false, reserveTokens: 32_000, admissionReasons: [] },
        resourceCoverage: ['database', 'server', 'network_device'].map(type => ({ type, status: 'covered', configuredCount: 1, existingCount: 1, permittedCount: 1, typePermission: true })),
      });
      expect(body.execution.lastAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/);
      expect(JSON.stringify(body)).not.toMatch(/9181|9182|9183|pilot-db|pilot-server|pilot-net|serviceUserId/);
      expect(await (await read('budget')).json()).toMatchObject({ automaticTriggerStatus: 'connected', admissionStatus: 'matching' });
      expect(await snapshot()).toEqual(before);
      expect(await rows('SELECT * FROM alerts ORDER BY id')).toEqual(alertsBefore);

      const extras = [{ alert: 9502, state: 'failed' as const }, { alert: 9503, state: 'partial' as const }, { alert: 9504, state: 'timed_out' as const }, { alert: 9505, state: 'cancelled' as const }];
      const records: Array<{ investigation: string; job: string }> = [execution];
      for (const [idx, extra] of extras.entries()) {
        await insertAlert(extra.alert);
        const rec = await autoExecution(extra.alert, 9181, extra.state);
        records.push(rec);
        expect(await readTerminal(rec.investigation)).toMatchObject({ active_request_id: null, job_state: 'completed', run_state: extra.state });
        const facts = await (await read('policies')).json() as InvestigationPoliciesResponse;
        expect(facts.execution).toMatchObject({ observed: idx + 2, completed: 1, [extra.state]: 1, lastStatus: extra.state });
        expect(facts.automaticAnalysisStatus).toBe('available');
      }
      const latest = (await (await read('policies')).json() as InvestigationPoliciesResponse).execution;
      expect(latest.lastAt).toBe((await rows("SELECT DATE_FORMAT(finished_at, '%Y-%m-%dT%H:%i:%s.000Z') AS finished FROM agent_runs WHERE state = 'cancelled'"))[0].finished);

      for (const rec of records) await clearExecution(rec);
      for (const extra of extras) await pool.execute('DELETE FROM alerts WHERE id = ?', [extra.alert]);
      await pool.execute('UPDATE alerts SET tags = ? WHERE id = 9501', [JSON.stringify({ auto_analysis: { status: 'suppressed', reason: 'RESOURCE_ALERT_PILOT_UNCONFIGURED', attemptedAt: '2020-01-01T00:00:00.000Z' } })]);
      const stale = await (await read('policies')).json() as InvestigationPoliciesResponse;
      expect(stale).toMatchObject({
        entry: { status: 'unverified', observedReceiptCount: 1, lastObservedAt: '2020-01-01T00:00:00.000Z', witnessTypes: [] },
        receipts: { total: 1, suppressed: 1, lastStatus: 'suppressed', lastReason: 'RESOURCE_ALERT_PILOT_UNCONFIGURED' },
        execution: { observed: 0, lastStatus: null, lastAt: null }, automaticAnalysisStatus: 'unverified',
      });
      expect(stale.blockers.map(b => b.code)).toEqual(['ENTRY_NOT_OBSERVED']);

      await pool.execute("INSERT INTO database_instances (id, name, host, port, username, password_encrypted) VALUES (9184, 'pilot-db-2', 'pilot2.invalid', 3306, 'fixture', 'unused')");
      await pool.execute("INSERT INTO instance_permissions (user_id, instance_id, access_level) VALUES (?, 9184, 'read-only')", [serviceId]);
      process.env.INVESTIGATION_OPS_INSTANCE_IDS = '9181,9184';
      expect((await (await read('policies')).json() as InvestigationPoliciesResponse).resourceCoverage[0]).toMatchObject({ status: 'covered', configuredCount: 2, existingCount: 2, permittedCount: 2 });
      await pool.execute('DELETE FROM instance_permissions WHERE user_id = ? AND instance_id = 9184', [serviceId]);
      await pool.execute('DELETE FROM database_instances WHERE id = 9184');
      const partial = await (await read('policies')).json() as InvestigationPoliciesResponse;
      expect(partial.resourceCoverage[0]).toMatchObject({ status: 'partial', configuredCount: 2, existingCount: 1, permittedCount: 1 });
      expect(partial.blockers.map(b => b.code)).toEqual(['RESOURCE_UNAVAILABLE']);
      expect(partial.automaticAnalysisStatus).toBe('blocked');
      process.env.INVESTIGATION_OPS_INSTANCE_IDS = '9181';

      const [settled] = await rows("SELECT id FROM investigation_budget_ledger WHERE state = 'settled' LIMIT 1");
      await pool.execute("UPDATE investigation_budget_ledger SET charged_tokens = 4999999, mode = 'automatic' WHERE id = ?", [settled.id]);
      const quota = await (await read('policies')).json() as InvestigationPoliciesResponse;
      expect(quota.budget).toMatchObject({ status: 'matching', quotaReached: true, capacityReached: false, reserveTokens: 32_000 });
      expect(quota.budget.admissionReasons).toEqual(expect.arrayContaining(['AUTOMATIC_DAILY_TOKENS', 'TOTAL_DAILY_TOKENS']));
      expect(quota.blockers.map(b => b.code)).toContain('BUDGET_QUOTA_REACHED');
      await pool.execute("UPDATE investigation_budget_ledger SET charged_tokens = 1000, mode = 'manual' WHERE id = ?", [settled.id]);

      for (const [m, rid] of [['automatic', 9201], ['automatic', 9202], ['automatic', 9203], ['manual', 9204]] as const)
        await reserve('reserved', undefined, m, rid);
      const capacity = await (await read('policies')).json() as InvestigationPoliciesResponse;
      expect(capacity.budget).toMatchObject({ status: 'matching', quotaReached: false, capacityReached: true });
      expect(capacity.budget.admissionReasons).toEqual(expect.arrayContaining(['GLOBAL_CONCURRENCY', 'MANUAL_CAPACITY_RESERVED']));
      expect(capacity.blockers.map(b => b.code)).toContain('BUDGET_CAPACITY_REACHED');
      expect(capacity.automaticAnalysisStatus).toBe('blocked');

      await grant(serviceRole, 'chat:view', 'instance:view');
      const revoked = await (await read('policies')).json() as InvestigationPoliciesResponse;
      expect(revoked).toMatchObject({ automaticAnalysisStatus: 'blocked', serviceIdentity: { status: 'ready', permissionsSufficient: false }, resourceCoverage: [{ permittedCount: 1 }, { status: 'partial', permittedCount: 0 }, { status: 'partial', permittedCount: 0 }] });
      expect(revoked.blockers.map(b => b.code)).toEqual(expect.arrayContaining(['SERVICE_PERMISSIONS_MISSING', 'RESOURCE_PERMISSION_MISSING']));

      await grant(serviceRole, ...servicePermissions);
      await pool.execute('DELETE FROM instance_permissions WHERE user_id = ?', [serviceId]);
      const unscoped = await (await read('policies')).json() as InvestigationPoliciesResponse;
      expect(unscoped).toMatchObject({ serviceIdentity: { instanceScopeSufficient: false }, resourceCoverage: [{ status: 'partial', permittedCount: 0 }, { status: 'covered' }, { status: 'covered' }] });
      expect(unscoped.blockers.map(b => b.code)).toContain('RESOURCE_INSTANCE_SCOPE_MISSING');

      await pool.execute('DELETE FROM network_devices WHERE id = 9183');
      const missing = await (await read('policies')).json() as InvestigationPoliciesResponse;
      expect(missing.resourceCoverage[2]).toMatchObject({ status: 'unavailable', configuredCount: 1, existingCount: 0 });
      expect(missing.blockers.map(b => b.code)).toContain('RESOURCE_UNAVAILABLE');
    } finally {
      await pool.execute("DELETE FROM system_config WHERE config_key = 'auto_analysis_config'");
      await pool.execute('DELETE FROM alerts WHERE id = 9501');
      await pool.execute('DELETE FROM investigation_alert_owners');
      await pool.execute('DELETE FROM instance_permissions WHERE user_id = ?', [serviceId]);
      await pool.execute('DELETE FROM network_devices WHERE id = 9183');
      await pool.execute('DELETE FROM servers WHERE id = 9182');
      await pool.execute('DELETE FROM database_instances WHERE id IN (9181, 9184)');
      await pool.execute('DELETE FROM user_roles WHERE user_id = ?', [serviceId]);
      await pool.execute('DELETE FROM roles WHERE id = ?', [serviceRole]);
    }
  });

  it('reads the existing effective loader and marks uninitialized/matching/conflict without writes', async () => {
    let res = await read('budget');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ policy: currentConfig.policy, persistedPolicy: null, admissionStatus: 'uninitialized', automaticTriggerStatus: 'not_connected' });
    expect(await schema.count('investigation_budget_domains')).toBe(0);
    await reserve('settled');
    const before = await snapshot();
    const body = await (await read('budget')).json();
    expect(Value.Check(InvestigationGovernanceSchemas.InvestigationBudgetResponse, body)).toBe(true);
    expect(body).toMatchObject({ policy: currentConfig.policy, persistedPolicy: currentConfig.policy, admissionStatus: 'matching' });
    currentConfig = { ...currentConfig, policy: { ...currentConfig.policy, maxConcurrent: 5 } };
    expect(await (await read('budget')).json()).toMatchObject({ policy: currentConfig.policy, admissionStatus: 'conflict', persistedPolicy: { maxConcurrent: 4 } });
    expect(await snapshot()).toEqual(before);

    currentConfig = investigationBudgetConfiguration();
    const legacyPolicy = { currency: 'USD', ...currentConfig.policy, maxCostMicrosPerDay: 10_000_000 };
    await pool.execute('UPDATE investigation_budget_domains SET policy_hash = ?, policy_snapshot = ? WHERE domain_key = ?', [sha(legacyPolicy), JSON.stringify(legacyPolicy), currentConfig.domain]);
    const legacyBudget = await (await read('budget')).json();
    expect(Value.Check(InvestigationGovernanceSchemas.InvestigationBudgetResponse, legacyBudget)).toBe(true);
    expect(legacyBudget).toMatchObject({ policy: currentConfig.policy, persistedPolicy: currentConfig.policy, admissionStatus: 'matching' });
    expect(legacyBudget).not.toHaveProperty('persistedPolicy.currency');
    expect(legacyBudget).not.toHaveProperty('persistedPolicy.maxCostMicrosPerDay');
  });

  it('returns durable five-state token facts across legacy currencies and single-request reconciliation, with no read-side writes', async () => {
    const settledOne = await reserve('settled', undefined, 'manual', 9181, { inputTokens: 100, cachedInputTokens: 40, outputTokens: 20 });
    await reserve('cancelled');
    const settledZero = await reserve('settled', 'fixture-EUR', 'manual', 9181, { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 });
    const unknownRow = await reserve('unknown');
    const sentRow = await reserve('sent');
    await reserve('reserved', 'fixture-EUR');
    const legacyEurPolicy = { currency: 'EUR', ...currentConfig.policy, maxCostMicrosPerDay: 10_000_000 };
    await pool.execute('UPDATE investigation_budget_domains SET policy_hash = ?, policy_snapshot = ? WHERE domain_key = ?', [sha(legacyEurPolicy), JSON.stringify(legacyEurPolicy), 'fixture-EUR']);
    await pool.execute("UPDATE investigation_budget_ledger SET reserved_cost_micros = 2000, charged_cost_micros = 164, cost_status = 'known' WHERE id = ?", [settledOne.reservationId]);
    await pool.execute("UPDATE investigation_budget_ledger SET reserved_cost_micros = 2000, charged_cost_micros = 2000, cost_status = 'unknown' WHERE id = ?", [unknownRow.reservationId]);

    const before = await snapshot(), res = await read();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    const body = await res.json() as InvestigationUsageResponse;
    expect([...Value.Errors(InvestigationGovernanceSchemas.InvestigationUsageResponse, body)]).toEqual([]);
    expect(body).toMatchObject({
      total: 6, groupCount: 5, counts: { reserved: 1, sent: 1, settled: 2, unknown: 1, cancelled: 1 },
      knownUsageCount: 2, unknownUsageCount: 1, pendingUsageCount: 1, reservedTokens: 6000, outstandingTokens: 3000, settledTokens: 120,
    });
    expect('costs' in body).toBe(false);
    expect(body.items.find(r => r.state === 'unknown')).toMatchObject({ knownUsageCount: 0, unknownUsageCount: 1, outstandingTokens: 1000, settledTokens: 0 });
    expect(body.items.find(r => r.state === 'settled')).toMatchObject({ count: 2, knownUsageCount: 2, knownInputTokens: 100, knownCachedInputTokens: 40, knownOutputTokens: 20, settledTokens: 120, outstandingTokens: 0 });
    expect(body.items.find(r => r.state === 'cancelled')).toMatchObject({ knownUsageCount: 0, unknownUsageCount: 0, outstandingTokens: 0, settledTokens: 0 });
    expect(body.items.find(r => r.state === 'sent')).toMatchObject({ pendingUsageCount: 1, knownUsageCount: 0 });
    const serialized = JSON.stringify(body);
    expect(serialized).not.toMatch(/private-owner|private-prompt-secret|private-resource-secret|event-request-secret|request-snapshot-secret|9181|9182|actor|password|operationId|domain_key|investigationId|requestId|reservationId|costMicros|currency/i);
    for (const prompt of Object.values(INVESTIGATION_PROMPTS)) expect(serialized).not.toContain(prompt);

    const reconcile = async (reqId: string) => await (await read('usage', `?requestId=${reqId}`)).json() as InvestigationUsageResponse;
    const settledCheck = await reconcile(settledOne.requestId);
    expect([...Value.Errors(InvestigationGovernanceSchemas.InvestigationUsageResponse, settledCheck)]).toEqual([]);
    expect(settledCheck.reconciliation).toMatchObject({
      requestId: settledOne.requestId, operationId: 'fixture', state: 'settled', mode: 'manual', reservedTokens: 1000, chargedTokens: 120,
      usageStatus: 'available', knownUsage: { inputTokens: 100, cachedInputTokens: 40, outputTokens: 20 }, providerPending: false, pendingOperationId: null,
    });
    expect((await reconcile(settledZero.requestId)).reconciliation).toMatchObject({ requestId: settledZero.requestId, state: 'settled', chargedTokens: 0, usageStatus: 'available', knownUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }, providerPending: false });
    expect((await reconcile(randomUUID())).reconciliation).toBeNull();
    expect((await reconcile(sentRow.requestId)).reconciliation).toMatchObject({ requestId: sentRow.requestId, operationId: 'fixture', state: 'sent', chargedTokens: 1000, usageStatus: 'unavailable', knownUsage: null, providerPending: true, pendingOperationId: null });
    expect((await reconcile(unknownRow.requestId)).reconciliation).toMatchObject({ requestId: unknownRow.requestId, state: 'unknown', chargedTokens: 1000, usageStatus: 'unavailable', knownUsage: null, providerPending: false, pendingOperationId: null });

    await read('policies'); await read('budget'); await read('usage', '?limit=1&offset=1');
    expect(await snapshot()).toEqual(before);

    const [sentReqRow] = await rows('SELECT message_id FROM investigation_requests WHERE id = ?', [sentRow.requestId]);
    await pool.execute(
      `INSERT INTO agent_runs (id, actor_id, session_id, message_id, idempotency_key, state, result_json, expires_at)
       VALUES (?, 102, ?, ?, ?, 'running', ?, DATE_ADD(NOW(), INTERVAL 1 HOUR))`,
      [randomUUID(), sentRow.investigationId, sentReqRow.message_id ?? randomUUID(), `investigation:${sentRow.requestId}`,
        JSON.stringify({ investigationExecution: { provider: { id: 'op-pending-1', status: 'sent' }, usage: { inputTokens: 100, cachedInputTokens: 40, outputTokens: 20 } } })],
    );
    expect((await reconcile(sentRow.requestId)).reconciliation).toMatchObject({
      requestId: sentRow.requestId, state: 'sent', usageStatus: 'partial',
      knownUsage: { inputTokens: 100, cachedInputTokens: 40, outputTokens: 20 }, providerPending: true, pendingOperationId: 'op-pending-1',
    });
    await pool.execute('DELETE FROM agent_runs WHERE idempotency_key = ?', [`investigation:${sentRow.requestId}`]);
    expect(await new InvestigationGovernanceStore(() => pool, () => currentConfig, contexts).usage(await contexts.loadActiveActor(101))).toEqual(body);
  });

  it('paginates only after management authorization; totals are not page counts', async () => {
    await reserve('settled'); await reserve('cancelled'); await reserve('settled');
    const first = await (await read('usage', '?limit=1')).json() as InvestigationUsageResponse;
    const second = await (await read('usage', '?limit=1&offset=1')).json() as InvestigationUsageResponse;
    expect([first.total, second.total, first.groupCount]).toEqual([3, 3, 2]);
    expect(first.items).toHaveLength(1);
    expect(second.items).toHaveLength(1);
    expect(first.items[0].state).not.toBe(second.items[0].state);
    expect([first.nextOffset, second.nextOffset]).toEqual([1, null]);
    expect(await (await read('usage', '?offset=3')).json()).toMatchObject({ total: 3, items: [], nextOffset: null });
    await grant(roleId, 'ai:view', 'config:view');
    await denied(403, 'usage', authJwt, '?limit=1&offset=1'); await denied(403, 'budget');
    await grant(roleId, 'config:manage'); await denied(403); await denied(403, 'policies');
    await grant(roleId, 'ai:view'); await denied(403); await denied(403, 'budget');
  });

  it('revalidates live grants and the caller ceiling in the read store before any aggregation', async () => {
    await reserve('settled');
    const privileged = await contexts.loadActiveActor(101);
    await grant(roleId, 'ai:view');
    await expect(store.usage(privileged)).rejects.toMatchObject({ code: 'GOVERNANCE_FORBIDDEN' });
    const unprivileged = await contexts.loadActiveActor(101);
    await grant(roleId, 'ai:view', 'config:manage');
    await expect(store.usage(unprivileged)).rejects.toMatchObject({ code: 'GOVERNANCE_FORBIDDEN' });
    await expect(store.usage({ ...privileged, resourceBoundary: { instanceIds: [9181], serverIds: [], networkDeviceIds: [] } })).rejects.toMatchObject({ code: 'GOVERNANCE_FORBIDDEN' });
    await expect(store.usage({ ...privileged, principalKind: 'service' })).rejects.toMatchObject({ code: 'GOVERNANCE_FORBIDDEN' });
    await expect(new InvestigationGovernanceStore(() => null).usage(privileged)).rejects.toMatchObject({ code: 'GOVERNANCE_UNAVAILABLE' });
    await pool.execute("UPDATE users SET status = 'inactive' WHERE id = 101");
    await expect(store.usage(privileged)).rejects.toMatchObject({ name: 'ActorAuthenticationError' });
  });

  it('observes same-JWT revoke/restore and denies counts on permission/role removal or expiry', async () => {
    await reserve('settled'); expect((await read()).status).toBe(200);
    await grant(roleId, 'ai:view'); await denied(403);
    await grant(roleId, 'ai:view', 'config:manage'); expect((await read()).status).toBe(200);
    await pool.execute('UPDATE user_roles SET grant_expiry = DATE_SUB(NOW(), INTERVAL 1 SECOND) WHERE user_id = 101'); await denied(403);
    await pool.execute('UPDATE user_roles SET grant_expiry = NULL WHERE user_id = 101');
    await pool.execute('DELETE FROM user_roles WHERE user_id = 101'); await denied(403);
  });

  it('denies invalid JWT, user disable and session version revocation with no-store', async () => {
    for (const kind of ['policies', 'budget', 'usage']) { await denied(401, kind, ''); await denied(401, kind, 'invalid-jwt'); }
    await pool.execute("UPDATE users SET status = 'inactive' WHERE id = 101"); await denied(401);
    await pool.execute("UPDATE users SET status = 'active', session_version = 2 WHERE id = 101"); await denied(401);
  });

  it('retains admin management semantics but rejects password-disabled service interactive login', async () => {
    await pool.execute('DELETE FROM user_roles WHERE user_id = 101');
    await pool.execute("INSERT INTO user_roles (user_id, role_id) SELECT 101, id FROM roles WHERE name = 'admin'");
    expect((await read()).status).toBe(200);
    await pool.execute("INSERT INTO user_roles (user_id, role_id) SELECT ?, id FROM roles WHERE name = 'admin'", [serviceId]);
    const serviceJwt = signAccessToken({ userId: serviceId, username: 'admin', roles: ['admin'], permissions: ['*'], sessionVersion: 1, instanceScopes: {}, requestId: randomUUID() } as ActorContext, jwtKey);
    for (const kind of ['policies', 'budget', 'usage']) await denied(401, kind, serviceJwt);
  });

  it('rejects unsupported filters, injection and invalid/duplicate pagination without writes', async () => {
    const before = await snapshot();
    for (const q of ['?actor=102', '?domain=x', '?state=unknown', '?limit=0', '?limit=51', '?limit=1.1', '?offset=-1', '?offset=200001', '?limit=1&limit=2', '?offset=1%20OR%201=1'])
      await denied(400, 'usage', authJwt, q);
    await denied(400, 'budget', authJwt, '?domain=x');
    await denied(400, 'policies', authJwt, '?enabled=true');
    for (const kind of ['policies', 'budget', 'usage'])
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'])
        expect((await fetch(`${address}/api/investigation-${kind}`, { method, headers: { authorization: `Bearer ${authJwt}` } })).status).toBe(404);
    expect(await snapshot()).toEqual(before);
  });

  it('returns unavailable rather than fabricated zero if a required ledger table cannot be read', async () => {
    await pool.execute('RENAME TABLE investigation_budget_resources TO retained_resources');
    await pool.execute('RENAME TABLE investigation_budget_ledger TO retained_ledger');
    try {
      await grant(roleId, 'ai:view'); await denied(403);
      await grant(roleId, 'ai:view', 'config:manage'); await denied(503);
    } finally {
      await pool.execute('RENAME TABLE retained_ledger TO investigation_budget_ledger');
      await pool.execute('RENAME TABLE retained_resources TO investigation_budget_resources');
    }
  });

  it('reports invalid effective configuration as unavailable and detects frozen hash conflicts', async () => {
    currentConfig = { ...currentConfig, policy: { ...currentConfig.policy, maxConcurrent: 0 } };
    await denied(503, 'budget');
    currentConfig = investigationBudgetConfiguration();
    await reserve('settled');
    await pool.execute('UPDATE investigation_budget_domains SET policy_hash = ?', ['f'.repeat(64)]);
    const before = await snapshot();
    expect(await (await read('budget')).json()).toMatchObject({ admissionStatus: 'conflict', policy: currentConfig.policy });
    expect(await snapshot()).toEqual(before);
  });

  const loaderPolicy = investigationBudgetConfiguration().policy;
  const admissionPolicy = {
    maxConcurrent: loaderPolicy.maxConcurrent, manualReserved: loaderPolicy.manualReserved,
    maxPerResourceConcurrent: loaderPolicy.maxPerResourceConcurrent, maxAutomaticRequestsPerHour: loaderPolicy.maxAutomaticRequestsPerHour,
    maxAutomaticTokensPerDay: loaderPolicy.maxAutomaticTokensPerDay, maxTotalTokensPerDay: loaderPolicy.maxTotalTokensPerDay,
  };
  const effectiveBody = {
    expectedVersion: 0,
    runtime: { contextWindowTokens: 1_000_000, outputTokens: 393_216, summaryOutputTokens: 393_216, maxExecutionTokens: 1_000_000 },
    profileLimits: { deadlineMs: 600_000, maxToolCalls: 36, maxProviderAttempts: 8, maxRows: 200, maxBytes: 128_000, maxWindowMs: 3_600_000 },
    admissionPolicy,
  };
  const effective = (body: unknown, jwt = authJwt) => fetch(`${address}/api/investigation-budget/effective`, {
    method: 'PUT', headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const readEffective = (jwt = authJwt) => fetch(`${address}/api/investigation-budget/effective`, { headers: { authorization: `Bearer ${jwt}` } });

  it('saves the effective budget with versioned audit details and re-reads it', async () => {
    const res = await effective(effectiveBody);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(await res.json()).toMatchObject({
      source: 'settings',
      effective: { version: 1, runtime: effectiveBody.runtime, profileLimits: effectiveBody.profileLimits, admission: { revision: 1, policy: admissionPolicy } },
      admission: { domain: 'investigation-v1', revision: 1, source: 'settings' },
    });
    const cfgRows = await rows('SELECT config_value, updated_by FROM system_config WHERE config_key = ?', [INVESTIGATION_EFFECTIVE_BUDGET_KEY]);
    expect(cfgRows).toHaveLength(1);
    expect(Number(cfgRows[0].updated_by)).toBe(101);
    const audit = await rows("SELECT user_id, details_json FROM audit_log_entries WHERE action = 'investigation.effective_budget.update'");
    expect(audit).toHaveLength(1);
    expect(audit[0].user_id).toBe('101');
    const details = typeof audit[0].details_json === 'string' ? JSON.parse(audit[0].details_json) : audit[0].details_json;
    expect(details).toMatchObject({ previousVersion: 0, version: 1, next: { runtime: effectiveBody.runtime } });
    expect(await (await readEffective()).json()).toMatchObject({ source: 'settings', effective: { version: 1 } });
  });

  it('rotates the ledger domain on a policy change and leaves the old domain/ledger byte-identical', async () => {
    await reserve('settled');
    const oldDomain = await rows('SELECT * FROM investigation_budget_domains WHERE domain_key = ?', ['investigation-v1']);
    const oldLedger = await rows('SELECT * FROM investigation_budget_ledger ORDER BY id');
    expect(oldDomain).toHaveLength(1);
    const rotated = { ...effectiveBody, admissionPolicy: { ...admissionPolicy, maxTotalTokensPerDay: 8_000_000, maxAutomaticTokensPerDay: 8_000_000 } };
    const res = await effective(rotated);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      source: 'settings', effective: { version: 1, admission: { revision: 2, policy: rotated.admissionPolicy } },
      admission: { domain: 'investigation-v1:v2', revision: 2, source: 'settings' },
    });
    const facts = await (await read('budget')).json();
    expect(Value.Check(InvestigationGovernanceSchemas.InvestigationBudgetResponse, facts)).toBe(true);
    expect(facts).toMatchObject({ policy: rotated.admissionPolicy, domain: 'investigation-v1:v2', admissionRevision: 2, policySource: 'settings', admissionStatus: 'uninitialized', persistedPolicy: null });
    const runtimeOnly = await effective({ ...effectiveBody, expectedVersion: 1, runtime: { ...effectiveBody.runtime, contextWindowTokens: 500_000, outputTokens: 100_000, summaryOutputTokens: 100_000 }, admissionPolicy: rotated.admissionPolicy });
    expect(runtimeOnly.status).toBe(200);
    expect(await runtimeOnly.json()).toMatchObject({ effective: { version: 2, admission: { revision: 2 } }, admission: { domain: 'investigation-v1:v2', revision: 2 } });
    expect(await rows('SELECT * FROM investigation_budget_domains WHERE domain_key = ?', ['investigation-v1'])).toEqual(oldDomain);
    expect(await rows('SELECT * FROM investigation_budget_ledger ORDER BY id')).toEqual(oldLedger);
    const audit = await rows("SELECT details_json FROM audit_log_entries WHERE action = 'investigation.effective_budget.update' AND JSON_TYPE(JSON_EXTRACT(details_json, '$.rotation')) = 'OBJECT'");
    expect(audit).toHaveLength(1);
    expect(typeof audit[0].details_json === 'string' ? JSON.parse(audit[0].details_json) : audit[0].details_json)
      .toMatchObject({ rotation: { previousRevision: 1, revision: 2, previousDomain: 'investigation-v1', domain: 'investigation-v1:v2' } });
  });

  it('fails a conflicting admission policy explicitly without writing settings or rotating', async () => {
    expect((await effective({ ...effectiveBody, admissionPolicy: { ...admissionPolicy, manualReserved: 9 } })).status).toBe(400);
    expect((await effective({ ...effectiveBody, admissionPolicy: { ...admissionPolicy, maxAutomaticTokensPerDay: 6_000_000 } })).status).toBe(400);
    expect(await rows('SELECT * FROM system_config WHERE config_key = ?', [INVESTIGATION_EFFECTIVE_BUDGET_KEY])).toHaveLength(0);
  });

  it('rejects stale versions, over-capability values and missing management permission', async () => {
    expect((await effective(effectiveBody)).status).toBe(200);
    const conflict = await effective(effectiveBody);
    expect(conflict.status).toBe(409);
    expect((await conflict.json() as { error: string }).error).toBe('INVESTIGATION_BUDGET_CONFLICT');
    const over = await effective({ ...effectiveBody, expectedVersion: 1, runtime: { ...effectiveBody.runtime, outputTokens: 393_217, summaryOutputTokens: 393_217 } });
    expect(over.status).toBe(422);
    expect((await over.json() as { error: string }).error).toBe('INVESTIGATION_BUDGET_CAPABILITY_EXCEEDED');
    await grant(roleId, 'ai:view');
    expect((await readEffective()).status).toBe(403);
    expect((await effective(effectiveBody)).status).toBe(403);
  });
});

describe('T07-C public governance contracts', () => {
  it('registers readonly endpoints, explicit management authorization and schema-generated consumer types', () => {
    const document = buildOpenApiDocument() as any;
    for (const [kind, name] of [['policies', 'InvestigationPoliciesResponse'], ['budget', 'InvestigationBudgetResponse'], ['usage', 'InvestigationUsageResponse']]) {
      const path = document.paths[`/api/investigation-${kind}`];
      expect(Object.keys(path)).toEqual(['get']);
      expect(path.get.description).toContain('ai:view');
      if (kind !== 'policies') expect(path.get.description).toContain('config:manage');
      expect(path.get.responses['200'].content['application/json'].schema.$ref).toBe(`#/components/schemas/${name}`);
      expect(buildClientTypes()).toContain(`export type ${name}`);
    }
  });
});
