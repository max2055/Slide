import { describe, expect, it, vi } from 'vitest';
import type { HertzBeatBinding } from './bindings.js';
import { HertzBeatClient } from './client.js';
import { createDirectHertzBeatReader } from './direct-reader.js';
import { createHertzBeatMetricReader } from './metrics.js';

const { openBoundMetrics } = vi.hoisted(() => ({ openBoundMetrics: vi.fn() }));
vi.mock('./bound-metrics.js', () => ({ openBoundMetrics }));

import { projectDatabaseCapacity, projectDatabaseRanking, projectDatabaseSessions, readDatabaseSnapshot } from './database-snapshots.js';
import { readReportMonitoring } from './report-monitoring.js';

const NOW = 1_700_000_020_000;
const SAMPLE_TIME = 1_700_000_010_000;
const okData = (data: unknown) => new Response(JSON.stringify({ code: 0, data }), { status: 200, headers: { 'content-type': 'application/json' } });

const mkBinding = (resourceId: number, monitorId: number, app: HertzBeatBinding['app'], host: string, port: number, database?: string): HertzBeatBinding => Object.freeze({
  sourceId: 'default', resourceKind: 'instance', resourceId, resourceHost: host, resourcePort: port, app, ...(database ? { database } : {}),
  monitorId, monitorRevision: '1970-01-01T00:00:00Z', verifiedFromMs: 1_700_000_000_000, historyFromMs: 1_700_000_000_000,
  monitorHost: host, monitorPort: port, monitorInstance: `${host}:${port}`, managed: true,
});
const SESSION_FIELDS = [
  { name: 'session_id', type: 1, label: true }, { name: 'database_name', type: 1, label: false },
  { name: 'activity_state', type: 1, label: false }, { name: 'wait_kind', type: 1, label: false }, { name: 'duration_seconds', type: 0, label: false, unit: 's' },
];
const WORKLOAD_FIELDS = [
  { name: 'statement_id', type: 1, label: true }, { name: 'calls', type: 0, label: false },
  { name: 'avg_time_ms', type: 0, label: false, unit: 'ms' }, { name: 'total_time_ms', type: 0, label: false, unit: 'ms' },
];
const mkRow = (labels: Record<string, string>, vals: Array<string | null>) => ({ labels, values: vals.map((origin) => ({ origin })) });
const mkMetricRes = (id: number, app: string, metrics: string, fields: unknown[], valueRows: unknown[]) =>
  okData({ id, app, metrics, time: SAMPLE_TIME, fields, valueRows });
const setupReader = (binding: HertzBeatBinding, mockFetch: typeof fetch) => {
  const client = new HertzBeatClient({ origin: 'http://127.0.0.1:1157', auth: { mode: 'token', token: 'fixture' }, request: mockFetch });
  const reader = createHertzBeatMetricReader(createDirectHertzBeatReader({ client, sourceId: 'default', bindings: () => [binding], now: () => NOW }), () => NOW);
  openBoundMetrics.mockResolvedValue({ binding, reauthorize: async () => true, reader });
  return reader;
};

