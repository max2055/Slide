import { afterEach, describe, expect, it, vi } from 'vitest';
import { dbConnection } from './db-connection.js';
import * as metricRead from './metrics/consumers/resource-api.js';
import * as monitorRead from './monitoring/hertzbeat/report-monitoring.js';
import { serverDatabaseService, type ServerRow } from './server-database-service.js';
import { scoreNetwork, scoreReachability, ServerReportService, type ServerReportEntry } from './server-report-service.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('server report health dimensions', () => {
  it('treats missing network evidence as unknown and zero errors as healthy', () => {
    expect(scoreNetwork(null, null)).toBeNull();
    expect(scoreNetwork(0, 0)).toBe(100);
    expect(scoreNetwork(null, 0)).toBeNull();
    expect(scoreNetwork(10 / 60, 0)).toBe(60);
    expect(scoreNetwork(4 / 60, 6 / 60)).toBe(60);
    expect(scoreNetwork(11 / 60, 0)).toBe(20);
  });

  it('weights reachability as an explicit degraded dimension', () => {
    expect(scoreReachability('online')).toBe(100);
    expect(scoreReachability('unreachable')).toBe(0);
    expect(scoreReachability('unknown')).toBeNull();
  });

  it('keeps measured zero and valid scores visible while identifying unscored targets in both export formats', () => {
    const generated_at = '2026-10-29T12:00:00.000Z';
    const measured: ServerReportEntry = {
      host: 'scored.fixture.invalid', label: null, status: 'online', cpu_score: 100, memory_score: 60,
      disk_score: 0, load_score: 0, reachability_score: 100, network_score: null, io_score: null,
      health_status: 'healthy', metrics_fresh: true, metrics_recorded_at: generated_at, overall_score: 91,
      metrics_summary: { cpu_usage_pct: 0, memory_usage_pct: 75, disk_usage_pct: null, load_1min: null,
        network_errors: null, network_drops: null, disk_io_time_ms: null },
    };
    const unscored: ServerReportEntry = {
      ...measured, host: 'unscored.fixture.invalid', status: 'unreachable', cpu_score: 0, memory_score: 0,
      reachability_score: 0, health_status: 'unknown', metrics_fresh: false, metrics_recorded_at: null, overall_score: 0,
      metrics_summary: { ...measured.metrics_summary, cpu_usage_pct: null, memory_usage_pct: null },
    };
    const report = { generated_at, server_count: 2, healthy_count: 1, warning_count: 0, critical_count: 0,
      unknown_count: 1, servers: [measured, unscored] };
    const service = new ServerReportService();
    const html = service.generateHtml(report);
    expect(html).toMatch(/<div class="num">1<\/div>\s*<div class="label">未评分<\/div>/);
    expect(html).toContain('100<br><small>0%</small>');
    expect(html).toContain('60<br><small>75%</small>');
    const unscoredRow = html.split('<tr>').find(row => row.includes(unscored.host));
    expect(unscoredRow).toContain('最近连接检查失败，缺少有效采集样本');
    expect(unscoredRow?.match(/未评分/g)).toHaveLength(7);
    expect(unscoredRow).not.toContain('score-critical');
    const markdown = service.generateMarkdown(report);
    expect(markdown).toContain('| 未评分 | 1 |');
    expect(markdown).toContain('| **91** | 0% | 75% |');
    expect(markdown).toContain('最近连接检查失败，缺少有效采集样本');
    expect(markdown).toContain('| **未评分** | — | — |');
    expect(unscored.overall_score).toBe(0);
  });
});

