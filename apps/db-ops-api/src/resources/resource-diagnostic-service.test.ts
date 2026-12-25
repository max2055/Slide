import { describe, expect, it, vi } from 'vitest';
import type { ActorContext } from '../auth/actor-context.js';
import type { ResourceDetail, ResourceRef, ResourceRelation, Observation } from './types.js';
import {
  ResourceDiagnosticService, defaultHertzBeatObservations, mapInvestigationMetricsToObservations,
  readHertzBeatBindingStates, type ResourceDiagnosticDependencies,
} from './resource-diagnostic-service.js';
import { HertzBeatAccessChanged } from '../monitoring/hertzbeat/metrics.js';
import { createTestActor } from '../../tests/helpers/index.js';

const actor: ActorContext = Object.freeze(createTestActor({
  userId: 7, username: 'operator', roles: Object.freeze(['network-operator']),
  permissions: Object.freeze(['servers:view', 'network_devices:view', 'alert:view']),
  sessionVersion: 1, instanceScopes: Object.freeze({ 11: 'read-only' as const }), requestId: 'resource-diagnostic-test',
}));

const detail = (ref: ResourceRef, overrides: Partial<ResourceDetail> = {}): ResourceDetail =>
  ({ resource: ref, label: `${ref.type}-${ref.id}`, status: 'online', attributes: {}, ...overrides });
const obs = (ref: ResourceRef, metricId: string, value: number | null, quality: Observation['quality'] = 'good', extra: Partial<Observation> = {}): Observation => ({
  resource: ref, metricId, value, observedAt: new Date('2026-08-26T00:00:00.000Z'),
  validUntil: new Date('2026-08-26T00:05:00.000Z'), source: 'fixture', quality, ...extra,
});
const rel = (source: ResourceRef, target: ResourceRef, relationType: ResourceRelation['relationType'] = 'connected_to'): ResourceRelation =>
  ({ source, target, relationType, provenance: 'fixture', validFrom: new Date('2026-08-25T00:00:00.000Z'), validUntil: null });
const depsOf = (overrides: Partial<ResourceDiagnosticDependencies> = {}): ResourceDiagnosticDependencies => ({
  list: vi.fn(async () => [detail({ type: 'server', id: 3 }), detail({ type: 'network_device', id: 9 })]),
  detail: vi.fn(async r => detail(r)), observations: vi.fn(async r => [obs(r, 'device_cpu_percent', 82)]),
  relations: vi.fn(async () => []), alerts: vi.fn(async () => []), ...overrides,
});

