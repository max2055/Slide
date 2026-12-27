import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestActor } from '../../../tests/helpers/index.js';
import { actorContextService } from '../../auth/actor-context.js';
import type { HertzBeatBinding } from './bindings.js';
import { boundMetricSource } from './bound-metrics.js';
import { HertzBeatClient } from './client.js';
import { createDirectHertzBeatReader, HertzBeatReadError } from './direct-reader.js';
import {
  classifyMonitoringError,
  discoverInvestigationMetrics,
  monitoringToolFailure,
  readInvestigationMetrics,
} from './investigation-monitoring.js';
import { HertzBeatAccessChanged, HertzBeatMonitorError } from './metrics.js';
import * as resourceAccess from './resource-access.js';
import { hertzBeatRuntime } from './runtime.js';

const NOW = 1_798_000_000_000;
const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const okData = (data: unknown) => jsonRes({ code: 0, data });

const actor = createTestActor({
  userId: 1,
  username: 'investigation-actor-1',
  roles: [],
  permissions: ['instance:view', 'metric:view'],
  instanceScopes: { 7: 'read-only', 6: 'read-only' },
  requestId: 'inv-hertzbeat-diag',
  resourceBoundary: { instanceIds: [7, 6], serverIds: [], networkDeviceIds: [] },
});

const oracleBinding: HertzBeatBinding = Object.freeze({
  sourceId: 'hb-test',
  resourceKind: 'instance',
  resourceId: 7,
  resourceHost: '127.0.0.1',
  resourcePort: 1521,
  app: 'oracle',
  monitorId: 713621152985600,
  monitorRevision: '1970-01-01T00:00:00Z',
  verifiedFromMs: 1,
  historyFromMs: 1,
  monitorHost: '192.0.2.11',
  monitorPort: 1521,
  monitorInstance: '192.0.2.11:1521',
  database: 'orcl',
  managed: true,
});

const dmBinding: HertzBeatBinding = Object.freeze({
  sourceId: 'hb-test',
  resourceKind: 'instance',
  resourceId: 6,
  resourceHost: '127.0.0.1',
  resourcePort: 5236,
  app: 'dm',
  monitorId: 713619619541504,
  monitorRevision: '1970-01-01T00:00:00Z',
  verifiedFromMs: 1,
  historyFromMs: 1,
  monitorHost: '192.0.2.12',
  monitorPort: 5236,
  monitorInstance: '192.0.2.12:5236',
  managed: true,
});

function stubLiveRuntime(binding: HertzBeatBinding, mockFetch: typeof fetch) {
  vi.spyOn(actorContextService, 'revalidateActor').mockResolvedValue(actor);
  vi.spyOn(resourceAccess, 'canReadHertzBeatResource').mockResolvedValue(true);
  const client = new HertzBeatClient({
    origin: 'http://127.0.0.1:1157',
    auth: { mode: 'token', token: 'fixture-token' },
    request: mockFetch,
    now: () => NOW,
  });
  const createReader = (signal?: AbortSignal) =>
    createDirectHertzBeatReader({ client, sourceId: binding.sourceId, bindings: () => [binding], signal, now: () => NOW });
  vi.spyOn(hertzBeatRuntime, 'resolve').mockResolvedValue({
    mode: 'db',
    sourceId: binding.sourceId,
    apiOrigin: 'http://127.0.0.1:1157',
    allowedMonitorHosts: [],
    client,
    reader: createReader(),
    createReader,
    bindings: async () => [binding],
  });
}

afterEach(() => vi.restoreAllMocks());

