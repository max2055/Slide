import { createHash, randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { initializeEfficientMysqlFixtureSchema } from '../testing/mysql-schema-fixture.js';
import { ActorContextService, signAccessToken, type ActorContext } from '../auth/actor-context.js';
import { createVerifyToken } from '../auth-middleware.js';
import { AuthDatabaseService } from '../auth-database-service.js';
import { INVESTIGATION_SERVICE_PASSWORD } from '../auth/investigation-service-identity.js';
import { ChatDatabaseService } from '../chat-database-service.js';
import { persistedMessageParts } from '../adapter/message-parts.js';
import { InvestigationAuthorization, provisionInvestigationServiceIdentity, type AuthorityExecutor } from './authorization.js';
import { InvestigationSessionBridge } from './session-bridge.js';
import { registerInvestigationRoutes } from './routes.js';
import type { InvestigationRecord, InvestigationResource } from './store.js';

const port = Number(process.env.AUTH_TEST_MYSQL_PORT ?? process.env.REPORT_TEST_MYSQL_PORT);
describe.skipIf(!port)('T03-B real MySQL/JWT authorization and atomic Session bridge', () => {
  const database = `t03b_${process.pid}_${randomUUID().replaceAll('-', '')}`, jwtKey = randomUUID();
  let admin: Pool, pool: Pool, contexts: ActorContextService, authorization: InvestigationAuthorization;
  let bridge: InvestigationSessionBridge, chat: ChatDatabaseService, owner: ActorContext, member: ActorContext, service: ActorContext;
  let serviceId: number, roleId: number, app: FastifyInstance, headers: { authorization: string }, investigation: InvestigationRecord, blockedTool: string | undefined;

  const resources: InvestigationResource[] = [{ type: 'instance', id: 101, role: 'primary' }, { type: 'server', id: 201, role: 'related' }, { type: 'network_device', id: 301, role: 'related' }];
  const permCodes = "'chat:view','instance:view','metric:view','alert:view','servers:view','network_devices:view','config:view'";
  const create = () => ({ title: 'Protected latency', goal: 'Investigate read-only', profileId: 'ops' as const, profileVersion: 1, resources });
  const command = () => ({ investigationId: investigation.id, expectedVersion: investigation.version, idempotencyKey: 'request-key', message: 'Protected follow-up' });
  const authOf = (a: ActorContext) => ({ authorization: `Bearer ${signAccessToken(a, jwtKey)}` });
  const all = async (t: string) => (await pool.query<RowDataPacket[]>(`SELECT * FROM ${t}`))[0];
  const actorOf = (r: FastifyRequest) => (r as FastifyRequest & { user: ActorContext }).user;
  const withConnection = async <T>(work: (c: AuthorityExecutor) => Promise<T>): Promise<T> => {
    const c = await pool.getConnection();
    try { await c.beginTransaction(); const r = await work(c as unknown as AuthorityExecutor); await c.commit(); return r; }
    catch (e) { await c.rollback(); throw e; } finally { c.release(); }
  };
  const delRolePerm = (code: string) => pool.execute('DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE rp.role_id=? AND p.code=?', [roleId, code]);
  const postRun = (id: string, key: string, payload: unknown, auth = headers) => app.inject({ method: 'POST', url: `/api/investigations/${id}/runs`, headers: { ...auth, 'idempotency-key': key }, payload: payload as never });
  const failTrigger = (op: 'INSERT' | 'UPDATE', t: string, msg = 'INJECTED_BRIDGE_FAILURE') => pool.query(`CREATE TRIGGER inject_bridge_failure BEFORE ${op} ON ${t} FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '${msg}'`);
  const addAdminRole = async (uid: number) => {
    const [r] = (await pool.query<RowDataPacket[]>("SELECT id FROM roles WHERE name = 'admin'"))[0];
    await pool.execute('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)', [uid, r.id]);
  };

  beforeAll(async () => {
    const options = { host: '127.0.0.1', port, user: 'root', timezone: 'Z', password: process.env.AUTH_TEST_MYSQL_PASSWORD ?? process.env.REPORT_TEST_MYSQL_PASSWORD ?? '' };
    admin = mysql.createPool(options); await admin.query(`CREATE DATABASE ${database}`);
    pool = mysql.createPool({ ...options, database, connectionLimit: 12 });
    await initializeEfficientMysqlFixtureSchema(pool, { ...options, database });
    await pool.execute("INSERT INTO users (id, username, password_hash) VALUES (101, 't03-owner', 'not-a-login-hash'), (102, 't03-member', 'not-a-login-hash')");
    serviceId = await withConnection(c => provisionInvestigationServiceIdentity(c, 'ops-test'));
    roleId = Number((await pool.execute<mysql.ResultSetHeader>("INSERT INTO roles (name) VALUES ('t03-diagnostic')"))[0].insertId);
    await pool.execute(`INSERT INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE code IN (${permCodes})`, [roleId]);
    await pool.execute("INSERT INTO database_instances (id, name, host, port, username, password_encrypted) VALUES (101, 'test-instance', 'fixture.invalid', 3306, 'fixture', 'unused'), (103, 'outside-instance', 'other.invalid', 3306, 'fixture', 'unused')");
    await pool.execute("INSERT INTO servers (id, label, host, os_type, credential_type, credential_encrypted) VALUES (201, 'test-server', 'server.invalid', 'Other', 'password', 'unused')");
    await pool.execute("INSERT INTO network_devices (id, name, host) VALUES (301, 'test-network', 'network.invalid')");
    contexts = new ActorContextService(() => pool as unknown as ReturnType<NonNullable<ConstructorParameters<typeof ActorContextService>[0]>>);
    authorization = new InvestigationAuthorization(contexts, n => n !== blockedTool);
    bridge = new InvestigationSessionBridge(() => pool, authorization);
    chat = new ChatDatabaseService(() => pool, authorization);
    app = Fastify(); app.addHook('preHandler', createVerifyToken(jwtKey, contexts));
    await registerInvestigationRoutes(app, createVerifyToken(jwtKey, contexts), bridge);
    app.get('/fixture/list', req => bridge.storeFor(actorOf(req)).list({ kind: 'user', id: actorOf(req).userId }, { limit: 1 }));
    app.get('/fixture/messages/:id', req => bridge.messages(actorOf(req), (req.params as { id: string }).id));
    app.get('/fixture/detail/:id', req => bridge.storeFor(actorOf(req)).detail({ kind: 'user', id: actorOf(req).userId }, (req.params as { id: string }).id));
    app.post('/fixture/continue/:id', req => bridge.admit(actorOf(req), { ...command(), investigationId: (req.params as { id: string }).id }));
    app.post('/fixture/cancel/:id', req => withConnection(async c => { await authorization.authorize(c, actorOf(req), await authorization.load(c, (req.params as { id: string }).id), 'cancel'); return { authorized: true }; }));
    await app.ready();
  }, 120_000);

  beforeEach(async () => {
    await pool.query('DROP TRIGGER IF EXISTS inject_bridge_failure');
    for (const t of ['investigation_results', 'investigation_admission_keys', 'investigation_requests', 'investigation_members', 'investigation_resources', 'investigations', 'chat_session_shares', 'chat_messages', 'chat_sessions', 'workflow_jobs', 'outbox_events', 'agent_runs', 'refresh_tokens']) await pool.query(`DELETE FROM ${t}`);
    await pool.execute("UPDATE users SET status = 'active', session_version = 1 WHERE id IN (101, 102, ?)", [serviceId]);
    await pool.execute("UPDATE users SET username = 'slide-investigation-ops-test', password_hash = ? WHERE id = ?", [INVESTIGATION_SERVICE_PASSWORD, serviceId]);
    await pool.execute(`INSERT IGNORE INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE code IN (${permCodes})`, [roleId]);
    await pool.execute('DELETE FROM user_roles WHERE user_id IN (101, 102, ?)', [serviceId]);
    await pool.execute('DELETE FROM instance_permissions WHERE user_id IN (101, 102, ?)', [serviceId]);
    for (const id of [101, 102, serviceId]) {
      await pool.execute('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)', [id, roleId]);
      await pool.execute("INSERT INTO instance_permissions (user_id, instance_id, access_level) VALUES (?, 101, 'read-only'), (?, 103, 'read-only')", [id, id]);
    }
    blockedTool = undefined; owner = await contexts.loadActiveActor(101); member = await contexts.loadActiveActor(102);
    service = { ...await withConnection(c => contexts.loadInvestigationActorFrom(c, serviceId, 'service', 1)), resourceBoundary: { instanceIds: [101], serverIds: [201], networkDeviceIds: [301] } };
    investigation = (await bridge.create(owner, create())).investigation;
    headers = authOf(owner);
  });

  afterAll(async () => { await app?.close(); await pool?.end(); if (admin) { await admin.query(`DROP DATABASE IF EXISTS ${database}`); await admin.end(); } });

  const supplementBase = async () => {
    const prior = await bridge.admit(owner, { ...command(), idempotencyKey: 'base-result' }), resultId = randomUUID();
    await pool.execute("INSERT INTO investigation_results (id, investigation_id, request_id, run_id, version, source_key, payload_hash, result_json) VALUES (?, ?, ?, 'fixture-run', 1, 'fixture-result', ?, '{}')", [resultId, investigation.id, prior.requestId, 'a'.repeat(64)]);
    await pool.execute('UPDATE investigations SET active_request_id = NULL WHERE id = ?', [investigation.id]);
    return { message: '核实服务状态是否改善', expectedVersion: prior.version, supplement: { resultId, resultVersion: 1, observation: '人工记录：测试负载已停止' } };
  };

  it('JWT HTTP concurrent supplements freeze one next-version request without rewriting the result', async () => {
    const body = await supplementBase();
    const replies = await Promise.all(Array.from({ length: 12 }, () => postRun(investigation.id, 'supplement-once', body)));
    expect(replies.map(r => r.statusCode)).toEqual(Array(12).fill(202)); expect(new Set(replies.map(r => r.body)).size).toBe(1);
    const reqs = await all('investigation_requests'); expect(reqs).toHaveLength(2);
    const next = reqs.find(r => r.id === replies[0].json().requestId)!;
    expect(next.request_snapshot.supplement).toEqual(body.supplement);
    expect(next.request_snapshot.message).toContain('用户陈述，尚未验证'); expect(next.request_snapshot.message).toContain(body.supplement.observation);
    expect(await all('investigation_results')).toHaveLength(1); expect(await all('chat_messages')).toHaveLength(2);
    expect((await postRun(investigation.id, 'supplement-once', { ...body, supplement: { ...body.supplement, observation: '更改内容' } })).statusCode).toBe(409);
  });

  it('binds unknown and numerical answers to server-owned gaps; preserves source, unknown and idempotent receipt', async () => {
    const body = await supplementBase();
    await pool.execute('UPDATE investigation_results SET result_json=? WHERE id=?', [JSON.stringify({ unresolvedQuestions: ['当前窗口延迟（毫秒）？'] }), body.supplement.resultId]);
    const post = (answer: unknown, key: string = randomUUID()) => postRun(investigation.id, key, { ...body, supplement: { ...body.supplement, answer } });
    for (const answer of [{ gapIndex: 1, kind: 'unknown' }, { gapIndex: 0, kind: 'number', value: 5 }, { gapIndex: 0, kind: 'choice', value: 'observed', source: 'model' }, { gapIndex: 0, kind: 'unknown', value: 5 }]) expect((await post(answer)).statusCode).toBe(400);
    expect(await all('investigation_requests')).toHaveLength(1);
    const answer = { gapIndex: 0, kind: 'number', value: 0, source: 'monitoring_display' };
    const first = await post(answer, 'number-source'); expect(first.statusCode).toBe(202);
    expect((await post({ source: 'monitoring_display', value: 0, kind: 'number', gapIndex: 0 }, 'number-source')).json()).toEqual(first.json());
    const next = (await all('investigation_requests')).find(r => r.id === first.json().requestId)!;
    expect(next.request_snapshot.supplement.answer).toEqual(answer);
    for (const s of ['当前窗口延迟（毫秒）？', '用户转录监控展示', '未验证']) expect(next.request_snapshot.message).toContain(s);
    expect((await all('chat_messages')).find(m => m.message_id === next.message_id)!.content).toBe(next.request_snapshot.message);
    await pool.execute('UPDATE investigations SET active_request_id=NULL WHERE id=?', [investigation.id]);
    const second = await postRun(investigation.id, randomUUID(), { ...body, expectedVersion: first.json().version, supplement: { ...body.supplement, answer: { gapIndex: 0, kind: 'unknown' } } });
    expect(second.statusCode).toBe(202);
    expect((await all('investigation_requests')).find(r => r.id === second.json().requestId)!.request_snapshot.message).toContain('保留此缺口');
    expect(await all('investigation_results')).toHaveLength(1);
  });

  it('rejects stale/foreign result bindings before creating a new request, and rechecks revoked JWT', async () => {
    const body = await supplementBase();
    for (const supplement of [{ ...body.supplement, resultId: randomUUID() }, { ...body.supplement, resultVersion: 2 }]) expect((await postRun(investigation.id, randomUUID(), { ...body, supplement })).statusCode).toBe(409);
    await pool.execute('UPDATE users SET session_version = session_version + 1 WHERE id = 101');
    expect((await postRun(investigation.id, randomUUID(), body)).statusCode).toBe(401);
    expect(await all('investigation_requests')).toHaveLength(1); expect(await all('chat_messages')).toHaveLength(1);
  });

  it('100 same-key admissions append one message, one request/job/outbox and stable acceptance', async () => {
    const accepted = await Promise.all(Array.from({ length: 100 }, () => bridge.admit(owner, command())));
    expect(new Set(accepted.map(v => JSON.stringify(v))).size).toBe(1);
    for (const t of ['chat_messages', 'investigation_requests', 'workflow_jobs', 'outbox_events']) expect(await all(t)).toHaveLength(1);
    const req = (await all('investigation_requests'))[0];
    expect(req.message_id).toBe((await all('chat_messages'))[0].message_id);
    expect((await all('chat_sessions'))[0].message_count).toBe(1);
    expect(req.request_snapshot.authority).toMatchObject({ actor: { id: 101, kind: 'user' }, profileId: 'ops', schemaVersion: 1 });
    expect(req.request_snapshot.authority.permissions).not.toContain('*');
  });

  it.each(['chat_messages', 'request-binding', 'session-stats'])('failure at %s rolls back message/admission/job/version/key', async point => {
    await failTrigger(point === 'chat_messages' ? 'INSERT' : 'UPDATE', point === 'chat_messages' ? 'chat_messages' : point === 'request-binding' ? 'investigation_requests' : 'chat_sessions');
    await expect(bridge.admit(owner, command())).rejects.toMatchObject({ statusCode: 503 });
    for (const n of ['chat_messages', 'investigation_requests', 'workflow_jobs', 'outbox_events', 'investigation_admission_keys']) expect(await all(n)).toHaveLength(0);
    expect((await all('investigations'))[0]).toMatchObject({ version: 1, active_request_id: null });
    await pool.query('DROP TRIGGER inject_bridge_failure');
    await expect(bridge.admit(owner, command())).resolves.toMatchObject({ version: 2 });
  });

  it('create plus first admission fails atomically with no new Session or investigation', async () => {
    await failTrigger('INSERT', 'chat_messages', 'FAIL');
    await expect(bridge.create(owner, create(), { message: 'First', idempotencyKey: 'first' })).rejects.toMatchObject({ statusCode: 503 });
    expect(await all('investigations')).toHaveLength(1); expect(await all('chat_sessions')).toHaveLength(1);
    for (const t of ['chat_messages', 'investigation_requests', 'workflow_jobs', 'outbox_events']) expect(await all(t)).toHaveLength(0);
  });

  it('owner conversion preserves Session/message IDs; read share cannot convert or append', async () => {
    const original = await chat.createSession(owner);
    await chat.addMessage(owner, original.session_id, { messageId: 'original-id', role: 'user', content: 'Original' });
    await chat.grantSessionShare(owner, original.session_id, 102, 'read');
    expect(await chat.getMessages(member, original.session_id)).toHaveLength(1);
    await expect(bridge.create(member, { ...create(), sessionId: original.session_id })).rejects.toMatchObject({ statusCode: 404 });
    await expect(chat.addMessage(member, original.session_id, { messageId: 'unauthorized', role: 'user', content: 'no' })).rejects.toThrow('Chat session not found');
    const converted = await bridge.create(owner, { ...create(), sessionId: original.session_id });
    expect(converted.investigation.sessionId).toBe(original.session_id);
    expect((await all('chat_messages')).map(r => r.message_id)).toEqual(['original-id']);
    await expect(chat.getMessages(member, original.session_id)).rejects.toThrow('Chat session not found');
    // Authorized owner attempting direct chat append receives explicit readonly error (no bypass, no false not-found)
    await expect(chat.addMessage(owner, original.session_id, { messageId: 'bypass', role: 'user', content: 'no' })).rejects.toMatchObject({
      code: 'CHAT_SESSION_INVESTIGATION_READONLY',
      investigationId: converted.investigation.id,
    });
  });

  it('MAX-471 chat and investigation history preserve persisted statuses and never rewrite metadata', async () => {
    const session = await chat.createSession(owner), statuses = ['partial', 'completed', 'failed', 'discarded'] as const;
    for (const sid of [session.session_id, investigation.sessionId]) {
      for (const s of statuses) {
        const id = `${sid}-${s}`, content = `History ${s}`;
        await pool.execute('INSERT INTO chat_messages (message_id, session_id, role, content, metadata) VALUES (?, ?, ?, ?, ?)', [id, sid, 'assistant', content, JSON.stringify({ messageParts: persistedMessageParts({ id, role: 'assistant', content }, 'mysql', s).messageParts })]);
      }
    }
    const before = await all('chat_messages');
    const [regular, page, investigated] = await Promise.all([chat.getMessages(owner, session.session_id), chat.getMessagePage(owner, session.session_id, 10), bridge.messages(owner, investigation.id)]);
    for (const h of [regular, page.messages, investigated]) {
      expect(h.map(r => r.messageParts?.status)).toEqual(statuses);
      for (const r of h) expect(r.messageParts?.parts[0].status).toBe(r.messageParts?.status);
    }
    expect(await all('chat_messages')).toEqual(before);
  });

  it('active Chat Run prevents conversion without changing history', async () => {
    const original = await chat.createSession(owner);
    await pool.execute("INSERT INTO agent_runs (id, actor_id, session_id, message_id, idempotency_key, state, expires_at) VALUES (?, 101, ?, 'm', 'k', 'running', DATE_ADD(NOW(), INTERVAL 1 DAY))", [randomUUID(), original.session_id]);
    await expect(bridge.create(owner, { ...create(), sessionId: original.session_id })).rejects.toMatchObject({ statusCode: 409 });
    expect(await all('investigations')).toHaveLength(1);
  });

  it('viewer has read access but cannot continue/cancel; operator continuation keeps service ownership', async () => {
    const automatic = (await bridge.create(service, create())).investigation, vh = authOf(member);
    await pool.execute("INSERT INTO investigation_members (investigation_id, user_id, role, granted_by) VALUES (?, 102, 'viewer', ?)", [automatic.id, serviceId]);
    expect((await app.inject({ url: `/fixture/detail/${automatic.id}`, headers: vh })).statusCode).toBe(200);
    for (const action of ['continue', 'cancel']) expect((await app.inject({ method: 'POST', url: `/fixture/${action}/${automatic.id}`, headers: vh })).statusCode).toBe(403);
    await pool.execute("UPDATE investigation_members SET role = 'operator' WHERE investigation_id = ?", [automatic.id]);
    await bridge.admit(member, { ...command(), investigationId: automatic.id });
    expect((await all('chat_sessions')).find(r => r.session_id === automatic.sessionId)?.user_id).toBe(serviceId);
    expect((await all('investigation_requests'))[0]).toMatchObject({ actor_id: 102, actor_kind: 'user' });
    await pool.execute('UPDATE investigation_members SET expires_at = DATE_SUB(NOW(), INTERVAL 1 SECOND) WHERE investigation_id = ?', [automatic.id]);
    await expect(bridge.messages(member, automatic.id)).rejects.toMatchObject({ statusCode: 404 });
  });

  it.each(['delete', 'expire'] as const)('same JWT after instance grant %s hides title/messages/counts and denies idempotent retry', async mode => {
    const cmd = command(); await bridge.admit(owner, cmd);
    expect((await app.inject({ url: `/fixture/messages/${investigation.id}`, headers })).json()).toHaveLength(1);
    if (mode === 'delete') await pool.execute('DELETE FROM instance_permissions WHERE user_id = 101 AND instance_id = 101');
    else await pool.execute('UPDATE instance_permissions SET grant_expiry = DATE_SUB(NOW(), INTERVAL 1 SECOND) WHERE user_id = 101 AND instance_id = 101');
    expect((await app.inject({ url: '/fixture/list', headers })).json()).toEqual({ items: [], total: 0 });
    for (const v of ['detail', 'messages']) { const r = await app.inject({ url: `/fixture/${v}/${investigation.id}`, headers }); expect(r.statusCode).toBe(404); expect(r.body).not.toContain('Protected'); }
    await expect(bridge.admit(owner, cmd)).rejects.toMatchObject({ statusCode: 404 });
    for (const call of [() => chat.getMessages(owner, investigation.sessionId), () => chat.getSessionCount(owner, investigation.sessionId), () => chat.authorizeSession(owner, investigation.sessionId, 'watch')]) await expect(call()).rejects.toThrow('Chat session not found');
    expect(await chat.getSessions(owner)).toHaveLength(0); expect(await all('chat_messages')).toHaveLength(1);
  });

  it.each(['instance', 'server', 'network_device'] as const)('missing any required %s caller ceiling hides the entire investigation', async type => {
    const bounded: ActorContext = { ...owner, resourceBoundary: { instanceIds: type === 'instance' ? [] : [101], serverIds: type === 'server' ? [] : [201], networkDeviceIds: type === 'network_device' ? [] : [301] } };
    await expect(bridge.storeFor(bounded).detail({ kind: 'user', id: 101 }, investigation.id)).rejects.toMatchObject({ statusCode: 404 });
    await expect(bridge.storeFor(bounded).list({ kind: 'user', id: 101 })).resolves.toEqual({ items: [], total: 0 });
    await expect(bridge.messages(bounded, investigation.id)).rejects.toMatchObject({ statusCode: 404 });
  });

  it.each(['mixed', 'server', 'instance'])('metric discovery keeps %s live resource ACL and frozen ceiling', async mode => {
    const scoped = mode === 'mixed' ? investigation : (await bridge.create(owner, { ...create(), resources: [mode === 'server' ? { type: 'server' as const, id: 201, role: 'primary' as const } : { type: 'instance' as const, id: 101, role: 'primary' as const }] })).investigation;
    const frozen = await withConnection(async c => authorization.freeze(await authorization.authorize(c, owner, scoped, 'continue')));
    const target = mode === 'instance' ? { type: 'instance' as const, id: 101 } : { type: 'server' as const, id: 201 };
    await withConnection(async c => {
      await expect(authorization.authorizeTool(c, owner, scoped, frozen, 'query_metrics', [target])).resolves.toHaveProperty('actor');
      await expect(authorization.authorizeTool(c, owner, scoped, frozen, 'query_metrics', [])).rejects.toMatchObject({ statusCode: 403 });
      for (const bad of [{ type: 'server' as const, id: 101 }, { type: 'instance' as const, id: 201 }, { type: 'instance' as const, id: 103 }]) await expect(authorization.authorizeTool(c, owner, scoped, frozen, 'query_metrics', [bad])).rejects.toMatchObject({ statusCode: 404 });
    });
    for (const perm of ['metric:view', mode === 'instance' ? 'instance:view' : 'servers:view']) {
      await delRolePerm(perm);
      await expect(withConnection(c => authorization.authorizeTool(c, owner, scoped, frozen, 'query_metrics', [target]))).rejects.toHaveProperty('statusCode', perm === 'metric:view' ? 403 : 404);
      await pool.execute('INSERT INTO role_permissions(role_id,permission_id) SELECT ?,id FROM permissions WHERE code=?', [roleId, perm]);
    }
  });

  it.each(['instance:view', 'servers:view', 'network_devices:view'])('live revoke of %s hides multi-resource content, count and watch authority', async code => {
    await delRolePerm(code);
    expect((await app.inject({ url: '/fixture/list', headers })).json()).toEqual({ items: [], total: 0 });
    await expect(bridge.messages(owner, investigation.id)).rejects.toMatchObject({ statusCode: 404 });
    await withConnection(async c => { await expect(authorization.authorize(c, owner, await authorization.load(c, investigation.id), 'watch')).rejects.toMatchObject({ statusCode: 404 }); });
  });

  it('another admin with no investigation membership cannot read a service Session', async () => {
    const automatic = (await bridge.create(service, create())).investigation;
    await addAdminRole(102);
    const elevated = await contexts.loadActiveActor(102); expect(elevated.permissions).toContain('*');
    await expect(bridge.messages(elevated, automatic.id)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('frozen tools and resource ceilings cannot expand after admin promotion; live tool policy can shrink', async () => {
    const limited = { ...owner, permissions: owner.permissions.filter(c => c !== 'metric:view') };
    const accepted = await bridge.admit(limited, command());
    const frozen = await bridge.requestAuthority(limited, investigation.id, accepted.requestId);
    expect(frozen.toolAllowlist).not.toContain('query_metrics');
    await addAdminRole(101); const promoted = await contexts.loadActiveActor(101);
    await withConnection(async c => {
      const current = await authorization.load(c, investigation.id);
      await expect(authorization.authorizeTool(c, promoted, current, frozen, 'query_metrics', [{ type: 'instance', id: 101 }])).rejects.toMatchObject({ statusCode: 403 });
      await expect(authorization.authorizeTool(c, promoted, current, frozen, 'execute_code', [])).rejects.toMatchObject({ statusCode: 403 });
      await expect(authorization.authorizeTool(c, promoted, current, frozen, 'get_instance_summary', [{ type: 'instance', id: 103 }])).rejects.toMatchObject({ statusCode: 404 });
      expect((await authorization.authorizeTool(c, promoted, current, frozen, 'get_instance_summary', [{ type: 'instance', id: 101 }])).actor.roles).toEqual([]);
      blockedTool = 'get_instance_summary';
      await expect(authorization.authorizeTool(c, promoted, current, frozen, 'get_instance_summary', [{ type: 'instance', id: 101 }])).rejects.toMatchObject({ statusCode: 403 });
    });
    await pool.execute('DELETE FROM instance_permissions WHERE user_id = 101 AND instance_id = 101');
    await expect(bridge.requestAuthority(promoted, investigation.id, accepted.requestId)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('service cannot login via forged JWT/refresh or inherit admin and wildcard grants', async () => {
    expect((await app.inject({ url: '/fixture/list', headers: { authorization: `Bearer ${jwt.sign({ userId: serviceId, sessionVersion: 1 }, jwtKey)}` } })).statusCode).toBe(401);
    await expect(contexts.loadActiveActor(serviceId)).rejects.toThrow('Authentication failed');
    await expect(contexts.issueRefreshToken(service)).rejects.toThrow('Authentication failed');
    const refresh = 'test-only-refresh';
    await pool.execute('INSERT INTO refresh_tokens (token_hash, user_id, session_version, expires_at) VALUES (?, ?, 1, DATE_ADD(NOW(), INTERVAL 1 DAY))', [createHash('sha256').update(refresh).digest('hex'), serviceId]);
    await expect(contexts.rotateRefreshToken(refresh)).rejects.toThrow('Authentication failed');
    await addAdminRole(serviceId);
    await expect(bridge.create(service, create())).rejects.toMatchObject({ statusCode: 404 });
  });

  it('password login remains disabled even if a service is accidentally given a valid bcrypt password or renamed', async () => {
    const svcPwd = randomUUID(), auth = new AuthDatabaseService(() => pool);
    await pool.execute('UPDATE users SET password_hash = ? WHERE id = ?', [await bcrypt.hash(svcPwd, 4), serviceId]);
    expect(await auth.verifyPassword('slide-investigation-ops-test', svcPwd)).toBe(false);
    await expect(contexts.loadActiveActor(serviceId)).rejects.toThrow('Authentication failed');
    await pool.execute("UPDATE users SET username = 'renamed-service', password_hash = ? WHERE id = ?", [INVESTIGATION_SERVICE_PASSWORD, serviceId]);
    expect(await auth.verifyPassword('renamed-service', svcPwd)).toBe(false);
    await expect(contexts.loadActiveActor(serviceId)).rejects.toThrow('Authentication failed');
  });

  it.each(['inactive', 'sessionVersion', 'role-expiry'] as const)('same JWT and retained actor fail closed after %s', async mode => {
    if (mode === 'inactive') await pool.execute("UPDATE users SET status = 'inactive' WHERE id = 101");
    else if (mode === 'sessionVersion') await pool.execute('UPDATE users SET session_version = 2 WHERE id = 101');
    else await pool.execute('UPDATE user_roles SET grant_expiry = DATE_SUB(NOW(), INTERVAL 1 SECOND) WHERE user_id = 101');
    expect((await app.inject({ url: `/fixture/messages/${investigation.id}`, headers })).statusCode).toBe(mode === 'role-expiry' ? 404 : 401);
    await expect(bridge.messages(owner, investigation.id)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('system Profile requires config scope and hides content with extra inaccessible evidence scope', async () => {
    const system = (await bridge.create(owner, { ...create(), profileId: 'system', resources: [] })).investigation;
    await withConnection(async c => {
      const authority = await authorization.authorize(c, owner, system, 'watch');
      expect(authority.tools).toContain('get_platform_observations'); expect(authority.tools).not.toContain('get_instance_summary');
      await expect(authorization.authorize(c, { ...owner, resourceBoundary: { instanceIds: [], serverIds: [], networkDeviceIds: [] } }, system, 'content', [{ type: 'instance', id: 101 }])).rejects.toMatchObject({ statusCode: 404 });
      await expect(authorization.authorize(c, { ...owner, permissions: owner.permissions.filter(x => x !== 'config:view') }, system, 'read')).rejects.toMatchObject({ statusCode: 404 });
    });
  });

  it.each(['member-delete', 'member-expire', 'role-permission', 'role-expire'] as const)(
    'production HTTP and retained consumer authority hide content after %s with the same JWT', async mode => {
      await pool.execute("INSERT INTO investigation_members (investigation_id, user_id, role, granted_by) VALUES (?, 102, 'operator', 101)", [investigation.id]);
      const cmd = { ...command(), idempotencyKey: 'member-request' }, accepted = await bridge.admit(member, cmd);
      const frozen = await bridge.requestAuthority(member, investigation.id, accepted.requestId), auth = authOf(member), base = `/api/investigations/${investigation.id}`;
      expect((await app.inject({ url: `${base}/messages`, headers: auth })).json().messages).toHaveLength(1);
      if (mode === 'member-delete') await pool.execute('DELETE FROM investigation_members WHERE investigation_id = ? AND user_id = 102', [investigation.id]);
      else if (mode === 'member-expire') await pool.execute('UPDATE investigation_members SET expires_at = DATE_SUB(NOW(), INTERVAL 1 SECOND) WHERE investigation_id = ?', [investigation.id]);
      else if (mode === 'role-permission') await delRolePerm('chat:view');
      else await pool.execute('UPDATE user_roles SET grant_expiry = DATE_SUB(NOW(), INTERVAL 1 SECOND) WHERE user_id = 102');

      for (const url of [base, `${base}/messages`]) {
        const r = await app.inject({ url, headers: auth });
        expect(r.statusCode).toBe(404); expect(r.body).not.toContain('Protected'); expect(r.headers['cache-control']).toContain('no-store');
      }
      expect((await app.inject({ url: '/api/investigations?limit=1', headers: auth })).json()).toMatchObject({ items: [], authorizedCounts: { total: 0 }, nextCursor: null });
      expect((await postRun(investigation.id, cmd.idempotencyKey, { expectedVersion: cmd.expectedVersion, message: cmd.message }, auth)).statusCode).toBe(404);
      expect((await app.inject({ method: 'POST', url: `${base}/requests/${accepted.requestId}/cancel`, headers: auth })).statusCode).toBe(404);
      expect((await app.inject({ method: 'PATCH', url: base, headers: auth, payload: { expectedVersion: accepted.version, title: 'no' } })).statusCode).toBe(404);
      await expect(bridge.requestAuthority(member, investigation.id, accepted.requestId)).rejects.toMatchObject({ statusCode: 404 });
      await withConnection(async c => {
        const current = await authorization.load(c, investigation.id);
        await expect(authorization.authorize(c, member, current, 'watch')).rejects.toMatchObject({ statusCode: 404 });
        await expect(authorization.authorizeTool(c, member, current, frozen, 'get_instance_summary', [{ type: 'instance', id: 101 }])).rejects.toMatchObject({ statusCode: 404 });
      });
      for (const call of [() => chat.getMessages(member, investigation.sessionId), () => chat.getSessionCount(member, investigation.sessionId), () => chat.authorizeSession(member, investigation.sessionId, 'watch')]) {
        const code = mode === 'role-permission' || mode === 'role-expire' ? 'CHAT_FORBIDDEN' : 'CHAT_SESSION_NOT_FOUND', rejected = call();
        await expect(rejected).rejects.toMatchObject({ code }); await expect(rejected).rejects.not.toHaveProperty('messages');
      }
      for (const t of ['chat_messages', 'investigation_requests', 'workflow_jobs', 'outbox_events']) expect(await all(t)).toHaveLength(1);
    });

  it('operator downgrade preserves reads but revokes retry, cancel, patch and retained tool authority', async () => {
    await pool.execute("INSERT INTO investigation_members (investigation_id, user_id, role, granted_by) VALUES (?, 102, 'operator', 101)", [investigation.id]);
    const cmd = { ...command(), idempotencyKey: 'operator-request' }, accepted = await bridge.admit(member, cmd);
    const frozen = await bridge.requestAuthority(member, investigation.id, accepted.requestId), auth = authOf(member), base = `/api/investigations/${investigation.id}`;
    await pool.execute("UPDATE investigation_members SET role = 'viewer' WHERE investigation_id = ?", [investigation.id]);
    expect((await app.inject({ url: `${base}/messages`, headers: auth })).json().messages).toHaveLength(1);
    expect((await postRun(investigation.id, cmd.idempotencyKey, { expectedVersion: cmd.expectedVersion, message: cmd.message }, auth)).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `${base}/requests/${accepted.requestId}/cancel`, headers: auth })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PATCH', url: base, headers: auth, payload: { expectedVersion: accepted.version, title: 'no' } })).statusCode).toBe(403);
    await withConnection(async c => {
      const current = await authorization.load(c, investigation.id);
      await expect(authorization.authorize(c, member, current, 'watch')).resolves.toBeDefined();
      await expect(authorization.authorizeTool(c, member, current, frozen, 'get_instance_summary', [{ type: 'instance', id: 101 }])).rejects.toMatchObject({ statusCode: 403 });
    });
    for (const t of ['chat_messages', 'investigation_requests', 'workflow_jobs', 'outbox_events']) expect(await all(t)).toHaveLength(1);
  });

  it.each(['profileHash', 'scopeVersion', 'sessionId', 'sessionVersion'] as const)('reopening the bridge rejects persisted authority with stale %s', async field => {
    const accepted = await bridge.admit(owner, command()), snapshot = (await all('investigation_requests'))[0].request_snapshot;
    snapshot.authority[field] = field === 'sessionVersion' ? 999 : 'stale';
    await pool.execute('UPDATE investigation_requests SET request_snapshot = ? WHERE id = ?', [JSON.stringify(snapshot), accepted.requestId]);
    const reopened = new InvestigationSessionBridge(() => pool, authorization);
    await expect(reopened.requestAuthority(owner, investigation.id, accepted.requestId)).rejects.toMatchObject({ statusCode: 404 });
    await expect(reopened.messages(owner, investigation.id)).resolves.toHaveLength(1);
  });

  it('another operator can read service history but cannot inherit the admitted user authority', async () => {
    const automatic = (await bridge.create(service, create())).investigation;
    await pool.execute("INSERT INTO investigation_members (investigation_id, user_id, role, granted_by) VALUES (?, 101, 'operator', ?), (?, 102, 'operator', ?)", [automatic.id, serviceId, automatic.id, serviceId]);
    const accepted = await bridge.admit(member, { ...command(), investigationId: automatic.id });
    const reopened = new InvestigationSessionBridge(() => pool, authorization);
    await expect(reopened.messages(owner, automatic.id)).resolves.toHaveLength(1);
    await expect(reopened.requestAuthority(owner, automatic.id, accepted.requestId)).rejects.toMatchObject({ statusCode: 404 });
    const snapshot = await reopened.requestAuthority(member, automatic.id, accepted.requestId);
    expect(snapshot.actor).toEqual({ kind: 'user', id: 102 });
    expect(Object.isFrozen(snapshot.resourceBoundary.instanceIds)).toBe(true);
    expect((await all('chat_sessions')).find(r => r.session_id === automatic.sessionId)?.user_id).toBe(serviceId);
  });
});
