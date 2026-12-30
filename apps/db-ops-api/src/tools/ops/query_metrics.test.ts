import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToolRegistry } from '@slide/agent-core';
import { createQueryMetricsTool, queryMetricsTool } from './query_metrics.js';
import { ActorAuthenticationError, actorContextService } from '../../auth/actor-context.js';
import { recordVerifiedCredential } from '../../auth/chat-credential.js';
import { ChatExecution, guardedChatTools, withChatExecution } from '../../auth/chat-execution.js';
import { PolicyError } from '../../resources/policy-primitives.js';
import { resourceService } from '../../resources/resource-service.js';
import { HertzBeatReadError } from '../../monitoring/hertzbeat/direct-reader.js';
import * as monitoring from '../../monitoring/hertzbeat/investigation-monitoring.js';
import { HertzBeatMonitorError } from '../../monitoring/hertzbeat/metrics.js';
import { createTestActor } from '../../../tests/helpers/index.js';
import { normalizeToolResult, type PolicyDecision } from '../types.js';

const admin = createTestActor({ userId: 1, username: 'admin', roles: ['admin'], permissions: ['*'], requestId: 'test-admin' });
const service = () => ({ query: vi.fn(), discover: vi.fn(), inventory: vi.fn() });
afterEach(() => vi.restoreAllMocks());

it('uses returned HertzBeat metric IDs and never falls back to the legacy service', async () => {
  const s = service();
  const tool = createQueryMetricsTool(s as any);
  const id = 'postgresql.connections.by-database';
  const discover = vi.spyOn(monitoring, 'discoverInvestigationMetrics').mockResolvedValue([{ id, label: '按库连接数', unit: '个', valueType: 'number', history: true, dimension: { id: 'db_name', label: '数据库' } } as any]);
  const read = vi.spyOn(monitoring, 'readInvestigationMetrics').mockRejectedValue(new Error('HERTZBEAT_NOT_BOUND'));
  expect(await tool.handler({ instance_id: 1, mode: 'discover' }, { actor: admin })).toMatchObject({ data: { source: 'hertzbeat', metric_ids: [id] } });
  const result = await tool.handler({ instance_id: 1, metric_ids: [id], mode: 'history', period: '1h' }, { actor: admin });
  expect(read).toHaveBeenCalledWith(admin, { type: 'instance', id: 1 }, expect.objectContaining({ ids: [id], range: '1h' }));
  expect(result).toMatchObject({ success: false, errorCode: 'HERTZBEAT_NOT_BOUND' });
  expect(discover).toHaveBeenCalledOnce();
  expect(s.query).not.toHaveBeenCalled();
  expect(s.discover).not.toHaveBeenCalled();
});

