import { describe, expect, it, vi } from 'vitest';
import { ResourceDiagnosticService } from './resource-diagnostic-service.js';
import type { Observation, ResourceDetail, ResourceRef } from './types.js';

const actor = { userId: 1, username: 'test', permissions: ['*'] } as any;
const detail = (type: ResourceRef['type'], id: number, status = 'online'): ResourceDetail => ({ resource: { type, id }, label: `${type}-${id}`, status, attributes: {} });
const obs = (resource: ResourceRef, metricId: string, value: number | null, observedAt: Date | null, validUntil: Date | null = null, quality: Observation['quality'] = 'good'): Observation =>
  ({ resource, metricId, value, observedAt, validUntil, source: 'test', quality });
const mkSvc = (list: () => Promise<ResourceDetail[]>, observations: (ref: ResourceRef) => Promise<Observation[]>) =>
  new ResourceDiagnosticService({ list, detail: async () => null, relations: async () => [], alerts: async () => [], observations });

describe('ResourceDiagnosticService.metricsSummary', () => {
  it('aggregates visible metrics, filters unusable samples, handles empty values, bounds concurrency, and uses latest reachability', async () => {
    const t0 = new Date('2026-08-31T00:00:00Z'), tPrev = new Date('2026-08-30T00:00:00Z');
    const agg = await mkSvc(
      async () => [detail('instance', 1, 'active'), detail('server', 2), detail('network_device', 3)],
      async ref => ref.type === 'instance' ? [obs(ref, 'qps', 80, t0), obs(ref, 'connections', 12, t0)]
        : ref.type === 'server' ? [obs(ref, 'cpu_usage', 40, t0), obs(ref, 'memory_usage', null, null, null, 'unknown'), obs(ref, 'disk_usage', 20, t0), obs(ref, 'disk_usage', 80, tPrev)]
        : [obs(ref, 'device_reachability', 1, t0)],
    ).metricsSummary(actor);
    expect(agg).toMatchObject({
      dataQuality: 'partial',
      scopes: {
        instance: { metrics: { qps: { value: 80, resourceCount: 1 }, connections: { value: 12, resourceCount: 1 } } },
        server: { metrics: { cpu_usage: { value: 40, resourceCount: 1 }, memory_usage: { value: null, resourceCount: 0 }, disk_usage: { value: 20, resourceCount: 1 } } },
        network_device: { metrics: { device_reachability: { value: 1, resourceCount: 1 } } },
      },
    });

    const now = new Date('2026-08-31T01:00:00.000Z'), validTo = new Date('2026-08-31T01:10:00.000Z');
    const ref10 = { type: 'server' as const, id: 10 };
    const filtered = await mkSvc(async () => [detail('server', 10)], vi.fn(async () => [
      obs(ref10, 'cpu_usage', 25, new Date('2026-08-31T00:40:00.000Z'), validTo),
      obs(ref10, 'cpu_usage', 99, new Date('2026-08-31T00:50:00.000Z'), new Date('2026-08-31T00:59:00.000Z')),
      obs(ref10, 'cpu_usage', 98, new Date('2026-08-31T00:55:00.000Z'), validTo, 'unknown'),
      obs(ref10, 'cpu_usage', 97, new Date('2026-08-31T00:56:00.000Z'), validTo, 'invalid'),
      obs(ref10, 'cpu_usage', null, new Date('2026-08-31T00:57:00.000Z'), validTo),
      obs(ref10, 'memory_usage', Number.NaN, new Date('2026-08-31T00:40:00.000Z'), validTo),
      obs(ref10, 'disk_usage', Number.POSITIVE_INFINITY, new Date('2026-08-31T00:40:00.000Z'), validTo),
      obs(ref10, 'load_1min', 1, new Date('2026-08-31T01:01:00.000Z'), validTo),
      obs(ref10, 'load_1min', 2, new Date('invalid'), validTo),
      obs(ref10, 'load_1min', 3, new Date('2026-08-31T00:40:00.000Z'), new Date('invalid')),
    ])).metricsSummary(actor, now);
    expect(filtered).toMatchObject({
      dataQuality: 'partial',
      scopes: { server: { metrics: { cpu_usage: { value: 25, resourceCount: 1, observedAt: '2026-08-31T00:40:00.000Z' }, memory_usage: { value: null, resourceCount: 0, observedAt: null }, disk_usage: { value: null, resourceCount: 0, observedAt: null }, load_1min: { value: null, resourceCount: 0, observedAt: null } } } },
    });

    const ref11 = { type: 'network_device' as const, id: 11 };
    const noUsable = await mkSvc(async () => [detail('network_device', 11)], async () => [obs(ref11, 'device_reachability', null, null, null, 'unknown')]).metricsSummary(actor, now);
    expect([noUsable.dataQuality, noUsable.scopes.network_device.metrics.device_reachability]).toEqual(['partial', expect.objectContaining({ value: null, resourceCount: 0 })]);

    const many = Array.from({ length: 20 }, (_, i) => detail('server', i + 1));
    let active = 0, maxActive = 0;
    const obsSpy = vi.fn(async (ref: ResourceRef) => {
      maxActive = Math.max(maxActive, ++active); await new Promise(r => setTimeout(r, 2)); active--;
      return [obs(ref, 'cpu_usage', 10, new Date('2026-08-31T00:59:00.000Z'), validTo)];
    });
    await mkSvc(async () => many, obsSpy).metricsSummary(actor, now);
    expect([obsSpy.mock.calls.length, maxActive <= 8]).toEqual([20, true]);

    const latest = await mkSvc(async () => [detail('network_device', 21), detail('network_device', 22)], async ref => [
      obs(ref, 'device_reachability', ref.id === 21 ? 1 : 0, new Date(ref.id === 21 ? '2026-08-31T00:55:00.000Z' : '2026-08-31T00:59:00.000Z'), validTo),
    ]).metricsSummary(actor, now);
    expect(latest.scopes.network_device.metrics.device_reachability).toMatchObject({ value: 0, resourceCount: 2, observedAt: '2026-08-31T00:59:00.000Z' });
  });
});
