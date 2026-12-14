import { execFile, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { createVerifyToken } from '../src/auth-middleware.js';
import { signAccessToken, type ActorContext } from '../src/auth/actor-context.js';
import { dbConnection } from '../src/db-connection.js';

const cwd = fileURLToPath(new URL('..', import.meta.url));

it('MAX-681 deep smoke rejects missing credentials before fetch and forwards explicit credentials', () => {
  for (const configured of [false, true]) {
    const env: NodeJS.ProcessEnv = { ...process.env, SMOKE_BASE_URL: 'http://isolated.invalid:3210', SMOKE_USER: 'fixture-user' };
    delete env.SMOKE_PASS;
    if (configured) env.SMOKE_PASS = 'explicit-fixture-value';
    const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      const entry = './tests/deep-smoke.ts';
      process.argv[1] = entry;
      globalThis.fetch = async (url, options) => {
        if (!process.env.SMOKE_PASS) throw new Error('FETCH_BEFORE_CREDENTIAL_GUARD');
        const body = JSON.parse(options.body);
        if (url !== process.env.SMOKE_BASE_URL + '/api/auth/login'
          || body.username !== process.env.SMOKE_USER || body.password !== process.env.SMOKE_PASS) process.exit(93);
        process.exit(0);
      };
      await import(entry);
    `], { cwd, env, encoding: 'utf8', timeout: 15000 });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(configured ? 0 : 1);
    if (!configured) {
      expect(result.stdout + result.stderr).toContain('SMOKE_PASS must be explicitly injected');
      expect(result.stdout + result.stderr).not.toContain('FETCH_BEFORE_CREDENTIAL_GUARD');
    }
  }
});

type FixtureResponse = { status: number; body: string; contentType?: string; location?: string };

const eventsPath = '/api/monitoring/hertzbeat/events';
const eventRedirectTarget = '/fixture/events-redirect';
const emptyEventPage = {
  enabled: true, sourceId: 'hb-fixture', upstreamStatus: 'fresh', lastSuccessAt: 1700000000000,
  items: [] as Array<Record<string, unknown>>, nextOffset: null,
};
const eventItem = {
  id: 1, kind: 'alert', title: 'Fixture alert', status: 'firing', sourceStatus: 'firing',
  startedAt: 1700000000000, activeAt: 1700000000000, endedAt: null, lastSeenAt: 1700000000000,
  resource: { type: 'instance', id: 1 }, severity: 'warning',
};
const eventPage = { ...emptyEventPage, items: [eventItem] };

async function runShapeChecks(
  responses: Record<string, FixtureResponse> = {},
  events: typeof emptyEventPage | typeof eventPage | Error = emptyEventPage,
) {
  const report = { id: 17, status: 'completed' };
  const actor: ActorContext = {
    userId: 1, username: 'fixture-user', roles: ['smoke-reader'], permissions: ['alert:view'],
    instanceScopes: { 1: 'read-only' }, sessionVersion: 3, requestId: 'deep-smoke',
  };
  const secret = randomBytes(32).toString('hex');
  const jsonResponses: Record<string, unknown> = {
    '/api/auth/login': { token: signAccessToken(actor, secret) },
    '/api/reports/generate': report,
    '/api/reports/17': report,
    '/api/monitoring/hertzbeat/capabilities': { managedPostgres: false, managedMysql84: false },
    '/api/users': [{ id: 1, username: 'fixture-user', status: 'active' }],
  };
  const server = Fastify();
  const page = events instanceof Error ? events : structuredClone(events);
  const readActor = vi.fn().mockResolvedValue([[{
    id: actor.userId, username: actor.username, status: 'active', session_version: actor.sessionVersion,
    role_name: actor.roles[0], permission_code: actor.permissions[0],
    instance_id: 1, access_level: actor.instanceScopes[1],
  }]]);
  const pool = {
    async execute(sql: string, params: unknown[]) {
      if (sql.includes('FROM users u')) return readActor(params);
      throw new Error('Unexpected SQL in deep smoke fixture');
    },
  } as unknown as NonNullable<ReturnType<typeof dbConnection.getPool>>;
  let eventReads = 0;
  let eventRedirectReads = 0;
  server.get(eventRedirectTarget, async () => {
    eventRedirectReads++;
    return emptyEventPage;
  });
  server.addHook('onRequest', async (req, reply) => {
    if (req.url !== eventsPath) return;
    eventReads++;
    const override = responses[req.url];
    if (override) {
      if (override.location) reply.header('location', override.location);
      return reply.code(override.status).type(override.contentType ?? 'application/json').send(override.body);
    }
  });
  server.get(eventsPath, { preHandler: [createVerifyToken(secret)] }, async (_req, reply) => {
    if (page instanceof Error) {
      return reply.code(500).send({ error: 'HERTZBEAT_EVENT_UNAVAILABLE' });
    }
    return reply.send(page);
  });
  let reportsReads = 0;
  server.setNotFoundHandler((req, reply) => {
    const endpoint = req.url;
    if (endpoint === '/api/reports' && ++reportsReads <= 2) {
      return reply.send([report]);
    }
    const response = responses[endpoint] ?? { status: 200, body: JSON.stringify(jsonResponses[endpoint] ?? []) };
    return reply.code(response.status).type(response.contentType ?? 'application/json').send(response.body);
  });
  const getPool = vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool);
  try {
    const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
    const result = await new Promise<{ status: number; output: string }>((resolve, reject) => {
      execFile(process.execPath, ['--import', 'tsx', 'tests/deep-smoke.ts'], {
        cwd, timeout: 15000,
        env: { ...process.env, SMOKE_BASE_URL: baseUrl,
          SMOKE_USER: 'fixture-user', SMOKE_PASS: 'fixture-value' },
      }, (error, stdout, stderr) => {
        if (!error) resolve({ status: 0, output: stdout + stderr });
        else if (typeof error.code === 'number') resolve({ status: error.code, output: stdout + stderr });
        else reject(error);
      });
    });
    expect(eventReads).toBe(1);
    const overridden = Boolean(responses[eventsPath]);
    expect(readActor.mock.calls).toEqual(overridden ? [] : [[[actor.userId]]]);
    return { ...result, eventRedirectReads };
  } finally {
    try {
      await server.close();
    } finally {
      getPool.mockRestore();
    }
  }
}

it('#1026 counts successful JSON shapes and empty lists in the final summary', async () => {
  const { status, output } = await runShapeChecks();
  expect(status, output).toBe(0);
  for (const endpoint of ['/api/reports', eventsPath, '/api/database/instances']) {
    expect(output).toContain(`✅ ${endpoint} — empty list`);
  }
  expect(output).toContain('DEEP SMOKE: 13 passed, 0 failed');
});

it('MAX-701 counts a valid nonempty page from the monitoring events route', async () => {
  const { status, output } = await runShapeChecks({}, eventPage);
  expect(status, output).toBe(0);
  expect(output).toContain(`✅ ${eventsPath} — response shape correct`);
  expect(output).toContain('DEEP SMOKE: 13 passed, 0 failed');
});

it.each([
  { name: 'a top-level array', body: [], diagnostic: 'expected a JSON object with an items array' },
  { name: 'missing items', body: { enabled: true }, diagnostic: 'expected a JSON object with an items array' },
  { name: 'non-array items', body: { ...emptyEventPage, items: null }, diagnostic: 'expected a JSON object with an items array' },
  { name: 'an invalid item', body: { ...eventPage, items: [{ ...eventItem, id: '1' }] }, diagnostic: '[event-item] id: expected number, got string' },
])('MAX-701 rejects an event page with $name', async ({ body, diagnostic }) => {
  const { status, output } = await runShapeChecks({ [eventsPath]: { status: 200, body: JSON.stringify(body) } });
  expect(status, output).toBe(1);
  expect(output).toContain(`${eventsPath} — HTTP 200: ${diagnostic}`);
  expect(output).toContain('DEEP SMOKE: 12 passed, 1 failed');
});

it('MAX-701 counts a failed event request without exposing its response body', async () => {
  const canary = 'fixture-event-error';
  const { status, output } = await runShapeChecks({}, new Error(canary));
  expect(status, output).toBe(1);
  expect(output).toContain(`${eventsPath} — HTTP 500: JSON response`);
  expect(output).toContain('DEEP SMOKE: 12 passed, 1 failed');
  expect(output).not.toContain(canary);
});

it('MAX-701 counts the original event redirect as a failure without requesting its target', async () => {
  const { status, output, eventRedirectReads } = await runShapeChecks({
    [eventsPath]: { status: 302, body: JSON.stringify(emptyEventPage), location: eventRedirectTarget },
  });
  expect(eventRedirectReads).toBe(0);
  expect(status, output).toBe(1);
  expect(output).toContain(`${eventsPath} — HTTP 302: JSON response`);
  expect(output).toContain('DEEP SMOKE: 12 passed, 1 failed');
});

it('MAX-701 reports an event field type mismatch without disclosing its value', async () => {
  const canary = 'fixture-event-field-value';
  const invalidPage = { ...eventPage, items: [{ ...eventItem, title: { note: canary } }] };
  const { status, output } = await runShapeChecks({
    [eventsPath]: { status: 200, body: JSON.stringify(invalidPage) },
  });
  expect(status, output).toBe(1);
  expect(output).toContain(`${eventsPath} — HTTP 200: [event-item] title: expected string, got object`);
  expect(output).toContain('DEEP SMOKE: 12 passed, 1 failed');
  expect(output).not.toContain(canary);
});

it('#1026 keeps HTTP status and safe diagnostics for every failed shape check', async () => {
  const { status, output } = await runShapeChecks({
    '/api/monitoring/hertzbeat/capabilities': { status: 503, contentType: 'text/plain', body: 'fixture-plain-secret\n\x1b[31m' },
    '/api/reports': { status: 502, contentType: 'text/html; charset=utf-8', body: '<html>fixture-html-secret</html>' },
    [eventsPath]: { status: 200, body: ' \t\n' },
    '/api/database/instances': { status: 403, body: '[]' },
    '/api/users': { status: 200, body: '{"error":"fixture-json-secret"}' },
  });
  expect(status, output).toBe(1);
  expect(output).toContain('/api/monitoring/hertzbeat/capabilities — HTTP 503: non-JSON text response');
  expect(output).toContain('/api/reports — HTTP 502: HTML response');
  expect(output).toContain(`${eventsPath} — HTTP 200: empty response body`);
  expect(output).toContain('/api/database/instances — HTTP 403: JSON response');
  expect(output).toContain('/api/users — HTTP 200: expected a JSON array');
  expect(output).toContain('DEEP SMOKE: 8 passed, 5 failed');
  expect(output).not.toMatch(/fixture-(plain|html|json)-secret|Body is unusable/);
  expect(output).not.toContain('\x1b');
});

it('#1026 distinguishes a bodyless response from an empty list and still checks JSON item fields', async () => {
  const { status, output } = await runShapeChecks({
    [eventsPath]: { status: 204, body: '' },
    '/api/users': { status: 200, body: '[{"id":"1","username":"fixture-user","status":1}]' },
  });
  expect(status, output).toBe(1);
  expect(output).toContain(`${eventsPath} — HTTP 204: empty response body`);
  expect(output).toContain('[user-item] id: expected number, got string');
  expect(output).toContain('[user-item] status: expected string, got number');
  expect(output).toContain('DEEP SMOKE: 11 passed, 3 failed');
});
