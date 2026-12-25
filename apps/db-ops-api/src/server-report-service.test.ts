import { afterEach, describe, expect, it, vi } from 'vitest';
import { actorContextService } from './auth/actor-context.js';
import { dbConnection } from './db-connection.js';
import * as metricRead from './monitoring/hertzbeat/resource-metric-read.js';
import * as monitorRead from './monitoring/hertzbeat/report-monitoring.js';
import { serverDatabaseService, type ServerRow } from './server-database-service.js';
import { scoreNetwork, scoreReachability, ServerReportService, type ServerReportEntry } from './server-report-service.js';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

const mkSample = (now: Date, group: string, field: string, value: number, dimension: string | null = null) =>
  ({ group, field, value, label: field, unit: null, dimension, observedAt: now.toISOString(), status: 'available' as const });

describe('ServerReportService health scoring, exports, scoping, and HertzBeat monitoring', () => {
  it('scores network/reachability and renders measured zeros & unscored rows in HTML and Markdown', () => {
    expect([scoreNetwork(null, null), scoreNetwork(0, 0), scoreNetwork(null, 0), scoreNetwork(10 / 60, 0), scoreNetwork(4 / 60, 6 / 60), scoreNetwork(11 / 60, 0)]).toEqual([null, 100, null, 60, 60, 20]);
    expect([scoreReachability('online'), scoreReachability('unreachable'), scoreReachability('unknown')]).toEqual([100, 0, null]);

    const generated_at = '2026-10-29T12:00:00.000Z';
    const measured: ServerReportEntry = { host: 'scored.fixture.invalid', label: null, status: 'online', cpu_score: 100, memory_score: 60, disk_score: 0, load_score: 0, reachability_score: 100, network_score: null, io_score: null, health_status: 'healthy', metrics_fresh: true, metrics_recorded_at: generated_at, overall_score: 91, metrics_summary: { cpu_usage_pct: 0, memory_usage_pct: 75, disk_usage_pct: null, load_1min: null, network_errors: null, network_drops: null, disk_io_time_ms: null } };
    const unscored: ServerReportEntry = { ...measured, host: 'unscored.fixture.invalid', status: 'unreachable', cpu_score: 0, memory_score: 0, reachability_score: 0, health_status: 'unknown', metrics_fresh: false, metrics_recorded_at: null, overall_score: 0, metrics_summary: { ...measured.metrics_summary, cpu_usage_pct: null, memory_usage_pct: null } };
    const report = { generated_at, server_count: 2, healthy_count: 1, warning_count: 0, critical_count: 0, unknown_count: 1, servers: [measured, unscored] };
    const svc = new ServerReportService(), html = svc.generateHtml(report), md = svc.generateMarkdown(report);
    const unscoredRow = html.split('<tr>').find(r => r.includes(unscored.host));
    expect([/<div class="num">1<\/div>\s*<div class="label">未评分<\/div>/.test(html), html.includes('100<br><small>0%</small>'), html.includes('60<br><small>75%</small>'), unscoredRow?.includes('最近连接检查失败，缺少有效采集样本'), unscoredRow?.match(/未评分/g)?.length, unscoredRow?.includes('score-critical'), unscored.overall_score]).toEqual([true, true, true, true, 7, false, 0]);
    for (const s of ['| 未评分 | 1 |', '| **91** | 0% | 75% |', '最近连接检查失败，缺少有效采集样本', '| **未评分** | — | — |']) expect(md).toContain(s);
  });

  it('enforces server scopes, scores HertzBeat CPU/memory/mounts, and refuses healthy when disk mounts are missing', async () => {
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({} as any);
    const getAll = vi.spyOn(serverDatabaseService, 'getAllServers').mockResolvedValue([{ id: 71, host: 'scope-one.fixture.invalid', status: 'online' } as ServerRow, { id: 72, host: 'scope-two.fixture.invalid', status: 'offline' } as ServerRow]);
    const getServer = vi.spyOn(serverDatabaseService, 'getServerById');
    const read = vi.spyOn(monitorRead, 'readReportMonitoring').mockResolvedValue({ source: 'hertzbeat', task: null, status: 'unbound', samples: [], truncated: false });
    const scoped = { userId: 9, username: 'scoped-reader', roles: [], permissions: ['servers:view'], instanceScopes: {}, sessionVersion: 1, requestId: 'scoped-report', resourceBoundary: { serverIds: [72], instanceIds: [], networkDeviceIds: [] } };
    vi.spyOn(actorContextService, 'revalidateActor').mockResolvedValue(scoped);
    const svc = new ServerReportService(), scopedReport = await svc.generateReport(undefined, scoped);
    expect([scopedReport.server_count, scopedReport.servers[0].host, read.mock.calls.length, read.mock.calls[0][0]]).toEqual([1, 'scope-two.fixture.invalid', 1, { type: 'server', id: 72 }]);
    await expect(svc.generateReport([71], scoped)).rejects.toMatchObject({ code: 'POLICY_FORBIDDEN', status: 403 });
    expect(getServer).not.toHaveBeenCalled();

    const now = new Date('2026-12-09T12:00:00.000Z'), old = vi.spyOn(metricRead, 'resourceMetricRead');
    getAll.mockResolvedValue([{ id: 71, host: 'bound.fixture.invalid', status: 'offline' } as ServerRow, { id: 72, host: 'unbound.fixture.invalid', status: 'online' } as ServerRow]);
    read.mockImplementation(async ({ id }) => ({
      source: 'hertzbeat', task: id === 71 ? 'up' : null, status: id === 71 ? 'available' : 'unbound', truncated: false,
      samples: id === 71 ? [mkSample(now, 'cpu', 'usage', 0), mkSample(now, 'cpu', 'cores', 1), mkSample(now, 'cpu', 'load', 2.5), mkSample(now, 'memory', 'usage', 55), mkSample(now, 'disk-free', 'usage', 19, '/'), mkSample(now, 'disk-free', 'usage', 90, '/var')] : [],
    }));
    const data = await new ServerReportService(() => now).generateReport();
    expect([old.mock.calls.length, data.critical_count, data.unknown_count]).toEqual([0, 1, 1]);
    expect(data.servers.find(r => r.host === 'bound.fixture.invalid')).toMatchObject({ status: '监控任务正常', disk_score: 20, cpu_score: 100, load_score: 20, network_score: null, metrics_summary: { cpu_usage_pct: 0, disk_usage_pct: 90 } });
    expect(data.servers.find(r => r.host === 'unbound.fixture.invalid')).toMatchObject({ status: '未关联监控', overall_score: null });

    getAll.mockResolvedValue([{ id: 1, host: 'with-disk.invalid', status: 'online' } as ServerRow, { id: 2, host: 'no-disk.invalid', status: 'online' } as ServerRow]);
    read.mockImplementation(async ({ id }) => ({ source: 'hertzbeat', task: 'up', status: 'available', truncated: false, samples: [mkSample(now, 'cpu', 'usage', 12), mkSample(now, 'memory', 'usage', 30), ...(id === 1 ? [mkSample(now, 'disk-free', 'usage', 40, '/')] : [])] }));
    const diskReport = await new ServerReportService(() => now).generateReport();
    expect(diskReport.servers.find(s => s.host === 'with-disk.invalid')).toMatchObject({ metrics_summary: { disk_usage_pct: 40 }, health_status: 'healthy' });
    expect(diskReport.servers.find(s => s.host === 'no-disk.invalid')).toMatchObject({ metrics_summary: { disk_usage_pct: null }, overall_score: null, health_status: 'unknown' });
  });
});
