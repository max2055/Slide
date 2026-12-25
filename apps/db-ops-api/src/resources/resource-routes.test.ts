import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerResourceRoutes } from './resource-routes.js';
import type { ResourceMonitoringOverview } from '../monitoring/hertzbeat/contract.js';
import type { ActorContext } from '../auth/actor-context.js';
import { ResourceDiagnosticService } from './resource-diagnostic-service.js';

const actor: ActorContext = { userId: 1, username: 'test', roles: [], permissions: ['*'], sessionVersion: 1, instanceScopes: {}, requestId: 'test' };
const apps: ReturnType<typeof Fastify>[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map(a => a.close())); });

describe('resource HTTP routes (#366 & HertzBeat monitoring cutover)', () => {
  it('validates observation limits over HTTP, parses hyphenated metricIds, and propagates upstream unavailability', async () => {
    const app = Fastify(); apps.push(app);
    const observations = vi.fn(async () => [] as any[]);
    await registerResourceRoutes(app, async req => { Object.assign(req, { user: actor }); }, new ResourceDiagnosticService({ list: async () => [], detail: async () => null, observations, relations: async () => [], alerts: async () => [] }));
    const base = await app.listen({ host: '127.0.0.1', port: 0 });
    for (const type of ['instance', 'server', 'network_device']) {
      for (const raw of ['abc', 'NaN', 'Infinity', '-Infinity', '3.5', '', ' ', '9007199254740992', '1&limit=2']) {
        const res = await fetch(`${base}/api/resources/${type}/2/observations?limit=${raw === '1&limit=2' ? raw : encodeURIComponent(raw)}`);
        expect([res.status, await res.json()], raw).toEqual([400, { error: 'OBSERVATION_LIMIT_INVALID' }]);
      }
    }
    expect(observations).not.toHaveBeenCalled();
    for (const [raw, expected] of [[undefined, 200], ['-1', 1], ['0', 1], ['1', 1], ['199', 199], ['200', 200], ['201', 200]] as const) {
      const res = await fetch(`${base}/api/resources/server/2/observations${raw === undefined ? '' : `?limit=${raw}`}`);
      expect(res.status).toBe(200);
      expect(observations).toHaveBeenLastCalledWith({ type: 'server', id: 2 }, actor, { metricIds: undefined, limit: expected });
      await res.body?.cancel();
    }

    observations.mockResolvedValueOnce([{ resource: { type: 'server', id: 2 }, metricId: 'linux.disk.usage-by-mount', dimensions: { mounted: '/' }, value: 51, observedAt: new Date('2026-12-15T10:00:00.000Z'), validUntil: new Date('2026-12-15T10:03:00.000Z'), quality: 'good', source: 'hertzbeat' }]);
    const ok = await app.inject('/api/resources/server/2/observations?metricIds=linux.disk.usage-by-mount,linux.cpu.usage');
    expect([ok.statusCode, ok.json().observations.length]).toEqual([200, 1]);
    expect(observations).toHaveBeenLastCalledWith({ type: 'server', id: 2 }, actor, { metricIds: ['linux.disk.usage-by-mount', 'linux.cpu.usage'], limit: 200 });

    observations.mockRejectedValueOnce(new Error('HERTZBEAT_MONITORING_UNAVAILABLE'));
    const failed = await app.inject('/api/resources/server/2/observations');
    expect([failed.statusCode, failed.json()]).toEqual([500, { error: 'HERTZBEAT_MONITORING_UNAVAILABLE' }]);
  });

  it('serves single/global overviews with native monitoring + topology and denies in-flight revoked grants', async () => {
    const app1 = Fastify(); apps.push(app1);
    await registerResourceRoutes(app1, async req => { Object.assign(req, { user: actor }); }, new ResourceDiagnosticService({
      list: async () => [], detail: async ref => ({ resource: ref, label: 'kylin', status: 'offline', attributes: { lastCheckAt: null } }),
      observations: async () => [], relations: async () => [], alerts: async () => [],
    }));
    expect((await app1.inject('/api/resources/invalid/2/overview')).statusCode).toBe(400);
    const singleOffline = await app1.inject('/api/resources/server/2/overview');
    expect([singleOffline.statusCode, singleOffline.json()]).toEqual([200, expect.objectContaining({ schemaVersion: 1, item: expect.objectContaining({ resource: { type: 'server', id: 2 }, status: 'unknown' }) })]);

    const app2 = Fastify(); apps.push(app2);
    const ref = { type: 'instance', id: 1 } as const, target = { type: 'server', id: 2 } as const;
    const row = { resource: ref, label: 'fixture', status: 'inactive', attributes: { dbType: 'postgresql' } };
    const list = vi.fn(async () => [row]), detail = vi.fn(async () => row), observations = vi.fn(async () => []), alerts = vi.fn(async () => []);
    const monitoring: ResourceMonitoringOverview = { task: 'up', sample: 'fresh', sampleAt: Date.now(), alertCount: 1, alertSeverity: 'warning', alertId: 901 };
    const readMonitoring = vi.fn(async () => new Map([['instance:1', monitoring]]));
    await registerResourceRoutes(app2, async req => { Object.assign(req, { user: actor }); }, new ResourceDiagnosticService({
      list, detail, observations, alerts,
      relations: async () => [{ source: ref, target, relationType: 'runs_on', provenance: 'manual', metadata: {}, validFrom: new Date(0), validUntil: null }],
    }), readMonitoring);
    const overview = await app2.inject('/api/resources/overview'), single = await app2.inject('/api/resources/instance/1/overview');
    expect([overview.statusCode, single.statusCode, 'alertIds' in single.json().item]).toEqual([200, 200, false]);
    expect(overview.json()).toMatchObject({ summary: { total: 1, fresh: 1, unresolvedAlerts: 1, impactedResources: 1 }, items: [{ resource: ref, status: 'warning', monitoring, impactScope: [target] }] });
    expect(single.json()).toMatchObject({ item: { monitoring, impactScope: [target] } });
    expect([list.mock.calls, detail.mock.calls, readMonitoring.mock.calls, observations.mock.calls.length, alerts.mock.calls.length]).toEqual([
      [[actor, { inventoryOnly: true }]], [[ref, actor, { inventoryOnly: true }]], [[actor, [ref]], [actor, [ref]]], 0, 0,
    ]);

    const app3 = Fastify(); apps.push(app3);
    const original: ActorContext = { ...actor, permissions: ['servers:view', 'alert:view'] };
    let live = original;
    const sRow = { resource: target, label: 'fixture', status: 'online', attributes: {} };
    await registerResourceRoutes(app3, async req => { Object.assign(req, { user: original }); }, new ResourceDiagnosticService({ list: async () => [sRow], detail: async () => sRow, observations: async () => [], alerts: async () => [], relations: async () => [] }, { reloadActor: async () => live }), async () => {
      live = { ...original, permissions: ['servers:view'] };
      return new Map([['server:2', { task: 'up', sample: 'fresh', sampleAt: 1, alertCount: 1, alertSeverity: 'warning', alertId: 5 }]]);
    });
    const rev = await app3.inject('/api/resources/overview');
    expect([rev.statusCode, rev.json()]).toEqual([403, { error: 'POLICY_FORBIDDEN' }]);
  });
});