describe('investigation HertzBeat error classification and propagation', () => {
  it('classifies disabled and unusable runtime config in boundMetricSource', async () => {
    vi.spyOn(hertzBeatRuntime, 'resolve').mockResolvedValue(null);
    const inspect = vi.spyOn(hertzBeatRuntime, 'inspectConfigState');

    inspect.mockResolvedValueOnce('disabled');
    await expect(boundMetricSource()).rejects.toThrow('HERTZBEAT_NOT_ENABLED');

    inspect.mockResolvedValueOnce('absent');
    await expect(boundMetricSource()).rejects.toThrow('HERTZBEAT_NOT_ENABLED');

    inspect.mockResolvedValueOnce('unusable');
    await expect(boundMetricSource()).rejects.toThrow('HERTZBEAT_CREDENTIALS_UNUSABLE');

    inspect.mockResolvedValueOnce('error');
    await expect(boundMetricSource()).rejects.toThrow('HERTZBEAT_MONITORING_UNAVAILABLE');
  });

  it.each([
    {
      name: 'HertzBeat 401 auth failure',
      expectedCode: 'HERTZBEAT_AUTH_FAILED',
      responder: async () => new Response('unauthorized', { status: 401 }),
    },
    {
      name: 'remote monitor deleted (404 / code 3)',
      expectedCode: 'HERTZBEAT_MONITOR_NOT_FOUND',
      responder: async () => jsonRes({ code: 3, data: null }),
    },
    {
      name: 'monitor endpoint mismatch (Slide vs HertzBeat host/port drift)',
      expectedCode: 'HERTZBEAT_MONITOR_MISMATCH',
      responder: async () => okData({
        monitor: { id: oracleBinding.monitorId, app: 'oracle', instance: '192.0.2.99:1522', status: 1, intervals: 60, scheduleType: 'interval', type: 0, scrape: 'static' },
        params: [{ field: 'host', paramValue: '192.0.2.99' }, { field: 'port', paramValue: '1522' }],
      }),
    },
    {
      name: 'upstream HTTP 503 failure',
      expectedCode: 'HERTZBEAT_UPSTREAM_HTTP_5XX',
      responder: async () => new Response('service down', { status: 503 }),
    },
  ])('propagates $name through discoverInvestigationMetrics and readInvestigationMetrics', async ({ expectedCode, responder }) => {
    const mockFetch = vi.fn<typeof fetch>(responder);
    stubLiveRuntime(oracleBinding, mockFetch);

    await expect(discoverInvestigationMetrics(actor, { type: 'instance', id: 7 }))
      .rejects.toSatisfy((err: unknown) => monitoringToolFailure(err).errorCode === expectedCode);

    mockFetch.mockClear();
    const res = await readInvestigationMetrics(actor, { type: 'instance', id: 7 });
    expect(res.status).toBe('partial');
    expect(res.metrics).toHaveLength(2);
    expect(res.metrics.every((m) => m.status === 'unknown' && m.reason === expectedCode)).toBe(true);

    // Monitor-level failures should short-circuit remaining metrics on the same monitor instead of re-fetching.
    if (expectedCode !== 'HERTZBEAT_UPSTREAM_HTTP_5XX') {
      expect(mockFetch).toHaveBeenCalledTimes(1);
    }
  });

  it('keeps unsupported non-history metrics distinct while short-circuiting history key conflicts', async () => {
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const { pathname } = new URL(String(input));
      if (pathname === `/api/monitor/${dmBinding.monitorId}`) {
        return okData({
          monitor: { id: dmBinding.monitorId, app: 'dm', instance: dmBinding.monitorInstance, status: 1, intervals: 60, scheduleType: 'interval', type: 0, scrape: null },
          params: [{ field: 'host', paramValue: dmBinding.monitorHost }, { field: 'port', paramValue: String(dmBinding.monitorPort) }],
        });
      }
      if (pathname === '/api/monitors') {
        return okData({
          last: true,
          content: [
            { id: dmBinding.monitorId, app: 'dm', instance: dmBinding.monitorInstance },
            { id: dmBinding.monitorId + 1, app: 'dm', instance: dmBinding.monitorInstance },
          ],
        });
      }
      return new Response('unexpected', { status: 500 });
    });
    stubLiveRuntime(dmBinding, mockFetch);

    const res = await readInvestigationMetrics(actor, { type: 'instance', id: 6 }, {
      ids: ['dm.threads.sql', 'dm.instance.state', 'dm.threads.io'],
      range: '1h',
    });
    expect(res.metrics.map((m) => ({ id: m.id, status: m.status, reason: 'reason' in m ? m.reason : undefined }))).toEqual([
      { id: 'dm.threads.sql', status: 'unknown', reason: 'HERTZBEAT_HISTORY_KEY_CONFLICT' },
      { id: 'dm.instance.state', status: 'unsupported', reason: 'HERTZBEAT_HISTORY_UNAVAILABLE' },
      { id: 'dm.threads.io', status: 'unknown', reason: 'HERTZBEAT_HISTORY_KEY_CONFLICT' },
    ]);
  });

  it('retains HERTZBEAT_SAMPLE_UNAVAILABLE for single-metric sample projection issues without blocking healthy sibling metrics', async () => {
    const sampleTime = Date.now() - 1_000;
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const { pathname } = new URL(String(input));
      if (pathname === `/api/monitor/${oracleBinding.monitorId}`) {
        return okData({
          monitor: { id: oracleBinding.monitorId, app: 'oracle', instance: oracleBinding.monitorInstance, status: 1, intervals: 60, scheduleType: 'interval', type: 0, scrape: 'static' },
          params: [{ field: 'host', paramValue: oracleBinding.monitorHost }, { field: 'port', paramValue: String(oracleBinding.monitorPort) }],
        });
      }
      if (pathname.endsWith('/metrics/total_sessions')) {
        return okData({
          id: oracleBinding.monitorId, app: 'oracle', metrics: 'total_sessions', time: sampleTime,
          fields: [{ name: 'count', type: 0, label: false }],
          valueRows: [{ values: [{ origin: 'not-a-number' }] }],
        });
      }
      if (pathname.endsWith('/metrics/process')) {
        return okData({
          id: oracleBinding.monitorId, app: 'oracle', metrics: 'process', time: sampleTime,
          fields: [{ name: 'process_count', type: 0, label: false }],
          valueRows: [{ values: [{ origin: '26' }] }],
        });
      }
      return new Response('nope', { status: 404 });
    });
    stubLiveRuntime(oracleBinding, mockFetch);

    const res = await readInvestigationMetrics(actor, { type: 'instance', id: 7 });
    expect(res.metrics).toMatchObject([
      { id: 'oracle.sessions.total', status: 'unknown', reason: 'HERTZBEAT_SAMPLE_UNAVAILABLE' },
      { id: 'oracle.processes.total', status: 'available', rows: [{ dimension: null, value: 26 }] },
    ]);
  });

  it('rethrows HertzBeatAccessChanged during metric reads and enforces deny-by-default sanitization on untrusted inputs', async () => {
    expect(classifyMonitoringError(new HertzBeatAccessChanged())).toBe('HERTZBEAT_ACCESS_CHANGED');
    expect(classifyMonitoringError(new HertzBeatReadError('auth_failed', 'HERTZBEAT_UPSTREAM_HTTP_5XX'))).toBe('HERTZBEAT_AUTH_FAILED');
    expect(classifyMonitoringError(new HertzBeatReadError('upstream_unavailable', 'secret-token-leak'))).toBe('HERTZBEAT_UPSTREAM_UNAVAILABLE');
    expect(classifyMonitoringError(new HertzBeatMonitorError('__proto__' as never))).toBe('HERTZBEAT_UPSTREAM_UNAVAILABLE');

    for (const untrusted of [
      new Error('__proto__'),
      new Error('constructor'),
      new Error('toString'),
      new Error('HERTZBEAT_UPSTREAM_HTTP_5XX'),
      new Error('password=secret host=10.0.0.9'),
      'raw string error',
      null,
    ]) {
      const failure = monitoringToolFailure(untrusted);
      expect(failure).toEqual({ success: false, status: 'error', errorCode: 'HERTZBEAT_MONITORING_UNAVAILABLE', error: '监控证据暂不可用' });
    }

    const mockFetch = vi.fn<typeof fetch>(async () => okData({
      monitor: { id: oracleBinding.monitorId, app: 'oracle', instance: oracleBinding.monitorInstance, status: 1, intervals: 60, scheduleType: 'interval', type: 0, scrape: 'static' },
      params: [{ field: 'host', paramValue: oracleBinding.monitorHost }, { field: 'port', paramValue: String(oracleBinding.monitorPort) }],
    }));
    stubLiveRuntime(oracleBinding, mockFetch);
    vi.spyOn(resourceAccess, 'canReadHertzBeatResource')
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    await expect(readInvestigationMetrics(actor, { type: 'instance', id: 7 })).rejects.toBeInstanceOf(HertzBeatAccessChanged);
  });
});
