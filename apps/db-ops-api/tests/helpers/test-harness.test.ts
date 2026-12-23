import { afterEach, describe, expect, it } from 'vitest';
import {
  createMockPool,
  createTestActor,
  createTestApp,
  startHertzBeatStub,
  type HertzBeatStubHandle,
  type TestAppHandle,
} from './index.js';

describe('shared backend test harness', () => {
  const apps: TestAppHandle[] = [];
  const stubs: HertzBeatStubHandle[] = [];

  afterEach(async () => {
    await Promise.all([
      ...apps.splice(0).map((handle) => handle.close()),
      ...stubs.splice(0).map((stub) => stub.close()),
    ]);
  });

  it('injects authenticated actor context and enforces unauthenticated 401 when actor is null', async () => {
    const authed = await createTestApp(
      (app, verifyToken) => {
        app.get('/api/ping', { preHandler: [verifyToken] }, async (request) => {
          const user = (request as typeof request & { user?: { username: string; roles: readonly string[] } }).user;
          return { username: user?.username, roles: user?.roles };
        });
      },
      { actor: createTestActor({ username: 'ops-viewer', roles: ['viewer'], permissions: ['instances:view'] }) },
    );
    apps.push(authed);

    const ok = await authed.app.inject('/api/ping');
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ username: 'ops-viewer', roles: ['viewer'] });

    const unauthed = await createTestApp(
      (app, verifyToken) => {
        app.get('/api/ping', { preHandler: [verifyToken] }, async () => ({ ok: true }));
      },
      { actor: null },
    );
    apps.push(unauthed);

    const denied = await unauthed.app.inject('/api/ping');
    expect(denied.statusCode).toBe(401);
    expect(denied.json()).toEqual({ error: 'UNAUTHORIZED' });
    await authed.close(); // idempotent close
  });

  it('matches SQL routes, records calls, and tracks transaction lifecycle including rollback', async () => {
    const mock = createMockPool([
      { match: /^SELECT \* FROM users/i, reply: [[{ id: 7, username: 'alice' }]] },
      { match: 'INSERT INTO audit', reply: () => [{ insertId: 42 }] },
    ]);

    const [rows] = await mock.pool.execute('SELECT * FROM users WHERE id = ?', [7]);
    expect(rows).toEqual([{ id: 7, username: 'alice' }]);

    const conn = await mock.pool.getConnection();
    await conn.beginTransaction();
    try {
      const [inserted] = await conn.query('INSERT INTO audit VALUES (?)', ['login']);
      expect(inserted).toEqual({ insertId: 42 });
      throw new Error('simulated failure');
    } catch {
      await conn.rollback();
    } finally {
      conn.release();
    }

    expect(mock.calls).toHaveLength(2);
    expect(mock.calls[0]).toEqual({ method: 'execute', sql: 'SELECT * FROM users WHERE id = ?', values: [7] });
    expect(mock.transactions).toEqual({ begun: 1, committed: 0, rolledBack: 1, released: 1 });

    mock.reset();
    expect(mock.calls).toHaveLength(0);
    expect(mock.transactions).toEqual({ begun: 0, committed: 0, rolledBack: 0, released: 0 });
  });

  it('serves dynamic routes on a local HertzBeat HTTP stub and closes cleanly', async () => {
    const stub = await startHertzBeatStub({
      'GET /api/summary': { body: { code: 0, data: { apps: [] } } },
      'POST /api/monitor': (req) => ({
        status: 201,
        body: { code: 0, received: req.jsonBody },
      }),
    });
    stubs.push(stub);

    const summaryRes = await fetch(`${stub.origin}/api/summary?page=1`);
    expect(summaryRes.status).toBe(200);
    expect(await summaryRes.json()).toEqual({ code: 0, data: { apps: [] } });

    const postRes = await fetch(`${stub.origin}/api/monitor`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'db-1' }),
    });
    expect(postRes.status).toBe(201);
    expect(await postRes.json()).toEqual({ code: 0, received: { name: 'db-1' } });

    const missingRes = await fetch(`${stub.origin}/api/unknown`);
    expect(missingRes.status).toBe(404);

    expect(stub.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      'GET /api/summary',
      'POST /api/monitor',
      'GET /api/unknown',
    ]);
    expect(stub.requests[0].query).toEqual({ page: '1' });

    await stub.close();
    await stub.close(); // idempotent close
  });
});
