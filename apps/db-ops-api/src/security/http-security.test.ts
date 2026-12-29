import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_BODY_LIMIT, createLoginIpRateLimit, loginRateLimitConfig, registerHttpSecurity, resolveCorsOrigins } from './http-security.js';
import { resolveApiProxyTrust } from '../config/api-proxy.js';
import { securityEventService } from './security-event-service.js';

const apps: ReturnType<typeof Fastify>[] = [];

async function makeApp(env: NodeJS.ProcessEnv = { NODE_ENV: 'test', CORS_ORIGINS: 'https://slide.example.com' }, opts?: Parameters<typeof Fastify>[0]) {
  const fastify = Fastify({ bodyLimit: API_BODY_LIMIT, ...opts });
  apps.push(fastify);
  await registerHttpSecurity(fastify, env);
  fastify.post('/login', { onRequest: createLoginIpRateLimit(fastify), config: { rateLimit: loginRateLimitConfig } }, async (req) => ({ ok: true, ip: req.ip }));
  fastify.post('/echo', async () => ({ ok: true }));
  fastify.get('/failure', async (_req, reply) => reply.code(500).send({ error: 'password=secret', stack: 'internal' }));
  fastify.get('/api/schema/snapshot/:instanceId', async (_req, reply) => reply.code(500).send({ error: 'SCHEMA_READ_FAILED', detail: 'private store details' }));
  fastify.get('/sandbox-failure', async (_req, reply) => reply.code(503).send({ reasonCode: 'SANDBOX_NOT_READY', detail: 'hidden' }));
  fastify.get('/sandbox-network-failure', async (_req, reply) => reply.code(503).send({ reasonCode: 'SANDBOX_NETWORK_NOT_READY', detail: 'hidden' }));
  fastify.get('/backup-failure', async (_req, reply) => reply.code(502).send({ error: 'SSH_CONNECT_FAILED', detail: 'password=secret', stack: 'internal' }));
  fastify.get('/unknown-backup-failure', async (_req, reply) => reply.code(502).send({ error: 'SSH_UNKNOWN_SECRET', detail: 'password=secret' }));
  return fastify;
}

