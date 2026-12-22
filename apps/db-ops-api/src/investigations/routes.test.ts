import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { buildLastRequestReconciliation, registerInvestigationRoutes } from './routes.js';
import Fastify, { type FastifyInstance } from 'fastify';
import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbConnection } from '../db-connection.js';
import { MigrationRunner } from '../migrations/runner.js';
import { ActorContextService, signAccessToken, type ActorContext } from '../auth/actor-context.js';
import { createVerifyToken } from '../auth-middleware.js';
import { INVESTIGATION_SERVICE_PASSWORD } from '../auth/investigation-service-identity.js';
import { ChatDatabaseService } from '../chat-database-service.js';
import { InvestigationAuthorization, provisionInvestigationServiceIdentity, type AuthorityExecutor } from './authorization.js';
import { InvestigationSessionBridge } from './session-bridge.js';
import type { InvestigationRecord, InvestigationResource } from './store.js';
import { AgentRunService } from '../adapter/agent-run-service.js';

const port = Number(process.env.AUTH_TEST_MYSQL_PORT ?? process.env.REPORT_TEST_MYSQL_PORT);
describe.skipIf(!port)('T02-C real investigation HTTP/JWT/MySQL', () => {
  const database = `t02c_${process.pid}_${randomUUID().replaceAll('-', '')}`;
  const secret = randomUUID();
  let admin: Pool;
  let pool: Pool;
  let contexts: ActorContextService;
  let authorization: InvestigationAuthorization;
  let bridge: InvestigationSessionBridge;
  let chat: ChatDatabaseService;
  let owner: ActorContext;
  let member: ActorContext;
  let service: ActorContext;
  let serviceId: number;
  let roleId: number;
  let app: FastifyInstance;
  let headers: { authorization: string };
  let address: string;
  let blockedTool: string | undefined;
  const resources: InvestigationResource[] = [{ type: 'instance', id: 101, role: 'primary' },
    { type: 'server', id: 201, role: 'related' }, { type: 'network_device', id: 301, role: 'related' }];
  const create = () => ({ title: 'Protected latency', goal: 'Investigate read-only', profileId: 'ops' as const, profileVersion: 1, resources });
  const payload = () => ({ title: 'Protected latency', goal: 'Investigate read-only', profileId: 'ops',
    subject: { kind: 'resource', resource: { type: 'instance', id: 101 } }, resourceRefs: resources });
  const post = (key = 'create-key', body = payload(), auth = headers) => app.inject({ method: 'POST', url: '/api/investigations', headers: { ...auth, 'idempotency-key': key }, payload: body });
  const runs = (id: string, key: string, expectedVersion = 2, message = 'Follow-up', auth = headers) => app.inject({ method: 'POST', url: `/api/investigations/${id}/runs`, headers: { ...auth, 'idempotency-key': key }, payload: { expectedVersion, message } });
  const idle = async (id: string) => {
    const [requests] = await pool.execute<RowDataPacket[]>('SELECT job_id FROM investigation_requests WHERE investigation_id = ?', [id]);
    for (const request of requests) await pool.execute("UPDATE workflow_jobs SET state = 'completed' WHERE id = ?", [request.job_id]);
    await pool.execute('UPDATE investigations SET active_request_id = NULL WHERE id = ?', [id]);
  };
  const all = async (table: string) => (await pool.query<RowDataPacket[]>(`SELECT * FROM ${table}`))[0];
  const withConnection = async <T>(work: (c: AuthorityExecutor) => Promise<T>): Promise<T> => {
    const connection = await pool.getConnection();
    try { await connection.beginTransaction(); const result = await work(connection as unknown as AuthorityExecutor); await connection.commit(); return result; }
    catch (error) { await connection.rollback(); throw error; }
    finally { connection.release(); }
  };

  beforeAll(async () => {
    const options = { host: '127.0.0.1', port, user: 'root', timezone: 'Z',
      password: process.env.AUTH_TEST_MYSQL_PASSWORD ?? process.env.REPORT_TEST_MYSQL_PASSWORD ?? '' };
    admin = mysql.createPool(options);
    await admin.query(`CREATE DATABASE ${database}`);
    pool = mysql.createPool({ ...options, database, connectionLimit: 12 });
    await new MigrationRunner(pool).run();
    await pool.execute("INSERT INTO users (id, username, password_hash) VALUES (101, 't03-owner', 'not-a-login-hash'), (102, 't03-member', 'not-a-login-hash')");
    serviceId = await withConnection(c => provisionInvestigationServiceIdentity(c, 'ops-test'));
    const [role] = await pool.execute<mysql.ResultSetHeader>("INSERT INTO roles (name) VALUES ('t03-diagnostic')");
    roleId = Number(role.insertId);
    await pool.execute(`INSERT INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions
      WHERE code IN ('chat:view','instance:view','metric:view','alert:view','servers:view','network_devices:view','config:view')`, [roleId]);
    await pool.execute("INSERT INTO database_instances (id, name, host, port, username, password_encrypted) VALUES (101, 'test-instance', 'fixture.invalid', 3306, 'fixture', 'unused'), (103, 'outside-instance', 'other.invalid', 3306, 'fixture', 'unused')");
    await pool.execute("INSERT INTO servers (id, label, host, os_type, credential_type, credential_encrypted) VALUES (201, 'test-server', 'server.invalid', 'Other', 'password', 'unused')");
    await pool.execute("INSERT INTO network_devices (id, name, host) VALUES (301, 'test-network', 'network.invalid')");
    contexts = new ActorContextService(() => pool as unknown as ReturnType<NonNullable<ConstructorParameters<typeof ActorContextService>[0]>>);
    authorization = new InvestigationAuthorization(contexts, name => name !== blockedTool);
    bridge = new InvestigationSessionBridge(() => pool, authorization);
    chat = new ChatDatabaseService(() => pool, authorization);
    app = Fastify();
    app.addHook('preHandler', createVerifyToken(secret, contexts));
    await registerInvestigationRoutes(app, createVerifyToken(secret, contexts), bridge);
    address = await app.listen({ host: '127.0.0.1', port: 0 });
  }, 120_000);

  beforeEach(async () => {
    await pool.query('DROP TRIGGER IF EXISTS inject_bridge_failure');
    for (const table of ['investigation_results','investigation_evidence','investigation_stream_events','investigation_stream_heads','investigation_observed_sources','investigation_admission_keys', 'investigation_requests', 'investigation_members', 'investigation_resources', 'investigations',
      'chat_session_shares', 'chat_messages', 'chat_sessions', 'workflow_jobs', 'outbox_events', 'agent_runs', 'refresh_tokens']) await pool.query(`DELETE FROM ${table}`);
    await pool.execute("UPDATE users SET status = 'active', session_version = 1 WHERE id IN (101, 102, ?)", [serviceId]);
    await pool.execute("UPDATE users SET username = 'slide-investigation-ops-test', password_hash = ? WHERE id = ?", [INVESTIGATION_SERVICE_PASSWORD, serviceId]);
    await pool.execute('INSERT IGNORE INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE code IN (\'chat:view\',\'instance:view\',\'metric:view\',\'alert:view\',\'servers:view\',\'network_devices:view\',\'config:view\')', [roleId]);
    await pool.execute('DELETE FROM user_roles WHERE user_id IN (101, 102, ?)', [serviceId]);
    await pool.execute('DELETE FROM instance_permissions WHERE user_id IN (101, 102, ?)', [serviceId]);
    for (const id of [101, 102, serviceId]) {
      await pool.execute('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)', [id, roleId]);
      await pool.execute("INSERT INTO instance_permissions (user_id, instance_id, access_level) VALUES (?, 101, 'read-only'), (?, 103, 'read-only')", [id, id]);
    }
    blockedTool = undefined;
    owner = await contexts.loadActiveActor(101);
    member = await contexts.loadActiveActor(102);
    service = { ...await withConnection(c => contexts.loadInvestigationActorFrom(c, serviceId, 'service', 1)),
      resourceBoundary: { instanceIds: [101], serverIds: [201], networkDeviceIds: [301] } };
    headers = { authorization: `Bearer ${signAccessToken(owner, secret)}` };
  });

  afterAll(async () => {
    await app?.close(); await pool?.end();
    if (admin) { await admin.query(`DROP DATABASE IF EXISTS ${database}`); await admin.end(); }
  });

  // Full formal migration inspection plus real TCP CRUD can exceed the unit
  // default under concurrent isolated-MySQL CI load; retain a finite SQL/E2E deadline.
  it('real TCP HTTP preserves CRUD/context after reopening the database connection and migration rerun', async () => {
    const command = { ...payload(), from: '2026-10-12T01:00:00Z', to: '2026-10-12T01:30:00Z' };
    const response = await fetch(`${address}/api/investigations`, { method: 'POST', headers: { ...headers, 'content-type':'application/json', 'idempotency-key':'tcp-key' }, body: JSON.stringify(command) });
    expect(response.status).toBe(202); const accepted = await response.json() as { id: string; requestId: string };
    await new MigrationRunner(pool).run();
    const ledger=(await pool.query<RowDataPacket[]>("SELECT status FROM app_schema_migrations WHERE migration_id='113_investigation_create_keys.sql'"))[0];
    expect(ledger).toEqual([expect.objectContaining({status:'completed'})]);
    const patch=await fetch(`${address}/api/investigations/${accepted.id}`,{method:'PATCH',headers:{...headers,'content-type':'application/json'},body:JSON.stringify({expectedVersion:2,title:'TCP updated'})});
    expect(patch.status).toBe(200);
    const detail=await fetch(`${address}/api/investigations/${accepted.id}`,{headers}); expect(detail.headers.get('cache-control')).toContain('no-store');
    const record=await detail.json() as InvestigationRecord; expect(record).toMatchObject({ title:'TCP updated',version:3,context:{subject:command.subject,from:command.from,to:command.to},derivedRunState:'queued',latestResult:null });
    expect((await all('investigation_requests'))[0].request_snapshot.context).toEqual(record.context);
    const replay=await post('tcp-key',command as never); expect(replay.statusCode).toBe(202); expect(replay.json()).toEqual(accepted);
    const query=await fetch(`${address}/api/investigations?query=TCP`,{headers}); expect((await query.json() as { authorizedCounts: { total: number } }).authorizedCounts.total).toBe(1);
    const connection=await pool.getConnection(); try { const [rows]=await connection.execute<RowDataPacket[]>('SELECT title FROM investigations WHERE id=?',[accepted.id]); expect(rows[0].title).toBe('TCP updated'); } finally { connection.release(); }
  }, 30_000);

  it('a queued follow-up does not inherit the previous Run terminal state', async () => {
    const accepted = (await post()).json();
    const request = (await all('investigation_requests'))[0];
    const { run } = await new AgentRunService(() => pool as never).claim(owner.userId, accepted.sessionId,
      request.message_id, `investigation:${request.id}`);
    await pool.query("UPDATE agent_runs SET state = 'completed', finished_at = NOW(3) WHERE id = ?", [run.id]);
    await idle(accepted.id);
    const followUp = await runs(accepted.id, 'next-run');
    expect(followUp.statusCode).toBe(202);
    const detail = await app.inject({ url: `/api/investigations/${accepted.id}`, headers });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({ derivedRunState: 'queued', activeRequestId: followUp.json().requestId });
  });

  it('create retry and original request retry share the actor/key-first lock order', async () => {
    const accepted=(await post()).json();
    const responses=await Promise.all(Array.from({length:100},(_,i)=>i%2?post():runs(accepted.id,'create-key',1,payload().goal)));
    expect(responses.map(r=>r.statusCode)).toEqual(Array(100).fill(202));
    expect(new Set(responses.map(r=>r.body)).size).toBe(1);
    expect(await all('investigation_requests')).toHaveLength(1); expect(await all('chat_messages')).toHaveLength(1);
  });

  it.each(['investigation_requests','chat_messages','workflow_jobs','outbox_events'])('follow-up failure at %s leaves the existing investigation/session unchanged', async table=>{
    const accepted=(await post()).json(); await idle(accepted.id);
    await pool.query(`CREATE TRIGGER inject_bridge_failure BEFORE INSERT ON ${table} FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='FAIL'`);
    expect((await runs(accepted.id,'retry-run')).statusCode).toBe(503);
    for(const name of ['investigations','chat_sessions','chat_messages','investigation_requests','workflow_jobs','outbox_events']) expect(await all(name)).toHaveLength(1);
    expect((await all('investigations'))[0]).toMatchObject({version:2,active_request_id:null});
    await pool.query('DROP TRIGGER inject_bridge_failure'); expect((await runs(accepted.id,'retry-run')).statusCode).toBe(202);
  });

  it('cancel SQL failure rolls back the intent/job/active pointer together',async()=>{
    const accepted=(await post()).json();
    await pool.query("CREATE TRIGGER inject_bridge_failure BEFORE UPDATE ON workflow_jobs FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='FAIL'");
    expect((await app.inject({method:'POST',url:`/api/investigations/${accepted.id}/requests/${accepted.requestId}/cancel`,headers})).statusCode).toBe(503);
    expect((await all('investigation_requests'))[0].cancel_requested_at).toBeNull(); expect((await all('workflow_jobs'))[0].state).toBe('queued');
    expect((await all('investigations'))[0].active_request_id).toBe(accepted.requestId);
  });

  it('100 concurrent create retries return one investigation/Session/message/request/job/outbox', async () => {
    const responses = await Promise.all(Array.from({ length: 100 }, () => post()));
    expect(responses.map(r => r.statusCode)).toEqual(Array(100).fill(202));
    expect(new Set(responses.map(r => r.body)).size).toBe(1);
    for (const table of ['investigations','investigation_create_keys','chat_sessions','chat_messages','investigation_requests','workflow_jobs','outbox_events']) expect(await all(table)).toHaveLength(1);
    const accepted = responses[0].json();
    const reordered = { ...payload(), resourceRefs: [...resources].reverse().map(ref => ({ id: ref.id, role: ref.role, type: ref.type })),
      subject: { resource: { id: 101, type: 'instance' }, kind: 'resource' } };
    expect((await post('create-key', reordered as never)).json()).toEqual(accepted);
    expect(accepted).toMatchObject({ id: accepted.investigationId, version: 2 });
    const request = (await all('investigation_requests'))[0];
    expect(request.message_id).toBe((await all('chat_messages'))[0].message_id);
    expect(request.request_snapshot.authority).toMatchObject({ actor: { id: 101, kind: 'user' }, profileId: 'ops' });
    expect(request.request_snapshot.authority.permissions).not.toContain('*');
    expect((await post('create-key', { ...payload(), goal: 'different' })).statusCode).toBe(409);
    await idle(accepted.id);
    expect((await app.inject({ method: 'PATCH', url: `/api/investigations/${accepted.id}`, headers, payload: { expectedVersion: 2, title: 'Updated' } })).statusCode).toBe(200);
    expect((await post()).json()).toEqual(accepted);
    const restarted = new InvestigationSessionBridge(() => pool, authorization);
    expect((await restarted.storeFor(owner).detail({ kind: 'user', id: 101 }, accepted.id)).title).toBe('Updated');
  });

  it('100 same-key HTTP requests append once; different keys compete for one active Session request', async () => {
    const { id } = (await post()).json(); await idle(id);
    const responses = await Promise.all(Array.from({ length: 100 }, () => runs(id, 'follow-key')));
    expect(responses.map(r => r.statusCode)).toEqual(Array(100).fill(202));
    expect(new Set(responses.map(r => r.body)).size).toBe(1);
    expect(await all('chat_messages')).toHaveLength(2);
    expect((await runs(id, 'follow-key', 2, 'changed')).json()).toMatchObject({ error: 'IDEMPOTENCY_PAYLOAD_MISMATCH' });
    await idle(id);
    const competition = await Promise.all(Array.from({ length: 100 }, (_, i) => runs(id, `different-${i}`, 3)));
    expect(competition.filter(r => r.statusCode === 202)).toHaveLength(1);
    expect(competition.filter(r => r.statusCode === 409)).toHaveLength(99);
    for (const table of ['investigation_requests','workflow_jobs','outbox_events','chat_messages']) expect(await all(table)).toHaveLength(3);
  });

  it.each(['chat_sessions','investigations','investigation_resources','investigation_requests','chat_messages','workflow_jobs','outbox_events','investigation_create_keys'])('create failure at %s rolls back every owned row, then same-key retry succeeds', async table => {
    await pool.query(`CREATE TRIGGER inject_bridge_failure BEFORE INSERT ON ${table} FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'injected-private-error'`);
    const response = await post(); expect(response.statusCode).toBe(503); expect(response.body).not.toContain('private-error');
    for (const name of ['investigations','investigation_resources','investigation_create_keys','investigation_admission_keys','chat_sessions','chat_messages','investigation_requests','workflow_jobs','outbox_events']) expect(await all(name)).toHaveLength(0);
    await pool.query('DROP TRIGGER inject_bridge_failure'); expect((await post()).statusCode).toBe(202);
  });

  it('authorization precedes list filters/count/limit and cursor stays bound to filters', async () => {
    const visible = (await post('visible')).json();
    const hiddenHeaders = { authorization: `Bearer ${signAccessToken(member, secret)}` };
    await post('hidden', payload(), hiddenHeaders);
    const extra = (await post('extra')).json();
    const response = await app.inject({ url: '/api/investigations?limit=1&state=open&profile=ops&resource=instance:101', headers });
    expect(response.statusCode).toBe(200); const page = response.json();
    expect(page.authorizedCounts.total).toBe(2); expect(page.items).toHaveLength(1);
    const next = await app.inject({ url: `/api/investigations?limit=1&state=open&profile=ops&resource=instance:101&cursor=${page.nextCursor}`, headers });
    expect(next.json().items).toHaveLength(1);
    expect(new Set([...page.items, ...next.json().items].map((x: {id:string}) => x.id))).toEqual(new Set([visible.id,extra.id]));
    expect((await app.inject({ url: `/api/investigations?cursor=${page.nextCursor}`, headers })).statusCode).toBe(400);
    expect((await app.inject({ url: '/api/investigations?query=missing', headers })).json().authorizedCounts.total).toBe(0);
  });

  it('viewer cannot continue/cancel/patch; plain read share confers no investigation or append access', async () => {
    const accepted = (await post()).json();
    await pool.execute("INSERT INTO investigation_members (investigation_id,user_id,role,granted_by) VALUES (?,102,'viewer',101)", [accepted.id]);
    const auth = { authorization: `Bearer ${signAccessToken(member, secret)}` };
    expect((await app.inject({ url: `/api/investigations/${accepted.id}`, headers: auth })).statusCode).toBe(200);
    expect((await runs(accepted.id,'viewer-key',2,'no',auth)).statusCode).toBe(403);
    expect((await app.inject({ method:'POST',url:`/api/investigations/${accepted.id}/requests/${accepted.requestId}/cancel`,headers:auth })).statusCode).toBe(403);
    expect((await app.inject({ method:'PATCH',url:`/api/investigations/${accepted.id}`,headers:auth,payload:{expectedVersion:2,title:'no'} })).statusCode).toBe(403);
    await pool.execute('DELETE FROM investigation_members');
    await pool.execute("INSERT INTO chat_session_shares (session_id,recipient_user_id,permission,granted_by) VALUES (?,102,'read',101)",[accepted.sessionId]);
    expect((await app.inject({url:`/api/investigations/${accepted.id}/messages`,headers:auth})).statusCode).toBe(404);
    expect((await runs(accepted.id,'share-key',2,'no',auth)).statusCode).toBe(404);
  });

  it.each(['instance','server','network_device'])('same JWT loses every HTTP view/write/retry after %s scope revocation', async type => {
    const accepted=(await post()).json();
    if(type==='instance') await pool.execute('DELETE FROM instance_permissions WHERE user_id=101 AND instance_id=101');
    else await pool.execute('DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE rp.role_id=? AND p.code=?',[roleId,type==='server'?'servers:view':'network_devices:view']);
    for(const url of [`/api/investigations/${accepted.id}`,`/api/investigations/${accepted.id}/messages`]) expect((await app.inject({url,headers})).statusCode).toBe(404);
    expect((await app.inject({url:'/api/investigations?limit=1',headers})).json().authorizedCounts.total).toBe(0);
    expect((await post()).statusCode).toBe(404); expect((await runs(accepted.id,'revoked')).statusCode).toBe(404);
    expect((await app.inject({method:'PATCH',url:`/api/investigations/${accepted.id}`,headers,payload:{expectedVersion:2,title:'no'}})).statusCode).toBe(404);
    expect(await all('chat_messages')).toHaveLength(1);
  });

  it('System needs config scope and service identity cannot obtain interactive access', async () => {
    const system={title:'System',goal:'Inspect',profileId:'system',subject:{kind:'platform',component:'api'},resourceRefs:[]};
    expect((await post('system',system as never)).statusCode).toBe(202);
    await pool.execute("DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE rp.role_id=? AND p.code='config:view'",[roleId]);
    expect((await post('system',system as never)).statusCode).toBe(404);
    const token=jwt.sign({userId:serviceId,username:'admin',sessionVersion:1,permissions:['*'],roles:['admin']},secret,{algorithm:'HS256'});
    expect((await app.inject({url:'/api/investigations',headers:{authorization:`Bearer ${token}`}})).statusCode).toBe(401);
    const automatic=(await bridge.create(service,create())).investigation;
    await pool.execute("INSERT INTO investigation_members (investigation_id,user_id,role,granted_by) VALUES (?,102,'operator',?)",[automatic.id,serviceId]);
    const auth={authorization:`Bearer ${signAccessToken(member,secret)}`};
    expect((await runs(automatic.id,'operator',1,'continue',auth)).statusCode).toBe(202);
    expect((await all('chat_sessions')).find(r=>r.session_id===automatic.sessionId)?.user_id).toBe(serviceId);
  });

  it('conversion retains original message IDs and distinguishes a running Chat from an already linked session', async () => {
    const original=await chat.createSession(owner); await chat.addMessage(owner,original.session_id,{messageId:'original-id',role:'user',content:'Original'});
    await chat.grantSessionShare(owner,original.session_id,102,'read');
    const auth={authorization:`Bearer ${signAccessToken(member,secret)}`};
    expect((await post('share-convert',{...payload(),sessionId:original.session_id} as never,auth)).statusCode).toBe(404);
    const runId=randomUUID(); await pool.execute("INSERT INTO agent_runs (id,actor_id,session_id,message_id,idempotency_key,state,expires_at) VALUES (?,101,?,'m','k','running',DATE_ADD(NOW(),INTERVAL 1 DAY))",[runId,original.session_id]);
    const running=await post('convert',{...payload(),sessionId:original.session_id} as never);
    expect(running.statusCode).toBe(409);
    expect(running.json()).toEqual({error:'INVESTIGATION_ACTIVE_REQUEST'});
    await pool.execute("UPDATE agent_runs SET state='completed' WHERE id=?",[runId]);
    const converted=await post('convert',{...payload(),sessionId:original.session_id} as never); expect(converted.statusCode).toBe(202);
    expect(converted.json().sessionId).toBe(original.session_id); expect((await post('convert',{...payload(),sessionId:original.session_id} as never)).json()).toEqual(converted.json());
    const duplicate=await post('another-conversion',{...payload(),sessionId:original.session_id} as never);
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json()).toEqual({error:'INVESTIGATION_SESSION_ALREADY_LINKED'});
    expect((await all('investigations')).filter(row=>row.session_id===original.session_id)).toHaveLength(1);
    expect((await all('chat_messages')).map(r=>r.message_id).filter(id=>id==='original-id')).toHaveLength(1);
  });

  it('PATCH version competition yields one success and one409; goal and archive are locked while active', async () => {
    const {id}=(await post()).json();
    for(const patch of [{goal:'new'},{lifecycle:'archived'}]) expect((await app.inject({method:'PATCH',url:`/api/investigations/${id}`,headers,payload:{expectedVersion:2,...patch}})).statusCode).toBe(409);
    await idle(id);
    const responses=await Promise.all(['one','two'].map(title=>app.inject({method:'PATCH',url:`/api/investigations/${id}`,headers,payload:{expectedVersion:2,title}})));
    expect(responses.map(r=>r.statusCode).sort()).toEqual([200,409]);
    const detail=(await app.inject({url:`/api/investigations/${id}`,headers})).json(); expect(detail.version).toBe(3);
  });

  it('queued cancellation records intent and terminal job atomically; repeat is safe', async () => {
    const accepted=(await post()).json();
    const cancel=()=>app.inject({method:'POST',url:`/api/investigations/${accepted.id}/requests/${accepted.requestId}/cancel`,headers});
    expect((await cancel()).statusCode).toBe(202); expect((await cancel()).statusCode).toBe(202);
    expect((await all('workflow_jobs'))[0].state).toBe('cancelled'); expect((await all('investigation_requests'))[0].cancel_requested_at).not.toBeNull();
    expect((await all('investigations'))[0].active_request_id).toBeNull();
  });

  it('running cancellation persists intent without fabricating Run terminal or freeing active request', async () => {
    const accepted=(await post()).json(); await pool.execute("UPDATE workflow_jobs SET state='running' WHERE id=?",[accepted.jobId]);
    expect((await app.inject({method:'POST',url:`/api/investigations/${accepted.id}/requests/${accepted.requestId}/cancel`,headers})).statusCode).toBe(202);
    expect((await all('workflow_jobs'))[0].state).toBe('running'); expect((await all('investigations'))[0].active_request_id).toBe(accepted.requestId);
    expect((await runs(accepted.id,'next')).statusCode).toBe(409);
  });

  it.each([{actor:{id:1}},{permissions:['*']},{profileVersion:999},{goal:' '},{subject:{kind:'platform',component:'api'}},{from:'2026-01-02T00:00:00Z',to:'2026-01-01T00:00:00Z'},{resourceRefs:Array(21).fill(resources[0])}])('rejects invalid or authority-bearing create %j without allocation', async fields=>{
    expect((await post('invalid',{...payload(),...fields} as never)).statusCode).toBeGreaterThanOrEqual(400);
    expect(await all('investigations')).toHaveLength(0);
  });

  it('requires JWT and idempotency header; response never contains private SQL error', async () => {
    expect((await app.inject({url:'/api/investigations'})).statusCode).toBe(401);
    expect((await app.inject({method:'POST',url:'/api/investigations',headers,payload:payload()})).statusCode).toBe(400);
  });

  it('GET /api/investigations returns derivedRunState matching GET /api/investigations/:id across states (#1162)', async () => {
    const queued = (await post('list-state-queued')).json();
    const completed = (await post('list-state-completed')).json();
    const failed = (await post('list-state-failed')).json();
    const unknown = (await post('list-state-unknown')).json();
    const draft = (await bridge.create(owner, { ...create(), title: 'No run draft', idempotencyKey: 'list-state-draft' })).investigation;

    const attachRun = async (invId: string, requestId: string, state: string, resultJson: unknown = null) => {
      const [invRows] = await pool.execute<RowDataPacket[]>('SELECT session_id FROM investigations WHERE id = ?', [invId]);
      const [reqRows] = await pool.execute<RowDataPacket[]>('SELECT message_id, actor_id FROM investigation_requests WHERE id = ?', [requestId]);
      await pool.execute(
        `INSERT INTO agent_runs (id, actor_id, session_id, message_id, idempotency_key, state, result_json, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL 1 DAY))`,
        [randomUUID(), reqRows[0].actor_id, invRows[0].session_id, reqRows[0].message_id, `investigation:${requestId}`, state, resultJson ? JSON.stringify(resultJson) : null],
      );
      await idle(invId);
    };
    await attachRun(completed.id, completed.requestId, 'completed');
    await attachRun(failed.id, failed.requestId, 'failed');
    await attachRun(unknown.id, unknown.requestId, 'partial', { resolution: { kind: 'outcome_unknown', reasonCode: 'PROVIDER_UNKNOWN' } });

    const listResp = await app.inject({ method: 'GET', url: '/api/investigations?limit=20', headers });
    expect(listResp.statusCode).toBe(200);
    const byId = new Map<string, any>(listResp.json().items.map((item: any) => [item.id, item]));
    for (const [id, expected] of [
      [queued.id, 'queued'],
      [completed.id, 'completed'],
      [failed.id, 'failed'],
      [unknown.id, 'unknown'],
      [draft.id, null],
    ] as const) {
      const detailResp = await app.inject({ method: 'GET', url: `/api/investigations/${id}`, headers });
      expect(detailResp.statusCode).toBe(200);
      expect(detailResp.json().derivedRunState).toBe(expected);
      expect(byId.get(id)?.derivedRunState).toBe(expected);
    }
  });
});

