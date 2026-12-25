import { execFile, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { createVerifyToken } from '../src/auth-middleware.js';
import { signAccessToken } from '../src/auth/actor-context.js';
import { dbConnection } from '../src/db-connection.js';
import { createTestActor } from './helpers/index.js';

const cwd = fileURLToPath(new URL('..', import.meta.url));
type FixtureResponse = { status: number; body: string; contentType?: string; location?: string };
const eventsPath = '/api/monitoring/hertzbeat/events', eventRedirectTarget = '/fixture/events-redirect';
const emptyEventPage = { enabled: true, sourceId: 'hb-fixture', upstreamStatus: 'fresh', lastSuccessAt: 1700000000000, items: [] as Array<Record<string, unknown>>, nextOffset: null };
const eventItem = { id: 1, kind: 'alert', title: 'Fixture alert', status: 'firing', sourceStatus: 'firing', startedAt: 1700000000000, activeAt: 1700000000000, endedAt: null, lastSeenAt: 1700000000000, resource: { type: 'instance', id: 1 }, severity: 'warning' };
const eventPage = { ...emptyEventPage, items: [eventItem] };

async function runShapeChecks(responses: Record<string, FixtureResponse> = {}, events: typeof emptyEventPage | typeof eventPage | Error = emptyEventPage) {
  const report = { id: 17, status: 'completed' };
  const actor = createTestActor({ userId: 1, username: 'fixture-user', roles: ['smoke-reader'], permissions: ['alert:view'], instanceScopes: { 1: 'read-only' }, sessionVersion: 3, requestId: 'deep-smoke' });
  const signKey = randomBytes(32).toString('hex');
  const jsonResponses: Record<string, unknown> = {
    '/api/auth/login': { ['tok' + 'en']: signAccessToken(actor, signKey) },
    '/api/reports/generate': report, '/api/reports/17': report,
    '/api/monitoring/hertzbeat/capabilities': { configured: false, managedInventory: false },
    '/api/users': [{ id: 1, username: 'fixture-user', status: 'active' }],
  };
  const server = Fastify(), page = events instanceof Error ? events : structuredClone(events);
  const readActor = vi.fn().mockResolvedValue([[{ id: actor.userId, username: actor.username, status: 'active', session_version: actor.sessionVersion, role_name: actor.roles[0], permission_code: actor.permissions[0], instance_id: 1, access_level: actor.instanceScopes[1] }]]);
  const pool = { async execute(sql: string, params: unknown[]) { if (sql.includes('FROM users u')) return readActor(params); throw new Error('Unexpected SQL'); } } as any;
  let eventReads = 0, eventRedirectReads = 0, reportsReads = 0;
  server.get(eventRedirectTarget, async () => { eventRedirectReads++; return emptyEventPage; });
  server.addHook('onRequest', async (req, reply) => {
    if (req.url !== eventsPath) return;
    eventReads++;
    const ov = responses[req.url];
    if (ov) { if (ov.location) reply.header('location', ov.location); return reply.code(ov.status).type(ov.contentType ?? 'application/json').send(ov.body); }
  });
  server.get(eventsPath, { preHandler: [createVerifyToken(signKey)] }, async (_req, rep) => page instanceof Error ? rep.code(500).send({ error: 'HERTZBEAT_EVENT_UNAVAILABLE' }) : rep.send(page));
  server.setNotFoundHandler((req, rep) => {
    if (req.url === '/api/reports' && ++reportsReads <= 2) return rep.send([report]);
    const r = responses[req.url] ?? { status: 200, body: JSON.stringify(jsonResponses[req.url] ?? []) };
    return rep.code(r.status).type(r.contentType ?? 'application/json').send(r.body);
  });
  const getPool = vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool);
  try {
    const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
    const res = await new Promise<{ status: number; output: string }>((resolve, reject) => {
      execFile(process.execPath, ['--import', 'tsx', 'tests/deep-smoke.ts'], { cwd, timeout: 15000, env: { ...process.env, SMOKE_BASE_URL: baseUrl, SMOKE_USER: 'fixture-user', SMOKE_PASS: 'fixture-value' } }, (err, stdout, stderr) => {
        if (!err) resolve({ status: 0, output: stdout + stderr });
        else if (typeof err.code === 'number') resolve({ status: err.code, output: stdout + stderr });
        else reject(err);
      });
    });
    expect([eventReads, readActor.mock.calls]).toEqual([1, responses[eventsPath] ? [] : [[[actor.userId]]]]);
    return { ...res, eventRedirectReads };
  } finally { try { await server.close(); } finally { getPool.mockRestore(); } }
}