it('reads only the allowed servers in an all-target report and refuses an explicit out-of-scope server', async () => {
  vi.spyOn(dbConnection, 'getPool').mockReturnValue({} as NonNullable<ReturnType<typeof dbConnection.getPool>>);
  vi.spyOn(serverDatabaseService, 'getAllServers').mockResolvedValue([
    { id: 71, host: 'scope-one.fixture.invalid', status: 'online' } as ServerRow,
    { id: 72, host: 'scope-two.fixture.invalid', status: 'offline' } as ServerRow,
  ]);
  const getServer = vi.spyOn(serverDatabaseService, 'getServerById');
  const read = vi.spyOn(metricRead, 'resourceMetricRead').mockResolvedValue({ metrics: [] } as unknown as Awaited<ReturnType<typeof metricRead.resourceMetricRead>>);
  const scoped = {
    userId: 9, username: 'scoped-reader', roles: [], permissions: ['servers:view'], instanceScopes: {}, sessionVersion: 1,
    requestId: 'scoped-report', resourceBoundary: { serverIds: [72], instanceIds: [], networkDeviceIds: [] },
  };
  const service = new ServerReportService();
  const report = await service.generateReport(undefined, scoped);
  expect(report.server_count).toBe(1);
  expect(report.servers[0].host).toBe('scope-two.fixture.invalid');
  expect(read).toHaveBeenCalledTimes(1);
  expect(read.mock.calls[0][1]).toEqual({ type: 'server', id: 72 });
  await expect(service.generateReport([71], scoped)).rejects.toMatchObject({ code: 'POLICY_FORBIDDEN', status: 403 });
  expect(getServer).not.toHaveBeenCalled();
});

it('reads linux.filesystem.used_ratio and refuses to report healthy when disk mount metrics are missing', async () => {
  const now = new Date('2026-11-30T12:00:00.000Z');
  vi.spyOn(dbConnection, 'getPool').mockReturnValue({} as NonNullable<ReturnType<typeof dbConnection.getPool>>);
  vi.spyOn(serverDatabaseService, 'getAllServers').mockResolvedValue([
    { id: 1, host: 'with-disk.invalid', status: 'online', last_check_at: now.toISOString() } as unknown as ServerRow,
    { id: 2, host: 'no-disk.invalid', status: 'online', last_check_at: now.toISOString() } as unknown as ServerRow,
  ]);
  vi.spyOn(metricRead, 'resourceMetricRead').mockImplementation(async (_actor, ref) => {
    const baseMetrics = [
      { metric_id: 'linux.cpu.user_system_percent', unit: '%', dimensions: {}, value: { value: 12 }, quality: { status: 'good' }, freshness: 'fresh', recorded_at: now.toISOString() },
      { metric_id: 'linux.memory.used_percent', unit: '%', dimensions: {}, value: { value: 30 }, quality: { status: 'good' }, freshness: 'fresh', recorded_at: now.toISOString() },
    ];
    if (ref.id === 1) {
      baseMetrics.push({ metric_id: 'linux.filesystem.used_ratio', unit: '1', dimensions: { mount: '/' }, value: { value: 0.4 }, quality: { status: 'good' }, freshness: 'fresh', recorded_at: now.toISOString() });
    }
    return { metrics: baseMetrics, semantic_metrics: undefined } as unknown as Awaited<ReturnType<typeof metricRead.resourceMetricRead>>;
  });

  const service = new ServerReportService(() => now);
  const report = await service.generateReport();
  const withDisk = report.servers.find((s) => s.host === 'with-disk.invalid')!;
  const noDisk = report.servers.find((s) => s.host === 'no-disk.invalid')!;

  expect(withDisk.metrics_summary.disk_usage_pct).toBe(40);
  expect(withDisk.health_status).toBe('healthy');

  expect(noDisk.metrics_summary.disk_usage_pct).toBeNull();
  expect(noDisk.health_status).toBe('warning');
});

it('scores multi-mount disk by worst mount usage so a 99% full mount marks host critical', async () => {
  const now = new Date('2026-11-30T12:00:00.000Z');
  vi.spyOn(dbConnection, 'getPool').mockReturnValue({} as NonNullable<ReturnType<typeof dbConnection.getPool>>);
  vi.spyOn(serverDatabaseService, 'getAllServers').mockResolvedValue([
    { id: 3, host: 'full-mount.invalid', status: 'online', last_check_at: now.toISOString() } as unknown as ServerRow,
  ]);
  vi.spyOn(metricRead, 'resourceMetricRead').mockResolvedValue({
    metrics: [
      { metric_id: 'linux.cpu.user_system_percent', unit: '%', dimensions: {}, value: { value: 5 }, quality: { status: 'good' }, freshness: 'fresh', recorded_at: now.toISOString() },
      { metric_id: 'linux.memory.used_percent', unit: '%', dimensions: {}, value: { value: 10 }, quality: { status: 'good' }, freshness: 'fresh', recorded_at: now.toISOString() },
      { metric_id: 'linux.filesystem.used_ratio', unit: '1', dimensions: { mount: '/boot' }, value: { value: 0.01 }, quality: { status: 'good' }, freshness: 'fresh', recorded_at: now.toISOString() },
      { metric_id: 'linux.filesystem.used_ratio', unit: '1', dimensions: { mount: '/data' }, value: { value: 0.99 }, quality: { status: 'good' }, freshness: 'fresh', recorded_at: now.toISOString() },
    ],
    semantic_metrics: undefined,
  } as unknown as Awaited<ReturnType<typeof metricRead.resourceMetricRead>>);

  const service = new ServerReportService(() => now);
  const report = await service.generateReport();
  const host = report.servers[0]!;
  expect(host.disk_score).toBe(20);
  expect(host.metrics_summary.disk_usage_pct).toBe(99);
  expect(host.health_status).toBe('critical');
  expect(report.healthy_count).toBe(0);
  expect(report.critical_count).toBe(1);
});

