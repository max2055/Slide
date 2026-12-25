import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentRunService } from '../adapter/agent-run-service.js';
import { createVerifyToken } from '../auth-middleware.js';
import { signAccessToken } from '../auth/actor-context.js';
import { MysqlRelationSession, newRelationId, relationHash, type StoredRelation } from '../operations/relations/store.js';
import { startFeedbackFixture } from './feedback-test-fixture.js';
import { registerInvestigationRoutes } from './routes.js';

const port = Number(process.env.MAX242_TEST_MYSQL_PORT);

describe.skipIf(!port)('MAX242 original workflow HTTP/JWT/SQL', () => {
  let f: Awaited<ReturnType<typeof startFeedbackFixture>>;
  beforeAll(async () => {
    f = await startFeedbackFixture(port);
    await registerInvestigationRoutes(f.app, createVerifyToken(f.secret, f.contexts), f.bridge);
  }, 120000);
  afterAll(async () => { await f?.close(); });

  const post = (id: string, path: string, body: unknown, key: string = randomUUID(), auth = f.tokens.owner) =>
    f.app.inject({ method: 'POST', url: `/api/investigations/${id}/${path}`, headers: { authorization: `Bearer ${auth}`, 'idempotency-key': key, 'content-type': 'application/json' }, payload: JSON.stringify(body) });
  const get = (url: string, auth = f.tokens.owner) =>
    f.app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${auth}` } });
  const insertRetestReceipt = (invId: string, receipt: unknown, version = 99) =>
    f.rows("INSERT INTO investigation_workflow_receipts(id,investigation_id,actor_id,kind,idempotency_key,command_hash,accepted_version,payload) VALUES(?,?,101,'retest',?,?,?,?)", [randomUUID(), invId, Buffer.from(randomUUID()), 'a'.repeat(64), version, JSON.stringify(receipt)]);

  async function related() {
    const s = await f.seed();
    await f.rows("INSERT IGNORE INTO database_instances(id,name,host,port,username,password_encrypted) VALUES(103,'Related service','controlled.invalid',3306,'fixture','unused')");
    await f.rows("INSERT IGNORE INTO instance_permissions(user_id,instance_id,access_level) VALUES(101,103,'read-only')");
    const relation: StoredRelation = {
      schemaVersion: 1, id: '', relationId: newRelationId(), version: 1, contentHash: '',
      source: { type: 'instance', id: 101 }, target: { type: 'instance', id: 103 }, relationType: 'depends_on', state: 'suggested',
      evidence: [], origin: 'manual', author: { kind: 'user', id: 101 }, confirmedBy: null, confirmedAt: null, withdrawalReason: null,
      legacyProvenance: null, observedAt: new Date().toISOString(), validFrom: new Date(Date.now() - 1000).toISOString(), validUntil: new Date(Date.now() + 3600000).toISOString(),
    };
    relation.id = relation.relationId;
    relation.contentHash = relationHash(relation);
    const c = await f.pool.getConnection();
    try { await new MysqlRelationSession(c).append(relation); } finally { c.release(); }
    const ownerAuth = signAccessToken(await f.contexts.loadActiveActor(101), f.secret);
    return { s, relation, ownerAuth, command: { expectedVersion: s.base.expectedVersion, confirmed: true, add: [{ relationId: relation.id, version: 1, hash: relation.contentHash }], remove: [] } };
  }

  it('shows sourced suggestions without adding resources, confirms once and retains immutable original request scopes', async () => {
    const { s, relation, ownerAuth, command } = await related();
    const before = await get(`/api/investigations/${s.inv.id}/workflow`, ownerAuth);
    expect(before.statusCode).toBe(200);
    expect(before.json().resources).toHaveLength(2);
    expect(before.json().suggestions).toContainEqual(expect.objectContaining({ relationId: relation.id, origin: 'manual', state: 'suggested' }));
    const viewer = await get(`/api/investigations/${s.inv.id}/workflow`, f.tokens.viewer);
    expect(viewer.statusCode).toBe(200); expect(viewer.json().canOperate).toBe(false);
    const replies = await Promise.all(Array.from({ length: 8 }, () => post(s.inv.id, 'scope', command, 'scope-once', ownerAuth)));
    expect(replies.map(r => r.statusCode)).toEqual(Array(8).fill(200));
    expect(new Set(replies.map(r => r.json().id)).size).toBe(1);
    for (const r of replies) expect(r.json()).toEqual(replies[0].json());
    expect((await f.rows('SELECT request_snapshot FROM investigation_requests WHERE id=?', [s.binding.requestId]))[0].request_snapshot.resources).toHaveLength(2);
    expect(await f.rows('SELECT * FROM investigation_resources WHERE investigation_id=?', [s.inv.id])).toHaveLength(3);
    expect(await f.rows('SELECT * FROM investigation_workflow_receipts WHERE investigation_id=?', [s.inv.id])).toHaveLength(1);
    expect((await post(s.inv.id, 'scope', { ...command, remove: [{ type: 'instance', id: 102 }] }, 'scope-once', ownerAuth)).statusCode).toBe(409);
    expect((await get(`/api/investigations/${s.inv.id}/workflow`, f.tokens.viewer)).statusCode).toBe(404);
  });

  it('rejects forged confirmation, stale source and active Run before changing scope', async () => {
    const { s, command, ownerAuth } = await related();
    expect((await post(s.inv.id, 'scope', { ...command, confirmed: false }, randomUUID(), ownerAuth)).statusCode).toBe(400);
    expect((await post(s.inv.id, 'scope', { ...command, add: [{ ...command.add[0], hash: 'f'.repeat(64) }] }, randomUUID(), ownerAuth)).statusCode).toBe(409);
    expect((await post(s.inv.id, 'scope', command, randomUUID(), f.tokens.viewer)).statusCode).toBe(403);
    await f.rows('UPDATE investigations SET active_request_id=? WHERE id=?', [s.binding.requestId, s.inv.id]);
    expect((await post(s.inv.id, 'scope', command, randomUUID(), ownerAuth)).statusCode).toBe(409);
    expect(await f.rows('SELECT * FROM investigation_workflow_receipts WHERE investigation_id=?', [s.inv.id])).toHaveLength(0);
  });

  it('does not accept an unrelated event or turn missing observations into a recovery', async () => {
    const s = await f.seed();
    const reply = await post(s.inv.id, 'retest', { expectedVersion: s.base.expectedVersion, eventId: 1, from: new Date(Date.now() - 30000).toISOString(), to: new Date(Date.now() - 1000).toISOString(), confirmed: true });
    expect(reply.statusCode).toBe(400);
    expect((await f.rows('SELECT problem_status FROM investigations WHERE id=?', [s.inv.id]))[0].problem_status).toBe('unconfirmed');
  });

  it('old scope result cannot supply a new recovery confirmation after a scope revision', async () => {
    const { s, command, ownerAuth } = await related();
    expect((await post(s.inv.id, 'scope', command, randomUUID(), ownerAuth)).statusCode).toBe(200);
    expect((await post(s.inv.id, 'feedback', { ...s.base, expectedVersion: s.base.expectedVersion + 1, kind: 'recovery', verification: s.verification }, randomUUID(), ownerAuth)).statusCode).toBe(409);
    expect(await f.rows('SELECT * FROM investigation_feedback WHERE investigation_id=?', [s.inv.id])).toHaveLength(0);
  });

  it('retains historical ACLs after narrowing and gives an identical resource set a new scope identity', async () => {
    const { s, command, ownerAuth } = await related();
    const added = (await post(s.inv.id, 'scope', command, randomUUID(), ownerAuth)).json();
    const removed = await post(s.inv.id, 'scope', { expectedVersion: added.version, confirmed: true, add: [], remove: [{ type: 'instance', id: 103 }] }, randomUUID(), ownerAuth);
    expect(removed.statusCode).toBe(200); expect(removed.json().scopeVersion).not.toBe(s.inv.scopeVersion);
    await f.rows('DELETE FROM instance_permissions WHERE user_id=101 AND instance_id=103');
    for (const suffix of ['', '/workflow', '/context-facts']) expect((await get(`/api/investigations/${s.inv.id}${suffix}`, ownerAuth)).statusCode).toBe(404);
    await f.rows("INSERT INTO instance_permissions(user_id,instance_id,access_level) VALUES(101,103,'read-only')");
    expect((await get(`/api/investigations/${s.inv.id}/workflow`, ownerAuth)).statusCode).toBe(200);
  });

  it.each(['retest:formal-observations', 'controlled-observation'].flatMap(source =>
    ['not_improved', 'insufficient_evidence'].flatMap(conclusion => ['recovery', 'close'].map(kind => ({ source, conclusion, kind })))))('rejects $source $kind after $conclusion without changing state or audit', async ({ source, conclusion, kind }) => {
    const s = await f.seed();
    await f.rows("UPDATE investigation_evidence SET metadata_json=JSON_SET(metadata_json,'$.source',?) WHERE id=?", [source, s.verification.evidenceIds[0]]);
    await insertRetestReceipt(s.inv.id, { scopeVersion: s.inv.scopeVersion, conclusion, evidenceId: null, from: s.verification.to, to: new Date().toISOString() });
    const res = await post(s.inv.id, 'feedback', { ...s.base, kind, ...(kind === 'close' ? { lifecycle: 'closed', problemStatus: 'resolved' } : {}), verification: s.verification });
    expect(res.statusCode).toBe(409);
    expect(await f.rows('SELECT * FROM investigation_feedback WHERE investigation_id=?', [s.inv.id])).toHaveLength(0);
    expect((await f.rows('SELECT lifecycle,problem_status,version FROM investigations WHERE id=?', [s.inv.id]))[0]).toMatchObject({ lifecycle: 'open', problem_status: 'unconfirmed', version: s.base.expectedVersion });
    expect(await f.rows("SELECT * FROM investigation_stream_events WHERE investigation_id=? AND source_key LIKE 'feedback:%'", [s.inv.id])).toHaveLength(0);
  });

  it('accepts fresh ordinary evidence after a bad window and preserves retry identity', async () => {
    const s = await f.seed();
    await insertRetestReceipt(s.inv.id, { scopeVersion: s.inv.scopeVersion, conclusion: 'not_improved', evidenceId: null, from: new Date(Date.parse(s.verification.from) - 2000).toISOString(), to: s.verification.from });
    const key = randomUUID(), cmd = { ...s.base, kind: 'close', lifecycle: 'closed', problemStatus: 'resolved', verification: s.verification };
    const closed = await post(s.inv.id, 'feedback', cmd, key);
    expect(closed.statusCode).toBe(200);
    expect((await post(s.inv.id, 'feedback', cmd, key)).json()).toEqual(closed.json());
  });

  it('later submission of an old recovered window cannot erase a newer adverse window', async () => {
    const s = await f.seed();
    await insertRetestReceipt(s.inv.id, { scopeVersion: s.inv.scopeVersion, conclusion: 'not_improved', evidenceId: null, from: s.verification.to, to: new Date().toISOString() }, 98);
    await insertRetestReceipt(s.inv.id, { scopeVersion: s.inv.scopeVersion, conclusion: 'recovered', evidenceId: s.proof.id, from: s.verification.from, to: s.verification.to }, 99);
    await f.rows("UPDATE investigation_evidence SET metadata_json=JSON_SET(metadata_json,'$.source','retest:formal-observations') WHERE id=?", [s.proof.id]);
    expect((await post(s.inv.id, 'feedback', { ...s.base, kind: 'close', lifecycle: 'closed', problemStatus: 'resolved', verification: s.verification })).statusCode).toBe(409);
  });

  it('marks historical recovery stale after newer adverse observations without rewriting the original audit', async () => {
    const s = await f.seed();
    const accepted = await post(s.inv.id, 'feedback', { ...s.base, kind: 'recovery', verification: s.verification });
    expect(accepted.statusCode).toBe(200);
    await insertRetestReceipt(s.inv.id, { scopeVersion: s.inv.scopeVersion, conclusion: 'insufficient_evidence', evidenceId: null, from: s.verification.to, to: new Date().toISOString() });
    const res = await get(`/api/investigations/${s.inv.id}/feedback`);
    expect(res.json().items[0]).toMatchObject({ id: accepted.json().id, staleVerification: true, verification: accepted.json().verification });
  });

  it('a newer claimed window still requires actual evidence coverage; non-recovery closure remains available', async () => {
    const s = await f.seed(), to = new Date(Date.now() - 100).toISOString();
    await insertRetestReceipt(s.inv.id, { scopeVersion: s.inv.scopeVersion, conclusion: 'not_improved', evidenceId: null, from: s.verification.to, to });
    expect((await post(s.inv.id, 'feedback', { ...s.base, kind: 'recovery', verification: { ...s.verification, from: to, to: new Date().toISOString() } })).statusCode).toBe(400);
    expect((await post(s.inv.id, 'feedback', { ...s.base, kind: 'close', lifecycle: 'closed', problemStatus: 'unconfirmed' })).statusCode).toBe(200);
    expect((await f.rows('SELECT problem_status FROM investigations WHERE id=?', [s.inv.id]))[0].problem_status).toBe('unconfirmed');
  });

  it('enforces ms-precision disposal timing, target database binding, criterion provenance & drift lock on HertzBeat MySQL retest (Round-5 P0 #2 & P1 #3)', async () => {
    const resource = { type: 'instance' as const, id: 101 }, now = Date.now();
    const from = new Date(now - 120_000).toISOString(), to = new Date(now - 60_000).toISOString();
    await f.rows("UPDATE database_instances SET database_name = 'review_a' WHERE id = 101");
    await f.rows("INSERT INTO hertzbeat_alert_sync(source_id,lane,last_success_ms,last_complete_ms) VALUES('review-r5','alert',?,?),('review-r5','group',?,?)", [now, now, now, now]);

    const seedEpisode = async (eventId: number, ruleId: number, tag: string, title: string, goal: string) => {
      const { investigation: inv, acceptance } = await f.bridge.create(
        f.owner,
        { idempotencyKey: randomUUID(), title, goal, profileId: 'ops', profileVersion: 5, resources: [{ ...resource, role: 'primary' }], context: { subject: { kind: 'resource', resource }, from, to, externalSource: 'hertzbeat', hertzbeatEventIds: [eventId] } },
        { message: `Inspect ${tag}`, idempotencyKey: randomUUID() },
      );
      const snapshot = {
        schemaVersion: 1, sourceId: 'review-r5', kind: 'alert', eventId,
        members: [{ resource, eventId, ruleId, monitorId: 5, monitorRevision: 1, startedAt: now - 120_000, sourceStatus: 'resolved',
          historical: { status: 'available', coverage: 'observed', series: [{ dimension: null, points: [{ time: now - 70_000, value: 900 }] }], metricId: 'mysql.threads.connected', startMs: now - 120_000, endMs: now - 60_000 } }],
      };
      await f.rows("INSERT INTO hertzbeat_alert_investigations(source_id,kind,event_id,member_snapshot_hash,owner_id,investigation_id,snapshot) VALUES ('review-r5','alert',?,UNHEX(SHA2(?,256)),101,?,?)", [eventId, tag, inv.id, JSON.stringify(snapshot)]);
      await f.rows("INSERT INTO hertzbeat_alert_occurrences(id,source_id,upstream_id,started_ms,fingerprint_hash,ended_ms,source_status,rule_id,binding_key,checked_ms,seen_generation,verification_pending) VALUES(?,'review-r5',?,?,UNHEX(SHA2(?,256)),?,'resolved',?,UNHEX(SHA2(?,256)),?,1,0)", [eventId, eventId, now - 120_000, tag, now - 60_000, ruleId, `${tag}-b`, now]);
      const [reqRow] = await f.rows('SELECT message_id FROM investigation_requests WHERE id=?', [acceptance!.requestId]);
      const { run } = await new AgentRunService(() => f.pool as never).claim(f.owner.userId, inv.sessionId, reqRow.message_id, `investigation:${acceptance!.requestId}`);
      const binding = { investigationId: inv.id, requestId: acceptance!.requestId, runId: run.id };
      const proof = await f.evidence.put(f.owner, binding, randomUUID(), { source: 'controlled-observation', summary: `Prior ${tag}`, resources: [resource], observedFrom: from, observedTo: to, collectedAt: new Date().toISOString(), raw: { status: 'unconfirmed' } });
      await f.results.put(f.owner, binding, randomUUID(), 0, {
        schemaVersion: 2 as const, subject: { kind: 'resource' as const, resource }, summary: `Baseline ${tag}`,
        facts: [{ statement: `High threads ${tag}`, evidenceIds: [proof.id] }], hypotheses: [], claims: [],
        rootCauseVerification: { status: 'unverified' as const }, unresolvedQuestions: ['Pending'], recommendations: [],
        problemStatus: 'unconfirmed' as const, provenance: { modelVersion: 'not-called', promptVersion: 'fixture', toolVersions: {}, runtimeRunId: run.id, usageStatus: 'unavailable' as const },
        createdAt: new Date(now - 50_000).toISOString(),
      });
      await f.rows('UPDATE investigation_results SET created_at=? WHERE investigation_id=?', [new Date(now - 50_000), inv.id]);
      await f.rows("UPDATE agent_runs SET state='completed',finished_at=NOW() WHERE id=?", [run.id]);
      await f.rows('UPDATE investigations SET active_request_id=NULL WHERE id=?', [inv.id]);
      return inv;
    };

    const baseSecMs = Math.floor((Date.now() - 10_000) / 1000) * 1000, intentMs = baseSecMs + 550;
    const seedDisposalOp = async (approvalId: number, targetDb: string, sqlText: string, createdMs = intentMs - 15, updatedMs = intentMs) => {
      const opId = randomUUID();
      await f.rows("INSERT INTO operations(id,actor_id,origin,resource_type,resource_id,command_type,risk,idempotency_key,correlation_id,state,finished_at) VALUES(?,101,'sql-console','database-instance','101','write','low',?,?, 'succeeded', FROM_UNIXTIME(?))", [opId, randomUUID(), randomUUID(), Math.floor(baseSecMs / 1000)]);
      await f.rows("INSERT INTO approval_requests(id,instance_id,sql_text,sql_hash,risk_level,status,submitted_by,target_database,authorization_source,operation_id) VALUES(?,101,?,SHA2(?,256),'low','executed',101,?,'policy_low_risk',?)", [approvalId, sqlText, opId, targetDb, opId]);
      await f.rows("INSERT INTO sql_execution_intents(operation_id,approval_request_id,instance_id,target_database,sql_text,reviewer_id,actor_id,state,created_at,updated_at) VALUES(?,?,101,?,?,0,'101','succeeded',FROM_UNIXTIME(?/1000),FROM_UNIXTIME(?/1000))", [opId, approvalId, targetDb, sqlText, createdMs, updatedMs]);
      return opId;
    };
    const makeReader = (points: Array<{ time: number; value: number }>) => async () => ({
      source: 'hertzbeat' as const, resource, monitorId: 5, monitorRevision: '1', status: 'available' as const, truncated: false,
      metrics: [{ id: 'mysql.threads.connected', status: 'available' as const, unit: '个', coverage: 'observed' as const, series: [{ dimension: null, points }] }],
    });
    const okPoints = [{ time: intentMs + 200, value: 12 }, { time: intentMs + 400, value: 11 }];
    const wf = f.bridge.workflowService();
    const doRetest = async (actor: typeof f.owner, invId: string, eventId: number, points: Array<{ time: number; value: number }>, extra: Record<string, unknown>, winFrom = intentMs + 100, winTo = intentMs + 600) => {
      const [curr] = await f.rows('SELECT version FROM investigations WHERE id=?', [invId]);
      return wf.retest(actor, invId, randomUUID(), { expectedVersion: Number(curr.version), eventId, confirmed: true, from: new Date(winFrom).toISOString(), to: new Date(winTo).toISOString(), ...extra }, makeReader(points) as any);
    };

    const inv = await seedEpisode(77, 99, 'r5', 'review_a high connections', 'Investigate review_a connections');
    const opA = await seedDisposalOp(9101, 'review_a', 'UPDATE tickets SET archived=1 WHERE id=1');
    const opB = await seedDisposalOp(9102, 'review_b', 'UPDATE tickets SET archived=1 WHERE id=1');
    expect((await wf.read(f.owner, inv.id)).disposalCandidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ operationId: opA, targetDatabase: 'review_a', targetMatches: true }),
      expect.objectContaining({ operationId: opB, targetDatabase: 'review_b', targetMatches: false }),
    ]));

    // 1–3: pre-disposal, mixed, and equal-timestamp samples rejected
    const preIntent = await doRetest(f.owner, inv.id, 77, [{ time: baseSecMs + 50, value: 10 }, { time: baseSecMs + 150, value: 12 }, { time: baseSecMs + 300, value: 11 }], { disposalOperationId: opA, recoveryCriterion: { operator: 'lte', threshold: 100 } }, baseSecMs, baseSecMs + 400);
    expect(preIntent.conclusion).toBe('insufficient_evidence'); expect(preIntent.gaps).toEqual(expect.arrayContaining(['PRE_DISPOSAL_WINDOW', 'INSUFFICIENT_SAMPLES'])); expect(preIntent.evidenceId).toBeNull();
    expect(preIntent.disposalOperationId).toBe(opA); expect(preIntent.recoveryCriterion).toMatchObject({ operator: 'lte', threshold: 100, source: 'operator_confirmed', confirmedBy: 101 });

    const mixed = await doRetest(f.owner, inv.id, 77, [{ time: baseSecMs + 100, value: 10 }, { time: intentMs + 1500, value: 12 }], { disposalOperationId: opA, recoveryCriterion: { operator: 'lte', threshold: 100 } }, baseSecMs, intentMs + 2000);
    expect(mixed.conclusion).toBe('insufficient_evidence'); expect(mixed.gaps).toEqual(expect.arrayContaining(['PRE_DISPOSAL_WINDOW', 'INSUFFICIENT_SAMPLES'])); expect(mixed.evidenceId).toBeNull();

    const equalTs = await doRetest(f.owner, inv.id, 77, [{ time: intentMs, value: 10 }, { time: intentMs + 200, value: 12 }], { disposalOperationId: opA, recoveryCriterion: { operator: 'lte', threshold: 100 } }, intentMs, intentMs + 500);
    expect(equalTs.conclusion).toBe('insufficient_evidence'); expect(equalTs.gaps).toContain('INSUFFICIENT_SAMPLES'); expect(equalTs.evidenceId).toBeNull();

    // 4–6b: unrelated DB mismatch, breaching samples, criterion drift on same & different op
    const unrelated = await doRetest(f.owner, inv.id, 77, okPoints, { disposalOperationId: opB, recoveryCriterion: { operator: 'lte', threshold: 100 } });
    expect(unrelated.conclusion).toBe('insufficient_evidence'); expect(unrelated.gaps).toContain('DISPOSAL_TARGET_MISMATCH'); expect(unrelated.evidenceId).toBeNull(); expect(unrelated.disposalOperationId).toBe(opB);

    const breach = await doRetest(f.owner, inv.id, 77, [{ time: intentMs + 200, value: 950 }, { time: intentMs + 400, value: 960 }], { disposalOperationId: opA, recoveryCriterion: { operator: 'lte', threshold: 100 } });
    expect(breach.conclusion).toBe('not_improved'); expect(breach.evidenceId).toBeNull(); expect(breach.disposalOperationId).toBe(opA);
    expect(breach.recoveryCriterion).toMatchObject({ operator: 'lte', threshold: 100, source: 'operator_confirmed', confirmedBy: 101 });
    expect((breach.verificationLayers as any)?.businessVerification?.status).toBe('not_improved');

    const relaxed = await doRetest(f.owner, inv.id, 77, [{ time: intentMs + 200, value: 950 }, { time: intentMs + 400, value: 960 }], { disposalOperationId: opA, recoveryCriterion: { operator: 'lte', threshold: 1000 } });
    expect(relaxed.conclusion).toBe('insufficient_evidence'); expect(relaxed.gaps).toContain('RECOVERY_CRITERION_DRIFT'); expect(relaxed.evidenceId).toBeNull();
    expect((relaxed.recoveryCriterion as any)?.priorCriterion).toMatchObject({ operator: 'lte', threshold: 100 });

    const opA2 = await seedDisposalOp(9103, 'review_a', 'UPDATE tickets SET archived=1 WHERE id=2', intentMs - 10, intentMs + 5);
    const relaxedOtherOp = await doRetest(f.owner, inv.id, 77, [{ time: intentMs + 200, value: 950 }, { time: intentMs + 400, value: 960 }], { disposalOperationId: opA2, recoveryCriterion: { operator: 'lte', threshold: 1000 } });
    expect(relaxedOtherOp.conclusion).toBe('insufficient_evidence'); expect(relaxedOtherOp.gaps).toContain('RECOVERY_CRITERION_DRIFT'); expect(relaxedOtherOp.evidenceId).toBeNull();

    // 7: legitimate recovery
    const ok = await doRetest(f.owner, inv.id, 77, okPoints, { disposalOperationId: opA, recoveryCriterion: { operator: 'lte', threshold: 100 } });
    expect(ok).toMatchObject({ conclusion: 'recovered', gaps: [], disposalOperationId: opA, recoveryCriterion: { operator: 'lte', threshold: 100, source: 'operator_confirmed', confirmedBy: 101 } });
    expect(ok.evidenceId).toBeTruthy();
    expect((ok.verificationLayers as any)?.disposalLinkage?.status).toBe('linked');
    expect((ok.verificationLayers as any)?.metricObservation?.status).toBe('satisfied');
    expect((ok.verificationLayers as any)?.businessVerification?.status).toBe('unverified');
    expect((await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [inv.id]))[0]).toEqual({ lifecycle: 'open', problem_status: 'unconfirmed' });

    // 8: candidate visibility ACL
    await f.rows("INSERT IGNORE INTO investigation_members(investigation_id,user_id,role,granted_by) VALUES(?,102,'viewer',101)", [inv.id]);
    const viewerPage = await wf.read(await f.contexts.loadActiveActor(102), inv.id);
    expect(viewerPage.canOperate).toBe(false); expect(viewerPage.disposalCandidates).toEqual([]);
    const neutral = await f.bridge.create(f.owner, { idempotencyKey: randomUUID(), title: 'Neutral', goal: 'Observe', profileId: 'ops', profileVersion: 5, resources: [{ ...resource, role: 'primary' }], context: { subject: { kind: 'resource', resource }, from, to } });
    expect((await wf.read(f.owner, neutral.investigation.id)).disposalCandidates).toEqual([]);
    await f.rows("UPDATE investigation_members SET role='operator' WHERE investigation_id=? AND user_id=102", [inv.id]);
    const op102 = await f.contexts.loadActiveActor(102), op102Page = await wf.read(op102, inv.id);
    expect(op102Page.canOperate).toBe(true); expect(op102Page.disposalCandidates).toEqual([]);
    const unauthRetest = await doRetest(op102, inv.id, 77, okPoints, { disposalOperationId: opA2, recoveryCriterion: { operator: 'lte', threshold: 100 } });
    expect(unauthRetest.conclusion).toBe('insufficient_evidence'); expect(unauthRetest.gaps).toContain('DISPOSAL_ACTION_NOT_VERIFIED');
    expect([(unauthRetest.disposal as any)?.approvalRequestId, (unauthRetest.disposal as any)?.actualTargetDatabase]).toEqual([null, null]);

    // 9: concurrent cross-investigation exclusivity
    const inv2 = await seedEpisode(78, 100, 'r5-2', 'review_a second episode', 'Second episode');
    const [r1, r2] = await Promise.all([
      doRetest(f.owner, inv.id, 77, okPoints, { disposalOperationId: opA2, recoveryCriterion: { operator: 'lte', threshold: 100 } }),
      doRetest(f.owner, inv2.id, 78, okPoints, { disposalOperationId: opA2, recoveryCriterion: { operator: 'lte', threshold: 100 } }),
    ]);
    expect([r1.conclusion, r2.conclusion].sort()).toEqual(['insufficient_evidence', 'recovered']);
    const loser = r1.conclusion === 'insufficient_evidence' ? r1 : r2;
    expect(loser.gaps).toContain('DISPOSAL_ALREADY_BOUND_OTHER_INVESTIGATION'); expect(loser.evidenceId).toBeNull();
    const [bindingSummary] = await f.rows('SELECT COUNT(*) AS n, COUNT(DISTINCT investigation_id) AS inv_count FROM investigation_disposal_bindings WHERE operation_id = ?', [opA2]);
    expect([Number(bindingSummary.n), Number(bindingSummary.inv_count)]).toEqual([1, 1]);

    // 10: unverified/unauthorized attempts never lock criterion; rightful owner locks then drift rejects
    const inv3 = await seedEpisode(79, 101, 'r5-3', 'review_a criterion lock episode', 'Verify criterion lock requires verified disposal');
    await f.rows("INSERT IGNORE INTO investigation_members(investigation_id,user_id,role,granted_by) VALUES(?,102,'operator',101)", [inv3.id]);
    const opA3 = await seedDisposalOp(9104, 'review_a', 'INSERT INTO review_a.tickets VALUES (32,1,0)');
    for (const [actor, opId] of [[op102, opA3], [f.owner, 'nonexistent-op-id']] as const) {
      const res = await doRetest(actor, inv3.id, 79, okPoints, { disposalOperationId: opId, recoveryCriterion: { operator: 'lte', threshold: 1000 } });
      expect(res.conclusion).toBe('insufficient_evidence'); expect(res.gaps).toContain('DISPOSAL_ACTION_NOT_VERIFIED');
      expect((res.recoveryCriterion as any)?.establishedLock).toBe(false);
    }
    const strictOk = await doRetest(f.owner, inv3.id, 79, okPoints, { disposalOperationId: opA3, recoveryCriterion: { operator: 'lte', threshold: 100 } });
    expect(strictOk.conclusion).toBe('recovered'); expect(strictOk.gaps).toEqual([]); expect(strictOk.evidenceId).toBeTruthy();
    expect((strictOk.recoveryCriterion as any)?.establishedLock).toBe(true);
    const relaxRejected = await doRetest(f.owner, inv3.id, 79, okPoints, { disposalOperationId: opA3, recoveryCriterion: { operator: 'lte', threshold: 1000 } });
    expect(relaxRejected.conclusion).toBe('insufficient_evidence'); expect(relaxRejected.gaps).toContain('RECOVERY_CRITERION_DRIFT'); expect(relaxRejected.evidenceId).toBeNull();

    // 11: historical conflict quarantine blocks retest binding
    const conflictOp = await seedDisposalOp(9105, 'review_a', 'INSERT INTO review_a.tickets VALUES (33,1,0)');
    await f.rows("INSERT INTO investigation_disposal_bindings(operation_id,investigation_id,scope_version,event_id,bound_by,receipt_id,status) VALUES(?,?,?,79,101,NULL,'conflict')", [conflictOp, inv3.id, inv3.scopeVersion]);
    expect((await wf.read(f.owner, inv3.id)).disposalCandidates.some(c => c.operationId === conflictOp)).toBe(false);
    const conflictRetest = await doRetest(f.owner, inv3.id, 79, okPoints, { disposalOperationId: conflictOp, recoveryCriterion: { operator: 'lte', threshold: 100 } });
    expect(conflictRetest.conclusion).toBe('insufficient_evidence'); expect(conflictRetest.gaps).toContain('DISPOSAL_BINDING_CONFLICT'); expect(conflictRetest.evidenceId).toBeNull();
  }, 60_000);
});