describe('ResourceDiagnosticService', () => {
  it('lists visible resources, rejects invalid refs, and builds bounded diagnostic pack', async () => {
    const deps = depsOf(), svc = new ResourceDiagnosticService(deps);
    const list = await svc.listResources(actor);
    expect(list.items).toHaveLength(2);
    expect(list.items[1]).toMatchObject({ resource: { type: 'network_device', id: 9 }, status: 'online' });
    expect(deps.list).toHaveBeenCalledWith(actor);
    await expect(svc.diagnose(actor, { type: 'network_device', id: 0 })).rejects.toThrow('RESOURCE_REF_INVALID');
    expect(deps.detail).not.toHaveBeenCalled();

    const ref = { type: 'network_device' as const, id: 9 };
    const pack = await new ResourceDiagnosticService(depsOf({
      observations: vi.fn(async () => [obs(ref, 'device_temperature_celsius', null, 'unknown')]),
      relations: vi.fn(async () => [rel(ref, { type: 'server', id: 3 })]),
    }), { maxBytes: 4096 }).diagnose(actor, ref);
    expect(pack).toMatchObject({ schemaVersion: 1, subject: ref });
    expect(pack.relations).toHaveLength(1);
    expect(pack.observations[0]).toMatchObject({ metricId: 'device_temperature_celsius', quality: 'unknown' });
    expect(pack.gaps).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'OBSERVATION_UNKNOWN' })]));
    expect(JSON.stringify(pack).length).toBeLessThanOrEqual(4096);
  });

  it('builds cross-resource overview with freshness, alerts, impact scope, and rejects expired/future samples', async () => {
    const serverRef = { type: 'server' as const, id: 3 }, deviceRef = { type: 'network_device' as const, id: 9 };
    const ov = await new ResourceDiagnosticService(depsOf({
      list: vi.fn(async () => [detail(serverRef), detail(deviceRef)]),
      observations: vi.fn(async r => r.type === 'server' ? [obs(r, 'cpu_percent', 12)] : []),
      alerts: vi.fn(async r => r.type === 'server' ? [{ id: 1, status: 'firing' }] : []),
      relations: vi.fn(async r => r.type === 'server' ? [rel(serverRef, deviceRef)] : []),
    })).overview(actor, new Date('2026-08-26T00:01:00.000Z'));
    expect(ov.schemaVersion).toBe(1); expect(ov.dataQuality).toBe('partial');
    expect(ov.summary).toMatchObject({ total: 2, fresh: 1, missing: 1, unresolvedAlerts: 1, impactedResources: 1 });
    expect(ov.items[0]).toMatchObject({ freshness: 'fresh', unresolvedAlerts: 1, relationCount: 1, impactScope: [deviceRef] });
    expect(ov.items[1]).toMatchObject({ freshness: 'missing', gaps: ['OBSERVATIONS_EMPTY'] });

    const expRef = { type: 'server' as const, id: 31 }, futRef = { type: 'server' as const, id: 32 };
    const res = await new ResourceDiagnosticService(depsOf({
      list: vi.fn(async () => [detail(expRef), detail(futRef)]),
      observations: vi.fn(async r => r.id === expRef.id
        ? [obs(r, 'cpu_usage', 10, 'good', { observedAt: new Date('2026-08-26T00:00:30.000Z'), validUntil: new Date('2026-08-26T00:00:45.000Z') })]
        : [obs(r, 'cpu_usage', 20, 'good', { observedAt: new Date('2026-08-26T00:02:00.000Z'), validUntil: new Date('2026-08-26T00:10:00.000Z') })]),
    })).overview(actor, new Date('2026-08-26T00:01:00.000Z'));
    expect(res.items[0]).toMatchObject({ freshness: 'stale', observedAt: '2026-08-26T00:00:30.000Z' });
    expect(res.items[0].gaps).toContain('OBSERVATIONS_EXPIRED');
    expect(res.items[1]).toMatchObject({ freshness: 'missing', observedAt: null });
    expect(res.items[1].gaps).toContain('OBSERVATIONS_FUTURE');
  });

  it.each([
    { label: 'fresh formal metrics alongside missing legacy alias', status: 'healthy', quality: 'good', stored: 'unknown' },
    { label: 'stored healthy without uptime sample', status: 'unknown', quality: 'partial', uptime: 'missing' },
    { label: 'read failure on compatibility projection', status: 'healthy', quality: 'good', compatibilityUnavailable: true },
    { label: 'read failure on formal projection', status: 'unknown', quality: 'unknown', formalUnavailable: true, freshness: 'missing' },
    { label: 'old uptime alongside fresh connection count', status: 'unknown', quality: 'good', uptime: 'expired', freshness: 'stale' },
    { label: 'uptime expired per formal collector policy', status: 'unknown', quality: 'partial', uptime: 'formal-stale', freshness: 'stale' },
    { label: 'future uptime', status: 'unknown', quality: 'good', uptime: 'future' },
    { label: 'degraded connection count', status: 'unknown', quality: 'degraded', connectionQuality: 'degraded' as const },
    { label: 'no formal observations', status: 'unknown', quality: 'unknown', noFormal: true, freshness: 'missing' },
    { label: 'active warning', status: 'warning', quality: 'good', severity: 'warning' },
    { label: 'active critical alert with missing uptime', status: 'critical', quality: 'partial', severity: 'critical', uptime: 'missing' },
    { label: 'unavailable alerts', status: 'unknown', quality: 'good', alertsUnavailable: true },
    { label: 'truncated resolved alerts', status: 'unknown', quality: 'good', alertsTruncated: true },
    { label: 'paused resource with recent samples', status: 'unknown', quality: 'good', connection: 'inactive' },
    { label: 'connection error without metrics or alerts', status: 'unknown', quality: 'unknown', connection: 'error', noFormal: true, freshness: 'missing' },
  ])('derives MySQL overview health from formal evidence: $label', async ({
    status, quality, stored = 'healthy', uptime, connectionQuality, noFormal, freshness = 'fresh',
    severity, alertsUnavailable, alertsTruncated, connection = 'active', compatibilityUnavailable, formalUnavailable,
  }) => {
    const ref = { type: 'instance' as const, id: 11 }, now = new Date('2026-08-26T00:02:00.000Z');
    const mysql = detail(ref, { status: connection, attributes: { dbType: 'mysql', healthStatus: stored } });
    const legacyAlias = obs(ref, 'qps', null, 'unknown'), ready = obs(ref, 'db.uptime_seconds', 7200);
    if (uptime === 'expired') ready.validUntil = new Date(now.getTime() - 1);
    if (uptime === 'future') ready.observedAt = new Date(now.getTime() + 1);
    if (uptime === 'formal-stale') Object.assign(ready, { reason: 'stale_observation', quality: 'unknown', value: null });
    const count = obs(ref, 'mysql.processlist.count', 3, connectionQuality, { observedAt: new Date('2026-08-26T00:01:30.000Z') });
    const deps = depsOf({
      list: async () => [mysql],
      observations: vi.fn(async (_r, _a, opts) => {
        if (!opts?.metricIds) { if (compatibilityUnavailable) throw new Error('compat unavailable'); return [legacyAlias]; }
        if (formalUnavailable) throw new Error('formal unavailable');
        return noFormal ? [] : [count, ...(uptime === 'missing' ? [] : [ready])];
      }),
      alerts: async () => {
        if (alertsUnavailable) throw new Error('alerts unavailable');
        if (alertsTruncated) return Array.from({ length: 100 }, (_, id) => ({ id, status: 'resolved' }));
        return severity ? [{ id: 1, status: 'active', level: severity }] : [];
      },
    });
    const [item] = (await new ResourceDiagnosticService(deps).overview(actor, now)).items;
    expect(item).toMatchObject({ status, quality, freshness });
    if (!compatibilityUnavailable) expect(item.observations).toContain(legacyAlias);
    expect(deps.observations).toHaveBeenCalledWith(ref, actor, expect.objectContaining({ metricIds: ['db.uptime_seconds', 'mysql.processlist.count'] }));
    if (status === 'healthy') {
      expect(item.observedAt).toBe(ready.observedAt?.toISOString());
      expect(item.gaps).toEqual(compatibilityUnavailable ? ['COMPATIBILITY_OBSERVATIONS_UNAVAILABLE'] : []);
    }
  });

  it('orders bounded related evidence, deduplicates alerts, handles truncation/partial inventory, and enforces live access & limits', async () => {
    const subject = { type: 'instance' as const, id: 11 }, serverRef = { type: 'server' as const, id: 3 }, deviceRef = { type: 'network_device' as const, id: 9 };
    const diag = await new ResourceDiagnosticService(depsOf({
      detail: vi.fn(async r => detail(r, { status: r.type === 'server' ? 'online' : r.type === 'network_device' ? 'degraded' : 'warning' })),
      observations: vi.fn(async r => r.type === 'instance' ? [obs(r, 'slow_queries', 42)] : r.type === 'server' ? [obs(r, 'cpu_percent', 12)] : [obs(r, 'interface_drop_rate', 4, 'good', { dimensions: { direction: 'in', if_index: '7' } })]),
      relations: vi.fn(async r => r.type === 'instance' ? [rel(subject, serverRef, 'runs_on'), rel(subject, deviceRef, 'connected_to')] : []),
      alerts: vi.fn(async r => r.type === 'instance' ? [{ id: 1, status: 'firing', level: 'critical' }] : []),
    })).diagnose(actor, subject);
    expect(diag.relatedEvidence.map(e => e.resource.resource)).toEqual([deviceRef, serverRef]);
    expect(diag.relatedEvidence[0]).toMatchObject({ observations: [expect.objectContaining({ metricId: 'interface_drop_rate', dimensions: { direction: 'in', if_index: '7' } })], priority: expect.any(Number) });
    expect(diag.relatedEvidence[0].priority).toBeGreaterThan(diag.relatedEvidence[1].priority);
    expect(diag.relatedEvidence[1].gaps).toEqual([]);

    const dAlerts = depsOf({ alerts: vi.fn(async () => [{ id: 1, status: 'acknowledged', level: 'critical' }, { id: 1, status: 'acknowledged' }, { id: 2, status: 'resolved' }]) });
    const rAlerts = await new ResourceDiagnosticService(dAlerts).overview(actor, new Date('2026-08-26T00:01:00Z'));
    expect(rAlerts.summary.unresolvedAlerts).toBe(1); expect(rAlerts.items[0].alertSeverity).toBe('critical');
    expect(rAlerts.items.every(i => i.unresolvedAlerts === 1 && i.alertIds?.[0] === '1')).toBe(true);
    dAlerts.alerts = vi.fn(async () => Array.from({ length: 100 }, (_, id) => ({ id, status: 'resolved' })));
    const capped = await new ResourceDiagnosticService(dAlerts).overview(actor);
    expect(capped.items[0].alertsTruncated).toBe(true); expect(capped.items[0].gaps).toContain('ALERTS_TRUNCATED');

    const trunc = await new ResourceDiagnosticService(depsOf({
      list: vi.fn(async () => Array.from({ length: 501 }, (_, id) => detail({ type: 'server', id: id + 1 }))),
      observations: vi.fn(async r => { if (r.id === 1) throw new Error('failed'); return [obs(r, 'cpu_usage', 0), obs(r, 'memory_usage', null)]; }),
    })).overview(actor);
    expect(trunc.truncated).toBe(true); expect(trunc.items).toHaveLength(500);
    expect(trunc.items[0].gaps).toContain('OBSERVATIONS_UNAVAILABLE');
    expect(trunc.items[1].observations?.map(m => m.value)).toEqual([0, null]);

    const unauth = await new ResourceDiagnosticService(depsOf({ relations: vi.fn(async r => [rel(r, { type: 'instance', id: 999 }, 'depends_on')]) })).overview(actor);
    expect(unauth.items.every(i => i.impactScope.length === 0)).toBe(true);

    const partialSvc = new ResourceDiagnosticService(depsOf({ list: vi.fn(async () => Object.assign([], { unavailableTypes: ['server'] })) }));
    expect(await partialSvc.overview(actor)).toMatchObject({ dataQuality: 'partial', unavailableTypes: ['server'], items: [] });
    expect(await partialSvc.listResources(actor)).toMatchObject({ dataQuality: 'partial', unavailableTypes: ['server'], items: [] });

    let live = actor;
    await expect(new ResourceDiagnosticService(depsOf({ semantic: async () => { live = { ...actor, permissions: [], instanceScopes: {} }; throw new Error('revoked'); } }), { reloadActor: async () => live }).diagnose(actor, serverRef)).rejects.toThrow('POLICY_FORBIDDEN');
    live = actor;
    await expect(new ResourceDiagnosticService(depsOf({ observations: async () => { live = { ...actor, permissions: [], instanceScopes: {} }; throw new Error('revoked'); } }), { reloadActor: async () => live }).metricsSummary(actor)).rejects.toThrow('POLICY_FORBIDDEN');
  });

  it.each([NaN, Infinity, -Infinity, 3.5, Number.MAX_SAFE_INTEGER + 1])('rejects invalid observation limit %s', async limit => {
    const deps = depsOf();
    await expect(new ResourceDiagnosticService(deps).getObservations(actor, { type: 'server', id: 3 }, { limit })).rejects.toThrow('OBSERVATION_LIMIT_INVALID');
    expect(deps.observations).not.toHaveBeenCalled();
  });
});