it('uses the same per-mount freshness for ranking, status and both exports (#1122)', async () => {
  const now = new Date('2026-12-05T12:00:00.000Z');
  const sixMinutesAgo = '2026-12-05T11:54:00.000Z';
  vi.spyOn(dbConnection, 'getPool').mockReturnValue({} as NonNullable<ReturnType<typeof dbConnection.getPool>>);
  vi.spyOn(serverDatabaseService, 'getAllServers').mockResolvedValue([
    { id: 4, host: 'stale.fixture.invalid', status: 'online', last_check_at: now.toISOString() } as unknown as ServerRow,
    { id: 5, host: 'mixed.fixture.invalid', status: 'online', last_check_at: now.toISOString() } as unknown as ServerRow,
    { id: 6, host: 'full.fixture.invalid', status: 'online', last_check_at: now.toISOString() } as unknown as ServerRow,
  ]);
  vi.spyOn(metricRead, 'resourceMetricRead').mockImplementation(async (_actor, ref) => {
    const disk = { metric_id: 'linux.filesystem.used_ratio', unit: '1', dimensions: { mount: '/data' },
      value: { value: 0.96 }, quality: { status: 'good' }, freshness: 'fresh',
      recorded_at: ref.id === 6 ? now.toISOString() : sixMinutesAgo };
    const cpu = { metric_id: 'linux.cpu.user_system_percent', unit: '%', dimensions: {},
      value: { value: 10 }, quality: { status: 'good' }, freshness: 'fresh', recorded_at: now.toISOString() };
    return { metrics: ref.id === 5 ? [disk, cpu] : [disk] } as unknown as Awaited<ReturnType<typeof metricRead.resourceMetricRead>>;
  });

  const service = new ServerReportService(() => now);
  const report = await service.generateReport();
  expect(report).toMatchObject({ healthy_count: 0, warning_count: 1, critical_count: 1, unknown_count: 1 });
  expect(report.servers.find(s => s.host === 'stale.fixture.invalid')).toMatchObject({
    health_status: 'unknown', metrics_fresh: false, metrics_recorded_at: null, metrics_summary: { disk_usage_pct: null },
  });
  expect(report.servers.find(s => s.host === 'mixed.fixture.invalid')).toMatchObject({
    health_status: 'warning', metrics_fresh: true, metrics_summary: { cpu_usage_pct: 10, disk_usage_pct: null },
  });
  expect(report.servers.find(s => s.host === 'full.fixture.invalid')).toMatchObject({
    health_status: 'critical', disk_score: 20, metrics_summary: { disk_usage_pct: 96 },
  });
  for (const [format, separator] of [[service.generateHtml(report), '<tr>'], [service.generateMarkdown(report), '\n']] as const) {
    expect(format.split(separator).find(row => row.includes('mixed.fixture.invalid'))).not.toContain('96%');
    expect(format.split(separator).find(row => row.includes('full.fixture.invalid'))).toContain('96%');
  }
});

