import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import type { QueueObservation } from '../workflows/worker-runtime.js';
import type { HertzBeatReader } from '../monitoring/hertzbeat/transport.js';
import { registerPlatformStatusRoutes } from './platform-status-service.js';
import { installPlatformObservation } from './platform-observation-service.js';
import { StructuredLogEvidenceAdapter } from './structured-log-evidence-adapter.js';

describe('platform observation runtime hooks', () => {
  it('reports truncation only in component summaries with matching evictions (#1033)', async () => {
    const now = Date.parse('2026-10-12T12:00:00Z');
    const logs = new StructuredLogEvidenceAdapter(() => now, 2);
    logs.record({ component: 'queue', eventType: 'job.wait', status: 'ok' });
    const app = Fastify();
    await installPlatformObservation(app, async request => { (request as any).user = { permissions: ['config:view'] }; }, logs);
    app.get('/status', async () => ({ ok: true }));
    try {
      for (let i = 0; i < 2; i++) expect((await app.inject('/status')).statusCode).toBe(200);
      const url = `/api/platform/observations?from=${new Date(now).toISOString()}`;
      const response = await app.inject(`${url}&component=api`);
      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.logs).toMatchObject({ quality: 'good', gaps: [], groups: [expect.objectContaining({ component: 'api', count: 2 })] });
      expect(body.components).toEqual(expect.arrayContaining([
        expect.objectContaining({ component: 'api', quality: 'good', gaps: [] }),
        expect.objectContaining({ component: 'queue', quality: 'unknown', gaps: expect.arrayContaining(['LOG_BUFFER_TRUNCATED']) }),
      ]));
      expect((await app.inject(url)).json().logs).toMatchObject({ quality: 'degraded', gaps: ['LOG_BUFFER_TRUNCATED'] });
    } finally { await app.close(); }
  });
  it('uses the requested historical window for every component summary', async () => {
    const now = Date.parse('2026-10-12T12:00:00Z');
    let observedAt = now - 30 * 60_000;
    const logs = new StructuredLogEvidenceAdapter(() => observedAt);
    logs.record({ component: 'collector', eventType: 'collection.failed', status: 'failed' });
    observedAt = now;
    logs.record({ component: 'collector', eventType: 'collection.ok', status: 'ok' });
    const app = Fastify();
    await installPlatformObservation(app, async request => { (request as any).user = { permissions: ['config:view'] }; }, logs);
    try {
      const from = new Date(now - 40 * 60_000).toISOString();
      const to = new Date(now - 20 * 60_000).toISOString();
      const response = await app.inject({ url: `/api/platform/observations?from=${from}&to=${to}&component=collector` });
      expect(response.statusCode).toBe(200);
      const body = response.json();
      const collector = body.components.find((item: any) => item.component === 'collector');
      expect(body.logs.groups).toEqual([expect.objectContaining({ eventType: 'collection.failed', failures: 1 })]);
      expect(collector).toMatchObject({ groups: body.logs.groups, quality: body.logs.quality, gaps: body.logs.gaps });
      expect(body.components.find((item: any) => item.component === 'api').gaps).toContain('LOG_EVIDENCE_MISSING');
    } finally { await app.close(); }
  });
  it('exposes queue gauges only after authorization and marks store failures unknown', async () => {
    const app = Fastify();
    const queue = vi.fn(async () => ({ schemaVersion: 1, generatedAt: new Date().toISOString(),
      persistence: 'mysql', quality: 'good', types: [{ jobType: 'report.schedule', ready: 2 }], gaps: [] }));
    await installPlatformObservation(app, async request => {
      (request as any).user = { permissions: request.headers.authorization === 'admin' ? ['config:view'] : [] };
    }, new StructuredLogEvidenceAdapter(), queue as any);
    expect((await app.inject('/api/platform/observations')).statusCode).toBe(403);
    expect(queue).not.toHaveBeenCalled();
    const response = await app.inject({ url: '/api/platform/observations', headers: { authorization: 'admin' } });
    expect(response.json().queue.types[0]).toMatchObject({ jobType: 'report.schedule', ready: 2 });
    queue.mockRejectedValueOnce(new Error('private-db-password'));
    const failed = await app.inject({ url: '/api/platform/observations', headers: { authorization: 'admin' } });
    expect(failed.statusCode).toBe(200);
    expect(failed.json().queue).toMatchObject({ quality: 'unknown', gaps: ['QUEUE_STORE_UNAVAILABLE'], types: [] });
    expect(failed.body).not.toContain('private-db-password');
    await app.close();
  });
  it('accepts only bounded authenticated client event types and marks them unverified', async () => {
    const app = Fastify(); const logs = new StructuredLogEvidenceAdapter();
    await installPlatformObservation(app, async request => { (request as any).user = request.headers.authorization ? { userId: 1, permissions: ['config:view'] } : undefined; }, logs);
    expect((await app.inject({ method: 'POST', url: '/api/platform/frontend-events', payload: { eventType: 'runtime.error' } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/platform/frontend-events', headers: { authorization: 'user' }, payload: { eventType: 'runtime.error', message: 'private' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/platform/frontend-events', headers: { authorization: 'user' }, payload: { eventType: 'runtime.error', buildId: 'unknown' } })).statusCode).toBe(202);
    expect(logs.query({ component: 'frontend' }).gaps).toContain('LOG_STATUS_UNKNOWN');
    expect(JSON.stringify(logs.query({}))).not.toContain('private');
    await app.close();
  });
  it('records actual responses and protects platform log queries', async () => {
    const app = Fastify(); const logs = new StructuredLogEvidenceAdapter();
    await installPlatformObservation(app, async request => { (request as any).user = { permissions: request.headers.authorization === 'admin' ? ['config:view'] : [] }; }, logs);
    app.get('/failure', async (_request, reply) => reply.code(503).send({ error: 'unavailable' }));
    await app.inject('/failure');
    expect((await app.inject('/api/platform/observations')).statusCode).toBe(403);
    const result = await app.inject({ url: '/api/platform/observations', headers: { authorization: 'admin' } });
    expect(result.statusCode).toBe(200);
    expect(result.json().logs.groups.some((group: any) => group.failures > 0)).toBe(true);
    expect(result.json().components.find((component: any) => component.component === 'collector').quality).toBe('unknown');
    await app.close();
  });
});

