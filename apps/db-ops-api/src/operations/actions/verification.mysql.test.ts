import { spawn } from 'node:child_process';
import { startHelperSshFixture } from './helper-ssh.fixture.js';
import { createOperationsComposition } from '../composition.js';
import { createActionWorker, excludeActionJobs } from './worker.js';
import { MysqlWorkflowStore } from '../../workflows/worker-runtime.js';
import { signAccessToken } from '../../auth/actor-context.js';
/** Synthetic identities/health, real isolated MySQL migrations, JWT, HTTP, approval/once and feedback. No model/VM/production calls. */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { startFeedbackFixture } from '../../investigations/feedback-test-fixture.js';
import { AgentRunService } from '../../adapter/agent-run-service.js';
import { MysqlInvestigationStore } from '../../investigations/store.js';
import { operationsContentHash, type ActionPlanVersion } from '../contracts.js';
import { PlanStore } from './plan-store.js';
import { ActionExecutionStore } from './execution-store.js';
import { ActionExecutor, consumeActionInvocation } from './executor.js';
import {
  ActionEvidenceAdapter,
  type ActionVerifiedCheck,
  type HealthSample,
  type VerificationDefinition,
} from './evidence-adapter.js';
import { ActionVerificationStore } from './verification-store.js';
import { ActionVerificationService } from './verification-service.js';
import { HttpActionHealthSource } from './runtime-ports.js';
import {
  verificationWorkflowHandler,
  verifiedActionWorkflowHandler,
} from './verification-handler.js';

