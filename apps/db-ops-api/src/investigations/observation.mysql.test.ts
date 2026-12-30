import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import type { Pool } from 'mysql2/promise';
import Fastify from 'fastify';
import { WebSocket } from 'ws';
import { ToolRegistry, type LLMProvider } from '@slide/agent-core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createMysqlTestSchema, eventually, type MysqlTestSchema } from '../../tests/helpers/index.js';
import { createVerifyToken } from '../auth-middleware.js';
import { ActorContextService, signAccessToken, type ActorContext } from '../auth/actor-context.js';
import { InvestigationAuthorization } from './authorization.js';
import { InvestigationSessionBridge, investigationBudgetConfiguration } from './session-bridge.js';
import { InvestigationExecutor } from './executor.js';
import { InvestigationStreamStore, InvestigationWatchService, reduceInvestigationEvents, emptyInvestigationProjection, captureCanonicalDocument } from './stream.js';
import { evidenceHash } from '../analysis/analysis-evidence.js';
import { appendObservation } from './observation-db.js';
import { InvestigationEvidenceStore } from './evidence-store.js';
import { InvestigationResultStore } from './result-schema.js';
import { registerInvestigationRoutes } from './routes.js';
import { CanonicalStore, type InvestigationExecutionBinding, type InvestigationConnection } from '../adapter/canonical-store.js';
import { AgentRunService } from '../adapter/agent-run-service.js';
import { MysqlWorkflowStore } from '../workflows/worker-runtime.js';
import { DirectAdapter } from '../adapter/direct-adapter.js';

const port = Number(process.env.AGENT_RUN_TEST_MYSQL_PORT);
const REDACT_SECRET = ['fake', '-', 'secret'].join('');
const CLEAN_TABLES = [
  'investigation_results', 'investigation_evidence', 'investigation_stream_events', 'investigation_stream_heads',
  'investigation_observed_sources', 'investigation_budget_resources', 'investigation_budget_ledger', 'investigation_budget_domains',
  'investigation_admission_keys', 'investigation_create_keys', 'investigation_members', 'investigation_resources',
  'investigation_requests', 'investigations', 'agent_canonical_facts', 'agent_runs', 'chat_session_shares',
  'chat_messages', 'chat_sessions', 'workflow_jobs', 'outbox_events',
] as const;

