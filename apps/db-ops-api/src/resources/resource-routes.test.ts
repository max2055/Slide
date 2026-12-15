import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerResourceRoutes } from './resource-routes.js';
import type { ResourceMonitoringOverview } from '../monitoring/hertzbeat/contract.js';
import type { ActorContext } from '../auth/actor-context.js';
import { ResourceAgentDiagnosisService } from './resource-agent-diagnosis-service.js';
import { ResourceDiagnosticService } from './resource-diagnostic-service.js';
import { PolicyError } from './policy-primitives.js';
import { analysisAuthorizationVersion } from '../analysis/analysis-identity.js';
const actor: ActorContext = { userId: 1, username: 'test', roles: [], permissions: ['*'], sessionVersion: 1, instanceScopes: {}, requestId: 'test' };
const apps: ReturnType<typeof Fastify>[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map(app => app.close())); });
async function setup(permissions: string[] = ['*'], overrides: Partial<ActorContext> = {}) {
  const app = Fastify(); apps.push(app);
  const result = vi.fn(async () => ({ analysisId: 7, status: 'running', result: null }));
  const diagnose = vi.fn(async (..._args: unknown[]) => ({ success: true, analysisId: 7, status: 'queued' }));
  await registerResourceRoutes(app, async request => { (request as any).user = { ...actor, permissions, ...overrides }; }, {} as any, { result, diagnose } as any);
  return { app, result, diagnose };
}
describe('resource-bound analysis routes', () => {
  // GitHub #553: the route permission gate must follow the shared permission semantics.
  it.each([
    { name: 'exact permissions', permissions: ['ai:view', 'ai:manage'] },
    { name: 'resource wildcard', permissions: ['ai:*'] },
    { name: 'action wildcards', permissions: ['*:view', '*:manage'] },
    { name: 'global wildcard', permissions: ['*'] },
    { name: 'admin role', permissions: [], roles: ['admin'] },
    { name: 'bootstrap admin identity', permissions: [], username: 'AdMiN' },
  ])('accepts $name at both AI gates', async ({ permissions, ...overrides }) => {
    const { app, result, diagnose } = await setup(permissions, overrides);
    expect((await app.inject('/api/resources/instance/2/analyses/7')).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/resources/instance/2/diagnose-agent' })).statusCode).toBe(202);
    expect(result).toHaveBeenCalledOnce();
    expect(diagnose).toHaveBeenCalledOnce();
  });
  it.each([
    [], ['servers:*'], ['ai:delete'], ['AI:*'], ['ai:view:extra'], ['*:*'], ['ai'],
  ].map(permissions => ({ permissions })))('rejects unrelated or malformed grants $permissions', async ({ permissions }) => {
    const { app, result, diagnose } = await setup(permissions);
    const read = await app.inject('/api/resources/instance/2/analyses/7');
    const submit = await app.inject({ method: 'POST', url: '/api/resources/instance/2/diagnose-agent' });
    expect(read.statusCode).toBe(403); expect(read.json().error).toBe('AI_RESULT_FORBIDDEN');
    expect(submit.statusCode).toBe(403); expect(submit.json().error).toBe('AI_DIAGNOSIS_FORBIDDEN');
    expect(result).not.toHaveBeenCalled(); expect(diagnose).not.toHaveBeenCalled();
  });
  it.each(['ai:view', '*:view'])('keeps %s read-only', async permission => {
    const { app, result, diagnose } = await setup([permission]);
    expect((await app.inject('/api/resources/instance/2/analyses/7')).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/resources/instance/2/diagnose-agent' })).statusCode).toBe(403);
    expect(result).toHaveBeenCalledOnce(); expect(diagnose).not.toHaveBeenCalled();
  });
  it.each(['ai:manage', '*:manage'])('does not infer view from %s', async permission => {
    const { app, result, diagnose } = await setup([permission]);
    expect((await app.inject('/api/resources/instance/2/analyses/7')).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/resources/instance/2/diagnose-agent' })).statusCode).toBe(202);
    expect(result).not.toHaveBeenCalled(); expect(diagnose).toHaveBeenCalledOnce();
  });
  it.each(['instance', 'server', 'network_device'])('returns actual %s state with the subject forwarded for authorization', async type => {
    const { app, result } = await setup();
    const response = await app.inject(`/api/resources/${type}/2/analyses/7`);
    expect(response.statusCode).toBe(200); expect(response.json()).toMatchObject({ status: 'running', result: null });
    expect(result).toHaveBeenCalledWith(expect.objectContaining({ userId: 1 }), { type, id: 2 }, 7);
  });
  it('requires ai:view for results and ai:manage for new analysis', async () => {
    const { app, result } = await setup(['ai:manage']);
    expect((await app.inject('/api/resources/server/2/analyses/7')).statusCode).toBe(403); expect(result).not.toHaveBeenCalled();
    const viewer = await setup(['ai:view']);
    expect((await viewer.app.inject({ method: 'POST', url: '/api/resources/server/2/diagnose-agent' })).statusCode).toBe(403); expect(viewer.diagnose).not.toHaveBeenCalled();
  });
  it('rejects malformed identities and preserves queued HTTP semantics', async () => {
    const { app, result } = await setup();
    expect((await app.inject('/api/resources/server/2/analyses/7x')).statusCode).toBe(400);
    expect((await app.inject('/api/resources/constructor/2/analyses/7')).statusCode).toBe(400); expect(result).not.toHaveBeenCalled();
    const response = await app.inject({ method: 'POST', url: '/api/resources/server/2/diagnose-agent' });
    expect(response.statusCode).toBe(202); expect(response.json().status).toBe('queued');
  });
  it('rejects unconfirmed unknown retries and forwards only explicit confirmation', async () => {
    const { app, diagnose } = await setup();
    for (const body of [{ retryOf: 7 }, { retryOf: 7, confirmUnknownRetry: 'true' }, { retryOf: -1, confirmUnknownRetry: true }]) {
      expect((await app.inject({ method: 'POST', url: '/api/resources/server/2/diagnose-agent', payload: body })).statusCode).toBe(400);
    }
    expect(diagnose).not.toHaveBeenCalled();
    const confirmed = await app.inject({ method: 'POST', url: '/api/resources/server/2/diagnose-agent', payload: { retryOf: 7, confirmUnknownRetry: true } });
    expect(confirmed.statusCode).toBe(202); expect(diagnose).toHaveBeenCalledWith(expect.objectContaining({ userId: 1 }), { type: 'server', id: 2 }, 7);
  });
  it('returns an unknown receipt as 409 so the client does not silently repeat billing', async () => {
    const { app, diagnose } = await setup(); diagnose.mockResolvedValue({ success: false, analysisId: 7, status: 'unknown' });
    const response = await app.inject({ method: 'POST', url: '/api/resources/server/2/diagnose-agent' });
    expect(response.statusCode).toBe(409); expect(response.json()).toMatchObject({ analysisId: 7, status: 'unknown' });
  });
});

describe('GitHub #553: AI permission grants retain downstream authorization', () => {
  async function boundarySetup(initialActor: ActorContext) {
    let currentActor = initialActor;
    let liveActor = initialActor;
    const app = Fastify(); apps.push(app);
    const readAnalysis = vi.fn(async () => ({
      id: 7, instance_id: 2, server_id: 2, network_device_id: 2,
      request_actor_id: initialActor.userId, authorization_version: analysisAuthorizationVersion(initialActor),
      status: 'completed', result: 'bounded result',
    }));
    const detail = vi.fn(async (resource) => ({ resource, label: 'fixture', status: 'online' as const, attributes: {} }));
    const evidence = new ResourceDiagnosticService({
      list: async () => [], detail, observations: async () => [], relations: async () => [], alerts: async () => [],
    }, { reloadActor: async () => liveActor });
    const dispatch = vi.fn(async () => ({ success: true, analysisId: 7, cached: false }));
    const diagnosis = new ResourceAgentDiagnosisService({ evidence, dispatch, readAnalysis: readAnalysis as any, now: () => new Date() });
    await registerResourceRoutes(app, async request => { (request as any).user = currentActor; }, evidence, diagnosis);
    return { app, readAnalysis, detail, dispatch,
      setActor: (value: ActorContext) => { currentActor = value; },
      setLiveActor: (value: ActorContext) => { liveActor = value; },
    };
  }

  it.each(['instance', 'server', 'network_device'])('keeps delegated %s boundaries even with global AI grants', async type => {
    const fixture = await boundarySetup({ ...actor, resourceBoundary: { instanceIds: [], serverIds: [], networkDeviceIds: [] } });
    const read = await fixture.app.inject(`/api/resources/${type}/2/analyses/7`);
    const submit = await fixture.app.inject({ method: 'POST', url: `/api/resources/${type}/2/diagnose-agent` });
    expect(read.statusCode).toBe(403); expect(read.json().error).toBe('RESOURCE_FORBIDDEN');
    expect(submit.statusCode).toBe(403); expect(submit.json().error).toBe('POLICY_FORBIDDEN');
    expect(fixture.readAnalysis).not.toHaveBeenCalled(); expect(fixture.detail).not.toHaveBeenCalled();
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });

  it('does not turn action grants into instance scope access', async () => {
    const fixture = await boundarySetup({ ...actor, permissions: ['*:view', '*:manage'] });
    expect((await fixture.app.inject('/api/resources/instance/2/analyses/7')).statusCode).toBe(403);
    expect((await fixture.app.inject({ method: 'POST', url: '/api/resources/instance/2/diagnose-agent' })).statusCode).toBe(403);
    expect(fixture.readAnalysis).not.toHaveBeenCalled(); expect(fixture.dispatch).not.toHaveBeenCalled();
  });

  it('preserves live grant revocation before evidence or dispatch', async () => {
    const fixture = await boundarySetup({ ...actor, permissions: ['*:view', '*:manage'], instanceScopes: { 2: 'read-only' } });
    fixture.setLiveActor({ ...actor, permissions: [], instanceScopes: {} });
    const response = await fixture.app.inject({ method: 'POST', url: '/api/resources/instance/2/diagnose-agent' });
    expect(response.statusCode).toBe(403); expect(response.json().error).toBe('POLICY_FORBIDDEN');
    expect(fixture.detail).not.toHaveBeenCalled(); expect(fixture.dispatch).not.toHaveBeenCalled();
  });

  it('uses each authenticated snapshot after role or permission removal', async () => {
    const fixture = await boundarySetup({ ...actor, permissions: [], roles: ['admin'] });
    fixture.setActor({ ...actor, permissions: [], roles: [] });
    expect((await fixture.app.inject('/api/resources/instance/2/analyses/7')).json().error).toBe('AI_RESULT_FORBIDDEN');
    expect((await fixture.app.inject({ method: 'POST', url: '/api/resources/instance/2/diagnose-agent' })).json().error).toBe('AI_DIAGNOSIS_FORBIDDEN');
    expect(fixture.readAnalysis).not.toHaveBeenCalled(); expect(fixture.dispatch).not.toHaveBeenCalled();
  });

  it('keeps stored result ownership and authorization snapshot binding', async () => {
    const fixture = await boundarySetup({ ...actor, permissions: ['*:view'], instanceScopes: { 2: 'read-only' } });
    fixture.setActor({ ...actor, userId: 99, permissions: ['*:view'], instanceScopes: { 2: 'read-only' } });
    expect((await fixture.app.inject('/api/resources/instance/2/analyses/7')).statusCode).toBe(404);
    fixture.setActor({ ...actor, permissions: ['*:view', 'ai:manage'], instanceScopes: { 2: 'read-only' } });
    expect((await fixture.app.inject('/api/resources/instance/2/analyses/7')).statusCode).toBe(404);
  });

  it('retains dispatch admission rejection after permitted evidence collection', async () => {
    const fixture = await boundarySetup({ ...actor, permissions: ['*:manage'], instanceScopes: { 2: 'read-only' } });
    fixture.dispatch.mockRejectedValue(new PolicyError('POLICY_FORBIDDEN', 403));
    const response = await fixture.app.inject({ method: 'POST', url: '/api/resources/instance/2/diagnose-agent' });
    expect(response.statusCode).toBe(403); expect(response.json().error).toBe('POLICY_FORBIDDEN');
    expect(fixture.detail).toHaveBeenCalledOnce(); expect(fixture.dispatch).toHaveBeenCalledOnce();
  });

  it('accepts scoped action grants through loopback HTTP and real diagnosis services', async () => {
    const fixture = await boundarySetup({ ...actor, permissions: ['*:view', '*:manage'], instanceScopes: { 2: 'read-only' } });
    const url = await fixture.app.listen({ host: '127.0.0.1', port: 0 });
    const submitted = await fetch(`${url}/api/resources/instance/2/diagnose-agent`, { method: 'POST' });
    expect(submitted.status).toBe(202); expect(await submitted.json()).toMatchObject({ analysisId: 7, status: 'queued' });
    const read = await fetch(`${url}/api/resources/instance/2/analyses/7`);
    expect(read.status).toBe(200); expect(await read.json()).toMatchObject({ analysisId: 7, result: 'bounded result' });
    expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({ actor: expect.objectContaining({ instanceScopes: { 2: 'read-only' } }) }));
  });
});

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
    await registerResourceRoutes(app, async request => { Object.assign(request, { user: actor }); }, service, undefined, readMonitoring);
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
    await registerResourceRoutes(app, async request => { Object.assign(request, { user: original }); }, service, undefined,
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
