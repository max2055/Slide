import { randomBytes } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActorContextService, signAccessToken } from '../../auth/actor-context.js';
import { createVerifyToken } from '../../auth-middleware.js';
import { readHertzBeatPilotConfig } from './client.js';
import { registerHertzBeatPilotRoutes } from './routes.js';

const instanceId = 7;
const monitorId = 404040404040040;
const path = `/api/resources/instance/${instanceId}/hertzbeat`;
const baseUrl = 'http://hertzbeat.test:1157';
const viewerOrigin = 'https://viewer.test';
const password = randomBytes(24).toString('hex');
const jwtSecret = randomBytes(32).toString('hex');
const sampleTime = 1780000000000;
const monitorInstance = 'postgres.test:5432';
const resourceEndpoint = '127.0.0.1:5432';
const env = {
  SLIDE_HERTZBEAT_PILOT_INSTANCE_ID: String(instanceId),
  SLIDE_HERTZBEAT_PILOT_RESOURCE_ENDPOINT: resourceEndpoint,
  SLIDE_HERTZBEAT_PILOT_MONITOR_ID: String(monitorId),
  SLIDE_HERTZBEAT_PILOT_MONITOR_INSTANCE: monitorInstance,
  SLIDE_HERTZBEAT_PILOT_BASE_URL: baseUrl,
  SLIDE_HERTZBEAT_PILOT_VIEWER_ORIGIN: viewerOrigin,
  SLIDE_HERTZBEAT_PILOT_ADMIN_PASSWORD: password,
};
const latest = { operation: 'latest', group: 'connection_db' };
const history = { operation: 'history', group: 'connection_db', field: 'active', range: '6h' };
const latestPayload = {
  id: monitorId, app: 'postgresql', metrics: 'connection_db', time: sampleTime,
  fields: [
    { name: 'active', type: 0, label: false, unit: password },
    { name: 'private_column', type: 1, label: false },
    { name: 'db_name', type: 1, label: true },
  ],
  valueRows: [{
    labels: { db_name: 'postgres', secret: password },
    values: [{ origin: '3.0' }, { origin: password }, { origin: 'postgres' }],
  }],
};

function envelope(data: unknown): Response {
  return Response.json({ code: 0, data });
}

const monitorParams = [
  { field: 'host', paramValue: 'postgres.test' },
  { field: 'port', paramValue: '5432' },
  { field: 'enableSshTunnel', paramValue: 'false' },
  { field: 'password', paramValue: password },
];

function monitor(overrides: Record<string, unknown> = {}, params = monitorParams): Response {
  return envelope({
    monitor: {
      id: monitorId, app: 'postgresql', instance: monitorInstance, scrape: 'static',
      status: 1, type: 0, intervals: 60, scheduleType: 'interval', ...overrides,
    },
    params,
  });
}

function monitorList(extras: unknown[] = []): Response {
  return envelope([{ id: monitorId, app: 'postgresql', instance: monitorInstance }, ...extras]);
}

function historyData(values: object = {}): Response {
  return envelope({ instance: monitorInstance, app: null, metrics: 'connection_db', field: { name: 'active', type: 0 }, values });
}

const apps: FastifyInstance[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map(app => app.close())); });