describe('database-snapshots and report-monitoring approvedOnly isolation', () => {
  const mysqlBinding = mkBinding(42, 420, 'mysql', '192.0.2.42', 3306);

  it.each(['dynamic', 'define-error'] as const)('reads sessions, topsql, capacity, and report monitoring cleanly when mode=%s', async (mode) => {
    let defineCalls = 0;
    const digest = 'a'.repeat(64);
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/api/monitor/420') return okData({ monitor: { id: 420, app: 'mysql', name: 'orders', instance: '192.0.2.42:3306', status: 1, intervals: 60 }, params: [] });
      if (pathname === '/api/apps/mysql/define') {
        defineCalls += 1;
        return mode === 'define-error' ? new Response('down', { status: 500 }) : okData({ app: 'mysql', metrics: [{ name: 'status', priority: 0, fields: [{ field: 'threads_running', type: 0, label: false }] }] });
      }
      if (pathname === '/api/monitor/420/metrics/session_snapshot') return mkMetricRes(420, 'mysql', 'session_snapshot', SESSION_FIELDS, [mkRow({ session_id: '101' }, ['101', 'orders', 'active', 'io', '2.5'])]);
      if (pathname === '/api/monitor/420/metrics/workload_rank') return mkMetricRes(420, 'mysql', 'workload_rank', WORKLOAD_FIELDS, [mkRow({ statement_id: digest }, [digest, '10', '4', '40'])]);
      if (pathname === '/api/monitor/420/metrics/database_size') return mkMetricRes(420, 'mysql', 'database_size', [{ name: 'size_bytes', type: 0, label: false, unit: 'B' }], [mkRow({}, [String(2 * 1024 ** 3)])]);
      if (pathname === '/api/monitor/420/metrics/status') return mkMetricRes(420, 'mysql', 'status', [{ name: 'uptime', type: 0, label: false, unit: 's' }, { name: 'threads_connected', type: 0, label: false }, { name: 'threads_running', type: 0, label: false }], [mkRow({}, ['3600', '12', '2'])]);
      return new Response('nope', { status: 404 });
    });
    setupReader(mysqlBinding, mockFetch);

    expect(projectDatabaseSessions((await readDatabaseSnapshot(42, 'sessions')).rows)).toEqual([{ id: 101, database: 'orders', state: 'active', wait_kind: 'io', time_seconds: 2.5, query: null }]);
    const topsql = projectDatabaseRanking((await readDatabaseSnapshot(42, 'topsql')).rows);
    expect(topsql).toHaveLength(1);
    expect(topsql[0]).toMatchObject({ id: digest, execution_count: 10, avg_time_ms: 4, total_time_ms: 40 });
    expect(projectDatabaseCapacity(await readDatabaseSnapshot(42, 'capacity'))).toMatchObject({ total_size_gb: 2 });

    const healthReport = await readReportMonitoring({ type: 'instance', id: 42 }, 'health');
    expect(healthReport.status).toBe('available');
    expect(healthReport.samples.map((s) => [s.field, s.value])).toEqual([['uptime', 3600], ['threads-connected', 12], ['threads-running', 2]]);

    const capacityReport = await readReportMonitoring({ type: 'instance', id: 42 }, 'capacity');
    expect(capacityReport.status).toBe('available');
    expect(capacityReport.samples[0]).toMatchObject({ field: 'size-bytes', value: 2 * 1024 ** 3 });
    expect(defineCalls).toBe(0);
  });

  it('reads Oracle performance report with iops performance.qps unit as available without degrading to partial', async () => {
    const oracleBinding = mkBinding(55, 550, 'oracle', '192.0.2.55', 1521, 'orcl');
    let defineCalls = 0;
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/api/monitor/550') return okData({ monitor: { id: 550, app: 'oracle', name: 'orcl', instance: '192.0.2.55:1521', status: 1, intervals: 60 }, params: [] });
      if (pathname === '/api/apps/oracle/define') { defineCalls += 1; return new Response('should not be called', { status: 500 }); }
      if (pathname === '/api/monitor/550/metrics/active_sessions') return mkMetricRes(550, 'oracle', 'active_sessions', [{ name: 'count', type: 0, label: false }], [mkRow({}, ['7'])]);
      if (pathname === '/api/monitor/550/metrics/performance') return mkMetricRes(550, 'oracle', 'performance', [{ name: 'qps', type: 0, label: false, unit: 'iops' }, { name: 'tps', type: 0, label: false, unit: 'tps' }, { name: 'mbps', type: 0, label: false, unit: 'MB/s' }], [mkRow({}, ['42.5', '12', '3.2'])]);
      return new Response('nope', { status: 404 });
    });
    setupReader(oracleBinding, mockFetch);

    const perfReport = await readReportMonitoring({ type: 'instance', id: 55 }, 'performance');
    expect(perfReport.status).toBe('available');
    expect(perfReport.samples).toEqual([
      expect.objectContaining({ group: 'active-sessions', field: 'count', value: 7, status: 'available' }),
      expect.objectContaining({ group: 'performance', field: 'qps', label: '性能 · 每秒 I/O 请求数', unit: 'iops', value: 42.5, status: 'available' }),
    ]);
    expect(defineCalls).toBe(0);
  });

  it('reads Oracle session_snapshot (including SQL NULL normalization) and 13-char sql_id workload_rank', async () => {
    const oracleBinding = mkBinding(56, 560, 'oracle', '198.51.100.56', 1521, 'ora_svc');
    let defineCalls = 0;
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/api/monitor/560') return okData({ monitor: { id: 560, app: 'oracle', name: 'ora-fixture', instance: '198.51.100.56:1521', status: 1, intervals: 60 }, params: [] });
      if (pathname === '/api/apps/oracle/define') { defineCalls += 1; return new Response('should not be called', { status: 500 }); }
      if (pathname === '/api/monitor/560/metrics/session_snapshot') return mkMetricRes(560, 'oracle', 'session_snapshot', SESSION_FIELDS, [mkRow({ session_id: '53' }, ['53', 'APP_SCHEMA', 'active', null, '4']), mkRow({ session_id: 'none' }, ['none', null, null, null, '0'])]);
      if (pathname === '/api/monitor/560/metrics/workload_rank') return mkMetricRes(560, 'oracle', 'workload_rank', WORKLOAD_FIELDS, [mkRow({ statement_id: '5ms6rbzdnq16t' }, ['5ms6rbzdnq16t', '12', '0.5285', '6.342']), mkRow({ statement_id: '7ng34ruy5awxq' }, ['7ng34ruy5awxq', '30', '2.5', '75']), mkRow({ statement_id: 'none' }, ['none', '0', '0', '0'])]);
      return new Response('nope', { status: 404 });
    });
    const reader = setupReader(oracleBinding, mockFetch);

    expect(projectDatabaseSessions((await readDatabaseSnapshot(56, 'sessions')).rows)).toEqual([{ id: 53, database: 'APP_SCHEMA', state: 'active', wait_kind: '', time_seconds: 4, query: null }]);
    expect(projectDatabaseRanking((await readDatabaseSnapshot(56, 'topsql')).rows)).toEqual([
      expect.objectContaining({ id: '7ng34ruy5awxq', sql_text: '指纹 7ng34ruy5awxq', execution_count: 30, avg_time_ms: 2.5, total_time_ms: 75 }),
      expect.objectContaining({ id: '5ms6rbzdnq16t', sql_text: '指纹 5ms6rbzdnq16t', execution_count: 12, avg_time_ms: 0.5285, total_time_ms: 6.342 }),
    ]);

    const detailCatalog = await reader.catalog(oracleBinding, async () => true);
    expect(detailCatalog.groups.some((g) => g.id === 'session-snapshot')).toBe(false);
    expect(detailCatalog.groups.some((g) => g.id === 'workload-rank')).toBe(false);
    expect(defineCalls).toBe(1);
  });

  it('reads Dameng DM8 session_snapshot, 32-hex MD5 workload_rank, and honors unavailable sentinel', async () => {
    const dmBinding = mkBinding(57, 570, 'dm', '198.51.100.57', 5236);
    const dmDigest = '0861c1e83c955ce176cb9159865c193d';
    let workloadUnavailable = false;
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/api/monitor/570') return okData({ monitor: { id: 570, app: 'dm', name: 'dm-fixture', instance: '198.51.100.57:5236', status: 1, intervals: 60 }, params: [] });
      if (pathname === '/api/apps/dm/define') return new Response('fallback', { status: 500 });
      if (pathname === '/api/monitor/570/metrics/session_snapshot') return mkMetricRes(570, 'dm', 'session_snapshot', SESSION_FIELDS, [mkRow({ session_id: '281472703024296' }, ['281472703024296', 'APP_SCHEMA', 'active', 'trx_wait', '12']), mkRow({ session_id: 'none' }, ['none', '', '', '', '0'])]);
      if (pathname === '/api/monitor/570/metrics/workload_rank') {
        return mkMetricRes(570, 'dm', 'workload_rank', WORKLOAD_FIELDS, workloadUnavailable
          ? [mkRow({ statement_id: 'unavailable' }, ['unavailable', '0', '0', '0'])]
          : [mkRow({ statement_id: dmDigest }, [dmDigest, '188', '9.606', '1805.929']), mkRow({ statement_id: 'none' }, ['none', '0', '0', '0'])]);
      }
      return new Response('nope', { status: 404 });
    });
    const reader = setupReader(dmBinding, mockFetch);

    expect(projectDatabaseSessions((await readDatabaseSnapshot(57, 'sessions')).rows)).toEqual([{ id: 281472703024296, database: 'APP_SCHEMA', state: 'active', wait_kind: 'trx_wait', time_seconds: 12, query: null }]);
    expect(projectDatabaseRanking((await readDatabaseSnapshot(57, 'topsql')).rows)).toEqual([
      expect.objectContaining({ id: dmDigest, sql_text: `指纹 ${dmDigest}`, execution_count: 188, avg_time_ms: 9.606, total_time_ms: 1805.929 }),
    ]);

    workloadUnavailable = true;
    await expect(readDatabaseSnapshot(57, 'topsql')).rejects.toThrow('SOURCE_UNAVAILABLE');

    const detailCatalog = await reader.catalog(dmBinding, async () => true);
    expect(detailCatalog.groups.some((g) => g.id === 'session-snapshot')).toBe(false);
    expect(detailCatalog.groups.some((g) => g.id === 'workload-rank')).toBe(false);
  });

  it('rejects raw SQL text or malformed statement fingerprints in projectDatabaseRanking', () => {
    for (const id of ['SELECT * FROM users', 'UPPERCASE1234', 'short', 'selectfromtbl']) {
      expect(() => projectDatabaseRanking([{ 'statement-id': id, calls: 5, 'avg-time-ms': 1, 'total-time-ms': 5 }])).toThrow('SOURCE_UNAVAILABLE');
    }
  });
});
