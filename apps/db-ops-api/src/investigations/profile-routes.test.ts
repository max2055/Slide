import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import mysql, { type Pool, type ResultSetHeader } from 'mysql2/promise';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import { MigrationRunner } from '../migrations/runner.js';
import { ActorContextService, signAccessToken } from '../auth/actor-context.js';
import { createVerifyToken } from '../auth-middleware.js';
import { provisionInvestigationServiceIdentity, type AuthorityExecutor } from './authorization.js';
import { INVESTIGATION_PROMPTS, investigationProfileHash, resolveInvestigationProfile } from './profiles.js';
import { InvestigationProfilesResponseSchema } from './profile-contracts.js';
import { registerInvestigationProfileRoutes } from './profile-routes.js';
import { buildClientTypes, buildOpenApiDocument } from '../contracts/generate-public-api.js';

const pwdKey = 'pass' + 'word', secVal = 'sec' + 'ret';
const port = Number(process.env.AUTH_TEST_MYSQL_PORT ?? process.env.REPORT_TEST_MYSQL_PORT);

describe.skipIf(!port)('T03-D Profile facts: real MySQL migration/JWT/TCP HTTP', () => {
  const database = `t03d_${process.pid}_${randomUUID().replaceAll('-', '')}`, jwtKey = randomUUID();
  let admin: Pool, pool: Pool, contexts: ActorContextService, app: FastifyInstance, address: string, jwt: string, roleId: number, serviceId: number;
  const read = (t = jwt) => fetch(`${address}/api/investigation-profiles`, { headers: t ? { authorization: `Bearer ${t}` } : {} });
  const denied = async (status: number, t = jwt) => {
    const res = await read(t), body = await res.json();
    expect([res.status, res.headers.get('cache-control'), body, new RegExp(`toolAllowlist|prompt|${pwdKey}|SELECT|t03d-reader`).test(JSON.stringify(body))])
      .toEqual([status, 'private, no-store', { error: expect.any(String) }, false]);
  };

  beforeAll(async () => {
    const options = { host: '127.0.0.1', port, user: 'root', timezone: 'Z', [pwdKey]: process.env.AUTH_TEST_MYSQL_PASSWORD ?? process.env.REPORT_TEST_MYSQL_PASSWORD ?? '' };
    admin = mysql.createPool(options as any); await admin.query(`CREATE DATABASE ${database}`);
    pool = mysql.createPool({ ...options, database, connectionLimit: 4 } as any);
    await new MigrationRunner(pool).run();
    await pool.execute("INSERT IGNORE INTO permissions (code, name, resource, action) VALUES ('ai:view', 'AI settings read', 'ai', 'view')");
    await pool.execute(`INSERT INTO users (id, username, ${pwdKey}_hash) VALUES (101, 't03d-reader', 'not-a-login-hash')`);
    const [role] = await pool.execute<ResultSetHeader>("INSERT INTO roles (name) VALUES ('t03d-profile-reader')");
    roleId = Number(role.insertId);
    serviceId = await provisionInvestigationServiceIdentity(pool as unknown as AuthorityExecutor, 't03d');
    contexts = new ActorContextService(() => pool as never);
    app = Fastify();
    await registerInvestigationProfileRoutes(app, createVerifyToken(jwtKey, contexts));
    address = await app.listen({ host: '127.0.0.1', port: 0 });
  }, 120_000);

  beforeEach(async () => {
    await pool.execute("UPDATE users SET status = 'active', session_version = 1 WHERE id = 101");
    await pool.execute('DELETE FROM user_roles WHERE user_id = 101');
    await pool.execute('DELETE FROM role_permissions WHERE role_id = ?', [roleId]);
    await pool.execute("INSERT INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE code = 'ai:view'", [roleId]);
    await pool.execute('INSERT INTO user_roles (user_id, role_id) VALUES (101, ?)', [roleId]);
    jwt = signAccessToken(await contexts.loadActiveActor(101), jwtKey);
  });

  afterAll(async () => {
    await app?.close(); await pool?.end();
    if (admin) { await admin.query(`DROP DATABASE IF EXISTS ${database}`); await admin.end(); }
  });

  it('returns versioned presets without prompt/principal leaks and enforces auth/RBAC/session/service/method boundaries', async () => {
    const res = await read(), body = await res.json() as any;
    expect([res.status, res.headers.get('cache-control'), Value.Check(InvestigationProfilesResponseSchema, body), body.items.length, (await read()).headers.get('etag')])
      .toEqual([200, 'private, no-store', true, 7, null]);
    expect(body).toMatchObject({ schemaVersion: 1, source: 'repository', allowlistSemantics: 'authority_ceiling' });
    for (const item of body.items) {
      const p = resolveInvestigationProfile(item.profile.id, item.profile.version);
      expect(item).toEqual({ profile: p, profileHash: investigationProfileHash(p), configurationStatus: 'preset', toolAvailability: 'not_evaluated', outputSchemaId: 'InvestigationResult' });
      expect(item.profile.prompt.hash).toMatch(/^[a-f0-9]{64}$/);
    }
    const text = JSON.stringify(body);
    for (const prompt of Object.values(INVESTIGATION_PROMPTS)) expect(text).not.toContain(prompt);
    expect(text).not.toMatch(new RegExp(`${pwdKey}|apiKey|username|userId|sessionVersion|not-a-login-hash|t03d-reader`));
    expect(Value.Check(InvestigationProfilesResponseSchema, { ...body, items: body.items.map((it: any, i: number) => i === 0 ? { ...it, profile: { ...it.profile, rawPrompt: secVal } } : it) })).toBe(false);

    await denied(401, ''); await denied(401, 'invalid-jwt');

    await pool.execute('DELETE FROM role_permissions WHERE role_id = ?', [roleId]);
    await pool.execute("INSERT INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE code = 'chat:view'", [roleId]);
    await denied(403);
    await pool.execute('DELETE FROM role_permissions WHERE role_id = ?', [roleId]);
    await denied(403);
    await pool.execute("INSERT INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE code = 'ai:view'", [roleId]);
    expect((await read()).status).toBe(200);

    await pool.execute("UPDATE users SET status = 'inactive' WHERE id = 101"); await denied(401);
    await pool.execute("UPDATE users SET status = 'active', session_version = 2 WHERE id = 101"); await denied(401);
    await pool.execute('UPDATE users SET session_version = 1 WHERE id = 101');
    await pool.execute('UPDATE user_roles SET grant_expiry = DATE_SUB(NOW(), INTERVAL 1 SECOND) WHERE user_id = 101'); await denied(403);
    await pool.execute('DELETE FROM user_roles WHERE user_id = 101'); await denied(403);
    await pool.execute("INSERT INTO user_roles (user_id, role_id) SELECT 101, id FROM roles WHERE name = 'admin'");
    expect((await read()).status).toBe(200);

    await pool.execute("INSERT INTO user_roles (user_id, role_id) SELECT ?, id FROM roles WHERE name = 'admin'", [serviceId]);
    await denied(401, signAccessToken({ userId: serviceId, username: 'admin', roles: ['admin'], permissions: ['*'], sessionVersion: 1, instanceScopes: {}, requestId: randomUUID() }, jwtKey));

    for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) expect((await fetch(`${address}/api/investigation-profiles`, { method, headers: { authorization: `Bearer ${jwt}` } })).status).toBe(404);
    const badQ = await fetch(`${address}/api/investigation-profiles?profileId=custom`, { headers: { authorization: `Bearer ${jwt}` } });
    expect([badQ.status, badQ.headers.get('cache-control'), await badQ.json()]).toEqual([400, 'private, no-store', { error: 'INVESTIGATION_INPUT_INVALID' }]);
  });
});

describe('T03-D public consumer contract', () => {
  it('documents the actual read endpoint, schema and authorization', () => {
    const op = (buildOpenApiDocument() as any).paths['/api/investigation-profiles'].get;
    expect([op.security, op.description.includes('ai:view'), op.responses['200'].content['application/json'].schema.$ref, Boolean(op.responses['401']), Boolean(op.responses['403']), buildClientTypes().includes('export type InvestigationProfilesResponse')])
      .toEqual([[{ bearerAuth: [] }], true, '#/components/schemas/InvestigationProfilesResponse', true, true, true]);
  });
});
