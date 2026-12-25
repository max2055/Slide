import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createVerifyToken } from './auth-middleware.js';
import { registerHealthRoutes } from './health-routes.js';
import { registerHttpSecurity } from './security/http-security.js';

const snapshot = { status: 'ok', checkedAt: '2026-09-17T00:00:00.000Z', truth: { ready: true }, extra: ['preserved'] };
const apps: ReturnType<typeof Fastify>[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map(app => app.close())); });

function setup(readiness?: () => Promise<boolean>) {
  const app = Fastify(); apps.push(app);
  const authenticateAccessToken = vi.fn(async (tok: string) => {
    if (tok === 'invalid') throw new Error('invalid');
    return { userId: 2, username: 'reader', roles: [], permissions: tok === 'allowed' ? ['config:view'] : [] };
  });
  const checker = { healthOverview: vi.fn().mockResolvedValue(snapshot) };
  registerHealthRoutes(app, createVerifyToken('fixture-verify-val', { authenticateAccessToken } as any), checker, readiness);
  return { app, checker };
}

describe('health API routes', () => {
  it('serves public liveness and readiness probes with security hooks and error concealment', async () => {
    const prod = Fastify(); apps.push(prod);
    await registerHttpSecurity(prod, { NODE_ENV: 'production', CORS_ORIGINS: 'https://slide.example.com' });
    registerHealthRoutes(prod, async () => {}, { healthOverview: async () => snapshot } as any, async () => false);
    const prodReady = await prod.inject('/api/health/ready');
    expect(prodReady.statusCode).toBe(503); expect(prodReady.json()).toEqual({ ready: false });

    for (const ready of [true, false]) {
      const { app, checker } = setup(async () => ready);
      const res = await app.inject('/api/health/ready');
      expect(res.statusCode).toBe(ready ? 200 : 503); expect(res.json()).toEqual({ ready });
      expect(checker.healthOverview).not.toHaveBeenCalled();
    }
    const { app: errApp } = setup(async () => { throw new Error('private database configuration'); });
    const failed = await errApp.inject('/api/health/ready');
    expect(failed.statusCode).toBe(503); expect(failed.json()).toEqual({ ready: false });
    expect((await errApp.inject('/api/health')).statusCode).toBe(200);

    const { app, checker } = setup();
    const health = await app.inject('/api/health');
    expect(health.statusCode).toBe(200);
    expect(health.json()).toEqual({ status: 'ok', timestamp: expect.any(String) });
    expect(new Date(health.json().timestamp).toISOString()).toBe(health.json().timestamp);
    expect(checker.healthOverview).not.toHaveBeenCalled();
  });

  describe.each(['overview', 'consistency', 'readiness'] as const)('%s route', route => {
    it.each([undefined, 'invalid', 'denied'])('rejects %s authentication/permission before checking health', async cred => {
      const { app, checker } = setup();
      const res = await app.inject({ url: `/api/health/${route}`, headers: cred ? { authorization: `Bearer ${cred}` } : {} });
      expect(res.statusCode).toBe(cred === 'denied' ? 403 : 401);
      expect(checker.healthOverview).not.toHaveBeenCalled();
    });
    it.each(['', '?refresh=true', '?refresh=false', '?refresh=TRUE', '?refresh=1'])('preserves snapshot projection and strict refresh for %s', async refresh => {
      const { app, checker } = setup();
      const res = await app.inject({ url: `/api/health/${route}${refresh}`, headers: { authorization: 'Bearer allowed' } });
      expect(res.statusCode).toBe(200);
      const { truth, ...consistency } = snapshot;
      expect(res.json()).toEqual(route === 'overview' ? snapshot : route === 'readiness' ? truth : consistency);
      expect(checker.healthOverview).toHaveBeenCalledExactlyOnceWith(refresh === '?refresh=true');
    });
    it('preserves error status and payload', async () => {
      const { app, checker } = setup();
      checker.healthOverview.mockRejectedValueOnce(new Error('snapshot failed'));
      const res = await app.inject({ url: `/api/health/${route}`, headers: { authorization: 'Bearer allowed' } });
      expect(res.statusCode).toBe(500); expect(res.json()).toEqual({ error: 'snapshot failed' });
    });
  });

  it('serves HertzBeat-cutover overview/consistency/readiness DTOs cleanly', async () => {
    const app = Fastify(); apps.push(app);
    const hbOverview = {
      timestamp: '2026-12-15T10:00:00.000Z', summary: { pass: 7, warn: 2, fail: 0, deferred: 0, total: 9 },
      checks: [
        { id: 'hertzbeat_binding_integrity', label: 'HertzBeat 监控绑定一致性', category: 'platform', status: 'pass', severity: 'info', summary: '一致' },
        { id: 'metrics_freshness', label: 'HertzBeat 指标采集新鲜度', category: 'metrics', status: 'warn', severity: 'minor', summary: 'HertzBeat 监控未配置' },
      ],
      readiness: { db_connected: true, db_reachable: true, llm_provider: true, cron_running: true, agent_engine: true },
      truth: {
        controlPlane: { status: 'healthy', numerator: 1, denominator: 1, failedRefs: [] },
        managedAvailability: { status: 'unknown', numerator: 0, denominator: 1, failedRefs: [{ type: 'instance', id: 1 }], reason: 'hertzbeat_not_configured' },
        dataFreshness: { status: 'unknown', numerator: 0, denominator: 1, failedRefs: [{ type: 'instance', id: 1 }], reason: 'hertzbeat_not_configured' },
        workflow: { status: 'healthy', numerator: 1, denominator: 1, failedRefs: [] }, overall: 'unknown',
      },
    };
    registerHealthRoutes(app, async req => { (req as any).user = { userId: 1, username: 'ops', roles: [], permissions: ['config:view'] }; }, { healthOverview: vi.fn().mockResolvedValue(hbOverview) } as any);
    expect((await app.inject('/api/health/overview')).json()).toEqual(hbOverview);
    expect((await app.inject('/api/health/readiness')).json()).toEqual(hbOverview.truth);
    const consistency = (await app.inject('/api/health/consistency')).json();
    expect(consistency.checks).toEqual(hbOverview.checks); expect(consistency).not.toHaveProperty('truth');
  });
});