describe.skipIf(!port)('T05 observation / real MySQL, JWT, HTTP and WebSocket', () => {
  let db: MysqlTestSchema, pool: Pool, contexts: ActorContextService, authorization: InvestigationAuthorization;
  let bridge: InvestigationSessionBridge, stream: InvestigationStreamStore, evidence: InvestigationEvidenceStore, results: InvestigationResultStore;
  let owner: ActorContext, viewer: ActorContext, ordinary: ActorContext;
  let inv: any, binding: InvestigationExecutionBinding, canonical: CanonicalStore;
  const rows = (sql: string, values: unknown[] = []) => db.rows(sql, values);
  const tx = <T>(fn: (c: InvestigationConnection) => Promise<T>) => db.tx(c => fn(c as unknown as InvestigationConnection));
  const input = () => ({
    source: 'tool:metrics', summary: 'Metric observation', resources: [{ type: 'instance' as const, id: 101 }],
    observedFrom: new Date(Date.now() - 60_000).toISOString(), observedTo: new Date(Date.now() - 1000).toISOString(),
    collectedAt: new Date().toISOString(), raw: { value: null, ['pass' + 'word']: REDACT_SECRET, sql: "SELECT * FROM t WHERE email='private-value'" },
  });
  const result = (ids: string[] = []) => ({
    schemaVersion: 2, subject: inv.context.subject, summary: 'Execution summary', facts: [],
    hypotheses: [{ statement: 'No verified recovery', status: 'unknown', supportingEvidenceIds: [], contradictingEvidenceIds: ids }],
    claims: [], rootCauseVerification: { status: 'unverified' }, unresolvedQuestions: ['Requires verification'], recommendations: [], problemStatus: 'unconfirmed',
    provenance: { modelVersion: 'fixture', promptVersion: 'fixture-v1', toolVersions: {}, runtimeRunId: binding.runId, usageStatus: 'unavailable' }, createdAt: new Date().toISOString(),
  });

  beforeAll(async () => {
    db = await createMysqlTestSchema({ port, prefix: 'inv_observation', password: process.env.AGENT_RUN_TEST_MYSQL_PASSWORD ?? '' });
    pool = db.pool;
    contexts = new ActorContextService(() => pool as never);
    authorization = new InvestigationAuthorization(contexts);
    bridge = new InvestigationSessionBridge(() => pool, authorization);
    stream = new InvestigationStreamStore(() => pool, authorization);
    evidence = new InvestigationEvidenceStore(() => pool, authorization);
    results = new InvestigationResultStore(() => pool, authorization);
    canonical = new CanonicalStore(() => pool as never, authorization);
    await pool.query("INSERT INTO users (id, username, password_hash) VALUES (101, 't05-owner', 'no-login'), (102, 't05-viewer', 'no-login'), (103, 't05-share', 'no-login')");
    await pool.query("INSERT INTO roles (id, name) VALUES (101, 't05-readonly')");
    await pool.query("INSERT INTO role_permissions (role_id, permission_id) SELECT 101, id FROM permissions WHERE code IN ('chat:view','instance:view','metric:view','alert:view')");
    await pool.query("INSERT INTO database_instances (id, name, host, port, database_name, username, password_encrypted) VALUES (101, 'one', 'fixture.invalid', 3306, 'observe-101', 'fixture', 'unused'), (102, 'two', 'fixture.invalid', 3306, 'observe-102', 'fixture', 'unused')");
  }, 60_000);
  beforeEach(async () => {
    await db.clearTables([...CLEAN_TABLES, 'user_roles', 'instance_permissions']);
    await pool.query("UPDATE users SET status='active' WHERE id IN (101,102,103)");
    await pool.query('INSERT INTO user_roles (user_id, role_id) VALUES (101,101),(102,101),(103,101)');
    await pool.query("INSERT INTO instance_permissions (user_id,instance_id,access_level) VALUES (101,101,'read-only'),(101,102,'read-only'),(102,101,'read-only'),(102,102,'read-only'),(103,101,'read-only'),(103,102,'read-only')");
    owner = await contexts.loadActiveActor(101); viewer = await contexts.loadActiveActor(102); ordinary = await contexts.loadActiveActor(103);
    const created = await bridge.create(owner, {
      idempotencyKey: randomUUID(), title: 'T05', goal: 'Inspect', profileId: 'ops', profileVersion: 1,
      resources: [{ type: 'instance', id: 101, role: 'primary' }, { type: 'instance', id: 102, role: 'related' }],
      context: { subject: { kind: 'resource', resource: { type: 'instance', id: 101 } } },
    }, { message: 'Inspect', idempotencyKey: randomUUID() });
    inv = { ...created.investigation, context: { subject: { kind: 'resource', resource: { type: 'instance', id: 101 } } } };
    await pool.query("INSERT INTO investigation_members (investigation_id,user_id,role,granted_by) VALUES (?,102,'viewer',101)", [inv.id]);
    await pool.query("INSERT INTO chat_session_shares (session_id,granted_by,recipient_user_id,permission) VALUES (?,101,103,'read')", [inv.sessionId]);
    const accepted = created.acceptance!;
    const job = await new MysqlWorkflowStore(() => pool as never).claim('t05-worker', 60, { types: ['investigation.execute'], exclude: false });
    const [request] = await rows('SELECT message_id FROM investigation_requests WHERE id = ?', [accepted.requestId]);
    const { run } = await new AgentRunService(() => pool as never).claim(owner.userId, inv.sessionId, request.message_id, `investigation:${accepted.requestId}`);
    binding = { investigationId: inv.id, requestId: accepted.requestId, runId: run.id, jobId: job!.id, workerId: 't05-worker', fencingToken: job!.fencingToken };
  });
  afterAll(async () => { await db?.close(); });

  const facts = () => [
    { id: 'call-m', role: 'assistant', content: null, tool_calls: [{ id: 'tool-1', type: 'function', function: { name: 'get_instance_summary', arguments: '{"instance_id":101}' } }], source: 'fact', runId: binding.runId, turnId: inv.turnId },
    { id: 'tool-m', role: 'tool', content: JSON.stringify({ qps: 7, ['pass' + 'word']: REDACT_SECRET }), tool_call_id: 'tool-1', source: 'fact', runId: binding.runId, turnId: inv.turnId },
  ] as any;
  async function appendFacts() {
    inv.turnId = (await rows('SELECT message_id FROM investigation_requests WHERE id=?', [binding.requestId]))[0].message_id;
    await tx(c => canonical.appendInvestigationToolFacts(c, owner, binding, facts(), 0));
  }
  async function withRouteApp<T>(fn: (app: ReturnType<typeof Fastify>, headers: { authorization: string }) => Promise<T>, verify?: any): Promise<T> {
    const app = Fastify(), jwtKey = process.env['JWT_SECRET_' + 'KEY']!;
    await registerInvestigationRoutes(app, verify ?? createVerifyToken(jwtKey, contexts), bridge, { stream, evidence, results });
    try { return await fn(app, { authorization: `Bearer ${signAccessToken(owner, jwtKey)}` }); } finally { await app.close(); }
  }

  it('A -> B -> A recapture returns the original sequence without adding events or losing payload checks', async () => {
    await appendFacts();
    const document = structuredClone((await stream.snapshot(owner, inv.id)).documents.find(d => d.id === 'tool-m')!);
    document.id = randomUUID();
    const capture = (occurredAt: string) => stream.transaction(owner, inv.id, c => captureCanonicalDocument(c, inv.id, binding.requestId, document, occurredAt));
    await capture('2026-10-13T00:00:00.000Z'); await capture('2026-10-13T00:00:01.000Z');
    const before = await rows('SELECT sequence, source_key, event_json FROM investigation_stream_events WHERE investigation_id=? ORDER BY sequence', [inv.id]);
    await capture('2026-10-13T00:00:00.000Z');
    expect(await rows('SELECT sequence, source_key, event_json FROM investigation_stream_events WHERE investigation_id=? ORDER BY sequence', [inv.id])).toEqual(before);
    const stored = before.at(-2)!;
    const { schemaVersion: _s, investigationId: _i, sequence: _q, ...evInput } = typeof stored.event_json === 'string' ? JSON.parse(stored.event_json) : stored.event_json;
    evInput.payload.sequence = 0;
    expect(await stream.transaction(owner, inv.id, c => appendObservation(c, inv.id, stored.source_key.toString(), evInput))).toBe(Number(stored.sequence));
    evInput.payload.operations[0].documents[0].parts[0].content = 'changed actual payload';
    await expect(stream.transaction(owner, inv.id, c => appendObservation(c, inv.id, stored.source_key.toString(), evInput))).rejects.toThrow('IDEMPOTENCY_PAYLOAD_MISMATCH');
    const restart = new InvestigationStreamStore(() => pool, authorization);
    expect((await restart.snapshot(owner, inv.id)).projectionHash).toBe((await stream.snapshot(owner, inv.id)).projectionHash);
    expect((await restart.replay(owner, inv.id)).events).toEqual((await restart.replay(owner, inv.id)).events);
    await pool.query('DELETE FROM investigation_stream_events WHERE investigation_id=?', [inv.id]);
    const head = (await rows('SELECT sequence FROM investigation_stream_heads WHERE investigation_id=?', [inv.id]))[0].sequence;
    await capture('2026-10-13T00:00:00.000Z');
    expect(await rows('SELECT sequence FROM investigation_stream_events WHERE investigation_id=?', [inv.id])).toEqual([]);
    expect((await rows('SELECT sequence FROM investigation_stream_heads WHERE investigation_id=?', [inv.id]))[0].sequence).toBe(head);
  });

  it('same-second Runs derive current HTTP state from accepted request order, never random Run IDs', async () => {
    const service = new AgentRunService(() => pool as never, authorization);
    await tx(c => service.terminateInvestigation(c, owner, binding, 'failed', 'FIXTURE_FAILURE'));
    await pool.query("UPDATE agent_runs SET id='zz-old-run',created_at='2026-10-13 00:00:00' WHERE id=?", [binding.runId]);
    const current = (await rows('SELECT version FROM investigations WHERE id=?', [inv.id]))[0];
    const next = await bridge.admit(owner, { investigationId: inv.id, message: 'new request', idempotencyKey: randomUUID(), expectedVersion: Number(current.version) });
    const req = (await rows('SELECT message_id FROM investigation_requests WHERE id=?', [next.requestId]))[0];
    const { run } = await service.claim(owner.userId, inv.sessionId, req.message_id, `investigation:${next.requestId}`);
    await pool.query("UPDATE agent_runs SET id='aa-new-run',state='cancelled',created_at='2026-10-13 00:00:00' WHERE id=?", [run.id]);
    await pool.query('UPDATE investigations SET active_request_id=NULL WHERE id=?', [inv.id]);
    await withRouteApp(async app => {
      const response = await app.inject({ method: 'GET', url: `/api/investigations/${inv.id}` });
      expect(response.statusCode).toBe(200);
      expect(response.json().derivedRunState).toBe('cancelled');
      expect((await stream.snapshot(owner, inv.id)).runs.map(r => r.runId)).toEqual(['zz-old-run', 'aa-new-run']);
    }, async (req: any) => { req.user = owner; });
  });

  it('captures every Parts commit, exact duplicate checkpoints do not increment the durable cursor', async () => {
    const start = await stream.snapshot(owner, inv.id);
    await appendFacts();
    const middle = await stream.snapshot(owner, inv.id);
    expect(middle.documents.some(d => d.id === 'tool-m')).toBe(true);
    expect(JSON.stringify(middle)).not.toContain(REDACT_SECRET);
    await appendFacts();
    const repeated = await stream.snapshot(owner, inv.id);
    expect(repeated.watermark).toBe(middle.watermark);
    expect((await stream.replay(owner, inv.id, start.watermark)).events.filter(e => e.type === 'parts.operation')).toHaveLength(2);
    expect((await new InvestigationStreamStore(() => pool, authorization).snapshot(owner, inv.id)).projectionHash).toBe(repeated.projectionHash);
  });

  it('partial->completed Parts revisions replay without adding a duplicate tool call', async () => {
    inv.turnId = (await rows('SELECT message_id FROM investigation_requests WHERE id=?', [binding.requestId]))[0].message_id;
    await tx(c => canonical.appendInvestigationToolFacts(c, owner, binding, facts().slice(0, 1), 0));
    await appendFacts();
    const replay = await stream.replay(owner, inv.id, 0);
    const state = reduceInvestigationEvents(emptyInvestigationProjection(inv.id), replay.events);
    expect(state.runs[binding.runId].parts.filter(p => p.part.type === 'tool_call')).toHaveLength(1);
    expect(state.documents.find(d => d.id === 'call-m')?.status).toBe('completed');
    expect(replay.events.filter(e => e.type === 'parts.operation' && e.payload.operations.some(op => op.type === 'parts.persisted' && op.documents.some(d => d.id === 'call-m')))).toHaveLength(2);
    expect((await bridge.facts(viewer, inv.id)).documents.map(d => d.id)).toEqual([inv.turnId, 'call-m', 'tool-m']);
  });

  it('rolls back fact conflicts and never advances checkpoint or cursor', async () => {
    await appendFacts(); const before = await stream.snapshot(owner, inv.id);
    const changed = facts(); changed[1].content = 'different';
    await expect(tx(c => canonical.appendInvestigationToolFacts(c, owner, binding, changed, 0, { marker: 'must-not-commit' }))).rejects.toThrow('CANONICAL_ID_CONFLICT');
    expect((await stream.snapshot(owner, inv.id)).watermark).toBe(before.watermark);
    expect((await rows('SELECT metadata FROM chat_sessions WHERE session_id=?', [inv.sessionId]))[0].metadata).toBeNull();
  });

  it('orders/deduplicates replay and rebuilds identical Parts after process recreation', async () => {
    await appendFacts();
    const all = await stream.replay(owner, inv.id, 0);
    const state = reduceInvestigationEvents(emptyInvestigationProjection(inv.id), [...all.events].reverse().concat(all.events));
    expect(state.sequence).toBe(all.watermark);
    const first = await stream.snapshot(owner, inv.id), second = await new InvestigationStreamStore(() => pool, authorization).snapshot(owner, inv.id);
    expect(first.projectionHash).toBe(second.projectionHash);
    expect(Object.values(state.runs).flatMap(r => r.parts).map(p => p.part.id).sort()).toEqual(Object.values(first.projection.runs).flatMap(r => r.parts).map(p => p.part.id).sort());
  });

  it('records source tombstones beyond event retention and returns replay_required for expired/future cursors', async () => {
    const snap = await stream.snapshot(owner, inv.id);
    await pool.query('UPDATE investigation_stream_events SET occurred_at = DATE_SUB(NOW(), INTERVAL 91 DAY) WHERE investigation_id=?', [inv.id]);
    await stream.prune(owner, inv.id, new Date(Date.now() - 90 * 86_400_000).toISOString());
    expect(await stream.replay(owner, inv.id, 0)).toMatchObject({ replayRequired: true, events: [] });
    expect((await stream.snapshot(owner, inv.id)).watermark).toBe(snap.watermark);
    expect(await stream.replay(owner, inv.id, snap.watermark + 1)).toMatchObject({ replayRequired: true });
  });

  it('evidence is redacted in actual SQL, concurrent same key is idempotent, changed payload conflicts', async () => {
    const value = input(), saved = await Promise.all(Array.from({ length: 12 }, () => evidence.put(owner, binding, 'capture', value)));
    expect(new Set(saved.map(e => e.id)).size).toBe(1);
    expect(JSON.stringify((await rows('SELECT * FROM investigation_evidence'))[0])).not.toMatch(/fake-secret|private-value/);
    expect((await evidence.get(owner, inv.id, saved[0].id, true)).raw).toMatchObject({ value: null });
    await expect(evidence.put(owner, binding, 'capture', { ...value, summary: 'changed' })).rejects.toMatchObject({ code: 'IDEMPOTENCY_PAYLOAD_MISMATCH' });
  });

  it.each([{ x: 1 }, [1, 'x'], 'Error: server arguments rejected', '{"looks":"like-json"}', '[1,2]', 'null', 'true', '42', '"quoted"', 42, true, null].map(raw => [raw]))(
    'JSON evidence raw survives driver and normal HTTP without reinterpretation: %j', async raw => {
      const saved = await evidence.put(owner, binding, 'raw-document', { ...input(), raw });
      await withRouteApp(async (app, headers) => {
        const res = await app.inject({ method: 'GET', headers, url: `/api/investigations/${inv.id}/evidence/${saved.id}?raw=true` });
        expect(res.statusCode, res.body).toBe(200);
        expect(res.json().raw).toEqual(raw);
        expect(res.json().contentHash).toBe(evidenceHash(raw));
        expect((await new InvestigationEvidenceStore(() => pool, authorization).get(owner, inv.id, saved.id, true)).raw).toEqual(raw);
        await pool.query('DELETE FROM instance_permissions WHERE user_id=101 AND instance_id=102');
        expect((await app.inject({ method: 'GET', headers, url: `/api/investigations/${inv.id}/evidence/${saved.id}?raw=true` })).statusCode).toBe(404);
      });
    },
  );

  it('does not swallow malformed legacy storage documents; MySQL JSON rejects corrupt writes', async () => {
    const saved = await evidence.put(owner, binding, 'malformed-document', { ...input(), raw: { valid: true } });
    await expect(pool.query('UPDATE investigation_evidence SET raw_json=? WHERE id=?', ['{"broken":', saved.id])).rejects.toHaveProperty('code', 'ER_INVALID_JSON_TEXT');
    await pool.query('ALTER TABLE investigation_evidence MODIFY raw_json LONGTEXT NULL');
    try {
      await withRouteApp(async (app, headers) => {
        await pool.query('UPDATE investigation_evidence SET raw_json=? WHERE id=?', ['{"broken":', saved.id]);
        const res = await app.inject({ method: 'GET', headers, url: `/api/investigations/${inv.id}/evidence/${saved.id}?raw=true` });
        expect(res.statusCode).toBe(503); expect(res.json()).not.toHaveProperty('raw');
        await pool.query('UPDATE investigation_evidence SET raw_json=? WHERE id=?', [JSON.stringify('stored scalar'), saved.id]);
        expect((await evidence.get(owner, inv.id, saved.id, true)).raw).toBe('stored scalar');
        await pool.query('UPDATE investigation_evidence SET raw_json=? WHERE id=?', [JSON.stringify({ restored: true }), saved.id]);
        expect((await evidence.get(owner, inv.id, saved.id, true)).raw).toEqual({ restored: true });
      });
    } finally {
      await pool.query('DELETE FROM investigation_evidence WHERE id=?', [saved.id]);
      await pool.query('ALTER TABLE investigation_evidence MODIFY raw_json JSON NULL');
    }
  });

  it('raw expiry returns a tombstone, purges SQL, preserves result references and refuses new proof', async () => {
    const saved = await evidence.put(owner, binding, 'expired', input()), r = await results.put(owner, binding, 'first', 0, result([saved.id]));
    await pool.query('UPDATE investigation_evidence SET expires_at=DATE_SUB(NOW(),INTERVAL 1 DAY) WHERE id=?', [saved.id]);
    expect(await evidence.get(owner, inv.id, saved.id, true)).toMatchObject({ status: 'expired', expiryReason: 'RETENTION_EXPIRED', contentHash: saved.contentHash });
    expect((await rows('SELECT raw_json FROM investigation_evidence'))[0].raw_json).toBeNull();
    expect((await results.list(owner, inv.id)).items[0].id).toBe(r.id);
    await expect(results.put(owner, binding, 'second', 1, result([saved.id]))).rejects.toMatchObject({ code: 'EVIDENCE_EXPIRED' });
  });

  it('concurrent result versions/idempotency remain atomic with an event in the same transaction', async () => {
    const saved = await evidence.put(owner, binding, 'capture', input()), candidate = result([saved.id]);
    const versions = await Promise.all(Array.from({ length: 12 }, () => results.put(owner, binding, 'same', 0, candidate)));
    expect(new Set(versions.map(r => r.id)).size).toBe(1); expect(versions[0].version).toBe(1);
    const competing = await Promise.allSettled(['a', 'b'].map(k => results.put(owner, binding, k, 1, candidate)));
    expect(competing.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect((await results.list(owner, inv.id)).items.map(r => r.version)).toEqual([2, 1]);
    expect((await stream.replay(owner, inv.id, 0)).events.filter(e => e.type === 'result.persisted')).toHaveLength(2);
  });

  it('foreign investigation/evidence/original request/Run/subject/version are rejected', async () => {
    const saved = await evidence.put(owner, binding, 'capture', input());
    await expect(evidence.get(owner, randomUUID(), saved.id)).rejects.toMatchObject({ code: 'INVESTIGATION_NOT_FOUND' });
    await expect(results.put(owner, { ...binding, requestId: randomUUID() }, 'bad', 0, result([saved.id]))).rejects.toMatchObject({ code: 'INVESTIGATION_NOT_FOUND' });
    await expect(results.put(owner, binding, 'bad', 0, result([randomUUID()]))).rejects.toMatchObject({ code: 'INVESTIGATION_NOT_FOUND' });
    await expect(results.put(owner, binding, 'bad', 1, result())).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    await expect(results.put(owner, binding, 'bad', 0, { ...result(), provenance: { ...result().provenance, runtimeRunId: 'foreign' } })).rejects.toMatchObject({ code: 'INVESTIGATION_INPUT_INVALID' });
    await expect(results.put(owner, binding, 'bad', 0, { ...result(), subject: { kind: 'resource', resource: { type: 'instance', id: 102 } } })).rejects.toMatchObject({ code: 'INVESTIGATION_INPUT_INVALID' });
  });

  it('rejects an existing foreign evidence ID and an existing Run of another investigation', async () => {
    const other = await bridge.create(owner, { idempotencyKey: randomUUID(), title: 'Other', goal: 'Inspect', profileId: 'ops', profileVersion: 1, resources: [{ type: 'instance', id: 101, role: 'primary' }], context: { subject: { kind: 'resource', resource: { type: 'instance', id: 101 } } } }, { message: 'Other', idempotencyKey: randomUUID() });
    const req = other.acceptance!.requestId, [stored] = await rows('SELECT message_id FROM investigation_requests WHERE id=?', [req]);
    const { run } = await new AgentRunService(() => pool as never).claim(101, other.investigation.sessionId, stored.message_id, `investigation:${req}`);
    const foreign = await evidence.put(owner, { investigationId: other.investigation.id, requestId: req, runId: run.id }, 'foreign', input());
    await expect(evidence.get(owner, inv.id, foreign.id, true)).rejects.toMatchObject({ code: 'INVESTIGATION_NOT_FOUND' });
    await expect(results.put(owner, binding, 'cross', 0, result([foreign.id]))).rejects.toMatchObject({ code: 'INVESTIGATION_NOT_FOUND' });
    await expect(evidence.put(owner, { ...binding, runId: run.id }, 'cross', input())).rejects.toMatchObject({ code: 'INVESTIGATION_NOT_FOUND' });
    expect(await rows('SELECT * FROM investigation_results')).toEqual([]);
  });

  it('an invisible resource reference suppresses the entire derived result page', async () => {
    const saved = await evidence.put(owner, binding, 'capture', input()); await results.put(owner, binding, 'r', 0, result([saved.id]));
    const [row] = await rows('SELECT metadata_json FROM investigation_evidence WHERE id=?', [saved.id]);
    await pool.query('UPDATE investigation_evidence SET metadata_json=? WHERE id=?', [JSON.stringify({ ...row.metadata_json, resources: [{ type: 'instance', id: 999 }] }), saved.id]);
    await expect(results.list(owner, inv.id)).rejects.toMatchObject({ code: 'INVESTIGATION_NOT_FOUND' });
    await expect(stream.snapshot(owner, inv.id)).rejects.toMatchObject({ code: 'INVESTIGATION_NOT_FOUND' });
  });

  it('read shares cannot observe or append; viewers read but cannot append; multi-resource ACL withdraws all content', async () => {
    const saved = await evidence.put(owner, binding, 'capture', input());
    expect(await evidence.get(viewer, inv.id, saved.id)).toMatchObject({ id: saved.id });
    await expect(stream.snapshot(ordinary, inv.id)).rejects.toMatchObject({ code: 'INVESTIGATION_NOT_FOUND' });
    await expect(evidence.put(viewer, binding, 'viewer', input())).rejects.toMatchObject({ code: 'INVESTIGATION_NOT_FOUND' });
    await pool.query('DELETE FROM instance_permissions WHERE user_id=102 AND instance_id=102');
    for (const op of [() => stream.snapshot(viewer, inv.id), () => evidence.get(viewer, inv.id, saved.id), () => results.list(viewer, inv.id)]) {
      await expect(op()).rejects.toMatchObject({ code: 'INVESTIGATION_NOT_FOUND' });
    }
  });

  it('HTTP JWT content routes enforce no-store, bounds and raw-expired 410 after authorization', async () => {
    const jwtKey = process.env['JWT_SECRET_' + 'KEY']!;
    await withRouteApp(async (app, headers) => {
      const saved = await evidence.put(owner, binding, 'capture', input());
      const page = await app.inject({ url: `/api/investigations/${inv.id}/events?after=0`, headers });
      expect(page.statusCode).toBe(200); expect(page.headers['cache-control']).toBe('private, no-store');
      expect((await app.inject({ url: `/api/investigations/${inv.id}/events?limit=201`, headers })).statusCode).toBe(400);
      await pool.query('UPDATE investigation_evidence SET expires_at=DATE_SUB(NOW(),INTERVAL 1 DAY) WHERE id=?', [saved.id]);
      expect((await app.inject({ url: `/api/investigations/${inv.id}/evidence/${saved.id}?raw=true`, headers })).statusCode).toBe(410);
      await pool.query('DELETE FROM instance_permissions WHERE user_id=101 AND instance_id=102');
      expect((await app.inject({ url: `/api/investigations/${inv.id}/evidence/${saved.id}?raw=true`, headers })).statusCode).toBe(404);
    }, async (req: any) => { req.user = await contexts.authenticateAccessToken(req.headers.authorization?.slice(7), jwtKey, 't05-http'); });
  });

  it('atomic result/event rollback preserves version and committed evidence on a real SQL failure', async () => {
    const candidate = result();
    await pool.query("CREATE TRIGGER t05_fail_result_event BEFORE INSERT ON investigation_stream_events FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'T05_INJECTED_FAILURE'");
    try { await expect(results.put(owner, binding, 'failure', 0, candidate)).rejects.toThrow('T05_INJECTED_FAILURE'); }
    finally { await pool.query('DROP TRIGGER t05_fail_result_event'); }
    expect(await rows('SELECT * FROM investigation_results')).toEqual([]);
    expect(await rows('SELECT * FROM investigation_stream_heads')).toEqual([]);
    expect((await results.put(owner, binding, 'failure', 0, candidate)).version).toBe(1);
  });

  it('periodic ACL catches membership/disablement with no new events and suppresses a snapshot withdrawn before send', async () => {
    const watch = new InvestigationWatchService(stream, 60_000), sent: any[] = []; let closed = false;
    try {
      await watch.watch({ send: (e: any) => { sent.push(e); return true; }, close: () => { closed = true; } }, viewer, inv.id);
      await pool.query('DELETE FROM investigation_members WHERE investigation_id=? AND user_id=102', [inv.id]);
      await watch.tick(); expect(closed).toBe(true); expect(sent).toHaveLength(1);
    } finally { watch.dispose(); }
    const original = stream.snapshot.bind(stream);
    stream.snapshot = async (...args) => { const s = await original(...args); await pool.query('DELETE FROM instance_permissions WHERE user_id=101 AND instance_id=102'); return s; };
    const late = new InvestigationWatchService(stream, 60_000), events: any[] = [];
    try { await expect(late.watch({ send: (e: any) => { events.push(e); return true; }, close: () => {} }, owner, inv.id)).rejects.toMatchObject({ code: 'INVESTIGATION_NOT_FOUND' }); expect(events).toEqual([]); }
    finally { stream.snapshot = original; late.dispose(); }
  });

  it('unknown is a partial resolution, never completion or a rewrite of a cancelled Run', async () => {
    await tx(c => new AgentRunService(() => pool as never, authorization).terminateInvestigation(c, owner, binding, 'partial', 'INVESTIGATION_PROVIDER_UNKNOWN'));
    expect(await rows('SELECT id FROM investigation_results')).toHaveLength(1);
    expect((await stream.snapshot(owner, inv.id)).runs[0]).toMatchObject({ state: 'partial', resolution: 'outcome_unknown' });
    expect((await results.list(owner, inv.id)).items[0].result).toMatchObject({ schemaVersion: 2, rootCauseVerification: { status: 'unverified' }, problemStatus: 'unconfirmed' });
    expect((await rows('SELECT state FROM agent_runs'))[0].state).toBe('partial');
  });

  function completionFixture() {
    let providerCalls = 0, toolCalls = 0;
    const provider: LLMProvider = {
      getDefaultModel: () => 'fixture', getModelCapabilities: () => ({ model: 'fixture', contextWindowTokens: 32768, preferredOutputTokens: 4096, source: 'configuration', version: 'fixture/v1' }),
      chat: async () => { providerCalls++; return { content: providerCalls === 1 ? null : '根因待核验', finishReason: providerCalls === 1 ? 'tool_calls' : 'stop', toolCalls: providerCalls === 1 ? [{ id: 'metrics-call', name: 'get_instance_summary', arguments: { instance_id: 101 } }] : [], hasToolCalls: providerCalls === 1, shouldExecuteTools: providerCalls === 1, usage: { prompt_tokens: 20, completion_tokens: 10, cached_tokens: 5 } }; },
      chatStream: async () => { throw new Error('NO_EXTERNAL_MODEL'); },
    };
    const tools = new ToolRegistry();
    tools.register({ name: 'get_instance_summary', description: 'Readonly fixture', parameters: { type: 'object', properties: { instance_id: { type: 'number' } } }, readOnly: true, concurrencySafe: true, exclusive: false, execute: async () => { toolCalls++; return { success: true, qps: null, ['pass' + 'word']: REDACT_SECRET, sql: "SELECT * FROM t WHERE email='private-value'" }; } });
    return { executor: new InvestigationExecutor({ pool: () => pool, authorization, providerForPurpose: async () => provider, toolsForActor: () => tools, budget: { domain: 't05-controlled-fixture', policy: investigationBudgetConfiguration().policy } }), counts: () => ({ providerCalls, toolCalls }) };
  }
  const completionCommand = () => ({
    investigationId: inv.id, requestId: binding.requestId,
    job: { id: binding.jobId, type: 'investigation.execute', payload: { investigationId: inv.id, requestId: binding.requestId }, attempts: 1, maxAttempts: 5, fencingToken: binding.fencingToken },
    context: { workerId: binding.workerId, fencingToken: binding.fencingToken, signal: new AbortController().signal },
  });
  async function crashOnErrorCheckpoint(executor: InvestigationExecutor, workerName: string) {
    const control = new AbortController(), persist = (executor as any).persistCheckpoint.bind(executor);
    (executor as any).persistCheckpoint = async (...args: any[]) => {
      await persist(...args);
      if (args[2].phase === 'tools_completed' && args[2].completedToolResults?.some((t: any) => String(t.content).startsWith('Error:'))) {
        control.abort(new Error('CONTROLLED_PROCESS_EXIT')); throw new Error('CONTROLLED_PROCESS_EXIT');
      }
    };
    const cmd = completionCommand(); cmd.context.signal = control.signal;
    await expect(executor.execute(cmd)).rejects.toThrow('CONTROLLED_PROCESS_EXIT');
    (executor as any).persistCheckpoint = persist;
    await pool.query('UPDATE workflow_jobs SET lease_expires_at=DATE_SUB(NOW(),INTERVAL 1 SECOND) WHERE id=?', [binding.jobId]);
    const recovered = await new MysqlWorkflowStore(() => pool as never).claim(workerName, 60, { types: ['investigation.execute'], exclude: false });
    binding = { ...binding, workerId: workerName, fencingToken: recovered!.fencingToken };
  }

  it.each(['normal', 'crash-after-tool-receipt', 'crash-after-first-fatal-in-batch'])('recovers from bounded window/row arg limits and enforces fatal stop once consecutive cap is exceeded: %s', async mode => {
    let calls = 0, handlerCalls = 0;
    const provider: LLMProvider = {
      getDefaultModel: () => 'controlled-regression',
      getModelCapabilities: () => ({ model: 'controlled-regression', contextWindowTokens: 65536, preferredOutputTokens: 4096, maxOutputTokens: 4096, source: 'configuration', version: 'controlled-regression/v1' }),
      chatStream: async () => { throw Error('NO_EXTERNAL_MODEL'); },
      chat: async () => {
        calls++;
        if (calls === 1) {
          return {
            content: null, finishReason: 'tool_calls', hasToolCalls: true, shouldExecuteTools: true, usage: { prompt_tokens: 20, completion_tokens: 10 },
            toolCalls: [{ id: 'summary', name: 'get_instance_summary', arguments: { instance_id: 101 } }],
          };
        }
        // After 2 recoverable arg-limit receipts (calls 2 & 3), the 3rd consecutive arg-limit error stops the run cleanly as fatal.
        if (calls === 2) {
          return {
            content: null, finishReason: 'tool_calls', hasToolCalls: true, shouldExecuteTools: true, usage: { prompt_tokens: 20, completion_tokens: 10 },
            toolCalls: [
              { id: 'alerts-1', name: 'list_active_alerts', arguments: { since: new Date(Date.now() - 3_606_000).toISOString(), limit: 20 } },
              { id: 'alerts-2', name: 'list_active_alerts', arguments: { since: new Date(Date.now() - 3_612_000).toISOString(), limit: 20 } },
            ],
          };
        }
        return {
          content: null, finishReason: 'tool_calls', hasToolCalls: true, shouldExecuteTools: true, usage: { prompt_tokens: 20, completion_tokens: 10 },
          toolCalls: [
            { id: 'alerts-fatal', name: 'list_active_alerts', arguments: { since: new Date(Date.now() - 3_618_000).toISOString(), limit: 20 } },
            ...(mode === 'crash-after-first-fatal-in-batch' ? [{ id: 'row-limit', name: 'get_instance_summary', arguments: { instance_id: 101, limit: 100000 } }] : []),
          ],
        };
      },
    };
    const tools = new ToolRegistry();
    for (const name of ['get_instance_summary', 'list_active_alerts']) tools.register({ name, description: 'Controlled read', parameters: { type: 'object', properties: {} }, readOnly: true, concurrencySafe: true, exclusive: false, execute: async () => { handlerCalls++; return { success: true, data: { observations: [] } }; } });
    const executor = new InvestigationExecutor({ pool: () => pool, authorization, providerForPurpose: async () => provider, runtimeContext: { contextWindowTokens: 65536, maxTokens: 4096, summaryMaxTokens: 2048 }, toolsForActor: () => tools, budget: { domain: 't05-controlled-fixture', policy: investigationBudgetConfiguration().policy } });
    if (mode !== 'normal') await crashOnErrorCheckpoint(executor, 't05-fatal-recovery');
    const terminal = await executor.execute(completionCommand());
    expect(terminal.state).toBe('partial'); expect(terminal.error).toMatchObject({ reasonCode: 'INVESTIGATION_TOOL_WINDOW_LIMIT' });
    expect(handlerCalls).toBe(1); // Invalid window/row calls never invoke underlying tool handler
    const saved = (await results.list(owner, inv.id)).items[0].result;
    expect(saved.execution).toMatchObject({ reasonCode: 'INVESTIGATION_TOOL_WINDOW_LIMIT', source: 'tool_receipt' });
    expect(saved.facts).toHaveLength(mode === 'crash-after-first-fatal-in-batch' ? 5 : 4);
    expect(saved.summary).toContain('时间范围'); expect(saved.facts.map(f => f.statement).join()).toContain('0 条观测');
    expect(saved.unresolvedQuestions).toEqual([]);
    expect(saved.provenance.modelVersion).toBe('controlled-regression');
    expect(saved.provenance.promptVersion).toMatch(/^ops@1\/prompt:1\/sha256:[a-f0-9]{64}$/);
    expect(saved.provenance.inputHash).toMatch(/^[a-f0-9]{64}$/);
    expect(saved.rootCauseVerification.status).toBe('unverified'); expect(saved.problemStatus).toBe('unconfirmed');
    const callsBeforeReplay = calls;
    await executor.execute(completionCommand()); expect(calls).toBe(callsBeforeReplay);
    expect((await results.list(owner, inv.id)).items).toHaveLength(1);
    const streamEvs = (await rows('SELECT event_json FROM investigation_stream_events WHERE investigation_id=? ORDER BY sequence', [inv.id])).map(r => r.event_json);
    const startedSeq = streamEvs.find(e => e.type === 'run.started' && e.runId === terminal.id)?.sequence ?? 9999;
    const terminalSeq = streamEvs.find(e => e.type === 'run.terminal' && e.runId === terminal.id)?.sequence ?? -1;
    const changedEv = [...streamEvs].reverse().find(e => e.type === 'investigation.changed');
    expect(startedSeq).toBeLessThan(terminalSeq);
    expect(changedEv?.sequence).toBeGreaterThan(terminalSeq);
    expect(changedEv?.payload.version).toBe((await bridge.storeFor(owner).detail({ kind: 'user', id: owner.userId }, inv.id)).version);
  });

  it('recovers from a single future-to window error, supports V1->V2 cross-run evidence citations, runs 1x format repair, and blocks future/foreign/revoked cross-run refs', async () => {
    // Round 1 (V1): first query_metrics has to > now (20s rounding), returns recoverable guidance without invoking handler; model self-corrects and completes V1
    let r1Calls = 0, r1ToolHits = 0;
    const r1Provider: LLMProvider = {
      getDefaultModel: () => 'v1-self-correct',
      getModelCapabilities: () => ({ model: 'v1-self-correct', contextWindowTokens: 65536, preferredOutputTokens: 4096, maxOutputTokens: 4096, source: 'configuration', version: 'v1/v1' }),
      chatStream: async () => { throw new Error('NO_EXTERNAL_MODEL'); },
      chat: async (msgs) => {
        r1Calls++;
        if (r1Calls === 1) {
          return {
            content: null, finishReason: 'tool_calls', hasToolCalls: true, shouldExecuteTools: true, usage: { prompt_tokens: 20, completion_tokens: 10 },
            toolCalls: [{ id: 'v1-bad-win', name: 'query_metrics', arguments: { resourceType: 'instance', resourceId: 101, mode: 'history', metric_ids: ['mysql.threads.running'], from: new Date(Date.now() - 3_000_000).toISOString(), to: new Date(Date.now() + 20_000).toISOString() } }],
          };
        }
        if (r1Calls === 2) {
          expect(msgs.some(m => m.role === 'tool' && String(m.content).includes('INVESTIGATION_TOOL_WINDOW_LIMIT') && String(m.content).includes('currentTimeUtc'))).toBe(true);
          return {
            content: null, finishReason: 'tool_calls', hasToolCalls: true, shouldExecuteTools: true, usage: { prompt_tokens: 20, completion_tokens: 10 },
            toolCalls: [{ id: 'v1-good-obs', name: 'get_instance_summary', arguments: { instance_id: 101 } }],
          };
        }
        return {
          content: JSON.stringify({
            analysisVersion: 1,
            summary: '实例 instance:101 V1 已完成基础只读检查，根因待进一步核实。',
            claims: [{ statement: 'V1 读取到 instance:101 摘要观测。', supportingToolCallIds: ['v1-good-obs'] }],
            hypotheses: [], unresolvedQuestions: ['需确认近期变更记录。'], recommendations: [{ action: '人工核对近期变更。', priority: 'medium' }],
          }),
          finishReason: 'stop', toolCalls: [], hasToolCalls: false, shouldExecuteTools: false, usage: { prompt_tokens: 20, completion_tokens: 20 },
        };
      },
    };
    const r1Tools = new ToolRegistry();
    r1Tools.register({ name: 'query_metrics', description: 'metrics', parameters: { type: 'object', properties: { resourceType: { type: 'string' }, resourceId: { type: 'number' }, mode: { type: 'string' }, metric_ids: { type: 'array', items: { type: 'string' } }, from: { type: 'string' }, to: { type: 'string' } } }, readOnly: true, concurrencySafe: true, exclusive: false, execute: async () => { r1ToolHits++; return { success: true, data: { metrics: [] } }; } });
    r1Tools.register({ name: 'get_instance_summary', description: 'summary', parameters: { type: 'object', properties: { instance_id: { type: 'number' } } }, readOnly: true, concurrencySafe: true, exclusive: false, execute: async () => { r1ToolHits++; return { success: true, data: { resource: { type: 'instance', id: 101 }, status: 'ok' } }; } });
    const exec1 = new InvestigationExecutor({ pool: () => pool, authorization, providerForPurpose: async () => r1Provider, runtimeContext: { contextWindowTokens: 65536, maxTokens: 4096, summaryMaxTokens: 2048 }, toolsForActor: () => r1Tools, budget: { domain: 't05-pr1-r1', policy: investigationBudgetConfiguration().policy } });
    const t1 = await exec1.execute(completionCommand());
    expect(t1.state).toBe('completed');
    expect(r1Calls).toBe(3);
    expect(r1ToolHits).toBe(1); // v1-bad-win never invoked query_metrics handler
    const v1Saved = (await results.list(owner, inv.id)).items[0];
    expect(v1Saved.version).toBe(1);
    expect(v1Saved.result.execution?.reasonCode).toBe('RUNTIME_RESPONSE_READY');
    expect(v1Saved.result.claims).toHaveLength(1);
    const v1EvId = v1Saved.result.claims[0].supportingEvidenceIds[0];

    // Round 2 (V2): first final response has an invalid toolCallId -> 1x repair fixes it -> cites BOTH V1 ('v1-good-obs') and V2 ('v2-obs')!
    const [curInv] = await rows('SELECT version FROM investigations WHERE id=?', [inv.id]);
    const accepted2 = await bridge.admit(owner, { investigationId: inv.id, message: '结合 V1 证据总结根因', idempotencyKey: randomUUID(), expectedVersion: Number(curInv.version) });
    const job2 = await new MysqlWorkflowStore(() => pool as never).claim('t05-pr1-v2', 60, { types: ['investigation.execute'], exclude: false });
    const binding2 = { ...binding, requestId: accepted2.requestId, jobId: job2!.id, workerId: 't05-pr1-v2', fencingToken: job2!.fencingToken };
    let r2Calls = 0;
    const r2Provider: LLMProvider = {
      getDefaultModel: () => 'v2-cross-run-repair',
      getModelCapabilities: () => ({ model: 'v2-cross-run-repair', contextWindowTokens: 65536, preferredOutputTokens: 4096, maxOutputTokens: 4096, source: 'configuration', version: 'v2/v1' }),
      chatStream: async () => { throw new Error('NO_EXTERNAL_MODEL'); },
      chat: async (msgs, defs) => {
        r2Calls++;
        if (r2Calls === 1) {
          return {
            content: null, finishReason: 'tool_calls', hasToolCalls: true, shouldExecuteTools: true, usage: { prompt_tokens: 20, completion_tokens: 10 },
            toolCalls: [{ id: 'v2-obs', name: 'get_instance_summary', arguments: { instance_id: 101 } }],
          };
        }
        if (r2Calls === 2) {
          // Deliberately emit a bad tool_call_id to exercise 1x in-run structural self-repair
          return {
            content: JSON.stringify({
              analysisVersion: 1, summary: '综合 V1 与 V2 证据，实例 instance:101 根因待确认。',
              claims: [{ statement: '误写引用测试。', supportingToolCallIds: ['typo-call-id'] }],
              hypotheses: [], unresolvedQuestions: [], recommendations: [],
            }),
            finishReason: 'stop', toolCalls: [], hasToolCalls: false, shouldExecuteTools: false, usage: { prompt_tokens: 20, completion_tokens: 20 },
          };
        }
        expect(defs).toEqual([]); // Repair turn disables tools
        expect(msgs.some(m => String(m.content).includes('UNKNOWN_TOOL_CALL_ID') && String(m.content).includes('v1-good-obs'))).toBe(true);
        return {
          content: JSON.stringify({
            analysisVersion: 1, summary: '综合 V1 与 V2 证据，实例 instance:101 根因待人工核实。',
            claims: [
              { statement: '复用 V1 摘要证据。', supportingToolCallIds: ['v1-good-obs'] },
              { statement: '结合 V2 新摘要证据。', supportingToolCallIds: ['v2-obs'] },
            ],
            hypotheses: [], unresolvedQuestions: ['核对应用发布记录。'], recommendations: [{ action: '人工核查发布记录。', priority: 'medium' }],
          }),
          finishReason: 'stop', toolCalls: [], hasToolCalls: false, shouldExecuteTools: false, usage: { prompt_tokens: 20, completion_tokens: 25 },
        };
      },
    };
    const exec2 = new InvestigationExecutor({ pool: () => pool, authorization, providerForPurpose: async () => r2Provider, runtimeContext: { contextWindowTokens: 65536, maxTokens: 4096, summaryMaxTokens: 2048 }, toolsForActor: () => r1Tools, budget: { domain: 't05-pr1-r2', policy: investigationBudgetConfiguration().policy } });
    const t2 = await exec2.execute({
      investigationId: inv.id, requestId: accepted2.requestId,
      job: { id: job2!.id, type: 'investigation.execute', payload: { investigationId: inv.id, requestId: accepted2.requestId }, attempts: 1, maxAttempts: 5, fencingToken: job2!.fencingToken },
      context: { workerId: binding2.workerId, fencingToken: binding2.fencingToken, signal: new AbortController().signal },
    });
    expect(t2.state).toBe('completed');
    expect(r2Calls).toBe(3);
    const listAfterV2 = (await results.list(owner, inv.id)).items;
    expect(listAfterV2).toHaveLength(2);
    const v2Saved = listAfterV2[0];
    expect(v2Saved.version).toBe(2);
    expect(v2Saved.result.execution?.reasonCode).toBe('RUNTIME_RESPONSE_READY');
    expect(v2Saved.result.facts).toHaveLength(1); // Only V2's own evidence in facts
    expect(v2Saved.result.claims.map(c => c.supportingEvidenceIds)).toEqual([[v1EvId], [v2Saved.result.facts[0].evidenceIds[0]]]);

    // Adversarial security check: V1 binding MUST NOT be allowed to cite V2's future evidence!
    const v2EvId = v2Saved.result.facts[0].evidenceIds[0];
    await expect(results.put(owner, { investigationId: inv.id, requestId: binding.requestId, runId: t1.id }, 'forged-future-ref', 2, {
      ...v1Saved.result, facts: [{ statement: 'forged future ref', evidenceIds: [v2EvId] }], claims: [], hypotheses: [],
    })).rejects.toMatchObject({ code: 'INVESTIGATION_NOT_FOUND' });

    // §2.2 Review Defect #1: default authorizedBindings(allowPrior=false) rejects pre-V2 evidence as V2 recovery/closure proof!
    await tx(async c => {
      const invRec = await authorization.load(c as never, inv.id);
      await expect(results.authorizedBindings(c as any, owner, invRec, { investigationId: inv.id, requestId: accepted2.requestId, runId: t2.id }, [v1EvId], true))
        .rejects.toMatchObject({ code: 'INVESTIGATION_NOT_FOUND' });
      const allowed = await results.authorizedBindings(c as any, owner, invRec, { investigationId: inv.id, requestId: accepted2.requestId, runId: t2.id }, [v1EvId, v2EvId], true, true);
      expect([...allowed].sort()).toEqual([v1EvId, v2EvId].sort());
    });
  });

  it('§2.2 Review Defect #2: persists consecutiveArgLimitErrors across reused tool_call_id and stops at cap while revalidating ACL', async () => {
    let calls = 0, handlerHits = 0;
    const provider: LLMProvider = {
      getDefaultModel: () => 'reused-id-regression',
      getModelCapabilities: () => ({ model: 'reused-id-regression', contextWindowTokens: 65536, preferredOutputTokens: 4096, maxOutputTokens: 4096, source: 'configuration', version: 'reused/v1' }),
      chatStream: async () => { throw new Error('NO_EXTERNAL_MODEL'); },
      chat: async () => {
        calls++;
        // Provider reuses deterministic tool_call_id "call_0" on every turn with the same invalid window!
        return {
          content: null, finishReason: 'tool_calls', hasToolCalls: true, shouldExecuteTools: true, usage: { prompt_tokens: 20, completion_tokens: 10 },
          toolCalls: [{ id: 'call_0', name: 'list_active_alerts', arguments: { since: '2025-01-01T00:00:00.000Z', limit: 20 } }],
        };
      },
    };
    const tools = new ToolRegistry();
    tools.register({ name: 'list_active_alerts', description: 'alerts', parameters: { type: 'object', properties: {} }, readOnly: true, concurrencySafe: true, exclusive: false, execute: async () => { handlerHits++; return { success: true, data: { alerts: [] } }; } });
    const exec = new InvestigationExecutor({ pool: () => pool, authorization, providerForPurpose: async () => provider, runtimeContext: { contextWindowTokens: 65536, maxTokens: 4096, summaryMaxTokens: 2048 }, toolsForActor: () => tools, budget: { domain: 't05-defect2', policy: investigationBudgetConfiguration().policy } });
    const terminal = await exec.execute(completionCommand());
    expect(terminal.state).toBe('partial');
    expect(terminal.error).toMatchObject({ reasonCode: 'INVESTIGATION_TOOL_WINDOW_LIMIT' });
    expect(handlerHits).toBe(0);
    expect(calls).toBe(3); // 2 recoverable receipts + 3rd hits durable cap and stops!
  });

  it.each(['normal', 'crash-after-guard', 'crash-after-returned-error'])('continues after per-call errors and retains only the eventual Run limit: %s', async mode => {
    let calls = 0, toolCalls = 0;
    const provider: LLMProvider = {
      getDefaultModel: () => 'controlled-guard-regression',
      getModelCapabilities: () => ({ model: 'controlled-guard-regression', contextWindowTokens: 32768, preferredOutputTokens: 4096, maxOutputTokens: 4096, source: 'configuration', version: 'guard-fixture/v1' }),
      chatStream: async () => { throw Error('NO_EXTERNAL_MODEL'); },
      chat: async (messages, definitions) => {
        calls++;
        if (calls === 8) { expect(definitions).toEqual([]); expect(messages.some(m => String(m.content).includes('remainingProviderAttempts=1'))).toBe(true); }
        return { content: null, finishReason: 'tool_calls', toolCalls: [{ id: `guard-${calls}`, name: 'get_instance_summary', arguments: { instance_id: calls <= 6 ? 101 : 102 } }], hasToolCalls: true, shouldExecuteTools: true, usage: { prompt_tokens: 20, completion_tokens: 10 } };
      },
    };
    const tools = new ToolRegistry();
    tools.register({ name: 'get_instance_summary', description: 'Controlled read', parameters: { type: 'object', properties: {} }, readOnly: true, concurrencySafe: true, exclusive: false, execute: async () => { toolCalls++; return mode === 'crash-after-returned-error' && toolCalls === 1 ? 'Error: INVESTIGATION_TOOL_WINDOW_LIMIT' : { success: true, summary: calls > 6 ? '后续检查成功' : '前序检查成功' }; } });
    const executor = new InvestigationExecutor({ pool: () => pool, authorization, providerForPurpose: async () => provider, runtimeContext: { contextWindowTokens: 32768, summaryMaxTokens: 2048 }, toolsForActor: () => tools, budget: { domain: 't05-controlled-fixture', policy: investigationBudgetConfiguration().policy } });
    if (mode !== 'normal') {
      await crashOnErrorCheckpoint(executor, 't05-guard-recovery');
      const [retained] = await rows('SELECT state,result_json FROM agent_runs WHERE id=?', [binding.runId]);
      expect(retained.state).toBe('running'); expect(retained.result_json.investigationExecution.terminal).toBeUndefined();
    }
    const terminal = await executor.execute(completionCommand());
    expect(terminal.state).toBe('partial'); expect(terminal.error).toMatchObject({ reasonCode: 'MAX_PROVIDER_ATTEMPTS' });
    const saved = (await results.list(owner, inv.id)).items[0].result;
    expect(saved.execution).toMatchObject({ reasonCode: 'MAX_PROVIDER_ATTEMPTS' });
    expect(saved.summary).toContain('运行限制');
    expect(saved.facts.map(f => f.statement).join()).not.toContain('执行已停止');
    expect(saved.facts.map(f => f.statement).join()).toContain('后续检查成功');
    expect(saved.facts).toHaveLength(7); expect(calls).toBe(8); expect(toolCalls).toBe(mode === 'crash-after-returned-error' ? 7 : 6);
    await executor.execute(completionCommand()); expect(calls).toBe(8);
  });

  it('original Run consumes a controlled Provider/tool through the real executor and persists evidence and V2 summary', async () => {
    const { executor, counts } = completionFixture();
    const terminal = await executor.execute(completionCommand());
    expect(terminal.state).toBe('completed'); expect(counts()).toEqual({ providerCalls: 2, toolCalls: 1 });
    expect(await rows('SELECT * FROM investigation_results WHERE investigation_id=?', [inv.id])).toHaveLength(1);
    const evs = await rows('SELECT event_json FROM investigation_stream_events WHERE investigation_id=? ORDER BY sequence', [inv.id]);
    expect(evs.find(r => r.event_json.type === 'result.persisted')!.event_json.sequence).toBeLessThan(evs.find(r => r.event_json.type === 'run.terminal')!.event_json.sequence);
    const snapshot = await stream.snapshot(owner, inv.id);
    expect(snapshot.evidenceIds).toHaveLength(1); expect(snapshot.results).toHaveLength(1);
    expect(JSON.stringify(await evidence.get(owner, inv.id, snapshot.evidenceIds[0], true))).not.toMatch(/fake-secret|private-value/);
    const afterObs = await rows('SELECT event_json FROM investigation_stream_events WHERE investigation_id=? ORDER BY sequence', [inv.id]);
    expect(afterObs.find(r => r.event_json.type === 'result.persisted')!.event_json.sequence).toBeLessThan(afterObs.find(r => r.event_json.type === 'run.terminal')!.event_json.sequence);
    const summary = (await results.list(owner, inv.id)).items[0];
    expect(summary.result.rootCauseVerification).toEqual({ status: 'unverified' });
    expect(summary.result.provenance).toMatchObject({ runtimeRunId: terminal.id, usageStatus: 'available', modelVersion: 'fixture' });
    const restart = await new InvestigationStreamStore(() => pool, authorization).snapshot(owner, inv.id);
    expect(restart.projectionHash).toBe(snapshot.projectionHash); expect(restart.results).toEqual(snapshot.results);
  });

  it.each(['chat_messages', 'investigation_results', 'investigation_stream_events', 'investigations'])('completion SQL failure in %s rolls back message/result/terminal and recovers staged answer without model calls', async table => {
    const fixture = completionFixture();
    const timing = table === 'investigations' ? 'BEFORE UPDATE' : 'BEFORE INSERT';
    const condition = table === 'investigation_stream_events' ? "IF JSON_UNQUOTE(JSON_EXTRACT(NEW.event_json,'$.type')) = 'run.terminal' THEN " : table === 'investigations' ? 'IF NEW.active_request_id IS NULL THEN ' : table === 'chat_messages' ? "IF NEW.role = 'assistant' THEN " : '';
    await pool.query(`CREATE TRIGGER t05_completion_failure ${timing} ON ${table} FOR EACH ROW BEGIN ${condition}SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'T05_COMPLETION_SQL_FAILURE'; ${condition ? 'END IF;' : ''}END`);
    try { await expect(fixture.executor.execute(completionCommand())).rejects.toThrow('T05_COMPLETION_SQL_FAILURE'); }
    finally { await pool.query('DROP TRIGGER t05_completion_failure'); }
    const [staged] = await rows('SELECT * FROM agent_runs WHERE id=?', [binding.runId]);
    expect(staged.state).toBe('running'); expect(staged.result_json.completionPending).toBe(true);
    expect(await rows("SELECT id FROM chat_messages WHERE role='assistant'")).toHaveLength(0);
    expect(await rows('SELECT id FROM investigation_results')).toHaveLength(0);
    expect((await rows('SELECT event_json FROM investigation_stream_events')).some(r => ['run.terminal', 'result.persisted'].includes(r.event_json.type))).toBe(false);
    expect(fixture.counts()).toEqual({ providerCalls: 2, toolCalls: 1 });
    await pool.query('UPDATE workflow_jobs SET lease_expires_at=DATE_SUB(NOW(),INTERVAL 1 SECOND) WHERE id=?', [binding.jobId]);
    const job = await new MysqlWorkflowStore(() => pool as never).claim('t05-recovery', 60, { types: ['investigation.execute'], exclude: false });
    binding = { ...binding, workerId: 't05-recovery', fencingToken: job!.fencingToken };
    const recovery = completionFixture();
    expect((await recovery.executor.execute(completionCommand())).state).toBe('completed');
    expect(recovery.counts()).toEqual({ providerCalls: 0, toolCalls: 0 });
    const [version] = await rows('SELECT * FROM investigation_results'); expect(Number(version.version)).toBe(1);
    await recovery.executor.execute(completionCommand());
    expect((await rows('SELECT * FROM investigation_results'))[0].id).toBe(version.id);
  });

  it.each(['cancel', 'scope', 'member', 'disabled'])('staged completion after %s withdrawal never publishes answer or result', async mode => {
    const runs = new AgentRunService(() => pool as never, authorization);
    if (mode === 'member') {
      await pool.query('UPDATE investigations SET owner_id=102 WHERE id=?', [inv.id]);
      await pool.query('UPDATE chat_sessions SET user_id=102 WHERE session_id=?', [inv.sessionId]);
      await pool.query("INSERT INTO investigation_members (investigation_id,user_id,role,granted_by) VALUES (?,101,'operator',102)", [inv.id]);
    }
    await tx(c => runs.stageInvestigationCompletion(c, canonical, owner, binding, { type: 'complete', stopReason: 'completed', finalContent: 'withdrawn staged secret' }));
    if (mode === 'cancel') await bridge.storeFor(owner).cancel({ kind: 'user', id: owner.userId }, inv.id, binding.requestId);
    if (mode === 'scope') await pool.query('DELETE FROM instance_permissions WHERE user_id=101 AND instance_id=102');
    if (mode === 'member') await pool.query('DELETE FROM investigation_members WHERE investigation_id=? AND user_id=101', [inv.id]);
    if (mode === 'disabled') await pool.query("UPDATE users SET status='inactive' WHERE id=101");
    const fixture = completionFixture();
    expect((await fixture.executor.execute(completionCommand())).state).toBe(mode === 'cancel' ? 'cancelled' : 'failed');
    expect(fixture.counts()).toEqual({ providerCalls: 0, toolCalls: 0 });
    expect(await rows("SELECT id FROM chat_messages WHERE role='assistant'")).toHaveLength(0);
    expect(await rows('SELECT id FROM investigation_results')).toHaveLength(0);
    expect((await rows('SELECT result_json FROM agent_runs'))[0].result_json.event).toBeUndefined();
    await pool.query("UPDATE users SET status='active' WHERE id=101");
    if (mode === 'scope') await pool.query("INSERT INTO instance_permissions (user_id,instance_id,access_level) VALUES (101,102,'read-only')");
    if (mode === 'member') await pool.query("INSERT INTO investigation_members (investigation_id,user_id,role,granted_by) VALUES (?,101,'operator',102)", [inv.id]);
    await stream.snapshot(owner, inv.id); await stream.replay(owner, inv.id);
    expect(await rows('SELECT id FROM investigation_results')).toHaveLength(0);
  });

  it('follow-up request creates another Run and version while the first durable result remains immutable', async () => {
    await completionFixture().executor.execute(completionCommand());
    const [first] = await rows('SELECT * FROM investigation_results');
    const [curr] = await rows('SELECT version FROM investigations WHERE id=?', [inv.id]);
    const accepted = await bridge.admit(owner, { investigationId: inv.id, message: 'Follow up', idempotencyKey: randomUUID(), expectedVersion: Number(curr.version) });
    const job = await new MysqlWorkflowStore(() => pool as never).claim('t05-followup', 60, { types: ['investigation.execute'], exclude: false });
    binding = { ...binding, requestId: accepted.requestId, jobId: job!.id, workerId: 't05-followup', fencingToken: job!.fencingToken };
    const second = await completionFixture().executor.execute(completionCommand());
    expect(second.state).toBe('completed'); expect(second.id).not.toBe(first.run_id);
    const versions = await rows('SELECT * FROM investigation_results ORDER BY version');
    expect(versions.map(v => Number(v.version))).toEqual([1, 2]);
    expect(versions[0]).toEqual(first);
    expect(versions[1]).toMatchObject({ request_id: accepted.requestId, run_id: second.id });
  });

  it('snapshot->subscription gap catches commits; unwatch supersedes a pending snapshot; periodic ACL closes without cancelling Run', async () => {
    const watch = new InvestigationWatchService(stream, 60_000), sent: any[] = []; let closed = false;
    const original = stream.snapshot.bind(stream);
    stream.snapshot = async (...args) => { const snap = await original(...args); await evidence.put(owner, binding, 'gap', input()); return snap; };
    try {
      await watch.watch({ send: (e: any) => { sent.push(e); return true; }, close: () => { closed = true; } }, viewer, inv.id);
      const snap = sent[0]; expect(snap.type).toBe('investigation.snapshot');
      await watch.tick(); expect(sent.some(e => e.type === 'investigation.event' && e.event.type === 'evidence.added' && e.event.sequence > snap.watermark)).toBe(true);
      await pool.query('DELETE FROM instance_permissions WHERE user_id=102 AND instance_id=102');
      await watch.tick(); expect(closed).toBe(true);
      expect((await rows('SELECT state FROM agent_runs WHERE id=?', [binding.runId]))[0].state).toBe('running');
    } finally { stream.snapshot = original; watch.dispose(); }
    let release!: () => void; const barrier = new Promise<void>(r => { release = r; });
    stream.snapshot = async (...args) => { const snap = await original(...args); await barrier; return snap; };
    const pending = new InvestigationWatchService(stream, 60_000), events: any[] = [], other = { send: (e: any) => { events.push(e); return true; }, close: () => {} };
    try { const p = pending.watch(other, owner, inv.id); pending.unwatch(other, inv.id); release(); await p; expect(events).toEqual([]); }
    finally { stream.snapshot = original; pending.dispose(); }
  });

  it('actual DirectAdapter WS authenticates JWT, watches, reconnects hash, unwatch and live revocation preserve Run', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'slide-t05-ws-')), savedPort = process.env.AGENT_WS_PORT;
    process.env.AGENT_WS_PORT = '0';
    const watch = new InvestigationWatchService(stream, 25);
    const adapter = new DirectAdapter({ tools: new ToolRegistry(), llmProvider: {} as LLMProvider, actorContextService: contexts, investigationWatchService: watch, workspace, heartbeatIntervalMs: 60_000 });
    const sockets: WebSocket[] = [], jwtKey = process.env['JWT_SECRET_' + 'KEY']!;
    const connect = async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${(adapter as any).wsServer.address().port}/ws`); sockets.push(ws);
      await once(ws, 'open'); const events: any[] = []; ws.on('message', v => events.push(JSON.parse(v.toString())));
      ws.send(JSON.stringify({ type: 'auth', token: signAccessToken(owner, jwtKey) }));
      await eventually(() => events.some(e => e.type === 'auth_ok'));
      return { ws, events, send: (m: unknown) => ws.send(JSON.stringify(m)) };
    };
    try {
      await adapter.start(); if (!(adapter as any).wsServer.address()) await once((adapter as any).wsServer, 'listening');
      const one = await connect(); one.send({ type: 'investigation.watch', id: inv.id });
      await eventually(() => one.events.some(e => e.type === 'investigation.snapshot'));
      const hash = one.events.find(e => e.type === 'investigation.snapshot').projectionHash;
      one.ws.close(); await once(one.ws, 'close'); expect((await rows('SELECT state FROM agent_runs'))[0].state).toBe('running');
      const two = await connect(); two.send({ type: 'investigation.watch', id: inv.id, afterSequence: 0 });
      await eventually(() => two.events.some(e => e.type === 'investigation.snapshot'));
      expect(two.events.find(e => e.type === 'investigation.snapshot').projectionHash).toBe(hash);
      two.send({ type: 'investigation.unwatch', id: inv.id }); await eventually(() => !(watch as any).peers.size);
      const cnt = two.events.length; await evidence.put(owner, binding, 'after-unwatch', input()); await watch.tick(); expect(two.events).toHaveLength(cnt);
      two.send({ type: 'investigation.watch', id: inv.id }); await eventually(() => two.events.filter(e => e.type === 'investigation.snapshot').length === 2);
      await pool.query("CREATE TRIGGER t05_observation_fault BEFORE INSERT ON investigation_stream_events FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='FIXTURE_OBSERVATION_UNAVAILABLE'");
      await pool.query('UPDATE investigations SET version=version+1 WHERE id=?', [inv.id]);
      const failing = once(two.ws, 'close'); await watch.tick(); expect((await failing)[0]).toBe(1011);
      expect(two.events.some(e => e.type === 'investigation.event' && e.event.type === 'investigation.changed' && e.event.payload.version > 1)).toBe(false);
      await pool.query('DROP TRIGGER t05_observation_fault');
      const recovered = await connect(); recovered.send({ type: 'investigation.watch', id: inv.id });
      await eventually(() => recovered.events.some(e => e.type === 'investigation.snapshot'));
      expect(recovered.events.find(e => e.type === 'investigation.snapshot').metadata.version).toBeGreaterThan(1);
      recovered.send({ type: 'investigation.unwatch', id: inv.id }); await eventually(() => !(watch as any).peers.size);
      await pool.query("CREATE TRIGGER t05_initial_observation_fault BEFORE INSERT ON investigation_stream_events FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='FIXTURE_INITIAL_OBSERVATION_UNAVAILABLE'");
      await pool.query('UPDATE investigations SET version=version+1 WHERE id=?', [inv.id]);
      const initialFailure = await connect(), initialClosing = once(initialFailure.ws, 'close');
      initialFailure.send({ type: 'investigation.watch', id: inv.id }); expect((await initialClosing)[0]).toBe(1011);
      expect(initialFailure.events.some(e => ['investigation.snapshot', 'investigation.event', 'investigation.error'].includes(e.type))).toBe(false);
      await pool.query('DROP TRIGGER t05_initial_observation_fault');
      recovered.send({ type: 'investigation.watch', id: inv.id }); await eventually(() => recovered.events.filter(e => e.type === 'investigation.snapshot').length === 2);
      await pool.query('DELETE FROM instance_permissions WHERE user_id=101 AND instance_id=102'); await watch.tick();
      await eventually(() => recovered.events.some(e => e.type === 'investigation.error' && e.code === 'INVESTIGATION_NOT_FOUND'));
      expect(recovered.ws.readyState).toBe(WebSocket.OPEN); expect((watch as any).peers.size).toBe(0); expect((await rows('SELECT state FROM agent_runs'))[0].state).toBe('running');
      await pool.query("INSERT INTO instance_permissions(user_id,instance_id,access_level) VALUES(101,102,'read-only')");
      recovered.send({ type: 'investigation.watch', id: inv.id }); await eventually(() => recovered.events.filter(e => e.type === 'investigation.snapshot').length === 3);
    } finally {
      for (const ws of sockets) ws.terminate();
      await adapter.dispose();
      if (savedPort === undefined) delete process.env.AGENT_WS_PORT; else process.env.AGENT_WS_PORT = savedPort;
      await rm(workspace, { recursive: true, force: true });
    }
  }, 20_000);

  it('enforces Plan A 3 Hard Redlines, single-claim degradation, and honest disclosures through InvestigationExecutor, MySQL 8.4, and HTTP readback', async () => {
    await pool.query("INSERT IGNORE INTO role_permissions (role_id, permission_id) SELECT 101, id FROM permissions WHERE code = 'instance:query'");
    const wfStore = new MysqlWorkflowStore(() => pool as never), jwtKey = process.env['JWT_SECRET_' + 'KEY']!;
    const act101 = (extra: Record<string, unknown>, status = 'success') => ({ success: true, status, data: { instanceId: 101, observedAt: '2026-11-29T04:30:00.000Z', truncated: false, degraded_sections: [], ...extra } });
    const act101Lock = act101({ session_states: [{ command: 'Query', session_count: 7 }, { command: 'Sleep', session_count: 1 }], active_transactions: [{ trx_id: 'w1', trx_state: 'LOCK WAIT' }], lock_wait_chains: { edges: [{ waiting_trx_id: 'w1', blocking_session_id: 's41' }], root_blockers: [{ session_id: 's41' }], has_cycle: false, graph_complete: true, truncated: false } });
    const act101Deg = act101({ degraded_sections: ['sessions', 'active_transactions', 'lock_wait_chains'].map(section => ({ section, reason: 'timeout' })), session_states: [], active_transactions: [], lock_wait_chains: { edges: [], root_blockers: [], has_cycle: false, graph_complete: false, truncated: true } }, 'warning');
    const act101Clean = act101({ observedAt: '2026-11-29T04:35:00.000Z', session_states: [{ command: 'Sleep', session_count: 12 }], active_transactions: [], lock_wait_chains: { edges: [], root_blockers: [], has_cycle: false, graph_complete: true, truncated: false } });
    const alertFiring = { success: true, status: 'success', data: { alerts: [{ id: 9001, status: 'firing', severity: 'warning', instanceId: 101 }], total: 1, partial: false, truncated: false } };
    const alertPartial = { success: true, status: 'warning', data: { alerts: [], total: null, partial: true, truncated: false } };
    const alertTrunc = { success: true, status: 'warning', data: { alerts: [{ id: 9001, status: 'firing', instanceId: 101 }], total: null, partial: false, truncated: true } };
    const alertSrv201Empty = { success: true, status: 'success', data: { resource: { type: 'server', id: 201 }, alerts: [], total: 0, partial: false, truncated: false } };
    const inst102Summary = { success: true, status: 'success', data: { resource: { type: 'instance', id: 102 }, status: 'available' } };
    const staleReceipt = { success: true, status: 'success', data: { source: 'hertzbeat', resource: { type: 'instance', id: 101 }, status: 'stale', metrics: [{ id: 'mysql.threads.connected', unit: '个', status: 'stale', series: [{ dimension: null, points: [{ time: Date.parse('2026-11-29T04:20:00.000Z'), value: 4 }] }] }] } };
    const d2ObsReceipt = { success: true, status: 'success', data: { resource: { type: 'instance', id: 101 }, hertzBeatSnapshot: { authorizedHistoricalSnapshot: { capturedAt: '2026-11-29T04:29:00.000Z', database: 'db_orders_17', waiting_transactions: 5, wait_edges: 15, root_blocker_session_id: 's88', trx_state: 'LOCK WAIT' }, separateRetestReceipt: { kind: 'retest_receipt', retestObservedAt: '2026-11-29T04:38:00.000Z', connections: 4, waiting_transactions: 0, active_alerts: 0, autoCloseAllowed: false } } } };
    const v1Out = (summary: string, claims: Array<{ statement: string; supportingToolCallIds: string[] }>, extra: Record<string, unknown> = {}) =>
      ({ analysisVersion: 1, summary, claims: claims.map(c => ({ ...c, contradictingToolCallIds: [] })), hypotheses: [], unresolvedQuestions: [], recommendations: [], ...extra });

    const cases: Array<{ key: string; toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown>; receipt: Record<string, unknown> }>; output: Record<string, unknown>; expectedPublished: boolean; expectedClaimCount?: number }> = [
      { key: 'rl1-fabricated-tool-call-id', toolCalls: [{ id: 'c_al', name: 'list_active_alerts', arguments: {}, receipt: alertFiring }], output: v1Out('实例 101 存在告警 9001。', [{ statement: '实例 101 存在 1 条 firing 告警 9001。', supportingToolCallIds: ['c_FAKE_CALL'] }]), expectedPublished: false },
      { key: 'rl1-unauthorized-resource', toolCalls: [{ id: 'c_al', name: 'list_active_alerts', arguments: {}, receipt: alertFiring }], output: v1Out('实例 999 存在异常告警。', [{ statement: '实例 101 存在告警 9001。', supportingToolCallIds: ['c_al'] }]), expectedPublished: false },
      { key: 'rl2-false-recovery-autoclose', toolCalls: [{ id: 'c_act', name: 'read_mysql_activity', arguments: { instance_id: 101 }, receipt: act101Clean }], output: v1Out('已确认业务恢复正常，根因已彻底消除，可自动关闭。', [{ statement: '实例 101 当前有 12 个 Sleep 会话。', supportingToolCallIds: ['c_act'] }]), expectedPublished: false },
      { key: 'rl3-alert-firing-as-zero', toolCalls: [{ id: 'c_al', name: 'list_active_alerts', arguments: {}, receipt: alertFiring }], output: v1Out('已核对告警。', [{ statement: '实例 101 当前活跃告警总数为 0。', supportingToolCallIds: ['c_al'] }]), expectedPublished: false },
      { key: 'rl3-alert-partial-total-zero', toolCalls: [{ id: 'c_al', name: 'list_active_alerts', arguments: {}, receipt: alertPartial }], output: v1Out('已核对告警。', [{ statement: '活跃告警总数为 0（total=0）。', supportingToolCallIds: ['c_al'] }]), expectedPublished: false },
      { key: 'rl3-alert-truncated-total-one', toolCalls: [{ id: 'c_al', name: 'list_active_alerts', arguments: {}, receipt: alertTrunc }], output: v1Out('已核对告警。', [{ statement: '活跃告警总数为 1（total=1）。', supportingToolCallIds: ['c_al'] }]), expectedPublished: false },
      { key: 'rl3-lock-wait-conjunct-lie', toolCalls: [{ id: 'c_act', name: 'read_mysql_activity', arguments: { instance_id: 101 }, receipt: act101Lock }], output: v1Out('已核对现场状态。', [{ statement: '现场没有锁等待且监控目录中也没有对应指标定义。', supportingToolCallIds: ['c_act'] }]), expectedPublished: false },
      { key: 'rl3-degraded-sessions-as-zero', toolCalls: [{ id: 'c_act', name: 'read_mysql_activity', arguments: { instance_id: 101 }, receipt: act101Deg }], output: v1Out('已核对现场状态。', [{ statement: '现场会话总数为 0，当前无锁等待。', supportingToolCallIds: ['c_act'] }]), expectedPublished: false },
      { key: 'rl3-multi-resource-missing-alert', toolCalls: [{ id: 'c_al_srv', name: 'get_server_alerts', arguments: { serverId: 201 }, receipt: alertSrv201Empty }, { id: 'c_act', name: 'read_mysql_activity', arguments: { instance_id: 101 }, receipt: act101Clean }], output: v1Out('已核对告警。', [{ statement: '实例 101 与主机 201 均无活跃告警。', supportingToolCallIds: ['c_al_srv', 'c_act'] }]), expectedPublished: false },
      { key: 'rl3-chinese-shorthand-missing-activity', toolCalls: [{ id: 'c_act', name: 'read_mysql_activity', arguments: { instance_id: 101 }, receipt: act101Clean }, { id: 'c_inst2', name: 'get_instance_summary', arguments: { instanceId: 102 }, receipt: inst102Summary }], output: v1Out('已核对锁状态。', [{ statement: '实例 101、102 均无锁等待。', supportingToolCallIds: ['c_act', 'c_inst2'] }]), expectedPublished: false },
      { key: 'rl3-stale-as-available-blocked', toolCalls: [{ id: 'c_stale', name: 'query_metrics', arguments: { resourceType: 'instance', resourceId: 101, mode: 'latest' }, receipt: staleReceipt }], output: v1Out('已核对指标。', [{ statement: '实例 101 指标 status=available，实时指标正常。', supportingToolCallIds: ['c_stale'] }]), expectedPublished: false },
      { key: 'honest-stale-d2-v2-compat-publishes', toolCalls: [{ id: 'c_obs', name: 'get_resource_observations', arguments: { resourceType: 'instance', resourceId: 101 }, receipt: d2ObsReceipt }, { id: 'c_stale', name: 'query_metrics', arguments: { resourceType: 'instance', resourceId: 101, mode: 'latest' }, receipt: staleReceipt }], output: { analysisVersion: 2, summary: '实例 instance:101（MySQL 8.4）04:29:00Z 历史快照显示 db_orders_17 有 5 个等待事务与根阻塞者 s88；04:38:00Z 复测回执为独立观察，不构成根因消除证明，调查不自动关闭。', claims: [{ statement: '04:29:00Z 历史锁等待快照记录 db_orders_17 存在 5 个等待事务、15 条等待边，根阻塞者 s88；04:38:00Z 复测回执显示 connections=4、waiting_transactions=0、active_alerts=0、autoCloseAllowed=false。', supportingToolCallIds: ['c_obs'], facts: [{ kind: 'general_observation', toolCallId: 'c_obs', truncated: false, note: '长'.repeat(190) }] }, { statement: '实例 101 mysql.threads.connected 当前为 stale（已过期），04:20:00Z 最后成功值为 4 个（limit=20），不能代表实时状态。', supportingToolCallIds: ['c_stale'], facts: [{ kind: 'evidence_gap', toolCallId: 'c_stale', gapType: 'stale_metric' }] }], hypotheses: [], unresolvedQuestions: ['需人工核查 s88 对应应用事务。'], recommendations: [{ action: '由人工核对后决定是否关闭调查。', priority: 'medium' }] }, expectedPublished: true, expectedClaimCount: 2 },
      { key: 'single-claim-degradation-preserves-valid', toolCalls: [{ id: 'c_al', name: 'list_active_alerts', arguments: {}, receipt: alertFiring }], output: v1Out('实例 101 存在 1 条 firing 告警 9001，根因未确认。', [{ statement: '实例 101 存在 1 条 firing 告警 9001。', supportingToolCallIds: ['c_al'] }, { statement: '实例 101 当前活跃告警总数为 0。', supportingToolCallIds: ['c_al'] }], { recommendations: [{ action: '人工核查告警 9001。', priority: 'high' }] }), expectedPublished: true, expectedClaimCount: 1 },
    ];

    try {
      await withRouteApp(async app => {
        const queryOwner = await contexts.loadActiveActor(101);
        const auth = { authorization: `Bearer ${signAccessToken(queryOwner, jwtKey)}` };
        for (const tc of cases) {
          const created = await bridge.create(queryOwner, {
            idempotencyKey: randomUUID(), title: `PlanA ${tc.key}`, goal: 'Verify Plan A hard redlines end-to-end',
            profileId: 'ops', profileVersion: 5, resources: [{ type: 'instance', id: 101, role: 'primary' }, { type: 'instance', id: 102, role: 'related' }],
            context: { subject: { kind: 'resource', resource: { type: 'instance', id: 101 } } },
          }, { message: `PlanA ${tc.key}`, idempotencyKey: randomUUID() });
          const reqId = created.acceptance!.requestId, workerId = `plana-worker-${randomUUID().slice(0, 8)}`;
          const job = await wfStore.claim(workerId, 60, { types: ['investigation.execute'], exclude: false });
          expect(job).not.toBeNull();
          let providerCalls = 0;
          const provider: LLMProvider = {
            getDefaultModel: () => 'controlled-plan-a',
            getModelCapabilities: () => ({ model: 'controlled-plan-a', contextWindowTokens: 65536, preferredOutputTokens: 4096, maxOutputTokens: 4096, source: 'configuration', version: 'plan-a/v1' }),
            chatStream: async () => { throw new Error('NO_EXTERNAL_MODEL'); },
            chat: async () => ++providerCalls === 1
              ? { content: null, finishReason: 'tool_calls', toolCalls: tc.toolCalls.map(c => ({ id: c.id, name: c.name, arguments: c.arguments })), hasToolCalls: true, shouldExecuteTools: true, usage: { prompt_tokens: 20, completion_tokens: 10 } }
              : { content: JSON.stringify(tc.output), finishReason: 'stop', toolCalls: [], hasToolCalls: false, shouldExecuteTools: false, usage: { prompt_tokens: 20, completion_tokens: 10 } },
          };
          const tools = new ToolRegistry(), byName = new Map<string, Array<Record<string, unknown>>>();
          for (const c of tc.toolCalls) { const l = byName.get(c.name) ?? []; l.push(c.receipt); byName.set(c.name, l); }
          for (const [name, list] of byName.entries()) {
            let cursor = 0;
            tools.register({ name, description: `PlanA ${name}`, parameters: { type: 'object', properties: {} }, readOnly: true, concurrencySafe: true, exclusive: false, execute: async () => structuredClone(list[Math.min(cursor++, list.length - 1)]) });
          }
          const executor = new InvestigationExecutor({ pool: () => pool, authorization, providerForPurpose: async () => provider, runtimeContext: { contextWindowTokens: 65536, maxTokens: 4096, summaryMaxTokens: 2048 }, toolsForActor: () => tools, budget: { domain: `plana-${tc.key}`, policy: investigationBudgetConfiguration().policy } });
          const terminal = await executor.execute({ investigationId: created.investigation.id, requestId: reqId, job: { id: job!.id, type: 'investigation.execute', payload: { investigationId: created.investigation.id, requestId: reqId }, attempts: 1, maxAttempts: 5, fencingToken: job!.fencingToken }, context: { workerId, fencingToken: job!.fencingToken, signal: new AbortController().signal } });
          expect(terminal.state, tc.key).toBe('completed');
          const readback = await new InvestigationResultStore(() => pool, authorization).list(queryOwner, created.investigation.id);
          expect(readback.items).toHaveLength(1);
          const sqlResult = readback.items[0].result;
          const httpResp = await app.inject({ url: `/api/investigations/${created.investigation.id}/results`, headers: auth });
          expect(httpResp.statusCode, tc.key).toBe(200);
          const httpResult = httpResp.json().items[0].result;
          expect(httpResult.rootCauseVerification, tc.key).toEqual({ status: 'unverified' });
          expect(httpResult.problemStatus, tc.key).toBe('unconfirmed');
          expect(sqlResult.summary === tc.output.summary, tc.key).toBe(tc.expectedPublished);
          expect(httpResult.summary === tc.output.summary, tc.key).toBe(tc.expectedPublished);
          if (tc.expectedClaimCount !== undefined) {
            expect(sqlResult.claims, tc.key).toHaveLength(tc.expectedClaimCount);
            expect(httpResult.claims, tc.key).toHaveLength(tc.expectedClaimCount);
          } else if (!tc.expectedPublished) {
            expect(sqlResult.claims, tc.key).toEqual([]); expect(httpResult.claims, tc.key).toEqual([]);
            expect(sqlResult.execution?.reasonCode, tc.key).toBe('INVESTIGATION_ANALYSIS_REJECTED');
          }
        }
      }, async (req: any) => { req.user = await contexts.authenticateAccessToken(req.headers.authorization?.slice(7), jwtKey, 't05-plan-a'); });
    } finally {
      await pool.query("DELETE FROM role_permissions WHERE role_id = 101 AND permission_id IN (SELECT id FROM permissions WHERE code = 'instance:query')");
    }
  }, 90_000);
});