function fixture(enabled = true) {
  const app = Fastify();
  apps.push(app);
  const grant = { view: true, scoped: true, sessionVersion: 1, available: true, endpoint: resourceEndpoint };
  const actors = new ActorContextService(() => ({ execute: async () => [[{
    id: 42, username: 'fixture', status: 'active', session_version: grant.sessionVersion,
    role_name: 'operator', permission_code: grant.view ? 'instance:view' : null,
    instance_id: grant.scoped ? instanceId : null, access_level: grant.scoped ? 'read-only' : null,
  }]] }));
  const request = vi.fn<typeof fetch>().mockImplementation(async (url) => {
    if (String(url) === `${baseUrl}/api/monitor/${monitorId}`) return monitor();
    if (String(url) === `${baseUrl}/api/monitors/postgresql`) return monitorList();
    if (String(url).includes('/metric/postgresql.connection_db.active')) return historyData();
    return envelope(latestPayload);
  });
  const available = vi.fn(async (id: number, endpoint: string) => id === instanceId && grant.available && grant.endpoint === endpoint);
  registerHertzBeatPilotRoutes(app, createVerifyToken(jwtSecret, actors), {
    config: enabled ? readHertzBeatPilotConfig(env) : undefined, request, available,
  });
  const token = signAccessToken({
    userId: 42, username: 'fixture', roles: [], permissions: [],
    instanceScopes: {}, sessionVersion: 1, requestId: 'fixture-request',
  }, jwtSecret);
  const headers = { authorization: `Bearer ${token}` };
  return { app, headers, request, available, grant, query: (payload: object = latest, url = `${path}/query`) =>
    app.inject({ method: 'POST', url, headers, payload }) };
}