describe('GET /api/investigations/:id lastRequestReconciliation (#1257)', () => {
  const investigationId = '12345678-1234-4234-a234-123456781234';
  const governanceActor: ActorContext = {
    userId: 7,
    username: 'ops-admin',
    roles: ['admin'],
    sessionVersion: 1,
    requestId: 'reconciliation-test',
    permissions: ['chat:view', 'ai:view', 'config:manage'],
    instanceScopes: {},
  };
  let unitApp: FastifyInstance | undefined;

  afterEach(async () => {
    await unitApp?.close();
    unitApp = undefined;
    vi.restoreAllMocks();
  });

  async function readDetail(options: {
    activeRequestId: string | null;
    runs: Array<{ requestId: string; runId: string; state: string; resolution: 'known' | 'outcome_unknown' }>;
    agentRunsByKey: Record<string, { id: string; state: string; result_json: unknown }>;
  }) {
    const execute = vi.fn(async (sql: string, values: unknown[]) => {
      if (sql.includes('FROM agent_runs')) {
        const key = String(values[0] ?? '');
        const row = options.agentRunsByKey[key];
        return [row ? [row] : []];
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute } as never);
    const bridge = {
      storeFor: () => ({
        detail: async () => ({
          id: investigationId,
          sessionId: 'sess-1257',
          title: 'Active investigation',
          goal: 'Check MySQL latency',
          profileId: 'ops',
          profileVersion: 5,
          scopeVersion: 'scope-1',
          lifecycle: 'open',
          problemStatus: 'unconfirmed',
          version: 2,
          owner: { kind: 'user', id: 7 },
          resources: [{ type: 'instance', id: 101, role: 'primary' }],
          activeRequestId: options.activeRequestId,
          context: { entry: { sourceEventIds: [], returnTo: '/workbench' } },
          createdAt: new Date('2026-12-22T00:00:00.000Z'),
          updatedAt: new Date('2026-12-22T00:01:00.000Z'),
        }),
      }),
      workflowService: () => ({ canOperate: async () => true }),
    };
    const observation = {
      stream: { snapshot: async () => ({ runs: options.runs, watermark: 1 }) },
      results: { list: async () => ({ items: [] }) },
      evidence: {},
    };
    unitApp = Fastify();
    await registerInvestigationRoutes(
      unitApp,
      async request => { Object.assign(request, { user: governanceActor }); },
      bridge as unknown as InvestigationSessionBridge,
      observation as never,
      { read: async () => null } as never,
    );
    const response = await unitApp.inject({ method: 'GET', url: `/api/investigations/${investigationId}` });
    return { response, execute };
  }

  it('does not mark active running request with in-flight provider call as outcome_unknown', async () => {
    const reqId = '11111111-1111-4111-8111-111111111111';
    const { response } = await readDetail({
      activeRequestId: reqId,
      runs: [{ requestId: reqId, runId: 'run-live-1', state: 'running', resolution: 'known' }],
      agentRunsByKey: {
        [`investigation:${reqId}`]: {
          id: 'run-live-1',
          state: 'running',
          result_json: {
            investigationExecution: {
              usageUnknown: false,
              provider: { id: 'prov-1', sourceRequestId: 'src-prov-1', status: 'sent' },
              usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
              tools: {},
            },
          },
        },
      },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.derivedRunState).toBe('running');
    expect(body.lastRequestReconciliation).toMatchObject({
      requestId: reqId,
      runId: 'run-live-1',
      state: 'running',
      resolution: null,
      pendingOperationId: 'src-prov-1',
      usageStatus: 'unavailable',
    });
  });

  it('does not mark active running or queued request with running tool as outcome_unknown', async () => {
    const reqId = '22222222-2222-4222-8222-222222222222';
    const { response } = await readDetail({
      activeRequestId: reqId,
      runs: [{ requestId: reqId, runId: 'run-tool-1', state: 'running', resolution: 'known' }],
      agentRunsByKey: {
        [`investigation:${reqId}`]: {
          id: 'run-tool-1',
          state: 'running',
          result_json: {
            investigationExecution: {
              usageUnknown: false,
              provider: null,
              usage: { inputTokens: 900, cachedInputTokens: 100, outputTokens: 150 },
              tools: { tc1: { name: 'read_mysql_activity', status: 'running' } },
            },
          },
        },
      },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().lastRequestReconciliation).toMatchObject({
      requestId: reqId,
      state: 'running',
      resolution: null,
      usageStatus: 'partial',
    });

    const queuedRec = buildLastRequestReconciliation(reqId, {
      id: 'run-queued-1',
      state: 'queued',
      result_json: {
        investigationExecution: {
          usageUnknown: false,
          provider: { id: 'prov-q', status: 'sent' },
          tools: { tc1: { status: 'running' } },
        },
      },
    }, { activeRequestId: reqId });
    expect(queuedRec.resolution).toBeNull();

    const defaultFailClosedRec = buildLastRequestReconciliation(reqId, {
      id: 'run-queued-1',
      state: 'running',
      result_json: {
        investigationExecution: {
          usageUnknown: false,
          provider: { id: 'prov-q', status: 'sent' },
          tools: {},
        },
      },
    });
    expect(defaultFailClosedRec.resolution).toBe('outcome_unknown');
  });

  it('returns fail-closed outcome_unknown for cancelled-retry orphan running run when activeRequestId is null (#1257)', async () => {
    const reqId = '66666666-6666-4666-8666-666666666666';
    const { response } = await readDetail({
      activeRequestId: null,
      runs: [{ requestId: reqId, runId: 'run-orphan-1', state: 'running', resolution: 'known' }],
      agentRunsByKey: {
        [`investigation:${reqId}`]: {
          id: 'run-orphan-1',
          state: 'running',
          result_json: {
            investigationExecution: {
              usageUnknown: false,
              provider: { id: 'prov-orphan', sourceRequestId: 'src-orphan-1', status: 'sent' },
              usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
              tools: {},
            },
          },
        },
      },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.activeRequestId).toBeNull();
    expect(body.derivedRunState).toBe('running');
    expect(body.lastRequestReconciliation).toMatchObject({
      requestId: reqId,
      runId: 'run-orphan-1',
      state: 'running',
      resolution: 'outcome_unknown',
      pendingOperationId: 'src-orphan-1',
      usageStatus: 'unavailable',
    });

    const mismatchedPointer = buildLastRequestReconciliation(reqId, {
      id: 'run-orphan-1',
      state: 'running',
      result_json: {
        investigationExecution: {
          usageUnknown: false,
          provider: { id: 'prov-orphan', status: 'sent' },
          tools: {},
        },
      },
    }, { activeRequestId: '77777777-7777-4777-8777-777777777777' });
    expect(mismatchedPointer.resolution).toBe('outcome_unknown');
  });

  it('targets activeRequestId on queued follow-up without leaking prior run reconciliation', async () => {
    const oldReqId = '33333333-3333-4333-8333-333333333333';
    const nextReqId = '44444444-4444-4444-8444-444444444444';
    const { response, execute } = await readDetail({
      activeRequestId: nextReqId,
      runs: [{ requestId: oldReqId, runId: 'run-old', state: 'completed', resolution: 'known' }],
      agentRunsByKey: {
        [`investigation:${oldReqId}`]: {
          id: 'run-old',
          state: 'completed',
          result_json: { resolution: { kind: 'completed' }, investigationExecution: { usageUnknown: false, provider: null, tools: {} } },
        },
      },
    });
    expect(response.statusCode).toBe(200);
    expect(execute).toHaveBeenCalledWith(expect.stringContaining('FROM agent_runs'), [`investigation:${nextReqId}`]);
    expect(response.json().derivedRunState).toBe('queued');
    expect(response.json().lastRequestReconciliation).toBeUndefined();
  });

  it.each(['failed', 'partial', 'aborted', 'cancelled', 'timed_out', 'unknown'] as const)(
    'preserves fail-closed resolution outcome_unknown for terminal/interrupted %s run with unresolved provider or tool receipt',
    async terminalState => {
      const reqId = '55555555-5555-4555-8555-555555555555';
      const { response } = await readDetail({
        activeRequestId: null,
        runs: [{ requestId: reqId, runId: `run-${terminalState}`, state: terminalState, resolution: terminalState === 'partial' ? 'outcome_unknown' : 'known' }],
        agentRunsByKey: {
          [`investigation:${reqId}`]: {
            id: `run-${terminalState}`,
            state: terminalState,
            result_json: {
              investigationExecution: {
                usageUnknown: false,
                provider: { id: 'prov-stuck', sourceRequestId: 'src-stuck-1', status: 'sent' },
                usage: { inputTokens: 800, cachedInputTokens: 0, outputTokens: 120 },
                tools: {},
              },
            },
          },
        },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().lastRequestReconciliation).toMatchObject({
        requestId: reqId,
        state: terminalState,
        resolution: 'outcome_unknown',
        pendingOperationId: 'src-stuck-1',
        usageStatus: 'partial',
        knownUsage: { inputTokens: 800, cachedInputTokens: 0, outputTokens: 120 },
      });
    },
  );

  it('preserves explicit outcome_unknown and terminal provider-unknown reasonCode while keeping known partial/completed intact', () => {
    const explicit = buildLastRequestReconciliation('req-explicit', {
      id: 'run-explicit',
      state: 'partial',
      result_json: {
        resolution: { kind: 'outcome_unknown', reasonCode: 'PROVIDER_UNKNOWN' },
        investigationExecution: { usageUnknown: false, provider: null, tools: {} },
      },
    });
    expect(explicit.resolution).toBe('outcome_unknown');

    const terminatedUnknown = buildLastRequestReconciliation('req-term-unk', {
      id: 'run-term-unk',
      state: 'partial',
      result_json: {
        resolution: { kind: 'partial', reasonCode: 'INVESTIGATION_PROVIDER_UNKNOWN' },
        investigationExecution: {
          usageUnknown: false,
          provider: { id: 'prov-2', sourceRequestId: 'src-2', status: 'sent' },
          tools: {},
        },
      },
    });
    expect(terminatedUnknown.resolution).toBe('outcome_unknown');
    expect(terminatedUnknown.pendingOperationId).toBe('src-2');

    const terminatedUnknownWithoutProvider = buildLastRequestReconciliation('req-term-unk-no-prov', {
      id: 'run-term-unk-no-prov',
      state: 'partial',
      result_json: {
        resolution: { kind: 'partial', reasonCode: 'INVESTIGATION_PROVIDER_UNKNOWN' },
      },
    });
    expect(terminatedUnknownWithoutProvider.resolution).toBe('outcome_unknown');

    const knownPartial = buildLastRequestReconciliation('req-known-partial', {
      id: 'run-known-partial',
      state: 'partial',
      result_json: {
        resolution: { kind: 'partial', reasonCode: 'MAX_TOOL_CALLS' },
        investigationExecution: {
          usageUnknown: false,
          provider: null,
          usage: { inputTokens: 600, cachedInputTokens: 0, outputTokens: 200 },
          tools: { t1: { status: 'returned' } },
        },
      },
    });
    expect(knownPartial.resolution).toBe('partial');
    expect(knownPartial.usageStatus).toBe('available');

    const cleanFailed = buildLastRequestReconciliation('req-clean-failed', {
      id: 'run-clean-failed',
      state: 'failed',
      result_json: {
        resolution: { kind: 'failed', reasonCode: 'CONTEXT_UNRECOVERABLE' },
        investigationExecution: {
          usageUnknown: false,
          provider: null,
          usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
          tools: {},
        },
      },
    });
    expect(cleanFailed.resolution).toBe('failed');
    expect(cleanFailed.usageStatus).toBe('available');
  });
});