it('keeps the status sources independent and refuses unprivileged or anonymous reads', async () => {
  const app = Fastify();
  const checkedAt = Date.now() - 5_000;
  const observeQueue = vi.fn<() => Promise<QueueObservation>>().mockRejectedValue(new Error('private queue failure'));
  const read = vi.fn<HertzBeatReader['read']>()
    .mockRejectedValueOnce(new Error('private monitor error'))
    .mockResolvedValueOnce({ state: 'up', checkedAt, lastSuccessAt: checkedAt });
  const execute = vi.fn(async () => [[
    { last_success_ms: checkedAt, last_failure_ms: null, last_complete_ms: checkedAt },
    { last_success_ms: checkedAt - 1, last_failure_ms: null, last_complete_ms: checkedAt },
  ], []]);
  const observeRuntime = vi.fn(() => ({ agent: 'running' as const, websocket: 'not_listening' as const }));
  registerPlatformStatusRoutes(app, async request => {
    if (request.headers.authorization) (request as any).user = {
      permissions: request.headers.authorization === 'config-reviewer' ? ['config:view'] : ['chat:view'],
    };
  }, observeQueue, { reader: { read }, pool: () => ({ execute } as never), sourceId: 'fixture' }, observeRuntime);
  try {
    for (const path of ['/api/platform/status', '/api/platform/self-check']) {
      expect((await app.inject(path)).statusCode).toBe(401);
      expect((await app.inject({ url: path, headers: { authorization: 'chat-reader' } })).statusCode).toBe(403);
    }
    expect(read).not.toHaveBeenCalled();
    expect(observeQueue).not.toHaveBeenCalled();
    expect(observeRuntime).not.toHaveBeenCalled();
    const response = await app.inject({ url: '/api/platform/status', headers: { authorization: 'config-reviewer' } });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(response.json()).toEqual({
      liveness: { state: 'unknown', checkedAt: null, lastSuccessAt: null },
      readiness: { state: 'up', checkedAt, lastSuccessAt: checkedAt },
      agent: { state: 'running', checkedAt: expect.any(Number) },
      websocket: { state: 'not_listening', checkedAt: expect.any(Number) },
      queue: { state: 'unknown', checkedAt: null, ready: null, deadLetter: null, expiredLeases: null, oldestReadyWaitMs: null },
      sync: { state: 'fresh', checkedAt, lastSuccessAt: checkedAt - 1, lagMs: expect.any(Number) },
    });
    expect(response.body).not.toContain('private');
  } finally { await app.close(); }
});
