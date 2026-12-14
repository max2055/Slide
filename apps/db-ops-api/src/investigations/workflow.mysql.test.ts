import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,expect,it,describe} from 'vitest';
import {startFeedbackFixture} from './feedback-test-fixture.js';
import {registerInvestigationRoutes} from './routes.js';
import {createVerifyToken} from '../auth-middleware.js';
import {signAccessToken} from '../auth/actor-context.js';
import {MysqlRelationSession,newRelationId,relationHash,type StoredRelation} from '../operations/relations/store.js';
const port=Number(process.env.MAX242_TEST_MYSQL_PORT);
describe.skipIf(!port)('MAX242 original workflow HTTP/JWT/SQL',()=>{
 let f:Awaited<ReturnType<typeof startFeedbackFixture>>;
 beforeAll(async()=>{f=await startFeedbackFixture(port);await registerInvestigationRoutes(f.app,createVerifyToken(f.secret,f.contexts),f.bridge);},120000);
 afterAll(async()=>{await f?.close();});
 const post=(id:string,path:string,body:unknown,key:string=randomUUID(),token=f.tokens.owner)=>f.app.inject({method:'POST',url:`/api/investigations/${id}/${path}`,headers:{authorization:`Bearer ${token}`,'idempotency-key':key,'content-type':'application/json'},payload:JSON.stringify(body)});
 async function related(){
  const s=await f.seed();
  await f.rows("INSERT IGNORE INTO database_instances(id,name,host,port,username,password_encrypted) VALUES(103,'Related service','controlled.invalid',3306,'fixture','unused')");
  await f.rows("INSERT IGNORE INTO instance_permissions(user_id,instance_id,access_level) VALUES(101,103,'read-only')");
  const relation:StoredRelation={schemaVersion:1,id:'',relationId:newRelationId(),version:1,contentHash:'',source:{type:'instance',id:101},target:{type:'instance',id:103},relationType:'depends_on',state:'suggested',evidence:[],origin:'manual',author:{kind:'user',id:101},confirmedBy:null,confirmedAt:null,withdrawalReason:null,legacyProvenance:null,observedAt:new Date().toISOString(),validFrom:new Date(Date.now()-1000).toISOString(),validUntil:new Date(Date.now()+3600000).toISOString()};relation.id=relation.relationId;relation.contentHash=relationHash(relation);
  const c=await f.pool.getConnection();try{await new MysqlRelationSession(c).append(relation);}finally{c.release();}
  const token=signAccessToken(await f.contexts.loadActiveActor(101),f.secret);
  return {s,relation,token,command:{expectedVersion:s.base.expectedVersion,confirmed:true,add:[{relationId:relation.id,version:1,hash:relation.contentHash}],remove:[]}};
 }
 it('shows sourced suggestions without adding resources, confirms once and retains immutable original request scopes',async()=>{
  const {s,relation,token,command}=await related();
  const before=await f.app.inject({method:'GET',url:`/api/investigations/${s.inv.id}/workflow`,headers:{authorization:`Bearer ${token}`}});
  expect(before.statusCode).toBe(200);expect(before.json().resources).toHaveLength(2);expect(before.json().suggestions).toContainEqual(expect.objectContaining({relationId:relation.id,origin:'manual',state:'suggested'}));
  const viewer=await f.app.inject({method:'GET',url:`/api/investigations/${s.inv.id}/workflow`,headers:{authorization:`Bearer ${f.tokens.viewer}`}});expect(viewer.statusCode).toBe(200);expect(viewer.json().canOperate).toBe(false);
  const replies=await Promise.all(Array.from({length:8},()=>post(s.inv.id,'scope',command,'scope-once',token)));
  expect(replies.map(r=>r.statusCode)).toEqual(Array(8).fill(200));expect(new Set(replies.map(r=>r.json().id)).size).toBe(1);for(const r of replies)expect(r.json()).toEqual(replies[0].json());
  const [original]=await f.rows('SELECT request_snapshot FROM investigation_requests WHERE id=?',[s.binding.requestId]);expect(original.request_snapshot.resources).toHaveLength(2);
  expect(await f.rows('SELECT * FROM investigation_resources WHERE investigation_id=?',[s.inv.id])).toHaveLength(3);
  expect(await f.rows('SELECT * FROM investigation_workflow_receipts WHERE investigation_id=?',[s.inv.id])).toHaveLength(1);
  expect((await post(s.inv.id,'scope',{...command,remove:[{type:'instance',id:102}]},'scope-once',token)).statusCode).toBe(409);
  expect((await f.app.inject({method:'GET',url:`/api/investigations/${s.inv.id}/workflow`,headers:{authorization:`Bearer ${f.tokens.viewer}`}})).statusCode).toBe(404);
 });
 it('rejects forged confirmation, stale source and active Run before changing scope',async()=>{
  const {s,command,token}=await related();
  expect((await post(s.inv.id,'scope',{...command,confirmed:false},randomUUID(),token)).statusCode).toBe(400);
  expect((await post(s.inv.id,'scope',{...command,add:[{...command.add[0],hash:'f'.repeat(64)}]},randomUUID(),token)).statusCode).toBe(409);
  expect((await post(s.inv.id,'scope',command,randomUUID(),f.tokens.viewer)).statusCode).toBe(403);
  await f.rows('UPDATE investigations SET active_request_id=? WHERE id=?',[s.binding.requestId,s.inv.id]);
  expect((await post(s.inv.id,'scope',command,randomUUID(),token)).statusCode).toBe(409);
  expect(await f.rows('SELECT * FROM investigation_workflow_receipts WHERE investigation_id=?',[s.inv.id])).toHaveLength(0);
 });
 it('does not accept an unrelated event or turn missing observations into a recovery',async()=>{
  const s=await f.seed();
  const reply=await post(s.inv.id,'retest',{expectedVersion:s.base.expectedVersion,eventId:1,from:new Date(Date.now()-30000).toISOString(),to:new Date(Date.now()-1000).toISOString(),confirmed:true});
  expect(reply.statusCode).toBe(400);
  const [inv]=await f.rows('SELECT problem_status FROM investigations WHERE id=?',[s.inv.id]);expect(inv.problem_status).toBe('unconfirmed');
 });
 it('old scope result cannot supply a new recovery confirmation after a scope revision',async()=>{
  const {s,command,token}=await related();expect((await post(s.inv.id,'scope',command,randomUUID(),token)).statusCode).toBe(200);
  const response=await post(s.inv.id,'feedback',{...s.base,expectedVersion:s.base.expectedVersion+1,kind:'recovery',verification:s.verification},randomUUID(),token);
  expect(response.statusCode).toBe(409);expect(await f.rows('SELECT * FROM investigation_feedback WHERE investigation_id=?',[s.inv.id])).toHaveLength(0);
 });
 it('retains historical ACLs after narrowing and gives an identical resource set a new scope identity',async()=>{
  const {s,command,token}=await related();
  const added=(await post(s.inv.id,'scope',command,randomUUID(),token)).json();
  const removed=await post(s.inv.id,'scope',{expectedVersion:added.version,confirmed:true,add:[],remove:[{type:'instance',id:103}]},randomUUID(),token);
  expect(removed.statusCode).toBe(200);expect(removed.json().scopeVersion).not.toBe(s.inv.scopeVersion);
  await f.rows('DELETE FROM instance_permissions WHERE user_id=101 AND instance_id=103');
  for(const suffix of ['', '/workflow','/context-facts'])expect((await f.app.inject({method:'GET',url:`/api/investigations/${s.inv.id}${suffix}`,headers:{authorization:`Bearer ${token}`}})).statusCode).toBe(404);
  await f.rows("INSERT INTO instance_permissions(user_id,instance_id,access_level) VALUES(101,103,'read-only')");
  expect((await f.app.inject({method:'GET',url:`/api/investigations/${s.inv.id}/workflow`,headers:{authorization:`Bearer ${token}`}})).statusCode).toBe(200);
 });

 it.each(['retest:formal-observations','controlled-observation'].flatMap(source=>['not_improved','insufficient_evidence'].flatMap(conclusion=>['recovery','close'].map(kind=>({source,conclusion,kind})))))('rejects $source $kind after $conclusion without changing state or audit',async({source,conclusion,kind})=>{
  const s=await f.seed();
  await f.rows("UPDATE investigation_evidence SET metadata_json=JSON_SET(metadata_json,'$.source',?) WHERE id=?",[source,s.verification.evidenceIds[0]]);
  const receipt={scopeVersion:s.inv.scopeVersion,conclusion,evidenceId:null,from:s.verification.to,to:new Date().toISOString()};
  await f.rows("INSERT INTO investigation_workflow_receipts(id,investigation_id,actor_id,kind,idempotency_key,command_hash,accepted_version,payload) VALUES(?,?,101,'retest',? ,?,99,?)",[randomUUID(),s.inv.id,Buffer.from(randomUUID()),'a'.repeat(64),JSON.stringify(receipt)]);
  const response=await post(s.inv.id,'feedback',{...s.base,kind,...(kind==='close'?{lifecycle:'closed',problemStatus:'resolved'}:{}),verification:s.verification});
  expect(response.statusCode).toBe(409);expect(await f.rows('SELECT * FROM investigation_feedback WHERE investigation_id=?',[s.inv.id])).toHaveLength(0);
  expect((await f.rows('SELECT lifecycle,problem_status,version FROM investigations WHERE id=?',[s.inv.id]))[0]).toMatchObject({lifecycle:'open',problem_status:'unconfirmed',version:s.base.expectedVersion});
  expect(await f.rows("SELECT * FROM investigation_stream_events WHERE investigation_id=? AND source_key LIKE 'feedback:%'",[s.inv.id])).toHaveLength(0);
 });

 it('accepts fresh ordinary evidence after a bad window and preserves retry identity',async()=>{
  const s=await f.seed();
  const receipt={scopeVersion:s.inv.scopeVersion,conclusion:'not_improved',evidenceId:null,from:new Date(Date.parse(s.verification.from)-2000).toISOString(),to:s.verification.from};
  await f.rows("INSERT INTO investigation_workflow_receipts(id,investigation_id,actor_id,kind,idempotency_key,command_hash,accepted_version,payload) VALUES(?,?,101,'retest',?,?,99,?)",[randomUUID(),s.inv.id,Buffer.from(randomUUID()),'a'.repeat(64),JSON.stringify(receipt)]);
  const key=randomUUID(),command={...s.base,kind:'close',lifecycle:'closed',problemStatus:'resolved',verification:s.verification};
  const closed=await post(s.inv.id,'feedback',command,key);expect(closed.statusCode).toBe(200);
  expect((await post(s.inv.id,'feedback',command,key)).json()).toEqual(closed.json());
 });
 it('later submission of an old recovered window cannot erase a newer adverse window',async()=>{
  const s=await f.seed();
  for(const [version,receipt] of [[98,{scopeVersion:s.inv.scopeVersion,conclusion:'not_improved',evidenceId:null,from:s.verification.to,to:new Date().toISOString()}],
    [99,{scopeVersion:s.inv.scopeVersion,conclusion:'recovered',evidenceId:s.proof.id,from:s.verification.from,to:s.verification.to}]] as const)
    await f.rows("INSERT INTO investigation_workflow_receipts(id,investigation_id,actor_id,kind,idempotency_key,command_hash,accepted_version,payload) VALUES(?,?,101,'retest',?,?,?,?)",[randomUUID(),s.inv.id,Buffer.from(randomUUID()),'a'.repeat(64),version,JSON.stringify(receipt)]);
  await f.rows("UPDATE investigation_evidence SET metadata_json=JSON_SET(metadata_json,'$.source','retest:formal-observations') WHERE id=?",[s.proof.id]);
  expect((await post(s.inv.id,'feedback',{...s.base,kind:'close',lifecycle:'closed',problemStatus:'resolved',verification:s.verification})).statusCode).toBe(409);
 });
 it('marks historical recovery stale after newer adverse observations without rewriting the original audit',async()=>{
  const s=await f.seed();const accepted=await post(s.inv.id,'feedback',{...s.base,kind:'recovery',verification:s.verification});expect(accepted.statusCode).toBe(200);
  const receipt={scopeVersion:s.inv.scopeVersion,conclusion:'insufficient_evidence',evidenceId:null,from:s.verification.to,to:new Date().toISOString()};
  await f.rows("INSERT INTO investigation_workflow_receipts(id,investigation_id,actor_id,kind,idempotency_key,command_hash,accepted_version,payload) VALUES(?,?,101,'retest',?,?,99,?)",[randomUUID(),s.inv.id,Buffer.from(randomUUID()),'a'.repeat(64),JSON.stringify(receipt)]);
  const response=await f.app.inject({url:`/api/investigations/${s.inv.id}/feedback`,headers:{authorization:`Bearer ${f.tokens.owner}`}});
  expect(response.json().items[0]).toMatchObject({id:accepted.json().id,staleVerification:true,verification:accepted.json().verification});
 });
 it('a newer claimed window still requires actual evidence coverage; non-recovery closure remains available',async()=>{
  const s=await f.seed(),to=new Date(Date.now()-100).toISOString();
  const receipt={scopeVersion:s.inv.scopeVersion,conclusion:'not_improved',evidenceId:null,from:s.verification.to,to};
  await f.rows("INSERT INTO investigation_workflow_receipts(id,investigation_id,actor_id,kind,idempotency_key,command_hash,accepted_version,payload) VALUES(?,?,101,'retest',?,?,99,?)",[randomUUID(),s.inv.id,Buffer.from(randomUUID()),'a'.repeat(64),JSON.stringify(receipt)]);
  expect((await post(s.inv.id,'feedback',{...s.base,kind:'recovery',verification:{...s.verification,from:to,to:new Date().toISOString()}})).statusCode).toBe(400);
  expect((await post(s.inv.id,'feedback',{...s.base,kind:'close',lifecycle:'closed',problemStatus:'unconfirmed'})).statusCode).toBe(200);
  expect((await f.rows('SELECT problem_status FROM investigations WHERE id=?',[s.inv.id]))[0].problem_status).toBe('unconfirmed');
 });

 it('enforces ms-precision disposal timing, target database binding, criterion provenance & drift lock on HertzBeat MySQL retest (Round-5 P0 #2 & P1 #3)', async () => {
  const resource = { type: 'instance' as const, id: 101 };
  const now = Date.now();
  const from = new Date(now - 120_000).toISOString();
  const to = new Date(now - 60_000).toISOString();
  await f.rows("UPDATE database_instances SET database_name = 'review_a' WHERE id = 101");

  const { investigation: inv, acceptance } = await f.bridge.create(
    f.owner,
    {
      idempotencyKey: randomUUID(),
      title: 'review_a high connections',
      goal: 'Investigate review_a connections',
      profileId: 'ops',
      profileVersion: 5,
      resources: [{ ...resource, role: 'primary' }],
      context: { subject: { kind: 'resource', resource }, from, to, externalSource: 'hertzbeat', hertzbeatEventIds: [77] },
    },
    { message: 'Inspect', idempotencyKey: randomUUID() },
  );
  const snapshot = {
    schemaVersion: 1,
    sourceId: 'review-r5',
    kind: 'alert',
    eventId: 77,
    members: [{
      resource,
      eventId: 77,
      ruleId: 99,
      monitorId: 5,
      monitorRevision: 1,
      startedAt: now - 120_000,
      sourceStatus: 'resolved',
      historical: {
        status: 'available',
        coverage: 'observed',
        series: [{ dimension: null, points: [{ time: now - 70_000, value: 900 }] }],
        metricId: 'mysql.threads.connected',
        startMs: now - 120_000,
        endMs: now - 60_000,
      },
    }],
  };
  await f.rows(
    "INSERT INTO hertzbeat_alert_investigations(source_id,kind,event_id,member_snapshot_hash,owner_id,investigation_id,snapshot) VALUES ('review-r5','alert',77,UNHEX(SHA2('r5',256)),101,?,?)",
    [inv.id, JSON.stringify(snapshot)],
  );
  await f.rows(
    "INSERT INTO hertzbeat_alert_occurrences(id,source_id,upstream_id,started_ms,fingerprint_hash,ended_ms,source_status,rule_id,binding_key,checked_ms,seen_generation,verification_pending) VALUES(77,'review-r5',77,?,UNHEX(SHA2('r5',256)),?,'resolved',99,UNHEX(SHA2('r5-b',256)),?,1,0)",
    [now - 120_000, now - 60_000, now],
  );
  await f.rows(
    "INSERT INTO hertzbeat_alert_sync(source_id,lane,last_success_ms,last_complete_ms) VALUES('review-r5','alert',?,?),('review-r5','group',?,?)",
    [now, now, now, now],
  );
  const [reqRow] = await f.rows('SELECT message_id FROM investigation_requests WHERE id=?', [acceptance!.requestId]);
  const { AgentRunService } = await import('../adapter/agent-run-service.js');
  const { run } = await new AgentRunService(() => f.pool as never).claim(f.owner.userId, inv.sessionId, reqRow.message_id, `investigation:${acceptance!.requestId}`);
  const binding = { investigationId: inv.id, requestId: acceptance!.requestId, runId: run.id };
  const proof = await f.evidence.put(f.owner, binding, randomUUID(), {
    source: 'controlled-observation',
    summary: 'Prior observation',
    resources: [resource],
    observedFrom: from,
    observedTo: to,
    collectedAt: new Date().toISOString(),
    raw: { status: 'unconfirmed' },
  });
  await f.results.put(f.owner, binding, randomUUID(), 0, {
    schemaVersion: 2 as const,
    subject: { kind: 'resource' as const, resource },
    summary: 'Baseline analysis',
    facts: [{ statement: 'High threads observed', evidenceIds: [proof.id] }],
    hypotheses: [],
    claims: [],
    rootCauseVerification: { status: 'unverified' as const },
    unresolvedQuestions: ['Pending disposal'],
    recommendations: [],
    problemStatus: 'unconfirmed' as const,
    provenance: { modelVersion: 'not-called', promptVersion: 'fixture', toolVersions: {}, runtimeRunId: run.id, usageStatus: 'unavailable' as const },
    createdAt: new Date(now - 50_000).toISOString(),
  });
  await f.rows('UPDATE investigation_results SET created_at=? WHERE investigation_id=?', [new Date(now - 50_000), inv.id]);
  await f.rows("UPDATE agent_runs SET state='completed',finished_at=NOW() WHERE id=?", [run.id]);
  await f.rows('UPDATE investigations SET active_request_id=NULL WHERE id=?', [inv.id]);

  // Seed two succeeded SQL disposal intents in the SAME second (.550ms) with second-truncated operations.finished_at (.000ms):
  // opA targets matching review_a; opB targets unrelated review_b on the same instance.
  const baseSecMs = Math.floor((Date.now() - 10_000) / 1000) * 1000;
  const intentMs = baseSecMs + 550;
  const opA = randomUUID();
  const opB = randomUUID();
  for (const [opId, approvalId, targetDb] of [[opA, 9101, 'review_a'], [opB, 9102, 'review_b']] as const) {
    await f.rows(
      `INSERT INTO operations(id,actor_id,origin,resource_type,resource_id,command_type,risk,idempotency_key,correlation_id,state,finished_at)
       VALUES(?,101,'sql-console','database-instance','101','write','low',?,?, 'succeeded', FROM_UNIXTIME(?))`,
      [opId, randomUUID(), randomUUID(), Math.floor(baseSecMs / 1000)],
    );
    await f.rows(
      `INSERT INTO approval_requests(id,instance_id,sql_text,sql_hash,risk_level,status,submitted_by,target_database,authorization_source,operation_id)
       VALUES(?,101,'UPDATE tickets SET archived=1 WHERE id=1',SHA2(?,256),'low','executed',101,?,'policy_low_risk',?)`,
      [approvalId, opId, targetDb, opId],
    );
    await f.rows(
      `INSERT INTO sql_execution_intents(operation_id,approval_request_id,instance_id,target_database,sql_text,reviewer_id,actor_id,state,created_at,updated_at)
       VALUES(?,?,101,?,'UPDATE tickets SET archived=1 WHERE id=1',0,'101','succeeded',FROM_UNIXTIME(?/1000),FROM_UNIXTIME(?/1000))`,
      [opId, approvalId, targetDb, intentMs - 15, intentMs],
    );
  }

  // workflow.read() lists both candidates and flags targetMatches accurately
  const wf = f.bridge.workflowService();
  const page = await wf.read(f.owner, inv.id);
  expect(page.disposalCandidates).toEqual(expect.arrayContaining([
    expect.objectContaining({ operationId: opA, targetDatabase: 'review_a', targetMatches: true }),
    expect.objectContaining({ operationId: opB, targetDatabase: 'review_b', targetMatches: false }),
  ]));

  const runRetest = async (points: Array<{ time: number; value: number }>, extra: Record<string, unknown>, winFrom: number, winTo: number) => {
    const [curr] = await f.rows('SELECT version FROM investigations WHERE id=?', [inv.id]);
    const reader = async () => ({
      source: 'hertzbeat' as const,
      resource,
      monitorId: 5,
      monitorRevision: '1',
      status: 'available' as const,
      truncated: false,
      metrics: [{ id: 'mysql.threads.connected', status: 'available' as const, unit: '个', coverage: 'observed' as const, series: [{ dimension: null, points }] }],
    });
    return wf.retest(
      f.owner,
      inv.id,
      randomUUID(),
      { expectedVersion: Number(curr.version), eventId: 77, confirmed: true, from: new Date(winFrom).toISOString(), to: new Date(winTo).toISOString(), ...extra },
      reader as any,
    );
  };

  // 1. Same-second pre-disposal samples (all BEFORE intentMs=baseSecMs+550, even though op.finished_at=baseSecMs+000) -> REJECTED!
  const preIntent = await runRetest(
    [{ time: baseSecMs + 50, value: 10 }, { time: baseSecMs + 150, value: 12 }, { time: baseSecMs + 300, value: 11 }],
    { disposalOperationId: opA, recoveryCriterion: { operator: 'lte', threshold: 100 } },
    baseSecMs,
    baseSecMs + 400,
  );
  expect(preIntent.conclusion).toBe('insufficient_evidence');
  expect(preIntent.gaps).toEqual(expect.arrayContaining(['PRE_DISPOSAL_WINDOW', 'INSUFFICIENT_SAMPLES']));
  expect(preIntent.evidenceId).toBeNull();
  expect(preIntent.disposalOperationId).toBe(opA);
  expect(preIntent.recoveryCriterion).toMatchObject({ operator: 'lte', threshold: 100, source: 'operator_confirmed', confirmedBy: 101 });

  // 2. Mixed window: 1 sample BEFORE intentMs in same second + 1 sample strictly AFTER -> REJECTED!
  const mixed = await runRetest(
    [{ time: baseSecMs + 100, value: 10 }, { time: intentMs + 1500, value: 12 }],
    { disposalOperationId: opA, recoveryCriterion: { operator: 'lte', threshold: 100 } },
    baseSecMs,
    intentMs + 2000,
  );
  expect(mixed.conclusion).toBe('insufficient_evidence');
  expect(mixed.gaps).toEqual(expect.arrayContaining(['PRE_DISPOSAL_WINDOW', 'INSUFFICIENT_SAMPLES']));
  expect(mixed.evidenceId).toBeNull();

  // 3. Equal-timestamp sample (pt.time === intentMs) excluded -> only 1 strictly-after sample -> INSUFFICIENT_SAMPLES
  const equalTs = await runRetest(
    [{ time: intentMs, value: 10 }, { time: intentMs + 200, value: 12 }],
    { disposalOperationId: opA, recoveryCriterion: { operator: 'lte', threshold: 100 } },
    intentMs,
    intentMs + 500,
  );
  expect(equalTs.conclusion).toBe('insufficient_evidence');
  expect(equalTs.gaps).toContain('INSUFFICIENT_SAMPLES');
  expect(equalTs.evidenceId).toBeNull();

  // 4. Unrelated database (review_b) write on same instance -> DISPOSAL_TARGET_MISMATCH even with strictly post-disposal low values
  const unrelated = await runRetest(
    [{ time: intentMs + 200, value: 12 }, { time: intentMs + 400, value: 11 }],
    { disposalOperationId: opB, recoveryCriterion: { operator: 'lte', threshold: 100 } },
    intentMs + 100,
    intentMs + 600,
  );
  expect(unrelated.conclusion).toBe('insufficient_evidence');
  expect(unrelated.gaps).toContain('DISPOSAL_TARGET_MISMATCH');
  expect(unrelated.evidenceId).toBeNull();
  expect(unrelated.disposalOperationId).toBe(opB);

  // 5. Breaching post-disposal samples on opA -> not_improved with criterion + disposal persisted
  const breach = await runRetest(
    [{ time: intentMs + 200, value: 950 }, { time: intentMs + 400, value: 960 }],
    { disposalOperationId: opA, recoveryCriterion: { operator: 'lte', threshold: 100 } },
    intentMs + 100,
    intentMs + 600,
  );
  expect(breach.conclusion).toBe('not_improved');
  expect(breach.evidenceId).toBeNull();
  expect(breach.disposalOperationId).toBe(opA);
  expect(breach.recoveryCriterion).toMatchObject({ operator: 'lte', threshold: 100, source: 'operator_confirmed', confirmedBy: 101 });

  // 6. Post-hoc threshold relaxation on same opA (<= 100 -> <= 1000) -> blocked by RECOVERY_CRITERION_DRIFT!
  const relaxed = await runRetest(
    [{ time: intentMs + 200, value: 950 }, { time: intentMs + 400, value: 960 }],
    { disposalOperationId: opA, recoveryCriterion: { operator: 'lte', threshold: 1000 } },
    intentMs + 100,
    intentMs + 600,
  );
  expect(relaxed.conclusion).toBe('insufficient_evidence');
  expect(relaxed.gaps).toContain('RECOVERY_CRITERION_DRIFT');
  expect(relaxed.evidenceId).toBeNull();
  expect((relaxed.recoveryCriterion as any)?.priorCriterion).toMatchObject({ operator: 'lte', threshold: 100 });
  expect((breach.verificationLayers as any)?.businessVerification?.status).toBe('not_improved');

  // 6b. Swapping to another same-database write (opA2) with relaxed criterion (<= 1000) is ALSO blocked by RECOVERY_CRITERION_DRIFT (Round-6 P1 #4)
  const opA2 = randomUUID();
  await f.rows(
    `INSERT INTO operations(id,actor_id,origin,resource_type,resource_id,command_type,risk,idempotency_key,correlation_id,state,finished_at)
     VALUES(?,101,'sql-console','database-instance','101','write','low',?,?, 'succeeded', FROM_UNIXTIME(?))`,
    [opA2, randomUUID(), randomUUID(), Math.floor(baseSecMs / 1000)],
  );
  await f.rows(
    `INSERT INTO approval_requests(id,instance_id,sql_text,sql_hash,risk_level,status,submitted_by,target_database,authorization_source,operation_id)
     VALUES(9103,101,'UPDATE tickets SET archived=1 WHERE id=2',SHA2(?,256),'low','executed',101,'review_a','policy_low_risk',?)`,
    [opA2, opA2],
  );
  await f.rows(
    `INSERT INTO sql_execution_intents(operation_id,approval_request_id,instance_id,target_database,sql_text,reviewer_id,actor_id,state,created_at,updated_at)
     VALUES(?,9103,101,'review_a','UPDATE tickets SET archived=1 WHERE id=2',0,'101','succeeded',FROM_UNIXTIME(?/1000),FROM_UNIXTIME(?/1000))`,
    [opA2, intentMs - 10, intentMs + 5],
  );
  const relaxedOtherOp = await runRetest(
    [{ time: intentMs + 200, value: 950 }, { time: intentMs + 400, value: 960 }],
    { disposalOperationId: opA2, recoveryCriterion: { operator: 'lte', threshold: 1000 } },
    intentMs + 100,
    intentMs + 600,
  );
  expect(relaxedOtherOp.conclusion).toBe('insufficient_evidence');
  expect(relaxedOtherOp.gaps).toContain('RECOVERY_CRITERION_DRIFT');
  expect(relaxedOtherOp.evidenceId).toBeNull();

  // 7. Legitimate recovery: matching review_a opA + original criterion (<= 100) + strictly post-disposal improved samples -> recovered & proof minted (no auto-close)
  const ok = await runRetest(
    [{ time: intentMs + 200, value: 12 }, { time: intentMs + 400, value: 11 }],
    { disposalOperationId: opA, recoveryCriterion: { operator: 'lte', threshold: 100 } },
    intentMs + 100,
    intentMs + 600,
  );
  expect(ok.conclusion).toBe('recovered');
  expect(ok.gaps).toEqual([]);
  expect(ok.evidenceId).toBeTruthy();
  expect(ok.disposalOperationId).toBe(opA);
  expect(ok.recoveryCriterion).toMatchObject({ operator: 'lte', threshold: 100, source: 'operator_confirmed', confirmedBy: 101 });
  expect((ok.verificationLayers as any)?.disposalLinkage?.status).toBe('linked');
  expect((ok.verificationLayers as any)?.metricObservation?.status).toBe('satisfied');
  expect((ok.verificationLayers as any)?.businessVerification?.status).toBe('unverified');
  const [invState] = await f.rows('SELECT lifecycle, problem_status FROM investigations WHERE id=?', [inv.id]);
  expect(invState).toEqual({ lifecycle: 'open', problem_status: 'unconfirmed' });

  // 8. Candidate visibility ACL (Round-6 P0 #2): read-only viewer and non-owner operator without approval:view cannot see actor 101's SQL metadata
  await f.rows("INSERT IGNORE INTO investigation_members(investigation_id,user_id,role,granted_by) VALUES(?,102,'viewer',101)", [inv.id]);
  const viewerActor = await f.contexts.loadActiveActor(102);
  const viewerPage = await wf.read(viewerActor, inv.id);
  expect(viewerPage.canOperate).toBe(false);
  expect(viewerPage.disposalCandidates).toEqual([]);
  // Neutral investigation with 0 results also exposes empty candidates even to owner
  const neutral = await f.bridge.create(f.owner, {
    idempotencyKey: randomUUID(), title: 'Neutral', goal: 'Observe', profileId: 'ops', profileVersion: 5,
    resources: [{ ...resource, role: 'primary' }], context: { subject: { kind: 'resource', resource }, from, to },
  });
  expect((await wf.read(f.owner, neutral.investigation.id)).disposalCandidates).toEqual([]);
  // Operator 102 without approval:view cannot view actor 101's SQL candidates or bind actor 101's opA2
  await f.rows("UPDATE investigation_members SET role='operator' WHERE investigation_id=? AND user_id=102", [inv.id]);
  const operatorWithoutApprovalView = await f.contexts.loadActiveActor(102);
  const op102Page = await wf.read(operatorWithoutApprovalView, inv.id);
  expect(op102Page.canOperate).toBe(true);
  expect(op102Page.disposalCandidates).toEqual([]);
  const [currVer] = await f.rows('SELECT version FROM investigations WHERE id=?', [inv.id]);
  const unauthorizedRetest = await wf.retest(
    operatorWithoutApprovalView,
    inv.id,
    randomUUID(),
    { expectedVersion: Number(currVer.version), eventId: 77, confirmed: true, from: new Date(intentMs + 100).toISOString(), to: new Date(intentMs + 600).toISOString(), disposalOperationId: opA2, recoveryCriterion: { operator: 'lte', threshold: 100 } },
    (async () => ({ source: 'hertzbeat' as const, resource, monitorId: 5, monitorRevision: '1', status: 'available' as const, truncated: false, metrics: [{ id: 'mysql.threads.connected', status: 'available' as const, unit: '个', coverage: 'observed' as const, series: [{ dimension: null, points: [{ time: intentMs + 200, value: 12 }, { time: intentMs + 400, value: 11 }] }] }] })) as any,
  );
  expect(unauthorizedRetest.conclusion).toBe('insufficient_evidence');
  expect(unauthorizedRetest.gaps).toContain('DISPOSAL_ACTION_NOT_VERIFIED');
  expect((unauthorizedRetest.disposal as any)?.approvalRequestId).toBeNull();
  expect((unauthorizedRetest.disposal as any)?.actualTargetDatabase).toBeNull();

  // 9. Concurrent cross-investigation exclusivity (Round-6 P1 #3): two investigations racing for opA2 bind at most one
  const { investigation: inv2, acceptance: acc2 } = await f.bridge.create(
    f.owner,
    {
      idempotencyKey: randomUUID(), title: 'review_a second episode', goal: 'Second episode', profileId: 'ops', profileVersion: 5,
      resources: [{ ...resource, role: 'primary' }],
      context: { subject: { kind: 'resource', resource }, from, to, externalSource: 'hertzbeat', hertzbeatEventIds: [78] },
    },
    { message: 'Inspect 2', idempotencyKey: randomUUID() },
  );
  const snap2 = { ...snapshot, eventId: 78, members: [{ ...snapshot.members[0], eventId: 78, ruleId: 100 }] };
  await f.rows(
    "INSERT INTO hertzbeat_alert_investigations(source_id,kind,event_id,member_snapshot_hash,owner_id,investigation_id,snapshot) VALUES ('review-r5','alert',78,UNHEX(SHA2('r5-2',256)),101,?,?)",
    [inv2.id, JSON.stringify(snap2)],
  );
  await f.rows(
    "INSERT INTO hertzbeat_alert_occurrences(id,source_id,upstream_id,started_ms,fingerprint_hash,ended_ms,source_status,rule_id,binding_key,checked_ms,seen_generation,verification_pending) VALUES(78,'review-r5',78,?,UNHEX(SHA2('r5-2',256)),?,'resolved',100,UNHEX(SHA2('r5-b2',256)),?,1,0)",
    [now - 120_000, now - 60_000, now],
  );
  const [req2] = await f.rows('SELECT message_id FROM investigation_requests WHERE id=?', [acc2!.requestId]);
  const { run: run2 } = await new AgentRunService(() => f.pool as never).claim(f.owner.userId, inv2.sessionId, req2.message_id, `investigation:${acc2!.requestId}`);
  const b2 = { investigationId: inv2.id, requestId: acc2!.requestId, runId: run2.id };
  const p2 = await f.evidence.put(f.owner, b2, randomUUID(), { source: 'controlled-observation', summary: 'Prior 2', resources: [resource], observedFrom: from, observedTo: to, collectedAt: new Date().toISOString(), raw: { status: 'unconfirmed' } });
  await f.results.put(f.owner, b2, randomUUID(), 0, {
    schemaVersion: 2 as const, subject: { kind: 'resource' as const, resource }, summary: 'Baseline 2',
    facts: [{ statement: 'High threads 2', evidenceIds: [p2.id] }], hypotheses: [], claims: [],
    rootCauseVerification: { status: 'unverified' as const }, unresolvedQuestions: ['Pending'], recommendations: [],
    problemStatus: 'unconfirmed' as const, provenance: { modelVersion: 'not-called', promptVersion: 'fixture', toolVersions: {}, runtimeRunId: run2.id, usageStatus: 'unavailable' as const },
    createdAt: new Date(now - 50_000).toISOString(),
  });
  await f.rows('UPDATE investigation_results SET created_at=? WHERE investigation_id=?', [new Date(now - 50_000), inv2.id]);
  await f.rows("UPDATE agent_runs SET state='completed',finished_at=NOW() WHERE id=?", [run2.id]);
  await f.rows('UPDATE investigations SET active_request_id=NULL WHERE id=?', [inv2.id]);

  const [[v1], [v2]] = await Promise.all([
    f.rows('SELECT version FROM investigations WHERE id=?', [inv.id]),
    f.rows('SELECT version FROM investigations WHERE id=?', [inv2.id]),
  ]);
  const okReader = async () => ({
    source: 'hertzbeat' as const, resource, monitorId: 5, monitorRevision: '1', status: 'available' as const, truncated: false,
    metrics: [{ id: 'mysql.threads.connected', status: 'available' as const, unit: '个', coverage: 'observed' as const, series: [{ dimension: null, points: [{ time: intentMs + 200, value: 12 }, { time: intentMs + 400, value: 11 }] }] }],
  });
  const [r1, r2] = await Promise.all([
    wf.retest(f.owner, inv.id, randomUUID(), { expectedVersion: Number(v1.version), eventId: 77, confirmed: true, from: new Date(intentMs + 100).toISOString(), to: new Date(intentMs + 600).toISOString(), disposalOperationId: opA2, recoveryCriterion: { operator: 'lte', threshold: 100 } }, okReader as any),
    wf.retest(f.owner, inv2.id, randomUUID(), { expectedVersion: Number(v2.version), eventId: 78, confirmed: true, from: new Date(intentMs + 100).toISOString(), to: new Date(intentMs + 600).toISOString(), disposalOperationId: opA2, recoveryCriterion: { operator: 'lte', threshold: 100 } }, okReader as any),
  ]);
  const conclusions = [r1.conclusion, r2.conclusion].sort();
  expect(conclusions).toEqual(['insufficient_evidence', 'recovered']);
  const loser = r1.conclusion === 'insufficient_evidence' ? r1 : r2;
  expect(loser.gaps).toContain('DISPOSAL_ALREADY_BOUND_OTHER_INVESTIGATION');
  expect(loser.evidenceId).toBeNull();
  const [bindingSummary] = await f.rows(
    "SELECT COUNT(*) AS n, COUNT(DISTINCT investigation_id) AS inv_count FROM investigation_disposal_bindings WHERE operation_id = ?",
    [opA2],
  );
  expect(Number(bindingSummary.n)).toBe(1);
  expect(Number(bindingSummary.inv_count)).toBe(1);

  // 10. Round-7 P1-2: Unverified/unauthorized disposal retest attempts must NOT lock recovery criterion;
  //     subsequent rightful owner with stricter criterion succeeds and establishes the lock.
  const { investigation: inv3, acceptance: acc3 } = await f.bridge.create(
    f.owner,
    {
      idempotencyKey: randomUUID(), title: 'review_a criterion lock episode', goal: 'Verify criterion lock requires verified disposal', profileId: 'ops', profileVersion: 5,
      resources: [{ ...resource, role: 'primary' }],
      context: { subject: { kind: 'resource', resource }, from, to, externalSource: 'hertzbeat', hertzbeatEventIds: [79] },
    },
    { message: 'Inspect 3', idempotencyKey: randomUUID() },
  );
  const snap3 = { ...snapshot, eventId: 79, members: [{ ...snapshot.members[0], eventId: 79, ruleId: 101 }] };
  await f.rows(
    "INSERT INTO hertzbeat_alert_investigations(source_id,kind,event_id,member_snapshot_hash,owner_id,investigation_id,snapshot) VALUES ('review-r5','alert',79,UNHEX(SHA2('r5-3',256)),101,?,?)",
    [inv3.id, JSON.stringify(snap3)],
  );
  await f.rows(
    "INSERT INTO hertzbeat_alert_occurrences(id,source_id,upstream_id,started_ms,fingerprint_hash,ended_ms,source_status,rule_id,binding_key,checked_ms,seen_generation,verification_pending) VALUES(79,'review-r5',79,?,UNHEX(SHA2('r5-3',256)),?,'resolved',101,UNHEX(SHA2('r5-b3',256)),?,1,0)",
    [now - 120_000, now - 60_000, now],
  );
  const [req3] = await f.rows('SELECT message_id FROM investigation_requests WHERE id=?', [acc3!.requestId]);
  const { run: run3 } = await new AgentRunService(() => f.pool as never).claim(f.owner.userId, inv3.sessionId, req3.message_id, `investigation:${acc3!.requestId}`);
  const b3 = { investigationId: inv3.id, requestId: acc3!.requestId, runId: run3.id };
  const p3 = await f.evidence.put(f.owner, b3, randomUUID(), { source: 'controlled-observation', summary: 'Prior 3', resources: [resource], observedFrom: from, observedTo: to, collectedAt: new Date().toISOString(), raw: { status: 'unconfirmed' } });
  await f.results.put(f.owner, b3, randomUUID(), 0, {
    schemaVersion: 2 as const, subject: { kind: 'resource' as const, resource }, summary: 'Baseline 3',
    facts: [{ statement: 'High threads 3', evidenceIds: [p3.id] }], hypotheses: [], claims: [],
    rootCauseVerification: { status: 'unverified' as const }, unresolvedQuestions: ['Pending'], recommendations: [],
    problemStatus: 'unconfirmed' as const, provenance: { modelVersion: 'not-called', promptVersion: 'fixture', toolVersions: {}, runtimeRunId: run3.id, usageStatus: 'unavailable' as const },
    createdAt: new Date(now - 50_000).toISOString(),
  });
  await f.rows('UPDATE investigation_results SET created_at=? WHERE investigation_id=?', [new Date(now - 50_000), inv3.id]);
  await f.rows("UPDATE agent_runs SET state='completed',finished_at=NOW() WHERE id=?", [run3.id]);
  await f.rows('UPDATE investigations SET active_request_id=NULL WHERE id=?', [inv3.id]);
  await f.rows("INSERT IGNORE INTO investigation_members(investigation_id,user_id,role,granted_by) VALUES(?,102,'operator',101)", [inv3.id]);

  // Create fresh opA3 owned by actor 101
  const opA3 = randomUUID();
  await f.rows(
    `INSERT INTO operations(id,actor_id,origin,resource_type,resource_id,command_type,risk,idempotency_key,correlation_id,state,finished_at)
     VALUES(?,101,'sql-console','database-instance','101','write','low',?,?, 'succeeded', FROM_UNIXTIME(?))`,
    [opA3, randomUUID(), randomUUID(), Math.floor(baseSecMs / 1000)],
  );
  await f.rows(
    `INSERT INTO approval_requests(id,instance_id,sql_text,sql_hash,risk_level,status,submitted_by,target_database,authorization_source,operation_id)
     VALUES(9104,101,'INSERT INTO review_a.tickets VALUES (32,1,0)',SHA2(?,256),'low','executed',101,'review_a','policy_low_risk',?)`,
    [opA3, opA3],
  );
  await f.rows(
    `INSERT INTO sql_execution_intents(operation_id,approval_request_id,instance_id,target_database,sql_text,reviewer_id,actor_id,state,created_at,updated_at)
     VALUES(?,9104,101,'review_a','INSERT INTO review_a.tickets VALUES (32,1,0)',0,'101','succeeded',FROM_UNIXTIME(?/1000),FROM_UNIXTIME(?/1000))`,
    [opA3, intentMs - 15, intentMs],
  );

  const [v3a] = await f.rows('SELECT version FROM investigations WHERE id=?', [inv3.id]);
  // Step 10a: Unauthorized operator 102 cites opA3 with loose <= 1000 -> rejected & must NOT lock criterion
  const unauthPoison = await wf.retest(
    operatorWithoutApprovalView, inv3.id, randomUUID(),
    { expectedVersion: Number(v3a.version), eventId: 79, confirmed: true, from: new Date(intentMs + 100).toISOString(), to: new Date(intentMs + 600).toISOString(), disposalOperationId: opA3, recoveryCriterion: { operator: 'lte', threshold: 1000 } },
    okReader as any,
  );
  expect(unauthPoison.conclusion).toBe('insufficient_evidence');
  expect(unauthPoison.gaps).toContain('DISPOSAL_ACTION_NOT_VERIFIED');
  expect((unauthPoison.recoveryCriterion as any)?.establishedLock).toBe(false);

  // Step 10b: Typo / nonexistent operationId with <= 1000 -> rejected & must NOT lock criterion
  const [v3b] = await f.rows('SELECT version FROM investigations WHERE id=?', [inv3.id]);
  const typoAttempt = await wf.retest(
    f.owner, inv3.id, randomUUID(),
    { expectedVersion: Number(v3b.version), eventId: 79, confirmed: true, from: new Date(intentMs + 100).toISOString(), to: new Date(intentMs + 600).toISOString(), disposalOperationId: 'nonexistent-op-id', recoveryCriterion: { operator: 'lte', threshold: 1000 } },
    okReader as any,
  );
  expect(typoAttempt.conclusion).toBe('insufficient_evidence');
  expect(typoAttempt.gaps).toContain('DISPOSAL_ACTION_NOT_VERIFIED');
  expect((typoAttempt.recoveryCriterion as any)?.establishedLock).toBe(false);

  // Step 10c: Rightful owner submits stricter <= 100 with opA3 -> SUCCEEDS and establishes lock
  const [v3c] = await f.rows('SELECT version FROM investigations WHERE id=?', [inv3.id]);
  const strictOk = await wf.retest(
    f.owner, inv3.id, randomUUID(),
    { expectedVersion: Number(v3c.version), eventId: 79, confirmed: true, from: new Date(intentMs + 100).toISOString(), to: new Date(intentMs + 600).toISOString(), disposalOperationId: opA3, recoveryCriterion: { operator: 'lte', threshold: 100 } },
    okReader as any,
  );
  expect(strictOk.conclusion).toBe('recovered');
  expect(strictOk.gaps).toEqual([]);
  expect(strictOk.evidenceId).toBeTruthy();
  expect((strictOk.recoveryCriterion as any)?.establishedLock).toBe(true);

  // Step 10d: Subsequent attempt to relax back to <= 1000 IS rejected with RECOVERY_CRITERION_DRIFT
  const [v3d] = await f.rows('SELECT version FROM investigations WHERE id=?', [inv3.id]);
  const relaxRejected = await wf.retest(
    f.owner, inv3.id, randomUUID(),
    { expectedVersion: Number(v3d.version), eventId: 79, confirmed: true, from: new Date(intentMs + 100).toISOString(), to: new Date(intentMs + 600).toISOString(), disposalOperationId: opA3, recoveryCriterion: { operator: 'lte', threshold: 1000 } },
    okReader as any,
  );
  expect(relaxRejected.conclusion).toBe('insufficient_evidence');
  expect(relaxRejected.gaps).toContain('RECOVERY_CRITERION_DRIFT');
  expect(relaxRejected.evidenceId).toBeNull();

  // 11. Round-7 P1-1: Historical conflict quarantine blocks new retest binding with DISPOSAL_BINDING_CONFLICT
  const conflictOp = randomUUID();
  await f.rows(
    `INSERT INTO operations(id,actor_id,origin,resource_type,resource_id,command_type,risk,idempotency_key,correlation_id,state,finished_at)
     VALUES(?,101,'sql-console','database-instance','101','write','low',?,?, 'succeeded', FROM_UNIXTIME(?))`,
    [conflictOp, randomUUID(), randomUUID(), Math.floor(baseSecMs / 1000)],
  );
  await f.rows(
    `INSERT INTO approval_requests(id,instance_id,sql_text,sql_hash,risk_level,status,submitted_by,target_database,authorization_source,operation_id)
     VALUES(9105,101,'INSERT INTO review_a.tickets VALUES (33,1,0)',SHA2(?,256),'low','executed',101,'review_a','policy_low_risk',?)`,
    [conflictOp, conflictOp],
  );
  await f.rows(
    `INSERT INTO sql_execution_intents(operation_id,approval_request_id,instance_id,target_database,sql_text,reviewer_id,actor_id,state,created_at,updated_at)
     VALUES(?,9105,101,'review_a','INSERT INTO review_a.tickets VALUES (33,1,0)',0,'101','succeeded',FROM_UNIXTIME(?/1000),FROM_UNIXTIME(?/1000))`,
    [conflictOp, intentMs - 15, intentMs],
  );
  await f.rows(
    "INSERT INTO investigation_disposal_bindings(operation_id,investigation_id,scope_version,event_id,bound_by,receipt_id,status) VALUES(?,?,?,79,101,NULL,'conflict')",
    [conflictOp, inv3.id, inv3.scopeVersion],
  );
  const wfAfterConflict = await wf.read(f.owner, inv3.id);
  expect(wfAfterConflict.disposalCandidates.some(c => c.operationId === conflictOp)).toBe(false);
  const [v3e] = await f.rows('SELECT version FROM investigations WHERE id=?', [inv3.id]);
  const conflictRetest = await wf.retest(
    f.owner, inv3.id, randomUUID(),
    { expectedVersion: Number(v3e.version), eventId: 79, confirmed: true, from: new Date(intentMs + 100).toISOString(), to: new Date(intentMs + 600).toISOString(), disposalOperationId: conflictOp, recoveryCriterion: { operator: 'lte', threshold: 100 } },
    okReader as any,
  );
  expect(conflictRetest.conclusion).toBe('insufficient_evidence');
  expect(conflictRetest.gaps).toContain('DISPOSAL_BINDING_CONFLICT');
  expect(conflictRetest.evidenceId).toBeNull();
 }, 60_000);
});
