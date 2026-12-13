import { readFileSync } from 'node:fs';
import Fastify from 'fastify';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { requirePermission } from './auth/require-permission.js';
import { SLIDE_MONITORING_CUTOVER } from './monitoring/hertzbeat/cutover.js';

// Execute the actual retired /api/alert-rules write handlers from server.ts.
const source = readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
const start = source.indexOf("  fastify.post('/api/alert-rules'");
const end = source.indexOf('  // ========== 告警模板 API ==========', start);
if (start < 0 || end < 0) throw new Error('alert-rules route boundary missing');
const routes = source.slice(start, end);

async function request(
  method: 'POST' | 'PUT' | 'DELETE',
  body: Record<string, unknown> | undefined,
  options: {
    authenticated?: boolean;
    permissions?: string[];
    scopeAllowed?: boolean;
    ruleFound?: boolean;
  } = {},
) {
  const { authenticated = true, permissions = ['alert:manage', 'instance:*'], scopeAllowed = true, ruleFound = true } = options;
  const app = Fastify();
  const validateAlertRuleInstanceIds = vi.fn((_req: unknown, reply: any, value: unknown) => {
    if (!scopeAllowed) {
      reply.code(403).send({ error: 'INSTANCE_SCOPE_DENIED' });
      return undefined;
    }
    return value ?? null;
  });
  const requireAlertRuleAccess = vi.fn(async (_req: unknown, reply: any) => {
    if (!ruleFound) {
      reply.code(404).send({ error: '告警规则不存在' });
      return null;
    }
    return { id: 99, target_type: 'instance', metric_name: 'connections', instance_ids: [1] };
  });
  const verifyToken = async (req: any, reply: any) => {
    if (!authenticated) return reply.code(401).send({ error: 'AUTH_REQUIRED' });
    req.user = { userId: 7, permissions, instanceScopes: {} };
  };
  const code = ts.transpileModule(routes, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  new Function('fastify', 'verifyToken', 'requirePermission', 'validateAlertRuleInstanceIds',
    'requireAlertRuleAccess', 'SLIDE_MONITORING_CUTOVER', code)(
    app, verifyToken, requirePermission, validateAlertRuleInstanceIds, requireAlertRuleAccess, SLIDE_MONITORING_CUTOVER,
  );
  try {
    const response = await app.inject({
      method,
      url: method === 'POST' ? '/api/alert-rules' : '/api/alert-rules/99',
      ...(body !== undefined ? { payload: body } : {}),
    });
    return {
      status: response.statusCode,
      cacheControl: response.headers['cache-control'],
      body: response.json(),
      validateAlertRuleInstanceIds,
      requireAlertRuleAccess,
    };
  } finally {
    await app.close();
  }
}

describe('retired local /api/alert-rules write endpoints', () => {
  it('enforces auth, alert:manage, and instance scope before returning 409 SLIDE_MONITORING_CUTOVER on POST', async () => {
    expect((await request('POST', { metric_name: 'connections' }, { authenticated: false })).status).toBe(401);
    expect((await request('POST', { metric_name: 'connections' }, { permissions: ['alert:view'] })).status).toBe(403);
    expect((await request('POST', { metric_name: 'connections', instance_ids: [9] }, { scopeAllowed: false })).status).toBe(403);

    const retired = await request('POST', { name: 'conn-high', metric_name: 'connections', operator: '>', threshold: 99, instance_ids: [1] });
    expect(retired.status).toBe(409);
    expect(retired.cacheControl).toBe('private, no-store');
    expect(retired.body).toEqual({ error: SLIDE_MONITORING_CUTOVER });
    expect(retired.validateAlertRuleInstanceIds).toHaveBeenCalledOnce();
  });

  it('enforces auth, alert:manage, rule access, and scope before returning 409 SLIDE_MONITORING_CUTOVER on PUT and DELETE', async () => {
    expect((await request('PUT', { enabled: false }, { authenticated: false })).status).toBe(401);
    expect((await request('PUT', { enabled: false }, { permissions: ['alert:view'] })).status).toBe(403);
    expect((await request('PUT', { enabled: false }, { ruleFound: false })).status).toBe(404);
    expect((await request('PUT', { instance_ids: [9] }, { scopeAllowed: false })).status).toBe(403);

    const retiredPut = await request('PUT', { threshold: 50, enabled: true });
    expect(retiredPut.status).toBe(409);
    expect(retiredPut.cacheControl).toBe('private, no-store');
    expect(retiredPut.body).toEqual({ error: SLIDE_MONITORING_CUTOVER });
    expect(retiredPut.requireAlertRuleAccess).toHaveBeenCalledOnce();

    expect((await request('DELETE', undefined, { authenticated: false })).status).toBe(401);
    expect((await request('DELETE', undefined, { permissions: ['alert:view'] })).status).toBe(403);
    expect((await request('DELETE', undefined, { ruleFound: false })).status).toBe(404);

    const retiredDelete = await request('DELETE', undefined);
    expect(retiredDelete.status).toBe(409);
    expect(retiredDelete.cacheControl).toBe('private, no-store');
    expect(retiredDelete.body).toEqual({ error: SLIDE_MONITORING_CUTOVER });
    expect(retiredDelete.requireAlertRuleAccess).toHaveBeenCalledOnce();
  });
});