describe('query_metrics authenticated HertzBeat boundary', () => {
  it('requires an authenticated actor before any read', async () => {
    const s = service();
    expect(await createQueryMetricsTool(s as any).handler({ instance_id: 1 })).toMatchObject({ success: false, errorCode: 'AUTH_REQUIRED' });
    expect(s.query).not.toHaveBeenCalled();
  });

  it('returns HertzBeat unbound and upstream failures without a healthy/empty success', async () => {
    const tool = createQueryMetricsTool(service() as any);
    vi.spyOn(monitoring, 'readInvestigationMetrics').mockRejectedValueOnce(new Error('HERTZBEAT_NOT_BOUND')).mockRejectedValueOnce(new Error('secret SQL details'));
    expect(await tool.handler({ instance_id: 999 }, { actor: admin })).toMatchObject({ success: false, errorCode: 'HERTZBEAT_NOT_BOUND' });
    const result = await tool.handler({ instance_id: 1 }, { actor: admin });
    expect(result).toMatchObject({ success: false, errorCode: 'HERTZBEAT_MONITORING_UNAVAILABLE' });
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  it('rejects malformed arguments and ambiguous resources without reading values', async () => {
    const s = service(), tool = createQueryMetricsTool(s as any);
    const read = vi.spyOn(monitoring, 'readInvestigationMetrics');
    for (const input of [{ instance_id: -1 }, { instance_id: 1, mode: 'bad' }, { instance_id: 1, interval: 'bad' }, { instance_id: 1, metric_ids: ['x; DROP TABLE'] }, { instance_id: 1, resourceType: 'server', resourceId: 2 }]) {
      expect((await tool.handler(input, { actor: admin })).success).toBe(false);
    }
    expect(read).not.toHaveBeenCalled();
    expect(s.query).not.toHaveBeenCalled();
  });

  it('passes explicit discovery and inventory reads through authorized services', async () => {
    const s = service();
    s.inventory.mockResolvedValue({ attributes: {} });
    const discover = vi.spyOn(monitoring, 'discoverInvestigationMetrics').mockResolvedValue([]);
    const tool = createQueryMetricsTool(s as any);
    await tool.handler({ resourceType: 'server', resourceId: 3, mode: 'discover' }, { actor: admin });
    expect(discover).toHaveBeenCalledWith(admin, { type: 'server', id: 3 }, undefined);
    await tool.handler({ instance_id: 1, mode: 'inventory' }, { actor: admin });
    expect(s.inventory).toHaveBeenCalledWith(admin, { type: 'instance', id: 1 });
  });

  it('forwards history mode and range to HertzBeat monitoring', async () => {
    const read = vi.spyOn(monitoring, 'readInvestigationMetrics').mockResolvedValue({ source: 'hertzbeat', status: 'available', metrics: [] } as any);
    await createQueryMetricsTool(service() as any).handler({ instance_id: 1, mode: 'history', period: '24h' }, { actor: admin });
    expect(read).toHaveBeenCalledWith(admin, { type: 'instance', id: 1 }, expect.objectContaining({ range: '1d' }));
  });
});

describe('query_metrics error codes', () => {
  it.each([
    [{ instance_id: 1, resourceType: 'server', resourceId: 2 }, 'RESOURCE_AMBIGUOUS'],
    [{ instance_id: 1, resourceId: 2 }, 'RESOURCE_AMBIGUOUS'],
    [{}, 'RESOURCE_INVALID'], [{ resourceType: 'server' }, 'RESOURCE_INVALID'], [{ resourceId: 2 }, 'RESOURCE_INVALID'],
    [{ instance_id: -1 }, 'INVALID_ARGUMENTS'], [{ instance_id: 1, series_index: 0 }, 'INVALID_ARGUMENTS'],
  ])('classifies %j as %s without accessing services', async (input, code) => {
    const s = service(), read = vi.spyOn(monitoring, 'readInvestigationMetrics');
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

  it('#1188 default inventory reader maps resourceService.detail RESOURCE_NOT_FOUND to RESOURCE_NOT_FOUND (not QUERY_METRICS_FAILED)', async () => {
    vi.spyOn(actorContextService, 'revalidateActor').mockResolvedValue(admin);
    vi.spyOn(resourceService, 'detail').mockRejectedValueOnce(new Error('RESOURCE_NOT_FOUND'));
    expect(await queryMetricsTool.handler({ resourceType: 'server', resourceId: 999, mode: 'inventory' }, { actor: admin })).toMatchObject({ success: false, status: 'error', errorCode: 'RESOURCE_NOT_FOUND' });
  });

  it.each([
    [new Error('HERTZBEAT_NOT_BOUND'), 'HERTZBEAT_NOT_BOUND'],
    [new Error('HERTZBEAT_NOT_ENABLED'), 'HERTZBEAT_NOT_ENABLED'],
    [new Error('HERTZBEAT_CREDENTIALS_UNUSABLE'), 'HERTZBEAT_CREDENTIALS_UNUSABLE'],
    [new Error('HERTZBEAT_MONITOR_NOT_FOUND'), 'HERTZBEAT_MONITOR_NOT_FOUND'],
    [new Error('RESOURCE_FORBIDDEN'), 'RESOURCE_FORBIDDEN'],
    [new HertzBeatReadError('auth_failed', 'HERTZBEAT_AUTH_FAILED'), 'HERTZBEAT_AUTH_FAILED'],
    [new HertzBeatReadError('upstream_unavailable', 'HERTZBEAT_UPSTREAM_HTTP_5XX'), 'HERTZBEAT_UPSTREAM_HTTP_5XX'],
    [new HertzBeatReadError('upstream_unavailable', 'HERTZBEAT_ORIGIN_DNS_FAILED'), 'HERTZBEAT_ORIGIN_DNS_FAILED'],
    [new HertzBeatReadError('upstream_unavailable', 'secret host 10.0.0.1:1157'), 'HERTZBEAT_UPSTREAM_UNAVAILABLE'],
    [new HertzBeatMonitorError('HERTZBEAT_MONITOR_MISMATCH'), 'HERTZBEAT_MONITOR_MISMATCH'],
    [new HertzBeatMonitorError('HERTZBEAT_HISTORY_KEY_CONFLICT'), 'HERTZBEAT_HISTORY_KEY_CONFLICT'],
    [new Error('__proto__'), 'HERTZBEAT_MONITORING_UNAVAILABLE'],
    [new Error('constructor'), 'HERTZBEAT_MONITORING_UNAVAILABLE'],
    [new Error('secret SQL details'), 'HERTZBEAT_MONITORING_UNAVAILABLE'],
  ])('maps HertzBeat monitoring errors safely without leaking details (%#)', async (error, code) => {
    vi.spyOn(monitoring, 'readInvestigationMetrics').mockRejectedValueOnce(error);
    const result = await createQueryMetricsTool(service() as any).handler({ instance_id: 1 }, { actor: admin });
    expect(result).toMatchObject({ success: false, errorCode: code });
    expect(JSON.stringify(result)).not.toMatch(/secret|10\.0\.0\.1/u);
  });
});

describe('query_metrics ordinary chat result budget', () => {
  const budget = 16 * 1024;
  const startMs = Date.parse('2026-09-18T00:00:00.000Z');
  const input = { resourceType: 'server', resourceId: 3, mode: 'history', period: '24h' };
  const ids = ['linux.cpu.usage', 'linux.memory.usage'];
  const pointTime = (i: number) => startMs + i * 900_000;
  const serialize = (r: unknown) => JSON.stringify(r, null, 2);

  function historyMetric(id: string, count: number, opts?: { withExtremes?: boolean; extraCatalogFields?: Record<string, unknown>; buildPoint?: (i: number) => { time: number; value: number | null; min?: number; max?: number } }) {
    const points = Array.from({ length: count }, (_, i) => {
      if (opts?.buildPoint) return opts.buildPoint(i);
      const value = i === count - 1 ? null : i === 35 ? 98.5 : i === 42 ? 1.2 : 50;
      return opts?.withExtremes && value !== null ? { time: pointTime(i), value, min: value, max: value } : { time: pointTime(i), value };
    });
    return {
      id, label: id === 'linux.cpu.usage' ? 'CPU 使用率' : '内存使用率', unit: '%', valueType: 'number' as const, history: true,
      dimension: null, group: 'cpu', field: 'usage', numericType: 'percent' as const, maximum: 100, ...(opts?.extraCatalogFields ?? {}),
      status: 'available' as const, series: [{ dimension: null, points }],
    };
  }
  const response = (metrics: any[], extra: Record<string, unknown> = {}) => ({
    source: 'hertzbeat' as const, resource: { type: 'server' as const, id: 3 }, status: 'available' as const, truncated: false, range: '1d' as const, metrics, ...extra,
  });

  async function chat(tool: ReturnType<typeof createQueryMetricsTool>, args: Record<string, unknown>, charLimit?: number, roles: readonly string[] = admin.roles) {
    const actor = recordVerifiedCredential({ ...admin, roles }, 'fixture', Date.now() / 1000 + 60);
    const scope = new ChatExecution(actor, 'session', 'run', async () => undefined);
    const registry = new ToolRegistry();
    const policyDecision: PolicyDecision | undefined = charLimit === undefined ? undefined : {
      allow: true, reasonCode: 'ALLOW', actor: { userId: actor.userId, username: actor.username, roles: actor.roles },
      tool: tool.name, resource: { type: 'server', serverId: 3 }, requestId: actor.requestId,
    };
    registry.register({
      name: tool.name, description: tool.description, parameters: tool.parameters, readOnly: true, concurrencySafe: true, exclusive: false,
      execute: async (params) => {
        const res = await tool.handler(params, { actor, policyDecision });
        return policyDecision ? { ...normalizeToolResult(res, tool.name), policyDecision } : res;
      },
    });
    try { return await withChatExecution(scope, () => guardedChatTools(registry, charLimit).execute(tool.name, args)); } finally { scope.release(); }
  }

  it('keeps ordinary-sized chat results and full results outside chat unchanged', async () => {
    const tool = createQueryMetricsTool(service() as any);
    const read = vi.spyOn(monitoring, 'readInvestigationMetrics').mockResolvedValue(response([historyMetric(ids[0], 2)]) as any);
    expect(await chat(tool, input)).toEqual(await tool.handler(input, { actor: admin }));

    const large = response(ids.map((id) => historyMetric(id, 180, { withExtremes: true })));
    read.mockResolvedValueOnce(large as any);
    const nonChat = await tool.handler(input, { actor: admin, sessionId: 'investigation' });
    expect(nonChat.data).toEqual(large);
    expect(Buffer.byteLength(serialize(nonChat), 'utf8')).toBeGreaterThan(budget);
  });

  it('keeps all selected points when stripping internal catalog metadata brings the result within budget', async () => {
    const tool = createQueryMetricsTool(service() as any);
    const verboseStates = Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`STATE_${i}`, `VALUE_${'x'.repeat(30)}_${i}`]));
    const selected = historyMetric(ids[0], 6, { extraCatalogFields: { stateValues: verboseStates } });
    vi.spyOn(monitoring, 'readInvestigationMetrics').mockResolvedValue(response([selected]) as any);
    const compact = await chat(tool, { ...input, metric_ids: [ids[0]] });
    expect(Buffer.byteLength(serialize(compact), 'utf8')).toBeLessThanOrEqual(budget);
    expect(compact).toMatchObject({ success: true, status: 'warning', data: { projection: { kind: 'all_points', definition_detail: 'summary' }, metrics: [{ id: ids[0], series: [{ omitted_points: 0, points: selected.series[0].points }] }] } });
    expect((compact as any).data.metrics[0]).not.toHaveProperty('stateValues');
    expect((compact as any).data.metrics[0]).not.toHaveProperty('group');
  });

  it('keeps exact extremes and missing values in a representative-points summary', async () => {
    const tool = createQueryMetricsTool(service() as any);
    const large = response(ids.map((id) => historyMetric(id, 180, { withExtremes: true })));
    vi.spyOn(monitoring, 'readInvestigationMetrics').mockResolvedValue(large as any);
    const compact = await chat(tool, { ...input, metric_ids: ids });
    expect(Buffer.byteLength(serialize(compact), 'utf8')).toBeLessThanOrEqual(budget);
    expect(compact).toMatchObject({
      success: true, status: 'warning',
      data: {
        range: '1d', projection: { kind: 'representative_points', definition_detail: 'summary' },
        metrics: large.metrics.map((m) => ({
          id: m.id, unit: '%',
          series: [{ dimension: null, omitted_points: 175, point_counts: { total: 180, missing_values: 1 }, points: [0, 35, 42, 178, 179].map((i) => m.series[0].points[i]) }],
        })),
      },
    });
  });

  it('retains both displayed value extremes and intra-bucket sample extremes when point min/max are kept or omitted', async () => {
    const tool = createQueryMetricsTool(service() as any);
    const oneMetric = historyMetric(ids[0], 80, {
      withExtremes: true,
      buildPoint: (i) => { const value = i === 20 ? 90 : i === 25 ? 10 : 50; return { time: pointTime(i), value, min: i === 15 ? 0 : value, max: i === 10 ? 100 : value }; },
    });
    const read = vi.spyOn(monitoring, 'readInvestigationMetrics').mockResolvedValue(response([oneMetric]) as any);

    const withExtremes = await chat(tool, { ...input, metric_ids: [ids[0]] }, 2_500);
    expect(serialize(withExtremes).length).toBeLessThanOrEqual(2_500);
    expect(withExtremes).toMatchObject({
      success: true, status: 'warning',
      data: {
        projection: { kind: 'representative_points' },
        metrics: [{ series: [{ points: expect.arrayContaining([expect.objectContaining({ time: pointTime(10), max: 100 }), expect.objectContaining({ time: pointTime(15), min: 0 }), expect.objectContaining({ time: pointTime(20), value: 90 }), expect.objectContaining({ time: pointTime(25), value: 10 })]) }] }],
      },
    });
    expect((withExtremes as any).data.projection.point_extremes).toBeUndefined();

    read.mockResolvedValueOnce(response([{ ...oneMetric, series: Array.from({ length: 10 }, (_, s) => ({ dimension: `/mnt/volume-${s}`, points: oneMetric.series[0].points })) }]) as any);
    const omitted = await chat(tool, { ...input, metric_ids: [ids[0]] }, 10_000);
    expect(serialize(omitted).length).toBeLessThanOrEqual(10_000);
    expect(omitted).toMatchObject({
      success: true, status: 'warning',
      data: {
        projection: { kind: 'representative_points', point_extremes: 'omitted' },
        metrics: [{ series: expect.arrayContaining([expect.objectContaining({ dimension: '/mnt/volume-0', sample_extremes: { min: { value: 0, time: pointTime(15) }, max: { value: 100, time: pointTime(10) } }, points: expect.arrayContaining([expect.objectContaining({ value: 90 }), expect.objectContaining({ value: 10 })]) })]) }],
      },
    });
    for (const pt of (omitted as any).data.metrics[0].series[0].points) { expect(pt).not.toHaveProperty('min'); expect(pt).not.toHaveProperty('max'); }
  });

  it('rejects oversized discover and inventory chat results with actionable guidance', async () => {
    const s = service(), tool = createQueryMetricsTool(s as any);
    vi.spyOn(monitoring, 'discoverInvestigationMetrics').mockResolvedValue([{ id: ids[0], label: '定义'.repeat(3000), unit: '%', valueType: 'number', history: true, dimension: null } as any]);
    expect(await chat(tool, { resourceType: 'server', resourceId: 3, mode: 'discover' })).toMatchObject({ success: false, status: 'error', errorCode: 'QUERY_METRICS_RESULT_TOO_LARGE', next_actions: [expect.stringContaining('discovery_limit')] });

    s.inventory.mockResolvedValue({ type: 'server', id: '3', attributes: { note: { value: '属性'.repeat(3000) } } });
    expect(await chat(tool, { resourceType: 'server', resourceId: 3, mode: 'inventory' })).toMatchObject({ success: false, status: 'error', errorCode: 'QUERY_METRICS_RESULT_TOO_LARGE', next_actions: [expect.stringContaining('资源详情')] });
  });

  it('uses UTF-8 bytes and gives a narrower-read error when even the projection exceeds the budget', async () => {
    const tool = createQueryMetricsTool(service() as any);
    const large = response([{ ...historyMetric(ids[0], 1), label: '观测'.repeat(3000) }]);
    expect(serialize(large).length).toBeLessThan(budget);
    expect(Buffer.byteLength(serialize(large), 'utf8')).toBeGreaterThan(budget);
    vi.spyOn(monitoring, 'readInvestigationMetrics').mockResolvedValue(large as any);
    const result = await chat(tool, input);
    expect(result).toMatchObject({ success: false, status: 'error', errorCode: 'QUERY_METRICS_RESULT_TOO_LARGE', next_actions: [expect.stringContaining('metric_ids'), expect.stringContaining('from/to')] });
    expect(result).not.toHaveProperty('data');
  });

  it('returns a readable, un-truncated error receipt at 1000 chars even with many long actor roles and enforces 16 KiB on the complete receipt', async () => {
    const s = service(), tool = createQueryMetricsTool(s as any);
    const manyRoles = Array.from({ length: 8 }, (_, i) => `role_${i}_${'a'.repeat(43)}`);
    vi.spyOn(monitoring, 'readInvestigationMetrics').mockResolvedValue(response([historyMetric(ids[0], 20)]) as any);
    const historyErr = await chat(tool, { ...input, metric_ids: [ids[0]] }, 1000, manyRoles);
    expect(historyErr).toMatchObject({ status: 'error', errorCode: 'QUERY_METRICS_RESULT_TOO_LARGE', next_actions: [expect.stringContaining('metric_ids'), expect.stringContaining('from/to')], policyDecision: { allow: true, reasonCode: 'ALLOW' } });
    expect(serialize(historyErr).length).toBeLessThanOrEqual(1000);
    expect(() => JSON.parse(serialize(historyErr))).not.toThrow();

    s.inventory.mockResolvedValue({ type: 'server', id: '3', attributes: { note: { value: '属性'.repeat(3000) } } });
    const invErr = await chat(tool, { resourceType: 'server', resourceId: 3, mode: 'inventory' }, 1000, manyRoles);
    expect(invErr).toMatchObject({ success: false, status: 'error', errorCode: 'QUERY_METRICS_RESULT_TOO_LARGE', policyDecision: { allow: true, reasonCode: 'ALLOW' } });
    expect(serialize(invErr).length).toBeLessThanOrEqual(1000);
    expect(() => JSON.parse(serialize(invErr))).not.toThrow();

    s.inventory.mockResolvedValue({ type: 'server', id: '3', attributes: { payload: { value: 'a'.repeat(16_150) } } });
    const nearEdge = await chat(tool, { resourceType: 'server', resourceId: 3, mode: 'inventory' }, 20_000, manyRoles);
    expect(Buffer.byteLength(serialize(nearEdge), 'utf8')).toBeLessThanOrEqual(budget);
    expect(nearEdge).toMatchObject({ success: false, errorCode: 'QUERY_METRICS_RESULT_TOO_LARGE' });
  });
});

describe('query_metrics informative status summaries (#1259)', () => {
  const mkRes = (status: string, metrics: unknown[], extra: Record<string, unknown> = {}) => ({
    source: 'hertzbeat', resource: { type: 'instance', id: 1 }, status, truncated: false, metrics, ...extra,
  });

  it('distinguishes sampled vs missing metrics in partial results and produces distinct summaries for different queries', async () => {
    const tool = createQueryMetricsTool(service() as any);
    const read = vi.spyOn(monitoring, 'readInvestigationMetrics');

    read.mockResolvedValueOnce(mkRes('partial', [
      { id: 'mysql.threads.running', status: 'available', series: [{ dimension: null, points: [{ time: 1000, value: 14 }] }] },
      { id: 'mysql.connections.active', status: 'available', series: [{ dimension: null, points: [{ time: 1000, value: 88 }] }] },
      { id: 'mysql.innodb.lock_waits', status: 'empty', series: [] },
    ], { range: '1h' }) as any);
    const partial1 = await tool.handler({ instance_id: 1, mode: 'history', period: '1h', metric_ids: ['mysql.threads.running', 'mysql.connections.active', 'mysql.innodb.lock_waits'] }, { actor: admin });
    expect(partial1).toMatchObject({ success: true, status: 'warning' });
    for (const s of ['mysql.threads.running', 'mysql.connections.active', 'mysql.innodb.lock_waits', '2 项有样本', '1 项缺失']) expect(partial1.summary).toContain(s);
    expect(partial1.summary).not.toBe('监控样本缺失、过期或覆盖不完整');

    read.mockResolvedValueOnce(mkRes('partial', [
      { id: 'mysql.qps', status: 'available', series: [{ dimension: null, points: [{ time: 1000, value: 320 }] }] },
      { id: 'mysql.buffer_pool.hit_ratio', status: 'unsupported', reason: 'HERTZBEAT_METRIC_UNAVAILABLE' },
      { id: 'mysql.replication.lag', status: 'unknown', reason: 'HERTZBEAT_SAMPLE_UNAVAILABLE' },
    ], { range: '1h' }) as any);
    const partial2 = await tool.handler({ instance_id: 1, mode: 'history', period: '1h', metric_ids: ['mysql.qps', 'mysql.buffer_pool.hit_ratio', 'mysql.replication.lag'] }, { actor: admin });
    expect(partial2).toMatchObject({ success: true, status: 'warning' });
    for (const s of ['mysql.qps', '1 项有样本', '2 项缺失/覆盖不完整']) expect(partial2.summary).toContain(s);
    expect(partial2.summary).not.toEqual(partial1.summary);
  });

  it('distinguishes empty, stale, mixed stale+partial, clipped partial, and available summaries', async () => {
    const tool = createQueryMetricsTool(service() as any);
    const read = vi.spyOn(monitoring, 'readInvestigationMetrics');

    read.mockResolvedValueOnce(mkRes('empty', [{ id: 'mysql.slow_queries', status: 'empty', rows: [] }, { id: 'mysql.innodb.lock_waits', status: 'empty', rows: [] }]) as any);
    const emptyRes = await tool.handler({ instance_id: 1, metric_ids: ['mysql.slow_queries', 'mysql.innodb.lock_waits'] }, { actor: admin });
    expect(emptyRes.status).toBe('warning');
    expect(emptyRes.summary).toContain('查询指标（mysql.slow_queries、mysql.innodb.lock_waits）均无样本');
    expect(emptyRes.summary).toContain('0 项有样本，2 项缺失');

    read.mockResolvedValueOnce(mkRes('partial', [{ id: 'linux.cpu.usage', status: 'stale', rows: [{ dimension: null, value: 42 }] }, { id: 'linux.memory.usage', status: 'stale', rows: [{ dimension: null, value: 65 }] }], { resource: { type: 'server', id: 3 } }) as any);
    const staleRes = await tool.handler({ resourceType: 'server', resourceId: 3, metric_ids: ['linux.cpu.usage', 'linux.memory.usage'] }, { actor: admin });
    expect(staleRes.status).toBe('warning');
    expect(staleRes.summary).toContain('查询指标（linux.cpu.usage、linux.memory.usage）样本已过期');
    expect(staleRes.summary).toContain('0 项新鲜样本，2 项已过期');

    read.mockResolvedValueOnce(mkRes('partial', [{ id: 'linux.cpu.usage', status: 'available', rows: [{ dimension: null, value: 35 }] }, { id: 'linux.memory.usage', status: 'stale', rows: [{ dimension: null, value: 60 }] }, { id: 'linux.disk.io', status: 'empty', rows: [] }], { resource: { type: 'server', id: 3 } }) as any);
    const mixedRes = await tool.handler({ resourceType: 'server', resourceId: 3, metric_ids: ['linux.cpu.usage', 'linux.memory.usage', 'linux.disk.io'] }, { actor: admin });
    expect(mixedRes.status).toBe('warning');
    for (const s of ['1 项有样本（linux.cpu.usage）', '1 项样本已过期（linux.memory.usage）', '1 项缺失（linux.disk.io）']) expect(mixedRes.summary).toContain(s);

    read.mockResolvedValueOnce(mkRes('partial', [{ id: 'mysql.threads.running', status: 'partial', series: [{ dimension: null, points: [{ time: 1000, value: 9 }] }] }]) as any);
    const clippedRes = await tool.handler({ instance_id: 1, mode: 'history', period: '1h', metric_ids: ['mysql.threads.running'] }, { actor: admin });
    expect(clippedRes.status).toBe('warning');
    expect(clippedRes.summary).toContain('监控指标（mysql.threads.running）：1 项有样本（覆盖不完整）');

    read.mockResolvedValueOnce(mkRes('available', [{ id: 'mysql.threads.running', status: 'available', rows: [{ dimension: null, value: 12 }] }, { id: 'mysql.connections.active', status: 'available', rows: [{ dimension: null, value: 50 }] }]) as any);
    const availRes = await tool.handler({ instance_id: 1, metric_ids: ['mysql.threads.running', 'mysql.connections.active'] }, { actor: admin });
    expect(availRes.status).toBe('success');
    expect(availRes.summary).toBe('监控指标（mysql.threads.running、mysql.connections.active）：2 项有样本 · mysql.threads.running 12、mysql.connections.active 50');
  });

  it('bounds long metric lists with truncation counts and omits untrusted/secret metric IDs', async () => {
    const tool = createQueryMetricsTool(service() as any);
    const requested = Array.from({ length: 10 }, (_, idx) => `mysql.metric_${idx + 1}`);
    vi.spyOn(monitoring, 'readInvestigationMetrics').mockResolvedValueOnce(mkRes('partial', [
      ...requested.slice(0, 6).map((id) => ({ id, status: 'available', rows: [{ dimension: null, value: 1 }] })),
      { id: '10.20.30.40', status: 'empty', rows: [] },
      { id: 'SELECT * FROM users; password=leaked', status: 'empty', rows: [] },
    ], { truncated: true }) as any);

    const res = await tool.handler({ instance_id: 1, metric_ids: requested }, { actor: admin });
    expect(res.status).toBe('warning');
    for (const s of ['等 10 项', '6 项有样本', '2 项缺失', '另有 4 项未读取（结果已截断）']) expect(res.summary).toContain(s);
    for (const bad of ['10.20.30.40', 'SELECT', 'leaked']) expect(res.summary).not.toContain(bad);
    expect((res.summary ?? '').length).toBeLessThan(260);
  });

  it('forwards valid dimension_value in realtime/history modes and rejects invalid or conflicting combinations', async () => {
    const tool = createQueryMetricsTool(service() as any);
    const read = vi.spyOn(monitoring, 'readInvestigationMetrics').mockResolvedValue(mkRes('available', [
      { id: 'linux.disk.usage-by-mount', unit: '%', status: 'available', rows: [{ dimension: '/', value: 81 }] },
    ]) as any);

    const rt = await tool.handler({ resourceType: 'server', resourceId: 72, mode: 'realtime', metric_ids: ['linux.disk.usage-by-mount'], dimension_value: ' / ' }, { actor: admin });
    expect(rt.success).toBe(true);
    expect(read).toHaveBeenLastCalledWith(admin, { type: 'server', id: 72 }, expect.objectContaining({ ids: ['linux.disk.usage-by-mount'], dimensionValue: '/', seriesIndex: undefined }));

    const hist = await tool.handler({ resourceType: 'server', resourceId: 72, mode: 'history', metric_ids: ['linux.disk.usage-by-mount'], dimension_value: '/tpdata', period: '1h' }, { actor: admin });
    expect(hist.success).toBe(true);
    expect(read).toHaveBeenLastCalledWith(admin, { type: 'server', id: 72 }, expect.objectContaining({ ids: ['linux.disk.usage-by-mount'], dimensionValue: '/tpdata', range: '1h' }));

    read.mockClear();
    for (const badArgs of [
      { resourceType: 'server', resourceId: 72, mode: 'realtime', metric_ids: ['linux.disk.usage-by-mount'], dimension_value: '   ' },
      { resourceType: 'server', resourceId: 72, mode: 'realtime', metric_ids: ['linux.disk.usage-by-mount'], dimension_value: '/\n/etc' },
      { resourceType: 'server', resourceId: 72, mode: 'realtime', metric_ids: ['linux.disk.usage-by-mount'], dimension_value: 'a'.repeat(129) },
      { resourceType: 'server', resourceId: 72, mode: 'realtime', metric_ids: ['linux.disk.usage-by-mount'], dimension_value: '/', series_index: 0 },
      { resourceType: 'server', resourceId: 72, mode: 'realtime', metric_ids: ['linux.disk.usage-by-mount', 'linux.cpu.usage'], dimension_value: '/' },
      { resourceType: 'server', resourceId: 72, mode: 'realtime', dimension_value: '/' },
      { resourceType: 'server', resourceId: 72, mode: 'discover', metric_ids: ['linux.disk.usage-by-mount'], dimension_value: '/' },
    ]) {
      const denied = await tool.handler(badArgs, { actor: admin });
      expect(denied).toMatchObject({ success: false, errorCode: 'INVALID_ARGUMENTS' });
    }
    expect(read).not.toHaveBeenCalled();
  });
});