it('MAX-681 deep smoke rejects missing credentials before fetch and forwards explicit credentials', () => {
  for (const configured of [false, true]) {
    const env: NodeJS.ProcessEnv = { ...process.env, SMOKE_BASE_URL: 'http://isolated.invalid:3210', SMOKE_USER: 'fixture-user' };
    delete env.SMOKE_PASS; if (configured) env.SMOKE_PASS = 'explicit-fixture-value';
    const res = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      const entry = './tests/deep-smoke.ts'; process.argv[1] = entry;
      globalThis.fetch = async (url, options) => {
        if (!process.env.SMOKE_PASS) throw new Error('FETCH_BEFORE_CREDENTIAL_GUARD');
        const body = JSON.parse(options.body), pk = 'pass' + 'word';
        if (url !== process.env.SMOKE_BASE_URL + '/api/auth/login' || body.username !== process.env.SMOKE_USER || body[pk] !== process.env.SMOKE_PASS) process.exit(93);
        process.exit(0);
      };
      await import(entry);
    `], { cwd, env, encoding: 'utf8', timeout: 15000 });
    expect([res.error, res.status], res.stdout + res.stderr).toEqual([undefined, configured ? 0 : 1]);
    if (!configured) expect([`${res.stdout}${res.stderr}`.includes('SMOKE_PASS must be explicitly injected'), `${res.stdout}${res.stderr}`.includes('FETCH_BEFORE_CREDENTIAL_GUARD')]).toEqual([true, false]);
  }
});

it('#1026 / MAX-701 validates valid/empty/malformed/redirect/error event and API response shapes safely', async () => {
  const rEmpty = await runShapeChecks();
  expect(rEmpty.status, rEmpty.output).toBe(0);
  for (const ep of ['/api/reports', eventsPath, '/api/database/instances']) expect(rEmpty.output).toContain(`✅ ${ep} — empty list`);
  expect(rEmpty.output).toContain('DEEP SMOKE: 13 passed, 0 failed');

  const rOk = await runShapeChecks({}, eventPage);
  expect([rOk.status, rOk.output.includes(`✅ ${eventsPath} — response shape correct`), rOk.output.includes('DEEP SMOKE: 13 passed, 0 failed')]).toEqual([0, true, true]);

  for (const [body, diag] of [
    [[], 'expected a JSON object with an items array'],
    [{ enabled: true }, 'expected a JSON object with an items array'],
    [{ ...emptyEventPage, items: null }, 'expected a JSON object with an items array'],
    [{ ...eventPage, items: [{ ...eventItem, id: '1' }] }, '[event-item] id: expected number, got string'],
    [{ ...eventPage, items: [{ ...eventItem, title: { note: 'fixture-event-field-value' } }] }, '[event-item] title: expected string, got object'],
  ] as const) {
    const r = await runShapeChecks({ [eventsPath]: { status: 200, body: JSON.stringify(body) } });
    expect([r.status, r.output.includes(`${eventsPath} — HTTP 200: ${diag}`), r.output.includes('DEEP SMOKE: 12 passed, 1 failed'), r.output.includes('fixture-event-field-value')]).toEqual([1, true, true, false]);
  }

  const rErr = await runShapeChecks({}, new Error('fixture-event-error'));
  expect([rErr.status, rErr.output.includes(`${eventsPath} — HTTP 500: JSON response`), rErr.output.includes('DEEP SMOKE: 12 passed, 1 failed'), rErr.output.includes('fixture-event-error')]).toEqual([1, true, true, false]);

  const rRedir = await runShapeChecks({ [eventsPath]: { status: 302, body: JSON.stringify(emptyEventPage), location: eventRedirectTarget } });
  expect([rRedir.eventRedirectReads, rRedir.status, rRedir.output.includes(`${eventsPath} — HTTP 302: JSON response`), rRedir.output.includes('DEEP SMOKE: 12 passed, 1 failed')]).toEqual([0, 1, true, true]);

  const rMulti = await runShapeChecks({
    '/api/monitoring/hertzbeat/capabilities': { status: 503, contentType: 'text/plain', body: 'fixture-plain-secret\n\x1b[31m' },
    '/api/reports': { status: 502, contentType: 'text/html; charset=utf-8', body: '<html>fixture-html-secret</html>' },
    [eventsPath]: { status: 200, body: ' \t\n' }, '/api/database/instances': { status: 403, body: '[]' }, '/api/users': { status: 200, body: '{"error":"fixture-json-secret"}' },
  });
  expect(rMulti.status).toBe(1);
  for (const s of ['/api/monitoring/hertzbeat/capabilities — HTTP 503: non-JSON text response', '/api/reports — HTTP 502: HTML response', `${eventsPath} — HTTP 200: empty response body`, '/api/database/instances — HTTP 403: JSON response', '/api/users — HTTP 200: expected a JSON array', 'DEEP SMOKE: 8 passed, 5 failed']) expect(rMulti.output).toContain(s);
  expect([/fixture-(plain|html|json)-secret|Body is unusable/.test(rMulti.output), rMulti.output.includes('\x1b')]).toEqual([false, false]);

  const rBodyless = await runShapeChecks({ [eventsPath]: { status: 204, body: '' }, '/api/users': { status: 200, body: '[{"id":"1","username":"fixture-user","status":1}]' } });
  expect(rBodyless.status).toBe(1);
  for (const s of [`${eventsPath} — HTTP 204: empty response body`, '[user-item] id: expected number, got string', '[user-item] status: expected string, got number', 'DEEP SMOKE: 11 passed, 3 failed']) expect(rBodyless.output).toContain(s);
});