describe('HTTP security boundary', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(apps.splice(0).map((f) => f.close()));
  });

  it('fails closed when production CORS origins are missing', () => {
    expect(() => resolveCorsOrigins({ NODE_ENV: 'production' } as NodeJS.ProcessEnv)).toThrow('CORS_ORIGINS_REQUIRED');
  });

  it('sets security headers and enforces the configured CORS origin', async () => {
    const fastify = await makeApp();
    const allowed = await fastify.inject({ method: 'GET', url: '/failure', headers: { origin: 'https://slide.example.com' } });
    expect(allowed.headers['content-security-policy']).toContain("default-src 'self'");
    expect(allowed.headers['x-content-type-options']).toBe('nosniff');
    expect(allowed.headers['access-control-allow-origin']).toBe('https://slide.example.com');
    const denied = await fastify.inject({ method: 'GET', url: '/failure', headers: { origin: 'https://evil.example.com' } });
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();
  });

  it.each([
    ['/failure', 500, { error: 'INTERNAL_ERROR' }, 'secret'],
    ['/api/schema/snapshot/1', 500, { error: 'SCHEMA_READ_FAILED' }, 'private'],
    ['/sandbox-failure', 503, { reasonCode: 'SANDBOX_NOT_READY' }, 'hidden'],
    ['/sandbox-network-failure', 503, { reasonCode: 'SANDBOX_NETWORK_NOT_READY' }, 'hidden'],
    ['/backup-failure', 502, { error: 'SSH_CONNECT_FAILED' }, 'secret'],
    ['/unknown-backup-failure', 502, { error: 'INTERNAL_ERROR' }, 'secret'],
  ] as const)('sanitizes 5xx payload for %s', async (url, statusCode, expected, forbidden) => {
    const fastify = await makeApp();
    const response = await fastify.inject({ method: 'GET', url });
    expect(response.statusCode).toBe(statusCode);
    expect(response.json()).toEqual(expected);
    expect(response.body).not.toContain(forbidden);
  });

  it.each([
    ['SNMP probe 502 (#1154)', { NODE_ENV: 'production', CORS_ORIGINS: 'https://slide.example.com' }, 502,
      ['SNMP_TIMEOUT', 'SNMP_AUTH_FAILED', 'SNMP_RESPONSE_INVALID', 'SNMP_TARGET_DENIED', 'SNMP_TARGET_POLICY_NOT_CONFIGURED', 'SNMP_UNSUPPORTED_SECURITY', 'COLLECTION_DISABLED', 'RESOURCE_STORE_UNAVAILABLE', 'SSH_HOST_KEY_MISMATCH'],
      ['SNMP_INTERNAL_SECRET', 'snmp_timeout', 'SNMP_TIMEOUT ', 'SSH_HOST_KEY_MISMATCH:10.0.0.1', 'NETWORK_DEVICE_OPERATION_FAILED']],
    ['capability evidence 503', { NODE_ENV: 'test' }, 503,
      ['CAPABILITY_EVIDENCE_EXPIRED', 'CAPABILITY_EVIDENCE_INVALID', 'CAPABILITY_EVIDENCE_UNAVAILABLE', 'CAPABILITY_EVIDENCE_COMMIT_UNKNOWN'],
      ['CAPABILITY_EVIDENCE_UNKNOWN']],
    ['instance removal 503 (#1184)', { NODE_ENV: 'production', CORS_ORIGINS: 'https://slide.example.com' }, 503,
      ['INSTANCE_REMOVAL_FAILED', 'INSTANCE_CLEANUP_UNAVAILABLE', 'INSTANCE_REMOVAL_INTENT_FAILED', 'HERTZBEAT_SYNC_TRIGGER_UNAVAILABLE'],
      ['INSTANCE_REMOVAL_SECRET']],
  ] as const)('preserves allowlisted %s codes while masking unknown errors', async (_label, env, statusCode, publicCodes, maskedCodes) => {
    const fastify = await makeApp(env);
    fastify.post('/coded-failure', async (req, reply) =>
      reply.code(statusCode).send({ success: false, error: (req.body as { code: string }).code, lifecycle_state: 'deleting', detail: 'internal detail', stack: 'internal' }));
    for (const code of [...publicCodes, ...maskedCodes]) {
      const response = await fastify.inject({ method: 'POST', url: '/coded-failure', payload: { code } });
      expect(response.statusCode).toBe(statusCode);
      expect(response.json()).toEqual({ error: (publicCodes as readonly string[]).includes(code) ? code : 'INTERNAL_ERROR' });
      expect(response.body).not.toContain('internal');
    }
  });

  it('preserves SLIDE_DIAGNOSIS_CONNECTION_UNAVAILABLE and SOURCE_UNAVAILABLE on 503 in production without leaking details (#1260)', async () => {
    const fastify = await makeApp({ NODE_ENV: 'production', CORS_ORIGINS: 'https://slide.example.com' });
    fastify.get('/schema-unavailable', async (_req, reply) => reply.code(503).send({ error: '无法获取结构目录，实例未连接', code: 'SLIDE_DIAGNOSIS_CONNECTION_UNAVAILABLE', detail: 'password=secret', stack: 'internal' }));
    fastify.get('/schema-untrusted-error', async (_req, reply) => reply.code(503).send({ error: 'connect ECONNREFUSED 10.0.0.5:5432 password=secret', code: 'SLIDE_DIAGNOSIS_CONNECTION_UNAVAILABLE', stack: 'internal' }));
    fastify.get('/databases-unavailable', async (_req, reply) => reply.code(503).send({ error: 'SOURCE_UNAVAILABLE', detail: 'password=secret' }));
    fastify.get('/unknown-coded-error', async (_req, reply) => reply.code(503).send({ error: 'password=secret', code: 'UNKNOWN_CONNECTION_CODE' }));

    const checks: Array<[string, Record<string, unknown>, string[]]> = [
      ['/schema-unavailable', { error: '无法获取结构目录，实例未连接', code: 'SLIDE_DIAGNOSIS_CONNECTION_UNAVAILABLE' }, ['secret', 'internal']],
      ['/schema-untrusted-error', { error: 'SLIDE_DIAGNOSIS_CONNECTION_UNAVAILABLE', code: 'SLIDE_DIAGNOSIS_CONNECTION_UNAVAILABLE' }, ['ECONNREFUSED', 'secret']],
      ['/databases-unavailable', { error: 'SOURCE_UNAVAILABLE' }, ['secret']],
      ['/unknown-coded-error', { error: 'INTERNAL_ERROR' }, ['secret']],
    ];
    for (const [url, expected, forbidden] of checks) {
      const res = await fastify.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual(expected);
      for (const word of forbidden) expect(res.body).not.toContain(word);
    }
  });

  it('preserves PLATFORM_UNAVAILABLE through preSerialization->onSend and allowlists critical 5xx / unknown-receipt codes', async () => {
    const fastify = await makeApp({ NODE_ENV: 'production', CORS_ORIGINS: 'https://slide.example.com' });
    let degraded = false;
    fastify.addHook('onSend', async (_req, reply, payload) => {
      if (reply.statusCode === 503 && typeof payload === 'string' && payload.includes('PLATFORM_UNAVAILABLE')) degraded = true;
      return payload;
    });
    fastify.get('/platform-down', async (_req, reply) => reply.code(503).send({ error: 'PLATFORM_UNAVAILABLE', message: 'secret detail' }));
    fastify.get('/batch-unknown', async (_req, reply) => reply.code(503).send({ reasonCode: 'AGENT_APPROVAL_BATCH_REVIEW_OUTCOME_UNKNOWN', detail: 'secret' }));
    fastify.get('/retry-unknown', async (_req, reply) => reply.code(503).send({ reasonCode: 'RETRY_OUTCOME_UNCONFIRMED', detail: 'secret' }));
    fastify.get('/queue-down', async (_req, reply) => reply.code(503).send({ error: 'INVESTIGATION_QUEUE_UNAVAILABLE', detail: 'secret' }));
    fastify.get('/ssh-audit-down', async (_req, reply) => reply.code(503).send({ error: 'SSH_TRUST_AUDIT_UNAVAILABLE', detail: 'secret' }));
    fastify.get('/discovery-502', async (_req, reply) => reply.code(502).send({ error: 'MODEL_DISCOVERY_HTTP_502：加载模型失败，请检查认证、权限或供应商服务', detail: 'secret' }));
    fastify.get('/discovery-forged', async (_req, reply) => reply.code(502).send({ error: 'MODEL_DISCOVERY_CONNECTION_FAILED：leaked secret', detail: 'secret' }));

    const pDown = await fastify.inject({ method: 'GET', url: '/platform-down' });
    expect(pDown.statusCode).toBe(503);
    expect(pDown.json()).toEqual({ error: 'PLATFORM_UNAVAILABLE' });
    expect(pDown.body).not.toContain('secret');
    expect(degraded).toBe(true);

    expect((await fastify.inject({ method: 'GET', url: '/batch-unknown' })).json()).toEqual({ reasonCode: 'AGENT_APPROVAL_BATCH_REVIEW_OUTCOME_UNKNOWN' });
    expect((await fastify.inject({ method: 'GET', url: '/retry-unknown' })).json()).toEqual({ reasonCode: 'RETRY_OUTCOME_UNCONFIRMED' });
    expect((await fastify.inject({ method: 'GET', url: '/queue-down' })).json()).toEqual({ error: 'INVESTIGATION_QUEUE_UNAVAILABLE' });
    expect((await fastify.inject({ method: 'GET', url: '/ssh-audit-down' })).json()).toEqual({ error: 'SSH_TRUST_AUDIT_UNAVAILABLE' });
    expect((await fastify.inject({ method: 'GET', url: '/discovery-502' })).json()).toEqual({ error: 'MODEL_DISCOVERY_HTTP_502：加载模型失败，请检查认证、权限或供应商服务' });
    expect((await fastify.inject({ method: 'GET', url: '/discovery-forged' })).json()).toEqual({ error: 'INTERNAL_ERROR' });
  });

  it('enforces the explicit body limit', async () => {
    const fastify = await makeApp();
    expect((await fastify.inject({ method: 'POST', url: '/echo', payload: { value: 'x'.repeat(API_BODY_LIMIT) } })).statusCode).toBe(413);
  });

  it('rate limits login attempts by normalized account', async () => {
    const record = vi.spyOn(securityEventService, 'record').mockResolvedValue();
    const fastify = await makeApp();
    const statuses = [];
    for (let i = 0; i < 6; i++) statuses.push((await fastify.inject({ method: 'POST', url: '/login', payload: { username: 'ADMIN' } })).statusCode);
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'login_rate_limited', reasonCode: 'LOGIN_RATE_LIMIT_EXCEEDED', resourceType: 'auth-login' }));
  });

  it('allows different accounts on one IP but caps an account across IPs (#375)', async () => {
    vi.spyOn(securityEventService, 'record').mockResolvedValue();
    const fastify = await makeApp();
    for (let i = 0; i < 6; i++) expect((await fastify.inject({ method: 'POST', url: '/login', payload: { username: `user${i}` } })).statusCode).toBe(200);
    for (let i = 0; i < 6; i++) {
      expect((await fastify.inject({ method: 'POST', url: '/login', remoteAddress: `192.0.2.${i + 1}`, payload: { username: i % 2 ? ' ADMIN ' : 'admin' } })).statusCode).toBe(i < 5 ? 200 : 429);
    }
  });

  it('caps independent IP abuse including malformed JSON and forged forwarding headers', async () => {
    vi.spyOn(securityEventService, 'record').mockResolvedValue();
    const fastify = await makeApp();
    for (let i = 0; i < 31; i++) {
      const response = await fastify.inject({
        method: 'POST', url: '/login',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': `192.0.2.${i + 1}`, forwarded: `for=192.0.2.${i + 1}` },
        payload: i < 10 ? '{' : JSON.stringify({ username: `user${i}` }),
      });
      expect(response.statusCode).toBe(i === 30 ? 429 : i < 10 ? 400 : 200);
      if (i === 30) expect(Number(response.headers['retry-after'])).toBeGreaterThan(0);
    }
  });

  it('bounds missing/malformed usernames and restores both budgets after the window', async () => {
    vi.spyOn(securityEventService, 'record').mockResolvedValue();
    const fastify = await makeApp();
    for (const [i, payload] of [{}, { username: null }, { username: [] }, { username: {} }, { username: '' }, { username: 1 }].entries()) {
      expect((await fastify.inject({ method: 'POST', url: '/login', payload })).statusCode).toBe(i < 5 ? 200 : 429);
    }
    for (let i = 0; i < 25; i++) await fastify.inject({ method: 'POST', url: '/login', payload: { username: `u${i}` } });
    const now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now + 61_000);
    expect((await fastify.inject({ method: 'POST', url: '/login', payload: {} })).statusCode).toBe(200);
  });

  it('resolves client budgets through the ordered proxy configuration (#1020)', async () => {
    vi.spyOn(securityEventService, 'record').mockResolvedValue();
    const frontendProxy = '192.0.2.2', tlsEdge = '192.0.2.3';
    const fastify = await makeApp({ NODE_ENV: 'test' }, { trustProxy: resolveApiProxyTrust({ API_TRUSTED_PROXY_IPS: `${frontendProxy},${tlsEdge}` }) });
    for (let i = 0; i < 6; i++) {
      const response = await fastify.inject({ method: 'POST', url: '/login', remoteAddress: frontendProxy, headers: { 'x-forwarded-for': `198.51.100.${i + 1}, ${tlsEdge}` }, payload: { username: 'same' } });
      expect(response.statusCode).toBe(i < 5 ? 200 : 429);
      if (i === 0) expect(response.json().ip).toBe('198.51.100.1');
    }
    const diagnostic = await fastify.inject({ method: 'POST', url: '/login', remoteAddress: frontendProxy, headers: { 'x-forwarded-for': '192.0.2.20' }, payload: { username: 'diagnostic' } });
    expect(diagnostic.json().ip).toBe('192.0.2.20');
  });
});