describe('HertzBeat PostgreSQL pilot routes', () => {
  it('exposes only the canonical viewer origin after authorization', async () => {
    const { app, headers, request, available } = fixture();
    const response = await app.inject({ url: path, headers });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ viewerOrigin });
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(available).toHaveBeenCalledWith(instanceId, resourceEndpoint);
    expect(request).not.toHaveBeenCalled();
  });

  it('denies discovery and reads if the bound Slide instance keeps its ID but changes endpoint', async () => {
    const { app, headers, grant, request, query } = fixture();
    grant.endpoint = '127.0.0.1:5433';
    expect((await app.inject({ url: path, headers })).statusCode).toBe(404);
    expect((await query()).statusCode).toBe(404);
    expect(request).not.toHaveBeenCalled();
  });

  it('uses only authorized GETs and projects the approved latest values', async () => {
    const { request, query } = fixture();
    const response = await query();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ code: 0, data: {
      time: sampleTime,
      staleAfterMs: 180000,
      fields: [{ name: 'db_name', type: 1, label: true }, { name: 'active', type: 0, label: false }],
      valueRows: [{ labels: { db_name: 'postgres' }, values: [{ origin: 'postgres' }, { origin: '3' }] }],
    } });
    expect(request.mock.calls.map(([url]) => String(url))).toEqual([
      `${baseUrl}/api/monitor/${monitorId}`, `${baseUrl}/api/monitor/${monitorId}/metrics/connection_db`,
      `${baseUrl}/api/monitor/${monitorId}`,
    ]);
    for (const [, options] of request.mock.calls) {
      expect(options).toMatchObject({ method: 'GET', redirect: 'error', headers: {
        accept: 'application/json', authorization: `Basic ${Buffer.from(`admin:${password}`).toString('base64')}`,
      } });
    }
  });

  it.each([
    { metadata: { status: 0 }, freshness: 0 },
    { metadata: { status: 2 }, freshness: 0 },
    { metadata: { scheduleType: 'cron' }, freshness: null },
    { metadata: { intervals: null }, freshness: null },
  ])('represents stale or unknown latest sample freshness from monitor metadata (%j)', async ({ metadata, freshness }) => {
    const { request, query } = fixture();
    request.mockResolvedValueOnce(monitor(metadata));
    request.mockResolvedValueOnce(envelope(latestPayload)).mockResolvedValueOnce(monitor(metadata));
    expect((await query()).json().data).toMatchObject({ time: sampleTime, staleAfterMs: freshness });
  });

  it('pins the history request to the configured target, verifies exclusive ownership and strips unapproved series tags', async () => {
    const { request, query } = fixture();
    const unrelated = { id: monitorId + 1, app: 'postgresql', instance: 'unrelated.test:5432' };
    request.mockResolvedValueOnce(monitor()).mockResolvedValueOnce(monitorList([unrelated])).mockResolvedValueOnce(historyData({
      [JSON.stringify({ secret: password, db_name: 'postgres' })]: [
        { time: sampleTime, origin: '4', mean: password },
        { time: sampleTime + 60000, origin: null, min: password },
      ],
    }));
    const response = await query(history);
    expect(response.statusCode).toBe(200);
    expect(request.mock.calls.map(([url]) => String(url))).toEqual([
      `${baseUrl}/api/monitor/${monitorId}`,
      `${baseUrl}/api/monitors/postgresql`,
      `${baseUrl}/api/monitor/postgres.test%3A5432/metric/postgresql.connection_db.active?history=6h&interval=false`,
      `${baseUrl}/api/monitor/${monitorId}`,
      `${baseUrl}/api/monitors/postgresql`,
    ]);
    expect(response.json()).toEqual({ code: 0, data: { values: {
      '{"db_name":"postgres"}': [{ time: sampleTime, origin: '4' }, { time: sampleTime + 60000, origin: null }],
    } } });
  });

  it('represents missing initial samples and empty history without inventing a zero', async () => {
    const { request, query } = fixture();
    request.mockResolvedValueOnce(monitor()).mockResolvedValueOnce(Response.json({ code: 0, msg: 'query metrics data is empty' }));
    expect((await query()).json()).toMatchObject({ code: 0, data: { time: null, valueRows: [] } });
    expect((await query(history)).json()).toEqual({ code: 0, data: { values: {} } });
  });

  it('keeps all history points when approved labels are missing or ambiguous, without reflecting other tags', async () => {
    const { request, query } = fixture();
    request.mockResolvedValueOnce(monitor()).mockResolvedValueOnce(monitorList()).mockResolvedValueOnce(historyData({
      [JSON.stringify({ secret: password, db_name: 'postgres' })]: [{ time: sampleTime, origin: '1' }],
      [JSON.stringify({ secret: 'other', db_name: 'postgres' })]: [{ time: sampleTime, origin: '2' }],
      '{"db_name":"application"}': [{ time: sampleTime, origin: '3' }],
      '': [{ time: sampleTime, origin: '4' }],
      [password]: [{ time: sampleTime, origin: '5' }],
    }));
    expect((await query(history)).json()).toEqual({ code: 0, data: { values: {
      '{"db_name":"postgres","series":1}': [{ time: sampleTime, origin: '1' }],
      '{"db_name":"postgres","series":2}': [{ time: sampleTime, origin: '2' }],
      '{"db_name":"application"}': [{ time: sampleTime, origin: '3' }],
      '{"series":4}': [{ time: sampleTime, origin: '4' }],
      '{"series":5}': [{ time: sampleTime, origin: '5' }],
    } } });
  });

  it('keeps latest data while excluding missing or inconsistent label metadata from row matching', async () => {
    const { request, query } = fixture();
    const row = latestPayload.valueRows[0];
    request.mockResolvedValueOnce(monitor()).mockResolvedValueOnce(envelope({ ...latestPayload, valueRows: [
      { ...row, labels: { secret: password } },
      { ...row, labels: { db_name: password } },
      { ...row, labels: undefined, values: [{ origin: '3.0' }, {}, {}] },
    ] }));
    expect((await query()).json().data.valueRows).toEqual([
      { labels: {}, values: [{ origin: 'postgres' }, { origin: '3' }] },
      { labels: {}, values: [{ origin: 'postgres' }, { origin: '3' }] },
      { labels: {}, values: [{ origin: null }, { origin: '3' }] },
    ]);
  });

  it('denies unauthenticated, unbound, missing, disabled and unscoped requests before reading HertzBeat', async () => {
    const { app, headers, request, available, grant, query } = fixture();
    const disabled = fixture(false);
    expect((await app.inject({ url: path })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/resources/instance/8/hertzbeat', headers })).statusCode).toBe(404);
    expect((await disabled.app.inject({ url: path, headers: disabled.headers })).statusCode).toBe(404);
    expect((await disabled.query()).statusCode).toBe(404);
    grant.scoped = false;
    expect((await query()).statusCode).toBe(403);
    expect(available).not.toHaveBeenCalled();
    grant.scoped = true;
    grant.view = false;
    expect((await app.inject({ url: path, headers })).statusCode).toBe(403);
    grant.view = true;
    grant.available = false;
    expect((await query()).statusCode).toBe(404);
    expect(request).not.toHaveBeenCalled();
    expect(disabled.request).not.toHaveBeenCalled();
  });

  it.each([
    { ...latest, monitor_id: String(monitorId) },
    { ...latest, group: '../credentials' },
    { ...history, field: '%61ctive' },
    { ...history, range: '6H' },
    { ...history, range: '6h&interval=true' },
    { ...latest, path: '/api/monitor' },
  ])('fails closed on requests outside the query contract (%j)', async payload => {
    const { request, query } = fixture();
    expect((await query(payload)).statusCode).toBe(400);
    expect(request).not.toHaveBeenCalled();
  });

  it('rejects URL query overrides', async () => {
    const { request, query } = fixture();
    expect((await query(latest, `${path}/query?monitorId=1`)).statusCode).toBe(400);
    expect(request).not.toHaveBeenCalled();
  });

  it('redacts vendor errors signaled inside an HTTP 200 response', async () => {
    const { request, query } = fixture();
    request.mockResolvedValueOnce(monitor()).mockResolvedValueOnce(Response.json({ code: 1, msg: `${baseUrl} ${password}` }));
    const response = await query();
    expect(response.statusCode).toBe(502);
    expect(response.json()).toEqual({ error: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' });
  });

  it.each([{ id: monitorId + 1 }, { app: 'mysql' }, { instance: '../metrics' }, { instance: 'changed.test:5432' }, { scrape: 'http_sd' }])(
    'rejects mismatched monitor metadata before the metrics GET (%j)', async overrides => {
      const { request, query } = fixture();
      request.mockResolvedValueOnce(monitor(overrides));
      expect((await query(history)).statusCode).toBe(502);
      expect(request).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    [{ field: 'host', paramValue: 'changed.test' }, monitorParams[1]],
    [monitorParams[0], { field: 'port', paramValue: '5433' }],
    [monitorParams[0], monitorParams[1], { field: 'url', paramValue: 'jdbc:postgresql://changed.test:5432/test' }],
    [monitorParams[0], monitorParams[1], { field: 'enableSshTunnel', paramValue: 'true' }],
    [monitorParams[0], monitorParams[1], monitorParams[1]],
  ].map(params => ({ params })))('rejects a changed or overridden JDBC target (%j)', async ({ params }) => {
    const { request, query } = fixture();
    request.mockResolvedValueOnce(monitor({}, params));
    expect((await query()).statusCode).toBe(502);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('rejects a second PostgreSQL monitor using the same history key before reading points', async () => {
    const { request, query } = fixture();
    request.mockResolvedValueOnce(monitor()).mockResolvedValueOnce(monitorList([
      { id: monitorId + 1, app: 'postgresql', instance: monitorInstance, status: 2 },
    ]));
    expect((await query(history)).statusCode).toBe(502);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('rejects a history payload that does not identify the configured target', async () => {
    const { request, query } = fixture();
    request.mockResolvedValueOnce(monitor()).mockResolvedValueOnce(monitorList()).mockResolvedValueOnce(envelope({
      instance: 'unrelated.test:5432', metrics: 'connection_db', field: { name: 'active', type: 0 }, values: {},
    }));
    expect((await query(history)).json()).toEqual({ error: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' });
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('discards history if monitor target changes between authorization and the final check', async () => {
    const { request, query } = fixture();
    request.mockResolvedValueOnce(monitor()).mockResolvedValueOnce(monitorList()).mockResolvedValueOnce(historyData())
      .mockResolvedValueOnce(monitor({ instance: 'changed.test:5432' }));
    expect((await query(history)).json()).toEqual({ error: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' });
    expect(request).toHaveBeenCalledTimes(4);
  });

  it('discards history if another monitor takes the same history key during the request', async () => {
    const { request, query } = fixture();
    request.mockResolvedValueOnce(monitor()).mockResolvedValueOnce(monitorList()).mockResolvedValueOnce(historyData())
      .mockResolvedValueOnce(monitor()).mockResolvedValueOnce(monitorList([
        { id: monitorId + 1, app: 'postgresql', instance: monitorInstance },
      ]));
    expect((await query(history)).json()).toEqual({ error: 'HERTZBEAT_UPSTREAM_UNAVAILABLE' });
    expect(request).toHaveBeenCalledTimes(5);
  });

  it('rechecks permissions after the metadata read and before issuing the next upstream GET', async () => {
    const { grant, request, query } = fixture();
    request.mockImplementationOnce(async () => { grant.view = false; return monitor(); });
    const response = await query();
    expect(response.statusCode).toBe(403);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([
    { change: { scoped: false }, status: 403 },
    { change: { sessionVersion: 2 }, status: 401 },
    { change: { available: false }, status: 404 },
    { change: { endpoint: '127.0.0.2:5432' }, status: 404 },
  ])('does not deliver already collected data if access changes in flight (%j)', async ({ change, status }) => {
    const { grant, request, query } = fixture();
    request.mockResolvedValueOnce(monitor()).mockImplementationOnce(async () => {
      Object.assign(grant, change);
      return envelope(latestPayload);
    });
    const response = await query();
    expect(response.statusCode).toBe(status);
    expect(response.json()).not.toHaveProperty('data');
    expect(response.headers['cache-control']).toBe('private, no-store');
  });
});

describe('HertzBeat pilot configuration', () => {
  it('requires the complete ID pair and isolated viewer origin', () => {
    expect(readHertzBeatPilotConfig(env)).toMatchObject({ instanceId, resourceEndpoint, monitorId, monitorInstance, viewerOrigin, baseUrl });
    expect(readHertzBeatPilotConfig({ ...env, SLIDE_HERTZBEAT_PILOT_RESOURCE_ENDPOINT: undefined })).toBeUndefined();
    expect(readHertzBeatPilotConfig({ ...env, SLIDE_HERTZBEAT_PILOT_RESOURCE_ENDPOINT: '127.0.0.1:65536' })).toBeUndefined();
    expect(readHertzBeatPilotConfig({ ...env, SLIDE_HERTZBEAT_PILOT_RESOURCE_ENDPOINT: '127.0.0.1:5432\n' })).toBeUndefined();
    expect(readHertzBeatPilotConfig({ ...env, SLIDE_HERTZBEAT_PILOT_RESOURCE_ENDPOINT: '[1234]:5432' })).toBeUndefined();
    expect(readHertzBeatPilotConfig({ ...env, SLIDE_HERTZBEAT_PILOT_RESOURCE_ENDPOINT: '[::1]:5432' })).toMatchObject({ resourceEndpoint: '[::1]:5432' });
    expect(readHertzBeatPilotConfig({ ...env, SLIDE_HERTZBEAT_PILOT_MONITOR_ID: undefined })).toBeUndefined();
    expect(readHertzBeatPilotConfig({ ...env, SLIDE_HERTZBEAT_PILOT_MONITOR_INSTANCE: undefined })).toBeUndefined();
    expect(readHertzBeatPilotConfig({ ...env, SLIDE_HERTZBEAT_PILOT_MONITOR_INSTANCE: 'postgres.test:65536' })).toBeUndefined();
    expect(readHertzBeatPilotConfig({ ...env, SLIDE_HERTZBEAT_PILOT_VIEWER_ORIGIN: baseUrl })).toBeUndefined();
    expect(readHertzBeatPilotConfig({ ...env, SLIDE_HERTZBEAT_PILOT_BASE_URL: `${baseUrl}/api?target=other` })).toBeUndefined();
    expect(readHertzBeatPilotConfig({ ...env, SLIDE_HERTZBEAT_PILOT_VIEWER_ORIGIN: 'https://viewer.test/start' })).toBeUndefined();
    expect(readHertzBeatPilotConfig({ ...env, SLIDE_HERTZBEAT_PILOT_VIEWER_ORIGIN: 'http://127.0.0.1:5443' })).toBeUndefined();
  });
});
