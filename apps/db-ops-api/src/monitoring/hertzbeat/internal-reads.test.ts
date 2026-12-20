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

const mysqlBinding: HertzBeatBinding = Object.freeze({
  sourceId: 'default',
  resourceKind: 'instance',
  resourceId: 42,
  resourceHost: '192.0.2.42',
  resourcePort: 3306,
  app: 'mysql',
  monitorId: 420,
  monitorRevision: '1970-01-01T00:00:00Z',
  verifiedFromMs: 1_700_000_000_000,
  historyFromMs: 1_700_000_000_000,
  monitorHost: '192.0.2.42',
  monitorPort: 3306,
  monitorInstance: '192.0.2.42:3306',
  managed: true,
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('database-snapshots and report-monitoring approvedOnly isolation', () => {
  it.each(['dynamic', 'define-error'] as const)(
    'reads sessions, topsql, capacity, and report monitoring cleanly when mode=%s',
    async (mode) => {
      let defineCalls = 0;
      const digest = 'a'.repeat(64);
      const mockFetch = vi.fn<typeof fetch>(async (input) => {
        const { pathname } = new URL(String(input));
        if (pathname === '/api/monitor/420') {
          return json({
            code: 0,
            data: { monitor: { id: 420, app: 'mysql', name: 'orders', instance: '192.0.2.42:3306', status: 1, intervals: 60 }, params: [] },
          });
        }
        if (pathname === '/api/apps/mysql/define') {
          defineCalls += 1;
          if (mode === 'define-error') return new Response('down', { status: 500 });
          // Dynamic template omits internal groups and reorders status columns.
          return json({
            code: 0,
            data: {
              app: 'mysql',
              metrics: [{ name: 'status', priority: 0, fields: [{ field: 'threads_running', type: 0, label: false }] }],
            },
          });
        }
        if (pathname === '/api/monitor/420/metrics/session_snapshot') {
          return json({
            code: 0,
            data: {
              id: 420, app: 'mysql', metrics: 'session_snapshot', time: SAMPLE_TIME,
              fields: [
                { name: 'session_id', type: 1, label: true },
                { name: 'database_name', type: 1, label: false },
                { name: 'activity_state', type: 1, label: false },
                { name: 'wait_kind', type: 1, label: false },
                { name: 'duration_seconds', type: 0, label: false, unit: 's' },
              ],
              valueRows: [{ labels: { session_id: '101' }, values: [{ origin: '101' }, { origin: 'orders' }, { origin: 'active' }, { origin: 'io' }, { origin: '2.5' }] }],
            },
          });
        }
        if (pathname === '/api/monitor/420/metrics/workload_rank') {
          return json({
            code: 0,
            data: {
              id: 420, app: 'mysql', metrics: 'workload_rank', time: SAMPLE_TIME,
              fields: [
                { name: 'statement_id', type: 1, label: true },
                { name: 'calls', type: 0, label: false },
                { name: 'avg_time_ms', type: 0, label: false, unit: 'ms' },
                { name: 'total_time_ms', type: 0, label: false, unit: 'ms' },
              ],
              valueRows: [{ labels: { statement_id: digest }, values: [{ origin: digest }, { origin: '10' }, { origin: '4' }, { origin: '40' }] }],
            },
          });
        }
        if (pathname === '/api/monitor/420/metrics/database_size') {
          return json({
            code: 0,
            data: {
              id: 420, app: 'mysql', metrics: 'database_size', time: SAMPLE_TIME,
              fields: [{ name: 'size_bytes', type: 0, label: false, unit: 'B' }],
              valueRows: [{ labels: {}, values: [{ origin: String(2 * 1024 ** 3) }] }],
            },
          });
        }
        if (pathname === '/api/monitor/420/metrics/status') {
          return json({
            code: 0,
            data: {
              id: 420, app: 'mysql', metrics: 'status', time: SAMPLE_TIME,
              fields: [
                { name: 'uptime', type: 0, label: false, unit: 's' },
                { name: 'threads_connected', type: 0, label: false },
                { name: 'threads_running', type: 0, label: false },
              ],
              valueRows: [{ labels: {}, values: [{ origin: '3600' }, { origin: '12' }, { origin: '2' }] }],
            },
          });
        }
        return new Response('nope', { status: 404 });
      });

      const client = new HertzBeatClient({ origin: 'http://127.0.0.1:1157', auth: { mode: 'token', token: 'fixture' }, request: mockFetch });
      const direct = createDirectHertzBeatReader({ client, sourceId: 'default', bindings: () => [mysqlBinding], now: () => NOW });
      const reader = createHertzBeatMetricReader(direct, () => NOW);
      openBoundMetrics.mockResolvedValue({ binding: mysqlBinding, reauthorize: async () => true, reader });

      const sessions = projectDatabaseSessions((await readDatabaseSnapshot(42, 'sessions')).rows);
      expect(sessions).toEqual([{ id: 101, database: 'orders', state: 'active', wait_kind: 'io', time_seconds: 2.5, query: null }]);

      const topsql = projectDatabaseRanking((await readDatabaseSnapshot(42, 'topsql')).rows);
      expect(topsql).toHaveLength(1);
      expect(topsql[0]).toMatchObject({ id: digest, execution_count: 10, avg_time_ms: 4, total_time_ms: 40 });

      const capacity = projectDatabaseCapacity(await readDatabaseSnapshot(42, 'capacity'));
      expect(capacity).toMatchObject({ total_size_gb: 2 });

      const healthReport = await readReportMonitoring({ type: 'instance', id: 42 }, 'health');
      expect(healthReport.status).toBe('available');
      expect(healthReport.samples.map((s) => [s.field, s.value])).toEqual([
        ['uptime', 3600],
        ['threads-connected', 12],
        ['threads-running', 2],
      ]);

      const capacityReport = await readReportMonitoring({ type: 'instance', id: 42 }, 'capacity');
      expect(capacityReport.status).toBe('available');
      expect(capacityReport.samples[0]).toMatchObject({ field: 'size-bytes', value: 2 * 1024 ** 3 });

      expect(defineCalls).toBe(0);
    },
  );

  it('reads Oracle performance report with iops performance.qps unit as available without degrading to partial', async () => {
    const oracleBinding: HertzBeatBinding = Object.freeze({
      sourceId: 'default',
      resourceKind: 'instance',
      resourceId: 55,
      resourceHost: '192.0.2.55',
      resourcePort: 1521,
      app: 'oracle',
      database: 'orcl',
      monitorId: 550,
      monitorRevision: '1970-01-01T00:00:00Z',
      verifiedFromMs: 1_700_000_000_000,
      historyFromMs: 1_700_000_000_000,
      monitorHost: '192.0.2.55',
      monitorPort: 1521,
      monitorInstance: '192.0.2.55:1521',
      managed: true,
    });

    let defineCalls = 0;
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/api/monitor/550') {
        return json({
          code: 0,
          data: { monitor: { id: 550, app: 'oracle', name: 'orcl', instance: '192.0.2.55:1521', status: 1, intervals: 60 }, params: [] },
        });
      }
      if (pathname === '/api/apps/oracle/define') {
        defineCalls += 1;
        return new Response('should not be called', { status: 500 });
      }
      if (pathname === '/api/monitor/550/metrics/active_sessions') {
        return json({
          code: 0,
          data: {
            id: 550, app: 'oracle', metrics: 'active_sessions', time: SAMPLE_TIME,
            fields: [{ name: 'count', type: 0, label: false }],
            valueRows: [{ labels: {}, values: [{ origin: '7' }] }],
          },
        });
      }
      if (pathname === '/api/monitor/550/metrics/performance') {
        return json({
          code: 0,
          data: {
            id: 550, app: 'oracle', metrics: 'performance', time: SAMPLE_TIME,
            fields: [
              { name: 'qps', type: 0, label: false, unit: 'iops' },
              { name: 'tps', type: 0, label: false, unit: 'tps' },
              { name: 'mbps', type: 0, label: false, unit: 'MB/s' },
            ],
            valueRows: [{ labels: {}, values: [{ origin: '42.5' }, { origin: '12' }, { origin: '3.2' }] }],
          },
        });
      }
      return new Response('nope', { status: 404 });
    });

    const client = new HertzBeatClient({ origin: 'http://127.0.0.1:1157', auth: { mode: 'token', token: 'fixture' }, request: mockFetch });
    const direct = createDirectHertzBeatReader({ client, sourceId: 'default', bindings: () => [oracleBinding], now: () => NOW });
    const reader = createHertzBeatMetricReader(direct, () => NOW);
    openBoundMetrics.mockResolvedValue({ binding: oracleBinding, reauthorize: async () => true, reader });

    const perfReport = await readReportMonitoring({ type: 'instance', id: 55 }, 'performance');
    expect(perfReport.status).toBe('available');
    expect(perfReport.samples).toEqual([
      expect.objectContaining({ group: 'active-sessions', field: 'count', value: 7, status: 'available' }),
      expect.objectContaining({
        group: 'performance',
        field: 'qps',
        label: '性能 · 每秒 I/O 请求数',
        unit: 'iops',
        value: 42.5,
        status: 'available',
      }),
    ]);
    expect(defineCalls).toBe(0);
  });

  it('reads Oracle session_snapshot (including SQL NULL normalization) and 13-char sql_id workload_rank', async () => {
    const oracleBinding: HertzBeatBinding = Object.freeze({
      sourceId: 'default',
      resourceKind: 'instance',
      resourceId: 56,
      resourceHost: '198.51.100.56',
      resourcePort: 1521,
      app: 'oracle',
      database: 'ora_svc',
      monitorId: 560,
      monitorRevision: '1970-01-01T00:00:00Z',
      verifiedFromMs: 1_700_000_000_000,
      historyFromMs: 1_700_000_000_000,
      monitorHost: '198.51.100.56',
      monitorPort: 1521,
      monitorInstance: '198.51.100.56:1521',
      managed: true,
    });

    let defineCalls = 0;
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/api/monitor/560') {
        return json({
          code: 0,
          data: { monitor: { id: 560, app: 'oracle', name: 'ora-fixture', instance: '198.51.100.56:1521', status: 1, intervals: 60 }, params: [] },
        });
      }
      if (pathname === '/api/apps/oracle/define') {
        defineCalls += 1;
        return new Response('should not be called', { status: 500 });
      }
      if (pathname === '/api/monitor/560/metrics/session_snapshot') {
        return json({
          code: 0,
          data: {
            id: 560, app: 'oracle', metrics: 'session_snapshot', time: SAMPLE_TIME,
            fields: [
              { name: 'session_id', type: 1, label: true },
              { name: 'database_name', type: 1, label: false },
              { name: 'activity_state', type: 1, label: false },
              { name: 'wait_kind', type: 1, label: false },
              { name: 'duration_seconds', type: 0, label: false, unit: 's' },
            ],
            valueRows: [
              // Oracle encodes '' as SQL NULL; wait_kind origin=null must normalize to ''.
              { labels: { session_id: '53' }, values: [{ origin: '53' }, { origin: 'APP_SCHEMA' }, { origin: 'active' }, { origin: null }, { origin: '4' }] },
              { labels: { session_id: 'none' }, values: [{ origin: 'none' }, { origin: null }, { origin: null }, { origin: null }, { origin: '0' }] },
            ],
          },
        });
      }
      if (pathname === '/api/monitor/560/metrics/workload_rank') {
        return json({
          code: 0,
          data: {
            id: 560, app: 'oracle', metrics: 'workload_rank', time: SAMPLE_TIME,
            fields: [
              { name: 'statement_id', type: 1, label: true },
              { name: 'calls', type: 0, label: false },
              { name: 'avg_time_ms', type: 0, label: false, unit: 'ms' },
              { name: 'total_time_ms', type: 0, label: false, unit: 'ms' },
            ],
            valueRows: [
              { labels: { statement_id: '5ms6rbzdnq16t' }, values: [{ origin: '5ms6rbzdnq16t' }, { origin: '12' }, { origin: '0.5285' }, { origin: '6.342' }] },
              { labels: { statement_id: '7ng34ruy5awxq' }, values: [{ origin: '7ng34ruy5awxq' }, { origin: '30' }, { origin: '2.5' }, { origin: '75' }] },
              { labels: { statement_id: 'none' }, values: [{ origin: 'none' }, { origin: '0' }, { origin: '0' }, { origin: '0' }] },
            ],
          },
        });
      }
      return new Response('nope', { status: 404 });
    });

    const client = new HertzBeatClient({ origin: 'http://127.0.0.1:1157', auth: { mode: 'token', token: 'fixture' }, request: mockFetch });
    const direct = createDirectHertzBeatReader({ client, sourceId: 'default', bindings: () => [oracleBinding], now: () => NOW });
    const reader = createHertzBeatMetricReader(direct, () => NOW);
    openBoundMetrics.mockResolvedValue({ binding: oracleBinding, reauthorize: async () => true, reader });

    const sessions = projectDatabaseSessions((await readDatabaseSnapshot(56, 'sessions')).rows);
    expect(sessions).toEqual([
      { id: 53, database: 'APP_SCHEMA', state: 'active', wait_kind: '', time_seconds: 4, query: null },
    ]);

    const topsql = projectDatabaseRanking((await readDatabaseSnapshot(56, 'topsql')).rows);
    expect(topsql).toEqual([
      expect.objectContaining({ id: '7ng34ruy5awxq', sql_text: '指纹 7ng34ruy5awxq', execution_count: 30, avg_time_ms: 2.5, total_time_ms: 75 }),
      expect.objectContaining({ id: '5ms6rbzdnq16t', sql_text: '指纹 5ms6rbzdnq16t', execution_count: 12, avg_time_ms: 0.5285, total_time_ms: 6.342 }),
    ]);

    // Detail-page dynamic/fallback catalog keeps session-snapshot and workload-rank hidden.
    const detailCatalog = await reader.catalog(oracleBinding, async () => true);
    expect(detailCatalog.groups.some((g) => g.id === 'session-snapshot')).toBe(false);
    expect(detailCatalog.groups.some((g) => g.id === 'workload-rank')).toBe(false);
    expect(defineCalls).toBe(1);
  });

  it('reads Dameng DM8 session_snapshot, 32-hex MD5 workload_rank, and honors unavailable sentinel', async () => {
    const dmBinding: HertzBeatBinding = Object.freeze({
      sourceId: 'default',
      resourceKind: 'instance',
      resourceId: 57,
      resourceHost: '198.51.100.57',
      resourcePort: 5236,
      app: 'dm',
      monitorId: 570,
      monitorRevision: '1970-01-01T00:00:00Z',
      verifiedFromMs: 1_700_000_000_000,
      historyFromMs: 1_700_000_000_000,
      monitorHost: '198.51.100.57',
      monitorPort: 5236,
      monitorInstance: '198.51.100.57:5236',
      managed: true,
    });

    const dmDigest = '0861c1e83c955ce176cb9159865c193d';
    let workloadUnavailable = false;
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/api/monitor/570') {
        return json({
          code: 0,
          data: { monitor: { id: 570, app: 'dm', name: 'dm-fixture', instance: '198.51.100.57:5236', status: 1, intervals: 60 }, params: [] },
        });
      }
      if (pathname === '/api/apps/dm/define') {
        return new Response('fallback', { status: 500 });
      }
      if (pathname === '/api/monitor/570/metrics/session_snapshot') {
        return json({
          code: 0,
          data: {
            id: 570, app: 'dm', metrics: 'session_snapshot', time: SAMPLE_TIME,
            fields: [
              { name: 'session_id', type: 1, label: true },
              { name: 'database_name', type: 1, label: false },
              { name: 'activity_state', type: 1, label: false },
              { name: 'wait_kind', type: 1, label: false },
              { name: 'duration_seconds', type: 0, label: false, unit: 's' },
            ],
            valueRows: [
              { labels: { session_id: '281472703024296' }, values: [{ origin: '281472703024296' }, { origin: 'APP_SCHEMA' }, { origin: 'active' }, { origin: 'trx_wait' }, { origin: '12' }] },
              { labels: { session_id: 'none' }, values: [{ origin: 'none' }, { origin: '' }, { origin: '' }, { origin: '' }, { origin: '0' }] },
            ],
          },
        });
      }
      if (pathname === '/api/monitor/570/metrics/workload_rank') {
        return json({
          code: 0,
          data: {
            id: 570, app: 'dm', metrics: 'workload_rank', time: SAMPLE_TIME,
            fields: [
              { name: 'statement_id', type: 1, label: true },
              { name: 'calls', type: 0, label: false },
              { name: 'avg_time_ms', type: 0, label: false, unit: 'ms' },
              { name: 'total_time_ms', type: 0, label: false, unit: 'ms' },
            ],
            valueRows: workloadUnavailable
              ? [{ labels: { statement_id: 'unavailable' }, values: [{ origin: 'unavailable' }, { origin: '0' }, { origin: '0' }, { origin: '0' }] }]
              : [
                { labels: { statement_id: dmDigest }, values: [{ origin: dmDigest }, { origin: '188' }, { origin: '9.606' }, { origin: '1805.929' }] },
                { labels: { statement_id: 'none' }, values: [{ origin: 'none' }, { origin: '0' }, { origin: '0' }, { origin: '0' }] },
              ],
          },
        });
      }
      return new Response('nope', { status: 404 });
    });

    const client = new HertzBeatClient({ origin: 'http://127.0.0.1:1157', auth: { mode: 'token', token: 'fixture' }, request: mockFetch });
    const direct = createDirectHertzBeatReader({ client, sourceId: 'default', bindings: () => [dmBinding], now: () => NOW });
    const reader = createHertzBeatMetricReader(direct, () => NOW);
    openBoundMetrics.mockResolvedValue({ binding: dmBinding, reauthorize: async () => true, reader });

    const sessions = projectDatabaseSessions((await readDatabaseSnapshot(57, 'sessions')).rows);
    expect(sessions).toEqual([
      { id: 281472703024296, database: 'APP_SCHEMA', state: 'active', wait_kind: 'trx_wait', time_seconds: 12, query: null },
    ]);

    const topsql = projectDatabaseRanking((await readDatabaseSnapshot(57, 'topsql')).rows);
    expect(topsql).toEqual([
      expect.objectContaining({ id: dmDigest, sql_text: `指纹 ${dmDigest}`, execution_count: 188, avg_time_ms: 9.606, total_time_ms: 1805.929 }),
    ]);

    // When ENABLE_MONITOR=0 emits 'unavailable' sentinel, snapshot read fails closed.
    workloadUnavailable = true;
    await expect(readDatabaseSnapshot(57, 'topsql')).rejects.toThrow('SOURCE_UNAVAILABLE');

    // Detail-page catalog hides session-snapshot and workload-rank.
    const detailCatalog = await reader.catalog(dmBinding, async () => true);
    expect(detailCatalog.groups.some((g) => g.id === 'session-snapshot')).toBe(false);
    expect(detailCatalog.groups.some((g) => g.id === 'workload-rank')).toBe(false);
  });

  it('rejects raw SQL text or malformed statement fingerprints in projectDatabaseRanking', () => {
    expect(() => projectDatabaseRanking([
      { 'statement-id': 'SELECT * FROM users', calls: 5, 'avg-time-ms': 1, 'total-time-ms': 5 },
    ])).toThrow('SOURCE_UNAVAILABLE');
    expect(() => projectDatabaseRanking([
      { 'statement-id': 'UPPERCASE1234', calls: 5, 'avg-time-ms': 1, 'total-time-ms': 5 },
    ])).toThrow('SOURCE_UNAVAILABLE');
    expect(() => projectDatabaseRanking([
      { 'statement-id': 'short', calls: 5, 'avg-time-ms': 1, 'total-time-ms': 5 },
    ])).toThrow('SOURCE_UNAVAILABLE');
    // Oracle SQL_ID Base32 excludes e/i/l/o, so 13-char prose like 'selectfromtbl' is rejected.
    expect(() => projectDatabaseRanking([
      { 'statement-id': 'selectfromtbl', calls: 5, 'avg-time-ms': 1, 'total-time-ms': 5 },
    ])).toThrow('SOURCE_UNAVAILABLE');
  });
});
