import { afterEach, describe, expect, it, vi } from 'vitest';
import { createQueryMetricsTool } from './query_metrics.js';
import { admin } from '../../metrics/policy/test-support.js';
import { ActorAuthenticationError } from '../../auth/actor-context.js';
import { PolicyError } from '../../metrics/policy/model.js';
import * as monitoring from '../../monitoring/hertzbeat/investigation-monitoring.js';
const service = () => ({ query: vi.fn(), discover: vi.fn(), inventory: vi.fn() });
afterEach(() => vi.restoreAllMocks());
it('uses returned HertzBeat metric IDs and never falls back to the legacy service', async () => {
  const s = service();
  const tool = createQueryMetricsTool(s as any);
  const id = 'postgresql.connections.by-database';
  const discover = vi.spyOn(monitoring, 'discoverInvestigationMetrics').mockResolvedValue([
    { id, label: '按库连接数', unit: '个', valueType: 'number', history: true, dimension: { id: 'db_name', label: '数据库' } },
  ]);
  const read = vi.spyOn(monitoring, 'readInvestigationMetrics').mockRejectedValue(new Error('HERTZBEAT_NOT_BOUND'));
  expect(await tool.handler({ instance_id: 1, mode: 'discover' }, { actor: admin }))
    .toMatchObject({ data: { source: 'hertzbeat', metric_ids: [id] } });
  const result = await tool.handler({ instance_id: 1, metric_ids: [id], mode: 'history', period: '1h' }, { actor: admin });
  expect(read).toHaveBeenCalledWith(admin, { type: 'instance', id: 1 }, expect.objectContaining({ ids: [id], range: '1h' }));
  expect(result).toMatchObject({ success: false, errorCode: 'HERTZBEAT_NOT_BOUND' });
  expect(discover).toHaveBeenCalledOnce();
  expect(s.query).not.toHaveBeenCalled();
  expect(s.discover).not.toHaveBeenCalled();
});
describe('query_metrics authenticated HertzBeat boundary', () => {
  it('requires an authenticated actor before any read', async () => {
    const s = service(); const result = await createQueryMetricsTool(s as any).handler({ instance_id: 1 });
    expect(result).toMatchObject({ success: false, errorCode: 'AUTH_REQUIRED' }); expect(s.query).not.toHaveBeenCalled();
  });
  it('returns HertzBeat unbound and upstream failures without a healthy/empty success', async () => {
    const s = service(), tool = createQueryMetricsTool(s as any);
    vi.spyOn(monitoring, 'readInvestigationMetrics')
      .mockRejectedValueOnce(new Error('HERTZBEAT_NOT_BOUND'))
      .mockRejectedValueOnce(new Error('secret SQL details'));
    expect(await tool.handler({ instance_id: 999 }, { actor: admin })).toMatchObject({ success: false, errorCode: 'HERTZBEAT_NOT_BOUND' });
    const result = await tool.handler({ instance_id: 1 }, { actor: admin });
    expect(result).toMatchObject({ success: false, errorCode: 'HERTZBEAT_MONITORING_UNAVAILABLE' });
    expect(JSON.stringify(result)).not.toContain('secret');
  });
  it('rejects malformed arguments and ambiguous resources without reading values', async () => {
    const s = service(); const tool = createQueryMetricsTool(s as any);
    const read = vi.spyOn(monitoring, 'readInvestigationMetrics');
    for (const input of [{ instance_id: -1 }, { instance_id: 1, mode: 'bad' }, { instance_id: 1, interval: 'bad' }, { instance_id: 1, metric_ids: ['x; DROP TABLE'] }, { instance_id: 1, resourceType: 'server', resourceId: 2 }]) {
      expect((await tool.handler(input, { actor: admin })).success).toBe(false);
    }
    expect(read).not.toHaveBeenCalled();
    expect(s.query).not.toHaveBeenCalled();
  });
  it('passes explicit discovery and inventory reads through authorized services', async () => {
    const s = service(); s.inventory.mockResolvedValue({ attributes: {} });
    const discover = vi.spyOn(monitoring, 'discoverInvestigationMetrics').mockResolvedValue([]);
    const tool = createQueryMetricsTool(s as any);
    await tool.handler({ resourceType: 'server', resourceId: 3, mode: 'discover' }, { actor: admin });
    expect(discover).toHaveBeenCalledWith(admin, { type: 'server', id: 3 }, undefined);
    await tool.handler({ instance_id: 1, mode: 'inventory' }, { actor: admin });
    expect(s.inventory).toHaveBeenCalledWith(admin, { type: 'instance', id: 1 });
  });
  it('forwards history mode and range to HertzBeat monitoring', async () => {
    const s = service();
    const read = vi.spyOn(monitoring, 'readInvestigationMetrics').mockResolvedValue({ source: 'hertzbeat', status: 'available', metrics: [] } as any);
    await createQueryMetricsTool(s as any).handler({ instance_id: 1, mode: 'history', period: '24h' }, { actor: admin });
    expect(read).toHaveBeenCalledWith(admin, { type: 'instance', id: 1 }, expect.objectContaining({ range: '1d' }));
  });
});

