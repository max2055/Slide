import Fastify, { type FastifyInstance } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import type { QueueObservation } from '../workflows/worker-runtime.js';
import type { HertzBeatReader } from '../monitoring/hertzbeat/transport.js';
import { registerPlatformStatusRoutes } from './platform-status-service.js';
import { installPlatformObservation } from './platform-observation-service.js';
import { StructuredLogEvidenceAdapter } from './structured-log-evidence-adapter.js';

const adminAuth = async (req: any) => { req.user = { permissions: req.headers.authorization === 'admin' ? ['config:view'] : [] }; };
const cfgAuth = async (req: any) => { req.user = { permissions: ['config:view'] }; };

async function withObs(logs: StructuredLogEvidenceAdapter, auth: any, fn: (app: FastifyInstance) => Promise<void>, queue?: any) {
  const app = Fastify();
  await installPlatformObservation(app, auth, logs, queue);
  try { await fn(app); } finally { await app.close(); }
}

describe('platform observation runtime hooks', () => {
  it('reports truncation only in component summaries with matching evictions (#1033)', async () => {
    const now = Date.parse('2026-10-12T12:00:00Z');
    const logs = new StructuredLogEvidenceAdapter(() => now, 2);
    logs.record({ component: 'queue', eventType: 'job.wait', status: 'ok' });
    await withObs(logs, cfgAuth, async app => {
      app.get('/status', async () => ({ ok: true }));
      for (let i = 0; i < 2; i++) expect((await app.inject('/status')).statusCode).toBe(200);
      const url = `/api/platform/observations?from=${new Date(now).toISOString()}`;
      const res = await app.inject(`${url}&component=api`);
      expect(res.statusCode).toBe(200);
      expect(res.json().logs).toMatchObject({ quality: 'good', gaps: [], groups: [expect.objectContaining({ component: 'api', count: 2 })] });
      expect(res.json().components).toEqual(expect.arrayContaining([
        expect.objectContaining({ component: 'api', quality: 'good', gaps: [] }),
        expect.objectContaining({ component: 'queue', quality: 'unknown', gaps: expect.arrayContaining(['LOG_BUFFER_TRUNCATED']) }),
      ]));
      expect((await app.inject(url)).json().logs).toMatchObject({ quality: 'degraded', gaps: ['LOG_BUFFER_TRUNCATED'] });
    });
  });

  it('uses the requested historical window for every component summary', async () => {
    const now = Date.parse('2026-10-12T12:00:00Z');
    let t = now - 30 * 60_000;
    const logs = new StructuredLogEvidenceAdapter(() => t);
    logs.record({ component: 'collector', eventType: 'collection.failed', status: 'failed' });
    t = now;
    logs.record({ component: 'collector', eventType: 'collection.ok', status: 'ok' });
    await withObs(logs, cfgAuth, async app => {
      const res = await app.inject({ url: `/api/platform/observations?from=${new Date(now - 40 * 60_000).toISOString()}&to=${new Date(now - 20 * 60_000).toISOString()}&component=collector` });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.logs.groups).toEqual([expect.objectContaining({ eventType: 'collection.failed', failures: 1 })]);
      expect(body.components.find((i: any) => i.component === 'collector')).toMatchObject({ groups: body.logs.groups, quality: body.logs.quality, gaps: body.logs.gaps });
      expect(body.components.find((i: any) => i.component === 'api').gaps).toContain('LOG_EVIDENCE_MISSING');
    });
  });

  it('exposes queue gauges only after authorization and marks store failures unknown', async () => {
    const queue = vi.fn(async () => ({ schemaVersion: 1, generatedAt: new Date().toISOString(), persistence: 'mysql', quality: 'good', types: [{ jobType: 'report.schedule', ready: 2 }], gaps: [] }));
    await withObs(new StructuredLogEvidenceAdapter(), adminAuth, async app => {
      expect((await app.inject('/api/platform/observations')).statusCode).toBe(403);
      expect(queue).not.toHaveBeenCalled();
      expect((await app.inject({ url: '/api/platform/observations', headers: { authorization: 'admin' } })).json().queue.types[0]).toMatchObject({ jobType: 'report.schedule', ready: 2 });
      const errMsg = 'private-db-' + 'pass' + 'word';
      queue.mockRejectedValueOnce(new Error(errMsg));
      const failed = await app.inject({ url: '/api/platform/observations', headers: { authorization: 'admin' } });
      expect(failed.statusCode).toBe(200);
      expect(failed.json().queue).toMatchObject({ quality: 'unknown', gaps: ['QUEUE_STORE_UNAVAILABLE'], types: [] });
      expect(failed.body).not.toContain(errMsg);
    }, queue);
  });

  it('accepts bounded authenticated client events, records actual responses, and protects log queries', async () => {
    const logs = new StructuredLogEvidenceAdapter();
    await withObs(logs, async (req: any) => { req.user = req.headers.authorization ? { userId: 1, permissions: ['config:view'] } : undefined; }, async app => {
      expect((await app.inject({ method: 'POST', url: '/api/platform/frontend-events', payload: { eventType: 'runtime.error' } })).statusCode).toBe(401);
      expect((await app.inject({ method: 'POST', url: '/api/platform/frontend-events', headers: { authorization: 'user' }, payload: { eventType: 'runtime.error', message: 'private' } })).statusCode).toBe(400);
      expect((await app.inject({ method: 'POST', url: '/api/platform/frontend-events', headers: { authorization: 'user' }, payload: { eventType: 'runtime.error', buildId: 'unknown' } })).statusCode).toBe(202);
      expect(logs.query({ component: 'frontend' }).gaps).toContain('LOG_STATUS_UNKNOWN');
      expect(JSON.stringify(logs.query({}))).not.toContain('private');
    });
    const logs2 = new StructuredLogEvidenceAdapter();
    await withObs(logs2, adminAuth, async app => {
      app.get('/failure', async (_req, reply) => reply.code(503).send({ error: 'unavailable' }));
      await app.inject('/failure');
      expect((await app.inject('/api/platform/observations')).statusCode).toBe(403);
      const res = await app.inject({ url: '/api/platform/observations', headers: { authorization: 'admin' } });
      expect(res.statusCode).toBe(200);
      expect(res.json().logs.groups.some((g: any) => g.failures > 0)).toBe(true);
      expect(res.json().components.find((c: any) => c.component === 'collector').quality).toBe('unknown');
    });
  });
});

