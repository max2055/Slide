import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerResourceRoutes } from './resource-routes.js';
import type { ResourceMonitoringOverview } from '../monitoring/hertzbeat/contract.js';
import type { ActorContext } from '../auth/actor-context.js';
import { ResourceDiagnosticService } from './resource-diagnostic-service.js';
const actor: ActorContext = { userId: 1, username: 'test', roles: [], permissions: ['*'], sessionVersion: 1, instanceScopes: {}, requestId: 'test' };
const apps: ReturnType<typeof Fastify>[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map(app => app.close())); });

// GitHub #366: exercise the HTTP parser and the real diagnostic service together.
describe('observation limit contract', () => {
  it('rejects malformed limits before reads and retains integer clamping through HTTP', async () => {
    const app = Fastify(); apps.push(app);
    const observations = vi.fn(async () => []);
    const service = new ResourceDiagnosticService({ list: async () => [], detail: async () => null,
      observations, relations: async () => [], alerts: async () => [] });
    await registerResourceRoutes(app, async request => { (request as any).user = actor; }, service);
    const base = await app.listen({ host: '127.0.0.1', port: 0 });
    for (const type of ['instance', 'server', 'network_device']) {
      for (const raw of ['abc', 'NaN', 'Infinity', '-Infinity', '3.5', '', ' ', '9007199254740992', '1&limit=2']) {
        const response = await fetch(`${base}/api/resources/${type}/2/observations?limit=${raw === '1&limit=2' ? raw : encodeURIComponent(raw)}`);
        expect(response.status, raw).toBe(400);
        expect(await response.json()).toEqual({ error: 'OBSERVATION_LIMIT_INVALID' });
      }
    }
    expect(observations).not.toHaveBeenCalled();
    for (const [raw, expected] of [[undefined, 200], ['-1', 1], ['0', 1], ['1', 1], ['199', 199], ['200', 200], ['201', 200]] as const) {
      const response = await fetch(`${base}/api/resources/server/2/observations${raw === undefined ? '' : `?limit=${raw}`}`);
      expect(response.status).toBe(200);
      expect(observations).toHaveBeenLastCalledWith({ type: 'server', id: 2 }, actor, { metricIds: undefined, limit: expected });
      await response.body?.cancel();
    }
  });
});

describe('single-resource overview route', () => {
  it('returns single resource overview and rejects invalid refs', async () => {
    const app = Fastify(); apps.push(app);
    const service = new ResourceDiagnosticService({
      list: async () => [],
      detail: async (ref) => ({ resource: ref, label: 'kylin', status: 'offline', attributes: { lastCheckAt: null } }),
      observations: async () => [],
      relations: async () => [],
      alerts: async () => [],
    });
    await registerResourceRoutes(app, async request => { (request as any).user = actor; }, service);
    expect((await app.inject('/api/resources/invalid/2/overview')).statusCode).toBe(400);
    const ok = await app.inject('/api/resources/server/2/overview');
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ schemaVersion: 1, item: { resource: { type: 'server', id: 2 }, status: 'unknown' } });
  });
});