// GitHub #620: client mistakes must not be reported as storage failures.
describe('query_metrics error codes', () => {
  it.each([
    [{ instance_id: 1, resourceType: 'server', resourceId: 2 }, 'RESOURCE_AMBIGUOUS'],
    [{ instance_id: 1, resourceId: 2 }, 'RESOURCE_AMBIGUOUS'],
    [{}, 'RESOURCE_INVALID'], [{ resourceType: 'server' }, 'RESOURCE_INVALID'],
    [{ resourceId: 2 }, 'RESOURCE_INVALID'],
    [{ instance_id: -1 }, 'INVALID_ARGUMENTS'],
    [{ instance_id: 1, series_index: 0 }, 'INVALID_ARGUMENTS'],
  ])('classifies %j as %s without accessing services', async (input, code) => {
    const s = service();
    const read = vi.spyOn(monitoring, 'readInvestigationMetrics');
    expect(await createQueryMetricsTool(s as any).handler(input, { actor: admin })).toMatchObject({ success: false, status: 'error', errorCode: code });
    expect(read).not.toHaveBeenCalled();
    for (const method of Object.values(s)) expect(method).not.toHaveBeenCalled();
  });
  it.each([
    [new ActorAuthenticationError(), 'AUTH_REQUIRED'],
    [new PolicyError('POLICY_FORBIDDEN', 403), 'POLICY_FORBIDDEN'],
    [new PolicyError('POLICY_RESOURCE_NOT_FOUND', 404), 'POLICY_RESOURCE_NOT_FOUND'],
    [new Error('RESOURCE_INVALID'), 'QUERY_METRICS_FAILED'],
    [new Error('secret SQL details'), 'QUERY_METRICS_FAILED'],
  ])('preserves typed inventory errors and sanitizes unexpected failures', async (error, code) => {
    const s = service();
    s.inventory.mockRejectedValueOnce(error);
    const result = await createQueryMetricsTool(s as any).handler({ instance_id: 1, mode: 'inventory' }, { actor: admin });
    expect(result).toMatchObject({ success: false, errorCode: code });
    expect(JSON.stringify(result)).not.toContain('secret SQL details');
  });
  it.each([
    [new Error('HERTZBEAT_NOT_BOUND'), 'HERTZBEAT_NOT_BOUND'],
    [new Error('RESOURCE_FORBIDDEN'), 'RESOURCE_FORBIDDEN'],
    [new Error('secret SQL details'), 'HERTZBEAT_MONITORING_UNAVAILABLE'],
  ])('maps HertzBeat monitoring errors safely without leaking details', async (error, code) => {
    const s = service();
    vi.spyOn(monitoring, 'readInvestigationMetrics').mockRejectedValueOnce(error);
    const result = await createQueryMetricsTool(s as any).handler({ instance_id: 1 }, { actor: admin });
    expect(result).toMatchObject({ success: false, errorCode: code });
    expect(JSON.stringify(result)).not.toContain('secret SQL details');
  });
});
