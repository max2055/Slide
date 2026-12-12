import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  source: vi.fn(),
  query: vi.fn(),
  createReport: vi.fn(),
  updateReportStatus: vi.fn(),
  getReportById: vi.fn(),
  getInstanceById: vi.fn(),
  getRealtimeMetrics: vi.fn(),
  getSlowQueries: vi.fn(),
  getDirectSlowQueries: vi.fn(),
  readMonitor: vi.fn(),
  readDatabaseSnapshot: vi.fn(),
}));

vi.mock('./metrics/consumers/runtime.js', () => ({
  operationalSource: mocks.source,
  internalMetricConsumerService: { query: mocks.query },
}));
vi.mock('./report-database-service', () => ({
  reportDatabaseService: {
    createReport: mocks.createReport,
    updateReportStatus: mocks.updateReportStatus,
    getReportById: mocks.getReportById,
  },
}));
vi.mock('./metrics-database-service', () => ({
  metricsDatabaseService: {
    getRealtimeMetrics: mocks.getRealtimeMetrics,
    getSlowQueries: mocks.getSlowQueries,
  },
}));
vi.mock('./database-service', () => ({ databaseService: { getSlowQueries: mocks.getDirectSlowQueries } }));
vi.mock('./monitoring/hertzbeat/database-snapshots.js', async importOriginal => ({
  ...await importOriginal<typeof import('./monitoring/hertzbeat/database-snapshots.js')>(),
  readDatabaseSnapshot: mocks.readDatabaseSnapshot,
}));
vi.mock('./monitoring/hertzbeat/report-monitoring.js', async importOriginal => ({
  ...await importOriginal<typeof import('./monitoring/hertzbeat/report-monitoring.js')>(),
  readReportMonitoring: mocks.readMonitor,
}));
vi.mock('./resources/instance-access-lifecycle.js', () => ({
  instanceAccessLifecycle: { assertAvailable: async () => {} },
}));
vi.mock('./instance-database-service', () => ({
  instanceDatabaseService: { getInstanceById: mocks.getInstanceById },
}));

const source = readFileSync(resolve(import.meta.dirname, 'report-service.ts'), 'utf8');

describe('report HertzBeat monitoring source contract', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getInstanceById.mockResolvedValue({ id: 7, name: 'db-7' });
    mocks.createReport.mockResolvedValue({ id: 91 });
    mocks.getReportById.mockResolvedValue({ id: 91, status: 'completed' });
  });

  afterEach(() => vi.unstubAllEnvs());

  it('routes metric-backed reports exclusively through HertzBeat report monitoring', () => {
    expect(source).toContain('readReportMonitoring');
    expect(source).toContain('generateSemanticMetricReport');
    expect(source).not.toContain('operationalSource');
    expect(source).not.toContain('metricConsumerService.query');
  });

  it('preserves unbound status without reading any old metric source', async () => {
    const monitoring = { source: 'hertzbeat', status: 'unbound', task: null, samples: [], truncated: false };
    mocks.readMonitor.mockResolvedValue(monitoring);
    const { reportService } = await import('./report-service.js');

    await reportService.generateReport('health', 7);

    expect(mocks.readMonitor).toHaveBeenCalledWith({ type: 'instance', id: 7 }, 'health', undefined);
    expect(mocks.source).not.toHaveBeenCalled();
    expect(mocks.query).not.toHaveBeenCalled();
    expect(mocks.getRealtimeMetrics).not.toHaveBeenCalled();
    const [, status, html, data] = mocks.updateReportStatus.mock.calls[0];
    expect(status).toBe('completed');
    expect(html).toContain('未关联监控');
    expect(data.monitoring).toBe(monitoring);
  });

  it.each([
    { rows: [{ 'statement-id': '123', calls: 42, 'avg-time-ms': 420, 'total-time-ms': 17640 }], count: 1, issue: null, notice: '指纹 123' },
    { rows: [{ 'statement-id': 'none', calls: 0, 'avg-time-ms': 0, 'total-time-ms': 0 }], count: 0, issue: null, notice: '采样时间' },
    { rows: [{ 'statement-id': '123', calls: null }], count: null, issue: 'SOURCE_UNAVAILABLE', notice: '暂未取得有效的监控样本' },
    { rows: null, count: null, issue: 'SOURCE_NOT_COLLECTED', notice: '当前监控模板未采集此项' },
  ])('stores the actual slow-query monitoring result ($count, $issue)', async ({ rows, count, issue, notice }) => {
    if (rows) mocks.readDatabaseSnapshot.mockResolvedValue({ rows, observedAt: Date.parse('2026-12-10T03:00:00Z') });
    else mocks.readDatabaseSnapshot.mockRejectedValue(new Error('SOURCE_NOT_COLLECTED'));
    const { reportService } = await import('./report-service.js');

    await reportService.generateReport('slow_query', 7);

    expect(mocks.readDatabaseSnapshot).toHaveBeenCalledWith(7, 'topsql', undefined);
    expect(mocks.getDirectSlowQueries).not.toHaveBeenCalled();
    expect(mocks.getSlowQueries).not.toHaveBeenCalled();
    const [, status, html, data] = mocks.updateReportStatus.mock.calls[0];
    expect(status).toBe('completed');
    expect(data).toMatchObject({ source_contract: 'hertzbeat_snapshot', slow_queries_count: count, read_issue: issue });
    expect(data.top_slow_queries).toHaveLength(count ?? 0);
    expect(html).toContain(notice);
  });
});