describe('resource overview under the HertzBeat monitoring cutover', () => {
  it('reads native monitoring for the overview and single-item API while retaining the authorized Slide topology', async () => {
    const app = Fastify(); apps.push(app);
    const ref = { type: 'instance', id: 1 } as const;
    const target = { type: 'server', id: 2 } as const;
    const row = { resource: ref, label: 'fixture', status: 'inactive', attributes: { dbType: 'postgresql' } };
    const list = vi.fn(async () => [row]);
    const detail = vi.fn(async () => row);
    const observations = vi.fn(async () => []);
    const alerts = vi.fn(async () => []);
    const service = new ResourceDiagnosticService({ list, detail, observations, alerts,
      relations: async () => [{ source: ref, target, relationType: 'runs_on', provenance: 'manual',
        metadata: {}, validFrom: new Date(0), validUntil: null }],
    });
    const monitoring: ResourceMonitoringOverview = {
      task: 'up', sample: 'fresh', sampleAt: Date.now(), alertCount: 1, alertSeverity: 'warning', alertId: 901,
    };
    const readMonitoring = vi.fn(async () => new Map([['instance:1', monitoring]]));
    await registerResourceRoutes(app, async request => { Object.assign(request, { user: actor }); }, service, readMonitoring);
    const overview = await app.inject('/api/resources/overview');
    expect(overview.statusCode).toBe(200);
    expect(overview.json()).toMatchObject({
      summary: { total: 1, fresh: 1, unresolvedAlerts: 1, impactedResources: 1 },
      items: [{ resource: ref, status: 'warning', monitoring, impactScope: [target] }],
    });
    const single = await app.inject('/api/resources/instance/1/overview');
    expect(single.statusCode).toBe(200);
    expect(single.json()).toMatchObject({ item: { monitoring, impactScope: [target] } });
    expect(single.json().item).not.toHaveProperty('alertIds');
    expect(list).toHaveBeenCalledWith(actor, { inventoryOnly: true });
    expect(detail).toHaveBeenCalledWith(ref, actor, { inventoryOnly: true });
    expect(readMonitoring).toHaveBeenNthCalledWith(1, actor, [ref]);
    expect(readMonitoring).toHaveBeenNthCalledWith(2, actor, [ref]);
    expect(observations).not.toHaveBeenCalled();
    expect(alerts).not.toHaveBeenCalled();
  });

  it('does not return an in-flight monitoring snapshot after a relevant grant is revoked', async () => {
    const app = Fastify(); apps.push(app);
    const ref = { type: 'server', id: 2 } as const;
    const original: ActorContext = { ...actor, permissions: ['servers:view', 'alert:view'] };
    let live = original;
    const row = { resource: ref, label: 'fixture', status: 'online', attributes: {} };
    const service = new ResourceDiagnosticService({ list: async () => [row], detail: async () => row,
      observations: async () => [], alerts: async () => [], relations: async () => [],
    }, { reloadActor: async () => live });
    await registerResourceRoutes(app, async request => { Object.assign(request, { user: original }); }, service,
      async () => {
        live = { ...original, permissions: ['servers:view'] };
        return new Map([['server:2', { task: 'up', sample: 'fresh', sampleAt: 1,
          alertCount: 1, alertSeverity: 'warning', alertId: 5 }]]);
      });
    const response = await app.inject('/api/resources/overview');
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: 'POLICY_FORBIDDEN' });
  });

  it('accepts hyphenated HertzBeat metricIds and propagates upstream unavailability on /observations', async () => {
    const app = Fastify(); apps.push(app);
    const observations = vi.fn(async () => [{
      resource: { type: 'server' as const, id: 2 },
      metricId: 'linux.disk.usage-by-mount',
      dimensions: { mounted: '/' },
      value: 51,
      observedAt: new Date('2026-12-15T10:00:00.000Z'),
      validUntil: new Date('2026-12-15T10:03:00.000Z'),
      quality: 'good' as const,
      source: 'hertzbeat',
    }]);
    const service = new ResourceDiagnosticService({
      list: async () => [], detail: async () => null, observations, relations: async () => [], alerts: async () => [],
    });
    await registerResourceRoutes(app, async request => { Object.assign(request, { user: actor }); }, service);

    const ok = await app.inject('/api/resources/server/2/observations?metricIds=linux.disk.usage-by-mount,linux.cpu.usage');
    expect(ok.statusCode).toBe(200);
    expect(ok.json().observations).toHaveLength(1);
    expect(observations).toHaveBeenCalledWith(
      { type: 'server', id: 2 },
      actor,
      { metricIds: ['linux.disk.usage-by-mount', 'linux.cpu.usage'], limit: 200 },
    );

    observations.mockRejectedValueOnce(new Error('HERTZBEAT_MONITORING_UNAVAILABLE'));
    const failed = await app.inject('/api/resources/server/2/observations');
    expect(failed.statusCode).toBe(500);
    expect(failed.json()).toEqual({ error: 'HERTZBEAT_MONITORING_UNAVAILABLE' });
  });
});