it('scores formally measured rates and keeps load separate from missing I/O (#1122)', async () => {
  const now = new Date('2026-12-05T12:00:00.000Z');
  vi.spyOn(dbConnection, 'getPool').mockReturnValue({} as NonNullable<ReturnType<typeof dbConnection.getPool>>);
  vi.spyOn(serverDatabaseService, 'getAllServers').mockResolvedValue([
    { id: 7, host: 'network.fixture.invalid', status: 'online' } as ServerRow,
  ]);
  const sample = (metric_id: string, unit: string, value: number, dimensions = {}) =>
    ({ metric_id, unit, value: { value }, dimensions, recorded_at: now.toISOString(), quality: { status: 'good' }, freshness: 'fresh' });
  const rate = (direction: string, event: string, value: number) => ({
    dimensions: { interface: 'eth0', direction, event },
    buckets: [{ unit: 'count/s', coverage: 1, freshness: 'fresh', observed_at: now.toISOString(),
      window: { from: '2026-12-05T11:59:00.000Z', to: now.toISOString() },
      value: { encoding: 'float64', value }, quality: { status: 'good' } }],
  });
  const network = {
    definition: { id: 'linux.network.events_total' },
    series: [rate('in', 'error', 0.5), rate('out', 'error', 0), rate('in', 'drop', 0), rate('out', 'drop', 0)],
  };
  vi.spyOn(metricRead, 'resourceMetricRead').mockResolvedValue({
    metrics: [sample('linux.load.one_minute', '1', 0.5), sample('linux.block.io_time_ms_total', 'ms', 500_000, { device: 'sda' })],
    semantic_metrics: { metrics: [network] },
  } as unknown as Awaited<ReturnType<typeof metricRead.resourceMetricRead>>);

  const service = new ServerReportService(() => now);
  const report = await service.generateReport();
  expect(report.servers[0]).toMatchObject({
    load_score: 100, network_score: 20, io_score: null,
    metrics_summary: { network_errors: null, network_drops: null,
      network_errors_per_second: 0.5, network_drops_per_second: 0, disk_io_time_ms: null },
  });
  for (const output of [service.generateHtml(report), service.generateMarkdown(report)]) {
    expect(output).toContain('0.5 次/秒');
    expect(output).toContain('缺少有效 I/O 样本');
  }
  network.series[1].buckets[0].window.from = '2026-12-05T11:58:00.000Z';
  expect((await service.generateReport()).servers[0]).toMatchObject({
    network_score: null, metrics_summary: { network_errors_per_second: null, network_drops_per_second: null },
  });
});


it('scores verified CPU, memory and mounts and leaves an unbound server unscored', async () => {
  vi.stubEnv('SLIDE_HERTZBEAT_MONITORING_CUTOVER', 'true');
  const now = new Date('2026-12-09T12:00:00.000Z');
  vi.spyOn(dbConnection, 'getPool').mockReturnValue({} as NonNullable<ReturnType<typeof dbConnection.getPool>>);
  vi.spyOn(serverDatabaseService, 'getAllServers').mockResolvedValue([
    { id: 71, host: 'bound.fixture.invalid', status: 'offline' } as ServerRow,
    { id: 72, host: 'unbound.fixture.invalid', status: 'online' } as ServerRow,
  ]);
  const old = vi.spyOn(metricRead, 'resourceMetricRead');
  const sample = (group: string, field: string, value: number, dimension: string | null = null) => ({
    group, field, value, label: field, unit: null, dimension, observedAt: now.toISOString(), status: 'available' as const,
  });
  vi.spyOn(monitorRead, 'readReportMonitoring').mockImplementation(async ({ id }) => ({
    source: 'hertzbeat', task: id === 71 ? 'up' : null, status: id === 71 ? 'available' : 'unbound', truncated: false,
    samples: id === 71 ? [sample('cpu', 'usage', 0), sample('cpu', 'cores', 1), sample('cpu', 'load', 2.5),
      sample('memory', 'usage', 55), sample('disk-free', 'usage', 19, '/'), sample('disk-free', 'usage', 90, '/var')] : [],
  }));

  const data = await new ServerReportService(() => now).generateReport();

  expect(old).not.toHaveBeenCalled();
  expect(data).toMatchObject({ critical_count: 1, unknown_count: 1 });
  expect(data.servers.find(row => row.host === 'bound.fixture.invalid')).toMatchObject({
    status: '监控任务正常', disk_score: 20, cpu_score: 100, load_score: 20, network_score: null,
    metrics_summary: { cpu_usage_pct: 0, disk_usage_pct: 90 },
  });
  expect(data.servers.find(row => row.host === 'unbound.fixture.invalid')).toMatchObject({ status: '未关联监控', overall_score: null });
});
