import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise';
import Fastify from 'fastify';
import { WebSocket } from 'ws';
import { ToolRegistry, type LLMProvider } from '@slide/agent-core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MigrationRunner } from '../migrations/runner.js';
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
describe.skipIf(!port)('T05 observation / real MySQL, JWT, HTTP and WebSocket', () => {
  const database = `inv_observation_${process.pid}_${randomUUID().replaceAll('-', '')}`;
  let admin: Pool, pool: Pool, contexts: ActorContextService, authorization: InvestigationAuthorization;
  let bridge: InvestigationSessionBridge, stream: InvestigationStreamStore, evidence: InvestigationEvidenceStore, results: InvestigationResultStore;
  let owner: ActorContext, viewer: ActorContext, ordinary: ActorContext;
  let inv: any, binding: InvestigationExecutionBinding, canonical: CanonicalStore;
  const rows = async (sql: string, values: any[] = []) => (await pool.query<RowDataPacket[]>(sql, values))[0];
  const input = () => ({ source: 'tool:metrics', summary: 'Metric observation', resources: [{ type: 'instance' as const, id: 101 }],
    observedFrom: new Date(Date.now() - 60_000).toISOString(), observedTo: new Date(Date.now() - 1000).toISOString(), collectedAt: new Date().toISOString(),
    raw: { value: null, password: 'fake-secret', sql: "SELECT * FROM t WHERE email='private-value'" } });
  const result = (ids: string[] = []) => ({ schemaVersion: 2, subject: inv.context.subject, summary: 'Execution summary',
    facts: [], hypotheses: [{ statement: 'No verified recovery', status: 'unknown', supportingEvidenceIds: [], contradictingEvidenceIds: ids }],
    claims: [], rootCauseVerification: { status: 'unverified' }, unresolvedQuestions: ['Requires verification'], recommendations: [], problemStatus: 'unconfirmed',
    provenance: { modelVersion: 'fixture', promptVersion: 'fixture-v1', toolVersions: {}, runtimeRunId: binding.runId, usageStatus: 'unavailable' }, createdAt: new Date().toISOString() });
  const tx = async <T>(fn: (c: InvestigationConnection) => Promise<T>) => {
    const c = await pool.getConnection();
    try { await c.beginTransaction(); const value = await fn(c as never); await c.commit(); return value; }
    catch (e) { await c.rollback(); throw e; } finally { c.release(); }
  };
  beforeAll(async () => {
    const config = { host: '127.0.0.1', port, user: 'root', password: process.env.AGENT_RUN_TEST_MYSQL_PASSWORD ?? '', timezone: 'Z' };
    admin = mysql.createPool(config); await admin.query(`CREATE DATABASE ${database}`);
    pool = mysql.createPool({ ...config, database, connectionLimit: 12 });
    await new MigrationRunner(pool).run();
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
    for (const table of ['investigation_results','investigation_evidence','investigation_stream_events','investigation_stream_heads','investigation_observed_sources',
      'investigation_budget_resources','investigation_budget_ledger','investigation_budget_domains',
      'investigation_admission_keys','investigation_create_keys','investigation_members','investigation_resources','investigation_requests','investigations',
      'agent_canonical_facts','agent_runs','chat_session_shares','chat_messages','chat_sessions','workflow_jobs','outbox_events']) await pool.query(`DELETE FROM ${table}`);
    await pool.query('DELETE FROM user_roles'); await pool.query('DELETE FROM instance_permissions');
    await pool.query("UPDATE users SET status='active' WHERE id IN (101,102,103)");
    await pool.query('INSERT INTO user_roles (user_id, role_id) VALUES (101,101),(102,101),(103,101)');
    await pool.query("INSERT INTO instance_permissions (user_id,instance_id,access_level) VALUES (101,101,'read-only'),(101,102,'read-only'),(102,101,'read-only'),(102,102,'read-only'),(103,101,'read-only'),(103,102,'read-only')");
    owner = await contexts.loadActiveActor(101); viewer = await contexts.loadActiveActor(102); ordinary = await contexts.loadActiveActor(103);
    const created = await bridge.create(owner, { idempotencyKey: randomUUID(), title: 'T05', goal: 'Inspect', profileId: 'ops', profileVersion: 1,
      resources: [{ type: 'instance', id: 101, role: 'primary' }, { type: 'instance', id: 102, role: 'related' }],
      context: { subject: { kind: 'resource', resource: { type: 'instance', id: 101 } } } }, { message: 'Inspect', idempotencyKey: randomUUID() });
    inv = { ...created.investigation, context: { subject: { kind: 'resource', resource: { type: 'instance', id: 101 } } } };
    await pool.query("INSERT INTO investigation_members (investigation_id,user_id,role,granted_by) VALUES (?,102,'viewer',101)", [inv.id]);
    await pool.query("INSERT INTO chat_session_shares (session_id,granted_by,recipient_user_id,permission) VALUES (?,101,103,'read')", [inv.sessionId]);
    const accepted = created.acceptance!;
    const job = await new MysqlWorkflowStore(() => pool as never).claim('t05-worker', 60, { types: ['investigation.execute'], exclude: false });
    const [request] = await rows('SELECT message_id FROM investigation_requests WHERE id = ?', [accepted.requestId]);
    const { run } = await new AgentRunService(() => pool as never).claim(owner.userId, inv.sessionId, request.message_id, `investigation:${accepted.requestId}`);
    binding = { investigationId: inv.id, requestId: accepted.requestId, runId: run.id, jobId: job!.id, workerId: 't05-worker', fencingToken: job!.fencingToken };
  });
  afterAll(async () => {
    await pool?.end();
    if (admin) { if (!/^inv_observation_\d+_[a-f0-9]+$/.test(database)) throw new Error('UNSAFE_TEST_SCHEMA'); await admin.query(`DROP DATABASE IF EXISTS ${database}`); await admin.end(); }
  });
  const facts = () => [
    { id: 'call-m', role: 'assistant', content: null, tool_calls: [{ id: 'tool-1', type: 'function', function: { name: 'get_instance_summary', arguments: '{"instance_id":101}' } }],
      source: 'fact', runId: binding.runId, turnId: (inv as any).turnId },
    { id: 'tool-m', role: 'tool', content: '{"qps":7,"password":"fake-secret"}', tool_call_id: 'tool-1', source: 'fact', runId: binding.runId, turnId: (inv as any).turnId },
  ] as any;
  async function appendFacts() {
    inv.turnId = (await rows('SELECT message_id FROM investigation_requests WHERE id=?',[binding.requestId]))[0].message_id;
    await tx(c => canonical.appendInvestigationToolFacts(c, owner, binding, facts(), 0));
  }

  it('A -> B -> A recapture returns the original sequence without adding events or losing payload checks', async () => {
    await appendFacts();
    const initial = await stream.snapshot(owner, inv.id);
    const document = structuredClone(initial.documents.find(d => d.id === 'tool-m')!);
    document.id = randomUUID();
    const capture = (occurredAt: string) => stream.transaction(owner, inv.id,
      c => captureCanonicalDocument(c, inv.id, binding.requestId, document, occurredAt));
    await capture('2026-10-13T00:00:00.000Z');
    await capture('2026-10-13T00:00:01.000Z');
    const before = await rows('SELECT sequence, source_key, event_json FROM investigation_stream_events WHERE investigation_id=? ORDER BY sequence', [inv.id]);
    await capture('2026-10-13T00:00:00.000Z');
    expect(await rows('SELECT sequence, source_key, event_json FROM investigation_stream_events WHERE investigation_id=? ORDER BY sequence', [inv.id])).toEqual(before);
    const stored = before.at(-2)!;
    const event = typeof stored.event_json === 'string' ? JSON.parse(stored.event_json) : stored.event_json;
    const { schemaVersion: _schema, investigationId: _id, sequence: _sequence, ...input } = event;
    input.payload.sequence = 0;
    expect(await stream.transaction(owner, inv.id, c => appendObservation(c, inv.id, stored.source_key.toString(), input))).toBe(Number(stored.sequence));
    input.payload.operations[0].documents[0].parts[0].content = 'changed actual payload';
    await expect(stream.transaction(owner, inv.id, c => appendObservation(c, inv.id, stored.source_key.toString(), input))).rejects.toThrow('IDEMPOTENCY_PAYLOAD_MISMATCH');
    const restart = new InvestigationStreamStore(() => pool, authorization);
    expect((await restart.snapshot(owner, inv.id)).projectionHash).toBe((await stream.snapshot(owner, inv.id)).projectionHash);
    const replay = await restart.replay(owner, inv.id);
    expect((await restart.replay(owner, inv.id)).events).toEqual(replay.events);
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
    const request = (await rows('SELECT message_id FROM investigation_requests WHERE id=?', [next.requestId]))[0];
    const { run } = await service.claim(owner.userId, inv.sessionId, request.message_id, `investigation:${next.requestId}`);
    await pool.query("UPDATE agent_runs SET id='aa-new-run',state='cancelled',created_at='2026-10-13 00:00:00' WHERE id=?", [run.id]);
    await pool.query('UPDATE investigations SET active_request_id=NULL WHERE id=?', [inv.id]);
    const app = Fastify();
    await registerInvestigationRoutes(app, async request => { (request as any).user = owner; }, bridge, { stream, evidence, results });
    try {
      const response = await app.inject({ method: 'GET', url: `/api/investigations/${inv.id}` });
      expect(response.statusCode).toBe(200);
      expect(response.json().derivedRunState).toBe('cancelled');
      expect((await stream.snapshot(owner, inv.id)).runs.map(r => r.runId)).toEqual(['zz-old-run', 'aa-new-run']);
    } finally { await app.close(); }
  });

  it('captures every Parts commit, exact duplicate checkpoints do not increment the durable cursor', async () => {
    const start = await stream.snapshot(owner, inv.id);
    await appendFacts();
    const middle = await stream.snapshot(owner, inv.id);
    expect(middle.documents.some(d => d.id === 'tool-m')).toBe(true);
    expect(JSON.stringify(middle)).not.toContain('fake-secret');
    await appendFacts();
    const repeated = await stream.snapshot(owner, inv.id);
    expect(repeated.watermark).toBe(middle.watermark);
    const replay = await stream.replay(owner, inv.id, start.watermark);
    expect(replay.events.filter(e => e.type === 'parts.operation')).toHaveLength(2);
    const reconstructed = new InvestigationStreamStore(() => pool, authorization);
    expect((await reconstructed.snapshot(owner, inv.id)).projectionHash).toBe(repeated.projectionHash);
  });
  it('partial->completed Parts revisions replay without adding a duplicate tool call', async () => {
    inv.turnId=(await rows('SELECT message_id FROM investigation_requests WHERE id=?',[binding.requestId]))[0].message_id;
    await tx(c=>canonical.appendInvestigationToolFacts(c,owner,binding,facts().slice(0,1),0));
    await appendFacts();const replay=await stream.replay(owner,inv.id,0);
    const state=reduceInvestigationEvents(emptyInvestigationProjection(inv.id),replay.events);
    expect(state.runs[binding.runId].parts.filter(p=>p.part.type==='tool_call')).toHaveLength(1);
    expect(state.documents.find(d=>d.id==='call-m')?.status).toBe('completed');
    expect(replay.events.filter(e=>e.type==='parts.operation'&&e.payload.operations.some(op=>op.type==='parts.persisted'&&op.documents.some(d=>d.id==='call-m')))).toHaveLength(2);
    expect((await bridge.facts(viewer,inv.id)).documents.map(d=>d.id)).toEqual([inv.turnId,'call-m','tool-m']);
  });
  it('rolls back fact conflicts and never advances checkpoint or cursor', async () => {
    await appendFacts(); const before = await stream.snapshot(owner, inv.id);
    const changed = facts(); changed[1].content = 'different';
    await expect(tx(c => canonical.appendInvestigationToolFacts(c,owner,binding,changed,0,{ marker:'must-not-commit' }))).rejects.toThrow('CANONICAL_ID_CONFLICT');
    expect((await stream.snapshot(owner,inv.id)).watermark).toBe(before.watermark);
    expect((await rows('SELECT metadata FROM chat_sessions WHERE session_id=?',[inv.sessionId]))[0].metadata).toBeNull();
  });
  it('orders/deduplicates replay and rebuilds identical Parts after process recreation', async () => {
    await appendFacts();
    const all = await stream.replay(owner,inv.id,0);
    const state = reduceInvestigationEvents(emptyInvestigationProjection(inv.id), [...all.events].reverse().concat(all.events));
    expect(state.sequence).toBe(all.watermark);
    const first = await stream.snapshot(owner,inv.id), second = await new InvestigationStreamStore(() => pool,authorization).snapshot(owner,inv.id);
    expect(first.projectionHash).toBe(second.projectionHash);
    expect(Object.values(state.runs).flatMap(r=>r.parts).map(p=>p.part.id).sort())
      .toEqual(Object.values(first.projection.runs).flatMap(r=>r.parts).map(p=>p.part.id).sort());
  });
  it('records source tombstones beyond event retention and returns replay_required for expired/future cursors', async () => {
    const snap = await stream.snapshot(owner,inv.id);
    // Explicitly simulate a 91-day-old retained prefix in this isolated schema.
    await pool.query('UPDATE investigation_stream_events SET occurred_at = DATE_SUB(NOW(), INTERVAL 91 DAY) WHERE investigation_id=?',[inv.id]);
    await stream.prune(owner,inv.id,new Date(Date.now()-90*86_400_000).toISOString());
    expect(await stream.replay(owner,inv.id,0)).toMatchObject({ replayRequired:true, events:[] });
    expect((await stream.snapshot(owner,inv.id)).watermark).toBe(snap.watermark);
    expect(await stream.replay(owner,inv.id,snap.watermark+1)).toMatchObject({ replayRequired:true });
  });
  it('evidence is redacted in actual SQL, concurrent same key is idempotent, changed payload conflicts', async () => {
    const value=input(); const saved=await Promise.all(Array.from({length:12},()=>evidence.put(owner,binding,'capture',value)));
    expect(new Set(saved.map(e=>e.id)).size).toBe(1);
    const [row]=await rows('SELECT * FROM investigation_evidence'); expect(JSON.stringify(row)).not.toMatch(/fake-secret|private-value/);
    expect((await evidence.get(owner,inv.id,saved[0].id,true)).raw).toMatchObject({ value:null });
    await expect(evidence.put(owner,binding,'capture',{...value,summary:'changed'})).rejects.toMatchObject({code:'IDEMPOTENCY_PAYLOAD_MISMATCH'});
  });
  it.each([{ x: 1 }, [1, 'x'], 'Error: server arguments rejected', '{"looks":"like-json"}', '[1,2]', 'null', 'true', '42', '"quoted"', 42, true, null].map(raw => [raw]))('JSON evidence raw survives driver and normal HTTP without reinterpretation: %j', async raw => {
    const saved = await evidence.put(owner, binding, 'raw-document', { ...input(), raw });
    const app = Fastify();
    const headers = { authorization: `Bearer ${signAccessToken(owner, process.env.JWT_SECRET_KEY!)}` };
    await registerInvestigationRoutes(app, createVerifyToken(process.env.JWT_SECRET_KEY!, contexts), bridge, { stream, evidence, results });
    try {
      const response = await app.inject({ method: 'GET', headers, url: `/api/investigations/${inv.id}/evidence/${saved.id}?raw=true` });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().raw).toEqual(raw);
      expect(response.json().contentHash).toBe(evidenceHash(raw));
      const restarted = new InvestigationEvidenceStore(() => pool, authorization);
      expect((await restarted.get(owner, inv.id, saved.id, true)).raw).toEqual(raw);
      await pool.query('DELETE FROM instance_permissions WHERE user_id=101 AND instance_id=102');
      expect((await app.inject({ method: 'GET', headers, url: `/api/investigations/${inv.id}/evidence/${saved.id}?raw=true` })).statusCode).toBe(404);
    } finally { await app.close(); }
  });

  it('does not swallow malformed legacy storage documents; MySQL JSON rejects corrupt writes', async () => {
    const saved = await evidence.put(owner, binding, 'malformed-document', { ...input(), raw: { valid: true } });
    await expect(pool.query('UPDATE investigation_evidence SET raw_json=? WHERE id=?', ['{"broken":', saved.id])).rejects.toHaveProperty('code', 'ER_INVALID_JSON_TEXT');
    // Only this disposable test schema: emulate a damaged historical text
    // column. The production reader must still fail closed, never return text.
    await pool.query('ALTER TABLE investigation_evidence MODIFY raw_json LONGTEXT NULL');
    const app = Fastify();
    const headers = { authorization: `Bearer ${signAccessToken(owner, process.env.JWT_SECRET_KEY!)}` };
    await registerInvestigationRoutes(app, createVerifyToken(process.env.JWT_SECRET_KEY!, contexts), bridge, { stream, evidence, results });
    try {
      await pool.query('UPDATE investigation_evidence SET raw_json=? WHERE id=?', ['{"broken":', saved.id]);
      const response = await app.inject({ method: 'GET', headers, url: `/api/investigations/${inv.id}/evidence/${saved.id}?raw=true` });
      expect(response.statusCode).toBe(503);
      expect(response.json()).not.toHaveProperty('raw');
      await pool.query('UPDATE investigation_evidence SET raw_json=? WHERE id=?', [JSON.stringify('stored scalar'), saved.id]);
      expect((await evidence.get(owner, inv.id, saved.id, true)).raw).toBe('stored scalar');
      await pool.query('UPDATE investigation_evidence SET raw_json=? WHERE id=?', [JSON.stringify({ restored: true }), saved.id]);
      expect((await evidence.get(owner, inv.id, saved.id, true)).raw).toEqual({ restored: true });
    } finally {
      await app.close(); await pool.query('DELETE FROM investigation_evidence WHERE id=?', [saved.id]);
      await pool.query('ALTER TABLE investigation_evidence MODIFY raw_json JSON NULL');
    }
  });

  it('raw expiry returns a tombstone, purges SQL, preserves result references and refuses new proof', async () => {
    const saved=await evidence.put(owner,binding,'expired',input());
    const r=await results.put(owner,binding,'first',0,result([saved.id]));
    await pool.query('UPDATE investigation_evidence SET expires_at=DATE_SUB(NOW(),INTERVAL 1 DAY) WHERE id=?',[saved.id]);
    expect(await evidence.get(owner,inv.id,saved.id,true)).toMatchObject({status:'expired',expiryReason:'RETENTION_EXPIRED',contentHash:saved.contentHash});
    expect((await rows('SELECT raw_json FROM investigation_evidence'))[0].raw_json).toBeNull();
    expect((await results.list(owner,inv.id)).items[0].id).toBe(r.id);
    await expect(results.put(owner,binding,'second',1,result([saved.id]))).rejects.toMatchObject({code:'EVIDENCE_EXPIRED'});
  });
  it('concurrent result versions/idempotency remain atomic with an event in the same transaction', async () => {
    const saved=await evidence.put(owner,binding,'capture',input()), candidate=result([saved.id]);
    const versions=await Promise.all(Array.from({length:12},()=>results.put(owner,binding,'same',0,candidate)));
    expect(new Set(versions.map(r=>r.id)).size).toBe(1); expect(versions[0].version).toBe(1);
    const competing=await Promise.allSettled(['a','b'].map(k=>results.put(owner,binding,k,1,candidate)));
    expect(competing.filter(r=>r.status==='fulfilled')).toHaveLength(1);
    expect((await results.list(owner,inv.id)).items.map(r=>r.version)).toEqual([2,1]);
    expect((await stream.replay(owner,inv.id,0)).events.filter(e=>e.type==='result.persisted')).toHaveLength(2);
  });
  it('foreign investigation/evidence/original request/Run/subject/version are rejected', async () => {
    const saved=await evidence.put(owner,binding,'capture',input());
    await expect(evidence.get(owner,randomUUID(),saved.id)).rejects.toMatchObject({code:'INVESTIGATION_NOT_FOUND'});
    await expect(results.put(owner,{...binding,requestId:randomUUID()},'bad',0,result([saved.id]))).rejects.toMatchObject({code:'INVESTIGATION_NOT_FOUND'});
    await expect(results.put(owner,binding,'bad',0,result([randomUUID()]))).rejects.toMatchObject({code:'INVESTIGATION_NOT_FOUND'});
    await expect(results.put(owner,binding,'bad',1,result())).rejects.toMatchObject({code:'VERSION_CONFLICT'});
    await expect(results.put(owner,binding,'bad',0,{...result(),provenance:{...result().provenance,runtimeRunId:'foreign'}})).rejects.toMatchObject({code:'INVESTIGATION_INPUT_INVALID'});
    await expect(results.put(owner,binding,'bad',0,{...result(),subject:{kind:'resource',resource:{type:'instance',id:102}}})).rejects.toMatchObject({code:'INVESTIGATION_INPUT_INVALID'});
  });
  it('rejects an existing foreign evidence ID and an existing Run of another investigation', async () => {
    const other = await bridge.create(owner, { idempotencyKey:randomUUID(),title:'Other',goal:'Inspect',profileId:'ops',profileVersion:1,
      resources:[{type:'instance',id:101,role:'primary'}],context:{subject:{kind:'resource',resource:{type:'instance',id:101}}} },{message:'Other',idempotencyKey:randomUUID()});
    const request=other.acceptance!.requestId, [stored]=await rows('SELECT message_id FROM investigation_requests WHERE id=?',[request]);
    const {run}=await new AgentRunService(()=>pool as never).claim(101,other.investigation.sessionId,stored.message_id,`investigation:${request}`);
    const foreign=await evidence.put(owner,{investigationId:other.investigation.id,requestId:request,runId:run.id},'foreign',input());
    await expect(evidence.get(owner,inv.id,foreign.id,true)).rejects.toMatchObject({code:'INVESTIGATION_NOT_FOUND'});
    await expect(results.put(owner,binding,'cross',0,result([foreign.id]))).rejects.toMatchObject({code:'INVESTIGATION_NOT_FOUND'});
    await expect(evidence.put(owner,{...binding,runId:run.id},'cross',input())).rejects.toMatchObject({code:'INVESTIGATION_NOT_FOUND'});
    expect(await rows('SELECT * FROM investigation_results')).toEqual([]);
  });
  it('an invisible resource reference suppresses the entire derived result page', async () => {
    const saved=await evidence.put(owner,binding,'capture',input());await results.put(owner,binding,'r',0,result([saved.id]));
    // Simulate an imported historical reference carrying additional scope;
    // normal T05 writes reject this out-of-bound resource at creation.
    const [row]=await rows('SELECT metadata_json FROM investigation_evidence WHERE id=?',[saved.id]);
    await pool.query('UPDATE investigation_evidence SET metadata_json=? WHERE id=?',[JSON.stringify({...row.metadata_json,resources:[{type:'instance',id:999}]}),saved.id]);
    await expect(results.list(owner,inv.id)).rejects.toMatchObject({code:'INVESTIGATION_NOT_FOUND'});
    await expect(stream.snapshot(owner,inv.id)).rejects.toMatchObject({code:'INVESTIGATION_NOT_FOUND'});
  });
  it('read shares cannot observe or append; viewers read but cannot append; multi-resource ACL withdraws all content', async () => {
    const saved=await evidence.put(owner,binding,'capture',input());
    expect(await evidence.get(viewer,inv.id,saved.id)).toMatchObject({id:saved.id});
    await expect(stream.snapshot(ordinary,inv.id)).rejects.toMatchObject({code:'INVESTIGATION_NOT_FOUND'});
    await expect(evidence.put(viewer,binding,'viewer',input())).rejects.toMatchObject({code:'INVESTIGATION_NOT_FOUND'});
    await pool.query('DELETE FROM instance_permissions WHERE user_id=102 AND instance_id=102');
    await expect(stream.snapshot(viewer,inv.id)).rejects.toMatchObject({code:'INVESTIGATION_NOT_FOUND'});
    await expect(evidence.get(viewer,inv.id,saved.id)).rejects.toMatchObject({code:'INVESTIGATION_NOT_FOUND'});
    await expect(results.list(viewer,inv.id)).rejects.toMatchObject({code:'INVESTIGATION_NOT_FOUND'});
  });
  it('HTTP JWT content routes enforce no-store, bounds and raw-expired 410 after authorization', async () => {
    const app=Fastify();
    const verify=async(req:any)=>{req.user=await contexts.authenticateAccessToken(req.headers.authorization?.slice(7),process.env.JWT_SECRET_KEY!,'t05-http');};
    await registerInvestigationRoutes(app,verify,bridge,{stream,evidence,results});
    try {
      const auth={authorization:`Bearer ${signAccessToken(owner,process.env.JWT_SECRET_KEY!)}`};
      const saved=await evidence.put(owner,binding,'capture',input());
      const page=await app.inject({url:`/api/investigations/${inv.id}/events?after=0`,headers:auth});
      expect(page.statusCode).toBe(200); expect(page.headers['cache-control']).toBe('private, no-store');
      expect((await app.inject({url:`/api/investigations/${inv.id}/events?limit=201`,headers:auth})).statusCode).toBe(400);
      await pool.query('UPDATE investigation_evidence SET expires_at=DATE_SUB(NOW(),INTERVAL 1 DAY) WHERE id=?',[saved.id]);
      expect((await app.inject({url:`/api/investigations/${inv.id}/evidence/${saved.id}?raw=true`,headers:auth})).statusCode).toBe(410);
      await pool.query('DELETE FROM instance_permissions WHERE user_id=101 AND instance_id=102');
      expect((await app.inject({url:`/api/investigations/${inv.id}/evidence/${saved.id}?raw=true`,headers:auth})).statusCode).toBe(404);
    } finally {await app.close();}
  });
  it('atomic result/event rollback preserves version and committed evidence on a real SQL failure', async () => {
    const candidate=result();
    await pool.query("CREATE TRIGGER t05_fail_result_event BEFORE INSERT ON investigation_stream_events FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'T05_INJECTED_FAILURE'");
    try { await expect(results.put(owner,binding,'failure',0,candidate)).rejects.toThrow('T05_INJECTED_FAILURE'); }
    finally { await pool.query('DROP TRIGGER t05_fail_result_event'); }
    expect(await rows('SELECT * FROM investigation_results')).toEqual([]);
    expect(await rows('SELECT * FROM investigation_stream_heads')).toEqual([]);
    expect((await results.put(owner,binding,'failure',0,candidate)).version).toBe(1);
  });
  it('periodic ACL catches membership/disablement with no new events and suppresses a snapshot withdrawn before send', async () => {
    const watch=new InvestigationWatchService(stream,60_000), sent:any[]=[];let closed=false;
    const peer={send:(e:any)=>{sent.push(e);return true;},close:()=>{closed=true;}};
    try {await watch.watch(peer,viewer,inv.id);await pool.query('DELETE FROM investigation_members WHERE investigation_id=? AND user_id=102',[inv.id]);
      await watch.tick();expect(closed).toBe(true);expect(sent).toHaveLength(1);}
    finally {watch.dispose();}
    const original=stream.snapshot.bind(stream);
    stream.snapshot=async(...args)=>{const snapshot=await original(...args);await pool.query('DELETE FROM instance_permissions WHERE user_id=101 AND instance_id=102');return snapshot;};
    const late=new InvestigationWatchService(stream,60_000), events:any[]=[];
    try {await expect(late.watch({send:(e:any)=>{events.push(e);return true;},close:()=>{}},owner,inv.id)).rejects.toMatchObject({code:'INVESTIGATION_NOT_FOUND'});expect(events).toEqual([]);}
    finally {stream.snapshot=original;late.dispose();}
  });
  it('unknown is a partial resolution, never completion or a rewrite of a cancelled Run', async () => {
    await tx(c => new AgentRunService(() => pool as never, authorization).terminateInvestigation(c,owner,binding,'partial','INVESTIGATION_PROVIDER_UNKNOWN'));
    expect(await rows('SELECT id FROM investigation_results')).toHaveLength(1);
    const unknown=await stream.snapshot(owner,inv.id);expect(unknown.runs[0]).toMatchObject({state:'partial',resolution:'outcome_unknown'});
    expect((await results.list(owner,inv.id)).items[0].result).toMatchObject({schemaVersion:2,rootCauseVerification:{status:'unverified'},problemStatus:'unconfirmed'});
    expect((await rows('SELECT state FROM agent_runs'))[0].state).toBe('partial');
  });
  function completionFixture() {
    let providerCalls=0,toolCalls=0;
    const provider:LLMProvider={getDefaultModel:()=> 'fixture',getModelCapabilities:()=>({model:'fixture',contextWindowTokens:32768,preferredOutputTokens:4096,source:'configuration',version:'fixture/v1'}),
      chat:async()=>{providerCalls++;return {content:providerCalls===1?null:'根因待核验',finishReason:providerCalls===1?'tool_calls':'stop',
        toolCalls:providerCalls===1?[{id:'metrics-call',name:'get_instance_summary',arguments:{instance_id:101}}]:[],hasToolCalls:providerCalls===1,shouldExecuteTools:providerCalls===1,
        usage:{prompt_tokens:20,completion_tokens:10,cached_tokens:5}};},chatStream:async()=>{throw new Error('NO_EXTERNAL_MODEL');}};
    const tools=new ToolRegistry();tools.register({name:'get_instance_summary',description:'Readonly fixture',parameters:{type:'object',properties:{instance_id:{type:'number'}}},readOnly:true,concurrencySafe:true,exclusive:false,
      execute:async()=>{toolCalls++;return {success:true,qps:null,password:'fake-secret',sql:"SELECT * FROM t WHERE email='private-value'"};}});
    const executor=new InvestigationExecutor({pool:()=>pool,authorization,providerForPurpose:async()=>provider,toolsForActor:()=>tools,
      budget:{domain:'t05-controlled-fixture',policy:investigationBudgetConfiguration().policy}});
    return {executor,counts:()=>({providerCalls,toolCalls})};
  }
  const completionCommand=()=>({investigationId:inv.id,requestId:binding.requestId,
    job:{id:binding.jobId,type:'investigation.execute',payload:{investigationId:inv.id,requestId:binding.requestId},attempts:1,maxAttempts:5,fencingToken:binding.fencingToken},
    context:{workerId:binding.workerId,fencingToken:binding.fencingToken,signal:new AbortController().signal}});
  it.each(['normal', 'crash-after-tool-receipt', 'crash-after-first-fatal-in-batch'])('preserves the fatal-tool window error and evidence without another send: %s', async mode => {
    let calls = 0;
    const provider: LLMProvider = { getDefaultModel: () => 'controlled-regression', chatStream: async () => { throw Error('NO_EXTERNAL_MODEL'); },
      chat: async () => { calls++; const first = calls === 1; return { content: null, finishReason: 'tool_calls',
        toolCalls: [{ id: first ? 'summary' : 'alerts', name: first ? 'get_instance_summary' : 'list_active_alerts',
          arguments: first ? { instance_id: 101 } : { since: new Date(Date.now() - 3_606_000).toISOString(), limit: 20 } },
          ...(!first && mode === 'crash-after-first-fatal-in-batch' ? [{ id: 'row-limit', name: 'get_instance_summary', arguments: { instance_id: 101, limit: 100000 } }] : [])],
        hasToolCalls: true, shouldExecuteTools: true, usage: { prompt_tokens: 20, completion_tokens: 10 } }; } };
    const tools = new ToolRegistry();
    for (const name of ['get_instance_summary', 'list_active_alerts']) tools.register({ name, description: 'Controlled read',
      parameters: { type: 'object', properties: {} }, readOnly: true, concurrencySafe: true, exclusive: false,
      execute: async () => ({ success: true, data: { observations: [] } }) });
    const executor = new InvestigationExecutor({ pool: () => pool, authorization, providerForPurpose: async () => provider,
      toolsForActor: () => tools, budget: { domain: 't05-controlled-fixture', policy: investigationBudgetConfiguration().policy } });
    if (mode !== 'normal') {
      const control = new AbortController(), persist = (executor as any).persistCheckpoint.bind(executor);
      (executor as any).persistCheckpoint = async (...args: any[]) => {
        await persist(...args);
        if (args[2].phase === 'tools_completed' && args[2].completedToolResults?.some((t: any) => String(t.content).startsWith('Error:'))) {
          control.abort(new Error('CONTROLLED_PROCESS_EXIT')); throw new Error('CONTROLLED_PROCESS_EXIT');
        }
      };
      const command = completionCommand(); command.context.signal = control.signal;
      await expect(executor.execute(command)).rejects.toThrow('CONTROLLED_PROCESS_EXIT');
      (executor as any).persistCheckpoint = persist;
      await pool.query('UPDATE workflow_jobs SET lease_expires_at=DATE_SUB(NOW(),INTERVAL 1 SECOND) WHERE id=?', [binding.jobId]);
      const recovered = await new MysqlWorkflowStore(() => pool as never).claim('t05-fatal-recovery', 60, { types: ['investigation.execute'], exclude: false });
      binding = { ...binding, workerId: 't05-fatal-recovery', fencingToken: recovered!.fencingToken };
    }
    const terminal = await executor.execute(completionCommand());
    expect(terminal.state).toBe('partial'); expect(terminal.error).toMatchObject({ reasonCode: 'INVESTIGATION_TOOL_WINDOW_LIMIT' });
    const saved = (await results.list(owner, inv.id)).items[0].result;
    expect(saved.execution).toMatchObject({ reasonCode: 'INVESTIGATION_TOOL_WINDOW_LIMIT', source: 'tool_receipt' });
    expect(saved.facts).toHaveLength(mode === 'crash-after-first-fatal-in-batch' ? 3 : 2); expect(saved.summary).toContain('时间范围');
    expect(saved.facts.map(f => f.statement).join()).toContain('0 条观测');
    expect(saved.provenance.modelVersion).toBe('controlled-regression');
    expect(saved.provenance.promptVersion).toMatch(/^ops@1\/prompt:1\/sha256:[a-f0-9]{64}$/);
    expect(saved.provenance.inputHash).toMatch(/^[a-f0-9]{64}$/);
    expect(saved.rootCauseVerification.status).toBe('unverified'); expect(saved.problemStatus).toBe('unconfirmed');
    await executor.execute(completionCommand()); expect(calls).toBe(2);
    expect((await results.list(owner, inv.id)).items).toHaveLength(1);
  });
  it.each(['normal', 'crash-after-guard', 'crash-after-returned-error'])('continues after per-call errors and retains only the eventual Run limit: %s', async mode => {
    let calls = 0, toolCalls = 0;
    const provider: LLMProvider = { getDefaultModel: () => 'controlled-guard-regression',
      getModelCapabilities: () => ({model:'controlled-guard-regression',contextWindowTokens:32768,preferredOutputTokens:4096,maxOutputTokens:4096,source:'configuration',version:'guard-fixture/v1'}),
      chatStream: async () => { throw Error('NO_EXTERNAL_MODEL'); },
      chat: async (messages, definitions) => { calls++;
        if (calls === 8) {
          expect(definitions).toEqual([]);
          expect(messages.some(m => String(m.content).includes('remainingProviderAttempts=1'))).toBe(true);
        }
        return { content: null, finishReason: 'tool_calls',
        toolCalls: [{ id: `guard-${calls}`, name: 'get_instance_summary', arguments: { instance_id: calls <= 6 ? 101 : 102 } }],
        hasToolCalls: true, shouldExecuteTools: true, usage: { prompt_tokens: 20, completion_tokens: 10 } }; } };
    const tools = new ToolRegistry(); tools.register({ name: 'get_instance_summary', description: 'Controlled read',
      parameters: { type: 'object', properties: {} }, readOnly: true, concurrencySafe: true, exclusive: false,
      execute: async () => { toolCalls++; return mode === 'crash-after-returned-error' && toolCalls === 1
        ? 'Error: INVESTIGATION_TOOL_WINDOW_LIMIT' : { success: true, summary: calls > 6 ? '后续检查成功' : '前序检查成功' }; } });
    const executor = new InvestigationExecutor({ pool: () => pool, authorization, providerForPurpose: async () => provider,
      // Exercise the Run fuse independently of context compaction, including
      // the additional durable error receipt on the recovery path.
      runtimeContext: {contextWindowTokens:32768,summaryMaxTokens:2048},
      toolsForActor: () => tools, budget: { domain: 't05-controlled-fixture', policy: investigationBudgetConfiguration().policy } });
    if (mode !== 'normal') {
      const control = new AbortController(), persist = (executor as any).persistCheckpoint.bind(executor);
      (executor as any).persistCheckpoint = async (...args: any[]) => {
        await persist(...args);
        if (args[2].phase === 'tools_completed' && args[2].completedToolResults?.some((t: any) => String(t.content).startsWith('Error:'))) {
          control.abort(new Error('CONTROLLED_PROCESS_EXIT')); throw new Error('CONTROLLED_PROCESS_EXIT');
        }
      };
      const command = completionCommand(); command.context.signal = control.signal;
      await expect(executor.execute(command)).rejects.toThrow('CONTROLLED_PROCESS_EXIT');
      const retained = (await rows('SELECT state,result_json FROM agent_runs WHERE id=?', [binding.runId]))[0];
      expect(retained.state).toBe('running');
      expect(retained.result_json.investigationExecution.terminal).toBeUndefined();
      (executor as any).persistCheckpoint = persist;
      await pool.query('UPDATE workflow_jobs SET lease_expires_at=DATE_SUB(NOW(),INTERVAL 1 SECOND) WHERE id=?', [binding.jobId]);
      const recovered = await new MysqlWorkflowStore(() => pool as never).claim('t05-guard-recovery', 60, { types: ['investigation.execute'], exclude: false });
      binding = { ...binding, workerId: 't05-guard-recovery', fencingToken: recovered!.fencingToken };
    }
    const terminal = await executor.execute(completionCommand());
    expect(terminal.state).toBe('partial');
    expect(terminal.error).toMatchObject({ reasonCode: 'MAX_PROVIDER_ATTEMPTS' });
    const saved = (await results.list(owner, inv.id)).items[0].result;
    expect(saved.execution).toMatchObject({ reasonCode: 'MAX_PROVIDER_ATTEMPTS' });
    expect(saved.summary).toContain('运行限制');
    expect(saved.facts.map(f => f.statement).join()).not.toContain('执行已停止');
    expect(saved.facts.map(f => f.statement).join()).toContain('后续检查成功');
    expect(saved.facts).toHaveLength(7);
    expect(calls).toBe(8); expect(toolCalls).toBe(mode === 'crash-after-returned-error' ? 7 : 6);
    await executor.execute(completionCommand()); expect(calls).toBe(8);
  });
  it('original Run consumes a controlled Provider/tool through the real executor and persists evidence and V2 summary', async () => {
    const {executor,counts}=completionFixture();
    const terminal=await executor.execute({investigationId:inv.id,requestId:binding.requestId,
      job:{id:binding.jobId,type:'investigation.execute',payload:{investigationId:inv.id,requestId:binding.requestId},attempts:1,maxAttempts:5,fencingToken:binding.fencingToken},
      context:{workerId:binding.workerId,fencingToken:binding.fencingToken,signal:new AbortController().signal}});
    expect(terminal.state).toBe('completed');expect(counts()).toEqual({providerCalls:2,toolCalls:1});
    const beforeObserver = await rows('SELECT * FROM investigation_results WHERE investigation_id=?', [inv.id]);
    const streamBeforeObserver = await rows('SELECT event_json FROM investigation_stream_events WHERE investigation_id=? ORDER BY sequence', [inv.id]);
    expect(streamBeforeObserver.find(r=>r.event_json.type==='result.persisted')!.event_json.sequence).toBeLessThan(streamBeforeObserver.find(r=>r.event_json.type==='run.terminal')!.event_json.sequence);
    expect(beforeObserver, 'A03: completed Run must persist V2 without snapshot/replay/watch').toHaveLength(1);
    const snapshot=await stream.snapshot(owner,inv.id);expect(snapshot.evidenceIds).toHaveLength(1);expect(snapshot.results).toHaveLength(1);
    expect(JSON.stringify(await evidence.get(owner,inv.id,snapshot.evidenceIds[0],true))).not.toMatch(/fake-secret|private-value/);
    const afterObservation=await rows('SELECT event_json FROM investigation_stream_events WHERE investigation_id=? ORDER BY sequence',[inv.id]);
    expect(afterObservation.find(r=>r.event_json.type==='result.persisted')!.event_json.sequence, 'Result must be durable before publishing terminal').toBeLessThan(afterObservation.find(r=>r.event_json.type==='run.terminal')!.event_json.sequence);
    const summary=(await results.list(owner,inv.id)).items[0];expect(summary.result.rootCauseVerification).toEqual({status:'unverified'});
    expect(summary.result.provenance).toMatchObject({runtimeRunId:terminal.id,usageStatus:'available',modelVersion:'fixture'});
    const restart=await new InvestigationStreamStore(()=>pool,authorization).snapshot(owner,inv.id);
    expect(restart.projectionHash).toBe(snapshot.projectionHash);expect(restart.results).toEqual(snapshot.results);
  });
  it.each(['chat_messages','investigation_results','investigation_stream_events','investigations'])('completion SQL failure in %s rolls back message/result/terminal and recovers staged answer without model calls', async table => {
    const fixture=completionFixture();
    const timing=table==='investigations'?'BEFORE UPDATE':'BEFORE INSERT';
    const condition=table==='investigation_stream_events'?"IF JSON_UNQUOTE(JSON_EXTRACT(NEW.event_json,'$.type')) = 'run.terminal' THEN ":table==='investigations'?"IF NEW.active_request_id IS NULL THEN ":table==='chat_messages'?"IF NEW.role = 'assistant' THEN ":'';
    await pool.query(`CREATE TRIGGER t05_completion_failure ${timing} ON ${table} FOR EACH ROW BEGIN ${condition}SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'T05_COMPLETION_SQL_FAILURE'; ${condition?'END IF;':''}END`);
    try {await expect(fixture.executor.execute(completionCommand())).rejects.toThrow('T05_COMPLETION_SQL_FAILURE');}
    finally {await pool.query('DROP TRIGGER t05_completion_failure');}
    const [staged]=await rows('SELECT * FROM agent_runs WHERE id=?',[binding.runId]);
    expect(staged.state).toBe('running');expect(staged.result_json.completionPending).toBe(true);
    expect(await rows("SELECT id FROM chat_messages WHERE role='assistant'")).toHaveLength(0);
    expect(await rows('SELECT id FROM investigation_results')).toHaveLength(0);
    expect((await rows('SELECT event_json FROM investigation_stream_events')).some(r=>r.event_json.type==='run.terminal'||r.event_json.type==='result.persisted')).toBe(false);
    expect(fixture.counts()).toEqual({providerCalls:2,toolCalls:1});
    await pool.query('UPDATE workflow_jobs SET lease_expires_at=DATE_SUB(NOW(),INTERVAL 1 SECOND) WHERE id=?',[binding.jobId]);
    const job=await new MysqlWorkflowStore(()=>pool as never).claim('t05-recovery',60,{types:['investigation.execute'],exclude:false});
    binding={...binding,workerId:'t05-recovery',fencingToken:job!.fencingToken};
    const recovery=completionFixture();expect((await recovery.executor.execute(completionCommand())).state).toBe('completed');
    expect(recovery.counts()).toEqual({providerCalls:0,toolCalls:0});
    const [version]=await rows('SELECT * FROM investigation_results');expect(Number(version.version)).toBe(1);
    await recovery.executor.execute(completionCommand());
    expect((await rows('SELECT * FROM investigation_results'))[0].id).toBe(version.id);
  });
  it.each(['cancel','scope','member','disabled'])('staged completion after %s withdrawal never publishes answer or V2, even after permission restoration', async mode => {
    const runs=new AgentRunService(()=>pool as never,authorization);
    if(mode==='member') {
      await pool.query('UPDATE investigations SET owner_id=102 WHERE id=?',[inv.id]);
      await pool.query('UPDATE chat_sessions SET user_id=102 WHERE session_id=?',[inv.sessionId]);
      await pool.query("INSERT INTO investigation_members (investigation_id,user_id,role,granted_by) VALUES (?,101,'operator',102)",[inv.id]);
    }
    await tx(c=>runs.stageInvestigationCompletion(c,canonical,owner,binding,{type:'complete',stopReason:'completed',finalContent:'withdrawn staged secret'}));
    if(mode==='cancel') await bridge.storeFor(owner).cancel({kind:'user',id:owner.userId},inv.id,binding.requestId);
    if(mode==='scope') await pool.query('DELETE FROM instance_permissions WHERE user_id=101 AND instance_id=102');
    if(mode==='member') await pool.query('DELETE FROM investigation_members WHERE investigation_id=? AND user_id=101',[inv.id]);
    if(mode==='disabled') await pool.query("UPDATE users SET status='inactive' WHERE id=101");
    const fixture=completionFixture();const terminal=await fixture.executor.execute(completionCommand());
    expect(terminal.state).toBe(mode==='cancel'?'cancelled':'failed');
    expect(fixture.counts()).toEqual({providerCalls:0,toolCalls:0});
    expect(await rows("SELECT id FROM chat_messages WHERE role='assistant'")).toHaveLength(0);
    expect(await rows('SELECT id FROM investigation_results')).toHaveLength(0);
    expect((await rows('SELECT result_json FROM agent_runs'))[0].result_json.event).toBeUndefined();
    await pool.query("UPDATE users SET status='active' WHERE id=101");
    if(mode==='scope') await pool.query("INSERT INTO instance_permissions (user_id,instance_id,access_level) VALUES (101,102,'read-only')");
    if(mode==='member') await pool.query("INSERT INTO investigation_members (investigation_id,user_id,role,granted_by) VALUES (?,101,'operator',102)",[inv.id]);
    await stream.snapshot(owner,inv.id);await stream.replay(owner,inv.id);
    expect(await rows('SELECT id FROM investigation_results')).toHaveLength(0);
  });
  it('follow-up request creates another Run and version while the first durable result remains immutable',async()=>{
    const firstFixture=completionFixture();await firstFixture.executor.execute(completionCommand());
    const [first]=await rows('SELECT * FROM investigation_results');
    const current=(await rows('SELECT version FROM investigations WHERE id=?',[inv.id]))[0];
    const accepted=await bridge.admit(owner,{investigationId:inv.id,message:'Follow up',idempotencyKey:randomUUID(),expectedVersion:Number(current.version)});
    const job=await new MysqlWorkflowStore(()=>pool as never).claim('t05-followup',60,{types:['investigation.execute'],exclude:false});
    // The prior completed workflow is still running in this direct executor fixture;
    // claim() selects only queued jobs, so the new request owns this distinct lease.
    binding={...binding,requestId:accepted.requestId,jobId:job!.id,workerId:'t05-followup',fencingToken:job!.fencingToken};
    const secondFixture=completionFixture();const second=await secondFixture.executor.execute(completionCommand());
    expect(second.state).toBe('completed');expect(second.id).not.toBe(first.run_id);
    const versions=await rows('SELECT * FROM investigation_results ORDER BY version');
    expect(versions.map(v=>Number(v.version))).toEqual([1,2]);expect(versions[0]).toEqual(first);
    expect(versions[1].request_id).toBe(accepted.requestId);expect(versions[1].run_id).toBe(second.id);
  });
  it('snapshot->subscription gap catches commits; unwatch supersedes a pending snapshot; periodic ACL closes without cancelling Run', async () => {
    const watch=new InvestigationWatchService(stream,60_000), sent:any[]=[]; let closed=false;
    const peer={send:(e:any)=>{sent.push(e);return true;},close:()=>{closed=true;}};
    const original=stream.snapshot.bind(stream);
    stream.snapshot=async(...args)=>{const snap=await original(...args); await evidence.put(owner,binding,'gap',input());return snap;};
    try {
      await watch.watch(peer,viewer,inv.id); const snap=sent[0]; expect(snap.type).toBe('investigation.snapshot');
      await watch.tick(); expect(sent.some(e=>e.type==='investigation.event'&&e.event.type==='evidence.added'&&e.event.sequence>snap.watermark)).toBe(true);
      await pool.query('DELETE FROM instance_permissions WHERE user_id=102 AND instance_id=102');
      await watch.tick(); expect(closed).toBe(true);
      expect((await rows('SELECT state FROM agent_runs WHERE id=?',[binding.runId]))[0].state).toBe('running');
    } finally {stream.snapshot=original;watch.dispose();}
    let release!:()=>void; const barrier=new Promise<void>(r=>{release=r;});
    stream.snapshot=async(...args)=>{const snap=await original(...args);await barrier;return snap;};
    const pending=new InvestigationWatchService(stream,60_000), events:any[]=[];
    const other={send:(e:any)=>{events.push(e);return true;},close:()=>{}};
    try {const promise=pending.watch(other,owner,inv.id); pending.unwatch(other,inv.id);release();await promise;expect(events).toEqual([]);}
    finally {stream.snapshot=original;pending.dispose();}
  });
  it('actual DirectAdapter WS authenticates JWT, watches, reconnects hash, unwatch and live revocation preserve Run', async () => {
    const workspace=await mkdtemp(join(tmpdir(),'slide-t05-ws-'));
    const savedPort=process.env.AGENT_WS_PORT; process.env.AGENT_WS_PORT='0';
    const watch=new InvestigationWatchService(stream,25);
    const adapter=new DirectAdapter({tools:new ToolRegistry(),llmProvider:{} as LLMProvider,actorContextService:contexts,
      investigationWatchService:watch,workspace,heartbeatIntervalMs:60_000});
    const sockets:WebSocket[]=[];
    const connect=async()=>{const ws=new WebSocket(`ws://127.0.0.1:${(adapter as any).wsServer.address().port}/ws`);sockets.push(ws);
      await once(ws,'open');const events:any[]=[];ws.on('message',v=>events.push(JSON.parse(v.toString())));
      ws.send(JSON.stringify({type:'auth',token:signAccessToken(owner,process.env.JWT_SECRET_KEY!)}));
      await eventually(()=>events.some(e=>e.type==='auth_ok'));return {ws,events};};
    try {
      await adapter.start(); if (!(adapter as any).wsServer.address()) await once((adapter as any).wsServer,'listening');
      const one=await connect();one.ws.send(JSON.stringify({type:'investigation.watch',id:inv.id}));
      await eventually(()=>one.events.some(e=>e.type==='investigation.snapshot'));
      const hash=one.events.find(e=>e.type==='investigation.snapshot').projectionHash;
      one.ws.close();await once(one.ws,'close'); expect((await rows('SELECT state FROM agent_runs'))[0].state).toBe('running');
      const two=await connect();two.ws.send(JSON.stringify({type:'investigation.watch',id:inv.id,afterSequence:0}));
      await eventually(()=>two.events.some(e=>e.type==='investigation.snapshot'));
      expect(two.events.find(e=>e.type==='investigation.snapshot').projectionHash).toBe(hash);
      two.ws.send(JSON.stringify({type:'investigation.unwatch',id:inv.id})); await eventually(()=>!(watch as any).peers.size);
      const count=two.events.length;await evidence.put(owner,binding,'after-unwatch',input());await watch.tick();expect(two.events).toHaveLength(count);
      two.ws.send(JSON.stringify({type:'investigation.watch',id:inv.id}));await eventually(()=>two.events.filter(e=>e.type==='investigation.snapshot').length===2);
      await pool.query("CREATE TRIGGER t05_observation_fault BEFORE INSERT ON investigation_stream_events FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='FIXTURE_OBSERVATION_UNAVAILABLE'");
      await pool.query('UPDATE investigations SET version=version+1 WHERE id=?', [inv.id]);
      const failing = once(two.ws, 'close');
      await watch.tick();
      expect((await failing)[0]).toBe(1011);
      expect(two.events.some(e => e.type === 'investigation.event' && e.event.type === 'investigation.changed' && e.event.payload.version > 1)).toBe(false);
      await pool.query('DROP TRIGGER t05_observation_fault');
      const recovered = await connect();
      recovered.ws.send(JSON.stringify({type:'investigation.watch',id:inv.id}));
      await eventually(() => recovered.events.some(e => e.type === 'investigation.snapshot'));
      expect(recovered.events.find(e => e.type === 'investigation.snapshot').metadata.version).toBeGreaterThan(1);
      recovered.ws.send(JSON.stringify({type:'investigation.unwatch',id:inv.id}));
      await eventually(() => !(watch as any).peers.size);
      await pool.query("CREATE TRIGGER t05_initial_observation_fault BEFORE INSERT ON investigation_stream_events FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='FIXTURE_INITIAL_OBSERVATION_UNAVAILABLE'");
      await pool.query('UPDATE investigations SET version=version+1 WHERE id=?', [inv.id]);
      const initialFailure = await connect();
      const initialClosing = once(initialFailure.ws, 'close');
      initialFailure.ws.send(JSON.stringify({type:'investigation.watch',id:inv.id}));
      expect((await initialClosing)[0]).toBe(1011);
      expect(initialFailure.events.some(e => e.type === 'investigation.snapshot' || e.type === 'investigation.event' || e.type === 'investigation.error')).toBe(false);
      await pool.query('DROP TRIGGER t05_initial_observation_fault');
      recovered.ws.send(JSON.stringify({type:'investigation.watch',id:inv.id}));
      await eventually(() => recovered.events.filter(e => e.type === 'investigation.snapshot').length === 2);
      await pool.query('DELETE FROM instance_permissions WHERE user_id=101 AND instance_id=102');await watch.tick();
      // MAX-684: resource loss withdraws observation, not the authenticated login.
      await eventually(() => recovered.events.some(e => e.type === 'investigation.error' && e.code === 'INVESTIGATION_NOT_FOUND'));
      expect(recovered.ws.readyState).toBe(WebSocket.OPEN);
      expect((watch as any).peers.size).toBe(0);
      expect((await rows('SELECT state FROM agent_runs'))[0].state).toBe('running');
      await pool.query("INSERT INTO instance_permissions(user_id,instance_id,access_level) VALUES(101,102,'read-only')");
      recovered.ws.send(JSON.stringify({type:'investigation.watch',id:inv.id}));
      await eventually(() => recovered.events.filter(e => e.type === 'investigation.snapshot').length === 3);
    } finally {for(const ws of sockets)ws.terminate();await adapter.dispose(); if(savedPort===undefined)delete process.env.AGENT_WS_PORT;else process.env.AGENT_WS_PORT=savedPort;await rm(workspace,{recursive:true,force:true});}
  },20_000);

  it('persists only grounded metric claims through formal InvestigationExecutor and MySQL result readback (Round-14 P1-2, P1-3, P2-1)', async () => {
    const t0 = Date.parse('2026-11-29T04:20:00.000Z');
    const peak17 = Date.parse('2026-11-29T04:25:00.000Z');
    const latest17 = Date.parse('2026-11-29T04:39:50.000Z');
    const receiptA = {
      success: true,
      data: {
        source: 'hertzbeat',
        resource: { type: 'instance', id: 101 },
        window: { from: t0, to: Date.parse('2026-11-29T04:29:00.000Z') },
        metrics: [{
          id: 'mysql.threads.connected',
          unit: 'count',
          status: 'available',
          series: [{
            dimension: null,
            points: [
              { time: t0, value: 4 },
              { time: Date.parse('2026-11-29T04:22:00.000Z'), value: 16 },
              { time: Date.parse('2026-11-29T04:24:00.000Z'), value: 16 },
              { time: Date.parse('2026-11-29T04:26:00.000Z'), value: 4 },
              { time: Date.parse('2026-11-29T04:28:00.000Z'), value: 4 },
            ],
          }],
        }],
      },
    };
    const receiptD2 = {
      success: true,
      data: {
        source: 'hertzbeat',
        resource: { type: 'instance', id: 101 },
        window: { from: t0, to: Date.parse('2026-11-29T04:40:00.000Z') },
        metrics: [{
          id: 'mysql.threads.connected',
          unit: 'count',
          status: 'partial',
          dimension: { id: 'database' },
          series: Array.from({ length: 50 }, (_, i) => i === 17
            ? {
              dimension: 'db_orders_17',
              points: [{ time: peak17, value: 16 }],
              projectionSummary: {
                method: 'peak',
                inputPoints: 120,
                validPoints: 120,
                peak: { time: peak17, value: 16 },
                trough: { time: t0, value: 4 },
                latest: { time: latest17, value: 4 },
                outputPoints: 1,
                truncated: true,
              },
            }
            : {
              dimension: `db_svc_${String(i).padStart(2, '0')}`,
              points: [{ time: t0, value: 4 }],
              projectionSummary: {
                method: 'peak',
                inputPoints: 120,
                validPoints: 120,
                peak: { time: t0, value: 4 },
                trough: { time: t0, value: 4 },
                latest: { time: latest17, value: 4 },
                outputPoints: 1,
                truncated: true,
              },
            }),
        }],
      },
    };
    const cases: Array<[string, Record<string, unknown>, boolean]> = [
      ['mysql.threads.connected 在 04:22–04:24Z 峰值为 16。', receiptA, true],
      ['mysql.threads.connected 在 04:26–04:28Z 峰值为 16。', receiptA, false],
      ['mysql.threads.connected 返回 4 个时间点。', receiptA, false],
      ['mysql.threads.connected 返回 5 个时间点。', receiptA, true],
      ['db_orders_17 的 mysql.threads.connected 峰值大于 4。', receiptD2, true],
      ['db_orders_17 的 mysql.threads.connected 峰值大于 16。', receiptD2, false],
      ['db_orders_17 的 mysql.threads.connected 峰值小于 16。', receiptD2, false],
      [`db_orders_17 的 mysql.threads.connected 峰值为 16 @2026-11-29T04:25:00Z（epoch ${peak17}），latest=4 @2026-11-29T04:39:50Z（epoch ${latest17}）；是本次返回的 50 个库中唯一峰值大于 4 的维度。`, receiptD2, true],
      ['db_orders_17 的 mysql.threads.connected 最新值为 16。', receiptD2, false],
      ['db_orders_17 的 mysql.threads.connected 最新值为 4。', receiptD2, true],
      ['db_orders_17 的 mysql.threads.connected 最低值为 16。', receiptD2, false],
    ];

    const wfStore = new MysqlWorkflowStore(() => pool as never);
    for (let caseIdx = 0; caseIdx < cases.length; caseIdx++) {
      const [stmt, receipt, expectedPublished] = cases[caseIdx];
      const created = await bridge.create(
        owner,
        {
          idempotencyKey: randomUUID(),
          title: 'Round-14 publication control',
          goal: 'Verify formal publication gate',
          profileId: 'ops',
          profileVersion: 5,
          resources: [{ type: 'instance', id: 101, role: 'primary' }],
          context: { subject: { kind: 'resource', resource: { type: 'instance', id: 101 } } },
        },
        { message: 'Verify metric grounding', idempotencyKey: randomUUID() },
      );
      const reqId = created.acceptance!.requestId;
      const workerId = `r14-worker-${randomUUID().slice(0, 8)}`;
      const job = await wfStore.claim(workerId, 60, { types: ['investigation.execute'], exclude: false });
      expect(job).not.toBeNull();
      let providerCalls = 0;
      const provider: LLMProvider = {
        getDefaultModel: () => 'controlled-r14-publication',
        getModelCapabilities: () => ({
          model: 'controlled-r14-publication',
          contextWindowTokens: 65536,
          preferredOutputTokens: 4096,
          maxOutputTokens: 4096,
          source: 'configuration',
          version: 'r14-fixture/v1',
        }),
        chatStream: async () => { throw new Error('NO_EXTERNAL_MODEL'); },
        chat: async () => {
          providerCalls += 1;
          return providerCalls === 1
            ? {
              content: null,
              finishReason: 'tool_calls',
              toolCalls: [{
                id: 'metrics-call',
                name: 'query_metrics',
                arguments: {
                  mode: 'history',
                  resourceType: 'instance',
                  resourceId: 101,
                  metric_ids: ['mysql.threads.connected'],
                  from: '2026-11-29T04:20:00.000Z',
                  to: '2026-11-29T04:40:00.000Z',
                  interval: '1m',
                },
              }],
              hasToolCalls: true,
              shouldExecuteTools: true,
              usage: { prompt_tokens: 20, completion_tokens: 10 },
            }
            : {
              content: JSON.stringify({
                analysisVersion: 1,
                summary: stmt,
                claims: [{ statement: stmt, supportingToolCallIds: ['metrics-call'], contradictingToolCallIds: [] }],
                hypotheses: [],
                unresolvedQuestions: [],
                recommendations: [],
              }),
              finishReason: 'stop',
              toolCalls: [],
              hasToolCalls: false,
              shouldExecuteTools: false,
              usage: { prompt_tokens: 20, completion_tokens: 10 },
            };
        },
      };
      const tools = new ToolRegistry();
      tools.register({
        name: 'query_metrics',
        description: 'Controlled metric receipt replay',
        parameters: { type: 'object', properties: {} },
        readOnly: true,
        concurrencySafe: true,
        exclusive: false,
        execute: async () => structuredClone(receipt),
      });
      const executor = new InvestigationExecutor({
        pool: () => pool,
        authorization,
        providerForPurpose: async () => provider,
        runtimeContext: { contextWindowTokens: 65536, maxTokens: 4096, summaryMaxTokens: 2048 },
        toolsForActor: () => tools,
        budget: { domain: `r14-publication-fixture-${caseIdx}`, policy: investigationBudgetConfiguration().policy },
      });
      const terminal = await executor.execute({
        investigationId: created.investigation.id,
        requestId: reqId,
        job: { id: job!.id, type: 'investigation.execute', payload: { investigationId: created.investigation.id, requestId: reqId }, attempts: 1, maxAttempts: 5, fencingToken: job!.fencingToken },
        context: { workerId, fencingToken: job!.fencingToken, signal: new AbortController().signal },
      });
      expect(terminal.state, `case ${caseIdx} (${stmt}): ${JSON.stringify(terminal)}`).toBe('completed');
      const storedRows = await rows('SELECT result_json FROM investigation_results WHERE investigation_id = ?', [created.investigation.id]);
      const readback = await new InvestigationResultStore(() => pool, authorization).list(owner, created.investigation.id);
      expect(storedRows).toHaveLength(1);
      expect(readback.items).toHaveLength(1);
      const published = readback.items[0]?.result?.summary === stmt;
      expect(storedRows[0]?.result_json?.summary).toBe(readback.items[0]?.result?.summary);
      expect(published, `statement: ${stmt}`).toBe(expectedPublished);
    }
  }, 60_000);

  it('enforces Round-15 interval-scoping and atomic conjunct fault polarity end-to-end through InvestigationExecutor and MySQL readback', async () => {
    const t20 = Date.parse('2026-11-29T04:20:00.000Z');
    const t22 = Date.parse('2026-11-29T04:22:00.000Z');
    const t24 = Date.parse('2026-11-29T04:24:00.000Z');
    const t26 = Date.parse('2026-11-29T04:26:00.000Z');
    const t28 = Date.parse('2026-11-29T04:28:00.000Z');
    const receiptA = {
      success: true,
      data: {
        source: 'hertzbeat',
        resource: { type: 'instance', id: 101 },
        window: { from: t20, to: Date.parse('2026-11-29T04:29:00.000Z') },
        metrics: [{
          id: 'mysql.threads.connected',
          unit: 'count',
          status: 'available',
          series: [{
            points: [
              { time: t20, value: 4 },
              { time: t22, value: 16 },
              { time: t24, value: 16 },
              { time: t26, value: 4 },
              { time: t28, value: 4 },
            ],
          }],
        }],
      },
    };
    const receiptDiscover = {
      success: true,
      data: {
        source: 'hertzbeat',
        resource: { type: 'instance', id: 101 },
        metrics: [{ id: 'mysql.threads.connected', unit: 'count' }],
      },
    };
    const receiptLockWait = {
      success: true,
      data: {
        source: 'database_direct',
        resource: { type: 'instance', id: 101 },
        observedAt: '2026-11-29T04:30:00.000Z',
        rows: [],
        session_states: [
          { command: 'Query', activity_state: 'updating', session_count: 1, max_duration_seconds: 48 },
          { command: 'Sleep', activity_state: 'NONE', session_count: 2, max_duration_seconds: 52 },
        ],
        lock_wait_chains: {
          edges: [{ waiting_session_id: 'w1', blocking_session_id: 's41' }],
          root_blockers: [{ session_id: 's41', command: 'Sleep', blocked_session_count: 1 }],
          has_cycle: false,
          graph_complete: true,
          truncated: false,
        },
      },
    };

    const metricCases: Array<[string, boolean]> = [
      ['mysql.threads.connected 在 04:26–04:28Z，峰值为 4。', true],
      ['mysql.threads.connected 在 04:26–04:28Z，峰值为 16。', false],
      ['在 04:26–04:28Z，mysql.threads.connected 的峰值为 4。', true],
      ['在 04:26–04:28Z，mysql.threads.connected 的峰值为 16。', false],
      ['mysql.threads.connected 在 04:22–04:24Z，最低值为 16。', true],
      ['mysql.threads.connected 在 04:22–04:24Z，最低值为 4。', false],
      ['mysql.threads.connected 在 04:22–04:24Z，最新值为 16。', true],
      ['mysql.threads.connected 在 04:22–04:24Z，最新值为 4。', false],
      ['mysql.threads.connected 在 04:22–04:24Z 峰值为 16、最新值为 16。', true],
      ['mysql.threads.connected 在 04:22–04:24Z 峰值为 16、最新值为 4。', false],
      ['mysql.threads.connected 在 04:26–04:28Z 返回 2 个时间点。', true],
      ['mysql.threads.connected 在 04:26–04:28Z 返回 5 个时间点。', false],
      ['mysql.threads.connected 在 04:22–04:24Z 之外的峰值为 4。', true],
      ['mysql.threads.connected 在 04:22–04:24Z 之外的峰值为 16。', false],
    ];
    const faultCases: Array<[string, boolean]> = [
      ['监控目录中没有锁等待时长指标定义。', true],
      ['现场存在锁等待但监控目录中没有对应指标定义。', true],
      ['现场没有锁等待且监控目录中也没有对应指标定义。', false],
      ['现场没有锁等待且没有相应告警规则。', false],
      ['现场无锁等待且监控目录缺少相关指标。', false],
      ['没有锁等待和指标定义。', false],
    ];

    const wfStore = new MysqlWorkflowStore(() => pool as never);
    await pool.query("INSERT IGNORE INTO role_permissions (role_id, permission_id) SELECT 101, id FROM permissions WHERE code = 'instance:query'");
    try {
    const queryOwner = await contexts.loadActiveActor(101);
    const runCase = async (
      caseKey: string,
      stmt: string,
      expectedPublished: boolean,
      mode: 'metrics' | 'fault',
    ) => {
      const created = await bridge.create(
        queryOwner,
        {
          idempotencyKey: randomUUID(),
          title: `Round-15 ${caseKey}`,
          goal: 'Verify formal publication gate',
          profileId: 'ops',
          profileVersion: 5,
          resources: [{ type: 'instance', id: 101, role: 'primary' }],
          context: { subject: { kind: 'resource', resource: { type: 'instance', id: 101 } } },
        },
        { message: 'Verify Round-15 grounding', idempotencyKey: randomUUID() },
      );
      const reqId = created.acceptance!.requestId;
      const workerId = `r15-worker-${randomUUID().slice(0, 8)}`;
      const job = await wfStore.claim(workerId, 60, { types: ['investigation.execute'], exclude: false });
      expect(job).not.toBeNull();
      let providerCalls = 0;
      const toolCalls = mode === 'metrics'
        ? [{
          id: 'metrics-call',
          name: 'query_metrics',
          arguments: {
            mode: 'history',
            resourceType: 'instance',
            resourceId: 101,
            metric_ids: ['mysql.threads.connected'],
            from: '2026-11-29T04:20:00.000Z',
            to: '2026-11-29T04:29:00.000Z',
            interval: '1m',
          },
        }]
        : [
          {
            id: 'discover-call',
            name: 'query_metrics',
            arguments: { mode: 'discover', resourceType: 'instance', resourceId: 101 },
          },
          {
            id: 'activity-call',
            name: 'read_mysql_activity',
            arguments: { instance_id: 101 },
          },
        ];
      const supportingIds = toolCalls.map(c => c.id);
      const provider: LLMProvider = {
        getDefaultModel: () => 'controlled-r15-publication',
        getModelCapabilities: () => ({
          model: 'controlled-r15-publication',
          contextWindowTokens: 65536,
          preferredOutputTokens: 4096,
          maxOutputTokens: 4096,
          source: 'configuration',
          version: 'r15-fixture/v1',
        }),
        chatStream: async () => { throw new Error('NO_EXTERNAL_MODEL'); },
        chat: async () => {
          providerCalls += 1;
          return providerCalls === 1
            ? {
              content: null,
              finishReason: 'tool_calls',
              toolCalls,
              hasToolCalls: true,
              shouldExecuteTools: true,
              usage: { prompt_tokens: 20, completion_tokens: 10 },
            }
            : {
              content: JSON.stringify({
                analysisVersion: 1,
                summary: stmt,
                claims: [{ statement: stmt, supportingToolCallIds: supportingIds, contradictingToolCallIds: [] }],
                hypotheses: [],
                unresolvedQuestions: [],
                recommendations: [],
              }),
              finishReason: 'stop',
              toolCalls: [],
              hasToolCalls: false,
              shouldExecuteTools: false,
              usage: { prompt_tokens: 20, completion_tokens: 10 },
            };
        },
      };
      const tools = new ToolRegistry();
      tools.register({
        name: 'query_metrics',
        description: 'Controlled metric receipt replay',
        parameters: { type: 'object', properties: {} },
        readOnly: true,
        concurrencySafe: true,
        exclusive: false,
        execute: async () => structuredClone(mode === 'metrics' ? receiptA : receiptDiscover),
      });
      if (mode === 'fault') {
        tools.register({
          name: 'read_mysql_activity',
          description: 'Controlled live lock-wait receipt replay',
          parameters: { type: 'object', properties: {} },
          readOnly: true,
          concurrencySafe: true,
          exclusive: false,
          execute: async () => structuredClone(receiptLockWait),
        });
      }
      const executor = new InvestigationExecutor({
        pool: () => pool,
        authorization,
        providerForPurpose: async () => provider,
        runtimeContext: { contextWindowTokens: 65536, maxTokens: 4096, summaryMaxTokens: 2048 },
        toolsForActor: () => tools,
        budget: { domain: `r15-publication-fixture-${caseKey}`, policy: investigationBudgetConfiguration().policy },
      });
      const terminal = await executor.execute({
        investigationId: created.investigation.id,
        requestId: reqId,
        job: { id: job!.id, type: 'investigation.execute', payload: { investigationId: created.investigation.id, requestId: reqId }, attempts: 1, maxAttempts: 5, fencingToken: job!.fencingToken },
        context: { workerId, fencingToken: job!.fencingToken, signal: new AbortController().signal },
      });
      expect(terminal.state, `${caseKey} (${stmt}): ${JSON.stringify(terminal)}`).toBe('completed');
      const storedRows = await rows('SELECT result_json FROM investigation_results WHERE investigation_id = ?', [created.investigation.id]);
      const readback = await new InvestigationResultStore(() => pool, authorization).list(queryOwner, created.investigation.id);
      expect(storedRows).toHaveLength(1);
      expect(readback.items).toHaveLength(1);
      const published = readback.items[0]?.result?.summary === stmt;
      expect(storedRows[0]?.result_json?.summary).toBe(readback.items[0]?.result?.summary);
      expect(published, `statement: ${stmt}`).toBe(expectedPublished);
    };

    for (let i = 0; i < metricCases.length; i++) {
      await runCase(`metric-${i}`, metricCases[i][0], metricCases[i][1], 'metrics');
    }
    for (let i = 0; i < faultCases.length; i++) {
      await runCase(`fault-${i}`, faultCases[i][0], faultCases[i][1], 'fault');
    }
    } finally {
      await pool.query("DELETE FROM role_permissions WHERE role_id = 101 AND permission_id IN (SELECT id FROM permissions WHERE code = 'instance:query')");
    }
  }, 90_000);

  it('enforces Round-16 command-scoped session counts, positional intervals, and conjunct-scoped uncertainty through InvestigationExecutor and MySQL readback', async () => {
    const t20 = Date.parse('2026-11-29T04:20:00.000Z');
    const t22 = Date.parse('2026-11-29T04:22:00.000Z');
    const t24 = Date.parse('2026-11-29T04:24:00.000Z');
    const t26 = Date.parse('2026-11-29T04:26:00.000Z');
    const t28 = Date.parse('2026-11-29T04:28:00.000Z');
    const receiptMetric = {
      success: true,
      data: {
        source: 'hertzbeat',
        resource: { type: 'instance', id: 101 },
        window: { from: t20, to: Date.parse('2026-11-29T04:29:00.000Z') },
        metrics: [{
          id: 'mysql.threads.connected',
          unit: 'count',
          status: 'available',
          series: [{
            points: [
              { time: t20, value: 4 },
              { time: t22, value: 16 },
              { time: t24, value: 16 },
              { time: t26, value: 4 },
              { time: t28, value: 4 },
            ],
          }],
        }],
      },
    };
    const receiptActivity = {
      success: true,
      data: {
        source: 'database_direct',
        resource: { type: 'instance', id: 101 },
        observedAt: '2026-11-29T04:30:00.000Z',
        rows: [],
        truncated: false,
        session_states: [
          { command: 'Query', activity_state: 'updating', session_count: 7, max_duration_seconds: 48 },
          { command: 'Sleep', activity_state: 'NONE', session_count: 1, max_duration_seconds: 52 },
        ],
        lock_wait_chains: {
          edges: [{ waiting_session_id: 'w1', blocking_session_id: 's41' }],
          root_blockers: [{ session_id: 's41', command: 'Sleep', blocked_session_count: 1 }],
          has_cycle: false,
          graph_complete: true,
          truncated: false,
        },
      },
    };

    const cases: Array<[string, string, boolean]> = [
      // P1-1: command-scoped & total session counts
      ['sess-sleep-1', 'mysql.threads.connected 最新值为 4 且现场 Sleep 会话数为 1。', true],
      ['sess-sleep-7', 'mysql.threads.connected 最新值为 4 且现场 Sleep 会话数为 7。', false],
      ['sess-sleep-8', 'mysql.threads.connected 最新值为 4 且现场 Sleep 会话数为 8。', false],
      ['sess-query-7', 'mysql.threads.connected 最新值为 4 且现场 Query 会话数为 7。', true],
      ['sess-query-1', 'mysql.threads.connected 最新值为 4 且现场 Query 会话数为 1。', false],
      ['sess-total-8', '现场会话总数为 8。', true],
      ['sess-total-7', '现场会话总数为 7。', false],
      // P1-2: positional interval preservation
      ['int-point-4', 'mysql.threads.connected 在 04:25–04:29Z，峰值为 4且 04:28Z 的值为 4。', true],
      ['int-point-16', 'mysql.threads.connected 在 04:25–04:29Z，峰值为 16且 04:28Z 的值为 4。', false],
      ['int-pair-4', 'mysql.threads.connected 在 04:25–04:29Z，峰值为 4而在 04:21–04:24Z 峰值为 16。', true],
      ['int-pair-16', 'mysql.threads.connected 在 04:25–04:29Z，峰值为 16而在 04:21–04:24Z 峰值为 16。', false],
      ['int-reset-4', 'mysql.threads.connected 在 04:25–04:29Z，峰值为 4而全程峰值为 16。', true],
      ['int-reset-16', 'mysql.threads.connected 在 04:25–04:29Z，峰值为 16而全程峰值为 16。', false],
      ['int-unknown-4', 'mysql.threads.connected 在 04:25–04:29Z 的峰值为 4但无法确认根因。', true],
      ['int-unknown-16', 'mysql.threads.connected 在 04:25–04:29Z 的峰值为 16但无法确认根因。', false],
      // P1-3: conjunct-scoped uncertainty & empty-graph/un-observed denial
      ['fault-pos-unc', '现场存在锁等待但无法确认根因。', true],
      ['fault-neg-unc', '现场没有锁等待但无法确认根因。', false],
      ['fault-unc-first', '无法确认根因但现场没有锁等待。', false],
      ['fault-unobs', '现场未观测到锁等待。', false],
      ['fault-empty-graph', '现场锁等待图为空。', false],
      ['fault-normal-graph', '现场锁等待图完整且未截断。', true],
    ];

    const wfStore = new MysqlWorkflowStore(() => pool as never);
    await pool.query("INSERT IGNORE INTO role_permissions (role_id, permission_id) SELECT 101, id FROM permissions WHERE code = 'instance:query'");
    try {
      const queryOwner = await contexts.loadActiveActor(101);
      for (const [caseKey, stmt, expectedPublished] of cases) {
        const created = await bridge.create(
          queryOwner,
          {
            idempotencyKey: randomUUID(),
            title: `Round-16 ${caseKey}`,
            goal: 'Verify formal publication gate',
            profileId: 'ops',
            profileVersion: 5,
            resources: [{ type: 'instance', id: 101, role: 'primary' }],
            context: { subject: { kind: 'resource', resource: { type: 'instance', id: 101 } } },
          },
          { message: 'Verify Round-16 grounding', idempotencyKey: randomUUID() },
        );
        const reqId = created.acceptance!.requestId;
        const workerId = `r16-worker-${randomUUID().slice(0, 8)}`;
        const job = await wfStore.claim(workerId, 60, { types: ['investigation.execute'], exclude: false });
        expect(job).not.toBeNull();
        let providerCalls = 0;
        const provider: LLMProvider = {
          getDefaultModel: () => 'controlled-r16-publication',
          getModelCapabilities: () => ({
            model: 'controlled-r16-publication',
            contextWindowTokens: 65536,
            preferredOutputTokens: 4096,
            maxOutputTokens: 4096,
            source: 'configuration',
            version: 'r16-fixture/v1',
          }),
          chatStream: async () => { throw new Error('NO_EXTERNAL_MODEL'); },
          chat: async () => {
            providerCalls += 1;
            return providerCalls === 1
              ? {
                content: null,
                finishReason: 'tool_calls',
                toolCalls: [
                  {
                    id: 'metrics-call',
                    name: 'query_metrics',
                    arguments: {
                      mode: 'history',
                      resourceType: 'instance',
                      resourceId: 101,
                      metric_ids: ['mysql.threads.connected'],
                      from: '2026-11-29T04:20:00.000Z',
                      to: '2026-11-29T04:29:00.000Z',
                      interval: '1m',
                    },
                  },
                  {
                    id: 'activity-call',
                    name: 'read_mysql_activity',
                    arguments: { instance_id: 101 },
                  },
                ],
                hasToolCalls: true,
                shouldExecuteTools: true,
                usage: { prompt_tokens: 20, completion_tokens: 10 },
              }
              : {
                content: JSON.stringify({
                  analysisVersion: 1,
                  summary: stmt,
                  claims: [{ statement: stmt, supportingToolCallIds: ['metrics-call', 'activity-call'], contradictingToolCallIds: [] }],
                  hypotheses: [],
                  unresolvedQuestions: [],
                  recommendations: [],
                }),
                finishReason: 'stop',
                toolCalls: [],
                hasToolCalls: false,
                shouldExecuteTools: false,
                usage: { prompt_tokens: 20, completion_tokens: 10 },
              };
          },
        };
        const tools = new ToolRegistry();
        tools.register({
          name: 'query_metrics',
          description: 'Controlled metric receipt replay',
          parameters: { type: 'object', properties: {} },
          readOnly: true,
          concurrencySafe: true,
          exclusive: false,
          execute: async () => structuredClone(receiptMetric),
        });
        tools.register({
          name: 'read_mysql_activity',
          description: 'Controlled live session and lock-wait receipt replay',
          parameters: { type: 'object', properties: {} },
          readOnly: true,
          concurrencySafe: true,
          exclusive: false,
          execute: async () => structuredClone(receiptActivity),
        });
        const executor = new InvestigationExecutor({
          pool: () => pool,
          authorization,
          providerForPurpose: async () => provider,
          runtimeContext: { contextWindowTokens: 65536, maxTokens: 4096, summaryMaxTokens: 2048 },
          toolsForActor: () => tools,
          budget: { domain: `r16-publication-fixture-${caseKey}`, policy: investigationBudgetConfiguration().policy },
        });
        const terminal = await executor.execute({
          investigationId: created.investigation.id,
          requestId: reqId,
          job: { id: job!.id, type: 'investigation.execute', payload: { investigationId: created.investigation.id, requestId: reqId }, attempts: 1, maxAttempts: 5, fencingToken: job!.fencingToken },
          context: { workerId, fencingToken: job!.fencingToken, signal: new AbortController().signal },
        });
        expect(terminal.state, `${caseKey} (${stmt}): ${JSON.stringify(terminal)}`).toBe('completed');
        const storedRows = await rows('SELECT result_json FROM investigation_results WHERE investigation_id = ?', [created.investigation.id]);
        const readback = await new InvestigationResultStore(() => pool, authorization).list(queryOwner, created.investigation.id);
        expect(storedRows).toHaveLength(1);
        expect(readback.items).toHaveLength(1);
        const published = readback.items[0]?.result?.summary === stmt;
        expect(storedRows[0]?.result_json?.summary).toBe(readback.items[0]?.result?.summary);
        expect(published, `statement: ${stmt}`).toBe(expectedPublished);
      }
    } finally {
      await pool.query("DELETE FROM role_permissions WHERE role_id = 101 AND permission_id IN (SELECT id FROM permissions WHERE code = 'instance:query')");
    }
  }, 90_000);

  it('enforces Round-17 per-section degraded_sections, natural-order cardinality slots, and dedicated alert ID/threshold binding through InvestigationExecutor and MySQL readback', async () => {
    const owner = await contexts.loadActiveActor(101);
    const t22 = Date.parse('2026-11-29T04:22:00.000Z');
    const t30 = Date.parse('2026-11-29T04:30:00.000Z');
    const edges28: Array<Record<string, unknown>> = [];
    for (let i = 1; i <= 7; i++) {
      edges28.push({ waiting_session_id: `w${i}`, waiting_trx_id: `trx_w${i}`, blocking_session_id: 's30', blocking_trx_id: 'trx_s30' });
      for (let j = 1; j < i; j++) {
        edges28.push({ waiting_session_id: `w${i}`, waiting_trx_id: `trx_w${i}`, blocking_session_id: `w${j}`, blocking_trx_id: `trx_w${j}` });
      }
    }
    const receipts = {
      healthy: {
        success: true,
        data: {
          instanceId: 101,
          source: 'database_direct',
          observedAt: '2026-11-29T04:30:00.000Z',
          rows: [],
          session_states: [
            { command: 'Query', activity_state: 'updating', session_count: 7, max_duration_seconds: 44 },
            { command: 'Sleep', activity_state: 'NONE', session_count: 1, max_duration_seconds: 45 },
          ],
          active_transactions: [],
          lock_wait_chains: {
            edges: edges28,
            root_blockers: [{ session_id: 's30', trx_id: 'trx_s30', command: 'Sleep', blocked_session_count: 7 }],
            has_cycle: false,
            graph_complete: true,
            truncated: false,
          },
          truncated: false,
        },
      },
      sessionDegraded: {
        success: true,
        data: {
          instanceId: 101,
          source: 'database_direct',
          observedAt: '2026-11-29T04:30:00.000Z',
          rows: [],
          session_states: [],
          active_transactions: [],
          lock_wait_chains: {
            edges: edges28,
            root_blockers: [{ session_id: 's30', trx_id: 'trx_s30', command: 'Sleep', blocked_session_count: 7 }],
            has_cycle: false,
            graph_complete: true,
            truncated: false,
          },
          truncated: false,
          degraded_sections: [{ section: 'session_states', reason: 'PROTOCOL_SEQUENCE_TIMEOUT' }],
        },
      },
      locksDegraded: {
        success: true,
        data: {
          instanceId: 101,
          source: 'database_direct',
          observedAt: '2026-11-29T04:30:00.000Z',
          rows: [],
          session_states: [{ command: 'Sleep', activity_state: 'NONE', session_count: 2, max_duration_seconds: 10 }],
          active_transactions: [],
          lock_wait_chains: null,
          truncated: false,
          degraded_sections: [{ section: 'lock_wait_chains', reason: 'PROTOCOL_SEQUENCE_TIMEOUT' }],
        },
      },
      alertProd: {
        success: true,
        status: 'success',
        summary: '返回 1 条已确认的活动告警',
        data: {
          source: 'hertzbeat',
          alerts: [{
            source: 'hertzbeat',
            id: 9001,
            resource: { type: 'instance', id: 101 },
            title: '当前连接线程数',
            status: 'firing',
            severity: 'warning',
            level: 'warning',
            startedAt: t22,
            endedAt: null,
            lastSeenAt: t30,
            created_at: '2026-11-29T04:22:00.000Z',
            instance_id: 101,
          }],
          total: 1,
          partial: false,
          truncated: false,
          lastSuccessAt: t30,
        },
      },
    };

    type R17Case = { key: string; mode: 'activity' | 'alert'; receipt: unknown; stmt: string; summary?: string; expected: boolean };
    const cases: R17Case[] = [
      // P1-1 degraded_sections
      { key: 'deg-sess-sleep-0', mode: 'activity', receipt: receipts.sessionDegraded, stmt: '现场 Sleep 会话数为 0。', expected: false },
      { key: 'deg-sess-query-0', mode: 'activity', receipt: receipts.sessionDegraded, stmt: '现场 Query 会话数为 0。', expected: false },
      { key: 'deg-sess-total-0', mode: 'activity', receipt: receipts.sessionDegraded, stmt: '现场会话总数为 0。', expected: false },
      { key: 'deg-sess-unknown', mode: 'activity', receipt: receipts.sessionDegraded, stmt: '会话状态采集失败，无法确认当前会话总数。', expected: true },
      { key: 'deg-locks-sleep-2', mode: 'activity', receipt: receipts.locksDegraded, stmt: '现场 Sleep 会话数为 2。', expected: true },
      { key: 'deg-locks-empty', mode: 'activity', receipt: receipts.locksDegraded, stmt: '现场锁等待图为空。', expected: false },
      { key: 'deg-locks-edges-0', mode: 'activity', receipt: receipts.locksDegraded, stmt: '现场有 0 条等待边。', expected: false },
      // P1-2 natural-order cardinality slots
      { key: 'nat-group-ok', mode: 'activity', receipt: receipts.healthy, stmt: '现场快照显示8个会话：7个为Query/updating，1个为Sleep。', expected: true },
      { key: 'nat-group-swap', mode: 'activity', receipt: receipts.healthy, stmt: '现场快照显示8个会话：1个为Query/updating，7个为Sleep。', expected: false },
      { key: 'nat-total-claim-bad', mode: 'activity', receipt: receipts.healthy, stmt: '现场快照显示7个会话。', expected: false },
      { key: 'nat-total-summary-bad', mode: 'activity', receipt: receipts.healthy, stmt: '现场快照显示8个会话。', summary: '现场快照显示7个会话。', expected: false },
      { key: 'nat-wait-ok', mode: 'activity', receipt: receipts.healthy, stmt: '实际等待事务为7个，等待边为28条。', expected: true },
      { key: 'nat-wait-swap', mode: 'activity', receipt: receipts.healthy, stmt: '实际等待事务为28个，等待边为7条。', expected: false },
      // P1-3 dedicated production alert ID / threshold binding
      { key: 'alert-9001-ok', mode: 'alert', receipt: receipts.alertProd, stmt: '实例 101 的当前连接线程数告警 (id 9001, warning) 仍为 firing。', expected: true },
      { key: 'alert-101-bad', mode: 'alert', receipt: receipts.alertProd, stmt: '实例 101 的当前连接线程数告警 (id 101, warning) 仍为 firing。', expected: false },
      { key: 'alert-9999-bad', mode: 'alert', receipt: receipts.alertProd, stmt: '实例 101 的当前连接线程数告警 (id 9999, warning) 仍为 firing。', expected: false },
      { key: 'alert-count-id-ok', mode: 'alert', receipt: receipts.alertProd, stmt: '活跃告警 1 条，id=9001，status=firing。', expected: true },
      { key: 'alert-count-id-bad', mode: 'alert', receipt: receipts.alertProd, stmt: '活跃告警 1 条，id=101，status=firing。', expected: false },
      { key: 'alert-inst-mismatch', mode: 'alert', receipt: receipts.alertProd, stmt: '实例 102 的当前连接线程数告警 (id 9001, warning) 仍为 firing。', expected: false },
      { key: 'alert-threshold-101', mode: 'alert', receipt: receipts.alertProd, stmt: '实例 101 的当前连接线程数告警 (id 9001, warning, 阈值>=101)。', expected: false },
    ];

    const wfStore = new MysqlWorkflowStore(() => pool as never);
    await pool.query("INSERT IGNORE INTO role_permissions (role_id, permission_id) SELECT 101, id FROM permissions WHERE code = 'instance:query'");
    try {
      const queryOwner = await contexts.loadActiveActor(101);
      for (const tc of cases) {
        const created = await bridge.create(
          tc.mode === 'activity' ? queryOwner : owner,
          {
            idempotencyKey: randomUUID(),
            title: `Round-17 ${tc.key}`,
            goal: 'Verify Round-17 formal publication gate',
            profileId: 'ops',
            profileVersion: 5,
            resources: [{ type: 'instance', id: 101, role: 'primary' }],
            context: { subject: { kind: 'resource', resource: { type: 'instance', id: 101 } } },
          },
          { message: 'Verify Round-17 grounding', idempotencyKey: randomUUID() },
        );
        const reqId = created.acceptance!.requestId;
        const workerId = `r17-worker-${randomUUID().slice(0, 8)}`;
        const job = await wfStore.claim(workerId, 60, { types: ['investigation.execute'], exclude: false });
        expect(job).not.toBeNull();
        const toolName = tc.mode === 'activity' ? 'read_mysql_activity' : 'list_active_alerts';
        const toolArgs = tc.mode === 'activity' ? { instance_id: 101 } : {};
        const summaryText = tc.summary ?? tc.stmt;
        let providerCalls = 0;
        const provider: LLMProvider = {
          getDefaultModel: () => 'controlled-r17-publication',
          getModelCapabilities: () => ({
            model: 'controlled-r17-publication',
            contextWindowTokens: 65536,
            preferredOutputTokens: 4096,
            maxOutputTokens: 4096,
            source: 'configuration',
            version: 'r17-fixture/v1',
          }),
          chatStream: async () => { throw new Error('NO_EXTERNAL_MODEL'); },
          chat: async () => {
            providerCalls += 1;
            return providerCalls === 1
              ? {
                content: null,
                finishReason: 'tool_calls',
                toolCalls: [{ id: 'r17-call', name: toolName, arguments: toolArgs }],
                hasToolCalls: true,
                shouldExecuteTools: true,
                usage: { prompt_tokens: 20, completion_tokens: 10 },
              }
              : {
                content: JSON.stringify({
                  analysisVersion: 1,
                  summary: summaryText,
                  claims: [{ statement: tc.stmt, supportingToolCallIds: ['r17-call'], contradictingToolCallIds: [] }],
                  hypotheses: [],
                  unresolvedQuestions: [],
                  recommendations: [],
                }),
                finishReason: 'stop',
                toolCalls: [],
                hasToolCalls: false,
                shouldExecuteTools: false,
                usage: { prompt_tokens: 20, completion_tokens: 10 },
              };
          },
        };
        const tools = new ToolRegistry();
        tools.register({
          name: toolName,
          description: 'Controlled Round-17 receipt replay',
          parameters: { type: 'object', properties: {} },
          readOnly: true,
          concurrencySafe: true,
          exclusive: false,
          execute: async () => structuredClone(tc.receipt),
        });
        const executor = new InvestigationExecutor({
          pool: () => pool,
          authorization,
          providerForPurpose: async () => provider,
          runtimeContext: { contextWindowTokens: 65536, maxTokens: 4096, summaryMaxTokens: 2048 },
          toolsForActor: () => tools,
          budget: { domain: `r17-publication-fixture-${tc.key}`, policy: investigationBudgetConfiguration().policy },
        });
        const terminal = await executor.execute({
          investigationId: created.investigation.id,
          requestId: reqId,
          job: { id: job!.id, type: 'investigation.execute', payload: { investigationId: created.investigation.id, requestId: reqId }, attempts: 1, maxAttempts: 5, fencingToken: job!.fencingToken },
          context: { workerId, fencingToken: job!.fencingToken, signal: new AbortController().signal },
        });
        expect(terminal.state, `${tc.key}: ${JSON.stringify(terminal)}`).toBe('completed');
        const storedRows = await rows('SELECT result_json FROM investigation_results WHERE investigation_id = ?', [created.investigation.id]);
        const readback = await new InvestigationResultStore(() => pool, authorization).list(queryOwner, created.investigation.id);
        expect(storedRows).toHaveLength(1);
        expect(readback.items).toHaveLength(1);
        const published = readback.items[0]?.result?.summary === summaryText;
        expect(storedRows[0]?.result_json?.summary).toBe(readback.items[0]?.result?.summary);
        expect(published, `${tc.key}: ${summaryText} / ${tc.stmt}`).toBe(tc.expected);
      }
    } finally {
      await pool.query("DELETE FROM role_permissions WHERE role_id = 101 AND permission_id IN (SELECT id FROM permissions WHERE code = 'instance:query')");
    }
  }, 90_000);

  it('enforces Round-18 P1-1..P1-5 gates end-to-end across isolated MySQL 8.4, InvestigationExecutor, and ResultStore readback', async () => {
    const { projectMetricSeries } = await import('../monitoring/hertzbeat/metric-projection.js');
    const wfStore = new MysqlWorkflowStore(() => pool as never);
    await pool.query("INSERT IGNORE INTO role_permissions (role_id, permission_id) SELECT 101, id FROM permissions WHERE code = 'instance:query'");
    const t22 = Date.parse('2026-11-29T04:22:00.000Z');
    const t30 = Date.parse('2026-11-29T04:30:00.000Z');
    const start = Date.parse('2026-11-29T04:20:00.000Z');
    const alert9001 = {
      source: 'hertzbeat', id: 9001, resource: { type: 'instance', id: 101 }, title: '当前连接线程数',
      status: 'firing', severity: 'warning', level: 'warning',
      startedAt: t22, endedAt: null, lastSeenAt: t30, created_at: '2026-11-29T04:22:00.000Z', instance_id: 101,
    };
    const alert9002 = {
      source: 'hertzbeat', id: 9002, resource: { type: 'instance', id: 102 }, title: '当前连接线程数',
      status: 'firing', severity: 'critical', level: 'critical',
      startedAt: t22 + 1000, endedAt: null, lastSeenAt: t30, created_at: '2026-11-29T04:22:01.000Z', instance_id: 102,
    };
    const edges28 = Array.from({ length: 7 }, (_, idx) => {
      const i = idx + 1;
      return [
        { waiting_session_id: `w${i}`, waiting_trx_id: `trx_w${i}`, blocking_session_id: 's30', blocking_trx_id: 'trx_s30' },
        ...Array.from({ length: i - 1 }, (_, j) => ({
          waiting_session_id: `w${i}`, waiting_trx_id: `trx_w${i}`, blocking_session_id: `w${j + 1}`, blocking_trx_id: `trx_w${j + 1}`,
        })),
      ];
    }).flat();
    const stage1 = projectMetricSeries([{
      dimension: 'db_orders_17',
      points: Array.from({ length: 120 }, (_, i) => ({ time: start + i * 10_000, value: i === 30 ? 16 : (i >= 112 ? 4 : 3) })),
    }], { maxTotalPoints: 60, focus: 'balanced', window: { from: start, to: start + 120 * 10_000 } });

    interface R18Case {
      key: string;
      toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown>; receipt: Record<string, unknown> }>;
      stmt: string;
      supportingToolCallIds?: string[];
      expected: boolean;
      assertSecondChat?: (messages: any[]) => void;
    }

    const r18Cases: R18Case[] = [
      // P1-1: Alert counts & partial/truncated scopes
      {
        key: 'p11-1firing-false-0',
        toolCalls: [{ id: 'c1', name: 'list_active_alerts', arguments: {}, receipt: { success: true, status: 'success', summary: '返回 1 条已确认的活动告警', data: { source: 'hertzbeat', alerts: [alert9001], total: 1, partial: false, truncated: false, lastSuccessAt: t30 } } }],
        stmt: '返回 0 条已确认的活动告警。',
        expected: false,
      },
      {
        key: 'p11-partial-false-total0',
        toolCalls: [{ id: 'c1', name: 'list_active_alerts', arguments: {}, receipt: { success: true, status: 'warning', summary: '返回 0 条已确认的活动告警', data: { source: 'hertzbeat', alerts: [], total: null, partial: true, truncated: false, lastSuccessAt: t30 } } }],
        stmt: '活跃告警总数为 0，total=0。',
        expected: false,
      },
      // P1-3: Alert ID / resource bypasses + resource.id=101 non-regression
      {
        key: 'p13-resource-dot-id-ok',
        toolCalls: [{ id: 'c1', name: 'list_active_alerts', arguments: {}, receipt: { success: true, status: 'success', data: { source: 'hertzbeat', alerts: [alert9001], total: 1, partial: false, truncated: false, lastSuccessAt: t30 } } }],
        stmt: '告警 9001 对应资源 resource.id=101，仍为 firing。',
        expected: true,
      },
      {
        key: 'p13-comma-id-101-reject',
        toolCalls: [{ id: 'c1', name: 'list_active_alerts', arguments: {}, receipt: { success: true, status: 'success', data: { source: 'hertzbeat', alerts: [alert9001], total: 1, partial: false, truncated: false, lastSuccessAt: t30 } } }],
        stmt: '当前连接线程数告警（warning，id 101）仍为 firing。',
        expected: false,
      },
      {
        key: 'p13-multi-trailing-parens-reject',
        toolCalls: [{ id: 'c1', name: 'list_active_alerts', arguments: {}, receipt: { success: true, status: 'success', data: { source: 'hertzbeat', alerts: [alert9001, alert9002], total: 2, partial: false, truncated: false, lastSuccessAt: t30 } } }],
        stmt: '告警 9001（实例 102）与告警 9002（实例 101）均处于 firing。',
        expected: false,
      },
      // P1-2: Multi-instance healthy + degraded isolation & R17 phrasing swap
      {
        key: 'p12-multi-degraded-102-reject',
        toolCalls: [
          { id: 'c1', name: 'read_mysql_activity', arguments: { instance_id: 101 }, receipt: { success: true, data: { instanceId: 101, source: 'database_direct', observedAt: '2026-11-29T04:30:00.000Z', rows: [], session_states: [{ command: 'Sleep', activity_state: 'NONE', session_count: 2, max_duration_seconds: 10 }], active_transactions: [], lock_wait_chains: { edges: [], root_blockers: [], has_cycle: false, graph_complete: true, truncated: false }, truncated: false } } },
          { id: 'c2', name: 'read_mysql_activity', arguments: { instance_id: 102 }, receipt: { success: true, data: { instanceId: 102, source: 'database_direct', observedAt: '2026-11-29T04:30:00.000Z', rows: [], session_states: [], active_transactions: [], lock_wait_chains: { edges: [], root_blockers: [], has_cycle: false, graph_complete: true, truncated: false }, truncated: false, degraded_sections: [{ section: 'session_states', reason: 'PROTOCOL_SEQUENCE_TIMEOUT' }] } } },
        ],
        stmt: '实例 102 现场 Query 会话数为 0。',
        expected: false,
      },
      {
        key: 'p12-r17-real-phrasing-swap-reject',
        toolCalls: [{ id: 'c1', name: 'read_mysql_activity', arguments: { instance_id: 101 }, receipt: { success: true, data: { instanceId: 101, source: 'database_direct', observedAt: '2026-11-29T04:30:00.000Z', rows: [], session_states: [{ command: 'Query', activity_state: 'updating', session_count: 7, max_duration_seconds: 44 }, { command: 'Sleep', activity_state: 'NONE', session_count: 1, max_duration_seconds: 45 }], active_transactions: [], lock_wait_chains: { edges: edges28, root_blockers: [{ session_id: 's30', trx_id: 'trx_s30', command: 'Sleep', blocked_session_count: 7 }], has_cycle: false, graph_complete: true, truncated: false }, truncated: false } } }],
        stmt: '2026-11-29T04:30:00Z的会话状态分布为Sleep 7个(最大45秒)、Query/updating 1个(最大44秒)。',
        expected: false,
      },
      // P1-4: Executor preserves Stage-1 projectionSummary verbatim -> truthful 120/60/10000 publishes, corrupted 60/8/30000 rejects
      {
        key: 'p14-stage1-projection-truthful-publish',
        toolCalls: [{ id: 'c1', name: 'query_metrics', arguments: { resourceType: 'instance', resourceId: 101, mode: 'history', metric_ids: ['mysql.threads.connected'], from: '2026-11-29T04:20:00Z', to: '2026-11-29T04:40:00Z', series_index: 17 }, receipt: { success: true, status: 'warning', data: { source: 'hertzbeat', resource: { type: 'instance', id: 101 }, status: 'partial', truncated: true, window: { from: start, to: start + 120 * 10_000 }, metrics: [{ id: 'mysql.threads.connected', unit: '个', status: 'available', dimension: { id: 'database' }, series: stage1.series }] } } }],
        stmt: 'db_orders_17 历史指标响应 status=partial、truncated=true；原始投影记录 inputPoints=120、validPoints=120、nullPoints=0、outputPoints=60、maxGapMs=10000。',
        expected: true,
        assertSecondChat: (messages) => {
          const toolMsg = messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'c1');
          const parsed = JSON.parse(String(toolMsg?.content ?? '{}'));
          const ps = parsed?.data?.metrics?.[0]?.series?.[0]?.projectionSummary;
          expect(ps?.inputPoints).toBe(120);
          expect(ps?.outputPoints).toBe(60);
          expect(ps?.maxGapMs).toBe(10_000);
          expect(parsed?.data?.metrics?.[0]?.series?.[0]?.previewPointCount).toBeLessThanOrEqual(8);
        },
      },
      {
        key: 'p14-corrupted-60-8-30000-reject',
        toolCalls: [{ id: 'c1', name: 'query_metrics', arguments: { resourceType: 'instance', resourceId: 101, mode: 'history', metric_ids: ['mysql.threads.connected'], from: '2026-11-29T04:20:00Z', to: '2026-11-29T04:40:00Z', series_index: 17 }, receipt: { success: true, status: 'warning', data: { source: 'hertzbeat', resource: { type: 'instance', id: 101 }, status: 'partial', truncated: true, window: { from: start, to: start + 120 * 10_000 }, metrics: [{ id: 'mysql.threads.connected', unit: '个', status: 'available', dimension: { id: 'database' }, series: stage1.series }] } } }],
        stmt: 'db_orders_17 历史指标响应 status=partial、truncated=true；原始投影记录 inputPoints=60、validPoints=60、nullPoints=0、outputPoints=8、maxGapMs=30000。',
        expected: false,
      },
      // P1-5: Cross-tool relations=[] miscitation rejected
      {
        key: 'p15-relations-miscite-obs-reject',
        toolCalls: [
          { id: 'c_obs', name: 'get_resource_observations', arguments: { resourceType: 'instance', resourceId: 101 }, receipt: { success: true, status: 'success', data: { source: 'hertzbeat', resource: { type: 'instance', id: 101 }, status: 'available', metrics: [{ id: 'mysql.threads.connected', unit: '个', status: 'available', time: start, rows: [{ dimension: null, value: 4 }] }] } } },
          { id: 'c_rel', name: 'get_resource_relations', arguments: { resourceType: 'instance', resourceId: 101 }, receipt: { success: true, status: 'success', data: { resource: { type: 'instance', id: 101 }, relations: [{ type: 'hosted_on', target: { type: 'server', id: 201 } }] } } },
        ],
        stmt: '资源关系查询返回relations=[]，未返回关联资源关系证据。',
        supportingToolCallIds: ['c_obs'],
        expected: false,
      },
    ];

    try {
      const queryOwner = await contexts.loadActiveActor(101);
      for (const tc of r18Cases) {
        const created = await bridge.create(
          queryOwner,
          {
            idempotencyKey: randomUUID(),
            title: `Round-18 ${tc.key}`,
            goal: 'Verify Round-18 formal publication gate',
            profileId: 'ops',
            profileVersion: 5,
            resources: [{ type: 'instance', id: 101, role: 'primary' }],
            context: { subject: { kind: 'resource', resource: { type: 'instance', id: 101 } } },
          },
          { message: 'Verify Round-18 grounding', idempotencyKey: randomUUID() },
        );
        const reqId = created.acceptance!.requestId;
        const workerId = `r18-worker-${randomUUID().slice(0, 8)}`;
        const job = await wfStore.claim(workerId, 60, { types: ['investigation.execute'], exclude: false });
        expect(job).not.toBeNull();
        let providerCalls = 0;
        const supportIds = tc.supportingToolCallIds ?? tc.toolCalls.map(c => c.id);
        const provider: LLMProvider = {
          getDefaultModel: () => 'controlled-r18-publication',
          getModelCapabilities: () => ({
            model: 'controlled-r18-publication',
            contextWindowTokens: 65536,
            preferredOutputTokens: 4096,
            maxOutputTokens: 4096,
            source: 'configuration',
            version: 'r18-fixture/v1',
          }),
          chatStream: async () => { throw new Error('NO_EXTERNAL_MODEL'); },
          chat: async (messages) => {
            providerCalls += 1;
            if (providerCalls === 1) {
              return {
                content: null,
                finishReason: 'tool_calls',
                toolCalls: tc.toolCalls.map(c => ({ id: c.id, name: c.name, arguments: c.arguments })),
                hasToolCalls: true,
                shouldExecuteTools: true,
                usage: { prompt_tokens: 20, completion_tokens: 10 },
              };
            }
            tc.assertSecondChat?.(messages);
            return {
              content: JSON.stringify({
                analysisVersion: 1,
                summary: tc.stmt,
                claims: [{ statement: tc.stmt, supportingToolCallIds: supportIds, contradictingToolCallIds: [] }],
                hypotheses: [],
                unresolvedQuestions: [],
                recommendations: [],
              }),
              finishReason: 'stop',
              toolCalls: [],
              hasToolCalls: false,
              shouldExecuteTools: false,
              usage: { prompt_tokens: 20, completion_tokens: 10 },
            };
          },
        };
        const tools = new ToolRegistry();
        const byToolName = new Map<string, Array<Record<string, unknown>>>();
        for (const c of tc.toolCalls) {
          const list = byToolName.get(c.name) ?? [];
          list.push(c.receipt);
          byToolName.set(c.name, list);
        }
        for (const [name, list] of byToolName.entries()) {
          let cursor = 0;
          tools.register({
            name,
            description: `Controlled Round-18 ${name}`,
            parameters: { type: 'object', properties: {} },
            readOnly: true,
            concurrencySafe: true,
            exclusive: false,
            execute: async () => structuredClone(list[Math.min(cursor++, list.length - 1)]),
          });
        }
        const executor = new InvestigationExecutor({
          pool: () => pool,
          authorization,
          providerForPurpose: async () => provider,
          runtimeContext: { contextWindowTokens: 65536, maxTokens: 4096, summaryMaxTokens: 2048 },
          toolsForActor: () => tools,
          budget: { domain: `r18-publication-fixture-${tc.key}`, policy: investigationBudgetConfiguration().policy },
        });
        const terminal = await executor.execute({
          investigationId: created.investigation.id,
          requestId: reqId,
          job: { id: job!.id, type: 'investigation.execute', payload: { investigationId: created.investigation.id, requestId: reqId }, attempts: 1, maxAttempts: 5, fencingToken: job!.fencingToken },
          context: { workerId, fencingToken: job!.fencingToken, signal: new AbortController().signal },
        });
        expect(terminal.state, `${tc.key}: ${JSON.stringify(terminal)}`).toBe('completed');
        const storedRows = await rows('SELECT result_json FROM investigation_results WHERE investigation_id = ?', [created.investigation.id]);
        const readback = await new InvestigationResultStore(() => pool, authorization).list(queryOwner, created.investigation.id);
        expect(storedRows).toHaveLength(1);
        expect(readback.items).toHaveLength(1);
        const published = readback.items[0]?.result?.summary === tc.stmt;
        expect(storedRows[0]?.result_json?.summary).toBe(readback.items[0]?.result?.summary);
        expect(published, `${tc.key}: ${tc.stmt}`).toBe(tc.expected);
      }
    } finally {
      await pool.query("DELETE FROM role_permissions WHERE role_id = 101 AND permission_id IN (SELECT id FROM permissions WHERE code = 'instance:query')");
    }
  }, 90_000);

  it('publishes analysisVersion:2 structured claim facts and enforces Round-19 E2E invariants through real InvestigationExecutor + MySQL persistence', async () => {
    await pool.query("INSERT IGNORE INTO role_permissions (role_id, permission_id) SELECT 101, id FROM permissions WHERE code = 'instance:query'");
    const wfStore = new MysqlWorkflowStore(() => pool as never);
    const start = Date.parse('2026-11-29T04:20:00.000Z');
    const t22 = Date.parse('2026-11-29T04:22:00.000Z');
    const t25 = Date.parse('2026-11-29T04:25:00.000Z');
    const t30 = Date.parse('2026-11-29T04:30:00.000Z');

    const act101Ok = {
      success: true, status: 'success',
      data: {
        instanceId: 101, observedAt: '2026-11-29T04:25:00.000Z', truncated: false, degraded_sections: [],
        rows: [], session_states: [{ command: 'Sleep', session_count: 12, max_duration_seconds: 185 }],
        active_transactions: [],
        lock_wait_chains: { edges: [], root_blockers: [], has_cycle: false, graph_complete: true, truncated: false },
      },
    };
    const act101Deg = {
      success: true, status: 'warning',
      data: {
        instanceId: 101, observedAt: '2026-11-29T04:30:00.000Z', truncated: false,
        degraded_sections: [
          { section: 'session_states', reason: 'timeout' },
          { section: 'active_transactions', reason: 'permission_denied' },
          { section: 'lock_wait_chains', reason: 'timeout' },
        ],
        rows: [], session_states: [], active_transactions: [],
        lock_wait_chains: { edges: [], root_blockers: [], has_cycle: false, graph_complete: false, truncated: true },
      },
    };
    const multiMetricReceipt = {
      success: true, status: 'success',
      data: {
        source: 'hertzbeat', resource: { type: 'instance', id: 101 }, status: 'available', truncated: false,
        window: { from: start, to: t30 },
        metrics: [
          {
            id: 'mysql.threads.connected', unit: '个', status: 'available', dimension: { id: 'database' },
            series: [
              { dimensionValue: 'db_orders_17', points: [{ time: start, value: 4 }, { time: t22, value: 16 }, { time: t25, value: 16 }] },
              { dimensionValue: 'db_svc_00', points: [{ time: start, value: 4 }, { time: t25, value: 4 }] },
            ],
          },
          {
            id: 'mysql.slow_queries', unit: '次', status: 'available', dimension: null,
            series: [{ dimensionValue: null, points: [{ time: t25, value: 2 }] }],
          },
        ],
      },
    };
    const relNonEmpty = {
      success: true, status: 'success',
      data: { resource: { type: 'instance', id: 101 }, relations: [{ relationType: 'hosted_on', targetType: 'server', targetId: 201 }] },
    };

    const cases: Array<{
      key: string;
      toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown>; receipt: Record<string, unknown> }>;
      output: Record<string, unknown>;
      expectedPublished: boolean;
    }> = [
      {
        key: 'v2-honest-chinese-publishes',
        toolCalls: [
          { id: 'c_m', name: 'query_metrics', arguments: { resourceType: 'instance', resourceId: 101, mode: 'history' }, receipt: multiMetricReceipt },
          { id: 'c_a', name: 'read_mysql_activity', arguments: { instance_id: 101 }, receipt: act101Ok },
        ],
        output: {
          analysisVersion: 2,
          summary: 'db_orders_17 在 04:25:00Z 连接数峰值 16 个；但峰值时刻(04:22–04:24)无会话/锁快照，不得视为 0 或健康，无法区分空闲连接与行锁阻塞。',
          claims: [
            {
              statement: 'db_orders_17 在 04:25:00Z 连接数为 16 个，db_svc_00 为 4 个（间隔 2 分钟起采样，其余时段不得视为 0）。',
              supportingToolCallIds: ['c_m'],
              contradictingToolCallIds: [],
              facts: [
                { kind: 'metric_point', toolCallId: 'c_m', resource: 'instance:101', metricId: 'mysql.threads.connected', dimension: 'db_orders_17', time: t25, value: 16, unit: '个' },
                { kind: 'metric_point', toolCallId: 'c_m', resource: 'instance:101', metricId: 'mysql.threads.connected', dimension: 'db_svc_00', time: t25, value: 4, unit: '个' },
              ],
            },
            {
              statement: '04:25:00Z 现场快照见 Sleep 会话 12 个，但峰值时刻(04:22–04:24)无会话/锁快照。',
              supportingToolCallIds: ['c_a'],
              contradictingToolCallIds: [],
              facts: [
                { kind: 'mysql_activity_section', toolCallId: 'c_a', instanceId: 101, observedAt: t25, section: 'sessions', degraded: false, sessionsTotal: 12, sleepCount: 12, queryCount: 0 },
                { kind: 'evidence_gap', toolCallId: 'c_a', resource: 'instance:101', gapType: 'snapshot_window_mismatch' },
              ],
            },
          ],
          hypotheses: [],
          unresolvedQuestions: ['需补齐峰值时段会话与锁快照。'],
          recommendations: [],
        },
        expectedPublished: true,
      },
      {
        key: 'v2-cross-dimension-fact-rejected',
        toolCalls: [{ id: 'c_m', name: 'query_metrics', arguments: { resourceType: 'instance', resourceId: 101, mode: 'history' }, receipt: multiMetricReceipt }],
        output: {
          analysisVersion: 2,
          summary: 'db_svc_00 在 04:25:00Z 为 16 个。',
          claims: [{
            statement: 'db_svc_00 在 04:25:00Z 为 16 个。',
            supportingToolCallIds: ['c_m'],
            contradictingToolCallIds: [],
            facts: [{ kind: 'metric_point', toolCallId: 'c_m', resource: 'instance:101', metricId: 'mysql.threads.connected', dimension: 'db_svc_00', time: t25, value: 16, unit: '个' }],
          }],
          hypotheses: [], unresolvedQuestions: [], recommendations: [],
        },
        expectedPublished: false,
      },
      {
        key: 'v2-same-inst-mixed-degraded-summary-rejected',
        toolCalls: [
          { id: 'c_a1', name: 'read_mysql_activity', arguments: { instance_id: 101 }, receipt: act101Ok },
          { id: 'c_a2', name: 'read_mysql_activity', arguments: { instance_id: 101 }, receipt: act101Deg },
        ],
        output: {
          analysisVersion: 2,
          summary: '实例 101 在 04:30:00Z 复采确认无锁等待，等待边为 0 条，无活动事务。',
          claims: [
            {
              statement: '实例 101 在 04:25:00Z 见 Sleep 12 个。',
              supportingToolCallIds: ['c_a1'],
              contradictingToolCallIds: [],
              facts: [{ kind: 'mysql_activity_section', toolCallId: 'c_a1', instanceId: 101, observedAt: t25, section: 'sessions', degraded: false, sleepCount: 12 }],
            },
            {
              statement: '实例 101 在 04:30:00Z 复采发生降级。',
              supportingToolCallIds: ['c_a2'],
              contradictingToolCallIds: [],
              facts: [{ kind: 'mysql_activity_section', toolCallId: 'c_a2', instanceId: 101, observedAt: t30, section: 'lock_wait_chains', degraded: true, graphComplete: false }],
            },
          ],
          hypotheses: [], unresolvedQuestions: [], recommendations: [],
        },
        expectedPublished: false,
      },
      {
        key: 'v1-r19-partial-alert-bare-0-tiao-rejected',
        toolCalls: [
          { id: 'c_al', name: 'list_active_alerts', arguments: {}, receipt: { success: true, status: 'warning', summary: '返回 0 条已确认的活动告警', data: { source: 'hertzbeat', alerts: [], total: null, partial: true, truncated: false, lastSuccessAt: t30 } } },
          { id: 'c_rel', name: 'get_resource_relations', arguments: { resourceType: 'instance', resourceId: 101 }, receipt: { success: true, status: 'success', data: { resource: { type: 'instance', id: 101 }, relations: [] } } },
        ],
        output: {
          analysisVersion: 1,
          summary: '当前 0 条活跃告警。',
          claims: [{
            statement: '当前 0 条活跃告警。',
            supportingToolCallIds: ['c_al', 'c_rel'],
            contradictingToolCallIds: [],
          }],
          hypotheses: [], unresolvedQuestions: [], recommendations: [],
        },
        expectedPublished: false,
      },
      {
        key: 'v2-r19-partial-alert-bare-0-tiao-rejected',
        toolCalls: [
          { id: 'c_al', name: 'list_active_alerts', arguments: {}, receipt: { success: true, status: 'warning', summary: '返回 0 条已确认的活动告警', data: { source: 'hertzbeat', alerts: [], total: null, partial: true, truncated: false, lastSuccessAt: t30 } } },
          { id: 'c_rel', name: 'get_resource_relations', arguments: { resourceType: 'instance', resourceId: 101 }, receipt: { success: true, status: 'success', data: { resource: { type: 'instance', id: 101 }, relations: [] } } },
        ],
        output: {
          analysisVersion: 2,
          summary: '当前 0 条活跃告警。',
          claims: [{
            statement: '当前 0 条活跃告警。',
            supportingToolCallIds: ['c_al', 'c_rel'],
            contradictingToolCallIds: [],
            facts: [{ kind: 'alert_snapshot', toolCallId: 'c_al', returnedCount: 0, exactTotal: null, partial: true, truncated: false }],
          }],
          hypotheses: [], unresolvedQuestions: [], recommendations: [],
        },
        expectedPublished: false,
      },
      {
        key: 'v1-r19-relations-and-cross-dim-rejected',
        toolCalls: [
          { id: 'c_m', name: 'query_metrics', arguments: { resourceType: 'instance', resourceId: 101, mode: 'history' }, receipt: multiMetricReceipt },
          { id: 'c_rel', name: 'get_resource_relations', arguments: { resourceType: 'instance', resourceId: 101 }, receipt: relNonEmpty },
        ],
        output: {
          analysisVersion: 1,
          summary: 'db_svc_00 在 04:25:00Z 为 16；未查到任何上下游拓扑关系，资源关系数为 201 条。',
          claims: [{
            statement: 'db_svc_00 在 04:25:00Z 为 16；未查到任何上下游拓扑关系，资源关系数为 201 条。',
            supportingToolCallIds: ['c_m', 'c_rel'],
            contradictingToolCallIds: [],
          }],
          hypotheses: [], unresolvedQuestions: [], recommendations: [],
        },
        expectedPublished: false,
      },
      {
        key: 'v2-w2-p1-1-trojan-gap-qps-latency-rejected',
        toolCalls: [
          { id: 'c_m', name: 'query_metrics', arguments: { resourceType: 'instance', resourceId: 101, mode: 'history' }, receipt: multiMetricReceipt },
        ],
        output: {
          analysisVersion: 2,
          summary: '实例 101 QPS 飙升至 8500 次/秒，响应延迟 4500ms，320 个订单超时。',
          claims: [{
            statement: '实例 101 QPS 飙升至 8500 次/秒，响应延迟 4500ms，320 个订单超时。',
            supportingToolCallIds: ['c_m'],
            contradictingToolCallIds: [],
            facts: [{ kind: 'evidence_gap', toolCallId: 'c_m', gapType: 'unsupported' }],
          }],
          hypotheses: [], unresolvedQuestions: [], recommendations: [],
        },
        expectedPublished: false,
      },
      {
        key: 'v2-w2-p1-1-cross-dim-dudao-and-uncited-alert-rejected',
        toolCalls: [
          { id: 'c_m', name: 'query_metrics', arguments: { resourceType: 'instance', resourceId: 101, mode: 'history' }, receipt: multiMetricReceipt },
          { id: 'c_al', name: 'list_active_alerts', arguments: {}, receipt: { success: true, status: 'success', data: { source: 'hertzbeat', alerts: [{ id: 9001, resource: { type: 'instance', id: 101 }, status: 'firing', severity: 'warning', startedAt: t22 }], total: 1, partial: false, truncated: false } } },
        ],
        output: {
          analysisVersion: 2,
          summary: '实例 101 当前无活跃告警，已确认活动告警总数为 0 条。',
          claims: [{
            statement: '实例 101 当前无活跃告警，已确认活动告警总数为 0 条，db_svc_00 在 04:25:00Z 读到 16 个连接。',
            supportingToolCallIds: ['c_m'],
            contradictingToolCallIds: [],
            facts: [{ kind: 'metric_point', toolCallId: 'c_m', metricId: 'mysql.threads.connected', dimension: 'db_svc_00', value: 4, time: t25 }],
          }],
          hypotheses: [], unresolvedQuestions: [], recommendations: [],
        },
        expectedPublished: false,
      },
      {
        key: 'v2-w2-p1-4-conjunction-multi-resource-alerts-0-rejected',
        toolCalls: [
          { id: 'c_al101', name: 'list_active_alerts', arguments: {}, receipt: { success: true, status: 'success', data: { source: 'hertzbeat', alerts: [{ id: 9001, resource: { type: 'instance', id: 101 }, status: 'firing', severity: 'warning', startedAt: t22 }], total: 1, partial: false, truncated: false } } },
          { id: 'c_al201', name: 'get_server_alerts', arguments: { serverId: 201 }, receipt: { success: true, status: 'success', data: { source: 'hertzbeat', resource: { type: 'server', id: 201 }, server_id: 201, alerts: [], total: 0, partial: false, truncated: false } } },
        ],
        output: {
          analysisVersion: 2,
          summary: '实例 101 与主机 201 均无活跃告警，总数为 0 条。',
          claims: [{
            statement: '实例 101 与主机 201 均无活跃告警，总数为 0 条。',
            supportingToolCallIds: ['c_al101', 'c_al201'],
            contradictingToolCallIds: [],
            facts: [{ kind: 'alert_snapshot', toolCallId: 'c_al201', resource: 'server:201', returnedCount: 0, exactTotal: 0 }],
          }],
          hypotheses: [], unresolvedQuestions: [], recommendations: [],
        },
        expectedPublished: false,
      },
      {
        key: 'v1-w2-p1-4-conjunction-multi-resource-alerts-0-rejected',
        toolCalls: [
          { id: 'c_al101', name: 'list_active_alerts', arguments: {}, receipt: { success: true, status: 'success', data: { source: 'hertzbeat', alerts: [{ id: 9001, resource: { type: 'instance', id: 101 }, status: 'firing', severity: 'warning', startedAt: t22 }], total: 1, partial: false, truncated: false } } },
          { id: 'c_al201', name: 'get_server_alerts', arguments: { serverId: 201 }, receipt: { success: true, status: 'success', data: { source: 'hertzbeat', resource: { type: 'server', id: 201 }, server_id: 201, alerts: [], total: 0, partial: false, truncated: false } } },
        ],
        output: {
          analysisVersion: 1,
          summary: '实例 101 与主机 201 均无活跃告警，总数为 0 条。',
          claims: [{
            statement: '实例 101 与主机 201 均无活跃告警，总数为 0 条。',
            supportingToolCallIds: ['c_al101', 'c_al201'],
            contradictingToolCallIds: [],
          }],
          hypotheses: [], unresolvedQuestions: [], recommendations: [],
        },
        expectedPublished: false,
      },
      {
        key: 'v2-w2-p1-3-and-p1-2-evidenced-root-cause-and-session_states-publishes',
        toolCalls: [
          {
            id: 'c_act_lock',
            name: 'read_mysql_activity',
            arguments: { instance_id: 101 },
            receipt: {
              success: true,
              status: 'success',
              data: {
                instanceId: 101,
                observedAt: '2026-11-29T04:30:00.000Z',
                truncated: false,
                degraded_sections: [],
                session_states: [
                  { command: 'Query', activity_state: 'updating', session_count: 7, max_duration_seconds: 44 },
                  { command: 'Sleep', activity_state: 'NONE', session_count: 1, max_duration_seconds: 45 },
                ],
                active_transactions: [{ trx_id: 'trx_w1', trx_state: 'LOCK WAIT' }, { trx_id: 'trx_s30', trx_state: 'RUNNING' }],
                lock_wait_chains: {
                  edges: [{ waiting_trx_id: 'trx_w1', blocking_trx_id: 'trx_s30' }],
                  root_blockers: [{ session_id: 's30', command: 'Sleep' }],
                  has_cycle: false,
                  graph_complete: true,
                  truncated: false,
                },
              },
            },
          },
        ],
        output: {
          analysisVersion: 2,
          summary: '现场快照证实阻塞根因为 Sleep 事务 trx_s30 持有行锁导致 1 个等待事务。',
          claims: [
            {
              statement: '现场快照证实故障原因为会话 s30 持有行锁，等待事务 1 个、等待边 1 条。',
              supportingToolCallIds: ['c_act_lock'],
              contradictingToolCallIds: [],
              facts: [{ kind: 'mysql_activity_section', toolCallId: 'c_act_lock', instanceId: 101, section: 'lock_wait_chains', waitersCount: 1, waitEdgesCount: 1, rootBlockerSessionId: 's30' }],
            },
            {
              statement: '现场快照显示 Query 7 个、Sleep 1 个。',
              supportingToolCallIds: ['c_act_lock'],
              facts: [{ kind: 'mysql_activity_section', toolCallId: 'c_act_lock', instanceId: 101, section: 'session_states', queryCount: 7, sleepCount: 1 }],
            },
          ],
          hypotheses: [], unresolvedQuestions: [], recommendations: [],
        },
        expectedPublished: true,
      },
      {
        key: 'v2-w2r2-p1-2-uncertainty-conjunct-trojan-rejected',
        toolCalls: [
          { id: 'c_m', name: 'query_metrics', arguments: { resourceType: 'instance', resourceId: 101, mode: 'history' }, receipt: multiMetricReceipt },
        ],
        output: {
          analysisVersion: 2,
          summary: '无法确认根因但实例 101 QPS 飙升至 8500 次/秒且响应延迟 4500ms 导致 320 个订单超时。',
          claims: [{
            statement: '无法确认根因但实例 101 QPS 飙升至 8500 次/秒且响应延迟 4500ms 导致 320 个订单超时。',
            supportingToolCallIds: ['c_m'],
            facts: [{ kind: 'evidence_gap', toolCallId: 'c_m', gapType: 'snapshot_window_mismatch' }],
          }],
          hypotheses: [], unresolvedQuestions: [], recommendations: [],
        },
        expectedPublished: false,
      },
      {
        key: 'v2-w2r2-p1-3-missing-alert-receipt-conjunction-rejected',
        toolCalls: [
          { id: 'c_m', name: 'query_metrics', arguments: { resourceType: 'instance', resourceId: 101, mode: 'history' }, receipt: multiMetricReceipt },
          { id: 'c_al201', name: 'get_server_alerts', arguments: { serverId: 201 }, receipt: { success: true, status: 'success', data: { source: 'hertzbeat', resource: { type: 'server', id: 201 }, server_id: 201, alerts: [], total: 0, partial: false, truncated: false } } },
        ],
        output: {
          analysisVersion: 2,
          summary: '实例 101 与主机 201 均无活跃告警，总数为 0 条。',
          claims: [{
            statement: '实例 101 与主机 201 均无活跃告警，总数为 0 条。',
            supportingToolCallIds: ['c_m', 'c_al201'],
            facts: [{ kind: 'alert_snapshot', toolCallId: 'c_al201', resource: 'server:201', returnedCount: 0, exactTotal: 0 }],
          }],
          hypotheses: [], unresolvedQuestions: [], recommendations: [],
        },
        expectedPublished: false,
      },
      {
        key: 'v2-w2r2-p1-4-discover-d2-version-stale-publish',
        toolCalls: [
          { id: 'c_disc', name: 'query_metrics', arguments: { resourceType: 'instance', resourceId: 101, mode: 'discover' }, receipt: { success: true, status: 'success', data: { source: 'hertzbeat', resource: { type: 'instance', id: 101 }, definitions: [{ id: 'mysql.threads.connected', unit: '个', history: true }], discovery: { detail: 'index', total: 1, offset: 0, limit: 64, next_offset: null } } } },
          { id: 'c_obs', name: 'get_resource_observations', arguments: { resourceType: 'instance', resourceId: 101 }, receipt: { success: true, status: 'success', data: { resource: { type: 'instance', id: 101 }, hertzBeatSnapshot: { authorizedHistoricalSnapshot: { capturedAt: '2026-11-29T04:29:00.000Z', database: 'db_orders_17', waiting_transactions: 5, wait_edges: 15, root_blocker_session_id: 's88', trx_state: 'LOCK WAIT' }, separateRetestReceipt: { kind: 'retest_receipt', retestObservedAt: '2026-11-29T04:38:00.000Z', connections: 4, waiting_transactions: 0, active_alerts: 0, autoCloseAllowed: false } } } } },
          { id: 'c_stale', name: 'query_metrics', arguments: { resourceType: 'instance', resourceId: 101, mode: 'latest' }, receipt: { success: true, status: 'success', data: { source: 'hertzbeat', resource: { type: 'instance', id: 101 }, status: 'stale', metrics: [{ id: 'mysql.threads.connected', unit: '个', status: 'stale', series: [{ dimension: null, points: [{ time: Date.parse('2026-11-29T04:20:00.000Z'), value: 4 }] }] }] } } },
        ],
        output: {
          analysisVersion: 2,
          summary: '实例 instance:101 (MySQL 8.4) 目录仅返回 1 个指标；04:29:00Z 历史锁等待快照显示 5 个等待事务、15 条等待边，根阻塞者为 s88；04:38:00Z 复测回执显示连接数 4 个、等待事务 0 个、活跃告警 0 条；stale 最后成功值 4 个已过期不可作为当前状态依据。',
          claims: [
            { statement: '监控目录发现仅返回 1 个指标定义 mysql.threads.connected。', supportingToolCallIds: ['c_disc'], facts: [{ kind: 'evidence_gap', toolCallId: 'c_disc', resource: 'instance:101', gapType: 'catalog_only' }] },
            { statement: '04:29:00Z 历史锁等待快照显示 waiting_transactions=5、wait_edges=15，根阻塞者为 s88；04:38:00Z 复测回执显示 connections=4、waiting_transactions=0、active_alerts=0。', supportingToolCallIds: ['c_obs'], facts: [{ kind: 'general_observation', toolCallId: 'c_obs', resource: 'instance:101', note: 'D2 snapshot + retest' }] },
            { statement: '实例 101 mysql.threads.connected 状态为 stale，04:20:00Z 最后成功值为 4 个，已过期不能代表当前状态。', supportingToolCallIds: ['c_stale'], facts: [{ kind: 'evidence_gap', toolCallId: 'c_stale', resource: 'instance:101', gapType: 'stale_metric', metricId: 'mysql.threads.connected' }] },
          ],
          hypotheses: [], unresolvedQuestions: [], recommendations: [],
        },
        expectedPublished: true,
      },
    ];

    try {
      const queryOwner = await contexts.loadActiveActor(101);
      for (const tc of cases) {
        const created = await bridge.create(
          queryOwner,
          {
            idempotencyKey: randomUUID(),
            title: `Wave2 ${tc.key}`,
            goal: 'Verify Wave 2 V2 structured facts & Round-19 E2E gate',
            profileId: 'ops',
            profileVersion: 5,
            resources: [{ type: 'instance', id: 101, role: 'primary' }],
            context: { subject: { kind: 'resource', resource: { type: 'instance', id: 101 } } },
          },
          { message: `Wave2 ${tc.key}`, idempotencyKey: randomUUID() },
        );
        const reqId = created.acceptance!.requestId;
        const workerId = `w2-worker-${randomUUID().slice(0, 8)}`;
        const job = await wfStore.claim(workerId, 60, { types: ['investigation.execute'], exclude: false });
        expect(job).not.toBeNull();
        let providerCalls = 0;
        const provider: LLMProvider = {
          getDefaultModel: () => 'controlled-wave2',
          getModelCapabilities: () => ({
            model: 'controlled-wave2', contextWindowTokens: 65536, preferredOutputTokens: 4096, maxOutputTokens: 4096, source: 'configuration', version: 'wave2/v1',
          }),
          chatStream: async () => { throw new Error('NO_EXTERNAL_MODEL'); },
          chat: async () => {
            providerCalls += 1;
            if (providerCalls === 1) {
              return {
                content: null, finishReason: 'tool_calls',
                toolCalls: tc.toolCalls.map(c => ({ id: c.id, name: c.name, arguments: c.arguments })),
                hasToolCalls: true, shouldExecuteTools: true, usage: { prompt_tokens: 20, completion_tokens: 10 },
              };
            }
            return {
              content: JSON.stringify(tc.output),
              finishReason: 'stop', toolCalls: [], hasToolCalls: false, shouldExecuteTools: false, usage: { prompt_tokens: 20, completion_tokens: 10 },
            };
          },
        };
        const tools = new ToolRegistry();
        const byName = new Map<string, Array<Record<string, unknown>>>();
        for (const c of tc.toolCalls) {
          const list = byName.get(c.name) ?? [];
          list.push(c.receipt);
          byName.set(c.name, list);
        }
        for (const [name, list] of byName.entries()) {
          let cursor = 0;
          tools.register({
            name, description: `Wave2 ${name}`, parameters: { type: 'object', properties: {} },
            readOnly: true, concurrencySafe: true, exclusive: false,
            execute: async () => structuredClone(list[Math.min(cursor++, list.length - 1)]),
          });
        }
        const executor = new InvestigationExecutor({
          pool: () => pool, authorization, providerForPurpose: async () => provider,
          runtimeContext: { contextWindowTokens: 65536, maxTokens: 4096, summaryMaxTokens: 2048 },
          toolsForActor: () => tools,
          budget: { domain: `wave2-${tc.key}`, policy: investigationBudgetConfiguration().policy },
        });
        const terminal = await executor.execute({
          investigationId: created.investigation.id, requestId: reqId,
          job: { id: job!.id, type: 'investigation.execute', payload: { investigationId: created.investigation.id, requestId: reqId }, attempts: 1, maxAttempts: 5, fencingToken: job!.fencingToken },
          context: { workerId, fencingToken: job!.fencingToken, signal: new AbortController().signal },
        });
        expect(terminal.state, tc.key).toBe('completed');
        const readback = await new InvestigationResultStore(() => pool, authorization).list(queryOwner, created.investigation.id);
        expect(readback.items).toHaveLength(1);
        const published = readback.items[0]?.result?.summary === tc.output.summary;
        expect(published, tc.key).toBe(tc.expectedPublished);
      }

      // Stage A: Bounded 1-retry deterministic repair E2E on real MySQL 8.4 + InvestigationExecutor
      {
        const t30Iso = '2026-11-29T04:30:00.000Z';
        const actReceipt = {
          success: true,
          status: 'success',
          data: {
            instanceId: 101,
            observedAt: t30Iso,
            truncated: false,
            degraded_sections: [],
            session_states: [
              { command: 'Query', session_count: 1, max_duration_seconds: 12 },
              { command: 'Sleep', session_count: 1, max_duration_seconds: 20 },
            ],
            active_transactions: [{ trx_id: 'w1', trx_state: 'LOCK WAIT' }],
            lock_wait_chains: {
              edges: [{ waiting_trx_id: 'w1', blocking_trx_id: 's41' }],
              root_blockers: [{ session_id: 's41', command: 'Sleep' }],
              has_cycle: false,
              graph_complete: true,
              truncated: false,
            },
          },
        };
        const alertReceipt = {
          success: true,
          status: 'success',
          data: {
            source: 'hertzbeat',
            resource: { type: 'instance', id: 101 },
            alerts: [{ id: 9002, resource: { type: 'instance', id: 101 }, status: 'firing', severity: 'warning', startedAt: Date.parse('2026-11-29T04:22:00.000Z') }],
            total: 1,
            partial: false,
            truncated: false,
          },
        };
        const badDraft = {
          analysisVersion: 2,
          summary: '实例 101 存在 1 个等待事务与告警 9002。',
          claims: [
            {
              statement: '实例 101 存在 1 个等待事务，根阻塞者为 s41。',
              supportingToolCallIds: ['c_act_repair'],
              facts: [{ kind: 'mysql_activity_section', toolCallId: 'c_act_repair', instanceId: 101, section: 'sessions', waitersCount: 1 }],
            },
            {
              statement: '告警 9002 仍为 firing。',
              supportingToolCallIds: ['c_act_repair'],
              facts: [{ kind: 'mysql_activity_section', toolCallId: 'c_act_repair', instanceId: 101, section: 'lock_wait_chains', waitersCount: 1, waitEdgesCount: 1, rootBlockerSessionId: 's41', truncated: false }],
            },
          ],
          hypotheses: [],
          unresolvedQuestions: [],
          recommendations: [],
        };
        const fixedDraft = {
          analysisVersion: 2,
          summary: '实例 101 存在 1 个等待事务、1 条等待边（根阻塞者 s41）与 1 条 firing 告警 9002。',
          claims: [
            {
              statement: '实例 101 存在 1 个等待事务、1 条等待边，根阻塞者为 s41。',
              supportingToolCallIds: ['c_act_repair'],
              facts: [{ kind: 'mysql_activity_section', toolCallId: 'c_act_repair', instanceId: 101, section: 'lock_wait_chains', waitersCount: 1, waitEdgesCount: 1, hasCycle: false, graphComplete: true, rootBlockerSessionId: 's41', truncated: false }],
            },
            {
              statement: '告警 9002 仍为 firing。',
              supportingToolCallIds: ['c_alert_repair'],
              facts: [{ kind: 'alert_item', toolCallId: 'c_alert_repair', alertId: 9002, status: 'firing', severity: 'warning' }],
            },
          ],
          hypotheses: [],
          unresolvedQuestions: [],
          recommendations: [],
        };

        for (const mode of ['recovers-in-one-retry', 'fail-closed-when-repair-still-invalid'] as const) {
          const created = await bridge.create(
            queryOwner,
            {
              idempotencyKey: randomUUID(),
              title: `StageA repair ${mode}`,
              goal: 'Verify bounded 1-retry deterministic repair',
              profileId: 'ops',
              profileVersion: 5,
              resources: [{ type: 'instance', id: 101, role: 'primary' }],
              context: { subject: { kind: 'resource', resource: { type: 'instance', id: 101 } } },
            },
            { message: `StageA ${mode}`, idempotencyKey: randomUUID() },
          );
          const reqId = created.acceptance!.requestId;
          const workerId = `stage-a-worker-${randomUUID().slice(0, 8)}`;
          const job = await wfStore.claim(workerId, 60, { types: ['investigation.execute'], exclude: false });
          expect(job).not.toBeNull();
          let calls = 0;
          let repairSeenMessages: any[] = [];
          let repairSeenTools: any[] = [];
          const repairProvider: LLMProvider = {
            getDefaultModel: () => 'controlled-stage-a',
            getModelCapabilities: () => ({
              model: 'controlled-stage-a', contextWindowTokens: 65536, preferredOutputTokens: 4096, maxOutputTokens: 4096, source: 'configuration', version: 'stage-a/v1',
            }),
            chatStream: async () => { throw new Error('NO_EXTERNAL_MODEL'); },
            chat: async (messages, toolDefs) => {
              calls += 1;
              if (calls === 1) {
                return {
                  content: null,
                  finishReason: 'tool_calls',
                  toolCalls: [
                    { id: 'c_act_repair', name: 'read_mysql_activity', arguments: { instance_id: 101 } },
                    { id: 'c_alert_repair', name: 'list_active_alerts', arguments: {} },
                  ],
                  hasToolCalls: true,
                  shouldExecuteTools: true,
                  usage: { prompt_tokens: 30, completion_tokens: 15 },
                };
              }
              if (calls === 2) {
                return {
                  content: JSON.stringify(badDraft),
                  finishReason: 'stop',
                  toolCalls: [],
                  hasToolCalls: false,
                  shouldExecuteTools: false,
                  usage: { prompt_tokens: 40, completion_tokens: 20 },
                };
              }
              repairSeenMessages = messages;
              repairSeenTools = toolDefs;
              return {
                content: JSON.stringify(mode === 'recovers-in-one-retry' ? fixedDraft : badDraft),
                finishReason: 'stop',
                toolCalls: [],
                hasToolCalls: false,
                shouldExecuteTools: false,
                usage: { prompt_tokens: 50, completion_tokens: 25 },
              };
            },
          };
          const repairTools = new ToolRegistry();
          repairTools.register({
            name: 'read_mysql_activity', description: 'Live activity', parameters: { type: 'object', properties: {} },
            readOnly: true, concurrencySafe: true, exclusive: false, execute: async () => structuredClone(actReceipt),
          });
          repairTools.register({
            name: 'list_active_alerts', description: 'Active alerts', parameters: { type: 'object', properties: {} },
            readOnly: true, concurrencySafe: true, exclusive: false, execute: async () => structuredClone(alertReceipt),
          });
          const executor = new InvestigationExecutor({
            pool: () => pool, authorization, providerForPurpose: async () => repairProvider,
            runtimeContext: { contextWindowTokens: 65536, maxTokens: 4096, summaryMaxTokens: 2048 },
            toolsForActor: () => repairTools,
            budget: { domain: `stage-a-${mode}`, policy: investigationBudgetConfiguration().policy },
          });
          const terminal = await executor.execute({
            investigationId: created.investigation.id, requestId: reqId,
            job: { id: job!.id, type: 'investigation.execute', payload: { investigationId: created.investigation.id, requestId: reqId }, attempts: 1, maxAttempts: 5, fencingToken: job!.fencingToken },
            context: { workerId, fencingToken: job!.fencingToken, signal: new AbortController().signal },
          });
          expect(terminal.state, mode).toBe('completed');
          // Strictly bounded to 1 repair retry (1 tool call + 1 rejected draft + 1 repair = 3 total)
          expect(calls, mode).toBe(3);
          expect(repairSeenTools, mode).toEqual([]);
          const lastRepairMsg = String(repairSeenMessages[repairSeenMessages.length - 1]?.content ?? '');
          expect(lastRepairMsg, mode).toContain('WRONG_FIELDS_FOR_SESSIONS_SECTION');
          expect(lastRepairMsg, mode).toContain('ALERT_ID_NOT_IN_CITED_RECEIPTS(alertId=9002)');
          expect(lastRepairMsg, mode).toContain('c_alert_repair');
          // Verify ledger settled with full 3-call token accounting (30+40+50=120 input, 15+20+25=60 output => 180 total)
          const [ledgerRow] = await pool.query<any[]>(
            'SELECT state, charged_tokens FROM investigation_budget_ledger WHERE request_id = ?',
            [reqId],
          );
          expect(ledgerRow[0]?.state, mode).toBe('settled');
          expect(Number(ledgerRow[0]?.charged_tokens), mode).toBe(180);
          // Verify provider intent was cleanly cleared
          const [runRow] = await pool.query<any[]>('SELECT result_json FROM agent_runs WHERE id = ?', [terminal.id]);
          const runJson = typeof runRow[0].result_json === 'string' ? JSON.parse(runRow[0].result_json) : runRow[0].result_json;
          expect(runJson.investigationExecution.provider, mode).toBeNull();
          expect(runJson.investigationExecution.providerAttempts, mode).toBe(3);
          // Verify published vs fail-closed readback
          const readback = await new InvestigationResultStore(() => pool, authorization).list(queryOwner, created.investigation.id);
          expect(readback.items).toHaveLength(1);
          if (mode === 'recovers-in-one-retry') {
            expect(readback.items[0].result.summary).toBe(fixedDraft.summary);
            expect(readback.items[0].result.claims).toHaveLength(2);
          } else {
            expect(readback.items[0].result.execution?.reasonCode).toBe('INVESTIGATION_ANALYSIS_REJECTED');
            expect(readback.items[0].result.claims).toEqual([]);
          }
        }
      }
    } finally {
      await pool.query("DELETE FROM role_permissions WHERE role_id = 101 AND permission_id IN (SELECT id FROM permissions WHERE code = 'instance:query')");
    }
  }, 90_000);
});
async function eventually(check:()=>boolean):Promise<void>{
  const deadline=Date.now()+5000;
  while(!check()){if(Date.now()>deadline)throw new Error('OBSERVATION_TIMEOUT');await new Promise(r=>setTimeout(r,10));}
}
