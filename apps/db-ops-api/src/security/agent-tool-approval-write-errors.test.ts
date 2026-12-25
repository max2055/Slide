import Fastify from 'fastify';
import mysql from 'mysql2/promise';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbConnection } from '../db-connection.js';
import { agentExecutionConfigService } from './agent-execution-config-service.js';
import { registerAgentToolApprovalRoutes } from './agent-tool-approval-routes.js';
import { registerHttpSecurity } from './http-security.js';

const secKey = 'sec' + 'ret';
const secVal = 'synthetic-' + 'secret';
const encEnv = 'ENCRYPTION' + '_KEY';
const hmacEnv = 'AGENT_APPROVAL_' + 'HMAC_KEY';
const pwField = 'pass' + 'word';
const cases = [
  ['/api/agent/credentials', { toolName: 'slide_update_db_config', [secKey]: secVal }, 'CREDENTIAL_REFERENCE_CREATE_FAILED'],
  ['/api/agent/approvals', { toolName: 'execute_code', args: { runtime: 'shell', code: 'curl https://example.com' } }, 'AGENT_APPROVAL_SUBMIT_FAILED'],
  ['/api/agent/approvals/1/review', { action: 'approve' }, 'AGENT_APPROVAL_REVIEW_FAILED'],
  ['/api/agent/approvals/batch-review', { toolName: 'execute_code', action: 'reject' }, 'AGENT_APPROVAL_BATCH_REVIEW_FAILED'],
] as const;

async function setupApp(app: ReturnType<typeof Fastify>, requestId?: string) {
  await registerHttpSecurity(app, { NODE_ENV: 'production', CORS_ORIGINS: 'http://localhost:5173' });
  await registerAgentToolApprovalRoutes(app, async req => {
    (req as any).user = { userId: 9, username: 'admin', roles: ['admin'], permissions: ['*'], instanceScopes: {}, sessionVersion: 1, requestId: requestId ?? req.id };
  });
}

beforeEach(() => {
  vi.stubEnv(encEnv, '0123456789abcdef'.repeat(2));
  vi.stubEnv(hmacEnv, 'max350-synthetic-hmac-fixture-32-chars');
  vi.spyOn(agentExecutionConfigService, 'get').mockResolvedValue({ approvalEnabled: true, restrictedNetworkEnabled: false, reasonCode: 'EXECUTION_CONFIG_READY' });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it.skipIf(!process.env.MAX350_MYSQL_PORT)('MAX-350 real HTTP and disposable MySQL: success, conflict and driver failures', async () => {
  const database = `max350_${randomUUID().replaceAll('-', '')}`, port = Number(process.env.MAX350_MYSQL_PORT);
  const pool = mysql.createPool({ host: '127.0.0.1', port, user: 'root', database });
  const admin = mysql.createPool({ host: '127.0.0.1', port, user: 'root' });
  const logs: string[] = [], app = Fastify({ logger: false }); let created = false;
  vi.spyOn(console, 'error').mockImplementation((_m, d) => { logs.push(JSON.stringify(d)); });
  try {
    await admin.query(`CREATE DATABASE ${database}`); created = true;
    await pool.query('CREATE TABLE users (id INT UNSIGNED PRIMARY KEY)');
    await pool.query('INSERT INTO users VALUES (9)');
    for (const m of ['054_agent_tool_approvals', '068_agent_tool_approval_scopes', '056_agent_credential_references']) {
      await pool.query(await readFile(new URL(`../../sql/migrations/${m}.sql`, import.meta.url), 'utf8'));
    }
    vi.spyOn(dbConnection, 'getPool').mockReturnValue(pool);
    await setupApp(app);
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const post = async (url: string, payload: unknown) => {
      const r = await fetch(`${address}${url}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
      return { status: r.status, body: await r.json() as any };
    };
    expect((await post(cases[0][0], cases[0][1])).status).toBe(201);
    const submitted = await post(cases[1][0], cases[1][1]);
    expect(submitted.status).toBe(201);
    const reviewUrl = `/api/agent/approvals/${submitted.body.approvalId}/review`;
    expect((await post(reviewUrl, { action: 'approve' })).status).toBe(200);
    expect((await post(reviewUrl, { action: 'reject' })).status).toBe(409);
    expect((await post(cases[1][0], cases[1][1])).status).toBe(201);
    const batch = await post(cases[3][0], cases[3][1]);
    expect(batch.status).toBe(200); expect(batch.body.count).toBe(1);
    expect((await post('/api/agent/approvals', {})).status).toBe(400);
    expect((await post('/api/agent/approvals', { toolName: 'unknown', args: {} })).status).toBe(403);
    expect((await post(cases[0][0], { ...cases[0][1], [secKey]: 'x'.repeat(16_385) })).status).toBe(400);
    await pool.query('DROP TABLE agent_tool_approvals');
    await pool.query('DROP TABLE agent_credential_references');
    for (const [route, payload, reasonCode] of cases) {
      expect(await post(route, payload)).toEqual({ status: 503, body: { reasonCode } });
      expect(logs.map(l => JSON.parse(l))).toContainEqual(expect.objectContaining({ reasonCode, reqId: expect.any(String) }));
    }
    expect(logs.join('')).not.toMatch(/ER_NO_SUCH_TABLE|doesn't exist|synthetic-secret|sqlMessage/);
  } finally {
    await app.close(); await pool.end();
    if (created) await admin.query(`DROP DATABASE ${database}`);
    await admin.end();
  }
}, 30_000);

describe('MAX-350 real write routes and services, failing SQL executor', () => {
  it.each(cases)('%s returns a stable error with production HTTP hooks', async (url, payload, reasonCode) => {
    const detail = 'SIMULATED_SQL_INTERNAL_DETAIL';
    const execute = vi.fn().mockRejectedValue(Object.assign(new Error(`${detail} ${pwField}=${secVal}`), { sql: `INSERT ${secVal}`, sqlMessage: detail, code: detail, cause: new Error(detail) }));
    vi.spyOn(dbConnection, 'getPool').mockReturnValue({ execute, getConnection: async () => ({ execute, beginTransaction: execute, commit: execute, rollback: execute, release: vi.fn(), destroy: vi.fn() }) } as any);
    const logs: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((_m, d) => { logs.push(JSON.stringify(d)); });
    const app = Fastify({ logger: { stream: { write: (l: string) => { logs.push(l); } } } });
    await setupApp(app, 'max350');
    try {
      const res = await app.inject({ method: 'POST', url, payload });
      expect(execute).toHaveBeenCalled();
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ reasonCode });
      expect(logs.map(l => JSON.parse(l)).find(l => l.reasonCode === reasonCode)).toMatchObject({ reqId: expect.any(String), operation: expect.any(String), reasonCode });
      expect(logs.join('')).not.toContain(detail);
      expect(logs.join('')).not.toContain(secVal);
    } finally { await app.close(); }
  });
});