describe('single-resource overview and HertzBeat adapters', () => {
  const now = new Date('2026-11-27T02:00:00.000Z');
  const freshObs = (ref: ResourceRef) => [obs(ref, 'cpu_usage', 15, 'good', { observedAt: new Date('2026-11-27T01:59:00.000Z'), validUntil: new Date('2026-11-27T02:04:00.000Z') })];

  it.each([
    ['fresh formal obs on offline server -> healthy', 'offline', { host: '10.0.0.6', lastCheckAt: null, collectionEnabled: true }, true, [], undefined, { status: 'healthy', freshness: 'fresh', quality: 'good', unresolvedAlerts: 0 }],
    ['semantic-only -> unknown/fresh/partial', 'offline', { host: '10.0.0.12', lastCheckAt: null }, false, [], { metrics: [{ series: [{ buckets: [{ observed_at: '2026-11-27T01:59:00.000Z', value: { value: 12.5 } }] }] }] }, { status: 'unknown', freshness: 'fresh', quality: 'partial', observedAt: '2026-11-27T01:59:00.000Z' }],
    ['offline without obs or alerts -> unknown', 'offline', { host: '10.0.0.13', lastCheckAt: '2026-11-27T01:55:00.000Z' }, false, [], undefined, { status: 'unknown' }],
    ['critical alert without obs -> critical', 'offline', { host: '10.0.0.14' }, false, [{ id: 1, status: 'firing', level: 'critical' }], undefined, { status: 'critical' }],
    ['p0 alert -> critical', 'online', { host: '10.0.0.14' }, true, [{ id: 10, status: 'firing', level: 'p0' }], undefined, { status: 'critical', alertSeverity: 'p0' }],
    ['warning alert -> warning', 'online', { host: '10.0.0.14' }, true, [{ id: 2, status: 'firing', level: 'warning' }], undefined, { status: 'warning' }],
    ['info-only alert -> healthy', 'online', { host: '10.0.0.14' }, true, [{ id: 3, status: 'firing', level: 'info' }], undefined, { status: 'healthy' }],
    ['disabled collection -> unknown', 'online', { host: '10.0.0.14', collectionEnabled: false }, true, [{ id: 4, status: 'firing', level: 'p0' }], undefined, { status: 'unknown' }],
    ['unbound template -> unknown', 'active', { bindingState: 'unbound', templateBound: false }, false, [{ id: 5, status: 'acknowledged', level: 'p0' }], undefined, { status: 'unknown' }],
  ] as const)('overviewItem: %s', async (_label, status, attributes, hasFresh, alerts, semantic, expected) => {
    const ref = { type: 'server' as const, id: 14 };
    const res = await new ResourceDiagnosticService(depsOf({
      detail: vi.fn(async () => detail(ref, { status, attributes })),
      observations: vi.fn(async r => hasFresh ? freshObs(r) : []),
      alerts: vi.fn(async () => alerts as any),
      ...(semantic ? { semantic: vi.fn(async () => semantic) } : {}),
    })).overviewItem(actor, ref, now);
    expect(res.schemaVersion).toBe(1);
    expect(res.item).toMatchObject(expected);
  });

  it('readHertzBeatBindingStates derives bound/stopped/unbound/unknown from resource columns', async () => {
    const connection = { sourceId: 'hb-main', origin: 'http://127.0.0.1:18080', token: () => 'tok' };
    expect(await readHertzBeatBindingStates([{ type: 'server', id: 3 }], { readConnection: () => undefined })).toBeNull();
    const execute = vi.fn(async (sql: string) =>
      sql.includes('FROM database_instances')
        ? [[{ id: 10, hertzbeat_sync_status: 'synced', hertzbeat_monitor_id: 101 }, { id: 11, hertzbeat_sync_status: 'remote_missing', hertzbeat_monitor_id: 102 }, { id: 12, hertzbeat_sync_status: 'sync_failed', hertzbeat_monitor_id: null }]]
        : sql.includes('FROM servers') ? [[{ id: 3, hertzbeat_sync_status: 'synced', hertzbeat_monitor_id: 301 }, { id: 4, hertzbeat_sync_status: 'none', hertzbeat_monitor_id: null }]] : [[]]);
    const states = await readHertzBeatBindingStates([
      { type: 'server', id: 3 }, { type: 'server', id: 4 }, { type: 'instance', id: 10 }, { type: 'instance', id: 11 }, { type: 'instance', id: 12 }, { type: 'instance', id: 13 },
    ], { readConnection: () => connection, getPool: () => ({ execute }) as any });
    expect(Object.fromEntries(states!)).toEqual({ 'server:3': 'bound', 'server:4': 'unbound', 'instance:10': 'bound', 'instance:11': 'stopped', 'instance:12': 'unknown', 'instance:13': 'unbound' });
    expect(execute.mock.calls.some(([s]) => String(s).includes('hertzbeat_managed_monitors') || String(s).includes('metric_policy_bindings'))).toBe(false);
    expect(await readHertzBeatBindingStates([{ type: 'instance', id: 10 }], { readConnection: () => connection, getPool: () => ({ execute: vi.fn().mockRejectedValue(new Error('db down')) }) as any })).toBeNull();
  });

  it('defaultHertzBeatObservations maps metrics, normalizes dimensions, propagates outages, and aggregates aliases', async () => {
    const serverRef: ResourceRef = { type: 'server', id: 3 }, instRef: ResourceRef = { type: 'instance', id: 11 };
    const nowMs = Date.parse('2026-12-15T10:00:00.000Z');
    const reader = vi.fn(async () => ({
      source: 'hertzbeat' as const, resource: serverRef, monitorId: 301, monitorRevision: '2026-12-15T00:00:00Z', status: 'partial' as const, truncated: false,
      metrics: [
        { id: 'linux.disk.usage-by-mount', label: '按挂载点使用率', unit: '%', valueType: 'number' as const, dimension: { id: 'mounted', label: '挂载点' }, history: true, status: 'available' as const, time: nowMs, staleAfterMs: 180_000, rows: [{ dimension: '/', value: 42.5 }] },
        { id: 'linux.cpu.usage', label: 'CPU 使用率', unit: '%', valueType: 'number' as const, dimension: null, history: true, status: 'stale' as const, time: nowMs - 600_000, staleAfterMs: 180_000, rows: [{ dimension: null, value: 18.2 }] },
        { id: 'snmp.if-mib.test', label: '接口测试', unit: 'ms', valueType: 'number' as const, dimension: { id: 'ifIndex', label: '接口索引' }, history: false, status: 'available' as const, time: nowMs, staleAfterMs: 180_000, rows: [{ dimension: '7', value: 12 }] },
        { id: 'linux.memory.usage', label: '内存使用率', unit: '%', valueType: 'number' as const, dimension: null, history: true, status: 'unknown' as const, reason: 'HERTZBEAT_SAMPLE_UNAVAILABLE' },
      ],
    }));
    const mapped = await defaultHertzBeatObservations(serverRef, actor, { metricIds: ['linux.disk.usage-by-mount'], limit: 10 }, reader as any);
    expect(mapped).toHaveLength(4);
    expect(mapped[0]).toMatchObject({ resource: serverRef, metricId: 'linux.disk.usage-by-mount', dimensions: { mounted: '/' }, value: 42.5, quality: 'good', source: 'hertzbeat' });
    expect(mapped[0].validUntil?.getTime()).toBe(nowMs + 180_000);
    expect(mapped[1]).toMatchObject({ metricId: 'linux.cpu.usage', value: 18.2, quality: 'degraded', reason: 'stale_observation' });
    expect(mapped[2].dimensions).toEqual({ if_index: '7' });
    expect(mapped[3]).toMatchObject({ metricId: 'linux.memory.usage', value: null, quality: 'unknown', reason: 'HERTZBEAT_SAMPLE_UNAVAILABLE' });
    expect(await defaultHertzBeatObservations(serverRef, actor, {}, vi.fn().mockRejectedValue(new Error('HERTZBEAT_NOT_BOUND')) as any)).toEqual([]);
    await expect(defaultHertzBeatObservations(serverRef, actor, {}, vi.fn().mockRejectedValue(new HertzBeatAccessChanged()) as any)).rejects.toThrow('RESOURCE_FORBIDDEN');
    await expect(defaultHertzBeatObservations(serverRef, actor, {}, vi.fn().mockRejectedValue(new Error('HERTZBEAT_MONITORING_UNAVAILABLE')) as any)).rejects.toThrow('HERTZBEAT_MONITORING_UNAVAILABLE');

    const t = new Date('2026-12-15T10:00:00.000Z'), vu = new Date('2026-12-15T10:05:00.000Z');
    const svc = new ResourceDiagnosticService(depsOf({
      list: vi.fn(async () => [detail(serverRef), detail(instRef)]),
      observations: vi.fn(async r => r.type === 'server'
        ? [obs(r, 'linux.cpu.usage', 33, 'good', { observedAt: t, validUntil: vu, source: 'hertzbeat' }), obs(r, 'linux.memory.usage', 64, 'good', { observedAt: t, validUntil: vu, source: 'hertzbeat' }), obs(r, 'linux.disk.usage-by-mount', 22, 'good', { observedAt: t, validUntil: vu, source: 'hertzbeat', dimensions: { mounted: '/boot' } }), obs(r, 'linux.disk.usage-by-mount', 78, 'good', { observedAt: t, validUntil: vu, source: 'hertzbeat', dimensions: { mounted: '/' } })]
        : [obs(r, 'mysql.threads.connected', 19, 'good', { observedAt: t, validUntil: vu, source: 'hertzbeat' })]),
    }));
    expect((await svc.getObservations(actor, serverRef, { metricIds: ['linux.disk.usage-by-mount'] })).some(o => o.metricId === 'linux.disk.usage-by-mount')).toBe(true);
    const summary = await svc.metricsSummary(actor, t);
    expect(summary.scopes.server.metrics.cpu_usage).toMatchObject({ value: 33, resourceCount: 1 });
    expect(summary.scopes.server.metrics.memory_usage).toMatchObject({ value: 64, resourceCount: 1 });
    expect(summary.scopes.server.metrics.disk_usage).toMatchObject({ value: 78, resourceCount: 1 });
    expect(summary.scopes.instance.metrics.connections).toMatchObject({ value: 19, resourceCount: 1 });
    expect(mapInvestigationMetricsToObservations(serverRef, { source: 'hertzbeat', resource: serverRef, monitorId: 1, monitorRevision: '2026-12-15T00:00:00Z', status: 'empty', truncated: false, metrics: [] })).toEqual([]);
  });
});
