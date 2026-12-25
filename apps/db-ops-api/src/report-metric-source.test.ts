import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  source: vi.fn(), query: vi.fn(), createReport: vi.fn(), updateReportStatus: vi.fn(), getReportById: vi.fn(),
  getInstanceById: vi.fn(), getRealtimeMetrics: vi.fn(), getSlowQueries: vi.fn(), getDirectSlowQueries: vi.fn(),
  readMonitor: vi.fn(), readDatabaseSnapshot: vi.fn(),
}));

vi.mock('./metrics/consumers/runtime.js', () => ({ operationalSource: m.source, internalMetricConsumerService: { query: m.query } }));
vi.mock('./report-database-service', () => ({ reportDatabaseService: { createReport: m.createReport, updateReportStatus: m.updateReportStatus, getReportById: m.getReportById } }));
vi.mock('./metrics-database-service', () => ({ metricsDatabaseService: { getRealtimeMetrics: m.getRealtimeMetrics, getSlowQueries: m.getSlowQueries } }));
vi.mock('./database-service', () => ({ databaseService: { getSlowQueries: m.getDirectSlowQueries } }));
vi.mock('./monitoring/hertzbeat/database-snapshots.js', async orig => ({ ...await orig<typeof import('./monitoring/hertzbeat/database-snapshots.js')>(), readDatabaseSnapshot: m.readDatabaseSnapshot }));
vi.mock('./monitoring/hertzbeat/report-monitoring.js', async orig => ({ ...await orig<typeof import('./monitoring/hertzbeat/report-monitoring.js')>(), readReportMonitoring: m.readMonitor }));
vi.mock('./resources/instance-access-lifecycle.js', () => ({ instanceAccessLifecycle: { assertAvailable: async () => {} } }));
vi.mock('./instance-database-service', () => ({ instanceDatabaseService: { getInstanceById: m.getInstanceById } }));

const source = readFileSync(resolve(import.meta.dirname, 'report-service.ts'), 'utf8');

describe('report HertzBeat monitoring source contract', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.getInstanceById.mockResolvedValue({ id: 7, name: 'db-7' });
    m.createReport.mockResolvedValue({ id: 91 });
    m.getReportById.mockResolvedValue({ id: 91, status: 'completed' });
  });
  afterEach(() => vi.unstubAllEnvs());

  it('routes metric-backed reports exclusively through HertzBeat and preserves unbound status', async () => {
    expect(source).toContain('readReportMonitoring');
    expect(source).toContain('generateSemanticMetricReport');
    expect(source).not.toContain('operationalSource');
    expect(source).not.toContain('metricConsumerService.query');

    const monitoring = { source: 'hertzbeat', status: 'unbound', task: null, samples: [], truncated: false };
    m.readMonitor.mockResolvedValue(monitoring);
    const { reportService } = await import('./report-service.js');
    await reportService.generateReport('health', 7);
    expect(m.readMonitor).toHaveBeenCalledWith({ type: 'instance', id: 7 }, 'health', undefined);
    expect(m.source).not.toHaveBeenCalled(); expect(m.query).not.toHaveBeenCalled(); expect(m.getRealtimeMetrics).not.toHaveBeenCalled();
    const [, status, html, data] = m.updateReportStatus.mock.calls[0];
    expect(status).toBe('completed'); expect(html).toContain('未关联监控'); expect(data.monitoring).toBe(monitoring);
  });

  it.each([
    { rows: [{ 'statement-id': '123', calls: 42, 'avg-time-ms': 420, 'total-time-ms': 17640 }], count: 1, issue: null, notice: '指纹 123' },
    { rows: [{ 'statement-id': 'none', calls: 0, 'avg-time-ms': 0, 'total-time-ms': 0 }], count: 0, issue: null, notice: '采样时间' },
    { rows: [{ 'statement-id': '123', calls: null }], count: null, issue: 'SOURCE_UNAVAILABLE', notice: '暂未取得有效的监控样本' },
    { rows: null, count: null, issue: 'SOURCE_NOT_COLLECTED', notice: '当前监控模板未采集此项' },
  ])('stores the actual slow-query monitoring result ($count, $issue)', async ({ rows, count, issue, notice }) => {
    if (rows) m.readDatabaseSnapshot.mockResolvedValue({ rows, observedAt: Date.parse('2026-12-10T03:00:00Z') });
    else m.readDatabaseSnapshot.mockRejectedValue(new Error('SOURCE_NOT_COLLECTED'));
    const { reportService } = await import('./report-service.js');
    await reportService.generateReport('slow_query', 7);
    expect(m.readDatabaseSnapshot).toHaveBeenCalledWith(7, 'topsql', undefined);
    expect(m.getDirectSlowQueries).not.toHaveBeenCalled(); expect(m.getSlowQueries).not.toHaveBeenCalled();
    const [, status, html, data] = m.updateReportStatus.mock.calls[0];
    expect(status).toBe('completed');
    expect(data).toMatchObject({ source_contract: 'hertzbeat_snapshot', slow_queries_count: count, read_issue: issue });
    expect(data.top_slow_queries).toHaveLength(count ?? 0); expect(html).toContain(notice);
  });
});
