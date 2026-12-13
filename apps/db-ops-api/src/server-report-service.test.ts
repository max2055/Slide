import { afterEach, describe, expect, it, vi } from 'vitest';
import { actorContextService } from './auth/actor-context.js';
import { dbConnection } from './db-connection.js';
import * as metricRead from './monitoring/hertzbeat/resource-metric-read.js';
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
  const read = vi.spyOn(monitorRead, 'readReportMonitoring').mockResolvedValue({
    source: 'hertzbeat', task: null, status: 'unbound', samples: [], truncated: false,
  });
  const scoped = {
    userId: 9, username: 'scoped-reader', roles: [], permissions: ['servers:view'], instanceScopes: {}, sessionVersion: 1,
    requestId: 'scoped-report', resourceBoundary: { serverIds: [72], instanceIds: [], networkDeviceIds: [] },
  };
  vi.spyOn(actorContextService, 'revalidateActor').mockResolvedValue(scoped);
  const service = new ServerReportService();
  const report = await service.generateReport(undefined, scoped);
  expect(report.server_count).toBe(1);
  expect(report.servers[0].host).toBe('scope-two.fixture.invalid');
  expect(read).toHaveBeenCalledTimes(1);
  expect(read.mock.calls[0][0]).toEqual({ type: 'server', id: 72 });
  await expect(service.generateReport([71], scoped)).rejects.toMatchObject({ code: 'POLICY_FORBIDDEN', status: 403 });
  expect(getServer).not.toHaveBeenCalled();
});

it('scores verified CPU, memory and mounts and leaves an unbound server unscored', async () => {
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

it('refuses to report healthy when HertzBeat disk mount samples are missing', async () => {
  const now = new Date('2026-12-09T12:00:00.000Z');
  vi.spyOn(dbConnection, 'getPool').mockReturnValue({} as NonNullable<ReturnType<typeof dbConnection.getPool>>);
  vi.spyOn(serverDatabaseService, 'getAllServers').mockResolvedValue([
    { id: 1, host: 'with-disk.invalid', status: 'online' } as ServerRow,
    { id: 2, host: 'no-disk.invalid', status: 'online' } as ServerRow,
  ]);
  const sample = (group: string, field: string, value: number, dimension: string | null = null) => ({
    group, field, value, label: field, unit: null, dimension, observedAt: now.toISOString(), status: 'available' as const,
  });
  vi.spyOn(monitorRead, 'readReportMonitoring').mockImplementation(async ({ id }) => ({
    source: 'hertzbeat', task: 'up', status: 'available', truncated: false,
    samples: [
      sample('cpu', 'usage', 12), sample('memory', 'usage', 30),
      ...(id === 1 ? [sample('disk-free', 'usage', 40, '/')] : []),
    ],
  }));

  const report = await new ServerReportService(() => now).generateReport();
  const withDisk = report.servers.find((s) => s.host === 'with-disk.invalid')!;
  const noDisk = report.servers.find((s) => s.host === 'no-disk.invalid')!;
  expect(withDisk.metrics_summary.disk_usage_pct).toBe(40);
  expect(withDisk.health_status).toBe('healthy');
  expect(noDisk.metrics_summary.disk_usage_pct).toBeNull();
  expect(noDisk.overall_score).toBeNull();
  expect(noDisk.health_status).toBe('unknown');
});