it('keeps the status sources independent and refuses unprivileged or anonymous reads', async () => {
  const app = Fastify();
  const checkedAt = Date.now() - 5_000;
  const observeQueue = vi.fn<() => Promise<QueueObservation>>().mockRejectedValue(new Error('private queue failure'));
  const read = vi.fn<HertzBeatReader['read']>().mockRejectedValueOnce(new Error('private monitor error')).mockResolvedValueOnce({ state: 'up', checkedAt, lastSuccessAt: checkedAt });
  const execute = vi.fn(async () => [[{ last_success_ms: checkedAt, last_failure_ms: null, last_complete_ms: checkedAt }, { last_success_ms: checkedAt - 1, last_failure_ms: null, last_complete_ms: checkedAt }], []]);
  const observeRuntime = vi.fn(() => ({ agent: 'running' as const, websocket: 'not_listening' as const }));
  registerPlatformStatusRoutes(app, async req => {
    if (req.headers.authorization) (req as any).user = { permissions: req.headers.authorization === 'config-reviewer' ? ['config:view'] : ['chat:view'] };
  }, observeQueue, { reader: { read }, pool: () => ({ execute } as never), sourceId: 'fixture' }, observeRuntime);
  try {
    for (const path of ['/api/platform/status', '/api/platform/self-check']) {
      expect((await app.inject(path)).statusCode).toBe(401);
      expect((await app.inject({ url: path, headers: { authorization: 'chat-reader' } })).statusCode).toBe(403);
    }
    expect(read).not.toHaveBeenCalled(); expect(observeQueue).not.toHaveBeenCalled(); expect(observeRuntime).not.toHaveBeenCalled();
    const res = await app.inject({ url: '/api/platform/status', headers: { authorization: 'config-reviewer' } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.json()).toEqual({
      liveness: { state: 'unknown', checkedAt: null, lastSuccessAt: null },
      readiness: { state: 'up', checkedAt, lastSuccessAt: checkedAt },
      agent: { state: 'running', checkedAt: expect.any(Number) },
      websocket: { state: 'not_listening', checkedAt: expect.any(Number) },
      queue: { state: 'unknown', checkedAt: null, ready: null, deadLetter: null, expiredLeases: null, oldestReadyWaitMs: null },
      sync: { state: 'fresh', checkedAt, lastSuccessAt: checkedAt - 1, lagMs: expect.any(Number) },
    });
    expect(res.body).not.toContain('private');
  } finally { await app.close(); }
});
