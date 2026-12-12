/** Explicit opt-in: production route slice/JWT/permissions/full migrations/isolated MySQL. */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import ts from 'typescript';
import mysql from 'mysql2/promise';
import Fastify from 'fastify';
import { dbConnection } from './db-connection.js';
import { MigrationRunner } from './migrations/runner.js';
import { createOwnedDatabase } from './testing/owned-fixture.js';
import { actorContextService, signAccessToken } from './auth/actor-context.js';
import { createVerifyToken } from './auth-middleware.js';
import { requirePermission } from './auth/require-permission.js';
import { strictBody } from './utils/strict-body.js';
import { alertRuleTemplateService } from './alert-rule-template-service.js';
import { SLIDE_MONITORING_CUTOVER } from './monitoring/hertzbeat/cutover.js';

describe.skipIf(process.env.SLIDE_TEMPLATE_MYSQL !== '1')('MAX-579 #486/#487 real template API', () => {
  let root: mysql.Pool, pool: mysql.Pool, token: string;
  let owned: Awaited<ReturnType<typeof createOwnedDatabase>>;
  const app = Fastify();
  beforeAll(async () => {
    const file = process.env.SLIDE_TEST_PROFILES_FILE, handleDir = process.env.SLIDE_TEST_HANDLE_DIR;
    if (!file || !handleDir) throw Error('explicit profile and handle directory required');
    const c = JSON.parse(readFileSync(file, 'utf8'))['mysql-test'];
    if (Number(c.port) !== 3308) throw Error('expected authorized test port 3308');
    root = mysql.createPool({ host: c.host, port: c.port, user: c.user, password: c.password });
    owned = await createOwnedDatabase(root as any, { nonce: randomBytes(8).toString('hex'), purpose: 'max579', handleDir });
    pool = mysql.createPool({ host: c.host, port: c.port, user: c.user, password: c.password, database: owned.database, connectionLimit: 2 });
    vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool);
    await new MigrationRunner(pool as any).run();
    await pool.query("INSERT INTO users(id,username,password_hash) VALUES(701,'template-fixture','no-login')");
    await pool.query("INSERT INTO roles(id,name) VALUES(701,'template-fixture')");
    await pool.query("INSERT INTO role_permissions(role_id,permission_id) SELECT 701,id FROM permissions WHERE code='alert:manage'");
    await pool.query('INSERT INTO user_roles(user_id,role_id) VALUES(701,701)');
    const secret = randomBytes(32).toString('hex');
    token = signAccessToken(await actorContextService.loadActiveActor(701), secret);
    const source = readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
    const start = source.indexOf("  fastify.post('/api/alert-rule-templates'"), end = source.indexOf("  fastify.get('/api/alert-engine/status'", start);
    if (start < 0 || end < 0) throw Error('route boundary missing');
    new Function('fastify', 'verifyToken', 'requirePermission', 'alertRuleTemplateService', 'strictBody', 'SLIDE_MONITORING_CUTOVER',
      ts.transpileModule(source.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
    )(app, createVerifyToken(secret), requirePermission, alertRuleTemplateService, strictBody, SLIDE_MONITORING_CUTOVER);
  }, 120000);
  afterAll(async () => {
    await app.close(); vi.restoreAllMocks(); await pool?.end();
    try { await owned?.drop(); } finally { await root?.end(); }
  });
  const request = (method: 'POST' | 'PUT' | 'DELETE', payload?: unknown, id?: number) => app.inject({
    method, url: '/api/alert-rule-templates' + (id ? '/' + id : ''), headers: { authorization: 'Bearer ' + token }, ...(payload !== undefined ? { payload: payload as any } : {}),
  });
  const valid = { name: '即时模板', metric_name: 'cpu_usage', operator: '>=', threshold_template: { warning: 0, critical: 12.5 } };
  it('enforces live auth/permissions and returns 409 SLIDE_MONITORING_CUTOVER without mutating alert_rule_templates', async () => {
    const before = await pool.query('SELECT * FROM alert_rule_templates ORDER BY id');
    const created = await request('POST', { ...valid, duration_seconds: 0 });
    expect(created.statusCode).toBe(409);
    expect(created.json()).toEqual({ error: SLIDE_MONITORING_CUTOVER });
    const updated = await request('PUT', { duration_seconds: 60 }, 1);
    expect(updated.statusCode).toBe(409);
    expect(updated.json()).toEqual({ error: SLIDE_MONITORING_CUTOVER });
    const deleted = await request('DELETE', undefined, 1);
    expect(deleted.statusCode).toBe(409);
    expect(deleted.json()).toEqual({ error: SLIDE_MONITORING_CUTOVER });
    expect((await pool.query('SELECT * FROM alert_rule_templates ORDER BY id'))[0]).toEqual(before[0]);
    expect((await app.inject({ method: 'POST', url: '/api/alert-rule-templates', payload: valid })).statusCode).toBe(401);
    await pool.query('DELETE FROM role_permissions WHERE role_id=701');
    expect((await request('POST', valid)).statusCode).toBe(403);
    expect((await request('PUT', { duration_seconds: 5 }, 1)).statusCode).toBe(403);
    expect((await request('DELETE', undefined, 1)).statusCode).toBe(403);
    expect((await pool.query('SELECT * FROM alert_rule_templates ORDER BY id'))[0]).toEqual(before[0]);
  });
});