const port = Number(process.env.OPERATIONS_TEST_MYSQL_PORT);
describe.skipIf(!port)('P08 B13 isolated functional SQL/JWT/HTTP', () => {
  let f: Awaited<ReturnType<typeof startFeedbackFixture>>, http: Server, healthUrl: string;
  let now: number, mode: string, sends: number, probeCount: number, sampleEndpoint: string | undefined;
  let plans: PlanStore,
    executions: ActionExecutionStore;
  let executor: ActionExecutor,
    reports: ActionVerificationStore,
    service: Pick<ActionVerificationService, 'prepare' | 'run' | 'store'>;
  let composition: ReturnType<typeof createOperationsComposition>, apiUrl: string;
  let owner: typeof f.owner, reviewer: typeof f.owner;
  let ssh: Awaited<ReturnType<typeof startHelperSshFixture>>, useSsh = false;
  let preflightError: string | undefined;
  let onActionSent: (() => void) | undefined;
  let onSample: (() => Promise<void>) | undefined;
  const definition: VerificationDefinition = {
    id: 'demo-health',
    version: '1',
    serverId: 101,
    configHash: 'c'.repeat(64),
    helperHash: 'a'.repeat(64),
    unitHash: 'e'.repeat(64),
    hostFingerprint: 'synthetic-pinned-host',
    beforeSeconds: 120,
    readinessSeconds: 60,
    observationSeconds: 300,
    intervalSeconds: 10,
    maxExtraRestarts: 0,
    requireAllHealthy: true,
  };
  const health = (at: number, before = false): HealthSample => ({
    at: new Date(at).toISOString(),
    serverId: 101,
    configHash: definition.configHash,
    helperHash: definition.helperHash,
    unitHash: definition.unitHash,
    hostFingerprint: definition.hostFingerprint,
    invocationId: useSsh ? (before ? '1' : '2').padStart(32, '0') : (before ? '1' : '2').repeat(32),
    active: true,
    running: true,
    mainPid: 123,
    httpStatus: before ? 503 : 200,
    restarts: 0,
    ...(sampleEndpoint ? { endpoint: sampleEndpoint } : {}),
  });
  const seed = async () => {
    now = new Date().getTime();
    // Only this synthetic schema: release fixtures left queued by API-negative tests.
    await f.rows('DELETE FROM action_dispatch_locks');
    const created = await f.bridge.create(
      owner,
      {
        idempotencyKey: randomUUID(),
        title: 'P08 synthetic service',
        goal: 'B13 controlled recovery',
        profileId: 'ops',
        profileVersion: 1,
        resources: [{ type: 'server', id: 101, role: 'primary' }],
        context: { subject: { kind: 'resource', resource: { type: 'server', id: 101 } } },
      },
      { message: 'Synthetic read-only investigation', idempotencyKey: randomUUID() },
    );
    const inv = created.investigation,
      requestId = created.acceptance!.requestId;
    await f.rows(
      "INSERT INTO investigation_members (investigation_id,user_id,role,granted_by) VALUES (?,103,'operator',101)",
      [inv.id],
    );
    const [req] = await f.rows('SELECT message_id FROM investigation_requests WHERE id=?', [
      requestId,
    ]);
    const { run } = await new AgentRunService(() => f.pool as never).claim(
      owner.userId,
      inv.sessionId,
      req.message_id,
      `investigation:${requestId}`,
    );
    const binding = { investigationId: inv.id, requestId, runId: run.id };
    const proof = await f.evidence.put(owner, binding, randomUUID(), {
      source: 'synthetic-baseline',
      summary: 'Controlled service failure',
      resources: [{ type: 'server', id: 101 }],
      observedFrom: new Date(now - 120_000).toISOString(),
      observedTo: new Date(now).toISOString(),
      collectedAt: new Date(now).toISOString(),
      raw: { httpStatus: 503, endpoint: '/health' },
    });
    const value = {
      schemaVersion: 2 as const,
      subject: { kind: 'resource' as const, resource: { type: 'server' as const, id: 101 } },
      summary: 'Synthetic source; no product model call',
      facts: [{ statement: 'Controlled unhealthy service', evidenceIds: [proof.id] }],
      hypotheses: [],
      claims: [],
      rootCauseVerification: { status: 'unverified' as const },
      unresolvedQuestions: [],
      recommendations: [],
      problemStatus: 'unconfirmed' as const,
      provenance: {
        modelVersion: 'not-called',
        promptVersion: 'synthetic',
        toolVersions: {},
        runtimeRunId: run.id,
        usageStatus: 'unavailable' as const,
      },
      createdAt: new Date(now).toISOString(),
    };
    const result = await f.results.put(owner, binding, randomUUID(), 0, value);
    await f.rows("UPDATE agent_runs SET state='completed',finished_at=NOW() WHERE id=?", [run.id]);
    await f.rows('UPDATE investigations SET active_request_id=NULL WHERE id=?', [inv.id]);
    const proposal = {
      schemaVersion: 1,
      investigationId: inv.id,
      resultVersion: result.version,
      target: { type: 'server', id: 101 },
      tool: { name: 'restart_demo_service', version: '1', hash: definition.helperHash },
      parameters: { unit: 'slide-action-demo.service' },
      evidence: [
        { id: proof.id, version: 1, hash: proof.contentHash, validUntil: proof.expiresAt },
      ],
      relations: [],
      baselines: [],
      preconditions: [{ kind: 'target_config_hash', expected: definition.configHash }],
      risk: 'medium',
      impact: 'Synthetic isolated service',
      policyVersion: '1',
      verifier: {
        id: definition.id,
        version: definition.version,
        definitionHash: operationsContentHash(definition),
        beforeSeconds: 120,
        readinessSeconds: 60,
        observationSeconds: 300,
        intervalSeconds: 10,
        maxExtraRestarts: 0,
        requireAllHealthy: true,
      },
      rollback: { capability: 'none', description: 'No in-memory rollback' },
    };
    const request = async (actor: typeof owner, path: string, body: unknown, expected = 200) => {
      const response = await fetch(apiUrl + path, { method: 'POST', headers: {
        authorization: `Bearer ${signAccessToken(actor, f.secret)}`, 'content-type': 'application/json',
      }, body: JSON.stringify(body) });
      const value = await response.json() as any;
      expect(response.status, JSON.stringify(value)).toBe(expected);
      return value;
    };
    const { plan } = await request(owner, '/api/operations/actions/plans', { content: proposal }, 201);
    const approval = await request(owner, `/api/operations/actions/plans/${plan.id}/submit`, { expectedVersion: plan.version }, 201);
    await request(reviewer, `/api/operations/actions/plans/${plan.id}/review`, {
      expectedVersion: plan.version, approvalId: approval.approvalId, action: 'approve',
    });
    const { execution } = await request(reviewer, `/api/operations/action-plans/${plan.id}/versions/${plan.version}/execute`, {
      approvalId: approval.approvalId, requestKey: randomUUID(),
    }, 202);
    await f.rows("UPDATE workflow_jobs SET available_at=TIMESTAMPADD(SECOND,-1,UTC_TIMESTAMP(3)) WHERE job_type='operations.action.execute'");
    return { inv, result, proof, binding, value, plan, execution };
  };
  const observe = async (s: Awaited<ReturnType<typeof seed>>) => {
    const first = await service.prepare(reviewer, s.execution.id);
    await executor.run(s.execution.id, 'p08-synthetic');
    const execution = await executions.get(reviewer, s.execution.id);
    // Explicit controllable UTC clock begins from the actual persisted dispatch time.
    now = Date.parse(execution.sentAt!);
    const final = await service.run(reviewer, s.execution.id);
    return { first, final };
  };
  const closeCommand = (
    s: Awaited<ReturnType<typeof seed>>,
    r: Awaited<ReturnType<typeof reports.get>>,
  ) => ({
    resultId: s.result.id,
    resultVersion: s.result.version,
    expectedVersion: r.investigationVersion,
    note: 'Synthetic human fixture decision (not a real operator approval)',
    kind: 'close',
    lifecycle: 'closed',
    problemStatus: 'resolved',
    verification: {
      method: 'Controlled action health window; correlation only',
      from: r.observedFrom!,
      to: r.observedUntil!,
      evidenceIds: [],
      actionReport: { id: r.id, version: r.version, hash: r.contentHash },
    },
  });
  const postClose = (
    s: { inv: { id: string } },
    body: Record<string, unknown>,
    key = randomUUID(),
  ) =>
    f.app.inject({
      method: 'POST',
      url: `/api/investigations/${s.inv.id}/feedback`,
      headers: { authorization: `Bearer ${f.tokens.owner}`, 'idempotency-key': key },
      payload: body,
    });
  beforeAll(async () => {
    f = await startFeedbackFixture(port, { reuseSchema: true });
    ssh = await startHelperSshFixture(101);
    definition.configHash = ssh.configHash;
    definition.hostFingerprint = ssh.target.hostFingerprint;
    await f.rows(
      "INSERT INTO servers(id,host,label,os_type,credential_type,credential_encrypted,collection_enabled) VALUES(101,'synthetic.invalid','P08 isolated','Other','key','unused',0)",
    );
    await f.rows(
      "INSERT IGNORE INTO role_permissions(role_id,permission_id) SELECT 101,id FROM permissions WHERE code LIKE 'operations:%' OR code IN ('servers:view','servers:manage')",
    );
    http = createServer((_req, res) => {
      probeCount++;
      const sample = health(now);
      if (mode === 'unimproved') sample.httpStatus = 503;
      if (mode === 'deteriorated' && probeCount > 15) sample.restarts = 1;
      if (mode === 'missing' && probeCount === 12) {
        res.writeHead(503).end();
        return;
      }
      if (mode === 'late-ready' && probeCount < 6) sample.httpStatus = 503;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(sample));
    });
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    healthUrl = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
    const adapter = new ActionEvidenceAdapter(definition, {
      history: async (from, _until) =>
        Array.from({ length: 13 }, (_, i) => health(Date.parse(from) + i * 10_000, true)).filter(
          (_s, i) => mode !== 'before-missing' || i !== 3,
        ),
      sample: async () => {
        await onSample?.();
        const response = await fetch(healthUrl);
        return response.json();
      },
    });
    composition = createOperationsComposition(() => f.pool, { jwtSecret: f.secret,
      env: { OPERATIONS_ACTION_PLANS_ENABLED: 'true', OPERATIONS_ACTION_DISPATCH_ENABLED: 'true', OPERATIONS_ALLOW_DEMO_ACTION: 'true' },
      actionEnvironment: { validate: async (_c, p) => {
        if (p.target.id !== definition.serverId || p.tool.hash !== definition.helperHash) throw Error('synthetic environment mismatch');
      } },
      actionPorts: { adapter: {
        preflight: async plan => {
          if (useSsh) try { await ssh.adapter.preflight(plan); }
          catch (error) { preflightError = error instanceof Error ? error.message : String(error); throw error; }
        },
        execute: async (i) => {
          sends++;
          if (useSsh) return ssh.adapter.execute(i);
          consumeActionInvocation(i);
          onActionSent?.();
          return {
            protocol: 1,
            operationId: i.operationId,
            planHash: i.planHash,
            configHash: i.configHash,
            helperHash: i.toolHash,
            unit: 'slide-action-demo.service',
            outcome: 'succeeded',
            before: '1'.repeat(32),
            after: '2'.repeat(32),
          };
        },
        receipt: async (plan, id) => {
          if (useSsh) return ssh.adapter.receipt(plan, id);
          throw Error('No receipt replay');
        },
      }, evidence: adapter, clock: {
        now: () => now, until: async at => { now = Math.max(now, at); },
      } },
    });
    ({ executions, executor, reports, verification: service } = composition);
    plans = executions.plans;
    await composition.register(f.app);
    apiUrl = await f.app.listen({ host: '127.0.0.1', port: 0 });
  }, 120_000);
  afterAll(async () => {
    http?.closeAllConnections();
    await new Promise<void>((done) => (http ? http.close(() => done()) : done()));
    await ssh?.close();
    await f?.close();
  });
  beforeEach(async () => {
    now = Date.now();
    mode = 'healthy';
    useSsh = false;
    ssh.loseReceipt(false);
    sends = 0; preflightError = undefined;
    probeCount = 0;
    onActionSent = undefined;
    onSample = undefined;
    sampleEndpoint = '/health';
    owner = await f.contexts.loadActiveActor(101);
    reviewer = await f.contexts.loadActiveActor(103);
    vi.spyOn(plans, 'now').mockImplementation(async () => new Date(now));
    vi.spyOn(Date, 'now').mockImplementation(() => now);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await f.rows(
      "INSERT IGNORE INTO role_permissions(role_id,permission_id) SELECT 101,id FROM permissions WHERE code LIKE 'operations:%' OR code IN ('servers:view','servers:manage')",
    );
  });
  it('standalone worker process starts against the isolated schema and exits gracefully without loading a model', async () => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/operations/actions/worker-main.ts'], {
      env: { ...process.env, NODE_ENV: 'test', JWT_SECRET_KEY: f.secret,
        DB_HOST: '127.0.0.1', DB_PORT: String(port), DB_USER: 'root', DB_PASSWORD: process.env.T11_TEST_MYSQL_PASSWORD ?? '', DB_NAME: f.database,
        OPERATIONS_ACTION_PLANS_ENABLED: 'false', OPERATIONS_ACTION_DISPATCH_ENABLED: 'false' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = new Promise<{ code: number | null; signal: string | null }>(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
    let output = '';
    try {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('WORKER_START_TIMEOUT')), 15_000);
        child.once('error', error => { clearTimeout(timeout); reject(error); });
        child.once('exit', () => { clearTimeout(timeout); reject(new Error(output)); });
        child.stderr.on('data', chunk => { output += chunk; });
        child.stdout.on('data', chunk => { output += chunk; if (output.includes('OPERATIONS_ACTION_WORKER_READY')) { clearTimeout(timeout); resolve(); } });
      });
      child.kill('SIGTERM');
      expect(await exited).toEqual({ code: 0, signal: null });
      expect(output).not.toMatch(/Agent Engine|Provider|model request/);
    } finally { if (child.exitCode === null && child.signalCode === null) { child.kill('SIGTERM'); await exited; } }
  }, 20_000);
  it('formal HTTP intake and two independent durable workers consume persisted authority, once only', async () => {
    useSsh = true; await ssh.reset();
    const s = await seed();
    const queue = new MysqlWorkflowStore(() => f.pool as never);
    // Restrict the fixture to action rows; other seed jobs are outside this test.
    await f.rows("DELETE FROM workflow_jobs WHERE job_type NOT LIKE 'operations.action.%'");
    expect(await excludeActionJobs(queue).claim('readonly', 30)).toBeNull();
    const first = createActionWorker(composition, queue, 'p11-worker-a');
    const second = createActionWorker(composition, queue, 'p11-worker-b');
    const originalRun = service.run.bind(service);
    vi.spyOn(service, 'run').mockImplementation(async (actor, id) => {
      now = Date.parse((await executions.get(actor, id)).sentAt!);
      return originalRun(actor, id);
    });
    try {
      await Promise.all([first.runOnce(), second.runOnce()]);
      const execution = await executions.get(owner, s.execution.id);
      expect(sends, JSON.stringify({ state: execution.state, errorCode: execution.errorCode, preflightError })).toBe(1);
      expect(await ssh.restartCount()).toBe(1);
      const response = await fetch(`${apiUrl}/api/operations/action-executions/${s.execution.id}/verification`, {
        headers: { authorization: `Bearer ${signAccessToken(owner, f.secret)}` },
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect((await response.json() as any).verification.state).toBe('passed');
      await first.runOnce();
      expect(sends).toBe(1);
      expect((await f.rows("SELECT state FROM workflow_jobs WHERE idempotency_key=?", [`action.execute:${s.execution.id}`]))[0].state).toBe('completed');
    } finally { await first.shutdown(); await second.shutdown(); }
  });
  it('lost SSH receipt is unknown; formal reconciliation reads the original helper receipt without another restart', async () => {
    useSsh = true; await ssh.reset(); ssh.loseReceipt(true);
    const s = await seed();
    await f.rows("DELETE FROM workflow_jobs WHERE job_type NOT LIKE 'operations.action.%'");
    const worker = createActionWorker(composition, new MysqlWorkflowStore(() => f.pool as never), 'p11-lost-ack');
    try {
      await worker.runOnce();
      const execution = await executions.get(reviewer, s.execution.id);
      expect(execution.state, JSON.stringify({ errorCode: execution.errorCode, preflightError })).toBe('outcome_unknown');
      expect(await ssh.restartCount()).toBe(1);
      const response = await fetch(`${apiUrl}/api/operations/action-executions/${s.execution.id}/reconcile`, {
        method: 'POST', headers: { authorization: `Bearer ${signAccessToken(reviewer, f.secret)}`, 'content-type': 'application/json' }, body: '{}',
      });
      expect(response.status).toBe(200);
      expect((await response.json() as any).execution.state).toBe('succeeded');
      await worker.runOnce();
      expect(await ssh.restartCount()).toBe(1); expect(sends).toBe(1);
    } finally { await worker.shutdown(); }
  });
  it('complete immutable report chain, exact 120/60/300/10 windows, independent evidence and human closure/reopen', async () => {
    const s = await seed();
    mode = 'late-ready';
    const { first, final } = await observe(s);
    expect(first.before).toHaveLength(13);
    expect(final.readiness).toHaveLength(6);
    expect(final.observation).toHaveLength(30);
    expect(Date.parse(final.observedFrom!) - Date.parse(final.executionSentAt!)).toBe(60_000);
    expect(Date.parse(final.observedUntil!) - Date.parse(final.observedFrom!)).toBe(300_000);
    expect(final).toMatchObject({
      state: 'passed',
      missingSamples: 0,
      correlationOnly: true,
      planId: s.plan.id,
      planVersion: 1,
      resultVersion: 1,
    });
    expect(sends).toBe(1);
    expect(await reports.get(owner, s.execution.id, 1)).toEqual(first);
    expect((await executions.get(reviewer, s.execution.id)).state).toBe('succeeded');
    expect(
      (await f.rows('SELECT problem_status FROM investigations WHERE id=?', [s.inv.id]))[0]
        .problem_status,
    ).toBe('unconfirmed');
    const key = randomUUID(),
      command = closeCommand(s, final);
    const closed = await postClose(s, command, key);
    expect(closed.statusCode, closed.body).toBe(200);
    expect((await postClose(s, command, key)).json()).toEqual(closed.json());
    const store = new MysqlInvestigationStore(() => f.pool, f.authorization.forActor(owner));
    const reopened = await store.patch({ kind: 'user', id: 101 }, s.inv.id, {
      expectedVersion: closed.json().version,
      lifecycle: 'open',
    });
    expect(reopened.problemStatus).toBe('unconfirmed');
    expect((await postClose(s, { ...command, expectedVersion: reopened.version })).statusCode).toBe(
      400,
    );
    expect((await f.feedback.list(owner, s.inv.id)).items[0].staleVerification).toBe(true);
    expect(sends).toBe(1);
  });
  it.each([
    ['unimproved', 'failed'],
    ['deteriorated', 'failed'],
    ['missing', 'inconclusive'],
    ['before-missing', 'inconclusive'],
  ])('%s never resolves even though execution succeeded', async (scenario, expected) => {
    mode = scenario;
    const s = await seed();
    const { final } = await observe(s);
    expect(final.state).toBe(expected);
    expect(sends).toBe(1);
    // Non-ready reports have no observation window; use a syntactically valid historical window for rejection.
    const command = closeCommand(s, final);
    command.verification.from ??= new Date(now - 60_000).toISOString();
    command.verification.to ??= new Date(now).toISOString();
    expect((await postClose(s, command)).statusCode).toBe(400);
    expect(
      (await f.rows('SELECT problem_status FROM investigations WHERE id=?', [s.inv.id]))[0]
        .problem_status,
    ).toBe('unconfirmed');
  });
  it.each([
    { label: 'unchanged sampler', endpoint: '/health', state: 'passed', canClose: true },
    { label: 'changed sampler', endpoint: '/health/secondary', state: 'inconclusive', canClose: false },
    { label: 'old pending report without original identity', endpoint: '/health', state: 'inconclusive', canClose: false, legacy: 'pending' },
    { label: 'old pending report with retained baseline identity', endpoint: '/health', state: 'passed', canClose: true, legacy: 'pending', identifiedSamples: true },
    { label: 'old passed report without original identity', endpoint: '/health', state: 'passed', canClose: false, legacy: 'completed' },
    { label: 'old passed report with retained sample identity', endpoint: '/health', state: 'passed', canClose: true, legacy: 'completed', identifiedSamples: true },
  ])('#1122: $label preserves the binding required for closure', async ({ endpoint, state, canClose, legacy, identifiedSamples }) => {
    const originalEndpoint = '/health';
    const s = await seed();
    sampleEndpoint = identifiedSamples ? originalEndpoint : undefined;
    const verificationFor = (check: string) => new ActionVerificationService(
      reports,
      new ActionEvidenceAdapter(definition, {
        endpoint: check,
        history: async from => Array.from({ length: 13 }, (_, i) => health(Date.parse(from) + i * 10_000, true)),
        sample: async () => (await fetch(healthUrl)).json(),
      }),
      { now: () => now, until: async at => { now = Math.max(now, at); } },
    );
    const asLegacy = async (report: Awaited<ReturnType<typeof reports.get>>) => {
      const { contentHash: _hash, exactCheckEndpoint, ...legacyContent } = report;
      expect(exactCheckEndpoint).toBe(originalEndpoint);
      await f.rows('UPDATE action_verification_reports SET conclusion=?, content_hash=? WHERE id=? AND version=?', [
        JSON.stringify(legacyContent), operationsContentHash(legacyContent), report.id, report.version,
      ]);
      return reports.get(reviewer, s.execution.id);
    };
    const first = await verificationFor(originalEndpoint).prepare(reviewer, s.execution.id);
    expect(first.verifiedCheck).toEqual({ endpoint: originalEndpoint });
    if (legacy === 'pending') {
      await asLegacy(first);
      sampleEndpoint = undefined;
    }
    await executor.run(s.execution.id, 'p08-resume-check');
    now = Date.parse((await executions.get(reviewer, s.execution.id)).sentAt!);
    const completed = await verificationFor(endpoint).run(reviewer, s.execution.id);
    const final = legacy === 'completed' ? await asLegacy(completed) : completed;
    expect(final).toMatchObject({ state, verifiedCheck: { endpoint: originalEndpoint } });
    expect(await reports.get(reviewer, s.execution.id)).toMatchObject({
      state, version: final.version, contentHash: final.contentHash,
    });
    if (!canClose) {
      const command = closeCommand(s, final);
      const close = await postClose(s, {
        ...command,
        verification: {
          ...command.verification,
          from: final.observedFrom ?? final.readiness[0]?.at ?? first.registeredAt,
          to: final.observedUntil ?? final.readiness.at(-1)?.at ?? new Date(Date.parse(first.registeredAt) + 1000).toISOString(),
        },
      });
      expect(close.statusCode, close.body).toBe(400);
      expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [s.inv.id]))[0])
        .toMatchObject({ lifecycle: 'open', problem_status: 'unconfirmed' });
      expect((await f.feedback.list(owner, s.inv.id)).items).toHaveLength(0);
    } else {
      const close = await postClose(s, closeCommand(s, final));
      expect(close.statusCode, close.body).toBe(200);
      expect(close.json().verification.actionReport).toEqual({ id: final.id, version: final.version, hash: final.contentHash });
      expect((await f.feedback.list(owner, s.inv.id)).items).toHaveLength(1);
    }
  });

  it('rejects registration after dispatch and never fabricates historical observations', async () => {
    const s = await seed();
    await executor.run(s.execution.id, 'p08');
    await expect(service.prepare(reviewer, s.execution.id)).rejects.toThrow(
      'OPERATIONS_PRECONDITION_FAILED',
    );
    expect(sends).toBe(1);
  });
  it('GET has no effects; JWT and server-owned input boundary reject forged samples/verifier', async () => {
    const s = await seed(),
      url = `/api/operations/action-executions/${s.execution.id}/verification`;
    expect((await f.app.inject({ method: 'GET', url })).statusCode).toBe(401);
    const headers = { authorization: `Bearer ${f.tokens.owner}` };
    expect((await f.app.inject({ method: 'GET', url, headers })).statusCode).toBe(404);
    expect(
      (await f.app.inject({ method: 'POST', url, headers, payload: { samples: [], verifier: {} } }))
        .statusCode,
    ).toBe(422);
    expect((await f.app.inject({ method: 'POST', url, headers, payload: {} })).statusCode).toBe(
      201,
    );
    expect((await f.app.inject({ method: 'GET', url, headers })).json().verification.version).toBe(
      1,
    );
    expect(sends).toBe(0);
    const p = structuredClone(s.plan);
    (p.content.verifier as any).intervalSeconds = 5;
    const adapter = new ActionEvidenceAdapter(definition, {
      history: async () => [],
      sample: async () => null,
    });
    expect(() => adapter.assertPlan(p as ActionPlanVersion)).toThrow(
      'OPERATIONS_PRECONDITION_FAILED',
    );
  });
  it('rejects cross-investigation, incorrect report hash, old report version and new result references', async () => {
    const s = await seed();
    const { final } = await observe(s);
    now = Date.now();
    const other = await seed();
    now = Date.parse(final.observedUntil!) + 1;
    const command = closeCommand(s, final);
    expect((await postClose(other, { ...command, resultId: other.result.id })).statusCode).toBe(
      404,
    );
    expect(
      (
        await postClose(s, {
          ...command,
          verification: {
            ...command.verification,
            actionReport: { ...command.verification.actionReport, hash: '0'.repeat(64) },
          },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await postClose(s, {
          ...command,
          verification: {
            ...command.verification,
            actionReport: { ...command.verification.actionReport, version: 1 },
          },
        })
      ).statusCode,
    ).toBe(400);
    await f.results.put(owner, s.binding, randomUUID(), 1, {
      ...s.value,
      summary: 'Synthetic follow-up result',
    });
    const [state] = await f.rows('SELECT version FROM investigations WHERE id=?', [s.inv.id]);
    expect(
      (await postClose(s, { ...command, expectedVersion: Number(state.version) })).statusCode,
    ).toBe(409);
  });
  it('rechecks live authority after sampling, blocks revoked reads and makes no additional action sends', async () => {
    const s = await seed();
    await service.prepare(reviewer, s.execution.id);
    await executor.run(s.execution.id, 'p08');
    now = Date.parse((await executions.get(reviewer, s.execution.id)).sentAt!);
    onSample = async () => {
      await f.rows(
        "DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE rp.role_id=101 AND p.code='operations:actions:view'",
      );
    };
    await expect(service.run(reviewer, s.execution.id)).rejects.toThrow('OPERATIONS_NOT_FOUND');
    await expect(reports.get(reviewer, s.execution.id)).rejects.toThrow('OPERATIONS_NOT_FOUND');
    expect(sends).toBe(1);
    expect(
      (
        await f.rows(
          'SELECT MAX(version) AS v FROM action_verification_reports WHERE execution_id=?',
          [s.execution.id],
        )
      )[0].v,
    ).toBe(1);
  });
  it('allows human recovery feedback before closure, retains original report and once consumption', async () => {
    const s = await seed();
    const { final } = await observe(s),
      command = closeCommand(s, final);
    const { lifecycle: _l, problemStatus: _p, ...feedback } = command;
    const recovery = await f.feedback.add(owner, s.inv.id, randomUUID(), {
      ...feedback,
      kind: 'recovery',
    });
    expect(recovery.verification?.actionReport?.hash).toBe(final.contentHash);
    const closed = await postClose(s, { ...command, expectedVersion: recovery.version });
    expect(closed.statusCode, closed.body).toBe(200);
    expect(sends).toBe(1);
  });
  it('a passed action report cannot override a newer adverse observation window', async () => {
    const s = await seed();
    const { final } = await observe(s), command = closeCommand(s, final);
    const receipt = { scopeVersion: s.inv.scopeVersion, conclusion: 'not_improved', evidenceId: null,
      from: final.observedUntil, to: new Date(Date.parse(final.observedUntil!) + 1000).toISOString() };
    await f.rows("INSERT INTO investigation_workflow_receipts(id,investigation_id,actor_id,kind,idempotency_key,command_hash,accepted_version,payload) VALUES(?,?,101,'retest',?,?,99,?)",
      [randomUUID(), s.inv.id, Buffer.from(randomUUID()), 'a'.repeat(64), JSON.stringify(receipt)]);
    const rejected = await postClose(s, command);
    expect(rejected.statusCode).toBe(409);
    expect(await f.rows('SELECT * FROM investigation_feedback WHERE investigation_id=?', [s.inv.id])).toHaveLength(0);
    expect((await reports.get(reviewer, s.execution.id)).state).toBe('passed');
  });
  it('checks permission again after waiting and before the target read', async () => {
    const s = await seed();
    await service.prepare(reviewer, s.execution.id);
    await executor.run(s.execution.id, 'p08');
    now = Date.parse((await executions.get(reviewer, s.execution.id)).sentAt!);
    const adapter = new ActionEvidenceAdapter(definition, {
      history: async () => [],
      sample: async () => {
        probeCount++;
        return health(now);
      },
    });
    const revoked = new ActionVerificationService(reports, adapter, {
      now: () => now,
      until: async (at) => {
        now = at;
        await f.rows(
          "DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE rp.role_id=101 AND p.code='operations:actions:view'",
        );
      },
    });
    await expect(revoked.run(reviewer, s.execution.id)).rejects.toThrow('OPERATIONS_NOT_FOUND');
    expect(probeCount).toBe(0);
  });
  it('pre-registration baseline and verifier cannot be amended in a later report version', async () => {
    const s = await seed();
    const first = await service.prepare(reviewer, s.execution.id);
    const { contentHash: _hash, ...changed } = structuredClone(first);
    changed.version++;
    changed.before[0].sample!.httpStatus = 200;
    await expect(plans.transaction((c) => reports.append(c, changed))).rejects.toThrow(
      'OPERATIONS_PRECONDITION_FAILED',
    );
    changed.before = first.before;
    changed.definitionHash = '0'.repeat(64);
    await expect(plans.transaction((c) => reports.append(c, changed))).rejects.toThrow(
      'OPERATIONS_PRECONDITION_FAILED',
    );
    expect(await reports.get(owner, s.execution.id)).toEqual(first);
  });
  it('preserves approved definition bytes and fails closed on report/plan tampering or evidence expiry', async () => {
    const s = await seed();
    const { final } = await observe(s);
    await f.rows('UPDATE investigation_evidence SET expired_at=UTC_TIMESTAMP(3) WHERE id=?', [
      s.proof.id,
    ]);
    expect((await postClose(s, closeCommand(s, final))).statusCode).toBe(400);
    await f.rows(
      "UPDATE action_verification_reports SET conclusion=JSON_SET(conclusion,'$.missingSamples',1) WHERE id=? AND version=?",
      [final.id, final.version],
    );
    await expect(reports.get(owner, final.id)).rejects.toThrow('OPERATIONS_PRECONDITION_FAILED');
  });
  it('wrapper prepares before dispatch, cancellation is inconclusive and duplicate delivery never sends again', async () => {
    const s = await seed();
    const wrapped = verifiedActionWorkflowHandler(service, executor, 'p08', async () => reviewer);
    // Controlled clock follows actual sentAt when observation begins.
    const originalRun = service.run.bind(service);
    vi.spyOn(service, 'run').mockImplementation(async (actor, id) => {
      now = Date.parse((await executions.get(actor, id)).sentAt!);
      return originalRun(actor, id);
    });
    await wrapped({
      type: 'operations.action.execute',
      payload: { executionId: s.execution.id },
    } as any);
    expect((await reports.get(owner, s.execution.id)).state).toBe('passed');
    await wrapped({
      type: 'operations.action.execute',
      payload: { executionId: s.execution.id },
    } as any);
    expect(sends).toBe(1);
    const cancelled = await seed();
    await service.prepare(reviewer, cancelled.execution.id);
    await executions.cancel(reviewer, cancelled.execution.id);
    expect((await originalRun(reviewer, cancelled.execution.id)).state).toBe('inconclusive');
    expect(sends).toBe(1);
  });
  it('missed slots after recovery stay missing; unknown/cancelled executions are never replayed', async () => {
    const s = await seed();
    await service.prepare(reviewer, s.execution.id);
    await executor.run(s.execution.id, 'p08');
    now = Date.parse((await executions.get(reviewer, s.execution.id)).sentAt!) + 25_000;
    const report = await service.run(reviewer, s.execution.id);
    expect(report.state).toBe('inconclusive');
    expect(report.readiness.slice(0, 2).every((s) => s.sample === null)).toBe(true);
    expect(await service.run(reviewer, s.execution.id)).toEqual(report);
    expect(sends).toBe(1);
    const unknown = await seed();
    await service.prepare(reviewer, unknown.execution.id);
    await f.rows("UPDATE action_executions SET state='outcome_unknown' WHERE id=?", [
      unknown.execution.id,
    ]);
    expect((await service.run(reviewer, unknown.execution.id)).state).toBe('inconclusive');
    expect(sends).toBe(1);
    const handler = verificationWorkflowHandler(service, async () => reviewer);
    await expect(
      handler({
        type: 'investigation.execute',
        payload: { executionId: unknown.execution.id },
      } as any),
    ).rejects.toThrow('OPERATIONS_INPUT_INVALID');
  });
  it('action report only covers faults matching the approved target/evidence; mismatched fault blocks close while preserving partial recovery record', async () => {
    const s = await seed();
    const { final } = await observe(s);
    // Add an unrelated failed service fault (nginx.service) to the same result version.
    const otherFail = await f.evidence.put(owner, s.binding, randomUUID(), {
      source: `tool:${randomUUID()}`,
      toolName: 'check_service',
      summary: 'nginx.service 故障',
      resources: [{ type: 'server', id: 101 }],
      observedFrom: final.observedFrom,
      observedTo: final.observedUntil,
      collectedAt: final.observedUntil!,
      raw: {
        serverId: 101,
        operation: 'restart nginx.service',
        target: 'nginx.service',
        outcome: 'failed',
        error: 'nginx unit inactive',
      },
    });
    await f.rows(
      `UPDATE investigation_results SET result_json = JSON_SET(result_json, '$.facts', CAST(? AS JSON)) WHERE id = ?`,
      [JSON.stringify([
        { statement: 'demo service unhealthy', evidenceIds: [s.proof.id] },
        { statement: 'nginx.service failed', evidenceIds: [otherFail.id] },
      ]), s.result.id],
    );
    const command = closeCommand(s, final);
    // Partial recovery recording with the passed action report is allowed and retained.
    const { lifecycle: _l, problemStatus: _p, ...recPayload } = command;
    const rec = await postClose(s, { ...recPayload, kind: 'recovery' });
    expect(rec.statusCode, rec.body).toBe(200);
    // Closing with ONLY the action report (for slide-action-demo.service) must reject because nginx.service is uncovered.
    const rejected = await postClose(s, { ...command, expectedVersion: rec.json().version });
    expect(rejected.statusCode).toBe(400);
    expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [s.inv.id]))[0])
      .toMatchObject({ lifecycle: 'open', problem_status: 'unconfirmed' });
    // Supplying matching operational recovery proof for nginx.service alongside the action report closes cleanly.
    const okProof = await f.evidence.put(owner, s.binding, randomUUID(), {
      source: `tool:${randomUUID()}`,
      toolName: 'check_service',
      summary: 'nginx.service 恢复正常',
      resources: [{ type: 'server', id: 101 }],
      observedFrom: final.observedFrom,
      observedTo: final.observedUntil,
      collectedAt: final.observedUntil!,
      raw: {
        serverId: 101,
        operation: 'restart nginx.service',
        target: 'nginx.service',
        outcome: 'succeeded',
      },
    });
    const closed = await postClose(s, {
      ...command,
      expectedVersion: rec.json().version,
      verification: { ...command.verification, evidenceIds: [okProof.id] },
    });
    expect(closed.statusCode, closed.body).toBe(200);
    expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [s.inv.id]))[0])
      .toMatchObject({ lifecycle: 'closed', problem_status: 'resolved' });
  });
  it('#1122: a post-reopen action report cannot reuse a separate pre-reopen retest', async () => {
    const s = await seed();
    const captureNginx = (outcome: 'failed' | 'succeeded', from: string, to: string, collectedAt = to) =>
      f.evidence.put(owner, s.binding, randomUUID(), {
        source: `tool:${randomUUID()}`,
        toolName: 'check_service',
        summary: outcome === 'failed' ? 'nginx.service 故障' : 'nginx.service 复测通过',
        resources: [{ type: 'server', id: 101 }],
        observedFrom: from,
        observedTo: to,
        collectedAt,
        raw: { serverId: 101, operation: 'restart nginx.service', target: 'nginx.service', outcome },
      });
    const nginxFailure = await captureNginx('failed', new Date(now - 40_000).toISOString(), new Date(now - 30_000).toISOString());
    const oldRetestFrom = new Date(now - 5000).toISOString();
    const oldRetestTo = new Date(now - 1000).toISOString();
    const oldRetest = await captureNginx('succeeded', oldRetestFrom, oldRetestTo);
    await f.rows(
      `UPDATE investigation_results SET result_json = JSON_SET(result_json, '$.facts', CAST(? AS JSON)) WHERE id = ?`,
      [JSON.stringify([
        { statement: 'demo service unhealthy', evidenceIds: [s.proof.id] },
        { statement: 'nginx.service failed', evidenceIds: [nginxFailure.id] },
      ]), s.result.id],
    );
    const [initial] = await f.rows('SELECT version FROM investigations WHERE id=?', [s.inv.id]);
    const closed = await postClose(s, {
      resultId: s.result.id, resultVersion: s.result.version, expectedVersion: Number(initial.version),
      kind: 'close', lifecycle: 'closed', problemStatus: 'unconfirmed', note: '保留历史复测，未确认全部故障恢复',
    });
    expect(closed.statusCode, closed.body).toBe(200);
    const store = new MysqlInvestigationStore(() => f.pool, f.authorization.forActor(owner));
    const reopened = await store.patch({ kind: 'user', id: 101 }, s.inv.id, {
      expectedVersion: closed.json().version, lifecycle: 'open',
    });
    const [boundary] = await f.rows(
      'SELECT occurred_at FROM investigation_stream_events WHERE investigation_id=? AND source_key=?',
      [s.inv.id, Buffer.from(`reopen:${reopened.version}`)],
    );
    const reopenedAt = new Date(boundary.occurred_at).getTime();
    expect(Date.parse(oldRetestTo)).toBeLessThan(reopenedAt);

    const { final } = await observe(s);
    expect(final.state).toBe('passed');
    expect(final.investigationVersion).toBe(reopened.version);
    const command = closeCommand(s, final);
    expect(Date.parse(command.verification.from)).toBeGreaterThanOrEqual(reopenedAt);

    const stale = await postClose(s, {
      ...command, verification: { ...command.verification, evidenceIds: [oldRetest.id] },
    });
    expect(stale.statusCode, stale.body).toBe(409);
    expect(stale.json().error).toBe('VERSION_CONFLICT');

    const rereadRetest = await captureNginx('succeeded', oldRetestFrom, oldRetestTo, command.verification.to);
    const reread = await postClose(s, {
      ...command, verification: { ...command.verification, evidenceIds: [rereadRetest.id] },
    });
    expect(reread.statusCode, reread.body).toBe(409);
    expect(reread.json().error).toBe('VERSION_CONFLICT');
    expect((await f.rows('SELECT version, lifecycle, problem_status FROM investigations WHERE id=?', [s.inv.id]))[0])
      .toMatchObject({ version: reopened.version, lifecycle: 'open', problem_status: 'unconfirmed' });

    const newRetest = await captureNginx('succeeded', command.verification.from, command.verification.to);
    const resolved = await postClose(s, {
      ...command, verification: { ...command.verification, evidenceIds: [newRetest.id] },
    });
    expect(resolved.statusCode, resolved.body).toBe(200);
    expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [s.inv.id]))[0])
      .toMatchObject({ lifecycle: 'closed', problem_status: 'resolved' });
  });
  it('R10-1: passed health report on same server/unit never closes failing ENOENT archive export; resolving export closes cleanly', async () => {
    const exportDir = mkdtempSync(join(tmpdir(), 'slide-r10-export-'));
    const exportFile = join(exportDir, 'archive-bundle.tar.gz');
    let restarted = false;
    const serviceHttp = createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(restarted ? 200 : 503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: restarted ? 'ok' : 'unhealthy', httpStatus: restarted ? 200 : 503 }));
        return;
      }
      if (req.url === '/archive/export') {
        try {
          const data = readFileSync(exportFile, 'utf8');
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, status: 'completed', httpStatus: 200, bytes: data.length }));
        } catch (err: any) {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, status: 'failed', httpStatus: 503, code: err?.code ?? 'ENOENT', error: String(err?.message ?? 'ENOENT') }));
        }
        return;
      }
      res.writeHead(404).end();
    });
    serviceHttp.listen(0, '127.0.0.1');
    await once(serviceHttp, 'listening');
    const baseUrl = `http://127.0.0.1:${(serviceHttp.address() as { port: number }).port}`;
    try {
      const s = await seed();
      const preHealthRes = await fetch(`${baseUrl}/health`);
      const preHealthBody = await preHealthRes.json() as Record<string, unknown>;
      const preExportRes = await fetch(`${baseUrl}/archive/export`);
      const preExportBody = await preExportRes.json() as Record<string, unknown>;
      expect(preHealthRes.status).toBe(503);
      expect(preExportRes.status).toBe(503);
      expect(preExportBody.code).toBe('ENOENT');

      // Record independent E-export failure on the SAME server (101) and SAME unit ('slide-action-demo.service').
      const eExport = await f.evidence.put(owner, s.binding, randomUUID(), {
        source: `tool:${randomUUID()}`,
        toolName: 'check_archive_export',
        summary: '归档导出失败 ENOENT HTTP 503',
        resources: [{ type: 'server', id: 101 }],
        observedFrom: new Date(now - 60_000).toISOString(),
        observedTo: new Date(now).toISOString(),
        collectedAt: new Date(now).toISOString(),
        raw: {
          serverId: 101,
          unit: 'slide-action-demo.service',
          target: 'slide-action-demo.service',
          endpoint: '/api/archive/export',
          operation: 'archive export',
          httpStatus: preExportRes.status,
          code: String(preExportBody.code),
          error: String(preExportBody.error),
          observedHealthStatus: preHealthBody.httpStatus,
        },
      });
      await f.rows(
        `UPDATE investigation_results SET result_json = JSON_SET(result_json, '$.facts', CAST(? AS JSON)) WHERE id = ?`,
        [JSON.stringify([
          { statement: '服务健康入口返回 503', evidenceIds: [s.proof.id] },
          { statement: '同一服务归档导出因缺少文件返回 503 ENOENT', evidenceIds: [eExport.id] },
        ]), s.result.id],
      );

      // Run approved action once (plan cites s.proof / E-health only) -> health recovers to 200, report passed.
      const { final } = await observe(s);
      restarted = true;
      expect(final.state).toBe('passed');
      expect(sends).toBe(1);
      expect((await fetch(`${baseUrl}/health`)).status).toBe(200);
      const midExportRes = await fetch(`${baseUrl}/archive/export`);
      expect(midExportRes.status).toBe(503);

      const command = closeCommand(s, final);
      const { lifecycle: _l, problemStatus: _p, ...recPayload } = command;
      // Save partial health recovery -> 200, stays open/unconfirmed.
      const rec = await postClose(s, { ...recPayload, kind: 'recovery', note: '仅保存服务健康核验' });
      expect(rec.statusCode, rec.body).toBe(200);
      const verAfterRec = rec.json().version;
      expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [s.inv.id]))[0])
        .toMatchObject({ lifecycle: 'open', problem_status: 'unconfirmed' });

      // Trying to close resolved with ONLY the health report must return 400 and name the uncovered eExport fault.
      const falseClose = await postClose(s, { ...command, expectedVersion: verAfterRec });
      expect(falseClose.statusCode).toBe(400);
      expect(falseClose.json().error).toBe('INVESTIGATION_INPUT_INVALID');
      expect(falseClose.json().detail).toContain(eExport.id);
      expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [s.inv.id]))[0])
        .toMatchObject({ lifecycle: 'open', problem_status: 'unconfirmed' });
      const fbHistory = await f.feedback.list(owner, s.inv.id);
      expect(fbHistory.items).toHaveLength(1);
      expect(fbHistory.items[0].command.kind).toBe('recovery');
      expect((await fetch(`${baseUrl}/archive/export`)).status).toBe(503);

      // Even if someone links eExport explicitly to the health actionReport, scope gate must reject it (400)!
      const cheatLink = await postClose(s, {
        ...command,
        expectedVersion: verAfterRec,
        verification: {
          ...command.verification,
          faultVerifications: [{ faultEvidenceIds: [eExport.id], proofEvidenceIds: [] }],
        },
      });
      expect(cheatLink.statusCode).toBe(400);

      // Positive control: restore missing export file -> independent /archive/export returns 200 -> record E-export-ok -> close 200!
      writeFileSync(exportFile, 'archive-ok', 'utf8');
      const okExportRes = await fetch(`${baseUrl}/archive/export`);
      const okExportBody = await okExportRes.json() as Record<string, unknown>;
      expect(okExportRes.status).toBe(200);
      expect(okExportBody.ok).toBe(true);

      const eExportOk = await f.evidence.put(owner, s.binding, randomUUID(), {
        source: `tool:${randomUUID()}`,
        toolName: 'check_archive_export',
        summary: '归档导出独立复测通过 HTTP 200',
        resources: [{ type: 'server', id: 101 }],
        observedFrom: final.observedFrom,
        observedTo: final.observedUntil,
        collectedAt: final.observedUntil!,
        raw: {
          serverId: 101,
          unit: 'slide-action-demo.service',
          target: 'slide-action-demo.service',
          endpoint: '/api/archive/export',
          operation: 'archive export',
          httpStatus: okExportRes.status,
          status: 'completed',
          ok: true,
        },
      });
      const resolvedClose = await postClose(s, {
        ...command,
        expectedVersion: verAfterRec,
        verification: { ...command.verification, evidenceIds: [eExportOk.id] },
      });
      expect(resolvedClose.statusCode, resolvedClose.body).toBe(200);
      expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [s.inv.id]))[0])
        .toMatchObject({ lifecycle: 'closed', problem_status: 'resolved' });
    } finally {
      serviceHttp.closeAllConnections();
      await new Promise<void>(done => serviceHttp.close(() => done()));
      rmSync(exportDir, { recursive: true, force: true });
    }
  }, 30_000);
  const seedControlledHealthCase = async (options: {
    serverId: number;
    target?: string;
    verifierEndpoint?: string | null;
    faultEndpoint?: string;
    faultRaw?: unknown;
    faultSummary?: string;
    extraFaults?: Array<{ summary: string; toolName?: string; endpoint?: string; raw: unknown; includeInPlan?: boolean }>;
  }) => {
    const prevEndpoint = sampleEndpoint;
    sampleEndpoint = options.verifierEndpoint === undefined ? '/health' : (options.verifierEndpoint ?? undefined);
    try {
      now = new Date().getTime();
      await f.rows('DELETE FROM action_dispatch_locks');
      const invResources = options.serverId === 101
        ? [{ type: 'server' as const, id: 101, role: 'primary' as const }]
        : [{ type: 'server' as const, id: 101, role: 'primary' as const }, { type: 'server' as const, id: options.serverId, role: 'related' as const }];
      const created2 = await f.bridge.create(owner, {
        idempotencyKey: randomUUID(),
        title: 'Controlled health action case',
        goal: 'Recover controlled service health endpoint',
        profileId: 'ops',
        profileVersion: 1,
        resources: invResources,
        context: { subject: { kind: 'resource', resource: { type: 'server', id: 101 } } },
      }, { message: 'Inspect readiness', idempotencyKey: randomUUID() });
      const inv2 = created2.investigation;
      const reqId2 = created2.acceptance!.requestId;
      await f.rows(
        "INSERT INTO investigation_members (investigation_id,user_id,role,granted_by) VALUES (?,103,'operator',101)",
        [inv2.id],
      );
      const [reqRow2] = await f.rows('SELECT message_id FROM investigation_requests WHERE id=?', [reqId2]);
      const { run: run2 } = await new AgentRunService(() => f.pool as never).claim(owner.userId, inv2.sessionId, reqRow2.message_id, `investigation:${reqId2}`);
      const bind2 = { investigationId: inv2.id, requestId: reqId2, runId: run2.id };
      const primaryFault = await f.evidence.put(owner, bind2, randomUUID(), {
        source: `tool:${randomUUID()}`,
        toolName: 'check_service_health',
        ...(options.faultEndpoint ? { endpoint: options.faultEndpoint } : {}),
        summary: options.faultSummary ?? '服务就绪检查返回 503',
        resources: [{ type: 'server', id: options.serverId }],
        observedFrom: new Date(now - 120_000).toISOString(),
        observedTo: new Date(now).toISOString(),
        collectedAt: new Date(now).toISOString(),
        raw: options.faultRaw ?? {
          serverId: options.serverId,
          endpoint: '/health',
          operation: 'service readiness',
          httpStatus: 503,
          status: 'failed',
          ...(options.target ? { target: options.target } : {}),
        },
      });
      const extraCaptured = [] as Array<{ id: string; contentHash: string; expiresAt: string; includeInPlan: boolean }>;
      for (const extra of options.extraFaults ?? []) {
        const cap = await f.evidence.put(owner, bind2, randomUUID(), {
          source: `tool:${randomUUID()}`,
          toolName: extra.toolName ?? 'check_service_health',
          ...(extra.endpoint ? { endpoint: extra.endpoint } : {}),
          summary: extra.summary,
          resources: [{ type: 'server', id: options.serverId }],
          observedFrom: new Date(now - 60_000).toISOString(),
          observedTo: new Date(now).toISOString(),
          collectedAt: new Date(now).toISOString(),
          raw: extra.raw,
        });
        extraCaptured.push({ id: cap.id, contentHash: cap.contentHash, expiresAt: cap.expiresAt, includeInPlan: Boolean(extra.includeInPlan) });
      }
      const baseValue = {
        schemaVersion: 2 as const,
        subject: { kind: 'resource' as const, resource: { type: 'server' as const, id: 101 } },
        summary: 'Synthetic source; no product model call',
        facts: [
          { statement: 'primary service fault observed', evidenceIds: [primaryFault.id] },
          ...extraCaptured.map((e, idx) => ({ statement: `independent fault #${idx + 2}`, evidenceIds: [e.id] })),
        ],
        hypotheses: [], claims: [],
        rootCauseVerification: { status: 'unverified' as const },
        unresolvedQuestions: [], recommendations: [],
        problemStatus: 'unconfirmed' as const,
        provenance: { modelVersion: 'not-called', promptVersion: 'synthetic', toolVersions: {}, runtimeRunId: run2.id, usageStatus: 'unavailable' as const },
        createdAt: new Date(now).toISOString(),
      };
      const res2 = await f.results.put(owner, bind2, randomUUID(), 0, baseValue);
      await f.rows("UPDATE agent_runs SET state='completed',finished_at=NOW() WHERE id=?", [run2.id]);
      await f.rows('UPDATE investigations SET active_request_id=NULL WHERE id=?', [inv2.id]);
      const postOp = async (actor: typeof owner, path: string, body: unknown, expected = 200) => {
        const resp = await fetch(apiUrl + path, {
          method: 'POST',
          headers: { authorization: `Bearer ${signAccessToken(actor, f.secret)}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        const val = await resp.json() as any;
        expect(resp.status, JSON.stringify(val)).toBe(expected);
        return val;
      };
      const proposal = {
        schemaVersion: 1,
        investigationId: inv2.id,
        resultVersion: res2.version,
        target: { type: 'server', id: 101 },
        tool: { name: 'restart_demo_service', version: '1', hash: definition.helperHash },
        parameters: { unit: 'slide-action-demo.service' },
        evidence: [
          { id: primaryFault.id, version: 1, hash: primaryFault.contentHash, validUntil: primaryFault.expiresAt },
          ...extraCaptured.filter(e => e.includeInPlan).map(e => ({ id: e.id, version: 1, hash: e.contentHash, validUntil: e.expiresAt })),
        ],
        relations: [], baselines: [],
        preconditions: [{ kind: 'target_config_hash', expected: definition.configHash }],
        risk: 'medium', impact: 'Controlled health recovery', policyVersion: '1',
        verifier: {
          id: definition.id, version: definition.version, definitionHash: operationsContentHash(definition),
          beforeSeconds: 120, readinessSeconds: 60, observationSeconds: 300, intervalSeconds: 10, maxExtraRestarts: 0, requireAllHealthy: true,
        },
        rollback: { capability: 'none', description: 'No rollback' },
      };
      const { plan } = await postOp(owner, '/api/operations/actions/plans', { content: proposal }, 201);
      const approval = await postOp(owner, `/api/operations/actions/plans/${plan.id}/submit`, { expectedVersion: plan.version }, 201);
      await postOp(reviewer, `/api/operations/actions/plans/${plan.id}/review`, {
        expectedVersion: plan.version, approvalId: approval.approvalId, action: 'approve',
      });
      const { execution } = await postOp(reviewer, `/api/operations/action-plans/${plan.id}/versions/${plan.version}/execute`, {
        approvalId: approval.approvalId, requestKey: randomUUID(),
      }, 202);
      const { final } = await observe({ inv: inv2, result: res2, proof: primaryFault, binding: bind2, value: baseValue, plan, execution } as any);
      expect(final.state).toBe('passed');
      expect(final.evidence).toEqual([]);
      return { inv: inv2, result: res2, binding: bind2, eHealth: primaryFault, extraIds: extraCaptured.map(e => e.id), final };
    } finally {
      sampleEndpoint = prevEndpoint;
    }
  };
  it('R10-2a: approved plan binding E-health without optional target closes cleanly via direct actionReport or explicit faultVerifications', async () => {
    // Case A: omitting optional target -> recovery (200) + direct close (200)
    const a = await seedControlledHealthCase({ serverId: 101 });
    const baseA = {
      resultId: a.result.id,
      resultVersion: a.result.version,
      expectedVersion: a.final.investigationVersion,
      note: '恢复确认',
    };
    const verA = {
      method: '行动效果报告验证就绪恢复',
      from: a.final.observedFrom!,
      to: a.final.observedUntil!,
      evidenceIds: [],
      actionReport: { id: a.final.id, version: a.final.version, hash: a.final.contentHash },
    };
    const recA = await postClose({ inv: a.inv } as any, { ...baseA, kind: 'recovery', verification: verA });
    expect(recA.statusCode, recA.body).toBe(200);
    expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [a.inv.id]))[0])
      .toMatchObject({ lifecycle: 'open', problem_status: 'unconfirmed' });
    const closeDirectA = await postClose({ inv: a.inv } as any, {
      ...baseA, expectedVersion: recA.json().version, kind: 'close', lifecycle: 'closed', problemStatus: 'resolved', verification: verA,
    });
    expect(closeDirectA.statusCode, closeDirectA.body).toBe(200);
    expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [a.inv.id]))[0])
      .toMatchObject({ lifecycle: 'closed', problem_status: 'resolved' });

    // Case B: omitting optional target + explicit faultVerifications ([eHealth] -> actionReport) -> 200 closed/resolved
    const b = await seedControlledHealthCase({ serverId: 101 });
    const closeLinkedB = await postClose({ inv: b.inv } as any, {
      resultId: b.result.id,
      resultVersion: b.result.version,
      expectedVersion: b.final.investigationVersion,
      note: '显式关联 E-health 与行动效果报告',
      kind: 'close',
      lifecycle: 'closed',
      problemStatus: 'resolved',
      verification: {
        method: '行动效果报告验证就绪恢复',
        from: b.final.observedFrom!,
        to: b.final.observedUntil!,
        evidenceIds: [],
        actionReport: { id: b.final.id, version: b.final.version, hash: b.final.contentHash },
        faultVerifications: [{ faultEvidenceIds: [b.eHealth.id], proofEvidenceIds: [], basis: '计划明确绑定 E-health' }],
      },
    });
    expect(closeLinkedB.statusCode, closeLinkedB.body).toBe(200);
    expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [b.inv.id]))[0])
      .toMatchObject({ lifecycle: 'closed', problem_status: 'resolved' });
  }, 30_000);
  it('R10-2b: explicit target control closes (200) while cross-server and diagnostic-context controls reject (400)', async () => {
    // Case C: explicit target control -> stays 200 closed/resolved
    const c = await seedControlledHealthCase({ serverId: 101, target: 'slide-action-demo.service' });
    const closeCtrlC = await postClose({ inv: c.inv } as any, {
      resultId: c.result.id,
      resultVersion: c.result.version,
      expectedVersion: c.final.investigationVersion,
      note: '带显式 target 对照',
      kind: 'close',
      lifecycle: 'closed',
      problemStatus: 'resolved',
      verification: {
        method: '行动效果报告验证就绪恢复',
        from: c.final.observedFrom!,
        to: c.final.observedUntil!,
        evidenceIds: [],
        actionReport: { id: c.final.id, version: c.final.version, hash: c.final.contentHash },
      },
    });
    expect(closeCtrlC.statusCode, closeCtrlC.body).toBe(200);

    // Case D: cross-server negative control (serverId 102 cannot be closed by server 101 report -> 400!)
    await f.rows("INSERT IGNORE INTO servers(id,host,label,os_type,credential_type,credential_encrypted,collection_enabled) VALUES(102,'synthetic-102.invalid','P08 server 102','Other','key','unused',0)");
    const d = await seedControlledHealthCase({ serverId: 102 });
    const closeWrongServer = await postClose({ inv: d.inv } as any, {
      resultId: d.result.id,
      resultVersion: d.result.version,
      expectedVersion: d.final.investigationVersion,
      note: '跨服务器负对照',
      kind: 'close',
      lifecycle: 'closed',
      problemStatus: 'resolved',
      verification: {
        method: 'server 101 报告尝试关闭 server 102 故障',
        from: d.final.observedFrom!,
        to: d.final.observedUntil!,
        evidenceIds: [],
        actionReport: { id: d.final.id, version: d.final.version, hash: d.final.contentHash },
      },
    });
    expect(closeWrongServer.statusCode).toBe(400);
    expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [d.inv.id]))[0])
      .toMatchObject({ lifecycle: 'open', problem_status: 'unconfirmed' });

    // Case E: diagnostic-context negative control: plan binds BOTH [eHealth, eExport] -> passed health report
    // still rejects closing eExport with 400 and names eExport.id in detail.
    const e = await seedControlledHealthCase({
      serverId: 101,
      extraFaults: [{
        summary: '同服务归档导出失败 ENOENT HTTP 503',
        toolName: 'check_archive_export',
        includeInPlan: true,
        raw: {
          serverId: 101,
          unit: 'slide-action-demo.service',
          endpoint: '/api/archive/export',
          operation: 'archive export',
          httpStatus: 503,
          code: 'ENOENT',
        },
      }],
    });
    const closeDiagCtx = await postClose({ inv: e.inv } as any, {
      resultId: e.result.id,
      resultVersion: e.result.version,
      expectedVersion: e.final.investigationVersion,
      note: '计划同时引用了作为诊断上下文的归档失败，健康报告仍不能关闭它',
      kind: 'close',
      lifecycle: 'closed',
      problemStatus: 'resolved',
      verification: {
        method: '尝试仅用健康行动报告关闭整案',
        from: e.final.observedFrom!,
        to: e.final.observedUntil!,
        evidenceIds: [],
        actionReport: { id: e.final.id, version: e.final.version, hash: e.final.contentHash },
      },
    });
    expect(closeDiagCtx.statusCode).toBe(400);
    expect(closeDiagCtx.json().error).toBe('INVESTIGATION_INPUT_INVALID');
    expect(closeDiagCtx.json().detail).toContain(e.extraIds[0]);
    expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [e.inv.id]))[0])
      .toMatchObject({ lifecycle: 'open', problem_status: 'unconfirmed' });
  }, 30_000);
  it('R11-1: API action report never closes still-failing worker health probe even when explicitly linked; restoring worker heartbeat closes cleanly', async () => {
    let apiReady = false;
    let workerHeartbeatAlive = false;
    const probeHttp = createServer((req, res) => {
      if (req.url === '/health/api') {
        res.writeHead(apiReady ? 200 : 503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: apiReady, status: apiReady ? 'ok' : 'unhealthy', httpStatus: apiReady ? 200 : 503 }));
        return;
      }
      if (req.url === '/health/worker') {
        res.writeHead(workerHeartbeatAlive ? 200 : 503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: workerHeartbeatAlive, status: workerHeartbeatAlive ? 'ok' : 'failed', httpStatus: workerHeartbeatAlive ? 200 : 503, heartbeatExpired: !workerHeartbeatAlive }));
        return;
      }
      res.writeHead(404).end();
    });
    probeHttp.listen(0, '127.0.0.1');
    await once(probeHttp, 'listening');
    const baseUrl = `http://127.0.0.1:${(probeHttp.address() as { port: number }).port}`;
    try {
      expect((await fetch(`${baseUrl}/health/api`)).status).toBe(503);
      expect((await fetch(`${baseUrl}/health/worker`)).status).toBe(503);

      // Plan binds ONLY E-api; E-worker is on the same server & same unit ('slide-action-demo.service').
      const r11 = await seedControlledHealthCase({
        serverId: 101,
        verifierEndpoint: '/health/api',
        faultSummary: 'API 就绪检查返回 503',
        faultRaw: {
          serverId: 101,
          unit: 'slide-action-demo.service',
          endpoint: '/health/api',
          operation: 'api readiness',
          httpStatus: 503,
          status: 'failed',
        },
        extraFaults: [{
          summary: 'Worker 心跳存活检查过期返回 503',
          toolName: 'check_worker_liveness',
          includeInPlan: false,
          raw: {
            serverId: 101,
            unit: 'slide-action-demo.service',
            endpoint: '/health/worker',
            operation: 'worker liveness',
            httpStatus: 503,
            status: 'failed',
            heartbeatExpired: true,
          },
        }],
      });
      const eWorkerId = r11.extraIds[0];
      apiReady = true;
      expect((await fetch(`${baseUrl}/health/api`)).status).toBe(200);
      expect((await fetch(`${baseUrl}/health/worker`)).status).toBe(503);

      // Save API partial recovery -> 200, open/unconfirmed
      const baseVer = {
        method: 'API 就绪行动效果报告验证',
        from: r11.final.observedFrom!,
        to: r11.final.observedUntil!,
        evidenceIds: [],
        actionReport: { id: r11.final.id, version: r11.final.version, hash: r11.final.contentHash },
      };
      const apiRec = await postClose({ inv: r11.inv } as any, {
        resultId: r11.result.id,
        resultVersion: r11.result.version,
        expectedVersion: r11.final.investigationVersion,
        kind: 'recovery',
        note: '保存 API 就绪恢复核验',
        verification: baseVer,
      });
      expect(apiRec.statusCode, apiRec.body).toBe(200);
      const verAfterApiRec = apiRec.json().version;

      // Direct close with ONLY the API report -> 400 naming eWorkerId, open/unconfirmed
      const directReject = await postClose({ inv: r11.inv } as any, {
        resultId: r11.result.id,
        resultVersion: r11.result.version,
        expectedVersion: verAfterApiRec,
        kind: 'close',
        lifecycle: 'closed',
        problemStatus: 'resolved',
        note: '仅凭 API 报告尝试关单',
        verification: baseVer,
      });
      expect(directReject.statusCode).toBe(400);
      expect(directReject.json().error).toBe('INVESTIGATION_INPUT_INVALID');
      expect(directReject.json().detail).toContain(eWorkerId);

      // Explicit faultVerifications linking E-worker to the SAME API report must ALSO reject with 400!
      const explicitReject = await postClose({ inv: r11.inv } as any, {
        resultId: r11.result.id,
        resultVersion: r11.result.version,
        expectedVersion: verAfterApiRec,
        kind: 'close',
        lifecycle: 'closed',
        problemStatus: 'resolved',
        note: '显式把 API 报告关联到未恢复的 worker 故障',
        verification: {
          ...baseVer,
          faultVerifications: [{
            faultEvidenceIds: [eWorkerId],
            proofEvidenceIds: [],
            basis: '强行用同服务 API 报告替代 worker 检查',
          }],
        },
      });
      expect(explicitReject.statusCode).toBe(400);
      expect(explicitReject.json().error).toBe('INVESTIGATION_INPUT_INVALID');
      expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [r11.inv.id]))[0])
        .toMatchObject({ lifecycle: 'open', problem_status: 'unconfirmed' });
      expect((await fetch(`${baseUrl}/health/worker`)).status).toBe(503);
      const retainedHistory = await f.feedback.list(owner, r11.inv.id);
      expect(retainedHistory.items).toHaveLength(1);
      expect(retainedHistory.items[0].command.kind).toBe('recovery');

      // Diagnostic-context negative control: even if plan lists BOTH [E-api, E-worker], report never covers E-worker (400)
      const ctxCtrl = await seedControlledHealthCase({
        serverId: 101,
        verifierEndpoint: '/health/api',
        faultRaw: { serverId: 101, unit: 'slide-action-demo.service', endpoint: '/health/api', operation: 'api readiness', httpStatus: 503, status: 'failed' },
        extraFaults: [{
          summary: '诊断上下文中的 worker 存活失败',
          toolName: 'check_worker_liveness',
          includeInPlan: true,
          raw: { serverId: 101, unit: 'slide-action-demo.service', endpoint: '/health/worker', operation: 'worker liveness', httpStatus: 503, status: 'failed' },
        }],
      });
      const ctxReject = await postClose({ inv: ctxCtrl.inv } as any, {
        resultId: ctxCtrl.result.id,
        resultVersion: ctxCtrl.result.version,
        expectedVersion: ctxCtrl.final.investigationVersion,
        kind: 'close',
        lifecycle: 'closed',
        problemStatus: 'resolved',
        note: '计划含双故障诊断上下文时尝试关单',
        verification: {
          method: 'API 报告',
          from: ctxCtrl.final.observedFrom!,
          to: ctxCtrl.final.observedUntil!,
          evidenceIds: [],
          actionReport: { id: ctxCtrl.final.id, version: ctxCtrl.final.version, hash: ctxCtrl.final.contentHash },
        },
      });
      expect(ctxReject.statusCode).toBe(400);

      // Positive control: restore worker heartbeat -> independent /health/worker returns 200 -> record eWorkerOk -> close 200!
      workerHeartbeatAlive = true;
      const workerOkRes = await fetch(`${baseUrl}/health/worker`);
      const workerOkBody = await workerOkRes.json() as Record<string, unknown>;
      expect(workerOkRes.status).toBe(200);
      expect(workerOkBody.ok).toBe(true);

      const eWorkerOk = await f.evidence.put(owner, r11.binding, randomUUID(), {
        source: `tool:${randomUUID()}`,
        toolName: 'check_worker_liveness',
        summary: 'Worker 心跳恢复正常 HTTP 200',
        resources: [{ type: 'server', id: 101 }],
        observedFrom: r11.final.observedFrom,
        observedTo: r11.final.observedUntil,
        collectedAt: r11.final.observedUntil!,
        raw: {
          serverId: 101,
          unit: 'slide-action-demo.service',
          endpoint: '/health/worker',
          operation: 'worker liveness',
          httpStatus: workerOkRes.status,
          status: 'ok',
          ok: true,
        },
      });
      const closedBoth = await postClose({ inv: r11.inv } as any, {
        resultId: r11.result.id,
        resultVersion: r11.result.version,
        expectedVersion: verAfterApiRec,
        kind: 'close',
        lifecycle: 'closed',
        problemStatus: 'resolved',
        note: 'API 行动报告与 worker 独立恢复证据合并关单',
        verification: { ...baseVer, evidenceIds: [eWorkerOk.id] },
      });
      expect(closedBoth.statusCode, closedBoth.body).toBe(200);
      expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [r11.inv.id]))[0])
        .toMatchObject({ lifecycle: 'closed', problem_status: 'resolved' });
    } finally {
      probeHttp.closeAllConnections();
      await new Promise<void>(done => probeHttp.close(() => done()));
    }
  }, 30_000);
  it('R12-1 & R11-2: legacy plaintext 503 only closes when trusted endpoint matches sampled endpoint; worker/unbound plaintext stays 400', async () => {
    // R12-1 P1: Legacy worker fault stored only as raw 'Error: 503 Service Unavailable' (from /health/worker or unknown),
    // sole plan binding under /health/api verifier -> MUST reject BOTH direct AND explicit close with 400!
    let apiAlive = false;
    let workerAlive = false;
    const srv = createServer((req, res) => {
      if (req.url === '/health/api') {
        res.writeHead(apiAlive ? 200 : 503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: apiAlive, httpStatus: apiAlive ? 200 : 503 }));
        return;
      }
      if (req.url === '/health/worker') {
        res.writeHead(workerAlive ? 200 : 503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: workerAlive, httpStatus: workerAlive ? 200 : 503 }));
        return;
      }
      res.writeHead(404).end();
    });
    srv.listen(0, '127.0.0.1');
    await once(srv, 'listening');
    const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
    try {
      expect((await fetch(`${url}/health/api`)).status).toBe(503);
      expect((await fetch(`${url}/health/worker`)).status).toBe(503);

      // Variant A: legacy plaintext with captured worker endpoint (/health/worker)
      // Variant B: legacy plaintext without any endpoint metadata at all
      for (const variantEndpoint of ['/health/worker', undefined]) {
        apiAlive = false;
        const workerTextCase = await seedControlledHealthCase({
          serverId: 101,
          verifierEndpoint: '/health/api',
          ...(variantEndpoint ? { faultEndpoint: variantEndpoint } : {}),
          faultSummary: '历史纯文本 503 回执',
          faultRaw: 'Error: 503 Service Unavailable',
        });
        apiAlive = true;
        expect((await fetch(`${url}/health/api`)).status).toBe(200);
        expect((await fetch(`${url}/health/worker`)).status).toBe(503);

        const ver = {
          method: 'API 行动效果报告验证',
          from: workerTextCase.final.observedFrom!,
          to: workerTextCase.final.observedUntil!,
          evidenceIds: [],
          actionReport: {
            id: workerTextCase.final.id,
            version: workerTextCase.final.version,
            hash: workerTextCase.final.contentHash,
          },
        };
        const directClose = await postClose({ inv: workerTextCase.inv } as any, {
          resultId: workerTextCase.result.id,
          resultVersion: workerTextCase.result.version,
          expectedVersion: workerTextCase.final.investigationVersion,
          kind: 'close',
          lifecycle: 'closed',
          problemStatus: 'resolved',
          note: '仅引用 API 报告尝试关单',
          verification: ver,
        });
        expect(directClose.statusCode).toBe(400);

        const explicitClose = await postClose({ inv: workerTextCase.inv } as any, {
          resultId: workerTextCase.result.id,
          resultVersion: workerTextCase.result.version,
          expectedVersion: workerTextCase.final.investigationVersion,
          kind: 'close',
          lifecycle: 'closed',
          problemStatus: 'resolved',
          note: '显式把 API 报告关联到旧版 worker 纯文本 503',
          verification: {
            ...ver,
            faultVerifications: [{
              faultEvidenceIds: [workerTextCase.eHealth.id],
              proofEvidenceIds: [],
              basis: '强行用 API 验证关闭',
            }],
          },
        });
        expect(explicitClose.statusCode).toBe(400);
        expect(explicitClose.json().detail).toContain(workerTextCase.eHealth.id);
        expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [workerTextCase.inv.id]))[0])
          .toMatchObject({ lifecycle: 'open', problem_status: 'unconfirmed' });
        expect((await f.feedback.list(owner, workerTextCase.inv.id)).items).toHaveLength(0);
        expect((await fetch(`${url}/health/worker`)).status).toBe(503);
      }
    } finally {
      srv.closeAllConnections();
      await new Promise<void>(done => srv.close(() => done()));
    }

    // R12-5 Positive Control: Legitimate same-endpoint plaintext 503 (/health/api -> /health/api)
    const leg = await seedControlledHealthCase({
      serverId: 101,
      verifierEndpoint: '/health/api',
      faultEndpoint: '/health/api',
      faultSummary: '服务检查返回 HTTP 503',
      faultRaw: 'Error: 503 Service Unavailable',
    });
    const baseVer = {
      method: '行动效果报告验证原入口 503 恢复至 200',
      from: leg.final.observedFrom!,
      to: leg.final.observedUntil!,
      evidenceIds: [],
      actionReport: { id: leg.final.id, version: leg.final.version, hash: leg.final.contentHash },
    };
    const rec = await postClose({ inv: leg.inv } as any, {
      resultId: leg.result.id,
      resultVersion: leg.result.version,
      expectedVersion: leg.final.investigationVersion,
      kind: 'recovery',
      note: '保存人工恢复核验',
      verification: baseVer,
    });
    expect(rec.statusCode, rec.body).toBe(200);
    const verAfterRec = rec.json().version;

    // Unlinked direct close still rejects (400) because raw plaintext lacks structured target identity
    const unlinkedReject = await postClose({ inv: leg.inv } as any, {
      resultId: leg.result.id,
      resultVersion: leg.result.version,
      expectedVersion: verAfterRec,
      kind: 'close',
      lifecycle: 'closed',
      problemStatus: 'resolved',
      note: '未显式关联纯文本 503 尝试直接关单',
      verification: baseVer,
    });
    expect(unlinkedReject.statusCode).toBe(400);

    // Explicit link of the sole plan-bound legacy fault ID with verified matching endpoint -> 200 closed/resolved
    const explicitClose = await postClose({ inv: leg.inv } as any, {
      resultId: leg.result.id,
      resultVersion: leg.result.version,
      expectedVersion: verAfterRec,
      kind: 'close',
      lifecycle: 'closed',
      problemStatus: 'resolved',
      note: '显式关联唯一绑定且已恢复的同入口纯文本 503',
      verification: {
        ...baseVer,
        faultVerifications: [{
          faultEvidenceIds: [leg.eHealth.id],
          proofEvidenceIds: [],
          basis: '同一受控入口 /health/api 经批准计划重启后由 503 恢复至 200',
        }],
      },
    });
    expect(explicitClose.statusCode, explicitClose.body).toBe(200);
    expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [leg.inv.id]))[0])
      .toMatchObject({ lifecycle: 'closed', problem_status: 'resolved' });
    const history = await f.feedback.list(owner, leg.inv.id);
    expect(history.items[0].verification?.faultVerifications?.[0].faultEvidenceIds).toEqual([leg.eHealth.id]);

    // Negative control 1: same plaintext 'Error: 503 Service Unavailable' on a second unbound fault must stay 400
    const dup = await seedControlledHealthCase({
      serverId: 101,
      verifierEndpoint: '/health/api',
      faultEndpoint: '/health/api',
      faultSummary: '原故障一纯文本 503',
      faultRaw: 'Error: 503 Service Unavailable',
      extraFaults: [{
        summary: '原故障二相同纯文本 503',
        includeInPlan: false,
        raw: 'Error: 503 Service Unavailable',
      }],
    });
    const dupFaultId = dup.extraIds[0];
    const dupCloseOne = await postClose({ inv: dup.inv } as any, {
      resultId: dup.result.id,
      resultVersion: dup.result.version,
      expectedVersion: dup.final.investigationVersion,
      kind: 'close',
      lifecycle: 'closed',
      problemStatus: 'resolved',
      note: '只关联第一份纯文本 503 尝试关闭两项故障',
      verification: {
        method: '行动报告',
        from: dup.final.observedFrom!,
        to: dup.final.observedUntil!,
        evidenceIds: [],
        actionReport: { id: dup.final.id, version: dup.final.version, hash: dup.final.contentHash },
        faultVerifications: [{ faultEvidenceIds: [dup.eHealth.id], proofEvidenceIds: [], basis: '只绑定第一份' }],
      },
    });
    expect(dupCloseOne.statusCode).toBe(400);
    expect(dupCloseOne.json().detail).toContain(dupFaultId);

    const dupMergeCheat = await postClose({ inv: dup.inv } as any, {
      resultId: dup.result.id,
      resultVersion: dup.result.version,
      expectedVersion: dup.final.investigationVersion,
      kind: 'close',
      lifecycle: 'closed',
      problemStatus: 'resolved',
      note: '企图把未绑定的同文本第二故障并入行动报告',
      verification: {
        method: '行动报告',
        from: dup.final.observedFrom!,
        to: dup.final.observedUntil!,
        evidenceIds: [],
        actionReport: { id: dup.final.id, version: dup.final.version, hash: dup.final.contentHash },
        faultVerifications: [{ faultEvidenceIds: [dup.eHealth.id, dupFaultId], proofEvidenceIds: [], basis: '同一报错文本' }],
      },
    });
    expect(dupMergeCheat.statusCode).toBe(400);
    expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [dup.inv.id]))[0])
      .toMatchObject({ lifecycle: 'open', problem_status: 'unconfirmed' });

    // Negative control 2: plaintext attached as diagnostic context in plan alongside primary fault -> 400
    const ctxLeg = await seedControlledHealthCase({
      serverId: 101,
      verifierEndpoint: '/health/api',
      faultRaw: { serverId: 101, unit: 'slide-action-demo.service', endpoint: '/health/api', operation: 'api readiness', httpStatus: 503, status: 'failed' },
      extraFaults: [{
        summary: '计划仅作诊断上下文的纯文本 503',
        includeInPlan: true,
        raw: 'Error: 503 Service Unavailable',
      }],
    });
    const ctxLegId = ctxLeg.extraIds[0];
    const ctxLegReject = await postClose({ inv: ctxLeg.inv } as any, {
      resultId: ctxLeg.result.id,
      resultVersion: ctxLeg.result.version,
      expectedVersion: ctxLeg.final.investigationVersion,
      kind: 'close',
      lifecycle: 'closed',
      problemStatus: 'resolved',
      note: '企图用主入口行动报告关闭仅作诊断上下文的纯文本 503',
      verification: {
        method: '行动报告',
        from: ctxLeg.final.observedFrom!,
        to: ctxLeg.final.observedUntil!,
        evidenceIds: [],
        actionReport: { id: ctxLeg.final.id, version: ctxLeg.final.version, hash: ctxLeg.final.contentHash },
        faultVerifications: [{ faultEvidenceIds: [ctxLegId], proofEvidenceIds: [], basis: '同在计划证据列表' }],
      },
    });
    expect(ctxLegReject.statusCode).toBe(400);
    expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [ctxLeg.inv.id]))[0])
      .toMatchObject({ lifecycle: 'open', problem_status: 'unconfirmed' });
  }, 30_000);
  it('R12-2: diagnostic worker evidence in plan still accepts API actionReport + independent P-worker 200 closure (200)', async () => {
    // Group A: plan binds ONLY [E-api]; Group B: plan binds [E-api, E-worker] as diagnostic context.
    // Both verify /health/api; before worker recovery both reject naming ONLY E-worker (not E-api);
    // after worker returns 200, BOTH close cleanly with API actionReport + P-worker!
    const runGroup = async (includeWorkerInPlan: boolean, useUrlFields = false) => {
      const g = await seedControlledHealthCase({
        serverId: 101,
        verifierEndpoint: useUrlFields ? 'http://127.0.0.1:18087/health/api' : '/health/api',
        faultSummary: 'API 就绪检查返回 503',
        faultRaw: useUrlFields
          ? { serverId: 101, unit: 'slide-action-demo.service', url: 'http://127.0.0.1:18087/health/api', check: 'health check', httpStatus: 503, status: 'failed' }
          : { serverId: 101, unit: 'slide-action-demo.service', endpoint: '/health/api', operation: 'api readiness', httpStatus: 503, status: 'failed' },
        extraFaults: [{
          summary: 'Worker 存活检查返回 503',
          toolName: 'check_worker_liveness',
          includeInPlan: includeWorkerInPlan,
          raw: useUrlFields
            ? { serverId: 101, unit: 'slide-action-demo.service', url: 'http://127.0.0.1:18087/health/worker', check: 'health check', httpStatus: 503, status: 'failed' }
            : { serverId: 101, unit: 'slide-action-demo.service', endpoint: '/health/worker', operation: 'worker liveness', httpStatus: 503, status: 'failed' },
        }],
      });
      const eWorkerId = g.extraIds[0];
      const baseVer = {
        method: 'API 行动报告检查',
        from: g.final.observedFrom!,
        to: g.final.observedUntil!,
        evidenceIds: [],
        actionReport: { id: g.final.id, version: g.final.version, hash: g.final.contentHash },
      };

      // Worker still 503 -> ONLY E-worker should be reported missing (E-api must already be recognized!)
      const beforeWorkerFix = await postClose({ inv: g.inv } as any, {
        resultId: g.result.id,
        resultVersion: g.result.version,
        expectedVersion: g.final.investigationVersion,
        kind: 'close',
        lifecycle: 'closed',
        problemStatus: 'resolved',
        note: 'worker 尚未恢复时提交 API 报告',
        verification: baseVer,
      });
      expect(beforeWorkerFix.statusCode).toBe(400);
      expect(beforeWorkerFix.json().detail).toContain(eWorkerId);
      expect(beforeWorkerFix.json().detail).not.toContain(g.eHealth.id);
      expect((await f.feedback.list(owner, g.inv.id)).items).toHaveLength(0);

      // Worker recovers independently -> submit API actionReport + P-worker -> 200 closed/resolved
      const pWorker = await f.evidence.put(owner, g.binding, randomUUID(), {
        source: `tool:${randomUUID()}`,
        toolName: 'check_worker_liveness',
        summary: 'Worker 存活复测 HTTP 200',
        resources: [{ type: 'server', id: 101 }],
        observedFrom: g.final.observedFrom,
        observedTo: g.final.observedUntil,
        collectedAt: g.final.observedUntil!,
        raw: useUrlFields
          ? { serverId: 101, unit: 'slide-action-demo.service', url: 'http://127.0.0.1:18087/health/worker', check: 'health check', httpStatus: 200, status: 'ok', ok: true }
          : { serverId: 101, unit: 'slide-action-demo.service', endpoint: '/health/worker', operation: 'worker liveness', httpStatus: 200, status: 'ok', ok: true },
      });
      const afterWorkerFix = await postClose({ inv: g.inv } as any, {
        resultId: g.result.id,
        resultVersion: g.result.version,
        expectedVersion: g.final.investigationVersion,
        kind: 'close',
        lifecycle: 'closed',
        problemStatus: 'resolved',
        note: 'API 行动报告叠加 worker 独立 200 复测关单',
        verification: { ...baseVer, evidenceIds: [pWorker.id] },
      });
      expect(afterWorkerFix.statusCode, afterWorkerFix.body).toBe(200);
      expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [g.inv.id]))[0])
        .toMatchObject({ lifecycle: 'closed', problem_status: 'resolved' });
      const saved = await f.feedback.list(owner, g.inv.id);
      expect(saved.items[0].verification?.actionReport?.id).toBe(g.final.id);
      expect(saved.items[0].verification?.evidenceIds).toEqual([pWorker.id]);
    };

    await runGroup(false); // Group A
    await runGroup(true);  // Group B (R12-2)
    await runGroup(true, true); // Red-team url/check identity check
  }, 30_000);
  it('R13-1: API action report never closes still-failing worker (legacy plaintext with /health/api summary or structured worker op without URL)', async () => {
    let apiAlive = false;
    let workerAlive = false;
    const srv = createServer((req, res) => {
      if (req.url === '/health/api') {
        res.writeHead(apiAlive ? 200 : 503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: apiAlive, httpStatus: apiAlive ? 200 : 503 }));
        return;
      }
      if (req.url === '/health/worker') {
        res.writeHead(workerAlive ? 200 : 503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: workerAlive, httpStatus: workerAlive ? 200 : 503 }));
        return;
      }
      res.writeHead(404).end();
    });
    srv.listen(0, '127.0.0.1');
    await once(srv, 'listening');
    const baseUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
    try {
      expect((await fetch(`${baseUrl}/health/api`)).status).toBe(503);
      expect((await fetch(`${baseUrl}/health/worker`)).status).toBe(503);

      // Group A: sole bound legacy plaintext 'Error: 503 Service Unavailable' whose summary mentions '/health/api' as diagnostic control
      apiAlive = false;
      const groupA = await seedControlledHealthCase({
        serverId: 101,
        verifierEndpoint: '/health/api',
        faultSummary: 'worker 心跳过期，另查 /health/api 作为对照',
        faultRaw: 'Error: 503 Service Unavailable',
      });
      apiAlive = true;
      expect((await fetch(`${baseUrl}/health/api`)).status).toBe(200);
      expect((await fetch(`${baseUrl}/health/worker`)).status).toBe(503);

      // Group B: sole bound structured worker liveness failure on same unit without URL/endpoint metadata
      apiAlive = false;
      const groupB = await seedControlledHealthCase({
        serverId: 101,
        verifierEndpoint: '/health/api',
        faultSummary: 'worker 存活检查 503（未记录 URL）',
        faultRaw: {
          serverId: 101,
          unit: 'slide-action-demo.service',
          operation: 'worker liveness',
          httpStatus: 503,
          status: 'failed',
        },
      });
      apiAlive = true;
      expect((await fetch(`${baseUrl}/health/api`)).status).toBe(200);
      expect((await fetch(`${baseUrl}/health/worker`)).status).toBe(503);

      for (const g of [groupA, groupB]) {
        const ver = {
          method: 'API 行动效果报告检查（31x API 200）',
          from: g.final.observedFrom!,
          to: g.final.observedUntil!,
          evidenceIds: [],
          actionReport: {
            id: g.final.id,
            version: g.final.version,
            hash: g.final.contentHash,
          },
        };
        const explicitReject = await postClose({ inv: g.inv } as any, {
          resultId: g.result.id,
          resultVersion: g.result.version,
          expectedVersion: g.final.investigationVersion,
          kind: 'close',
          lifecycle: 'closed',
          problemStatus: 'resolved',
          note: '显式把 API 行动报告关联到仍失败的 worker 证据',
          verification: {
            ...ver,
            faultVerifications: [{
              faultEvidenceIds: [g.eHealth.id],
              proofEvidenceIds: [],
              basis: '同服务单元 API 报告覆盖',
            }],
          },
        });
        expect(explicitReject.statusCode).toBe(400);
        expect(explicitReject.json().error).toBe('INVESTIGATION_INPUT_INVALID');
        expect(explicitReject.json().detail).toContain(g.eHealth.id);

        const directReject = await postClose({ inv: g.inv } as any, {
          resultId: g.result.id,
          resultVersion: g.result.version,
          expectedVersion: g.final.investigationVersion,
          kind: 'close',
          lifecycle: 'closed',
          problemStatus: 'resolved',
          note: '直接引用 API 行动报告关闭 worker 故障',
          verification: ver,
        });
        expect(directReject.statusCode).toBe(400);
        expect(directReject.json().detail).toContain(g.eHealth.id);
        expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [g.inv.id]))[0])
          .toMatchObject({ lifecycle: 'open', problem_status: 'unconfirmed' });
        expect((await f.feedback.list(owner, g.inv.id)).items).toHaveLength(0);
        expect((await fetch(`${baseUrl}/health/worker`)).status).toBe(503);
      }
    } finally {
      srv.closeAllConnections();
      await new Promise<void>(done => srv.close(() => done()));
    }
  }, 30_000);
  it('R13-2: production HttpActionHealthSource keeps collector /action-health separate from verified check identity', async () => {
    let apiAlive = false;
    let currentExecInvocation = '1'.repeat(32);
    let collectorCalls = 0;
    let collectorSampleIncludeEndpoint = true;
    const collectorRequests: string[] = [];

    const serviceHttp = createServer((req, res) => {
      if (req.url === '/health/api') {
        res.writeHead(apiAlive ? 200 : 503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: apiAlive, httpStatus: apiAlive ? 200 : 503 }));
        return;
      }
      res.writeHead(404).end();
    });
    const collectorHttp = createServer(async (req, res) => {
      collectorCalls++;
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      collectorRequests.push(reqUrl.pathname + reqUrl.search);
      if (reqUrl.pathname !== '/action-health') {
        res.writeHead(404).end();
        return;
      }
      const modeParam = reqUrl.searchParams.get('mode');
      if (modeParam === 'history') {
        const fromMs = Date.parse(reqUrl.searchParams.get('from') ?? '');
        const items = Array.from({ length: 13 }, (_, idx) => ({
          at: new Date(fromMs + idx * 10_000).toISOString(),
          serverId: 101,
          configHash: definition.configHash,
          helperHash: definition.helperHash,
          unitHash: definition.unitHash,
          hostFingerprint: definition.hostFingerprint,
          invocationId: '1'.repeat(32),
          active: true,
          running: true,
          mainPid: 123,
          httpStatus: 503,
          restarts: 0,
          ...(collectorSampleIncludeEndpoint ? { endpoint: '/health/api' } : {}),
        }));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(items));
        return;
      }
      if (modeParam === 'sample') {
        const probeRes = await fetch(`http://127.0.0.1:${(serviceHttp.address() as { port: number }).port}/health/api`);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          at: new Date(now).toISOString(),
          serverId: 101,
          configHash: definition.configHash,
          helperHash: definition.helperHash,
          unitHash: definition.unitHash,
          hostFingerprint: definition.hostFingerprint,
          invocationId: currentExecInvocation,
          active: true,
          running: true,
          mainPid: 123,
          httpStatus: probeRes.status,
          restarts: 0,
          ...(collectorSampleIncludeEndpoint ? { endpoint: '/health/api' } : {}),
        }));
        return;
      }
      res.writeHead(400).end();
    });
    serviceHttp.listen(0, '127.0.0.1');
    collectorHttp.listen(0, '127.0.0.1');
    await Promise.all([once(serviceHttp, 'listening'), once(collectorHttp, 'listening')]);
    const collectorUrl = `http://127.0.0.1:${(collectorHttp.address() as { port: number }).port}/action-health`;
    const collectorPathCallsBefore = () => collectorRequests.length;

    const runCollectorScenario = async (opts: {
      samplesWithEndpoint: boolean;
      sourceBoundCheck?: { endpoint: string };
      expectCloseStatus: 200 | 400;
      expectedVerifiedCheck?: { endpoint: string };
    }) => {
      now = new Date().getTime();
      apiAlive = false;
      currentExecInvocation = '1'.repeat(32);
      collectorSampleIncludeEndpoint = opts.samplesWithEndpoint;
      await f.rows('DELETE FROM action_dispatch_locks');

      const created = await f.bridge.create(owner, {
        idempotencyKey: randomUUID(),
        title: 'R13-2 standard collector protocol case',
        goal: 'Verify collector URL vs actual check identity',
        profileId: 'ops',
        profileVersion: 1,
        resources: [{ type: 'server', id: 101, role: 'primary' }],
        context: { subject: { kind: 'resource', resource: { type: 'server', id: 101 } } },
      }, { message: 'Inspect API readiness', idempotencyKey: randomUUID() });
      const inv = created.investigation;
      const reqId = created.acceptance!.requestId;
      await f.rows("INSERT INTO investigation_members (investigation_id,user_id,role,granted_by) VALUES (?,103,'operator',101)", [inv.id]);
      const [reqRow] = await f.rows('SELECT message_id FROM investigation_requests WHERE id=?', [reqId]);
      const { run } = await new AgentRunService(() => f.pool as never).claim(owner.userId, inv.sessionId, reqRow.message_id, `investigation:${reqId}`);
      const binding = { investigationId: inv.id, requestId: reqId, runId: run.id };
      const apiFault = await f.evidence.put(owner, binding, randomUUID(), {
        source: `tool:${randomUUID()}`,
        toolName: 'check_service_health',
        endpoint: '/health/api',
        summary: 'API 健康检查返回 503',
        resources: [{ type: 'server', id: 101 }],
        observedFrom: new Date(now - 120_000).toISOString(),
        observedTo: new Date(now).toISOString(),
        collectedAt: new Date(now).toISOString(),
        raw: {
          serverId: 101,
          unit: 'slide-action-demo.service',
          endpoint: '/health/api',
          operation: 'api readiness',
          httpStatus: 503,
          status: 'failed',
        },
      });
      const resRec = await f.results.put(owner, binding, randomUUID(), 0, {
        schemaVersion: 2,
        subject: { kind: 'resource', resource: { type: 'server', id: 101 } },
        summary: 'API 入口 503 故障',
        facts: [{ statement: '/health/api 返回 503', evidenceIds: [apiFault.id] }],
        hypotheses: [], claims: [], rootCauseVerification: { status: 'unverified' },
        unresolvedQuestions: [], recommendations: [], problemStatus: 'unconfirmed',
        provenance: { modelVersion: 'not-called', promptVersion: 'synthetic', toolVersions: {}, runtimeRunId: run.id, usageStatus: 'unavailable' },
        createdAt: new Date(now).toISOString(),
      });
      await f.rows("UPDATE agent_runs SET state='completed',finished_at=NOW() WHERE id=?", [run.id]);
      await f.rows('UPDATE investigations SET active_request_id=NULL WHERE id=?', [inv.id]);

      const postOp = async (actor: typeof owner, path: string, body: unknown, expected = 200) => {
        const resp = await fetch(apiUrl + path, {
          method: 'POST',
          headers: { authorization: `Bearer ${signAccessToken(actor, f.secret)}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        const val = await resp.json() as any;
        expect(resp.status, JSON.stringify(val)).toBe(expected);
        return val;
      };
      const { plan } = await postOp(owner, '/api/operations/actions/plans', {
        content: {
          schemaVersion: 1,
          investigationId: inv.id,
          resultVersion: resRec.version,
          target: { type: 'server', id: 101 },
          tool: { name: 'restart_demo_service', version: '1', hash: definition.helperHash },
          parameters: { unit: 'slide-action-demo.service' },
          evidence: [{ id: apiFault.id, version: 1, hash: apiFault.contentHash, validUntil: apiFault.expiresAt }],
          relations: [], baselines: [],
          preconditions: [{ kind: 'target_config_hash', expected: definition.configHash }],
          risk: 'medium', impact: 'Controlled health recovery', policyVersion: '1',
          verifier: {
            id: definition.id, version: definition.version, definitionHash: operationsContentHash(definition),
            beforeSeconds: 120, readinessSeconds: 60, observationSeconds: 300, intervalSeconds: 10, maxExtraRestarts: 0, requireAllHealthy: true,
          },
          rollback: { capability: 'none', description: 'No rollback' },
        },
      }, 201);
      const approval = await postOp(owner, `/api/operations/actions/plans/${plan.id}/submit`, { expectedVersion: plan.version }, 201);
      await postOp(reviewer, `/api/operations/actions/plans/${plan.id}/review`, {
        expectedVersion: plan.version, approvalId: approval.approvalId, action: 'approve',
      });
      const { execution } = await postOp(reviewer, `/api/operations/action-plans/${plan.id}/versions/${plan.version}/execute`, {
        approvalId: approval.approvalId, requestKey: randomUUID(),
      }, 202);

      const source = new HttpActionHealthSource(new URL(collectorUrl), opts.sourceBoundCheck);
      const adapter = new ActionEvidenceAdapter(definition, source);
      const localService = new ActionVerificationService(reports, adapter, {
        now: () => now,
        until: async (at) => { now = Math.max(now, at); },
      });

      const beforeCalls = collectorPathCallsBefore();
      await localService.prepare(reviewer, execution.id);
      await executor.run(execution.id, 'r13-2');
      currentExecInvocation = '2'.repeat(32);
      apiAlive = true;
      const execRow = await executions.get(reviewer, execution.id);
      now = Date.parse(execRow.sentAt!);
      await localService.run(reviewer, execution.id);

      // Read report back through the official HTTP endpoint
      const reportResp = await fetch(`${apiUrl}/api/operations/action-executions/${execution.id}/verification`, {
        headers: { authorization: `Bearer ${signAccessToken(reviewer, f.secret)}` },
      });
      expect(reportResp.status).toBe(200);
      const reportJson = (await reportResp.json() as any).verification;
      expect(reportJson.state).toBe('passed');
      expect(reportJson.missingSamples).toBe(0);
      expect(reportJson.verifiedCheck).toEqual(opts.expectedVerifiedCheck);
      expect(JSON.stringify(reportJson.verifiedCheck ?? {})).not.toContain('/action-health');
      expect(collectorPathCallsBefore() - beforeCalls).toBeGreaterThanOrEqual(32);

      const closeResp = await postClose({ inv } as any, {
        resultId: resRec.id,
        resultVersion: resRec.version,
        expectedVersion: reportJson.investigationVersion,
        kind: 'close',
        lifecycle: 'closed',
        problemStatus: 'resolved',
        note: '使用 /action-health 标准采集报告关单',
        verification: {
          method: '标准采集协议核验 /health/api 恢复 200',
          from: reportJson.observedFrom,
          to: reportJson.observedUntil,
          evidenceIds: [],
          actionReport: { id: reportJson.id, version: reportJson.version, hash: reportJson.contentHash },
        },
      });
      expect(closeResp.statusCode, closeResp.body).toBe(opts.expectCloseStatus);
      const [dbInv] = await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [inv.id]);
      const fb = await f.feedback.list(owner, inv.id);
      if (opts.expectCloseStatus === 200) {
        expect(dbInv).toMatchObject({ lifecycle: 'closed', problem_status: 'resolved' });
        expect(fb.items).toHaveLength(1);
      } else {
        expect(dbInv).toMatchObject({ lifecycle: 'open', problem_status: 'unconfirmed' });
        expect(fb.items).toHaveLength(0);
      }
      return { inv, resRec, reportJson };
    };

    try {
      // Group A: samples carry endpoint=/health/api -> passes with 0 missingSamples, closes 200
      await runCollectorScenario({
        samplesWithEndpoint: true,
        expectCloseStatus: 200,
        expectedVerifiedCheck: { endpoint: '/health/api' },
      });

      // Group B1: legacy samples omit endpoint, trusted collector binding carries /health/api -> closes 200
      await runCollectorScenario({
        samplesWithEndpoint: false,
        sourceBoundCheck: { endpoint: '/health/api' },
        expectCloseStatus: 200,
        expectedVerifiedCheck: { endpoint: '/health/api' },
      });

      // Group B2: legacy samples omit endpoint, NO trusted binding -> 0 missingSamples, verifiedCheck undefined (NEVER /action-health), close 400!
      const b2 = await runCollectorScenario({
        samplesWithEndpoint: false,
        expectCloseStatus: 400,
        expectedVerifiedCheck: undefined,
      });

      // Even if a separate later HttpActionHealthSource points to { endpoint: '/health/api' }, stored Group B2 report still cannot close (400)!
      const postConfigClose = await postClose({ inv: b2.inv } as any, {
        resultId: b2.resRec.id,
        resultVersion: b2.resRec.version,
        expectedVersion: b2.reportJson.investigationVersion,
        kind: 'close',
        lifecycle: 'closed',
        problemStatus: 'resolved',
        note: '后续修改当前采集配置也不得给旧 B2 报告补认身份',
        verification: {
          method: '尝试用后配采集身份关闭历史无身份报告',
          from: b2.reportJson.observedFrom,
          to: b2.reportJson.observedUntil,
          evidenceIds: [],
          actionReport: { id: b2.reportJson.id, version: b2.reportJson.version, hash: b2.reportJson.contentHash },
        },
      });
      expect(postConfigClose.statusCode).toBe(400);
      expect(collectorCalls).toBeGreaterThanOrEqual(96);
    } finally {
      collectorHttp.closeAllConnections();
      serviceHttp.closeAllConnections();
      await Promise.all([
        new Promise<void>(done => collectorHttp.close(() => done())),
        new Promise<void>(done => serviceHttp.close(() => done())),
      ]);
    }
  }, 30_000);
  it('R14-2 Group A: action report lacking check identity never closes worker fault omitting URL/operation', async () => {
    let apiAlive = false;
    let workerAlive = false;
    let currentExecInvocation = '1'.repeat(32);

    const targetHttp = createServer((req, res) => {
      if (req.url === '/health/api') {
        res.writeHead(apiAlive ? 200 : 503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: apiAlive, httpStatus: apiAlive ? 200 : 503 }));
        return;
      }
      if (req.url === '/health/worker') {
        res.writeHead(workerAlive ? 200 : 503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: workerAlive, httpStatus: workerAlive ? 200 : 503 }));
        return;
      }
      res.writeHead(404).end();
    });
    const collectorHttp = createServer(async (req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (reqUrl.pathname !== '/action-health') {
        res.writeHead(404).end();
        return;
      }
      const modeParam = reqUrl.searchParams.get('mode');
      if (modeParam === 'history') {
        const fromMs = Date.parse(reqUrl.searchParams.get('from') ?? '');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(Array.from({ length: 13 }, (_, idx) => ({
          at: new Date(fromMs + idx * 10_000).toISOString(),
          serverId: 101,
          configHash: definition.configHash,
          helperHash: definition.helperHash,
          unitHash: definition.unitHash,
          hostFingerprint: definition.hostFingerprint,
          invocationId: '1'.repeat(32),
          active: true,
          running: true,
          mainPid: 123,
          httpStatus: 503,
          restarts: 0,
        }))));
        return;
      }
      if (modeParam === 'sample') {
        const probeRes = await fetch(`http://127.0.0.1:${(targetHttp.address() as { port: number }).port}/health/api`);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          at: new Date(now).toISOString(),
          serverId: 101,
          configHash: definition.configHash,
          helperHash: definition.helperHash,
          unitHash: definition.unitHash,
          hostFingerprint: definition.hostFingerprint,
          invocationId: currentExecInvocation,
          active: true,
          running: true,
          mainPid: 123,
          httpStatus: probeRes.status,
          restarts: 0,
        }));
        return;
      }
      res.writeHead(400).end();
    });

    targetHttp.listen(0, '127.0.0.1');
    collectorHttp.listen(0, '127.0.0.1');
    await Promise.all([once(targetHttp, 'listening'), once(collectorHttp, 'listening')]);
    const targetBase = `http://127.0.0.1:${(targetHttp.address() as { port: number }).port}`;
    const collectorUrl = `http://127.0.0.1:${(collectorHttp.address() as { port: number }).port}/action-health`;

    try {
      expect((await fetch(`${targetBase}/health/api`)).status).toBe(503);
      expect((await fetch(`${targetBase}/health/worker`)).status).toBe(503);

      now = new Date().getTime();
      await f.rows('DELETE FROM action_dispatch_locks');
      const created = await f.bridge.create(owner, {
        idempotencyKey: randomUUID(),
        title: 'R14-2 Group A 无检查身份报告不误关 worker',
        goal: '验证旧样本与原失败均省略检查身份时不得仅凭报告关闭',
        profileId: 'ops',
        profileVersion: 1,
        resources: [{ type: 'server', id: 101, role: 'primary' }],
        context: { subject: { kind: 'resource', resource: { type: 'server', id: 101 } } },
      }, { message: 'Inspect worker failure without URL/op', idempotencyKey: randomUUID() });
      const inv = created.investigation;
      const reqId = created.acceptance!.requestId;
      await f.rows("INSERT INTO investigation_members (investigation_id,user_id,role,granted_by) VALUES (?,103,'operator',101)", [inv.id]);
      const [reqRow] = await f.rows('SELECT message_id FROM investigation_requests WHERE id=?', [reqId]);
      const { run } = await new AgentRunService(() => f.pool as never).claim(owner.userId, inv.sessionId, reqRow.message_id, `investigation:${reqId}`);
      const binding = { investigationId: inv.id, requestId: reqId, runId: run.id };
      const workerFault = await f.evidence.put(owner, binding, randomUUID(), {
        source: `tool:${randomUUID()}`,
        toolName: 'check_worker_health',
        summary: '服务实例 HTTP 503 检查失败',
        resources: [{ type: 'server', id: 101 }],
        observedFrom: new Date(now - 120_000).toISOString(),
        observedTo: new Date(now).toISOString(),
        collectedAt: new Date(now).toISOString(),
        raw: {
          serverId: 101,
          unit: 'slide-action-demo.service',
          httpStatus: 503,
          status: 'failed',
        },
      });
      const resRec = await f.results.put(owner, binding, randomUUID(), 0, {
        schemaVersion: 2,
        subject: { kind: 'resource', resource: { type: 'server', id: 101 } },
        summary: 'worker 返回 503，省略 URL 与操作名',
        facts: [{ statement: 'worker HTTP 503 失败', evidenceIds: [workerFault.id] }],
        hypotheses: [], claims: [], rootCauseVerification: { status: 'unverified' },
        unresolvedQuestions: [], recommendations: [], problemStatus: 'unconfirmed',
        provenance: { modelVersion: 'not-called', promptVersion: 'synthetic', toolVersions: {}, runtimeRunId: run.id, usageStatus: 'unavailable' },
        createdAt: new Date(now).toISOString(),
      });
      await f.rows("UPDATE agent_runs SET state='completed',finished_at=NOW() WHERE id=?", [run.id]);
      await f.rows('UPDATE investigations SET active_request_id=NULL WHERE id=?', [inv.id]);

      const postOp = async (actor: typeof owner, path: string, body: unknown, expected = 200) => {
        const resp = await fetch(apiUrl + path, {
          method: 'POST',
          headers: { authorization: `Bearer ${signAccessToken(actor, f.secret)}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        const val = await resp.json() as any;
        expect(resp.status, JSON.stringify(val)).toBe(expected);
        return val;
      };
      const { plan } = await postOp(owner, '/api/operations/actions/plans', {
        content: {
          schemaVersion: 1,
          investigationId: inv.id,
          resultVersion: resRec.version,
          target: { type: 'server', id: 101 },
          tool: { name: 'restart_demo_service', version: '1', hash: definition.helperHash },
          parameters: { unit: 'slide-action-demo.service' },
          evidence: [{ id: workerFault.id, version: 1, hash: workerFault.contentHash, validUntil: workerFault.expiresAt }],
          relations: [], baselines: [],
          preconditions: [{ kind: 'target_config_hash', expected: definition.configHash }],
          risk: 'medium', impact: 'Controlled recovery', policyVersion: '1',
          verifier: {
            id: definition.id, version: definition.version, definitionHash: operationsContentHash(definition),
            beforeSeconds: 120, readinessSeconds: 60, observationSeconds: 300, intervalSeconds: 10, maxExtraRestarts: 0, requireAllHealthy: true,
          },
          rollback: { capability: 'none', description: 'No rollback' },
        },
      }, 201);
      const approval = await postOp(owner, `/api/operations/actions/plans/${plan.id}/submit`, { expectedVersion: plan.version }, 201);
      await postOp(reviewer, `/api/operations/actions/plans/${plan.id}/review`, {
        expectedVersion: plan.version, approvalId: approval.approvalId, action: 'approve',
      });
      const { execution } = await postOp(reviewer, `/api/operations/action-plans/${plan.id}/versions/${plan.version}/execute`, {
        approvalId: approval.approvalId, requestKey: randomUUID(),
      }, 202);

      const source = new HttpActionHealthSource(new URL(collectorUrl));
      const adapter = new ActionEvidenceAdapter(definition, source);
      const localService = new ActionVerificationService(reports, adapter, {
        now: () => now,
        until: async (at) => { now = Math.max(now, at); },
      });
      await localService.prepare(reviewer, execution.id);
      await executor.run(execution.id, 'r14-2a');
      currentExecInvocation = '2'.repeat(32);
      apiAlive = true;
      now = Date.parse((await executions.get(reviewer, execution.id)).sentAt!);
      const finalReport = await localService.run(reviewer, execution.id);
      expect(finalReport.state).toBe('passed');
      expect(finalReport.verifiedCheck).toBeUndefined();
      expect((await fetch(`${targetBase}/health/worker`)).status).toBe(503);

      const baseVer = {
        method: '尝试仅凭无检查身份的 API 报告关单',
        from: finalReport.observedFrom!,
        to: finalReport.observedUntil!,
        evidenceIds: [],
        actionReport: { id: finalReport.id, version: finalReport.version, hash: finalReport.contentHash },
      };
      const directReject = await postClose({ inv } as any, {
        resultId: resRec.id,
        resultVersion: resRec.version,
        expectedVersion: finalReport.investigationVersion,
        kind: 'close',
        lifecycle: 'closed',
        problemStatus: 'resolved',
        note: '直接附无检查身份行动报告关单',
        verification: baseVer,
      });
      expect(directReject.statusCode).toBe(400);
      expect(directReject.json().detail).toContain(workerFault.id);

      const explicitReject = await postClose({ inv } as any, {
        resultId: resRec.id,
        resultVersion: resRec.version,
        expectedVersion: finalReport.investigationVersion,
        kind: 'close',
        lifecycle: 'closed',
        problemStatus: 'resolved',
        note: '显式把无检查身份报告关联到无 URL/操作名的 worker 原失败',
        verification: {
          ...baseVer,
          faultVerifications: [{
            faultEvidenceIds: [workerFault.id],
            proofEvidenceIds: [],
            basis: '同服务器同服务单元报告',
          }],
        },
      });
      expect(explicitReject.statusCode).toBe(400);
      expect(explicitReject.json().detail).toContain(workerFault.id);
      expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [inv.id]))[0])
        .toMatchObject({ lifecycle: 'open', problem_status: 'unconfirmed' });
      expect((await f.feedback.list(owner, inv.id)).items).toHaveLength(0);
      expect((await fetch(`${targetBase}/health/worker`)).status).toBe(503);
    } finally {
      collectorHttp.closeAllConnections();
      targetHttp.closeAllConnections();
      await Promise.all([
        new Promise<void>(done => collectorHttp.close(() => done())),
        new Promise<void>(done => targetHttp.close(() => done())),
      ]);
    }
  }, 30_000);
  it.each([
    { label: 'R14-2 Group B distinct ports', separatePorts: true },
    { label: '#1122 distinct trailing-slash paths', separatePorts: false },
  ])('$label: action confirmation must match the failed HTTP check', async ({ separatePorts }) => {
    let portAAlive = false;
    let portBAlive = false;
    let currentExecInvocation = '1'.repeat(32);
    const pathA = '/health/api';
    const pathB = separatePorts ? pathA : `${pathA}/`;
    const targetServer = (match: (path: string | undefined) => boolean | undefined) =>
      createServer((req, res) => {
        const healthy = match(req.url);
        if (healthy === undefined) {
          res.writeHead(404).end();
          return;
        }
        const httpStatus = healthy ? 200 : 503;
        res.writeHead(httpStatus, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: healthy, httpStatus }));
      });
    const serverA = targetServer(path =>
      path === pathA ? portAAlive : !separatePorts && path === pathB ? portBAlive : undefined);
    const serverB = separatePorts ? targetServer(path => path === pathB ? portBAlive : undefined) : serverA;
    const targets = [...new Set([serverA, serverB])];
    await Promise.all(targets.map(server => new Promise<void>(done => server.listen(0, '127.0.0.1', done))));
    const portA = (serverA.address() as { port: number }).port;
    const portB = (serverB.address() as { port: number }).port;
    const urlA = `http://127.0.0.1:${portA}${pathA}`;
    const urlB = `http://127.0.0.1:${portB}${pathB}`;
    expect(portA !== portB).toBe(separatePorts);
    expect(urlA).not.toBe(urlB);

    const collectorHttp = createServer(async (req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (reqUrl.pathname !== '/action-health') {
        res.writeHead(404).end();
        return;
      }
      const modeParam = reqUrl.searchParams.get('mode');
      if (modeParam === 'history') {
        const fromMs = Date.parse(reqUrl.searchParams.get('from') ?? '');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(Array.from({ length: 13 }, (_, idx) => ({
          at: new Date(fromMs + idx * 10_000).toISOString(),
          serverId: 101,
          configHash: definition.configHash,
          helperHash: definition.helperHash,
          unitHash: definition.unitHash,
          hostFingerprint: definition.hostFingerprint,
          invocationId: '1'.repeat(32),
          active: true,
          running: true,
          mainPid: 123,
          httpStatus: 503,
          restarts: 0,
          endpoint: urlA,
        }))));
        return;
      }
      if (modeParam === 'sample') {
        const probeRes = await fetch(urlA);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          at: new Date(now).toISOString(),
          serverId: 101,
          configHash: definition.configHash,
          helperHash: definition.helperHash,
          unitHash: definition.unitHash,
          hostFingerprint: definition.hostFingerprint,
          invocationId: currentExecInvocation,
          active: true,
          running: true,
          mainPid: 123,
          httpStatus: probeRes.status,
          restarts: 0,
          endpoint: urlA,
        }));
        return;
      }
      res.writeHead(400).end();
    });
    collectorHttp.listen(0, '127.0.0.1');
    await once(collectorHttp, 'listening');
    const collectorUrl = `http://127.0.0.1:${(collectorHttp.address() as { port: number }).port}/action-health`;

    const runPortScenario = async (faultUrl: string) => {
      now = new Date().getTime();
      portAAlive = false;
      currentExecInvocation = '1'.repeat(32);
      await f.rows('DELETE FROM action_dispatch_locks');

      const created = await f.bridge.create(owner, {
        idempotencyKey: randomUUID(),
        title: `R14-2 端口隔离 ${faultUrl}`,
        goal: '验证同路径不同端口独立故障不得串用行动报告关单',
        profileId: 'ops',
        profileVersion: 1,
        resources: [{ type: 'server', id: 101, role: 'primary' }],
        context: { subject: { kind: 'resource', resource: { type: 'server', id: 101 } } },
      }, { message: `Check ${faultUrl}`, idempotencyKey: randomUUID() });
      const inv = created.investigation;
      const reqId = created.acceptance!.requestId;
      await f.rows("INSERT INTO investigation_members (investigation_id,user_id,role,granted_by) VALUES (?,103,'operator',101)", [inv.id]);
      const [reqRow] = await f.rows('SELECT message_id FROM investigation_requests WHERE id=?', [reqId]);
      const { run } = await new AgentRunService(() => f.pool as never).claim(owner.userId, inv.sessionId, reqRow.message_id, `investigation:${reqId}`);
      const binding = { investigationId: inv.id, requestId: reqId, runId: run.id };
      const faultEv = await f.evidence.put(owner, binding, randomUUID(), {
        source: `tool:${randomUUID()}`,
        toolName: 'check_service_health',
        summary: `端口 ${faultUrl} 健康检查返回 503`,
        resources: [{ type: 'server', id: 101 }],
        observedFrom: new Date(now - 120_000).toISOString(),
        observedTo: new Date(now).toISOString(),
        collectedAt: new Date(now).toISOString(),
        raw: {
          serverId: 101,
          unit: 'slide-action-demo.service',
          url: faultUrl,
          operation: 'api readiness',
          httpStatus: 503,
          status: 'failed',
        },
      });
      const resRec = await f.results.put(owner, binding, randomUUID(), 0, {
        schemaVersion: 2,
        subject: { kind: 'resource', resource: { type: 'server', id: 101 } },
        summary: `故障入口 ${faultUrl} 返回 503`,
        facts: [{ statement: `${faultUrl} 503`, evidenceIds: [faultEv.id] }],
        hypotheses: [], claims: [], rootCauseVerification: { status: 'unverified' },
        unresolvedQuestions: [], recommendations: [], problemStatus: 'unconfirmed',
        provenance: { modelVersion: 'not-called', promptVersion: 'synthetic', toolVersions: {}, runtimeRunId: run.id, usageStatus: 'unavailable' },
        createdAt: new Date(now).toISOString(),
      });
      await f.rows("UPDATE agent_runs SET state='completed',finished_at=NOW() WHERE id=?", [run.id]);
      await f.rows('UPDATE investigations SET active_request_id=NULL WHERE id=?', [inv.id]);

      const postOp = async (actor: typeof owner, path: string, body: unknown, expected = 200) => {
        const resp = await fetch(apiUrl + path, {
          method: 'POST',
          headers: { authorization: `Bearer ${signAccessToken(actor, f.secret)}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        const val = await resp.json() as any;
        expect(resp.status, JSON.stringify(val)).toBe(expected);
        return val;
      };
      const { plan } = await postOp(owner, '/api/operations/actions/plans', {
        content: {
          schemaVersion: 1,
          investigationId: inv.id,
          resultVersion: resRec.version,
          target: { type: 'server', id: 101 },
          tool: { name: 'restart_demo_service', version: '1', hash: definition.helperHash },
          parameters: { unit: 'slide-action-demo.service' },
          evidence: [{ id: faultEv.id, version: 1, hash: faultEv.contentHash, validUntil: faultEv.expiresAt }],
          relations: [], baselines: [],
          preconditions: [{ kind: 'target_config_hash', expected: definition.configHash }],
          risk: 'medium', impact: 'Controlled recovery', policyVersion: '1',
          verifier: {
            id: definition.id, version: definition.version, definitionHash: operationsContentHash(definition),
            beforeSeconds: 120, readinessSeconds: 60, observationSeconds: 300, intervalSeconds: 10, maxExtraRestarts: 0, requireAllHealthy: true,
          },
          rollback: { capability: 'none', description: 'No rollback' },
        },
      }, 201);
      const approval = await postOp(owner, `/api/operations/actions/plans/${plan.id}/submit`, { expectedVersion: plan.version }, 201);
      await postOp(reviewer, `/api/operations/actions/plans/${plan.id}/review`, {
        expectedVersion: plan.version, approvalId: approval.approvalId, action: 'approve',
      });
      const { execution } = await postOp(reviewer, `/api/operations/action-plans/${plan.id}/versions/${plan.version}/execute`, {
        approvalId: approval.approvalId, requestKey: randomUUID(),
      }, 202);

      const source = new HttpActionHealthSource(new URL(collectorUrl), { endpoint: urlA });
      const adapter = new ActionEvidenceAdapter(definition, source);
      const localService = new ActionVerificationService(reports, adapter, {
        now: () => now,
        until: async (at) => { now = Math.max(now, at); },
      });
      await localService.prepare(reviewer, execution.id);
      await executor.run(execution.id, 'r14-2b');
      currentExecInvocation = '2'.repeat(32);
      portAAlive = true;
      now = Date.parse((await executions.get(reviewer, execution.id)).sentAt!);
      const finalReport = await localService.run(reviewer, execution.id);
      expect(finalReport.state).toBe('passed');
      expect(finalReport.verifiedCheck).toEqual({ endpoint: urlA });
      return { inv, resRec, binding, faultEv, finalReport };
    };

    try {
      expect((await fetch(urlA)).status).toBe(503);
      expect((await fetch(urlB)).status).toBe(503);

      // Port B fault verified by port A report -> MUST reject BOTH direct & explicit close with 400!
      const bCase = await runPortScenario(urlB);
      expect((await fetch(urlB)).status).toBe(503);
      const verB = {
        method: '用端口 A 行动报告尝试关闭端口 B 故障',
        from: bCase.finalReport.observedFrom!,
        to: bCase.finalReport.observedUntil!,
        evidenceIds: [],
        actionReport: { id: bCase.finalReport.id, version: bCase.finalReport.version, hash: bCase.finalReport.contentHash },
      };
      const directB = await postClose({ inv: bCase.inv } as any, {
        resultId: bCase.resRec.id,
        resultVersion: bCase.resRec.version,
        expectedVersion: bCase.finalReport.investigationVersion,
        kind: 'close',
        lifecycle: 'closed',
        problemStatus: 'resolved',
        note: '直接关闭端口 B 故障',
        verification: verB,
      });
      expect(directB.statusCode).toBe(400);
      expect(directB.json().detail).toContain(bCase.faultEv.id);

      const explicitB = await postClose({ inv: bCase.inv } as any, {
        resultId: bCase.resRec.id,
        resultVersion: bCase.resRec.version,
        expectedVersion: bCase.finalReport.investigationVersion,
        kind: 'close',
        lifecycle: 'closed',
        problemStatus: 'resolved',
        note: '显式把端口 A 报告关联到端口 B 原失败',
        verification: {
          ...verB,
          faultVerifications: [{
            faultEvidenceIds: [bCase.faultEv.id],
            proofEvidenceIds: [],
            basis: '同路径 /health/api',
          }],
        },
      });
      expect(explicitB.statusCode).toBe(400);
      expect(explicitB.json().detail).toContain(bCase.faultEv.id);
      expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [bCase.inv.id]))[0])
        .toMatchObject({ lifecycle: 'open', problem_status: 'unconfirmed' });
      expect((await f.feedback.list(owner, bCase.inv.id)).items).toHaveLength(0);
      expect((await fetch(urlB)).status).toBe(503);

      // Positive control 1: recover port B and close bCase using an independent port B proof -> 200 closed/resolved
      portBAlive = true;
      const bOkRes = await fetch(urlB);
      expect(bOkRes.status).toBe(200);
      const pPortB = await f.evidence.put(owner, bCase.binding, randomUUID(), {
        source: `tool:${randomUUID()}`,
        toolName: 'check_service_health',
        summary: `端口 ${urlB} 独立复测 HTTP 200`,
        resources: [{ type: 'server', id: 101 }],
        observedFrom: bCase.finalReport.observedFrom,
        observedTo: bCase.finalReport.observedUntil,
        collectedAt: bCase.finalReport.observedUntil!,
        raw: {
          serverId: 101,
          unit: 'slide-action-demo.service',
          url: urlB,
          operation: 'api readiness',
          httpStatus: bOkRes.status,
          status: 'ok',
          ok: true,
        },
      });
      const closeBPos = await postClose({ inv: bCase.inv } as any, {
        resultId: bCase.resRec.id,
        resultVersion: bCase.resRec.version,
        expectedVersion: bCase.finalReport.investigationVersion,
        kind: 'close',
        lifecycle: 'closed',
        problemStatus: 'resolved',
        note: '端口 B 独立恢复 200 后关闭',
        verification: {
          method: '独立复测端口 B /health/api 返回 200',
          from: bCase.finalReport.observedFrom!,
          to: bCase.finalReport.observedUntil!,
          evidenceIds: [pPortB.id],
        },
      });
      expect(closeBPos.statusCode, closeBPos.body).toBe(200);
      expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [bCase.inv.id]))[0])
        .toMatchObject({ lifecycle: 'closed', problem_status: 'resolved' });

      // Positive control 2: matching port A fault closed by port A report -> 200 closed/resolved
      const aCase = await runPortScenario(urlA);
      const closeAPos = await postClose({ inv: aCase.inv } as any, {
        resultId: aCase.resRec.id,
        resultVersion: aCase.resRec.version,
        expectedVersion: aCase.finalReport.investigationVersion,
        kind: 'close',
        lifecycle: 'closed',
        problemStatus: 'resolved',
        note: '端口 A 报告匹配关闭端口 A 故障',
        verification: {
          method: '端口 A 行动报告匹配验证 /health/api 恢复 200',
          from: aCase.finalReport.observedFrom!,
          to: aCase.finalReport.observedUntil!,
          evidenceIds: [],
          actionReport: { id: aCase.finalReport.id, version: aCase.finalReport.version, hash: aCase.finalReport.contentHash },
        },
      });
      expect(closeAPos.statusCode, closeAPos.body).toBe(200);
      expect(closeAPos.json().verification.actionReport).toEqual({
        id: aCase.finalReport.id, version: aCase.finalReport.version, hash: aCase.finalReport.contentHash,
      });
      expect((await f.feedback.list(owner, aCase.inv.id)).items).toHaveLength(1);
      expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [aCase.inv.id]))[0])
        .toMatchObject({ lifecycle: 'closed', problem_status: 'resolved' });
    } finally {
      await Promise.all([collectorHttp, ...targets].map(server => new Promise<void>(done => {
        server.closeAllConnections();
        server.close(() => done());
      })));
    }
  }, 30_000);
  it('R15-1: API report sharing generic operation name "service readiness" never closes still-failing worker (direct or explicit)', async () => {
    let apiAlive = false;
    let workerAlive = false;
    let currentExecInvocation = '1'.repeat(32);

    const serviceHttp = createServer((req, res) => {
      if (req.url === '/health/api') {
        res.writeHead(apiAlive ? 200 : 503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: apiAlive, httpStatus: apiAlive ? 200 : 503 }));
        return;
      }
      if (req.url === '/health/worker') {
        res.writeHead(workerAlive ? 200 : 503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: workerAlive, httpStatus: workerAlive ? 200 : 503, heartbeatExpired: !workerAlive }));
        return;
      }
      res.writeHead(404).end();
    });
    serviceHttp.listen(0, '127.0.0.1');
    await once(serviceHttp, 'listening');
    const urlApi = `http://127.0.0.1:${(serviceHttp.address() as { port: number }).port}/health/api`;
    const urlWorker = `http://127.0.0.1:${(serviceHttp.address() as { port: number }).port}/health/worker`;

    const collectorHttp = createServer(async (req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (reqUrl.pathname !== '/action-health') {
        res.writeHead(404).end();
        return;
      }
      const modeParam = reqUrl.searchParams.get('mode');
      if (modeParam === 'history') {
        const fromMs = Date.parse(reqUrl.searchParams.get('from') ?? '');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(Array.from({ length: 13 }, (_, idx) => ({
          at: new Date(fromMs + idx * 10_000).toISOString(),
          serverId: 101,
          configHash: definition.configHash,
          helperHash: definition.helperHash,
          unitHash: definition.unitHash,
          hostFingerprint: definition.hostFingerprint,
          invocationId: '1'.repeat(32),
          active: true,
          running: true,
          mainPid: 123,
          httpStatus: 503,
          restarts: 0,
          endpoint: urlApi,
          operation: 'service readiness',
        }))));
        return;
      }
      if (modeParam === 'sample') {
        const probeRes = await fetch(urlApi);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          at: new Date(now).toISOString(),
          serverId: 101,
          configHash: definition.configHash,
          helperHash: definition.helperHash,
          unitHash: definition.unitHash,
          hostFingerprint: definition.hostFingerprint,
          invocationId: currentExecInvocation,
          active: true,
          running: true,
          mainPid: 123,
          httpStatus: probeRes.status,
          restarts: 0,
          endpoint: urlApi,
          operation: 'service readiness',
        }));
        return;
      }
      res.writeHead(400).end();
    });
    collectorHttp.listen(0, '127.0.0.1');
    await once(collectorHttp, 'listening');
    const collectorUrl = `http://127.0.0.1:${(collectorHttp.address() as { port: number }).port}/action-health`;

    const setupGenericOpWorkerCase = async () => {
      now = new Date().getTime();
      apiAlive = false;
      currentExecInvocation = '1'.repeat(32);
      await f.rows('DELETE FROM action_dispatch_locks');
      const created = await f.bridge.create(owner, {
        idempotencyKey: randomUUID(),
        title: 'R15-1 generic operation check identity case',
        goal: 'Ensure generic operation name cannot substitute missing URL match',
        profileId: 'ops',
        profileVersion: 1,
        resources: [{ type: 'server', id: 101, role: 'primary' }],
        context: { subject: { kind: 'resource', resource: { type: 'server', id: 101 } } },
      }, { message: 'Inspect worker readiness failure', idempotencyKey: randomUUID() });
      const inv = created.investigation;
      const reqId = created.acceptance!.requestId;
      await f.rows("INSERT INTO investigation_members (investigation_id,user_id,role,granted_by) VALUES (?,103,'operator',101)", [inv.id]);
      const [reqRow] = await f.rows('SELECT message_id FROM investigation_requests WHERE id=?', [reqId]);
      const { run } = await new AgentRunService(() => f.pool as never).claim(owner.userId, inv.sessionId, reqRow.message_id, `investigation:${reqId}`);
      const binding = { investigationId: inv.id, requestId: reqId, runId: run.id };
      const eWorker = await f.evidence.put(owner, binding, randomUUID(), {
        source: `tool:${randomUUID()}`,
        toolName: 'check_service_health',
        summary: '服务就绪检查返回 503（worker，省略 URL）',
        resources: [{ type: 'server', id: 101 }],
        observedFrom: new Date(now - 120_000).toISOString(),
        observedTo: new Date(now).toISOString(),
        collectedAt: new Date(now).toISOString(),
        raw: {
          serverId: 101,
          unit: 'slide-action-demo.service',
          operation: 'service readiness',
          httpStatus: 503,
          status: 'failed',
        },
      });
      const resRec = await f.results.put(owner, binding, randomUUID(), 0, {
        schemaVersion: 2,
        subject: { kind: 'resource', resource: { type: 'server', id: 101 } },
        summary: 'Worker 503 省略 URL 仅记录通用 service readiness',
        facts: [{ statement: 'Worker readiness 503', evidenceIds: [eWorker.id] }],
        hypotheses: [], claims: [], rootCauseVerification: { status: 'unverified' },
        unresolvedQuestions: [], recommendations: [], problemStatus: 'unconfirmed',
        provenance: { modelVersion: 'not-called', promptVersion: 'synthetic', toolVersions: {}, runtimeRunId: run.id, usageStatus: 'unavailable' },
        createdAt: new Date(now).toISOString(),
      });
      await f.rows("UPDATE agent_runs SET state='completed',finished_at=NOW() WHERE id=?", [run.id]);
      await f.rows('UPDATE investigations SET active_request_id=NULL WHERE id=?', [inv.id]);

      const postOp = async (actor: typeof owner, path: string, body: unknown, expected = 200) => {
        const resp = await fetch(apiUrl + path, {
          method: 'POST',
          headers: { authorization: `Bearer ${signAccessToken(actor, f.secret)}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        const val = await resp.json() as any;
        expect(resp.status, JSON.stringify(val)).toBe(expected);
        return val;
      };
      const { plan } = await postOp(owner, '/api/operations/actions/plans', {
        content: {
          schemaVersion: 1,
          investigationId: inv.id,
          resultVersion: resRec.version,
          target: { type: 'server', id: 101 },
          tool: { name: 'restart_demo_service', version: '1', hash: definition.helperHash },
          parameters: { unit: 'slide-action-demo.service' },
          evidence: [{ id: eWorker.id, version: 1, hash: eWorker.contentHash, validUntil: eWorker.expiresAt }],
          relations: [], baselines: [],
          preconditions: [{ kind: 'target_config_hash', expected: definition.configHash }],
          risk: 'medium', impact: 'Controlled health recovery', policyVersion: '1',
          verifier: {
            id: definition.id, version: definition.version, definitionHash: operationsContentHash(definition),
            beforeSeconds: 120, readinessSeconds: 60, observationSeconds: 300, intervalSeconds: 10, maxExtraRestarts: 0, requireAllHealthy: true,
          },
          rollback: { capability: 'none', description: 'No rollback' },
        },
      }, 201);
      const approval = await postOp(owner, `/api/operations/actions/plans/${plan.id}/submit`, { expectedVersion: plan.version }, 201);
      await postOp(reviewer, `/api/operations/actions/plans/${plan.id}/review`, {
        expectedVersion: plan.version, approvalId: approval.approvalId, action: 'approve',
      });
      const { execution } = await postOp(reviewer, `/api/operations/action-plans/${plan.id}/versions/${plan.version}/execute`, {
        approvalId: approval.approvalId, requestKey: randomUUID(),
      }, 202);

      const source = new HttpActionHealthSource(new URL(collectorUrl), { endpoint: urlApi, operation: 'service readiness' });
      const adapter = new ActionEvidenceAdapter(definition, source);
      const localService = new ActionVerificationService(reports, adapter, {
        now: () => now,
        until: async (at) => { now = Math.max(now, at); },
      });
      await localService.prepare(reviewer, execution.id);
      await executor.run(execution.id, 'r15-1');
      currentExecInvocation = '2'.repeat(32);
      apiAlive = true;
      now = Date.parse((await executions.get(reviewer, execution.id)).sentAt!);
      const finalReport = await localService.run(reviewer, execution.id);
      expect(finalReport.state).toBe('passed');
      expect(finalReport.verifiedCheck).toEqual({ endpoint: urlApi, operation: 'service readiness' });
      return { inv, resRec, binding, eWorker, finalReport };
    };

    try {
      expect((await fetch(urlApi)).status).toBe(503);
      expect((await fetch(urlWorker)).status).toBe(503);

      // Investigation 1: direct close with passed API report -> 400 naming eWorker.id
      const case1 = await setupGenericOpWorkerCase();
      expect((await fetch(urlApi)).status).toBe(200);
      expect((await fetch(urlWorker)).status).toBe(503);
      const directReject = await postClose({ inv: case1.inv } as any, {
        resultId: case1.resRec.id,
        resultVersion: case1.resRec.version,
        expectedVersion: case1.finalReport.investigationVersion,
        kind: 'close',
        lifecycle: 'closed',
        problemStatus: 'resolved',
        note: '仅提交含通用操作名与 API 地址的行动报告直接关单',
        verification: {
          method: 'API 就绪行动报告',
          from: case1.finalReport.observedFrom!,
          to: case1.finalReport.observedUntil!,
          evidenceIds: [],
          actionReport: { id: case1.finalReport.id, version: case1.finalReport.version, hash: case1.finalReport.contentHash },
        },
      });
      expect(directReject.statusCode).toBe(400);
      expect(directReject.json().error).toBe('INVESTIGATION_INPUT_INVALID');
      expect(directReject.json().detail).toContain(case1.eWorker.id);
      expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [case1.inv.id]))[0])
        .toMatchObject({ lifecycle: 'open', problem_status: 'unconfirmed' });
      expect((await f.feedback.list(owner, case1.inv.id)).items).toHaveLength(0);
      expect((await fetch(urlWorker)).status).toBe(503);

      // Investigation 2: equivalent fresh open investigation, explicit faultVerifications linking E-worker -> ALSO 400!
      const case2 = await setupGenericOpWorkerCase();
      expect((await fetch(urlApi)).status).toBe(200);
      expect((await fetch(urlWorker)).status).toBe(503);
      const explicitReject = await postClose({ inv: case2.inv } as any, {
        resultId: case2.resRec.id,
        resultVersion: case2.resRec.version,
        expectedVersion: case2.finalReport.investigationVersion,
        kind: 'close',
        lifecycle: 'closed',
        problemStatus: 'resolved',
        note: '显式将 API 报告关联到缺 URL 的 worker service readiness 故障',
        verification: {
          method: '显式关联通用操作名',
          from: case2.finalReport.observedFrom!,
          to: case2.finalReport.observedUntil!,
          evidenceIds: [],
          actionReport: { id: case2.finalReport.id, version: case2.finalReport.version, hash: case2.finalReport.contentHash },
          faultVerifications: [{
            faultEvidenceIds: [case2.eWorker.id],
            proofEvidenceIds: [],
            basis: '同服务单元同通用操作名 service readiness',
          }],
        },
      });
      expect(explicitReject.statusCode).toBe(400);
      expect(explicitReject.json().error).toBe('INVESTIGATION_INPUT_INVALID');
      expect(explicitReject.json().detail).toContain(case2.eWorker.id);
      expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [case2.inv.id]))[0])
        .toMatchObject({ lifecycle: 'open', problem_status: 'unconfirmed' });
      expect((await f.feedback.list(owner, case2.inv.id)).items).toHaveLength(0);
      expect((await fetch(urlWorker)).status).toBe(503);

      // Positive control: worker actually recovers -> independent worker retest proof closes case2 -> 200!
      workerAlive = true;
      const workerOkRes = await fetch(urlWorker);
      expect(workerOkRes.status).toBe(200);
      const pWorker = await f.evidence.put(owner, case2.binding, randomUUID(), {
        source: `tool:${randomUUID()}`,
        toolName: 'check_service_health',
        summary: 'Worker 独立复测恢复 HTTP 200',
        resources: [{ type: 'server', id: 101 }],
        observedFrom: case2.finalReport.observedFrom,
        observedTo: case2.finalReport.observedUntil,
        collectedAt: case2.finalReport.observedUntil!,
        raw: {
          serverId: 101,
          unit: 'slide-action-demo.service',
          endpoint: '/health/worker',
          operation: 'service readiness',
          httpStatus: workerOkRes.status,
          status: 'ok',
          ok: true,
        },
      });
      const positiveClose = await postClose({ inv: case2.inv } as any, {
        resultId: case2.resRec.id,
        resultVersion: case2.resRec.version,
        expectedVersion: case2.finalReport.investigationVersion,
        kind: 'close',
        lifecycle: 'closed',
        problemStatus: 'resolved',
        note: 'Worker 实际恢复并提供独立复测后关闭',
        verification: {
          method: '独立 Worker 就绪复测 HTTP 200',
          from: case2.finalReport.observedFrom!,
          to: case2.finalReport.observedUntil!,
          evidenceIds: [pWorker.id],
        },
      });
      expect(positiveClose.statusCode, positiveClose.body).toBe(200);
      expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [case2.inv.id]))[0])
        .toMatchObject({ lifecycle: 'closed', problem_status: 'resolved' });
      expect((await f.feedback.list(owner, case2.inv.id)).items).toHaveLength(1);
    } finally {
      collectorHttp.closeAllConnections();
      serviceHttp.closeAllConnections();
      await Promise.all([
        new Promise<void>(done => collectorHttp.close(() => done())),
        new Promise<void>(done => serviceHttp.close(() => done())),
      ]);
    }
  }, 30_000);
  const startHttpPortScenarios = async () => {
    let portAAlive = false;
    let portBAlive = false;
    let currentExecInvocation = '1'.repeat(32);
    let collectorSampleEndpoint: string | undefined;

    const serverA = createServer((req, res) => {
      if (req.url === '/health/api') {
        res.writeHead(portAAlive ? 200 : 503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: portAAlive, httpStatus: portAAlive ? 200 : 503 }));
        return;
      }
      res.writeHead(404).end();
    });
    const serverB = createServer((req, res) => {
      if (req.url === '/health/api') {
        res.writeHead(portBAlive ? 200 : 503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: portBAlive, httpStatus: portBAlive ? 200 : 503 }));
        return;
      }
      res.writeHead(404).end();
    });
    await Promise.all([
      new Promise<void>(done => serverA.listen(0, '127.0.0.1', done)),
      new Promise<void>(done => serverB.listen(0, '127.0.0.1', done)),
    ]);
    const urlA = `http://127.0.0.1:${(serverA.address() as { port: number }).port}/health/api`;
    const urlB = `http://127.0.0.1:${(serverB.address() as { port: number }).port}/health/api`;

    const readProbe = async (at: number) => {
      const response = await fetch(urlA);
      return {
        at: new Date(at).toISOString(),
        serverId: 101,
        configHash: definition.configHash,
        helperHash: definition.helperHash,
        unitHash: definition.unitHash,
        hostFingerprint: definition.hostFingerprint,
        invocationId: currentExecInvocation,
        active: true,
        running: true,
        mainPid: 123,
        httpStatus: response.status,
        restarts: 0,
        ...(collectorSampleEndpoint ? { endpoint: collectorSampleEndpoint } : {}),
      };
    };
    let capturedHistory: Awaited<ReturnType<typeof readProbe>>[] = [];
    const collectorHttp = createServer(async (req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (reqUrl.pathname !== '/action-health') {
        res.writeHead(404).end();
        return;
      }
      const modeParam = reqUrl.searchParams.get('mode');
      if (modeParam === 'history') {
        const from = reqUrl.searchParams.get('from') ?? '';
        const until = reqUrl.searchParams.get('until') ?? '';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(capturedHistory.filter(sample => sample.at >= from && sample.at <= until)));
        return;
      }
      if (modeParam === 'sample') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(await readProbe(now)));
        return;
      }
      res.writeHead(400).end();
    });
    collectorHttp.listen(0, '127.0.0.1');
    await once(collectorHttp, 'listening');
    const collectorUrl = `http://127.0.0.1:${(collectorHttp.address() as { port: number }).port}/action-health`;

    const setupScenario = async (opts: {
      faultProbe?: string;
      collectionId?: string;
      faultEndpoint?: string;
      retainOriginalAddress?: boolean;
      faultRaw: unknown;
      sampleEndpoint?: string;
      sourceBoundCheck?: ActionVerifiedCheck;
      extraEvidences?: Array<{
        summary: string; raw: unknown; probe?: string; collectionId?: string; inResultFacts?: boolean; inPlan?: boolean;
      }>;
    }) => {
      now = new Date().getTime();
      portAAlive = false;
      portBAlive = false;
      currentExecInvocation = '1'.repeat(32);
      collectorSampleEndpoint = opts.sampleEndpoint;
      const original = await fetch(opts.faultProbe ?? urlA);
      expect(original.status).toBe(503);
      const originalAddress = opts.retainOriginalAddress ? original.url : opts.faultEndpoint;
      await f.rows('DELETE FROM action_dispatch_locks');
      const created = await f.bridge.create(owner, {
        idempotencyKey: randomUUID(),
        title: 'R15-2 legacy relative path vs multi-port check identity',
        goal: 'Ensure unambiguous relative check closes while conflicting multi-port rejects',
        profileId: 'ops',
        profileVersion: 1,
        resources: [{ type: 'server', id: 101, role: 'primary' }],
        context: { subject: { kind: 'resource', resource: { type: 'server', id: 101 } } },
      }, { message: 'Inspect legacy /health/api case', idempotencyKey: randomUUID() });
      const inv = created.investigation;
      const reqId = created.acceptance!.requestId;
      await f.rows("INSERT INTO investigation_members (investigation_id,user_id,role,granted_by) VALUES (?,103,'operator',101)", [inv.id]);
      const [reqRow] = await f.rows('SELECT message_id FROM investigation_requests WHERE id=?', [reqId]);
      const { run } = await new AgentRunService(() => f.pool as never).claim(owner.userId, inv.sessionId, reqRow.message_id, `investigation:${reqId}`);
      const binding = { investigationId: inv.id, requestId: reqId, runId: run.id };
      const primaryFault = await f.evidence.put(owner, binding, randomUUID(), {
        source: `tool:${randomUUID()}`,
        toolName: 'check_service_health',
        collectionId: opts.collectionId,
        ...(originalAddress ? { endpoint: originalAddress } : {}),
        summary: 'API 检查返回 503',
        resources: [{ type: 'server', id: 101 }],
        observedFrom: new Date(now - 120_000).toISOString(),
        observedTo: new Date(now).toISOString(),
        collectedAt: new Date(now).toISOString(),
        raw: opts.faultRaw,
      });
      const extras = [] as Array<{
        id: string; contentHash: string; expiresAt: string; inResultFacts?: boolean; inPlan?: boolean;
      }>;
      for (const extra of opts.extraEvidences ?? []) {
        const independent = extra.probe ? await fetch(extra.probe) : null;
        if (independent) expect(independent.status).toBe(503);
        const cap = await f.evidence.put(owner, binding, randomUUID(), {
          source: `tool:${randomUUID()}`,
          toolName: 'check_service_health',
          collectionId: extra.collectionId,
          ...(independent ? { endpoint: independent.url } : {}),
          summary: extra.summary,
          resources: [{ type: 'server', id: 101 }],
          observedFrom: new Date(now - 120_000).toISOString(),
          observedTo: new Date(now).toISOString(),
          collectedAt: new Date(now).toISOString(),
          raw: extra.raw,
        });
        extras.push({
          id: cap.id, contentHash: cap.contentHash, expiresAt: cap.expiresAt,
          inResultFacts: extra.inResultFacts, inPlan: extra.inPlan,
        });
      }
      const resRec = await f.results.put(owner, binding, randomUUID(), 0, {
        schemaVersion: 2,
        subject: { kind: 'resource', resource: { type: 'server', id: 101 } },
        summary: 'API /health/api 返回 503',
        facts: [
          { statement: 'API 503 故障', evidenceIds: [primaryFault.id] },
          ...extras.filter(e => e.inResultFacts).map((e, i) => ({ statement: `附加故障回执 #${i + 1}`, evidenceIds: [e.id] })),
        ],
        hypotheses: [], claims: [], rootCauseVerification: { status: 'unverified' },
        unresolvedQuestions: [], recommendations: [], problemStatus: 'unconfirmed',
        provenance: { modelVersion: 'not-called', promptVersion: 'synthetic', toolVersions: {}, runtimeRunId: run.id, usageStatus: 'unavailable' },
        createdAt: new Date(now).toISOString(),
      });
      await f.rows("UPDATE agent_runs SET state='completed',finished_at=NOW() WHERE id=?", [run.id]);
      await f.rows('UPDATE investigations SET active_request_id=NULL WHERE id=?', [inv.id]);

      const postOp = async (actor: typeof owner, path: string, body: unknown, expected = 200) => {
        const resp = await fetch(apiUrl + path, {
          method: 'POST',
          headers: { authorization: `Bearer ${signAccessToken(actor, f.secret)}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        const val = await resp.json() as any;
        expect(resp.status, JSON.stringify(val)).toBe(expected);
        return val;
      };
      const { plan } = await postOp(owner, '/api/operations/actions/plans', {
        content: {
          schemaVersion: 1,
          investigationId: inv.id,
          resultVersion: resRec.version,
          target: { type: 'server', id: 101 },
          tool: { name: 'restart_demo_service', version: '1', hash: definition.helperHash },
          parameters: { unit: 'slide-action-demo.service' },
          evidence: [primaryFault, ...extras.filter(e => e.inPlan)].map(evidence => ({
            id: evidence.id, version: 1, hash: evidence.contentHash, validUntil: evidence.expiresAt,
          })),
          relations: [], baselines: [],
          preconditions: [{ kind: 'target_config_hash', expected: definition.configHash }],
          risk: 'medium', impact: 'Controlled health recovery', policyVersion: '1',
          verifier: {
            id: definition.id, version: definition.version, definitionHash: operationsContentHash(definition),
            beforeSeconds: 120, readinessSeconds: 60, observationSeconds: 300, intervalSeconds: 10, maxExtraRestarts: 0, requireAllHealthy: true,
          },
          rollback: { capability: 'none', description: 'No rollback' },
        },
      }, 201);
      const approval = await postOp(owner, `/api/operations/actions/plans/${plan.id}/submit`, { expectedVersion: plan.version }, 201);
      await postOp(reviewer, `/api/operations/actions/plans/${plan.id}/review`, {
        expectedVersion: plan.version, approvalId: approval.approvalId, action: 'approve',
      });
      const { execution } = await postOp(reviewer, `/api/operations/action-plans/${plan.id}/versions/${plan.version}/execute`, {
        approvalId: approval.approvalId, requestKey: randomUUID(),
      }, 202);

      const source = new HttpActionHealthSource(new URL(collectorUrl), opts.sourceBoundCheck);
      const adapter = new ActionEvidenceAdapter(definition, source);
      const localService = new ActionVerificationService(reports, adapter, {
        now: () => now,
        until: async (at) => { now = Math.max(now, at); },
      });
      // Populate the collector's history before registration on the controlled test clock.
      capturedHistory = [];
      const registeredAt = now;
      for (let offset = -120_000; offset <= 0; offset += 10_000) {
        now = registeredAt + offset;
        capturedHistory.push(await readProbe(now));
      }
      await localService.prepare(reviewer, execution.id);
      onActionSent = () => {
        currentExecInvocation = '2'.repeat(32);
        portAAlive = true;
      };
      try {
        await executor.run(execution.id, 'r15-2');
      } finally {
        onActionSent = undefined;
      }
      now = Date.parse((await executions.get(reviewer, execution.id)).sentAt!);
      const finalReport = await localService.run(reviewer, execution.id);
      expect(finalReport.state).toBe('passed');
      expect(finalReport.missingSamples).toBe(0);
      return { inv, binding, resRec, primaryFault, original, extras, executionId: execution.id, finalReport };
    };
    const closeFromAction = async (scenario: Awaited<ReturnType<typeof setupScenario>>) => {
      const response = await fetch(`${apiUrl}/api/operations/action-executions/${scenario.executionId}/verification`, {
        headers: { authorization: `Bearer ${signAccessToken(reviewer, f.secret)}` },
      });
      expect(response.status).toBe(200);
      const { verification: report } = await response.json() as { verification: typeof scenario.finalReport };
      expect(report).toMatchObject({
        id: scenario.finalReport.id,
        version: scenario.finalReport.version,
        contentHash: scenario.finalReport.contentHash,
        state: 'passed',
      });
      return {
        resultId: scenario.resRec.id,
        resultVersion: scenario.resRec.version,
        expectedVersion: report.investigationVersion,
        kind: 'close',
        lifecycle: 'closed',
        problemStatus: 'resolved',
        note: '提交行动恢复结果',
        verification: {
          method: '核对通过的行动报告',
          from: report.observedFrom!,
          to: report.observedUntil!,
          evidenceIds: [],
          actionReport: { id: report.id, version: report.version, hash: report.contentHash },
        },
      };
    };
    const closeProbes = async () => {
      for (const server of [collectorHttp, serverA, serverB]) server.closeAllConnections();
      await Promise.all([collectorHttp, serverA, serverB].map(server =>
        new Promise<void>(done => server.close(() => done())),
      ));
    };
    const restorePortB = () => { portBAlive = true; };
    return { urlA, urlB, setupScenario, closeFromAction, restorePortB, closeProbes };
  };

  it('R15-2: unambiguously bound legacy relative /health/api closes cleanly (200) while competing ports keep 400', async () => {
    const { urlA, urlB, setupScenario, closeProbes } = await startHttpPortScenarios();
    try {
      expect((await fetch(urlA)).status).toBe(503);
      expect((await fetch(urlB)).status).toBe(503);

      // 1. Positive (legacy-with-bound-check): legacy relative fault + legacy samples omitting endpoint, trusted full-URL binding -> 200 closed/resolved
      const legBound = await setupScenario({
        retainOriginalAddress: true,
        faultRaw: { serverId: 101, unit: 'slide-action-demo.service', endpoint: '/health/api', operation: 'api readiness', httpStatus: 503, status: 'failed' },
        sourceBoundCheck: { endpoint: urlA },
      });
      expect(legBound.finalReport.verifiedCheck).toEqual({ endpoint: urlA });
      const legClose = await postClose({ inv: legBound.inv } as any, {
        resultId: legBound.resRec.id,
        resultVersion: legBound.resRec.version,
        expectedVersion: legBound.finalReport.investigationVersion,
        kind: 'close',
        lifecycle: 'closed',
        problemStatus: 'resolved',
        note: '唯一可信绑定端口 A 下关闭旧相对路径 /health/api',
        verification: {
          method: '生产采集协议核验端口 A 恢复 200',
          from: legBound.finalReport.observedFrom!,
          to: legBound.finalReport.observedUntil!,
          evidenceIds: [],
          actionReport: { id: legBound.finalReport.id, version: legBound.finalReport.version, hash: legBound.finalReport.contentHash },
        },
      });
      expect(legClose.statusCode, legClose.body).toBe(200);
      expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [legBound.inv.id]))[0])
        .toMatchObject({ lifecycle: 'closed', problem_status: 'resolved' });
      const legFb = await f.feedback.list(owner, legBound.inv.id);
      expect(legFb.items).toHaveLength(1);
      expect(legFb.items[0].verification?.actionReport?.id).toBe(legBound.finalReport.id);

      // 2. Negative B1 (ambiguous legacy relative path): competing port B URL exists in same investigation -> direct & explicit BOTH 400!
      const ambigCase = await setupScenario({
        faultEndpoint: '/health/api',
        faultRaw: { serverId: 101, unit: 'slide-action-demo.service', endpoint: '/health/api', operation: 'api readiness', httpStatus: 503, status: 'failed' },
        sourceBoundCheck: { endpoint: urlA },
        extraEvidences: [{
          summary: `同机另存独立检查 ${urlB} 仍返回 503`,
          raw: { serverId: 101, note: 'diagnostic probe reference', url: urlB },
          inResultFacts: false,
        }],
      });
      expect((await fetch(urlB)).status).toBe(503);
      const ambigDirect = await postClose({ inv: ambigCase.inv } as any, {
        resultId: ambigCase.resRec.id,
        resultVersion: ambigCase.resRec.version,
        expectedVersion: ambigCase.finalReport.investigationVersion,
        kind: 'close',
        lifecycle: 'closed',
        problemStatus: 'resolved',
        note: '存在异端口竞争时尝试直接关闭旧相对路径',
        verification: {
          method: '端口 A 行动报告',
          from: ambigCase.finalReport.observedFrom!,
          to: ambigCase.finalReport.observedUntil!,
          evidenceIds: [],
          actionReport: { id: ambigCase.finalReport.id, version: ambigCase.finalReport.version, hash: ambigCase.finalReport.contentHash },
        },
      });
      expect(ambigDirect.statusCode).toBe(400);
      expect(ambigDirect.json().detail).toContain(ambigCase.primaryFault.id);

      const ambigExplicit = await postClose({ inv: ambigCase.inv } as any, {
        resultId: ambigCase.resRec.id,
        resultVersion: ambigCase.resRec.version,
        expectedVersion: ambigCase.finalReport.investigationVersion,
        kind: 'close',
        lifecycle: 'closed',
        problemStatus: 'resolved',
        note: '存在异端口竞争时尝试显式关联旧相对路径',
        verification: {
          method: '端口 A 行动报告显式关联',
          from: ambigCase.finalReport.observedFrom!,
          to: ambigCase.finalReport.observedUntil!,
          evidenceIds: [],
          actionReport: { id: ambigCase.finalReport.id, version: ambigCase.finalReport.version, hash: ambigCase.finalReport.contentHash },
          faultVerifications: [{
            faultEvidenceIds: [ambigCase.primaryFault.id],
            proofEvidenceIds: [],
            basis: '同路径 /health/api',
          }],
        },
      });
      expect(ambigExplicit.statusCode).toBe(400);
      expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [ambigCase.inv.id]))[0])
        .toMatchObject({ lifecycle: 'open', problem_status: 'unconfirmed' });
      expect((await f.feedback.list(owner, ambigCase.inv.id)).items).toHaveLength(0);
      expect((await fetch(urlB)).status).toBe(503);

      // 3. Negative B2: bound explicit portA fault + extra unbound legacy relative /health/api fault -> 400 naming unbound fault
      const unboundRelCase = await setupScenario({
        faultEndpoint: urlA,
        faultRaw: { serverId: 101, unit: 'slide-action-demo.service', url: urlA, operation: 'api readiness', httpStatus: 503, status: 'failed' },
        sampleEndpoint: urlA,
        sourceBoundCheck: { endpoint: urlA },
        extraEvidences: [{
          summary: '另一份未纳入计划的旧相对路径 /health/api 503',
          raw: { serverId: 101, unit: 'slide-action-demo.service', endpoint: '/health/api', operation: 'api readiness', httpStatus: 503, status: 'failed' },
          inResultFacts: true,
        }],
      });
      const unboundReject = await postClose({ inv: unboundRelCase.inv } as any, {
        resultId: unboundRelCase.resRec.id,
        resultVersion: unboundRelCase.resRec.version,
        expectedVersion: unboundRelCase.finalReport.investigationVersion,
        kind: 'close',
        lifecycle: 'closed',
        problemStatus: 'resolved',
        note: '尝试凭端口 A 报告同时关闭未绑定相对路径 /health/api',
        verification: {
          method: '端口 A 行动报告',
          from: unboundRelCase.finalReport.observedFrom!,
          to: unboundRelCase.finalReport.observedUntil!,
          evidenceIds: [],
          actionReport: { id: unboundRelCase.finalReport.id, version: unboundRelCase.finalReport.version, hash: unboundRelCase.finalReport.contentHash },
        },
      });
      expect(unboundReject.statusCode).toBe(400);
      expect(unboundReject.json().detail).toContain(unboundRelCase.extras[0].id);

      // 4. Table Row 3 controls:
      // 4a. Both the original collection metadata and new samples carry the endpoint -> 200
      const withSampleEp = await setupScenario({
        retainOriginalAddress: true,
        faultRaw: { serverId: 101, unit: 'slide-action-demo.service', endpoint: '/health/api', operation: 'api readiness', httpStatus: 503, status: 'failed' },
        sampleEndpoint: urlA,
      });
      const closeSampleEp = await postClose({ inv: withSampleEp.inv } as any, {
        resultId: withSampleEp.resRec.id,
        resultVersion: withSampleEp.resRec.version,
        expectedVersion: withSampleEp.finalReport.investigationVersion,
        kind: 'close',
        lifecycle: 'closed',
        problemStatus: 'resolved',
        note: '样本自带完整入口，关闭 200',
        verification: {
          method: '采集样本自带检查身份',
          from: withSampleEp.finalReport.observedFrom!,
          to: withSampleEp.finalReport.observedUntil!,
          evidenceIds: [],
          actionReport: { id: withSampleEp.finalReport.id, version: withSampleEp.finalReport.version, hash: withSampleEp.finalReport.contentHash },
        },
      });
      expect(closeSampleEp.statusCode, closeSampleEp.body).toBe(200);

      // 4b. Legacy samples omit endpoint & NO trusted binding while fault has explicit urlA -> report passed, close 400
      const noTrustCase = await setupScenario({
        faultEndpoint: urlA,
        faultRaw: { serverId: 101, unit: 'slide-action-demo.service', url: urlA, operation: 'api readiness', httpStatus: 503, status: 'failed' },
      });
      expect(noTrustCase.finalReport.verifiedCheck).toBeUndefined();
      const noTrustClose = await postClose({ inv: noTrustCase.inv } as any, {
        resultId: noTrustCase.resRec.id,
        resultVersion: noTrustCase.resRec.version,
        expectedVersion: noTrustCase.finalReport.investigationVersion,
        kind: 'close',
        lifecycle: 'closed',
        problemStatus: 'resolved',
        note: '无任何可信检查身份绑定',
        verification: {
          method: '无身份旧样本',
          from: noTrustCase.finalReport.observedFrom!,
          to: noTrustCase.finalReport.observedUntil!,
          evidenceIds: [],
          actionReport: { id: noTrustCase.finalReport.id, version: noTrustCase.finalReport.version, hash: noTrustCase.finalReport.contentHash },
        },
      });
      expect(noTrustClose.statusCode).toBe(400);

      // 4c. Legacy plaintext with trusted /health/api & full-URL verifier (unambiguous single port): direct 400, explicit 200
      const legTextCase = await setupScenario({
        retainOriginalAddress: true,
        faultRaw: 'Error: 503 Service Unavailable',
        sourceBoundCheck: { endpoint: urlA },
      });
      const legTextVer = {
        method: '可信绑定核验旧纯文本 /health/api',
        from: legTextCase.finalReport.observedFrom!,
        to: legTextCase.finalReport.observedUntil!,
        evidenceIds: [],
        actionReport: { id: legTextCase.finalReport.id, version: legTextCase.finalReport.version, hash: legTextCase.finalReport.contentHash },
      };
      const legTextDirect = await postClose({ inv: legTextCase.inv } as any, {
        resultId: legTextCase.resRec.id,
        resultVersion: legTextCase.resRec.version,
        expectedVersion: legTextCase.finalReport.investigationVersion,
        kind: 'close',
        lifecycle: 'closed',
        problemStatus: 'resolved',
        note: '未显式关联旧纯文本',
        verification: legTextVer,
      });
      expect(legTextDirect.statusCode).toBe(400);
      const legTextExplicit = await postClose({ inv: legTextCase.inv } as any, {
        resultId: legTextCase.resRec.id,
        resultVersion: legTextCase.resRec.version,
        expectedVersion: legTextCase.finalReport.investigationVersion,
        kind: 'close',
        lifecycle: 'closed',
        problemStatus: 'resolved',
        note: '显式关联唯一可信旧纯文本 /health/api',
        verification: {
          ...legTextVer,
          faultVerifications: [{
            faultEvidenceIds: [legTextCase.primaryFault.id],
            proofEvidenceIds: [],
            basis: '唯一可信绑定端口 A 验证同一 /health/api 恢复 200',
          }],
        },
      });
      expect(legTextExplicit.statusCode, legTextExplicit.body).toBe(200);
      expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [legTextCase.inv.id]))[0])
        .toMatchObject({ lifecycle: 'closed', problem_status: 'resolved' });
    } finally {
      await closeProbes();
    }
  }, 30_000);

  const legacyPortFailure = {
    serverId: 101, unit: 'slide-action-demo.service', endpoint: '/health/api',
    operation: 'api readiness', httpStatus: 503, status: 'failed',
  };

  it.each([
    { label: 'R15 old capture has only a path', originalAtB: false, includeA: false },
    { label: 'R16 two A receipts have no shared original capture', originalAtB: false, includeA: true },
    { label: 'R16 a B receipt accompanies an independently collected A receipt', originalAtB: true, includeA: true },
  ])('$label: a qualified action and plan references do not establish the original check', async ({ originalAtB, includeA }) => {
    const { urlA, urlB, setupScenario, closeFromAction, closeProbes } = await startHttpPortScenarios();
    try {
      const scenario = await setupScenario({
        faultProbe: originalAtB ? urlB : urlA,
        faultRaw: legacyPortFailure,
        sourceBoundCheck: { endpoint: urlA, operation: legacyPortFailure.operation },
        extraEvidences: includeA ? [{
          summary: '独立采集端口 A 的失败回执',
          raw: legacyPortFailure,
          probe: urlA,
          inResultFacts: true,
          inPlan: true,
        }] : [],
      });
      expect((await fetch(urlA)).status).toBe(200);
      expect((await fetch(urlB)).status).toBe(503);
      const command = await closeFromAction(scenario);
      for (const verification of [command.verification, {
        ...command.verification,
        faultVerifications: [{
          faultEvidenceIds: [scenario.primaryFault.id, ...scenario.extras.map(receipt => receipt.id)],
          basis: '按批准计划关联故障回执',
        }],
      }]) {
        const response = await postClose(scenario, { ...command, verification });
        expect(response.statusCode, response.body).toBe(400);
        expect(response.json().detail).toContain(scenario.primaryFault.id);
      }
      expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [scenario.inv.id]))[0])
        .toMatchObject({ lifecycle: 'open', problem_status: 'unconfirmed' });
      expect((await f.feedback.list(owner, scenario.inv.id)).items).toHaveLength(0);
    } finally {
      await closeProbes();
    }
  }, 30_000);

  it.each([
    { label: 'relative report with a separate qualified B receipt', relativeReport: true },
    { label: 'qualified A report without an original check binding', relativeReport: false },
  ])('R16 P1: $label cannot close the still-failing port B', async ({ relativeReport }) => {
    const { urlA, urlB, setupScenario, closeFromAction, restorePortB, closeProbes } = await startHttpPortScenarios();
    try {
      const collectionId = randomUUID();
      const scenario = await setupScenario({
        faultProbe: urlB,
        collectionId,
        faultEndpoint: legacyPortFailure.endpoint,
        faultRaw: legacyPortFailure,
        sampleEndpoint: relativeReport ? legacyPortFailure.endpoint : urlA,
        extraEvidences: relativeReport ? [{
          summary: '调查目录中的端口 B 独立失败回执',
          collectionId,
          raw: { ...legacyPortFailure, endpoint: urlB },
        }] : [],
      });
      expect(scenario.finalReport.verifiedCheck).toEqual({
        endpoint: relativeReport ? legacyPortFailure.endpoint : urlA,
      });
      expect((await fetch(urlA)).status).toBe(200);
      expect((await fetch(urlB)).status).toBe(503);

      const command = await closeFromAction(scenario);
      const actionLink = {
        faultEvidenceIds: [scenario.primaryFault.id], proofEvidenceIds: [],
        basis: '使用端口 A 的报告核验旧相对路径回执',
      };
      const explicitVerification = { ...command.verification, faultVerifications: [actionLink] };
      const { lifecycle: _lifecycle, problemStatus: _problemStatus, ...recoveryCommand } = command;
      for (const request of [
        command,
        { ...command, verification: explicitVerification },
        { ...recoveryCommand, kind: 'recovery', verification: explicitVerification },
      ]) {
        const response = await postClose(scenario, request);
        expect(response.statusCode, response.body).toBe(400);
        expect(response.json()).toMatchObject({ error: 'INVESTIGATION_INPUT_INVALID' });
        expect(response.json().detail).toContain(scenario.primaryFault.id);
      }
      expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [scenario.inv.id]))[0])
        .toMatchObject({ lifecycle: 'open', problem_status: 'unconfirmed' });
      expect((await f.feedback.list(owner, scenario.inv.id)).items).toHaveLength(0);
      expect((await fetch(urlB)).status).toBe(503);

      // Recreate a saved recovery link accepted by the previous validator, then reuse its exact report.
      const recorded = await postClose(scenario, { ...recoveryCommand, kind: 'recovery' });
      expect(recorded.statusCode, recorded.body).toBe(200);
      const { id: recoveryId, version } = recorded.json();
      const savedLinks = JSON.stringify([actionLink]);
      await f.rows(`UPDATE investigation_feedback
        SET command_json=JSON_SET(command_json,'$.verification.faultVerifications',CAST(? AS JSON)),
          verification_json=JSON_SET(verification_json,'$.faultVerifications',CAST(? AS JSON))
        WHERE id=? AND investigation_id=?`, [savedLinks, savedLinks, recoveryId, scenario.inv.id]);
      const closeAfterRecovery = await postClose(scenario, { ...command, expectedVersion: version });
      expect(closeAfterRecovery.statusCode, closeAfterRecovery.body).toBe(400);
      expect(closeAfterRecovery.json().detail).toContain(scenario.primaryFault.id);
      expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [scenario.inv.id]))[0])
        .toMatchObject({ lifecycle: 'open', problem_status: 'unconfirmed' });
      const beforeRetest = await f.feedback.list(owner, scenario.inv.id);
      expect(beforeRetest.items.map(item => item.command.kind)).toEqual(['recovery']);
      expect(beforeRetest.items[0].verification?.faultVerifications).toEqual([actionLink]);

      const collectRetest = async (endpoint: string, includeAddress = true) => {
        const from = new Date(now).toISOString();
        const retest = await fetch(endpoint);
        expect(retest.status).toBe(200);
        const to = new Date(++now).toISOString();
        const proof = await f.evidence.put(owner, scenario.binding, randomUUID(), {
          source: `tool:${randomUUID()}`,
          toolName: 'check_service_health',
          ...(includeAddress ? { endpoint: retest.url } : {}),
          summary: '独立复测返回 HTTP 200',
          resources: [{ type: 'server', id: 101 }],
          observedFrom: from,
          observedTo: to,
          collectedAt: to,
          raw: { ...legacyPortFailure, httpStatus: retest.status, status: 'ok', ok: true },
        });
        return { id: proof.id, from, to };
      };
      for (const includeAddress of [true, false]) {
        const wrong = await collectRetest(urlA, includeAddress);
        const wrongVerification = {
          method: '仅复测端口 A', from: wrong.from, to: wrong.to, evidenceIds: [wrong.id],
        };
        for (const verification of [wrongVerification, {
          ...wrongVerification,
          faultVerifications: [{ faultEvidenceIds: [scenario.primaryFault.id], proofEvidenceIds: [wrong.id] }],
        }]) {
          const rejected = await postClose(scenario, { ...command, expectedVersion: version, verification });
          expect(rejected.statusCode, rejected.body).toBe(400);
          expect(rejected.json()).toMatchObject({ error: 'INVESTIGATION_INPUT_INVALID' });
        }
      }
      expect((await fetch(urlB)).status).toBe(503);

      if (!relativeReport) await f.evidence.put(owner, scenario.binding, randomUUID(), {
        source: `tool:${randomUUID()}`,
        toolName: 'check_service_health',
        collectionId,
        endpoint: scenario.original.url,
        summary: '补录同一次原始采集的完整地址',
        resources: scenario.primaryFault.resources,
        observedFrom: scenario.primaryFault.observedFrom,
        observedTo: scenario.primaryFault.observedTo,
        collectedAt: scenario.primaryFault.collectedAt,
        raw: { ...legacyPortFailure, httpStatus: scenario.original.status },
      });
      restorePortB();
      const proof = await collectRetest(urlB);
      const retestLink = {
        faultEvidenceIds: [scenario.primaryFault.id], proofEvidenceIds: [proof.id],
        basis: '复测原先返回 HTTP 503 的端口 B',
      };
      const resolved = await postClose(scenario, {
        ...command,
        expectedVersion: version,
        verification: {
          method: '独立复测端口 B 恢复', from: proof.from, to: proof.to,
          evidenceIds: [proof.id], faultVerifications: [retestLink],
        },
      });
      expect(resolved.statusCode, resolved.body).toBe(200);
      expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [scenario.inv.id]))[0])
        .toMatchObject({ lifecycle: 'closed', problem_status: 'resolved' });
      const closed = (await f.feedback.list(owner, scenario.inv.id)).items.filter(item => item.command.kind === 'close');
      expect(closed).toHaveLength(1);
      expect(closed[0].verification).toMatchObject({ evidenceIds: [proof.id], faultVerifications: [retestLink] });
    } finally {
      await closeProbes();
    }
  }, 30_000);

  it.each([
    { label: 'direct close', explicitLink: false },
    { label: 'explicit grouped fault link', explicitLink: true },
  ])('R16 P2: old and new receipts for port A support $label', async ({ explicitLink }) => {
    const { urlA, urlB, setupScenario, closeFromAction, closeProbes } = await startHttpPortScenarios();
    try {
      const collectionId = randomUUID();
      const scenario = await setupScenario({
        faultProbe: urlA,
        collectionId,
        faultEndpoint: legacyPortFailure.endpoint,
        faultRaw: legacyPortFailure,
        sampleEndpoint: urlA,
        extraEvidences: [{
          summary: '同一端口 A 保留完整入口的失败回执',
          collectionId,
          raw: { ...legacyPortFailure, endpoint: urlA },
          inResultFacts: true,
          inPlan: true,
        }],
      });
      expect(scenario.finalReport.verifiedCheck).toEqual({ endpoint: urlA });
      expect((await fetch(urlA)).status).toBe(200);
      expect((await fetch(urlB)).status).toBe(503);
      const command = await closeFromAction(scenario);
      const verification = explicitLink ? {
        ...command.verification,
        faultVerifications: [{
          faultEvidenceIds: [scenario.primaryFault.id, scenario.extras[0].id],
          proofEvidenceIds: [], basis: '原采集地址确认两个失败回执均来自端口 A',
        }],
      } : command.verification;
      const resolved = await postClose(scenario, { ...command, verification });
      expect(resolved.statusCode, resolved.body).toBe(200);
      expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [scenario.inv.id]))[0])
        .toMatchObject({ lifecycle: 'closed', problem_status: 'resolved' });
      const history = await f.feedback.list(owner, scenario.inv.id);
      expect(history.items).toHaveLength(1);
      expect(history.items[0]).toMatchObject({ command: { kind: 'close' }, verification });
    } finally {
      await closeProbes();
    }
  }, 30_000);

  it.each(['read', 'maintenance'] as const)('R16 P1: check conflicts survive %s evidence expiry', async (purge) => {
    const { urlA, urlB, setupScenario, closeFromAction, closeProbes } = await startHttpPortScenarios();
    try {
      const faultA = { ...legacyPortFailure, endpoint: urlA };
      const scenario = await setupScenario({
        faultRaw: faultA,
        sampleEndpoint: urlA,
        extraEvidences: [{
          summary: '顶层和嵌套回执的检查地址冲突',
          raw: { ...faultA, receipt: { endpoint: urlB, httpStatus: 503 } },
          inResultFacts: true,
        }],
      });
      const affected = scenario.extras[0].id;
      const command = await closeFromAction(scenario);
      const assertStillOpen = async () => {
        const rejected = await postClose(scenario, command);
        expect(rejected.statusCode, rejected.body).toBe(400);
        expect(rejected.json().detail).toContain(affected);
        expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [scenario.inv.id]))[0])
          .toMatchObject({ lifecycle: 'open', problem_status: 'unconfirmed' });
        expect((await f.feedback.list(owner, scenario.inv.id)).items).toHaveLength(0);
      };
      await assertStillOpen();
      await f.rows('UPDATE investigation_evidence SET expires_at=DATE_SUB(NOW(3), INTERVAL 1 DAY) WHERE id=?', [affected]);
      if (purge === 'maintenance') expect(await f.evidence.purgeExpired(200)).toBeGreaterThan(0);
      expect(await f.evidence.get(owner, scenario.inv.id, affected, true)).toMatchObject({
        status: 'expired', failureReceipt: true,
      });
      expect((await fetch(urlB)).status).toBe(503);
      await assertStillOpen();
    } finally {
      await closeProbes();
    }
  }, 30_000);

  it('R16 P1: unlocated old failure and unlocated retest cannot override the observed port boundary', async () => {
    const { urlA, urlB, setupScenario, closeFromAction, closeProbes } = await startHttpPortScenarios();
    try {
      const { endpoint: _endpoint, ...unlocated } = legacyPortFailure;
      const scenario = await setupScenario({ faultProbe: urlB, faultRaw: unlocated, sampleEndpoint: urlA });
      const command = await closeFromAction(scenario);
      const from = new Date(now).toISOString();
      const checked = await fetch(urlA);
      const to = new Date(++now).toISOString();
      expect(checked.status).toBe(200);
      const retest = await f.evidence.put(owner, scenario.binding, randomUUID(), {
        source: `tool:${randomUUID()}`, toolName: 'check_service_health',
        summary: '复测返回 HTTP 200', resources: [{ type: 'server', id: 101 }],
        observedFrom: from, observedTo: to, collectedAt: to,
        raw: { ...unlocated, httpStatus: checked.status, status: 'ok', ok: true },
      });
      const verification = { method: '复测未记录地址', from, to, evidenceIds: [retest.id] };
      for (const candidate of [verification, {
        ...verification,
        faultVerifications: [{ faultEvidenceIds: [scenario.primaryFault.id], proofEvidenceIds: [retest.id] }],
      }]) {
        const response = await postClose(scenario, { ...command, verification: candidate });
        expect(response.statusCode, response.body).toBe(400);
      }
      expect((await fetch(urlB)).status).toBe(503);
      expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [scenario.inv.id]))[0])
        .toMatchObject({ lifecycle: 'open', problem_status: 'unconfirmed' });
      expect((await f.feedback.list(owner, scenario.inv.id)).items).toHaveLength(0);
    } finally {
      await closeProbes();
    }
  }, 30_000);
});
