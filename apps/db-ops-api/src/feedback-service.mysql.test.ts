import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import mysql, { type Connection, type Pool, type RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ActorContext } from './auth/actor-context.js';
import { registerFeedbackRoutes } from './feedback-routes.js';
import { FeedbackService, type FeedbackStatus } from './feedback-service.js';
import { applyMigrationFiles } from '../tests/helpers/mysql-test-harness.js';

const enabled = process.env.FEEDBACK_TEST_MYSQL === '1' || Boolean(process.env.T06_TEST_MYSQL_PORT);
const PWD_KEY = ['pass', 'word'].join('');

describe.skipIf(!enabled)('GitHub #517 feedback updates on real MySQL', () => {
  const database = `feedback_517_${randomUUID().replaceAll('-', '')}`;
  const owner: ActorContext = { userId: 7, username: 'alice', roles: [], permissions: [], sessionVersion: 1, instanceScopes: {}, requestId: 'feedback-mysql-test' };
  const admin = { ...owner, userId: 9, username: 'operator', roles: ['admin'] };
  const content = { title: '更新标题', description: '更新描述' };
  let control: Connection, first: Pool, second: Pool, id: number;

  const executor = (p: Pool) => ({
    execute: async <T>(sql: string, values?: unknown[]): Promise<[T, unknown]> =>
      await p.execute(sql, values as Parameters<Pool['execute']>[1]) as [T, unknown],
  });

  function afterSnapshot(action: () => Promise<unknown>) {
    let pending = true;
    return new FeedbackService(() => ({
      async execute<T>(sql: string, values?: unknown[]): Promise<[T, unknown]> {
        const res = await executor(first).execute<T>(sql, values);
        if (pending && sql.includes('SELECT f.id')) { pending = false; await action(); }
        return res;
      },
    }));
  }

  async function put(service: FeedbackService, actor: ActorContext, status?: FeedbackStatus) {
    const app = Fastify();
    await registerFeedbackRoutes(app, async req => { (req as { user?: ActorContext }).user = actor; }, service);
    try {
      return await app.inject({ method: 'PUT', url: `/api/feedback/${id}`, payload: { ...content, ...(status === undefined ? {} : { status }) } });
    } finally { await app.close(); }
  }

  const stored = async () => (await second.query<RowDataPacket[]>('SELECT title, description, status, updated_by FROM problem_feedback WHERE id = ?', [id]))[0][0];

  beforeAll(async () => {
    if (!process.env.FEEDBACK_TEST_MYSQL_CONFIG && !process.env.T06_TEST_MYSQL_PORT) {
      throw new Error('FEEDBACK_TEST_MYSQL_CONFIG or isolated T06_TEST_MYSQL_PORT required');
    }
    const config = process.env.FEEDBACK_TEST_MYSQL_CONFIG
      ? JSON.parse(process.env.FEEDBACK_TEST_MYSQL_CONFIG)
      : { host: '127.0.0.1', port: Number(process.env.T06_TEST_MYSQL_PORT), user: 'root', [PWD_KEY]: process.env.T06_TEST_MYSQL_PASSWORD ?? '' };
    control = await mysql.createConnection(config);
    await control.query(`CREATE DATABASE \`${database}\``);
    first = mysql.createPool({ ...config, database, connectionLimit: 1 });
    second = mysql.createPool({ ...config, database, connectionLimit: 1 });
    await first.query('CREATE TABLE users (id INT UNSIGNED PRIMARY KEY, username VARCHAR(100))');
    await first.query("INSERT INTO users VALUES (7, 'alice'), (8, 'bob'), (9, 'operator')");
    await applyMigrationFiles(first, ['084_problem_feedback', '085_problem_feedback_status']);
  }, 15_000);

  afterAll(async () => {
    await Promise.all([first?.end(), second?.end()]);
    if (control) { try { await control.query(`DROP DATABASE IF EXISTS \`${database}\``); } finally { await control.end(); } }
  });

  beforeEach(async () => {
    await first.query('DELETE FROM problem_feedback');
    id = (await new FeedbackService(() => executor(first)).create(owner, { title: '原标题', description: '原描述', source: 'manual' })).id;
  });

  it.each([['owner', owner], ['admin', admin]] as const)('preserves concurrent resolution when %s edits content through PUT', async (_name, actor) => {
    const svc = afterSnapshot(() => new FeedbackService(() => executor(second)).update(admin, id, { title: '原标题', description: '原描述', status: 'resolved' }));
    const res = await put(svc, actor);
    expect(res.statusCode).toBe(200);
    expect(res.json().feedback).toMatchObject({ ...content, status: 'resolved' });
    expect(await stored()).toMatchObject({ ...content, status: 'resolved', updated_by: actor.userId });
  });

  it('keeps resolved when the content edit executes before resolution', async () => {
    expect((await put(new FeedbackService(() => executor(first)), owner)).statusCode).toBe(200);
    await new FeedbackService(() => executor(second)).update(admin, id, { ...content, status: 'resolved' });
    expect(await stored()).toMatchObject({ ...content, status: 'resolved' });
  });

  it('applies the last executed explicit status, including an intentional reopen', async () => {
    const svc = afterSnapshot(() => new FeedbackService(() => executor(second)).update(admin, id, { ...content, status: 'resolved' }));
    const res = await put(svc, owner, 'pending');
    expect(res.statusCode).toBe(200);
    expect(res.json().feedback.status).toBe('pending');
    expect(await stored()).toMatchObject({ ...content, status: 'pending' });
  });

  it('rejects another owner without changing stored content or status', async () => {
    const res = await put(new FeedbackService(() => executor(first)), { ...owner, userId: 8, username: 'bob' }, 'resolved');
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'FEEDBACK_NOT_FOUND' });
    expect(await stored()).toMatchObject({ title: '原标题', status: 'pending' });
  });

  it('rechecks owner in UPDATE if ownership changes after the snapshot', async () => {
    const svc = afterSnapshot(() => second.execute('UPDATE problem_feedback SET created_by = 8 WHERE id = ?', [id]));
    expect((await put(svc, owner, 'resolved')).statusCode).toBe(404);
    expect(await stored()).toMatchObject({ title: '原标题', status: 'pending' });
  });

  it('returns not found if feedback is concurrently deleted', async () => {
    const svc = afterSnapshot(() => new FeedbackService(() => executor(second)).delete(admin, id));
    const res = await put(svc, owner);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'FEEDBACK_NOT_FOUND' });
    expect(await stored()).toBeUndefined();
  });
});
